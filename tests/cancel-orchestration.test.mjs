/**
 * 取消编排契约（不碰真实任务）：身份门槛、同进程单赢家、坏行/全序列终态保护、失败不伪成功。
 * 全部在 mkdtemp 临时目录内，用注入的探活/终止/等待模拟 OS 边界，真实读写账本。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCancellation } from '../lib/cancel.js'
import { parseLedger } from '../lib/ledger.js'
import { taskPaths, verifyRunnerIdentity } from '../lib/task-fs.js'

const NOW = Date.parse('2026-12-16T14:00:00.000Z')
const ID = '20261216220000-abcdef'
const TOKEN = 'a'.repeat(32)
const REFUSAL = /无法确认该 pid 仍是本任务 runner；未发送终止/

function started(at = NOW - 1000, overrides = {}) {
  return { type: 'started', at: new Date(at).toISOString(), pid: 43210, token: TOKEN, ...overrides }
}

function fixture(lines, heartbeat = { token: TOKEN, at: new Date(NOW - 100).toISOString() }) {
  const root = mkdtempSync(join(tmpdir(), 'durable-cancel-'))
  const paths = taskPaths(root, ID)
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.ledger, lines.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') + '\n', 'utf8')
  if (heartbeat !== null) writeFileSync(paths.heartbeat, JSON.stringify(heartbeat) + '\n', 'utf8')
  return { root, paths }
}

function rows(paths) {
  const parsed = parseLedger(readFileSync(paths.ledger, 'utf8'))
  assert.equal(parsed.badLines, 0)
  return parsed.events
}

function makeService(f, overrides = {}) {
  let alive = true
  let terminateCalls = 0
  const appends = []
  const { terminate: customTerminate, appendFile: customAppend, ...rest } = overrides
  const service = createCancellation({
    tasksRoot: f.root,
    now: () => NOW,
    probePid: () => alive,
    terminate: async (pid) => {
      terminateCalls += 1
      if (customTerminate !== undefined) return await customTerminate(pid)
      alive = false
      return { ok: true, detail: '测试终止原语报告成功（范围受限）' }
    },
    sleep: async () => {},
    appendFile: (path, data) => {
      appends.push([path, data])
      if (customAppend !== undefined) customAppend(path, data)
      else appendFileSync(path, data, 'utf8')
    },
    ...rest,
  })
  return {
    service,
    appends,
    get terminateCalls() { return terminateCalls },
    isAlive: () => alive,
  }
}

test('身份纯核对：pid/token/心跳都匹配且 age≤2000ms 才通过；任何未知拒绝', () => {
  const hb = JSON.stringify({ token: TOKEN, at: new Date(NOW - 2000).toISOString() })
  assert.equal(verifyRunnerIdentity({ pidAlive: true, token: TOKEN, heartbeatText: hb, nowMs: NOW }).ok, true)
  for (const input of [
    { pidAlive: null, token: TOKEN, heartbeatText: hb },
    { pidAlive: true, token: undefined, heartbeatText: hb },
    { pidAlive: true, token: TOKEN, heartbeatText: null },
    { pidAlive: true, token: TOKEN, heartbeatText: '{broken' },
    { pidAlive: true, token: TOKEN, heartbeatText: JSON.stringify({ token: 'b'.repeat(32), at: new Date(NOW).toISOString() }) },
    { pidAlive: true, token: TOKEN, heartbeatText: JSON.stringify({ token: TOKEN, at: new Date(NOW - 2001).toISOString() }) },
    { pidAlive: true, token: TOKEN, heartbeatText: JSON.stringify({ token: TOKEN, at: new Date(NOW + 1).toISOString() }) },
  ]) {
    const r = verifyRunnerIdentity({ ...input, nowMs: NOW })
    assert.equal(r.ok, false)
    assert.match(r.detail, REFUSAL)
  }
})

test('★ 旧任务 started 无 token：心跳即使存在也拒绝，不杀不写', async () => {
  const f = fixture([{ type: 'submitted', at: new Date(NOW - 2000).toISOString() }, started(NOW - 1000, { token: undefined })])
  try {
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f)
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, REFUSAL)
    assert.match(r.text, /token/)
    assert.equal(h.terminateCalls, 0)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 心跳缺失：身份不明，拒绝且不杀不写', async () => {
  const f = fixture([started()], null)
  try {
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f)
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, REFUSAL)
    assert.match(r.text, /runner\.heartbeat 缺失/)
    assert.equal(h.terminateCalls, 0)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 心跳过期（>2000ms）：拒绝且不杀不写', async () => {
  const f = fixture([started()], { token: TOKEN, at: new Date(NOW - 2001).toISOString() })
  try {
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f)
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, REFUSAL)
    assert.match(r.text, /过期/)
    assert.equal(h.terminateCalls, 0)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 心跳 token 与 started 不符：拒绝且不杀不写', async () => {
  const f = fixture([started()], { token: 'b'.repeat(32), at: new Date(NOW).toISOString() })
  try {
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f)
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, REFUSAL)
    assert.match(r.text, /不一致/)
    assert.equal(h.terminateCalls, 0)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ pid 存活未知或已不在：不当作可杀，拒绝且不杀不写', async () => {
  for (const probe of [() => null, () => false]) {
    const f = fixture([started()])
    try {
      const raw = readFileSync(f.paths.ledger, 'utf8')
      const h = makeService(f, { probePid: probe })
      const r = await h.service.cancel(ID)
      assert.equal(r.ok, false)
      assert.match(r.text, REFUSAL)
      assert.equal(h.terminateCalls, 0)
      assert.equal(h.appends.length, 0)
      assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }
})

test('★ 身份通过：只杀一次，runner确认不在且账本无终态后追加一条有范围的 cancelled', async () => {
  const f = fixture([{ type: 'submitted', at: new Date(NOW - 2000).toISOString() }, started()])
  try {
    const h = makeService(f)
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, true, r.text)
    assert.match(r.text, /已记录取消终态 cancelled/)
    assert.match(r.text, /不证明任意后台/)
    assert.equal(h.terminateCalls, 1)
    assert.equal(h.isAlive(), false)
    assert.equal(h.appends.length, 1)
    const parsed = rows(f.paths)
    assert.equal(parsed.length, 3)
    assert.equal(parsed.at(-1).type, 'cancelled')
    assert.match(parsed.at(-1).reason, /范围受限/)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 同进程并发 cancel：第二个立即返回「取消正在处理」，只杀一次且仅一条 cancelled', async () => {
  const f = fixture([started()])
  try {
    let release
    const h = makeService(f, {
      sleep: () => new Promise((resolve) => { release = resolve }),
    })
    const p1 = h.service.cancel(ID)
    const p2 = h.service.cancel(ID)
    const r2 = await p2
    assert.equal(r2.ok, false)
    assert.match(r2.text, /取消正在处理/)
    assert.equal(h.terminateCalls, 1)
    assert.ok(release, '第一次取消应走到等待点')
    release()
    const r1 = await p1
    assert.equal(r1.ok, true, r1.text)
    assert.equal(h.appends.length, 1)
    assert.equal(rows(f.paths).filter((e) => e.type === 'cancelled').length, 1)
    const r3 = await h.service.cancel(ID)
    assert.equal(r3.ok, false)
    assert.match(r3.text, /已是终态/)
    assert.equal(h.terminateCalls, 1)
    assert.equal(h.appends.length, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 强杀后账本有坏行（如终态被写坏）：不追加，明说账本不完整需人工', async () => {
  const f = fixture([started()])
  try {
    let probes = 0
    const h = makeService(f, {
      probePid: () => { probes += 1; return probes <= 2 },
      terminate: async () => {
        writeFileSync(f.paths.ledger, '{"type":"finished","exitCode":0\n', { flag: 'a' })
        return { ok: true, detail: '原语回执（测试）' }
      },
    })
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, /行无法解析.*不完整|不完整/)
    assert.match(r.text, /未写 cancelled/)
    assert.match(r.text, /人工核对/)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8').includes('"type":"cancelled"'), false)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 强杀后重读账本失败：不追加，不伪报取消成功', async () => {
  const f = fixture([started()])
  try {
    let ledgerReads = 0
    const h = makeService(f, {
      readFile: (p) => {
        if (p === f.paths.ledger) {
          ledgerReads += 1
          if (ledgerReads === 2) throw new Error('EACCES simulated read failure')
        }
        return readFileSync(p, 'utf8')
      },
    })
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, /重读账本失败/)
    assert.match(r.text, /EACCES simulated read failure/)
    assert.match(r.text, /未写 cancelled/)
    assert.equal(h.terminateCalls, 1)
    assert.equal(h.appends.length, 0)
    assert.equal(rows(f.paths).length, 1)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 已有 finished exit0/exit1 是终态：cancel 不杀不改写，状态保留 done/failed', async () => {
  for (const [exitCode, expected] of [[0, 'done'], [1, 'failed']]) {
    const f = fixture([
      { type: 'submitted', at: new Date(NOW - 2000).toISOString() },
      started(),
      { type: 'finished', at: new Date(NOW + 10).toISOString(), exitCode, durationMs: 1010 },
    ])
    try {
      const raw = readFileSync(f.paths.ledger, 'utf8')
      const h = makeService(f)
      const r = await h.service.cancel(ID)
      assert.equal(r.ok, false)
      assert.match(r.text, new RegExp('已是终态（' + expected + '）'))
      assert.equal(h.terminateCalls, 0)
      assert.equal(h.appends.length, 0)
      assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }
})

test('★ 强杀竞态中 runner 先落 finished exit0/exit1：保留真实终态，不追加 cancelled；全序列扫描', async () => {
  for (const [exitCode, expected] of [[0, 'done'], [1, 'failed']]) {
    const f = fixture([started()])
    try {
      let probes = 0
      const h = makeService(f, {
        probePid: () => { probes += 1; return probes <= 2 },
        terminate: async () => {
          writeFileSync(f.paths.ledger, JSON.stringify({ type: 'finished', at: new Date(NOW).toISOString(), exitCode, durationMs: 500 }) + '\n', { flag: 'a' })
          return { ok: true, detail: '原语回执（测试）' }
        },
      })
      const r = await h.service.cancel(ID)
      assert.equal(r.ok, false)
      assert.match(r.text, /取消晚了一步/)
      assert.match(r.text, new RegExp('终态 ' + expected))
      assert.equal(h.appends.length, 0, '取消路径不得追加；finished 是测试装置模拟 runner 写入')
      assert.equal(rows(f.paths).filter((e) => e.type === 'cancelled').length, 0)
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }
})

test('★ 全序列扫描：终态不在末条（后面还有 started）也不得追加', async () => {
  const f = fixture([
    { type: 'submitted', at: new Date(NOW - 2000).toISOString() },
    started(),
    { type: 'finished', at: new Date(NOW - 500).toISOString(), exitCode: 0, durationMs: 500 },
    started(NOW - 100),
  ])
  try {
    let probes = 0
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f, { probePid: () => { probes += 1; return probes <= 2 } })
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, /取消晚了一步/)
    assert.match(r.text, /终态 done/)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ 终止原语失败/抛错：不探活确认、不写账本、不伪报成功', async () => {
  for (const terminate of [
    async () => ({ ok: false, detail: '模拟 taskkill 退出码 5' }),
    async () => { throw new Error('模拟 spawn EPERM') },
  ]) {
    const f = fixture([started()])
    try {
      const raw = readFileSync(f.paths.ledger, 'utf8')
      const h = makeService(f, { terminate })
      const r = await h.service.cancel(ID)
      assert.equal(r.ok, false)
      assert.match(r.text, /取消未确认/)
      assert.match(r.text, /未写终态/)
      assert.equal(h.appends.length, 0)
      assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }
})

test('★ 原语报告成功但等待后 runner 仍活或未知：未确认，不追加', async () => {
  for (const postAlive of [true, null]) {
    const f = fixture([started()])
    try {
      const raw = readFileSync(f.paths.ledger, 'utf8')
      let probes = 0
      const h = makeService(f, {
        probePid: () => { probes += 1; return probes <= 2 ? true : postAlive },
        terminate: async () => ({ ok: true, detail: '测试原语报告成功' }),
      })
      const r = await h.service.cancel(ID)
      assert.equal(r.ok, false)
      assert.match(r.text, /取消未确认/)
      assert.match(r.text, postAlive === true ? /仍存活/ : /存活未知/)
      assert.match(r.text, /未写 cancelled/)
      assert.equal(h.terminateCalls, 1)
      assert.equal(h.appends.length, 0)
      assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
    } finally { rmSync(f.root, { recursive: true, force: true }) }
  }
})

test('★ runner 退出后追加 cancelled 写盘失败：明报失败，不回显成功', async () => {
  const f = fixture([started()])
  try {
    const raw = readFileSync(f.paths.ledger, 'utf8')
    const h = makeService(f, {
      appendFile: () => { throw new Error('ENOSPC simulated write failure') },
    })
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, /cancelled 终态写入账本失败/)
    assert.match(r.text, /ENOSPC simulated write failure/)
    assert.match(r.text, /人工核对/)
    assert.equal(h.terminateCalls, 1)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), raw)
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

test('★ runner 退出后账本被清空：不追加 cancelled，提示无任何可识别事件', async () => {
  const f = fixture([started()])
  try {
    let probes = 0
    const h = makeService(f, {
      probePid: () => { probes += 1; return probes <= 2 },
      terminate: async () => {
        writeFileSync(f.paths.ledger, '', 'utf8')
        return { ok: true, detail: '原语回执（测试）' }
      },
    })
    const r = await h.service.cancel(ID)
    assert.equal(r.ok, false)
    assert.match(r.text, /没有可识别事件/)
    assert.match(r.text, /未写 cancelled/)
    assert.equal(h.terminateCalls, 1)
    assert.equal(h.appends.length, 0)
    assert.equal(readFileSync(f.paths.ledger, 'utf8'), '')
  } finally { rmSync(f.root, { recursive: true, force: true }) }
})

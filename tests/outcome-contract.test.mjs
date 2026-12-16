/**
 * 终态契约：done 只代表 runner 报告直接子进程 exit=0；缺码独立 exited_unknown；
 * 取消是独立且有范围的终态；终止原语回执不等于任意树空证明。
 * 这些用例在 0.1.0 上必须变红（非零 finished 当时一律 done）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldState, parseEvent } from '../lib/ledger.js'
import { buildRunnerEnv, terminateTaskTree } from '../lib/task-fs.js'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NOW = Date.parse('2026-12-16T14:30:00.000Z')
const events = (last) => [
  { type: 'submitted', at: '2026-12-16T14:29:00.000Z' },
  { type: 'started', at: '2026-12-16T14:29:01.000Z', pid: 43210 },
  last,
]
const fold = (last, over = {}) => foldState(events(last), { pidAlive: false, nowMs: NOW, ...over })

test('★ 退出码 1：finished 是已结束，不是成功', () => {
  const r = fold({ type: 'finished', at: '2026-12-16T14:29:02.000Z', exitCode: 1 })
  assert.equal(r.state, 'failed')
  assert.match(r.reason, /exit=1/)
  assert.notEqual(r.state, 'done')
})

test('★ 退出码 127：命令不存在也不得显示 done', () => {
  const r = fold({ type: 'finished', at: '2026-12-16T14:29:02.000Z', exitCode: 127 })
  assert.equal(r.state, 'failed')
  assert.match(r.reason, /exit=127/)
})

test('★ finished 缺退出码/非整数：无法确认成功或失败 ⇒ exited_unknown，不猜', () => {
  for (const exitCode of [undefined, 1.5]) {
    const r = fold({ type: 'finished', at: '2026-12-16T14:29:02.000Z', ...(exitCode === undefined ? {} : { exitCode }) })
    assert.equal(r.state, 'exited_unknown')
    assert.notEqual(r.state, 'unknown', '已收到结束报告，不是空账本的 unknown')
    assert.match(r.reason, /不能确认|无法确认|结果未知/)
  }
})

test('对照组：exit=0 仍是 done；显式 failed 与 guarded dead 语义不变', () => {
  const done = fold({ type: 'finished', at: '2026-12-16T14:29:02.000Z', exitCode: 0 })
  assert.equal(done.state, 'done')
  assert.match(done.reason, /直接子进程 exit=0/)
  assert.match(done.reason, /不证明后代已停或业务已完成/)
  assert.equal(fold({ type: 'failed', at: '2026-12-16T14:29:02.000Z', error: '启动失败' }).state, 'failed')
  assert.equal(foldState([{ type: 'started', at: '2026-12-16T14:29:01.000Z', pid: 9 }], { pidAlive: false, nowMs: NOW }).state, 'dead')
})

test('★ cancelled 是独立终态，不混进 done/failed/dead；parser 接受取消原因', () => {
  const ev = parseEvent({ type: 'cancelled', at: '2026-12-16T14:29:03.000Z', reason: '取消原语报告成功（测试样本，范围受限）', durationMs: 1200 })
  assert.deepEqual(ev, { type: 'cancelled', at: '2026-12-16T14:29:03.000Z', durationMs: 1200, reason: '取消原语报告成功（测试样本，范围受限）' })
  const r = fold(ev)
  assert.equal(r.state, 'cancelled')
  assert.match(r.reason, /取消原语报告成功/)
  assert.equal(r.elapsedMs, 3000)
})

test('★ cancelled 裸事件无 reason：回退中性文案，不自动声称进程树已停', () => {
  const r = fold({ type: 'cancelled', at: '2026-12-16T14:29:03.000Z' })
  assert.equal(r.state, 'cancelled')
  assert.match(r.reason, /已记录取消终态（未附确认范围）/)
  assert.doesNotMatch(r.reason, /树已终止|已确认终止/)
})

test('★ Windows 配置的 shell 必须进入 runner 环境，而不是只打印给用户看', () => {
  const env = buildRunnerEnv('win32', 'C:/Program Files/Git/bin/bash.exe', { PATH: 'x' })
  assert.equal(env.DSH_DURABLE_SHELL, 'C:/Program Files/Git/bin/bash.exe')
  assert.equal(env.PATH, 'x', '继承原环境，不丢 PATH')
  const posix = buildRunnerEnv('linux', 'C:/Program Files/Git/bin/bash.exe', { PATH: 'x' })
  assert.equal(Object.hasOwn(posix, 'DSH_DURABLE_SHELL'), false, '非 Windows 不把 Windows 路径注入环境')
})

test('★ 终止请求采用平台原语：Windows 异步 taskkill /T /F；POSIX 对独立进程组发杀信号', async () => {
  const winCalls = []
  let injectedSettled = false
  const win = await terminateTaskTree(43210, {
    platform: 'win32',
    runTaskkill: async (...args) => {
      winCalls.push(args)
      await Promise.resolve()
      injectedSettled = true
      return { status: 0, stdout: 'SUCCESS', stderr: '' }
    },
    kill: () => { throw new Error('Windows 不应调用 process.kill') },
  })
  assert.equal(injectedSettled, true)
  assert.equal(win.ok, true)
  assert.deepEqual(winCalls[0][0], 'taskkill.exe')
  assert.deepEqual(winCalls[0][1], ['/PID', '43210', '/T', '/F'])
  assert.equal(winCalls[0][2].windowsHide, true)
  assert.match(win.detail, /不证明任意后代已停/)

  const kills = []
  const posix = await terminateTaskTree(43210, {
    platform: 'linux',
    runTaskkill: async () => { throw new Error('POSIX 不应调 taskkill') },
    kill: (pid, signal) => { kills.push([pid, signal]) },
  })
  assert.equal(posix.ok, true)
  assert.deepEqual(kills, [[-43210, 'SIGKILL']])
  assert.match(posix.detail, /派发回执/)
})

test('★ 终止命令失败/抛错不得伪报成功；非法 pid 拒绝', async () => {
  const failed = await terminateTaskTree(43210, {
    platform: 'win32',
    runTaskkill: async () => ({ status: 128, stdout: '', stderr: 'ERROR: not found' }),
    kill: () => {},
  })
  assert.equal(failed.ok, false)
  assert.match(failed.detail, /128|not found/)

  const threw = await terminateTaskTree(43210, {
    platform: 'win32',
    runTaskkill: async () => { throw new Error('spawn EPERM') },
    kill: () => {},
  })
  assert.equal(threw.ok, false)
  assert.match(threw.detail, /EPERM/)

  const timedOut = await terminateTaskTree(43210, {
    platform: 'win32',
    runTaskkill: async () => ({ status: null, error: new Error('taskkill timeout after 15000ms') }),
    kill: () => {},
  })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.detail, /超时|timeout/)

  for (const pid of [0, -3, 1.5, Number.NaN]) {
    const bad = await terminateTaskTree(pid, {
      platform: 'linux', runTaskkill: async () => ({ status: 0 }), kill: () => { throw new Error('不应调用') },
    })
    assert.equal(bad.ok, false)
  }
})

test('★ 真实执行体：exit 7 的子进程账本是 finished exitCode=7，fold 不得报 done', () => {
  const root = mkdtempSync(join(tmpdir(), 'durable-runner-'))
  try {
    const ledger = join(root, 'ledger.jsonl')
    const runner = join(fileURLToPath(new URL('../scripts/runner.mjs', import.meta.url)))
    const isWin = process.platform === 'win32'
    const configured = 'C:/Program Files/Git/bin/bash.exe'
    const shell = isWin && existsSync(configured) ? configured : (isWin ? 'bash' : '/bin/sh')
    const r = spawnSync(process.execPath, [
      runner, ledger, root, '20261216143000-abcdef', '--', shell, '-c', 'exit 7',
    ], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      env: buildRunnerEnv(process.platform, shell, process.env),
    })
    assert.equal(r.error, undefined, String(r.error))
    const lines = readFileSync(ledger, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.match(lines[0].token, /^[0-9a-f]{32}$/, '新 runner 把随机身份 token 持久在 started')
    const last = lines.at(-1)
    assert.equal(last.type, 'finished')
    assert.equal(last.exitCode, 7)
    assert.equal(foldState(lines, { pidAlive: false, nowMs: Date.now() }).state, 'failed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

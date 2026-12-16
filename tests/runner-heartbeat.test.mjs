/**
 * 真实 runner 心跳契约（只起临时受控子进程，不触碰真实任务）：
 * started.token 持久、运行期 runner.heartbeat 带同一 token+at、正常退出清理心跳。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRunnerEnv } from '../lib/task-fs.js'

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

test('★ 新 runner 运行期写带同一 token 的新鲜心跳，正常退出清理 interval/心跳文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'durable-heartbeat-'))
  const ledger = join(root, 'ledger.jsonl')
  const heartbeat = join(root, 'runner.heartbeat')
  const runner = fileURLToPath(new URL('../scripts/runner.mjs', import.meta.url))
  const isWin = process.platform === 'win32'
  const configured = 'C:/Program Files/Git/bin/bash.exe'
  const shell = isWin && existsSync(configured) ? configured : (isWin ? 'bash' : '/bin/sh')
  const child = spawn(process.execPath, [
    runner, ledger, root, '20261216224500-abcdef', '--', shell, '-c', 'sleep 1.2',
  ], {
    stdio: 'ignore',
    windowsHide: true,
    env: buildRunnerEnv(process.platform, shell, process.env),
  })
  try {
    let hb = null
    const deadline = Date.now() + 6000
    while (Date.now() < deadline) {
      if (existsSync(ledger) && existsSync(heartbeat)) {
        try {
          hb = JSON.parse(readFileSync(heartbeat, 'utf8'))
          if (hb?.token !== undefined) break
        } catch { /* 正在首次写，下一拍再读 */ }
      }
      await sleep(25)
    }
    assert.ok(hb !== null, '运行期应观测到 runner.heartbeat')
    const events = readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const started = events.find((ev) => ev.type === 'started')
    assert.match(started.token, /^[0-9a-f]{32}$/)
    assert.equal(hb.token, started.token, '心跳 token 与账本 started.token 一致')
    const at = Date.parse(hb.at)
    assert.ok(Number.isFinite(at), '心跳 at 可解析')
    assert.ok(Math.abs(Date.now() - at) <= 2000, '观测时心跳新鲜 ≤2s')

    const exit = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => resolve({ code, signal }))
    })
    assert.deepEqual(exit, { code: 0, signal: null })
    assert.equal(existsSync(heartbeat), false, '正常退出清理心跳文件，不把旧心跳留给后来者')
    const after = readFileSync(ledger, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(after.at(-1).type, 'finished')
    assert.equal(after.at(-1).exitCode, 0)
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
      await Promise.race([sleep(1000), new Promise((resolve) => child.once('exit', resolve))])
    }
    rmSync(root, { recursive: true, force: true })
  }
})

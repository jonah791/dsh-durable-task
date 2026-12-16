/**
 * 可选实链路检查：经真实 spawn-detached.mjs 起一个只写临时文件的 env fixture，
 * 验证 buildRunnerEnv 注入的 DSH_DURABLE_SHELL 确实穿过 launcher 到后代进程。
 * 不提交任务、不写任务账本；非 Windows 或本机没有该 launcher 时跳过。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRunnerEnv } from '../lib/task-fs.js'

const launcher = 'E:/alice/self-plugins/dsh-agent-nodeforge/scripts/spawn-detached.mjs'
const skip = process.platform !== 'win32'
  ? 'Windows-only env propagation check'
  : (!existsSync(launcher) ? '本机无已安装的 spawn-detached.mjs，跳过实链路检查' : false)

test('★ Windows shell 配置经真实 launcher 的 env 传播到后代（只读 env fixture）', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'durable-launcher-env-'))
  try {
    const log = join(root, 'fixture.log')
    const out = join(root, 'seen-env.json')
    const configured = 'C:/Program Files/Git/bin/bash.exe'
    const code = "const fs=require('node:fs');fs.writeFileSync(" + JSON.stringify(out)
      + ",JSON.stringify({shell:process.env.DSH_DURABLE_SHELL||null}))"
    const r = spawnSync(process.execPath, [launcher, log, '--', process.execPath, '-e', code], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: true,
      env: buildRunnerEnv('win32', configured, process.env),
    })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, 'launcher 正常自退')
    const deadline = Date.now() + 4_000
    while (!existsSync(out) && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, 25) })
    }
    assert.ok(existsSync(out), 'env fixture 应由 launcher 的 detached 后代实际运行并写出观测')
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { shell: configured })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

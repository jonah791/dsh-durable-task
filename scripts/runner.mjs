/**
 * runner.mjs — 任务执行体。**它必须脱离 web 进程树**，否则整个插件没有意义。
 *
 * 脱离怎么实现的：不是这里，是调用方经 `spawn-detached.mjs` 转手启动我
 * ——那个中间层 spawn 完立刻退出，父链断掉，于是 Windows 的 `taskkill /T`
 * （沿 ParentProcessId 链遍历）沿不到我，web 重启杀不掉本进程。
 * 对照实验见 spawn-detached.mjs 头注。
 *
 * 我的职责只有三件（单一职责，判断留给 ledger 的纯函数）：
 *   1. 报到：往账本写 `started` + 自己的 pid（**在起命令之前写**——
 *      这样即使命令根本起不来，账本也有「报到过」的记录，能区分
 *      「没起来」与「起来了但没留下话」）；
 *   2. 跑：spawn 目标命令，stdio 继承 ⇒ 命令输出自然流进本进程的
 *      stdout/stderr，而它们已被 spawn-detached 接到任务日志文件；
 *   3. 收尾：写 `finished`（退出码 + 耗时）或 `failed`（错误说明）。
 *
 * 用法：`node runner.mjs <ledgerPath> <cwd> <taskId> -- <cmd> [args...]`
 *
 * ⚠ 本文件是 .mjs，不经 tsc（不在 tsconfig 的 rootDir 里），所以零依赖、
 * 只用 node 内建——少一个构建环节就少一处能腐化的地方。
 */
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const sep = argv.indexOf('--')

if (sep < 3 || sep === argv.length - 1) {
  process.stderr.write('runner: 用法 node runner.mjs <ledgerPath> <cwd> <taskId> -- <cmd> [args...]\n')
  process.exit(2)
}

const ledgerPath = argv[0]
const cwd = argv[1]
const taskId = argv[2]
const cmd = argv.slice(sep + 1)

/**
 * 追加一条账本记录。
 * 写失败**不中断执行**（记账失败不该让活不干），但必须留痕到 stderr
 * ——stderr 会进任务日志，所以「账本写不进去」这件事本身可被事后发现。
 */
const write = (ev) => {
  try {
    appendFileSync(ledgerPath, JSON.stringify(ev).replace(/[\r\n]+/g, ' ') + '\n', 'utf8')
  } catch (err) {
    process.stderr.write('[runner] 账本写入失败（任务仍会继续跑）: ' + String(err) + '\n')
  }
}

const startedAt = Date.now()
write({ type: 'started', at: new Date(startedAt).toISOString(), pid: process.pid })

process.stderr.write('[runner] task=' + taskId + ' pid=' + String(process.pid) + ' cwd=' + cwd + ' cmd=' + cmd.join(' ') + '\n')

/**
 * 收到终止信号时先把账写清再退。
 * 不写的话账本永远停在 started ⇒ 下一个人看到「running」，
 * 而那个 running 是假的（终止是我自己干的）。这是「账本必须自洽」的底线。
 */
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    write({ type: 'failed', at: new Date().toISOString(), durationMs: Date.now() - startedAt, error: '执行体收到 ' + sig + ' 被终止' })
    process.exit(1)
  })
}

let child
try {
  child = spawn(cmd[0], cmd.slice(1), {
    cwd: cwd === '' ? process.cwd() : cwd,
    // 'inherit' ⇒ 直接继承本进程的 stdout/stderr（已被接到任务日志）⇒ 命令输出零拷贝落日志
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  })
} catch (err) {
  write({ type: 'failed', at: new Date().toISOString(), durationMs: Date.now() - startedAt, error: 'spawn 抛错: ' + String(err) })
  process.exit(3)
}

child.on('error', (err) => {
  // 命令不存在 / 不可执行走这里——这是**启动失败**，与「跑完但退出码非零」不是一回事
  write({ type: 'failed', at: new Date().toISOString(), durationMs: Date.now() - startedAt, error: '命令无法启动: ' + String(err) })
  process.exit(3)
})

child.on('exit', (code, signal) => {
  const durationMs = Date.now() - startedAt
  if (signal !== null && signal !== undefined) {
    // 被信号杀死时 code 为 null —— 不写 failed 而是 finished 会把「被杀」读成「正常结束」
    write({ type: 'failed', at: new Date().toISOString(), durationMs, error: '命令被信号 ' + signal + ' 终止' })
    process.exit(1)
  }
  write({ type: 'finished', at: new Date().toISOString(), exitCode: code ?? -1, durationMs })
  process.exit(0)
})

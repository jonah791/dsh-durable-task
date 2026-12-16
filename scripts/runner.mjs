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
import { randomBytes } from 'node:crypto'
import { appendFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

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
 * 从 argv 里剥出**真正的命令字符串**，并由本执行体自己决定用哪个 shell 跑。
 *
 * 为什么执行体要自己决定（2026-10-30 实测）：调用方按平台前缀传
 * `bash -c <cmd>` 或 `cmd /d /s /c <cmd>`。而 Windows 的 `cmd /d /s /c` 有个
 * 致命行为——`/s` 会剥掉命令首尾的引号，于是
 * `node -e "console.log('x')"` 被截成 `Unterminated string constant`（日志实证），
 * 而**同一条命令 `bash -c` 正常**。
 *
 * 所以这里不信任传进来的 shell 选择：取命令体，自己用 bash 跑。
 * 这样即使上层模块没更新（实测遇到过：磁盘产物是新的、运行时行为却是旧的），
 * 执行体仍能给出正确结果——它是被 spawn 的独立文件，每次从磁盘读，不受模块加载影响。
 */
function extractCommand(a) {
  if (a.length >= 2 && a[1] === '-c') return a.slice(2).join(' ') // bash -c <cmd> / sh -c <cmd>
  if (a.length >= 4 && a[0] === 'cmd') return a.slice(4).join(' ') // cmd /d /s /c <cmd>
  if (a.length >= 3 && a[0] === '/bin/sh') return a.slice(2).join(' ')
  return a.join(' ')
}

const command = extractCommand(cmd)
/** 执行用的 shell：默认 bash（引号规则可预测），可用环境变量覆盖。 */
const shellExe = process.env.DSH_DURABLE_SHELL !== undefined && process.env.DSH_DURABLE_SHELL !== ''
  ? process.env.DSH_DURABLE_SHELL
  : (process.platform === 'win32' ? 'bash' : '/bin/sh')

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

/**
 * 本任务的进程身份凭据：token 持久在 started 里，心跳每次带同一 token。
 * cancel 只有在账本 token、新鲜心跳和 pid 探活三者都对上时才强杀，避免把
 * 复用同一 pid 的无关进程当成 runner。旧 runner 没有 token，不支持自动强杀。
 */
const token = randomBytes(16).toString('hex')
const heartbeatPath = join(dirname(ledgerPath), 'runner.heartbeat')
let heartbeatWriteFailed = false
function writeHeartbeat() {
  try {
    writeFileSync(heartbeatPath, JSON.stringify({ token, at: new Date().toISOString() }) + '\n', 'utf8')
    heartbeatWriteFailed = false
  } catch (err) {
    if (!heartbeatWriteFailed) {
      heartbeatWriteFailed = true
      process.stderr.write('[runner] runner.heartbeat 写入失败（cancel 将无法确认 runner 身份）: ' + String(err) + '\n')
    }
  }
}

const startedAt = Date.now()
write({ type: 'started', at: new Date(startedAt).toISOString(), pid: process.pid, token })
writeHeartbeat()
const heartbeatTimer = setInterval(writeHeartbeat, 200)
process.once('exit', () => {
  clearInterval(heartbeatTimer)
  try { unlinkSync(heartbeatPath) } catch { /* 已被杀或文件不在了：留下旧心跳也会在 2s 后过期 */ }
})

process.stderr.write('[runner] task=' + taskId + ' pid=' + String(process.pid) + ' cwd=' + cwd
  + ' shell=' + shellExe + ' cmd=' + command
  + '（传入 argv 原样：' + cmd.join(' ') + '）\n')

/**
 * 收到终止信号时按旧行为写 failed 再退。注意：这只能说明 runner 收到信号，
 * **没有终止 shell/其后代**；且 Windows 上 Node 的 SIGTERM 直接终止进程、handler 不执行。
 * 新的 cancel 路径使用不可捕获的强杀，不依赖这个 handler 写终态。
 */
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    write({ type: 'failed', at: new Date().toISOString(), durationMs: Date.now() - startedAt, error: '执行体收到 ' + sig + ' 被终止' })
    process.exit(1)
  })
}

let child
try {
  // 执行体自己定 shell：`bash -c <command>`。不沿用传入的 cmd /d /s /c —— 它的 /s
  // 会剥掉命令首尾引号，实测把含引号的命令截成语法错误（见 extractCommand 注释）。
  child = spawn(shellExe, ['-c', command], {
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

import { execFile } from 'node:child_process'

/**
 * task-fs.ts — 路径、进程探活、读文件尾：**只依赖 node 内建，不 import 任何 DSH 宿主包**。
 *
 * 为什么要这一层（2026-10-30 实测驱动）：最初这些函数写在 index.ts 里，而 index.ts 顶部
 * import 了 `@deepseek-ai/cordis` / `@deepseek-ai/dsh-tools`。测试一 import `lib/index.js`
 * 就报「找不到宿主包」——因为 peerDependencies 按本机约定不装真实副本。
 * ⇒ 分层不是为了好看：**能让判据离线跑的那条线，才是真的能验的线。**
 *
 * 这一层仍不是纯函数（探活有副作用、读文件有 IO），所以它跟 ledger.ts 分开：
 * 那边是「怎么判」（可完全离线），这边是「从哪读」（要真环境）。
 */

/** 任务根目录的解析所需配置（只取用到的字段，不引入 schemastery 依赖）。 */
export interface TasksRootConfig {
  /** 非空则直接用；空串 ⇒ `<DSH_HOME>/durable-tasks`，DSH_HOME 缺省 `~/.dsh`。 */
  tasksRoot: string
}

/** 任务根目录：配置优先，其次 DSH_HOME。 */
export function resolveTasksRoot(config: TasksRootConfig, env: { DSH_HOME?: string }, home: string): string {
  if (config.tasksRoot.trim() !== '') return config.tasksRoot.trim().replace(/\\/g, '/')
  const root = env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : home + '/.dsh'
  // 统一成正斜杠：process.cwd()/DSH_HOME 在 Windows 上带反斜杠，混拼会产出 `E:\alice\.dsh/durable-tasks`
  return (root + '/durable-tasks').replace(/\\/g, '/')
}

/**
 * pid 存活**三态**探测。
 *
 * `process.kill(pid, 0)` 不投递信号，只做存在性检查：
 *   - 成功 ⇒ 进程存在且有权限 ⇒ **true**
 *   - ESRCH ⇒ 无此进程 ⇒ **false**
 *   - EPERM ⇒ **进程存在但没权限操作它** ⇒ 仍然是 **true**
 *     （当成 false 是误杀：会让人去重派一个其实还在跑的活）
 *   - 其他 ⇒ **null**（不猜）
 *
 * `pid === undefined` ⇒ null，**不是 false**——「账本没记 pid」与「进程没了」是两件事。
 */
export function probePid(pid: number | undefined): boolean | null {
  if (pid === undefined) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return null
  }
}

/**
 * runner 的环境：Windows 上把 **配置的 shell** 真正传下去。
 *
 * 旧实现只用 config.shellPath 拼 argv 与打印诊断，runner 却按 PATH 找回未钉死的
 * `bash`（在本机是 WSL 入口）。诊断行说 Git Bash、实际执行却在另一套环境——
 * 这不是显示问题，是执行事实与日志不一致。环境覆盖由 runner 已支持的变量承接。
 */
export function buildRunnerEnv(
  platform: NodeJS.Platform,
  shellPath: string,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base }
  if (platform === 'win32' && shellPath.trim() !== '') env.DSH_DURABLE_SHELL = shellPath.trim()
  return env
}

export const RUNNER_HEARTBEAT_MAX_AGE_MS = 2_000

/**
 * 纯身份核对：pid 探活必须为 true、账本 token 非空、心跳可解析、token 一致且心跳未过期。
 * 任何一项不知道都拒绝；`ok:false` 的 detail 固定说明「未发送终止」。
 */
export function verifyRunnerIdentity(input: {
  pidAlive: boolean | null
  token: string | undefined
  heartbeatText: string | null
  nowMs: number
  maxAgeMs?: number
}): TreeKillResult {
  const refuse = (why: string): TreeKillResult => ({
    ok: false,
    detail: '无法确认该 pid 仍是本任务 runner；未发送终止（' + why + '）',
  })
  if (input.pidAlive !== true) return refuse(input.pidAlive === false ? 'pid 已不存活' : 'pid 存活状态未知')
  if (input.token === undefined || input.token === '') return refuse('账本 started 未记录 token，旧任务不支持自动强杀')
  if (input.heartbeatText === null || input.heartbeatText === '') return refuse('runner.heartbeat 缺失或不可读')
  let heartbeat: unknown
  try {
    heartbeat = JSON.parse(input.heartbeatText)
  } catch {
    return refuse('runner.heartbeat 内容不是有效 JSON')
  }
  if (typeof heartbeat !== 'object' || heartbeat === null) return refuse('runner.heartbeat 内容无效')
  const hb = heartbeat as { token?: unknown; at?: unknown }
  if (typeof hb.token !== 'string' || hb.token === '') return refuse('runner.heartbeat 缺少 token')
  if (typeof hb.at !== 'string') return refuse('runner.heartbeat 缺少有效 at')
  const at = Date.parse(hb.at)
  if (!Number.isFinite(at)) return refuse('runner.heartbeat 的 at 不可解析')
  if (hb.token !== input.token) return refuse('心跳 token 与账本 started.token 不一致')
  const maxAgeMs = input.maxAgeMs ?? RUNNER_HEARTBEAT_MAX_AGE_MS
  const age = input.nowMs - at
  if (age < 0) return refuse('心跳时间晚于当前时钟，无法判定新鲜度')
  if (age > maxAgeMs) return refuse('心跳已过期（' + String(age) + 'ms > ' + String(maxAgeMs) + 'ms）')
  return { ok: true, detail: '身份凭据匹配且心跳新鲜（age=' + String(age) + 'ms）' }
}

/** 终止执行体的可注入操作系统面。 */
export interface TreeKillDeps {
  platform?: NodeJS.Platform
  runTaskkill?: (command: string, args: string[], options: {
    encoding: 'utf8'
    windowsHide: boolean
    timeout: number
  }) => Promise<TaskkillOutcome>
  kill?: (pid: number, signal: NodeJS.Signals) => void
}

export interface TaskkillOutcome {
  status?: number | null
  error?: Error
  stdout?: string | null
  stderr?: string | null
}

export interface TreeKillResult {
  ok: boolean
  detail: string
}

/**
 * 异步调 taskkill：不阻塞宿主事件循环。退出码是非零数字时保留为 status，
 * 启动失败/超时等无数字退出码的错误放 error，让上层能分清「没跑成」与「跑了但失败」。
 */
function runTaskkillDefault(command: string, args: string[], options: {
  encoding: 'utf8'
  windowsHide: boolean
  timeout: number
}): Promise<TaskkillOutcome> {
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error === null) {
        resolve({ status: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        return
      }
      const code = (error as { code?: unknown }).code
      if (typeof code === 'number') {
        resolve({ status: code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      } else {
        resolve({ status: null, error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      }
    })
  })
}

/**
 * 请求操作系统终止 runner 及其可遍历后代（不是只对账本里那一个 pid 发可捕获信号）。
 *
 * - Windows：`taskkill.exe /PID <pid> /T /F` 沿父进程链终止全部后代；`/T` 是必要项，
 *   否则 bash 及其命令会存活成孤儿。
 * - POSIX：runner 经 detached 启动，是新会话/进程组首进程；负 pid 把 SIGKILL 发给整组。
 *   不用可捕获的 SIGTERM，是为了避免「runner 写了自己的终态，后代却还在跑」。
 *
 * `ok:true` 只表示操作系统原语报告成功，不是「所有后代已退出」的证明。
 * Windows 的 /T /F 按调用时的父进程链快照请求强制终止；
 * POSIX 只覆盖原进程组。主动脱离父链/进程组、被服务管理器重启的后代不在确认范围；
 * 调用方仍须确认 runner 已不在，并在账本完整、没有既有终态时追加 `cancelled`，
 * 回执要写明这个范围。本函数不猜、不写账本。
 */
export async function terminateTaskTree(pid: number, deps: TreeKillDeps = {}): Promise<TreeKillResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, detail: '拒绝终止非法 pid：' + String(pid) }
  }
  const platform = deps.platform ?? process.platform
  if (platform === 'win32') {
    const run = deps.runTaskkill ?? runTaskkillDefault
    try {
      const r = await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
      })
      if (r.error !== undefined) return { ok: false, detail: 'taskkill 无法运行或超时：' + String(r.error) }
      if (r.status === 0) {
        return {
          ok: true,
          detail: 'taskkill /T /F 报告成功（按调用时父链快照请求强制终止；主动脱离/未被遍历到的后代不在保证范围，不证明任意后代已停）',
        }
      }
      const output = String(r.stderr ?? r.stdout ?? '').trim().replace(/\s+/g, ' ')
      return { ok: false, detail: 'taskkill 失败（退出码 ' + String(r.status ?? '?') + '）' + (output === '' ? '' : '：' + output) }
    } catch (err) {
      return { ok: false, detail: 'taskkill 调用抛错：' + String(err) }
    }
  }
  const kill = deps.kill ?? ((target: number, signal: NodeJS.Signals) => { process.kill(target, signal) })
  try {
    kill(-pid, 'SIGKILL')
    return { ok: true, detail: '已请求向原进程组 ' + String(pid) + ' 发送 SIGKILL（派发回执；只覆盖仍留在该组的进程，不证明组外后代已停）' }
  } catch (err) {
    return { ok: false, detail: '向进程组 ' + String(pid) + ' 发 SIGKILL 失败：' + String(err) }
  }
}

/**
 * 读文件**尾部**最多 maxBytes 字节。
 * 大日志（几十 MB 的构建日志是常态）不能全读进上下文，而尾部才是「现在怎样了」。
 * 文件不存在 / 读失败一律返回空串——collect 不该因为日志缺失而失败，**账本才是真相来源**。
 *
 * 返回的字符串可能以半个多字节字符开头（按字节切的结果），这是可接受的：
 * 它只用于人读的日志尾巴，不参与任何判定。
 */
export function tailFile(path: string, maxBytes: number, fs: {
  existsSync(p: string): boolean
  statSync(p: string): { size: number }
  openSync(p: string, flags: string): number
  readSync(fd: number, buf: Buffer, off: number, len: number, pos: number): number
  closeSync(fd: number): void
}): string {
  if (!fs.existsSync(path)) return ''
  let fd: number | undefined
  try {
    const size = fs.statSync(path).size
    if (size === 0) return ''
    const start = Math.max(0, size - Math.max(0, maxBytes))
    const len = size - start
    const buf = Buffer.allocUnsafe(len)
    fd = fs.openSync(path, 'r')
    fs.readSync(fd, buf, 0, len, start)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* 关不掉不影响读数 */ }
    }
  }
}

/**
 * 生成有序 taskId：时间前缀保证目录排序即提交顺序，随机后缀防同秒撞车。
 * `rand` 由调用方给（不在纯函数里取随机源 ⇒ 可测）。
 */
export function newTaskId(nowMs: number, rand: string): string {
  const iso = new Date(nowMs).toISOString() // 2026-10-30T13:35:45.123Z
  const stamp = iso.replace(/[-:]/g, '').replace('T', '').slice(0, 14) // 20261030133545
  return stamp + '-' + rand
}

/** taskId 的合法形状。会拼进文件路径 ⇒ 不校验就是路径穿越。 */
export const TASK_ID_PATTERN = /^[0-9]{14}-[0-9a-f]{6}$/

/** 一次任务的磁盘布局。目录化而非单文件：账本与日志要能分开读。 */
export interface TaskPaths {
  dir: string
  ledger: string
  log: string
  heartbeat: string
}

/** 任务目录下的固定落点。runner.heartbeat 只由 runner 周期写，token 必须匹配 started。 */
export function taskPaths(tasksRoot: string, taskId: string): TaskPaths {
  const dir = tasksRoot + '/' + taskId
  return { dir, ledger: dir + '/ledger.jsonl', log: dir + '/output.log', heartbeat: dir + '/runner.heartbeat' }
}

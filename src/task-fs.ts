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
}

/** 任务目录下的三个固定落点。 */
export function taskPaths(tasksRoot: string, taskId: string): TaskPaths {
  const dir = tasksRoot + '/' + taskId
  return { dir, ledger: dir + '/ledger.jsonl', log: dir + '/output.log' }
}

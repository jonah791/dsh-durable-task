/**
 * dsh-durable-task — 跨重启的长任务执行器。
 *
 * **存在理由**：官方 `jobs-local` 是**进程内注册表**（jobs/README.zh.md:57：
 * 「由随附的进程内注册表管理的任务会随 harness 进程终止而消失」）。所以
 * `run_in_background` 起的长活，web 一重启就没了——而出片、生图、回测、
 * 批量转换这类活恰恰要跑几分钟到几十分钟。
 *
 * **做法**（思路来自 MCP Tasks 的「Task as LiteTopic」，2026-10-30 主人转的文章）：
 *   1. 一个任务一条**追加有序**的账本（`<tasksRoot>/<taskId>/ledger.jsonl`），
 *      **最后一条即当前状态**——不回放、不做状态优先级归约；
 *   2. 执行体经**孤儿化启动器**（`spawn-detached.mjs`）转手启动，脱离 web 进程树
 *      ⇒ Windows 的 `taskkill /T` 沿 ParentProcessId 链遍历时沿不到它；
 *   3. 任务句柄**只在 submitted 事件落盘成功之后**才返回（文章原话：
 *      「任务句柄只在提交消息成功持久化写入之后才返回」）。落盘失败就报错，
 *      绝不返回一个查不到的 taskId。
 *
 * **分层**（这条线是可测性的来源，不是洁癖）：
 *   - `ledger.ts`  纯判断：事件 → 状态。零 IO，可完全离线验。
 *   - `task-fs.ts` 从哪读：路径、pid 探活、读文件尾。只用 node 内建。
 *   - 本文件       注册层：工具 schema + 编排。**只有它 import DSH 宿主包**。
 *     （最初这些都堆在本文件里，结果测试一 import `lib/index.js` 就因缺宿主包而崩。）
 *
 * **与 run_in_background 的分工**（工具描述里也写清，否则模型会选错）：
 *   - 秒级、纯计算、结果马上要 → `run_in_background`（更轻，能自动通知）
 *   - 分钟级、有外部副作用、必须活过重启 → `durable_task`
 *
 * ⚠ **不做的**：不改官方 jobs 语义、不实现「跨进程继续执行同一 job」。那是替换
 * `jobs-local` 的路线，要重塑身份/重启/所有权/观察四套语义（jobs/README.zh.md:128）。
 * 本插件走独立工具路线：改动面小、可一行摘除。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { foldState, parseLedger, serializeEvent, type LedgerEvent } from './ledger.js'
import { newTaskId, probePid, resolveTasksRoot, tailFile, taskPaths, TASK_ID_PATTERN } from './task-fs.js'

export const name = 'durable-task'
export const inject = ['tools'] as const

export interface Config {
  /** 孤儿化启动器路径。默认指向本机已验证的那份；换机器要改这一行。 */
  spawnDetachedPath: string
  /** 任务根目录。空串 ⇒ `<DSH_HOME>/durable-tasks`。 */
  tasksRoot: string
  /** submitted 超过这么久仍无 started ⇒ 判「执行体没起来」（毫秒）。 */
  pendingTimeoutMs: number
  /** collect 时读日志尾部的字节上限（大日志不全读进内存）。 */
  logTailBytes: number
  /** Windows 上执行 command 用的 shell。**默认 bash**：cmd 的 /s 会剥外层引号，含引号的命令会被截断。 */
  shellPath: string
}

export const Config = z.object({
  spawnDetachedPath: z.string().default('E:/alice/self-plugins/dsh-agent-nodeforge/scripts/spawn-detached.mjs'),
  tasksRoot: z.string().default(''),
  pendingTimeoutMs: z.number().default(120_000),
  logTailBytes: z.number().default(8192),
  shellPath: z.string().default('bash'),
})

/** node:fs 的最小面（与 tailFile 的形参对齐——显式传依赖，不在被测模块里直接抓全局）。 */
const NODE_FS = { existsSync, statSync, openSync, readSync, closeSync }

/** 工具执行要用到、由 apply 闭包捕获的东西。 */
interface Deps {
  config: Config
  tasksRoot: string
  /** 本插件安装目录（定位同包的 scripts/runner.mjs）。 */
  selfDir: string
}

/** 读账本 → { 事件, 坏行数 }。文件不存在 ⇒ 空账本（不是错误：可能刚创建）。 */
function readLedger(ledgerPath: string): { events: LedgerEvent[]; badLines: number } {
  if (!existsSync(ledgerPath)) return { events: [], badLines: 0 }
  try {
    return parseLedger(readFileSync(ledgerPath, 'utf8'))
  } catch {
    return { events: [], badLines: 0 }
  }
}

/** 从事件序列里找最近一次 `started` 的 pid（探活用）。 */
function lastStartedPid(events: readonly LedgerEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev !== undefined && ev.type === 'started' && ev.pid !== undefined) return ev.pid
  }
  return undefined
}

/** 折叠 + 探活：状态读数的唯一入口（status / list / cancel 共用，避免算法漂移）。 */
function stateOf(deps: Deps, taskId: string) {
  const paths = taskPaths(deps.tasksRoot, taskId)
  const { events, badLines } = readLedger(paths.ledger)
  const pid = lastStartedPid(events)
  const fold = foldState(events, {
    pidAlive: probePid(pid),
    nowMs: Date.now(),
    pendingTimeoutMs: deps.config.pendingTimeoutMs,
  })
  return { paths, events, badLines, pid, fold }
}

/** 列出全部任务 id（目录名即 id；按名排序 = 按提交时间排序）。 */
function listTaskIds(tasksRoot: string): string[] {
  if (!existsSync(tasksRoot)) return []
  try {
    return readdirSync(tasksRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
  } catch {
    return []
  }
}

export function apply(ctx: Context, config: Config): void {
  const tasksRoot = resolveTasksRoot(config, process.env, homedir())
  // 本插件安装目录：lib/index.js → 上一级即包根，scripts/runner.mjs 在包根下
  const selfDir = join(import.meta.dirname, '..')
  const deps: Deps = { config, tasksRoot, selfDir }

  ctx.tools.register(defineTool({
    name: 'durable_task',
    deferLoading: true,
    description:
      '跨重启的长任务执行器。**与 run_in_background 的分工**：秒级 / 纯计算 / 结果马上要的活 → run_in_background（更轻）；'
      + '分钟级 / 有外部副作用 / **必须活过 web 重启**的活 → durable_task。'
      + 'action=submit 提交（command 整条交给系统 shell；返回 taskId，**只在账本落盘成功后才返回**）；'
      + 'status 查状态（running / done / failed / **dead**——dead = 账本停在 started 但进程已不在，与 failed 不同：活没干完）；'
      + 'collect 收结果（状态 + 日志尾部）；cancel 取消（向执行体发 SIGTERM，终态由执行体自己写）；list 列出任务。'
      + '执行体经孤儿化启动器脱离 web 进程树，所以 web 重启不会杀掉它——这是它与 run_in_background 的根本区别。',
    parameters: {
      action: { type: 'string', required: true, description: 'submit | status | collect | cancel | list' },
      command: { type: 'string', description: 'submit 必填：要执行的命令（整条交给系统 shell；bash 语法请自写 bash -c "..."）' },
      cwd: { type: 'string', description: 'submit 可选：工作目录（缺省 = 提交时的工作目录）' },
      taskId: { type: 'string', description: 'status / collect / cancel 必填：任务 id' },
      limit: { type: 'number', description: 'list 可选：最多列几条（缺省 10，最近的在前）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v) => [{ type: 'text', text: String((v as { text?: string }).text ?? '') }],
    },
    async execute(args) {
      const action = args.action ?? ''

      // ---------- list ----------
      if (action === 'list') {
        const ids = listTaskIds(tasksRoot)
        if (ids.length === 0) return { ok: true, text: '（无任务）目录：' + tasksRoot }
        const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 10
        const recent = ids.slice(-limit).reverse()
        const lines = recent.map((id) => {
          const s = stateOf(deps, id)
          const elapsed = s.fold.elapsedMs !== null ? ' · ' + String(Math.round(s.fold.elapsedMs / 1000)) + 's' : ''
          return '· ' + id + ' [' + s.fold.state + '] ' + s.fold.reason + elapsed
        })
        return { ok: true, text: '任务 ' + String(recent.length) + ' / 共 ' + String(ids.length) + '：\n' + lines.join('\n') }
      }

      // ---------- submit ----------
      if (action === 'submit') {
        const command = (args.command ?? '').trim()
        if (command === '') return { ok: false, text: '✗ submit 需要 command（要执行的整条命令）' }

        const taskId = newTaskId(Date.now(), randomBytes(3).toString('hex'))
        const paths = taskPaths(tasksRoot, taskId)
        const runnerPath = join(selfDir, 'scripts', 'runner.mjs')
        if (!existsSync(runnerPath)) {
          return { ok: false, text: '✗ 执行体缺失：' + runnerPath + '（安装不完整，拒绝提交——提交了也跑不起来）' }
        }
        if (!existsSync(config.spawnDetachedPath)) {
          return { ok: false, text: '✗ 孤儿化启动器缺失：' + config.spawnDetachedPath + '（没有它任务就绑在 web 进程上，拒绝提交）' }
        }

        const cwdArg = (args.cwd ?? '').trim()
        const cwd = cwdArg !== '' ? cwdArg : process.cwd()
        try {
          mkdirSync(paths.dir, { recursive: true })
        } catch (err) {
          return { ok: false, text: '✗ 建任务目录失败：' + String(err) }
        }

        // ★ 先落盘 submitted，再起进程——顺序不能反。
        //   反了的话「进程起来了但账没记」会变成一个查不到的在跑任务。
        try {
          appendFileSync(paths.ledger, serializeEvent({ type: 'submitted', at: new Date().toISOString() }), 'utf8')
        } catch (err) {
          return { ok: false, text: '✗ 账本落盘失败，已放弃提交（返回一个查不到的 taskId 比报错更坏）：' + String(err) }
        }

        // 经孤儿化启动器转手：中间层 spawn 完立刻退出 ⇒ 执行体不在 web 的进程树里
        let launcherPid: number | undefined
        try {
          const isWin = process.platform === 'win32'
          const launcher = spawn(process.execPath, [
            config.spawnDetachedPath,
            paths.log,
            '--',
            process.execPath,
            runnerPath,
            paths.ledger,
            cwd,
            taskId,
            '--',
            // 整条命令交给 shell。Windows 上**默认用 bash 而不是 cmd**：
            // 2026-10-30 实测，`cmd /d /s /c` 的 /s 会剥掉外层引号，于是
            // `node -e "console.log('START' + ...)"` 被截成「Unterminated string constant」；
            // 同一条命令 `bash -c` 正常。shellPath 可在配置里覆盖（如改成 pwsh）。
            ...(isWin ? [config.shellPath, '-c', command] : ['/bin/sh', '-c', command]),
          ], {
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
            cwd,
          })
          launcherPid = launcher.pid
          launcher.unref()
        } catch (err) {
          try {
            appendFileSync(paths.ledger, serializeEvent({ type: 'failed', at: new Date().toISOString(), durationMs: 0, error: '无法启动孤儿化启动器：' + String(err) }), 'utf8')
          } catch { /* 账本已坏，无从记录 */ }
          return { ok: false, text: '✗ 启动失败：' + String(err) }
        }

        return {
          ok: true,
          text: '✓ 已提交 ' + taskId + '\n'
            + '· 命令：' + command + '\n'
            // 诊断行：把「插件以为自己在用什么 shell」印出来。
            // 2026-10-30 排查「改了代码但运行时行为没变」时加的——没有它，
            // 只能靠猜加载了哪份代码；有了它，一眼能看出 config 与平台判断的真值。
            + '· shell：' + (process.platform === 'win32' ? config.shellPath : '/bin/sh')
            + '（platform=' + process.platform + '，config.shellPath=' + String(config.shellPath) + '）\n'
            + '· 工作目录：' + cwd + '\n'
            + '· 启动器 pid：' + String(launcherPid ?? '?') + '（约 150ms 内退出；真执行体 pid 由账本 started 事件记录）\n'
            + '· 账本：' + paths.ledger + '\n'
            + '· 日志：' + paths.log + '\n'
            + '· 用 durable_task status / collect 查——**web 重启后依然查得到**',
        }
      }

      // ---------- status / collect / cancel 都需要 taskId ----------
      const taskId = (args.taskId ?? '').trim()
      if (taskId === '') return { ok: false, text: '✗ ' + action + ' 需要 taskId' }
      if (!TASK_ID_PATTERN.test(taskId)) {
        return { ok: false, text: '✗ taskId 形状不对（应为 <14位时间戳>-<6位hex>）：' + taskId }
      }
      const s = stateOf(deps, taskId)

      if (action === 'status') {
        const elapsed = s.fold.elapsedMs !== null ? ' · 耗时 ' + String(Math.round(s.fold.elapsedMs / 1000)) + 's' : ''
        return {
          ok: true,
          text: '任务 ' + taskId + ' → **' + s.fold.state + '**'
            // 终态不报存活：'done 但 存活 dead' 读起来像出事，其实只是进程跑完退了
            + (s.fold.state === 'running' || s.fold.state === 'pending' ? '（存活 ' + s.fold.liveness + '）' : '')
            + elapsed + '\n'
            + '· ' + s.fold.reason
            + '\n· pid：' + (s.pid !== undefined ? String(s.pid) : '账本未记录')
            + (s.badLines > 0 ? '\n⚠ 账本有 ' + String(s.badLines) + ' 行无法解析（被外力改过或写坏），读数可能不完整' : '')
            + '\n· 事件 ' + String(s.events.length) + ' 条 · ' + s.paths.ledger,
        }
      }

      if (action === 'collect') {
        const tail = tailFile(s.paths.log, config.logTailBytes, NODE_FS)
        const elapsed = s.fold.elapsedMs !== null ? ' · 耗时 ' + (s.fold.elapsedMs / 1000).toFixed(1) + 's' : ''
        return {
          ok: true,
          text: '任务 ' + taskId + ' → **' + s.fold.state + '**' + elapsed + '\n'
            + '· ' + s.fold.reason + '\n'
            + (s.badLines > 0 ? '⚠ 账本有 ' + String(s.badLines) + ' 行无法解析\n' : '')
            + '--- 日志尾部（最多 ' + String(config.logTailBytes) + ' 字节）---\n'
            + (tail === '' ? '（无日志：文件不存在或为空）' : tail),
        }
      }

      if (action === 'cancel') {
        if (s.fold.state === 'done' || s.fold.state === 'failed') {
          return { ok: false, text: '任务已是终态（' + s.fold.state + '），无需取消' }
        }
        if (s.pid === undefined) {
          return { ok: false, text: '✗ 账本没有 pid 可杀。当前状态 ' + s.fold.state + '——若判定执行体根本没起来，按 dead 处理并重派' }
        }
        if (probePid(s.pid) !== true) {
          return { ok: false, text: '✗ pid ' + String(s.pid) + ' 当前不存活（状态 ' + s.fold.state + '），无需取消' }
        }
        try {
          process.kill(s.pid, 'SIGTERM')
        } catch (err) {
          return { ok: false, text: '✗ 发送 SIGTERM 失败：' + String(err) }
        }
        // 不在这里写终态：执行体的信号处理会写 failed。双写会让账本出现两条终态。
        return { ok: true, text: '✓ 已向 pid ' + String(s.pid) + ' 发 SIGTERM。终态由执行体写入账本，稍后用 status 复查' }
      }

      return { ok: false, text: '✗ 未知 action：' + action + '（可用 submit / status / collect / cancel / list）' }
    },
  }))

  ctx.logger.info('durable-task 就绪：账本根 ' + tasksRoot + ' · 孤儿化启动器 ' + config.spawnDetachedPath)
}

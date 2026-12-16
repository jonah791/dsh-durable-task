/**
 * cancel.ts — 取消编排（非纯函数，但可注入 OS 边界，便于离线验真值表）。
 *
 * 证据顺序不能反：
 *   1. 同进程单赢家 claim（inFlight Set；进程重启即消失，不会留下永久锁）；
 *   2. 初始账本 / 探活 / runner 身份（账本 token + 新鲜心跳 + pid 存活）；
 *   3. 才调用终止原语；等待后 runner pid 必须确认不存活；
 *   4. 严格重读账本：读失败、坏行、全序列已有终态都不追加；
 *   5. 仅此时追加 cancelled，且它只声称「runner 已退出、账本无既有终态、原语报告成功」，
 *      不声称任意后代都已停止。
 */
import { appendFileSync, readFileSync } from 'node:fs'
import { foldState, parseLedger, serializeEvent, type LedgerEvent } from './ledger.js'
import {
  probePid as realProbePid,
  taskPaths,
  terminateTaskTree,
  verifyRunnerIdentity,
  type TreeKillResult,
} from './task-fs.js'

export interface CancelResult {
  ok: boolean
  text: string
}

export interface CancellationDeps {
  tasksRoot: string
  pendingTimeoutMs?: number
  now?: () => number
  probePid?: (pid: number | undefined) => boolean | null
  readFile?: (path: string) => string
  appendFile?: (path: string, data: string) => void
  terminate?: (pid: number) => Promise<TreeKillResult>
  sleep?: (ms: number) => Promise<void>
  heartbeatMaxAgeMs?: number
  waitAfterTerminateMs?: number
}

type LedgerRead = { ok: true; events: LedgerEvent[]; badLines: number } | { ok: false; error: string }

function readLedgerStrict(path: string, readFile: (path: string) => string): LedgerRead {
  try {
    const parsed = parseLedger(readFile(path))
    return { ok: true, events: parsed.events, badLines: parsed.badLines }
  } catch (err) {
    return { ok: false, error: String(err) }
  }
}

function lastStarted(events: readonly LedgerEvent[]): LedgerEvent | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev !== undefined && ev.type === 'started') return ev
  }
  return undefined
}

function isTerminalEvent(ev: LedgerEvent): boolean {
  return ev.type === 'finished' || ev.type === 'failed' || ev.type === 'cancelled'
}

/**
 * 创建带同进程单赢家表的取消服务。每个 apply 实例一份，作用域明确是「本进程内」；
 * 跨进程并发不在这个 Set 的保证范围（不给磁盘留崩溃后可能永久的锁）。
 */
export function createCancellation(deps: CancellationDeps): { cancel: (taskId: string) => Promise<CancelResult> } {
  const inFlight = new Set<string>()
  const now = deps.now ?? (() => Date.now())
  const probe = deps.probePid ?? realProbePid
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  const appendFile = deps.appendFile ?? ((path: string, data: string) => { appendFileSync(path, data, 'utf8') })
  const terminate = deps.terminate ?? ((pid: number) => terminateTaskTree(pid))
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))

  async function cancelInner(taskId: string): Promise<CancelResult> {
    const paths = taskPaths(deps.tasksRoot, taskId)
    const before = readLedgerStrict(paths.ledger, readFile)
    if (!before.ok) {
      return { ok: false, text: '✗ 无法读取任务账本：' + before.error + '。未发送终止，未写终态' }
    }
    const started = lastStarted(before.events)
    const pid = started?.pid
    const initialNow = now()
    const fold = foldState(before.events, {
      pidAlive: probe(pid),
      nowMs: initialNow,
      ...(deps.pendingTimeoutMs === undefined ? {} : { pendingTimeoutMs: deps.pendingTimeoutMs }),
    })
    if (fold.state === 'done' || fold.state === 'failed' || fold.state === 'exited_unknown'
      || fold.state === 'cancelled') {
      return { ok: false, text: '任务已是终态（' + fold.state + '），无需取消；不会改写既有终态' }
    }
    if (pid === undefined) {
      return { ok: false, text: '✗ 账本没有 runner pid 可核验。当前状态 ' + fold.state + '——未发送终止，未改写账本' }
    }
    if (fold.state !== 'running') {
      return {
        ok: false,
        text: '✗ 无法确认该 pid 仍是本任务 runner；未发送终止（当前状态 ' + fold.state + '，不能确认仍有可取消的执行体；未改写账本）',
      }
    }

    // 发任何强杀之前：账本 token、新鲜心跳、pid 存活三者必须同时成立。
    // 缺 token（旧任务）/心跳缺失或过期/token 不符/pid 未知都在 verifyRunnerIdentity 内统一拒绝。
    let heartbeatText: string | null = null
    try {
      heartbeatText = readFile(paths.heartbeat)
    } catch {
      heartbeatText = null
    }
    const identity = verifyRunnerIdentity({
      pidAlive: probe(pid),
      token: started?.token,
      heartbeatText,
      nowMs: now(),
      ...(deps.heartbeatMaxAgeMs === undefined ? {} : { maxAgeMs: deps.heartbeatMaxAgeMs }),
    })
    if (!identity.ok || started === undefined) {
      return { ok: false, text: '✗ ' + (identity.ok ? '无法确认该 pid 仍是本任务 runner；未发送终止（账本无 started）' : identity.detail) }
    }

    let killed: TreeKillResult
    try {
      killed = await terminate(pid)
    } catch (err) {
      return { ok: false, text: '✗ 终止原语调用抛错，取消未确认，未写终态：' + String(err) }
    }
    if (!killed.ok) {
      return { ok: false, text: '✗ 取消未确认，未写终态：' + killed.detail + '。请用 status 复查；不能用「已取消」掩盖仍未确认的 runner' }
    }

    await sleep(deps.waitAfterTerminateMs ?? 100)
    const rootAlive = probe(pid)
    if (rootAlive !== false) {
      return {
        ok: false,
        text: '✗ 取消未确认：' + killed.detail + '，但 runner pid ' + String(pid)
          + (rootAlive === true ? ' 仍存活' : ' 存活未知') + '。未写 cancelled；请用 status 复查',
      }
    }

    // runner 已不在，但账本可能已被它写下终态，也可能被写坏或读失败；事实不足就绝不追加。
    const after = readLedgerStrict(paths.ledger, readFile)
    if (!after.ok) {
      return {
        ok: false,
        text: '✗ runner pid ' + String(pid) + ' 已不存活，但重读账本失败：' + after.error
          + '。未写 cancelled，无法确认是否已有终态；请人工核对 ' + paths.ledger,
      }
    }
    if (after.badLines > 0) {
      return {
        ok: false,
        text: '✗ runner pid ' + String(pid) + ' 已不存活，但账本有 ' + String(after.badLines)
          + ' 行无法解析（不完整）。未写 cancelled，不能确认是否已有终态；请人工核对 ' + paths.ledger,
      }
    }
    const terminalIndex = after.events.findIndex(isTerminalEvent)
    if (terminalIndex >= 0) {
      const actual = foldState(after.events.slice(0, terminalIndex + 1), {
        pidAlive: false,
        nowMs: now(),
        ...(deps.pendingTimeoutMs === undefined ? {} : { pendingTimeoutMs: deps.pendingTimeoutMs }),
      })
      return {
        ok: false,
        text: '⚠ 取消晚了一步：账本已有终态 ' + actual.state + '（' + actual.reason
          + '）。没有改写账本，也没有把实际结果报成取消',
      }
    }
    const last = after.events[after.events.length - 1]
    if (last === undefined) {
      return {
        ok: false,
        text: '✗ runner pid ' + String(pid) + ' 已不存活，但账本没有可识别事件（可能被删或清空）；未写 cancelled，请人工核对 ' + paths.ledger,
      }
    }
    if (last.type !== 'started') {
      return {
        ok: false,
        text: '✗ runner pid ' + String(pid) + ' 已不存活，但账本末条是 ' + last.type
          + '，不是 started；未写 cancelled，请人工核对 ' + paths.ledger,
      }
    }
    try {
      appendFile(paths.ledger, serializeEvent({
        type: 'cancelled',
        at: new Date(now()).toISOString(),
        reason: killed.detail,
      }))
    } catch (err) {
      return {
        ok: false,
        text: '✗ runner pid ' + String(pid) + ' 已不存活，但 cancelled 终态写入账本失败：' + String(err)
          + '。未确认取消终态入账，status 可能仍报 dead；请保留此回执人工核对',
      }
    }
    return {
      ok: true,
      text: '✓ 已记录取消终态 cancelled ' + taskId + '：' + killed.detail + '；确认 runner pid ' + String(pid)
        + ' 不再存活，账本追加 cancelled。⚠ 这只表示 runner 已退出、无既有终态且上述终止原语报告成功；'
        + '只覆盖该原语实际处理到的范围，不证明任意后台/脱离进程组的后代已停止。',
    }
  }

  return {
    async cancel(taskId: string): Promise<CancelResult> {
      if (inFlight.has(taskId)) {
        return { ok: false, text: '取消正在处理：' + taskId + '（本进程已有取消调用在处理）；本次未重复终止、未写账本' }
      }
      inFlight.add(taskId)
      try {
        return await cancelInner(taskId)
      } finally {
        inFlight.delete(taskId)
      }
    },
  }
}

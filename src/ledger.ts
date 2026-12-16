/**
 * ledger.ts — 跨重启任务账本的**纯函数**层（无 IO、无时钟、无进程操作）。
 *
 * 为什么抽成纯的：状态判据只要算错一条，读数就会骗人。最坏的一种是
 * 「账本说在跑、进程其实早死了」——它让人以为还有活人在干活，于是既不重派也不收尸。
 * 抽出来之后每条分支都能用**尸体样本**离线验（见 tests/ledger.test.mjs）。
 *
 * 设计来自「Task as LiteTopic」（2026-10-30 主人转的 MCP Tasks 文章）：
 * 一个任务一条**通道内有序**的追加日志，**最后一条记录即当前状态**
 * ——不需要按序回放，也不做状态优先级归约。区别只在载体：那边是 MQ 通道，
 * 这边是一个 JSONL 文件（单机够用，不为此引入消息中间件）。
 *
 * ⚠ 与官方 jobs 的分工：官方 `jobs-local` 是**进程内注册表**，进程终止即消失
 * （jobs/README.zh.md:57）。本账本的存在理由就是补这个缺口——它落在磁盘上，
 * 所以任何新进程（重启后的 web）读同一个文件都能得到同样的结论。
 */

/** 账本里允许的事件类型。**闭集**：未知类型按坏行计入 badLines，不猜语义。 */
export type LedgerEventType = 'submitted' | 'started' | 'finished' | 'failed' | 'cancelled'

/** 一条账本记录。除 type 外全部可选——缺字段是常态，判定要能容。 */
export interface LedgerEvent {
  type: LedgerEventType
  /** ISO 时刻。不可解析时**不参与**超时判定（宁可漏报，不误报）。 */
  at?: string
  /** `started` 带：执行体 pid。缺了表示「不知道」，不表示「死了」。 */
  pid?: number
  /** `started` 带：新 runner 的随机身份 token。旧账本没有；cancel 据此拒绝强杀无凭据任务。 */
  token?: string
  /** `finished` 带：退出码。只有整数 0 才是成功；缺失/非整数不能确认结果。 */
  exitCode?: number
  /** `finished` / `failed` 带：耗时毫秒。 */
  durationMs?: number
  /** `failed` 带：错误说明（写给人看）。 */
  error?: string
  /** `cancelled` 带：取消如何被确认（写给人看）。 */
  reason?: string
}

/**
 * 折叠后的任务状态。
 * `dead` 独立成态——**它不等于 failed**：failed 是「跑完了但失败」，dead 是
 * 「账本说它还在跑，可进程没了」。两者的下一步动作不同（前者收结果，后者重派）。
 */
export type TaskState = 'unknown' | 'pending' | 'running' | 'done' | 'failed' | 'exited_unknown' | 'dead' | 'cancelled'

/**
 * 进程存活**三态**。单独一维、不与 state 合并——因为「读不到」和「不存在」必须分开：
 * 把 pidAlive=null（探不了）折进 true 是乐观（假活），折进 false 是误杀（假死）。
 */
export type Liveness = 'alive' | 'dead' | 'unknown'

/** 折叠输入：注入 nowMs 与 pidAlive，纯函数才可离线测超时与探活分支。 */
export interface FoldOptions {
  /** pid 探活结果。null = 探不了（无 pid / 无权限 / 已回收），**不等于死**。 */
  pidAlive: boolean | null
  /** 「现在」的毫秒时刻。注入而非内部取 Date.now()。 */
  nowMs: number
  /** submitted 超过这个毫秒数仍无 started ⇒ 判 dead（启动失败）。缺省不判。 */
  pendingTimeoutMs?: number
}

/** 折叠结果。`reason` 是人读的一句话，指明这个 state 是怎么来的。 */
export interface FoldResult {
  state: TaskState
  liveness: Liveness
  reason: string
  /** 最后一条**可识别**的事件（坏行不算）。空账本为 null。 */
  last: LedgerEvent | null
  /** 最后一条事件的时刻（毫秒）；不可解析或缺时为 null。 */
  lastAtMs: number | null
  /** 从 submitted 到终态的毫秒数；未终结为 null。 */
  elapsedMs: number | null
}

const EVENT_TYPES: readonly LedgerEventType[] = ['submitted', 'started', 'finished', 'failed', 'cancelled']

/** 类型守卫：只认闭集里的五个值。 */
export function isLedgerEventType(v: unknown): v is LedgerEventType {
  return typeof v === 'string' && (EVENT_TYPES as readonly string[]).includes(v)
}

/** 解析单条记录：形状不对一律 null（由调用方计入 badLines，**不静默吞**）。 */
export function parseEvent(v: unknown): LedgerEvent | null {
  if (typeof v !== 'object' || v === null) return null
  const o = v as Record<string, unknown>
  if (!isLedgerEventType(o.type)) return null
  const out: LedgerEvent = { type: o.type }
  if (typeof o.at === 'string') out.at = o.at
  if (typeof o.pid === 'number' && Number.isFinite(o.pid)) out.pid = o.pid
  if (typeof o.token === 'string' && o.token !== '') out.token = o.token
  if (typeof o.exitCode === 'number' && Number.isFinite(o.exitCode)) out.exitCode = o.exitCode
  if (typeof o.durationMs === 'number' && Number.isFinite(o.durationMs)) out.durationMs = o.durationMs
  if (typeof o.error === 'string') out.error = o.error
  if (typeof o.reason === 'string') out.reason = o.reason
  return out
}

/** ISO → 毫秒；不可解析返回 null（**不当 0 用**——0 会让超时判定立刻成立）。 */
export function atMs(at: string | undefined): number | null {
  if (at === undefined || at === '') return null
  const ms = Date.parse(at)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 解析整个 JSONL 文本：逐行 parse，坏行**计数后跳过**（不抛、不猜）。
 * 返回 `events`（按文件顺序）与 `badLines`——后者非零意味着账本被外力破坏过，要报出来。
 */
export function parseLedger(text: string): { events: LedgerEvent[]; badLines: number } {
  const events: LedgerEvent[] = []
  let badLines = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    let json: unknown
    try {
      json = JSON.parse(line)
    } catch {
      badLines += 1
      continue
    }
    const ev = parseEvent(json)
    if (ev === null) {
      badLines += 1
      continue
    }
    events.push(ev)
  }
  return { events, badLines }
}

/**
 * 事件序列 → 当前状态。**最后一条即当前状态**（通道内有序，无需回放）。
 *
 * 为什么这样判：
 * - 终态（finished/failed）一旦写入就是终态，后面再写什么都不改变它已终结的事实
 *   ——若真有后续写入，那是账本被污染，不在判定里猜。
 * - `started` 之后没有终态 ⇒ 任务「本应在跑」。此时**进程探活**才是真相来源：
 *   探到活着 = running；探到死了 = **dead**（本仓库最想抓的那一态）；
 *   探不了 = running 但 liveness 标 unknown（不乐观也不误杀）。
 * - `submitted` 之后没有 `started` ⇒ 启动窗口。给 pendingTimeoutMs 判超时，
 *   否则永远停在 pending——「起了但从没报到」和「刚提交还没起」在短窗口内同形，
 *   所以这一态只在超时后才判 dead。
 */
export function foldState(events: readonly LedgerEvent[], opts: FoldOptions): FoldResult {
  const liveness: Liveness = opts.pidAlive === true ? 'alive' : opts.pidAlive === false ? 'dead' : 'unknown'
  if (events.length === 0) {
    return { state: 'unknown', liveness, reason: '账本为空（任务可能从未提交，或目录不对）', last: null, lastAtMs: null, elapsedMs: null }
  }
  const last = events[events.length - 1] as LedgerEvent
  const lastAtMs = atMs(last.at)
  const first = events[0] as LedgerEvent
  const startMs = atMs(first.at)
  const submittedMs = first.type === 'submitted' ? startMs : null
  const elapsedMs = submittedMs !== null && lastAtMs !== null && last.type !== 'submitted' && last.type !== 'started'
    ? lastAtMs - submittedMs
    : null

  const base = { liveness, last, lastAtMs, elapsedMs }

  switch (last.type) {
    case 'finished':
      if (last.exitCode === 0) {
        return { ...base, state: 'done', reason: 'runner 报告直接子进程 exit=0（仅此报告；不证明后代已停或业务已完成）' }
      }
      if (typeof last.exitCode === 'number' && Number.isInteger(last.exitCode)) {
        return { ...base, state: 'failed', reason: '已结束但失败（exit=' + String(last.exitCode) + '，非零退出码）' }
      }
      // finished 只说明执行体留下了收尾事件，不说明命令成功。缺失或畸形退出码时
      // 单独给 exited_unknown（已结束但结果未知），既不是空账本的 unknown，也不是 done/failed。
      return { ...base, state: 'exited_unknown', reason: '账本末条 finished 缺少有效整数 exitCode ⇒ 已结束但结果未知，不判成功也不判失败' }
    case 'failed':
      return { ...base, state: 'failed', reason: '执行失败：' + (last.error !== undefined && last.error !== '' ? last.error : '无错误说明') }
    case 'cancelled':
      return { ...base, state: 'cancelled', reason: '已取消：' + (last.reason !== undefined && last.reason !== '' ? last.reason : '已记录取消终态（未附确认范围）') }
    case 'started': {
      if (opts.pidAlive === true) {
        return { ...base, state: 'running', reason: '探到同号进程存在（pid=' + String(last.pid ?? '?') + '；仅存活探测，cancel 会另行核验 runner 身份）' }
      }
      if (opts.pidAlive === false) {
        return { ...base, state: 'dead', reason: '⚠ 账本停在 started，但 pid=' + String(last.pid ?? '?') + ' 已不在 ⇒ 任务没跑完就没了（这不是 failed：活没干完）' }
      }
      return { ...base, state: 'running', reason: '账本停在 started；pid 存活**未知**（' + (last.pid === undefined ? '账本没记 pid' : '探活失败') + '）——不判死也不判活' }
    }
    case 'submitted': {
      const submittedAt = lastAtMs
      if (opts.pendingTimeoutMs !== undefined && submittedAt !== null) {
        const waited = opts.nowMs - submittedAt
        if (waited > opts.pendingTimeoutMs) {
          return { ...base, state: 'dead', reason: '⚠ 已提交 ' + String(Math.round(waited / 1000)) + 's 仍无 started 记录 ⇒ 执行体没起来（启动失败）' }
        }
      }
      return { ...base, state: 'pending', reason: '已提交，等待执行体报到' }
    }
  }
}

/** 一行账本记录 → JSONL 文本（写者侧；保证单行、无换行污染）。 */
export function serializeEvent(ev: LedgerEvent): string {
  return JSON.stringify(ev).replace(/[\r\n]+/g, ' ') + '\n'
}

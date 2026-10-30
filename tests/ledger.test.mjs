/**
 * tests/ledger.test.mjs — 账本纯函数层的回归测试（跑 lib 产物，与运行时同源）。
 *
 * 这一层为什么值得单测：状态判据是全插件**唯一会骗人**的地方。
 * 最坏的一种错是「账本说在跑、进程其实早死了」——它让人以为还有活人在干，
 * 于是既不重派也不收尸，任务就这么静静地烂着。所以每条分支都要有样本，
 * 而且**要有尸体**（下面带 ★ 的用例在错误实现上必然红，不是摆设）。
 *
 * 跑法：node --test tests/ledger.test.mjs（先 tsc -p tsconfig.json 构建）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { foldState, parseLedger, parseEvent, atMs, serializeEvent } from '../lib/ledger.js'
import { newTaskId, taskPaths, probePid, TASK_ID_PATTERN } from '../lib/task-fs.js'

const NOW = Date.parse('2026-10-30T13:00:00.000Z')
const fold = (events, over = {}) => foldState(events, { pidAlive: null, nowMs: NOW, ...over })

test('空账本 ⇒ unknown（不是 pending，不是 done）', () => {
  const r = fold([])
  assert.equal(r.state, 'unknown')
  assert.equal(r.last, null)
  assert.equal(r.elapsedMs, null)
})

test('finished ⇒ done，并带 exitCode 与 elapsed', () => {
  const r = fold([
    { type: 'submitted', at: '2026-10-30T12:59:00.000Z' },
    { type: 'started', at: '2026-10-30T12:59:01.000Z', pid: 1234 },
    { type: 'finished', at: '2026-10-30T12:59:31.000Z', exitCode: 0, durationMs: 30_000 },
  ])
  assert.equal(r.state, 'done')
  assert.equal(r.elapsedMs, 31_000)
  assert.match(r.reason, /exit=0/)
})

test('failed ⇒ failed，理由带错误原文', () => {
  const r = fold([
    { type: 'submitted', at: '2026-10-30T12:59:00.000Z' },
    { type: 'failed', at: '2026-10-30T12:59:05.000Z', error: '命令无法启动' },
  ])
  assert.equal(r.state, 'failed')
  assert.match(r.reason, /命令无法启动/)
})

test('started + pid 存活 ⇒ running / alive', () => {
  const r = fold([{ type: 'started', at: '2026-10-30T12:59:01.000Z', pid: 99 }], { pidAlive: true })
  assert.equal(r.state, 'running')
  assert.equal(r.liveness, 'alive')
})

// ★ 尸体测试（本插件最核心的一条）：账本停在 started，但进程已经没了。
//   错误实现只要「看最后一条事件类型」，就会报 running —— 那就是假活。
test('★ 尸体：started 但 pid 已死 ⇒ dead，不是 running（假活判据）', () => {
  const r = fold([{ type: 'started', at: '2026-10-30T12:59:01.000Z', pid: 99 }], { pidAlive: false })
  assert.equal(r.state, 'dead', '进程没了就必须报 dead —— 报 running 等于谎称还有人在干')
  assert.equal(r.liveness, 'dead')
  assert.match(r.reason, /没跑完/)
  assert.notEqual(r.state, 'failed', 'dead ≠ failed：failed 是跑完但失败，dead 是活没干完就没了')
})

// ★ 尸体测试：探不了 ≠ 死了。把 null 折成 false 是误杀（会让人去重派一个其实在跑的活）。
test('★ 尸体：pid 探活未知（null）⇒ running 但 liveness=unknown，既不判死也不判活', () => {
  const r = fold([{ type: 'started', at: '2026-10-30T12:59:01.000Z', pid: 99 }], { pidAlive: null })
  assert.equal(r.state, 'running')
  assert.equal(r.liveness, 'unknown')
  assert.match(r.reason, /未知/)
})

test('started 但账本没记 pid ⇒ 同样不判死', () => {
  const r = fold([{ type: 'started', at: '2026-10-30T12:59:01.000Z' }], { pidAlive: null })
  assert.equal(r.state, 'running')
  assert.equal(r.liveness, 'unknown')
  assert.match(r.reason, /没记 pid/)
})

test('submitted 未超时 ⇒ pending；超时 ⇒ dead（执行体没起来）', () => {
  const ev = [{ type: 'submitted', at: '2026-10-30T12:59:55.000Z' }] // NOW 是 13:00:00 ⇒ 已过 5s
  assert.equal(fold(ev, { pendingTimeoutMs: 120_000 }).state, 'pending') // 阈值 120s > 5s ⇒ 还在等
  assert.equal(fold(ev, { pendingTimeoutMs: 10_000 }).state, 'pending', '阈值 10s > 已过 5s，仍然不该判死')
  const late = fold(ev, { pendingTimeoutMs: 1_000 }) // 阈值 1s < 已过 5s ⇒ 超时
  assert.equal(late.state, 'dead')
  assert.match(late.reason, /执行体没起来/)
})

test('不给 pendingTimeoutMs ⇒ 永远 pending（不猜超时）', () => {
  const r = fold([{ type: 'submitted', at: '2026-01-01T00:00:00.000Z' }])
  assert.equal(r.state, 'pending')
})

// ★ 时刻不可解析时不判超时 —— 「宁可漏报，不误报」：误报会让人去收尸一个正跑着的任务。
test('★ 尸体：at 不可解析 ⇒ 不因超时判 dead', () => {
  const r = fold([{ type: 'submitted', at: 'not-a-date' }], { pendingTimeoutMs: 1 })
  assert.equal(r.state, 'pending', '时刻读不出来就不能说它超时了')
  assert.equal(atMs('not-a-date'), null)
  assert.equal(atMs(undefined), null)
})

test('parseLedger：坏行计数跳过后继续解析（不抛、不吞）', () => {
  const text = [
    '{"type":"submitted","at":"2026-10-30T12:59:00.000Z"}',
    '这不是 JSON',
    '{"type":"unknown-type"}',
    '{"type":"started","at":"2026-10-30T12:59:01.000Z","pid":7}',
    '',
    '{"type":"finished","at":"2026-10-30T12:59:09.000Z","exitCode":0}',
  ].join('\n')
  const { events, badLines } = parseLedger(text)
  assert.equal(events.length, 3, '三条合法事件')
  assert.equal(badLines, 2, '非 JSON 与未知 type 各计一行坏行')
  assert.equal(events[2].type, 'finished')
})

test('parseEvent：非对象 / 缺 type / 类型不在闭集 ⇒ null', () => {
  assert.equal(parseEvent(null), null)
  assert.equal(parseEvent(42), null)
  assert.equal(parseEvent({}), null)
  assert.equal(parseEvent({ type: 'bogus' }), null)
  assert.equal(parseEvent({ type: 'started', pid: 'not-number' })?.pid, undefined, '错类型的字段丢弃而不是带进来')
})

test('serializeEvent：单行、以换行结尾（换行污染会让一行变两条记录）', () => {
  const s = serializeEvent({ type: 'failed', at: '2026-10-30T12:59:00.000Z', error: '第一行\n第二行' })
  assert.equal(s.split('\n').length, 2, '只有结尾一个换行')
  assert.ok(s.endsWith('\n'))
  assert.equal(parseLedger(s).badLines, 0)
})

test('newTaskId：形状固定、同毫秒不同随机 → 不同 id、按名排序即按时间排序', () => {
  const a = newTaskId(NOW, 'aaaaaa')
  const b = newTaskId(NOW, 'bbbbbb')
  assert.match(a, /^[0-9]{14}-[0-9a-f]{6}$/)
  assert.notEqual(a, b)
  const earlier = newTaskId(NOW - 60_000, 'zzzzzz')
  assert.ok(earlier < a, '早提交的 id 字典序更小 —— list 排序才有意义')
})

test('taskPaths：账本与日志同目录、文件名固定', () => {
  const p = taskPaths('E:/x/durable-tasks', '20261030125900-abcdef')
  assert.equal(p.ledger, 'E:/x/durable-tasks/20261030125900-abcdef/ledger.jsonl')
  assert.equal(p.log, 'E:/x/durable-tasks/20261030125900-abcdef/output.log')
})

test('probePid：自己必然 alive；没 pid 必然 unknown（不是 dead）', () => {
  assert.equal(probePid(process.pid), true, '当前进程必然存在')
  assert.equal(probePid(undefined), null, '「账本没记 pid」不等于「进程没了」')
})

// 不存在的 pid：ESRCH ⇒ false；某些平台下可能抛别的码 ⇒ null。
// 这里**只断言必然成立的部分**（不是 true、不抛）——不断言一个我控制不了的具体值，
// 否则就是拿一个不确定的读数去换绿色。
test('probePid：不存在的 pid ⇒ 不许判 true，且不抛', () => {
  let r
  assert.doesNotThrow(() => { r = probePid(999_999_999) })
  assert.notEqual(r, true, '几乎不可能存在的 pid 不许被判成活着')
  assert.ok(r === false || r === null, 'ESRCH 判 false，其余未知判 null')
})

test('TASK_ID_PATTERN 与 newTaskId 产出一致（形状校验不能跟生成器脱节）', () => {
  assert.match(newTaskId(NOW, 'abcdef'), TASK_ID_PATTERN)
  assert.doesNotMatch('../etc/passwd', TASK_ID_PATTERN, '路径穿越形态必须被拒')
  assert.doesNotMatch('20261030125900-ABCDEF', TASK_ID_PATTERN, '大写 hex 不在生成器输出里')
})

// Renderer event-merge smoke: exercise the pure turn model without Electron.
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-turn-model.cjs')
const mergeOutfile = path.join(root, 'out', 'smoke-event-merge.cjs')
const typesOutfile = path.join(root, 'out', 'smoke-shared-types.cjs')
const workerExecOutfile = path.join(root, 'out', 'smoke-turn-model-worker-exec.cjs')
const reactStub = {
  name: 'stub-react',
  setup(builder) {
    builder.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'react-stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
      contents: [
        'let slot = null;',
        'export const useRef = (v) => { if (!slot) slot = { current: v }; return slot; };',
        'export const useMemo = (fn) => fn();',
        'globalThis.__resetTurnModelReactStub = () => { slot = null; };'
      ].join('\n'),
      loader: 'js'
    }))
  }
}
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/turnModel.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  plugins: [reactStub]
})
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/eventMerge.ts')],
  outfile: mergeOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
await build({
  entryPoints: [path.join(root, 'src/shared/types.ts')],
  outfile: typesOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
await build({
  entryPoints: [path.join(root, 'src/renderer/src/components/task/workerExecution.ts')],
  outfile: workerExecOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const {
  buildTurns,
  buildTurnTimeline,
  useTurnTimeline,
  mergeTurnUsage,
  mergeWorkLogEntries,
  findLastReportItemIndex
} = await import(pathToFileURL(outfile).href)
const { mergeTaskEvents } = await import(pathToFileURL(mergeOutfile).href)
const { extractProtocolAction, extractMonitorEventData, PROTOCOL_ACTION_EVENT_TYPE, FEEDBACK_BOUNDARY_EVENT_TYPE, isFeedbackBoundaryEvent } = await import(pathToFileURL(typesOutfile).href)
const { filterWorkerExecutionEvents, resolveWorkerExecution } = await import(pathToFileURL(workerExecOutfile).href)
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) process.exitCode = 1
}
const event = (seq, kind, text, data) => ({ seq, ts: seq, kind, ...(text === undefined ? {} : { text }), ...(data === undefined ? {} : { data }) })

// 真实 CLI 批身份，含冻结前缀、同 seq 替换和中途再次掉线。恢复不能依赖 final。
const batch = (seq, kind, text, data, turn = 'live') => ({
  ...event(seq, kind, text, data), eventId: `agentdeck:batch:${turn}:${seq}`
})
const warning = Object.freeze(batch(8, 'error', 'Reconnecting... 1/5'))
const pending = [
  event(1, 'user', 'A'), event(2, 'final', 'a'), event(3, 'user', 'B'), event(4, 'final', 'b'),
  event(5, 'user', 'C'), event(6, 'final', 'c'), event(7, 'user', 'D'), warning,
  batch(9, 'usage'), batch(10, 'text', '  '), batch(11, 'status', 'codex 1234…'),
  batch(12, 'tool', 'Bash', { phase: 'result', ok: false }), batch(13, 'text', '旧轮迟到', undefined, 'old')
]
const replay = (events) => {
  const model = useTurnTimeline(events, 'p')
  assert.deepEqual(model, buildTurnTimeline(events, 'p'))
  return model.turns.at(-1)
}
globalThis.__resetTurnModelReactStub()
assert.deepEqual(replay(pending).pendingRetries, [warning])
const resumed = [...pending, { ...batch(14, 'text', '已恢复'), type: 'text.delta', durability: 'live' }]
const recovered = replay(resumed)
assert.equal(recovered.done, false)
assert.equal(recovered.pendingRetries, undefined)
assert.equal(recovered.items[0].work[0], warning)
const again = batch(15, 'error', 'stream disconnected before completion')
const dropped = [...resumed, again]
assert.deepEqual(replay(dropped).pendingRetries, [again])
assert.equal(replay([...dropped, batch(16, 'tool', 'Bash', { phase: 'started' })]).pendingRetries, undefined)
assert.deepEqual(replay([...dropped, batch(16, 'usage')]).pendingRetries, [again])
assert.equal(replay([batch(1, 'status', 'Pi 正在自动重试 (1/2)…'), batch(2, 'status', 'Pi 自动重试成功，继续执行')]).pendingRetries, undefined)
globalThis.__resetTurnModelReactStub()

const scope = { runId: 'r', turnId: 't' }
const retryError = { ...warning, execution: scope }
const inspect = (extra, host = {}) => resolveWorkerExecution([retryError, ...extra], { ...scope, ...host })
assert.equal(inspect([{ ...event(9, 'text', '迟到'), execution: { ...scope, runId: 'old' } }]).error, warning.text)
for (const progress of [event(9, 'text', '恢复'), event(9, 'tool', 'Read', { phase: 'result', ok: true })]) {
  const view = inspect([{ ...progress, execution: scope }])
  assert.equal(view.status, 'running')
  assert.equal(view.error, undefined)
  assert.equal(view.endedAt, undefined)
  assert.equal(view.events[0], retryError)
}
assert.equal(inspect([], { status: 'done' }).error, undefined)
for (const status of ['failed', 'cancelled']) {
  const view = inspect([{ ...event(9, 'text', '消息'), execution: scope }], { status, error: '终止原因', endedAt: 10 })
  assert.equal(view.status, status)
  assert.equal(view.error, '终止原因')
  assert.equal(view.endedAt, 10)
}
ok(true, 'retry progress clears transient errors before final without changing logs or terminal failures')

const merged = mergeTaskEvents([event(2, 'text', 'old'), event(1, 'user', 'first')], [event(2, 'text', 'new'), event(3, 'final', 'done')])
ok(merged.map((item) => item.seq).join(',') === '1,2,3' && merged[1].text === 'new', 'live events replace duplicate seq and remain ordered')

const mergeReference = (current, incoming) => {
  if (!incoming.length) return current
  const bySeq = new Map()
  for (const item of [...current, ...incoming]) bySeq.set(item.seq, item)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}
const mergeCases = [
  [[], [event(3, 'text', 'a')]],
  [[event(1, 'text', 'a')], []],
  [[event(1, 'text', 'a')], [event(2, 'text', 'b'), event(3, 'text', 'c')]],
  [[event(1, 'text', 'a'), event(3, 'text', 'c')], [event(2, 'text', 'b')]],
  [[event(1, 'text', 'a'), event(3, 'text', 'c')], [event(3, 'text', 'new')]],
  [[event(1, 'text', 'a'), event(3, 'text', 'c')], [event(0, 'user', 'start'), event(3, 'final', 'replacement')]],
  [[event(2, 'text', 'a'), event(1, 'text', 'b'), event(2, 'text', 'c')], [event(2, 'text', 'd'), event(0, 'user', 'start'), event(2, 'final', 'last')]]
]
let seed = 1729
const random = (limit) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit }
for (let i = 0; i < 300; i++) {
  let current = Array.from({ length: random(80) }, (_, n) => event(random(100), 'text', `current-${n}`))
  let incoming = Array.from({ length: random(25) }, (_, n) => event(random(100), 'text', `incoming-${n}`))
  if (i % 3) current = mergeReference([], current)
  if (i % 2) incoming = mergeReference([], incoming)
  mergeCases.push([current, incoming])
}
for (const [current, incoming] of mergeCases) {
  const before = structuredClone([current, incoming])
  Object.freeze(current)
  Object.freeze(incoming)
  const result = mergeTaskEvents(current, incoming)
  assert.deepEqual(result, mergeReference(current, incoming))
  assert.deepEqual([current, incoming], before)
  if (!incoming.length) assert.equal(result, current)
}
ok(true, `${mergeCases.length} differential merges preserve ordering, replacement and input immutability`)

const turns = buildTurns([
  event(1, 'user', '首轮任务'),
  event(2, 'text', '流式 '),
  event(3, 'text', '回复'),
  event(4, 'tool', 'read_file', { phase: 'started' }),
  event(5, 'tool', 'read_file', { phase: 'result', ok: true }),
  event(6, 'usage', undefined, { inputTokens: 10, outputTokens: 5 }),
  event(7, 'final', '流式 回复'),
  event(8, 'user', '追问'),
  event(9, 'text', '第二轮'),
  event(10, 'final', '第二轮')
], 'fallback prompt')
ok(turns.length === 2, 'user events split independent turns')
ok(turns[0].items.filter((item) => item.type === 'work').length === 1, 'tool events merge into one work block')
ok(turns[0].items.filter((item) => item.type === 'final').length === 1, 'final matching streamed text is not duplicated')
ok(turns[0].usage?.inputTokens === 10 && turns[0].usage?.outputTokens === 5, 'usage event is attached to its turn')
ok(turns[1].items.some((item) => item.type === 'final' && item.text === '第二轮'), 'later final response is preserved')

const implicit = buildTurns([event(1, 'text', 'a'), event(2, 'final', 'b')], 'implicit')
ok(implicit.length === 1 && implicit[0].userText === 'implicit', 'prompt fills an event stream without user marker')

// 截断残影场景（真实事故：服务端流中途断流，终态补发完整全文）：
// 流式文本在 <delegate> 标签中途断掉，状态事件关闭气泡，终态带来闭合后的完整全文。
// 断言：残影气泡被收敛，只留一个含完整标记的终态气泡。
const partial = '审计完成 <delegate to="zcode" reason="r">单A</delegate> <delegate to="dsh" reason="r2">目标：视觉'
const full = '审计完成 <delegate to="zcode" reason="r">单A</delegate> <delegate to="dsh" reason="r2">目标：视觉层级与交互打磨</delegate>'
const truncated = buildTurns([
  event(1, 'user', '回灌'),
  event(2, 'tool', 'view', { phase: 'started' }),
  event(3, 'tool', 'view', { phase: 'result', ok: true }),
  event(4, 'text', partial),
  event(5, 'status', 'session:thinking'),
  event(6, 'final', full)
], 'x')
ok(truncated.length === 1, 'truncated stream stays in one turn')
ok(truncated[0].items.filter((item) => item.type === 'text' || item.type === 'final').length === 1, 'truncated partial bubble collapses into the final (no duplicate reply)')
ok(truncated[0].items.some((item) => item.type === 'final' && item.text === full), 'surviving bubble carries the complete final text')
ok(truncated[0].items.filter((item) => item.type === 'work').length === 2, 'work blocks around the bubble are preserved')

// 多消息回合：终态只含最后一条消息（zcode 语义），前一条消息的气泡必须保留
const multi = buildTurns([
  event(1, 'user', '任务'),
  event(2, 'text', '第一段中间回复'),
  event(3, 'tool', 'Bash', { phase: 'started' }),
  event(4, 'tool', 'Bash', { phase: 'result', ok: true }),
  event(5, 'text', '第二段最终汇报'),
  event(6, 'final', '第二段最终汇报')
], 'x')
ok(multi[0].items.filter((item) => item.type === 'text' || item.type === 'final').length === 2, 'last-message final keeps the earlier message bubble')
ok(multi[0].items.filter((item) => item.type === 'final').length === 1 && multi[0].items[0].type === 'text', 'last open text is promoted to the final')

// 流式回复被中途 status 工作项切碎（真实事故 YOU-85：子任务在领队流式中提前接单，
// runner 发「⚡ 已接单」status 关闭了正在流式的气泡），终态只含最后一条消息全文：
// 之前的碎片必须被终态吸收，否则同一回复显示两遍。注意回合里必须有更早的中间消息，
// 否则整回合包含判断（fullFinal ⊇ fullStreamed）会先兜住、测不到该路径。
const split = buildTurns([
  event(1, 'user', '带队修 bug'),
  event(2, 'text', '先看结构。'),
  event(3, 'tool', 'Bash', { phase: 'started' }),
  event(4, 'tool', 'Bash', { phase: 'result', ok: true }),
  event(5, 'text', '根因定位完毕，现在派发修复：'),
  event(6, 'text', '<delegate to="zcode">实现补丁</delegate>'),
  event(7, 'status', '⚡ 已接单：ZCode ← 实现补丁'),
  event(8, 'text', ' <round outcome="action"/>'),
  event(9, 'final', '根因定位完毕，现在派发修复：<delegate to="zcode">实现补丁</delegate> <round outcome="action"/>')
], 'x')
ok(split[0].items.filter((item) => item.type === 'text' || item.type === 'final').length === 2, 'status-split fragments of the last message absorb into one final (no duplicate reply)')
ok(split[0].items.some((item) => item.type === 'final' && item.text.startsWith('根因定位完毕')), 'surviving bubble is the single final')
ok(split[0].items.some((item) => item.type === 'text' && item.text === '先看结构。'), 'earlier message bubble is preserved')
ok(split[0].items.some((item) => item.type === 'work' && item.work.some((workEvent) => workEvent.kind === 'status')), 'mid-stream status note survives as a work block')

// 终态不包含流式碎片（两段互不相干）：不得误吸收，宁可并存也不丢内容
const unrelated = buildTurns([
  event(1, 'user', '任务'),
  event(2, 'text', '流式残片'),
  event(3, 'status', '⚡ 已接单：X ← foo'),
  event(4, 'text', '尾段'),
  event(5, 'final', '终态是别的内容')
], 'x')
ok(unrelated[0].items.some((item) => item.type === 'text' && item.text === '流式残片'), 'fragments not contained in the final are kept')
ok(unrelated[0].items.some((item) => item.type === 'final' && item.text === '终态是别的内容'), 'unrelated final still lands once')

// 空 final（zcode 以 response || error || '' 兜底发出）：已流式的正文必须保留，只收口
const blankFinal = buildTurns([
  event(1, 'user', '任务'),
  event(2, 'text', '这段回复必须留下'),
  event(3, 'final', '   ')
], 'x')
ok(blankFinal[0].items.some((item) => item.type === 'text' && item.closed && item.text === '这段回复必须留下'), 'blank final closes the streamed bubble instead of wiping it')
ok(!blankFinal[0].items.some((item) => item.type === 'final'), 'blank final does not create an empty final bubble')

// 复述去重：领队在回灌评估回合复述旧派单标记，展示层只保留首张卡片；新单不受影响
const restated = buildTurns([
  event(1, 'user', '带队'),
  event(2, 'text', '开工 <delegate to="zcode" reason="r">实现 A</delegate>'),
  event(3, 'final', '开工 <delegate to="zcode" reason="r">实现 A</delegate>'),
  event(4, 'text', '评估：单已交付 <delegate to="zcode" reason="r">实现 A</delegate>，另派 <delegate to="dsh" reason="n">实现 B</delegate>'),
  event(5, 'final', '评估：单已交付 <delegate to="zcode" reason="r">实现 A</delegate>，另派 <delegate to="dsh" reason="n">实现 B</delegate>')
], 'x')
const countMarker = (marker) => restated.flatMap((turn) => turn.items).filter((item) => item.type !== 'work').reduce((n, item) => n + item.text.split(marker).length - 1, 0)
ok(countMarker('<delegate to="zcode"') === 1, 'restated delegate marker is stripped (first occurrence kept)')
ok(countMarker('<delegate to="dsh"') === 1, 'fresh delegate marker in a later turn is preserved')
ok(restated[1].items.some((item) => item.type === 'final' && item.text.includes('评估：单已交付')), 'surrounding prose of a restated marker survives')

// MCP 协议动作事件（type='agentdeck.action'）：
// 1. 同一在途工具调用的 started/result 不被动作卡片撕裂成两段 worklog；
// 2. 派单动作闭合之后再发起的新工具调用必须留在派单卡下方开启新 worklog（真正隔断对话流）；
// 3. 终态收敛时动作卡片完整保留。
const actionEvent = (seq, action, text = '') => ({ seq, ts: seq, kind: 'status', type: 'agentdeck.action', text, data: { action } })
const mcpTurns = buildTurns([
  event(1, 'user', '拆任务并行做'),
  event(2, 'text', '我把任务派给两位队员。'),
  event(3, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'started' }),
  actionEvent(4, { kind: 'delegate', to: 'Claude', reason: '核心实现', prompt: '完成模块 A 实现并补齐单测' }, '⚡ 委派 → Claude'),
  event(5, 'status', '⚡ 已接单：Claude ← 完成模块 A'),
  event(6, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'result', ok: true, durationMs: 18 }),
  event(7, 'tool', 'mcp__agentdeck__agentdeck_record_round', { phase: 'started' }),
  actionEvent(8, { kind: 'round', outcome: 'action', reason: '已派单' }, '领队评估：action'),
  event(9, 'tool', 'mcp__agentdeck__agentdeck_record_round', { phase: 'result', ok: true, durationMs: 4 }),
  event(10, 'text', '已派发并记录本轮状态。'),
  event(11, 'final', '我把任务派给两位队员。\n已派发并记录本轮状态。')
], 'x')
ok(mcpTurns.length === 1, 'mcp action turn stays in one turn')
const mcpWorks = mcpTurns[0].items.filter((item) => item.type === 'work')
ok(mcpWorks.length === 2, 'subsequent tool after delegate card starts a new worklog instead of merging back above the card')
ok(
  mcpWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'started')
  && mcpWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'result'),
  'dispatch started and result stay paired in the pre-card worklog'
)
ok(mcpTurns[0].items.filter((item) => item.type === 'action').length === 2, 'mcp protocol action cards survive final convergence')
ok(mcpTurns[0].items.some((item) => item.type === 'action' && item.action.kind === 'delegate' && item.action.to === 'Claude' && item.action.prompt === '完成模块 A 实现并补齐单测'), 'delegate action retains full untruncated prompt')
ok(mcpTurns[0].items.some((item) => item.type === 'action' && item.action.kind === 'round' && item.action.outcome === 'action'), 'round action is extracted cleanly')

// 领队追问子单（kind: 'followup'）：结构化提取 + 时间线卡片化 + 文本流隔断
const followupAction = { kind: 'followup', to: '疾风码手', childId: 'task-child-1', reason: '补充边界单测', prompt: '把 token 恰好等于过期时间戳的边界改成拒绝，补一条单测后重跑验证' }
const followupExtracted = extractProtocolAction({ type: PROTOCOL_ACTION_EVENT_TYPE, data: { action: followupAction } })
ok(followupExtracted !== null && followupExtracted.kind === 'followup' && followupExtracted.to === '疾风码手' && followupExtracted.childId === 'task-child-1' && followupExtracted.prompt === followupAction.prompt && followupExtracted.reason === '补充边界单测', 'extractProtocolAction extracts kind followup with to/childId/reason/prompt intact')
ok(extractProtocolAction({ type: PROTOCOL_ACTION_EVENT_TYPE, data: { action: { kind: 'followup', to: 'x', prompt: 'p' } } }) === null, 'followup without childId is rejected by extractProtocolAction')
const followupTurns = buildTurns([
  event(1, 'user', '继续追问子单'),
  event(2, 'text', '子单方向不对，我补一条追问。'),
  event(3, 'tool', 'mcp__agentdeck__agentdeck_followup_worker', { phase: 'started' }),
  actionEvent(4, followupAction, '↳ 追问 → 疾风码手'),
  event(5, 'tool', 'mcp__agentdeck__agentdeck_followup_worker', { phase: 'result', ok: true, durationMs: 12 }),
  event(6, 'text', '追问已下发。'),
  event(7, 'final', '追问已下发。')
], 'x')
ok(followupTurns.length === 1, 'followup action stays in one turn')
const followupActionItem = followupTurns[0].items.find((item) => item.type === 'action' && item.action.kind === 'followup')
ok(followupActionItem !== undefined && followupActionItem.action.to === '疾风码手' && followupActionItem.action.childId === 'task-child-1', 'buildTurns emits a followup action item carrying to/childId')
const followupWorks = followupTurns[0].items.filter((item) => item.type === 'work')
ok(followupWorks.length === 1 && followupWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'started') && followupWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'result'), 'followup started/result pair stays in the pre-card worklog (card does not orphan tool halves)')
const followupFinalItem = followupTurns[0].items.find((item) => item.type === 'final')
ok(followupActionItem !== undefined && followupTurns[0].items.indexOf(followupActionItem) < followupTurns[0].items.indexOf(followupFinalItem), 'followup card renders before the trailing final bubble')
const followupTextIdx = followupTurns[0].items.findIndex((item) => item.type === 'text' && item.text === '子单方向不对，我补一条追问。')
const followupActIdx = followupTurns[0].items.indexOf(followupActionItem)
ok(followupTextIdx >= 0 && followupActIdx > followupTextIdx && followupTurns[0].items.findIndex((item) => item.type === 'final') > followupActIdx, 'followup action interrupts the text flow and precedes the final bubble')

// 跨轮回执隔断回归（真实反馈：派单后子单完成回灌，不能继续塞回上一轮已折叠的 worklog）：
// 场景 A：首轮有 final，随后第 1 轮回灌先跑 MCP 工具再出正文
const mcpRoundTrip = buildTurns([
  event(1, 'user', '重构模块并补测'),
  event(2, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'started' }),
  actionEvent(3, { kind: 'delegate', to: 'Codex', reason: '实现', prompt: '实现模块 A' }, '⚡ 委派 → Codex'),
  event(4, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  event(5, 'text', '已派给 Codex，等待回报。'),
  event(6, 'final', '已派给 Codex，等待回报。'),
  event(7, 'status', '第 1 轮：1 个子任务已在流式中提前接单'),
  event(8, 'status', '单 #1 worktree 已提前归池（下一轮派单秒级换基线复用）'),
  event(9, 'status', '第 1 轮结果已回灌，等待领队继续'),
  event(10, 'status', 'claude claude-sonnet-4-6'),
  event(11, 'tool', 'mcp__agentdeck__agentdeck_read_report', { phase: 'started' }),
  event(12, 'tool', 'mcp__agentdeck__agentdeck_read_report', { phase: 'result', ok: true }),
  event(13, 'tool', 'mcp__agentdeck__agentdeck_submit_review', { phase: 'started' }),
  actionEvent(14, { kind: 'review', of: '#1', verdict: 'pass', note: '验收通过' }, '单 #1 审核通过'),
  event(15, 'tool', 'mcp__agentdeck__agentdeck_submit_review', { phase: 'result', ok: true }),
  event(16, 'text', '审核通过，已汇总完成。'),
  event(17, 'final', '审核通过，已汇总完成。')
], 'x')
// 正文审核：回复里已有 <review> 标记，留痕事件不另画卡片、不在 final 之后另开回合
const textReview = buildTurns([
  event(1, 'user', '派单'),
  event(2, 'final', '<review of="#1" verdict="pass"/> 完成。'),
  actionEvent(3, { kind: 'review', of: '#1', verdict: 'pass', fromText: true }, '单 #1 审核通过')
], 'x')
ok(textReview.length === 1 && !textReview[0].items.some((item) => item.type === 'action'), 'text-channel review stays in its own turn without a duplicate card')
ok(mcpRoundTrip.length === 2, 'worker feedback opens a dedicated second turn')
ok(mcpRoundTrip[0].done === true && mcpRoundTrip[0].items.filter((i) => i.type === 'work').length === 1 && mcpRoundTrip[0].items.filter((i) => i.type === 'action').length === 1, 'round 1 keeps only its own worklog and delegate card')
ok(mcpRoundTrip[1].sysNotes.some((n) => n.includes('第 1 轮结果已回灌')), 'round 2 carries the feedback banner at its head')
ok(mcpRoundTrip[1].items.filter((i) => i.type === 'work').length === 1 && mcpRoundTrip[1].items.some((i) => i.type === 'action' && i.action.kind === 'review'), 'round 2 receipt tools and review chip live in turn 2 (never merged into turn 1 worklog)')

// 场景 B：首轮纯派单无正文（codex/agy 常见：不发 final），回灌状态仍必须收口首轮并切出第 2 回合
const mcpSilentRound1 = buildTurns([
  event(1, 'user', '派给 Claude 改一下'),
  event(2, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'started' }),
  actionEvent(3, { kind: 'delegate', to: 'Claude', prompt: '修改 A' }, '⚡ 委派 → Claude'),
  event(4, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  event(5, 'usage', undefined, { inputTokens: 100, outputTokens: 20 }),
  event(6, 'status', '第 1 轮结果已回灌，等待领队继续'),
  event(7, 'tool', 'mcp_agentdeck_agentdeck_submit_review', { phase: 'started' }),
  actionEvent(8, { kind: 'review', of: '#1', verdict: 'pass' }, '单 #1 审核通过'),
  event(9, 'tool', 'mcp_agentdeck_agentdeck_submit_review', { phase: 'result', ok: true }),
  event(10, 'final', '已验收完成。')
], 'x')
ok(mcpSilentRound1.length === 2 && mcpSilentRound1[0].done === true, 'feedback banner closes silent round 1 (no final) and opens turn 2')
ok(mcpSilentRound1[0].items.filter((i) => i.type === 'work').length === 1 && mcpSilentRound1[1].items.filter((i) => i.type === 'work').length === 1, 'silent round 1 and round 2 have separate worklogs')

// 场景 C：无回灌横幅时，turn.done 后直接出现新一轮工具调用同样立即切新回合
const mcpDoneThenTool = buildTurns([
  event(1, 'user', '先查再答'),
  event(2, 'final', '首轮完毕'),
  event(3, 'usage', undefined, { inputTokens: 50, outputTokens: 10 }),
  event(4, 'tool', 'mcp__agentdeck__agentdeck_read_report', { phase: 'started' }),
  event(5, 'tool', 'mcp__agentdeck__agentdeck_read_report', { phase: 'result', ok: true }),
  event(6, 'final', '第二轮完毕')
], 'x')
ok(mcpDoneThenTool.length === 2 && mcpDoneThenTool[0].usage?.inputTokens === 50, 'trailing usage stays on turn 1 while post-done tool opens turn 2')
ok(mcpDoneThenTool[1].items.some((i) => i.type === 'work') && mcpDoneThenTool[1].items.some((i) => i.type === 'final' && i.text === '第二轮完毕'), 'turn 2 owns its own tool worklog and final bubble')

// 回合真实起始时间戳（startedAt）：回合开启事件（user / 首事件 / 回灌横幅 / turn.done 后新事件）
// 的 ts 必须原样写进 turn.startedAt；仅靠 prompt 兜底构造的空回合不伪造时间戳。
ok(turns[0].startedAt === 1 && turns[1].startedAt === 8, 'user events seed each turn with the triggering event ts')
ok(implicit[0].startedAt === 1, 'implicit plain-text (no tool) turn starts at its first event ts')
ok(mcpRoundTrip[1].startedAt === 9, 'feedback banner opens the next turn at the feedback event ts')
ok(mcpSilentRound1[1].startedAt === 6, 'silent round feedback opens turn 2 at the feedback event ts')
ok(mcpDoneThenTool[1].startedAt === 4, 'post-done new turn starts at its first event ts')
const promptOnly = buildTurns([], '仅提示词兜底回合')
ok(promptOnly.length === 1 && promptOnly[0].startedAt === undefined, 'prompt-only fallback turn does not fabricate startedAt')

// MCP 任务与代码块保护：dedupeDelegateCards 不得误删 MCP 正文或代码块/行内代码里的重复 <delegate> 示例
const mcpDocTurns = buildTurns([
  event(1, 'user', '解释旧派单协议'),
  event(2, 'final', '示例：<delegate to="zcode">实现 A</delegate>'),
  event(3, 'user', '再举一次同例'),
  event(4, 'final', '复述：<delegate to="zcode">实现 A</delegate>')
], 'x', { dedupeXmlDelegates: false })
const mcpDocCount = mcpDocTurns.flatMap((t) => t.items).filter((i) => i.type === 'final').reduce((n, i) => n + i.text.split('<delegate to="zcode"').length - 1, 0)
ok(mcpDocCount === 2, 'dedupeXmlDelegates=false preserves repeated <delegate> prose in MCP tasks')

const inferredMcpTurns = buildTurns([
  event(1, 'user', '派单并讨论'),
  actionEvent(2, { kind: 'delegate', to: 'Claude', prompt: '实现' }, '⚡ 委派 → Claude'),
  event(3, 'final', '参考 <delegate to="zcode">实现 A</delegate>'),
  event(4, 'user', '继续讨论'),
  event(5, 'final', '再次参考 <delegate to="zcode">实现 A</delegate>')
], 'x')
const inferredMcpCount = inferredMcpTurns.flatMap((t) => t.items).filter((i) => i.type === 'final').reduce((n, i) => n + i.text.split('<delegate to="zcode"').length - 1, 0)
ok(inferredMcpCount === 2, 'timeline with structured MCP actions automatically skips XML delegate stripping')

const promptCodeTurns = buildTurns([
  event(1, 'user', '看文档'),
  event(2, 'final', '行内代码 `<delegate to="zcode">实现 A</delegate>`'),
  event(3, 'user', '看第二遍'),
  event(4, 'final', '围栏代码：\n```xml\n<delegate to="zcode">实现 A</delegate>\n```')
], 'x')
const promptCodeCount = promptCodeTurns.flatMap((t) => t.items).filter((i) => i.type === 'final').reduce((n, i) => n + i.text.split('<delegate to="zcode"').length - 1, 0)
ok(promptCodeCount === 2, 'Prompt mode dedupe skips <delegate> inside inline code and fenced code blocks')

// ==================== collectCodeRanges：CommonMark 块边界（引用/列表/缩进代码块） ====================
const codeRangesOutfile = path.join(root, 'out', 'smoke-code-ranges.cjs')
await build({
  entryPoints: [path.join(root, 'src/renderer/src/utils/markdownCodeRanges.ts')],
  outfile: codeRangesOutfile,
  bundle: true, platform: 'node', format: 'cjs', target: 'node18'
})
const { collectCodeRanges, codeRangeAt } = await import(pathToFileURL(codeRangesOutfile).href)
const covered = (text) => codeRangeAt(text.indexOf('<delegate'), collectCodeRanges(text)) !== undefined
ok(covered('> ```xml\n> <delegate to="x">示例</delegate>\n> ```\n'), 'collectCodeRanges: fence inside blockquote is code')
ok(covered('> ~~~xml\n> <delegate to="x">示例</delegate>\n> ~~~\n'), 'collectCodeRanges: tilde fence inside blockquote is code')
ok(covered('> > ~~~js\n> > <delegate to="x">示例</delegate>\n> > ~~~\n'), 'collectCodeRanges: fence inside nested blockquote is code')
ok(covered('- 说明\n  ```xml\n  <delegate to="x">示例</delegate>\n  ```\n'), 'collectCodeRanges: indented fence inside bullet list is code')
ok(covered('1. 说明\n    ```xml\n    <delegate to="x">示例</delegate>\n    ```\n'), 'collectCodeRanges: indented fence inside ordered list is code')
ok(covered('上文\n\n    <delegate to="x">示例</delegate>\n'), 'collectCodeRanges: 4-space indented code block is code')
ok(covered('上文\n\n\t<delegate to="x">示例</delegate>\n'), 'collectCodeRanges: tab-indented code block is code')
ok(covered('- 说明\n\n      <delegate to="x">示例</delegate>\n'), 'collectCodeRanges: blank line + 4-relative indent inside list item is code')
ok(covered('> ```xml\n> <delegate to="x">示例</delegate>\n'), 'collectCodeRanges: unclosed fence inside blockquote runs to quote end')
const unclosedQuoteText = '> ```xml\n> <delegate to="x">示例</delegate>\n\n<delegate to="y">真实</delegate>\n'
const unclosedQuoteRanges = collectCodeRanges(unclosedQuoteText)
ok(
  codeRangeAt(unclosedQuoteText.indexOf('<delegate to="x"'), unclosedQuoteRanges) !== undefined
  && codeRangeAt(unclosedQuoteText.indexOf('<delegate to="y"'), unclosedQuoteRanges) === undefined,
  'collectCodeRanges: unclosed quote fence ends at quote end; following real delegate stays outside code'
)
ok(!covered('- 说明\n  <delegate to="x">真实派单</delegate>\n'), 'collectCodeRanges: list continuation line is not code (negative)')
ok(!covered('段落文字\n    <delegate to="x">真实派单</delegate>\n'), 'collectCodeRanges: indented paragraph continuation is not code (negative)')
ok(covered('上文\r\n\r\n    <delegate to="x">示例</delegate>\r\n'), 'collectCodeRanges: CRLF blank line + 4-space indent is code')
ok(covered('> 上文\r\n>\r\n>     <delegate to="x">示例</delegate>\r\n'), 'collectCodeRanges: CRLF quote blank line + indent is code')

// 列表续行里的真实派单穿过 collectCodeRanges 仍被跨回合去重（不是代码，不被跳过）
const listContDedupe = buildTurns([
  event(1, 'user', '派单'),
  event(2, 'final', '- 说明\n  <delegate to="zcode" reason="r">实现 A</delegate>'),
  event(3, 'user', '复述'),
  event(4, 'final', '复述 - 说明\n  <delegate to="zcode" reason="r">实现 A</delegate>')
], 'x')
const listContCount = listContDedupe.flatMap((t) => t.items).filter((i) => i.type === 'final').reduce((n, i) => n + i.text.split('<delegate to="zcode"').length - 1, 0)
ok(listContCount === 1, 'list continuation delegate is still deduped (not mistaken for code)')

// ==================== M3 结构化 monitor 事件回归断言（§10 全部 7 条规则） ====================
const monitorData = (over = {}) => ({
  schema: 1,
  monitorId: 'mon-1',
  monitorKind: 'background-task',
  phase: 'started',
  target: { type: 'background-task', id: 'bg-1', label: '全量验证门', kind: 'bash' },
  liveness: 'alive',
  progress: 'advancing',
  evidenceKind: 'target-status',
  elapsedMs: 0,
  ...over
})
const monitorEvent = (seq, overData = {}, text = '后台任务开始观察', extra = {}) => ({
  seq,
  ts: 1_700_000_000_000 + seq * 1000,
  kind: 'monitor',
  text,
  data: monitorData(overData),
  ...extra
})

// 1) monitor 不开启新回合：首事件为 monitor 且无 prompt 时 turns=0；done 后为 monitor 不开新回合
const preTurnMonitor = buildTurnTimeline([monitorEvent(1, { monitorId: 'mon-pre' })], '')
ok(preTurnMonitor.turns.length === 0, 'leading monitor event without prompt does not open a turn')
ok(preTurnMonitor.detachedMonitors.length === 1 && preTurnMonitor.detachedMonitors[0].afterTurnIndex === -1, 'leading monitor event lands in detachedMonitors with afterTurnIndex=-1')

const postDoneMonitor = buildTurnTimeline([
  event(1, 'user', '首轮'),
  event(2, 'final', '已完成'),
  monitorEvent(3, { monitorId: 'mon-post', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 12_000 }, '后台任务已结束')
], 'fallback')
ok(postDoneMonitor.turns.length === 1, 'monitor event after turn.done does not open a new turn')
ok(postDoneMonitor.turns[0].done === true, 'post-done same-turn monitor does not reopen turn.done')
ok(
  postDoneMonitor.turns[0].monitors?.length === 1
  && postDoneMonitor.turns[0].monitors[0].monitorId === 'mon-post'
  && postDoneMonitor.turns[0].monitors[0].entries.length === 1,
  'post-done monitor event folds into turn 0 monitors'
)
const postDoneTail = postDoneMonitor.turns[0].items[postDoneMonitor.turns[0].items.length - 1]
ok(
  postDoneTail?.type === 'work'
  && postDoneTail.work.length === 0
  && postDoneTail.monitors?.length === 1
  && postDoneTail.monitors[0] === postDoneMonitor.turns[0].monitors[0],
  'post-done monitor lands in the trailing work.monitors sharing the same group reference as turn.monitors'
)
ok(postDoneMonitor.turns[0].items.some((item) => item.type === 'final' && item.text === '已完成'), 'post-done monitor keeps the final bubble intact')
ok(postDoneMonitor.detachedMonitors.length === 0, 'post-done same-turn monitor stays out of detachedMonitors')

// 2) monitor 插入流式 text 之间绝不切断流式文本气泡、不干扰 XML <delegate>、不进 work/usage/sysNotes/final
const streamInterleaved = buildTurnTimeline([
  event(1, 'user', '执行验证并派单'),
  event(2, 'text', '准备派单 <delegate to="zcode"'),
  monitorEvent(3, { monitorId: 'mon-stream', phase: 'started' }, '登记进入观察'),
  monitorEvent(4, { monitorId: 'mon-stream', phase: 'changed', elapsedMs: 42_000 }, '持续推进中'),
  event(5, 'text', ' reason="r">实现 A</delegate> 正在等待。'),
  event(6, 'user', '复述同一派单'),
  event(7, 'final', '复述 <delegate to="zcode" reason="r">实现 A</delegate>')
], 'x')
ok(streamInterleaved.turns.length === 2, 'in-turn monitor events keep everything in the active turn and later user still opens turn 2')
const streamTurn0 = streamInterleaved.turns[0]
const streamTextItems = streamTurn0.items.filter((item) => item.type === 'text')
ok(
  streamTextItems.length === 1 && streamTextItems[0].closed === false,
  'monitor events never close or split an open streaming text bubble'
)
ok(
  streamTextItems[0].text === '准备派单 <delegate to="zcode" reason="r">实现 A</delegate> 正在等待。',
  'streaming text segments across monitor events merge into one continuous text item'
)
ok(streamTurn0.usage === null && streamTurn0.sysNotes.length === 0, 'monitor events do not touch usage or sysNotes')
const streamWorkBlocks = streamTurn0.items.filter((item) => item.type === 'work')
ok(
  streamWorkBlocks.length === 1
  && streamWorkBlocks[0].work.length === 0
  && streamWorkBlocks[0].monitors?.length === 1
  && streamWorkBlocks[0].monitors[0] === streamTurn0.monitors?.[0],
  'monitor group lives in a monitors-only work block before the open streaming text, sharing the turn.monitors reference'
)
ok(
  streamTurn0.items.findIndex((item) => item.type === 'work') === 0
  && streamTurn0.items.findIndex((item) => item.type === 'text') === 1
  && !streamTurn0.items.some((item) => item.type === 'final'),
  'monitors-only work block is inserted in front of the open text bubble and is not a final reply'
)
ok(
  streamTurn0.items.every((item) => item.type !== 'work' || item.work.every((workEvent) => workEvent.kind !== 'monitor')),
  'monitor events never leak into work.work'
)
ok(
  streamTurn0.monitors?.length === 1 && streamTurn0.monitors[0].entries.length === 2,
  'same monitorId collapses into 1 MonitorTimelineGroup inside turn.monitors'
)
const streamDelegateCount = streamInterleaved.turns
  .flatMap((turn) => turn.items)
  .filter((item) => item.type === 'text' || item.type === 'final')
  .reduce((n, item) => n + item.text.split('<delegate to="zcode"').length - 1, 0)
ok(
  streamDelegateCount === 1
  && streamInterleaved.turns[1].items.some((item) => item.type === 'final' && item.text === '复述 '),
  'monitors-only work block does not interfere with cross-turn XML <delegate> dedupe'
)

// 2b) 终态收敛（fullFinal.includes(fullStreamed) 整回合分支）不丢失仅含 monitors 的 work 块，且保留在 final 之前
const streamFinalCollapse = buildTurnTimeline([
  event(30, 'user', '流式并收尾'),
  event(31, 'text', '任务开始 '),
  monitorEvent(32, { monitorId: 'mon-collapse', phase: 'started' }, '观测开始'),
  monitorEvent(33, { monitorId: 'mon-collapse', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 100 }, '观测结束'),
  event(34, 'text', '任务完成'),
  event(35, 'final', '任务开始 任务完成')
], 'x')
const collapseItems = streamFinalCollapse.turns[0].items
ok(
  collapseItems.length === 2
  && collapseItems[0].type === 'work'
  && collapseItems[0].work.length === 0
  && collapseItems[0].monitors?.length === 1
  && collapseItems[0].monitors[0] === streamFinalCollapse.turns[0].monitors?.[0]
  && collapseItems[1].type === 'final'
  && collapseItems[1].text === '任务开始 任务完成',
  'whole-turn final convergence preserves the monitors-only work block ahead of the final bubble'
)

// 2c) 碎片吸收分支（absorbFinalFragments）：仅含 monitors 的 work 块不是 tool 分界，被原样保留在 final 之前
const fragmentMonitorWork = buildTurnTimeline([
  event(40, 'user', '带队修 bug'),
  event(41, 'text', '先看结构。'),
  event(42, 'tool', 'Bash', { phase: 'started' }),
  event(43, 'tool', 'Bash', { phase: 'result', ok: true }),
  event(44, 'text', '准备处理'),
  actionEvent(45, { kind: 'delegate', to: 'zcode', prompt: '实现补丁' }, '⚡ 委派 → zcode'),
  event(46, 'text', '根因定位完毕，现在派发修复：'),
  monitorEvent(47, { monitorId: 'mon-fragment', phase: 'started' }, '观测开始'),
  event(48, 'text', '<delegate to="zcode">实现补丁</delegate>'),
  event(49, 'final', '根因定位完毕，现在派发修复：<delegate to="zcode">实现补丁</delegate>')
], 'x')
const fragmentItems = fragmentMonitorWork.turns[0].items
const fragmentMonitorWorkIdx = fragmentItems.findIndex((item) => item.type === 'work' && item.monitors?.length === 1)
const fragmentFinalIdx = fragmentItems.findIndex((item) => item.type === 'final')
ok(
  fragmentMonitorWorkIdx >= 0
  && fragmentFinalIdx > fragmentMonitorWorkIdx
  && fragmentItems[fragmentMonitorWorkIdx].work.length === 0
  && fragmentItems[fragmentMonitorWorkIdx].monitors[0] === fragmentMonitorWork.turns[0].monitors?.[0]
  && fragmentMonitorWork.turns[0].monitors[0].entries.length === 1,
  'absorbFinalFragments preserves the monitors-only work block before the final and never treats it as a tool boundary'
)
ok(
  fragmentItems.filter((item) => item.type === 'text').length === 2
  && fragmentItems.some((item) => item.type === 'text' && item.text === '先看结构。')
  && fragmentItems.some((item) => item.type === 'text' && item.text === '准备处理')
  && fragmentItems.some((item) => item.type === 'final' && item.text === '根因定位完毕，现在派发修复：<delegate to="zcode">实现补丁</delegate>'),
  'earlier bubbles survive while later streamed fragments collapse into the final alongside the monitor work block'
)

// 3) monitor 不干扰跨回合 XML <delegate> 去重，且自身正文不被 dedupeDelegateCards 误删
const foldedWithRestated = buildTurnTimeline([
  event(1, 'user', '带队'),
  event(2, 'text', '第一轮 <delegate to="zcode" reason="r">实现 A</delegate>'),
  monitorEvent(3, { monitorId: 'mon-fold', phase: 'started' }, '观测 <delegate to="zcode" reason="r">实现 A</delegate>'),
  monitorEvent(4, { monitorId: 'mon-fold', phase: 'changed', progress: 'quiet', elapsedMs: 15_000 }, '静默观察中'),
  monitorEvent(5, { monitorId: 'mon-fold', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 78_000 }, '后台任务已结束'),
  event(6, 'final', '第一轮 <delegate to="zcode" reason="r">实现 A</delegate>'),
  event(7, 'user', '第二轮复述'),
  event(8, 'final', '复述 <delegate to="zcode" reason="r">实现 A</delegate>')
], 'x')
ok(foldedWithRestated.turns[0].monitors?.length === 1, 'started/changed/ended with same monitorId fold into 1 group')
const foldedGroup = foldedWithRestated.turns[0].monitors[0]
ok(foldedGroup.firstSeq === 3 && foldedGroup.lastSeq === 5 && foldedGroup.entries.length === 3 && foldedGroup.latest.seq === 5, 'folded group tracks firstSeq, lastSeq, latest and all 3 entries')
ok(foldedGroup.entries[0].text.includes('<delegate to="zcode"'), 'monitor entry text is not stripped by dedupeDelegateCards')
const delegateBubbleCount = foldedWithRestated.turns.flatMap((t) => t.items).filter((i) => i.type !== 'work').reduce((n, i) => n + i.text.split('<delegate to="zcode"').length - 1, 0)
ok(delegateBubbleCount === 1, 'XML delegate dedupe across turns works normally alongside monitor events')

// 4) 回合结束后迟到对账与 reconciled:true 进入 detachedMonitors，绝不归入最新回合
const fileClue = { outputPath: 'C:\\temp\\zcode-bg.log', exists: true, bytes: 18637, hasNewOutput: true, tailPreview: 'PASS smoke:persistence' }
const lateAndReconciled = buildTurnTimeline([
  event(1, 'user', '回合 1'),
  monitorEvent(2, { monitorId: 'mon-late', phase: 'started' }, '回合 1 内开始'),
  event(3, 'final', '回合 1 结束'),
  monitorEvent(4, { monitorId: 'mon-late', phase: 'changed', elapsedMs: 10_000 }, '回合 1 结束后迟到进展'),
  event(5, 'user', '回合 2（续聊）'),
  event(6, 'text', '回合 2 正在回复…'),
  monitorEvent(7, { monitorId: 'mon-reconciled', phase: 'changed', liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', reconciled: true, orphaned: true, fileClue }, '重启后失管'),
  monitorEvent(8, { monitorId: 'mon-late', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 30_000 }, '旧监测迟到终态')
], 'x')
ok(lateAndReconciled.turns.length === 2, 'late and reconciled monitor events do not create extra turns')
ok(
  lateAndReconciled.turns[0].monitors?.length === 1
  && lateAndReconciled.turns[0].monitors[0].entries.length === 2
  && lateAndReconciled.turns[0].monitors[0].entries.map((entry) => entry.seq).join(',') === '2,4'
  && lateAndReconciled.turns[0].monitors[0].latest.data.phase === 'changed'
  && lateAndReconciled.turns[0].monitors[0].lastSeq === 4,
  'post-final same-turn monitor changed merges in place into turn 0 original group (zero tearing, zero detached)'
)
const lateTurn0Work = lateAndReconciled.turns[0].items.find((item) => item.type === 'work')
ok(
  lateTurn0Work?.type === 'work'
  && lateTurn0Work.monitors?.length === 1
  && lateTurn0Work.monitors[0] === lateAndReconciled.turns[0].monitors[0],
  'turn 0 work block shares the same in-place merged monitor group reference'
)
ok(
  lateAndReconciled.turns[1].monitors === undefined
  && lateAndReconciled.turns[1].items.every((item) => item.type !== 'work' || item.monitors === undefined),
  'latest active turn 2 stays clean (no reconciled or prior-turn late monitor)'
)
ok(lateAndReconciled.detachedMonitors.length === 2, 'only reconciled event and cross-turn late event stay in detachedMonitors')
ok(
  lateAndReconciled.detachedMonitors[0].afterTurnIndex === 1
  && lateAndReconciled.detachedMonitors[0].group.reconciled === true
  && lateAndReconciled.detachedMonitors[0].group.orphaned === true,
  'reconciled orphaned monitor stays detached after turn 1 and preserves flags'
)
ok(lateAndReconciled.detachedMonitors[0].group.latest.data.fileClue?.tailPreview === 'PASS smoke:persistence', 'fileClue is preserved on detached monitor entry')
ok(
  lateAndReconciled.detachedMonitors[1].afterTurnIndex === 1
  && lateAndReconciled.detachedMonitors[1].group.monitorId === 'mon-late'
  && lateAndReconciled.detachedMonitors[1].group !== lateAndReconciled.turns[0].monitors[0],
  'cross-turn late terminal for earlier monitorId stays detached and never mutates turn 0 group'
)

// 4.5) dispatch_worker 在途期间同步建工作树：worktree-build monitor 并入派单工具所在 work 块且位于 final 前
const worktreeMonitorData = (over = {}) => ({
  monitorId: 'mon-wt',
  monitorKind: 'worktree-build',
  target: { type: 'worktree-build', id: 'wt-1', label: 'Worker · wt_1' },
  ...over
})
const dispatchWorktree = buildTurnTimeline([
  event(1, 'user', '派单并建工作树'),
  event(2, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'started' }),
  actionEvent(3, { kind: 'delegate', to: 'Claude', reason: '实现', prompt: '实现模块 A' }, '⚡ 委派 → Claude'),
  monitorEvent(4, worktreeMonitorData({ phase: 'started' }), '建工作树开始'),
  monitorEvent(5, worktreeMonitorData({ phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 1_200 }), '建工作树完成'),
  event(6, 'tool', 'mcp__agentdeck__agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  event(7, 'final', '已派单')
], 'x')
ok(dispatchWorktree.turns.length === 1, 'dispatch worktree monitor stays in the active turn')
const dispatchWorks = dispatchWorktree.turns[0].items.filter((item) => item.type === 'work')
ok(
  dispatchWorks.length === 1
  && dispatchWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'started')
  && dispatchWorks[0].work.some((e) => e.kind === 'tool' && e.data?.phase === 'result')
  && dispatchWorks[0].work.every((e) => e.kind !== 'monitor'),
  'worktree-build monitor folds into the dispatch tool work block without leaking into work.work'
)
ok(
  dispatchWorks[0].monitors?.length === 1
  && dispatchWorks[0].monitors[0].monitorKind === 'worktree-build'
  && dispatchWorks[0].monitors[0].entries.length === 2
  && dispatchWorks[0].monitors[0] === dispatchWorktree.turns[0].monitors?.[0],
  'worktree-build monitor group shares the same reference between work.monitors and turn.monitors'
)
ok(
  dispatchWorktree.turns[0].items.findIndex((item) => item.type === 'work') < dispatchWorktree.turns[0].items.findIndex((item) => item.type === 'final'),
  'dispatch worktree work block precedes the final bubble'
)
ok(dispatchWorktree.turns[0].items.some((item) => item.type === 'action' && item.action.kind === 'delegate'), 'delegate action card survives alongside the folded worktree monitor')

// 4.6) 其余时序挂载规则：action 后无在途工具另起新块；开放文本前紧邻 work 块则并入前块
const monitorAfterAction = buildTurnTimeline([
  event(1, 'user', '卡片后监测'),
  actionEvent(2, { kind: 'delegate', to: 'Claude', prompt: '实现' }, '⚡ 委派 → Claude'),
  monitorEvent(3, { monitorId: 'mon-after-action', phase: 'started' }, '监测开始')
], 'x')
ok(
  monitorAfterAction.turns[0].items.map((item) => item.type).join(',') === 'action,work'
  && monitorAfterAction.turns[0].items[1].monitors?.length === 1
  && monitorAfterAction.turns[0].items[1].work.length === 0,
  'monitor after an action card without open tool starts a new trailing work block'
)
const monitorBeforeOpenTextWithPrevWork = buildTurnTimeline([
  event(1, 'user', '先跑工具再说'),
  event(2, 'tool', 'Bash', { phase: 'started' }),
  event(3, 'text', '正在执行'),
  monitorEvent(4, { monitorId: 'mon-prev-work', phase: 'started' }, '观测开始'),
  event(5, 'text', '并等待结果')
], 'x')
ok(
  monitorBeforeOpenTextWithPrevWork.turns[0].items.filter((item) => item.type === 'work').length === 1
  && monitorBeforeOpenTextWithPrevWork.turns[0].items[0].type === 'work'
  && monitorBeforeOpenTextWithPrevWork.turns[0].items[0].monitors?.length === 1,
  'monitor adjacent to an open text bubble merges into the preceding work block instead of splitting'
)
const monitorBeforeOpenText = monitorBeforeOpenTextWithPrevWork.turns[0].items
ok(
  monitorBeforeOpenText.filter((item) => item.type === 'text').length === 1
  && monitorBeforeOpenText.find((item) => item.type === 'text').text === '正在执行并等待结果',
  'open streaming text stays continuous when monitor merges into the preceding work block'
)

// 4.7) mergeWorkLogEntries：event.seq 与 group.firstSeq 稳定归并（同 seq event 在前）
const mergeWork = [
  event(1, 'tool', 'call', { phase: 'started' }),
  event(4, 'status', 'note-4'),
  event(7, 'tool', 'call', { phase: 'result', ok: true })
]
const mergeGroups = [
  { monitorId: 'm-1', firstSeq: 1 },
  { monitorId: 'm-4', firstSeq: 4 },
  { monitorId: 'm-9', firstSeq: 9 }
]
const mergedLog = mergeWorkLogEntries(mergeWork, mergeGroups)
ok(
  mergedLog.map((entry) => entry.kind === 'event' ? `e${entry.event.seq}` : `m${entry.group.firstSeq}`).join(',') === 'e1,m1,e4,m4,e7,m9',
  'mergeWorkLogEntries interleaves events and monitor groups by seq/firstSeq with event first on ties'
)
const mergedNoMonitors = mergeWorkLogEntries(mergeWork)
ok(
  mergedNoMonitors.length === mergeWork.length
  && mergedNoMonitors.every((entry, index) => entry.kind === 'event' && entry.event === mergeWork[index])
  && mergedNoMonitors.every((entry) => !('group' in entry)),
  'mergeWorkLogEntries without monitors maps work events directly'
)
ok(
  mergeWorkLogEntries([], mergeGroups).map((entry) => entry.group.monitorId).join(',') === 'm-1,m-4,m-9',
  'mergeWorkLogEntries handles monitors-only work blocks'
)
ok(
  mergeTurnUsage({ inputTokens: 10, model: 'a' }, { inputTokens: 5, model: 'b' }).inputTokens === 15
  && mergeTurnUsage({ inputTokens: 10, model: 'a' }, { inputTokens: 5, model: 'b' }).model === 'b'
  && mergeTurnUsage(null, { inputTokens: 3 }).inputTokens === 3,
  'mergeTurnUsage is exported and keeps additive token accounting'
)
const codexUsage = mergeTurnUsage({ input_tokens: 100, cached_input_tokens: 5, usageScope: 'session', usageSessionId: 's1', durationMs: 10 }, { input_tokens: 160, cached_input_tokens: 9, usageScope: 'session', usageSessionId: 's1', durationMs: 20 })
ok(codexUsage.input_tokens === 160 && codexUsage.durationMs === 30, '同一会话的累计用量取最新快照，耗时照常相加')
ok(mergeTurnUsage({ input_tokens: 100, usageScope: 'session', usageSessionId: 's1' }, { input_tokens: 40, usageScope: 'session', usageSessionId: 's2' }).input_tokens === 140, '不同会话的累计用量仍相加')

// 4.8) findLastReportItemIndex：final / 非空 text / 忽略尾部空白 text / 纯工具动作返回 -1
const reportItems = (items) => findLastReportItemIndex(items)
ok(
  reportItems([
    { type: 'work', work: [] },
    { type: 'final', text: '最终汇报' }
  ]) === 1,
  'findLastReportItemIndex locates a trailing final report'
)
ok(
  reportItems([
    { type: 'text', text: '中间问答', closed: true },
    { type: 'work', work: [] },
    { type: 'text', text: '尾部回复', closed: true }
  ]) === 2,
  'findLastReportItemIndex locates the last non-empty text report'
)
ok(
  reportItems([
    { type: 'text', text: '已有汇报', closed: true },
    { type: 'text', text: '  \n\t ', closed: false }
  ]) === 0,
  'findLastReportItemIndex ignores trailing whitespace-only text bubbles'
)
ok(
  reportItems([]) === -1
  && reportItems([
    { type: 'work', work: [event(2, 'tool', 'Bash', { phase: 'started' })] },
    { type: 'action', action: { kind: 'delegate', to: 'X', prompt: 'p' }, seq: 3, ts: 3 }
  ]) === -1,
  'findLastReportItemIndex returns -1 for tool/action-only turns and empty items'
)
ok(
  reportItems([
    { type: 'text', text: '正文汇报', closed: true },
    { type: 'final', text: '   ' }
  ]) === 0,
  'findLastReportItemIndex skips a whitespace-only final and finds the earlier text'
)

// 同一监测穿过 final 后的工具、空终态和 CLI 初始化，仍须回到原 work。
globalThis.__resetTurnModelReactStub()
const cleanupEvents = [
  event(1, 'user', '检查'),
  monitorEvent(2, { monitorId: 'cleanup' }),
  event(3, 'final', '完成'),
  event(4, 'tool', 'Read'),
  event(5, 'final', ''),
  event(6, 'status', 'codex init'),
  event(7, 'final', ' '),
  { ...event(8, 'status', '阶段接力', { action: { kind: 'continue', start: 'auto', brief: '阶段' } }), type: 'agentdeck.action' },
  monitorEvent(9, { monitorId: 'cleanup', phase: 'ended', liveness: 'dead', exit: 'settled' }, '收尾')
]
const cleanupBefore = useTurnTimeline(cleanupEvents.slice(0, -1), '')
const cleanupAfter = useTurnTimeline(cleanupEvents, '')
assert.deepEqual(cleanupAfter, buildTurnTimeline(cleanupEvents, ''))
assert.equal(cleanupBefore.turns[0].monitors[0].entries.length, 1)
assert.equal(cleanupAfter.turns[0].monitors[0].entries.length, 2)
assert.equal(cleanupAfter.detachedMonitors.length, 0)
assert.equal(cleanupAfter.turns.length, 4)
for (const boundary of [event(8, 'user', '下一问'), event(8, 'status', '结果已回灌')]) {
  const isolated = buildTurnTimeline([...cleanupEvents.slice(0, 7), boundary, cleanupEvents.at(-1)], '')
  assert.equal(isolated.detachedMonitors.length, 1)
}
const differentExecution = cleanupEvents.map(e => e.kind === 'monitor'
  ? { ...e, execution: { runId: 'run', turnId: String(e.seq) } } : e)
assert.equal(buildTurnTimeline(differentExecution, '').detachedMonitors.length, 1)
ok(true, 'cleanup monitor stays attached across synthetic tails only, with incremental/full parity')

// 4.9) useTurnTimeline 增量切片与全量 buildTurnTimeline 100% deepEqual（同回合 final 后追加 monitor / 跨回合迟到 / 同 seq 替换 reconciled）
globalThis.__resetTurnModelReactStub?.()
const cacheBase = [
  event(1, 'user', '首轮'),
  event(2, 'final', '已完成')
]
const cacheFirst = useTurnTimeline(cacheBase, 'p')
assert.deepEqual(cacheFirst, buildTurnTimeline(cacheBase, 'p'))
const cachePostFinal = [...cacheBase, monitorEvent(3, { monitorId: 'mon-cache-post', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 1000 }, '同回合 final 后收尾')]
const cacheSecond = useTurnTimeline(cachePostFinal, 'p')
assert.deepEqual(cacheSecond, buildTurnTimeline(cachePostFinal, 'p'))
ok(
  cacheSecond.turns.length === 1
  && cacheSecond.turns[0].done === true
  && cacheSecond.turns[0].monitors?.length === 1
  && cacheSecond.detachedMonitors.length === 0,
  'incremental cache keeps post-final same-turn monitor attached and equals full build'
)
const cacheCrossBase = [
  event(10, 'user', '回合 1'),
  monitorEvent(11, { monitorId: 'mon-cross', phase: 'started' }, '回合 1 内开始'),
  event(12, 'final', '回合 1 结束')
]
const cacheCrossFirst = useTurnTimeline(cacheCrossBase, 'p')
assert.deepEqual(cacheCrossFirst, buildTurnTimeline(cacheCrossBase, 'p'))
const cacheCrossAppended = [
  ...cacheCrossBase,
  monitorEvent(13, { monitorId: 'mon-cross', phase: 'changed', elapsedMs: 500 }, '回合 1 final 后同回合收尾'),
  event(14, 'user', '回合 2'),
  event(15, 'text', '回合 2 正文'),
  monitorEvent(16, { monitorId: 'mon-cross', phase: 'ended', liveness: 'dead', targetOutcome: 'succeeded', exit: 'settled', reasonCode: 'all-terminal', elapsedMs: 900 }, '跨回合迟到终态')
]
const cacheCrossSecond = useTurnTimeline(cacheCrossAppended, 'p')
assert.deepEqual(cacheCrossSecond, buildTurnTimeline(cacheCrossAppended, 'p'))
ok(
  cacheCrossSecond.turns[0].monitors[0].entries.length === 2
  && cacheCrossSecond.detachedMonitors.length === 1
  && cacheCrossSecond.detachedMonitors[0].afterTurnIndex === 1,
  'incremental cache keeps post-final same-turn monitor in turn 0 and cross-turn late monitor detached (parity with full build)'
)
globalThis.__resetTurnModelReactStub?.()
const cacheReconcileBase = [
  event(20, 'user', 'Q1'),
  monitorEvent(21, { monitorId: 'mon-cache-rec', phase: 'started' }, '启动'),
  event(22, 'text', '正文')
]
const cacheRecFirst = useTurnTimeline(cacheReconcileBase, 'p')
assert.deepEqual(cacheRecFirst, buildTurnTimeline(cacheReconcileBase, 'p'))
ok(cacheRecFirst.turns[0].monitors?.length === 1 && cacheRecFirst.detachedMonitors.length === 0, 'baseline in-turn monitor attaches to turn 0')
const cacheReconcileReplaced = [
  cacheReconcileBase[0],
  monitorEvent(21, { monitorId: 'mon-cache-rec', phase: 'changed', liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', reconciled: true, orphaned: true }, '重启对账'),
  cacheReconcileBase[2]
]
const cacheRecSecond = useTurnTimeline(cacheReconcileReplaced, 'p')
assert.deepEqual(cacheRecSecond, buildTurnTimeline(cacheReconcileReplaced, 'p'))
ok(
  cacheRecSecond.turns[0].monitors === undefined
  && cacheRecSecond.detachedMonitors.length === 1
  && cacheRecSecond.detachedMonitors[0].group.reconciled === true,
  'incremental cache parity when same-seq monitor is replaced with reconciled:true'
)

// 5) 损坏载荷的 monitor 事件安全忽略不报错
const corrupted = buildTurnTimeline([
  event(1, 'user', '测试损坏 monitor'),
  { seq: 2, ts: 2, kind: 'monitor', text: 'bad-no-data' },
  { seq: 3, ts: 3, kind: 'monitor', text: 'bad-schema', data: { schema: 99, monitorId: 'x' } },
  { seq: 4, ts: 4, kind: 'monitor', text: 'bad-target', data: { schema: 1, monitorId: 'x', monitorKind: 'background-task', phase: 'started', target: { type: 'background-task', id: '' }, liveness: 'alive', progress: 'advancing', evidenceKind: 'x', elapsedMs: 0 } },
  event(5, 'final', '正常结束')
], 'x')
ok(extractMonitorEventData({ kind: 'monitor', data: { schema: 99 } }) === null, 'extractMonitorEventData rejects invalid schema')
ok(corrupted.turns.length === 1 && corrupted.turns[0].monitors === undefined && corrupted.detachedMonitors.length === 0, 'corrupted monitor events are safely ignored')
ok(corrupted.turns[0].items.filter((i) => i.type === 'work').length === 0, 'corrupted monitor events never leak into work blocks')

// 6) 会议面板 workerExecution.ts 回归验证：无 turnId 的重启对账 monitor 事件（execution: { runId }）绝不被放行进会议成员发言视图
const meetingEvents = [
  { seq: 1, ts: 1000, kind: 'user', text: 'MEMBER PROMPT', execution: { runId: 'run-meet', turnId: 'turn-meet' } },
  { seq: 2, ts: 2000, kind: 'final', text: 'MEMBER REPLY', execution: { runId: 'run-meet', turnId: 'turn-meet' } },
  monitorEvent(3, { monitorId: 'mon-reconcile-meet', reconciled: true, orphaned: true, liveness: 'unknown' }, '重启对账', { execution: { runId: 'run-meet' } })
]
const exactMemberEvents = filterWorkerExecutionEvents(meetingEvents, { runId: 'run-meet', turnId: 'turn-meet' })
ok(exactMemberEvents.length === 2 && !exactMemberEvents.some((e) => e.kind === 'monitor'), 'meeting turn execution excludes monitor event missing turnId')
const runOnlyMemberEvents = filterWorkerExecutionEvents(meetingEvents, { runId: 'run-meet' })
ok(runOnlyMemberEvents.length === 2 && !runOnlyMemberEvents.some((e) => e.kind === 'monitor'), 'meeting run-only execution also excludes monitor event missing turnId')
const resolvedMember = resolveWorkerExecution(meetingEvents, { runId: 'run-meet', turnId: 'turn-meet' })
ok(resolvedMember.events.length === 2 && resolvedMember.missingAssociationCount === 1, 'resolveWorkerExecution keeps un-turnId monitor event isolated and counted as unattributed')

// Batch 1 回灌边界契约：结构化 type='agentdeck.feedback' + 历史提前失败/调查未完成正则双轨切回合
const feedbackBoundaryEvent = (seq, text, channel) => ({
  seq, ts: seq, kind: 'status', type: FEEDBACK_BOUNDARY_EVENT_TYPE, text,
  data: { channel, boundary: 'turn-start' }
})
ok(isFeedbackBoundaryEvent(feedbackBoundaryEvent(1, '任意自定义回灌文案', 'delegate_early_fail')), 'isFeedbackBoundaryEvent recognizes structured turn-start status events')
ok(!isFeedbackBoundaryEvent(actionEvent(2, { kind: 'delegate', to: 'A', prompt: 'x' }, '⚡ 委派')), 'protocol action is never misclassified as a feedback boundary')

const structuredFeedbackTurns = buildTurns([
  event(1, 'user', '并行派两单'),
  event(2, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'started' }),
  actionEvent(3, { kind: 'delegate', to: 'Fast', prompt: '快速单' }, '⚡ 委派 → Fast'),
  event(4, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  feedbackBoundaryEvent(5, '自定义结构化回灌横幅（无中文正则关键词）', 'delegate_early_fail'),
  event(6, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'started' }),
  event(7, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  event(8, 'final', '已改派修复')
], 'x')
ok(structuredFeedbackTurns.length === 2 && structuredFeedbackTurns[0].done === true && structuredFeedbackTurns[1].startedAt === 5, 'structured feedback boundary splits a silent round without relying on Chinese regex')
ok(structuredFeedbackTurns[1].sysNotes.includes('自定义结构化回灌横幅（无中文正则关键词）'), 'structured feedback boundary text lands in next turn sysNotes')

const legacyEarlyFailTurns = buildTurns([
  event(1, 'user', '并行派两单'),
  event(2, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'started' }),
  event(3, 'tool', 'mcp_agentdeck_agentdeck_dispatch_worker', { phase: 'result', ok: true }),
  event(4, 'status', '⚡ 检测到 1 个派单失败，已先行回灌领队（另有 1 个派单尚未完成，继续等待）'),
  event(5, 'final', '已先行处置失败单'),
  event(6, 'status', '调查尚未完成：子单仍在运行，已如实告知领队'),
  event(7, 'final', '继续等待调查结果')
], 'x')
ok(legacyEarlyFailTurns.length === 3 && legacyEarlyFailTurns[0].done === true && legacyEarlyFailTurns[1].done === true, 'legacy early-failure and incomplete-investigation banners split turns cleanly')

// ==================== A3 调度事实条：请求跨度归属与末回合标注（断言 32 / 33 / 34a） ====================
const spanUserEvent = (seq, text, span) => event(seq, 'user', text, span ? { requestSpan: span } : undefined)

// 32) 一个跨度含多个后端回合（user 回合 + 两个回灌回合）：只有最后一个回合被标为该跨度末回合；
//     两个跨度各有各的末回合；全量与增量构建结果一致。
const spanMultiEvents = [
  spanUserEvent(101, '给四个职业做技能', { id: 'rsp_s1', opened: true, leaderCapable: true }),
  event(102, 'final', '已派单'),
  feedbackBoundaryEvent(103, '第 1 轮结果已回灌', 'delegate'),
  event(104, 'final', '继续收尾'),
  feedbackBoundaryEvent(105, '第 2 轮结果已回灌', 'delegate'),
  event(106, 'final', '四个技能已合入'),
  spanUserEvent(107, '调整冷却到 6 秒', { id: 'rsp_s2', opened: true, leaderCapable: true }),
  event(108, 'final', '已修改'),
  feedbackBoundaryEvent(109, '验证结果已回灌', 'delegate'),
  event(110, 'final', '验证通过')
]
const spanMultiFull = buildTurnTimeline(spanMultiEvents, 'fallback')
ok(spanMultiFull.turns.length === 5, '[32] two spans with feedback turns produce 5 backend turns')
ok(
  spanMultiFull.turns[0].requestSpanId === 'rsp_s1'
  && spanMultiFull.turns[1].requestSpanId === 'rsp_s1'
  && spanMultiFull.turns[2].requestSpanId === 'rsp_s1'
  && spanMultiFull.turns[3].requestSpanId === 'rsp_s2'
  && spanMultiFull.turns[4].requestSpanId === 'rsp_s2',
  '[32] feedback turns inherit the preceding turn requestSpanId and new user stamp switches span'
)
ok(
  spanMultiFull.turns[0].isRequestSpanLastTurn === undefined
  && spanMultiFull.turns[1].isRequestSpanLastTurn === undefined
  && spanMultiFull.turns[2].isRequestSpanLastTurn === true
  && spanMultiFull.turns[3].isRequestSpanLastTurn === undefined
  && spanMultiFull.turns[4].isRequestSpanLastTurn === true,
  '[32] only the final backend turn of each span is marked isRequestSpanLastTurn'
)
ok(
  spanMultiFull.turns[2].requestSpanLeaderCapable === true
  && spanMultiFull.turns[4].requestSpanLeaderCapable === true,
  '[32] span leaderCapable propagates to the span last turn'
)
globalThis.__resetTurnModelReactStub?.()
for (const cut of [2, 4, 6, 8, 10]) {
  const slice = spanMultiEvents.slice(0, cut)
  const inc = useTurnTimeline(slice, 'fallback')
  const full = buildTurnTimeline(slice, 'fallback')
  assert.deepEqual(inc, full)
}
ok(true, '[32] incremental useTurnTimeline matches full buildTurnTimeline across multi-round span growth and prefix freeze')

// 33) 无跨度戳的旧事件流：回合不带跨度信息（连可选键也不写入），既有行为完全一致；
//     无戳 user 事件不会误继承前一个跨度。
const unstampedModel = buildTurnTimeline([
  event(201, 'user', '旧消息 1'),
  event(202, 'final', '旧回复 1'),
  feedbackBoundaryEvent(203, '旧回灌', 'delegate'),
  event(204, 'final', '旧回复 2')
], 'fallback')
ok(
  unstampedModel.turns.length === 2
  && unstampedModel.turns.every((t) => !('requestSpanId' in t) && !('isRequestSpanLastTurn' in t) && !('requestSpanLeaderCapable' in t)),
  '[33] legacy event stream without requestSpan stamps leaves turns completely free of span fields'
)
const mixedStampModel = buildTurnTimeline([
  spanUserEvent(211, '带戳问题', { id: 'rsp_only1', opened: true, leaderCapable: true }),
  event(212, 'final', '带戳回复'),
  event(213, 'user', '无戳问题'),
  event(214, 'final', '无戳回复'),
  feedbackBoundaryEvent(215, '无戳回灌', 'delegate'),
  event(216, 'final', '无戳总结')
], 'fallback')
ok(
  mixedStampModel.turns[0].requestSpanId === 'rsp_only1'
  && mixedStampModel.turns[0].isRequestSpanLastTurn === true
  && mixedStampModel.turns[1].requestSpanId === undefined
  && mixedStampModel.turns[2].requestSpanId === undefined,
  '[33] unstamped user turn and its feedback do not inherit an earlier span'
)

// 34a) 同一跨度多个 user 事件（如选项回答、重跑重复记录首条 prompt）不拆成两个跨度；leaderCapable 取并。
const sameSpanMultiUserEvents = [
  spanUserEvent(301, '先给方案', { id: 'rsp_union', opened: true }),
  event(302, 'final', '请选择 A 或 B'),
  spanUserEvent(303, '选方案 B', { id: 'rsp_union', leaderCapable: true }),
  event(304, 'final', '按 B 执行'),
  feedbackBoundaryEvent(305, '第 1 轮结果已回灌', 'delegate'),
  event(306, 'final', '全部完成')
]
const sameSpanFull = buildTurnTimeline(sameSpanMultiUserEvents, 'x')
ok(
  sameSpanFull.turns.length === 3
  && sameSpanFull.turns.every((t) => t.requestSpanId === 'rsp_union'),
  '[34a] multiple user events sharing one span id stay in the same span'
)
ok(
  sameSpanFull.turns[0].isRequestSpanLastTurn === undefined
  && sameSpanFull.turns[1].isRequestSpanLastTurn === undefined
  && sameSpanFull.turns[2].isRequestSpanLastTurn === true,
  '[34a] same-span multiple user events are not split into two spans (only last turn marked)'
)
ok(
  sameSpanFull.turns[0].requestSpanLeaderCapable === true
  && sameSpanFull.turns[1].requestSpanLeaderCapable === true
  && sameSpanFull.turns[2].requestSpanLeaderCapable === true,
  '[34a] leaderCapable takes logical OR across multiple user events in the same span (late true)'
)
const reverseUnionEvents = [
  spanUserEvent(311, '首条带能力', { id: 'rsp_rev', opened: true, leaderCapable: true }),
  event(312, 'final', '请确认'),
  spanUserEvent(313, '补充回答无标志', { id: 'rsp_rev' }),
  event(314, 'final', '收到')
]
const reverseUnion = buildTurnTimeline(reverseUnionEvents, 'x')
ok(
  reverseUnion.turns[0].isRequestSpanLastTurn === undefined
  && reverseUnion.turns[1].isRequestSpanLastTurn === true
  && reverseUnion.turns[1].requestSpanLeaderCapable === true,
  '[34a] leaderCapable stays true when earlier user event has it and later same-span user event omits it'
)
// 增量路径：跨 prefix 边界后同跨度迟到 user 事件把 leaderCapable 从缺省翻成 true，全量与增量仍 100% 一致
const lateCapEvents = [
  spanUserEvent(321, 'Q1', { id: 'rsp_late_cap', opened: true }),
  event(322, 'final', 'A1'),
  feedbackBoundaryEvent(323, '回灌 1', 'delegate'),
  event(324, 'final', 'A2'),
  feedbackBoundaryEvent(325, '回灌 2', 'delegate'),
  event(326, 'final', 'A3'),
  feedbackBoundaryEvent(327, '回灌 3', 'delegate'),
  event(328, 'final', 'A4'),
  spanUserEvent(329, '选项回答补能力', { id: 'rsp_late_cap', leaderCapable: true }),
  event(330, 'final', 'A5')
]
globalThis.__resetTurnModelReactStub?.()
for (const cut of [4, 8, 10]) {
  const slice = lateCapEvents.slice(0, cut)
  assert.deepEqual(useTurnTimeline(slice, 'x'), buildTurnTimeline(slice, 'x'))
}
ok(true, '[34a] incremental useTurnTimeline matches full buildTurnTimeline when a post-prefix same-span user event adds leaderCapable')

// 切走再切回：同一事件数组直接复用已建好的模型，新组件实例也能在其上增量追加
globalThis.__resetTurnModelReactStub()
const reuseEvents = lateCapEvents.slice(0, 8)
const builtOnce = useTurnTimeline(reuseEvents, 'x')
useTurnTimeline([event(1, 'user', '别的任务')], 'y')
ok(useTurnTimeline(reuseEvents, 'x') === builtOnce, '[35] cached events reuse the built timeline model after switching away')
globalThis.__resetTurnModelReactStub()
ok(useTurnTimeline(reuseEvents, 'x') === builtOnce, '[35] a fresh instance reuses the model too')
assert.deepEqual(useTurnTimeline(lateCapEvents.slice(0, 10), 'x'), buildTurnTimeline(lateCapEvents.slice(0, 10), 'x'))
ok(useTurnTimeline(reuseEvents, 'z') !== builtOnce, '[35] a different prompt rebuilds')

if (!process.exitCode) console.log('\n✅ TURN MODEL SMOKE PASSED')

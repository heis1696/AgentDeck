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
await build({
  entryPoints: [path.join(root, 'src/renderer/src/hooks/turnModel.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['react']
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
const { buildTurns, buildTurnTimeline } = await import(pathToFileURL(outfile).href)
const { mergeTaskEvents } = await import(pathToFileURL(mergeOutfile).href)
const { extractProtocolAction, extractMonitorEventData, PROTOCOL_ACTION_EVENT_TYPE, FEEDBACK_BOUNDARY_EVENT_TYPE, isFeedbackBoundaryEvent } = await import(pathToFileURL(typesOutfile).href)
const { filterWorkerExecutionEvents, resolveWorkerExecution } = await import(pathToFileURL(workerExecOutfile).href)
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) process.exitCode = 1
}
const event = (seq, kind, text, data) => ({ seq, ts: seq, kind, ...(text === undefined ? {} : { text }), ...(data === undefined ? {} : { data }) })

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
ok(postDoneMonitor.turns[0].monitors === undefined, 'post-done monitor event stays out of turn.monitors')
ok(postDoneMonitor.detachedMonitors.length === 1 && postDoneMonitor.detachedMonitors[0].afterTurnIndex === 0, 'post-done monitor event lands in detachedMonitors after turn 0')

// 2) monitor 插入流式 text 之间绝不切断流式文本气泡、不干扰 XML <delegate>、不进 work/usage/sysNotes/final
const streamInterleaved = buildTurnTimeline([
  event(1, 'user', '执行验证并派单'),
  event(2, 'text', '准备派单 <delegate to="zcode"'),
  monitorEvent(3, { monitorId: 'mon-stream', phase: 'started' }, '登记进入观察'),
  monitorEvent(4, { monitorId: 'mon-stream', phase: 'changed', elapsedMs: 42_000 }, '持续推进中'),
  event(5, 'text', ' reason="r">实现 A</delegate> 正在等待。')
], 'x')
ok(streamInterleaved.turns.length === 1, 'in-turn monitor events keep everything in the active turn')
ok(streamInterleaved.turns[0].items.length === 1 && streamInterleaved.turns[0].items[0].type === 'text' && streamInterleaved.turns[0].items[0].closed === false, 'monitor events never close or split an open streaming text bubble')
ok(streamInterleaved.turns[0].items[0].text === '准备派单 <delegate to="zcode" reason="r">实现 A</delegate> 正在等待。', 'streaming text segments across monitor events merge into one continuous text item')
ok(streamInterleaved.turns[0].usage === null && streamInterleaved.turns[0].sysNotes.length === 0, 'monitor events do not touch usage or sysNotes')
ok(streamInterleaved.turns[0].items.every((item) => item.type !== 'work' && item.type !== 'final'), 'monitor events do not enter work blocks or act as final reply')
ok(streamInterleaved.turns[0].monitors?.length === 1 && streamInterleaved.turns[0].monitors[0].entries.length === 2, 'same monitorId collapses into 1 MonitorTimelineGroup inside turn.monitors')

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
ok(lateAndReconciled.turns[0].monitors?.length === 1 && lateAndReconciled.turns[0].monitors[0].entries.length === 1, 'turn 0 keeps only its own in-turn entry')
ok(lateAndReconciled.turns[1].monitors === undefined, 'latest active turn 2 stays clean (no reconciled or prior-turn late monitor)')
ok(lateAndReconciled.detachedMonitors.length === 3, 'post-done late event, reconciled event, and cross-turn late event all stay in detachedMonitors')
ok(lateAndReconciled.detachedMonitors[0].afterTurnIndex === 0 && lateAndReconciled.detachedMonitors[0].group.monitorId === 'mon-late', 'post-done late event anchors after turn 0')
ok(lateAndReconciled.detachedMonitors[1].afterTurnIndex === 1 && lateAndReconciled.detachedMonitors[1].group.reconciled === true && lateAndReconciled.detachedMonitors[1].group.orphaned === true, 'reconciled orphaned monitor stays detached and preserves flags')
ok(lateAndReconciled.detachedMonitors[1].group.latest.data.fileClue?.tailPreview === 'PASS smoke:persistence', 'fileClue is preserved on detached monitor entry')
ok(lateAndReconciled.detachedMonitors[2].afterTurnIndex === 1 && lateAndReconciled.detachedMonitors[2].group.monitorId === 'mon-late', 'cross-turn late terminal for earlier monitorId stays detached')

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

if (!process.exitCode) console.log('\n✅ TURN MODEL SMOKE PASSED')

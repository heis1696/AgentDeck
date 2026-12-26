import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-meeting-ui-data.cjs')
await build({
  stdin: { contents: [
    "export * from './src/renderer/src/hooks/meetingTurnsController'",
    "export * from './src/renderer/src/components/meeting/meetingViewState'",
    "export * from './src/renderer/src/components/meeting/meetingSpeech'",
    "export { changeViews, chatBlocks, groupNote, orderEntries, removalProposal, roomStatus, speechView, stepViews } from './src/renderer/src/components/meeting/meetingRoomModel'",
    "export { countEntries } from './src/shared/meeting-room'"
  ].join('\n'), resolveDir: root, loader: 'ts' },
  outfile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent'
})
const {
  changeViews,
  chatBlocks,
  orderEntries,
  removalProposal,
  roomStatus,
  speechView,
  groupNote,
  stepViews,
  countEntries,
  MeetingTurnsController,
  mergeMeetingTurns,
  meetingRootId,
  meetingPresentation,
  meetingResultTag,
  blockingResolutionLabel,
  meetingForNavigation,
  meetingNavigationCatalog,
  currentMeetingSpeech,
  currentTurnsList,
  meetingStageLabel,
  unansweredChairTurns,
  resumeGuard,
  formatMeetingSpeechBody,
  formatMeetingTokens,
  formatMeetingDuration,
  formatSpeechDuration,
  formatLiveTimer
} = await import(pathToFileURL(outfile).href)
let passed = 0
const check = (title, verify) => { verify(); passed++; console.log(`PASS ${title}`) }
const turn = (id, sequence, version, body = id) => ({ id, sequence, version, body, meetingId: 'meeting_data', agentId: 'agent_a', phase: 'report', round: 1, status: 'done', officeTaskId: 'member_a', purpose: 'speech' })
const pages = []
const calls = []
const source = { readTurns: async (id, query) => { calls.push({ id, query }); const next = pages.shift(); if (next instanceof Error) throw next; if (!next) throw new Error('Unexpected read'); return typeof next === 'function' ? next() : next } }
const page = (turns, latestVersion, extra = {}) => ({ meetingId: 'meeting_data', turns, latestVersion, hasMore: false, ...extra })
const updates = []
const controller = new MeetingTurnsController('meeting_data', source, (snapshot) => updates.push(snapshot))
pages.push(page([turn('old_a', 0, 0)], 2, { hasMore: true, nextCursor: 'second' }), page([turn('current', 4, 2)], 2))
await controller.refresh()
check('初次全量分页保留历史版本零正文', () => assert.deepEqual(controller.getSnapshot().turns.map((item) => item.id), ['old_a', 'current']))
check('初始分页无任何版本或序号下界', () => {
  assert.equal(calls.length, 2)
  assert.equal(calls[1].query.cursor, 'second')
  assert.ok(calls.every(({ query }) => query.afterVersion === undefined && query.afterSequence === undefined))
})
check('全量完成后才提交固定水位', () => {
  assert.equal(controller.getSnapshot().latestVersion, 2)
  assert.ok(!updates.some((snapshot) => snapshot.turns.length === 1))
})
pages.push(page([turn('old_a', 0, 3, 'updated old body')], 3))
await controller.refresh()
check('旧序号更新按稳定 ID 覆盖不重复追加', () => {
  assert.equal(controller.getSnapshot().turns.length, 2)
  assert.equal(controller.getSnapshot().turns[0].body, 'updated old body')
})
check('增量不能携带旧序号下界', () => {
  assert.equal(calls.at(-1).query.afterVersion, 2)
  assert.ok(!Object.hasOwn(calls.at(-1).query, 'afterSequence'))
})
check('晚到的低版本发言不能覆盖高版本正文', () => assert.equal(mergeMeetingTurns(controller.getSnapshot().turns, [turn('old_a', 0, 1, 'stale')])[0].body, 'updated old body'))
pages.push(page([turn('partial', 5, 4)], 4, { hasMore: true, nextCursor: 'broken' }), new Error('second page failed'))
await controller.refresh()
check('后页失败保留原记录和水位而非半份快照', () => {
  assert.equal(controller.getSnapshot().latestVersion, 3)
  assert.equal(controller.getSnapshot().turns.length, 2)
  assert.equal(controller.getSnapshot().error, 'second page failed')
})
pages.push(page([turn('retry', 5, 4)], 4))
await controller.refresh()
check('失败后的重试仍从成功水位开始', () => {
  assert.equal(calls.at(-1).query.afterVersion, 3)
  assert.equal(controller.getSnapshot().latestVersion, 4)
  assert.equal(controller.getSnapshot().error, null)
})
let release
pages.push(() => new Promise((resolve) => { release = resolve }), page([turn('late', 6, 6)], 6))
const first = controller.refresh()
await Promise.resolve()
const queued = controller.refresh()
release(page([], 5))
await Promise.all([first, queued])
check('在途更新合并为后续增量不会丢失', () => {
  assert.equal(controller.getSnapshot().latestVersion, 6)
  assert.equal(calls.at(-1).query.afterVersion, 5)
  assert.ok(controller.getSnapshot().turns.some((item) => item.id === 'late'))
})
pages.push(page([turn('wrong', 7, 7)], 7, { meetingId: 'other_meeting' }))
await controller.refresh()
check('跨会议分页拒绝且保留旧水位', () => {
  assert.equal(controller.getSnapshot().latestVersion, 6)
  assert.ok(controller.getSnapshot().error.includes('当前会议'))
})
pages.push(page([], 7, { hasMore: true }))
await controller.refresh()
check('缺少后续游标不能冒充全量完成', () => assert.ok(controller.getSnapshot().error.includes('游标')))
pages.push(page([], 7, { hasMore: true, nextCursor: 'same' }), page([], 7, { hasMore: true, nextCursor: 'same' }))
await controller.refresh()
check('重复游标有界失败不无限翻页', () => assert.ok(controller.getSnapshot().error.includes('重复')))
pages.push(page([], 7, { hasMore: true, nextCursor: 'drifting' }), page([], 8))
await controller.refresh()
check('分页水位漂移不落地', () => assert.ok(controller.getSnapshot().error.includes('水位发生变化')))
pages.push(page([], 5))
await controller.refresh()
check('成功水位不能回退', () => assert.ok(controller.getSnapshot().error.includes('不能回退')))
pages.push(() => new Promise((resolve) => { release = resolve }))
const disposedRead = controller.refresh()
await Promise.resolve()
const beforeDispose = updates.length
controller.dispose()
release(page([turn('disposed', 8, 9)], 9))
await disposedRead
check('卸载后的迟到结果不通知组件也不复活记录', () => {
  assert.equal(updates.length, beforeDispose)
  assert.equal(controller.getSnapshot().latestVersion, 6)
})
const meeting = { id: 'meeting_data', issueId: 'issue_data', containerTaskId: 'container', ownsIssue: true, status: 'active', participants: [], currentTurn: { agentId: 'agent_a' }, createdAt: 1, updatedAt: 1 }
const tasks = [{ id: 'container', issueId: 'issue_data', meetingId: meeting.id, meetingTaskRole: 'container' }, { id: 'member_a', meetingId: meeting.id, meetingTaskRole: 'member' }, { id: 'office_independent', officeAgentId: 'agent_a' }]
check('容器、Issue 与稳定会议标识进入同一会议', () => {
  for (const id of ['container', 'issue_data', meetingRootId(meeting.id), meeting.id]) assert.equal(meetingForNavigation(id, tasks, [meeting]), meeting)
})
check('缺少容器任务仍按稳定 Issue 查看会议', () => assert.equal(meetingForNavigation('issue_data', [], [meeting]), meeting))
check('普通 Issue 中附加的非专属会议不劫持原任务页', () => assert.equal(meetingForNavigation('container', [{ id: 'container', issueId: 'issue_data' }], [{ ...meeting, ownsIssue: false }]), null))
check('独立咨询办公室不归入会议导航', () => assert.equal(meetingNavigationCatalog(tasks, [meeting], []).find((item) => item.id === 'office_independent').viewRootId, undefined))
check('会议内部执行在导航目录中隐藏但保留其可观测记录', () => {
  const member = meetingNavigationCatalog(tasks, [meeting], []).find((item) => item.id === 'member_a')
  assert.equal(member.hidden, true)
  assert.equal(member.viewRootId, meetingRootId(meeting.id))
})
check('停止失败优先于容器取消终态', () => assert.equal(meetingPresentation({ ...meeting, status: 'cancelled', stopState: 'failed' }).label, '停止受阻'))
check('停止中不显示停止成功', () => assert.equal(meetingPresentation({ ...meeting, status: 'cancelled', stopState: 'stopping' }).label, '正在停止'))
check('旧历史取消不伪造整场退出证明', () => assert.equal(meetingPresentation({ ...meeting, status: 'cancelled' }).label, '历史已取消'))
check('只有正式在途发言才能驱动跟随', () => {
  const speech = { ...turn('speaking', 9, 9), status: 'speaking' }
  assert.equal(currentMeetingSpeech(meeting, [speech]), speech)
  assert.equal(currentMeetingSpeech(meeting, [{ ...speech, purpose: 'chair' }]), null)
  assert.equal(currentMeetingSpeech({ ...meeting, stopState: 'stopping' }, [speech]), null)
})

// ---- v2 展示状态、续跑守卫、协议清洗与格式化 ----
const v2Meeting = {
  id: 'm_v2',
  issueId: 'iss_v2',
  flow: 2,
  topic: '会议优化',
  participants: [
    { agentId: 'c', role: 'host' },
    { agentId: 'a', role: 'member' },
    { agentId: 'n', role: 'member', focus: '专挑风险' }
  ],
  status: 'active',
  stage: 'opening',
  round: 1,
  maxRounds: 6,
  maxInnerTurns: 3,
  maxDurationMs: 3_600_000,
  minutes: [],
  noProgress: 0,
  noProgressCap: 2,
  failures: 0,
  pendingChairNotes: [],
  speechCount: 0,
  maxSpeeches: 8,
  activeMs: 0,
  createdAt: 1,
  updatedAt: 1
}
const names = { c: 'Claude大小姐', a: 'Astra大人', n: 'N基米' }
const nameOf = (id) => names[id] ?? id

check('v2 并行发言/归纳/回应/定稿阶段展示正确且绝不出现串行旧文案', () => {
  const opening = meetingPresentation({
    ...v2Meeting,
    currentTurns: [
      { agentId: 'c', role: 'host', phase: 'opening', startedAt: 1000 },
      { agentId: 'a', role: 'member', phase: 'opening', startedAt: 1000 },
      { agentId: 'n', role: 'member', phase: 'opening', startedAt: 1000 }
    ]
  }, nameOf)
  assert.equal(opening.tone, 'running')
  assert.equal(opening.detail, '3 位成员正在各自发言，互相看不到对方的内容')
  assert.ok(!opening.detail.includes('正式发言串行发布'))

  assert.equal(meetingPresentation({ ...v2Meeting, stage: 'triage' }, nameOf).detail, '主持人正在归纳各方意见')
  assert.equal(meetingPresentation({
    ...v2Meeting,
    stage: 'rebuttal',
    currentTurns: [
      { agentId: 'a', role: 'member', phase: 'rebuttal', startedAt: 1000 },
      { agentId: 'n', role: 'member', phase: 'rebuttal', startedAt: 1000 }
    ]
  }, nameOf).detail, '2 位成员正在回应分歧')
  assert.equal(meetingPresentation({ ...v2Meeting, stage: 'verdict' }, nameOf).detail, '主持人正在整理最终结论')
  assert.equal(meetingStageLabel({ stage: 'rebuttal' }), '分歧回应')
})

check('v2 暂停中与停止中/停止受阻按 pendingExits 与 nameOf 准确表达', () => {
  const pausing = meetingPresentation({
    ...v2Meeting,
    pauseRequested: true,
    currentTurns: [
      { agentId: 'a', role: 'member', phase: 'opening', startedAt: 1000 },
      { agentId: 'n', role: 'member', phase: 'opening', startedAt: 1000 }
    ]
  }, nameOf)
  assert.equal(pausing.label, '正在暂停')
  assert.equal(pausing.tone, 'wait')
  assert.equal(pausing.detail, '正在暂停：不会再有新发言，等 2 位说完当前这段')

  const stopping = meetingPresentation({ ...v2Meeting, stopState: 'stopping', pendingExits: ['n'] }, nameOf)
  assert.equal(stopping.label, '正在停止')
  assert.equal(stopping.tone, 'wait')
  assert.equal(stopping.detail, '正在停止：还有 1 位没有确认退出')

  const stopFailed = meetingPresentation({ ...v2Meeting, stopState: 'failed', pendingExits: ['n'] }, nameOf)
  assert.equal(stopFailed.label, '停止受阻')
  assert.equal(stopFailed.tone, 'bad')
  assert.equal(stopFailed.detail, 'N基米没有确认退出，可能仍在运行')
})

check('v2 waiting_user 与 concluded 状态文案区分未决分歧/共识/裁定/提前散会', () => {
  const disputeOpen = { id: 'D1', question: 'Q?', positions: [], status: 'open' }
  const disputeRuled = { id: 'D1', question: 'Q?', positions: [], status: 'ruled', ruling: { choice: 'custom', text: 'OK', at: 1 } }

  const waiting = meetingPresentation({ ...v2Meeting, status: 'waiting_user', disputes: [disputeOpen] }, nameOf)
  assert.equal(waiting.label, '等你决定')
  assert.equal(waiting.tone, 'wait')
  assert.equal(waiting.detail, '有 1 个分歧等你决定')

  assert.equal(meetingPresentation({ ...v2Meeting, status: 'waiting_user', stopReason: 'insufficient_speeches' }).tone, 'wait')
  assert.ok(meetingPresentation({ ...v2Meeting, status: 'waiting_user', stopReason: 'budget' }).detail.includes('预算'))
  assert.ok(meetingPresentation({ ...v2Meeting, status: 'waiting_user', stopReason: 'user_pause' }).detail.includes('暂停'))

  const consensus = meetingPresentation({
    ...v2Meeting,
    status: 'concluded',
    stopReason: 'converged',
    minutes: [{ round: 1, headline: 'OK', outcome: 'consensus', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  assert.equal(consensus.tone, 'done')
  assert.equal(consensus.detail, '会议已结束，没有未决分歧')

  const ruled = meetingPresentation({
    ...v2Meeting,
    status: 'concluded',
    stopReason: 'user_ruling',
    disputes: [disputeRuled],
    minutes: [{ round: 1, headline: 'OK', outcome: 'user_ruling', disputes: [disputeRuled], decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  assert.equal(ruled.tone, 'done')
  assert.equal(ruled.detail, '会议已结束，1 个分歧由你裁定')

  const adoptedEarly = meetingPresentation({
    ...v2Meeting,
    status: 'concluded',
    stopReason: 'user_ruling',
    disputes: [disputeOpen],
    minutes: [{ round: 1, headline: '提前散会', outcome: 'user_ruling', disputes: [disputeOpen], decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  assert.equal(adoptedEarly.tone, 'done')
  assert.ok(adoptedEarly.detail.includes('未决分歧已原样保留'))
})

check('currentTurnsList 与 currentMeetingSpeech 兼容多人并行在途发言', () => {
  const multi = {
    ...v2Meeting,
    currentTurns: [
      { agentId: 'a', role: 'member', phase: 'opening', startedAt: 1000 },
      { agentId: 'n', role: 'member', phase: 'opening', startedAt: 2000 }
    ]
  }
  assert.equal(currentTurnsList(multi).length, 2)
  const spN = { ...turn('sp_n', 1, 1), agentId: 'n', status: 'speaking' }
  assert.equal(currentMeetingSpeech(multi, [spN]), spN)
})

check('resumeGuard 正确判定禁继续、插话解除与预算追加；时长不设上限', () => {
  const chairAnswered = { id: 'ch_1', meetingId: 'm_v2', round: 1, phase: 'verdict', purpose: 'chair', agentId: 'user', officeTaskId: '', status: 'done', sequence: 1 }
  const chairUnanswered = { id: 'ch_2', meetingId: 'm_v2', round: 1, phase: 'verdict', purpose: 'chair', agentId: 'user', officeTaskId: '', status: 'done', sequence: 2 }
  const waitingVerdict = {
    ...v2Meeting,
    status: 'waiting_user',
    stage: 'verdict',
    round: 1,
    verdictCompletedRound: 1,
    minutes: [{ round: 1, decisions: [], objections: [], actionItems: [], openQuestions: [], chairResponses: [{ turnId: 'ch_1', verdict: 'adopted', reason: '已采纳' }], provenance: 'consensus:advisory' }]
  }
  const blocked = resumeGuard(waitingVerdict, [chairAnswered])
  assert.equal(blocked.disabled, true)
  assert.ok(blocked.reason.includes('补充要求'))

  assert.equal(unansweredChairTurns(waitingVerdict, [chairAnswered, chairUnanswered]).map((t) => t.id).join(','), 'ch_2')
  const unblocked = resumeGuard(waitingVerdict, [chairAnswered, chairUnanswered])
  assert.equal(unblocked.disabled, false)

  const speechBudget = resumeGuard({ ...v2Meeting, status: 'waiting_user', stopReason: 'budget', speechCount: 8, maxSpeeches: 8 }, [])
  assert.equal(speechBudget.disabled, false)
  assert.ok(speechBudget.budgetAddition.includes('5 次发言'))

  const durationBudget = resumeGuard({ ...v2Meeting, status: 'waiting_user', stopReason: 'budget', activeMs: 3_600_000, maxDurationMs: 3_600_000 }, [])
  assert.equal(durationBudget.budgetAddition, undefined)

  const tokenBudget = resumeGuard({
    ...v2Meeting,
    status: 'waiting_user',
    stopReason: 'budget',
    maxTokens: 100_000,
    tokenBudgetStep: 50_000,
    usage: { totalTokens: 100_000, costUsd: 0, tokensReported: true, costReported: true }
  }, [])
  assert.ok(tokenBudget.budgetAddition.includes('50k tokens'))
})

check('formatMeetingSpeechBody 隐藏结尾协议 JSON、保留普通代码块、空正文回落且不贴 minutes 原始 JSON', () => {
  const withCodeAndProtocol = formatMeetingSpeechBody({
    purpose: 'speech',
    phase: 'opening',
    status: 'done',
    body: [
      '先看代码示例：',
      '',
      '```js',
      'const keep = true',
      '```',
      '',
      '普通 json 示例不该被删：',
      '',
      '```json',
      '{"hello":"world"}',
      '```',
      '',
      '```json',
      '{"position":"采用并行","blocking":["限流风险"],"suggestions":["加监控"]}',
      '```'
    ].join('\n')
  })
  assert.ok(withCodeAndProtocol.includes('const keep = true'))
  assert.ok(withCodeAndProtocol.includes('{"hello":"world"}'))
  assert.ok(!withCodeAndProtocol.includes('采用并行') && !withCodeAndProtocol.includes('限流风险'))

  const trailingBareJson = formatMeetingSpeechBody({
    purpose: 'speech',
    phase: 'rebuttal',
    status: 'done',
    body: '同意修改方案。\n{"responses":[{"id":"D1","verdict":"accept","reason":"合理"}]}'
  })
  assert.equal(trailingBareJson, '同意修改方案。')

  const emptyAfterStripOpening = formatMeetingSpeechBody({
    purpose: 'speech',
    phase: 'opening',
    status: 'done',
    body: '```json\n{"position":"只保留结构化立场","blocking":["缺回归"],"suggestions":["补测试"]}\n```'
  })
  assert.ok(emptyAfterStripOpening.includes('只保留结构化立场') && emptyAfterStripOpening.includes('缺回归') && emptyAfterStripOpening.includes('补测试'))

  const emptyAfterStripRebuttal = formatMeetingSpeechBody({
    purpose: 'speech',
    phase: 'rebuttal',
    status: 'done',
    body: '{"responses":[{"id":"D1","verdict":"hold","reason":"限流未解决"}]}'
  })
  assert.ok(emptyAfterStripRebuttal.includes('D1') && emptyAfterStripRebuttal.includes('坚持原立场') && emptyAfterStripRebuttal.includes('限流未解决'))

  const minutesBody = formatMeetingSpeechBody({
    purpose: 'minutes',
    phase: 'verdict',
    status: 'done',
    summary: '会议纪要',
    body: JSON.stringify({
      round: 1,
      headline: '重做会议流程，已定两项',
      decisions: ['A', 'B'],
      disputes: [{ id: 'D1', question: 'Q', positions: [], status: 'open' }],
      actionItems: [{ title: 'T', ownerAgentId: 'a', acceptance: [], approval: 'pending' }],
      openQuestions: [],
      objections: [],
      provenance: 'consensus:advisory'
    })
  })
  assert.ok(minutesBody.includes('重做会议流程，已定两项'))
  assert.ok(minutesBody.includes('已定 2 项') && minutesBody.includes('分歧 1 项') && minutesBody.includes('行动项 1 项'))
  assert.ok(!minutesBody.includes('"round"') && !minutesBody.includes('"provenance"') && !minutesBody.includes('{'))

  const brokenMinutes = formatMeetingSpeechBody({
    purpose: 'minutes',
    phase: 'verdict',
    status: 'done',
    summary: '{"round":1,"provenance":"bad"}',
    body: '{bad json "provenance":'
  })
  assert.ok(!brokenMinutes.includes('"round"') && !brokenMinutes.includes('"provenance"') && !brokenMinutes.includes('{'))
})

check('用量与时长格式化纯函数精确输出', () => {
  assert.equal(formatMeetingTokens({ totalTokens: 96_000, costUsd: 0, tokensReported: false, costReported: false }), '至少 96k tokens')
  assert.equal(formatMeetingTokens({ totalTokens: 96_000, costUsd: 0, tokensReported: true, costReported: true }), '96k tokens')
  assert.equal(formatMeetingTokens({ totalTokens: 0, costUsd: 0, tokensReported: false, costReported: false }), null)
  assert.equal(formatMeetingDuration(8 * 60_000), '用时 8 分钟')
  assert.equal(formatMeetingDuration(45_000), '用时 45 秒')
  assert.equal(formatMeetingDuration(65 * 60_000), '用时 1 小时 5 分')
  assert.equal(formatMeetingDuration(0), null)
  assert.equal(formatMeetingDuration(undefined), null)
  assert.equal(formatSpeechDuration(1000, 131_000), '2 分 10 秒')
  assert.equal(formatSpeechDuration(1000, 46_000), '45 秒')
  assert.equal(formatLiveTimer(1000, 73_000), '1:12')
  assert.equal(formatLiveTimer(1000, 124_000), '2:03')
})

check('meetingResultTag 覆盖全部状态与 outcome 分支，绝不误报已达成共识', () => {
  const openDispute = { id: 'D1', question: 'Q?', positions: [], status: 'open' }
  const ruledDispute = { id: 'D1', question: 'Q?', positions: [], status: 'ruled', ruling: { choice: 'custom', text: 'OK', at: 1 } }
  const unresolvedMin = [{ round: 1, headline: '未定稿', outcome: 'unresolved', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  const consensusMin = [{ round: 1, headline: '定稿', outcome: 'consensus', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  const ruledMin = [{ round: 1, headline: '裁定', outcome: 'user_ruling', disputes: [ruledDispute], decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  const legacyMin = [{ round: 1, summary: '历史', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]

  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'cancelled', minutes: unresolvedMin }), { label: '会议未完成', tone: 'bad' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'failed', minutes: consensusMin }), { label: '会议未完成', tone: 'bad' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'active', minutes: unresolvedMin }), { label: '讨论中，尚未定稿', tone: 'running' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'draft', minutes: [] }), { label: '讨论中，尚未定稿', tone: 'running' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'waiting_user', disputes: [openDispute], minutes: unresolvedMin }), { label: '未达成共识，等你决定', tone: 'wait' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'waiting_user', disputes: [], minutes: unresolvedMin }), { label: '等待确认', tone: 'wait' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', disputes: [openDispute], minutes: unresolvedMin }), { label: '提前散会（保留未决分歧）', tone: 'wait' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', disputes: [], minutes: consensusMin }), { label: '已达成共识', tone: 'done' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', disputes: [ruledDispute], minutes: ruledMin }), { label: '主席裁定', tone: 'rule' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', stopReason: 'user_ruling', minutes: unresolvedMin }), { label: '主席裁定', tone: 'rule' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', disputes: [ruledDispute], minutes: legacyMin }), { label: '主席裁定', tone: 'rule' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', minutes: legacyMin }), { label: '历史纪要', tone: 'done' })
  assert.deepEqual(meetingResultTag({ ...v2Meeting, status: 'concluded', disputes: [], minutes: unresolvedMin }), { label: '未达成共识', tone: 'wait' })
})

check('blockingResolutionLabel 准确表达确认态与未确认态', () => {
  assert.equal(blockingResolutionLabel({ id: 'B1', agentId: 'a', text: 'T', coveredBy: 'consensus', ref: 'C1', confirmation: 'accepted' }, 'concluded'), '提出者已确认解决')
  assert.equal(blockingResolutionLabel({ id: 'B2', agentId: 'c', text: 'T', coveredBy: 'consensus', ref: 'C1', confirmation: 'self' }, 'active'), '主持人本人提出，已处理')
  assert.equal(blockingResolutionLabel({ id: 'B3', agentId: 'n', text: 'T', coveredBy: 'dispute', ref: 'D2', confirmation: 'held' }, 'waiting_user'), '提出者不认可，已转为分歧 D2')
  assert.equal(blockingResolutionLabel({ id: 'B4', agentId: 'n', text: 'T', coveredBy: 'dispute', ref: '', confirmation: 'held' }, 'waiting_user'), '提出者不认可，已转为分歧')
  assert.equal(blockingResolutionLabel({ id: 'B5', agentId: 'a', text: 'T', coveredBy: 'consensus', ref: 'C1' }, 'active'), '等提出者确认')
  assert.equal(blockingResolutionLabel({ id: 'B6', agentId: 'a', text: 'T', coveredBy: 'consensus', ref: 'C1' }, 'waiting_user'), '等提出者确认')
  assert.equal(blockingResolutionLabel({ id: 'B7', agentId: 'a', text: 'T', coveredBy: 'consensus', ref: 'C1' }, 'concluded'), '已并入共识')
  assert.equal(blockingResolutionLabel({ id: 'B8', agentId: 'n', text: 'T', coveredBy: 'dispute', ref: 'D1' }, 'active'), '已转为分歧 D1')
})

check('rebuttal 仅确认项无分歧时表达为等待/意见确认而非分歧回应', () => {
  const confirmOnly = {
    ...v2Meeting,
    status: 'active',
    stage: 'rebuttal',
    disputes: [],
    minutes: [{
      round: 1,
      headline: '归纳完成，等提出者确认',
      outcome: 'unresolved',
      decisions: ['D'],
      objections: [],
      disputes: [],
      blocking: [{ id: 'B1', agentId: 'a', text: '需要确认', coveredBy: 'consensus', ref: 'D' }],
      actionItems: [],
      openQuestions: [],
      provenance: 'consensus:advisory'
    }]
  }
  const pres = meetingPresentation(confirmOnly, nameOf)
  assert.equal(pres.label, '等待确认')
  assert.equal(pres.detail, '正在请提出者确认意见是否已解决')
  assert.equal(pres.tone, 'running')
  const stageLabel = meetingStageLabel(confirmOnly)
  assert.notEqual(stageLabel, '分歧回应')
  assert.ok(stageLabel === '等待确认' || stageLabel === '意见确认')
  // 有 open 分歧时仍维持分歧回应
  const withDispute = {
    ...confirmOnly,
    disputes: [{ id: 'D1', question: 'Q?', positions: [{ agentId: 'a', stance: 'S1' }, { agentId: 'n', stance: 'S2' }], status: 'open' }],
    minutes: [{ ...confirmOnly.minutes[0], disputes: [{ id: 'D1', question: 'Q?', positions: [{ agentId: 'a', stance: 'S1' }, { agentId: 'n', stance: 'S2' }], status: 'open' }] }]
  }
  assert.equal(meetingPresentation(withDispute, nameOf).label, '分歧回应')
  assert.equal(meetingStageLabel(withDispute), '分歧回应')

  // 仅 needsChair 分歧 + 阻塞确认项时，needsChair 不进 rebuttal，因此仍显示等待确认 / 意见确认
  const chairOnlyPlusConfirm = {
    ...confirmOnly,
    disputes: [{ id: 'D1', question: 'Q?', positions: [{ agentId: 'a', stance: 'S1' }, { agentId: 'n', stance: 'S2' }], status: 'open', needsChair: true }],
    minutes: [{ ...confirmOnly.minutes[0], disputes: [{ id: 'D1', question: 'Q?', positions: [{ agentId: 'a', stance: 'S1' }, { agentId: 'n', stance: 'S2' }], status: 'open', needsChair: true }] }]
  }
  assert.equal(meetingPresentation(chairOnlyPlusConfirm, nameOf).label, '等待确认')
  assert.equal(meetingStageLabel(chairOnlyPlusConfirm), '意见确认')
})

check('resumeGuard 对 triage 直达 waiting_user（仅 needsChair 分歧）同样禁用继续，插话后解除', () => {
  const chairOnlyWaiting = {
    ...v2Meeting,
    status: 'waiting_user',
    stage: 'triage',
    round: 1,
    triageCompletedRound: 1,
    stopReason: 'needs_decision',
    disputes: [{ id: 'D1', question: '文件锁还是 SQLite', positions: [{ agentId: 'a', stance: '文件锁' }, { agentId: 'n', stance: 'SQLite' }], status: 'open', needsChair: true }],
    minutes: [{ round: 1, headline: '待拍板', decisions: [], objections: [], disputes: [{ id: 'D1', question: '文件锁还是 SQLite', positions: [{ agentId: 'a', stance: '文件锁' }, { agentId: 'n', stance: 'SQLite' }], status: 'open', needsChair: true }], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  }
  const blocked = resumeGuard(chairOnlyWaiting, [])
  assert.equal(blocked.disabled, true)
  assert.ok(blocked.reason.includes('补充要求'))

  const withNote = resumeGuard(chairOnlyWaiting, [
    { id: 'ch_new', meetingId: 'm_v2', round: 1, phase: 'triage', purpose: 'chair', agentId: 'user', officeTaskId: '', status: 'done', sequence: 1 }
  ])
  assert.equal(withNote.disabled, false)

  // 无分歧时暂停在 triage（如 user_pause）不禁用继续
  const pausedNoDispute = {
    ...chairOnlyWaiting,
    stopReason: 'user_pause',
    disputes: [],
    minutes: [{ round: 1, headline: 'ok', decisions: ['D'], objections: [], disputes: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  }
  assert.equal(resumeGuard(pausedNoDispute, []).disabled, false)
})

check('迟到的发言放进它归属的那一圈，不在前面多出一个圈标题', () => {
  const first = { kind: 'first', n: 1 }
  const lap = { kind: 'lap', n: 2 }
  const turn = (id, agentId, sequence, section, startedAt, endedAt, extra = {}) => ({ id, meetingId: 'm', agentId, sequence, status: 'done', purpose: agentId === 'user' ? 'chair' : 'speech', round: 1, phase: 'first', startedAt, endedAt, body: id, room: { section, ...extra } })
  const late = turn('late', 'z', 1, lap, 10, 90, { late: true })
  const base = [late, turn('a1', 'a', 2, first, 10, 20), turn('b1', 'b', 3, first, 10, 30), turn('u1', 'user', 4, first, 100, 100)]
  const meeting = { status: 'waiting_user', room: { kind: 'idea', step: 'first', waiting: 'talk', section: first, seats: [], questions: [] } }
  const shape = (turns, state) => chatBlocks(turns, state).map((block) => block.kind === 'user' ? 'user' : `${block.key}[${block.turns.map((item) => item.id).join()}]`).join(' ')
  assert.equal(shape(base.slice(0, 3), meeting), 'first:1[a1,b1] lap:2[late]')
  const next = [...base, turn('a2', 'a', 5, lap, 110, 120), turn('b2', 'b', 6, lap, 121, 130)]
  const laps = { ...meeting, room: { ...meeting.room, step: 'laps', section: lap } }
  assert.equal(shape(next, laps), 'first:1[a1,b1] lap:2[late,u1,a2,b2]')
  const during = next.map((item) => item.id === 'late' ? { ...item, endedAt: 120.5 } : item)
  assert.equal(shape(during, laps), 'first:1[a1,b1] user lap:2[a2,late,b2]')
  assert.equal(speechView({ ...late, body: '**先说** `结论`。[链接](http://x)' }).gist, '先说 结论。')

  // 回归（#2）：某一圈只有迟到发言时不排到后面圈次之后，也不插到更早的用户插话之前
  const lap3 = { kind: 'lap', n: 3 }
  const final1 = { kind: 'final', n: 1 }
  const soloLateTurns = [
    turn('late2', 'z', 1, lap, 10, 90, { late: true }),
    turn('a1', 'a', 2, first, 10, 20),
    turn('b1', 'b', 3, first, 10, 30),
    turn('u_early', 'user', 4, first, 40, 40),
    turn('a3', 'a', 5, lap3, 110, 120),
    turn('f1', 'a', 6, final1, 130, 140)
  ]
  const finalState = { ...meeting, room: { ...meeting.room, step: 'final', section: final1 } }
  assert.equal(shape(soloLateTurns, finalState), 'first:1[a1,b1] user lap:2[late2] lap:3[a3] final:1[f1]')
  const extraSlowLate = soloLateTurns.map((item) => item.id === 'late2' ? { ...item, endedAt: 115 } : item)
  assert.equal(shape(extraSlowLate, finalState), 'first:1[a1,b1] user lap:2[late2] lap:3[a3] final:1[f1]')
  const withEarlyAndLaterUser = [
    turn('late2', 'z', 1, lap, 10, 90, { late: true }),
    turn('a1', 'a', 2, first, 10, 20),
    turn('b1', 'b', 3, first, 10, 30),
    turn('u_early', 'user', 4, first, 40, 40),
    turn('u_after', 'user', 5, first, 100, 100),
    turn('a2', 'a', 6, lap, 110, 120)
  ]
  assert.equal(shape(withEarlyAndLaterUser, laps), 'first:1[a1,b1] user lap:2[late2,u_after,a2]')
})

check('看一遍之后的提示把问题清单里的分歧也算上', () => {
  const stance = (verdict) => ({ version: 1, verdict, at: 0, ...(verdict === 'object' ? { reason: 'r', alternative: 'x' } : {}) })
  const entry = (id, area, verdicts, extra = {}) => ({ id, area, title: id, text: id, version: 1, history: [], stances: Object.fromEntries(Object.entries(verdicts).map(([agentId, verdict]) => [agentId, stance(verdict)])), ...extra })
  const meeting = { status: 'waiting_user', participants: [{ agentId: 'a' }, { agentId: 'b' }], room: { kind: 'review', target: 'document', step: 'final', waiting: 'decide', section: { kind: 'final', n: 1 }, seats: [], questions: [], counts: {} } }
  const say = (...entries) => roomStatus(meeting, { entries }, [], (id) => id).text
  const agreed = { a: 'agree', b: 'agree' }
  assert.equal(say(entry('E1', 'doc', agreed), entry('Q1', 'issue', agreed)), '大家看完了，没有不同意见，等你收尾')
  assert.equal(say(entry('E1', 'doc', agreed), entry('Q1', 'issue', { a: 'agree', b: 'object' })), '问题清单里有 1 处谈不拢，等你定')
  assert.equal(say(entry('E1', 'doc', { a: 'agree', b: 'object' }), entry('Q1', 'issue', {}, { linkedIds: ['E1'] })), '有 1 处谈不拢，等你定')
  assert.equal(say(entry('E1', 'doc', agreed), entry('Q1', 'issue', { a: 'agree', b: 'object' }, { linkedIds: ['E1'] })), '问题清单里有 1 处谈不拢，等你定')
  assert.equal(say(entry('E1', 'doc', { a: 'agree' })), '大家看完了，还有 1 条有人没表态，等你收尾')
})

check('正在暂停时卡住的人仍能处理；出故障停着时说清继续会做什么', () => {
  const meeting = (status, room, extra = {}) => ({ status, participants: [{ agentId: 'a' }, { agentId: 'b' }], room: { kind: 'idea', step: 'laps', section: { kind: 'lap', n: 2 }, lapsLeft: 1, questions: [], counts: {}, ...room }, ...extra })
  const stuck = roomStatus(meeting('active', { seats: [{ agentId: 'a', state: 'stuck' }, { agentId: 'b', state: 'waiting' }] }, { pauseRequested: true }), null, [], (id) => id)
  assert.ok(stuck.text.startsWith('正在暂停') && stuck.text.includes('a很久没动静'))
  assert.deepEqual(stuck.actions.map((action) => action.key), ['keep', 'skip'])
  const trouble = roomStatus(meeting('waiting_user', { waiting: 'trouble', seats: [{ agentId: 'a', state: 'failed', error: '限流' }, { agentId: 'b', state: 'skipped' }] }), null, [], (id) => id)
  assert.ok(trouble.text.includes('会再试没说成的人'))
})

check('提议删掉的条目留在原位，生效了才收起；聊天标签写提议', () => {
  const agree = { version: 2, verdict: 'agree', at: 0 }
  const entry = (id, stances, removal) => ({ id, area: 'doc', title: `节${id}`, text: 't', version: 2, history: [], stances, ...(removal ? { removed: true, removal } : {}) })
  const doc = { entries: [
    entry('E1', {}),
    entry('E2', { a: agree }, { by: 'a', reason: '多余', needsConsent: true }),
    entry('E3', { a: agree, b: agree }, { by: 'a', reason: '多余', needsConsent: true }),
    entry('E4', { a: agree }, { by: 'a', reason: '重复', into: 'E1', needsConsent: true }),
    entry('E5', { a: agree }, { by: 'a', reason: '重复', into: 'E1', needsConsent: false })
  ] }
  const ids = ['a', 'b']
  const ordered = orderEntries(doc, 'doc', ids)
  assert.deepEqual(ordered.shown.map((item) => item.id), ['E1', 'E2', 'E4'])
  assert.deepEqual(ordered.removed.map((item) => item.id), ['E3', 'E5'])
  const name = (id) => id.toUpperCase()
  assert.deepEqual(removalProposal(doc, doc.entries[1], ids, name), { title: 'A提议删掉', reason: '多余', approve: '就删掉' })
  assert.equal(removalProposal(doc, doc.entries[3], ids, name).title, 'A提议并进「节E1」')
  assert.equal(removalProposal(doc, doc.entries[2], ids, name), null)
  const chips = changeViews([
    { op: 'remove', entryId: 'E2', title: '节E2', ok: true },
    { op: 'merge', entryId: 'E4', title: '节E4', ok: true },
    { op: 'merge', entryId: 'E5', title: '节E5', ok: true },
    { op: 'agree_rest', title: '其余 1 条', ok: true },
    { op: 'agree_rest', title: '其余条目', ok: false, note: '没生效' }
  ], doc)
  assert.deepEqual(chips.map((chip) => chip.label), ['提议删掉', '提议并走', '合并', '其余同意'])
})

/* ---- 第二轮红队 ---- */
const upper = (id) => id.toUpperCase()
const stance = (verdict) => ({ version: 1, verdict, at: 1 })
const docEntry = (id, votes, extra = {}) => ({ id, area: 'doc', title: `节${id}`, text: 't', version: 1, history: [], stances: Object.fromEntries(Object.entries(votes).map(([who, verdict]) => [who, stance(verdict)])), ...extra })
const roomOf = (room, extra = {}) => ({ status: 'waiting_user', participants: ['a', 'b', 'c'].map((agentId) => ({ agentId })), room: { kind: 'idea', step: 'final', section: { kind: 'final', n: 1 }, waiting: 'decide', lapsLeft: 0, seats: ['a', 'b', 'c'].map((agentId) => ({ agentId, state: 'done' })), questions: [], counts: { total: 0, user: 0, agreed: 0, objected: 0, pending: 0 }, ...room }, ...extra })
const said = (agentId, changes = []) => ({ id: `f_${agentId}`, agentId, purpose: 'speech', status: 'done', startedAt: 100, room: { section: { kind: 'final', n: 1 }, changes } })
const lapOf = (changes = []) => ({ kind: 'group', key: 'final:1', section: { kind: 'final', n: 1 }, turns: [said('a', changes), said('b'), said('c')], live: [] })
const everyone = { a: 'agree', b: 'agree', c: 'agree' }

check('[甲 P0-2] 有人没表态，圈标题不写「都同意」，条数与顶部一致', () => {
  const doc = { entries: [docEntry('E1', { a: 'agree', b: 'agree' }), docEntry('E2', everyone)] }
  assert.equal(groupNote(lapOf(), roomOf({}), doc, true), '3 人看完，1 条还没谈定')
  assert.ok(roomStatus(roomOf({}), doc, [], upper).text.includes('还有 1 条有人没表态'))
  assert.equal(groupNote(lapOf(), roomOf({}), { entries: [docEntry('E2', everyone)] }, true), '3 人都同意')
  assert.equal(groupNote(lapOf(), roomOf({}), null, true), '3 人看完')
  assert.equal(groupNote(lapOf(), roomOf({}), doc, false), '3 人看完')
})
check('[甲 P0-2] 改稿评审：只写在问题上的分歧也算进圈标题', () => {
  const doc = { entries: [docEntry('n1', everyone), { ...docEntry('q1', { b: 'object' }), area: 'issue' }] }
  const meeting = roomOf({ kind: 'review', target: 'document' })
  assert.equal(groupNote(lapOf(), meeting, doc, true), '1 处不同意')
  assert.ok(roomStatus(meeting, doc, [], upper).text.startsWith('问题清单里有 1 处谈不拢'))
})
check('[甲 P0-2] 用户替他们定的不写成「都同意」', () => {
  const decided = docEntry('E1', { a: 'agree' }, { user: 'decided', history: [{ by: 'user', at: 200 }] })
  assert.equal(groupNote(lapOf(), roomOf({}), { entries: [decided] }, true), '1 处由你定')
  const objected = docEntry('E2', {}, { user: 'decided', history: [{ by: 'user', at: 200 }] })
  assert.equal(groupNote(lapOf([{ op: 'object', entryId: 'E2', title: '节E2', ok: true }]), roomOf({}), { entries: [objected] }, true), '1 处由你定')
  const premise = docEntry('E3', {}, { user: 'decided', history: [{ by: 'user', at: 1 }] })
  assert.equal(groupNote(lapOf(), roomOf({}), { entries: [premise, docEntry('E4', everyone)] }, true), '3 人都同意')
})
check('[甲 P0-2] 随机组合：写「都同意」时 countEntries 一定没有待表态和分歧', () => {
  let seed = 7
  const next = (size) => { seed = (seed * 16807) % 2147483647; return seed % size }
  let wrote = 0
  for (let run = 0; run < 2000; run++) {
    const entries = Array.from({ length: 1 + next(3) }, (_, index) => docEntry(`E${index}`, Object.fromEntries(['a', 'b', 'c'].flatMap((who) => { const pick = next(8); return pick < 6 ? [[who, 'agree']] : pick === 6 ? [[who, 'object']] : [] })), next(5) ? {} : { user: 'decided' }))
    const note = groupNote(lapOf(), roomOf({}), { entries }, true)
    if (!note.includes('都同意')) continue
    wrote++
    const counts = countEntries({ entries }, ['a', 'b', 'c'], 'doc')
    assert.equal(counts.pending + counts.objected, 0)
  }
  assert.ok(wrote > 100)
})
check('[甲 P1-4] 进行中有人失败只给重试和不管他，停下后才给换人', () => {
  const seats = [{ agentId: 'a', state: 'failed', error: '超时' }, { agentId: 'b', state: 'done' }, { agentId: 'c', state: 'done' }]
  const keys = (meeting) => roomStatus(meeting, null, [], upper).actions.map((action) => action.key)
  assert.deepEqual(keys(roomOf({ step: 'laps', section: { kind: 'lap', n: 2 }, waiting: undefined, seats }, { status: 'active' })), ['retry', 'drop'])
  assert.deepEqual(keys(roomOf({ step: 'laps', section: { kind: 'lap', n: 2 }, waiting: 'talk', seats })), ['retry', 'replace', 'drop'])
})
check('[甲 P1-5] 重开后步骤条不显示圈数，提示接着聊什么', () => {
  const meeting = roomOf({ step: 'laps', waiting: 'talk' })
  assert.ok(stepViews(meeting).every((step) => !step.sub))
  assert.equal(roomStatus(meeting, null, [], upper).text, '重新打开了，接着聊什么？')
  assert.equal(stepViews(roomOf({ step: 'laps', section: { kind: 'lap', n: 4 }, waiting: 'talk' })).find((step) => step.sub).sub, '第 4 圈')
})
check('[甲 P0-1] 进程没退出不是停止失败；用户点的停止没成才是', () => {
  const soft = roomOf({ step: 'laps', section: { kind: 'lap', n: 2 }, waiting: 'talk' }, { stopState: 'failed', pendingExits: ['c', 'c'] })
  assert.equal(roomStatus(soft, null, [], upper).text, 'C的进程还没退出，可以直接继续。第 2 圈说完了，想留哪个、加点什么？')
  assert.equal(roomStatus({ ...soft, status: 'concluded' }, null, [], upper).text, 'C的进程还没退出，可以直接继续')
  assert.ok(roomStatus({ ...soft, status: 'cancelled', stopIntent: 'cancel' }, null, [], upper).text.startsWith('没停下来'))
})

console.log(`MEETING UI DATA SMOKE PASSED: ${passed} checks`)

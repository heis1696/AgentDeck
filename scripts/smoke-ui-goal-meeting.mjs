#!/usr/bin/env node
/**
 * Batch C component behavior smoke: real GoalPanel/MeetingPanel/MeetingCard/
 * WorkspaceView mounted in React DOM with an isolated bridge fixture.
 *
 * Meeting v2 coverage: shared participant picker (2~5 seats, no captain
 * requirement, system/dsh excluded), duplicate rejection, host handover,
 * draft retention across remounts, brief/topic split, compact card display
 * (speech counts, disputes, adopt-with-conclusion, waiting_user interjection).
 *
 * Run directly with: node scripts/smoke-ui-goal-meeting.mjs
 * This is intentionally not registered in package.json; package scripts are
 * shared integration-owned files.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div><div id="confirm"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
window.Element.prototype.getClientRects = function () { return [{ width: 120, height: 20 }] }

const outfile = path.join(root, 'out/smoke-ui-goal-meeting.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-draft-bridge'",
      "export { act, createElement, Fragment } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { ConfirmHost } from './src/renderer/src/ui/Confirm'",
      "export { GoalPanel } from './src/renderer/src/components/goal/GoalPanel'",
      "export { MeetingPanel } from './src/renderer/src/components/meeting/MeetingPanel'",
      "export { MeetingCard } from './src/renderer/src/components/meeting/MeetingCard'",
      "export { WorkspaceView } from './src/renderer/src/components/WorkspaceView'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const { act, createElement, createRoot, ui, ConfirmHost, GoalPanel, MeetingPanel, MeetingCard, WorkspaceView } = await import(pathToFileURL(outfile).href)
const api = window.agentdeck
const host = document.getElementById('app')
const confirmHost = document.getElementById('confirm')
let appRoot
let confirmRoot

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 3) => act(async () => { for (let i = 0; i < rounds; i++) await sleep() })
const mount = async (Component, props) => act(async () => {
  appRoot ??= createRoot(host)
  appRoot.render(createElement(Component, props))
  await sleep()
})
const unmount = async () => act(async () => { appRoot?.render(null); await sleep() })
const click = (node) => act(async () => { assert(node, 'click target exists'); node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await sleep() })
const fill = (node, value) => act(async () => {
  assert(node, 'fill target exists')
  const prototype = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const choose = (node, value) => act(async () => {
  assert(node, 'select target exists')
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
})
const pressEnter = (node) => act(async () => { node.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); await sleep() })
const buttonByText = (text) => [...host.querySelectorAll('button')].find((button) => button.textContent.includes(text))
const seatRows = () => [...host.querySelectorAll('.mt-seat')]

const goalListeners = new Set()
const goalDeletedListeners = new Set()
const meetingListeners = new Set()
const original = {
  goals: { ...api.goals },
  meetings: { ...api.meetings },
  agents: { ...api.agents }
}
let goalRows = []
let meetingRows = []
let goalListError = null
let meetingListError = null
const goalCalls = { list: 0, cancel: 0 }
const meetingCalls = { list: 0, interject: 0, cancel: 0, adopt: 0, create: [], approve: [] }

api.goals.list = async () => {
  goalCalls.list++
  if (goalListError) throw new Error(goalListError)
  return goalRows.map((goal) => ({ ...goal }))
}
api.goals.onUpdated = (listener) => { goalListeners.add(listener); return () => goalListeners.delete(listener) }
api.goals.onDeleted = (listener) => { goalDeletedListeners.add(listener); return () => goalDeletedListeners.delete(listener) }
api.goals.cancel = async (id) => {
  goalCalls.cancel++
  const goal = goalRows.find((item) => item.id === id)
  if (goal) { goal.status = 'cancelled'; goal.stopReason = 'user_cancel'; goal.blockedReason = 'Cancelled by user'; for (const listener of goalListeners) listener({ ...goal }) }
  return { ok: true }
}
api.meetings.list = async () => {
  meetingCalls.list++
  if (meetingListError) throw new Error(meetingListError)
  return meetingRows.map((meeting) => ({ ...meeting, participants: meeting.participants.map((participant) => ({ ...participant })), minutes: meeting.minutes.map((minute) => ({ ...minute, actionItems: minute.actionItems.map((item) => ({ ...item })) })) }))
}
api.meetings.onUpdated = (listener) => { meetingListeners.add(listener); return () => meetingListeners.delete(listener) }
api.meetings.interject = async () => { meetingCalls.interject++; return { ok: false, error: '主席意见暂不可发送' } }
api.meetings.cancel = async () => { meetingCalls.cancel++; return { ok: true } }
api.meetings.approveAction = async (_id, index, verdict) => { meetingCalls.approve.push({ index, verdict }); return { ok: true } }
api.meetings.adopt = async () => { meetingCalls.adopt++; return { ok: true } }
// create 记录进 smoke 自己的 meetingRows（与上面被覆盖的 list 同源），保证创建后 refresh 能读到
api.meetings.create = async (input) => {
  meetingCalls.create.push({ ...input, participants: input.participants.map((participant) => ({ ...participant })) })
  const meeting = {
    id: `meeting-smoke-${meetingCalls.create.length}`, issueId: input.issueId, topic: input.topic,
    participants: input.participants.map((participant) => ({ ...participant })), status: 'draft',
    round: 0, maxRounds: 6, maxInnerTurns: 3, maxDurationMs: 3_600_000, minutes: [],
    noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], createdAt: Date.now(), updatedAt: Date.now()
  }
  meetingRows.push(meeting)
  return meeting
}

// 会议 v2 名册：系统内置（锻造师/分诊师/Git）、dsh 平台都必须被排除；
// 没有任何队长头衔——资格不再要求队长
const roster = [
  { id: 'ag_forge', name: '锻造师', backend: 'zcode', color: '#111111' },
  { id: 'ag_triage', name: '分诊师', backend: 'zcode', color: '#222222' },
  { id: 'ag_git', name: 'Git队员', backend: 'zcode', color: '#333333' },
  { id: 'ag_dsh', name: 'DSH队员', backend: 'dsh', color: '#444444' },
  { id: 'w1', name: '队员一', backend: 'zcode', color: '#555555' },
  { id: 'w2', name: '队员二', backend: 'zcode', color: '#666666' },
  { id: 'w3', name: '队员三', backend: 'zcode', color: '#777777' },
  { id: 'w4', name: '队员四', backend: 'zcode', color: '#888888' },
  { id: 'w5', name: '队员五', backend: 'zcode', color: '#999999' }
]
api.agents.list = async () => roster.map((agent) => ({ ...agent }))

const now = Date.now()
const task = { id: 'task-batch-c', title: 'Batch C fixture', workdir: 'C:\\fixture', backend: 'zcode', status: 'queued', eventCount: 0 }
const makeGoal = (patch = {}) => ({ id: 'goal-c', issueId: 'issue-c', text: '验证目标流程', completionConditions: ['smoke passes'], stopConditions: [], maxRuns: 3, maxDurationMs: 60_000, status: 'active', runCount: 1, totalDurationMs: 1_000, currentRunId: 'run-c', createdAt: now, updatedAt: now, ...patch })
const makeMeeting = (patch = {}) => ({ id: 'meeting-c', issueId: 'issue-c', topic: '验证会议流程', participants: [{ agentId: 'agent_c1', role: 'reporter' }, { agentId: 'agent_c2', role: 'critic' }, { agentId: 'agent_c3', role: 'designer' }], status: 'active', round: 1, maxRounds: 2, maxInnerTurns: 3, maxDurationMs: 60_000, minutes: [], noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], createdAt: now, updatedAt: now, ...patch })
const cardAgents = await original.agents.list()

const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
}

const LONG_FIRST_LINE = '这行议题特别长需要超过七十二个字才能验证截断'.repeat(4)
const LONG_BRIEF = `${LONG_FIRST_LINE}\n约束：不能丢掉停止确认。\n补充：浮窗里就能处理裁定。`
const RETAINED_BRIEF = '换一个议题验证草稿保留\n切去别的页面再回来，输入与成员配置都还在。'
const PANEL_BRIEF = '评审团队会议 v2 的浮窗与详情页分工\n议题正文多于一行，用来确认完整 brief 原样提交，而 topic 只保留首行标题。'
const PANEL_BRIEF_2 = '第二轮评审：插话与散会路径\n确认草稿保留后再次创建。'
const PANEL_TOPIC = '评审团队会议 v2 的浮窗与详情页分工'

try {
  confirmRoot = createRoot(confirmHost)
  await act(async () => confirmRoot.render(createElement(ConfirmHost)))

  goalRows = []
  goalListError = 'goal store unavailable'
  await mount(GoalPanel, { task, issueId: 'issue-c', open: true, onToggle() {}, onGoal() {} })
  await settle()
  check(host.querySelector('[data-goal-state="error"]'), 'goal read failure is distinct and does not open creation')
  check(!host.querySelector('.dialog'), 'goal creation stays disabled after initial read failure')

  goalListError = null
  await click(host.querySelector('[data-goal-state="error"] button'))
  await settle()
  check(host.querySelector('[data-goal-state="empty"]'), 'goal retry recovers to known empty state')
  check(host.querySelector('.dialog'), 'creation opens only after a successful empty read')
  await unmount()
  ui.reset()

  const readGoalList = api.goals.list
  let finishGoalRead
  api.goals.list = () => new Promise((resolve) => { finishGoalRead = resolve })
  await mount(GoalPanel, { task, issueId: 'issue-c', open: true, onToggle() {}, onGoal() {} })
  await act(async () => { for (const listener of goalListeners) listener(makeGoal({ text: 'Live goal update' })) })
  finishGoalRead([])
  await settle()
  check(host.textContent.includes('Live goal update') && !host.querySelector('.dialog'), 'older empty goal read cannot overwrite live goal or open creation')
  api.goals.list = readGoalList
  await unmount()
  ui.reset()

  goalRows = [makeGoal({ status: 'blocked', runCount: 3, maxRuns: 3, currentRunId: undefined, stopReason: 'run_budget', blockedReason: 'Goal run budget exhausted (3/3)' })]
  await mount(GoalPanel, { task, issueId: 'issue-c', open: true, onToggle() {}, onGoal() {} })
  await settle()
  check(host.textContent.includes('已达到最大轮数'), 'goal stop reason is readable')
  check(![...host.querySelectorAll('button')].some((button) => button.textContent.includes('重试')), 'exhausted goal has no retry action')
  await act(async () => { for (const listener of goalListeners) listener({ ...goalRows[0], status: 'waiting_user' }) })
  check(!host.querySelector('.goal-panel-actions button'), 'Waiting goals with exhausted budgets cannot offer continue')
  await click(host.querySelector('[title^="取消目标"]'))
  check(document.querySelector('.confirm-dialog')?.textContent.includes('保留'), 'goal cancellation explains retained records')
  check(goalCalls.cancel === 0, 'cancel is not called before confirmation')
  await click(document.querySelector('.confirm-dialog .btn.danger'))
  await settle()
  check(goalCalls.cancel === 1, 'confirmed goal cancellation calls bridge once')
  await unmount()
  ui.reset()

  meetingRows = []
  meetingListError = 'meeting store unavailable'
  await mount(MeetingPanel, { issueId: 'issue-c', open: true, onToggle() {}, onMeeting() {} })
  await settle()
  check(host.querySelector('[data-meeting-state="error"]'), 'meeting read failure is distinct')
  check(!host.querySelector('.meeting-create'), 'meeting creation stays disabled after initial read failure')
  meetingListError = null
  await click(host.querySelector('[data-meeting-state="error"] button'))
  await settle()
  check(host.querySelector('[data-meeting-state="empty"]'), 'meeting retry recovers to known empty state')
  check(host.querySelector('.meeting-create-btn')?.textContent.includes('创建并开始'), 'meeting creation names its start consequence')
  await unmount()
  ui.reset()

  const readMeetingList = api.meetings.list
  let finishMeetingRead
  api.meetings.list = () => new Promise((resolve) => { finishMeetingRead = resolve })
  await mount(MeetingPanel, { issueId: 'issue-c', open: true, onToggle() {}, onMeeting() {} })
  await act(async () => { for (const listener of meetingListeners) listener(makeMeeting()) })
  finishMeetingRead([])
  await settle()
  check(host.querySelector('.meeting-participants') && !host.querySelector('.meeting-create'), 'older empty meeting read cannot overwrite a live meeting')
  api.meetings.list = readMeetingList
  await unmount()
  ui.reset()

  const activeMeeting = makeMeeting()
  let resolveInterject
  api.meetings.interject = () => {
    meetingCalls.interject++
    return new Promise((resolve) => { resolveInterject = resolve })
  }
  await mount(MeetingCard, { meeting: activeMeeting, agents: cardAgents, run: (action) => action() })
  const noteInput = host.querySelector('input[aria-label="主席插话"]')
  await fill(noteInput, '第一条意见')
  await click(host.querySelector('[title="发送插话"]'))
  await fill(noteInput, '用户后来改写的意见')
  await click(host.querySelector('.meeting-interject button'))
  check(meetingCalls.interject === 1, 'duplicate interjection is rejected while the first request is pending')
  check(host.querySelector('[data-interject-state="pending"]'), 'interjection exposes pending state')
  resolveInterject({ ok: true })
  await settle()
  check(noteInput.value === '用户后来改写的意见', 'successful interjection does not erase newer draft edits')
  check(meetingCalls.interject === 1, 'duplicate interjection click is guarded')
  await click(host.querySelector('.meeting-interject button'))
  await fill(noteInput, '中间修改')
  await fill(noteInput, '用户后来改写的意见')
  resolveInterject({ ok: true })
  await settle()
  check(noteInput.value === '用户后来改写的意见', 'same-text interjection ABA preserves the newer draft')
  await unmount()

  api.meetings.interject = async () => { meetingCalls.interject++; return { ok: false, error: '主席意见被会议状态拒绝' } }
  await mount(MeetingCard, { meeting: activeMeeting, agents: cardAgents, run: (action) => action() })
  const failedNote = host.querySelector('input[aria-label="主席插话"]')
  await fill(failedNote, '失败后仍需修改的意见')
  await click(host.querySelector('[title="发送插话"]'))
  await settle()
  check(failedNote.value === '失败后仍需修改的意见' && host.querySelector('[data-interject-state="error"]'), 'rejected interjection keeps its draft and reports failure')
  await unmount()

  // v2 变更：waiting_user 也可以插话（旧 v1 断言「waiting 不能插话」已随契约放开更新）
  const waitingMeeting = makeMeeting({ status: 'waiting_user' })
  api.meetings.interject = async () => { meetingCalls.interject++; return { ok: true } }
  const interjectBeforeWaiting = meetingCalls.interject
  await mount(MeetingCard, { meeting: waitingMeeting, agents: cardAgents, run: (action) => action() })
  const waitingNote = host.querySelector('input[aria-label="主席插话"]')
  check(waitingNote && !waitingNote.disabled, 'waiting_user interjection input stays available')
  await fill(waitingNote, '等待中的意见')
  await pressEnter(waitingNote)
  await settle()
  check(meetingCalls.interject === interjectBeforeWaiting + 1, 'waiting_user accepts chair interjection')
  await unmount()

  await mount(MeetingCard, { meeting: activeMeeting, agents: cardAgents, run: (action) => action() })
  await click(host.querySelector('[title^="取消会议"]'))
  check(document.querySelector('.confirm-dialog')?.textContent.includes('停止当前会议'), 'meeting cancellation explains active task consequence')
  check(meetingCalls.cancel === 0, 'meeting cancel waits for confirmation')
  await click(document.querySelector('.confirm-dialog .btn'))
  check(meetingCalls.cancel === 0, 'cancelled confirmation does not call bridge')
  await unmount()
  ui.reset()

  const actionItem = { title: '执行发布检查', ownerAgentId: 'agent_c1', acceptance: ['npm run typecheck passes', '发布清单已核对'], approval: 'pending', taskId: 'parked-c' }
  const concludedMeeting = makeMeeting({ status: 'concluded', stopReason: 'converged', minutes: [{ round: 1, summary: '已达成共识', decisions: [], objections: [], actionItems: [actionItem], openQuestions: [], provenance: 'consensus:advisory' }] })
  await mount(MeetingCard, { meeting: concludedMeeting, agents: cardAgents, run: (action) => action() })
  check(host.textContent.includes('负责人：甲队长') && host.textContent.includes('验收条件：npm run typecheck passes；发布清单已核对'), 'action item shows assignee and acceptance criteria')
  const approve = [...host.querySelectorAll('button')].find((button) => button.textContent.includes('批准并开始执行'))
  await click(approve)
  check(document.querySelector('.confirm-dialog')?.textContent.includes('释放已停放的任务并立即开始执行'), 'approval confirmation states start consequence')
  check(meetingCalls.approve.length === 0, 'approval waits for confirmation')
  await click(document.querySelector('.confirm-dialog .btn.primary'))
  await settle()
  check(meetingCalls.approve.some((call) => call.verdict === 'approved'), 'confirmed approval uses approved verdict')
  await unmount()
  ui.reset()

  const rejectMeeting = makeMeeting({ id: 'meeting-reject', status: 'concluded', minutes: [{ round: 1, summary: '待复核', decisions: [], objections: [], actionItems: [{ ...actionItem, approval: 'pending' }], openQuestions: [], provenance: 'consensus:advisory' }] })
  await mount(MeetingCard, { meeting: rejectMeeting, agents: cardAgents, run: (action) => action() })
  await click([...host.querySelectorAll('button')].find((button) => button.textContent.trim() === '拒绝'))
  await settle()
  check(meetingCalls.approve.some((call) => call.verdict === 'rejected'), 'rejecting an action item never uses the start approval verdict')
  await unmount()
  ui.reset()

  // ---- MeetingCard v2：精简展示、发言计数、在途发言、分歧、散会与打开会议 ----
  const v2Meeting = makeMeeting({
    flow: 2,
    status: 'waiting_user',
    speechCount: 5,
    maxSpeeches: 8,
    currentTurns: [
      { agentId: 'agent_c1', role: 'host', phase: 'opening', startedAt: now },
      { agentId: 'agent_c2', role: 'member', phase: 'opening', startedAt: now }
    ],
    disputes: [{ id: 'D1', question: '采用哪种排序方案', positions: [], status: 'open' }],
    minutes: [{ round: 1, headline: '倾向方案 A', summary: '', decisions: ['决定一', '决定二'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  let openMeetingCalls = 0
  await mount(MeetingCard, { meeting: v2Meeting, agents: cardAgents, run: (action) => action(), onOpenMeeting: () => { openMeetingCalls++ } })
  check(host.textContent.includes('等你决定') && host.textContent.includes('已用 5/8 次发言'), 'v2 status line shows presentation label and speech count')
  check(host.textContent.includes('2 人发言中') && host.textContent.includes('甲队长、乙队长'), 'concurrent turns show count and member names')
  check(!host.textContent.includes('🗣') && !host.textContent.includes('第 1 / 2 轮'), 'compact card drops emoji and hardcoded round counter')
  check(host.textContent.includes('倾向方案 A') && host.textContent.includes('2 项决定'), 'minutes show headline and decision count')
  check(host.querySelector('.meeting-minutes [data-result-tag]')?.textContent === '未达成共识，等你决定', 'card minutes show shared waiting result tag')
  check(host.textContent.includes('1 个分歧等你决定'), 'open disputes expose a decision count')
  check(buttonByText('打开会议'), 'card offers an open-meeting entry')
  await click(buttonByText('打开会议'))
  check(openMeetingCalls === 1, 'open-meeting button routes through the provided callback')
  await click(buttonByText('按现在的结论散会'))
  check(document.querySelector('.confirm-dialog')?.textContent.includes('原样保留'), 'adopt confirmation explains unresolved disputes are preserved')
  check(meetingCalls.adopt === 0, 'adopt waits for confirmation')
  await click(document.querySelector('.confirm-dialog .btn.primary'))
  await settle()
  check(meetingCalls.adopt === 1, 'confirmed adopt calls the bridge once')
  await unmount()
  ui.reset()

  // ---- MeetingCard 结论标签同源与停止受阻出路 ----
  const activeWithMinutes = makeMeeting({
    flow: 2,
    status: 'active',
    minutes: [{ round: 1, headline: '先看初版', outcome: 'unresolved', decisions: ['D'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  await mount(MeetingCard, { meeting: activeWithMinutes, agents: cardAgents, run: (action) => action() })
  check(host.querySelector('.meeting-minutes [data-result-tag]')?.textContent === '讨论中，尚未定稿', 'active meeting card never misreports consensus')
  await unmount()

  const consensusCard = makeMeeting({
    flow: 2,
    status: 'concluded',
    stopReason: 'converged',
    minutes: [{ round: 1, headline: '全部同意', outcome: 'consensus', decisions: ['OK'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  await mount(MeetingCard, { meeting: consensusCard, agents: cardAgents, run: (action) => action() })
  check(host.querySelector('.meeting-minutes [data-result-tag]')?.textContent === '已达成共识', 'concluded consensus card shows 已达成共识')
  await unmount()

  const stopFailedWaitAdopt = makeMeeting({
    flow: 2,
    status: 'waiting_user',
    stopState: 'failed',
    stopIntent: 'adopt',
    minutes: [{ round: 1, headline: '等你处理', outcome: 'unresolved', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  await mount(MeetingCard, { meeting: stopFailedWaitAdopt, agents: cardAgents, run: (action) => action() })
  check(host.querySelector('.meeting-minutes [data-result-tag]')?.textContent === '等待确认', 'waiting_user card without disputes shows 等待确认')
  const resumeBtn = host.querySelector('[title="继续会议"]')
  const retryAdoptBtn = host.querySelector('.meeting-adopt')
  check(resumeBtn && !resumeBtn.disabled, 'waiting_user + stopState=failed keeps resume enabled on card')
  check(retryAdoptBtn && !retryAdoptBtn.disabled && retryAdoptBtn.textContent.trim() === '重试散会' && retryAdoptBtn.classList.contains('primary'),
    'waiting_user + stopState=failed + stopIntent=adopt shows primary 重试散会 button on card')
  await click(host.querySelector('[title^="取消会议"]'))
  check(document.querySelector('.confirm-dialog')?.textContent.includes('会议会标为已取消，行动项将不能再批准'),
    'card stop confirmation states cancellation invalidates action item approvals')
  await click(document.querySelector('.confirm-dialog .btn'))
  await unmount()
  ui.reset()

  const stopFailedCancelled = makeMeeting({
    flow: 2,
    status: 'cancelled',
    stopState: 'failed',
    minutes: [{ round: 1, headline: '中途停止', outcome: 'unresolved', decisions: [], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  await mount(MeetingCard, { meeting: stopFailedCancelled, agents: cardAgents, run: (action) => action() })
  check(host.querySelector('.meeting-minutes [data-result-tag]')?.textContent === '会议未完成', 'cancelled meeting card shows 会议未完成')
  const cancelledButtons = [...host.querySelectorAll('.meeting-actions > button')].map((b) => b.textContent.trim())
  check(cancelledButtons.length === 2 && cancelledButtons.includes('打开会议') && cancelledButtons.includes('重试停止'),
    'cancelled + stopState=failed card only shows 打开会议 and 重试停止')
  await unmount()
  ui.reset()

  const pausingMeeting = makeMeeting({ flow: 2, status: 'active', pauseRequested: true, speechCount: 3, maxSpeeches: 8 })
  await mount(MeetingCard, { meeting: pausingMeeting, agents: cardAgents, run: (action) => action() })
  check(host.textContent.includes('正在暂停'), 'pause request surfaces a pausing state')
  check(!host.querySelector('[title="暂停会议"]'), 'pause button hides while a pause is requested')
  await unmount()
  ui.reset()

  const adoptless = makeMeeting({ flow: 2, status: 'active' })
  api.meetings.adopt = undefined
  const adoptBeforeMissing = meetingCalls.adopt
  await mount(MeetingCard, { meeting: adoptless, agents: cardAgents, run: (action) => action() })
  await click(buttonByText('按现在的结论散会'))
  await click(document.querySelector('.confirm-dialog .btn.primary'))
  await settle()
  check(meetingCalls.adopt === adoptBeforeMissing, 'missing adopt bridge degrades to a friendly message instead of TypeError')
  await unmount()
  ui.reset()
  api.meetings.adopt = async () => { meetingCalls.adopt++; return { ok: true } }

  // ---- WorkspaceView：参会成员选择器（资格、席位、主持、草稿、提交负载） ----
  let createdCount = 0
  const mountWorkspace = () => mount(WorkspaceView, { onCreated: () => { createdCount++ }, workspaceDir: '', onPickWorkspace() {}, onOpenWorkspaces() {} })
  await mountWorkspace()
  await settle()
  await click(buttonByText('团队会议'))
  await settle()
  const optionNames = host.querySelectorAll('.mt-seat select option')
  check(optionNames.length > 0 && [...optionNames].every((option) => !['锻造师', '分诊师', 'Git队员', 'DSH队员'].includes(option.textContent)), 'picker excludes system built-ins and dsh without captain requirement')
  let rows = seatRows()
  check(rows.length === 2, 'meeting form defaults to two seats')
  check(rows[0].querySelector('button[aria-pressed="true"]') != null, 'first default seat is the host')
  check(rows[1].querySelector('button[aria-pressed="false"]') != null, 'second default seat is a member')
  check(host.textContent.includes('最多 6 次发言。主持人只负责归纳，分歧由你决定。'), 'speech cap hint follows seat count (2 seats -> 6)')
  await fill(host.querySelector('textarea.workspace-prompt'), LONG_BRIEF)
  await click([...host.querySelectorAll('.workspace-actions .btn')].find((button) => button.textContent.includes('创建并开始执行')))
  await settle()
  const firstCreate = meetingCalls.create[0]
  check(firstCreate && firstCreate.participants.length === 2, 'two-seat meeting submits two participants')
  check(firstCreate?.participants[0]?.role === 'host' && firstCreate?.participants[1]?.role === 'member', 'first seat submits as host, second as member')
  check(firstCreate?.brief === LONG_BRIEF, 'full multi-line brief reaches meetings.create')
  check(firstCreate?.topic === LONG_FIRST_LINE.slice(0, 72) && !firstCreate.topic.includes('\n'), 'topic is the single-line title truncated to 72 chars')
  check(createdCount === 1, 'workspace meeting creation completes and routes to the new task')
  await unmount()
  ui.reset()

  // 加到 5 人：发言上限提示与添加按钮禁用
  await mountWorkspace()
  await settle()
  await click(buttonByText('团队会议'))
  await settle()
  const addBtn = host.querySelector('.mt-add')
  await click(addBtn)
  await click(addBtn)
  await click(addBtn)
  await settle()
  rows = seatRows()
  check(rows.length === 5, 'add members up to five seats')
  check(host.textContent.includes('最多 12 次发言'), 'speech cap hint follows seat count (5 seats -> 12)')
  check(addBtn.disabled, 'add button disables at five seats')

  // 换主持 + 移除主持人时首位接任
  const hostButtonOf = (row) => [...row.querySelectorAll('button')].find((button) => button.getAttribute('aria-pressed') !== null)
  await click(hostButtonOf(seatRows()[1]))
  check(seatRows()[1].querySelector('button[aria-pressed="true"]') != null, 'host switch moves aria-pressed to the clicked seat')
  check(seatRows()[0].querySelector('button[aria-pressed="false"]') != null, 'previous host yields the host mark')
  await click([...seatRows()[1].querySelectorAll('button')].find((button) => button.getAttribute('aria-label')?.startsWith('移除')))
  check(seatRows().length === 4, 'removing a seat drops to four rows')
  check(seatRows()[0].querySelector('button[aria-pressed="true"]') != null, 'removing the host promotes the first remaining seat')
  await unmount()
  ui.reset()

  // 草稿保留：切页重挂载后议题、成员、关注点、主持人选择都在
  await mountWorkspace()
  await settle()
  await click(buttonByText('团队会议'))
  await settle()
  check(seatRows().length === 4, 'remounted form keeps the previous seat count')
  await choose(seatRows()[1].querySelector('select'), 'w2')
  await fill(seatRows()[1].querySelector('.mt-focus'), '从用户体验看')
  await fill(host.querySelector('textarea.workspace-prompt'), RETAINED_BRIEF)
  await unmount()
  await mountWorkspace()
  await settle()
  check(host.querySelector('textarea.workspace-prompt').value === RETAINED_BRIEF, 'prompt draft survives remount')
  rows = seatRows()
  check(rows[0].querySelector('select').value === 'w1', 'untouched member selection survives remount')
  check(rows[0].querySelector('button[aria-pressed="true"]') != null, 'host choice survives remount')
  check(rows[1].querySelector('select').value === 'w2' && rows[1].querySelector('.mt-focus').value === '从用户体验看', 'changed member and focus drafts survive remount')

  // 重复成员被拒：错误提示 + 提交被阻止
  await choose(rows[1].querySelector('select'), 'w1')
  await settle()
  check(host.textContent.includes('参会成员不能重复'), 'duplicate member selection shows a validation error')
  check(seatRows().filter((row) => row.querySelector('select[aria-invalid="true"]')).length === 2, 'both duplicate rows are marked aria-invalid')
  const createCallsBefore = meetingCalls.create.length
  const submitBtn = [...host.querySelectorAll('.workspace-actions .btn')].find((button) => button.textContent.includes('创建并开始执行'))
  check(submitBtn.disabled, 'submit stays disabled while members duplicate')
  await click(submitBtn)
  check(meetingCalls.create.length === createCallsBefore, 'duplicate members never reach meetings.create')

  // 修复重复、补回第 5 人并带关注点创建
  await choose(seatRows()[1].querySelector('select'), 'w3')
  await click(host.querySelector('.mt-add'))
  await settle()
  rows = seatRows()
  check(rows.length === 5, 'fifth seat restored for the five-member meeting')
  check(host.querySelector('.mt-add').disabled, 'add button disables again at five seats')
  await fill(rows[0].querySelector('.mt-focus'), '专挑风险')
  await fill(host.querySelector('textarea.workspace-prompt'), LONG_BRIEF)
  await click(submitBtn)
  await settle()
  const fiveCreate = meetingCalls.create.at(-1)
  check(fiveCreate?.participants.length === 5, 'five-seat meeting submits five participants')
  check(new Set(fiveCreate?.participants.map((participant) => participant.agentId)).size === 5, 'five-seat participants are all distinct')
  check(fiveCreate?.participants.filter((participant) => participant.role === 'host').length === 1, 'five-seat meeting keeps exactly one host')
  check(fiveCreate?.participants[0]?.focus === '专挑风险', 'member focus reaches meetings.create')
  await unmount()
  ui.reset()

  // ---- MeetingPanel：compact 选择器、完整 brief、issueId 草稿 Map ----
  meetingRows = []
  let panelToggleCalls = 0
  const mountPanel = () => mount(MeetingPanel, { issueId: 'issue-c', open: true, onToggle: (open) => { if (!open) panelToggleCalls++ }, onMeeting() {} })
  await mountPanel()
  await settle()
  check(host.querySelector('[data-meeting-picker="compact"]'), 'panel picker renders in compact mode')
  await fill(host.querySelector('textarea[aria-label="会议议题"]'), PANEL_BRIEF)
  await choose(seatRows()[1].querySelector('select'), 'w4')
  await click(host.querySelector('.meeting-create-btn'))
  await settle()
  const panelCreate = meetingCalls.create.at(-1)
  check(panelCreate?.brief === PANEL_BRIEF && panelCreate?.topic === PANEL_TOPIC, 'panel submits full brief and single-line topic')
  check(panelCreate?.participants.length === 2, 'panel creates with two participants')
  meetingRows.length = 0
  await unmount()
  ui.reset()

  // 创建成功后草稿已清空 → 重新填写 → 重挂载后仍在
  await mountPanel()
  await settle()
  check(host.querySelector('textarea[aria-label="会议议题"]').value === '', 'panel draft clears after a successful creation')
  await fill(host.querySelector('textarea[aria-label="会议议题"]'), PANEL_BRIEF_2)
  await choose(seatRows()[1].querySelector('select'), 'w4')
  await fill(seatRows()[1].querySelector('.mt-focus'), '从安全角度看')
  await unmount()
  await mountPanel()
  await settle()
  check(host.querySelector('textarea[aria-label="会议议题"]').value === PANEL_BRIEF_2, 'panel brief draft survives remount')
  rows = seatRows()
  check(rows[1].querySelector('select').value === 'w4' && rows[1].querySelector('.mt-focus').value === '从安全角度看', 'panel seat drafts survive remount')
  await click(host.querySelector('.meeting-create-btn'))
  await settle()
  const panelCreate2 = meetingCalls.create.at(-1)
  check(panelCreate2?.brief === PANEL_BRIEF_2, 'retained panel draft creates with the preserved brief')
  check(panelCreate2?.participants[1]?.focus === '从安全角度看' && panelCreate2?.participants[1]?.role === 'member', 'retained focus reaches meetings.create with member role')
  // 浮窗卡片「打开会议」走 onToggle(false) + openTask
  await click(buttonByText('打开会议'))
  check(panelToggleCalls === 1, 'panel card open-meeting closes the float window before routing')
  meetingRows.length = 0
  await unmount()
  ui.reset()
} finally {
  Object.assign(api.goals, original.goals)
  Object.assign(api.meetings, original.meetings)
  Object.assign(api.agents, original.agents)
  await act(async () => { appRoot?.render(null); confirmRoot?.unmount() })
  ui.reset()
  dom.window.close()
}

if (process.exitCode) process.exit(1)
console.log('\nUI GOAL/MEETING SMOKE PASSED')

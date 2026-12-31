#!/usr/bin/env node
/**
 * Batch C component behavior smoke: real GoalPanel/MeetingPanel/MeetingCard/
 * WorkspaceView mounted in React DOM with an isolated bridge fixture.
 *
 * Meeting v3 coverage: 点子会 / 评审会新建表单（两张卡片、2~4 人、系统成员排除、dsh 可参会、
 * 顺序与提示、草稿按入口保留、创建链路）、浮窗卡片的进度展示、旧版会议只能查看或散会。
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
const seats = () => [...host.querySelectorAll('.mc-p[data-seat]')]
const seatIds = () => seats().map((node) => node.dataset.seat)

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
const meetingCalls = { list: 0, cancel: 0, create: [], start: [], issues: [] }
let createFailure = null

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
api.meetings.cancel = async () => { meetingCalls.cancel++; return { ok: true } }
api.meetings.start = async (id) => { meetingCalls.start.push(id); return { ok: true } }
const roomOf = (kind, participants, patch = {}) => ({
  kind, step: 'first', section: { kind: 'first', n: 1 }, lapsLeft: 0, parallel: true, questions: [], sources: [],
  seats: participants.map((item) => ({ agentId: item.agentId, state: 'done' })), docRevision: 1, docTitle: '文档',
  counts: { total: 3, user: 1, agreed: 1, objected: 1, pending: 0 }, ...patch
})
// createRoom 记录进 smoke 自己的 meetingRows（与上面被覆盖的 list 同源），保证创建后 refresh 能读到
api.meetings.createRoom = async (input) => {
  if (createFailure) throw new Error(createFailure)
  meetingCalls.create.push(JSON.parse(JSON.stringify(input)))
  const meeting = {
    id: `meeting-smoke-${meetingCalls.create.length}`, issueId: input.issueId, topic: input.topic, flow: 3,
    participants: input.participants.map((participant) => ({ ...participant, role: 'member' })), status: 'draft',
    room: roomOf(input.kind, input.participants), round: 0, maxRounds: 6, maxInnerTurns: 3, maxDurationMs: 3_600_000, minutes: [],
    noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], createdAt: Date.now(), updatedAt: Date.now()
  }
  meetingRows.push(meeting)
  return meeting
}
const issuesCreate = api.issues.create
api.issues.create = async (input) => { meetingCalls.issues.push(input); return issuesCreate(input) }

// 参会名册：系统内置（锻造师/分诊师/Git）必须被排除；dsh 支持续聊后可以参会；
// 没有任何队长头衔——资格不再要求队长
const roster = [
  { id: 'ag_forge', name: '锻造师', backend: 'zcode', color: '#111111' },
  { id: 'ag_triage', name: '分诊师', backend: 'zcode', color: '#222222' },
  { id: 'ag_git', name: 'Git队员', backend: 'zcode', color: '#333333' },
  { id: 'w1', name: '队员一', backend: 'zcode', color: '#555555' },
  { id: 'w2', name: '队员二', backend: 'zcode', color: '#666666' },
  { id: 'w3', name: '队员三', backend: 'zcode', color: '#777777' },
  { id: 'w4', name: '队员四', backend: 'zcode', color: '#888888' },
  { id: 'w5', name: '队员五', backend: 'zcode', color: '#999999' },
  { id: 'ag_dsh', name: 'DSH队员', backend: 'dsh', color: '#444444' }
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

const LONG_FIRST_LINE = '这行想法特别长需要超过七十二个字才能验证截断'.repeat(4)
const LONG_BRIEF = `${LONG_FIRST_LINE}\n约束：只给朋友玩。`
const RETAINED_BRIEF = '换一个想法验证草稿保留\n切去别的页面再回来，输入与成员配置都还在。'
const PANEL_BRIEF = '聊聊团队会议的浮窗\n想法正文多于一行，topic 只保留首行。'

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
  check(host.querySelector('.mc.is-compact [data-meeting-start]'), 'panel reuses the compact creation form')
  await unmount()
  ui.reset()

  const readMeetingList = api.meetings.list
  let finishMeetingRead
  api.meetings.list = () => new Promise((resolve) => { finishMeetingRead = resolve })
  await mount(MeetingPanel, { issueId: 'issue-c', open: true, onToggle() {}, onMeeting() {} })
  await act(async () => { for (const listener of meetingListeners) listener(makeMeeting()) })
  finishMeetingRead([])
  await settle()
  check(host.querySelector('[data-meeting-card]') && !host.querySelector('.meeting-create'), 'older empty meeting read cannot overwrite a live meeting')
  api.meetings.list = readMeetingList
  await unmount()
  ui.reset()

  // ---- 旧版会议卡片：只能查看或散会 ----
  await mount(MeetingCard, { meeting: makeMeeting({ flow: 2, status: 'waiting_user' }), agents: cardAgents, run: (action) => action() })
  check(host.textContent.includes('旧版会议，只能查看或散会'), 'legacy card says it is view or dissolve only')
  check([...host.querySelectorAll('button')].map((node) => node.textContent.trim()).join('|') === '打开会议|散会' && !host.querySelector('input'),
    'legacy card offers no start, resume, pause, interject or approval entry')
  await click(buttonByText('散会'))
  check(document.querySelector('.confirm-dialog')?.textContent.includes('停止当前会议'), 'dissolving explains the consequence')
  check(meetingCalls.cancel === 0, 'dissolve waits for confirmation')
  await click(document.querySelector('.confirm-dialog .btn.danger'))
  await settle()
  check(meetingCalls.cancel === 1, 'confirmed dissolve calls cancel once')
  await unmount()
  ui.reset()

  await mount(MeetingCard, { meeting: makeMeeting({ flow: 2, status: 'cancelled', stopState: 'failed' }), agents: cardAgents, run: (action) => action() })
  check(!!buttonByText('重试停止'), 'unconfirmed stop keeps a retry on the legacy card')
  await unmount()
  ui.reset()

  // ---- v3 卡片：进度与打开会议 ----
  const roomParticipants = [{ agentId: 'w1', role: 'member' }, { agentId: 'w2', role: 'member' }]
  let openMeetingCalls = 0
  await mount(MeetingCard, {
    meeting: makeMeeting({ flow: 3, participants: roomParticipants, status: 'waiting_user', room: roomOf('idea', roomParticipants, { waiting: 'talk' }) }),
    agents: await api.agents.list(), run: (action) => action(), onOpenMeeting: () => { openMeetingCalls++ }
  })
  check(host.querySelector('.mr-steps [aria-current="step"]')?.textContent.includes('第一轮'), 'card shows the current step')
  check(host.textContent.includes('第一轮说完了') && host.textContent.includes('队员一，说完了') && host.textContent.includes('文档 3 条，2 条有结论，1 条有分歧'),
    'card shows what it is waiting for, seats and document counts')
  check(!/开工|批准|行动项/.test(host.textContent), 'card has no start-work or approval entry')
  await click(buttonByText('打开会议'))
  check(openMeetingCalls === 1, 'open-meeting button routes through the provided callback')
  await unmount()
  ui.reset()

  // ---- WorkspaceView：开个会（资格、人数、顺序、草稿、提交负载） ----
  meetingRows = []
  let createdCount = 0
  const mountWorkspace = async () => {
    await mount(WorkspaceView, { onCreated: () => { createdCount++ }, workspaceDir: '', onPickWorkspace() {}, onOpenWorkspaces() {} })
    await settle()
    const tab = [...host.querySelectorAll('[role="tab"]')].find((node) => node.textContent.includes('团队会议'))
    if (tab) await click(tab)
    await settle()
  }
  await mountWorkspace()
  check(host.querySelectorAll('[role="radio"]').length === 2, 'two meeting kinds are offered')
  check(seats().length === 2, 'meeting form defaults to two members')
  const options = [...host.querySelectorAll('.mc-p.is-add option')].map((node) => node.textContent)
  check(options.length > 1 && options.every((name) => !['锻造师', '分诊师', 'Git队员'].includes(name)) && options.includes('DSH队员'), 'picker excludes system built-ins and offers dsh without captain requirement')
  const add = () => host.querySelector('.mc-p.is-add select')
  await choose(add(), 'w3')
  await choose(add(), 'w4')
  check(seats().length === 4 && !add(), 'at most four members')
  await click(host.querySelector('[data-seat="w4"] [aria-label="把队员四往前挪"]'))
  check(seatIds().join() === 'w1,w2,w4,w3', 'speaking order is adjustable')
  await fill(host.querySelector('[data-seat="w2"] input'), '从用户体验看')
  await fill(host.querySelector('.mc-idea'), RETAINED_BRIEF)
  await unmount()
  await mountWorkspace()
  check(host.querySelector('.mc-idea').value === RETAINED_BRIEF && seatIds().join() === 'w1,w2,w4,w3' && host.querySelector('[data-seat="w2"] input').value === '从用户体验看',
    'idea, order and member hints survive remount')
  await fill(host.querySelector('.mc-idea'), LONG_BRIEF)
  createFailure = '后端暂不可用'
  await click(host.querySelector('[data-meeting-start]'))
  await settle()
  check(host.querySelector('.mc-error')?.textContent.includes('后端暂不可用') && host.querySelector('.mc-idea').value === LONG_BRIEF, 'creation failure explains and keeps the draft')
  createFailure = null
  await click(host.querySelector('[data-meeting-start]'))
  await settle(8)
  const created = meetingCalls.create[0]
  check(meetingCalls.issues.length === 1 && meetingCalls.issues[0].startNow === false, 'issue is created once without auto start, also across a retry')
  check(created?.kind === 'idea' && created.participants.map((item) => item.agentId).join() === 'w1,w2,w4,w3' && created.participants[1].focus === '从用户体验看', 'order and hints reach createRoom')
  check(created?.brief === LONG_BRIEF && created.topic === LONG_FIRST_LINE.slice(0, 72), 'full brief and single-line topic reach createRoom')
  check(meetingCalls.start.join() === 'meeting-smoke-1' && createdCount === 1, 'meeting starts in the background and the form routes to it')
  await unmount()
  ui.reset()

  // ---- MeetingPanel：按 Issue 记草稿，挂在当前 Issue 下 ----
  meetingRows = []
  let panelToggleCalls = 0
  const mountPanel = async () => {
    await mount(MeetingPanel, { issueId: 'issue-c', open: true, onToggle: (open) => { if (!open) panelToggleCalls++ }, onMeeting() {} })
    await settle()
  }
  await mountPanel()
  check(host.querySelector('.mc-idea').value === '', 'panel draft is independent from the new-issue page')
  await fill(host.querySelector('.mc-idea'), PANEL_BRIEF)
  await unmount()
  await mountPanel()
  check(host.querySelector('.mc-idea').value === PANEL_BRIEF, 'panel draft survives remount')
  const issuesBefore = meetingCalls.issues.length
  await click(host.querySelector('[data-meeting-start]'))
  await settle(8)
  check(meetingCalls.issues.length === issuesBefore && meetingCalls.create.at(-1)?.issueId === 'issue-c', 'panel creates under the current issue')
  check(panelToggleCalls === 1, 'panel closes before routing to the meeting page')
  meetingRows.length = 0
  await unmount()
  ui.reset()

  // 回归（#3）：issueId 切换时立即清空旧会议与 workdir、不把旧会议上报给新 Issue；同 Issue 读取失败保留上次数据
  const origIssuesGet = api.issues.get
  const origTasksGet = api.tasks.get
  const origOnDeleted = api.meetings.onDeleted
  const deletedListeners = new Set()
  const reportedByIssue = []
  let currentIssueProp = 'issue-a'
  const recordMeeting = (meeting) => reportedByIssue.push({ issueId: currentIssueProp, meetingId: meeting?.id ?? null })
  const meetingA = makeMeeting({ id: 'meeting-a', issueId: 'issue-a', status: 'active' })
  const workdirA = 'C:/repo/issue-a'
  meetingRows = [meetingA]
  api.issues.get = async (id) => (id === 'issue-a' ? { id: 'issue-a', identifier: 'ISS-A', title: 'A', description: '', status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'smoke', createdAt: now, updatedAt: now, taskId: 'task-a' } : null)
  api.tasks.get = async (id) => (id === 'task-a' ? { ...task, id: 'task-a', issueId: 'issue-a', workdir: workdirA } : null)
  api.meetings.onDeleted = (listener) => { deletedListeners.add(listener); return () => deletedListeners.delete(listener) }
  await mount(MeetingPanel, { issueId: 'issue-a', open: true, onToggle() {}, onMeeting: recordMeeting })
  await settle()
  check(!!host.querySelector('[data-meeting-card="meeting-a"]') && reportedByIssue.at(-1)?.meetingId === 'meeting-a', 'panel loads and reports issue-a meeting')

  // 切到 issue-b 且读取挂起：不得保留或上报 issue-a 的会议
  let rejectIssueBRead
  api.meetings.list = () => new Promise((_resolve, reject) => { rejectIssueBRead = reject })
  reportedByIssue.length = 0
  currentIssueProp = 'issue-b'
  await mount(MeetingPanel, { issueId: 'issue-b', open: true, onToggle() {}, onMeeting: recordMeeting })
  check(!!host.querySelector('[data-meeting-state="loading"]') && !host.querySelector('[data-meeting-card="meeting-a"]'), 'switching issueId immediately clears previous meeting during loading')
  check(reportedByIssue.every((entry) => entry.meetingId === null), 'switching issueId never reports previous issue meeting while loading')

  // issue-b 读取失败：不得显示 issue-a 的旧卡片或旧数据提示，也不上报旧会议
  rejectIssueBRead(new Error('issue-b read failed'))
  await settle()
  check(!!host.querySelector('[data-meeting-state="error"]') && !host.querySelector('[data-meeting-state="stale"]') && !host.querySelector('[data-meeting-card="meeting-a"]'), 'switching issueId shows fresh error without leaking previous issue meeting')
  check(reportedByIssue.every((entry) => entry.meetingId === null), 'switching issueId never reports previous issue meeting on read error')

  // issue-b 恢复为空且 issues.get 仍未返回时：workdir 也必须立即清空，不能残留 issue-a 的 workdirA
  let resolveIssueBGet
  api.issues.get = (id) => (id === 'issue-a'
    ? origIssuesGet(id)
    : new Promise((resolve) => { resolveIssueBGet = resolve }))
  api.meetings.list = async () => []
  await click(host.querySelector('[data-meeting-state="error"] button, [data-meeting-state="stale"] button'))
  await settle()
  check(!!host.querySelector('[data-meeting-state="empty"]'), 'issue-b retries to empty state')
  await click(host.querySelector('[data-kind="review"]'))
  await click(host.querySelector('[data-add-source="changes"]'))
  check(host.textContent.includes('审代码改动需要先选一个工作区') && !host.querySelector('[data-add-confirm="uncommitted"]'),
    'switching issueId clears previous workdir instead of leaking workdirA')
  resolveIssueBGet?.(null)
  await settle()
  await click(host.querySelector('[data-kind="idea"]'))
  await fill(host.querySelector('.mc-idea'), 'issue-b 自己的想法')
  const createCountBeforeB = meetingCalls.create.length
  await click(host.querySelector('[data-meeting-start]'))
  await settle(6)
  check(meetingCalls.create.length === createCountBeforeB + 1 && meetingCalls.create.at(-1)?.issueId === 'issue-b',
    'issue-b creates meeting under issue-b without leaking issue-a')

  // 同一 Issue（issue-a）读取失败时仍保留上次成功数据
  meetingRows = [meetingA]
  api.meetings.list = readMeetingList
  currentIssueProp = 'issue-a'
  await mount(MeetingPanel, { issueId: 'issue-a', open: true, onToggle() {}, onMeeting: recordMeeting })
  await settle()
  api.meetings.list = async () => { throw new Error('same-issue temporary error') }
  await act(async () => { for (const listener of deletedListeners) listener('non-existent-id') })
  await settle()
  check(!!host.querySelector('[data-meeting-state="stale"]') && !!host.querySelector('[data-meeting-card="meeting-a"]'), 'same issueId read failure keeps last known good meeting')
  api.meetings.onDeleted = origOnDeleted
  api.meetings.list = readMeetingList
  api.issues.get = origIssuesGet
  api.tasks.get = origTasksGet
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

#!/usr/bin/env node
/**
 * 会议详情页真实 React DOM 冒烟：真实 MeetingDetail / MeetingMemberPane / SideDock
 * 挂在 jsdom + 独立 meetings 夹具桥（只伪造 readTurns/getTurn/memberExecutions 与
 * meetings 控制结果，不解析兼容评论标题）上，覆盖：
 *  - 初次全量分页（增量不带旧序号下界）、实名时间线、完整 Markdown 正文与缺正文明确缺失；
 *  - 固定所选成员不随他人发言切走；显式跟随只跟正式发言，手动选择退出跟随；
 *  - 旧发言按 getTurn 的 Task/Run/Turn 确切定位，缺关联不回退成员最新 Run；
 *  - 关闭侧栏后事件不能重开；重开/跨挂载恢复本会议选择，不串其他会议；
 *  - memberExecutions 乱序与卸载防护；
 *  - 真实停止/删除/插话控制错误、start/resume 长等待不禁用停止、迟到响应不清新草稿；
 *  - v2 并行发言计时、pauseRequested、pendingExits 退出展示、三种分歧裁定与理由、
 *    提前散会 adopt 确认与错误保护、waiting_user 插话与回应不露 turnId、resumeGuard 与预算追加、
 *    行动项仅 concluded 后可审批、旧会议兼容、协议 JSON 清洗与侧栏原文查看。
 *
 * Run directly with: node scripts/smoke-ui-meeting-detail.mjs
 * 已由集成侧注册到 package.json 的 smoke:ui。
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div><div id="confirm"></div><div id="toasts"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.localStorage = window.localStorage
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
window.Element.prototype.getClientRects = function () { return [{ width: 120, height: 20 }] }
window.Element.prototype.scrollIntoView = function () {}

const outfile = path.join(root, 'out/smoke-ui-meeting-detail.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-draft-bridge'",
      "import { useEffect, useState } from 'react'",
      "import { MeetingDetail } from './src/renderer/src/components/meeting/MeetingDetail'",
      "import { bridge } from './src/renderer/src/api'",
      "function MeetingDetailHost({ meetingId, tasks, onDeleted }) {",
      "  const [meeting, setMeeting] = useState(() => JSON.parse(JSON.stringify(bridge.meetings.listSync ? bridge.meetings.listSync() : null)))",
      "  useEffect(() => {",
      "    let alive = true",
      "    void bridge.meetings.get(meetingId).then((next) => { if (alive && next) setMeeting(next) })",
      "    const off = bridge.meetings.onUpdated((next) => { if (alive && next.id === meetingId) setMeeting(JSON.parse(JSON.stringify(next))) })",
      "    return () => { alive = false; off() }",
      "  }, [meetingId])",
      "  if (!meeting) return null",
      "  return <MeetingDetail meeting={meeting} tasks={tasks} onDeleted={onDeleted} />",
      "}",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { ConfirmHost } from './src/renderer/src/ui/Confirm'",
      "export { ToastHost } from './src/renderer/src/ui/Toasts'",
      "export { MeetingDetailHost }",
      "export { getDraftBridge } from './scripts/fixtures/ui-draft-bridge'",
      "export { meetingRootId } from './src/renderer/src/components/meeting/meetingViewState'",
      "export { readMeetingSelection, writeMeetingSelection } from './src/renderer/src/components/meeting/meetingSelection'"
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

const { act, createElement, createRoot, ui, ConfirmHost, ToastHost, MeetingDetailHost, getDraftBridge, meetingRootId, readMeetingSelection, writeMeetingSelection } = await import(pathToFileURL(outfile).href)
const api = window.agentdeck
const fixtureBridge = getDraftBridge()
const host = document.getElementById('app')
let appRoot
let confirmRoot
let toastRoot

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 6) => act(async () => { for (let i = 0; i < rounds; i++) await sleep() })
const mount = async (meetingId, tasks, onDeleted = () => {}) => act(async () => {
  appRoot ??= createRoot(host)
  appRoot.render(createElement(MeetingDetailHost, { meetingId, tasks, onDeleted }))
  await sleep()
})
const unmount = async () => act(async () => { appRoot?.render(null); await sleep() })
const click = (node) => act(async () => {
  assert.ok(node, 'click target exists')
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await sleep()
})
const fill = (node, value) => act(async () => {
  assert.ok(node, 'fill target exists')
  const prototype = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : node.tagName === 'SELECT' ? window.HTMLSelectElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
  node.dispatchEvent(node.tagName === 'SELECT' ? new window.Event('change', { bubbles: true }) : new window.Event('input', { bubbles: true }))
  await sleep()
})
const toggleCheckbox = (node) => act(async () => {
  assert.ok(node, 'checkbox target exists')
  node.click()
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
  await sleep()
})

/* ------------------------------------------------------------ 夹具数据 */

const AGENT_A = 'agent_a'
const AGENT_B = 'agent_b'
const AGENT_C = 'agent_c'
const AGENT_X = 'agent_x'
const V2_C = 'v2_c'
const V2_A = 'v2_a'
const V2_N = 'v2_n'

const SPEAKER = {
  [AGENT_A]: { name: '报告队长', role: 'reporter', platform: 'zcode' },
  [AGENT_B]: { name: '质疑队长', role: 'critic', platform: 'claude' },
  [AGENT_C]: { name: '综合队长', role: 'designer', platform: 'codex' },
  [AGENT_X]: { name: '孤例队长', role: 'reporter', platform: 'codex' },
  [V2_C]: { name: 'Claude大小姐', role: 'host', platform: 'claude' },
  [V2_A]: { name: 'Astra大人', role: 'member', platform: 'agy' },
  [V2_N]: { name: 'N基米', role: 'member', platform: 'zcode' },
  user: { name: '用户', role: '主席', platform: 'user' }
}
const participantsOf = (ids) => ids.map((agentId) => ({
  agentId,
  role: agentId === AGENT_B ? 'critic' : agentId === AGENT_C ? 'designer' : 'reporter',
  officeTaskId: `office_${agentId}`,
  sessionTaskId: `task_member_${agentId.slice(-1)}`
}))

const meetingStore = new Map()
const turnStore = new Map()
const investigationStore = new Map()
const callLog = { readTurns: [], getTurn: [], memberExecutions: [], interject: [], cancel: [], remove: [], approve: [], rule: [], adopt: [] }
let readTurnsPageLimit = 0
const hangingExecutions = []
const hangingInterjects = []
let executionsScript = []
let interjectScript = []
let cancelScript = []
let deleteScript = []
let startScript = []
let resumeScript = []
let adoptScript = []
let ruleScript = []

const makeTurn = (meetingId, patch) => ({
  id: `sp_${Math.random().toString(36).slice(2, 8)}`,
  meetingId, round: 1, phase: 'report', purpose: 'speech', status: 'done', officeTaskId: '',
  startedAt: Date.now(), ...patch
})
const makeMeeting = (id, patch) => ({
  id, issueId: `iss_${id}`, topic: `会议 ${id}`, participants: participantsOf([AGENT_A, AGENT_B, AGENT_C]),
  status: 'active', round: 1, maxRounds: 6, maxInnerTurns: 3, maxDurationMs: 3_600_000,
  minutes: [], noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [],
  createdAt: Date.now(), updatedAt: Date.now(), turnVersion: 0, ...patch
})
const turnsOf = (id) => turnStore.get(id) ?? []
const latestVersionOf = (id) => turnsOf(id).reduce((max, turn) => Math.max(max, turn.version ?? 0), 0)
const seedMeeting = (meeting, turns) => {
  turnStore.set(meeting.id, turns)
  const stored = { ...meeting, turnVersion: latestVersionOf(meeting.id) }
  meetingStore.set(meeting.id, stored)
  return stored
}
const broadcast = async (id, patch = {}) => {
  const current = meetingStore.get(id)
  const next = { ...current, ...patch, turnVersion: patch.turnVersion ?? latestVersionOf(id), updatedAt: Date.now() }
  meetingStore.set(id, next)
  await act(async () => { for (const listener of meetingListeners) listener(JSON.parse(JSON.stringify(next))) })
  await settle()
}
const memberExecutionsOf = (id, agentId) => ({
  agentId,
  sessionTaskId: `task_member_${agentId.slice(-1)}`,
  turns: turnsOf(id).filter((turn) => turn.agentId === agentId).map(({ body, ...turn }) => turn),
  investigations: investigationStore.get(`${id}:${agentId}`) ?? []
})

/* ------------------------------------------------------ 夹具桥：meetings 与 agents 权威面 */

fixtureBridge.store.agents = [
  { id: AGENT_A, name: '报告队长', backend: 'zcode', color: '#3aa99f' },
  { id: AGENT_B, name: '质疑队长', backend: 'claude', color: '#4a90d9' },
  { id: AGENT_C, name: '综合队长', backend: 'codex', color: '#b8860b' },
  { id: V2_C, name: 'Claude大小姐', backend: 'claude', color: '#748ffc' },
  { id: V2_A, name: 'Astra大人', backend: 'agy', color: '#2dd4bf' },
  { id: V2_N, name: 'N基米', backend: 'zcode', color: '#f59e0b' }
]

const meetingListeners = new Set()
const originalMeetings = { ...api.meetings }
api.meetings = {
  list: async () => [...meetingStore.values()].map((meeting) => JSON.parse(JSON.stringify(meeting))),
  get: async (id) => { const meeting = meetingStore.get(id); return meeting ? JSON.parse(JSON.stringify(meeting)) : null },
  onUpdated: (listener) => { meetingListeners.add(listener); return () => meetingListeners.delete(listener) },
  onDeleted: () => () => {},
  readTurns: async (id, query = {}) => {
    callLog.readTurns.push({ id, query: { ...query } })
    const afterVersion = query.afterVersion
    const pool = turnsOf(id).filter((turn) => afterVersion === undefined || (turn.version ?? 0) > afterVersion)
    const offset = query.cursor ? Number(query.cursor) : 0
    if (query.cursor && !Number.isFinite(offset)) throw new Error('无效游标')
    const limit = readTurnsPageLimit || query.limit || 64
    const turns = pool.slice(offset, offset + limit).map((turn) => JSON.parse(JSON.stringify(turn)))
    const hasMore = offset + limit < pool.length
    return { meetingId: id, turns, latestVersion: latestVersionOf(id), hasMore, ...(hasMore ? { nextCursor: String(offset + limit) } : {}) }
  },
  getTurn: async (id, turnId) => {
    callLog.getTurn.push({ id, turnId })
    const turn = turnsOf(id).find((item) => item.id === turnId)
    return turn ? JSON.parse(JSON.stringify(turn)) : null
  },
  memberExecutions: async (id, agentId) => {
    callLog.memberExecutions.push({ id, agentId })
    if (executionsScript.length) {
      const script = executionsScript.shift()
      if (script === 'hang') return new Promise((resolve) => hangingExecutions.push({ id, agentId, resolve }))
    }
    return JSON.parse(JSON.stringify(memberExecutionsOf(id, agentId)))
  },
  interject: async (id, note) => {
    callLog.interject.push({ id, note })
    if (interjectScript.length) {
      const script = interjectScript.shift()
      if (script === 'hang') return new Promise((resolve) => hangingInterjects.push({ id, resolve }))
      return script
    }
    return { ok: true }
  },
  rule: async (id, disputeId, input) => {
    callLog.rule.push({ id, disputeId, input: JSON.parse(JSON.stringify(input)) })
    if (ruleScript.length) return ruleScript.shift()
    return { ok: true }
  },
  adopt: async (id) => {
    callLog.adopt.push(id)
    if (adoptScript.length) {
      const script = adoptScript.shift()
      if (script === 'hang') return new Promise(() => {})
      return script
    }
    return { ok: true }
  },
  cancel: async (id) => {
    callLog.cancel.push(id)
    if (cancelScript.length) {
      const script = cancelScript.shift()
      if (script === 'hang') return new Promise(() => {})
      return script
    }
    return { ok: true }
  },
  delete: async (id) => {
    callLog.remove.push(id)
    if (deleteScript.length) {
      const script = deleteScript.shift()
      if (script === 'hang') return new Promise(() => {})
      return script
    }
    return { ok: true }
  },
  start: async () => {
    if (startScript.length) {
      const script = startScript.shift()
      if (script === 'hang') return new Promise(() => {})
      return script
    }
    return { ok: true }
  },
  pause: async () => ({ ok: true }),
  resume: async () => {
    if (resumeScript.length) {
      const script = resumeScript.shift()
      if (script === 'hang') return new Promise(() => {})
      return script
    }
    return { ok: true }
  },
  approveAction: async (id, index, verdict) => { callLog.approve.push({ id, index, verdict }); return { ok: true } },
  retryMirrors: async () => ({ ok: true }),
  create: originalMeetings.create
}

/* 成员会话任务进任务目录 */
const seededTaskIds = ['task_member_a', 'task_member_b', 'task_member_c', 'task_member_x', 'task_member_n', 'task_inv']
for (const taskId of seededTaskIds) {
  fixtureBridge.store.tasks = fixtureBridge.store.tasks.filter((task) => task.id !== taskId)
  fixtureBridge.seedTask({ id: taskId, title: `会议成员会话 ${taskId}`, status: 'running' })
}
const taskList = () => fixtureBridge.store.tasks.filter((task) => seededTaskIds.includes(task.id)).map((task) => ({ ...task }))
api.tasks.events = async (taskId) => taskId === 'task_member_b' ? [
  { taskId, seq: 1, ts: 1001, kind: 'text', text: 'EXACT_OLD_SPEECH_LOG', execution: { runId: 'run_b_2', turnId: 'et_3' } },
  { taskId, seq: 2, ts: 1002, kind: 'text', text: 'WRONG_LATEST_RUN_LOG', execution: { runId: 'run_b_new', turnId: 'et_new' } }
] : taskId === 'task_inv' ? [
  { taskId, seq: 1, ts: 1001, kind: 'text', text: 'EXACT_INVESTIGATION_LOG', execution: { runId: 'run_inv_1', turnId: 'et_inv' } },
  { taskId, seq: 2, ts: 1002, kind: 'text', text: 'WRONG_INVESTIGATION_RUN', execution: { runId: 'run_inv_2', turnId: 'et_inv_2' } }
] : []
const seedCatalog = () => ui.setTasks([
  { id: 'meeting:meeting_a', title: '会议 A' },
  { id: 'meeting:meeting_b', title: '会议 B' },
  ...seededTaskIds.map((id) => ({ id, title: id }))
])

/* ------------------------------------------------------------ 断言器 */

let passed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
  else passed++
}
const section = (title) => console.log(`\n── ${title}`)
const text = () => host.textContent
const turnArticles = () => host.querySelectorAll('[data-turn-id]')
const banner = () => host.querySelector('[data-meeting-banner]')?.getAttribute('data-meeting-banner') ?? ''
const pane = () => host.querySelector('[data-member-pane]')?.getAttribute('data-member-pane') ?? null
const execText = (attr) => host.querySelector(`[data-execution-${attr}]`)?.textContent ?? ''

try {
  confirmRoot = createRoot(document.getElementById('confirm'))
  toastRoot = createRoot(document.getElementById('toasts'))
  await act(async () => {
    confirmRoot.render(createElement(ConfirmHost))
    toastRoot.render(createElement(ToastHost))
  })
  seedCatalog()

  const baseMeeting = makeMeeting('meeting_a', { currentTurn: { agentId: AGENT_C, role: 'designer', phase: 'synthesis', startedAt: Date.now() } })
  investigationStore.set(`meeting_a:${AGENT_C}`, [{ taskId: 'task_inv', runId: 'run_inv_1', status: 'running' }])
  seedMeeting(baseMeeting, [
    makeTurn('meeting_a', { id: 'sp_1', sequence: 1, version: 1, agentId: AGENT_A, status: 'done', startedAt: Date.now(),
      body: '保留普通 Issue 的骨架。\n\n```js\nconst keep = true\n```\n\n' + '超长正式正文'.repeat(1000) + '\n\n完整长文尾段可读', sessionTaskId: 'task_member_a', runId: 'run_a_1', executionTurnId: 'et_1',
      speaker: SPEAKER[AGENT_A], delivery: { publicVersion: 0 } }),
    makeTurn('meeting_a', { id: 'ch_1', sequence: 2, version: 2, agentId: 'user', purpose: 'chair', phase: 'challenge', status: 'done', startedAt: Date.now(),
      body: '默认固定我选择的成员。', speaker: SPEAKER.user }),
    makeTurn('meeting_a', { id: 'sp_2', sequence: 3, version: 3, agentId: AGENT_B, phase: 'challenge', status: 'failed', startedAt: Date.now(),
      error: '示例：平台连接中断，未发布正式发言。', sessionTaskId: 'task_member_b', runId: 'run_b_1', executionTurnId: 'et_2', speaker: SPEAKER[AGENT_B] }),
    makeTurn('meeting_a', { id: 'sp_3', sequence: 4, version: 4, agentId: AGENT_B, phase: 'defense', status: 'done', startedAt: Date.now(),
      body: '质疑答复：点击旧发言要定位这条发言的确切执行。', sessionTaskId: 'task_member_b', runId: 'run_b_2', executionTurnId: 'et_3',
      speaker: SPEAKER[AGENT_B], delivery: { publicVersion: 3, chairTurnIds: ['ch_1'] } }),
    makeTurn('meeting_a', { id: 'sp_4', sequence: 5, version: 5, agentId: AGENT_C, phase: 'synthesis', status: 'speaking', startedAt: Date.now(),
      sessionTaskId: 'task_member_c', runId: 'run_c_1', executionTurnId: 'et_4', speaker: SPEAKER[AGENT_C] }),
    makeTurn('meeting_a', { id: 'sp_5', sequence: 6, version: 6, agentId: AGENT_A, round: 2, status: 'pending', startedAt: Date.now(), speaker: SPEAKER[AGENT_A] }),
    makeTurn('meeting_a', { id: 'sp_6', sequence: 7, version: 7, agentId: AGENT_B, phase: 'challenge', status: 'done', startedAt: Date.now(),
      body: '旧记录只有摘要。', speaker: SPEAKER[AGENT_B] }),
    makeTurn('meeting_a', { id: 'sp_7', sequence: 8, version: 8, agentId: AGENT_B, phase: 'defense', status: 'done', startedAt: Date.now(),
      body: '关联任务已被清理的旧发言。', sessionTaskId: 'task_vanished', runId: 'run_b_9', executionTurnId: 'et_9', speaker: SPEAKER[AGENT_B] })
  ])
  readTurnsPageLimit = 3

  section('初次全量分页与实名时间线')
  await mount('meeting_a', taskList())
  await settle(10)
  check(turnArticles().length === 8, `初次全量分页（每页 3 条）读全 8 条记录（实际 ${turnArticles().length}）`)
  check(host.querySelector('[data-meeting-round]')?.getAttribute('data-meeting-round') === '2', '会议概要暂落后时，轮次仍以权威第二轮发言对账，不停留第一轮')
  check(callLog.readTurns.every(({ query }) => query.afterVersion === undefined && !Object.hasOwn(query, 'afterSequence')),
    '初次分页不带版本或序号下界')
  check(text().includes('报告队长') && text().includes('质疑队长') && text().includes('综合队长'), '实名快照显示发言人姓名')
  check(text().includes('你 · 插话') && text().includes('默认固定我选择的成员。'), '用户插话标为「你 · 插话」并保留原文')
  check(!!host.querySelector('[data-turn-id="sp_1"] .md-code'), '完整正文按 Markdown 渲染（含代码卡片）')
  check(host.querySelector('[data-turn-id="sp_1"]')?.textContent.length > 4000 && text().includes('完整长文尾段可读'), '超过旧截断上限的正式正文和尾段完整渲染')
  check(host.querySelector('[data-turn-id="sp_2"]')?.getAttribute('data-status') === 'failed' && text().includes('示例：平台连接中断'), '失败气泡显示真实失败原因')
  check(host.querySelector('[data-turn-id="sp_4"]')?.getAttribute('data-status') === 'speaking' && text().includes('正在生成正式发言'), '执行中气泡显示在途说明')
  check(host.querySelector('[data-turn-id="sp_5"]')?.getAttribute('data-status') === 'pending' && text().includes('准备公开上下文'), '准备中气泡显示占位说明')
  check(host.querySelector('[data-turn-id="sp_6"] .mtd-body')?.getAttribute('data-body') === 'markdown', '旧记录有正文时按正文渲染')
  check(banner() === '讨论中' && !text().includes('发言水位') && !text().includes('输入上下文'), '活跃会议横幅正确且不显示内部水位/上下文版本号')
  check(!host.querySelector('aside.side-dock'), '默认不抢开侧栏')

  section('固定所选成员：他人开始发言不切走')
  await click(host.querySelector('[data-member="agent_a"]'))
  await settle()
  check(!!host.querySelector('aside.side-dock') && pane() === 'agent_a', '点击成员后侧栏打开并固定该成员')
  check(host.querySelector('[data-member="agent_a"]')?.getAttribute('aria-pressed') === 'true', '成员按钮呈选中态')
  await broadcast('meeting_a', { currentTurn: { agentId: AGENT_B, role: 'critic', phase: 'challenge', startedAt: Date.now() } })
  await act(async () => {
    const turns = turnStore.get('meeting_a')
    const synthesis = turns.find((turn) => turn.id === 'sp_4')
    synthesis.status = 'done'
    synthesis.body = '综合：固定成员侧栏。'
    synthesis.version = 9
    turns.push(makeTurn('meeting_a', { id: 'sp_8', sequence: 9, version: 10, agentId: AGENT_B, phase: 'challenge', status: 'speaking', startedAt: Date.now(), sessionTaskId: 'task_member_b', runId: 'run_b_3', executionTurnId: 'et_5', speaker: SPEAKER[AGENT_B] }))
  })
  await broadcast('meeting_a', { currentTurn: { agentId: AGENT_B, role: 'critic', phase: 'challenge', startedAt: Date.now() } })
  check(pane() === 'agent_a', 'B/C 开始新发言后侧栏仍固定 A')
  const incremental = callLog.readTurns.filter(({ query }) => query.afterVersion !== undefined)
  check(incremental.length >= 1 && incremental.every(({ query }) => !Object.hasOwn(query, 'afterSequence')),
    '增量查询只带版本下界，不附旧序号下界')
  check(turnArticles().length === 9 && text().includes('综合：固定成员侧栏。'), '旧序号发言的更新按稳定 ID 合并进时间线')

  section('跟随只跟正式发言，手动选择退出跟随')
  const followToggle = () => host.querySelector('input[aria-label="跟随当前发言者"]')
  await toggleCheckbox(followToggle())
  await settle()
  check(host.querySelector('[data-mode-label]')?.getAttribute('data-mode-label') === 'follow' && pane() === AGENT_B,
    '开启跟随后对齐当前正式发言者（质疑队长）')
  await click(host.querySelector('[data-member="agent_a"]'))
  await settle()
  check(host.querySelector('[data-mode-label]')?.getAttribute('data-mode-label') === 'fixed' && pane() === 'agent_a',
    '手动选择成员立即退出跟随并固定')
  await broadcast('meeting_a', { currentTurn: { agentId: AGENT_C, role: 'designer', phase: 'synthesis', startedAt: Date.now() } })
  check(pane() === 'agent_a', '退出跟随后新发言不再切走侧栏')

  section('旧发言的确切执行关联（不回退最新 Run）')
  await click(host.querySelector('[data-execution-link="sp_3"]'))
  await settle()
  check(callLog.getTurn.at(-1)?.turnId === 'sp_3' && pane() === AGENT_B, '点击旧发言按该发言定位成员与执行')
  check(execText('task') === 'task_member_b' && execText('run') === 'run_b_2' && execText('turn') === 'et_3', '显示该发言确切的 Task / Run / Turn')
  check(host.querySelector('[data-execution-audit]')?.getAttribute('data-exact') === 'true', '关联完整时标记按确切关联读取')
  check(!host.querySelector('.mtd-execution-metadata')?.open, '默认折叠关联审计，执行正文优先占用阅读空间')
  check(text().includes('EXACT_OLD_SPEECH_LOG') && !text().includes('WRONG_LATEST_RUN_LOG'), '真实 WorkerPane 仅显示旧发言确切 Run/Turn 日志')
  check(!host.querySelector('.worker-pane-stop, .worker-pane-open-text, .permission-prompt'), '成员执行只读隐藏普通任务和权限操作')
  await click(host.querySelector('[data-execution-link="sp_6"]'))
  await settle()
  check(execText('run') === '尚未建立 / 关联缺失' && execText('run') !== 'run_b_3', '旧发言缺 Run 时明确缺失，不回退成员最新 Run')
  check(!!host.querySelector('.mtd-execution-metadata')?.open, '执行关联缺失时自动展开诊断，不因正常折叠策略隐藏失败信息')
  check(host.querySelector('[data-execution-audit]')?.getAttribute('data-exact') === 'false'
    && text().includes('不替换为最新一次'), '关联不完整时审计说明不替换')
  await click(host.querySelector('[data-execution-link="sp_7"]'))
  await settle(8)
  check(execText('task') === 'task_vanished' && text().includes('不回退最新 Run'), '关联任务缺失时按缺失显示（tasks.get 兜底读不到不伪造）')

  section('关闭侧栏：事件不能重开，重开恢复选择')
  await click(host.querySelector('.dock-tab-close'))
  await settle()
  check(!host.querySelector('aside.side-dock'), '用户关闭后侧栏关闭')
  await broadcast('meeting_a', { currentTurn: { agentId: AGENT_C, role: 'designer', phase: 'synthesis', startedAt: Date.now() } })
  check(!host.querySelector('aside.side-dock'), '新发言事件不能重开已关闭的侧栏')
  check(!!host.querySelector('[data-reopen-dock]'), '有关选记录时提供显式重开入口')
  await click(host.querySelector('[data-reopen-dock]'))
  await settle()
  check(!!host.querySelector('aside.side-dock') && pane() === AGENT_B, '重开侧栏恢复本会议所选成员')
  check(host.querySelector('[data-execution-select]')?.value === 'sp_7', '重开恢复选定的旧发言')
  check(readMeetingSelection('meeting_a')?.turnId === 'sp_7', '选择缓存保存选中成员与旧发言')

  section('跨会议/跨挂载不串状态')
  investigationStore.set('meeting_a:agent_c', investigationStore.get('meeting_a:agent_c') ?? [])
  seedMeeting(makeMeeting('meeting_b', { participants: participantsOf([AGENT_X]) }), [
    makeTurn('meeting_b', { id: 'bx_1', sequence: 1, version: 1, agentId: AGENT_X, status: 'done', body: '孤例会议的唯一发言。', speaker: SPEAKER[AGENT_X] })
  ])
  await unmount()
  await mount('meeting_b', taskList())
  await settle()
  check(!host.querySelector('aside.side-dock') && pane() === null, '另一场会议默认不开侧栏，无选择面板')
  check(text().includes('孤例队长') && turnArticles().length === 1, '另一场会议显示自己的时间线')
  await click(host.querySelector('[data-member="agent_x"]'))
  await settle()
  check(pane() === AGENT_X, 'B 会议选择自己的成员')
  await unmount()
  await mount('meeting_a', taskList())
  await settle()
  check(pane() === AGENT_B && host.querySelector('[data-execution-select]')?.value === 'sp_7',
    '跨挂载恢复 A 会议自己的成员与旧发言（不串到 X）')
  check(host.querySelector('[data-member="agent_x"]') === null, 'A 页面不渲染其他会议的成员')

  section('成员执行读取：乱序与卸载防护')
  executionsScript = ['hang']
  await click(host.querySelector('[data-member="agent_a"]'))
  await settle(3)
  await click(host.querySelector('[data-member="agent_c"]'))
  await settle()
  check(pane() === AGENT_C && callLog.memberExecutions.at(-1)?.agentId === AGENT_C, '切换成员立即发起新读取')
  const stale = hangingExecutions.shift()
  await act(async () => { stale.resolve(JSON.parse(JSON.stringify(memberExecutionsOf('meeting_a', AGENT_A)))); await sleep() })
  await settle()
  check(pane() === AGENT_C && execText('task') !== 'task_member_a', '乱序到达的旧成员响应被丢弃')
  executionsScript = ['hang']
  await click(host.querySelector('[data-member="agent_b"]'))
  await act(async () => { await sleep() })
  await unmount()
  const hanging = hangingExecutions.shift()
  await act(async () => { hanging.resolve(JSON.parse(JSON.stringify(memberExecutionsOf('meeting_a', AGENT_B)))); await sleep() })
  check(true, '卸载后的迟到成员响应不致崩溃')
  await mount('meeting_a', taskList())
  await settle()
  check(pane() === AGENT_B && !!host.querySelector('[data-execution-select]'), '重挂后按恢复的选择正常读取')

  section('内部调查就地只读分栏（不跳普通任务页）')
  const tabsBefore = [...ui.getState().tabs]
  const viewBefore = ui.getState().view
  investigationStore.set('meeting_a:agent_c', [{ taskId: 'task_inv', runId: 'run_inv_1', status: 'running' }])
  await click(host.querySelector('[data-member="agent_c"]'))
  await settle()
  await click(host.querySelector('[data-investigation="task_inv"]'))
  await settle()
  check(ui.dock.state(meetingRootId('meeting_a')).items.length === 2, '调查作为第二个分页开在会议 root 桶下')
  check(!!host.querySelector('[data-investigation-pane="task_inv"]') && host.querySelector('[data-investigation-pane="task_inv"]')?.getAttribute('data-investigation-state') === 'directory',
    '调查分栏只读展示目录中的调查任务')
  check(!!host.querySelector('.worker-pane') && text().includes('EXACT_INVESTIGATION_LOG') && !text().includes('WRONG_INVESTIGATION_RUN'), '调查就地复用 WorkerPane 且只显示权威所选 Run')
  check([...ui.getState().tabs].length === tabsBefore.length && ui.getState().view === viewBefore,
    '调查与成员执行不触发普通任务页导航')
  const investigationTask = fixtureBridge.store.tasks.find((task) => task.id === 'task_inv')
  Object.assign(investigationTask, { runId: 'run_inv_1', status: 'cancelled', startedAt: 1001, endedAt: 1005, error: '权威调查取消原因' })
  await mount('meeting_a', taskList())
  await settle()
  check(!!host.querySelector('.worker-pane .status-cancelled') && host.querySelector('.worker-pane')?.textContent.includes('权威调查取消原因'), '调查所选 Run 与任务完全匹配时沿用权威取消状态和错误')
  Object.assign(investigationTask, { runId: 'run_inv_new', status: 'running', error: 'LATEST_RUN_ERROR_SECRET' })
  await mount('meeting_a', taskList())
  await settle()
  check(host.querySelector('.worker-pane')?.textContent.includes('状态未记录') && !text().includes('LATEST_RUN_ERROR_SECRET'), '调查旧 Run 不兜底新 Run 状态或错误')

  section('真实停止状态：stopState 优先于普通终态')
  writeMeetingSelection('meeting_c', null)
  seedMeeting(makeMeeting('meeting_c', { status: 'cancelled', stopState: 'stopping' }), [])
  await unmount()
  await mount('meeting_c', taskList())
  await settle()
  check(banner() === '正在停止' && text().includes('退出确认'), '停止中即使记录已取消也不显示停止成功')
  check(host.querySelector('[data-control="stop"]') === null, '停止中不重复提供停止按钮')
  {
    const del = host.querySelector('[data-control="delete"]')
    check(!del || del.disabled, '未取得退出确认时删除不可用')
  }
  await unmount()
  writeMeetingSelection('meeting_c', null)
  seedMeeting(makeMeeting('meeting_c', { status: 'cancelled', stopState: 'failed', blockedReason: '仍有执行未取得退出证明' }), [])
  await mount('meeting_c', taskList())
  await settle()
  check(banner() === '停止受阻' && host.querySelector('[data-control="stop"]')?.textContent.includes('重试停止'), '停止受阻显示受阻原因并允许重试停止')
  {
    const del = host.querySelector('[data-control="delete"]')
    check(!del || del.disabled, '停止受阻时不可删除')
  }
  await unmount()
  writeMeetingSelection('meeting_c', null)
  seedMeeting(makeMeeting('meeting_c', { deleting: true }), [])
  await mount('meeting_c', taskList())
  await settle()
  {
    const del = host.querySelector('[data-control="delete"]')
    check(banner() === '正在删除' && (!del || del.disabled), '删除进行中显示删除横幅且禁用或隐藏删除按钮')
  }

  section('停止失败如实报错，确认前不调用')
  writeMeetingSelection('meeting_d', null)
  const deletedIds = []
  seedMeeting(makeMeeting('meeting_d', { currentTurn: { agentId: AGENT_A, role: 'reporter', phase: 'report', startedAt: Date.now() } }), [
    makeTurn('meeting_d', { id: 'dx_1', sequence: 1, version: 1, agentId: AGENT_A, status: 'done', body: 'D 会议发言。', speaker: SPEAKER[AGENT_A] })
  ])
  await mount('meeting_d', taskList(), (id) => deletedIds.push(id))
  await settle()
  await click(host.querySelector('[data-control="stop"]'))
  const stopDialog = () => document.querySelector('.confirm-dialog')
  check(!!stopDialog() && stopDialog().textContent.includes('停止整场会议') && stopDialog().textContent.includes('独立咨询办公室'), '停止确认说明整场范围且不含咨询办公室')
  check(callLog.cancel.length === 0, '确认前不调用停止')
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][0])
  await settle()
  check(callLog.cancel.length === 0, '取消确认不调用停止')
  cancelScript = [{ ok: false, error: '仍有执行未取得退出证明' }]
  await click(host.querySelector('[data-control="stop"]'))
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][1])
  await settle()
  check(callLog.cancel.length === 1 && [...document.querySelectorAll('.toast-error')].some((node) => node.textContent.includes('退出证明')),
    '停止失败如实报错（不显示停止成功）')
  check(banner() === '讨论中', '停止失败后横幅仍是讨论中')

  section('start/resume 长等待不禁用停止/散会')
  resumeScript = ['hang']
  writeMeetingSelection('meeting_d', null)
  seedMeeting(makeMeeting('meeting_d', { status: 'waiting_user' }), turnsOf('meeting_d'))
  await unmount()
  await mount('meeting_d', taskList())
  await settle()
  await click(host.querySelector('[data-control="resume"]'))
  await settle(3)
  check(host.querySelector('[data-control="resume"]')?.disabled === true, '继续点击后自身禁用（IPC 等整场结束）')
  check(host.querySelector('[data-control="stop"]')?.disabled === false, 'resume 等待期间停止仍可用')
  check(host.querySelector('[data-control="adopt"]')?.disabled === false, 'resume 等待期间按现在的结论散会仍可用')
  await broadcast('meeting_d', { status: 'active' })
  check(host.querySelector('[data-control="resume"]') === null && host.querySelector('[data-control="pause"]') !== null,
    '转入 active 后释放继续占用（不等 IPC 返回）')
  check(host.querySelector('[data-control="stop"]')?.disabled === false, 'active 后停止仍可用')
  startScript = ['hang']
  writeMeetingSelection('meeting_e', null)
  seedMeeting(makeMeeting('meeting_e', { status: 'draft' }), [])
  await unmount()
  await mount('meeting_e', taskList())
  await settle()
  await click(host.querySelector('[data-control="start"]'))
  await settle(3)
  check(host.querySelector('[data-control="start"]')?.disabled === true && host.querySelector('[data-control="delete"]')?.disabled === false,
    '启动等待期间开始禁用而删除不受影响')

  section('删除成功清缓存，失败不假删')
  writeMeetingSelection('meeting_d', null)
  seedMeeting(makeMeeting('meeting_d', { status: 'concluded', executionEpoch: 1 }), turnsOf('meeting_d'))
  await unmount()
  await mount('meeting_d', taskList(), (id) => deletedIds.push(id))
  await settle()
  await click(host.querySelector('[data-member="agent_a"]'))
  await settle()
  await click(host.querySelector('[data-control="delete"]'))
  check(!!stopDialog() && stopDialog().textContent.includes('已批准的独立行动项'), '删除确认说明保留范围')
  deleteScript = [{ ok: false, error: '删除受阻：仍有执行未退出' }]
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][1])
  await settle()
  check([...document.querySelectorAll('.toast-error')].some((node) => node.textContent.includes('删除受阻')) && deletedIds.length === 0, '删除失败报错且不回调 onDeleted')
  deleteScript = [{ ok: true }]
  await click(host.querySelector('[data-control="delete"]'))
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][1])
  await settle()
  check(deletedIds.length === 1 && deletedIds[0] === 'meeting_d', '删除成功后回调宿主 onDeleted')
  check(ui.dock.state(meetingRootId('meeting_d')).items.length === 0 && readMeetingSelection('meeting_d') === null,
    '删除成功后清空本会议侧栏缓存与选择')

  section('插话：迟到响应不清空期间编辑，草稿跨会议隔离')
  writeMeetingSelection('meeting_f', null)
  seedMeeting(makeMeeting('meeting_f'), [
    makeTurn('meeting_f', { id: 'fx_1', sequence: 1, version: 1, agentId: AGENT_A, status: 'done', body: 'F 会议发言。', speaker: SPEAKER[AGENT_A] })
  ])
  await unmount()
  await mount('meeting_f', taskList())
  await settle()
  const note = () => host.querySelector('textarea')
  interjectScript = ['hang']
  await fill(note(), '第一条意见')
  await click(host.querySelector('[data-interject-send]'))
  await settle(3)
  check(host.querySelector('[data-interject-state]')?.getAttribute('data-interject-state') === 'pending', '插话发送中显示在途状态')
  await fill(note(), '发送期间改写的第二条')
  hangingInterjects[0].resolve({ ok: true })
  await settle()
  check(note().value === '发送期间改写的第二条', '迟到的成功响应不清空期间编辑的新插话')
  interjectScript = [{ ok: false, error: '会议已进入停止流程' }]
  await click(host.querySelector('[data-interject-send]'))
  await settle()
  check(host.querySelector('[data-interject-state]')?.getAttribute('data-interject-state') === 'error' && note().value === '发送期间改写的第二条',
    '发送失败显示原因并保留草稿')
  interjectScript = ['hang']
  await click(host.querySelector('[data-interject-send]'))
  await settle(3)
  assert.equal(hangingInterjects.length, 2, '第二条插话在途')
  await unmount()
  writeMeetingSelection('meeting_g', null)
  seedMeeting(makeMeeting('meeting_g', { currentTurn: { agentId: AGENT_A, role: 'reporter', phase: 'report', startedAt: Date.now() } }), [
    makeTurn('meeting_g', { id: 'gx_1', sequence: 1, version: 1, agentId: AGENT_A, status: 'done', body: 'G 会议发言。', speaker: SPEAKER[AGENT_A] })
  ])
  await mount('meeting_g', taskList())
  await settle()
  await fill(note(), '新会议里编辑的草稿')
  hangingInterjects[1].resolve({ ok: true })
  await settle()
  check(note().value === '新会议里编辑的草稿', '上一场会议迟到的插话响应不影响新会议草稿')

  section('旧会议（无 flow 字段）可读，展示旧发言、旧纪要且已定事项与审批可见')
  writeMeetingSelection('meeting_h', null)
  seedMeeting(makeMeeting('meeting_h', {
    status: 'concluded', stopReason: 'converged',
    minutes: [{
      round: 2, summary: '固定成员侧栏，按确切发言关联定位执行。', decisions: ['旧版已定事项一', '旧版已定事项二'], objections: [], openQuestions: [],
      provenance: 'consensus:advisory', version: 'min_2',
      actionItems: [{ title: '回归旧会议夹具', ownerAgentId: AGENT_A, acceptance: ['smoke 通过'], approval: 'pending' }]
    }]
  }), [
    makeTurn('meeting_h', { id: 'old_h_1', sequence: 1, version: 1, agentId: AGENT_A, phase: 'report', status: 'done', body: '旧版正式汇报正文。', speaker: SPEAKER[AGENT_A] })
  ])
  await mount('meeting_h', taskList())
  await settle()
  check(text().includes('固定成员侧栏，按确切发言关联定位执行。') && text().includes('旧版已定事项一') && text().includes('旧版已定事项二'),
    '旧会议有 summary 时仍完整展示旧纪要与已定事项')
  check(host.querySelector('#mtd-log')?.open === false, '有结论的已结束会议默认折叠发言记录')
  await click(host.querySelector('#mtd-log > summary'))
  await settle()
  check(text().includes('旧版正式汇报正文。'), '手动展开旧会议发言记录可查看旧发言')
  await click(host.querySelector('[data-action-reject="0"]'))
  await settle()
  check(callLog.approve.some(({ id, verdict }) => id === 'meeting_h' && verdict === 'rejected'), '拒绝直接以 rejected 提交（不启动任务）')
  await click(host.querySelector('[data-action-approve="0"]'))
  const approveDialog = () => document.querySelector('.confirm-dialog')
  check(!!approveDialog() && approveDialog().textContent.includes('释放已停放的任务并立即开始执行'), '批准前显式确认启动后果')
  check(!callLog.approve.some(({ verdict }) => verdict === 'approved'), '确认前不调用批准')
  await click([...approveDialog().querySelectorAll('.dialog-footer .btn')][1])
  await settle()
  check(callLog.approve.some(({ id, verdict }) => id === 'meeting_h' && verdict === 'approved'), '确认后以 approved 提交')

  section('会议插话键盘：Enter 发送，Shift/IME 不误发')
  seedMeeting(makeMeeting('meeting_keyboard', { status: 'active' }), [])
  await mount('meeting_keyboard', taskList())
  await settle()
  const composer = host.querySelector('textarea')
  await fill(composer, '键盘发送的主席要求')
  const interjectBefore = callLog.interject.length
  await act(async () => {
    composer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
    composer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
    await sleep()
  })
  check(callLog.interject.length === interjectBefore, 'Shift+Enter 与 IME 组合 Enter 不误发插话')
  await act(async () => { composer.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await sleep() })
  check(callLog.interject.at(-1)?.id === 'meeting_keyboard' && callLog.interject.at(-1)?.note === '键盘发送的主席要求', 'Enter 按当前会议范围发送插话')
  check(composer.value === '', '未编辑的新草稿仅在发送成功后清空')

  // ==================== v2 新增真实 DOM 回归断言 ====================

  section('v2 1-3: 三人同时发言计时 + pauseRequested + stopState pendingExits')
  writeMeetingSelection('meeting_v2_live', null)
  const v2Participants = [
    { agentId: V2_C, role: 'host' },
    { agentId: V2_A, role: 'member' },
    { agentId: V2_N, role: 'member', focus: '专挑风险', sessionTaskId: 'task_member_n' }
  ]
  const tNow = Date.now()
  seedMeeting(makeMeeting('meeting_v2_live', {
    flow: 2,
    topic: '会议模式该怎么优化？',
    participants: v2Participants,
    status: 'active',
    stage: 'opening',
    speechCount: 0,
    maxSpeeches: 8,
    currentTurns: [
      { agentId: V2_C, role: 'host', phase: 'opening', startedAt: tNow - 72_000 },
      { agentId: V2_A, role: 'member', phase: 'opening', startedAt: tNow - 72_000 },
      { agentId: V2_N, role: 'member', phase: 'opening', startedAt: tNow - 69_000 }
    ]
  }), [])
  await unmount()
  await mount('meeting_v2_live', taskList())
  await settle()
  check(text().includes('Claude大小姐') && text().includes('Astra大人') && text().includes('N基米') && text().includes('成员，专挑风险'),
    '0 条发言时也通过 agents.list 解析出全部真实姓名与关注点')
  check(host.querySelector('.mtd-now')?.textContent.includes('3 位成员正在各自发言，互相看不到对方的内容'),
    '三人并行 opening 显示正确的一句话状态')
  check(host.querySelector('.mtd-meta-text')?.textContent === '独立发言阶段，已用 0/8 次发言',
    'v2 页头用量显示阶段与发言数，不露轮次或水位')
  const v2MemberTexts = [...host.querySelectorAll('[data-member]')].map((el) => el.textContent)
  check(v2MemberTexts.every((s) => /发言中 \d+:\d{2}/.test(s)), '三人同时发言并在成员卡显示 m:ss 计时')
  check(host.querySelector('#mtd-log')?.open === true, '进行中会议发言记录默认展开')

  await broadcast('meeting_v2_live', {
    pauseRequested: true,
    speechCount: 1,
    usage: { totalTokens: 21_000, costUsd: 0.1, tokensReported: false, costReported: false },
    currentTurns: [
      { agentId: V2_A, role: 'member', phase: 'opening', startedAt: tNow - 123_000 },
      { agentId: V2_N, role: 'member', phase: 'opening', startedAt: tNow - 120_000 }
    ]
  })
  check(banner() === '正在暂停' && host.querySelector('.mtd-now')?.textContent.includes('正在暂停：不会再有新发言，等 2 位说完当前这段'),
    'pauseRequested 立即显示暂停说明并标明等几位说完')
  check(host.querySelector('[data-control="pause"]') === null, 'pauseRequested 时隐藏暂停按钮')
  check(host.querySelector('.mtd-meta-text')?.textContent === '独立发言阶段，已用 1/8 次发言，至少 21k tokens',
    'tokensReported=false 时显示「至少 21k tokens」')
  check(host.querySelector('#mtd-chair-note')?.disabled === false && host.querySelector('.mtd-hint')?.textContent.includes('可以继续写'),
    '暂停中仍允许插话')

  await broadcast('meeting_v2_live', {
    status: 'cancelled',
    stopState: 'stopping',
    pauseRequested: undefined,
    pendingExits: [V2_N],
    currentTurns: undefined
  })
  check(host.querySelector('.mtd-now')?.textContent.includes('正在停止：还有 1 位没有确认退出'), 'stopping 显示未确认退出人数')
  check(host.querySelector(`[data-member="${V2_N}"]`)?.textContent.includes('等待退出')
    && host.querySelector(`[data-member="${V2_A}"]`)?.textContent.includes('已退出'),
    'stopping 按 pendingExits 在成员卡区分等待退出与已退出')
  check(host.querySelector('#mtd-chair-note')?.disabled === true && host.querySelector('.mtd-hint')?.textContent.includes('停止完成前不能插话'),
    '停止中禁用插话框')

  await broadcast('meeting_v2_live', {
    stopState: 'failed',
    pendingExits: [V2_N]
  })
  check(host.querySelector('.mtd-now')?.textContent.includes('N基米没有确认退出，可能仍在运行'), '停止受阻列出未确认退出成员实名')
  check(host.querySelector(`[data-member="${V2_N}"]`)?.textContent.includes('未确认退出')
    && host.querySelector(`[data-member="${V2_C}"]`)?.textContent.includes('已退出'),
    '停止受阻按 pendingExits 在成员卡区分未确认退出与已退出')
  check(host.querySelector('[data-control="stop"]')?.textContent.includes('重试停止'), '停止受阻显示重试停止按钮')

  section('v2 4-8: 三种裁定、提前散会、waiting_user 插话、resumeGuard 与行动项审批时机')
  writeMeetingSelection('meeting_v2_wait', null)
  const disputesFixture = [
    {
      id: 'D1',
      question: '首轮发言要不要并行？',
      positions: [
        { agentId: V2_A, stance: '并行', evidence: '能更快看到三份独立意见' },
        { agentId: V2_N, stance: '串行', evidence: '同账号并发曾触发限流' }
      ],
      responses: [
        { agentId: V2_A, verdict: 'accept', reason: '同意并行加串行重试兜底' },
        { agentId: V2_N, verdict: 'hold', reason: '仍担心极端并发触发限流' }
      ],
      recommendation: '并行，失败的人再串行重试一次',
      consequence: '不决定的话，这一项不会进入行动项',
      status: 'open'
    },
    {
      id: 'D2',
      question: '默认最大发言次数设为多少？',
      positions: [
        { agentId: V2_A, stance: '2N+2 次' },
        { agentId: V2_N, stance: '3N 次' }
      ],
      status: 'open'
    },
    {
      id: 'D3',
      question: '已裁定的历史分歧是否保留立场',
      positions: [
        { agentId: V2_A, stance: '保留全部' },
        { agentId: V2_N, stance: '只留结论' }
      ],
      responses: [
        { agentId: V2_N, verdict: 'hold', reason: '希望界面精简' }
      ],
      status: 'ruled',
      ruling: { choice: 'custom', text: '保留各方立场与少数意见', at: Date.now() }
    }
  ]
  const chairTurnId = 'ch_secret_turn_999'
  const v2WaitMeeting = makeMeeting('meeting_v2_wait', {
    flow: 2,
    topic: '会议模式该怎么优化？',
    participants: v2Participants,
    status: 'waiting_user',
    stage: 'verdict',
    round: 2,
    verdictCompletedRound: 2,
    speechCount: 7,
    maxSpeeches: 8,
    activeMs: 8 * 60_000,
    usage: { totalTokens: 96_000, costUsd: 0.4, tokensReported: false, costReported: false },
    disputes: disputesFixture,
    minutes: [{
      round: 2,
      headline: '重做会议流程：各自独立发言，只讨论分歧，最后由你拍板。',
      outcome: 'unresolved',
      decisions: ['完整议题传给每位成员'],
      objections: [],
      disputes: disputesFixture,
      suggestions: ['散会时发系统通知'],
      openQuestions: ['token 上限设多少合适？'],
      blocking: [{ id: 'B1', agentId: V2_N, text: '并发限流问题', coveredBy: 'dispute', ref: 'D1' }],
      absentees: [{ agentId: V2_N, reason: '模拟缺席跳过' }],
      chairResponses: [{ turnId: chairTurnId, verdict: 'adopted', reason: '页头显示累计用量' }],
      actionItems: [{ title: '重写会议回合流程', ownerAgentId: V2_N, acceptance: ['不超过 8 次发言'], approval: 'pending' }],
      provenance: 'consensus:advisory'
    }]
  })
  seedMeeting(v2WaitMeeting, [
    makeTurn('meeting_v2_wait', { id: chairTurnId, sequence: 1, version: 1, agentId: 'user', purpose: 'chair', phase: 'opening', status: 'done', body: '费用要看得见', speaker: SPEAKER.user })
  ])
  await unmount()
  await mount('meeting_v2_wait', taskList())
  await settle()

  check(host.querySelector('#mtd-log')?.open === false, 'waiting_user 有结论时默认折叠发言记录')
  check(host.querySelector(`[data-member="${V2_N}"]`)?.textContent.includes('未能发言，已跳过'), 'absentees 成员卡显示未能发言已跳过')
  check(!!host.querySelector('[data-rule-recommendation="D1"]') && !host.querySelector('[data-rule-recommendation="D2"]'),
    '有 recommendation 时显示采纳建议，无 recommendation 时隐藏采纳建议')
  check(host.querySelector('[data-dispute-responses="D1"]')?.textContent.includes('接受建议')
    && host.querySelector('[data-dispute-responses="D1"]')?.textContent.includes('坚持原立场')
    && host.querySelector('[data-dispute-responses="D1"]')?.textContent.includes('仍担心极端并发触发限流'),
    '各方 responses 接受/坚持与理由清晰可见')
  check(host.querySelector('[data-dispute-id="D3"]')?.textContent.includes('保留各方立场与少数意见')
    && host.querySelector('[data-dispute-id="D3"] [data-position-agent="v2_n"]')?.textContent.includes('只留结论')
    && host.querySelector('[data-dispute-responses="D3"]')?.textContent.includes('希望界面精简'),
    '已裁定分歧显示裁定内容并保留各方立场与回应理由')

  // 三种裁定调用验证
  check(host.querySelector('[data-rule-position="D1"]')?.disabled === true, '未选择立场时「采纳选中的一方」禁用')
  await click(host.querySelector('[data-dispute-id="D1"] [data-position-agent="v2_n"]'))
  check(host.querySelector('[data-dispute-id="D1"] [data-position-agent="v2_n"]')?.getAttribute('aria-pressed') === 'true'
    && host.querySelector('[data-rule-position="D1"]')?.disabled === false,
    '选中立场后按钮呈按下态并启用「采纳选中的一方」')
  await click(host.querySelector('[data-rule-position="D1"]'))
  await click(host.querySelector('[data-rule-recommendation="D1"]'))
  await click(host.querySelector('[data-rule-custom-toggle="D2"]'))
  await fill(host.querySelector('[data-rule-custom-input="D2"]'), '上限设为 2N+2')
  await click(host.querySelector('[data-rule-custom-submit="D2"]'))
  check(callLog.rule.some((r) => r.disputeId === 'D1' && r.input.choice === 'position' && r.input.agentId === V2_N),
    'position 裁定传入准确 disputeId 与 agentId')
  check(callLog.rule.some((r) => r.disputeId === 'D1' && r.input.choice === 'recommendation'),
    'recommendation 裁定传入准确 choice')
  check(callLog.rule.some((r) => r.disputeId === 'D2' && r.input.choice === 'custom' && r.input.text === '上限设为 2N+2'),
    'custom 裁定传入准确 text')

  // chairResponses 原文展示且不露 turnId
  check(host.querySelector('[data-chair-responses]')?.textContent.includes('费用要看得见')
    && host.querySelector('[data-chair-responses]')?.textContent.includes('已采纳')
    && !text().includes(chairTurnId),
    'chairResponses 展示插话原文与结果且绝不暴露 turnId')

  // waiting_user 可插话 + 行动项按钮隐藏
  check(host.querySelector('#mtd-chair-note')?.disabled === false, 'waiting_user 时允许发送插话')
  await fill(host.querySelector('#mtd-chair-note'), '再补充一条预算要求')
  await click(host.querySelector('[data-interject-send]'))
  await settle()
  check(callLog.interject.at(-1)?.id === 'meeting_v2_wait' && callLog.interject.at(-1)?.note === '再补充一条预算要求',
    'waiting_user 时点击发送成功调用 meetings.interject')
  check(!!host.querySelector('[data-action-item="0"]')
    && host.querySelector('[data-action-approve="0"]') === null
    && host.querySelector('[data-action-reject="0"]') === null,
    'waiting_user 时展示行动项内容但隐藏批准/拒绝按钮')

  // resumeGuard 禁用与解除 + 三种预算追加提示
  check(host.querySelector('[data-control="resume"]')?.disabled === true
    && host.querySelector('[data-resume-hint]')?.textContent.includes('补充要求'),
    'verdictCompletedRound===round 且无未回应插话时禁用继续并说明原因')
  await act(async () => {
    turnStore.get('meeting_v2_wait').push(makeTurn('meeting_v2_wait', {
      id: 'ch_new_unanswered', sequence: 2, version: 2, agentId: 'user', purpose: 'chair', phase: 'verdict', status: 'done', body: '新插话', speaker: SPEAKER.user
    }))
  })
  await broadcast('meeting_v2_wait', {})
  check(host.querySelector('[data-control="resume"]')?.disabled === false, '有未回应插话后继续按钮启用')

  await broadcast('meeting_v2_wait', {
    verdictCompletedRound: undefined,
    stopReason: 'budget',
    speechCount: 8,
    maxSpeeches: 8,
    activeMs: 3_600_000,
    maxDurationMs: 3_600_000,
    maxTokens: 100_000,
    tokenBudgetStep: 50_000,
    usage: { totalTokens: 100_000, costUsd: 1, tokensReported: true, costReported: true }
  })
  const budgetHint = host.querySelector('[data-resume-hint]')?.textContent ?? ''
  check(budgetHint.includes('追加 5 次发言') && budgetHint.includes('追加 20 分钟') && budgetHint.includes('追加 50k tokens'),
    '发言/时长/token 三种预算触顶时准确提示追加额度')

  // adopt 确认与失败保护
  await click(host.querySelector('[data-control="adopt"]'))
  check(!!stopDialog() && stopDialog().textContent.includes('未决分歧会原样保留') && callLog.adopt.length === 0,
    '按现在的结论散会先弹确认并说明未决分歧原样保留')
  adoptScript = [{ ok: false, error: '停止未确认，禁止结案' }]
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][1])
  await settle()
  check(callLog.adopt.length === 1
    && [...document.querySelectorAll('.toast-error')].some((node) => node.textContent.includes('停止未确认'))
    && banner() === '等你决定',
    'adopt 返回 !ok 时 toast 报错且绝不显示已结束')

  // 手动展开发言记录不被重渲染覆盖 + concluded 后显现行动项按钮
  await click(host.querySelector('#mtd-log > summary'))
  await settle()
  check(host.querySelector('#mtd-log')?.open === true, '用户手动展开折叠的发言记录')
  await broadcast('meeting_v2_wait', { status: 'concluded', stopReason: 'user_ruling' })
  check(host.querySelector('#mtd-log')?.open === true, '重渲染与状态更新不覆盖用户手动展开状态')
  check(!!host.querySelector('[data-action-approve="0"]') && !!host.querySelector('[data-action-reject="0"]'),
    'concluded 后显示行动项批准与拒绝按钮')

  section('v2 9-10: 协议 JSON 清洗 + minutes 不贴 JSON + 执行分栏可查原文')
  writeMeetingSelection('meeting_v2_proto', null)
  const rawOpeningBody = '这是我的独立分析。\n\n```js\nconst keepNormalBlock = true\n```\n\n```json\n{"position":"隐藏协议JSON","blocking":["阻塞项A"],"suggestions":["小建议B"]}\n```'
  seedMeeting(makeMeeting('meeting_v2_proto', {
    flow: 2,
    participants: v2Participants,
    status: 'active',
    stage: 'triage'
  }), [
    makeTurn('meeting_v2_proto', {
      id: 'v2_open_1', sequence: 1, version: 1, agentId: V2_A, phase: 'opening', status: 'done',
      startedAt: tNow - 130_000, endedAt: tNow,
      sessionTaskId: 'task_member_a', runId: 'run_v2_1', executionTurnId: 'et_v2_1',
      body: rawOpeningBody,
      speaker: SPEAKER[V2_A]
    }),
    makeTurn('meeting_v2_proto', {
      id: 'v2_empty_1', sequence: 2, version: 2, agentId: V2_N, phase: 'opening', status: 'done',
      startedAt: tNow - 45_000, endedAt: tNow,
      sessionTaskId: 'task_member_n', runId: 'run_v2_2', executionTurnId: 'et_v2_2',
      body: '```json\n{"position":"仅协议体回落立场","blocking":["缺压测"],"suggestions":[]}\n```',
      speaker: SPEAKER[V2_N]
    }),
    makeTurn('meeting_v2_proto', {
      id: 'v2_min_1', sequence: 3, version: 3, agentId: 'meeting', purpose: 'minutes', phase: 'verdict', status: 'done',
      summary: '会议纪要',
      body: JSON.stringify({
        round: 1,
        headline: '总结：隐藏原始纪要 JSON',
        decisions: ['决策1'],
        disputes: [],
        actionItems: [],
        openQuestions: [],
        objections: [],
        provenance: 'consensus:advisory'
      }, null, 2),
      speaker: { name: '会议纪要', role: 'host', platform: 'host' }
    })
  ])
  await unmount()
  await mount('meeting_v2_proto', taskList())
  await settle()
  check(text().includes('这是我的独立分析') && text().includes('const keepNormalBlock = true') && !text().includes('"blocking":["阻塞项A"]'),
    '时间线隐藏结尾协议 JSON 并保留普通 js 代码块')
  check(text().includes('仅协议体回落立场') && text().includes('缺压测'),
    '剥除协议后正文为空时展示可读立场与阻塞问题')
  check(text().includes('总结：隐藏原始纪要 JSON') && !text().includes('"provenance"') && !text().includes('"round": 1'),
    'minutes 记录只显示可读摘要，绝不把原始 JSON 贴进时间线')
  check(host.querySelector('[data-turn-id="v2_open_1"]')?.textContent.includes('2 分 10 秒'),
    '发言记录展示单条发言耗时（2 分 10 秒）')
  await click(host.querySelector('[data-execution-link="v2_open_1"]'))
  await settle()
  const rawDetails = host.querySelector('[data-raw-body]')
  check(!!rawDetails && rawDetails.open === false && rawDetails.textContent.includes('阻塞项A') && rawDetails.textContent.includes('隐藏协议JSON'),
    '执行分栏提供默认折叠的发言原文区块，可随时查阅含协议 JSON 原文')

  section('v2 11: 结论标签不误报、停止受阻多出路、无 pendingExits 退出与阻塞确认态')
  // 1) rebuttal 仅确认项无分歧：状态行、结论标签「讨论中，尚未定稿」绝非「已达成共识」、阻塞去向「等提出者确认」
  writeMeetingSelection('meeting_v2_confirm_only', null)
  seedMeeting(makeMeeting('meeting_v2_confirm_only', {
    flow: 2,
    participants: v2Participants,
    status: 'active',
    stage: 'rebuttal',
    speechCount: 4,
    maxSpeeches: 8,
    currentTurns: [{ agentId: V2_A, role: 'member', phase: 'rebuttal', startedAt: tNow - 15_000 }],
    minutes: [{
      round: 1,
      headline: '归纳完成，正在请提出者确认阻塞意见是否已解决',
      outcome: 'unresolved',
      decisions: ['先补齐单测'],
      objections: [],
      disputes: [],
      blocking: [
        { id: 'B1', agentId: V2_A, text: '单测覆盖不足', coveredBy: 'consensus', ref: '先补齐单测' },
        { id: 'B2', agentId: V2_C, text: '主持人关注性能', coveredBy: 'consensus', ref: '先补齐单测', confirmation: 'self' }
      ],
      actionItems: [],
      openQuestions: [],
      provenance: 'consensus:advisory'
    }]
  }), [])
  await unmount()
  await mount('meeting_v2_confirm_only', taskList())
  await settle()
  check(banner() === '等待确认' && host.querySelector('.mtd-now')?.textContent === '正在请提出者确认意见是否已解决',
    'rebuttal 仅确认项无分歧时状态行写明正在请提出者确认意见是否已解决')
  check(!host.querySelector('.mtd-meta-text')?.textContent.includes('分歧回应'),
    'rebuttal 仅确认项时页头阶段不误写成「分歧回应」')
  check(host.querySelector('[data-result-tag]')?.textContent === '讨论中，尚未定稿'
    && host.querySelector('[data-result-tag]')?.classList.contains('is-running'),
    '进行中且带 unresolved 纪要时结论标签显示「讨论中，尚未定稿」(is-running)，绝不误报已达成共识')
  check(host.querySelector('[data-blocking-id="B1"]')?.textContent.includes('等提出者确认')
    && host.querySelector('[data-blocking-id="B2"]')?.textContent.includes('主持人本人提出，已处理'),
    '进行中阻塞去向区分「等提出者确认」与「主持人本人提出，已处理」')

  // 2) stopping 无 pendingExits：绝不能显示「已退出」，必须显示「正在确认退出」(is-live)
  await broadcast('meeting_v2_confirm_only', {
    stopState: 'stopping',
    pendingExits: undefined,
    currentTurns: undefined
  })
  for (const p of v2Participants) {
    const memberEl = host.querySelector(`[data-member="${p.agentId}"]`)
    check(memberEl?.textContent.includes('正在确认退出') && !memberEl?.textContent.includes('已退出') && !!memberEl?.querySelector('small.is-live'),
      `stopping 无 pendingExits 时成员 ${p.agentId} 显示「正在确认退出」(is-live) 且绝不显示「已退出」`)
  }
  await broadcast('meeting_v2_confirm_only', {
    stopState: 'failed',
    pendingExits: []
  })
  for (const p of v2Participants) {
    const memberEl = host.querySelector(`[data-member="${p.agentId}"]`)
    check(memberEl?.textContent.includes('未确认退出') && !memberEl?.textContent.includes('已退出') && !!memberEl?.querySelector('small.is-bad'),
      `stopState=failed 且 pendingExits 为空时成员 ${p.agentId} 显示「未确认退出」(is-bad)`)
  }

  // 3) waiting_user + stopState==='failed' + stopIntent==='adopt' 与无 stopIntent 分支
  writeMeetingSelection('meeting_v2_stop_failed', null)
  seedMeeting(makeMeeting('meeting_v2_stop_failed', {
    flow: 2,
    participants: v2Participants,
    status: 'waiting_user',
    stage: 'verdict',
    round: 1,
    verdictCompletedRound: 1,
    stopState: 'failed',
    stopIntent: 'adopt',
    pendingExits: [V2_N],
    minutes: [{
      round: 1,
      headline: '阻塞待确认',
      outcome: 'unresolved',
      decisions: ['D1'],
      objections: [],
      disputes: [],
      blocking: [
        { id: 'B1', agentId: V2_A, text: '阻塞A', coveredBy: 'consensus', ref: 'D1', confirmation: 'accepted' },
        { id: 'B2', agentId: V2_N, text: '阻塞N', coveredBy: 'dispute', ref: 'D2', confirmation: 'held' }
      ],
      actionItems: [],
      openQuestions: [],
      provenance: 'consensus:advisory'
    }]
  }), [])
  await unmount()
  await mount('meeting_v2_stop_failed', taskList())
  await settle()
  check(host.querySelector('[data-result-tag]')?.textContent === '等待确认' && host.querySelector('[data-result-tag]')?.classList.contains('is-wait'),
    'waiting_user 无未决分歧时结论标签显示「等待确认」')
  check(host.querySelector('[data-blocking-id="B1"]')?.textContent.includes('提出者已确认解决')
    && host.querySelector('[data-blocking-id="B2"]')?.textContent.includes('提出者不认可，已转为分歧 D2'),
    '阻塞意见按 accepted 与 held 准确展示去向')
  check(!!host.querySelector('[data-control="resume"]') && host.querySelector('[data-control="resume"]')?.disabled === true && !!host.querySelector('[data-resume-hint]'),
    'waiting_user + stopState=failed 时显示「继续」按钮并遵守 resumeGuard 禁用与提示')
  check(host.querySelector('[data-control="adopt"]')?.textContent.trim() === '重试散会'
    && host.querySelector('[data-control="adopt"]')?.classList.contains('primary'),
    'stopIntent=adopt 时散会按钮写成「重试散会」并为主按钮')
  check(host.querySelector('[data-control="stop"]')?.textContent.trim() === '停止',
    'waiting_user + stopState=failed 时停止按钮保持「停止」（不是重试停止）')

  // 点击停止确认框说明会标为已取消且行动项不能再批准
  await click(host.querySelector('[data-control="stop"]'))
  check(!!stopDialog()
    && stopDialog().textContent.includes('会议会标为已取消，行动项将不能再批准')
    && stopDialog().textContent.includes('停止整场会议')
    && stopDialog().textContent.includes('独立咨询办公室')
    && stopDialog().textContent.includes('已产生的发言和纪要保留'),
    '停止确认框写明会标为已取消、行动项不能再批准并保留既有说明')
  await click([...stopDialog().querySelectorAll('.dialog-footer .btn')][0])
  await settle()

  // 无 stopIntent 时散会按钮维持「按现在的结论散会」非主按钮，有新插话时「继续」启用
  await act(async () => {
    turnStore.get('meeting_v2_stop_failed').push(makeTurn('meeting_v2_stop_failed', {
      id: 'ch_stop_failed_1', sequence: 1, version: 1, agentId: 'user', purpose: 'chair', phase: 'verdict', status: 'done', body: '继续补充', speaker: SPEAKER.user
    }))
  })
  await broadcast('meeting_v2_stop_failed', { stopIntent: undefined })
  check(host.querySelector('[data-control="resume"]')?.disabled === false,
    'waiting_user + stopState=failed 有未回应插话时继续按钮可用')
  check(host.querySelector('[data-control="adopt"]')?.textContent.trim() === '按现在的结论散会'
    && !host.querySelector('[data-control="adopt"]')?.classList.contains('primary'),
    'waiting_user + stopState=failed 无 stopIntent 时显示「按现在的结论散会」')

  // cancelled + stopState==='failed' 只显示「重试停止」，结论标签显示「会议未完成」
  await broadcast('meeting_v2_stop_failed', { status: 'cancelled', stopIntent: 'cancel' })
  check(host.querySelector('[data-control="stop"]')?.textContent.trim() === '重试停止'
    && !host.querySelector('[data-control="resume"]')
    && !host.querySelector('[data-control="adopt"]')
    && !host.querySelector('[data-control="delete"]')
    && !host.querySelector('[data-control="start"]')
    && !host.querySelector('[data-control="pause"]'),
    'cancelled + stopState=failed 时只显示「重试停止」')
  check(host.querySelector('[data-result-tag]')?.textContent === '会议未完成'
    && host.querySelector('[data-result-tag]')?.classList.contains('is-bad'),
    'cancelled 带纪要时结论标签显示「会议未完成」(is-bad)')

  // concluded + outcome='unresolved' 无分歧 → 「未达成共识」；concluded + outcome='consensus' → 「已达成共识」；无 outcome → 「历史纪要」
  await broadcast('meeting_v2_stop_failed', { status: 'concluded', stopState: undefined, pendingExits: undefined, stopReason: 'insufficient_speeches' })
  check(host.querySelector('[data-result-tag]')?.textContent === '未达成共识' && host.querySelector('[data-result-tag]')?.classList.contains('is-wait'),
    'concluded + outcome=unresolved 且无未决分歧时显示「未达成共识」')
  await broadcast('meeting_v2_stop_failed', {
    stopReason: 'converged',
    minutes: [{
      round: 1, headline: '达成一致', outcome: 'consensus', decisions: ['一致通过'], objections: [], disputes: [],
      blocking: [{ id: 'B9', agentId: V2_A, text: '历史阻塞', coveredBy: 'consensus', ref: '一致通过' }],
      actionItems: [], openQuestions: [], provenance: 'consensus:advisory'
    }]
  })
  check(host.querySelector('[data-result-tag]')?.textContent === '已达成共识', 'concluded + outcome=consensus 显示「已达成共识」')
  check(host.querySelector('[data-blocking-id="B9"]')?.textContent.includes('已并入共识'), 'concluded 后无 confirmation 的共识阻塞项显示「已并入共识」')
  await broadcast('meeting_v2_stop_failed', {
    minutes: [{ round: 1, summary: '旧纪要', decisions: ['旧决定'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
  })
  check(host.querySelector('[data-result-tag]')?.textContent === '历史纪要', '旧会议无 outcome 时显示「历史纪要」')

  section('v2 12: needsChair 分歧卡显示「需要你决定」，无 responses 布局正常，triage 直达等待态禁继续')
  writeMeetingSelection('meeting_v2_needs_chair', null)
  const needsChairDispute = {
    id: 'D1',
    question: '存储层定下文件锁还是 SQLite？',
    positions: [
      { agentId: V2_A, stance: '文件锁', evidence: '零外部依赖、无实验性风险' },
      { agentId: V2_N, stance: 'SQLite', evidence: '查询和事务能力更强' }
    ],
    recommendation: '优先选文件锁，稳定且不依赖实验性 API',
    consequence: '不定下来无法开始存储层改造',
    needsChair: true,
    status: 'open'
  }
  seedMeeting(makeMeeting('meeting_v2_needs_chair', {
    flow: 2,
    topic: '存储方案拍板',
    participants: v2Participants,
    status: 'waiting_user',
    stage: 'triage',
    round: 1,
    triageCompletedRound: 1,
    stopReason: 'needs_decision',
    speechCount: 4,
    maxSpeeches: 8,
    disputes: [needsChairDispute],
    minutes: [{
      round: 1,
      headline: '存储层在文件锁与 SQLite 之间需由你拍板',
      outcome: 'unresolved',
      decisions: ['保留现有落盘目录结构'],
      objections: [],
      disputes: [needsChairDispute],
      actionItems: [],
      openQuestions: [],
      provenance: 'consensus:advisory'
    }]
  }), [])
  await unmount()
  await mount('meeting_v2_needs_chair', taskList())
  await settle()
  const needsChairTag = host.querySelector('[data-dispute-needs-chair="D1"]')
  check(!!needsChairTag && needsChairTag.textContent?.trim() === '需要你决定' && needsChairTag.classList.contains('mtd-tag') && needsChairTag.classList.contains('is-wait'),
    'needsChair 分歧卡显示「需要你决定」标签并沿用原型 .mtd-tag.is-wait 样式')
  check(host.querySelector('[data-dispute-responses="D1"]') === null,
    '无各方回应时不渲染空 responses 列表')
  check(!!host.querySelector('[data-rule-recommendation="D1"]')
    && !!host.querySelector('[data-rule-position="D1"]')
    && !!host.querySelector('[data-rule-custom-toggle="D1"]'),
    'needsChair 分歧卡三种裁定按钮完整可用')
  check(host.querySelector('[data-control="resume"]')?.disabled === true,
    'triage 直达等待态且无新插话时禁用继续按钮')
} finally {
  for (const id of ['meeting_a', 'meeting_b', 'meeting_c', 'meeting_d', 'meeting_e', 'meeting_f', 'meeting_g', 'meeting_h', 'meeting_keyboard', 'meeting_v2_live', 'meeting_v2_wait', 'meeting_v2_proto', 'meeting_v2_confirm_only', 'meeting_v2_stop_failed', 'meeting_v2_needs_chair']) {
    writeMeetingSelection(id, null)
  }
  Object.assign(api.meetings, originalMeetings)
  await act(async () => {
    appRoot?.render(null)
    confirmRoot?.unmount()
    toastRoot?.unmount()
  })
  ui.reset()
  dom.window.close()
}

if (process.exitCode) process.exit(1)
console.log(`\nUI MEETING DETAIL SMOKE PASSED: ${passed} checks`)

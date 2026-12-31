// Issue 聊天两项回归：待审查提醒（纯逻辑 + jsdom 组件交互）+ 输入框工作区只读条。
// Run with node scripts/smoke-issue-review-reminder.mjs
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div><button id="outside">outside</button>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const { document } = window
window.IS_REACT_ACT_ENVIRONMENT = true
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createElement, act } from 'react'
    import { createRoot } from 'react-dom/client'
    import { TaskComposer } from './src/renderer/src/components/task/TaskComposer'
    import * as reminder from './src/renderer/src/components/task/IssueReviewReminder'
    window.harness = { createElement, act, createRoot, TaskComposer, ...reminder }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife'
})
window.eval(outputFiles[0].text)
const { createElement, act, createRoot, TaskComposer, IssueReviewReminder, resolveReviewDueState, readReviewInterval, writeReviewInterval, reviewIntervalMs, buildReviewRoundKey, buildReviewDismissKey, readReviewDismissals, writeReviewDismissals, isOrdinaryReviewTask, DEFAULT_REVIEW_INTERVAL } = window.harness

const HOUR = 3_600_000
const NOW = { t: 1_000_000 }
window.Date.now = () => NOW.t
const setNow = (t) => { NOW.t = t }

const baseTask = {
  id: 'task-1', title: 't', prompt: 'p', workdir: '', backend: 'codex', status: 'done',
  createdAt: 1000, startedAt: 2000, endedAt: 10_000, runId: 'run-1'
}
const baseIssue = {
  id: 'iss_1', identifier: 'AD-1', title: 'i', description: '', status: 'in_review',
  priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1000, updatedAt: 12_000, taskId: 'task-1'
}

// ---------------------------------------------------------------------------
// 一、纯逻辑
// ---------------------------------------------------------------------------
window.localStorage.clear()
assert.equal(reviewIntervalMs('off'), null)
assert.equal(reviewIntervalMs('15'), 15 * 60_000)
assert.equal(reviewIntervalMs('60'), HOUR)
assert.equal(reviewIntervalMs('1440'), 24 * HOUR)
assert.equal(readReviewInterval(), DEFAULT_REVIEW_INTERVAL)
assert.equal(DEFAULT_REVIEW_INTERVAL, '60')
writeReviewInterval('1440')
assert.equal(readReviewInterval(), '1440')
writeReviewInterval('off')
assert.equal(readReviewInterval(), 'off')
window.localStorage.setItem('agentdeck:issue-review-reminder-interval', 'broken')
assert.equal(readReviewInterval(), DEFAULT_REVIEW_INTERVAL)
writeReviewInterval('broken')
assert.equal(readReviewInterval(), DEFAULT_REVIEW_INTERVAL)

const due = { interval: '60', now: 12_000 + HOUR + 1, completedAt: 10_000, statusAt: 12_000 }
assert.equal(resolveReviewDueState({ ...due, interval: 'off' }), 'hidden')
assert.equal(resolveReviewDueState(due), 'due')
assert.equal(resolveReviewDueState({ ...due, now: 12_000 + 1 }), 'hidden')
// 起算点取 max(完成时间, 状态时间)：状态时间更晚时按状态时间计
assert.equal(resolveReviewDueState({ ...due, now: 12_000 + 1, completedAt: 12_500, statusAt: 12_000 }), 'hidden')
assert.equal(resolveReviewDueState({ interval: '60', now: 12_500 + HOUR + 1, completedAt: 12_500, statusAt: 12_000 }), 'due')
assert.equal(resolveReviewDueState({ ...due, dismissal: { at: due.now, kind: 'dismiss' } }), 'dismissed')
assert.equal(resolveReviewDueState({ ...due, dismissal: { at: due.now - HOUR + 1, kind: 'snooze' } }), 'snoozed')
assert.equal(resolveReviewDueState({ ...due, dismissal: { at: due.now - HOUR - 1, kind: 'snooze' } }), 'due')
assert.equal(resolveReviewDueState({ ...due, completedAt: 0, statusAt: 0 }), 'hidden')
assert.equal(resolveReviewDueState({ ...due, completedAt: Number.NaN, statusAt: 0 }), 'hidden')

assert.equal(buildReviewRoundKey(baseTask), 'run-1|10000')
assert.equal(buildReviewRoundKey({ runId: undefined, endedAt: undefined, startedAt: 2000, createdAt: 1000 }), '|2000')
assert.equal(buildReviewRoundKey({ runId: undefined, endedAt: undefined, startedAt: undefined, createdAt: 1000 }), '|1000')
assert.equal(buildReviewDismissKey('iss_1', 'run-1|10000'), 'iss_1:run-1|10000')

window.localStorage.setItem('agentdeck:issue-review-reminder-dismissed', '{broken')
assert.equal(JSON.stringify(readReviewDismissals()), '{}')
window.localStorage.setItem('agentdeck:issue-review-reminder-dismissed', JSON.stringify({ a: { at: 1, kind: 'snooze' }, b: { at: 2, kind: 'bogus' }, c: 'x' }))
assert.equal(JSON.stringify(readReviewDismissals()), JSON.stringify({ a: { at: 1, kind: 'snooze' } }))
const big = {}
for (let i = 0; i < 305; i++) big[`k${i}`] = { at: i, kind: 'dismiss' }
writeReviewDismissals(big)
assert.equal(Object.keys(readReviewDismissals()).length, 300)
assert.equal(readReviewDismissals().k304.at, 304)
assert.equal(readReviewDismissals().k4, undefined)

assert.equal(isOrdinaryReviewTask(baseTask), true)
assert.equal(isOrdinaryReviewTask({ ...baseTask, goalId: 'g' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, parentTaskId: 'p' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, meetingId: 'm' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, meetingTaskRole: 'member' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, trigger: 'handoff' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, forkedFromTaskId: 'f' }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, suppressIssue: true }), false)
assert.equal(isOrdinaryReviewTask({ ...baseTask, automationId: 'a' }), false)
assert.equal(isOrdinaryReviewTask({ id: 'meeting:x', backend: 'meeting' }), false)

// ---------------------------------------------------------------------------
// 二、提醒浮层组件（jsdom）
// ---------------------------------------------------------------------------
const root = createRoot(document.querySelector('#app'))
let recheckVerdict = 'ok'
let approveOk = true
let recheckCalls = 0
let approveCalls = 0
const reminderProps = () => ({
  issue: { ...baseIssue },
  task: { ...baseTask },
  loading: false,
  interval: '60',
  onRecheck: async () => { recheckCalls += 1; return recheckVerdict },
  onApprove: async () => { approveCalls += 1; return approveOk }
})
const renderReminder = (patch) => act(async () => root.render(createElement(IssueReviewReminder, { ...reminderProps(), ...patch })))
const banner = () => document.querySelector('.issue-review-reminder')
const btn = (text) => banner() && [...banner().querySelectorAll('button')].find((b) => b.textContent.includes(text))
const closeBtn = () => document.querySelector('.issue-review-reminder-close')
const click = (node) => act(async () => node.click())
const revisit = () => act(async () => document.dispatchEvent(new window.Event('visibilitychange')))
const dismissed = () => readReviewDismissals()

try {
  // 加载中 / 非 in_review / 关闭 / 运行中 / 非普通任务 → 一律不弹
  setNow(12_000 + HOUR + 1)
  await renderReminder({ loading: true })
  assert.ok(!banner())
  await renderReminder({ issue: { ...baseIssue, status: 'done' } })
  assert.ok(!banner())
  await renderReminder({ issue: { ...baseIssue, taskId: 'new-root' } })
  assert.ok(!banner())
  await renderReminder({ interval: 'off' })
  assert.ok(!banner())
  await renderReminder({ task: { ...baseTask, status: 'running' } })
  assert.ok(!banner())
  await renderReminder({ task: { ...baseTask, goalId: 'g' } })
  assert.ok(!banner())
  await renderReminder({ task: { ...baseTask, endedAt: undefined } })
  assert.ok(!banner())

  // 未到时限不弹；到时且可见才弹
  setNow(12_000 + 1)
  await renderReminder()
  assert.ok(!banner())
  setNow(12_000 + HOUR + 1)
  await revisit()
  assert.ok(banner())
  assert.match(banner().textContent, /结果符合预期吗/)
  assert.ok(btn('稍后提醒'))
  assert.ok(btn('审核通过'))
  assert.ok(closeBtn())

  // 稍后提醒 → 间隔内不弹，过后再弹
  await click(btn('稍后提醒'))
  assert.ok(!banner())
  assert.equal(dismissed()['iss_1:run-1|10000'].kind, 'snooze')
  setNow(12_000 + HOUR + 1 + HOUR - 1)
  await revisit()
  assert.ok(!banner())
  setNow(12_000 + HOUR + 1 + HOUR + 1)
  await revisit()
  assert.ok(banner())

  // 关闭 → 本轮不再弹（时间再久也不弹）
  await click(closeBtn())
  assert.ok(!banner())
  assert.equal(dismissed()['iss_1:run-1|10000'].kind, 'dismiss')
  setNow(12_000 + 100 * HOUR)
  await revisit()
  assert.ok(!banner())

  // 再执行（新轮次：runId/endedAt 变化）→ 重新武装
  window.localStorage.removeItem('agentdeck:issue-review-reminder-dismissed')
  const round2Task = () => ({ ...baseTask, runId: 'run-2', endedAt: 20_000 })
  const round2Issue = (id) => ({ ...baseIssue, id, updatedAt: 22_000 })
  setNow(22_000 + HOUR + 1)
  await renderReminder({ task: round2Task(), issue: round2Issue('iss_1') })
  assert.ok(banner())
  // 切换任务（换 Issue）：旧浮层立即收起；新 Issue 未到时也不弹、不落任何去重记录
  setNow(22_000 + 1)
  await renderReminder({ task: round2Task(), issue: round2Issue('iss_other') })
  assert.ok(!banner())
  assert.equal(Object.keys(dismissed()).length, 0)
  // 新 Issue 到时 → 弹出（按 Issue 隔离，iss_1 的关闭记录不影响 iss_other）
  setNow(22_000 + HOUR + 1)
  await revisit()
  assert.ok(banner())
  await click(closeBtn())
  assert.equal(dismissed()['iss_other:run-2|20000'].kind, 'dismiss')
  assert.equal(dismissed()['iss_1:run-2|20000'], undefined)

  // 复核期间换单，旧请求返回成功也不得审核原单或新单。
  window.localStorage.clear()
  let finishRecheck
  await renderReminder({ onRecheck: () => new Promise(resolve => { finishRecheck = resolve }) })
  await click(btn('审核通过'))
  await renderReminder({ task: round2Task(), issue: round2Issue('iss_2') })
  await act(async () => finishRecheck('ok'))
  assert.equal(approveCalls, 0)
  assert.ok(banner())

  // 审核通过：确认前重核 ok → 放行一次并记录本轮 dismiss
  window.localStorage.clear()
  setNow(12_000 + HOUR + 1)
  recheckVerdict = 'ok'
  approveOk = true
  recheckCalls = 0
  approveCalls = 0
  await renderReminder()
  assert.ok(banner())
  await click(btn('审核通过'))
  assert.equal(recheckCalls, 1)
  assert.equal(approveCalls, 1)
  assert.ok(!banner())
  assert.equal(dismissed()['iss_1:run-1|10000'].kind, 'dismiss')

  // 重核发现状态已变 → 安全收起，绝不调用审核
  window.localStorage.clear()
  recheckVerdict = 'changed'
  recheckCalls = 0
  approveCalls = 0
  await renderReminder()
  await click(btn('审核通过'))
  assert.equal(recheckCalls, 1)
  assert.equal(approveCalls, 0)
  assert.ok(!banner())

  // 重核读不到（error）→ 留在面板提示可重试；重试成功后可完成
  recheckVerdict = 'error'
  await renderReminder()
  await click(btn('审核通过'))
  assert.equal(recheckCalls, 2)
  assert.equal(approveCalls, 0)
  assert.ok(banner())
  assert.ok(banner().querySelector('.issue-review-reminder-error'))
  recheckVerdict = 'ok'
  await click(btn('审核通过'))
  assert.equal(approveCalls, 1)
  assert.ok(!banner())

  // 审核流转失败（onApprove false）→ 面板保留、可再重试
  window.localStorage.clear()
  recheckVerdict = 'ok'
  approveOk = false
  approveCalls = 0
  await renderReminder()
  await click(btn('审核通过'))
  assert.equal(approveCalls, 1)
  assert.ok(banner())
  assert.ok(banner().querySelector('.issue-review-reminder-error'))

  // ---------------------------------------------------------------------------
  // 三、输入框工作区只读条（jsdom）
  // ---------------------------------------------------------------------------
  const clipWrites = []
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: async (text) => { clipWrites.push(text) } }, configurable: true })
  const composerProps = {
    rootId: 'composer-task', rootWorkdir: 'C:\\dev\\agentdeck', rootStatus: 'done', rootBackend: 'codex', rootSessionId: 'session',
    rootPendingFollowUps: [], rootHasPendingQuestion: false, rootHasHandoff: false,
    agents: [], skills: [],
    onSentFollowUp() {}, onRefreshEvents() {}, onOpenGoalCreate() {}, onOpenMeeting() {}, onOpenFork() {}
  }
  const renderComposer = (patch) => act(async () => root.render(createElement(TaskComposer, { ...composerProps, ...patch })))
  const workdirBar = () => document.querySelector('.composer-workdir-bar')
  const workdirPath = () => document.querySelector('.composer-workdir-path')
  const copyBtn = () => document.querySelector('.composer-workdir-copy')

  await renderComposer()
  assert.ok(workdirBar(), '工作区条存在')
  assert.ok(workdirBar().parentElement === document.querySelector('.followup-hint'), '工作区与发送提示共用一行')
  assert.ok(workdirBar().parentElement.querySelector('kbd')?.textContent.includes('Enter'))
  assert.equal(workdirPath().textContent, 'C:\\dev\\agentdeck')
  assert.equal(workdirPath().getAttribute('title'), 'C:\\dev\\agentdeck')
  assert.equal(copyBtn().disabled, false)
  // 既有按键提示与工具不被挤掉
  assert.ok(document.querySelector('.followup-hint').textContent.includes('换行'))
  assert.ok([...document.querySelectorAll('.chat-composer-tools button')].some((b) => b.textContent.includes('文件')))
  await click(copyBtn())
  assert.deepEqual(clipWrites, ['C:\\dev\\agentdeck'])
  assert.match(copyBtn().textContent, /已复制/)

  await renderComposer({ rootStatus: 'running', rootWorkdir: 'D:/projects/' + 'long/'.repeat(60) })
  assert.ok(workdirBar().parentElement === document.querySelector('.followup-hint'), "workdirBar().parentElement 应为 document.querySelector('.followup-hint')")
  assert.match(workdirBar().parentElement.textContent, /完成后发送/)
  assert.equal(workdirPath().title, 'D:/projects/' + 'long/'.repeat(60))

  await renderComposer({ rootWorkdir: '' })
  assert.equal(workdirPath().textContent, '未分配工作区')
  assert.equal(workdirPath().getAttribute('title'), '此任务未分配工作区，无法引用或复制路径')
  assert.equal(copyBtn().disabled, true)
  await click(copyBtn())
  assert.equal(clipWrites.length, 1)

  console.log('✓ Issue review reminder timing/dedup/recheck gates and composer workdir bar')
} finally {
  await act(async () => root.unmount())
  window.close()
}

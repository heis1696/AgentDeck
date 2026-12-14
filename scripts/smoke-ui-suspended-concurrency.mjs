#!/usr/bin/env node
/**
 * scripts/smoke-ui-suspended-concurrency.mjs — 并发滑杆 1–32 + 全工作台「挂起」状态 UI 冒烟
 *
 * 零外部网络依赖（jsdom + 假桥 scripts/fixtures/ui-visual-bridge），直接挂真实 React 组件：
 *   SettingsView —— 常规分区同时存在「并发任务数」「委派队员并发数」两个滑杆，min=1 / max=32，
 *                   分别改值走 settings.set({ concurrency }) / settings.set({ workerConcurrency })；
 *   BoardView    —— 挂起任务卡带 is-suspended + .badge-suspended（含「挂起」且不渲染 .board-running-label），
 *                   普通运行中任务仍渲染 .board-running-label；
 *   TabBar       —— 挂起页签带 is-suspended / .dot-suspended / .tab-flag.is-suspended 且无 .tab-progress，
 *                   普通运行中页签仍渲染 .tab-progress；
 *   TaskDetail   —— 挂起任务渲染 .wb-status-pill.is-suspended（文案「挂起」）与 .run-rail.is-suspended
 *                   （含委派/脑内会议让出并发槽说明），且不带 .is-live。
 *
 * 运行：node scripts/smoke-ui-suspended-concurrency.mjs
 * （本文件不接入 package.json：package scripts 属共享文件，由领队集成时统一登记。）
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
window.HTMLElement.prototype.scrollIntoView = () => {}
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

const outfile = path.join(root, 'out/smoke-ui-suspended-concurrency.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { SettingsView } from './src/renderer/src/components/SettingsView'",
      "export { BoardView } from './src/renderer/src/components/BoardView'",
      "export { TabBar } from './src/renderer/src/components/TabBar'",
      "export { TaskDetail } from './src/renderer/src/components/TaskDetail'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const { act, createElement, createRoot, SettingsView, BoardView, TabBar, TaskDetail } = await import(pathToFileURL(outfile).href)
const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot = createRoot(host)

const settle = async (rounds = 4) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const mount = async (Component, props = {}) => {
  await act(async () => { reactRoot.render(createElement(Component, props)) })
  await settle()
}
const unmount = async () => {
  await act(async () => { reactRoot.render(null) })
}
const fillRange = async (node, value) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(node, value)
    node.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
}

const NOW = Date.now()
const suspendedState = { reason: 'delegating', since: NOW - 84_000, waitingCount: 2 }
const mkTask = (id, issueId, title, over = {}) => ({
  id,
  issueId,
  title,
  prompt: '执行任务',
  workdir: 'C:/repo',
  backend: 'zcode',
  status: 'running',
  createdAt: NOW,
  startedAt: NOW,
  eventCount: 0,
  ...over
})
const mkIssue = (id, taskId, identifier, title) => ({
  id,
  identifier,
  title,
  description: '',
  status: 'in_progress',
  priority: 'none',
  labels: [],
  position: 1,
  createdBy: 'user',
  createdAt: NOW,
  updatedAt: NOW,
  taskId
})
const suspendedTask = mkTask('task-suspended', 'iss-suspended', '多模块并行改造', { suspended: suspendedState })
const runningTask = mkTask('task-running', 'iss-running', '鉴权中间件改造')

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

try {
  /* ---------------------------------------------- 1. SettingsView 双并发滑杆 */
  console.log('[1] SettingsView：并发任务数 + 委派队员并发数 双滑杆（1–32）')
  const saves = []
  const fixtureSet = api.settings.set
  api.settings.set = async (patch) => { saves.push(patch); return fixtureSet(patch) }
  await mount(SettingsView, { section: 'general', onSection() {} })

  const fieldByLabel = (label) => [...host.querySelectorAll('.settings-page .field')]
    .find((field) => field.querySelector('.field-label')?.textContent?.trim() === label)
  const concurrencyField = fieldByLabel('并发任务数')
  const workerField = fieldByLabel('委派队员并发数')
  assert.ok(concurrencyField, '存在「并发任务数」滑杆字段')
  assert.ok(workerField, '存在「委派队员并发数」滑杆字段')
  const concurrencyRange = concurrencyField.querySelector('input[type=range]')
  const workerRange = workerField.querySelector('input[type=range]')
  assert.ok(concurrencyRange && workerRange, '两个字段都渲染了 range 输入')
  for (const [label, range] of [['并发任务数', concurrencyRange], ['委派队员并发数', workerRange]]) {
    assert.equal(range.getAttribute('min'), '1', `${label}: min=1`)
    assert.equal(range.getAttribute('max'), '32', `${label}: max=32`)
  }
  assert.equal(host.querySelectorAll('.settings-card input[type=range]').length >= 2, true, '常规分区至少有这两个滑杆')

  await fillRange(concurrencyRange, '24')
  await fillRange(workerRange, '16')
  assert.ok(saves.some((patch) => patch.concurrency === 24 && !('workerConcurrency' in patch)), `更改并发任务数提交 { concurrency: 24 }（实际 ${JSON.stringify(saves)}）`)
  assert.ok(saves.some((patch) => patch.workerConcurrency === 16 && !('concurrency' in patch)), `更改委派队员并发数提交 { workerConcurrency: 16 }（实际 ${JSON.stringify(saves)}）`)
  assert.equal(concurrencyRange.value, '24', '并发任务数滑杆保持 24')
  assert.equal(workerRange.value, '16', '委派队员并发数滑杆保持 16')
  await unmount()
  api.settings.set = fixtureSet
  console.log('PASS SettingsView：双滑杆 1–32，各自写回 concurrency / workerConcurrency')

  /* ------------------------------------------------------ 2. BoardView 挂起卡 */
  console.log('[2] BoardView：挂起卡 is-suspended + .badge-suspended，普通运行中保留 .board-running-label')
  const issues = [
    mkIssue('iss-suspended', 'task-suspended', 'AD-1', '多模块并行改造'),
    mkIssue('iss-running', 'task-running', 'AD-2', '鉴权中间件改造')
  ]
  const fixtureIssuesList = api.issues.list
  api.issues.list = async () => issues.map((issue) => ({ ...issue }))
  await mount(BoardView, { tasks: [suspendedTask, runningTask], onOpen() {} })

  const suspendedCard = host.querySelector('article[data-task-id="task-suspended"]')
  assert.ok(suspendedCard, '挂起任务渲染为看板卡片')
  assert.ok(suspendedCard.classList.contains('is-suspended'), '挂起卡带 is-suspended 类')
  const suspendedBadge = suspendedCard.querySelector('.badge-suspended')
  assert.ok(suspendedBadge, '挂起卡渲染 .badge-suspended')
  assert.ok(suspendedBadge.textContent.includes('挂起'), '挂起徽章文案含「挂起」')
  assert.ok(suspendedBadge.getAttribute('title').includes('等待 2 队员回报 · 已让出并发槽'), '挂起徽章 title 带让出并发槽说明')
  assert.equal(suspendedCard.querySelector('.board-running-label'), null, '挂起卡不再渲染运行中标签')

  const runningCard = host.querySelector('article[data-task-id="task-running"]')
  assert.ok(runningCard, '普通运行中任务渲染为看板卡片')
  assert.equal(runningCard.classList.contains('is-suspended'), false, '普通运行中卡不带 is-suspended')
  assert.ok(runningCard.querySelector('.board-running-label'), '普通运行中卡仍渲染 .board-running-label')
  await unmount()
  api.issues.list = fixtureIssuesList
  console.log('PASS BoardView：挂起卡与运行中卡视觉语义分开')

  /* -------------------------------------------------------- 3. TabBar 挂起页签 */
  console.log('[3] TabBar：挂起页签 is-suspended + .dot-suspended + .tab-flag.is-suspended，隐藏 .tab-progress')
  await mount(TabBar, {
    tabs: ['task-suspended', 'task-running'],
    tasks: [suspendedTask, runningTask],
    activeId: 'task-running',
    onSelect() {},
    onClose() {}
  })
  const suspendedTab = host.querySelector('.tab[data-tab-id="task-suspended"]')
  const runningTab = host.querySelector('.tab[data-tab-id="task-running"]')
  assert.ok(suspendedTab && runningTab, '两个页签都渲染')
  assert.ok(suspendedTab.classList.contains('is-suspended'), '挂起页签带 is-suspended')
  assert.equal(suspendedTab.classList.contains('is-busy'), false, '挂起页签不挂 is-busy')
  assert.ok(suspendedTab.querySelector('.dot-suspended'), '挂起页签状态点为 .dot-suspended')
  const suspendedFlag = suspendedTab.querySelector('.tab-flag.is-suspended')
  assert.ok(suspendedFlag && suspendedFlag.textContent.includes('挂起'), '挂起页签显示挂起标识')
  assert.equal(suspendedTab.querySelector('.tab-progress'), null, '挂起页签隐藏滑动进度条')
  assert.ok(suspendedTab.getAttribute('title').includes('挂起'), '页签 title 使用统一状态文案')

  assert.ok(runningTab.classList.contains('is-busy'), '普通运行中页签保持 is-busy')
  assert.ok(runningTab.querySelector('.dot-running'), '普通运行中页签状态点为 .dot-running')
  assert.ok(runningTab.querySelector('.tab-progress'), '普通运行中页签仍渲染 .tab-progress')
  assert.equal(runningTab.querySelector('.tab-flag.is-suspended'), null, '普通运行中页签不显示挂起标识')
  await unmount()
  console.log('PASS TabBar：挂起/运行中页签状态点、标识与进度条区分')

  /* ----------------------------------------------------- 4. TaskDetail 挂起态 */
  console.log('[4] TaskDetail：顶栏挂起胶囊 + 运行檐 is-suspended 静态说明（委派 / 脑内会议）')
  await mount(TaskDetail, { task: suspendedTask, tasks: [suspendedTask], onSelect() {} })
  const pill = host.querySelector('.wb-status-pill.is-suspended')
  assert.ok(pill, 'TaskDetail 顶栏渲染 .wb-status-pill.is-suspended')
  assert.ok(pill.textContent.includes('挂起'), '顶栏状态胶囊文案为「挂起」')
  assert.ok(pill.getAttribute('title').includes('等待 2 队员回报 · 已让出并发槽'), '顶栏胶囊 title 带挂起说明')

  const rail = host.querySelector('.run-rail.wb-run-rail.is-suspended')
  assert.ok(rail, '运行檐渲染 .run-rail.is-suspended')
  assert.equal(rail.classList.contains('is-live'), false, '挂起运行檐不挂 is-live（避免青绿脉冲与滑动条）')
  assert.ok(rail.querySelector('.run-rail-state').textContent.includes('挂起'), '运行檐状态文案为「挂起」')
  assert.ok(rail.textContent.includes('等待 2 队员回报 · 已让出并发槽'), '运行檐说明段展示委派等待与让出并发槽')
  assert.equal(rail.querySelector('.is-activity'), null, '挂起时不再显示活跃工具 currentActivity')
  await unmount()

  const councilTask = mkTask('task-council', 'iss-council', '多专家会诊', {
    suspended: { reason: 'council', since: NOW - 30_000, waitingCount: 1 }
  })
  await mount(TaskDetail, { task: councilTask, tasks: [councilTask], onSelect() {} })
  const councilRail = host.querySelector('.run-rail.wb-run-rail.is-suspended')
  assert.ok(councilRail, '脑内会议挂起任务运行檐带 .is-suspended')
  assert.equal(councilRail.classList.contains('is-live'), false, '脑内会议挂起运行檐不挂 is-live')
  assert.ok(councilRail.textContent.includes('等待脑内会议 · 已让出并发槽'), 'council 原因展示「等待脑内会议 · 已让出并发槽」')
  assert.ok(host.querySelector('.wb-status-pill.is-suspended'), '脑内会议挂起顶栏胶囊仍为挂起态')
  await unmount()
  console.log('PASS TaskDetail：顶栏胶囊与运行檐正确表达挂起（委派/脑内会议）')
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('✅ UI SUSPENDED CONCURRENCY SMOKE PASSED')

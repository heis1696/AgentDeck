#!/usr/bin/env node
// UI 冒烟：Issue 实时运行状态与卡点诊断（RunRail + RuntimeDiagnosticsPopover + useRunRailInfo + BoardView + TabBar + taskRuntimeDiagnostics）。
// 覆盖验收项：
//   1. RunRail 在 backend_settling（回复已出）场景渲染「回复已出」胶囊、阶段名、静默提醒，点击展开诊断浮层，按 Esc / 外点关闭并归还焦点；
//   2. 诊断浮层渲染 4 步流水线、回复已出 Callout、阶段轨迹、内核技术明细、复制诊断摘要按钮（含旧 preload 兜底合成）；
//   3. 后台等待 post-turn + canCompleteNow: true 显示跳过按钮，而 in-turn 与 orphaned 严禁渲染跳过按钮；
//   4. useRunRailInfo 正确按 toolId / 顺序配对已结束工具，工具完成后不再把旧工具名残留为当前活跃动作，且返回活跃子单清单；
//   5. BoardView 卡片实时阶段胶囊与 TabBar 页签悬停/阶段简标同步，键盘导航无退化。
// 运行：node scripts/smoke-runtime-status-ui.mjs（jsdom 为既有 devDependency）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage'
]) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24 }] }
window.Element.prototype.getClientRects = window.HTMLElement.prototype.getClientRects
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

const copiedTexts = []
try {
  Object.defineProperty(window.navigator, 'clipboard', {
    value: { writeText: async (text) => { copiedTexts.push(text) } },
    configurable: true
  })
} catch {}
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

const outfile = path.join(root, 'out/smoke-runtime-status-ui.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { RunRail } from './src/renderer/src/components/TaskDetail/RunRail'",
      "export { useRunRailInfo } from './src/renderer/src/components/TaskDetail/useRunRailInfo'",
      "export { BoardView } from './src/renderer/src/components/BoardView'",
      "export { TabBar } from './src/renderer/src/components/TabBar'",
      "export { useTasks, taskRuntimeDiagnostics } from './src/renderer/src/api'",
      "export { useRuntimeTask } from './src/renderer/src/hooks/useRuntimeStatus'",
      "export { ui } from './src/renderer/src/ui/interaction-center'"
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

const {
  act, createElement, createRoot,
  RunRail, useRunRailInfo, BoardView, TabBar, useTasks, useRuntimeTask, taskRuntimeDiagnostics, ui
} = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot = createRoot(host)
const settle = async (ms = 25) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}
const render = async (el) => {
  await act(async () => {
    reactRoot.render(el)
    await new Promise((resolve) => setTimeout(resolve, 25))
  })
}
const unmount = async () => {
  await act(async () => {
    reactRoot.unmount()
    reactRoot = createRoot(host)
  })
}
const click = async (node) => {
  assert.ok(node, '目标可点击元素存在')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}
const pressEscape = async () => {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await Promise.resolve()
  })
}
const mouseDownOutside = async () => {
  await act(async () => {
    document.body.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }))
    await Promise.resolve()
  })
}
const buttonByText = (text, scope = host) => [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text))

const NOW = Date.now()
const baseTask = (over = {}) => ({
  id: 'task-rt-1',
  issueId: 'iss-rt-1',
  title: '修复 Worktree 合并并发竞态',
  prompt: '排查并修复',
  workdir: 'C:/repo',
  backend: 'agy',
  status: 'running',
  runId: 'run-rt-1',
  sessionId: 'sess-rt-1',
  createdAt: NOW - 134_000,
  startedAt: NOW - 134_000,
  eventCount: 4,
  ...over
})

const settlingStatus = {
  runId: 'run-rt-1',
  phase: 'backend_settling',
  group: 'turn',
  label: '等待后端进程收口',
  detail: 'agy 回复文本已输出，等待 CLI 返回 result 退出',
  since: NOW - 19_000,
  lastActivityAt: NOW - 19_000,
  replyEmittedAt: NOW - 19_000,
  afterReply: true,
  blocker: { kind: 'backend', label: '后端进程 agy（已连接会话 · 活跃启动句柄）' },
  history: [
    { phase: 'starting', group: 'prepare', label: '启动后端会话', detail: 'agy', startedAt: NOW - 130_000, endedAt: NOW - 129_000 },
    { phase: 'tool', group: 'turn', label: '执行工具中', detail: 'run_command · npm run smoke:changed', startedAt: NOW - 129_000, endedAt: NOW - 31_000 },
    { phase: 'streaming', group: 'turn', label: '正在生成回复', detail: '流式输出完成', startedAt: NOW - 31_000, endedAt: NOW - 19_000 },
    { phase: 'backend_settling', group: 'turn', label: '等待后端进程收口', detail: '等待 result 帧与进程退出', startedAt: NOW - 19_000 }
  ]
}

const unhandled = []
const onUnhandled = (err) => unhandled.push(String(err))
process.on('unhandledRejection', onUnhandled)

try {
  /* ---------------------------------------------- 1. useRunRailInfo 工具闭合配对 */
  console.log('[1] useRunRailInfo：按 toolId / 顺序配对已结束工具，不残留旧工具；返回活跃直属子单')
  let latestInfo = null
  function InfoProbe(props) {
    latestInfo = useRunRailInfo(props)
    return null
  }
  const childRunning = baseTask({ id: 'child-run', parentTaskId: 'task-rt-1', status: 'running', title: '在跑子单' })
  const childQueued = baseTask({ id: 'child-q', parentTaskId: 'task-rt-1', status: 'queued', title: '排队子单' })
  const childDone = baseTask({ id: 'child-done', parentTaskId: 'task-rt-1', status: 'done', title: '完成子单' })
  const childConsult = baseTask({ id: 'child-consult', parentTaskId: 'task-rt-1', status: 'running', consult: { consultId: 'c1' }, title: '咨询子单' })
  const allTasks = [baseTask(), childRunning, childQueued, childDone, childConsult]

  // 1a. 单工具 started → result 后不再残留
  await render(createElement(InfoProbe, {
    events: [
      { seq: 1, ts: NOW - 20_000, kind: 'user', text: '开始' },
      { seq: 2, ts: NOW - 15_000, kind: 'tool', text: 'Read', data: { phase: 'started', toolId: 't-1', args: 'src/a.ts' } },
      { seq: 3, ts: NOW - 10_000, kind: 'tool', text: 'Read', data: { phase: 'result', toolId: 't-1', ok: true } }
    ],
    tasks: allTasks,
    rootId: 'task-rt-1',
    councils: [],
    consults: [],
    focusedTask: baseTask()
  }))
  assert.equal(latestInfo.currentActivity, null, 'tool(started) 配对 tool(result) 后不再把旧工具残留为 currentActivity')
  assert.equal(latestInfo.stage?.phase, 'thinking', '无活跃工具与 runtimeStatus 时回退到 thinking，而非残留 tool')
  assert.deepEqual(latestInfo.activeChildren.map((c) => c.id), ['child-run', 'child-q'], '返回 running/queued 直属子单（排除 done 与 consult）')

  // 1b. 并发双工具仅关闭第一个时，保留未关闭的第二个
  await render(createElement(InfoProbe, {
    events: [
      { seq: 1, ts: NOW - 20_000, kind: 'user', text: '开始' },
      { seq: 2, ts: NOW - 15_000, kind: 'tool', text: 'Read', data: { phase: 'started', toolId: 't-1', args: 'src/a.ts' } },
      { seq: 3, ts: NOW - 12_000, kind: 'tool', text: 'run_command', data: { phase: 'started', toolId: 't-2', args: 'npm test' } },
      { seq: 4, ts: NOW - 10_000, kind: 'tool', text: 'Read', data: { phase: 'result', toolId: 't-1', ok: true } }
    ],
    tasks: allTasks,
    rootId: 'task-rt-1',
    councils: [],
    consults: [],
    focusedTask: baseTask()
  }))
  assert.equal(latestInfo.currentActivity?.toolName, 'run_command', '按 toolId 关闭 t-1 后仍精确追踪未闭合的 t-2')
  assert.equal(latestInfo.stage?.phase, 'tool', '存在未闭合工具时阶段回退为 tool')

  // 1c. 无 toolId 时按顺序配对后清空
  await render(createElement(InfoProbe, {
    events: [
      { seq: 1, ts: NOW - 15_000, kind: 'tool', text: 'Edit', data: { phase: 'started', args: 'src/x.ts' } },
      { seq: 2, ts: NOW - 12_000, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true } }
    ],
    tasks: allTasks,
    rootId: 'task-rt-1',
    councils: [],
    consults: [],
    focusedTask: baseTask()
  }))
  assert.equal(latestInfo.currentActivity, null, '无 toolId 时按顺序配对后清空活跃工具')

  // 1d. 存在 runtimeStatus 时以其为权威阶段
  const authTask = baseTask({ runtimeStatus: settlingStatus })
  await render(createElement(InfoProbe, {
    events: [{ seq: 1, ts: NOW - 15_000, kind: 'tool', text: 'Edit', data: { phase: 'started', args: 'src/x.ts' } }],
    tasks: [authTask],
    rootId: authTask.id,
    councils: [],
    consults: [],
    focusedTask: authTask
  }))
  assert.equal(latestInfo.stage?.phase, 'backend_settling', 'runtimeStatus 存在时以其为权威阶段')
  assert.equal(latestInfo.stage?.afterReply, true, '权威阶段继承 afterReply')
  await unmount()

  /* --------------- 2. RunRail + RuntimeDiagnosticsPopover（backend_settling） */
  console.log('[2] RunRail + RuntimeDiagnosticsPopover：回复已出、静默提醒、展开/Esc关闭、4步流水线与复制')
  const diagSnapshot = {
    taskId: 'task-rt-1',
    status: 'running',
    runId: 'run-rt-1',
    backend: 'agy',
    collectedAt: NOW,
    runtimeStatus: settlingStatus,
    flowNode: 'running',
    pipelineOps: ['task-rt-1:node:running'],
    sessionConnected: true,
    launchHandleActive: true,
    hasPendingRetry: false,
    pendingPermissionCount: 0,
    pendingFollowUpCount: 0,
    watchdog: {
      lastActivityAt: NOW - 19_000,
      idleMs: 19_000,
      budgetMs: 600_000,
      pausedReasons: [],
      openTools: [],
      anonymousTools: 0
    },
    monitors: [{
      monitorId: 'mon-turn-1',
      kind: 'turn',
      targetId: 'task-rt-1',
      liveness: 'alive',
      progress: 'quiet',
      elapsedMs: 19_000,
      evidenceKind: 'stdout-idle'
    }],
    activeChildren: []
  }

  let diagFetchCount = 0
  api.tasks.runtimeDiagnostics = async () => {
    diagFetchCount += 1
    return diagSnapshot
  }

  const settlingTask = baseTask({ runtimeStatus: settlingStatus })
  let stopClicks = 0
  await render(createElement(RunRail, {
    focusedTask: settlingTask,
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 2 },
    lastEventAt: NOW - 19_000,
    runningWorkersCount: 0,
    activeChildren: [],
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {},
    agentName: 'H基米',
    onStopTask: () => { stopClicks += 1 }
  }))

  const rail = host.querySelector('.wb-run-rail')
  assert.ok(rail, '渲染 .wb-run-rail')
  assert.ok(rail.classList.contains('is-quiet'), 'backend_settling 超过 10s 触发静默提醒 .is-quiet')
  const trigger = rail.querySelector('.run-rail-trigger')
  assert.ok(trigger, '存在可点击运行檐触发器')
  assert.equal(trigger.querySelector('.run-rail-phase-chip')?.textContent, '等待后端进程收口')
  assert.equal(trigger.querySelector('.run-rail-after-reply-tag')?.textContent, '回复已出')
  const silenceBadge = rail.querySelector('.run-rail-silence.is-quiet')
  assert.ok(silenceBadge && silenceBadge.textContent.includes('静默'), '运行檐右侧渲染静默提醒徽章')

  // 点击触发器展开浮层（先聚焦触发器以便测试 Esc 归还焦点）
  await act(async () => { trigger.focus(); await Promise.resolve() })
  await click(trigger)
  const pop = host.querySelector('[data-runtime-diag-popover]')
  assert.ok(pop, '点击运行檐展开诊断浮层')
  assert.equal(pop.getAttribute('role'), 'dialog')
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  assert.ok(diagFetchCount >= 1, '展开浮层调用 taskRuntimeDiagnostics 拉取内核诊断')

  // 检查 4 步流水线
  const pipeSteps = [...pop.querySelectorAll('.rt-pipeline .rt-pipe-step')]
  assert.equal(pipeSteps.length, 4, '渲染 4 步流水线')
  assert.ok(pipeSteps[0].classList.contains('is-done'), '第 1 步（准备）标为 is-done')
  assert.ok(pipeSteps[1].classList.contains('is-active') && pipeSteps[1].classList.contains('is-quiet'), '第 2 步（执行）标为 is-active.is-quiet')
  assert.equal(pipeSteps[2].classList.contains('is-done') || pipeSteps[2].classList.contains('is-active'), false, '第 3 步未到')

  // 回复已出 Callout + 阶段轨迹 + 内核明细
  const callout = pop.querySelector('.rt-after-reply-callout')
  assert.ok(callout && callout.textContent.includes('模型回复已于') && callout.textContent.includes('等待后端进程收口'), '渲染回复已出 Callout 条')
  const historyItems = [...pop.querySelectorAll('.rt-history-item')]
  assert.equal(historyItems.length, 4, '渲染最近 4 条阶段轨迹')
  assert.ok(historyItems[3].classList.contains('is-current'), '当前阶段标为 .is-current')
  assert.ok(pop.querySelector('.rt-tech-details')?.textContent.includes('task-rt-1:node:running'), '内核诊断明细包含 pipelineOps')

  // 复制诊断摘要
  copiedTexts.length = 0
  const copyBtn = buttonByText('复制诊断摘要', pop)
  assert.ok(copyBtn, '存在复制诊断摘要按钮')
  await click(copyBtn)
  assert.equal(copiedTexts.length, 1, '点击复制写入剪贴板')
  assert.ok(copiedTexts[0].includes('等待后端进程收口') && copiedTexts[0].includes('task-rt-1'), '复制内容为 Markdown 诊断快照')
  assert.ok(ui.getState().toasts.some((t) => t.text === '诊断摘要已复制'), '复制后弹出 success toast')

  // Esc 关闭并把焦点归还触发器
  await pressEscape()
  assert.ok(host.querySelector('[data-runtime-diag-popover]') === null, '按 Esc 关闭诊断浮层')
  assert.ok(document.activeElement === trigger, 'Esc 关闭后焦点归还运行檐触发器')

  // 再次点击打开，外部 mousedown 关闭
  await click(trigger)
  assert.ok(host.querySelector('[data-runtime-diag-popover]'), '再次点击展开浮层')
  await mouseDownOutside()
  assert.ok(host.querySelector('[data-runtime-diag-popover]') === null, '点击外部关闭浮层')
  await unmount()

  /* --------------------------------- 3. 后台等待门禁（post-turn vs in-turn / orphaned） */
  console.log('[3] 后台等待安全操作门禁：post-turn 可跳过；in-turn 与 orphaned 严禁显示跳过按钮')
  let skipClicks = 0
  const postTurnBg = {
    since: NOW - 372_000,
    lastActivityAt: NOW - 372_000,
    phase: 'post-turn',
    canCompleteNow: true,
    tasks: [{ taskId: 'bg-1', label: 'npm run dev', kind: 'bash', startedAt: NOW - 372_000, lastActivityAt: NOW - 372_000 }]
  }
  const postTurnTask = baseTask({
    id: 'task-bg-post',
    backend: 'claude',
    backgroundWait: postTurnBg,
    runtimeStatus: {
      phase: 'background_wait',
      group: 'turn',
      label: '等待后台任务回调',
      detail: '后台命令 npm run dev 已 6m 12s 无新输出',
      since: NOW - 372_000,
      lastActivityAt: NOW - 372_000,
      replyEmittedAt: NOW - 372_000,
      afterReply: true
    }
  })
  await render(createElement(RunRail, {
    focusedTask: postTurnTask,
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 372_000,
    runningWorkersCount: 0,
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {},
    bgWait: postTurnBg,
    onCompleteBgWait: () => { skipClicks += 1 }
  }))
  await click(host.querySelector('.run-rail-trigger'))
  const skipBtn = buttonByText('跳过等待并按当前回复完成', host.querySelector('[data-runtime-diag-popover]'))
  assert.ok(skipBtn, 'post-turn + canCompleteNow: true 显示跳过按钮')
  await click(skipBtn)
  assert.equal(skipClicks, 1, '点击跳过按钮触发 onCompleteBgWait')
  await unmount()

  // 3b. in-turn 严禁渲染跳过按钮（即使误传了 canCompleteNow: true 也要被门禁拦截）
  const inTurnBg = {
    since: NOW - 40_000,
    lastActivityAt: NOW - 10_000,
    phase: 'in-turn',
    canCompleteNow: true,
    tasks: [{ taskId: 'bg-in', label: 'npm test', kind: 'bash', startedAt: NOW - 40_000, lastActivityAt: NOW - 10_000 }]
  }
  const inTurnTask = baseTask({ id: 'task-bg-inturn', backend: 'claude', backgroundWait: inTurnBg })
  await render(createElement(RunRail, {
    focusedTask: inTurnTask,
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 10_000,
    runningWorkersCount: 0,
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {},
    bgWait: inTurnBg,
    onCompleteBgWait: () => { skipClicks += 1 }
  }))
  await click(host.querySelector('.run-rail-trigger'))
  assert.equal(
    buttonByText('跳过等待并按当前回复完成', host.querySelector('[data-runtime-diag-popover]')),
    undefined,
    'in-turn 阶段严禁显示跳过按钮'
  )
  await unmount()

  // 3c. orphaned 严禁渲染跳过按钮
  const orphanBg = {
    since: NOW - 40_000,
    lastActivityAt: NOW - 40_000,
    phase: 'orphaned',
    canCompleteNow: true,
    tasks: [{ taskId: 'bg-or', label: 'orphan', kind: 'bash', startedAt: NOW - 40_000, lastActivityAt: NOW - 40_000 }]
  }
  await render(createElement(RunRail, {
    focusedTask: baseTask({ id: 'task-bg-orphan', backgroundWait: orphanBg }),
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 40_000,
    runningWorkersCount: 0,
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {},
    bgWait: orphanBg,
    onCompleteBgWait: () => { skipClicks += 1 }
  }))
  await click(host.querySelector('.run-rail-trigger'))
  assert.equal(
    buttonByText('跳过等待并按当前回复完成', host.querySelector('[data-runtime-diag-popover]')),
    undefined,
    'orphaned 阶段严禁显示跳过按钮'
  )
  await unmount()

  // 3d. 缺失 phase 严禁按缺省 post-turn 放行跳过按钮（P2-3）
  const missingPhaseBg = {
    since: NOW - 40_000,
    lastActivityAt: NOW - 40_000,
    canCompleteNow: true,
    tasks: [{ taskId: 'bg-missing', label: 'missing-phase', kind: 'bash', startedAt: NOW - 40_000, lastActivityAt: NOW - 40_000 }]
  }
  await render(createElement(RunRail, {
    focusedTask: baseTask({ id: 'task-bg-missing-phase', backgroundWait: missingPhaseBg }),
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 40_000,
    runningWorkersCount: 0,
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {},
    bgWait: missingPhaseBg,
    onCompleteBgWait: () => { skipClicks += 1 }
  }))
  await click(host.querySelector('.run-rail-trigger'))
  assert.equal(
    buttonByText('跳过等待并按当前回复完成', host.querySelector('[data-runtime-diag-popover]')),
    undefined,
    '缺失 phase 时严禁误显跳过按钮'
  )
  await unmount()

  /* -------------------------- 4. 旧 preload 降级 + 阻塞对象跳转按钮 */
  console.log('[4] 旧 preload 兼容降级（返回 null）+ 阻塞子单/会议跳转')
  const savedDiagFn = api.tasks.runtimeDiagnostics
  delete api.tasks.runtimeDiagnostics
  assert.equal(await taskRuntimeDiagnostics('task-legacy'), null, '旧 preload 无通道时 taskRuntimeDiagnostics 返回 null')

  const focusCalls = []
  const workerBlockerTask = baseTask({
    id: 'task-leader',
    suspended: { reason: 'delegating', since: NOW - 84_000, waitingCount: 1 },
    runtimeStatus: {
      phase: 'waiting_workers',
      group: 'collab',
      label: '等待队员回报',
      detail: '1 个子单运行中（H基米）',
      since: NOW - 84_000,
      lastActivityAt: NOW - 6_000,
      afterReply: true,
      blocker: { kind: 'child', label: '1 个队员子单（H基米）', targetId: 'child-run' }
    }
  })
  await render(createElement(RunRail, {
    focusedTask: workerBlockerTask,
    statusLabel: '挂起',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 6_000,
    runningWorkersCount: 1,
    activeChildren: [childRunning],
    runningCouncil: null,
    handleFocusNode: (nodeId) => focusCalls.push(nodeId),
    runningConsult: null,
    pinConsultSplit: () => {}
  }))
  await click(host.querySelector('.run-rail-trigger'))
  const fallbackPop = host.querySelector('[data-runtime-diag-popover]')
  assert.ok(fallbackPop, '旧 preload 返回 null 时浮层零白屏降级渲染')
  copiedTexts.length = 0
  await click(buttonByText('复制诊断摘要', fallbackPop))
  assert.equal(copiedTexts.length, 1, '缺失 diagnostics 时使用合成兜底对象完成复制')
  assert.ok(copiedTexts[0].includes('等待队员回报'), '合成兜底诊断摘要包含当前阶段')
  assert.ok(copiedTexts[0].includes('未采集'), '旧 preload 降级副本显式标明内核状态未采集而非伪造布尔值')

  const jumpBtn = buttonByText('查看阻塞子单', fallbackPop)
  assert.ok(jumpBtn, '阻塞对象指向子单时显示「查看阻塞子单」按钮')
  await click(jumpBtn)
  assert.deepEqual(focusCalls, ['child-run'], '点击跳转按钮调用 handleFocusNode(targetId)')
  assert.ok(host.querySelector('[data-runtime-diag-popover]') === null, '点击跳转后自动关闭浮层')
  api.tasks.runtimeDiagnostics = savedDiagFn
  await unmount()

  // 4b. 真实咨询记录跳转 + 无效 targetId 不产生错误跳转 + 非协作卡点不显示无关子单跳转（P1-5 / P2-6）
  const consultPins = []
  const fakeConsult = {
    id: 'cns_real_1',
    parentTaskId: 'task-consult',
    childTaskId: 'child-cns-1',
    targetAgentName: 'Astra大人',
    status: 'running'
  }
  const consultBlockerTask = baseTask({
    id: 'task-consult',
    runtimeStatus: {
      phase: 'waiting_consult',
      group: 'collab',
      label: '等待专员咨询回复',
      since: NOW - 15_000,
      lastActivityAt: NOW - 3_000,
      afterReply: true,
      blocker: { kind: 'consult', label: '等待专员 Astra大人 回复', targetId: 'cns_real_1' }
    }
  })
  await render(createElement(RunRail, {
    focusedTask: consultBlockerTask,
    statusLabel: '挂起',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 3_000,
    runningWorkersCount: 0,
    activeChildren: [childRunning],
    focusedConsults: [fakeConsult],
    runningCouncil: null,
    handleFocusNode: (nodeId) => focusCalls.push(nodeId),
    runningConsult: fakeConsult,
    pinConsultSplit: (id, parentId, title) => consultPins.push({ id, parentId, title })
  }))
  await click(host.querySelector('.run-rail-trigger'))
  const consultJump = buttonByText('查看阻塞咨询', host.querySelector('[data-runtime-diag-popover]'))
  assert.ok(consultJump, '有效咨询记录显示「查看阻塞咨询」按钮')
  await click(consultJump)
  assert.deepEqual(consultPins, [{ id: 'cns_real_1', parentId: 'task-consult', title: '咨询 · Astra大人' }], '咨询跳转按真实 ConsultRecord.id 打开分屏')
  await unmount()

  // 非协作卡点（permission）即便有在途子单也绝不显示无关「查看阻塞子单」按钮
  const permBlockerTask = baseTask({
    id: 'task-perm',
    runtimeStatus: {
      phase: 'waiting_permission',
      group: 'turn',
      label: '等待权限审批',
      since: NOW - 10_000,
      lastActivityAt: NOW - 10_000,
      blocker: { kind: 'permission', label: '审批 bash' }
    }
  })
  await render(createElement(RunRail, {
    focusedTask: permBlockerTask,
    statusLabel: '执行中',
    currentActivity: null,
    turns: { length: 1 },
    lastEventAt: NOW - 10_000,
    runningWorkersCount: 1,
    activeChildren: [childRunning],
    runningCouncil: null,
    handleFocusNode: () => {},
    runningConsult: null,
    pinConsultSplit: () => {}
  }))
  await click(host.querySelector('.run-rail-trigger'))
  assert.equal(buttonByText('查看阻塞子单', host.querySelector('[data-runtime-diag-popover]')), undefined, '非协作卡点不显示无关子单跳转')
  await unmount()

  /* -------------------------------------- 5. BoardView 卡片阶段胶囊 + TabBar 同步 */
  console.log('[5] BoardView 卡片阶段胶囊 & TabBar 页签实时阶段同步与键盘导航')
  const boardSettlingTask = baseTask({ id: 'board-settling', issueId: 'iss-bs', runtimeStatus: settlingStatus })
  const boardPlainTask = baseTask({ id: 'board-plain', issueId: 'iss-bp', title: '无运行态字段任务' })
  const fixtureIssuesList = api.issues.list
  api.issues.list = async () => [
    { id: 'iss-bs', identifier: 'AD-11', title: boardSettlingTask.title, description: '', status: 'in_progress', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'board-settling' },
    { id: 'iss-bp', identifier: 'AD-12', title: boardPlainTask.title, description: '', status: 'in_progress', priority: 'none', labels: [], position: 2, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: 'board-plain' }
  ]
  await render(createElement(BoardView, { tasks: [boardSettlingTask, boardPlainTask], onOpen: () => {} }))
  await settle(40)
  const cardSettling = host.querySelector('article[data-task-id="board-settling"]')
  const stagePill = cardSettling?.querySelector('.board-stage-pill')
  assert.ok(stagePill, '有 runtimeStatus 的运行中看板卡片渲染 .board-stage-pill')
  assert.ok(stagePill.classList.contains('is-quiet'), '静默偏久阶段胶囊带有 .is-quiet')
  assert.ok(stagePill.textContent.includes('等后端收口'), '卡片胶囊显示短标签「等后端收口」')
  assert.ok((stagePill.getAttribute('title') ?? '').includes('等待后端进程收口：agy 回复文本已输出'), '胶囊 title 含完整阶段名与详情')
  const cardPlain = host.querySelector('article[data-task-id="board-plain"]')
  assert.ok(cardPlain?.querySelector('.board-running-label')?.textContent === '运行中', '无 runtimeStatus 时看板保持「运行中」零退化')
  api.issues.list = fixtureIssuesList
  await unmount()

  const selectedTabs = []
  await render(createElement(TabBar, {
    tabs: ['board-settling', 'board-plain'],
    tasks: [boardSettlingTask, boardPlainTask],
    activeId: 'board-settling',
    onSelect: (id) => selectedTabs.push(id),
    onClose: () => {}
  }))
  const tab1 = host.querySelector('.tab[data-tab-id="board-settling"]')
  const tab2 = host.querySelector('.tab[data-tab-id="board-plain"]')
  assert.ok((tab1.getAttribute('title') ?? '').includes('修复 Worktree 合并并发竞态 — 等待后端进程收口：agy 回复文本已输出'), '页签 title 附带实时阶段与详情')
  assert.equal(tab1.querySelector('.tab-stage-sub')?.textContent, '等后端收口', '有 runtimeStatus 页签渲染紧凑阶段简标')
  assert.ok(tab2.querySelector('.tab-stage-sub') === null, '无 runtimeStatus 页签不额外插入简标')

  // 键盘导航验证
  await act(async () => {
    tab1.focus()
    tab1.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await Promise.resolve()
  })
  assert.deepEqual(selectedTabs, ['board-plain'], 'ArrowRight 键盘导航正常切换到下一页签')
  await unmount()
  console.log('[6] 任务目录与阶段推送')
  let listReads = 0
  let catalogRenders = 0
  let catalog
  const listeners = new Map()
  const listen = (name) => (cb) => {
    if (name === 'runtime') assert.ok(!listeners.has(name))
    const group = listeners.get(name) ?? new Set()
    group.add(cb)
    listeners.set(name, group)
    return () => {
      group.delete(cb)
      if (!group.size) listeners.delete(name)
    }
  }
  api.tasks.onUpdated = listen('full')
  api.tasks.onDeleted = listen('delete')
  api.tasks.onRuntimeStatus = listen('runtime')
  api.issues.onUpdated = listen('issue')
  const send = (name, payload) => listeners.get(name).forEach((cb) => cb(payload))
  const initial = { ...boardSettlingTask, runtimeStatus: { ...settlingStatus, revision: 1 } }
  let resolveList
  api.tasks.list = () => {
    listReads++
    return new Promise((resolve) => { resolveList = resolve })
  }
  const push = (task, revision, overrides = {}) => send('runtime', {
    taskId: task.id, status: task.status,
    runtimeStatus: { ...settlingStatus, revision, label: '阶段' + revision, ...overrides }
  })
  const tab = () => host.querySelector('.tab[data-tab-id]')
  const title = () => tab()?.getAttribute('title')
  const renders = new Map()
  function StatusProbe({ task }) {
    const current = useRuntimeTask(task)
    renders.set(task.id, (renders.get(task.id) ?? 0) + 1)
    return createElement('output', null, current.runtimeStatus?.label)
  }
  let selected = initial.id
  function CatalogProbe({ children }) {
    catalog = useTasks()
    catalogRenders++
    const task = catalog.tasks.find((item) => item.id === selected)
    return createElement('main', null,
      createElement(TabBar, {
        tabs: [selected], tasks: catalog.tasks, activeId: selected,
        onSelect: () => {}, onClose: () => {}
      }),
      task && createElement(StatusProbe, { task }), children)
  }
  await render(createElement(CatalogProbe))
  const hidden = { ...boardPlainTask, runtimeStatus: { ...settlingStatus, revision: 1 } }
  const emit = (fn) => act(async () => { fn() })
  await emit(() => {
    push(initial, 1, { label: '首载阶段' })
    push(initial, 0)
    resolveList([{ ...initial, runtimeStatus: { ...settlingStatus, revision: 0 } }, hidden])
  })
  assert.match(title(), /首载阶段/)
  assert.equal(catalog.tasks[0].runtimeStatus.revision, 0)
  const firstSnapshot = catalog.tasks
  const before = catalogRenders
  const version = catalog.version
  let bytes = 0
  for (let revision = 2; revision <= 101; revision++) {
    const runtimeStatus = { ...settlingStatus, revision, label: '阶段' + revision }
    const payload = { taskId: initial.id, status: initial.status, runtimeStatus }
    bytes += Buffer.byteLength(JSON.stringify(payload))
    await emit(() => send('runtime', payload))
  }
  console.log({ bytes, listReads, renders: catalogRenders - before, commits: catalog.version - version })
  assert.equal(renders.get(initial.id), 101)
  assert.equal(catalogRenders, before)
  assert.equal(catalog.version, version)
  assert.equal(catalog.tasks, firstSnapshot)
  assert.equal(listReads, 1)
  assert.match(title(), /阶段101/)
  const firstRenders = renders.get(initial.id)
  await emit(() => {
    push(initial, 100)
    push(initial, 101, { label: '重复' })
    push(initial, 102, { runId: 'wrong-run' })
    push(hidden, 103)
  })
  assert.equal(renders.get(initial.id), firstRenders)
  assert.match(title(), /阶段101/)
  selected = hidden.id
  await render(createElement(CatalogProbe))
  assert.match(title(), /阶段103/)
  const hiddenRenders = renders.get(hidden.id)
  await emit(() => push(initial, 104))
  assert.equal(renders.get(hidden.id), hiddenRenders)
  assert.equal(renders.get(initial.id), firstRenders)
  selected = initial.id
  await render(createElement(CatalogProbe))
  assert.match(title(), /阶段104/)

  console.log('[7] 看板、运行檐与诊断浮层同步窄推送')
  api.issues.list = async () => [
    { id: 'iss-bs', identifier: 'AD-11', title: initial.title, description: '', status: 'in_progress', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: NOW, updatedAt: NOW, taskId: initial.id }
  ]
  let reads = 0
  api.tasks.runtimeDiagnostics = async () => {
    reads++
    return {
      ...diagSnapshot, taskId: initial.id,
      activeChildren: [{ id: hidden.id, title: hidden.title, status: hidden.status, kind: 'worker', phaseLabel: '旧子单阶段' }]
    }
  }
  let detailRenders = 0
  function DetailProbe() {
    detailRenders++
    const info = useRunRailInfo({
      events: [], tasks: [initial, { ...hidden, parentTaskId: initial.id }],
      rootId: initial.id, councils: [], consults: [], focusedTask: initial
    })
    return createElement(RunRail, {
      ...info, focusedTask: initial, statusLabel: '执行中', turns: [],
      handleFocusNode: () => {}, pinConsultSplit: () => {}
    })
  }
  const surfaces = createElement(CatalogProbe, null,
    createElement(BoardView, { tasks: firstSnapshot, onOpen: () => {} }),
    createElement(DetailProbe))
  await render(surfaces)
  await settle(40)
  await click(host.querySelector('.run-rail-trigger'))
  assert.equal(reads, 1)
  const detailBefore = detailRenders
  const catalogBefore = catalogRenders
  await emit(() => {
    push(initial, 105, { phase: 'tool', label: '新工具阶段', history: [], afterReply: false })
    push(hidden, 106, { label: '新子单阶段' })
  })
  assert.equal(detailRenders, detailBefore)
  assert.equal(catalogRenders, catalogBefore)
  assert.equal(reads, 1)
  assert.match(title(), /新工具阶段/)
  assert.match(host.querySelector('.board-stage-pill').title, /新工具阶段/)
  assert.equal(host.querySelector('.run-rail-phase-chip').textContent, '新工具阶段')
  assert.match(host.querySelector('.rt-history').textContent, /新工具阶段/)
  assert.match(host.querySelector('.rt-tech-child-meta').textContent, /新子单阶段/)
  await click(buttonByText('复制诊断摘要'))
  assert.match(copiedTexts.at(-1), /新工具阶段/)
  assert.match(copiedTexts.at(-1), /新子单阶段/)
  await unmount()
  assert.equal(listeners.size, 0)
  api.issues.list = fixtureIssuesList
  await render(createElement(CatalogProbe))
  await emit(() => resolveList([initial, hidden]))
  assert.match(title(), /等待后端进程收口/)

  console.log('[8] 旧列表、整单、终态、删除和新 run')
  await emit(() => { void catalog.refresh() })
  await emit(() => {
    push(initial, 105)
    resolveList([initial, hidden])
  })
  assert.match(title(), /阶段105/)
  await emit(() => send('full', { ...initial, runtimeStatus: { ...settlingStatus, revision: 104 } }))
  assert.match(title(), /阶段105/)
  const restarted = { ...initial, runId: 'new-run', runtimeStatus: { ...settlingStatus, runId: 'new-run', revision: 106 } }
  await emit(() => send('full', restarted))
  await emit(() => push(initial, 107))
  assert.match(title(), /等待后端进程收口/)
  await emit(() => push(restarted, 108, { runId: undefined }))
  assert.match(title(), /阶段108/)
  await emit(() => send('full', { ...restarted, status: 'done', runtimeStatus: undefined }))
  await emit(() => push(restarted, 109, { runId: restarted.runId }))
  assert.ok(tab().querySelector('.tab-stage-sub') === null, "tab().querySelector('.tab-stage-sub') 应为 null")
  selected = hidden.id
  await render(createElement(CatalogProbe))
  await emit(() => { void catalog.refresh() })
  await emit(() => {
    send('delete', hidden.id)
    push(hidden, 110)
    resolveList([hidden])
  })
  assert.equal(tab(), null)
  assert.deepEqual(catalog.tasks.map((task) => task.id), [])
  assert.equal(listReads, 4)
  const [latePush] = listeners.get('runtime')
  await unmount()
  assert.equal(listeners.size, 0)
  latePush({ taskId: hidden.id, status: hidden.status, runtimeStatus: { ...settlingStatus, revision: 111 } })

  console.log('[9] 旧 preload 仅整单更新')
  delete api.tasks.onRuntimeStatus
  selected = initial.id
  await render(createElement(CatalogProbe))
  await emit(() => resolveList([initial]))
  assert.match(title(), /等待后端进程收口/)
  await emit(() => send('full', { ...initial, runtimeStatus: { ...settlingStatus, label: '整单阶段' } }))
  assert.match(title(), /整单阶段/)
  await unmount()
  assert.equal(listeners.size, 0)
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('\n✅ RUNTIME STATUS UI SMOKE PASSED')
process.exit(0)

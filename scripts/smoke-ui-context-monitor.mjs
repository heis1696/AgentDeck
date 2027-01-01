#!/usr/bin/env node
// UI 冒烟：会话上下文窗口监测（ContextWindowMonitor）。
// 断言面（对齐 docs/preview/context-window-monitor-v1.html 的 4 种业务态）：
//   1. 触发胶囊三档渲染（normal 42% / warn 74% / critical 91%）+ 空态「等待采样」+ 宽屏分式；
//   2. 点击展开 Popover、头部来源/状态芯片、主读数、分段条 + 压缩阈值线、2×2 指标卡（缓存命中率与累计消耗严格区分）、
//      ZCode 来源构成拆解、偏高/告急预警条、按 Escape 与点击外部关闭；
//   3. 「压缩上下文」经 taskService.compactSession 落到 bridge；compacting / running / !hasSession 禁用态；
//      旧版 preload 无通道时兜底回执（ok:false + 重启提示）；
//   4. 「核对接力」回调，critical 档带 primary 高亮，running / hasHandoff 禁用；
//   5. ContextWindowCard 紧凑卡片（数值/模型/来源/缓存/压缩次数 + 紧凑压缩按钮）；
//   6. WorkerPane 元信息行渲染 ContextWindowBadge（tier 着色 + 完整 title）；
//   7. TaskComposer 运行中 .followup-hint .is-live 仍精确等于「执行中」，胶囊挂在 Fork 之前。
// 运行：node scripts/smoke-ui-context-monitor.mjs（jsdom 为既有 devDependency）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement',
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
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

const bridgeCalls = { compact: [], followUp: [] }
let compactResult = { ok: true, beforeTokens: 148_000, afterTokens: 42_000 }
window.agentdeck = {
  platform: 'win32',
  tasks: {
    events: async () => [],
    onEvent: () => () => {},
    onEventsInvalidated: () => () => {},
    onPermission: () => () => {},
    pendingPermissions: async () => [],
    respondPermission: async () => ({ ok: true }),
    compactSession: async (id, instructions) => {
      bridgeCalls.compact.push([id, instructions])
      return compactResult
    },
    followUp: async (id, content, opts) => {
      bridgeCalls.followUp.push([id, content, opts])
      return { ok: true }
    }
  },
  sidecar: { onStatus: () => () => {} }
}

const outfile = path.join(root, 'out/smoke-ui-context-monitor.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ContextWindowTrigger, ContextWindowCard, ContextWindowBadge } from './src/renderer/src/components/task/ContextWindowMonitor'",
      "export { TaskComposer } from './src/renderer/src/components/task/TaskComposer'",
      "export { WorkerPane } from './src/renderer/src/components/task/WorkerPane'",
      "export { taskService } from './src/renderer/src/task-service'",
      "export { compactTaskSession } from './src/renderer/src/api'",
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
  ContextWindowTrigger, ContextWindowCard, WorkerPane, TaskComposer,
  taskService, compactTaskSession, ui
} = await import(pathToFileURL(outfile).href)

const host = document.getElementById('app')
let reactRoot = createRoot(host)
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
    await Promise.resolve()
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
const trigger = () => host.querySelector('[data-context-trigger]')
const popover = () => host.querySelector('[data-context-popover]')
const buttonByText = (text, scope = host) => [...scope.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text))

const NOW = Date.now()

const normalUsage = {
  usedTokens: 84_200,
  maxTokens: 200_000,
  maxTokensSource: 'provider',
  model: 'claude-opus-4-6',
  inputTokens: 81_000,
  cacheReadTokens: 71_400,
  outputTokens: 3_200,
  cacheHitRate: 0.881,
  compactions: 0,
  updatedAt: NOW
}

const warnUsage = {
  usedTokens: 148_000,
  maxTokens: 200_000,
  maxTokensSource: 'provider',
  autoCompactThresholdTokens: 160_000,
  model: 'GLM-5.3',
  inputTokens: 144_000,
  cacheReadTokens: 112_000,
  outputTokens: 4_000,
  cacheHitRate: 0.778,
  compactions: 1,
  lastCompactedAt: NOW - 60_000,
  breakdown: [
    { source: 'messages', tokens: 64_000 },
    { source: 'mcp_tool_schemas', tokens: 16_000 },
    { source: 'system_prompt', tokens: 11_000 },
    { source: 'skills', tokens: 6_000 },
    { source: 'meta_user_context', tokens: 3_000 }
  ],
  updatedAt: NOW
}

const criticalUsage = {
  usedTokens: 864_500,
  maxTokens: 950_000,
  maxTokensSource: 'provider',
  model: 'gpt-6.1-terra',
  inputTokens: 856_100,
  cacheReadTokens: 792_000,
  outputTokens: 8_400,
  cacheHitRate: 0.925,
  compactions: 2,
  updatedAt: NOW
}

const cumulativeUsage = {
  inputTokens: 400_000,
  outputTokens: 82_000,
  totalTokens: 482_000,
  costUsd: 0.184,
  durationMs: 60_000,
  turns: 12
}

console.log('1) 触发胶囊三档 + 空态：')
await render(createElement(ContextWindowTrigger, {
  contextUsage: normalUsage,
  cumulativeUsage,
  backend: 'claude',
  status: 'done',
  hasSession: true,
  onCompact: () => {},
  onRelay: () => {}
}))
assert.ok(trigger(), '胶囊渲染')
assert.ok(trigger().classList.contains('is-normal'), '42% 走正常档 is-normal')
assert.equal(trigger().querySelector('.ctx-pct').textContent, '42%', '百分比按 token 计算')
assert.equal(trigger().querySelector('.ctx-frac').textContent, '84.2k/200.0k', '宽屏分式展示 used/max')
assert.ok(trigger().querySelector('.ctx-ring-fill').classList.contains('is-normal'), '环形进度条同档着色')
assert.equal(trigger().getAttribute('aria-haspopup'), 'dialog')

await render(createElement(ContextWindowTrigger, {
  contextUsage: warnUsage, backend: 'zcode', status: 'done', hasSession: true, onCompact: () => {}, onRelay: () => {}
}))
assert.ok(trigger().classList.contains('is-warn'), '74% 走偏高档 is-warn')
assert.equal(trigger().querySelector('.ctx-pct').textContent, '74%')

await render(createElement(ContextWindowTrigger, {
  contextUsage: criticalUsage, backend: 'codex', status: 'done', hasSession: true, onRelay: () => {}
}))
assert.ok(trigger().classList.contains('is-critical'), '91% 走告急档 is-critical')
assert.equal(trigger().querySelector('.ctx-pct').textContent, '91%')

await render(createElement(ContextWindowTrigger, { backend: 'agy', status: 'done', hasSession: false, onRelay: () => {} }))
assert.ok(trigger().classList.contains('is-empty'), '无采样时胶囊走 is-empty 柔和态')
assert.equal(trigger().querySelector('.ctx-pct').textContent, '上下文', '无采样时展示「上下文」而非假百分比')
assert.ok(trigger().querySelector('.ctx-frac') === null, '无采样时不出分式')
assert.ok((trigger().getAttribute('title') ?? '').includes('等待首步采样'))

console.log('2) 展开 Popover（warn 档：来源芯片/阈值线/构成拆解/指标卡/预警条）：')
await unmount()
await render(createElement(ContextWindowTrigger, {
  contextUsage: warnUsage,
  cumulativeUsage,
  backend: 'zcode',
  status: 'done',
  hasSession: true,
  onCompact: () => {},
  onRelay: () => {}
}))
assert.equal(popover(), null, '默认收起')
await click(trigger())
assert.ok(popover(), '点击展开浮层')
assert.equal(popover().getAttribute('role'), 'dialog')
assert.equal(popover().getAttribute('aria-label'), '会话上下文窗口详情')
assert.equal(trigger().getAttribute('aria-expanded'), 'true')
assert.equal(popover().querySelector('.ctx-chip.is-src').textContent, 'CLI 实测', '来源芯片按 maxTokensSource 展示')
assert.equal(popover().querySelector('.ctx-chip.is-warn').textContent, '偏高', '三档状态芯片')
assert.ok(popover().querySelector('.ctx-model-name').textContent.includes('GLM-5.3'), '模型行展示活跃模型')
assert.equal(popover().querySelector('.ctx-model-name').nextElementSibling.textContent, 'zcode', '模型行右侧展示 backend')
assert.ok(popover().querySelector('.ctx-hero-val').textContent.includes('148.0k'), '主读数展示 usedTokens')
assert.equal(popover().querySelector('.ctx-hero-pct').textContent, '74%')
assert.ok(popover().querySelector('.ctx-hero-rem').textContent.includes('52.0k'), '主读数展示剩余可用')

const segs = [...popover().querySelectorAll('.ctx-bar-seg')]
assert.equal(segs.length, 3, '有分项时画缓存/新增/输出三段')
assert.ok(segs[0].classList.contains('is-cache') && segs[1].classList.contains('is-input') && segs[2].classList.contains('is-output'))
const threshold = popover().querySelector('.ctx-bar-threshold')
assert.ok(threshold, '自动压缩阈值竖线按占比定位')
assert.equal(threshold.style.left, '80%')
assert.ok(popover().querySelector('.ctx-legend').textContent.includes('压缩线 80%'))

const metrics = [...popover().querySelectorAll('.ctx-metric')]
assert.equal(metrics.length, 4, '2×2 指标卡')
assert.ok(metrics[0].textContent.includes('缓存命中率') && metrics[0].textContent.includes('77.8%'))
assert.ok(metrics[1].textContent.includes('已压缩 1 次'), '压缩次数来自 contextUsage.compactions')
assert.ok((metrics[1].getAttribute('title') ?? '').includes('最近压缩：'), '有 lastCompactedAt 时给时间 tooltip')
assert.ok(metrics[2].textContent.includes('52.0k tokens'), '可用余量 = max - used')
assert.ok(metrics[3].textContent.includes('会话累计消耗') && metrics[3].textContent.includes('482.0k'), '累计消耗来自 TaskUsage')
assert.ok(metrics[3].querySelector('.ctx-metric-sub').textContent.includes('全轮计费累计，非当前窗口'), '明确累计不等于当前窗口')

const bdRows = [...popover().querySelectorAll('.ctx-bd-row')]
assert.equal(bdRows.length, 5, '按 breakdown 逐项渲染水平微条')
assert.equal(bdRows[0].querySelector('.ctx-bd-label').textContent, '对话历史', '中文名走 formatBreakdownLabel')
assert.equal(bdRows[0].querySelector('.ctx-bd-pct').textContent, '64%', '按 tokens 归一化占比')
assert.ok(bdRows[1].querySelector('.ctx-bd-label').textContent.includes('MCP 工具定义'))

const advisory = popover().querySelector('.ctx-advisory.is-warn')
assert.ok(advisory, '偏高档展示行动建议条')
assert.ok(advisory.textContent.includes('接近自动压缩阈值（80%）'))

console.log('3) 关闭语义（Escape / 点击外部）：')
await pressEscape()
assert.equal(popover(), null, 'Escape 关闭浮层')
assert.equal(trigger().getAttribute('aria-expanded'), 'false')
await click(trigger())
assert.ok(popover(), '再次点击重新展开')
await mouseDownOutside()
assert.equal(popover(), null, '点击浮层外部关闭')

console.log('4) 压缩按钮（回调 / compacting / running / 无会话 / 旧 preload 兜底）：')
await unmount()
let compactClicks = 0
const renderTrigger = async ({ usage = warnUsage, backend = 'zcode', status = 'done', hasSession = true, compacting = false, hasHandoff = false, cumulative = cumulativeUsage } = {}) => {
  await render(createElement(ContextWindowTrigger, {
    contextUsage: usage,
    cumulativeUsage: cumulative,
    backend,
    status,
    hasSession,
    compacting,
    hasHandoff,
    onCompact: () => {
      compactClicks += 1
      return taskService.compactSession('task-ctx')
    },
    onRelay: () => {
      bridgeCalls.followUp.push(['relay'])
    }
  }))
}
await renderTrigger()
await click(trigger())
let compactBtn = buttonByText('压缩上下文', popover())
assert.ok(compactBtn, '原生支持压缩的后端展示「压缩上下文」')
assert.equal(compactBtn.disabled, false)
bridgeCalls.compact.length = 0
await click(compactBtn)
assert.equal(compactClicks, 1, '点击触发宿主 onCompact 回调')
assert.deepEqual(bridgeCalls.compact, [['task-ctx', undefined]], '回调经 taskService.compactSession 落到 bridge')

await unmount()
await renderTrigger({ compacting: true })
await click(trigger())
compactBtn = buttonByText('压缩中…', popover())
assert.ok(compactBtn, 'compacting 时显示「压缩中…」')
assert.equal(compactBtn.disabled, true, 'compacting 时禁用')

await unmount()
await renderTrigger({ status: 'running' })
await click(trigger())
compactBtn = buttonByText('压缩上下文', popover())
assert.equal(compactBtn.disabled, true, '任务运行中禁用压缩')
assert.ok((compactBtn.getAttribute('title') ?? '').includes('执行中'))

await unmount()
await renderTrigger({ hasSession: false })
await click(trigger())
compactBtn = buttonByText('压缩上下文', popover())
assert.equal(compactBtn.disabled, true, '无会话时禁用压缩')
assert.ok((compactBtn.getAttribute('title') ?? '').includes('还没有可压缩的会话'))

await unmount()
await renderTrigger({ backend: 'codex' })
await click(trigger())
assert.ok(buttonByText('压缩上下文', popover()), 'Codex 已支持原生压缩时展示压缩按钮')

await unmount()
await renderTrigger({ backend: 'dsh' })
await click(trigger())
assert.equal(buttonByText('压缩上下文', popover()), undefined, '后端不支持原生压缩时不展示压缩按钮')

// 旧版 preload：通道缺失 → api.ts 兜底回执
const channel = window.agentdeck.tasks.compactSession
delete window.agentdeck.tasks.compactSession
const fallback = await compactTaskSession('task-legacy')
assert.equal(fallback.ok, false, '旧版 preload 无通道时 ok:false')
assert.ok((fallback.error ?? '').includes('重启应用'), '兜底回执提示重启加载新版')
window.agentdeck.tasks.compactSession = channel

console.log('5) 接力按钮（critical primary / running 与 hasHandoff 禁用）：')
await unmount()
let relayClicks = 0
const renderRelay = async ({ usage = criticalUsage, backend = 'codex', status = 'done', hasHandoff = false } = {}) => {
  await render(createElement(ContextWindowTrigger, {
    contextUsage: usage,
    backend,
    status,
    hasSession: true,
    hasHandoff,
    onRelay: () => {
      relayClicks += 1
    }
  }))
}
await renderRelay()
await click(trigger())
let relayBtn = buttonByText('核对接力', popover())
assert.ok(relayBtn, '提供 onRelay 时展示「核对接力」')
assert.ok(relayBtn.classList.contains('primary'), 'critical 档接力按钮用 btn primary 醒目高亮')
assert.ok(popover().querySelector('.ctx-advisory.is-critical').textContent.includes('核对接力'))
await click(relayBtn)
assert.equal(relayClicks, 1, '点击触发 onRelay 回调')

await unmount()
await renderRelay({ usage: normalUsage, backend: 'claude' })
await click(trigger())
relayBtn = buttonByText('核对接力', popover())
assert.equal(relayBtn.classList.contains('primary'), false, '健康档接力按钮不倒置主色高亮')

await unmount()
await renderRelay({ status: 'running' })
await click(trigger())
relayBtn = buttonByText('核对接力', popover())
assert.equal(relayBtn.disabled, true, '任务运行中禁用接力')
assert.ok((relayBtn.getAttribute('title') ?? '').includes('执行中'))

await unmount()
await renderRelay({ hasHandoff: true })
await click(trigger())
relayBtn = buttonByText('核对接力', popover())
assert.equal(relayBtn.disabled, true, '已交接后禁用重复接力')
assert.ok((relayBtn.getAttribute('title') ?? '').includes('交接简报'))

console.log('6) 空态 Popover：')
await unmount()
await render(createElement(ContextWindowTrigger, { backend: 'agy', status: 'done', hasSession: false, onRelay: () => {} }))
await click(trigger())
const emptyChip = popover().querySelector('.ctx-pop-badges .ctx-chip')
assert.equal(emptyChip.textContent, '等待采样', '空态状态芯片为「等待采样」')
assert.ok(popover().querySelector('.ctx-chip.is-src') === null, '未知上限时不伪造来源芯片')
assert.ok(popover().querySelector('.ctx-hero-val').textContent.includes('等待首步采样'), '空态主读数不伪造 token 数')
assert.equal(popover().querySelector('.ctx-hero-pct').textContent, '--')
assert.ok(popover().querySelector('.ctx-hero-rem').textContent.includes('—'))
assert.ok(popover().querySelector('.ctx-bar-threshold') === null, '无阈值时不画压缩线')
await unmount()
await render(createElement(ContextWindowTrigger, { backend: 'zcode', status: 'done', hasSession: true,
  contextUsage: { pendingMeasurement: true, usedTokens: 0, maxTokens: 1000000, compactions: 1, updatedAt: 1 } }))
assert.equal(trigger().querySelector('.ctx-pct').textContent, '待采样')
await click(trigger())
assert.match(popover().querySelector('.ctx-hero-val').textContent, /等待新采样/)
assert.match(popover().querySelector('.ctx-hero-rem').textContent, /—/)

console.log('7) ContextWindowCard（RightDrawer 内嵌）+ WorkerPane 徽章：')
await unmount()
const cardCompactCalls = []
await render(createElement(ContextWindowCard, {
  contextUsage: warnUsage,
  cumulativeUsage,
  backend: 'zcode',
  status: 'done',
  hasSession: true,
  onCompact: () => { cardCompactCalls.push('card') }
}))
const card = host.querySelector('[data-context-card]')
assert.ok(card, '内嵌卡片渲染')
assert.ok(card.textContent.includes('上下文窗口'))
assert.ok(card.textContent.includes('148.0k / 200.0k (74%)'), '紧凑展示 used / max (pct)')
assert.ok(card.textContent.includes('GLM-5.3'), '卡片展示模型')
assert.ok(card.textContent.includes('CLI 实测'), '卡片展示上限来源')
assert.ok(card.textContent.includes('缓存 78%'), '卡片展示缓存命中率')
assert.ok(card.textContent.includes('压缩 1 次'), '卡片展示压缩次数')
const cardBtn = buttonByText('压缩', card)
assert.ok(cardBtn, '支持原生压缩时附紧凑压缩按钮')
await click(cardBtn)
assert.deepEqual(cardCompactCalls, ['card'])

await unmount()
const paneTask = {
  id: 'pane-task',
  title: '会话上下文子单',
  prompt: 'PANE PROMPT',
  workdir: 'C:/workspace',
  backend: 'claude',
  status: 'running',
  createdAt: 1,
  startedAt: NOW,
  contextUsage: warnUsage
}
await render(createElement(WorkerPane, { taskId: paneTask.id, tasks: [paneTask], onOpen: () => {} }))
const badge = host.querySelector('[data-context-worker-badge]')
assert.ok(badge, 'WorkerPane 元信息行渲染上下文徽章')
assert.ok(badge.classList.contains('is-warn'), '徽章按 tier 着色')
assert.equal(badge.textContent.trim(), '74%', '徽章展示百分比')
assert.ok((badge.getAttribute('title') ?? '').includes('上下文：148.0k / 200.0k (74%)'), '徽章 title 给出完整读数')
assert.ok((badge.getAttribute('title') ?? '').includes('缓存命中 77.8%'), '徽章 title 给出缓存命中')
assert.ok((badge.getAttribute('title') ?? '').includes('压缩 1 次'), '徽章 title 给出压缩次数')
const meta = host.querySelector('.worker-pane-meta')
assert.ok(meta.textContent.includes('回合'), '元信息行同时保留回合数')

console.log('8) TaskComposer 接线（运行中 .is-live 精确文案 + 胶囊位于 Fork 之前）：')
await unmount()
await render(createElement(TaskComposer, {
  rootId: 'task-composer',
  rootWorkdir: 'C:/workspace',
  rootStatus: 'running',
  rootThinking: 'high',
  rootBackend: 'claude',
  rootSessionId: 'sess-1',
  rootPendingFollowUps: [],
  rootHasPendingQuestion: false,
  rootHasHandoff: false,
  rootContextUsage: normalUsage,
  rootUsage: cumulativeUsage,
  compacting: false,
  onCompactSession: () => {},
  onRelayFromContext: () => {},
  agents: [],
  skills: [],
  onSentFollowUp: () => {},
  onRefreshEvents: () => {},
  onOpenGoalCreate: () => {},
  onOpenMeeting: () => {},
  onOpenFork: () => {}
}))
const live = host.querySelector('.followup-hint .is-live')
assert.ok(live, '运行中显示 .is-live')
assert.equal(live.textContent.trim(), '执行中', '运行中 .is-live 文本仍精确为「执行中」')
const actions = host.querySelector('.followup-actions')
const ctxWrap = actions.querySelector('.ctx-wrap')
const forkBtn = [...actions.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes('Fork'))
assert.ok(ctxWrap && ctxWrap.querySelector('[data-context-trigger]'), '输入框动作栏挂载上下文胶囊')
assert.ok(ctxWrap.nextElementSibling === forkBtn, '胶囊位于 Fork 按钮之前')
assert.equal(ctxWrap.querySelector('.ctx-pct').textContent, '42%', '合成器胶囊沿用根任务上下文快照')
await click(ctxWrap.querySelector('[data-context-trigger]'))
assert.ok(host.querySelector('[data-context-popover]'), '合成器内也能展开详单')
assert.equal(buttonByText('压缩上下文', host.querySelector('[data-context-popover]')).disabled, true, '运行中压缩禁用')

await unmount()
ui.reset()
dom.window.close()
console.log('\n✅ UI CONTEXT MONITOR SMOKE PASSED')

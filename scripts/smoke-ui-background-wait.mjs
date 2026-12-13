#!/usr/bin/env node
// UI 冒烟：后台任务等待横幅（BackgroundWaitBanner）三态 + WorkerPane 窄栏接线 + taskService 兼容旧 preload。
// 断言：正常等待态（标题/数量/类型标签/任务名+title 完整命令/按钮）、静默预警态（.is-stale + 无新输出提示）、
// 点击回调与 busy 收尾态、canCompleteNow:false 隐藏按钮、清单 +N 折叠、WorkerPane(compact) 全链路与旧 preload 兜底。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

const bridgeCalls = []
window.agentdeck = {
  tasks: {
    events: async () => [],
    onEvent: () => () => {},
    onEventsInvalidated: () => () => {},
    onPermission: () => () => {},
    pendingPermissions: async () => [],
    respondPermission: async () => ({ ok: true }),
    completeBackgroundWait: async (id) => { bridgeCalls.push(id); return { ok: true } }
  },
  sidecar: { onStatus: () => () => {} }
}

const outfile = path.join(root, 'out/smoke-ui-background-wait.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { BackgroundWaitBanner } from './src/renderer/src/components/task/BackgroundWaitBanner'",
      "export { WorkerPane } from './src/renderer/src/components/task/WorkerPane'",
      "export { taskService } from './src/renderer/src/task-service'",
      "export { completeBackgroundWait } from './src/renderer/src/api'",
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

const { act, createElement, createRoot, BackgroundWaitBanner, WorkerPane, taskService, completeBackgroundWait, ui } = await import(pathToFileURL(outfile).href)
const host = document.getElementById('app')
let reactRoot = createRoot(host)
const render = async (el) => { await act(async () => { reactRoot.render(el); await new Promise((resolve) => setTimeout(resolve, 25)) }) }
const unmount = async () => { await act(async () => { reactRoot.unmount(); reactRoot = createRoot(host) }) }
const click = async (node) => {
  assert.ok(node, '目标按钮存在')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}
const buttonByText = (text) => [...host.querySelectorAll('button')].find((b) => b.textContent.includes(text))

const NOW = Date.now()
const bgTask = (over = {}) => ({
  taskId: 'bg-1',
  label: 'Wait for visual run log to be written',
  kind: 'bash',
  command: 'npm run build --watch',
  startedAt: NOW - 95_000,
  lastActivityAt: NOW,
  ...over
})
const wait = (over = {}) => ({
  since: NOW - 95_000,
  lastActivityAt: NOW,
  canCompleteNow: true,
  tasks: [bgTask(), bgTask({ taskId: 'bg-2', label: 'Scan review threads', kind: 'subagent', command: undefined })],
  ...over
})

// 1) taskService → bridge 接线 + 旧版 preload 兜底（先于组件渲染，bridge 在 api.ts 装载时即被引用）
assert.deepEqual(await taskService.completeBackgroundWait('task-1'), { ok: true }, 'taskService 转发 bridge.tasks.completeBackgroundWait')
assert.deepEqual(bridgeCalls, ['task-1'])
const channel = window.agentdeck.tasks.completeBackgroundWait
delete window.agentdeck.tasks.completeBackgroundWait
const fallback = await completeBackgroundWait('task-2')
assert.equal(fallback.ok, false, '旧版 preload 无通道时回执 ok:false')
assert.ok(fallback.error.includes('重启应用后重试'))
window.agentdeck.tasks.completeBackgroundWait = channel

// 2) 正常等待态：标题/数量徽章/等待时长/类型标签/任务名（title=完整命令）+ 跳过按钮
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => {} }))
assert.ok(host.querySelector('.bg-wait-banner[role="status"]'))
const head = host.querySelector('.bg-wait-head').textContent
assert.ok(head.includes('等待后台任务回调'))
assert.ok(head.includes('2 个在跑'))
assert.match(host.querySelector('.bg-wait-elapsed').textContent, /已等待 1m\d+s/)
assert.equal(host.querySelector('.bg-wait-banner.is-stale'), null, '活跃等待态不触发静默预警')
const items = [...host.querySelectorAll('.bg-wait-item')]
assert.equal(items.length, 2)
assert.equal(items[0].querySelector('.bg-wait-kind').textContent, 'bash')
assert.equal(items[1].querySelector('.bg-wait-kind').textContent, 'subagent')
assert.equal(items[0].querySelector('.bg-wait-label').getAttribute('title'), 'npm run build --watch', 'title 悬停展示完整 command')
assert.equal(items[1].querySelector('.bg-wait-label').getAttribute('title'), 'Scan review threads', '无 command 时 title 回退 label')
const skipButton = buttonByText('跳过等待并按当前回复完成')
assert.ok(skipButton)
assert.equal(skipButton.getAttribute('aria-label'), '跳过等待并按当前回复完成')
assert.equal(skipButton.disabled, false)

// 3) 静默预警态：lastActivityAt 超过默认 staleWarnMs（5 分钟）→ .is-stale + 无新输出提示
const STALE_MS = 8 * 60_000
await render(createElement(BackgroundWaitBanner, { wait: wait({ lastActivityAt: NOW - STALE_MS, tasks: [bgTask({ lastActivityAt: NOW - STALE_MS })] }) }))
const staleBanner = host.querySelector('.bg-wait-banner.is-stale')
assert.ok(staleBanner, '静默预警加深横幅')
assert.ok(staleBanner.querySelector('.bg-wait-stale-note').textContent.includes('无新输出'), '提示可跳过残留进程')
assert.match(staleBanner.querySelector('.bg-wait-stale-note').textContent, /持续 8m/)

// 3b) staleWarnMs 覆写：8 分钟静默但阈值 10 分钟 → 不预警
await render(createElement(BackgroundWaitBanner, { wait: wait({ lastActivityAt: NOW - STALE_MS }), staleWarnMs: 10 * 60_000 }))
assert.equal(host.querySelector('.bg-wait-banner.is-stale'), null, 'staleWarnMs 覆写生效')

// 4) 点击触发 onCompleteNow；busy=true 禁用并显示「正在收尾…」
let completions = 0
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => { completions += 1 } }))
await click(buttonByText('跳过等待并按当前回复完成'))
assert.equal(completions, 1)
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => { completions += 1 }, busy: true }))
const busyButton = buttonByText('正在收尾…')
assert.ok(busyButton, '提交中显示正在收尾')
assert.equal(busyButton.disabled, true, '提交中禁用按钮')
await click(busyButton)
assert.equal(completions, 1, '禁用态点击不触发回调')

// 5) canCompleteNow: false → 隐藏跳过按钮
await render(createElement(BackgroundWaitBanner, { wait: wait({ canCompleteNow: false }), onCompleteNow: () => { completions += 1 } }))
assert.equal(buttonByText('跳过等待并按当前回复完成'), undefined)
assert.equal(host.querySelector('.bg-wait-actions'), null)

// 6) 清单最多 5 条，超出折叠「+N 个」
const manyTasks = Array.from({ length: 7 }, (_, i) => bgTask({ taskId: `bg-${i}`, label: `后台任务 ${i}`, kind: i % 2 ? 'subagent' : 'bash', command: undefined }))
await render(createElement(BackgroundWaitBanner, { wait: wait({ tasks: manyTasks }) }))
assert.equal(host.querySelectorAll('.bg-wait-item').length, 6, '展示前 5 条 + 1 条折叠行')
assert.ok(host.textContent.includes('+2 个'))

// 7) WorkerPane（compact）接线：running 子单带 backgroundWait → 横幅出现，点击走完整链路到 bridge
await unmount()
bridgeCalls.length = 0
const paneTask = {
  id: 'pane-task',
  title: '后台等待的子单',
  prompt: 'PANE PROMPT',
  workdir: 'C:/workspace',
  backend: 'codex',
  status: 'running',
  createdAt: 1,
  startedAt: NOW,
  backgroundWait: wait()
}
await render(createElement(WorkerPane, { taskId: paneTask.id, tasks: [paneTask], onOpen: () => {} }))
const paneBanner = host.querySelector('.worker-pane .bg-wait-banner')
assert.ok(paneBanner, 'WorkerPane 窄栏渲染等待横幅')
assert.ok(paneBanner.classList.contains('is-compact'), 'compact 标记生效')
await click(paneBanner.querySelector('.bg-wait-actions .btn'))
assert.deepEqual(bridgeCalls, ['pane-task'], '一键跳过走 taskService → bridge 全链路')

// 8) 失败回执走 ui.toast.error
window.agentdeck.tasks.completeBackgroundWait = async () => ({ ok: false, error: '残留进程清理失败' })
await click(paneBanner.querySelector('.bg-wait-actions .btn'))
assert.ok(ui.getState().toasts.some((t) => t.text.includes('残留进程清理失败')), '失败经 toast.error 透出')

await act(async () => { reactRoot.unmount() })
dom.window.close()
console.log('✅ UI BACKGROUND WAIT SMOKE PASSED')

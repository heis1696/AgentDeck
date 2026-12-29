import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent']) {
  globalThis[name] = window[name]
}
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true
globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = globalThis.ResizeObserver
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.scrollIntoView = () => {}

let transferCalls = []
let previewMode = 'running'
let agentList = [
  { id: 'old', name: '旧队长', backend: 'zcode', model: 'GLM-5.4', role: '队长', color: '#3b82f6' },
  { id: 'other', name: '其他', backend: 'codex', role: '程序员', color: '#10b981' },
  { id: 'new', name: '新队长', backend: 'agy', model: 'gemini-4-neon', role: '架构师', color: '#8b5cf6' }
]
const noopOff = () => () => {}

window.agentdeck = {
  platform: 'win32',
  sidecar: { status: async () => ({ status: 'ready' }), onStatus: noopOff },
  agents: { list: async () => agentList },
  skills: { list: async () => ({ skills: [] }) },
  goals: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  meetings: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  councils: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  tasks: {
    list: async () => [],
    events: async () => [],
    onEvent: noopOff,
    onEventsInvalidated: noopOff,
    onUpdated: noopOff,
    onDeleted: noopOff,
    onPermission: noopOff,
    pendingPermissions: async () => []
  },
  workspace: { listEntries: async () => ({ ok: true, entries: [] }) },
  issues: {
    list: async () => [
      { id: 'iss_root', identifier: 'YOU-1', title: '测试根任务', description: '原始描述', status: 'blocked', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 'old-task' },
      { id: 'iss_child', identifier: 'YOU-2', title: '派单子任务', description: '子单', status: 'in_progress', priority: 'none', labels: ['委派'], position: 2, createdBy: 'agent', createdAt: 2, updatedAt: 2, taskId: 'child-task', parentIssueId: 'iss_root' }
    ],
    get: async (id) => id === 'iss_root'
      ? { id: 'iss_root', identifier: 'YOU-1', title: '测试根任务', description: '原始描述', status: 'blocked', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 'old-task' }
      : null,
    runs: async () => [],
    comments: async () => [],
    onUpdated: noopOff,
    transferPreview: async (id) => {
      if (id === 'history') return { ok: false, latestTaskId: 'tail', error: '已不是最新执行' }
      if (id === 'tail') return { ok: true, sourceAgentId: 'new', previewRevision: 'latest', summary: '实际末棒' }
      if (previewMode === 'stale-idle') {
        return { ok: true, previewRevision: 'idle', running: false, hasRunningChildren: false, summary: '初始摘要', stats: { turnsCount: 1, childrenCount: 0, touchedFilesCount: 1, chainLength: 1 } }
      }
      return {
        ok: true,
        previewRevision: 'active',
        running: true,
        hasRunningChildren: true,
        runningChildrenCount: 2,
        summary: '自动摘要',
        stats: { turnsCount: 3, childrenCount: 2, touchedFilesCount: 4, chainLength: 1, gitBranch: 'feature', gitDirtyCount: 1 }
      }
    },
    transfer: async (args) => {
      transferCalls.push(args)
      if (previewMode === 'stale-idle' && !args.stopRunning) {
        previewMode = 'running'
        return { ok: false, error: '原任务或子任务仍在运行中，请先停止或确认「停止原执行并转接」' }
      }
      return { ok: true, taskId: 'next-task' }
    }
  }
}

const outfile = path.join(root, 'out', 'smoke-ui-transfer.cjs')
await build({
  stdin: {
    contents: `
      export { TransferIssueModal } from './src/renderer/src/components/TransferIssueModal'
      export { TaskDetail } from './src/renderer/src/components/TaskDetail'
      export { BoardView } from './src/renderer/src/components/BoardView'
      export { issueTransferPreview, issueTransfer } from './src/renderer/src/api'
      export { ui } from './src/renderer/src/ui/interaction-center'
    `,
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']
})

const { TransferIssueModal, TaskDetail, BoardView, issueTransferPreview, issueTransfer, ui } = await import(pathToFileURL(outfile).href)
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement: h } = React

const app = document.getElementById('app')
const reactRoot = createRoot(app)
const button = (label) => [...app.querySelectorAll('button')].find((b) => b.textContent?.includes(label))
const click = async (el) => { assert.ok(el, 'expected element to click'); await act(async () => el.click()) }
const setValue = async (el, value) => {
  const proto = el instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

// 1. TransferIssueModal: running guard, model display, captain grouping, edit/reset summary, submit payload
let transferredResult = null
await act(async () => reactRoot.render(h(TransferIssueModal, {
  open: true,
  sourceTask: { id: 'old-task', title: '测试', agentId: 'old', backend: 'zcode', status: 'running', workdir: '', prompt: '', createdAt: 1, eventCount: 0 },
  onClose() {},
  onTransferred: (value) => { transferredResult = value }
})))
assert.ok(app.textContent.includes('历史 3 轮'))
assert.ok(app.textContent.includes('子单 2 个'))
assert.equal(app.querySelector('optgroup').label, '领队 / 队长（推荐）')
assert.equal(app.querySelector('option[value="old"]').disabled, true)
assert.ok(app.querySelector('option[value="new"]').textContent.includes('gemini-4-neon'))
assert.equal(app.querySelector('select').value, 'new')
assert.ok(button('确认转接并启动').disabled)
await click(button('订阅配额用完'))
assert.equal(app.querySelector('input:not([type=checkbox])').value, '订阅配额用完')
const summary = app.querySelector('textarea[rows="6"]')
await setValue(summary, '手工摘要')
await click(button('重置自动提取'))
assert.equal(summary.value, '自动摘要')
await setValue(summary, '交接内容')
await click(app.querySelector('input[type=checkbox]'))
assert.equal(button('确认转接并启动').disabled, false)
await click(button('确认转接并启动'))
assert.deepEqual(transferCalls[0], { sourceTaskId: 'old-task', previewRevision: 'active', targetAgentId: 'new', summary: '交接内容', reason: '订阅配额用完', startNow: true, stopRunning: true })
assert.equal(transferredResult.taskId, 'next-task')

// 2. Stale preview conflict recovery: preserves user-edited summary/reason and surfaces stopRunning checkbox
transferCalls = []
previewMode = 'stale-idle'
await act(async () => reactRoot.render(h(TransferIssueModal, {
  open: false,
  sourceTask: null,
  onClose() {},
  onTransferred() {}
})))
await act(async () => reactRoot.render(h(TransferIssueModal, {
  open: true,
  sourceTask: { id: 'old-task-2', title: '测试2', agentId: 'old', backend: 'zcode', status: 'failed', workdir: '', prompt: '', createdAt: 1, eventCount: 0 },
  onClose() {},
  onTransferred() {}
})))
await click(button('切换更强模型'))
await setValue(app.querySelector('textarea[rows="6"]'), '用户已编辑交接包')
await click(button('确认转接并启动'))
// Server rejected because task became running -> modal silently refreshed preview & surfaced stop checkbox without wiping edited summary!
assert.ok(app.querySelector('input[type=checkbox]'), 'stale preview conflict must auto-refresh and surface stopRunning checkbox')
assert.equal(app.querySelector('textarea[rows="6"]').value, '用户已编辑交接包', 'conflict refresh must preserve user-edited summary')

assert.equal(app.querySelector('input[type=checkbox]').checked, false)
await act(async () => reactRoot.render(h(TransferIssueModal, {
  open: true, sourceTask: { id: 'history', title: '旧阶段', agentId: 'old', backend: 'zcode' },
  onClose() {}, onTransferred() {}
})))
await click(button('前往最新执行并转接'))
assert.equal(app.querySelector('textarea[rows="6"]').value, '实际末棒')
assert.notEqual(app.querySelector('select').value, 'new', 'new owner cannot transfer to itself')
await click(button('确认转接并启动'))
assert.equal(transferCalls.at(-1).sourceTaskId, 'tail')
assert.equal(transferCalls.at(-1).previewRevision, 'latest')
assert.equal(transferCalls.at(-1).stopRunning, false)

// 3. No other candidate agent hint
agentList = [{ id: 'old', name: '旧队长', backend: 'zcode', role: '队长', color: '#3b82f6' }]
await act(async () => reactRoot.render(h(TransferIssueModal, {
  open: true,
  sourceTask: { id: 'old-task-3', title: '单人团队', agentId: 'old', backend: 'zcode', status: 'failed', workdir: '', prompt: '', createdAt: 1, eventCount: 0 },
  onClose() {},
  onTransferred() {}
})))
assert.ok(app.textContent.includes('暂无其他可转接的 Agent'), 'modal must explain when no other agent is available')
assert.ok(button('确认转接并启动').disabled)

// Restore full agent list for TaskDetail & BoardView DOM tests
agentList = [
  { id: 'old', name: '旧队长', backend: 'zcode', model: 'GLM-5.4', role: '队长', color: '#3b82f6' },
  { id: 'new', name: '新队长', backend: 'agy', model: 'gemini-4-neon', role: '架构师', color: '#8b5cf6' }
]
previewMode = 'running'

// 4. Real TaskDetail DOM: header button, error-banner button, ActionMenu item, handoff packet display
const failedRootTask = {
  id: 'old-task',
  issueId: 'iss_root',
  title: '测试根任务',
  prompt: '主任务指令',
  handoff: '自动打包内容段',
  workdir: 'D:/repo',
  backend: 'zcode',
  agentId: 'old',
  status: 'failed',
  error: '429 quota exceeded',
  failure: { code: 'provider_quota', title: '配额已用完', hint: '请更换订阅', retryable: false },
  transfer: { fromTaskId: 'prev-task', fromAgentName: 'ZetCode', fromBackend: 'zcode', toAgentName: 'Antigravity', toBackend: 'agy', transferredAt: 100 },
  createdAt: 1,
  eventCount: 0
}
await act(async () => reactRoot.render(h(TaskDetail, { task: failedRootTask, tasks: [failedRootTask], onSelect() {} })))
assert.ok(!button('转接队长'), 'TaskDetail header must no longer clutter the top bar with a standalone 转接队长 button')
assert.ok(button('重试'), 'failed TaskDetail header keeps single primary CTA 重试')
assert.ok(button('转接其他队长…'), 'TaskDetail error banner must render 转接其他队长… button')
assert.ok(app.textContent.includes('队长转接'), 'TaskDetail handoff brief must show 队长转接 tag')
assert.ok(app.textContent.includes('交接上下文包'), 'TaskDetail handoff brief must render 交接上下文包 section')
assert.ok(app.textContent.includes('自动打包内容段'), 'TaskDetail handoff brief must render handoff packet content')
// Open grouped ActionMenu and verify 转接指定队长… menuitem exists under 执行与恢复
await click(app.querySelector('.action-menu-trigger'))
assert.ok([...app.querySelectorAll('.action-menu-group-label')].some((g) => g.textContent?.includes('执行与恢复')), 'grouped ActionMenu must render 执行与恢复 section')
assert.ok([...app.querySelectorAll('[role="menuitem"]')].some((m) => m.textContent?.includes('转接指定队长…')), 'TaskDetail ActionMenu must include 转接指定队长…')
// Clicking error-banner button opens TransferIssueModal
await click(button('转接其他队长…'))
assert.ok(app.querySelector('[role="dialog"][aria-label="转接指定队长"]'), 'clicking error banner transfer button must open TransferIssueModal')

await act(async () => { reactRoot.render(null); ui.reset() })
const relayFirst = { id: 'relay-1', issueId: 'iss_relay', title: '第一棒', prompt: '阶段任务', workdir: 'D:/repo', backend: 'zcode', agentId: 'old', status: 'done', createdAt: 1, eventCount: 0 }
const relaySecond = { ...relayFirst, id: 'relay-2', title: '第二棒', continuesFrom: relayFirst.id, createdAt: 2 }
const relayThird = {
  ...relaySecond,
  id: 'relay-3', title: '转接后的第三棒', continuesFrom: relaySecond.id, backend: 'agy', agentId: 'new', status: 'running', createdAt: 3,
  transfer: { fromTaskId: relaySecond.id, fromAgentName: '旧队长', fromBackend: 'zcode', toAgentName: '新队长', toBackend: 'agy', transferredAt: 3 }
}
const relayFourth = { ...relayThird, id: 'relay-4', title: '第四棒', continuesFrom: relayThird.id, transfer: undefined, createdAt: 4 }
const unrelatedTask = { ...relayFirst, id: 'other-issue-task', issueId: 'iss_other', title: '其他 Issue' }
const relayTasks = [relayFirst, relaySecond, relayThird, relayFourth, unrelatedTask]
const selectedRelayIds = []
const selectRelay = (id) => { selectedRelayIds.push(id) }
const renderRelay = async (task) => { await act(async () => reactRoot.render(h(TaskDetail, { task, tasks: relayTasks, onSelect: selectRelay }))) }
const setViewport = async (width) => {
  await act(async () => {
    window.innerWidth = width
    window.dispatchEvent(new window.Event('resize'))
  })
}
const treeCollapsed = () => app.querySelector('.wb-mission-tree')?.getAttribute('aria-hidden') === 'true'
const activeDrawerTab = () => (app.querySelector('#wb-right-drawer')
  ? app.querySelector('.wb-inspector-rail [role="tab"][aria-selected="true"]')?.id
  : undefined)
const assertRelayPreferences = (open) => {
  for (const relay of [relayFirst, relaySecond, relayThird, relayFourth]) {
    assert.equal(ui.getState().treeOpenByRoot[relay.id], open, `${relay.id} tree preference must be ${open}`)
  }
}

await setViewport(800)
await act(async () => { ui.setTreeOpen(relayFirst.id, true); ui.setTreeOpen(unrelatedTask.id, true) })
await renderRelay(relayFirst)
assert.equal(treeCollapsed(), false, 'stored tree preference should open the first stage')
await click(app.querySelector('.wb-drawer-triggers [title="属性与动态 (Ctrl+3)"]'))
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props')
assert.equal(treeCollapsed(), true, 'opening the drawer on a narrow viewport should collapse the tree')
await click(app.querySelector('.handoff-successor-jump'))
assert.equal(selectedRelayIds.at(-1), relaySecond.id, 'handoff banner must route through onSelect')
await renderRelay(relaySecond)
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props', 'same-family relay must preserve the drawer tab')
assert.equal(treeCollapsed(), true, 'same-family relay must preserve the narrow tree collapse')
await click(app.querySelector('.handoff-successor-jump'))
assert.equal(selectedRelayIds.at(-1), relayThird.id, 'transfer banner must route through onSelect')
await renderRelay(relayThird)
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props', 'same-family transfer must preserve the drawer tab')
assert.equal(treeCollapsed(), true, 'same-family transfer must preserve the narrow tree collapse')
await renderRelay(unrelatedTask)
assert.equal(activeDrawerTab(), undefined, 'switching to another Issue family must close the drawer')
assert.equal(treeCollapsed(), false, 'switching families must reset the temporary narrow collapse')

await setViewport(1440)
await renderRelay(relayThird)
await act(async () => {
  ui.setTreeOpen(relayFirst.id, true)
  ui.setTreeOpen(relaySecond.id, false)
  ui.setTreeOpen(relayThird.id, null)
  ui.setTreeOpen(relayFourth.id, true)
})
assert.equal(treeCollapsed(), true, 'the closest recorded previous stage takes precedence over other stages')
await act(async () => { ui.setTreeOpen(relaySecond.id, null); ui.setTreeOpen(relayFourth.id, false) })
assert.equal(treeCollapsed(), false, 'a previous stage preference takes precedence over a later stage')
await renderRelay(relayFirst)
await act(async () => {
  ui.setTreeOpen(relayFirst.id, null)
  ui.setTreeOpen(relayThird.id, false)
  ui.setTreeOpen(relayFourth.id, true)
})
assert.equal(treeCollapsed(), true, 'the closest recorded later stage should supply a missing preference')
await act(async () => ui.setTreeOpen(relayThird.id, null))
assert.equal(treeCollapsed(), false, 'fallback should continue to a more distant later stage')
await act(async () => ui.setTreeOpen(relayFirst.id, false))
assert.equal(treeCollapsed(), true, 'the current stage preference must override the relay fallback')
await click(app.querySelector('.wb-relay-pill'))
assert.equal(treeCollapsed(), false, 'the relay pill should expand the tree')
assertRelayPreferences(true)
await click(app.querySelector('.wb-drawer-triggers [title="属性与动态 (Ctrl+3)"]'))
await click(app.querySelectorAll('.wb-relay-step')[1])
assert.equal(selectedRelayIds.at(-1), relaySecond.id, 'the lineage rail must route through onSelect')
await renderRelay(relaySecond)
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props', 'lineage navigation must preserve the drawer tab')
await click(app.querySelector('.wb-tree-toggle'))
assert.equal(treeCollapsed(), true)
assertRelayPreferences(false)
await click(app.querySelector('.wb-tree-toggle'))
assert.equal(treeCollapsed(), false)
assertRelayPreferences(true)
await act(async () => {
  ui.setTreeOpen(relayFirst.id, false)
  ui.setTreeOpen(relayThird.id, false)
  ui.setTreeOpen(relayFourth.id, false)
})
await click(app.querySelector('.wb-relay-pill'))
assertRelayPreferences(true)
await renderRelay(unrelatedTask)
await click(app.querySelector('.wb-tree-toggle'))
assert.equal(ui.getState().treeOpenByRoot[unrelatedTask.id], false, 'single-stage toggle should keep its original behavior')
assertRelayPreferences(true)

// 5. Dual-sidebar auto-coordination at 1280px: opening drawer temporarily collapses tree without mutating saved preference, closing drawer restores it
await setViewport(1280)
await act(async () => { ui.setTreeOpen(relayFirst.id, true) })
await renderRelay(relayFirst)
assert.equal(treeCollapsed(), false, '1280px with drawer closed: MissionTree stays open')
await click(app.querySelector('.wb-inspector-rail [title="属性与动态 (Ctrl+3)"]'))
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props', '1280px: InspectorRail opens props drawer')
assert.equal(treeCollapsed(), true, '1280px: opening drawer auto-collapses MissionTree when remaining stage < 560px')
assert.equal(ui.getState().treeOpenByRoot[relayFirst.id], true, 'auto-collapse must not overwrite saved treeOpenByRoot preference')
await click(app.querySelector('.wb-tree-toggle'))
assert.equal(treeCollapsed(), false, '1280px: manual tree toggle temporarily overrides auto-collapse while drawer stays open')
assert.equal(ui.getState().treeOpenByRoot[relayFirst.id], true, 'manual override of auto-collapse keeps saved preference intact')
await click(app.querySelector('.wb-drawer-close'))
assert.equal(activeDrawerTab(), undefined, '1280px: closing drawer succeeds')
assert.equal(treeCollapsed(), false, '1280px: closing drawer restores MissionTree')
await click(app.querySelector('.wb-inspector-rail [title="属性与动态 (Ctrl+3)"]'))
assert.equal(treeCollapsed(), true, '1280px: reopening drawer re-applies auto-collapse after override cleared on close')
await click(app.querySelector('.wb-drawer-close'))
assert.equal(treeCollapsed(), false, '1280px: closing drawer again automatically restores MissionTree')

// 6. P1 #1 & #2: co-clamping when dragging tree wide at 1280px, and overlay drawer width preservation at 980px
await act(async () => {
  localStorage.setItem('agentdeck:drawer-width', '460')
  localStorage.setItem('agentdeck:mission-tree-width', '500')
})
await setViewport(1280)
await act(async () => { ui.setTreeOpen(relayFirst.id, true) })
await renderRelay(unrelatedTask)
await renderRelay(relayFirst)
await click(app.querySelector('.wb-inspector-rail [title="属性与动态 (Ctrl+3)"]'))
await click(app.querySelector('.wb-tree-toggle'))
const treeEl = app.querySelector('.wb-mission-tree')
const drawerEl = app.querySelector('#wb-right-drawer')
const treeW = parseInt(treeEl?.style.width || '0', 10)
const drawerW = parseInt(drawerEl?.style.width || '0', 10)
assert.ok(1280 - 56 - 44 - treeW - drawerW >= 420, `1280px dual-sidebar co-clamp keeps stage >= 420px (tree=${treeW}, drawer=${drawerW})`)
await click(app.querySelector('.wb-drawer-close'))

// Overlay mode (980px): opening drawer uses overlay cap (560px), not desktop side-by-side cap (320px), and never overwrites saved preference
await setViewport(980)
await renderRelay(relayFirst)
await click(app.querySelector('.wb-inspector-rail [title="属性与动态 (Ctrl+3)"]'))
const overlayW = parseInt(app.querySelector('#wb-right-drawer')?.style.width || '0', 10)
assert.equal(overlayW, 460, `980px overlay drawer preserves preferred 460px instead of shrinking to 320px (got ${overlayW})`)
assert.equal(localStorage.getItem('agentdeck:drawer-width'), '460', 'overlay clamp must not corrupt saved drawer width preference')
await click(app.querySelector('.wb-drawer-close'))
await act(async () => {
  localStorage.removeItem('agentdeck:drawer-width')
  localStorage.removeItem('agentdeck:mission-tree-width')
})

await act(async () => { reactRoot.render(null); ui.reset() })
const autoFirst = { ...relayFirst, id: 'auto-1', issueId: 'iss_auto', title: '自动接力第一棒' }
const autoSecond = { ...autoFirst, id: 'auto-2', title: '自动接力第二棒', continuesFrom: autoFirst.id, createdAt: 2 }
const autoSelectedIds = []
const selectAutoRelay = (id) => { autoSelectedIds.push(id) }
const renderAutoRelay = async (task, tasks) => { await act(async () => reactRoot.render(h(TaskDetail, { task, tasks, onSelect: selectAutoRelay }))) }
await renderAutoRelay(autoFirst, [autoFirst])
await click(app.querySelector('.wb-drawer-triggers [title="属性与动态 (Ctrl+3)"]'))
const resolvedAutoFirst = { ...autoFirst, familyId: 'resolved-auto-family' }
await renderAutoRelay(resolvedAutoFirst, [resolvedAutoFirst, autoSecond])
assert.deepEqual(autoSelectedIds, [autoSecond.id], 'new automatic relay must route through onSelect')
await click(app.querySelector('.title-edit'))
assert.ok(app.querySelector('.title-edit-input'))
await renderAutoRelay(autoSecond, [resolvedAutoFirst, autoSecond])
assert.equal(activeDrawerTab(), 'wb-drawer-tab-props', 'automatic relay must preserve the drawer after family identity resolves')
assert.equal(app.querySelector('.title-edit-input'), null, 'switching stages must cancel renaming even within a family')

// 5. Real BoardView DOM: right-clicking root card shows 转接指定队长…, right-clicking worker sub-card hides it
const nowTs = Date.now()
const boardRootTask = { id: 'old-task', issueId: 'iss_root', title: '测试根任务', prompt: '主任务', workdir: 'D:/repo', backend: 'zcode', agentId: 'old', status: 'failed', createdAt: nowTs, endedAt: nowTs, eventCount: 0 }
const boardChildTask = { id: 'child-task', issueId: 'iss_child', parentTaskId: 'old-task', title: '派单子任务', prompt: '子单', workdir: 'D:/repo', backend: 'codex', status: 'running', createdAt: nowTs, eventCount: 0 }
window.agentdeck.issues.list = async () => [
  { id: 'iss_root', identifier: 'YOU-1', title: '测试根任务', description: '原始描述', status: 'blocked', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: nowTs, updatedAt: nowTs, taskId: 'old-task' },
  { id: 'iss_child', identifier: 'YOU-2', title: '派单子任务', description: '子单', status: 'in_progress', priority: 'none', labels: ['委派'], position: 2, createdBy: 'agent', createdAt: nowTs, updatedAt: nowTs, taskId: 'child-task', parentIssueId: 'iss_root' }
]
await act(async () => reactRoot.render(h(BoardView, { tasks: [boardRootTask, boardChildTask], onOpen() {} })))
const rootCard = app.querySelector('article[data-task-id="old-task"]')
assert.ok(rootCard, 'BoardView must render root Issue card')
await act(async () => rootCard.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })))
assert.ok([...app.querySelectorAll('.board-context-menu [role="menuitem"]')].some((m) => m.textContent?.includes('转接指定队长…')), 'BoardView root context menu must include 转接指定队长…')
const childCard = app.querySelector('article[data-task-id="child-task"]')
assert.ok(childCard, 'BoardView must render worker sub-card')
await act(async () => childCard.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 })))
assert.ok(![...app.querySelectorAll('.board-context-menu [role="menuitem"]')].some((m) => m.textContent?.includes('转接指定队长…')), 'BoardView worker sub-card context menu must NOT offer 转接指定队长…')

// 6. Old preload compatibility fallback
const savedPreview = window.agentdeck.issues.transferPreview
const savedTransfer = window.agentdeck.issues.transfer
delete window.agentdeck.issues.transferPreview
delete window.agentdeck.issues.transfer
const fallbackPreview = await issueTransferPreview('old-task')
const fallbackTransfer = await issueTransfer({ sourceTaskId: 'old-task', targetAgentId: 'new' })
assert.equal(fallbackPreview.ok, false)
assert.ok(fallbackPreview.error.includes('preload'))
assert.equal(fallbackTransfer.ok, false)
assert.ok(fallbackTransfer.error.includes('preload'))
window.agentdeck.issues.transferPreview = savedPreview
window.agentdeck.issues.transfer = savedTransfer

await act(async () => reactRoot.unmount())
dom.window.close()

// 7. App.tsx superseded historical task filter check
const appSource = await readFile(path.join(root, 'src/renderer/src/App.tsx'), 'utf8')
const filterSource = appSource.match(/const currentPublicList = (publicList\.filter\(\(item\) => \{[\s\S]*?\}\))/)?.[1]
assert.ok(filterSource)
const filterCurrent = new Function('publicList', 'issueLookup', `return ${filterSource}`)
const historical = { id: 'old', issueId: 'issue', status: 'failed' }
const current = { id: 'new', issueId: 'issue', status: 'running' }
const visible = filterCurrent([historical, current], { byId: new Map([['issue', { taskId: 'new' }]]) })
assert.deepEqual(visible, [current])
assert.equal(visible.filter((task) => task.status === 'failed').length, 0)

console.log('UI TRANSFER SMOKE PASSED')

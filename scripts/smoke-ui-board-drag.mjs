import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

// 看板四项反馈冒烟：拖拽期间空旁路列不强制展开（药丸可接收 drop、非法落点 toast）、
// 母单卡子单快捷跳转折叠项、卡片/列的 Issue 状态标记、工具栏两行簇结构。
const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent']) {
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

const noopOff = () => () => {}
const now = Date.now()
const issuesState = [
  { id: 'iss_a', identifier: 'BRD-1', title: '待办母单A', description: '', status: 'todo', priority: 'none', labels: [], position: 1, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-a' },
  { id: 'iss_b', identifier: 'BRD-2', title: '已完成单B', description: '', status: 'done', priority: 'none', labels: [], position: 2, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-b' },
  { id: 'iss_c', identifier: 'BRD-3', title: '母单C', description: '', status: 'in_progress', priority: 'none', labels: [], position: 3, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-c' },
  { id: 'iss_c1', identifier: 'BRD-4', title: '子单C1', description: '', status: 'todo', priority: 'none', labels: ['委派'], position: 4, createdBy: 'agent', createdAt: now, updatedAt: now, taskId: 'task-c1', parentIssueId: 'iss_c' },
  { id: 'iss_c2', identifier: 'BRD-5', title: '孙单C2', description: '', status: 'done', priority: 'none', labels: ['委派'], position: 5, createdBy: 'agent', createdAt: now, updatedAt: now, taskId: 'task-c2', parentIssueId: 'iss_c1' }
]
const tasksState = [
  { id: 'task-a', issueId: 'iss_a', title: '待办母单A', prompt: 'a', workdir: 'D:/repo', backend: 'zcode', status: 'queued', createdAt: now, eventCount: 0 },
  { id: 'task-b', issueId: 'iss_b', title: '已完成单B', prompt: 'b', workdir: 'D:/repo', backend: 'codex', status: 'done', createdAt: now, endedAt: now, eventCount: 0 },
  { id: 'task-c', issueId: 'iss_c', title: '母单C', prompt: 'c', workdir: 'D:/repo', backend: 'zcode', status: 'running', createdAt: now, eventCount: 0 },
  { id: 'task-c1', issueId: 'iss_c1', parentTaskId: 'task-c', title: '子单C1', prompt: 'c1', workdir: 'D:/repo', backend: 'codex', status: 'queued', createdAt: now, eventCount: 0 },
  { id: 'task-c2', issueId: 'iss_c2', parentTaskId: 'task-c1', title: '孙单C2', prompt: 'c2', workdir: 'D:/repo', backend: 'agy', status: 'done', createdAt: now, endedAt: now, eventCount: 0 }
]
let updateCalls = []
let openCalls = []

window.agentdeck = {
  platform: 'win32',
  sidecar: { status: async () => ({ status: 'ready' }), onStatus: noopOff },
  agents: { list: async () => [{ id: 'ag1', name: '队长', backend: 'zcode', role: '领队', color: '#3b82f6' }] },
  skills: { list: async () => ({ skills: [] }) },
  goals: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  meetings: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  councils: { list: async () => [], onUpdated: noopOff, onDeleted: noopOff },
  tasks: {
    list: async () => tasksState,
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
    list: async () => issuesState.map((issue) => ({ ...issue })),
    get: async (id) => issuesState.find((issue) => issue.id === id) ?? null,
    runs: async () => [],
    comments: async () => [],
    onUpdated: noopOff,
    update: async (id, patch) => {
      updateCalls.push({ id, patch })
      const issue = issuesState.find((item) => item.id === id)
      if (!issue) return null
      Object.assign(issue, patch, { updatedAt: Date.now() })
      return { ...issue }
    }
  }
}

const outfile = path.join(root, 'out', 'smoke-ui-board-drag.cjs')
await build({
  stdin: {
    contents: `
      export { BoardView } from './src/renderer/src/components/BoardView'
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
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  logLevel: 'silent'
})

const { BoardView, ui } = await import(pathToFileURL(outfile).href)
const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act, createElement: h } = React

const app = document.getElementById('app')
const reactRoot = createRoot(app)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const query = (selector) => app.querySelector(selector)
const all = (selector) => [...app.querySelectorAll(selector)]

// 拖拽事件派发：jsdom 无 DataTransfer，用共享 stub 模拟一次拖拽手势（dragstart→dragover→drop→dragend）
const makeDrag = async (sourceEl) => {
  const store = new Map()
  const dt = {
    setData: (key, value) => store.set(key, value),
    getData: (key) => store.get(key) ?? '',
    dropEffect: 'move',
    effectAllowed: 'move'
  }
  const fire = async (el, type) => {
    const event = new window.Event(type, { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: dt })
    await act(async () => { el.dispatchEvent(event); await sleep(15) })
    return event
  }
  await fire(sourceEl, 'dragstart')
  return { fire, end: () => fire(sourceEl, 'dragend') }
}

await act(async () => {
  reactRoot.render(h(BoardView, {
    tasks: tasksState,
    onOpen: (id) => openCalls.push(id),
    onCreate: () => {}
  }))
  await sleep(80)
})

// 0. 基线：todo/in_progress/in_review/done 四列，backlog/blocked/cancelled 折叠为药丸
assert.equal(all('.board-col').length, 4, 'baseline: 4 main columns render')
assert.equal(all('.board-side-pill').length, 3, 'baseline: 3 collapsed side pills render')
const cardA = query('article[data-task-id="task-a"]')
const cardB = query('article[data-task-id="task-b"]')
assert.ok(cardA && cardB, 'root cards render')

// (c) 卡片/列携带与 Issue 状态对应的类名与 data 属性
assert.equal(cardA.dataset.issueStatus, 'todo', 'card carries data-issue-status')
assert.ok(cardA.className.includes('iss-todo'), 'card carries iss-* status class')
assert.ok(cardB.dataset.issueStatus === 'done' && cardB.className.includes('iss-done'), 'done card marked')
assert.ok(query('.board-col[data-col-status="todo"]') && query('.board-col[data-col-status="done"]'), 'columns carry data-col-status')
const statusBadgeA = cardA.querySelector('.board-status-badge')
assert.ok(statusBadgeA?.textContent.includes('待办'), 'status badge shows Issue status label')

// (3) 母单卡折叠项：默认收起，展开后按行列出全部后代（含 L 层级标记）
const parentCard = query('article[data-task-id="task-c"]')
assert.ok(parentCard, 'parent card renders')
const workersBox = parentCard.querySelector('.board-workers')
assert.ok(workersBox, 'parent card exposes child collapsible')
assert.equal(parentCard.querySelectorAll('.board-child-list').length, 0, 'child list collapsed by default')
assert.ok(workersBox.querySelector('.board-workers-toggle')?.textContent.includes('子单 2'), 'toggle shows descendant count')
await act(async () => { workersBox.querySelector('.board-workers-toggle').click(); await sleep(15) })
const childRows = parentCard.querySelectorAll('.board-child-row')
assert.equal(childRows.length, 2, 'expanded list shows all descendants (child + grandchild)')
assert.ok(childRows[0].dataset.childTaskId === 'task-c1' && childRows[0].textContent.includes('子单C1'), 'first row is L1 child')
assert.ok(childRows[0].querySelector('.dot.board-col-dot-todo'), 'child row dot carries issue-status color class')
assert.ok(childRows[1].querySelector('.board-child-tier')?.textContent === 'L2', 'grandchild row shows L2 tier marker')
assert.ok(childRows[1].querySelector('.dot.board-col-dot-done'), 'grandchild row dot carries done color class')
assert.ok(childRows[0].querySelector('.board-child-backend')?.textContent === 'codex', 'child row shows backend badge')
assert.ok(childRows[0].querySelector('.board-child-run')?.textContent.includes('排队中'), 'child row shows run-state badge')

// 折叠项行点击：onOpen 直达子单，且不触发母单打开
await act(async () => { childRows[0].click(); await sleep(15) })
assert.ok(openCalls.includes('task-c1'), 'row click opens the child task')
assert.ok(!openCalls.includes('task-c'), 'row click must NOT open the parent card')

// 折叠项上按下并拖动：不得拖起整张母单卡
const dragGuardEvent = new window.Event('dragstart', { bubbles: true, cancelable: true })
Object.defineProperty(dragGuardEvent, 'dataTransfer', { value: { setData() {}, getData: () => '', dropEffect: 'move', effectAllowed: 'move' } })
await act(async () => { workersBox.dispatchEvent(dragGuardEvent); await sleep(15) })
assert.ok(dragGuardEvent.defaultPrevented, 'dragstart on collapsible must be prevented')
assert.ok(!parentCard.className.includes('is-dragging'), 'collapsible drag must not lift the parent card')

// (a) 拖拽期间：折叠旁路列不强制展开，布局不动（修复前会从 4 列膨胀为 7 列导致整体横移）
const dragA = await makeDrag(cardA)
assert.equal(all('.board-col').length, 4, 'dragging must NOT expand collapsed side columns')
assert.equal(all('.board-side-pill').length, 3, 'pills stay available as drop targets during drag')
assert.ok(cardA.className.includes('is-dragging'), 'source card shows dragging state')

// 药丸接收合法 drop：dragover preventDefault + 高亮，drop 调用 move
const backlogPill = query('.board-side-pill[data-pill-status="backlog"]')
assert.ok(backlogPill, 'backlog pill exists')
await dragA.fire(backlogPill, 'dragenter')
const overEvent = await dragA.fire(backlogPill, 'dragover')
assert.ok(overEvent.defaultPrevented, 'legal pill dragover must preventDefault (drop allowed)')
assert.ok(backlogPill.className.includes('is-drag-target'), 'legal pill highlights as drag target')
const todoColumn = query('.board-col[data-col-status="todo"]')
assert.ok(todoColumn.className.includes('is-drag-target') === false, 'previous column highlight cleared when hovering pill')
await dragA.fire(backlogPill, 'drop')
assert.deepEqual(updateCalls, [{ id: 'iss_a', patch: { status: 'backlog' } }], 'pill drop calls move() → issues.update')
// drop 后卡片已移列（换父容器重建节点），dragend 派发到当前节点
const cardAAfter = query('article[data-task-id="task-a"]')
await dragA.fire(cardAAfter, 'dragend')
assert.ok(!cardAAfter.className.includes('is-dragging'), 'dragend clears dragging state')

// 卡片移入后 backlog 列自然展开（有任务时自动显示），药丸只剩 2 个
assert.equal(all('.board-side-pill').length, 2, 'non-empty backlog column expands, pills shrink to 2')

// 非法落点不静默（药丸）：done 卡拖到 blocked 药丸 → 不 preventDefault、样式示警，dragend 补 toast 原因
// （非法目标 dragover 未 preventDefault，真实浏览器不会触发 drop，故此处不派发 drop）
const toastBefore = ui.getState().toasts.length
const blockedPill = query('.board-side-pill[data-pill-status="blocked"]')
assert.ok(blockedPill, 'blocked pill exists')
const dragB = await makeDrag(query('article[data-task-id="task-b"]'))
await dragB.fire(blockedPill, 'dragenter')
const pillIllegalOver = await dragB.fire(blockedPill, 'dragover')
assert.ok(!pillIllegalOver.defaultPrevented, 'illegal pill dragover must NOT preventDefault')
assert.ok(blockedPill.className.includes('is-illegal-target'), 'illegal pill shows illegal style')
await dragB.end()
const newToasts = ui.getState().toasts.slice(toastBefore)
assert.ok(newToasts.some((toast) => toast.kind === 'error' && toast.text.includes('已完成的 Issue 只能重开为「审查中」')), `illegal drop must toast the reason, got: ${JSON.stringify(newToasts.map((toast) => toast.text))}`)

// 非法落点不静默（列）：done 卡拖向 in_progress 列，dragend 补报
const inProgressColumn = query('.board-col[data-col-status="in_progress"]')
assert.ok(inProgressColumn, 'in_progress column exists')
const dragB2 = await makeDrag(query('article[data-task-id="task-b"]'))
await dragB2.fire(inProgressColumn, 'dragenter')
const colIllegalOver = await dragB2.fire(inProgressColumn, 'dragover')
assert.ok(!colIllegalOver.defaultPrevented, 'illegal column dragover must NOT preventDefault')
assert.ok(inProgressColumn.className.includes('is-illegal-target'), 'illegal column shows illegal style')
await dragB2.end()
assert.ok(ui.getState().toasts.slice(toastBefore).some((toast) => toast.text.includes('已完成的 Issue 只能重开为「审查中」')), 'column illegal hover also toasts on dragend')

// 非法落点第二例：backlog 卡拖向 in_review 列（backlog 只能去 todo/cancelled），报具体流转错误
const cardA2 = query('article[data-task-id="task-a"]')
const reviewColumn = query('.board-col[data-col-status="in_review"]')
const dragA2 = await makeDrag(cardA2)
await dragA2.fire(reviewColumn, 'dragenter')
const illegalReviewOver = await dragA2.fire(reviewColumn, 'dragover')
assert.ok(!illegalReviewOver.defaultPrevented, 'backlog→in_review dragover must NOT preventDefault')
assert.ok(reviewColumn.className.includes('is-illegal-target'), 'in_review column marked illegal for backlog card')
const toastBefore2 = ui.getState().toasts.length
await dragA2.end()
const newToasts2 = ui.getState().toasts.slice(toastBefore2)
assert.ok(newToasts2.some((toast) => toast.kind === 'error' && toast.text.includes('无效的 Issue 状态流转：backlog -> in_review')), 'dragend toasts validateIssueMove reason')

// 合法列 drop 仍然工作：backlog 卡 → todo 列
const dragA3 = await makeDrag(query('article[data-task-id="task-a"]'))
const todoCol = query('.board-col[data-col-status="todo"]')
await dragA3.fire(todoCol, 'dragenter')
const legalColOver = await dragA3.fire(todoCol, 'dragover')
assert.ok(legalColOver.defaultPrevented, 'legal column dragover must preventDefault')
assert.ok(todoCol.className.includes('is-drag-target'), 'legal column highlights')
assert.ok(!todoCol.className.includes('is-illegal-target'), 'legal column not marked illegal')
await dragA3.fire(todoCol, 'drop')
const lastUpdate = updateCalls[updateCalls.length - 1]
assert.deepEqual(lastUpdate, { id: 'iss_a', patch: { status: 'todo' } }, 'legal column drop moves the card')
await dragA3.end()

// (4) 工具栏两行簇结构：日期导航/药丸/新建在行 1 右簇；重置在行 2 筛选簇末尾
const nav = query('.board-day-nav')
const createBtn = query('.board-create-btn')
assert.ok(nav?.closest('.board-row1-right'), 'day nav lives in row-1 right cluster')
assert.ok(createBtn?.closest('.board-row1-right'), 'create button lives in row-1 right cluster')
assert.ok(query('.board-side-pills')?.closest('.board-row1-right'), 'side pills live in row-1 right cluster')
// 重置显示条件不变：默认（今天 + 无筛选）不显示
assert.equal(query('.board-filter-reset'), null, 'reset hidden by default (today, no filters)')
await act(async () => {
  const select = query('.board-day-nav-select')
  select.value = 'active'
  select.dispatchEvent(new window.Event('change', { bubbles: true }))
  await sleep(20)
})
const resetBtn = query('.board-filter-reset')
assert.ok(resetBtn, 'reset appears when timeScope != today')
assert.ok(resetBtn.closest('.board-type-right'), 'reset lives at the end of row-2 filter cluster')
const typeRightChildren = [...resetBtn.closest('.board-type-right').children]
assert.equal(typeRightChildren[typeRightChildren.length - 1], resetBtn, 'reset is the last control of the filter cluster')
const row1 = query('.board-toolbar-count').closest('.board-toolbar-row1')
const row1Kids = [...row1.children].map((el) => el.className.split(' ')[0])
assert.equal(row1Kids[row1Kids.length - 1], 'board-row1-right', 'row-1 right cluster is the last child')
assert.equal(row1Kids[0], 'board-toolbar-count', 'row-1 starts with the card count')
assert.ok(row1Kids.includes('issues-scopes') && row1Kids.indexOf('issues-search') < row1Kids.indexOf('board-row1-right'), 'row-1 left cluster keeps count → scopes → search order')

await act(async () => reactRoot.unmount())
dom.window.close()

console.log('BOARD DRAG/COLLAPSE/STATUS/TOOLBAR SMOKE PASSED')

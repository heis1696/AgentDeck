import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

// 看板六项反馈冒烟：拖拽期间空旁路列不强制展开（药丸可接收 drop、非法落点 toast）、
// 母单卡子单快捷跳转折叠项、卡片/列的 Issue 状态标记，重构后的工具栏两行簇结构
// （唯一时间范围分段器 + 纯单日日期导航 + 上下文空态引导横幅），
// 以及多维组合筛选（优先级/队员/后端/工作区/标签/仅置顶：置顶条、列计数、母单子单列表同一口径）、
// 卡片配色三模式循环（类型/优先级/素色）与长期偏好持久化。
const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'CustomEvent', 'localStorage', 'sessionStorage']) {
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
const DAY = 86_400_000
const todayFloor = new Date(now).setHours(0, 0, 0, 0)
const issuesState = [
  { id: 'iss_a', identifier: 'BRD-1', title: '待办母单A', description: '', status: 'todo', priority: 'high', labels: ['前端'], position: 1, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-a' },
  { id: 'iss_b', identifier: 'BRD-2', title: '已完成单B', description: '', status: 'done', priority: 'urgent', labels: ['导出'], position: 2, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-b', pinned: true, pinNote: '等验收' },
  { id: 'iss_c', identifier: 'BRD-3', title: '母单C', description: '', status: 'in_progress', priority: 'medium', labels: [], position: 3, createdBy: 'user', createdAt: now, updatedAt: now, taskId: 'task-c' },
  { id: 'iss_c1', identifier: 'BRD-4', title: '子单C1', description: '', status: 'todo', priority: 'low', labels: ['委派'], position: 4, createdBy: 'agent', createdAt: now, updatedAt: now, taskId: 'task-c1', parentIssueId: 'iss_c' },
  { id: 'iss_c2', identifier: 'BRD-5', title: '孙单C2', description: '', status: 'done', priority: 'none', labels: ['委派', '历史'], position: 5, createdBy: 'agent', createdAt: now, updatedAt: now, taskId: 'task-c2', parentIssueId: 'iss_c1' }
]
const tasksState = [
  { id: 'task-a', issueId: 'iss_a', title: '待办母单A', prompt: 'a', workdir: 'D:/repo', backend: 'zcode', agentId: 'ag1', status: 'queued', createdAt: now, eventCount: 0 },
  { id: 'task-b', issueId: 'iss_b', title: '已完成单B', prompt: 'b', workdir: 'D:/other', backend: 'codex', status: 'done', createdAt: now, endedAt: now, eventCount: 0 },
  { id: 'task-c', issueId: 'iss_c', title: '母单C', prompt: 'c', workdir: 'D:/repo', backend: 'zcode', agentId: 'ag1', status: 'running', createdAt: now, eventCount: 0 },
  { id: 'task-c1', issueId: 'iss_c1', parentTaskId: 'task-c', title: '子单C1', prompt: 'c1', workdir: 'D:/other', backend: 'codex', agentId: 'ag2', status: 'queued', createdAt: now, eventCount: 0 },
  { id: 'task-c2', issueId: 'iss_c2', parentTaskId: 'task-c1', title: '孙单C2', prompt: 'c2', workdir: 'D:/repo', backend: 'agy', status: 'done', createdAt: now, endedAt: now, eventCount: 0 }
]
const appliedBranch = 'agentdeck/already-applied'
tasksState.find(t => t.id === 'task-b').integration = {
  mode: 'fallback_dirty', targetBranch: 'main', pendingBranches: [appliedBranch, 'agentdeck/conflict'],
  workspaceApplied: { [appliedBranch]: {
    targetBranch: 'main', targetSha: 'a'.repeat(40), sourceSha: 'b'.repeat(40), snapshotSha: 'b'.repeat(40), baseSha: 'c'.repeat(40)
  } }
}
let updateCalls = []
let openCalls = []

window.agentdeck = {
  platform: 'win32',
  sidecar: { status: async () => ({ status: 'ready' }), onStatus: noopOff },
  agents: { list: async () => [{ id: 'ag1', name: '队长', backend: 'zcode', role: '领队', color: '#3b82f6' }, { id: 'ag2', name: '星禾', backend: 'codex', role: '队员', color: '#5dd8b4' }], onUpdated: noopOff },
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
assert.equal(cardB.querySelector('.badge-parked')?.textContent, '待合入 1')
assert.equal(cardB.querySelector('.badge-parked')?.title, 'agentdeck/conflict')
assert.match(cardB.textContent, /已应用，未提交 1/)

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

// (4a) 默认落「今天」：时间范围切换入口只剩左侧分段器，重置默认隐藏
const scopeButtons = () => all('.issues-scopes button')
const scopeTab = (scope) => query(`.issues-scopes button[data-scope="${scope}"]`)
assert.deepEqual(scopeButtons().map((btn) => btn.dataset.scope), ['active', 'today', '7d', 'all'], 'scope segment exposes exactly the 4 range tabs')
assert.ok(scopeButtons().every((btn) => (btn.getAttribute('title') ?? '').trim().length > 0), 'every range tab carries a plain-language title')
assert.ok(scopeTab('today').classList.contains('active'), 'board opens on the today tab')
assert.equal(query('.board-filter-reset'), null, 'reset hidden by default (today, no filters)')
assert.equal(query('.board-toolbar-count span').textContent, '5 卡片', 'count capsule shows a single total when nothing is filtered')

// (4b) 右侧日期导航彻底解耦：只列具体日期，不再重复 4 个范围选项
const daySelect = () => query('.board-day-nav-select')
const dayOptionValues = () => [...daySelect().querySelectorAll('option')].map((option) => option.value)
assert.ok(!dayOptionValues().some((value) => ['active', 'today', '7d', 'all'].includes(value)), 'date select no longer duplicates the 4 range options')
assert.ok(dayOptionValues().every((value) => value === '' || /^\d+$/.test(value)), 'date select only lists concrete day floors')
assert.equal(daySelect().value, String(todayFloor), 'today tab pins the date select to today')
assert.equal(daySelect().classList.contains('is-placeholder'), false, 'today pin is not a placeholder state')
assert.match(daySelect().selectedOptions[0].textContent, /^今天·.* · 5张$/, 'today option shows the day label plus its own card count')
assert.equal(query('.board-day-nav button[aria-label="前一天"]').disabled, false, 'prev-day stays available')
assert.equal(query('.board-day-nav button[aria-label="后一天"]').disabled, true, 'next-day is disabled while today is the newest day')

// (4c) 切到「活跃」：重置出现在第 2 行筛选簇末尾，日期导航退化为「按日查看…」占位
await act(async () => { scopeTab('active').click(); await sleep(20) })
assert.ok(scopeTab('active').classList.contains('active'), 'active tab becomes the selected range')
assert.equal(scopeTab('today').classList.contains('active'), false, 'today tab releases its selection')
const resetBtn = query('.board-filter-reset')
assert.ok(resetBtn?.closest('.board-type-right'), 'reset appears in the row-2 filter cluster')
const typeRightKids = [...resetBtn.closest('.board-type-right').children]
assert.ok(typeRightKids[typeRightKids.length - 1] === resetBtn, 'reset is the last control of the filter cluster')
assert.ok(daySelect().classList.contains('is-placeholder'), 'a range scope degrades the date select to a placeholder')
assert.equal(daySelect().value, '', 'a range scope leaves the date select empty')
assert.equal(dayOptionValues().filter((value) => value === '').length, 1, 'exactly one placeholder option in range mode')
assert.equal(all('.board-empty-banner').length, 0, 'a non-empty range renders no empty banner')

// (4d) ‹ 从范围态一律从今天往回退一天：空日期不回落、不空白，横幅与列空态都说真话
const yesterdayFloor = todayFloor - DAY
await act(async () => { query('.board-day-nav button[aria-label="前一天"]').click(); await sleep(20) })
assert.ok(query('.board-day-nav').classList.contains('is-active'), 'stepping into a single day lights up the day nav')
assert.equal(scopeTab('active').classList.contains('active'), false, 'single-day mode adds no extra range tab')
assert.equal(daySelect().value, String(yesterdayFloor), 'select value tracks the stepped day instead of falling back')
const yesterdayOption = [...daySelect().querySelectorAll('option')].find((option) => option.value === String(yesterdayFloor))
assert.ok(yesterdayOption, 'yesterday keeps a matching option even when that day has zero cards')
assert.equal(yesterdayOption.selected, true, 'yesterday option is really the selected one (no silent fallback to the first item)')
assert.match(yesterdayOption.textContent, / · 0张$/, 'per-day count is honest about the empty day')
const emptyBanner = query('.board-empty-banner')
assert.ok(emptyBanner, 'an empty day renders the contextual banner')
assert.match(emptyBanner.textContent, /没有 Issue/, 'banner names the empty day instead of pretending the board is gone')
assert.ok(emptyBanner.querySelectorAll('.board-empty-action').length >= 2, 'banner offers concrete next steps')
assert.equal(query('.board-col .empty-state strong')?.textContent, '这一天没有 Issue', 'column empty state tells the truth for an empty day')

// (4e) › 回到今天自动归位「今天」，重置随之消失
await act(async () => { query('.board-day-nav button[aria-label="后一天"]').click(); await sleep(20) })
assert.ok(scopeTab('today').classList.contains('active'), 'stepping past today snaps back to the today tab')
assert.equal(query('.board-day-nav').classList.contains('is-active'), false, 'day nav drops its single-day highlight')
assert.equal(query('.board-filter-reset'), null, 'reset disappears once back on today with no filters')
assert.equal(all('.board-empty-banner').length, 0, 'empty banner disappears once cards are back')
assert.equal(daySelect().value, String(todayFloor), 'date select shows today again')
assert.equal(all('.board-card').length, 5, 'today scope restores every card updated today')

const row1 = query('.board-toolbar-count').closest('.board-toolbar-row1')
const row1Kids = [...row1.children].map((el) => el.className.split(' ')[0])
assert.equal(row1Kids[row1Kids.length - 1], 'board-row1-right', 'row-1 right cluster is the last child')
assert.equal(row1Kids[0], 'board-toolbar-count', 'row-1 starts with the card count')
assert.ok(row1Kids.includes('issues-scopes') && row1Kids.indexOf('issues-search') < row1Kids.indexOf('board-row1-right'), 'row-1 left cluster keeps count → scopes → search order')

// (4f) 第 2 行去重：不再有状态下拉/来源下拉，只剩两个胶囊开关 + 重置
assert.equal(query('.issues-status-select'), null, 'the redundant status/source selects are gone from the board toolbar')
assert.ok(query('[data-filter-root-only]')?.classList.contains('board-toggle-chip'), 'root-only is a toggle chip')
assert.ok(query('.board-related-toggle')?.classList.contains('board-toggle-chip'), 'related highlight shares the same toggle-chip language')

// (5) 多维组合筛选：优先级/队员/后端/工作区/标签/仅置顶 AND 组合；置顶条、列计数、母单子单列表同一口径
const advRow = () => query('[data-adv-filters]')
const advSelect = (dim) => advRow()?.querySelector(`select[data-filter-dim="${dim}"]`)
const setSelect = async (dim, value) => {
  const select = advSelect(dim)
  assert.ok(select, `dimension select ${dim} exists`)
  select.value = value
  await act(async () => { select.dispatchEvent(new window.Event('change', { bubbles: true })); await sleep(15) })
}
const cardIds = () => all('.board-card').map((card) => card.dataset.taskId)

assert.ok(advRow(), 'advanced filter row renders by default (not collapsed)')
assert.ok(advSelect('priority'), 'priority dimension select exists')
assert.ok(advSelect('agentId'), 'agent dimension select exists (fixture has registered agents)')
assert.ok(advSelect('backend'), 'backend dimension select exists (3 distinct backends)')
assert.ok(advSelect('workdir'), 'workspace dimension select exists (2 distinct workdirs)')
assert.ok(advSelect('label'), 'label dimension select exists (fixture carries labels)')
assert.ok(query('[data-filter-pinned-only]'), 'pinned-only chip exists')
assert.equal(query('[data-filter-clear]'), null, 'row clear button hidden while no adv filter is active')
assert.ok([...advSelect('agentId').options].some((option) => option.textContent === '队长'), 'agent options resolve registered names')
assert.ok([...advSelect('agentId').options].some((option) => option.value === ''), 'unassigned-agent option exists')

// (5a) 优先级=高：只剩主单A；置顶条同一口径 → 紧急置顶卡被筛出置顶条；列计数跟随
await setSelect('priority', 'high')
assert.deepEqual(cardIds(), ['task-a'], 'priority=high leaves only the high card')
assert.equal(query('.board-toolbar-count span').textContent, '1 / 5 卡片', 'count capsule shows filtered / total')
assert.equal(all('.board-pin-item').length, 0, 'pinned urgent card is filtered out of the pinned strip (same predicate)')
assert.equal(query('.board-col[data-col-status="todo"] .board-col-count').textContent, '1', 'column count follows the filter')
assert.ok(advSelect('priority').className.includes('is-set'), 'active dimension select lights up')
assert.ok(query('[data-filter-clear]'), 'row clear button appears once a dimension is active')

// (5b) 与工作区 AND 组合 → 0 卡 → 空态横幅给出「清除筛选」一键重置
await setSelect('workdir', 'D:/other')
assert.equal(cardIds().length, 0, 'priority=high AND workdir=D:/other matches nothing')
const noMatchBanner = query('.board-empty-banner')
assert.ok(noMatchBanner, 'no-match state renders the banner')
assert.match(noMatchBanner.textContent, /没有匹配的卡片/, 'banner names the no-match cause')
await act(async () => {
  [...noMatchBanner.querySelectorAll('.board-empty-action')].find((button) => button.textContent.includes('清除筛选')).click()
  await sleep(15)
})
assert.equal(cardIds().length, 5, 'banner clear-filter resets the card filters')
assert.equal(advSelect('priority').value, 'all', 'priority select back to 全部 after banner reset')
assert.equal(advSelect('workdir').value, 'all', 'workdir select back to 全部 after banner reset')
assert.equal(all('.board-pin-item').length, 1, 'pinned strip restored after reset')

// (5c) 工作区=D:/repo：母单C仍可见，但其子单列表同口径收窄（另一工作区的子单不再泄露）
await setSelect('workdir', 'D:/repo')
assert.deepEqual(cardIds().sort(), ['task-a', 'task-c', 'task-c2'], 'workdir=D:/repo keeps repo-side cards')
assert.equal(all('.board-pin-item').length, 0, 'pinned card on the other workspace is filtered out of the strip')
const parentWorkers = query('article[data-task-id="task-c"] .board-workers')
assert.ok(parentWorkers, 'parent C still renders its collapsible')
assert.match(parentWorkers.querySelector('.board-workers-toggle').textContent, /子单 1 \/ 2/, 'toggle shows visible/total children under filter')
// 上一段测试已把 task-c 的子单列表展开：这里直接断言收窄后的行（再点击会把它收起）
const filteredRows = query('article[data-task-id="task-c"]').querySelectorAll('.board-child-row')
assert.equal(filteredRows.length, 1, 'child list hides the filtered-out child (no leak)')
assert.equal(filteredRows[0].dataset.childTaskId, 'task-c2', 'remaining row is the matching child')
await act(async () => { query('[data-filter-clear]').click(); await sleep(15) })

// (5d) 队员=星禾(ag2) → 只剩委派子单C1（队员按稳定 agentId 匹配）
await setSelect('agentId', 'ag2')
assert.deepEqual(cardIds(), ['task-c1'], 'agent=ag2 keeps only the delegated child')
await act(async () => { query('[data-filter-clear]').click(); await sleep(15) })

// (5e) 标签 × 仅置顶：交集为真则保留，交集为空则给空态
await setSelect('label', '导出')
assert.deepEqual(cardIds(), ['task-b'], 'label=导出 keeps only card B')
const pinnedChip = query('[data-filter-pinned-only]')
await act(async () => { pinnedChip.click(); await sleep(15) })
assert.ok(pinnedChip.className.includes('is-on'), 'pinned-only chip lights up')
assert.deepEqual(cardIds(), ['task-b'], 'label ∩ pinned still keeps card B (it is pinned)')
await setSelect('label', '前端')
assert.equal(cardIds().length, 0, 'label=前端 ∩ pinned matches nothing (B is not so labeled)')
await act(async () => { pinnedChip.click(); await sleep(15) })
await act(async () => { query('[data-filter-clear]').click(); await sleep(15) })
assert.equal(cardIds().length, 5, 'row clear restores the full board')

// (5f) 筛选区收起：行消失、按钮徽标计数生效条件、title 摘要条件；再展开条件保留
await setSelect('workdir', 'D:/other')
const advToggle = query('[data-filter-toggle]')
assert.equal(advToggle.querySelector('.board-filter-count').textContent, '1', 'toggle badge counts active conditions')
await act(async () => { advToggle.click(); await sleep(15) })
assert.equal(query('[data-adv-filters]'), null, 'collapse hides the adv row')
assert.ok(advToggle.querySelector('.board-filter-count'), 'badge survives collapse')
assert.ok(advToggle.title.includes('工作区'), 'collapsed toggle title summarizes the active condition')
await act(async () => { advToggle.click(); await sleep(15) })
assert.ok(advRow(), 're-expand restores the adv row')
assert.equal(advSelect('workdir').value, 'D:/other', 'selection survives collapse/expand')
await act(async () => { query('[data-filter-clear]').click(); await sleep(15) })
assert.ok(advToggle.querySelector('.board-filter-count') === null, 'badge disappears once no condition is active')

// (6) 多色卡：type → priority → plain 循环；data-card-color 营到列容器；卡片恒带 prio-* 类
const boardEl = () => query('.issue-board')
assert.equal(boardEl().dataset.cardColor, 'type', 'default color mode is by-type')
const colorBtn = query('[data-color-cycle]')
assert.match(colorBtn.textContent, /多色卡 · 按类型/, 'cycle button names the current mode')
await act(async () => { colorBtn.click(); await sleep(15) })
assert.equal(boardEl().dataset.cardColor, 'priority', 'first click switches to priority mode')
assert.match(colorBtn.textContent, /多色卡 · 按优先级/, 'button label follows the mode')
assert.ok(query('article[data-task-id="task-a"]').className.includes('prio-high'), 'cards carry prio-* class for priority tinting')
await act(async () => { colorBtn.click(); await sleep(15) })
assert.equal(boardEl().dataset.cardColor, 'plain', 'second click switches to plain mode')
assert.match(colorBtn.textContent, /素色卡/, 'plain mode labeled')
await act(async () => { colorBtn.click(); await sleep(15) })
assert.equal(boardEl().dataset.cardColor, 'type', 'third click wraps back to type mode')
await act(async () => { colorBtn.click(); await sleep(15) })
await act(async () => { colorBtn.click(); await sleep(15) })
assert.equal(boardEl().dataset.cardColor, 'plain', 'ends on plain for the persistence check')

// (7) 筛选生效时拖动回归：priority=high 只剩主单A，仍可拖入 backlog 药丸并落位
await setSelect('priority', 'high')
assert.deepEqual(cardIds(), ['task-a'], 'filtered to the high card before drag')
const dragFiltered = await makeDrag(query('article[data-task-id="task-a"]'))
const backlogPill2 = query('.board-side-pill[data-pill-status="backlog"]')
await dragFiltered.fire(backlogPill2, 'dragenter')
const filteredOver = await dragFiltered.fire(backlogPill2, 'dragover')
assert.ok(filteredOver.defaultPrevented, 'drag still works under active filters (legal pill accepts)')
await dragFiltered.fire(backlogPill2, 'drop')
assert.deepEqual(updateCalls[updateCalls.length - 1], { id: 'iss_a', patch: { status: 'backlog' } }, 'filtered drop still calls move()')
await dragFiltered.fire(query('article[data-task-id="task-a"]'), 'dragend')
assert.deepEqual(cardIds(), ['task-a'], 'card stays visible after move (status move does not change its filter match)')

// 工具栏「重置」：多维条件与时间范围一起归零，按钮随之消失
const resetBtn2 = query('.board-filter-reset')
assert.ok(resetBtn2, 'toolbar reset appears while filters are active')
await act(async () => { resetBtn2.click(); await sleep(15) })
assert.equal(advSelect('priority').value, 'all', 'toolbar reset also clears adv dims')
assert.equal(cardIds().length, 5, 'toolbar reset restores the full board')
assert.equal(query('.board-filter-reset'), null, 'reset hides once everything is back to default')

// (8) 偏好持久化：素色卡 + 筛选区收起态 → 重挂载后依然生效（localStorage 偏好）
await act(async () => { query('[data-filter-toggle]').click(); await sleep(15) })
assert.equal(query('[data-adv-filters]'), null, 'adv row collapsed before remount')
await act(async () => reactRoot.unmount())
// A stale initial roster must not overwrite an update received while loading.
let finishRoster, publishRoster
window.agentdeck.agents.list = () => new Promise(resolve => { finishRoster = resolve })
window.agentdeck.agents.onUpdated = cb => { publishRoster = cb; return () => { publishRoster = undefined } }
const reactRoot2 = createRoot(app)
await act(async () => {
  reactRoot2.render(h(BoardView, { tasks: tasksState, onOpen: (id) => openCalls.push(id), onCreate: () => {} }))
  await sleep(80)
})
assert.equal(query('.issue-board').dataset.cardColor, 'plain', 'color mode preference survives remount')
assert.equal(query('[data-adv-filters]'), null, 'collapsed filter area survives remount')
assert.ok(query('[data-filter-toggle]'), 'filter toggle stays available after remount')
const agentNames = () => all('.board-agent-name').map(node => node.textContent)
assert.ok(agentNames().includes('ag1'), 'show stable id while the roster is loading')
await act(async () => publishRoster([{ id: 'ag1', name: '新版名称' }]))
await act(async () => finishRoster([{ id: 'ag1', name: '旧版名称' }]))
assert.ok(agentNames().includes('新版名称'), 'newer agent roster wins over late initial response')

await act(async () => reactRoot2.unmount())
assert.equal(publishRoster, undefined, 'roster listener disposed on unmount')
dom.window.close()

console.log('BOARD DRAG/COLLAPSE/STATUS/TOOLBAR/FILTER/COLOR SMOKE PASSED')

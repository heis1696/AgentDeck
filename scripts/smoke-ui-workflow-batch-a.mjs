import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = () => ({ matches: false, media: '', onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
window.Element.prototype.getClientRects = function () { return [{ x: 0, y: 0, width: 240, height: 28, top: 0, left: 0, right: 240, bottom: 28 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

const outfile = path.join(root, 'out', 'smoke-ui-workflow-batch-a.cjs')
const shikiStub = path.join(root, 'scripts', 'fixtures', 'shiki-stub.ts')
await build({
  entryPoints: [path.join(root, 'scripts', 'fixtures', 'ui-batch-a-harness.tsx')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [
    { name: 'stub-shiki', setup(build) { build.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: shikiStub })) } }
  ],
  logLevel: 'silent'
})

const { act, createElement, createRoot, App, ui, getDraftBridge } = await import(pathToFileURL(outfile).href)
const bridge = getDraftBridge()
const container = document.getElementById('app')
const DAY = 86_400_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const active = () => document.activeElement
const query = (selector) => container.querySelector(selector)
const all = (selector) => [...container.querySelectorAll(selector)]
const click = (node) => act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20) })
const input = async (node, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(node instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await sleep(20)
})
const key = (node, value, options = {}) => act(async () => { node.dispatchEvent(new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options })); await sleep(20) })
bridge.reset()
const now = Date.now()
for (let i = 0; i < 25; i++) {
  const task = bridge.seedTask({ id: `task-${i}`, title: `Catalog task ${i}`, prompt: `prompt-${i}`, workdir: `C:/workspace/${i}`, status: i === 24 ? 'queued' : i % 3 === 0 ? 'done' : 'queued' })
  const stamp = now - i * DAY
  task.createdAt = stamp
  task.startedAt = i % 3 === 0 ? stamp : undefined
  task.endedAt = i % 3 === 0 ? stamp + 1_000 : undefined
  const issue = bridge.store.issues.find((candidate) => candidate.taskId === task.id)
  if (issue) { issue.createdAt = stamp; issue.updatedAt = stamp; issue.identifier = `ISS-CATALOG-${i}` }
}
const historical = bridge.seedTask({ id: 'task-history', title: 'Historical execution', prompt: 'same issue, later execution', workdir: 'C:/workspace/history', status: 'done' })
historical.issueId = 'iss_task-0'
Object.assign(historical, { createdAt: now - 500, startedAt: now - 400, endedAt: now - 100 })
bridge.store.issues = bridge.store.issues.filter((issue) => issue.taskId !== historical.id)
bridge.store.agents = [
  { id: 'ag_forge', name: 'Forge Agent', backend: 'zcode', color: '#999' },
  ...Array.from({ length: 20 }, (_, i) => ({ id: `agent-${i}`, name: `Long named execution Agent ${i}`, role: i === 0 ? '领队' : '执行者', backend: i % 2 ? 'codex' : 'zcode', model: `model-${i}`, color: '#3aa99f', ...(i === 0 ? { presetId: 'preset-1' } : {}) }))
]
bridge.store.presets = [{ id: 'preset-1', name: 'Smoke preset', baseURL: 'https://example.test', apiKey: 'smoke-key-1234', createdAt: now }]

let appRoot = null
ui.reset()
ui.focusComposer()
await act(async () => { appRoot = createRoot(container); appRoot.render(createElement(App)); await sleep(100) })
assert.equal(all('.issue-recent-task').length, 6, 'Issue home keeps recent history compact')
assert.equal(new Set(all('.issue-recent-task').map((row) => row.querySelector('.issue-recent-title')?.textContent)).size, 6, 'Issue home shows one row per Issue')
assert.ok(!all('.issue-recent-title').some((title) => title.textContent === 'Historical execution'), 'historical execution does not create a duplicate Issue row')
assert.ok(query('.issue-recent-all'), 'Issue home exposes all-task recovery')
assert.equal(all('.agent-pick').length, 0, 'Agent roster is no longer an unbounded button grid')
assert.ok(query('.agent-picker-trigger'), 'Issue composer has a compact Agent value')

await act(async () => { ui.palette.open(); await sleep(30) })
const paletteInput = query('.palette-input')
assert.ok(paletteInput, 'command search opens')
await input(paletteInput, 'ISS-CATALOG-24')
assert.equal(all('.palette-item').length, 1, 'search scans the full task catalog and matches Issue identifiers')
assert.match(all('.palette-item')[0].textContent, /Catalog task 24/)
await key(paletteInput, 'Enter')
assert.equal(ui.getState().activeId, 'task-24', 'selecting a parked task opens its detail')
assert.equal(bridge.calls.start, 0, 'opening a parked task never starts execution')

await act(async () => { ui.navigate('issues'); await sleep(40) })
const pickerTrigger = query('.agent-picker-trigger')
pickerTrigger.focus()
await click(pickerTrigger)
assert.equal(all('.agent-picker-option').length, 20, 'Forge Agent is excluded from picker options')
const pickerSearch = query('.agent-picker-search input')
await input(pickerSearch, 'Long named execution Agent 19')
assert.equal(all('.agent-picker-option').length, 1, 'Agent picker filters long rosters')
await key(pickerSearch, 'Enter')
assert.equal(active(), pickerTrigger, 'Agent picker returns focus to its trigger')
assert.match(pickerTrigger.textContent, /Long named execution Agent 19/)

// 状态口径夹具：今天完成的单要留在「活跃」，更早的已完成 / 已取消不该混进来
const issueOfTask = (taskId) => bridge.store.issues.find((issue) => issue.taskId === taskId)
issueOfTask('task-0').status = 'done' // 今天完成 → 活跃可见
issueOfTask('task-3').status = 'done' // 3 天前完成 → 活跃不可见
issueOfTask('task-2').status = 'cancelled' // 已取消 → 活跃不可见

await act(async () => { ui.navigate('board'); await sleep(80) })
const todayFloor = new Date().setHours(0, 0, 0, 0)
const scopeTab = (scope) => query(`.issues-scopes button[data-scope="${scope}"]`)
const daySelect = () => query('.board-day-nav-select')
const dayOptionValues = () => [...daySelect().querySelectorAll('option')].map((option) => option.value)

// 默认范围 = 今天；右侧日期导航彻底解耦（只列具体日期，无 4 个重复范围项）
assert.ok(scopeTab('today').classList.contains('active'), 'board opens on the today tab')
assert.equal(query('.board-filter-reset'), null, 'clean default state hides the reset action')
assert.equal(dayOptionValues().length, 25, 'date choices list the 25 retained days only')
assert.ok(!dayOptionValues().some((value) => ['active', 'today', '7d', 'all'].includes(value)), 'date select drops the duplicated range options')
assert.equal(daySelect().value, String(todayFloor), 'today tab pins the date select to today')
assert.equal(all('.board-type-pill').length, 7, 'board renders 6 task-type filter pills + all')
assert.ok(query('.board-related-toggle')?.classList.contains('board-toggle-chip'), 'related-lineage highlight is a toggle chip')
assert.equal(query('[data-filter-root-only]')?.getAttribute('aria-pressed'), 'false', 'root-only toggle starts off')
assert.equal(all('.board-card').length, 1, 'today scope shows only the Issue updated today instead of the whole catalog')
assert.equal(query('.board-toolbar-count span').textContent, '1 卡片', 'count capsule matches the today scope')

// 活跃口径：全部未终态 + 今日已完成（排除更早的已完成与已取消）
await click(scopeTab('active'))
assert.equal(all('.board-card').length, 23, 'active scope keeps every non-terminal card plus the Issue finished today')
assert.ok(all('.board-card').some((card) => card.dataset.taskId === 'task-0'), 'an Issue finished today stays in the active scope')
assert.ok(!all('.board-card').some((card) => card.dataset.taskId === 'task-3'), 'an Issue finished days ago leaves the active scope')
assert.ok(!all('.board-card').some((card) => card.dataset.taskId === 'task-2'), 'a cancelled Issue is never active')
assert.equal(daySelect().value, '', 'a range scope leaves the date select on its placeholder')
assert.ok(query('.board-filter-reset'), 'a non-default range exposes the reset action')

// 搜索框行内清空 ×：逐字输入即可一键清空，不再需要手动全选删除
const boardSearch = query('.issues-search input')
await input(boardSearch, 'does-not-exist')
assert.equal(all('.board-card').length, 0, 'search with no matches hides all cards')
assert.ok(query('.board-search-clear'), 'search box exposes an inline clear button while typing')
assert.match(query('.board-empty-banner')?.textContent ?? '', /当前筛选条件下没有匹配的卡片/, 'the empty banner explains the filtered-out state')
await click(query('.board-search-clear'))
assert.equal(query('.issues-search input').value, '', 'inline clear empties the search box')
assert.equal(query('.board-search-clear'), null, 'inline clear disappears once the query is gone')
assert.ok(all('.board-card').length > 0, 'cards come back after clearing the search')

// × 重置：一键回到干净的今天
await input(query('.issues-search input'), 'does-not-exist')
await click(query('.board-filter-reset'))
assert.equal(query('.issues-search input').value, '', 'reset clears the search box')
assert.ok(scopeTab('today').classList.contains('active'), 'reset restores the today range')
assert.equal(daySelect().value, String(todayFloor), 'reset re-pins the date select to today')

// 全部范围：完整 25 张卡，且跨 board → agents → board 导航仍然记得
await click(scopeTab('all'))
assert.equal(all('.board-card').length, 25, 'all scope restores the complete 25 Issue catalog without duplicate executions')
await act(async () => { ui.navigate('agents'); await sleep(60) })
await act(async () => { ui.navigate('board'); await sleep(80) })
assert.ok(scopeTab('all').classList.contains('active'), 'board remembers the all range across navigation')
assert.equal(daySelect().value, '', 'remembered range keeps the date select on its placeholder')

// 仅看主单：过滤委派子单，并与「委派」类型胶囊互斥自动消解（不存在命不中的死锁组合）
const delegateChild = bridge.seedTask({ id: 'task-delegate', title: 'Delegate child card', parentTaskId: 'task-0', status: 'queued', prompt: 'delegate child' })
const delegateIssue = bridge.store.issues.find((issue) => issue.taskId === delegateChild.id)
delegateIssue.createdBy = 'agent'
delegateIssue.labels = ['委派']
await act(async () => { bridge.fireTaskUpdated(delegateChild.id); await sleep(30) })
await act(async () => { ui.navigate('agents'); await sleep(60) })
await act(async () => { ui.navigate('board'); await sleep(80) })
await click(scopeTab('all'))
assert.equal(all('.board-card').length, 26, 'the delegate child lands on the board as its own flat card')
await click(query('[data-filter-root-only]'))
assert.equal(query('[data-filter-root-only]').getAttribute('aria-pressed'), 'true', 'root-only toggle turns on')
assert.equal(all('.board-card').length, 25, 'root-only hides the delegate child card')
assert.ok(!all('.board-card').some((card) => card.dataset.taskId === 'task-delegate'), 'root-only filters out the delegate child')

const kindPill = (label) => all('.board-type-pill').find((pill) => pill.textContent.startsWith(label))
await click(kindPill('委派'))
assert.equal(query('[data-filter-root-only]').getAttribute('aria-pressed'), 'false', 'picking the delegate type auto-releases root-only')
assert.equal(all('.board-card').length, 1, 'delegate type keeps exactly the delegate card')
assert.equal(all('.board-card')[0].dataset.taskId, 'task-delegate', 'the remaining card is the delegate child')
await click(query('[data-filter-root-only]'))
assert.equal(kindPill('全部').getAttribute('aria-pressed'), 'true', 'turning root-only back on resets the delegate type to all')
assert.equal(all('.board-card').length, 25, 'root-only + all type shows every top-level card')

// 再次点击已选中的类型胶囊 → 自动回到「全部」
await click(kindPill('普通'))
assert.equal(kindPill('普通').getAttribute('aria-pressed'), 'true', 'clicking a type pill selects it')
await click(kindPill('普通'))
assert.equal(kindPill('全部').getAttribute('aria-pressed'), 'true', 'clicking the selected type again falls back to all')

await act(async () => { ui.navigate('agents'); await sleep(60) })
const agentFilter = query('.tm-filter input')
assert.ok(agentFilter, 'Agent management exposes a roster filter')
await input(agentFilter, 'backend-that-does-not-exist')
assert.ok(query('.tm-empty-filtered'), 'Agent filter distinguishes no matches from an empty roster')
await input(agentFilter, 'codex')
assert.ok(all('.tm-section:first-of-type .tm-card').every((card) => card.textContent.includes('codex')), 'Agent filter searches backend metadata')
await input(agentFilter, '')
const agentCard = all('.tm-section:first-of-type .tm-card').find((card) => card.textContent.includes('Long named execution Agent 1'))
assert.ok(agentCard, 'long-named Agent remains reachable after clearing the filter')
await click(agentCard.querySelector('.tm-act-danger'))
assert.ok(query('.confirm-dialog'), 'Agent deletion requires confirmation')
await click(query('.confirm-dialog .btn:not(.danger)'))
assert.equal(bridge.calls.agentSave, 0, 'cancelling Agent deletion does not write')
await click(agentCard.querySelector('.tm-act-danger'))
await click(query('.confirm-dialog .btn.danger'))
assert.equal(bridge.calls.agentSave, 1, 'confirmed Agent deletion writes once')

const presetSection = all('.tm-section').find((section) => section.querySelector('h3')?.textContent.includes('API'))
assert.ok(presetSection, 'API preset section is visible')
const presetCard = presetSection.querySelector('.tm-card')
assert.ok(presetCard, 'preset fixture is visible')
await click(presetCard.querySelector('.tm-act-danger'))
assert.match(query('.confirm-dialog').textContent, /1 个 Agent/, 'preset deletion names affected Agent count')
await click(query('.confirm-dialog .btn:not(.danger)'))
assert.equal(bridge.calls.presetSave, 0, 'cancelling preset deletion does not write')
await click(presetCard.querySelector('.tm-act-danger'))
await click(query('.confirm-dialog .btn.danger'))
assert.equal(bridge.calls.presetSave, 1, 'confirmed preset deletion writes once')
assert.equal(bridge.store.presets.length, 0, 'confirmed preset deletion removes the preset')

console.log('WORKFLOW BATCH A SMOKE PASSED: full catalog search, parked-task open, deduped recents, Agent picker, today-default board, decoupled day nav with pure date options, active-scope semantics, inline search clear, root-only/type mutual exclusion, all-range persistence across navigation, Agent filtering and deletion confirmations')
await act(async () => appRoot.unmount())
dom.window.close()

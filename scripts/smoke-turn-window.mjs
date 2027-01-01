// 执行记录渲染工程冒烟：回合窗口化 + 跳转未渲染回合 + 超长 worklog 行上限。
// 验收口径（ZCODE-TEARDOWN §4.3 吸收模式）：长会话不全量渲染；导航到旧回合先扩窗；
// worklog 中段折叠且用户可否决展开。jsdom 无布局，断言以 DOM 结构为准。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
// jsdom 没有 ResizeObserver（回合索引用它量轨道高度）：桩成空观察者，生产代码不改
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

window.agentdeck = {
  settings: { get: async () => ({}), set: async (patch) => patch, onUpdated: () => () => {} },
  tasks: { fileDiff: async () => null, events: async () => [] },
  skills: { list: async () => ({ root: '', skills: [] }) },
  analytics: { summary: async () => ({ until: 0, generatedAt: 0, totals: {}, byDay: [], byBackend: [], byAgent: [], errors: [] }) },
  agents: { list: async () => [], save: async (list) => list },
  presets: { list: async () => [], save: async (list) => list, newId: async () => 'p', models: async () => ({ source: 'catalog', models: [] }) }
}

const outfile = path.join(root, 'out/smoke-turn-window.cjs')
await build({
  stdin: {
    contents: "export { act, createElement } from 'react'; export { createRoot } from 'react-dom/client'; export { TurnTimeline } from './src/renderer/src/components/task/TurnTimeline'; export { ui } from './src/renderer/src/ui/interaction-center'; export { Profiler } from 'react'; export { useTaskEvents } from './src/renderer/src/hooks/useTaskEvents';",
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
const { act, createElement, createRoot, TurnTimeline, ui, Profiler, useTaskEvents } = await import(pathToFileURL(outfile).href)

const TOTAL_TURNS = 500
const now = Date.now()
const bigWork = (base) => Array.from({ length: 300 }, (_, i) => ({
  seq: base + i, ts: now - (TOTAL_TURNS - base / 400) * 1000 - i,
  kind: 'tool', text: `工具 ${i}`,
  data: i % 2 ? { phase: 'result', ok: true, durationMs: 5 } : { phase: 'started', args: 'x' }
}))
const turns = Array.from({ length: TOTAL_TURNS }, (_, i) => ({
  userText: `问题 ${i + 1}`, firstSeq: i * 400, sysNotes: [], usage: null,
  done: i < TOTAL_TURNS - 1, streamed: '',
  items: [
    { type: 'work', work: bigWork(i * 400 + 1) },
    { type: 'final', text: `回答 ${i + 1}` }
  ]
}))
const task = { id: 't1', title: '长会话', status: 'done', prompt: '', workdir: '', backend: 'zcode' }
const navigated = []
let logHost
const host = document.getElementById('app')
let reactRoot
const commitSizes = []
await act(async () => {
  reactRoot = createRoot(host)
  reactRoot.render(createElement(Profiler, { id: 'first', onRender: () => commitSizes.push(host.querySelectorAll('.turn').length) }, createElement(TurnTimeline, {
    task, turns, activeNav: TOTAL_TURNS - 1, following: true,
    onFollowLatest: () => {}, onNavigate: (index) => navigated.push(index), onRewind: () => {},
    logRef: { current: null }, onScroll: () => {}
  })))
})
assert.equal(commitSizes[0], 6, `首帧只渲染最近几个回合（got ${commitSizes[0]}）`)
assert.equal(commitSizes.at(-1), 30, '随后补齐到完整窗口')
// Profiler 只为记录首帧分批，之后的用例直接重渲染 TurnTimeline
await act(async () => { reactRoot.unmount() })
// 首次打开：先只有提示词占位回合，事件随后整批到达，这一帧仍只渲染最近几个回合
const lateSizes = []
const lateElement = (list) => createElement(Profiler, { id: 'late', onRender: () => lateSizes.push(host.querySelectorAll('.turn').length) }, createElement(TurnTimeline, {
  task, turns: list, activeNav: list.length - 1, following: true,
  onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {}
}))
await act(async () => { reactRoot = createRoot(host); reactRoot.render(lateElement([{ ...turns[0], items: [] }])) })
lateSizes.length = 0
await act(async () => { reactRoot.render(lateElement(turns)) })
assert.equal(lateSizes[0], 6, `占位回合不得提前扩窗（got ${lateSizes[0]}）`)
assert.equal(lateSizes.at(-1), 30, '事件到达后补齐到完整窗口')
await act(async () => { reactRoot.unmount() })
await act(async () => {
  reactRoot = createRoot(host)
  reactRoot.render(createElement(TurnTimeline, {
    task, turns, activeNav: TOTAL_TURNS - 1, following: true,
    onFollowLatest: () => {}, onNavigate: (index) => navigated.push(index), onRewind: () => {},
    logRef: { current: null }, onScroll: () => {}
  }))
})
logHost = host.querySelector('.log.chat')
assert.ok(logHost, '时间线容器存在')

// 1) 窗口化：只渲染最近 30 个回合，其余不进 DOM
const renderedTurns = () => logHost.querySelectorAll('.turn')
assert.equal(renderedTurns().length, 30, `默认窗口 30 回合（got ${renderedTurns().length}）`)
assert.equal(logHost.querySelector('.log-more-btn')?.textContent, `↑ 加载更早 30 回合 · 前面还有 ${TOTAL_TURNS - 30} 回合`, '加载更早按钮文案含剩余数')
assert.equal(renderedTurns()[0].dataset.turnIdx, '470', '窗口首回合带全局索引 data-turn-idx')

// 2) 「加载更早」扩窗 + 旧回合进入 DOM
await act(async () => { logHost.querySelector('.log-more-btn').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(renderedTurns().length, 60, '扩窗后 60 回合')
assert.equal(logHost.querySelectorAll('.turn').item(0).dataset.turnIdx, '440', '扩窗后窗口起点前移')

// 3) 回合索引跳到未渲染回合：先扩窗再交给宿主滚动（全局索引不变）
await act(async () => {
  const target = host.querySelectorAll('.chat-minimap-item')[5] // 第 6 回合（未渲染区）
  target.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
assert.ok(logHost.querySelector('#turn-5'), '跳转后目标回合 DOM 已就位')
assert.deepEqual(navigated, [5], '宿主 onNavigate 收到全局索引 5')

// 4) 超长 worklog：中段折叠（头 12 + 尾 40），显示全部是用户否决权
const worklog = logHost.querySelector('.worklog')
const lineCount = () => worklog.querySelectorAll('.log-line').length
assert.ok(worklog.querySelector('.worklog-expand'), '折叠行按钮存在')
const capped = lineCount()
assert.equal(capped, 52, `折叠后头尾共 52 行（got ${capped}）`)
await act(async () => { worklog.querySelector('.worklog-expand').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(lineCount(), 300, '点开显示全部后 300 行')

// 7) 本地时钟渲染：.log-line .ts 显示本地 HH:mm:ss（旧实现是 UTC toISOString，差 8 小时），title 带本地完整日期时间
const pad2 = (n) => String(n).padStart(2, '0')
const expectedClock = (ts) => { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}` }
const expectedFull = (ts) => `${new Date(ts).getFullYear()}-${pad2(new Date(ts).getMonth() + 1)}-${pad2(new Date(ts).getDate())} ${expectedClock(ts)}`
const clockedTurn = logHost.querySelector('.turn')
const workEvents = turns[Number(clockedTurn.dataset.turnIdx)].items[0].work
const tsNodes = clockedTurn.querySelectorAll('.log-line .ts')
assert.equal(tsNodes.length, 300, '展开后每条工作行都有时间戳')
for (let i = 0; i < tsNodes.length; i++) {
  assert.equal(tsNodes[i].textContent, expectedClock(workEvents[i].ts), `第 ${i} 行时间戳为本地 HH:mm:ss`)
  assert.equal(tsNodes[i].getAttribute('title'), expectedFull(workEvents[i].ts), `第 ${i} 行时间戳 title 为本地完整日期时间`)
}

// 6) 页内搜索（切任务前——此时树挂的是 spy onNavigate）：数据层匹配含未渲染回合，Enter 跳转走扩窗路径
await act(async () => { logHost.querySelector('.chat-search-trigger').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
const searchInput = logHost.querySelector('.chat-search-bar input')
assert.ok(searchInput, '搜索条在触发后出现')
await act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(searchInput, '问题 12')
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
})
assert(logHost.querySelector('.chat-search-count').textContent.includes('/11'), '命中计数正确（问题 12 与 120-129 共 11 处；定位前显示 –/11）')
await act(async () => { searchInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
assert.ok(logHost.querySelector('#turn-11'), 'Enter 跳转把未渲染的目标回合扩进 DOM')
assert.equal(navigated[navigated.length - 1], 11, '跳转回调收到全局回合号 11')

// 5) 新会话窗口重置：task.id 变化回 30，且 worklog「显示全部」不跨任务继承（key 带任务身份）
await act(async () => {
  reactRoot.render(createElement(TurnTimeline, {
    task: { ...task, id: 't2' }, turns, activeNav: TOTAL_TURNS - 1, following: true,
    onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {}
  }))
})
assert.equal(renderedTurns().length, 30, '切任务后窗口重置回 30')
assert.ok(logHost.querySelector('.chat-search-bar') === null, 'search closes on task change')
const worklogAfterSwitch = logHost.querySelector('.worklog')
assert.equal(worklogAfterSwitch.querySelectorAll('.log-line').length, 52, '切任务后 worklog 折叠状态重置（showAll 不跨任务继承）')

// 8) 回合真实起始时间：纯文本无 work、带 startedAt 的回合，页眉 .turn-time 正常展示本地时间
const startedAtTs = now - 5000
const startedTurn = {
  userText: '纯文本回合（无工具调用）', firstSeq: 1, sysNotes: [], usage: null,
  done: true, streamed: '', startedAt: startedAtTs,
  items: [{ type: 'final', text: '直接回答，不经过工作过程。' }]
}
await act(async () => {
  reactRoot.render(createElement(TurnTimeline, {
    task: { ...task, id: 't3' }, turns: [startedTurn], activeNav: 0, following: true,
    onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {}
  }))
})
const turnTimeEl = logHost.querySelector('.turn-time')
assert.ok(turnTimeEl, '纯文本回合（无 work）靠 startedAt 渲染页眉时间')
assert.equal(turnTimeEl.textContent, expectedClock(startedAtTs).slice(0, 5), '.turn-time 正文为本地 HH:mm')
assert.equal(turnTimeEl.getAttribute('title'), expectedFull(startedAtTs), '.turn-time title 为本地完整日期时间')

// Manual collapse survives streaming and completion.
const runningTurn = { ...startedTurn, done: false, items: [{ type: 'work', work: bigWork(1).slice(0, 2) }] }
const renderRunning = (status, turn) => reactRoot.render(createElement(TurnTimeline, {
  task: { ...task, id: 't4', status, workdir: root }, turns: [turn], activeNav: 0, following: true,
  onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {}
}))
await act(async () => { renderRunning('running', runningTurn) })
const runningWorklog = logHost.querySelector('.worklog')
assert.equal(runningWorklog.open, true, 'running worklog opens automatically')
await act(async () => { runningWorklog.querySelector('summary').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })) })
assert.equal(runningWorklog.open, false, 'running worklog can be collapsed')
await act(async () => { renderRunning('running', { ...runningTurn, items: [{ type: 'work', work: bigWork(1).slice(0, 3) }] }) })
assert.equal(runningWorklog.open, false, 'manual collapse persists')
await act(async () => { renderRunning('done', { ...runningTurn, done: true }) })
assert.equal(runningWorklog.open, false, 'manual collapse persists')
await act(async () => { logHost.querySelector('.chat-search-trigger').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
const workSearch = logHost.querySelector('.chat-search-bar input')
await act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(workSearch, 'x')
  workSearch.dispatchEvent(new window.Event('input', { bubbles: true }))
})
assert.match(logHost.querySelector('.chat-search-count').textContent, /1$/, 'tool arguments are searchable')

// 搜索命中折叠内容：展开并对准那一行；历史变化后序号不错位；回合外监测也能搜到
const typeSearch = (value) => act(async () => {
  const input = logHost.querySelector('.chat-search-bar input')
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const pressEnter = () => act(async () => { logHost.querySelector('.chat-search-bar input').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
const counter = () => logHost.querySelector('.chat-search-count').textContent
const longWork = Array.from({ length: 200 }, (_, i) => ({ seq: 10 + i, ts: now + i, kind: 'tool', text: i === 100 ? 'needle-mid' : `t${i}`, data: { phase: 'started' } }))
const foldTurns = [
  { userText: '甲 common', firstSeq: 1, sysNotes: [], usage: null, done: true, streamed: '', items: [{ type: 'text', text: 'needle-reply', closed: true }, { type: 'work', work: longWork }, { type: 'final', text: '甲答' }] },
  { userText: '乙 common', firstSeq: 500, sysNotes: [], usage: null, done: true, streamed: '', items: [{ type: 'final', text: '乙答' }] },
  { userText: '丙 common', firstSeq: 600, sysNotes: [], usage: null, done: true, streamed: '', items: [{ type: 'final', text: '丙答' }] }
]
const monitorData = { phase: 'ended', monitorId: 'mon1', kind: 'process', target: { id: 'p1', label: 'needle-monitor' }, evidenceKind: 'exit', liveness: 'dead', progress: 'none', elapsedMs: 0 }
const monitorEntry = { seq: 700, ts: now, text: '对账', data: monitorData }
const detached = [{ afterTurnIndex: 2, group: { monitorId: 'mon1', monitorKind: 'process', target: monitorData.target, firstSeq: 700, entries: [monitorEntry], latest: monitorEntry } }]
const renderFold = (list) => act(async () => { reactRoot.render(createElement(TurnTimeline, {
  task: { ...task, id: 't5' }, turns: list, detachedMonitors: detached, activeNav: 0, following: true,
  onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {}
})) })
await renderFold(foldTurns)
await act(async () => { logHost.querySelector('.chat-search-trigger').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
assert.equal(logHost.querySelector('.turn-process-fold').open, false)
await typeSearch('needle-mid'); await pressEnter()
assert.equal(logHost.querySelector('.turn-process-fold').open, true, '命中中间过程时展开执行过程')
assert.equal(logHost.querySelector('.turn-process-fold .worklog').open, true, '命中工具行时展开工作过程')
assert.match(logHost.querySelector('[data-search-focus]')?.textContent ?? '', /needle-mid/, '被省略的中段也能对准')
await typeSearch('needle-monitor'); await pressEnter()
assert.equal(counter(), '1/1', '回合外监测可搜索')
assert.ok(logHost.querySelector('.monitor-group[data-search-focus]'), '对准回合外监测条')
await typeSearch('common'); await pressEnter(); await pressEnter(); await pressEnter()
assert.equal(counter(), '3/3')
await renderFold(foldTurns.slice(0, 2))
assert.equal(counter(), '–/2', '命中项被截断后重置，不显示 3/2')
await pressEnter(); await pressEnter()
await renderFold([{ ...foldTurns[0], firstSeq: 0 }, ...foldTurns.slice(0, 2)])
assert.equal(counter(), '3/3', '前面插入回合后仍指向原来那一处')
assert.equal(logHost.querySelector('.is-search-current')?.dataset.turnIdx, '2')

// 工作过程工具以原事件顺序渲染，展开和搜索只使用已有的参数和结果预览。
const toolEvents = [
  ['mcp__agentdeck__agentdeck_context', { phase: 'started', toolId: 'context', args: { task: { filter: 'object-needle' }, path: 'src/main/runner.ts' }, input: 'ignored-input' }],
  ['Read', { phase: 'started', toolId: 'read', args: 'src/main/runner.ts' }],
  ['', { phase: 'result', toolId: 'context', ok: true, durationMs: 82, preview: '回执第一行\ncontext-receipt' }],
  ['agentdeck_memory_search', { phase: 'result', ok: false, durationMs: 20, preview: '工作区不可用' }],
  ['mcp__outside_server__future_tool', { phase: 'result', output: 'ignored-output' }],
  ['', { phase: 'result', toolId: 'unmatched' }],
  ['', { phase: 'result', toolId: 'read' }, { runId: 'unrelated-run' }],
  ['mcp_agentdeck_future_tool', { phase: 'started', toolId: 'future' }],
  ['agentdeck:read_report', { phase: 'started', toolId: 'same-id' }],
  ['agentdeck/memory_read', { phase: 'started', toolId: 'same-id' }],
  ['', { phase: 'result', toolId: 'same-id' }]
].map(([text, data, execution], index) => ({ seq: index + 2, ts: now + index, kind: 'tool', text, data, execution }))
const toolTurn = { ...runningTurn, items: [{ type: 'work', work: toolEvents }] }
await act(async () => { renderRunning('running', toolTurn) })
const toolLog = logHost.querySelector('.worklog')
const toolRows = [...toolLog.querySelectorAll('.tool-log-line')]
assert.equal(toolRows.length, toolEvents.length)
assert.deepEqual(toolRows.map((row) => row.dataset.toolState), ['started', 'started', 'success', 'failed', 'unknown', 'unknown', 'unknown', 'started', 'started', 'started', 'unknown'])
assert.deepEqual(toolRows.map((row) => row.querySelector('.log-name').textContent), ['读取上下文', '读取文件', '读取上下文', '查找记忆', 'future tool', '工具', '工具', 'future tool', '读取交付报告', '读取记忆', '工具'])
assert.equal(toolLog.querySelector('summary .tool-chip.is-mcp')?.textContent, 'MCP 6')
assert.equal(toolLog.querySelector('.worklog-duration')?.textContent, '102ms')
assert.equal(toolRows[2].querySelector('.log-dur')?.textContent, '82ms')
assert.equal(toolRows[2].querySelector('.tool-log-snapshot code')?.textContent, toolEvents[0].text)
assert.equal(toolRows[3].querySelector('.tool-log-detail summary')?.textContent, '工作区不可用')
assert.match(toolRows[4].querySelector('.tool-log-detail summary')?.textContent, /outside_server · future_tool/)
assert.ok(!toolLog.textContent.includes('ignored-input') && !toolLog.textContent.includes('ignored-output'))
const objectDetails = toolRows[0].querySelector('.tool-log-detail')
assert.equal(objectDetails.open, false, '工具参数默认收起')
const readDetails = toolRows[1].querySelector('.tool-log-detail')
assert.equal(readDetails.open, false)
// useFileLink 按帧合并核实请求，等本批路径解析完成。
await act(async () => { await new Promise((done) => setTimeout(done, 0)) })
assert.equal(readDetails.querySelector('summary .chat-resource')?.textContent, 'src/main/runner.ts', '收起工具详情时摘要仍提供文件预览入口')
await act(async () => { objectDetails.querySelector('summary').click(); await new Promise((done) => setTimeout(done, 5)) })
assert.equal(objectDetails.open, true, '工具参数可手动展开')
assert.match(objectDetails.textContent, /"filter": "object-needle"/)
await act(async () => { await new Promise((done) => setTimeout(done, 5)) })
const toolResource = objectDetails.querySelector('button.chat-resource')
assert.ok(toolResource, '展开的路径仍使用 ChatText 资源交互')
await act(async () => { toolResource.click(); await new Promise((done) => setTimeout(done, 5)) })
assert.ok(Object.values(ui.getState().docks).some((dock) => dock.items.some((item) =>
  item.kind === 'preview' && item.payload.taskId === 't4' && item.payload.path === 'src/main/runner.ts'
)), '工具参数的文件路径打开分屏预览')
await act(async () => { objectDetails.querySelector('summary').click() })
assert.equal(objectDetails.open, false, '工具参数可手动收起')
await act(async () => { logHost.querySelector('.chat-search-trigger').click() })
for (const [query, row] of [
  ['读取上下文', toolRows[0]], ['mcp__agentdeck__agentdeck_context', toolRows[0]],
  ['object-needle', toolRows[0]], ['context-receipt', toolRows[2]], ['AgentDeck · agentdeck_memory_search', toolRows[3]],
  ['mcp__outside_server__future_tool', toolRows[4]]
]) {
  await typeSearch(query); await pressEnter()
  assert.equal(counter(), '1/1', `可搜索 ${query}`)
  assert.ok(row.hasAttribute('data-search-focus'), `定位到包含 ${query} 的行`)
}
assert.equal(objectDetails.open, true, '搜索对象参数时展开快照')
assert.equal(toolRows[2].querySelector('.tool-log-detail').open, true, '搜索预览中的第二行时展开快照')
await typeSearch('ignored-output')
assert.equal(counter(), '无匹配', '未提供为 preview 的 output 不进入搜索')
console.log('工具行通过：事件顺序、MCP 摘要、四种状态、对象参数、资源按钮、原名与预览搜索')

// 二进制与截断的 git diff：不能说成「无改动」，截断要提示
const editTurn = { userText: '改', firstSeq: 1, sysNotes: [], usage: null, done: false, streamed: '', items: [{ type: 'work', work: [{ seq: 2, ts: now, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'a.bin', additions: 1, deletions: 0 } } }] }] }
const openEdit = async (id, result) => {
  window.agentdeck.tasks.fileDiff = async () => result
  await act(async () => { reactRoot.render(createElement(TurnTimeline, { task: { ...task, id, status: 'running' }, turns: [editTurn], activeNav: 0, following: true, onFollowLatest: () => {}, onNavigate: () => {}, onRewind: () => {}, logRef: { current: null }, onScroll: () => {} })) })
  await act(async () => { logHost.querySelector('.timeline-edit-badge').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); await new Promise((done) => setTimeout(done, 5)) })
  return Object.values(ui.getState().docks).flatMap((dock) => dock.items).find((item) => item.payload.taskId === id).payload
}
const binaryPayload = await openEdit('t6', { ok: true, binary: true, diff: '', additions: 0, deletions: 0 })
assert.equal(binaryPayload.binary, true)
assert.match(binaryPayload.diffNote, /二进制文件有未提交改动/)
assert.equal((await openEdit('t7', { ok: true, diff: '@@ -1 +1 @@\n-a\n+b\n', truncated: true })).truncated, true, 'git diff 截断状态传到预览')

await act(async () => { reactRoot.unmount() })

// useTaskEvents：切回看过的任务，首个渲染就拿到缓存事件，且不会先渲染出上一个任务的事件
const logs = Object.fromEntries(['a', 'b'].map((id) => [id, Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, ts: i + 1, kind: 'text', text: `${id}-${i + 1}` }))]))
const reads = []
Object.assign(window.agentdeck.tasks, {
  events: async (id, afterSeq) => { reads.push([id, afterSeq]); return logs[id].filter((e) => e.seq > afterSeq) },
  onEvent: () => () => {}, onEventsInvalidated: () => () => {}, onDeleted: () => () => {}
})
window.agentdeck.sidecar = { onStatus: () => () => {} }
window.agentdeck.tasks.onPermission = () => () => {}
const renders = []
function Probe({ taskId }) {
  const { events } = useTaskEvents(taskId)
  renders.push({ taskId, length: events.length, first: events[0]?.text })
  return null
}
const probeRoot = createRoot(document.createElement('div'))
const show = async (taskId) => {
  renders.length = 0
  reads.length = 0
  await act(async () => { probeRoot.render(createElement(Probe, { taskId })) })
}
await show('a')
assert.equal(renders.at(-1).length, 50)
await show('b')
assert.ok(renders.every((r) => r.length === 0 || r.first === 'b-1'), '切到未看过的任务不渲染上一个任务的事件')
await show('a')
assert.deepEqual(renders[0], { taskId: 'a', length: 50, first: 'a-1' }, '切回的首个渲染就是缓存内容')
assert.ok(renders.every((r) => r.length === 50 && r.first === 'a-1'), '之后也没有空白帧')
// 渲染期换任务会让 React 原地重跑一次，除此之外没有增量就不该再渲染
assert.ok(renders.length <= 2, `缓存命中且无增量时不多渲染（got ${renders.length}）`)
assert.deepEqual(reads, [['a', 49]], '只发一次增量读')
await act(async () => { probeRoot.unmount() })
await act(async () => {
  const remounted = createRoot(document.createElement('div'))
  renders.length = 0
  remounted.render(createElement(Probe, { taskId: 'b' }))
})
assert.equal(renders[0].length, 50, '卸载后重新挂载同样首帧命中')
console.log('✅ TURN WINDOW SMOKE PASSED: 500 回合窗口化渲染 30、扩窗/跳转旧回合/长 worklog 折叠全过')
process.exit(0)

// todo MCP 动作在任务时间线的真实 UI 覆盖：真实 TaskEvent → buildTurns → TurnTimeline（react-dom 渲染进 JSDOM）。
// 验证：三态渲染与无障碍语义、快照更新且历史只读回看、清空态、非法快照在 UI 入口整体拒绝；
//       另覆盖新版卡片内观（docs/preview/todo-timeline.html）：登山 SVG 路线与攀登者、百分比+分段进度、
//       右侧状态文字、页脚状态点、折叠整卡与折叠已完成项的视图交互、多卡 SVG 渐变 id 唯一、
//       历史快照的折叠状态互不串扰（turn 位置键保证实例跨渲染保留）；
//       断言全过后显式 process.exit（见工作区记忆 jsdom-smoke-must-process-exit，防进程不退出阻塞验证）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const rootDir = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const name of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Element', 'Event']) globalThis[name] = window[name]
Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true })
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.agentdeck = { tasks: {} }
window.matchMedia = (query) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })

let exitCode = 0
try {
  const outfile = path.join(rootDir, 'out', 'smoke-ui-todo.cjs')
  await build({
    stdin: { contents: `export { TurnTimeline } from './src/renderer/src/components/task/TurnTimeline';
      export { buildTurns } from './src/renderer/src/hooks/turnModel';`, resolveDir: rootDir, loader: 'tsx' },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic',
    external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
    plugins: [{ name: 'stub-shiki', setup(build) { build.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: path.join(rootDir, 'scripts/fixtures/shiki-stub.ts') })) } }]
  })
  const { TurnTimeline, buildTurns } = await import(pathToFileURL(outfile).href)
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { act, createElement: h } = React
  const app = document.getElementById('app')
  const reactRoot = createRoot(app)
  const noop = () => {}

  /** 与主进程 runner.ts 同构的 todo 协议动作事件（kind='status' + type='agentdeck.action' + data.action） */
  const todoEvent = (seq, todos) => ({ seq, ts: seq, kind: 'status', type: 'agentdeck.action', text: '更新待办清单', data: { action: { kind: 'todo', todos } } })
  const renderTurns = async (events) => {
    const turns = buildTurns(events)
    await act(async () => reactRoot.render(h(TurnTimeline, { task: { id: 'task-1', status: 'done' }, turns, activeNav: 0, following: true, onFollowLatest: noop, onNavigate: noop, onRewind: noop, logRef: React.createRef(), onScroll: noop })))
    return turns
  }

  // —— 1) 单次快照三态：completed / in_progress / pending 各一条 ——
  const snapshot1 = [
    { content: '核对接口', status: 'completed' },
    { content: '接入任务时间线', status: 'in_progress' },
    { content: '验证历史回放', status: 'pending' }
  ]
  const turns1 = await renderTurns([todoEvent(1, snapshot1)])
  assert.equal(turns1[0].items[0].type, 'action', 'todo 事件应成为时间线动作项')
  assert.equal(app.querySelectorAll('.todo-card').length, 1)
  const card1 = app.querySelector('.todo-card')
  assert.equal(card1.getAttribute('aria-label'), '待办清单，已完成 1/3')
  assert.equal(card1.querySelector('.todo-card-title').textContent, '待办清单')
  assert.equal(card1.querySelector('.todo-card-count').textContent, '已完成 1/3')
  const bar = card1.querySelector('[role="progressbar"]')
  assert.ok(bar, '应有进度条')
  assert.equal(bar.getAttribute('aria-label'), '待办完成进度')
  assert.equal(bar.getAttribute('aria-valuemin'), '0')
  assert.equal(bar.getAttribute('aria-valuemax'), '3')
  assert.equal(bar.getAttribute('aria-valuenow'), '1')
  assert.equal(card1.querySelector('.todo-card-progress-fill').style.width, '33%')
  const doneItem = card1.querySelector('.todo-card-item.is-completed')
  const doingItem = card1.querySelector('.todo-card-item.is-in_progress')
  const pendingItem = card1.querySelector('.todo-card-item.is-pending')
  assert.ok(doneItem && doingItem && pendingItem, '三态行应齐备')
  assert.equal(doneItem.getAttribute('aria-label'), '已完成：核对接口')
  assert.equal(doneItem.querySelector('.todo-card-item-glyph').textContent, '✓')
  assert.equal(doingItem.getAttribute('aria-label'), '进行中：接入任务时间线')
  assert.equal(doingItem.querySelector('.todo-card-item-glyph').textContent, '◉')
  assert.equal(pendingItem.getAttribute('aria-label'), '待处理：验证历史回放')
  assert.equal(pendingItem.querySelector('.todo-card-item-glyph').textContent, '○')

  // —— 2) 快照更新：新事件出新卡，旧快照只读回看不改动 ——
  const snapshot2 = [
    { content: '核对接口', status: 'completed' },
    { content: '接入任务时间线', status: 'completed' },
    { content: '验证历史回放', status: 'in_progress' }
  ]
  await renderTurns([todoEvent(1, snapshot1), todoEvent(2, snapshot2)])
  const cards = app.querySelectorAll('.todo-card')
  assert.equal(cards.length, 2)
  assert.equal(cards[0].querySelector('.todo-card-count').textContent, '已完成 1/3', '历史快照应原样回看')
  assert.equal(cards[0].querySelectorAll('.todo-card-item.is-completed').length, 1)
  assert.equal(cards[1].getAttribute('aria-label'), '待办清单，已完成 2/3')
  assert.equal(cards[1].querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), '2')
  assert.equal(cards[1].querySelector('.todo-card-progress-fill').style.width, '67%')
  assert.equal(cards[1].querySelectorAll('.todo-card-item.is-completed').length, 2)
  assert.equal(cards[1].querySelectorAll('.todo-card-item.is-in_progress').length, 1)
  assert.equal(cards[1].querySelectorAll('.todo-card-item.is-pending').length, 0)

  // —— 3) 清空：todos=[] 出「待办已清空」卡，无进度条/列表，旧快照仍在 ——
  await renderTurns([todoEvent(1, snapshot1), todoEvent(2, snapshot2), todoEvent(3, [])])
  const cardsAfterClear = app.querySelectorAll('.todo-card')
  assert.equal(cardsAfterClear.length, 3)
  const clearCard = cardsAfterClear[2]
  assert.equal(clearCard.getAttribute('aria-label'), '待办清单，已清空')
  assert.equal(clearCard.querySelector('.todo-card-empty').textContent, '待办已清空')
  // 先算布尔再断言：JSDOM 里 assert.equal(DOM 节点, null) 失败会展开整棵文档、内存爆炸
  assert.ok(clearCard.querySelector('[role="progressbar"]') === null, '清空卡不应有进度条')
  assert.ok(clearCard.querySelector('.todo-card-list') === null, '清空卡不应有条目列表')
  assert.equal(cardsAfterClear[0].querySelector('.todo-card-count').textContent, '已完成 1/3')
  assert.equal(cardsAfterClear[1].querySelector('.todo-card-count').textContent, '已完成 2/3')

  // —— 4) 非法快照整体拒绝：坏状态 / 超长正文不进时间线、不出卡片 ——
  const badTurns = buildTurns([
    todoEvent(1, [{ content: '坏状态条目', status: 'nope' }]),
    todoEvent(2, [{ content: 'x'.repeat(301), status: 'pending' }])
  ])
  assert.ok(badTurns.every((turn) => turn.items.every((item) => item.type !== 'action')), '非法 todo 事件不应成为动作项')
  await act(async () => reactRoot.render(h(TurnTimeline, { task: { id: 'task-1', status: 'done' }, turns: badTurns, activeNav: 0, following: true, onFollowLatest: noop, onNavigate: noop, onRewind: noop, logRef: React.createRef(), onScroll: noop })))
  assert.equal(app.querySelectorAll('.todo-card').length, 0)

  const click = async (el) => { assert.ok(el, '待点击元素应存在'); await act(async () => el.click()) }

  // —— 5) 新版内观：百分比 / 分段进度 / 登山 SVG / 状态文字 / 页脚状态点 / 折叠控件 ——
  await renderTurns([todoEvent(1, snapshot1)])
  const card5 = app.querySelector('.todo-card')
  assert.equal(card5.querySelector('.todo-card-percent').textContent, '33%')
  const track5 = card5.querySelector('.todo-card-track')
  assert.ok(Boolean(track5), '应有分段进度')
  assert.equal(track5.children.length, 3)
  assert.equal(track5.querySelectorAll('.is-done').length, 1)
  assert.equal(track5.querySelectorAll('.is-now').length, 1)
  assert.equal(track5.getAttribute('aria-hidden'), 'true', '分段进度为装饰层，真实语义在 progressbar')
  const land5 = card5.querySelector('.todo-card-land')
  assert.ok(Boolean(land5), '应有登山 SVG')
  const route5 = land5.querySelector('.todo-card-route')
  assert.ok(Boolean(route5), '有任务时应有动态路线')
  assert.equal(route5.querySelectorAll('path').length, 2, '未走虚线 + 已走实线')
  assert.equal(route5.querySelectorAll('circle[r="3.5"]').length, 1, '已途经点应有一颗途经圆点')
  assert.ok(Boolean(route5.querySelector('g[transform]')), '应有攀登者标记')
  assert.ok(Boolean(land5.querySelector('linearGradient')), '应有山体渐变定义')
  const labels5 = [...card5.querySelectorAll('.todo-card-item-label')].map((el) => el.textContent)
  assert.deepEqual(labels5, ['已完成', '进行中', '待处理'], '条目右侧应有状态文字')
  assert.equal(card5.querySelector('.todo-card-state').textContent, '进度快照')
  assert.ok(!card5.querySelector('.todo-card-state').classList.contains('is-live'), '未全部完成时状态点不该亮')
  assert.equal(card5.querySelector('.todo-card-tool').textContent, '· agentdeck_todo')
  const collapse5 = card5.querySelector('.todo-card-collapse')
  assert.equal(collapse5.getAttribute('aria-expanded'), 'true', '折叠钮默认展开')
  assert.equal(collapse5.getAttribute('aria-controls'), card5.querySelector('.todo-card-items').id, 'aria-controls 指向本卡条目区')
  const fold5 = card5.querySelector('.todo-card-fold')
  assert.ok(Boolean(fold5), '有已完成项时应出现折叠已完成项按钮')
  assert.equal(fold5.textContent, '收起已完成项 · 1')
  assert.equal(fold5.getAttribute('aria-expanded'), 'true')

  // —— 6) 多卡同屏：SVG 渐变 id / 条目区 id 逐卡唯一，fill 引用指向本卡渐变 ——
  await renderTurns([todoEvent(1, snapshot1), todoEvent(2, snapshot2)])
  const cards6 = [...app.querySelectorAll('.todo-card')]
  assert.equal(cards6.length, 2)
  const ridgeIds = cards6.map((card) => card.querySelector('.todo-card-land linearGradient').id)
  assert.equal(new Set(ridgeIds).size, ridgeIds.length, '渐变 id 应逐卡唯一（否则 fill url(#) 串卡）')
  const listIds = cards6.map((card) => card.querySelector('.todo-card-items').id)
  assert.equal(new Set(listIds).size, listIds.length, '条目区 id 应逐卡唯一（aria-controls 不串卡）')
  for (const card of cards6) {
    const ridgeId = card.querySelector('.todo-card-land linearGradient').id
    const ridgePath = [...card.querySelectorAll('.todo-card-land path')].find((p) => (p.getAttribute('fill') || '').startsWith('url(#'))
    assert.equal(ridgePath.getAttribute('fill'), `url(#${ridgeId})`, '山体填充应引用本卡渐变')
  }

  // —— 7) 折叠整卡：只收本卡条目区，历史快照状态独立 ——
  await click(cards6[0].querySelector('.todo-card-collapse'))
  const cards7a = [...app.querySelectorAll('.todo-card')]
  assert.equal(cards7a[0].querySelector('.todo-card-collapse').getAttribute('aria-expanded'), 'false')
  assert.ok(cards7a[0].querySelector('.todo-card-items').hasAttribute('hidden'), '折叠后条目区应隐藏')
  assert.ok(cards7a[0].classList.contains('is-collapsed'), '折叠后根节点带 is-collapsed')
  assert.equal(cards7a[1].querySelector('.todo-card-collapse').getAttribute('aria-expanded'), 'true', '另一张卡不受影响')
  assert.ok(!cards7a[1].querySelector('.todo-card-items').hasAttribute('hidden'))
  await renderTurns([todoEvent(1, snapshot1), todoEvent(2, snapshot2), todoEvent(3, [])])
  const cards7b = [...app.querySelectorAll('.todo-card')]
  assert.ok(cards7b[0].querySelector('.todo-card-items').hasAttribute('hidden'), '追加新事件后历史卡折叠状态应保持')
  assert.equal(cards7b[1].querySelector('.todo-card-collapse').getAttribute('aria-expanded'), 'true', '其他历史卡折叠态独立')
  assert.ok(cards7b[2].querySelector('.todo-card-collapse') === null, '清空卡不应有折叠钮')
  await click(cards7b[0].querySelector('.todo-card-collapse'))
  const cards7c = [...app.querySelectorAll('.todo-card')]
  assert.ok(!cards7c[0].querySelector('.todo-card-items').hasAttribute('hidden'), '再次点击应恢复展开')

  // —— 8) 折叠已完成项：只隐藏已完成行，跨卡独立、可还原 ——
  const foldTarget = cards7c[1]
  assert.equal(foldTarget.querySelectorAll('.todo-card-item.is-completed').length, 2)
  await click(foldTarget.querySelector('.todo-card-fold'))
  const cards8a = [...app.querySelectorAll('.todo-card')]
  assert.equal(cards8a[1].querySelectorAll('.todo-card-item.is-completed').length, 0, '折叠后已完成行不渲染')
  assert.ok(Boolean(cards8a[1].querySelector('.todo-card-item.is-in_progress')), '进行中行保留')
  assert.equal(cards8a[1].querySelectorAll('.todo-card-item').length, 1, '折叠后只剩未完成行')
  assert.equal(cards8a[1].querySelector('.todo-card-fold').textContent, '展开已完成项 · 2')
  assert.equal(cards8a[1].querySelector('.todo-card-fold').getAttribute('aria-expanded'), 'false')
  assert.equal(cards8a[0].querySelector('.todo-card-fold').textContent, '收起已完成项 · 1', '第 0 卡折叠态独立')
  await click(cards8a[1].querySelector('.todo-card-fold'))
  const cards8b = [...app.querySelectorAll('.todo-card')]
  assert.equal(cards8b[1].querySelectorAll('.todo-card-item.is-completed').length, 2, '再次点击应还原已完成行')

  await act(async () => reactRoot.unmount())
} catch (error) {
  console.error(error)
  exitCode = 1
} finally {
  dom.window.close()
}
console.log(exitCode === 0 ? '✅ UI TODO SMOKE PASSED' : '❌ UI TODO SMOKE FAILED')
process.exit(exitCode)

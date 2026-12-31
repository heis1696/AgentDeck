#!/usr/bin/env node
// UI 冒烟：A3 调度事实条（DispatchFactStrip + TurnTimeline 集成）。
// 覆盖：折叠与展开两态、六种 tone 类名、none 样式、summarize 返回 null 不渲染、
// 本地隐藏偏好（agentdeck:dispatch-fact-strip）、七类展开明细分节、多回合折叠块外挂可见位置、
// 跨度 isActive 隔离、快照模式隐藏「打开」入口与时间线搜索联动。
// 运行：node scripts/smoke-ui-dispatch-fact.mjs
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
})
const { window } = dom
for (const key of [
  'document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement',
  'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage'
]) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({
  matches: false,
  media,
  addEventListener() {},
  removeEventListener() {}
})
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

window.agentdeck = {
  settings: { get: async () => ({}), set: async (patch) => patch, onUpdated: () => () => {} },
  tasks: { events: async () => [], fileDiff: async () => null },
  skills: { list: async () => ({ root: '', skills: [] }) },
  agents: { list: async () => [], save: async (list) => list },
  presets: { list: async () => [], save: async (list) => list, newId: async () => 'p', models: async () => ({ source: 'catalog', models: [] }) }
}

const outfile = path.join(root, 'out/smoke-ui-dispatch-fact.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { DispatchFactStrip, DISPATCH_FACT_STRIP_PREF_KEY } from './src/renderer/src/components/task/DispatchFactStrip'",
      "export { TurnTimeline } from './src/renderer/src/components/task/TurnTimeline'",
      "export { buildTurnTimeline } from './src/renderer/src/hooks/turnModel'",
      "export { summarizeDispatchSpan } from './src/shared/dispatch-identity'"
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
  act,
  createElement,
  createRoot,
  DispatchFactStrip,
  DISPATCH_FACT_STRIP_PREF_KEY,
  TurnTimeline,
  buildTurnTimeline,
  summarizeDispatchSpan
} = await import(pathToFileURL(outfile).href)

const host = document.getElementById('app')
let reactRoot = createRoot(host)
const render = async (el) => {
  await act(async () => {
    reactRoot.render(el)
    await Promise.resolve()
  })
}
const unmount = async () => {
  await act(async () => {
    reactRoot.unmount()
    reactRoot = createRoot(host)
  })
}
const click = async (node) => {
  assert.ok(node, '目标点击元素存在')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}

const NOW = Date.now()
const makeSummary = (over = {}) => ({
  spanId: 'rsp_demo',
  variant: 'created',
  headline: '已建单 2',
  tone: 'ok',
  counts: {
    created: 2,
    buildFailed: 0,
    preparing: 0,
    abandoned: 0,
    rejected: 0,
    investigations: 0,
    recordsPruned: 0,
    historyCreated: 0
  },
  detail: {
    records: [],
    investigations: 0,
    recordsPruned: 0
  },
  ...over
})

console.log('1) 折叠与展开两态 + 跨 span 重置展开状态：')
localStorage.removeItem(DISPATCH_FACT_STRIP_PREF_KEY)
const mixedSummary = makeSummary({
  spanId: 'rsp_mixed',
  variant: 'mixed',
  headline: '已建单 3 · 建单失败 1',
  sub: '未受理 1',
  tone: 'warn',
  counts: {
    created: 3,
    buildFailed: 1,
    preparing: 0,
    abandoned: 1,
    rejected: 2,
    investigations: 2,
    recordsPruned: 3,
    historyCreated: 5
  },
  detail: {
    records: [
      { dispatchId: 'dsp_1', batchId: 'bat_1', channel: 'mcp', to: 'N基米', promptExcerpt: '战士技能「裂地斩」', state: 'linked', childTaskId: 'c1', childStatus: 'running', statusLabel: '执行中', statusTone: 'running', acceptedAt: NOW, attemptCount: 1, followUpCount: 0 },
      { dispatchId: 'dsp_2', batchId: 'bat_1', channel: 'mcp', to: 'H基米', promptExcerpt: '法师技能「奥术洪流」', state: 'linked', childTaskId: 'c2', childStatus: 'done', statusLabel: '已完成', statusTone: 'done', acceptedAt: NOW, attemptCount: 1, followUpCount: 0 },
      { dispatchId: 'dsp_3', batchId: 'bat_1', channel: 'mcp', to: 'ZCode-flash', promptExcerpt: '牧师技能「圣愈之环」', state: 'linked', childTaskId: 'c3', childStatus: 'queued', statusLabel: '排队中', statusTone: 'queued', acceptedAt: NOW, attemptCount: 0, followUpCount: 0 },
      { dispatchId: 'dsp_4', batchId: 'bat_1', channel: 'mcp', to: '大D老师', promptExcerpt: '游侠技能「穿云箭」', state: 'build_failed', statusLabel: '建单失败', statusTone: 'failed', failReason: '无法确认工作区隔离', acceptedAt: NOW, attemptCount: 0, followUpCount: 0 },
      { dispatchId: 'dsp_5', batchId: 'bat_1', channel: 'mcp', to: '大D老师', promptExcerpt: '已中止项', state: 'abandoned', statusLabel: '已中止', statusTone: 'cancelled', acceptedAt: NOW, attemptCount: 0, followUpCount: 0 }
    ],
    rejections: {
      count: 2,
      items: [{ code: 'guard', label: '护栏拒绝', count: 1 }, { code: 'budget', label: '额度不足', count: 1 }],
      last: { code: 'guard', label: '护栏拒绝', reason: 'to="Astra大人" 不在名下队员名单', at: NOW }
    },
    investigations: 2,
    decision: { value: 'delegate', label: '计划派单', reason: '按职业拆分并行开发', at: NOW },
    history: {
      totalCreated: 5,
      latestSpanId: 'rsp_prev',
      latestSpanOpenedAt: NOW - 600_000,
      latestRecords: [
        { dispatchId: 'dsp_h1', childTaskId: 'hc1', to: 'N基米', promptExcerpt: '历史单 1', acceptedAt: NOW - 600_000 },
        { dispatchId: 'dsp_h2', childTaskId: 'hc2', to: 'H基米', promptExcerpt: '历史单 2', acceptedAt: NOW - 590_000 },
        { dispatchId: 'dsp_h3', childTaskId: 'hc3', to: '大D老师', promptExcerpt: '历史单 3', acceptedAt: NOW - 580_000 },
        { dispatchId: 'dsp_h4', childTaskId: 'hc4', to: 'ZCode-flash', promptExcerpt: '历史单 4', acceptedAt: NOW - 570_000 }
      ]
    },
    recordsPruned: 3
  }
})
const openedIds = []
await render(createElement(DispatchFactStrip, {
  summary: mixedSummary,
  onOpenChild: (id) => openedIds.push(id)
}))

const rootEl = () => host.querySelector('.dispatch-fact')
const barBtn = () => host.querySelector('button.dispatch-fact-bar')
assert.ok(rootEl(), '渲染 .dispatch-fact 根节点')
assert.equal(rootEl().classList.contains('is-open'), false, '默认折叠（无 is-open）')
assert.equal(rootEl().classList.contains('df-warn'), true, 'warn 语气类名 df-warn')
assert.equal(barBtn().getAttribute('aria-expanded'), 'false', '默认 aria-expanded="false"')
assert.ok(barBtn().querySelector('.dispatch-fact-dot'), '含圆点')
assert.equal(barBtn().querySelector('.dispatch-fact-tag').textContent, '调度', '标签为「调度」')
assert.equal(barBtn().querySelector('.dispatch-fact-head').textContent, '已建单 3 · 建单失败 1')
assert.equal(barBtn().querySelector('.dispatch-fact-sub').textContent, '· 未受理 1', '副句前带「· 」')
assert.equal(barBtn().querySelector('.dispatch-fact-caret').textContent, '›', '箭头字符')
assert.ok(host.querySelector('.dispatch-fact-body') === null, '折叠态不挂载 .dispatch-fact-body')

await click(barBtn())
assert.equal(rootEl().classList.contains('is-open'), true, '点击后加 is-open')
assert.equal(barBtn().getAttribute('aria-expanded'), 'true', '展开态 aria-expanded="true"')
const body = host.querySelector('.dispatch-fact-body')
assert.ok(body, '展开态出现 .dispatch-fact-body')

// 验证全部 5 种 statusTone 胶囊类名、failReason 与可点击行
assert.ok(body.querySelector('.df-state.s-running')?.textContent === '执行中')
assert.ok(body.querySelector('.df-state.s-done')?.textContent === '已完成')
assert.ok(body.querySelector('.df-state.s-queued')?.textContent === '排队中')
assert.ok(body.querySelector('.df-state.s-failed')?.textContent === '建单失败')
assert.ok(body.querySelector('.df-state.s-cancelled')?.textContent === '已中止')
assert.ok(body.querySelector('.df-note.df-row-note')?.textContent.includes('无法确认工作区隔离'), 'failReason 以 .df-note 显示')
const actionRows = [...body.querySelectorAll('button.df-row.df-row-action')]
assert.equal(actionRows.length, 3, '仅带 childTaskId 的 3 条开发派单整行可点击')
await click(actionRows[0])
assert.deepEqual(openedIds, ['c1'], '点击整行调用 onOpenChild(childTaskId)')

// 验证未受理、只读调查、领队说明、归档提示；且因 counts.created >= 1，即使带 detail.history 也不渲染「最近一批交付」分节（断言 e）
assert.ok(body.textContent.includes('未受理 2'))
assert.ok(body.textContent.includes('护栏拒绝') && body.textContent.includes('额度不足'))
assert.ok(body.textContent.includes('to="Astra大人" 不在名下队员名单'))
assert.ok(body.textContent.includes('只读调查 2 单'))
assert.ok(body.textContent.includes('领队说明') && body.textContent.includes('计划派单') && body.textContent.includes('按职业拆分并行开发'))
assert.equal(body.textContent.includes('最近一批交付'), false, 'e: counts.created >= 1 时不渲染「最近一批交付」分节')
assert.equal(body.querySelectorAll('button.df-link').length, 0, 'e: counts.created >= 1 时不渲染历史交付「打开」入口')
assert.equal(body.textContent.includes('历史单 1'), false, 'e: counts.created >= 1 时不列出历史交付记录')
assert.ok(body.textContent.includes('另有 3 条记录已归档'), 'recordsPruned > 0 提示已归档条数')

// 再次点击折叠
await click(barBtn())
assert.equal(rootEl().classList.contains('is-open'), false)
assert.equal(barBtn().getAttribute('aria-expanded'), 'false')
assert.ok(host.querySelector('.dispatch-fact-body') === null, "host.querySelector('.dispatch-fact-body') 应为 null")

console.log('1b) 历史交付分节按 counts.created === 0 条件显示（断言 e 端到端 & 断言 f）：')
// 断言 e 端到端：经 summarizeDispatchSpan 真实聚合出的已建单跨度（带 detail.history）展开后同样不显示「最近一批交付」
const twoCreatedLedger = {
  v: 1,
  spans: [
    { id: 'rsp_early', segmentId: 'seg_e', origin: 'create', openedAt: NOW - 300_000, leaderCapable: true, closedAt: NOW - 200_000, closeState: 'settled' },
    { id: 'rsp_later', segmentId: 'seg_e', origin: 'followup', openedAt: NOW - 100_000, leaderCapable: true }
  ],
  records: [
    {
      dispatchId: 'dsp_early_1', requestSpanId: 'rsp_early', batchId: 'bat_e1', originRunId: 'run_e1',
      requestKey: 'ke1', requestKeyVersion: 1, channel: 'mcp', to: 'N基米', promptDigest: '0123456789abcdef',
      promptExcerpt: '更早跨度的历史单', acceptedAt: NOW - 290_000, state: 'linked', childTaskId: 'ec1', linkedAt: NOW - 289_000
    },
    {
      dispatchId: 'dsp_later_1', requestSpanId: 'rsp_later', batchId: 'bat_e2', originRunId: 'run_e2',
      requestKey: 'ke2', requestKeyVersion: 1, channel: 'mcp', to: 'H基米', promptDigest: 'fedcba9876543210',
      promptExcerpt: '本跨度的已建单', acceptedAt: NOW - 90_000, state: 'linked', childTaskId: 'ec2', linkedAt: NOW - 89_000
    }
  ]
}
const summarizedCreatedWithHistory = summarizeDispatchSpan(twoCreatedLedger, 'rsp_later', { leaderCapable: true, isActive: false })
assert.ok(summarizedCreatedWithHistory && summarizedCreatedWithHistory.counts.created === 1 && summarizedCreatedWithHistory.detail.history,
  'e 端到端前置：聚合函数在 counts.created === 1 时仍附带 detail.history')
await render(createElement(DispatchFactStrip, {
  summary: summarizedCreatedWithHistory,
  onOpenChild: (id) => openedIds.push(id)
}))
await click(barBtn())
const createdBody = host.querySelector('.dispatch-fact-body')
assert.ok(createdBody && createdBody.textContent.includes('开发派单') && createdBody.textContent.includes('本跨度的已建单'),
  'e 端到端：展开后正常显示本跨度「开发派单」')
assert.equal(createdBody.textContent.includes('最近一批交付'), false, 'e 端到端：不显示「最近一批交付」分节')
assert.equal(createdBody.querySelectorAll('button.df-link').length, 0, 'e 端到端：无历史交付「打开」按钮')

// 断言 f1：counts.created === 0 且带 detail.history（「本次未派」variant=history），含封顶 3 条 + 另有 2 张 + 打开入口
const historyOnlySummary = makeSummary({
  spanId: 'rsp_history_only',
  variant: 'history',
  headline: '本次未派',
  sub: '查看历史交付',
  tone: 'neutral',
  counts: {
    created: 0,
    buildFailed: 0,
    preparing: 0,
    abandoned: 0,
    rejected: 0,
    investigations: 0,
    recordsPruned: 0,
    historyCreated: 5
  },
  detail: {
    records: [],
    investigations: 0,
    recordsPruned: 0,
    history: mixedSummary.detail.history
  }
})
await render(createElement(DispatchFactStrip, {
  summary: historyOnlySummary,
  onOpenChild: (id) => openedIds.push(id)
}))
await click(barBtn())
const historyBody = host.querySelector('.dispatch-fact-body')
assert.ok(historyBody && historyBody.textContent.includes('最近一批交付 ·'), 'f1 本次未派展开后显示「最近一批交付」分节')
const openLinks = [...historyBody.querySelectorAll('button.df-link')]
assert.equal(openLinks.length, 3, 'f1 历史交付最多列 3 条并各带「打开」按钮')
assert.equal(openLinks.every((btn) => btn.textContent === '打开'), true, 'f1 按钮文案为「打开」')
assert.equal(historyBody.textContent.includes('历史单 4'), false, 'f1 第 4 条历史记录不直接展开')
assert.ok(historyBody.textContent.includes('另有 2 张'), 'f1 历史交付总数 5 展示 3 条后提示另有 2 张')
await click(openLinks[1])
assert.deepEqual(openedIds, ['c1', 'hc2'], 'f1 点击历史交付「打开」调用 onOpenChild')

// 断言 f2：counts.created === 0 且带 detail.history（「自行处理」variant=explained），同时显示领队说明与最近一批交付及打开入口
const explainedWithHistorySummary = makeSummary({
  spanId: 'rsp_explained_history',
  variant: 'explained',
  headline: '自行处理',
  sub: '只改冷却参数',
  tone: 'neutral',
  counts: {
    created: 0,
    buildFailed: 0,
    preparing: 0,
    abandoned: 0,
    rejected: 0,
    investigations: 0,
    recordsPruned: 0,
    historyCreated: 5
  },
  detail: {
    records: [],
    investigations: 0,
    recordsPruned: 0,
    decision: { value: 'self', label: '自行处理', reason: '只改冷却参数', at: NOW },
    history: mixedSummary.detail.history
  }
})
await render(createElement(DispatchFactStrip, {
  summary: explainedWithHistorySummary,
  onOpenChild: (id) => openedIds.push(id)
}))
await click(barBtn())
const explainedBody = host.querySelector('.dispatch-fact-body')
assert.ok(explainedBody && explainedBody.textContent.includes('领队说明') && explainedBody.textContent.includes('只改冷却参数'),
  'f2 自行处理展开后保留「领队说明」分节')
assert.ok(explainedBody.textContent.includes('最近一批交付 ·'), 'f2 自行处理展开后显示「最近一批交付」分节')
const explainedOpenLinks = [...explainedBody.querySelectorAll('button.df-link')]
assert.equal(explainedOpenLinks.length, 3, 'f2 自行处理的历史交付显示「打开」入口')
await click(explainedOpenLinks[0])
assert.deepEqual(openedIds, ['c1', 'hc2', 'hc1'], 'f2 点击自行处理下的历史交付「打开」调用 onOpenChild')

console.log('2) 六种 tone 类名 + none 样式 + 不可查只显示说明 + 未来新变体（aborted）兼容：')
const toneCases = [
  ['ok', 'df-ok'],
  ['progress', 'df-progress'],
  ['warn', 'df-warn'],
  ['fail', 'df-fail'],
  ['neutral', ''],
  ['unknown', 'df-unknown']
]
const ALL_TONE_CLASSES = ['df-ok', 'df-progress', 'df-warn', 'df-fail', 'df-unknown']
for (const [tone, expectedCls] of toneCases) {
  await render(createElement(DispatchFactStrip, {
    summary: makeSummary({ spanId: `rsp_${tone}`, variant: 'created', tone, headline: `标题-${tone}` })
  }))
  const el = rootEl()
  assert.ok(el, `tone=${tone} 正常渲染`)
  for (const cls of ALL_TONE_CLASSES) {
    assert.equal(el.classList.contains(cls), cls === expectedCls, `tone=${tone} 类名 ${cls} 精准匹配`)
  }
  assert.equal(el.classList.contains('df-none'), false, '非 none 变体不加 df-none')
}

// none 样式
await render(createElement(DispatchFactStrip, {
  summary: makeSummary({
    spanId: 'rsp_none',
    variant: 'none',
    tone: 'neutral',
    headline: '本次未发起开发派单',
    sub: '未记录原因'
  })
}))
assert.equal(rootEl().classList.contains('df-none'), true, 'variant=none 附加 df-none')
for (const cls of ALL_TONE_CLASSES) assert.equal(rootEl().classList.contains(cls), false, 'none 不带语气类名')
await click(barBtn())
assert.ok(host.querySelector('.dispatch-fact-body .df-note'), 'none 展开后显示说明而非空卡')

// unavailable 只显示 unavailableNote，不泄漏其他分节
await render(createElement(DispatchFactStrip, {
  summary: makeSummary({
    spanId: 'rsp_unavail',
    variant: 'unavailable',
    tone: 'unknown',
    headline: '调度记录暂不可查',
    detail: {
      records: mixedSummary.detail.records,
      rejections: mixedSummary.detail.rejections,
      investigations: 2,
      recordsPruned: 5,
      unavailableNote: '这一段的调度记录缺失或已归档，无法判断当时是否派过单。这不代表没有派单。'
    }
  })
}))
assert.equal(rootEl().classList.contains('df-unknown'), true)
await click(barBtn())
const unavailSections = host.querySelectorAll('.dispatch-fact-body .df-section')
assert.equal(unavailSections.length, 1, '不可查态只渲染 1 个说明分节')
assert.ok(unavailSections[0].textContent.includes('这不代表没有派单'))
assert.equal(host.querySelector('.dispatch-fact-body').textContent.includes('开发派单'), false, '不可查态不渲染开发派单分节')

// 兼容并行补丁单新增的 aborted 变体（不靠 variant 穷举）
await render(createElement(DispatchFactStrip, {
  summary: makeSummary({
    spanId: 'rsp_aborted',
    variant: 'aborted',
    tone: 'neutral',
    headline: '已受理 1',
    sub: '已中止'
  })
}))
assert.equal(barBtn().querySelector('.dispatch-fact-head').textContent, '已受理 1')
assert.equal(barBtn().querySelector('.dispatch-fact-sub').textContent, '· 已中止')
assert.equal(rootEl().classList.contains('df-none'), false)

console.log('3) summarize 返回 null 不渲染 & 本地偏好 agentdeck:dispatch-fact-strip="off" 隐藏：')
await render(createElement(DispatchFactStrip, { summary: null }))
assert.equal(host.innerHTML, '', 'summary=null 时零 DOM 输出')

const nullFromSummarize = summarizeDispatchSpan(
  { v: 1, spans: [{ id: 'rsp_active', segmentId: 'seg_1', origin: 'create', openedAt: NOW, leaderCapable: true }], records: [] },
  'rsp_active',
  { leaderCapable: true, isActive: true }
)
assert.equal(nullFromSummarize, null, '活跃未派单跨度 summarizeDispatchSpan 返回 null')
await render(createElement(DispatchFactStrip, { summary: nullFromSummarize }))
assert.equal(host.innerHTML, '', 'summarize 返回 null 时不渲染')

localStorage.setItem(DISPATCH_FACT_STRIP_PREF_KEY, 'off')
await render(createElement(DispatchFactStrip, { summary: mixedSummary }))
assert.equal(host.innerHTML, '', '偏好为 off 时整条不渲染')
localStorage.removeItem(DISPATCH_FACT_STRIP_PREF_KEY)
await render(createElement(DispatchFactStrip, { summary: mixedSummary }))
assert.ok(rootEl(), '清除 off 偏好后恢复显示')

console.log('4) TurnTimeline 集成（折叠块外挂可见 + isActive 跨度隔离 + 快照无打开入口 + 搜索联动）：')
await unmount()
const ledger = {
  v: 1,
  spans: [
    { id: 'rsp_1', segmentId: 'seg_t1', origin: 'create', openedAt: NOW - 120_000, leaderCapable: true, closedAt: NOW - 60_000, closeState: 'settled' },
    { id: 'rsp_2', segmentId: 'seg_t1', origin: 'followup', openedAt: NOW - 30_000, leaderCapable: true, decision: { value: 'self', reason: '只改冷却参数', at: NOW - 20_000 } }
  ],
  records: [
    {
      dispatchId: 'dsp_r1',
      requestSpanId: 'rsp_1',
      batchId: 'bat_1',
      originRunId: 'run_1',
      requestKey: 'k1',
      requestKeyVersion: 1,
      channel: 'mcp',
      to: 'N基米',
      promptDigest: '0123456789abcdef',
      promptExcerpt: '战士技能「裂地斩」实现',
      acceptedAt: NOW - 115_000,
      state: 'linked',
      childTaskId: 'child_1',
      linkedAt: NOW - 114_000
    }
  ]
}
const timelineEvents = [
  { seq: 1, ts: NOW - 120_000, kind: 'user', text: '做战士技能', data: { requestSpan: { id: 'rsp_1', opened: true, leaderCapable: true } } },
  { seq: 2, ts: NOW - 118_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'started' } },
  { seq: 3, ts: NOW - 117_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'result', ok: true, durationMs: 12 } },
  { seq: 4, ts: NOW - 116_000, kind: 'final', text: '已派给 N基米' },
  { seq: 5, ts: NOW - 90_000, kind: 'status', type: 'agentdeck.feedback', text: '第 1 轮结果已回灌', data: { channel: 'delegate', boundary: 'turn-start' } },
  { seq: 6, ts: NOW - 85_000, kind: 'final', text: '第一轮审核通过' },
  { seq: 7, ts: NOW - 65_000, kind: 'status', type: 'agentdeck.feedback', text: '第 2 轮结果已回灌', data: { channel: 'delegate', boundary: 'turn-start' } },
  { seq: 8, ts: NOW - 60_000, kind: 'final', text: '技能已合入完成' },
  { seq: 9, ts: NOW - 30_000, kind: 'user', text: '冷却改成 6 秒', data: { requestSpan: { id: 'rsp_2', opened: true, leaderCapable: true } } },
  { seq: 10, ts: NOW - 20_000, kind: 'final', text: '已改成 6 秒' }
]
const tlModel = buildTurnTimeline(timelineEvents, '')
assert.equal(tlModel.turns.length, 4)

const childTasks = [
  { id: 'child_1', parentTaskId: 'leader_1', title: '裂地斩', prompt: '', workdir: '', backend: 'agy', status: 'done', dispatchId: 'dsp_r1', createdAt: NOW - 114_000 }
]
const focusedNodes = []
const baseTask = {
  id: 'leader_1',
  title: '领队任务',
  prompt: '',
  workdir: '',
  backend: 'claude',
  status: 'done',
  requestSpanId: 'rsp_2',
  dispatchLedger: ledger,
  createdAt: NOW - 120_000
}

await render(createElement(TurnTimeline, {
  task: baseTask,
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))

// 第 1 跨度被折叠进 .turn-process-fold，但事实条在折叠块之外且紧跟最终回复之后
const strips = [...host.querySelectorAll('.dispatch-fact')]
assert.equal(strips.length, 2, '两个跨度各渲染 1 条事实条（3 轮合并跨度只有 1 条）')
const fold = host.querySelector('#turn-0 .turn-process-fold')
const firstFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(fold && firstFinal, '第 1 跨度触发外层 .turn-process-fold 折叠')
assert.equal(fold.contains(strips[0]), false, '事实条绝不被 .turn-process-fold 折叠块吞掉')
assert.ok(
  (firstFinal.compareDocumentPosition(strips[0]) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '第 1 跨度事实条位于最终回复之后'
)
assert.equal(strips[0].querySelector('.dispatch-fact-head').textContent, '已建单 1')
assert.equal(strips[1].querySelector('.dispatch-fact-head').textContent, '自行处理')
assert.equal(strips[1].querySelector('.dispatch-fact-sub').textContent, '· 只改冷却参数')

// 点击第 1 条事实条展开并点行跳转子单；再展开第 2 条（自行处理，counts.created === 0）验证「最近一批交付」与「打开」入口
await click(strips[0].querySelector('.dispatch-fact-bar'))
assert.ok(strips[0].querySelector('.df-state.s-done')?.textContent === '已完成', '从 childTasks 读取实时子单状态')
assert.equal(strips[0].textContent.includes('最近一批交付'), false, '时间线中已建单跨度展开后不含「最近一批交付」')
await click(strips[0].querySelector('button.df-row.df-row-action'))
assert.deepEqual(focusedNodes, ['child_1'], '点击明细行沿用时间线 onFocusNode 进入子单')
await click(strips[1].querySelector('.dispatch-fact-bar'))
assert.ok(strips[1].textContent.includes('最近一批交付 ·'), '时间线中自行处理跨度（counts.created === 0）展开后显示「最近一批交付」')
const timelineHistoryOpenBtn = strips[1].querySelector('button.df-link')
assert.equal(timelineHistoryOpenBtn?.textContent, '打开', '时间线中自行处理跨度的历史交付含「打开」入口')
await click(timelineHistoryOpenBtn)
assert.deepEqual(focusedNodes, ['child_1', 'child_1'], '点击时间线历史交付「打开」调用 onFocusNode 进入子单')

// isActive 跨度隔离：任务在 rsp_2 上 running 时，rsp_2 未派单（explained）隐藏，但旧跨度 rsp_1 照常显示；
// 即使旧跨度 rsp_1 本身也是未派单类（explained），也不能被新跨度 rsp_2 的 running 隐藏！
const twoExplainedLedger = {
  v: 1,
  spans: [
    { id: 'rsp_1', segmentId: 'seg_t1', origin: 'create', openedAt: NOW - 120_000, leaderCapable: true, closedAt: NOW - 60_000, closeState: 'settled', decision: { value: 'self', reason: '旧跨度自行处理', at: NOW - 70_000 } },
    { id: 'rsp_2', segmentId: 'seg_t1', origin: 'followup', openedAt: NOW - 30_000, leaderCapable: true, decision: { value: 'self', reason: '新跨度自行处理', at: NOW - 20_000 } }
  ],
  records: []
}
await render(createElement(TurnTimeline, {
  task: { ...baseTask, status: 'running', requestSpanId: 'rsp_2', dispatchLedger: twoExplainedLedger },
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))
const activeRunStrips = [...host.querySelectorAll('.dispatch-fact')]
assert.equal(activeRunStrips.length, 1, '新跨度 rsp_2 运行中抑制自身未派单类，但旧跨度 rsp_1 的未派单结论不被隐藏')
assert.equal(activeRunStrips[0].getAttribute('data-span-id'), 'rsp_1')
assert.equal(activeRunStrips[0].querySelector('.dispatch-fact-sub').textContent, '· 旧跨度自行处理')

// queued 状态同样视为活跃
await render(createElement(TurnTimeline, {
  task: { ...baseTask, status: 'queued', requestSpanId: 'rsp_2', dispatchLedger: twoExplainedLedger },
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))
assert.equal(host.querySelectorAll('.dispatch-fact').length, 1, 'queued 状态同样抑制当前跨度未派单类并保留旧跨度结论')

// 快照模式：照常渲染，但不可跳转（无 button.df-row-action，无 button.df-link「打开」）
await render(createElement(TurnTimeline, {
  task: baseTask,
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  snapshotOnly: true,
  snapshotStatus: 'done',
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))
const snapStrips = [...host.querySelectorAll('.dispatch-fact')]
assert.equal(snapStrips.length, 2, '快照模式下事实条照常渲染')
await click(snapStrips[0].querySelector('.dispatch-fact-bar'))
await click(snapStrips[1].querySelector('.dispatch-fact-bar'))
assert.equal(host.querySelectorAll('button.df-row-action').length, 0, '快照模式下开发派单行不渲染跳转按钮')
assert.equal(host.querySelectorAll('button.df-link').length, 0, '快照模式下历史交付不显示「打开」入口')

// 时间线搜索：可搜到事实条的摘录与说明
await render(createElement(TurnTimeline, {
  task: baseTask,
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))
await click(host.querySelector('.chat-search-trigger'))
const searchInput = host.querySelector('.chat-search-bar input')
await act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(searchInput, '战士技能「裂地斩」实现')
  searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
})
assert.equal(host.querySelector('.chat-search-count').textContent, '–/1', '时间线页内搜索可命中调度事实条摘录')

// 本地偏好为 off 时，TurnTimeline 内也不渲染任何事实条
await unmount()
localStorage.setItem(DISPATCH_FACT_STRIP_PREF_KEY, 'off')
await render(createElement(TurnTimeline, {
  task: baseTask,
  turns: tlModel.turns,
  detachedMonitors: tlModel.detachedMonitors,
  activeNav: 3,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {},
  childTasks,
  onFocusNode: (id) => focusedNodes.push(id)
}))
assert.equal(host.querySelectorAll('.dispatch-fact').length, 0, '偏好 off 时时间线不渲染事实条')
localStorage.removeItem(DISPATCH_FACT_STRIP_PREF_KEY)

await unmount()
dom.window.close()
console.log('\n✅ UI DISPATCH FACT SMOKE PASSED')

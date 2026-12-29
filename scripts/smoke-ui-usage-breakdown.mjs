#!/usr/bin/env node
/**
 * scripts/smoke-ui-usage-breakdown.mjs — 用量构成 UI 与配额趋势提示冒烟（AGENT-HUD ⑭ §7.2 / 第三批）
 *
 * 真实组件 + JSDOM + 离线假桥 + 固定假时钟，验收：
 *   1. 费用实报覆盖率：金额、tasksWithCost ÷ runs 覆盖行，实报 $0 与「未知」分开；
 *   2. 缓存命中率：只建立在明确上报的 cacheInputTokens 上，分母 0/缺失不报 0%；
 *   3. 五类互斥分项堆叠条 + 图例数字 + aria 文案；模型分色堆叠、仅总量行与截断说明；
 *   4. 旧快照（无任何新字段）整段缺省，不编造；
 *   5. QuotaTrendHint 可信判定：无数据/staleReason/样本不足/速率异常/观察过期/重置已过/
 *      耗尽不在未来/耗尽晚于重置 全部不展示；展示时时刻由传入 now（假时钟）推导；
 *   6. 视图路径：UsageView 页、QuotaMatrix 矩阵窗口、SubscriptionPanel 普通窗口三处接入。
 *
 * 运行：node scripts/smoke-ui-usage-breakdown.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Element', 'Event', 'MouseEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 400, height: 24 }] }

const networkCalls = []
const refuseNetwork = (...args) => {
  networkCalls.push(args)
  throw new Error('usage breakdown smoke must stay offline')
}
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-ui-usage-breakdown.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/usage-breakdown/bridge'",
      "import './scripts/fixtures/usage-breakdown/panel-state'",
      "export { act, createElement, StrictMode } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { UsageView } from './src/renderer/src/components/UsageView'",
      "export { UsageBreakdown, USAGE_CATEGORIES, fmtCostUsd } from './src/renderer/src/components/usage/UsageBreakdown'",
      "export { QuotaTrendHint, resolveQuotaTrendView } from './src/renderer/src/components/usage/QuotaTrendHint'",
      "export { QuotaMatrix } from './src/renderer/src/components/usage/QuotaMatrix'",
      "export { SubscriptionPanel } from './src/renderer/src/components/usage/SubscriptionPanel/SubscriptionPanel'",
      "export { getUsageBreakdownBridge, breakdownSummary } from './scripts/fixtures/usage-breakdown/bridge'",
      "export { makeQuotaWindow, makeAccount, makeMonitorState } from './scripts/fixtures/usage-breakdown/panel-state'"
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
  createElement: h,
  StrictMode,
  createRoot,
  UsageView,
  UsageBreakdown,
  USAGE_CATEGORIES,
  fmtCostUsd,
  QuotaTrendHint,
  resolveQuotaTrendView,
  QuotaMatrix,
  SubscriptionPanel,
  getUsageBreakdownBridge,
  breakdownSummary,
  makeQuotaWindow,
  makeAccount,
  makeMonitorState
} = await import(pathToFileURL(outfile).href)

const bridge = getUsageBreakdownBridge()

/* ------------------------------------------------------------ 固定假时钟：远隔真实时间，验证趋势文本由 now 推导 */
const BASE = 1_900_000_000_000
const origDateNow = Date.now
const origSetTimeout = globalThis.setTimeout
Date.now = () => BASE
window.Date.now = () => BASE
const HOUR = 3_600_000
const MINUTE = 60_000
const clockAt = (ts) => {
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** 可信趋势种子：观测于 10 分钟前、有效期 30 分钟、5 个样本、每小时 6 个百分点、预计 100 分钟后耗尽、3 小时后重置 */
const EXHAUSTION_AT = BASE + 100 * MINUTE
const validTrend = () => ({
  observedAt: BASE - 10 * MINUTE,
  validUntil: BASE + 30 * MINUTE,
  sampleCount: 5,
  budgetPerHour: 6,
  exhaustionAt: EXHAUSTION_AT
})

/* ------------------------------------------------------------ 挂载与查询辅助 */
const host = document.getElementById('app')
let reactRoot = null
const consoleErrors = []
const origConsoleError = console.error
console.error = (...args) => { consoleErrors.push(args.map(String).join(' ')) }
const unhandled = []
const onUnhandled = (reason) => { unhandled.push(String(reason)) }
process.on('unhandledRejection', onUnhandled)

async function mount(element) {
  host.innerHTML = ''
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(h(StrictMode, null, element))
  })
}

async function unmount() {
  if (!reactRoot) return
  await act(async () => {
    reactRoot.render(null)
    reactRoot.unmount()
  })
  reactRoot = null
  host.innerHTML = ''
}

const textOf = (selector) => document.querySelector(selector)?.textContent ?? null
const query = (selector) => document.querySelector(selector)
const exists = (selector) => query(selector) !== null

async function waitFor(getValue, label, timeoutMs = 3000) {
  const deadline = origDateNow() + timeoutMs
  while (origDateNow() < deadline) {
    const value = getValue()
    if (value) return value
    await new Promise((resolve) => origSetTimeout(resolve, 10))
  }
  throw new Error(`waitFor 超时：${label}`)
}

/** 挂 UsageView 并等到汇总落地（页脚渲染才算成功快照） */
async function mountUsageView() {
  await mount(h(UsageView))
  await waitFor(() => query('[data-usage-scope]'), 'UsageView 汇总落地')
}

let failed = false

try {
  /* ======================================== 1. 费用实报覆盖率 + 缓存命中率 + 五类分项 + 模型堆叠（完整数据） */
  bridge.reset()
  bridge.setDefault(breakdownSummary({
    runs: 10,
    tasksWithCost: 8,
    costUsd: 3.42,
    freshInput: 25_000,
    cacheRead: 64_000,
    cacheWrite: 11_000,
    visibleOutput: 16_000,
    reasoning: 4_000,
    cacheInputTokens: 100_000,
    modelUsage: [
      { model: 'Sonnet', totalTokens: 80_000, freshInput: 25_000, cacheRead: 64_000, cacheWrite: 11_000, visibleOutput: 16_000, reasoning: 4_000, costUsd: 3.2 },
      { model: 'Haiku', totalTokens: 40_000, freshInput: 10_000, cacheRead: 24_000, cacheWrite: 4_000, visibleOutput: 1_000, reasoning: 1_000, costUsd: 0.22 }
    ]
  }))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '$3.42', '费用金额应展示实报值')
  assert.equal(textOf('[data-ub-cost-sub]'), '覆盖 8 / 10 次运行 · 80%', '覆盖率 = tasksWithCost ÷ runs')
  assert.equal(textOf('[data-ub-cache-figure]'), '64.0%', '缓存命中率 = cacheRead ÷ cacheInputTokens')
  assert.equal(textOf('[data-ub-cache-sub]'), '读取 64.0k / 可统计输入 100.0k', '命中率副行给出分子分母')
  assert.equal(query('[data-ub-bar]')?.children.length, 5, '五类互斥分项应铺满堆叠条')
  const legendText = textOf('[data-ub-legend]')
  for (const [label, value] of [['新输入', '25.0k'], ['缓存读取', '64.0k'], ['缓存写入', '11.0k'], ['可见输出', '16.0k'], ['推理', '4.0k']]) {
    assert.ok(legendText?.includes(`${label} ${value}`), `图例应含 ${label} ${value}`)
  }
  assert.equal(query('[data-ub-bar]')?.getAttribute('aria-label'),
    '新输入 25.0k、缓存读取 64.0k、缓存写入 11.0k、可见输出 16.0k、推理 4.0k，共 120.0k tokens',
    '堆叠条 aria 文案应可访问')
  assert.equal(textOf('[data-usage-breakdown] .us-subtle'), '按上报明细统计', '五类齐全时按上报明细统计')
  const sonnetRow = query('[data-ub-models] [data-model="Sonnet"]')
  assert.ok(sonnetRow, '模型行应渲染模型名')
  assert.equal(sonnetRow?.getAttribute('data-model'), 'Sonnet')
  assert.ok(sonnetRow?.textContent?.includes('80.0k'), '模型行应含总量数字')
  assert.ok(sonnetRow?.getAttribute('aria-label')?.includes('Sonnet 80.0k tokens：'), '模型行 aria 应含模型名与总量')
  assert.ok(sonnetRow?.getAttribute('aria-label')?.includes('缓存读取 64.0k'), '模型行 aria 应含分项明细')
  assert.ok(sonnetRow?.getAttribute('aria-label')?.includes('$3.20'), '模型行 aria 应含模型费用')
  assert.ok(exists('[data-ub-models] [data-model="Haiku"]'), '第二个模型行应渲染')
  assert.equal(query('[data-ub-models]')?.querySelectorAll('[data-model]').length, 2, '两条模型行')
  await unmount()
  console.log('PASS [1] 费用覆盖率/缓存命中率/五类分项/模型堆叠完整路径')

  /* ======================================== 2. 实报 $0 与「未知」分开 */
  bridge.reset()
  bridge.setDefault(breakdownSummary({ runs: 5, tasksWithCost: 2, costUsd: 0, cacheInputTokens: 1000, cacheRead: 250 }))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '$0.00', '实报 $0 必须显示 $0.00，不得写成未知')
  assert.equal(textOf('[data-ub-cost-sub]'), '覆盖 2 / 5 次运行 · 40%', '实报 $0 也计入覆盖')
  assert.ok(!textOf('[data-usage-breakdown]')?.includes('未知'), '有实报时不得出现「未知」')
  assert.equal(textOf('[data-ub-cache-figure]'), '25.0%', '命中率正常计算')
  await unmount()

  bridge.reset()
  bridge.setDefault(breakdownSummary({ runs: 4, tasksWithCost: 0, costUsd: 0, cacheInputTokens: 0, cacheRead: 0 }))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '未知', '无任何实报时费用是未知，不是 $0.00')
  assert.equal(textOf('[data-ub-cost-sub]'), '覆盖 0 / 4 次运行 · 0% · 暂无费用上报', '未知行给出 0 覆盖与说明')
  assert.equal(textOf('[data-ub-cache-figure]'), '—', '分母为 0 时不报命中率')
  assert.ok(!textOf('[data-ub-cache-figure]')?.includes('%'), '分母 0/未知绝不报 0%')
  assert.equal(textOf('[data-ub-cache-sub]'), '没有可统计输入的运行 · 命中率不适用', '分母 0 说明口径')
  assert.ok(!exists('[data-ub-bar]'), '全 0 分项不渲染空堆叠条')
  await unmount()
  console.log('PASS [2] 实报 $0 与未知分开、缓存分母 0 不报 0%')

  /* ======================================== 3. 缓存读取缺失 / 输入缺失的缺省口径 */
  bridge.reset()
  bridge.setDefault(breakdownSummary({ runs: 3, tasksWithCost: 1, costUsd: 0.5, cacheInputTokens: 5_000 }))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cache-figure]'), '—', '缺缓存读取时不计算命中率')
  assert.equal(textOf('[data-ub-cache-sub]'), '可统计输入 5.0k · 缓存读取未上报', '缺分子说明口径')
  await unmount()

  bridge.reset()
  bridge.setDefault(breakdownSummary({ runs: 3, tasksWithCost: 1, costUsd: 0.5, cacheRead: 4_000 }))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cache-figure]'), '—', '缺 cacheInputTokens 时不算命中率')
  assert.equal(textOf('[data-ub-cache-sub]'), '可统计输入未上报 · 命中率不适用', '缺分母说明口径')
  await unmount()
  console.log('PASS [3] 缓存字段单侧缺失不编造')

  /* ======================================== 4. 旧快照（无任何新字段）整段缺省 */
  bridge.reset()
  bridge.setDefault(breakdownSummary({ runs: 3, legacy: true }))
  await mountUsageView()
  assert.ok(!exists('[data-usage-breakdown]'), '旧快照不渲染消耗构成面板')
  assert.ok(!exists('[data-ub-cost-figure]'), '旧快照不渲染费用卡')
  assert.ok(!exists('[data-ub-cache-figure]'), '旧快照不渲染缓存卡')
  await unmount()
  console.log('PASS [4] 旧快照整段缺省不编造')

  /* ======================================== 5. 模型行仅总量与截断说明 */
  bridge.reset()
  bridge.setDefault(breakdownSummary({
    runs: 6,
    tasksWithCost: 6,
    costUsd: 2,
    freshInput: 1_000,
    cacheInputTokens: 2_000,
    cacheRead: 1_000,
    modelUsage: [
      { model: 'GPT', totalTokens: 5_000 },
      { model: 'Mini', totalTokens: 500, freshInput: 500 }
    ]
  }))
  await mountUsageView()
  const gptRow = query('[data-ub-models] [data-model="GPT"]')
  assert.ok(gptRow, '仅总量模型行应渲染')
  assert.ok(gptRow?.getAttribute('aria-label')?.includes('仅总量，无分类明细'), '仅总量行 aria 说明覆盖')
  assert.equal(textOf('[data-ub-models-note]'), '1 个模型仅上报总量', '仅总量行数说明')
  await unmount()

  bridge.reset()
  bridge.setDefault(breakdownSummary({
    runs: 8,
    tasksWithCost: 8,
    costUsd: 1,
    freshInput: 100,
    modelUsage: Array.from({ length: 10 }, (_, i) => ({ model: `m-${i}`, totalTokens: 1000 + i }))
  }))
  await mountUsageView()
  assert.equal(query('[data-ub-models]')?.querySelectorAll('[data-model]').length, 8, '模型行按上限截断')
  assert.ok(textOf('[data-ub-models-note]')?.includes('其余 2 个模型未展示'), '截断行数注明余量')
  await unmount()
  console.log('PASS [5] 模型仅总量与截断说明')

  /* ======================================== 6. QuotaTrendHint 可信判定（纯函数全分支） */
  const view = (w, now = BASE) => resolveQuotaTrendView(w, now)
  const okView = view(makeQuotaWindow({ trend: validTrend(), resetAt: BASE + 3 * HOUR }))
  assert.equal(okView.visible, true, '可信趋势应可见')
  assert.equal(okView.budgetText, '每小时可用 6%', '预算文案（整数不带小数）')
  assert.equal(okView.exhaustionText, `按近期耗速预计 ${clockAt(EXHAUSTION_AT)} 耗尽`, '耗尽预测时刻由 now 推导')
  assert.ok(okView.tooltip?.includes('5 次采样'), 'tooltip 说明采样数')
  assert.equal(view(makeQuotaWindow({ trend: { ...validTrend(), budgetPerHour: 6.25 }, resetAt: BASE + 3 * HOUR })).budgetText,
    '每小时可用 6.3%', '非整数预算保留一位小数')
  assert.equal(view(makeQuotaWindow({})).visible, false, '无 trend 不展示')
  assert.equal(view(makeQuotaWindow({ trend: validTrend(), staleReason: 'rate-limited', resetAt: BASE + 3 * HOUR })).visible, false,
    'staleReason 时趋势不可信')
  const single = view(makeQuotaWindow({ trend: { ...validTrend(), sampleCount: 1 }, resetAt: BASE + 3 * HOUR }))
  assert.equal(single.visible, true, '单样本有匀速预算')
  assert.equal(single.exhaustionText, null, '单样本不能推断耗尽时间')
  assert.equal(view(makeQuotaWindow({ trend: { ...validTrend(), budgetPerHour: 0 }, resetAt: BASE + 3 * HOUR })).visible, false,
    '零速率是异常样本')
  assert.equal(view(makeQuotaWindow({ trend: { ...validTrend(), validUntil: BASE - 1 }, resetAt: BASE + 3 * HOUR })).visible, false,
    '观察过期（validUntil 已到）不展示')
  assert.equal(view(makeQuotaWindow({ trend: { ...validTrend(), observedAt: BASE + MINUTE }, resetAt: BASE + 3 * HOUR })).visible, false,
    '观测来自未来（时钟回拨）不可信')
  assert.equal(view(makeQuotaWindow({ trend: validTrend(), resetAt: BASE - MINUTE })).visible, false,
    '重置窗口已过不展示')
  const lateExhaustion = view(makeQuotaWindow({ trend: { ...validTrend(), exhaustionAt: BASE + 4 * HOUR }, resetAt: BASE + 3 * HOUR }))
  assert.equal(lateExhaustion.visible, true, '耗尽晚于重置时预算行仍可展示')
  assert.equal(lateExhaustion.exhaustionText, null, '耗尽晚于重置时不给预计时刻')
  const pastExhaustion = view(makeQuotaWindow({ trend: { ...validTrend(), exhaustionAt: BASE - MINUTE }, resetAt: BASE + 3 * HOUR }))
  assert.equal(pastExhaustion.visible, true, '耗尽时刻已过时预算行仍可展示')
  assert.equal(pastExhaustion.exhaustionText, null, '耗尽时刻不在未来时不给预计时刻')
  const noReset = view(makeQuotaWindow({ trend: validTrend() }))
  assert.equal(noReset.visible, false, '缺少重置时间不能推断预算或耗尽时间')
  const noExhaustion = view(makeQuotaWindow({ trend: { ...validTrend(), exhaustionAt: undefined }, resetAt: BASE + 3 * HOUR }))
  assert.equal(noExhaustion.visible, true, '无耗尽预测时预算行仍可展示')
  assert.equal(noExhaustion.exhaustionText, null, '无耗尽预测就没有预计行')
  assert.deepEqual(USAGE_CATEGORIES.map((c) => c.label), ['新输入', '缓存读取', '缓存写入', '可见输出', '推理'], '五类标签稳定')
  assert.equal(fmtCostUsd(0), '$0.00', '实报 0 格式化')
  assert.equal(fmtCostUsd(1234.5), '$1,234.50', '千位分组')
  console.log('PASS [6] QuotaTrendHint 可信判定全分支')

  /* ======================================== 7. QuotaMatrix 矩阵窗口路径 */
  await mount(h(QuotaMatrix, { windows: [makeQuotaWindow({ trend: validTrend(), resetAt: BASE + 3 * HOUR })], alertTiers: makeMonitorState([]).alertTiers, now: BASE }))
  const matrixHint = query('[data-quota-trend]')
  assert.ok(matrixHint, '矩阵窗口应渲染趋势提示')
  assert.ok(matrixHint?.textContent?.includes('每小时可用 6%'), '矩阵提示含预算行')
  assert.ok(matrixHint?.textContent?.includes(`按近期耗速预计 ${clockAt(EXHAUSTION_AT)} 耗尽`), '矩阵提示含耗尽预测（假时钟推导）')
  await unmount()

  await mount(h(QuotaMatrix, { windows: [makeQuotaWindow({ trend: validTrend(), staleReason: 'error' })], alertTiers: makeMonitorState([]).alertTiers, now: BASE }))
  assert.ok(!exists('[data-quota-trend]'), 'stale 窗口矩阵不渲染趋势提示')
  await unmount()
  console.log('PASS [7] QuotaMatrix 矩阵窗口趋势路径')

  /* ======================================== 8. SubscriptionPanel 普通窗口路径 */
  const stateFor = (winOverrides) => makeMonitorState([makeAccount({ windows: [makeQuotaWindow(winOverrides)] })])
  await mount(h(SubscriptionPanel, { state: stateFor({ trend: validTrend(), resetAt: BASE + 3 * HOUR }), standalone: true }))
  await waitFor(() => query('[data-subscription-panel] [data-quota-trend]'), '面板窗口趋势提示')
  const panelHint = query('[data-subscription-panel] [data-quota-trend]')
  assert.ok(panelHint?.textContent?.includes('每小时可用 6%'), '面板提示含预算行')
  assert.ok(panelHint?.textContent?.includes(`按近期耗速预计 ${clockAt(EXHAUSTION_AT)} 耗尽`), '面板提示含耗尽预测（假时钟推导）')
  assert.ok(panelHint?.getAttribute('title')?.includes('不作为告警'), '提示明确「不是告警」')
  await unmount()

  await mount(h(SubscriptionPanel, { state: stateFor({ trend: validTrend(), staleReason: 'rate-limited' }), standalone: true }))
  await waitFor(() => query('[data-subscription-panel] .us-sub-win'), '面板窗口渲染')
  assert.ok(!exists('[data-quota-trend]'), 'stale 窗口面板不渲染趋势提示')
  await unmount()

  await mount(h(SubscriptionPanel, { state: stateFor({ trend: { ...validTrend(), validUntil: BASE - 1 }, resetAt: BASE + 3 * HOUR }), standalone: true }))
  await waitFor(() => query('[data-subscription-panel] .us-sub-win'), '面板窗口渲染（过期）')
  assert.ok(!exists('[data-quota-trend]'), '观察过期窗口面板不渲染趋势提示')
  await unmount()
  console.log('PASS [8] SubscriptionPanel 普通窗口趋势路径')
} catch (err) {
  failed = true
  origConsoleError(err)
}

if (!failed) {
  try {
    assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
    assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
    assert.deepEqual(consoleErrors, [], '没有任何 console.error / React 警告')
    console.log('USAGE BREAKDOWN SMOKE PASSED')
  } catch (err) {
    failed = true
    origConsoleError(err)
  }
}
await unmount().catch(() => {})
Date.now = origDateNow
process.off('unhandledRejection', onUnhandled)
dom.window.close()
process.exit(failed ? 1 : 0)

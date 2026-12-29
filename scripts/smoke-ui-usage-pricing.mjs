#!/usr/bin/env node
/**
 * scripts/smoke-ui-usage-pricing.mjs — 双轨计价与任务结束活跃度热力图冒烟（AGENT-HUD ⑰⑱ §3.3/§7.2 第四批）
 *
 * 真实组件 + JSDOM + 内联离线假桥 + 固定假时钟，验收：
 *   1. formatPicoUsd：bigint 无损格式化——常规 / 实报 0 / 整数美元 / 亚分精度不误报零 /
 *      巨额（超出 Number 安全整数）逐字符精确 / 千位分组 / 非法输入一律 undefined；
 *   2. boardReturnMultiplier：消费主进程向下截断的百分之一倍，零值及非法输入不显示；
 *   3. 估算卡：金额、覆盖（含部分覆盖）、估算版本、「仅 AgentDeck 内，至少 X 倍」注脚；
 *   4. 缺价与降级：pricing 只有实报、pico 非契约形态 → 「—」+ 缺价说明；实报与估算绝不互代；
 *   5. 实报轨道原行为保留：$0.00 与「未知」分开、覆盖率文案、pricing 缺省时无估算卡；
 *   6. 热力图：周一~周日 × 24 小时格子数、稀疏计数落位（weekday 0 = 周日）、档位色阶、
 *      title 提示、aria 汇总、本地时间与口径说明、小时表头；
 *   7. 热力图空数组 / 旧快照 / 全脏数据整段缺省，绝不画全灰图冒充无活跃。
 *
 * 运行：node scripts/smoke-ui-usage-pricing.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'Node', 'Element', 'Event', 'MouseEvent', 'FocusEvent', 'localStorage']) {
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
  throw new Error('usage pricing smoke must stay offline')
}
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

/* ------------------------------------------------------------ 内联离线假桥：analytics.summary 可脚本化，tasks 订阅空表。
   必须先于渲染层产物 import 安装（api.ts 的 bridge 在模块初始化时读 window.agentdeck）。 */
const callLog = []
let scripted = []
let defaultSummary = null
if (!window.agentdeck) window.agentdeck = {}
window.agentdeck.analytics = {
  summary: async (input) => {
    callLog.push({ since: input?.since })
    const next = scripted.shift()
    if (next?.error) throw new Error(next.error)
    if (next?.summary) return next.summary
    if (defaultSummary) return defaultSummary
    throw new Error('usage pricing fixture: 未脚本化任何汇总')
  }
}
window.agentdeck.tasks = {
  onUpdated: () => () => {},
  onDeleted: () => () => {}
}

const outfile = path.join(root, 'out/smoke-ui-usage-pricing.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement, StrictMode } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { buildAnalytics } from './src/main/analytics'",
      "export { UsageView } from './src/renderer/src/components/UsageView'",
      "export { UsageBreakdown } from './src/renderer/src/components/usage/UsageBreakdown'",
      "export { EndActivity } from './src/renderer/src/components/usage/EndActivity'",
      "export { formatPicoUsd, boardReturnMultiplier, parsePicoUsd } from './src/renderer/src/components/usage/usageMoney'"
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
  buildAnalytics,
  EndActivity,
  formatPicoUsd,
  boardReturnMultiplier,
  parsePicoUsd
} = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------ 固定假时钟：远隔真实时间，统计文本不依赖渲染时刻 */
const BASE = 1_900_000_000_000
const origDateNow = Date.now
const origSetTimeout = globalThis.setTimeout
Date.now = () => BASE
window.Date.now = () => BASE

/** 构造与 main/analytics.ts 同形状的汇总：pricing / endedByHour 按 seed 显式携带（缺省不带，等价旧快照） */
function pricingSummary(seed = {}) {
  const runs = seed.runs ?? 10
  const totals = {
    tasksWithTokens: runs,
    runs,
    completed: seed.completed ?? runs,
    failed: 0,
    cancelled: 0,
    inputTokens: 105_000,
    outputTokens: 20_000,
    totalTokens: 125_000,
    costUsd: seed.costUsd ?? 0,
    durationMs: runs * 60_000
  }
  if (seed.tasksWithCost !== undefined) totals.tasksWithCost = seed.tasksWithCost
  const summary = { until: BASE, generatedAt: BASE, totals, byBackend: [], byAgent: [], errors: [], byDay: [] }
  if (seed.pricing !== undefined) summary.pricing = seed.pricing
  if (seed.endedByHour !== undefined) summary.endedByHour = seed.endedByHour
  return summary
}

const estimate = (overrides = {}) => ({
  currency: 'USD',
  pico: '12480000000000', // $12.48
  pricingVersion: '2026-01',
  coverage: { covered: 18, total: 24 },
  ...overrides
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
  /* ======================================== 1. formatPicoUsd：bigint 无损格式化 */
  assert.equal(formatPicoUsd('12480000000000'), '$12.48', '常规两位小数')
  assert.equal(formatPicoUsd('0'), '$0.00', '实报 0 展示 $0.00 而非未知')
  assert.equal(formatPicoUsd('3000000000000'), '$3.00', '整美元保底两位小数')
  assert.equal(formatPicoUsd('1234'), '$0.000000001234', '亚分精度逐位保留，绝不误报 $0.00')
  const huge = (9007199254740993n * 1_000_000_000_000n + 123n).toString()
  assert.equal(formatPicoUsd(huge), '$9,007,199,254,740,993.000000000123',
    '巨额（整数部分已超 Number 安全整数）无损：千位分组 + 全部有效 pico 位')
  assert.equal(formatPicoUsd('1'), '$0.000000000001', '1 pico 也不丢')
  assert.equal(formatPicoUsd('1000'), '$0.000000001', '1000 pico = $0.000000001，亚分级尾零只做展示裁剪')
  for (const bad of [undefined, null, '', '12.5', '-5', '+7', '1e3', 'abc', ' 12', '07', '0x10', 1234, {}, []]) {
    assert.equal(formatPicoUsd(bad), undefined, `非法输入 ${String(bad)} 返回 undefined`)
    assert.equal(parsePicoUsd(bad), undefined, `parse 对非法输入 ${String(bad)} 返回 undefined`)
  }
  assert.equal(parsePicoUsd('12480000000000'), 12480000000000n, '合法 pico 解析为 bigint')
  console.log('PASS [1] formatPicoUsd 无损格式化与非法输入防线')

  /* ======================================== 2. boardReturnMultiplier：下限截断与降级 */
  assert.equal(boardReturnMultiplier('624'), '6.24')
  assert.equal(boardReturnMultiplier('62'), '0.62')
  assert.equal(boardReturnMultiplier('200'), '2')
  assert.equal(boardReturnMultiplier('900719925474104700'), '9,007,199,254,741,047')
  for (const invalid of ['0', '0.1', '01', -2, undefined]) assert.equal(boardReturnMultiplier(invalid), undefined)
  const period = { since: BASE - 500, until: BASE, accountId: 'fake' }
  const rates = { freshInput: '12480000000000', cacheRead: '1', cacheWrite: '1', visibleOutput: '1', reasoning: '1' }
  const usage = { freshInput: 1, cacheRead: 0, cacheWrite: 0, visibleOutput: 0, reasoning: 0, totalTokens: 1,
    inputTokens: 1, outputTokens: 0, costUsd: 9007.199254740993, reportedCostPicoUsd: '9007199254740993', costReported: true }
  defaultSummary = JSON.parse(JSON.stringify(buildAnalytics([{
    id: 'a', status: 'done', backend: 'fake', startedAt: BASE - 300, endedAt: BASE - 50, usage
  }], [], period.since, period.until, {
    catalog: { currency: 'USD', pricingVersion: 'p', rates: new Map([['fake', new Map([['m', rates]])]]) },
    plan: { ...period, currency: 'USD', pricePico: '2000000000000' },
    attributions: new Map([['a', { backend: 'fake', models: ['m'], pricingVersion: 'p', period }]])
  })))
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '$9,007.199254740993')
  assert.equal(textOf('[data-ub-estimate-note]'), '仅 AgentDeck 内，至少 6.24 倍')
  await unmount()
  console.log('PASS [2] buildAnalytics → JSON → UsageView')

  /* ======================================== 3. 估算卡完整路径：金额 / 覆盖 / 版本 / 回本注脚 */
  defaultSummary = pricingSummary({
    runs: 24,
    tasksWithCost: 18,
    costUsd: 3.42,
    pricing: { estimatedApiEquivalent: estimate({ coverage: { covered: 24, total: 24 } }), boardReturnHundredths: '624' } // $2 套餐 → 6.24 倍
  })
  await mountUsageView()
  assert.equal(textOf('[data-ub-estimate-figure]'), '$12.48', '估算卡展示目录折算金额')
  assert.equal(textOf('[data-ub-estimate-sub]'), '覆盖 24 / 24 次运行 · 估算版本 2026-01', '估算覆盖与版本并列展示')
  assert.equal(textOf('[data-ub-estimate-note]'), '仅 AgentDeck 内，至少 6.24 倍', '有有效估算与套餐花费时给下限倍数注脚')
  assert.ok(!textOf('[data-ub-estimate]')?.includes('套餐'), '不做套餐 / 账号建议')
  assert.ok(!textOf('[data-ub-estimate-note]')?.includes('建议'), '注脚不含升降档建议')
  await unmount()
  console.log('PASS [3] 估算卡金额/覆盖/版本/回本注脚')

  /* ======================================== 3b. 部分覆盖与无覆盖 / 版本元数据的降级展示 */
  defaultSummary = pricingSummary({
    runs: 24,
    pricing: { estimatedApiEquivalent: estimate({ coverage: { covered: 3, total: 24 } }), boardReturnHundredths: '624' }
  })
  await mountUsageView()
  assert.equal(textOf('[data-ub-estimate-sub]'), '覆盖 3 / 24 次运行 · 估算版本 2026-01', '部分覆盖如实展示')
  assert.equal(exists('[data-ub-estimate-note]'), false, '不完整估算覆盖不给倍数注脚')
  await unmount()

  defaultSummary = pricingSummary({ runs: 5, pricing: { estimatedApiEquivalent: estimate({ coverage: undefined, pricingVersion: undefined }) } })
  await mountUsageView()
  assert.equal(textOf('[data-ub-estimate-figure]'), '—', '无元数据时不给金额')
  assert.equal(textOf('[data-ub-estimate-sub]'), '缺少可核验的模型单价')
  assert.equal(exists('[data-ub-estimate-note]'), false, '无套餐花费不给注脚')
  await unmount()
  console.log('PASS [3b] 部分覆盖与元数据缺失降级')

  /* ======================================== 4. 缺价与降级：绝不互代 */
  defaultSummary = pricingSummary({
    runs: 12,
    pricing: { reportedCost: { currency: 'USD', pico: '9990000000000', coverage: { covered: 9, total: 12 } } } // $9.99 实报
  })
  await mountUsageView()
  assert.equal(textOf('[data-ub-estimate-figure]'), '—', '缺估算展示占位符')
  assert.equal(textOf('[data-ub-estimate-sub]'), '缺少可核验的模型单价', '缺价给说明而非金额')
  assert.equal(exists('[data-ub-estimate-note]'), false, '缺价不给倍数')
  assert.ok(!textOf('[data-ub-estimate]')?.includes('9.99'), '估算卡绝不拿实报金额顶替')
  await unmount()

  // pico 非契约形态（小数 / 负数 / 数字类型）：视为缺价，即使带 boardReturnHundredths 也不给注脚
  for (const badPico of ['1.5', '-2', null, 1234]) {
    defaultSummary = pricingSummary({
      runs: 6,
      pricing: { estimatedApiEquivalent: estimate({ pico: badPico }), boardReturnHundredths: '624' }
    })
    await mountUsageView()
    assert.equal(textOf('[data-ub-estimate-figure]'), '—', `非法 pico ${String(badPico)} 视为缺价`)
    assert.equal(textOf('[data-ub-estimate-sub]'), '缺少可核验的模型单价', `非法 pico ${String(badPico)} 给缺价说明`)
    assert.equal(exists('[data-ub-estimate-note]'), false, `非法 pico ${String(badPico)} 不给倍数注脚`)
    await unmount()
  }
  console.log('PASS [4] 缺价降级与双轨绝不互代')

  /* ======================================== 5. 实报轨道原行为保留 + 双卡并存 */
  // 实报 $0：figure $0.00，估算照常展示
  defaultSummary = pricingSummary({
    runs: 4,
    tasksWithCost: 0,
    costUsd: 0,
    pricing: { estimatedApiEquivalent: estimate({ pico: '0', coverage: { covered: 4, total: 4 } }) }
  })
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '未知', '实报轨道 0 覆盖仍是「未知」（原行为）')
  assert.equal(textOf('[data-ub-estimate-figure]'), '$0.00', '估算明确报 0 展示 $0.00（估算不是未知）')
  assert.equal(textOf('[data-ub-estimate-sub]'), '覆盖 4 / 4 次运行 · 估算版本 2026-01', '零估算也如实给覆盖')
  assert.equal(exists('[data-ub-estimate-note]'), false, '零估算不给倍数')
  await unmount()

  // 实报有值 + 估算并存：两张卡互不污染
  defaultSummary = pricingSummary({
    runs: 10,
    tasksWithCost: 8,
    costUsd: 3.42,
    pricing: { estimatedApiEquivalent: estimate() }
  })
  await mountUsageView()
  assert.equal(textOf('[data-ub-cost-figure]'), '$3.42', '实报卡金额（Number 美元，原口径）')
  assert.equal(textOf('[data-ub-cost-sub]'), '覆盖 8 / 10 次运行 · 80%', '实报卡覆盖率（原文案）')
  assert.equal(textOf('[data-ub-estimate-figure]'), '$12.48', '估算卡金额独立')
  assert.ok(!textOf('[data-ub-cost]')?.includes('12.48'), '实报卡不含估算金额')
  assert.ok(!textOf('[data-ub-estimate]')?.includes('3.42'), '估算卡不含实报金额')
  await unmount()

  // pricing 缺省（旧快照）：无估算卡，其余原样
  defaultSummary = pricingSummary({ runs: 6, tasksWithCost: 6, costUsd: 1 })
  await mountUsageView()
  assert.equal(exists('[data-ub-estimate]'), false, '无 pricing 不渲染估算卡')
  assert.equal(textOf('[data-ub-cost-figure]'), '$1.00', '实报卡不受影响')
  await unmount()
  console.log('PASS [5] 实报轨道原行为保留、双卡并存互不污染')

  /* ======================================== 6. 估算卡巨额金额逐字符精确 */
  const hugePico = (9007199254740993n * 1_000_000_000_000n + 123n).toString()
  defaultSummary = pricingSummary({ runs: 30, pricing: { estimatedApiEquivalent: estimate({ pico: hugePico, coverage: { covered: 30, total: 30 } }) } })
  await mountUsageView()
  assert.equal(textOf('[data-ub-estimate-figure]'), '$9,007,199,254,740,993.000000000123',
    '巨额估算经 Number 必丢精度，这里逐字符精确')
  await unmount()
  console.log('PASS [6] 估算卡巨额无损')

  /* ======================================== 7. 热力图完整路径：落位 / 档位 / 提示 / aria */
  defaultSummary = pricingSummary({
    runs: 42,
    endedByHour: [
      { weekday: 0, hour: 23, runs: 2 }, // 周日 23 点
      { weekday: 1, hour: 9, runs: 8 },  // 周一 09 点（峰值）
      { weekday: 6, hour: 0, runs: 1 }   // 周六 00 点
    ]
  })
  await mountUsageView()
  assert.ok(exists('[data-usage-end-activity]'), '有 endedByHour 时渲染热力图区')
  assert.ok(query('[data-usage-end-activity] h3')?.textContent?.includes('任务结束活跃度'), '标题为任务结束活跃度')
  assert.ok(textOf('[data-usage-end-activity] .us-subtle')?.includes('本地时间'), '明确本地时间')
  assert.ok(textOf('[data-usage-end-activity] .us-subtle')?.includes('按结束次数统计'), '明确单位为结束次数')
  assert.equal(query('[data-ea-grid]')?.querySelectorAll('[data-ea-cell]').length, 168, '7 天 × 24 小时 = 168 格')
  const peakCell = query('[data-ea-cell][title="周一 09:00 · 8 次结束"]')
  assert.ok(peakCell, '峰值格 title 落位（weekday 1 → 周一，hour 9）')
  assert.equal(peakCell?.getAttribute('data-ea-level'), '4', '峰值档位 4')
  assert.equal(query('[data-ea-cell][title="周日 23:00 · 2 次结束"]')?.getAttribute('data-ea-level'), '1',
    'weekday 0 = 周日落位；2/8 = 0.25 → 档位 1')
  assert.equal(query('[data-ea-cell][title="周六 00:00 · 1 次结束"]')?.getAttribute('data-ea-level'), '1', '周六 00 点档位 1')
  assert.equal(query('[data-ea-grid]')?.querySelectorAll('[data-ea-level="4"]').length, 1, '档位 4 仅峰值一格')
  assert.equal(query('[data-ea-grid]')?.querySelectorAll('[data-ea-level]').length, 3, '只有 3 个非空格有档位')
  assert.ok(query('[data-ea-grid]')?.getAttribute('aria-label')?.includes('共 11 次'), 'aria 汇总总次数')
  assert.ok(query('[data-ea-grid]')?.getAttribute('aria-label')?.includes('周一 09 点（8 次）'), 'aria 标注最活跃时段')
  const headerTexts = [...query('[data-ea-grid]').querySelectorAll('.us-ea-hlabel')].map((el) => el.textContent)
  assert.deepEqual(headerTexts.filter(Boolean), ['00', '06', '12', '18'], '小时表头每 6 小时一个')
  assert.deepEqual([...query('[data-ea-grid]').querySelectorAll('.us-ea-day')].map((el) => el.textContent),
    ['周一', '周二', '周三', '周四', '周五', '周六', '周日'], '行序周一开头、含周日')
  assert.ok(textOf('[data-usage-end-activity] .us-ea-note')?.includes('仅统计有结束时间的已结束任务'), '口径说明：只算有结束时间的终态')
  assert.ok(exists('[data-usage-end-activity] .us-ea-legend'), '少/多色阶图例存在')
  await unmount()
  console.log('PASS [7] 热力图落位/档位/提示/aria')

  /* ======================================== 8. 热力图空值 / 旧快照 / 全脏数据整段缺省 */
  defaultSummary = pricingSummary({ runs: 5, endedByHour: [] })
  await mountUsageView()
  assert.equal(exists('[data-usage-end-activity]'), false, '空数组不渲染全灰图')
  await unmount()

  defaultSummary = pricingSummary({ runs: 5 }) // 旧快照：无 endedByHour 字段
  await mountUsageView()
  assert.equal(exists('[data-usage-end-activity]'), false, '旧快照整段缺省，不误报')
  await unmount()

  defaultSummary = pricingSummary({
    runs: 5,
    endedByHour: [
      { weekday: 7, hour: 5, runs: 3 },   // weekday 越界
      { weekday: 2, hour: 24, runs: 3 },  // hour 越界
      { weekday: 3, hour: 5, runs: 0 },   // 零计数
      { weekday: 4, hour: 5, runs: -2 },  // 负数
      { weekday: 1.5, hour: 5, runs: 2 }, // 非整数 weekday
      null,
      {}                                  // 缺字段
    ]
  })
  await mountUsageView()
  assert.equal(exists('[data-usage-end-activity]'), false, '全脏数据清洗后为空 → 整段缺省')
  await unmount()

  // 半脏数据：脏条目剔除、有效条目照常渲染
  defaultSummary = pricingSummary({
    runs: 5,
    endedByHour: [{ weekday: 7, hour: 5, runs: 3 }, { weekday: 2, hour: 13, runs: 4 }]
  })
  await mountUsageView()
  assert.ok(exists('[data-usage-end-activity]'), '含有效条目时照常渲染')
  assert.ok(query('[data-ea-cell][title="周二 13:00 · 4 次结束"]'), '有效条目落位（weekday 2 → 周二）')
  assert.equal(query('[data-ea-grid]')?.querySelectorAll('[data-ea-level]').length, 1, '脏条目被剔除')
  await unmount()
  console.log('PASS [8] 热力图空值/旧快照/脏数据整段缺省')

  /* ======================================== 9. EndActivity 直挂与同屏回归 */
  await mount(h(EndActivity, { endedByHour: [{ weekday: 3, hour: 22, runs: 5 }] }))
  assert.ok(query('[data-usage-end-activity]'), '直挂渲染')
  assert.ok(query('[data-ea-cell][title="周三 22:00 · 5 次结束"]'), 'weekday 3 → 周三（0=周日）')
  await unmount()

  await mount(h(EndActivity))
  assert.equal(exists('[data-usage-end-activity]'), false, '无 props 直挂安全缺省')
  await unmount()

  // 同屏：消耗构成在前、热力图在后，既有面板不受影响
  defaultSummary = pricingSummary({
    runs: 24,
    tasksWithCost: 18,
    costUsd: 3.42,
    pricing: { estimatedApiEquivalent: estimate(), boardReturnHundredths: '624' },
    endedByHour: [{ weekday: 1, hour: 9, runs: 8 }]
  })
  await mountUsageView()
  const sectionOrder = [...document.querySelectorAll('section')].map((el) => el.getAttribute('data-usage-breakdown') !== null ? 'breakdown' : el.getAttribute('data-usage-end-activity') !== null ? 'end' : 'other')
  assert.ok(sectionOrder.indexOf('breakdown') < sectionOrder.indexOf('end'), '消耗构成在热力图之前')
  assert.ok(exists('[data-usage-breakdown] .us-subtle'), '消耗构成面板完好')
  assert.ok(exists('[data-ea-grid]'), '热力图面板完好')
  await unmount()
  console.log('PASS [9] EndActivity 直挂与同屏回归')
} catch (err) {
  failed = true
  origConsoleError(err)
}

if (!failed) {
  try {
    assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
    assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
    assert.deepEqual(consoleErrors, [], '没有任何 console.error / React 警告')
    console.log('USAGE PRICING SMOKE PASSED')
  } catch (err) {
    failed = true
    origConsoleError(err)
  }
}
await unmount().catch(() => {})
Date.now = origDateNow
window.Date.now = origDateNow
process.off('unhandledRejection', onUnhandled)
dom.window.close()
process.exit(failed ? 1 : 0)

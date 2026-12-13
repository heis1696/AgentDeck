#!/usr/bin/env node
/**
 * scripts/smoke-ui-batch-d.mjs — 用量行为冒烟（Batch D）
 *
 * 只驱动真实组件（jsdom + 假桥 scripts/fixtures/ui-batch-d-bridge），不改写组件内部判定：
 *   UsageView —— 首读失败不得渲染 0 用量；切范围期间旧快照按「它自己的范围」展示与分桶；
 *                切范围失败保留上次成功快照并标明它的真实范围；先发后至的响应不得落地；
 *                零运行 / 取消 / 进行中 / 部分成功都有各自诚实的文案，不承诺失败待办队列；
 *                趋势桶的右边界取快照的 until（陈旧快照不被补成「这些天没有消耗」）。
 *
 * 运行：node scripts/smoke-ui-batch-d.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

// 离线护栏：Batch D 不得触发真实网络访问
const networkCalls = []
const refuseNetwork = (...args) => { networkCalls.push(args); throw new Error('Batch D smoke must stay offline') }
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-ui-batch-d.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-batch-d-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { UsageView } from './src/renderer/src/components/UsageView'",
      "export { SubscriptionsView } from './src/renderer/src/components/SubscriptionsView'",
      "export { App } from './src/renderer/src/App'",
      "export { getBatchDBridge, usageSummary } from './scripts/fixtures/ui-batch-d-bridge'"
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

const { act, createElement, createRoot, ui, UsageView, SubscriptionsView, App, getBatchDBridge, usageSummary } = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------------ 工具 */

const api = window.agentdeck
const bridge = getBatchDBridge()
const defaults = { analytics: { ...api.analytics } }
const resetApi = () => { Object.assign(api.analytics, defaults.analytics) }

const host = document.getElementById('app')
let reactRoot
const mount = async (Component) => {
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(Component))
  })
}
const unmount = async () => {
  await act(async () => { reactRoot.render(null); reactRoot.unmount() })
  resetApi()
}
const click = (node, label) => act(async () => {
  assert.ok(Boolean(node), `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().startsWith(text))
const figures = () => [...host.querySelectorAll('.us-stat-figure')].map((node) => node.textContent)
const usageScope = () => host.querySelector('.us-foot')?.getAttribute('data-usage-scope')
const usageTab = (label) => [...host.querySelectorAll('.us-seg button')].find((node) => node.textContent.trim() === label)

// toast 断言：不改交互中心实现，只记录它实际收到的调用
const toasts = []
for (const kind of ['info', 'success', 'warn', 'error']) {
  const original = ui.toast[kind].bind(ui.toast)
  ui.toast[kind] = (text) => { toasts.push({ kind, text }); return original(text) }
}
const toastText = () => toasts.map((item) => `${item.kind}:${item.text}`).join('\n')

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const now = Date.now()
const sevenDay = usageSummary({ runs: 12, completed: 11, failed: 1, days: 7, until: now, costUsd: 2.5 })
const thirtyDay = usageSummary({ runs: 42, completed: 42, days: 30, until: now })
const allTime = usageSummary({ runs: 99, completed: 99, days: 90, until: now })

const settle = async (rounds = 3) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const setInputValue = (node, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
}
const pressDocumentEscape = () => act(async () => {
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
})

try {
  /* ---------------------------------------- 1. UsageView：读数四态与诚实计数 */
  console.log('[1] UsageView：首读失败 / 重试 / 零运行 / 取消与进行中的文案')
  resetApi()
  bridge.setDefaultSummary(sevenDay)
  bridge.scriptSummary({ error: 'usage store unavailable' })
  await mount(UsageView)
  assert(host.textContent.includes('统计加载失败'), '首读失败进入错误态')
  assert(host.textContent.includes('usage store unavailable'), '失败原因可见')
  assert.ok(!host.querySelector('.us-stat-figure'), '没有成功快照时不得渲染 0 用量')
  assert.ok(Boolean(button('重试')), '错误态给出重试入口')

  bridge.scriptSummary({ summary: sevenDay })
  await click(button('重试'), '首读重试')
  assert.equal(figures()[1], '12', '重试成功后渲染真实计数（无扣费卡：Tokens / 运行次数）')
  assert.equal(host.textContent.includes('CLI 上报估算'), false, '用量页不再展示扣费估算 KPI')
  assert.equal([...host.querySelectorAll('.us-table th')].some((th) => th.textContent.trim() === '成本'), false, '队员明细不再展示成本列')
  assert.equal(host.querySelector('.us-ring').className.includes('is-bad'), true, '有失败时为 bad 环')

  // 零运行：不冒充「运行全部成功」，失败率不适用
  bridge.setDefaultSummary(usageSummary({ runs: 0, completed: 0, days: 0, until: now }))
  await click(button('刷新'), '零运行快照')
  assert(host.textContent.includes('「今天」没有用量记录'), '零用量给范围明确的空态横幅')
  assert(host.textContent.includes('该时段没有运行'))
  assert(host.textContent.includes('没有运行，失败率不适用'), '零运行不得说「运行全部成功」')
  assert.ok(Boolean(host.querySelector('.us-ring.is-idle')), '零运行圆环保持中性')
  assert.ok(!host.querySelector('.us-ring.is-ok'), '零运行不显示成功环')
  assert.equal(host.textContent.includes('运行全部成功'), false)
  assert.ok(Boolean(host.querySelector('.us-trend-empty')), '零消耗走趋势空态而不是空图')
  assert(host.textContent.includes('没有运行记录'), '失败构成面板说明没有运行记录')

  // 取消 + 进行中：不得用「成功/失败」二值掩盖
  bridge.setDefaultSummary(usageSummary({ runs: 5, completed: 2, cancelled: 2, days: 5, until: now }))
  await click(button('刷新'), '取消与进行中')
  assert(host.textContent.includes('取消 2'), '取消数可见')
  assert(host.textContent.includes('进行中 1'), '未结算的运行单独计数')
  assert(host.textContent.includes('暂无失败 · 1 次进行中'), '失败率旁给出进行中说明')
  assert.equal(host.textContent.includes('运行全部成功'), false, '有在途运行时不得宣称全部成功')

  // 有失败：只报事实，不承诺「待办队列」
  bridge.setDefaultSummary(usageSummary({
    runs: 4, completed: 2, failed: 2, days: 4, until: now,
    errors: [{ code: 'timeout', title: '执行超时', count: 2, retryable: true }]
  }))
  await click(button('刷新'), '失败构成')
  assert(host.textContent.includes('2 次失败'), '失败数可见')
  assert.equal(host.textContent.includes('待处理'), false, '移除失败待办队列的承诺')
  assert(host.textContent.includes('1 类错误'), '错误分类计数可见')
  await unmount()
  console.log('PASS UsageView：加载/失败/零运行/取消/进行中文案与错误构成')

  /* ------------------------------------ 2. UsageView：范围口径与请求乱序 */
  console.log('[2] UsageView：切范围不重贴标签、失败保留真实范围、最新请求胜出')
  resetApi()
  bridge.setDefaultSummary(sevenDay)
  await mount(UsageView)
  assert.equal(usageScope(), 'today', 'initial scope is today')
  await click(usageTab('近 7 天'), 'switch to 7 days')
  assert.equal(figures()[1], '12')
  assert.equal(host.querySelectorAll('.us-chart-col').length, 7, '近 7 天 = 7 个日桶')
  assert.equal(usageScope(), '7d')
  assert.ok(!host.querySelector('[data-usage-scope-switch]'), '范围一致时没有切换提示')

  // 切到近 30 天：读取挂起期间，页面仍是 7 天快照，且必须明说
  let pending = []
  api.analytics.summary = () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
  await click(usageTab('近 30 天'), '切到 30 天')
  assert.equal(pending.length, 1, '切范围发起一次读取')
  assert.equal(usageTab('近 30 天').className.includes('active'), true, '选中态切到新范围')
  assert.equal(usageScope(), '7d', '旧快照仍按它自己的范围展示')
  assert.equal(figures()[1], '12', '旧快照的计数不被新范围改写')
  assert.equal(host.querySelectorAll('.us-chart-col').length, 7, '旧快照不被新范围重新分桶')
  const switching = host.querySelector('[data-usage-scope-switch]')
  assert.ok(Boolean(switching), '挂起期间给出范围切换提示')
  assert(switching.textContent.includes('近 30 天') && switching.textContent.includes('近 7 天'), '提示同时点名目标范围与当前快照范围')

  // 30 天读取失败：保留 7 天快照并标明真实范围，可重试
  await act(async () => pending[0].reject(new Error('30d unavailable')))
  await settle()
  const stale = host.querySelector('[data-usage-stale]')
  assert.ok(Boolean(stale), '切范围失败给出陈旧横幅')
  assert(stale.textContent.includes('近 30 天') && stale.textContent.includes('近 7 天'), '陈旧横幅点名失败范围与快照范围')
  assert.equal(usageScope(), '7d')
  assert.equal(figures()[1], '12', '陈旧快照的计数保留')
  assert.equal(host.querySelectorAll('.us-chart-col').length, 7, '陈旧快照的分桶保留')

  api.analytics.summary = async () => thirtyDay
  await click(host.querySelector('[data-usage-stale] button'), '重试 30 天')
  assert.equal(usageScope(), '30d', '成功后范围口径切到 30 天')
  assert.equal(figures()[1], '42')
  assert.equal(host.querySelectorAll('.us-chart-col').length, 30, '30 天 = 30 个日桶')
  assert.ok(!host.querySelector('[data-usage-stale]'), '成功后陈旧横幅消失')

  // 两个在途请求乱序返回：只有最新一次落地，范围随之锁定
  pending = []
  api.analytics.summary = () => new Promise((resolve, reject) => pending.push({ resolve, reject }))
  await click(usageTab('全部'), '切到全部')
  await click(usageTab('近 7 天'), '再切回 7 天')
  assert.equal(pending.length, 2, '两次切范围各发一次读取')
  await act(async () => pending[1].resolve(sevenDay))
  await act(async () => pending[0].resolve(allTime))
  await settle()
  assert.equal(figures()[1], '12', '先发后至的旧响应不得覆盖新结果')
  assert.equal(usageScope(), '7d', '范围跟随最新一次请求')
  assert.equal(host.querySelectorAll('.us-chart-col').length, 7)
  await unmount()
  console.log('PASS UsageView：范围与快照绑定、失败保留真实范围、乱序响应不落地')
  console.log('[3] 订阅独立页：服务商分组折叠与持久化、agy 组头槽位、剩余电量条四档色阶、三档预警配置、三种 OAuth、GLM/DeepSeek 表单与侧栏角标')
  localStorage.removeItem('agentdeck:subscription-collapsed-providers')
  let subscriptionUpdated
  const notifications = []
  const alertTiersSaves = []
  const defaultTiers = () => ({ tier1: { enabled: true, remainingPercent: 50 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 5 } })
  api.notify = (title, body) => notifications.push({ title, body })
  api.agyAccount = {
    status: async () => ({ installed: true, email: 'lead@antigravity.dev' }),
    onStatus: () => () => {},
    switchStart: async () => ({ sessionId: '', state: 'cancelled', targetEmail: null, authUrl: null, email: null, error: null }),
    switchSubmit: async () => ({ sessionId: '', state: 'cancelled', targetEmail: null, authUrl: null, email: null, error: null }),
    switchCancel: async () => ({ ok: false })
  }
  // 五个账号覆盖剩余电量条四档色阶：68%（正常绿）/ 30%（一档钴靛）/ 15%（二档琥珀）/ 4%（三档红）
  const subAccounts = [
    { id: 'a0', provider: 'antigravity', source: 'oauth', label: 'Antigravity (lead@antigravity.dev)', email: 'lead@antigravity.dev', status: 'ok', quota: { checkedAt: Date.now(), windows: [{ id: 'daily', label: '每日限额', usedPercent: 32, remainingPercent: 68 }] } },
    { id: 'a1', provider: 'kimi', source: 'oauth', label: 'Kimi (notice@example.com)', email: 'notice@example.com', status: 'ok', quota: { checkedAt: Date.now(), windows: [{ id: '5h', label: '5 小时限额', usedPercent: 70, remainingPercent: 30 }] } },
    { id: 'a2', provider: 'glm', source: 'manual', label: '工作账号', status: 'ok', quota: { checkedAt: Date.now(), windows: [{ id: '5h', label: '5 小时限额', usedPercent: 85, remainingPercent: 15, resetLabel: '1 小时后重置' }] } },
    { id: 'a3', provider: 'codex', source: 'local-cli', label: 'Codex (urgent@example.com)', email: 'urgent@example.com', status: 'ok', quota: { checkedAt: Date.now(), windows: [{ id: '5h', label: '5 小时限额', usedPercent: 96, remainingPercent: 4 }] } },
    { id: 'a4', provider: 'deepseek', source: 'manual', label: 'DeepSeek 主号', status: 'ok', quota: { checkedAt: Date.now(), windows: [], credits: { label: '账户余额', remaining: '¥25.00', detail: '充值 ¥20.00 · 赠金 ¥5.00' } } }
  ]
  api.subscriptions = {
    list: async () => subAccounts,
    getThreshold: async () => 80, setThreshold: async (value) => value,
    getAlertTiers: async () => defaultTiers(),
    setAlertTiers: async (tiers) => { alertTiersSaves.push(tiers); return tiers },
    onUpdated: (cb) => { subscriptionUpdated = cb; return () => {} },
    refreshQuota: async () => subAccounts, scanLocal: async () => ({ accounts: subAccounts, discoveredCount: subAccounts.length }),
    cancelOAuth: async () => ({ ok: true })
  }
  bridge.setDefaultSummary(sevenDay)
  await mount(SubscriptionsView); await settle()
  // 顶部常驻红横幅已彻底移除
  assert.equal(host.querySelector('[data-subscription-danger]'), null, '不再渲染顶部常驻红横幅')
  assert.equal(host.textContent.includes('危险：'), false, '危险线横幅文案不复存在')
  // 剩余电量条四档色阶 + 同侧双标
  const winByRem = (rem) => [...host.querySelectorAll('.us-sub-win')].find((win) => win.querySelector('.us-sub-rem')?.textContent.includes(`剩余 ${rem}%`))
  const toneCases = [[68, 'is-ok'], [30, 'is-notice'], [15, 'is-warn'], [4, 'is-bad']]
  for (const [rem, tone] of toneCases) {
    const win = winByRem(rem)
    assert.ok(win, `剩余 ${rem}% 窗口渲染`)
    assert.ok(win.querySelector(`.us-sub-bar i.${tone}`), `剩余 ${rem}% 电量条为 ${tone} 档色`)
    assert.equal(win.querySelector('.us-sub-bar i').style.width, `${rem}%`, `剩余 ${rem}% → 填色宽度 ${rem}%`)
    assert.equal(win.querySelector('.us-sub-bar .us-sub-bar-used')?.style.width, `${100 - rem}%`, `已用 ${100 - rem}% → 对冲已用段宽度 ${100 - rem}%`)
    assert.ok(win.querySelector(`.us-sub-rem.${tone}`), `剩余标随档位着色（${tone}）`)
    assert.ok(win.querySelector('.us-sub-used').textContent.includes(`已用 ${100 - rem}%`), `已用侧标同时可见（${100 - rem}%）`)
  }
  const splitWin = winByRem(15)
  assert.ok(splitWin.querySelector('.us-sub-used')?.textContent.includes('(85/100)') === false, '无 used/limit 读数时不杜撰分数')
  assert.ok(splitWin.querySelector('.us-sub-win-reset')?.textContent.includes('1 小时后重置'), '顶行右侧重置倒计时')
  const markWin = winByRem(68)
  const marks = markWin.querySelectorAll('.us-sub-bar-mark')
  assert.equal(marks.length, 3, '渲染三档阈值微刻度线')
  assert.deepEqual([...marks].map((mark) => mark.style.left), ['50%', '25%', '5%'], '刻度线位于三档阈值')
  // 卡片红色边条只认第三档告急 / 异常账号：剩余 4% 的 Codex 卡
  const errorCards = [...host.querySelectorAll('.us-sub-card.is-error')]
  assert.equal(errorCards.length, 1, '仅一张卡飙红')
  assert.ok(errorCards[0].textContent.includes('urgent@example.com'), '飙红的是剩余 4%（三档告急）账号')
  assert.ok(!winByRem(15).closest('.us-sub-card').className.includes('is-error'), '剩余 15%（二档）卡片不飙红')
  // 服务商分组顺序与组头 CLI 控制槽
  const groupKeys = [...host.querySelectorAll('.us-pg')].map((el) => el.getAttribute('data-provider'))
  assert.deepEqual(groupKeys, ['antigravity', 'codex', 'kimi', 'glm', 'deepseek'], '按稳定服务商顺序分组渲染')
  assert.ok(host.querySelector('[data-provider="antigravity"] [data-agy-account]'), 'agy CLI 控制条位于 Antigravity 分组头内')
  assert.ok(host.querySelector('[data-provider="codex"] .us-pg-head').textContent.includes('1 项告急'), '三档告急在组头显示告急摘要')
  assert.ok(host.querySelector('[data-provider="codex"] .us-pg-head').textContent.includes('最低剩 4%'), '组头展示最低剩余')
  const glmSummaryChip = [...host.querySelectorAll('[data-provider="glm"] .us-pg-summary')].find((chip) => chip.textContent.includes('最低剩 15%'))
  assert.ok(glmSummaryChip?.className.includes('is-warn'), '二档段位摘要按琥珀着色')
  assert.ok(host.querySelector('[data-provider="deepseek"]')?.textContent.includes('余额 ¥25.00'), 'DeepSeek 分组头展示余额摘要')
  assert.equal(host.querySelectorAll('.us-sub-card').length, 5, '默认全部展开显示 5 张账号卡')

  // 折叠单个服务商并校验持久化
  await click(host.querySelector('[data-provider-toggle="glm"]'), '折叠 GLM 分组')
  assert.equal(host.querySelector('[data-provider="glm"]')?.getAttribute('data-collapsed'), 'true', 'GLM 分组切到折叠态')
  assert.equal(host.querySelectorAll('.us-sub-card').length, 4, '折叠 GLM 后仅显示其余 4 张账号卡')
  assert.ok(host.querySelector('[data-provider="glm"]')?.textContent.includes('最低剩 15%'), '折叠后组头仍保留剩余摘要')
  await unmount()
  await mount(SubscriptionsView); await settle()
  assert.equal(host.querySelector('[data-provider="glm"]')?.getAttribute('data-collapsed'), 'true', '重新挂载后记住 GLM 折叠状态')
  assert.equal(host.querySelectorAll('.us-sub-card').length, 4, '重新挂载后 GLM 卡片保持收起')

  // 全部收起 / 全部展开切换
  await click(host.querySelector('[data-toggle-all-providers]'), '全部收起')
  assert.equal(host.querySelectorAll('.us-sub-card').length, 0, '全部收起后无展开卡片')
  assert.ok(host.querySelector('[data-provider="antigravity"] [data-agy-account]'), '全部收起时 agy CLI 组头仍可直接操作')
  await click(host.querySelector('[data-toggle-all-providers]'), '全部展开')
  assert.equal(host.querySelectorAll('.us-sub-card').length, 5, '全部展开恢复全部卡片')

  // ---- 三档余量预警配置：胶囊展开 Popover、非法拦截、恢复默认、合法保存 ----
  await click(host.querySelector('[data-alert-tiers-trigger]'), '展开余量预警配置')
  let pop = host.querySelector('[data-alert-tiers-popover]')
  assert.ok(pop, '点击触发胶囊展开三档配置浮层')
  assert.ok(pop.querySelector('input[aria-label="启用第一档预警"]')?.checked, '第一档默认启用')
  const tierInput = (name) => pop.querySelector(`input[aria-label="${name}"]`)
  await act(async () => setInputValue(tierInput('第三档剩余阈值'), '50'))
  assert.ok(pop.querySelector('[role="alert"]')?.textContent.includes('严格递减'), '非严格递减给出清晰错误文案')
  assert.equal([...pop.querySelectorAll('button')].find((btn) => btn.textContent.trim() === '保存').disabled, true, '校验失败时保存禁用')
  await act(async () => setInputValue(tierInput('第三档剩余阈值'), '0'))
  assert.ok(pop.querySelector('[role="alert"]')?.textContent.includes('1–99'), '越界阈值给出 1–99 范围提示')
  await click([...pop.querySelectorAll('button')].find((btn) => btn.textContent.includes('恢复默认')), '恢复默认')
  assert.equal(tierInput('第一档剩余阈值').value, '50', '恢复默认后一档 50')
  assert.equal(tierInput('第二档剩余阈值').value, '25', '恢复默认后二档 25')
  assert.equal(tierInput('第三档剩余阈值').value, '5', '恢复默认后三档 5')
  assert.equal(pop.querySelector('[role="alert"]'), null, '恢复默认后错误提示消失')
  // 每档独立开关：关闭再打开第三档
  await click(pop.querySelector('input[aria-label="启用第三档预警"]'), '关闭第三档')
  assert.ok(pop.querySelector('.us-tier-row.is-off'), '关闭档位的行淡化')
  await click(pop.querySelector('input[aria-label="启用第三档预警"]'), '重新启用第三档')
  await act(async () => setInputValue(tierInput('第一档剩余阈值'), '60'))
  await act(async () => setInputValue(tierInput('第二档剩余阈值'), '30'))
  await act(async () => setInputValue(tierInput('第三档剩余阈值'), '10'))
  const saveBtn = [...pop.querySelectorAll('button')].find((btn) => btn.textContent.trim() === '保存')
  assert.equal(saveBtn.disabled, false, '合法修改后保存可用')
  await click(saveBtn, '保存三档配置')
  await settle()
  assert.equal(host.querySelector('[data-alert-tiers-popover]'), null, '保存后浮层关闭')
  assert.equal(alertTiersSaves.length, 1, 'setAlertTiers 恰好调用一次')
  assert.deepEqual(alertTiersSaves[0], { tier1: { enabled: true, remainingPercent: 60 }, tier2: { enabled: true, remainingPercent: 30 }, tier3: { enabled: true, remainingPercent: 10 } }, '保存 60/30/10 三档配置')
  assert.ok(toasts.some((item) => item.kind === 'success' && item.text.includes('余量预警档位已保存')), '保存成功轻提示')
  assert.ok(host.querySelector('[data-alert-tiers-trigger]').textContent.includes('60%'), '触发胶囊同步展示新阈值')
  // Esc 关闭浮层
  await click(host.querySelector('[data-alert-tiers-trigger]'), '再次展开')
  assert.ok(host.querySelector('[data-alert-tiers-popover]'), '浮层再次展开')
  await pressDocumentEscape()
  assert.equal(host.querySelector('[data-alert-tiers-popover]'), null, 'Esc 关闭配置浮层')

  await click(button('OAuth 登录 / 导入'))
  const modal = host.querySelector('[role="dialog"][aria-label="接入订阅账号"]') ?? host.querySelector('.us-sub-oauth-btns')?.closest('[role="dialog"]')
  assert.ok(modal)
  assert.ok(button('Claude', modal)); assert.ok(button('Codex', modal)); assert.ok(button('Antigravity', modal))
  await click(button('导入文件 / Token', modal))
  const providerSelect = [...modal.querySelectorAll('select')].find((select) => [...select.options].some((option) => option.value === 'glm'))
  assert.ok(providerSelect)
  await act(async () => { providerSelect.value = 'glm'; providerSelect.dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.ok(modal.textContent.includes('API Key'))
  assert.ok(modal.textContent.includes('国内 BigModel') && modal.textContent.includes('国际 Z.ai'))
  assert.ok([...providerSelect.options].some((option) => option.value === 'deepseek'))
  await act(async () => { providerSelect.value = 'deepseek'; providerSelect.dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.ok(modal.textContent.includes('DeepSeek（余额）'))
  assert.ok(modal.textContent.includes('/user/balance'))
  assert.ok(!modal.textContent.includes('国内 BigModel'))
  await unmount()

  // ---- 侧栏角标：仅第三档告急或异常账号点亮（剩余 15% 二档不算）----
  const subAccountsNoUrgent = subAccounts.filter((acc) => acc.id !== 'a3')
  api.subscriptions.list = async () => subAccountsNoUrgent
  await mount(App); await settle()
  const subNav = host.querySelector('button[aria-label="订阅"]')
  const usageNav = host.querySelector('button[aria-label="用量"]')
  assert.ok(subNav, '左侧栏渲染独立「订阅」一级 Tab')
  assert.equal(subNav?.querySelector('.rail-badge'), null, '仅二档偏低（剩余 15%）不挂红数字角标')
  assert.equal(usageNav?.querySelector('.rail-badge'), null, '「用量」Tab 不再承载订阅告警角标')
  api.subscriptions.list = async () => subAccounts
  await act(async () => subscriptionUpdated({ accounts: subAccounts, threshold: 80, alerts: [] }))
  assert.equal(subNav?.querySelector('.rail-badge')?.textContent, '1', '剩余 4%（三档告急）账号出现 → 角标显示 1')

  // ---- App 三档 alerts：tier1/tier2/tier3 分别发 info/warn/error Toast，且都发桌面通知 ----
  await act(async () => subscriptionUpdated({
    accounts: [], threshold: 80,
    alerts: [
      { accountId: 'a1', accountLabel: 'Kimi 工作号', provider: 'kimi', level: 'tier1', thresholdRemainingPercent: 50, window: { id: 'w1', label: '5 小时限额', usedPercent: 70, remainingPercent: 30, resetLabel: '2 小时后重置' } },
      { accountId: 'a2', accountLabel: 'GLM 工作号', provider: 'glm', level: 'tier2', thresholdRemainingPercent: 25, window: { id: 'w2', label: '5 小时限额', usedPercent: 85, remainingPercent: 15, resetLabel: '1 小时后重置' } },
      { accountId: 'a3', accountLabel: 'Codex 工作号', provider: 'codex', level: 'tier3', thresholdRemainingPercent: 5, window: { id: 'w3', label: '5 小时限额', usedPercent: 96, remainingPercent: 4 } }
    ]
  }))
  assert.equal(subNav?.querySelector('.rail-badge'), null, '账号清空后角标熄灭')
  assert.equal(notifications.length, 3, '三档各发一条桌面通知')
  assert.ok(notifications.some((item) => item.title.includes('订阅余量提醒（≤50%）') && item.body.includes('Kimi 工作号（kimi）5 小时限额 剩余 30%（已用 70%） · 2 小时后重置')), '一档：提醒标题 + 剩余/已用/重置正文')
  assert.ok(notifications.some((item) => item.title.includes('订阅余量偏低（≤25%）') && item.body.includes('剩余 15%（已用 85%）')), '二档：偏低标题 + 正文')
  assert.ok(notifications.some((item) => item.title.includes('订阅余量告急（≤5%）') && item.body.includes('剩余 4%（已用 96%）')), '三档：告急标题 + 正文')
  const alertToastKinds = toasts.filter((item) => item.text.includes('订阅余量')).map((item) => item.kind)
  assert.deepEqual(alertToastKinds, ['info', 'warn', 'error'], '三档分别发 info / warn / error Toast')
  await unmount(); delete api.subscriptions; delete api.agyAccount; localStorage.removeItem('agentdeck:subscription-collapsed-providers')
  console.log('PASS 订阅独立页：分组折叠/持久化、agy 组头槽位、剩余电量条四档、三档预警配置、侧栏角标与 OAuth/GLM/DeepSeek 表单')
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
assert.equal(toastText().includes('undefined'), false, '提示文案里不出现 undefined')
console.log('UI BATCH D SMOKE PASSED')

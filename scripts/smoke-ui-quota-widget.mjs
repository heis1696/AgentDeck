#!/usr/bin/env node
/**
 * scripts/smoke-ui-quota-widget.mjs — 订阅配额小窗渲染冒烟（jsdom + React + 离线假桥）
 *
 * 只驱动真实组件（fixtures/ui-quota-widget-bridge），不改写组件内部判定：
 *   QuotaWidgetApp —— 账号列表/危险线告警渲染、厂商筛选切换、全量与单号刷新（含报错内联提示）、
 *                     空态与扫描本机、置顶开关（setPinned + aria-pressed）、一键跳主窗用量页、
 *                     Esc 分层行为（先关 agy 切号流并调 switchCancel，再按 Esc 隐藏小窗）、
 *                     agy 完整内联切号流（确认 → preparing/awaiting_code → 提交授权码 →
 *                     exchanging → done + 状态/配额自动刷新；失败可重试）、
 *                     DeepSeek 仅余额账号渲染（credits.remaining + 明细 small、零误告警）、
 *                     厂商筛选失效自动复位（被筛厂商账号被移除后回落「全部」）、
 *                     openRef 初始竞态（getState 未返回即切号不被误取消）、
 *                     awaiting_code 授权链接经 bridge.openPath（shell.openExternal）打开、
 *                     广播同步（subscriptions:updated / agy-account:changed / quota-widget:state
 *                     隐藏时防孤儿取消 / settings:updated 切换 html.light 与 --ui-font-size）。
 *   App            —— 主窗响应 app:navigate('subscriptions') 导航到独立订阅页、极窄轨小窗按钮触发
 *                     quotaWidget.toggle、Ctrl+K 命令面板出现订阅跳转与小窗命令；全程零桌面通知。
 *
 * 运行：node scripts/smoke-ui-quota-widget.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/?window=quota-widget', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 360, height: 24 }] }

// 离线护栏：小窗冒烟不得触发真实网络访问
const networkCalls = []
const refuseNetwork = (...args) => { networkCalls.push(args); throw new Error('quota widget smoke must stay offline') }
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-ui-quota-widget.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-quota-widget-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { QuotaWidgetApp } from './src/renderer/src/components/usage/QuotaWidgetApp'",
      "export { App } from './src/renderer/src/App'",
      "export { getQuotaWidgetBridge, makeAccount, makeWindow } from './scripts/fixtures/ui-quota-widget-bridge'"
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

const { act, createElement, createRoot, ui, QuotaWidgetApp, App, getQuotaWidgetBridge, makeAccount, makeWindow } = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------------ 工具 */

const api = window.agentdeck
const bridge = getQuotaWidgetBridge()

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
}
const click = (node, label) => act(async () => {
  assert.ok(Boolean(node), `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
const pressEscape = () => act(async () => {
  window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
})
const settle = async (rounds = 3) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const byLabel = (label) => host.querySelector(`button[aria-label="${label}"]`)
const buttonOf = (text, scope = host) => scope ? [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().startsWith(text)) : undefined
const setNativeValue = (node, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
}

// 桌面通知记录器：小窗绝不 notify（主窗仅在 alerts 广播时发，本冒烟广播恒空 alerts）
const notifications = []
api.notify = (title, body) => notifications.push({ title, body })

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const hour = 3_600_000
const now = Date.now()
const accountsFixture = () => [
  makeAccount({
    id: 'acc_claude', provider: 'claude', source: 'oauth', label: 'Claude (alex@example.com)', email: 'alex@example.com',
    plan: 'Max 5x', canRefreshToken: true,
    quota: { checkedAt: now - 60_000, plan: 'Max 5x', windows: [
      makeWindow({ id: 'claude-5h', label: '5 小时限额', usedPercent: 85, remainingPercent: 15, resetAt: now + 2 * hour, resetLabel: '2h 30m 后重置' }),
      makeWindow({ id: 'claude-week', label: '周限额', usedPercent: 42, remainingPercent: 58 })
    ] }
  }),
  makeAccount({
    id: 'acc_codex', provider: 'codex', source: 'local-cli', label: 'Codex (alex@example.com)', email: 'alex@example.com',
    plan: 'Plus', canRefreshToken: true,
    quota: { checkedAt: now - 90_000, plan: 'Plus', windows: [
      makeWindow({ id: 'codex-5h', label: '5 小时限额', usedPercent: 18, remainingPercent: 82 }),
      makeWindow({ id: 'codex-week', label: '周限额', usedPercent: 66, remainingPercent: 34 })
    ] }
  }),
  makeAccount({
    id: 'acc_agy_primary', provider: 'antigravity', source: 'oauth', label: 'Antigravity (primary@antigravity.dev)', email: 'primary@antigravity.dev',
    plan: 'Gemini 3 Pro', canRefreshToken: true,
    quota: { checkedAt: now - 45_000, plan: 'Gemini 3 Pro', windows: [
      makeWindow({ id: 'agy-daily', label: '每日限额', usedPercent: 47, remainingPercent: 53, resetLabel: '1h 30m 后重置' })
    ] }
  }),
  makeAccount({
    id: 'acc_agy_second', provider: 'antigravity', source: 'oauth', label: 'Antigravity (secondary@antigravity.dev)', email: 'secondary@antigravity.dev',
    plan: 'Gemini 3 Pro',
    quota: { checkedAt: now - 45_000, plan: 'Gemini 3 Pro', windows: [
      makeWindow({ id: 'agy2-daily', label: '每日限额', usedPercent: 12, remainingPercent: 88 })
    ] }
  })
]

try {
  /* ---------------------------------------- 1. 账号列表 / 危险线告警 / 厂商筛选 */
  console.log('[1] QuotaWidgetApp：账号卡、危险线告警条、厂商筛选与 agy 在线态')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  assert.equal(host.querySelectorAll('.qw-card').length, 4, '四张账号卡全部渲染')
  assert.ok(host.querySelector('[data-qw-danger]'), '超危险线窗口渲染告警条')
  assert.ok(host.querySelector('[data-qw-danger]').textContent.includes('Claude (alex@example.com)'), '告警条列出账号')
  assert.ok(host.querySelector('[data-qw-danger]').textContent.includes('5 小时限额'), '告警条列出窗口')
  assert.ok(host.querySelector('[data-qw-danger]').textContent.includes('85%'), '告警条列出已用百分比')
  assert.ok(host.querySelector('[data-qw-danger]').textContent.includes('2h 30m 后重置'), '告警条列出重置倒计时')
  assert.ok(host.querySelector('.qw-pill.is-alarm'), '顶栏状态胶囊切红')
  assert.ok(host.querySelector('.qw-pill.is-alarm').textContent.includes('1 告警'), '告警计数正确')

  const claudeCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('alex@example.com') && card.querySelector('.qw-provider')?.textContent.includes('Claude'))
  assert.ok(claudeCard, 'Claude 卡存在')
  assert.ok(claudeCard.className.includes('is-error'), '达危险线的卡切红左边条')
  assert.ok(claudeCard.querySelector('.qw-bar-mark'), '进度条含危险线刻度')
  assert.equal(claudeCard.querySelector('.qw-bar-mark').style.left, '80%', '危险线刻度在 80%')
  assert.ok(claudeCard.querySelector('.qw-bar .is-bad'), '85% 窗口语义红条')
  assert.ok(claudeCard.textContent.includes('2h 30m 后重置'), '卡内窗口重置倒计时')

  assert.ok(host.querySelector('[data-qw-agy]'), 'agy 状态栏渲染')
  assert.ok(host.querySelector('[data-qw-agy]').textContent.includes('primary@antigravity.dev'), 'agy 当前邮箱展示')
  assert.ok(host.querySelector('.qw-agy-dot.is-on'), 'agy 在线圆点')
  const primaryCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('primary@antigravity.dev'))
  assert.ok(primaryCard.querySelector('.qw-chip-live'), 'agy 当前账号标「使用中」')
  const secondaryCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('secondary@antigravity.dev'))
  assert.ok(buttonOf('切到此号', secondaryCard), '非当前 Antigravity 卡有切到此号按钮')

  assert.ok(host.querySelector('.qw-filters'), '接入 ≥2 家厂商时渲染筛选条')
  assert.ok(buttonOf('全部 (4)', host.querySelector('.qw-filters')), '全部胶囊计数')
  assert.ok(buttonOf('Antigravity (2)', host.querySelector('.qw-filters')), '厂商胶囊计数')

  await click(buttonOf('Antigravity (2)', host.querySelector('.qw-filters')), '筛选 Antigravity')
  assert.equal(host.querySelectorAll('.qw-card').length, 2, '筛选后只剩 2 张 Antigravity 卡')
  await click(buttonOf('全部 (4)', host.querySelector('.qw-filters')), '回到全部')
  assert.equal(host.querySelectorAll('.qw-card').length, 4, '回到全部恢复 4 张卡')

  assert.ok(host.querySelector('.qw-foot kbd'), '快捷键注册时底栏展示 kbd')
  assert.ok(host.querySelector('.qw-foot kbd').textContent.includes('Alt+Shift+Q'), '底栏快捷键文案')
  await unmount()
  console.log('PASS 账号卡 / 告警条 / 筛选 / agy 在线态')

  /* ---------------------------------------- 2. 全量与单号刷新（含报错提示条） */
  console.log('[2] QuotaWidgetApp：全量刷新、单号刷新与刷新报错内联提示')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  assert.equal(bridge.calls.refreshCalls.length, 0, '装载不自动刷新')
  await click(byLabel('刷新全部配额'), '全量刷新')
  assert.deepEqual(bridge.calls.refreshCalls, [null], '全量刷新不带账号 id')

  bridge.scriptRefresh([{ error: 'quota upstream down' }])
  await click(byLabel('刷新全部配额'), '刷新报错')
  const notice = host.querySelector('[data-qw-notice]')
  assert.ok(notice, '刷新失败渲染内联提示条')
  assert.ok(notice.className.includes('is-error'), '提示条为报错态')
  assert.ok(notice.textContent.includes('quota upstream down'), '提示条带失败原因')
  await click(byLabel('关闭提示'), '关闭提示条')
  assert.equal(host.querySelector('[data-qw-notice]'), null, '提示条可关闭')

  await click(byLabel('刷新 Codex (alex@example.com)'), '单号刷新')
  assert.ok(bridge.calls.refreshCalls.includes('acc_codex'), '单号刷新带账号 id')
  await unmount()
  console.log('PASS 全量/单号刷新与报错提示')

  /* ---------------------------------------- 3. 空态与扫描本机 */
  console.log('[3] QuotaWidgetApp：空态、扫描本机与打开用量页接入')
  bridge.reset()
  await mount(QuotaWidgetApp)
  await settle()

  assert.ok(host.querySelector('[data-qw-empty]'), '无账号渲染空态')
  assert.equal(byLabel('刷新全部配额').disabled, true, '无账号时全量刷新禁用')
  bridge.scriptScan([{ discoveredCount: 2 }])
  await click(buttonOf('扫描本机', host.querySelector('[data-qw-empty]')), '空态扫描本机')
  const scanNotice = host.querySelector('[data-qw-notice]')
  assert.ok(scanNotice, '扫描结果进提示条')
  assert.ok(scanNotice.textContent.includes('已扫描到 2 个本机 CLI 凭证'), '扫描结果计数')

  bridge.scriptScan([{ error: 'homedir unreadable' }])
  await click(byLabel('关闭提示'), '清提示')
  await click(host.querySelector('.qw-foot .qw-mini-btn'), '底栏迷你扫描')
  assert.ok(host.querySelector('[data-qw-notice]').textContent.includes('homedir unreadable'), '扫描失败原因进提示条')

  assert.equal(bridge.calls.openUsageCalls, 0, '未点跳转前置零')
  await click(buttonOf('打开订阅页接入', host.querySelector('[data-qw-empty]')), '空态打开订阅页')
  assert.equal(bridge.calls.openUsageCalls, 1, 'openUsageView 调用')
  await unmount()
  console.log('PASS 空态与扫描本机')

  /* ---------------------------------------- 4. 置顶开关与一键跳主窗 */
  console.log('[4] QuotaWidgetApp：置顶开关（setPinned + aria-pressed）与完整用量页跳转')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  const pinBtn = byLabel('取消置顶')
  assert.ok(pinBtn, '默认置顶时按钮动作是「取消置顶」')
  assert.equal(pinBtn.getAttribute('aria-pressed'), 'true', 'aria-pressed 反映置顶态')
  await click(pinBtn, '取消置顶')
  assert.ok(bridge.calls.widgetCalls.includes('setPinned:false'), 'setPinned(false) 调用')
  assert.ok(byLabel('始终置顶'), '广播回流后按钮切换为「始终置顶」')
  await click(byLabel('始终置顶'), '恢复置顶')
  assert.ok(bridge.calls.widgetCalls.includes('setPinned:true'), 'setPinned(true) 调用')

  const usageToggleCalls = bridge.calls.widgetCalls.filter((call) => call === 'openUsageView').length
  await click(byLabel('打开订阅管理页'), '一键跳完整用量页')
  assert.equal(bridge.calls.widgetCalls.filter((call) => call === 'openUsageView').length, usageToggleCalls + 1, 'openUsageView 恰好 +1')
  await unmount()
  console.log('PASS 置顶开关与用量页跳转')

  /* ---------------------------------------- 5. 广播同步：状态 / 订阅 / agy / 设置 */
  console.log('[5] QuotaWidgetApp：四路广播同步与隐藏时防孤儿取消')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  await act(async () => bridge.broadcastWidgetState({ pinned: false }))
  assert.ok(byLabel('始终置顶'), 'quota-widget:state 广播同步置顶态')
  await act(async () => bridge.broadcastWidgetState({ open: true, pinned: true }))

  bridge.seedAccounts([
    makeAccount({ id: 'acc_kimi', provider: 'kimi', source: 'oauth', label: 'Kimi (ops@example.com)', email: 'ops@example.com', quota: { checkedAt: now, windows: [makeWindow({ id: 'kimi-5h', label: '5 小时限额', usedPercent: 91, remainingPercent: 9 })] } })
  ])
  await act(async () => bridge.broadcastSubscriptions())
  assert.ok(host.querySelector('[data-qw-danger]').textContent.includes('Kimi (ops@example.com)'), 'subscriptions:updated 同步账号与告警')
  assert.ok(buttonOf('全部 (1)', host.querySelector('.qw-filters')) === undefined, '单一厂商时隐藏筛选条')

  await act(async () => bridge.setAgyStatus({ installed: true, email: 'third@antigravity.dev' }))
  assert.ok(host.querySelector('[data-qw-agy]').textContent.includes('third@antigravity.dev'), 'agy-account:changed 同步当前邮箱')

  // 广播 open=false（小窗被主进程隐藏）时：进行中的切号会话立即取消（防孤儿进程）
  bridge.scriptSwitchStart([])
  await click(buttonOf('切号'), '开启切号确认条')
  await click(buttonOf('确认切换'), '确认切换')
  const startedSession = bridge.calls.switchStartCalls.length
  assert.equal(startedSession, 1, 'switchStart 已发起')
  assert.ok(host.querySelector('[data-qw-agy-flow]'), '切号流展开（awaiting_code）')
  await act(async () => bridge.broadcastWidgetState({ open: false }))
  assert.equal(bridge.calls.switchCancelCalls.length, 1, '隐藏小窗立即 switchCancel（防孤儿登录进程）')
  assert.equal(host.querySelector('[data-qw-agy-flow]'), null, '切号流随之收起')
  await act(async () => bridge.broadcastWidgetState({ open: true }))

  // settings:updated：浅色主题 + 字号同步
  await act(async () => { await api.settings.set({ theme: 'light', uiFontSize: 16 }) })
  assert.ok(document.documentElement.classList.contains('light'), 'settings:updated 切换 html.light')
  assert.equal(document.documentElement.style.getPropertyValue('--ui-font-size'), '16px', '--ui-font-size 同步')
  await act(async () => { await api.settings.set({ theme: 'dark', uiFontSize: 14 }) })
  assert.equal(document.documentElement.classList.contains('light'), false, '切回深色移除 light')
  await unmount()
  console.log('PASS 广播同步与防孤儿取消')

  /* ---------------------------------------- 6. agy 完整内联切号流 */
  console.log('[6] QuotaWidgetApp：agy 内联切号全流程（确认→awaiting_code→提交→done+刷新）')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  // preparing：start 挂起期间显示准备态
  let resolveStart
  bridge.scriptSwitchStart([new Promise((resolve) => { resolveStart = resolve })])
  await click(buttonOf('切号'), '切号')
  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('将退出'), '内联确认条展示当前邮箱')
  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('登录页自选账号'), '未指定目标时展示自选')
  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('若有运行中的 agy 任务'), '确认条提示运行中任务')
  await click(buttonOf('确认切换'), '确认切换')
  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('正在准备切换'), 'preparing 视图')
  assert.equal(bridge.calls.switchStartCalls[0], null, 'switchStart 不带预选邮箱')
  await act(async () => resolveStart({ sessionId: 'agy_flow1', state: 'awaiting_code', targetEmail: null, authUrl: 'https://accounts.google.com/o/oauth2/auth?client_id=demo', email: null, error: null }))

  const flow = host.querySelector('[data-qw-agy-flow]')
  assert.ok(flow.textContent.includes('已打开 Google 授权页'), 'awaiting_code 提示')
  assert.ok(flow.querySelector('a[href="https://accounts.google.com/o/oauth2/auth?client_id=demo"]'), '授权链接可点')
  assert.ok(flow.querySelector('input[aria-label="agy 授权码"]'), '授权码输入框')
  assert.equal(buttonOf('完成切换', flow).disabled, true, '无授权码时提交禁用')

  await act(async () => setNativeValue(flow.querySelector('input[aria-label="agy 授权码"]'), '4/0AUTHCODE'))
  assert.equal(buttonOf('完成切换', flow).disabled, false, '有授权码后提交可用')

  // exchanging：submit 挂起期间显示完成中
  let resolveSubmit
  bridge.scriptSwitchSubmit([new Promise((resolve) => { resolveSubmit = resolve })])
  await click(buttonOf('完成切换', flow), '提交授权码')
  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('正在完成登录'), 'exchanging 视图')
  await act(async () => resolveSubmit({ sessionId: 'agy_flow1', state: 'done', targetEmail: null, authUrl: null, email: 'secondary@antigravity.dev', error: null }))
  await settle()

  assert.ok(host.querySelector('[data-qw-agy-flow]').textContent.includes('已切换到 secondary@antigravity.dev'), 'done 视图展示新账号')
  assert.ok(host.querySelector('[data-qw-agy]').textContent.includes('secondary@antigravity.dev'), 'done 自动刷新 agy 当前邮箱')
  assert.ok(bridge.calls.refreshCalls.includes(null), 'done 自动触发配额刷新')
  assert.deepEqual(bridge.calls.switchSubmitCalls, ['4/0AUTHCODE'], '授权码提交一次')

  await click(buttonOf('完成', host.querySelector('[data-qw-agy-flow]')), '关闭 done 流')
  assert.equal(host.querySelector('[data-qw-agy-flow]'), null, 'done 后流收起')

  // failed：start reject 转失败视图，重试重新发起
  bridge.scriptSwitchStart([new Error('有 agy 任务正在运行，请先等待其结束')])
  await click(buttonOf('切号'), '再次切号')
  await click(buttonOf('确认切换'), '确认切换（将失败）')
  const failedFlow = host.querySelector('[data-qw-agy-flow]')
  assert.ok(failedFlow.textContent.includes('切换失败'), '失败视图')
  assert.ok(failedFlow.textContent.includes('有 agy 任务正在运行'), '失败原因展示')
  const startCallsBeforeRetry = bridge.calls.switchStartCalls.length
  await click(buttonOf('重试', failedFlow), '重试')
  assert.equal(bridge.calls.switchStartCalls.length, startCallsBeforeRetry + 1, '重试重新发起 switchStart')
  await unmount()
  console.log('PASS agy 内联切号全流程')

  /* ---------------------------------------- 7. Esc 分层行为 */
  console.log('[7] QuotaWidgetApp：Esc 先关切号流（含 switchCancel）再隐藏小窗')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  const closeCallsBefore = bridge.calls.widgetCalls.filter((call) => call === 'close').length
  await pressEscape()
  assert.equal(bridge.calls.widgetCalls.filter((call) => call === 'close').length, closeCallsBefore + 1, '无流时 Esc 隐藏小窗')

  // 托盘/快捷键重新呼出（quota-widget:state 广播 open:true），再测切号流的 Esc 分层
  await act(async () => bridge.broadcastWidgetState({ open: true }))
  await click(buttonOf('切号'), '切号')
  await click(buttonOf('确认切换'), '确认切换（进入 awaiting_code）')
  assert.ok(host.querySelector('[data-qw-agy-flow]'), '切号流展开')
  const cancelsBefore = bridge.calls.switchCancelCalls.length
  await pressEscape()
  assert.equal(bridge.calls.switchCancelCalls.length, cancelsBefore + 1, 'Esc 取消进行中的切号会话（switchCancel 调用 +1）')
  assert.equal(host.querySelector('[data-qw-agy-flow]'), null, 'Esc 后切号流收起')
  assert.equal(bridge.calls.widgetCalls.filter((call) => call === 'close').length, closeCallsBefore + 1, '第一次 Esc 不隐藏小窗')

  await click(buttonOf('切号'), '再开确认条')
  await pressEscape()
  assert.equal(bridge.calls.switchCancelCalls.length, cancelsBefore + 1, '确认条阶段无会话可取消')
  assert.equal(host.querySelector('[data-qw-agy-flow]'), null, 'Esc 关闭确认条')
  assert.equal(bridge.calls.widgetCalls.filter((call) => call === 'close').length, closeCallsBefore + 1, '仍不隐藏小窗')
  await pressEscape()
  assert.equal(bridge.calls.widgetCalls.filter((call) => call === 'close').length, closeCallsBefore + 2, '流关闭后再 Esc 才隐藏小窗')
  await unmount()
  console.log('PASS Esc 分层行为')

  /* ---------------------------------------- 8. DeepSeek 仅余额账号与厂商筛选自动复位 */
  console.log('[8] QuotaWidgetApp：DeepSeek 余额卡（零误告警）与筛选失效自动复位')
  bridge.reset()
  bridge.seedAccounts([
    makeAccount({
      id: 'acc_deepseek', provider: 'deepseek', source: 'manual', label: 'DeepSeek (pay@example.com)', email: 'pay@example.com',
      quota: { checkedAt: now - 30_000, windows: [], credits: { label: '账户余额', remaining: '¥25.00', detail: '充值 ¥20.00 · 赠金 ¥5.00' } }
    })
  ])
  await mount(QuotaWidgetApp)
  await settle()

  const dsCard = [...host.querySelectorAll('.qw-card')].find((card) => card.querySelector('.qw-provider')?.textContent.includes('DeepSeek'))
  assert.ok(dsCard, 'DeepSeek 余额卡渲染')
  assert.ok(!dsCard.className.includes('is-error'), '仅余额账号不误报危险卡')
  const dsCredits = dsCard.querySelector('.qw-credits')
  assert.ok(dsCredits, '余额区块渲染')
  assert.ok(dsCredits.textContent.includes('账户余额'), '余额标签展示')
  assert.ok(dsCredits.textContent.includes('¥25.00'), '余额数值展示')
  assert.ok(dsCredits.querySelector('small')?.textContent.includes('充值 ¥20.00 · 赠金 ¥5.00'), '充值/赠金明细 small 行')
  assert.equal(host.querySelector('[data-qw-danger]'), null, '无窗口数据不触发告警条')
  assert.ok(host.querySelector('.qw-pill.is-ok')?.textContent.includes('1 账号'), '顶栏绿色状态胶囊')
  await unmount()
  console.log('PASS DeepSeek 仅余额账号渲染与零误告警')

  // 筛选失效自动复位·形态一：两家厂商 → 筛选 Codex → 远端移除后只剩一家（筛选条隐藏）→ 回落「全部」
  const claudeOnly = () => makeAccount({ id: 'acc_claude', provider: 'claude', source: 'oauth', label: 'Claude (alex@example.com)', email: 'alex@example.com', quota: { checkedAt: now, windows: [makeWindow({ id: 'c5', label: '5 小时限额', usedPercent: 20, remainingPercent: 80 })] } })
  bridge.reset()
  bridge.seedAccounts([
    claudeOnly(),
    makeAccount({ id: 'acc_codex', provider: 'codex', source: 'local-cli', label: 'Codex (alex@example.com)', email: 'alex@example.com', quota: { checkedAt: now, windows: [makeWindow({ id: 'x5', label: '5 小时限额', usedPercent: 30, remainingPercent: 70 })] } })
  ])
  await mount(QuotaWidgetApp)
  await settle()
  await click(buttonOf('Codex (1)', host.querySelector('.qw-filters')), '筛选 Codex')
  assert.equal(host.querySelectorAll('.qw-card').length, 1, '筛选后仅剩 Codex 卡')
  bridge.seedAccounts([claudeOnly()])
  await act(async () => bridge.broadcastSubscriptions())
  assert.equal(host.querySelector('.qw-filters'), null, '仅剩一家厂商时筛选条隐藏')
  assert.equal(host.querySelectorAll('.qw-card').length, 1, '筛选自动复位到「全部」，列表不卡死空窗')
  assert.ok([...host.querySelectorAll('.qw-card')].some((card) => card.textContent.includes('Claude')), '复位后展示的是 Claude 卡')

  // 筛选失效自动复位·形态二：仍有两家厂商但被筛的那家账号全没了 → 同样回落「全部」
  bridge.seedAccounts([
    claudeOnly(),
    makeAccount({ id: 'acc_kimi', provider: 'kimi', source: 'oauth', label: 'Kimi (ops@example.com)', email: 'ops@example.com', quota: { checkedAt: now, windows: [makeWindow({ id: 'k5', label: '5 小时限额', usedPercent: 10, remainingPercent: 90 })] } })
  ])
  await act(async () => bridge.broadcastSubscriptions())
  await click(buttonOf('Kimi (1)', host.querySelector('.qw-filters')), '筛选 Kimi')
  assert.equal(host.querySelectorAll('.qw-card').length, 1, '筛选 Kimi 后只剩 Kimi 卡')
  bridge.seedAccounts([
    claudeOnly(),
    makeAccount({ id: 'acc_codex', provider: 'codex', source: 'local-cli', label: 'Codex (alex@example.com)', email: 'alex@example.com', quota: { checkedAt: now, windows: [makeWindow({ id: 'x5', label: '5 小时限额', usedPercent: 30, remainingPercent: 70 })] } })
  ])
  await act(async () => bridge.broadcastSubscriptions())
  assert.equal(host.querySelectorAll('.qw-card').length, 2, '被筛厂商账号全被移除后自动复位「全部」（2 张卡）')
  await unmount()
  console.log('PASS 厂商筛选失效自动复位')

  /* ---------------------------------------- 9. openRef 初始竞态与授权链接 openPath */
  console.log('[9] QuotaWidgetApp：getState 未返回即切号不被误取消 + awaiting_code 授权链接走系统浏览器')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  bridge.holdGetState()
  await mount(QuotaWidgetApp)
  // getState 仍被挂起（IPC 往返未返回）：此刻切号 → 拿到 awaiting_code 会话后不得被 openRef 误杀
  await click(buttonOf('切号'), 'getState 未返回即切号')
  await click(buttonOf('确认切换'), '确认切换')
  await settle()
  assert.equal(bridge.calls.switchCancelCalls.length, 0, 'getState 未返回时切号会话不被误取消')
  assert.ok(host.querySelector('[data-qw-agy-flow]')?.textContent.includes('已打开 Google 授权页'), 'awaiting_code 会话存活')

  // awaiting_code 授权链接：点击 preventDefault 并经主进程 shell.openExternal 打开（不弹 Electron 空白窗）
  const authLink = host.querySelector('[data-qw-agy-flow] a.qw-flow-link')
  assert.ok(authLink, '授权链接渲染')
  await act(async () => authLink.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })))
  assert.deepEqual(bridge.calls.openPathCalls, ['https://accounts.google.com/o/oauth2/auth?client_id=demo'], '点击链接调用 bridge.openPath(authUrl)')

  bridge.releaseGetState()
  await settle()
  assert.ok(host.querySelector('[data-qw-agy-flow]'), 'getState 返回后会话仍在（初始 open=true 不再反转）')
  await act(async () => bridge.broadcastWidgetState({ open: false }))
  await act(async () => bridge.broadcastWidgetState({ open: true }))
  await unmount()
  console.log('PASS openRef 初始竞态与授权链接 openPath')

  /* ---------------------------------------- 10. 主窗 App：导航 / 极窄轨 / 命令面板 */
  console.log('[10] App：app:navigate 导航、极窄轨小窗按钮与 Ctrl+K 命令')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  bridge.broadcastWidgetState({ open: false })
  await mount(App)
  await settle()

  const railBtn = host.querySelector('button[aria-label="订阅配额小窗"]')
  assert.ok(railBtn, '极窄轨渲染小窗快捷按钮')
  assert.ok(railBtn.className.includes('rail-widget-btn'), '极窄轨按钮样式类')
  assert.equal(railBtn.getAttribute('aria-pressed'), 'false', '初始未开小窗')
  assert.ok(railBtn.querySelector('.rail-widget-dot'), '配额告警红点显示')

  const toggleCallsBefore = bridge.calls.widgetCalls.length
  await click(railBtn, '极窄轨小窗按钮')
  assert.equal(bridge.calls.widgetCalls.length, toggleCallsBefore + 1, '按钮触发 quotaWidget.toggle（open/close +1）')
  assert.equal(railBtn.getAttribute('aria-pressed'), 'true', '广播回流后按钮激活态')

  await act(async () => bridge.emitAppNavigate('subscriptions'))
  await settle()
  assert.ok(host.querySelector('[data-subscription-panel]'), 'app:navigate(subscriptions) 导航到独立订阅页')
  assert.ok(host.querySelector('.us-widget-btn'), '订阅页页头注入快捷小窗按钮')
  assert.ok(host.querySelector('.us-widget-btn').getAttribute('aria-pressed') === 'true', '订阅页按钮同步小窗开启态')

  await act(async () => bridge.emitAppNavigate('usage'))
  await settle()
  assert.ok(host.querySelector('.us-controls'), 'app:navigate(usage) 仍可导航到用量页')
  assert.equal(host.querySelector('[data-subscription-panel]'), null, '用量页不再内嵌订阅面板')
  assert.ok([...host.querySelectorAll('.us-controls > button')].every((node) => !node.className.includes('us-widget-btn')), '.us-controls 刷新按钮顺序不受影响')

  await act(async () => ui.palette.open())
  await settle()
  const command = [...host.querySelectorAll('button')].find((node) => node.textContent.includes('订阅配额小窗'))
  assert.ok(command, '命令面板出现订阅配额小窗命令')
  const paletteCallsBefore = bridge.calls.widgetCalls.length
  await click(command, '命令面板执行小窗开关')
  assert.equal(bridge.calls.widgetCalls.length, paletteCallsBefore + 1, '命令触发 quotaWidget.toggle')
  await act(async () => ui.palette.close())
  await unmount()
  console.log('PASS 主窗导航 / 极窄轨按钮 / 命令面板')
} finally {
  if (host.hasChildNodes()) await act(async () => { reactRoot.render(null) })
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
assert.deepEqual(notifications, [], '小窗冒烟全程零桌面通知（bridge.notify 不被小窗调用）')
console.log('UI QUOTA WIDGET SMOKE PASSED')

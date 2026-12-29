#!/usr/bin/env node
/**
 * scripts/smoke-ui-quota-widget.mjs — 订阅配额小窗渲染冒烟（jsdom + React + 离线假桥）
 *
 * 只驱动真实组件（fixtures/ui-quota-widget-bridge），不改写组件内部判定：
 *   QuotaWidgetApp —— 账号列表、剩余电量条（填色宽度=剩余百分比 + 三档阈值微刻度 +
 *                     「剩余 X% / 已用 Y%」同侧双标）、顶部常驻告警横幅已移除、
 *                     仅第三档告急（剩余 ≤ 档3阈值且已启用）或 error/expired 账号
 *                     才飙红卡片并切「N 告急」胶囊、厂商筛选切换、全量与单号刷新
 *                     （含报错内联提示）、空态与扫描本机、置顶开关（setPinned +
 *                     aria-pressed）、一键跳主窗用量页、Esc 分层行为（先关 agy 切号流
 *                     并调 switchCancel，再按 Esc 隐藏小窗）、agy 完整内联切号流
 *                     （确认 → preparing/awaiting_code → 提交授权码 → exchanging →
 *                     done + 状态/配额自动刷新；失败可重试）、DeepSeek 仅余额账号渲染
 *                     （credits.remaining + 明细 small、零误告警）、厂商筛选失效自动复位
 *                     （被筛厂商账号被移除后回落「全部」）、openRef 初始竞态
 *                     （getState 未返回即切号不被误取消）、awaiting_code 授权链接经
 *                     bridge.openPath（shell.openExternal）打开、广播同步
 *                     （subscriptions:updated / agy-account:changed / quota-widget:state
 *                     隐藏时防孤儿取消 / settings:updated 切换 html.light 与 --ui-font-size）。
 *   App            —— 主窗响应 app:navigate('subscriptions') 导航到独立订阅页、极窄轨小窗按钮触发
 *                     quotaWidget.toggle、侧栏「订阅」数字角标与极窄轨小窗红点仅在第三档告急或异常账号时点亮、
 *                     Ctrl+K 命令面板出现订阅跳转与小窗命令；全程零桌面通知。
 *
 * 运行：node scripts/smoke-ui-quota-widget.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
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
      "export { StrictMode, act, createElement } from 'react'",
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

const { StrictMode, act, createElement, createRoot, ui, QuotaWidgetApp, App, getQuotaWidgetBridge, makeAccount, makeWindow } = await import(pathToFileURL(outfile).href)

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
      makeWindow({ id: 'gemini-5h', label: 'Gemini Models · Five Hour Limit Remaining', usedPercent: 47, remainingPercent: 53, resetLabel: '1h 30m 后重置' }),
      makeWindow({ id: 'gemini-weekly', label: 'Gemini Models · Weekly Limit Remaining', usedPercent: 30, remainingPercent: 70 }),
      makeWindow({ id: '3p-5h', label: 'Claude and GPT models · Five Hour Limit Remaining', usedPercent: 80, remainingPercent: 20 }),
      makeWindow({ id: '3p-weekly', label: 'Claude and GPT models · Weekly Limit Remaining', usedPercent: 10, remainingPercent: 90 }),
      makeWindow({ id: 'extra', label: '额外模型窗口', usedPercent: null, remainingPercent: null })
    ] }
  }),
  makeAccount({
    id: 'acc_agy_second', provider: 'antigravity', source: 'oauth', label: 'Antigravity (secondary@antigravity.dev)', email: 'secondary@antigravity.dev',
    plan: 'Gemini 3 Pro',
    quota: { checkedAt: now - 45_000, plan: 'Gemini 3 Pro', windows: [
      makeWindow({ id: 'gemini-weekly', label: 'Gemini Weekly', usedPercent: 12, remainingPercent: 88 })
    ] }
  })
]

try {
  /* ---------------------------------------- 1. 账号列表 / 剩余电量条 / 厂商筛选 */
  console.log('[1] QuotaWidgetApp：账号卡、剩余电量条（三档刻度+同侧双标）、厂商筛选与 agy 在线态')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()

  assert.equal(host.querySelectorAll('.qw-card').length, 4, '四张账号卡全部渲染')
  const agyMatrixCard = [...host.querySelectorAll('.qw-card')].find(c => c.textContent.includes('primary@antigravity.dev'))
  assert.deepEqual([...agyMatrixCard.querySelectorAll('.quota-matrix > .quota-matrix-cell strong')].map(n => n.textContent), ['53%', '70%', '20%', '90%'], '小窗四个 bucket 顺序正确')
  assert.ok(agyMatrixCard.querySelector('.quota-matrix-extra')?.textContent.includes('额外模型窗口未知'), '小窗保留额外窗口和未知值')
  const partialAgyCard = [...host.querySelectorAll('.qw-card')].find(c => c.textContent.includes('secondary@antigravity.dev'))
  assert.equal(partialAgyCard.querySelectorAll('.quota-matrix-cell').length, 1)
  assert.match(partialAgyCard.textContent, /Gemini · 周额度剩余88%/)
  assert.doesNotMatch(partialAgyCard.textContent, /未返回|Claude|5 小时/)
  assert.equal(host.querySelector('[data-qw-danger]'), null, '顶部常驻告警横幅已彻底移除')
  assert.ok(host.querySelector('.qw-pill.is-ok'), '无告急账号时顶栏绿色状态胶囊')
  assert.ok(host.querySelector('.qw-pill.is-ok').textContent.includes('4 账号'), '绿色胶囊计数正确')
  assert.equal(host.querySelector('.qw-pill.is-alarm'), null, '仅二档偏低不切告急胶囊')

  const claudeCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('alex@example.com') && card.querySelector('.qw-provider')?.textContent.includes('Claude'))
  assert.ok(claudeCard, 'Claude 卡存在')
  assert.ok(!claudeCard.className.includes('is-error'), '剩余 15%（二档偏低）不飙红卡片')
  // 剩余电量条：usedPercent 85 / remainingPercent 15 → 填充宽度 = 剩余 15%，琥珀（二档段位）
  const claude5hBar = claudeCard.querySelector('.qw-bar')
  assert.ok(claude5hBar, '窗口渲染电量条')
  assert.equal(claude5hBar.querySelector('i').style.width, '15%', '填色宽度 = 剩余百分比（15%）')
  assert.equal(claude5hBar.querySelector('.qw-bar-used')?.style.width, '85%', '对冲已用段宽度 = 已用百分比（85%）')
  assert.ok(claude5hBar.querySelector('i.is-warn'), '剩余 15% 落在二档段位（琥珀条）')
  const claude5hWin = claude5hBar.closest('.qw-win')
  assert.ok(claude5hWin.textContent.includes('剩余 15%'), '同侧双标：剩余 15%')
  assert.ok(claude5hWin.textContent.includes('已用 85%'), '同侧双标：已用 85%')
  assert.ok(claude5hWin.textContent.includes('2h 30m 后重置'), '顶行右侧重置倒计时')
  // 三档微刻度线：默认 50 / 25 / 5 全启用
  const marks = claude5hBar.querySelectorAll('.qw-bar-mark')
  assert.equal(marks.length, 3, '渲染三档阈值微刻度线')
  assert.deepEqual([...marks].map((mark) => mark.style.left), ['50%', '25%', '5%'], '刻度线位于三档阈值')

  // 四档色阶抽检：正常翠绿（未触达一档）/ 一档钴靛
  const codexCard = [...host.querySelectorAll('.qw-card')].find((card) => card.querySelector('.qw-provider')?.textContent.includes('Codex'))
  assert.ok(codexCard, 'Codex 卡存在')
  const codex5hWin = [...codexCard.querySelectorAll('.qw-win')].find((win) => win.querySelector('.qw-bar i').style.width === '82%')
  assert.ok(codex5hWin, '剩余 82% 窗口存在')
  assert.ok(codex5hWin.querySelector('.qw-bar i.is-ok'), '剩余 82% 未触达一档 → 翠绿条')
  assert.ok(codex5hWin.querySelector('.qw-rem.is-ok')?.textContent.includes('剩余 82%'), '剩余标同色翠绿')
  const codexWeekWin = [...codexCard.querySelectorAll('.qw-win')].find((win) => win.querySelector('.qw-bar i').style.width === '34%')
  assert.ok(codexWeekWin, '剩余 34% 窗口存在')
  assert.ok(codexWeekWin.querySelector('.qw-bar i.is-notice'), '剩余 34% 触达一档（≤50%）→ 钴靛条')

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
  assert.ok(host.querySelector('[data-qw-foot-tiers]').textContent.includes('预警 50% / 25% / 5%'), '底栏展示三档预警概览')
  await unmount()
  console.log('PASS 账号卡 / 剩余电量条 / 筛选 / agy 在线态')

  /* ---------------------------------------- 1.5 第三档告急才轻提示 */
  console.log('[1.5] QuotaWidgetApp：仅第三档告急（剩余 ≤5%）或异常账号飙红卡与告急胶囊')
  bridge.reset()
  bridge.seedAccounts([
    makeAccount({
      id: 'acc_urgent', provider: 'claude', source: 'oauth', label: 'Claude (urgent@example.com)', email: 'urgent@example.com',
      quota: { checkedAt: now, windows: [makeWindow({ id: 'u-5h', label: '5 小时限额', usedPercent: 96, remainingPercent: 4 })] }
    }),
    makeAccount({ id: 'acc_expired', provider: 'kimi', source: 'oauth', label: 'Kimi (dead@example.com)', email: 'dead@example.com', status: 'expired' })
  ])
  await mount(QuotaWidgetApp)
  await settle()

  const urgentCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('urgent@example.com'))
  assert.ok(urgentCard, '告急卡存在')
  assert.ok(urgentCard.className.includes('is-error'), '剩余 4%（第三档告急）卡片切红')
  assert.ok(urgentCard.querySelector('.qw-bar i.is-bad'), '剩余 4% 落在三档段位（红条）')
  const expiredCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('dead@example.com'))
  assert.ok(expiredCard.className.includes('is-error'), 'expired 状态账号卡片切红')
  assert.ok(host.querySelector('.qw-pill.is-alarm'), '有告急账号时顶栏胶囊切红')
  assert.ok(host.querySelector('.qw-pill.is-alarm').textContent.includes('2 告急'), '告急计数 = 第三档告急 + 异常账号')
  assert.ok(host.querySelector('[data-qw-foot-tiers]'), '底栏预警概览仍在')
  await unmount()
  console.log('PASS 仅第三档告急/异常账号轻提示')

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

  // 初始 getState 迟到竞态：挂载后 getState 尚未返回就点击取消置顶，旧 getState 快照迟到不得把置顶按钮翻回 true
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  bridge.holdGetState()
  await mount(QuotaWidgetApp)
  await click(byLabel('取消置顶'), 'getState 返回前取消置顶')
  assert.ok(byLabel('始终置顶'), '点击后已切换为未置顶态')
  await act(async () => bridge.releaseGetState({ open: true, pinned: true, shortcut: 'Alt+Shift+Q', shortcutRegistered: true }))
  await settle()
  assert.ok(byLabel('始终置顶'), '迟到的旧 getState 快照不覆盖已生效的取消置顶态')
  await unmount()

  // 快速双击置顶按钮（两次点击都发生在首个 setPinned IPC 返回之前）：先后发送 false 与 true，不被旧响应翻回
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  await mount(QuotaWidgetApp)
  await settle()
  bridge.holdSetPinned(true)
  const pinEl = byLabel('取消置顶')
  await act(async () => {
    pinEl.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    pinEl.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.deepEqual(bridge.calls.widgetCalls.filter((c) => c.startsWith('setPinned:')), ['setPinned:false', 'setPinned:true'], '快速双击先后发出 setPinned(false) 与 setPinned(true)，不吞掉第二次切换')
  await act(async () => { bridge.releaseNextSetPinned() })
  await settle()
  assert.ok(byLabel('取消置顶'), '首包 setPinned(false) 回流不把按钮翻回未置顶')
  await act(async () => { bridge.releaseNextSetPinned() })
  await settle()
  assert.ok(byLabel('取消置顶'), '尾包 setPinned(true) 结算后稳定为置顶态')
  await unmount()

  // StrictMode 双挂载回归（对齐 main.tsx 真实入口）：持久化 pinned=false 时初始 getState 不得因 cleanup 丢弃
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  bridge.seedWidgetState({ open: true, pinned: false })
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(StrictMode, null, createElement(QuotaWidgetApp)))
  })
  await settle()
  assert.ok(byLabel('始终置顶'), 'StrictMode 下持久化 pinned=false 的初始 getState 正常水合，不被默认 true 掩盖')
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
  assert.ok([...host.querySelectorAll('.qw-card')].some((card) => card.textContent.includes('ops@example.com')), 'subscriptions:updated 同步账号列表')
  assert.equal(host.querySelector('[data-qw-danger]'), null, '广播同步后仍无常驻告警横幅')
  assert.ok(host.querySelector('.qw-pill.is-ok')?.textContent.includes('1 账号'), '剩余 9%（二档）不切告急胶囊')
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

  bridge.reset()
  bridge.seedAccounts([makeAccount({
    id: 'agy-empty', provider: 'antigravity', label: '无窗口',
    quota: { checkedAt: now, windows: [] }
  })])
  await mount(QuotaWidgetApp)
  await settle()
  assert.match(host.querySelector('.quota-matrix-wrap').textContent, /暂无额度数据/)
  assert.equal(host.querySelector('.quota-matrix-track'), null)
  assert.doesNotMatch(host.querySelector('.quota-matrix-wrap').textContent, /0%/)
  await unmount()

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
  console.log('[10] App：app:navigate 导航、极窄轨小窗按钮（第三档才亮红点）与 Ctrl+K 命令')
  bridge.reset()
  bridge.seedAccounts(accountsFixture())
  bridge.broadcastWidgetState({ open: false })
  await mount(App)
  await settle()

  const railBtn = host.querySelector('button[aria-label="订阅配额小窗"]')
  assert.ok(railBtn, '极窄轨渲染小窗快捷按钮')
  assert.ok(railBtn.className.includes('rail-widget-btn'), '极窄轨按钮样式类')
  assert.equal(railBtn.getAttribute('aria-pressed'), 'false', '初始未开小窗')
  assert.equal(railBtn.querySelector('.rail-widget-dot'), null, 'fixture 最高只到二档偏低 → 不亮红点')
  assert.equal(host.querySelector('button[aria-label="订阅"] .rail-badge'), null, '二档偏低不挂「订阅」数字角标')

  const toggleCallsBefore = bridge.calls.widgetCalls.length
  await click(railBtn, '极窄轨小窗按钮')
  assert.equal(bridge.calls.widgetCalls.length, toggleCallsBefore + 1, '按钮触发 quotaWidget.toggle（open/close +1）')
  assert.equal(railBtn.getAttribute('aria-pressed'), 'true', '广播回流后按钮激活态')

  // 第三档告急（剩余 4%）出现 → 极窄轨红点与「订阅」角标同时点亮
  bridge.seedAccounts([
    ...accountsFixture(),
    makeAccount({
      id: 'acc_urgent3', provider: 'codex', source: 'local-cli', label: 'Codex (urgent@example.com)', email: 'urgent@example.com',
      quota: { checkedAt: now, windows: [makeWindow({ id: 'u3-5h', label: '5 小时限额', usedPercent: 96, remainingPercent: 4 })] }
    })
  ])
  await act(async () => bridge.broadcastSubscriptions())
  assert.ok(railBtn.querySelector('.rail-widget-dot'), '第三档告急时极窄轨小窗按钮亮红点')
  assert.equal(host.querySelector('button[aria-label="订阅"] .rail-badge')?.textContent, '1', '「订阅」角标计数 1（仅告急账号）')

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

  /* ---------------------------------------- 11. 视觉升级回归：加载/错误态、未知不显示0、长名称与状态标识、Enter 切号 */
  console.log('[11] QuotaWidgetApp：加载态/失败重试、未知配额不伪造 0、长名称与过期/异常标识、Enter 提交切号与 CSS 契约')
  bridge.reset()
  const originalList = api.subscriptions.list
  let resolveList
  let rejectList
  api.subscriptions.list = () => new Promise((resolve, reject) => { resolveList = resolve; rejectList = reject })
  await mount(QuotaWidgetApp)
  assert.ok(host.querySelector('[data-qw-loading]'), '读取未返回前渲染加载态')
  assert.equal(host.querySelector('[data-qw-empty]'), null, '加载态不得提前伪装空态')
  assert.ok(host.querySelector('.qw-pill.is-muted')?.textContent.includes('读取中'), '加载态顶栏显示「读取中」而非 0 账号')

  await act(async () => rejectList(new Error('accounts storage locked')))
  await settle()
  assert.ok(host.querySelector('[data-qw-error]'), '首读失败进入错误态')
  assert.ok(host.querySelector('[data-qw-error]').textContent.includes('accounts storage locked'), '错误态透出真实原因')
  assert.equal(host.querySelector('.qw-pill.is-ok'), null, '首读失败不得显示 0 账号')

  api.subscriptions.list = async () => [
    makeAccount({
      id: 'acc_long',
      provider: 'codex',
      source: 'oauth',
      label: 'Codex (主力工作空间非常长的账号名称用于验证窄窗下不会挤出或丢失提示)',
      email: 'very-long-enterprise-user-alias@subdomain.company.example.com',
      plan: 'Pro',
      status: 'ok',
      quota: {
        checkedAt: now - 15_000,
        windows: [
          makeWindow({ id: 'w_unknown', label: '未知读数窗口', usedPercent: null, remainingPercent: null, resetAt: now - 60_000 }),
          makeWindow({ id: 'w_tier1', label: '周限额', usedPercent: 60, remainingPercent: 40, resetLabel: '周日重置' })
        ],
        credits: { label: '扩展额度', unlimited: true }
      }
    }),
    makeAccount({
      id: 'acc_exp_no_err',
      provider: 'claude',
      source: 'oauth',
      label: 'Claude (过期号)',
      status: 'expired'
    }),
    makeAccount({
      id: 'acc_agy_cur',
      provider: 'antigravity',
      source: 'oauth',
      label: 'Antigravity (primary@antigravity.dev)',
      email: 'primary@antigravity.dev',
      status: 'ok',
      quota: { checkedAt: now, windows: [makeWindow({ id: 'w_ok', label: '每日限额', usedPercent: 25, remainingPercent: 75 })] }
    })
  ]
  await click(buttonOf('重试', host.querySelector('[data-qw-error]')), '错误态点击重试')
  await settle()

  assert.equal(host.querySelector('[data-qw-error]'), null, '重试成功后错误态收起')
  assert.equal(host.querySelectorAll('.qw-card').length, 3, '重试后加载 3 张真实账号卡')
  const longCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('主力工作空间'))
  assert.ok(longCard, '长名称账号卡存在')
  assert.ok(longCard.querySelector('.qw-ico'), '卡片渲染主题色图标徽章')
  assert.ok(longCard.querySelector('.qw-email-sub')?.textContent.includes('very-long-enterprise-user-alias'), '标题与邮箱不同时独立展示区分邮箱')
  const unknownWin = [...longCard.querySelectorAll('.qw-win')].find((w) => w.textContent.includes('未知读数窗口'))
  assert.ok(unknownWin, '未知读数窗口渲染')
  assert.ok(unknownWin.querySelector('.qw-win-num')?.textContent.includes('未知'), '未知窗口主数字显示「未知」而非 0%')
  assert.ok(unknownWin.querySelector('.qw-rem')?.textContent.includes('剩余 未知'), '未知窗口剩余标注「剩余 未知」')
  assert.ok(unknownWin.querySelector('.qw-used')?.textContent.includes('已用 未知'), '未知窗口已用标注「已用 未知」')
  assert.ok(unknownWin.querySelector('.qw-bar.is-unknown'), '未知窗口进度条标记 is-unknown')
  assert.ok(unknownWin.querySelector('.qw-win-reset.is-expired')?.textContent.includes('已到重置窗口'), '过期 resetAt 显示「已到重置窗口」')
  const tier1Win = [...longCard.querySelectorAll('.qw-win')].find((w) => w.textContent.includes('周限额'))
  assert.ok(tier1Win.querySelector('.qw-win-alert.is-tier1')?.textContent.includes('提醒'), '一档命中窗口展示「提醒」微标签')
  assert.ok(longCard.querySelector('.qw-credits')?.textContent.includes('不限额'), 'unlimited 余额诚实显示「不限额」')

  const expCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('过期号'))
  assert.ok(expCard, 'expired 账号卡存在')
  assert.ok(expCard.className.includes('is-error'), 'expired 状态账号切红')
  assert.ok(expCard.querySelector('.qw-chip-status.is-bad')?.textContent.includes('已过期'), 'expired 账号展示「已过期」状态标签')
  assert.ok(expCard.querySelector('.qw-card-err')?.textContent.includes('凭证已过期'), '缺少 error 文案时仍显示明确过期提示')

  const curCard = [...host.querySelectorAll('.qw-card')].find((card) => card.textContent.includes('primary@antigravity.dev'))
  assert.ok(curCard.className.includes('is-current'), '当前账号卡附加 .is-current 视觉识别')
  assert.ok(curCard.querySelector('.qw-chip-live')?.textContent.includes('当前使用'), '当前账号标记「当前使用」')

  // 授权码输入框按 Enter 键直接提交切号
  bridge.scriptSwitchStart([])
  bridge.scriptSwitchSubmit([])
  await click(buttonOf('切号'), '切号')
  await click(buttonOf('确认切换'), '确认切换')
  const codeInput = host.querySelector('input[aria-label="agy 授权码"]')
  await act(async () => setNativeValue(codeInput, '4/0ENTER_CODE'))
  await act(async () => {
    codeInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await settle()
  assert.ok(bridge.calls.switchSubmitCalls.includes('4/0ENTER_CODE'), '授权码输入框按 Enter 键触发 switchSubmit')
  await unmount()
  api.subscriptions.list = originalList

  // CSS 契约校验：保留拖拽区/非拖拽区、窄屏适配媒体查询与减少动效规则
  const qwCss = fs.readFileSync(path.join(root, 'src/renderer/src/polish/quota-widget.css'), 'utf8')
  assert.match(qwCss, /\.qw-head[\s\S]*?-webkit-app-region:\s*drag/, 'quota-widget.css 保留顶栏拖拽区')
  assert.match(qwCss, /\.qw-head-actions[\s\S]*?-webkit-app-region:\s*no-drag/, 'quota-widget.css 保留右侧按钮非拖拽点击区')
  assert.match(qwCss, /@media\s*\(max-width:\s*365px\)/, 'quota-widget.css 包含窄窗同步文案退让断点')
  assert.match(qwCss, /@media\s*\(max-width:\s*335px\)/, 'quota-widget.css 包含极窄窗底栏换行断点')
  assert.match(qwCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, 'quota-widget.css 包含减少动效支持')
  console.log('PASS 视觉升级回归：加载/错误态、未知不显示0、长名称与状态标识、Enter 切号与 CSS 契约')
} finally {
  if (host.hasChildNodes()) await act(async () => { reactRoot.render(null) })
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(networkCalls, [], '用例不得触发任何真实网络调用')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
assert.deepEqual(notifications, [], '小窗冒烟全程零桌面通知（bridge.notify 不被小窗调用）')
console.log('UI QUOTA WIDGET SMOKE PASSED')

#!/usr/bin/env node
/**
 * scripts/smoke-app-update-notice.mjs — 全局更新通知与设置角标回归冒烟（jsdom + 真实 App / AppUpdateNotice）
 *
 * 覆盖：
 *   1. 纯语义判定（resolveAvailableUpdate / isUpdateSuppressed / compareUpdateSemver）：
 *      三通道与 -hot.<n> 版本比较、各通道独立基线（activeRendererVersion/currentVersion/shellVersion）、
 *      failed/error/downloading/verifying/applying/postUpdate:checking 门控、staged 暂存态、去重与新版重提醒；
 *   2. App 集成行为：getState/onState 发现更新展示通知与设置角标、稍后/Esc 关闭保持角标、
 *      同版本不刷屏、新版再次提醒、查看更新跳转 ui.openSettings('updates')、状态失效/完成清理、
 *      只读消费（零自动 check/apply/applyAll/rollback）；
 *   3. postUpdate 提示去重（has-more 不与「前往设置 → 更新」Toast 重复；complete 清理通知与角标）；
 *   4. 快照与订阅竞态（onState 抢先于滞后 getState 不被旧快照覆盖）与卸载清理（unmount 后不落状态/Toast）；
 *   5. 旧版/残缺 bridge.updates 兼容（无 updates / 缺 onState / getState 拒绝 / 非函数返回）；
 *   6. workbench.css 守卫：保留 .rail-badge 的 Windows 1px 底部光学补偿（padding: 0 4px 1px）。
 *
 * 运行：node scripts/smoke-app-update-notice.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 120, height: 28 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

const networkCalls = []
const refuseNetwork = (...args) => { networkCalls.push(args); throw new Error('app-update-notice smoke must stay offline') }
globalThis.fetch = refuseNetwork
window.fetch = refuseNetwork

const outfile = path.join(root, 'out/smoke-app-update-notice.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-draft-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { App } from './src/renderer/src/App'",
      "export { AppUpdateNotice, compareUpdateSemver, formatUpdateVersion, isUpdateSuppressed, mergeDismissedUpdate, resolveAvailableUpdate } from './src/renderer/src/components/AppUpdateNotice'"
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
  ui,
  App,
  AppUpdateNotice,
  compareUpdateSemver,
  formatUpdateVersion,
  isUpdateSuppressed,
  mergeDismissedUpdate,
  resolveAvailableUpdate
} = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot

const toasts = []
for (const kind of ['info', 'success', 'warn', 'error']) {
  const original = ui.toast[kind].bind(ui.toast)
  ui.toast[kind] = (text) => { toasts.push({ kind, text }); return original(text) }
}

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const mountApp = async () => {
  ui.reset()
  toasts.length = 0
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(App))
  })
}
const unmountApp = async () => {
  if (!reactRoot) return
  await act(async () => {
    reactRoot.render(null)
    reactRoot.unmount()
  })
  reactRoot = null
}
const settle = async (rounds = 4) => {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
const click = async (node, label) => {
  assert.ok(Boolean(node), `click target exists: ${label}`)
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
}
const noticeEl = () => host.querySelector('.app-update-notice')
const settingsBtn = () => host.querySelector('aside.rail-sidebar button[aria-label="设置"]')
const settingsBadge = () => settingsBtn()?.querySelector('.rail-badge.rail-badge-update') ?? null
const noticeButton = (text) => [...(noticeEl()?.querySelectorAll('button') ?? [])].find((btn) => btn.textContent.includes(text))

try {
  /* ---------------------------------------- 1. 纯语义判定与版本比较 */
  console.log('[1] 纯语义判定：三通道基线、-hot 排序、失败/进行中门控与去重')
  assert.equal(compareUpdateSemver('0.52.0-hot.1', '0.52.0'), 1, '-hot.1 高于无后缀基座版本')
  assert.equal(compareUpdateSemver('0.52.0', '0.52.0-hot.1'), -1, '无后缀基座低于 -hot.1')
  assert.equal(compareUpdateSemver('0.52.0-hot.2', '0.52.0-hot.1'), 1, '-hot.2 高于 -hot.1')
  assert.equal(formatUpdateVersion('0.53.0'), 'v0.53.0')
  assert.equal(formatUpdateVersion('v0.53.0'), 'v0.53.0')

  assert.equal(resolveAvailableUpdate(null), null, '空快照返回 null')
  assert.equal(resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: {} }), null, 'available 为空返回 null')
  assert.equal(
    resolveAvailableUpdate({ phase: 'failed', channel: 'renderer', currentVersion: '0.52.0', available: { renderer: '0.53.0' }, error: 'network failed' }),
    null,
    'failed 快照即使带 available 也不可用'
  )
  assert.equal(
    resolveAvailableUpdate({ phase: 'idle', channel: 'renderer', currentVersion: '0.52.0', available: { renderer: '0.53.0' }, error: '渲染层已回退内置' }),
    null,
    '带 error 的快照按错误处理'
  )
  for (const phase of ['downloading', 'verifying', 'applying']) {
    assert.equal(
      resolveAvailableUpdate({ phase, channel: 'renderer', currentVersion: '0.52.0', available: { renderer: '0.53.0' } }),
      null,
      `${phase} 进行中不弹可用通知`
    )
  }
  assert.equal(
    resolveAvailableUpdate({
      phase: 'idle',
      channel: null,
      currentVersion: '0.52.0',
      justAppliedVersion: '0.52.0',
      postUpdateStatus: 'checking',
      available: { renderer: '0.53.0' }
    }),
    null,
    'postUpdateStatus=checking 复核期不提前弹窗'
  )
  assert.equal(
    resolveAvailableUpdate({
      phase: 'idle',
      channel: null,
      currentVersion: '0.52.0',
      activeRendererVersion: '0.53.0',
      available: { renderer: '0.53.0' }
    }),
    null,
    'L2 渲染层已生效同版本时过滤伪可用'
  )
  assert.equal(
    resolveAvailableUpdate({
      phase: 'idle',
      channel: null,
      currentVersion: '0.52.0-hot.2',
      available: { payload: '0.52.0' }
    }),
    null,
    '不高于当前热更版的基座载荷不算更新'
  )

  const multi = resolveAvailableUpdate({
    phase: 'idle',
    channel: null,
    currentVersion: '0.52.0',
    shellVersion: '0.52.0',
    available: { shell: '0.53.0', payload: '0.53.0', renderer: '0.53.0-hot.2' }
  })
  assert.ok(multi, '多通道可更新解析成功')
  assert.equal(multi.targetVersion, '0.53.0-hot.2', '多通道取最高最终版本为目标版本')
  assert.deepEqual(multi.channelList, ['renderer', 'payload', 'shell'])

  const staged = resolveAvailableUpdate({
    phase: 'staged',
    channel: 'payload',
    currentVersion: '0.52.0',
    stagedVersion: '0.53.0',
    available: {},
    busyReasons: ['运行中任务「排查热更」']
  })
  assert.ok(staged && staged.staged === true && staged.targetVersion === '0.53.0', 'staged 载荷态识别目标版本与阻塞原因')

  const dismissed = mergeDismissedUpdate(null, multi)
  assert.equal(isUpdateSuppressed(multi, dismissed), true, '同版本同通道被忽略抑制')
  const subset = resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { payload: '0.53.0' } })
  assert.equal(isUpdateSuppressed(subset, dismissed), true, '部分通道应用后剩余旧/同版本子集不重复打扰')
  const newer = resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.0-hot.3' } })
  assert.equal(isUpdateSuppressed(newer, dismissed), false, '出现更高版本时解除抑制再次提醒')

  const onlyRenderer = resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.0' } })
  const dismissedRenderer = mergeDismissedUpdate(null, onlyRenderer)
  const withPayloadSameVer = resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { payload: '0.53.0', renderer: '0.53.0' } })
  assert.equal(isUpdateSuppressed(withPayloadSameVer, dismissedRenderer), false, '出现此前未忽略的新通道时重新提醒')
  console.log('PASS 纯语义判定')

  /* ---------------------------------------- 2. App 集成：通知、去重、跳转与清理 */
  console.log('[2] App 集成：发现更新、稍后/Esc 关闭、同版不刷屏、新版重提、查看更新与状态清理')
  const updateCalls = { getState: 0, check: 0, apply: 0, applyAll: 0, rollback: 0 }
  let stateListeners = new Set()
  let currentSnapshot = { phase: 'idle', channel: null, currentVersion: '0.52.0', shellVersion: '0.52.0', available: {} }
  const emitSnapshot = async (next) => {
    currentSnapshot = next
    await act(async () => {
      for (const listener of [...stateListeners]) listener(next)
    })
  }
  api.updates = {
    getState: async () => { updateCalls.getState++; return currentSnapshot },
    check: async () => { updateCalls.check++; return currentSnapshot },
    apply: async () => { updateCalls.apply++; return { ok: true } },
    applyAll: async () => { updateCalls.applyAll++; return { ok: true } },
    rollback: async () => { updateCalls.rollback++; return { ok: true } },
    onState: (cb) => {
      stateListeners.add(cb)
      return () => stateListeners.delete(cb)
    }
  }

  // 初始启动时有可用更新（主进程延迟检查已完成并缓存）
  currentSnapshot = {
    phase: 'idle',
    channel: null,
    currentVersion: '0.52.0',
    shellVersion: '0.52.0',
    available: { renderer: '0.53.0' }
  }
  await mountApp()
  await settle()

  assert.ok(noticeEl(), '初始快照有可用更新时渲染全局通知')
  assert.ok(noticeEl().textContent.includes('AgentDeck 有新版本'), '展示更新标题')
  assert.ok(noticeEl().textContent.includes('v0.53.0'), '展示目标版本 v0.53.0')
  assert.ok(noticeButton('稍后'), '提供稍后关闭按钮')
  assert.ok(noticeButton('查看更新'), '提供查看更新按钮')
  assert.ok(settingsBadge(), '设置入口显示醒目标识角标')
  assert.ok(settingsBtn().getAttribute('title').includes('v0.53.0'), '设置入口 tooltip 带目标版本')
  assert.equal(updateCalls.check + updateCalls.apply + updateCalls.applyAll + updateCalls.rollback, 0, '严禁自动检查/下载/应用/回退')

  // 点「稍后」：关通知，保留设置角标；点设置入口/角标直达 updates 分区
  await click(noticeButton('稍后'), '稍后')
  assert.equal(noticeEl(), null, '点击稍后关闭悬浮通知')
  assert.ok(settingsBadge(), '关闭通知后设置入口醒目标识保留')

  // 验证角标跳转：有可用更新时，点击设置入口或其更新角标直达 settings/updates
  await click(settingsBadge(), '设置更新角标')
  assert.equal(ui.getState().view, 'settings', '点击更新角标跳转到设置页')
  assert.equal(ui.getState().settingsSection, 'updates', '点击更新角标直达 updates 分区')
  await act(async () => ui.navigate('board'))
  await click(settingsBtn(), '有更新时点击设置入口')
  assert.equal(ui.getState().view, 'settings', '点击带标识的设置入口跳转到设置页')
  assert.equal(ui.getState().settingsSection, 'updates', '点击带标识的设置入口直达 updates 分区')
  await act(async () => ui.navigate('board'))

  // 6h 定期检查期间先 checking 再 idle（同一版本通道）：不闪烁、不刷屏
  await emitSnapshot({ phase: 'checking', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.0' } })
  assert.equal(noticeEl(), null, 'checking 相同版本不重新弹窗')
  assert.ok(settingsBadge(), 'checking 相同版本期间设置角标不闪烁消失')
  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.0' } })
  assert.equal(noticeEl(), null, '同版本同通道再次上报时不刷屏')

  // 出现更高版本：再次弹出通知
  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.1' } })
  assert.ok(noticeEl(), '发现更新版本 v0.53.1 时再次提醒')
  assert.ok(noticeEl().textContent.includes('v0.53.1'), '通知更新为新目标版本 v0.53.1')
  assert.ok(settingsBtn().getAttribute('title').includes('v0.53.1'), '设置入口 tooltip 同步更新为 v0.53.1')

  // 键盘 Escape 关闭通知
  await act(async () => {
    noticeEl().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.equal(noticeEl(), null, '键盘 Escape 可关闭通知')
  assert.ok(settingsBadge(), 'Escape 关闭后设置角标保留')

  // 再发更高级版本 v0.54.0 → 再次弹窗，点击「查看更新」跳 ui.openSettings('updates')
  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { payload: '0.54.0' } })
  assert.ok(noticeEl() && noticeEl().textContent.includes('v0.54.0'))
  await click(noticeButton('查看更新'), '查看更新')
  assert.equal(ui.getState().view, 'settings', '查看更新导航到设置页')
  assert.equal(ui.getState().settingsSection, 'updates', '查看更新定向打开 updates 分区')
  assert.equal(noticeEl(), null, '点击查看更新后收起悬浮通知')
  assert.ok(settingsBadge(), '未完成应用前设置入口标识仍在')

  // 回到看板：已点过查看更新的同版本不再弹出，直到版本失效或应用完成
  await act(async () => ui.navigate('board'))
  assert.equal(noticeEl(), null, '离开 updates 分区后同版本不重复弹窗')

  // 失败状态清理标识；恢复可用；staged 暂存态展示；应用完成清理标识
  await emitSnapshot({ phase: 'failed', channel: 'payload', currentVersion: '0.52.0', error: '下载校验失败', available: { payload: '0.54.0' } })
  assert.equal(settingsBadge(), null, '状态失败时及时清理设置标识')

  await emitSnapshot({
    phase: 'staged',
    channel: 'shell',
    currentVersion: '0.52.0',
    shellVersion: '0.52.0',
    stagedVersion: '0.54.1',
    available: { shell: '0.54.1' },
    busyReasons: ['运行中任务「构建打包」']
  })
  assert.ok(noticeEl()?.textContent.includes('AgentDeck 新版本已就绪'), 'staged 态展示已就绪标题')
  assert.ok(noticeEl()?.textContent.includes('v0.54.1'), 'staged 态展示目标版本 v0.54.1')
  assert.ok(noticeEl()?.textContent.includes('运行中任务「构建打包」'), 'staged 态透出阻塞原因')
  assert.ok(settingsBadge(), 'staged 态保留设置入口标识')

  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.54.1', shellVersion: '0.54.1', available: {} })
  assert.equal(noticeEl(), null, '应用完成后清理通知')
  assert.equal(settingsBadge(), null, '应用完成后清理设置角标')

  // 无可用更新时点击设置入口保持原有默认分区行为（不强制跳转 updates）
  await act(async () => ui.openSettings('general'))
  await act(async () => ui.navigate('board'))
  await click(settingsBtn(), '无更新时点击设置入口')
  assert.equal(ui.getState().view, 'settings', '无更新时点击设置入口打开设置页')
  assert.equal(ui.getState().settingsSection, 'general', '无更新时保持原有默认设置分区')
  await unmountApp()
  console.log('PASS App 集成主链路')

  /* ---------------------------------------- 3. postUpdate 提示去重与定时器/徽章守卫 */
  console.log('[3] postUpdate 提示去重、既有徽章不受影响与无新增定时器')
  const origWinInterval = window.setInterval
  const origGlobalInterval = globalThis.setInterval
  const origWinTimeout = window.setTimeout
  const origGlobalTimeout = globalThis.setTimeout
  let noticeTimerCalls = 0
  let appIntervalWithUpdates = 0
  let appIntervalWithoutUpdates = 0

  // 独立挂载 AppUpdateNotice 不应注册任何定时器
  const countNoticeTimer = (orig) => (...args) => { noticeTimerCalls++; return orig(...args) }
  window.setInterval = countNoticeTimer(origWinInterval)
  globalThis.setInterval = countNoticeTimer(origGlobalInterval)
  window.setTimeout = countNoticeTimer(origWinTimeout)
  globalThis.setTimeout = countNoticeTimer(origGlobalTimeout)
  try {
    const sampleUpdate = resolveAvailableUpdate({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.53.0' } })
    await act(async () => {
      reactRoot = createRoot(host)
      reactRoot.render(createElement(AppUpdateNotice, { update: sampleUpdate, onLater: () => {}, onViewUpdates: () => {} }))
    })
    await unmountApp()
    assert.equal(noticeTimerCalls, 0, 'AppUpdateNotice 组件自身不注册任何定时器')
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
    window.setTimeout = origWinTimeout
    globalThis.setTimeout = origGlobalTimeout
  }

  // 对比有/无 bridge.updates 时 App 挂载期 setInterval 次数一致，确保更新订阅不新增轮询
  const savedUpdatesForTimerCheck = api.updates
  delete api.updates
  window.setInterval = (...args) => { appIntervalWithoutUpdates++; return origWinInterval(...args) }
  globalThis.setInterval = (...args) => { appIntervalWithoutUpdates++; return origGlobalInterval(...args) }
  try {
    await mountApp()
    await unmountApp()
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
  }

  api.updates = savedUpdatesForTimerCheck
  currentSnapshot = { phase: 'idle', channel: null, currentVersion: '0.52.1', available: {} }
  window.setInterval = (...args) => { appIntervalWithUpdates++; return origWinInterval(...args) }
  globalThis.setInterval = (...args) => { appIntervalWithUpdates++; return origGlobalInterval(...args) }
  try {
    await mountApp()
    await settle()
    assert.equal(appIntervalWithUpdates, appIntervalWithoutUpdates, '接入 bridge.updates 不增加任何轮询定时器')
  } finally {
    window.setInterval = origWinInterval
    globalThis.setInterval = origGlobalInterval
  }

  await emitSnapshot({
    phase: 'idle',
    channel: null,
    currentVersion: '0.52.1',
    justAppliedVersion: '0.52.1',
    postUpdateStatus: 'has-more',
    available: { renderer: '0.53.0' }
  })
  assert.ok(noticeEl()?.textContent.includes('v0.53.0'), 'has-more 时由全局更新通知展示新目标版本 v0.53.0')
  assert.ok(settingsBadge(), 'has-more 时设置角标点亮')
  assert.equal(
    host.querySelector('aside.rail-sidebar button[aria-label="看板"] .rail-badge'),
    null,
    '既有看板徽章逻辑不被设置更新标识干扰'
  )
  assert.equal(
    toasts.some((item) => item.text.includes('检测到还有新版本可更新，请前往')),
    false,
    '有 AppUpdateNotice 承接时，不再发重复的「检测到还有新版本可更新，请前往设置→更新」Toast'
  )
  assert.equal(
    toasts.filter((item) => item.text.includes('已更新到 v0.52.1')).length,
    1,
    '仅保留一条简洁的已更新到 v0.52.1 确认提示'
  )

  // 重复广播同快照：postUpdate Toast 与通知均不重复
  const toastCountBefore = toasts.length
  await emitSnapshot({
    phase: 'idle',
    channel: null,
    currentVersion: '0.52.1',
    justAppliedVersion: '0.52.1',
    postUpdateStatus: 'has-more',
    available: { renderer: '0.53.0' }
  })
  assert.equal(toasts.length, toastCountBefore, '同 postUpdate 快照重复广播不刷屏 Toast')

  // 全部完成：清理通知与角标，展示完成 Toast
  await emitSnapshot({
    phase: 'idle',
    channel: null,
    currentVersion: '0.53.0',
    activeRendererVersion: '0.53.0',
    justAppliedVersion: '0.53.0',
    postUpdateStatus: 'complete',
    available: {}
  })
  assert.equal(noticeEl(), null, 'postUpdate=complete 时通知已清理')
  assert.equal(settingsBadge(), null, 'postUpdate=complete 时设置角标已清理')
  assert.equal(
    toasts.some((item) => item.kind === 'success' && item.text.includes('已更新到 v0.53.0，所有更新已全部完成')),
    true,
    'postUpdate=complete 保留完成 Toast'
  )
  await unmountApp()
  console.log('PASS postUpdate 提示去重')

  /* ---------------------------------------- 4. 快照/订阅竞态与卸载清理 */
  console.log('[4] 竞态与卸载：onState 先于滞后 getState、反向清空竞态、卸载后零更新')
  let resolveSlowGetState
  api.updates.getState = () => new Promise((resolve) => { resolveSlowGetState = resolve })
  await mountApp()
  // 滞后 getState 未返回前，onState 推送了最新可用更新 v0.55.0
  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.55.0' } })
  assert.ok(noticeEl()?.textContent.includes('v0.55.0'), 'onState 先到达后立即展示 v0.55.0')
  // 滞后 getState 返回旧空快照：绝不可覆盖新状态
  await act(async () => {
    resolveSlowGetState({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: {} })
  })
  await settle()
  assert.ok(noticeEl()?.textContent.includes('v0.55.0'), '滞后 getState 旧快照不得覆盖更新的 onState 状态')
  assert.ok(settingsBadge(), '设置角标不被滞后 getState 误清')
  await unmountApp()

  // 反向竞态：getState 返回旧可用更新时，onState 已经通知清空
  api.updates.getState = () => new Promise((resolve) => { resolveSlowGetState = resolve })
  await mountApp()
  await emitSnapshot({ phase: 'idle', channel: null, currentVersion: '0.55.0', available: {} })
  await act(async () => {
    resolveSlowGetState({ phase: 'idle', channel: null, currentVersion: '0.52.0', available: { renderer: '0.55.0' } })
  })
  await settle()
  assert.equal(noticeEl(), null, '滞后 getState 的旧可用状态不得复活已清空的通知')
  assert.equal(settingsBadge(), null, '滞后 getState 不得误亮设置角标')

  // 卸载清理：unmount 解除订阅，未决 getState 与迟到推送都不触发状态更新或 Toast
  const listenersSnapshotBeforeUnmount = stateListeners.size
  assert.equal(listenersSnapshotBeforeUnmount, 1, '已注册恰好 1 个 updates.onState 监听')
  api.updates.getState = () => new Promise((resolve) => { resolveSlowGetState = resolve })
  await unmountApp()
  assert.equal(stateListeners.size, 0, '卸载时准确注销 updates.onState 监听')

  await mountApp()
  const toastBeforeUnmount = toasts.length
  await unmountApp()
  assert.equal(stateListeners.size, 0, '再次卸载注销监听')
  await act(async () => {
    resolveSlowGetState({
      phase: 'idle',
      channel: null,
      currentVersion: '0.56.0',
      justAppliedVersion: '0.56.0',
      postUpdateStatus: 'complete',
      available: { renderer: '0.56.1' }
    })
  })
  await settle()
  assert.equal(toasts.length, toastBeforeUnmount, '卸载后迟到的 getState 不触发 Toast')
  console.log('PASS 竞态与卸载清理')

  /* ---------------------------------------- 5. 旧版 / 残缺 bridge 兼容 */
  console.log('[5] 兼容旧 bridge：缺 updates / 缺 onState / getState 拒绝 / 非函数返回')
  const savedUpdates = api.updates
  delete api.updates
  await mountApp()
  await settle()
  assert.equal(noticeEl(), null, 'bridge.updates 缺失时正常渲染且无通知')
  await unmountApp()

  api.updates = {}
  await mountApp()
  await settle()
  assert.equal(noticeEl(), null, 'bridge.updates 为空对象时不报错')
  await unmountApp()

  api.updates = {
    getState: () => Promise.reject(new Error('legacy preload missing updates:get-state')),
    onState: () => undefined
  }
  await mountApp()
  await settle()
  assert.equal(noticeEl(), null, 'getState 拒绝且 onState 返回 undefined 时稳定降级')
  await unmountApp()
  api.updates = savedUpdates
  console.log('PASS 兼容旧 bridge')

  /* ---------------------------------------- 6. CSS 守护：保留 rail-badge 底部 1px 补偿 */
  console.log('[6] CSS 守护：workbench.css 保留 .rail-badge 原有 1px 光学补偿与纯令牌约束')
  const css = fs.readFileSync(path.join(root, 'src/renderer/src/polish/workbench.css'), 'utf8')
  const railBadgeBlock = css.match(/\.rail-badge\s*\{[\s\S]*?\}/)?.[0] ?? ''
  assert.ok(railBadgeBlock.includes('padding: 0 4px 1px;'), '保留 .rail-badge 底部 1px 补偿')
  assert.ok(railBadgeBlock.includes('font-variant-numeric: normal;'), '保留 .rail-badge font-variant-numeric: normal')
  assert.ok(css.includes('.rail-badge.rail-badge-update'), '包含设置入口更新角标样式变体')
  assert.ok(css.includes('.app-update-notice'), '包含全局更新通知样式')
  assert.equal(updateCalls.check + updateCalls.apply + updateCalls.applyAll + updateCalls.rollback, 0, '全程零自动下载/检查/安装/回退调用')
  console.log('PASS CSS 守护')
} finally {
  await unmountApp()
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(networkCalls, [], '冒烟全程离线，不得触发真实 fetch')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('\n✅ APP UPDATE NOTICE SMOKE PASSED')

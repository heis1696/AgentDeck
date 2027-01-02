#!/usr/bin/env node
/**
 * scripts/smoke-ui-private-tabs.mjs — 浏览器 UI 冒烟（jsdom + 真实 App / EmbeddedBrowserApp + 假 privateTabs）
 *
 * 覆盖：导航只有一个入口、整页即浏览器；四种状态与文案；revision 乱序；StrictMode 只建一个标签；
 * 编辑中不被快照覆盖；代理入参与锁定；浮层先截图后隐藏、迟到截图丢弃、常驻抽屉不算浮层；通知出现时网页让位；
 * 拖出标签弹成独立窗口、收回；Agent 标签角标与共享/接口开关；切走不清除；清除成功与失败；bounds 去重与隐藏条件；独立浏览器二级页与三个入口各自落在对应面板；不落盘。
 *
 * 运行：node scripts/smoke-ui-private-tabs.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
window.innerWidth = 1400
const observers = new Set()
globalThis.ResizeObserver = window.ResizeObserver = class {
  constructor(callback) { this.callback = callback }
  observe() { observers.add(this) }
  unobserve() {}
  disconnect() { observers.delete(this) }
}
let viewTop = 120
/** 右下角通知与右上角确认条的假高度 */
let toastHeight = 0
let stackHeight = 0
const box = (left, top, width, height) => ({ x: left, y: top, left, top, right: left + width, bottom: top + height, width, height, toJSON() {} })
window.HTMLElement.prototype.getBoundingClientRect = function () {
  const has = (name) => this.classList.contains(name)
  if (has('toast-host')) return box(960, 784 - toastHeight, 420, toastHeight)
  if (has('floating-confirm-stack')) return box(940, 52, 440, stackHeight)
  if (has('ptb')) return box(80, 36, 1320, 764)
  if (has('ptb-strip')) return box(88, 40, 1200, 32)
  if (has('ptb-bar')) return box(80, viewTop - 44, 1320, 44)
  if (has('ptb-view')) {
    const top = viewTop + (parseFloat(this.style.marginTop) || 0)
    return box(80, top, 1320, 800 - (parseFloat(this.style.marginBottom) || 0) - top)
  }
  return box(0, 0, 100, 24)
}

const outfile = path.join(root, 'out/smoke-ui-private-tabs.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { StrictMode, act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { interactionLayers } from './src/renderer/src/ui/interaction-layer'",
      "export { App } from './src/renderer/src/App'",
      "export { EmbeddedBrowserApp } from './src/renderer/src/components/browser/embedded/EmbeddedBrowserApp'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})
const { StrictMode, act, createElement, createRoot, ui, interactionLayers, App, EmbeddedBrowserApp } = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const host = document.getElementById('app')
const unhandled = []
process.on('unhandledRejection', (error) => unhandled.push(String(error)))

/* ------------------------------------------------------------ 工具 */
const settle = (ms = 40) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)) })
let reactRoot
const mount = async (Component = App) => {
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(StrictMode, null, createElement(Component))) })
  await settle()
}
const unmount = async () => { await act(async () => reactRoot.unmount()); await act(async () => ui.toast.clear()) }
const $ = (selector) => host.querySelector(selector)
const byLabel = (label) => $(`.ptb [aria-label="${label}"]`)
const rail = () => $('.rail-sidebar button[aria-label="浏览器"]')
const buttonOf = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim() === text)
const click = async (node, label, init = {}) => {
  assert(node, `点击目标存在：${label}`)
  await act(async () => { node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init })) })
  await settle()
}
const type = (input, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const key = async (node, name, init = {}) => {
  await act(async () => { node.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })) })
  await settle()
}
const toasts = () => $('.toast-host')?.textContent ?? ''
const gone = (selector, message) => assert($(selector) === null, message)
const IPC = "Error invoking remote method 'private-tabs:x': Error: "

/* ------------------------------------------------------------ 假主进程 */
const page = (id, patch = {}) => ({ id, url: `https://${id}.test/`, title: `标题 ${id}`, loading: false, canGoBack: false, canGoForward: false, ...patch })
const blank = (id) => page(id, { url: '', title: '' })
function makeFake(initial = {}) {
  let snapshot = { supported: true, revision: 1, host: 'panel', tabs: [], clearing: false, ...initial }
  // 其他窗口里的标签数与网页数
  let elsewhere = 0
  const view = () => ({ ...snapshot, total: snapshot.tabs.length + elsewhere, pages: snapshot.tabs.filter((tab) => tab.url).length + elsewhere })
  const updated = new Set()
  const focus = new Set()
  const calls = { newTab: 0, navigate: [], select: [], command: [], closeTab: [], closeAll: 0, bounds: [], capture: 0, detach: [], attach: 0, share: [] }
  const fake = {
    calls,
    log: [],
    listeners: () => updated.size,
    get snapshot() { return view() },
    elsewhere(count) { elsewhere = count; fake.set({}) },
    emit(next) { for (const cb of [...updated]) cb(next) },
    set(patch) { snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 }; fake.emit(view()) },
    focusAddress() { for (const cb of [...focus]) cb() },
    getState: async () => view(),
    newTab: async () => {
      const id = `n${++calls.newTab}`
      fake.set({ tabs: [...snapshot.tabs, blank(id)], activeId: id })
      fake.focusAddress()
      return id
    },
    navigate: async (input) => {
      calls.navigate.push(input)
      fake.set({ proxyMode: snapshot.proxyMode ?? input.proxy?.mode ?? 'system', tabs: snapshot.tabs.map((tab) => tab.id === input.tabId ? { ...tab, url: `https://${input.address}/` } : tab) })
    },
    select: async (id) => { calls.select.push(id); fake.set({ activeId: id }) },
    command: async (id, name) => { calls.command.push([id, name]) },
    closeTab: async (id) => {
      calls.closeTab.push(id)
      const tabs = snapshot.tabs.filter((tab) => tab.id !== id)
      if (tabs.length) fake.set({ tabs, activeId: tabs[0].id })
      else await fake.clear()
    },
    clear: async (error) => {
      elsewhere = 0
      fake.set({ tabs: [], activeId: undefined, clearing: true })
      await new Promise((resolve) => setTimeout(resolve, 60))
      fake.set({ clearing: false, proxyMode: undefined, error })
    },
    closeAll: async () => { calls.closeAll++; await fake.clear() },
    setBounds: async (bounds) => { calls.bounds.push(bounds); fake.log.push(bounds ? 'show' : 'hide') },
    capture: async () => { calls.capture++; fake.log.push('capture'); return 'data:image/png;base64,AAAA' },
    detachTab: async (id, atCursor) => {
      calls.detach.push([id, atCursor])
      const tabs = snapshot.tabs.filter((tab) => tab.id !== id)
      elsewhere++
      fake.set({ tabs, activeId: tabs[0]?.id })
    },
    attachAll: async () => { calls.attach++ },
    setTabAgentShared: async (id, shared) => {
      calls.share.push([id, shared])
      fake.set({ tabs: snapshot.tabs.map((tab) => tab.id === id ? { ...tab, agentShared: shared } : tab) })
    },
    onUpdated: (cb) => { updated.add(cb); return () => updated.delete(cb) },
    onFocusAddress: (cb) => { focus.add(cb); return () => focus.delete(cb) }
  }
  return fake
}
const use = (initial) => (api.privateTabs = makeFake(initial))
const push = async (fake, patch) => { await act(async () => fake.set(patch)); await settle() }
const lastBounds = (fake) => fake.calls.bounds.at(-1)
const layer = (name = 'menu', kind = 'popover') => interactionLayers.push({ kind, name })
const storedKeys = () => Object.keys(localStorage).filter((name) => name.includes('private'))

try {
  console.log('[1] 桥缺失时给出说明')
  delete api.privateTabs
  await mount()
  await click(rail(), '导航入口')
  assert(host.textContent.includes('重启 AgentDeck 后可用'))
  await act(async () => ui.navigate('issues'))
  await unmount()

  console.log('[2] 只有一个入口；点进去整页就是浏览器')
  let fake = use()
  // 二级页假 API：够 ExternalBrowserView 渲染「无痕窗口 | 指纹环境」两块面板即可
  api.privateBrowser = {
    listeners: new Set(),
    snapshot: { supported: true, engines: [], managed: { supported: false, state: 'absent', version: '', downloadBytes: 0 }, sessions: [], fingerprint: { supported: true, state: 'absent', version: '', downloadBytes: 0 }, environments: [], recovery: undefined },
    async getState() { return this.snapshot },
    onUpdated(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb) }
  }
  await mount()
  assert.equal(fake.listeners(), 1, 'StrictMode 下只留一个订阅')
  assert.equal(fake.calls.newTab, 0, '没进浏览器页不建标签')
  assert.equal([...host.querySelectorAll('.rail-sidebar button')].filter((node) => /浏览|无痕/.test(node.getAttribute('aria-label') ?? '')).length, 1, '导航里只有一个入口')
  await click(rail(), '导航入口')
  assert.equal(fake.calls.newTab, 1, '只建一个空白标签')
  assert.equal(rail().getAttribute('aria-current'), 'page')
  assert($('.main > .ptb.is-page'), '浏览器占满主区')
  gone('[data-pvb-page]', '首屏不是内核启动器')
  assert(document.activeElement === byLabel('网址'), '聚焦地址栏')
  for (const text of ['网页数据只放在内存里，关掉所有窗口里的网页后清除。切换到别的页面不会清除，下载保存的文件会留在电脑上。', '打开第一个网页后不能再改，关掉所有网页后可以重选。', '打开指纹环境', '新标签']) assert($('.ptb').textContent.includes(text), text)
  assert(!/绝对|匿名|侧栏/.test($('.ptb').textContent))
  assert.equal(lastBounds(fake), null, '空白标签不显示网页')
  // 入口一：新标签页的「打开指纹环境」→ 指纹环境面板
  await click(buttonOf('打开指纹环境'), '进入二级页（指纹环境入口）')
  assert($('[data-pvb-page]') && !$('.ptb'))
  assert($('[data-pvb-panel="fingerprint"]') && $('[data-pvb-environments]'), '「打开指纹环境」落在指纹环境面板')
  gone('[data-pvb-engines]', '指纹面板没有内核区')
  await click($('[data-pvb-back]'), '返回浏览器')
  assert($('.ptb') && !$('[data-pvb-page]'))
  // 入口二：工具栏「独立浏览器」按钮 → 无痕窗口面板
  await click($('.ptb [aria-label="独立浏览器"]'), '工具栏进入二级页')
  assert($('[data-pvb-panel="incognito"]') && $('[data-pvb-engines]'), '工具栏入口落在无痕窗口面板')
  gone('[data-pvb-environments]', '无痕面板没有指纹环境区')
  await click($('[data-pvb-back]'), '返回浏览器')
  assert.equal(fake.calls.newTab, 1, '往返不重复建标签')

  console.log('[3] 代理入参、就地报错与锁定')
  const radios = () => [...host.querySelectorAll('input[name="ptb-proxy"]')]
  await click(radios()[2], '指定代理')
  await type(byLabel('网址'), 'a.test')
  await key(byLabel('网址'), 'Enter')
  assert.equal(fake.calls.navigate.length, 0, '没填代理地址不提交')
  assert($('[data-ptb-proxy-error]'), '就地提示')
  await type(byLabel('代理地址'), ' socks5://127.0.0.1:7890 ')
  const realNavigate = fake.navigate
  fake.navigate = async () => { throw new Error(`${IPC}代理地址格式不对`) }
  await key(byLabel('网址'), 'Enter')
  assert.equal($('[data-ptb-proxy-error]').textContent, '代理地址格式不对', '代理错误在输入框下方并剥掉前缀')
  fake.navigate = async () => { throw new Error(`${IPC}请输入完整网址`) }
  await key(byLabel('网址'), 'Enter')
  assert.equal($('[data-ptb-note]').textContent, '请输入完整网址', '网址错误在工具栏下方')
  assert.equal(byLabel('网址').value, 'a.test', '失败后保留输入')
  fake.navigate = realNavigate
  await key(byLabel('网址'), 'Enter', { isComposing: true })
  assert.equal(fake.calls.navigate.length, 0, '输入法组合中的回车不提交')
  await key(byLabel('网址'), 'Enter')
  assert.deepEqual(fake.calls.navigate[0], { tabId: 'n1', address: 'a.test', proxy: { mode: 'custom', server: 'socks5://127.0.0.1:7890' } })
  assert.equal(byLabel('网址').value, 'https://a.test/')
  await click(byLabel('新标签'), '新标签')
  assert.equal(radios().length, 0, '建立会话后不能再选')
  assert.equal($('[data-ptb-proxy-locked]').textContent, '指定代理')
  await type(byLabel('网址'), 'b.test')
  await key(byLabel('网址'), 'Enter')
  assert.equal('proxy' in fake.calls.navigate[1], false, '锁定后不再传代理')

  console.log('[4] revision 乱序、编辑中不被覆盖、Esc、切换标签')
  const stale = fake.snapshot
  await push(fake, { tabs: [page('p1', { canGoBack: true, loading: true }), page('p2', { title: '' })], activeId: 'p1' })
  await act(async () => fake.emit(stale))
  assert(host.textContent.includes('标题 p1'), '旧快照被丢弃')
  assert(host.textContent.includes('p2.test'), '没有标题时显示域名')
  assert.equal(byLabel('后退').disabled, false)
  assert.equal(byLabel('前进').disabled, true)
  assert(byLabel('停止') && $('.ptb-load'), '加载中显示停止与进度条')
  await type(byLabel('网址'), 'typing')
  await push(fake, { tabs: [page('p1', { url: 'https://moved.test/' }), page('p2')] })
  assert.equal(byLabel('网址').value, 'typing', '编辑中不被快照覆盖')
  assert(byLabel('刷新') && !$('.ptb-load'), '加载完恢复刷新')
  await key(byLabel('网址'), 'Escape')
  assert.equal(byLabel('网址').value, 'https://moved.test/', 'Esc 还原')
  await type(byLabel('网址'), 'half')
  const tabNodes = () => [...host.querySelectorAll('.ptb [role="tab"]')]
  await key(tabNodes()[0], 'ArrowRight')
  assert.deepEqual(fake.calls.select, ['p2'], '方向键切换标签')
  assert(document.activeElement === tabNodes()[1], '焦点跟到新标签')
  assert.equal(byLabel('网址').value, 'https://p2.test/', '切换后放弃未提交的输入')
  await act(async () => fake.focusAddress())
  await settle()
  assert(document.activeElement === byLabel('网址'), 'onFocusAddress 聚焦')
  assert.equal(byLabel('网址').selectionEnd, 'https://p2.test/'.length, '全选')
  await act(async () => { $('[data-ptb-tab="p1"]').dispatchEvent(new window.MouseEvent('auxclick', { bubbles: true, button: 1 })) })
  await settle()
  assert.deepEqual(fake.calls.closeTab, ['p1'], '中键关闭')

  console.log('[5] 显示区域：去重、尺寸变化与隐藏条件')
  assert.deepEqual(lastBounds(fake), { x: 80, y: 120, width: 1320, height: 680 })
  const observe = async () => { await act(async () => { for (const item of observers) item.callback([], item); window.dispatchEvent(new window.Event('resize')) }); await settle() }
  let count = fake.calls.bounds.length
  await observe()
  assert.equal(fake.calls.bounds.length, count, '值没变不重发')
  viewTop = 150
  await observe()
  assert.deepEqual(lastBounds(fake), { x: 80, y: 150, width: 1320, height: 650 }, '工具栏变高后更新')
  assert.equal(fake.calls.bounds.length, count + 1, '同一帧合并成一次')
  viewTop = 120
  await push(fake, { tabs: [page('p2', { error: '找不到这个网站，请检查网址。' })] })
  assert.equal(lastBounds(fake), null, '错误页隐藏网页')
  assert($('.ptb-error').textContent.includes('网页打不开') && $('.ptb-error').textContent.includes('找不到这个网站'))
  await click(buttonOf('重试'), '重试')
  assert.deepEqual(fake.calls.command.at(-1), ['p2', 'reload'])
  await push(fake, { tabs: [page('p2')] })
  assert(lastBounds(fake), '恢复显示')
  await push(fake, { clearing: true })
  assert.equal(lastBounds(fake), null, '清除中隐藏')
  assert.equal($('[data-ptb-clearing]').textContent, '正在清除')
  assert(byLabel('新标签').disabled && byLabel('网址').disabled && byLabel('关闭全部并清除').disabled, '清除中禁用操作')
  await push(fake, { clearing: false })

  console.log('[6] 浮层：先截图再隐藏，迟到的截图丢弃')
  fake.log.length = 0
  let id
  await act(async () => { id = layer() })
  await settle()
  assert.deepEqual(fake.log, ['capture', 'hide'], '先截图后隐藏')
  assert($('[data-ptb-shot]'), '截图垫底')
  await act(async () => { interactionLayers.release(id) })
  await settle(200)
  assert.equal(fake.log.at(-1), 'show')
  gone('[data-ptb-shot]', '关闭后移除截图')

  let resolveCapture
  const realCapture = fake.capture
  fake.capture = () => new Promise((resolve) => { resolveCapture = resolve })
  count = fake.calls.bounds.length
  await act(async () => { id = layer() })
  await act(async () => { interactionLayers.release(id) })
  await act(async () => resolveCapture('data:image/png;base64,LATE'))
  await settle(200)
  gone('[data-ptb-shot]', '浮层已关，截图丢弃')
  assert.equal(fake.calls.bounds.length, count, '网页没有被隐藏')

  await push(fake, { tabs: [page('p2'), page('p3')] })
  await act(async () => { id = layer() })
  await push(fake, { activeId: 'p3' })
  assert.equal(lastBounds(fake), null, '等截图时切了标签：直接隐藏')
  await act(async () => resolveCapture('data:image/png;base64,LATE'))
  await settle()
  gone('[data-ptb-shot]', '别的标签的截图丢弃')
  await act(async () => { interactionLayers.release(id) })
  await settle(200)

  fake.capture = async () => { throw new Error('失败') }
  await act(async () => { id = layer() })
  await settle()
  assert.equal(lastBounds(fake), null, '截图失败直接隐藏')
  await act(async () => { interactionLayers.release(id) })
  await settle(200)
  fake.capture = () => new Promise(() => {})
  await act(async () => { id = layer() })
  await settle(500)
  assert.equal(lastBounds(fake), null, '截图不返回也会隐藏')
  await act(async () => { interactionLayers.release(id) })
  await settle(200)
  fake.capture = realCapture

  await act(async () => { id = layer('right-drawer') })
  await settle()
  assert(lastBounds(fake), '任务详情常驻的右侧抽屉不算浮层')
  let menu
  await act(async () => { menu = layer() })
  await settle()
  assert.equal(lastBounds(fake), null, '抽屉之上的菜单仍算')
  await act(async () => { interactionLayers.release(menu); interactionLayers.release(id) })
  await settle(200)
  await act(async () => ui.palette.open())
  await settle()
  assert.equal(lastBounds(fake), null, '命令面板打开时隐藏')
  await act(async () => ui.palette.close())
  await settle(200)

  console.log('[7] 通知和确认条出现时网页让位')
  toastHeight = 60
  stackHeight = 100
  await observe()
  assert.deepEqual(lastBounds(fake), { x: 80, y: 160, width: 1320, height: 556 }, '上下都让开')
  toastHeight = stackHeight = 0
  await observe()
  assert.deepEqual(lastBounds(fake), { x: 80, y: 120, width: 1320, height: 680 }, '消失后恢复')

  console.log('[8] 拖出标签、收回、切走不清除')
  const strip = $('.ptb-strip')
  strip.setPointerCapture = () => {}
  const pointer = async (name, clientX, clientY, target = window) => {
    await act(async () => { target.dispatchEvent(Object.assign(new window.MouseEvent(name, { bubbles: true, button: 0, buttons: 1, clientX, clientY }), { pointerId: 1 })) })
    await settle()
  }
  const grab = () => pointer('pointerdown', 120, 56, tabNodes()[0])
  await grab()
  await pointer('pointermove', 123, 57)
  assert(lastBounds(fake), '轻微移动不算拖动')
  await pointer('pointerup', 123, 57)
  await grab()
  await pointer('pointermove', 200, 60)
  assert.equal($('[data-ptb-tear]').dataset.ptbTear, 'dragging')
  assert.equal(lastBounds(fake), null, '拖动时隐藏网页')
  await pointer('pointerup', 200, 60)
  assert(lastBounds(fake), '在标签条内松手只是取消')
  await grab()
  await pointer('pointermove', 400, 400)
  assert.equal($('[data-ptb-tear]').textContent, '松开后在独立窗口打开')
  await key(document.body, 'Escape')
  await pointer('pointerup', 400, 400)
  assert.deepEqual(fake.calls.detach, [], 'Esc 取消')
  await pointer('pointerdown', 180, 56, $('.ptb-tab .ptb-ico'))
  await pointer('pointermove', 400, 400)
  await pointer('pointerup', 400, 400)
  assert.deepEqual(fake.calls.detach, [], '关闭按钮不能拖')
  await grab()
  await pointer('pointermove', 400, 400)
  await pointer('pointerup', 400, 400)
  assert.deepEqual(fake.calls.detach, [['p2', true]], '只移走拖的那个标签，窗口开在鼠标处')
  assert(tabNodes().length === 1 && host.textContent.includes('标题 p3'), '其余标签留在主窗口')
  assert(lastBounds(fake), '剩下的网页继续显示')
  await pointer('pointerdown', 900, 56, $('.ptb-strip'))
  await pointer('pointermove', 900, 400)
  await pointer('pointerup', 900, 400)
  assert.equal(fake.calls.detach.length, 1, '标签条空白处不能拖')
  const before8 = fake.calls.newTab
  await click(byLabel('把当前标签移到独立窗口（也可以把标签拖出来）'), '按钮移出')
  assert.equal(fake.calls.detach[1][0], 'p3')
  await settle(80)
  assert.equal(fake.calls.newTab, before8 + 1, '移走最后一个标签后补一个空白标签')
  assert($('[data-ptb-start]') && !toasts().includes('已清除'), '数据没有清除，也不误报')
  await push(fake, { tabs: [page('z')], activeId: 'z' })
  await act(async () => fake.elsewhere(12))
  await push(fake, { tabs: [], activeId: undefined })
  assert.equal(fake.calls.newTab, before8 + 1, '标签已满时先不补')
  await act(async () => fake.elsewhere(11))
  await settle(80)
  assert.equal(fake.calls.newTab, before8 + 2, '腾出名额后补上')
  await act(async () => fake.elsewhere(0))
  await push(fake, { tabs: [page('p2'), page('p3')], activeId: 'p3' })

  const tabCalls = fake.calls.newTab
  await act(async () => ui.navigate('issues'))
  await settle()
  gone('.ptb', '切走后浏览器不在')
  assert.equal(lastBounds(fake), null, '切走时隐藏网页')
  assert.equal(fake.calls.closeAll, 0, '切走不清除')
  assert(rail().querySelector('.ptb-rail-dot') && rail().title.includes('2 个网页开着'), '圆点与说明')
  await click(rail(), '回来')
  assert.equal(fake.calls.newTab, tabCalls, '已有标签时不新建')
  gone('.ptb-rail-dot', '停在页面上没有圆点')

  console.log('[9] 清除：确认、成功、失败')
  await click(byLabel('关闭全部并清除'), '清除')
  assert(host.textContent.includes('会关闭所有窗口里的 2 个网页'), '有网页时先确认')
  await click(buttonOf('取消'), '取消')
  assert.equal(fake.calls.closeAll, 0)
  await click(byLabel('关闭全部并清除'), '清除')
  await click(buttonOf('关闭并清除'), '确认')
  await settle(120)
  assert.equal(fake.calls.closeAll, 1)
  assert($('[data-ptb-start]'), '清除后留在浏览器页并给出新标签')
  assert.equal(fake.snapshot.tabs.length, 1, '只补一个标签')
  assert(toasts().includes('浏览数据已清除'))
  await act(async () => ui.toast.clear())

  assert.equal(radios()[0].checked, true, '清除后网络选择复位')
  await push(fake, { tabs: [page('q1')], activeId: 'q1', proxyMode: 'system' })
  fake.closeAll = async () => { await fake.clear('部分数据没有清除') }
  await click(byLabel('关闭全部并清除'), '清除失败')
  await click(buttonOf('关闭并清除'), '确认')
  await settle(120)
  assert.equal($('[data-ptb-note]').textContent, '部分数据没有清除', '显示错误')
  assert(!toasts().includes('已清除'), '不提示成功')

  await push(fake, { error: undefined, tabs: [page('q2')], activeId: 'q2', proxyMode: 'system' })
  await act(async () => ui.navigate('issues'))
  const before = fake.calls.newTab
  await act(async () => fake.clear())
  await settle(100)
  assert.equal(fake.calls.newTab, before, '不在浏览器页时清除，不补标签')
  assert(toasts().includes('浏览数据已清除'))
  await act(async () => ui.toast.clear())

  console.log('[10] 旧版安装包')
  await unmount()
  fake = use({ supported: false })
  await mount()
  await click(rail(), '旧版打开')
  assert.equal(fake.calls.newTab, 0)
  gone('.ptb-tabs', '旧版页没有标签条')
  assert($('.ptb').textContent.includes('当前安装包的浏览器内核过旧，打开网页不安全。更新安装包后即可使用。'))
  await click(buttonOf('改用无痕窗口'), '跳转')
  assert($('[data-pvb-page]'))
  assert($('[data-pvb-panel="incognito"]') && $('[data-pvb-engines]'), '「改用无痕窗口」落在无痕窗口面板')
  gone('[data-pvb-environments]', '无痕面板没有指纹环境区')
  await act(async () => ui.navigate('issues'))
  await unmount()

  console.log('[11] 独立窗口')
  fake = use({ host: 'window', tabs: [page('w1')], activeId: 'w1', proxyMode: 'direct' })
  await mount(EmbeddedBrowserApp)
  assert(lastBounds(fake), '独立窗口上报显示区域')
  assert(byLabel('收回主窗口') && !byLabel('把当前标签移到独立窗口（也可以把标签拖出来）'))
  assert.equal(document.documentElement.classList.contains('light'), true, '主题跟随设置')
  await act(async () => { await api.settings.set({ theme: 'dark' }) })
  assert.equal(document.documentElement.classList.contains('light'), false, '主题实时更新')
  await pointer('pointerdown', 120, 56, tabNodes()[0])
  await pointer('pointermove', 400, 400)
  await pointer('pointerup', 400, 400)
  assert.equal(fake.calls.detach.length, 0, '窗口里唯一的标签不能再拖')
  await push(fake, { tabs: [page('w1'), page('w2')] })
  $('.ptb-strip').setPointerCapture = () => {}
  await pointer('pointerdown', 120, 56, tabNodes()[1])
  await pointer('pointermove', 400, 400)
  await pointer('pointerup', 400, 400)
  assert.deepEqual(fake.calls.detach, [['w2', true]], '有多个标签时可以继续拖出')
  await click(byLabel('收回主窗口'), '收回')
  assert.equal(fake.calls.attach, 1)
  await unmount()

  console.log('[12] 入口接线与持久化')
  assert.deepEqual(storedKeys(), [], '什么都不存')
  assert(!/socks5|\.test|标题 p/.test(JSON.stringify({ ...localStorage, ...window.sessionStorage })), '没有网址、标题和代理地址')
  for (const file of ['index.html', 'widget.html']) {
    const source = fs.readFileSync(path.join(root, 'src/renderer', file), 'utf8')
    const frame = new JSDOM(source, { url: 'http://localhost/?window=private-tabs', runScripts: 'outside-only' })
    frame.window.matchMedia = () => { throw new Error('独立窗口不应播放开机动画') }
    for (const script of frame.window.document.querySelectorAll('script:not([src])')) frame.window.eval(script.textContent)
    assert(frame.window.document.querySelector('#splash') === null, `${file} 不播放开机动画`)
    assert(frame.window.document.documentElement.classList.contains('is-private-tabs'))
    frame.window.close()
  }
  assert.match(fs.readFileSync(path.join(root, 'src/renderer/src/main.tsx'), 'utf8'), /windowKind === 'private-tabs'\) return/, 'mountDesktop 排除独立窗口')

  console.log('[13] Agent 标签角标与控制开关')
  await api.settings.set({ browserAgentEnabled: true, browserAgentAllowUserTabs: false })
  fake = use({ tabs: [page('u1'), page('a1', { agentOwned: true, agentLabel: '实现工程师' })], activeId: 'u1', proxyMode: 'direct' })
  await mount()
  await click(rail(), '进入浏览器页')
  const tabButton = (id) => $(`[data-ptb-tab="${id}"] [role="tab"]`)
  const share = () => $('[data-ptb-share-toggle]')
  const master = () => $('[data-ptb-agent-toggle]')
  assert.equal(tabButton('a1').querySelector('[data-ptb-agent-badge]').textContent, 'Agent')
  assert.equal(tabButton('a1').querySelector('.ptb-tab-title').textContent, '标题 a1', '角标不改标题文本')
  assert(tabButton('a1').title.includes('实现工程师'), '来源写进提示')
  gone('[data-ptb-tab="u1"] .ptb-tab-badge', '未共享的用户标签没有角标')
  assert.equal(share().textContent, '允许 Agent 接管')
  assert.equal(share().getAttribute('aria-pressed'), 'false')
  await click(share(), '授权接管')
  assert.deepEqual(fake.calls.share.at(-1), ['u1', true])
  assert.equal(share().textContent, '已共享给 Agent')
  assert.equal(share().getAttribute('aria-pressed'), 'true')
  assert(share().classList.contains('is-shared'))
  assert.equal(tabButton('u1').querySelector('[data-ptb-shared-badge]').textContent, '共享')
  await click(share(), '收回接管')
  assert.deepEqual(fake.calls.share.at(-1), ['u1', false])
  gone('[data-ptb-shared-badge]', '收回后角标消失')
  await push(fake, { activeId: 'a1' })
  gone('[data-ptb-share-toggle]', 'Agent 自建标签不需要授权')
  await push(fake, { activeId: 'u1', clearing: true })
  assert(share().disabled, '清除中禁用')
  await push(fake, { clearing: false })

  const realSet = api.settings.set
  const patches = []
  api.settings.set = async (patch) => { patches.push(patch); return realSet(patch) }
  assert.equal(master().textContent, 'Agent 接口')
  assert.equal(master().getAttribute('aria-pressed'), 'true')
  await click(master(), '关闭接口')
  assert.deepEqual(patches.at(-1), { browserAgentEnabled: false })
  assert.equal(master().textContent, 'Agent 接口已关')
  assert.equal(master().getAttribute('aria-pressed'), 'false')
  gone('[data-ptb-share-toggle]', '接口关闭后收起单标签开关')
  await click(master(), '开启接口')
  assert.deepEqual(patches.at(-1), { browserAgentEnabled: true })
  assert(share(), '开启后恢复')
  await act(async () => { await api.settings.set({ browserAgentAllowUserTabs: true }) })
  gone('[data-ptb-share-toggle]', '允许接管全部用户标签后收起单标签开关')
  assert(master(), '全局开关仍在')
  await act(async () => { await api.settings.set({ browserAgentAllowUserTabs: false }) })
  api.settings.set = realSet
  await unmount()

  fake = use({ host: 'window', tabs: [page('w1')], activeId: 'w1', proxyMode: 'direct' })
  await mount(EmbeddedBrowserApp)
  assert(share(), '独立窗口可授权单标签')
  gone('[data-ptb-agent-toggle]', '独立窗口没有全局开关')
  await unmount()
  assert.deepEqual(storedKeys(), [], '仍然什么都不存')
  assert(!/\.test|标题 /.test(JSON.stringify({ ...localStorage, ...window.sessionStorage })), '没有网址和标题')
  assert.deepEqual(unhandled, [], '没有未处理的 rejection')
  console.log('UI PRIVATE TABS SMOKE PASSED')
} catch (error) {
  console.error(error)
  process.exit(1)
}
process.exit(0)

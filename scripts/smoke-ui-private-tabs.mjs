#!/usr/bin/env node
/**
 * scripts/smoke-ui-private-tabs.mjs — 无痕侧栏 UI 冒烟（jsdom + 真实 App / PrivateTabsApp + 假 privateTabs）
 *
 * 覆盖：四种状态与文案；revision 乱序；StrictMode 只建一个标签；编辑中不被快照覆盖；代理入参与锁定；
 * 浮层先截图后隐藏、迟到截图丢弃、常驻抽屉不算浮层；收起、弹出、收回；清除成功与失败；
 * bounds 去重与隐藏条件；调宽；桥缺失时无入口；localStorage 只有宽度。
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
window.HTMLElement.prototype.getBoundingClientRect = function () {
  const width = this.classList.contains('ptb-view') ? parseFloat(this.parentElement.style.width) || window.innerWidth : 100
  const left = window.innerWidth - width
  const height = 800 - viewTop
  return { x: left, y: viewTop, left, top: viewTop, right: left + width, bottom: viewTop + height, width, height, toJSON() {} }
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
      "export { PrivateTabsApp } from './src/renderer/src/components/private-tabs/PrivateTabsApp'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})
const { StrictMode, act, createElement, createRoot, ui, interactionLayers, App, PrivateTabsApp } = await import(pathToFileURL(outfile).href)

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
const rail = () => $('button[aria-label="无痕侧栏"]')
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
  const updated = new Set()
  const focus = new Set()
  const calls = { newTab: 0, navigate: [], select: [], command: [], closeTab: [], closeAll: 0, bounds: [], capture: 0, setHost: [] }
  const fake = {
    calls,
    log: [],
    listeners: () => updated.size,
    get snapshot() { return snapshot },
    emit(next) { for (const cb of [...updated]) cb(next) },
    set(patch) { snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 }; fake.emit(snapshot) },
    focusAddress() { for (const cb of [...focus]) cb() },
    getState: async () => snapshot,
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
      fake.set({ tabs: [], activeId: undefined, clearing: true })
      await new Promise((resolve) => setTimeout(resolve, 60))
      fake.set({ clearing: false, proxyMode: undefined, host: 'panel', error })
    },
    closeAll: async () => { calls.closeAll++; await fake.clear() },
    setBounds: async (bounds) => { calls.bounds.push(bounds); fake.log.push(bounds ? 'show' : 'hide') },
    capture: async () => { calls.capture++; fake.log.push('capture'); return 'data:image/png;base64,AAAA' },
    setHost: async (next) => { calls.setHost.push(next); fake.set({ host: next }) },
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
  console.log('[1] 桥缺失时没有任何入口')
  delete api.privateTabs
  await mount()
  assert(rail() === null, '没有导航栏按钮')
  await act(async () => { ui.navigate('private-browser') })
  await settle()
  gone('[data-pvb-open-panel]', '没有「在侧栏打开」')
  await act(async () => ui.palette.open())
  assert(!host.textContent.includes('打开无痕侧栏'), '没有命令')
  await act(async () => { ui.palette.close(); ui.navigate('issues') })
  await unmount()

  console.log('[2] 打开侧栏：StrictMode 只建一个标签、聚焦地址栏、起始页文案')
  let fake = use()
  await mount()
  assert.equal(fake.listeners(), 1, 'StrictMode 下只留一个订阅')
  assert.equal(rail().getAttribute('aria-pressed'), 'false')
  assert(rail() === $('.rail-bottom').firstElementChild, '按钮在底部区最上方')
  await click(rail(), '导航栏按钮')
  assert.equal(fake.calls.newTab, 1, '只建一个空白标签')
  assert.equal(rail().getAttribute('aria-pressed'), 'true')
  assert($('.app-body > main + .ptb'), '侧栏是主区之后的一列')
  assert(document.activeElement === byLabel('网址'), '聚焦地址栏')
  for (const text of ['网页数据只放在内存里，关闭全部标签后清除。收起侧栏不会清除，下载保存的文件会留在电脑上。', '打开第一个网页后不能再改，关闭全部标签后可以重选。', '对隐私要求高时，请改用独立的浏览器内核。', '打开无痕浏览器页面', '新标签']) assert($('.ptb').textContent.includes(text), text)
  assert(!/绝对|匿名/.test($('.ptb').textContent))
  assert.equal(lastBounds(fake), null, '空白标签不显示网页')
  await click(buttonOf('打开无痕浏览器页面'), '跳到无痕浏览器页面')
  assert($('[data-pvb-page]') && $('.ptb'), '切换页面后侧栏还在')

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
  assert.deepEqual(lastBounds(fake), { x: 920, y: 120, width: 480, height: 680 })
  const observe = async () => { await act(async () => { for (const item of observers) item.callback([], item); window.dispatchEvent(new window.Event('resize')) }); await settle() }
  let count = fake.calls.bounds.length
  await observe()
  assert.equal(fake.calls.bounds.length, count, '值没变不重发')
  viewTop = 150
  await observe()
  assert.deepEqual(lastBounds(fake), { x: 920, y: 150, width: 480, height: 650 }, '工具栏变高后更新')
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
  assert(buttonOf('收起无痕侧栏'), '命令随开关变化')
  await act(async () => ui.palette.close())
  await settle(200)

  console.log('[7] 调宽')
  const split = byLabel('调整侧栏宽度')
  split.setPointerCapture = () => {}
  const pointer = async (name, clientX) => {
    await act(async () => { split.dispatchEvent(Object.assign(new window.MouseEvent(name, { bubbles: true, button: 0, clientX }), { pointerId: 1 })) })
    await settle()
  }
  await pointer('pointerdown', 920)
  assert.equal(lastBounds(fake), null, '拖动时隐藏网页')
  await pointer('pointermove', 800)
  await pointer('pointerup', 800)
  assert.equal(lastBounds(fake).width, 600)
  assert.equal(localStorage.getItem('agentdeck:private-tabs-width'), '600')
  assert.equal(document.documentElement.style.getPropertyValue('--ptb-width'), '600px', '通知让位用的变量')
  await key(split, 'ArrowRight')
  assert.equal($('.ptb').style.width, '584px')
  await key(split, 'ArrowLeft')
  window.innerWidth = 700
  await observe()
  assert.equal($('.ptb').style.width, '489px', '窗口变窄时不超过 70%')
  window.innerWidth = 1400
  await observe()
  assert.equal($('.ptb').style.width, '600px', '变宽后恢复')
  await act(async () => { split.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true })) })
  assert.equal($('.ptb').style.width, '480px', '双击复位')

  console.log('[8] 收起、弹出、收回')
  await click(byLabel('收起侧栏'), '收起')
  gone('.ptb', '侧栏收起')
  assert.equal(lastBounds(fake), null, '收起时隐藏网页')
  assert.equal(fake.calls.closeAll, 0, '收起不清除')
  assert(rail().querySelector('.ptb-rail-dot') && rail().title.includes('有 2 个网页在后台'), '圆点与说明')
  assert(document.activeElement === rail(), '焦点回到导航栏按钮')
  assert.equal(document.documentElement.style.getPropertyValue('--ptb-width'), '')
  const tabCalls = fake.calls.newTab
  await click(rail(), '再次展开')
  assert.equal(fake.calls.newTab, tabCalls, '已有标签时不新建')
  await click(byLabel('在独立窗口打开'), '弹出')
  assert.deepEqual(fake.calls.setHost, ['window'])
  gone('.ptb', '弹出后主窗口侧栏收起')
  assert(rail().querySelector('.ptb-rail-dot') === null)
  await click(rail(), '收回')
  assert.deepEqual(fake.calls.setHost, ['window', 'panel'])
  assert($('.ptb'), '收回后展开')
  await push(fake, { host: 'window' })
  await push(fake, { host: 'panel' })
  assert($('.ptb'), '在独立窗口里点收回，主窗口也展开')

  console.log('[9] 清除：确认、成功、失败')
  await click(byLabel('关闭全部并清除'), '清除')
  assert(host.textContent.includes('会关闭 2 个网页'), '有网页时先确认')
  await click(buttonOf('取消'), '取消')
  assert.equal(fake.calls.closeAll, 0)
  await click(byLabel('关闭全部并清除'), '清除')
  await click(buttonOf('关闭并清除'), '确认')
  await settle(120)
  assert.equal(fake.calls.closeAll, 1)
  gone('.ptb', '清除后收起')
  assert(toasts().includes('无痕侧栏数据已清除'))
  await act(async () => ui.toast.clear())

  await click(rail(), '重新打开')
  assert.equal(radios()[0].checked, true, '清除后网络选择复位')
  await push(fake, { tabs: [page('q1')], activeId: 'q1', proxyMode: 'system' })
  fake.closeAll = async () => { await fake.clear('部分数据没有清除') }
  await click(byLabel('关闭全部并清除'), '清除失败')
  await click(buttonOf('关闭并清除'), '确认')
  await settle(120)
  assert.equal($('[data-ptb-note]').textContent, '部分数据没有清除', '显示错误')
  assert(!toasts().includes('已清除'), '不提示成功')

  await push(fake, { error: undefined, tabs: [page('q2')], activeId: 'q2', proxyMode: 'system', host: 'window' })
  gone('.ptb', '在独立窗口')
  await act(async () => fake.clear())
  await settle()
  gone('.ptb', '在独立窗口里清除后，主窗口侧栏保持收起')
  assert(toasts().includes('无痕侧栏数据已清除'))
  await act(async () => ui.toast.clear())

  console.log('[10] 旧版安装包、命令数量与「在侧栏打开」')
  await unmount()
  fake = use({ supported: false })
  api.quotaWidget = { getState: async () => ({ open: false, shortcut: 'Ctrl+Alt+U' }), toggle: async () => {}, onState: () => () => {} }
  await mount()
  await act(async () => ui.palette.open())
  const labels = [...host.querySelectorAll('.palette-item')].map((node) => node.textContent)
  assert(labels.some((text) => text.includes('打开无痕侧栏')) && labels.some((text) => text.includes('订阅配额小窗')), '两条命令都在前 20 项里')
  await act(async () => { ui.palette.close(); ui.navigate('private-browser') })
  await settle()
  await act(async () => ui.navigate('issues'))
  await click(rail(), '旧版打开')
  assert.equal(fake.calls.newTab, 0)
  gone('.ptb-tabs', '旧版页没有标签条')
  assert($('.ptb').textContent.includes('当前安装包的浏览器内核过旧，打开网页不安全。更新安装包后即可使用侧栏。'))
  await click(buttonOf('改用无痕浏览器页面'), '跳转')
  assert($('[data-pvb-page]'))
  await unmount()

  fake = use()
  api.privateBrowser = {
    getState: async () => ({ supported: true, engines: [{ id: 'edge', name: 'Edge', kind: 'local', available: true }], managed: { supported: false, state: 'absent', version: '', downloadBytes: 0 }, sessions: [] }),
    onUpdated: () => () => {}
  }
  await act(async () => ui.navigate('private-browser'))
  await mount()
  await click($('[data-pvb-open-panel]'), '在侧栏打开')
  assert($('.ptb'), '从无痕浏览器页打开侧栏')
  await unmount()

  console.log('[11] 独立窗口')
  fake = use({ host: 'window', tabs: [page('w1')], activeId: 'w1', proxyMode: 'direct' })
  await mount(PrivateTabsApp)
  assert(lastBounds(fake), '独立窗口上报显示区域')
  gone('.ptb-split', '独立窗口没有调宽手柄')
  assert(byLabel('收回侧栏') && !byLabel('收起侧栏') && !byLabel('在独立窗口打开'))
  assert.equal(document.documentElement.classList.contains('light'), true, '主题跟随设置')
  await act(async () => { await api.settings.set({ theme: 'dark' }) })
  assert.equal(document.documentElement.classList.contains('light'), false, '主题实时更新')
  await click(byLabel('收回侧栏'), '收回')
  assert.deepEqual(fake.calls.setHost, ['panel'])
  assert.equal(lastBounds(fake), null, '不是宿主时隐藏')
  await unmount()

  console.log('[12] 入口接线与持久化')
  assert.deepEqual(storedKeys(), ['agentdeck:private-tabs-width'], '只存宽度')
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
  assert.deepEqual(unhandled, [], '没有未处理的 rejection')
  console.log('UI PRIVATE TABS SMOKE PASSED')
} catch (error) {
  console.error(error)
  process.exit(1)
}
process.exit(0)

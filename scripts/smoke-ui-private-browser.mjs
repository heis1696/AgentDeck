#!/usr/bin/env node
/**
 * scripts/smoke-ui-private-browser.mjs — 独立浏览器二级页 UI 冒烟测试
 *
 * 只驱动真实组件（jsdom + 假桥 scripts/fixtures/ui-visual-bridge + 假 privateBrowser API），覆盖：
 *   1. bridge 缺失「重启 AgentDeck 后可用」/ supported=false「只支持 Windows」/ 读取失败 + 重试；
 *   2. 首次加载不闪空白（loading 占位）+ 迟到的 getState 不覆盖已收到的推送；
 *   3. 托管内核状态机：absent 下载 / downloading 进度条+取消 / verifying / extracting /
 *      ready 删除（Confirm 确认）/ failed 红字+重新下载；
 *   4. 内核列表可见性：ungoogled 未安装也显示、managed.supported=false 隐藏、未安装的本机内核不显示；
 *   5. 默认选中第一个可用内核、手动选择在推送后保留、下载完成不抢手动选择、
 *      已选内核不可用改选第一个可用、全部不可用禁用启动并提示先下载内核；
 *   6. 行内按钮（下载/取消/删除）不触发选中内核；
 *   7. 代理三模式真正 radio（键盘可达）+ 启动入参 + custom 空值禁用启动 +
 *      主进程代理错误就地显示在输入框下方 + IPC 错误前缀剥壳 + 代理地址不落 localStorage；
 *   8. 连点启动只调用一次 + 等待期显示「正在打开」；启动失败保留选择；
 *   9. 会话行六态徽标/副文案/按钮、关闭并清除、residue 重试清除（失败行内显示）、行操作互相独立；
 *  10. recovery 两种顶部提示；「哪些痕迹清不掉」文案与无绝对化承诺；卸载退订；
 *  11. 「无痕窗口 | 指纹环境」切换条：默认无痕、点 tab 与 initialPanel='fingerprint' 互斥渲染、
 *      左右方向键切换、无痕面板 running 会话在 tab 标题旁带圆点。
 *
 * 运行：node scripts/smoke-ui-private-browser.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div><div id="confirm"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const outfile = path.join(root, 'out/smoke-ui-private-browser.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { ConfirmHost } from './src/renderer/src/ui/Confirm'",
      "export { ExternalBrowserView } from './src/renderer/src/components/browser/external/ExternalBrowserView'"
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

const { act, createElement, createRoot, ui, ConfirmHost, ExternalBrowserView } = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const host = document.getElementById('app')
const confirmHostEl = document.getElementById('confirm')
let reactRoot
let confirmRoot
await act(async () => {
  reactRoot = createRoot(host)
  confirmRoot = createRoot(confirmHostEl)
  confirmRoot.render(createElement(ConfirmHost))
})

const settle = async (rounds = 4) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const mount = async (props) => { await act(async () => { reactRoot.render(createElement(ExternalBrowserView, props)) }) }
const unmount = async () => { await act(async () => { reactRoot.render(null) }) }
/** 推送快照：setState 必须在 act 里发生 */
const pushSnap = async (fakeObj, snap) => { await act(async () => { fakeObj.push(snap) }) }
const click = (node, label) => act(async () => {
  assert(node, `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
})
const setInput = (el, value) => act(async () => {
  assert(el, 'input element exists')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim() === text)
const buttonContains = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().includes(text))

/* ------------------------------------------------------------ 假桥 */
const MB = 1024 * 1024
const ENGINES_BASE = [
  { id: 'ungoogled', name: 'ungoogled-chromium', kind: 'managed', available: false, version: '159.0.8154.112' },
  { id: 'edge', name: 'Microsoft Edge', kind: 'local', available: true, version: '159.0.4402.78' },
  { id: 'chrome', name: 'Google Chrome', kind: 'local', available: false },
  { id: 'brave', name: 'Brave', kind: 'local', available: false }
]
const makeSnapshot = ({ patch, ...overrides } = {}) => ({
  supported: true,
  engines: ENGINES_BASE.map((engine) => ({ ...engine })),
  managed: { supported: true, state: 'absent', version: '159.0.8154.112', downloadBytes: 208 * MB },
  sessions: [],
  fingerprint: { supported: true, state: 'absent', version: '158.0.8127.107', downloadBytes: 209 * MB },
  environments: [],
  recovery: undefined,
  ...overrides,
  ...patch
})
const withManaged = (state, overrides = {}) => {
  const snapshot = overrides.snapshot ?? makeSnapshot()
  const next = {
    ...snapshot,
    managed: { ...snapshot.managed, state, ...(state === 'downloading' ? { receivedBytes: 86 * MB } : {}) },
    engines: snapshot.engines.map((engine) => engine.kind === 'managed' ? { ...engine, available: state === 'ready' } : engine)
  }
  return { ...next, ...(overrides.patch ?? {}) }
}

function makePrivateBrowserFake(initial) {
  const calls = { launch: [], close: [], retryCleanup: [], installEngine: 0, cancelInstall: 0, removeEngine: 0, getState: 0 }
  const listeners = new Set()
  let current = initial
  let unsubscribed = 0
  const fake = {
    calls,
    get unsubscribed() { return unsubscribed },
    get snapshot() { return current },
    push(next) { current = next; for (const listener of [...listeners]) listener(current) },
    getState: () => { calls.getState += 1; return Promise.resolve(current) },
    launch: async (input) => {
      calls.launch.push(input)
      return { id: `s_new_${calls.launch.length}`, engineId: input.engineId, engineName: '测试内核', proxyMode: input.proxy.mode, state: 'starting', startedAt: Date.now() }
    },
    close: async (id) => { calls.close.push(id) },
    retryCleanup: async (id) => { calls.retryCleanup.push(id) },
    installEngine: async () => { calls.installEngine += 1 },
    cancelInstall: async () => { calls.cancelInstall += 1 },
    removeEngine: async () => { calls.removeEngine += 1 },
    onUpdated: (cb) => { listeners.add(cb); return () => { listeners.delete(cb); unsubscribed += 1 } }
  }
  return fake
}

let unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const now = Date.now()
const sessionOf = (patch) => ({
  id: 's_x', engineId: 'edge', engineName: 'Microsoft Edge', proxyMode: 'system', state: 'running', startedAt: now - 1_800_000,
  ...patch
})

try {
  /* ------------------------------------------------------- 1. 三种「进不去」状态 */
  console.log('[1] bridge 缺失 / supported=false / 读取失败 + 重试')
  const realPrivateBrowser = api.privateBrowser
  delete api.privateBrowser
  await mount()
  assert(host.textContent.includes('重启 AgentDeck 后可用'), '旧 preload 无 privateBrowser 时提示重启后可用')
  await unmount()
  api.privateBrowser = realPrivateBrowser

  api.privateBrowser = makePrivateBrowserFake(makeSnapshot({ supported: false, engines: [], managed: { supported: false, state: 'absent', version: '', downloadBytes: 0 } }))
  await mount()
  assert(host.textContent.includes('独立浏览器目前只支持 Windows'), 'supported=false 显示平台限制')
  await unmount()

  const failFake = makePrivateBrowserFake(makeSnapshot())
  failFake.getState = async () => { failFake.calls.getState += 1; throw new Error("Error invoking remote method 'private-browser:get-state': Error: 读取失败") }
  api.privateBrowser = failFake
  await mount()
  await settle()
  assert(host.querySelector('[data-pvb-load-error]'), '读取失败显示错误块')
  assert(host.textContent.includes('读取失败') && !host.textContent.includes('Error invoking'), 'IPC 错误前缀已剥壳')
  assert(failFake.calls.getState === 1, '进入页面调用 getState')
  failFake.getState = () => { failFake.calls.getState += 1; return Promise.resolve(withManaged('ready')) }
  await click(host.querySelector('[data-pvb-load-retry]'), '读取失败重试')
  await settle()
  assert(host.querySelector('[data-pvb-engine="ungoogled"]'), '重试成功渲染内核列表')
  await unmount()

  /* ------------------------------------------------------- 2. 加载中不闪空白 + 迟到 getState 让位推送 */
  console.log('[2] 加载占位不闪空白 + 迟到的 getState 不覆盖推送')
  const lateFake = makePrivateBrowserFake(withManaged('ready'))
  let resolveLateGet
  lateFake.getState = () => new Promise((resolve) => { resolveLateGet = resolve })
  api.privateBrowser = lateFake
  await mount()
  assert(host.querySelector('[data-pvb-loading]'), '加载中显示占位而不是空白')
  assert(host.textContent.includes('独立浏览器'), '加载中页头仍在（不闪空白）')
  await pushSnap(lateFake, makeSnapshot({ sessions: [sessionOf({ id: 's_push', state: 'running' })] }))
  assert(host.querySelector('[data-pvb-session="s_push"]'), '推送先落地渲染会话')
  resolveLateGet(withManaged('absent'))
  await settle()
  assert(host.querySelector('[data-pvb-session="s_push"]'), '迟到的 getState 不覆盖已收到的推送')
  await unmount()

  /* ------------------------------------------------------- 3. 托管内核六态 */
  console.log('[3] 托管内核状态机：absent / downloading / verifying / extracting / ready / failed')
  const fake = makePrivateBrowserFake(makeSnapshot())
  api.privateBrowser = fake
  await mount()
  await settle()

  await pushSnap(fake, withManaged('absent'))
  await settle()
  assert(host.querySelector('[data-pvb-engine="ungoogled"]'), 'ungoogled 未安装也显示')
  assert(host.querySelector('[data-pvb-engine-desc="ungoogled"]').textContent.includes(`需下载 208 MB`), 'absent 描述含需下载体积')
  assert.equal(button('下载')?.textContent, '下载', 'absent 行动作为「下载」')

  await pushSnap(fake, withManaged('downloading'))
  await settle()
  assert(host.querySelector('[data-pvb-engine-desc="ungoogled"]').textContent.includes('正在下载 86 / 208 MB'), 'downloading 显示进度文案')
  const bar = host.querySelector('[data-pvb-progress]')
  assert(bar && bar.getAttribute('role') === 'progressbar', '进度条带 role=progressbar')
  assert.equal(bar.getAttribute('aria-valuemax'), '208', '进度条 aria-valuemax=208')
  assert.equal(bar.getAttribute('aria-valuenow'), '86', '进度条 aria-valuenow=86')
  assert.equal(button('取消')?.textContent, '取消', 'downloading 行动作为「取消」')

  await pushSnap(fake, withManaged('verifying'))
  await settle()
  assert(host.querySelector('[data-pvb-engine-desc="ungoogled"]').textContent.includes('正在校验'), 'verifying 显示正在校验')
  assert(host.querySelector('[data-pvb-engine-action]') === null, 'verifying 无行内按钮')

  await pushSnap(fake, withManaged('extracting'))
  await settle()
  assert(host.querySelector('[data-pvb-engine-desc="ungoogled"]').textContent.includes('正在解压'), 'extracting 显示正在解压')

  await pushSnap(fake, withManaged('ready'))
  await settle()
  assert(host.querySelector('[data-pvb-engine-desc="ungoogled"]').textContent.includes('由 AgentDeck 下载并校验'), 'ready 描述照抄原型')
  assert.equal(button('删除')?.textContent, '删除', 'ready 行动作为「删除」')
  assert(host.querySelector('[data-pvb-engine-radio="ungoogled"]').disabled === false, 'ready 后 ungoogled 可选')

  await pushSnap(fake, withManaged('failed', { patch: { managed: { supported: true, state: 'failed', version: '159.0.8154.112', downloadBytes: 208 * MB, error: '下载的文件校验不通过，已删除' } } }))
  await settle()
  const failedDesc = host.querySelector('[data-pvb-engine-desc="ungoogled"]')
  assert(failedDesc.textContent.includes('下载的文件校验不通过，已删除'), 'failed 显示 managed.error')
  assert(failedDesc.className.includes('err'), 'failed 描述带红字类')

  // failed → 重新下载；ready → 删除（确认框）
  assert.equal(button('重新下载')?.textContent, '重新下载', 'failed 行动作为「重新下载」')
  await pushSnap(fake, withManaged('ready'))
  await settle()
  await click(button('删除'), '点击删除托管内核')
  await settle()
  const confirmDelete = button('删除', confirmHostEl)
  assert(confirmDelete, '删除前弹出 Confirm 确认框')
  await click(confirmDelete, '确认删除')
  await settle()
  assert.equal(fake.calls.removeEngine, 1, '确认后调用 removeEngine')
  await unmount()

  /* ------------------------------------------------------- 4. 列表可见性 + 行内按钮不抢选中 */
  console.log('[4] 列表可见性 + 行内按钮不触发选中内核')
  const visFake = makePrivateBrowserFake(makeSnapshot())
  api.privateBrowser = visFake
  await mount()
  await settle()
  assert(host.querySelector('[data-pvb-engine="ungoogled"]'), 'absent 的 ungoogled 仍显示')
  assert(host.querySelector('[data-pvb-engine="edge"]'), '可用的 edge 显示')
  assert(host.querySelector('[data-pvb-engine="chrome"]') === null, '未安装的 chrome 不显示')
  assert(host.querySelector('[data-pvb-engine="brave"]') === null, '未安装的 brave 不显示')
  assert(host.querySelector('[data-pvb-engine-desc="edge"]').textContent.includes('本机已安装。会连接微软，并把访问的网址送去做安全检查'), 'Edge 描述照抄')
  // 隐藏 managed.supported=false 的 ungoogled
  await pushSnap(visFake, makeSnapshot({ patch: { managed: { supported: false, state: 'absent', version: '', downloadBytes: 0 } } }))
  assert(host.querySelector('[data-pvb-engine="ungoogled"]') === null, 'managed.supported=false 时 ungoogled 隐藏')
  await pushSnap(visFake, makeSnapshot())

  // 手动选中 edge（点击 radio 本体），再点 ungoogled 行内「下载」→ 不改变选中
  await click(host.querySelector('[data-pvb-engine-radio="edge"]'), '点击 edge 单选')
  await settle()
  assert(host.querySelector('[data-pvb-engine-radio="edge"]').checked, '点击 radio 选中 edge')
  await click(button('下载'), '点击 ungoogled 行内下载按钮')
  await settle()
  assert.equal(visFake.calls.installEngine, 1, '行内下载触发 installEngine')
  assert(host.querySelector('[data-pvb-engine-radio="edge"]').checked, '行内按钮不触发选中内核')
  assert.equal(host.querySelector('[data-pvb-engine-radio="ungoogled"]').checked, false, 'ungoogled 未被行内按钮选中')
  await unmount()

  /* ------------------------------------------------------- 5. 默认选中 / 手动保留 / 可用性收敛 */
  console.log('[5] 默认选中与手动选择保留 + 不可用改选')
  const selFake = makePrivateBrowserFake(withManaged('ready'))
  api.privateBrowser = selFake
  await mount()
  await settle()
  assert(host.querySelector('[data-pvb-engine-radio="ungoogled"]').checked, '默认选中第一个可用的内核（ungoogled ready）')

  await click(host.querySelector('[data-pvb-engine-radio="edge"]'), '手动改选 edge')
  await settle()
  // 推送同快照：手动选择保留
  await pushSnap(selFake, withManaged('ready'))
  assert(host.querySelector('[data-pvb-engine-radio="edge"]').checked, '推送后手动选择保留')
  // 下载完成（ungoogled 保持 ready 的再次推送）不抢手动选择
  await pushSnap(selFake, withManaged('ready'))
  assert(host.querySelector('[data-pvb-engine-radio="edge"]').checked, '托管内核可用不抢走手动选择')
  // 已选内核不可用 → 改选第一个可用的
  const afterEdgeGone = withManaged('ready')
  afterEdgeGone.engines = afterEdgeGone.engines.map((engine) => engine.id === 'edge' ? { ...engine, available: false } : engine)
  await pushSnap(selFake, afterEdgeGone)
  assert(host.querySelector('[data-pvb-engine-radio="ungoogled"]').checked, '已选内核不可用时改选第一个可用的')
  assert(host.querySelector('[data-pvb-engine="edge"]') === null, '不可用的 edge 行消失')
  // 全部不可用 → 禁用启动并提示先下载内核
  const noneReady = withManaged('absent')
  noneReady.engines = noneReady.engines.map((engine) => ({ ...engine, available: false }))
  await pushSnap(selFake, noneReady)
  assert.equal(host.querySelector('[data-pvb-launch]').disabled, true, '没有可用内核时禁用启动')
  assert(host.textContent.includes('先下载内核'), '没有可用内核时提示先下载内核')
  await unmount()

  /* ------------------------------------------------------- 6. 代理三模式 + 启动入参 + 校验错误就地显示 */
  console.log('[6] 代理三模式 radio / 启动入参 / custom 空禁用 / 错误就地显示 / 不落 localStorage')
  const proxyFake = makePrivateBrowserFake(withManaged('ready'))
  api.privateBrowser = proxyFake
  await mount()
  await settle()
  const proxyRadios = () => [...host.querySelectorAll('input[name="pvb-proxy"][type="radio"]')]
  assert.equal(proxyRadios().length, 3, '三种网络方式都是真正的 radio（键盘可达）')
  assert(host.querySelector('[data-pvb-proxy="system"]').checked, '默认跟随系统代理')

  await click(host.querySelector('[data-pvb-launch]'), '跟随系统代理启动')
  await settle()
  assert.deepEqual(proxyFake.calls.launch[0], { engineId: 'ungoogled', proxy: { mode: 'system' } }, 'system 模式启动入参')

  await click(host.querySelector('[data-pvb-proxy="direct"]'), '切到直连')
  await settle()
  assert(host.querySelector('[data-pvb-proxy-input]') === null, '非 custom 不显示代理输入框')
  await click(host.querySelector('[data-pvb-launch]'), '直连启动')
  await settle()
  assert.deepEqual(proxyFake.calls.launch[1], { engineId: 'ungoogled', proxy: { mode: 'direct' } }, 'direct 模式启动入参')

  await click(host.querySelector('[data-pvb-proxy="custom"]'), '切到指定代理')
  await settle()
  const proxyInput = host.querySelector('[data-pvb-proxy-input]')
  assert(proxyInput, 'custom 显示代理输入框')
  assert(host.textContent.includes('支持 http、https、socks5。代理连不上时网页会打不开，不会改走直连。'), 'custom 提示文案照抄原型')
  assert.equal(host.querySelector('[data-pvb-launch]').disabled, true, 'custom 为空时禁用启动')
  await setInput(proxyInput, 'socks5://127.0.0.1:7890')
  await settle()
  assert.equal(host.querySelector('[data-pvb-launch]').disabled, false, '填了代理地址后启动可用')
  const stored = JSON.stringify({ ...localStorage })
  assert(!stored.includes('socks5://127.0.0.1:7890'), '代理地址不写入 localStorage 等持久化存储')
  proxyFake.launch = async () => { throw new Error("Error invoking remote method 'private-browser:launch': Error: 代理地址格式应为 http://主机:端口、https://主机:端口 或 socks5://主机:端口") }
  await click(host.querySelector('[data-pvb-launch]'), '提交非法代理')
  await settle()
  const proxyError = host.querySelector('[data-pvb-proxy-error]')
  assert(proxyError, '主进程代理错误就地显示在输入框下方')
  assert(proxyError.textContent.includes('代理地址格式'), '代理错误文案来自主进程')
  assert(!host.textContent.includes('Error invoking'), '代理错误剥掉 IPC 前缀')
  assert(host.querySelector('[data-pvb-proxy-input]').value === 'socks5://127.0.0.1:7890', '失败后保留用户输入')
  assert(host.querySelector('[data-pvb-engine-radio="ungoogled"]').checked, '失败后保留内核选择')
  await unmount()

  /* ------------------------------------------------------- 7. 连点只启动一次 + 启动失败（非代理错误）保留选择 */
  console.log('[7] 连点只启动一次 + 等待期「正在打开」+ 启动失败保留选择')
  const busyFake = makePrivateBrowserFake(withManaged('ready'))
  let resolveLaunch
  busyFake.launch = (input) => new Promise((resolve) => { busyFake.calls.launch.push(input); resolveLaunch = resolve })
  api.privateBrowser = busyFake
  await mount()
  await settle()
  const launchBtn = () => host.querySelector('[data-pvb-launch]')
  await click(launchBtn(), '第一次点击启动')
  await click(launchBtn(), '等待期再点一次')
  await settle()
  assert.equal(busyFake.calls.launch.length, 1, '连点只启动一次')
  assert(launchBtn().disabled, '等待期启动按钮禁用')
  assert(launchBtn().textContent.includes('正在打开'), '等待期显示「正在打开」')
  await act(async () => { resolveLaunch(sessionOf({ id: 's_ok', engineId: 'ungoogled', engineName: 'ungoogled-chromium', state: 'starting' })) })
  await settle()
  assert.equal(launchBtn().disabled, false, '启动完成后按钮恢复')
  assert(host.querySelector('[data-pvb-session="s_ok"]'), '启动结果并入会话列表')

  busyFake.launch = async (input) => { busyFake.calls.launch.push(input); throw new Error('浏览器刚启动就退出了，请重试或换一个内核') }
  await click(host.querySelector('[data-pvb-engine-radio="edge"]') ?? host.querySelector('[data-pvb-engine-radio="ungoogled"]'), '选中内核')
  await settle()
  await click(launchBtn(), '启动失败')
  await settle()
  assert(host.querySelector('[data-pvb-launch-error]')?.textContent.includes('浏览器刚启动就退出了'), '非代理错误显示在启动区')
  assert(host.querySelector('[data-pvb-launch]').disabled === false, '失败后可再次启动')
  await unmount()

  /* ------------------------------------------------------- 8. 会话行状态与操作 */
  console.log('[8] 会话六态徽标 / 关闭并清除 / residue 重试 / 行独立 / 失败副文案')
  const sessionsFake = makePrivateBrowserFake(makeSnapshot({ patch: {
    sessions: [
      sessionOf({ id: 's_run', engineName: 'ungoogled-chromium', state: 'running' }),
      sessionOf({ id: 's_start', engineName: 'Microsoft Edge', proxyMode: 'direct', state: 'starting' }),
      sessionOf({ id: 's_cleaning', engineName: 'Microsoft Edge', proxyMode: 'custom', state: 'cleaning', endedAt: now - 60_000 }),
      sessionOf({ id: 's_clean', engineName: 'Microsoft Edge', proxyMode: 'direct', state: 'clean', startedAt: now - 7_200_000, endedAt: now - 5_400_000 }),
      sessionOf({ id: 's_residue', engineName: 'Microsoft Edge', state: 'residue', endedAt: now - 30_000, leftoverFiles: 3 }),
      sessionOf({ id: 's_busy', state: 'residue', leftoverFiles: 9, error: '仍有程序在使用本次会话，暂未清除，请稍后重试' }),
      sessionOf({ id: 's_failed', engineName: 'Brave', state: 'failed', endedAt: now - 20_000, error: '浏览器进程未能保持运行' })
    ]
  } }))
  api.privateBrowser = sessionsFake
  await mount()
  await settle()
  const row = (id) => host.querySelector(`[data-pvb-session="${id}"]`)
  const stateOf = (id) => row(id)?.querySelector('[data-pvb-session-state]')
  assert(stateOf('s_run')?.className.includes('s-run') && stateOf('s_run').textContent === '使用中', 'running 徽标「使用中」s-run 色')
  assert(stateOf('s_start')?.className.includes('s-busy') && stateOf('s_start').textContent === '正在打开', 'starting 徽标「正在打开」s-busy 色')
  assert(stateOf('s_cleaning')?.className.includes('s-busy') && stateOf('s_cleaning').textContent === '正在清除', 'cleaning 徽标「正在清除」s-busy 色')
  assert(stateOf('s_clean')?.className.includes('s-clean') && stateOf('s_clean').textContent === '已清除', 'clean 徽标「已清除」s-clean 色')
  assert(stateOf('s_residue')?.className.includes('s-bad') && stateOf('s_residue').textContent === '未清完', 'residue 徽标「未清完」s-bad 色')
  assert(stateOf('s_failed')?.className.includes('s-bad') && stateOf('s_failed').textContent === '启动失败', 'failed 徽标「启动失败」s-bad 色')
  assert(row('s_residue').textContent.includes('还有 3 个文件被占用，没能删除'), 'residue 副文案照抄')
  assert(row('s_busy').textContent.includes('仍有程序在使用本次会话，暂未清除，请稍后重试（剩余 9 个文件）'), 'residue 优先显示主进程给的原因')
  assert(row('s_failed').textContent.includes('浏览器进程未能保持运行'), 'failed 副文案显示 session.error')
  assert(row('s_clean').textContent.includes('直连'), '会话副文案含网络方式')

  await click(buttonContains('关闭并清除', row('s_run')), '关闭并清除运行中的会话')
  await settle()
  assert(sessionsFake.calls.close.includes('s_run'), '关闭并清除调用 close(s_run)')
  await pushSnap(sessionsFake, sessionsFake.snapshot) // 触发同快照推送，行仍在

  // residue 重试失败 → 行内显示错误；重试期间只禁用该行按钮
  let rejectRetry
  sessionsFake.retryCleanup = (id) => new Promise((_resolve, reject) => { sessionsFake.calls.retryCleanup.push(id); rejectRetry = reject })
  await click(buttonContains('重试清除', row('s_residue')), 'residue 重试清除')
  await settle()
  const retryBtn = buttonContains('重试清除', row('s_residue'))
  assert(retryBtn.disabled, '进行中只禁用该行按钮')
  assert.equal(buttonContains('关闭并清除', row('s_run'))?.disabled, false, '其他行按钮不受影响')
  await act(async () => { rejectRetry(new Error("Error invoking remote method 'private-browser:retry-cleanup': Error: 文件仍被占用")) })
  await settle()
  assert(row('s_residue').querySelector('[data-pvb-session-error]')?.textContent.includes('文件仍被占用'), '重试失败就地显示在该行')
  assert(!host.textContent.includes('Error invoking'), '会话错误剥掉 IPC 前缀')
  sessionsFake.retryCleanup = async (id) => { sessionsFake.calls.retryCleanup.push(id) }
  await click(buttonContains('重试清除', row('s_residue')), 'residue 再次重试成功')
  await settle()
  assert.equal(sessionsFake.calls.retryCleanup.filter((id) => id === 's_residue').length, 2, '重试清除调用 retryCleanup(s_residue)')
  await unmount()

  /* ------------------------------------------------------- 9. recovery 顶部提示 + 折叠区文案 */
  console.log('[9] recovery 两种提示 + 「哪些痕迹清不掉」照抄 + 无绝对化承诺')
  const recFake = makePrivateBrowserFake(makeSnapshot({ patch: { recovery: { removed: 0, remaining: 2 } } }))
  api.privateBrowser = recFake
  await mount()
  await settle()
  const notice = host.querySelector('[data-pvb-notice]')
  assert(notice?.textContent.includes('上次异常退出留下 2 个会话还没清掉，相关窗口关闭后会自动重试。'), 'remaining>0 顶部提示照抄原型')

  await pushSnap(recFake, makeSnapshot({ patch: { recovery: { removed: 3, remaining: 0 } } }))
  assert(host.querySelector('[data-pvb-notice]')?.textContent.includes('已清除上次异常退出留下的 3 个会话'), 'remaining=0 且 removed>0 提示已清除')
  assert(host.textContent.includes('哪些痕迹清不掉'), '折叠区标题照抄原型')
  for (const line of ['你下载保存的文件会留在电脑上', '网站、网络运营商或代理服务商仍能看到各自经手的访问', 'Windows 可能保留 DNS 缓存和程序运行记录', '登录账号后，网站能认出你']) {
    assert(host.textContent.includes(line), `折叠区文案照抄：${line}`)
  }
  assert(!host.textContent.includes('绝对') && !host.textContent.includes('100%') && !host.textContent.includes('匿名'), '界面不出现「绝对无痕」「100% 匿名」式承诺')
  // 空会话列表
  await pushSnap(recFake, makeSnapshot())
  assert(host.textContent.includes('还没有打开过。这份列表在退出 AgentDeck 后清空。'), '空会话列表提示照抄原型')
  await unmount()

  /* ------------------------------------------------------- 11. 面板切换条 */
  console.log('[T] 无痕窗口|指纹环境：默认无痕、tab 与 initialPanel 互斥渲染、方向键、圆点')
  {
    const tabsFake = makePrivateBrowserFake(withManaged('ready'))
    api.privateBrowser = tabsFake
    await mount()
    await settle()
    assert(host.querySelector('[data-pvb-panel="incognito"]'), '默认停在无痕窗口面板')
    assert(host.querySelector('[data-pvb-engines]'), '无痕面板渲染内核区')
    assert(host.querySelector('[data-pvb-environments]') === null, '无痕面板没有指纹环境区')
    assert(host.querySelector('[data-pvb-tab="incognito"]')?.getAttribute('aria-selected') === 'true', '无痕 tab 选中')
    assert(host.querySelector('[data-pvb-tab="fingerprint"]')?.getAttribute('aria-selected') === 'false', '指纹 tab 未选中')
    assert(host.querySelector('[data-pvb-tab="fingerprint"]').textContent.includes('每个环境一套独立身份，可保留登录状态'), '指纹 tab 说明照抄')
    // 点指纹环境 tab：只渲染指纹面板
    await click(host.querySelector('[data-pvb-tab="fingerprint"]'), '点指纹环境 tab')
    assert(host.querySelector('[data-pvb-panel="fingerprint"]'), '切到指纹环境面板')
    assert(host.querySelector('[data-pvb-environments]'), '指纹面板渲染环境区')
    assert(host.querySelector('[data-pvb-engines]') === null, '指纹面板没有内核区')
    assert(host.querySelector('[data-pvb-network]') === null, '指纹面板没有无痕面板的网络区')
    // 左右方向键：焦点与选中一起走
    const tabOf = (id) => host.querySelector(`[data-pvb-tab="${id}"]`)
    await act(async () => { tabOf('fingerprint').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })) })
    await settle()
    assert(tabOf('incognito')?.getAttribute('aria-selected') === 'true', 'ArrowLeft 切回无痕窗口')
    assert(document.activeElement === tabOf('incognito'), '焦点跟到无痕窗口 tab')
    assert(host.querySelector('[data-pvb-engines]'), '无痕面板重新渲染')
    await act(async () => { tabOf('incognito').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })) })
    await settle()
    assert(tabOf('fingerprint')?.getAttribute('aria-selected') === 'true', 'ArrowRight 切到指纹环境')
    await click(tabOf('incognito'), '回到无痕窗口')
    // 圆点：无痕面板有 running 会话时出现在「无痕窗口」标题旁
    assert(host.querySelector('[data-pvb-tab="incognito"] .pvb-dot-live') === null, '没有 running 会话时无圆点')
    await pushSnap(tabsFake, withManaged('ready', { patch: { sessions: [sessionOf({ id: 's_live', state: 'running' })] } }))
    assert(host.querySelector('[data-pvb-tab="incognito"] .pvb-dot-live'), 'running 会话在无痕 tab 旁显示圆点')
    assert(host.querySelector('[data-pvb-session="s_live"]'), '会话行照常渲染')
    await pushSnap(tabsFake, withManaged('ready'))
    assert(host.querySelector('[data-pvb-tab="incognito"] .pvb-dot-live') === null, '会话关闭后圆点消失')
    await unmount()

    // initialPanel='fingerprint'：一进来就是指纹面板
    await mount({ initialPanel: 'fingerprint' })
    await settle()
    assert(host.querySelector('[data-pvb-panel="fingerprint"]'), 'initialPanel=fingerprint 停在指纹环境')
    assert(host.querySelector('[data-pvb-environments]'), 'initialPanel=fingerprint 渲染环境区')
    assert(host.querySelector('[data-pvb-engines]') === null, 'initialPanel=fingerprint 没有内核区')
    assert(host.querySelector('[data-pvb-tab="fingerprint"]')?.getAttribute('aria-selected') === 'true', 'initialPanel=fingerprint 的 tab 选中态')
    await unmount()
  }

  /* ------------------------------------------------------- 指纹环境 */
  console.log('[E] 指纹环境：内核下载、新建、编辑、打开、确认与错误')
  {
    const calls = []
    const kernel = (state, extra = {}) => ({ supported: true, state, version: '158.0.8127.107', downloadBytes: 209 * MB, ...extra })
    const env = (patch = {}) => ({ id: 'e1', name: '店铺甲', brand: 'edge', timezone: 'America/New_York', language: 'en-US', proxy: { mode: 'direct' }, keepData: true, seed: 1, createdAt: now, hasData: true, ...patch })
    const envFake = makePrivateBrowserFake(makeSnapshot())
    for (const name of ['createEnvironment', 'updateEnvironment', 'renewFingerprint', 'clearEnvironment', 'removeEnvironment', 'launchEnvironment', 'installEngine', 'cancelInstall', 'removeEngine', 'close', 'retryCleanup']) envFake[name] = async (...args) => { calls.push([name, ...args]) }
    api.privateBrowser = envFake
    await mount({ initialPanel: 'fingerprint' }); await settle()
    const section = () => host.querySelector('[data-pvb-environments]')
    const row = () => host.querySelector('[data-pvb-env="e1"]')
    const last = () => calls.at(-1)
    const select = (el, value) => act(async () => { Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new window.Event('change', { bubbles: true })) })
    const field = (label) => document.getElementById([...section().querySelectorAll('label')].find((node) => node.textContent === label).htmlFor)
    const submit = async () => { await act(async () => section().querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))); await settle() }
    assert(section().textContent.includes('源码还没有公开'), '下载前说明内核来源')
    await click(button('下载内核', section())); await settle()
    assert.deepEqual(last(), ['installEngine', 'fingerprint'])
    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('downloading', { receivedBytes: 50 * MB }) }))
    assert(section().textContent.includes('50 / 209 MB'))
    await click(button('取消', section())); await settle()
    assert.deepEqual(last(), ['cancelInstall', 'fingerprint'])

    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('ready') }))
    await click(buttonContains('新建环境', section()))
    assert(button('保存', section()).disabled, '没填名称不能保存')
    await setInput(field('名称'), ' 店铺甲 ')
    await select(field('时区'), 'America/New_York'); await select(field('语言'), 'en-US'); await select(field('网络'), 'custom')
    assert(button('保存', section()).disabled, '指定代理时必须填地址')
    await setInput(section().querySelector('[aria-label="代理地址"]'), 'socks5://127.0.0.1:1080')
    const create = envFake.createEnvironment
    envFake.createEnvironment = async () => { throw new Error("Error invoking remote method 'x': Error: 代理地址格式不对") }
    await submit()
    assert.equal(section().querySelector('[data-pvb-env-form-error]').textContent, '代理地址格式不对')
    envFake.createEnvironment = create
    await submit()
    assert.deepEqual(last(), ['createEnvironment', { name: '店铺甲', brand: 'chrome', timezone: 'America/New_York', language: 'en-US', proxy: { mode: 'custom', server: 'socks5://127.0.0.1:1080' }, keepData: true }])
    assert(section().querySelector('form') === null, '保存后收起表单')
    assert(!JSON.stringify({ ...localStorage }).includes('1080'), '代理地址不进 localStorage')

    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('absent'), environments: [env()] }))
    assert(button('打开', row()).disabled, '没有内核时不能打开')
    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('ready'), environments: [env()] }))
    for (const text of ['Edge', 'America/New_York', 'en-US', '直连', '保留数据']) assert(row().textContent.includes(text), text)
    await click(button('打开', row())); await settle()
    assert.deepEqual(last(), ['launchEnvironment', 'e1'])
    await click(button('编辑', row()))
    await click(section().querySelector('input[type="checkbox"]'))
    await submit()
    const count = calls.length
    assert(confirmHostEl.textContent.includes('立即清除'), '改为关闭即清除前先确认')
    await click(button('取消', confirmHostEl)); await settle()
    assert.equal(calls.length, count, '取消后不保存')
    await submit(); await click(button('清除并保存', confirmHostEl)); await settle()
    assert(last()[0] === 'updateEnvironment' && last()[2].keepData === false && !('seed' in last()[2]))
    for (const [label, confirmText, method] of [['换指纹', '换指纹', 'renewFingerprint'], ['清空数据', '清空', 'clearEnvironment'], ['删除', '删除', 'removeEnvironment']]) {
      await click(button(label, row())); await settle()
      assert(calls.at(-1)[0] !== method, label + ' 先确认')
      await click(button(confirmText, confirmHostEl)); await settle()
      assert.deepEqual(last(), [method, 'e1'])
    }
    const session = (state, extra = {}) => sessionOf({ id: 'e1', engineId: 'fingerprint', state, ...extra })
    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('ready'), environments: [env({ session: session('running') })] }))
    assert(row().textContent.includes('使用中') && button('编辑', row()).disabled && button('删除', row()).disabled, '使用中不能改')
    await click(button('关闭', row())); await settle()
    assert.deepEqual(last(), ['close', 'e1'])
    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('ready'), environments: [env({ session: session('residue', { error: '浏览器还没有完全退出' }) })] }))
    assert(row().textContent.includes('浏览器还没有完全退出'))
    await click(button('重试', row())); await settle()
    assert.deepEqual(last(), ['retryCleanup', 'e1'])
    await pushSnap(envFake, makeSnapshot({ fingerprint: kernel('ready'), environmentsError: '列表读取失败' }))
    assert(buttonContains('新建环境', section()).disabled && section().textContent.includes('列表读取失败'))
    assert(!/绝对|100%/.test(section().textContent))
    await unmount()
  }

  /* ------------------------------------------------------- 10. 卸载退订 */
  console.log('[10] 卸载时退订 onUpdated')
  const unsubFake = makePrivateBrowserFake(makeSnapshot())
  api.privateBrowser = unsubFake
  await mount()
  await settle()
  assert.equal(unsubFake.unsubscribed, 0, '挂载期间保持订阅')
  await unmount()
  assert.equal(unsubFake.unsubscribed, 1, '卸载时退订 onUpdated')

  console.log('UI PRIVATE BROWSER SMOKE PASSED')
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot.render(null))
  await act(async () => confirmRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
ui.toast.clear()
console.log('done')
process.exit(0)

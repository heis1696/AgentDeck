// 独立网页窗口「加入任务草稿」回填专项（YOU-1477 第8/9阶段，renderer 数据接线）。
// 真实 hook/组件 + 假桥（scripts/fixtures/ui-preview-material/）：
//   A. useWebPreviewMaterial：单订阅/释放、无效载荷、任务不存在、空草稿、已有草稿追加、
//      浏览历史中不丢浏览位置、busy、切任务不串、会议根 id、不抢导航、不进发送历史；
//   B. 四个 openWebPreview 入口的调用参数：ChatResources（含无上下文/空 taskId 兜底）、
//      WorkspacePreview、SideDock 内 EmbeddedWebPane 与 SnippetPreview——根 id 与
//      TaskComposer 的草稿槽一致，无根 id 保持一参调用（主进程手动复制兜底）。
// 运行：node scripts/smoke-ui-preview-material.mjs（jsdom 为既有 devDependency）。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')

/* ------------------------------------------------------------- jsdom 环境 */

const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom

globalThis.window = window
globalThis.document = window.document
globalThis.HTMLElement = window.HTMLElement
globalThis.HTMLTextAreaElement = window.HTMLTextAreaElement
globalThis.HTMLInputElement = window.HTMLInputElement
globalThis.HTMLButtonElement = window.HTMLButtonElement
globalThis.HTMLIFrameElement = window.HTMLIFrameElement
globalThis.Node = window.Node
globalThis.Element = window.Element
globalThis.Event = window.Event
globalThis.MouseEvent = window.MouseEvent
globalThis.KeyboardEvent = window.KeyboardEvent
globalThis.FocusEvent = window.FocusEvent
globalThis.MessageEvent = window.MessageEvent
globalThis.CustomEvent = window.CustomEvent
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.localStorage = window.localStorage
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch { /* Node 自带 navigator 只读时忽略 */ }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// App 主题跟随用（jsdom 没有 matchMedia）
window.matchMedia = (query) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
// jsdom 没有排版：浮层首焦点可见性判据打桩为「有一个矩形」
window.Element.prototype.getClientRects = function () { return [{ x: 0, y: 0, width: 120, height: 20, top: 0, left: 0, right: 120, bottom: 20 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

/* ----------------------------------------------------------------- 打包夹具 */

const outfile = path.join(root, 'out', 'smoke-ui-preview-material.cjs')
const shikiStub = path.join(root, 'scripts', 'fixtures', 'shiki-stub.ts')
await build({
  entryPoints: [path.join(root, 'scripts', 'fixtures', 'ui-preview-material', 'harness.tsx')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [
    { name: 'stub-shiki', setup(builder) { builder.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: shikiStub })) } }
  ]
})

const {
  act, createRoot, ui, useWebPreviewMaterial, patchTaskDraft, resetTaskDrafts, taskDraftSlot,
  ChatLink, ChatResources, WorkspacePreview, SideDock, ToastHost,
  emitWebPreviewMaterial, getPreviewMaterialBridge, h, MaterialHost
} = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------------ 断言器 */

let failures = 0
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) { failures++; process.exitCode = 1 }
}
const section = (title) => console.log(`\n── ${title}`)

const bridge = getPreviewMaterialBridge()
const container = window.document.getElementById('app')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const byQuery = (selector) => container.querySelector(selector)
const click = (node, init = {}) => act(async () => {
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
  await sleep(10)
})
const clearToasts = async () => { await act(async () => { ui.toast.clear(); await sleep(10) }) }
/** 指定类别 toast 的文本集合（toast-success / toast-warn / toast-error / toast-info） */
const toastTexts = (kind) => [...container.querySelectorAll(`.toast-${kind} .toast-text`)].map((node) => node.textContent ?? '')

const CATALOG = [
  { id: 't-root', title: '根任务·回归测试' },
  { id: 't-child', title: '子任务', parentTaskId: 't-root' },
  { id: 't-b', title: '另一任务B' },
  { id: 'meeting:m1', title: '评审会议', viewRootId: 'meeting:m1' }
]
const TASKS = [
  { id: 't-root', title: '根任务·回归测试', status: 'done', workdir: 'D:/demo', eventCount: 0, createdAt: 0, prompt: '', backend: 'zcode' },
  { id: 't-child', title: '子任务', parentTaskId: 't-root', status: 'done', workdir: 'D:/demo', eventCount: 0, createdAt: 0, prompt: '', backend: 'zcode' }
]

let reactRoot = null
async function mountScene(node) {
  bridge.reset()
  ui.reset()
  resetTaskDrafts()
  ui.setTasks(CATALOG)
  await act(async () => { reactRoot = createRoot(container); reactRoot.render(h('div', null, h(ToastHost), node)) })
  await act(async () => { await sleep(20) })
}
async function unmountScene() {
  await act(async () => { reactRoot?.unmount(); reactRoot = null })
  await sleep(10)
}
/** 最近一次 openWebPreview 调用记录 */
const lastCall = () => bridge.calls[bridge.calls.length - 1] ?? null

/* ============================================================ A. hook 场景 */

section('无效载荷：不落槽、error toast（null / 缺 rootId / 空 prompt / 类型不对）')
{
  await mountScene(h(MaterialHost))
  ok(bridge.listenerCount() === 1, 'hook 挂载后恰好单订阅')
  await clearToasts()
  await act(async () => {
    emitWebPreviewMaterial(null)
    emitWebPreviewMaterial({ rootId: '', prompt: 'x' })
    emitWebPreviewMaterial({ rootId: 't-root', prompt: '   ' })
    emitWebPreviewMaterial({ rootId: 't-root', prompt: 42 })
    await sleep(10)
  })
  ok(taskDraftSlot('t-root').prompt === '', '无效载荷不写入草稿槽')
  ok(toastTexts('error').some((text) => text.includes('格式异常')), '载荷异常给出 error toast')
  await unmountScene()
}

section('有效载荷 → 空草稿：按 rootId 落槽，promptRevision 前进，不进发送历史，不抢导航')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  const before = ui.getState().activeId
  await act(async () => { emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料A\n路径 http://127.0.0.1:1/a' }); await sleep(10) })
  const slot = taskDraftSlot('t-root')
  ok(slot.prompt === '资料A\n路径 http://127.0.0.1:1/a', '资料原文追加进根任务草稿槽')
  ok(slot.promptRevision === 1, 'promptRevision 递增（composer 的发送清空判定依赖它）')
  ok(slot.history.length === 0 && slot.historyIndex === -1, '不进发送历史')
  ok(ui.getState().activeId === before, '不抢导航：activeId 不变')
  ok(toastTexts('success').some((text) => text.includes('已加入任务「根任务·回归测试」的草稿')), 'toast 说明归属任务')
  await unmountScene()
}

section('已有草稿：换行追加不覆盖原文')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => { patchTaskDraft('t-root', { prompt: '我的草稿  \n' }); emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料B' }); await sleep(10) })
  ok(taskDraftSlot('t-root').prompt === '我的草稿  \n资料B', '草稿 = 原文 + 换行 + 资料')
  ok(toastTexts('success').some((text) => text.includes('已追加到任务「根任务·回归测试」的未发送草稿')), '追加场景 toast 区分「追加」')
  await unmountScene()
}

section('浏览历史中：不丢浏览位置与原文，资料落回浏览前的草稿')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => {
    patchTaskDraft('t-root', { history: ['历史1', '历史2'], historyIndex: 0, prompt: '历史1', browseDraft: '我的草稿' })
    emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料C' })
    await sleep(10)
  })
  const slot = taskDraftSlot('t-root')
  ok(slot.historyIndex === 0 && slot.prompt === '历史1', '浏览位置与当前显示的历史条目不动')
  ok(slot.browseDraft === '我的草稿\n资料C', '资料追加进浏览前的草稿（browseDraft）')
  ok(slot.history.length === 2, '历史条目不丢')
  await act(async () => { patchTaskDraft('t-root', { historyIndex: -1, prompt: taskDraftSlot('t-root').browseDraft }); await sleep(10) })
  ok(taskDraftSlot('t-root').prompt === '我的草稿\n资料C', '翻回最新后草稿 = 原文 + 资料')
  await unmountScene()
}

section('busy（任务执行中）：仍追加进草稿，toast 说明仍需手动发送')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => { patchTaskDraft('t-root', { prompt: '', busy: true }); emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料D' }); await sleep(10) })
  ok(taskDraftSlot('t-root').prompt === '资料D', 'busy 下资料仍进草稿')
  ok(toastTexts('info').some((text) => text.includes('执行中') && text.includes('根任务·回归测试')), 'busy 场景 toast 点名任务并说明')
  await act(async () => { patchTaskDraft('t-root', { busy: false }); await sleep(5) })
  await unmountScene()
}

section('任务不存在：不建槽、warn toast 指引手动复制')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => { emitWebPreviewMaterial({ rootId: 't-gone', prompt: '孤儿资料' }); await sleep(10) })
  ok(taskDraftSlot('t-gone').prompt === '', '不存在的任务不落槽')
  ok(toastTexts('warn').some((text) => text.includes('原任务已不存在')), 'warn toast 说明结果')
  await unmountScene()
}

section('确认前切任务：资料只落到原任务，不串到当前任务（不抢导航）')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => { ui.openTask('t-b'); await sleep(10) })
  ok(ui.getState().activeId === 't-b', '当前界面已切到任务 B')
  await act(async () => { emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料E' }); await sleep(10) })
  ok(taskDraftSlot('t-root').prompt === '资料E', '资料仍归原任务 A 的草稿')
  ok(taskDraftSlot('t-b').prompt === '', '当前任务 B 的草稿不受影响')
  ok(ui.getState().activeId === 't-b', '不抢导航：停留在任务 B')
  await unmountScene()
}

section('订阅释放：卸载后取消监听，迟到的载荷不再写槽')
{
  await mountScene(h(MaterialHost))
  await act(async () => { emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料E' }); await sleep(5) })
  await unmountScene()
  ok(bridge.listenerCount() === 0, '卸载后监听已移除')
  ok(bridge.unsubscribeCount() === 1, 'unsubscribe 恰好调用一次')
  await act(async () => { emitWebPreviewMaterial({ rootId: 't-root', prompt: '资料F' }); await sleep(5) })
  ok(taskDraftSlot('t-root').prompt === '资料E', '释放后的迟到载荷不写槽')
}

section('会议根 id：按会议页签的 rootId 归属')
{
  await mountScene(h(MaterialHost))
  await clearToasts()
  await act(async () => { emitWebPreviewMaterial({ rootId: 'meeting:m1', prompt: '会议资料' }); await sleep(10) })
  ok(taskDraftSlot('meeting:m1').prompt === '会议资料', '会议根 id 落自己的槽')
  ok(toastTexts('success').some((text) => text.includes('评审会议')), 'toast 按会议标题说明归属')
  await unmountScene()
}

/* ===================================================== B. 入口调用参数 */

section('ChatResources（任务上下文）：Alt 点击独立窗 → openWebPreview(url, 根任务 id)')
{
  await mountScene(h(ChatResources, { taskId: 't-child', workdir: '', dockRootId: 't-root' }, h(ChatLink, { href: 'https://docs.example.com/guide' })))
  const button = byQuery('button.chat-resource.is-web')
  ok(!!button, '网页资源链接已渲染')
  await click(button, { altKey: true })
  ok(lastCall()?.url === 'https://docs.example.com/guide' && lastCall()?.rootId === 't-root' && lastCall()?.argc === 2,
    `独立窗带上原任务根 id（实际 ${JSON.stringify(lastCall())}）`)
  await unmountScene()
}

section('ChatResources（无任务上下文 / 空 taskId）：保持一参调用（主进程手动复制兜底）')
{
  await mountScene(h('div', null, h(ChatLink, { href: 'https://docs.example.com/bare' })))
  await click(byQuery('button.chat-resource.is-web'))
  ok(lastCall()?.url === 'https://docs.example.com/bare' && lastCall()?.argc === 1 && lastCall()?.rootId === undefined,
    '无上下文：一参调用（实际 ' + JSON.stringify(lastCall()) + '）')
  await unmountScene()

  await mountScene(h(ChatResources, { taskId: '', workdir: '', dockRootId: '' }, h(ChatLink, { href: 'https://docs.example.com/anonymous' })))
  await click(byQuery('button.chat-resource.is-web'), { altKey: true })
  ok(lastCall()?.url === 'https://docs.example.com/anonymous' && lastCall()?.argc === 1 && lastCall()?.rootId === undefined,
    '空 taskId（Markdown 预览缺归属）：一参调用（实际 ' + JSON.stringify(lastCall()) + '）')
  await unmountScene()
}

section('WorkspacePreview：HTML 静态预览独立窗 → openWebPreview(meta.url, 根任务 id)')
{
  await mountScene(h(WorkspacePreview, { workdir: 'D:/demo', path: 'x.html', taskId: 't-child' }))
  await act(async () => { await sleep(40) })
  const button = byQuery('button[aria-label="独立窗口打开"]')
  ok(!!button, 'HTML 预览出现独立窗按钮')
  await click(button)
  ok(lastCall()?.url === 'http://127.0.0.1:41739/w/x.html' && lastCall()?.rootId === 't-root' && lastCall()?.argc === 2,
    `预览弹窗带原任务根 id（实际 ${JSON.stringify(lastCall())}）`)
  await unmountScene()

  await mountScene(h(WorkspacePreview, { workdir: 'D:/demo', path: 'x.html' }))
  await act(async () => { await sleep(40) })
  await click(byQuery('button[aria-label="独立窗口打开"]'))
  ok(lastCall()?.argc === 1 && lastCall()?.rootId === undefined, '无 taskId 归属：保持一参调用')
  await unmountScene()
}

section('SideDock · EmbeddedWebPane / SnippetPreview：页签 payload.taskId 解析出根 id')
{
  await mountScene(h(SideDock, { taskId: 't-root', tasks: TASKS, onOpen: () => {} }))
  await act(async () => {
    ui.dock.open({ id: 'web:d1', kind: 'web', title: '示例页', payload: { taskId: 't-child', url: 'https://docs.example.com/deep' } }, { rootId: 't-root' })
    await sleep(10)
  })
  await click(byQuery('button[aria-label="在独立网页窗口打开（绕过站点 iframe 限制）"]'))
  ok(lastCall()?.url === 'https://docs.example.com/deep' && lastCall()?.rootId === 't-root' && lastCall()?.argc === 2,
    `内嵌网页弹窗带根 id（实际 ${JSON.stringify(lastCall())}）`)

  await act(async () => {
    ui.dock.open({ id: 'snippet:s1', kind: 'snippet', title: 'demo.html', payload: { taskId: 't-child', file: 'demo.html', code: '<p>hi</p>', lang: 'html' } }, { rootId: 't-root' })
    await sleep(60)
  })
  const snippetButton = [...container.querySelectorAll('button[aria-label="独立窗口打开"]')].pop()
  ok(!!snippetButton, '沙箱就绪后片段预览出现独立窗按钮')
  await click(snippetButton)
  ok(lastCall()?.url === 'http://127.0.0.1:41739/s/sandbox.html' && lastCall()?.rootId === 't-root' && lastCall()?.argc === 2,
    `沙箱片段弹窗带根 id（实际 ${JSON.stringify(lastCall())}）`)

  await act(async () => {
    ui.dock.open({ id: 'web:d2', kind: 'web', title: '匿名页', payload: { taskId: '', url: 'https://docs.example.com/anonymous' } }, { rootId: 't-root' })
    await sleep(10)
  })
  await click(byQuery('button[aria-label="在独立网页窗口打开（绕过站点 iframe 限制）"]'))
  ok(lastCall()?.argc === 1 && lastCall()?.rootId === undefined, 'payload 无归属任务：保持一参调用')
  await unmountScene()
}

section('闭环：入口捕获的根 id 与回填槽位一致（弹窗 → 确认 → 草稿）')
{
  await mountScene(h(MaterialHost, null, h(ChatResources, { taskId: 't-child', workdir: '', dockRootId: 't-root' }, h(ChatLink, { href: 'https://docs.example.com/loop' }))))
  await click(byQuery('button.chat-resource.is-web'), { altKey: true })
  const captured = lastCall()?.rootId
  ok(captured === 't-root', '入口捕获根 id')
  await act(async () => { emitWebPreviewMaterial({ rootId: captured, prompt: '闭环资料' }); await sleep(10) })
  ok(taskDraftSlot('t-root').prompt === '闭环资料', '回填落在同一根任务草稿槽（子任务上下文不串）')
  ok(taskDraftSlot('t-child').prompt === '', '子任务自己的槽不受影响')
  await unmountScene()
}

console.log(`\n${failures ? '✗' : '✓'} smoke-ui-preview-material 完成，失败 ${failures} 项`)
window.close()
process.exit(failures ? 1 : 0)

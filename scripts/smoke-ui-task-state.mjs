// 任务状态隔离回归（真实 React DOM + jsdom + 假桥，渲染真实 <App/>）：
// 覆盖「A 任务的追问草稿与历史在切到 B 后仍然可见」以及同源的串味面：
//   1. 草稿/历史：A→B→A 各自取回自己的草稿与历史（不是靠重挂载丢草稿）；
//   2. 忙态：A 的追问还在途时切到 B，B 不被禁用；回到 A 仍在途；A 的响应在 B 的界面上结算也不改 B；
//   3. 重命名：在 A 上编辑标题时切走，编辑框被取消、不落库、也不改到 B 的标题上；B 自己的重命名照常生效；
//   4. 浮层：ℹ 弹层 / 命令菜单 / 目标浮窗与目标芯片都不跟到 B；回到 A 不自行重开，但草稿与芯片各自回来；
//   4b. 队员浮窗：首次点击打开、二次点击同一个触发器关闭、Escape 关闭并把焦点还给触发器、打开时切任务不跟过去；
//   5. 旧异步响应：A 的 events 快照晚于切任务落地，不得渲染成 B 的回合；切任务当帧也不显示上一个任务的回合；
//   6. 异步上报的面板数据：A 的目标读取很慢时不挂到 B 头上；
//   7. 执行拓扑左树：转接/接力谱系不再触发自动展开，手动开合偏好切视图重挂载后保留（存交互中心）；
//   8. 输入框自适应高度：切视图回来（重挂载）按草稿重量，挂载后宽度变化（抽屉/分栏）重新测量；
//   9. 待发送追问托盘：运行中 Enter 入队 / Ctrl+Enter 立即发送 / 托盘内联编辑·移除·清空，
//      编辑态与队列都按任务隔离（切到 B 不串味），failed 暂停态显示暂停原因且可手动补发。
// 运行：node scripts/smoke-ui-task-state.mjs（jsdom 为既有 devDependency）。
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { JSDOM } from 'jsdom'
import fs from 'node:fs'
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
globalThis.Node = window.Node
globalThis.Element = window.Element
globalThis.Event = window.Event
globalThis.MouseEvent = window.MouseEvent
globalThis.KeyboardEvent = window.KeyboardEvent
globalThis.FocusEvent = window.FocusEvent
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
// jsdom 没实现 scrollIntoView / scrollTo（回合导航与菜单高亮用）：桩成空操作，生产代码不改
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
// jsdom 没有 ResizeObserver（ℹ 弹层几何与回合索引用它量尺寸）：桩成空观察者，生产代码不改
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub

/* ----------------------------------------------------------------- 打包夹具 */

const outfile = path.join(root, 'out', 'smoke-ui-task-state.cjs')
const shikiStub = path.join(root, 'scripts', 'fixtures', 'shiki-stub.ts')
await build({
  entryPoints: [path.join(root, 'scripts', 'fixtures', 'ui-task-state-harness.tsx')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'],
  plugins: [
    { name: 'stub-shiki', setup(build) { build.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: shikiStub })) } }
  ]
})

const { act, createElement, createRoot, App, ui, getTaskStateBridge, resetTaskDrafts, taskDraftSlot, ScopedStateProbe, scopedProbe } = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------------ 断言器 */

let failures = 0
const ok = (condition, label) => {
  console.log(`  ${condition ? '✓' : '✗'} ${label}`)
  if (!condition) { failures++; process.exitCode = 1 }
}
const section = (title) => console.log(`\n── ${title}`)

const bridge = getTaskStateBridge()
const container = window.document.getElementById('app')
const active = () => window.document.activeElement
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const byQuery = (selector) => container.querySelector(selector)

/** A 有真实回合；B 故意留空 prompt——buildTurns 在无事件且无 prompt 时才是 0 回合，泄漏判据因此是硬的 */
const A_EVENTS = [
  { seq: 1, ts: 1_700_000_000_000, kind: 'user', text: 'A-用户问题' },
  { seq: 2, ts: 1_700_000_000_001, kind: 'text', text: 'A-回答文本' }
]

let reactRoot = null
async function mount(status = 'done', workers = [], beforeRender) {
  bridge.reset()
  resetTaskDrafts()
  window.localStorage.clear()
  bridge.seedTask({ id: 'taskA', title: '任务A', prompt: 'A 的原始指令', status })
  bridge.seedTask({ id: 'taskB', title: '任务B', prompt: '' })
  workers.forEach((status, index) => {
    const worker = bridge.seedTask({ id: `worker-${index}`, title: `Worker ${index}`, status })
    worker.parentTaskId = 'taskA'
    worker.workerIndex = index
    worker.parked = status === 'queued' && index === 0
  })
  bridge.setEvents('taskA', A_EVENTS)
  beforeRender?.()
  await act(async () => { reactRoot = createRoot(container); reactRoot.render(createElement(App)) })
  await act(async () => { await sleep(30) })
}
async function unmount() {
  if (reactRoot) await act(async () => { reactRoot.unmount(); reactRoot = null })
  ui.reset()
}
async function openTask(id) {
  await act(async () => { ui.openTask(id); await sleep(20) })
}
const followBox = () => byQuery('.followup textarea')
const sendButton = () => [...container.querySelectorAll('.followup-row button')].find((node) => node.textContent.trim() === '发送')
const sendingHint = () => byQuery('.followup-hint .is-live')
const logTabCount = () => container.querySelectorAll('.wb-stage-body .turn').length || null
const panel = () => byQuery('.wb-stage-body')
const titleText = () => byQuery('.task-title-text')?.textContent ?? null
const drawerTrigger = (label) => [...container.querySelectorAll('.wb-drawer-pill')].find((node) => node.textContent.includes(label)) ?? null
const propsDrawer = () => byQuery('#wb-right-drawer')
const skillMenu = () => byQuery('.skill-menu')
const goalDock = () => byQuery('.wb-goal-dock')
const renameInput = () => byQuery('.title-edit-input')
const workflowSelect = () => byQuery('.meta-workflow')

const typeInto = (node, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await sleep(10)
})
const typeIntoInput = (node, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await sleep(10)
})
const changeValue = (node, value) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set
  setter.call(node, value)
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
  await sleep(10)
})
const click = (node) => act(async () => {
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await sleep(10)
})
/** 真实用户路径：先聚焦触发器再点开浮层（浮层的「关闭后归还焦点」据此记录触发元素） */
const focus = (node) => act(async () => { node.focus(); await sleep(10) })
const keyOn = (node, key, init = {}) => act(async () => {
  node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  await sleep(10)
})
/** 断言存在再点：回归重现时后续用例不会被 null.dispatchEvent 打断，整份报告能跑完 */
const clickIfPresent = async (node, label) => {
  ok(!!node, label)
  if (node) await click(node)
  return !!node
}

/* ---------------------------------------- 1. 草稿与历史：A→B→A 各自取回自己的 */

section('追问草稿按任务隔离：A→B→A 各自取回（不是靠重挂载丢草稿）')
{
  await mount()
  await openTask('taskA')
  await typeInto(followBox(), 'A 的草稿')
  ok(followBox().value === 'A 的草稿', 'A 的追问框留下草稿')

  await openTask('taskB')
  ok(followBox().value === '', '切到 B：A 的草稿不再可见（修复前会原样留着）')
  await typeInto(followBox(), 'B 的草稿')

  await openTask('taskA')
  ok(followBox().value === 'A 的草稿', '回到 A：取回 A 自己的草稿')
  await openTask('taskB')
  ok(followBox().value === 'B 的草稿', '再回 B：取回 B 自己的草稿')
  ok(taskDraftSlot('taskA').prompt === 'A 的草稿' && taskDraftSlot('taskB').prompt === 'B 的草稿', '两个任务各存一份草稿（会话内存，未做持久化）')
  await unmount()
}

section('追问历史按任务隔离：B 的 ↑ 翻不出 A 的历史，A 的 ↑ 取回自己的')
{
  await mount()
  await openTask('taskA')
  await typeInto(followBox(), 'A 的历史条目')
  await keyOn(followBox(), 'Enter')
  ok(bridge.calls.followUp.length === 1 && bridge.calls.followUp[0].taskId === 'taskA', 'A 的追问发给了 A')
  ok(bridge.calls.followUp[0].opts?.wait === false, 'A 的追问传 wait:false（回合开跑即返回，不锁整轮与清空）')
  ok((window.localStorage.getItem('agentdeck:followup-history:taskA') ?? '').includes('A 的历史条目'), '发送成功入栈到 A 自己的历史（localStorage 键未变）')
  ok(followBox().value === '', '发送后清空输入框')

  await openTask('taskB')
  await keyOn(followBox(), 'ArrowUp')
  ok(followBox().value === '', 'B 的空框按 ↑ 不会翻出 A 的历史（修复前会翻出来）')
  ok((window.localStorage.getItem('agentdeck:followup-history:taskB') ?? '') === '', 'B 没有自己的历史记录')

  await openTask('taskA')
  await keyOn(followBox(), 'ArrowUp')
  ok(followBox().value === 'A 的历史条目', '回到 A：↑ 取回 A 自己的历史')
  await unmount()
}

/* ------------------------------------------------ 2. busy：在途状态不串任务 */

section('忙碌状态按任务隔离：A 在途时切到 B，B 不跟着禁用')
{
  await mount()
  bridge.holdFollowUps = true
  await openTask('taskA')
  await typeInto(followBox(), '在途消息')
  await keyOn(followBox(), 'Enter')
  ok(bridge.calls.followUp.length === 1, 'A 的追问已发出（响应挂起，仍在途）')
  ok(sendButton()?.disabled === true && !!sendingHint(), 'A 在途：发送按钮禁用 + 显示「执行中」')
  ok(taskDraftSlot('taskA').busy === true, 'A 的槽位记为在途')

  await openTask('taskB')
  await typeInto(followBox(), 'B 的草稿')
  ok(sendButton()?.disabled === false, 'B 不受 A 在途影响：有自己的草稿就能发送（修复前被 A 的 busy 禁用）')
  ok(!sendingHint(), 'B 不显示「执行中」')
  ok(taskDraftSlot('taskB').busy === false, 'B 的槽位不在途')

  await openTask('taskA')
  ok(sendButton()?.disabled === true && !!sendingHint(), '回到 A：A 自己的在途状态仍在（per-task busy，不是一刀切清零）')

  await openTask('taskB')
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(20) })
  ok(taskDraftSlot('taskA').busy === false, 'A 的响应结算：A 的 busy 清掉')
  ok(sendButton()?.disabled === false && !sendingHint(), 'A 的响应落在 B 的界面上，不改 B 的忙碌状态')
  ok(followBox().value === 'B 的草稿', 'B 的草稿也没被 A 的响应清掉')

  // 失败响应同样只作用于出发任务
  bridge.holdFollowUps = true
  await openTask('taskA')
  await typeInto(followBox(), '会失败的消息')
  await keyOn(followBox(), 'Enter')
  await openTask('taskB')
  await act(async () => { bridge.settleFollowUps({ ok: false, error: '追问失败（烟测）' }); await sleep(20) })
  ok(sendButton()?.disabled === false && followBox().value === 'B 的草稿', 'A 的失败响应不影响 B（B 的输入与按钮状态都不变）')
  ok(!container.textContent.includes('追问失败（烟测）') || !!byQuery('.toast'), '失败提示走全局 toast，不写进 B 的追问区')
  await openTask('taskA')
  ok(followBox().value === '会失败的消息', '拒绝追问后原任务仍保留完整草稿')
  ok(!taskDraftSlot('taskA').history.includes('会失败的消息'), '未受理的追问不写入已发送历史')
  await keyOn(followBox(), 'Enter')
  await typeInto(followBox(), '发送期间的新草稿')
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(20) })
  ok(followBox().value === '发送期间的新草稿', '成功响应不会擦除在途期间的新编辑')
  await keyOn(followBox(), 'Enter')
  await typeInto(followBox(), '中间编辑')
  await typeInto(followBox(), '发送期间的新草稿')
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(20) })
  ok(followBox().value === '发送期间的新草稿', '编辑后回到相同文本仍是新草稿，不被旧响应清空')
  await unmount()
}

/* --------------- 9. 待发送追问托盘：双发送、内联编辑、移除/清空与任务隔离 --------------- */

const pendingTray = () => byQuery('.wb-pending-tray')
const trayItems = () => [...container.querySelectorAll('.wb-pending-item')]
const trayStatus = () => byQuery('.wb-pending-status')?.textContent ?? ''
const sendLaterBtn = () => [...container.querySelectorAll('.followup-row button')].find((node) => node.textContent.includes('完成后发送'))
const sendNowBtn = () => [...container.querySelectorAll('.followup-row button')].find((node) => node.textContent.includes('停止并发送'))
const traySendButtons = () => [...container.querySelectorAll('.wb-pending-send-now')]
const trayEditBtn = () => [...container.querySelectorAll('.wb-pending-icon-btn')].find((node) => node.getAttribute('aria-label') === '编辑待发送内容')
const trayRemoveBtn = () => [...container.querySelectorAll('.wb-pending-icon-btn')].find((node) => node.getAttribute('aria-label') === '移除这条待发送')
const trayEditBox = () => byQuery('.wb-pending-edit textarea')
const queuedCountOf = (taskId) => (bridge.store.tasks.find((task) => task.id === taskId)?.pendingFollowUps ?? []).length

section('待发送托盘：运行中 Enter 入队、Ctrl+Enter 立即发送、托盘编辑/单发/移除/清空全链路')
{
  await mount('running', ['queued', 'queued', 'running'])
  await openTask('taskA')
  await typeInto(followBox(), '等待本轮结束后的追问')
  ok(sendingHint()?.textContent?.trim() === '执行中', '运行中 .followup-hint .is-live 仍精确显示「执行中」（快捷键提示不污染该节点）')
  ok(!!byQuery('.wb-compose-running-tip'), '运行中快捷键提示挂在 .is-live 的兄弟 span 上')
  ok((followBox().placeholder ?? '').includes('执行中也可输入追问') && (followBox().placeholder ?? '').includes('Ctrl+Enter 停止并发送'), '运行中 placeholder 声明双发送入口')
  ok(sendLaterBtn()?.disabled === false, '运行中「完成后发送」可用（旧契约的禁用已放开）')
  ok(sendNowBtn()?.disabled === false, '有 sessionId 时运行中「立即发送」可用')
  const states = byQuery('.wb-topo-stats')?.title ?? ''
  ok(states.includes('1 执行中') && states.includes('1 排队') && states.includes('1 等待启动'), 'Worker summary distinguishes running, queued and parked')

  await keyOn(followBox(), 'Enter')
  ok(bridge.calls.enqueueFollowUp.length === 1 && bridge.calls.enqueueFollowUp[0].taskId === 'taskA', 'Enter 把运行中的追问加入待发送队列')
  ok(bridge.calls.followUp.length === 0 && followBox().value === '', '运行中 Enter 不走旧直发且加入后清空输入框')
  ok(!!pendingTray() && trayItems().length === 1 && pendingTray().textContent.includes('等待本轮结束后的追问'), '待发送托盘出现并显示刚加入的条目')
  ok(byQuery('.wb-pending-count')?.textContent === '1' && trayStatus() === '当前回合完成后自动按序发送', '托盘头部数量徽章与自动发送说明就位')

  await typeInto(followBox(), '第二条待发送')
  await keyOn(followBox(), 'Enter')
  ok(bridge.calls.enqueueFollowUp.length === 2 && trayItems().length === 2, '第二条追问也按 FIFO 入队')

  await typeInto(followBox(), '插队的紧急追问')
  await keyOn(followBox(), 'Enter', { ctrlKey: true })
  ok(bridge.calls.sendFollowUpNow.length === 1 && bridge.calls.sendFollowUpNow[0].input.content === '插队的紧急追问', 'Ctrl+Enter 立即发送直发输入框正文')
  ok(followBox().value === '' && queuedCountOf('taskA') === 2, '立即发送后清空输入框且不触碰已有队列')
  ok(container.textContent.includes('已中断当前回合'), '立即发送给出「已中断当前回合」轻提示')

  await click(traySendButtons()[0])
  ok(bridge.calls.sendFollowUpNow.length === 2 && !!bridge.calls.sendFollowUpNow[1].input.itemId, '托盘「立即发送」按 itemId 直发指定条目')
  ok(queuedCountOf('taskA') === 1 && trayItems().length === 1, '发送后的条目移出队列')

  await click(trayEditBtn())
  ok(!!trayEditBox() && trayEditBox().value === '第二条待发送', '内联编辑打开并带出原文')
  await typeInto(trayEditBox(), '第二条（已修订）')
  await keyOn(trayEditBox(), 'Enter')
  await act(async () => { await sleep(20) })
  ok(bridge.calls.updatePendingFollowUp.length === 1 && bridge.calls.updatePendingFollowUp[0].content === '第二条（已修订）', 'Enter 保存内联编辑')
  ok(!trayEditBox() && pendingTray().textContent.includes('第二条（已修订）'), '保存成功关闭编辑态且托盘正文已更新')

  await click(trayEditBtn())
  await typeInto(trayEditBox(), '改到一半又后悔')
  await keyOn(trayEditBox(), 'Escape')
  ok(!trayEditBox() && !pendingTray().textContent.includes('改到一半又后悔'), 'Escape 取消编辑且不落库')

  // 切任务不串味：A 的编辑态打开时切到 B，编辑态与队列都不跟过去
  await click(trayEditBtn())
  ok(!!trayEditBox(), '重新打开 A 的内联编辑（切任务用例前置）')
  await openTask('taskB')
  ok(!trayEditBox() && !pendingTray(), '切到 B：A 的编辑态作废、A 的队列不可见')
  ok(queuedCountOf('taskB') === 0, 'B 自己没有待发送队列')
  await openTask('taskA')
  ok(!!pendingTray() && trayItems().length === 1 && !trayEditBox(), '回到 A：队列还在（编辑态按瞬态会话作废，不自行重开）')

  await click(trayRemoveBtn())
  ok(queuedCountOf('taskA') === 0 && !pendingTray(), '单条移除后队列清空、托盘整体消失')

  await typeInto(followBox(), '最后一条')
  await keyOn(followBox(), 'Enter')
  ok(!!pendingTray(), '再入队一条（清空用例前置）')
  await click(byQuery('.wb-pending-clear'))
  await act(async () => { await sleep(20) })
  ok(bridge.calls.removePendingFollowUp.length === 2 && queuedCountOf('taskA') === 0 && !pendingTray(), '「清空」一次移除全部待发送')
  await unmount()
}

section('待发送托盘：排队中只入队不打断，终态 failed 显示暂停原因并允许手动补发')
{
  await mount('queued')
  await openTask('taskA')
  ok((followBox().placeholder ?? '').includes('排队中也可预先输入追问'), '排队中 placeholder 提示预输入')
  ok(sendNowBtn() === undefined, '排队中不渲染「立即发送」按钮')
  await typeInto(followBox(), '排队期间的预输入')
  ok(sendLaterBtn()?.disabled === false, '排队中有草稿时「完成后发送」可用')
  await keyOn(followBox(), 'Enter')
  ok(bridge.calls.enqueueFollowUp.length === 1 && bridge.calls.followUp.length === 0 && bridge.calls.sendFollowUpNow.length === 0, '排队中 Enter 只入队，绝不直发')
  ok(trayStatus() === '任务启动并完成后自动发送', '排队中托盘说明为「任务启动并完成后自动发送」')
  await unmount()

  await mount('failed', [], () => {
    const task = bridge.store.tasks.find((item) => item.id === 'taskA')
    task.pendingFollowUps = [
      { id: 'pf_seed_1', content: '失败前遗留的追问', createdAt: 1_700_000_000_000, lastError: '自动发送失败（烟测）' },
      { id: 'pf_seed_2', content: '接力阶段遗留', relay: true, createdAt: 1_700_000_000_001 }
    ]
  })
  await openTask('taskA')
  ok(!!byQuery('.wb-pending-tray.is-paused'), 'failed 任务的托盘处于暂停态（is-paused）')
  ok(trayStatus() === '任务未正常完成，待发送已暂停，可手动立即发送', 'failed 显示精确的暂停原因')
  ok(!!byQuery('.wb-pending-err') && byQuery('.wb-pending-err').textContent === '自动发送失败（烟测）', '条目 lastError 在正文下方展示')
  ok(!!byQuery('.wb-pending-relay') && pendingTray().textContent.includes('接力阶段遗留'), 'relay 条目带「接力」徽章')
  ok(traySendButtons()[0]?.disabled === false, '暂停条目可手动立即发送')
  await click(traySendButtons()[0])
  ok(bridge.calls.sendFollowUpNow.length === 1 && bridge.calls.sendFollowUpNow[0].input.itemId === 'pf_seed_1', '手动补发指定暂停条目')
  ok(queuedCountOf('taskA') === 1 && trayItems().length === 1, '补发后剩余条目仍在托盘')
  await unmount()
}

/* ------------- 10. 回退门禁 / 托盘编辑防丢字 / 收官横幅防连点（本轮修复的回归） ------------- */

const rewindButtons = () => [...container.querySelectorAll('.turn-rewind-inline, .turn-process-round-rewind')]
const checkpointButton = label => [...container.querySelectorAll('.checkpoints-panel button')].find(btn => btn.textContent.trim() === label)
const taskNow = () => bridge.store.tasks.find((task) => task.id === 'taskA')
const TWO_TURNS = [
  { seq: 1, ts: 1_700_000_000_000, kind: 'user', text: '第一问' },
  { seq: 2, ts: 1_700_000_000_001, kind: 'text', text: '第一答' },
  { seq: 3, ts: 1_700_000_000_002, kind: 'user', text: '第二问' },
  { seq: 4, ts: 1_700_000_000_003, kind: 'text', text: '第二答' }
]

section('回退门禁：运行中/排队中回退按钮禁用并说明原因；确认期间任务开跑会被最新快照拦截')
{
  await mount('running', [], () => bridge.setEvents('taskA', TWO_TURNS))
  await openTask('taskA')
  ok(rewindButtons().length > 0, '运行中时间线渲染出回退按钮')
  ok(rewindButtons().every((btn) => btn.disabled), '运行中回退按钮全部禁用（修复前可点但毫无反应）')
  ok(rewindButtons().every((btn) => (btn.title ?? '').includes('停止后再回退')), '运行中按钮 title 说明「停止后再回退」')
  await unmount()

  await mount('queued', [], () => bridge.setEvents('taskA', TWO_TURNS))
  await openTask('taskA')
  ok(rewindButtons().length > 0 && rewindButtons().every((btn) => btn.disabled), '排队中回退按钮禁用（修复前点击会被主进程报错）')
  ok(rewindButtons().every((btn) => (btn.title ?? '').includes('排队')), '排队中按钮 title 说明排队原因')
  await unmount()

  const applied = []
  const points = [0, 2].map(throughSeq => ({ id: 'turn-' + throughSeq, kind: 'turn', label: '回合前 ' + throughSeq,
    throughSeq, sourceTaskId: 'taskA', stage: 1, stageTaskId: 'taskA', sessionIndex: 1 }))
  window.agentdeck.checkpoints = {
    list: async () => ({ points, gaps: [] }),
    preview: async ({ checkpointId }) => ({ point: points.find(p => p.id === checkpointId), revision: 'reviewed',
      conversation: '第一问', files: [], actions: [], gaps: [], sessionBlocked: taskNow().status === 'running' ? '停止后再回退' : undefined }),
    apply: async input => { applied.push(input); return { ok: true } }
  }
  const begin = async () => {
    await mount('done', [], () => bridge.setEvents('taskA', TWO_TURNS))
    await openTask('taskA')
    await click(rewindButtons()[0])
    await act(async () => { await sleep(10) })
    ok(!!checkpointButton('恢复会话') && !applied.length, '终态点击先定位检查点，尚未执行')
    await click(checkpointButton('恢复会话'))
    ok(!!checkpointButton('确认恢复会话'), '恢复会话需要独立确认')
  }
  await begin()
  const oldButton = checkpointButton('确认恢复会话')
  await act(async () => { bridge.pushTask({ ...taskNow(), status: 'running' }); await sleep(10) })
  await click(oldButton)
  ok(!checkpointButton('确认恢复会话') && !applied.length && !bridge.calls.rewind.length, '任务开跑后旧确认作废，不可恢复或截断事件')
  ok(container.textContent.includes('停止后再回退'), '运行中展示阻止原因')
  await unmount()
  await begin()
  await click(checkpointButton('确认恢复会话'))
  ok(applied.length === 1 && applied[0].mode === 'session' && applied[0].checkpointId === 'turn-2'
     && applied[0].revision === 'reviewed' && !bridge.calls.rewind.length, '第二回合精确定位到 seq 2 的预览版本，全程不调用旧截断入口')
  await unmount()
  delete window.agentdeck.checkpoints
}

section('托盘编辑防丢字：条目被自动发出后编辑内容放回输入框；用户清空不回填；移除已发出条目有明确提示')
{
  await mount('running')
  await openTask('taskA')
  await typeInto(followBox(), '第一条')
  await keyOn(followBox(), 'Enter')
  await typeInto(followBox(), '第二条')
  await keyOn(followBox(), 'Enter')
  ok(trayItems().length === 2, '两条待发送就位（防丢字用例前置）')

  // 场景 1：正在编辑、还没点保存，该条被自动发出 → 编辑内容放回输入框
  await click(trayEditBtn())
  ok(!!trayEditBox(), '编辑第一条打开')
  await typeInto(trayEditBox(), '第一条（改到一半）')
  await act(async () => {
    const task = taskNow()
    task.pendingFollowUps = (task.pendingFollowUps ?? []).filter((entry) => entry.id !== 'pf_1')
    bridge.pushTask(task)
    await sleep(20)
  })
  ok(followBox().value === '第一条（改到一半）', '没点保存条目就被发出：编辑内容放回输入框（修复前直接丢失）')
  ok(container.textContent.includes('该消息已自动发出，编辑内容已放回输入框'), '放回时说明原因')
  ok(!trayEditBox(), '编辑态随恢复关闭')

  // 场景 2：输入框已有草稿时再丢一条 → 追加不覆盖
  await typeInto(followBox(), '已有草稿')
  await click(trayEditBtn())
  await typeInto(trayEditBox(), '第二条（编辑中）')
  await act(async () => {
    const task = taskNow()
    task.pendingFollowUps = []
    bridge.pushTask(task)
    await sleep(20)
  })
  ok(followBox().value === '已有草稿\n第二条（编辑中）', '已有草稿时编辑内容追加在后（不覆盖）')
  ok(!pendingTray(), '队列清空且编辑恢复完成后托盘收起（保持挂载只为恢复，不残留空托盘）')

  // 场景 3：用户主动清空正在编辑的条目 → 不回填
  await typeInto(followBox(), '队列里的一条')
  await keyOn(followBox(), 'Enter')
  await typeInto(followBox(), '先放着')
  await click(trayEditBtn())
  await typeInto(trayEditBox(), '清空也不想回填的草稿')
  await click(byQuery('.wb-pending-clear'))
  await act(async () => { await sleep(20) })
  ok(followBox().value === '先放着', '用户主动清空：编辑内容不放回输入框')
  ok(!pendingTray(), '清空后托盘消失')

  // 场景 4：移除已受理消息时提示取消对应任务，避免误报移除失败
  await typeInto(followBox(), '会被自动发出的一条')
  await keyOn(followBox(), 'Enter')
  const lastItemId = taskNow()?.pendingFollowUps?.[0]?.id
  ok(Boolean(lastItemId), '场景 4 的待发送条目就位')
  bridge.markPendingFollowUpSent(lastItemId)
  await click(trayRemoveBtn())
  ok(container.textContent.includes('消息已受理。如需停止执行，请取消对应任务。'), '移除已受理消息时说明状态和取消途径')
  ok(!container.textContent.includes('移除失败'), '不再出现误导性的「移除失败」')
  await unmount()
}

section('收官横幅防连点：接力与核对剩余共用同步 ref 锁，在途时同帧连点不重发')
{
  await mount('done', [], () => {
    const origin = bridge.seedTask({ id: 'taskA0', title: '原队长', prompt: '原指令' })
    const relayed = bridge.store.tasks.find((task) => task.id === 'taskA')
    origin.issueId = relayed.issueId
    relayed.continuesFrom = origin.id
    relayed.trigger = 'handoff'
    relayed.relayConclusion = { status: 'paused', summary: '暂止等确认', phases: [], concludedAt: Date.now() }
  })
  await openTask('taskA')
  const bannerButton = (text) => [...container.querySelectorAll('.relay-end-banner-host button')].find((node) => node.textContent.includes(text)) ?? null
  const relayBtn = bannerButton('接力下一阶段')
  ok(!!relayBtn, 'paused 收官横幅出现接力按钮')
  bridge.holdFollowUps = true
  await act(async () => { relayBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); relayBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20) })
  ok(bridge.calls.followUp.length === 1, '同帧连点两次只发出一条接力（修复前会发两条）')
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(10) })
  await click(relayBtn)
  bridge.holdFollowUps = false
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(10) })
  ok(bridge.calls.followUp.length === 2, '在途结算后锁释放：可再次接力')

  await unmount()
  await mount('done', [], () => {
    const origin = bridge.seedTask({ id: 'taskA0', title: '原队长', prompt: '原指令' })
    const relayed = bridge.store.tasks.find((task) => task.id === 'taskA')
    origin.issueId = relayed.issueId
    relayed.continuesFrom = origin.id
    relayed.trigger = 'handoff'
  })
  await openTask('taskA')
  const checkBtn = [...container.querySelectorAll('.relay-end-banner-host button')].find((node) => node.textContent.includes('核对剩余阶段并收尾')) ?? null
  ok(!!checkBtn, '未申报收官横幅出现「核对剩余阶段并收尾」按钮')
  bridge.holdFollowUps = true
  await act(async () => { checkBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); checkBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); await sleep(20) })
  ok(bridge.calls.followUp.length === 1, '核对剩余同样被同步 ref 拦截连点')
  bridge.holdFollowUps = false
  await act(async () => { bridge.settleFollowUps({ ok: true }); await sleep(10) })
  await unmount()
}

section('持续施工首阶段：单棒也显示阶段胶囊与收官横幅')
{
  const start = async (extra) => {
    await mount('done', [], () => Object.assign(bridge.store.tasks.find((task) => task.id === 'taskA'), extra))
    await openTask('taskA')
  }
  await start({})
  ok(!byQuery('.wb-relay-pill') && !byQuery('.relay-end-banner-host'), '普通单棒任务不显示胶囊与收官横幅')
  await unmount()
  await start({ continuousRelay: true })
  ok(byQuery('.wb-relay-pill')?.textContent.includes('持续施工 · 第 1 阶段'), '首阶段显示持续施工胶囊')
  ok(byQuery('.relay-end-banner-host')?.textContent.includes('核对剩余阶段并收尾'), '首阶段未声明完工时给出人工入口')
  await unmount()
}

section('旁路讨论与阶段成果独立于主输入框和其他 Issue')
{
  await mount('done', [], () => {
    const other = bridge.seedTask({ id: 'otherIssue', title: '另一需求', prompt: '独立任务' })
    const current = bridge.store.tasks.find(t => t.id === 'taskA')
    current.continuesFrom = other.id
    current.trigger = 'handoff'
  })
  await openTask('taskA')
  ok(!byQuery('.relay-end-banner-host'), '跨 Issue 引用不能拼成同一接力链')
  await unmount()
  const previous = window.agentdeck.relayReview
  const stage = { stageTaskId: 'taskA', stage: 1, title: '报表', sessions: [1] }
  window.agentdeck.relayReview = {
    overview: async taskId => ({ ok: true, value: { taskId, currentStageTaskId: 'taskA', stages: [stage],
      workspace: 'test', outbound: true, models: [{ agentId: 'mock', label: '模拟', model: 'mock', origin: 'local' }] } }),
    artifacts: async () => ({ ok: true, value: { items: [], gaps: [], notes: [] } })
  }
  try {
    await mount('done', [], () => {
      bridge.store.tasks.find(t => t.id === 'taskA').relayProgress = { ...stage, rootTaskId: 'taskA',
        state: 'active', planVersion: 1, requirementVersion: 1, sessionIndex: 1 }
    })
    await openTask('taskA')
    await typeInto(followBox(), '保留主会话草稿')
    ok(!byQuery('.wb-stage > .relay-review-links') && !byQuery('.wb-stage > .relay-live'), '阶段审阅入口与施工控制面不再常驻挤压聊天顶栏')
    await click(drawerTrigger('施工'))
    ok(!!byQuery('#wb-right-drawer .relay-review-links'), '打开右侧「施工」抽屉可访问阶段成果与旁路提问')
    const view = selector => window.document.querySelector('.relay-review-dialog ' + selector)
    const review = async label => {
      await click([...container.querySelectorAll('#wb-right-drawer .relay-review-links button')].find(n => n.textContent === label))
      await act(async () => { await sleep(10) })
    }
    await review('旁路提问')
    const question = view('textarea')
    ok(!!question, '真实详情页可以打开独立提问')
    await typeInto(question, '仅讨论')
    await keyOn(question, 'Enter', { ctrlKey: true })
    await click(view('button[aria-label="关闭"]'))
    await review('阶段成果')
    ok(!!view('.relay-artifacts'), '真实详情页可打开阶段成果')
    await click(view('button[aria-label="关闭"]'))
    // 关闭抽屉后，顶栏更多菜单也可直达阶段成果弹窗
    await click(byQuery('.wb-drawer-close'))
    await click(byQuery('.wb-stage-actions .action-menu-trigger'))
    await click([...container.querySelectorAll('.action-menu-item')].find(n => n.textContent.includes('阶段成果')))
    await act(async () => { await sleep(10) })
    ok(!!view('.relay-artifacts'), '关闭抽屉时可通过顶栏更多菜单直达阶段成果弹窗')
    await click(view('button[aria-label="关闭"]'))
    ok(followBox().value === '保留主会话草稿' && !bridge.calls.followUp.length, '旁路输入和关闭不发送、不覆盖主草稿')
  } finally {
    window.agentdeck.relayReview = previous
    await unmount()
  }
}

section('顶栏减负：零常驻叠层、检查点居中弹窗、悬浮追加指导、紧急单行提示与收官可折叠/关闭')
{
  const prevCheckpoints = window.agentdeck.checkpoints
  const prevRelayCmd = window.agentdeck.tasks.relayCommand
  const prevConsults = window.agentdeck.consults
  const relayCommands = []
  const cpPoint = { id: 'cp-1', kind: 'turn', label: '第 2 轮前', throughSeq: 2, sourceTaskId: 'taskA', stage: 1, stageTaskId: 'taskA', sessionIndex: 1 }
  window.agentdeck.checkpoints = {
    list: async () => ({ points: [cpPoint], gaps: [] }),
    preview: async () => ({ point: cpPoint, revision: 'rev-1', conversation: '第 1 轮摘要', files: [], actions: [], gaps: [] }),
    apply: async () => ({ ok: true })
  }
  window.agentdeck.tasks.relayCommand = async (cmd) => { relayCommands.push(cmd); return { ok: true } }
  const FOUR_TURNS = [
    { seq: 1, ts: 1, kind: 'user', text: 'Q1' }, { seq: 2, ts: 2, kind: 'text', text: 'A1' },
    { seq: 3, ts: 3, kind: 'user', text: 'Q2' }, { seq: 4, ts: 4, kind: 'text', text: 'A2' },
    { seq: 5, ts: 5, kind: 'user', text: 'Q3' }, { seq: 6, ts: 6, kind: 'text', text: 'A3' }
  ]
  try {
    // 1) 普通多轮对话：无交接摘要、无内联检查点、无施工控制条，经分组「更多」菜单打开检查点居中弹窗且关闭归还焦点
    await mount('done', [], () => bridge.setEvents('taskA', FOUR_TURNS))
    await openTask('taskA')
    ok(!byQuery('.wb-handoff-brief'), '普通多轮对话（>2 轮）不再在顶部常驻「交接摘要」条')
    ok(!byQuery('.checkpoints-panel'), '检查点未打开时零 DOM 占高')
    ok(!byQuery('.wb-stage > .relay-live'), '主舞台顶部无常驻 RelayLivePanel')
    ok(!byQuery('.wb-relay-alert-strip'), '常态下无紧急提示条')
    ok(!byQuery('.wb-cp-trigger'), '顶栏不再平铺独立「检查点」按钮（已收进分组更多菜单）')
    ok(!!byQuery('.wb-inspector-rail [role="tablist"][aria-orientation="vertical"]'), '右侧 44px 垂直检视轨挂载到位')
    const moreBtn = byQuery('.wb-stage-actions .action-menu-trigger')
    await focus(moreBtn)
    await click(moreBtn)
    const groupLabels = [...container.querySelectorAll('.action-menu-group-label')].map((el) => el.textContent.trim())
    ok(groupLabels.includes('执行与恢复') && groupLabels.includes('协作扩展') && groupLabels.includes('复制与打开') && groupLabels.includes('危险操作'),
      `更多菜单按 4 个分组渲染（实测 ${groupLabels.join(' / ')}）`)
    await click([...container.querySelectorAll('.action-menu-item')].find((el) => el.textContent.includes('检查点')))
    await act(async () => { await sleep(15) })
    ok(!!byQuery('.checkpoints-overlay .checkpoints-dialog[role="dialog"]'), '经更多菜单「检查点…」打开独立居中弹窗')
    // P1 #2：模态打开期间 Ctrl+1..6 不得在模态上方偷开背景抽屉
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true, cancelable: true }))
      window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '6', ctrlKey: true, bubbles: true, cancelable: true }))
      await sleep(10)
    })
    ok(!byQuery('#wb-right-drawer'), '检查点模态打开时 Ctrl+1/6 不得在模态上方打开抽屉')
    await click(byQuery('button[aria-label="关闭检查点"]'))
    ok(!byQuery('.checkpoints-dialog'), '关闭检查点弹窗后彻底卸载')
    ok(active() === moreBtn, '关闭检查点弹窗后焦点归还顶栏「更多」菜单触发器')
    // P1 #1：回合回退 → 关闭 → 再次回合回退必须正常重新打开
    await click(rewindButtons()[0])
    await act(async () => { await sleep(15) })
    ok(!!byQuery('.checkpoints-dialog'), '首次回合回退打开检查点弹窗')
    await click(byQuery('button[aria-label="关闭检查点"]'))
    ok(!byQuery('.checkpoints-dialog'), '首次回合回退后关闭弹窗')
    await click(rewindButtons()[0])
    await act(async () => { await sleep(15) })
    ok(!!byQuery('.checkpoints-dialog'), '关闭后第二次点击回合回退仍能正常打开检查点弹窗')
    await click(byQuery('button[aria-label="关闭检查点"]'))
    await unmount()

    // 1b) 互斥主动作 + 驾驶舱信息带 + 活体动效运行态挂点：顶栏 is-running、RunRail 3条音律波形、流式回合与工作轨激光、输入框 fx-running
    await mount('running', [], () => {
      const t = bridge.store.tasks.find((item) => item.id === 'taskA')
      t.runId = 'run-cockpit-1'
      t.result = '上一轮的阶段成果'
      t.worktree = { branch: 'feat/header-cockpit', path: 'D:/agentdeck', repoDir: 'D:/agentdeck' }
      t.gitStat = ' 3 files changed, 40 insertions(+)'
      t.gitDiff = 'diff --git a/a b/a'
      t.gitSnapshot = { state: 'available', scope: 'worktree', runId: 'run-cockpit-1', capturedAt: Date.now() }
      bridge.setEvents('taskA', [
        { seq: 1, ts: Date.now() - 4000, kind: 'user', text: '排查运行态动效' },
        { seq: 2, ts: Date.now() - 2000, kind: 'tool', text: 'Read', data: { phase: 'started', toolId: 't-live-1', args: 'src/renderer/src/polish/workbench.css' } }
      ])
    })
    await openTask('taskA')
    await act(async () => { await sleep(20) })
    ok(!!byQuery('.wb-stage-head.is-running'), '运行态顶栏挂载 is-running 流光修饰类')
    ok(container.querySelectorAll('.wb-run-rail.is-live .run-rail-pulse.is-wave i').length === 3, '运行态 RunRail 渲染 3 条音律波形指示器')
    ok(!!byQuery('.wb-stage-compose.is-running .followup-row.fx-running'), '运行态输入框挂载 is-running 与 .fx-running 环绕流光描边')
    ok(!!byQuery('.turn.is-streaming .chat-stream-identity.is-streaming') && !!byQuery('.turn.is-streaming .worklog.is-live'), '运行态流式回合挂载 is-streaming 与活跃工作轨 is-live')
    const idChip = byQuery('.wb-issue-id-chip')
    ok(!!idChip && idChip.textContent.trim().length > 0, '根视图顶栏渲染 Issue 编号胶囊')
    await click(idChip)
    ok(idChip.classList.contains('is-copied'), '点击 Issue 编号胶囊进入短暂已复制态')
    const captainChip = byQuery('.wb-captain-chip')
    ok(!!captainChip && !!captainChip.querySelector('.wb-captain-dot'), '顶栏渲染当前执行队长徽章与专属色点')
    await click(captainChip)
    ok(byQuery('#wb-drawer-tab-props')?.getAttribute('aria-selected') === 'true', '点击队长徽章直达右侧「属性」抽屉')
    await click(byQuery('.wb-drawer-close'))
    const branchChip = byQuery('.wb-branch-chip')
    ok(!!branchChip && branchChip.textContent.includes('feat/header-cockpit') && branchChip.querySelector('.wb-branch-diff')?.textContent.trim() === '3',
      '顶栏渲染分支与改动文件数微胶囊')
    await click(branchChip)
    ok(byQuery('#wb-drawer-tab-files')?.getAttribute('aria-selected') === 'true', '点击分支/改动胶囊直达右侧「文件」抽屉')
    await click(byQuery('.wb-drawer-close'))
    const primaryButtons = [...container.querySelectorAll('.wb-stage-actions .wb-primary-act')]
    ok(primaryButtons.length === 1 && primaryButtons[0].textContent.includes('停止'), '运行态顶栏右半仅渲染唯一主动作「停止」')
    await click(byQuery('.wb-stage-actions .action-menu-trigger'))
    ok([...container.querySelectorAll('.action-menu-item')].some((el) => el.textContent.includes('复制最终结果')),
      '主动作非复制结果但存在结果时，更多菜单自动提供「复制最终结果」')
    await unmount()

    // P0：已结束普通 Issue 仅二级后代队员存在未核实外部操作，必须保留告警条与「施工」核实入口
    await mount('done', ['done'], () => {
      const grand = bridge.seedTask({ id: 'grand-worker', title: '二级队员', prompt: '', status: 'done' })
      grand.parentTaskId = 'worker-0'
      grand.relayActions = [{ id: 'act-grand-1', kind: 'deploy', target: 'staging', taskId: 'grand-worker', runId: 'run-grand', at: 1000, state: 'unknown' }]
    })
    await openTask('taskA')
    ok(!!byQuery('.wb-relay-alert-strip.is-err'), '二级队员存在未核实外部操作时，主舞台显示紧急提示条')
    ok(!!drawerTrigger('施工'), '二级队员存在未核实外部操作时，顶栏显示「施工」抽屉入口')
    await click(byQuery('.wb-relay-alert-btn'))
    ok(byQuery('#wb-drawer-tab-relay')?.getAttribute('aria-selected') === 'true', '点击「前往核实」直达施工抽屉')
    ok(byQuery('#relay-live-actions-summary')?.parentElement?.open === true, '直达施工抽屉后自动展开待核实外部操作区')
    await unmount()

    // P1 #6：独立自动化运行任务不出追加指导与施工抽屉
    await mount('running', [], () => {
      const t = bridge.store.tasks.find(item => item.id === 'taskA')
      t.runId = 'run-auto-1'
      t.automationId = 'auto-1'
    })
    await openTask('taskA')
    ok(!byQuery('.run-rail-guide-btn') && !drawerTrigger('施工'), '独立自动化任务不展示追加指导与施工页签')
    await unmount()

    // 2) 持续施工运行态 + 待核实外部操作：无顶栏叠层、运行檐悬浮追加指导（含 mousedown→click 与切节点清理）、按需紧急单行条直达抽屉
    await mount('running', ['running'], () => {
      const t = bridge.store.tasks.find(item => item.id === 'taskA')
      t.runId = 'run-live-1'
      t.relayProgress = { stage: 2, stageTaskId: 'taskA', rootTaskId: 'taskA', title: '顶栏减负', state: 'active', planVersion: 1, requirementVersion: 2, sessionIndex: 2, reason: '分阶段施工', latestEvidence: '原型已落地', nextStep: '跑全量冒烟' }
      t.relayResources = { models: [{ model: 'mock-model', durationMs: 60_000, tokens: 1200 }], archiveBytes: 4096 }
      t.relayActions = [{ id: 'act-1', kind: 'deploy', target: 'prod', taskId: 'taskA', runId: 'run-live-1', at: 1000, state: 'unknown' }]
    })
    await openTask('taskA')
    ok(!byQuery('.wb-handoff-brief') && !byQuery('.wb-stage > .relay-live') && !byQuery('.checkpoints-panel'), '持续施工运行态聊天上方零常驻叠层')
    ok(!!byQuery('.wb-relay-alert-strip.is-err'), '存在未核实外部操作时展示单行紧急提示条')
    await click(byQuery('.run-rail-guide-btn'))
    ok(!!byQuery('.wb-quick-guide-popover[role="dialog"]'), '点击运行檐「追加指导」打开悬浮浮层')
    // P1 #3：真实 mousedown + click 再次点击触发按钮必须平稳关闭，不出现外点先关、click 又开的回弹
    await act(async () => {
      const btn = byQuery('.run-rail-guide-btn')
      btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
      btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
      await sleep(10)
    })
    ok(!byQuery('.wb-quick-guide-popover'), '再次 mousedown+click 触发按钮关闭悬浮追加指导，不回弹重开')
    // 重新打开后切到子单再返回母单，旧 quickGuideOpen 不残留自开（P1 #4）
    await click(byQuery('.run-rail-guide-btn'))
    ok(!!byQuery('.wb-quick-guide-popover[role="dialog"]'), '再次点击可重新打开悬浮追加指导')
    await click([...container.querySelectorAll('.wb-mission-tree .wb-topo-row')].find(r => r.textContent.includes('Worker 0')))
    await click(byQuery('.wb-return-root'))
    ok(!byQuery('.wb-quick-guide-popover'), '切离母单再返回后，悬浮追加指导不自行重开')
    await click(byQuery('.run-rail-guide-btn'))
    await typeInto(byQuery('.wb-quick-guide-textarea'), '优先检查窄屏换行')
    await click([...container.querySelectorAll('.wb-quick-guide-popover button')].find(b => b.textContent.includes('立即指导')))
    await act(async () => { await sleep(15) })
    ok(relayCommands.length === 1 && relayCommands[0].action === 'guide' && relayCommands[0].content === '优先检查窄屏换行', '悬浮追加指导发送正确 guide 指令')
    ok(!byQuery('.wb-quick-guide-popover'), '发送成功后自动关闭悬浮追加指导浮层')
    await click(byQuery('.wb-relay-alert-btn'))
    ok(byQuery('#wb-drawer-tab-relay')?.getAttribute('aria-selected') === 'true', '点紧急条「前往核实」直达右侧「施工」抽屉')
    ok(!byQuery('.wb-relay-alert-strip'), '打开「施工」抽屉后不再重复展示顶部紧急条')
    ok(!!byQuery('#wb-right-drawer .relay-live.is-drawer') && byQuery('#wb-right-drawer').textContent.includes('分阶段施工'), '施工抽屉内合并展示了原施工简报与控制面')
    await unmount()

    // 3) 专项咨询去重融合：已结束不占行；运行态合并进 RunRail（去重、≥2 条浮层互斥/Esc归焦/选分屏自动收起、真实触发停止、同挂载 2→1→0）；非运行态独立 ConsultStrip
    const cancelledConsultIds = []
    let consultItems = []
    const consultUpdateListeners = new Set()
    const consultDeleteListeners = new Set()
    const pushConsultUpdate = (item) => act(async () => {
      for (const fn of consultUpdateListeners) fn(item)
      await sleep(15)
    })
    window.agentdeck.consults = {
      list: async () => consultItems,
      get: async (id) => consultItems.find((item) => item.id === id) ?? null,
      cancel: async (id) => { cancelledConsultIds.push(id); return { ok: true } },
      onUpdated: (fn) => { consultUpdateListeners.add(fn); return () => consultUpdateListeners.delete(fn) },
      onDeleted: (fn) => { consultDeleteListeners.add(fn); return () => consultDeleteListeners.delete(fn) },
      onConfirmRequest: () => () => {},
      onConfirmClosed: () => () => {},
      listPending: async () => [],
      resolveConfirm: async () => ({ ok: true }),
      pauseConfirm: async () => ({ ok: true })
    }
    try {
      consultItems = [{
        id: 'cns-1', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a1', targetAgentName: 'Astra大人',
        status: 'done', reason: '设计复核', rounds: [{ round: 1, prompt: '问', answer: '答', createdAt: 1 }], createdAt: 1
      }]
      await mount('done')
      await openTask('taskA')
      await act(async () => { await sleep(15) })
      ok(!byQuery('.wb-consult-strip'), '已结束的专项咨询不再在顶部常驻整行条')
      await unmount()

      // 同一次挂载验证：重复 ID 去重 + 2 条咨询展开浮层 + 诊断互斥 + 从浮层内部 Esc 精准归焦触发器（P1 #4）+ 点选分屏自动关闭咨询浮层（P1 #3）+ 触发独立停止 + 同挂载 2→1→0 实时演化
      consultItems = [
        { id: 'cns-1', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a1', targetAgentName: 'Astra大人', status: 'running', reason: '方案 A', rounds: [], createdAt: 1 },
        { id: 'cns-1', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a1', targetAgentName: 'Astra大人', status: 'running', reason: '重复记录', rounds: [], createdAt: 1 },
        { id: 'cns-2', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a2', targetAgentName: 'Claude大小姐', status: 'pending_confirm', reason: '方案 B', rounds: [], createdAt: 2 }
      ]
      await mount('running')
      await openTask('taskA')
      await act(async () => { await sleep(15) })
      const multiBtn = byQuery('.wb-run-rail .run-consult-chip.is-summary')
      ok(!!multiBtn && multiBtn.textContent.includes('2 项咨询') && !byQuery('.wb-consult-strip'), '重复 ID 去重后按 2 条活跃咨询折叠为「2 项咨询」入口且无重复 ConsultStrip')
      // 先聚焦追问框再打开咨询浮层并进入列表项按 Esc：必须归焦到「2 项咨询」按钮而非追问框（P1 #4）
      await focus(followBox())
      await click(multiBtn)
      ok(!!byQuery('.rt-consult-popover') && container.querySelectorAll('.rt-consult-popover .run-consult-stop').length === 2, '展开多条咨询浮层且列出 2 条独立中止按钮')
      // 与诊断浮层互斥：打开诊断自动关闭咨询浮层
      await click(byQuery('.run-rail-trigger'))
      ok(!!byQuery('.rt-diag-popover') && !byQuery('.rt-consult-popover'), '打开诊断浮层时自动收起咨询列表浮层')
      await click(multiBtn)
      ok(!!byQuery('.rt-consult-popover') && !byQuery('.rt-diag-popover'), '重新打开咨询浮层时自动收起诊断浮层')
      const firstConsultItem = byQuery('.rt-consult-popover-item')
      await focus(firstConsultItem)
      await keyOn(firstConsultItem, 'Escape')
      ok(!byQuery('.rt-consult-popover') && active() === multiBtn, '从咨询浮层内部按 Esc 关闭并精准归焦到触发按钮（不跳回输入框）')
      // 点选列表项分屏：自动收起咨询浮层并展开分屏抽屉（P1 #3）
      await click(multiBtn)
      await click(byQuery('.rt-consult-popover-item'))
      ok(!byQuery('.rt-consult-popover') && !!byQuery('#wb-right-drawer') && byQuery('#wb-drawer-tab-split')?.getAttribute('aria-selected') === 'true',
        '点选多条咨询进入分屏时同步收起咨询列表并打开分屏抽屉')
      await click(byQuery('.wb-drawer-close'))
      // 点击咨询列表中的独立停止按钮
      await click(multiBtn)
      await click(byQuery('.rt-consult-popover .run-consult-stop[aria-label="停止咨询 Astra大人"]'))
      ok(cancelledConsultIds.includes('cns-1'), '点击咨询独立中止按钮真实触发 consults.cancel(cns-1)')
      // 同挂载 2 → 1：cns-1 结束后多条浮层自动收起、转为单条内联芯片 + 独立停止
      await pushConsultUpdate({ id: 'cns-1', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a1', targetAgentName: 'Astra大人', status: 'cancelled', reason: '方案 A', rounds: [], createdAt: 1 })
      ok(!byQuery('.rt-consult-popover') && !byQuery('.wb-consult-strip') && !!byQuery('.wb-run-rail .run-consult-chip') && !!byQuery('.wb-run-rail .run-consult-stop[aria-label="停止咨询 Claude大小姐"]'),
        '同挂载 2→1 实时演化：多条浮层自动收起并切回单条内联咨询芯片与独立停止按钮')
      await click(byQuery('.wb-run-rail .run-consult-stop[aria-label="停止咨询 Claude大小姐"]'))
      ok(cancelledConsultIds.includes('cns-2'), '单条内联咨询独立停止按钮真实触发 consults.cancel(cns-2)')
      // 同挂载 1 → 0：cns-2 结束后咨询芯片彻底消失
      await pushConsultUpdate({ id: 'cns-2', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a2', targetAgentName: 'Claude大小姐', status: 'cancelled', reason: '方案 B', rounds: [], createdAt: 2 })
      ok(!byQuery('.wb-run-rail .run-consult-chip') && !byQuery('.wb-consult-strip'), '同挂载 1→0 实时演化：全部咨询结束后不再占用 RunRail 或独立横条')
      await unmount()

      consultItems = [{
        id: 'cns-3', parentTaskId: 'taskA', familyKey: 'taskA', targetAgentId: 'a1', targetAgentName: 'Astra大人',
        status: 'running', reason: '收尾复核', rounds: [], createdAt: 3
      }]
      await mount('done')
      await openTask('taskA')
      await act(async () => { await sleep(15) })
      ok(!!byQuery('.wb-consult-strip .wb-consult-strip-inner'), '无 RunRail 时独立 ConsultStrip 保留渲染并包在对齐轨道内')
      await unmount()
    } finally {
      if (prevConsults === undefined) delete window.agentdeck.consults
      else window.agentdeck.consults = prevConsults
    }

    // 4) 多阶段收官汇报：支持单行折叠、× 彻底隐藏（含宿主留白）及点击顶栏接力胶囊恢复
    await mount('done', [], () => {
      const t = bridge.store.tasks.find(item => item.id === 'taskA')
      t.continuousRelay = true
      t.relayConclusion = { status: 'all_done', summary: '全部三阶段已完成', completedPhases: ['阶段 1', '阶段 2'], declaredAt: 2000 }
    })
    await openTask('taskA')
    ok(!!byQuery('.relay-end-banner') && byQuery('.relay-end-summary')?.textContent.includes('全部三阶段已完成'), '收官汇报初始展示完整摘要')
    await click(byQuery('.relay-end-toggle'))
    ok(!!byQuery('.relay-end-banner.is-collapsed') && !byQuery('.relay-end-summary'), '点击收起压为单行并隐藏摘要与阶段标签')
    await click(byQuery('.relay-end-close'))
    ok(!byQuery('.relay-end-banner-host'), '点击 × 后连同宿主占位一并隐藏（零残留留白）')
    await click(byQuery('.wb-relay-pill'))
    ok(!!byQuery('.relay-end-banner-host'), '点击顶栏接力胶囊可重新呼出已隐藏的收官汇报')
  } finally {
    if (prevCheckpoints === undefined) delete window.agentdeck.checkpoints
    else window.agentdeck.checkpoints = prevCheckpoints
    if (prevRelayCmd === undefined) delete window.agentdeck.tasks.relayCommand
    else window.agentdeck.tasks.relayCommand = prevRelayCmd
    if (prevConsults === undefined) delete window.agentdeck.consults
    else window.agentdeck.consults = prevConsults
    await unmount()
  }
}

section('Follow-up guards and complete worker-result access')
{
  await mount('done', ['done', 'done', 'failed', 'cancelled', 'done'])
  await openTask('taskA')
  ok(!byQuery('.wb-stage-body .workers-pane') && !byQuery('.worker-overview'), 'Worker list does not occupy the main reading column')
  const workerRows = [...container.querySelectorAll('.wb-mission-tree .wb-topo-row')].filter((row) => row.textContent.includes('Worker '))
  ok(workerRows.length === 5, 'Every finished worker renders in MissionTree topology')
  const lastWorkerSplit = workerRows[workerRows.length - 1]?.querySelector('.wb-topo-split-btn')
  await clickIfPresent(lastWorkerSplit ?? workerRows[workerRows.length - 1], 'Open finished worker in split drawer')
  ok(container.textContent.includes('Worker 4'), 'Opening a hidden finished worker reaches its result pane')
  await unmount()
}

section('Activity read failures remain distinct from empty history')
{
  const readComments = window.agentdeck.issues.comments
  try {
    window.agentdeck.issues.comments = async () => { throw new Error('activity unavailable') }
    await mount()
    await openTask('taskA')
    await clickIfPresent(drawerTrigger('属性'), '打开右侧属性抽屉')
    const activitySubTab = [...container.querySelectorAll('.wb-subseg-btn')].find((btn) => btn.textContent.includes('动态'))
    await clickIfPresent(activitySubTab, '切换到动态子页签')
    ok(byQuery('.issue-timeline [role=alert]')?.textContent.includes('activity unavailable'), 'Activity failure is visible and recoverable')
    ok(!byQuery('.issue-timeline')?.textContent.includes('暂无动态'), 'Read failure does not look like empty history')
    window.agentdeck.issues.comments = async () => [
      { id: 'old-comment', author: { type: 'agent', id: 'fixture' }, content: 'older update', createdAt: 1000 },
      { id: 'new-comment', author: { type: 'agent', id: 'fixture' }, content: 'newest update', createdAt: 2000 }
    ]
    await click(byQuery('.issue-timeline [role=alert] button'))
    ok(!byQuery('.issue-timeline [role=alert]'), 'Successful retry clears the activity error')
    ok(byQuery('.timeline-comment')?.textContent.includes('newest update'), 'Activity opens on the newest update')
    await unmount()
  } finally { window.agentdeck.issues.comments = readComments }
}

/* ------------------------------------------------- 3. 重命名：编辑会话不串任务 */

section('重命名会话不串任务：A 的编辑草稿不落库、也不改到 B 的标题上')
{
  await mount()
  await openTask('taskA')
  await clickIfPresent(byQuery('.title-edit'), 'A 的重命名按钮可用')
  ok(!!renameInput() && renameInput().value === '任务A', 'A 的重命名输入框打开并带出 A 的标题')
  await typeIntoInput(renameInput(), 'A 改到一半的标题')

  await openTask('taskB')
  ok(!renameInput(), '切到 B：A 的编辑框被取消（不会挂在 B 的标题上）')
  ok(titleText() === '任务B', 'B 的标题不受 A 编辑草稿影响')
  ok(bridge.calls.rename.length === 0, '切换任务不提交重命名（A 的草稿不落库）')
  ok(bridge.store.tasks.find((task) => task.id === 'taskA').title === '任务A', 'A 的标题也没有被切换时的失焦改名')

  if (await clickIfPresent(byQuery('.title-edit'), 'B 自己的重命名按钮可用')) {
    ok(renameInput()?.value === '任务B', 'B 自己的重命名照常可用')
    await typeIntoInput(renameInput(), 'B 改名')
    await keyOn(renameInput(), 'Enter')
    await act(async () => { await sleep(20) })
    ok(bridge.calls.rename.length === 1 && bridge.calls.rename[0].taskId === 'taskB' && bridge.calls.rename[0].title === 'B 改名', 'B 的重命名只提交到 B')
    ok(titleText() === 'B 改名', 'B 的标题已更新')
  }
  await unmount()
}

/* ------------------------------------------- 4. 浮层与目标芯片：不跟到别的任务 */

section('抽屉/目标模式不串任务：右侧抽屉、命令菜单、目标停靠卡都留在原任务')
{
  await mount()
  bridge.seedGoal('iss_taskA', '把 A 的目标做完')
  await openTask('taskA')
  await act(async () => { await sleep(20) })
  ok(!!goalDock(), 'A 左侧显示 A 的目标停靠卡（MissionTree）')
  ok(!propsDrawer(), 'A 默认不打开右侧抽屉（阅读区干净）')
  await clickIfPresent(drawerTrigger('属性'), 'A 的属性抽屉触发器可用')
  ok(!!propsDrawer(), 'A 的右侧属性抽屉打开')
  await typeInto(followBox(), '/')
  ok(!!skillMenu(), 'A 的命令菜单打开')
  await clickIfPresent(goalDock(), '点击 A 的目标停靠卡进入主舞台目标视图')
  ok(!!byQuery('.wb-goal-hero'), 'A 的目标主舞台视图展开')

  await openTask('taskB')
  ok(!propsDrawer(), '切到 B：A 的右侧抽屉不跟过来')
  ok(!skillMenu(), '切到 B：命令菜单不跟过来')
  ok(!goalDock() && !byQuery('.wb-goal-hero'), '切到 B：不显示 A 的目标停靠卡与主舞台（目标属于 A 的 Issue）')
  ok(followBox().value === '', 'B 的追问框不带着 A 的 / 输入')

  await openTask('taskA')
  await clickIfPresent(byQuery('.wb-topo-row'), '切回 A 的主对话节点以检查追问框草稿')
  await act(async () => { await sleep(20) })
  ok(followBox().value === '/', '回到 A：草稿取回')
  ok(!skillMenu(), '回到 A：命令菜单不自行重开（瞬态会话作废，不是恢复）')
  ok(!propsDrawer(), '回到 A：瞬态抽屉默认不自行重开')
  ok(!!goalDock(), '回到 A：目标停靠卡照常显示')
  await unmount()
}

/* --------------------- 4b. 右侧抽屉：二次点击关闭 / Escape 归还焦点 / 打开时切任务隔离 */

section('右侧抽屉：二次点击同一触发器关闭、Escape 关闭并把焦点还给触发器、打开时切任务不跟过去')
{
  await mount('done', ['done', 'done'])
  await openTask('taskA')
  const trigger = () => drawerTrigger('属性')
  const where = () => active()?.className || active()?.tagName?.toLowerCase() || String(active())
  ok(!!trigger(), 'A 头部渲染出属性抽屉触发器')
  ok(!propsDrawer(), '默认没有展开右侧抽屉')

  await focus(trigger())
  await click(trigger())
  ok(!!propsDrawer(), '第一次点击打开右侧抽屉')
  ok(trigger()?.getAttribute('aria-expanded') === 'true' && trigger()?.getAttribute('aria-controls') === 'wb-drawer-tabpanel', '打开时 aria-expanded=true 且 aria-controls 指向抽屉内容面板')

  await click(trigger())
  ok(!propsDrawer(), '第二次点击同一个触发器关闭抽屉')
  ok(trigger()?.getAttribute('aria-expanded') === 'false' && !trigger()?.hasAttribute('aria-controls'), '关闭后 aria 关系收回')
  ok(active() === trigger(), `二次点击关闭后焦点回到触发器（实测 ${where()}）`)

  await focus(trigger())
  await click(trigger())
  ok(!!propsDrawer(), '重新打开抽屉（Escape 用例前置）')
  await keyOn(byQuery('#wb-drawer-tab-props'), 'Escape')
  ok(!propsDrawer(), 'Escape 关闭右侧抽屉')
  ok(active() === trigger(), `Escape 关闭后焦点归还触发按钮（实测 ${where()}）`)
  ok(trigger()?.getAttribute('aria-expanded') === 'false', 'Escape 关闭后 aria-expanded 同步复位')

  await focus(trigger())
  await click(trigger())
  ok(!!propsDrawer(), '抽屉再次打开（切任务用例前置）')
  await openTask('taskB')
  ok(!propsDrawer(), '切到 B：抽屉不跟过来')
  await openTask('taskA')
  ok(!propsDrawer(), '回到 A：瞬态抽屉不自行重开')
  ok(!!trigger() && trigger()?.getAttribute('aria-expanded') === 'false', '回到 A：触发器回来且是关闭态')
  await unmount()
}

/* ------------- 4c. 分屏抽屉：主动打开自动展开，关掉后切窗口/切视图不自行重开 ------------- */

section('分屏抽屉：收起后切窗口/切视图不自动重开，新一次分屏仍自动展开')
{
  await mount('done', ['done', 'done'])
  await openTask('taskA')
  const splitBtn = () => container.querySelector('.wb-topo-split-btn')
  const splitDrawer = () => byQuery('#wb-right-drawer')
  const topoRows = () => [...container.querySelectorAll('.wb-mission-tree .wb-topo-row')]
  const rootRow = () => topoRows()[0]
  ok(rootRow()?.textContent.includes('任务A') && !rootRow()?.querySelector('.wb-topo-split-btn') && !rootRow()?.getAttribute('title')?.includes('分屏'), '根节点（队长单）不带「分屏」按钮与提示')
  await clickIfPresent(splitBtn(), 'A 的执行树有「分屏」按钮')
  ok(!!splitDrawer(), '右侧抽屉自动展开')
  ok(topoRows().some((row) => row.classList.contains('is-pinned')) && container.textContent.includes('分屏中'), '分屏显示中：对应执行树行标「分屏中」')
  await clickIfPresent(byQuery('.wb-drawer-close'), '右侧抽屉有收起按钮')
  ok(!splitDrawer(), '收起右侧分屏抽屉')
  ok(!topoRows().some((row) => row.classList.contains('is-pinned')) && !container.textContent.includes('分屏中'), '收起后不再标「分屏中」（修复前仍显示）')

  await openTask('taskB')
  await openTask('taskA')
  ok(!splitDrawer(), '切到别的任务页签再回来：已收起的分屏不自动重开（修复前会重开）')

  await act(async () => { ui.navigate('board'); await sleep(20) })
  ok(!splitDrawer(), '切到看板：详情页已卸载')
  await openTask('taskA')
  ok(!splitDrawer(), '切视图回来（重挂载）：已收起的分屏不自动重开（修复前会重开）')

  await clickIfPresent(splitBtn(), '重新分屏按钮仍可用')
  ok(!!splitDrawer(), '新一次主动分屏仍自动展开')

  await act(async () => { ui.navigate('board'); await sleep(20) })
  await act(async () => { ui.openTask('worker-0'); await sleep(30) })
  ok(!!splitDrawer(), '从看板点开队员：路由回根详情的新分屏仍自动展开（新打开请求不能丢）')
  await unmount()
}

/* ------------------------------------- 5. 旧异步响应：不渲染成新任务的回合 */

section('旧 events 响应不串任务：A 的多回合不渲染成 B 的执行记录')
{
  await mount()
  bridge.eventsDelay.set('taskB', 300) // B 自己的快照慢，留出「切过去的当帧」观察窗
  await openTask('taskA')
  ok(Number(logTabCount()) >= 1, `A 的主舞台有真实回合（回合数 ${logTabCount()}）`)
  ok((panel()?.textContent ?? '').includes('A-回答文本'), 'A 的回合正文渲染在主舞台时间线里')

  await act(async () => { ui.openTask('taskB'); await sleep(10) }) // 10ms < B 的 300ms
  ok(logTabCount() === null, '切到 B 的当帧：不显示 A 的回合数（渲染期结算，不等 B 的快照）')
  ok(!(panel()?.textContent ?? '').includes('A-回答文本'), 'B 的执行记录里没有 A 的正文')
  await act(async () => { await sleep(360) })
  ok(logTabCount() === null && !(panel()?.textContent ?? '').includes('A-回答文本'), 'B 自己的空快照落地后依然没有 A 的回合')

  // A 的快照比切任务更晚回来：迟到的响应不得落到 B 上
  bridge.eventsDelay.set('taskB', 0)
  bridge.eventsDelay.set('taskA', 300)
  await act(async () => { ui.openTask('taskA'); await sleep(10) })
  await openTask('taskB')
  await act(async () => { await sleep(360) }) // A 的旧快照此刻才回来
  ok(logTabCount() === null, 'A 的旧快照晚于切任务落地：不渲染成 B 的回合')

  await act(async () => { ui.openTask('taskA'); await sleep(360) })
  ok(Number(logTabCount()) >= 1, '回到 A：A 自己的快照照常渲染')
  await unmount()
}

/* --------------------------- 6. 异步上报的面板数据：不把 A 的目标挂到 B 头上 */

section('异步上报的面板数据不串任务：B 的目标读取还很慢时，左侧不显示 A 的目标卡')
{
  await mount()
  bridge.seedGoal('iss_taskA', '把 A 的目标做完')
  await openTask('taskA')
  await act(async () => { await sleep(20) })
  ok(!!goalDock(), 'A 的目标停靠卡就绪')
  bridge.goalsDelayMs = 200
  await act(async () => { ui.openTask('taskB'); await sleep(30) })
  ok(!goalDock(), '切到 B：不把 A 的目标挂成 B 的停靠卡')
  await act(async () => { await sleep(260) })
  ok(!goalDock(), 'B 自己的目标读取回来后依然没有目标卡（B 没有目标）')
  await unmount()
}

section('旧工作流响应不覆盖新任务：A 的 Issue 更新晚于切换时仍保持 B 的状态')
{
  await mount()
  bridge.issueUpdateDelay.set('iss_taskA', 300)
  await openTask('taskA')
  await clickIfPresent(drawerTrigger('属性'), '打开 A 的属性抽屉')
  await changeValue(workflowSelect(), 'done')
  await openTask('taskB')
  await clickIfPresent(drawerTrigger('属性'), '打开 B 的属性抽屉')
  ok(workflowSelect().value === 'todo', '切到 B 后显示 B 自己的工作流状态')
  await act(async () => { await sleep(360) })
  ok(workflowSelect().value === 'todo', 'A 的延迟工作流响应落地后仍不覆盖 B')
  await unmount()
}

section('会议创建失败可重试：失败后不把创建按钮永久置为忙碌')
{
  await mount()
  bridge.meetingCreateError = '会议创建失败（烟测）'
  await openTask('taskA')
  await typeInto(followBox(), '/meeting')
  await keyOn(followBox(), 'Enter')
  await act(async () => { await sleep(20) })
  const meetingTopic = () => byQuery('.meeting-create .mc-idea')
  const meetingButton = () => byQuery('.meeting-create [data-meeting-start]')
  await typeInto(meetingTopic(), '失败后重试')
  await click(meetingButton())
  ok(meetingButton().disabled === false, '会议创建失败后按钮恢复可用，可再次提交')
  await unmount()
}

/* ------------- 7. 执行拓扑左树：转接谱系不再自动展开，手动开合偏好跨视图重挂载保留 */

section('执行拓扑左树：队长转接后不再自动展开；手动开合切视图回来不丢（"关不掉"已消除）')
{
  const tree = () => byQuery('.wb-mission-tree')
  const collapsed = () => tree()?.classList.contains('is-collapsed') ?? null
  const toggle = () => byQuery('.wb-tree-toggle')
  /** 切到看板再回来：详情页卸载重挂，组件内局部状态必然丢失 */
  const leaveAndBack = async (id) => {
    await act(async () => { ui.navigate('board'); await sleep(20) })
    ok(!tree(), '切到看板：详情页已卸载（左树确实经历一次重挂载）')
    await openTask(id)
  }
  /** 转接谱系：原队长 taskA0 → 新队长 taskA（continuesFrom + handoff 触发），没有子单也没有目标 */
  const seedTransfer = () => {
    const origin = bridge.seedTask({ id: 'taskA0', title: '原队长', prompt: '原指令' })
    const relayed = bridge.store.tasks.find((task) => task.id === 'taskA')
    origin.issueId = relayed.issueId
    relayed.continuesFrom = origin.id
    relayed.trigger = 'handoff'
  }

  await mount('done', [], seedTransfer)
  await openTask('taskA')
  ok(collapsed() === true, '转接后的 Issue 只有接力谱系：左树默认收起（修复前链长 >1 就自动展开）')
  await click(toggle())
  ok(collapsed() === false, '点左上角按钮展开')
  await leaveAndBack('taskA')
  ok(collapsed() === false, '切走再回来：保持展开（偏好存交互中心，不随重挂载丢）')
  await click(toggle())
  ok(collapsed() === true, '再点一次收起')
  await leaveAndBack('taskA')
  ok(collapsed() === true, '切走再回来：保持收起')
  await openTask('taskB')
  ok(collapsed() === true, '切到无拓扑的 B：按 B 自己的默认收起，不继承 A 的手动偏好')
  await unmount()

  await mount('done', [], seedTransfer)
  await openTask('taskA0')
  await click(toggle())
  ok(collapsed() === false, '在原队长的执行上手动展开')
  await openTask('taskA')
  ok(collapsed() === false, '转接后的继任执行沿用前任的开合偏好（沿接力链继承，不回落自动策略）')
  await unmount()

  await mount('done', ['done', 'done'])
  await openTask('taskA')
  ok(collapsed() === false, '有派单子单的 Issue：默认自动展开（自动策略只认真子节点/目标）')
  await click(toggle())
  ok(collapsed() === true, '手动收起')
  await openTask('taskB')
  ok(collapsed() === true, '切到 B')
  await openTask('taskA')
  ok(collapsed() === true, '回到 A：保持收起（切页签同实例也不丢）')
  await leaveAndBack('taskA')
  ok(collapsed() === true, '切视图再回来：依然收起')
  await unmount()
}

/* ------------ 8. 输入框自适应高度：重挂载按草稿重量，挂载后宽度变化也重量 */

section('输入框自适应高度：切视图回来（重挂载）按草稿重量；挂载后宽度变化（抽屉/分栏）重新测量')
{
  // jsdom 没有排版：把内容高度桩成「44 + 20 ×(行数-1)×折行系数」，ResizeObserver 改成可由用例手动触发
  const proto = window.HTMLTextAreaElement.prototype
  const realScrollHeight = Object.getOwnPropertyDescriptor(proto, 'scrollHeight')
  let wrapFactor = 1
  Object.defineProperty(proto, 'scrollHeight', {
    configurable: true,
    get() { return 44 + 20 * (this.value.split('\n').length - 1) * wrapFactor }
  })
  const created = []
  const realRO = globalThis.ResizeObserver
  // 记录每个观察者盯的 textarea：用例据此手动触发「宽度变化」
  globalThis.ResizeObserver = window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; created.push(this) }
    observe(target) { this.target = target }
    unobserve() {}
    disconnect() { this.disconnected = true }
  }
  const observerOf = (node) => created.findLast((item) => item.target === node) ?? null
  // 真实 ResizeObserver 的回调必带 entry，且 observe 后先报一次初始宽度
  const resizeTo = (observer, width) => observer?.callback([{ target: observer.target, contentRect: { width }, contentBoxSize: [{ inlineSize: width }] }], observer)
  const contentHeight = (lines) => 44 + 20 * (lines - 1) * wrapFactor

  await mount()
  await openTask('taskA')
  const follow = followBox()
  await typeInto(follow, '一\n二\n三')
  ok(follow.style.height === `${contentHeight(3)}px`, '追问框：输入时随内容长高')
  wrapFactor = 2 // 同样的草稿在变窄后的容器里要占更多行（抽屉打开 / 分栏拖宽）
  const followObserver = observerOf(follow)
  ok(!!followObserver, '追问框挂了 ResizeObserver 盯宽度')
  await act(async () => { resizeTo(followObserver, 400); await sleep(10) }) // 首次回调只记下挂载时的宽度
  await act(async () => { resizeTo(followObserver, 520); await sleep(10) })
  ok(follow.style.height === `${contentHeight(3)}px`, '追问框：宽度变化后按新的折行重新测量')
  const settled = follow.style.height
  wrapFactor = 1
  await act(async () => { resizeTo(followObserver, 520); await sleep(10) })
  ok(follow.style.height === settled, '宽度没变的回调（高度自身变化引起）不重量：不自激、不抖动')
  await act(async () => { ui.navigate('board'); await sleep(20) })
  await openTask('taskA')
  const followAgain = followBox()
  ok(followAgain !== follow && followAgain.value === '一\n二\n三', '切视图回来：追问框重挂载，草稿还在')
  ok(followAgain.style.height === `${contentHeight(3)}px`, '切视图回来：追问框按草稿重量（不回落默认行数）')
  ok(observerOf(followAgain) !== null && followObserver?.disconnected === true, '重挂载后旧观察者已断开、新观察者已挂上（不泄漏）')
  await unmount()

  await mount() // ui.reset() 不改视图：显式回工作台新建页
  await act(async () => { ui.navigate('issues'); await sleep(20) })
  const composer = byQuery('.workspace-prompt')
  await typeInto(composer, '甲\n乙\n丙\n丁')
  ok(composer.style.height === `${contentHeight(4)}px`, '新建任务框：输入时随内容长高')
  await act(async () => { ui.navigate('board'); await sleep(20) })
  await act(async () => { ui.navigate('issues'); await sleep(30) })
  const composerAgain = byQuery('.workspace-prompt')
  ok(composerAgain !== composer && composerAgain.value === '甲\n乙\n丙\n丁', '切视图回来：新建任务框重挂载，草稿还在')
  ok(composerAgain.style.height === `${contentHeight(4)}px`, '切视图回来：新建任务框按草稿重量（修复前回到默认行数）')
  await unmount()

  wrapFactor = 1
  if (realScrollHeight) Object.defineProperty(proto, 'scrollHeight', realScrollHeight)
  else delete proto.scrollHeight
  globalThis.ResizeObserver = realRO
  window.ResizeObserver = realRO

  // jsdom 不做 flex 排版，这条只能守源码：老横向布局的 `.followup textarea { flex: 1 }` 落到纵向容器后
  // 会把 flex-basis 归零，自适应写入的内联高度被无视、追问框恒为两行高（真实浏览器实测内联 103px / 渲染 59px）。
  const workbench = fs.readFileSync(path.join(root, 'src/renderer/src/polish/workbench.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const composerRule = workbench.match(/\.wb-stage-compose \.followup textarea \{([^}]*)\}/)
  ok(!!composerRule && /(^|[\s;])flex:\s*none\s*(;|$)/.test(composerRule[1]), '追问框 textarea 在纵向容器里显式 flex: none：内联高度才真正生效（否则恒为两行高）')
}

section('Retired transient callbacks cannot clear another task or a newer session')
{
  const root = createRoot(container)
  const renderScope = (taskId) => act(async () => { root.render(createElement(ScopedStateProbe, { taskId })) })
  await renderScope('scope-A')
  const staleA = scopedProbe.set
  await renderScope('scope-B')
  await act(async () => scopedProbe.set('B editing'))
  await act(async () => staleA('late A result'))
  ok(scopedProbe.value === 'B editing', 'A callback does not reset B transient state')
  await renderScope('scope-A')
  await act(async () => scopedProbe.set('new A session'))
  await act(async () => staleA('retired A result'))
  ok(scopedProbe.value === 'new A session', 'A/B/A rejects the previous A session callback')
  await act(async () => root.unmount())
}

section('阶段接力可观测：实时产出后继自动切换 + 回看旧阶段显示跳转横幅 + 后继保留集成分支横幅')
{
  await mount('done', ['done', 'done'])
  await openTask('taskA')
  ok(!byQuery('.handoff-successor-banner'), '无后继时不显示接力跳转横幅')

  // 模拟用户停留在 taskA 期间实时产出阶段 2 后继（带继承的集成分支与工作区快照）
  const stage2 = {
    id: 'taskA_stage2',
    title: '▶ 阶段 2：补齐验证',
    prompt: '阶段 2 简报',
    workdir: '/tmp/wt-stage1',
    backend: 'zcode',
    status: 'queued',
    trigger: 'handoff',
    continuesFrom: 'taskA',
    issueId: 'iss_taskA',
    createdAt: Date.now() + 100,
    integration: { branch: 'agentdeck/task-taskA', note: '沿用上一阶段集成分支 agentdeck/task-taskA' },
    worktree: {
      ownerTaskId: 'taskA',
      generationId: 'gen-a',
      repoDir: '/tmp',
      path: '/tmp/wt-stage1',
      branch: 'agentdeck/task-taskA',
      baseSha: 'abc',
      createdAt: Date.now(),
      cleanupStatus: 'active'
    },
    gitSnapshot: { state: 'available', scope: 'workspace', capturedAt: Date.now(), runId: 'run-s2' },
    gitStat: 'src/a.ts | 2 ++'
  }
  await act(async () => {
    bridge.pushTask(stage2)
    await sleep(30)
  })
  ok(titleText().includes('阶段 2'), `实时产出接力后继后自动切到新阶段（当前标题：${titleText()}）`)
  ok(!!byQuery('.integration-banner') && byQuery('.integration-banner').textContent.includes('agentdeck/task-taskA'), '阶段 2 继承集成分支元数据后，即使快照为 workspace 仍展示集成分支横幅')

  // 用户主动切回历史阶段 taskA：不强制拉走，展示顶部接力跳转横幅，点按钮跳回阶段 2
  await openTask('taskA')
  ok(titleText() === '任务A', '主动切回历史阶段 taskA 后停留在 taskA（不反复拉走）')
  const banner = byQuery('.handoff-successor-banner')
  ok(!!banner && banner.textContent.includes('已接力到下一阶段'), '历史阶段顶部展示明显接力后继横幅')
  await clickIfPresent(byQuery('.handoff-successor-jump'), '接力横幅跳转按钮可点击')
  await act(async () => { await sleep(20) })
  ok(titleText().includes('阶段 2'), '点击「前往下一阶段」切回阶段 2')
  await unmount()
}

// ================= MCP 通道正文不扫 XML 协议标签，仅结构化动作渲染 ContinueCard =================
{
  section('MCP 通道任务：正文裸 <continue> 不误渲染为接力卡片，结构化 MCP 动作正常渲染 ContinueCard')
  await mount('done', [], () => {
    const taskA = bridge.store.tasks.find((t) => t.id === 'taskA')
    taskA.delegationTransport = 'mcp'
    bridge.setEvents('taskA', [
      { seq: 1, ts: 1_700_000_000_000, kind: 'user', text: '讨论接力标签' },
      { seq: 2, ts: 1_700_000_000_001, kind: 'final', text: '正文直接提及 <continue start="auto">不是真实接力</continue> 不该变卡片。' }
    ])
    // 对照 B：旧历史 MCP 任务无 delegationTransport 字段，但有结构化 action 事件 → 同样禁用 XML 扫描，且结构化 continue 动作正常成卡
    bridge.setEvents('taskB', [
      { seq: 1, ts: 1_700_000_000_000, kind: 'user', text: '真实 MCP 接力' },
      { seq: 2, ts: 1_700_000_000_001, kind: 'status', type: 'agentdeck.action', text: '阶段接力（自动开始）', data: { action: { kind: 'continue', start: 'auto', brief: '真实 MCP 交接简报' } } },
      { seq: 3, ts: 1_700_000_000_002, kind: 'final', text: '总结里顺嘴写 <continue>裸提及</continue> 也不多出一张假卡。' }
    ])
  })
  await openTask('taskA')
  ok(!byQuery('.continue-card'), 'delegationTransport=mcp 时正文裸 <continue> 不渲染假 ContinueCard')
  ok(panel().textContent.includes('<continue start="auto">不是真实接力</continue>'), 'MCP 正文中的裸 <continue> 保留为可读字面量')
  await openTask('taskB')
  const bCards = container.querySelectorAll('.continue-card')
  ok(bCards.length === 1 && bCards[0].textContent.includes('真实 MCP 交接简报'), '结构化 MCP continue 动作正常渲染唯一 ContinueCard，且正文裸标签不再叠出假卡')
  await unmount()
}

console.log(`\n${failures === 0 ? '✅ UI TASK STATE (REAL APP) SMOKE PASSED' : `❌ ${failures} 项断言失败`}`)

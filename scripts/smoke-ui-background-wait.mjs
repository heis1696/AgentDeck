#!/usr/bin/env node
// UI 冒烟：后台任务等待横幅（BackgroundWaitBanner）三态 + WorkerPane 窄栏接线 + taskService 兼容旧 preload。
// 断言：正常等待态（标题/数量/类型标签/任务名+title 完整命令/按钮）、静默预警态（.is-stale + 无新输出提示）、
// 点击回调与 busy 收尾态、canCompleteNow:false 隐藏按钮、清单 +N 折叠、WorkerPane(compact) 全链路与旧 preload 兜底。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }
class ResizeObserverStub { observe() {} unobserve() {} disconnect() {} }
window.ResizeObserver = ResizeObserverStub
globalThis.ResizeObserver = ResizeObserverStub
try { Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true }) } catch {}

const bridgeCalls = []
const bridgeCallRecords = []
window.agentdeck = {
  settings: { get: async () => ({}), set: async (patch) => patch, onUpdated: () => () => {} },
  tasks: {
    events: async () => [],
    onEvent: () => () => {},
    onEventsInvalidated: () => () => {},
    onPermission: () => () => {},
    pendingPermissions: async () => [],
    respondPermission: async () => ({ ok: true }),
    completeBackgroundWait: async (id, opts) => { bridgeCalls.push(id); bridgeCallRecords.push({ id, opts }); return { ok: true } },
    fileDiff: async () => null
  },
  sidecar: { onStatus: () => () => {} }
}

const outfile = path.join(root, 'out/smoke-ui-background-wait.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { BackgroundWaitBanner } from './src/renderer/src/components/task/BackgroundWaitBanner'",
      "export { WorkerPane } from './src/renderer/src/components/task/WorkerPane'",
      "export { TurnTimeline } from './src/renderer/src/components/task/TurnTimeline'",
      "export { buildTurnTimeline, useTurnTimeline } from './src/renderer/src/hooks/turnModel'",
      "export { taskService } from './src/renderer/src/task-service'",
      "export { completeBackgroundWait } from './src/renderer/src/api'",
      "export { ui } from './src/renderer/src/ui/interaction-center'"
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

const { act, createElement, createRoot, BackgroundWaitBanner, WorkerPane, TurnTimeline, buildTurnTimeline, useTurnTimeline, taskService, completeBackgroundWait, ui } = await import(pathToFileURL(outfile).href)
const host = document.getElementById('app')
let reactRoot = createRoot(host)
const render = async (el) => { await act(async () => { reactRoot.render(el); await new Promise((resolve) => setTimeout(resolve, 25)) }) }
const unmount = async () => { await act(async () => { reactRoot.unmount(); reactRoot = createRoot(host) }) }
const click = async (node) => {
  assert.ok(node, '目标按钮存在')
  await act(async () => {
    node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    await Promise.resolve()
  })
}
const buttonByText = (text) => [...host.querySelectorAll('button')].find((b) => b.textContent.includes(text))

const NOW = Date.now()
const bgTask = (over = {}) => ({
  taskId: 'bg-1',
  label: 'Wait for visual run log to be written',
  kind: 'bash',
  command: 'npm run build --watch',
  startedAt: NOW - 95_000,
  lastActivityAt: NOW,
  ...over
})
const wait = (over = {}) => ({
  since: NOW - 95_000,
  lastActivityAt: NOW,
  canCompleteNow: true,
  tasks: [bgTask(), bgTask({ taskId: 'bg-2', label: 'Scan review threads', kind: 'subagent', command: undefined })],
  ...over
})

// 1) taskService → bridge 接线 + 旧版 preload 兜底（先于组件渲染，bridge 在 api.ts 装载时即被引用）
assert.deepEqual(await taskService.completeBackgroundWait('task-1'), { ok: true }, 'taskService 转发 bridge.tasks.completeBackgroundWait')
assert.deepEqual(bridgeCalls, ['task-1'])
const channel = window.agentdeck.tasks.completeBackgroundWait
delete window.agentdeck.tasks.completeBackgroundWait
const fallback = await completeBackgroundWait('task-2')
assert.equal(fallback.ok, false, '旧版 preload 无通道时回执 ok:false')
assert.ok(fallback.error.includes('重启应用后重试'))
window.agentdeck.tasks.completeBackgroundWait = channel

// 2) 正常等待态：标题/数量徽章/等待时长/类型标签/任务名（title=完整命令）+ 跳过按钮
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => {} }))
assert.ok(host.querySelector('.bg-wait-banner[role="status"]'))
const head = host.querySelector('.bg-wait-head').textContent
assert.ok(head.includes('等待后台任务回调'))
assert.ok(head.includes('2 个在跑'))
assert.match(host.querySelector('.bg-wait-elapsed').textContent, /已等待 1m\d+s/)
assert.ok(host.querySelector('.bg-wait-banner.is-stale') === null, '活跃等待态不触发静默预警')
const items = [...host.querySelectorAll('.bg-wait-item')]
assert.equal(items.length, 2)
assert.equal(items[0].querySelector('.bg-wait-kind').textContent, 'bash')
assert.equal(items[1].querySelector('.bg-wait-kind').textContent, 'subagent')
assert.equal(items[0].querySelector('.bg-wait-label').getAttribute('title'), 'npm run build --watch', 'title 悬停展示完整 command')
assert.equal(items[1].querySelector('.bg-wait-label').getAttribute('title'), 'Scan review threads', '无 command 时 title 回退 label')
const skipButton = buttonByText('跳过等待并按当前回复完成')
assert.ok(skipButton)
assert.equal(skipButton.getAttribute('aria-label'), '跳过等待并按当前回复完成')
assert.equal(skipButton.disabled, false)

// 3) 静默预警态：lastActivityAt 超过默认 staleWarnMs（5 分钟）→ .is-stale + 无新输出提示
const STALE_MS = 8 * 60_000
await render(createElement(BackgroundWaitBanner, { wait: wait({ lastActivityAt: NOW - STALE_MS, tasks: [bgTask({ lastActivityAt: NOW - STALE_MS })] }) }))
const staleBanner = host.querySelector('.bg-wait-banner.is-stale')
assert.ok(staleBanner, '静默预警加深横幅')
assert.ok(staleBanner.querySelector('.bg-wait-stale-note').textContent.includes('无新输出'), '提示可跳过残留进程')
assert.match(staleBanner.querySelector('.bg-wait-stale-note').textContent, /持续 8m/)

// 3b) staleWarnMs 覆写：8 分钟静默但阈值 10 分钟 → 不预警
await render(createElement(BackgroundWaitBanner, { wait: wait({ lastActivityAt: NOW - STALE_MS }), staleWarnMs: 10 * 60_000 }))
assert.ok(host.querySelector('.bg-wait-banner.is-stale') === null, 'staleWarnMs 覆写生效')

// 3c) M4 progress='stalled' 投影：即使 silentMs < staleWarnMs，监测器停滞信号也立即激活 .is-stale 提醒
await render(createElement(BackgroundWaitBanner, { wait: wait({ progress: 'stalled', lastActivityAt: NOW - 10_000 }), staleWarnMs: 10 * 60_000 }))
assert.ok(host.querySelector('.bg-wait-banner.is-stale'), 'M4：wait.progress=stalled 立即激活静默停滞横幅提醒')

// 4) 点击触发 onCompleteNow；busy=true 禁用并显示「正在收尾…」
let completions = 0
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => { completions += 1 } }))
await click(buttonByText('跳过等待并按当前回复完成'))
assert.equal(completions, 1)
await render(createElement(BackgroundWaitBanner, { wait: wait(), onCompleteNow: () => { completions += 1 }, busy: true }))
const busyButton = buttonByText('正在收尾…')
assert.ok(busyButton, '提交中显示正在收尾')
assert.equal(busyButton.disabled, true, '提交中禁用按钮')
await click(busyButton)
assert.equal(completions, 1, '禁用态点击不触发回调')

// 5) canCompleteNow: false → 隐藏跳过按钮
await render(createElement(BackgroundWaitBanner, { wait: wait({ canCompleteNow: false }), onCompleteNow: () => { completions += 1 } }))
assert.equal(buttonByText('跳过等待并按当前回复完成'), undefined)
assert.ok(host.querySelector('.bg-wait-actions') === null, "host.querySelector('.bg-wait-actions') 应为 null")

// 6) 清单最多 5 条，超出折叠「+N 个」
const manyTasks = Array.from({ length: 7 }, (_, i) => bgTask({ taskId: `bg-${i}`, label: `后台任务 ${i}`, kind: i % 2 ? 'subagent' : 'bash', command: undefined }))
await render(createElement(BackgroundWaitBanner, { wait: wait({ tasks: manyTasks }) }))
assert.equal(host.querySelectorAll('.bg-wait-item').length, 6, '展示前 5 条 + 1 条折叠行')
assert.ok(host.textContent.includes('+2 个'))

// 7) WorkerPane（compact）接线：running 子单带 backgroundWait → 横幅出现，点击走完整链路到 bridge
await unmount()
bridgeCalls.length = 0
const paneTask = {
  id: 'pane-task',
  title: '后台等待的子单',
  prompt: 'PANE PROMPT',
  workdir: 'C:/workspace',
  backend: 'codex',
  status: 'running',
  createdAt: 1,
  startedAt: NOW,
  backgroundWait: wait()
}
await render(createElement(WorkerPane, { taskId: paneTask.id, tasks: [paneTask], onOpen: () => {} }))
const paneBanner = host.querySelector('.worker-pane .bg-wait-banner')
assert.ok(paneBanner, 'WorkerPane 窄栏渲染等待横幅')
assert.ok(paneBanner.classList.contains('is-compact'), 'compact 标记生效')
await click(paneBanner.querySelector('.bg-wait-actions .btn'))
assert.deepEqual(bridgeCalls, ['pane-task'], '一键跳过走 taskService → bridge 全链路')

// 8) 失败回执走 ui.toast.error
window.agentdeck.tasks.completeBackgroundWait = async () => ({ ok: false, error: '残留进程清理失败' })
await click(paneBanner.querySelector('.bg-wait-actions .btn'))
assert.ok(ui.getState().toasts.some((t) => t.text.includes('残留进程清理失败')), '失败经 toast.error 透出')

// ==================== M3 三态与时间线监测回归 ====================
window.agentdeck.tasks.completeBackgroundWait = async (id, opts) => { bridgeCalls.push(id); bridgeCallRecords.push({ id, opts }); return { ok: true } }

// 9) 态 A：phase === 'in-turn', canCompleteNow: false（严禁出现跳过按钮与静默预警）
await unmount()
let inTurnClicks = 0
await render(createElement(BackgroundWaitBanner, {
  wait: wait({
    phase: 'in-turn',
    canCompleteNow: false,
    since: NOW - 42_000,
    lastActivityAt: NOW - 10 * 60_000,
    tasks: [bgTask({ liveness: 'alive', outputBytes: 12698, label: '运行 stage6 全量验证门' })]
  }),
  onCompleteNow: () => { inTurnClicks += 1 }
}))
const inTurnBanner = host.querySelector('.bg-wait-banner.is-in-turn')
assert.ok(inTurnBanner, '态 A 渲染 .is-in-turn')
assert.ok(host.querySelector('.bg-wait-banner.is-stale') === null, '态 A 不触发 .is-stale 静默预警')
assert.ok(inTurnBanner.textContent.includes('工具执行中 · 关联后台任务运行中'), '态 A 标题正确')
assert.ok(inTurnBanner.textContent.includes('回合结束后可操作跳过'), '态 A 副提示正确')
assert.match(inTurnBanner.querySelector('.bg-wait-elapsed').textContent, /已观测 42s/)
assert.equal(inTurnBanner.querySelector('.bg-wait-liveness.is-alive')?.textContent, '存活')
assert.equal(inTurnBanner.querySelector('.bg-wait-bytes')?.textContent, '12.4 KB')
assert.ok(host.querySelector('.bg-wait-actions') === null, '态 A 严禁渲染 .bg-wait-actions 跳过按钮')
assert.equal(inTurnClicks, 0)

// 10) 态 C：phase === 'orphaned', canCompleteNow: false + fileClue（存活未知与文件线索分离 + 人工处置按钮）
let orphanDismissals = 0
const fullLogPath = 'C:\\Users\\admin\\AppData\\Local\\Temp\\zcode-bg-exec_9f2a.log'
await render(createElement(BackgroundWaitBanner, {
  wait: wait({
    phase: 'orphaned',
    canCompleteNow: false,
    tasks: [bgTask({
      label: '运行 stage6 全量验证门',
      liveness: 'unknown',
      orphaned: true,
      fileClue: {
        outputPath: fullLogPath,
        exists: true,
        bytes: 18637,
        hasNewOutput: true,
        tailPreview: 'PASS smoke:persistence (34/34)'
      }
    })]
  }),
  onCompleteNow: () => { orphanDismissals += 1 }
}))
const orphanBanner = host.querySelector('.bg-wait-banner.is-orphaned')
assert.ok(orphanBanner, '态 C 渲染 .is-orphaned')
assert.ok(host.querySelector('.bg-wait-banner.is-stale') === null, '态 C 不触发 .is-stale')
assert.ok(orphanBanner.textContent.includes('重启后失管 · 后台任务状态未知'))
assert.ok(orphanBanner.textContent.includes('1 个失管'))
const unknownPill = orphanBanner.querySelector('.bg-wait-liveness.is-unknown')
const clueBox = orphanBanner.querySelector('.bg-wait-clue')
assert.equal(unknownPill?.textContent, '存活未知', '态 C 显示存活未知胶囊')
assert.ok(clueBox, '态 C 渲染独立 .bg-wait-clue 区')
assert.equal(unknownPill.contains(clueBox), false, '文件线索区不在存活未知胶囊内部')
assert.equal(clueBox.contains(unknownPill), false, '存活未知胶囊不在文件线索区内部')
assert.ok(clueBox.textContent.includes('输出文件线索（不代表进程存活）'))
assert.ok(clueBox.textContent.includes('检测到新增输出'))
assert.equal(clueBox.querySelector('.bg-wait-bytes')?.textContent, '18.2 KB')
assert.equal(clueBox.querySelector('.bg-wait-clue-path')?.getAttribute('title'), fullLogPath, '路径完整 title 保留')
assert.equal(clueBox.querySelector('.bg-wait-clue-tail')?.textContent, 'PASS smoke:persistence (34/34)')
const orphanBtn = buttonByText('已知晓，收起提示')
assert.ok(orphanBtn, '态 C 渲染人工处置按钮「已知晓，收起提示」')
assert.equal(orphanBtn.getAttribute('aria-label'), '确认已知晓并收起失管后台任务提示')
await click(orphanBtn)
assert.equal(orphanDismissals, 1, '点击「已知晓，收起提示」触发 onCompleteNow')

// 10b) 态 C 文件不存在分支
await render(createElement(BackgroundWaitBanner, {
  wait: wait({
    phase: 'orphaned',
    canCompleteNow: false,
    tasks: [bgTask({
      label: '缺失文件任务',
      fileClue: { outputPath: fullLogPath, exists: false }
    })]
  }),
  onCompleteNow: () => {}
}))
assert.ok(host.querySelector('.bg-wait-clue').textContent.includes('文件不存在或不可读'), '文件不存在时显示不可读提示')
assert.ok(host.querySelector('.bg-wait-clue-tail') === null, '文件不存在时不渲染 tailPreview')

// 11) 非 running（如 status: 'failed'）的 WorkerPane：带 phase: 'orphaned' 展示横幅，带 post-turn 绝不展示横幅
await unmount()
bridgeCalls.length = 0
bridgeCallRecords.length = 0
const failedOrphanTask = {
  ...paneTask,
  id: 'failed-orphan-task',
  runId: 'run-orphan-1',
  status: 'failed',
  backgroundWait: wait({
    phase: 'orphaned',
    canCompleteNow: false,
    tasks: [bgTask({ label: '失管测试任务', liveness: 'unknown', orphaned: true })]
  })
}
await render(createElement(WorkerPane, { taskId: failedOrphanTask.id, tasks: [failedOrphanTask], onOpen: () => {} }))
const failedOrphanBanner = host.querySelector('.worker-pane .bg-wait-banner.is-orphaned')
assert.ok(failedOrphanBanner, '非 running 的 WorkerPane 带 phase: orphaned 时展示横幅')
await click(failedOrphanBanner.querySelector('.bg-wait-actions .btn'))
assert.deepEqual(bridgeCalls, ['failed-orphan-task'], '非 running 失管 WorkerPane 点击收起走 completeBackgroundWait 全链路')
assert.deepEqual(bridgeCallRecords.at(-1)?.opts, {
  action: 'dismiss-orphaned',
  runId: 'run-orphan-1',
  since: failedOrphanTask.backgroundWait.since
}, 'WorkerPane 失管按钮必须携带 action=dismiss-orphaned + runId + since 防跨运行误触')

await unmount()
const failedPostTurnTask = {
  ...paneTask,
  id: 'failed-post-turn-task',
  status: 'failed',
  backgroundWait: wait({ phase: 'post-turn', canCompleteNow: true })
}
await render(createElement(WorkerPane, { taskId: failedPostTurnTask.id, tasks: [failedPostTurnTask], onOpen: () => {} }))
assert.ok(host.querySelector('.worker-pane .bg-wait-banner') === null, '非 running 的 WorkerPane 带普通 post-turn 时绝不展示横幅')

// 11b) readOnly 会议视图即使任务带 phase: 'orphaned' 也绝不展示横幅
await unmount()
await render(createElement(WorkerPane, {
  taskId: failedOrphanTask.id,
  tasks: [failedOrphanTask],
  onOpen: () => {},
  readOnly: true,
  execution: { runId: 'run-1', turnId: 'turn-1' }
}))
assert.ok(host.querySelector('.worker-pane .bg-wait-banner') === null, 'readOnly 会议视图绝不展示后台等待横幅')

// 12) TurnTimeline 真实 JSX 渲染：回合内折叠 monitor + 回合外 detachedMonitors（含窗口截断隔离与文件线索分离）
await unmount()
const timelineEvents = [
  { seq: 1, ts: NOW - 120_000, kind: 'user', text: '第 1 轮问题' },
  {
    seq: 2,
    ts: NOW - 110_000,
    kind: 'monitor',
    text: '后台任务开始观察',
    data: {
      schema: 1,
      monitorId: 'mon-in-turn',
      monitorKind: 'background-task',
      phase: 'started',
      target: { type: 'background-task', id: 'bg-in', label: '回合内验证命令', kind: 'bash' },
      liveness: 'alive',
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs: 0
    }
  },
  {
    seq: 3,
    ts: NOW - 60_000,
    kind: 'monitor',
    text: '后台任务已完成',
    data: {
      schema: 1,
      monitorId: 'mon-in-turn',
      monitorKind: 'background-task',
      phase: 'ended',
      target: { type: 'background-task', id: 'bg-in', label: '回合内验证命令', kind: 'bash' },
      liveness: 'dead',
      progress: 'advancing',
      evidenceKind: 'target-result',
      elapsedMs: 50_000,
      exit: 'settled',
      reasonCode: 'all-terminal',
      targetOutcome: 'succeeded'
    }
  },
  { seq: 4, ts: NOW - 55_000, kind: 'final', text: '第 1 轮答复完成' },
  {
    seq: 5,
    ts: NOW - 10_000,
    kind: 'monitor',
    text: '重启后未确认终态，标记为失管',
    data: {
      schema: 1,
      monitorId: 'mon-reconciled',
      monitorKind: 'background-task',
      phase: 'changed',
      target: { type: 'background-task', id: 'bg-orphan', label: '重启前后台脚本', kind: 'bash' },
      liveness: 'unknown',
      progress: 'quiet',
      evidenceKind: 'process-identity',
      elapsedMs: 0,
      reconciled: true,
      orphaned: true,
      fileClue: {
        outputPath: fullLogPath,
        exists: true,
        bytes: 18637,
        hasNewOutput: true,
        tailPreview: 'PASS smoke:persistence (34/34)'
      }
    }
  },
  { seq: 6, ts: NOW - 5_000, kind: 'user', text: '续聊第 2 轮' },
  { seq: 7, ts: NOW - 1_000, kind: 'final', text: '续聊正常回复' }
]
const timelineModel = buildTurnTimeline(timelineEvents, '')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-task', title: '时间线监测', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: timelineModel.turns,
  detachedMonitors: timelineModel.detachedMonitors,
  activeNav: 1,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
const inTurnWorklog = host.querySelector('#turn-0 .worklog')
assert.ok(inTurnWorklog, '回合 #1 内监测归并进 .worklog')
assert.equal(inTurnWorklog.hasAttribute('open'), false, '已完成回合的 .worklog 默认折叠（无 open 属性）')
const inTurnDetails = inTurnWorklog.querySelector('.monitor-group')
assert.ok(inTurnDetails, '回合 #1 的 .monitor-group 位于 .worklog 内部')
assert.equal(inTurnDetails.hasAttribute('open'), false, '时间线监测组默认折叠（无 open 属性）')
const inTurnFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(inTurnFinal, '回合 #1 存在最终汇报消息')
assert.ok(
  (inTurnWorklog.compareDocumentPosition(inTurnFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '#turn-0 .worklog 在 DOM 顺序上严格位于最终汇报消息之前'
)
const inTurnWorklogSummary = inTurnWorklog.querySelector('summary').textContent
assert.equal(inTurnWorklogSummary.includes('次调用'), false, '.worklog 摘要不把 monitor 误计入「次调用」')
assert.ok(inTurnWorklogSummary.includes('后台任务'), '.worklog 摘要包含后台任务芯片')
assert.ok(inTurnDetails.querySelector('summary').textContent.includes('后台任务'))
assert.ok(inTurnDetails.querySelector('summary').textContent.includes('回合内验证命令'))
assert.ok(inTurnDetails.querySelector('summary').textContent.includes('已结束 · 成功'))
assert.ok(inTurnDetails.querySelector('summary').textContent.includes('2 条记录'))
assert.ok(
  [...host.querySelectorAll('#turn-0 .monitor-group')].every((el) => Boolean(el.closest('.worklog'))),
  '严禁出现游离在 .worklog 之外、排在消息后的回合内 .monitor-group'
)
assert.ok(host.querySelector('#turn-1 .monitor-group') === null, '续聊回合 #2 不含迟到或重启对账监测记录')

const detachedStrip = host.querySelector('.monitor-detached-strip')
assert.ok(detachedStrip, '渲染回合外独立区 .monitor-detached-strip')
assert.ok(detachedStrip.querySelector('.monitor-detached-badge')?.textContent.includes('重启对账 · 回合外'))
const detachedDetails = detachedStrip.querySelector('details.monitor-group')
assert.ok(detachedDetails && !detachedDetails.hasAttribute('open'), '回合外监测条同样默认折叠')
const detachedPill = detachedDetails.querySelector('.monitor-pill.is-unknown')
assert.ok(detachedPill?.textContent.includes('失管 · 存活未知'))
await act(async () => {
  detachedDetails.setAttribute('open', '')
  await Promise.resolve()
})
const detachedBody = detachedDetails.querySelector('.monitor-body')
const detachedEntry = detachedBody.querySelector('.monitor-entry')
const detachedClue = detachedBody.querySelector('.bg-wait-clue')
assert.ok(detachedEntry && detachedClue, '展开后包含条目与独立输出文件线索区')
assert.equal(detachedEntry.contains(detachedClue), false, '文件线索区作为兄弟节点严格独立于存活未知条目')
assert.ok(detachedClue.textContent.includes('输出文件线索（不代表进程存活）'))
assert.ok(detachedClue.textContent.includes('PASS smoke:persistence (34/34)'))

// 12b) 窗口化越界保护：afterTurnIndex < firstVisible 的旧 detached 不泄漏进最近 30 回合窗口
const manyTurns = Array.from({ length: 35 }, (_, i) => ({
  userText: `Q${i}`,
  firstSeq: i * 10 + 1,
  sysNotes: [],
  usage: null,
  done: true,
  streamed: '',
  items: [{ type: 'final', text: `A${i}` }]
}))
const windowedDetached = [
  { afterTurnIndex: -1, group: { ...timelineModel.detachedMonitors[0].group, monitorId: 'mon-leading-hidden', target: { ...timelineModel.detachedMonitors[0].group.target, label: '前置隐藏记录' } } },
  { afterTurnIndex: 2, group: { ...timelineModel.detachedMonitors[0].group, monitorId: 'mon-old-hidden', target: { ...timelineModel.detachedMonitors[0].group.target, label: '旧窗口隐藏记录' } } },
  { afterTurnIndex: 34, group: { ...timelineModel.detachedMonitors[0].group, monitorId: 'mon-recent-tail', target: { ...timelineModel.detachedMonitors[0].group.target, label: '当前窗口尾部记录' } } }
]
await render(createElement(TurnTimeline, {
  task: { id: 'tl-window', title: '长会话', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: manyTurns,
  detachedMonitors: windowedDetached,
  activeNav: 34,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
const visibleStrips = [...host.querySelectorAll('.monitor-detached-strip')]
assert.equal(visibleStrips.length, 1, '窗口化后仅渲染窗口内的 1 条 detached，旧窗口外记录不泄漏')
assert.ok(visibleStrips[0].textContent.includes('当前窗口尾部记录'), '窗口化后渲染的必须是窗口内目标记录 mon-recent-tail')
assert.equal(visibleStrips[0].textContent.includes('旧窗口隐藏记录'), false)
const expandWindowBtn = host.querySelector('.turn-window-expand')
if (expandWindowBtn) {
  await click(expandWindowBtn)
  const expandedStrips = [...host.querySelectorAll('.monitor-detached-strip')]
  assert.equal(expandedStrips.length, 3, '展开全部回合后显示全部 3 条 detached 记录')
  assert.ok(expandedStrips[0].textContent.includes('前置隐藏记录'))
  assert.ok(expandedStrips[1].textContent.includes('旧窗口隐藏记录'))
  assert.ok(expandedStrips[2].textContent.includes('当前窗口尾部记录'))
}

// 12c) 工作过程内按 seq 混排：tool(started, 2) → monitor(worktree-build, 3) → tool(result, 4) → final(5)
await unmount()
const interleavedModel = buildTurnTimeline([
  { seq: 1, ts: NOW - 50_000, kind: 'user', text: '建树并派单' },
  { seq: 2, ts: NOW - 48_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'started', args: 'worker-a' } },
  {
    seq: 3,
    ts: NOW - 47_000,
    kind: 'monitor',
    text: '建工作树完成',
    data: {
      schema: 1,
      monitorId: 'mon-wt-seq3',
      monitorKind: 'worktree-build',
      phase: 'ended',
      target: { type: 'worktree-build', id: 'wt-seq3', label: 'agentdeck/t_wt1' },
      liveness: 'dead',
      progress: 'advancing',
      evidenceKind: 'target-result',
      elapsedMs: 1200,
      exit: 'settled',
      reasonCode: 'all-terminal',
      targetOutcome: 'succeeded'
    }
  },
  { seq: 4, ts: NOW - 45_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'result', ok: true, durationMs: 1400 } },
  { seq: 5, ts: NOW - 44_000, kind: 'final', text: '已完成建树与派单' }
], '')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-interleaved', title: 'seq混排', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: interleavedModel.turns,
  detachedMonitors: interleavedModel.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
const interleavedWorklog = host.querySelector('#turn-0 .worklog')
const interleavedFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(interleavedWorklog && interleavedFinal)
assert.ok(
  (interleavedWorklog.compareDocumentPosition(interleavedFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '混排工作过程整体位于 final 之前'
)
assert.ok(interleavedWorklog.querySelector('summary').textContent.includes('1 次调用'))
assert.ok(interleavedWorklog.querySelector('summary').textContent.includes('建工作树 1'))
const interleavedRows = [...interleavedWorklog.querySelector('.worklog-body').children]
assert.equal(interleavedRows.length, 3, '.worklog-body 按序包含 3 个混排条目')
assert.ok(interleavedRows[0].classList.contains('tool'), '第 1 项为 tool(started)')
assert.ok(interleavedRows[1].classList.contains('monitor-group'), '第 2 项为 monitor(worktree-build)')
assert.ok(interleavedRows[1].querySelector('.monitor-ts')?.textContent.length > 0, '嵌套监测行首含对齐时间戳')
assert.ok(interleavedRows[2].classList.contains('tool-result'), '第 3 项为 tool(result)')

// 12d) 同回合异步收尾：final 后才落盘/结束的后台任务，running 实时可见，done 收敛进消息上方的折叠块；双 work 块套外层 .turn-process-fold
await unmount()
const asyncTailStartEvents = [
  { seq: 1, ts: NOW - 30_000, kind: 'user', text: '启动后台验证' },
  { seq: 2, ts: NOW - 28_000, kind: 'final', text: '主体答复已先发出' },
  {
    seq: 3,
    ts: NOW - 27_000,
    kind: 'monitor',
    text: '后台任务运行中',
    data: {
      schema: 1,
      monitorId: 'mon-async-tail',
      monitorKind: 'background-task',
      phase: 'started',
      target: { type: 'background-task', id: 'bg-async', label: 'npm run smoke:stage6', kind: 'bash' },
      liveness: 'alive',
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs: 0
    }
  }
]
const asyncTailRunning = buildTurnTimeline(asyncTailStartEvents, '')
assert.equal(asyncTailRunning.detachedMonitors.length, 0, '同回合异步收尾不进入 detachedMonitors')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-async-tail', title: '异步收尾', status: 'running', prompt: '', workdir: '', backend: 'zcode' },
  turns: asyncTailRunning.turns,
  detachedMonitors: asyncTailRunning.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
assert.ok(host.querySelector('.monitor-detached-strip') === null, 'running 异步收尾零误弹 detached-strip')
assert.ok(host.querySelector('.turn-process-fold') === null, 'running 异步收尾不套外层折叠')
const liveTailWorklog = host.querySelector('#turn-0 .worklog')
assert.ok(liveTailWorklog && liveTailWorklog.hasAttribute('open'), 'running 同回合异步收尾 worklog 实时展开')
assert.ok(liveTailWorklog.querySelector('.tool-chip.is-monitor.is-live')?.textContent.includes('后台任务 1'), '存活监测芯片带 .is-live')

const asyncTailDone = buildTurnTimeline([
  ...asyncTailStartEvents,
  {
    seq: 4,
    ts: NOW - 20_000,
    kind: 'monitor',
    text: '后台任务已结束',
    data: {
      schema: 1,
      monitorId: 'mon-async-tail',
      monitorKind: 'background-task',
      phase: 'ended',
      target: { type: 'background-task', id: 'bg-async', label: 'npm run smoke:stage6', kind: 'bash' },
      liveness: 'dead',
      progress: 'advancing',
      evidenceKind: 'target-result',
      elapsedMs: 7000,
      exit: 'settled',
      reasonCode: 'all-terminal',
      targetOutcome: 'succeeded'
    }
  }
], '')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-async-tail', title: '异步收尾', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: asyncTailDone.turns,
  detachedMonitors: asyncTailDone.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
assert.ok(host.querySelector('.monitor-detached-strip') === null, 'done 后零误弹 detached-strip')
assert.ok(host.querySelector('#turn-0 .turn-process-fold') === null, '仅 1 个 work 块 + 1 条最终回复时不套无意义外层 .turn-process-fold')
const foldedTailWorklog = host.querySelector('#turn-0 .worklog')
const foldedTailFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(foldedTailWorklog && foldedTailFinal, 'done 后直接以单个 .worklog 渲染在最终回复上方')
assert.equal(foldedTailWorklog.hasAttribute('open'), false, '收拢后默认折叠')
assert.ok(
  (foldedTailWorklog.compareDocumentPosition(foldedTailFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '异步收尾收敛的 .worklog 严格位于最终回复之前'
)
assert.ok(
  [...host.querySelectorAll('#turn-0 .monitor-group')].every((el) => Boolean(el.closest('.worklog'))),
  'done 后消息下方零尾巴监测'
)

// 12d-2) [work(前置), final, work(异步建树)] 双 work 块在 done 后套外层 .turn-process-fold，展开保留 2 个各自折叠的 .worklog
await unmount()
const dualWorkAsyncEvents = [
  { seq: 1, ts: NOW - 20_000, kind: 'user', text: '前置读取并异步建树' },
  { seq: 2, ts: NOW - 19_000, kind: 'tool', text: 'Read', data: { phase: 'started', args: 'src/main.ts' } },
  { seq: 3, ts: NOW - 18_500, kind: 'tool', text: 'Read', data: { phase: 'result', ok: true, durationMs: 12 } },
  { seq: 4, ts: NOW - 18_000, kind: 'final', text: '主体答复完成，后台已触发异步建树。' },
  {
    seq: 5,
    ts: NOW - 17_500,
    kind: 'monitor',
    text: '开始建工作树',
    data: {
      schema: 1,
      monitorId: 'mon-async-wt',
      monitorKind: 'worktree-build',
      phase: 'started',
      target: { type: 'worktree-build', id: 'wt-async', label: 'agentdeck/t_async_wt' },
      liveness: 'alive',
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs: 0
    }
  },
  {
    seq: 6,
    ts: NOW - 16_000,
    kind: 'monitor',
    text: '建工作树完成',
    data: {
      schema: 1,
      monitorId: 'mon-async-wt',
      monitorKind: 'worktree-build',
      phase: 'ended',
      target: { type: 'worktree-build', id: 'wt-async', label: 'agentdeck/t_async_wt' },
      liveness: 'dead',
      progress: 'advancing',
      evidenceKind: 'target-result',
      elapsedMs: 1500,
      exit: 'settled',
      reasonCode: 'all-terminal',
      targetOutcome: 'succeeded'
    }
  }
]
const dualWorkAsyncModel = buildTurnTimeline(dualWorkAsyncEvents, '')
assert.equal(dualWorkAsyncModel.detachedMonitors.length, 0, '双 work 异步建树不进入 detachedMonitors')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-dual-async', title: '双work异步建树', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: dualWorkAsyncModel.turns,
  detachedMonitors: dualWorkAsyncModel.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
assert.ok(host.querySelector('.monitor-detached-strip') === null, "host.querySelector('.monitor-detached-strip') 应为 null")
const dualFold = host.querySelector('#turn-0 .turn-process-fold')
const dualFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(dualFold && dualFinal, '双 work 块 done 后套外层 .turn-process-fold 位于 final 正上方')
assert.equal(dualFold.hasAttribute('open'), false, '外层 .turn-process-fold 默认收起')
assert.ok((dualFold.compareDocumentPosition(dualFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
assert.ok(
  dualFold.querySelector('summary').textContent.includes('2 段工作过程')
  && dualFold.querySelector('summary').textContent.includes('1 次调用')
  && dualFold.querySelector('summary').textContent.includes('建工作树 1')
)
assert.ok(host.querySelector('#turn-0 .worklog') === null, '外层折叠态不挂载内层 .worklog')
await click(dualFold.querySelector('summary'))
assert.equal(dualFold.hasAttribute('open'), true)
const dualWorklogs = [...dualFold.querySelectorAll('.turn-process-fold-body > details.worklog')]
assert.equal(dualWorklogs.length, 2, '展开后内部原样保留 2 个折叠的 .worklog')
assert.equal(dualWorklogs[0].hasAttribute('open'), false, '前置 .worklog 默认折叠')
assert.equal(dualWorklogs[1].hasAttribute('open'), false, '异步建树 .worklog 默认折叠')
assert.ok(dualWorklogs[0].querySelector('.log-line.tool') && dualWorklogs[0].textContent.includes('Read'))
const dualWtMonitor = dualWorklogs[1].querySelector('.monitor-group')
assert.ok(
  dualWtMonitor && dualWtMonitor.textContent.includes('建工作树') && dualWtMonitor.textContent.includes('agentdeck/t_async_wt'),
  '第 2 个 .worklog 内含 worktree-build .monitor-group'
)

// 12e) 单回合多过程外层叠加折叠与守卫（pendingQuestion / failed 不提前折叠）
await unmount()
const multiProcEvents = [
  { seq: 1, ts: NOW - 40_000, kind: 'user', text: '排查并改造时间线' },
  { seq: 2, ts: NOW - 39_000, kind: 'text', text: '中间1：先读取源码定位问题。' },
  { seq: 3, ts: NOW - 38_000, kind: 'tool', text: 'Read', data: { phase: 'started', args: 'src/a.ts' } },
  { seq: 4, ts: NOW - 37_000, kind: 'tool', text: 'Read', data: { phase: 'result', ok: true, durationMs: 15 } },
  { seq: 5, ts: NOW - 36_000, kind: 'text', text: '中间2：定位完成，开始修改并运行后台验证。' },
  { seq: 6, ts: NOW - 35_000, kind: 'tool', text: 'Edit', data: { phase: 'started', args: 'src/b.ts' } },
  { seq: 7, ts: NOW - 34_000, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, durationMs: 25 } },
  {
    seq: 8,
    ts: NOW - 33_000,
    kind: 'monitor',
    text: '后台验证启动',
    data: {
      schema: 1,
      monitorId: 'mon-mp-bg',
      monitorKind: 'background-task',
      phase: 'started',
      target: { type: 'background-task', id: 'bg-mp', label: 'smoke:ui', kind: 'bash' },
      liveness: 'alive',
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs: 0
    }
  },
  {
    seq: 9,
    ts: NOW - 30_000,
    kind: 'monitor',
    text: '后台验证通过',
    data: {
      schema: 1,
      monitorId: 'mon-mp-bg',
      monitorKind: 'background-task',
      phase: 'ended',
      target: { type: 'background-task', id: 'bg-mp', label: 'smoke:ui', kind: 'bash' },
      liveness: 'dead',
      progress: 'advancing',
      evidenceKind: 'target-result',
      elapsedMs: 3000,
      exit: 'settled',
      reasonCode: 'all-terminal',
      targetOutcome: 'succeeded'
    }
  },
  { seq: 10, ts: NOW - 29_000, kind: 'status', type: 'agentdeck.action', text: '⚡ 委派', data: { action: { kind: 'delegate', to: 'Codex', reason: '回归', prompt: '跑回归验证' } } },
  { seq: 11, ts: NOW - 28_000, kind: 'final', text: '最终汇报：全部改造与验证已完成。' }
]
const multiProcModel = buildTurnTimeline(multiProcEvents, '')
const renderMultiProc = (taskPatch) => render(createElement(TurnTimeline, {
  task: { id: 'tl-multiproc', title: '单回合多过程', prompt: '', workdir: '', backend: 'claude', ...taskPatch },
  turns: multiProcModel.turns,
  detachedMonitors: multiProcModel.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))

await renderMultiProc({ status: 'running' })
assert.ok(host.querySelector('.turn-process-fold') === null, 'running 时单回合多过程无外层 .turn-process-fold，平铺展开')
assert.ok(host.textContent.includes('中间1：先读取源码定位问题。'))
assert.ok(host.textContent.includes('中间2：定位完成，开始修改并运行后台验证。'))
assert.ok(host.querySelector('.turn-action .delegate-card'), 'running 时协作卡直接展开')

await renderMultiProc({ status: 'done' })
const singleFold = host.querySelector('#turn-0 .turn-process-fold')
const singleFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(singleFold && singleFinal, 'done 时单回合多过程收拢为唯一外层 .turn-process-fold')
assert.equal(singleFold.hasAttribute('open'), false, '外层折叠默认关闭')
assert.ok(host.querySelector('#turn-0 .turn-process-fold-body') === null, '折叠态不挂载 .turn-process-fold-body')
assert.equal(host.querySelectorAll('#turn-0 .worklog').length, 0, '折叠态主画布零内层 .worklog')
assert.equal(host.querySelectorAll('#turn-0 .bubble.agent').length, 1, '折叠态主画布仅露最后一条汇报消息')
assert.equal(host.querySelectorAll('#turn-0 > .bubble.agent').length, 1, '主画布直接子级仅保留最后一条汇报消息')
assert.ok(singleFinal.textContent.includes('最终汇报：全部改造与验证已完成。'))
assert.ok(
  (singleFold.compareDocumentPosition(singleFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '外层折叠块位于最终汇报消息正上方'
)
const foldSummaryText = singleFold.querySelector('summary').textContent
assert.ok(
  foldSummaryText.includes('执行过程')
  && foldSummaryText.includes('2 条回复')
  && foldSummaryText.includes('2 段工作过程')
  && foldSummaryText.includes('2 次调用')
  && foldSummaryText.includes('1 项协作')
  && foldSummaryText.includes('后台任务 1')
  && foldSummaryText.includes('展开')
)
await click(singleFold.querySelector('summary'))
assert.equal(singleFold.hasAttribute('open'), true, '点击摘要展开外层折叠块')
assert.ok(singleFold.querySelector('.turn-process-toggle-hint')?.textContent.includes('收起'))
const foldChildren = [...singleFold.querySelector('.turn-process-fold-body').children]
assert.equal(foldChildren.length, 5, '展开后按原序保留 2 条模型回复 + 2 个 .worklog + 1 张委派卡')
assert.ok(foldChildren[0].classList.contains('bubble') && foldChildren[0].classList.contains('agent') && foldChildren[0].textContent.includes('中间1'))
assert.ok(foldChildren[1].tagName === 'DETAILS' && foldChildren[1].classList.contains('worklog') && !foldChildren[1].hasAttribute('open'), '第 1 个内层 .worklog 原样保留且默认收起')
assert.ok(foldChildren[1].textContent.includes('Read'))
assert.ok(foldChildren[2].classList.contains('bubble') && foldChildren[2].classList.contains('agent') && foldChildren[2].textContent.includes('中间2'))
assert.ok(foldChildren[3].tagName === 'DETAILS' && foldChildren[3].classList.contains('worklog') && !foldChildren[3].hasAttribute('open'), '第 2 个内层 .worklog 原样保留且默认收起')
assert.ok(foldChildren[3].querySelector('.monitor-group') && foldChildren[3].textContent.includes('smoke:ui'), '第 2 个内层 .worklog 内含后台任务 .monitor-group')
assert.ok(foldChildren[4].classList.contains('turn-action') && foldChildren[4].querySelector('.delegate-card') && foldChildren[4].textContent.includes('Codex'))
await click(foldChildren[3].querySelector('summary'))
assert.equal(foldChildren[3].hasAttribute('open'), true, '按需可继续点开第 2 个内层 .worklog 查看工具与监测明细')
assert.equal(singleFold.hasAttribute('open'), true, '点开内层 .worklog 不影响外层折叠保持展开')

// 守卫：done + pendingQuestion.status === 'pending' 不提前折叠
await renderMultiProc({
  status: 'done',
  pendingQuestion: { questionId: 'q-1', status: 'pending', questions: [{ question: '选方案', options: ['A', 'B'] }] }
})
assert.ok(host.querySelector('.turn-process-fold') === null, 'pendingQuestion=pending 时不提前折叠')
assert.ok(host.querySelector('.turn-action .delegate-card'), 'pendingQuestion=pending 时保留平铺过程项')

// 守卫：failed 失败态不强制折叠中间过程
await renderMultiProc({ status: 'failed' })
assert.ok(host.querySelector('.turn-process-fold') === null, 'failed 失败态不强制折叠中间过程')
assert.ok(host.textContent.includes('中间1：先读取源码定位问题。'))

// 守卫：无中间回复且最多 1 段 work + 结构化协议卡片时，不套外层 .turn-process-fold，直接外露协议卡片
await unmount()
const singleActionTurn = buildTurnTimeline([
  { seq: 1, ts: NOW - 15_000, kind: 'user', text: '进入下一阶段' },
  { seq: 2, ts: NOW - 14_000, kind: 'tool', text: 'Read', data: { phase: 'started', args: 'docs/plan.md' } },
  { seq: 3, ts: NOW - 13_500, kind: 'tool', text: 'Read', data: { phase: 'result', ok: true, durationMs: 10 } },
  { seq: 4, ts: NOW - 13_000, kind: 'status', type: 'agentdeck.action', text: '阶段接力', data: { action: { kind: 'continue', start: 'auto', brief: '阶段 2 简报' } } },
  { seq: 5, ts: NOW - 12_000, kind: 'final', text: '已完成阶段 1 交接。' }
], '')
await render(createElement(TurnTimeline, {
  task: { id: 'tl-single-action', title: '单轮接力', status: 'done', prompt: '', workdir: '', backend: 'claude' },
  turns: singleActionTurn.turns,
  detachedMonitors: singleActionTurn.detachedMonitors,
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
assert.ok(host.querySelector('.turn-process-fold') === null, '单 work + action + final 不套外层 .turn-process-fold')
assert.ok(host.querySelector('#turn-0 .worklog'), '保留内层折叠 .worklog')
assert.ok(host.querySelector('#turn-0 .continue-card')?.textContent.includes('阶段 2 简报'), '外露 .continue-card 供直接阅读')

// 12f) 多轮自动回灌外层叠加折叠、TurnMinimap / 搜索联动自动展开与 detached 隔离守卫
await unmount()
const multiRoundEvents = [
  { seq: 1, ts: NOW - 90_000, kind: 'user', text: '重构' },
  { seq: 2, ts: NOW - 89_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'started', args: 'worker-1' } },
  { seq: 3, ts: NOW - 88_000, kind: 'tool', text: 'agentdeck_dispatch_worker', data: { phase: 'result', ok: true, durationMs: 30 } },
  { seq: 4, ts: NOW - 87_000, kind: 'final', text: '已派单' },
  { seq: 5, ts: NOW - 87_000, kind: 'usage', data: { inputTokens: 100, outputTokens: 20 } },
  { seq: 6, ts: NOW - 60_000, kind: 'status', type: 'agentdeck.feedback', text: '第 1 轮结果已回灌', data: { channel: 'delegate', boundary: 'turn-start' } },
  { seq: 7, ts: NOW - 58_000, kind: 'final', text: '第一单通过' },
  { seq: 8, ts: NOW - 58_000, kind: 'usage', data: { inputTokens: 200, outputTokens: 30 } },
  { seq: 9, ts: NOW - 30_000, kind: 'status', type: 'agentdeck.feedback', text: '第 2 轮结果已回灌', data: { channel: 'delegate', boundary: 'turn-start' } },
  { seq: 10, ts: NOW - 25_000, kind: 'final', text: '全部重构完成' },
  { seq: 11, ts: NOW - 25_000, kind: 'usage', data: { inputTokens: 300, outputTokens: 40 } }
]
const multiRoundModel = buildTurnTimeline(multiRoundEvents, '')
assert.equal(multiRoundModel.turns.length, 3, '多轮回灌产出 3 个逻辑回合')
const multiRoundNavCalls = []
const renderMultiRound = (status, extra = {}) => render(createElement(TurnTimeline, {
  task: { id: 'tl-multiround', title: '多轮回灌', status, prompt: '', workdir: '', backend: 'claude' },
  turns: multiRoundModel.turns,
  detachedMonitors: extra.detachedMonitors ?? multiRoundModel.detachedMonitors,
  activeNav: 2,
  following: true,
  onFollowLatest: () => {},
  onNavigate: (idx) => multiRoundNavCalls.push(idx),
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))

await renderMultiRound('running')
assert.equal(host.querySelectorAll('.turn').length, 3, 'running 时 3 个 .turn 均平铺展开')

await renderMultiRound('done')
assert.equal(host.querySelectorAll('.turn').length, 1, 'done 时多轮自动回灌响应组收拢为 1 个可见 .turn')
assert.ok(host.querySelector('.turn-index').textContent.includes('回合 01–03'), '页眉展示跨轮范围 回合 01–03')
const mrFold = host.querySelector('.turn-process-fold')
const mrFinal = host.querySelector('.bubble.agent.is-final')
assert.ok(mrFold && mrFinal)
assert.equal(mrFold.hasAttribute('open'), false, '多轮外层折叠默认收起')
assert.ok(mrFold.querySelector('summary').textContent.includes('共 3 轮'), 'summary 显示共 3 轮')
assert.ok(mrFinal.textContent.includes('全部重构完成'), '主画布直接展示最后一轮最终汇报')
assert.ok(mrFinal.querySelector('.bubble-usage')?.textContent.includes('690 tokens'), '多轮组合并统计全部 turn.usage')
assert.ok(host.querySelector('#turn-1') === null, '未展开时 DOM 中零隐藏子轮 #turn-1（不干扰 activeNav）')
assert.ok(host.querySelector('#turn-2') === null, '未展开时 DOM 中零隐藏子轮 #turn-2')

// TurnMinimap 点击第 2 轮自动展开并挂载 #turn-1、触发 onNavigate(1)
const minimapItems = host.querySelectorAll('.chat-minimap-item')
assert.equal(minimapItems.length, 3, 'TurnMinimap 仍保留 3 个逻辑回合刻度')
await click(minimapItems[1])
assert.equal(mrFold.hasAttribute('open'), true, '导航跳入子轮时自动展开外层 .turn-process-fold')
const mountedTurn0 = mrFold.querySelector('.turn-process-fold-body > .turn-process-round')
const mountedTurn1 = host.querySelector('#turn-1')
const mountedTurn2 = host.querySelector('#turn-2')
assert.ok(mountedTurn0 && mountedTurn0.querySelector('details.worklog') && !mountedTurn0.querySelector('details.worklog').hasAttribute('open'), '第 1 轮保留原本的默认收起 .worklog')
assert.ok(mountedTurn0.querySelector('.bubble.agent')?.textContent.includes('已派单'), '第 1 轮保留原本的模型回复 .bubble.agent')
assert.ok(mountedTurn1 && mountedTurn1.classList.contains('turn-process-round'), '#turn-1 就位为 .turn-process-round')
assert.ok(mountedTurn1.textContent.includes('回合 02') && mountedTurn1.textContent.includes('第 1 轮结果已回灌'))
assert.ok(mountedTurn1.querySelector('.bubble.agent')?.textContent.includes('第一单通过'), '#turn-1 内部原样保留模型回复 .bubble.agent')
assert.ok(mountedTurn2 && mountedTurn2.textContent.includes('回合 03') && mountedTurn2.textContent.includes('第 2 轮结果已回灌'))
assert.deepEqual(multiRoundNavCalls, [1], '子轮就位后回调 onNavigate(1)')

// 手动关闭不被锁定 + 页内搜索 gotoMatch 跳入子轮同样自动展开
await click(mrFold.querySelector('summary'))
assert.equal(mrFold.hasAttribute('open'), false, '导航自动展开后仍允许用户手动收起')
assert.ok(host.querySelector('#turn-1') === null, '手动收起后子轮再次卸载')
await click(host.querySelector('.chat-search-trigger'))
const mrSearchInput = host.querySelector('.chat-search-bar input')
await act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(mrSearchInput, '第一单通过')
  mrSearchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
})
await act(async () => {
  mrSearchInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  await Promise.resolve()
})
assert.equal(mrFold.hasAttribute('open'), true, '页内搜索跳入子轮时同样自动展开外层 .turn-process-fold')
assert.ok(host.querySelector('#turn-1'), '搜索跳转后 #turn-1 就位')
assert.equal(multiRoundNavCalls.at(-1), 1, '搜索跳转子轮后触发 onNavigate(1)')

// I15 隔离守卫：回合间若存在 detachedMonitors，绝不跨过独立横幅强行合并响应组
await renderMultiRound('done', {
  detachedMonitors: [{ afterTurnIndex: 0, group: timelineModel.detachedMonitors[0].group }]
})
assert.equal(host.querySelectorAll('.turn').length, 2, 'detachedMonitors 隔断第 1 轮与第 2–3 轮，绝不跨越重启对账横幅强行合并')
assert.ok(host.querySelector('.monitor-detached-strip'), '独立横幅保留在两段响应组之间')

// 12g) 真实事件串：回灌后正文早于 CLI、协议、监测及空 final 尾轮。
await unmount()
const tailEvents = [
  ...multiRoundEvents,
  { seq: 12, ts: NOW, kind: 'status', text: 'codex init' },
  { seq: 13, ts: NOW, kind: 'tool', text: '尾部检查' },
  { ...multiProcEvents.at(-2), seq: 14 },
  { ...asyncTailStartEvents[2], seq: 15 },
  { seq: 16, ts: NOW, kind: 'status', text: '收尾状态' }
]
const tailCalls = []
const renderTail = (events, status = 'done', props = {}) => render(createElement(TurnTimeline, {
  task: { id: 'tail', status, backend: 'codex' },
  ...buildTurnTimeline(events, ''), activeNav: 0, following: true,
  onFollowLatest: () => {}, onNavigate: idx => tailCalls.push(idx),
  onRewind: () => {}, logRef: { current: null }, onScroll: () => {}, ...props
}))
// 排序不依赖外层折叠。普通 status 留在原轮，tool 打开无正文尾轮。
const orderedEvents = [
  { seq: 1, ts: NOW, kind: 'user', text: '排序测试' },
  { seq: 2, ts: NOW, kind: 'tool', text: '检查' },
  { seq: 3, ts: NOW, kind: 'final', text: '排序报告' },
  { seq: 4, ts: NOW, kind: 'status', text: '补充收尾' },
  { seq: 5, ts: NOW, kind: 'tool', text: '尾轮检查' }
]
for (const patch of [
  { status: 'running' }, { status: 'queued' }, { status: 'failed' }, { status: 'cancelled' },
  { status: 'done', pendingQuestion: { status: 'pending' } },
  { status: 'done', backgroundWait: wait() }
]) {
  for (const size of [4, 5]) {
    await renderTail(orderedEvents.slice(0, size), patch.status, { task: { id: 'ordering', backend: 'codex', ...patch } })
    const answer = host.querySelector('.bubble.agent.is-final')
    assert.ok(answer && answer.textContent.includes('排序报告'))
    assert.equal(host.textContent.split('排序报告').length, 2, '正文只展示一次')
    const logs = [...host.querySelectorAll('.worklog')]
    assert.equal(logs.length, size - 2, '平铺时保留全部工作段')
    assert.ok(logs.every(log => log.compareDocumentPosition(answer) & window.Node.DOCUMENT_POSITION_FOLLOWING),
      `${patch.status} 下 ${size} 个事件的收尾工作应全部排在正文前`)
    if (patch.status === 'running') assert.ok(logs.at(-1).open, '运行中尾段实时可见')
    const expected = patch.pendingQuestion ? '待回答' : patch.backgroundWait ? '等待后台任务'
      : { failed: '失败', cancelled: '已取消' }[patch.status]
    if (expected) assert.equal([...host.querySelectorAll('.turn-state')].at(-1).textContent, expected)
  }
}
await renderTail(orderedEvents)
assert.ok(host.querySelector('.turn-process-fold:not([open]) + .is-final'), '完成后自动合并')
const reconciledTail = [
  ...orderedEvents.slice(0, 4),
  { ...timelineEvents.find(event => event.data?.reconciled), seq: 5 },
  { ...orderedEvents[4], seq: 6 }
]
await renderTail(reconciledTail)
assert.ok(host.querySelector('.turn-process-fold + .is-final'), '回合外记录不能切掉同请求无正文尾轮')
assert.equal(host.querySelectorAll('.monitor-detached-strip').length, 1)
assert.ok(!host.querySelector('.turn .monitor-detached-strip'), '对账横幅保持独立')
await click(host.querySelector('.turn-process-fold summary'))
assert.equal(host.querySelectorAll('.turn-process-fold .worklog').length, 3)
assert.ok(host.querySelector('#turn-1 .worklog'), '保留尾轮定位')
await renderTail([...reconciledTail, { seq: 7, ts: NOW, kind: 'user', text: '新请求' }, { ...orderedEvents[4], seq: 8 }])
assert.ok(host.querySelector('#turn-0 + .monitor-detached-strip + #turn-2 .worklog'), '横幅和新用户输入之后的工作仍独立')
await unmount()
await renderTail([...orderedEvents.slice(0, 4), { seq: 5, ts: NOW, kind: 'usage', data: { outputTokens: 27 } },
  { ...orderedEvents[4], seq: 6 }], 'running')
assert.equal(host.querySelectorAll('.bubble-usage').length, 1)
assert.match(host.querySelector('#turn-1 .is-final .bubble-usage').textContent, /27 tokens/)
await click(host.querySelector('.chat-search-trigger'))
const movedInput = host.querySelector('.chat-search-bar input')
await act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(movedInput, '排序报告')
  movedInput.dispatchEvent(new window.Event('input', { bubbles: true }))
})
await act(async () => movedInput.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
assert.ok(host.querySelector('#turn-1 .is-final[data-search-focus]'), '搜索原回合定位到移到尾轮的回复')
await unmount()
await renderTail([...orderedEvents, { seq: 6, ts: NOW, kind: 'text', text: '继续工作' }], 'running')
assert.ok(host.querySelector('#turn-0 .is-final') && host.querySelector('#turn-1 .streaming'), '新正文开始时上一轮回复归位，流式正文留在当前轮')
await unmount()
for (const status of ['running', 'queued', 'failed', 'cancelled']) {
  await renderTail(tailEvents, status)
  assert.ok(host.querySelector('.turn-process-fold') === null, "host.querySelector('.turn-process-fold') 应为 null")
  assert.ok(host.querySelector('#turn-3 .delegate-card'))
}
await renderTail(tailEvents)
const tailFold = host.querySelector('#turn-0 .turn-process-fold')
assert.ok(tailFold && !tailFold.open)
assert.ok(tailFold.nextElementSibling.matches('.bubble.agent.is-final'))
assert.match(tailFold.nextElementSibling.textContent, /全部重构完成/)
assert.equal(host.querySelectorAll('.turn').length, 1)
await click(host.querySelectorAll('.chat-minimap-item')[3])
assert.equal(tailCalls.at(-1), 3)
assert.ok(host.querySelector('#turn-3 .delegate-card'))
assert.ok(host.querySelector('#turn-3 .worklog .monitor-group'))
assert.match(tailFold.textContent, /收尾状态/)
assert.match(tailFold.textContent, /第一单通过/)
assert.equal(host.textContent.split('全部重构完成').length, 2, '展开后正文仍只出现一次')
await click(tailFold.querySelector('summary'))
const emptyTail = [...tailEvents, { seq: 17, ts: NOW, kind: 'final', text: '  ' }]
await renderTail(emptyTail)
assert.ok(host.querySelector('.turn-process-fold') === tailFold, "host.querySelector('.turn-process-fold') 应为 tailFold")
assert.equal(tailFold.open, false, '手动折叠后空终态不得重开')
await unmount()
await renderTail(emptyTail, 'running', { snapshotOnly: true, snapshotStatus: 'done' })
assert.ok(host.querySelector('.turn-process-fold:not([open]) + .bubble.agent.is-final'))
assert.ok(host.querySelector('.turn-rewind-inline') === null, "host.querySelector('.turn-rewind-inline') 应为 null")
await renderTail(emptyTail, 'done', { snapshotOnly: true, snapshotStatus: 'running' })
assert.ok(host.querySelector('.turn-process-fold') === null, "host.querySelector('.turn-process-fold') 应为 null")

const directTail = [
  { seq: 1, ts: NOW, kind: 'user', text: '验证' },
  { seq: 2, ts: NOW, kind: 'final', text: '验证通过' },
  { ...multiProcEvents.at(-2), seq: 3 },
  { seq: 4, ts: NOW, kind: 'tool', text: '迟到工作' }
]
await renderTail(directTail)
assert.ok(host.querySelector('.turn-process-fold') === null, "host.querySelector('.turn-process-fold') 应为 null")
assert.equal(host.querySelectorAll('.worklog').length, 1)
assert.ok(host.querySelector('#turn-1 .delegate-card'))
assert.ok(host.querySelector('.worklog:not([open])').compareDocumentPosition(host.querySelector('.is-final')) & window.Node.DOCUMENT_POSITION_FOLLOWING)
await renderTail([directTail[0], { ...directTail[1], kind: 'text' }, ...directTail.slice(2)])
assert.ok(host.querySelector('.turn-action + .worklog + .bubble.agent.is-final'))
assert.ok(host.querySelector('.streaming') === null, "host.querySelector('.streaming') 应为 null")
await renderTail([...directTail, { seq: 5, ts: NOW, kind: 'user', text: '另一个问题' }, { seq: 6, ts: NOW, kind: 'tool', text: '新工作' }])
assert.equal(host.querySelectorAll('.turn').length, 2)
assert.match(host.querySelector('#turn-2').textContent, /新工作/)
assert.doesNotMatch(host.querySelector('#turn-0').textContent, /新工作/)

// 追问后保持已经合并的历史，非正常关闭必须明确标记，不能误报成功。
const priorSpanEvents = [
  { ...tailEvents[0], data: { requestSpan: { id: 'rsp_old', opened: true } } },
  ...tailEvents.slice(1),
  { seq: 17, ts: NOW, kind: 'user', text: '新请求', data: { requestSpan: { id: 'rsp_new', opened: true } } }
]
await renderTail(tailEvents, 'done', { task: { id: 'prior', status: 'done', backend: 'codex' } })
const priorFold = host.querySelector('#turn-0 .turn-process-fold')
assert.ok(priorFold && !priorFold.open)
for (const [closeState, label] of Object.entries({ incomplete: '未完成', cancelled: '已取消', superseded: '已中断', settled: '已完成' })) {
  const spans = [{ id: 'rsp_old', segmentId: 'seg_old', origin: 'create', openedAt: NOW - 30_000, closedAt: NOW, closeState }]
  await renderTail(priorSpanEvents, 'running', {
    task: { id: 'prior', status: 'running', backend: 'codex', dispatchLedger: { v: 1, spans, records: [] } }
  })
  assert.ok(host.querySelector('#turn-0 .turn-process-fold') === priorFold && !priorFold.open)
  assert.equal(host.querySelector('#turn-0 .turn-state').textContent, label)
  assert.equal(Boolean(host.querySelector('#turn-0 .turn-state.is-done')), closeState === 'settled')
  assert.equal(Boolean(host.querySelector('#turn-0 [aria-label="已完成"]')), closeState === 'settled')
  assert.ok(priorFold.nextElementSibling.matches('.is-final'))
  assert.match(host.querySelector('#turn-4').textContent, /新请求/)
}

// 窗口切在 30 轮以上的收尾组内部时，仍从同一请求起点渲染，导航能挂载尾轮。
const longTail = [...tailEvents, ...Array.from({ length: 32 }, (_, i) => ({ seq: 17 + i, ts: NOW, kind: 'final', text: '' }))]
await renderTail(longTail)
assert.ok(host.querySelector('#turn-0 .turn-process-fold + .is-final'))
await click(host.querySelectorAll('.chat-minimap-item')[32])
assert.ok(host.querySelector('#turn-32'))
assert.equal(tailCalls.at(-1), 32)

// 兼容兜底：外部手造 Turn 直接写 turn.monitors 而未写入任一 work.monitors 时，同样归并进 .worklog 且不落到消息后
await unmount()
const handcraftedTurn = {
  userText: '手造回合',
  firstSeq: 1,
  sysNotes: [],
  usage: null,
  done: true,
  streamed: '',
  items: [{ type: 'final', text: '手造答复' }],
  monitors: [timelineModel.turns[0].monitors[0]]
}
await render(createElement(TurnTimeline, {
  task: { id: 'tl-handcrafted', title: '手造兜底', status: 'done', prompt: '', workdir: '', backend: 'zcode' },
  turns: [handcraftedTurn],
  detachedMonitors: [],
  activeNav: 0,
  following: true,
  onFollowLatest: () => {},
  onNavigate: () => {},
  onRewind: () => {},
  logRef: { current: null },
  onScroll: () => {}
}))
const hcWorklog = host.querySelector('#turn-0 .worklog')
const hcFinal = host.querySelector('#turn-0 .bubble.agent.is-final')
assert.ok(hcWorklog && hcFinal)
assert.ok(hcWorklog.querySelector('.monitor-group'), '手造 turn.monitors 归并进 .worklog')
assert.ok(
  (hcWorklog.compareDocumentPosition(hcFinal) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
  '手造 turn.monitors 的 .worklog 位于最终答复之前'
)

// 13) useTurnTimeline 增量缓存与 buildTurnTimeline 全量构建逐字等价（追加 / 同 seq 中间替换 / 冻结前缀替换+追加 / prepend / 结构化动作去重翻转）
await unmount()
const cacheSnapshots = []
function CacheProbe({ events, prompt }) {
  const model = useTurnTimeline(events, prompt)
  cacheSnapshots.push(model)
  return null
}
const progressiveEvents = [
  { seq: 1, ts: 1, kind: 'monitor', text: '前置对账', data: { schema: 1, monitorId: 'mon-0', monitorKind: 'background-task', phase: 'changed', target: { type: 'background-task', id: 'bg-0' }, liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', elapsedMs: 0, reconciled: true, orphaned: true } },
  { seq: 2, ts: 2, kind: 'user', text: 'R1' },
  { seq: 3, ts: 3, kind: 'monitor', text: 'R1 观察', data: { schema: 1, monitorId: 'mon-r1', monitorKind: 'background-task', phase: 'started', target: { type: 'background-task', id: 'bg-r1' }, liveness: 'alive', progress: 'advancing', evidenceKind: 'target-status', elapsedMs: 0 } },
  { seq: 4, ts: 4, kind: 'final', text: 'R1 done' },
  { seq: 5, ts: 5, kind: 'user', text: 'R2' },
  { seq: 6, ts: 6, kind: 'final', text: 'R2 done' },
  { seq: 7, ts: 7, kind: 'user', text: 'R3' },
  { seq: 8, ts: 8, kind: 'final', text: 'R3 done' },
  { seq: 9, ts: 9, kind: 'user', text: 'R4' },
  { seq: 10, ts: 10, kind: 'text', text: 'R4 流式' }
]
await render(createElement(CacheProbe, { events: progressiveEvents, prompt: 'p' }))
const appendedEvents = [
  ...progressiveEvents,
  { seq: 11, ts: 11, kind: 'monitor', text: 'mon-r1 迟到终态', data: { schema: 1, monitorId: 'mon-r1', monitorKind: 'background-task', phase: 'ended', target: { type: 'background-task', id: 'bg-r1' }, liveness: 'alive', progress: 'quiet', evidenceKind: 'exit', elapsedMs: 9000, exit: 'settled', reasonCode: 'all-terminal', targetOutcome: 'succeeded' } },
  { seq: 12, ts: 12, kind: 'text', text: '继续' }
]
await render(createElement(CacheProbe, { events: appendedEvents, prompt: 'p' }))
assert.deepEqual(cacheSnapshots.at(-1), buildTurnTimeline(appendedEvents, 'p'), 'useTurnTimeline 增量缓存切片后与全量构建 100% 一致')

// 13b) 同 seq 等长中间替换（eventMerge 真实场景）：[user, monitor(started), text] 中间替换为 reconciled/orphaned
const interiorBase = [
  { seq: 1, ts: 1, kind: 'user', text: 'Q1' },
  { seq: 2, ts: 2, kind: 'monitor', text: '启动', data: { schema: 1, monitorId: 'mon-mid', monitorKind: 'background-task', phase: 'started', target: { type: 'background-task', id: 'bg-mid' }, liveness: 'alive', progress: 'advancing', evidenceKind: 'target-status', elapsedMs: 0 } },
  { seq: 3, ts: 3, kind: 'text', text: '流式正文' }
]
await render(createElement(CacheProbe, { events: interiorBase, prompt: 'p' }))
const interiorReplaced = [
  interiorBase[0],
  { seq: 2, ts: 2, kind: 'monitor', text: '重启对账', data: { schema: 1, monitorId: 'mon-mid', monitorKind: 'background-task', phase: 'changed', target: { type: 'background-task', id: 'bg-mid' }, liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', elapsedMs: 0, reconciled: true, orphaned: true } },
  interiorBase[2]
]
await render(createElement(CacheProbe, { events: interiorReplaced, prompt: 'p' }))
assert.deepEqual(cacheSnapshots.at(-1), buildTurnTimeline(interiorReplaced, 'p'), '同 seq 等长中间替换必须刷新缓存并转入 detachedMonitors')
assert.equal(cacheSnapshots.at(-1).detachedMonitors.length, 1)

// 13c) 冻结前缀中间替换 + 尾部追加：不得复用旧冻结前缀
const prefixReplacedAndAppended = [
  appendedEvents[0],
  appendedEvents[1],
  { seq: 3, ts: 3, kind: 'monitor', text: 'R1 对账', data: { schema: 1, monitorId: 'mon-r1', monitorKind: 'background-task', phase: 'changed', target: { type: 'background-task', id: 'bg-r1' }, liveness: 'unknown', progress: 'quiet', evidenceKind: 'process-identity', elapsedMs: 0, reconciled: true, orphaned: true } },
  ...appendedEvents.slice(3),
  { seq: 13, ts: 13, kind: 'final', text: 'R4 结束' }
]
await render(createElement(CacheProbe, { events: appendedEvents, prompt: 'p' }))
await render(createElement(CacheProbe, { events: prefixReplacedAndAppended, prompt: 'p' }))
assert.deepEqual(cacheSnapshots.at(-1), buildTurnTimeline(prefixReplacedAndAppended, 'p'), '冻结前缀中间替换并尾部追加必须与全量构建一致')

// 13d) prepend 更早历史事件：必须回退全量并与全量构建一致
const prepended = [
  { seq: 0, ts: 0, kind: 'user', text: 'R0 历史' },
  ...appendedEvents
]
await render(createElement(CacheProbe, { events: prepended, prompt: 'p' }))
assert.deepEqual(cacheSnapshots.at(-1), buildTurnTimeline(prepended, 'p'), 'prepend 历史事件后必须与全量构建一致')

// 13e) 缺省 dedupeXmlDelegates 模式下，前 4 轮含重复 XML 后首次追加结构化 action，整表与全量构建一致
const xmlTurns = [
  { seq: 1, ts: 1, kind: 'user', text: 'T1' },
  { seq: 2, ts: 2, kind: 'final', text: '<delegate to="W">same</delegate>' },
  { seq: 3, ts: 3, kind: 'user', text: 'T2' },
  { seq: 4, ts: 4, kind: 'final', text: '<delegate to="W">same</delegate>' },
  { seq: 5, ts: 5, kind: 'user', text: 'T3' },
  { seq: 6, ts: 6, kind: 'final', text: 'T3 done' },
  { seq: 7, ts: 7, kind: 'user', text: 'T4' },
  { seq: 8, ts: 8, kind: 'text', text: 'T4 streaming' }
]
await render(createElement(CacheProbe, { events: xmlTurns, prompt: 'p' }))
const xmlWithAction = [
  ...xmlTurns,
  { seq: 9, ts: 9, kind: 'status', type: 'agentdeck.action', text: '⚡ 委派', data: { action: { kind: 'delegate', to: 'W', prompt: 'go', childId: 'c1' } } }
]
await render(createElement(CacheProbe, { events: xmlWithAction, prompt: 'p' }))
assert.deepEqual(cacheSnapshots.at(-1), buildTurnTimeline(xmlWithAction, 'p'), '首次追加结构化 action 触发去重口径翻转时必须与全量构建一致')

// 14) 复用同一棵时间线，模拟 CLI 增量输出、迟到事件和切任务。
await unmount()
function RetryTimeline({ events, task }) {
  const model = useTurnTimeline(events, 'p')
  return createElement(TurnTimeline, {
    ...model, task, activeNav: 0, following: true, logRef: { current: null },
    onFollowLatest() {}, onNavigate() {}, onRewind() {}, onScroll() {}
  })
}
const showRetry = (events, task) => render(createElement(RetryTimeline, {
  events, task: { id: 'retry', runId: 'live', title: '重试', prompt: 'p', backend: 'codex', status: 'running', ...task }
}))
const cli = (seq, kind, text, runId = 'live') => ({ seq, kind, text, ts: NOW + seq, execution: { runId, turnId: 't' } })
const lost = [cli(1, 'user', 'p'), cli(2, 'error', 'Reconnecting... 1/5')]
await showRetry(lost)
assert.match(host.querySelector('.worklog[open] .log-line.error').textContent, /Reconnecting/)
const stale = [...lost, cli(3, 'text', '旧运行输出', 'old')]
await showRetry(stale)
assert.ok(host.querySelector('.log-line.error'), '旧运行输出不能清除当前重连')
const live = [...stale, cli(4, 'text', '恢复正文')]
await showRetry(live)
assert.ok(host.querySelector('.streaming') && !host.querySelector('.log-line.error'), '首段正文在 final 前消除错误态')
const history = host.querySelector('details.log-line.status')
assert.ok(history && !history.open)
await click(history.querySelector('summary'))
assert.ok(history.open && history.textContent.includes('Reconnecting'), '仍能展开查看重连原文')
await showRetry([...live, cli(5, 'error', 'Reconnecting... 2/5', 'old')])
assert.ok(host.querySelector('.log-line.error') === null, '旧运行的迟到错误不能点亮当前提示')
const second = [...live, cli(5, 'error', 'Reconnecting... 3/5')]
await showRetry(second)
assert.match(host.querySelector('.log-line.error').textContent, /3\/5/)
await showRetry([...second, { ...cli(6, 'tool', 'Read'), data: { phase: 'started' } }])
assert.ok(host.querySelector('.worklog[open] .tool') && !host.querySelector('.log-line.error'), '工具启动清除重连并保留展开的工作过程')
await showRetry(lost)
await showRetry([cli(1, 'user', 'p'), cli(2, 'text', '同序号新单')], { id: 'other' })
assert.doesNotMatch(host.textContent, /Reconnecting/)
await showRetry([...lost, cli(3, 'error', 'HTTP 401 Unauthorized')], { status: 'failed' })
assert.match(host.textContent, /HTTP 401 Unauthorized/)
assert.ok([...host.querySelectorAll('.log-line.error')].some((line) => line.textContent.includes('401')))
const waiting = [cli(1, 'user', 'p'), cli(2, 'status', '⟳ 限流：退避 60s 后自动重试 1/2（续会话）')]
await showRetry(waiting, { status: 'failed' })
assert.match(host.querySelector('.sys-note').textContent, /退避/)
const requeued = [...waiting, { seq: 3, ts: NOW + 3, kind: 'status', text: '⟳ 自动重试 1/2（限流）· 续会话' }]
await showRetry(requeued, { status: 'queued', runId: undefined })
assert.match(host.querySelector('.sys-note').textContent, /⟳ 自动重试/)
await showRetry([...requeued, cli(4, 'user', 'p', 'new'), cli(5, 'text', '继续', 'new')], { runId: 'new' })
assert.ok(host.querySelector('.sys-note') === null, "host.querySelector('.sys-note') 应为 null")
assert.match(host.textContent, /退避/, '退避日志仍可查')

await act(async () => { reactRoot.unmount() })
dom.window.close()
console.log('✅ UI BACKGROUND WAIT SMOKE PASSED')

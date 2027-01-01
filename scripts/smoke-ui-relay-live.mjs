// 运行中指导与施工控制面板（阶段 3–5）专项：真实 DOM + 受控桥回执。
// 覆盖：施工控制指令（pause/end/emergency 危险确认）、消息逐人回执与撤回、队员上报分列、
// 资源分模型（含未知用量 / 档案 / 连续无进展）、外部动作跨任务聚合（顶层 + 子孙 + continuesFrom
// 上溯）且仅当前顶层可核实（确认未执行二次确认「不会迟到」）、指导目标只含当前运行对象且
// RelayTarget 用 child.runId（owner 仅过滤归属）、折叠非常驻指导区（排队 / 停止并发送指向
// TaskComposer）、无 relayProgress 普通任务可指导与紧急停止、终态仍可见回执与动作、
// 暂停可恢复，TaskComposer 两处 sendFollowUpNow 携带 expected，
// 以及阶段 5 同阶段换会话续做 / 转接不升阶 / 停放态 / 历史兼容 / 首阶段收官 / 核对接力 / SettingsView 移除接力链上限。
// Run with node scripts/smoke-ui-relay-live.mjs.
import assert from 'node:assert/strict'
import path from 'node:path'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div><div id="confirm"></div><div id="toast"></div>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const { document } = window
window.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24 }] }
window.Element.prototype.getClientRects = window.HTMLElement.prototype.getClientRects
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}
const commands = []
const nowCalls = []
const followUpCalls = []
const stubSettings = { maxHandoffChain: 8, worktreeMaxAgeDays: 30, doomLoopThreshold: 3 }
window.agentdeck = {
  platform: 'win32',
  settings: {
    get: async () => stubSettings,
    set: async (patch) => Object.assign(stubSettings, patch),
    onUpdated: () => () => {}
  },
  tasks: {
    relayCommand: async (cmd) => { commands.push(cmd); return { ok: true } },
    sendFollowUpNow: async (taskId, input) => { nowCalls.push([taskId, input]); return { ok: true, interrupted: true } },
    followUp: async (taskId, content, opts) => { followUpCalls.push([taskId, content, opts]); return { ok: true } }
  }
}

const shikiStub = path.resolve(process.cwd(), 'scripts', 'fixtures', 'shiki-stub.ts')
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createElement, act } from 'react'
    import { createRoot } from 'react-dom/client'
    import { ToastHost } from './src/renderer/src/ui/Toasts'
    import { ConfirmHost } from './src/renderer/src/ui/Confirm'
    import { ui } from './src/renderer/src/ui/interaction-center'
    import { RelayLivePanel } from './src/renderer/src/components/task/RelayLivePanel'
    import { TaskComposer } from './src/renderer/src/components/task/TaskComposer'
    import { StageCrumbBar } from './src/renderer/src/components/TaskDetail/StageCrumbBar'
    import { StageBanners } from './src/renderer/src/components/TaskDetail/StageBanners'
    import { useTaskLineage } from './src/renderer/src/components/TaskDetail/useTaskLineage'
    import { useRelayActions } from './src/renderer/src/components/TaskDetail/useRelayActions'
    import { MissionTree } from './src/renderer/src/components/task/MissionTree'
    import { buildRelayChain, buildMissionTree, resolveRelayMetrics } from './src/renderer/src/components/task/missionTreeModel'
    import { RelayConclusionBanner } from './src/renderer/src/components/task/RelayConclusionBanner'
    import { ContextWindowTrigger } from './src/renderer/src/components/task/ContextWindowMonitor'
    import { ActivityTimeline } from './src/renderer/src/components/task/ActivityTimeline'
    import { RightDrawer } from './src/renderer/src/components/task/RightDrawer'
    import { ContinueCard } from './src/renderer/src/components/Markdown'
    import { SettingsView } from './src/renderer/src/components/SettingsView'
    window.harness = {
      createElement, act, createRoot, ToastHost, ConfirmHost, ui,
      RelayLivePanel, TaskComposer, StageCrumbBar, StageBanners, useTaskLineage, useRelayActions,
      MissionTree, buildRelayChain, buildMissionTree, resolveRelayMetrics,
      RelayConclusionBanner, ContextWindowTrigger, ActivityTimeline, RightDrawer, ContinueCard, SettingsView
    }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife',
  loader: { '.css': 'empty' },
  plugins: [{ name: 'stub-shiki', setup(b) { b.onResolve({ filter: /^shiki(\/|$)/ }, () => ({ path: shikiStub })) } }]
})
window.eval(outputFiles[0].text)
const {
  createElement, act, createRoot, ToastHost, ConfirmHost, ui,
  RelayLivePanel, TaskComposer, StageCrumbBar, StageBanners, useTaskLineage, useRelayActions,
  MissionTree, buildRelayChain, buildMissionTree, resolveRelayMetrics,
  RelayConclusionBanner, ContextWindowTrigger, ActivityTimeline, RightDrawer, ContinueCard, SettingsView
} = window.harness

const appRoot = createRoot(document.querySelector('#app'))
const confirmRoot = createRoot(document.querySelector('#confirm'))
const toastRoot = createRoot(document.querySelector('#toast'))
await act(async () => confirmRoot.render(createElement(ConfirmHost)))
await act(async () => toastRoot.render(createElement(ToastHost)))

const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 3) => act(async () => { for (let i = 0; i < rounds; i++) await sleep() })
const render = (patch) => act(async () => appRoot.render(createElement(RelayLivePanel, { ...baseProps, ...patch })))
const panelButton = (text) => [...document.querySelectorAll('.relay-live button')]
  .find((node) => node.textContent.includes(text))
const panelButtonDisabled = (text) => {
  const node = panelButton(text)
  return node === undefined || node.disabled === true
}
  const openGuide = async () => {
    const details = document.querySelector('details.relay-live-guide')
    if (details && !details.open) await click(details.querySelector('summary'))
    return details
  }
const type = (value) => act(async () => {
  const el = document.querySelector('.relay-live-input')
  el.focus()
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const click = (node) => act(async () => node.click())
const confirmDialog = () => document.querySelector('.confirm-dialog')
const confirmDialogConfirm = () => confirmDialog()?.querySelector('.btn.danger, .btn.primary')
const lastCommand = () => commands[commands.length - 1]

const currentMember = {
  id: 'child-1', title: '码手', prompt: '', workdir: '', backend: 'zcode',
  status: 'running', runId: 'child-run-1', delegateOwnerRunId: 'run-9',
  requestSpanId: 'rsp-c1', parentTaskId: 'root-1',
  relayActions: [{ id: 'act-desc', kind: '发消息', target: 'webhook', scope: '外部', taskId: 'child-1', runId: 'child-run-1', at: 106, state: 'unknown' }]
}
const oldMember = {
  id: 'child-old', title: '旧棒画手', prompt: '', workdir: '', backend: 'zcode',
  status: 'running', runId: 'child-run-old', delegateOwnerRunId: 'old-run-0',
  requestSpanId: 'rsp-cold', parentTaskId: 'root-1'
}
const queuedMember = {
  id: 'child-queued', title: '排队码手', prompt: '', workdir: '', backend: 'zcode',
  status: 'queued', runId: undefined, delegateOwnerRunId: 'run-9',
  requestSpanId: 'rsp-cq', parentTaskId: 'root-1'
}
const doneMember = {
  id: 'child-2', title: '画手', prompt: '', workdir: '', backend: 'zcode',
  status: 'done', runId: 'child-run-2', delegateOwnerRunId: 'run-9',
  requestSpanId: 'rsp-c2', parentTaskId: 'root-1'
}
const prevStageTask = {
  id: 'prev-root', title: '旧棒领队', prompt: '', workdir: '', backend: 'zcode',
  status: 'done', runId: 'prev-run', requestSpanId: 'rsp-prev',
  relayActions: [{ id: 'act-prev', kind: '推送', target: 'origin/old', scope: '历史', taskId: 'prev-root', runId: 'prev-run', at: 90, state: 'unknown' }]
}
const baseRootTask = {
  id: 'root-1', title: '领队任务', prompt: '', workdir: '', backend: 'zcode',
  status: 'running', runId: 'run-9', requestSpanId: 'rsp-1', sessionId: 'sess-1',
  continuousRelay: true, continuesFrom: 'prev-root',
  relayProgress: {
    rootTaskId: 'root-1', source: 'user', startedAt: 10, reason: '用户开启持续施工',
    stage: 3, stageTaskId: 'root-1', planVersion: 2, requirementVersion: 7,
    state: 'active', latestEvidence: 'A9 通过', nextStep: '进入阶段 4'
  },
  relayGuard: { decision: 'correct', reason: '同一阶段重复提交相同进度', fingerprint: 'fp-1' },
  relayMessages: [
    {
      id: 'msg-1', taskId: 'root-1', runId: 'run-9', requestSpanId: 'rsp-1', requirementVersion: 7,
      action: 'guide', content: '保留原来的导出格式。', at: 100,
      receipts: [
        { taskId: 'root-1', runId: 'run-9', requestSpanId: 'rsp-1', state: 'delivered', at: 101 },
        { taskId: 'child-1', runId: 'child-run-1', requestSpanId: 'rsp-c1', state: 'queued', detail: '等待安全执行点', at: 102 }
      ]
    },
    {
      id: 'msg-2', taskId: 'root-1', runId: 'run-9', requestSpanId: 'rsp-1', requirementVersion: 7,
      action: 'blocker', content: '缺少样例，已暂停相关验证。', at: 103, receipts: []
    }
  ],
  relayResources: {
    models: [
      { model: '模型A', durationMs: 720000, tokens: 18210, idleMs: 120000, idleTokens: 1024 },
      { model: '模型B', durationMs: 180000 }
    ],
    archiveBytes: 43008, idleStages: 1
  },
  relayActions: [
    { id: 'act-1', kind: '推送', target: 'origin/main', scope: 'repo', taskId: 'root-1', runId: 'run-9', at: 104, state: 'unknown' },
    { id: 'act-1b', kind: '发布', target: 'npm', scope: '包', taskId: 'root-1', runId: 'run-9', at: 104, state: 'unknown' },
    { id: 'act-inflight', kind: '迁移', target: 'db', scope: 'db', taskId: 'root-1', runId: 'run-9', at: 105, state: 'inflight' },
    { id: 'act-2', kind: '数据迁移', target: 'db-main', scope: 'db', taskId: 'root-1', runId: 'run-9', at: 105, state: 'confirmed', receipt: '200 OK' }
  ]
}
const baseProps = {
  rootTask: baseRootTask, rootId: 'root-1',
  tasks: [baseRootTask, currentMember, oldMember, queuedMember, doneMember, prevStageTask],
  onSentFollowUp: () => { nowCalls.sent = (nowCalls.sent ?? 0) + 1 },
  onRefreshEvents: async () => {}
}

try {
  // ---- 1. 渲染：阶段标签 / 防空转 / 资源 / 消息回执 ----
  await render({})
  const text = () => document.querySelector('.relay-live').textContent
  assert.ok(text().includes('第 3 阶段'), '阶段号入头部')
  assert.ok(text().includes('施工中'), 'active 态标签')
  assert.ok(text().includes('防空转 · 纠偏：同一阶段重复提交相同进度'), 'relayGuard.reason 可见')
  assert.ok(text().includes('档案 42 KB'), '档案占用进 summary')
  assert.ok(text().includes('连续 1 阶段无进展'), '连续无进展阶段进 summary')
  assert.ok(text().includes('18,210 Token'), 'Token 千分位')
  assert.ok(text().includes('无进展消耗 2 分钟 · 1,024 Token'), '分模型无进展消耗')
  assert.ok(text().includes('用量未知'), '缺失 Token 字段标未知')
  assert.ok(text().includes('保留原来的导出格式。'), '用户指导正文')
  assert.ok(text().includes('队长 · 已送达'), '队长回执')
  assert.ok(text().includes('码手 · 排队中，等待安全执行点'), '队员排队回执带降级原因')
  assert.ok(text().includes('队员上报 · 阻塞') && text().includes('缺少样例，已暂停相关验证。'), '队员上报分列呈现')
  assert.equal(document.querySelectorAll('details.relay-live-section[open]').length, 2, '有未决内容时默认展开，资源统计与指导框默认收起')

  // ---- 2. 指导区折叠非常驻：无排队 / 停止并发送按钮，指向 TaskComposer ----
  assert.equal(document.querySelectorAll('details.relay-live-guide').length, 1, '指导区常驻入口唯一且折叠')
  assert.equal(document.querySelector('details.relay-live-guide').open, false, '指导输入默认不展开')
  assert.equal(panelButton('排队发送'), undefined, '面板不再提供排队发送入口')
  assert.equal(panelButton('停止并发送'), undefined, '面板不再提供停止并发送入口')
  assert.ok(text().includes('完成后发送') && text().includes('停止并发送'), '引导使用 TaskComposer 既有入口')
  for (const label of ['暂停', '结束施工', '紧急停止']) {
    assert.ok(panelButton(label) && !panelButton(label).disabled, `运行中施工控制可用：${label}`)
  }

  // ---- 3. 指导目标：只含当前运行对象；RelayTarget 用 child.runId（owner 仅过滤归属） ----
  await openGuide()
  const targetText = document.querySelector('.relay-live-targets').textContent
  assert.ok(targetText.includes('队长') && targetText.includes('码手'), '队长与当前运行队员可选')
  assert.ok(!targetText.includes('旧棒画手'), '旧团队队员不出现（owner 不归属当前 runId）')
  assert.ok(!targetText.includes('排队码手'), '尚未运行的队员不出现')
  assert.ok(!targetText.includes('画手'), '已结束队员不出现')
  await type('阶段 4 先补回归测试')
  await click(panelButton('立即指导'))
  await settle()
  let guide = lastCommand()
  assert.equal(guide.action, 'guide')
  assert.equal(guide.content, '阶段 4 先补回归测试')
  assert.equal(guide.requirementVersion, 7)
  assert.deepEqual(JSON.parse(JSON.stringify(guide.targets)), [
    { taskId: 'root-1', runId: 'run-9', requestSpanId: 'rsp-1' },
    { taskId: 'child-1', runId: 'child-run-1', requestSpanId: 'rsp-c1' }
  ], 'targets 显式且用 child.runId / child.requestSpanId 寻址')
  assert.equal(document.querySelector('.relay-live-input').value, '', '送达受理后清空草稿')
  // 取消勾选队员后 targets 只剩队长
  const memberCheckbox = [...document.querySelectorAll('.relay-live-target input')].find((node) =>
    node.closest('.relay-live-target').textContent.includes('码手'))
  await click(memberCheckbox)
  await type('只通知队长')
  await click(panelButton('立即指导'))
  await settle()
  guide = lastCommand()
  assert.deepEqual(JSON.parse(JSON.stringify(guide.targets)), [{ taskId: 'root-1', runId: 'run-9', requestSpanId: 'rsp-1' }],
    '取消勾选后 targets 收窄为队长')

  // ---- 4. 撤回未送达指导 ----
  const withdrawButtons = [...document.querySelectorAll('.relay-live button')].filter((node) => node.textContent.includes('撤回待送达'))
  assert.equal(withdrawButtons.length, 1, '仅未送达指导带撤回按钮')
  await click(withdrawButtons[0])
  await settle()
  assert.equal(lastCommand().action, 'withdraw')
  assert.equal(lastCommand().referenceId, 'msg-1', 'withdraw 传消息 id')
  assert.equal(lastCommand().taskId, 'root-1')
  assert.equal(lastCommand().runId, 'run-9')
  assert.equal(lastCommand().requestSpanId, 'rsp-1')
  assert.equal(lastCommand().requirementVersion, 7)

  // ---- 5. 外部动作跨任务聚合：顶层可核实，子孙 / 历史只读；已核实回执不再常驻列表 ----
  const actionsText = document.querySelector('#relay-live-actions-summary').closest('details').textContent
  assert.ok(actionsText.includes('推送') && actionsText.includes('来源：领队任务'), '当前顶层未知动作可核实并标来源')
  assert.ok(actionsText.includes('发消息') && actionsText.includes('来源：码手'), '子孙动作聚合展示')
  assert.ok(actionsText.includes('来源：旧棒领队'), 'continuesFrom 上溯历史动作聚合展示')
  assert.ok(!actionsText.includes('数据迁移'), '已确认成功动作不进未决列表（只读回执语义交给消息流）')
  const descRow = [...document.querySelectorAll('.relay-live-action')].find((node) => node.textContent.includes('发消息'))
  assert.ok(descRow.querySelector('button'), '当前负责人可以核实子单结果')
  const prevRow = [...document.querySelectorAll('.relay-live-action')].find((node) => node.textContent.includes('来源：旧棒领队'))
  assert.ok(prevRow.querySelector('button'), '当前负责人可核实历史动作')
  const inflightRow = [...document.querySelectorAll('.relay-live-action')].find((node) => node.textContent.includes('迁移'))
  assert.ok(inflightRow.textContent.includes('执行中'), 'inflight 动作只读展示')

  // ---- 6. 核实：确认成功直发；确认未执行需二次确认（尝试终止且不收迟到回执） ----
  await click(panelButton('已确认成功'))
  await settle()
  assert.equal(lastCommand().action, 'verify')
  assert.equal(lastCommand().referenceId, 'act-1', 'verify 传动作 id')
  assert.equal(lastCommand().outcome, 'confirmed')
  const publishRow = [...document.querySelectorAll('.relay-live-action')].find((node) => node.textContent.includes('发布'))
  await click([...publishRow.querySelectorAll('button')].find((node) => node.textContent.includes('确认未执行')))
  await settle()
  assert.ok(confirmDialog()?.textContent.includes('不会迟到'), '确认未执行提示尝试终止且不会迟到')
  await click(confirmDialogConfirm())
  await settle()
  assert.equal(lastCommand().action, 'verify')
  assert.equal(lastCommand().referenceId, 'act-1b')
  assert.equal(lastCommand().outcome, 'not_executed')
  assert.ok(!confirmDialog(), '确认后对话框关闭')

  // ---- 7. 施工控制：暂停（无确认）、结束与紧急停止（危险确认） ----
  await click(panelButton('暂停'))
  await settle()
  assert.equal(lastCommand().action, 'pause')
  await click(panelButton('紧急停止'))
  await settle()
  assert.ok(confirmDialog(), '紧急停止弹确认框')
  await click(confirmDialogConfirm())
  await settle()
  assert.equal(lastCommand().action, 'emergency')
  await click(panelButton('结束施工'))
  await settle()
  assert.ok(confirmDialog(), '结束施工弹确认框')
  await click(confirmDialogConfirm())
  await settle()
  assert.equal(lastCommand().action, 'end')

  // ---- 8. 指令 id 全程唯一 ----
  assert.equal(new Set(commands.map((cmd) => cmd.id)).size, commands.length, '每条施工指令 id 唯一')

  // ---- 9. 历史执行：控制禁用，回执与未决动作仍可见，指导入口消失 ----
  await render({
    rootTask: {
      ...baseRootTask, status: 'done', runId: undefined, sessionId: undefined,
      relayProgress: { ...baseRootTask.relayProgress, state: 'finished' }
    }
  })
  await settle()
  assert.ok(text().includes('已收官'), 'finished 态标签')
  assert.ok(text().includes('保留原来的导出格式。'), '终态仍可见逐人回执')
  assert.ok(text().includes('来源：旧棒领队'), '终态仍可见待核实动作')
  assert.ok(panelButtonDisabled('紧急停止'), '终态紧急停止禁用')
  assert.equal(document.querySelectorAll('details.relay-live-guide').length, 0, '无运行目标时不渲染指导区')

  // ---- 10. 暂停态出现恢复施工入口 ----
  await render({
    rootTask: { ...baseRootTask, relayProgress: { ...baseRootTask.relayProgress, state: 'paused' } }
  })
  await settle()
  assert.ok(panelButton('恢复施工'), '暂停态展示恢复入口')
  await click(panelButton('恢复施工'))
  await settle()
  assert.equal(lastCommand().action, 'resume')

  // ---- 11. 无 relayProgress 的普通任务：执行中可指导与紧急停止（requirementVersion 兜底 1） ----
  const plainTask = {
    id: 'plain-1', title: '普通任务', prompt: '', workdir: '', backend: 'zcode',
    status: 'running', runId: 'plain-run', requestSpanId: 'rsp-plain', sessionId: 'sess-plain'
  }
  await render({
    rootTask: plainTask, rootId: 'plain-1',
    tasks: [plainTask, { ...currentMember, id: 'plain-child', parentTaskId: 'plain-1', runId: 'plain-child-run', requestSpanId: 'rsp-pc' }]
  })
  await settle()
  assert.ok(text().includes('施工控制') && text().includes('运行中'), '无接力进度时显示运行态')
  assert.equal(panelButton('暂停'), undefined, '无接力进度不显示暂停')
  assert.equal(panelButton('结束施工'), undefined, '无接力进度不显示结束施工')
  assert.ok(panelButton('紧急停止') && !panelButton('紧急停止').disabled, '普通任务可紧急停止')
  assert.ok(await openGuide(), '普通任务可指导')
  const plainTargets = document.querySelector('.relay-live-targets').textContent
  assert.ok(plainTargets.includes('队长'), '普通任务指导目标为队长')
  assert.ok(!plainTargets.includes('码手'), '普通任务不显示未派出的成员')
  await type('普通任务加一条说明')
  await click(panelButton('立即指导'))
  await settle()
  guide = lastCommand()
  assert.equal(guide.action, 'guide')
  assert.equal(guide.requirementVersion, 1, '无 relayProgress 时需求版本兜底 1')
  assert.deepEqual(JSON.parse(JSON.stringify(guide.targets)), [
    { taskId: 'plain-1', runId: 'plain-run', requestSpanId: 'rsp-plain' }
  ], '普通任务 guide 寻址顶层自身 run')
  await click(panelButton('紧急停止'))
  await settle()
  assert.ok(confirmDialog(), '普通任务紧急停止弹确认框')
  await click(confirmDialogConfirm())
  await settle()
  assert.equal(lastCommand().action, 'emergency')
  assert.equal(lastCommand().requirementVersion, 1)

  // ---- 12. TaskComposer 两处 sendFollowUpNow 携带 expected ----
  const composerHost = document.createElement('div')
  document.body.append(composerHost)
  const composerRoot = createRoot(composerHost)
  const composerProps = {
    rootId: 'composer-task', rootWorkdir: 'workspace', rootStatus: 'running', rootBackend: 'zcode',
    rootSessionId: 'sess-c', rootRunId: 'run-c', rootRequestSpanId: 'rsp-c', relayRequirementVersion: 3,
    rootPendingFollowUps: [], rootHasPendingQuestion: false, rootHasHandoff: false,
    agents: [], skills: [], onSentFollowUp() {}, onRefreshEvents() {},
    onOpenGoalCreate() {}, onOpenMeeting() {}, onOpenFork() {}
  }
  const renderComposer = (patch) => act(async () => composerRoot.render(createElement(TaskComposer, { ...composerProps, ...patch })))
  await renderComposer({})
  const composerInput = () => composerHost.querySelector('.chat-composer textarea')
  const composerType = (value) => act(async () => {
    const el = composerInput()
    el.focus()
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value)
    el.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const composerButton = (cls) => composerHost.querySelector(`.${cls}`)
  await composerType('立即改')
  await click(composerButton('followup-immediate'))
  await settle()
  assert.deepEqual(JSON.parse(JSON.stringify(nowCalls[0])), ['composer-task', {
    content: '立即改',
    expected: { taskId: 'composer-task', runId: 'run-c', requestSpanId: 'rsp-c', requirementVersion: 3 }
  }], '输入框立即发送（停止并发送同路）携带 expected')

  // 托盘单条立即发送同样携带 expected
  const trayItem = { id: 'pu-1', content: '队列条目', createdAt: 1 }
  await renderComposer({ rootPendingFollowUps: [trayItem] })
  await settle()
  const traySend = [...composerHost.querySelectorAll('button[aria-label]')]
    .find((node) => node.getAttribute('aria-label').includes('立即发送第 1 条'))
  assert.ok(traySend, '托盘立即发送按钮存在')
  await click(traySend)
  await settle()
  assert.deepEqual(JSON.parse(JSON.stringify(nowCalls[1])), ['composer-task', {
    itemId: 'pu-1',
    expected: { taskId: 'composer-task', runId: 'run-c', requestSpanId: 'rsp-c', requirementVersion: 3 }
  }], '托盘立即发送携带 expected')

  // ---- 13. 阶段 5：同阶段换会话续做 + 转接不升阶（RelayLivePanel / StageCrumbBar / MissionTree / StageBanners） ----
  const s1 = { id: 's-1', issueId: 'iss_s5', title: '导出服务 · 初始化', prompt: '', workdir: 'workspace', backend: 'zcode', status: 'done', continuousRelay: true, createdAt: 1 }
  const longBrief = '阶段 1/4 已完成导出服务初始化、依赖检查、数据准备、环境配置和全部基础功能验收，进入阶段 2/4 格式层'
  const s2 = { ...s1, id: 's-2', title: '▶ ' + longBrief.slice(0, 40), prompt: longBrief, continuesFrom: 's-1', trigger: 'handoff', relayMode: 'phase', createdAt: 2 }
  const brief = '全局阶段 2/4 已完成并验收，自动进入 3/4 恢复与跨模块验证'
  const s3 = { ...s2, id: 's-3', title: '▶ ' + brief, prompt: brief, continuesFrom: 's-2', relayMode: 'phase', createdAt: 3 }
  const s4 = {
    ...s3, id: 's-4', title: '导出服务 · 转接核验', continuesFrom: 's-3', relayMode: undefined, backend: 'agy', createdAt: 4,
    transfer: { fromTaskId: 's-3', fromAgentName: '原队长', fromBackend: 'zcode', toAgentName: '新队长', toBackend: 'agy', transferredAt: 4 }
  }
  const s5 = {
    ...s3, id: 's-5', title: '导出服务', continuesFrom: 's-4', transfer: undefined, relayMode: 'context', status: 'running', runId: 'run-s5', createdAt: 5,
    relayProgress: {
      rootTaskId: 's-1', source: 'user', startedAt: 1, reason: '用户开启持续施工',
      stage: 3, stageTaskId: 's-3', sessionIndex: 5, handoffCount: 3,
      planVersion: 2, requirementVersion: 4, state: 'active',
      latestEvidence: '已校验 CSV 格式，待核对导出权限。'
    }
  }
  const fullStage5 = [s1, s2, s3, s4, s5]
  const fullChain = buildRelayChain(s5, fullStage5)
  assert.deepEqual(JSON.parse(JSON.stringify(fullChain.map((e) => [e.stage, e.sessionIndex, e.handoffCount, e.edgeKind]))), [
    [1, 1, 0, 'root'],
    [2, 2, 1, 'phase'],
    [3, 3, 2, 'phase'],
    [3, 4, 2, 'transfer'],
    [3, 5, 3, 'context']
  ], '转接与 context 不升阶，转接不计入 handoffCount，sessionIndex 含转接从 1 递增')
  const truncatedChain = buildRelayChain(s5, [s3, s4, s5])
  assert.deepEqual(JSON.parse(JSON.stringify(truncatedChain.map((e) => [e.stage, e.sessionIndex, e.handoffCount]))), [
    [3, 3, 2],
    [3, 4, 2],
    [3, 5, 3]
  ], '截断历史链也能凭 relayProgress 准确锚定同阶段会话序与接力次数')

  await render({ rootTask: s5, rootId: 's-5', tasks: fullStage5 })
  await settle()
  assert.equal(document.querySelector('.relay-live-stage').textContent, '第 3 阶段', '同阶段续做仍显示当前阶段号')
  assert.ok(document.querySelector('.relay-live-tag').textContent.includes('施工中'))
  assert.equal(document.querySelector('.relay-live-meta').textContent, '会话 5 · 已接力 3 次', '显示会话序与不含转接的接力次数')
  assert.equal(document.querySelector('.relay-live-context-note').textContent, '同阶段续做 · 已校验 CSV 格式，待核对导出权限。')
  assert.equal(document.querySelector('.relay-live-context-trail').textContent, '第 3 阶段 · 会话 3　→　转接 · 会话 4　→　同阶段续做 · 会话 5')

  const extraHost = document.createElement('div')
  document.body.append(extraHost)
  const extraRoot = createRoot(extraHost)
  const renderExtra = (el) => act(async () => extraRoot.render(el))
  const s5Metrics = resolveRelayMetrics(s5, fullChain)

  await renderExtra(createElement(StageCrumbBar, {
    treeCollapsed: true, hasTopology: true, treeNodes: [], handleToggleTree: () => {},
    focusedNodeId: 's-5', rootId: 's-5', handleFocusNode: () => {}, isMemberView: false, isChildView: false,
    focusedTask: s5, renaming: false, renameInputRef: { current: null }, renameDraft: '', setRenameDraft: () => {},
    commitRename: async () => {}, cancelRename: () => {}, renameTriggerRef: { current: null }, startRename: () => {},
    rootTask: s5, breadcrumb: [], showRelayPill: true, relayConclusion: undefined, handleRelayPillClick: () => {},
    relayStage: s5Metrics.stage, totalStages: s5Metrics.totalStages, sessionIndex: s5Metrics.sessionIndex,
    totalSessions: s5Metrics.totalSessions, handoffCount: s5Metrics.handoffCount, relays: fullChain,
    showTaskContext: true, statusTone: 'running', statusLabel: '执行中'
  }))
  const pill = extraHost.querySelector('.wb-relay-pill')
  assert.ok(pill.textContent.includes('持续施工 · 第 3 阶段'), 'StageCrumbBar 持续施工展示当前阶段')
  assert.ok(pill.title.includes('会话 5') && pill.title.includes('已接力 3 次'), 'StageCrumbBar tooltip 含会话与接力次数')

  // 非持续施工且含转接/同阶段续做时，不把总会话数误当成总阶段数
  await renderExtra(createElement(StageCrumbBar, {
    treeCollapsed: true, hasTopology: true, treeNodes: [], handleToggleTree: () => {},
    focusedNodeId: 's-5', rootId: 's-5', handleFocusNode: () => {}, isMemberView: false, isChildView: false,
    focusedTask: { ...s5, continuousRelay: false }, renaming: false, renameInputRef: { current: null }, renameDraft: '', setRenameDraft: () => {},
    commitRename: async () => {}, cancelRename: () => {}, renameTriggerRef: { current: null }, startRename: () => {},
    rootTask: { ...s5, continuousRelay: false }, breadcrumb: [], showRelayPill: true, relayConclusion: undefined, handleRelayPillClick: () => {},
    relayStage: 3, totalStages: 3, sessionIndex: 5, totalSessions: 5, handoffCount: 3, relays: fullChain,
    showTaskContext: true, statusTone: 'running', statusLabel: '执行中'
  }))
  assert.ok(extraHost.querySelector('.wb-relay-pill').textContent.includes('第 3/3 阶段 · 会话 5/5'), '非持续施工同时区分阶段与会话数')

  // MissionTree：展示阶段、会话与接力次数，transfer/context 不递增节点编号
  const s5Tree = buildMissionTree(s5, fullStage5, [], [], [])
  await renderExtra(createElement(MissionTree, {
    rootTask: s5, tree: s5Tree, focusedNodeId: 's-5', collapsed: false, relays: fullChain,
    lineageOpenSeq: 1, forkedChildren: [], goal: null,
    onSelectTask: () => {}, onFocusNode: () => {}, onPinSplit: () => {}
  }))
  assert.ok(extraHost.querySelector('.wb-lineage-pill').textContent.includes('第 3/3 阶段 · 会话 5/5'), 'MissionTree 谱系胶囊区分阶段与会话')
  assert.equal(extraHost.querySelector('.wb-relay-meta-line').textContent.trim(), '第 3 阶段 · 会话 5 · 已接力 3 次')
  assert.deepEqual(JSON.parse(JSON.stringify([...extraHost.querySelectorAll('.wb-relay-num')].map((n) => n.textContent))), ['1', '2', '3', '3', '3'], '任务树接力节点序号按阶段聚合')
  const labels = [...extraHost.querySelectorAll('.wb-relay-label')].map((n) => n.textContent)
  assert.equal(labels[2], '3/4 恢复与跨模块验证', '谱系先显示接棒阶段和任务名')
  assert.ok(extraHost.querySelectorAll('.wb-relay-step')[2].title.includes(brief), '悬停保留交接原文')
  assert.equal(labels[1], '2/4 格式层', '接棒阶段在标题截断位置之后仍可见')
  assert.equal(labels[3], s4.title)
  assert.equal(labels[4], s5.title)
  const stepBackends = [...extraHost.querySelectorAll('.wb-relay-backend')].map((n) => n.textContent)
  assert.ok(stepBackends[3].includes('转接') && stepBackends[4].includes('同阶段续做'), '任务树标出转接与同阶段续做')

  // StageBanners：context 后继显示同阶段换会话续做，不当升阶
  const jumped = []
  await renderExtra(createElement(StageBanners, {
    bgWait: null, bgCompleteBusy: false, handleCompleteBgWait: async () => {},
    permission: null, answerPermission: async () => {}, permissionBusy: false, permissionCount: 0, permissionError: null, permissionNotice: null,
    showErrorBanner: false, focusedTask: s4, canTransferRoot: true, setTransferOpen: () => {},
    showHandoffSuccessorBanner: true, handoffSuccessor: s5, onSelect: (id) => jumped.push(id),
    showIntegrationBanner: false, currentIntegration: undefined, isIntegrationWarn: false,
    canMergeToBase: false, mergingToBase: false, handleMergeToBase: async () => {}, mergeTargetLabel: '',
    canOpenGitDelivery: false, gitRepoDir: '', rootTask: s4
  }))
  const banner = extraHost.querySelector('.handoff-successor-banner')
  assert.ok(banner.textContent.includes('已同阶段换会话续做') && !banner.textContent.includes('下一阶段'), 'context 后继横幅不误称下一阶段')
  assert.ok(banner.querySelector('.handoff-successor-jump').textContent.includes('前往新会话'))
  await click(banner.querySelector('.handoff-successor-jump'))
  assert.deepEqual(jumped, ['s-5'])

  // ---- 14. 停放态同阶段续做（等你启动 + 保留原控制与手动停放） ----
  const s6Parked = {
    ...s5, id: 's-6', continuesFrom: 's-5', status: 'queued', parked: true, runId: undefined, relayMode: 'context', createdAt: 6,
    relayProgress: { ...s5.relayProgress, sessionIndex: 6, handoffCount: 4, state: 'paused' }
  }
  await render({ rootTask: s6Parked, rootId: 's-6', tasks: [...fullStage5, s6Parked] })
  await settle()
  assert.equal(document.querySelector('.relay-live-stage').textContent, '同阶段续做')
  assert.equal(document.querySelector('.relay-live-tag').textContent, '等你启动')
  assert.equal(document.querySelector('.relay-live-context-note').textContent, '第 3 阶段 · 会话 6 · 已接力 4 次')
  assert.equal(document.querySelector('.relay-live-context-trail').textContent, '保留当前阶段和最新要求，启动后先核对工作区与未决交付。')
  assert.equal(panelButton('恢复施工'), undefined, '手动停放未启动会话不以恢复施工抢占手动启动')
  assert.ok(!panelButtonDisabled('结束施工') && !panelButtonDisabled('紧急停止'), '保留结束施工与紧急停止原控制')

  // ---- 15. 历史兼容（缺 relayMode 默认按阶段，缺 relayProgress 仍可推导，首阶段收官可见） ----
  const h1 = { id: 'h-1', issueId: 'iss_hist', title: '历史1', prompt: '', workdir: '', backend: 'zcode', status: 'done', createdAt: 1 }
  const h2 = { ...h1, id: 'h-2', title: '历史2', continuesFrom: 'h-1', trigger: 'handoff', createdAt: 2 }
  const h3 = { ...h2, id: 'h-3', title: '历史3转接', continuesFrom: 'h-2', transfer: { fromTaskId: 'h-2', fromBackend: 'zcode', toBackend: 'agy', transferredAt: 3 }, createdAt: 3 }
  const h4 = { ...h3, id: 'h-4', title: '历史4', continuesFrom: 'h-3', transfer: undefined, createdAt: 4 }
  assert.deepEqual(JSON.parse(JSON.stringify(buildRelayChain(h4, [h1, h2, h3, h4]).map((e) => [e.stage, e.sessionIndex, e.handoffCount, e.edgeKind]))), [
    [1, 1, 0, 'root'],
    [2, 2, 1, 'phase'],
    [2, 3, 1, 'transfer'],
    [3, 4, 2, 'phase']
  ], '历史记录缺省 relayMode 按阶段推进，transfer 仍不升阶且不计入 handoffCount')

  await renderExtra(createElement(RelayConclusionBanner, {
    state: 'all_done', stage: 1, totalStages: 1, sessionIndex: 2, totalSessions: 2, handoffCount: 1, continuousRelay: true,
    conclusion: { status: 'all_done', summary: '首阶段收官完成', declaredAt: 100 }
  }))
  assert.ok(extraHost.textContent.includes('接力链全部阶段已收官') && extraHost.textContent.includes('共 1 阶段 · 2 会话 · 已接力 1 次'), '首阶段收官可见且展示阶段与会话/接力次数')

  // ---- 16. useTaskLineage：context 后继自动跳转不提示下一阶段 ----
  const selectedAuto = []
  function LineageProbe({ task, list }) {
    useTaskLineage(task, task.id, list, (id) => selectedAuto.push(id))
    return null
  }
  await renderExtra(createElement(LineageProbe, { task: s4, list: [s1, s2, s3, s4] }))
  await renderExtra(createElement(LineageProbe, { task: s4, list: fullStage5 }))
  await settle()
  assert.deepEqual(selectedAuto, ['s-5'], 'useTaskLineage 实时产出 context 后继时切入新会话')
  assert.ok(document.body.textContent.includes('同阶段续做已创建，已自动切换到新会话'), 'context 跳转提示不误称下一阶段')

  // ---- 17. 时间线卡片（ContinueCard + ActivityTimeline） ----
  await renderExtra(createElement('div', null,
    createElement(ContinueCard, { mode: 'context', start: 'parked', brief: '保留第 3 阶段，核对导出权限' }),
    createElement(ContinueCard, { start: 'auto', brief: '进入第 4 阶段' }),
    createElement(ActivityTimeline, {
      task: s5, tasks: fullStage5, issueIdentifier: 'AD-5',
      runs: [
        { id: 'r-ctx', issueId: 'iss_s5', taskId: 's-5', trigger: 'handoff', prompt: '', status: 'running', startedAt: 5000, transcriptEventCount: 1 },
        { id: 'r-tr', issueId: 'iss_s5', taskId: 's-4', trigger: 'handoff', prompt: '', status: 'completed', startedAt: 4000, transcriptEventCount: 1 },
        { id: 'r-ph', issueId: 'iss_s5', taskId: 's-3', trigger: 'handoff', prompt: '', status: 'completed', startedAt: 3000, transcriptEventCount: 1 }
      ],
      comments: [], onShowLog: () => {}
    })
  ))
  const cards = extraHost.querySelectorAll('.continue-card')
  assert.ok(cards[0].textContent.includes('换会话') && cards[0].textContent.includes('同阶段续做') && cards[0].textContent.includes('等你启动') && cards[0].textContent.includes('续做简报'))
  assert.ok(cards[1].textContent.includes('硬切') && cards[1].textContent.includes('阶段接力') && cards[1].textContent.includes('自动开始') && cards[1].textContent.includes('交接简报'))
  const timelineRuns = [...extraHost.querySelectorAll('.timeline-run')].map((n) => n.textContent)
  assert.ok(timelineRuns[0].includes('同阶段续做') && timelineRuns[0].includes('第 3 阶段 · 会话 5'))
  assert.ok(timelineRuns[1].includes('转接') && timelineRuns[1].includes('由队长转接触发') && timelineRuns[1].includes('第 3 阶段 · 会话 4'))
  assert.ok(timelineRuns[2].includes('接力') && timelineRuns[2].includes('由上一阶段接力触发') && timelineRuns[2].includes('第 3 阶段 · 会话 3'))

  // ---- 18. 上下文预警：不强行升阶，通用入口「核对接力」复用原 followUp API ----
  let relayActionHook = null
  function RelayActionProbe() {
    relayActionHook = useRelayActions({
      rootTask: s5, rootId: 's-5', issueId: 'iss_s5',
      updateWorkflow: async () => true, refreshIssue: async () => null, refreshEvents: () => {}, onSentFollowUp: () => {}
    })
    return null
  }
  await renderExtra(createElement(RelayActionProbe))
  await renderExtra(createElement(ContextWindowTrigger, {
    contextUsage: { usedTokens: 89_000, maxTokens: 100_000, maxTokensSource: 'provider', model: 'zcode-pro', updatedAt: Date.now() },
    backend: 'zcode', status: 'done', hasSession: true, hasHandoff: false,
    onCompact: () => {}, onRelay: () => relayActionHook.handleRelayFromContext()
  }))
  await click(extraHost.querySelector('[data-context-trigger]'))
  await settle()
  const ctxPop = extraHost.querySelector('[data-context-popover]')
  const ctxAdvisory = ctxPop.querySelector('.ctx-advisory.is-critical').textContent
  assert.ok(ctxAdvisory.includes('核对接力') && !ctxAdvisory.includes('接力下一阶段'), '上下文预警文案避免强行升阶')
  const checkRelayBtn = ctxPop.querySelector('[data-context-relay]')
  assert.equal(checkRelayBtn.textContent.trim(), '核对接力')
  followUpCalls.length = 0
  await click(checkRelayBtn)
  await settle()
  assert.equal(followUpCalls.length, 1, '核对接力复用原 followUp API')
  assert.equal(followUpCalls[0][0], 's-5')
  assert.deepEqual(JSON.parse(JSON.stringify(followUpCalls[0][2])), { relay: true, wait: false })
  assert.ok(!followUpCalls[0][1].includes('接力到下一阶段'), '核对接力请求文本不指示强行升阶')

  // ---- 19. SettingsView：移除阶段接力链上限设置与搜索索引 ----
  await renderExtra(createElement(SettingsView, { section: 'advanced', onSection: () => {} }))
  await settle()
  assert.ok(!extraHost.textContent.includes('阶段接力链上限'), 'SettingsView 调优页不再渲染阶段接力链上限')
  const settingsSearch = extraHost.querySelector('input[aria-label="搜索设置"]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(settingsSearch, '接力')
    settingsSearch.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await settle()
  assert.ok(!extraHost.textContent.includes('阶段接力链上限'), 'SettingsView 搜索索引不含阶段接力链上限')

  // ---- 20. RightDrawer 施工阶段行 + TaskComposer context 待发送暂停原因 ----
  await renderExtra(createElement(RightDrawer, {
    tab: 'props', rootTask: s5, focusedTask: s5, tasks: fullStage5, treeNodes: [],
    issue: undefined, issueId: 'iss_s5', runs: [], comments: [], issueLoading: false, issueError: null,
    familyId: 'iss_s5', familyNotes: [], onTabChange: () => {}, onClose: () => {}, onOpenTask: () => {},
    onFocusStageNode: () => {}, onPinSplit: () => {}, onRefreshIssue: () => {}, onUpdateWorkflow: async () => true
  }))
  assert.ok(extraHost.textContent.includes('施工阶段') && extraHost.textContent.includes('第 3 阶段 · 会话 5 · 已接力 3 次 · 同阶段续做'), 'RightDrawer 属性面板展示阶段/会话/接力次数/同阶段续做')

  await renderComposer({
    rootStatus: 'done',
    rootHasHandoff: true,
    rootHandoffMode: 'context',
    rootPendingFollowUps: [{ id: 'pu-ctx', content: '补充权限验证', createdAt: 1 }]
  })
  await settle()
  assert.ok(composerHost.textContent.includes('已同阶段换会话续做，待发送已暂停'), 'TaskComposer context 后继待发送提示不误称下一阶段')

  await act(async () => {
    extraRoot.unmount()
    appRoot.unmount()
    confirmRoot.unmount()
    toastRoot.unmount()
    ui.reset()
  })
  extraHost.remove()

  console.log(`smoke-ui-relay-live: ${commands.length} relayCommand + ${nowCalls.filter(Array.isArray).length} sendNow + ${followUpCalls.length} contextCheck assertions all passed`)
} catch (error) {
  console.error('smoke-ui-relay-live FAILED:', error.message)
  console.error(error.stack)
  process.exitCode = 1
}

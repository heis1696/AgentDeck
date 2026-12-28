// 阶段 6 用户旁路讨论面板专项：真实 DOM + 模拟 RelayReviewApi（参考 smoke-ui-relay-live）。
// 覆盖：外发开关（默认关 / policy 回写 onOverview / 失败报错 / 撤销关闭旧会话并清空对话）、
// 无模型配置指引、先预览后确认（精确 messages 与接收方）、question 4000 上限、改问题 / 换模型
// 使预览失效（含迟到预览 close）、同模型同阶段 previousId 续问、切模型从空对话开始、逐轮保留
// 纯文本回答（无图片外链）、取消后迟到回答不写回、Enter 与输入法组合不触发发送、转施工指令
// 两步确认（防重发 / 按 warning 或已受理提示 / onSent / 失败可重试）、卸载清理全部会话 id、
// 全部按钮 type=button。Run with node scripts/smoke-ui-relay-discussion.mjs.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const { document } = window
window.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false } })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 690, height: 24, top: 0, left: 0, right: 690, bottom: 24 }] }
window.Element.prototype.getClientRects = window.HTMLElement.prototype.getClientRects
window.Element.prototype.scrollIntoView = function () {}
window.Element.prototype.scrollTo = function () {}
window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createElement, act } from 'react'
    import { createRoot } from 'react-dom/client'
    import { RelayDiscussionPanel } from './src/renderer/src/components/task/RelayDiscussionPanel'
    window.harness = { createElement, act, createRoot, RelayDiscussionPanel }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife',
  loader: { '.css': 'empty' }
})
window.eval(outputFiles[0].text)
const { createElement, act, createRoot, RelayDiscussionPanel } = window.harness

const appRoot = createRoot(document.querySelector('#app'))
const sleep = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = async (rounds = 3) => act(async () => { for (let i = 0; i < rounds; i++) await sleep() })
const deferred = () => {
  const box = {}
  box.promise = new Promise((resolve) => { box.resolve = resolve })
  return box
}

const stage = { stageTaskId: 'stage-task-1', stage: 3, title: '导出服务', sessions: [3, 4, 5] }
const overviewBase = {
  taskId: 'task-1',
  stages: [stage],
  currentStageTaskId: stage.stageTaskId,
  workspace: 'D:/demo/export-service',
  models: [
    { agentId: 'ag-a', label: '评审员', model: '模型 A', origin: 'gateway-a.example', revision: 'rev-a1' },
    { agentId: 'ag-b', label: '队员', model: '模型 B', origin: 'gateway-b.example', revision: 'rev-b1' }
  ],
  outbound: false,
  policyRevision: 'pol-1'
}
let currentOverview = overviewBase
let pendingOverview = null
let previewCounter = 0
let previewDeferred = null
let askDeferred = null
let policyResult = null
let askResult = null
let promoteResult = null

const calls = { policy: [], preview: [], ask: [], close: [], promote: [] }
const makePreviewValue = (input) => ({
  id: `pv-${++previewCounter}`,
  scope: {
    taskId: input.taskId, stageTaskId: input.stageTaskId, runId: 'run-1', requestSpanId: 'rsp-1',
    workVersion: 'work-7', requirementVersion: 4, planVersion: 2
  },
  recipient: currentOverview.models.find((model) => model.agentId === input.agentId),
  messages: [
    { role: 'system', content: '你是只读评审员，仅讨论，不得修改文件或触发执行。' },
    { role: 'user', content: `第 ${stage.stage} 阶段 · ${stage.title}\n${input.question}` }
  ]
})

const api = {
  overview: async () => ({ ok: true, value: currentOverview }),
  policy: async (input) => {
    calls.policy.push(input)
    return policyResult ?? { ok: true, value: { ...currentOverview, outbound: input.outbound, policyRevision: input.outbound ? 'pol-on' : 'pol-off' } }
  },
  preview: async (input) => {
    calls.preview.push(input)
    if (previewDeferred) { const gate = previewDeferred; previewDeferred = null; return gate.promise }
    return { ok: true, value: makePreviewValue(input) }
  },
  ask: async (input) => {
    calls.ask.push(input)
    if (askDeferred) { const gate = askDeferred; askDeferred = null; return gate.promise }
    return askResult ?? { ok: true, value: { answer: `模型回答（${input.id}）：只读工作区的导出用例尚未执行。` } }
  },
  close: async (id) => { calls.close.push(id); return { ok: true } },
  promote: async (input) => {
    calls.promote.push(input)
    return promoteResult ?? { ok: true }
  },
  artifacts: async () => ({ ok: true, value: { items: [], notes: [], gaps: [] } }),
  detail: async () => ({ ok: true, value: { text: '' } }),
  annotate: async (input) => ({ ok: true, value: { id: input.id, title: 'note', text: input.text ?? '', at: 1, stale: false, taskId: input.taskId, stageTaskId: input.stageTaskId, artifactId: input.artifactId, version: input.version } })
}

let sentCalls = 0
const renderPanel = (patch = {}) => act(async () => {
  appRoot.render(createElement(RelayDiscussionPanel, {
    api, overview: currentOverview, stage,
    onOverview: (next) => { pendingOverview = next },
    onSent: () => { sentCalls += 1 },
    ...patch
  }))
})
const applyOverview = async () => {
  assert.ok(pendingOverview, 'onOverview 已回写新 overview')
  currentOverview = pendingOverview
  pendingOverview = null
  await renderPanel()
}

const root = () => document.querySelector('.relay-discussion')
const text = () => root()?.textContent ?? ''
const panelButton = (name) => [...document.querySelectorAll('.relay-discussion button')]
  .find((node) => node.textContent.includes(name))
const questionInput = () => document.querySelector('.relay-discussion textarea[aria-label="旁路问题"]')
const instructionInput = () => document.querySelector('.relay-discussion textarea[aria-label="施工指令"]')
const outboundBox = () => document.querySelector('.relay-discussion-outbound input')
const modelSelect = () => document.querySelector('.relay-discussion select')
const roundNodes = () => document.querySelectorAll('.relay-discussion-round')
// 跨 realm（jsdom → Node）对象断言统一走 JSON 往返，避免原型差异
const plain = (value) => JSON.parse(JSON.stringify(value))
const typeInto = (el, value) => act(async () => {
  el.focus()
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const typeQuestion = (value) => typeInto(questionInput(), value)
const typeInstruction = (value) => typeInto(instructionInput(), value)
const click = (node) => act(async () => node.click())
const selectModel = async (agentId) => act(async () => {
  const el = modelSelect()
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(el, agentId)
  el.dispatchEvent(new window.Event('change', { bubbles: true }))
})

try {
  // ---- 1. 初始态：外发默认关，工作区可见，提问入口被关闸 ----
  await renderPanel()
  assert.ok(text().includes('独立只读讨论'), '说明行可见')
  assert.ok(text().includes('工作区 D:/demo/export-service'), '当前工作区可见')
  assert.equal(outboundBox().checked, false, '外发开关默认关')
  assert.ok(text().includes('旁路外发已关闭'), '关闸说明可见')
  assert.equal(questionInput(), null, '外发关闭时不渲染提问输入')
  assert.equal(panelButton('预览发送内容'), undefined, '外发关闭时无预览入口')

  // ---- 2. 开启外发：policy 失败先报错且不回写，成功后解锁输入并展示计费提示 ----
  policyResult = { ok: false, error: '外发策略暂不可用' }
  await click(outboundBox())
  await settle()
  assert.deepEqual(plain(calls.policy[0]), { taskId: 'task-1', policyRevision: 'pol-1', outbound: true },
    'policy 携带任务 / 策略版本 / 目标态')
  assert.equal(pendingOverview, null, 'policy 失败不回写 overview')
  assert.equal(outboundBox().checked, false, '失败后开关回到关闭态')
  assert.ok(text().includes('外发策略暂不可用'), 'policy 失败报错可见')

  policyResult = null
  await click(outboundBox())
  await settle()
  await applyOverview()
  const overviewOn = currentOverview
  assert.equal(currentOverview.outbound, true, 'overview 外发已开启')
  assert.ok(questionInput(), '外发开启后出现提问输入')
  assert.equal(modelSelect().value, 'ag-a', '默认选中第一个模型')
  assert.ok(text().includes('gateway-a.example · 按模型计费'), '接收方与计费提示可见')

  // ---- 3. 无模型配置指引 ----
  currentOverview = { ...currentOverview, models: [] }
  await renderPanel()
  assert.ok(text().includes('还没有可用于旁路讨论的模型'), '无模型指引可见')
  assert.ok(text().includes('设置'), '指引包含配置入口提示')
  assert.equal(panelButton('预览发送内容'), undefined, '无模型时无预览入口')
  currentOverview = overviewOn
  await renderPanel()

  // ---- 4. 先预览后确认：精确 messages 与接收方；改问题使预览失效 ----
  assert.equal(panelButton('预览发送内容').disabled, true, '空问题不可预览')
  await typeQuestion('这个阶段还有哪些权限场景没验证？')
  assert.equal(questionInput().getAttribute('maxlength'), '4000', 'question 上限 4000 字')
  await click(panelButton('预览发送内容'))
  await settle()
  assert.equal(calls.preview.length, 1, '预览恰好调用一次')
  const firstPreview = calls.preview[0]
  assert.equal(firstPreview.taskId, 'task-1')
  assert.equal(firstPreview.stageTaskId, 'stage-task-1', '预览锚定当前阶段')
  assert.equal(firstPreview.agentId, 'ag-a')
  assert.equal(firstPreview.revision, 'rev-a1', '预览携带接收方 revision')
  assert.equal(firstPreview.question, '这个阶段还有哪些权限场景没验证？')
  assert.equal(firstPreview.previousId, undefined, '首次预览不带 previousId')
  assert.ok(text().includes('即将发送给 评审员 的内容'), '预览标题带接收方')
  assert.ok(text().includes(`接收方 评审员（${overviewBase.models[0].model} · gateway-a.example）· 确认前不会发送`), '精确接收方与确认提示')
  const messageNodes = [...document.querySelectorAll('.relay-discussion-message-text')]
  assert.equal(messageNodes.length, 2, 'system + user 消息逐条展示')
  assert.deepEqual([...document.querySelectorAll('.relay-discussion-message-role')].map((node) => node.textContent),
    ['系统', '用户'], '角色标签')
  assert.ok(messageNodes[0].textContent.includes('只读评审员'), 'system 消息精确展示')
  assert.ok(messageNodes[1].textContent.includes('这个阶段还有哪些权限场景没验证？'), 'user 消息包含原问题')

  await typeQuestion('改一下问题')
  await settle()
  assert.ok(calls.close.includes('pv-1'), '改问题立即 close 已生成预览')
  assert.equal(panelButton('确认发送给'), undefined, '改问题后预览失效')

  await click(panelButton('预览发送内容'))
  await settle()
  assert.equal(calls.preview[1].question, '改一下问题', '按最新问题重新预览')
  await click(panelButton('确认发送给 评审员'))
  await settle()
  assert.deepEqual(plain(calls.ask[0]), { id: 'pv-2', confirmed: true }, 'ask 携带预览 id 与显式确认')
  assert.equal(roundNodes().length, 1, '逐轮保留回答')
  assert.ok(roundNodes()[0].textContent.includes('改一下问题'), '问题入回合')
  assert.ok(roundNodes()[0].textContent.includes('只读工作区的导出用例尚未执行'), '回答入回合')
  assert.ok(roundNodes()[0].textContent.includes('仅供讨论'), '讨论标记可见')
  assert.equal(panelButton('确认发送给 评审员'), undefined, 'ask 后预览消失')
  assert.equal(document.querySelectorAll('.relay-discussion img, .relay-discussion a').length, 0,
    '纯文本渲染：无图片与外链')

  // ---- 5. Enter 与中文输入法组合不触发任何发送 ----
  const previewBeforeKeys = calls.preview.length
  const askBeforeKeys = calls.ask.length
  const promoteBeforeKeys = calls.promote.length
  await act(async () => {
    const el = questionInput()
    el.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    el.dispatchEvent(new window.CompositionEvent('compositionstart', { data: '权', bubbles: true }))
    el.dispatchEvent(new window.CompositionEvent('compositionupdate', { data: '权限', bubbles: true }))
    el.dispatchEvent(new window.CompositionEvent('compositionend', { data: '权限', bubbles: true }))
  })
  await settle()
  assert.equal(calls.preview.length, previewBeforeKeys, 'Enter / 组合输入不触发预览')
  assert.equal(calls.ask.length, askBeforeKeys, 'Enter / 组合输入不触发发送')
  assert.equal(calls.promote.length, promoteBeforeKeys, 'Enter / 组合输入不触发施工指令')

  // ---- 6. 同模型同阶段用 previousId 续问 ----
  await typeQuestion('只读工作区怎么补测？')
  await click(panelButton('预览发送内容'))
  await settle()
  assert.equal(calls.preview[2].previousId, 'pv-2', '同模型同阶段携带上一轮会话 id')
  await click(panelButton('确认发送给 评审员'))
  await settle()
  assert.deepEqual(plain(calls.ask[1]), { id: 'pv-3', confirmed: true })
  assert.equal(roundNodes().length, 2, '第二轮保留')

  // ---- 7. 取消确认中的 ask：close 会话，迟到回答不写回 ----
  await typeQuestion('这轮会被取消')
  await click(panelButton('预览发送内容'))
  await settle()
  const askGate = deferred()
  askDeferred = askGate
  await click(panelButton('确认发送给 评审员'))
  await settle()
  assert.equal(calls.ask[2].id, 'pv-4', '第三轮 ask 已受理请求')
  assert.ok(text().includes('正在发送'), '发送中状态可见')
  await click(panelButton('取消'))
  await settle()
  assert.ok(calls.close.includes('pv-4'), '取消时 close 在途会话')
  assert.equal(roundNodes().length, 2, '取消后无新回合')
  await act(async () => askGate.resolve({ ok: true, value: { answer: '迟到的回答不该出现' } }))
  await settle()
  assert.equal(roundNodes().length, 2, '迟到回答不写回')
  assert.ok(!text().includes('迟到的回答'), '迟到回答文本不出现')
  assert.equal(panelButton('预览发送内容').disabled, false, '取消后输入解锁')

  // ---- 8. 迟到预览不写回并补 close ----
  const previewGate = deferred()
  previewDeferred = previewGate
  await click(panelButton('预览发送内容'))
  await settle()
  assert.ok(text().includes('正在生成预览'), '预览加载态可见')
  await typeQuestion('另一条新问题')
  await settle()
  assert.ok(!text().includes('正在生成预览'), '改问题取消在途预览并解锁')
  const latePreviewValue = makePreviewValue(calls.preview[calls.preview.length - 1])
  await act(async () => previewGate.resolve({ ok: true, value: latePreviewValue }))
  await settle()
  assert.ok(!text().includes('即将发送给'), '迟到预览不写回')
  assert.ok(calls.close.includes(latePreviewValue.id), '迟到预览被 close')

  // ---- 9. 换模型：旧会话关闭、从空对话开始 ----
  await selectModel('ag-b')
  await settle()
  assert.ok(calls.close.includes(calls.ask[1].id), '换模型关闭旧会话链（最近完成的 pv-3）')
  assert.equal(roundNodes().length, 0, '换模型从空对话开始')
  assert.equal(modelSelect().value, 'ag-b', '模型已切换')
  await typeQuestion('问模型 B')
  await click(panelButton('预览发送内容'))
  await settle()
  const previewB = calls.preview[calls.preview.length - 1]
  assert.equal(previewB.agentId, 'ag-b', '预览发往新模型')
  assert.equal(previewB.revision, 'rev-b1', '接收方 revision 随模型')
  assert.equal(previewB.previousId, undefined, '新模型无 previousId')
  await click(panelButton('确认发送给 队员'))
  await settle()
  assert.equal(roundNodes().length, 1, '模型 B 会话独立')
  const chainB = calls.ask[calls.ask.length - 1].id

  // ---- 10. 切回模型 A：同样从空开始，不残留旧回合 ----
  await selectModel('ag-a')
  await settle()
  assert.ok(calls.close.includes(chainB), '切回模型关闭 B 会话')
  assert.equal(roundNodes().length, 0, '切回后不残留旧回合')
  assert.equal(panelButton('预览发送内容').disabled, true, '空问题不可预览')

  // ---- 11. 转为施工指令：预填编辑 → 单独确认 → warning 提示 → 防重发 ----
  await typeQuestion('请总结这个阶段的遗留风险')
  await click(panelButton('预览发送内容'))
  await settle()
  await click(panelButton('确认发送给 评审员'))
  await settle()
  assert.equal(roundNodes().length, 1, '模型 A 新回合就绪')
  const roundId = calls.ask[calls.ask.length - 1].id
  await click(panelButton('转为施工指令'))
  await settle()
  assert.ok(instructionInput(), '编辑区出现')
  assert.equal(instructionInput().value, `模型回答（${roundId}）：只读工作区的导出用例尚未执行。`, '编辑区预填该轮回答')
  assert.equal(instructionInput().getAttribute('maxlength'), '4000', 'instruction 上限 4000 字')
  await typeInstruction('请补测只读工作区的导出行为，并附回归证据。')
  promoteResult = { ok: true, warning: '请人工复核改动范围' }
  await click(panelButton('确认发送施工指令'))
  await settle()
  assert.deepEqual(plain(calls.promote[0]), {
    id: roundId, instruction: '请补测只读工作区的导出行为，并附回归证据。', confirmed: true
  }, 'promote 携带回合 id、编辑后指令与显式确认')
  assert.equal(sentCalls, 1, '成功后回调 onSent')
  assert.ok(text().includes('施工指令已受理 · 请人工复核改动范围'), '按 warning 提示')
  assert.ok(roundNodes()[0].textContent.includes('已转为施工指令'), '回合标记已转指令')
  assert.equal(panelButton('转为施工指令'), undefined, '防重发：已转回合入口消失')
  assert.equal(instructionInput(), null, '成功后编辑区关闭')

  // ---- 12. promote 失败保留编辑可重试；成功默认提示已受理；编辑区 Enter 不触发发送 ----
  await typeQuestion('再问一条')
  await click(panelButton('预览发送内容'))
  await settle()
  await click(panelButton('确认发送给 评审员'))
  await settle()
  const roundId2 = calls.ask[calls.ask.length - 1].id
  await click(panelButton('转为施工指令'))
  await typeInstruction('改为：先核对只读工作区行为。')
  const promoteBeforeEnter = calls.promote.length
  await act(async () => {
    instructionInput().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await settle()
  assert.equal(calls.promote.length, promoteBeforeEnter, '编辑区 Enter 不触发发送')
  promoteResult = { ok: false, error: '主任务正在执行，暂不能接收施工指令' }
  await click(panelButton('确认发送施工指令'))
  await settle()
  assert.equal(calls.promote[calls.promote.length - 1].id, roundId2, 'promote 对应第二轮会话 id')
  assert.ok(text().includes('主任务正在执行'), 'promote 失败报错可见')
  assert.equal(text().split('主任务正在执行').length - 1, 1, '错误只渲染一处')
  assert.ok(instructionInput(), '失败后编辑区保留可重试')
  promoteResult = null
  await click(panelButton('确认发送施工指令'))
  await settle()
  assert.equal(sentCalls, 2, '重试成功再回调 onSent')
  assert.ok(text().includes('施工指令已受理'), '默认成功提示已受理')
  assert.ok(!text().includes('请人工复核'), '无 warning 时不含警示后缀')
  assert.equal(panelButton('转为施工指令'), undefined, '重试成功后同样防重发')

  // ---- 13. 撤销外发：policy(false) 回写后关闭旧会话并清空本地对话 ----
  const chainNow = calls.ask[calls.ask.length - 1].id
  await click(outboundBox())
  await settle()
  assert.deepEqual(plain(calls.policy[calls.policy.length - 1]),
    { taskId: 'task-1', policyRevision: currentOverview.policyRevision, outbound: false }, '撤销外发调 policy')
  await applyOverview()
  assert.ok(text().includes('旁路外发已关闭'), '重新关闸')
  assert.equal(roundNodes().length, 0, '撤销后清空本地对话')
  assert.ok(calls.close.includes(chainNow), '撤销外发关闭旧会话')
  assert.equal(questionInput(), null, '提问入口随关闸移除')

  // ---- 14. 全程 close 不重复；按钮全部 type=button ----
  assert.equal(new Set(calls.close).size, calls.close.length, '每个会话 id 只 close 一次')
  assert.ok([...document.querySelectorAll('.relay-discussion button')].every((node) => node.type === 'button'),
    '全部按钮 type=button')

  // ---- 15. 卸载：迟到预览仍被 close，且不写回任何界面 ----
  await click(outboundBox())
  await settle()
  await applyOverview()
  assert.ok(questionInput(), '再次开启后输入可用')
  const unmountGate = deferred()
  previewDeferred = unmountGate
  await typeQuestion('卸载前的问题')
  await click(panelButton('预览发送内容'))
  await settle()
  const unmountPreviewInput = calls.preview[calls.preview.length - 1]
  await act(async () => appRoot.unmount())
  await settle()
  const unmountLateValue = makePreviewValue(unmountPreviewInput)
  await act(async () => unmountGate.resolve({ ok: true, value: unmountLateValue }))
  await settle()
  assert.ok(calls.close.includes(unmountLateValue.id), '卸载后的迟到预览仍被 close')
  assert.equal(new Set(calls.close).size, calls.close.length, 'close 全程不重复')
  assert.equal(document.querySelector('.relay-discussion'), null, '面板已卸载')

  console.log(`smoke-ui-relay-discussion: ${calls.preview.length} previews / ${calls.ask.length} asks / ${calls.promote.length} promotes / ${calls.close.length} closes / policy ${calls.policy.length} — all passed`)
} catch (error) {
  console.error('smoke-ui-relay-discussion FAILED:', error.message)
  console.error(error.stack)
  process.exitCode = 1
}

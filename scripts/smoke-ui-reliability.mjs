import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const emptyApi = {
  agents: { list: async () => [], save: async (list) => list },
  presets: { list: async () => [], save: async (list) => list, newId: async () => 'preset-test', models: async () => ({ source: 'catalog', models: [] }) },
  settings: { get: async () => ({}), set: async (patch) => patch, onUpdated: () => () => {} },
  workspace: { gitSummary: async () => ({ ok: false, code: 'not-a-repo', error: 'stub' }) }
}
window.agentdeck = emptyApi

const outfile = path.join(root, 'out/smoke-ui-reliability.cjs')
await build({
  stdin: {
    contents: "import './scripts/fixtures/ui-visual-bridge'; export { act, createElement, Fragment } from 'react'; export { createRoot } from 'react-dom/client'; export { ui } from './src/renderer/src/ui/interaction-center'; export { AgentsView, canPersistList } from './src/renderer/src/components/AgentsView'; export { ConfirmHost } from './src/renderer/src/ui/Confirm'; export { SettingsView, validateTuningValue } from './src/renderer/src/components/SettingsView'; export { UsageView } from './src/renderer/src/components/UsageView'; export { WorkspaceView } from './src/renderer/src/components/WorkspaceView'; export { QuickCreateModal } from './src/renderer/src/components/QuickCreateModal'; export { TriageBar } from './src/renderer/src/ui/TriageBar';",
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

const { act, createElement, Fragment, createRoot, ui, AgentsView, ConfirmHost, SettingsView, UsageView, WorkspaceView, QuickCreateModal, TriageBar, canPersistList, validateTuningValue } = await import(pathToFileURL(outfile).href)
assert.equal(canPersistList('loading', [], false), false)
assert.equal(canPersistList('error', [{ id: 'existing' }], false), false)
assert.equal(canPersistList('ready', null, false), false)
assert.equal(canPersistList('ready', [], true), false)
assert.equal(canPersistList('ready', [], false), true)

assert.match(validateTuningValue('', 1, 10), /请输入数值/)
assert.match(validateTuningValue('1.5', 1, 10), /整数/)
assert.match(validateTuningValue('11', 1, 10), /1 到 10/)
assert.equal(validateTuningValue('10', 1, 10), null)
assert.equal(validateTuningValue('0', 0, 10), null)

const api = window.agentdeck
const original = Object.fromEntries(['agents', 'presets', 'settings', 'analytics'].map((key) => [key, { ...api[key] }]))
const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)
const host = document.getElementById('app')
let reactRoot
const mount = async (Component, props = {}) => {
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(Component, props), createElement(ConfirmHost))) })
}
const unmount = async () => {
  await act(async () => { reactRoot.unmount() })
  for (const key of Object.keys(original)) Object.assign(api[key], original[key])
}
const click = (node) => act(async () => {
  assert(node, 'click target exists')
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
const fill = (node, value) => act(async () => {
  const prototype = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const choose = (node, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
})
const blur = (node) => act(async () => { node.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })) })
const retry = () => [...host.querySelectorAll('button')].find((node) => node.textContent.trim() === '重试')

try {
  // Real page: unread lists cannot be saved; successful retry preserves existing entries.
  const existing = (await original.agents.list()).map((agent, i) => ({ ...agent, presetId: i === 0 ? 'p1' : i === 1 ? 'p2' : undefined }))
  const presets = ['p1', 'p2'].map((id) => ({ id, name: id, baseURL: 'https://example.test', apiKey: 'fixture-only', createdAt: 1 }))
  const saves = []
  const presetSaves = []
  let finishSave
  api.agents.list = async () => { throw new Error('agents unavailable') }
  api.presets.list = async () => { throw new Error('presets unavailable') }
  api.agents.save = (list) => { saves.push(list); return new Promise((resolve) => { finishSave = resolve }) }
  api.presets.save = async (list) => { presetSaves.push(list); return list }
  await mount(AgentsView)
  assert(host.textContent.includes('Agent 加载失败'))
  assert(host.textContent.includes('预设加载失败'))
  assert.ok(host.querySelector('.view-header-count') === null, "host.querySelector('.view-header-count') 应为 null")
  assert([...host.querySelectorAll('.view-header-actions button')].every((button) => button.disabled))
  assert.equal(saves.length, 0)
  api.agents.list = async () => existing
  api.presets.list = async () => presets
  await click(retry())
  await click(retry())
  assert.equal(host.querySelector('.view-header-count').textContent, String(existing.length))
  await click(host.querySelector('.view-header-actions .primary'))
  await fill(host.querySelector('.dialog input'), 'New fixture agent')
  const saveButton = host.querySelector('.dialog-footer .primary')
  await act(async () => {
    saveButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
    saveButton.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
  })
  assert.equal(saves.length, 1, 'duplicate submits are excluded while a save is pending')
  assert(saveButton.disabled)
  assert.equal(saves[0].length, existing.length + 1)
  assert.deepEqual(saves[0].slice(0, existing.length), existing)
  await act(async () => finishSave(saves[0]))
  assert.ok(host.querySelector('.dialog') === null, "host.querySelector('.dialog') 应为 null")
  api.agents.save = async (list) => { saves.push(list); return list }
  const presetCard = [...host.querySelectorAll('.tm-card')].find((node) => node.querySelector('.tm-name')?.textContent === 'p1')
  await click(presetCard.querySelector('.tm-act-danger'))
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  assert.equal(saves.at(-1).length, existing.length + 1, 'removing a preset must not delete agents')
  assert.equal(saves.at(-1)[0].presetId, undefined)
  assert.equal(saves.at(-1)[1].presetId, 'p2', 'unrelated preset bindings survive')
  assert.deepEqual(presetSaves.at(-1).map((item) => item.id), ['p2'])
  await unmount()
  console.log('PASS real Agent page: failed reads, retry, write gating, complete snapshots and preset references')

  // Usage: first failure is not zero usage; late range responses never win.
  const report = await original.analytics.summary()
  api.analytics.summary = async () => { throw new Error('usage unavailable') }
  await mount(UsageView)
  assert(host.textContent.includes('统计加载失败'))
  assert.ok(host.querySelector('.us-stat-figure') === null, "host.querySelector('.us-stat-figure') 应为 null")
  api.analytics.summary = original.analytics.summary
  await click(retry())
  assert(host.querySelector('.us-stat-figure'))
  const requests = []
  api.analytics.summary = () => new Promise((resolve) => requests.push(resolve))
  await click(host.querySelectorAll('.us-seg button')[1])
  await click(host.querySelectorAll('.us-seg button')[2])
  assert.equal(requests.length, 2)
  await act(async () => requests[1]({ ...report, totals: { ...report.totals, runs: 37 } }))
  await act(async () => requests[0]({ ...report, totals: { ...report.totals, runs: 5 } }))
  assert.equal(host.querySelectorAll('.us-stat-figure')[1].textContent, '37')
  api.analytics.summary = async () => { throw new Error('refresh unavailable') }
  await click(host.querySelector('.us-controls > button'))
  assert(host.querySelector('.data-state-stale'))
  assert.equal(host.querySelectorAll('.us-stat-figure')[1].textContent, '37')
  await unmount()
  console.log('PASS real Usage page: first error, retry, out-of-order ranges and stale snapshot')

  // Settings: invalid drafts stay visible; correcting them commits once.
  const settings = await original.settings.get()
  const settingsWrites = []
  api.settings.get = async () => { throw new Error('settings unavailable') }
  api.settings.set = async (patch) => { settingsWrites.push(patch); return { ...settings, ...patch } }
  await mount(SettingsView, { section: 'advanced', onSection() {} })
  assert(host.textContent.includes('设置加载失败'))
  api.settings.get = async () => settings
  await click(retry())
  const number = host.querySelector('input[type=number]')
  await fill(number, '0')
  await blur(number)
  assert.equal(number.value, '0')
  assert.equal(number.getAttribute('aria-invalid'), 'true')
  assert(document.getElementById(number.getAttribute('aria-describedby')).textContent.includes('1 到 1440'))
  assert.equal(settingsWrites.length, 0)
  await fill(number, '12')
  await blur(number)
  await blur(number)
  assert.equal(number.getAttribute('aria-invalid'), null)
  assert.deepEqual(settingsWrites, [{ turnIdleTimeoutMs: 720000 }])
  await fill(number, '')
  await blur(number)
  assert.equal(number.value, '')
  assert.equal(number.getAttribute('aria-invalid'), 'true')
  assert.equal(settingsWrites.length, 1)
  await unmount()
  console.log('PASS real Settings page: read retry, invalid drafts, ARIA feedback and valid single commit')

  // A settings broadcast is newer than an in-flight initial read.
  let finishRead
  api.settings.get = () => new Promise((resolve) => { finishRead = resolve })
  await mount(SettingsView, { section: 'general', onSection() {} })
  await act(async () => { await original.settings.set({ concurrency: 3 }) })
  // 外观卡新增「界面字号」滑杆后不能再按 DOM 顺序取第一个 range：按字段标签精确定位
  const concurrencyRange = () =>
    [...host.querySelectorAll('input[type=range]')]
      .find((node) => node.closest('.field')?.querySelector('.field-label')?.textContent?.includes('并发任务数'))
  assert.equal(concurrencyRange().value, '3')
  await act(async () => { finishRead({ ...settings, concurrency: 1 }) })
  assert.equal(concurrencyRange().value, '3', 'old read must not overwrite a settings broadcast')
  await unmount()
  console.log('PASS settings broadcast supersedes a pending read')

  // Workspace: unavailable directory data is recoverable and invalid modes explain why.
  api.agents.list = async () => { throw new Error('directory unavailable') }
  await mount(WorkspaceView, { onCreated() {}, workspaceDir: 'C:\\fixture', onPickWorkspace() {} })
  await fill(host.querySelector('.workspace-prompt'), 'Fixture task')
  assert(host.querySelector('.workspace-agent-error'))
  assert(host.querySelector('.workspace-actions .primary').disabled)
  api.agents.list = original.agents.list
  await click(retry())
  assert.ok(host.querySelector('.workspace-agent-error') === null, "host.querySelector('.workspace-agent-error') 应为 null")
  assert.equal(host.querySelector('.workspace-actions .primary').disabled, false)
  await click(host.querySelectorAll('.workspace-types button')[1])
  const completion = host.querySelector('.workspace-mode-fields textarea')
  assert.equal(completion.getAttribute('aria-invalid'), 'true')
  assert(document.getElementById(completion.getAttribute('aria-describedby')))
  assert(host.querySelector('.workspace-actions .primary').disabled)
  await fill(completion, 'The regression suite passes')
  assert.equal(completion.getAttribute('aria-invalid'), null)
  assert.equal(host.querySelector('.workspace-actions .primary').disabled, false)
  await click(host.querySelectorAll('.workspace-types button')[2])
  await act(async () => {})
  // 团队会议是另一张表单：默认两位成员；删到一位就不能开始，说明原因
  const seats = () => [...host.querySelectorAll('.mc-p[data-seat]')]
  const start = () => host.querySelector('[data-meeting-start]')
  assert.equal(seats().length, 2)
  assert(start().disabled, '没写想法不能开始')
  await fill(host.querySelector('.mc-idea'), 'Fixture idea')
  assert.equal(start().disabled, false)
  await click(seats()[0].querySelector('.mc-x'))
  assert(start().disabled)
  assert(host.querySelector('.mc-start').textContent.includes('至少要 2 个人'))
  const add = host.querySelector('.mc-p.is-add select')
  await choose(add, add.options[1].value)
  assert.equal(seats().length, 2)
  assert.equal(start().disabled, false)
  await unmount()
  console.log('PASS real Workspace: directory retry, completion requirements and meeting participant validation')

  // Workspace: unbinding workspace submits workdir: '' end-to-end.
  const origIssuesCreate = api.issues.create
  const origTasksGet = api.tasks.get
  let createdPayload = null
  let chosenWorkspace = 'SENTINEL'
  api.issues.create = async (input) => {
    createdPayload = input
    return { id: 'iss_unbound', identifier: 'AD-99', title: input.title, description: input.description, status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 't_unbound' }
  }
  api.tasks.get = async (id) => id === 't_unbound'
    ? { id: 't_unbound', title: createdPayload?.title ?? '', prompt: createdPayload?.description ?? '', workdir: createdPayload?.workdir ?? '', backend: 'zcode', status: 'queued', createdAt: 1, eventCount: 0 }
    : null
  let createdTask = null
  try {
    await mount(WorkspaceView, {
      onCreated(task) { createdTask = task },
      workspaceDir: 'C:\\fixture',
      recentWorkspaces: ['C:\\fixture'],
      onPickWorkspace() {},
      onChooseWorkspace(dir) { chosenWorkspace = dir }
    })
    await click(host.querySelectorAll('.workspace-types button')[0])
    await click(host.querySelector('.ws-clear-btn'))
    assert.equal(chosenWorkspace, '', 'clearing workspace notifies parent with empty string')
    assert(host.querySelector('.workspace-switcher').classList.contains('is-unbound'), 'workspace switcher enters unbound state')
    await fill(host.querySelector('.workspace-prompt'), 'No-workspace brainstorm task')
    await click(host.querySelector('.workspace-actions .primary'))
    assert.equal(createdPayload?.workdir, '', 'submitting unbound task sends empty workdir')
    assert.equal(createdTask?.id, 't_unbound', 'unbound task creation completes and reports task')
    assert.equal('continuousRelay' in createdPayload, false, 'continuous relay is off unless the user turns it on')
    const relayToggle = () => [...host.querySelectorAll('.handoff-zone .qc-mini-pill')].find((node) => node.textContent.includes('持续施工'))
    await click(relayToggle())
    assert.equal(relayToggle().getAttribute('aria-pressed'), 'true', 'continuous relay toggle reports its state')
    await fill(host.querySelector('.workspace-prompt'), 'Phased work')
    await click(host.querySelector('.workspace-actions .primary'))
    assert.equal(createdPayload?.continuousRelay, true, 'continuous relay reaches the create payload')
    assert.equal(relayToggle().getAttribute('aria-pressed'), 'false', 'continuous relay resets after submit')
  } finally {
    api.issues.create = origIssuesCreate
    api.tasks.get = origTasksGet
    await unmount()
  }
  console.log('PASS real Workspace: creating a task without assigning a workspace')

  // —— 确认框提交中阻断取消（审查阻塞 B2 回归）：onConfirm 在途时取消/遮罩不得把 Promise 结成 false ——
  let rejectConfirm
  const confirmResult = ui.confirm({
    title: '删除该任务？', body: 'fixture', danger: true, confirmText: '删除',
    onConfirm: () => new Promise((_, reject) => { rejectConfirm = reject })
  })
  let settled = false
  void confirmResult.then((value) => { settled = true; return value })
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(ConfirmHost)) })
  const footer = () => host.querySelector('.confirm-dialog .dialog-footer')
  await act(async () => { footer().querySelectorAll('button')[1].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  assert(footer().querySelectorAll('button')[0].disabled, '提交中：取消按钮禁用')
  assert.equal(footer().querySelectorAll('button')[1].textContent, '提交中…', '提交中：确认按钮进入 busy 态')
  // 提交中点遮罩与取消按钮都不能结算（已发出的操作无法撤销，取消即撒谎）
  await act(async () => { host.querySelector('.overlay').dispatchEvent(new window.MouseEvent('click', { bubbles: false })) })
  await act(async () => { footer().querySelectorAll('button')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  await act(async () => { await Promise.resolve() })
  assert.equal(settled, false, '提交中：取消路径未把 Promise 结算成 false')
  assert(host.querySelector('.confirm-dialog'), '确认框仍在（未被取消关闭）')
  // 失败后承接错误：显示错误 + 重试/关闭，此时关闭 = 正常结算 false
  await act(async () => { rejectConfirm(new Error('删除被拒绝')) })
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  assert(host.querySelector('.confirm-error')?.textContent.includes('删除被拒绝'), '失败态展示错误信息')
  await act(async () => { footer().querySelectorAll('button')[0].dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
  await act(async () => { await Promise.resolve() })
  assert.equal(await confirmResult, false, '失败后关闭按取消结算 false')
  assert.equal(settled, true)
  await unmount()
  console.log('PASS ConfirmHost: 提交中阻断取消（按钮/遮罩），失败态承接错误后可关闭')

  // —— 快捷新建弹窗（动态思考）回归：提交后分诊条等待时弹窗应已关闭，而非等选完思考强度才关。
  // 宿主最小复刻 App 的挂载方式：onClose 即把弹窗从根卸载（App 里 quickCreateOpen=false → 渲染 null）。
  // 覆盖：提交即关+分诊等待+尚未创建；取消后重开草稿保留；已取消会话的晚到成功不得关闭重开弹窗、
  // 不得覆盖新草稿；选档后恰好提交一次并回调一次。
  {
    const quickAgent = { id: 'ag_quick', name: '快建队员', role: '队员', backend: 'zcode', thinking: 'auto' }
    const origQuick = { agentsList: api.agents.list, issuesCreate: api.issues.create, tasksGet: api.tasks.get, triage: api.triage }
    const creates = []
    const assessCalls = []
    const cancelCalls = []
    const createdTasks = []
    let qcCloseCount = 0
    let qcOpen = true
    let releaseAssess = null
    let deliverIssue = null
    api.agents.list = async () => [quickAgent]
    api.triage = {
      assess: (input) => { assessCalls.push(input); return new Promise((resolve) => { releaseAssess = resolve }) },
      cancel: (requestId) => { cancelCalls.push(requestId); return { ok: true } }
    }
    api.issues.create = (input) => { creates.push(input); return new Promise((resolve) => { deliverIssue = resolve }) }
    api.tasks.get = async (id) => id === 't_quick1'
      ? { id: 't_quick1', title: creates.at(-1)?.title ?? '', prompt: creates.at(-1)?.description ?? '', workdir: '', backend: 'zcode', status: 'running', createdAt: 1, eventCount: 0 }
      : null
    const renderQuick = () => {
      reactRoot.render(createElement(Fragment, null,
        qcOpen && createElement(QuickCreateModal, {
          open: true,
          onClose() { qcCloseCount += 1; qcOpen = false; renderQuick() },
          onCreated(task) { createdTasks.push(task) },
          workspaceDir: '',
          recentWorkspaces: [],
          contextTick: 0,
          onPickWorkspace() {},
          onOpenWorkspaces() {}
        }),
        createElement(TriageBar)
      ))
    }
    try {
      qcOpen = true
      await act(async () => { reactRoot = createRoot(host); renderQuick() })
      const overlay = () => host.querySelector('.qc-overlay')
      const promptBox = () => host.querySelector('.qc-dialog .workspace-prompt')
      const submitBtn = () => host.querySelector('.qc-submit-btn')
      const triageBar = () => host.querySelector('.triage-bar')
      const pill = (label) => [...host.querySelectorAll('.triage-pill')].find((node) => node.textContent.trim() === label)
      await fill(promptBox(), '第一版草稿')
      assert.equal(promptBox().value, '第一版草稿')
      assert.equal(submitBtn().disabled, false, '动态思考 Agent 就绪后提交按钮可用')
      await click(submitBtn())
      // 原缺陷断言：分诊条等待时快捷弹窗必须已关闭（此前要等选完思考强度才关），且 Issue 尚未创建
      assert.ok(overlay() === null, '提交后分诊条等待时快捷弹窗应已关闭（原缺陷：等选完思考强度才关）')
      assert(qcCloseCount >= 1, 'onClose 已回调，宿主据此卸载弹窗')
      assert(triageBar(), '分诊条正在等待（confirm-triage）')
      assert.equal(creates.length, 0, '分诊等待期间 Issue 尚未创建')
      await click([...host.querySelectorAll('.triage-btn')].find((node) => node.textContent.includes('立即评估')))
      assert(triageBar()?.classList.contains('triage-stage-assessing'), '已进入分诊评估中')
      assert.equal(assessCalls.length, 1, '分诊评估恰好发起一次')
      assert.equal(assessCalls[0].prompt, '第一版草稿', '评估输入带上草稿内容')
      assert.ok(overlay() === null, '评估期间弹窗保持关闭')
      await click(triageBar().querySelector('.triage-close'))
      assert.ok(triageBar() === null, '取消后分诊条收起')
      assert.equal(cancelCalls.length, 1, '取消已通知中止在飞评估请求')
      qcOpen = true
      await act(async () => { renderQuick() })
      assert(overlay(), '重开后弹窗回到界面')
      assert.equal(promptBox().value, '第一版草稿', '取消重开后草稿保留')
      assert.equal(submitBtn().disabled, false, '重开后可再次提交')
      // 晚到成功：已取消会话的评估结果迟到，不得关闭重开的弹窗、不得覆盖新草稿、不得补建/回调
      await act(async () => { releaseAssess({ ok: true, decision: { level: 'max', source: 'triage', via: 'fallback', reason: '迟到的评估结论', durationMs: 1 } }) })
      assert(overlay(), '晚到成功不得关闭重开的弹窗')
      assert.equal(promptBox().value, '第一版草稿', '晚到成功不得覆盖新草稿')
      assert.equal(creates.length, 0, '已取消会话的晚到成功不得补建 Issue')
      assert.equal(createdTasks.length, 0, '已取消会话的晚到成功不得触发回调')
      assert.ok(triageBar() === null, '晚到成功不得复活分诊条')
      await click(submitBtn())
      assert.ok(overlay() === null, '再次提交后弹窗同样立即关闭')
      assert(triageBar(), '分诊条再次等待')
      assert.equal(assessCalls.length, 1, '本轮直接选档，不再发起评估')
      await click(pill('高'))
      assert.ok(triageBar() === null, '选档后分诊条收起')
      assert.equal(creates.length, 1, '恰好创建一次：取消的首次不建，选档的这次只发一次')
      assert.equal(creates[0].description, '第一版草稿')
      assert.equal(creates[0].thinking, 'high', '选档档位进入创建载荷')
      assert.equal(creates[0].thinkingSource, 'user', '手动选档来源为 user')
      assert.equal(creates[0].thinkingReason, '发送前手动指定')
      assert.equal(creates[0].startNow, true)
      await act(async () => { deliverIssue({ id: 'iss_quick', identifier: 'AD-98', title: creates[0].title, description: creates[0].description, status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 't_quick1' }) })
      assert.equal(createdTasks.length, 1, '选档提交后 onCreated 恰好回调一次')
      assert.equal(createdTasks[0].id, 't_quick1')
      assert.ok(overlay() === null, '创建完成后弹窗保持关闭，不再有关窗副作用')
      assert.equal(qcCloseCount, 2, '两次分诊各关一次，创建成功不重复关窗')
      qcOpen = true
      await act(async () => { renderQuick() })
      assert.equal(promptBox().value, '', '已创建草稿清空')
      await fill(promptBox(), '等待创建')
      await click(submitBtn())
      await click(pill('高'))
      assert.equal(creates.length, 2)
      qcOpen = true
      await act(async () => { renderQuick() })
      await fill(promptBox(), '另一份草稿')
      await act(async () => { deliverIssue({ id: 'iss_quick2', taskId: 't_quick1' }) })
      assert.equal(createdTasks.length, 2)
      assert.equal(qcCloseCount, 3)
      assert.equal(promptBox()?.value, '另一份草稿', '创建返回时不误关新窗口或清空新草稿')
      await unmount()
      console.log('PASS QuickCreateModal: 动态思考提交即关窗，取消重开草稿保留，晚到成功不回灌，选档提交一次并回调')
    } finally {
      api.agents.list = origQuick.agentsList
      api.issues.create = origQuick.issuesCreate
      api.tasks.get = origQuick.tasksGet
      if (origQuick.triage === undefined) delete api.triage
      else api.triage = origQuick.triage
    }
  }
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot?.unmount())
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}
assert.deepEqual(unhandled, [], 'no unhandled read/save rejections')
console.log('UI RELIABILITY SMOKE PASSED')

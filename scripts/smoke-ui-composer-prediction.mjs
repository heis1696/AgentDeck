// Real SettingsView and TaskComposer with an offline, controllable preload.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<div id="app"></div>', {
  url: 'http://localhost/', pretendToBeVisual: true, runScripts: 'outside-only'
})
const { window } = dom
const { document } = window
window.IS_REACT_ACT_ENVIRONMENT = true
window.HTMLElement.prototype.scrollIntoView = () => {}
window.MessageChannel = class {
  port1 = { onmessage: null }
  port2 = { postMessage: () => window.setTimeout(() => this.port1.onmessage?.(), 0) }
}

const settingsListeners = new Set()
const agentUpdateListeners = new Set()
const settingsWrites = []
const requests = []
const cancels = []
const policyReads = []
const policyWrites = []
const sends = []
let settings
let policyHandler
const updateSettings = (patch) => {
  settings = { ...settings, ...patch }
  for (const handler of settingsListeners) handler(settings)
  return settings
}
const plain = (value) => JSON.parse(JSON.stringify(value))

const policiesByMode = {
  native: {
    mode: 'native',
    workspace: '测试工作区',
    recipient: 'Claude Code · 当前 CLI 会话',
    revision: 'native-1',
    outbound: false,
    fallback: {
      recipient: '独立预测师 · example-fast · api.example.org',
      revision: 'fallback-1',
      outbound: false
    }
  },
  model: {
    mode: 'model',
    workspace: '测试工作区',
    recipient: '预测师 · example-fast · mock.invalid',
    revision: 'preset-1',
    outbound: false
  },
  issue: {
    mode: 'issue',
    workspace: '测试工作区',
    recipient: 'Issue 主模型 · gpt-5.4 · api.example.org',
    revision: 'issue-1',
    outbound: false
  }
}

const prediction = {
  request: (input) => new Promise((resolve, reject) => requests.push({ input: plain(input), resolve, reject })),
  cancel: async (input) => { cancels.push(plain(input)); return { ok: true } },
  policy: async (input) => {
    policyReads.push(plain(input))
    if (policyHandler) return policyHandler(input)
    const mode = settings?.composerPrediction
    return plain(policiesByMode[mode] ?? { workspace: '', revision: '', outbound: false, unavailable: '预测设置不可用' })
  },
  setPolicy: async (input) => {
    policyWrites.push(plain(input))
    const mode = settings?.composerPrediction
    const current = policiesByMode[mode]
    if (!current) throw new Error('no policy for mode')
    if (input.target === 'fallback') {
      if (mode !== 'native' || !current.fallback || input.revision !== current.fallback.revision) throw new Error('stale')
      current.fallback = { ...current.fallback, outbound: input.outbound }
      return plain(current)
    }
    if (input.revision !== current.revision) throw new Error('stale')
    policiesByMode[mode] = { ...current, outbound: input.outbound }
    return plain(policiesByMode[mode])
  }
}

window.agentdeck = {
  settings: {
    get: async () => settings,
    set: async (patch) => { settingsWrites.push(plain(patch)); return updateSettings(patch) },
    onUpdated: (handler) => {
      settingsListeners.add(handler)
      return () => settingsListeners.delete(handler)
    }
  },
  agents: {
    onUpdated: (handler) => {
      agentUpdateListeners.add(handler)
      return () => agentUpdateListeners.delete(handler)
    }
  },
  composerPrediction: prediction,
  tasks: {
    followUp: async (...args) => { sends.push(args); return { ok: true } },
    sendFollowUpNow: async (...args) => { sends.push(args); return { ok: true } },
    enqueueFollowUp: async (...args) => { sends.push(args); return { ok: true } }
  },
  workspace: { listEntries: async () => ({ ok: true, entries: [] }) }
}

const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { act, createElement, StrictMode } from 'react'
    import { createRoot } from 'react-dom/client'
    import { DEFAULT_SETTINGS } from './src/shared/types'
    import { SettingsView } from './src/renderer/src/components/SettingsView'
    import { TaskComposer } from './src/renderer/src/components/task/TaskComposer'
    import { patchTaskDraft, taskDraftSlot } from './src/renderer/src/hooks/taskDrafts'
    import { interactionLayers } from './src/renderer/src/ui/interaction-layer'
    window.harness = { act, createElement, StrictMode, createRoot, DEFAULT_SETTINGS, SettingsView,
      TaskComposer, patchTaskDraft, taskDraftSlot, interactionLayers }
  ` },
  bundle: true, write: false, jsx: 'automatic', platform: 'browser', format: 'iife',
  loader: { '.css': 'empty' }
})
window.eval(outputFiles[0].text)
const { act, createElement, StrictMode, createRoot, DEFAULT_SETTINGS, SettingsView, TaskComposer, patchTaskDraft, taskDraftSlot, interactionLayers } = window.harness
settings = { ...DEFAULT_SETTINGS, composerPrediction: undefined }
const root = createRoot(document.querySelector('#app'))
const props = {
  rootId: 'task-a', rootWorkdir: 'mock', rootStatus: 'done', rootRunId: 'run-a',
  rootBackend: 'claude', rootSessionId: 'session-1', rootAgentId: 'ag_main',
  rootPendingFollowUps: [], rootHasPendingQuestion: false, rootHasHandoff: false,
  agents: [
    { id: 'ag_main', name: '主开发', backend: 'claude', model: 'claude-sonnet', presetId: 'p-main' },
    { id: 'ag_prediction', name: '预测师', backend: 'zcode', model: 'example-fast', presetId: 'p-pred' }
  ],
  skills: [],
  onSentFollowUp() {}, onRefreshEvents() {}, onOpenGoalCreate() {}, onOpenMeeting() {}, onOpenFork() {}
}
const draw = (component) => act(async () => root.render(createElement(StrictMode, null, component)))
const render = (patch) => draw(createElement(TaskComposer, { ...props, ...patch }))
const input = () => document.querySelector('.chat-composer textarea')
const candidate = () => document.querySelector('.composer-prediction-suggestion')
const policyPanel = () => document.querySelector('.composer-prediction-policy')
const button = (label, parent = document) => [...parent.querySelectorAll('button')].find((node) => node.textContent.trim() === label)
const click = (node) => act(async () => node.click())
const key = async (value, options) => {
  const event = new window.KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true, ...options })
  await act(async () => input().dispatchEvent(event))
  return event.defaultPrevented
}
const type = (el, value) => act(async () => {
  const prototype = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const compose = (phase) => act(async () => input().dispatchEvent(new window.CompositionEvent(`composition${phase}`, { bubbles: true })))
const local = { source: 'local', text: '请列出还需要验证的场景。' }
const native = { source: 'native', text: '截个图我看看' }
const model = { source: 'model', text: '请先核对失败的用例。' }
const issue = { source: 'issue', text: '补充一下主模型的边界核对。' }
const resolve = (result) => act(async () => requests.at(-1).resolve(result))
const setMode = (composerPrediction) => act(async () => updateSettings({ composerPrediction }))
const focusWindow = () => act(async () => window.dispatchEvent(new window.Event('focus')))

try {
  // 1. SettingsView: searchability & all 5 modes
  await draw(createElement(SettingsView, { section: 'general', onSection() {} }))
  const search = document.querySelector('[aria-label="搜索设置"]')
  for (const term of ['外发', '原生预测', '预测师', 'Issue 主模型']) {
    await type(search, term)
    const searchItem = document.querySelector('.settings-search-results [role="option"]')
    assert.match(searchItem.textContent, /对话预测.*常规/, `search "${term}" locates 对话预测`)
    await click(searchItem)
  }
  const field = [...document.querySelectorAll('.field')].find((row) => row.querySelector('.field-label')?.textContent === '对话预测')
  const trigger = field.querySelector('button')
  assert.match(trigger.textContent, /本地建议/)
  const pickSettingOption = async (label, expectedHint) => {
    await click(trigger)
    const options = [...document.querySelectorAll('[role="option"]')]
    const option = options.find((node) => (node.querySelector('.menu-label')?.textContent ?? node.textContent).trim() === label)
    assert.ok(option, `option "${label}" is rendered`)
    if (expectedHint) assert.equal(option.querySelector('.menu-hint')?.textContent.trim(), expectedHint)
    await click(option)
  }
  await click(trigger)
  assert.deepEqual(
    [...document.querySelectorAll('[role="option"] .menu-label')].map((n) => n.textContent.trim()),
    ['关闭', '本地建议', '原生预测', '独立预测 Agent', 'Issue 主模型']
  )
  await click(trigger)
  for (const [label, value, hint] of [
    ['关闭', 'off'],
    ['原生预测', 'native', '推荐'],
    ['独立预测 Agent', 'model'],
    ['Issue 主模型', 'issue'],
    ['本地建议', 'local', '默认']
  ]) {
    await pickSettingOption(label, hint)
    assert.deepEqual(settingsWrites.at(-1), { composerPrediction: value })
  }
  assert.deepEqual(policyWrites, [])

  // 2. Local mode: StrictMode dedup, Tab/Esc, draft versioning, IME, menus, layers, task switch, protections
  await render()
  assert.equal(requests.length, 1, 'StrictMode does not duplicate a prediction')
  assert.deepEqual(Object.keys(requests[0].input).sort(), ['requestId', 'sourceRunId', 'taskId'])
  assert.equal(policyPanel(), null)
  assert.deepEqual(policyReads, [])
  await resolve(local)
  assert.match(candidate().textContent, /本地建议.*还需要验证.*Tab.*Esc/)
  assert.equal(await key('Tab', { shiftKey: true }), false)
  assert.equal(await key('Tab', { keyCode: 229 }), false)
  assert.ok(candidate())
  assert.equal(await key('Tab'), true)
  assert.equal(input().value, local.text)
  assert.equal(candidate(), null)
  await type(input(), '编辑后的建议')
  assert.equal(input().value, '编辑后的建议')
  assert.equal(taskDraftSlot('task-a').history.length, 0)
  await type(input(), '')
  assert.equal(requests.length, 1)
  assert.equal(await key('ArrowUp'), false, 'a prediction is absent from history')

  await render({ rootRequestSpanId: 'next-span' })
  await resolve(local)
  assert.equal(await key('Escape'), true)
  assert.equal(input().value, '')
  assert.equal(candidate(), null)
  assert.equal(await key('Tab'), false)
  await render({ rootRequestSpanId: 'next-span' })
  assert.equal(requests.length, 2)

  await render({ rootRunId: 'edited-run' })
  const beforeEdit = requests.at(-1)
  // React can batch these edits together, leaving identical visible text.
  await act(async () => {
    patchTaskDraft('task-a', { prompt: '人工输入' })
    patchTaskDraft('task-a', { prompt: '' })
    beforeEdit.resolve(local)
  })
  assert.equal(candidate(), null)
  assert.equal(input().value, '')
  assert.equal(requests.length, 3)

  await render({ rootRunId: 'ime-run' })
  const beforeIme = requests.at(-1)
  await compose('start')
  assert.deepEqual(cancels.at(-1), beforeIme.input)
  assert.equal(await key('Tab', { isComposing: true }), false)
  assert.equal(await key('Escape', { isComposing: true }), false)
  await resolve(local)
  assert.equal(candidate(), null)
  await compose('end')
  assert.equal(requests.length, 4)

  await render({ rootRunId: 'menu-run' })
  const beforeMenu = requests.at(-1)
  await click(button('技能'))
  assert.ok(document.querySelector('.chat-composer [role="listbox"]'))
  assert.deepEqual(cancels.at(-1), beforeMenu.input)
  await resolve(local)
  assert.equal(candidate(), null)
  assert.equal(await key('Escape'), true)
  assert.ok(document.querySelector('.chat-composer [role="listbox"]') === null, `document.querySelector('.chat-composer [role="listbox"]') 应为 null`)
  await click(button('文件'))
  await render({ rootRunId: 'file-menu-run' })
  assert.equal(requests.length, 5)
  await key('Escape')
  assert.equal(requests.length, 6)
  let layerId
  await act(async () => { layerId = interactionLayers.push({ kind: 'modal', name: 'test' }) })
  assert.deepEqual(cancels.at(-1), requests.at(-1).input)
  await render({ rootRunId: 'layer-run' })
  assert.equal(requests.length, 6)
  await act(async () => interactionLayers.release(layerId))
  assert.equal(requests.length, 7)

  const fromA = requests.at(-1)
  await render({ rootId: 'task-b', rootRunId: 'run-b' })
  assert.deepEqual(cancels.at(-1), fromA.input)
  assert.equal(requests.at(-1).input.taskId, 'task-b')
  assert.notEqual(requests.at(-1).input.requestId, fromA.input.requestId)
  await act(async () => fromA.resolve(local))
  assert.equal(candidate(), null)
  await resolve(null)
  assert.equal(candidate(), null)
  await render({ rootRunId: 'layer-run' })
  assert.equal(requests.length, 8, 'returning to the same task and turn does not retry')

  await render({ rootRunId: undefined })
  await render({ rootRunId: 'question-run', rootHasPendingQuestion: true })
  await render({ rootRunId: 'permission-run', rootHasPendingPermission: true })
  await render({ rootRunId: 'handoff-run', rootHasHandoff: true })
  await render({ rootRunId: 'pending-run', rootPendingFollowUps: [{ id: 'f1', content: 'queued', createdAt: 1 }] })
  await render({ rootRunId: 'bg-run', rootHasBackgroundWait: true })
  await render({ rootRunId: 'git-run', rootHasGitOperation: true })
  await render({ rootRunId: 'busy-run', rootStatus: 'running' })
  await render({ rootRunId: 'queued-run', rootStatus: 'queued' })
  await render({ rootRunId: 'compact-run', compacting: true })
  await act(async () => patchTaskDraft('task-a', { busy: true }))
  await render({ rootRunId: 'submit-run' })
  assert.equal(requests.length, 8)
  await act(async () => patchTaskDraft('task-a', { busy: false }))
  const beforeOff = requests.at(-1)
  await setMode('off')
  assert.deepEqual(cancels.at(-1), beforeOff.input)
  await render({ rootRunId: 'off-run' })
  await act(async () => beforeOff.resolve(local))
  assert.equal(candidate(), null)
  assert.equal(requests.length, 9)
  assert.deepEqual(policyReads, [])

  // 3. Model mode (独立预测 Agent): explicit consent on SAME turn, no duplicate outbound on toggle/switch, stale/unavailable degradation
  await setMode('model')
  assert.ok(policyPanel())
  assert.match(policyPanel().querySelector('summary').textContent, /独立预测 Agent · 当前工作区/)
  assert.equal(button('允许预测师兜底', policyPanel()), undefined)
  assert.deepEqual(policyReads.at(-1), { taskId: 'task-a' })
  assert.deepEqual(policyWrites, [], 'selecting model mode alone does not grant consent')
  await resolve(local)
  assert.match(candidate().textContent, /本地建议/)

  // Reject unconsented remote suggestion
  await render({ rootRunId: 'unconsented-model-run' })
  await resolve(model)
  assert.equal(candidate(), null, 'ignore model suggestion before explicit consent')

  // First explicit consent on THIS SAME turn triggers a prediction request
  await click(policyPanel().querySelector('summary'))
  assert.match(policyPanel().textContent, /测试工作区.*预测师.*mock\.invalid.*可能产生费用/)
  const countBeforeConsent = requests.length
  await click(button('允许外发', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'preset-1', outbound: true })
  assert.equal(requests.length, countBeforeConsent + 1, 'first explicit consent on the turn triggers a request')
  const pendingModel = requests.at(-1)
  policiesByMode.model.scopeId = 'preset-1'
  policiesByMode.model.revision = 'renewed'
  await focusWindow()
  assert.notDeepEqual(cancels.at(-1), pendingModel.input)
  assert.equal(requests.at(-1), pendingModel)
  await resolve(model)
  assert.match(candidate().textContent, /预测师建议.*失败的用例/)
  await draw(null)
  await render({ rootRunId: 'unconsented-model-run' })
  assert.match(candidate().textContent, /预测师建议.*失败的用例/)
  assert.equal(requests.at(-1), pendingModel)
  policiesByMode.model.revision = 'preset-1'
  delete policiesByMode.model.scopeId
  await focusWindow()

  // Turning off and back on, or switching mode away and back on same turn avoids duplicate outbound
  await click(button('关闭外发', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'preset-1', outbound: false })
  assert.equal(candidate(), null)
  const countAfterClose = requests.length
  await click(button('允许外发', policyPanel()))
  assert.equal(requests.length, countAfterClose, 're-enabling consent on the same turn avoids duplicate outbound')
  await setMode('local')
  await setMode('model')
  assert.equal(requests.length, countAfterClose, 'switching mode back to model on same turn avoids duplicate outbound')

  // Stale revision handling & refresh
  await click(button('关闭外发', policyPanel()))
  policiesByMode.model = {
    ...policiesByMode.model,
    recipient: '预测师 · 新模型 · new.mock.invalid',
    revision: 'preset-2'
  }
  await click(button('允许外发', policyPanel()))
  assert.equal(policyWrites.at(-1).revision, 'preset-1')
  assert.match(policyPanel().textContent, /new\.mock\.invalid.*未能更新/)
  assert.equal(policiesByMode.model.outbound, false)
  await click(button('允许外发', policyPanel()))
  assert.equal(policyWrites.at(-1).revision, 'preset-2')
  assert.equal(policiesByMode.model.outbound, true)

  // Timeout & no retry on same turn
  await render({ rootRunId: 'timeout-run' })
  await act(async () => requests.at(-1).reject(new Error('simulated timeout')))
  assert.equal(candidate(), null)
  const afterTimeout = requests.length
  await render({ rootRunId: 'timeout-run' })
  assert.equal(requests.length, afterTimeout)

  // Preset invalidation & workspace restriction -> explicit degradation & offline local fallback
  policiesByMode.model = { mode: 'model', workspace: '敏感工作区', revision: 'restricted', outbound: false, unavailable: '工作区禁止外发' }
  await focusWindow()
  assert.equal(button('允许外发', policyPanel()).disabled, true)
  assert.match(policyPanel().textContent, /工作区禁止外发.*本地建议/)
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
  await render({ rootRunId: 'offline-run' })
  await resolve(local)
  assert.match(candidate().textContent, /本地建议/)
  await render({ rootRunId: 'restricted-run' })
  await resolve(model)
  assert.equal(candidate(), null, 'ignore a model response when policy forbids it')
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: true })

  const beforeLocal = requests.at(-1)
  await render({ rootRunId: 'switch-run' })
  const fromModel = requests.at(-1)
  assert.notEqual(fromModel, beforeLocal)
  await setMode('local')
  assert.equal(policyPanel(), null)
  assert.deepEqual(cancels.at(-1), fromModel.input)
  await act(async () => fromModel.resolve(local))
  assert.equal(candidate(), null)
  assert.equal(requests.at(-1), fromModel, 'a mode change does not retry the same turn')

  // 4. Native mode: CLI context/cost/Claude turn notice, independent fallback toggle, fallback visibility, mode mismatch guard
  await setMode('native')
  assert.ok(policyPanel())
  assert.match(policyPanel().textContent, /原生预测 · 当前工作区/)
  assert.match(policyPanel().textContent, /Claude Code · 当前 CLI 会话/)
  assert.match(policyPanel().textContent, /自身会话上下文.*额外费用.*Claude 允许后从下个适用回合起生效/)
  assert.match(policyPanel().textContent, /原生能力不可用时.*独立预测师 · example-fast · api\.example\.org.*可能产生费用/)
  assert.ok(button('允许原生预测', policyPanel()))
  assert.ok(button('允许预测师兜底', policyPanel()))

  // Unconsented native rejects native and model
  await render({ rootRunId: 'native-turn-1' })
  await resolve(native)
  assert.equal(candidate(), null, 'native suggestion ignored before consent')

  // Primary native consent does NOT implicitly enable fallback
  const beforeNativeAllow = requests.length
  await click(button('允许原生预测', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'native-1', outbound: true })
  assert.equal(policiesByMode.native.fallback.outbound, false, 'no implicit fallback consent')
  assert.equal(requests.length, beforeNativeAllow + 1, 'first explicit native consent triggers request')
  assert.equal(button('正在等待原生预测…', policyPanel()).disabled, true)
  await resolve(native)
  assert.match(candidate().textContent, /原生建议.*截个图我看看/)

  // Fallback model suggestion is still rejected while fallback.outbound is false
  await render({ rootRunId: 'native-turn-2' })
  policiesByMode.native.nativeNotice = '当前 Codex 版本未提供可用的原生预测接口'
  await resolve(model)
  assert.match(policyPanel().querySelector('summary').textContent, /原生不可用.*展开允许预测师兜底/)
  delete policiesByMode.native.nativeNotice
  assert.equal(candidate(), null, 'fallback model suggestion rejected until fallback is explicitly consented')

  // Enable fallback via target: 'fallback' and fallback.revision; consumes returned full policy
  const beforeFallbackAllow = requests.length
  await click(button('允许预测师兜底', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), {
    taskId: 'task-a',
    revision: 'fallback-1',
    outbound: true,
    target: 'fallback'
  })
  assert.equal(requests.length, beforeFallbackAllow + 1, 'first explicit fallback consent on turn triggers request')
  await resolve(model)
  assert.match(candidate().textContent, /预测师建议.*失败的用例/, 'native mode accepts consented fallback model')

  // Disabling fallback hides fallback model suggestion immediately
  await click(button('关闭预测师兜底', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), {
    taskId: 'task-a',
    revision: 'fallback-1',
    outbound: false,
    target: 'fallback'
  })
  assert.equal(candidate(), null)

  // Primary unavailable + fallback consented -> explicit fallback degradation notice
  policiesByMode.native = {
    mode: 'native',
    workspace: '测试工作区',
    recipient: 'Claude Code · 当前 CLI 会话',
    revision: 'native-2',
    outbound: false,
    unavailable: '当前 CLI 会话不支持原生预测',
    fallback: {
      recipient: '独立预测师 · example-fast · api.example.org',
      revision: 'fallback-2',
      outbound: true
    }
  }
  await focusWindow()
  assert.equal(button('允许原生预测', policyPanel()).disabled, true)
  assert.match(policyPanel().textContent, /当前 CLI 会话不支持原生预测.*已降级为独立预测师兜底/)
  await render({ rootRunId: 'native-degraded-fallback' })
  await resolve(model)
  assert.match(candidate().textContent, /预测师建议.*失败的用例/)

  // Fallback preset invalidation explicitly shown while primary native works
  policiesByMode.native = {
    mode: 'native',
    workspace: '测试工作区',
    recipient: 'Codex · 当前 CLI 会话',
    revision: 'native-3',
    outbound: true,
    fallback: {
      recipient: '独立预测师 · broken · api.example.org',
      revision: 'fallback-3',
      outbound: false,
      unavailable: '预测师预设已失效'
    }
  }
  await focusWindow()
  assert.equal(button('允许预测师兜底', policyPanel()).disabled, true)
  assert.match(policyPanel().textContent, /预测师预设已失效.*兜底不可用/)
  await render({ rootRunId: 'native-primary-only' })
  await resolve(native)
  assert.match(candidate().textContent, /原生建议/)

  policiesByMode.native.nativeNotice = '当前 Codex 版本未提供可用的原生预测接口'
  policiesByMode.native.fallback.unavailable = '预测师仅允许本机回环地址使用 HTTP，请改用 HTTPS 预设'
  await focusWindow()
  assert.match(policyPanel().querySelector('summary').textContent, /原生不可用.*HTTPS/)

  // When policy.fallback is absent, fallback switch MUST NOT be rendered
  policiesByMode.native = {
    mode: 'native',
    workspace: '测试工作区',
    recipient: 'Codex · 当前 CLI 会话',
    revision: 'native-4',
    outbound: true
  }
  await focusWindow()
  assert.equal(button('允许预测师兜底', policyPanel()), undefined)
  assert.equal(button('关闭预测师兜底', policyPanel()), undefined)
  assert.doesNotMatch(policyPanel().textContent, /原生能力不可用时/)

  // policy.mode mismatch (wrong mode or missing mode) is rejected with explicit warning and no outbound
  const readsBeforeMismatch = policyReads.length
  const requestsBeforeMismatch = requests.length
  policyHandler = async () => ({
    mode: 'model',
    workspace: '测试工作区',
    recipient: '错位策略',
    revision: 'wrong-1',
    outbound: true
  })
  await render({ rootRunId: 'native-mismatch' })
  assert.ok(policyReads.length > readsBeforeMismatch)
  assert.equal(requests.length, requestsBeforeMismatch, 'mismatched policy.mode does not trigger request')
  assert.match(policyPanel().textContent, /模式不一致/)
  assert.equal(button('允许原生预测', policyPanel()), undefined)
  assert.ok(button('重新核对', policyPanel()))
  policyHandler = async () => ({
    workspace: '测试工作区',
    recipient: '旧版无模式',
    revision: 'legacy-1',
    outbound: true
  })
  await click(button('重新核对', policyPanel()))
  assert.equal(requests.length, requestsBeforeMismatch, 'policy missing mode does not authorize outbound')
  assert.match(policyPanel().textContent, /缺少模式标识/)
  policyHandler = null
  await click(button('重新核对', policyPanel()))
  assert.equal(requests.length, requestsBeforeMismatch + 1, 'matching policy restores prediction')
  await resolve(native)
  assert.match(candidate().textContent, /原生建议/)

  // 5. Issue mode & re-check on workspace / run / source / agent updates
  const readsBeforeIssue = policyReads.length
  const requestsBeforeIssue = requests.length
  await setMode('issue')
  assert.ok(policyReads.length > readsBeforeIssue, 'switching mode re-checks policy')
  assert.equal(requests.length, requestsBeforeIssue, 'switching to unconsented issue mode does not retry already-attempted turn')
  assert.match(policyPanel().textContent, /Issue 主模型 · 当前工作区/)
  assert.equal(button('允许预测师兜底', policyPanel()), undefined)
  await render({ rootRunId: 'issue-turn-0' })
  assert.equal(requests.length, requestsBeforeIssue + 1)
  await resolve(local)
  assert.match(candidate().textContent, /本地建议/)

  // Unconsented issue rejects issue suggestion
  await render({ rootRunId: 'issue-turn-1' })
  await resolve(issue)
  assert.equal(candidate(), null, 'issue suggestion rejected before explicit consent')

  // First explicit consent in issue mode triggers request & shows 主模型建议
  const beforeIssueAllow = requests.length
  await click(button('允许外发', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'issue-1', outbound: true })
  assert.equal(requests.length, beforeIssueAllow + 1)
  await resolve(issue)
  assert.match(candidate().textContent, /主模型建议.*边界核对/)

  // Toggling issue consent off and on does not resend on the same turn
  await click(button('关闭外发', policyPanel()))
  assert.equal(candidate(), null)
  const countBeforeIssueReallow = requests.length
  await click(button('允许外发', policyPanel()))
  assert.equal(requests.length, countBeforeIssueReallow, 're-enabling issue consent on same turn avoids duplicate outbound')

  // Re-check triggers on workdir, backend, agentId, agent roster update, predictionRunModel update
  for (const patch of [
    { rootWorkdir: 'mock-2' },
    { rootBackend: 'codex' },
    { rootAgentId: 'ag_alt' },
    { rootPredictionRunModel: { runId: 'issue-turn-1', agentId: 'ag_alt', backend: 'codex', model: 'gpt-5.4', presetId: 'p2', binding: 'b2' } }
  ]) {
    const before = policyReads.length
    await render(patch)
    assert.ok(policyReads.length > before, `policy re-checks on ${Object.keys(patch)[0]}`)
  }
  const beforeAgentBroadcast = policyReads.length
  await act(async () => { for (const fn of agentUpdateListeners) fn([]) })
  assert.ok(policyReads.length > beforeAgentBroadcast, 'policy re-checks on agents:onUpdated')

  // 6. Legacy / partial preload protection & no auto-send / history writes
  window.agentdeck.composerPrediction = { request: prediction.request, cancel: prediction.cancel }
  await render({ rootId: 'partial-legacy', rootRunId: 'partial-run' })
  assert.equal(policyPanel(), null)
  assert.equal(await key('Tab'), false)

  delete window.agentdeck.composerPrediction
  await render({ rootId: 'legacy', rootRunId: 'legacy-run' })
  assert.equal(await key('Tab'), false)
  assert.equal(await key('Escape'), false)
  assert.equal(policyPanel(), null)
  assert.deepEqual(sends, [], 'request, dismiss and accept never send or authorize a task')
  assert.equal(window.localStorage.length, 0, 'predictions do not write history or storage')
  console.log('UI composer prediction passed (real settings and task composer, offline preload)')
} finally {
  await act(async () => root.unmount())
  window.close()
}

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
const settingsWrites = []
const requests = []
const cancels = []
const policyReads = []
const policyWrites = []
const sends = []
let settings
let currentPolicy = {
  workspace: '测试工作区', recipient: '分诊师 · 示例模型 · mock.invalid', revision: 'preset-1', outbound: false
}
const updateSettings = (patch) => {
  settings = { ...settings, ...patch }
  for (const handler of settingsListeners) handler(settings)
  return settings
}
const plain = (value) => JSON.parse(JSON.stringify(value))
const prediction = {
  request: (input) => new Promise((resolve, reject) => requests.push({ input: plain(input), resolve, reject })),
  cancel: async (input) => { cancels.push(plain(input)); return { ok: true } },
  policy: async (input) => { policyReads.push(plain(input)); return currentPolicy },
  setPolicy: async (input) => {
    policyWrites.push(plain(input))
    if (input.revision !== currentPolicy.revision) throw new Error('stale')
    currentPolicy = { ...currentPolicy, outbound: input.outbound }
    return currentPolicy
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
  rootPendingFollowUps: [], rootHasPendingQuestion: false, rootHasHandoff: false,
  agents: [], skills: [],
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
const model = { source: 'model', text: '请先核对失败的用例。' }
const resolve = (result) => act(async () => requests.at(-1).resolve(result))
const setMode = (composerPrediction) => act(async () => updateSettings({ composerPrediction }))
const focusWindow = () => act(async () => window.dispatchEvent(new window.Event('focus')))

try {
  await draw(createElement(SettingsView, { section: 'general', onSection() {} }))
  const search = document.querySelector('[aria-label="搜索设置"]')
  await type(search, '外发')
  const searchItem = document.querySelector('.settings-search-results [role="option"]')
  assert.match(searchItem.textContent, /对话预测.*常规/)
  await click(searchItem)
  const field = [...document.querySelectorAll('.field')].find((row) => row.querySelector('.field-label')?.textContent === '对话预测')
  const trigger = field.querySelector('button')
  assert.match(trigger.textContent, /本地建议/)
  for (const [label, value] of [['关闭', 'off'], ['模型预测', 'model'], ['本地建议', 'local']]) {
    await click(trigger)
    const option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent.trim() === label)
    await click(option)
    assert.deepEqual(settingsWrites.at(-1), { composerPrediction: value })
  }
  assert.deepEqual(policyWrites, [])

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
  assert.equal(document.querySelector('.chat-composer [role="listbox"]'), null)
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

  await setMode('model')
  assert.ok(policyPanel())
  assert.deepEqual(policyReads.at(-1), { taskId: 'task-a' })
  assert.deepEqual(policyWrites, [], 'selecting model mode alone does not grant consent')
  await resolve(local)
  assert.match(candidate().textContent, /本地建议/)
  await click(policyPanel().querySelector('summary'))
  assert.match(policyPanel().textContent, /测试工作区.*分诊师.*mock\.invalid.*可能产生费用/)
  await click(button('允许外发', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'preset-1', outbound: true })
  await render({ rootRunId: 'model-run' })
  await resolve(model)
  assert.match(candidate().textContent, /模型建议.*失败的用例/)
  await click(button('关闭外发', policyPanel()))
  assert.deepEqual(policyWrites.at(-1), { taskId: 'task-a', revision: 'preset-1', outbound: false })
  assert.equal(candidate(), null)

  currentPolicy = { ...currentPolicy, recipient: '分诊师 · 新模型 · new.mock.invalid', revision: 'preset-2' }
  await click(button('允许外发', policyPanel()))
  assert.equal(policyWrites.at(-1).revision, 'preset-1')
  assert.match(policyPanel().textContent, /new\.mock\.invalid.*未能更新/)
  assert.equal(currentPolicy.outbound, false)
  await click(button('允许外发', policyPanel()))
  assert.equal(policyWrites.at(-1).revision, 'preset-2')
  assert.equal(currentPolicy.outbound, true)

  await render({ rootRunId: 'timeout-run' })
  await act(async () => requests.at(-1).reject(new Error('simulated timeout')))
  assert.equal(candidate(), null)
  const afterTimeout = requests.length
  await render({ rootRunId: 'timeout-run' })
  assert.equal(requests.length, afterTimeout)

  currentPolicy = { workspace: '敏感工作区', revision: 'restricted', outbound: false, unavailable: '工作区禁止外发' }
  await focusWindow()
  assert.equal(button('允许外发', policyPanel()).disabled, true)
  assert.match(policyPanel().textContent, /工作区禁止外发/)
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value: false })
  await render({ rootRunId: 'offline-run' })
  await resolve(local)
  assert.match(candidate().textContent, /本地建议/)
  await render({ rootRunId: 'restricted-run' })
  await resolve(model)
  assert.equal(candidate(), null, 'ignore a model response when policy forbids it')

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

  delete window.agentdeck.composerPrediction
  await render({ rootId: 'legacy', rootRunId: 'legacy-run' })
  assert.equal(await key('Tab'), false)
  assert.equal(await key('Escape'), false)
  assert.equal(policyPanel(), null)
  assert.equal(requests.at(-1), fromModel)
  assert.deepEqual(sends, [], 'request, dismiss and accept never send or authorize a task')
  assert.equal(window.localStorage.length, 0, 'predictions do not write history or storage')
  console.log('UI composer prediction passed (real settings and task composer, offline preload)')
} finally {
  await act(async () => root.unmount())
  window.close()
}

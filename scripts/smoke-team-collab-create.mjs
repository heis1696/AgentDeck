#!/usr/bin/env node
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const watchdog = setTimeout(() => {
  console.error('联合攻坚创建冒烟超时')
  process.exit(1)
}, 30_000).unref()
const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'KeyboardEvent', 'MouseEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = () => [{ width: 100, height: 24 }]

const alpha = 'D:/Engineering/Alpha'
const beta = 'D:/Engineering/Beta'
const agent = (id, name, extras = {}) => ({ id, name, backend: 'codex', color: '#6699cc', isLeader: true, ...extras })
const agents = [
  agent('root', 'Astra', { thinking: 'auto' }),
  agent('api', '林舟', { workspaceKeys: [String.raw`d:\engineering\alpha`] }),
  agent('panel', '青禾', { isLeader: false, role: '队长', backend: 'zcode' }),
  agent('beta', '异地队长', { workspaceKeys: [String.raw`d:\engineering\beta`] }),
  agent('disabled', '停用队长', { disabled: true }),
  agent('read-only', '只读队长', { sharedWorkspace: true }),
  agent('worker', '普通队员', { isLeader: false }),
  agent('unknown', '未知后端', { backend: 'unregistered' }),
  agent('ag_triage', '系统分诊')
]
const issues = []
const tasks = []
const goals = []
const meetings = []
const triageCalls = []
window.agentdeck = {
  platform: 'win32',
  agents: { list: async () => agents },
  workspace: { gitSummary: async () => ({ ok: true, branch: 'main' }) },
  issues: { create: async (input) => {
    issues.push(structuredClone(input))
    return { id: `issue-${issues.length}`, taskId: `task-${issues.length}` }
  } },
  tasks: { get: async (id) => ({ id }) },
  goals: { create: async (input) => { goals.push(input) } },
  meetings: {
    createRoom: async (input) => { meetings.push(input); return { id: `meeting-${meetings.length}` } },
    start: async () => ({ ok: true })
  },
  triage: { assess: async (input) => {
    triageCalls.push(input)
    return { ok: true, decision: { level: 'medium', source: 'triage', reason: '评估完成' } }
  }, cancel: async () => ({ ok: true }) }
}

const outfile = path.join(root, 'out/smoke-team-collab-create.cjs')
await build({
  stdin: {
    contents: [
      "export { act, createElement, Fragment, useState } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { setSharedPathKeyPlatform } from './src/shared/path-key'",
      "export { WorkspaceView } from './src/renderer/src/components/WorkspaceView'",
      "export { QuickCreateModal } from './src/renderer/src/components/QuickCreateModal'",
      "export { TriageBar } from './src/renderer/src/ui/TriageBar'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', loader: { '.css': 'empty' },
  external: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'lucide-react']
})
const { act, createElement: h, Fragment, useState, createRoot, setSharedPathKeyPlatform, WorkspaceView, QuickCreateModal, TriageBar } = await import(pathToFileURL(outfile).href)
setSharedPathKeyPlatform(window.agentdeck.platform)
const host = document.getElementById('app')
const app = createRoot(host)

function Harness({ variant, initialFirstIssue }) {
  const [workdir, choose] = useState(alpha)
  const [open, setOpen] = useState(true)
  const [firstIssue, setFirstIssue] = useState(initialFirstIssue)
  const props = {
    workspaceDir: workdir, recentWorkspaces: [alpha, beta], onChooseWorkspace: choose,
    onPickWorkspace() {}, onOpenWorkspaces() {}, onCreated: (task) => tasks.push(task.id), contextTick: 0
  }
  return h(Fragment, null, h(TriageBar), variant === 'page' ? h(WorkspaceView, props) : h(Fragment, null,
    h('button', { type: 'button', onClick: () => setOpen(true) }, '重新打开快捷新建'),
    h(QuickCreateModal, {
      ...props, open, onClose: () => setOpen(false),
      firstIssue: firstIssue && { ...firstIssue, restoreAfterTriage: (restored) => { setFirstIssue(restored); setOpen(true) } }
    })
  ))
}

let mountCount = 0
const mount = (variant, initialFirstIssue) => act(async () => app.render(h(Harness, { key: ++mountCount, variant, initialFirstIssue })))
function query(selector, scope = host) {
  const element = scope.querySelector(selector)
  assert.ok(element, `找不到 ${selector}`)
  return element
}
function textElement(selector, text, scope = host) {
  const element = [...scope.querySelectorAll(selector)].find((item) => item.textContent.trim() === text)
  assert.ok(element, `找不到 ${selector}「${text}」`)
  return element
}
const button = (text) => textElement('button', text)
const click = (element) => act(async () => element.click())
const enter = (element) => act(async () => element.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
const setValue = (element, value) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, value)
  element.dispatchEvent(new window.Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
})
const prompt = () => query('textarea.workspace-prompt')
const later = () => textElement('button', host.querySelector('.qc-modal-form') ? '稍后执行' : '创建并稍后执行')
const captainList = () => query('.team-collab-choices:nth-of-type(2)')
const captain = (name) => query('input', textElement('label', name, captainList()))
const groupField = (name, index) => {
  const legend = textElement('.team-collab-group > legend', name)
  return [...legend.parentElement.querySelectorAll('textarea')][index]
}
const editorError = () => query('.team-collab-status').textContent
const mode = (name) => query('input', textElement('label', name, query('.team-collab-panel')))
const reopen = () => click(button('重新打开快捷新建'))

async function chooseWorkspace(dir) {
  await click(query('.workspace-switcher'))
  const option = [...host.querySelectorAll('.ws-menu-item')].find((item) => item.title === dir)
  assert.ok(option, `找不到工作区 ${dir}`)
  await click(option)
}

async function chooseAgent(id) {
  await click(query('.agent-picker-trigger'))
  await click(query(`[role="option"][id$="-${id}"]`))
}

const negotiated = { mode: 'negotiated', captainIds: ['api', 'panel'] }
const manual = {
  mode: 'manual', captainIds: ['api', 'panel'], plan: {
    groups: [
      { captainId: 'api', responsibility: '定义导出接口', acceptance: ['能重新导入', '输出包含版本'], writeScope: ['src/api/'], dependsOn: [] },
      { captainId: 'panel', responsibility: '实现导出面板', acceptance: ['取消后可以重试'], writeScope: ['src/ui/'], dependsOn: ['api'] }
    ],
    coordinatorScope: ['tests/'], sharedFiles: ['src/api/types.ts']
  }
}

async function fillManual() {
  await click(mode('手动分工'))
  assert.match(editorError(), /林舟.*职责/)
  assert.ok(later().disabled)
  await setValue(groupField('林舟', 0), '定义导出接口')
  await setValue(groupField('林舟', 1), ' 能重新导入\n\n输出包含版本 ')
  await setValue(groupField('林舟', 2), 'src/api/')
  await setValue(groupField('青禾', 0), '实现导出面板')
  await setValue(groupField('青禾', 1), '取消后可以重试')
  await setValue(groupField('青禾', 2), 'SRC/API/panel.ts')
  assert.match(editorError(), /重叠/)
  assert.ok(later().disabled)
  await setValue(groupField('青禾', 2), 'src/ui/')
  const dependsOn = (name, dependency) => query('input', textElement('label', dependency, groupField(name, 0).closest('fieldset')))
  await click(dependsOn('青禾', '林舟'))
  await click(dependsOn('林舟', '青禾'))
  assert.match(editorError(), /循环/)
  assert.ok(later().disabled)
  const before = issues.length
  await enter(prompt())
  assert.equal(issues.length, before, '键盘发送同样拦截循环依赖')
  await click(dependsOn('林舟', '青禾'))
  const fields = [...query('.team-collab-panel').querySelectorAll('textarea')]
  await setValue(fields.at(-2), 'tests/')
  await setValue(fields.at(-1), 'outside.ts')
  assert.match(editorError(), /共享文件.*越界/)
  assert.ok(later().disabled)
  await setValue(fields.at(-1), 'src/api/types.ts')
}

try {
  for (const variant of ['page', 'modal']) {
    for (const request of [negotiated, manual]) {
      await mount(variant)
      const before = issues.length
      await setValue(prompt(), `${variant} ${request.mode}`)
      await click(button('联合攻坚'))
      assert.equal(button('联合攻坚').getAttribute('aria-pressed'), 'true')
      assert.ok(button('持续施工').disabled)
      assert.match(query('.team-collab-coordinator').textContent, /Astra/)
      assert.deepEqual([...captainList().querySelectorAll('label')].map((item) => item.textContent.trim()), ['林舟', '青禾'])
      assert.match(editorError(), /至少选择/)
      assert.ok(later().disabled)
      await enter(prompt())
      await click(later())
      assert.equal(issues.length, before, '键盘和按钮均拦截空名单')
      await click(captain('林舟'))
      await click(captain('青禾'))
      if (request.mode === 'manual') await fillManual()
      assert.ok(!later().disabled)
      await click(later())
      assert.equal(issues.length, before + 1)
      assert.deepEqual(issues.at(-1).teamCollab, request)
      assert.equal(issues.at(-1).agentId, 'root')
      assert.equal(issues.at(-1).workdir, alpha)
      assert.equal(issues.at(-1).startNow, false)
      assert.ok(!Object.hasOwn(issues.at(-1), 'continuousRelay'))
      assert.equal(tasks.at(-1), `task-${issues.length}`)
      if (variant === 'modal') await reopen()
      assert.equal(button('联合攻坚').getAttribute('aria-pressed'), 'false')
      assert.equal(prompt().value, '')
      console.log(`PASS ${variant} ${request.mode}: issues.create ${JSON.stringify(issues.at(-1).teamCollab)}`)
    }

    await mount(variant)
    await setValue(prompt(), `${variant} ordinary relay`)
    await click(button('联合攻坚'))
    await click(captain('林舟'))
    await click(button('联合攻坚'))
    await click(button('持续施工'))
    assert.ok(button('联合攻坚').disabled)
    assert.match(editorError(), /关闭持续施工/)
    await click(later())
    assert.equal(issues.at(-1).continuousRelay, true)
    assert.ok(!Object.hasOwn(issues.at(-1), 'teamCollab'))
    console.log(`PASS ${variant} ordinary relay: continuousRelay=true, teamCollab absent`)

    if (variant === 'modal') await reopen()
    await setValue(prompt(), `${variant} plain task`)
    await click(later())
    assert.equal(issues.at(-1).description, `${variant} plain task`)
    assert.ok(!Object.hasOwn(issues.at(-1), 'teamCollab'))
    assert.ok(!Object.hasOwn(issues.at(-1), 'continuousRelay'))
    console.log(`PASS ${variant} plain task: teamCollab and continuousRelay absent`)
  }

  await mount('page')
  await setValue(prompt(), '分别保存目录和总协调的名单')
  await click(button('联合攻坚'))
  await click(captain('林舟'))
  await chooseWorkspace(beta)
  assert.deepEqual([...captainList().querySelectorAll('label')].map((item) => item.textContent.trim()), ['青禾', '异地队长'])
  assert.ok(later().disabled)
  await click(captain('异地队长'))
  await chooseWorkspace(alpha)
  assert.ok(captain('林舟').checked)
  await chooseAgent('api')
  assert.ok(![...captainList().querySelectorAll('label')].some((item) => item.textContent.trim() === '林舟'))
  assert.ok(later().disabled)
  await click(captain('Astra'))
  await chooseAgent('root')
  assert.ok(captain('林舟').checked)
  assert.ok(!captain('青禾').checked)
  await chooseWorkspace(beta)
  assert.ok(captain('异地队长').checked)
  await click(query('.ws-clear-btn'))
  assert.match(editorError(), /请选择.*Git 工作区/)
  assert.ok(later().disabled)
  await chooseWorkspace(alpha)
  await click(button('团队会议'))
  assert.ok(!host.querySelector('.team-collab-create'))
  await setValue(query('.mc-idea'), '讨论导出入口')
  if (host.querySelectorAll('[data-seat]').length < 2) await setValue(query('select[aria-label="添加成员"]'), 'panel')
  await click(query('[data-meeting-start]'))
  assert.equal(meetings.at(-1).topic, '讨论导出入口')
  assert.ok(!Object.hasOwn(meetings.at(-1), 'teamCollab'))
  assert.ok(!Object.hasOwn(issues.at(-1), 'teamCollab'))
  await click(button('目标模式'))
  assert.ok(!host.querySelector('.team-collab-create'))
  await setValue(query('.workspace-mode-fields textarea'), '输出可以导入')
  await click(later())
  assert.deepEqual(goals.at(-1).completionConditions, ['输出可以导入'])
  assert.ok(!Object.hasOwn(goals.at(-1), 'teamCollab'))
  assert.ok(!Object.hasOwn(issues.at(-1), 'teamCollab'))
  console.log('PASS workspace/coordinator draft isolation, meeting and goal creation without teamCollab')

  await mount('modal')
  await click(button('任务'))
  await setValue(prompt(), '分诊期间的原名单')
  await click(button('联合攻坚'))
  await click(captain('林舟'))
  await click(query('.mb-fold summary'))
  await setValue(query('.mb-select'), 'task')
  const memoryInputs = () => [...host.querySelectorAll('.mb-input')]
  await setValue(memoryInputs()[0], '2')
  await setValue(memoryInputs()[1], '4')
  const beforeTriage = issues.length
  await enter(prompt())
  assert.ok(!host.querySelector('.qc-dialog'))
  await click(query('[aria-label="取消发送"]'))
  assert.equal(issues.length, beforeTriage)
  await reopen()
  assert.ok(captain('林舟').checked)
  assert.equal(prompt().value, '分诊期间的原名单')
  assert.deepEqual(memoryInputs().map((input) => input.value), ['2', '4'])

  await enter(prompt())
  await click(button('立即评估'))
  assert.equal(triageCalls.at(-1).workdir, alpha)
  assert.ok(!Object.hasOwn(triageCalls.at(-1), 'teamCollab'))
  await reopen()
  await chooseWorkspace(beta)
  await click(captain('异地队长'))
  await setValue(prompt(), '新窗口的独立名单')
  // 新弹窗会挡住旧分诊条，按生产倒计时自动确认。
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2100)) })
  assert.equal(issues.length, beforeTriage + 1)
  assert.equal(issues.at(-1).workdir, alpha)
  assert.deepEqual(issues.at(-1).teamCollab, { mode: 'negotiated', captainIds: ['api'] })
  assert.deepEqual(issues.at(-1).memoryBudget, { processGiB: 2, treeGiB: 4 })
  assert.equal(issues.at(-1).thinking, 'medium')
  assert.equal(prompt().value, '新窗口的独立名单')
  assert.ok(captain('异地队长').checked)
  await click(later())
  assert.equal(issues.at(-1).workdir, beta)
  assert.deepEqual(issues.at(-1).teamCollab, { mode: 'negotiated', captainIds: ['beta'] })
  await reopen()
  assert.equal(button('联合攻坚').getAttribute('aria-pressed'), 'false')
  console.log('PASS triage cancellation restores the draft; confirmation submits the original workspace, roster and memory budget')

  const onboardingPrompt = '引导创建时保留协作名单'
  await mount('modal', { mode: 'task', prompt: onboardingPrompt, completion: '', workdir: alpha, agentId: 'root' })
  await click(button('联合攻坚'))
  await click(captain('林舟'))
  const beforeOnboarding = issues.length
  await enter(prompt())
  await click(query('[aria-label="取消发送"]'))
  assert.equal(issues.length, beforeOnboarding)
  assert.equal(prompt().value, onboardingPrompt)
  assert.ok(captain('林舟').checked)
  await click(later())
  assert.deepEqual(issues.at(-1).teamCollab, { mode: 'negotiated', captainIds: ['api'] })
  console.log('PASS onboarding draft restores the collaborative roster after triage cancellation')
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await act(async () => app.unmount())
  dom.window.close()
  clearTimeout(watchdog)
}
process.exit(process.exitCode ?? 0)

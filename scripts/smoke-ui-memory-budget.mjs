#!/usr/bin/env node
/**
 * scripts/smoke-ui-memory-budget.mjs — 设置页「内存保护」与创建任务「内存额度」UI 交互冒烟
 *
 * 挂载真实渲染层组件（SettingsView / WorkspaceView / QuickCreateModal / TriageBar / OnboardingStage），
 * 覆盖：
 *   1. 设置 → 常规 → 执行 内存保护：搜索定位、自动/自定义切换、小数与合法值保存、
 *      空/零/负数/单进程>整树/溢出阻拦及可见报错、恢复自动发送 null、外部设置广播不覆盖脏草稿；
 *   2. 普通创建路径（WorkspaceView variant="page"）：默认折叠省略 memoryBudget、展开自定义、
 *      非法值阻拦（禁止发送 + Enter 不发送）、合法小数透传、创建后重置不泄漏到下一任务或目标/会议模式；
 *   3. 快捷创建弹窗（QuickCreateModal）：非法输入不关窗不发单、合法覆盖透传并重置、
 *      动态思考并行提交提前关窗 + 取消后重开保留草稿与内存覆盖 + 重开编辑草稿保护、
 *      Onboarding 首单隔离不串草稿。
 *
 * 运行：node scripts/smoke-ui-memory-budget.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLButtonElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 120, height: 28 }] }
window.Element.prototype.scrollIntoView = () => {}

const outfile = path.join(root, 'out', 'smoke-ui-memory-budget.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement, Fragment, useState } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { ToastHost } from './src/renderer/src/ui/Toasts'",
      "export { TriageBar } from './src/renderer/src/ui/TriageBar'",
      "export { SettingsView } from './src/renderer/src/components/SettingsView'",
      "export { WorkspaceView } from './src/renderer/src/components/WorkspaceView'",
      "export { QuickCreateModal } from './src/renderer/src/components/QuickCreateModal'",
      "export { DEFAULT_SETTINGS } from './src/shared/types'"
    ].join('\n'),
    resolveDir: root,
    loader: 'tsx'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  jsx: 'automatic',
  external: ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client', 'lucide-react'],
  logLevel: 'silent'
})

const {
  act,
  createElement: h,
  Fragment,
  useState,
  createRoot,
  ui,
  ToastHost,
  TriageBar,
  SettingsView,
  WorkspaceView,
  QuickCreateModal,
  DEFAULT_SETTINGS
} = await import(pathToFileURL(outfile).href)

const host = document.getElementById('app')
const api = window.agentdeck
const original = {
  settings: { ...api.settings },
  agents: { ...api.agents },
  issues: { ...api.issues },
  tasks: { ...api.tasks },
  goals: { ...api.goals },
  meetings: { ...api.meetings },
  triage: api.triage
}

let reactRoot = null
const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => act(async () => { await wait() })
const click = (node) => act(async () => {
  assert.ok(node, 'click target exists')
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await wait()
})
const fill = (node, value) => act(async () => {
  assert.ok(node, 'input target exists')
  const proto = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await wait(10)
})
const choose = (node, value) => act(async () => {
  assert.ok(node, 'select target exists')
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
  await wait(10)
})
const pressKey = (node, key) => act(async () => {
  assert.ok(node, `key target exists (${key})`)
  node.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  await wait()
})
const unmount = async () => {
  if (reactRoot) {
    await act(async () => { reactRoot.unmount() })
    reactRoot = null
  }
  Object.assign(api.settings, original.settings)
  Object.assign(api.agents, original.agents)
  Object.assign(api.issues, original.issues)
  Object.assign(api.tasks, original.tasks)
  Object.assign(api.goals, original.goals)
  Object.assign(api.meetings, original.meetings)
  if (original.triage === undefined) delete api.triage
  else api.triage = original.triage
  ui.reset()
}

try {
  // =========================================================================
  // 1. SettingsView：设置 → 常规 → 执行 · 内存保护
  // =========================================================================
  {
    const baseSettings = { ...DEFAULT_SETTINGS, sharedDir: 'C:\\Workspace\\Shared' }
    delete baseSettings.memoryBudget
    let currentSettings = { ...baseSettings }
    const settingsListeners = new Set()
    const writes = []
    api.settings.get = async () => ({ ...currentSettings })
    api.settings.set = async (patch) => {
      writes.push(patch)
      currentSettings = { ...currentSettings, ...patch }
      for (const listener of settingsListeners) listener({ ...currentSettings })
      return { ...currentSettings }
    }
    api.settings.onUpdated = (listener) => {
      settingsListeners.add(listener)
      return () => settingsListeners.delete(listener)
    }

    function SettingsHost() {
      const [section, setSection] = useState('runtime')
      return h(Fragment, null, h(SettingsView, { section, onSection: setSection }), h(ToastHost))
    }

    await act(async () => {
      reactRoot = createRoot(host)
      reactRoot.render(h(SettingsHost))
    })
    await settle()

    // 搜索「内存保护」跳转到常规分区并聚焦额度选择器
    const searchInput = host.querySelector('input[aria-label="搜索设置"]')
    await fill(searchInput, '内存保护')
    const options = [...host.querySelectorAll('[role="option"]')]
    assert.ok(options.some((opt) => opt.textContent.includes('内存保护')), '搜索结果包含内存保护')
    await pressKey(searchInput, 'Enter')
    await settle()
    assert.ok(host.querySelector('[aria-current="page"]')?.textContent.includes('常规'), '搜索命中后跳转到常规分区')
    const modeSelect = () => host.querySelector('select[aria-label="默认额度"]')
    assert.ok(modeSelect() !== null, '渲染默认额度选择器')
    assert.equal(document.activeElement === modeSelect(), true, '搜索定位后聚焦默认额度选择器')
    assert.equal(modeSelect().value, 'auto', '缺省时处于自动模式')

    const block = () => host.querySelector('[data-memory-protection]')
    const btnByText = (text) => [...block().querySelectorAll('button')].find((b) => b.textContent.trim() === text)
    const inputs = () => [...block().querySelectorAll('input[type="number"]')]

    assert.equal(inputs().length, 0, '自动模式不写死示例数字输入框')
    assert.equal(btnByText('恢复自动').disabled, true, '已自动且干净时恢复自动禁用')
    assert.equal(btnByText('保存额度').disabled, true, '已自动且干净时保存额度禁用')

    // 切换自定义，空输入点保存应报错且禁止发送
    await choose(modeSelect(), 'custom')
    assert.equal(inputs().length, 2, '自定义模式显示单进程与整树输入框')
    assert.equal(inputs()[0].value, '', '自定义初始不写死 16')
    assert.equal(inputs()[1].value, '', '自定义初始不写死 24')
    await click(btnByText('保存额度'))
    assert.equal(writes.length, 0, '空输入禁止发送 settings.set')
    assert.ok(block().querySelector('[role="alert"]') !== null, '空输入显示可见报错')
    assert.equal(inputs()[0].getAttribute('aria-invalid'), 'true', '空单进程标 aria-invalid')
    assert.equal(inputs()[1].getAttribute('aria-invalid'), 'true', '空整树标 aria-invalid')

    // 0 / 负值 / 单进程 > 整树 / 溢出均被 isMemoryBudget 拦截
    for (const [p, t, label] of [
      ['0', '10', '0 值'],
      ['-2', '10', '负数'],
      ['20', '12', '单进程大于整树'],
      ['10', '9000000', '溢出安全字节上限']
    ]) {
      await fill(inputs()[0], p)
      await fill(inputs()[1], t)
      await click(btnByText('保存额度'))
      assert.equal(writes.length, 0, `${label} 禁止发送`)
      assert.ok(block().querySelector('[role="alert"]') !== null, `${label} 展示可见报错`)
    }

    // 合法小数保存
    await fill(inputs()[0], '15.5')
    await fill(inputs()[1], '23.75')
    assert.ok(block().querySelector('[role="alert"]') === null, '合法小数清除报错')
    await click(btnByText('保存额度'))
    assert.deepEqual(writes, [{ memoryBudget: { processGiB: 15.5, treeGiB: 23.75 } }], '保存发送精确小数 MemoryBudget')

    // 脏草稿不受无关设置广播覆盖
    await fill(inputs()[0], '18')
    await act(async () => { await api.settings.set({ theme: 'light' }) })
    assert.equal(inputs()[0].value, '18', '无关广播不覆盖本地草稿')

    // 恢复自动发送 null 并回到 auto
    await click(btnByText('恢复自动'))
    assert.deepEqual(writes.at(-1), { memoryBudget: null }, '恢复自动发送 memoryBudget: null')
    assert.equal(modeSelect().value, 'auto', '恢复后切回自动')
    assert.equal(inputs().length, 0, '恢复后收起自定义输入框')

    await unmount()
    console.log('PASS SettingsView 内存保护: 搜索定位、空/非法阻拦、小数保存、广播保护与恢复自动 null')
  }

  // =========================================================================
  // 2. WorkspaceView 普通工作区创建 + 非法阻拦 + 不跨任务/模式泄漏
  // =========================================================================
  {
    const creates = []
    let seq = 0
    api.agents.list = async () => [{ id: 'ag_std', name: '执行者', backend: 'zcode', color: '#3aa99f' }]
    api.issues.create = async (input) => {
      creates.push(input)
      const taskId = `t_std_${++seq}`
      return { id: `iss_${taskId}`, identifier: `AD-${seq}`, title: input.title, description: input.description, status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId }
    }
    api.tasks.get = async (id) => ({ id, title: 't', prompt: 'p', workdir: '', backend: 'zcode', status: 'running', createdAt: 1, eventCount: 0 })
    api.goals.create = async (input) => ({ id: 'g_1', text: input.text, issueId: input.issueId, status: 'draft', completionConditions: [], stopConditions: [], maxRuns: 1, maxDurationMs: 3600000, workdir: '', createdAt: 1, updatedAt: 1 })
    api.meetings.createRoom = async (input) => ({ id: 'm_1', ...input })
    api.meetings.start = async () => ({ ok: true })

    const createdTasks = []
    await act(async () => {
      reactRoot = createRoot(host)
      reactRoot.render(h(Fragment, null,
        h(WorkspaceView, { onCreated: (t) => createdTasks.push(t), workspaceDir: 'C:\\Projects\\AgentDeck', onPickWorkspace: () => {} }),
        h(ToastHost)
      ))
    })
    await settle()

    const details = () => host.querySelector('details.mb-fold')
    const summary = () => host.querySelector('.mb-fold-summary-row')
    const promptBox = () => host.querySelector('.workspace-prompt')
    const submitBtn = () => host.querySelector('.workspace-actions .btn.primary')
    const modeSelect = () => host.querySelector('select[aria-label="本次额度"]')
    const numInputs = () => [...host.querySelectorAll('.mb-fold input[type="number"]')]
    const kindTab = (label) => [...host.querySelectorAll('.workspace-types button')].find((b) => b.textContent.includes(label))

    assert.equal(details().open, false, '创建区内存额度默认折叠')
    assert.ok(summary().textContent.includes('跟随全局'), '折叠态显示跟随全局')

    // 默认跟随全局：omits memoryBudget
    await fill(promptBox(), '普通跟随全局任务')
    await click(submitBtn())
    assert.equal(creates.length, 1)
    assert.equal('memoryBudget' in creates[0], false, '跟随全局创建省略 memoryBudget')

    // 展开并设非法输入：阻拦提交（按钮禁用 + Enter 不发单 + 可见报错）
    await click(summary())
    assert.equal(details().open, true, '点击摘要展开内存额度')
    await choose(modeSelect(), 'task')
    await fill(promptBox(), '带非法额度的任务')
    assert.ok(details().querySelector('[role="alert"]') !== null, '未填额度时可见报错')
    assert.equal(submitBtn().disabled, true, '空额度禁用提交')
    await pressKey(promptBox(), 'Enter')
    assert.equal(creates.length, 1, '空额度 Enter 不发送')

    await fill(numInputs()[0], '20')
    await fill(numInputs()[1], '10')
    assert.ok(details().querySelector('[role="alert"]')?.textContent.includes('不能超过整树'), '单进程大于整树报错')
    assert.equal(submitBtn().disabled, true, '单进程大于整树禁用提交')
    await pressKey(promptBox(), 'Enter')
    assert.equal(creates.length, 1, '非法额度 Enter 禁止发送')

    // 修正为合法小数并提交，随后验证下一个任务已重置
    await fill(numInputs()[0], '6.5')
    await fill(numInputs()[1], '12.25')
    assert.ok(summary().textContent.includes('6.5 / 12.25 GiB'), '摘要显示覆盖值')
    assert.equal(submitBtn().disabled, false, '合法小数解除禁用')
    await click(submitBtn())
    assert.equal(creates.length, 2)
    assert.deepEqual(creates[1].memoryBudget, { processGiB: 6.5, treeGiB: 12.25 }, '普通创建真实发送覆盖 MemoryBudget')
    assert.equal(details().open, false, '创建完成后收起内存额度')
    assert.ok(summary().textContent.includes('跟随全局'), '创建完成后重置为跟随全局')

    await fill(promptBox(), '第二个普通任务')
    await click(submitBtn())
    assert.equal(creates.length, 3)
    assert.equal('memoryBudget' in creates[2], false, '覆盖值不泄漏到下一个任务')

    // 覆盖值不泄漏到目标模式与团队会议
    await click(summary())
    await choose(modeSelect(), 'task')
    await fill(numInputs()[0], '14')
    await fill(numInputs()[1], '20')
    await click(kindTab('目标模式'))
    assert.ok(host.querySelector('details.mb-fold') === null, '目标模式不展示任务内存额度选项')
    await fill(promptBox(), '目标模式任务')
    await fill(host.querySelector('.workspace-mode-fields textarea'), '测试全绿')
    await click(submitBtn())
    assert.equal(creates.length, 4)
    assert.equal('memoryBudget' in creates[3], false, '目标模式不发送 memoryBudget')
    await click(kindTab('任务'))
    assert.equal(details().open, false, '目标创建后切回任务已重置')

    await click(summary())
    await choose(modeSelect(), 'task')
    await fill(numInputs()[0], '9')
    await fill(numInputs()[1], '15')
    await click(kindTab('团队会议'))
    assert.ok(host.querySelector('details.mb-fold') === null, '团队会议不展示任务内存额度选项')
    const prevAgents = api.agents.list
    api.agents.list = async () => [
      { id: 'ag_m1', name: '甲', backend: 'zcode', color: '#3aa99f' },
      { id: 'ag_m2', name: '乙', backend: 'claude', color: '#4a90d9' }
    ]
    await click(kindTab('任务'))
    await click(kindTab('团队会议'))
    await settle()
    await fill(host.querySelector('.mc-idea'), '评审技术方案')
    await click(host.querySelector('[data-meeting-start]'))
    await settle()
    assert.equal(creates.length, 5)
    assert.equal('memoryBudget' in creates[4], false, '团队会议不发送 memoryBudget')
    api.agents.list = prevAgents
    await click(kindTab('任务'))
    assert.equal(details().open, false, '会议创建后切回任务已重置')

    await unmount()
    console.log('PASS WorkspaceView 普通创建: 省略/覆盖传参、非法阻拦、重置及跨模式隔离')
  }

  // =========================================================================
  // 3. QuickCreateModal：非法不关窗、覆盖传参、并行分诊关窗/取消保草稿/重开保护、Onboarding 隔离
  // =========================================================================
  {
    const autoAgent = { id: 'ag_auto_worker', name: '分诊队员', role: '队员', backend: 'zcode', thinking: 'auto' }
    const creates = []
    const assessCalls = []
    const createdTasks = []
    let closeCount = 0
    let modalOpen = true
    let firstIssueProp = undefined
    let deliverIssue = null

    api.agents.list = async () => [autoAgent]
    api.triage = {
      assess: (input) => { assessCalls.push(input); return new Promise(() => {}) },
      cancel: () => ({ ok: true })
    }
    api.issues.create = (input) => {
      creates.push(input)
      return new Promise((resolve) => { deliverIssue = resolve })
    }
    api.tasks.get = async (id) => ({ id, title: 'q', prompt: 'p', workdir: '', backend: 'zcode', status: 'running', createdAt: 1, eventCount: 0 })

    const renderQuick = () => {
      reactRoot.render(h(Fragment, null,
        modalOpen && h(QuickCreateModal, {
          open: true,
          firstIssue: firstIssueProp,
          onClose() { closeCount += 1; modalOpen = false; renderQuick() },
          onCreated(task) { createdTasks.push(task) },
          workspaceDir: '',
          recentWorkspaces: [],
          contextTick: 0,
          onPickWorkspace() {},
          onChooseWorkspace() {},
          onOpenWorkspaces() {}
        }),
        h(TriageBar),
        h(ToastHost)
      ))
    }

    await act(async () => {
      reactRoot = createRoot(host)
      renderQuick()
    })
    await settle()

    const overlay = () => host.querySelector('.qc-overlay')
    const promptBox = () => host.querySelector('.qc-dialog .workspace-prompt')
    const submitBtn = () => host.querySelector('.qc-submit-btn')
    const summary = () => host.querySelector('.qc-dialog .mb-fold-summary-row')
    const details = () => host.querySelector('.qc-dialog details.mb-fold')
    const modeSelect = () => host.querySelector('.qc-dialog select[aria-label="本次额度"]')
    const numInputs = () => [...host.querySelectorAll('.qc-dialog .mb-fold input[type="number"]')]
    const triageBar = () => host.querySelector('.triage-bar')
    const triagePill = (label) => [...host.querySelectorAll('.triage-pill')].find((b) => b.textContent.trim() === label)

    // 非法输入不得关闭快捷弹窗、不得发起分诊、不得发送 create
    await fill(promptBox(), '分诊草稿任务')
    await click(summary())
    await choose(modeSelect(), 'task')
    await fill(numInputs()[0], '30')
    await fill(numInputs()[1], '16')
    await pressKey(promptBox(), 'Enter')
    assert.ok(overlay() !== null, '非法额度 Enter 不得关闭快捷创建弹窗')
    assert.ok(triageBar() === null, '非法额度不得进入分诊')
    assert.equal(creates.length, 0, '非法额度不得发送创建请求')
    assert.equal(submitBtn().disabled, true, '非法额度禁用快捷创建按钮')

    // 修正为合法覆盖值后提交：分诊接手立即关窗，取消后重开保留提示词与覆盖值
    await fill(numInputs()[0], '8.5')
    await fill(numInputs()[1], '16')
    await click(submitBtn())
    assert.ok(overlay() === null, '分诊等待时快捷弹窗提前关闭')
    assert.equal(closeCount, 1)
    assert.ok(triageBar() !== null, '分诊条展示')
    assert.equal(creates.length, 0)

    await click(triageBar().querySelector('.triage-close'))
    assert.ok(triageBar() === null, '取消分诊收起')
    modalOpen = true
    await act(async () => { renderQuick() })
    assert.equal(promptBox().value, '分诊草稿任务', '取消后重开保留提示词草稿')
    assert.equal(details().open, true, '取消后重开保留并展开内存覆盖')
    assert.equal(modeSelect().value, 'task', '取消后重开保留仅本任务选项')
    assert.equal(numInputs()[0].value, '8.5', '取消后重开保留单进程覆盖值')
    assert.equal(numInputs()[1].value, '16', '取消后重开保留整树覆盖值')

    // 再次提交并选档，在 create 未返回前重开弹窗填新草稿（重开草稿保护）
    await click(submitBtn())
    assert.ok(overlay() === null)
    await click(triagePill('高'))
    assert.equal(creates.length, 1, '快捷创建发送一次请求')
    assert.deepEqual(creates[0].memoryBudget, { processGiB: 8.5, treeGiB: 16 }, '快捷创建真实传递 MemoryBudget')
    assert.equal(creates[0].thinking, 'high', '保留分诊选档字段')

    // Onboarding 首单隔离：不污染主草稿
    firstIssueProp = { mode: 'task', prompt: '新手首单', completion: '', workdir: '', agentId: autoAgent.id }
    modalOpen = true
    await act(async () => { renderQuick() })
    assert.equal(promptBox().value, '新手首单', 'onboarding 使用独立首单草稿')
    assert.equal(modeSelect().value, 'global', 'onboarding 首单默认跟随全局')
    firstIssueProp = undefined
    modalOpen = false
    await act(async () => { renderQuick() })

    // 模拟用户在请求在途时重开填写新草稿：旧请求返回不得误关或覆盖新草稿
    modalOpen = true
    await act(async () => { renderQuick() })
    await fill(promptBox(), '新任务草稿')
    await act(async () => {
      deliverIssue({ id: 'iss_q1', identifier: 'AD-10', title: creates[0].title, description: creates[0].description, status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 't_q1' })
    })
    assert.equal(createdTasks.length, 1)
    assert.ok(overlay() !== null, '旧创建返回不误关重开窗口')
    assert.equal(promptBox().value, '新任务草稿', '旧创建返回不覆盖重开草稿')

    // 验证新任务无需覆盖直接发送（不携带旧覆盖值）
    await click(submitBtn())
    await click(triagePill('高'))
    assert.equal(creates.length, 2)
    assert.equal('memoryBudget' in creates[1], false, '新任务不继承旧快捷覆盖')
    await act(async () => {
      deliverIssue({ id: 'iss_q2', identifier: 'AD-11', title: creates[1].title, description: creates[1].description, status: 'todo', priority: 'none', labels: [], position: 0, createdBy: 'user', createdAt: 1, updatedAt: 1, taskId: 't_q2' })
    })
    assert.equal(createdTasks.length, 2)

    // 再开窗口确认已清理重置
    modalOpen = true
    await act(async () => { renderQuick() })
    assert.equal(promptBox().value, '', '创建成功后新弹窗草稿已清空')
    assert.equal(details().open, false, '创建成功后内存额度默认收起')
    assert.equal(modeSelect().value, 'global', '创建成功后内存额度重置为跟随全局')

    await unmount()
    console.log('PASS QuickCreateModal: 非法阻拦不关窗、并行分诊草稿/覆盖保护、Onboarding 隔离与创建重置')
  }
} catch (error) {
  console.error(error)
  process.exitCode = 1
} finally {
  await unmount()
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
  if (unhandled.length) {
    console.error('Unhandled rejections:', unhandled)
    process.exitCode = 1
  }
  if (!process.exitCode) process.exit(0)
}

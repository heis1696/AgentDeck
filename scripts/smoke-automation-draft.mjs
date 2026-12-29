#!/usr/bin/env node
/**
 * scripts/smoke-automation-draft.mjs — 自动化表单「草稿预演」专项冒烟
 *
 * 只驱动真实组件（jsdom + 假桥 scripts/fixtures/ui-visual-bridge），不改写组件内部判定：
 *   预演入口    —— 表单页脚「草稿预演」进入只读面板；预演面板零 input/textarea/select（无可写通路）；
 *                 预演期间 automations.* 全部 IPC（create/update/runNow/dryRun/runPlaybook/delete）零调用。
 *   白名单派生  —— 触发方式 / 变更条件 / 执行人 / 输出 / 配额熔断（原策略只读）/ 错过窗口 /
 *                 剧本参数变量与必填缺失提示；免责声明「未运行任务，未检查实时配额或仓库变更。」原样展示。
 *   缺失校验    —— 名称 / 提示词缺失 → 缺失项 + 确认保存禁用（与原表单保存按钮同口径）；工作目录为空 → 待补齐提示。
 *   失效返回    —— 预演中工作区上下文变化（头部工作区芯片切换）→ 自动返回编辑；
 *                 草稿变化（serializeDraftSnapshot 单元级）→ 快照失配。
 *   关闭重开    —— 预演中关闭弹窗再开 → 回到表单，不残留预演（不串单）。
 *   人工保存    —— 预演「确认保存」复用原 onSubmit：payload 与原表单提交逐字段一致（无预演对象混入），
 *                 成功后弹窗关闭；失败分支自动返回编辑并保留草稿，错误就地展示后原表单可再次保存。
 *
 * 运行：node scripts/smoke-automation-draft.mjs
 * （本文件不接入 package.json：package scripts 属共享文件，由领队集成时统一登记。）
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const outfile = path.join(root, 'out/smoke-automation-draft.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { AutomationView } from './src/renderer/src/components/AutomationView'",
      "export { deriveAutomationDraftPlan, serializeDraftSnapshot, DRAFT_PREVIEW_DISCLAIMER } from './src/renderer/src/components/automation/AutomationDraftPreview'"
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

const { act, createElement, createRoot, ui, AutomationView, deriveAutomationDraftPlan, serializeDraftSnapshot, DRAFT_PREVIEW_DISCLAIMER } = await import(pathToFileURL(outfile).href)

/* ------------------------------------------------------------------ 工具 */

const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot
await act(async () => { reactRoot = createRoot(host) })

const mount = async (props = {}) => {
  await act(async () => { reactRoot.render(createElement(AutomationView, props)) })
}
const unmount = async () => {
  await act(async () => { reactRoot.render(null) })
}
const click = (node, label) => act(async () => {
  assert(node, `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
})
const fill = (node, value) => act(async () => {
  assert(node, 'fill target exists')
  const prototype = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().startsWith(text))
const field = (label, scope = host) => [...scope.querySelectorAll('label.field')].find((node) => node.querySelector('span')?.textContent.trim().startsWith(label))
const dialog = () => host.querySelector('.automation-dialog')
const preview = () => host.querySelector('[data-automation-draft-preview]')
const previewLine = (label) => host.querySelector(`[data-preview-line="${label}"] dd`)

/** 推进微任务：让异步链路（refresh / create / toast）跑完 */
const settle = async (rounds = 3) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}

// automations.* IPC 全量记账：预演期间必须零调用
const ipcCalls = []
const record = (name) => async (...args) => { ipcCalls.push({ name, args }); throw new Error(`${name} 不应在本场景被调用`) }
const ipcCount = (name) => ipcCalls.filter((call) => call.name === name).length

const toasts = []
for (const kind of ['info', 'success', 'error']) {
  const original = ui.toast[kind].bind(ui.toast)
  ui.toast[kind] = (text) => { toasts.push({ kind, text }); return original(text) }
}

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

let automationRows = []
const created = [] // 原始 create 入参（无 id/createdAt 等服务端补充字段）
let createImpl = async (input) => {
  created.push({ ...input })
  const item = { ...input, id: `auto-new-${created.length}`, createdAt: 1, updatedAt: 1 }
  automationRows = [...automationRows, item]
  return { ...item }
}

const stubAutomations = () => {
  api.automations.list = async () => automationRows.map((item) => ({ ...item }))
  api.automations.create = async (input) => { ipcCalls.push({ name: 'automations.create', args: [input] }); return createImpl(input) }
  api.automations.update = record('automations.update')
  api.automations.delete = record('automations.delete')
  api.automations.runNow = record('automations.runNow')
  api.automations.runs = async () => []
  api.automations.dryRun = record('automations.dryRun')
  api.automations.runPlaybook = record('automations.runPlaybook')
}

/** 打开新建弹窗并填一份完整可保存的巡检草稿 */
const openCreateAndFillPatrol = async (name = '发版门禁巡检') => {
  await click(button('新建自动化'), '页头新建自动化')
  assert(dialog(), '新建弹窗打开')
  await fill(field('名称', dialog()).querySelector('input'), name)
  await fill(field('提示词', dialog()).querySelector('textarea'), '请巡检主分支并汇报异常。')
  await fill(field('工作目录', dialog()).querySelector('input'), 'D:\\repo-a')
}

/* ------------------------------------------------------------------ 单元级：白名单派生与快照失效 */

console.log('[1] 派生模块：白名单计划 / 缺失项 / 快照失配')
{
  const agents = [
    { id: 'ag-claude', name: '审查工程师', backend: 'claude', color: '#000000' },
    { id: 'ag-codex', name: '实现工程师', backend: 'codex', color: '#111111' }
  ]
  const draft = {
    editingId: null, kind: 'patrol', name: '  门禁巡检  ', description: '', prompt: '巡检 {{scope}}',
    workdir: 'D:\\repo-a', agentId: 'ag-claude', thinking: '', scheduleMode: 'interval', scheduleMinutes: 60,
    scheduleHour: 9, scheduleMinute: 30, missedPolicy: 'skip', changeGate: 'git_new_commit',
    quotaGuard: 'tier3', outputSelect: 'issue_on_alert', pinned: true, variables: [], enabled: true
  }
  const plan = deriveAutomationDraftPlan(draft, agents, 'D:\\repo-a')
  assert.equal(plan.kindLabel, '智能值班 Patrol')
  const valueOf = (label) => plan.lines.find((line) => line.label === label)?.value
  assert.equal(valueOf('触发方式'), '每小时', '间隔 60 分钟派生为「每小时」')
  assert.equal(valueOf('变更条件'), 'Git 新提交')
  assert.equal(valueOf('执行人'), '审查工程师')
  assert.equal(valueOf('输出'), '仅异常建 Issue')
  assert.equal(valueOf('配额熔断（原策略）'), '≤三档告急熔断', '配额熔断只读展示原策略')
  assert.equal(plan.policyNote.includes('配额熔断按原设置执行'), true, '权限沿用执行配置说明')
  assert.deepEqual(plan.missing, [], '完整草稿无缺失项')

  const emptyPlan = deriveAutomationDraftPlan({ ...draft, name: ' ', prompt: '', workdir: '' }, agents, 'D:\\repo-a')
  assert.deepEqual(emptyPlan.missing, ['名称未填写', '提示词未填写'], '名称/提示词缺失进入缺失项')
  assert(emptyPlan.attention.some((item) => item.includes('工作目录未填写')), '空工作目录进入待补齐')

  const playbookPlan = deriveAutomationDraftPlan({
    ...draft, kind: 'playbook', outputSelect: 'run_only',
    variables: [{ key: 'branch', label: '目标分支', required: true }, { key: 'mode', label: '模式', defaultValue: '保守' }]
  }, agents, 'D:\\repo-a')
  assert.equal(playbookPlan.kindLabel, '工程剧本 Playbook')
  assert.equal(playbookPlan.lines.find((line) => line.label === '触发方式').value, '手动启动（工程剧本启动台）')
  assert.equal(playbookPlan.lines.find((line) => line.label === '变更条件').value, '无门控 · 手动触发')
  assert.equal(playbookPlan.lines.find((line) => line.label === '输出').value, '仅写入历史')
  assert(playbookPlan.lines.find((line) => line.label === '参数变量').value.includes('目标分支（必填）'), '参数变量行含必填标注')
  assert(playbookPlan.attention.some((item) => item.includes('必填参数「目标分支」')), '必填无默认值进入待补齐')

  const duplicates = deriveAutomationDraftPlan({
    ...draft, kind: 'playbook', variables: [
      { key: 'a b', label: '第一项' }, { key: 'a_b', label: '重复项', required: true }, { key: ' ', label: '' }
    ]
  }, agents, '')
  assert.equal(duplicates.lines.find(row => row.label === '参数变量').value, '第一项 共 1 个')
  assert.ok(duplicates.attention.some(message => message.includes('重复键')))
  const snapshot = serializeDraftSnapshot(draft, 'D:\\repo-a')
  assert.equal(serializeDraftSnapshot(draft, 'D:\\repo-a'), snapshot, '同草稿同工作区快照一致')
  assert.notEqual(serializeDraftSnapshot({ ...draft, scheduleMinutes: 90 }, 'D:\\repo-a'), snapshot, '草稿任一字段变化快照失配')
  assert.notEqual(serializeDraftSnapshot(draft, 'D:\\repo-b'), snapshot, '工作区变化快照失配')
  assert.equal(DRAFT_PREVIEW_DISCLAIMER.includes('未运行任务'), true, '固定免责声明导出')
}

/* ------------------------------------------------------------------ 渲染级：预演面板零 IPC、零可写控件 */

console.log('[2] 预演入口与只读面板：零 IPC、零可写控件、免责声明')
{
  stubAutomations()
  await mount({ workspaceDir: 'D:\\repo-a', recentWorkspaces: ['D:\\repo-a', 'D:\\repo-b'] })
  await settle()

  await openCreateAndFillPatrol()
  ipcCalls.length = 0

  await click(host.querySelector('[data-automation-draft-enter]'), '表单页脚草稿预演')
  const panel = preview()
  assert(panel, '预演面板出现')
  assert.equal(panel.textContent.includes('草稿预演'), true)
  assert.equal(panel.textContent.includes('仅检查配置'), true)
  assert.equal(panel.textContent.includes(DRAFT_PREVIEW_DISCLAIMER), true, '免责声明原样展示')
  assert.equal(panel.textContent.includes('权限沿用执行配置'), true, '权限沿用说明展示')

  assert.equal(previewLine('触发方式')?.textContent, '每小时', '预演触发方式 = 每小时')
  assert.equal(previewLine('变更条件')?.textContent, 'Git 新提交')
  assert.equal(previewLine('输出')?.textContent, '每次建 Issue', '默认产出派生正确')
  assert.equal(previewLine('配额熔断（原策略）')?.textContent, '≤三档告急熔断', '配额熔断按原设置只读展示')
  assert.equal(previewLine('执行人')?.textContent, '默认后端', '未指定执行人显示默认后端')

  assert.equal(panel.querySelectorAll('input, textarea, select').length, 0, '预演面板零可写控件（无任意 patch 通路）')
  assert.equal(panel.querySelectorAll('button').length, 2, '预演面板只有返回编辑与确认保存两个动作')
  assert.equal(host.querySelector('.ad-kind-switch'), null, '预演模式收起类型切换')
  assert.deepEqual(ipcCalls, [], '预演全程 automations.* 零 IPC（不触引擎 / 不 dryRun / 不读仓库账号）')

  await click(host.querySelector('[data-automation-draft-back]'), '返回编辑')
  assert.equal(preview(), null, '返回编辑后预演面板消失')
  assert(dialog(), '仍在表单弹窗中')
  assert.equal(field('名称', dialog()).querySelector('input').value, '发版门禁巡检', '返回编辑草稿原样保留')
}

/* ------------------------------------------------------------------ 渲染级：缺失校验与确认保存同口径 */

console.log('[3] 缺失校验：缺失项展示 + 确认保存禁用与原表单同口径')
{
  await click(button('取消', dialog()), '先关闭上一轮弹窗')
  await settle()
  await click(button('新建自动化'), '再次新建')
  assert(dialog(), '新建弹窗打开')
  // 名称 / 提示词全空；工作目录预填了当前工作区，先清空以便演练待补齐提示
  await fill(field('工作目录', dialog()).querySelector('input'), '')
  await click(host.querySelector('[data-automation-draft-enter]'), '空表单直接预演')
  const panel = preview()
  assert(panel, '空表单也能进入预演')
  const missingItems = [...panel.querySelectorAll('ul[aria-label="缺失项"] li')].map((li) => li.textContent)
  assert.deepEqual(missingItems, ['名称未填写', '提示词未填写'], '缺失项列出名称与提示词')
  assert(panel.textContent.includes('工作目录未填写'), '空工作目录进入待补齐提示')
  const confirmBtn = panel.querySelector('[data-automation-draft-confirm]')
  assert.equal(confirmBtn.disabled, true, '确认保存禁用（与原表单保存按钮同口径）')
  assert.equal(previewLine('名称')?.textContent, '未填写', '名称行显示未填写')
  await click(host.querySelector('[data-automation-draft-back]'), '返回编辑')
  assert.equal(preview(), null)
  assert.equal(created.length, 0, '缺失校验全程零创建')
}

/* ------------------------------------------------------------------ 渲染级：预演确认保存复用原 onSubmit，payload 无预演混入 */

console.log('[4] 人工保存：确认保存 payload 与原表单逐字段一致，成功后关闭弹窗')
{
  await openCreateAndFillPatrol()
  await click(host.querySelector('[data-automation-draft-enter]'), '进入预演')
  ipcCalls.length = 0
  await click(host.querySelector('[data-automation-draft-confirm]'), '预演中确认保存')
  await settle()
  assert.equal(created.length, 1, '创建恰好发生一次')
  assert.equal(ipcCount('automations.create'), 1, '只调用一次 automations.create')
  assert.deepEqual(
    { ...created[0] },
    {
      kind: 'patrol',
      name: '发版门禁巡检',
      prompt: '请巡检主分支并汇报异常。',
      workdir: 'D:\\repo-a',
      scheduleMinutes: 60,
      output: 'issue',
      outputMode: 'always_issue',
      enabled: true,
      schedule: { mode: 'interval', minutes: 60 },
      missedPolicy: 'skip',
      changeGate: 'git_new_commit',
      quotaGuard: 'tier3'
    },
    'payload 与原表单提交逐字段一致，绝无预演对象混入'
  )
  assert.equal(dialog(), null, '保存成功后弹窗关闭')
  assert.equal(preview(), null, '预演态随弹窗一并清场')
  assert(toasts.some((t) => t.kind === 'success' && t.text.includes('自动化已创建')), '沿用原成功提示')
}

/* ------------------------------------------------------------------ 渲染级：保存失败自动返回编辑并保留草稿 */

console.log('[5] 失败分支：确认保存失败 → 自动返回编辑、草稿保留、原表单可重试')
{
  let failOnce = true
  createImpl = async (input) => {
    if (failOnce) throw new Error('IPC 通道已关闭')
    created.push({ ...input })
    const item = { ...input, id: `auto-new-${created.length}`, createdAt: 1, updatedAt: 1 }
    automationRows = [...automationRows, item]
    return { ...item }
  }
  await openCreateAndFillPatrol('失败演练巡检')
  await click(host.querySelector('[data-automation-draft-enter]'), '进入预演')
  await click(host.querySelector('[data-automation-draft-confirm]'), '预演中确认保存')
  await settle()
  assert.equal(preview(), null, '保存失败后预演自动失效，返回编辑')
  assert(dialog(), '弹窗仍在（草稿未丢）')
  assert(host.querySelector('[data-automation-create-error]'), '错误就地展示在表单中')
  assert.equal(field('名称', dialog()).querySelector('input').value, '失败演练巡检', '失败后草稿原样保留')
  await click(host.querySelector('[data-automation-draft-enter]'), '失败后仍可重新预演')
  assert(preview(), '上次提交错误不阻挡预演')
  await click(host.querySelector('[data-automation-draft-back]'), '返回编辑')
  failOnce = false
  await click(button('创建', dialog()), '回编辑态用原创建按钮重试')
  await settle()
  assert.equal(created.length, 2, '原表单重试保存成功')
  assert.equal(dialog(), null, '重试成功后弹窗关闭')
  assert(!host.querySelector('[data-automation-create-error]'), '错误提示随成功清空')
}

/* ------------------------------------------------------------------ 渲染级：预演中工作区变化 → 失效返回编辑 */

console.log('[6] 失效路径：预演中切换工作区上下文 → 自动返回编辑')
{
  await click(button('新建自动化'), '第四次新建')
  assert(dialog(), '弹窗打开')
  await fill(field('名称', dialog()).querySelector('input'), '跨区巡检')
  await fill(field('提示词', dialog()).querySelector('textarea'), '检查工作区。')
  await fill(field('工作目录', dialog()).querySelector('input'), 'D:\\repo-a')
  await click(host.querySelector('[data-automation-draft-enter]'), '进入预演')
  assert(preview(), '预演面板出现')
  // 模态指针屏障会拦截背景点击（头部工作区芯片在弹窗打开时不可达），
  // 工作区上下文变化走父组件 props 通路：重渲染 AutomationView 换 workspaceDir
  await act(async () => {
    reactRoot.render(createElement(AutomationView, { workspaceDir: 'D:\\repo-b', recentWorkspaces: ['D:\\repo-a', 'D:\\repo-b'] }))
  })
  await settle()
  assert.equal(preview(), null, '工作区变化后预演失效，自动返回编辑')
  assert(dialog(), '弹窗仍在')
  assert.equal(field('名称', dialog()).querySelector('input').value, '跨区巡检', '返回编辑草稿保留')
  await click(button('取消', dialog()), '收尾关闭弹窗')
}

/* ------------------------------------------------------------------ 渲染级：关闭再开不串单 + 剧本必填提示 */

console.log('[7] 关闭再开不残留预演；剧本必填参数缺默认值给待补齐提示')
{
  await click(button('新建自动化'), '第五次新建')
  assert(dialog(), '弹窗打开')
  await fill(field('名称', dialog()).querySelector('input'), '串单检查')
  await fill(field('提示词', dialog()).querySelector('textarea'), '检查串单。')
  await click(host.querySelector('[data-automation-draft-enter]'), '进入预演')
  assert(preview(), '预演面板出现')
  // 预演模式没有取消按钮：走遮罩点击关闭（target === currentTarget → onClose）
  await click(dialog()?.closest('.overlay'), '预演中点遮罩关闭弹窗')
  await settle()
  assert.equal(dialog(), null, '弹窗关闭')
  await click(button('新建自动化'), '重开弹窗')
  assert(dialog(), '弹窗重新打开')
  assert.equal(preview(), null, '重开不残留上一次预演（不串单）')
  assert.equal(field('名称', dialog()).querySelector('input').value, '', '重开为全新空草稿')

  // 切到工程剧本：必填变量无默认值 → 预演待补齐提示
  await click([...dialog().querySelectorAll('.ad-kind-btn')].find((node) => node.textContent.includes('Playbook')), '切换为工程剧本')
  await fill(field('名称', dialog()).querySelector('input'), '剧本串单检查')
  await fill(field('提示词', dialog()).querySelector('textarea'), '请核验 {{branch}} 分支。')
  await click(button('添加变量', dialog()), '添加一个变量')
  // 行 key 含变量 key：每改一次 key 该行重挂载，必须逐步重查节点
  await fill(dialog().querySelector('.ad-var-row').querySelectorAll('input')[0], 'branch')
  await fill(dialog().querySelector('.ad-var-row').querySelectorAll('input')[1], 'branch')
  await click(dialog().querySelector('.ad-var-req input[type="checkbox"]'), '标记为必填')
  await click(host.querySelector('[data-automation-draft-enter]'), '剧本预演')
  const pbPanel = preview()
  assert(pbPanel, '剧本预演面板出现')
  assert.equal(previewLine('触发方式')?.textContent, '手动启动（工程剧本启动台）', '剧本触发方式为手动启动')
  assert.equal(previewLine('变更条件')?.textContent, '无门控 · 手动触发', '剧本无门控')
  assert(pbPanel.textContent.includes('必填参数「branch」'), '必填无默认值给待补齐提示')
  assert.equal(pbPanel.querySelector('[data-automation-draft-confirm]').disabled, false, '必填参数缺失不阻断保存（与原表单口径一致）')
  await click(host.querySelector('[data-automation-draft-back]'), '返回编辑')
  assert.equal(preview(), null, '返回编辑')
}

/* ------------------------------------------------------------------ 全程副作用审计与收尾 */

console.log('[8] 全程副作用审计')
{
  assert.equal(ipcCount('automations.runNow'), 0, 'runNow 全程零调用')
  assert.equal(ipcCount('automations.dryRun'), 0, 'dryRun 全程零调用（预演 ≠ 引擎 dryRun）')
  assert.equal(ipcCount('automations.runPlaybook'), 0, 'runPlaybook 全程零调用')
  assert.equal(ipcCount('automations.delete'), 0, 'delete 全程零调用')
  assert.equal(ipcCount('automations.update'), 0, 'update 全程零调用')
}

await unmount()
console.log('PASS smoke-automation-draft：草稿预演只读契约（零 IPC / 同口径保存 / 失效返回 / 不串单）')
assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
process.exit(process.exitCode || 0)

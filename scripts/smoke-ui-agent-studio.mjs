// Agent 管理主页与全页 AgentStudio 设计工作台专项 UI 冒烟：
// 覆盖：分段 Tab / KPI / 角色筛选、全页工作台 4 卡、sharedWorkspace 显式开关、
//       subordinates & consultants 双栏并行配置与重叠提示、右侧实时名片/双向拓扑、
//       内嵌锻造师打磨回填与修订历史回滚、系统内置角色视图裁剪、删除级联清理引用、
//       预置队员页签（角标 / 添加 / 整队重置 / 旧 preload 兼容）、
//       公共队员 isPublic（开关 / 公共·自动芯片 / 名片与拓扑标签 / 副本不继承）、
//       仅头衔队长的领队口径一致（徽标 / KPI / 筛选按有效名单；右栏「同为队员」含公共·自动）、
//       显式标记队长 isLeader（04 卡开关实时联动 / 名片与 KPI·筛选同口径 / 左栏空态 / 副本不继承 / 系统引擎不渲染）。
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of [
  'document',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLButtonElement',
  'Node',
  'Element',
  'Event',
  'MouseEvent',
  'KeyboardEvent',
  'FocusEvent',
  'localStorage'
]) {
  globalThis[key] = window[key]
}
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const outfile = path.join(root, 'out/smoke-ui-agent-studio.cjs')
await build({
  stdin: {
    contents: "import './scripts/fixtures/ui-visual-bridge'; export { act, createElement, Fragment } from 'react'; export { createRoot } from 'react-dom/client'; export { AgentsView, containsCopyCredential } from './src/renderer/src/components/AgentsView'; export { ui } from './src/renderer/src/ui/interaction-center'; export { ConfirmHost } from './src/renderer/src/ui/Confirm';",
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

const { act, createElement, Fragment, createRoot, AgentsView, containsCopyCredential, ui, ConfirmHost } = await import(pathToFileURL(outfile).href)
const api = window.agentdeck
const host = document.getElementById('app')
let reactRoot = null

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const click = (node) => act(async () => {
  assert(node, 'click target exists')
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
  await sleep(10)
})
const fill = (node, value) => act(async () => {
  assert(node, 'fill target exists')
  const proto = node.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value)
  node.dispatchEvent(new window.Event('input', { bubbles: true }))
  await sleep(10)
})
const select = (node, value) => act(async () => {
  assert(node, 'select target exists')
  node.value = value
  node.dispatchEvent(new window.Event('change', { bubbles: true }))
  await sleep(10)
})

const seedAgents = () => [
  {
    id: 'ag_lead',
    name: 'Antigravity',
    role: '开发领队',
    backend: 'agy',
    model: 'gemini-2.5-pro',
    thinking: 'xhigh',
    color: '#5c72f5',
    subordinates: ['ag_worker'],
    consultants: ['ag_advisor'],
    sharedWorkspace: false,
    systemPrompt: '你是开发领队。\n把控整体交付质量。',
    note: '统筹与拆解'
  },
  {
    id: 'ag_worker',
    name: 'Codex',
    role: '全栈开发',
    backend: 'codex',
    model: 'gpt-5.4',
    maxConcurrentTasks: 2,
    thinking: 'high',
    color: '#0ea5e9',
    subordinates: [],
    consultants: ['ag_lead'],
    sharedWorkspace: false,
    systemPrompt: '系统实现专家',
    note: '复杂后端实现'
  },
  {
    id: 'ag_advisor',
    name: '审码判官',
    role: '代码审查专员',
    backend: 'claude',
    model: 'sonnet-4.6',
    thinking: 'high',
    color: '#f59e0b',
    subordinates: [],
    consultants: [],
    sharedWorkspace: true,
    maxConcurrentTasks: 1,
    derivedFrom: 'ag_worker',
    locked: true,
    systemPrompt: 'api_key=exampleCredential123',
    note: '使用 token 统计、设计 tokens、password 输入框'
  },
  {
    id: 'ag_forge',
    name: '锻造师',
    role: '锻造师',
    backend: 'claude',
    model: 'sonnet-4.6',
    thinking: 'medium',
    color: '#8b5cf6'
  },
  { id: 'ag_prediction', name: '预测师', role: '对话预测', backend: 'zcode', thinking: 'off', color: '#8b5cf6' }
]

let currentAgents = seedAgents()
let currentGroups = []
let groupSeq = 0
const savedSnapshots = []
let revisionCalls = 0
let rollbackCalled = false

api.agents.list = async () => currentAgents.map((a) => ({ ...a }))
api.agents.save = async (list) => {
  savedSnapshots.push(list)
  currentAgents = list.map((a) => ({ ...a }))
  return currentAgents
}
api.agents.groupsList = async () => currentGroups.map((g) => ({ ...g }))
api.agents.groupsNewId = async () => `grp_smoke_${++groupSeq}`
api.agents.groupsSave = async (list) => {
  currentGroups = list.map((g, idx) => ({ ...g, order: idx }))
  const validIds = new Set(currentGroups.map((g) => g.id))
  currentAgents = currentAgents.map((a) => {
    if (!a.groupId || validIds.has(a.groupId)) return { ...a }
    const next = { ...a }
    delete next.groupId
    return next
  })
  return currentGroups.map((g) => ({ ...g }))
}
let modelCatalogCalls = 0
api.agents.models = async () => {
  modelCatalogCalls++
  return { source: 'catalog', default: 'gemini-2.5-pro', models: ['gemini-2.5-pro', 'gemini-2.5-flash'] }
}
api.agents.reviews = async () => ({
  ok: true,
  summaries: {
    ag_lead: {
      total: 10,
      passed: 9,
      failed: 1,
      passRate: 0.9,
      highFailureAlert: false,
      recentFailures: [{ ts: Date.now(), childTitle: '子单 #12', note: '提交前请跑设计令牌检查' }]
    }
  }
})
api.agents.improve = async (_id, _feedback) => ({
  ok: true,
  outcome: {
    changes: ['强调了设计令牌检查纪律'],
    draft: {
      name: 'Antigravity',
      role: '开发领队 · 架构统筹',
      systemPrompt: '你是开发领队。\n把控整体交付质量与设计令牌检查。',
      note: '统筹与拆解',
      color: '#5c72f5',
      model: 'gemini-2.5-pro'
    }
  }
})
api.agents.revisions = async () => {
  revisionCalls++
  return {
    ok: true,
    revisions: [
      {
        id: 'rev_1',
        ts: Date.now() - 60_000,
        actor: { kind: 'user', label: '用户' },
        reason: '新增审码专员',
        before: { name: 'Antigravity', role: '旧领队定位', systemPrompt: '旧提示词' }
      }
    ]
  }
}
api.agents.rollback = async (agentId, revId) => {
  rollbackCalled = revId === 'rev_1'
  currentAgents = currentAgents.map((a) => (a.id === agentId ? { ...a, role: '旧领队定位' } : a))
  return { ok: true, agents: currentAgents }
}
api.presets.list = async () => [{ id: 'p1', name: '智谱官方', baseURL: 'https://api.z.ai', apiKey: 'sk-test-9999', protocol: 'anthropic', createdAt: 1 }]
api.presets.models = async () => {
  modelCatalogCalls++
  return { source: 'catalog', models: ['glm-5', 'glm-4.5-air'] }
}
// —— 预置队员影子存档 mock：内置默认队伍只读，每次调用返回新对象（4 平台预置 + 4 系统引擎）——
const defaultTeam = () => [
  { id: 'ag_zcode', name: 'ZetCode', backend: 'zcode', color: '#4f8cff', role: '领队', subordinates: ['ag_worker'] },
  { id: 'ag_claude', name: 'Claude', backend: 'claude', color: '#d97757', role: '工程师' },
  { id: 'ag_lead', name: 'Antigravity', backend: 'agy', color: '#5c72f5', role: '开发领队' },
  { id: 'ag_worker', name: 'Codex 预置', backend: 'dsh', color: '#0ea5e9', role: '全栈开发' },
  { id: 'ag_forge', name: '锻造师', backend: 'zcode', color: '#f59e0b', role: '锻造' },
  { id: 'ag_triage', name: '分诊师', backend: 'zcode', color: '#06b6d4', role: '分诊' },
  { id: 'ag_git', name: 'Git 助手', backend: 'zcode', color: '#10b981', role: 'Git 助手' },
  { id: 'ag_prediction', name: '预测师', backend: 'zcode', color: '#8b5cf6', role: '对话预测', thinking: 'off' }
]
let defaultsCalls = 0
let resetDefaultsCalls = 0
let resetDefaultsResult = null
const resetDefaultsArgs = []
let resetDefaultsThrow = null
api.agents.defaults = async () => {
  defaultsCalls++
  return defaultTeam().map((a) => ({ ...a }))
}
api.agents.resetDefaults = async (expectedIds) => {
  resetDefaultsCalls++
  resetDefaultsArgs.push(expectedIds)
  if (resetDefaultsThrow) throw resetDefaultsThrow
  if (resetDefaultsResult) return resetDefaultsResult
  currentAgents = defaultTeam().map((a) => ({ ...a }))
  return {
    ok: true,
    agents: currentAgents.map((a) => ({ ...a })),
    backupPath: 'C:\\Users\\demo\\agentdeck\\agent-backups\\before-reset-20261225-010733.json'
  }
}
api.mcp = {
  ...(api.mcp ?? {}),
  list: async () => [
    { name: 'chrome-devtools', description: '浏览器调试', transport: { type: 'stdio', command: 'npx', args: ['-y', 'chrome-devtools-mcp'] }, file: '/tmp/chrome-devtools.mcp.json', updatedAt: 1 },
    { name: 'linear-bridge', description: 'Linear 同步', transport: { type: 'http', url: 'https://linear.example.com/mcp' }, file: '/tmp/linear-bridge.mcp.json', updatedAt: 2 }
  ]
}

try {
  for (const text of ['使用 token 统计', '设计 tokens', 'password 输入框', 'token = count']) {
    assert.equal(containsCopyCredential(text), false, `普通说明不应被丢弃: ${text}`)
  }
  for (const text of ['api_key=exampleCredential123', 'password: exampleSecret123', 'Bearer exampleBearer123', 'sk-exampleCredential123']) {
    assert.equal(containsCopyCredential(text), true, '疑似凭据应被拦截')
  }
  await act(async () => {
    reactRoot = createRoot(host)
    reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost)))
    await sleep(30)
  })

  // 本机爱用与无拖拽排序。
  const cardIds = () => [...host.querySelectorAll('[data-agent-sort-id]')].map(c => c.dataset.agentSortId)
  await click(host.querySelector('[data-agent-sort-id="ag_lead"] [aria-label="设为爱用"]'))
  const favoriteFilter = [...host.querySelectorAll('.tm-group-chip')].find(b => b.textContent.includes('爱用'))
  await click(favoriteFilter)
  assert.deepEqual(cardIds(), ['ag_lead'], '爱用筛选')
  await click(favoriteFilter)
  await click(host.querySelector('[data-agent-sort-id="ag_worker"] [aria-label="上移"]'))
  assert.deepEqual(cardIds().slice(0, 2), ['ag_worker', 'ag_lead'], '无拖拽排序')
  const pref = JSON.parse(localStorage.getItem('agentdeck:agent-list-preferences:v1'))
  assert.deepEqual(pref.favorites, ['ag_lead'], '爱用持久化')
  assert.deepEqual(pref.order.slice(0, 2), ['ag_worker', 'ag_lead'], '顺序持久化')
  await click(host.querySelector('[data-agent-sort-id="ag_worker"] [aria-label="下移"]'))

  await click(host.querySelector('[data-agent-sort-id="ag_advisor"] [aria-label="创建副本"]'))
  assert.equal(host.querySelector('.as-prompt-editor').value, '', '副本不预填疑似凭据')
  assert.equal(host.querySelector('input[placeholder^="如：擅长需求拆解"]').value, '使用 token 统计、设计 tokens、password 输入框', '副本保留普通备注')
  assert.equal(host.querySelector('button[aria-label="切换只读共享工作区"]').getAttribute('aria-checked'), 'true', '只读源的副本预填只读')
  assert.equal(host.querySelector('#agent-concurrency-limit').value, '1', '副本预填并发上限')
  assert(ui.getState().toasts.some(t => t.text.includes('检测到可能的凭据')), '略去疑似凭据时提示用户')
  await click(host.querySelector('.as-topbar-actions .primary'))
  const advisorCopy = currentAgents.find(a => a.name === '审码判官 副本')
  assert(advisorCopy && advisorCopy.sharedWorkspace === true, '保存的副本保留只读共享限制')
  assert.equal(advisorCopy.maxConcurrentTasks, 1, '副本保存并发上限')
  assert(!advisorCopy.derivedFrom && !advisorCopy.ownerLeaderId && !advisorCopy.locked, '只读副本不继承派生关系或锁')
  // 移除测试副本并刷新，保持后续原有场景的初始数据。
  currentAgents = currentAgents.filter(a => a.id !== advisorCopy.id)
  await act(async () => { reactRoot.unmount(); reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })

  const originalCount = currentAgents.length
  await click(host.querySelector('[data-agent-sort-id="ag_lead"] [aria-label="创建副本"]'))
  assert.equal(host.querySelector('input[placeholder^="如：Antigravity"]').value, 'Antigravity 副本', '副本名称预填')
  await click(host.querySelector('.as-crumb button'))
  assert.equal(currentAgents.length, originalCount, '取消副本不创建 Agent')

  // 1. 主页 KPI、分段 Tab、双行关系卡与角色筛选
  const kpiVals = [...host.querySelectorAll('.tm-kpi-val')].map((n) => n.textContent)
  assert.deepEqual(kpiVals, ['1', '2', '2', '1'], 'KPI 统计：1 领队 / 2 已配咨询 / 2 底座 / 1 派生分身')
  assert.equal(host.querySelectorAll('.tm-section:first-of-type .tm-card').length, 3, '团队编制展示 3 名执行 Agent')

  const consultPill = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('已配咨询'))
  await click(consultPill)
  assert.equal(host.querySelectorAll('.tm-section:first-of-type .tm-card').length, 2, '按已配咨询筛选出 2 名 Agent')

  const readonlyPill = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('只读专员'))
  await click(readonlyPill)
  assert.equal(host.querySelectorAll('.tm-section:first-of-type .tm-card').length, 1, '按只读专员筛选出审码判官')
  assert(host.querySelector('.tm-section:first-of-type .tm-card').textContent.includes('审码判官'))

  const allPill = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.startsWith('全部'))
  await click(allPill)

  // 2. 点击 Antigravity 卡片切入全页 AgentStudio
  const leadCard = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  await click(leadCard)
  assert(host.querySelector('.as-studio.dialog'), '切入全页 AgentStudio 工作台')
  assert.equal(host.querySelectorAll('.as-card').length, 4, '左侧渲染 4 张结构化设计卡')
  const concurrencySelect = host.querySelector('#agent-concurrency-limit')
  assert.equal(concurrencySelect.value, '', '旧配置缺省跟随全局')
  await select(concurrencySelect, '1')
  assert(host.querySelector('.as-dirty-dot'), '仅修改并发上限也显示未保存')
  await select(concurrencySelect, '')
  assert.ok(host.querySelector('.as-dirty-dot') === null, '恢复缺省可清除修改状态')
  await select(concurrencySelect, '1')

  // 显式只读共享工作区开关必须直显并可切换
  const sharedSwitch = host.querySelector('button[aria-label="切换只读共享工作区"]')
  assert(sharedSwitch, '工作台显式渲染 sharedWorkspace 开关')
  assert.equal(sharedSwitch.getAttribute('aria-checked'), 'false')
  await click(sharedSwitch)
  assert.equal(sharedSwitch.getAttribute('aria-checked'), 'true', 'sharedWorkspace 开关成功切为开启')
  assert(host.querySelector('.as-dirty-dot'), '修改后顶部亮出未保存状态提示')

  // 会话级 MCP 装配：勾选 chrome-devtools，右侧实时预览同步显示 MCP 1 并随保存落盘
  const mcpChips = [...host.querySelectorAll('.as-mcp-chip')]
  assert.equal(mcpChips.length, 2, '工作台展示共享库中的 2 个可挂载 MCP')
  const chromeMcpBtn = mcpChips.find((b) => b.textContent.includes('chrome-devtools'))
  await click(chromeMcpBtn)
  assert.equal(chromeMcpBtn.getAttribute('aria-pressed'), 'true', 'chrome-devtools 成功勾选为已挂载')
  assert(host.querySelector('.as-preview-strip').textContent.includes('MCP 1'), '右侧名片实时预览同步展示 MCP 1')
  assert(host.querySelector('.as-topo-box').textContent.includes('chrome-devtools'), '右侧拓扑同步列出已挂载 MCP')

  // 双栏协作关系：在可咨询专员栏勾选 Codex（同时也是队员）→ 出现「同为队员 / 同为专员」重叠标注
  const consultPanel = host.querySelector('.as-rel-panel.is-consult')
  const codexConsultBtn = [...consultPanel.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('Codex'))
  await click(codexConsultBtn)
  assert(codexConsultBtn.classList.contains('is-picked-con'), 'Codex 加入可咨询专员列表')
  assert(codexConsultBtn.textContent.includes('同为队员'), '重叠成员标注「同为队员」')
  const subPanel = host.querySelector('.as-rel-panel:not(.is-consult)')
  const codexSubBtn = [...subPanel.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('Codex'))
  assert(codexSubBtn.textContent.includes('同为专员'), '左侧同步标注「同为专员」')

  // 右侧双向拓扑实时同步：我可咨询包含 Codex + 审码判官，谁咨询我包含 Codex
  const topoText = host.querySelector('.as-topo-box').textContent
  assert(topoText.includes('Codex') && topoText.includes('审码判官'), '双向拓扑实时同步出站与入站关系')

  // 3. 右侧内嵌辅助三合一 Tabs：审核战绩 -> 一键填入打磨 -> 生成 Diff -> 回填表单
  const reviewsTab = [...host.querySelectorAll('.as-rail-tab')].find((b) => b.textContent.includes('审核战绩'))
  await click(reviewsTab)
  assert(host.textContent.includes('90% (9/10)'), '审核战绩页显示通过率')
  const fillFailureBtn = [...host.querySelectorAll('.as-link-btn')].find((b) => b.textContent.includes('一键填入打磨'))
  await click(fillFailureBtn)
  const diffBtn = [...host.querySelectorAll('.as-rail-pane button')].find((b) => b.textContent.includes('生成字段 Diff'))
  await click(diffBtn)
  assert(host.querySelector('.as-diff-preview'), '锻造师返回字段级 Diff 预览')
  const applyDraftBtn = [...host.querySelectorAll('.as-diff-foot button')].find((b) => b.textContent.includes('回填表单'))
  await click(applyDraftBtn)
  assert(host.querySelector('.as-prompt-editor').value.includes('设计令牌检查'), '勾选改动回填进提示词编辑器')

  // 保存配置并验证落盘数据包含 sharedWorkspace: true 与 consultants: ['ag_advisor', 'ag_worker']
  const saveBtn = host.querySelector('.as-topbar-actions .primary')
  await click(saveBtn)
  assert.ok(host.querySelector('.as-studio') === null, '保存后返回列表主页')
  const savedLead = savedSnapshots.at(-1).find((a) => a.id === 'ag_lead')
  assert.equal(savedLead.maxConcurrentTasks, 1, '保存并发上限')
  assert.equal(savedLead.sharedWorkspace, true, '保存透传 sharedWorkspace=true')
  assert.deepEqual(savedLead.attachedMcpServers, ['chrome-devtools'], '保存透传 attachedMcpServers 列表')
  assert.deepEqual(savedLead.consultants, ['ag_advisor', 'ag_worker'], '保存透传完整 consultants 列表')
  assert.equal(savedLead.role, '开发领队 · 架构统筹', '保存包含锻造师回填的角色字段')

  const savedLeadCard = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  await click(savedLeadCard)
  assert.equal(host.querySelector('#agent-concurrency-limit').value, '1', '重新编辑读取已保存的上限')
  await select(host.querySelector('#agent-concurrency-limit'), '')
  await click(host.querySelector('.as-topbar-actions .primary'))
  assert.equal(currentAgents.find((a) => a.id === 'ag_lead').maxConcurrentTasks, undefined, '清除上限后跟随全局')

  // 4. 修订历史回滚联调
  const leadCardAfter = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  const historyBtn = leadCardAfter.querySelector('button[title="修订历史与回滚"]')
  await click(historyBtn)
  assert(revisionCalls >= 1, '从卡片直达工作台修订历史 Tab 并加载快照')
  const rollbackBtn = [...host.querySelectorAll('.as-rev-actions button')].find((b) => b.textContent.includes('回滚至此版'))
  await click(rollbackBtn)
  assert.equal(rollbackCalled, true, '触发修订历史回滚')
  assert.equal(host.querySelector('.as-preview-role').textContent, '旧领队定位', '回滚后工作台实时刷新为历史快照')
  await click(host.querySelector('.as-crumb button'))

  // 5. 系统内置引擎编辑视图裁剪（隐藏关系配置、sharedWorkspace 与辅助 Rail）
  const sysTab = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('系统引擎'))
  await click(sysTab)
  const forgeCard = host.querySelector('.tm-system-section .tm-card')
  await click(forgeCard)
  assert.ok(host.querySelector('button[aria-label="切换只读共享工作区"]') === null, '系统引擎隐藏 sharedWorkspace 开关')
  assert.ok(host.querySelector('.as-mcp-section') === null, '系统引擎隐藏会话级 MCP 装配区')
  assert.ok(host.querySelector('.as-rel-columns') === null, '系统引擎隐藏协作关系配置')
  assert(host.querySelector('.as-system-callout'), '系统引擎展示专属技能说明卡')
  await click(host.querySelector('.as-crumb button'))

  const predictionCard = () => [...host.querySelectorAll('.tm-system-section .tm-card')]
    .find((card) => card.querySelector('.tm-name').textContent === '预测师')
  const getField = (name) => [...host.querySelectorAll('.as-main .as-field')]
    .find((field) => field.querySelector('.as-field-label').textContent === name)?.querySelector('select, input, textarea')
  const beforePrediction = modelCatalogCalls
  await click(predictionCard().querySelector('.tm-acts button'))
  assert.equal(host.querySelectorAll('.as-main .as-card').length, 1, '预测师使用专用设置卡')
  assert.match(host.querySelector('#prediction-style-hint').textContent, /随预测请求发送。请勿填写敏感信息/)
  assert.ok(host.querySelector('.as-mcp-section, .as-rel-columns, .as-card-tools') === null, "host.querySelector('.as-mcp-section, .as-rel-columns, .as-card-tools') 应为 null")
  assert.ok(getField('思考强度').querySelector('option[value="auto"]') === null, `getField('思考强度').querySelector('option[value="auto"]') 应为 null`)
  assert(!host.querySelector('.as-topbar-actions').textContent.includes('导出'))
  await select(getField('后端'), 'opencode')
  await select(getField('API 预设'), 'p1')
  await fill(getField('模型'), 'example-fast')
  await select(getField('思考强度'), 'low')
  await fill(getField('预测提示词补充'), '保留中英文混排')
  await click(host.querySelector('.as-topbar-actions .primary'))
  await click(predictionCard().querySelector('.tm-acts button'))
  assert.deepEqual(['后端', 'API 预设', '模型', '思考强度', '预测提示词补充'].map((name) => getField(name).value),
    ['opencode', 'p1', 'example-fast', 'low', '保留中英文混排'], '预测师配置保存后可重新打开')
  assert.equal(modelCatalogCalls, beforePrediction, '预测师配置不主动请求模型目录')
  await click(host.querySelector('.as-crumb button'))

  // 6. 删除 Agent 级联清理其他 Agent 的 subordinates 与 consultants 引用
  const teamTab = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('团队编制'))
  await click(teamTab)
  const advisorCard = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === '审码判官')
  await click(advisorCard.querySelector('.tm-act-danger'))
  assert(host.querySelector('.confirm-dialog').textContent.includes('1 个 Agent'), '删除确认明确告知将被清理的引用数')
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  const leadAfterDelete = savedSnapshots.at(-1).find((a) => a.id === 'ag_lead')
  assert.deepEqual(leadAfterDelete.consultants, ['ag_worker'], '删除审码判官后级联清理了领队的 consultants 引用')

  // 7. 自定义分组完整 UI 联调：创建/防重名/分组视图/快捷移组/平铺徽标/工作台切组/删组级联归入未分组
  assert(host.querySelector('.tm-group-bar'), '无分组时仍显示分组工具栏')
  const openGroupBtn = [...host.querySelectorAll('button')].find((b) => b.textContent.includes('创建分组'))
  assert(openGroupBtn, '无分组时在筛选条提供「自定义分组」入口')
  await click(openGroupBtn)
  assert(host.querySelector('.agm-dialog'), '打开自定义分组管理弹窗')

  const groupNameInput = host.querySelector('.agm-dialog input[aria-label="新分组名称"]')
  const createGroupBtn = [...host.querySelectorAll('.agm-dialog button')].find((b) => b.textContent.includes('创建分组'))
  await fill(groupNameInput, '核心研发')
  await click(createGroupBtn)
  assert.equal(currentGroups.length, 1, '成功创建第 1 个自定义分组')

  // 防重名校验（不区分大小写）
  await fill(groupNameInput, '核心研发')
  await click(createGroupBtn)
  assert(host.querySelector('.agm-error')?.textContent.includes('同名分组'), '重名分组给出内联错误提示并拦截保存')
  assert.equal(currentGroups.length, 1, '重名拦截不落盘')

  await fill(groupNameInput, '质量保障')
  await click(createGroupBtn)
  assert.equal(currentGroups.length, 2, '成功创建第 2 个自定义分组')

  const doneGroupBtn = [...host.querySelectorAll('.agm-dialog .dialog-footer button')].find((b) => b.textContent.trim() === '完成')
  await click(doneGroupBtn)
  assert.ok(host.querySelector('.agm-dialog') === null, '关闭分组管理弹窗')

  // 有分组后自动展示分组快捷栏与折叠分组区块
  assert(host.querySelector('.tm-group-bar'), '有分组后显示自定义分组快捷栏')
  assert(host.querySelector('.tm-group-stack'), '默认进入分组折叠视图')
  assert.equal(host.querySelectorAll('.tm-group-section').length, 3, '展示 2 个自定义分组（空组保留拖放槽）+ 1 个未分组区块')

  // 通过卡片快捷移组菜单把 Antigravity 移入「核心研发」
  const leadCardForMove = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  const moveTrigger = leadCardForMove.querySelector('button[aria-label*="移动到分组"], button[title="移动到分组"]')
  assert(moveTrigger, '执行 Agent 卡片显示快捷移组按钮')
  await click(moveTrigger)
  const moveToCore = [...host.querySelectorAll('.tm-move-item')].find((b) => b.textContent.includes('核心研发'))
  assert(moveToCore, '快捷移组菜单列出目标分组')
  await click(moveToCore)
  const coreGroupId = currentGroups.find((g) => g.name === '核心研发').id
  const qaGroupId = currentGroups.find((g) => g.name === '质量保障').id
  assert.equal(currentAgents.find((a) => a.id === 'ag_lead')?.groupId, coreGroupId, '快捷移组正确落盘 groupId')

  // 切换到平铺视图：验证展示分组归属徽标
  const flatBtn = [...host.querySelectorAll('.tm-view-btn')].find((b) => b.textContent.includes('平铺'))
  await click(flatBtn)
  assert.ok(host.querySelector('.tm-group-stack') === null, '切到平铺视图后隐藏分组折叠区块')
  const leadCardFlat = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  assert(leadCardFlat.querySelector('.tm-group-badge')?.textContent.includes('核心研发'), '平铺视图卡片展示所属分组徽标')

  // 进入 AgentStudio 修改分组到「质量保障」并验证右侧名片实时预览同步更新
  await click(leadCardFlat)
  const groupSelect = host.querySelector('select[aria-label="自定义分组"]')
  assert(groupSelect, 'AgentStudio 01 卡中展示自定义分组下拉框')
  assert.equal(host.querySelectorAll('.as-card').length, 4, '保持 4 张结构化设计卡不增卡')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set.call(groupSelect, qaGroupId)
    groupSelect.dispatchEvent(new window.Event('change', { bubbles: true }))
    await sleep(10)
  })
  assert(host.querySelector('.as-preview-id .tm-group-badge')?.textContent.includes('质量保障'), '右侧名片实时预览同步显示新分组徽标')
  await click(host.querySelector('.as-topbar-actions .primary'))
  assert.equal(currentAgents.find((a) => a.id === 'ag_lead')?.groupId, qaGroupId, 'AgentStudio 保存后透传新 groupId')

  // 切回分组视图并删除「质量保障」分组：二次确认提示成员数，删除后成员保留且归入未分组
  const groupedBtn = [...host.querySelectorAll('.tm-view-btn')].find((b) => b.textContent.includes('分组'))
  await click(groupedBtn)
  const manageBtn = [...host.querySelectorAll('.tm-group-bar button')].find((b) => b.textContent.includes('管理分组'))
  await click(manageBtn)
  const deleteQaBtn = host.querySelector('button[aria-label="删除分组 质量保障"]')
  assert(deleteQaBtn, '分组管理器展示删除分组按钮')
  await click(deleteQaBtn)
  assert(host.querySelector('.confirm-dialog')?.textContent.includes('1 个 Agent'), '删组确认弹窗明确提示受影响成员数并告知不删成员')
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  assert.equal(currentGroups.length, 1, '已删除目标分组')
  assert.equal(currentAgents.find((a) => a.id === 'ag_lead')?.groupId, undefined, '删组后原成员保留且自动清空 groupId 归入未分组')

  // 关闭分组管理弹窗，进入场景 8
  const closeAfterDelBtn = [...host.querySelectorAll('.agm-dialog .dialog-footer button')].find((b) => b.textContent.trim() === '完成')
  await click(closeAfterDelBtn)

  // 8. 批量「添加成员」弹窗 + Pointer 拖拽改组（拖拽期间滚轮可滚、松手不误开工作台）
  const coreSection = host.querySelector(`.tm-group-section[data-drop-group-id="${coreGroupId}"]`)
  assert(coreSection, '空分组「核心研发」存在且带 data-drop-group-id')
  const addMembersBtn = [...coreSection.querySelectorAll('button')].find((b) => b.textContent.includes('添加成员'))
  assert(addMembersBtn, '分组提供明确的「添加成员」按钮')
  await click(addMembersBtn)
  assert(host.querySelector('.agm-members-dialog'), '点击「添加成员」打开批量成员管理弹窗')

  // 点击「全选未分组」一键勾选所有未分组执行 Agent 并保存
  const selectAllUngroupedBtn = [...host.querySelectorAll('.agm-members-dialog button')].find((b) => b.textContent.includes('全选未分组'))
  assert(selectAllUngroupedBtn, '成员弹窗提供「全选未分组」快捷按钮')
  await click(selectAllUngroupedBtn)
  const saveMembersBtn = host.querySelector('.agm-members-dialog .dialog-footer .primary')
  await click(saveMembersBtn)
  assert.ok(host.querySelector('.agm-members-dialog') === null, '保存后自动关闭成员弹窗')
  assert.equal(currentAgents.find((a) => a.id === 'ag_lead')?.groupId, coreGroupId, 'Antigravity 已批量加入「核心研发」')
  assert.equal(currentAgents.find((a) => a.id === 'ag_worker')?.groupId, coreGroupId, 'Codex 已批量加入「核心研发」')

  // 取消勾选 Codex 将其移出至未分组
  const coreHeadAddBtn = [...host.querySelector(`.tm-group-section[data-drop-group-id="${coreGroupId}"] .tm-group-head-acts`).querySelectorAll('button')].find((b) => b.textContent.includes('添加成员'))
  await click(coreHeadAddBtn)
  const codexMemberItem = [...host.querySelectorAll('.agm-member-item')].find((b) => b.textContent.includes('Codex'))
  assert(codexMemberItem, '成员弹窗列出已有成员 Codex')
  await click(codexMemberItem)
  await click(host.querySelector('.agm-members-dialog .dialog-footer .primary'))
  assert.equal(currentAgents.find((a) => a.id === 'ag_worker')?.groupId, undefined, '取消勾选 Codex 后已移出至未分组')

  // Pointer 拖拽改组 + 拖拽期间滚轮滚动验证
  const codexCard = [...host.querySelectorAll('.tm-section:first-of-type .tm-card')].find((c) => c.querySelector('.tm-name')?.textContent === 'Codex')
  assert(codexCard, '找到待拖拽的 Codex 卡片')
  assert.notEqual(codexCard.getAttribute('draggable'), 'true', '卡片不再使用原生 HTML5 draggable（避免 Windows 拖拽锁死滚轮）')

  const PtrEvent = window.PointerEvent ?? window.MouseEvent
  const scrollBody = host.querySelector('.psh-body')
  const coreDropEl = host.querySelector(`.tm-group-section[data-drop-group-id="${coreGroupId}"]`)
  const origElementsFromPoint = document.elementsFromPoint
  document.elementsFromPoint = () => (coreDropEl ? [coreDropEl] : [])
  try {
    await act(async () => {
      codexCard.dispatchEvent(new PtrEvent('pointerdown', { bubbles: true, button: 0, clientX: 100, clientY: 100 }))
      window.dispatchEvent(new PtrEvent('pointermove', { bubbles: true, button: 0, clientX: 120, clientY: 140 }))
      await sleep(10)
    })
    assert(host.querySelector('.tm-drag-ghost'), '移动超阈值后展示跟随指针的拖拽预览卡')
    assert(host.querySelector('.tm-group-bar.is-drag-active'), '拖拽期间分组筛选条吸顶高亮')
    assert(coreDropEl.classList.contains('is-drop-target'), '悬停目标分组区块高亮 .is-drop-target')

    // 拖拽期间触发滚轮事件（模拟鼠标移出滚动区或在页头滚轮）：.psh-body.scrollTop 真实增加
    scrollBody.scrollTop = 0
    await act(async () => {
      window.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 180 }))
      await sleep(10)
    })
    assert(scrollBody.scrollTop >= 180, '拖拽期间滚轮事件真实滚动 .psh-body 容器')

    // 松手完成改组，且紧随的合成 click 不误打开 AgentStudio
    await act(async () => {
      window.dispatchEvent(new PtrEvent('pointerup', { bubbles: true, button: 0, clientX: 120, clientY: 140 }))
      codexCard.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
      await sleep(20)
    })
    assert.ok(host.querySelector('.as-studio') === null, '拖拽松手后的合成 click 不误打开设计工作台')
    assert.equal(currentAgents.find((a) => a.id === 'ag_worker')?.groupId, coreGroupId, 'Pointer 拖拽松手成功将 Codex 移入「核心研发」分组')
  } finally {
    document.elementsFromPoint = origElementsFromPoint
  }

  // 在同组卡片前落下并展示前置落点，隐藏项依然保留在顺序中。
  const leadSortCard = host.querySelector('[data-agent-sort-id="ag_lead"]')
  const workerSortCard = host.querySelector('[data-agent-sort-id="ag_worker"]')
  document.elementsFromPoint = () => [leadSortCard]
  leadSortCard.getBoundingClientRect = () => ({ top: 100, bottom: 200, height: 100, left: 0, right: 200, width: 200 })
  try {
    await act(async () => {
      workerSortCard.dispatchEvent(new PtrEvent('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }))
      window.dispatchEvent(new PtrEvent('pointermove', { bubbles: true, clientX: 20, clientY: 110 }))
      await sleep(10)
    })
    assert(leadSortCard.classList.contains('is-sort-before'), '卡片前置落点反馈')
    await act(async () => { window.dispatchEvent(new PtrEvent('pointerup', { bubbles: true })); await sleep(10) })
    const order = JSON.parse(localStorage.getItem('agentdeck:agent-list-preferences:v1')).order
    assert(order.indexOf('ag_worker') < order.indexOf('ag_lead'), '同组拖动调整顺序')
  } finally { document.elementsFromPoint = origElementsFromPoint }

  await sleep(300)
  const sourceBeforeCopy = structuredClone(currentAgents.find(a => a.id === 'ag_worker'))
  await click(host.querySelector('[data-agent-sort-id="ag_worker"] [aria-label="创建副本"]'))
  await click(host.querySelector('.as-topbar-actions .primary'))
  const copy = currentAgents.find(a => a.name === 'Codex 副本')
  assert(copy && copy.id !== sourceBeforeCopy.id, '保存副本生成独立 ID')
  assert.equal(copy.model, sourceBeforeCopy.model, '副本保留模型')
  assert.equal(copy.maxConcurrentTasks, 2, '副本保留并发上限')
  assert.equal(copy.systemPrompt, sourceBeforeCopy.systemPrompt, '副本保留提示词')
  assert.equal(copy.groupId, sourceBeforeCopy.groupId, '副本保留分组')
  assert.deepEqual(copy.subordinates, [], '副本不复制协作关系')
  assert.deepEqual(copy.consultants, [], '副本不复制咨询关系')
  assert(!copy.derivedFrom && !copy.locked && !copy.ownerLeaderId, '副本不复制派生和锁')
  assert.deepEqual(currentAgents.find(a => a.id === 'ag_worker'), sourceBeforeCopy, '创建副本不改源')

  // 9. 系统引擎卡片不再提供删除；普通队员卡片保留
  const sysTabForDelete = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('系统引擎'))
  await click(sysTabForDelete)
  const forgeCardForDelete = host.querySelector('.tm-system-section .tm-card')
  assert(forgeCardForDelete, '系统引擎页签渲染引擎卡片')
  assert.ok(forgeCardForDelete.querySelector('button[title="删除"]') === null, '系统引擎卡片不再提供删除按钮')
  assert.ok(forgeCardForDelete.querySelector('.tm-act-danger') === null, '系统引擎卡片无危险操作位')
  const teamTabForDelete = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('团队编制'))
  await click(teamTabForDelete)
  assert(host.querySelector('.tm-section:first-of-type .tm-card .tm-act-danger'), '普通队员卡片仍保留删除按钮')

  // 10. 预置队员页签：角标 / 面板卡片状态 / 添加 / 整队重置 / 旧 preload 兼容
  const presetSnapshot = (await api.agents.defaults()).find((a) => a.id === 'ag_zcode')
  const defaultsCallsBaseline = defaultsCalls
  const presetTabBtn = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('预置队员'))
  assert(presetTabBtn, '导航栏渲染第 4 个页签「预置队员」')
  const presetBadge = presetTabBtn.querySelector('.tm-seg-count')
  assert.equal(presetBadge.textContent, '2', '角标 = 默认队伍里非系统引擎且未添加的预置队员数')
  assert(presetBadge.classList.contains('has-pending'), '待添加数 > 0 时角标带 has-pending 强调色')
  await click(presetTabBtn)

  const presetSection = () => host.querySelector('.tm-builtin-section')
  const presetSectionEl = presetSection()
  assert(presetSectionEl && !presetSectionEl.classList.contains('tm-tab-hidden'), '预置队员面板随页签展示')
  assert(presetSectionEl.textContent.includes('共 4 个预置 · 2 个未添加'), '标题区统计「共 N 个预置 · M 个未添加」')
  const presetCards = () => [...presetSection().querySelectorAll('.tm-card[data-preset-id]')]
  assert.deepEqual(
    presetCards().map((c) => c.dataset.presetId),
    ['ag_zcode', 'ag_claude', 'ag_lead', 'ag_worker'],
    '未添加的预置排前面，已在队伍中的排后面，组内保持默认顺序'
  )
  const zcCard = presetCards().find((c) => c.dataset.presetId === 'ag_zcode')
  assert(zcCard.querySelector('button')?.textContent.includes('添加'), '未添加的预置提供「添加」按钮')
  const leadPresetCard = presetCards().find((c) => c.dataset.presetId === 'ag_lead')
  assert(leadPresetCard.classList.contains('is-added'), '已在队伍中的预置卡片带 is-added 弱化态')
  assert(leadPresetCard.querySelector('.tm-in-team')?.textContent.includes('已在队伍中：Antigravity'), '已在队伍中的预置显示「已在队伍中：<队伍名字>」')
  assert(!leadPresetCard.textContent.includes('队伍中为'), '未改名的预置不显示「队伍中为」行')
  const workerPresetCard = presetCards().find((c) => c.dataset.presetId === 'ag_worker')
  assert(workerPresetCard.textContent.includes('队伍中为「Codex」'), '改名过的预置显示「队伍中为「X」」')
  assert(workerPresetCard.querySelector('.tm-in-team')?.textContent.includes('已在队伍中：Codex（现走 codex）'), '平台与预置不同的追加「（现走 y）」')
  assert(!presetSection().querySelector('.tm-empty'), '还有待添加项时不显示空状态行')

  // 添加 = 当前名单 + 预置对象原样追加
  const countBeforeAdd = currentAgents.length
  await click(zcCard.querySelector('button'))
  const savedAfterAdd = savedSnapshots.at(-1)
  assert.equal(savedAfterAdd.length, countBeforeAdd + 1, '添加把预置追加到当前名单末尾')
  assert.deepEqual(savedAfterAdd.at(-1), presetSnapshot, '保存收到预置对象原样（不裁剪字段）')
  const badgeAfterFirstAdd = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('预置队员')).querySelector('.tm-seg-count')
  assert.equal(badgeAfterFirstAdd.textContent, '1', '添加一个后角标减为 1')
  assert(badgeAfterFirstAdd.classList.contains('has-pending'), '仍有待添加时保持 has-pending')
  const claudePresetCard = presetSection().querySelector('.tm-card[data-preset-id="ag_claude"]')
  await click(claudePresetCard.querySelector('button'))
  const badgeAfterAllAdd = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('预置队员')).querySelector('.tm-seg-count')
  assert.equal(badgeAfterAllAdd.textContent, '0', '全部添加后角标归零')
  assert(!badgeAfterAllAdd.classList.contains('has-pending'), '待添加数 = 0 时角标恢复普通样式')
  assert(presetSection().querySelector('.tm-empty')?.textContent.includes('所有预置队员都已在队伍中。'), 'M = 0 时显示虚线空状态行')

  // 整队重置：危险确认框（N / M / 移除名单）→ 取消不发请求 → 失败分支名单原样保留 → 确认后换回默认队伍并提示备份路径
  const resetBtnEl = () => [...presetSection().querySelectorAll('button')].find((b) => b.textContent.includes('重置为默认队伍'))
  const rosterNames = () => [...host.querySelectorAll('.tm-section:first-of-type .tm-card .tm-name')].map((n) => n.textContent)
  assert(resetBtnEl(), '面板底部提供「重置为默认队伍」危险操作条')
  const rosterBeforeReset = rosterNames()
  assert(rosterBeforeReset.includes('Codex 副本'), '重置前名单里有自定义队员（用于核对失败分支名单不变）')
  const rosterIdsAtConfirm = currentAgents.map((a) => a.id).sort()
  await click(resetBtnEl())
  let resetDialog = host.querySelector('.confirm-dialog')
  assert(resetDialog, '重置弹出现有危险确认框')
  assert.equal(resetDialog.getAttribute('aria-label'), '重置为默认队伍？', '确认框标题为「重置为默认队伍？」')
  assert.equal(resetDialog.querySelector('.btn.danger')?.textContent.trim(), '重置', '确认按钮文字为「重置」')
  assert(resetDialog.textContent.includes('名单将整体换回内置默认队伍（8 个），以下 1 个队员会被移除：'), '确认框正文列出 N=8 与 M=1')
  assert(resetDialog.textContent.includes('Codex 副本'), '确认框列出将被移除的队员名字')
  assert(resetDialog.textContent.includes('agent-backups'), '确认框提示自动备份到 agent-backups')
  // 确认框打开期间重置入口被保存锁挡住：再点一次不会叠加第二个确认框
  await click(resetBtnEl())
  assert.equal(host.querySelectorAll('.confirm-dialog').length, 1, '确认框打开期间重复点击重置不会叠加第二个确认框')
  await click([...resetDialog.querySelectorAll('.dialog-footer button')].find((b) => b.textContent.trim() === '取消'))
  assert.equal(resetDefaultsCalls, 0, '取消重置不调用 resetDefaults')

  // 失败分支在名单里仍有自定义队员时演练，才能看出名单是否被误动：ok:false 与 IPC 抛错都保留原名单
  resetDefaultsResult = { ok: false, error: '备份失败，已中止重置' }
  await click(resetBtnEl())
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  assert.equal(resetDefaultsCalls, 1, '返回 ok:false 的分支同样发出请求')
  assert.deepEqual(rosterNames(), rosterBeforeReset, '返回 ok:false 时界面上的名单原样保留')
  assert(ui.getState().toasts.some((t) => t.text.includes('备份失败，已中止重置')), '返回 ok:false 时显示错误提示')
  resetDefaultsResult = null
  resetDefaultsThrow = new Error('IPC 通道已关闭')
  await click(resetBtnEl())
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  resetDefaultsThrow = null
  assert.equal(resetDefaultsCalls, 2, 'IPC 抛错的分支同样发出请求')
  assert.deepEqual(rosterNames(), rosterBeforeReset, 'IPC 抛错时界面上的名单原样保留')
  assert(ui.getState().toasts.some((t) => t.text.includes('重置失败：IPC 通道已关闭')), 'IPC 抛错时显示错误提示')
  assert(!resetBtnEl().disabled, '重置流程结束后保存锁释放，重置入口恢复可用')

  // 成功分支：确认框所基于的名单 id 快照随请求发给主进程，成功后换回默认队伍
  await click(resetBtnEl())
  await click(host.querySelector('.confirm-dialog .btn.danger'))
  assert.equal(resetDefaultsCalls, 3, '确认后调用 resetDefaults')
  assert.deepEqual([...resetDefaultsArgs.at(-1)].sort(), rosterIdsAtConfirm, '确认后把名单 id 快照随请求发给主进程')
  assert.deepEqual(
    [...currentAgents.map((a) => a.id)].sort(),
    ['ag_claude', 'ag_forge', 'ag_git', 'ag_lead', 'ag_prediction', 'ag_triage', 'ag_worker', 'ag_zcode'],
    '重置成功后名单整体换回默认队伍'
  )
  assert(
    ui.getState().toasts.some((t) => t.text.includes('已重置为默认队伍。原名单已备份：C:\\Users\\demo\\agentdeck\\agent-backups\\before-reset-20261225-010733.json')),
    '成功提示包含备份路径 backupPath'
  )
  const badgeAfterReset = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('预置队员')).querySelector('.tm-seg-count')
  const rosterAfterReset = rosterNames()
  assert(!rosterAfterReset.includes('Codex 副本'), '重置成功后界面上的自定义队员消失')
  assert.equal(badgeAfterReset.textContent, '0', '重置后待添加数归零')
  assert(!badgeAfterReset.classList.contains('has-pending'), '重置后角标不带 has-pending')
  // M = 0 分支：正文合并为「恢复为默认配置」
  resetDefaultsResult = { ok: false, error: '备份失败，已中止重置' }
  await click(resetBtnEl())
  resetDialog = host.querySelector('.confirm-dialog')
  assert(resetDialog, 'M = 0 演练仍先弹确认框')
  assert(resetDialog.textContent.includes('所有队员恢复为默认配置'), 'M = 0 时正文合并为「恢复为默认配置」')
  assert(!resetDialog.textContent.includes('会被移除'), 'M = 0 时不再列出移除名单')
  await click(resetDialog.querySelector('.btn.danger'))
  assert.equal(resetDefaultsCalls, 4, 'M = 0 失败演练同样发出请求')
  assert.deepEqual(rosterNames(), rosterAfterReset, 'M = 0 失败演练后界面上的名单不变')
  assert.equal(currentAgents.length, 8, 'M = 0 失败演练后名单仍为默认队伍')
  resetDefaultsResult = null
  assert.equal(defaultsCalls, defaultsCallsBaseline, '添加与重置全程不重复请求默认队伍（仅挂载时加载）')

  // 11. 旧 preload 兼容：bridge.agents.defaults / resetDefaults 缺失时不渲染页签与面板
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  api.agents.defaults = undefined
  api.agents.resetDefaults = undefined
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })
  assert(![...host.querySelectorAll('.tm-seg-tab')].some((b) => b.textContent.includes('预置队员')), '旧 preload 无 defaults 时不渲染「预置队员」页签')
  assert.ok(host.querySelector('.tm-builtin-section') === null, '旧 preload 下不渲染预置队员面板')
  assert([...host.querySelectorAll('.tm-seg-tab')].some((b) => b.textContent.includes('团队编制')), '旧 preload 下其余页签照旧')

  // 12. 公共队员 isPublic：名片标签 / 可驱使有效名单 / 开关 / 选人器公共·自动 / 拓扑「所有队长」/ 副本不继承
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  currentAgents = seedAgents().map((a) => (a.id === 'ag_advisor' ? { ...a, isPublic: true } : a))
  currentGroups = []
  localStorage.removeItem('agentdeck:agent-list-preferences:v1')
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })

  // 名片：公共 Agent 名字行带「公共」标签；队长卡「可驱使」按有效名单（显式 ∪ 公共）展示公共成员药丸
  const teamCards12 = () => [...host.querySelectorAll('.tm-section:first-of-type .tm-card')]
  const pubNameCard = teamCards12().find((c) => c.querySelector('.tm-name')?.textContent === '审码判官')
  assert(pubNameCard.querySelector('.tm-public-tag'), '公共 Agent 名字行展示「公共」标签')
  const leadCard12 = teamCards12().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  const pubPill = [...leadCard12.querySelectorAll('.tm-rel-pill.is-public')].find((p) => p.textContent.includes('审码判官'))
  assert(pubPill && pubPill.textContent.includes('公共'), '队长卡片可驱使含公共成员药丸（is-public + 公共小标）')

  // 选人器（队长草稿，公共成员不在显式 subordinates）：公共·自动芯片、计数含它、候选行 is-auto 点击无效
  await click(leadCard12)
  const leadPubSwitch = host.querySelector('button[aria-label="切换公共队员"]')
  assert(leadPubSwitch, '工作台 04 卡显式渲染公共队员开关')
  assert.equal(leadPubSwitch.getAttribute('aria-checked'), 'false', '开关初始 isPublic 为空')
  const leadSubPanel = host.querySelector('.as-rel-panel:not(.is-consult)')
  const autoChip = leadSubPanel.querySelector('.as-picked-chip.is-public')
  assert(autoChip && autoChip.textContent.includes('审码判官') && autoChip.textContent.includes('公共·自动'), '已选芯片区出现「公共·自动」芯片')
  assert.ok(autoChip.querySelector('button') === null, '公共·自动芯片没有移除按钮')
  assert.equal(leadSubPanel.querySelector('.as-rel-count').textContent, '2', '计数 = 显式 ∪ 公共（去重后）')
  const autoCand = [...leadSubPanel.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(autoCand.classList.contains('is-auto'), '公共成员候选行带 is-auto')
  assert.equal(autoCand.getAttribute('aria-pressed'), 'true', 'is-auto 候选行呈已勾选态')
  assert.equal(autoCand.getAttribute('aria-disabled'), 'true', 'is-auto 候选行不可点击')
  assert(autoCand.textContent.includes('公共'), 'is-auto 候选行带「公共」标签')
  const leadConPanel = host.querySelector('.as-rel-panel.is-consult')
  const leadConCand = [...leadConPanel.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(leadConCand.textContent.includes('公共') && !leadConCand.classList.contains('is-auto'), '右栏公共专员保持普通候选并带「公共」标签')

  // 开关：点击后草稿 isPublic=true 且亮脏标；再点回到 undefined 且脏标消失
  await click(leadPubSwitch)
  assert.equal(leadPubSwitch.getAttribute('aria-checked'), 'true', '点击后草稿 isPublic === true')
  assert(host.querySelector('.as-dirty-dot'), '切换公共队员后亮出未保存状态')
  await click(leadPubSwitch)
  assert.equal(leadPubSwitch.getAttribute('aria-checked'), 'false', '再点后草稿 isPublic 回到 undefined')
  assert.ok(host.querySelector('.as-dirty-dot') === null, '回到原值后脏标消失')
  await click(host.querySelector('.as-crumb button'))

  // 选人器（非队长草稿）：公共成员是普通可勾选候选，显式勾选后按普通芯片展示
  const workerCard12 = teamCards12().find((c) => c.querySelector('.tm-name')?.textContent === 'Codex')
  await click(workerCard12)
  const workerSubPanel = host.querySelector('.as-rel-panel:not(.is-consult)')
  const workerCand = [...workerSubPanel.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(!workerCand.classList.contains('is-auto'), '非队长草稿下公共成员不是 is-auto')
  assert(workerCand.textContent.includes('公共'), '非队长草稿下公共成员仍带「公共」标签')
  assert.equal(workerCand.getAttribute('aria-disabled'), null, '非队长草稿下公共成员可勾选')
  await click(workerCand)
  assert(workerCand.classList.contains('is-picked-sub'), '点击后公共成员按普通队员勾选')
  const chipAfterPick = [...workerSubPanel.querySelectorAll('.as-picked-chip')].find((c) => c.textContent.includes('审码判官'))
  assert(chipAfterPick && !chipAfterPick.classList.contains('is-public'), '显式勾选的公共成员按普通芯片展示（带移除按钮）')
  await click(host.querySelector('.as-crumb button'))
  assert(host.querySelector('.confirm-dialog'), '未保存修改返回时弹出放弃确认')
  await click(host.querySelector('.confirm-dialog .btn.danger'))

  // 拓扑：公共 Agent 的「谁驱使我」出现「所有队长」，关闭公共后即时消失，预览条同步「公共」芯片
  const advisorCard12 = teamCards12().find((c) => c.querySelector('.tm-name')?.textContent === '审码判官')
  await click(advisorCard12)
  const advisorPubSwitch = host.querySelector('button[aria-label="切换公共队员"]')
  assert.equal(advisorPubSwitch.getAttribute('aria-checked'), 'true', '公共 Agent 打开工作台时开关呈开启态')
  assert(host.querySelector('.as-preview-strip .tm-eng-chip.is-public'), '名片实时预览条同步「公共」芯片')
  const whoDrivesNodes = () => [...host.querySelectorAll('.as-topo-row')].find((row) => row.textContent.includes('谁驱使我'))?.querySelectorAll('.as-topo-node') ?? []
  const allLeadersNode = [...whoDrivesNodes()].find((n) => n.textContent.includes('所有队长'))
  assert(allLeadersNode && allLeadersNode.classList.contains('is-public'), '公共 Agent 的「谁驱使我」出现「所有队长」节点')
  await click(advisorPubSwitch)
  assert(![...whoDrivesNodes()].some((n) => n.textContent.includes('所有队长')), '关闭公共后「所有队长」节点即时消失')
  await click(advisorPubSwitch)
  assert([...whoDrivesNodes()].some((n) => n.textContent.includes('所有队长')), '恢复公共后「所有队长」节点回来')
  await click(host.querySelector('.as-crumb button'))

  // 副本不继承公共标记（副本默认非公共）
  const advisorCardFresh = teamCards12().find((c) => c.querySelector('.tm-name')?.textContent === '审码判官')
  await click(advisorCardFresh.querySelector('[aria-label="创建副本"]'))
  assert.equal(host.querySelector('button[aria-label="切换公共队员"]').getAttribute('aria-checked'), 'false', '副本不继承公共标记')
  await click(host.querySelector('.as-crumb button'))

  // 13. 仅头衔队长靠公共成员获得派单能力：领队徽标 / KPI / 筛选同口径；右栏「同为队员」含公共·自动
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  // Antigravity 只留「开发领队」头衔（无显式队员、无咨询），审码判官标公共 → 虚拟并入其有效名单
  currentAgents = seedAgents().map((a) => {
    if (a.id === 'ag_lead') return { ...a, subordinates: [], consultants: [] }
    return a.id === 'ag_advisor' ? { ...a, isPublic: true } : a
  })
  currentGroups = []
  localStorage.removeItem('agentdeck:agent-list-preferences:v1')
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })

  const teamCards13 = () => [...host.querySelectorAll('.tm-section:first-of-type .tm-card')]
  const leadCard13 = teamCards13().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  assert(leadCard13.classList.contains('is-leader'), '仅头衔队长靠公共成员获得名片领队徽标（is-leader）')
  const leadTag13 = leadCard13.querySelector('.tm-role-tag.is-lead')
  assert(leadTag13 && leadTag13.textContent.includes('领队'), '名片角色标签为领队（is-lead）')
  const workerCard13 = teamCards13().find((c) => c.querySelector('.tm-name')?.textContent === 'Codex')
  assert(workerCard13 && !workerCard13.classList.contains('is-leader'), '无显式队员且无公共成员的普通 Agent 仍非领队')
  assert.equal([...host.querySelectorAll('.tm-kpi-val')][0].textContent, '1', '领队 KPI 计数包含仅靠公共成员的队长')
  const leaderPill13 = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('领队'))
  assert(leaderPill13.textContent.includes('(1)'), '领队筛选药丸计数为 1')
  await click(leaderPill13)
  const filteredCards13 = teamCards13()
  assert.equal(filteredCards13.length, 1, '领队筛选能筛到仅靠公共成员的队长')
  assert(filteredCards13[0].textContent.includes('Antigravity'), '领队筛选结果是 Antigravity')
  await click([...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.startsWith('全部')))

  // 选人器：右栏把公共·自动成员勾为专员后出现「同为队员」
  const leadCardFresh13 = teamCards13().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  await click(leadCardFresh13)
  const leadSubPanel13 = host.querySelector('.as-rel-panel:not(.is-consult)')
  const autoCand13 = [...leadSubPanel13.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(autoCand13.classList.contains('is-auto'), '公共成员在左栏仍是公共·自动候选')
  const leadConPanel13 = host.querySelector('.as-rel-panel.is-consult')
  const conCand13 = [...leadConPanel13.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(conCand13.textContent.includes('同为队员'), '公共·自动成员在右栏即标「同为队员」（同左栏「同为专员」语义）')
  const conWorker13 = [...leadConPanel13.querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('Codex'))
  assert(conWorker13 && !conWorker13.textContent.includes('同为队员'), '不在有效名单的候选右栏不标「同为队员」')
  await click(conCand13)
  assert(conCand13.classList.contains('is-picked-con'), '公共·自动成员成功勾为可咨询专员')
  assert(conCand13.textContent.includes('同为队员'), '勾为专员后右栏保持「同为队员」')
  await click(host.querySelector('.as-crumb button'))
  assert(host.querySelector('.confirm-dialog'), '未保存修改返回时弹出放弃确认')
  await click(host.querySelector('.confirm-dialog .btn.danger'))

  // 去掉公共标记后同口径回落：徽标消失、KPI 与筛选回到 0
  currentAgents = currentAgents.map((a) => {
    if (a.id !== 'ag_advisor') return a
    const { isPublic: _drop, ...rest } = a
    return rest
  })
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })
  const leadCardOff = teamCards13().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  assert(!leadCardOff.classList.contains('is-leader'), '去掉公共标记后名片失去领队徽标')
  assert.ok(leadCardOff.querySelector('.tm-role-tag.is-lead') === null, '去掉公共标记后角色标签不再是领队')
  const leaderPillOff = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('领队'))
  assert(leaderPillOff.textContent.includes('(0)'), '去掉公共标记后领队计数回落到 0')
  await click(leaderPillOff)
  assert.equal(teamCards13().length, 0, '去掉公共标记后领队筛选筛不到它')

  // 14. 显式标记队长 isLeader：工作台开关实时联动 / 名片与 KPI·筛选同口径 / 左栏空态 / 副本不继承 / 系统引擎不渲染
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  currentAgents = seedAgents().map((a) => (a.id === 'ag_advisor' ? { ...a, isPublic: true } : a))
  currentGroups = []
  localStorage.removeItem('agentdeck:agent-list-preferences:v1')
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })

  // 开关实时联动：普通定位且无显式队员的 Codex 开启「标记为队长」后，公共队员立即并入左栏 / 预览条 / 拓扑
  const teamCards14 = () => [...host.querySelectorAll('.tm-section:first-of-type .tm-card')]
  const workerCard14 = teamCards14().find((c) => c.querySelector('.tm-name')?.textContent === 'Codex')
  assert(workerCard14 && !workerCard14.classList.contains('is-leader'), '未显式标记且无有效名单的普通 Agent 名片仍非领队')
  await click(workerCard14)
  const leaderSwitch14 = host.querySelector('button[aria-label="切换队长标记"]')
  assert(leaderSwitch14, '工作台 04 卡顶部渲染「标记为队长」开关')
  assert.equal(leaderSwitch14.getAttribute('aria-checked'), 'false', '普通 Agent 开关初始为关')
  const subPanel14 = () => host.querySelector('.as-rel-panel:not(.is-consult)')
  assert(subPanel14().textContent.includes('暂未勾选队员'), '未标记队长时左栏空态保持原提示')
  const advisorCandOff14 = [...subPanel14().querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(advisorCandOff14 && !advisorCandOff14.classList.contains('is-auto'), '非队长草稿下公共队员候选行不是 is-auto')
  await click(leaderSwitch14)
  assert.equal(leaderSwitch14.getAttribute('aria-checked'), 'true', '点击后草稿 isLeader === true')
  assert(host.querySelector('.as-dirty-dot'), '切换队长标记后亮出未保存状态')
  assert(host.querySelector('.as-preview-strip .tm-eng-chip.is-leader'), '名片实时预览条同步「队长」芯片')
  const autoChip14 = subPanel14().querySelector('.as-picked-chip.is-public')
  assert(autoChip14 && autoChip14.textContent.includes('审码判官') && autoChip14.textContent.includes('公共·自动'), '左栏立即自动并入公共队员「公共·自动」芯片')
  const autoCand14 = [...subPanel14().querySelectorAll('.as-cand-item')].find((b) => b.textContent.includes('审码判官'))
  assert(autoCand14 && autoCand14.classList.contains('is-auto'), '公共队员候选行变回 is-auto')
  const driveNodes14 = () => [...host.querySelectorAll('.as-topo-row')].find((row) => row.textContent.includes('我可驱使'))?.querySelectorAll('.as-topo-node') ?? []
  assert([...driveNodes14()].some((n) => n.textContent.includes('审码判官')), '拓扑「我可驱使」同步出现审码判官')
  await click(leaderSwitch14)
  assert.equal(leaderSwitch14.getAttribute('aria-checked'), 'false', '再点后草稿 isLeader 回到 undefined')
  assert.strictEqual(Boolean(host.querySelector('.as-dirty-dot')), false, '回到原值后脏标消失')
  assert.strictEqual(Boolean(subPanel14().querySelector('.as-picked-chip.is-public')), false, '关闭后「公共·自动」芯片消失')
  assert.strictEqual(Boolean(host.querySelector('.as-preview-strip .tm-eng-chip.is-leader')), false, '关闭后「队长」芯片消失')
  await click(host.querySelector('.as-crumb button'))

  // 名片列表（有公共队员）：显式 isLeader 的普通定位 Agent → 名片徽标 + KPI / 筛选同口径
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  currentAgents = seedAgents().map((a) => (a.id === 'ag_lead'
    ? { ...a, role: '工程师', subordinates: [], consultants: [], isLeader: true }
    : a.id === 'ag_advisor' ? { ...a, isPublic: true } : a))
  currentGroups = []
  localStorage.removeItem('agentdeck:agent-list-preferences:v1')
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })
  const leaderCardA = teamCards14().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  assert(leaderCardA.classList.contains('is-leader'), '显式 isLeader 且有公共队员时名片带 is-leader 徽标')
  const leadTagA = leaderCardA.querySelector('.tm-role-tag.is-lead')
  assert(leadTagA && leadTagA.textContent.includes('领队'), '名片角色标签为领队（is-lead）')
  assert(leadTagA.getAttribute('title')?.includes('已显式标记为队长'), '显式标记的领队徽标带 title 提示')
  const pubPillA = [...leaderCardA.querySelectorAll('.tm-rel-pill.is-public')].find((p) => p.textContent.includes('审码判官'))
  assert(pubPillA, '有公共队员时可驱使按有效名单展示公共成员药丸')
  assert.equal([...host.querySelectorAll('.tm-kpi-val')][0].textContent, '1', '领队 KPI 计数包含显式标记的队长')
  const leaderPillA = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('领队'))
  assert(leaderPillA.textContent.includes('(1)'), '领队筛选药丸计数为 1')
  await click(leaderPillA)
  const filteredA = teamCards14()
  assert.equal(filteredA.length, 1, '领队筛选能筛到显式标记的队长')
  assert(filteredA[0].textContent.includes('Antigravity'), '领队筛选结果是 Antigravity')
  await click([...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.startsWith('全部')))

  // 名片列表（无任何公共队员且无显式队员）：徽标与 KPI / 筛选保留，可驱使显示「暂无队员」
  await act(async () => { reactRoot.unmount(); await sleep(10) })
  currentAgents = seedAgents().map((a) => (a.id === 'ag_lead' ? { ...a, role: '工程师', subordinates: [], consultants: [], isLeader: true } : a))
  currentGroups = []
  localStorage.removeItem('agentdeck:agent-list-preferences:v1')
  await act(async () => { reactRoot = createRoot(host); reactRoot.render(createElement(Fragment, null, createElement(AgentsView), createElement(ConfirmHost))); await sleep(30) })
  const leaderCardB = teamCards14().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  assert(leaderCardB.classList.contains('is-leader'), '显式 isLeader 无公共队员时名片仍带 is-leader 徽标')
  assert(leaderCardB.querySelector('.tm-role-tag.is-lead'), '名片角色标签仍为领队')
  assert(leaderCardB.textContent.includes('暂无队员（开启公共队员或勾选后生效）'), '无公共队员时可驱使显示「暂无队员」')
  assert.equal([...host.querySelectorAll('.tm-kpi-val')][0].textContent, '1', '无公共队员时领队 KPI 仍计入显式标记的队长')
  const leaderPillB = [...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.includes('领队'))
  assert(leaderPillB.textContent.includes('(1)'), '无公共队员时领队筛选药丸计数仍为 1')
  await click(leaderPillB)
  assert.equal(teamCards14().length, 1, '无公共队员时领队筛选仍能筛到它')
  await click([...host.querySelectorAll('.tm-filter-pill')].find((b) => b.textContent.startsWith('全部')))

  // 工作台左栏空态：已标记为队长，暂未配置队员（不再显示矛盾的「勾选后成为领队」）
  const leaderCardB2 = teamCards14().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  await click(leaderCardB2)
  const leadSwitchOpen14 = host.querySelector('button[aria-label="切换队长标记"]')
  assert.equal(leadSwitchOpen14.getAttribute('aria-checked'), 'true', '显式标记的队长打开工作台时开关呈开启态')
  const leadPanelB = host.querySelector('.as-rel-panel:not(.is-consult)')
  assert(leadPanelB.querySelector('.as-picked-chips').textContent.includes('已标记为队长，暂未配置队员（开启公共队员或勾选队员后即可派工）'), '左栏空态显示「已标记为队长，暂未配置队员」')
  assert(!leadPanelB.textContent.includes('勾选后成为领队'), '已标记队长时不再显示「勾选后成为领队」')
  await click(host.querySelector('.as-crumb button'))

  // 副本不继承 isLeader
  const leaderCardB3 = teamCards14().find((c) => c.querySelector('.tm-name')?.textContent === 'Antigravity')
  await click(leaderCardB3.querySelector('[aria-label="创建副本"]'))
  assert.equal(host.querySelector('button[aria-label="切换队长标记"]').getAttribute('aria-checked'), 'false', '副本不继承 isLeader')
  await click(host.querySelector('.as-crumb button'))

  // 系统内置 Agent 不渲染「标记为队长」开关（系统引擎不渲染 04 卡）
  const sysTab14 = [...host.querySelectorAll('.tm-seg-tab')].find((b) => b.textContent.includes('系统引擎'))
  await click(sysTab14)
  const forgeCard14 = host.querySelector('.tm-system-section .tm-card')
  await click(forgeCard14)
  assert.strictEqual(Boolean(host.querySelector('button[aria-label="切换队长标记"]')), false, '系统内置 Agent 不渲染「标记为队长」开关')
  await click(host.querySelector('.as-crumb button'))

  console.log('AGENT STUDIO UI SMOKE PASSED')
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot?.unmount())
  dom.window.close()
}

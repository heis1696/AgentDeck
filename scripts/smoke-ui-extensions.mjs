#!/usr/bin/env node
/**
 * scripts/smoke-ui-extensions.mjs — Capability Hub v2（扩展页全面重构）UI 冒烟测试
 *
 * 只驱动真实组件（jsdom + 假桥 scripts/fixtures/ui-visual-bridge），覆盖：
 *   1. 首次加载态 → 首次失败态（不伪装空态）→ 重试成功渲染 6 后端矩阵；
 *   2. 刷新失败保留旧数据 + StaleBanner（skills / mcp）+ 重试恢复；
 *   3. 共享目录未知（settings.get 失败）停用写操作 + [data-ext-writes-blocked]；
 *   4. 6 后端矩阵单元格同步切换（✓ / ○ / ↻ / ◈ ~/.agents/skills / ◌ 会话级 / —）+ 列头批量重同步 + Agent 按需挂载持久化；
 *   5. 筛选胶囊与搜索；
 *   6. 在线发现（skills.sh 在线搜索/外链/一键入库 + 我的扩展源 listSkills/importSkill）；
 *   7. 本机 CLI 反向扫描纳管（scanLocal + importLocal）；
 *   8. 右侧源码/配置抽屉（SKILL.md 编辑/删除 + MCP 编辑/probe 连通性探测）+ MCP JSON 导入弹窗；
 *   9. 扩展源抽屉（SourcesDrawer）；
 *  10. CLI 高级管理抽屉（范围明示 + Hooks 读状态/预设快填 + Plugins 盘点/启停/市场浏览）。
 *
 * 运行：node scripts/smoke-ui-extensions.mjs
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dom = new JSDOM('<!doctype html><div id="app"></div><div id="confirm"></div>', { url: 'http://localhost', pretendToBeVisual: true })
const { window } = dom
for (const key of ['document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSelectElement', 'Node', 'Element', 'Event', 'MouseEvent', 'KeyboardEvent', 'FocusEvent', 'localStorage']) globalThis[key] = window[key]
globalThis.window = window
globalThis.getComputedStyle = window.getComputedStyle.bind(window)
globalThis.requestAnimationFrame = window.requestAnimationFrame.bind(window)
globalThis.cancelAnimationFrame = window.cancelAnimationFrame.bind(window)
globalThis.IS_REACT_ACT_ENVIRONMENT = true
window.matchMedia = (media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })
window.HTMLElement.prototype.getClientRects = function () { return [{ width: 100, height: 24 }] }

const outfile = path.join(root, 'out/smoke-ui-extensions.cjs')
await build({
  stdin: {
    contents: [
      "import './scripts/fixtures/ui-visual-bridge'",
      "export { act, createElement } from 'react'",
      "export { createRoot } from 'react-dom/client'",
      "export { ui } from './src/renderer/src/ui/interaction-center'",
      "export { ConfirmHost } from './src/renderer/src/ui/Confirm'",
      "export { ExtensionsView } from './src/renderer/src/components/ExtensionsView'"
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

const { act, createElement, createRoot, ui, ConfirmHost, ExtensionsView } = await import(pathToFileURL(outfile).href)

const api = window.agentdeck
const restore = {}
for (const key of Object.keys(api)) restore[key] = { ...api[key] }
const snapshotApi = () => {
  for (const key of Object.keys(restore)) Object.assign(api[key], restore[key])
  ui.toast.clear()
}
const setSettings = (patch) => api.settings.set(patch)

const host = document.getElementById('app')
const confirmHost = document.getElementById('confirm')
let reactRoot
let confirmRoot
await act(async () => {
  reactRoot = createRoot(host)
  confirmRoot = createRoot(confirmHost)
  confirmRoot.render(createElement(ConfirmHost))
})

const mount = async () => { await act(async () => { reactRoot.render(createElement(ExtensionsView)) }) }
const unmount = async () => {
  await act(async () => { reactRoot.render(null) })
  snapshotApi()
}
const settle = async (rounds = 4) => {
  await act(async () => { for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
}
const click = (node, label) => act(async () => {
  assert(node, `click target exists${label ? `: ${label}` : ''}`)
  node.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
})
const setInput = (el, value) => act(async () => {
  assert(el, 'input element exists')
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, value)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const button = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim().includes(text))
const buttonExact = (text, scope = host) => [...scope.querySelectorAll('button')].find((node) => node.textContent.trim() === text)
const matrixRows = () => [...host.querySelectorAll('.ch-matrix-row')]
const cellBtn = (capKey, backendId) => host.querySelector(`[data-toggle-cell="${capKey}|${backendId}"]`)

const reloadByDirChange = async (dir) => {
  await act(async () => { await setSettings({ sharedDir: dir }) })
  await settle()
}

const unhandled = []
const onUnhandled = (error) => unhandled.push(String(error))
process.on('unhandledRejection', onUnhandled)

const baseSkills = [
  { name: 'alpha-audit', description: '第一个审计技能', dir: 'C:\\Shared\\skills\\alpha-audit', files: ['SKILL.md', 'checklist.md'], updatedAt: Date.now(), bodyBytes: 42 },
  { name: 'beta-debug', description: '第二个调试技能', dir: 'C:\\Shared\\skills\\beta-debug', files: ['SKILL.md'], updatedAt: Date.now(), bodyBytes: 28 }
]
const baseSkillTargets = [
  { id: 'claude', label: 'Claude Code', dir: 'C:\\Users\\u\\.claude\\skills', hint: '~/.claude/skills' },
  { id: 'codex', label: 'Codex', dir: 'C:\\Users\\u\\.codex\\skills', hint: '~/.codex/skills' },
  { id: 'zcode', label: 'ZCode', dir: 'C:\\Users\\u\\.zcode\\skills', hint: '~/.zcode/skills' },
  { id: 'agents', label: '跨工具共享', dir: 'C:\\Users\\u\\.agents\\skills', hint: '~/.agents/skills' }
]
const baseServers = [
  { name: 'filesystem', description: '本地文件系统工具', file: 'C:\\Shared\\mcp\\filesystem.mcp.json', transport: { type: 'stdio', command: 'npx', args: ['-y', 'server-filesystem'] }, updatedAt: Date.now() },
  { name: 'linear-remote', description: '远端工单桥接', file: 'C:\\Shared\\mcp\\linear-remote.mcp.json', transport: { type: 'http', url: 'https://mcp.linear.app/sse' }, updatedAt: Date.now() }
]
const baseMcpTargets = [
  { id: 'claude', label: 'Claude Code', hint: '~/.claude.json' },
  { id: 'zcode', label: 'ZCode', hint: '~/.zcode/cli/config.json' },
  { id: 'codex', label: 'Codex', hint: '~/.codex/config.toml' },
  { id: 'opencode', label: 'OpenCode', hint: '~/.config/opencode/opencode.json' }
]
const baseAgents = [
  { id: 'ag_triage', name: '分诊师', backend: 'zcode', color: '#888888' },
  { id: 'ag_fe', name: '前端专员', backend: 'agy', color: '#748ffc', attachedMcpServers: ['filesystem'] },
  { id: 'ag_qa', name: 'QA 审查员', backend: 'claude', color: '#2dd4bf' }
]
const hookMetas = [
  { name: 'format-on-write', description: '写入后格式化', dir: 'C:\\Shared\\hooks\\format-on-write', events: { PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'npx prettier --write "$FILE"' }] }] }, updatedAt: Date.now() }
]

try {
  /* ------------------------------------------ 1. 首次加载态 / 首次失败态 / 重试成功 */
  console.log('[1] Capability Hub：首次加载 / 首次失败 / 重试成功渲染 6 后端矩阵')
  let resolveInitialSkills
  let resolveInitialMcp
  api.skills.list = () => new Promise((r) => { resolveInitialSkills = r })
  api.mcp.list = () => new Promise((r) => { resolveInitialMcp = r })
  await mount()
  assert(host.textContent.includes('能力资产加载中'), '首次加载显示加载中状态')
  await act(async () => {
    resolveInitialSkills(Promise.reject(new Error('shared dir unavailable')))
    resolveInitialMcp(Promise.reject(new Error('mcp dir unavailable')))
  })
  await settle()
  assert(host.textContent.includes('能力资产读取失败'), '首次失败是整块错误态，绝不伪装成空态')
  assert(host.textContent.includes('共享目录位置未知'), '首次失败说明写入为何不可用')
  assert.equal(host.textContent.includes('还没有能力资产'), false, '首次失败不得渲染「还没有能力资产」')

  let skillList = [...baseSkills]
  let skillStates = {
    'alpha-audit': { claude: 'in-sync', zcode: 'missing', codex: 'outdated', agents: 'in-sync' },
    'beta-debug': { claude: 'missing', zcode: 'in-sync', codex: 'missing', agents: 'missing' }
  }
  let mcpList = [...baseServers]
  let mcpStates = {
    filesystem: { claude: 'in-sync', zcode: 'outdated', codex: 'in-sync', opencode: 'missing' },
    'linear-remote': { claude: 'missing', zcode: 'in-sync', codex: 'missing', opencode: 'in-sync' }
  }
  let agentsState = baseAgents.map((a) => ({ ...a, ...(a.attachedMcpServers ? { attachedMcpServers: [...a.attachedMcpServers] } : {}) }))

  api.skills.list = async () => ({ root: 'C:\\Workspace\\Shared', skills: skillList })
  api.skills.targets = async () => ({ targets: baseSkillTargets, states: skillStates })
  api.mcp.list = async () => ({ servers: mcpList })
  api.mcp.targets = async () => ({ targets: baseMcpTargets, states: mcpStates })
  api.agents.list = async () => agentsState
  api.agents.save = async (next) => { agentsState = next; return agentsState }
  api.sources.list = async () => ({ sources: [{ id: 'anthropic', name: 'Anthropic', kind: 'git', ref: 'https://github.com/anthropics/skills', category: 'skills', description: '', addedAt: Date.now(), lastSyncedAt: Date.now() }] })
  api.sources.scanLocal = async () => ({
    scannedClis: ['claude', 'codex', 'agents'],
    items: [
      { kind: 'skill', name: 'rust-audit', description: 'Rust 安全扫描', sourceCli: 'codex', sourcePath: 'C:\\Users\\u\\.codex\\skills\\rust-audit', alreadyManaged: false },
      { kind: 'mcp', name: 'postgres-ro', description: '只读 PG', sourceCli: 'claude', transport: { type: 'stdio', command: 'npx', args: ['-y', 'pg-mcp'] }, alreadyManaged: false },
      { kind: 'skill', name: 'alpha-audit', description: '已在库', sourceCli: 'claude', sourcePath: 'C:\\Users\\u\\.claude\\skills\\alpha-audit', alreadyManaged: true }
    ]
  })

  await click(button('重试'), '重试读取能力资产')
  await settle()
  assert.equal(matrixRows().length, 4, '重试成功后矩阵列出 2 个技能 + 2 个 MCP')
  assert(host.textContent.includes('C:\\Workspace\\Shared'), '页头显示共享目录快链')
  assert.equal(host.querySelector('[data-ext-writes-blocked]'), null, '目录已知后不再阻断写入')
  assert(host.textContent.includes('1 未纳管') === false && host.textContent.includes('2 未纳管'), '扫描按钮徽标显示 2 项未纳管资产')

  /* ------------------------------------------ 2. 陈旧快照横幅保留旧数据 + 重试恢复 */
  console.log('[2] 陈旧快照：刷新失败保留旧数据 + StaleBanner + 重试恢复')
  api.skills.list = async () => { throw new Error('skills refresh failed') }
  api.mcp.list = async () => { throw new Error('mcp refresh failed') }
  await reloadByDirChange('C:\\Workspace\\Shared2')
  assert(host.querySelector('[data-stale="skills"]'), '技能刷新失败给出陈旧横幅')
  assert(host.querySelector('[data-stale="skills"]').textContent.includes('skills refresh failed'), '技能横幅包含失败原因')
  assert(host.querySelector('[data-stale="mcp"]'), 'MCP 刷新失败给出陈旧横幅')
  assert.equal(matrixRows().length, 4, '刷新失败完整保留旧矩阵数据')

  api.skills.list = async () => ({ root: 'C:\\Workspace\\Shared2', skills: skillList })
  api.mcp.list = async () => ({ servers: mcpList })
  await click(button('重试', host.querySelector('[data-stale="skills"]')), '陈旧横幅重试')
  await settle()
  assert.equal(host.querySelector('[data-stale="skills"]'), null, '重试后技能陈旧横幅消失')
  assert.equal(host.querySelector('[data-stale="mcp"]'), null, '重试后 MCP 陈旧横幅消失')

  /* ------------------------------------------ 3. 矩阵 6 后端同步切换 + 列头批量重同步 + Agent 按需挂载 */
  console.log('[3] 矩阵状态符号 / 单元格切换 / 列头批量重同步 / Agent 按需挂载')
  assert.equal(cellBtn('skill:alpha-audit', 'claude').getAttribute('data-cell-state'), 'synced', 'alpha-audit CC 状态为 synced')
  assert.equal(cellBtn('skill:alpha-audit', 'zcode').getAttribute('data-cell-state'), 'missing', 'alpha-audit ZC 状态为 missing')
  assert.equal(cellBtn('skill:alpha-audit', 'codex').getAttribute('data-cell-state'), 'outdated', 'alpha-audit CX 状态为 outdated')
  assert.equal(cellBtn('skill:alpha-audit', 'agy').getAttribute('data-cell-state'), 'shared', 'alpha-audit AGY 经 agents 共享位状态为 shared')
  assert.equal(cellBtn('skill:alpha-audit', 'opencode').getAttribute('data-cell-state'), 'shared', 'alpha-audit OC 经 agents 共享位状态为 shared')
  assert.equal(cellBtn('skill:alpha-audit', 'dsh').getAttribute('data-cell-state'), 'shared', 'alpha-audit DSH 经 agents 共享位状态为 shared')

  assert.equal(cellBtn('mcp:filesystem', 'agy').getAttribute('data-cell-state'), 'session', 'MCP AGY 状态为 session 仅会话注入')
  assert.equal(cellBtn('mcp:filesystem', 'dsh').getAttribute('data-cell-state'), 'session', 'MCP DSH stdio 状态为 session')
  assert.equal(cellBtn('mcp:filesystem', 'dsh').disabled, false, 'MCP DSH stdio 按钮可用')
  assert.equal(cellBtn('mcp:linear-remote', 'codex').getAttribute('data-cell-state'), 'none', 'http 类型 MCP 在 Codex 状态为 none 不支持')
  assert.equal(cellBtn('mcp:linear-remote', 'opencode').getAttribute('data-cell-state'), 'synced', 'MCP 在 OpenCode 状态为 synced')

  const opsLog = []
  api.skills.install = async (name, targetId) => {
    opsLog.push(`skill:install:${name}:${targetId}`)
    skillStates[name] = { ...(skillStates[name] ?? {}), [targetId]: 'in-sync' }
    return { ok: true }
  }
  api.skills.uninstall = async (name, targetId) => {
    opsLog.push(`skill:uninstall:${name}:${targetId}`)
    skillStates[name] = { ...(skillStates[name] ?? {}), [targetId]: 'missing' }
    return { ok: true }
  }
  api.mcp.install = async (name, targetId) => {
    opsLog.push(`mcp:install:${name}:${targetId}`)
    mcpStates[name] = { ...(mcpStates[name] ?? {}), [targetId]: 'in-sync' }
    return { ok: true }
  }
  api.mcp.uninstall = async (name, targetId) => {
    opsLog.push(`mcp:uninstall:${name}:${targetId}`)
    mcpStates[name] = { ...(mcpStates[name] ?? {}), [targetId]: 'missing' }
    return { ok: true }
  }

  // 点击 ZC 安装 alpha-audit
  await click(cellBtn('skill:alpha-audit', 'zcode'), '安装 alpha-audit 到 zcode')
  await settle()
  assert(opsLog.includes('skill:install:alpha-audit:zcode'), '点 missing 触发 skills.install')
  assert.equal(cellBtn('skill:alpha-audit', 'zcode').getAttribute('data-cell-state'), 'synced', '安装后立即变为 synced')

  // 点击 AGY 卸载 agents 共享位
  await click(cellBtn('skill:alpha-audit', 'agy'), '卸载 alpha-audit 的 agents 共享位')
  await settle()
  assert(opsLog.includes('skill:uninstall:alpha-audit:agents'), '点 shared 触发 skills.uninstall(agents)')
  assert.equal(cellBtn('skill:alpha-audit', 'dsh').getAttribute('data-cell-state'), 'missing', '卸载 agents 后 AGY/OC/DSH 同步回落 missing')

  // 点击 DSH 重新安装 agents 共享位
  await click(cellBtn('skill:alpha-audit', 'dsh'), '同步 alpha-audit 到 agents 共享位')
  await settle()
  assert(opsLog.includes('skill:install:alpha-audit:agents'), '点共享 CLI 的 missing 触发 skills.install(agents)')
  assert.equal(cellBtn('skill:alpha-audit', 'agy').getAttribute('data-cell-state'), 'shared', '同步 agents 后现代 CLI 再次显示 shared')

  // 点击 CX 列头批量重同步 outdated（alpha-audit）
  await click(host.querySelector('[data-batch-backend="codex"]'), '点击 CX 列头批量重同步')
  await settle()
  assert(opsLog.includes('skill:install:alpha-audit:codex'), '列头批量重同步修复 outdated 项')
  assert.equal(cellBtn('skill:alpha-audit', 'codex').getAttribute('data-cell-state'), 'synced', '批量重同步后变为 synced')

  // 点击 MCP AGY ◌ 格给出提示
  await click(cellBtn('mcp:filesystem', 'agy'), '点击 MCP AGY ◌ 提示会话注入')
  assert(ui.getState().toasts.some((t) => t.text.includes('会话级')), '点击 ◌ 提示前往最右列绑定 Agent')

  // 点击最右列 Agent 按需挂载 Popover（过滤系统 Agent，保留自定义 Agent）
  await click(host.querySelector('[data-attach-cap="filesystem"]'), '打开 filesystem Agent 挂载 Popover')
  const pop = host.querySelector('[data-attach-popover="filesystem"]')
  assert(pop, '弹出 Agent 按需挂载 Popover')
  assert.equal(pop.textContent.includes('分诊师'), false, '系统内置 Agent（ag_triage）不出现在挂载列表中')
  await click(button('QA 审查员', pop), '勾选 QA 审查员')
  await settle()
  assert(agentsState.find((a) => a.id === 'ag_qa')?.attachedMcpServers?.includes('filesystem'), 'Agent.attachedMcpServers 持久化更新')
  await click(buttonExact('完成', pop), '关闭挂载 Popover')

  /* ------------------------------------------ 4. 筛选胶囊与搜索 */
  console.log('[4] 筛选胶囊 & 关键词搜索')
  await click(host.querySelector('[data-cap-filter="mcp"]'), '筛选工具 MCP')
  assert.equal(matrixRows().length, 2, 'MCP 筛选只保留 2 行 MCP')
  await click(host.querySelector('[data-cap-filter="outdated"]'), '筛选有差异需同步')
  assert.equal(matrixRows().length, 1, '只剩 filesystem（zcode outdated）')
  await click(host.querySelector('[data-cap-filter="all"]'), '切回全部')
  await setInput(host.querySelector('.ch-omni-search input'), 'linear')
  assert.equal(matrixRows().length, 1, '搜索 linear 只命中 linear-remote')
  await setInput(host.querySelector('.ch-omni-search input'), '')
  assert.equal(matrixRows().length, 4, '清空搜索恢复全部 4 行')

  /* ------------------------------------------ 5. 在线发现（skills.sh + 我的扩展源） */
  console.log('[5] 在线发现（skills.sh + 我的扩展源）')
  const discoverCalls = []
  api.skills.searchOnline = async (q) => {
    discoverCalls.push(`search:${q}`)
    return {
      total: 1,
      entries: [{ skillId: 'react-perf', owner: 'vercel-labs', repo: 'agent-skills', description: 'React 渲染优化规范', installs: 48200 }]
    }
  }
  api.skills.openExternal = async (url) => { discoverCalls.push(`ext:${url}`) }
  api.skills.installOnline = async (entry) => {
    discoverCalls.push(`installOnline:${entry.skillId}`)
    skillList = [...skillList, { name: entry.skillId, description: 'React 渲染优化规范', dir: `C:\\Shared\\skills\\${entry.skillId}`, files: ['SKILL.md'], updatedAt: Date.now(), bodyBytes: 18 }]
    return { name: entry.skillId }
  }
  api.sources.listSkills = async () => ({
    groups: [{
      source: { id: 'anthropic', name: 'Anthropic 官方源', ref: 'https://github.com/anthropics/skills', kind: 'git' },
      skills: [{ kind: 'skill', name: 'docx-redline', path: 'skills/docx-redline', description: 'Word 修订编辑技能' }]
    }]
  })
  api.sources.importSkill = async (id, relPath) => {
    discoverCalls.push(`importSource:${id}:${relPath}`)
    skillList = [...skillList, { name: 'docx-redline', description: 'Word 修订编辑技能', dir: 'C:\\Shared\\skills\\docx-redline', files: ['SKILL.md'], updatedAt: Date.now(), bodyBytes: 22 }]
    return { name: 'docx-redline' }
  }

  await click(button('在线发现'), '展开在线发现面板')
  await settle()
  const discBox = host.querySelector('[data-online-discover]')
  assert(discBox, '在线发现面板已展开')
  assert(discBox.textContent.includes('react-perf') && discBox.textContent.includes('48.2k'), 'skills.sh 条目与安装数已渲染')
  assert(discBox.textContent.includes('docx-redline'), '我的扩展源条目已渲染')

  await click(button('README', discBox), '打开 skills.sh README 外链')
  assert(discoverCalls.includes('ext:https://github.com/vercel-labs/agent-skills'), 'README 调用 skills.openExternal')

  await click(button('一键入库', discBox), '从 skills.sh 一键入库')
  await settle()
  assert(discoverCalls.includes('installOnline:react-perf'), '一键入库调用 skills.installOnline')
  assert.equal(matrixRows().length, 5, '入库后矩阵实时增加 react-perf')

  await click(buttonExact('导入', discBox), '从我的扩展源导入技能')
  await settle()
  assert(discoverCalls.includes('importSource:anthropic:skills/docx-redline'), '导入调用 sources.importSkill')
  assert.equal(matrixRows().length, 6, '导入后矩阵实时增加 docx-redline')

  /* ------------------------------------------ 6. 扫描本机 CLI 纳管抽屉 */
  console.log('[6] 扫描本机 CLI 反向纳管')
  let importedLocalPayload = null
  api.sources.importLocal = async (items) => {
    importedLocalPayload = items
    skillList = [...skillList, { name: 'rust-audit', description: 'Rust 安全扫描', dir: 'C:\\Shared\\skills\\rust-audit', files: ['SKILL.md'], updatedAt: Date.now(), bodyBytes: 19 }]
    mcpList = [...mcpList, { name: 'postgres-ro', description: '只读 PG', file: 'C:\\Shared\\mcp\\postgres-ro.mcp.json', transport: { type: 'stdio', command: 'npx', args: ['-y', 'pg-mcp'] }, updatedAt: Date.now() }]
    return { imported: [{ kind: 'skill', name: 'rust-audit' }, { kind: 'mcp', name: 'postgres-ro' }], skipped: [], errors: [] }
  }

  await click(button('扫描本机 CLI 纳管'), '打开扫描纳管抽屉')
  await settle()
  const scanDrawer = host.querySelector('[data-scan-drawer]')
  assert(scanDrawer, '扫描纳管抽屉已打开')
  assert(scanDrawer.textContent.includes('rust-audit') && scanDrawer.textContent.includes('postgres-ro'), '列出未纳管技能与 MCP')
  assert(scanDrawer.textContent.includes('已纳管'), '已在共享库项目标为已纳管')
  await click(button('一键纳管选中项 (2)', scanDrawer), '提交批量纳管')
  await settle()
  assert.equal(importedLocalPayload?.length, 2, 'importLocal 收到 2 项选中未纳管资产')
  assert.equal(host.querySelector('[data-scan-drawer]'), null, '纳管全部成功后抽屉关闭')
  assert.equal(matrixRows().length, 8, '纳管后矩阵刷新到 8 行')

  /* ------------------------------------------ 7. 右侧源码/配置抽屉 + MCP 探测 + JSON 导入 */
  console.log('[7] 右侧源码抽屉 / MCP 探测 / 删除确认 / MCP JSON 导入')
  api.skills.get = async (name) => ({ name, description: '审计描述', body: '# Audit\n正文', files: ['SKILL.md', 'checklist.md'] })
  let savedSkillCall = null
  api.skills.save = async (name, input) => {
    savedSkillCall = { name, input }
    return { name, description: input.description, dir: `C:\\Shared\\skills\\${name}`, files: ['SKILL.md', 'checklist.md'], updatedAt: Date.now(), bodyBytes: input.body.length }
  }
  api.skills.delete = async (name) => {
    skillList = skillList.filter((s) => s.name !== name)
    return { ok: true }
  }

  await click(host.querySelector('[data-inspect-cap="skill:alpha-audit"]'), '点击技能名打开右侧源码抽屉')
  await settle()
  let inspector = host.querySelector('[data-inspector-drawer]')
  assert(inspector && inspector.textContent.includes('checklist.md'), '技能抽屉展示 SKILL.md 与附加文件')
  await setInput(inspector.querySelector('textarea'), '# Audit\n更新后的正文')
  await click(button('保存改动', inspector), '保存技能修改')
  await settle()
  assert.equal(savedSkillCall?.name, 'alpha-audit', 'skills.save 保存成功')
  assert(savedSkillCall?.input.body.includes('更新后的正文'), 'skills.save 提交了更新正文')

  await click(button('删除', inspector), '点击删除技能')
  await settle()
  const delConfirm = button('删除', confirmHost)
  assert(delConfirm, 'ConfirmHost 弹出危险删除确认')
  await click(delConfirm, '确认删除技能')
  await settle()
  assert.equal(host.querySelector('[data-inspector-drawer]'), null, '删除后抽屉关闭')
  assert.equal(matrixRows().length, 7, '删除后矩阵少 1 行')

  // MCP 抽屉 + 连通性探测
  api.mcp.probe = async (name) => ({ ok: true, latencyMs: 128, detail: `${name} stdio 握手成功`, tools: ['read_file', 'list_dir'] })
  await click(host.querySelector('[data-inspect-cap="mcp:filesystem"]'), '点击 MCP 名打开抽屉')
  await settle()
  inspector = host.querySelector('[data-inspector-drawer]')
  assert(inspector, 'MCP 抽屉已打开')
  await click(inspector.querySelector('[data-mcp-probe-btn]'), '点击探测连通性')
  await settle()
  const probeBox = inspector.querySelector('[data-mcp-probe-result]')
  assert(probeBox && probeBox.textContent.includes('128ms') && probeBox.textContent.includes('read_file'), '探测结果展示延迟与暴露工具列表')
  await click(inspector.querySelector('[aria-label="关闭抽屉"]'), '关闭 MCP 抽屉')

  // 添加能力菜单 → 粘贴 MCP JSON 导入
  api.mcp.importJson = async () => {
    mcpList = [...mcpList, { name: 'sqlite-local', description: 'SQLite', file: 'C:\\Shared\\mcp\\sqlite-local.mcp.json', transport: { type: 'stdio', command: 'uvx', args: ['mcp-server-sqlite'] }, updatedAt: Date.now() }]
    return { imported: [mcpList[mcpList.length - 1]], errors: [] }
  }
  await click(button('添加能力'), '打开添加能力菜单')
  await click(button('粘贴 MCP JSON 片段导入'), '选择粘贴 MCP JSON 导入')
  const jsonModal = host.querySelector('[data-mcp-json-modal]')
  assert(jsonModal, '打开 MCP JSON 导入模态窗')
  await setInput(jsonModal.querySelector('textarea'), '{"mcpServers":{"sqlite-local":{"command":"uvx","args":["mcp-server-sqlite"]}}}')
  await click(button('解析并导入', jsonModal), '提交 MCP JSON 导入')
  await settle()
  assert.equal(host.querySelector('[data-mcp-json-modal]'), null, 'JSON 导入成功后关闭弹窗')
  assert.equal(matrixRows().length, 8, 'JSON 导入后矩阵新增 sqlite-local')

  /* ------------------------------------------ 8. 扩展源抽屉 */
  console.log('[8] 扩展源独立抽屉')
  api.sources.catalog = async () => ({ entries: [{ id: 'anthropic', name: 'Anthropic Official', repo: 'https://github.com/anthropics/skills', category: 'skills', description: '官方精选技能' }] })
  await click(button('扩展源'), '点击页头扩展源按钮')
  await settle()
  const srcDrawer = host.querySelector('[data-sources-drawer]')
  assert(srcDrawer && srcDrawer.textContent.includes('Anthropic Official'), '扩展源抽屉渲染精选目录与已添加源')
  await click(srcDrawer.querySelector('[aria-label="关闭抽屉"]'), '关闭扩展源抽屉')

  /* ------------------------------------------ 9. CLI 高级管理 · Hooks / 插件抽屉 */
  console.log('[9] CLI 高级管理抽屉（Hooks 读状态/预设快填 + Plugins 盘点/市场）')
  api.hooks.list = async () => { throw new Error('hooks dir unavailable') }
  api.hooks.targets = async () => ({ targets: [], states: {} })
  api.plugins.inventory = async () => { throw new Error('inventory unavailable') }

  await click(button('CLI 高级管理 · Hooks / 插件'), '打开 CLI 高级管理抽屉')
  await settle()
  const advDrawer = host.querySelector('[data-cli-advanced-drawer]')
  assert(advDrawer, 'CLI 高级管理抽屉已打开')
  assert(advDrawer.textContent.includes('适用范围明示'), '抽屉顶部明示 Hooks 与插件适用 CLI 范围')
  assert(advDrawer.textContent.includes('Hook 资产读取失败'), 'Hooks 首次失败呈现错误态')

  api.hooks.list = async () => ({ hooks: hookMetas })
  api.hooks.targets = async () => ({ targets: [{ id: 'claude', label: 'Claude Code', hint: '~/.claude/settings.json' }], states: { 'format-on-write': { claude: 'outdated' } } })
  await click(button('重试', advDrawer), '重试读取 Hooks')
  await settle()
  assert(advDrawer.textContent.includes('format-on-write'), 'Hooks 列表已渲染')

  await click(button('新建 Hook', advDrawer), '点击新建 Hook 检验预设快填')
  await click(button('拦截强推', advDrawer), '套用拦截强推预设模板')
  assert.equal(advDrawer.querySelector('input[placeholder="format-on-write"]').value, 'block-force-push', '预设模板快填名称与事件')

  api.hooks.list = async () => { throw new Error('hooks refresh failed') }
  await reloadByDirChange('C:\\Workspace\\Shared-hooks')
  assert(advDrawer.querySelector('[data-stale="hooks"]'), 'Hooks 刷新失败保留旧数据并展示 StaleBanner')

  // 切换到 Plugins tab
  await click(button('插件盘点与装卸', advDrawer), '切换到插件 tab')
  await settle()
  assert(advDrawer.textContent.includes('插件清单读取失败'), 'Plugins 首次失败呈现错误态')
  api.plugins.inventory = async () => ({
    items: [
      { cli: 'claude', kind: 'plugin', name: 'demo', marketplace: 'demo-market', enabled: true, installed: true, version: '1.0.0' },
      { cli: 'codex', kind: 'plugin', name: 'codex-pack' }
    ]
  })
  await click(button('重试', advDrawer), '重试插件盘点')
  await settle()
  assert(advDrawer.textContent.includes('demo@demo-market'), 'Plugins 清单已渲染')
  api.plugins.setEnabled = async () => ({ ok: true })
  api.plugins.inventory = async () => { throw new Error('inventory refresh failed') }
  await click(advDrawer.querySelector('.toggle-control'), '切换插件启用状态')
  await settle()
  assert(advDrawer.querySelector('[data-stale="plugins"]'), 'Plugins 刷新失败保留旧数据并展示 StaleBanner')

  api.marketplaces.listRegistered = async () => ({ marketplaces: [{ name: 'demo-market', clis: ['claude'], plugins: [{ name: 'demo', description: '示例插件' }] }] })
  await click(button('浏览已注册市场', advDrawer), '展开已注册市场浏览')
  await settle()
  assert(advDrawer.textContent.includes('demo-market'), '已注册市场清单已渲染')
  await click(advDrawer.querySelector('[aria-label="关闭抽屉"]'), '关闭 CLI 高级抽屉')

  /* ------------------------------------------ 10. 目录未知（settings 失败）阻断写入 */
  console.log('[10] 目录未知：settings 读取失败时停用全部写操作并带 [data-ext-writes-blocked]')
  await unmount()
  api.settings.get = async () => { throw new Error('settings unavailable') }
  api.settings.onUpdated = () => () => {}
  api.skills.list = async () => ({ root: 'C:\\Workspace\\Shared', skills: baseSkills })
  api.skills.targets = async () => ({ targets: baseSkillTargets, states: { 'alpha-audit': { claude: 'in-sync' } } })
  api.mcp.list = async () => ({ servers: baseServers })
  api.mcp.targets = async () => ({ targets: baseMcpTargets, states: {} })
  api.agents.list = async () => baseAgents
  await mount()
  await settle()
  assert.equal(matrixRows().length, 4, '目录未知时只读矩阵仍可渲染')
  assert(host.querySelector('[data-ext-writes-blocked]'), '渲染 [data-ext-writes-blocked] 阻断说明')
  assert.equal(button('添加能力').disabled, true, '目录未知时添加能力按钮禁用')
  assert.equal(cellBtn('skill:alpha-audit', 'claude').disabled, true, '目录未知时矩阵写入格禁用')
  assert.equal(host.querySelector('[data-batch-backend="claude"]').disabled, true, '目录未知时列头批量同步禁用')
  assert.equal(host.querySelector('[data-attach-cap="filesystem"]').disabled, true, '目录未知时 Agent 挂载禁用')
  console.log('PASS 目录未知：只读可用、全部写操作被阻断且有 [data-ext-writes-blocked] 说明')
} finally {
  if (host.hasChildNodes()) await act(async () => reactRoot.render(null))
  process.off('unhandledRejection', onUnhandled)
  dom.window.close()
}

assert.deepEqual(unhandled, [], '没有任何未处理的 Promise rejection')
console.log('UI EXTENSIONS SMOKE PASSED')

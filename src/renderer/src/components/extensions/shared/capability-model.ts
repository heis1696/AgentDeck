/**
 * Capability Hub v2 纯模型层：6 后端定义、矩阵单元格状态解析、语义符号与过滤逻辑。
 * 本文件仅依赖 shared/ 类型与纯函数，不引入任何 UI 组件，确保域间零导入环。
 */
import { BACKEND_CAPABILITIES } from '../../../../../shared/backend-capabilities'
import type { AgentInfo } from '../../../api'
import type { McpMeta, McpTarget, McpTransport } from '../../../../../shared/extensions'
import type { SkillMeta, SkillTarget, SyncState } from '../../../../../shared/skills'
import { isSystemAgent } from '../../../../../shared/triage'

export type MatrixBackendId = 'claude' | 'zcode' | 'codex' | 'agy' | 'opencode' | 'dsh' | 'pi' | 'workbuddy'

export interface MatrixBackendDef {
  id: MatrixBackendId
  short: 'CC' | 'ZC' | 'CX' | 'AGY' | 'OC' | 'DSH' | 'PI' | 'WB'
  label: string
  /** 是否经由 ~/.agents/skills 跨工具共享位消费技能 */
  usesSharedAgentsSkills: boolean
  /** 是否支持 AgentDeck 会话级零污染 MCP 注入 */
  supportsSessionMcp: boolean
}

export const MATRIX_BACKENDS: readonly MatrixBackendDef[] = [
  { id: 'claude', short: 'CC', label: 'Claude Code', usesSharedAgentsSkills: false, supportsSessionMcp: BACKEND_CAPABILITIES.claude.sessionMcp },
  { id: 'zcode', short: 'ZC', label: 'ZCode', usesSharedAgentsSkills: false, supportsSessionMcp: BACKEND_CAPABILITIES.zcode.sessionMcp },
  { id: 'codex', short: 'CX', label: 'Codex', usesSharedAgentsSkills: false, supportsSessionMcp: BACKEND_CAPABILITIES.codex.sessionMcp },
  { id: 'agy', short: 'AGY', label: 'Antigravity', usesSharedAgentsSkills: true, supportsSessionMcp: BACKEND_CAPABILITIES.agy.sessionMcp },
  { id: 'opencode', short: 'OC', label: 'OpenCode', usesSharedAgentsSkills: true, supportsSessionMcp: BACKEND_CAPABILITIES.opencode.sessionMcp },
  { id: 'dsh', short: 'DSH', label: 'DeepSeek Harness', usesSharedAgentsSkills: true, supportsSessionMcp: BACKEND_CAPABILITIES.dsh.sessionMcp },
  { id: 'pi', short: 'PI', label: 'Pi Agent', usesSharedAgentsSkills: true, supportsSessionMcp: BACKEND_CAPABILITIES.pi.sessionMcp },
  { id: 'workbuddy', short: 'WB', label: 'WorkBuddy', usesSharedAgentsSkills: true, supportsSessionMcp: BACKEND_CAPABILITIES.workbuddy.sessionMcp }
]

export type CellVisualState = 'synced' | 'missing' | 'outdated' | 'shared' | 'session' | 'none'

export const CELL_GLYPH: Record<CellVisualState, string> = {
  synced: '✓',
  missing: '○',
  outdated: '↻',
  shared: '◈',
  session: '◌',
  none: '—'
}

export interface MatrixCellInfo {
  visualState: CellVisualState
  /** 实际向主进程 install/uninstall 传递的 targetId；null 表示不可直接全局安装/卸载 */
  targetId: string | null
  syncState?: SyncState
  tooltip: string
}

export type CapabilityKind = 'skill' | 'mcp'
export type CapabilityFilter = 'all' | 'skill' | 'mcp' | 'outdated' | 'attached'

export interface CapabilityRow {
  key: string
  kind: CapabilityKind
  name: string
  description: string
  subtitle: string
  skill?: SkillMeta
  mcp?: McpMeta
  cells: Record<MatrixBackendId, MatrixCellInfo>
  hasOutdated: boolean
  attachedAgents: AgentInfo[]
}

export type TargetStateMap = Record<string, Record<string, SyncState>>

export function formatMcpTransportHint(transport: McpTransport): string {
  if (transport.type === 'stdio') {
    const args = transport.args?.length ? ` ${transport.args.join(' ')}` : ''
    return `stdio · ${transport.command}${args}`
  }
  return `${transport.type} · ${transport.url}`
}

export function resolveSkillCell(
  skillName: string,
  backend: MatrixBackendDef,
  skillTargets: readonly SkillTarget[],
  skillStates: TargetStateMap,
  targetsLoaded: boolean
): MatrixCellInfo {
  if (!targetsLoaded) {
    return { visualState: 'none', targetId: null, tooltip: '目标同步状态未就绪，请重试读取' }
  }
  const targetIds = new Set(skillTargets.map((t) => t.id))
  const rowStates = skillStates[skillName] ?? {}
  const directAvailable = targetIds.has(backend.id)
  const directState = directAvailable ? (rowStates[backend.id] ?? 'missing') : undefined
  const agentsAvailable = targetIds.has('agents')
  const agentsState = agentsAvailable ? (rowStates.agents ?? 'missing') : undefined

  if (directAvailable && directState === 'in-sync') {
    return { visualState: 'synced', targetId: backend.id, syncState: 'in-sync', tooltip: '已同步到此 CLI（点击卸载）' }
  }
  if (directAvailable && directState === 'outdated') {
    return { visualState: 'outdated', targetId: backend.id, syncState: 'outdated', tooltip: '本地副本与共享库有差异（点击重同步）' }
  }
  if (backend.usesSharedAgentsSkills && agentsAvailable) {
    if (agentsState === 'in-sync') {
      return {
        visualState: 'shared',
        targetId: 'agents',
        syncState: 'in-sync',
        tooltip: '经 ~/.agents/skills 跨工具共享位生效（点击取消共享位同步）'
      }
    }
    if (agentsState === 'outdated') {
      return {
        visualState: 'outdated',
        targetId: 'agents',
        syncState: 'outdated',
        tooltip: '~/.agents/skills 共享位有差异（点击重同步）'
      }
    }
    const chosenTarget = directAvailable ? backend.id : 'agents'
    return {
      visualState: 'missing',
      targetId: chosenTarget,
      syncState: 'missing',
      tooltip: chosenTarget === 'agents' ? '未安装（点击同步到 ~/.agents/skills 共享位）' : '未安装（点击一键同步）'
    }
  }
  if (directAvailable) {
    return { visualState: 'missing', targetId: backend.id, syncState: 'missing', tooltip: '未安装（点击一键同步）' }
  }
  return { visualState: 'none', targetId: null, tooltip: '当前未配置该后端的技能同步目标' }
}

export function resolveMcpCell(
  server: McpMeta,
  backend: MatrixBackendDef,
  mcpTargets: readonly McpTarget[],
  mcpStates: TargetStateMap,
  targetsLoaded: boolean
): MatrixCellInfo {
  if (backend.id === 'agy' || backend.id === 'pi' || backend.id === 'workbuddy') {
    return {
      visualState: 'session',
      targetId: null,
      tooltip: `${backend.label} 仅支持会话级零污染注入（点击前往最右列绑定 Agent）`
    }
  }
  if (backend.id === 'dsh') {
    if (!backend.supportsSessionMcp) {
      return { visualState: 'none', targetId: null, tooltip: 'DSH 暂不支持全局或会话级 MCP 装配' }
    }
    if (server.transport.type === 'sse') {
      return { visualState: 'none', targetId: null, tooltip: 'DeepSeek Harness 仅支持 stdio 与 http 类型 MCP（暂不支持 sse）' }
    }
    return {
      visualState: 'session',
      targetId: null,
      tooltip: `${backend.label} 仅支持会话级零污染注入（点击前往最右列绑定 Agent）`
    }
  }
  if (!targetsLoaded) {
    return { visualState: 'none', targetId: null, tooltip: 'MCP 目标同步状态未就绪，请重试读取' }
  }
  const targetIds = new Set(mcpTargets.map((t) => t.id))
  if (!targetIds.has(backend.id)) {
    return {
      visualState: 'none',
      targetId: null,
      tooltip: backend.id === 'opencode' ? '当前运行环境未启用 OpenCode 全局 MCP 目标' : '该后端暂不支持全局 MCP 安装'
    }
  }
  const rawState = mcpStates[server.name]?.[backend.id]
  if (backend.id === 'codex' && server.transport.type !== 'stdio' && (!rawState || rawState === 'missing')) {
    return { visualState: 'none', targetId: null, tooltip: `Codex 仅支持 stdio 类型 MCP（当前为 ${server.transport.type}）` }
  }
  const syncState: SyncState = rawState ?? 'missing'
  if (syncState === 'in-sync') {
    return { visualState: 'synced', targetId: backend.id, syncState, tooltip: '已同步到此 CLI（点击卸载）' }
  }
  if (syncState === 'outdated') {
    return { visualState: 'outdated', targetId: backend.id, syncState, tooltip: '本地配置与共享库有差异（点击重同步）' }
  }
  return { visualState: 'missing', targetId: backend.id, syncState, tooltip: '未安装（点击一键同步）' }
}

export function buildCapabilityRows(params: {
  skills: readonly SkillMeta[]
  servers: readonly McpMeta[]
  skillTargets: readonly SkillTarget[]
  skillStates: TargetStateMap
  skillTargetsLoaded: boolean
  mcpTargets: readonly McpTarget[]
  mcpStates: TargetStateMap
  mcpTargetsLoaded: boolean
  agents: readonly AgentInfo[]
}): CapabilityRow[] {
  const assignableAgents = params.agents.filter((agent) => !isSystemAgent(agent))
  const skillRows: CapabilityRow[] = params.skills.map((skill) => {
    const cells = {} as Record<MatrixBackendId, MatrixCellInfo>
    let hasOutdated = false
    for (const backend of MATRIX_BACKENDS) {
      const cell = resolveSkillCell(skill.name, backend, params.skillTargets, params.skillStates, params.skillTargetsLoaded)
      cells[backend.id] = cell
      if (cell.visualState === 'outdated') hasOutdated = true
    }
    return {
      key: `skill:${skill.name}`,
      kind: 'skill',
      name: skill.name,
      description: skill.description,
      subtitle: skill.description.trim() || `SKILL.md · ${skill.files.length} 个文件`,
      skill,
      cells,
      hasOutdated,
      attachedAgents: []
    }
  })

  const mcpRows: CapabilityRow[] = params.servers.map((server) => {
    const cells = {} as Record<MatrixBackendId, MatrixCellInfo>
    let hasOutdated = false
    for (const backend of MATRIX_BACKENDS) {
      const cell = resolveMcpCell(server, backend, params.mcpTargets, params.mcpStates, params.mcpTargetsLoaded)
      cells[backend.id] = cell
      if (cell.visualState === 'outdated') hasOutdated = true
    }
    const attachedAgents = assignableAgents.filter((agent) => agent.attachedMcpServers?.includes(server.name))
    const subtitle = server.description.trim()
      ? `${server.transport.type} · ${server.description.trim()}`
      : formatMcpTransportHint(server.transport)
    return {
      key: `mcp:${server.name}`,
      kind: 'mcp',
      name: server.name,
      description: server.description,
      subtitle,
      mcp: server,
      cells,
      hasOutdated,
      attachedAgents
    }
  })

  return [...skillRows, ...mcpRows]
}

export function filterCapabilityRows(rows: readonly CapabilityRow[], filter: CapabilityFilter, query: string): CapabilityRow[] {
  const q = query.trim().toLowerCase()
  return rows.filter((row) => {
    if (filter === 'skill' && row.kind !== 'skill') return false
    if (filter === 'mcp' && row.kind !== 'mcp') return false
    if (filter === 'outdated' && !row.hasOutdated) return false
    if (filter === 'attached' && row.attachedAgents.length === 0) return false
    if (q) {
      const hay = `${row.name} ${row.description} ${row.subtitle}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
}

export function formatInstallCount(count?: number): string {
  if (count == null || !Number.isFinite(count) || count <= 0) return ''
  if (count >= 1000) return `${(count / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(count)
}

// Agent 全量配置包：序列化、解析与合并（纯函数；文件对话框、备份与落盘由 IPC 层负责，便于 smoke）。
// 安全边界：逐字段白名单输出，预设的 apiKey / baseURL 永不进包。
import { normalizeAgent, normalizeAgents, type Agent } from './agents'
import { MAX_AGENT_GROUPS, normalizeAgentGroups, type AgentGroup } from './agent-groups'
import { AGENT_BUNDLE_KIND, AGENT_BUNDLE_VERSION, type AgentBundlePreview } from '../shared/agent-bundle'
import { isPredictionAgent, PREDICTION_AGENT_ID } from '../shared/composer-prediction'

/** 与 parseAgents 的 IPC 上限一致：超出后界面将无法再保存 */
const MAX_AGENTS = 100

interface PresetRef { id: string; name: string }

export interface AgentBundle {
  exportedAt?: number
  agents: Agent[]
  groups: AgentGroup[]
  /** 被引用预设的 id → 名称 */
  presetNames: Record<string, string>
  skipped: number
}

export interface AgentBundleMerge {
  agents: Agent[]
  groups: AgentGroup[]
  preview: Omit<AgentBundlePreview, 'fileName'>
}

export function serializeAgentBundle(
  agents: readonly Agent[],
  groups: readonly AgentGroup[],
  presets: readonly PresetRef[],
  appVersion: string,
  now = Date.now()
): string {
  const portableAgents = normalizeAgents([...agents]).filter((agent) => !isPredictionAgent(agent))
  const used = new Set(portableAgents.map((agent) => agent.presetId).filter(Boolean))
  const presetNames = Object.fromEntries(presets.filter((preset) => used.has(preset.id)).map((preset) => [preset.id, preset.name]))
  return `${JSON.stringify({
    kind: AGENT_BUNDLE_KIND,
    version: AGENT_BUNDLE_VERSION,
    appVersion,
    exportedAt: now,
    agents: portableAgents,
    groups: normalizeAgentGroups([...groups]),
    presetNames
  }, null, 2)}\n`
}

export function parseAgentBundle(raw: string): { ok: true; bundle: AgentBundle } | { ok: false; error: string } {
  let data: Record<string, unknown>
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ''))
  } catch {
    return { ok: false, error: '文件不是合法的 JSON' }
  }
  if (!data || typeof data !== 'object' || data.kind !== AGENT_BUNDLE_KIND || !Array.isArray(data.agents)) {
    return { ok: false, error: '不是 AgentDeck 的 Agent 配置包' }
  }
  if (typeof data.version !== 'number' || data.version > AGENT_BUNDLE_VERSION) {
    return { ok: false, error: '配置包来自更新的版本，请先升级 AgentDeck' }
  }
  const agents: Agent[] = []
  const ids = new Set<string>()
  for (const value of data.agents) {
    const agent = normalizeAgent(value)
    if (!agent || isPredictionAgent(agent) || ids.has(agent.id)) continue
    ids.add(agent.id)
    agents.push(agent)
  }
  if (!agents.length) return { ok: false, error: '配置包里没有可导入的 Agent' }
  const names = data.presetNames && typeof data.presetNames === 'object' && !Array.isArray(data.presetNames) ? data.presetNames : {}
  return {
    ok: true,
    bundle: {
      ...(typeof data.exportedAt === 'number' && Number.isFinite(data.exportedAt) ? { exportedAt: data.exportedAt } : {}),
      agents,
      groups: normalizeAgentGroups(data.groups),
      presetNames: Object.fromEntries(Object.entries(names).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
      skipped: data.agents.length - agents.length
    }
  }
}

/** 字段顺序由 normalizeAgent 固定；sharedWorkspace=false 与缺省等价 */
function sameAgent(left: Agent, right: Agent): boolean {
  const key = (agent: Agent) => JSON.stringify({ ...normalizeAgent(agent), sharedWorkspace: agent.sharedWorkspace === true })
  return key(left) === key(right)
}

/** 合并到本机：同 ID 覆盖、新 ID 追加、本机独有的保留；分组同 ID 覆盖，仅同名时并入本机分组。 */
export function mergeAgentBundle(
  bundle: AgentBundle,
  local: { agents: readonly Agent[]; groups: readonly AgentGroup[]; presets: readonly PresetRef[] },
  supportsBackend: (backend: string) => boolean = () => true
): { ok: true; merge: AgentBundleMerge } | { ok: false; error: string } {
  const groups = new Map(local.groups.map((group) => [group.id, group]))
  const groupIdByName = new Map(local.groups.map((group) => [group.name.toLowerCase(), group.id]))
  const groupAlias = new Map<string, string>()
  let groupsAdded = 0
  let groupsUpdated = 0
  for (const group of bundle.groups) {
    const current = groups.get(group.id)
    if (current) {
      const next = { ...group, order: current.order, createdAt: current.createdAt }
      if (current.name !== next.name || current.color !== next.color || (current.description ?? '') !== (next.description ?? '')) {
        groups.set(group.id, next)
        groupsUpdated++
      }
      groupAlias.set(group.id, group.id)
      continue
    }
    const sameName = groupIdByName.get(group.name.toLowerCase())
    if (sameName) {
      groupAlias.set(group.id, sameName)
      continue
    }
    groups.set(group.id, { ...group, order: local.groups.length + groupsAdded })
    groupAlias.set(group.id, group.id)
    groupsAdded++
  }
  if (groups.size > MAX_AGENT_GROUPS) return { ok: false, error: `导入后分组超过 ${MAX_AGENT_GROUPS} 个，请先清理分组` }

  const presetIds = new Set(local.presets.map((preset) => preset.id))
  const resolvePreset = (id: string): string | undefined => {
    if (presetIds.has(id)) return id
    const name = bundle.presetNames[id]?.trim().toLowerCase()
    const matches = name ? local.presets.filter((preset) => preset.name.trim().toLowerCase() === name) : []
    return matches.length === 1 ? matches[0].id : undefined
  }

  const merged = new Map(local.agents.map((agent) => [agent.id, agent]))
  const added: string[] = []
  const updated: string[] = []
  const presetMissing: string[] = []
  let unchanged = 0
  let skipped = bundle.skipped
  for (const source of bundle.agents) {
    if (isPredictionAgent(source) || !supportsBackend(source.backend)) {
      skipped++
      continue
    }
    const agent: Agent = { ...source }
    if (agent.presetId) {
      const presetId = resolvePreset(agent.presetId)
      if (presetId) agent.presetId = presetId
      else {
        delete agent.presetId
        presetMissing.push(agent.name)
      }
    }
    if (agent.groupId) {
      const groupId = groupAlias.get(agent.groupId)
      if (groupId) agent.groupId = groupId
      else delete agent.groupId
    }
    const current = merged.get(agent.id)
    if (!current) added.push(agent.name)
    else if (sameAgent(current, agent)) {
      unchanged++
      continue
    } else updated.push(agent.name)
    merged.set(agent.id, agent)
  }
  if (merged.size - Number(merged.has(PREDICTION_AGENT_ID)) > MAX_AGENTS) {
    return { ok: false, error: `导入后 Agent 超过 ${MAX_AGENTS} 个，请先清理` }
  }
  return {
    ok: true,
    merge: {
      agents: normalizeAgents([...merged.values()]),
      groups: normalizeAgentGroups([...groups.values()]),
      preview: {
        ...(bundle.exportedAt !== undefined ? { exportedAt: bundle.exportedAt } : {}),
        added,
        updated,
        unchanged,
        kept: local.agents.length - updated.length - unchanged,
        groupsAdded,
        groupsUpdated,
        presetMissing,
        skipped
      }
    }
  }
}

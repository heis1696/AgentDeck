// Agent 身份层：Multica 式"agent 即队友"
// Agent = 名字 + 后端 + 可选模型/说明；任务可指定 agent；领队可跨 agent 派工
import fs from 'node:fs'
import path from 'node:path'
import { app } from 'electron'
import { atomicWriteJson, preserveUnreadableFile } from './persistence'
import { AGENT_THINKING_VALUES, BACKEND_IDS, CONCURRENCY_MAX, type AgentThinking, type BackendId } from '../shared/types'
import { isThinkingProtocolId } from '../shared/thinking'
import { FORGE_AGENT_ID } from '../shared/forge'
import { GIT_AGENT_ID } from '../shared/git-ui'
import { isPredictionAgent, PREDICTION_AGENT_ID } from '../shared/composer-prediction'
import { sharedPathKey } from '../shared/path-key'
import { hasGlobalReplacement, resolveSubordinateIds } from '../shared/team-evolution'
import { isSystemAgent, TRIAGE_AGENT_ID } from '../shared/triage'
import { LEAD_PERSONA, CLAUDE_PERSONA, CODEX_PERSONA, OPENCODE_PERSONA, DSH_PERSONA, AGY_PERSONA, PI_PERSONA, WORKBUDDY_PERSONA } from './prompts/personas'

export interface Agent {
  id: string
  name: string
  maxConcurrentTasks?: number
  /** 后端 id: zcode | claude | codex | opencode | dsh | agy | pi | workbuddy */
  backend: string
  /** 定位/头衔，如 领队、前端工程师 */
  role?: string
  /** 执行 Agent 的人设，或预测师可选的预测风格补充。 */
  systemPrompt?: string
  /** 可驱使的队员（agent id 列表）——领队运行时可自行派发子任务 */
  subordinates?: string[]
  /** 可咨询的专员（agent id 列表）——1v1 专项讨论、共享只读查码给设计建议 */
  consultants?: string[]
  /** 传给后端的模型（可空 = 后端默认） */
  model?: string
  /** API 预设 id（连接覆盖：baseURL/apiKey 按会话内存注入；可空 = 平台默认连接） */
  presetId?: string
  /** 思考强度档位（5+1 档或 'auto' 动态分诊；可空 = 平台默认）；opencode 不支持，走其配置文件 variants */
  thinking?: AgentThinking
  /** 思考协议（档位词表）：'auto'/可空 = 按后端与模型名自动判断；协议表 id 或 'custom:low,high' 自定义（见 shared/thinking.ts） */
  thinkingProtocol?: string
  /** 只读协作标记：true 时被派单直接共享领队工作区、不建隔离 worktree（审码/咨询类零建树开销） */
  sharedWorkspace?: boolean
  note?: string
  /** 主题色（UI 头像） */
  color: string
  /** 源通用原型 ID（非空表示由领队 Copy 派生的专职队员） */
  derivedFrom?: string
  /** 派生此队员的领队 ID */
  ownerLeaderId?: string
  /** 工作区作用域键列表（空/缺省 = 全局专职；非空 = 仅匹配工作区可见） */
  workspaceKeys?: string[]
  /** 用户锁定标记（true 时领队不可再自动改写或退役） */
  locked?: boolean
  /** 用户停用标记（true 时保留编制但不参与协作：领队看不到、派不到、借不到，也不可被咨询） */
  disabled?: boolean
  /** 领队已停用的通用原型 ID 列表（需存在全局替代者才允许停用） */
  mutedPrototypes?: string[]
  /** 按需会话级挂载的 MCP 服务器名称列表（引用共享目录 mcp/<name>.mcp.json） */
  attachedMcpServers?: string[]
  /** 所属自定义分组 ID（仅执行 Agent 可选；未设或指向已删分组时自动归入「未分组」；系统 Agent 强制剥离） */
  groupId?: string
  /** 公共队员标记：true 时自动进入每位队长的有效队员清单（虚拟合并、去重，不写进各队长 subordinates）；系统 Agent 强制剥离 */
  isPublic?: boolean
  /** 显式队长标记，true 时可自动纳入公共队员；系统 Agent 强制剥离 */
  isLeader?: boolean
}

const BACKEND_SET = new Set<string>(BACKEND_IDS)
const THINKING_SET = new Set<string>(AGENT_THINKING_VALUES)
const DEFAULT_PREDICTION_AGENT = {
  id: PREDICTION_AGENT_ID,
  name: '预测师',
  backend: 'zcode',
  thinking: 'off',
  color: '#8b5cf6',
  role: '对话预测',
  note: '用于「独立预测 Agent」。每次生成一条可编辑建议，使用 API 预设单次请求，不能调用工具。'
} satisfies Agent

/** agent 思考协议设置合法性：'auto'、协议表 id、'custom:…' 自定义（内容宽松收，UI 侧用 parseThinkingLadder 校验） */
function isThinkingProtocolValue(v: unknown): v is string {
  if (typeof v !== 'string') return false
  const trimmed = v.trim()
  if (!trimmed) return false
  if (trimmed === 'auto') return true
  if (trimmed.startsWith('custom:')) return trimmed.length > 'custom:'.length
  return isThinkingProtocolId(trimmed)
}

/** Normalize persisted/user supplied agents before they cross the IPC boundary. */
export function normalizeAgent(value: unknown, fallback?: Agent): Agent | null {
  if (!value || typeof value !== 'object') return fallback ?? null
  const raw = value as Partial<Agent>
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : fallback?.id
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  const backend = typeof raw.backend === 'string' ? raw.backend.trim().toLowerCase() : ''
  if (!id || !name || !BACKEND_SET.has(backend)) return fallback ?? null
  if (isPredictionAgent({ id })) {
    return {
      ...DEFAULT_PREDICTION_AGENT,
      backend,
      ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
      ...(typeof raw.presetId === 'string' && raw.presetId.trim() ? { presetId: raw.presetId.trim() } : {}),
      ...(typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim() ? { systemPrompt: raw.systemPrompt.trim() } : {}),
      thinking: raw.thinking && raw.thinking !== 'auto' && THINKING_SET.has(raw.thinking) ? raw.thinking : 'off'
    }
  }
  const subordinates = Array.isArray(raw.subordinates)
    ? [...new Set(raw.subordinates.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()) && item.trim() !== id).map((item) => item.trim()))]
    : undefined
  const consultants = Array.isArray(raw.consultants)
    ? [...new Set(raw.consultants.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()) && item.trim() !== id).map((item) => item.trim()))]
    : undefined
  const workspaceKeys = Array.isArray(raw.workspaceKeys)
    ? [...new Set(raw.workspaceKeys.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => sharedPathKey(item.trim())).filter(Boolean))]
    : undefined
  const mutedPrototypes = Array.isArray(raw.mutedPrototypes)
    ? [...new Set(raw.mutedPrototypes.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()) && item.trim() !== id).map((item) => item.trim()))]
    : undefined
  const attachedMcpServers = Array.isArray(raw.attachedMcpServers)
    ? [...new Set(raw.attachedMcpServers.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map((item) => item.trim()))]
    : undefined
  const derivedFrom = typeof raw.derivedFrom === 'string' && raw.derivedFrom.trim() && raw.derivedFrom.trim() !== id
    ? raw.derivedFrom.trim()
    : undefined
  const ownerLeaderId = typeof raw.ownerLeaderId === 'string' && raw.ownerLeaderId.trim() && raw.ownerLeaderId.trim() !== id
    ? raw.ownerLeaderId.trim()
    : undefined
  return {
    id,
    name,
    backend: backend as BackendId,
    ...(typeof raw.maxConcurrentTasks === 'number' && Number.isInteger(raw.maxConcurrentTasks) && raw.maxConcurrentTasks >= 1 && raw.maxConcurrentTasks <= CONCURRENCY_MAX ? { maxConcurrentTasks: raw.maxConcurrentTasks } : {}),
    ...(typeof raw.role === 'string' && raw.role.trim() ? { role: raw.role.trim() } : {}),
    ...(typeof raw.systemPrompt === 'string' && raw.systemPrompt.trim() ? { systemPrompt: raw.systemPrompt.trim() } : {}),
    ...(subordinates?.length ? { subordinates } : {}),
    ...(consultants?.length ? { consultants } : {}),
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
    ...(typeof raw.presetId === 'string' && raw.presetId.trim() ? { presetId: raw.presetId.trim() } : {}),
    ...(typeof raw.thinking === 'string' && THINKING_SET.has(raw.thinking) ? { thinking: raw.thinking as AgentThinking } : {}),
    ...(isThinkingProtocolValue(raw.thinkingProtocol) ? { thinkingProtocol: raw.thinkingProtocol.trim() } : {}),
    ...(typeof raw.sharedWorkspace === 'boolean' ? { sharedWorkspace: raw.sharedWorkspace } : {}),
    ...(typeof raw.note === 'string' && raw.note.trim() ? { note: raw.note.trim() } : {}),
    color: typeof raw.color === 'string' && raw.color.trim() ? raw.color.trim() : (fallback?.color ?? '#64748b'),
    ...(derivedFrom ? { derivedFrom } : {}),
    ...(ownerLeaderId ? { ownerLeaderId } : {}),
    ...(workspaceKeys?.length ? { workspaceKeys } : {}),
    ...(raw.locked === true ? { locked: true } : {}),
    ...(raw.disabled === true ? { disabled: true } : {}),
    ...(mutedPrototypes?.length ? { mutedPrototypes } : {}),
    ...(attachedMcpServers?.length ? { attachedMcpServers } : {}),
    ...(typeof raw.groupId === 'string' && raw.groupId.trim() ? { groupId: raw.groupId.trim().slice(0, 64) } : {}),
    ...(raw.isPublic === true ? { isPublic: true } : {}),
    ...(raw.isLeader === true ? { isLeader: true } : {})
  }
}

export function normalizeAgents(values: unknown): Agent[] {
  if (!Array.isArray(values)) return []
  const out: Agent[] = []
  const ids = new Set<string>()
  for (const value of values) {
    const agent = normalizeAgent(value)
    if (!agent || ids.has(agent.id)) continue
    ids.add(agent.id)
    out.push(agent)
  }
  // Remove subordinate/lineage references to deleted agents, system agents, and self references.
  const systemIds = new Set(out.filter(isSystemAgent).map((agent) => agent.id))
  const byId = new Map(out.map((agent) => [agent.id, agent]))
  const resolveRootPrototype = (startId: string | undefined, selfId: string): string | undefined => {
    if (!startId || startId === selfId || !ids.has(startId) || systemIds.has(startId)) return undefined
    let cursor: string | undefined = startId
    const visited = new Set<string>([selfId])
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const node = byId.get(cursor)
      if (!node || systemIds.has(node.id)) return undefined
      if (!node.derivedFrom || node.derivedFrom === cursor || !ids.has(node.derivedFrom) || systemIds.has(node.derivedFrom)) {
        return node.id
      }
      cursor = node.derivedFrom
    }
    return undefined
  }

  const normalized = out.map((agent) => {
    const subs = agent.subordinates?.filter((id) => id !== agent.id && ids.has(id) && !systemIds.has(id))
    const cons = isSystemAgent(agent)
      ? undefined
      : agent.consultants?.filter((id) => id !== agent.id && ids.has(id) && !systemIds.has(id))
    const derivedFrom = isSystemAgent(agent) ? undefined : resolveRootPrototype(agent.derivedFrom, agent.id)
    const ownerLeaderId = derivedFrom && agent.ownerLeaderId && agent.ownerLeaderId !== agent.id && ids.has(agent.ownerLeaderId) && !systemIds.has(agent.ownerLeaderId)
      ? agent.ownerLeaderId
      : undefined
    const next: Agent = { ...agent }
    if (subs?.length) next.subordinates = subs
    else delete next.subordinates
    if (cons?.length) next.consultants = cons
    else delete next.consultants
    if (derivedFrom) next.derivedFrom = derivedFrom
    else delete next.derivedFrom
    if (ownerLeaderId) next.ownerLeaderId = ownerLeaderId
    else delete next.ownerLeaderId
    // 系统内置引擎不参与自定义分组与队伍编制
    if (isSystemAgent(agent)) {
      delete next.groupId
      delete next.isPublic
      delete next.isLeader
    }
    if (!derivedFrom) {
      delete next.workspaceKeys
      delete next.locked
    }
    return next
  })

  // 自动恢复不变量：停用的通用原型必须仍在该领队的有效名单中，且领队名下至少存在 1 个全局替代者；
  // 否则自动取消停用，防止领队删除最后一个全局替代者后失去底座。
  return normalized.map((agent) => {
    if (!agent.mutedPrototypes?.length) return agent
    const subSet = new Set(resolveSubordinateIds(agent, normalized))
    const validMuted = agent.mutedPrototypes.filter(
      (protoId) =>
        subSet.has(protoId)
        && ids.has(protoId)
        && !systemIds.has(protoId)
        && hasGlobalReplacement(agent.id, protoId, normalized)
    )
    if (validMuted.length === agent.mutedPrototypes.length) return agent
    const next: Agent = { ...agent }
    if (validMuted.length) next.mutedPrototypes = validMuted
    else delete next.mutedPrototypes
    return next
  })
}

const file = () => path.join(app.getPath('userData'), 'agents.json')

/** 预置队伍：每个可用后端一个默认队员 */
export function defaultAgents(): Agent[] {
  return [
    { id: 'ag_zcode', name: 'ZetCode', backend: 'zcode', color: '#4f8cff', role: '领队', systemPrompt: LEAD_PERSONA, subordinates: ['ag_claude', 'ag_codex', 'ag_opencode', 'ag_dsh', 'ag_agy', 'ag_pi', 'ag_workbuddy'] },
    { id: 'ag_claude', name: 'Claude', backend: 'claude', color: '#d97757', role: '工程师', systemPrompt: CLAUDE_PERSONA },
    { id: 'ag_codex', name: 'Codex', backend: 'codex', color: '#8b95a5', role: '工程师', systemPrompt: CODEX_PERSONA },
    { id: 'ag_opencode', name: 'OpenCode', backend: 'opencode', color: '#c084fc', role: '工程师', systemPrompt: OPENCODE_PERSONA },
    { id: 'ag_dsh', name: 'DeepSeek', backend: 'dsh', color: '#4d6bfe', role: '分析员', systemPrompt: DSH_PERSONA },
    { id: 'ag_agy', name: 'Antigravity', backend: 'agy', color: '#34a853', role: '工程师', systemPrompt: AGY_PERSONA },
    { id: 'ag_pi', name: 'Pi', backend: 'pi', color: '#14b8a6', role: '工程师', systemPrompt: PI_PERSONA },
    { id: 'ag_workbuddy', name: 'WorkBuddy', backend: 'workbuddy', color: '#2563eb', role: '工程师', systemPrompt: WORKBUDDY_PERSONA },
    // 锻造师：agents:draft 的生成引擎；系统提示词由 agent-crafter 技能提供（agent-forge.ts），故不设 systemPrompt
    { id: FORGE_AGENT_ID, name: '锻造师', backend: 'zcode', color: '#f59e0b', role: '锻造', note: '专职生成其它 Agent——改我的平台/模型即换生成引擎；无需系统提示词（由 agent-crafter 技能提供）' },
    // 分诊师：动态思考强度（auto）的难度评估引擎；规则由 thinking-triage 技能提供（thinking-triage.ts）
    { id: TRIAGE_AGENT_ID, name: '分诊师', backend: 'zcode', thinking: 'off', color: '#06b6d4', role: '分诊', note: '专职评估任务难度并分配思考强度——绑定 API 预设与快模型可走直连（~1 秒），未绑预设自动回退 CLI；无需系统提示词（由 thinking-triage 技能提供）' },
    // Git 助手：内置 Git 工作台 AI Commit Message 等轻量推理引擎（git-ui/ai.ts）
    { id: GIT_AGENT_ID, name: 'Git 助手', backend: 'zcode', thinking: 'off', color: '#10b981', role: 'Git 助手', note: '专职为内置 Git 工作台起草 Commit Message 等轻量推理——绑定 API 预设与快模型可走直连（~1 秒），未绑预设自动回退 CLI；改我的平台/预设/模型即换 Git 助手引擎' },
    { ...DEFAULT_PREDICTION_AGENT }
  ]
}

export function loadAgents(): Agent[] {
  let saved: Agent[] | null = null
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file(), 'utf8'))
    // 合法的空数组也是存档（用户删光了就是删光了，重启不能把预置队员补回来）；
    // 非空但条目全部无效的，按损坏存档处理，回退默认队伍
    if (Array.isArray(raw)) {
      const list = normalizeAgents(raw)
      if (list.length || raw.length === 0) saved = list
    }
  } catch {}
  if (!saved) {
    preserveUnreadableFile(file())
    return defaultAgents()
  }
  // 预置队员的默认配置由 defaultAgents() 充当影子存档（代码内置、不落盘、随版本更新）。
  // 这里不再启动时自动补缺：用户删除预置队员即真实消失，需要时从预置库按需添加或整队重置
  // （agents:defaults / agents:reset-defaults）；按 backend 补缺曾把改过平台的预置队员再补成同 id 两条。
  // 系统 Agent 是功能引擎，按 id 补缺保持始终存在
  const haveIds = new Set(saved.map((a) => a.id))
  const missing = defaultAgents().filter((d) => isSystemAgent(d) && !haveIds.has(d.id))
  const merged = missing.length ? dedupeAgentNames([...saved, ...missing]) : dedupeAgentNames(saved)
  return merged
}

/**
 * 队内重名消解：委派按名字匹配队员（delegate.ts），重名会产生歧义。
 * 同名者（不区分大小写）自动追加 " 2"/"3" 后缀；保存与加载都过一遍。
 */
export function dedupeAgentNames(agents: Agent[]): Agent[] {
  const seen = new Map<string, number>()
  return agents.map((a) => {
    if (isPredictionAgent(a)) return a
    const key = a.name.toLowerCase()
    const n = (seen.get(key) ?? 0) + 1
    seen.set(key, n)
    return n === 1 ? a : { ...a, name: `${a.name} ${n}` }
  })
}

export function saveAgents(agents: Agent[]): Agent[] {
  agents = dedupeAgentNames(normalizeAgents(agents))
  atomicWriteJson(file(), agents)
  return agents
}

export function newAgentId(): string {
  return `ag_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

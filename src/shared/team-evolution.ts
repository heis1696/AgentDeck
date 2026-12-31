/**
 * 团队自进化（审核战绩沉淀、原型 Copy 派生、修订回滚与原型停用）共享契约与纯函数。
 * 纯 TypeScript：严禁 import node:*、electron、main 或 renderer。
 */
import { stripProtocolTags } from './protocol-tags'
import type { AgentThinking } from './types'
import type { ReviewActionMeta } from './dispatch-identity'
import { sharedPathKey } from './path-key'
import { isSystemAgent } from './triage'

export const DEFAULT_MAX_GLOBAL_CLONES = 6
export const DEFAULT_MAX_WORKSPACE_CLONES = 4
export const WORKER_REVIEW_RING_CAP = 30
export const AGENT_REVISION_RING_CAP = 5
export const HIGH_FAIL_WINDOW = 5
export const HIGH_FAIL_THRESHOLD = 3

export const EVOLUTION_NAME_MAX_CHARS = 32
export const EVOLUTION_ROLE_MAX_CHARS = 40
export const EVOLUTION_PROMPT_MAX_CHARS = 4000
export const EVOLUTION_NOTE_MAX_CHARS = 200
export const EVOLUTION_REASON_MAX_CHARS = 200

export type WorkerReviewAction = {
  ts: number
  verdict: 'pass' | 'fail'
  note?: string
} & ReviewActionMeta

export interface WorkerReviewRecord {
  id: string
  ts: number
  leaderId: string
  workerId: string
  workerName: string
  childTaskId: string
  childTitle: string
  workspaceKey?: string
  verdict: 'pass' | 'fail'
  note?: string
  thinking?: string
  isolatedWorktree?: boolean
  /** 同一子单多次审核的动作历史（封顶 8，由第二轮写入侧维护；汇总战绩仍按本主记录计一条） */
  reviewActions?: WorkerReviewAction[]
}

export interface WorkerReviewSummary {
  workerId: string
  total: number
  passed: number
  failed: number
  /** null 表示暂无审核记录 */
  passRate: number | null
  recentFailures: Array<{ ts: number; note: string; childTitle: string; workspaceKey?: string }>
  highFailureAlert: boolean
  lastReviewedAt?: number
}

export interface AgentRevisionSnapshot {
  name: string
  role?: string
  systemPrompt?: string
  note?: string
  thinking?: AgentThinking
  sharedWorkspace?: boolean
  workspaceKeys?: string[]
}

export interface AgentRevisionRecord {
  id: string
  ts: number
  agentId: string
  actor: { kind: 'user' | 'agent'; label: string; taskId?: string }
  reason?: string
  before: AgentRevisionSnapshot
}

export interface TeamEvolutionLimits {
  maxGlobalClonesPerLeader: number
  maxWorkspaceClonesPerLeader: number
}

export interface CloneWorkerInput {
  from: string
  name: string
  role?: string
  systemPrompt: string
  note?: string
  scope: 'global' | 'workspace'
  sharedWorkspace?: boolean
  thinking?: AgentThinking
  reason?: string
}

export interface TuneWorkerInput {
  worker: string
  name?: string
  role?: string
  systemPrompt?: string
  note?: string
  sharedWorkspace?: boolean
  thinking?: AgentThinking
  reason?: string
}

/** 剥离派发/协作 XML 协议标记并限长，防止派生或调优人设夹带提示注入 */
export function sanitizeEvolutionText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return ''
  return stripProtocolTags(raw).trim().slice(0, maxLen)
}

/**
 * 同步归一工作区键：优先取 worktree.repoDir，其次剥离 `.agentdeck-worktrees/*` 段再走 sharedPathKey。
 */
export function deriveWorkspaceKeySync(workdir?: string, repoDir?: string): string {
  const candidate = typeof repoDir === 'string' && repoDir.trim() ? repoDir.trim() : (typeof workdir === 'string' ? workdir.trim() : '')
  if (!candidate) return ''
  const markerIdx = candidate.search(/[\\/]\.agentdeck-worktrees(?:[\\/]|$)/i)
  if (markerIdx > 0) {
    const head = candidate.slice(0, markerIdx)
    return sharedPathKey(/^[A-Za-z]:$/.test(head) ? `${head}/` : head)
  }
  return sharedPathKey(candidate)
}

/**
 * 判定队员当前是否对领队处于活跃可派状态：
 * - 若队员被用户停用（disabled=true），返回 false：即便仍在领队名下，领队也看不到、派不到它；
 * - 若该队员（通用原型）在领队的 mutedPrototypes 中，返回 false；
 * - 若该队员绑定了工作区作用域（workspaceKeys 非空），仅当当前 workspaceKey 命中时返回 true。
 */
/** 队员是否被用户停用：停用成员对所有领队不可见、不可派、不可借、不可咨询 */
export function isAgentDisabled(agent: { disabled?: boolean } | undefined): boolean {
  return agent?.disabled === true
}

export function isSubordinateActiveForLeader(
  leader: { mutedPrototypes?: ReadonlyArray<string> } | undefined,
  sub: { id: string; derivedFrom?: string; workspaceKeys?: ReadonlyArray<string>; disabled?: boolean },
  workspaceKey?: string
): boolean {
  if (isAgentDisabled(sub)) return false
  if (leader?.mutedPrototypes?.includes(sub.id)) return false
  if (sub.workspaceKeys && sub.workspaceKeys.length > 0) {
    if (!workspaceKey) return false
    return sub.workspaceKeys.includes(workspaceKey)
  }
  return true
}

/** 解析队员名单所需的最小 Agent 形状（main / renderer 共用） */
export interface RosterAgentLike {
  id: string
  role?: string
  subordinates?: ReadonlyArray<string>
  mutedPrototypes?: ReadonlyArray<string>
  /** 公共队员标记：true 时自动进入每位队长的有效队员清单（去重），无需逐个队长添加 */
  isPublic?: boolean
  /** 显式队长标记：true 时无需分配专属队员或填写队长头衔即认定为队长，自动纳入所有公共队员 */
  isLeader?: boolean
}

/**
 * 队长判据（咨询名单、咨询受理、会议主持、公共队员并入、运行期队长识别共用这一处）：
 * 显式标记为队长（isLeader=true），或定位含队长/领队字样，或名下已有队员。
 */
export function isLeaderLikeAgent(agent: { role?: string; subordinates?: ReadonlyArray<string>; isLeader?: boolean } | undefined): boolean {
  return agent?.isLeader === true || (!!agent?.role && /队长|领队|captain|leader/i.test(agent.role)) || (agent?.subordinates?.length ?? 0) > 0
}

/**
 * 解析 agent 的有效队员 id 名单：显式 subordinates ∪ 公共队员（isPublic=true），按 Set 去重，显式在前、公共按名册顺序追加。
 * - 仅队长（isLeaderLikeAgent）才并入公共队员；普通单兵/专员保持显式名单，不会因为有人标了公共就凭空变成队长。
 * - 追加公共队员时跳过领队自身和系统内置 Agent；显式名单中的这两类条目由上游 normalizeAgents 剔除。
 * - 停用（disabled）成员照常留在名单里，由 isSubordinateActiveForLeader 统一过滤，与显式队员行为一致。
 * - 公共名单是虚拟合并、不落盘：取消标记仅移除虚拟关系，显式添加的成员仍保留。
 */
export function resolveSubordinateIds(leader: RosterAgentLike | undefined, team: ReadonlyArray<RosterAgentLike>): string[] {
  const explicit = leader?.subordinates ?? []
  if (!leader || !isLeaderLikeAgent(leader)) return [...explicit]
  const ids = new Set<string>(explicit)
  for (const member of team) {
    if (member.id === leader.id || member.isPublic !== true || isSystemAgent(member)) continue
    ids.add(member.id)
  }
  return [...ids]
}

/**
 * 解析队长当前活跃可派的队员对象列表（各运行期读取点的统一入口）：
 * resolveSubordinateIds → 按名册找到对象 → isSubordinateActiveForLeader（停用/停用原型/工作区作用域过滤）。
 * excludeSystemAgents 只影响显式名单中的系统 Agent，公共追加阶段已跳过系统 Agent。
 */
export function resolveActiveSubordinates<T extends RosterAgentLike>(
  leader: T | undefined,
  team: ReadonlyArray<T>,
  workspaceKey?: string,
  opts?: { excludeSystemAgents?: boolean }
): T[] {
  return resolveSubordinateIds(leader, team)
    .map((id) => team.find((a) => a.id === id))
    .filter((a): a is T => !!a && !(opts?.excludeSystemAgents && isSystemAgent(a)) && isSubordinateActiveForLeader(leader, a, workspaceKey))
}

/**
 * 判断领队名下是否拥有至少一个指向该通用原型的「全局」专职派生队员（workspaceKeys 为空）。
 * 仅工作区专属临时分身不算全局替代者，不可据此停用通用原型。
 */
export function hasGlobalReplacement(
  leaderId: string,
  prototypeId: string,
  team: ReadonlyArray<{ id: string; derivedFrom?: string; ownerLeaderId?: string; workspaceKeys?: ReadonlyArray<string> }>
): boolean {
  return team.some(
    (candidate) =>
      candidate.id !== prototypeId
      && candidate.derivedFrom === prototypeId
      && candidate.ownerLeaderId === leaderId
      && (!candidate.workspaceKeys || candidate.workspaceKeys.length === 0)
  )
}

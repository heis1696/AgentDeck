// 脑内会议 / 临时会诊（Inner Council）共享领域契约：纯 TS，零 Electron / Node 依赖
import type { ThinkingLevel } from './types'

export const INNER_COUNCIL_MIN_MEMBERS = 1 as const
/** 默认单场脑内会议最大分身人数（保持旧常量导出兼容直连脚本） */
export const INNER_COUNCIL_MAX_MEMBERS = 4 as const
export const DEFAULT_INNER_COUNCIL_MAX_MEMBERS = INNER_COUNCIL_MAX_MEMBERS
export const INNER_COUNCIL_MAX_MEMBERS_MIN = 1 as const
export const INNER_COUNCIL_MAX_MEMBERS_MAX = 10 as const
export const INNER_COUNCIL_MAX_ROUNDS = 2 as const
export const INNER_COUNCIL_DEFAULT_ROUNDS = 1 as const
export const DEFAULT_MAX_COUNCILS_PER_TASK = 3 as const
export const INNER_COUNCIL_TOPIC_MAX_CHARS = 240 as const
export const INNER_COUNCIL_CONTEXT_MAX_CHARS = 8000 as const
export const INNER_COUNCIL_MEMBER_NAME_MAX_CHARS = 40 as const
export const INNER_COUNCIL_MEMBER_PROMPT_MAX_CHARS = 4000 as const
export const INNER_COUNCIL_MEMBER_RESPONSE_MAX_CHARS = 3500 as const
export const INNER_COUNCIL_STORED_CAP = 200 as const

export function clampMaxCouncilMembers(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return DEFAULT_INNER_COUNCIL_MAX_MEMBERS
  return Math.max(INNER_COUNCIL_MAX_MEMBERS_MIN, Math.min(INNER_COUNCIL_MAX_MEMBERS_MAX, value))
}

export type InnerCouncilStatus = 'running' | 'done' | 'failed' | 'cancelled'
export type InnerCouncilMemberStatus = 'pending' | 'running' | 'done' | 'failed' | 'cancelled'

export interface InnerCouncilMemberInput {
  /** 本次会议分身角色展示名（唯一，如「严格红队」「架构审视」） */
  name: string
  /** 领队为该分身现场撰写的专属人设与审视视角提示词 */
  prompt: string
  /** 可选：覆盖本次参会思考强度（模型与后端一律继承召集人自身配置） */
  thinking?: ThinkingLevel
}

export interface InnerCouncilRequest {
  topic: string
  context?: string
  rounds?: number
  members: InnerCouncilMemberInput[]
}

export interface InnerCouncilRoundEntry {
  round: 1 | 2
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'skipped'
  response?: string
  error?: string
  startedAt: number
  endedAt?: number
}

export interface InnerCouncilMemberRecord {
  id: string
  name: string
  rolePrompt: string
  backend: string
  model?: string
  presetId?: string
  sourceAgentName?: string
  thinking?: ThinkingLevel
  taskId: string
  status: InnerCouncilMemberStatus
  rounds: InnerCouncilRoundEntry[]
  error?: string
}

export interface InnerCouncilRecord {
  id: string
  parentTaskId: string
  parentRunId?: string
  leaderAgentId?: string
  leaderName: string
  workdir: string
  topic: string
  context?: string
  plannedRounds: 1 | 2
  currentRound: 1 | 2
  status: InnerCouncilStatus
  members: InnerCouncilMemberRecord[]
  summaryText?: string
  error?: string
  createdAt: number
  updatedAt: number
  endedAt?: number
}

/** 挂载在成员 Task 上的只读脑内会议身份元数据（不写 agentId，完全隔离于领队/队员名册） */
export interface TaskCouncilMeta {
  councilId: string
  memberId: string
  memberName: string
  rolePrompt: string
  model?: string
  presetId?: string
  sourceAgentName?: string
}

/** 清理文本控制字符并裁切上限，确保提示词与记录安全（singleLine=true 时把换行压为空格） */
export function sanitizeCouncilText(text: string, maxChars: number, singleLine = false): string {
  // 剥离除 \n \t 外的 ASCII 控制字符
  let cleaned = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  if (singleLine) cleaned = cleaned.replace(/[\r\n]+/g, ' ')
  cleaned = cleaned.trim()
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

/** Task.council 磁盘迁移守卫：结构或关键字段残缺则判非法 */
export function isTaskCouncilMeta(value: unknown): value is TaskCouncilMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (typeof rec.councilId !== 'string' || !rec.councilId.trim()) return false
  if (typeof rec.memberId !== 'string' || !rec.memberId.trim()) return false
  if (typeof rec.memberName !== 'string' || !rec.memberName.trim()) return false
  if (typeof rec.rolePrompt !== 'string' || !rec.rolePrompt.trim()) return false
  if (rec.model !== undefined && typeof rec.model !== 'string') return false
  if (rec.presetId !== undefined && typeof rec.presetId !== 'string') return false
  if (rec.sourceAgentName !== undefined && typeof rec.sourceAgentName !== 'string') return false
  return true
}

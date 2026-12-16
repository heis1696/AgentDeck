/**
 * 统一家族身份（familyId）、阶段接力显式收官（RelayConclusion）与家族临时备注库（FamilyNote）共享契约。
 * 纯 TypeScript：严禁 import node:*、electron、main 或 renderer。
 */

export interface FamilyTaskLike {
  id: string
  issueId?: string
  familyId?: string
  parentTaskId?: string
  continuesFrom?: string
  meetingId?: string
  suppressIssue?: boolean
}

export interface FamilyMeetingLike {
  id: string
  issueId: string
}

/** 构造 taskId -> Task 查表映射 */
export function buildTaskLookup<T extends FamilyTaskLike>(tasks: readonly T[]): Map<string, T> {
  return new Map(tasks.map((task) => [task.id, task]))
}

/**
 * 统一推导任务所属家族 ID（familyId）：
 * - 已落盘 `task.familyId` 时直接复用；
 * - 历史旧记录沿 `parentTaskId` → `continuesFrom` 向上追溯至创始顶层任务（防环），
 *   取创始任务的 `familyId ?? meeting.issueId ?? issueId ?? iss_${origin.id}`；
 * - 阶段接力、跨队长转接、1~3 层委派子单、脑内会议成员、只读调查与关联团队会议天然归入同一 familyId；
 * - 横向 Fork 独立建新 Issue，不设 parentTaskId / continuesFrom，天然得到新 familyId。
 */
export function resolveFamilyId(
  task: FamilyTaskLike,
  tasksById: ReadonlyMap<string, FamilyTaskLike>,
  meetingsById?: ReadonlyMap<string, FamilyMeetingLike>
): string {
  const direct = typeof task.familyId === 'string' ? task.familyId.trim() : ''
  if (direct) return direct

  let cursor: FamilyTaskLike = task
  const seen = new Set<string>([task.id])
  while (true) {
    const nextId = cursor.parentTaskId || cursor.continuesFrom
    if (!nextId || seen.has(nextId)) break
    const parent = tasksById.get(nextId)
    if (!parent) break
    seen.add(parent.id)
    cursor = parent
    const inherited = typeof cursor.familyId === 'string' ? cursor.familyId.trim() : ''
    if (inherited) return inherited
  }

  if (cursor.meetingId && meetingsById) {
    const meetingIssueId = meetingsById.get(cursor.meetingId)?.issueId?.trim()
    if (meetingIssueId) return meetingIssueId
  }
  const originIssue = typeof cursor.issueId === 'string' ? cursor.issueId.trim() : ''
  if (originIssue) return originIssue
  return `iss_${cursor.id}`
}

/**
 * 收集与种子任务同属同一 familyId 的全部任务 ID（涵盖跨棒接力、转接、多层委派子单、脑内会议等）。
 */
export function collectFamilyTaskIds(
  seed: FamilyTaskLike,
  tasks: readonly FamilyTaskLike[],
  meetingsById?: ReadonlyMap<string, FamilyMeetingLike>
): string[] {
  const byId = buildTaskLookup(tasks)
  if (!byId.has(seed.id)) byId.set(seed.id, seed)
  const targetFamilyId = resolveFamilyId(seed, byId, meetingsById)
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of tasks) {
    if (seen.has(item.id)) continue
    if (resolveFamilyId(item, byId, meetingsById) === targetFamilyId) {
      seen.add(item.id)
      ids.push(item.id)
    }
  }
  if (!seen.has(seed.id)) ids.unshift(seed.id)
  return ids
}

// ---- 阶段接力显式收官（RelayConclusion） ----

export const RELAY_CONCLUSION_STATUSES = ['all_done', 'paused', 'blocked'] as const
export type RelayConclusionStatus = (typeof RELAY_CONCLUSION_STATUSES)[number]

/** 前端「核对剩余阶段并收尾」一键追问文案（共享层常量，供渲染层直连追问、严守跨进程边界） */
export const RELAY_CHECK_REMAINING_PROMPT =
  '请核对原总任务与相关计划文档，检查是否还有未完成的后续阶段：如果存在明确后续阶段，请按阶段接力协议立即发起接力；如果全部阶段已完工或因故暂止/受阻，请明确申报整体施工收官结论（调用 agentdeck_conclude_relay 或输出收官结论），并给出跨阶段总交付摘要。'

export const RELAY_CONCLUSION_SUMMARY_MAX_CHARS = 600 as const
export const RELAY_CONCLUSION_PHASES_MAX = 20 as const
export const RELAY_CONCLUSION_PHASE_MAX_CHARS = 160 as const

export interface RelayConclusion {
  status: RelayConclusionStatus
  summary: string
  completedPhases?: string[]
  remainingPhases?: string[]
  declaredAt: number
  source: 'mcp' | 'prompt'
}

export interface RelayConclusionInput {
  status: RelayConclusionStatus
  summary: string
  completedPhases?: string[]
  remainingPhases?: string[]
}

const RELAY_STATUS_SET = new Set<string>(RELAY_CONCLUSION_STATUSES)

export function isRelayConclusionStatus(value: unknown): value is RelayConclusionStatus {
  return typeof value === 'string' && RELAY_STATUS_SET.has(value)
}

function sanitizePhaseList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim().slice(0, RELAY_CONCLUSION_PHASE_MAX_CHARS)
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= RELAY_CONCLUSION_PHASES_MAX) break
  }
  return out.length ? out : undefined
}

export function normalizeRelayConclusion(raw: unknown): RelayConclusion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (!isRelayConclusionStatus(r.status)) return null
  if (typeof r.summary !== 'string') return null
  const summary = r.summary.replace(/\r\n/g, '\n').trim().slice(0, RELAY_CONCLUSION_SUMMARY_MAX_CHARS)
  if (!summary) return null
  const declaredAt = typeof r.declaredAt === 'number' && Number.isFinite(r.declaredAt) && r.declaredAt > 0
    ? r.declaredAt
    : Date.now()
  const source: 'mcp' | 'prompt' = r.source === 'prompt' ? 'prompt' : 'mcp'
  const completedPhases = sanitizePhaseList(r.completedPhases)
  const remainingPhases = sanitizePhaseList(r.remainingPhases)
  return {
    status: r.status,
    summary,
    ...(completedPhases ? { completedPhases } : {}),
    ...(remainingPhases ? { remainingPhases } : {}),
    declaredAt,
    source
  }
}

// ---- 家族临时备注库（FamilyNote） ----

export const FAMILY_NOTES_MAX = 30 as const
export const FAMILY_NOTE_MAX_CHARS = 2000 as const
export const FAMILY_NOTES_INJECT_MAX_CHARS = 8000 as const
export const FAMILY_NOTE_AUTHOR_TYPES = ['user', 'leader', 'worker'] as const
export type FamilyNoteAuthorType = (typeof FAMILY_NOTE_AUTHOR_TYPES)[number]

export interface FamilyNote {
  id: string
  familyId: string
  content: string
  authorType: FamilyNoteAuthorType
  authorName: string
  authorAgentId?: string
  sourceTaskId?: string
  sourceIssueId?: string
  stageLabel?: string
  createdAt: number
  updatedAt: number
  updatedBy?: string
  /** 用户创建的条目默认锁定（队长默认不可改删；用户可在 UI 解锁） */
  locked?: boolean
}

export interface FamilyNotesSnapshot {
  familyId: string
  version: number
  updatedAt: number
  notes: FamilyNote[]
}

export interface FamilyNoteActor {
  type: FamilyNoteAuthorType
  name: string
  agentId?: string
  taskId?: string
  issueId?: string
  stageLabel?: string
}

export interface FamilyNoteAddInput {
  familyId: string
  content: string
  locked?: boolean
}

export interface FamilyNoteUpdateInput {
  familyId: string
  noteId: string
  content: string
}

export interface FamilyNoteDeleteInput {
  familyId: string
  noteId: string
}

export interface FamilyNoteToggleLockInput {
  familyId: string
  noteId: string
  locked: boolean
}

export interface FamilyNotesListResult {
  ok: boolean
  familyId: string
  version: number
  notes: FamilyNote[]
  error?: string
}

export type FamilyNoteMutationErrorCode =
  | 'invalid-input'
  | 'limit-reached'
  | 'not-found'
  | 'forbidden'
  | 'locked'
  | 'io-failed'

export interface FamilyNoteMutationResult {
  ok: boolean
  code?: FamilyNoteMutationErrorCode
  error?: string
  /** 超长拒写时返回规范化后的实际字数与单条上限，便于调用方精准压缩或拆条 */
  actualLength?: number
  maxLength?: number
  note?: FamilyNote
  snapshot?: FamilyNotesSnapshot
}

/** TaskRunner / MCP 消费的家族备注端口契约（主进程由 FamilyNoteStore 实现并挂接） */
export interface FamilyNoteRunnerPort {
  snapshot(familyId: string): FamilyNotesSnapshot
  add(familyId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult
  update(familyId: string, noteId: string, content: string, actor: FamilyNoteActor): FamilyNoteMutationResult
  remove(familyId: string, noteId: string, actor: FamilyNoteActor): FamilyNoteMutationResult
}

const AUTHOR_TYPE_SET = new Set<string>(FAMILY_NOTE_AUTHOR_TYPES)

export function isFamilyNoteAuthorType(value: unknown): value is FamilyNoteAuthorType {
  return typeof value === 'string' && AUTHOR_TYPE_SET.has(value)
}

/** 写入口专用规范化：仅做 `\r\n` 归一与首尾修剪，绝不截断正文（由写入口显式校验上限并拒写超长内容） */
export function normalizeFamilyNoteContent(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\r\n/g, '\n').trim()
}

/** 读盘容错清洗：换行归一、修剪并按单条上限钳制（防损坏或外部篡改 JSON 撑爆内存；写入口不得依赖此函数静默截断） */
export function sanitizeFamilyNoteContent(raw: unknown): string {
  return normalizeFamilyNoteContent(raw).slice(0, FAMILY_NOTE_MAX_CHARS)
}

export function normalizeFamilyNote(raw: unknown, fallbackFamilyId?: string): FamilyNote | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const familyId = typeof r.familyId === 'string' && r.familyId.trim()
    ? r.familyId.trim()
    : (fallbackFamilyId?.trim() ?? '')
  const content = sanitizeFamilyNoteContent(r.content)
  if (!id || !familyId || !content) return null
  const authorType: FamilyNoteAuthorType = isFamilyNoteAuthorType(r.authorType) ? r.authorType : 'user'
  const authorName = typeof r.authorName === 'string' && r.authorName.trim()
    ? r.authorName.trim().slice(0, 64)
    : (authorType === 'user' ? '用户' : authorType === 'leader' ? '队长' : '队员')
  const now = Date.now()
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) && r.createdAt > 0 ? r.createdAt : now
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt > 0 ? r.updatedAt : createdAt
  const optStr = (v: unknown, max = 120): string | undefined =>
    typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined
  return {
    id,
    familyId,
    content,
    authorType,
    authorName,
    ...(optStr(r.authorAgentId) ? { authorAgentId: optStr(r.authorAgentId) } : {}),
    ...(optStr(r.sourceTaskId) ? { sourceTaskId: optStr(r.sourceTaskId) } : {}),
    ...(optStr(r.sourceIssueId) ? { sourceIssueId: optStr(r.sourceIssueId) } : {}),
    ...(optStr(r.stageLabel, 40) ? { stageLabel: optStr(r.stageLabel, 40) } : {}),
    createdAt,
    updatedAt,
    ...(optStr(r.updatedBy, 64) ? { updatedBy: optStr(r.updatedBy, 64) } : {}),
    ...(r.locked === true ? { locked: true } : {})
  }
}

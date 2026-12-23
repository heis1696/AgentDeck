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

/** 单个参会成员的轮次完成输入（调用方按需提供轮次状态与有无内容，缺失字段按缺失语义计数） */
export interface CouncilMemberCompletionInput {
  status?: InnerCouncilMemberStatus | string
  round1Status?: InnerCouncilRoundEntry['status']
  round1HasContent?: boolean
  round2Status?: InnerCouncilRoundEntry['status']
  round2HasContent?: boolean
}

/** 脑内会议轮次完成统计与抬头文案（提示词纪要 / 回灌管线 / CouncilPane UI 的单一真相源） */
export interface CouncilCompletionSummary {
  plannedRounds: 1 | 2
  totalMembers: number
  round1Done: number
  round1Failed: number
  round2Done: number
  round2Failed: number
  round2Skipped: number
  round2AllUnfinished: boolean
  round2Partial: boolean
  round1Partial: boolean
  roundLabel: string
  statusText: string
  uiStatusLabel: string
  uiRound2Warning?: string
}

/** 按成员轮次状态准确统计完成/失败/跳过，并产出会议抬头文案；纯函数，零副作用。
 *  全员第 2 轮成功的旧文案完全不变；第 2 轮未全员完成时如实写明「计划 2 轮」与未完成构成。 */
export function summarizeCouncilCompletion(input: {
  plannedRounds: 1 | 2
  status: InnerCouncilStatus
  currentRound?: 1 | 2
  members: ReadonlyArray<CouncilMemberCompletionInput>
}): CouncilCompletionSummary {
  const totalMembers = input.members.length
  let round1Done = 0
  let round1Failed = 0
  let round2Done = 0
  let round2Failed = 0
  let round2Skipped = 0
  for (const m of input.members) {
    const r1Done = m.round1Status === 'done' || m.round1HasContent === true
    if (r1Done) {
      round1Done++
    } else if (m.round1Status === 'failed' || m.status === 'failed') {
      round1Failed++
    }
    if (input.plannedRounds === 2) {
      if (m.round2Status === 'done') round2Done++
      else if (m.round2Status === 'failed') round2Failed++
      else round2Skipped++
    }
  }
  const round1Partial = input.plannedRounds === 1 && input.status === 'done' && round1Failed > 0 && round1Done > 0
  const round2AllUnfinished = input.plannedRounds === 2 && input.status === 'done'
    && totalMembers > 0 && round2Done === 0
  const round2Partial = input.plannedRounds === 2 && input.status === 'done'
    && round2Done > 0 && (round2Failed > 0 || round2Skipped > 0)

  let roundLabel = `${input.plannedRounds} 轮`
  let statusText: string
  let uiStatusLabel: string
  let uiRound2Warning: string | undefined
  if (input.status === 'running') {
    statusText = '讨论中'
    uiStatusLabel = `讨论中 · 第 ${input.currentRound ?? 1}/${input.plannedRounds} 轮`
  } else if (input.status === 'cancelled') {
    statusText = '已被用户手动中止（以下仅保留已产出的部分观点）'
    uiStatusLabel = '已被用户手动中止'
  } else if (input.status === 'failed') {
    statusText = '未能完整完成（见成员错误信息）'
    uiStatusLabel = '未能完整完成'
  } else if (input.plannedRounds === 1) {
    if (round1Partial) {
      statusText = `部分完成（${round1Done}/${totalMembers} 人完成，${round1Failed} 人失败）`
      uiStatusLabel = `部分完成（${round1Failed} 人失败）`
    } else {
      statusText = '已完成'
      uiStatusLabel = '已收束 · 1 轮'
    }
  } else if (totalMembers > 0 && round2Done === totalMembers && round2Failed === 0 && round2Skipped === 0) {
    roundLabel = '2 轮'
    statusText = '已完成'
    uiStatusLabel = '已收束 · 2 轮'
  } else if (round2AllUnfinished) {
    roundLabel = '计划 2 轮'
    const tail = '，以下只有第 1 轮独立意见，未经交叉质询'
    if (round2Failed === totalMembers) {
      statusText = `计划 2 轮，第 2 轮 ${round2Failed} 人均失败${tail}`
      uiStatusLabel = `仅完成第 1 轮（第 2 轮 ${round2Failed} 人均失败）`
      uiRound2Warning = `计划 2 轮，第 2 轮交叉质询 ${round2Failed} 人均失败，以下仅保留第 1 轮独立意见，未经交叉质询。`
    } else if (round2Failed > 0) {
      const skipPart = round2Skipped > 0 ? `、${round2Skipped} 人未参与` : ''
      statusText = `计划 2 轮，第 2 轮 ${round2Failed} 人失败${skipPart}${tail}`
      uiStatusLabel = `仅完成第 1 轮（第 2 轮 ${round2Failed} 人失败${skipPart}）`
      uiRound2Warning = `计划 2 轮，第 2 轮交叉质询 ${round2Failed} 人失败${skipPart}，以下仅保留第 1 轮独立意见，未经交叉质询。`
    } else if (round1Failed > 0) {
      statusText = `计划 2 轮，第 1 轮 ${round1Done}/${totalMembers} 人成功、${round1Failed} 人失败，未进入第 2 轮${tail}`
      uiStatusLabel = `仅完成第 1 轮（${round1Done}/${totalMembers} 人成功、${round1Failed} 人失败，未进入第 2 轮）`
      uiRound2Warning = `计划 2 轮，第 1 轮 ${round1Done}/${totalMembers} 人成功、${round1Failed} 人失败，未进入第 2 轮，以下仅保留第 1 轮独立意见，未经交叉质询。`
    } else {
      statusText = `计划 2 轮，未进入第 2 轮（成员均跳过）${tail}`
      uiStatusLabel = '仅完成第 1 轮（未进入第 2 轮，成员均跳过）'
      uiRound2Warning = `计划 2 轮，未进入第 2 轮（成员均跳过），以下仅保留第 1 轮独立意见，未经交叉质询。`
    }
  } else if (round2Partial) {
    roundLabel = '计划 2 轮'
    const unfin = round2Failed > 0
      ? `${round2Failed} 人失败${round2Skipped > 0 ? `、${round2Skipped} 人未参与` : ''}`
      : `${round2Skipped} 人未参与`
    statusText = `计划 2 轮，第 2 轮部分完成（${round2Done}/${totalMembers} 人完成交叉质询，${unfin}，未完成成员仅保留第 1 轮独立意见）`
    uiStatusLabel = `部分完成（第 2 轮 ${round2Done}/${totalMembers} 人完成，${unfin}）`
    uiRound2Warning = `计划 2 轮，第 2 轮部分完成（${round2Done}/${totalMembers} 人完成交叉质询，${unfin}），未完成成员仅保留第 1 轮独立意见。`
  } else {
    // 兜底（如成员清单为空）：保持旧「已完成」语义不回归
    statusText = '已完成'
    uiStatusLabel = `已收束 · ${input.plannedRounds} 轮`
  }

  return {
    plannedRounds: input.plannedRounds,
    totalMembers,
    round1Done,
    round1Failed,
    round2Done,
    round2Failed,
    round2Skipped,
    round2AllUnfinished,
    round2Partial,
    round1Partial,
    roundLabel,
    statusText,
    uiStatusLabel,
    ...(uiRound2Warning !== undefined ? { uiRound2Warning } : {})
  }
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

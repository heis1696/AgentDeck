import { MEETING_FOCUS_MAX_CHARS, MEETING_MAX_PARTICIPANTS, MEETING_MIN_PARTICIPANTS, type MeetingParticipant } from '../../../../shared/meeting'
import type { AgentInfo } from '../../../../shared/contracts'
import { isSystemAgent } from '../../../../shared/triage'

/**
 * 会议 v2 的参会成员模型与共享推导：资格过滤、席位草稿、校验与标题截断。
 * WorkspaceView（新建 Issue）与 MeetingPanel（Issue 浮窗）两处创建表单共用，
 * 保证两个入口的资格口径、草稿恢复与提交负载完全一致。
 */

/** 一行参会席位：成员 + 可选关注点 + 是否主持 */
export interface MeetingSeat {
  agentId: string
  focus: string
  host: boolean
}

export interface MeetingSeatsValidation {
  ok: boolean
  error?: string
  /** 违规席位的下标：对应行的 <select> 设 aria-invalid */
  agentInvalid: number[]
  /** 关注点超限席位的下标：对应行的 <input> 设 aria-invalid */
  focusInvalid: number[]
}

const NEUTRAL_VALIDATION: MeetingSeatsValidation = { ok: true, agentInvalid: [], focusInvalid: [] }

/** 参会资格：非系统内置 Agent、非 dsh 平台；不再要求队长头衔 */
export function eligibleMeetingAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((agent) => !isSystemAgent(agent) && agent.backend.toLowerCase() !== 'dsh')
}

/** 共享标题推导：取首行、剥 markdown 记号、压缩空白、截 72 字（topic 只作标题） */
export function deriveMeetingTitle(brief: string): string {
  const firstLine = brief.trim().split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine.replace(/^#{1,6}\s*/, '').replace(/[*`~_>]+/g, '').replace(/\s+/g, ' ').trim()
  return (cleaned || firstLine.trim()).slice(0, 72)
}

/** 席位 → 创建负载：v2 角色只有 host/member，关注点留空不传 */
export function seatsToParticipants(seats: MeetingSeat[]): MeetingParticipant[] {
  return seats.map((seat) => ({
    agentId: seat.agentId,
    role: seat.host ? 'host' as const : 'member' as const,
    ...(seat.focus.trim() ? { focus: seat.focus.trim() } : {})
  }))
}

/** 草稿恢复与成员列表刷新后的规范化：保留有效选择、恰好一位主持、人数收进 2～5 */
export function normalizeMeetingSeats(seats: MeetingSeat[], eligible: AgentInfo[]): MeetingSeat[] {
  const eligibleIds = new Set(eligible.map((agent) => agent.id))
  const seen = new Set<string>()
  const kept: MeetingSeat[] = []
  for (const seat of seats) {
    if (!eligibleIds.has(seat.agentId) || seen.has(seat.agentId) || kept.length >= MEETING_MAX_PARTICIPANTS) continue
    seen.add(seat.agentId)
    kept.push({ agentId: seat.agentId, focus: seat.focus.slice(0, MEETING_FOCUS_MAX_CHARS), host: seat.host })
  }
  // 有效席位不足下限时用未入选的合格成员补齐（保持名单顺序）
  for (const agent of eligible) {
    if (kept.length >= MEETING_MIN_PARTICIPANTS) break
    if (seen.has(agent.id)) continue
    seen.add(agent.id)
    kept.push({ agentId: agent.id, focus: '', host: false })
  }
  const capped = kept.slice(0, MEETING_MAX_PARTICIPANTS)
  let hostSeen = false
  const normalized = capped.map((seat) => {
    if (seat.host && !hostSeen) { hostSeen = true; return seat }
    return seat.host ? { ...seat, host: false } : seat
  })
  if (!hostSeen && normalized.length > 0) normalized[0] = { ...normalized[0], host: true }
  return normalized
}

/** 默认预填：前两位合格成员，第 1 位主持 */
export function defaultMeetingSeats(eligible: AgentInfo[]): MeetingSeat[] {
  return normalizeMeetingSeats([], eligible)
}

/** 提交前校验：人数 2～5、均在合格名单、无重复、关注点 ≤ 500 字、恰好一位主持 */
export function validateMeetingSeats(seats: MeetingSeat[], eligible: AgentInfo[]): MeetingSeatsValidation {
  const eligibleIds = new Set(eligible.map((agent) => agent.id))
  if (seats.length < MEETING_MIN_PARTICIPANTS) {
    return { ok: false, error: `参会成员至少 ${MEETING_MIN_PARTICIPANTS} 位。`, agentInvalid: seats.map((_, index) => index), focusInvalid: [] }
  }
  if (seats.length > MEETING_MAX_PARTICIPANTS) {
    return { ok: false, error: `参会成员最多 ${MEETING_MAX_PARTICIPANTS} 位。`, agentInvalid: seats.map((_, index) => index), focusInvalid: [] }
  }
  const empty = seats.map((seat, index) => (seat.agentId && eligibleIds.has(seat.agentId) ? -1 : index)).filter((index) => index >= 0)
  if (empty.length) return { ok: false, error: '有成员不在可选名单，请重新选择。', agentInvalid: empty, focusInvalid: [] }
  const byAgent = new Map<string, number[]>()
  seats.forEach((seat, index) => {
    const list = byAgent.get(seat.agentId)
    if (list) list.push(index)
    else byAgent.set(seat.agentId, [index])
  })
  const duplicated: number[] = []
  for (const list of byAgent.values()) if (list.length > 1) duplicated.push(...list)
  if (duplicated.length) return { ok: false, error: '参会成员不能重复。', agentInvalid: duplicated, focusInvalid: [] }
  const hostCount = seats.filter((seat) => seat.host).length
  if (hostCount !== 1) return { ok: false, error: '需要恰好一位主持人。', agentInvalid: [], focusInvalid: [] }
  const focusInvalid = seats
    .map((seat, index) => (seat.focus.trim().length > MEETING_FOCUS_MAX_CHARS ? index : -1))
    .filter((index) => index >= 0)
  if (focusInvalid.length) {
    return { ok: false, error: `关注点最长 ${MEETING_FOCUS_MAX_CHARS} 字。`, agentInvalid: [], focusInvalid }
  }
  return NEUTRAL_VALIDATION
}

import { backendHas } from '../../../../shared/backend-capabilities'
import { MEETING_ROOM_MAX_MEMBERS, MEETING_ROOM_MIN_MEMBERS } from '../../../../shared/meeting-room'
import { MEETING_FOCUS_MAX_CHARS } from '../../../../shared/meeting'
import type { AgentInfo } from '../../../../shared/contracts'
import { isSystemAgent } from '../../../../shared/triage'

/**
 * 点子会 / 评审会的参会资格、席位草稿与标题截断。
 * 新建页与 Issue 详情的会议浮窗共用，两个入口的资格口径、草稿恢复与提交负载一致。
 */

/** 一行参会席位：成员 + 可不填的一句提示；数组顺序即发言顺序 */
export interface MeetingSeat {
  agentId: string
  focus: string
}

/** 参会资格：非系统内置 Agent、非 dsh 平台；不要求队长头衔 */
export function eligibleMeetingAgents(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter((agent) => !isSystemAgent(agent) && backendHas(agent.backend, 'resumable'))
}

/** 共享标题推导：取首行、剥 markdown 记号、压缩空白、截 72 字（topic 只作标题） */
export function deriveMeetingTitle(brief: string): string {
  const firstLine = brief.trim().split(/\r?\n/)[0] ?? ''
  const cleaned = firstLine.replace(/^#{1,6}\s*/, '').replace(/[*`~_>]+/g, '').replace(/\s+/g, ' ').trim()
  return (cleaned || firstLine.trim()).slice(0, 72)
}

/** 成员名单就绪后规范化席位：只留合格且不重复的，最多 4 位；不足 2 位按名单顺序补齐 */
export function normalizeMeetingSeats(seats: MeetingSeat[] | null, eligible: AgentInfo[]): MeetingSeat[] {
  const eligibleIds = new Set(eligible.map((agent) => agent.id))
  const seen = new Set<string>()
  const kept: MeetingSeat[] = []
  for (const seat of seats ?? []) {
    if (!eligibleIds.has(seat.agentId) || seen.has(seat.agentId) || kept.length >= MEETING_ROOM_MAX_MEMBERS) continue
    seen.add(seat.agentId)
    kept.push({ agentId: seat.agentId, focus: seat.focus.slice(0, MEETING_FOCUS_MAX_CHARS) })
  }
  // 用户删到一个人是他自己的事（开始按钮会说明）；只有从没动过时才替他补齐
  if (seats === null) {
    for (const agent of eligible) {
      if (kept.length >= MEETING_ROOM_MIN_MEMBERS) break
      kept.push({ agentId: agent.id, focus: '' })
    }
  }
  return kept
}

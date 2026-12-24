// 会议历史发言的装配：同会话增量投递、会话重建时全量；发言正文完整投递不设字符限额，
// 只有长报告改为「标题 + 要点 + 全文路径」。
import {
  sectionTitle,
  splitMeetingSpeech,
  type MeetingKind
} from '../shared/meeting-room'
import type { MeetingTurnDelivery, MeetingTurnDetail } from '../shared/meeting'
import type { MeetingStore } from './meeting-store'
import { meetingData } from './prompts/meeting'

export function publicTurns(store: MeetingStore, meetingId: string): MeetingTurnDetail[] {
  return store.turns(meetingId)
    .filter((turn) => turn.status === 'done')
    .sort((first, second) => (first.sequence ?? 0) - (second.sequence ?? 0) || first.id.localeCompare(second.id))
    .map((turn) => store.getTurn(meetingId, turn.id)!)
}

export function publicVersion(store: MeetingStore, meetingId: string): number {
  return store.turns(meetingId).reduce((maximum, turn) => Math.max(maximum, turn.publicVersion ?? 0), 0)
}

export function chairTurnIds(store: MeetingStore, meetingId: string): string[] {
  return store.turns(meetingId).filter((turn) => turn.purpose === 'chair' && turn.status === 'done').map((turn) => turn.id).sort()
}

const REPORT_GIST_CHARS = 200

export interface RoomHistoryOptions {
  kind: MeetingKind
  /** 同一会话里已经投递过的发言，本次不再重复 */
  deliveredTurnIds?: ReadonlySet<string>
  /** 同时说的那一段：屏蔽本段其他人的发言 */
  excludeRound?: number
  nameOf: (agentId: string) => string
  /** 长报告落盘后的绝对路径 */
  reportPath?: (turnId: string) => string
}

export interface RoomHistory {
  /** 空串 = 没有新内容 */
  text: string
  incremental: boolean
  delivery: MeetingTurnDelivery
}

export function assembleRoomHistory(store: MeetingStore, meetingId: string, options: RoomHistoryOptions): RoomHistory {
  const turns = publicTurns(store, meetingId).filter((turn) => turn.purpose !== 'minutes'
    && !(options.excludeRound !== undefined && turn.purpose !== 'chair' && turn.round === options.excludeRound && !turn.room?.late))
  const missing = turns.filter((turn) => turn.publicVersion !== undefined && (turn.body === undefined || turn.bodyError))
  if (missing.length) throw new Error(`公共事实正文不可用：${missing.map((turn) => turn.id).join(',')}`)
  const delivered = options.deliveredTurnIds
  const fresh = delivered?.size ? turns.filter((turn) => !delivered.has(turn.id)) : turns
  const compressions: NonNullable<MeetingTurnDelivery['compressions']> = []
  const blocks = fresh.map((turn) => {
    const name = turn.purpose === 'chair' ? '用户' : turn.speaker?.name ?? options.nameOf(turn.agentId)
    const parts = splitMeetingSpeech(turn.body ?? turn.summary ?? '')
    const head = `【${turn.room ? sectionTitle(turn.room.section, options.kind) : '此前'}】${name}${turn.room?.late ? '（迟到）' : ''}`
    const lines = [head, turn.purpose === 'chair' ? turn.body ?? turn.summary ?? '' : parts.text]
    if (parts.report) {
      const gist = parts.report.body.replace(/\s+/g, ' ').slice(0, REPORT_GIST_CHARS)
      const where = options.reportPath ? `需要原文请读 ${options.reportPath(turn.id)}` : '需要原文请向他要'
      const note = `（附长报告《${parts.report.title}》，要点：${gist}${parts.report.body.length > REPORT_GIST_CHARS ? '…' : ''}；${where}）`
      compressions.push({ source: turn.id, originalLength: parts.report.body.length, keptLength: note.length })
      lines.push(note)
    }
    return lines.join('\n')
  })
  const text = blocks.length ? meetingData(blocks.join('\n\n')) : ''
  const version = turns.reduce((maximum, turn) => Math.max(maximum, turn.publicVersion ?? 0), 0)
  return {
    text,
    incremental: fresh.length < turns.length,
    delivery: {
      publicVersion: version,
      sourceTurnIds: turns.map((turn) => turn.id),
      chairTurnIds: turns.filter((turn) => turn.purpose === 'chair').map((turn) => turn.id).sort(),
      compressions,
      protectedTurnIds: [],
      omittedTurnIds: [],
      compression: { source: 'public-history', originalLength: text.length, keptLength: text.length }
    }
  }
}

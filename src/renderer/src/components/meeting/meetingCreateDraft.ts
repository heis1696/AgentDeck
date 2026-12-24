/**
 * 新建会议的草稿（按入口分别记着，切走再回来不丢）与「拿这份开评审会」的带入请求。
 */
import type { MeetingKind, MeetingSource } from '../../../../shared/meeting-room'
import type { MeetingSeat } from './meetingParticipants'

export interface DraftSource {
  key: string
  source: MeetingSource
  /** 列表里的补充说明；缺省按来源类型生成 */
  note?: string
}

export interface MeetingCreateDraft {
  kind: MeetingKind
  idea: string
  sources: DraftSource[]
  worry: string
  /** null = 还没动过，用默认人选 */
  seats: MeetingSeat[] | null
  /** 上次已经建好 Issue、但会议没建成：工作区与标题没变就接着用，不留一堆空 Issue */
  issue?: { id: string; taskId: string; workdir: string; title: string }
}

const drafts = new Map<string, MeetingCreateDraft>()
let reviewRequest: { workdir: string } | null = null
let sequence = 0

export function nextSourceKey(): string {
  return `source-${++sequence}`
}

export function emptyMeetingDraft(): MeetingCreateDraft {
  return { kind: 'idea', idea: '', sources: [], worry: '', seats: null }
}

export function readMeetingDraft(scope: string): MeetingCreateDraft {
  return drafts.get(scope) ?? emptyMeetingDraft()
}

/** 有没有用户填过、还没提交的东西 */
export function hasMeetingDraft(scope: string): boolean {
  const draft = drafts.get(scope)
  return !!draft && (!!draft.idea.trim() || draft.sources.length > 0 || !!draft.worry.trim() || draft.seats !== null)
}

export function writeMeetingDraft(scope: string, draft: MeetingCreateDraft): void {
  drafts.set(scope, draft)
}

export function clearMeetingDraft(scope: string): void {
  drafts.delete(scope)
}

export function requestMeetingReview({ source, note, participants, workdir }: {
  source: MeetingSource
  note?: string
  participants: string[]
  workdir: string
}): void {
  drafts.set('new', {
    ...emptyMeetingDraft(),
    kind: 'review',
    sources: [{ key: nextSourceKey(), source, ...(note ? { note } : {}) }],
    seats: participants.map((agentId) => ({ agentId, focus: '' }))
  })
  reviewRequest = { workdir }
}

/** 新建页挂载时取走一次 */
export function takeMeetingReviewRequest(): { workdir: string } | null {
  const request = reviewRequest
  reviewRequest = null
  return request
}

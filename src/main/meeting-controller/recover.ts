// 重启恢复：补写未进文档的发言、重建问题与范围、结算迟到座位，并把重启前残留的
// 停止/删除/结束意图按各自路径收口。无可变状态。
import { isRoomMeeting } from '../meeting-room-flow'
import type { MeetingStore } from '../meeting-store'
import type { Meeting } from '../../shared/meeting'
import type { MeetingRoom, MeetingSeat } from '../../shared/meeting-room'
import type { MeetingResult } from './types'

export interface RecoverDeps {
  readonly store: MeetingStore
  readonly now: () => number
  readonly save: (id: string, patch: Partial<Meeting>) => Meeting | null
  /** 发言补写与重建（speech 组） */
  readonly replayUnapplied: (id: string) => string | undefined
  readonly rebuildAsks: (id: string) => void
  /** 进度统计同步（room 组） */
  readonly syncStats: (id: string) => void
  readonly patchRoom: (id: string, patch: Partial<MeetingRoom>) => void
  /** 停点结算（flow 组） */
  readonly promoteLate: (id: string) => boolean
  readonly settleTrouble: (id: string) => void
  /** 停止与收口（stop 组） */
  readonly delete: (id: string) => Promise<MeetingResult>
  readonly cancel: (id: string) => Promise<MeetingResult>
  readonly settleStop: (id: string, meeting: Meeting, expectedEpoch: number) => Promise<MeetingResult & { leftover?: string[] }>
  /** 结束记录镜像（room 组） */
  readonly publishRecord: (meetingId: string) => void
  /** 代次（lifecycle 组） */
  readonly currentEpoch: (id: string) => number
  readonly bumpEpoch: (id: string) => number
}

export class Recover {
  constructor(private readonly deps: RecoverDeps) {}

  recover(): Meeting[] {
    const recovered: Meeting[] = []
    for (const meeting of this.deps.store.list()) {
      const room = isRoomMeeting(meeting) ? meeting.room! : undefined
      // 已 done 但还没写进文档的发言先补写，重复执行结果不变
      if (room && !meeting.deleting) {
        try {
          this.deps.replayUnapplied(meeting.id)
          this.deps.rebuildAsks(meeting.id)
          this.deps.syncStats(meeting.id)
        } catch (error) {
          console.error('[Meeting] room progress recovery failed', error)
        }
      }
      // 只有这一次恢复里改成失败的发言才算「迟到的回复丢了」
      const lost = new Set<string>()
      for (const turn of this.deps.store.turns(meeting.id).filter((item) => item.status === 'pending' || item.status === 'speaking')) {
        this.deps.store.updateTurn(meeting.id, turn.id, {
          status: meeting.stopState || meeting.deleting || meeting.status === 'cancelled' ? 'cancelled' : 'failed',
          endedAt: this.deps.now(),
          error: '应用重启，没有收到这次回复',
          mirror: { state: 'skipped' }
        })
        lost.add(turn.id)
      }
      if (room) {
        this.recoverSeats(meeting.id, lost)
        // 重启前就停着的会：迟到已到的补成说完，缺的范围补回来后按正常停点处理
        if (!meeting.deleting) {
          this.deps.promoteLate(meeting.id)
          this.deps.settleTrouble(meeting.id)
        }
      }
      if (meeting.deleting) {
        void this.deps.delete(meeting.id).catch((error) => console.error('[Meeting] delete recovery failed', error))
        continue
      }
      // 旧版「散会途中」残留按停止收口
      if (meeting.stopIntent === 'adopt' && meeting.status !== 'concluded' && meeting.status !== 'cancelled') {
        void this.deps.cancel(meeting.id).catch((error) => console.error('[Meeting] adopt recovery failed', error))
        continue
      }
      if (meeting.stopState === 'failed' && (meeting.status === 'waiting_user' || (meeting.status === 'concluded' && meeting.stopIntent !== 'cancel'))) {
        // 结束时进程没确认退出的，重启后同样只收口，不能当成用户点了停止
        if (meeting.pendingMinutesPublish) this.deps.publishRecord(meeting.id)
        // 暂停态挂着失败确认：只收口停止账，绝不能翻成取消——用户要求的是暂停/继续，
        // 恢复路径替他取消等于吞掉整场会议（预算暂停 + taskkill 余波实战）
        const recoverEpoch = this.deps.currentEpoch(meeting.id)
        void this.deps.settleStop(meeting.id, meeting, recoverEpoch).catch((error) => console.error('[Meeting] stop settle recovery failed', error))
        continue
      }
      if (meeting.stopState) {
        void this.deps.cancel(meeting.id).catch((error) => console.error('[Meeting] stop recovery failed', error))
        continue
      }
      if (meeting.pendingMinutesPublish) this.deps.publishRecord(meeting.id)
      if (meeting.status !== 'active') continue
      // 重启恢复：active → waiting_user，不重做已完成的发言
      const nextEpoch = this.deps.bumpEpoch(meeting.id)
      const current = this.deps.store.get(meeting.id)!
      const updated = this.deps.save(meeting.id, {
        status: 'waiting_user',
        executionEpoch: nextEpoch,
        stopReason: 'failed',
        blockedReason: '应用重启导致会议中断，请确认继续',
        currentTurn: undefined,
        currentTurns: undefined,
        pauseRequested: undefined,
        ...(current.room && isRoomMeeting(current) ? { room: { ...current.room, waiting: 'restarted' } } : {})
      })
      if (updated) {
        this.deps.promoteLate(meeting.id)
        recovered.push(this.deps.store.get(meeting.id) ?? updated)
      }
    }
    return recovered
  }

  private recoverSeats(id: string, lost: ReadonlySet<string>) {
    const meeting = this.deps.store.get(id)
    if (!meeting?.room) return
    let changed = false
    const seats = meeting.room.seats.map((seat): MeetingSeat => {
      if (seat.state === 'next') { changed = true; return { ...seat, state: 'waiting' } }
      const turn = seat.turnId ? this.deps.store.getTurn(id, seat.turnId) : null
      // 不等了的座位：他派发过、结果没回来，就是丢了
      const lostLate = seat.state === 'skipped' && this.deps.store.turns(id).some((item) => lost.has(item.id) && item.agentId === seat.agentId && item.round === meeting.round && item.purpose === 'speech')
      if (seat.state !== 'speaking' && seat.state !== 'stuck' && !lostLate) return seat
      changed = true
      if (turn?.status === 'done' && turn.round === meeting.round) return { agentId: seat.agentId, state: 'done', turnId: turn.id }
      return { agentId: seat.agentId, state: 'failed', error: lostLate ? '应用重启，他迟到的回复丢失了' : '应用重启，没有收到他的回复' }
    })
    if (changed) this.deps.patchRoom(id, { seats })
  }
}

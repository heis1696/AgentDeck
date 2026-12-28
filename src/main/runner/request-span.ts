// 用户需求跨度：首跑与续聊认领后各盖一次戳，并把跨度投影到派单账。
// 盖戳失败不阻断启动：指针没写成就不记账、不带戳。
import {
  closeRequestSpan,
  createRequestSpanId,
  deriveSegmentId,
  openRequestSpan,
  type CollabProtocol,
  type DispatchLedger,
  type DispatchRecord,
  type RequestSpanCloseState,
  type RequestSpanStamp
} from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import type { AgentBackend } from '../backends/types'
import { runCondition, type RunClaim } from '../execution/identity'
import type { DispatchLedgerMutationResult, TaskStore } from '../store'
import type { RecoveryState } from './recovery-state'

export interface RequestSpanPorts {
  readonly store: Pick<TaskStore, 'list' | 'updateIf'>
  readonly recovery: Pick<RecoveryState, 'newSpanIntentRuns' | 'markObserveOnly'>
  /** 办公室、会议会话及其子单不盖戳、不建账 */
  isExempt(task: Task): boolean
  isLeaderCapable(task: Task, backend: AgentBackend): boolean
  isMcpLeaderForCollabSpan(task: Task, backend: AgentBackend): boolean
  isChildTerminalSettled(child: Task): boolean
  isBorrowDone(borrowId: string): boolean
  mutateLedger(
    taskId: string,
    spanId: string,
    reducer: (ledger: DispatchLedger | undefined) => DispatchLedger | undefined,
    opts: { notify: false; leaderCapable: boolean; exempt: false; runId: string }
  ): DispatchLedgerMutationResult
}

/** 刚完成认领的一次运行；task 是认领提交后的快照 */
export interface ClaimedRun {
  claim: RunClaim
  task: Task
  backend: AgentBackend
  collabProtocol: CollabProtocol
}

export function requestSpanStamp(spanId: string, opened: boolean, leaderCapable: boolean): RequestSpanStamp {
  return {
    id: spanId,
    ...(opened ? { opened: true as const } : {}),
    ...(leaderCapable ? { leaderCapable: true as const } : {})
  }
}

export class RequestSpans {
  constructor(private readonly ports: RequestSpanPorts) {}

  /** 首跑、重跑：沿用已有跨度；顶层任务没有跨度时新建，子任务保持无戳 */
  stampRun(run: ClaimedRun): RequestSpanStamp | undefined {
    const { claim, task, backend } = run
    if (this.ports.isExempt(task)) return undefined
    const leaderCapable = this.ports.isLeaderCapable(task, backend)
    const existing = task.requestSpanId?.trim() || undefined
    if (!existing && task.parentTaskId) return undefined
    const spanId = existing ?? createRequestSpanId()
    const segmentId = task.segmentId?.trim() || deriveSegmentId(task.id)
    if (!existing) {
      if (!this.writePointer(claim, { requestSpanId: spanId, segmentId })) return undefined
    } else if (!task.segmentId?.trim()) {
      this.writePointer(claim, { segmentId })
    }
    this.project(run, spanId, leaderCapable, (ledger) => openRequestSpan(ledger, {
      id: spanId,
      segmentId,
      origin: existing ? 'inherited' : 'create',
      ...(task.trigger ? { trigger: task.trigger } : {}),
      openedAt: Date.now(),
      openedRunId: claim.runId,
      leaderCapable,
      ...(existing ? {} : this.collabMark(run))
    }))
    return requestSpanStamp(spanId, !existing, leaderCapable)
  }

  /** 续聊：用户的新需求关闭上一跨度并新开；其余续聊沿用原跨度，没有跨度的旧任务保持无戳。
   *  previousStatus 是认领前的状态，决定上一跨度以什么结论关闭。 */
  stampFollowUp(run: ClaimedRun, opts: { newRequest: boolean; superseded: boolean; previousStatus: Task['status'] }): RequestSpanStamp | undefined {
    const { claim, task, backend } = run
    if (this.ports.isExempt(task)) return undefined
    const leaderCapable = this.ports.isLeaderCapable(task, backend)
    const prevSpanId = task.requestSpanId?.trim() || undefined
    if (!opts.newRequest) return prevSpanId ? requestSpanStamp(prevSpanId, false, leaderCapable) : undefined

    // 先记下换需求的意图和旧跨度已有的派单，与指针是否写成无关：
    // 旧需求的交付此后只可查看、不参与去重，也不误伤之后在旧跨度名下新派的单
    this.ports.recovery.newSpanIntentRuns.set(claim.runId, task.id)
    const children = prevSpanId ? this.ports.store.list().filter((child) => child.parentTaskId === task.id) : []
    this.ports.recovery.markObserveOnly(task.id, prevSpanId, task, children)

    const spanId = createRequestSpanId()
    const segmentId = task.segmentId?.trim() || deriveSegmentId(task.id)
    if (!this.writePointer(claim, { requestSpanId: spanId, segmentId })) return undefined
    const now = Date.now()
    this.project(run, spanId, leaderCapable, (ledger) => {
      let next = ledger
      if (prevSpanId) {
        const outstanding = this.hasOutstandingDeliveries(prevSpanId, next, children)
        const closeState: RequestSpanCloseState = opts.superseded
          ? 'superseded'
          : opts.previousStatus === 'cancelled'
            ? 'cancelled'
            : opts.previousStatus === 'failed' || outstanding ? 'incomplete' : 'settled'
        next = closeRequestSpan(next, {
          requestSpanId: prevSpanId,
          closedAt: now,
          closeState,
          ...(outstanding && (closeState === 'superseded' || closeState === 'cancelled') ? { hasOutstanding: true } : {})
        })
      }
      return openRequestSpan(next, {
        id: spanId,
        segmentId,
        origin: 'followup',
        ...(task.trigger ? { trigger: task.trigger } : {}),
        openedAt: now,
        openedRunId: claim.runId,
        leaderCapable,
        ...this.collabMark(run)
      })
    })
    return requestSpanStamp(spanId, true, leaderCapable)
  }

  private writePointer(claim: RunClaim, patch: Partial<Pick<Task, 'requestSpanId' | 'segmentId'>>): boolean {
    try {
      return Boolean(this.ports.store.updateIf(claim.taskId, runCondition(claim), patch))
    } catch {
      return false
    }
  }

  private collabMark(run: ClaimedRun): { collabProtocol?: 'b1' } {
    return run.collabProtocol === 'b1' && this.ports.isMcpLeaderForCollabSpan(run.task, run.backend) ? { collabProtocol: 'b1' } : {}
  }

  private project(run: ClaimedRun, spanId: string, leaderCapable: boolean, reducer: (ledger: DispatchLedger | undefined) => DispatchLedger | undefined): void {
    this.ports.mutateLedger(run.task.id, spanId, reducer, { notify: false, leaderCapable, exempt: false, runId: run.claim.runId })
  }

  /** 跨度内是否还有未完成、未送达或失败未恢复（含自动重试退避中）的交付 */
  private hasOutstandingDeliveries(spanId: string, ledger: DispatchLedger | undefined, childTasks: readonly Task[]): boolean {
    const childrenById = new Map(childTasks.map((c) => [c.id, c]))
    const spanRecords = (ledger?.records ?? []).filter((r) => r.requestSpanId === spanId)
    const isChildResolved = (child: Task, rec?: DispatchRecord): boolean => {
      const undelivered = Boolean(child.delegateSourceRunId && !child.delegateDeliveredAt)
      if (child.status === 'done') {
        return !undelivered || Boolean(rec?.channel === 'borrow' && rec.borrowId && this.ports.isBorrowDone(rec.borrowId))
      }
      return child.status === 'cancelled' && !undelivered
    }
    const recoveredRequestKeys = new Set<string>()
    for (const rec of spanRecords) {
      if (rec.state !== 'linked' || !rec.childTaskId) continue
      const child = childrenById.get(rec.childTaskId)
      if (child && child.status === 'done' && isChildResolved(child, rec)) recoveredRequestKeys.add(rec.requestKey)
    }
    const checkedChildIds = new Set<string>()
    for (const rec of spanRecords) {
      if (rec.state === 'accepted') return true
      if (rec.state === 'abandoned') continue
      if (rec.state === 'build_failed') {
        if (!recoveredRequestKeys.has(rec.requestKey)) return true
        continue
      }
      if (rec.state === 'linked') {
        if (!rec.childTaskId) return true
        checkedChildIds.add(rec.childTaskId)
        const child = childrenById.get(rec.childTaskId)
        if (!child) continue
        if (child.status === 'failed' && !this.ports.isChildTerminalSettled(child)) return true
        if (child.status === 'failed' && !recoveredRequestKeys.has(rec.requestKey)) return true
        if (!isChildResolved(child, rec)) return true
      }
    }
    for (const child of childTasks) {
      if (checkedChildIds.has(child.id)) continue
      if (child.requestSpanId !== spanId) continue
      if (child.investigation || child.council || child.consult) continue
      if (!isChildResolved(child)) return true
    }
    return false
  }
}

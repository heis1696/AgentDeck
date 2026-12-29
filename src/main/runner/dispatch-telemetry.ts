// 派单账本写入：旁路记账单点、批次号解析、建单器的记账端口与子单执行尝试回写。
import {
  createDispatchBatchId,
  createDispatchId,
  deriveSegmentId,
  makePromptExcerpt,
  markSpanDegraded,
  openRequestSpan,
  readDispatchDeliveryIdentity,
  recordDispatchAbandoned,
  recordDispatchAccepted,
  recordDispatchAttempt,
  recordDispatchBuildFailed,
  recordDispatchDedupHit,
  recordDispatchLinked,
  recordDispatchRejection,
  type DispatchAttemptKind,
  type DispatchLedger
} from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import { normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../../shared/write-scope'
import { isOfficeTask } from '../agent-sessions'
import type { AgentBackend } from '../backends/types'
import { computeDispatchRequestKey, computePromptDigest } from '../dispatch-ledger'
import { findDispatchDelivery, issueDispatchDelivery, type DispatchDeliveryMatch } from '../dispatch-delivery'
import { readChildDispatchVersion, type DispatchAcceptInput, type DispatchAcceptedIdentity, type DispatchDeliveryAdmission, type DispatchTelemetryPort } from '../execution/child-delivery'
import type { DispatchLedgerMutationResult, TaskExpectation, TaskStore } from '../store'
import type { RecoveryState } from './recovery-state'
import type { RunScope, TaskScope } from './scopes'

/** 本模块先于 RunScopes / TaskScopes / 派单恢复装配（建单器构造时就要记账端口），状态一律经函数现取 */
export interface DispatchTelemetryPorts {
  readonly store: Pick<TaskStore, 'get' | 'tryMutateDispatchLedger'>
  runScope(taskId: string, runId: string): RunScope
  peekRunScope(runId: string): RunScope | undefined
  taskScope(taskId: string): TaskScope
  peekTaskScope(taskId: string): TaskScope | undefined
  taintDispatch: RecoveryState['taint']
  isDispatchIdentityExempt(task: Task): boolean
  isLeaderCapable(task: Task, backend: AgentBackend | undefined): boolean
  backendOf(backendId: Task['backend']): AgentBackend | undefined
  /** 纯派单账变更的窄推送 */
  emitTaskUpdated(task: Task): void
}

export class DispatchTelemetry {
  constructor(private readonly ports: DispatchTelemetryPorts) {}

  /** 纯事务内补投影辅助（零额外 store 读）：仅当跨度等于当前指针且账中缺失时补一条 inherited 投影 */
  ensureSpanProjectionIfCurrent(
    ledger: DispatchLedger | undefined,
    task: Task,
    spanId: string,
    opts: { runId?: string; leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedger | undefined {
    if (!spanId || opts.exempt || isOfficeTask(task) || task.meetingId) return ledger
    if (ledger?.spans.some((s) => s.id === spanId)) return ledger
    if (task.requestSpanId?.trim() !== spanId) return ledger
    const segmentId = task.segmentId?.trim() || deriveSegmentId(task.id)
    return openRequestSpan(ledger, {
      id: spanId,
      segmentId,
      origin: 'inherited',
      ...(task.trigger ? { trigger: task.trigger } : {}),
      openedAt: Date.now(),
      ...(opts.runId ? { openedRunId: opts.runId } : {}),
      ...(opts.leaderCapable ? { leaderCapable: true } : {})
    })
  }

  /** 旁路派单账写入单点：统一经 store.tryMutateDispatchLedger 原子提交；失败不抛错、尽力标记 degraded；
   *  纯账变更只发窄 task:updated 推送（不走 pushTask）。
   *  opts.retryOriginalOnFailure=true（D1 recordAccepted 专属）：首写失败时先记 degraded 待补标，
   *  再以同一 reducer（同一 dispatchId）幂等重试一次受理写并顺带落盘 degraded，返回最终提交结果。 */
  mutateDispatchLedgerBestEffort(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts: { notify?: boolean; expected?: TaskExpectation; leaderCapable?: boolean; exempt?: boolean; runId?: string; retryOriginalOnFailure?: boolean } = {}
  ): DispatchLedgerMutationResult {
    const applyPendingDegraded = (next: DispatchLedger | undefined): DispatchLedger | undefined => {
      const pending = this.ports.peekTaskScope(taskId)?.degradedSpans
      if (!pending?.size || !next) return next
      let cur: DispatchLedger = next
      for (const sid of pending) cur = markSpanDegraded(cur, sid)
      return cur
    }
    const clearAppliedDegraded = (ledger: DispatchLedger | undefined) => {
      const pending = this.ports.peekTaskScope(taskId)?.degradedSpans
      if (!pending?.size || !ledger) return
      for (const sid of [...pending]) {
        if (ledger.spans.some((s) => s.id === sid && s.degraded === true)) pending.delete(sid)
      }
    }
    const publishCommit = (result: DispatchLedgerMutationResult) => {
      clearAppliedDegraded(result.ledger)
      if (result.changed && result.task && opts.notify !== false) {
        try { this.ports.emitTaskUpdated(result.task) } catch (error) {
          console.error('[DispatchTelemetry] Failed to publish committed dispatch ledger', taskId, error)
        }
      }
    }

    const res = this.ports.store.tryMutateDispatchLedger(
      taskId,
      (current, task) => applyPendingDegraded(reducer(current, task)),
      opts.expected
    )
    if (res.ok) {
      publishCommit(res)
      return res
    }

    let degradedSpanId = spanId?.trim()
    if (!degradedSpanId) {
      try { degradedSpanId = this.ports.store.get(taskId)?.requestSpanId?.trim() } catch {}
    }
    if (degradedSpanId) {
      this.ports.taskScope(taskId).degradedSpans.add(degradedSpanId)
    }
    if (opts.retryOriginalOnFailure) {
      const retry = this.ports.store.tryMutateDispatchLedger(
        taskId,
        (current, task) => applyPendingDegraded(reducer(current, task)),
        opts.expected
      )
      if (retry.ok) publishCommit(retry)
      return retry
    }
    if (degradedSpanId) {
      const fallback = this.ports.store.tryMutateDispatchLedger(taskId, (current, task) => {
        const base = this.ensureSpanProjectionIfCurrent(current, task, degradedSpanId!, {
          runId: opts.runId ?? task.runId,
          leaderCapable: opts.leaderCapable,
          exempt: opts.exempt
        })
        return applyPendingDegraded(base)
      })
      if (fallback.ok) publishCommit(fallback)
    }
    return res
  }

  /** 按当前逻辑回合（openTurn 签发）惰性解析或创建 batchId；同一逻辑回合内所有受理复用同一 batchId */
  resolveBatchForAccept(taskId: string, originRunId: string): { batchId: string; originTurnId?: string } {
    const run = this.ports.runScope(taskId, originRunId)
    const turnId = run.logicalTurnId
    if (!run.dispatchBatch || run.dispatchBatch.turnId !== turnId) run.dispatchBatch = { turnId, batchId: createDispatchBatchId() }
    return { batchId: run.dispatchBatch.batchId, ...(turnId ? { originTurnId: turnId } : {}) }
  }

  private persistAcceptance(
    input: DispatchAcceptInput,
    delivery?: DispatchDeliveryMatch & { leaderVersion: string; expected: TaskExpectation }
  ): { identity?: DispatchAcceptedIdentity; admission: DispatchDeliveryAdmission } {
    const unavailable = { admission: { kind: 'unavailable' as const } }
    const leader = this.ports.store.get(input.taskId)
    if (!leader || this.ports.isDispatchIdentityExempt(leader)) return unavailable
    const spanId = leader.requestSpanId?.trim()
    if (!spanId) return unavailable
    const segmentId = leader.segmentId?.trim() || deriveSegmentId(leader.id)
    const leaderCapable = this.ports.isLeaderCapable(leader, this.ports.backendOf(leader.backend))
    const { batchId, originTurnId } = this.resolveBatchForAccept(input.taskId, input.originRunId)
    const retryOfRunId = this.ports.peekRunScope(input.originRunId)?.retryOfRunId
    const dispatchId = createDispatchId()
    const deliveryIdentity = delivery && issueDispatchDelivery(delivery.deliveryId, delivery.payloadFingerprint)
    const normalizedWriteScope = input.writeScope?.length
      ? normalizeWriteScope(input.writeScope, { platform: process.platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
      : []
    const promptDigest = computePromptDigest(input.prompt)
    const promptExcerpt = makePromptExcerpt(input.prompt)
    const now = Date.now()
    let resolvedSegmentId = segmentId
    const deliveryCheck = { current: false }
    const res = this.mutateDispatchLedgerBestEffort(
      input.taskId,
      spanId,
      (ledger, latestTask) => {
        if (isOfficeTask(latestTask) || latestTask.meetingId) return ledger
        const liveSpanId = latestTask.requestSpanId?.trim()
        if (!liveSpanId) return ledger
        if (delivery) {
          if (readChildDispatchVersion(latestTask, (id) => this.ports.store.get(id)) !== delivery.leaderVersion) return ledger
          deliveryCheck.current = true
          if (findDispatchDelivery(ledger, delivery, input.originRunId, true).kind !== 'new') return ledger
        }
        const liveSegmentId = latestTask.segmentId?.trim() || deriveSegmentId(latestTask.id)
        resolvedSegmentId = liveSegmentId
        const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, liveSpanId, {
          runId: input.originRunId,
          leaderCapable,
          exempt: false
        })
        const requestKey = computeDispatchRequestKey({
          leaderTaskId: input.taskId,
          requestSpanId: liveSpanId,
          segmentId: liveSegmentId,
          agentId: input.requestKeyAgentId,
          prompt: input.prompt
        })
        return recordDispatchAccepted(base, {
          dispatchId,
          ...deliveryIdentity,
          ...(delivery?.deliveryId ? { deliveryExplicit: true } : {}),
          requestSpanId: liveSpanId,
          batchId,
          originRunId: input.originRunId,
          ...(originTurnId ? { originTurnId } : {}),
          ...(retryOfRunId ? { retryOfRunId } : {}),
          requestKey,
          channel: input.channel,
          ...(input.channel === 'mcp' ? { protectable: true } : {}),
          ...(normalizedWriteScope.length ? { writeScope: normalizedWriteScope } : {}),
          ...(input.borrowId ? { borrowId: input.borrowId } : {}),
          to: input.to,
          ...(input.agentId ? { agentId: input.agentId } : {}),
          promptDigest,
          promptExcerpt,
          ...(input.taskType ? { taskType: input.taskType } : {}),
          acceptedAt: now
        })
      },
      { leaderCapable, exempt: false, runId: input.originRunId, retryOriginalOnFailure: true, expected: delivery?.expected }
    )
    if (!res.ok) return unavailable
    const committed = res.ledger?.records.find((r) => r.dispatchId === dispatchId)
    if (!committed) {
      const existing = delivery && deliveryCheck.current && findDispatchDelivery(res.ledger, delivery, input.originRunId, true)
      return existing && existing.kind !== 'new' ? { admission: existing } : unavailable
    }
    const identity = { dispatchId, requestSpanId: committed.requestSpanId, segmentId: resolvedSegmentId, batchId: committed.batchId }
    const persistedDelivery = readDispatchDeliveryIdentity(committed)
    if (!persistedDelivery) return delivery ? unavailable : { identity, ...unavailable }
    const receipt = { ...identity, ...persistedDelivery }
    return { identity: receipt, admission: { kind: 'accepted', identity: receipt } }
  }

  /** 兼容采集与持久受理共用一次事务归约。 */
  createDispatchTelemetryPort(): DispatchTelemetryPort {
    return {
      recordAccepted: (input) => this.persistAcceptance(input).identity ?? null,
      acceptDelivery: (input, delivery) => this.persistAcceptance(input, delivery).admission,
      recordLinked: (taskId, requestSpanId, dispatchId, childTaskId, linkedAt) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchLinked(ledger, { dispatchId, childTaskId, linkedAt })
        )
      },
      recordBuildFailed: (taskId, requestSpanId, dispatchId, failReason) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchBuildFailed(ledger, { dispatchId, ...(failReason ? { failReason } : {}) })
        )
      },
      recordAbandoned: (taskId, requestSpanId, dispatchId, reason) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchAbandoned(ledger, { dispatchId, ...(reason ? { reason } : {}) })
        )
      },
      recordGuardRejection: (taskId, requestSpanId, reason, at) => {
        const leader = this.ports.store.get(taskId)
        if (!leader || this.ports.isDispatchIdentityExempt(leader)) return
        const leaderCapable = this.ports.isLeaderCapable(leader, this.ports.backendOf(leader.backend))
        this.mutateDispatchLedgerBestEffort(
          taskId,
          requestSpanId,
          (ledger, latestTask) => {
            const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, requestSpanId, {
              runId: latestTask.runId,
              leaderCapable,
              exempt: false
            })
            return recordDispatchRejection(base, { requestSpanId, code: 'guard', reason, at })
          },
          { leaderCapable, exempt: false }
        )
      },
      recordDedupHit: (taskId, requestSpanId, childTaskId, dispatchId) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchDedupHit(ledger, { childTaskId, ...(dispatchId ? { dispatchId } : {}) })
        )
      }
    }
  }

  /** 子单两处认领成功后向父单派单账幂等回写执行尝试（静默落空，不触发接力调度、借调结算或 Issue 评论） */
  recordChildDispatchAttempt(
    child: Task,
    childRunId: string,
    entry: 'run' | 'followup',
    opts: { isAutoRetry?: boolean; followUpOrigin?: 'user' } = {}
  ): void {
    const parentTaskId = child.parentTaskId?.trim()
    const dispatchId = child.dispatchId?.trim()
    if (!parentTaskId || !dispatchId || !childRunId) return
    const parent = this.ports.store.get(parentTaskId)
    if (!parent || this.ports.isDispatchIdentityExempt(parent)) return
    const targetRecord = parent.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    const fallbackSpanId = targetRecord?.requestSpanId ?? child.requestSpanId?.trim() ?? parent.requestSpanId?.trim()
    const startedAt = child.startedAt ?? Date.now()
    const res = this.mutateDispatchLedgerBestEffort(parentTaskId, fallbackSpanId, (ledger) => {
      if (!ledger) return ledger
      const rec = ledger.records.find((r) => r.dispatchId === dispatchId)
      if (!rec) return ledger
      const hasAttempts = Boolean(rec.attempts?.first || (rec.attempts?.recent.length ?? 0) > 0)
      const kind: DispatchAttemptKind = !hasAttempts
        ? 'initial'
        : entry === 'followup'
          ? (opts.followUpOrigin === 'user' ? 'user_followup' : 'followup')
          : (opts.isAutoRetry ? 'auto_retry' : 'rerun')
      return recordDispatchAttempt(ledger, {
        dispatchId,
        childTaskId: child.id,
        childRunId,
        kind,
        startedAt
      })
    })
    // R6-1：尝试写账失败给该记录打任务级内存污点，防止后续追问因首跑缺失被误判成 initial 而获得保护
    if (!res.ok) {
      this.ports.taintDispatch(parentTaskId, dispatchId, '子单执行尝试写账失败')
    }
  }
}

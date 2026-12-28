// 收编：把上一次运行派出、仍可沿用的子单转到当前运行名下。
import {
  adoptDispatchRecord,
  effectiveDelegateOwner,
  effectiveDispatchRecordOwner,
  isDispatchExecutionProtected,
  isolateDispatchRecord,
  recordDispatchLinked,
  type DispatchAdoptionTrigger,
  type DispatchRecoveryMode
} from '../../shared/dispatch-identity'
import { runCondition, type RunClaim } from '../execution/identity'
import { findHandoffSuccessor } from '../handoff'
import { sameExecutionOwner } from '../store'
import type { RecoveryPorts, RecoveryState, RunHandoff } from './recovery-state'

export interface RecoveryContext {
  readonly state: RecoveryState
  readonly ports: RecoveryPorts
}

export type AdoptOutcome =
| { kind: 'skip' }
| { kind: 'unsettled_accepted' }
| { kind: 'transfer_failed'; dispatchId: string; reason: string }
| { kind: 'abandoned_building'; dispatchId: string; worker: string; reason?: string }
| { kind: 'manual_check'; dispatchId: string; childId?: string; worker: string; reason: string }
| { kind: 'adopted_active'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }
| { kind: 'adopted_delivered'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }

/** 原子收编单条记录：在单次 store.transaction 内重读并同步转移 child.delegateOwnerRunId 与 ledger.ownerRunId/adoptions；
 *  内存登记在事务提交后、二次核对 owner 通过时才执行。区分「明确不可复用(skip)」与「本次转移失败(transfer_failed)」。 */
export function tryAdoptSingleRecord(
  { state, ports }: RecoveryContext,
  taskId: string,
  claim: RunClaim,
  dispatchId: string,
  trigger: DispatchAdoptionTrigger,
  sourceRunIds: readonly string[]
): AdoptOutcome {
  if (ports.isShuttingDown() || !ports.isCurrentRun(claim)) return { kind: 'skip' }
  const expectedLeader = runCondition(claim)
  const now = Date.now()
  const ABORT_ROLLBACK = Symbol('adopt-rollback')

  type TxOutcome =
    | { kind: 'skip' }
    | { kind: 'unsettled_accepted' }
    | { kind: 'transfer_failed'; dispatchId: string; reason: string }
    | { kind: 'abandoned_building'; dispatchId: string; worker: string; reason?: string }
    | { kind: 'isolated_multi'; dispatchId: string; worker: string; reason: string }
    | { kind: 'manual_check'; dispatchId: string; childId?: string; worker: string; reason: string }
    | { kind: 'adopted_active'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode; prompt: string }
    | { kind: 'adopted_delivered'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }

  let txOutcome: TxOutcome = { kind: 'skip' }
  try {
    txOutcome = ports.store.transaction((tx): TxOutcome => {
      const liveLeader = tx.get(taskId)
      if (!liveLeader || liveLeader.status !== 'running' || liveLeader.runId !== claim.runId || !sameExecutionOwner(liveLeader.executionOwner, claim.owner)) {
        return { kind: 'skip' }
      }
      const allTasks = tx.list()
      if (findHandoffSuccessor(allTasks, liveLeader)) return { kind: 'skip' }
      let workingLedger = liveLeader.dispatchLedger
      if (!workingLedger) return { kind: 'skip' }
      let liveRec = workingLedger.records.find((r) => r.dispatchId === dispatchId)
      if (!liveRec || liveRec.channel !== 'mcp' || liveRec.protectable !== true) return { kind: 'skip' }
      const owner = effectiveDispatchRecordOwner(liveRec)
      if (!owner || !sourceRunIds.includes(owner)) return { kind: 'skip' }
      if (liveRec.state === 'build_failed') return { kind: 'skip' }
      if (liveRec.state === 'abandoned') {
        return { kind: 'abandoned_building', dispatchId, worker: liveRec.to, ...(liveRec.failReason ? { reason: liveRec.failReason } : {}) }
      }
      const taint = state.taintOf(taskId, dispatchId)
      if (liveRec.isolated !== undefined) {
        return { kind: 'manual_check', dispatchId, ...(liveRec.childTaskId ? { childId: liveRec.childTaskId } : {}), worker: liveRec.to, reason: liveRec.isolated.reason }
      }

      let ledgerDirty = false
      // D1：未 linked 的 accepted 记录先按子单 dispatchId 反查；唯一命中修复关联，多条命中隔离
      if (liveRec.state === 'accepted') {
        const matches = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === dispatchId)
        if (matches.length === 0) return { kind: 'unsettled_accepted' }
        if (matches.length > 1) {
          const reason = '受理关联反查命中多条子单，隔离待人工核对'
          const isoLedger = isolateDispatchRecord(workingLedger, { dispatchId, reason, at: now })
          if (isoLedger !== workingLedger) {
            tx.update(taskId, { dispatchLedger: isoLedger }, expectedLeader)
          }
          return { kind: 'isolated_multi', dispatchId, worker: liveRec.to, reason }
        }
        const repaired = recordDispatchLinked(workingLedger, {
          dispatchId,
          childTaskId: matches[0].id,
          linkedAt: matches[0].createdAt ?? now
        })
        if (repaired === workingLedger) {
          return { kind: 'transfer_failed', dispatchId, reason: '受理关联修复未生效' }
        }
        workingLedger = repaired
        ledgerDirty = true
        liveRec = workingLedger.records.find((r) => r.dispatchId === dispatchId)!
      }

      const commitRepairedIfNeeded = () => {
        if (ledgerDirty) tx.update(taskId, { dispatchLedger: workingLedger }, expectedLeader)
      }
      const isolateInTx = (reason: string, childId?: string): TxOutcome => {
        const isoLedger = isolateDispatchRecord(workingLedger, { dispatchId, reason, at: now })
        if (isoLedger !== workingLedger) {
          tx.update(taskId, { dispatchLedger: isoLedger }, expectedLeader)
        } else {
          commitRepairedIfNeeded()
        }
        return { kind: 'manual_check', dispatchId, ...(childId ? { childId } : {}), worker: liveRec!.to, reason }
      }

      const childId = liveRec.childTaskId
      const liveChild = childId ? tx.get(childId) : undefined
      if (!liveChild || liveChild.parentTaskId !== taskId || (liveChild.dispatchId && liveChild.dispatchId !== dispatchId)) {
        return isolateInTx('子单缺失或身份不匹配，隔离待人工核对', childId)
      }
      if (liveChild.dispatchHold === true) {
        commitRepairedIfNeeded()
        return { kind: 'abandoned_building', dispatchId, worker: liveRec.to, reason: '子单仍在建单门禁中' }
      }
      if (liveChild.status === 'cancelled') {
        commitRepairedIfNeeded()
        return { kind: 'skip' }
      }
      const liveChildOwner = effectiveDelegateOwner(liveChild)
      if (liveChildOwner && liveChildOwner !== owner) {
        commitRepairedIfNeeded()
        if (liveChildOwner === claim.runId) {
          return { kind: 'transfer_failed', dispatchId, reason: '子单归属与派单账归属不一致' }
        }
        return { kind: 'skip' }
      }

      const linkedToChildCount = workingLedger.records.filter((r) => r.state === 'linked' && r.childTaskId === liveChild.id).length
      const childrenWithSameDispatch = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === dispatchId).length
      const uniquelyLinked = linkedToChildCount === 1 && childrenWithSameDispatch <= 1
      const autoRetryOfRunId = liveChild.status === 'queued' && !liveChild.runId
        ? ports.autoRetryFromRunId(liveChild.id)
        : (liveChild.status === 'failed' && ports.hasPendingRetry(liveChild.id) ? liveChild.runId : undefined)
      const protectedOk = isDispatchExecutionProtected(liveRec, liveChild, {
        autoRetryOfRunId,
        uniquelyLinked,
        tainted: Boolean(taint)
      })
      if (!protectedOk) {
        if (taint) return isolateInTx(taint, liveChild.id)
        commitRepairedIfNeeded()
        return { kind: 'skip' }
      }

      const hasBarrier = liveRec.barrier !== undefined
      const alreadyDelivered = Boolean(liveChild.delegateDeliveredAt)
      const isInFlight = liveChild.status === 'queued'
        || liveChild.status === 'running'
        || (liveChild.status === 'failed' && ports.hasPendingRetry(liveChild.id))
      const childBranch = liveChild.worktree?.branch
      const inPendingBranches = Boolean(childBranch && liveLeader.integration?.pendingBranches?.includes(childBranch))
      const hasGitEvidence = Boolean(
        liveChild.worktree?.mergedAt
        || liveChild.worktree?.mergedIntoBranch
        || liveChild.gitOperation !== undefined
        || inPendingBranches
      )

      const mode = state.adoptionMode(taskId, claim.runId, liveLeader.requestSpanId, liveRec)

      if (alreadyDelivered) {
        if (hasBarrier || taint) {
          if (taint) return isolateInTx(taint, liveChild.id)
          commitRepairedIfNeeded()
          return { kind: 'skip' }
        }
        const nextLedger = adoptDispatchRecord(workingLedger, { dispatchId, fromRunId: owner, toRunId: claim.runId, at: now, trigger, mode })
        if (nextLedger === workingLedger) {
          commitRepairedIfNeeded()
          return { kind: 'transfer_failed', dispatchId, reason: '收编状态未变更' }
        }
        const updatedChild = tx.update(liveChild.id, { delegateOwnerRunId: claim.runId }, { delegateOwnerRunId: owner })
        if (!updatedChild) {
          commitRepairedIfNeeded()
          return { kind: 'transfer_failed', dispatchId, reason: '子单归属条件写落空' }
        }
        const updatedLeader = tx.update(taskId, { dispatchLedger: nextLedger }, expectedLeader)
        if (!updatedLeader) throw ABORT_ROLLBACK
        return { kind: 'adopted_delivered', dispatchId, childId: liveChild.id, worker: liveRec.to, status: liveChild.status, mode }
      }

      if (hasBarrier || taint || (!isInFlight && hasGitEvidence)) {
        const reason = hasBarrier
          ? '已存在审核或集成恢复屏障，保留现场待人工核对'
          : taint
            ? taint
            : '子单已存在合入或 Git 操作证据，保留现场待人工核对'
        return isolateInTx(reason, liveChild.id)
      }

      const nextLedger = adoptDispatchRecord(workingLedger, { dispatchId, fromRunId: owner, toRunId: claim.runId, at: now, trigger, mode })
      if (nextLedger === workingLedger) {
        commitRepairedIfNeeded()
        return { kind: 'transfer_failed', dispatchId, reason: '收编状态未变更' }
      }
      const updatedChild = tx.update(liveChild.id, { delegateOwnerRunId: claim.runId }, { delegateOwnerRunId: owner })
      if (!updatedChild) {
        commitRepairedIfNeeded()
        return { kind: 'transfer_failed', dispatchId, reason: '子单归属条件写落空' }
      }
      const updatedLeader = tx.update(taskId, { dispatchLedger: nextLedger }, expectedLeader)
      if (!updatedLeader) throw ABORT_ROLLBACK
      return {
        kind: 'adopted_active',
        dispatchId,
        childId: liveChild.id,
        worker: liveRec.to,
        status: liveChild.status,
        mode,
        prompt: liveChild.prompt
      }
    })
  } catch (error) {
    if (error === ABORT_ROLLBACK) {
      return { kind: 'transfer_failed', dispatchId, reason: '领队派单账条件写落空' }
    }
    console.error('[TaskRunner] tryAdoptSingleRecord failed', taskId, dispatchId, error)
    const msg = error instanceof Error ? error.message : String(error)
    return { kind: 'transfer_failed', dispatchId, reason: `收编事务异常（${msg}）` }
  }

  if (txOutcome.kind === 'isolated_multi') {
    state.taint(taskId, dispatchId, txOutcome.reason)
    const latestLeader = ports.store.get(taskId)
    if (latestLeader) ports.emitTaskUpdated(latestLeader)
    return { kind: 'manual_check', dispatchId: txOutcome.dispatchId, worker: txOutcome.worker, reason: txOutcome.reason }
  }
  if (txOutcome.kind === 'manual_check') {
    const latestLeader = ports.store.get(taskId)
    if (latestLeader) ports.emitTaskUpdated(latestLeader)
    return txOutcome
  }
  if (txOutcome.kind === 'adopted_delivered') {
    const latestLeader = ports.store.get(taskId)
    if (latestLeader) ports.emitTaskUpdated(latestLeader)
    const latestChild = ports.store.get(txOutcome.childId)
    if (latestChild) ports.emitTaskUpdated(latestChild)
    return txOutcome
  }
  if (txOutcome.kind === 'adopted_active') {
    // 原子性契约：内存登记放在事务提交之后，登记前再核一次 owner 与当前 claim
    const postChild = ports.store.get(txOutcome.childId)
    if (ports.isCurrentRun(claim) && postChild && effectiveDelegateOwner(postChild) === claim.runId) {
      ports.recordRecoveredSpawn(taskId, {
        childId: postChild.id,
        dispatchId: txOutcome.dispatchId,
        call: { to: txOutcome.worker, prompt: txOutcome.prompt },
        mode: txOutcome.mode
      })
    }
    const latestLeader = ports.store.get(taskId)
    if (latestLeader) ports.emitTaskUpdated(latestLeader)
    if (postChild) ports.emitTaskUpdated(postChild)
    return {
      kind: 'adopted_active',
      dispatchId: txOutcome.dispatchId,
      childId: txOutcome.childId,
      worker: txOutcome.worker,
      status: txOutcome.status,
      mode: txOutcome.mode
    }
  }
  return txOutcome
}

export function recordAdoptOutcome(handoff: RunHandoff, outcome: AdoptOutcome): void {
  if (outcome.kind === 'adopted_active') {
    handoff.failedAdoptionReasons.delete(outcome.dispatchId)
    if (!handoff.adoptedRecords.some((a) => a.dispatchId === outcome.dispatchId)) {
      handoff.adoptedRecords.push({
        dispatchId: outcome.dispatchId,
        childId: outcome.childId,
        worker: outcome.worker,
        status: outcome.status,
        mode: outcome.mode
      })
    }
  } else if (outcome.kind === 'adopted_delivered') {
    handoff.failedAdoptionReasons.delete(outcome.dispatchId)
    handoff.adoptedDeliveredIds.add(outcome.dispatchId)
  } else if (outcome.kind === 'manual_check') {
    handoff.failedAdoptionReasons.delete(outcome.dispatchId)
    if (!handoff.manualCheckRecords.some((m) => m.dispatchId === outcome.dispatchId)) {
      handoff.manualCheckRecords.push({
        dispatchId: outcome.dispatchId,
        ...(outcome.childId ? { childId: outcome.childId } : {}),
        worker: outcome.worker,
        reason: outcome.reason
      })
    }
  } else if (outcome.kind === 'abandoned_building') {
    handoff.failedAdoptionReasons.delete(outcome.dispatchId)
    if (!handoff.abandonedBuildingRecords.some((a) => a.dispatchId === outcome.dispatchId)) {
      handoff.abandonedBuildingRecords.push({
        dispatchId: outcome.dispatchId,
        worker: outcome.worker,
        ...(outcome.reason ? { reason: outcome.reason } : {})
      })
    }
  } else if (outcome.kind === 'transfer_failed') {
    handoff.failedAdoptionReasons.set(outcome.dispatchId, outcome.reason)
  }
}

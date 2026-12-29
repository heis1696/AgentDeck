// 续聊认领与认领后的同步准备。
import type { RecoveryHandoffTicket } from '../../../shared/dispatch-identity'
import { createExecutionOwner } from '../../persistence'
import { followUpEventId, followUpFingerprint, matchesFollowUpEvent } from '../../pending-follow-up'
import { sameExecutionOwner } from '../../store'
import type { PendingFollowUp, Task } from '../../../shared/types'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import { runCondition } from '../../execution/identity'
import type { FollowUpClaimPorts } from './ports'
import type { AdmittedFollowUp, ClaimedFollowUp, FollowUpInternalOptions, PendingAttempt } from './state'

export function matchesAttempt(taskId: string, item: PendingFollowUp, attempt: PendingAttempt): boolean {
  const original = attempt.item
  return taskId === attempt.taskId && item.id === original.id && item.attemptId === original.attemptId &&
    item.createdAt === original.createdAt && item.updatedAt === original.updatedAt &&
    item.retryUncertain === original.retryUncertain && sameExecutionOwner(item.owner, original.owner) &&
    item.fingerprint === original.fingerprint && item.fingerprint === followUpFingerprint(taskId, item)
}

function bindPendingRun(task: Task, attempt: PendingAttempt, runId: string): PendingFollowUp[] | undefined {
  const queue = task.pendingFollowUps ?? []
  const item = queue.find(entry => entry.id === attempt.item.id)
  if (!item || item.state !== 'sending' || item.runId || item.receipt || !matchesAttempt(task.id, item, attempt)) return
  return queue.map(entry => entry === item ? { ...item, runId } : entry)
}

export function acceptPendingRun(ports: FollowUpClaimPorts, follow: ClaimedFollowUp): boolean {
  const { claim, userEvent, opts } = follow
  const attempt = opts?.pendingAttempt
  if (!attempt || !userEvent) return false
  return ports.store.transaction(tx => {
    const task = tx.get(claim.taskId)
    if (!task || task.deliveryTransferToTaskId) return false
    const queue = task.pendingFollowUps ?? []
    const item = queue.find(entry => entry.id === attempt.item.id)
    if (!item || item.state !== 'sending' || item.receipt || item.runId !== claim.runId ||
      !matchesAttempt(task.id, item, attempt) || !matchesFollowUpEvent(item, userEvent)) return false
    const accepted: PendingFollowUp = {
      ...item, state: 'accepted',
      receipt: { runId: claim.runId, eventId: userEvent.eventId!, eventSeq: userEvent.seq }
    }
    return !!tx.update(task.id, { pendingFollowUps: queue.map(entry => entry === item ? accepted : entry) }, runCondition(claim))
  })
}

export async function beginFollowUpRun(
  ports: FollowUpClaimPorts,
  follow: AdmittedFollowUp,
  runId: string,
  internalOpts?: FollowUpInternalOptions
): Promise<{ claim: RunClaim; runFeedbackState: RunFeedbackState; reservedTicket: RecoveryHandoffTicket | null; userEvent?: ClaimedFollowUp['userEvent'] } | null> {
  const { taskId, task, message, opts, backend, hostCtx, wantsHandoff } = follow
  if (ports.shuttingDown) return null
  ports.doomWindows.forget(taskId)
  // Claim exactly the record this follow-up was built from. Only a
  // committed claim may start the backend; a Task that already moved on
  // (another instance, an explicit cancel, a newer Run) is left untouched.
  const pending = opts?.pendingAttempt
  if (pending && pending.item.fingerprint !== followUpFingerprint(taskId, { content: message, relay: opts?.relay })) return null
  const owner = pending?.item.owner ?? createExecutionOwner()
  const claimed = ports.store.claimRun(taskId, {
    status: task.status,
    runId: task.runId,
    executionOwner: task.executionOwner,
    phaseIndex: task.phaseIndex
  }, runId, owner, {
    startedAt: Date.now(),
    ...(task.predictionRunModel ? { predictionRunModel: undefined } : {}),
    ...(!task.delegationTransport ? { delegationTransport: hostCtx.transport } : {}),
    // A follow-up on the same compatibility Task is still a new Goal
    // phase. Advance the phase index so maxRuns/runCount account for
    // continuation turns instead of remaining pinned at phase zero.
    ...(task.goalId ? { phaseIndex: (task.phaseIndex ?? 0) + 1 } : {}),
    // 对子单追问（领队经 agentdeck_followup_worker 发起）时清掉上一轮的交付标记：
    // 崩溃恢复对账据此知道新追问的结果尚未交付领队，重启后按未确认派单回执兜底。
    ...(task.parentTaskId ? { delegateDeliveredAt: undefined } : {}),
    ...(opts?.thinking ? {
      thinking: opts.thinking,
      thinkingSource: opts.thinkingSource ?? 'user',
      thinkingReason: opts.thinkingReason?.trim().slice(0, 120) || undefined,
      skipTriage: undefined
    } : {}),
    endedAt: undefined,
    error: undefined,
    failure: undefined,
    // 仅非完工收官（paused / blocked）在追问启动时清旧，避免排障或确认后残留旧暂止/受阻状态；
    // 已声明全部完工（all_done）的最终阶段追问保留收官结论，防止追问完成后回退为「未声明是否完工」
    //（若追问回合实际重新发起阶段接力，由 settleRelayConclusion 的 handedOff 分支清除；若重新申报收官则直接覆盖）。
    ...(task.relayConclusion && task.relayConclusion.status !== 'all_done' ? { relayConclusion: undefined } : {}),
    // 防御性清残留后台等待态（配合 cancel 清理，避免立即发送后残留上一回合横幅）
    ...(task.backgroundWait ? { backgroundWait: undefined } : {}),
    // 防御性清残留挂起态（正常收尾 / 异常退出都不得带入新回合）
    ...(task.suspended ? { suspended: undefined } : {})
  }, pending ? (tx, current) => pending.guard(current, tx.list()) ? bindPendingRun(current, pending, runId) : undefined : undefined)
  if (!claimed) return null
  const claim: RunClaim = { taskId, runId, owner }
  let failReasonPrefix = '续聊启动失败'
  try {
    ports.sealInvestigationTask(taskId)
    const { collabProtocol, reservedTicket, feedback } = ports.openClaimedRun(claim, backend, 'reuse')
    ports.runtimeStatus?.beginRun(taskId, runId, 'preparing', {
      detail: '认领续聊回合与准备历史上下文',
      clearReply: true
    })
    // 只有用户普通续聊算新需求；显式接力与自动化续聊沿用原跨度
    const userSpanStamp = ports.requestSpans.stampFollowUp({ claim, task: claimed, backend, collabProtocol }, {
      newRequest: opts?.origin === 'user' && !wantsHandoff,
      superseded: internalOpts?.supersededPreviousRun === true,
      previousStatus: task.status
    })
    if (claimed.parentTaskId && claimed.dispatchId) {
      ports.recordChildDispatchAttempt(claimed, runId, 'followup', { followUpOrigin: opts?.origin })
    }
    failReasonPrefix = '续聊日志持久化失败'
    const userEvent = ports.recordUser(taskId, message, runCondition(claim), userSpanStamp, opts?.origin ?? 'system',
      pending ? followUpEventId(pending.item, runId) : undefined)
    if (pending && !matchesFollowUpEvent({ ...pending.item, runId }, userEvent)) throw new Error('待发送追问的用户事件未落盘')
    failReasonPrefix = '续聊启动失败'
    ports.pushTask(taskId)
    return { claim, runFeedbackState: feedback, reservedTicket, userEvent }
  } catch (error) {
    const failure = error instanceof Error ? error.message : String(error)
    await ports.failLaunch(claim, `${failReasonPrefix}：${failure}`, { closeSession: true })
    throw error
  }
}

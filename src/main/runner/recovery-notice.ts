// 恢复提示：运行启动或续聊前，告诉领队哪些旧单正在接手、哪些要人工核对。只读预览，不转移归属。
import { effectiveDispatchRecordOwner, isDispatchExecutionProtected, type DispatchRecord, type DispatchRecoveryMode, type RecoveryHandoffTicket } from '../../shared/dispatch-identity'
import type { Task } from '../../shared/types'
import type { RunClaim } from '../execution/identity'
import { delegateRecoveryNotice, type DelegateRecoveryNoticeOptions } from '../prompts'
import type { RecoveryContext } from './dispatch-adoption'

/**
 * 构造 P-2 恢复提示的分段数据（只读预览，不提前转移 owner、不消费票据）：
 * - 若本 Run 已提交收编则直接读 收编结果，并置 adoptedCommitted=true；
 * - 若票据处于 reserved（backend.start 之前）则按同一资格规则与同一 mode 判定函数预览，置 adoptedCommitted=false；
 * - 同时识别全部有屏障/已隔离/有污点/有 Git 证据的未送达记录，归入 manualCheck（不进 400 字摘要）。
 */
export function inspectRecoveryNoticeBuckets(
  { state, ports }: RecoveryContext,
  taskId: string,
  claim: RunClaim,
  reservedTicket: RecoveryHandoffTicket | null,
  fallbackSourceRunId?: string
): {
  adopted: NonNullable<DelegateRecoveryNoticeOptions['adopted']>
  adoptedCommitted: boolean
  manualCheck: NonNullable<DelegateRecoveryNoticeOptions['manualCheck']>
  abandonedBuilding: NonNullable<DelegateRecoveryNoticeOptions['abandonedBuilding']>
  excludedChildIds: Set<string>
} {
  const adopted: Array<{ dispatchId: string; childId?: string; worker?: string; status?: string; mode: DispatchRecoveryMode }> = []
  const manualCheck: Array<{ dispatchId: string; childId?: string; worker?: string; reason: string }> = []
  const abandonedBuilding: Array<{ dispatchId: string; worker?: string; reason?: string }> = []
  const excludedChildIds = new Set<string>()
  const seenAdopted = new Set<string>()
  const seenManual = new Set<string>()
  const seenAbandoned = new Set<string>()

  const leader = ports.store.get(taskId)
  if (!leader?.dispatchLedger) {
    return { adopted, adoptedCommitted: false, manualCheck, abandonedBuilding, excludedChildIds }
  }

  const handoff = state.handoffs.get(taskId)
  const activeHandoff = handoff && handoff.runId === claim.runId && handoff.committed ? handoff : undefined
  const adoptedCommitted = Boolean(activeHandoff)
  if (activeHandoff) {
    for (const item of activeHandoff.adoptedRecords) {
      seenAdopted.add(item.dispatchId)
      excludedChildIds.add(item.childId)
      adopted.push(item)
    }
    for (const item of activeHandoff.manualCheckRecords) {
      seenManual.add(item.dispatchId)
      if (item.childId) excludedChildIds.add(item.childId)
      manualCheck.push(item)
    }
    for (const item of activeHandoff.abandonedBuildingRecords) {
      seenAbandoned.add(item.dispatchId)
      abandonedBuilding.push(item)
    }
  }

  const hasReservedPreview = Boolean(
    reservedTicket && reservedTicket.state === 'reserved' && reservedTicket.reservedByRunId === claim.runId
  )
  const previewSources = hasReservedPreview
    ? [reservedTicket!.fromRunId, ...(reservedTicket!.additionalFromRunIds ?? [])]
    : (activeHandoff ? activeHandoff.sourceRunIds : (fallbackSourceRunId ? [fallbackSourceRunId] : []))

  const allTasks = ports.store.list()

  for (const rec of leader.dispatchLedger.records) {
    if (rec.channel !== 'mcp' || rec.protectable !== true) continue
    const owner = effectiveDispatchRecordOwner(rec)
    const taint = state.taintOf(taskId, rec.dispatchId)

    // 1) 已隔离 / 有屏障 / 有污点且未送达的记录一律归入「需人工核对」（无论是否持有交接票据）
    if (!seenAdopted.has(rec.dispatchId) && !seenManual.has(rec.dispatchId)) {
      const child = rec.childTaskId ? ports.store.get(rec.childTaskId) : undefined
      const undeliveredOrMissing = !child || (!child.delegateDeliveredAt && child.status !== 'cancelled')
      const childBranch = child?.worktree?.branch
      const inPendingBranches = Boolean(childBranch && leader.integration?.pendingBranches?.includes(childBranch))
      const hasGitEvidence = Boolean(
        child
        && ports.isChildTerminalSettled(child)
        && (child.worktree?.mergedAt || child.worktree?.mergedIntoBranch || child.gitOperation !== undefined || inPendingBranches)
      )
      if (undeliveredOrMissing && (rec.isolated !== undefined || rec.barrier !== undefined || taint !== undefined || (previewSources.length > 0 && owner && previewSources.includes(owner) && hasGitEvidence))) {
        const reason = rec.isolated?.reason
          || (rec.barrier ? '已存在审核或集成恢复屏障，保留现场待人工核对' : undefined)
          || taint
          || '子单已存在合入或 Git 操作证据，保留现场待人工核对'
        seenManual.add(rec.dispatchId)
        if (child) excludedChildIds.add(child.id)
        manualCheck.push({
          dispatchId: rec.dispatchId,
          ...(child ? { childId: child.id } : (rec.childTaskId ? { childId: rec.childTaskId } : {})),
          worker: rec.to,
          reason
        })
        continue
      }
    }

    if (!previewSources.length || !owner || !previewSources.includes(owner)) continue

    // 2) 建单中被中止（abandoned / holding）
    if (rec.state === 'abandoned' && !seenAbandoned.has(rec.dispatchId)) {
      seenAbandoned.add(rec.dispatchId)
      abandonedBuilding.push({ dispatchId: rec.dispatchId, worker: rec.to, ...(rec.failReason ? { reason: rec.failReason } : {}) })
      continue
    }

    // 3) 仅在持有预占票据（未提交）时做只读预览将被收编的记录；无票据不得虚报已收编
    if (!hasReservedPreview || activeHandoff || seenAdopted.has(rec.dispatchId) || seenManual.has(rec.dispatchId)) continue
    if (rec.state === 'build_failed') continue
    let child: Task | undefined
    if (rec.state === 'linked' && rec.childTaskId) {
      child = ports.store.get(rec.childTaskId)
    } else if (rec.state === 'accepted') {
      const matches = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === rec.dispatchId)
      if (matches.length === 1) child = matches[0]
      else if (matches.length > 1) {
        seenManual.add(rec.dispatchId)
        manualCheck.push({ dispatchId: rec.dispatchId, worker: rec.to, reason: '受理关联反查命中多条子单，隔离待人工核对' })
        continue
      } else {
        continue
      }
    }
    if (!child || child.parentTaskId !== taskId) continue
    if (child.dispatchHold === true) {
      if (!seenAbandoned.has(rec.dispatchId)) {
        seenAbandoned.add(rec.dispatchId)
        abandonedBuilding.push({ dispatchId: rec.dispatchId, worker: rec.to, reason: '子单仍在建单门禁中' })
      }
      continue
    }
    if (child.status === 'cancelled' || child.delegateDeliveredAt) continue
    const autoRetryOfRunId = child.status === 'queued' && !child.runId
      ? ports.autoRetryFromRunId(child.id)
      : (child.status === 'failed' && ports.hasPendingRetry(child.id) ? child.runId : undefined)
    const recForCheck: DispatchRecord = rec.state === 'accepted'
      ? { ...rec, state: 'linked', childTaskId: child.id }
      : rec
    if (!isDispatchExecutionProtected(recForCheck, child, { autoRetryOfRunId, uniquelyLinked: true, tainted: false })) continue
    const mode = state.adoptionMode(taskId, claim.runId, leader.requestSpanId, rec)
    seenAdopted.add(rec.dispatchId)
    excludedChildIds.add(child.id)
    adopted.push({
      dispatchId: rec.dispatchId,
      childId: child.id,
      worker: rec.to,
      status: child.status === 'failed' && ports.hasPendingRetry(child.id) ? 'failed，自动重试中' : child.status,
      mode
    })
  }

  return { adopted, adoptedCommitted, manualCheck, abandonedBuilding, excludedChildIds }
}

/** 首跑/自动重试/手动重跑路径的恢复提示拼装（无恢复项时返回空串，首跑零变化） */
export function buildRunRecoveryNoticePreview(
  context: RecoveryContext,
  taskId: string,
  claim: RunClaim,
  reservedTicket: RecoveryHandoffTicket | null,
  retryParentRunId?: string
): string {
  const { state, ports } = context
  if (!reservedTicket && !retryParentRunId && !ports.store.get(taskId)?.dispatchLedger?.records.length) return ''
  const buckets = inspectRecoveryNoticeBuckets(context, taskId, claim, reservedTicket, retryParentRunId)
  if (!buckets.adopted.length && !buckets.manualCheck.length && !buckets.abandonedBuilding.length) return ''
  if (!buckets.adoptedCommitted && buckets.adopted.length > 0) {
    state.recordPreview(taskId, claim.runId, buckets.adopted)
  }
  return delegateRecoveryNotice([], {
    adopted: buckets.adopted,
    adoptedCommitted: buckets.adoptedCommitted,
    manualCheck: buckets.manualCheck,
    abandonedBuilding: buckets.abandonedBuilding
  })
}

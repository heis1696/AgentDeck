// 派单恢复：领队的一次运行失败或被取代后，让接手的运行沿用已派出的子单，而不是重复派。
// 票据签发 → 新运行预占 → 首次工具调用前收编 → 运行结束清理。状态在 recovery-state.ts。
import {
  effectiveDelegateOwner,
  effectiveDispatchRecordOwner,
  isDispatchExecutionProtected,
  isolateDispatchRecord,
  recordDispatchBarrier,
  recordDispatchLinked,
  type DispatchAdoptionTrigger,
  type DispatchBarrierKind,
  type DispatchRecord,
  type RecoveryHandoffTicket
} from '../../shared/dispatch-identity'
import { backendHas } from '../../shared/backend-capabilities'
import type { Task } from '../../shared/types'
import type { AgentBackend } from '../backends/types'
import { runCondition, type RunClaim } from '../execution/identity'
import { findHandoffSuccessor } from '../handoff'
import { recordAdoptOutcome, tryAdoptSingleRecord } from './dispatch-adoption'
import { reconcileOwnershipDispatch } from './dispatch-reconcile'
import { buildRunRecoveryNoticePreview, inspectRecoveryNoticeBuckets } from './recovery-notice'
import { resumedCollabChildren } from '../team-collab/resume'
import { RecoveryState, type RecoveryPorts, type RunHandoff } from './recovery-state'

type Tail<F> = F extends (first: never, ...rest: infer R) => unknown ? R : never

export class DispatchRecovery {
  readonly state = new RecoveryState()

  constructor(readonly ports: RecoveryPorts) {}

  reconcileOwnershipDispatch(...args: Tail<typeof reconcileOwnershipDispatch>) {
    return reconcileOwnershipDispatch(this, ...args)
  }

  inspectNotice(...args: Tail<typeof inspectRecoveryNoticeBuckets>) {
    return inspectRecoveryNoticeBuckets(this, ...args)
  }

  buildNoticePreview(...args: Tail<typeof buildRunRecoveryNoticePreview>): string {
    return buildRunRecoveryNoticePreview(this, ...args)
  }

  /** 运行成功或已让位：清掉本次运行消费过的票据与收编结果。失败路径由 settleFailedRun 处理 */
  finishRun(taskId: string, runId: string): void {
    const handoff = this.state.handoffOf(taskId, runId)
    this.cleanupConsumedRecoveryTicket(taskId, runId, handoff?.consumedTicket)
    if (handoff) this.state.handoffs.delete(taskId)
  }

  /** 运行失败或被取代：释放预占、签发下一跳票据，再清本次运行的收编结果。次序不可换：签票要读收编来源 */
  settleFailedRun(taskId: string, runId: string | undefined, trigger: DispatchAdoptionTrigger): void {
    if (!runId) return
    this.releaseReservedRecoveryTicket(taskId, runId)
    this.maybeIssueRecoveryTicket(taskId, runId, trigger)
    this.finishRun(taskId, runId)
  }

  /** 只读观测口（供测试核对恢复交接票据三态流转） */
  peekRecoveryTicket(taskId: string): RecoveryHandoffTicket | undefined {
    const ticket = this.state.tickets.get(taskId)
    if (!ticket) return undefined
    return {
      ...ticket,
      ...(ticket.additionalFromRunIds ? { additionalFromRunIds: [...ticket.additionalFromRunIds] } : {})
    }
  }

  /** 校验记录与子单唯一关联（无第二条 linked 记录指向同子单，也无第二个子单回指同 dispatchId） */
  private isChildUniquelyLinked(leaderTaskId: string, record: DispatchRecord, childId: string): boolean {
    if (record.state !== 'linked' || record.childTaskId !== childId) return false
    const leader = this.ports.store.get(leaderTaskId)
    const ledgerRecords = leader?.dispatchLedger?.records ?? []
    const linkedCount = ledgerRecords.filter((r) => r.state === 'linked' && r.childTaskId === childId).length
    if (linkedCount !== 1) return false
    const childrenWithDispatch = this.ports.store.list().filter((c) => c.parentTaskId === leaderTaskId && c.dispatchId === record.dispatchId)
    if (childrenWithDispatch.length > 1) return false
    if (childrenWithDispatch.length === 1 && childrenWithDispatch[0].id !== childId) return false
    return true
  }

  /** 判定子单是否具备 P-2 切片 1 保护资格（限 MCP、protectable、落账且未污点/未隔离/无屏障、原始执行谱系） */
  isChildProtectedForLeader(leaderTaskId: string, child: Task): boolean {
    const leader = this.ports.store.get(leaderTaskId)
    if (!leader || this.ports.isDispatchIdentityExempt(leader)) return false
    const dispatchId = child.dispatchId?.trim()
    if (!dispatchId) return false
    let rec = leader.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    if (!rec || rec.channel !== 'mcp' || rec.protectable !== true) return false
    if (this.state.taintOf(leaderTaskId, dispatchId) !== undefined) return false
    if (rec.isolated !== undefined || rec.barrier !== undefined) return false
    // D1：recordLinked 失败时子单已在跑，按 dispatchId 反查修复关联（多条命中隔离）
    if (rec.state === 'accepted') {
      const matches = this.ports.store.list().filter((c) => c.parentTaskId === leaderTaskId && c.dispatchId === dispatchId)
      if (matches.length === 1 && matches[0].id === child.id) {
        this.ports.mutateLedger(leaderTaskId, rec.requestSpanId, (ledger) =>
          recordDispatchLinked(ledger, { dispatchId, childTaskId: child.id, linkedAt: child.createdAt ?? Date.now() })
        )
        rec = this.ports.store.get(leaderTaskId)?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
        if (!rec || rec.state !== 'linked') return false
      } else if (matches.length > 1) {
        this.state.taint(leaderTaskId, dispatchId, '受理关联反查命中多条子单，隔离待人工核对')
        this.ports.mutateLedger(leaderTaskId, rec.requestSpanId, (ledger) =>
          isolateDispatchRecord(ledger, { dispatchId, reason: '受理关联反查命中多条子单，隔离待人工核对', at: Date.now() })
        )
        return false
      } else {
        return false
      }
    }
    const autoRetryOfRunId = child.status === 'queued' && !child.runId
      ? this.ports.autoRetryFromRunId(child.id)
      : (child.status === 'failed' && this.ports.hasPendingRetry(child.id) ? child.runId : undefined)
    return isDispatchExecutionProtected(rec, child, {
      autoRetryOfRunId,
      uniquelyLinked: this.isChildUniquelyLinked(leaderTaskId, rec, child.id),
      tainted: false
    })
  }

  /**
   * P-2 正向恢复屏障写入（审核裁决与各类合入之前调用）：
   * - 屏障只是恢复资格记录，非受保护通道（Prompt/借调/无 dispatchId/无 protectable）直接旁路；
   * - 写入失败时立即给该记录打任务级内存污点，绝不抛错、绝不拒绝任何审核或合入动作。
   */
  recordProtectedBarrier(
    leaderTaskId: string,
    child: Task | undefined,
    kind: DispatchBarrierKind,
    explicitChildRunId?: string
  ): void {
    const dispatchId = child?.dispatchId?.trim()
    if (!child || !dispatchId) return
    const leader = this.ports.store.get(leaderTaskId)
    const rec = leader?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    if (!rec || rec.channel !== 'mcp' || rec.protectable !== true) return
    const childRunId = explicitChildRunId?.trim() || child.runId?.trim()
    if (!childRunId) {
      this.state.taint(leaderTaskId, dispatchId, `恢复屏障(${kind})缺少子单运行身份`)
      return
    }
    try {
      const res = this.ports.mutateLedger(
        leaderTaskId,
        rec.requestSpanId,
        (ledger) => recordDispatchBarrier(ledger, { dispatchId, childRunId, kind, at: Date.now() }),
        { notify: false }
      )
      const committed = res.ok
        ? res.ledger?.records.find((r) => r.dispatchId === dispatchId)?.barrier
        : undefined
      const ok = Boolean(
        committed
        && committed.childRunId === childRunId
        && (committed.kind === kind || committed.kind === 'integration_started')
      )
      if (!ok) {
        this.state.taint(leaderTaskId, dispatchId, `恢复屏障(${kind})写入失败`)
      }
    } catch {
      this.state.taint(leaderTaskId, dispatchId, `恢复屏障(${kind})写入异常`)
    }
  }

  /** 判定任务是否具备作为 MCP 领队签发/消费恢复交接票据的资格 */
  private isMcpLeaderEligibleForRecovery(task: Task | undefined, backend?: AgentBackend): boolean {
    if (!task || task.teamCollab || task.teamCollabRef || this.ports.isDispatchIdentityExempt(task)) return false
    if (task.council || task.consult || task.investigation || task.borrow?.mode === 'readonly') return false
    if (backend?.supportsResume === false || !backendHas(task.backend, 'resumable')) return false
    if (findHandoffSuccessor(this.ports.store.list(), task)) return false
    const leader = this.ports.isMcpLeader(task, backend)
    if (leader !== undefined) return leader
    return Boolean(task.dispatchLedger?.records.some((r) => r.channel === 'mcp' && r.protectable === true))
  }

  /** 作废指定任务的恢复交接票据（用户停止、删除、接力/转接等；不清任务级污点；公开窄方法供 IPC 转接路径调用） */
  invalidateRecoveryTicket(taskId: string): void {
    this.state.tickets.delete(taskId)
  }

  /** P-2 Run 确定结束后按票据身份清理本 Run 消费的 consumed 条目，绝不误删失败/取代时刚签发的下一跳或其他 Run 的票据 */
  cleanupConsumedRecoveryTicket(taskId: string, runId: string | undefined, expectedTicket?: RecoveryHandoffTicket): void {
    if (!runId) return
    const ticket = this.state.tickets.get(taskId)
    if (!ticket || ticket.state !== 'consumed' || ticket.reservedByRunId !== runId) return
    if (expectedTicket && ticket !== expectedTicket) return
    this.state.tickets.delete(taskId)
  }

  /** 签发恢复交接票据（在 failTask 失败条件写成功或 cancel superseded 条件写成功后同步调用） */
  maybeIssueRecoveryTicket(taskId: string, fromRunId: string | undefined, trigger: DispatchAdoptionTrigger): void {
    if (!fromRunId) return
    const task = this.ports.store.get(taskId)
    if (!this.isMcpLeaderEligibleForRecovery(task)) {
      this.state.tickets.delete(taskId)
      return
    }
    // 收集候选来源：本次退出的 Run，以及连续失败时更早一跳仍未结算的 accepted 来源
    const prevHandoff = this.state.handoffs.get(taskId)
    const priorSources = prevHandoff && prevHandoff.runId === fromRunId
      ? prevHandoff.sourceRunIds.filter((id) => id !== fromRunId)
      : []
    const candidateSources = [fromRunId, ...priorSources]
    const allRecords = task!.dispatchLedger?.records ?? []

    // 先处理污点记录：有内存污点的一律尽力持久化隔离，不计入可恢复签票资格
    const taintedToIsolate: Array<{ dispatchId: string; spanId: string; reason: string }> = []
    for (const rec of allRecords) {
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      const owner = effectiveDispatchRecordOwner(rec)
      if (!owner || !candidateSources.includes(owner)) continue
      const taint = this.state.taintOf(taskId, rec.dispatchId)
      if (taint && !rec.isolated) {
        taintedToIsolate.push({ dispatchId: rec.dispatchId, spanId: rec.requestSpanId, reason: taint })
      }
    }
    for (const item of taintedToIsolate) {
      this.ports.mutateLedger(taskId, item.spanId, (ledger) =>
        isolateDispatchRecord(ledger, { dispatchId: item.dispatchId, reason: item.reason, at: Date.now() })
      )
    }

    const refreshedTask = this.ports.store.get(taskId) ?? task!
    const refreshedRecords = refreshedTask.dispatchLedger?.records ?? []
    let hasQualifying = false
    const qualifyingPriorSources = new Set<string>()
    for (const rec of refreshedRecords) {
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      const owner = effectiveDispatchRecordOwner(rec)
      if (!owner || !candidateSources.includes(owner)) continue
      if (rec.isolated !== undefined) {
        // 本次刚退出 Run 名下存在未送达且未取消的已隔离记录（含刚由污点隔离的记录）：
        // 签发一次性交接票据让紧邻恢复 Run 识别其仍在当前恢复所有权域内（只列人工核对、同键重发拒单，绝不自动收编）；
        // 正常结束（done）不调用本函数，宿主重启后票据自然消失，均不阻断后续新派。
        if (owner === fromRunId) {
          const isoChild = rec.childTaskId ? this.ports.store.get(rec.childTaskId) : undefined
          if (!isoChild || (!isoChild.delegateDeliveredAt && isoChild.status !== 'cancelled')) {
            hasQualifying = true
          }
        }
        continue
      }
      if (this.state.taintOf(taskId, rec.dispatchId) !== undefined) continue
      if (rec.barrier !== undefined) continue
      if (rec.state === 'accepted') {
        hasQualifying = true
        if (owner !== fromRunId) qualifyingPriorSources.add(owner)
        continue
      }
      if (rec.state === 'linked' && rec.childTaskId) {
        const child = this.ports.store.get(rec.childTaskId)
        if (!child || child.parentTaskId !== taskId || child.status === 'cancelled') continue
        if (!this.isChildProtectedForLeader(taskId, child)) continue
        const childBranch = child.worktree?.branch
        const inPendingBranches = Boolean(childBranch && refreshedTask.integration?.pendingBranches?.includes(childBranch))
        const hasGitEvidence = Boolean(child.worktree?.mergedAt || child.worktree?.mergedIntoBranch || child.gitOperation !== undefined || inPendingBranches)
        if (!child.delegateDeliveredAt && hasGitEvidence && this.ports.isChildTerminalSettled(child)) continue
        hasQualifying = true
        if (owner !== fromRunId) qualifyingPriorSources.add(owner)
      }
    }

    // 不签发也不动已有票据：它可能是更早一跳释放回来的，本次运行从未接手过
    if (!hasQualifying) return

    const extraSources = [...qualifyingPriorSources]
    this.state.tickets.set(taskId, {
      taskId,
      fromRunId,
      ...(extraSources.length ? { additionalFromRunIds: extraSources } : {}),
      trigger,
      createdAt: Date.now(),
      state: 'available'
    })
  }

  /** 新 Run 认领成功后预占交接票据（available → reserved）；认领失败不调用、不改动票据 */
  reserveRecoveryTicket(taskId: string, newRunId: string, backend: AgentBackend): RecoveryHandoffTicket | null {
    const parent = this.ports.store.get(taskId)
    if (parent?.teamCollab || parent?.teamCollabRef) {
      // Ownership was already committed by claimRun. Only rebuild pending waits, never re-adopt.
      const pending = resumedCollabChildren(this.ports.store, parent)
        .filter(child => !child.delegateDeliveredAt && child.status !== 'cancelled' && !child.parked && !child.dispatchHold)
      if (pending.length) this.state.handoffs.set(taskId, {
        runId: newRunId, trigger: 'superseded', sourceRunIds: [], committed: true,
        takenChildIds: new Set(), adoptedDeliveredIds: new Set(), failedAdoptionReasons: new Map(),
        manualCheckRecords: [], abandonedBuildingRecords: [],
        adoptedRecords: pending.map(child => ({
          childId: child.id, dispatchId: child.dispatchId ?? child.id, worker: child.agentId ?? child.backend,
          status: child.status, mode: 'full'
        }))
      })
      return null
    }
    const ticket = this.state.tickets.get(taskId)
    if (!ticket || ticket.state !== 'available') return null
    if (ticket.taskId !== taskId) return null
    const task = parent
    if (!task || findHandoffSuccessor(this.ports.store.list(), task)) {
      this.state.tickets.delete(taskId)
      return null
    }
    if (!this.isMcpLeaderEligibleForRecovery(task, backend)) {
      if (this.ports.isDispatchIdentityExempt(task) || task.council || task.consult) {
        this.state.tickets.delete(taskId)
      }
      return null
    }
    ticket.state = 'reserved'
    ticket.reservedByRunId = newRunId
    return ticket
  }

  /** owner 尚未转移就启动失败（基线失败/backend.start 失败等）：释放预占回到 available */
  releaseReservedRecoveryTicket(taskId: string, runId: string): void {
    const handoff = this.state.handoffs.get(taskId)
    if (handoff && handoff.runId === runId && handoff.committed) return
    const ticket = this.state.tickets.get(taskId)
    if (ticket && ticket.state === 'reserved' && ticket.reservedByRunId === runId) {
      ticket.state = 'available'
      delete ticket.reservedByRunId
    }
    if (handoff && handoff.runId === runId && !handoff.committed) {
      this.state.handoffs.delete(taskId)
    }
  }

  /** 对指定来源 Run 集合执行一轮逐单收编，并把结果记入 收编结果 */
  private adoptEligibleRecordsForRun(
    taskId: string,
    claim: RunClaim,
    sourceRunIds: readonly string[],
    trigger: DispatchAdoptionTrigger,
    handoff: RunHandoff
  ): void {
    const leader = this.ports.store.get(taskId)
    if (!leader?.dispatchLedger) return
    const candidates = leader.dispatchLedger.records
      .filter((r) => r.channel === 'mcp' && r.protectable === true && sourceRunIds.includes(effectiveDispatchRecordOwner(r) ?? ''))
      .map((r) => r.dispatchId)
    for (const dispatchId of candidates) {
      if (!this.ports.isCurrentRun(claim)) break
      const outcome = tryAdoptSingleRecord(this, taskId, claim, dispatchId, trigger, sourceRunIds)
      recordAdoptOutcome(handoff, outcome)
    }
  }

  /** P-2 同一 claim 重绑/重装会话（例如 live→resume 回落 closeSession 清空 delegateLedger）后，
   *  按 收编结果 重建等待登记（recordRecoveredSpawn 已幂等）：
   *  逐条重核 owner===本 Run、未取消、未送达，并显式排除本 Run 委派循环已经取走的单，mode 保持原值。 */
  rehydrateAdoptedSpawnsForRun(taskId: string, claim: RunClaim): void {
    if (!this.ports.isCurrentRun(claim)) return
    const handoff = this.state.handoffs.get(taskId)
    if (!handoff || handoff.runId !== claim.runId || !handoff.committed) return
    for (const item of handoff.adoptedRecords) {
      if (handoff.takenChildIds.has(item.childId)) continue
      const child = this.ports.store.get(item.childId)
      if (!child || child.parentTaskId !== taskId) continue
      if (effectiveDelegateOwner(child) !== claim.runId) continue
      if (child.status === 'cancelled' || child.delegateDeliveredAt) continue
      this.ports.recordRecoveredSpawn(taskId, {
        childId: child.id,
        dispatchId: item.dispatchId,
        call: { to: item.worker, prompt: child.prompt },
        mode: item.mode
      })
    }
  }

  /** P-2 实际收编数少于预览时，被落下的单不得静默消失：写入时间线注记说明具体 dispatchId 与原因 */
  private reportDroppedRecoveryPreviews(taskId: string, claim: RunClaim, handoff?: RunHandoff): void {
    if (!this.ports.isCurrentRun(claim)) return
    const preview = this.state.previews.get(taskId)
    if (!preview || preview.runId !== claim.runId || preview.items.size === 0) return
    const adoptedIds = new Set<string>(handoff?.adoptedRecords.map((a) => a.dispatchId) ?? [])
    if (handoff) {
      for (const id of handoff.adoptedDeliveredIds) adoptedIds.add(id)
    }
    const leader = this.ports.store.get(taskId)
    const droppedDescriptions: string[] = []
    for (const [dispatchId, meta] of preview.items) {
      if (adoptedIds.has(dispatchId) || preview.reportedMissing.has(dispatchId)) continue
      let reason = ''
      const manual = handoff?.manualCheckRecords.find((m) => m.dispatchId === dispatchId)
      const abandoned = handoff?.abandonedBuildingRecords.find((a) => a.dispatchId === dispatchId)
      const failedReason = handoff?.failedAdoptionReasons.get(dispatchId)
      if (manual) {
        reason = `已转为需人工核对（${manual.reason}）`
      } else if (abandoned) {
        reason = `建单已中止（${abandoned.reason || '未完成建单'}）`
      } else if (failedReason) {
        reason = `收编转移失败（${failedReason}）`
      } else {
        const rec = leader?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
        const child = (rec?.childTaskId ? this.ports.store.get(rec.childTaskId) : undefined)
          ?? (meta.childId ? this.ports.store.get(meta.childId) : undefined)
        if (!handoff) {
          reason = '恢复交接票据已失效，未能完成收编'
        } else if (child?.status === 'cancelled') {
          reason = '子单已取消'
        } else if (child?.delegateDeliveredAt) {
          reason = '子单已送达'
        } else if (rec?.isolated) {
          reason = `已隔离待人工核对（${rec.isolated.reason}）`
        } else if (rec?.barrier) {
          reason = '已写入审核或集成恢复屏障'
        } else if (rec?.state === 'abandoned' || rec?.state === 'build_failed') {
          reason = `原派单已中止或建单失败（${rec.failReason || rec.state}）`
        } else {
          reason = '状态变化或不再满足收编条件'
        }
      }
      preview.reportedMissing.add(dispatchId)
      const label = [dispatchId, meta.worker].filter(Boolean).join(' · ')
      droppedDescriptions.push(`${label}（${reason}）`)
    }
    if (droppedDescriptions.length > 0) {
      const actualCount = handoff?.adoptedRecords.length ?? 0
      try {
        this.ports.note(
          taskId,
          `⚠ 恢复接手结果变更：预览正在接手 ${preview.items.size} 单，实际已收编 ${actualCount} 单；以下 ${droppedDescriptions.length} 单未能收编：${droppedDescriptions.join('；')}`,
          runCondition(claim)
        )
      } catch (err) {
        console.warn('[TaskRunner] Failed to note dropped recovery preview items', taskId, err)
      }
    }
  }

  /** 首次消费预占票据（幂等，在 armDelegateSniffer 之后、首个可调用工具前或会话启动绑定后立即执行）；
   *  若本 Run 已提交过收编，则按 收编结果 重建等待登记（覆盖 live→resume 回落）。 */
  ensureRecoveryAdoptedForRun(taskId: string, claim: RunClaim): void {
    if (!this.ports.isCurrentRun(claim)) return
    const existing = this.state.handoffs.get(taskId)
    if (existing && existing.runId === claim.runId && existing.committed) {
      this.rehydrateAdoptedSpawnsForRun(taskId, claim)
      return
    }
    const ticket = this.state.tickets.get(taskId)
    if (!ticket || ticket.state !== 'reserved' || ticket.reservedByRunId !== claim.runId) {
      this.reportDroppedRecoveryPreviews(taskId, claim, undefined)
      return
    }
    const leader = this.ports.store.get(taskId)
    if (!this.isMcpLeaderEligibleForRecovery(leader)) {
      this.state.tickets.delete(taskId)
      this.reportDroppedRecoveryPreviews(taskId, claim, undefined)
      return
    }
    const sourceRunIds = [ticket.fromRunId, ...(ticket.additionalFromRunIds ?? [])]
    const handoff: RunHandoff = {
      runId: claim.runId,
      trigger: ticket.trigger,
      sourceRunIds,
      committed: true,
      consumedTicket: ticket,
      takenChildIds: new Set(),
      adoptedDeliveredIds: new Set(),
      failedAdoptionReasons: new Map(),
      adoptedRecords: [],
      manualCheckRecords: [],
      abandonedBuildingRecords: []
    }
    // 先把票据置为 consumed 并落入 收编结果，防止收编过程中重入或失败释放回 available
    ticket.state = 'consumed'
    this.state.handoffs.set(taskId, handoff)
    this.adoptEligibleRecordsForRun(taskId, claim, sourceRunIds, ticket.trigger, handoff)
    this.reportDroppedRecoveryPreviews(taskId, claim, handoff)
  }

  /** 委派回合末 takeEarlySpawns 之前再次扫编，兜住首扫之后才完成建单落盘的旧派单，并确保已收编但尚未取走的单都在台账内 */
  sweepRecoveryAdoptions(taskId: string, expectedRunId?: string): void {
    const claim = this.ports.claimForRun(taskId, expectedRunId)
    if (!claim || !this.ports.isCurrentRun(claim)) return
    this.ensureRecoveryAdoptedForRun(taskId, claim)
    const handoff = this.state.handoffs.get(taskId)
    if (!handoff || handoff.runId !== claim.runId || !handoff.committed) return
    this.adoptEligibleRecordsForRun(taskId, claim, handoff.sourceRunIds, handoff.trigger, handoff)
    this.rehydrateAdoptedSpawnsForRun(taskId, claim)
    this.reportDroppedRecoveryPreviews(taskId, claim, handoff)
  }
}

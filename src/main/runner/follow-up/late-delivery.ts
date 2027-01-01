// 一次续聊的迟到调查回灌与恢复对账：副本、监测凭据、待确认清单及家族备注增量都只归这里。
// 发送前的同步复验与组包零 await；发送成功后才确认送达；失败时释放凭据。
import type { Task } from '../../../shared/types'
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import { countCodepoints, escapeProtocolLiterals } from '../../execution/feedback-budget'
import { renderLateInvestigationAttachment } from '../../execution/feedback-pipeline'
import type { FeedbackReport, PersistedReportCopyInfo } from '../../execution/feedback-store'
import { runCondition } from '../../execution/identity'
import { isTerminalOutcome, type MonitorDeliveryReceipt } from '../../execution/monitor'
import { delegateRecoveryNotice } from '../../prompts'
import type { TaskExpectation } from '../../store'
import type { LateDeliveryPorts } from './ports'
import type { ClaimedFollowUp } from './state'

/** 迟到调查回灌单次随消息附带的条数上限（单篇全文走统一无损落盘 + 预算节选，绝不硬截断） */
const LATE_INVESTIGATION_MAX_REPORTS = 5

export class LateDelivery {
  private readonly lateMonitorReceipts = new Map<string, MonitorDeliveryReceipt[]>()
  private readonly persistedLateCopies = new Map<string, PersistedReportCopyInfo>()
  private readonly registeredLateReports = new Map<string, FeedbackReport>()
  private deliverableLateBatch: Array<{ child: Task; expected: TaskExpectation; hasMonitor: boolean; confirmRunId?: string }> = []
  private recoveryChildrenToAck: Array<{ childId: string; runId?: string; delegateSourceRunId: string; expected: TaskExpectation }> = []
  private recoveryRejectsToAck: NonNullable<Task['delegateRejections']> = []
  private followUpFamilyDelta: { version: number; deltaText: string } | null = null

  constructor(private readonly ports: LateDeliveryPorts, private readonly follow: ClaimedFollowUp) {}

  /** 记下预落盘的无损副本，供发送前同步装配 */
  rememberCopy(childId: string, copy: PersistedReportCopyInfo): void {
    this.persistedLateCopies.set(childId, copy)
  }

  /** 释放尚未确认的监测凭据 */
  release(): void {
    for (const receipts of this.lateMonitorReceipts.values()) {
      for (const receipt of receipts) this.ports.monitorManager.releaseDelivery(receipt)
    }
    this.lateMonitorReceipts.clear()
  }

  prepareLateDeliveryAndOutbound(): string {
    const { taskId, task, opts, backend, hostCtx, baseFollowUpContent, claim, runFeedbackState, reservedTicket } = this.follow
    const safeReceipt = (value: string, limit: number) => escapeProtocolLiterals(value.slice(0, limit).replace(/[\r\n]+/g, ' '))
    this.release()
    this.deliverableLateBatch = []
    this.recoveryChildrenToAck = []
    this.recoveryRejectsToAck = []
    const liveParent = this.ports.store.get(taskId) ?? task
    // P-2：已收编与需人工核对的子单从 400 字旧摘要里排除，改由恢复提示分段展示（已收编走整篇回灌）
    const p2Buckets = this.ports.dispatchRecovery.inspectNotice(taskId, claim, reservedTicket)
    // §11.2 / §17.2：历史派单恢复对账在发送前零 await 现采现组——
    // 终局与在途子单均列入状态对账提示，但仅对本批确实送出终局结果的终态子单登记版本期望，
    // 严禁把 queued / running / 自动重试退避中的子单当成最终报告盖 delegateDeliveredAt。
    const allPendingChildren = this.ports.store.list().filter((child) =>
      child.parentTaskId === taskId
      && Boolean(effectiveDelegateOwner(child))
      && child.investigation !== true
      // Joint-plan reports are collected at the normal wait boundary. A summary cannot acknowledge them.
      && !child.teamCollabRef
      && !child.delegateDeliveredAt
      && !p2Buckets.excludedChildIds.has(child.id)
    )
    const settledPendingChildren = allPendingChildren.filter((child) => this.ports.isChildTerminalSettled(child))
    const inFlightPendingChildren = allPendingChildren.filter((child) => !this.ports.isChildTerminalSettled(child))
    const orderedPendingChildren = [...settledPendingChildren, ...inFlightPendingChildren]
    const freshPendingRejects = (liveParent.delegateRejections ?? []).filter((entry) => !entry.deliveredAt)
    const recoveryLines: string[] = []
    for (const child of orderedPendingChildren) {
      if (recoveryLines.length >= 30) break
      const settled = this.ports.isChildTerminalSettled(child)
      const statusLabel = child.status === 'failed' && !settled ? 'failed，自动重试中' : child.status
      // H1a：恢复正文严格按状态取值——仅 done 读 result；failed/cancelled 仅读 error（绝不复用上代成功 result）；在途只报状态
      const detail = !settled
        ? ''
        : child.status === 'done'
          ? (child.result ? `；结果：${safeReceipt(child.result, 400)}` : '')
          : child.status === 'failed'
            ? (child.error ? `；错误：${safeReceipt(child.error, 400)}` : '；执行失败（无详细错误）')
            : (child.error ? `；原因：${safeReceipt(child.error, 400)}` : '')
      recoveryLines.push(`- 已接单 ${child.id}（${statusLabel}）：${safeReceipt(child.title, 100)}${detail}`)
      if (settled) {
        this.recoveryChildrenToAck.push({
          childId: child.id,
          runId: child.runId,
          delegateSourceRunId: child.delegateSourceRunId!,
          expected: this.ports.childVersionExpectation(child)
        })
      }
    }
    for (const entry of freshPendingRejects) {
      if (recoveryLines.length >= 30) break
      recoveryLines.push(`- 未建单（运行 ${entry.runId}）：${safeReceipt(entry.reason, 600)}`)
      this.recoveryRejectsToAck.push(entry)
    }
    const hasP2Notice = p2Buckets.adopted.length > 0 || p2Buckets.manualCheck.length > 0 || p2Buckets.abandonedBuilding.length > 0
    if (!p2Buckets.adoptedCommitted && p2Buckets.adopted.length > 0) {
      this.ports.dispatchRecovery.state.recordPreview(taskId, claim.runId, p2Buckets.adopted)
    }
    const recoveryNotice = recoveryLines.length || hasP2Notice
      ? delegateRecoveryNotice(recoveryLines, hasP2Notice ? {
          adopted: p2Buckets.adopted,
          adoptedCommitted: p2Buckets.adoptedCommitted,
          manualCheck: p2Buckets.manualCheck,
          abandonedBuilding: p2Buckets.abandonedBuilding
        } : undefined)
      : ''
    const freshLate = this.ports.undeliveredInvestigations(liveParent).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    const enforceChildMonitors = this.ports.monitorManager.modeFor('child-task') === 'enforce'
    let overflowEligible = 0
    // B2：5 篇限额仅施加于通过身份核验并实际可发送的有效报告，拒领/异代记录跳过且绝不挤占有效报告配额
    for (const child of freshLate) {
      const latestChild = this.ports.store.get(child.id)
      if (!latestChild || latestChild.delegateDeliveredAt || !this.ports.isInvestigationSettled(latestChild)) continue
      const childExpected = this.ports.childVersionExpectation(latestChild)
      // H5 / H6 / H3：仅在 child-task 处于 enforce 时认领经 enforce+owner 授权创建的监测；
      // shadow/observer 及历史 shadow 升权记录绝不介入或阻断业务迟到回灌
      const allMonitors = enforceChildMonitors
        ? this.ports.monitorManager.list('child-task').filter(
          (snap) => this.ports.monitorManager.isAuthoritativeOwner(snap.monitorId) && snap.identity.taskId === taskId && snap.target.id === latestChild.id
        )
        : []
      if (!allMonitors.length) {
        if (this.deliverableLateBatch.length < LATE_INVESTIGATION_MAX_REPORTS) {
          this.deliverableLateBatch.push({ child: latestChild, expected: childExpected, hasMonitor: false })
        } else {
          overflowEligible++
        }
        continue
      }
      const alreadyDeliveredForRun = allMonitors.some((snap) => {
        if (!snap.delivered) return false
        const deliveredRunId = snap.settledTargetRunId ?? snap.lateTargetRunId ?? snap.target.runId
        return deliveredRunId === latestChild.runId
      })
      if (alreadyDeliveredForRun) continue
      const outcome = latestChild.status === 'done' ? 'succeeded' : 'failed'
      const eligibleMonitors: Array<{ snap: (typeof allMonitors)[number]; claimRunId: string | undefined; confirmRunId: string | undefined }> = []
      for (const snap of allMonitors) {
        if (snap.lifecycle !== 'ended' || snap.delivered || snap.deliveryClaimed) continue
        const boundRunId = snap.target.runId ?? snap.settledTargetRunId ?? snap.lateTargetRunId
        const retryCancelled = this.ports.taskScopes.peek(latestChild.id)?.cancelledRetries.get(snap.monitorId)
        if (retryCancelled && this.ports.store.matches(latestChild.id, retryCancelled.expected) && boundRunId === retryCancelled.originRunId) {
          eligibleMonitors.push({ snap, claimRunId: retryCancelled.originRunId, confirmRunId: retryCancelled.originRunId })
          continue
        }
        // B3：严格核对监测已绑定的子运行身份，绝不用当前运行反填未绑定的历史监测，也绝不允许旧监测认领新替换运行
        if (boundRunId !== latestChild.runId) continue
        eligibleMonitors.push({ snap, claimRunId: latestChild.runId, confirmRunId: undefined })
      }
      if (!eligibleMonitors.length) continue
      if (this.deliverableLateBatch.length >= LATE_INVESTIGATION_MAX_REPORTS) {
        overflowEligible++
        continue
      }
      const claimedForChild: MonitorDeliveryReceipt[] = []
      let batchConfirmRunId: string | undefined
      for (const { snap, claimRunId, confirmRunId } of eligibleMonitors) {
        if (!isTerminalOutcome(snap.end?.targetOutcome) && !snap.lateTargetOutcome) {
          this.ports.monitorManager.settleTarget(snap.monitorId, outcome, claimRunId)
        }
        const receipt = this.ports.monitorManager.claimDelivery(snap.monitorId, claimRunId)
        if (receipt) {
          claimedForChild.push(receipt)
          if (confirmRunId !== undefined) batchConfirmRunId = confirmRunId
        }
      }
      if (!claimedForChild.length) continue
      this.lateMonitorReceipts.set(latestChild.id, claimedForChild)
      this.deliverableLateBatch.push({ child: latestChild, expected: childExpected, hasMonitor: true, ...(batchConfirmRunId !== undefined ? { confirmRunId: batchConfirmRunId } : {}) })
    }
    // 运行中家族备注热同步：先预览（≤4000 字封顶），仅在发送成功后经 acknowledgeRecovery 推进已见版本
    this.followUpFamilyDelta = this.ports.peekFamilyNotesDelta(taskId)
    const familyNotesSuffix = this.followUpFamilyDelta ? `\n\n${this.followUpFamilyDelta.deltaText}` : ''
    // A1 领队续聊重评锚点：发送前零 await 现算，仅普通用户续聊且非显式接力时附于消息尾部；
    // 不改写 baseFollowUpContent（live→resume 多次调用恒仅包含一个锚点），字符数计入迟到调查附加预算。
    const dispatchAnchorText = this.ports.buildUserFollowUpDispatchAnchor(taskId, claim.runId, liveParent, backend, {
      origin: opts?.origin,
      relay: opts?.relay
    })
    const deliveriesNotice = dispatchAnchorText ? this.ports.openDeliveriesNotice(liveParent) : ''
    const dispatchAnchorSuffix = dispatchAnchorText ? `\n\n${dispatchAnchorText}${deliveriesNotice ? `\n\n${deliveriesNotice}` : ''}` : ''
    let lateNotice = ''
    if (this.deliverableLateBatch.length) {
      const lateReports: FeedbackReport[] = this.deliverableLateBatch.map(({ child }) => {
        const existing = this.registeredLateReports.get(child.id)
        if (existing && existing.sourceRunId === child.runId) return existing
        const worker = this.ports.workerNameOf(child)
        const rawText = this.ports.lateInvestigationRawText(child)
        const copy = this.persistedLateCopies.get(child.id)
        const registered = runFeedbackState.registry.registerInvestigateReport({
          sourceTaskId: child.id,
          sourceRunId: child.runId,
          title: child.title,
          worker,
          status: child.status,
          fullText: rawText,
          ...(copy ? { copyPath: copy.copyPath, copyAbsPath: copy.copyAbsPath, copyLocation: copy.copyLocation } : {})
        })
        this.registeredLateReports.set(child.id, registered)
        return registered
      })
      lateNotice = renderLateInvestigationAttachment({
        reports: lateReports,
        remainingCount: overflowEligible,
        transport: hostCtx.transport,
        reservedInjectCp: countCodepoints(recoveryNotice) + countCodepoints(familyNotesSuffix) + countCodepoints(dispatchAnchorSuffix)
      })
    }
    return `${baseFollowUpContent}${recoveryNotice}${lateNotice}${familyNotesSuffix}${dispatchAnchorSuffix}`
  }

  acknowledgeRecovery(): void {
    const { taskId, claim } = this.follow
    if (!this.ports.isCurrentRun(claim)) return
    if (this.followUpFamilyDelta !== null) {
      this.ports.commitFamilyNotesVersion(taskId, this.followUpFamilyDelta.version)
      this.followUpFamilyDelta = null
    }
    for (const { child, expected: childExpected, hasMonitor, confirmRunId } of this.deliverableLateBatch) {
      const latestRunId = this.ports.store.get(child.id)?.runId
      const stillSameTarget = this.ports.store.matches(child.id, childExpected)
      if (hasMonitor) {
        const receipts = this.lateMonitorReceipts.get(child.id) ?? []
        let confirmed = false
        for (const receipt of receipts) {
          const targetRunForConfirm = confirmRunId ?? latestRunId
          if (stillSameTarget && this.ports.monitorManager.confirmDelivery(receipt, { currentTargetRunId: targetRunForConfirm })) {
            confirmed = true
            this.ports.taskScopes.peek(child.id)?.cancelledRetries.delete(receipt.monitorId)
          } else {
            this.ports.monitorManager.releaseDelivery(receipt)
          }
        }
        this.lateMonitorReceipts.delete(child.id)
        if (confirmed) this.ports.markChildReportDelivered(child.id, child.runId, childExpected)
      } else if (stillSameTarget) {
        this.ports.markChildReportDelivered(child.id, child.runId, childExpected)
      }
    }
    for (const item of this.recoveryChildrenToAck) {
      const latest = this.ports.store.get(item.childId)
      if (!latest || latest.parentTaskId !== taskId || latest.delegateSourceRunId !== item.delegateSourceRunId) continue
      this.ports.markChildReportDelivered(item.childId, item.runId, item.expected)
    }
    if (this.recoveryRejectsToAck.length) {
      const current = this.ports.store.get(taskId)
      const keys = new Set(this.recoveryRejectsToAck.map((entry) => JSON.stringify([entry.runId, entry.key ?? '', entry.reason])))
      if (current?.delegateRejections) this.ports.store.updateIf(taskId, runCondition(claim), { delegateRejections: current.delegateRejections.map((entry) =>
        !entry.deliveredAt && keys.has(JSON.stringify([entry.runId, entry.key ?? '', entry.reason])) ? { ...entry, deliveredAt: Date.now() } : entry) })
    }
  }
}

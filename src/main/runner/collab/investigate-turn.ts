// 单批只读调查的回合执行：取回执、领送达凭据、经统一回灌管线投递，发送成功后才盖送达戳。
import { turnErrorWithReason, type BackendSession } from '../../backends/types'
import type { InvestigateCall } from '../../collab-types'
import { escapeProtocolLiterals } from '../../execution/feedback-budget'
import { buildInvestigateFeedbackPlan, type FeedbackPipeline } from '../../execution/feedback-pipeline'
import type { FeedbackReport } from '../../execution/feedback-store'
import { runCondition, type RunClaim } from '../../execution/identity'
import type { MonitorDeliveryReceipt } from '../../execution/monitor'
import { investigationNoticeFeedback } from '../../prompts'
import type { TaskExpectation } from '../../store'
import type { InvestigateTurnPorts } from './ports'
import type { InvestigateBatchWake, InvestigateReceipt } from './types'

export class InvestigateTurn {
  constructor(private readonly ports: InvestigateTurnPorts) {}

  /** 执行单批只读调查（批次并发 + 统一回灌管线投递 + 单写预算防重复计数） */
  async executeInvestigateCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly InvestigateCall[],
    depth: number,
    claim: RunClaim,
    wake?: InvestigateBatchWake
  ): Promise<{ handled: boolean; finalText: string; scanTexts: string[] }> {
    const isMcp = this.ports.mcpServer.hasRun(taskId, claim.runId)
    const seen = new Set<string>()
    const calls = rawCalls.filter((call) => {
      const key = `${call.to}\n${call.prompt}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!calls.length) return { handled: false, finalText: '', scanTexts: [] }
    const expected = runCondition(claim)
    const runState = this.ports.ensureRunFeedbackState(claim)
    const invCountBefore = runState.budget.investigationCount
    type RawReportItem = { to: string; rawText: string; childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string }
    type RawNoticeItem = { to: string; text: string; pending?: boolean; childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string; retryQueuedCancel?: boolean }
    const reports: RawReportItem[] = []
    const notices: RawNoticeItem[] = []
    const batchWait = this.ports.currentBatchWait()
    let receipts: Array<InvestigateReceipt | null>
    if (batchWait !== undefined) {
      if (!this.ports.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
      receipts = await this.ports.runInvestigateBatch(taskId, calls, depth, batchWait, wake)
      if (!this.ports.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
    } else {
      receipts = []
      for (const call of calls) {
        if (!this.ports.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
        const receipt = await this.ports.investigate({ sourceTaskId: taskId, call, depth }) ?? null
        if (!this.ports.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
        receipts.push(receipt)
      }
    }
    const safe = (text: string) => escapeProtocolLiterals(text.trim())
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]
      const receipt = receipts[i]
      if (typeof receipt === 'string') {
        if (receipt.trim()) reports.push({ to: call.to, rawText: receipt.trim() })
      } else if (receipt?.kind === 'report') {
        if (receipt.text.trim()) reports.push({ to: call.to, rawText: receipt.text.trim(), childId: receipt.childId, runId: receipt.runId, expected: receipt.expected, monitorId: receipt.monitorId })
      } else if (receipt?.kind === 'pending' || receipt?.kind === 'failed') {
        notices.push({ to: call.to, text: safe(receipt.text), ...(receipt.kind === 'pending' ? { pending: true } : { childId: receipt.childId, runId: receipt.runId, expected: receipt.expected, monitorId: receipt.monitorId, retryQueuedCancel: receipt.retryQueuedCancel }) })
      }
    }
    if (!reports.length && !notices.length) return { handled: false, finalText: '', scanTexts: [] }
    // H2 送达凭据闭环（B1 / B4）+ 统一回灌管线：
    // 先按子单与版本期望（含无 runId 排队取消态）验身并经 wrapBatchPrompt 延迟到真正投递后端前零 await 领证；
    // 发送失败、归属失效或 confirmDelivery 拒签立即释放凭据且绝不落「调查结果已回灌」留痕；
    // 全部批次发送成功并双向核验版本与凭据后，才确认盖章并写入结构化边界事件。
    const canAdmitSnapshot = (item: { childId?: string; runId?: string; expected?: TaskExpectation; pending?: boolean }): boolean => {
      if (item.pending) return true
      if (!item.childId) return true
      const latest = this.ports.store.get(item.childId)
      if (item.expected) {
        if (!latest || !this.ports.isChildTerminalSettled(latest) || !this.ports.store.matches(item.childId, item.expected)) return false
      } else if (item.runId !== undefined) {
        if (!latest || !this.ports.isChildTerminalSettled(latest) || latest.runId !== item.runId) return false
      } else if (latest && !this.ports.isChildTerminalSettled(latest)) {
        return false
      }
      if (latest?.delegateDeliveredAt) return false
      return true
    }
    const eligibleReports = reports.filter(canAdmitSnapshot)
    const eligibleNotices = notices.filter(canAdmitSnapshot)
    if (!eligibleReports.length && !eligibleNotices.length) return { handled: false, finalText: '', scanTexts: [] }
    const transport: 'mcp' | 'prompt' = isMcp ? 'mcp' : 'prompt'
    const reportMetaById = new Map<string, RawReportItem>()
    const registeredReports: FeedbackReport[] = eligibleReports.map((r) => {
      const reg = runState.registry.registerInvestigateReport({
        sourceTaskId: r.childId ?? '',
        ...(r.runId ? { sourceRunId: r.runId } : {}),
        title: `只读调查 · ${r.to}`,
        worker: r.to,
        status: 'done',
        fullText: r.rawText
      })
      reportMetaById.set(reg.reportId, r)
      return reg
    })
    type ClaimedReport = RawReportItem & { receipt?: MonitorDeliveryReceipt }
    type ClaimedNotice = RawNoticeItem & { receipt?: MonitorDeliveryReceipt }
    const claimedByBatch = new Map<number, MonitorDeliveryReceipt[]>()
    const deliverableReportsByBatch = new Map<number, ClaimedReport[]>()
    const deliverableNoticesByBatch = new Map<number, ClaimedNotice[]>()
    const releaseBatchClaimed = (batchIndex: number) => {
      const list = claimedByBatch.get(batchIndex)
      if (list) {
        for (const receipt of list) this.ports.monitorManager.releaseDelivery(receipt)
        claimedByBatch.delete(batchIndex)
      }
      deliverableReportsByBatch.delete(batchIndex)
      deliverableNoticesByBatch.delete(batchIndex)
    }
    const releaseAllClaimed = () => {
      for (const batchIndex of [...claimedByBatch.keys()]) releaseBatchClaimed(batchIndex)
    }
    const claimForBatch = (batchIndex: number, item: { childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string; pending?: boolean }): { allowed: boolean; receipt?: MonitorDeliveryReceipt } => {
      if (!canAdmitSnapshot(item)) return { allowed: false }
      if (item.pending || !item.monitorId) return { allowed: true }
      const receipt = this.ports.monitorManager.claimDelivery(item.monitorId, item.runId)
      if (!receipt) return { allowed: false }
      const bucket = claimedByBatch.get(batchIndex) ?? []
      bucket.push(receipt)
      claimedByBatch.set(batchIndex, bucket)
      return { allowed: true, receipt }
    }
    const hasPending = eligibleNotices.some((notice) => notice.pending)
    const noticeBlock = eligibleNotices.length
      ? investigationNoticeFeedback(eligibleNotices, { lateDelivery: !!this.ports.store.get(taskId) && this.ports.supportsLateInvestigationDelivery(this.ports.store.get(taskId)!) })
      : ''
    const pipeline = this.ports.createFeedbackPipeline(taskId, session, claim)
    const plan = buildInvestigateFeedbackPlan({ reports: registeredReports, noticeBlock, transport })
    this.ports.runtimeStatus?.setPhase(taskId, 'delivering_feedback', {
      runId: claim.runId,
      detail: '回灌只读调查结果，等待领队继续',
      afterReply: true
    })
    let delivered: Awaited<ReturnType<FeedbackPipeline['deliver']>>
    try {
      delivered = await pipeline.deliver({
        channel: registeredReports.length ? 'investigate' : 'investigate_notice',
        boundaryText: registeredReports.length && !eligibleNotices.length ? '调查结果已回灌，等待继续'
          : registeredReports.length ? '调查结果已回灌（另有调查未产出结果，原因一并告知），等待继续'
            : hasPending ? '调查尚未完成：子单仍在运行，已如实告知领队'
              : '调查未产出结果，原因已告知领队',
        deferBoundary: true,
        reports: registeredReports,
        ...plan,
        wrapBatchPrompt: (batch) => () => {
          releaseBatchClaimed(batch.batchIndex)
          const batchReports: ClaimedReport[] = []
          for (const reportId of batch.reportIds) {
            const meta = reportMetaById.get(reportId)
            if (!meta) continue
            const admitted = claimForBatch(batch.batchIndex, meta)
            if (admitted.allowed) batchReports.push({ ...meta, receipt: admitted.receipt })
          }
          const batchNotices: ClaimedNotice[] = []
          const isLastBatch = batch.batchIndex === batch.batchCount - 1
          if (isLastBatch) {
            for (const n of eligibleNotices) {
              const admitted = claimForBatch(batch.batchIndex, n)
              if (admitted.allowed) batchNotices.push({ ...n, receipt: admitted.receipt })
            }
          }
          if (!batchReports.length && !batchNotices.length) {
            releaseBatchClaimed(batch.batchIndex)
            return null
          }
          deliverableReportsByBatch.set(batch.batchIndex, batchReports)
          deliverableNoticesByBatch.set(batch.batchIndex, batchNotices)
          return batch.prompt
        },
        onAcknowledge: (_deliveredReportIds, feedbackId) => {
          if (runState.budget.investigationCount === invCountBefore) {
            runState.budget.investigationCount += calls.length
          }
          let confirmedReports = 0
          let confirmedTerminalNotices = 0
          let pendingNotices = 0
          for (const list of deliverableReportsByBatch.values()) {
            for (const item of list) {
              const latestRunId = item.childId ? this.ports.store.get(item.childId)?.runId : undefined
              const stillSameTarget = !item.childId || !item.expected || this.ports.store.matches(item.childId, item.expected)
              if (item.receipt) {
                if (stillSameTarget && this.ports.monitorManager.confirmDelivery(item.receipt, { currentTargetRunId: latestRunId })) {
                  confirmedReports++
                  if (item.childId) this.ports.markChildReportDelivered(item.childId, item.runId, item.expected)
                } else {
                  this.ports.monitorManager.releaseDelivery(item.receipt)
                }
              } else if (stillSameTarget) {
                confirmedReports++
                if (item.childId) this.ports.markChildReportDelivered(item.childId, item.runId, item.expected)
              }
            }
          }
          for (const list of deliverableNoticesByBatch.values()) {
            for (const item of list) {
              if (item.pending) {
                pendingNotices++
                continue
              }
              const latestRunId = item.childId ? this.ports.store.get(item.childId)?.runId : undefined
              const stillSameTarget = !item.childId || !item.expected || this.ports.store.matches(item.childId, item.expected)
              if (item.receipt) {
                const confirmRunId = item.retryQueuedCancel ? item.runId : latestRunId
                if (stillSameTarget && this.ports.monitorManager.confirmDelivery(item.receipt, { currentTargetRunId: confirmRunId })) {
                  confirmedTerminalNotices++
                  if (item.childId) this.ports.taskScopes.peek(item.childId)?.cancelledRetries.delete(item.receipt.monitorId)
                  if (item.childId) this.ports.markChildReportDelivered(item.childId, item.retryQueuedCancel ? undefined : item.runId, item.expected)
                } else {
                  this.ports.monitorManager.releaseDelivery(item.receipt)
                }
              } else if (stillSameTarget) {
                confirmedTerminalNotices++
                if (item.childId) this.ports.markChildReportDelivered(item.childId, item.runId, item.expected)
              }
            }
          }
          claimedByBatch.clear()
          deliverableReportsByBatch.clear()
          deliverableNoticesByBatch.clear()
          const hasNotice = confirmedTerminalNotices > 0 || pendingNotices > 0
          if (confirmedReports > 0 || hasNotice) {
            const finalBoundaryText = confirmedReports > 0 && !hasNotice ? '调查结果已回灌，等待继续'
              : confirmedReports > 0 ? '调查结果已回灌（另有调查未产出结果，原因一并告知），等待继续'
                : pendingNotices > 0 ? '调查尚未完成：子单仍在运行，已如实告知领队'
                  : '调查未产出结果，原因已告知领队'
            this.ports.emitFeedbackBoundary(
              taskId,
              confirmedReports > 0 ? 'investigate' : 'investigate_notice',
              finalBoundaryText,
              expected,
              feedbackId
            )
          }
        }
      })
    } catch (error) {
      releaseAllClaimed()
      throw error
    }
    if (delivered.skippedEmpty) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!this.ports.isCurrentRun(claim)) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!delivered.ok) {
      releaseAllClaimed()
      throw turnErrorWithReason(delivered.error || '调查结果回灌回合失败', delivered.endReason)
    }
    const responseText = delivered.response ?? ''
    return { handled: true, finalText: responseText, scanTexts: [delivered.delegationText ?? '', responseText] }
  }
}

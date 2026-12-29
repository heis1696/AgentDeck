// 单批只读调查的回合执行：取回执、领送达凭据、经统一回灌管线投递，发送成功后才盖送达戳。
import { turnErrorWithReason, type BackendSession } from '../../backends/types'
import type { InvestigateCall } from '../../collab-types'
import { escapeProtocolLiterals } from '../../execution/feedback-budget'
import { buildInvestigateFeedbackPlan, type FeedbackPipeline } from '../../execution/feedback-pipeline'
import type { FeedbackReport } from '../../execution/feedback-store'
import { FeedbackJournalError, feedbackDigest, taskReportVersion } from '../../execution/feedback-journal'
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
      if (!latest || latest.parentTaskId !== taskId || !this.ports.isChildTerminalSettled(latest) || latest.delegateDeliveredAt) return false
      if (item.expected) {
        return this.ports.store.matches(item.childId, item.expected)
      }
      return item.runId === undefined || latest.runId === item.runId
    }
    for (const item of [...reports, ...notices]) {
      if (!item.childId || ('pending' in item && item.pending)) continue
      const source = this.ports.store.get(item.childId)
      if (source && !item.expected) {
        item.expected = {
          status: source.status, runId: item.runId ?? source.runId, executionOwner: source.executionOwner,
          attempt: source.attempt, endedAt: source.endedAt, reportVersionDigest: taskReportVersion(source)
        }
      }
    }
    const eligibleReports = reports.filter(canAdmitSnapshot)
    const eligibleNotices = notices.filter(canAdmitSnapshot)
    if (!eligibleReports.length && !eligibleNotices.length) return { handled: false, finalText: '', scanTexts: [] }
    const transport: 'mcp' | 'prompt' = isMcp ? 'mcp' : 'prompt'
    const reportMetaById = new Map<string, RawReportItem>()
    const registeredReports: FeedbackReport[] = eligibleReports.map((r) => {
      const reg = runState.registry.registerInvestigateReport({
        sourceTaskId: r.childId ?? '',
        expected: r.expected,
        ...(r.runId ? { sourceRunId: r.runId } : {}),
        title: `只读调查 · ${r.to}`,
        worker: r.to,
        status: 'done',
        fullText: r.rawText
      })
      reportMetaById.set(reg.reportId, r)
      return reg
    })
    type Item = RawReportItem | RawNoticeItem
    const items: Item[] = [...eligibleReports, ...eligibleNotices]
    const claimed = new Map<Item, MonitorDeliveryReceipt>()
    const releaseAllClaimed = () => {
      for (const receipt of claimed.values()) this.ports.monitorManager.releaseDelivery(receipt)
      claimed.clear()
    }
    const claimItems = (batch: Item[]): boolean => {
      for (const item of batch) {
        if (!canAdmitSnapshot(item)) return false
        if (!item.monitorId || ('pending' in item && item.pending) || claimed.has(item)) continue
        const receipt = this.ports.monitorManager.claimDelivery(item.monitorId, item.runId)
        if (!receipt) return false
        claimed.set(item, receipt)
      }
      return true
    }
    const hasPending = eligibleNotices.some((notice) => notice.pending)
    const noticeBlock = eligibleNotices.length
      ? investigationNoticeFeedback(eligibleNotices, { lateDelivery: !!this.ports.store.get(taskId) && this.ports.supportsLateInvestigationDelivery(this.ports.store.get(taskId)!) })
      : ''
    const channel = registeredReports.length ? 'investigate' : 'investigate_notice'
    const boundaryText = registeredReports.length && !eligibleNotices.length ? '调查结果已回灌，等待继续'
      : registeredReports.length ? '调查结果已回灌（另有调查未产出结果，原因一并告知），等待继续'
        : hasPending ? '调查尚未完成：子单仍在运行，已如实告知领队'
          : '调查未产出结果，原因已告知领队'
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
        channel, boundaryText,
        deferBoundary: true,
        reports: registeredReports,
        ...plan,
        requestKey: feedbackDigest(calls.map(call => [call.to, call.prompt])),
        noticesCurrent: () => eligibleNotices.every(canAdmitSnapshot),
        noticeVersions: eligibleNotices.flatMap(n => n.expected?.reportVersionDigest ? [n.expected.reportVersionDigest] : []),
        wrapBatchPrompt: (batch) => () => {
          const batchItems: Item[] = batch.reportIds.map(id => reportMetaById.get(id)!)
          if (batch.batchIndex === batch.batchCount - 1) batchItems.push(...eligibleNotices)
          // 批内拒领时整批跳过，避免把未领证的原文夹带在其他报告中。
          return batchItems.length && claimItems(batchItems) ? batch.prompt : null
        },
        onAcknowledge: () => {
          // 已确认批次在重启或重试时跳过发包，仍须为其重新核验并领取本轮监测凭据。
          if (!claimItems(items)) return false
          for (const [item, receipt] of claimed) {
            const currentTargetRunId = 'retryQueuedCancel' in item && item.retryQueuedCancel
              ? item.runId : item.childId ? this.ports.store.get(item.childId)?.runId : undefined
            if (!this.ports.monitorManager.confirmDelivery(receipt, { currentTargetRunId })) return false
          }
          if (!this.ports.store.transaction) {
            for (const item of items) {
              if (!item.childId || ('pending' in item && item.pending)) continue
              const runId = 'retryQueuedCancel' in item && item.retryQueuedCancel ? undefined : item.runId
              if (this.ports.markChildReportDelivered(item.childId, runId, item.expected) === false) return false
            }
          }
          return true
        },
        commit: tx => {
          for (const item of items) {
            if (!item.childId || ('pending' in item && item.pending)) continue
            const child = tx.get(item.childId)
            if (!child || child.parentTaskId !== taskId || child.delegateDeliveredAt || !item.expected
              || !this.ports.isChildTerminalSettled(child)
              || !tx.update(child.id, { delegateDeliveredAt: Date.now() }, item.expected)) {
              throw new FeedbackJournalError('调查子单已换代或送达条件写失败')
            }
          }
        },
        onCommitted: feedbackId => {
          if (runState.budget.investigationCount === invCountBefore) runState.budget.investigationCount += calls.length
          for (const item of items) {
            if (!item.childId || ('pending' in item && item.pending)) continue
            const retryCancelled = 'retryQueuedCancel' in item && item.retryQueuedCancel
            if (retryCancelled && item.monitorId) this.ports.taskScopes.peek(item.childId)?.cancelledRetries.delete(item.monitorId)
          }
          claimed.clear()
          this.ports.emitFeedbackBoundary(taskId, channel, boundaryText, expected, feedbackId)
        }
      })
    } catch (error) {
      releaseAllClaimed()
      throw error
    }
    if (delivered.skippedEmpty || delivered.recovered || delivered.deduplicated) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!this.ports.isCurrentRun(claim)) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!delivered.ok) {
      releaseAllClaimed()
      if (!delivered.stale) throw turnErrorWithReason(delivered.error || '调查结果回灌回合失败', delivered.endReason)
    }
    const responseText = delivered.response ?? ''
    return { handled: true, finalText: responseText, scanTexts: [delivered.delegationText ?? '', responseText] }
  }
}

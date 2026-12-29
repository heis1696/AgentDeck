// 通用回灌与委派回灌共用逐批预写、发包、确认和收尾。传输错误及未知结果只保留证据枚举。
import type { FeedbackBatchReceipt } from '../../shared/feedback-delivery'
import type { FeedbackBoundaryChannel } from '../../shared/types'
import { canReplayTurn, readTurnDelivery, readTurnEndReason, turnErrorWithReason, type BackendTurnResult } from '../backends/types'
import type { TaskTransaction } from '../store'
import type { PlannedFeedbackBatch } from './feedback-budget'
import { FeedbackJournal, FeedbackJournalError, feedbackDigest, type FeedbackBatchVersion, type FeedbackOwner } from './feedback-journal'
import type { FeedbackDeliveryResult, FeedbackReport } from './feedback-store'

export interface ReportIdentity {
  /** 本次报告的业务内容，忽略下轮可能重分配的短编号和副本位置。 */
  digest: string
  /** 可跨通道追溯的子单终态版本。 */
  sourceVersion?: string
}

export function reportIdentity(report: FeedbackReport): ReportIdentity {
  const expected = report.expected
  return {
    digest: feedbackDigest([report.kind, report.sourceTaskId, report.sourceRunId, report.sourceRound,
      report.sourceTaskId ? undefined : report.groupId, report.status, report.title, report.worker, report.fullText, report.summary,
      expected?.runId, expected?.attempt, expected?.endedAt, expected?.workVersion, expected?.deliveryVersion, expected?.reportVersionDigest]),
    sourceVersion: expected?.reportVersionDigest
  }
}

interface FeedbackDeliveryOptions {
  owner: FeedbackOwner
  channel: FeedbackBoundaryChannel
  feedbackId?: string
  /** 业务请求与无报告通知的摘要。 */
  contextDigest: string
  batches: readonly PlannedFeedbackBatch[]
  versions: (batch: PlannedFeedbackBatch) => readonly ReportIdentity[]
  familyNotesVersion?: number
  isStillActive: () => boolean
  isCurrent?: () => boolean
  mutationSeq?: () => number
  emitBoundary?: (batch: PlannedFeedbackBatch, feedbackId: string) => void
  wrapBatchPrompt?: (batch: PlannedFeedbackBatch) => string | (() => string | null)
  sendTurn: (prompt: string | (() => string | null)) => Promise<BackendTurnResult & { hadSideEffects?: boolean }>
  onAcknowledge?: (reportIds: string[], feedbackId: string) => void | boolean
  commit?: (tx: TaskTransaction) => void
  onCommitted: (batchCount: number, familyNotesVersion: number | undefined, feedbackId: string) => void
}

function batchVersion(batch: PlannedFeedbackBatch, identities: readonly ReportIdentity[]): FeedbackBatchVersion {
  return {
    batchIndex: batch.batchIndex,
    reportVersionDigest: feedbackDigest(identities.map(item => item.digest)),
    reportVersions: identities.map(item => item.sourceVersion ?? item.digest)
  }
}

function hasSideEffects(options: FeedbackDeliveryOptions, since: number, beforeMutation: number, value: unknown): boolean {
  const turn = value as Partial<BackendTurnResult> & { hadSideEffects?: boolean }
  if (turn?.hadSideEffects || turn?.response?.trim() || turn?.delegationText?.trim() || readTurnEndReason(value)
    || (options.mutationSeq?.() ?? 0) !== beforeMutation) return true
  const { store, taskId } = options.owner
  // sendTurn 的公开返回值不含内部 hadSideEffects，补核本回合的持久事件。
  const events = store?.readEvents?.(taskId, since) ?? []
  return events.length >= 5000 || events.some(e => e.kind === 'tool' ||
    ((e.kind === 'text' || e.kind === 'final') && !!e.text?.trim()))
}

function recordFailure(options: FeedbackDeliveryOptions, journal: FeedbackJournal, claim: FeedbackBatchReceipt,
  since: number, beforeMutation: number, value: unknown): BackendTurnResult['delivery'] {
  if (!options.isStillActive()) return 'uncertain'
  const delivery = readTurnDelivery(value)
  const safe = canReplayTurn(value) && !hasSideEffects(options, since, beforeMutation, value)
  const evidence = safe && (delivery === 'not_sent' || delivery === 'rejected') ? delivery : 'uncertain'
  journal.settle(claim, evidence)
  return evidence
}

async function sendBatch(options: FeedbackDeliveryOptions, journal: FeedbackJournal, batch: PlannedFeedbackBatch,
  initialClaim: FeedbackBatchReceipt, feedbackId: string): Promise<BackendTurnResult & { skippedEmpty?: boolean }> {
  let claim = initialClaim
  let resolved = false
  let skipped = false
  let previousPrompt = false
  const { store, taskId } = options.owner
  const since = store?.get(taskId)?.eventCount ?? 0
  const beforeMutation = options.mutationSeq?.() ?? 0
  let prompt: string | (() => string | null)
  try {
    options.emitBoundary?.(batch, feedbackId)
    prompt = options.wrapBatchPrompt?.(batch) ?? batch.prompt
  } catch (error) {
    // 尚未进入 sendTurn，有明确的未发送证据。
    if (options.isStillActive()) journal.settle(claim, 'not_sent')
    throw error
  }
  const guarded = () => {
    const current = journal.read()?.batches[batch.batchIndex]
    if (!options.isStillActive() || current?.state !== 'sending' || current.attemptId !== claim.attemptId
      || options.isCurrent?.() === false) {
      skipped = true
      return null
    }
    const text = typeof prompt === 'function' ? prompt() : prompt
    resolved = true
    skipped = text === null || !options.isStillActive() || options.isCurrent?.() === false
    if (skipped) return null
    const version = batchVersion(batch, options.versions(batch))
    if (version.reportVersionDigest !== claim.reportVersionDigest) claim = journal.revise(claim, version)
    previousPrompt = true
    return text
  }
  let turn: BackendTurnResult
  try {
    // 真实会话可能在异步重建连接时换代，延迟至实际发包前复验。
    if (typeof prompt === 'function' || options.owner.expected) turn = await options.sendTurn(guarded)
    else {
      const text = guarded()
      turn = text === null ? { ok: true, response: '' } : await options.sendTurn(text)
    }
  } catch (error) {
    try { recordFailure(options, journal, claim, since, beforeMutation, error) }
    catch (writeError) { if (!readTurnEndReason(error)) throw writeError }
    throw error
  }
  const structured = turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
  try {
    if (!options.isStillActive()) return { ok: false, response: '', error: 'Task execution is no longer active', endReason: turn.endReason }
    if (skipped && !previousPrompt && turn.ok && !turn.delivery && !turn.response && !turn.delegationText) {
      journal.settle(claim, 'not_sent')
      return { ...turn, skippedEmpty: true }
    }
    if (!turn.ok) {
      const delivery = recordFailure(options, journal, claim, since, beforeMutation, turn)
      return { ...turn, delivery }
    }
    if (!resolved || skipped || structured || (turn.delivery !== undefined && turn.delivery !== 'accepted')) {
      journal.settle(claim, 'uncertain')
      return { ok: false, response: '', error: '回灌批次缺少成功送达证据', endReason: turn.endReason }
    }
    journal.settle(claim, 'confirmed')
    return turn
  } catch (error) {
    throw structured ?? error
  }
}

// 回调成功但总确认写盘失败时，同一 Run 的重试只补写事务。跨 Run 的回调须按 feedbackId 幂等。
const acknowledgedHooks = new WeakMap<object, Set<string>>()
const acknowledging = new Set<string>()

export async function deliverFeedbackBatches(options: FeedbackDeliveryOptions): Promise<FeedbackDeliveryResult> {
  const { owner, batches, channel, contextDigest } = options
  const versions = batches.map(options.versions)
  const identity = feedbackDigest([channel, contextDigest, versions.flat().map(item => item.digest).sort()])
  const plan = batches.map((batch, index) => batchVersion(batch, versions[index]))
  let feedbackId = options.feedbackId?.trim() || 'fb_' + identity
  const deliveredReportIds: string[] = []
  let batchCount = 0
  const fail = (error: string): FeedbackDeliveryResult => ({ ok: false, feedbackId, batchCount, deliveredReportIds, error })
  const duplicate = (): FeedbackDeliveryResult => ({ ok: true, feedbackId, batchCount: 0, deliveredReportIds: [], deduplicated: true })
  const active = () => options.isStillActive() && options.isCurrent?.() !== false
  try {
    if (!active()) return fail('Task execution is no longer active')
    const journal = new FeedbackJournal(owner, identity, plan)
    // 生产路径的边界事件跟随持久身份。旧的无存储调用可沿用传入的显示 ID。
    if (owner.store?.transaction || !options.feedbackId?.trim()) feedbackId = journal.feedbackId
    const existing = journal.read()
    if (existing?.acknowledged) return duplicate()
    let lastTurn: BackendTurnResult | undefined
    const delegationTexts: string[] = []
    for (const batch of batches) {
      if (!active()) return fail('回灌任务或报告版本已变化')
      const claim = existing?.batches[batch.batchIndex]?.state === 'confirmed' ? undefined
        : journal.claim(batch.batchIndex, options.familyNotesVersion)
      if (claim) {
        const turn = await sendBatch(options, journal, batch, claim, feedbackId)
        if (turn.skippedEmpty) return { ok: true, feedbackId, batchCount, deliveredReportIds, skippedEmpty: true }
        batchCount++
        if (!turn.ok) return { ...fail(turn.error || '回灌回合失败'), endReason: turn.endReason, delivery: turn.delivery }
        lastTurn = turn
        if (turn.delegationText) delegationTexts.push(turn.delegationText)
      } else batchCount++
      for (const id of batch.reportIds) if (!deliveredReportIds.includes(id)) deliveredReportIds.push(id)
    }
    if (!active()) {
      const stale = fail('回灌任务或报告版本已变化')
      return options.isStillActive() && lastTurn
        ? { ...stale, stale: true, response: lastTurn.response, delegationText: delegationTexts.join('\n') }
        : stale
    }
    const receipt = journal.read()
    if (!receipt || receipt.batches.some(batch => batch.state !== 'confirmed')) return fail('回灌批次尚未全部确认')
    if (receipt.acknowledged) return duplicate()
    if (acknowledging.has(journal.feedbackId)) return fail('回灌总确认正在进行')
    acknowledging.add(journal.feedbackId)
    try {
      const hooks = acknowledgedHooks.get(owner.memory) ?? new Set<string>()
      if (options.onAcknowledge && !hooks.has(journal.feedbackId)) {
        if (options.onAcknowledge(deliveredReportIds, feedbackId) === false) return fail('回灌总确认被拒绝')
        hooks.add(journal.feedbackId)
        acknowledgedHooks.set(owner.memory, hooks)
      }
      if (!active()) return fail('回灌任务或报告版本已变化')
      if (!journal.acknowledge(options.commit)) return duplicate()
      hooks.delete(journal.feedbackId)
    } finally {
      acknowledging.delete(journal.feedbackId)
    }
    if (!options.isStillActive()) return fail('Task execution is no longer active')
    options.onCommitted(receipt.batches.length, receipt.familyNotesVersion, feedbackId)
    return {
      ok: true, feedbackId, batchCount: receipt.batches.length, deliveredReportIds,
      response: lastTurn?.response ?? '', delegationText: delegationTexts.join('\n'),
      ...(lastTurn ? { delivery: lastTurn.delivery } : { recovered: true })
    }
  } catch (error) {
    if (error instanceof FeedbackJournalError) return fail(error.message)
    throw error
  }
}

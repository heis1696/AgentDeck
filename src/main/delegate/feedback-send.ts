// 报告副本落盘与按预算分批回灌。
import type { FeedbackBoundaryChannel } from '../../shared/types'
import type { BackendTurnResult } from '../backends/types'
import type { TaskExpectation } from '../store'
import { childReportEntry, REPORT_INLINE_MAX } from '../prompts'
import { reportCopyRelPath, writeReportCopy } from '../git'
import { planFeedbackBatches, type FeedbackBudgetItemInput } from '../execution/feedback-budget'
import { deliverFeedbackBatches, type ReportIdentity } from '../execution/feedback-delivery'
import { FeedbackJournalError, feedbackDigest, feedbackRequestDigest } from '../execution/feedback-journal'
import { buildChildReportBody } from './report'
import { childVersionExpectation, type DelegateRenderSpec, type DelegationSessionRuntime } from './runtime'

export async function persistChildCopy(
  rt: DelegationSessionRuntime,
  childId: string,
  markdown: string,
  turnSuffix: string
): Promise<{ copyAbs: string; copyRel: string; copyLocation?: 'repo' | 'userdata' } | null> {
  const { ctx, task, hasRepo } = rt
  if (ctx.persistReportCopy) {
    const persisted = await ctx.persistReportCopy({
      sourceTaskId: childId,
      workdir: task.workdir,
      markdown,
      turnSuffix
    })
    if (!persisted) return null
    return {
      copyAbs: persisted.copyAbsPath,
      copyRel: persisted.copyLocation === 'repo' ? persisted.copyPath : '',
      copyLocation: persisted.copyLocation
    }
  }
  if (!task.workdir || !hasRepo) return null
  const written = await writeReportCopy(task.workdir, childId, markdown, turnSuffix)
  if (!written) return null
  return {
    copyAbs: written,
    copyRel: reportCopyRelPath(task.workdir, written),
    copyLocation: 'repo'
  }
}

export async function sendBudgetedDelegateFeedback(rt: DelegationSessionRuntime, params: {
  channel: FeedbackBoundaryChannel
  boundaryText: string
  specs: readonly DelegateRenderSpec[]
  anchor: string | (() => string)
  revalidateBeforeSend?: () => boolean
  receipts?: ReadonlyMap<string, TaskExpectation>
  onAcknowledge?: () => void
  assemble: (bodyText: string, batchIndex: number, batchCount: number, anchorText: string, familyNotesDelta: string) => string
}): Promise<BackendTurnResult & { recovered?: boolean; deduplicated?: boolean }> {
  const { taskId, session, ctx, runId, checkActive, feedbackNote, state } = rt
  const { runner, store, feedbackState } = ctx
  const familyDeltaSnap = ctx.peekFamilyNotesDelta?.() ?? null
  const resolveAnchor = () => (typeof params.anchor === 'function' ? params.anchor() : params.anchor)
  const toBudgetItem = (spec: DelegateRenderSpec): FeedbackBudgetItemInput => ({
    reportId: `dlg_${spec.seq}`,
    kind: 'delegate',
    seq: spec.seq,
    worker: spec.workerLabel,
    title: spec.title,
    status: spec.status,
    rawText: spec.overrideBody !== undefined ? '' : (spec.bodyInput.status === 'done' ? (spec.bodyInput.result ?? '') : ''),
    ...(spec.overrideBody === undefined && spec.bodyInput.summary ? { summaryText: spec.bodyInput.summary } : {}),
    inlineMaxCp: REPORT_INLINE_MAX,
    allowPreview: false,
    renderEntry: ({ mode }) => {
      if (spec.overrideBody !== undefined) {
        return childReportEntry(spec.workerLabel, spec.status, spec.seq, spec.overrideBody)
      }
      const body = buildChildReportBody(
        mode === 'omitted' && spec.bodyInput.status === 'done'
          ? { ...spec.bodyInput, omitOriginalBody: true }
          : spec.bodyInput
      )
      return childReportEntry(spec.workerLabel, spec.status, spec.seq, body, spec.followMeta)
    }
  })
  params.revalidateBeforeSend?.()
  const batches = planFeedbackBatches({
    items: params.specs.map(toBudgetItem),
    anchor: resolveAnchor(),
    familyNotesDelta: familyDeltaSnap?.deltaText ?? '',
    assemblePrompt: ({ bodyText, batchIndex, batchCount, familyNotesDelta, anchor }) =>
      params.assemble(bodyText, batchIndex, batchCount, anchor, familyNotesDelta)
  })
  // 发包与盖戳都只使用本轮冻结的版本，避免等待期间被重写的 reportedChildren 冒领旧回执。
  const versions = new Map<string, TaskExpectation>()
  for (const spec of params.specs) {
    const child = state?.reportedChildren?.get(spec.childId)
    const expected = params.receipts?.get(spec.childId) ?? spec.expected ?? (child && childVersionExpectation(child))
    if (expected) versions.set(spec.childId, { ...expected })
  }
  const versionOf = (spec: DelegateRenderSpec): ReportIdentity => {
    const expected = versions.get(spec.childId)
    const sourceVersion = spec.overrideBody === undefined ? expected?.reportVersionDigest : undefined
    return {
      digest: feedbackDigest([spec.childId, sourceVersion, expected?.runId, expected?.attempt, expected?.deliveryVersion,
        spec.title, spec.workerLabel, spec.status, spec.bodyInput.result, spec.bodyInput.error, spec.overrideBody]),
      sourceVersion
    }
  }
  const result = await deliverFeedbackBatches({
    owner: {
      taskId, runId, store, expected: rt.expected, memory: feedbackState ?? state ?? ctx,
      requestDigest: rt.task ? feedbackRequestDigest(taskId, rt.task) : undefined
    },
    channel: params.channel,
    contextDigest: feedbackDigest([params.assemble('', 0, 1, '', '')]),
    batches,
    versions: batch => params.specs.filter(spec => batch.reportIds.includes(`dlg_${spec.seq}`)).map(versionOf),
    familyNotesVersion: familyDeltaSnap?.version,
    isStillActive: () => checkActive() && (!feedbackState || feedbackState.phase === 'active'),
    mutationSeq: () => feedbackState?.mcpMutationSeq ?? 0,
    emitBoundary: (batch, id) => feedbackNote(params.channel, batch.batchCount > 1
      ? `${params.boundaryText}（第 ${batch.batchIndex + 1}/${batch.batchCount} 批）` : params.boundaryText, id),
    wrapBatchPrompt: batch => () => {
      if (!params.revalidateBeforeSend?.()) return batch.prompt
      const subSpecs = params.specs.filter(spec => batch.reportIds.includes(`dlg_${spec.seq}`))
      const freshBatches = planFeedbackBatches({
        items: subSpecs.map(toBudgetItem),
        anchor: resolveAnchor(),
        familyNotesDelta: batch.batchIndex === 0 ? familyDeltaSnap?.deltaText ?? '' : '',
        assemblePrompt: ({ bodyText, familyNotesDelta, anchor }) =>
          params.assemble(bodyText, batch.batchIndex, batch.batchCount, anchor, familyNotesDelta)
      })
      return freshBatches.length === 1 ? freshBatches[0].prompt : null
    },
    sendTurn: prompt => ctx.peekFamilyNotesDelta
      ? runner.sendTurn(taskId, session, prompt, runId, { skipFamilyNotesDelta: true })
      : runner.sendTurn(taskId, session, prompt, runId),
    // 领队条件写与子单版本条件写同一事务，阻止旧 Run 的迟到回执盖到新运行。
    commit: tx => {
      if (!runId) return
      for (const spec of params.specs) {
        if (spec.overrideBody !== undefined) continue
        const child = tx.get(spec.childId)
        const expected = versions.get(spec.childId)
        if (!child || !expected || child.delegateDeliveredAt || child.parentTaskId !== taskId || !rt.isChildSettled(spec.childId)) continue
        const condition = { ...expected, delegateOwnerRunId: runId }
        if (!store.matches(spec.childId, condition)) continue
        if (!tx.update(spec.childId, { delegateDeliveredAt: Date.now() }, condition)) {
          throw new FeedbackJournalError('委派子单送达条件写失败')
        }
      }
    },
    onCommitted: (count, version, id) => {
      params.onAcknowledge?.()
      feedbackState?.deliveredFeedbackIds.add(id)
      if (version !== undefined) ctx.commitFamilyNotesVersion?.(version)
      ctx.onFeedbackTurnSent?.(count)
    }
  })
  return {
    ok: result.ok && !result.skippedEmpty,
    response: result.response ?? '',
    ...(result.error ? { error: result.error } : {}),
    ...(result.endReason ? { endReason: result.endReason } : {}),
    ...(result.delivery ? { delivery: result.delivery } : {}),
    ...(result.recovered ? { recovered: true } : {}),
    ...(result.deduplicated ? { deduplicated: true } : {}),
    ...(result.delegationText ? { delegationText: result.delegationText } : {})
  }
}

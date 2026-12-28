// 报告副本落盘与按预算分批回灌。
import type { FeedbackBoundaryChannel } from '../../shared/types'
import { turnErrorWithReason, type BackendTurnResult } from '../backends/types'
import { childReportEntry, REPORT_INLINE_MAX } from '../prompts'
import { reportCopyRelPath, writeReportCopy } from '../git'
import { planFeedbackBatches, type FeedbackBudgetItemInput } from '../execution/feedback-budget'
import { newFeedbackId } from '../execution/feedback-pipeline'
import { buildChildReportBody } from './report'
import type { DelegateRenderSpec, DelegationSessionRuntime } from './runtime'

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
  assemble: (bodyText: string, batchIndex: number, batchCount: number, anchorText: string, familyNotesDelta: string) => string
}): Promise<BackendTurnResult> {
  const { taskId, session, ctx, runId, checkActive, feedbackNote } = rt
  const { runner } = ctx
  const feedbackId = newFeedbackId()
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
  let lastTurn: BackendTurnResult = { ok: false, response: '', error: '回灌回合失败' }
  const delegationTexts: string[] = []
  for (let i = 0; i < batches.length; i++) {
    const batch = batches[i]
    const line = batches.length > 1 ? `${params.boundaryText}（第 ${i + 1}/${batches.length} 批）` : params.boundaryText
    feedbackNote(params.channel, line, feedbackId)
    const batchIds = new Set(batch.reportIds)
    const promptOrFactory = params.revalidateBeforeSend
      ? (): string => {
          const drifted = params.revalidateBeforeSend!()
          if (!drifted) return batch.prompt
          const subSpecs = params.specs.filter((spec) => batchIds.has(`dlg_${spec.seq}`))
          const freshBatches = planFeedbackBatches({
            items: subSpecs.map(toBudgetItem),
            anchor: resolveAnchor(),
            familyNotesDelta: familyDeltaSnap?.deltaText ?? '',
            assemblePrompt: ({ bodyText, familyNotesDelta, anchor }) =>
              params.assemble(bodyText, batch.batchIndex, batch.batchCount, anchor, familyNotesDelta)
          })
          return freshBatches[0]?.prompt ?? batch.prompt
        }
      : batch.prompt
    const turn = ctx.peekFamilyNotesDelta
      ? await runner.sendTurn(taskId, session, promptOrFactory, runId, { skipFamilyNotesDelta: true })
      : await runner.sendTurn(taskId, session, promptOrFactory, runId)
    const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
    if (!checkActive(structuredTurnErr)) return { ok: false, response: '', error: 'Task execution is no longer active' }
    if (!turn.ok) return turn
    lastTurn = turn
    if (turn.delegationText) delegationTexts.push(turn.delegationText)
  }
  if (familyDeltaSnap !== null) ctx.commitFamilyNotesVersion?.(familyDeltaSnap.version)
  ctx.onFeedbackTurnSent?.(batches.length)
  return {
    ...lastTurn,
    ...(delegationTexts.length > 1 ? { delegationText: delegationTexts.join('\n') } : {})
  }
}

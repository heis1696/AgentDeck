// 本轮汇报的发包前复验、正文组装与回灌失败兜底（均为同步函数）。
import type { TaskExpectation } from '../store'
import {
  buildEarlyFailureFeedback,
  buildReportFeedback,
  buildMcpReportFeedback,
  buildMcpEarlyFailureFeedback,
  undeliveredReportComment,
  type PendingChildSummary
} from '../prompts'
import type { McpActiveReportEntry } from '../mcp-delegation-server'
import type { DelegationContext } from './types'
import type { DelegateRenderSpec, DelegationSessionRuntime } from './runtime'
import type { sendBudgetedDelegateFeedback } from './feedback-send'

/** 发包前同步复验本轮送达期望；子单已换代则原地替换正文与 MCP 报告条目。 */
export function createRoundRevalidator(
  rt: DelegationSessionRuntime,
  round: {
    deliverExpectations: Map<string, TaskExpectation>
    roundRenderSpecs: DelegateRenderSpec[]
    roundMcpReports: McpActiveReportEntry[]
    roundEntryIndex: ReadonlyMap<string, { entryIdx: number; mcpIdx: number; workerLabel: string; seq: number }>
  }
): () => boolean {
  const { ctx, isChildSettled } = rt
  const { store } = ctx
  const { deliverExpectations, roundRenderSpecs, roundMcpReports, roundEntryIndex } = round
  // H1b：延迟至 sendTurn / startIsolatedTurn 真正发包前零 await 同步复验并重组正文与 MCP 报告表——
  // 归池或隔离回合异步清理/建连期间子单若已换代，同步替换正文、MCP 全文/路径/追问资格并剔除送达期望，
  // 确保发给领队的正文、MCP readReport/submitReview 与最终 delegateDeliveredAt 严格绑定同一版本。
  return (): boolean => {
    const driftNote = '状态已变化：发送报告前该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
    let drifted = false
    for (const [id, expected] of [...deliverExpectations.entries()]) {
      if (!isChildSettled(id) || !store.matches(id, expected)) {
        drifted = true
        deliverExpectations.delete(id)
        const live = store.get(id)
        const idxInfo = roundEntryIndex.get(id)
        if (idxInfo) {
          const liveStatus = live?.status ?? 'cancelled'
          const liveTitle = live?.title ?? roundRenderSpecs[idxInfo.entryIdx]?.title ?? id
          roundRenderSpecs[idxInfo.entryIdx] = {
            seq: idxInfo.seq,
            childId: id,
            workerLabel: idxInfo.workerLabel,
            title: liveTitle,
            status: liveStatus,
            bodyInput: { status: liveStatus },
            overrideBody: driftNote
          }
          const prev = roundMcpReports[idxInfo.mcpIdx]
          roundMcpReports[idxInfo.mcpIdx] = {
            seq: idxInfo.seq,
            childId: id,
            worker: idxInfo.workerLabel,
            title: live?.title ?? prev?.title ?? id,
            status: liveStatus,
            fullText: driftNote,
            reviewable: false
          }
        }
      }
    }
    ctx.setMcpActiveReports?.(roundMcpReports)
    return drifted
  }
}

/** 本轮汇报的回灌正文组装器。 */
export function createRoundAssembler(
  ctx: DelegationContext,
  round: {
    isMcp: boolean
    isEarlyFailureReturn: boolean
    rejectNotice: string
    remainingPending: PendingChildSummary[]
    budgetExhausted: boolean
  }
): Parameters<typeof sendBudgetedDelegateFeedback>[1]['assemble'] {
  const { isMcp, isEarlyFailureReturn, rejectNotice, remainingPending, budgetExhausted } = round
  return (bodyText, batchIndex, batchCount, anchorText, familyNotesDelta) => {
    const isLast = batchIndex === batchCount - 1
    const rejectForBatch = isLast ? rejectNotice : ''
    let base: string
    if (isEarlyFailureReturn) {
      base = isMcp
        ? buildMcpEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, {
            budgetExhausted,
            ...(anchorText ? { anchor: anchorText } : {}),
            ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
          })
        : (anchorText
          ? `${buildEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, { budgetExhausted })}\n\n${anchorText}`
          : buildEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, { budgetExhausted }))
    } else {
      base = isMcp
        ? buildMcpReportFeedback(bodyText, rejectForBatch, {
            mode: rejectForBatch ? 'rejects' : 'normal',
            anchor: anchorText || undefined,
            canManageFamilyNotes: ctx.canManageFamilyNotes,
            ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
          })
        : (anchorText ? `${buildReportFeedback(bodyText, rejectForBatch)}\n\n${anchorText}` : buildReportFeedback(bodyText, rejectForBatch))
    }
    const withBatchHint = batchCount > 1 && !isLast
      ? `${base}\n\n（本批为第 ${batchIndex + 1}/${batchCount} 批汇报，后续批次将紧接着送达；请简短确认收到即可。）`
      : base
    return familyNotesDelta ? `${withBatchHint}\n\n${familyNotesDelta}` : withBatchHint
  }
}

/** 回灌失败后把队员报告摘要落到领队 Issue 评论。 */
export function postUndeliveredReportExcerpt(rt: DelegationSessionRuntime): void {
  const { ctx, task, safeNote, safeAddIssueComment, isChildSettled, state } = rt
  const { store } = ctx
  const { allChildren } = state
  // 领队会话已死（如应用重启）时回灌无处可去——把队员报告摘要落到 Issue 评论，
  // 别让成果随领队静默丢失；不自动重启领队，是否续跑留给用户；
  // 摘要构建（含 store.get 磁盘读）与评论写入统一异常隔离，绝不得覆盖结构化 endReason
  const issueId = task.issueId
  if (issueId && allChildren.length) {
    try {
      const excerpts = allChildren.slice(0, 5).map((id) => {
        const child = store.get(id)
        const settled = child ? isChildSettled(id) : false
        const summary = !child
          ? '（任务已不存在）'
          : !settled
            ? `（${child.status === 'failed' ? '自动重试中' : '运行中'}，尚未终局）`
            : child.status === 'done'
              ? ((child.result ?? '').slice(0, 400) || '（无最终输出）')
              : child.status === 'failed'
                ? (child.error ? `错误：${child.error.slice(0, 400)}` : '（执行失败）')
                : (child.error ? `原因：${child.error.slice(0, 400)}` : '（已取消）')
        return `- **${child?.title ?? id}**（${child?.status ?? '?'}）：${summary}`
      }).join('\n')
      const comment = safeAddIssueComment(issueId, undeliveredReportComment(excerpts))
      if (!comment) safeNote(`⚠ Issue 评论未送达（Issue 不存在），队员报告摘要转投任务时间线：\n${excerpts}`)
    } catch (err) {
      console.error('[Delegate] fallback excerpt build failed', err)
    }
  }
}

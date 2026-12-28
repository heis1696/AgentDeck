// 零新单或全被拒时的拒单回灌。
import { readTurnEndReason, turnErrorWithReason } from '../backends/types'
import {
  buildRejectionFeedbackPrompt,
  buildMcpRejectionFeedbackPrompt,
  DELEGATE_REJECT_EXCERPT_MARK,
  type PendingChildSummary
} from '../prompts'
import { parseRoundNotes } from './protocol'
import type { DelegationSessionRuntime } from './runtime'

const stripRejectExcerpt = (reason: string): string => {
  const excerptStart = reason.indexOf(DELEGATE_REJECT_EXCERPT_MARK)
  return excerptStart < 0 ? reason : reason.slice(0, excerptStart)
}

export async function feedbackRejections(rt: DelegationSessionRuntime, pendingSummaries?: PendingChildSummary[]): Promise<boolean> {
  const { taskId, session, ctx, runId, isMcp, rosterText, state, active, checkActive, note, safeNote, feedbackNote, syncMcpRoundReviews, pendingRejections, acknowledgeRejections } = rt
  const { runner } = ctx
  const { budget } = state
  if (!active()) return false
  const rejects = pendingRejections()
  const policyOnly = rejects.length > 0 && rejects.every((reason) => /防环拒单|委派层级已达上限|全链委派轮数预算已耗尽/.test(stripRejectExcerpt(reason)))
  if (!rejects.length || state.rejectedFeedbacks >= (policyOnly ? 1 : 2)) return false
  state.rejectedFeedbacks++
  feedbackNote('delegate_reject', `⚠ ${rejects.length} 条派单被拒（未建单），原因回灌给领队改派`)
  try {
    const anchor = ctx.buildTurnAnchor?.({ remainingRounds: Math.max(0, budget - state.rounds) }) ?? ''
    const promptText = isMcp
      ? buildMcpRejectionFeedbackPrompt(
          rejects,
          rosterText,
          anchor || undefined,
          pendingSummaries,
          ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : undefined
        )
      : (anchor ? `${buildRejectionFeedbackPrompt(rejects, rosterText, pendingSummaries)}\n\n${anchor}` : buildRejectionFeedbackPrompt(rejects, rosterText, pendingSummaries))
    const turn = await runner.sendTurn(taskId, session, promptText, runId)
    const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
    if (!checkActive(structuredTurnErr)) return false
    if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason)
    ctx.onFeedbackTurnSent?.(1)
    acknowledgeRejections(rejects.length)
    if (isMcp) {
      syncMcpRoundReviews()
    } else {
      for (const n of parseRoundNotes(turn.response)) {
        note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
      }
      rt.turnNotesAlreadyLogged = true
    }
    rt.scanTexts = [turn.delegationText ?? '', turn.response]
    rt.finalResponse = turn.response
    return true
  } catch (e) {
    const endReason = readTurnEndReason(e)
    safeNote(`⚠ 拒单回灌失败: ${e instanceof Error ? e.message : String(e)}`)
    if (endReason) throw e
    return false
  }
}

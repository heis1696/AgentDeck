// 会话幂等收尾：残余审核同步、Git 集成、证据落库。
import type { IntegrationInfo, Task } from '../../shared/types'
import { leftoverRejectsComment } from '../prompts'
import { stripDelegates, stripRoundNotes, stripReviews } from './protocol'
import type { DelegationOutcome } from './types'
import type { DelegationSessionRuntime } from './runtime'
import { clearReviewSources } from '../delivery-merge'
import { autoMergeOnFinalize } from './finalize-auto-merge'
import { mergeIntoIntegrationBranch } from './finalize-branch'
import { integrationPolicy } from '../team-collab/policy'

/** 收尾前的残余审核结论同步与未回灌拒单留痕。 */
function flushLeftoverFeedback(rt: DelegationSessionRuntime): void {
  const { ctx, task, note, syncMcpRoundReviews, pendingRejections } = rt
  // 收尾前再次同步残余 MCP 审核结论，确保集成段一定感知最新 fail 废弃单
  syncMcpRoundReviews()
  const leftoverRejects = pendingRejections()
  if (leftoverRejects.length) {
    note(`⚠ 委派结束仍有 ${leftoverRejects.length} 条派单被拒且未回灌：${leftoverRejects.map((r) => r.slice(0, 80)).join('；')}`)
    if (task.issueId) {
      const comment = ctx.addIssueComment?.(task.issueId, leftoverRejectsComment(leftoverRejects)) ?? null
      if (!comment) note('⚠ Issue 评论未送达（Issue 不存在），被拒派单以任务时间线留痕为准')
    }
  }
}

export async function finalizeDelegationSession(
  rt: DelegationSessionRuntime,
  latestFinalResponse: string,
  latestScanTexts: readonly string[]
): Promise<DelegationOutcome> {
  const { taskId, expected, ctx, runId, task, isMcp, hasRepo, baseBranch, autoMergeToBase, mergeTracker, state, active, abandonedOutcome } = rt
  const { store, pushTask } = ctx
  const { allChildren } = state
  const abandoned = abandonedOutcome
  const finalResponse = latestFinalResponse || rt.finalResponse
  const scanTexts = latestScanTexts.length ? [...latestScanTexts] : rt.scanTexts
  const formatFinal = (raw: string) => (isMcp ? raw.trim() : stripReviews(stripRoundNotes(stripDelegates(raw))))

  if (state.finalized) {
    const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
    return { rounds: state.rounds, children: [...allChildren], finalText: formatFinal(rawFinal), scanTexts }
  }
  state.finalized = true
  // 循环结束仍有未送达的拒单（预算耗尽等路径）：留痕 + Issue 评论，不让工作项静默消失
  if (state.abandoned || !active()) return abandoned()
  if (state.bailed && !allChildren.length) {
    const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
    return { rounds: state.rounds, children: [], finalText: isMcp ? rawFinal : stripDelegates(rawFinal), scanTexts }
  }
  flushLeftoverFeedback(rt)

  // ---- git 集成（有仓库且产生了子任务时） ----
  let integrationNote = ''
  let integrationBranch = ''
  let integrationRecord: IntegrationInfo | undefined
  let gitDiff = ''
  let gitStat = ''
  let gitSnapshot: Task['gitSnapshot']
  const policy = integrationPolicy(store.get(taskId) ?? task, autoMergeToBase)
  const ordinary = policy === 'ordinary-auto' || policy === 'ordinary-branch'
  if (policy === 'ordinary-auto' && mergeTracker && hasRepo && task.workdir && baseBranch && allChildren.length) {
    ctx.onRuntimePhase?.('integrating_git', `自动合入目标分支 ${baseBranch}`)
    const merged = await autoMergeOnFinalize(rt, mergeTracker)
    if (!merged) return abandoned()
    ;({ integrationRecord, gitDiff, gitStat, gitSnapshot } = merged)
  } else if (ordinary && hasRepo && task.workdir && baseBranch && allChildren.length) {
    ctx.onRuntimePhase?.('integrating_git', `聚合集成分支 agentdeck/task-${taskId}（目标 ${baseBranch}）`)
    const merged = await mergeIntoIntegrationBranch(rt)
    if (!merged) return abandoned()
    ;({ integrationNote, integrationBranch, gitDiff, gitStat, gitSnapshot } = merged)
  }

  if (!active()) return abandoned()
  // Read the current record for the phase fields and commit conditionally on
  // this Run: a replaced Run keeps whatever the replacement wrote.
  const current = store.get(taskId)
  const resolvedIntegration: IntegrationInfo | undefined = integrationRecord ?? (integrationBranch ? {
    branch: integrationBranch,
    note: integrationNote,
    ...(baseBranch && baseBranch !== integrationBranch ? { targetBranch: baseBranch } : {}),
    mode: integrationNote.startsWith('集成失败') ? 'failed' : 'integration_branch',
    ...(runId ? { runId } : {})
  } : undefined)
  const patch: Partial<Task> = {
    ...(resolvedIntegration ? { integration: resolvedIntegration } : {}),
    // M3：本轮没有产生新证据时不带这些键——store.update 走 Object.assign，连 undefined
    // 也会覆盖；显式省略才能保住上一轮的 gitDiff/gitStat/gitSnapshot（如二轮无净新增）。
    ...(gitDiff ? { gitDiff } : {}),
    ...(gitStat ? { gitStat } : {}),
    ...(gitSnapshot ? { gitSnapshot: { ...gitSnapshot, runId, phaseIndex: current?.phaseIndex, startedAt: current?.startedAt } } : {})
  }
  if (Object.keys(patch).length > 0) {
    const updated = store.updateIf(taskId, expected, patch)
    if (updated) {
      if (integrationRecord) clearReviewSources(store, allChildren)
      pushTask(taskId)
    }
  }

  const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
  return { rounds: state.rounds, children: [...allChildren], finalText: formatFinal(rawFinal), scanTexts }
}

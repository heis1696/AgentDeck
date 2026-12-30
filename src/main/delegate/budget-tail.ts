// 预算收尾：收编流式提前建单的子任务并回灌最后一轮结果。
import { forgetReview } from '../delivery-merge'
import type { TaskExpectation } from '../store'
import { readTurnEndReason, turnErrorWithReason } from '../backends/types'
import {
  buildRejectNotice,
  budgetTailFeedback,
  buildMcpReportFeedback,
  workerFullReportComment,
  reportCopyMarkdown,
  fullTextPointerLines
} from '../prompts'
import { commitAllDetailed, gitRangeStat, worktreeChangeDigest } from '../git'
import { returnSettledChildWorktree } from '../worktree-return'
import { reviewDeliveredChildren } from './review'
import { clampIssueCommentBytes } from '../issue-relay'
import { waitForChildTasks } from '../execution/child-wait'
import type { McpActiveReportEntry } from '../mcp-delegation-server'
import type { DelegateCall } from '../collab-types'
import { findUnmatchedDelegateOpens, unmatchedDelegateOpenReason, parseDelegatesMerged, parseRoundNotes, parseReviews } from './protocol'
import {
  GIT_REPORT_STAT_MAX_LINES,
  GIT_REPORT_STAT_MAX_CHARS,
  GIT_REPORT_UNTRACKED_MAX,
  buildGitReportSection,
  type ChildReportBodyInput,
  commitLossReportNote
} from './report'
import { type DelegateRenderSpec, type DelegationSessionRuntime, childVersionExpectation } from './runtime'
import { computeChildWriteScopeSection } from './write-scope'
import { persistChildCopy, sendBudgetedDelegateFeedback } from './feedback-send'

// ---- 预算收尾（复核④）：最后预算回合的报告回灌若已流式提前建单，循环退出前必须
// 收编该单——等待终态、计入集成候选、最后一轮报告回灌；未受理的新标记一律具名拒单。
export async function collectBudgetTail(rt: DelegationSessionRuntime): Promise<boolean> {
  const { taskId, ctx, runId, task, isMcp, hasRepo, autoMergeToBase, rosterText, state, active, checkActive, note, safeNote, isChildSettled, notifyPendingChildren, pendingRejections, acknowledgeRejections } = rt
  const { store, runner, pushTask } = ctx
  runner.sweepRecoveryAdoptions?.(taskId, runId)
  const tail = await runner.takeEarlySpawns(taskId, runId)
  if (!active()) return false
  const tailChildren = new Map<string, DelegateCall>()
  for (const [id, call] of state.pendingChildren) {
    if (store.get(id)) tailChildren.set(id, call)
  }
  state.pendingChildren.clear()
  notifyPendingChildren()
  for (const entry of tail.entries) {
    if (entry.childId && store.get(entry.childId)) {
      tailChildren.set(entry.childId, entry.call)
      if (entry.call.followUpChildId) {
        state.reviewVerdicts.delete(entry.childId)
        const followed = store.get(entry.childId)
        if (rt.mergeTracker && followed) forgetReview(rt.mergeTracker, taskId, followed)
        state.observeOnlyChildIds.delete(entry.childId)
      } else if (entry.call.recoveryMode === 'observe') {
        state.observeOnlyChildIds.add(entry.childId)
      }
    }
  }
  const budgetReject = (call: DelegateCall) => {
    const key = `${call.to}\n${call.prompt}`
    if (tail.seenKeys.has(key)) return
    if (runner.delegateRejectionRecorded?.(taskId, runId, key)) return
    runner.recordDelegateRejection(taskId, `to="${call.to}"：委派轮数预算已耗尽，未建单；不要原样重派`, { to: call.to, prompt: call.prompt })
  }
  const budgetBrokenSeen = new Set<string>()
  const budgetRejectBroken = (text: string) => {
    for (const broken of findUnmatchedDelegateOpens(text)) {
      const key = `${broken.to}\n${broken.excerpt}`
      if (budgetBrokenSeen.has(key)) continue
      budgetBrokenSeen.add(key)
      runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, '委派轮数预算已耗尽'), { to: broken.to, prompt: broken.excerpt })
    }
  }
  if (!isMcp) {
    for (const call of parseDelegatesMerged(...rt.scanTexts)) budgetReject(call)
    for (const text of rt.scanTexts) budgetRejectBroken(text)
  }
  if (!tailChildren.size) return false
  const tailExit = await waitForChildTasks({
    ids: () => [...tailChildren.keys()],
    get: (id) => store.get(id),
    isSettled: (child) => isChildSettled(child.id),
    active,
    onWaiting: (live) => (live > 0 ? ctx.onWaitStart?.({ reason: 'delegating', waitingCount: live }) : ctx.onWaitEnd?.())
  }, {
    pollMs: 1500,
    ...(ctx.monitorManager ? {
      monitor: {
        manager: ctx.monitorManager,
        identity: { taskId, ...(runId ? { runId } : {}) },
        targetId: `delegate-tail:${taskId}`
      }
    } : {})
  })
  if (!active()) return false
  if (tailExit === 'capped') note('⚠ 等待收编单已超过等待上限：仍未终态的子单本轮不回灌，保留未送达标记；领队下次被唤起时按状态对账')
  const tailCommitLosses = new Map<string, string>()
  let tailIdx = 0
  for (const id of tailChildren.keys()) {
    tailIdx++
    const c = store.get(id)
    if (!c?.worktree || !c.workdir || (c.status !== 'done' && c.status !== 'failed')) continue
    const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
    if (!active()) return false
    if (landed.failed) {
      tailCommitLosses.set(id, landed.reason)
      note(`⚠ 收编单 #${tailIdx} 的 worktree 改动落盘失败：${landed.reason}——改动未提交到工作分支，现场保留；已随报告标记`)
    }
  }
  const tailRenderSpecs: DelegateRenderSpec[] = []
  const tailMcpReports: McpActiveReportEntry[] = []
  const tailEntryIndex = new Map<string, { entryIdx: number; mcpIdx: number; workerLabel: string; seq: number }>()
  const tailSeq = new Map<string, number>()
  const tailExpectations = new Map<string, TaskExpectation>()
  let seq = state.deliveredReportSeq
  for (const [id, call] of tailChildren) {
    const c = store.get(id)
    if (!c || !isChildSettled(id)) continue
    const capturedExpected = childVersionExpectation(c)
    seq++
    tailSeq.set(id, seq)
    state.reportedChildren.set(id, c)
    const fullBody = c.status === 'done' ? (c.result ?? '').trim() || '（无最终输出）' : `状态 ${c.status}${c.error ? ': ' + c.error : ''}`
    let copyAbs = ''
    let copyRel = ''
    let issueOk = false
    if (c.status !== 'cancelled' && (ctx.persistReportCopy || (task.workdir && hasRepo))) {
      const turnSuffix = call?.followUpChildId && (call.followUpTurn ?? 2) >= 2 ? `__t${call.followUpTurn ?? 2}` : ''
      const persisted = await persistChildCopy(rt, id, reportCopyMarkdown({ childId: id, title: c.title, seq, status: c.status, runId: c.runId ?? '', finishedAt: Date.now(), body: fullBody }), turnSuffix)
      if (!active()) return false
      if (persisted) {
        copyAbs = persisted.copyAbs
        copyRel = persisted.copyRel
      } else if (task.workdir && hasRepo) note(`⚠ 收编单 #${seq} 的报告副本写入失败（领队工作区不可写），全文仅存 Issue 评论`)
    }
    if (c.status !== 'cancelled' && task.issueId && store.matches(id, capturedExpected)) {
      let commentText = workerFullReportComment(c.title, seq, c.status, c.runId ?? '', fullBody)
      const clamped = clampIssueCommentBytes(commentText)
      if (clamped.truncated) {
        commentText = copyRel
          ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文以报告副本为准：${copyRel}）`
          : copyAbs
            ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文已持久化留存于托管报告目录）`
            : `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，且报告副本写入失败，全文未完整留存）`
      }
      issueOk = !!ctx.addIssueComment?.(task.issueId, commentText)
      if (!issueOk) note(`⚠ 收编单 #${seq} 的全文评论未送达（Issue 不存在或已删除），全文以报告副本与任务时间线为准`)
    }
    let gitSection: string | null = null
    if (c.status === 'done' && c.worktree && c.workdir) {
      const digest = await worktreeChangeDigest(c.workdir, c.worktree, {
        diffChars: 1200, statLines: GIT_REPORT_STAT_MAX_LINES, statChars: GIT_REPORT_STAT_MAX_CHARS, untrackedNames: GIT_REPORT_UNTRACKED_MAX
      })
      if (!active()) return false
      gitSection = buildGitReportSection(digest)
    }
    let followUpDeltaStat: string | undefined
    if (c.status === 'done' && c.worktree && c.workdir && call?.followUpChildId && call.preFollowUpSha) {
      const range = await gitRangeStat(c.workdir, call.preFollowUpSha, 'HEAD')
      if (!active()) return false
      if (range.ok) {
        followUpDeltaStat = range.stat.trim()
          ? `【追问增量】本轮追问新增文件改动：\n${range.stat}${range.truncated ? '\n…（增量清单截断）' : ''}`
          : '【追问增量】本轮追问未产生新增文件改动'
      }
    }
    const writeScopeSection = await computeChildWriteScopeSection(rt, c, call, tailCommitLosses.get(id))
    if (!active()) return false
    const stillSame = isChildSettled(id) && store.matches(id, capturedExpected)
    const workerLabel = call?.to ?? c.agentId ?? c.backend
    if (!stillSame) {
      const liveStatus = store.get(id)?.status ?? c.status
      const driftNote = '状态已变化：组装收尾报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
      tailMcpReports.push({
        seq, childId: id, worker: workerLabel, title: c.title, status: liveStatus, fullText: driftNote,
        reviewable: false
      })
      tailRenderSpecs.push({
        seq, childId: id, workerLabel, title: c.title, status: liveStatus,
        bodyInput: { status: liveStatus },
        overrideBody: driftNote
      })
      if (!state.allChildren.includes(id)) state.allChildren.push(id)
      continue
    }
    tailExpectations.set(id, capturedExpected)
    const bodyInput: ChildReportBodyInput = {
      status: c.status,
      result: c.result,
      error: c.error,
      gitSection,
      followUpDeltaStat,
      ...(writeScopeSection ? { writeScopeSection } : {}),
      pointers: fullTextPointerLines(copyRel, issueOk, seq),
      sparseDirs: c.worktree?.sparseDirs,
      commitLossNote: tailCommitLosses.has(id) ? commitLossReportNote(tailCommitLosses.get(id)!) : undefined,
      thinking: c.thinking
    }
    const followMeta = isMcp && ctx.canFollowUpChild
      ? (() => {
          const gate = ctx.canFollowUpChild!(c)
          return {
            childId: id,
            canFollowUp: gate.ok,
            ...(gate.ok ? {} : (gate.reason ? { followUpUnavailableReason: gate.reason } : { followUpUnavailableReason: '当前状态不可追问' })),
            ...(call?.followUpTurn && call.followUpTurn >= 2 ? { followUpTurn: call.followUpTurn } : {})
          }
        })()
      : undefined
    const isObserveOnly = call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(id) && !call?.followUpChildId)
    const mcpIdx = tailMcpReports.length
    tailMcpReports.push({
      seq, childId: id, worker: workerLabel, title: c.title, status: c.status, fullText: fullBody,
      ...(copyRel ? { copyPath: copyRel } : {}),
      reviewable: !isObserveOnly && c.status === 'done',
      expected: capturedExpected,
      ...(followMeta ? { canFollowUp: followMeta.canFollowUp, ...(followMeta.followUpUnavailableReason ? { followUpUnavailableReason: followMeta.followUpUnavailableReason } : {}) } : {})
    })
    const entryIdx = tailRenderSpecs.length
    tailRenderSpecs.push({ seq, childId: id, workerLabel, title: c.title, status: c.status, bodyInput, followMeta })
    tailEntryIndex.set(id, { entryIdx, mcpIdx, workerLabel, seq })
    if (!state.allChildren.includes(id)) state.allChildren.push(id)
  }
  state.deliveredReportSeq = seq
  if (!tailRenderSpecs.length) return false
  let repoolIdx = 0
  for (const id of tailChildren.keys()) {
    repoolIdx++
    const c = state.reportedChildren.get(id)
    const returned = await returnSettledChildWorktree({ store, host: runner, active }, c)
    if (returned.state === 'abandoned') return false
    if (returned.state !== 'returned') continue
    if (returned.result.ok && returned.result.status === 'pooled') {
      note(`收尾单 #${repoolIdx} worktree 已提前归池（下一轮派单可秒级复用）`)
    }
    if (returned.child) state.reportedChildren.set(id, returned.child)
  }
  pushTask(taskId)
  const rideAlong = pendingRejections()
  if (rideAlong.length) note(`⚠ ${rideAlong.length} 条派单被拒（未建单），原因随预算收尾报告回灌给领队`)
  runner.suspendDelegateSpawns?.(taskId)
  const tailRejectNotice = rideAlong.length ? buildRejectNotice(rideAlong, rosterText, isMcp ? 'mcp' : 'prompt') : ''
  const revalidateTailBeforeSend = (): boolean => {
    const driftNote = '状态已变化：发送收尾报告前该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
    let drifted = false
    for (const [id, expected] of [...tailExpectations.entries()]) {
      if (!isChildSettled(id) || !store.matches(id, expected)) {
        drifted = true
        tailExpectations.delete(id)
        const live = store.get(id)
        const idxInfo = tailEntryIndex.get(id)
        if (idxInfo) {
          const liveStatus = live?.status ?? 'cancelled'
          const liveTitle = live?.title ?? tailRenderSpecs[idxInfo.entryIdx]?.title ?? id
          tailRenderSpecs[idxInfo.entryIdx] = {
            seq: idxInfo.seq,
            childId: id,
            workerLabel: idxInfo.workerLabel,
            title: liveTitle,
            status: liveStatus,
            bodyInput: { status: liveStatus },
            overrideBody: driftNote
          }
          const prev = tailMcpReports[idxInfo.mcpIdx]
          tailMcpReports[idxInfo.mcpIdx] = {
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
    ctx.setMcpActiveReports?.(tailMcpReports)
    return drifted
  }
  const buildTailAnchor = () => ctx.buildTurnAnchor?.({ remainingRounds: 0, activeReportSeqs: tailMcpReports.filter((r) => r.reviewable).map((r) => r.seq) }) ?? ''
  try {
    const turn = await sendBudgetedDelegateFeedback(rt, {
      channel: 'delegate_budget_tail',
      boundaryText: `预算收尾：${tailRenderSpecs.length} 个流式提前建单的子任务已收编，回灌最后一轮结果`,
      specs: tailRenderSpecs,
      anchor: buildTailAnchor,
      revalidateBeforeSend: revalidateTailBeforeSend,
      assemble: (bodyText, batchIndex, batchCount, anchorText, familyNotesDelta) => {
        const isLast = batchIndex === batchCount - 1
        const rejectForBatch = isLast ? tailRejectNotice : ''
        const base = isMcp
          ? buildMcpReportFeedback(bodyText, rejectForBatch, {
              mode: 'final',
              anchor: anchorText || undefined,
              canManageFamilyNotes: ctx.canManageFamilyNotes,
              ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
            })
          : (anchorText ? `${budgetTailFeedback(bodyText, rejectForBatch)}\n\n${anchorText}` : budgetTailFeedback(bodyText, rejectForBatch))
        const withBatchHint = batchCount > 1 && !isLast
          ? `${base}\n\n（本批为第 ${batchIndex + 1}/${batchCount} 批收尾汇报，后续批次将紧接着送达。）`
          : base
        return familyNotesDelta ? `${withBatchHint}\n\n${familyNotesDelta}` : withBatchHint
      }
    })
    const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '预算收尾回灌失败', turn.endReason) : undefined
    if (!checkActive(structuredTurnErr)) return false
    if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '预算收尾回灌失败', turn.endReason)
    acknowledgeRejections(rideAlong.length)
    runner.acknowledgeDelegateReceipts?.(taskId, runId, [...tailExpectations.keys()], tailExpectations)
    for (const [cid, exp] of tailExpectations) {
      if (store.matches(cid, exp)) state.deliveredChildExpectations.set(cid, exp)
    }
    const mcpActions = isMcp ? ctx.drainMcpRoundActions?.() : undefined
    for (const r of mcpActions?.reviews ?? []) state.reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
    if (!isMcp) {
      for (const n of parseRoundNotes(turn.response)) {
        note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
      }
      rt.turnNotesAlreadyLogged = true
    }
    const mcpReviewedIds = new Set((mcpActions?.reviews ?? []).map((r) => r.childId))
    const reviews = isMcp ? [] : parseReviews(turn.response)
    const settledReviews = await reviewDeliveredChildren({
      store, note, active, observeOnlyChildIds: state.observeOnlyChildIds, reviewVerdicts: state.reviewVerdicts,
      applyReview: ctx.applyReview, ...(autoMergeToBase ? { readReviewSources: ctx.readReviewSources, trackReview: ctx.trackReview, mergeApproved: ctx.mergeApproved } : {})
    }, [...tailSeq].map(([childId, seq]) => ({ childId, seq, call: tailChildren.get(childId) })), tailExpectations, reviews, mcpReviewedIds)
    if (!settledReviews) return false
    const tailTexts = [turn.delegationText ?? '', turn.response]
    if (!isMcp) {
      for (const call of parseDelegatesMerged(...tailTexts)) budgetReject(call)
      for (const text of tailTexts) budgetRejectBroken(text)
    }
    rt.scanTexts = tailTexts
    rt.finalResponse = turn.response
    return true
  } catch (e) {
    const endReason = readTurnEndReason(e)
    safeNote(`⚠ 预算收尾回灌失败: ${e instanceof Error ? e.message : String(e)}`)
    if (endReason) throw e
    return false
  }
}

// 收编本回合已受理的派单与追问（含护栏早退与预算收尾入口）。
import type { Task } from '../../shared/types'
import { readTurnEndReason, turnErrorWithReason } from '../backends/types'
import { policyRejectionPrompt, buildMcpPolicyRejectionPrompt, leftoverRejectsComment } from '../prompts'
import type { DelegateCall } from '../collab-types'
import { findUnmatchedDelegateOpens, unmatchedDelegateOpenReason, parseDelegatesMerged } from './protocol'
import type { DelegationAdoptResult } from './types'
import type { DelegationSessionRuntime } from './runtime'
import { collectBudgetTail } from './budget-tail'
import { forgetReview } from '../delivery-merge'

async function bail(rt: DelegationSessionRuntime, why: string, sourceScanTexts: readonly string[], sourceResponse: string): Promise<DelegationAdoptResult> {
  const { taskId, session, ctx, runId, task, isMcp, state, active, checkActive, note, safeNote, safeAddIssueComment, feedbackNote, syncMcpRoundReviews, pendingRejections, acknowledgeRejections } = rt
  const { runner } = ctx
  state.bailed = true
  note(`⚠ ${why}，本任务不再下派`)
  // 护栏早退即关闭流式建单通道：拒单回灌回复里再流式输出新标记不再建单（有效目标的
  // 新标记否则会被嗅探建出孤儿单），全部走下方逐单对账具名拒单。
  runner.suspendDelegateSpawns?.(taskId)
  const early = await runner.takeEarlySpawns(taskId, runId)
  if (!active()) {
    state.abandoned = true
    return { abandoned: true, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
  }
  const acceptedKeys = new Set(early.entries.map((entry) => `${entry.call.to}\n${entry.call.prompt}`))
  if (!isMcp) {
    const calls = parseDelegatesMerged(...sourceScanTexts)
    for (const call of calls) {
      const key = `${call.to}\n${call.prompt}`
      if (acceptedKeys.has(key)) continue
      if (runner.delegateRejectionRecorded?.(taskId, runId, key)) continue
      runner.recordDelegateRejection(taskId, `to="${call.to}"：${why}；不要原样重派`, { to: call.to, prompt: call.prompt })
    }
    const bailBrokenSeen = new Set<string>()
    for (const text of sourceScanTexts) {
      for (const broken of findUnmatchedDelegateOpens(text)) {
        const key = `${broken.to}\n${broken.excerpt}`
        if (bailBrokenSeen.has(key)) continue
        bailBrokenSeen.add(key)
        runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, why), { to: broken.to, prompt: broken.excerpt })
      }
    }
  }
  const rejects = pendingRejections()
  if (rejects.length) {
    try {
      feedbackNote('delegate_policy_reject', `⚠ ${rejects.length} 条派单被护栏拒绝（未建单），原因回灌给领队`)
      const anchor = ctx.buildTurnAnchor?.({ remainingRounds: 0 }) ?? ''
      const promptText = isMcp
        ? buildMcpPolicyRejectionPrompt(rejects, anchor || undefined)
        : (anchor ? `${policyRejectionPrompt(rejects)}\n\n${anchor}` : policyRejectionPrompt(rejects))
      ctx.onRuntimePhase?.('delivering_feedback', '回灌委派护栏拒单说明给领队')
      const turn = await runner.sendTurn(taskId, session, promptText, runId)
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '拒单回灌失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) {
        state.abandoned = true
        return { abandoned: true, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
      }
      if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '拒单回灌失败', turn.endReason)
      ctx.onFeedbackTurnSent?.(1)
      acknowledgeRejections(rejects.length)
      if (isMcp) {
        syncMcpRoundReviews()
      } else {
        const bailReconciled = new Set(acceptedKeys)
        const bailRejectsBefore = pendingRejections().length
        for (const call of parseDelegatesMerged(turn.delegationText ?? '', turn.response)) {
          const key = `${call.to}\n${call.prompt}`
          if (bailReconciled.has(key)) continue
          if (runner.delegateRejectionRecorded?.(taskId, runId, key)) { bailReconciled.add(key); continue }
          runner.recordDelegateRejection(taskId, `to="${call.to}"：${why}；不要原样重派`, { to: call.to, prompt: call.prompt })
          bailReconciled.add(key)
        }
        const bailBrokenSeen = new Set<string>()
        for (const text of [turn.delegationText ?? '', turn.response]) {
          for (const broken of findUnmatchedDelegateOpens(text)) {
            const key = `${broken.to}\n${broken.excerpt}`
            if (bailBrokenSeen.has(key)) continue
            bailBrokenSeen.add(key)
            runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, why), { to: broken.to, prompt: broken.excerpt })
          }
        }
        const bailNewRejects = pendingRejections().length - bailRejectsBefore
        if (bailNewRejects > 0) {
          note(`⚠ 拒单回灌回复仍出现 ${bailNewRejects} 条未受理的新派单/残缺标记（护栏已触发不建单），已具名留痕`)
          if (task.issueId) ctx.addIssueComment?.(task.issueId, leftoverRejectsComment(pendingRejections()))
        }
      }
      rt.scanTexts = [turn.delegationText ?? '', turn.response]
      rt.finalResponse = turn.response
      return {
        abandoned: false,
        bailed: true,
        budgetTailHandled: false,
        adoptedCount: 0,
        hadDelegateIntent: false,
        hasPendingChildren: false,
        hasRejections: false,
        turnOutput: { response: turn.response, delegationText: turn.delegationText ?? '', scanTexts: [...rt.scanTexts] }
      }
    } catch (error) {
      const endReason = readTurnEndReason(error)
      safeNote(`⚠ 政策拒单未送达领队：${error instanceof Error ? error.message : String(error)}`)
      if (task.issueId) safeAddIssueComment(task.issueId, leftoverRejectsComment(rejects))
      if (endReason) throw error
    }
  }
  rt.scanTexts = [...sourceScanTexts]
  rt.finalResponse = sourceResponse
  return { abandoned: false, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
}

export async function adoptDelegationTurn(rt: DelegationSessionRuntime, currentScanTexts: readonly string[], latestResponse: string): Promise<DelegationAdoptResult> {
  const { taskId, ctx, runId, isMcp, state, active, note, syncRound, notifyPendingChildren, pendingRejections } = rt
  const { store, runner, pushTask } = ctx
  const { depth, maxDepth, budget } = state
  rt.scanTexts = [...currentScanTexts]
  rt.finalResponse = latestResponse
  if (!active()) {
    state.abandoned = true
    return { abandoned: true, bailed: state.bailed, budgetTailHandled: state.budgetTailCollected, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
  }
  if (!state.bailed) {
    if (depth >= maxDepth) return bail(rt, `委派层级已达上限（${maxDepth} 层）`, currentScanTexts, latestResponse)
    if (budget <= 0) return bail(rt, '全链委派轮数预算已耗尽', currentScanTexts, latestResponse)
  }
  if (state.bailed) {
    return { abandoned: false, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
  }
  if (state.rounds >= budget) {
    if (!state.budgetTailCollected) {
      state.budgetTailCollected = true
      const sent = await collectBudgetTail(rt)
      if (!active()) {
        state.abandoned = true
        return { abandoned: true, bailed: false, budgetTailHandled: true, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
      }
      return {
        abandoned: false,
        bailed: false,
        budgetTailHandled: true,
        adoptedCount: 0,
        hadDelegateIntent: false,
        hasPendingChildren: state.pendingChildren.size > 0,
        hasRejections: false,
        ...(sent ? { turnOutput: { response: rt.finalResponse, delegationText: rt.scanTexts[0] ?? '', scanTexts: [...rt.scanTexts] } } : {})
      }
    }
    return { abandoned: false, bailed: false, budgetTailHandled: true, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
  }

  const calls = isMcp ? [] : parseDelegatesMerged(...rt.scanTexts)
  runner.sweepRecoveryAdoptions?.(taskId, runId)
  const early = await runner.takeEarlySpawns(taskId, runId)
  if (!active()) {
    state.abandoned = true
    return { abandoned: true, bailed: false, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
  }
  const fresh = calls.filter((c) => !early.seenKeys.has(`${c.to}\n${c.prompt}`))
  if (!isMcp) {
    const brokenReported = new Set<string>()
    for (const text of rt.scanTexts) {
      for (const broken of findUnmatchedDelegateOpens(text)) {
        const key = `${broken.to}\n${broken.excerpt}`
        if (brokenReported.has(key)) continue
        brokenReported.add(key)
        runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken), { to: broken.to, prompt: broken.excerpt })
      }
    }
  }
  if (!fresh.length && !early.entries.length) {
    return {
      abandoned: false,
      bailed: false,
      budgetTailHandled: false,
      adoptedCount: 0,
      hadDelegateIntent: false,
      hasPendingChildren: state.pendingChildren.size > 0,
      hasRejections: pendingRejections().length > 0
    }
  }

  const nextRound = state.rounds + 1
  ctx.onRuntimePhase?.(
    'adopting_delegates',
    fresh.length
      ? `第 ${nextRound} 轮收编并创建 ${fresh.length + early.entries.length} 个委派子单与工作树`
      : `第 ${nextRound} 轮收编 ${early.entries.length} 个已接单委派任务`
  )
  const roundChildren = new Map<string, DelegateCall>()
  const acceptedKeys = new Set<string>()
  for (const entry of early.entries) {
    if (entry.childId && store.get(entry.childId)) {
      roundChildren.set(entry.childId, entry.call)
      acceptedKeys.add(`${entry.call.to}\n${entry.call.prompt}`)
    }
  }
  let lostSpawns = 0
  if (fresh.length) {
    note(`第 ${nextRound} 轮派发：${fresh.map((c) => `${c.to}${c.reason ? `（${c.reason}）` : ''}`).join('、')}${early.entries.length ? `（另有 ${early.entries.length} 单已在流式中提前接单）` : ''}`)
    for (const call of fresh) {
      let child: Task | null = null
      try {
        child = await runner.spawnDelegateChild(taskId, call, runId)
      } catch (error) {
        lostSpawns++
        runner.recordDelegateRejection(taskId, `to="${call.to}"：建单异常（${error instanceof Error ? error.message : String(error)}），本单未执行`, { to: call.to, prompt: call.prompt })
        continue
      }
      if (!active()) {
        state.abandoned = true
        return { abandoned: true, bailed: false, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: true, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
      }
      if (child) {
        roundChildren.set(child.id, call)
        acceptedKeys.add(`${call.to}\n${call.prompt}`)
      }
    }
  } else {
    note(`第 ${nextRound} 轮：${early.entries.length} 个子任务已在流式中提前接单`)
  }
  for (const call of fresh) {
    const key = `${call.to}\n${call.prompt}`
    if (acceptedKeys.has(key)) continue
    if (runner.delegateRejectionRecorded?.(taskId, runId, key)) continue
    lostSpawns++
    runner.recordDelegateRejection(taskId, `to="${call.to}"：建单未成功且无拒单原因（系统侧异常），本单未执行`, { to: call.to, prompt: call.prompt })
  }
  if (lostSpawns) note(`⚠ ${lostSpawns} 条派单未建成单（原因见拒单回灌），已具名回灌领队`)

  if (!roundChildren.size) {
    if (state.rounds === 0) syncRound(1)
    return {
      abandoned: false,
      bailed: false,
      budgetTailHandled: false,
      adoptedCount: 0,
      hadDelegateIntent: true,
      hasPendingChildren: state.pendingChildren.size > 0,
      hasRejections: pendingRejections().length > 0
    }
  }
  syncRound(nextRound)
  for (const [id, rc] of roundChildren) {
    if (rc.followUpChildId) {
      state.reviewVerdicts.delete(id)
      const followed = store.get(id)
      if (rt.mergeTracker && followed) forgetReview(rt.mergeTracker, taskId, followed)
      state.observeOnlyChildIds.delete(id)
    } else if (rc.recoveryMode === 'observe') {
      state.observeOnlyChildIds.add(id)
    }
  }
  const childIds = [...roundChildren.keys()]
  for (const id of childIds) if (!state.allChildren.includes(id)) state.allChildren.push(id)
  for (const id of childIds) state.pendingChildren.set(id, roundChildren.get(id)!)
  notifyPendingChildren()
  pushTask(taskId)
  return {
    abandoned: false,
    bailed: false,
    budgetTailHandled: false,
    adoptedCount: childIds.length,
    hadDelegateIntent: true,
    hasPendingChildren: state.pendingChildren.size > 0,
    hasRejections: pendingRejections().length > 0
  }
}

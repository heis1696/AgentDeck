// 一次成功回合的收尾：组装 TurnCoordinator，跑完外层动作闭环后处理接力与终态。
import { backendHas } from '../../../shared/backend-capabilities'
import { DEFAULT_MAX_CONSULTS_PER_TASK } from '../../../shared/consult'
import { DEFAULT_MAX_COUNCILS_PER_TASK } from '../../../shared/inner-council'
import { isOfficeTask } from '../../agent-sessions'
import type { BackendSession, BackendTurnResult } from '../../backends/types'
import { parseConsultsMerged, parseDelegates, stripConsults, stripContinue, stripDelegates, stripInvestigates, stripReviews, stripRoundNotes } from '../../delegate'
import { runCondition, type RunClaim } from '../../execution/identity'
import { TurnCoordinator, computeMaxFeedbackTurns } from '../../execution/turn-coordinator'
import { settleRelayPlanFromText } from '../../relay-plan'
import { deliverBoundaryMail } from '../mail-boundary'
import { createChannelSteps } from './channel-steps'
import { recheckContinuousRelay } from './continuous-relay'
import { checkClosingDeliveries } from './delivery-check'
import { canDelegateFor, ensureDelegation } from './delegation-context'
import type { CompleteTurnPorts } from './ports'
import { absorbPromptActions, dropDeferredActionsForAskUser } from './prompt-actions'
import { createTurnState, type TurnFrame } from './turn-state'

/** Finish one successful turn via TurnCoordinator unified outer action loop (investigate → consult → council → delegate → handoff/conclude_relay). */
export async function completeTurn(ports: CompleteTurnPorts, taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim, consultDepth: number, meetingTurn: boolean, relayRequested: boolean): Promise<string> {
  const delegationPorts = ports.delegation.runtimeStatus ? ports.delegation : { ...ports.delegation, runtimeStatus: ports.runtimeStatus }
  const task = ports.store.get(taskId)!
  const expected = runCondition(claim)
  const runState = ports.ensureRunFeedbackState(claim)
  const isInvestigation = task.investigation === true || (!!task.suppressIssue && !!task.parentTaskId)
  const isRestrictedHost = isOfficeTask(task) || !!task.council || !!task.consult
  const isMcp = ports.mcpServer.hasRun(taskId, claim.runId)

  if (!isRestrictedHost && !isInvestigation && !task.goalId && task.pendingQuestion?.status !== 'pending') {
    const next = await deliverBoundaryMail(ports.store, claim, content => ports.sendTurn(taskId, session, content, claim), ports.delegation.pushTask,
      text => ports.note(taskId, text, expected))
    if (next?.ok) r = next
    else if (next) {
      ports.note(taskId, '指导未确认送达，保留原文并暂停相关操作', expected)
      r = { ok: true, response: '指导待核实，未按旧约束继续。' }
    }
  }
  let initialFinalText = r.response
  const initialScanTexts: string[] = [r.delegationText ?? '', r.response]

  if (isRestrictedHost && !isMcp) {
    // 办公室会话、脑内会议参会会话与专项咨询会话不受理派单与咨询：
    // 越界输出的派单/评估/审核/咨询/接力标记一律只剥离展示并留痕，绝不建单、绝不发起咨询或接力。
    const ignoredDelegates = initialScanTexts.reduce((max, text) => Math.max(max, parseDelegates(text).length), 0)
    const ignoredConsults = initialScanTexts.reduce((max, text) => Math.max(max, parseConsultsMerged(text).length), 0)
    if (ignoredDelegates || ignoredConsults) {
      const parts = [ignoredDelegates ? `派单 ${ignoredDelegates} 个` : '', ignoredConsults ? `咨询 ${ignoredConsults} 个` : ''].filter(Boolean)
      const label = task.council ? '脑内会议参会会话' : task.consult ? '专项咨询会话' : '办公室会话'
      ports.note(taskId, `⚠ ${label}不受理${ignoredDelegates ? '派单' : ''}${ignoredDelegates && ignoredConsults ? '与' : ''}${ignoredConsults ? '咨询' : ''}标记（已忽略 ${parts.join('、')}）`, expected)
    }
    initialFinalText = stripContinue(stripConsults(stripReviews(stripRoundNotes(stripDelegates(initialFinalText)))))
  }

  const canCouncil = isMcp && ports.hasInnerCouncil() && !isRestrictedHost && !task.parentTaskId
  const canBorrow = isMcp && ports.hasBorrowService() && !isRestrictedHost && !task.parentTaskId && backendHas(task.backend, 'resumable')
  const canInvestigate = ports.hasInvestigate() && !task.council && !task.consult && (!isOfficeTask(task) || meetingTurn)
  const canConsult = ports.hasConsult() && !isRestrictedHost

  const frame: TurnFrame = {
    taskId, session, claim, task, expected, runState, consultDepth,
    isInvestigation, isRestrictedHost, isMcp,
    canCouncil, canBorrow, canInvestigate, canConsult
  }
  const state = createTurnState()
  const channelSteps = createChannelSteps(ports.channels, frame, state, (scanTexts) => canDelegateFor(ports.delegation, frame, scanTexts))

  const maxFeedbackTurns = computeMaxFeedbackTurns({
    explicitMaxFeedbackTurns: ports.opts().maxFeedbackTurns,
    delegateMaxRounds: ports.opts().delegateMaxRounds,
    maxConsults: ports.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK,
    maxCouncils: ports.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK
  })

  const formatFinalText = (text: string): string => {
    if (isMcp) return state.delegationSession ? state.delegationSession.formatFinalText(text) : text
    let out = text
    if (isRestrictedHost) {
      out = stripContinue(stripConsults(stripReviews(stripRoundNotes(stripDelegates(out)))))
      if (ports.hasInvestigate()) out = stripInvestigates(out)
      return out
    }
    if (state.delegationSession) out = state.delegationSession.formatFinalText(out)
    if (canInvestigate) out = stripInvestigates(out)
    if (canConsult) out = stripConsults(out)
    return out
  }

  const coordinator = new TurnCoordinator({
    runState,
    transport: isMcp ? 'mcp' : 'prompt',
    maxFeedbackTurns,
    isActive: () => ports.isCurrentRun(claim),
    isPendingQuestion: () => runState.awaitingUserQuestion || ports.store.get(taskId)?.pendingQuestion?.status === 'pending',
    note: (text) => ports.note(taskId, text, expected),
    syncTurnFeedback: (responseText) => {
      state.delegationSession?.syncTurnFeedback(responseText)
    },
    ensureDelegation: (scanTexts) => ensureDelegation(delegationPorts, frame, state, scanTexts),
    absorbPromptActions: (scanTexts, currentFinal) => absorbPromptActions(ports.promptActions, frame, state, scanTexts, currentFinal),
    adoptDelegation: async (scanTexts, latestResponse) => {
      if (!state.delegationSession) {
        return { abandoned: false, bailed: false, budgetTailHandled: false, adoptedCount: 0, hasRejections: false }
      }
      return state.delegationSession.adoptTurn(scanTexts, latestResponse)
    },
    hasPendingDelegationChildren: () => state.delegationSession?.hasPendingChildren() ?? false,
    hasSettledDelegationFailure: () => state.delegationSession?.hasSettledFailure() ?? false,
    suspendDelegationSpawns: () => {
      state.delegationSession?.suspendSpawns()
      ports.suspendDelegateSpawns(taskId)
    },
    finalizeDelegation: async (finalResp, scanTexts) => {
      if (!state.delegationSession) return undefined
      const outcome = await state.delegationSession.finalize(finalResp, scanTexts)
      runState.pendingDelegateChildIds.clear()
      if (ports.isCurrentRun(claim)) ports.syncTaskRoundsUsed(taskId, claim)
      return outcome.finalText
    },
    dropDeferredActionsForAskUser: () => dropDeferredActionsForAskUser(runState),
    deliverDelegationRejections: async () => {
      if (!state.delegationSession) return { handled: false }
      return state.delegationSession.deliverRejections()
    },
    ...channelSteps,
    runDelegationWaitStep: async () => {
      if (!state.delegationSession) return { handled: false }
      return state.delegationSession.waitAndDeliver()
    },
    formatFinalText
  })

  const coordResult = await coordinator.run({
    response: initialFinalText,
    delegationText: r.delegationText ?? '',
    scanTexts: initialScanTexts
  })
  let finalText = coordResult.finalText
  const scanTexts = coordResult.scanTexts
  if (coordResult.abandoned || !ports.isCurrentRun(claim)) return finalText
  if (state.delegationSession && delegationPorts.opts().autoMergeToBase === true) {
    const extra = await checkClosingDeliveries(ports, frame, state.delegationSession, coordResult, maxFeedbackTurns)
    if (!ports.isCurrentRun(claim)) return finalText
    if (extra) finalText = [finalText, extra].filter(Boolean).join('\n\n')
  }
  ports.syncTaskRoundsUsed(taskId, claim)
  if (coordResult.parkedForUserQuestion || ports.store.get(taskId)?.pendingQuestion?.status === 'pending') {
    const pendingQ = ports.store.get(taskId)?.pendingQuestion
    ports.runtimeStatus?.setPhase(taskId, 'waiting_user_question', {
      runId: claim.runId,
      detail: pendingQ?.title || '等待用户在选项栏中选择提交',
      blocker: { kind: 'question', label: '等待用户回答选项栏', targetId: taskId },
      afterReply: true
    })
    ports.note(taskId, '📋 已向用户展示选项栏，等待选择提交后继续', expected)
  } else {
    // 先登记本轮计划，让同一回复中的交接和收官使用最新版。自主登记的首阶段也使用统一的收尾核对。
    const beforePlan = ports.store.get(taskId) ?? task
    finalText = settleRelayPlanFromText({ store: ports.store, note: ports.note }, taskId, beforePlan, scanTexts, finalText, claim, { isMcp })
    const latestTask = ports.store.get(taskId) ?? beforePlan
    const contResult = ports.handleContinue(taskId, latestTask, scanTexts, finalText, claim, relayRequested)
    finalText = ports.settleRelayConclusion(taskId, latestTask, contResult.handedOff, scanTexts, contResult.text, claim)
    const correcting = ports.store.get(taskId)?.relayGuard?.decision === 'correct'
    if (!contResult.handedOff && !coordResult.budgetCapped && (correcting || !contResult.attempted)) {
      finalText = await recheckContinuousRelay(ports, frame, finalText, formatFinalText)
      if (!ports.isCurrentRun(claim)) return finalText
    }
  }
  ports.beginClosingRunFeedbackState(taskId, claim)
  await ports.finalizeDone(taskId, finalText, claim)
  return finalText
}

// ask_user 受理，以及它与在途异步协作的互斥判定。
import { randomBytes } from 'node:crypto'
import type { ProtocolActionData, Task } from '../../../shared/types'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { McpBindingContext } from './context'

export interface PendingAsyncWorkPorts {
  readonly runFeedbackStates: ReadonlyMap<string, RunFeedbackState>
  readonly delegateLedger: Pick<DelegateLedger, 'hasPendingSpawns'>
}

export interface AskUserPorts extends PendingAsyncWorkPorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  isCurrentRun(claim: RunClaim): boolean
  ensureRunFeedbackState(claim: RunClaim): RunFeedbackState
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
  pushTask(taskId: string): void
  notify(task: Task, what: string, body: string): void
}

/** 查询当前 Run 是否存在尚未收编/在途的异步协作（供 ask_user 受理期双向互斥使用） */
function describePendingAsyncWork(ports: PendingAsyncWorkPorts, taskId: string, claim: RunClaim): string[] {
  const reasons: string[] = []
  const state = ports.runFeedbackStates.get(taskId)
  if (state && state.runId === claim.runId) {
    if (state.actions.investigates.length > 0) reasons.push(`只读调查(${state.actions.investigates.length})`)
    if (state.actions.consults.length > 0) reasons.push(`专项咨询(${state.actions.consults.length})`)
    if (state.actions.councils.length > 0) reasons.push(`脑内会议(${state.actions.councils.length})`)
    if (state.actions.handoff) reasons.push('阶段接力')
    if (state.pendingDelegateChildIds.size > 0) reasons.push(`在途派单子任务(${state.pendingDelegateChildIds.size})`)
    if (state.inFlightAsyncAccepts > 0) reasons.push('受理中的异步协作')
  }
  if (ports.delegateLedger.hasPendingSpawns(taskId)) reasons.push('在途派单/追问')
  return reasons
}

export function createAskUserHandlers(ctx: McpBindingContext, ports: AskUserPorts): Pick<McpRunBinding, 'askUser'> {
  const { taskId, claim, expected } = ctx
  return {
    askUser: (req) => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已结束' }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const state = ports.ensureRunFeedbackState(claim)
      if (state.awaitingUserQuestion) return { ok: false, error: '当前回合已向用户展示选项栏，请勿重复提问' }
      const pendingReasons = describePendingAsyncWork(ports, taskId, claim)
      if (pendingReasons.length > 0) {
        return { ok: false, error: `当前回合已有未完成的异步协作（${pendingReasons.join('、')}），不能同时向用户提问；请先结束回复等待结果回灌，再根据结果向用户提问。` }
      }
      const questionId = 'uq_' + randomBytes(6).toString('hex')
      const pendingQuestion = { questionId, status: 'pending' as const, ...req, createdAt: Date.now() }
      if (!ports.store.updateIf(taskId, expected, { pendingQuestion })) return { ok: false, error: '当前运行已结束' }
      state.awaitingUserQuestion = true
      ports.emitProtocolAction(taskId, { kind: 'ask_user', questionId, title: req.title, description: req.description, questions: req.questions.map(q => ({ question: q.question, options: q.options.map(o => o.label), multiSelect: q.multiSelect, allowCustom: q.allowCustom })) }, req.title || req.questions[0].question, expected)
      ports.pushTask(taskId)
      const latestTask = ports.store.get(taskId)
      if (latestTask) ports.notify(latestTask, '等待你的选择', req.title || req.questions[0].question)
      return { ok: true, questionId }
    }
  }
}

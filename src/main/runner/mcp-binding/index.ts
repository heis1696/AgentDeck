// 绑定当前 Run 的 MCP 宿主端口组合。每组端口只交给对应的处理器文件。
import { relayHold } from '../../relay-gate'
import { readRelayMail } from '../../relay-mail'
import { applyDeliveries, inspectDeliveries } from '../../leader-delivery-tools'
import { inspectLeaderDelivery } from '../../git-ui/leader-delivery'
import type { DeliverySelection, DeliveryToolPorts } from '../../delivery-tools'
import type { CollabProtocol } from '../../../shared/dispatch-identity'
import type { ProtocolActionData, TaskEvent } from '../../../shared/types'
import type { AgentBackend } from '../../backends/types'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import type { RunFeedbackState } from '../../execution/feedback-store'
import { runCondition, type RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import { createAskUserHandlers, type AskUserPorts } from './ask-user'
import { createBrowserHandler, type BrowserBindingPorts } from './browser'
import { createCouncilBorrowHandlers, createRelayHandlers, type CouncilBorrowPorts, type RelayPorts } from './collab'
import { createLiveContextReader, type LiveContextPorts, type McpBindingContext } from './context'
import { createContextSnapshotHandlers, type ContextSnapshotPorts } from './context-snapshot'
import { createDispatchHandlers, type DispatchPorts } from './dispatch'
import { createFamilyNoteHandlers, type FamilyNotesPorts } from './family-notes'
import { createFollowUpHandlers, type FollowUpPorts } from './follow-up'
import { createMemoryHandlers, type MemoryPorts } from './memory'
import { createMemoryBudgetHandler, type MemoryBudgetPorts } from './memory-budget'
import { createReviewHandlers, type ReviewPorts } from './review'
import { createTeamCollabHandlers } from './team-collab'
import { createTeamEvolutionHandlers, type TeamEvolutionPorts } from './team-evolution'

/** 绑定本体（身份、存活、续命）用到的能力 */
export interface RunLivenessPorts {
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly delegateLedger: Pick<DelegateLedger, 'hasPendingSpawns'>
  resolveSessionCollabProtocol(taskId: string, mode: 'reuse'): CollabProtocol
  ensureRunFeedbackState(claim: RunClaim): RunFeedbackState
  isCurrentRun(claim: RunClaim): boolean
  touchWatchdog(taskId: string): void
}

export interface McpBindingPortGroups {
  liveness: RunLivenessPorts
  liveContext: LiveContextPorts
  askUser: AskUserPorts
  contextSnapshot: ContextSnapshotPorts
  dispatch: DispatchPorts
  followUp: FollowUpPorts
  review: ReviewPorts
  relay: RelayPorts
  familyNotes: FamilyNotesPorts
  memory: MemoryPorts
  memoryBudget?: MemoryBudgetPorts
  /** 内置可见浏览器端口（按浏览器服务是否可用挂接；缺省时 agentdeck_browser 不暴露） */
  browser?: BrowserBindingPorts
  teamEvolution: TeamEvolutionPorts
  councilBorrow: CouncilBorrowPorts
  todo?: {
    store: Pick<TaskStore, 'readTodoItems'>
    emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected: TaskExpectation): TaskEvent | null
  }
}

export function createMcpRunBinding(
  run: { taskId: string; claim: RunClaim; backend: AgentBackend },
  groups: McpBindingPortGroups
): McpRunBinding {
  const { taskId, claim, backend } = run
  const ports = groups.liveness
  const expected = runCondition(claim)
  const sessionCollabProtocol = ports.resolveSessionCollabProtocol(taskId, 'reuse')
  const getLiveContext = createLiveContextReader(groups.liveContext, taskId, backend)
  const ctx: McpBindingContext = { taskId, claim, backend, expected, sessionCollabProtocol, getLiveContext }
  const guard = () => relayHold(groups.relay.store.list(), taskId)
  const dispatch = createDispatchHandlers(ctx, groups.dispatch)
  const followUp = createFollowUpHandlers(ctx, groups.followUp)
  const review = createReviewHandlers(ctx, groups.review)
  const todo = groups.todo
  const feedbackState = ports.ensureRunFeedbackState(claim)
  const deliveryContext = (selections: DeliverySelection[], writing: boolean) => ({
    ports: groups.review.autoMergePorts(),
    tracker: groups.review.getOrCreateMergeTracker(taskId, claim.runId),
    expectedLeader: expected, inspect: inspectLeaderDelivery,
    isActive: () => {
      if (!ports.isCurrentRun(claim) || groups.review.opts().autoMergeToBase !== true
        || feedbackState.phase !== 'active' || ports.ensureRunFeedbackState(claim) !== feedbackState
        || (writing && (feedbackState.deliveryCheckActive || feedbackState.awaitingUserQuestion))) return false
      return selections.every(({ seq, childId, expected }) => {
        const report = feedbackState.registry.getReviewableDelegate(seq, claim.runId)
        return report?.sourceTaskId === childId && report.expected === expected
      })
    }
  })
  const deliveryTools: DeliveryToolPorts = groups.review.opts?.().autoMergeToBase === true ? {
    inspectDelivery: input => inspectDeliveries(deliveryContext(input.selections, false), input),
    applyDelivery: input => applyDeliveries(deliveryContext(input.selections, true), input)
  } : {}
  const browserHandlers = groups.browser ? createBrowserHandler(ctx, groups.browser, feedbackState) : undefined
  return {
    taskId,
    runId: claim.runId,
    feedbackState,
    isActive: () => ports.isCurrentRun(claim),
    onActivity: () => {
      ports.touchWatchdog(taskId)
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
    },
    describePendingAsyncWork: () => (ports.delegateLedger.hasPendingSpawns(taskId) ? ['在途派单/追问'] : []),
    ...createAskUserHandlers(ctx, groups.askUser),
    ...(groups.memoryBudget && { memoryBudget: createMemoryBudgetHandler(ctx, groups.memoryBudget) }),
    ...(browserHandlers ?? {}),
    ...(todo && {
      todo: (todos) => {
        if (todos === undefined) return { ok: true, todos: todo.store.readTodoItems(taskId) }
        const event = todo.emitProtocolAction(taskId, { kind: 'todo', todos }, '待办已更新', expected)
        return event ? { ok: true, todos } : { ok: false, error: '无法保存当前任务的待办' }
      }
    }),
    ...createContextSnapshotHandlers(ctx, groups.contextSnapshot),
    ...review,
    ...deliveryTools,
    dispatchWorker: async call => {
      const error = guard()
      return error ? { ok: false, error } : dispatch.dispatchWorker(call)
    },
    followupWorker: async call => {
      const error = guard()
      return error ? { ok: false, error } : followUp.followupWorker!(call)
    },
    submitReview: async call => {
      const error = guard()
      return error ? { ok: false, error } : review.submitReview!(call)
    },
    ...createTeamCollabHandlers(ctx, groups.liveContext.store, guard, () => {
      const host = groups.review.autoMergePorts()
      return {
        store: host.store,
        pushTask: host.pushTask,
        note: host.note,
        isCurrentRun: run => ports.isCurrentRun(run),
        hasPendingSpawns: id => ports.delegateLedger.hasPendingSpawns(id)
      }
    }),
    mergeReviewed: async () => {
      const error = guard()
      return error ? { ok: false, error } : review.mergeReviewed!()
    },
    confirmDelivery: groups.review.opts?.().autoMergeToBase === true ? async input => {
      const error = guard()
      return error ? { ok: false, error } : review.confirmDelivery!(input)
    } : undefined,
    ...createRelayHandlers(ctx, groups.relay),
    readRelayMail: (ackIds) => {
      if (!ports.isCurrentRun(claim)) return { ok: false, error: 'Run is no longer active' }
      const result = readRelayMail(groups.relay.store, claim, ackIds)
      if (result.ok && ackIds.length) {
        let root = groups.relay.store.get(taskId)
        const seen = new Set<string>()
        while (root?.parentTaskId && !seen.has(root.id)) { seen.add(root.id); root = groups.relay.store.get(root.parentTaskId) }
        if (root) groups.askUser.pushTask(root.id)
      }
      return result
    },
    // 以下几组字段有无取决于对应服务是否已挂接，由各处理器在建绑定时判断
    ...createFamilyNoteHandlers(ctx, groups.familyNotes),
    ...createMemoryHandlers(ctx, groups.memory),
    ...createTeamEvolutionHandlers(ctx, groups.teamEvolution),
    ...createCouncilBorrowHandlers(ctx, groups.councilBorrow)
  }
}

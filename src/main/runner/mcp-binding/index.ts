// 绑定当前 Run 的 MCP 宿主端口组合。每组端口只交给对应的处理器文件。
import type { CollabProtocol } from '../../../shared/dispatch-identity'
import type { AgentBackend } from '../../backends/types'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import type { RunFeedbackState } from '../../execution/feedback-store'
import { runCondition, type RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { DispatchRecovery } from '../dispatch-recovery'
import { createAskUserHandlers, type AskUserPorts } from './ask-user'
import { createCouncilBorrowHandlers, createRelayHandlers, type CouncilBorrowPorts, type RelayPorts } from './collab'
import { createLiveContextReader, type LiveContextPorts, type McpBindingContext } from './context'
import { createContextSnapshotHandlers, type ContextSnapshotPorts } from './context-snapshot'
import { createDispatchHandlers, type DispatchPorts } from './dispatch'
import { createFamilyNoteHandlers, type FamilyNotesPorts } from './family-notes'
import { createFollowUpHandlers, type FollowUpPorts } from './follow-up'
import { createMemoryHandlers, type MemoryPorts } from './memory'
import { createReviewHandlers, type ReviewPorts } from './review'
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
  teamEvolution: TeamEvolutionPorts
  councilBorrow: CouncilBorrowPorts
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
  return {
    taskId,
    runId: claim.runId,
    feedbackState: ports.ensureRunFeedbackState(claim),
    isActive: () => ports.isCurrentRun(claim),
    onActivity: () => {
      ports.touchWatchdog(taskId)
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
    },
    describePendingAsyncWork: () => (ports.delegateLedger.hasPendingSpawns(taskId) ? ['在途派单/追问'] : []),
    ...createAskUserHandlers(ctx, groups.askUser),
    ...createContextSnapshotHandlers(ctx, groups.contextSnapshot),
    ...createDispatchHandlers(ctx, groups.dispatch),
    ...createFollowUpHandlers(ctx, groups.followUp),
    ...createReviewHandlers(ctx, groups.review),
    ...createRelayHandlers(ctx, groups.relay),
    // 以下几组字段有无取决于对应服务是否已挂接，由各处理器在建绑定时判断
    ...createFamilyNoteHandlers(ctx, groups.familyNotes),
    ...createMemoryHandlers(ctx, groups.memory),
    ...createTeamEvolutionHandlers(ctx, groups.teamEvolution),
    ...createCouncilBorrowHandlers(ctx, groups.councilBorrow)
  }
}

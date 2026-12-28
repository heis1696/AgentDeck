// 回合收尾各模块的宿主端口。每个模块只声明自己用到的动作；
// attach* 注入的服务与处理器晚于构造才赋值，一律做成函数，调用时读取。
import type { ProtocolActionData, Task, TaskEvent, TaskSuspendedReason, ThinkingLevel, ThinkingSource } from '../../../shared/types'
import type { CollabProtocol } from '../../../shared/dispatch-identity'
import type { BorrowCall } from '../../../shared/borrow'
import type { ConsultMode } from '../../../shared/consult'
import type { AutoMergeHostPorts, RunBaseMergeTracker } from '../../auto-merge'
import type { BackendSession, BackendTurnResult } from '../../backends/types'
import type { BorrowService } from '../../borrow-service'
import type { ChildReviewPorts } from '../../child-review'
import type { AgentLike, ConsultCall, InvestigateCall } from '../../collab-types'
import type { IssueCommentLike } from '../../delegate'
import type { DelegationContext } from '../../delegate/types'
import type { DelegateLedger } from '../../execution/delegate-ledger'
import type { PersistedReportCopyInfo, RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import type { RuntimeStatusTracker } from '../../execution/runtime-status'
import type { MonitorManager } from '../../execution/monitor'
import type { McpDelegationServer } from '../../mcp-delegation-server'
import type { TaskExpectation, TaskStore } from '../../store'
import type { InvestigateBatchWake } from '../collab/types'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { RunScopes, TaskScopes } from '../scopes'

/** 本回合委派会话的激活判定与 DelegationContext 组装 */
export interface DelegationContextPorts {
  readonly store: DelegationContext['store']
  /** delegate 既有接口要求的宿主实例，原样透传给 createDelegationSession */
  readonly runner: DelegationContext['runner']
  readonly mcpServer: Pick<McpDelegationServer, 'setActiveReports' | 'drainRoundFeedbackActions'>
  readonly monitorManager: MonitorManager
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly delegateLedger: Pick<DelegateLedger, 'seenKeyCount' | 'hasPendingSpawns'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'recordProtectedBarrier'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'setPhase'>
  opts(): {
    mode: string; notify: boolean; concurrency: number; workerConcurrency?: number
    delegateMaxRounds?: number; delegateMaxTotalRounds?: number; delegateMaxDepth?: number
    autoMergeToBase?: boolean
  }
  team(): AgentLike[]
  backendIds(): Iterable<string>
  borrowService(): BorrowService | null
  resolveTaskFamilyMeta(task: Task): { familyId: string }
  hasFamilyNotesPort(): boolean
  familyNotePermission(task: Task): 'manage' | 'readonly'
  getOrCreateMergeTracker(taskId: string, runId: string): RunBaseMergeTracker
  autoMergePorts(): AutoMergeHostPorts
  isCurrentRun(claim: RunClaim | undefined): boolean
  pushTask(taskId: string): void
  pushEvent(taskId: string, e: TaskEvent): void
  suspendForWait(taskId: string, claim: RunClaim, info: { reason: TaskSuspendedReason; waitingCount?: number; targetId?: string; detail?: string }): void
  resumeFromWait(taskId: string, claim: RunClaim): Promise<void>
  emitHostMonitorEvent: NonNullable<DelegationContext['emitHostMonitorEvent']>
  childReviewPorts(taskId: string, runId: string, expected: TaskExpectation): ChildReviewPorts
  addIssueComment(issueId: string, text: string): IssueCommentLike | null
  sendChildSummaryTurn(childId: string, content: string): Promise<BackendTurnResult | null>
  childFollowUpGate(child: Task): { ok: boolean; reason?: string }
  resolveSessionCollabProtocol(taskId: string, mode: 'new' | 'reuse'): CollabProtocol
  persistFeedbackCopy(input: Parameters<NonNullable<DelegationContext['persistReportCopy']>>[0]): Promise<PersistedReportCopyInfo | null>
  peekFamilyNotesDelta(taskId: string): { version: number; deltaText: string } | null
  commitFamilyNotesVersion(taskId: string, version: number): void
}

/** Prompt 模式非派单标记的收编 */
export interface PromptActionPorts {
  readonly mcpServer: Pick<McpDelegationServer, 'drainInvestigates'>
  /** 当前是否挂接了调查处理器 */
  hasInvestigate(): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

/** 调查、借调、咨询、脑内会议四个步骤 */
export interface ChannelStepPorts {
  opts(): {
    delegateMaxTotalRounds?: number
    maxBorrowsPerTask?: number
    maxCouncilsPerTask?: number
    maxConsultsPerTask?: number
    consultMode?: ConsultMode
    consultEnabled?: boolean
  }
  /** 单回合咨询回合数下限（MAX_CONSULT_ROUNDS） */
  readonly minConsultRounds: number
  hasConsultService(): boolean
  isCurrentRun(claim: RunClaim | undefined): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
  executeInvestigateCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly InvestigateCall[],
    depth: number,
    claim: RunClaim,
    wake?: InvestigateBatchWake
  ): Promise<{ handled: boolean; finalText: string; scanTexts: string[] }>
  executeBorrowCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly BorrowCall[],
    claim: RunClaim,
    canRouteEditToDelegation: boolean
  ): Promise<{ handled: boolean; recheck?: boolean; abandoned?: boolean; response?: string; delegationText?: string }>
  executeConsultCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly ConsultCall[],
    consultMode: ConsultMode,
    consultDepth: number,
    claim: RunClaim
  ): Promise<{ handled: boolean; response: string; delegationText: string }>
  resolvePendingCouncilsTurn(
    taskId: string,
    session: BackendSession,
    claim: RunClaim
  ): Promise<{ handled: boolean; response?: string; delegationText?: string }>
}

/** 接力处理结果。attempted：提出了接力但没有生效 */
export interface HandoffOutcome {
  text: string
  handedOff: boolean
  attempted?: boolean
}

/** 阶段接力 */
export interface HandoffPorts {
  readonly store: Pick<TaskStore, 'appendEvent' | 'list'>
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun' | 'drainHandoff'>
  /** 配置缺省时的接力链上限（MAX_HANDOFF_CHAIN） */
  readonly defaultMaxHandoffChain: number
  opts(): { maxHandoffChain?: number }
  pushEvent(taskId: string, e: TaskEvent): void
  /** 调用当前接力处理器；未接线返回 undefined */
  continueWith(input: { sourceTaskId: string; issueId: string; brief: string; start: 'auto' | 'parked'; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string }): unknown
  invalidateRecoveryTicket(taskId: string): void
}

/** 接力收官申报 */
export interface RelayConclusionPorts {
  readonly store: Pick<TaskStore, 'get' | 'updateIf'>
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun' | 'drainRelayConclusion'>
  note(taskId: string, text: string, expected?: TaskExpectation): void
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
}

/** TurnCoordinator 组装与回合收尾；各步骤的端口按模块分组下传 */
export interface CompleteTurnPorts {
  readonly delegation: DelegationContextPorts
  readonly promptActions: PromptActionPorts
  readonly channels: ChannelStepPorts
  readonly store: Pick<TaskStore, 'get' | 'list'>
  readonly runScopes: Pick<RunScopes, 'of'>
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun'>
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'setPhase'>
  opts(): {
    maxFeedbackTurns?: number
    delegateMaxRounds?: number
    maxConsultsPerTask?: number
    maxCouncilsPerTask?: number
  }
  hasInnerCouncil(): boolean
  hasBorrowService(): boolean
  hasInvestigate(): boolean
  hasConsult(): boolean
  ensureRunFeedbackState(claim: RunClaim): RunFeedbackState
  isCurrentRun(claim: RunClaim | undefined): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
  suspendDelegateSpawns(taskId: string): void
  sendTurn(taskId: string, session: BackendSession, content: () => string | null, claim: RunClaim): Promise<BackendTurnResult>
  syncTaskRoundsUsed(taskId: string, claim: RunClaim): void
  handleContinue(taskId: string, task: Task, scanTexts: string[], finalText: string, claim?: RunClaim, relayRequested?: boolean): HandoffOutcome
  settleRelayConclusion(taskId: string, task: Task, handedOff: boolean, scanTexts: string[], finalText: string, claim: RunClaim): string
  beginClosingRunFeedbackState(taskId: string, claim: RunClaim): void
  finalizeDone(taskId: string, directResult: string | undefined, claim: RunClaim): Promise<void>
}

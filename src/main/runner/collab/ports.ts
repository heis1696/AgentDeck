// 协作执行各模块的宿主端口。每个模块只声明自己用到的动作；
// attach* 注入的服务与处理器晚于构造才赋值，一律做成函数，调用时读取。
import type { DispatchLedger } from '../../../shared/dispatch-identity'
import type { FeedbackBoundaryChannel, ProtocolActionData, Task, TaskSuspendedReason } from '../../../shared/types'
import type { AutoMergeHostPorts, RunBaseMergeTracker } from '../../auto-merge'
import type { AgentBackend, BackendSession } from '../../backends/types'
import type { BorrowService } from '../../borrow-service'
import type { AgentLike, ConsultCall, DelegateCall, InvestigateCall } from '../../collab-types'
import type { ConsultService } from '../../consult-service'
import type { ChildSpawner } from '../../execution/child-spawner'
import type { ChildWaitTuning } from '../../execution/child-wait'
import type { FeedbackPipeline } from '../../execution/feedback-pipeline'
import type { RunFeedbackState } from '../../execution/feedback-store'
import type { RunClaim } from '../../execution/identity'
import type { RuntimeStatusTracker } from '../../execution/runtime-status'
import type { MonitorManager } from '../../execution/monitor'
import type { InnerCouncilService } from '../../inner-council'
import type { McpDelegationServer } from '../../mcp-delegation-server'
import type { HostRoleKind } from '../../prompts'
import type { DispatchLedgerMutationResult, TaskExpectation, TaskStore } from '../../store'
import type { RunScopes, TaskScopes } from '../scopes'
import type { InvestigateBatchWake, InvestigateReceipt } from './types'

/** 让出与唤回调度槽，必须成对使用 */
interface WaitPorts {
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'setPhase'>
  suspendForWait(taskId: string, claim: RunClaim, info: { reason: TaskSuspendedReason; waitingCount?: number; targetId?: string; detail?: string }): void
  resumeFromWait(taskId: string, claim: RunClaim): Promise<void>
}

interface RunPorts {
  isCurrentRun(claim: RunClaim | undefined): boolean
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

interface FeedbackPorts {
  ensureRunFeedbackState(claim: RunClaim): RunFeedbackState
  createFeedbackPipeline(taskId: string, session: BackendSession, claim: RunClaim): FeedbackPipeline
}

/** 调查监测归属与迟到回灌判定 */
export interface InvestigationTrackingPorts {
  readonly store: Pick<TaskStore, 'get' | 'list'>
  readonly taskScopes: Pick<TaskScopes, 'of'>
  readonly runScopes: Pick<RunScopes, 'of'>
  readonly monitorManager: MonitorManager
  hasPendingRetry(taskId: string): boolean
}

/** 调查建单与批量等待 */
export interface InvestigateBatchPorts extends WaitPorts, RunPorts {
  readonly store: Pick<TaskStore, 'get' | 'matches'>
  readonly taskScopes: Pick<TaskScopes, 'of' | 'peek'>
  readonly monitorManager: MonitorManager
  readonly childSpawner: Pick<ChildSpawner, 'spawnInvestigateChild'>
  claimOf(taskId: string): RunClaim | undefined
  /** 经 runner 的同名方法建单（含派单账记账） */
  spawnInvestigateChild(taskId: string, call: InvestigateCall): Promise<Task | null>
  isInvestigationSettled(task: Task): boolean
  childVersionExpectation(snap: Task): TaskExpectation
  isDispatchIdentityExempt(task: Task): boolean
  backendOf(backendId: Task['backend']): AgentBackend | undefined
  isLeaderCapable(task: Task, backend: AgentBackend | undefined): boolean
  ensureSpanProjectionIfCurrent(
    ledger: DispatchLedger | undefined,
    task: Task,
    spanId: string,
    opts: { runId?: string; leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedger | undefined
  mutateDispatchLedgerBestEffort(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts?: { leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedgerMutationResult
}

/** 调查结果回灌 */
export interface InvestigateTurnPorts extends FeedbackPorts {
  readonly runtimeStatus?: Pick<RuntimeStatusTracker, 'setPhase'>
  isCurrentRun(claim: RunClaim | undefined): boolean
  readonly store: Pick<TaskStore, 'get' | 'matches'> & Partial<Pick<TaskStore, 'transaction'>>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly monitorManager: MonitorManager
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun'>
  /** 当前调查处理器登记的批量等待参数；非生产处理器返回 undefined */
  currentBatchWait(): ChildWaitTuning | undefined
  runInvestigateBatch(
    taskId: string,
    calls: readonly InvestigateCall[],
    depth: number,
    wait: ChildWaitTuning,
    wake?: InvestigateBatchWake
  ): Promise<Array<InvestigateReceipt | null>>
  /** 调用当前调查处理器；未接线返回 undefined */
  investigate(input: { sourceTaskId: string; call: InvestigateCall; depth: number }): Promise<InvestigateReceipt | null> | undefined
  isChildTerminalSettled(child: Task): boolean
  supportsLateInvestigationDelivery(task: Task): boolean
  markChildReportDelivered(childId: string, runId?: string, expected?: TaskExpectation): boolean
  emitFeedbackBoundary(taskId: string, channel: FeedbackBoundaryChannel, text: string, expected?: TaskExpectation, feedbackId?: string): void
}

/** 专项咨询 */
export interface ConsultTurnPorts extends WaitPorts, FeedbackPorts {
  readonly store: Pick<TaskStore, 'get'>
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun'>
  isCurrentRun(claim: RunClaim | undefined): boolean
  opts(): { consultConfirmSeconds?: number; maxConsultsPerTask?: number }
  consultService(): ConsultService | null
  /** 兼容旧 onConsult 钩子；未接线返回 undefined */
  consult(input: { sourceTaskId: string; call: ConsultCall; depth: number }): Promise<string | null> | undefined
}

/** 脑内会议纪要回灌 */
export interface CouncilTurnPorts extends WaitPorts, RunPorts, FeedbackPorts {
  readonly store: Pick<TaskStore, 'get'>
  readonly mcpServer: Pick<McpDelegationServer, 'hasRun' | 'drainCouncils'>
  innerCouncil(): InnerCouncilService | null
  team(): AgentLike[]
  backendOf(backendId: Task['backend']): AgentBackend | undefined
  resolveHostContext(task: Task, backend: AgentBackend): { roleKind: HostRoleKind; subs: readonly unknown[] }
}

/** 编外借调审批与落地 */
export interface BorrowTurnPorts extends WaitPorts, RunPorts, FeedbackPorts {
  readonly store: Pick<TaskStore, 'get'>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly childSpawner: Pick<ChildSpawner, 'spawnDelegateChild'>
  borrowService(): BorrowService | null
  opts(): { borrowEnabled?: boolean; maxBorrowsPerTask?: number; autoMergeToBase?: boolean; rulesInjectMaxChars?: number }
  resolveTaskFamilyMeta(task: Task): { familyId: string }
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
  registerExternalSpawn(taskId: string, call: DelegateCall, child: Task, expected: TaskExpectation): unknown
  hasPendingRetry(taskId: string): boolean
  getOrCreateMergeTracker(taskId: string, runId: string): RunBaseMergeTracker
  autoMergePorts(): AutoMergeHostPorts
}

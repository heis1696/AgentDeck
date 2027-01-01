// 任务运行器：队列 + 生命周期 + 事件管道
// 状态机：queued → running → done | failed | cancelled
import { FEEDBACK_BOUNDARY_EVENT_TYPE, isThinkingLevel, PROTOCOL_ACTION_EVENT_TYPE, type ContextCompactResult, type ContextUsagePatch, type ExecutionOwner, type FeedbackBoundaryChannel, type ProtocolActionData, type Task, type TaskEvent, type TaskSuspendedReason, type TaskSuspendedState, type ThinkingLevel, type ThinkingSource } from '../shared/types'
import {
  effectiveDelegateOwner,
  type CollabProtocol,
  type DispatchLedger,
  type RecoveryHandoffTicket,
  type ReviewActionMeta
} from '../shared/dispatch-identity'
import { resolveCollabProtocol } from './collab-protocol'
import { deliveryRepoKey, hasOpenDelivery } from './merge-queue'
import { recordRelayInput } from './runner/relay-input'
import { transferableReviewEntries } from './delivery-handoff'
import { autoCompactFor, usesHostCompact, type AutoCompactSettings } from '../shared/auto-compact'
import { mergeContextUsage, sameContextUsage } from '../shared/context-usage'
import { nextEscalatedThinkingLevel, type TriageAssessInput, type TriageAssessResult } from '../shared/triage'
import { type BorrowCall } from '../shared/borrow'
import { resolveConsultMode, type ConsultMode } from '../shared/consult'
import { type FamilyMeetingLike, type FamilyNoteRunnerPort } from '../shared/family'
import { recordRelayPermission, automaticPermission, askExternalPermission, permissionPolicy, permissionDependsOn, type PermissionPorts } from './runner/permission-work-version'
import { type DispatchLedgerMutationResult, type TaskExpectation, type TaskStore } from './store'
import { readTurnDelivery, readTurnEndReason, type AgentBackend, type BackendExtraMcpServer, type BackendMcpEndpoint, type BackendSession, type BackendSessionEvents, type BackendTurnEndReason, type BackendTurnStamp, type DelegationTransport, type PermissionRequest, type BackendTurnResult, type SystemPromptMode } from './backends/types'
import { ancestorBudget, type IssueCommentLike } from './delegate'
import type { AgentLike, DelegateCall, ConsultCall, InvestigateCall } from './collab-types'
import { buildFollowUpDispatchAnchor, buildOpenDeliveriesNotice, buildFamilyNotesDeltaBlock } from './prompts'
import { McpDelegationServer, isAgentDeckMcpToolName, type McpRunBinding } from './mcp-delegation-server'
import {
  RunBaseMergeTracker,
  mergeTaskIntegrationToBase,
  type AutoMergeHostPorts,
  type TaskMergeToBaseExtendedResult,
  type TaskMergeToBaseOptions
} from './auto-merge'
import { resolveWorkspaceMemoryLocation } from './workspace-memory'
import { getActiveWorkspaceRules } from './workspace-rules'
import type { TeamEvolutionService } from './team-evolution'
import type { InnerCouncilService } from './inner-council'
import type { ConsultService } from './consult-service'
import { mergeIssueBorrowedSubordinates, type BorrowService } from './borrow-service'
import { isOfficeTask } from './agent-sessions'
import { PredictionRunModels } from './composer-prediction/run-model'
import type { ApiPreset } from './presets'
import { findHandoffSuccessor } from './handoff'
import type { ChildReviewPorts } from './child-review'
import { inspectLargeRepoHint, reportCopyRelPath, resolveRepositoryRoot, writeReportCopy, type GitRepositoryProbeResult } from './git'
import { capFamilyNotesDelta } from './execution/feedback-budget'
import {
  createRunFeedbackState,
  persistFeedbackReportCopy,
  TaskFeedbackArchive,
  type PersistedReportCopyInfo,
  type RunFeedbackState
} from './execution/feedback-store'
import {
  FeedbackPipeline
} from './execution/feedback-pipeline'
import { runCondition, runIdentity, TURN_ISOLATION_REQUIRED, RESUME_UNSUPPORTED_MESSAGE } from './execution/identity'
import type { RunClaim, TurnRecord } from './execution/identity'
import { SessionTurnRouter } from './execution/session-turn-router'
import { awaitCleanup, strictCleanup } from './execution/cleanup'
import { gitRepositoryProbe } from './execution/git-probe-cache'
import { ExecutionKernel, turnTimeoutError, toolIdleBudgetMs, type WatchdogReleaseCause } from './execution/execution-kernel'
import { runtimePublisher, stampRuntime } from './execution/runtime-push'
import { RuntimeStatusTracker, collectTaskRuntimeDiagnostics, hydrateTaskWithRuntimeStatus, syncSuspendedWaitPhase, type TaskRuntimeDiagnostics } from './execution/runtime-status'
import { MonitorManager, createSystemMonitorClock, type MonitorSignalPort } from './execution/monitor'
import { projectMonitorSnapshotToEvent } from './execution/monitor-events'
import { openTurnSettleMonitor } from './execution/turn-settle-monitor'
import { aggregateUsage, fmtTokens } from './usage'
import { EventPump } from './execution/event-pump'
import { DelegateLedger } from './execution/delegate-ledger'
import { ChildSpawner, type DispatchTelemetryPort, type TaskCreator } from './execution/child-spawner'
import type { ChildWaitTuning } from './execution/child-wait'
import { TerminationCoordinator } from './execution/termination'
import { DoomWindow } from './execution/doom-window'
import { ClaimWaiters, type ClaimInvalidation } from './runner/claim-waiters'
import { DispatchRecovery } from './runner/dispatch-recovery'
import { DispatchTelemetry } from './runner/dispatch-telemetry'
import { HostContext } from './runner/host-context'
import { PendingFollowUps } from './runner/pending-follow-ups'
import { createMcpRunBinding } from './runner/mcp-binding'
import { RequestSpans } from './runner/request-span'
import { RunScopes, TaskScopes } from './runner/scopes'
import { WriteScopeReservations } from './runner/write-scope-reservations'
import { BorrowTurn } from './runner/collab/borrow-turn'
import { ConsultTurn } from './runner/collab/consult-turn'
import { CouncilTurn } from './runner/collab/council-turn'
import { InvestigateBatch } from './runner/collab/investigate-batch'
import { InvestigateTurn } from './runner/collab/investigate-turn'
import { InvestigationTracking } from './runner/collab/investigate-tracking'
import { completeTurn as runCompleteTurn } from './runner/turn-completion/complete-turn'
import type { CompleteTurnPorts, HandoffOutcome, HandoffPorts, RelayConclusionPorts } from './runner/turn-completion/ports'
import { handleContinue as runHandleContinue, settleRelayConclusion as runSettleRelayConclusion } from './runner/turn-completion/relay'
import type { InvestigateBatchWake, InvestigateHandler } from './runner/collab/types'
import { runFirstTurn } from './runner/first-run/run'
import type { FirstRunPorts } from './runner/first-run/ports'
import { runFollowUp } from './runner/follow-up/follow-up'
import type { FollowUpPorts } from './runner/follow-up/ports'
import { ensureTaskIntegrationBaseline as runEnsureTaskIntegrationBaseline } from './runner/integration-baseline'
import { canRecoverDisconnect, isBackgroundWaitEnd } from './runner/session-end'
import { resolveStaticThinking, THINKING_LABEL } from './runner/thinking'
import type { SessionLaunch } from './runner/turn-host'

import { type UserQuestionSubmitInput } from '../shared/user-question'
import { answerUserQuestionFlow } from './runner/follow-up/admission'

// 冻结面：以下符号的 smoke 直连消费以 `./runner` 为准（AGENTS.md 铁律），实现已在批次 1
// 迁入 src/main/execution/*，这里按原名 re-export——调用方与 smoke 零改动。
export { TURN_ISOLATION_REQUIRED, RESUME_UNSUPPORTED_MESSAGE } from './execution/identity'
export type { RunClaim, TurnRecord } from './execution/identity'
export { SessionTurnRouter } from './execution/session-turn-router'
export { setGitRepositoryProbeCacheProbeForTest } from './execution/git-probe-cache'
export { setDispatchAckWindowForTest } from './execution/dispatch-ack'
export type { GitRepositoryProbeCacheEvent } from './execution/git-probe-cache'

export { RECONCILE_OLD_SPAWN_TIMEOUT_MS, setReconcileOldSpawnTimeoutForTest } from './runner/dispatch-reconcile'
export { resolveStaticThinking } from './runner/thinking'

/** 阶段接力处理器：主进程接 createTask（同 issue 新 run、新会话硬切） */
export type ContinueHandler = (input: import('./task-service').HandoffTaskCreateInput) => unknown

/** 后台静默分诊器（RouteThinkingNode 与自动追问复用） */
export type TriageAssessor = (input: TriageAssessInput) => Promise<TriageAssessResult>

/** Cross-leader consultation hook. The runner owns source-session turn order;
 * the host resolves the target office session and returns its final answer. */
export type ConsultHandler = (input: { sourceTaskId: string; call: ConsultCall; depth: number }) => Promise<string | null>
export type { InvestigateReceipt, InvestigateHandler } from './runner/collab/types'

/** Maximum source-session consultation回合 per turn; target depth is capped separately. */
export const MAX_CONSULT_ROUNDS = 2

/** 阶段接力协议正文与接力/重命名指令集中在 src/main/prompts/handoff.ts */

import { classifyFailure } from './failure'
import { canTransition } from '../shared/taskflow'
import { Scheduler } from './scheduler'
import { isMemoryTight } from './platform/process-guard'
import { PermissionBroker, type PermissionScope } from './permission-broker'
import type { PermissionDecision, PermissionReply, PublishedPermission } from '../shared/permission-protocol'
import { TaskFinalizer } from './task-finalizer'
import { Executor } from './executor'
import { IssuePipeline, type CancelDisposition } from './pipeline/issue-pipeline'
import { FlowEngine, type FlowState } from './pipeline/flow'
import { StartNode, RunningNode, type ExecutionPorts } from './pipeline/nodes'
import { decideRetry } from './retry-policy'
import { runRelayCommand } from './runner/relay-command'
import { landedTarget } from './delivery-merge'
import { relayHold, stopManagedByCommand } from './relay-gate'
import { transferredWorkerIds } from './relay-safety'
import { DSH_TURN_BUDGET_MS } from './backends/dsh'
import { createTurnEvents, type RunnerEvent } from './execution/turn-events'
import type { BackgroundTaskStore } from './background-task-store'
import { BackgroundTaskObserver } from './execution/background-observer'

/** Main-process task creation dependency（批次 4b 随建单器迁 execution/child-spawner.ts，
 *  这里按原名 re-export——调用方与类型消费零改动）。 */
export type { ChildTaskCreator, TaskCreationRequest, TaskCreator } from './execution/child-spawner'

export interface RunnerPorts {
  memoryApprovalUI?: boolean
  monitorSignal?: MonitorSignalPort
  /** 宿主统一监测器（组合根注入；缺省时由 TaskRunner 按当前宿主实例自建，仅对 M2 已交权种类 enforce） */
  monitorManager?: MonitorManager
  /** 独立轻量后台任务持久化台账（M3 可见性；缺省时只维护内存观察态与时间线事件，不落盘台账） */
  backgroundTaskStore?: BackgroundTaskStore
  send: (channel: string, payload: unknown) => void
  notify: (task: Task, what: string, body: string) => void
  onTaskEvent?: (taskId: string, event: Omit<TaskEvent, 'seq'>) => void
}

// 回合事件组装面已外移 execution/turn-events.ts（批次 3b）：RunnerEvent 类型与
// STREAM_DELTA_TYPES/isStreamDeltaEvent/hasStableEventIdentity/STAGED_BATCH_ID_PREFIX/
// hasStagedBatchIdentity/streamType/streamPersistence/mergeStreamEvents/eventSize
// 九个模块级 helper 随 makeTurnEvents 整体搬迁；runner 按 §5.2 正向 import
// createTurnEvents/RunnerEvent，execution/turn-events 严禁反向 import runner。

/**
 * 总结轮硬预算：委派协议 summary 层（派单标 summary 且结果超回灌界）对子单会话追加的
 * 一轮压缩总结，预期 ≤1000 字快速返回；到点放弃并把回灌按入口指引回退，绝不无限等。
 */
const SUMMARY_TURN_BUDGET_MS = 120_000

export class TaskRunner {
  private store: TaskStore
  private backends: Map<string, AgentBackend>
  private opts: () => {
    concurrency: number; mode: string; notify: boolean; workerConcurrency?: number; codexControlled?: boolean; autoCompact?: AutoCompactSettings
    turnIdleTimeoutMs?: number; permissionTimeoutMs?: number
    maxRetryAttempts?: number; retryBackoffMs?: number
    delegateMaxRounds?: number; delegateMaxTotalRounds?: number; delegateMaxDepth?: number
    doomLoopThreshold?: number
    autoMergeToBase?: boolean
    terminationTimeoutMs?: number
    consultMode?: ConsultMode
    consultConfirmSeconds?: number
    maxConsultsPerTask?: number
    consultEnabled?: boolean
    maxGlobalClonesPerLeader?: number
    maxWorkspaceClonesPerLeader?: number
    maxCouncilsPerTask?: number
    maxCouncilMembers?: number
    borrowEnabled?: boolean
    maxBorrowsPerTask?: number
    rulesInjectMaxChars?: number
    /** 可选：覆盖单 Run 全局回灌总回合数保险上限（默认由 computeMaxFeedbackTurns 计算，供测试/极端场景调参） */
    maxFeedbackTurns?: number
  }
  /** 执行内核（批次 2）：会话/回合身份/句柄/失效/退出确认原语的状态唯一所有者，
   *  在构造函数最前装配（端口回调引用 runner 编排面，惰性生效）。 */
  private kernel: ExecutionKernel
  /** 回合事件工厂（批次 3b）：makeTurnEvents 整体外移至 execution/turn-events.ts，
   *  依赖全部经窄端口注入（§6.3 3b）；在内核之前装配，composeTurnEvents 端口直连。 */
  private turnEvents: ReturnType<typeof createTurnEvents>
  private permissionBroker: PermissionBroker
  private getTeam: (() => AgentLike[]) | null = null
  private scheduler: Scheduler
  private finalizer: TaskFinalizer
  private executor = new Executor()
  /** Issue 管线：isIdle/准入/终点处理的单点出口（见 src/main/pipeline/issue-pipeline.ts） */
  readonly pipeline: IssuePipeline<Task>
  /** 执行流引擎：实际运行为 FlowNode 组合（见 src/main/pipeline/flow.ts），节点在途账接管线 */
  readonly flowEngine: FlowEngine
  /** 宿主统一监测器（M2：child-task / dispatch-ack 走 enforce，未交权种类保持 off） */
  readonly monitorManager: MonitorManager
  /** 独立后台任务持久化台账（由组合根注入，供 M3 观测落盘与重启对账共享） */
  readonly backgroundTaskStore?: BackgroundTaskStore
  /** M3 后台任务统一观察协调器（窄端口注入：消费 onMonitorSignal / onBackgroundWait / 回合收尾与孤儿人工处置） */
  private readonly backgroundObserver: BackgroundTaskObserver
  /** 运行级状态：随 endRun 整体释放 */
  private readonly runScopes: RunScopes
  /** 任务级状态：随 forget 整体释放，跨运行保留 */
  private readonly taskScopes: TaskScopes
  /** 等待运行失去归属的唤醒表（取代、取消、关机） */
  private readonly claimWaiters = new ClaimWaiters()
  /** 并行派单的写入范围预约 */
  private readonly writeScopes: WriteScopeReservations
  /** 派单恢复：票据、污点、收编与重复派单对账 */
  private readonly dispatchRecovery: DispatchRecovery
  private readonly requestSpans: RequestSpans
  /** 派单账本写入 */
  private readonly dispatchTelemetry: DispatchTelemetry
  /** 宿主上下文与会话级装配 */
  private readonly hostContext: HostContext
  /** 待发送队列与立即发送 */
  private readonly pendingFollowUps: PendingFollowUps
  private ports: RunnerPorts
  /** Pending provider batches are flushed at turn and process lifecycle boundaries.
   *  批 → taskId 台账已迁 EventPump（批次 3a，唯一所有者，§6.3）；runner 只留门面委托。 */
  private readonly eventPump = new EventPump<RunnerEvent>()
  /** 委派台账（批次 4a）：流式提前建单嗅探态、被拒派单双层账的内存半部、同键建单互斥、
   *  worker 编号预留的唯一所有者迁入 execution/delegate-ledger.ts；runner 留九个 smoke
   *  直连的签名冻结门面。持久半部（Task.delegateRejections）仍在 store——双层账
   *  （I5.1）不得合并成单层。 */
  private readonly delegateLedger: DelegateLedger
  /** 委派建单器（批次 4b）：同键建单互斥编排（I4.3 键格式）、派单护栏、worktree 建树与
   *  dispatchHold 三步翻面（I4.4）、建单失败收口与只读调查建单外移
   *  execution/child-spawner.ts；runner 留两个 smoke 直连的签名冻结门面。依赖全部经窄端口
   *  注入（§6.4 4b），spawner 绝不反向 import runner。 */
  private readonly childSpawner: ChildSpawner
  /** 终止协调（批次 5）：terminating/terminationTargets/retiredProviderSessions 的唯一
   *  所有者与严格终止全量编排迁入 execution/termination.ts；runner 留 smoke 直连的
   *  terminateTask 签名冻结门面。activeRuns/activeTurns 所有权留在 runner（§5.1：
   *  Scheduler 回调写、pipeline sources 读），以只读快照端口现取。 */
  private readonly termination: TerminationCoordinator
  /** doom 窗（批次 5）：toolWindows/doomRequestSeq 唯一所有者与 observeToolCall 编排
   *  迁入 execution/doom-window.ts；I6.3 任务级清扫经 forget/clear 窄方法收口，
   *  与 permissionBroker.cancelTask 成对（四个清扫位同经 purgeTaskWorkflowState 单点）。 */
  private readonly doomWindows: DoomWindow
  private shuttingDown = false
  private triageAssessor: TriageAssessor | null = null
  private cancellationDrains = new Map<string, number>()
  private meetingGuard: ((task: Task) => boolean) | null = null
  private activeRunsMap = new Map<string, Promise<unknown>>()
  private activeTurns = new Map<string, Promise<unknown>>()
  /** 本地回环 Per-Run MCP Server（惰性拉起，服务支持 delegationTransport='mcp' 的后端） */
  private readonly mcpServer = new McpDelegationServer()
  private readonly runtimeStatus: RuntimeStatusTracker
  /** Run 级回灌状态所有权（按 RunClaim 持有，与 McpDelegationServer 解耦；startIsolatedTurn 同 Run 复用，新 Run 新建，compare-and-delete 防误删） */
  private readonly runFeedbackStates = new Map<string, RunFeedbackState>()
  /** 非 Git / 只读 / 不可写工作区的托管报告副本兜底目录（由主进程注入 userData/reports） */
  private fallbackReportsDir: string | null = null
  private readonly onTaskChanged?: (task: Task) => void
  constructor(
    store: TaskStore,
    backends: Map<string, AgentBackend>,
    opts: () => { concurrency: number; mode: string; notify: boolean; workerConcurrency?: number; codexControlled?: boolean; autoCompact?: AutoCompactSettings },
    onTaskChanged?: (task: Task) => void,
    ports: Partial<RunnerPorts> = {}
  ) {
    this.store = store
    this.backends = backends
    this.opts = opts
    this.onTaskChanged = onTaskChanged
    this.runtimeStatus = new RuntimeStatusTracker({
      // 纯内存 O(1) 归属守卫（严禁在流式热路径访问 store.matches）：
      // 运行态认领由 kernel.claims 实时维护，延迟自动重试由 retryTimers 维护
      isRunActive: (id, runId) => this.kernel.claimOf(id)?.runId === runId || this.hasPendingRetry(id),
      onChanged: runtimePublisher((id) => {
        if (this.shuttingDown || !this.runtimeStatus.get(id)) return
        const task = this.store.get(id)
        return task && this.hydrateTask(task)
      }, (payload) => this.ports.send('task:runtime-status', payload))
    })
    const send = ports.send ?? (() => {})
    const notify = ports.notify ?? (() => {})
    this.ports = {
      memoryApprovalUI: ports.memoryApprovalUI,
      send, notify, onTaskEvent: ports.onTaskEvent,
      monitorSignal: ports.monitorSignal,
      monitorManager: ports.monitorManager,
      backgroundTaskStore: ports.backgroundTaskStore
    }
    this.backgroundTaskStore = ports.backgroundTaskStore
    this.monitorManager = ports.monitorManager ?? new MonitorManager({
      clock: createSystemMonitorClock(),
      hostInstanceId: 'runner',
      mode: { default: 'off', kinds: { 'child-task': 'enforce', 'dispatch-ack': 'enforce', 'background-task': 'enforce', turn: 'enforce', 'tool-call': 'enforce', 'worktree-build': 'enforce' } }
    })
    this.backgroundObserver = new BackgroundTaskObserver({
      backgroundStore: ports.backgroundTaskStore,
      monitorManager: this.monitorManager,
      taskOf: (taskId) => this.store.get(taskId),
      isCurrentRun: (claim) => this.kernel.isCurrentRun(claim),
      updateIf: (taskId, expected, patch) => this.store.updateIf(taskId, expected, patch),
      emitHostMonitorEvent: (taskId, event, expected) => this.emitHostMonitorEvent(taskId, event, expected),
      pushTask: (taskId) => this.pushTask(taskId),
      pauseWatchdog: (taskId, reason) => this.kernel.pauseWatchdog(taskId, reason),
      resumeWatchdog: (taskId, reason, runId) => this.kernel.resumeWatchdog(taskId, reason, runId)
    })
    // 委派台账（批次 4a）先于回合事件工厂装配：turnEvents 的嗅探端口 4a 起直连 ledger
    // （§6.3）；其余端口回调引用 runner 编排面（惰性调用，构造期不触发）
    this.delegateLedger = new DelegateLedger({
      taskOf: (taskId) => this.store.get(taskId),
      updateIf: (taskId, expected, patch) => this.store.updateIf(taskId, expected, patch),
      claimOf: (taskId) => this.kernel.claimOf(taskId),
      note: (taskId, text) => this.note(taskId, text),
      cancelTask: (childId) => this.cancel(childId),
      pushTask: (taskId) => this.pushTask(taskId),
      spawnDelegateChild: (taskId, call) => this.spawnDelegateChild(taskId, call),
      listChildTasks: (parentTaskId) => this.store.list().filter((task) => task.parentTaskId === parentTaskId),
      hasPendingRetry: (taskId) => this.hasPendingRetry(taskId),
      shouldPreserveOnLeaderFailure: (leaderTaskId, child) => this.dispatchRecovery.isChildProtectedForLeader(leaderTaskId, child)
    })
    // doom 窗（批次 5）先于回合事件工厂装配：observeToolCall 端口直连（惰性调用，
    // 构造期不触发）；askPermission/isCurrentRun 经端口注入（§6.5）
    this.doomWindows = new DoomWindow({
      taskOf: (taskId) => this.store.get(taskId),
      matches: (taskId, expected) => this.store.matches(taskId, expected),
      doomLoopThreshold: () => this.opts().doomLoopThreshold,
      appendEvent: (taskId, event, expected) => this.store.appendEvent(taskId, event, expected),
      pushEvent: (taskId, event) => this.pushEvent(taskId, event),
      askPermission: (taskId, request, scope) => this.askPermission(taskId, request, scope),
      isCurrentRun: (claim) => this.kernel.isCurrentRun(claim),
      stopSession: (taskId) => this.kernel.sessionOf(taskId)?.stop(),
      onDoomApproved: (taskId, claim) => {
        const current = this.store.get(taskId)
        if (!current) return
        const me = (this.getTeam?.() ?? []).find((a) => a.id === current.agentId)
        const backend = this.backends.get(current.backend)
        if (me?.thinking !== 'auto' || backend?.thinkingSwitchMode !== 'per-turn') return
        const next = nextEscalatedThinkingLevel(current.thinking)
        if (!next) return
        const reason = 'doom-loop 人工放行后自动升档'
        if (!this.store.updateIf(taskId, runCondition(claim), {
          thinking: next,
          thinkingSource: 'escalation',
          thinkingReason: reason
        })) return
        this.taskScopes.of(taskId).doomEscalated = true
        this.note(taskId, `思考强度自动升档：${THINKING_LABEL[next]}（${reason}，下回合生效）`, runCondition(claim))
        this.pushTask(taskId)
      }
    })
    // 回合事件工厂（批次 3b）先于内核装配：端口回调引用 runner 编排面（惰性调用，
    // 构造期不触发）；store/kernel/pump 的访问全部经窄端口注入（§6.3 3b 端口清单）
    let hostedTurnProxySeq = 0
    this.turnEvents = createTurnEvents({
      relayStore: store,
      // store 持久化写路径
      stagePendingEvents: (taskId, turnId, runId, events, expected, openedAt) => this.store.stagePendingEvents(taskId, turnId, runId, events, expected, openedAt),
      appendEvents: (taskId, events, expected) => this.store.appendEvents(taskId, events, expected),
      clearPendingEvents: (taskId, turnId) => this.store.clearPendingEvents(taskId, turnId),
      // store 只读探针与条件写（onSessionId 的 resume 身份绑定）
      taskOf: (taskId) => this.store.get(taskId),
      updateIf: (taskId, expected, patch) => this.store.updateIf(taskId, expected, patch),
      // kernel 原语
      lifecycle: (taskId) => this.kernel.lifecycle(taskId),
      isCurrentRun: (claim) => this.kernel.isCurrentRun(claim),
      claimOf: (taskId) => this.kernel.claimOf(taskId),
      touchWatchdog: (taskId) => this.kernel.touchWatchdog(taskId),
      onWatchdogHeartbeat: (taskId) => this.kernel.recordWatchdogHeartbeat(taskId),
      observeWatchdogTool: (taskId, data) => this.kernel.observeWatchdogTool(taskId, data),
      onTurnMonitorStart: (taskId, request, claim, stamp) => {
        // M6 单裁决者铁律（§13 M6）：宿主 TaskRunner 托管回合由 ExecutionKernel.idleSentinel 持有唯一
        // MonitorManager('turn') owner；适配器申请回合监测时仅获得非裁决托管代理，把有归属活动、心跳与暂停/恢复
        // 转交宿主唯一看门狗，绝不以 adapter:* 改名另开第二个 owner 或独立判停同一逻辑回合。
        if (!this.kernel.isCurrentRun(claim)) return undefined
        if (this.kernel.hasActiveWatchdog(taskId)) {
          const proxyId = ++hostedTurnProxySeq
          const pauseReason = `adapter:${request.scope}:${stamp.id}:${proxyId}`
          const monitorId = this.kernel.watchdogMonitorId(taskId) ?? `hosted:${request.scope}:${stamp.id}`
          let proxyClosed = false
          let proxyPaused = false
          let lastTouchMono = -Infinity
          return {
            monitorId,
            noteActivity: (evidenceKind, detail) => {
              if (proxyClosed || !this.kernel.isCurrentRun(claim)) return
              const nowMono = this.monitorManager.monotonicNow()
              if (evidenceKind !== 'tool-phase' && detail === undefined && nowMono === lastTouchMono) return
              lastTouchMono = nowMono
              this.kernel.touchWatchdog(taskId)
            },
            noteHeartbeat: () => {
              if (proxyClosed || !this.kernel.isCurrentRun(claim)) return
              this.kernel.recordWatchdogHeartbeat(taskId)
            },
            pause: () => {
              if (proxyClosed || proxyPaused || !this.kernel.isCurrentRun(claim)) return
              proxyPaused = true
              this.kernel.pauseWatchdog(taskId, pauseReason)
            },
            resume: () => {
              if (!proxyPaused) return
              proxyPaused = false
              this.kernel.resumeWatchdog(taskId, pauseReason)
            },
            finish: () => {
              if (proxyClosed) return
              proxyClosed = true
              if (proxyPaused) {
                proxyPaused = false
                this.kernel.resumeWatchdog(taskId, pauseReason)
              }
            }
          }
        }
        return openTurnSettleMonitor({
          scope: request.scope,
          idleMs: request.idleMs,
          totalMs: request.totalMs,
          onTimeout: (end) => {
            if (end.exit === 'idle-expired' || end.exit === 'capped') {
              request.onTimeout({ exit: end.exit, reasonCode: end.reasonCode, elapsedMs: end.elapsedMs })
            }
          },
          ...(request.onReleased ? { onReleased: request.onReleased } : {})
        }, {
          manager: this.monitorManager,
          identity: { taskId, runId: claim.runId, turnId: stamp.id },
          targetId: `adapter:${request.scope}:${stamp.id}`,
          ownerToken: claim.owner?.token,
          isCallerActive: () => this.kernel.isCurrentRun(claim)
        })
      },
      // runner 编排回调（业务裁决留在 runner）
      sniffDelegates: (taskId, delta) => this.delegateLedger.sniffDelegates(taskId, delta),
      observeToolCall: (taskId, event, claim, scope) => this.doomWindows.observeToolCall(taskId, event, claim, scope),
      pushEvent: (taskId, e) => this.pushEvent(taskId, e),
      onTaskEvent: (taskId, event) => this.ports.onTaskEvent?.(taskId, event),
      pushTask: (taskId) => this.pushTask(taskId),
      askPermission: (taskId, req, scope) => this.askPermission(taskId, req, scope),
      // M3/M4 可见性与后台静默裁决：观测信号、三相等待投影、唯一 MonitorManager 裁决与回合清扫统一经 BackgroundTaskObserver 收口
      onMonitorSignal: (taskId, signal, claim, stamp) => this.backgroundObserver.onMonitorSignal(taskId, signal, claim, stamp),
      onBackgroundWait: (taskId, wait, claim, stamp) => this.backgroundObserver.onAdapterBackgroundWait(taskId, wait, claim, stamp),
      onBackgroundWaitStart: (taskId, request, claim, stamp) => this.backgroundObserver.onBackgroundWaitStart(taskId, request, claim, stamp),
      onTurnEndCleanup: (taskId, claim) => this.backgroundObserver.onTurnEnd(taskId, claim),
      // 只读探针（取消/关机编排态）
      isCancelling: (taskId) => this.cancellationDrains.has(taskId),
      isShuttingDown: () => this.shuttingDown,
      // 事件批登记（批次 3a EventPump 窄面：revoke=dispose+摘账，forget=仅摘账）
      register: (batcher, taskId) => this.eventPump.register(batcher, taskId),
      revoke: (batcher) => this.eventPump.revoke(batcher),
      forget: (batcher) => this.eventPump.forget(batcher),
      runtimeStatus: this.runtimeStatus
    })
    // 执行内核先于一切编排组件装配：端口回调引用 runner 编排面（惰性调用，构造期不触发）
    this.kernel = new ExecutionKernel({
      // 观察端口原样转交（内核侧已保证缺省零开销、异常不外传）；M6 注入宿主唯一 MonitorManager 接管 turn / tool-call 裁决权
      monitorSignal: ports.monitorSignal,
      monitorManager: this.monitorManager,
      backgroundWaitHandoverState: (taskId, runId) => this.backgroundObserver.backgroundWaitHandoverState(taskId, runId),
      onTurnMonitorEnd: (taskId, end, snapshot, claim) => {
        if (this.monitorManager.modeFor('turn') !== 'enforce') return
        const text = end.exit === 'idle-expired'
          ? '回合空转预算已到期，已停止当前回合'
          : end.exit === 'capped'
            ? '回合达到总时长上限，已停止当前回合'
            : end.reasonCode === 'superseded'
              ? '当前回合已被新追问取代'
              : end.reasonCode === 'user-stop'
                ? '当前回合已由用户主动停止'
                : '当前回合等待已结束'
        const event = projectMonitorSnapshotToEvent(snapshot, 'ended', text, { wallNow: end.atWall })
        const expected: TaskExpectation = claim
          ? { runId: claim.runId, executionOwner: claim.owner }
          : {}
        this.emitHostMonitorEvent(taskId, event, expected)
      },
      matches: (taskId, expected) => this.store.matches(taskId, expected),
      status: (taskId) => this.store.get(taskId)?.status,
      taskSnapshot: (taskId) => {
        const task = this.store.get(taskId)
        return task ? { status: task.status, runId: task.runId, executionOwner: task.executionOwner } : undefined
      },
      turnBudgetMs: (taskId) => this.turnBudgetMs(taskId),
      toolGraceEnabled: (taskId) => this.store.get(taskId)?.backend !== 'dsh',
      onToolGrace: (taskId, budget) => this.note(taskId, `工具仍在执行，空闲等待已延长至 ${Math.round(budget / 60000)} 分钟`),
      onSessionInstalled: (taskId) => this.pushTask(taskId),
      purgeTaskWorkflowState: (taskId, scope) => this.purgeTaskWorkflowState(taskId, scope),
      drainEvents: (taskId, timeoutMs) => this.eventPump.close(taskId, timeoutMs),
      // 回合事件组装（批次 3b 起由 turn-events 工厂提供；台账登记收口在 3a 的 EventPump）
      composeTurnEvents: this.turnEvents,
      retainRetiredSession: (key, entry) => this.termination.parkRetiredSession(key, entry),
      registerOrphanLaunchCleanup: (key, action) => this.executor.registerCleanup(key, action)
    })
    // 终止协调（批次 5）在内核之后装配：端口回调引用内核原语与 runner 编排面（惰性调用，
    // 构造期不触发）；activeRuns/activeTurns 只读快照每次调用现取（§6.5），不长期持有引用
    this.termination = new TerminationCoordinator({
      // 持久层窄探针/条件写
      taskOf: (taskId) => this.store.get(taskId),
      matches: (taskId, expected) => this.store.matches(taskId, expected),
      updateIf: (taskId, expected, patch) => this.store.updateIf(taskId, expected, patch),
      childTasks: (parentTaskId) => this.store.list().filter((task) => task.parentTaskId === parentTaskId),
      // 内核原语（身份/会话/释放台账）
      claimOf: (taskId) => this.kernel.claimOf(taskId),
      isCurrentRun: (claim) => this.kernel.isCurrentRun(claim),
      sessionOf: (taskId) => this.kernel.sessionOf(taskId),
      workdirOf: (taskId) => this.kernel.workdirOf(taskId),
      launchHandleOf: (taskId) => this.kernel.launchHandleOf(taskId),
      hasRetryTimer: (taskId) => this.kernel.hasRetryTimer(taskId),
      lastClaimOf: (session) => this.kernel.routerOf(session)?.lastClaim,
      dropSessionIfCurrent: (taskId, session) => this.kernel.dropSessionIfCurrent(taskId, session),
      retireSession: (session) => this.kernel.retireSession(session),
      sweepTaskExecutionState: (taskId, o) => {
        const prevRunId = o.claim ? (this.kernel.claimOf(taskId)?.runId ?? this.store.get(taskId)?.runId) : undefined
        this.kernel.sweepTaskExecutionState(taskId, o)
        if (prevRunId) this.claimWaiters.notify(prevRunId)
      },
      trackSessionRelease: (session, workdir, release) => this.kernel.trackSessionRelease(session, workdir, release),
      hasSessionReleaseClaimedBy: (taskId, runId, owner) => this.kernel.hasSessionReleaseClaimedBy(taskId, runId, owner),
      sessionReleasesForTask: (taskId) => this.kernel.sessionReleasesForTask(taskId),
      dropSessionRelease: (session) => this.kernel.dropSessionRelease(session),
      // runner 编排回调（业务裁决留在 runner）
      pushTask: (taskId) => this.pushTask(taskId),
      drainEvents: (taskId, timeoutMs) => this.eventPump.close(taskId, timeoutMs),
      runUnderCancellationDrain: async (taskId, body) => {
        this.cancellationDrains.set(taskId, (this.cancellationDrains.get(taskId) ?? 0) + 1)
        try {
          return await body()
        } finally {
          const remaining = (this.cancellationDrains.get(taskId) ?? 1) - 1
          if (remaining) this.cancellationDrains.set(taskId, remaining)
          else this.cancellationDrains.delete(taskId)
        }
      },
      drainLateSessions: (key) => this.executor.drain(key),
      settleTask: (taskId, outcome, context) => this.pipeline.settle(taskId, outcome, context),
      getActiveExecutions: (taskId) => ({ run: this.activeRunsMap.get(taskId), turn: this.activeTurns.get(taskId) }),
      terminationTimeoutMs: () => this.opts().terminationTimeoutMs
    })
    // 派单账本与宿主上下文先于建单器装配（建单器构造时即取记账端口）；晚于此处才赋值的状态一律经函数现取
    this.dispatchTelemetry = new DispatchTelemetry({
      store: this.store,
      runScope: (taskId, runId) => this.runScopes.of(taskId, runId),
      peekRunScope: (runId) => this.runScopes.peek(runId),
      taskScope: (taskId) => this.taskScopes.of(taskId),
      peekTaskScope: (taskId) => this.taskScopes.peek(taskId),
      taintDispatch: (leaderTaskId, dispatchId, reason) => this.dispatchRecovery.state.taint(leaderTaskId, dispatchId, reason),
      isDispatchIdentityExempt: (task) => this.isDispatchIdentityExempt(task),
      isLeaderCapable: (task, backend) => this.isLeaderCapable(task, backend),
      backendOf: (backendId) => this.backends.get(backendId),
      emitTaskUpdated: (task) => this.emitTaskUpdated(task)
    })
    this.hostContext = new HostContext({
      store: this.store,
      opts: () => this.opts(),
      peekTaskScope: (taskId) => this.taskScopes.peek(taskId),
      team: () => this.getTeam?.() ?? [],
      backendOf: (backendId) => this.backends.get(backendId),
      backendIds: () => this.backends.keys(),
      borrowService: () => this.borrowService,
      hasConsultService: () => !!this.consultService,
      hasInnerCouncil: () => !!this.innerCouncil,
      hasTeamEvolution: () => !!this.teamEvolution,
      hasFamilyNotesPort: () => !!this.familyNotesPort,
      hasSharedDir: () => !!this.getSharedDir,
      sharedDir: () => this.getSharedDir?.(),
      meetings: () => this.getMeetingsLookup?.(),
      hasConsultHandler: () => !!this.onConsult,
      hasInvestigateHandler: () => !!this.onInvestigate,
      resolveDelegationTransport: (backend) => this.resolveDelegationTransport(backend),
      resolveSystemPromptMode: (backend) => this.resolveSystemPromptMode(backend),
      resolveSessionCollabProtocol: (taskId, mode) => this.resolveSessionCollabProtocol(taskId, mode),
      currentDelegateRounds: (taskId) => this.currentDelegateRounds(taskId),
      note: (taskId, text, expected) => this.note(taskId, text, expected)
    })

    // 委派建单器（批次 4b）在内核之后装配：端口回调引用 runner 编排面与台账（惰性调用，
    // 构造期不触发）；taskCreator 惰性读取——attachTaskCreator 在构造之后才挂接
    this.childSpawner = new ChildSpawner({
      // 持久层窄面（六个单动作）：只读探针/条件写/全量清单/standalone 直建/工作树清扫留痕
      store: {
        get: (taskId) => this.store.get(taskId),
        matches: (taskId, expected) => this.store.matches(taskId, expected),
        updateIf: (taskId, expected, patch) => this.store.updateIf(taskId, expected, patch),
        list: () => this.store.list(),
        create: (input) => this.store.create(input),
        noteWorktreeCleanupFailure: (repoDir, failure) => this.store.noteWorktreeCleanupFailure(repoDir, failure)
      },
      claimForRun: (taskId, runId) => this.claimForRun(taskId, runId),
      enforceMeetingGuard: (task) => this.enforceMeetingGuard(task),
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      pushTask: (taskId) => this.pushTask(taskId),
      enqueue: (task) => this.enqueue(task),
      getTeam: () => this.getTeam?.() ?? [],
      getExtraSubordinates: (task, me, baseSubs) => {
        if (!this.borrowService || task.parentTaskId || task.council || task.consult || task.borrow?.mode === 'readonly' || isOfficeTask(task)) return []
        const familyId = this.resolveTaskFamilyMeta(task).familyId
        const issueMembers = this.borrowService.listIssueMembers(familyId, me?.id)
        if (!issueMembers.length) return []
        const merged = mergeIssueBorrowedSubordinates(baseSubs, this.getTeam?.() ?? [], issueMembers, {
          availableBackends: new Set(this.backends.keys())
        })
        const baseIds = new Set(baseSubs.map((s) => s.id))
        return merged.filter((s) => !baseIds.has(s.id))
      },
      opts: () => ({
        delegateMaxDepth: this.opts().delegateMaxDepth,
        delegateMaxTotalRounds: this.opts().delegateMaxTotalRounds,
        consultEnabled: resolveConsultMode({ consultMode: this.opts().consultMode, consultEnabled: this.opts().consultEnabled }) !== 'off'
      }),
      taskCreator: () => this.taskCreator,
      // 变异红测红1/红5 的「旧代码直接撤销」经 spawner 的 this.cancel 触达此端口
      cancel: (childId) => this.cancel(childId),
      ancestorBudget: (taskId) => ancestorBudget(this.store, taskId),
      ledger: this.delegateLedger,
      monitorManager: this.monitorManager,
      emitHostMonitorEvent: (taskId, event, expected) => this.emitHostMonitorEvent(taskId, event, expected),
      onInvestigationRound: (taskId, claim) => this.recordInvestigationRound(taskId, claim),
      dispatchTelemetry: this.createDispatchTelemetryPort(),
      reserveWriteScope: (input) => this.writeScopes.reserve(input),
      releaseWriteScope: (input) => this.writeScopes.release(input),
      reconcileOwnershipDispatch: (input) => this.dispatchRecovery.reconcileOwnershipDispatch(input)
    })
    this.runScopes = new RunScopes((taskId, runId) => this.store.matches(taskId, { status: 'running', runId }))
    this.taskScopes = new TaskScopes((taskId) => this.store.get(taskId) !== undefined)
    this.writeScopes = new WriteScopeReservations({
      store: this.store,
      batchIdFor: (leaderTaskId, runId) => this.resolveBatchForAccept(leaderTaskId, runId).batchId
    })
    this.dispatchRecovery = new DispatchRecovery({
      store: this.store,
      claimWaiters: this.claimWaiters,
      isShuttingDown: () => this.shuttingDown,
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      claimForRun: (taskId, runId) => this.claimForRun(taskId, runId),
      isDispatchIdentityExempt: (task) => this.isDispatchIdentityExempt(task),
      isMcpLeader: (task, backend) => this.isMcpLeader(task, backend),
      isChildTerminalSettled: (child) => this.isChildTerminalSettled(child),
      hasPendingRetry: (taskId) => this.hasPendingRetry(taskId),
      autoRetryFromRunId: (taskId) => this.taskScopes.peek(taskId)?.autoRetryFromRunId,
      mutateLedger: (taskId, spanId, reducer, opts) => this.mutateDispatchLedgerBestEffort(taskId, spanId, reducer, opts),
      recordRecoveredSpawn: (taskId, input) => this.delegateLedger.recordRecoveredSpawn(taskId, input),
      inFlightSpawn: (dispatchId) => this.childSpawner.getInFlightSpawnByDispatchId(dispatchId),
      emitTaskUpdated: (task) => this.emitTaskUpdated(task),
      note: (taskId, text, expected) => this.note(taskId, text, expected)
    })
    this.requestSpans = new RequestSpans({
      store: this.store,
      recovery: this.dispatchRecovery.state,
      isExempt: (task) => this.isDispatchIdentityExempt(task),
      isLeaderCapable: (task, backend) => this.isLeaderCapable(task, backend),
      isMcpLeaderForCollabSpan: (task, backend) => this.isMcpLeaderForCollabSpan(task, backend),
      isChildTerminalSettled: (child) => this.isChildTerminalSettled(child),
      isBorrowDone: (borrowId) => this.borrowService?.get(borrowId)?.status === 'done',
      mutateLedger: (taskId, spanId, reducer, opts) => this.mutateDispatchLedgerBestEffort(taskId, spanId, reducer, opts)
    })
    this.permissionBroker = new PermissionBroker((taskId, request) => {
      send('task:permission', { taskId, request })
    }, () => this.opts().permissionTimeoutMs ?? 5 * 60 * 1000, (taskId) => this.workVersion(taskId),
      (id, req, decision) => recordRelayPermission(store, id, req, decision, key => this.pushTask(key)),
      (taskId) => {
        const task = store.get(taskId)
        if (task) this.notify(task, '等待权限审批', '请打开任务查看请求并选择允许或拒绝。')
      })
    this.finalizer = new TaskFinalizer(store, (taskId) => this.pushTask(taskId), undefined, (taskId, outcome) => {
      void this.pipeline.settle(taskId, outcome, { actor: 'runner' })
    }, (taskId, phase, expected) => {
      const current = this.store.get(taskId)
      if (!current || (expected && !this.store.matches(taskId, expected))) return
      this.runtimeStatus.setPhase(taskId, phase, { runId: current.runId, detail: '生成 Git 快照与聚合用量' })
    })
    // Issue 管线：状态/准入/在途/终点的单点裁决。既有在途 Map 以只读源接入（迁移期
    // 兼容，语义零变化）；新机制的在途操作一律走管线账本，不再自建 Map 挂进 isIdle。
    this.pipeline = new IssuePipeline<Task>({
      probe: { list: () => this.store.list(), get: (id) => this.store.get(id) },
      sources: [
        { label: 'launchHandles', size: () => this.kernel.launchCount() },
        { label: 'eventBatchers', size: () => this.eventPump.size },
        { label: 'terminationTargets', size: () => this.termination.targetCount },
        { label: 'executorCleanups', size: () => (this.executor.isIdle() ? 0 : 1) },
        { label: 'monitors', size: () => this.monitorManager.activeOwnerCount() }
      ]
    })
    this.pipeline
      .registerVariant({ id: 'meeting-member', match: (task) => !!task.meetingId && task.meetingTaskRole !== 'container' })
      .registerVariant({ id: 'meeting-container', match: (task) => task.meetingTaskRole === 'container' })
      .registerVariant({ id: 'relay', match: (task) => task.trigger === 'handoff' })
      .registerVariant({ id: 'delegate-child', match: (task) => !!task.parentTaskId })
    this.flowEngine = new FlowEngine((key) => this.pipeline.begin(key), (key) => this.pipeline.end(key))
    this.pipeline.addAdmitGuard((task) => {
      const guard = this.meetingGuard
      return !guard || guard(task)
    })
    // 级联取消迁入统一终点处理：取消源的收尾钩子里停掉运行中/排队的子任务
    // （原 cancel() 内联语义；P-2 superseded 时按被取消 Run 的有效 owner 筛选并跳过受保护 MCP 单；
    // user-stop 照旧全取消，含已收编单；terminateTask 自带的全量子任务终止不受影响）
    this.pipeline.addSettleHook((task, outcome, context) => {
      if (context.source !== 'cancel' || outcome !== 'cancelled' || stopManagedByCommand(this.store.list(), task.id)) return
      const isSuperseded = context.cancelDisposition === 'superseded'
      const cancelledRunId = context.runId
      for (const child of this.store.list().filter((t) =>
        t.parentTaskId === task.id && (t.status === 'running' || t.status === 'queued' || (t.status === 'failed' && this.hasPendingRetry(t.id)))
      )) {
        if (isSuperseded) {
          const childOwner = effectiveDelegateOwner(child)
          if (cancelledRunId && childOwner && childOwner !== cancelledRunId) continue
          if (this.dispatchRecovery.isChildProtectedForLeader(task.id, child)) {
            this.note(task.id, `新追问取代当前回合：保留受保护的 MCP 子单「${child.title}」待新回合收编`)
            continue
          }
        }
        void this.cancel(child.id)
      }
    })
    this.pendingFollowUps = new PendingFollowUps({
      store: this.store,
      taskScopes: this.taskScopes,
      pipeline: this.pipeline,
      isShuttingDown: () => this.shuttingDown,
      pushTask: (taskId) => this.pushTask(taskId),
      note: (taskId, text) => this.note(taskId, text),
      enforceMeetingGuard: (task) => this.enforceMeetingGuard(task),
      backendOf: (backendId) => this.backends.get(backendId),
      liveSessionId: (taskId) => this.kernel.sessionOf(taskId)?.sessionId,
      activeRunOf: (taskId) => this.activeRunsMap.get(taskId),
      activeTurnOf: (taskId) => this.activeTurns.get(taskId),
      followUp: (taskId, content, opts) => this.followUp(taskId, content, opts),
      followUpInternal: (taskId, content, opts, internalOpts) => this.followUpInternal(taskId, content, opts, internalOpts),
      cancel: (taskId, note) => this.cancel(taskId, note)
    })
    // 待发送队列 FIFO 自动派发：仅任务真正完成（done）时触发；failed/cancelled 保留队列
    // 供用户手动处置（守卫细则见 maybeSchedulePendingFollowUpDrain）
    this.pipeline.addSettleHook((task, outcome) => {
      if (outcome !== 'done') return
      this.maybeSchedulePendingFollowUpDrain(task.id)
    })
    // 终态兜底安全网：任何漏清的启动句柄在任务收尾时按运行归属再核对一次——
    // 归属已换手/不可考的句柄直接摘账，结构性杜绝 isIdle() 永久 false 堵死热更。
    this.pipeline.addSettleHook((task) => {
      this.kernel.dropLaunchHandleIfStale(task.id)
    })
    this.scheduler = new Scheduler(
      () => {
        if (this.shuttingDown) return []
        const tasks = this.store.list()
        const transferred = transferredWorkerIds(tasks)
        return tasks.filter((task) => !transferred.has(task.id) && this.meetingGuardAllows(task))
      },
      () => ({ concurrency: this.opts().concurrency, workerConcurrency: this.opts().workerConcurrency }),
      (taskId) => this.trackMap(this.activeRunsMap, taskId, this.run(taskId).catch((error) => {
        console.error('[Scheduler] Task launch failed', error)
      })),
      (agentId) => this.getTeam?.().find((agent) => agent.id === agentId)?.maxConcurrentTasks,
      isMemoryTight
    )
    // 协作执行模块：端口按需现取，attach* 晚于构造注入的服务与处理器一律调用时读取
    this.investigationTracking = new InvestigationTracking({
      store: this.store,
      taskScopes: this.taskScopes,
      runScopes: this.runScopes,
      monitorManager: this.monitorManager,
      hasPendingRetry: (taskId) => this.hasPendingRetry(taskId)
    })
    const waitPorts = {
      runtimeStatus: this.runtimeStatus,
      suspendForWait: (taskId: string, claim: RunClaim, info: { reason: TaskSuspendedReason; waitingCount?: number; targetId?: string; detail?: string }) => this.suspendForWait(taskId, claim, info),
      resumeFromWait: (taskId: string, claim: RunClaim) => this.resumeFromWait(taskId, claim)
    }
    const feedbackPorts = {
      ensureRunFeedbackState: (claim: RunClaim) => this.ensureRunFeedbackState(claim),
      createFeedbackPipeline: (taskId: string, session: BackendSession, claim: RunClaim) => this.createFeedbackPipeline(taskId, session, claim)
    }
    this.investigateBatch = new InvestigateBatch({
      store: this.store,
      taskScopes: this.taskScopes,
      monitorManager: this.monitorManager,
      childSpawner: this.childSpawner,
      claimOf: (taskId) => this.kernel.claimOf(taskId),
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      ...waitPorts,
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      spawnInvestigateChild: (taskId, call) => this.spawnInvestigateChild(taskId, call),
      isInvestigationSettled: (task) => this.isInvestigationSettled(task),
      childVersionExpectation: (snap) => this.childVersionExpectation(snap),
      isDispatchIdentityExempt: (task) => this.isDispatchIdentityExempt(task),
      backendOf: (backendId) => this.backends.get(backendId),
      isLeaderCapable: (task, backend) => this.isLeaderCapable(task, backend),
      ensureSpanProjectionIfCurrent: (ledger, task, spanId, opts) => this.ensureSpanProjectionIfCurrent(ledger, task, spanId, opts),
      mutateDispatchLedgerBestEffort: (taskId, spanId, reducer, opts) => this.mutateDispatchLedgerBestEffort(taskId, spanId, reducer, opts)
    })
    this.investigateTurn = new InvestigateTurn({
      store: this.store,
      taskScopes: this.taskScopes,
      monitorManager: this.monitorManager,
      mcpServer: this.mcpServer,
      runtimeStatus: this.runtimeStatus,
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      ...feedbackPorts,
      currentBatchWait: () => this.onInvestigate ? this.investigateBatch.batchWaitOf(this.onInvestigate) : undefined,
      runInvestigateBatch: (taskId, calls, depth, wait, wake) => this.investigateBatch.runInvestigateBatch(taskId, calls, depth, wait, wake),
      investigate: (input) => this.onInvestigate?.(input),
      isChildTerminalSettled: (child) => this.isChildTerminalSettled(child),
      supportsLateInvestigationDelivery: (task) => this.investigationTracking.supportsLateInvestigationDelivery(task),
      markChildReportDelivered: (childId, runId, expected) => this.markChildReportDelivered(childId, runId, expected),
      emitFeedbackBoundary: (taskId, channel, text, expected, feedbackId) => this.emitFeedbackBoundary(taskId, channel, text, expected, feedbackId)
    })
    this.consultTurn = new ConsultTurn({
      store: this.store,
      mcpServer: this.mcpServer,
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      ...waitPorts,
      ...feedbackPorts,
      opts: () => this.opts(),
      consultService: () => this.consultService,
      consult: (input) => this.onConsult?.(input)
    })
    this.councilTurn = new CouncilTurn({
      store: this.store,
      mcpServer: this.mcpServer,
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      ...waitPorts,
      ...feedbackPorts,
      innerCouncil: () => this.innerCouncil,
      team: () => this.getTeam?.() ?? [],
      backendOf: (backendId) => this.backends.get(backendId),
      resolveHostContext: (task, backend) => this.resolveHostContext(task, backend)
    })
    this.borrowTurn = new BorrowTurn({
      store: this.store,
      taskScopes: this.taskScopes,
      childSpawner: this.childSpawner,
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      ...waitPorts,
      ...feedbackPorts,
      borrowService: () => this.borrowService,
      opts: () => this.opts(),
      resolveTaskFamilyMeta: (task) => this.resolveTaskFamilyMeta(task),
      emitProtocolAction: (taskId, action, text, expected) => this.emitProtocolAction(taskId, action, text, expected),
      registerExternalSpawn: (taskId, call, child, expected) => this.registerExternalSpawn(taskId, call, child, expected),
      hasPendingRetry: (taskId) => this.hasPendingRetry(taskId),
      getOrCreateMergeTracker: (taskId, runId) => this.getOrCreateMergeTracker(taskId, runId),
      autoMergePorts: () => this.autoMergePorts()
    })
    this.handoffPorts = {
      store: this.store,
      mcpServer: this.mcpServer,
      relayBusy: (id) => this.permissionBroker.pendingFor(id).length > 0 || this.hasPendingRetry(id),
      pushEvent: (taskId, e) => this.pushEvent(taskId, e),
      continueWith: (input) => this.onContinue?.(input),
      invalidateRecoveryTicket: (taskId) => this.invalidateRecoveryTicket(taskId)
    }
    this.relayConclusionPorts = {
      relayBusy: this.handoffPorts.relayBusy,
      store: this.store,
      mcpServer: this.mcpServer,
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      emitProtocolAction: (taskId, action, text, expected) => this.emitProtocolAction(taskId, action, text, expected)
    }
    this.completeTurnPorts = {
      relayBusy: this.handoffPorts.relayBusy,
      delegation: {
        store: this.store,
        runner: this,
        mcpServer: this.mcpServer,
        monitorManager: this.monitorManager,
        taskScopes: this.taskScopes,
        delegateLedger: this.delegateLedger,
        dispatchRecovery: this.dispatchRecovery,
        opts: () => this.opts(),
        team: () => this.getTeam?.() ?? [],
        backendIds: () => this.backends.keys(),
        borrowService: () => this.borrowService,
        resolveTaskFamilyMeta: (task) => this.resolveTaskFamilyMeta(task),
        hasFamilyNotesPort: () => !!this.familyNotesPort,
        familyNotePermission: (task) => this.familyNotePermission(task),
        getOrCreateMergeTracker: (taskId, runId) => this.getOrCreateMergeTracker(taskId, runId),
        autoMergePorts: () => this.autoMergePorts(),
        isCurrentRun: (claim) => this.isCurrentRun(claim),
        pushTask: (taskId) => this.pushTask(taskId),
        pushEvent: (taskId, e) => this.pushEvent(taskId, e),
        suspendForWait: (taskId, claim, info) => this.suspendForWait(taskId, claim, info),
        resumeFromWait: (taskId, claim) => this.resumeFromWait(taskId, claim),
        emitHostMonitorEvent: (taskId, event, expected) => this.emitHostMonitorEvent(taskId, event, expected),
        childReviewPorts: (taskId, runId, expected) => this.childReviewPorts(taskId, runId, expected),
        addIssueComment: (issueId, text) => this.addIssueComment(issueId, text),
        sendChildSummaryTurn: (childId, content) => this.sendChildSummaryTurn(childId, content),
        childFollowUpGate: (child) => this.childFollowUpGate(child),
        resolveSessionCollabProtocol: (taskId, mode) => this.resolveSessionCollabProtocol(taskId, mode),
        persistFeedbackCopy: (input) => this.persistFeedbackCopy(input),
        peekFamilyNotesDelta: (taskId) => this.peekFamilyNotesDelta(taskId),
        commitFamilyNotesVersion: (taskId, version) => this.commitFamilyNotesVersion(taskId, version)
      },
      promptActions: {
        mcpServer: this.mcpServer,
        hasInvestigate: () => !!this.onInvestigate,
        note: (taskId, text, expected) => this.note(taskId, text, expected)
      },
      channels: {
        opts: () => this.opts(),
        minConsultRounds: MAX_CONSULT_ROUNDS,
        hasConsultService: () => !!this.consultService,
        isCurrentRun: (claim) => this.isCurrentRun(claim),
        note: (taskId, text, expected) => this.note(taskId, text, expected),
        executeInvestigateCalls: (taskId, session, calls, depth, claim, wake) => this.executeInvestigateCalls(taskId, session, calls, depth, claim, wake),
        executeBorrowCalls: (taskId, session, calls, claim, canRouteEdit) => this.executeBorrowCalls(taskId, session, calls, claim, canRouteEdit),
        executeConsultCalls: (taskId, session, calls, mode, depth, claim) => this.executeConsultCalls(taskId, session, calls, mode, depth, claim),
        resolvePendingCouncilsTurn: (taskId, session, claim) => this.resolvePendingCouncilsTurn(taskId, session, claim)
      },
      store: this.store,
      runScopes: this.runScopes,
      mcpServer: this.mcpServer,
      runtimeStatus: this.runtimeStatus,
      opts: () => this.opts(),
      hasInnerCouncil: () => !!this.innerCouncil,
      hasBorrowService: () => !!this.borrowService,
      hasInvestigate: () => !!this.onInvestigate,
      hasConsult: () => !!(this.consultService || this.onConsult),
      ensureRunFeedbackState: (claim) => this.ensureRunFeedbackState(claim),
      isCurrentRun: (claim) => this.isCurrentRun(claim),
      note: (taskId, text, expected) => this.note(taskId, text, expected),
      suspendDelegateSpawns: (taskId) => this.suspendDelegateSpawns(taskId),
      sendTurn: (taskId, session, content, claim) => this.sendTurn(taskId, session, content, claim),
      syncTaskRoundsUsed: (taskId, claim) => this.syncTaskRoundsUsed(taskId, claim),
      handleContinue: (taskId, task, scanTexts, finalText, claim, relayRequested) => this.handleContinue(taskId, task, scanTexts, finalText, claim, relayRequested),
      settleRelayConclusion: (taskId, task, handedOff, scanTexts, finalText, claim) => this.settleRelayConclusion(taskId, task, handedOff, scanTexts, finalText, claim),
      beginClosingRunFeedbackState: (taskId, claim) => this.beginClosingRunFeedbackState(taskId, claim),
      finalizeDone: (taskId, directResult, claim) => this.finalizeDone(taskId, directResult, claim)
    }
    this.pendingFollowUps.reconcileAfterRestart()
  }

  // 冻结面（§3 第 3 条）：smoke 直读的「私有」字段——smoke-lifecycle.mjs:272/316/321/360/363
  // 直读 turnWatchdogs/turnLifecycles，smoke-issue-pipeline 直读/写入 sessions/claims，
  // smoke-hot-transaction 直读 launchHandles.size 与 eventBatchers.size，smoke-event-pipeline
  // 直读/迭代 eventBatchers，smoke-meeting-termination 直读 turnWatchdogs/sessions。
  // 状态外移后保留同名 getter 返回所有者持有的同一活 Map 引用（不是拷贝、不是快照）；
  // runner 内部代码不得经此读写，一律走所有者模块的窄方法。
  get sessions() { return this.kernel.sessions }
  get claims() { return this.kernel.claims }
  get launchHandles() { return this.kernel.launchHandles }
  get turnWatchdogs() { return this.kernel.turnWatchdogs }
  get turnLifecycles() { return this.kernel.turnLifecycles }
  /** 台账已迁 EventPump（批次 3a）：smoke-event-pipeline.mjs:342-357 与
   *  smoke-hot-transaction.mjs:365/463 直读，getter 返回其活 Map 引用。 */
  get eventBatchers() { return this.eventPump.batches }
  /** 冻结面（批次 5）：smoke-meeting-termination.mjs:347 写入 activeRuns.set(...) 造在途
   *  假状态、:396/400 与 smoke-continue.mjs:375 直读 retiredProviderSessions——两个 getter
   *  都返回同一活 Map 引用（可写），不是拷贝/快照（§3 第 3 条）。retiredProviderSessions
   *  的所有权已随终止协调迁入 execution/termination.ts，activeRuns 留在 runner。 */
  get retiredProviderSessions() { return this.termination.retiredSessions }
  get activeRuns() { return this.activeRunsMap }

  pushTask(taskId: string) {
    const task = this.store.get(taskId)
    if (!task) return
    this.permissionBroker.refreshPending((id) => permissionDependsOn(id, taskId, (key) => this.store.get(key)))
    // Keep the in-memory gate aligned with the durable compatibility record;
    // this makes terminal transitions visible before any late callback arrives.
    this.lifecycle(taskId).setStatus(task.status)
    // Follow-up turns have no scheduler slot to release. Wake after terminal
    // writes, even if projection fails; defer until retry/cancel bookkeeping ends.
    if ((task.status === 'done' || task.status === 'failed' || task.status === 'cancelled')
      && this.store.list().some((next) => next.continuesFrom === taskId && next.status === 'queued' && !next.parked)) {
      queueMicrotask(() => this.scheduler.enqueue())
    }
    // Keep projections in step with every runner lifecycle transition before
    // notifying renderer consumers. The callback is optional for CLI/smoke use.
    if (task.borrow?.mode === 'edit' && (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled')) {
      const rec = this.borrowService?.get(task.borrow.borrowId)
      if (rec && rec.status === 'running') {
        this.borrowService?.markEditRecordSettled(task.borrow.borrowId, task.status, {
          ...(task.result ? { response: task.result } : {}),
          ...(task.error ? { error: task.error } : {})
        })
      }
    }
    if (task.status === 'done' || task.status === 'cancelled' || (task.status === 'failed' && !this.hasPendingRetry(task.id))) {
      this.runtimeStatus.clear(task.id)
    }
    this.onTaskChanged?.(task)
    this.ports.send('task:updated', this.hydrateTask(task))
  }
  /** 纯派单账变更的窄推送（只发 task:updated，不刷新权限版本、不唤醒接力调度、不结算借调、不触发 onTaskChanged） */
  private emitTaskUpdated(task: Task) {
    this.ports.send('task:updated', this.hydrateTask(task))
  }
  hydrateTask(task: Task): Task {
    return stampRuntime(hydrateTaskWithRuntimeStatus(task, this.runtimeStatus, { hasPendingRetry: (id) => this.hasPendingRetry(id) }))
  }
  getRuntimeDiagnostics(taskId: string): TaskRuntimeDiagnostics | null {
    return collectTaskRuntimeDiagnostics({
      taskId, tracker: this.runtimeStatus, getTask: (id) => this.store.get(id), listTasks: () => this.store.list(),
      activeFlows: () => this.flowEngine.activeFlows(), ledgerEntries: () => this.pipeline.ledgerEntries(),
      hasSession: (id) => Boolean(this.kernel.sessionOf(id)), hasLaunchHandle: (id) => this.kernel.launchHandles.has(id),
      hasPendingRetry: (id) => this.hasPendingRetry(id), pendingPermissionCount: (id) => this.permissionBroker.pendingFor(id).length,
      watchdogSnapshot: (id) => this.kernel.watchdogSnapshot(id), monitorsForTask: (id) => this.monitorManager.findByIdentity({ taskId: id })
    })
  }
  /** 办公室会话、会议会话及其下属子单一律不盖调度跨度戳、不建派单账 */
  private isDispatchIdentityExempt(task: Task): boolean {
    if (isOfficeTask(task) || task.meetingId) return true
    if (task.parentTaskId) {
      const parent = this.store.get(task.parentTaskId)
      if (parent && (isOfficeTask(parent) || parent.meetingId)) return true
    }
    return false
  }
  /** 与 P-0 A1 锚点同一口径：此刻本任务是领队且名下有可派队员 */
  private isLeaderCapable(task: Task, backend: AgentBackend | undefined): boolean {
    if (!backend || this.isDispatchIdentityExempt(task)) return false
    const host = this.resolveHostContext(task, backend)
    if (host.office || host.isCouncil || host.isConsult || host.isInvestigation) return false
    return host.roleKind === 'leader' && host.subs.length > 0
  }
  private ensureSpanProjectionIfCurrent(
    ledger: DispatchLedger | undefined,
    task: Task,
    spanId: string,
    opts: { runId?: string; leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedger | undefined {
    return this.dispatchTelemetry.ensureSpanProjectionIfCurrent(ledger, task, spanId, opts)
  }
  private mutateDispatchLedgerBestEffort(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts: { notify?: boolean; expected?: TaskExpectation; leaderCapable?: boolean; exempt?: boolean; runId?: string; retryOriginalOnFailure?: boolean } = {}
  ): DispatchLedgerMutationResult {
    return this.dispatchTelemetry.mutateDispatchLedgerBestEffort(taskId, spanId, reducer, opts)
  }
  private resolveBatchForAccept(taskId: string, originRunId: string): { batchId: string; originTurnId?: string } {
    return this.dispatchTelemetry.resolveBatchForAccept(taskId, originRunId)
  }
  /** 运行结束的唯一释放点：正常收尾、启动失败、中途让位都走这里。全部按 runId 限定，不影响已接手的新运行。
   *  收编结果与已消费票据不在此清：失败路径要先据此签发下一跳票据（见 DispatchRecovery.settleFailedRun）。 */
  private endRun(taskId: string, runId: string, opts?: { abortFeedback?: boolean }) {
    this.runScopes.release(runId)
    this.writeScopes.endRun(taskId, runId)
    this.dispatchRecovery.state.endRun(taskId, runId)
    this.claimWaiters.notify(runId)
    this.dispatchRecovery.releaseReservedRecoveryTicket(taskId, runId)
    this.childSpawner.clearAcceptSnapshotsForTask(taskId, runId)
    this.mcpServer.deactivateRun(taskId, runId)
    this.closeRunFeedbackState(taskId, runId, opts?.abortFeedback)
  }
  private createDispatchTelemetryPort(): DispatchTelemetryPort {
    return this.dispatchTelemetry.createDispatchTelemetryPort()
  }
  private recordChildDispatchAttempt(
    child: Task,
    childRunId: string,
    entry: 'run' | 'followup',
    opts: { isAutoRetry?: boolean; followUpOrigin?: 'user' } = {}
  ): void {
    this.dispatchTelemetry.recordChildDispatchAttempt(child, childRunId, entry, opts)
  }

  /** 只读观测口（供测试与诊断核对任务级内存污点在旧 Run 清扫后仍保留） */
  hasDispatchTaint(leaderTaskId: string, dispatchId: string): boolean {
    return this.dispatchRecovery.state.taintOf(leaderTaskId, dispatchId) !== undefined
  }

  /** 只读观测口（供测试核对恢复交接票据三态流转） */
  peekRecoveryTicket(taskId: string): RecoveryHandoffTicket | undefined {
    return this.dispatchRecovery.peekRecoveryTicket(taskId)
  }

  /** B1 只读协作协议会话级采样与复用：新会话采样一次，rebind 复用不刷新 */
  private resolveSessionCollabProtocol(taskId: string, mode: 'new' | 'reuse'): CollabProtocol {
    const scope = this.taskScopes.of(taskId)
    if (mode === 'new' || !scope.collabProtocol) scope.collabProtocol = resolveCollabProtocol()
    return scope.collabProtocol
  }

  /** 开跨度时是否按 MCP 领队记录 collabProtocol='b1' */
  private isMcpLeaderForCollabSpan(task: Task, backend: AgentBackend | undefined): boolean {
    if (!backend || this.isDispatchIdentityExempt(task)) return false
    const host = this.resolveHostContext(task, backend)
    if (host.office || host.isCouncil || host.isConsult || host.isInvestigation) return false
    return host.transport === 'mcp' && host.roleKind === 'leader' && host.subs.length > 0
  }

  /** 任务是否为经 MCP 派单的领队；取不到后端时返回 undefined，由调用方按派单账判断 */
  private isMcpLeader(task: Task, backend = this.backends.get(task.backend)): boolean | undefined {
    const transport = task.delegationTransport ?? (backend ? this.resolveDelegationTransport(backend) : undefined)
    if (transport !== 'mcp') return false
    if (!backend) return undefined
    const host = this.resolveHostContext(task, backend)
    return host.isLeader && !host.office && !host.isCouncil && !host.isConsult && !host.isInvestigation
  }

  /** 取走待生效的升档，取一次即清 */
  private takeDoomEscalation(taskId: string): boolean {
    const scope = this.taskScopes.peek(taskId)
    if (!scope?.doomEscalated) return false
    scope.doomEscalated = false
    return true
  }

  /** 用户取消后，之后的重跑不得再冒领原来的重试来源或调查监测 */
  private dropRetryLineage(taskId: string): void {
    const scope = this.taskScopes.peek(taskId)
    if (!scope) return
    scope.autoRetryFromRunId = undefined
    scope.awaitingFirstInvestigationRun = false
  }

  /** 作废恢复交接票据（用户停止、接力、转接）；不清污点 */
  invalidateRecoveryTicket(taskId: string): void {
    this.dispatchRecovery.invalidateRecoveryTicket(taskId)
  }

  /** 委派回合末再次扫编，兜住首扫之后才建单落盘的旧派单 */
  sweepRecoveryAdoptions(taskId: string, expectedRunId?: string): void {
    this.dispatchRecovery.sweepRecoveryAdoptions(taskId, expectedRunId)
  }

  /** 构造审核动作身份元数据（子单无 dispatchId 时返回 undefined，不传第四参；不新增 Git 探测或等待） */
  private buildReviewActionMeta(childId: string, childExpected?: TaskExpectation): ReviewActionMeta | undefined {
    const child = this.store.get(childId)
    const dispatchId = child?.dispatchId?.trim()
    if (!child || !dispatchId) return undefined
    const parent = child.parentTaskId ? this.store.get(child.parentTaskId) : undefined
    const rec = parent?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    const expectedRunId = typeof childExpected?.runId === 'string' && childExpected.runId.trim()
      ? childExpected.runId.trim()
      : undefined
    const childRunId = expectedRunId ?? (child.runId?.trim() || undefined)
    return {
      dispatchId,
      ...(rec?.requestSpanId ? { requestSpanId: rec.requestSpanId } : {}),
      ...(rec?.batchId ? { batchId: rec.batchId } : {}),
      ...(childRunId ? { childRunId, deliveryVersion: `run:${childRunId}` } : {}),
      ...(rec?.taskType ? { taskType: rec.taskType } : {}),
      ...(rec ? { followUpCount: rec.attempts?.counts.followup ?? 0 } : {})
    }
  }
  pushEvent(taskId: string, e: TaskEvent) {
    this.ports.send('task:event', { taskId, event: e })
  }

  /**
   * 独立宿主监测事件写入口（docs/plan/unified-monitor.md §10 / I05）：
   * 条件写入 events.jsonl 并推 UI——严禁经 BackendSessionEvents.onEvent 伪装提供方事件，
   * 绝不续命看门狗、绝不触发委派嗅探、绝不参与工具计数与 doom-loop 追踪。
   */
  emitHostMonitorEvent(
    taskId: string,
    event: Omit<TaskEvent, 'seq'>,
    expected: TaskExpectation = {}
  ): TaskEvent | null {
    const full = this.store.appendEvent(taskId, event, expected)
    if (full) this.pushEvent(taskId, full)
    return full
  }

  /** facade：事件批台账已迁 EventPump（批次 3a），drain/作废只留委托；调用方与签名不变 */
  private async closeEventBatches(taskId?: string, timeoutMs = 5_000): Promise<boolean> {
    return this.eventPump.close(taskId, timeoutMs)
  }

  private disposeEventBatches(taskId?: string) {
    this.eventPump.dispose(taskId)
  }

  private lifecycle(taskId: string) {
    return this.kernel.lifecycle(taskId)
  }

  /** facade：会话级通道组装已迁内核（状态唯一所有者），编排层只留委托 */
  private sessionChannel(router: SessionTurnRouter): BackendSessionEvents {
    return this.kernel.sessionChannel(router)
  }

  /** facade：回合身份签发已迁内核 */
  private openTurn(
    taskId: string,
    router: SessionTurnRouter,
    claim: RunClaim,
    generation: number,
    sessionOwner: string | undefined,
    onTurnEnd?: (r: BackendTurnResult) => void,
    onObservedEvent?: (event: RunnerEvent) => void
  ): TurnRecord {
    const record = this.kernel.openTurn(taskId, router, claim, generation, sessionOwner, onTurnEnd, onObservedEvent)
    this.runScopes.of(taskId, claim.runId).logicalTurnId = record.stamp.id
    return record
  }

  /** facade：会话复用门禁已迁内核 */
  private sessionMayOpenNewTurn(session: BackendSession): boolean {
    return this.kernel.sessionMayOpenNewTurn(session)
  }

  /** facade：连接归属退役已迁内核 */
  private retireSession(session: BackendSession, reason: 'closed' | 'replaced' = 'closed') {
    this.kernel.retireSession(session, reason)
  }

  /** 权限确认：推给 UI，5 分钟无响应自动拒绝（领队/worker 共用）；AgentDeck 内部协作 MCP 工具自动放行 */
  askPermission(taskId: string, req: PermissionRequest, scope?: PermissionScope): Promise<PermissionDecision> {
    if (scope?.source !== 'doom' && isAgentDeckMcpToolName(req.toolName)) return Promise.resolve(automaticPermission(req))
    return askExternalPermission(taskId, req, this.permissionPorts(), scope)
  }
  private permissionPorts(): PermissionPorts {
    return {
      getTask: (id) => this.store.get(id),
      host: (task) => { const backend = this.backends.get(task.backend); return backend && this.resolveHostContext(task, backend) },
      claim: (id) => this.kernel.claimOf(id), options: () => this.opts(), broker: this.permissionBroker,
      begin: (id, req) => this.runtimeStatus.beginPermission(id, { runId: this.kernel.claimOf(id)?.runId, detail: req.toolName ? `审批 ${req.toolName}` : req.reason, token: req }),
      end: (id, req) => this.runtimeStatus.endPermission(id, { token: req })
    }
  }
  private workVersion(taskId: string): string {
    return permissionPolicy(taskId, this.permissionPorts()).version
  }
  /** UI 应答权限请求 */
  resolvePermission(reply: PermissionReply) {
    if (arguments.length !== 1) return { ok: false, error: '权限响应参数无效' }
    return this.permissionBroker.resolve(reply)
  }

  pendingAllPermissions() { return this.permissionBroker.pendingAll() }
  pendingPermissions(taskId: string): PublishedPermission[] {
    return this.permissionBroker.pendingFor(taskId)
  }

  /** facade：空转哨兵已迁内核（在 backend.start 之前就可武装，启动挂死同样判败） */
  private idleSentinel(taskId: string, onFire?: (budgetMs: number) => void): { timeout: Promise<BackendTurnResult>; cancel: () => void } {
    return this.kernel.idleSentinel(taskId, onFire)
  }
  /** facade：看门狗续命已迁内核（I3.1：只重置当前记录） */
  private touchWatchdog(taskId: string) {
    this.kernel.touchWatchdog(taskId)
  }
  /**
   * 该任务当前回合的看门狗预算：常规后端按空闲语义（有事件续命），dsh headless
   * 运行期零输出、永远等不到续命事件，按固定总预算裁决。
   * 空转上限语义：等待终态期间「没有任何事件」达到该时长才判超时，有事件即续命
   * （与一次性 CLI 后端的 10 分钟无输出看门狗对齐）；AGENTDECK_TURN_IDLE_MS 可覆盖。
   */
  private turnBudgetMs(taskId: string): number {
    return this.store.get(taskId)?.backend === 'dsh' ? DSH_TURN_BUDGET_MS : this.turnIdleBudgetMs()
  }
  /** 空转预算来源：测试 env > 设置（默认 10 分钟） */
  private backendIdleBudgetMs(taskId: string): number {
    const budget = this.turnBudgetMs(taskId)
    const toolBudget = this.store.get(taskId)?.backend === 'dsh' ? budget : toolIdleBudgetMs(budget)
    return toolBudget + (budget < 60_000 ? Math.max(1, budget) : 60_000)
  }
  private turnIdleBudgetMs(): number {
    const env = Number(process.env.AGENTDECK_TURN_IDLE_MS)
    if (env > 0) return env
    return this.opts().turnIdleTimeoutMs ?? 600_000
  }
  /** facade：看门狗静默拆除已迁内核 */
  private disarmWatchdog(taskId: string) {
    this.kernel.disarmWatchdog(taskId)
  }
  /** facade：换代失效已迁内核（I1.4 顺序：先 abandonOpen 作废在飞回调，再 invalidate） */
  private bumpTurnGen(taskId: string) {
    return this.kernel.bumpTurnGen(taskId)
  }

  /** facade：晚到会话关闭已迁内核（executor 孤儿兜底经端口注册） */
  private async closeLateSession(session: BackendSession, claim?: RunClaim | null) {
    await this.kernel.closeLateSession(session, claim)
  }

  /** 关闭并移除内存会话（容错）：防止放弃的会话继续在后台跑、往任务日志里交错写事件。
   *  编排已迁内核（drain→双身份校验→sweep→暂存→摘登记→detachSession→释放台账）。 */
  async closeSession(taskId: string, expected?: TaskExpectation, preserveProviderSession = false) {
    const scope = this.taskScopes.peek(taskId)
    if (scope) {
      scope.familyNoteVersion = undefined
      if (!preserveProviderSession) scope.collabProtocol = undefined
    }
    await this.kernel.closeSession(taskId, expected, preserveProviderSession)
  }

  /** 会议进入 waiting_user 时的保活释放：优先 detach 断开本地连接并经 parkRetiredSession 保留远端会话，
   *  停止/散会/删除/结案走 terminateTask 时再彻底关闭；不支持 detach 的后端关闭本地句柄并写退出证明，保留 sessionId 供续聊。 */
  async detachTaskSession(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const task = this.store.get(taskId)
    if (!task) return { ok: true }
    if (task.status === 'running' || task.status === 'queued' || this.kernel.hasRetryTimer(taskId)) {
      return { ok: false, error: '任务仍在运行，不能保留会话释放' }
    }
    this.taskScopes.of(taskId).familyNoteVersion = undefined
    const res = await this.kernel.detachTaskSession(taskId, this.opts().terminationTimeoutMs)
    if (res.ok && res.hadSession && !res.preservedProviderSession && task.meetingId && task.runId) {
      this.store.updateIf(taskId, { runId: task.runId, executionOwner: task.executionOwner }, { terminatedRunId: task.runId })
    }
    return res.ok ? { ok: true } : { ok: false, error: res.error }
  }

  async releaseWorktreeSessions(workdir: string): Promise<boolean> {
    return this.kernel.releaseWorktreeSessions(workdir)
  }

  /** Release in-memory lifecycle state after IPC removes a terminal task.
   *  执行态由内核 sweep 按固定次序清；运行级、任务级状态整体释放作用域。
   *  新增状态加成 runner/scopes.ts 的字段即可，不必改这里。 */
  async forget(taskId: string) {
    this.runtimeStatus.clear(taskId)
    this.disposeEventBatches(taskId)
    const session = this.kernel.sessionOf(taskId)
    const workdir = this.kernel.workdirOf(taskId) ?? ''
    const prevClaim = this.kernel.claimOf(taskId)
    this.kernel.sweepTaskExecutionState(taskId, {
      watchdog: 'disarm', retry: true, claim: true, launch: true, session: 'drop',
      workflow: { permissions: true, delegationLedger: true, workerIndex: true },
      lifecycle: 'disposeDrop'
    })
    if (prevClaim) this.claimWaiters.notify(prevClaim.runId)
    // 管线侧同步销账：任务移除后无人能再触发 settle，在途与流水账随行清除
    this.pipeline.drop(taskId)
    // 台账只服务 terminateTask 的平台会话收尾；任务移除后无人能再触发终止，随行清除防累积
    // （台账已迁 execution/termination.ts，批次 5）
    this.termination.forgetTask(taskId)
    this.permissionBroker.forgetTask(taskId)
    this.runScopes.releaseTask(taskId)
    this.taskScopes.release(taskId)
    this.writeScopes.forget(taskId)
    this.dispatchRecovery.state.forget(taskId)
    this.childSpawner.clearAcceptSnapshotsForTask(taskId)
    if (session) {
      await awaitCleanup(() => this.kernel.trackSessionRelease(session, workdir, async () => {
        await awaitCleanup(() => session.stop())
        await session.close()
      }), 4_000)
    }
  }

  /** facade：重试定时器清理已迁内核 */
  private clearRetry(taskId: string) {
    return this.kernel.clearRetry(taskId)
  }

  /** 工作流态清扫单点（F2 的 runner 半部清单）：权限在飞/doom 窗的 runner 半部；
   *  嗅探与拒单账、worker 编号预留的委派半部已随批次 4a 迁 ledger（delegateLedger.purge）。
   *  scope 显式列出本次要清的半部，五个清扫位各自原语义逐位保持。
   *  续聊中途换会话也会走到这里，因此只清随会话作废的状态；运行级状态归 endRun，
   *  任务级归 forget，在这里清会让重建的会话丢规则和计数。 */
  private purgeTaskWorkflowState(
    taskId: string,
    scope: { permissions?: boolean; delegationLedger?: boolean; workerIndex?: boolean }
  ) {
    if (scope.permissions) {
      this.permissionBroker.cancelTask(taskId)
      this.doomWindows.forget(taskId)
    }
    if (scope.delegationLedger) {
      this.mcpServer.unregisterTask(taskId)
      this.backgroundObserver.clearRun(taskId)
      const state = this.runFeedbackStates.get(taskId)
      if (state) this.closeRunFeedbackState(taskId, state, true)
    }
    this.delegateLedger.purge(taskId, scope)
  }

  /** 回合成功后的收尾：取最终结果 + git 快照 + 用量聚合 + 状态落盘 */
  private async finalizeDone(taskId: string, directResult: string | undefined, claim: RunClaim) {
    await this.finalizer.finalizeDone(taskId, directResult, runCondition(claim),
      task => this.predictionRunModels.forCompletion(task, this.kernel.sessionOf(taskId), claim))
  }

  /** 失败落库：原始错误 + 分类解读（P1）。
   *  `claim` 是启动该回合前捕获的运行身份；只有它仍是当前运行才允许落终态。
   *  `opts.endReason` 为结构化后台等待退场原因时按协议语义禁重试，绝不让任务标签文案参与错误分类。 */
  private failTask(taskId: string, error: string, claim?: RunClaim, opts?: { endReason?: BackendTurnEndReason }) {
    const task = this.store.get(taskId)
    if (!task) return false
    // A queued task with an unavailable backend never entered execution, but
    // it still needs a terminal state so the scheduler cannot dispatch it forever.
    if (task.status !== 'queued' && !canTransition(task.status, 'failed', 'runner')) return false
    // Both paths write conditionally on the identity observed before the
    // failure was decided: a run that lost its claim cannot fail a newer one.
    const expected: TaskExpectation = claim
      ? runCondition(claim)
      : { status: 'queued', runId: task.runId, executionOwner: task.executionOwner }
    // 回合失败：流式期间基于半截输出提前建的单一并撤销（无人收编/回灌，也不该被信任）
    // terminatedRunId 同时落盘：失败由本运行器亲眼观察（进程退出/spawn 即败），
    // 它就是该 run 的退出证明——不落的话，会议停止的「历史执行退出未确认」守卫
    // 会对这张已终态任务永久拒停（spawn ENAMETOOLONG 实战：会议无法停止也无法删除）。
    const usage = aggregateUsage(this.store.readEvents(taskId, 0, Number.MAX_SAFE_INTEGER), this.store.get(taskId)?.backend)
    const failure = opts?.endReason === 'background-wait-capped'
      ? {
          code: 'unknown' as const,
          title: '后台任务等待达到上限',
          hint: '后台任务可能仍在运行且未被自动取消，已禁止自动重试；请核实后台进度后再继续对话或手动重试。',
          retryable: false
        }
      : opts?.endReason === 'background-wait-degraded'
        ? {
            code: 'unknown' as const,
            title: '后台任务监测已降级退出',
            hint: '监测模式降级或释放导致等待退出，后台任务未被自动取消且结果尚未确认，已禁止自动重试。',
            retryable: false
          }
        : classifyFailure({ error })
    if (!this.store.updateIf(taskId, expected, {
      status: 'failed', endedAt: Date.now(), error, failure,
      backgroundWait: undefined,
      suspended: undefined,
      ...(usage ? { usage } : {}),
      ...(claim ? { terminatedRunId: claim.runId } : {})
    })) return false
    // 失败写入成功后、撤销提前建单之前签发下一跳票据，否则可沿用的子单会先被撤掉
    const failedRunId = claim?.runId ?? task.runId
    this.dispatchRecovery.settleFailedRun(taskId, failedRunId, 'failure')
    this.abandonEarlySpawns(taskId)
    if (claim) this.kernel.dropClaimIfCurrent(taskId, claim)
    // 启动句柄按捕获的运行身份清账：失败出口不再把「followUp/隔离回合」的句柄留给
    // isIdle（不依赖持久层当前状态，先摘 claim 也不会让清理失效）。
    if (claim) this.kernel.dropLaunchHandleForClaim(taskId, claim)
    // 收尾期间在途的派单可能又登记了 RunScope；任务离开 running 后不会再登记，在此清干净
    if (failedRunId) this.endRun(taskId, failedRunId)
    this.lifecycle(taskId).setStatus('failed')
    try { this.pushTask(taskId) }
    catch (pushErr) { console.error('[TaskRunner] Failed to push failed task', taskId, pushErr) }
    // 终点处理走管线单点：清在途账 + 变体钩子 + 流水账（状态已落库，钩子异步不阻断）
    void this.pipeline.settle(taskId, 'failed', { actor: 'runner', ...(claim ? { runId: claim.runId } : {}), reason: error.slice(0, 200) }).catch(() => {})
    return true
  }

  /** facade：运行认领解析已迁内核 */
  private claimForRun(taskId: string, expected?: string | RunClaim): RunClaim | undefined {
    return this.kernel.claimForRun(taskId, expected)
  }

  /** facade：当前运行判定已迁内核（持久层 matches 经端口） */
  private isCurrentRun(claim: RunClaim | undefined): claim is RunClaim {
    return this.kernel.isCurrentRun(claim)
  }

  /** 设置变更（并发上限调大）后由 IPC 层立即唤醒调度器，拉起排队任务 */
  pumpScheduler(): void { this.scheduler.enqueue() }

  /** 领队等待队员/脑内会议期间：同步 Task.suspended 快照并让出调度槽（幂等） */
  private suspendForWait(taskId: string, claim: RunClaim, info: { reason: TaskSuspendedReason; waitingCount?: number; targetId?: string; detail?: string }): void {
    if (!this.isCurrentRun(claim)) return
    const prev = this.store.get(taskId)?.suspended
    const suspended: TaskSuspendedState = {
      reason: info.reason,
      since: prev && prev.reason === info.reason ? prev.since : Date.now(),
      ...(info.waitingCount !== undefined ? { waitingCount: info.waitingCount } : {})
    }
    const unchanged = !!prev && prev.reason === suspended.reason && prev.since === suspended.since && prev.waitingCount === suspended.waitingCount
    if (!unchanged) {
      this.store.updateIf(taskId, runCondition(claim), { suspended })
      this.pushTask(taskId)
    }
    syncSuspendedWaitPhase(this.runtimeStatus, taskId, claim.runId, info)
    this.scheduler.yieldSlot(taskId)
  }

  /** 等待结束：按运行归属唤回槽位并清除挂起态（已取消/换手绝不重抢槽位） */
  private async resumeFromWait(taskId: string, claim: RunClaim): Promise<void> {
    if (this.shuttingDown || !this.isCurrentRun(claim)) return
    if (this.scheduler.isYielded(taskId)) {
      this.runtimeStatus.setPhase(taskId, 'reclaiming_slot', {
        runId: claim.runId, detail: '等待恢复调度并发槽位', blocker: { kind: 'slot', label: '等待恢复调度并发槽位', targetId: taskId }, afterReply: true
      })
      const controller = new AbortController()
      const abort = () => controller.abort()
      const unregister = this.claimWaiters.add(claim.runId, abort)
      const ownershipPoll = setInterval(() => { if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort() }, 500)
      ownershipPoll.unref?.()
      try {
        if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort()
        if (!await this.scheduler.waitForReclaim(taskId, controller.signal)) return
      } finally {
        clearInterval(ownershipPoll)
        unregister()
      }
      if (this.shuttingDown || !this.isCurrentRun(claim)) return
    }
    if (this.store.get(taskId)?.suspended) {
      this.store.updateIf(taskId, runCondition(claim), { suspended: undefined })
      this.pushTask(taskId)
    }
  }

  private async acquireFollowUpAgentSlot(task: Task, claim: RunClaim): Promise<(() => void) | undefined> {
    if (!task.agentId || this.shuttingDown || !this.isCurrentRun(claim)) return undefined
    const controller = new AbortController()
    const abort = () => controller.abort()
    const unregister = this.claimWaiters.add(claim.runId, abort)
    const ownershipPoll = setInterval(() => { if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort() }, 500)
    ownershipPoll.unref?.()
    try {
      if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort()
      const release = await this.scheduler.acquireExternal(task.id, task.agentId, Boolean(task.parentTaskId), controller.signal)
      if (this.shuttingDown || !this.isCurrentRun(claim)) { release?.(); return undefined }
      return release
    } finally {
      clearInterval(ownershipPoll)
      unregister()
    }
  }

  enqueue(task: Task) {
    if (this.shuttingDown) return
    if (!this.enforceMeetingGuard(task)) return
    this.pushTask(task.id)
    this.scheduler.enqueue()
  }

  /** 队伍提供者（agent 身份与委派名单） */
  attachTeam(getTeam: () => AgentLike[]) {
    this.getTeam = getTeam
  }

  private getSharedDir: (() => string) | null = null
  /** 共享目录提供者（供工作区避坑记忆读写与首轮索引注入） */
  attachSharedDir(getSharedDir: () => string) {
    this.getSharedDir = getSharedDir
  }

  /** 托管报告副本兜底目录（非 Git / 只读 / 不可写工作区落盘用，挂接 userData/reports 并纳入同生命周期清理） */
  attachFallbackReportsDir(dir: string) {
    this.fallbackReportsDir = dir.trim() || null
  }

  /** 统一无损报告副本落盘入口（Git 可写仓写 .agentdeck-reports/<realTaskId>[__tN].md，非 Git/只读/不可写自动兜底 userData） */
  async persistFeedbackCopy(input: {
    sourceTaskId: string
    workdir?: string
    readOnlyWorkspace?: boolean
    markdown: string
    turnSuffix?: string
  }): Promise<PersistedReportCopyInfo | null> {
    return persistFeedbackReportCopy({
      resolveRepoRoot: (wd) => resolveRepositoryRoot(wd),
      writeRepoCopy: (wd, id, md, suffix) => writeReportCopy(wd, id, md, suffix),
      relPath: (wd, abs) => reportCopyRelPath(wd, abs),
      fallbackReportsDir: this.fallbackReportsDir ?? undefined
    }, input)
  }

  private getOrCreateTaskFeedbackArchive(taskId: string): TaskFeedbackArchive {
    return (this.taskScopes.of(taskId).feedbackArchive ??= new TaskFeedbackArchive(taskId))
  }

  /** RunFeedbackState 生命周期 1：claimRun 后、registerRun 前创建当前 Run 的独立回灌状态 */
  private openRunFeedbackState(claim: RunClaim, opts?: { resetArchive?: boolean }): RunFeedbackState {
    const prev = this.runFeedbackStates.get(claim.taskId)
    if (prev && prev.runId !== claim.runId) {
      prev.phase = 'closed'
    }
    if (opts?.resetArchive) {
      this.taskScopes.of(claim.taskId).feedbackArchive = undefined
    }
    const baseRoundsUsed = this.store.get(claim.taskId)?.roundsUsed ?? 0
    const archive = this.getOrCreateTaskFeedbackArchive(claim.taskId)
    const created = createRunFeedbackState(claim.taskId, claim.runId, baseRoundsUsed, archive)
    const transferred = this.store.get(claim.taskId)?.transfer
      ? transferableReviewEntries(this.store.list(), claim.taskId, claim.runId) : []
    if (transferred.length) created.registry.registerDelegateBatch(transferred)
    this.runFeedbackStates.set(claim.taskId, created)
    return created
  }

  /** RunFeedbackState 生命周期 2：同 Run 内获取（startIsolatedTurn 复用同一状态，绝不重置可读索引与动作台账） */
  private ensureRunFeedbackState(claim: RunClaim): RunFeedbackState {
    const existing = this.runFeedbackStates.get(claim.taskId)
    if (existing && existing.runId === claim.runId) return existing
    return this.openRunFeedbackState(claim)
  }

  /** 读取当前 Run 已消耗的委派轮数（单点来源：RunFeedbackState.budget.delegateRounds，消除 runRoundCounters 漂移） */
  private currentDelegateRounds(taskId: string, runId?: string): number {
    const state = this.runFeedbackStates.get(taskId)
    if (!state || (runId !== undefined && state.runId !== runId)) return 0
    return state.budget.delegateRounds
  }

  /** 预算单写：将 RunFeedbackState.budget（delegateRounds + investigationCount）单点落库到 Task.roundsUsed */
  private syncTaskRoundsUsed(taskId: string, claim: RunClaim, opts?: { includeDelegateRounds?: boolean }): void {
    const state = this.runFeedbackStates.get(taskId)
    if (!state || state.runId !== claim.runId || !this.isCurrentRun(claim)) return
    const delegateCount = opts?.includeDelegateRounds === false ? 0 : state.budget.delegateRounds
    const total = state.baseRoundsUsed + delegateCount + state.budget.investigationCount
    if (total <= 0) return
    const current = this.store.get(taskId)
    if (!current || current.roundsUsed === total) return
    this.store.updateIf(taskId, runCondition(claim), { roundsUsed: total })
  }

  /** 只读调查扣减父任务预算（单写入口：取代 child-spawner 直接改写 Task.roundsUsed；不提前发布未收尾的 delegateRounds） */
  private recordInvestigationRound(taskId: string, claim: RunClaim): void {
    const state = this.ensureRunFeedbackState(claim)
    state.budget.investigationCount += 1
    this.syncTaskRoundsUsed(taskId, claim, { includeDelegateRounds: false })
  }

  /** RunFeedbackState 生命周期 4a：收尾前先置 closing 关闭新增动作入口 */
  private beginClosingRunFeedbackState(taskId: string, claim: RunClaim): void {
    const current = this.runFeedbackStates.get(taskId)
    if (current && current.runId === claim.runId && current.phase === 'active') {
      current.phase = 'closing'
    }
  }

  /** RunFeedbackState 生命周期 5：compare-and-delete 释放，防旧 Run finally 误删新 Run 状态 */
  private closeRunFeedbackState(taskId: string, expected: RunFeedbackState | string, abort = false): void {
    const current = this.runFeedbackStates.get(taskId)
    if (!current) return
    const matches = typeof expected === 'string' ? current.runId === expected : current === expected
    if (!matches) return
    if (current.phase === 'active') current.phase = 'closing'
    if (abort && !current.controller.signal.aborted) current.controller.abort()
    current.phase = 'closed'
    this.runFeedbackStates.delete(taskId)
  }

  private teamEvolution: TeamEvolutionService | null = null
  /** 团队自进化服务（供领队自主查看战绩、Copy 派生、调优、退役与通用原型停用） */
  attachTeamEvolution(service: TeamEvolutionService) {
    this.teamEvolution = service
  }

  private innerCouncil: InnerCouncilService | null = null
  /** 脑内会议协调服务（供根任务发起多视角只读会诊） */
  attachInnerCouncil(service: InnerCouncilService) {
    this.innerCouncil = service
  }

  private consultService: ConsultService | null = null
  /** 新版 1v1 专项咨询服务（显式 Agent.consultants + 倒计时确认 + 任务下挂只读子单） */
  attachConsultService(service: ConsultService) {
    this.consultService = service
  }

  private borrowService: BorrowService | null = null
  /** 编外借调人工审批服务（未分配给自己的团队成员，支持 readonly/edit 双模式 + 人工审批） */
  attachBorrowService(service: BorrowService) {
    this.borrowService = service
  }

  /** 供 ConsultService 在创建/续聊咨询记录后记录带 consultId 的时间线协议卡片 */
  recordConsultAction(input: {
    parentTaskId: string
    consultId: string
    childTaskId?: string
    targetAgentId: string
    to: string
    reason?: string
    prompt: string
    continueConsultId?: string
    round: number
  }) {
    const claim = this.kernel.claimOf(input.parentTaskId)
    const expected = claim ? runCondition(claim) : undefined
    const prefix = input.continueConsultId ? `续聊咨询（第 ${input.round} 轮）` : '专项咨询'
    this.emitProtocolAction(
      input.parentTaskId,
      {
        kind: 'consult',
        consultId: input.consultId,
        ...(input.childTaskId ? { childTaskId: input.childTaskId } : {}),
        targetAgentId: input.targetAgentId,
        to: input.to,
        ...(input.reason ? { reason: input.reason } : {}),
        prompt: input.prompt,
        ...(input.continueConsultId ? { continueConsultId: input.continueConsultId } : {}),
        round: input.round
      },
      `${prefix} → ${input.to}${input.reason ? `（${input.reason}）` : ''}：${input.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
      expected
    )
  }

  private readonly predictionRunModels = new PredictionRunModels()
  private getPresets: (() => ApiPreset[]) | null = null
  /** API 预设提供者（agent 引用的连接覆盖） */
  attachPresets(getPresets: () => ApiPreset[]) {
    this.getPresets = getPresets
  }

  /** 后台静默分诊器（RouteThinkingNode 与自动追问复用） */
  attachTriage(assessor: TriageAssessor) {
    this.triageAssessor = assessor
  }

  private onContinue: ContinueHandler | null = null
  private onConsult: ConsultHandler | null = null
  private onInvestigate: InvestigateHandler | null = null
  /** 协作执行模块（runner/collab/）：调查、咨询、脑内会议、借调 */
  private readonly investigationTracking: InvestigationTracking
  private readonly investigateBatch: InvestigateBatch
  private readonly investigateTurn: InvestigateTurn
  private readonly consultTurn: ConsultTurn
  private readonly councilTurn: CouncilTurn
  private readonly borrowTurn: BorrowTurn
  private readonly completeTurnPorts: CompleteTurnPorts
  private readonly handoffPorts: HandoffPorts
  private readonly relayConclusionPorts: RelayConclusionPorts
  /** 阶段接力处理器（主进程接 createTask：同 issue 新 run、新会话硬切） */
  attachContinue(handler: ContinueHandler) {
    this.onContinue = handler
  }

  /** Attach the host-side resolver for `<consult>` tags emitted by a leader. */
  attachConsult(handler: ConsultHandler) {
    this.onConsult = handler
  }

  attachInvestigate(handler: InvestigateHandler) {
    this.onInvestigate = handler
  }

  attachMeetingGuard(guard: (task: Task) => boolean) {
    this.meetingGuard = guard
  }

  private familyNotesPort: FamilyNoteRunnerPort | null = null
  /** 家族临时备注端口（首条消息全量注入 + 运行中增量热同步 + MCP 写工具落库；主进程/sidecar 挂 FamilyNoteStore） */
  attachFamilyNotes(port: FamilyNoteRunnerPort) {
    this.familyNotesPort = port
  }

  private getMeetingsLookup: (() => ReadonlyMap<string, FamilyMeetingLike>) | null = null
  /** 会议查表提供者（脑内会议成员/会议行动项经 meetingId 归并到关联 Issue 的家族；向后兼容可不挂） */
  attachMeetingsLookup(lookup: () => ReadonlyMap<string, FamilyMeetingLike>) {
    this.getMeetingsLookup = lookup
  }

  private meetingGuardAllows(task: Task): boolean {
    // 会议守卫已注册为管线横切准入（构造函数），此处委托单点裁决
    return this.pipeline.admits(task)
  }

  private enforceMeetingGuard(task: Task): boolean {
    if (this.meetingGuardAllows(task)) return true
    const current = this.store.get(task.id)
    if (current?.meetingTaskRole === 'container') {
      if (current.status === 'queued' && !current.parked
        && this.store.updateIf(current.id, { status: 'queued' }, { parked: true })) this.pushTask(current.id)
      return false
    }
    if (current?.meetingId && current.status === 'queued'
      && this.store.updateIf(current.id, { status: 'queued', runId: current.runId, executionOwner: current.executionOwner }, { status: 'cancelled', endedAt: Date.now() })) {
      if (current.investigation === true) this.sealInvestigationTask(current.id, { settleCancelled: true })
      this.kernel.sweepTaskExecutionState(current.id, { retry: true, claim: true, lifecycle: 'dispose' })
      this.pushTask(current.id)
    }
    return false
  }

  private taskCreator: TaskCreator | null = null
  /** Route delegated child creation through the main application service. */
  attachTaskCreator(creator: TaskCreator) {
    this.taskCreator = creator
  }
  /** Named alias for callers that refer to the dependency as TaskService. */
  attachTaskService(creator: TaskCreator) {
    this.attachTaskCreator(creator)
  }

  private issueOps: { reviewStatus: (childId: string, verdict: 'pass' | 'fail', note?: string, meta?: ReviewActionMeta) => void; addIssueComment?: (issueId: string, text: string) => IssueCommentLike | null } | null = null
  /** Issue 操作接口（委派审核流用；addIssueComment 供全文/兜底落评论，返回 null = Issue 不存在，
   *  调用方必须降级任务证据/事件通道，绝不静默丢弃） */
  attachIssueOps(ops: { reviewStatus: (childId: string, verdict: 'pass' | 'fail', note?: string, meta?: ReviewActionMeta) => void; addIssueComment?: (issueId: string, text: string) => IssueCommentLike | null }) {
    this.issueOps = ops
  }

  /** 审核子任务（委派循环与 MCP 审核共用，runner 负责调度 issueOps 写状态并透传身份元数据） */
  applyChildReview(childId: string, verdict: 'pass' | 'fail', note?: string, childExpected?: TaskExpectation) {
    const meta = this.buildReviewActionMeta(childId, childExpected)
    if (meta) this.issueOps?.reviewStatus(childId, verdict, note, meta)
    else this.issueOps?.reviewStatus(childId, verdict, note)
  }

  /** Issue 评论（队员全文报告与回灌失败兜底的落点）；返回 null = 未送达（Issue 不存在） */
  addIssueComment(issueId: string, text: string): IssueCommentLike | null {
    return this.issueOps?.addIssueComment?.(issueId, text) ?? null
  }

  /** 执行日志留痕（状态类事件：落盘 + 推 UI）；expected 限定该事件属于哪次运行 */
  private note(taskId: string, text: string, expected: TaskExpectation = {}) {
    const full = this.store.appendEvent(taskId, { ts: Date.now(), kind: 'status' as const, text }, expected)
    if (full) this.pushEvent(taskId, full)
  }

  /** 结构化回灌回合边界留痕（持久化 status 事件 + type='agentdeck.feedback'，供 TurnTimeline 精准切分回合） */
  private emitFeedbackBoundary(taskId: string, channel: FeedbackBoundaryChannel, text: string, expected: TaskExpectation = {}, feedbackId?: string) {
    const full = this.store.appendEvent(
      taskId,
      { ts: Date.now(), kind: 'status' as const, type: FEEDBACK_BOUNDARY_EVENT_TYPE, text, data: { ...(feedbackId ? { feedbackId } : {}), channel, boundary: 'turn-start' as const } },
      expected
    )
    if (full) this.pushEvent(taskId, full)
  }

  /** 联动取消父任务名下所有在途回灌源（咨询确认/子单 + 脑内会议 + RunFeedbackState.controller），单项失败记日志不阻断其余清理 */
  private async cancelFeedbackForRun(taskId: string, runId?: string): Promise<void> {
    const state = this.runFeedbackStates.get(taskId)
    if (state && (!runId || state.runId === runId)) {
      if (state.phase === 'active') state.phase = 'closing'
      if (!state.controller.signal.aborted) state.controller.abort()
    }
    const ops: Array<{ label: string; run: Promise<unknown> }> = []
    if (this.consultService) ops.push({ label: 'consultService', run: this.consultService.cancelForParent(taskId, runId) })
    if (this.innerCouncil) ops.push({ label: 'innerCouncil', run: this.innerCouncil.cancelForParent(taskId, runId) })
    if (this.borrowService) ops.push({ label: 'borrowService', run: this.borrowService.cancelForParent(taskId) })
    if (!ops.length) return
    const results = await Promise.allSettled(ops.map((item) => item.run))
    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      if (r.status === 'rejected') {
        console.warn(`[TaskRunner] cancelFeedbackForRun(${ops[i].label}) failed for ${taskId}:`, r.reason)
      }
    }
  }

  /** MCP 结构化协作动作留痕（持久化 status 事件 + type='agentdeck.action'，供渲染层输出特殊卡片/芯片） */
  private emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected: TaskExpectation = {}) {
    const full = this.store.appendEvent(
      taskId,
      { ts: Date.now(), kind: 'status' as const, type: PROTOCOL_ACTION_EVENT_TYPE, text, data: { action } },
      expected
    )
    if (full) this.pushEvent(taskId, full)
    return full
  }

  /** facade：武装流式派单嗅探已迁 ledger（批次 4a）；MCP 模式只初始化台账、不扫正文 XML */
  private armDelegateSniffer(taskId: string, opts?: { sniffText?: boolean }) {
    this.delegateLedger.armDelegateSniffer(taskId, opts)
  }

  /** facade：收尾回合关闭流式建单通道已迁 ledger（批次 4a；smoke 直连，签名冻结） */
  suspendDelegateSpawns(taskId: string) {
    this.delegateLedger.suspendDelegateSpawns(taskId)
  }

  /** facade：撤销流式期间提前建的单已迁 ledger（批次 4a；「先 allSettled 再撤子单」
   *  顺序与 child.title 留痕在 ledger 内原样保持） */
  private abandonEarlySpawns(taskId: string) {
    this.delegateLedger.abandonEarlySpawns(taskId)
  }

  /** facade：收编流式期间提前建的单已迁 ledger（批次 4a；smoke 直连，签名冻结；
   *  seenKeys 永不清空语义随迁）。同时在收编结果里登记已被本 Run 委派循环取走的子单，
   *  确保同一 claim 后续重绑/重装会话重建等待登记时不会重复等待或二次回灌。 */
  async takeEarlySpawns(taskId: string, expectedRunId?: string): Promise<{ entries: Array<{ call: DelegateCall; childId: string }>; seenKeys: Set<string> }> {
    const res = await this.delegateLedger.takeEarlySpawns(taskId, expectedRunId)
    const handoff = this.dispatchRecovery.state.handoffs.get(taskId)
    if (handoff && handoff.committed && (expectedRunId === undefined || handoff.runId === expectedRunId)) {
      for (const entry of res.entries) {
        if (entry.childId) handoff.takenChildIds.add(entry.childId)
      }
    }
    return res
  }

  /** facade：具名拒单查账已迁 ledger（批次 4a；smoke 直连，签名冻结；持久层+内存层
   *  双层账同查，不得合并成单层） */
  delegateRejectionRecorded(taskId: string, expectedRunId: string | undefined, key: string): boolean {
    return this.delegateLedger.delegateRejectionRecorded(taskId, expectedRunId, key)
  }

  /** facade：具名拒单落账已迁 ledger（批次 4a；smoke 直连，签名向后兼容扩展） */
  recordDelegateRejection(
    taskId: string,
    reason: string,
    dispatch?: { to: string; prompt: string },
    origin?: { runId?: string; expected?: TaskExpectation }
  ) {
    this.delegateLedger.recordDelegateRejection(taskId, reason, dispatch, origin)
  }

  /** MCP 派单建出子单后的台账登记与时间线留痕（派单快答与超窗两条路径共用：超窗时领队已先拿到
   *  「已受理」，登记仍必须发生——回合末收编靠它把这张单并入等待与回灌；旧 Run 失权或 owner 已转移时静默落空） */
  private registerExternalSpawn(
    taskId: string,
    call: DelegateCall,
    child: Task,
    expected: TaskExpectation,
    opts?: { alreadyDeliveredAdopted?: boolean }
  ): { child: Task; worker: string; deduplicated: boolean } | null {
    // 旧 Run 失权校验：超窗/慢建单回调落地前必须核验领队仍持有原 Run 且子单仍归属本 Run
    if (!this.store.matches(taskId, expected)) return null
    const liveChild = this.store.get(child.id) ?? child
    const childOwner = effectiveDelegateOwner(liveChild)
    const expectedRunId = typeof expected.runId === 'string' && expected.runId.trim() ? expected.runId.trim() : undefined
    if (expectedRunId && childOwner && childOwner !== expectedRunId) return null
    const team = this.getTeam?.() ?? []
    const worker = team.find((a) => a.id === liveChild.agentId)?.name ?? call.to
    // 已送达的被收编单同跨度重复派发命中：只返回既有身份，不登记等待/审核/集成
    if (opts?.alreadyDeliveredAdopted) {
      return { child: liveChild, worker, deduplicated: true }
    }
    const deduplicated = this.delegateLedger.recordExternalSpawn(taskId, call, liveChild.id)
    if (!deduplicated) {
      this.emitProtocolAction(
        taskId,
        {
          kind: 'delegate',
          to: worker,
          ...(call.reason ? { reason: call.reason } : {}),
          prompt: call.prompt,
          childId: liveChild.id,
          ...(call.thinking ? { thinking: call.thinking } : {}),
          ...(liveChild.worktree ? { isolatedWorktree: true } : {})
        },
        `⚡ 委派 → ${worker}${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
        expected
      )
    }
    return { child: liveChild, worker, deduplicated }
  }

  /** facade：具名拒单窥探已迁 ledger（批次 4a；smoke 直连，签名冻结） */
  peekDelegateRejections(taskId: string, expectedRunId?: string): string[] {
    return this.delegateLedger.peekDelegateRejections(taskId, expectedRunId)
  }

  /** facade：具名拒单按数确认已迁 ledger（批次 4a；smoke 直连，签名冻结） */
  acknowledgeDelegateRejections(taskId: string, expectedRunId: string | undefined, count: number): void {
    this.delegateLedger.acknowledgeDelegateRejections(taskId, expectedRunId, count)
  }

  /** facade：委派回执确认已迁 ledger（批次 4a；smoke 直连，签名向后兼容扩展） */
  acknowledgeDelegateReceipts(
    taskId: string,
    runId: string | undefined,
    childIds: readonly string[],
    expectedByChild?: ReadonlyMap<string, TaskExpectation>
  ): void {
    this.delegateLedger.acknowledgeDelegateReceipts(taskId, runId, childIds, expectedByChild)
  }

  /** facade：诊断面（冒烟用）嗅探缓冲字符数已迁 ledger（批次 4a；smoke 直连，签名冻结） */
  sniffBufferChars(taskId: string): number {
    return this.delegateLedger.sniffBufferChars(taskId)
  }

  /** facade：同键互斥与建单编排已迁 execution/child-spawner.ts（批次 4b；smoke 直连，签名冻结）。
   *  互斥键格式（I4.3）与 dispatchHold 三步（I4.4）在 spawner 内逐字保持。 */
  spawnDelegateChild(taskId: string, call: DelegateCall, expectedRunId = this.store.get(taskId)?.runId): Promise<Task | null> {
    return this.childSpawner.spawnDelegateChild(taskId, call, expectedRunId)
  }

  /** facade：只读调查建单已迁 execution/child-spawner.ts（批次 4b；smoke 直连，签名冻结） */
  spawnInvestigateChild(taskId: string, call: InvestigateCall): Promise<Task | null> {
    return this.investigateBatch.spawnInvestigateChild(taskId, call)
  }
  private bindInvestigationRun(task: Task, runId: string): string | undefined {
    return this.investigationTracking.bindInvestigationRun(task, runId)
  }

  /** 封口调查子单的监测绑定权，见 runner/collab/investigate-tracking.ts（cancel / 会议守卫 / IPC / sidecar 共用） */
  sealInvestigationTask(taskId: string, opts: { settleCancelled?: boolean } = {}): void {
    this.investigationTracking.sealInvestigationTask(taskId, opts)
  }

  private childVersionExpectation(snap: Task): TaskExpectation {
    return this.investigationTracking.childVersionExpectation(snap)
  }

  /** 生产调查处理器（index.ts 接线；smoke 经 wait 注入调参），见 runner/collab/investigate-batch.ts */
  createInvestigateHandler(wait: ChildWaitTuning = {}): InvestigateHandler {
    return this.investigateBatch.createInvestigateHandler(wait)
  }
  private isInvestigationSettled(task: Task): boolean {
    return this.investigationTracking.isInvestigationSettled(task)
  }

  /** facade：worker 编号预留已迁 ledger（批次 4a） */
  private reserveWorkerIndex(taskId: string) {
    return this.delegateLedger.reserveWorkerIndex(taskId)
  }
  /** 测试出口：直连探测缓存（配 setGitRepositoryProbeCacheProbeForTest 观测命中/未命中）。 */
  gitRepositoryProbeForTest(dir: string): Promise<GitRepositoryProbeResult> {
    return gitRepositoryProbe(dir)
  }

  /** agent 引用的 API 预设 → 会话连接覆盖（预设 + 模型须同时具备） */
  private resolveConnection(agentId?: string, override?: { model?: string; presetId?: string }) {
    const overrideId = override?.model ? override.presetId : undefined
    const me = overrideId ? undefined : this.getTeam?.().find((a) => a.id === agentId)
    const presetId = overrideId || (me?.model ? me.presetId : undefined)
    const preset = presetId ? this.getPresets?.().find((p) => p.id === presetId) : undefined
    return preset ? { preset, connection: { name: preset.name, baseURL: preset.baseURL, apiKey: preset.apiKey, protocol: preset.protocol } } : undefined
  }

  private newRunId(taskId: string) {
    return `run_${taskId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  }

  /** 解析当前后端生效的委派协议通道：AGENTDECK_DELEGATION_TRANSPORT=prompt 可一键回退 Prompt 协议 */
  private resolveDelegationTransport(backend: AgentBackend): DelegationTransport {
    const override = process.env.AGENTDECK_DELEGATION_TRANSPORT?.trim().toLowerCase()
    if (override === 'prompt') return 'prompt'
    if (override === 'mcp') return backend.delegationTransport === 'mcp' ? 'mcp' : 'prompt'
    return backend.delegationTransport ?? 'prompt'
  }

  /** A1 续聊重评锚点宿主内部回退开关（默认开启；设为 0 / false / off 关闭注入，不暴露为用户设置） */
  private isFollowUpDispatchAnchorEnabled(): boolean {
    const raw = process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR?.trim().toLowerCase()
    if (!raw) return true
    return raw !== '0' && raw !== 'false' && raw !== 'off'
  }

  /**
   * 委派预算与防环祖先集同一事实源（同步零 await）：
   * 供 MCP 上下文快照（getContextSnapshot）、原单追问闸（followupWorker）与 A1 续聊重评锚点共同调用。
   * 防环键口径与 ChildSpawner 受理闸完全一致（ancestorBudget + 自身 me?.id ?? `@${backend}`）。
   */
  private resolveDelegationBudget(
    taskId: string,
    runId: string,
    host: { maxRounds: number; maxTotalRounds: number; maxDepth: number; me?: AgentLike },
    task?: Task
  ): {
    inherited: number
    depth: number
    ancestors: Set<string>
    usedThisRun: number
    budget: number
    remainingRounds: number
    maxDepth: number
    spawnsSuspended: boolean
  } {
    const { inherited, depth, ancestors } = ancestorBudget(this.store, taskId)
    const currentTask = task ?? this.store.get(taskId)
    if (currentTask) ancestors.add(host.me?.id ?? `@${currentTask.backend}`)
    const usedThisRun = this.currentDelegateRounds(taskId, runId)
    const budget = Math.min(host.maxRounds, host.maxTotalRounds - inherited)
    const remainingRounds = depth >= host.maxDepth ? 0 : Math.max(0, budget - usedThisRun)
    const spawnsSuspended = this.delegateLedger.isSpawnsSuspended(taskId)
    return {
      inherited,
      depth,
      ancestors,
      usedThisRun,
      budget,
      remainingRounds,
      maxDepth: host.maxDepth,
      spawnsSuspended
    }
  }

  /** A1 领队续聊重评锚点组装（同步零 await；仅显式 origin='user' 且非显式接力、且按协议角色具备领队与队员能力时注入） */
  private buildUserFollowUpDispatchAnchor(
    taskId: string,
    runId: string,
    liveParent: Task,
    backend: AgentBackend,
    opts: { origin?: 'user'; relay?: boolean }
  ): string {
    if (!this.isFollowUpDispatchAnchorEnabled()) return ''
    if (opts.origin !== 'user') return ''
    if (opts.relay === true) return ''
    const liveHost = this.resolveHostContext(liveParent, backend)
    if (liveHost.office || liveHost.isCouncil || liveHost.isConsult || liveHost.isInvestigation) return ''
    if (liveHost.roleKind !== 'leader' || liveHost.subs.length === 0) return ''
    const delegationBudget = this.resolveDelegationBudget(taskId, runId, liveHost, liveParent)
    let writableCount = 0
    let readonlyCount = 0
    for (const sub of liveHost.subs) {
      const targetKey = sub.id || `@${sub.backend}`
      if (delegationBudget.ancestors.has(targetKey)) continue
      if (sub.sharedWorkspace) readonlyCount++
      else writableCount++
    }
    return buildFollowUpDispatchAnchor({
      totalSubordinates: liveHost.subs.length,
      writableCount,
      readonlyCount,
      remainingRounds: delegationBudget.remainingRounds,
      currentDepth: delegationBudget.depth,
      maxDepth: delegationBudget.maxDepth,
      spawnsSuspended: delegationBudget.spawnsSuspended
    })
  }

  /** 续聊时附带本家族未处置的交付，并提示同仓库其他任务的数量 */
  private openDeliveriesNotice(task: Task): string {
    const key = deliveryRepoKey(task)
    if (!key) return ''
    const open = this.store.list().filter(item => hasOpenDelivery(item) && deliveryRepoKey(item) === key)
    if (!open.length) return ''
    const isOwn = (item: Task) => item.id === task.id || (!!task.issueId && item.issueId === task.issueId)
    const pendingOf = (item: Task) => item.integration?.mode === 'dismissed' ? [] : item.integration?.pendingBranches ?? []
    const heldOf = (item: Task) => item.integration?.heldBranches ?? []
    return buildOpenDeliveriesNotice(
      open.filter(isOwn).map(item => ({ title: item.title, pending: pendingOf(item), held: heldOf(item) })),
      open.filter(item => !isOwn(item)).reduce((sum, item) => sum + pendingOf(item).length + heldOf(item).length, 0)
    )
  }

  /** 解析当前后端生效的宿主系统提示通道 */
  private resolveSystemPromptMode(backend: AgentBackend): SystemPromptMode {
    return backend.systemPromptMode ?? 'fallback'
  }

  /** 解析当前任务的共享工作区键与用户开发规则（仅在挂载 sharedDir 时执行，无挂载时调用方零 await 让出） */
  private async refreshTaskWorkspaceContext(taskId: string, workdir: string): Promise<void> {
    if (!this.getSharedDir) return
    const sharedDir = this.getSharedDir()
    if (!sharedDir) return
    const trimmed = workdir.trim()
    if (trimmed) {
      try {
        const loc = await resolveWorkspaceMemoryLocation(sharedDir, trimmed)
        if (loc?.workspaceKey) this.taskScopes.of(taskId).workspaceKey = loc.workspaceKey
      } catch {}
    }
    try {
      const rules = await getActiveWorkspaceRules(sharedDir, trimmed)
      this.taskScopes.of(taskId).workspaceRules = rules
    } catch {}
  }

  /** 探测领队任务的主工作区是否为大仓并缓存提示（仅主领队且未锁定 sparseDirs 时探测；失败/小仓清空） */
  private async refreshTaskLargeRepoHint(task: Task): Promise<void> {
    const workdir = (task.workdir ?? '').trim()
    if (!workdir || task.parentTaskId || task.council || task.consult || isOfficeTask(task) || task.worktree?.sparseDirs?.length) {
      this.taskScopes.of(task.id).largeRepoHint = undefined
      return
    }
    try {
      const hint = await inspectLargeRepoHint(workdir)
      this.taskScopes.of(task.id).largeRepoHint = hint ?? undefined
    } catch {
      this.taskScopes.of(task.id).largeRepoHint = undefined
    }
  }

  private readableParentTasks(task: Task) {
    return this.hostContext.readableParentTasks(task)
  }

  private familyNotePermission(task: Task): 'manage' | 'readonly' {
    return this.hostContext.familyNotePermission(task)
  }

  private resolveHostContext(task: Task, backend: AgentBackend) {
    return this.hostContext.resolveHostContext(task, backend)
  }

  private resolveTaskFamilyMeta(task: Task): { familyId: string; stageIndex: number; originTask: Task | null; previousStages: string[] } {
    return this.hostContext.resolveTaskFamilyMeta(task)
  }

  /** 运行中家族备注热同步只读快照（不提前推进版本）：仅返回高于已见版本的 4000 字封顶增量块 */
  private peekFamilyNotesDelta(taskId: string): { version: number; deltaText: string } | null {
    const port = this.familyNotesPort
    const task = this.store.get(taskId)
    if (!port || !task) return null
    const snapshot = port.snapshot(this.resolveTaskFamilyMeta(task).familyId)
    if (snapshot.version <= (this.taskScopes.peek(taskId)?.familyNoteVersion ?? -1)) return null
    const deltaText = capFamilyNotesDelta(buildFamilyNotesDeltaBlock(snapshot.notes, snapshot.version))
    return { version: snapshot.version, deltaText }
  }

  /** 仅在消息真实发送成功后推进该任务的家族备注已见版本（防发送失败吞掉未送达更新） */
  private commitFamilyNotesVersion(taskId: string, version: number): void {
    const scope = this.taskScopes.of(taskId)
    if (version > (scope.familyNoteVersion ?? -1)) scope.familyNoteVersion = version
  }

  private buildLiveTurnAnchor(taskId: string, activeReportSeqs?: number[]): string {
    return this.hostContext.buildLiveTurnAnchor(taskId, activeReportSeqs)
  }

  /** 构造绑定当前 Run 与会话的统一回灌管线实例 */
  private createFeedbackPipeline(taskId: string, session: BackendSession, claim: RunClaim): FeedbackPipeline {
    const runState = this.ensureRunFeedbackState(claim)
    const task = this.store.get(taskId)
    const backend = task ? this.backends.get(task.backend) : undefined
    const host = task && backend ? this.resolveHostContext(task, backend) : null
    const transport: 'mcp' | 'prompt' = this.mcpServer.hasRun(taskId, claim.runId) ? 'mcp' : 'prompt'
    const expected = runCondition(claim)
    return new FeedbackPipeline({
      store: this.store,
      expected,
      runState,
      transport,
      workdir: task?.workdir,
      readOnlyWorkspace: !!host?.readOnlyWorkspace,
      isStillActive: () => this.isCurrentRun(claim),
      persistReportCopy: (input) => this.persistFeedbackCopy(input),
      peekFamilyNotesDelta: () => this.peekFamilyNotesDelta(taskId),
      commitFamilyNotesVersion: (version) => this.commitFamilyNotesVersion(taskId, version),
      buildTurnAnchor: () => this.buildLiveTurnAnchor(taskId),
      emitBoundary: ({ feedbackId, channel, text }) => this.emitFeedbackBoundary(taskId, channel, text, expected, feedbackId),
      sendTurn: (prompt) => this.sendTurn(taskId, session, prompt, claim, { skipFamilyNotesDelta: true })
    })
  }

  private childReviewPorts(taskId: string, runId: string, expected: TaskExpectation): ChildReviewPorts {
    return {
      store: this.store,
      runId,
      leaderTaskId: taskId,
      mergedBranch: (childId) => landedTarget(this.runScopes.peek(runId)?.mergeTracker, taskId, this.store.get(childId)),
      recordBarrier: (child, childRunId) => this.dispatchRecovery.recordProtectedBarrier(taskId, child, 'review_started', childRunId),
      applyReview: (childId, verdict, note, childExpected) => this.applyChildReview(childId, verdict, note, childExpected),
      emitAction: (action, text) => this.emitProtocolAction(taskId, action, text, expected)
    }
  }

  private autoMergePorts(): AutoMergeHostPorts {
    return {
      store: this.store,
      pushTask: (id) => this.pushTask(id),
      note: (id, text, expected) => this.note(id, text, expected),
      releaseWorktreeSessions: (workdir) => this.releaseWorktreeSessions(workdir),
      recordIntegrationBarrier: ({ leaderTaskId, child, childRunId }) => {
        this.dispatchRecovery.recordProtectedBarrier(leaderTaskId, child, 'integration_started', childRunId)
      }
    }
  }

  private getOrCreateMergeTracker(taskId: string, runId: string): RunBaseMergeTracker {
    return (this.runScopes.of(taskId, runId).mergeTracker ??= new RunBaseMergeTracker(taskId, runId))
  }

  /** UI「一键重试合并到当前分支」入口（tasks:merge-to-base） */
  async mergeTaskToBase(taskId: string, options?: TaskMergeToBaseOptions): Promise<TaskMergeToBaseExtendedResult> {
    return mergeTaskIntegrationToBase(this.autoMergePorts(), taskId, options)
  }

  private buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined {
    return this.hostContext.buildNativeSystemPrompt(task, backend)
  }

  /** 子单追问资格闸（MCP 追问工具、回灌报告「可追问」标注与 followableChildren 三处共用）：
   *  只讲可行动事实——终态要求、后端续聊能力、会话存活与工作分支元数据，领队据此改派或等待。 */
  private childFollowUpGate(child: Task): { ok: boolean; reason?: string } {
    if (child.investigation || child.suppressIssue) return { ok: false, reason: '只读调查子单不支持追问' }
    if (child.borrow?.mode === 'readonly' && !child.delegateSourceRunId) return { ok: false, reason: '只读编外借调子单不支持追问' }
    if (child.status === 'cancelled') return { ok: false, reason: '已取消子单保留现场，不支持追问' }
    if (child.status !== 'done' && child.status !== 'failed') return { ok: false, reason: '子单尚未终态（仍在执行中），等结果回灌后再追问' }
    const backend = this.backends.get(child.backend)
    if (!backend || backend.supportsResume !== true) return { ok: false, reason: `后端 ${child.backend} 不支持续聊，无法追问（可改派新单）` }
    if (!child.sessionId) return { ok: false, reason: '子单会话已丢失（如应用重启），无法续聊追问（可改派新单）' }
    if (child.worktree?.mergedIntoBranch) return { ok: false, reason: `子单改动已合入 ${child.worktree.mergedIntoBranch}（工作分支已归档），请改派新单基于最新代码继续` }
    if (child.worktree && !child.worktree.branch) return { ok: false, reason: '子单工作树缺少分支元数据，无法在原分支续聊追问' }
    return { ok: true }
  }

  private buildMcpRunBinding(taskId: string, claim: RunClaim, backend: AgentBackend): McpRunBinding {
    // attach* 挂接的服务可能晚于构造、也可能运行中变化：端口一律用 getter / 函数现取
    const self = this
    const { store, dispatchRecovery, delegateLedger, monitorManager, backends, taskScopes, runScopes } = this
    const isCurrentRun = (c: RunClaim) => this.isCurrentRun(c)
    const opts = () => this.opts()
    const note = (id: string, text: string, expected?: TaskExpectation) => this.note(id, text, expected)
    const emitProtocolAction = (id: string, action: ProtocolActionData, text: string, expected?: TaskExpectation) =>
      this.emitProtocolAction(id, action, text, expected)
    const resolveHostContext = (task: Task, b: AgentBackend) => this.resolveHostContext(task, b)
    const resolveTaskFamilyMeta = (task: Task) => this.resolveTaskFamilyMeta(task)
    const ensureRunFeedbackState = (c: RunClaim) => this.ensureRunFeedbackState(c)
    const resolveDelegationBudget = (...args: Parameters<TaskRunner['resolveDelegationBudget']>) => this.resolveDelegationBudget(...args)
    const childFollowUpGate = (child: Task) => this.childFollowUpGate(child)
    const recordDelegateRejection = (...args: Parameters<TaskRunner['recordDelegateRejection']>) => this.recordDelegateRejection(...args)
    return createMcpRunBinding({ taskId, claim, backend }, {
      memoryBudget: { store, note, push: id => this.pushTask(id), isCurrentRun, childFollowUpGate,
        ask: this.ports.memoryApprovalUI ? req => askExternalPermission(taskId, req, this.permissionPorts(),
          { source: 'internal', runId: claim.runId, turnId: String(req.requestId) }) : undefined },
      liveness: {
        dispatchRecovery, delegateLedger, isCurrentRun,
        ensureRunFeedbackState,
        resolveSessionCollabProtocol: (id, mode) => this.resolveSessionCollabProtocol(id, mode),
        touchWatchdog: (id) => this.touchWatchdog(id)
      },
      liveContext: { store, resolveHostContext, resolveTaskFamilyMeta },
      askUser: {
        store,
        dispatchRecovery,
        delegateLedger,
        runFeedbackStates: this.runFeedbackStates,
        isCurrentRun,
        ensureRunFeedbackState,
        emitProtocolAction,
        pushTask: (id) => this.pushTask(id),
        notify: (task, what, body) => this.ports.notify?.(task, what, body)
      },
      contextSnapshot: {
        store,
        dispatchRecovery,
        taskScopes,
        runScopes,
        opts,
        resolveTaskFamilyMeta,
        resolveDelegationBudget,
        childFollowUpGate,
        readableParentTasks: (task) => this.readableParentTasks(task),
        get familyNotesPort() { return self.familyNotesPort },
        get getSharedDir() { return self.getSharedDir },
        get teamEvolution() { return self.teamEvolution },
        get consultService() { return self.consultService },
        get borrowService() { return self.borrowService },
        get innerCouncil() { return self.innerCouncil }
      },
      dispatch: {
        dispatchRecovery,
        delegateLedger,
        childSpawner: this.childSpawner,
        monitorManager,
        isCurrentRun,
        note,
        recordDelegateRejection,
        spawnDelegateChild: (id, call, runId) => this.spawnDelegateChild(id, call, runId),
        registerExternalSpawn: (id, call, child, expected, o) => this.registerExternalSpawn(id, call, child, expected, o)
      },
      followUp: {
        store,
        dispatchRecovery,
        delegateLedger,
        backends,
        monitorManager,
        sessionHost: { releaseWorktreeSessions: (workdir) => this.releaseWorktreeSessions(workdir) },
        mergeTracker: () => runScopes.of(taskId, claim.runId).mergeTracker,
        isCurrentRun,
        note,
        emitProtocolAction,
        emitHostMonitorEvent: (id, event, expected) => this.emitHostMonitorEvent(id, event, expected),
        resolveDelegationBudget,
        childFollowUpGate,
        recordDelegateRejection,
        followUp: (id, content, o) => this.followUp(id, content, o),
        cancel: (id) => this.cancel(id),
        get getTeam() { return self.getTeam }
      },
      review: {
        store,
        dispatchRecovery,
        backends,
        taskScopes,
        resolveHostContext,
        isCurrentRun,
        opts,
        emitProtocolAction,
        childReviewPorts: (id, runId, expected) => this.childReviewPorts(id, runId, expected),
        autoMergePorts: () => this.autoMergePorts(),
        getOrCreateMergeTracker: (id, runId) => this.getOrCreateMergeTracker(id, runId),
        isDispatchIdentityExempt: (task) => this.isDispatchIdentityExempt(task),
        isLeaderCapable: (task, b) => this.isLeaderCapable(task, b),
        ensureSpanProjectionIfCurrent: (ledger, task, spanId, o) => this.ensureSpanProjectionIfCurrent(ledger, task, spanId, o),
        mutateDispatchLedgerBestEffort: (id, spanId, reducer, o) => this.mutateDispatchLedgerBestEffort(id, spanId, reducer, o),
        get teamEvolution() { return self.teamEvolution },
        get fallbackReportsDir() { return self.fallbackReportsDir },
        get innerCouncil() { return self.innerCouncil },
        get consultService() { return self.consultService }
      },
      relay: {
        store,
        dispatchRecovery,
        runScopes,
        isCurrentRun,
        relayBusy: this.handoffPorts.relayBusy,
        flushRelayEvents: id => this.eventPump.flush(id),
        emitProtocolAction,
        get consultService() { return self.consultService }
      },
      familyNotes: {
        taskScopes,
        resolveTaskFamilyMeta,
        emitProtocolAction,
        get familyNotesPort() { return self.familyNotesPort }
      },
      memory: {
        store,
        runScopes,
        isCurrentRun,
        note,
        get getSharedDir() { return self.getSharedDir }
      },
      teamEvolution: {
        isCurrentRun,
        opts,
        note,
        get teamEvolution() { return self.teamEvolution }
      },
      councilBorrow: {
        isCurrentRun,
        opts,
        emitProtocolAction,
        get innerCouncil() { return self.innerCouncil }
      },
      todo: { store, emitProtocolAction }
    })
  }

  private async prepareMcpEndpoint(taskId: string, claim: RunClaim, backend: AgentBackend, mode: 'new' | 'rebind'): Promise<BackendMcpEndpoint | undefined> {
    if (this.resolveDelegationTransport(backend) !== 'mcp') return undefined
    const binding = this.buildMcpRunBinding(taskId, claim, backend)
    return mode === 'rebind'
      ? this.mcpServer.rebindOrRegisterRun(binding)
      : this.mcpServer.registerRun(binding)
  }

  private resolveSessionExtraMcp(
    taskId: string,
    task: Task,
    me: AgentLike | undefined,
    backend: AgentBackend,
    expected: TaskExpectation,
    emitNotes: boolean
  ): BackendExtraMcpServer[] | undefined {
    return this.hostContext.resolveSessionExtraMcp(taskId, task, me, backend, expected, emitNotes)
  }

  private completeTurn(taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim, consultDepth = 0, meetingTurn = false, relayRequested = false): Promise<string> {
    return runCompleteTurn(this.completeTurnPorts, taskId, session, r, claim, consultDepth, meetingTurn, relayRequested)
  }

  private resolvePendingCouncilsTurn(
    taskId: string,
    session: BackendSession,
    claim: RunClaim
  ): Promise<{ handled: boolean; response?: string; delegationText?: string }> {
    return this.councilTurn.resolvePendingCouncilsTurn(taskId, session, claim)
  }

  private executeInvestigateCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly InvestigateCall[],
    depth: number,
    claim: RunClaim,
    wake?: InvestigateBatchWake
  ): Promise<{ handled: boolean; finalText: string; scanTexts: string[] }> {
    return this.investigateTurn.executeInvestigateCalls(taskId, session, rawCalls, depth, claim, wake)
  }

  private executeBorrowCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly BorrowCall[],
    claim: RunClaim,
    canRouteEditToDelegation: boolean
  ): Promise<{ handled: boolean; recheck?: boolean; abandoned?: boolean; response?: string; delegationText?: string }> {
    return this.borrowTurn.executeBorrowCalls(taskId, session, rawCalls, claim, canRouteEditToDelegation)
  }

  private executeConsultCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly ConsultCall[],
    consultMode: ConsultMode,
    consultDepth: number,
    claim: RunClaim
  ): Promise<{ handled: boolean; response: string; delegationText: string }> {
    return this.consultTurn.executeConsultCalls(taskId, session, rawCalls, consultMode, consultDepth, claim)
  }

  /** 子单是否已到真实终局（§11.2 / §17.2）：queued/running 以及挂着自动重试退避的 failed 均仍在途，严禁盖送达戳 */
  private isChildTerminalSettled(child: Task): boolean {
    return child.status === 'done' || child.status === 'cancelled'
      || (child.status === 'failed' && !this.hasPendingRetry(child.id))
  }

  /** 记下子单报告送达领队的时间。始终核验子单处于真实终局（§17.2 绝不给 queued/running/重试中盖戳）并按条件期望落盘
   *  （无 runId 的排队取消回执同样绑定完整版本期望），发送期间子单若已被续聊或重跑成新一轮，旧回执绝不盖到新运行上。 */
  private markChildReportDelivered(childId: string, runId?: string, expected?: TaskExpectation): boolean {
    const child = this.store.get(childId)
    if (!child || child.delegateDeliveredAt || !this.isChildTerminalSettled(child)) return false
    const condition: TaskExpectation = expected
      ? { ...expected, status: expected.status ?? child.status }
      : {
          status: child.status,
          runId,
          executionOwner: child.executionOwner,
          attempt: child.attempt,
          endedAt: child.endedAt
        }
    if (condition.status !== 'done' && condition.status !== 'failed' && condition.status !== 'cancelled') return false
    if (!this.store.matches(childId, condition)) return false
    return !!this.store.updateIf(childId, condition, { delegateDeliveredAt: Date.now() })
  }

  private undeliveredInvestigations(task: Task): Task[] {
    return this.investigationTracking.undeliveredInvestigations(task)
  }

  private lateInvestigationRawText(child: Task): string {
    return this.investigationTracking.lateInvestigationRawText(child)
  }

  private workerNameOf(child: Task): string {
    return (this.getTeam?.() ?? []).find((agent) => agent.id === child.agentId)?.name
      || child.title.split(':')[0]?.trim()
      || child.backend
  }

  private handleContinue(taskId: string, task: Task, scanTexts: string[], finalText: string, claim?: RunClaim, relayRequested = false): HandoffOutcome {
    return runHandleContinue(this.handoffPorts, taskId, task, scanTexts, finalText, claim, relayRequested)
  }

  private settleRelayConclusion(taskId: string, task: Task, handedOff: boolean, scanTexts: string[], finalText: string, claim: RunClaim): string {
    return runSettleRelayConclusion(this.relayConclusionPorts, taskId, task, handedOff, scanTexts, finalText, claim)
  }

  /** 首跑与续聊认领提交后的共用准备。全程同步：非 MCP 后端从认领到 backend.start 之间不得让出。
   *  session='new' 重新采样协议快照；'reuse' 沿用，并接管仍在内存的空闲会话。 */
  private openClaimedRun(claim: RunClaim, backend: AgentBackend, session: 'new' | 'reuse', opts?: { resetArchive?: boolean }) {
    const { taskId, runId } = claim
    const replaced = this.kernel.claimOf(taskId)
    this.kernel.setClaim(taskId, claim)
    if (session === 'reuse') this.kernel.adoptIdleSessionClaim(taskId, claim)
    if (replaced && replaced.runId !== runId) this.claimWaiters.notify(replaced.runId)
    const collabProtocol = this.resolveSessionCollabProtocol(taskId, session)
    const reservedTicket = this.dispatchRecovery.reserveRecoveryTicket(taskId, runId, backend)
    const feedback = this.openRunFeedbackState(claim, opts)
    // 重新进入执行：终态收尾登记重置，再次终态时收尾钩子照常执行
    this.pipeline.reopen(taskId)
    return { collabProtocol, reservedTicket, feedback }
  }

  /** 认领后、回合开始前抛错。按 runId 限定的资源无论是否换手都释放；任务级收尾只在仍持有本 claim 时执行。
   *  返回抛错时是否仍持有本 claim。 */
  private async failLaunch(claim: RunClaim, error: string, opts?: { closeSession?: boolean }): Promise<boolean> {
    const { taskId, runId } = claim
    this.endRun(taskId, runId, { abortFeedback: true })
    this.kernel.dropLaunchHandleForClaim(taskId, claim)
    if (!this.isCurrentRun(claim)) return false
    this.disarmWatchdog(taskId)
    if (opts?.closeSession) {
      try { await this.closeSession(taskId, runIdentity(claim)) }
      catch (closeError) { console.error('[TaskRunner] Could not close session after launch failure', closeError) }
    }
    try { this.failTask(taskId, error, claim) }
    catch (persistError) { console.error('[TaskRunner] Could not persist launch failure', persistError) }
    this.kernel.dropClaimIfCurrent(taskId, claim)
    return true
  }

  /** 回合失败后处置会话，返回是否保留。后台等待触顶或监测降级只释放逻辑等待：
   *  关会话会连带杀掉仍在跑的后台子进程，也不得自动重试。清理出错只留日志，不能挡住随后的失败终态。 */
  private async releaseFailedSession(claim: RunClaim, endReason: BackendTurnEndReason | undefined): Promise<boolean> {
    const keepSession = isBackgroundWaitEnd(endReason)
    try {
      if (keepSession) {
        await this.eventPump.close(claim.taskId)
        this.kernel.clearRetry(claim.taskId)
      } else {
        await this.closeSession(claim.taskId, runIdentity(claim))
      }
    } catch (error) {
      console.error('[TaskRunner] Could not release failed session', claim.taskId, error)
    }
    return keepSession
  }

  /** 回合失败：先处置会话，再落失败终态 */
  private async failTurn(claim: RunClaim, error: string, endReason: BackendTurnEndReason | undefined): Promise<{ failed: boolean; sessionKept: boolean }> {
    const sessionKept = await this.releaseFailedSession(claim, endReason)
    return { failed: this.failTask(claim.taskId, error, claim, endReason ? { endReason } : undefined), sessionKept }
  }

  /** 执行流结束时收回合：仍归本运行且没收到终态，先提交待落盘事件再作废回合，否则已接受的进展随批次丢失。
   *  启动句柄按运行身份清账，漏清会让 isIdle 永久为 false。 */
  private async closeFlowTurn(claim: RunClaim, router: SessionTurnRouter | undefined, turnStampId: string | undefined): Promise<void> {
    if (this.isCurrentRun(claim) && router?.hasOpenTurn()) await this.eventPump.close(claim.taskId)
    this.kernel.dropLaunchHandleForClaim(claim.taskId, claim)
    router?.abandonTurn(turnStampId)
  }

  /** 异常退出没走 onWaitEnd 时，清掉残留的挂起态 */
  private clearLeftoverSuspension(claim: RunClaim): void {
    if (this.isCurrentRun(claim) && this.store.get(claim.taskId)?.suspended) {
      this.store.updateIf(claim.taskId, runCondition(claim), { suspended: undefined })
    }
  }
  /** 启动前要刷新的工作区规则与大仓提示。返回待等待的步骤，没有就是空表：调用方不会因此多让出一次 */
  private contextRefreshes(task: Task): Array<() => Promise<void>> {
    const steps: Array<() => Promise<void>> = []
    if (this.getSharedDir) steps.push(() => this.refreshTaskWorkspaceContext(task.id, task.workdir))
    if ((task.workdir ?? '').trim() && !task.parentTaskId && !task.council && !task.consult && !isOfficeTask(task) && !task.worktree?.sparseDirs?.length) {
      steps.push(() => this.refreshTaskLargeRepoHint(task))
    } else {
      this.taskScopes.of(task.id).largeRepoHint = undefined
    }
    return steps
  }

  /** 首跑、续聊重建、隔离回合共用的后端启动。调用到 backend.start 之间同步。
   *  启动期间换手、关机或会议停止时，晚到的会话由 executor 关闭，不会装到新运行名下。 */
  private async launchSession(claim: RunClaim, launch: SessionLaunch): Promise<BackendSession> {
    const { taskId } = claim
    const { task, me, backend, turn, timeout } = launch
    if (this.shuttingDown || !this.isCurrentRun(claim)) throw new Error('Task execution was cancelled')
    if (!this.kernel.hasActiveWatchdog(taskId)) {
      const expired = await timeout
      throw new Error(expired.error || '回合超时')
    }
    let observation: ReturnType<PredictionRunModels['observe']>
    const session = await this.executor.start(() => {
      const model = task.council?.model ?? me?.model
      const resolved = this.resolveConnection(task.agentId, task.council)
      observation = this.predictionRunModels.observe(task, me, backend.id, model, resolved?.preset, launch.thinking, claim, turn.stamp, launch.events)
      const autoCompact = autoCompactFor(this.opts().autoCompact, backend.id)
      return backend.start({
        ...(autoCompact ? { autoCompact } : {}),
        idleTimeoutMs: this.backendIdleBudgetMs(taskId),
        prompt: launch.prompt,
        workdir: this.store.backendCwd(launch.cwdTask, backend.resumeRequiresSameCwd),
        mode: this.opts().mode,
        ...(backend.id === 'codex' && this.opts().codexControlled ? { codexControlled: true } : {}),
        model,
        thinking: launch.thinking,
        thinkingProtocol: me?.thinkingProtocol,
        connection: resolved?.connection,
        ...(launch.systemPrompt ? { systemPrompt: launch.systemPrompt } : {}),
        ...(launch.mcpEndpoint ? { mcpEndpoint: launch.mcpEndpoint } : {}),
        ...(launch.extraMcpServers ? { extraMcpServers: launch.extraMcpServers } : {}),
        taskId,
        resumeSessionId: launch.resumeSessionId,
        ...(launch.forkFromSessionId ? { forkFromSessionId: launch.forkFromSessionId } : {}),
        turn: turn.stamp,
        events: observation?.events ?? launch.events
      })
    },
      timeout,
      () => !this.shuttingDown && this.isCurrentRun(claim)
        && this.lifecycle(taskId).accepts(turn.token) && this.meetingGuardAllows(task),
      `${taskId}:${claim.runId}`
    )
    observation?.remember(session)
    return session
  }

  /** 会话先持久绑定到本运行，成功后才装入内存；绑定不上就关掉它并返回 false */
  private async bindSession(claim: RunClaim, started: { session: BackendSession; router: SessionTurnRouter; generation: number; workdir: string }): Promise<boolean> {
    const { session } = started
    let bound: Task | undefined
    try {
      bound = this.store.updateIf(claim.taskId, runCondition(claim), session.sessionId ? { sessionId: session.sessionId } : {})
    } catch (error) {
      await this.closeLateSession(session, claim)
      throw error
    }
    if (!bound) {
      await this.closeLateSession(session, claim)
      return false
    }
    this.kernel.installSession({ taskId: claim.taskId, ...started })
    return true
  }

  /**
   * Send one follow-up and return the exact turn payload, including prior messages.
   * 等待全程由空转看门狗护送：有事件就续命；真超时时先停回合再返回错误，
   * 后端不会留一个还在跑的僵尸回合跟下一次操作抢会话。
   * `expected` 只接受本 runner 已提交的运行身份：外部传入的 runId 必须能解析到
   * 该次认领，否则视为已被新运行取代，不再驱动会话。
   *
   * 每个回合在这里拿到**自己的**不可变身份（新 generation + 新 stamp）；不会去改写
   * 任何既有回合的身份对象，旧回调因此不可能被"续命"成新回合的回调。
   */
  private async startIsolatedTurn(taskId: string, content: string | (() => string | null), claim: RunClaim, turnOpts?: { thinking?: ThinkingLevel }): Promise<BackendTurnResult> {
    if (this.shuttingDown) return { ok: false, response: '', error: '运行器正在关闭' }
    const task = this.store.get(taskId)
    const backend = task && this.backends.get(task.backend)
    if (!task || !backend || !this.isCurrentRun(claim)) return { ok: false, response: '', error: 'Task execution is no longer active' }
    const previous = this.kernel.sessionOf(taskId)
    const resumeSessionId = task.sessionId || previous?.sessionId
    if (!resumeSessionId) return { ok: false, response: '', error: TURN_ISOLATION_REQUIRED }
    // 诚实降级：后端没有恢复通路时， resumeSessionId 只会被它静默忽略、开一个新会话
    // 冒充恢复成功——在拆掉旧连接之前就拒绝，按可行动报错落败
    if (!backend.supportsResume) return { ok: false, response: '', error: RESUME_UNSUPPORTED_MESSAGE }
    if (previous) {
      this.kernel.dropInstalledSession(taskId, 'replaced')
      this.kernel.dropLaunchHandle(taskId)
      await awaitCleanup(() => previous.stop())
      await awaitCleanup(() => previous.detach ? previous.detach() : previous.close())
    }
    if (!this.isCurrentRun(claim)) return { ok: false, response: '', error: 'Task execution is no longer active' }

    const generation = this.bumpTurnGen(taskId)
    const life = this.lifecycle(taskId)
    const router = new SessionTurnRouter()
    const channel = this.sessionChannel(router)
    const turn = this.openTurn(taskId, router, claim, generation, undefined)
    let unregister: () => void = () => {}
    const result = new Promise<BackendTurnResult>((resolve) => {
      unregister = life.registerResume(turn.token, (value) => resolve(value as BackendTurnResult))
    })
    const sentinel = this.idleSentinel(taskId)
    const me = (this.getTeam?.() ?? []).find((agent) => agent.id === task.agentId)
    const effectiveThinking = turnOpts?.thinking ?? resolveStaticThinking(task, me)
    // 实际运行走执行流节点（Start→Running）：启动竞态与回合执行各自成节点，节点在途账
    // 接管线账本（`${taskId}:node:*`），流级收尾端口承接原 finally 的全部语义。
    type IsolatedState = FlowState & { turnResult?: BackendTurnResult; errorEndReason?: BackendTurnEndReason }
    const state: IsolatedState = {}
    const ports: ExecutionPorts<IsolatedState> = {
      start: async (ctx) => {
        for (const refresh of this.contextRefreshes(task)) await refresh()
        const systemPrompt = this.buildNativeSystemPrompt(task, backend)
        // 非 MCP 后端绝不引入额外 microtask yield，保持 claimRun → backend.start 同 tick 同步启动时序
        const mcpEndpoint = this.resolveDelegationTransport(backend) === 'mcp'
          ? await this.prepareMcpEndpoint(taskId, claim, backend, 'new')
          : undefined
        const extraMcpServers = this.resolveSessionExtraMcp(taskId, task, me, backend, runCondition(claim), false)
        // B4：在异步清理/建连完成后、调用 backend.start 前零 await 同步复验并组装最终正文
        const prompt = typeof content === 'function' ? content() : content
        if (prompt === null) {
          state.turnResult = { ok: true, response: '' }
          ctx.interrupted = { reason: 'empty-content' }
          return
        }
        this.runtimeStatus.setPhase(taskId, 'starting', { runId: claim.runId, detail: `启动隔离会话 ${backend.id}` })
        const session = await this.launchSession(claim, {
          task, me, backend, prompt, systemPrompt, mcpEndpoint, extraMcpServers, resumeSessionId,
          cwdTask: task,
          thinking: effectiveThinking,
          turn,
          events: channel,
          timeout: sentinel.timeout
        })
        if (!await this.bindSession(claim, { session, router, generation, workdir: task.workdir })) {
          throw new Error('Task execution is no longer active')
        }
        this.runtimeStatus.setPhaseIf(taskId, (cur) => !cur || cur.group === 'prepare', 'thinking', { runId: claim.runId, clearReply: true })
        // P-2：同 claim 重装会话后按收编结果重建尚未被委派循环取走的收编等待登记
        this.dispatchRecovery.rehydrateAdoptedSpawnsForRun(taskId, claim)
      },
      runTurn: async () => {
        state.turnResult = await Promise.race([result, sentinel.timeout])
      }
    }
    const flow = await this.flowEngine.run<IsolatedState>(taskId, [new StartNode(ports), new RunningNode(ports)], state, {
      onFlowEnd: async (ctx, error) => {
        if (error !== undefined) state.errorEndReason = readTurnEndReason(error)
        sentinel.cancel()
        if (life.generation === generation) unregister()
        await this.closeFlowTurn(claim, router, turn.stamp.id)
      }
    })
    if (state.turnResult !== undefined) return state.turnResult
    return {
      ok: false,
      response: '',
      error: flow.error ?? 'Task execution is no longer active',
      ...(state.errorEndReason ? { endReason: state.errorEndReason } : {})
    }
  }

  private async sendTurnInternal(
    taskId: string,
    session: BackendSession,
    content: string | (() => string | null),
    expected?: string | RunClaim,
    turnOpts?: { thinking?: ThinkingLevel; thinkingProtocol?: string; skipFamilyNotesDelta?: boolean; allowDisconnectRecovery?: boolean }
  ): Promise<BackendTurnResult & { hadSideEffects?: boolean }> {
    if (this.shuttingDown) {
      return { ok: false, response: '', error: '运行器正在关闭' }
    }
    const claim = this.claimForRun(taskId, expected)
    const installed = this.kernel.sessionOf(taskId)
    if (!claim || !this.store.matches(taskId, runCondition(claim)) || !installed) {
      return { ok: false, response: '', error: 'Task execution is no longer active' }
    }
    session = installed
    const router = this.kernel.routerOf(session)
    if (!router) return { ok: false, response: '', error: TURN_ISOLATION_REQUIRED, delivery: 'not_sent' }
    // A task owns at most one provider turn. This also prevents a delayed
    // orchestration callback from replacing the waiter for a live turn.
    const life = this.lifecycle(taskId)
    if (life.pendingResume) {
      return { ok: false, response: '', error: 'Task already has an active turn' }
    }
    let effectiveTurnOpts = turnOpts
    if (!effectiveTurnOpts?.thinking && this.takeDoomEscalation(taskId)) {
      const escalated = this.store.get(taskId)?.thinking
      if (escalated && isThinkingLevel(escalated)) effectiveTurnOpts = { ...effectiveTurnOpts, thinking: escalated }
    }
    // 回合覆盖档位时把 agent 的思考协议一并带给适配器：同会话热切档位要按同一张词表换算
    if (effectiveTurnOpts?.thinking && !effectiveTurnOpts.thinkingProtocol) {
      const protocol = (this.getTeam?.() ?? []).find((agent) => agent.id === this.store.get(taskId)?.agentId)?.thinkingProtocol
      if (protocol) effectiveTurnOpts = { ...effectiveTurnOpts, thinkingProtocol: protocol }
    }
    // 运行中家族备注热同步（仅在非统一管线直发时自动附带；仅发送成功后推进已见版本，同时兼容同步延迟工厂）
    const familyDelta = effectiveTurnOpts?.skipFamilyNotesDelta ? null : this.peekFamilyNotesDelta(taskId)
    const contentWithFamilyDelta: string | (() => string | null) = familyDelta?.deltaText
      ? (typeof content === 'function'
          ? () => {
              const raw = content()
              return raw === null ? null : `${raw}\n\n${familyDelta.deltaText}`
            }
          : `${content}\n\n${familyDelta.deltaText}`)
      : content
    if (!this.sessionMayOpenNewTurn(session)) {
      const isolatedRes = await this.startIsolatedTurn(taskId, contentWithFamilyDelta, claim, effectiveTurnOpts)
      if (isolatedRes.ok && familyDelta !== null) this.commitFamilyNotesVersion(taskId, familyDelta.version)
      return isolatedRes
    }
    // B4：在真正调用 session.send 前零 await 同步复验并组装最终正文；无内容可发时直接返回不启动回合
    const outbound = typeof contentWithFamilyDelta === 'function' ? contentWithFamilyDelta() : contentWithFamilyDelta
    if (outbound === null) {
      return { ok: true, response: '' }
    }
    // 换代先作废在飞回合（含"没有终态就被放弃"的判定），再开启已证明可复用的连接。
    const gen = this.bumpTurnGen(taskId)
    // 断链恢复副作用证据（在 abandonTurn 销毁事件批之前实时捕获）：
    // 任何工具调用事件、非空正文/终态输出，或写/副作用类 MCP 工具调用，均判定本回合已产生副作用，禁止自动重发。
    const runState = this.runFeedbackStates.get(taskId)
    const mcpMutBefore = runState && runState.runId === claim.runId ? runState.mcpMutationSeq : 0
    let observedOutputOrTool = false
    const observeTurnEvent = (event: RunnerEvent) => {
      if (
        event.kind === 'tool'
        || (event.kind === 'text' && Boolean(event.text?.trim()))
        || (event.kind === 'final' && Boolean(event.text?.trim()))
      ) {
        observedOutputOrTool = true
      }
    }
    const turn = this.openTurn(taskId, router, claim, gen, router.owner, undefined, observeTurnEvent)
    let settleTurn: (v: BackendTurnResult) => void = () => {}
    let unregisterResume: () => void = () => {}
    const settled = new Promise<BackendTurnResult>((resolve) => {
      settleTurn = resolve
      unregisterResume = life.registerResume(turn.token, (v) => resolve(v as BackendTurnResult))
    })
    let idleFired: number | undefined
    const { timeout, cancel } = this.idleSentinel(taskId, (budget) => { idleFired = budget })
    let primaryResult: BackendTurnResult
    try {
      // 零预算（budgetMs=0 / totalMs=0）在 idleSentinel 武装期同步到期或关机/失效时，
      // 严禁在 stop 之后继续调用 session.send（杜绝 stop → send 倒序）
      if (this.shuttingDown || idleFired !== undefined || !this.kernel.hasActiveWatchdog(taskId) || !life.accepts(turn.token)) {
        const result = await Promise.race([timeout, settled])
        return result ?? { ok: false, response: '', error: '回合已失效' }
      }
      this.runtimeStatus.clearTurnTools(taskId, claim.runId)
      const curPhase = this.runtimeStatus.get(taskId)?.phase
      if (curPhase !== 'delivering_feedback' && curPhase !== 'rechecking_relay') {
        this.runtimeStatus.setPhase(taskId, 'thinking', { runId: claim.runId, clearReply: true })
      }
      // send 不阻塞裁决：立即失败（连接已死等）要马上浮出，不能干等空转上限；
      // 看门狗触发的 stop 会让 send 以 reject 收尾，统一按超时语义上报
      this.predictionRunModels.beginSend(session, claim, turn.stamp, effectiveTurnOpts?.thinking)
      const onSendFailure = (e: unknown) => {
        // 只有这一回合自己的失败才作废它；迟到的 reject 不得连累后继回合
        router.abandonTurn(turn.stamp.id)
        const endReason = readTurnEndReason(e)
        settleTurn(
          idleFired !== undefined
            ? turnTimeoutError(idleFired)
            : { ok: false, response: '', delivery: readTurnDelivery(e), error: e instanceof Error ? e.message : String(e), ...(endReason ? { endReason } : {}) }
        )
      }
      try {
        void session.send(outbound, turn.stamp, { ...effectiveTurnOpts, idleTimeoutMs: this.backendIdleBudgetMs(taskId) }).catch(onSendFailure)
      } catch (e) { onSendFailure(e) }
      const result = await Promise.race([settled, timeout])
      primaryResult = result ?? { ok: false, response: '', error: '回合已失效' }
    } finally {
      cancel()
      // 已放弃回合（预算超时后被护栏的）不得清理后继回合的等待句柄；
      // lifecycle generation 守卫只允许清理属于自己的那一回合。
      if (life.generation === gen) unregisterResume()
      // 一次性 CLI 也会在 session.send 里回调 onLaunch（followUp 走 liveSession 的路径
      // 从不清账 → isIdle 永久 false）。按本回合身份精确清账并撤销回合记录：正常结束时
      // onTurnEnd 已 router.closeTurn，此处幂等无副作用；send reject / 看门狗超时时
      // 立即收口本回合（含其事件批）。
      this.kernel.dropLaunchHandleForTurn(taskId, turn.stamp.id)
      router.abandonTurn(turn.stamp.id)
    }

    if (primaryResult.ok) {
      if (familyDelta !== null) this.commitFamilyNotesVersion(taskId, familyDelta.version)
      return primaryResult
    }

    const hadSideEffects = observedOutputOrTool
      || (!!runState && runState.runId === claim.runId && runState.mcpMutationSeq > mcpMutBefore)
    const recover = idleFired === undefined && effectiveTurnOpts?.allowDisconnectRecovery !== false
      && canRecoverDisconnect({ ...primaryResult, hadSideEffects })
    if (recover && this.isCurrentRun(claim) && !relayHold(this.store.list(), taskId)) {
      const latestTask = this.store.get(taskId)
      const backend = latestTask ? this.backends.get(latestTask.backend) : undefined
      const resumeSessionId = latestTask?.sessionId || session.sessionId
      if (backend?.supportsResume && resumeSessionId) {
        // 安全单次断链自动恢复：同 Run 复用 RunFeedbackState（不重发 agentdeck.feedback 边界事件、不切重复回合）
        this.note(taskId, '⟳ 会话连接中断（已确认本次请求未受理），自动重建隔离会话重试一次…', runCondition(claim))
        const recovered = await this.startIsolatedTurn(taskId, contentWithFamilyDelta, claim, effectiveTurnOpts)
        if (recovered.ok && familyDelta !== null) this.commitFamilyNotesVersion(taskId, familyDelta.version)
        return recovered
      }
    }

    return { ...primaryResult, hadSideEffects }
  }

  async sendTurn(taskId: string, session: BackendSession, content: string | (() => string | null), expected?: string | RunClaim, turnOpts?: { thinking?: ThinkingLevel; thinkingProtocol?: string; skipFamilyNotesDelta?: boolean }): Promise<BackendTurnResult> {
    const res = await this.sendTurnInternal(taskId, session, content, expected, turnOpts)
    return {
      ok: res.ok,
      response: res.response,
      ...(res.delivery !== undefined ? { delivery: res.delivery } : {}),
      ...(res.delegationText !== undefined ? { delegationText: res.delegationText } : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
      ...(res.endReason !== undefined ? { endReason: res.endReason } : {})
    }
  }

  /**
   * 总结轮通路（独立实现）：对已终态子单的存活会话追加一轮 prompt→reply，供委派循环
   * 在全文双落之后换取压缩总结。有意独立于 sendTurn——子单已终态、claim 已释放，
   * running 闸门必然拒绝；本通路直接在既有会话路由上登记一个一次性回合记录，回复只经
   * 本方法返回值交给调用方：不落任务事件、不改终态、不写 store，也不触碰派单去重/
   * 归属交接/建树清理边界（委派协议 summary 层，见 delegate.ts 的 DelegationContext）。
   * 返回 null = 无存活会话或连接无法证明回合归属（非 turnScoped / 已弃用 / 恢复挂起）；
   * 回合超时按失败裁决，并取消在飞请求（session.stop）+ 退役连接（不可复用）——适配器
   * 单槽在飞，迟到响应会顶着「当前回合」身份投递给同连接的下个回合，必须让追问改走
   * resume 重建；被顶掉/退役的旧回合由 onRevoked 立即收口，不等预算。
   */
  async sendChildSummaryTurn(childId: string, content: string): Promise<BackendTurnResult | null> {
    const session = this.kernel.sessionOf(childId)
    const router = session ? this.kernel.routerOf(session) : undefined
    if (!session || !router || session.turnScoped !== true || !router.mayOpenNewTurn()) return null
    if (this.lifecycle(childId).pendingResume) return null
    const seq = router.nextSeq()
    const stamp: BackendTurnStamp = Object.freeze({
      seq,
      id: `turn_summary_${childId}_${this.kernel.nextTurnSeq()}_${Math.random().toString(36).slice(2, 8)}`
    })
    let settle: (r: BackendTurnResult) => void = () => {}
    let summarySettled = false
    const settled = new Promise<BackendTurnResult>((resolve) => { settle = resolve })
    let summaryMonitor: ReturnType<typeof openTurnSettleMonitor> | undefined
    const record: TurnRecord = {
      taskId: childId,
      seq,
      stamp,
      generation: -1,
      claim: { taskId: childId, runId: this.store.get(childId)?.runId ?? '' },
      token: Object.freeze({ generation: -1, sessionOwner: session.sessionId }),
      events: {
        onEvent: () => {},
        onTurnActivity: () => { summaryMonitor?.noteActivity('attributed-message') },
        onHeartbeat: () => { summaryMonitor?.noteHeartbeat() },
        // 总结回合同样遵守单裁决者：适配器申请回合监测时直接代理到 summaryMonitor，零第二套局部定时器
        onTurnMonitorStart: () => ({
          monitorId: summaryMonitor?.monitorId ?? `summary:${childId}:${stamp.id}`,
          noteActivity: (evidenceKind, detail) => summaryMonitor?.noteActivity(evidenceKind, detail),
          noteHeartbeat: (detail) => summaryMonitor?.noteHeartbeat(detail),
          pause: () => summaryMonitor?.pause(),
          resume: () => summaryMonitor?.resume(),
          finish: () => {}
        }),
        onTurnEnd: (r) => { summarySettled = true; router.closeTurn(stamp.id); settle(r) }
      },
      // 被顶掉（后继回合接管/连接退役）时立即落败等待方：撤销不等预算兜底
      onRevoked: () => { summarySettled = true; settle({ ok: false, response: '', error: '总结回合被撤销：会话被后继回合接管' }) },
      // 辅助回合：子单已 done、claim 已释放，绝不继承运行归属（否则 onLaunch 会被
      // 误判孤儿而强杀总结轮进程/泄漏 executorCleanups）
      auxiliary: true
    }
    // 入口检查到 openTurn 之间零 await：同会话单在飞回合的互斥在这个同步段内闭合
    router.openTurn(record)
    // 预算计时与发起 send 同时启动：M6 接入宿主统一 MonitorManager('turn')，零手写定时器——
    // 终态、发送失败、预算、关机/降级四者竞速；超时收口见 finally。
    const budget = Math.min(this.turnBudgetMs(childId), SUMMARY_TURN_BUDGET_MS)
    let timedOut = false
    let summaryReleased = false
    let resolveSummaryTimeout: (r: BackendTurnResult) => void = () => {}
    const timeout = new Promise<BackendTurnResult>((resolve) => { resolveSummaryTimeout = resolve })
    summaryMonitor = openTurnSettleMonitor({
      scope: 'summary-turn',
      idleMs: budget,
      totalMs: budget,
      onTimeout: () => {
        timedOut = true
        resolveSummaryTimeout(turnTimeoutError(budget))
      },
      onReleased: () => {
        summaryReleased = true
        resolveSummaryTimeout({ ok: false, response: '', error: '总结回合等待已释放' })
      }
    }, {
      manager: this.monitorManager,
      identity: { taskId: childId, ...(record.claim.runId ? { runId: record.claim.runId } : {}), turnId: stamp.id },
      targetId: `summary:${childId}:${stamp.id}`,
      hostInstanceId: 'summary-turn-local'
    })
    try {
      if (this.shuttingDown || timedOut || summaryReleased) {
        return await Promise.race([timeout, settled])
      }
      // send 不阻塞裁决：立即失败先 settle（失败原因直达调用方）再撤销本回合记录；
      // 悬挂/慢速 resolve 不得拖住预算竞速，迟到的 reject 只作废仍在表中的自己
      // 总结轮属于压缩辅助回合，强制 low 档提速省费
      void session.send(content, stamp, { thinking: 'low' }).catch((e) => {
        summarySettled = true
        settle({ ok: false, response: '', error: e instanceof Error ? e.message : String(e) })
        router.abandonTurn(stamp.id)
      })
      return await Promise.race([settled, timeout])
    } finally {
      // 超时或非关机外部降级/释放（summaryReleased 且回合尚未正常收口）均必须收口在飞请求并清理路由槽：
      // ① 摘除 router.openTurn（否则 hasOpenTurn 永久为 true，阻塞复用与工作树会话释放）；
      // ② 取消在飞请求（session.stop）并退役连接（router.retire('replaced')），防迟到响应污染下个回合。
      if (timedOut || (summaryReleased && !summarySettled)) {
        router.abandonTurn(stamp.id)
        void session.stop().catch(() => {})
        router.retire('replaced')
      } else {
        router.abandonTurn(stamp.id)
      }
      summaryMonitor.finish(timedOut || summaryReleased ? 'released' : 'settled', 'disposed')
    }
  }

  /** 执行一个任务（首回合）。实现见 runner/first-run/；不加 async，避免多出微任务 */
  private run(taskId: string): Promise<void> {
    if (transferredWorkerIds(this.store.list()).has(taskId)) return Promise.resolve()
    return runFirstTurn(this.firstRunPorts(), taskId)
  }

  private firstRunPorts(): FirstRunPorts {
    const self = this
    const isCurrentRun = (claim: RunClaim | undefined) => this.isCurrentRun(claim)
    const note = (taskId: string, text: string, expected?: TaskExpectation) => this.note(taskId, text, expected)
    const pushTask = (taskId: string) => this.pushTask(taskId)
    const buildNativeSystemPrompt = (task: Task, backend: AgentBackend) => this.buildNativeSystemPrompt(task, backend)
    return {
      claim: {
        get shuttingDown() { return self.shuttingDown },
        store: this.store,
        doomWindows: this.doomWindows,
        backends: this.backends,
        requestSpans: this.requestSpans,
        enforceMeetingGuard: (task) => this.enforceMeetingGuard(task),
        failTask: (taskId, error) => this.failTask(taskId, error),
        pushTask,
        newRunId: (taskId) => this.newRunId(taskId),
        resolveDelegationTransport: (backend) => this.resolveDelegationTransport(backend),
        openClaimedRun: (claim, backend, session, opts) => this.openClaimedRun(claim, backend, session, opts),
        bindInvestigationRun: (task, runId) => this.bindInvestigationRun(task, runId),
        recordChildDispatchAttempt: (claimed, runId, kind, opts) => this.recordChildDispatchAttempt(claimed, runId, kind, opts),
        recordUser: (...args) => recordRelayInput(this.store, this.pushEvent.bind(this), ...args)
      },
      prompt: {
        store: this.store,
        taskScopes: this.taskScopes,
        get getSharedDir() { return self.getSharedDir },
        get teamEvolution() { return self.teamEvolution },
        get familyNotesPort() { return self.familyNotesPort },
        opts: () => this.opts(),
        note
      },
      triage: {
        store: this.store,
        get triageAssessor() { return self.triageAssessor },
        touchWatchdog: (taskId) => this.touchWatchdog(taskId),
        isCurrentRun,
        note,
        pushTask
      },
      launch: {
        store: this.store,
        get getSharedDir() { return self.getSharedDir },
        dispatchRecovery: this.dispatchRecovery,
        isCurrentRun,
        note,
        pushTask,
        ensureTaskIntegrationBaseline: (taskId, task, claim) => this.ensureTaskIntegrationBaseline(taskId, task, claim),
        refreshTaskWorkspaceContext: (taskId, workdir) => this.refreshTaskWorkspaceContext(taskId, workdir),
        buildNativeSystemPrompt,
        prepareMcpEndpoint: (taskId, claim, backend, mode) => this.prepareMcpEndpoint(taskId, claim, backend, mode),
        resolveSessionExtraMcp: (taskId, task, me, backend, expected, emitNotes) => this.resolveSessionExtraMcp(taskId, task, me, backend, expected, emitNotes),
        launchSession: (claim, launch) => this.launchSession(claim, launch),
        bindSession: (claim, started) => this.bindSession(claim, started)
      },
      store: this.store,
      get getSharedDir() { return self.getSharedDir },
      flowEngine: this.flowEngine,
      mcpServer: this.mcpServer,
      dispatchRecovery: this.dispatchRecovery,
      runtimeStatus: this.runtimeStatus,
      opts: () => this.opts(),
      isCurrentRun,
      pushTask,
      bumpTurnGen: (taskId) => this.bumpTurnGen(taskId),
      sessionChannel: (router) => this.sessionChannel(router),
      openTurn: (taskId, router, claim, generation, session, settle) => this.openTurn(taskId, router, claim, generation, session, settle),
      contextRefreshes: (task) => this.contextRefreshes(task),
      resolveHostContext: (task, backend) => this.resolveHostContext(task, backend),
      buildNativeSystemPrompt,
      resolveTaskFamilyMeta: (task) => this.resolveTaskFamilyMeta(task),
      armDelegateSniffer: (taskId, opts) => this.armDelegateSniffer(taskId, opts),
      idleSentinel: (taskId) => this.idleSentinel(taskId),
      failTurn: (claim, error, endReason) => this.failTurn(claim, error, endReason),
      maybeAutoRetry: (taskId, claim) => this.maybeAutoRetry(taskId, claim),
      notifyFailure: (taskId, snapshot, msg) => this.notifyFailure(taskId, snapshot, msg),
      failLaunch: (claim, error) => this.failLaunch(claim, error),
      completeTurn: (taskId, session, r, claim) => this.completeTurn(taskId, session, r, claim),
      closeFlowTurn: (claim, router, turnStampId) => this.closeFlowTurn(claim, router, turnStampId),
      clearLeftoverSuspension: (claim) => this.clearLeftoverSuspension(claim),
      endRun: (taskId, runId) => this.endRun(taskId, runId),
      notify: (task, what, body) => this.notify(task, what, body)
    }
  }

  /**
   * 自动重试（P4）：仅 retryable 的瞬态失败（限流/超时/进程崩溃/沙箱），上限 2 次。
   * 第 1 次优先带会话续跑（同后端可 resume）；第 2 次强制新会话（会话可能已被污染）。
   * 手动"重新运行"不受此影响（恒新会话、attempt 清零）。
   * 限流（429）退避后再重试：立即重打只会继续 429（各重试叠加请求量形成正反馈）。
   */
  private maybeAutoRetry(taskId: string, claim?: RunClaim) {
    const task = this.store.get(taskId)
    if (!task || task.status !== 'failed') return
    if (!this.meetingGuardAllows(task) || relayHold(this.store.list(), taskId)) return
    const failure = task.failure
    const maxAttempts = this.opts().maxRetryAttempts ?? 2
    const decision = decideRetry(task, failure, maxAttempts, this.opts().retryBackoffMs)
    if (!decision.retry || !failure || task.relayActions?.some(a => a.runId === task.runId && a.state === 'confirmed')) return
    const next = decision.attempt
    const fresh = decision.freshSession
    const goalBudget = task.goalId ? ` · Phase execution ${next + 1}/${maxAttempts + 1}` : ''
    // The retry belongs to the Run that just failed. Its identity was captured
    // before the retry was decided, so a user cancel or a newer Run always wins.
    const failedRun: TaskExpectation = claim
      ? runIdentity(claim, { status: 'failed' })
      : { status: 'failed', runId: task.runId, executionOwner: task.executionOwner }
    const schedule = () => {
      this.kernel.clearRetry(taskId)
      const current = this.store.get(taskId)
      if (!current || current.parked || relayHold(this.store.list(), taskId) || !this.meetingGuardAllows(current) || transferredWorkerIds(this.store.list()).has(taskId)) return
      // 任务已被阶段接力或队长转接取代时，退避重试必须让位，绝不复活旧队长与新队长双跑
      if (findHandoffSuccessor(this.store.list(), current)) return
      const retryAgent = (this.getTeam?.() ?? []).find((a) => a.id === current.agentId)
      const retryBackend = this.backends.get(current.backend)
      const escalated = fresh && retryAgent?.thinking === 'auto' && retryBackend?.thinkingSwitchMode && retryBackend.thinkingSwitchMode !== 'none'
        ? nextEscalatedThinkingLevel(current.thinking)
        : null
      const requeued = this.store.updateIf(taskId, failedRun, {
        status: 'queued',
        error: undefined,
        failure: undefined,
        startedAt: undefined,
        endedAt: undefined,
        runId: undefined,
        executionOwner: undefined,
        attempt: next,
        ...(fresh ? { sessionId: undefined } : {}),
        ...(escalated ? {
          thinking: escalated,
          thinkingSource: 'escalation' as const,
          thinkingReason: '瞬态失败二次重试自动升档',
          skipTriage: undefined
        } : {})
      })
      // 退避等待期间用户可能已取消/手动处理：不再是原失败运行就放弃重试
      if (!requeued) return
      // B3：记录明确继承关系的自动重试来源 runId，供下次 runTask 认领时换绑原调查监测
      if (failedRun.runId) this.taskScopes.of(taskId).autoRetryFromRunId = failedRun.runId
      if (claim) this.kernel.dropClaim(taskId)
      const full = this.store.appendEvent(taskId, {
        ts: Date.now(),
        kind: 'status',
        text: `⟳ 自动重试 ${next}/${maxAttempts}（${failure.title}）${fresh ? '· 新会话' : '· 续会话'}${escalated ? ` · 思考升档→${THINKING_LABEL[escalated]}` : ''}${goalBudget}`
      }, { status: 'queued', runId: undefined, executionOwner: undefined })
      if (full) this.pushEvent(taskId, full)
      this.pushTask(taskId)
      this.enqueue(this.store.get(taskId)!)
    }
    const delayMs = decision.delayMs
    if (delayMs > 0) {
      this.kernel.clearRetry(taskId)
      const full = this.store.appendEvent(taskId, {
        ts: Date.now(),
        kind: 'status',
        text: `⟳ ${failure.title}：退避 ${Math.round(delayMs / 1000)}s 后自动重试 ${next}/${maxAttempts}（${fresh ? '新会话' : '续会话'}）${goalBudget}`
      }, failedRun)
      if (full) this.pushEvent(taskId, full)
      const timer = setTimeout(schedule, delayMs)
      this.kernel.armRetryTimer(taskId, timer)
      this.runtimeStatus.setPhase(taskId, 'retrying', {
        runId: claim?.runId ?? task.runId, detail: `${failure.title}：约 ${Math.round(delayMs / 1000)}s 后自动重试`, clearReply: true
      })
      this.pushTask(taskId)
    } else {
      schedule()
    }
  }

  private notify(task: Task, what: string, body: string) {
    if (task.suppressIssue) return
    if (!this.opts().notify) return
    this.ports.notify(task, what, body)
  }

  /** Cancellation winning a start/turn race is not a user-visible failure. */
  private notifyFailure(taskId: string, snapshot: Task, msg: string) {
    if (this.store.get(taskId)?.status === 'cancelled') return
    this.notify(snapshot, '失败', msg)
  }

  /** 首回合启动与追问共用的集成基线核验/按需物化守卫。实现见 runner/integration-baseline.ts */
  private ensureTaskIntegrationBaseline(
    taskId: string,
    initialTask: Task,
    claim: RunClaim
  ): Promise<{ ok: true; task: Task; materialized: boolean } | { ok: false; error: string; staleRun?: boolean }> {
    return runEnsureTaskIntegrationBaseline({
      store: this.store,
      monitorManager: this.monitorManager,
      isCurrentRun: (current) => this.isCurrentRun(current),
      pushTask: (id) => this.pushTask(id),
      note: (id, text, expected) => this.note(id, text, expected),
      emitHostMonitorEvent: (id, event, expected) => this.emitHostMonitorEvent(id, event, expected)
    }, taskId, initialTask, claim)
  }

  /** 续聊准备阶段的归属竞争：收到终止/关机/换代通知立即解除等待，不因上游挂死拖住 terminateTask 的退出确认。 */
  private raceFollowUpPrep<T>(claim: RunClaim, promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.shuttingDown || !this.isCurrentRun(claim)) {
      void promise.then(() => {}, () => {})
      return Promise.resolve({ ok: false })
    }
    return new Promise<{ ok: true; value: T } | { ok: false }>((resolve, reject) => {
      let done = false
      let cleanup = () => {}
      const onInvalidated = (reason: ClaimInvalidation) => {
        if (done) return
        if (reason === 'shutdown' || this.shuttingDown || !this.isCurrentRun(claim)) {
          done = true
          cleanup()
          resolve({ ok: false })
        }
      }
      cleanup = this.claimWaiters.add(claim.runId, onInvalidated)
      promise.then(
        (value) => {
          if (done) return
          done = true
          cleanup()
          resolve({ ok: true, value })
        },
        (error) => {
          if (done) return
          done = true
          cleanup()
          reject(error)
        }
      )
      if (this.shuttingDown || !this.isCurrentRun(claim)) onInvalidated('invalidated')
    })
  }

  /** 续聊：在已完成任务的会话上追加消息，任务回到 running。
   *  opts.relay 仅由「⇥ 接力下一阶段」按钮传入（显式人工入口）；自由追问不再按关键词猜测接力意图。
   *  opts.origin 为宿主内部显式来源字段（仅服务端可信调用点写死 'user'，不接受外部参数覆盖；未标默认不注入 A1 锚点）。 */
  async followUp(taskId: string, content: string, opts?: { relay?: boolean; origin?: 'user'; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void }): Promise<{ ok: boolean; error?: string; code?: import('../shared/contracts').IpcResultCode; finalText?: string; sessionInvalid?: boolean }> {
    return this.followUpInternal(taskId, content, opts)
  }

  private followUpInternal(
    taskId: string,
    content: string,
    opts?: { relay?: boolean; origin?: 'user'; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void },
    internalOpts?: { supersededPreviousRun?: boolean }
  ): Promise<{ ok: boolean; error?: string; code?: import('../shared/contracts').IpcResultCode; finalText?: string; sessionInvalid?: boolean }> {
    return runFollowUp(this.followUpPorts(), taskId, content, opts, internalOpts)
  }

  private followUpPorts(): FollowUpPorts {
    const self = this
    const isCurrentRun = (claim: RunClaim | undefined) => this.isCurrentRun(claim)
    const pushTask = (taskId: string) => this.pushTask(taskId)
    const failTask = (taskId: string, error: string, claim?: RunClaim, opts?: { endReason?: BackendTurnEndReason }) => { this.failTask(taskId, error, claim, opts) }
    const recordUser = recordRelayInput.bind(null, this.store, this.pushEvent.bind(this))
    const raceFollowUpPrep = <T>(claim: RunClaim, promise: Promise<T>) => this.raceFollowUpPrep(claim, promise)
    return {
      admission: {
        get shuttingDown() { return self.shuttingDown },
        store: this.store,
        taskScopes: this.taskScopes,
        backends: this.backends,
        kernel: this.kernel,
        get onContinue() { return self.onContinue },
        enforceMeetingGuard: (task) => this.enforceMeetingGuard(task),
        pushTask,
        isDispatchIdentityExempt: (task) => this.isDispatchIdentityExempt(task),
        isLeaderCapable: (task, backend) => this.isLeaderCapable(task, backend),
        recordUser,
        invalidateRecoveryTicket: (taskId) => this.invalidateRecoveryTicket(taskId),
        enqueue: (task) => this.enqueue(task),
        resolveHostContext: (task, backend) => this.resolveHostContext(task, backend),
        armDelegateSniffer: (taskId, opts) => this.armDelegateSniffer(taskId, opts)
      },
      claim: {
        get shuttingDown() { return self.shuttingDown },
        store: this.store,
        doomWindows: this.doomWindows,
        requestSpans: this.requestSpans,
        sealInvestigationTask: (taskId) => this.sealInvestigationTask(taskId),
        openClaimedRun: (claim, backend, session) => this.openClaimedRun(claim, backend, session),
        recordChildDispatchAttempt: (claimed, runId, kind, opts) => this.recordChildDispatchAttempt(claimed, runId, kind, opts),
        recordUser,
        pushTask,
        failLaunch: (claim, error, opts) => this.failLaunch(claim, error, opts)
      },
      lateDelivery: {
        store: this.store,
        taskScopes: this.taskScopes,
        monitorManager: this.monitorManager,
        dispatchRecovery: this.dispatchRecovery,
        isCurrentRun,
        isChildTerminalSettled: (child) => this.isChildTerminalSettled(child),
        childVersionExpectation: (snap) => this.childVersionExpectation(snap),
        undeliveredInvestigations: (task) => this.undeliveredInvestigations(task),
        isInvestigationSettled: (task) => this.isInvestigationSettled(task),
        workerNameOf: (child) => this.workerNameOf(child),
        lateInvestigationRawText: (child) => this.lateInvestigationRawText(child),
        peekFamilyNotesDelta: (taskId) => this.peekFamilyNotesDelta(taskId),
        commitFamilyNotesVersion: (taskId, version) => this.commitFamilyNotesVersion(taskId, version),
        buildUserFollowUpDispatchAnchor: (taskId, runId, liveParent, backend, opts) => this.buildUserFollowUpDispatchAnchor(taskId, runId, liveParent, backend, opts),
        openDeliveriesNotice: (task) => this.openDeliveriesNotice(task),
        markChildReportDelivered: (childId, runId, expected) => this.markChildReportDelivered(childId, runId, expected)
      },
      turn: {
        get shuttingDown() { return self.shuttingDown },
        isCurrentRun,
        store: this.store,
        taskScopes: this.taskScopes,
        kernel: this.kernel,
        get triageAssessor() { return self.triageAssessor },
        meetingGuardAllows: (task) => this.meetingGuardAllows(task),
        closeSession: (taskId, expected, preserve) => this.closeSession(taskId, expected, preserve),
        failTask,
        pushTask,
        note: (taskId, text, expected) => this.note(taskId, text, expected),
        undeliveredInvestigations: (task) => this.undeliveredInvestigations(task),
        workerNameOf: (child) => this.workerNameOf(child),
        lateInvestigationRawText: (child) => this.lateInvestigationRawText(child),
        raceFollowUpPrep,
        persistFeedbackCopy: (input) => this.persistFeedbackCopy(input),
        takeDoomEscalation: (taskId) => this.takeDoomEscalation(taskId),
        ensureTaskIntegrationBaseline: (taskId, task, claim) => this.ensureTaskIntegrationBaseline(taskId, task, claim),
        contextRefreshes: (task) => this.contextRefreshes(task),
        sessionMayOpenNewTurn: (session) => this.sessionMayOpenNewTurn(session)
      },
      live: {
        get shuttingDown() { return self.shuttingDown },
        isCurrentRun,
        store: this.store,
        runScopes: this.runScopes,
        kernel: this.kernel,
        dispatchRecovery: this.dispatchRecovery,
        opts: () => this.opts(),
        raceFollowUpPrep,
        prepareMcpEndpoint: (taskId, claim, backend, mode) => this.prepareMcpEndpoint(taskId, claim, backend, mode),
        sendTurnInternal: (taskId, session, content, claim, turnOpts) => this.sendTurnInternal(taskId, session, content, claim, turnOpts),
        closeSession: (taskId, expected, preserve) => this.closeSession(taskId, expected, preserve),
        completeTurn: (taskId, session, r, claim, consultDepth, meetingTurn, relayRequested) => this.completeTurn(taskId, session, r, claim, consultDepth, meetingTurn, relayRequested),
        notify: (task, what, body) => this.notify(task, what, body)
      },
      resume: {
        get shuttingDown() { return self.shuttingDown },
        isCurrentRun,
        store: this.store,
        runScopes: this.runScopes,
        flowEngine: this.flowEngine,
        dispatchRecovery: this.dispatchRecovery,
        opts: () => this.opts(),
        failTask,
        pushTask,
        idleSentinel: (taskId) => this.idleSentinel(taskId),
        bumpTurnGen: (taskId) => this.bumpTurnGen(taskId),
        lifecycle: (taskId) => this.lifecycle(taskId),
        sessionChannel: (router) => this.sessionChannel(router),
        openTurn: (taskId, router, claim, generation, session) => this.openTurn(taskId, router, claim, generation, session),
        buildNativeSystemPrompt: (task, backend) => this.buildNativeSystemPrompt(task, backend),
        raceFollowUpPrep,
        prepareMcpEndpoint: (taskId, claim, backend, mode) => this.prepareMcpEndpoint(taskId, claim, backend, mode),
        meetingGuardAllows: (task) => this.meetingGuardAllows(task),
        resolveSessionExtraMcp: (taskId, task, me, backend, expected, emitNotes) => this.resolveSessionExtraMcp(taskId, task, me, backend, expected, emitNotes),
        launchSession: (claim, launch) => this.launchSession(claim, launch),
        bindSession: (claim, started) => this.bindSession(claim, started),
        completeTurn: (taskId, session, r, claim, consultDepth, meetingTurn, relayRequested) => this.completeTurn(taskId, session, r, claim, consultDepth, meetingTurn, relayRequested),
        notify: (task, what, body) => this.notify(task, what, body),
        closeFlowTurn: (claim, router, turnStampId) => this.closeFlowTurn(claim, router, turnStampId),
        clearLeftoverSuspension: (claim) => this.clearLeftoverSuspension(claim),
        releaseFailedSession: (claim, endReason) => this.releaseFailedSession(claim, endReason)
      },
      kernel: this.kernel,
      dispatchRecovery: this.dispatchRecovery,
      runtimeStatus: this.runtimeStatus,
      newRunId: (taskId) => this.newRunId(taskId),
      isCurrentRun,
      failTurn: (claim, error, endReason) => this.failTurn(claim, error, endReason),
      failTask,
      pushTask,
      acquireFollowUpAgentSlot: (task, claim) => this.acquireFollowUpAgentSlot(task, claim),
      compactBeforeFollowUp: (claim) => this.compactBeforeFollowUp(claim),
      endRun: (taskId, runId) => this.endRun(taskId, runId),
      trackTurn: (taskId, promise) => this.trackMap(this.activeTurns, taskId, promise)
    }
  }

  // ---------------------------------------------------------------- 待发送队列（执行完成后自动发送）与立即发送（安全中断 + 保留会话续聊）

  enqueuePendingFollowUp(taskId: string, content: string, opts?: { relay?: boolean }): Promise<import('../shared/contracts').PendingFollowUpAddResult> {
    return this.pendingFollowUps.enqueuePendingFollowUp(taskId, content, opts)
  }

  updatePendingFollowUp(taskId: string, itemId: string, content: string): { ok: boolean; error?: string } {
    return this.pendingFollowUps.updatePendingFollowUp(taskId, itemId, content)
  }

  removePendingFollowUp(taskId: string, itemId?: string): import('../shared/contracts').WithdrawalResult {
    return this.pendingFollowUps.removePendingFollowUp(taskId, itemId)
  }

  sendFollowUpNow(taskId: string, input: import('../shared/contracts').SendFollowUpNowInput): Promise<import('../shared/contracts').SendFollowUpNowResult> {
    return this.pendingFollowUps.sendFollowUpNow(taskId, input)
  }

  relayCommand(cmd: import('../shared/relay-live').RelayCommand) {
    return runRelayCommand(this.store, this, cmd, id => this.maybeSchedulePendingFollowUpDrain(id))
  }

  private maybeSchedulePendingFollowUpDrain(taskId: string) {
    this.pendingFollowUps.maybeSchedulePendingFollowUpDrain(taskId)
  }

  /** 用户打断回执文案：note 存在 = 用户主动打断（reason 非空带原因，空 = 未填写）；
   *  customNote 非空 = 调用方自带文案（如「立即发送」的 ⚡ 提示），替代默认「用户打断：…」；
   *  undefined = 系统/级联取消，不打标。 */
  private interruptText(note?: { reason?: string; customNote?: string }): string | undefined {
    if (!note) return undefined
    const custom = (note.customNote ?? '').trim()
    if (custom) return custom
    const reason = (note.reason ?? '').trim()
    return reason ? `用户打断：${reason}` : '用户打断（未填写原因）'
  }

  /**
   * 处于后台任务等待态时，跳过等待（并尝试取消残留后台任务）按当前已有回复正常完成回合，不把任务判为 cancelled。
   * M3 语义扩展：
   * - phase === 'orphaned'：重启对账后的失管未知态，允许人工确认并收起提示（绝不伪造终态）；
   * - phase === 'in-turn'：回合内工具执行期关联后台任务，严禁提前跳过（I10）；
   * - expected 动作与快照身份守卫：旧孤儿横幅点击「确认已知悉」时若新运行已进入 post-turn，严格拒绝对新运行执行跳过/取消。
   */
  async completeBackgroundWait(
    taskId: string,
    expected?: import('../shared/contracts').CompleteBackgroundWaitOptions
  ): Promise<{ ok: boolean; error?: string }> {
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    const wait = task.backgroundWait
    if (expected?.action === 'dismiss-orphaned') {
      if (wait?.phase !== 'orphaned') {
        return { ok: false, error: '失管提示已失效或任务已进入新运行，未触发跳过等待' }
      }
      if (expected.runId !== undefined && task.runId !== expected.runId) {
        return { ok: false, error: '任务运行身份已变化，请确认最新状态后重试' }
      }
      if (expected.since !== undefined && wait.since !== expected.since) {
        return { ok: false, error: '失管提示快照已更新，请刷新后重试' }
      }
      return this.backgroundObserver.dismissOrphaned(taskId)
    }
    if (expected?.action === 'skip') {
      if (wait?.phase === 'orphaned') {
        return { ok: false, error: '当前处于重启后失管未知态，请使用「确认已知悉」而非跳过等待' }
      }
      if (expected.runId !== undefined && task.runId !== expected.runId) {
        return { ok: false, error: '任务运行身份已变化，本次跳过未生效' }
      }
      if ((expected.runId !== undefined || expected.since !== undefined) && !wait) {
        return { ok: false, error: '当前任务无后台任务等待快照，本次跳过未生效' }
      }
      if (expected.since !== undefined && wait!.since !== expected.since) {
        return { ok: false, error: '后台任务等待快照已更新，请重试' }
      }
    } else if (expected && expected.action === undefined) {
      // 省略 action（兼容旧调用方）时绝不绕过乐观身份守卫：传入 runId / since 一律核验且缺快照直接拒绝
      if (expected.runId !== undefined && task.runId !== expected.runId) {
        return { ok: false, error: '任务运行身份已变化，本次后台等待操作未生效' }
      }
      if ((expected.runId !== undefined || expected.since !== undefined) && !wait) {
        return { ok: false, error: '当前任务无后台任务等待快照，本次后台等待操作未生效' }
      }
      if (expected.since !== undefined && wait!.since !== expected.since) {
        return { ok: false, error: '后台任务等待快照已更新，请重试' }
      }
    }
    if (wait?.phase === 'orphaned') {
      return this.backgroundObserver.dismissOrphaned(taskId)
    }
    if (task.status !== 'running') return { ok: false, error: '任务不在运行中' }
    if (wait?.phase === 'in-turn' || this.backgroundObserver.isInTurnWait(taskId)) {
      return { ok: false, error: '当前处于回合内工具执行期，关联后台任务不可提前跳过，请待本回合结束后再操作' }
    }
    const claim = this.kernel.claimOf(taskId)
    if (!claim || !this.isCurrentRun(claim)) return { ok: false, error: '执行归属不在当前运行器' }
    const handler = this.kernel.sessionOf(taskId)?.completeBackgroundWait
      ?? this.kernel.launchHandleOf(taskId)?.completeBackgroundWait
    if (!handler) return { ok: false, error: '当前任务不在后台任务等待中，或该后端不支持跳过等待' }
    try {
      return await handler()
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 对空闲态任务触发后端原生上下文压缩（如 ZCode session/compact、OpenCode summarize、Claude /compact）。
   * 在途态走 IssuePipeline begin/end 登记（热更 isIdle 可感知，绝不泄漏），并互斥于 followUp。
   */
  async compactSession(taskId: string, instructions?: string): Promise<ContextCompactResult> {
    return this.performCompact(taskId, instructions)
  }

  /** Only the holder of a newly claimed follow-up can compress before sending its first message. */
  private compactBeforeFollowUp(claim: RunClaim): Promise<ContextCompactResult> | undefined {
    if (this.shuttingDown || !this.isCurrentRun(claim)) return
    const task = this.store.get(claim.taskId)
    if (!task || task.meetingId || !usesHostCompact(task.backend)) return
    const rule = autoCompactFor(this.opts().autoCompact, task.backend)
    const usage = task.contextUsage
    if (rule?.mode !== 'on' || !usage?.maxTokens || usage.pendingMeasurement || usage.aggregateFallback
      || usage.usedTokens * 100 < usage.maxTokens * rule.threshold) return
    return this.performCompact(task.id, undefined, claim)
  }

  private async performCompact(taskId: string, instructions?: string, automatic?: RunClaim): Promise<ContextCompactResult> {
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (automatic && (task.status !== 'running' || task.runId !== automatic.runId || !this.isCurrentRun(automatic))) {
      return { ok: false, error: '续聊已失效' }
    }
    if (!automatic && task.status === 'running') return { ok: false, error: '任务正在运行，请待当前回合结束后再压缩上下文' }
    if (task.status === 'queued') return { ok: false, error: '任务尚未启动，暂无可压缩的会话上下文' }
    if (task.meetingId) return { ok: false, error: '会议会话暂不支持手动压缩上下文' }
    if (this.taskScopes.peek(taskId)?.compacting) return { ok: false, error: '正在压缩会话上下文，请稍候' }
    const backend = this.backends.get(task.backend)
    if (!backend) return { ok: false, error: '后端不可用' }
    const liveSession = this.kernel.sessionOf(taskId)
    const canLiveCompact = typeof liveSession?.compact === 'function'
    const canOfflineCompact = typeof backend.compactSession === 'function' && Boolean(task.sessionId)
    if (!canLiveCompact && !canOfflineCompact) {
      return {
        ok: false,
        error: backend.supportsCompact
          ? '当前任务暂无可恢复的会话 ID，无法执行压缩（可改用「接力下一阶段」）'
          : `${backend.label} 暂不支持手动压缩上下文，可通过「核对接力」判断是否需要换会话`
      }
    }
    const captured: TaskExpectation = {
      status: task.status,
      runId: task.runId,
      executionOwner: task.executionOwner
    }
    const beforeTokens = task.contextUsage?.pendingMeasurement ? undefined : task.contextUsage?.usedTokens
    const pipelineKey = `compact:${taskId}:${Date.now()}`
    const scope = this.taskScopes.of(taskId)
    scope.compacting = true
    this.pipeline.begin(pipelineKey)
    const applyPatch = (patch: ContextUsagePatch) => {
      const current = this.store.get(taskId)
      if (!current || current.sessionId !== task.sessionId || !this.store.matches(taskId, captured)) return undefined
      const next = mergeContextUsage(current.contextUsage, patch, { backend: current.backend })
      if (sameContextUsage(current.contextUsage, next)) return current.contextUsage
      const updated = this.store.updateIf(taskId, captured, { contextUsage: next })
      if (updated) this.pushTask(taskId)
      return updated?.contextUsage
    }
    try {
      this.note(taskId, automatic ? '🗜 已达到自动压缩阈值，正在续聊前压缩上下文…' : '🗜 正在压缩会话上下文…', captured)
      const me = this.resolveHostContext(task, backend).me
      const model = task.council?.model ?? me?.model
      const connection = this.resolveConnection(task.agentId, task.council)?.connection
      let res: { ok: boolean; error?: string; contextUsage?: ContextUsagePatch }
      if (canLiveCompact && liveSession?.compact) {
        try {
          res = await liveSession.compact(instructions)
        } catch (err) {
          if (automatic && !this.isCurrentRun(automatic)) return { ok: false, error: '续聊已失效' }
          if (canOfflineCompact && backend.compactSession && task.sessionId) {
            res = await backend.compactSession({
              sessionId: task.sessionId,
              workdir: task.worktree?.path?.trim() || this.store.backendCwd(task, backend.resumeRequiresSameCwd),
              model,
              connection,
              instructions,
              onContextUsage: (patch) => { applyPatch(patch) }
            })
          } else {
            throw err
          }
        }
      } else {
        res = await backend.compactSession!({
          sessionId: task.sessionId!,
          workdir: task.worktree?.path?.trim() || this.store.backendCwd(task, backend.resumeRequiresSameCwd),
          model,
          connection,
          instructions,
          onContextUsage: (patch) => { applyPatch(patch) }
        })
      }
      if (!res.ok) {
        const err = res.error || '上下文压缩失败'
        this.note(taskId, `⚠ 上下文压缩失败：${err}`, captured)
        return { ok: false, error: err, beforeTokens }
      }
      const merged = applyPatch({ ...(res.contextUsage ?? {}), compactEvent: true })
      if (!merged) return { ok: false, error: '压缩期间会话已变更' }
      const afterTokens = merged.pendingMeasurement ? undefined : merged.usedTokens
      const deltaNote = beforeTokens !== undefined && afterTokens !== undefined && afterTokens !== beforeTokens
        ? `（${fmtTokens(beforeTokens)} → ${fmtTokens(afterTokens)} tokens）`
        : ''
      this.note(taskId, `✓ 会话上下文已压缩${deltaNote}`, captured)
      return { ok: true, beforeTokens, afterTokens, contextUsage: merged }
    } catch (error) {
      const err = error instanceof Error ? error.message : String(error)
      this.note(taskId, `⚠ 上下文压缩失败：${err}`, captured)
      return { ok: false, error: err, beforeTokens }
    } finally {
      scope.compacting = false
      this.pipeline.end(pipelineKey)
    }
  }

  /** 检查任务是否仍挂有待触发的自动退避重试定时器（供转接停机门禁使用） */
  hasPendingRetry(taskId: string): boolean {
    return this.kernel.hasRetryTimer(taskId)
  }

  /** note.preserveProviderSession = 中断后立刻续聊（立即发送）专用：保留服务端可恢复会话
   *  （有 detach 的适配器走 detach 而非 close），并确保 sessionId 已落盘供紧随的 followUp 取到。 */
  async cancel(taskId: string, note?: { reason?: string; preserveProviderSession?: boolean; customNote?: string; releaseCause?: WatchdogReleaseCause; transferExpected?: TaskExpectation }): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const task = this.store.get(taskId)
    if (!task) {
      this.taskScopes.release(taskId)
      return { ok: false, error: '任务不存在' }
    }
    if (note?.transferExpected && !this.store.matches(taskId, note.transferExpected)) {
      return { ok: false, error: '转接目标的执行已变化，未停止新运行' }
    }
    // I12：在任何异步排水或联动取消之前先冻结本次观察到的执行归属；
    // 非当前运行器归属的运行中任务立即拒停，绝不越权联动取消其咨询/脑内会议或待答选项栏。
    const initialClaim = this.kernel.claimOf(taskId)
    if (task.status === 'running' && (!initialClaim || !this.isCurrentRun(initialClaim))) {
      return { ok: false, error: '执行归属不在当前运行器，未取消任务' }
    }
    const cascadeBusinessCancel = (parentRunId?: string) => {
      void this.cancelFeedbackForRun(taskId, parentRunId).catch(() => {})
    }
    const preserveProviderSession = note?.preserveProviderSession === true
    if (!note?.transferExpected && task.pendingQuestion?.status === 'pending') {
      this.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { pendingQuestion: { ...task.pendingQuestion, status: 'cancelled', answeredAt: Date.now() } })
      this.pushTask(taskId)
    }
    const interrupt = this.interruptText(note)
    // Cancel the execution this call observed. The condition is captured before
    // any teardown, so a Run that replaced the observed one keeps running.
    const observed: TaskExpectation = { status: task.status, runId: task.runId, executionOwner: task.executionOwner }
    const cancelObserved = (usage = aggregateUsage(this.store.readEvents(taskId, 0, Number.MAX_SAFE_INTEGER), this.store.get(taskId)?.backend)) =>
      this.store.updateIf(taskId, observed, { status: 'cancelled', endedAt: Date.now(), suspended: undefined, ...(usage ? { usage } : {}), ...(interrupt ? { error: interrupt } : {}) })
    const retryPending = this.kernel.hasRetryTimer(taskId)
    if (task.status === 'failed' && retryPending) {
      if (!cancelObserved()) return { ok: false, error: '任务状态已变化，取消未生效' }
      // P-2：非 running 的用户取消路径同样必须作废恢复交接票据
      this.invalidateRecoveryTicket(taskId)
      this.claimWaiters.notify(task.runId)
      if (!preserveProviderSession) this.taskScopes.of(taskId).collabProtocol = undefined
      cascadeBusinessCancel(task.runId)
      this.dropRetryLineage(taskId)
      // 状态已翻转为 cancelled：事件期望身份必须匹配翻转后的库内状态，写错会静默不落
      if (interrupt) this.note(taskId, interrupt, { ...observed, status: 'cancelled' })
      this.kernel.sweepTaskExecutionState(taskId, { retry: true, invalidateTurns: true, claim: true, launch: true, lifecycle: 'dispose' })
      this.pushTask(taskId)
      this.store.flushEvents(taskId)
      void this.pipeline.settle(taskId, 'cancelled', { actor: 'runner', source: 'cancel', ...(task.runId ? { runId: task.runId } : {}), cancelDisposition: 'user-stop', ...(interrupt ? { reason: interrupt } : {}) }).catch(() => {})
      return { ok: true }
    }
    if (task.status === 'queued') {
      if (!cancelObserved(undefined)) return { ok: false, error: '任务状态已变化，取消未生效' }
      // P-2：排队态用户取消同样作废恢复交接票据
      this.invalidateRecoveryTicket(taskId)
      this.claimWaiters.notify(task.runId)
      if (!preserveProviderSession) this.taskScopes.of(taskId).collabProtocol = undefined
      cascadeBusinessCancel(task.runId)
      // 尚未获得 runId 或自动重试排队中被取消的调查子单：消费重试谱系并统一封口监测（H1 / B3）
      if (task.investigation === true) {
        this.sealInvestigationTask(taskId, { settleCancelled: true })
      } else {
        this.dropRetryLineage(taskId)
      }
      if (interrupt) this.note(taskId, interrupt, { ...observed, status: 'cancelled' })
      this.kernel.sweepTaskExecutionState(taskId, { retry: true, invalidateTurns: true, claim: true, launch: true, lifecycle: 'dispose' })
      this.pushTask(taskId)
      void this.pipeline.settle(taskId, 'cancelled', { actor: 'runner', source: 'cancel', ...(task.runId ? { runId: task.runId } : {}), cancelDisposition: 'user-stop', ...(interrupt ? { reason: interrupt } : {}) }).catch(() => {})
      return { ok: true }
    }
    if (task.status !== 'running') return { ok: false, error: '任务不在运行中' }
    this.dropRetryLineage(taskId)
    this.cancellationDrains.set(taskId, (this.cancellationDrains.get(taskId) ?? 0) + 1)
    try {
      // The Run claim is still valid here, so buffered provider data can be
      // committed before cancellation rejects late callbacks.
      const drained = await this.closeEventBatches(taskId)
      const persistenceWarning = drained ? '' : '任务已停止，但部分事件日志写入失败；已保存的恢复副本将在重启时回放，无法写入副本的事件可能丢失'
      const session = this.kernel.sessionOf(taskId)
      const launchHandle = this.kernel.launchHandleOf(taskId)
      const sessionWorkdir = this.kernel.workdirOf(taskId) ?? task.workdir
      const claim = this.kernel.claimOf(taskId)
      // 排水后必须复验仍是最初观察到的那一笔 claim（防止异步间隙换代后误杀新运行）
      if (!claim || claim !== initialClaim || !this.isCurrentRun(claim)) return { ok: false, error: '执行归属不在当前运行器，未取消任务' }
      const usage = aggregateUsage(this.store.readEvents(taskId, 0, Number.MAX_SAFE_INTEGER), this.store.get(taskId)?.backend)
      // 立即发送路径：会话常在内存里、索引 sessionId 尚未回写（首回合未结束）——在同一
      // 条件写中顺带落盘，保证紧随其后的 followUp 能拿到 sessionId 续聊
      const persistSessionId = preserveProviderSession && session?.sessionId && !this.store.get(taskId)?.sessionId
        ? { sessionId: session.sessionId }
        : {}
      const cancelled = this.store.updateIf(taskId, runCondition(claim), {
        status: 'cancelled', endedAt: Date.now(), backgroundWait: undefined, suspended: undefined,
        ...(usage ? { usage } : {}),
        ...(interrupt || persistenceWarning ? { error: [interrupt, persistenceWarning].filter(Boolean).join('；') } : {}),
        ...persistSessionId
      })
      if (!cancelled) return { ok: false, error: '任务状态已变化，取消未生效' }
      // Resolve start/send races immediately via releaseWaiter(cause) (§11.2 / I09):
      // never borrow expire() so cancellation / sendNow produce no false idle timeout or onFire.
      const releaseCause: WatchdogReleaseCause = note?.releaseCause ?? (preserveProviderSession ? 'superseded' : 'user-stop')
      const cancelDisposition: CancelDisposition = releaseCause === 'superseded' ? 'superseded' : 'user-stop'
      // P-2 R6-3：在取消条件写成功后、pipeline.settle 与异步清理之前同步处理恢复交接票据
      if (cancelDisposition === 'superseded') {
        this.dispatchRecovery.settleFailedRun(taskId, claim.runId, 'superseded')
      } else {
        this.invalidateRecoveryTicket(taskId)
        if (!preserveProviderSession) this.taskScopes.of(taskId).collabProtocol = undefined
      }
      this.claimWaiters.notify(claim.runId)
      // 归属核验与取消提交均已落盘：现在按原运行身份精准联动中止该运行发起的咨询与脑内会议
      cascadeBusinessCancel(claim.runId)
      if (interrupt) this.note(taskId, interrupt, runIdentity(claim, { status: 'cancelled' }))
      this.kernel.sweepTaskExecutionState(taskId, { retry: true, claim: true, invalidateTurns: true, watchdog: 'release', watchdogReleaseCause: releaseCause })
      // 终点处理走管线单点（取消源）：级联取消子任务已挂横切收尾钩子，透传 cancelDisposition 区分被取代与用户停止
      void this.pipeline.settle(taskId, 'cancelled', { actor: 'runner', source: 'cancel', runId: claim.runId, cancelDisposition, ...(interrupt ? { reason: interrupt } : {}) }).catch(() => {})
      // Detach the cancelled Run before awaiting provider cleanup: a retry may
      // already be using this taskId when stop/close eventually settles.
      this.kernel.sweepTaskExecutionState(taskId, {
        launch: true, session: 'drop', workflow: { permissions: true, delegationLedger: true },
        watchdog: 'disarm', lifecycle: 'dispose'
      })
      this.pushTask(taskId)
      const problems: string[] = persistenceWarning ? [persistenceWarning] : []
      if (!session) await strictCleanup(() => launchHandle?.stop(), '停止进程', problems)
      else await strictCleanup(() => this.kernel.trackSessionRelease(session, sessionWorkdir, async () => {
        await strictCleanup(() => session.stop(), '停止会话', problems, 2_000)
        await (preserveProviderSession && session.detach ? session.detach() : session.close())
      }), '释放会话', problems)
      this.store.flushEvents(taskId)
      return problems.length ? { ok: true, warning: problems.join('，') } : { ok: true }
    } finally {
      const remaining = (this.cancellationDrains.get(taskId) ?? 1) - 1
      if (remaining) this.cancellationDrains.set(taskId, remaining)
      else this.cancellationDrains.delete(taskId)
    }
  }

  private trackMap<T>(map: Map<string, Promise<unknown>>, taskId: string, promise: Promise<T>): Promise<T> {
    map.set(taskId, promise)
    void promise.catch(() => {}).then(() => {
      if (map.get(taskId) === promise) map.delete(taskId)
    })
    return promise
  }

  /** facade：严格终止已迁 execution/termination.ts（批次 5，含 terminateSession/
   *  retireExecutionState/terminateTaskExclusive 与 terminating/terminationTargets/
   *  retiredProviderSessions 三组状态）。公共 API 签名冻结（§3 第 2 条，smoke 直连）。 */
  async terminateTask(taskId: string): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const task = this.store.get(taskId)
    this.invalidateRecoveryTicket(taskId)
    // 注意：running 任务的 claim 失权通知必须落在 termination.ts 校验归属并翻 cancelled/清 claim 之后
    // （由 sweepTaskExecutionState 端口在清 claim 后触发），绝不可提前唤醒 claimWaiters 导致
    // 准备阶段等待者看到 isCurrentRun 仍为 true 而漏唤醒。
    if (task && task.status !== 'running') this.claimWaiters.notify(task.runId)
    this.taskScopes.of(taskId).collabProtocol = undefined
    void this.cancelFeedbackForRun(taskId, task?.runId)
    return this.termination.terminateTask(taskId)
  }

  /** 空闲判定（热更 L1 apply 门控，设计 §7.4）——委托 Issue 管线单点裁决：
   * 在途账本空 + 适配源空 + store 无 running。计入条件只允许「在途瞬态」；任务
   * 结束后合法存活的常态（done 任务常驻活会话、detach 平台会话台账）结构性不在
   * 账本内。历史上 sessions 与 retiredProviderSessions 两次把看板永久判忙（热更
   * 被「有任务在执行」挡死）；新增机制的在途状态走管线 begin/end 登记，不再自建
   * Map 挂进判定。回归对表 smoke-issue-pipeline 的 idle 不变式。 */
  isIdle(): boolean {
    return this.pipeline.isIdle()
  }

  /** 诊断「谁在忙」：供热更面板展示具体阻塞源（isIdle 为 true 时返回空数组）。
   *  运行中任务按标题+来源标签列出；管线在途源（ledger/launchHandles/eventBatchers/
   *  terminationTargets/executorCleanups/automation 等）各给具名中文说明与数量。 */
  describeBusyReasons(): string[] {
    if (this.isIdle()) return []
    const reasons: string[] = []
    for (const task of this.store.list()) {
      if (task.status !== 'running') continue
      const tag = task.consult
        ? '（专项咨询）'
        : task.borrow
          ? '（编外借调）'
        : task.investigation
          ? '（只读调查）'
          : task.parentTaskId
            ? '（子任务）'
          : task.council
            ? '（脑内会议）'
          : task.meetingId
            ? '（会议）'
            : isOfficeTask(task)
              ? '（办公室）'
              : task.suppressIssue
                ? '（后台任务）'
                : ''
      reasons.push(`运行中任务「${(task.title || task.id).slice(0, 40)}」${tag}`)
    }
    for (const source of this.pipeline.busySources()) {
      if (source.size <= 0) continue
      if (source.label === 'ledger') {
        const preview = this.pipeline.ledgerEntries().slice(0, 3).join('、')
        reasons.push(`执行管线在途台账 ${source.size} 条${preview ? `（${preview}）` : ''}`)
      } else if (source.label === 'launchHandles') {
        reasons.push(`启动句柄未回收 ${source.size} 个（一次性 CLI 进程仍在启动或运行）`)
      } else if (source.label === 'eventBatchers') {
        reasons.push(`事件批未收口 ${source.size} 个（回合事件尚未落盘）`)
      } else if (source.label === 'terminationTargets') {
        reasons.push(`终止目标未结算 ${source.size} 个（任务停止流程尚未完成）`)
      } else if (source.label === 'executorCleanups') {
        reasons.push(`执行器清理未完成 ${source.size} 组（孤儿进程或晚到会话仍在回收）`)
      } else if (source.label === 'automation') {
        reasons.push(`自动化任务在途 ${source.size} 个`)
      } else if (source.label === 'monitors') {
        reasons.push(`统一监测器在途 ${source.size} 个`)
      } else {
        reasons.push(`在途来源「${source.label}」${source.size} 项未收口`)
      }
    }
    return reasons
  }

  async shutdown() {
    // Drain accepted events while current Run claims are still valid, then
    // stop accepting provider callbacks before lifecycle invalidation.
    this.shuttingDown = true
    this.claimWaiters.notifyAll('shutdown')
    if (!await this.closeEventBatches(undefined, 2_000)) console.error('[TaskRunner] Shutdown left events in local recovery backups')
    this.disposeEventBatches()
    // First invalidate callbacks and stop owned sessions, then wait for any
    // Executor start races that resolve late and still need closing.
    // —— 执行态半部在内核 shutdownExecutionState 单点收口（F2）；runner 只清
    // 自己持有的工作流态与 executor/permissionBroker。
    this.monitorManager.dispose('shutdown')
    this.runtimeStatus.dispose()
    this.backgroundObserver.clearAll()
    try { this.backgroundTaskStore?.flush() } catch (error) { console.error('[TaskRunner] Failed to flush background task ledger on shutdown', error) }
    this.writeScopes.clear()
    this.dispatchRecovery.state.clear()
    this.claimWaiters.notifyAll('shutdown')
    await this.kernel.shutdownExecutionState()
    this.activeRunsMap.clear()
    this.activeTurns.clear()
    this.delegateLedger.clearSessionState()
    this.permissionBroker.shutdown()
    this.doomWindows.clear()
    for (const [tid, state] of this.runFeedbackStates) {
      this.closeRunFeedbackState(tid, state, true)
    }
    this.runFeedbackStates.clear()
    this.runScopes.clear()
    this.taskScopes.clear()
    await this.mcpServer.close()
    await this.executor.shutdown()
  }

  async answerUserQuestion(taskId: string, input: UserQuestionSubmitInput): Promise<{ ok: boolean; error?: string }> {
    return answerUserQuestionFlow({
      shuttingDown: this.shuttingDown, store: this.store, pushTask: (id) => this.pushTask(id),
      enqueue: (task) => this.enqueue(task), note: (id, text) => this.note(id, text),
      followUp: (id, content, opts) => this.followUp(id, content, opts)
    }, taskId, input)
  }

  sessionCount() {
    return this.kernel.sessionCount()
  }
}

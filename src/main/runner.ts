// 任务运行器：队列 + 生命周期 + 事件管道
// 状态机：queued → running → done | failed | cancelled
import { isSessionInvalidError } from './session-errors'
import { extractProtocolAction, FEEDBACK_BOUNDARY_EVENT_TYPE, isThinkingLevel, MAX_PENDING_FOLLOWUPS, MAX_PENDING_FOLLOWUP_CONTENT, PROTOCOL_ACTION_EVENT_TYPE, type ContextCompactResult, type ContextUsagePatch, type ExecutionOwner, type FeedbackBoundaryChannel, type PendingFollowUp, type ProtocolActionData, type Task, type TaskEvent, type TaskSuspendedReason, type TaskSuspendedState, type ThinkingLevel, type ThinkingSource } from '../shared/types'
import {
  adoptDispatchRecord,
  clampDispatchText,
  closeRequestSpan,
  createDispatchBatchId,
  createDispatchId,
  createRequestSpanId,
  deriveSegmentId,
  DISPATCH_DECISION_REASON_MAX_CHARS,
  effectiveDelegateOwner,
  effectiveDispatchRecordOwner,
  isDispatchDecision,
  isDispatchExecutionProtected,
  isolateDispatchRecord,
  makePromptExcerpt,
  markSpanDegraded,
  openRequestSpan,
  recordDispatchAbandoned,
  recordDispatchAccepted,
  recordDispatchAttempt,
  recordDispatchBarrier,
  recordDispatchBuildFailed,
  recordDispatchDecision,
  recordDispatchDedupHit,
  recordDispatchInvestigation,
  recordDispatchLinked,
  recordDispatchRejection,
  type CollabProtocol,
  type DispatchAdoptionTrigger,
  type DispatchAttemptKind,
  type DispatchBarrierKind,
  type DispatchLedger,
  type DispatchRecord,
  type DispatchRecoveryMode,
  type RecoveryHandoffTicket,
  type RequestSpanCloseState,
  type RequestSpanStamp,
  type ReviewActionMeta
} from '../shared/dispatch-identity'
import { computeDispatchRequestKey, computePromptDigest } from './dispatch-ledger'
import { resolveCollabProtocol } from './collab-protocol'
import { deliveryRepoKey, hasOpenDelivery } from './merge-queue'
import { areWriteScopesEqual, findWriteScopeOverlaps, normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../shared/write-scope'
import path from 'node:path'
import { mergeContextUsage, sameContextUsage } from '../shared/context-usage'
import { isSystemAgent, nextEscalatedThinkingLevel, type TriageAssessInput, type TriageAssessResult } from '../shared/triage'
import { deriveWorkspaceKeySync, isSubordinateActiveForLeader } from '../shared/team-evolution'
import { clampMaxCouncilMembers, DEFAULT_MAX_COUNCILS_PER_TASK } from '../shared/inner-council'
import { DEFAULT_MAX_BORROWS_PER_TASK, type BorrowCall } from '../shared/borrow'
import { DEFAULT_CONSULT_CONFIRM_SECONDS, DEFAULT_MAX_CONSULTS_PER_TASK, resolveConsultMode, type ConsultMode } from '../shared/consult'
import { WORKSPACE_MEMORY_MAX_CREATES_PER_RUN } from '../shared/workspace-memory'
import { ruleMatchesRole, type EffectiveWorkspaceRule } from '../shared/workspace-rules'
import { buildTaskLookup, normalizeRelayConclusion, resolveFamilyId, type FamilyMeetingLike, type FamilyNoteActor, type FamilyNoteMutationResult, type FamilyNoteRunnerPort } from '../shared/family'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { sameExecutionOwner, type DispatchLedgerMutationResult, type TaskExpectation, type TaskStore } from './store'
import { createExecutionOwner } from './persistence'
import { readTurnEndReason, turnErrorWithReason, type AgentBackend, type BackendExtraMcpServer, type BackendMcpEndpoint, type BackendSession, type BackendSessionEvents, type BackendTurnEndReason, type BackendTurnStamp, type DelegationTransport, type PermissionRequest, type BackendTurnResult, type SystemPromptMode } from './backends/types'
import { resolveAttachedMcpServers } from './backends/mcp-injection'
import { createDelegationSession, parseContinueMerged, stripContinue, parseDelegates, stripDelegates, stripRoundNotes, stripReviews, parseConsultsMerged, stripConsults, parseInvestigatesMerged, stripInvestigates, ancestorBudget, escapeProtocolLiterals, findUnmatchedConsultOpens, findUnmatchedInvestigateOpens, unmatchedConsultOpenReason, unmatchedInvestigateOpenReason, MAX_DEPTH, MAX_TOTAL_ROUNDS, type AgentLike, type DelegateCall, type DelegationSession, type ConsultCall, type InvestigateCall, type IssueCommentLike } from './delegate'
import { buildAgentPrompt, buildChildFollowUpPrompt, buildDelegationBlock, buildFollowUpDispatchAnchor, buildOpenDeliveriesNotice, buildForkNativePrompt, buildForkSnapshotPrompt, buildHostFraming, buildFallbackMcpBrief, buildMcpDelegationBlock, buildTurnAnchor, buildWorkspaceMemoryIndexBlock, buildFamilyNotesBlock, buildFamilyNotesDeltaBlock, buildRelayOriginContextBlock, resolveConsultTargets, handoffNoteBlock, transferContextBlock, buildTransferReceiveCue, delegateRecoveryNotice, investigationNoticeFeedback, CONTINUE_BLOCK, buildMcpContinueBlock, MCP_HANDOFF_RECEIVE_CUE, MCP_HANDOFF_CUE, HANDOFF_CUE, HANDOFF_RECEIVE_CUE, HANDOFF_START_CONFIRMED_CUE, type DelegateRecoveryNoticeOptions, type HostRoleKind, type HostWorkspaceKind } from './prompts'
import { parseRelayConclusionMerged, relayConclusionTimelineText, stripRelayConclusion } from './relay-conclusion'
import { McpDelegationServer, isAgentDeckMcpToolName, readTextPage, type McpRunBinding } from './mcp-delegation-server'
import {
  RunBaseMergeTracker,
  mergeChildToBase,
  mergeTaskIntegrationToBase,
  type AutoMergeHostPorts,
  type TaskMergeToBaseExtendedResult,
  type TaskMergeToBaseOptions,
  type ReviewMergeOutcome
} from './auto-merge'
import { buildForkSnapshotContext } from './fork'
import { deleteWorkspaceMemory, getWorkspaceMemoryIndex, readWorkspaceMemories, resolveWorkspaceMemoryLocation, searchWorkspaceMemories, upsertWorkspaceMemory } from './workspace-memory'
import { getActiveWorkspaceRules } from './workspace-rules'
import type { TeamEvolutionService } from './team-evolution'
import type { InnerCouncilService } from './inner-council'
import type { ConsultService } from './consult-service'
import { mergeIssueBorrowedSubordinates, resolveBorrowableAgents, type BorrowService } from './borrow-service'
import { isOfficeTask } from './agent-sessions'
import { findHandoffSuccessor, prepareManualTaskStart, repeatsHandoffPhase } from './handoff'
import { branchHead, commitAllDetailed, createWorktreeAtBranch, getResumableIntegrationBranch, inspectLargeRepoHint, isBranchCheckedOut, isIntegrationBranch, probeBranchExists, probeCurrentBranch, reclaimWorktree, reopenWorktreeForBranch, reportCopyRelPath, resolveRepositoryRoot, sameWorktreePath, verifyManagedIntegrationWorktreeSync, WORKTREE_ADD_MAX_TIMEOUT_MS, writeReportCopy, type GitRepositoryProbeResult, type LargeRepoHint } from './git'
import { capFamilyNotesDelta, countCodepoints } from './execution/feedback-budget'
import {
  buildFeedbackCopyMarkdown,
  createRunFeedbackState,
  formatReportTurnSuffix,
  persistFeedbackReportCopy,
  sanitizeReportTaskId,
  TaskFeedbackArchive,
  type FeedbackReport,
  type PersistedReportCopyInfo,
  type ReportCopyHint,
  type RunFeedbackState
} from './execution/feedback-store'
import {
  buildBorrowFeedbackPlan,
  buildConsultFeedbackPlan,
  buildCouncilFeedbackPlan,
  buildInvestigateFeedbackPlan,
  FeedbackPipeline,
  renderLateInvestigationAttachment,
  type ConsultFeedbackEntry,
  type CouncilFeedbackSectionSpec
} from './execution/feedback-pipeline'
import { TurnCoordinator, computeMaxFeedbackTurns } from './execution/turn-coordinator'
import { runCondition, runIdentity, TURN_ISOLATION_REQUIRED, RESUME_UNSUPPORTED_MESSAGE } from './execution/identity'
import type { RunClaim, TurnRecord } from './execution/identity'
import { SessionTurnRouter } from './execution/session-turn-router'
import { awaitCleanup } from './execution/cleanup'
import { gitRepositoryProbe } from './execution/git-probe-cache'
import { ExecutionKernel, turnTimeoutError, toolIdleBudgetMs, type WatchdogReleaseCause } from './execution/execution-kernel'
import { MonitorManager, createSystemMonitorClock, isTerminalOutcome, type MonitorDeliveryReceipt, type MonitorSignalPort } from './execution/monitor'
import { projectMonitorSnapshotToEvent } from './execution/monitor-events'
import { openTurnSettleMonitor } from './execution/turn-settle-monitor'
import { emitWorktreeCleanupVerificationEvent, type WorktreeBuildMonitorEventMeta } from './execution/worktree-build-monitor'
import { aggregateUsage, fmtTokens } from './usage'
import { EventPump } from './execution/event-pump'
import { DelegateLedger } from './execution/delegate-ledger'
import { ChildSpawner, computeSpawnMutexKey, type DispatchTelemetryPort, type OwnershipDispatchReconcileResult, type ReserveWriteScopeInput, type TaskCreator } from './execution/child-spawner'
import { raceDispatchAck } from './execution/dispatch-ack'
import { waitForChildTasks, type ChildWaitTuning } from './execution/child-wait'
import { waitTotalCapMs } from './execution/wait-policy'
import { TerminationCoordinator } from './execution/termination'
import { DoomWindow } from './execution/doom-window'

import { randomBytes } from 'node:crypto'
import { formatUserQuestionAnswer, type UserQuestionSubmitInput } from '../shared/user-question'

// 冻结面：以下符号的 smoke 直连消费以 `./runner` 为准（AGENTS.md 铁律），实现已在批次 1
// 迁入 src/main/execution/*，这里按原名 re-export——调用方与 smoke 零改动。
export { TURN_ISOLATION_REQUIRED, RESUME_UNSUPPORTED_MESSAGE } from './execution/identity'
export type { RunClaim, TurnRecord } from './execution/identity'
export { SessionTurnRouter } from './execution/session-turn-router'
export { setGitRepositoryProbeCacheProbeForTest } from './execution/git-probe-cache'
export { setDispatchAckWindowForTest } from './execution/dispatch-ack'
export type { GitRepositoryProbeCacheEvent } from './execution/git-probe-cache'

/** P-2 交接期对账等待旧在途建单结算的独立超时上限（复用建树总时限常量 WORKTREE_ADD_MAX_TIMEOUT_MS，允许测试注入） */
export const RECONCILE_OLD_SPAWN_TIMEOUT_MS = WORKTREE_ADD_MAX_TIMEOUT_MS
let reconcileOldSpawnTimeoutMsOverride: number | null = null
export function setReconcileOldSpawnTimeoutForTest(ms: number | null | undefined): void {
  reconcileOldSpawnTimeoutMsOverride = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : null
}

/** API 预设（主进程 presets.ts 的 ApiPreset 的运行时子集，避免环依赖） */
interface PresetLike {
  id: string
  name: string
  baseURL: string
  apiKey: string
  protocol?: 'anthropic' | 'openai'
}

/** 阶段接力处理器：主进程接 createTask（同 issue 新 run、新会话硬切） */
export type ContinueHandler = (input: { sourceTaskId: string; issueId: string; brief: string; start: 'auto' | 'parked'; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string }) => unknown

/** 思考档位标签（任务时间线状态事件用） */
const THINKING_LABEL: Record<ThinkingLevel, string> = { off: '关', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极致' }

/** 后台静默分诊器（RouteThinkingNode 与自动追问复用） */
export type TriageAssessor = (input: TriageAssessInput) => Promise<TriageAssessResult>

/** 静态思考档位解析（DT-1 铁律：绝不把 'auto' 传入后端）：优先任务显式档位，其次 Agent 固定 5 档 */
export function resolveStaticThinking(task: Pick<Task, 'thinking'>, agent?: Pick<AgentLike, 'thinking'>): ThinkingLevel | undefined {
  if (task.thinking && isThinkingLevel(task.thinking)) return task.thinking
  if (agent?.thinking && isThinkingLevel(agent.thinking)) return agent.thinking
  return undefined
}

/** Cross-leader consultation hook. The runner owns source-session turn order;
 * the host resolves the target office session and returns its final answer. */
export type ConsultHandler = (input: { sourceTaskId: string; call: ConsultCall; depth: number }) => Promise<string | null>
/** 调查处理器回执。字符串 = 调查报告正文（既有接线与 smoke 桩的兼容形态）；对象 = 带子单标识的结构化回执：
 *  report 报告 / failed 未产出结果 / pending 等待已结束但子单仍在跑。后两者绝不进「调查结果」正文。 */
export type InvestigateReceipt =
  | string
  | { kind: 'report'; childId: string; text: string; runId?: string; expected?: TaskExpectation; monitorId?: string }
  | { kind: 'failed'; childId?: string; text: string; runId?: string; expected?: TaskExpectation; monitorId?: string; retryQueuedCancel?: boolean }
  | { kind: 'pending'; childId: string; text: string; monitorId?: string }
export type InvestigateHandler = (input: { sourceTaskId: string; call: InvestigateCall; depth: number }) => Promise<InvestigateReceipt | null>

/** Maximum source-session consultation回合 per turn; target depth is capped separately. */
export const MAX_CONSULT_ROUNDS = 2

/** 阶段接力协议正文与接力/重命名指令集中在 src/main/prompts/handoff.ts */

/** 同一 Issue 上 <continue> 自继链上限（防无限自我接力） */
const MAX_HANDOFF_CHAIN = 8

/** 迟到调查回灌单次随消息附带的条数上限（单篇全文走统一无损落盘 + 预算节选，绝不硬截断） */
const LATE_INVESTIGATION_MAX_REPORTS = 5
import { classifyFailure } from './failure'
import { canTransition } from '../shared/taskflow'
import { Scheduler } from './scheduler'
import { PermissionBroker } from './permission-broker'
import { TaskFinalizer } from './task-finalizer'
import { Executor } from './executor'
import { IssuePipeline, type CancelDisposition } from './pipeline/issue-pipeline'
import { FlowEngine, type FlowNode, type FlowState } from './pipeline/flow'
import { RouteThinkingNode, StartNode, RunningNode, FinalizeNode, type ExecutionPorts } from './pipeline/nodes'
import { decideRetry } from './retry-policy'
import { DSH_TURN_BUDGET_MS } from './backends/dsh'
import { createTurnEvents, type RunnerEvent } from './execution/turn-events'
import type { BackgroundTaskStore } from './background-task-store'
import { BackgroundTaskObserver } from './execution/background-observer'

/** Main-process task creation dependency（批次 4b 随建单器迁 execution/child-spawner.ts，
 *  这里按原名 re-export——调用方与类型消费零改动）。 */
export type { ChildTaskCreator, TaskCreationRequest, TaskCreator } from './execution/child-spawner'

export interface RunnerPorts {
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
/** 后端连接已死的特征：命中后丢弃内存会话、降级 resume 重建（不再需要重启应用） */
const SESSION_DEAD_RE = /连接已关闭|进程退出|EPIPE|ENOTCONN|ECONNRESET|ECONNREFUSED|disconnected/i
// 远端会话失效判定共用 session-errors.isSessionInvalidError（404 需明确会话语境；503/429/模型 404/超时等临时错误绝不判失效）

/** 兜底等待：立即发送中断后等旧回合收尾的 2s 上限（不无限等，防旧回合挂死拖住新追问） */
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** 只读调查批量等待的提前唤醒与续等钩子（在途派单终局失败时让位给失败单先行回灌） */
interface InvestigateBatchWake {
  /** 提前唤醒条件（如在途派单出现终局失败）：成立即放弃本次等待、不产出回执 */
  wakeIf?: () => boolean
  onWoken?: () => void
  /** 续等：上次被唤醒的调查子单（calls 下标 → 子单 id），跳过建单直接重新等待 */
  resume?: ReadonlyMap<number, string>
  onSpawned?: (spawned: Map<number, string>) => void
}

export class TaskRunner {
  private store: TaskStore
  private backends: Map<string, AgentBackend>
  private opts: () => {
    concurrency: number; mode: string; notify: boolean; workerConcurrency?: number
    turnIdleTimeoutMs?: number; permissionTimeoutMs?: number
    maxRetryAttempts?: number; retryBackoffMs?: number; maxHandoffChain?: number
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
  /** B3 明确继承关系的自动重试谱系（taskId → 触发自动重试的失败 runId），仅允许自动重试换绑原调查监测 */
  private readonly pendingAutoRetryFromRun = new Map<string, string>()
  /** P-1 本次运行对应的被重试源 Run（taskId → { runId, retryOfRunId }），供受理记录写 retryOfRunId */
  private readonly runRetryOrigin = new Map<string, { runId: string; retryOfRunId: string }>()
  /** P-1 领队当前逻辑回合（由 openTurn 签发更新，与 seenKeys / takeEarlySpawns 严格解耦） */
  private readonly activeLogicalTurns = new Map<string, { runId: string; turnId: string }>()
  /** P-1 领队当前逻辑回合的惰性派单批次（同一逻辑回合复用，下一逻辑回合开启后轮换） */
  private readonly activeDispatchBatches = new Map<string, { runId: string; turnId?: string; batchId: string }>()
  /** P-2 C v1 建树前内存写入范围预约（leaderTaskId → Map<reservationKey, entry>），结算（linked/build_failed/abandoned）即释放 */
  private readonly activeWriteScopeReservations = new Map<string, Map<string, {
    reservationKey: string
    dispatchId?: string
    runId: string
    batchId?: string
    to: string
    scope: string[]
  }>>()
  /** P-2 C v1 按 batchId 绑定的本批领队写入范围（不落账，随 Run/任务清理） */
  private readonly batchLeaderWriteScopes = new Map<string, { taskId: string; runId: string; scope: string[] }>()
  /** P-1 派单账写入失败后的内存降级待补标集合（taskId → Set<requestSpanId>） */
  private readonly pendingDegradedSpans = new Map<string, Set<string>>()
  /** P-2 任务级内存一次性恢复交接票据（按精确 taskId 索引；重启自动消失） */
  private readonly recoveryTickets = new Map<string, RecoveryHandoffTicket>()
  /** P-2 任务级内存污点表（leaderTaskId → Map<dispatchId, reason>）；独立于会话/earlySpawns/单 Run 清扫，只在 forget/shutdown 清理 */
  private readonly dispatchTaints = new Map<string, Map<string, string>>()
  /** P-2 任务级换需求前旧跨度→既有派单集合（taskId → Map<oldSpanId, Set<dispatchId>>）；
   *  独立于单 Run 生命周期，只在 forget/shutdown 清理，clearRunDispatchTransientState 不得碰它；
   *  记录换需求当下旧跨度已存在的 dispatchId（不依赖时钟），保证指针写失败后跨后继 Run 仍锁定旧交付为 observe 且禁去重，
   *  同时不误伤指针写失败后由新需求 Run 落到旧跨度名下的新交付。 */
  private readonly observeOnlySpans = new Map<string, Map<string, Set<string>>>()
  /** P-2 本 Run 意在开新跨度的显式宿主内存事实（runId → taskId；随 Run 清理，与 requestSpanId 指针是否写成功无关） */
  private readonly newSpanIntentRuns = new Map<string, string>()
  /** P-2 本 Run 恢复提示预览中向领队声明「正在接手」的派单集合（用于对比实际收编数，防止落下的单静默消失） */
  private readonly previewedRecoveryAdoptions = new Map<string, {
    runId: string
    items: Map<string, { childId?: string; worker?: string }>
    reportedMissing: Set<string>
  }>()
  /** P-2 交接期对账等待旧建单时的 claim 失权/关机即刻唤醒表（runId → waiters） */
  private readonly claimInvalidationWaiters = new Map<string, Set<(reason?: 'shutdown' | 'invalidated') => void>>()
  /** P-2 当前 Run 已消费的交接上下文（按领队 taskId 绑定 runId，供回合末二次扫编、先重发后收编对账、重装重建登记与连续失败下一跳使用） */
  private readonly activeRunHandoffs = new Map<string, {
    runId: string
    trigger: DispatchAdoptionTrigger
    sourceRunIds: string[]
    committed: boolean
    consumedTicket?: RecoveryHandoffTicket
    takenChildIds: Set<string>
    adoptedDeliveredIds: Set<string>
    failedAdoptionReasons: Map<string, string>
    adoptedRecords: Array<{ dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }>
    manualCheckRecords: Array<{ dispatchId: string; childId?: string; worker?: string; reason: string }>
    abandonedBuildingRecords: Array<{ dispatchId: string; worker?: string; reason?: string }>
  }>()
  /** P-2 B1 只读协作协议会话级冻结快照（与常驻会话同生命周期；rebind 不刷新，closeSession/冷恢复/forget/shutdown 重置） */
  private readonly sessionCollabProtocols = new Map<string, CollabProtocol>()
  /** B3 调查子单首次排队待启动登记：仅建单时尚未运行、未经取消/移动/重跑的原调查单可在首次 runTask 绑定到原监测，防人工重跑冒领 */
  private readonly pendingInitialInvestigationRun = new Set<string>()
  /** H1 自动重试重新排队但尚未启动新运行即被取消的明确谱系（monitorId → 原绑定 runId + 取消快照版本期望），
   *  确保父调查收到如实取消回执而非被误判 superseded，且绝不放宽匿名终态规则或让后续人工重跑冒领 */
  private readonly cancelledRetryLineage = new Map<string, { taskId: string; originRunId: string; expected: TaskExpectation }>()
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
  /** doom-loop 人工放行触发的待消费升档任务集合：下一回合自动升档且不被静默分诊降回 */
  private readonly doomEscalatedTasks = new Set<string>()
  private cancellationDrains = new Map<string, number>()
  private meetingGuard: ((task: Task) => boolean) | null = null
  private activeRunsMap = new Map<string, Promise<unknown>>()
  private activeTurns = new Map<string, Promise<unknown>>()
  /** 待发送队列自动派发守卫：任务 done 后正在逐条 drain 的 taskId 集合（防重入/关机暂停） */
  private readonly pendingFollowUpDrains = new Set<string>()
  /** 「立即发送」中断→续聊过渡守卫：同一任务瞬时只允许一次中断续聊 */
  private readonly immediateFollowUps = new Set<string>()
  /** 正在执行原生上下文压缩的 taskId 集合（防止与 followUp 或重复点击并发竞争） */
  private readonly compactingTasks = new Set<string>()
  /** 本地回环 Per-Run MCP Server（惰性拉起，服务支持 delegationTransport='mcp' 的后端） */
  private readonly mcpServer = new McpDelegationServer()
  /** Run 级回灌状态所有权（按 RunClaim 持有，与 McpDelegationServer 解耦；startIsolatedTurn 同 Run 复用，新 Run 新建，compare-and-delete 防误删） */
  private readonly runFeedbackStates = new Map<string, RunFeedbackState>()
  /** Task 级只读回灌报告档案（跨 Run 保留非派单全文索引；随 forget / shutdown 清理） */
  private readonly taskFeedbackArchives = new Map<string, TaskFeedbackArchive>()
  /** 非 Git / 只读 / 不可写工作区的托管报告副本兜底目录（由主进程注入 userData/reports） */
  private fallbackReportsDir: string | null = null
  /** 单次运行期自动合入到当前分支的状态追踪器（跨 MCP submit_review 即时合入与委派收尾共享） */
  private readonly runMergeTrackers = new Map<string, RunBaseMergeTracker>()
  /** 单次运行期新建工作区记忆计数（按 taskId + claim.runId 绑定，防一次任务顺手刷多条，更新已有条目不占额度） */
  private readonly runMemoryCreates = new Map<string, { runId: string; count: number }>()
  /** 当前活跃回合是否属于会议发言回合（办公室会话按回合放行 agentdeck_investigate） */
  private readonly activeMeetingTurns = new Map<string, boolean>()
  /** 缓存任务解析后的主工作区等价键（用于工作区专属分身过滤与战绩归档） */
  private readonly taskWorkspaceKeys = new Map<string, string>()
  /** 缓存任务生效中的用户开发规则（全局 + 工作区，启动/续聊时加载，供 Host Framing 与 MCP 上下文读取） */
  private readonly taskWorkspaceRules = new Map<string, EffectiveWorkspaceRule[]>()
  /** 缓存大仓引导信息（主工作区 fileCount 与主要目录，供 Host Framing 与 agentdeck_context 推荐 sparse 派单） */
  private readonly taskLargeRepoHints = new Map<string, LargeRepoHint>()
  private readonly onTaskChanged?: (task: Task) => void
  constructor(
    store: TaskStore,
    backends: Map<string, AgentBackend>,
    opts: () => { concurrency: number; mode: string; notify: boolean; workerConcurrency?: number },
    onTaskChanged?: (task: Task) => void,
    ports: Partial<RunnerPorts> = {}
  ) {
    this.store = store
    this.backends = backends
    this.opts = opts
    this.onTaskChanged = onTaskChanged
    const send = ports.send ?? (() => {})
    const notify = ports.notify ?? (() => {})
    this.ports = {
      send,
      notify,
      onTaskEvent: ports.onTaskEvent,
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
      cancelTask: (childId) => { void this.cancel(childId) },
      pushTask: (taskId) => this.pushTask(taskId),
      spawnDelegateChild: (taskId, call) => this.spawnDelegateChild(taskId, call),
      listChildTasks: (parentTaskId) => this.store.list().filter((task) => task.parentTaskId === parentTaskId),
      hasPendingRetry: (taskId) => this.hasPendingRetry(taskId),
      shouldPreserveOnLeaderFailure: (leaderTaskId, child) => this.isChildProtectedForLeader(leaderTaskId, child)
    })
    // doom 窗（批次 5）先于回合事件工厂装配：observeToolCall 端口直连（惰性调用，
    // 构造期不触发）；askPermission/isCurrentRun 经端口注入（§6.5）
    this.doomWindows = new DoomWindow({
      taskOf: (taskId) => this.store.get(taskId),
      matches: (taskId, expected) => this.store.matches(taskId, expected),
      doomLoopThreshold: () => this.opts().doomLoopThreshold,
      appendEvent: (taskId, event, expected) => this.store.appendEvent(taskId, event, expected),
      pushEvent: (taskId, event) => this.pushEvent(taskId, event),
      askPermission: (taskId, request) => this.askPermission(taskId, request),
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
        this.doomEscalatedTasks.add(taskId)
        this.note(taskId, `思考强度自动升档：${THINKING_LABEL[next]}（${reason}，下回合生效）`, runCondition(claim))
        this.pushTask(taskId)
      }
    })
    // 回合事件工厂（批次 3b）先于内核装配：端口回调引用 runner 编排面（惰性调用，
    // 构造期不触发）；store/kernel/pump 的访问全部经窄端口注入（§6.3 3b 端口清单）
    let hostedTurnProxySeq = 0
    this.turnEvents = createTurnEvents({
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
      observeToolCall: (taskId, event, claim) => this.doomWindows.observeToolCall(taskId, event, claim),
      pushEvent: (taskId, e) => this.pushEvent(taskId, e),
      onTaskEvent: (taskId, event) => this.ports.onTaskEvent?.(taskId, event),
      pushTask: (taskId) => this.pushTask(taskId),
      askPermission: (taskId, req) => this.askPermission(taskId, req),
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
      forget: (batcher) => this.eventPump.forget(batcher)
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
        if (prevRunId) this.notifyClaimInvalidated(prevRunId)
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
      reserveWriteScope: (input) => this.reserveWriteScope(input),
      releaseWriteScope: (input) => this.releaseWriteScope(input),
      reconcileOwnershipDispatch: (input) => this.reconcileOwnershipDispatch(input)
    })
    this.permissionBroker = new PermissionBroker((taskId, request) => {
      send('task:permission', { taskId, request })
    }, () => this.opts().permissionTimeoutMs ?? 5 * 60 * 1000, (taskId) => this.workVersion(taskId))
    this.finalizer = new TaskFinalizer(store, (taskId) => this.pushTask(taskId), undefined, (taskId, outcome) => {
      void this.pipeline.settle(taskId, outcome, { actor: 'runner' })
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
      if (context.source !== 'cancel' || outcome !== 'cancelled') return
      const isSuperseded = context.cancelDisposition === 'superseded'
      const cancelledRunId = context.runId
      for (const child of this.store.list().filter((t) =>
        t.parentTaskId === task.id && (t.status === 'running' || t.status === 'queued' || (t.status === 'failed' && this.hasPendingRetry(t.id)))
      )) {
        if (isSuperseded) {
          const childOwner = effectiveDelegateOwner(child)
          if (cancelledRunId && childOwner && childOwner !== cancelledRunId) continue
          if (this.isChildProtectedForLeader(task.id, child)) {
            this.note(task.id, `新追问取代当前回合：保留受保护的 MCP 子单「${child.title}」待新回合收编`)
            continue
          }
        }
        void this.cancel(child.id)
      }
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
      () => this.shuttingDown ? [] : this.store.list().filter((task) => this.meetingGuardAllows(task)),
      () => ({ concurrency: this.opts().concurrency, workerConcurrency: this.opts().workerConcurrency }),
      (taskId) => this.trackMap(this.activeRunsMap, taskId, this.run(taskId).catch((error) => {
        console.error('[Scheduler] Task launch failed', error)
      })),
      (agentId) => this.getTeam?.().find((agent) => agent.id === agentId)?.maxConcurrentTasks
    )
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
    this.permissionBroker.setWorkVersion(taskId, this.workVersion(taskId))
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
    this.onTaskChanged?.(task)
    this.ports.send('task:updated', task)
  }
  /** 纯派单账变更的窄推送（只发 task:updated，不刷新权限版本、不唤醒接力调度、不结算借调、不触发 onTaskChanged） */
  private emitTaskUpdated(task: Task) {
    this.ports.send('task:updated', task)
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
  private buildRequestSpanStamp(spanId: string, opened: boolean, leaderCapable: boolean): RequestSpanStamp {
    return {
      id: spanId,
      ...(opened ? { opened: true as const } : {}),
      ...(leaderCapable ? { leaderCapable: true as const } : {})
    }
  }
  /** 纯事务内补投影辅助（零额外 store 读）：仅当跨度等于当前指针且账中缺失时补一条 inherited 投影 */
  private ensureSpanProjectionIfCurrent(
    ledger: DispatchLedger | undefined,
    task: Task,
    spanId: string,
    opts: { runId?: string; leaderCapable?: boolean; exempt?: boolean }
  ): DispatchLedger | undefined {
    if (!spanId || opts.exempt || isOfficeTask(task) || task.meetingId) return ledger
    if (ledger?.spans.some((s) => s.id === spanId)) return ledger
    if (task.requestSpanId?.trim() !== spanId) return ledger
    const segmentId = task.segmentId?.trim() || deriveSegmentId(task.id)
    return openRequestSpan(ledger, {
      id: spanId,
      segmentId,
      origin: 'inherited',
      ...(task.trigger ? { trigger: task.trigger } : {}),
      openedAt: Date.now(),
      ...(opts.runId ? { openedRunId: opts.runId } : {}),
      ...(opts.leaderCapable ? { leaderCapable: true } : {})
    })
  }
  /** 旁路派单账写入单点：统一经 store.tryMutateDispatchLedger 原子提交；失败不抛错、尽力标记 degraded；
   *  纯账变更只发窄 task:updated 推送（不走 pushTask）。
   *  opts.retryOriginalOnFailure=true（D1 recordAccepted 专属）：首写失败时先记 degraded 待补标，
   *  再以同一 reducer（同一 dispatchId）幂等重试一次受理写并顺带落盘 degraded，返回最终提交结果。 */
  private mutateDispatchLedgerBestEffort(
    taskId: string,
    spanId: string | undefined,
    reducer: (ledger: DispatchLedger | undefined, task: Task) => DispatchLedger | undefined,
    opts: { notify?: boolean; expected?: TaskExpectation; leaderCapable?: boolean; exempt?: boolean; runId?: string; retryOriginalOnFailure?: boolean } = {}
  ): DispatchLedgerMutationResult {
    const applyPendingDegraded = (next: DispatchLedger | undefined): DispatchLedger | undefined => {
      const pending = this.pendingDegradedSpans.get(taskId)
      if (!pending || !pending.size || !next) return next
      let cur: DispatchLedger = next
      for (const sid of pending) cur = markSpanDegraded(cur, sid)
      return cur
    }
    const clearAppliedDegraded = (ledger: DispatchLedger | undefined) => {
      const pending = this.pendingDegradedSpans.get(taskId)
      if (!pending || !pending.size || !ledger) return
      for (const sid of [...pending]) {
        if (ledger.spans.some((s) => s.id === sid && s.degraded === true)) pending.delete(sid)
      }
      if (pending.size === 0) this.pendingDegradedSpans.delete(taskId)
    }

    const res = this.store.tryMutateDispatchLedger(
      taskId,
      (current, task) => applyPendingDegraded(reducer(current, task)),
      opts.expected
    )
    if (res.ok) {
      clearAppliedDegraded(res.ledger)
      if (res.changed && res.task && opts.notify !== false) {
        this.emitTaskUpdated(res.task)
      }
      return res
    }

    let degradedSpanId = spanId?.trim()
    if (!degradedSpanId) {
      try { degradedSpanId = this.store.get(taskId)?.requestSpanId?.trim() } catch {}
    }
    if (degradedSpanId) {
      let set = this.pendingDegradedSpans.get(taskId)
      if (!set) {
        set = new Set()
        this.pendingDegradedSpans.set(taskId, set)
      }
      set.add(degradedSpanId)
    }
    if (opts.retryOriginalOnFailure) {
      const retry = this.store.tryMutateDispatchLedger(
        taskId,
        (current, task) => applyPendingDegraded(reducer(current, task)),
        opts.expected
      )
      if (retry.ok) {
        clearAppliedDegraded(retry.ledger)
        if (retry.changed && retry.task && opts.notify !== false) {
          this.emitTaskUpdated(retry.task)
        }
        return retry
      }
      return retry
    }
    if (degradedSpanId) {
      const fallback = this.store.tryMutateDispatchLedger(taskId, (current, task) => {
        const base = this.ensureSpanProjectionIfCurrent(current, task, degradedSpanId!, {
          runId: opts.runId ?? task.runId,
          leaderCapable: opts.leaderCapable,
          exempt: opts.exempt
        })
        return applyPendingDegraded(base)
      })
      if (fallback.ok) {
        clearAppliedDegraded(fallback.ledger)
        if (fallback.changed && fallback.task && opts.notify !== false) {
          this.emitTaskUpdated(fallback.task)
        }
      }
    }
    return res
  }
  /** 按当前逻辑回合（openTurn 签发）惰性解析或创建 batchId；同一逻辑回合内所有受理复用同一 batchId */
  private resolveBatchForAccept(taskId: string, originRunId: string): { batchId: string; originTurnId?: string } {
    const logical = this.activeLogicalTurns.get(taskId)
    const turnId = logical && logical.runId === originRunId ? logical.turnId : undefined
    const existing = this.activeDispatchBatches.get(taskId)
    if (existing && existing.runId === originRunId && existing.turnId === turnId) {
      return { batchId: existing.batchId, ...(turnId ? { originTurnId: turnId } : {}) }
    }
    const batchId = createDispatchBatchId()
    this.activeDispatchBatches.set(taskId, { runId: originRunId, ...(turnId ? { turnId } : {}), batchId })
    return { batchId, ...(turnId ? { originTurnId: turnId } : {}) }
  }
  private clearRunDispatchTransientState(taskId: string, runId: string) {
    if (this.activeLogicalTurns.get(taskId)?.runId === runId) this.activeLogicalTurns.delete(taskId)
    if (this.activeDispatchBatches.get(taskId)?.runId === runId) this.activeDispatchBatches.delete(taskId)
    if (this.runRetryOrigin.get(taskId)?.runId === runId) this.runRetryOrigin.delete(taskId)
    this.newSpanIntentRuns.delete(runId)
    if (this.previewedRecoveryAdoptions.get(taskId)?.runId === runId) this.previewedRecoveryAdoptions.delete(taskId)
    this.notifyClaimInvalidated(runId)
    for (const [bid, entry] of this.batchLeaderWriteScopes) {
      if (entry.taskId === taskId && entry.runId === runId) this.batchLeaderWriteScopes.delete(bid)
    }
    const reservations = this.activeWriteScopeReservations.get(taskId)
    if (reservations) {
      for (const [key, entry] of reservations) {
        if (entry.runId === runId) reservations.delete(key)
      }
      if (reservations.size === 0) this.activeWriteScopeReservations.delete(taskId)
    }
  }
  private notifyClaimInvalidated(runId: string | undefined, reason: 'shutdown' | 'invalidated' = 'invalidated'): void {
    if (!runId) return
    const waiters = this.claimInvalidationWaiters.get(runId)
    if (!waiters) return
    this.claimInvalidationWaiters.delete(runId)
    for (const wake of waiters) {
      try { wake(reason) } catch {}
    }
  }
  private notifyAllClaimsInvalidated(reason: 'shutdown' | 'invalidated' = 'invalidated'): void {
    const all = [...this.claimInvalidationWaiters.values()]
    this.claimInvalidationWaiters.clear()
    for (const set of all) {
      for (const wake of set) {
        try { wake(reason) } catch {}
      }
    }
  }
  /** P-2 C v1 写入范围同步预约：在建树前同一同步栈内登记并比对内存预约、在途账单与本批领队声明；命中只预警，绝不拒单 */
  private reserveWriteScope(input: ReserveWriteScopeInput): string[] {
    const platform = process.platform
    const scope = normalizeWriteScope(input.scope, { platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
    const leaderScopeInput = input.leaderScope?.length
      ? normalizeWriteScope(input.leaderScope, { platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
      : []
    const batchId = input.batchId?.trim() || (input.runId ? this.resolveBatchForAccept(input.leaderTaskId, input.runId).batchId : undefined)
    const warnings: string[] = []
    const formatScopeSample = (entries: readonly string[], maxSamples = 3): string => {
      const shown = entries.slice(0, maxSamples).join('、')
      return entries.length > maxSamples ? `${shown} 等 ${entries.length} 项` : shown
    }
    const formatOverlapSample = (overlaps: ReadonlyArray<{ left: string; right: string }>, maxSamples = 3): string => {
      const shown = overlaps.slice(0, maxSamples).map((pair) => (pair.left === pair.right ? pair.left : `${pair.left} ↔ ${pair.right}`)).join('、')
      return overlaps.length > maxSamples ? `${shown} 等 ${overlaps.length} 处` : shown
    }

    const existingBatchLeader = batchId ? this.batchLeaderWriteScopes.get(batchId) : undefined
    let boundLeaderScope: string[] | undefined = existingBatchLeader?.scope
    if (leaderScopeInput.length > 0) {
      if (!existingBatchLeader) {
        boundLeaderScope = [...leaderScopeInput]
        if (batchId) {
          this.batchLeaderWriteScopes.set(batchId, {
            taskId: input.leaderTaskId,
            runId: input.runId,
            scope: boundLeaderScope
          })
        }
      } else if (!areWriteScopesEqual(existingBatchLeader.scope, leaderScopeInput, platform)) {
        warnings.push(`范围预警：本批领队范围已绑定（${formatScopeSample(existingBatchLeader.scope)}），本次声明（${formatScopeSample(leaderScopeInput)}）不一致，沿用首次声明。`)
      }
    }

    if (scope.length === 0) return warnings

    const taskReservations = this.activeWriteScopeReservations.get(input.leaderTaskId)
    const reservedDispatchIds = new Set<string>()
    if (taskReservations) {
      for (const existing of taskReservations.values()) {
        if (existing.reservationKey === input.reservationKey) continue
        if (input.dispatchId && existing.dispatchId === input.dispatchId) continue
        if (existing.dispatchId) reservedDispatchIds.add(existing.dispatchId)
        const overlaps = findWriteScopeOverlaps(scope, existing.scope, platform)
        if (overlaps.length > 0) {
          const label = existing.dispatchId ? `${existing.to}（${existing.dispatchId}）` : existing.to
          warnings.push(`范围预警：与在途建单 ${label} 的写入范围重叠（${formatOverlapSample(overlaps)}）。`)
        }
      }
    }

    const leaderTask = this.store.get(input.leaderTaskId)
    const ledgerRecords = leaderTask?.dispatchLedger?.records ?? []
    let childrenByDispatchId: Map<string, Task> | null = null
    for (const rec of ledgerRecords) {
      if (!rec.writeScope?.length) continue
      if (input.dispatchId && rec.dispatchId === input.dispatchId) continue
      if (reservedDispatchIds.has(rec.dispatchId)) continue
      if (rec.state === 'build_failed' || rec.state === 'abandoned') continue
      let child: Task | undefined
      if (rec.childTaskId) {
        child = this.store.get(rec.childTaskId)
      } else if (rec.state === 'accepted') {
        if (!childrenByDispatchId) {
          childrenByDispatchId = new Map()
          for (const candidate of this.store.list()) {
            if (candidate.parentTaskId === input.leaderTaskId && candidate.dispatchId) {
              childrenByDispatchId.set(candidate.dispatchId, candidate)
            }
          }
        }
        child = childrenByDispatchId.get(rec.dispatchId)
      }
      if (!child || (child.status !== 'queued' && child.status !== 'running')) continue
      const overlaps = findWriteScopeOverlaps(scope, rec.writeScope, platform)
      if (overlaps.length > 0) {
        const statusLabel = child.status === 'running' ? '运行中' : '排队中'
        warnings.push(`范围预警：与${statusLabel}子单 ${rec.to}（${child.id}）的写入范围重叠（${formatOverlapSample(overlaps)}）。`)
      }
    }

    if (boundLeaderScope && boundLeaderScope.length > 0) {
      const leaderOverlaps = findWriteScopeOverlaps(scope, boundLeaderScope, platform)
      if (leaderOverlaps.length > 0) {
        warnings.push(`范围预警：与本批领队写入范围重叠（${formatOverlapSample(leaderOverlaps)}）。`)
      }
    } else {
      warnings.push('范围预警：未声明领队范围，未检测与领队的重叠。')
    }

    let map = this.activeWriteScopeReservations.get(input.leaderTaskId)
    if (!map) {
      map = new Map()
      this.activeWriteScopeReservations.set(input.leaderTaskId, map)
    }
    map.set(input.reservationKey, {
      reservationKey: input.reservationKey,
      ...(input.dispatchId ? { dispatchId: input.dispatchId } : {}),
      runId: input.runId,
      ...(batchId ? { batchId } : {}),
      to: input.to,
      scope: [...scope]
    })
    return warnings
  }
  /** P-2 C v1 释放内存写入范围预约（建单失败/中止/抛错，或 linked 后移交账中记录承担） */
  private releaseWriteScope(input: { leaderTaskId: string; reservationKey: string }): void {
    const map = this.activeWriteScopeReservations.get(input.leaderTaskId)
    if (!map) return
    map.delete(input.reservationKey)
    if (map.size === 0) this.activeWriteScopeReservations.delete(input.leaderTaskId)
  }
  /** 构造注入给 ChildSpawner 的旁路派单账窄端口 */
  private createDispatchTelemetryPort(): DispatchTelemetryPort {
    return {
      recordAccepted: (input) => {
        const leader = this.store.get(input.taskId)
        if (!leader || this.isDispatchIdentityExempt(leader)) return null
        const spanId = leader.requestSpanId?.trim()
        if (!spanId) return null
        const segmentId = leader.segmentId?.trim() || deriveSegmentId(leader.id)
        const leaderCapable = this.isLeaderCapable(leader, this.backends.get(leader.backend))
        const { batchId, originTurnId } = this.resolveBatchForAccept(input.taskId, input.originRunId)
        const retryEntry = this.runRetryOrigin.get(input.taskId)
        const retryOfRunId = retryEntry && retryEntry.runId === input.originRunId ? retryEntry.retryOfRunId : undefined
        const dispatchId = createDispatchId()
        const normalizedWriteScope = input.writeScope?.length
          ? normalizeWriteScope(input.writeScope, { platform: process.platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
          : []
        const promptDigest = computePromptDigest(input.prompt)
        const promptExcerpt = makePromptExcerpt(input.prompt)
        const now = Date.now()
        let resolvedSegmentId = segmentId
        const res = this.mutateDispatchLedgerBestEffort(
          input.taskId,
          spanId,
          (ledger, latestTask) => {
            if (isOfficeTask(latestTask) || latestTask.meetingId) return ledger
            const liveSpanId = latestTask.requestSpanId?.trim()
            if (!liveSpanId) return ledger
            const liveSegmentId = latestTask.segmentId?.trim() || deriveSegmentId(latestTask.id)
            resolvedSegmentId = liveSegmentId
            const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, liveSpanId, {
              runId: input.originRunId,
              leaderCapable,
              exempt: false
            })
            const requestKey = computeDispatchRequestKey({
              leaderTaskId: input.taskId,
              requestSpanId: liveSpanId,
              segmentId: liveSegmentId,
              agentId: input.requestKeyAgentId,
              prompt: input.prompt
            })
            return recordDispatchAccepted(base, {
              dispatchId,
              requestSpanId: liveSpanId,
              batchId,
              originRunId: input.originRunId,
              ...(originTurnId ? { originTurnId } : {}),
              ...(retryOfRunId ? { retryOfRunId } : {}),
              requestKey,
              channel: input.channel,
              ...(input.channel === 'mcp' ? { protectable: true } : {}),
              ...(normalizedWriteScope.length ? { writeScope: normalizedWriteScope } : {}),
              ...(input.borrowId ? { borrowId: input.borrowId } : {}),
              to: input.to,
              ...(input.agentId ? { agentId: input.agentId } : {}),
              promptDigest,
              promptExcerpt,
              ...(input.taskType ? { taskType: input.taskType } : {}),
              acceptedAt: now
            })
          },
          { leaderCapable, exempt: false, runId: input.originRunId, retryOriginalOnFailure: true }
        )
        // D1 受理口径：以最终提交的账内确有该 dispatchId 记录为成功，否则返回 null（按旧语义处置）
        const committed = res.ok
          ? res.ledger?.records.find((r) => r.dispatchId === dispatchId)
          : undefined
        return committed
          ? { dispatchId: committed.dispatchId, requestSpanId: committed.requestSpanId, segmentId: resolvedSegmentId, batchId: committed.batchId }
          : null
      },
      recordLinked: (taskId, requestSpanId, dispatchId, childTaskId, linkedAt) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchLinked(ledger, { dispatchId, childTaskId, linkedAt })
        )
      },
      recordBuildFailed: (taskId, requestSpanId, dispatchId, failReason) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchBuildFailed(ledger, { dispatchId, ...(failReason ? { failReason } : {}) })
        )
      },
      recordAbandoned: (taskId, requestSpanId, dispatchId, reason) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchAbandoned(ledger, { dispatchId, ...(reason ? { reason } : {}) })
        )
      },
      recordGuardRejection: (taskId, requestSpanId, reason, at) => {
        const leader = this.store.get(taskId)
        if (!leader || this.isDispatchIdentityExempt(leader)) return
        const leaderCapable = this.isLeaderCapable(leader, this.backends.get(leader.backend))
        this.mutateDispatchLedgerBestEffort(
          taskId,
          requestSpanId,
          (ledger, latestTask) => {
            const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, requestSpanId, {
              runId: latestTask.runId,
              leaderCapable,
              exempt: false
            })
            return recordDispatchRejection(base, { requestSpanId, code: 'guard', reason, at })
          },
          { leaderCapable, exempt: false }
        )
      },
      recordDedupHit: (taskId, requestSpanId, childTaskId, dispatchId) => {
        this.mutateDispatchLedgerBestEffort(taskId, requestSpanId, (ledger) =>
          recordDispatchDedupHit(ledger, { childTaskId, ...(dispatchId ? { dispatchId } : {}) })
        )
      }
    }
  }
  /** 判定指定跨度是否存在未完成、未送达、失败未恢复（含自动重试退避中）的交付；只读账与子 Task 现有字段 */
  private hasOutstandingDeliveries(
    prevSpanId: string,
    ledger: DispatchLedger | undefined,
    childTasks: readonly Task[]
  ): boolean {
    const childrenById = new Map(childTasks.map((c) => [c.id, c]))
    const spanRecords = (ledger?.records ?? []).filter((r) => r.requestSpanId === prevSpanId)
    const isChildResolved = (child: Task, rec?: DispatchRecord): boolean => {
      if (child.status === 'queued' || child.status === 'running') return false
      if (child.status === 'failed') return false
      if (child.status === 'done') {
        if (child.delegateSourceRunId && !child.delegateDeliveredAt) {
          if (rec?.channel === 'borrow' && rec.borrowId && this.borrowService?.get(rec.borrowId)?.status === 'done') {
            return true
          }
          return false
        }
        return true
      }
      if (child.status === 'cancelled') {
        if (child.delegateSourceRunId && !child.delegateDeliveredAt) return false
        return true
      }
      return false
    }
    const recoveredRequestKeys = new Set<string>()
    for (const rec of spanRecords) {
      if (rec.state !== 'linked' || !rec.childTaskId) continue
      const child = childrenById.get(rec.childTaskId)
      if (child && child.status === 'done' && isChildResolved(child, rec)) {
        recoveredRequestKeys.add(rec.requestKey)
      }
    }
    const checkedChildIds = new Set<string>()
    for (const rec of spanRecords) {
      if (rec.state === 'accepted') return true
      if (rec.state === 'abandoned') continue
      if (rec.state === 'build_failed') {
        if (!recoveredRequestKeys.has(rec.requestKey)) return true
        continue
      }
      if (rec.state === 'linked') {
        if (!rec.childTaskId) return true
        checkedChildIds.add(rec.childTaskId)
        const child = childrenById.get(rec.childTaskId)
        if (!child) continue
        if (child.status === 'failed' && !this.isChildTerminalSettled(child)) return true
        if (child.status === 'failed' && !recoveredRequestKeys.has(rec.requestKey)) return true
        if (!isChildResolved(child, rec)) return true
      }
    }
    for (const child of childTasks) {
      if (checkedChildIds.has(child.id)) continue
      if (child.requestSpanId !== prevSpanId) continue
      if (child.investigation || child.council || child.consult) continue
      if (!isChildResolved(child)) return true
    }
    return false
  }
  /** 子单两处认领成功后向父单派单账幂等回写执行尝试（静默落空，不触发接力调度、借调结算或 Issue 评论） */
  private recordChildDispatchAttempt(
    child: Task,
    childRunId: string,
    entry: 'run' | 'followup',
    opts: { isAutoRetry?: boolean; followUpOrigin?: 'user' } = {}
  ): void {
    const parentTaskId = child.parentTaskId?.trim()
    const dispatchId = child.dispatchId?.trim()
    if (!parentTaskId || !dispatchId || !childRunId) return
    const parent = this.store.get(parentTaskId)
    if (!parent || this.isDispatchIdentityExempt(parent)) return
    const targetRecord = parent.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    const fallbackSpanId = targetRecord?.requestSpanId ?? child.requestSpanId?.trim() ?? parent.requestSpanId?.trim()
    const startedAt = child.startedAt ?? Date.now()
    const res = this.mutateDispatchLedgerBestEffort(parentTaskId, fallbackSpanId, (ledger) => {
      if (!ledger) return ledger
      const rec = ledger.records.find((r) => r.dispatchId === dispatchId)
      if (!rec) return ledger
      const hasAttempts = Boolean(rec.attempts?.first || (rec.attempts?.recent.length ?? 0) > 0)
      const kind: DispatchAttemptKind = !hasAttempts
        ? 'initial'
        : entry === 'followup'
          ? (opts.followUpOrigin === 'user' ? 'user_followup' : 'followup')
          : (opts.isAutoRetry ? 'auto_retry' : 'rerun')
      return recordDispatchAttempt(ledger, {
        dispatchId,
        childTaskId: child.id,
        childRunId,
        kind,
        startedAt
      })
    })
    // R6-1：尝试写账失败给该记录打任务级内存污点，防止后续追问因首跑缺失被误判成 initial 而获得保护
    if (!res.ok) {
      this.taintDispatchRecord(parentTaskId, dispatchId, '子单执行尝试写账失败')
    }
  }

  // ---- P-2 受理所有权运行时：任务级污点、保护资格、正向屏障、交接票据、原子收编、去重对账与 B1 会话快照 ----

  /** P-2 任务级污点写入（独立于会话/earlySpawns/单 Run 清扫，只在 forget / shutdown 清理） */
  private taintDispatchRecord(leaderTaskId: string, dispatchId: string, reason: string): void {
    const cleanId = dispatchId.trim()
    if (!leaderTaskId || !cleanId) return
    let map = this.dispatchTaints.get(leaderTaskId)
    if (!map) {
      map = new Map<string, string>()
      this.dispatchTaints.set(leaderTaskId, map)
    }
    if (!map.has(cleanId)) map.set(cleanId, reason)
  }

  private getDispatchTaint(leaderTaskId: string, dispatchId: string): string | undefined {
    return this.dispatchTaints.get(leaderTaskId)?.get(dispatchId.trim())
  }

  /** 只读观测口（供测试与诊断核对任务级内存污点在旧 Run 清扫后仍保留） */
  hasDispatchTaint(leaderTaskId: string, dispatchId: string): boolean {
    return this.getDispatchTaint(leaderTaskId, dispatchId) !== undefined
  }

  /** 只读观测口（供测试核对恢复交接票据三态流转） */
  peekRecoveryTicket(taskId: string): RecoveryHandoffTicket | undefined {
    const ticket = this.recoveryTickets.get(taskId)
    if (!ticket) return undefined
    return {
      ...ticket,
      ...(ticket.additionalFromRunIds ? { additionalFromRunIds: [...ticket.additionalFromRunIds] } : {})
    }
  }

  /** B1 只读协作协议会话级采样与复用：新会话采样一次，rebind 复用不刷新 */
  private resolveSessionCollabProtocol(taskId: string, mode: 'new' | 'reuse'): CollabProtocol {
    if (mode === 'reuse') {
      const existing = this.sessionCollabProtocols.get(taskId)
      if (existing) return existing
    }
    const sampled = resolveCollabProtocol()
    this.sessionCollabProtocols.set(taskId, sampled)
    return sampled
  }

  /** 开跨度时是否按 MCP 领队记录 collabProtocol='b1' */
  private isMcpLeaderForCollabSpan(task: Task, backend: AgentBackend | undefined): boolean {
    if (!backend || this.isDispatchIdentityExempt(task)) return false
    const host = this.resolveHostContext(task, backend)
    if (host.office || host.isCouncil || host.isConsult || host.isInvestigation) return false
    return host.transport === 'mcp' && host.roleKind === 'leader' && host.subs.length > 0
  }

  /** 校验记录与子单唯一关联（无第二条 linked 记录指向同子单，也无第二个子单回指同 dispatchId） */
  private isChildUniquelyLinked(leaderTaskId: string, record: DispatchRecord, childId: string): boolean {
    if (record.state !== 'linked' || record.childTaskId !== childId) return false
    const leader = this.store.get(leaderTaskId)
    const ledgerRecords = leader?.dispatchLedger?.records ?? []
    const linkedCount = ledgerRecords.filter((r) => r.state === 'linked' && r.childTaskId === childId).length
    if (linkedCount !== 1) return false
    const childrenWithDispatch = this.store.list().filter((c) => c.parentTaskId === leaderTaskId && c.dispatchId === record.dispatchId)
    if (childrenWithDispatch.length > 1) return false
    if (childrenWithDispatch.length === 1 && childrenWithDispatch[0].id !== childId) return false
    return true
  }

  /** 判定子单是否具备 P-2 切片 1 保护资格（限 MCP、protectable、落账且未污点/未隔离/无屏障、原始执行谱系） */
  private isChildProtectedForLeader(leaderTaskId: string, child: Task): boolean {
    const leader = this.store.get(leaderTaskId)
    if (!leader || this.isDispatchIdentityExempt(leader)) return false
    const dispatchId = child.dispatchId?.trim()
    if (!dispatchId) return false
    let rec = leader.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    if (!rec || rec.channel !== 'mcp' || rec.protectable !== true) return false
    if (this.getDispatchTaint(leaderTaskId, dispatchId) !== undefined) return false
    if (rec.isolated !== undefined || rec.barrier !== undefined) return false
    // D1：recordLinked 失败时子单已在跑，按 dispatchId 反查修复关联（多条命中隔离）
    if (rec.state === 'accepted') {
      const matches = this.store.list().filter((c) => c.parentTaskId === leaderTaskId && c.dispatchId === dispatchId)
      if (matches.length === 1 && matches[0].id === child.id) {
        this.mutateDispatchLedgerBestEffort(leaderTaskId, rec.requestSpanId, (ledger) =>
          recordDispatchLinked(ledger, { dispatchId, childTaskId: child.id, linkedAt: child.createdAt ?? Date.now() })
        )
        rec = this.store.get(leaderTaskId)?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
        if (!rec || rec.state !== 'linked') return false
      } else if (matches.length > 1) {
        this.taintDispatchRecord(leaderTaskId, dispatchId, '受理关联反查命中多条子单，隔离待人工核对')
        this.mutateDispatchLedgerBestEffort(leaderTaskId, rec.requestSpanId, (ledger) =>
          isolateDispatchRecord(ledger, { dispatchId, reason: '受理关联反查命中多条子单，隔离待人工核对', at: Date.now() })
        )
        return false
      } else {
        return false
      }
    }
    const autoRetryOfRunId = child.status === 'queued' && !child.runId
      ? this.pendingAutoRetryFromRun.get(child.id)
      : (child.status === 'failed' && this.hasPendingRetry(child.id) ? child.runId : undefined)
    return isDispatchExecutionProtected(rec, child, {
      autoRetryOfRunId,
      uniquelyLinked: this.isChildUniquelyLinked(leaderTaskId, rec, child.id),
      tainted: false
    })
  }

  /**
   * P-2 正向恢复屏障写入（审核裁决与各类合入之前调用）：
   * - 屏障只是恢复资格记录，非受保护通道（Prompt/借调/无 dispatchId/无 protectable）直接旁路；
   * - 写入失败时立即给该记录打任务级内存污点，绝不抛错、绝不拒绝任何审核或合入动作。
   */
  private recordProtectedBarrier(
    leaderTaskId: string,
    child: Task | undefined,
    kind: DispatchBarrierKind,
    explicitChildRunId?: string
  ): void {
    const dispatchId = child?.dispatchId?.trim()
    if (!child || !dispatchId) return
    const leader = this.store.get(leaderTaskId)
    const rec = leader?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
    if (!rec || rec.channel !== 'mcp' || rec.protectable !== true) return
    const childRunId = explicitChildRunId?.trim() || child.runId?.trim()
    if (!childRunId) {
      this.taintDispatchRecord(leaderTaskId, dispatchId, `恢复屏障(${kind})缺少子单运行身份`)
      return
    }
    try {
      const res = this.mutateDispatchLedgerBestEffort(
        leaderTaskId,
        rec.requestSpanId,
        (ledger) => recordDispatchBarrier(ledger, { dispatchId, childRunId, kind, at: Date.now() }),
        { notify: false }
      )
      const committed = res.ok
        ? res.ledger?.records.find((r) => r.dispatchId === dispatchId)?.barrier
        : undefined
      const ok = Boolean(
        committed
        && committed.childRunId === childRunId
        && (committed.kind === kind || committed.kind === 'integration_started')
      )
      if (!ok) {
        this.taintDispatchRecord(leaderTaskId, dispatchId, `恢复屏障(${kind})写入失败`)
      }
    } catch {
      this.taintDispatchRecord(leaderTaskId, dispatchId, `恢复屏障(${kind})写入异常`)
    }
  }

  /** 判定任务是否具备作为 MCP 领队签发/消费恢复交接票据的资格 */
  private isMcpLeaderEligibleForRecovery(task: Task | undefined, backend?: AgentBackend): boolean {
    if (!task || this.isDispatchIdentityExempt(task)) return false
    if (task.council || task.consult || task.investigation || task.borrow?.mode === 'readonly') return false
    if (task.backend === 'dsh') return false
    if (findHandoffSuccessor(this.store.list(), task)) return false
    const resolvedBackend = backend ?? this.backends.get(task.backend)
    const transport = task.delegationTransport ?? (resolvedBackend ? this.resolveDelegationTransport(resolvedBackend) : undefined)
    if (transport !== 'mcp') return false
    if (resolvedBackend) {
      const host = this.resolveHostContext(task, resolvedBackend)
      if (host.office || host.isCouncil || host.isConsult || host.isInvestigation || !host.isLeader) return false
      return true
    }
    return Boolean(task.dispatchLedger?.records.some((r) => r.channel === 'mcp' && r.protectable === true))
  }

  /** 作废指定任务的恢复交接票据（用户停止、删除、接力/转接等；不清任务级污点；公开窄方法供 IPC 转接路径调用） */
  invalidateRecoveryTicket(taskId: string): void {
    this.recoveryTickets.delete(taskId)
  }

  /** P-2 Run 确定结束后按票据身份清理本 Run 消费的 consumed 条目，绝不误删失败/取代时刚签发的下一跳或其他 Run 的票据 */
  private cleanupConsumedRecoveryTicket(taskId: string, runId: string | undefined, expectedTicket?: RecoveryHandoffTicket): void {
    if (!runId) return
    const ticket = this.recoveryTickets.get(taskId)
    if (!ticket || ticket.state !== 'consumed' || ticket.reservedByRunId !== runId) return
    if (expectedTicket && ticket !== expectedTicket) return
    this.recoveryTickets.delete(taskId)
  }

  /** P-2 在用户续聊/立即发送判定「意在开新跨度」时，把当时旧跨度名下已存在的 dispatchId 记入任务级表（不依赖时钟、与指针写是否成功无关） */
  private markSpanDispatchesObserveOnly(
    taskId: string,
    prevSpanId: string | undefined,
    taskSnapshot: Task,
    childrenSnapshot: readonly Task[]
  ): void {
    const normalizedSpan = prevSpanId?.trim()
    if (!normalizedSpan) return
    let spanMap = this.observeOnlySpans.get(taskId)
    if (!spanMap) {
      spanMap = new Map()
      this.observeOnlySpans.set(taskId, spanMap)
    }
    let ids = spanMap.get(normalizedSpan)
    if (!ids) {
      ids = new Set()
      spanMap.set(normalizedSpan, ids)
    }
    const records = taskSnapshot.dispatchLedger?.records ?? []
    for (const rec of records) {
      if (rec.requestSpanId === normalizedSpan && rec.dispatchId) {
        ids.add(rec.dispatchId)
      }
    }
    for (const child of childrenSnapshot) {
      const did = child.dispatchId?.trim()
      if (!did) continue
      const linkedRec = records.find((r) => r.dispatchId === did)
      if (!linkedRec || linkedRec.requestSpanId === normalizedSpan) {
        ids.add(did)
      }
    }
  }

  /** 判断某条记录是否属于换需求前已受理的旧跨度交付（任务级事实，跨后继 Run 持续生效，不误伤换需求后同跨度新派的交付） */
  private isObserveOnlyDispatchRecord(
    taskId: string,
    rec: Pick<DispatchRecord, 'dispatchId' | 'requestSpanId'>
  ): boolean {
    const spanSet = this.observeOnlySpans.get(taskId)?.get(rec.requestSpanId)
    return Boolean(spanSet && spanSet.has(rec.dispatchId))
  }

  /** P-2 恢复登记模式唯一判定函数（tryAdoptSingleRecord 与 inspectRecoveryNoticeBuckets 共用，避免双份逻辑漂移）：
   *  - 本 Run 意在开新跨度（与 requestSpanId 指针是否写成功无关）一律 observe；
   *  - 任务级 observeOnlySpans 中已登记的换需求前旧交付（跨后继 Run 延续，不误伤新派交付）一律 observe；
   *  - 历史上已被降为 observe 的记录绝不在后续重试中反向升级回 full；
   *  - 其余按领队当前 requestSpanId === rec.requestSpanId 判 full，否则 observe。 */
  private resolveRecoveryAdoptionMode(
    taskId: string,
    runId: string,
    leaderSpanId: string | undefined,
    rec: Pick<DispatchRecord, 'dispatchId' | 'requestSpanId' | 'adoptions'>
  ): DispatchRecoveryMode {
    if (this.newSpanIntentRuns.has(runId)) return 'observe'
    if (this.isObserveOnlyDispatchRecord(taskId, rec)) return 'observe'
    if (rec.adoptions?.some((a) => a.mode === 'observe')) return 'observe'
    const normalizedLeaderSpan = leaderSpanId?.trim()
    return normalizedLeaderSpan && normalizedLeaderSpan === rec.requestSpanId ? 'full' : 'observe'
  }

  /** 签发恢复交接票据（在 failTask 失败条件写成功或 cancel superseded 条件写成功后同步调用） */
  private maybeIssueRecoveryTicket(taskId: string, fromRunId: string | undefined, trigger: DispatchAdoptionTrigger): void {
    if (!fromRunId) return
    const task = this.store.get(taskId)
    if (!this.isMcpLeaderEligibleForRecovery(task)) {
      this.recoveryTickets.delete(taskId)
      return
    }
    // 收集候选来源：本次退出的 Run，以及连续失败时更早一跳仍未结算的 accepted 来源
    const prevHandoff = this.activeRunHandoffs.get(taskId)
    const priorSources = prevHandoff && prevHandoff.runId === fromRunId
      ? prevHandoff.sourceRunIds.filter((id) => id !== fromRunId)
      : []
    const candidateSources = [fromRunId, ...priorSources]
    const allRecords = task!.dispatchLedger?.records ?? []

    // 先处理污点记录：有内存污点的一律尽力持久化隔离，不计入可恢复签票资格
    const taintedToIsolate: Array<{ dispatchId: string; spanId: string; reason: string }> = []
    for (const rec of allRecords) {
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      const owner = effectiveDispatchRecordOwner(rec)
      if (!owner || !candidateSources.includes(owner)) continue
      const taint = this.getDispatchTaint(taskId, rec.dispatchId)
      if (taint && !rec.isolated) {
        taintedToIsolate.push({ dispatchId: rec.dispatchId, spanId: rec.requestSpanId, reason: taint })
      }
    }
    for (const item of taintedToIsolate) {
      this.mutateDispatchLedgerBestEffort(taskId, item.spanId, (ledger) =>
        isolateDispatchRecord(ledger, { dispatchId: item.dispatchId, reason: item.reason, at: Date.now() })
      )
    }

    const refreshedTask = this.store.get(taskId) ?? task!
    const refreshedRecords = refreshedTask.dispatchLedger?.records ?? []
    let hasQualifying = false
    const qualifyingPriorSources = new Set<string>()
    for (const rec of refreshedRecords) {
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      const owner = effectiveDispatchRecordOwner(rec)
      if (!owner || !candidateSources.includes(owner)) continue
      if (rec.isolated !== undefined) {
        // 本次刚退出 Run 名下存在未送达且未取消的已隔离记录（含刚由污点隔离的记录）：
        // 签发一次性交接票据让紧邻恢复 Run 识别其仍在当前恢复所有权域内（只列人工核对、同键重发拒单，绝不自动收编）；
        // 正常结束（done）不调用本函数，宿主重启后票据自然消失，均不阻断后续新派。
        if (owner === fromRunId) {
          const isoChild = rec.childTaskId ? this.store.get(rec.childTaskId) : undefined
          if (!isoChild || (!isoChild.delegateDeliveredAt && isoChild.status !== 'cancelled')) {
            hasQualifying = true
          }
        }
        continue
      }
      if (this.getDispatchTaint(taskId, rec.dispatchId) !== undefined) continue
      if (rec.barrier !== undefined) continue
      if (rec.state === 'accepted') {
        hasQualifying = true
        if (owner !== fromRunId) qualifyingPriorSources.add(owner)
        continue
      }
      if (rec.state === 'linked' && rec.childTaskId) {
        const child = this.store.get(rec.childTaskId)
        if (!child || child.parentTaskId !== taskId || child.status === 'cancelled') continue
        if (!this.isChildProtectedForLeader(taskId, child)) continue
        const childBranch = child.worktree?.branch
        const inPendingBranches = Boolean(childBranch && refreshedTask.integration?.pendingBranches?.includes(childBranch))
        const hasGitEvidence = Boolean(child.worktree?.mergedAt || child.worktree?.mergedIntoBranch || child.gitOperation !== undefined || inPendingBranches)
        if (!child.delegateDeliveredAt && hasGitEvidence && this.isChildTerminalSettled(child)) continue
        hasQualifying = true
        if (owner !== fromRunId) qualifyingPriorSources.add(owner)
      }
    }

    if (!hasQualifying) {
      // 若已有释放回 available 的更早跳票据（如本 Run 启动失败前从未转移过 owner），切勿误删它
      const existing = this.recoveryTickets.get(taskId)
      if (existing && existing.state === 'available' && existing.fromRunId !== fromRunId) return
      return
    }

    const extraSources = [...qualifyingPriorSources]
    this.recoveryTickets.set(taskId, {
      taskId,
      fromRunId,
      ...(extraSources.length ? { additionalFromRunIds: extraSources } : {}),
      trigger,
      createdAt: Date.now(),
      state: 'available'
    })
  }

  /** 新 Run 认领成功后预占交接票据（available → reserved）；认领失败不调用、不改动票据 */
  private reserveRecoveryTicket(taskId: string, newRunId: string, backend: AgentBackend): RecoveryHandoffTicket | null {
    const ticket = this.recoveryTickets.get(taskId)
    if (!ticket || ticket.state !== 'available') return null
    if (ticket.taskId !== taskId) return null
    const task = this.store.get(taskId)
    if (!task || findHandoffSuccessor(this.store.list(), task)) {
      this.recoveryTickets.delete(taskId)
      return null
    }
    if (!this.isMcpLeaderEligibleForRecovery(task, backend)) {
      if (this.isDispatchIdentityExempt(task) || task.council || task.consult) {
        this.recoveryTickets.delete(taskId)
      }
      return null
    }
    ticket.state = 'reserved'
    ticket.reservedByRunId = newRunId
    return ticket
  }

  /** owner 尚未转移就启动失败（基线失败/backend.start 失败等）：释放预占回到 available */
  private releaseReservedRecoveryTicket(taskId: string, runId: string): void {
    const handoff = this.activeRunHandoffs.get(taskId)
    if (handoff && handoff.runId === runId && handoff.committed) return
    const ticket = this.recoveryTickets.get(taskId)
    if (ticket && ticket.state === 'reserved' && ticket.reservedByRunId === runId) {
      ticket.state = 'available'
      delete ticket.reservedByRunId
    }
    if (handoff && handoff.runId === runId && !handoff.committed) {
      this.activeRunHandoffs.delete(taskId)
    }
  }

  /** 原子收编单条记录：在单次 store.transaction 内重读并同步转移 child.delegateOwnerRunId 与 ledger.ownerRunId/adoptions；
   *  内存登记在事务提交后、二次核对 owner 通过时才执行。区分「明确不可复用(skip)」与「本次转移失败(transfer_failed)」。 */
  private tryAdoptSingleRecord(
    taskId: string,
    claim: RunClaim,
    dispatchId: string,
    trigger: DispatchAdoptionTrigger,
    sourceRunIds: readonly string[]
  ):
    | { kind: 'skip' }
    | { kind: 'unsettled_accepted' }
    | { kind: 'transfer_failed'; dispatchId: string; reason: string }
    | { kind: 'abandoned_building'; dispatchId: string; worker: string; reason?: string }
    | { kind: 'manual_check'; dispatchId: string; childId?: string; worker: string; reason: string }
    | { kind: 'adopted_active'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }
    | { kind: 'adopted_delivered'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode } {
    if (this.shuttingDown || !this.isCurrentRun(claim)) return { kind: 'skip' }
    const expectedLeader = runCondition(claim)
    const now = Date.now()
    const ABORT_ROLLBACK = Symbol('adopt-rollback')

    type TxOutcome =
      | { kind: 'skip' }
      | { kind: 'unsettled_accepted' }
      | { kind: 'transfer_failed'; dispatchId: string; reason: string }
      | { kind: 'abandoned_building'; dispatchId: string; worker: string; reason?: string }
      | { kind: 'isolated_multi'; dispatchId: string; worker: string; reason: string }
      | { kind: 'manual_check'; dispatchId: string; childId?: string; worker: string; reason: string }
      | { kind: 'adopted_active'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode; prompt: string }
      | { kind: 'adopted_delivered'; dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }

    let txOutcome: TxOutcome = { kind: 'skip' }
    try {
      txOutcome = this.store.transaction((tx): TxOutcome => {
        const liveLeader = tx.get(taskId)
        if (!liveLeader || liveLeader.status !== 'running' || liveLeader.runId !== claim.runId || !sameExecutionOwner(liveLeader.executionOwner, claim.owner)) {
          return { kind: 'skip' }
        }
        const allTasks = tx.list()
        if (findHandoffSuccessor(allTasks, liveLeader)) return { kind: 'skip' }
        let workingLedger = liveLeader.dispatchLedger
        if (!workingLedger) return { kind: 'skip' }
        let liveRec = workingLedger.records.find((r) => r.dispatchId === dispatchId)
        if (!liveRec || liveRec.channel !== 'mcp' || liveRec.protectable !== true) return { kind: 'skip' }
        const owner = effectiveDispatchRecordOwner(liveRec)
        if (!owner || !sourceRunIds.includes(owner)) return { kind: 'skip' }
        if (liveRec.state === 'build_failed') return { kind: 'skip' }
        if (liveRec.state === 'abandoned') {
          return { kind: 'abandoned_building', dispatchId, worker: liveRec.to, ...(liveRec.failReason ? { reason: liveRec.failReason } : {}) }
        }
        const taint = this.getDispatchTaint(taskId, dispatchId)
        if (liveRec.isolated !== undefined) {
          return { kind: 'manual_check', dispatchId, ...(liveRec.childTaskId ? { childId: liveRec.childTaskId } : {}), worker: liveRec.to, reason: liveRec.isolated.reason }
        }

        let ledgerDirty = false
        // D1：未 linked 的 accepted 记录先按子单 dispatchId 反查；唯一命中修复关联，多条命中隔离
        if (liveRec.state === 'accepted') {
          const matches = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === dispatchId)
          if (matches.length === 0) return { kind: 'unsettled_accepted' }
          if (matches.length > 1) {
            const reason = '受理关联反查命中多条子单，隔离待人工核对'
            const isoLedger = isolateDispatchRecord(workingLedger, { dispatchId, reason, at: now })
            if (isoLedger !== workingLedger) {
              tx.update(taskId, { dispatchLedger: isoLedger }, expectedLeader)
            }
            return { kind: 'isolated_multi', dispatchId, worker: liveRec.to, reason }
          }
          const repaired = recordDispatchLinked(workingLedger, {
            dispatchId,
            childTaskId: matches[0].id,
            linkedAt: matches[0].createdAt ?? now
          })
          if (repaired === workingLedger) {
            return { kind: 'transfer_failed', dispatchId, reason: '受理关联修复未生效' }
          }
          workingLedger = repaired
          ledgerDirty = true
          liveRec = workingLedger.records.find((r) => r.dispatchId === dispatchId)!
        }

        const commitRepairedIfNeeded = () => {
          if (ledgerDirty) tx.update(taskId, { dispatchLedger: workingLedger }, expectedLeader)
        }
        const isolateInTx = (reason: string, childId?: string): TxOutcome => {
          const isoLedger = isolateDispatchRecord(workingLedger, { dispatchId, reason, at: now })
          if (isoLedger !== workingLedger) {
            tx.update(taskId, { dispatchLedger: isoLedger }, expectedLeader)
          } else {
            commitRepairedIfNeeded()
          }
          return { kind: 'manual_check', dispatchId, ...(childId ? { childId } : {}), worker: liveRec!.to, reason }
        }

        const childId = liveRec.childTaskId
        const liveChild = childId ? tx.get(childId) : undefined
        if (!liveChild || liveChild.parentTaskId !== taskId || (liveChild.dispatchId && liveChild.dispatchId !== dispatchId)) {
          return isolateInTx('子单缺失或身份不匹配，隔离待人工核对', childId)
        }
        if (liveChild.dispatchHold === true) {
          commitRepairedIfNeeded()
          return { kind: 'abandoned_building', dispatchId, worker: liveRec.to, reason: '子单仍在建单门禁中' }
        }
        if (liveChild.status === 'cancelled') {
          commitRepairedIfNeeded()
          return { kind: 'skip' }
        }
        const liveChildOwner = effectiveDelegateOwner(liveChild)
        if (liveChildOwner && liveChildOwner !== owner) {
          commitRepairedIfNeeded()
          if (liveChildOwner === claim.runId) {
            return { kind: 'transfer_failed', dispatchId, reason: '子单归属与派单账归属不一致' }
          }
          return { kind: 'skip' }
        }

        const linkedToChildCount = workingLedger.records.filter((r) => r.state === 'linked' && r.childTaskId === liveChild.id).length
        const childrenWithSameDispatch = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === dispatchId).length
        const uniquelyLinked = linkedToChildCount === 1 && childrenWithSameDispatch <= 1
        const autoRetryOfRunId = liveChild.status === 'queued' && !liveChild.runId
          ? this.pendingAutoRetryFromRun.get(liveChild.id)
          : (liveChild.status === 'failed' && this.hasPendingRetry(liveChild.id) ? liveChild.runId : undefined)
        const protectedOk = isDispatchExecutionProtected(liveRec, liveChild, {
          autoRetryOfRunId,
          uniquelyLinked,
          tainted: Boolean(taint)
        })
        if (!protectedOk) {
          if (taint) return isolateInTx(taint, liveChild.id)
          commitRepairedIfNeeded()
          return { kind: 'skip' }
        }

        const hasBarrier = liveRec.barrier !== undefined
        const alreadyDelivered = Boolean(liveChild.delegateDeliveredAt)
        const isInFlight = liveChild.status === 'queued'
          || liveChild.status === 'running'
          || (liveChild.status === 'failed' && this.hasPendingRetry(liveChild.id))
        const childBranch = liveChild.worktree?.branch
        const inPendingBranches = Boolean(childBranch && liveLeader.integration?.pendingBranches?.includes(childBranch))
        const hasGitEvidence = Boolean(
          liveChild.worktree?.mergedAt
          || liveChild.worktree?.mergedIntoBranch
          || liveChild.gitOperation !== undefined
          || inPendingBranches
        )

        const mode = this.resolveRecoveryAdoptionMode(taskId, claim.runId, liveLeader.requestSpanId, liveRec)

        if (alreadyDelivered) {
          if (hasBarrier || taint) {
            if (taint) return isolateInTx(taint, liveChild.id)
            commitRepairedIfNeeded()
            return { kind: 'skip' }
          }
          const nextLedger = adoptDispatchRecord(workingLedger, { dispatchId, fromRunId: owner, toRunId: claim.runId, at: now, trigger, mode })
          if (nextLedger === workingLedger) {
            commitRepairedIfNeeded()
            return { kind: 'transfer_failed', dispatchId, reason: '收编状态未变更' }
          }
          const updatedChild = tx.update(liveChild.id, { delegateOwnerRunId: claim.runId }, { delegateOwnerRunId: owner })
          if (!updatedChild) {
            commitRepairedIfNeeded()
            return { kind: 'transfer_failed', dispatchId, reason: '子单归属条件写落空' }
          }
          const updatedLeader = tx.update(taskId, { dispatchLedger: nextLedger }, expectedLeader)
          if (!updatedLeader) throw ABORT_ROLLBACK
          return { kind: 'adopted_delivered', dispatchId, childId: liveChild.id, worker: liveRec.to, status: liveChild.status, mode }
        }

        if (hasBarrier || taint || (!isInFlight && hasGitEvidence)) {
          const reason = hasBarrier
            ? '已存在审核或集成恢复屏障，保留现场待人工核对'
            : taint
              ? taint
              : '子单已存在合入或 Git 操作证据，保留现场待人工核对'
          return isolateInTx(reason, liveChild.id)
        }

        const nextLedger = adoptDispatchRecord(workingLedger, { dispatchId, fromRunId: owner, toRunId: claim.runId, at: now, trigger, mode })
        if (nextLedger === workingLedger) {
          commitRepairedIfNeeded()
          return { kind: 'transfer_failed', dispatchId, reason: '收编状态未变更' }
        }
        const updatedChild = tx.update(liveChild.id, { delegateOwnerRunId: claim.runId }, { delegateOwnerRunId: owner })
        if (!updatedChild) {
          commitRepairedIfNeeded()
          return { kind: 'transfer_failed', dispatchId, reason: '子单归属条件写落空' }
        }
        const updatedLeader = tx.update(taskId, { dispatchLedger: nextLedger }, expectedLeader)
        if (!updatedLeader) throw ABORT_ROLLBACK
        return {
          kind: 'adopted_active',
          dispatchId,
          childId: liveChild.id,
          worker: liveRec.to,
          status: liveChild.status,
          mode,
          prompt: liveChild.prompt
        }
      })
    } catch (error) {
      if (error === ABORT_ROLLBACK) {
        return { kind: 'transfer_failed', dispatchId, reason: '领队派单账条件写落空' }
      }
      console.error('[TaskRunner] tryAdoptSingleRecord failed', taskId, dispatchId, error)
      const msg = error instanceof Error ? error.message : String(error)
      return { kind: 'transfer_failed', dispatchId, reason: `收编事务异常（${msg}）` }
    }

    if (txOutcome.kind === 'isolated_multi') {
      this.taintDispatchRecord(taskId, dispatchId, txOutcome.reason)
      const latestLeader = this.store.get(taskId)
      if (latestLeader) this.emitTaskUpdated(latestLeader)
      return { kind: 'manual_check', dispatchId: txOutcome.dispatchId, worker: txOutcome.worker, reason: txOutcome.reason }
    }
    if (txOutcome.kind === 'manual_check') {
      const latestLeader = this.store.get(taskId)
      if (latestLeader) this.emitTaskUpdated(latestLeader)
      return txOutcome
    }
    if (txOutcome.kind === 'adopted_delivered') {
      const latestLeader = this.store.get(taskId)
      if (latestLeader) this.emitTaskUpdated(latestLeader)
      const latestChild = this.store.get(txOutcome.childId)
      if (latestChild) this.emitTaskUpdated(latestChild)
      return txOutcome
    }
    if (txOutcome.kind === 'adopted_active') {
      // 原子性契约：内存登记放在事务提交之后，登记前再核一次 owner 与当前 claim
      const postChild = this.store.get(txOutcome.childId)
      if (this.isCurrentRun(claim) && postChild && effectiveDelegateOwner(postChild) === claim.runId) {
        this.delegateLedger.recordRecoveredSpawn(taskId, {
          childId: postChild.id,
          dispatchId: txOutcome.dispatchId,
          call: { to: txOutcome.worker, prompt: txOutcome.prompt },
          mode: txOutcome.mode
        })
      }
      const latestLeader = this.store.get(taskId)
      if (latestLeader) this.emitTaskUpdated(latestLeader)
      if (postChild) this.emitTaskUpdated(postChild)
      return {
        kind: 'adopted_active',
        dispatchId: txOutcome.dispatchId,
        childId: txOutcome.childId,
        worker: txOutcome.worker,
        status: txOutcome.status,
        mode: txOutcome.mode
      }
    }
    return txOutcome
  }

  private recordAdoptOutcomeIntoHandoff(
    handoff: NonNullable<ReturnType<TaskRunner['activeRunHandoffs']['get']>>,
    outcome: ReturnType<TaskRunner['tryAdoptSingleRecord']>
  ): void {
    if (outcome.kind === 'adopted_active') {
      handoff.failedAdoptionReasons.delete(outcome.dispatchId)
      if (!handoff.adoptedRecords.some((a) => a.dispatchId === outcome.dispatchId)) {
        handoff.adoptedRecords.push({
          dispatchId: outcome.dispatchId,
          childId: outcome.childId,
          worker: outcome.worker,
          status: outcome.status,
          mode: outcome.mode
        })
      }
    } else if (outcome.kind === 'adopted_delivered') {
      handoff.failedAdoptionReasons.delete(outcome.dispatchId)
      handoff.adoptedDeliveredIds.add(outcome.dispatchId)
    } else if (outcome.kind === 'manual_check') {
      handoff.failedAdoptionReasons.delete(outcome.dispatchId)
      if (!handoff.manualCheckRecords.some((m) => m.dispatchId === outcome.dispatchId)) {
        handoff.manualCheckRecords.push({
          dispatchId: outcome.dispatchId,
          ...(outcome.childId ? { childId: outcome.childId } : {}),
          worker: outcome.worker,
          reason: outcome.reason
        })
      }
    } else if (outcome.kind === 'abandoned_building') {
      handoff.failedAdoptionReasons.delete(outcome.dispatchId)
      if (!handoff.abandonedBuildingRecords.some((a) => a.dispatchId === outcome.dispatchId)) {
        handoff.abandonedBuildingRecords.push({
          dispatchId: outcome.dispatchId,
          worker: outcome.worker,
          ...(outcome.reason ? { reason: outcome.reason } : {})
        })
      }
    } else if (outcome.kind === 'transfer_failed') {
      handoff.failedAdoptionReasons.set(outcome.dispatchId, outcome.reason)
    }
  }

  /** 对指定来源 Run 集合执行一轮逐单收编，并把结果记入 activeRunHandoffs */
  private adoptEligibleRecordsForRun(
    taskId: string,
    claim: RunClaim,
    sourceRunIds: readonly string[],
    trigger: DispatchAdoptionTrigger,
    handoff: NonNullable<ReturnType<TaskRunner['activeRunHandoffs']['get']>>
  ): void {
    const leader = this.store.get(taskId)
    if (!leader?.dispatchLedger) return
    const candidates = leader.dispatchLedger.records
      .filter((r) => r.channel === 'mcp' && r.protectable === true && sourceRunIds.includes(effectiveDispatchRecordOwner(r) ?? ''))
      .map((r) => r.dispatchId)
    for (const dispatchId of candidates) {
      if (!this.isCurrentRun(claim)) break
      const outcome = this.tryAdoptSingleRecord(taskId, claim, dispatchId, trigger, sourceRunIds)
      this.recordAdoptOutcomeIntoHandoff(handoff, outcome)
    }
  }

  /** P-2 同一 claim 重绑/重装会话（例如 live→resume 回落 closeSession 清空 delegateLedger）后，
   *  按 activeRunHandoffs.adoptedRecords 重建等待登记（recordRecoveredSpawn 已幂等）：
   *  逐条重核 owner===本 Run、未取消、未送达，并显式排除本 Run 委派循环已经取走的单，mode 保持原值。 */
  private rehydrateAdoptedSpawnsForRun(taskId: string, claim: RunClaim): void {
    if (!this.isCurrentRun(claim)) return
    const handoff = this.activeRunHandoffs.get(taskId)
    if (!handoff || handoff.runId !== claim.runId || !handoff.committed) return
    for (const item of handoff.adoptedRecords) {
      if (handoff.takenChildIds.has(item.childId)) continue
      const child = this.store.get(item.childId)
      if (!child || child.parentTaskId !== taskId) continue
      if (effectiveDelegateOwner(child) !== claim.runId) continue
      if (child.status === 'cancelled' || child.delegateDeliveredAt) continue
      this.delegateLedger.recordRecoveredSpawn(taskId, {
        childId: child.id,
        dispatchId: item.dispatchId,
        call: { to: item.worker, prompt: child.prompt },
        mode: item.mode
      })
    }
  }

  /** 记录本 Run 发送前在恢复提示里预览声明为「正在接手」的派单，供实际收编后比对补报 */
  private recordPreviewedRecoveryAdoptions(
    taskId: string,
    runId: string,
    adopted: ReadonlyArray<{ dispatchId: string; childId?: string; worker?: string }>
  ): void {
    if (!adopted.length) return
    let entry = this.previewedRecoveryAdoptions.get(taskId)
    if (!entry || entry.runId !== runId) {
      entry = { runId, items: new Map(), reportedMissing: new Set() }
      this.previewedRecoveryAdoptions.set(taskId, entry)
    }
    for (const item of adopted) {
      entry.items.set(item.dispatchId, {
        ...(item.childId ? { childId: item.childId } : {}),
        ...(item.worker ? { worker: item.worker } : {})
      })
    }
  }

  /** P-2 实际收编数少于预览时，被落下的单不得静默消失：写入时间线注记说明具体 dispatchId 与原因 */
  private reportDroppedRecoveryPreviews(taskId: string, claim: RunClaim, handoff?: NonNullable<ReturnType<TaskRunner['activeRunHandoffs']['get']>>): void {
    if (!this.isCurrentRun(claim)) return
    const preview = this.previewedRecoveryAdoptions.get(taskId)
    if (!preview || preview.runId !== claim.runId || preview.items.size === 0) return
    const adoptedIds = new Set<string>(handoff?.adoptedRecords.map((a) => a.dispatchId) ?? [])
    if (handoff) {
      for (const id of handoff.adoptedDeliveredIds) adoptedIds.add(id)
    }
    const leader = this.store.get(taskId)
    const droppedDescriptions: string[] = []
    for (const [dispatchId, meta] of preview.items) {
      if (adoptedIds.has(dispatchId) || preview.reportedMissing.has(dispatchId)) continue
      let reason = ''
      const manual = handoff?.manualCheckRecords.find((m) => m.dispatchId === dispatchId)
      const abandoned = handoff?.abandonedBuildingRecords.find((a) => a.dispatchId === dispatchId)
      const failedReason = handoff?.failedAdoptionReasons.get(dispatchId)
      if (manual) {
        reason = `已转为需人工核对（${manual.reason}）`
      } else if (abandoned) {
        reason = `建单已中止（${abandoned.reason || '未完成建单'}）`
      } else if (failedReason) {
        reason = `收编转移失败（${failedReason}）`
      } else {
        const rec = leader?.dispatchLedger?.records.find((r) => r.dispatchId === dispatchId)
        const child = (rec?.childTaskId ? this.store.get(rec.childTaskId) : undefined)
          ?? (meta.childId ? this.store.get(meta.childId) : undefined)
        if (!handoff) {
          reason = '恢复交接票据已失效，未能完成收编'
        } else if (child?.status === 'cancelled') {
          reason = '子单已取消'
        } else if (child?.delegateDeliveredAt) {
          reason = '子单已送达'
        } else if (rec?.isolated) {
          reason = `已隔离待人工核对（${rec.isolated.reason}）`
        } else if (rec?.barrier) {
          reason = '已写入审核或集成恢复屏障'
        } else if (rec?.state === 'abandoned' || rec?.state === 'build_failed') {
          reason = `原派单已中止或建单失败（${rec.failReason || rec.state}）`
        } else {
          reason = '状态变化或不再满足收编条件'
        }
      }
      preview.reportedMissing.add(dispatchId)
      const label = [dispatchId, meta.worker].filter(Boolean).join(' · ')
      droppedDescriptions.push(`${label}（${reason}）`)
    }
    if (droppedDescriptions.length > 0) {
      const actualCount = handoff?.adoptedRecords.length ?? 0
      try {
        this.note(
          taskId,
          `⚠ 恢复接手结果变更：预览正在接手 ${preview.items.size} 单，实际已收编 ${actualCount} 单；以下 ${droppedDescriptions.length} 单未能收编：${droppedDescriptions.join('；')}`,
          runCondition(claim)
        )
      } catch (err) {
        console.warn('[TaskRunner] Failed to note dropped recovery preview items', taskId, err)
      }
    }
  }

  /** 首次消费预占票据（幂等，在 armDelegateSniffer 之后、首个可调用工具前或会话启动绑定后立即执行）；
   *  若本 Run 已提交过收编，则按 activeRunHandoffs.adoptedRecords 重建等待登记（覆盖 live→resume 回落）。 */
  private ensureRecoveryAdoptedForRun(taskId: string, claim: RunClaim): void {
    if (!this.isCurrentRun(claim)) return
    const existing = this.activeRunHandoffs.get(taskId)
    if (existing && existing.runId === claim.runId && existing.committed) {
      this.rehydrateAdoptedSpawnsForRun(taskId, claim)
      return
    }
    const ticket = this.recoveryTickets.get(taskId)
    if (!ticket || ticket.state !== 'reserved' || ticket.reservedByRunId !== claim.runId) {
      this.reportDroppedRecoveryPreviews(taskId, claim, undefined)
      return
    }
    const leader = this.store.get(taskId)
    if (!this.isMcpLeaderEligibleForRecovery(leader)) {
      this.recoveryTickets.delete(taskId)
      this.reportDroppedRecoveryPreviews(taskId, claim, undefined)
      return
    }
    const sourceRunIds = [ticket.fromRunId, ...(ticket.additionalFromRunIds ?? [])]
    const handoff = {
      runId: claim.runId,
      trigger: ticket.trigger,
      sourceRunIds,
      committed: true,
      consumedTicket: ticket,
      takenChildIds: new Set<string>(),
      adoptedDeliveredIds: new Set<string>(),
      failedAdoptionReasons: new Map<string, string>(),
      adoptedRecords: [] as Array<{ dispatchId: string; childId: string; worker: string; status: string; mode: DispatchRecoveryMode }>,
      manualCheckRecords: [] as Array<{ dispatchId: string; childId?: string; worker?: string; reason: string }>,
      abandonedBuildingRecords: [] as Array<{ dispatchId: string; worker?: string; reason?: string }>
    }
    // 先把票据置为 consumed 并落入 activeRunHandoffs，防止收编过程中重入或失败释放回 available
    ticket.state = 'consumed'
    this.activeRunHandoffs.set(taskId, handoff)
    this.adoptEligibleRecordsForRun(taskId, claim, sourceRunIds, ticket.trigger, handoff)
    this.reportDroppedRecoveryPreviews(taskId, claim, handoff)
  }

  /** 委派回合末 takeEarlySpawns 之前再次扫编，兜住首扫之后才完成建单落盘的旧派单，并确保已收编但尚未取走的单都在台账内 */
  sweepRecoveryAdoptions(taskId: string, expectedRunId?: string): void {
    const claim = this.claimForRun(taskId, expectedRunId)
    if (!claim || !this.isCurrentRun(claim)) return
    this.ensureRecoveryAdoptedForRun(taskId, claim)
    const handoff = this.activeRunHandoffs.get(taskId)
    if (!handoff || handoff.runId !== claim.runId || !handoff.committed) return
    this.adoptEligibleRecordsForRun(taskId, claim, handoff.sourceRunIds, handoff.trigger, handoff)
    this.rehydrateAdoptedSpawnsForRun(taskId, claim)
    this.reportDroppedRecoveryPreviews(taskId, claim, handoff)
  }

  /** P-2 有界且响应失权与关机的旧建单等待：计时器必须清理且 unref，不得拖住进程退出 */
  private awaitOldSpawnWithBounds(
    claim: RunClaim,
    oldPromise: Promise<Task | null>,
    isActive: () => boolean
  ): Promise<'settled' | 'timeout' | 'inactive'> {
    if (this.shuttingDown || !this.isCurrentRun(claim) || !isActive()) return Promise.resolve('inactive')
    const timeoutMs = reconcileOldSpawnTimeoutMsOverride ?? RECONCILE_OLD_SPAWN_TIMEOUT_MS
    return new Promise<'settled' | 'timeout' | 'inactive'>((resolve) => {
      let done = false
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      let pollTimer: ReturnType<typeof setInterval> | undefined
      let waiterSet: Set<(reason?: 'shutdown' | 'invalidated') => void> | undefined
      const onInvalidated = (reason?: 'shutdown' | 'invalidated') => {
        if (reason === 'shutdown' || this.shuttingDown || !this.isCurrentRun(claim) || !isActive()) finish('inactive')
      }
      const cleanup = () => {
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer)
          timeoutTimer = undefined
        }
        if (pollTimer !== undefined) {
          clearInterval(pollTimer)
          pollTimer = undefined
        }
        if (waiterSet) {
          waiterSet.delete(onInvalidated)
          if (waiterSet.size === 0 && this.claimInvalidationWaiters.get(claim.runId) === waiterSet) {
            this.claimInvalidationWaiters.delete(claim.runId)
          }
          waiterSet = undefined
        }
      }
      const finish = (outcome: 'settled' | 'timeout' | 'inactive') => {
        if (done) return
        done = true
        cleanup()
        resolve(outcome)
      }
      waiterSet = this.claimInvalidationWaiters.get(claim.runId)
      if (!waiterSet) {
        waiterSet = new Set()
        this.claimInvalidationWaiters.set(claim.runId, waiterSet)
      }
      waiterSet.add(onInvalidated)
      timeoutTimer = setTimeout(() => finish('timeout'), timeoutMs)
      timeoutTimer.unref?.()
      const pollIntervalMs = Math.min(50, Math.max(10, Math.floor(timeoutMs / 2)))
      pollTimer = setInterval(() => onInvalidated('invalidated'), pollIntervalMs)
      pollTimer.unref?.()
      void Promise.resolve(oldPromise).then(() => finish('settled'), () => finish('settled'))
      // 注册完成后复验一次，关掉注册前一瞬失权或关机的窗口
      if (this.shuttingDown || !this.isCurrentRun(claim) || !isActive()) finish('inactive')
    })
  }

  /**
   * P-2 所有权域去重与「先重发后收编」竞态对账（ChildSpawner 经端口调用，仅 MCP 通道）：
   * 1) 若本 Run 尚未完成首次收编，先同步提交收编；
   * 2) 凡属意在开新跨度的 Run（即使指针写失败）或记录位于任务级 observeOnlySpans（换需求前旧交付），一律禁用去重复用与旧跨度同键对账；
   * 3) 命中同跨度、同 requestKey、owner === 本 Run 的非取消 linked 记录 → 返回既有身份（deduplicated + adopted）；
   * 4) 仅在当前恢复所有权域（存在本 Run 的 activeRunHandoffs 且有效 owner 属于 sourceRunIds 或本 Run）内：
   *    - 同跨度同键存在已隔离（isolated）记录 → 具名拒单，不降为 proceed_new；
   *    - 域外的历史隔离记录不阻断新派，仅写一条时间线注记提示待核对旧单；
   * 5) 若本 Run 持有恢复交接，来源 Run 名下同键仍有 linked 记录 → 重试一次收编，成功即复用，仍失败或隔离则具名拒单（不得降为 proceed_new）；
   * 6) 若来源 Run 名下同键仍有未结算 accepted 记录：
   *    - 经 dispatchId → Promise 索引取旧建单 Promise，有界且响应失权/关机地等待其结算后重核 shuttingDown 与 claim 并重跑单条收编；
   *    - 超时或取不到 Promise 证据不足时具名拒单（含旧 dispatchId），绝不新建。
   */
  private async reconcileOwnershipDispatch(input: {
    taskId: string
    runId: string
    requestSpanId: string
    requestKey: string
    call: DelegateCall
    isActive: () => boolean
  }): Promise<OwnershipDispatchReconcileResult> {
    const claim = this.claimForRun(input.taskId, input.runId)
    if (this.shuttingDown || !claim || !this.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
    this.ensureRecoveryAdoptedForRun(input.taskId, claim)

    // P-2 #1：本 Run 意在开新跨度时，即使 requestSpanId 指针写失败，也绝不把旧跨度记录当重试复用
    if (this.newSpanIntentRuns.has(input.runId)) {
      return { kind: 'proceed_new' }
    }

    const findAdoptedLinkedMatch = (): OwnershipDispatchReconcileResult | null => {
      const leader = this.store.get(input.taskId)
      const records = leader?.dispatchLedger?.records ?? []
      for (let i = records.length - 1; i >= 0; i--) {
        const rec = records[i]
        if (rec.channel !== 'mcp' || rec.protectable !== true) continue
        if (rec.requestSpanId !== input.requestSpanId || rec.requestKey !== input.requestKey) continue
        if (this.isObserveOnlyDispatchRecord(input.taskId, rec)) continue
        if (rec.isolated !== undefined) continue
        if (effectiveDispatchRecordOwner(rec) !== input.runId) continue
        if (rec.originRunId === input.runId && !(rec.adoptions?.length)) continue
        if (rec.adoptions?.some((a) => a.mode === 'observe')) continue
        if (rec.state !== 'linked' || !rec.childTaskId) continue
        const child = this.store.get(rec.childTaskId)
        if (!child || child.parentTaskId !== input.taskId || child.status === 'cancelled') continue
        if (effectiveDelegateOwner(child) !== input.runId) continue
        return {
          kind: 'adopted_existing',
          child,
          dispatchId: rec.dispatchId,
          requestSpanId: rec.requestSpanId,
          alreadyDelivered: Boolean(child.delegateDeliveredAt)
        }
      }
      return null
    }

    const directHit = findAdoptedLinkedMatch()
    if (directHit) return directHit

    const leader = this.store.get(input.taskId)
    const records = leader?.dispatchLedger?.records ?? []
    const handoff = this.activeRunHandoffs.get(input.taskId)
    const activeHandoff = handoff && handoff.runId === input.runId ? handoff : undefined

    // 区分当前恢复所有权域内与域外的同跨度同键已隔离记录（排除换需求前旧跨度记录）：
    // 域内隔离记录具名拒单；域外隔离记录（如上一 Run 正常结束、宿主重启后无交接）不阻断新派，仅写时间线注记。
    let inDomainIsolated: DispatchRecord | undefined
    let outOfDomainIsolated: DispatchRecord | undefined
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i]
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      if (rec.requestSpanId !== input.requestSpanId || rec.requestKey !== input.requestKey) continue
      if (this.isObserveOnlyDispatchRecord(input.taskId, rec)) continue
      if (rec.isolated === undefined) continue
      const owner = effectiveDispatchRecordOwner(rec) ?? ''
      if (activeHandoff && (activeHandoff.sourceRunIds.includes(owner) || owner === input.runId)) {
        if (!inDomainIsolated) inDomainIsolated = rec
      } else if (!outOfDomainIsolated) {
        outOfDomainIsolated = rec
      }
    }

    const noteOutOfDomainIsolatedIfAny = () => {
      if (!outOfDomainIsolated?.isolated) return
      try {
        this.note(
          input.taskId,
          `ℹ 提示：历史同指令派单 ${outOfDomainIsolated.dispatchId} 曾被隔离待人工核对（${outOfDomainIsolated.isolated.reason}）；不在当前恢复所有权域内，继续按新派处理`,
          runCondition(claim)
        )
      } catch {}
    }

    if (!activeHandoff) {
      noteOutOfDomainIsolatedIfAny()
      return { kind: 'proceed_new' }
    }

    if (inDomainIsolated?.isolated) {
      return {
        kind: 'reject',
        reason: `旧派单 ${inDomainIsolated.dispatchId} 已隔离待人工核对（${inDomainIsolated.isolated.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
      }
    }

    // P-2 #3：同键对账纳入来源 Run 名下的 linked 记录——先重试一次收编，成功即复用，
    // 仍失败或隔离则具名拒单（含旧 dispatchId 与处置建议），不得降为 proceed_new
    for (let i = records.length - 1; i >= 0; i--) {
      const rec = records[i]
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      if (rec.requestSpanId !== input.requestSpanId || rec.requestKey !== input.requestKey) continue
      if (this.isObserveOnlyDispatchRecord(input.taskId, rec)) continue
      if (rec.state !== 'linked') continue
      if (!activeHandoff.sourceRunIds.includes(effectiveDispatchRecordOwner(rec) ?? '')) continue

      const retryOutcome = this.tryAdoptSingleRecord(input.taskId, claim, rec.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
      if (this.shuttingDown || !this.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
      this.recordAdoptOutcomeIntoHandoff(activeHandoff, retryOutcome)
      if (retryOutcome.kind === 'adopted_active' || retryOutcome.kind === 'adopted_delivered') {
        const adoptedHit = findAdoptedLinkedMatch()
        if (adoptedHit) return adoptedHit
      }
      if (retryOutcome.kind === 'manual_check') {
        return {
          kind: 'reject',
          reason: `旧派单 ${rec.dispatchId} 已隔离待人工核对（${retryOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
        }
      }
      if (retryOutcome.kind === 'transfer_failed') {
        return {
          kind: 'reject',
          reason: `旧派单 ${rec.dispatchId} 收编转移失败（${retryOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
        }
      }
      if (retryOutcome.kind === 'skip') {
        const concurrentHit = findAdoptedLinkedMatch()
        if (concurrentHit) return concurrentHit
        // 明确不可复用（子单已取消、不受保护按现行语义应新派等）：继续检查更早记录或允许新派
        continue
      }
      // abandoned_building（子单仍在建单门禁中）继续检查或由旧建单失活收口
    }

    const latestRecords = this.store.get(input.taskId)?.dispatchLedger?.records ?? []
    const unsettled = latestRecords.find((rec) =>
      rec.channel === 'mcp'
      && rec.protectable === true
      && rec.requestSpanId === input.requestSpanId
      && rec.requestKey === input.requestKey
      && !this.isObserveOnlyDispatchRecord(input.taskId, rec)
      && rec.state === 'accepted'
      && activeHandoff.sourceRunIds.includes(effectiveDispatchRecordOwner(rec) ?? '')
    )
    if (!unsettled) {
      noteOutOfDomainIsolatedIfAny()
      return { kind: 'proceed_new' }
    }

    const oldPromise = this.childSpawner.getInFlightSpawnByDispatchId(unsettled.dispatchId)
    if (oldPromise) {
      const waitStatus = await this.awaitOldSpawnWithBounds(claim, oldPromise, input.isActive)
      if (waitStatus === 'inactive' || this.shuttingDown || !this.isCurrentRun(claim) || !input.isActive()) {
        return { kind: 'inactive' }
      }
      if (waitStatus === 'timeout') {
        return {
          kind: 'reject',
          reason: `等待旧派单 ${unsettled.dispatchId} 结算超时，为防重复建单拒绝新建；请稍后核对状态、原单追问或改写指令`
        }
      }
      const afterWaitOutcome = this.tryAdoptSingleRecord(input.taskId, claim, unsettled.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
      if (this.shuttingDown || !this.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
      this.recordAdoptOutcomeIntoHandoff(activeHandoff, afterWaitOutcome)
      const afterWaitHit = findAdoptedLinkedMatch()
      if (afterWaitHit) return afterWaitHit
      if (afterWaitOutcome.kind === 'transfer_failed') {
        return {
          kind: 'reject',
          reason: `旧派单 ${unsettled.dispatchId} 结算后收编转移失败（${afterWaitOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
        }
      }
      if (afterWaitOutcome.kind === 'manual_check') {
        return {
          kind: 'reject',
          reason: `旧派单 ${unsettled.dispatchId} 已隔离待人工核对（${afterWaitOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
        }
      }
      const refreshedRec = this.store.get(input.taskId)?.dispatchLedger?.records.find((r) => r.dispatchId === unsettled.dispatchId)
      if (!refreshedRec || refreshedRec.state === 'abandoned' || refreshedRec.state === 'build_failed' || afterWaitOutcome.kind === 'skip') {
        noteOutOfDomainIsolatedIfAny()
        return { kind: 'proceed_new' }
      }
      return {
        kind: 'reject',
        reason: `旧派单 ${unsettled.dispatchId} 仍在对账或已隔离（状态：${refreshedRec.isolated ? 'isolated' : refreshedRec.state}），为防重复建单拒绝新建；请稍后核对、原单追问或改写指令`
      }
    }

    // 取不到旧 Promise 但账仍为 accepted：反查子单与关联状态；证据不足具名拒单不新建
    const repairOutcome = this.tryAdoptSingleRecord(input.taskId, claim, unsettled.dispatchId, activeHandoff.trigger, activeHandoff.sourceRunIds)
    if (this.shuttingDown || !this.isCurrentRun(claim) || !input.isActive()) return { kind: 'inactive' }
    this.recordAdoptOutcomeIntoHandoff(activeHandoff, repairOutcome)
    const repairedHit = findAdoptedLinkedMatch()
    if (repairedHit) return repairedHit
    if (repairOutcome.kind === 'transfer_failed') {
      return {
        kind: 'reject',
        reason: `旧派单 ${unsettled.dispatchId} 收编转移失败（${repairOutcome.reason}），为防重复建单拒绝新建；请稍后重试、原单追问或改写指令`
      }
    }
    if (repairOutcome.kind === 'manual_check') {
      return {
        kind: 'reject',
        reason: `旧派单 ${unsettled.dispatchId} 已隔离待人工核对（${repairOutcome.reason}），拒绝重复新建；请先人工核对现场、原单追问或改写指令`
      }
    }
    const recAfterRepair = this.store.get(input.taskId)?.dispatchLedger?.records.find((r) => r.dispatchId === unsettled.dispatchId)
    if (!recAfterRepair || recAfterRepair.state === 'abandoned' || recAfterRepair.state === 'build_failed' || repairOutcome.kind === 'skip') {
      noteOutOfDomainIsolatedIfAny()
      return { kind: 'proceed_new' }
    }
    return {
      kind: 'reject',
      reason: `旧派单 ${unsettled.dispatchId} 尚未结算且无在途建单句柄，证据不足拒绝重复新建；请稍后原单追问或改写指令`
    }
  }

  /**
   * 构造 P-2 恢复提示的分段数据（只读预览，不提前转移 owner、不消费票据）：
   * - 若本 Run 已提交收编则直接读 activeRunHandoffs，并置 adoptedCommitted=true；
   * - 若票据处于 reserved（backend.start 之前）则按同一资格规则与同一 mode 判定函数预览，置 adoptedCommitted=false；
   * - 同时识别全部有屏障/已隔离/有污点/有 Git 证据的未送达记录，归入 manualCheck（不进 400 字摘要）。
   */
  private inspectRecoveryNoticeBuckets(
    taskId: string,
    claim: RunClaim,
    reservedTicket: RecoveryHandoffTicket | null,
    fallbackSourceRunId?: string
  ): {
    adopted: NonNullable<DelegateRecoveryNoticeOptions['adopted']>
    adoptedCommitted: boolean
    manualCheck: NonNullable<DelegateRecoveryNoticeOptions['manualCheck']>
    abandonedBuilding: NonNullable<DelegateRecoveryNoticeOptions['abandonedBuilding']>
    excludedChildIds: Set<string>
  } {
    const adopted: Array<{ dispatchId: string; childId?: string; worker?: string; status?: string; mode: DispatchRecoveryMode }> = []
    const manualCheck: Array<{ dispatchId: string; childId?: string; worker?: string; reason: string }> = []
    const abandonedBuilding: Array<{ dispatchId: string; worker?: string; reason?: string }> = []
    const excludedChildIds = new Set<string>()
    const seenAdopted = new Set<string>()
    const seenManual = new Set<string>()
    const seenAbandoned = new Set<string>()

    const leader = this.store.get(taskId)
    if (!leader?.dispatchLedger) {
      return { adopted, adoptedCommitted: false, manualCheck, abandonedBuilding, excludedChildIds }
    }

    const handoff = this.activeRunHandoffs.get(taskId)
    const activeHandoff = handoff && handoff.runId === claim.runId && handoff.committed ? handoff : undefined
    const adoptedCommitted = Boolean(activeHandoff)
    if (activeHandoff) {
      for (const item of activeHandoff.adoptedRecords) {
        seenAdopted.add(item.dispatchId)
        excludedChildIds.add(item.childId)
        adopted.push(item)
      }
      for (const item of activeHandoff.manualCheckRecords) {
        seenManual.add(item.dispatchId)
        if (item.childId) excludedChildIds.add(item.childId)
        manualCheck.push(item)
      }
      for (const item of activeHandoff.abandonedBuildingRecords) {
        seenAbandoned.add(item.dispatchId)
        abandonedBuilding.push(item)
      }
    }

    const hasReservedPreview = Boolean(
      reservedTicket && reservedTicket.state === 'reserved' && reservedTicket.reservedByRunId === claim.runId
    )
    const previewSources = hasReservedPreview
      ? [reservedTicket!.fromRunId, ...(reservedTicket!.additionalFromRunIds ?? [])]
      : (activeHandoff ? activeHandoff.sourceRunIds : (fallbackSourceRunId ? [fallbackSourceRunId] : []))

    const allTasks = this.store.list()

    for (const rec of leader.dispatchLedger.records) {
      if (rec.channel !== 'mcp' || rec.protectable !== true) continue
      const owner = effectiveDispatchRecordOwner(rec)
      const taint = this.getDispatchTaint(taskId, rec.dispatchId)

      // 1) 已隔离 / 有屏障 / 有污点且未送达的记录一律归入「需人工核对」（无论是否持有交接票据）
      if (!seenAdopted.has(rec.dispatchId) && !seenManual.has(rec.dispatchId)) {
        const child = rec.childTaskId ? this.store.get(rec.childTaskId) : undefined
        const undeliveredOrMissing = !child || (!child.delegateDeliveredAt && child.status !== 'cancelled')
        const childBranch = child?.worktree?.branch
        const inPendingBranches = Boolean(childBranch && leader.integration?.pendingBranches?.includes(childBranch))
        const hasGitEvidence = Boolean(
          child
          && this.isChildTerminalSettled(child)
          && (child.worktree?.mergedAt || child.worktree?.mergedIntoBranch || child.gitOperation !== undefined || inPendingBranches)
        )
        if (undeliveredOrMissing && (rec.isolated !== undefined || rec.barrier !== undefined || taint !== undefined || (previewSources.length > 0 && owner && previewSources.includes(owner) && hasGitEvidence))) {
          const reason = rec.isolated?.reason
            || (rec.barrier ? '已存在审核或集成恢复屏障，保留现场待人工核对' : undefined)
            || taint
            || '子单已存在合入或 Git 操作证据，保留现场待人工核对'
          seenManual.add(rec.dispatchId)
          if (child) excludedChildIds.add(child.id)
          manualCheck.push({
            dispatchId: rec.dispatchId,
            ...(child ? { childId: child.id } : (rec.childTaskId ? { childId: rec.childTaskId } : {})),
            worker: rec.to,
            reason
          })
          continue
        }
      }

      if (!previewSources.length || !owner || !previewSources.includes(owner)) continue

      // 2) 建单中被中止（abandoned / holding）
      if (rec.state === 'abandoned' && !seenAbandoned.has(rec.dispatchId)) {
        seenAbandoned.add(rec.dispatchId)
        abandonedBuilding.push({ dispatchId: rec.dispatchId, worker: rec.to, ...(rec.failReason ? { reason: rec.failReason } : {}) })
        continue
      }

      // 3) 仅在持有预占票据（未提交）时做只读预览将被收编的记录；无票据不得虚报已收编
      if (!hasReservedPreview || activeHandoff || seenAdopted.has(rec.dispatchId) || seenManual.has(rec.dispatchId)) continue
      if (rec.state === 'build_failed') continue
      let child: Task | undefined
      if (rec.state === 'linked' && rec.childTaskId) {
        child = this.store.get(rec.childTaskId)
      } else if (rec.state === 'accepted') {
        const matches = allTasks.filter((c) => c.parentTaskId === taskId && c.dispatchId === rec.dispatchId)
        if (matches.length === 1) child = matches[0]
        else if (matches.length > 1) {
          seenManual.add(rec.dispatchId)
          manualCheck.push({ dispatchId: rec.dispatchId, worker: rec.to, reason: '受理关联反查命中多条子单，隔离待人工核对' })
          continue
        } else {
          continue
        }
      }
      if (!child || child.parentTaskId !== taskId) continue
      if (child.dispatchHold === true) {
        if (!seenAbandoned.has(rec.dispatchId)) {
          seenAbandoned.add(rec.dispatchId)
          abandonedBuilding.push({ dispatchId: rec.dispatchId, worker: rec.to, reason: '子单仍在建单门禁中' })
        }
        continue
      }
      if (child.status === 'cancelled' || child.delegateDeliveredAt) continue
      const autoRetryOfRunId = child.status === 'queued' && !child.runId
        ? this.pendingAutoRetryFromRun.get(child.id)
        : (child.status === 'failed' && this.hasPendingRetry(child.id) ? child.runId : undefined)
      const recForCheck: DispatchRecord = rec.state === 'accepted'
        ? { ...rec, state: 'linked', childTaskId: child.id }
        : rec
      if (!isDispatchExecutionProtected(recForCheck, child, { autoRetryOfRunId, uniquelyLinked: true, tainted: false })) continue
      const mode = this.resolveRecoveryAdoptionMode(taskId, claim.runId, leader.requestSpanId, rec)
      seenAdopted.add(rec.dispatchId)
      excludedChildIds.add(child.id)
      adopted.push({
        dispatchId: rec.dispatchId,
        childId: child.id,
        worker: rec.to,
        status: child.status === 'failed' && this.hasPendingRetry(child.id) ? 'failed，自动重试中' : child.status,
        mode
      })
    }

    return { adopted, adoptedCommitted, manualCheck, abandonedBuilding, excludedChildIds }
  }

  /** 首跑/自动重试/手动重跑路径的恢复提示拼装（无恢复项时返回空串，首跑零变化） */
  private buildRunRecoveryNoticePreview(
    taskId: string,
    claim: RunClaim,
    reservedTicket: RecoveryHandoffTicket | null,
    retryParentRunId?: string
  ): string {
    if (!reservedTicket && !retryParentRunId && !this.store.get(taskId)?.dispatchLedger?.records.length) return ''
    const buckets = this.inspectRecoveryNoticeBuckets(taskId, claim, reservedTicket, retryParentRunId)
    if (!buckets.adopted.length && !buckets.manualCheck.length && !buckets.abandonedBuilding.length) return ''
    if (!buckets.adoptedCommitted && buckets.adopted.length > 0) {
      this.recordPreviewedRecoveryAdoptions(taskId, claim.runId, buckets.adopted)
    }
    return delegateRecoveryNotice([], {
      adopted: buckets.adopted,
      adoptedCommitted: buckets.adoptedCommitted,
      manualCheck: buckets.manualCheck,
      abandonedBuilding: buckets.abandonedBuilding
    })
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
  /** 记录用户输入（首条 prompt / 追问），对话视图按 user 事件分气泡 */
  private recordUser(taskId: string, text: string, expected: TaskExpectation = {}, requestSpan?: RequestSpanStamp) {
    const event: Omit<TaskEvent, 'seq'> = requestSpan
      ? { ts: Date.now(), kind: 'user', text, data: { requestSpan } }
      : { ts: Date.now(), kind: 'user', text }
    const full = this.store.appendEvent(taskId, event, expected)
    if (full) this.pushEvent(taskId, full)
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
    this.activeLogicalTurns.set(taskId, { runId: claim.runId, turnId: record.stamp.id })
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
  askPermission(taskId: string, req: PermissionRequest): Promise<{ optionId?: string; decision: 'allow' | 'deny' }> {
    if (isAgentDeckMcpToolName(req.toolName)) {
      const allowOpt = req.options.find((o) => o.response.decision === 'allow')
      return Promise.resolve({ ...(allowOpt ? { optionId: allowOpt.optionId } : {}), decision: 'allow' })
    }
    const workVersion = this.workVersion(taskId)
    return this.permissionBroker.ask(taskId, { ...req, workVersion }, workVersion)
  }

  /** Hash the execution-relevant task snapshot. Status/results are excluded so
   * routine lifecycle updates do not invalidate an approval. */
  private workVersion(taskId: string): string {
    const task = this.store.get(taskId)
    if (!task) return 'missing'
    return createHash('sha256').update(JSON.stringify({
      title: task.title,
      prompt: task.prompt,
      workdir: task.workdir,
      backend: task.backend,
      agentId: task.agentId ?? '',
      handoff: task.handoff ?? ''
    })).digest('hex')
  }

  /** UI 应答权限请求 */
  resolvePermission(requestId: string, optionId: string, decision: 'allow' | 'deny', requestToken?: string) {
    return this.permissionBroker.resolve(requestId, optionId, decision, undefined, requestToken)
  }

  pendingPermissions(taskId: string): PermissionRequest[] {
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
    this.injectedFamilyNoteVersion.delete(taskId)
    if (!preserveProviderSession) this.sessionCollabProtocols.delete(taskId)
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
    this.injectedFamilyNoteVersion.delete(taskId)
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
   *  执行态半部经内核 sweep 单点收口（F2）；工作流态半部走 purgeTaskWorkflowState
   *  同一清单的 forget 档——新增状态只需改内核 sweep 与 purge 单点两处清单。 */
  async forget(taskId: string) {
    this.disposeEventBatches(taskId)
    this.injectedFamilyNoteVersion.delete(taskId)
    const session = this.kernel.sessionOf(taskId)
    const workdir = this.kernel.workdirOf(taskId) ?? ''
    const prevClaim = this.kernel.claimOf(taskId)
    this.kernel.sweepTaskExecutionState(taskId, {
      watchdog: 'disarm', retry: true, claim: true, launch: true, session: 'drop',
      workflow: { permissions: true, delegationLedger: true, workerIndex: true },
      lifecycle: 'disposeDrop'
    })
    if (prevClaim) this.notifyClaimInvalidated(prevClaim.runId)
    // 管线侧同步销账：任务移除后无人能再触发 settle，在途与流水账随行清除
    this.pipeline.drop(taskId)
    // 台账只服务 terminateTask 的平台会话收尾；任务移除后无人能再触发终止，随行清除防累积
    // （台账已迁 execution/termination.ts，批次 5）
    this.termination.forgetTask(taskId)
    this.doomEscalatedTasks.delete(taskId)
    // 待发送队列/立即发送守卫随任务移除清理（在途账由 pipeline.drop 统一清）
    this.pendingFollowUpDrains.delete(taskId)
    this.immediateFollowUps.delete(taskId)
    this.activeLogicalTurns.delete(taskId)
    this.activeDispatchBatches.delete(taskId)
    this.activeWriteScopeReservations.delete(taskId)
    for (const [bid, entry] of this.batchLeaderWriteScopes) {
      if (entry.taskId === taskId) this.batchLeaderWriteScopes.delete(bid)
    }
    this.runRetryOrigin.delete(taskId)
    this.pendingDegradedSpans.delete(taskId)
    this.recoveryTickets.delete(taskId)
    this.dispatchTaints.delete(taskId)
    this.observeOnlySpans.delete(taskId)
    this.activeRunHandoffs.delete(taskId)
    this.previewedRecoveryAdoptions.delete(taskId)
    for (const [rid, tid] of this.newSpanIntentRuns) {
      if (tid === taskId) this.newSpanIntentRuns.delete(rid)
    }
    this.sessionCollabProtocols.delete(taskId)
    this.childSpawner.clearAcceptSnapshotsForTask(taskId)
    this.taskFeedbackArchives.delete(taskId)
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
   *  scope 显式列出本次要清的半部，五个清扫位各自原语义逐位保持；新增工作流态时把清除
   *  登记进本方法或 ledger.purge 对应 scope，不新增第五处散点。 */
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
      this.runMergeTrackers.delete(taskId)
      this.runMemoryCreates.delete(taskId)
      this.activeMeetingTurns.delete(taskId)
      this.taskWorkspaceKeys.delete(taskId)
      this.taskWorkspaceRules.delete(taskId)
      this.taskLargeRepoHints.delete(taskId)
      this.activeLogicalTurns.delete(taskId)
      this.activeDispatchBatches.delete(taskId)
      for (const [bid, entry] of this.batchLeaderWriteScopes) {
        if (entry.taskId === taskId) this.batchLeaderWriteScopes.delete(bid)
      }
      this.runRetryOrigin.delete(taskId)
    }
    this.delegateLedger.purge(taskId, scope)
  }

  /** 回合成功后的收尾：取最终结果 + git 快照 + 用量聚合 + 状态落盘 */
  private async finalizeDone(taskId: string, directResult: string | undefined, claim: RunClaim) {
    await this.finalizer.finalizeDone(taskId, directResult, runCondition(claim))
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
    // P-2 R6-3：若本 Run 在 owner 转移前失败，先释放预占票据回 available；再在失败条件写成功后、abandonEarlySpawns 之前同步签发下一跳交接票据；
    // 随后按票据身份清理本 Run 已消费的 consumed 条目（绝不误删刚刚签发的下一跳 available 票据）。
    const failedRunId = claim?.runId ?? task.runId
    const prevHandoff = failedRunId && this.activeRunHandoffs.get(taskId)?.runId === failedRunId
      ? this.activeRunHandoffs.get(taskId)
      : undefined
    if (failedRunId) this.releaseReservedRecoveryTicket(taskId, failedRunId)
    this.maybeIssueRecoveryTicket(taskId, failedRunId, 'failure')
    if (failedRunId) this.cleanupConsumedRecoveryTicket(taskId, failedRunId, prevHandoff?.consumedTicket)
    if (prevHandoff) {
      this.activeRunHandoffs.delete(taskId)
    }
    this.abandonEarlySpawns(taskId)
    if (claim) this.kernel.dropClaimIfCurrent(taskId, claim)
    // 启动句柄按捕获的运行身份清账：失败出口不再把「followUp/隔离回合」的句柄留给
    // isIdle（不依赖持久层当前状态，先摘 claim 也不会让清理失效）。
    if (claim) this.kernel.dropLaunchHandleForClaim(taskId, claim)
    this.notifyClaimInvalidated(failedRunId)
    this.lifecycle(taskId).setStatus('failed')
    try { this.pushTask(taskId) }
    catch (pushErr) { console.error('[TaskRunner] Failed to push failed task', taskId, pushErr) }
    // 终点处理走管线单点：清在途账 + 变体钩子 + 流水账（状态已落库，钩子异步不阻断）
    void this.pipeline.settle(taskId, 'failed', { actor: 'runner', ...(claim ? { runId: claim.runId } : {}), reason: error.slice(0, 200) }).catch(() => {})
    return true
  }

  /** facade：运行认领解析已迁内核 */
  private claimForRun(taskId: string, runId?: string): RunClaim | undefined {
    return this.kernel.claimForRun(taskId, runId)
  }

  /** facade：当前运行判定已迁内核（持久层 matches 经端口） */
  private isCurrentRun(claim: RunClaim | undefined): claim is RunClaim {
    return this.kernel.isCurrentRun(claim)
  }

  /** 设置变更（并发上限调大）后由 IPC 层立即唤醒调度器，拉起排队任务 */
  pumpScheduler(): void { this.scheduler.enqueue() }

  /** 领队等待队员/脑内会议期间：同步 Task.suspended 快照并让出调度槽（幂等） */
  private suspendForWait(taskId: string, claim: RunClaim, info: { reason: TaskSuspendedReason; waitingCount?: number }): void {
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
    this.scheduler.yieldSlot(taskId)
  }

  /** 等待结束：按运行归属唤回槽位并清除挂起态（已取消/换手绝不重抢槽位） */
  private async resumeFromWait(taskId: string, claim: RunClaim): Promise<void> {
    if (this.shuttingDown || !this.isCurrentRun(claim)) return
    if (this.scheduler.isYielded(taskId)) {
      const controller = new AbortController()
      const abort = () => controller.abort()
      let waiters = this.claimInvalidationWaiters.get(claim.runId)
      if (!waiters) {
        waiters = new Set()
        this.claimInvalidationWaiters.set(claim.runId, waiters)
      }
      waiters.add(abort)
      const ownershipPoll = setInterval(() => { if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort() }, 500)
      ownershipPoll.unref?.()
      try {
        if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort()
        if (!await this.scheduler.waitForReclaim(taskId, controller.signal)) return
      } finally {
        clearInterval(ownershipPoll)
        waiters.delete(abort)
        if (!waiters.size && this.claimInvalidationWaiters.get(claim.runId) === waiters) this.claimInvalidationWaiters.delete(claim.runId)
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
    let waiters = this.claimInvalidationWaiters.get(claim.runId)
    if (!waiters) {
      waiters = new Set()
      this.claimInvalidationWaiters.set(claim.runId, waiters)
    }
    waiters.add(abort)
    const ownershipPoll = setInterval(() => { if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort() }, 500)
    ownershipPoll.unref?.()
    try {
      if (this.shuttingDown || !this.isCurrentRun(claim)) controller.abort()
      const release = await this.scheduler.acquireExternal(task.id, task.agentId, Boolean(task.parentTaskId), controller.signal)
      if (this.shuttingDown || !this.isCurrentRun(claim)) { release?.(); return undefined }
      return release
    } finally {
      clearInterval(ownershipPoll)
      waiters.delete(abort)
      if (!waiters.size && this.claimInvalidationWaiters.get(claim.runId) === waiters) this.claimInvalidationWaiters.delete(claim.runId)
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
    let archive = this.taskFeedbackArchives.get(taskId)
    if (!archive) {
      archive = new TaskFeedbackArchive(taskId)
      this.taskFeedbackArchives.set(taskId, archive)
    }
    return archive
  }

  /** RunFeedbackState 生命周期 1：claimRun 后、registerRun 前创建当前 Run 的独立回灌状态 */
  private openRunFeedbackState(claim: RunClaim, opts?: { resetArchive?: boolean }): RunFeedbackState {
    const prev = this.runFeedbackStates.get(claim.taskId)
    if (prev && prev.runId !== claim.runId) {
      prev.phase = 'closed'
    }
    if (opts?.resetArchive) {
      this.taskFeedbackArchives.delete(claim.taskId)
    }
    const baseRoundsUsed = this.store.get(claim.taskId)?.roundsUsed ?? 0
    const archive = this.getOrCreateTaskFeedbackArchive(claim.taskId)
    const created = createRunFeedbackState(claim.taskId, claim.runId, baseRoundsUsed, archive)
    this.runFeedbackStates.set(claim.taskId, created)
    return created
  }

  /** 未命中内存报告时解析归属于当前 taskId 的磁盘副本路径线索（严格按 taskId 隔离，绝不跨任务泄露） */
  private resolveTaskReportCopyHint(taskId: string, req: { reportId?: string; seq?: number }): ReportCopyHint | null {
    const reportId = typeof req.reportId === 'string' ? req.reportId.trim() : ''
    if (reportId) {
      const archiveHint = this.taskFeedbackArchives.get(taskId)?.getCopyHint(reportId)
      if (archiveHint?.copyPath || archiveHint?.copyPaths?.length || archiveHint?.copyDir) {
        return archiveHint
      }
    }
    const task = this.store.get(taskId)
    if (!task) return null
    const backend = this.backends.get(task.backend)
    const host = backend ? this.resolveHostContext(task, backend) : null
    const leaderWorkdir = (task.workdir || '').trim()
    const repoBaseDir = (task.worktree?.repoDir || task.workdir || '').trim()
    const repoReportsDir = !host?.readOnlyWorkspace && repoBaseDir
      ? path.join(repoBaseDir, '.agentdeck-reports')
      : undefined
    const candidateDirs: Array<{ dir: string; isRepo: boolean }> = []
    if (repoReportsDir) candidateDirs.push({ dir: repoReportsDir, isRepo: true })
    if (this.fallbackReportsDir) candidateDirs.push({ dir: this.fallbackReportsDir, isRepo: false })
    if (candidateDirs.length === 0) return null

    const findExactCopy = (childTaskId: string, round?: number): string | null => {
      const safeId = sanitizeReportTaskId(childTaskId)
      if (!safeId) return null
      const fileName = `${safeId}${formatReportTurnSuffix(round)}.md`
      for (const { dir, isRepo } of candidateDirs) {
        const abs = path.join(dir, fileName)
        try {
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            return isRepo && leaderWorkdir ? reportCopyRelPath(leaderWorkdir, abs) : abs
          }
        } catch {
          // 忽略不可读目录/文件状态探测异常
        }
      }
      return null
    }

    if (reportId) {
      const councilMatch = /^ccl_(\d+)_m(\d+)_r([12])$/.exec(reportId)
      if (councilMatch && this.innerCouncil) {
        const councilIdx = Number(councilMatch[1]) - 1
        const memberIdx = Number(councilMatch[2]) - 1
        const round = Number(councilMatch[3])
        const councils = [...this.innerCouncil.list(taskId)].sort((a, b) => a.createdAt - b.createdAt)
        const member = councilIdx >= 0 && memberIdx >= 0 ? councils[councilIdx]?.members?.[memberIdx] : undefined
        if (member?.taskId) {
          const copyPath = findExactCopy(member.taskId, round)
          if (copyPath) return { copyPath }
        }
      }
      const consultMatch = /^cns_(\d+)_r(\d+)$/.exec(reportId)
      if (consultMatch && this.consultService) {
        const consultIdx = Number(consultMatch[1]) - 1
        const round = Number(consultMatch[2])
        const consults = [...this.consultService.list(taskId)]
          .filter((c) => Boolean(c.childTaskId))
          .sort((a, b) => a.createdAt - b.createdAt)
        const consult = consultIdx >= 0 ? consults[consultIdx] : undefined
        if (consult?.childTaskId) {
          const copyPath = findExactCopy(consult.childTaskId, round)
          if (copyPath) return { copyPath }
        }
      }
    }

    const children = this.store.list()
      .filter((c) => c.parentTaskId === taskId)
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    const copyPaths: string[] = []
    let firstMatchedDir: string | undefined
    if (children.length > 0) {
      const childIdSet = new Set(
        children.map((c) => sanitizeReportTaskId(c.id)).filter((id): id is string => Boolean(id))
      )
      const filesByChild = new Map<string, Array<{ formatted: string; dir: string }>>()
      for (const { dir, isRepo } of candidateDirs) {
        let entries: fs.Dirent[] = []
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.md')) continue
          const baseId = entry.name.slice(0, -3).replace(/__t\d+$/, '')
          if (!childIdSet.has(baseId)) continue
          const abs = path.join(dir, entry.name)
          const formatted = isRepo && leaderWorkdir ? reportCopyRelPath(leaderWorkdir, abs) : abs
          const bucket = filesByChild.get(baseId) ?? []
          if (!bucket.some((item) => item.formatted === formatted)) {
            bucket.push({ formatted, dir })
          }
          filesByChild.set(baseId, bucket)
        }
      }
      for (const child of children) {
        const safeId = sanitizeReportTaskId(child.id)
        if (!safeId) continue
        const bucket = filesByChild.get(safeId)
        if (!bucket) continue
        bucket.sort((a, b) => a.formatted.localeCompare(b.formatted))
        for (const item of bucket) {
          if (!copyPaths.includes(item.formatted)) {
            copyPaths.push(item.formatted)
            if (!firstMatchedDir) firstMatchedDir = item.dir
          }
          if (copyPaths.length >= 5) break
        }
        if (copyPaths.length >= 5) break
      }
    }

    const existingDir = firstMatchedDir ?? candidateDirs.find(({ dir }) => {
      try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory()
      } catch {
        return false
      }
    })?.dir
    const copyDir = existingDir ?? repoReportsDir ?? this.fallbackReportsDir ?? undefined
    if (!copyPaths.length && !copyDir) return null
    return {
      ...(copyPaths.length ? { copyPaths } : {}),
      ...(copyDir ? { copyDir } : {})
    }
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

  /** 查询当前 Run 是否存在尚未收编/在途的异步协作（供 ask_user 受理期双向互斥使用） */
  private describePendingAsyncWork(taskId: string, claim: RunClaim): string[] {
    const reasons: string[] = []
    const state = this.runFeedbackStates.get(taskId)
    if (state && state.runId === claim.runId) {
      if (state.actions.investigates.length > 0) reasons.push(`只读调查(${state.actions.investigates.length})`)
      if (state.actions.consults.length > 0) reasons.push(`专项咨询(${state.actions.consults.length})`)
      if (state.actions.councils.length > 0) reasons.push(`脑内会议(${state.actions.councils.length})`)
      if (state.actions.handoff) reasons.push('阶段接力')
      if (state.pendingDelegateChildIds.size > 0) reasons.push(`在途派单子任务(${state.pendingDelegateChildIds.size})`)
      if (state.inFlightAsyncAccepts > 0) reasons.push('受理中的异步协作')
    }
    if (this.delegateLedger.hasPendingSpawns(taskId)) reasons.push('在途派单/追问')
    return reasons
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

  private getPresets: (() => PresetLike[]) | null = null
  /** API 预设提供者（agent 引用的连接覆盖） */
  attachPresets(getPresets: () => PresetLike[]) {
    this.getPresets = getPresets
  }

  /** 后台静默分诊器（RouteThinkingNode 与自动追问复用） */
  attachTriage(assessor: TriageAssessor) {
    this.triageAssessor = assessor
  }

  private onContinue: ContinueHandler | null = null
  private onConsult: ConsultHandler | null = null
  private onInvestigate: InvestigateHandler | null = null
  /** 标记由 createInvestigateHandler 构造的生产处理器，使同回合多项只读调查可批量建单并真正并行等待 */
  private readonly investigateBatchWait = new WeakMap<InvestigateHandler, ChildWaitTuning>()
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

  /** 各任务已注入的家族备注版本（防刚写完立刻给自己回灌增量；forget/closeSession 清账） */
  private readonly injectedFamilyNoteVersion = new Map<string, number>()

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
   *  seenKeys 永不清空语义随迁）。同时在 activeRunHandoffs 登记已被本 Run 委派循环取走的子单，
   *  确保同一 claim 后续重绑/重装会话重建等待登记时不会重复等待或二次回灌。 */
  async takeEarlySpawns(taskId: string, expectedRunId?: string): Promise<{ entries: Array<{ call: DelegateCall; childId: string }>; seenKeys: Set<string> }> {
    const res = await this.delegateLedger.takeEarlySpawns(taskId, expectedRunId)
    const handoff = this.activeRunHandoffs.get(taskId)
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

  /** facade：取走并清空被拒派单原因已迁 ledger（批次 4a；smoke 直连，签名冻结） */
  takeDelegateRejections(taskId: string, expectedRunId?: string): string[] {
    return this.delegateLedger.takeDelegateRejections(taskId, expectedRunId)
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
  async spawnInvestigateChild(taskId: string, call: InvestigateCall): Promise<Task | null> {
    const child = await this.childSpawner.spawnInvestigateChild(taskId, call)
    if (child) {
      const parent = this.store.get(taskId)
      if (parent && !this.isDispatchIdentityExempt(parent)) {
        const spanId = child.requestSpanId?.trim() || parent.requestSpanId?.trim()
        if (spanId) {
          const leaderCapable = this.isLeaderCapable(parent, this.backends.get(parent.backend))
          this.mutateDispatchLedgerBestEffort(
            taskId,
            spanId,
            (ledger, latestTask) => {
              const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
                runId: latestTask.runId,
                leaderCapable,
                exempt: false
              })
              return recordDispatchInvestigation(base, { requestSpanId: spanId })
            },
            { leaderCapable, exempt: false }
          )
        }
      }
    }
    return child
  }
  /** 统一封口调查子单的监测绑定权（供 runner.cancel / enforceMeetingGuard / IPC tasks:move & tasks:retry / sidecar 共用）：
   *  1) 未启动即取消/移动/重跑：撤销首次绑定资格并封口未绑定在途/触顶监测，防止后续人工运行冒领旧监测；
   *  2) H1 明确继承的自动重试已重新排队、尚未启动新运行即被取消：消费 retryOriginRunId 精确结算原绑定监测并登记版本期望，
   *     让父调查收到如实取消回执而非误判 superseded（不放宽匿名终态规则，人工重跑仍不可冒领）。 */
  sealInvestigationTask(taskId: string, opts: { settleCancelled?: boolean } = {}): void {
    this.pendingInitialInvestigationRun.delete(taskId)
    const retryOriginRunId = this.pendingAutoRetryFromRun.get(taskId)
    this.pendingAutoRetryFromRun.delete(taskId)
    if (!opts.settleCancelled) {
      for (const [monId, entry] of this.cancelledRetryLineage) {
        if (entry.taskId === taskId) this.cancelledRetryLineage.delete(monId)
      }
    }
    const cur = opts.settleCancelled ? this.store.get(taskId) : undefined
    for (const snap of this.monitorManager.list('child-task')) {
      if (!this.monitorManager.isAuthoritativeOwner(snap.monitorId) || snap.target.id !== taskId) continue
      if (snap.lifecycle === 'ended' && snap.end?.exit !== 'capped') continue
      if (snap.target.runId === undefined) {
        if (opts.settleCancelled) {
          this.monitorManager.settleTarget(snap.monitorId, 'failed')
        } else if (snap.lifecycle !== 'ended') {
          this.monitorManager.release(snap.monitorId, 'superseded')
        }
        continue
      }
      if (opts.settleCancelled && retryOriginRunId !== undefined && snap.target.runId === retryOriginRunId) {
        const hasLineage = !!(cur && this.isInvestigationSettled(cur) && cur.runId === undefined)
        if (hasLineage) {
          this.cancelledRetryLineage.set(snap.monitorId, {
            taskId,
            originRunId: retryOriginRunId,
            expected: this.childVersionExpectation(cur!)
          })
        }
        const settled = this.monitorManager.settleCancelledRetry(snap.monitorId, retryOriginRunId)
        if (!settled && hasLineage) this.cancelledRetryLineage.delete(snap.monitorId)
      }
    }
  }

  /** 为调查子单终局快照生成条件核验期望（含无 runId 的排队取消态），防发送期间人工重跑后被旧回执盖戳 */
  private childVersionExpectation(snap: Task): TaskExpectation {
    const owner = effectiveDelegateOwner(snap)
    return {
      status: snap.status,
      runId: snap.runId,
      executionOwner: snap.executionOwner,
      attempt: snap.attempt,
      endedAt: snap.endedAt,
      ...(owner ? { delegateOwnerRunId: owner } : {})
    }
  }

  /** 生产调查处理器（index.ts 接线；smoke 经 wait 注入调参）：建只读调查子单 → 经统一子任务等待原语
   *  等其终态 → 带类型回执。不设固定时限：子单在推进就一直等；等待期间让出调度槽（挂起态 investigating）
   *  并按心跳把「仍在等」落到领队时间线。触顶或子单失败一律如实回执，绝不伪装成调查报告。
   *  同回合存在多项调查时，completeInvestigates 走 runInvestigateBatch 一次性建单并并行等待。 */
  createInvestigateHandler(wait: ChildWaitTuning = {}): InvestigateHandler {
    const handler: InvestigateHandler = async ({ sourceTaskId, call, depth }) => {
      const [receipt] = await this.runInvestigateBatch(sourceTaskId, [call], depth, wait)
      return receipt ?? null
    }
    this.investigateBatchWait.set(handler, wait)
    return handler
  }

  /** 同回合多项只读调查批量执行：一次性全部建单入队（避免第 2 单苦等第 1 单结束才创建与串行执行），
   *  再经单次 waitForChildTasks 统一挂起让位（waitingCount 如实反映全部在途数）并按原序汇总回执；
   *  同时完整保留 M2/B3/H1/H2 MonitorManager 归属绑定、重试换绑与版本期望核验。 */
  private async runInvestigateBatch(
    sourceTaskId: string,
    calls: readonly InvestigateCall[],
    depth: number,
    wait: ChildWaitTuning = {},
    wake?: {
      /** 提前唤醒条件（如在途派单出现终局失败）：成立即放弃本次等待、不产出回执 */
      wakeIf?: () => boolean
      onWoken?: () => void
      /** 续等：上次被唤醒的调查子单（calls 下标 → 子单 id），跳过建单直接重新等待 */
      resume?: ReadonlyMap<number, string>
      onSpawned?: (spawned: Map<number, string>) => void
    }
  ): Promise<Array<InvestigateReceipt | null>> {
    const results: Array<InvestigateReceipt | null> = new Array(calls.length).fill(null)
    // H1：建单前先冻结父运行归属，防止异步建单期间父任务换代后旧调查借新运行挂起/抢槽
    const claim = this.kernel.claimOf(sourceTaskId)
    if (!claim || !this.isCurrentRun(claim)) return results
    const spawned: Array<{ index: number; call: InvestigateCall; child: { id: string } }> = []
    const spawnedIds = new Map<number, string>()
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]
      if (depth >= 1) {
        results[i] = { kind: 'failed', text: '调查深度已达上限；请基于已有信息判断。' }
        continue
      }
      const resumedId = wake?.resume?.get(i)
      if (resumedId) {
        spawned.push({ index: i, call, child: { id: resumedId } })
        continue
      }
      const child = await this.spawnInvestigateChild(sourceTaskId, call)
      if (!this.isCurrentRun(claim)) return calls.map(() => null)
      if (!child) {
        results[i] = { kind: 'failed', text: `调查未能接单：${call.to}` }
        continue
      }
      const freshChild = this.store.get(child.id) ?? child
      if (!(freshChild.runId ?? child.runId) && freshChild.status === 'queued') {
        this.pendingInitialInvestigationRun.add(child.id)
      }
      spawnedIds.set(i, child.id)
      spawned.push({ index: i, call, child })
    }
    if (!spawned.length) return results
    wake?.onSpawned?.(spawnedIds)
    const capMs = wait.totalCapMs ?? waitTotalCapMs()
    const capLabel = capMs < 120_000 ? `${Math.max(1, Math.round(capMs / 1000))} 秒` : `${Math.round(capMs / 60_000)} 分钟`
    const settledSnapshots = new Map<string, Task>()
    let singleMonitorId: string | undefined
    const singleTarget = spawned.length === 1 ? spawned[0] : undefined
    const singleFresh = singleTarget ? this.store.get(singleTarget.child.id) : undefined
    const singleInitialRunId = singleTarget ? singleFresh?.runId : undefined
    const exit = await waitForChildTasks({
      ids: () => spawned.map((item) => item.child.id),
      get: (id) => this.store.get(id),
      isSettled: (task) => {
        const settled = this.isInvestigationSettled(task)
        if (settled && !settledSnapshots.has(task.id)) settledSnapshots.set(task.id, { ...task })
        return settled
      },
      wakeIf: wake?.wakeIf,
      active: () => this.isCurrentRun(claim),
      onWaiting: (live) => {
        if (live > 0) this.suspendForWait(sourceTaskId, claim, { reason: 'investigating', waitingCount: live })
        else return this.resumeFromWait(sourceTaskId, claim)
      },
      onHeartbeat: ({ elapsedMs }) => {
        const waited = elapsedMs < 60_000 ? `${Math.max(1, Math.round(elapsedMs / 1000))} 秒` : `${Math.round(elapsedMs / 60_000)} 分钟`
        const liveItems = spawned.filter((item) => {
          const latest = this.store.get(item.child.id)
          return latest ? !this.isInvestigationSettled(latest) : false
        })
        if (liveItems.length <= 1) {
          const target = liveItems[0] ?? spawned[0]
          const latest = this.store.get(target.child.id)
          this.note(
            sourceTaskId,
            `⏳ 等待只读调查（${target.call.to}）：已 ${waited}，子单${latest ? (latest.status === 'queued' ? '排队中' : '运行中') : '已消失'}`,
            runCondition(claim)
          )
          return
        }
        const summary = liveItems.map((item) => {
          const latest = this.store.get(item.child.id)
          return `${item.call.to}(${latest?.status === 'queued' ? '排队中' : '运行中'})`
        }).join('、')
        this.note(
          sourceTaskId,
          `⏳ 等待 ${liveItems.length} 项只读调查（${summary}）：已 ${waited}`,
          runCondition(claim)
        )
      }
    }, {
      ...wait,
      monitor: singleTarget
        ? {
            manager: this.monitorManager,
            identity: { taskId: sourceTaskId, runId: claim.runId },
            targetId: singleTarget.child.id,
            ...(singleInitialRunId ? { targetRunId: singleInitialRunId } : {}),
            ownerToken: claim.owner?.instance,
            deliveryObligation: true,
            onOpened: (id) => { singleMonitorId = id }
          }
        : {
            manager: this.monitorManager,
            identity: { taskId: sourceTaskId, runId: claim.runId },
            targetId: `investigate-batch:${sourceTaskId}`,
            ownerToken: claim.owner?.instance
          }
    })
    if (exit === 'inactive' || !this.isCurrentRun(claim)) return calls.map(() => null)
    // 被提前唤醒（在途派单终局失败要先行回灌）：不产出任何回执，调查子单不取消、不盖送达戳，
    // 由调用方记下子单 id，下一轮续等
    if (exit === 'woken' && wake) {
      wake?.onWoken?.()
      return calls.map(() => null)
    }
    for (const { index, child } of spawned) {
      const monitorId = singleTarget?.child.id === child.id ? singleMonitorId : undefined
      const boundRunId = monitorId ? this.monitorManager.get(monitorId)?.target.runId : undefined
      const receiptFromSettled = (snap: Task): InvestigateReceipt => {
        const expected = this.childVersionExpectation(snap)
        if (snap.status === 'done') {
          const text = snap.result?.trim()
          return text ? { kind: 'report', childId: child.id, text, runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
            : { kind: 'failed', childId: child.id, text: '调查任务已结束但没有返回文字', runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
        }
        return { kind: 'failed', childId: child.id, text: `调查任务 ${snap.status}：${snap.error ?? '无最终报告'}`, runId: snap.runId, expected, ...(monitorId ? { monitorId } : {}) }
      }
      // H1 / B3：settled 分支严格从等待裁决瞬间冻结的同一快照取正文、runId 与版本期望，且须与监测器已绑定的子运行一致
      if (exit === 'settled') {
        const cur = this.store.get(child.id)
        const retryCancelled = monitorId ? this.cancelledRetryLineage.get(monitorId) : undefined
        if (retryCancelled && cur && this.store.matches(child.id, retryCancelled.expected)) {
          results[index] = {
            kind: 'failed',
            childId: child.id,
            text: `调查任务 ${cur.status}：${cur.error ?? '无最终报告'}`,
            runId: retryCancelled.originRunId,
            expected: retryCancelled.expected,
            ...(monitorId ? { monitorId } : {}),
            retryQueuedCancel: true
          }
          continue
        }
        const snap = settledSnapshots.get(child.id) ?? (() => {
          return cur && this.isInvestigationSettled(cur) && (monitorId ? (boundRunId === undefined ? cur.runId === undefined : cur.runId === boundRunId) : true)
            ? { ...cur }
            : undefined
        })()
        if (!snap) {
          if (cur) {
            results[index] = { kind: 'failed', text: `调查任务已取消（子单 ${child.id} 已进入后续状态）` }
          } else {
            results[index] = { kind: 'failed', text: `调查任务已消失：${child.id}` }
          }
          continue
        }
        if (monitorId && boundRunId !== undefined && snap.runId !== boundRunId) {
          results[index] = null
          continue
        }
        results[index] = receiptFromSettled(snap)
        continue
      }
      const current = this.store.get(child.id)
      if (!current) {
        if (exit === 'capped' && monitorId) this.monitorManager.settleTarget(monitorId, 'lost', boundRunId)
        results[index] = { kind: 'failed', text: `调查任务已消失：${child.id}` }
        continue
      }
      // B3：capped 边界补记严格核验目标子运行身份（仅已绑定的原运行或经自动重试显式换绑的运行可补记，绝不反填独立换代运行）
      const sameInvestigationRun = current.parentTaskId === sourceTaskId && current.investigation === true && !current.delegateDeliveredAt
        && (monitorId ? boundRunId === current.runId : true)
      if (this.isInvestigationSettled(current) && sameInvestigationRun) {
        if (exit === 'capped' && monitorId) {
          this.monitorManager.settleTarget(monitorId, current.status === 'done' ? 'succeeded' : 'failed', current.runId)
        }
        results[index] = receiptFromSettled(current)
        continue
      }
      // 走到这里只会是触顶（子单仍在运行，或 failed 后还在自动重试退避里）：子单未被取消，结果由 followUp 的迟到调查回灌整篇送达
      results[index] = {
        kind: 'pending',
        childId: child.id,
        text: `等待已超过上限（${capLabel}），子单 ${child.id} 仍在运行、未被取消。`,
        ...(monitorId ? { monitorId } : {})
      }
    }
    return results
  }
  /** 调查子单是否已到终局：failed 但仍挂着自动重试（如 429 退避）的不算——与委派循环同一口径，
   *  否则会把「正在重试」报成失败，还会让重试成功后的报告被送达标记挡掉。 */
  private isInvestigationSettled(task: Task): boolean {
    return task.status === 'done' || task.status === 'cancelled'
      || (task.status === 'failed' && !this.hasPendingRetry(task.id))
  }

  /** 迟到调查回灌是否适用于本会话（办公室/会议会话的调查只在发言回合内有意义） */
  private supportsLateInvestigationDelivery(task: Task): boolean {
    return !task.parentTaskId && !isOfficeTask(task) && !task.council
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
    if (override?.model && override?.presetId) {
      const preset = this.getPresets?.().find((p) => p.id === override.presetId)
      return preset ? { name: preset.name, baseURL: preset.baseURL, apiKey: preset.apiKey, protocol: preset.protocol } : undefined
    }
    const me = (this.getTeam?.() ?? []).find((a) => a.id === agentId)
    const preset = me?.presetId ? this.getPresets?.().find((p) => p.id === me.presetId) : undefined
    return me?.model && preset ? { name: preset.name, baseURL: preset.baseURL, apiKey: preset.apiKey, protocol: preset.protocol } : undefined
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
        if (loc?.workspaceKey) this.taskWorkspaceKeys.set(taskId, loc.workspaceKey)
      } catch {}
    }
    try {
      const rules = await getActiveWorkspaceRules(sharedDir, trimmed)
      this.taskWorkspaceRules.set(taskId, rules)
    } catch {}
  }

  /** 探测领队任务的主工作区是否为大仓并缓存提示（仅主领队且未锁定 sparseDirs 时探测；失败/小仓清空） */
  private async refreshTaskLargeRepoHint(task: Task): Promise<void> {
    const workdir = (task.workdir ?? '').trim()
    if (!workdir || task.parentTaskId || task.council || task.consult || isOfficeTask(task) || task.worktree?.sparseDirs?.length) {
      this.taskLargeRepoHints.delete(task.id)
      return
    }
    try {
      const hint = await inspectLargeRepoHint(workdir)
      if (hint) this.taskLargeRepoHints.set(task.id, hint)
      else this.taskLargeRepoHints.delete(task.id)
    } catch {
      this.taskLargeRepoHints.delete(task.id)
    }
  }

  private readableParentTasks(task: Task) {
    if (!task.parentTaskId || task.parentTaskId === task.id || task.council || task.consult) return undefined
    const parent = this.store.get(task.parentTaskId)
    if (!parent || isOfficeTask(parent) || !parent.prompt.trim()) return undefined
    const visited = new Set([task.id, parent.id])
    let root = parent
    while (root.parentTaskId && !visited.has(root.parentTaskId)) {
      const ancestor = this.store.get(root.parentTaskId)
      if (!ancestor || isOfficeTask(ancestor) || !ancestor.prompt.trim()) break
      visited.add(ancestor.id)
      root = ancestor
    }
    return { parent, root, hasRootTask: root.id !== parent.id }
  }

  private familyNotePermission(task: Task): 'manage' | 'readonly' {
    return task.council || task.consult || isOfficeTask(task) || task.parentTaskId ? 'readonly' : 'manage'
  }

  /** 计算任务的 AgentDeck 平台认知上下文（角色、工作区契约、可派名单、咨询对象与协议通道） */
  private resolveHostContext(task: Task, backend: AgentBackend) {
    const team = this.getTeam?.() ?? []
    const me = team.find((a) => a.id === task.agentId)
    const isCouncil = !!task.council
    const isConsult = !!task.consult
    const office = !isCouncil && !isConsult && isOfficeTask(task)
    const isWorker = !!task.parentTaskId
    const isBorrowReadonly = task.borrow?.mode === 'readonly'
    const isInvestigation = !isCouncil && !isConsult && (task.investigation === true || (!!task.suppressIssue && !!task.parentTaskId))
    const workspaceKey = this.taskWorkspaceKeys.get(task.id) ?? deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
    const baseSubs = (isCouncil || isConsult || isBorrowReadonly)
      ? []
      : (me?.subordinates ?? [])
        .map((id) => team.find((a) => a.id === id))
        .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(me, a, workspaceKey))
    const canUseIssueBorrows = !!this.borrowService && !isWorker && !office && !isCouncil && !isConsult && !isBorrowReadonly && task.backend !== 'dsh'
    const issueMembers = canUseIssueBorrows
      ? this.borrowService!.listIssueMembers(this.resolveTaskFamilyMeta(task).familyId, me?.id)
      : []
    const subs = issueMembers.length > 0
      ? mergeIssueBorrowedSubordinates(baseSubs, team, issueMembers, { availableBackends: new Set(this.backends.keys()) })
      : baseSubs
    const extraSubs = subs.filter((s) => s.temporaryForIssue === true)
    const consultMode = resolveConsultMode({
      consultMode: this.opts().consultMode,
      consultEnabled: this.opts().consultEnabled
    })
    const consultLimit = Math.max(0, this.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK)
    const explicitConsultantsOnly = !!this.consultService
    const consultEnabled = !isCouncil && !isConsult && consultMode !== 'off' && (!explicitConsultantsOnly || consultLimit > 0)
    const peers = (me && consultEnabled && !office && !isWorker)
      ? resolveConsultTargets(me, team, { subs, explicitOnly: explicitConsultantsOnly })
      : []
    const isLeader = !isCouncil && !isConsult && !isBorrowReadonly && !office && !isInvestigation && task.backend !== 'dsh'
      && (subs.length > 0 || (!!task.agentId && (!me || (!!me.role && /队长|领队|captain|leader/i.test(me.role)))))
    const roleKind: HostRoleKind = isCouncil
      ? 'council'
      : isConsult
        ? 'consult'
        : office
        ? 'office'
        : (subs.length > 0 && !isInvestigation && !isBorrowReadonly && task.backend !== 'dsh')
          ? 'leader'
          : isWorker
            ? 'worker'
            : 'solo'
    const readOnlyWorkspace = Boolean(isCouncil || isConsult || isBorrowReadonly || me?.sharedWorkspace || isInvestigation)
    const workspaceKind: HostWorkspaceKind = !task.workdir?.trim()
      ? 'no-workspace'
      : readOnlyWorkspace
        ? 'shared-readonly'
        : task.worktree
          ? 'isolated-worktree'
          : task.unavailableReason?.includes('not a Git')
            ? 'non-git'
            : 'main-workspace'
    const framingAgent: AgentLike | undefined = isCouncil
      ? {
          id: task.council!.memberId,
          name: task.council!.memberName,
          backend: task.backend,
          systemPrompt: task.council!.rolePrompt,
          sharedWorkspace: true
        }
      : me
    const transport = this.resolveDelegationTransport(backend)
    const sysMode = this.resolveSystemPromptMode(backend)
    const canHandoff = !isCouncil && !isConsult && !isWorker && !office && !!task.issueId
    // 阶段接力显式收官只对接力后继棒暴露（首棒/委派子单/会议零噪音）
    const canConcludeRelay = canHandoff && !!task.continuesFrom
    const familyNotePermission = this.familyNotePermission(task)
    const parents = this.readableParentTasks(task)
    const maxRounds = this.opts().delegateMaxRounds ?? 6
    const maxTotalRounds = this.opts().delegateMaxTotalRounds ?? MAX_TOTAL_ROUNDS
    const maxDepth = this.opts().delegateMaxDepth ?? MAX_DEPTH
    const canConsult = !!(this.consultService || this.onConsult) && peers.length > 0
    const hasInvestigation = !!this.onInvestigate && subs.length > 0 && !isInvestigation
    const canConveneCouncil = !!this.innerCouncil && !isWorker && (roleKind === 'leader' || roleKind === 'solo') && task.backend !== 'dsh' && (this.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK) > 0
    const borrowable = (!!this.borrowService && !isWorker && !office && !isCouncil && !isConsult && (roleKind === 'leader' || roleKind === 'solo') && task.backend !== 'dsh')
      ? resolveBorrowableAgents(me, team, { workspaceKey, availableBackends: new Set(this.backends.keys()), issueMembers })
      : []
    const canBorrow = !!this.borrowService && !isWorker && !office && !isCouncil && !isConsult && (roleKind === 'leader' || roleKind === 'solo') && task.backend !== 'dsh' && this.opts().borrowEnabled !== false && (this.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK) > 0 && (borrowable.length > 0 || issueMembers.length > 0)
    const isCaptainSession = !isWorker && !isCouncil && !isConsult && !office && !isInvestigation && !isBorrowReadonly && task.backend !== 'dsh'
      && (subs.length > 0 || (!!me?.role && /队长|领队|captain|leader/i.test(me.role)))
    const activeRules = (this.taskWorkspaceRules.get(task.id) ?? []).filter((r) =>
      ruleMatchesRole(r.target, roleKind, { isCaptain: isCaptainSession })
    )
    return { me, framingAgent, team, isCouncil, isConsult, office, isWorker, isInvestigation, isLeader, roleKind, workspaceKind, readOnlyWorkspace, workspaceKey, consultEnabled, canConsult, hasInvestigation, explicitConsultantsOnly, canConveneCouncil, borrowable, issueMembers, canBorrow, activeRules, transport, sysMode, subs, extraSubs, peers, canHandoff, canConcludeRelay, familyNotePermission, parents, maxRounds, maxTotalRounds, maxDepth }
  }

  /**
   * 统一家族坐标：familyId（resolveFamilyId：沿 parentTaskId/continuesFrom 回溯 + 会议查表）
   * 与接力链坐标（当前棒次 stageIndex 从 1 计、链头 originTask、前序各棒标题时间正序）。
   */
  private resolveTaskFamilyMeta(task: Task): { familyId: string; stageIndex: number; originTask: Task | null; previousStages: string[] } {
    const byId = buildTaskLookup(this.store.list())
    const familyId = resolveFamilyId(task, byId, this.getMeetingsLookup?.())
    // 沿 continuesFrom 回溯接力链（防环）：chain 从直接前棒到链头
    const seen = new Set<string>([task.id])
    const chain: Task[] = []
    let cursor: Task | undefined = task
    while (cursor?.continuesFrom && !seen.has(cursor.continuesFrom)) {
      const prev = byId.get(cursor.continuesFrom)
      if (!prev) break
      seen.add(prev.id)
      chain.push(prev)
      cursor = prev
    }
    const originTask = chain.length ? chain[chain.length - 1] : null
    return {
      familyId,
      stageIndex: chain.length + 1,
      originTask,
      previousStages: [...chain].reverse().map((t) => t.title)
    }
  }

  /** 接力链坐标标签（家族备注作者元信息用；首棒无标签） */
  private stageLabelOf(task: Task): string | undefined {
    if (!task.continuesFrom) return undefined
    return `第 ${this.resolveTaskFamilyMeta(task).stageIndex} 棒`
  }

  /** 运行中家族备注热同步只读快照（不提前推进版本）：仅返回高于已见版本的 4000 字封顶增量块 */
  private peekFamilyNotesDelta(taskId: string): { version: number; deltaText: string } | null {
    const port = this.familyNotesPort
    const task = this.store.get(taskId)
    if (!port || !task) return null
    const snapshot = port.snapshot(this.resolveTaskFamilyMeta(task).familyId)
    if (snapshot.version <= (this.injectedFamilyNoteVersion.get(taskId) ?? -1)) return null
    const deltaText = capFamilyNotesDelta(buildFamilyNotesDeltaBlock(snapshot.notes, snapshot.version))
    return { version: snapshot.version, deltaText }
  }

  /** 仅在消息真实发送成功后推进该任务的家族备注已见版本（防发送失败吞掉未送达更新） */
  private commitFamilyNotesVersion(taskId: string, version: number): void {
    const prev = this.injectedFamilyNoteVersion.get(taskId) ?? -1
    if (version > prev) this.injectedFamilyNoteVersion.set(taskId, version)
  }

  /** 构造当前 Run 的防自动压缩状态锚点（供 consult/council/investigate 统一回灌管线复用） */
  private buildLiveTurnAnchor(taskId: string, activeReportSeqs?: number[]): string {
    const task = this.store.get(taskId)
    const liveBackend = task ? this.backends.get(task.backend) : undefined
    if (!task || !liveBackend) return ''
    const host = this.resolveHostContext(task, liveBackend)
    if (host.office) return ''
    return buildTurnAnchor({
      agentName: host.me?.name,
      roleLabel: host.me?.role || (host.roleKind === 'leader' ? '领队' : '独立执行者'),
      transport: host.transport,
      ...(host.roleKind === 'leader' ? {
        remainingRounds: Math.max(0, host.maxRounds - this.currentDelegateRounds(taskId)),
        subordinates: host.subs
      } : {}),
      ...(activeReportSeqs?.length ? { activeReportSeqs } : {})
    })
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

  private autoMergePorts(): AutoMergeHostPorts {
    return {
      store: this.store,
      pushTask: (id) => this.pushTask(id),
      note: (id, text, expected) => this.note(id, text, expected),
      releaseWorktreeSessions: (workdir) => this.releaseWorktreeSessions(workdir),
      recordIntegrationBarrier: ({ leaderTaskId, child, childRunId }) => {
        this.recordProtectedBarrier(leaderTaskId, child, 'integration_started', childRunId)
      }
    }
  }

  private getOrCreateMergeTracker(taskId: string, runId: string): RunBaseMergeTracker {
    const existing = this.runMergeTrackers.get(taskId)
    if (existing && existing.runId === runId) return existing
    const created = new RunBaseMergeTracker(taskId, runId)
    this.runMergeTrackers.set(taskId, created)
    return created
  }

  /** UI「一键重试合并到当前分支」入口（tasks:merge-to-base） */
  async mergeTaskToBase(taskId: string, options?: TaskMergeToBaseOptions): Promise<TaskMergeToBaseExtendedResult> {
    return mergeTaskIntegrationToBase(this.autoMergePorts(), taskId, options)
  }

  private buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined {
    const ctx = this.resolveHostContext(task, backend)
    if (ctx.sysMode !== 'native') return undefined
    return buildHostFraming({
      agent: ctx.framingAgent,
      team: ctx.team,
      roleKind: ctx.roleKind,
      workspaceKind: ctx.workspaceKind,
      readOnlyWorkspace: ctx.readOnlyWorkspace,
      transport: ctx.transport,
      canHandoff: ctx.canHandoff,
      canConcludeRelay: ctx.canConcludeRelay,
      canReadParentTask: !!ctx.parents,
      familyNotePermission: this.familyNotesPort ? ctx.familyNotePermission : 'none',
      maxRounds: ctx.maxRounds,
      workspaceKey: ctx.workspaceKey,
      consultEnabled: ctx.transport === 'mcp' ? ctx.canConsult : ctx.consultEnabled,
      hasInvestigation: ctx.hasInvestigation,
      explicitConsultantsOnly: ctx.explicitConsultantsOnly,
      hasWorkspaceMemory: !!this.getSharedDir && !!task.workdir.trim(),
      hasTeamEvolution: !!this.teamEvolution,
      hasAskUser: ctx.transport === 'mcp' && backend.supportsResume && (ctx.roleKind === 'leader' || ctx.roleKind === 'solo') && !task.parentTaskId && !isOfficeTask(task) && !task.council && !task.consult,
      hasInnerCouncil: ctx.canConveneCouncil,
      hasBorrow: ctx.canBorrow,
      ...(ctx.extraSubs.length ? { extraSubordinates: ctx.extraSubs } : {}),
      userRules: ctx.activeRules,
      includePersona: true,
      largeRepoHint: this.taskLargeRepoHints.get(task.id),
      autoMergeToBase: this.opts().autoMergeToBase === true,
      collabProtocol: this.resolveSessionCollabProtocol(task.id, 'reuse')
    })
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
    const expected = runCondition(claim)
    const sessionCollabProtocol = this.resolveSessionCollabProtocol(taskId, 'reuse')
    const getLiveContext = () => {
      const current = this.store.get(taskId)
      if (!current) return null
      return { task: current, host: this.resolveHostContext(current, backend), family: this.resolveTaskFamilyMeta(current) }
    }
    // 家族备注写工具落地：组装 FamilyNoteActor → FamilyNoteStore 条件写 + 协议动作留痕；
    // 成功即推进 injectedFamilyNoteVersion，防刚写完立刻给自己回灌增量
    const runFamilyNoteMutation = (op: 'add' | 'update' | 'remove', noteId: string | undefined, content: string | undefined): FamilyNoteMutationResult => {
      const port = this.familyNotesPort
      const live = getLiveContext()
      if (!port || !live) return { ok: false, code: 'io-failed', error: '当前任务未挂载家族临时备注端口' }
      const permission = live.host.familyNotePermission
      if (permission !== 'manage') {
        return { ok: false, code: 'forbidden', error: '当前角色对家族临时备注没有写权限（只读参考）' }
      }
      const stageLabel = this.stageLabelOf(live.task)
      const actor: FamilyNoteActor = {
        type: 'leader',
        name: live.host.framingAgent?.name?.trim() || '队长',
        ...(live.host.framingAgent?.id ? { agentId: live.host.framingAgent.id } : {}),
        taskId,
        ...(live.task.issueId ? { issueId: live.task.issueId } : {}),
        ...(stageLabel ? { stageLabel } : {})
      }
      const res = op === 'add'
        ? port.add(live.family.familyId, content ?? '', actor)
        : op === 'update'
          ? port.update(live.family.familyId, noteId ?? '', content ?? '', actor)
          : port.remove(live.family.familyId, noteId ?? '', actor)
      if (res.ok) {
        if (res.snapshot) this.injectedFamilyNoteVersion.set(taskId, res.snapshot.version)
        const savedContent = res.note?.content ?? content
        const preview = (savedContent ?? '').replace(/\s+/g, ' ').slice(0, 80)
        this.emitProtocolAction(
          taskId,
          {
            kind: 'family_note',
            op: op === 'remove' ? 'delete' : op,
            ...(res.note?.id ? { noteId: res.note.id } : (noteId ? { noteId } : {})),
            ...(savedContent ? { content: savedContent } : {}),
            authorName: actor.name
          },
          op === 'add'
            ? `📝 家族备注新增：${preview}`
            : op === 'update'
              ? `✏️ 家族备注更新：${preview}`
              : `🗑️ 家族备注删除（${noteId ?? res.note?.id ?? ''}）`,
          expected
        )
      }
      return res
    }
    return {
      taskId,
      runId: claim.runId,
      feedbackState: this.ensureRunFeedbackState(claim),
      isActive: () => this.isCurrentRun(claim),
      onActivity: () => {
        this.touchWatchdog(taskId)
        this.ensureRecoveryAdoptedForRun(taskId, claim)
      },
      describePendingAsyncWork: () => (this.delegateLedger.hasPendingSpawns(taskId) ? ['在途派单/追问'] : []),
      askUser: (req) => {
        if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已结束' }
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const state = this.ensureRunFeedbackState(claim)
        if (state.awaitingUserQuestion) return { ok: false, error: '当前回合已向用户展示选项栏，请勿重复提问' }
        const pendingReasons = this.describePendingAsyncWork(taskId, claim)
        if (pendingReasons.length > 0) {
          return { ok: false, error: `当前回合已有未完成的异步协作（${pendingReasons.join('、')}），不能同时向用户提问；请先结束回复等待结果回灌，再根据结果向用户提问。` }
        }
        const questionId = 'uq_' + randomBytes(6).toString('hex')
        const pendingQuestion = { questionId, status: 'pending' as const, ...req, createdAt: Date.now() }
        if (!this.store.updateIf(taskId, expected, { pendingQuestion })) return { ok: false, error: '当前运行已结束' }
        state.awaitingUserQuestion = true
        this.emitProtocolAction(taskId, { kind: 'ask_user', questionId, title: req.title, description: req.description, questions: req.questions.map(q => ({ question: q.question, options: q.options.map(o => o.label), multiSelect: q.multiSelect, allowCustom: q.allowCustom })) }, req.title || req.questions[0].question, expected)
        this.pushTask(taskId)
        const latestTask = this.store.get(taskId)
        if (latestTask) this.ports.notify?.(latestTask, '等待你的选择', req.title || req.questions[0].question)
        return { ok: true, questionId }
      },
      getInstructions: () => {
        const live = getLiveContext()
        if (!live) return ''
        // systemPromptMode='native' 后端已通过原生系统提示拿到完整 Host Framing 与人设，
        // MCP initialize.instructions 只留一句索引指针，避免双份注入浪费首轮输入 token。
        if (live.host.sysMode === 'native') {
          return 'AgentDeck MCP 协作工具通道：完整平台角色、人设与工作区契约已通过原生系统提示注入；上下文压缩后可调用 agentdeck_context 取回实时权威状态。'
        }
        return buildHostFraming({
          agent: live.host.framingAgent,
          team: live.host.team,
          roleKind: live.host.roleKind,
          workspaceKind: live.host.workspaceKind,
          readOnlyWorkspace: live.host.readOnlyWorkspace,
          transport: 'mcp',
          canHandoff: live.host.canHandoff,
          canConcludeRelay: live.host.canConcludeRelay,
          canReadParentTask: !!live.host.parents,
          familyNotePermission: this.familyNotesPort ? live.host.familyNotePermission : 'none',
          maxRounds: live.host.maxRounds,
          workspaceKey: live.host.workspaceKey,
          consultEnabled: live.host.canConsult,
          hasInvestigation: live.host.hasInvestigation,
          explicitConsultantsOnly: live.host.explicitConsultantsOnly,
          hasWorkspaceMemory: !!this.getSharedDir && !!live.task.workdir.trim(),
          hasTeamEvolution: !!this.teamEvolution,
          hasAskUser: live.host.transport === 'mcp' && backend.supportsResume && (live.host.roleKind === 'leader' || live.host.roleKind === 'solo') && !live.task.parentTaskId && !isOfficeTask(live.task) && !live.task.council && !live.task.consult,
          hasInnerCouncil: live.host.canConveneCouncil,
          hasBorrow: live.host.canBorrow,
          ...(live.host.extraSubs.length ? { extraSubordinates: live.host.extraSubs } : {}),
          userRules: live.host.activeRules,
          includePersona: true,
          largeRepoHint: this.taskLargeRepoHints.get(taskId),
          autoMergeToBase: this.opts().autoMergeToBase === true,
          collabProtocol: sessionCollabProtocol
        })
      },
      getContextSnapshot: () => {
        const live = getLiveContext()
        if (!live) {
          return {
            taskId,
            title: '',
            roleKind: 'solo',
            workspaceKind: 'no-workspace',
            workdir: '',
            subordinates: [],
            consultPeers: [],
            remainingRounds: 0,
            currentDepth: 0,
            maxDepth: MAX_DEPTH,
            spawnsSuspended: true,
            canConsult: false,
            canInvestigate: false,
            hasInvestigateTool: false,
            canHandoff: false,
            canConcludeRelay: false,
            familyNotePermission: 'none',
            collabProtocol: sessionCollabProtocol
          }
        }
        const { task: current, host, family } = live
        const stageLabel = this.stageLabelOf(current)
        const delegationBudget = this.resolveDelegationBudget(taskId, claim.runId, host, current)
        const meetingTurn = this.activeMeetingTurns.get(taskId) === true
        const investigateAllowed = !host.office || meetingTurn
        const councilLimit = Math.max(0, this.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK)
        const councilMaxMembers = clampMaxCouncilMembers(this.opts().maxCouncilMembers)
        const borrowLimit = Math.max(0, this.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK)
        const borrowUsed = this.borrowService ? this.borrowService.usedCountForParent(taskId) : 0
        const consultLimit = Math.max(0, this.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK)
        const consultUsed = this.consultService ? this.consultService.usedRoundsForParent(taskId) : 0
        const activeConsults = this.consultService ? this.consultService.listActiveForParent(taskId) : undefined
        const councilUsed = (host.roleKind === 'leader' || host.roleKind === 'solo') && this.innerCouncil
          ? this.innerCouncil.list(taskId).length
          : 0
        return {
          taskId,
          title: current.title,
          roleKind: host.roleKind,
          ...(host.framingAgent ? {
            agent: {
              id: host.framingAgent.id,
              name: host.framingAgent.name,
              backend: host.framingAgent.backend,
              ...(host.framingAgent.role ? { role: host.framingAgent.role } : {}),
              ...(host.framingAgent.systemPrompt ? { systemPrompt: host.framingAgent.systemPrompt } : {})
            }
          } : {}),
          workspaceKind: host.workspaceKind,
          readOnlyWorkspace: host.readOnlyWorkspace,
          workdir: current.workdir,
          subordinates: host.subs,
          consultPeers: host.peers,
          remainingRounds: delegationBudget.remainingRounds,
          currentDepth: delegationBudget.depth,
          maxDepth: delegationBudget.maxDepth,
          spawnsSuspended: delegationBudget.spawnsSuspended,
          canConsult: host.canConsult,
          ...(this.consultService ? {
            activeConsults,
            consultBudget: { used: consultUsed, limit: consultLimit, remaining: Math.max(0, consultLimit - consultUsed) }
          } : {}),
          canInvestigate: host.hasInvestigation && investigateAllowed,
          hasInvestigateTool: host.hasInvestigation,
          canAskUser: host.transport === 'mcp' && backend.supportsResume && (host.roleKind === 'leader' || host.roleKind === 'solo') && !current.parentTaskId && !isOfficeTask(current) && !current.council && !current.consult,
          canHandoff: host.canHandoff,
          canConcludeRelay: host.canConcludeRelay,
          canReadParentTask: !!host.parents,
          ...(host.parents ? { parentTask: {
            taskId: host.parents.parent.id,
            title: host.parents.parent.title,
            totalChars: host.parents.parent.prompt.length,
            hasRootTask: host.parents.hasRootTask
          } } : {}),
          familyNotePermission: this.familyNotesPort ? host.familyNotePermission : 'none',
          familyId: family.familyId,
          ...(stageLabel ? { stageLabel } : {}),
          canConveneCouncil: host.canConveneCouncil,
          collabProtocol: sessionCollabProtocol,
          ...(host.roleKind === 'leader' ? {
            followableChildren: this.store.list()
              .filter((c) => c.parentTaskId === taskId && effectiveDelegateOwner(c) === claim.runId && !c.suppressIssue && !c.investigation)
              .map((c) => {
                const gate = this.childFollowUpGate(c)
                const agent = host.team.find((a) => a.id === c.agentId)
                return {
                  childTaskId: c.id,
                  worker: agent?.name ?? c.agentId ?? c.backend,
                  backend: c.backend,
                  title: c.title,
                  status: c.status,
                  sharedWorkspace: agent?.sharedWorkspace === true,
                  canFollowUp: gate.ok,
                  ...(gate.reason ? { reason: gate.reason } : {})
                }
              })
          } : {}),
          ...(this.taskLargeRepoHints.get(taskId) ? { largeRepoHint: this.taskLargeRepoHints.get(taskId) } : {}),
          ...(host.activeRules.length ? {
            userRules: host.activeRules.map((r) => ({
              id: r.id,
              scope: r.scope,
              title: r.title,
              content: r.content
            }))
          } : {}),
          ...((host.roleKind === 'leader' || host.roleKind === 'solo') && this.innerCouncil ? {
            innerCouncilBudget: {
              used: councilUsed,
              limit: councilLimit,
              remaining: Math.max(0, councilLimit - councilUsed)
            },
            innerCouncilMaxMembers: councilMaxMembers
          } : {}),
          ...((host.roleKind === 'leader' || host.roleKind === 'solo') && this.borrowService ? {
            canBorrow: host.canBorrow,
            borrowBudget: {
              used: borrowUsed,
              limit: borrowLimit,
              remaining: Math.max(0, borrowLimit - borrowUsed)
            },
            borrowableAgents: host.borrowable.map((b) => ({
              name: b.agent.name,
              backend: b.agent.backend,
              ...(b.agent.model ? { model: b.agent.model } : {}),
              ...(b.agent.role ? { role: b.agent.role } : {}),
              sharedWorkspace: b.agent.sharedWorkspace === true,
              ...(b.agent.note ? { note: b.agent.note } : {}),
              ...(b.alreadyConsultant ? { alreadyConsultant: true } : {}),
              ...(b.alreadyBorrowedMode ? { alreadyBorrowedMode: b.alreadyBorrowedMode } : {})
            }))
          } : {})
        }
      },
      readParentTask: ({ scope = 'parent', ...page }) => {
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const current = this.store.get(taskId)
        const parents = current && this.readableParentTasks(current)
        if (!parents) return { ok: false, error: '没有可读取的上级任务原文。' }
        const target = scope === 'root' ? parents.root : parents.parent
        if (!target.prompt.trim()) return { ok: false, error: '所选上级任务原文为空。' }
        return {
          ok: true, scope, parentTaskId: target.id, title: target.title, hasRootTask: parents.hasRootTask,
          ...readTextPage(target.prompt, page)
        }
      },
      dispatchWorker: async (call) => {
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        // 建单（worktree 建树 + 领队基线回放）耗时与大仓规模成正比，冷建树可达数分钟：工具调用同步
        // 等它必撞 MCP 客户端超时——领队误判失败收场，子单建出来时领队已不归属而被撤销。故建单照常
        // 启动并登记为在途（回合末收编会等它），但只等一个快答窗口：超窗先回「已受理·建单中」。
        const mutexKey = computeSpawnMutexKey(taskId, call, claim.runId)
        const settled: Promise<{ child: Task; worker: string; deduplicated: boolean } | null> = this.spawnDelegateChild(taskId, call, claim.runId)
          .catch((error): Task | null => {
            // 建单通道异常具名拒单：快答窗口内由工具结果原样带回，超窗后由回合末回灌；
            // P-2 #7：携带发起时的 runId 与原执行身份，失权即丢弃不污染新 Run；
            // §5.5.0 21b：recordDelegateRejection 隔离异常，防止 .catch 自身二次抛出未捕获拒绝。
            const msg = error instanceof Error ? error.message : String(error)
            const originRunId = claim.runId
            const originIdentity = runIdentity(claim)
            try {
              if (!this.isCurrentRun(claim)) {
                this.note(taskId, `⚠ 丢弃已失权运行（${originRunId}）迟到的建单异常拒单（to="${call.to}"：${msg}）`, originIdentity)
                return null
              }
              this.recordDelegateRejection(
                taskId,
                `to="${call.to}"：建单异常（${msg}），本单未执行`,
                { to: call.to, prompt: call.prompt },
                { runId: originRunId, expected }
              )
            } catch (rejectErr) {
              console.warn('[TaskRunner] Failed to record delegate rejection after spawn error', taskId, rejectErr)
            }
            return null
          })
          .then((child) => {
            if (!child) return null
            const snap = this.childSpawner.peekAcceptSnapshot(mutexKey)
            return this.registerExternalSpawn(taskId, call, child, expected, {
              alreadyDeliveredAdopted: snap?.adopted === true && snap?.alreadyDelivered === true
            })
          })
        this.delegateLedger.trackPendingExternalSpawn(taskId, settled)
        const spawned = await raceDispatchAck(settled, undefined, {
          manager: this.monitorManager,
          identity: { taskId, runId: claim.runId },
          targetId: `dispatch:${call.to}`
        })
        const snap = this.childSpawner.peekAcceptSnapshot(mutexKey)
        if (spawned === undefined) {
          this.note(taskId, `⚡ 已受理：${call.to} ← ${call.prompt.slice(0, 50).replace(/\n/g, ' ')}${call.prompt.length > 50 ? '…' : ''}（隔离工作树建立中，大仓可能需要数分钟；建单后自动入队，结果照常回灌）`, expected)
          return {
            ok: true,
            pending: true,
            worker: call.to,
            status: 'preparing',
            isolatedWorktree: true,
            ...(snap?.dispatchId ? { dispatchId: snap.dispatchId } : {}),
            ...(snap?.adopted ? { adopted: true as const } : {}),
            ...(snap?.warnings?.length ? { warnings: snap.warnings } : {})
          }
        }
        if (spawned) {
          const resolvedDispatchId = snap?.dispatchId ?? (spawned.child.dispatchId?.trim() || undefined)
          const dedup = Boolean(spawned.deduplicated || snap?.deduplicated)
          return {
            ok: true,
            childId: spawned.child.id,
            worker: spawned.worker,
            status: spawned.child.status,
            isolatedWorktree: !!spawned.child.worktree,
            ...(dedup ? { deduplicated: true } : {}),
            ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}),
            ...(snap?.adopted ? { adopted: true as const } : {}),
            ...(snap?.warnings?.length ? { warnings: snap.warnings } : {})
          }
        }
        const key = `${call.to}\n${call.prompt}`
        const consumed = this.delegateLedger.consumeDelegateRejectionByKey(taskId, claim.runId, key)
        return { ok: false, error: consumed ?? '派单被护栏拒绝（未建单）' }
      },
      followupWorker: async (call) => {
        if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效，追问未受理' }
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const leaderTask = this.store.get(taskId)
        if (!leaderTask) return { ok: false, error: '当前任务不存在，追问未受理' }
        // 剩余轮数预算与暂停态（兼查全链总轮数闸）：与 getContextSnapshot 共用 resolveDelegationBudget 同一事实源
        const live = getLiveContext()
        const delegationBudget = live ? this.resolveDelegationBudget(taskId, claim.runId, live.host, live.task) : null
        if (delegationBudget ? delegationBudget.spawnsSuspended : this.delegateLedger.isSpawnsSuspended(taskId)) {
          return { ok: false, error: '委派已进入收尾阶段，不再受理追问' }
        }
        if (delegationBudget && (delegationBudget.depth >= delegationBudget.maxDepth || delegationBudget.remainingRounds <= 0)) {
          return { ok: false, error: '委派轮数预算已耗尽，不再受理追问；请直接完成或输出最终总结' }
        }
        const child = this.store.get(call.childTaskId)
        if (!child || child.parentTaskId !== taskId || effectiveDelegateOwner(child) !== claim.runId || child.suppressIssue || child.investigation) {
          return { ok: false, error: `子单 ${call.childTaskId} 不属于本次运行的派发（或已废弃/归属已变化），不能追问` }
        }
        const team = this.getTeam?.() ?? []
        const workerAgent = team.find((a) => a.id === child.agentId)
        const workerName = workerAgent?.name ?? child.agentId ?? child.backend
        const sharesLeaderWorkspace = workerAgent?.sharedWorkspace === true && !!leaderTask.workdir && !!child.workdir
          && sameWorktreePath(child.workdir, leaderTask.workdir)
        const isolated = !!child.worktree && !sharesLeaderWorkspace
        // 同回合幂等去重与同单并发互斥先于状态闸：首条追问已受理时子单必然回到 running，
        // 第二条相同指令若先过状态闸会被「尚未终态」误拒——在途追问必须命中去重回重用，
        // 不同指令则被 followUpChildIds 互斥锁同步拒绝。
        const reserve = this.delegateLedger.tryReserveFollowUp(taskId, child.id, call.prompt)
        if (reserve.status === 'deduplicated') {
          return { ok: true, childId: child.id, worker: workerName, status: child.status, isolatedWorktree: isolated, deduplicated: true }
        }
        if (reserve.status === 'conflict') {
          return { ok: false, error: '同一子单本回合已发起另一条追问且尚未回灌（同单追问并发互斥）：请合并为一条追问，或等本轮结果回灌后再追问。' }
        }
        const key = reserve.key
        const release = () => this.delegateLedger.releaseFollowUpReservation(taskId, child.id, key)
        // 预约后再核最新状态：预约与闸之间零 await，但首条追问刚把子单带回 running 的窗口
        // 会被状态闸拦下（不对在途子单重复追问）；拦截即释放预约，不留死锁占位。
        const childNow = this.store.get(child.id)
        if (!childNow) {
          release()
          return { ok: false, error: '该子单当前不可追问：子单已不存在' }
        }
        const gate = this.childFollowUpGate(childNow)
        if (!gate.ok) {
          release()
          return { ok: false, error: `该子单当前不可追问：${gate.reason}` }
        }
        const expectedChild: TaskExpectation = {
          status: childNow.status, runId: childNow.runId, executionOwner: childNow.executionOwner,
          attempt: childNow.attempt, startedAt: childNow.startedAt, phaseIndex: childNow.phaseIndex,
          workdir: childNow.workdir, workVersion: childNow.workVersion,
          delegateOwnerRunId: claim.runId
        }
        const followupRejectKey = `${workerName}\n${call.prompt}`
        // 异步启动（重开工作树 + followUp）：与 dispatchWorker 同款快答窗口，防大仓检出撞 MCP 超时
        const started: Promise<
          | { ok: true; childId: string; worker: string; status: string; isolatedWorktree: boolean; reusedSamePath?: boolean }
          | { ok: false; error: string }
        > = (async () => {
          let preFollowUpSha = ''
          let reopened: { path: string; metadata: Task['worktree']; reusedSamePath: boolean; monitorId?: string } | null = null
          if (isolated && childNow.worktree) {
            const worktree = childNow.worktree
            const repoDir = worktree.repoDir || leaderTask.workdir
            const branch = worktree.branch
            if (!repoDir || !branch) {
              release()
              return { ok: false, error: '子单工作树缺少仓库或分支元数据，无法重开工作树追问' }
            }
            preFollowUpSha = await branchHead(repoDir, branch)
            if (!this.isCurrentRun(claim)) {
              release()
              return { ok: false, error: '当前运行已失效，追问未受理' }
            }
            if (!preFollowUpSha) {
              release()
              return { ok: false, error: `子单工作分支 ${branch} 已不存在或无法定位，无法在原分支追问（可改派新单）` }
            }
            const operation = this.store.claimGitOperation([{ id: child.id, expected: expectedChild }])
            if (!operation) {
              release()
              return { ok: false, error: '子单状态已变化（正被其他 Git 操作占用），追问未受理' }
            }
            type ReopenedTree = Extract<Awaited<ReturnType<typeof reopenWorktreeForBranch>>, { ok: true }>
            let tree: ReopenedTree | null = null
            try {
              // requireSamePath 取**子单自己的后端**语义（resume 是否强绑定原 cwd），不是领队后端
              const childBackend = this.backends.get(childNow.backend)
              const r = await reopenWorktreeForBranch(repoDir, worktree.path, branch, worktree.baseSha, child.id, {
                sparseDirs: worktree.sparseDirs,
                replay: worktree.replay,
                requireSamePath: childBackend?.resumeRequiresSameCwd === true,
                monitor: {
                  manager: this.monitorManager,
                  identity: { taskId, runId: claim.runId },
                  targetId: `reopen:${child.id}`,
                  targetLabel: `追问重开工作树 · ${workerName}`,
                  isCallerActive: () => this.isCurrentRun(claim),
                  onMonitorEvent: (event, meta?: WorktreeBuildMonitorEventMeta) => {
                    const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
                    this.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? runIdentity(claim) : expected)
                  }
                }
              })
              if (!r.ok) {
                release()
                return { ok: false, error: r.reason }
              }
              tree = r
            } finally {
              this.store.releaseGitOperation(operation)
            }
            const auditReopenReclaim = async (cause: 'user-stop' | 'caller-inactive' | 'persist-failed', label: string) => {
              let reason = ''
              let rec: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
              try {
                rec = await reclaimWorktree(tree.path, {
                  repool: true,
                  expectedOwnerTaskId: child.id,
                  ...(tree.metadata.generationId ? { expectedGenerationId: tree.metadata.generationId } : {})
                })
                if (!rec.ok) reason = `回收结果 ${rec.status}：${rec.reason ?? '未知原因'}`
              } catch (error) {
                reason = `回收异常：${error instanceof Error ? error.message : String(error)}`
              }
              const ownership = reason && /owner|generation|pointer|not owned|mismatch/i.test(reason) ? 'foreign' as const : 'owned' as const
              const residue = rec?.residue?.length ? rec.residue : (reason ? [`目录 ${tree.path}`] : [])
              emitWorktreeCleanupVerificationEvent({
                manager: this.monitorManager,
                onMonitorEvent: (event) => this.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
                sourceMonitorId: tree.monitorId,
                targetId: `reopen:${child.id}`,
                targetLabel: `追问重开工作树 · ${workerName}`,
                runId: claim.runId,
                cause,
                report: {
                  cleaned: !reason,
                  ownership,
                  residue,
                  summary: !reason
                    ? `${label}，已核验归属并回收重开工作树（子分支保留），无残留`
                    : `${label}，重开工作树回收存在残留（${reason}），现场保留`
                }
              })
            }
            if (!this.isCurrentRun(claim)) {
              const cause = this.store.get(taskId)?.status === 'cancelled' ? 'user-stop' as const : 'caller-inactive' as const
              await auditReopenReclaim(cause, '追问重开后当前运行已失效')
              release()
              return { ok: false, error: '当前运行已失效，追问未受理' }
            }
            // M1 拆两步（与续链基线切换同规）：operation 释放后零 await 立即落盘——
            // operation 持有期内 store 禁止 workVersion 变化，而改 workdir 必然触发
            // 自动 bump，落盘只能放在释放之后；失败则回滚刚重开的树（绝不删子分支）。
            const persisted = this.store.updateIf(child.id, expectedChild, {
              workdir: tree.path,
              worktree: tree.metadata
            })
            if (!persisted) {
              await auditReopenReclaim('persist-failed', '追问重开后子单状态已变化未落盘')
              release()
              return { ok: false, error: '子单状态已变化，追问未受理（重开的工作树已归池回收，子分支保留）' }
            }
            reopened = { path: tree.path, metadata: tree.metadata, reusedSamePath: tree.reusedSamePath, monitorId: tree.monitorId }
            this.note(taskId, tree.reusedSamePath
              ? `追问重开工作树：原路径${tree.pooled ? '从复用池秒级检回' : '就地复用'}（${workerName}，检出 ${branch}）`
              : `追问另开备用工作树检出原分支 ${branch}（原路径不可用；${workerName}）`, expected)
          }
          const followUpText = buildChildFollowUpPrompt(call.prompt, { sharedWorkspace: sharesLeaderWorkspace })
          // 按领队侧已落盘的同子单 followup 协议动作计数（不数子单 user 事件，避免自动重试拉偏轮次号）
          const priorFollowUps = this.store.readEvents(taskId)
            .map((e) => extractProtocolAction(e))
            .filter((a) => a?.kind === 'followup' && a.childId === child.id).length
          const followUpTurn = priorFollowUps + 2
          const fu = await this.followUp(child.id, followUpText, {
            wait: false,
            skipTriage: !!call.thinking,
            ...(call.thinking ? { thinking: call.thinking, thinkingSource: 'leader' as const, thinkingReason: call.reason || '领队追问指定' } : {})
          })
          if (!fu.ok || !this.isCurrentRun(claim)) {
            // 启动失败/领队归属失效：若子单已启动则先 cancel 停掉再归池回滚隔离树（绝不在运行中抽走工作树、绝不删子分支），释放预约
            if (fu.ok) {
              await this.cancel(child.id).catch(() => {})
            }
            if (reopened) {
              const cause = !fu.ok
                ? 'followup-failed' as const
                : this.store.get(taskId)?.status === 'cancelled'
                  ? 'user-stop' as const
                  : 'caller-inactive' as const
              const label = !fu.ok
                ? `追问启动失败（${fu.error ?? '未知原因'}）`
                : cause === 'user-stop'
                  ? '追问启动后领队已取消'
                  : '追问启动后当前运行已失效'
              let reason = ''
              let rec: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
              try {
                rec = await reclaimWorktree(reopened.path, {
                  repool: true,
                  expectedOwnerTaskId: child.id,
                  beforeReclaim: (w) => this.releaseWorktreeSessions(w),
                  ...(reopened.metadata?.generationId ? { expectedGenerationId: reopened.metadata.generationId } : {})
                })
                if (!rec.ok) reason = `回收结果 ${rec.status}：${rec.reason ?? '未知原因'}`
              } catch (error) {
                reason = `回收异常：${error instanceof Error ? error.message : String(error)}`
              }
              const ownership = reason && /owner|generation|pointer|not owned|mismatch/i.test(reason) ? 'foreign' as const : 'owned' as const
              const residue = rec?.residue?.length ? rec.residue : (reason ? [`目录 ${reopened.path}`] : [])
              emitWorktreeCleanupVerificationEvent({
                manager: this.monitorManager,
                onMonitorEvent: (event) => this.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
                sourceMonitorId: reopened.monitorId,
                targetId: `reopen:${child.id}`,
                targetLabel: `追问重开工作树 · ${workerName}`,
                runId: claim.runId,
                cause,
                report: {
                  cleaned: !reason,
                  ownership,
                  residue,
                  summary: !reason
                    ? `${label}，已核验归属并回收重开工作树（子分支保留），无残留`
                    : `${label}，重开工作树回收存在残留（${reason}），现场保留`
                }
              })
            }
            release()
            return !fu.ok
              ? { ok: false, error: `追问启动失败：${fu.error ?? '未知原因'}` }
              : { ok: false, error: '当前运行已失效，追问结果不再回灌本回合' }
          }
          const enrichedCall: DelegateCall = {
            to: workerName,
            prompt: call.prompt,
            ...(call.reason ? { reason: call.reason } : {}),
            ...(call.summary ? { summary: true } : {}),
            ...(call.thinking ? { thinking: call.thinking } : {}),
            ...(call.invalidThinking ? { invalidThinking: call.invalidThinking } : {}),
            followUpChildId: child.id,
            ...(preFollowUpSha ? { preFollowUpSha } : {}),
            followUpTurn
          }
          this.delegateLedger.recordExternalFollowUp(taskId, enrichedCall, child.id, key)
          this.emitProtocolAction(
            taskId,
            {
              kind: 'followup',
              to: workerName,
              childId: child.id,
              ...(call.reason ? { reason: call.reason } : {}),
              prompt: call.prompt,
              ...(call.thinking ? { thinking: call.thinking } : {}),
              ...(isolated ? { isolatedWorktree: true } : {})
            },
            `🔁 追问 → ${workerName}（第 ${followUpTurn} 轮）${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
            expected
          )
          const latestChild = this.store.get(child.id)
          return {
            ok: true,
            childId: child.id,
            worker: workerName,
            status: latestChild?.status ?? 'running',
            isolatedWorktree: isolated,
            ...(reopened?.reusedSamePath ? { reusedSamePath: true } : {})
          }
        })()
        const guarded = started
          .then((result) => {
            if (!result.ok && this.isCurrentRun(claim)) {
              this.recordDelegateRejection(
                taskId,
                `追问子单 ${child.id}（${workerName}）未执行：${result.error}`,
                { to: workerName, prompt: call.prompt },
                { runId: claim.runId, expected }
              )
            }
            return result
          })
          .catch((error): { ok: false; error: string } => {
            const msg = error instanceof Error ? error.message : String(error)
            const err = `追问启动异常：${msg}`
            const originRunId = claim.runId
            const originIdentity = runIdentity(claim)
            if (!this.isCurrentRun(claim)) {
              try {
                this.note(taskId, `⚠ 丢弃已失权运行（${originRunId}）迟到的追问异常拒单（${child.id}：${msg}）`, originIdentity)
              } catch {}
              return { ok: false, error: err }
            }
            this.delegateLedger.releaseFollowUpReservation(taskId, child.id, key)
            this.note(taskId, `⚠ 追问启动异常（${msg}），预约已释放`, expected)
            try {
              this.recordDelegateRejection(
                taskId,
                `追问子单 ${child.id}（${workerName}）未执行：${err}`,
                { to: workerName, prompt: call.prompt },
                { runId: originRunId, expected }
              )
            } catch (rejectErr) {
              console.warn('[TaskRunner] Failed to record follow-up delegate rejection after error', taskId, rejectErr)
            }
            return { ok: false, error: err }
          })
        this.delegateLedger.trackPendingExternalSpawn(taskId, guarded)
        const ack = await raceDispatchAck(guarded, undefined, {
          manager: this.monitorManager,
          identity: { taskId, runId: claim.runId },
          targetId: `followup:${child.id}`
        })
        if (ack === undefined) {
          this.note(taskId, `⚡ 已受理追问：${workerName} ← ${call.prompt.slice(0, 50).replace(/\n/g, ' ')}${call.prompt.length > 50 ? '…' : ''}（工作树重开中，稍后自动在原单会话续聊）`, expected)
          return { ok: true, pending: true, childId: child.id, worker: workerName, status: 'preparing', isolatedWorktree: isolated }
        }
        if (!ack.ok) {
          this.delegateLedger.consumeDelegateRejectionByKey(taskId, claim.runId, followupRejectKey)
        }
        return ack
      },
      submitReview: async ({ childId, seq, verdict, note, expected: rawChildExpected }) => {
        if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const child = this.store.get(childId)
        if (!child || child.status !== 'done') return { ok: false, error: `子单 #${seq} 当前状态不可审核` }
        const childOwner = effectiveDelegateOwner(child)
        if (childOwner && childOwner !== claim.runId) {
          return { ok: false, error: `子单 #${seq} 的归属已转移给其他运行，当前运行无权审核` }
        }
        const childExpected: TaskExpectation | undefined = rawChildExpected
          ? (childOwner ? { ...rawChildExpected, delegateOwnerRunId: claim.runId } : rawChildExpected)
          : (childOwner ? { delegateOwnerRunId: claim.runId } : undefined)
        if (childExpected && !this.store.matches(childId, childExpected)) {
          return { ok: false, error: `子单 #${seq} 在报告发出后已进入新运行或归属已变化，禁止把基于旧报告的审核结论写入新版子单` }
        }
        const alreadyMergedBranch = child.worktree?.mergedIntoBranch
          || (this.runMergeTrackers.get(taskId)?.mergedChildIds.has(childId) ? this.runMergeTrackers.get(taskId)?.baseBranch : undefined)
        if (verdict === 'fail' && alreadyMergedBranch) {
          return {
            ok: false,
            error: `子单 #${seq} 改动已合入 ${alreadyMergedBranch}，无法再改判为 fail 排除合入；如需修正请改派新单或直接修复提交`
          }
        }
        // P-2 正向恢复屏障：在应用审核裁决之前写入 review_started（失败打污点、绝不阻断审核）
        const expectedChildRunId = typeof rawChildExpected?.runId === 'string' && rawChildExpected.runId.trim()
          ? rawChildExpected.runId.trim()
          : child.runId
        this.recordProtectedBarrier(taskId, child, 'review_started', expectedChildRunId)
        this.applyChildReview(childId, verdict, note, childExpected)
        this.emitProtocolAction(
          taskId,
          {
            kind: 'review',
            of: `#${seq}`,
            verdict,
            ...(note ? { note } : {}),
            childId
          },
          `单 #${seq} 审核${verdict === 'pass' ? '通过' : '退回'}${note ? `：${note}` : ''}`,
          expected
        )
        let workerReview: { total: number; failed: number; highFailureAlert: boolean } | undefined
        if (verdict === 'fail' && this.teamEvolution && child.agentId) {
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (leaderId) {
            const reviews = this.teamEvolution.getReviews(leaderId, child.agentId, live.host.workspaceKey || undefined)
            const matched = reviews.ok ? reviews.workers?.find((w) => w.id === child.agentId) : undefined
            if (matched) {
              workerReview = {
                total: matched.summary.total,
                failed: matched.summary.failed,
                highFailureAlert: matched.summary.highFailureAlert
              }
            }
          }
        }
        let merge: ReviewMergeOutcome | undefined
        if (verdict === 'pass' && this.opts().autoMergeToBase === true) {
          if (childExpected && !this.store.matches(childId, childExpected)) {
            return { ok: false, error: `子单 #${seq} 在审核合入前已进入新运行或归属已变化，取消自动合入` }
          }
          // P-2 正向恢复屏障：在即时合入之前写入 integration_started（共享合入函数内亦双保险覆盖）
          this.recordProtectedBarrier(taskId, this.store.get(childId) ?? child, 'integration_started', expectedChildRunId)
          const tracker = this.getOrCreateMergeTracker(taskId, claim.runId)
          merge = await mergeChildToBase(this.autoMergePorts(), tracker, {
            leaderTaskId: taskId,
            childId,
            seq,
            expectedLeader: expected,
            ...(childExpected ? { expectedChild: childExpected } : {}),
            trigger: 'review_pass',
            isActive: () => this.isCurrentRun(claim)
          })
        }
        return { ok: true, ...(workerReview ? { workerReview } : {}), ...(merge ? { merge } : {}) }
      },
      matchesChildVersion: (childId, childExpected) => this.store.matches(childId, childExpected),
      resolveReportCopyHint: (req) => this.resolveTaskReportCopyHint(taskId, req),
      recordRound: (roundNote) => {
        if (!this.isCurrentRun(claim)) return
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const outcome: 'action' | 'no_action' | 'failed' =
          roundNote.outcome === 'action' || roundNote.outcome === 'no_action' || roundNote.outcome === 'failed'
            ? roundNote.outcome
            : 'action'
        const validDecision = isDispatchDecision(roundNote.dispatchDecision) ? roundNote.dispatchDecision : undefined
        const cleanDispatchReason = validDecision && typeof roundNote.dispatchReason === 'string'
          ? clampDispatchText(roundNote.dispatchReason, DISPATCH_DECISION_REASON_MAX_CHARS)
          : ''
        if (validDecision) {
          const current = this.store.get(taskId)
          if (current && !this.isDispatchIdentityExempt(current)) {
            const spanId = current.requestSpanId?.trim()
            if (spanId) {
              const leaderCapable = this.isLeaderCapable(current, backend)
              this.mutateDispatchLedgerBestEffort(
                taskId,
                spanId,
                (ledger, latestTask) => {
                  const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
                    runId: claim.runId,
                    leaderCapable,
                    exempt: false
                  })
                  return recordDispatchDecision(base, {
                    requestSpanId: spanId,
                    value: validDecision,
                    ...(cleanDispatchReason ? { reason: cleanDispatchReason } : {}),
                    at: Date.now(),
                    runId: claim.runId
                  })
                },
                { leaderCapable, exempt: false, runId: claim.runId }
              )
            }
          }
        }
        this.emitProtocolAction(
          taskId,
          {
            kind: 'round',
            outcome,
            ...(roundNote.reason ? { reason: roundNote.reason } : {}),
            ...(validDecision ? { dispatchDecision: validDecision } : {}),
            ...(cleanDispatchReason ? { dispatchReason: cleanDispatchReason } : {})
          },
          `领队评估：${roundNote.outcome}${roundNote.reason ? ' — ' + roundNote.reason : ''}`,
          expected
        )
      },
      recordDispatchFact: (fact) => {
        if (!this.isCurrentRun(claim)) return
        if (fact.kind !== 'dispatch_rejected') return
        const current = this.store.get(taskId)
        if (!current || this.isDispatchIdentityExempt(current)) return
        const spanId = current.requestSpanId?.trim()
        if (!spanId) return
        const leaderCapable = this.isLeaderCapable(current, backend)
        const at = typeof fact.at === 'number' && Number.isFinite(fact.at) && fact.at >= 0 ? fact.at : Date.now()
        this.mutateDispatchLedgerBestEffort(
          taskId,
          spanId,
          (ledger, latestTask) => {
            const base = this.ensureSpanProjectionIfCurrent(ledger, latestTask, spanId, {
              runId: claim.runId,
              leaderCapable,
              exempt: false
            })
            return recordDispatchRejection(base, {
              requestSpanId: spanId,
              code: fact.code,
              ...(fact.reason ? { reason: fact.reason } : {}),
              at
            })
          },
          { leaderCapable, exempt: false, runId: claim.runId }
        )
      },
      validateHandoff: (call) => {
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        const current = this.store.get(taskId)
        if (!current || current.parentTaskId || !current.issueId) {
          return { ok: false, error: '当前任务不支持阶段接力' }
        }
        const existing = findHandoffSuccessor(this.store.list(), current)
        if (!existing && repeatsHandoffPhase(current, call.brief)) {
          return { ok: false, error: '简报仍指向当前阶段，不能重复交接同一阶段；请在当前会话继续处理或等待用户回复。' }
        }
        const chainLimit = this.opts().maxHandoffChain ?? MAX_HANDOFF_CHAIN
        const handoffCount = new Set(this.store.list().filter((t) =>
          t.issueId === current.issueId && t.trigger === 'handoff' && t.status !== 'cancelled'
        ).map((t) => t.continuesFrom ?? t.id)).size
        if (!existing && handoffCount >= chainLimit) {
          return { ok: false, error: `阶段接力已达上限（${chainLimit} 次），不能继续接力；请人工推进后续阶段。` }
        }
        return { ok: true }
      },
      onHandoff: (call) => {
        if (!this.isCurrentRun(claim)) return
        this.emitProtocolAction(
          taskId,
          {
            kind: 'continue',
            start: call.start,
            brief: call.brief,
            ...(call.thinking ? { thinking: call.thinking } : {})
          },
          `阶段接力（${call.start === 'parked' ? '等你启动' : '自动开始'}）`,
          expected
        )
      },
      onConsult: (call) => {
        if (!this.isCurrentRun(claim)) return
        // 新版 ConsultService 会在创建/续聊 ConsultRecord 后发射携带 consultId 的协议动作，避免重复卡片
        if (this.consultService) return
        this.emitProtocolAction(
          taskId,
          {
            kind: 'consult',
            to: call.to,
            ...(call.reason ? { reason: call.reason } : {}),
            prompt: call.prompt
          },
          `咨询队长 → ${call.to}${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
          expected
        )
      },
      onInvestigate: (call) => {
        if (!this.isCurrentRun(claim)) return
        this.emitProtocolAction(
          taskId,
          {
            kind: 'investigate',
            to: call.to,
            ...(call.reason ? { reason: call.reason } : {}),
            prompt: call.prompt,
            ...(call.thinking ? { thinking: call.thinking } : {})
          },
          `只读调查 → ${call.to}${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
          expected
        )
      },
      onConcludeRelay: (conclusion) => {
        if (!this.isCurrentRun(claim)) return
        this.emitProtocolAction(
          taskId,
          {
            kind: 'conclude_relay',
            status: conclusion.status,
            summary: conclusion.summary,
            ...(conclusion.completedPhases?.length ? { completedPhases: conclusion.completedPhases } : {}),
            ...(conclusion.remainingPhases?.length ? { remainingPhases: conclusion.remainingPhases } : {})
          },
          relayConclusionTimelineText(conclusion),
          expected
        )
      },
      ...(this.familyNotesPort ? {
        familyNotes: {
          add: (content) => runFamilyNoteMutation('add', undefined, content),
          update: (noteId, content) => runFamilyNoteMutation('update', noteId, content),
          remove: (noteId) => runFamilyNoteMutation('remove', noteId, undefined)
        }
      } : {}),
      ...(this.getSharedDir && Boolean(this.store.get(taskId)?.workdir?.trim()) ? {
        workspaceMemory: {
          getIndex: async () => {
            const live = getLiveContext()
            const sharedDir = this.getSharedDir?.() ?? ''
            const workdir = live?.task.workdir?.trim() ?? ''
            if (!sharedDir || !workdir) return []
            return getWorkspaceMemoryIndex(sharedDir, workdir)
          },
          read: async (ids) => {
            const live = getLiveContext()
            const sharedDir = this.getSharedDir?.() ?? ''
            const workdir = live?.task.workdir?.trim() ?? ''
            if (!sharedDir || !workdir) return { ok: false, error: '当前任务未绑定工作区目录', entries: [], missingIds: [] }
            return readWorkspaceMemories(sharedDir, workdir, ids)
          },
          search: async (input) => {
            const live = getLiveContext()
            const sharedDir = this.getSharedDir?.() ?? ''
            const workdir = live?.task.workdir?.trim() ?? ''
            if (!sharedDir || !workdir) return { ok: false, error: '当前任务未绑定工作区目录', entries: [] }
            return searchWorkspaceMemories(sharedDir, workdir, input)
          },
          upsert: async (input) => {
            if (!this.isCurrentRun(claim)) return { ok: false, code: 'io-failed', error: '当前运行已失效' }
            const live = getLiveContext()
            const sharedDir = this.getSharedDir?.() ?? ''
            const workdir = live?.task.workdir?.trim() ?? ''
            if (!sharedDir || !workdir) return { ok: false, code: 'bad-dir', error: '当前任务未绑定工作区目录' }
            const actorLabel = live?.host.me?.name ?? live?.task.backend ?? 'Agent'
            const getRunCreateCount = () => {
              const rec = this.runMemoryCreates.get(taskId)
              return rec && rec.runId === claim.runId ? rec.count : 0
            }
            const res = await upsertWorkspaceMemory(
              sharedDir,
              workdir,
              input,
              { kind: 'agent', label: actorLabel, taskId },
              {
                createBudget: {
                  limit: WORKSPACE_MEMORY_MAX_CREATES_PER_RUN,
                  used: getRunCreateCount,
                  onCreate: () => {
                    this.runMemoryCreates.set(taskId, { runId: claim.runId, count: getRunCreateCount() + 1 })
                  }
                }
              }
            )
            if (res.ok && res.entry) {
              this.note(taskId, `📝 ${res.created === false ? '更新' : '记录'}工作区记忆：${res.entry.title}（${res.entry.id}）`, expected)
            }
            return res
          },
          delete: async (id, reason) => {
            if (!this.isCurrentRun(claim)) return { ok: false, code: 'io-failed', error: '当前运行已失效' }
            const live = getLiveContext()
            const sharedDir = this.getSharedDir?.() ?? ''
            const workdir = live?.task.workdir?.trim() ?? ''
            if (!sharedDir || !workdir) return { ok: false, code: 'bad-dir', error: '当前任务未绑定工作区目录' }
            const actorLabel = live?.host.me?.name ?? live?.task.backend ?? 'Agent'
            const res = await deleteWorkspaceMemory(sharedDir, workdir, id, { kind: 'agent', label: actorLabel, taskId })
            if (res.ok) {
              this.note(taskId, `🗑️ 删除工作区记忆：${id}${reason ? `（${reason}）` : ''}`, expected)
            }
            return res
          }
        }
      } : {}),
      ...(this.teamEvolution ? {
        teamEvolution: {
          getReviews: (workerQuery, scope) => {
            const live = getLiveContext()
            const leaderId = live?.host.me?.id
            if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队，无法查询队员战绩' }
            const wsKey = scope === 'all' ? undefined : (live?.host.workspaceKey || undefined)
            return this.teamEvolution!.getReviews(leaderId, workerQuery, wsKey)
          },
          cloneWorker: async (input) => {
            if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
            const live = getLiveContext()
            const leaderId = live?.host.me?.id
            if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
            const res = await this.teamEvolution!.cloneWorker(leaderId, input, {
              workspaceKey: live?.host.workspaceKey || undefined,
              taskId,
              limits: {
                ...(this.opts().maxGlobalClonesPerLeader !== undefined ? { maxGlobalClonesPerLeader: this.opts().maxGlobalClonesPerLeader } : {}),
                ...(this.opts().maxWorkspaceClonesPerLeader !== undefined ? { maxWorkspaceClonesPerLeader: this.opts().maxWorkspaceClonesPerLeader } : {})
              }
            })
            if (res.ok) {
              this.note(taskId, `🧬 Copy 派生专职队员：${res.worker.name}（${input.scope === 'workspace' ? '当前工作区专属' : '全局专职'} · 源自 ${input.from}）`, expected)
            }
            return res
          },
          tuneWorker: async (input) => {
            if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
            const live = getLiveContext()
            const leaderId = live?.host.me?.id
            if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
            const res = await this.teamEvolution!.tuneWorker(leaderId, input, { taskId })
            if (res.ok) {
              this.note(taskId, `🛠️ 调优派生队员：${res.worker.name}${input.reason ? `（${input.reason}）` : ''}`, expected)
            }
            return res
          },
          retireWorker: async (workerQuery, reason) => {
            if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
            const live = getLiveContext()
            const leaderId = live?.host.me?.id
            if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
            const res = await this.teamEvolution!.retireWorker(leaderId, workerQuery, { reason, taskId })
            if (res.ok) {
              this.note(taskId, `👋 退役派生队员：${res.retiredName}${res.restoredPrototypes.length ? '（已自动恢复对应通用原型）' : ''}`, expected)
            }
            return res
          },
          togglePrototype: async (prototypeQuery, active) => {
            if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
            const live = getLiveContext()
            const leaderId = live?.host.me?.id
            if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
            const res = await this.teamEvolution!.togglePrototype(leaderId, prototypeQuery, active)
            if (res.ok) {
              this.note(taskId, `${active ? '✅ 恢复启用' : '⏸️ 停用'}通用原型：${res.prototypeName}`, expected)
            }
            return res
          }
        }
      } : {}),
      ...(this.innerCouncil ? {
        innerCouncil: {
          convene: async (request) => {
            if (!this.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
            const res = this.innerCouncil!.startCouncil({
              parentTaskId: taskId,
              parentRunId: claim.runId,
              isParentActive: () => this.isCurrentRun(claim),
              request,
              maxCouncilsPerTask: this.opts().maxCouncilsPerTask,
              maxMembersPerCouncil: this.opts().maxCouncilMembers
            })
            if (res.ok) {
              const c = res.council
              this.emitProtocolAction(
                taskId,
                {
                  kind: 'council',
                  councilId: c.id,
                  topic: c.topic,
                  rounds: c.plannedRounds,
                  members: c.members.map((m) => ({
                    name: m.name,
                    backend: m.backend,
                    rolePrompt: m.rolePrompt,
                    taskId: m.taskId
                  }))
                },
                `🧠 发起脑内会议（${c.plannedRounds} 轮）：${c.topic} — 成员：${c.members.map((m) => m.name).join('、')}`,
                expected
              )
            }
            return res
          }
        }
      } : {}),
      onBorrow: (call, meta) => {
        if (!this.isCurrentRun(claim)) return
        // 已是本 Issue 临时队员的免审批复用不发「待人工审批」卡（executeBatch 会直接落已批准留痕）
        if (meta?.reusedIssueGrant) return
        const modeLabel = call.mode === 'edit' ? '可改代码' : '只读'
        const reasonPart = call.reason ? `（${call.reason}）` : ''
        this.emitProtocolAction(
          taskId,
          {
            kind: 'borrow',
            to: call.to,
            mode: call.mode,
            prompt: call.prompt,
            ...(call.reason ? { reason: call.reason } : {}),
            ...(call.sparse ? { sparse: call.sparse } : {}),
            ...(call.thinking ? { thinking: call.thinking } : {}),
            status: 'pending_approval'
          },
          `🛂 申请编外借调 → ${call.to} [${modeLabel}]${reasonPart}（待人工审批）`,
          expected
        )
      }
    }
  }

  private async prepareMcpEndpoint(taskId: string, claim: RunClaim, backend: AgentBackend, mode: 'new' | 'rebind'): Promise<BackendMcpEndpoint | undefined> {
    if (this.resolveDelegationTransport(backend) !== 'mcp') return undefined
    const binding = this.buildMcpRunBinding(taskId, claim, backend)
    return mode === 'rebind'
      ? this.mcpServer.rebindOrRegisterRun(binding)
      : this.mcpServer.registerRun(binding)
  }

  /** 同步解析 agent 挂载的会话级外部 MCP 服务器（零 await，保持 claimRun → backend.start 同 tick 启动时序） */
  private resolveSessionExtraMcp(
    taskId: string,
    task: Task,
    me: AgentLike | undefined,
    backend: AgentBackend,
    expected: TaskExpectation,
    emitNotes: boolean
  ): BackendExtraMcpServer[] | undefined {
    if (task.council || !me || isSystemAgent(me) || !me.attachedMcpServers?.length) return undefined
    const { servers, missing, reserved } = resolveAttachedMcpServers(this.getSharedDir?.(), me.attachedMcpServers)
    if (emitNotes) {
      if (reserved.length > 0) {
        this.note(taskId, `⚠ 已跳过内置保留 MCP 名称（${reserved.join('、')}）：agentdeck 为平台内置协作端点保留名，不可覆写`, expected)
      }
      if (missing.length > 0) {
        this.note(taskId, `⚠ 已跳过缺失或无效的 MCP 配置：${missing.join('、')}`, expected)
      }
      if (servers.length > 0 && backend.supportsSessionMcp !== true) {
        this.note(taskId, `⚠ 当前后端（${backend.label}）不支持会话级 MCP 注入，已跳过 ${servers.map((s) => s.name).join('、')}；请在「扩展」矩阵改为全局同步`, expected)
        return undefined
      }
      if (servers.length > 0 && backend.supportsSessionMcp === true) {
        this.note(taskId, `🔌 会话级挂载 MCP：${servers.map((s) => s.name).join('、')}`, expected)
        return servers
      }
      return undefined
    }
    return servers.length > 0 && backend.supportsSessionMcp === true ? servers : undefined
  }

  /** Finish one successful turn via TurnCoordinator unified outer action loop (investigate → consult → council → delegate → handoff/conclude_relay). */
  private async completeTurn(taskId: string, session: BackendSession, r: BackendTurnResult, claim: RunClaim, consultDepth = 0, meetingTurn = false, relayRequested = false): Promise<string> {
    const task = this.store.get(taskId)!
    const expected = runCondition(claim)
    const runState = this.ensureRunFeedbackState(claim)
    const isInvestigation = task.investigation === true || (!!task.suppressIssue && !!task.parentTaskId)
    const isRestrictedHost = isOfficeTask(task) || !!task.council || !!task.consult
    const isMcp = this.mcpServer.hasRun(taskId, claim.runId)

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
        this.note(taskId, `⚠ ${label}不受理${ignoredDelegates ? '派单' : ''}${ignoredDelegates && ignoredConsults ? '与' : ''}${ignoredConsults ? '咨询' : ''}标记（已忽略 ${parts.join('、')}）`, expected)
      }
      initialFinalText = stripContinue(stripConsults(stripReviews(stripRoundNotes(stripDelegates(initialFinalText)))))
    }

    const canCouncil = isMcp && !!this.innerCouncil && !isRestrictedHost && !task.parentTaskId
    const canBorrow = isMcp && !!this.borrowService && !isRestrictedHost && !task.parentTaskId && task.backend !== 'dsh'
    const canInvestigate = !!this.onInvestigate && !task.council && !task.consult && (!isOfficeTask(task) || meetingTurn)
    const canConsult = !!(this.consultService || this.onConsult) && !isRestrictedHost

    const investigateLoopCap = Math.max(1, (this.opts().delegateMaxTotalRounds ?? MAX_TOTAL_ROUNDS) + 1)
    const borrowLoopCap = Math.max(investigateLoopCap, (this.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK) + 2)
    const councilLoopCap = Math.max(1, (this.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK) + 1)
    const maxConsultLoopRounds = this.consultService
      ? Math.max(MAX_CONSULT_ROUNDS, (this.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK) + 1)
      : MAX_CONSULT_ROUNDS

    let investigateTurns = 0
    // 被在途派单终局失败唤醒而让位的调查：保留原调用与已建子单，下一轮续等（绝不重复建单）
    let parkedInvestigate: { calls: InvestigateCall[]; spawned: Map<number, string> } | null = null
    let borrowTurns = 0
    let councilTurns = 0
    let consultRounds = 0
    let delegationSession: DelegationSession | null = null

    const seenInvestigates = new Set<string>()
    const notedBrokenInvestigates = new Set<string>()
    const notedMcpInvestigateLiterals = new Set<string>()
    const seenConsults = new Set<string>()
    const notedBrokenConsults = new Set<string>()

    const canDelegateFor = (scanTexts: readonly string[]): boolean => {
      if (isRestrictedHost || isInvestigation || task.backend === 'dsh') return false
      const liveTeam = this.getTeam?.() ?? []
      const liveMe = liveTeam.find((a) => a.id === task.agentId)
      const liveSubs = (liveMe?.subordinates ?? [])
        .map((id) => liveTeam.find((a) => a.id === id))
        .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(liveMe, a, deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)))
      const hasIssueTempSubs = !!this.borrowService && !task.parentTaskId
        && this.borrowService.listIssueMembers(this.resolveTaskFamilyMeta(task).familyId, liveMe?.id).length > 0
      if (liveSubs.length > 0 || hasIssueTempSubs || this.delegateLedger.seenKeyCount(taskId) > 0 || this.delegateLedger.hasPendingSpawns(taskId)) return true
      if (!isMcp && task.agentId && (!liveMe || (liveMe.role && /队长|领队|captain|leader/i.test(liveMe.role)))
        && scanTexts.some((text) => text && parseDelegates(text).length > 0)) {
        return true
      }
      return false
    }

    const ensureDelegation = async (scanTexts: readonly string[]): Promise<boolean> => {
      if (delegationSession) return true
      if (!canDelegateFor(scanTexts)) return false
      const liveTeam = this.getTeam?.() ?? []
      const liveMe = liveTeam.find((a) => a.id === task.agentId)
      delegationSession = await createDelegationSession(taskId, session, expected, {
        canManageFamilyNotes: !!this.familyNotesPort && this.familyNotePermission(task) === 'manage',
        store: this.store,
        runner: this,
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
          mode: this.opts().mode,
          notify: this.opts().notify,
          maxParallel: Math.max(1, this.opts().workerConcurrency ?? this.opts().concurrency),
          maxRounds: this.opts().delegateMaxRounds,
          maxTotalRounds: this.opts().delegateMaxTotalRounds,
          maxDepth: this.opts().delegateMaxDepth,
          autoMergeToBase: this.opts().autoMergeToBase === true
        }),
        ...(this.opts().autoMergeToBase === true ? {
          mergeTracker: this.getOrCreateMergeTracker(taskId, claim.runId),
          onReviewPassMerge: (childId: string, seq: number, expectedChild?: TaskExpectation) => {
            const tracker = this.getOrCreateMergeTracker(taskId, claim.runId)
            return mergeChildToBase(this.autoMergePorts(), tracker, {
              leaderTaskId: taskId,
              childId,
              seq,
              expectedLeader: expected,
              ...(expectedChild ? { expectedChild } : {}),
              trigger: 'review_pass',
              isActive: () => this.isCurrentRun(claim)
            })
          }
        } : {}),
        pushTask: (id) => this.pushTask(id),
        pushEvent: (id, e) => this.pushEvent(id, e),
        onWaitStart: (info) => this.suspendForWait(taskId, claim, info),
        onWaitEnd: () => this.resumeFromWait(taskId, claim),
        monitorManager: this.monitorManager,
        emitHostMonitorEvent: (id, event, exp) => this.emitHostMonitorEvent(id, event, exp),
        applyReview: (childId, verdict, note, expectedChild) => this.applyChildReview(childId, verdict, note, expectedChild),
        addIssueComment: (issueId, text) => this.addIssueComment(issueId, text),
        sendChildSummaryTurn: (childId, content) => this.sendChildSummaryTurn(childId, content),
        canFollowUpChild: (child) => this.childFollowUpGate(child),
        transport: isMcp ? 'mcp' : 'prompt',
        collabProtocol: this.resolveSessionCollabProtocol(taskId, 'reuse'),
        recordIntegrationBarrier: (child, childRunId, barrierLeaderTaskId) => {
          this.recordProtectedBarrier(barrierLeaderTaskId ?? child.parentTaskId ?? taskId, child, 'integration_started', childRunId)
        },
        persistReportCopy: (input) => this.persistFeedbackCopy(input),
        peekFamilyNotesDelta: () => this.peekFamilyNotesDelta(taskId),
        commitFamilyNotesVersion: (version) => this.commitFamilyNotesVersion(taskId, version),
        manageRoundsExternally: true,
        onRoundChange: (round) => {
          // 仅更新内存预算，待闭环收尾（仍持有当前 Run 时）再单点落库 Task.roundsUsed，
          // 避免被取消/替换的旧 Run 在等待子单前提前发布 roundsUsed。
          runState.budget.delegateRounds = round
        },
        onFeedbackTurnSent: (count) => {
          runState.budget.feedbackTurns += count
        },
        onPendingChildrenChange: (ids) => {
          runState.pendingDelegateChildIds.clear()
          for (const id of ids) runState.pendingDelegateChildIds.add(id)
        },
        ...(isMcp ? {
          setMcpActiveReports: (reports) => {
            runState.registry.registerDelegateBatch(
              reports.map((entry) => ({ ...entry, ownerRunId: claim.runId })),
              { replaceReviewWindow: true }
            )
            this.mcpServer.setActiveReports(taskId, claim.runId, reports)
          },
          drainMcpRoundActions: () => this.mcpServer.drainRoundFeedbackActions(taskId, claim.runId)
        } : {}),
        buildTurnAnchor: ({ remainingRounds, activeReportSeqs }) => {
          const latestTask = this.store.get(taskId) ?? task
          const curTeam = this.getTeam?.() ?? []
          const curMe = curTeam.find((a) => a.id === latestTask.agentId)
          const liveWsKey = this.taskWorkspaceKeys.get(taskId) ?? deriveWorkspaceKeySync(latestTask.workdir, latestTask.worktree?.repoDir)
          const liveSubs = (curMe?.subordinates ?? [])
            .map((id) => curTeam.find((a) => a.id === id))
            .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(curMe, a, liveWsKey))
          return buildTurnAnchor({
            agentName: curMe?.name ?? liveMe?.name,
            roleLabel: curMe?.role || liveMe?.role || '领队',
            transport: isMcp ? 'mcp' : 'prompt',
            remainingRounds,
            subordinates: liveSubs,
            activeReportSeqs
          })
        }
      })
      return delegationSession !== null
    }

    const maxFeedbackTurns = computeMaxFeedbackTurns({
      explicitMaxFeedbackTurns: this.opts().maxFeedbackTurns,
      delegateMaxRounds: this.opts().delegateMaxRounds,
      maxConsults: this.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK,
      maxCouncils: this.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK
    })

    const coordinator = new TurnCoordinator({
      runState,
      transport: isMcp ? 'mcp' : 'prompt',
      maxFeedbackTurns,
      isActive: () => this.isCurrentRun(claim),
      isPendingQuestion: () => runState.awaitingUserQuestion || this.store.get(taskId)?.pendingQuestion?.status === 'pending',
      note: (text) => this.note(taskId, text, expected),
      syncTurnFeedback: (responseText) => {
        delegationSession?.syncTurnFeedback(responseText)
      },
      ensureDelegation,
      absorbPromptActions: (scanTexts, currentFinal) => {
        let nextFinal = currentFinal
        let nextScan = [...scanTexts]
        if (this.onInvestigate && !canInvestigate) {
          // 办公室会话的非会议回合（咨询应答/自由追问）：标记只剥离展示、不发起调查并具名留痕
          if (isMcp) {
            this.mcpServer.drainInvestigates(taskId, claim.runId)
          } else {
            const dropped = nextScan.flatMap((text) => parseInvestigatesMerged(text)).length
            if (dropped) {
              this.note(taskId, `⚠ 办公室会话只在会议发言回合受理只读调查；本回合是咨询应答，已忽略 ${dropped} 个调查标记`, expected)
              nextFinal = stripInvestigates(nextFinal)
              nextScan = nextScan.map((text) => stripInvestigates(text))
            }
          }
        } else if (canInvestigate) {
          if (isMcp) {
            if (runState.actions.investigates.length === 0 && nextScan.some((text) => /<investigate\b/i.test(text))) {
              const litKey = nextScan.join('\u0000')
              if (!notedMcpInvestigateLiterals.has(litKey)) {
                notedMcpInvestigateLiterals.add(litKey)
                this.note(taskId, '⚠ 检测到正文中的 <investigate> 文本：当前后端使用 MCP 通道，只读调查请调用 agentdeck_investigate 工具，未自动派发调查', expected)
              }
            }
          } else {
            for (const broken of nextScan.flatMap((text) => findUnmatchedInvestigateOpens(text))) {
              const key = `${broken.to}\n${broken.excerpt}`
              if (notedBrokenInvestigates.has(key)) continue
              notedBrokenInvestigates.add(key)
              this.note(taskId, `⚠ ${unmatchedInvestigateOpenReason(broken)}`, expected)
            }
            for (const call of parseInvestigatesMerged(...nextScan)) {
              const key = `${call.to}\n${call.prompt}`
              if (seenInvestigates.has(key)) continue
              seenInvestigates.add(key)
              runState.actions.investigates.push(call)
            }
          }
        }
        if (canConsult && !isMcp) {
          for (const broken of nextScan.flatMap((text) => findUnmatchedConsultOpens(text))) {
            const key = `${broken.to}\n${broken.excerpt}`
            if (notedBrokenConsults.has(key)) continue
            notedBrokenConsults.add(key)
            this.note(taskId, `⚠ ${unmatchedConsultOpenReason(broken)}`, expected)
          }
          for (const call of parseConsultsMerged(...nextScan)) {
            const key = `${call.to}\n${call.consultId ?? ''}\n${call.prompt}`
            if (seenConsults.has(key)) continue
            seenConsults.add(key)
            runState.actions.consults.push(call)
          }
        }
        return { finalText: nextFinal, scanTexts: nextScan }
      },
      adoptDelegation: async (scanTexts, latestResponse) => {
        if (!delegationSession) {
          return { abandoned: false, bailed: false, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
        }
        return delegationSession.adoptTurn(scanTexts, latestResponse)
      },
      hasPendingDelegationChildren: () => delegationSession?.hasPendingChildren() ?? false,
      hasSettledDelegationFailure: () => delegationSession?.hasSettledFailure() ?? false,
      suspendDelegationSpawns: () => {
        delegationSession?.suspendSpawns()
        this.suspendDelegateSpawns(taskId)
      },
      finalizeDelegation: async (finalResp, scanTexts) => {
        if (!delegationSession) return undefined
        const outcome = await delegationSession.finalize(finalResp, scanTexts)
        runState.pendingDelegateChildIds.clear()
        if (this.isCurrentRun(claim)) this.syncTaskRoundsUsed(taskId, claim)
        return outcome.finalText
      },
      dropDeferredActionsForAskUser: () => {
        const dropped: string[] = []
        if (runState.actions.investigates.length > 0) {
          dropped.push(`只读调查(${runState.actions.investigates.length})`)
          runState.actions.investigates = []
        }
        if (runState.actions.borrows.length > 0) {
          dropped.push(`编外借调(${runState.actions.borrows.length})`)
          runState.actions.borrows = []
        }
        if (runState.actions.consults.length > 0) {
          dropped.push(`专项咨询(${runState.actions.consults.length})`)
          runState.actions.consults = []
        }
        if (runState.actions.councils.length > 0) {
          dropped.push(`脑内会议(${runState.actions.councils.length})`)
          runState.actions.councils = []
        }
        if (runState.actions.handoff) {
          dropped.push('阶段接力')
          runState.actions.handoff = null
        }
        if (runState.actions.relayConclusion) {
          dropped.push('收官申报')
          runState.actions.relayConclusion = null
        }
        return dropped
      },
      deliverDelegationRejections: async () => {
        if (!delegationSession) return { handled: false }
        return delegationSession.deliverRejections()
      },
      hasPendingInvestigate: () => canInvestigate && investigateTurns < investigateLoopCap && (runState.actions.investigates.length > 0 || parkedInvestigate !== null),
      hasPendingBorrow: () => canBorrow && borrowTurns < borrowLoopCap && runState.actions.borrows.length > 0,
      hasPendingConsult: () => canConsult && consultRounds < maxConsultLoopRounds && runState.actions.consults.length > 0,
      hasPendingCouncil: () => canCouncil && councilTurns < councilLoopCap && runState.actions.councils.length > 0,
      runInvestigateStep: async () => {
        if (!canInvestigate || investigateTurns >= investigateLoopCap) return { handled: false }
        if (!parkedInvestigate) {
          const queued = runState.actions.investigates.splice(0)
          if (!queued.length) return { handled: false }
          parkedInvestigate = { calls: queued, spawned: new Map() }
        }
        const parked = parkedInvestigate
        let woken = false
        try {
          const outcome = await this.executeInvestigateCalls(taskId, session, parked.calls, task.parentTaskId ? 1 : 0, claim, {
            wakeIf: () => delegationSession?.hasSettledFailure() ?? false,
            onWoken: () => { woken = true },
            resume: parked.spawned.size ? parked.spawned : undefined,
            onSpawned: (ids) => { for (const [index, id] of ids) parked.spawned.set(index, id) }
          })
          if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (woken) {
            this.note(taskId, '⚡ 在途派单出现终局失败：暂停等待只读调查，失败单先行回灌；调查子单继续运行，结果稍后续等回灌', expected)
            return { handled: false }
          }
          if (!outcome.handled) return { handled: false }
          parkedInvestigate = null
          investigateTurns++
          return {
            handled: true,
            response: outcome.finalText,
            delegationText: outcome.scanTexts[0] ?? '',
            scanTexts: outcome.scanTexts
          }
        } catch (e) {
          const endReason = readTurnEndReason(e)
          if (!endReason && !this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (!endReason && delegationSession?.hasChildren()) {
            delegationSession.syncTurnFeedback('')
            this.note(taskId, `⚠ 调查结果回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
            return { handled: false, softFailed: true }
          }
          throw e
        }
      },
      runBorrowStep: async () => {
        if (!canBorrow || borrowTurns >= borrowLoopCap) return { handled: false }
        const calls = runState.actions.borrows.splice(0)
        if (!calls.length) return { handled: false }
        try {
          const outcome = await this.executeBorrowCalls(taskId, session, calls, claim, delegationSession !== null || canDelegateFor([]))
          if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          borrowTurns++
          if (outcome.abandoned) return { handled: false, abandoned: true }
          if (outcome.recheck) return { handled: false, recheck: true }
          if (!outcome.handled) return { handled: false }
          return {
            handled: true,
            response: outcome.response ?? '',
            delegationText: outcome.delegationText ?? '',
            scanTexts: [outcome.delegationText ?? '', outcome.response ?? '']
          }
        } catch (e) {
          if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (delegationSession?.hasChildren()) {
            delegationSession.syncTurnFeedback('')
            this.note(taskId, `⚠ 编外借调回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
            return { handled: false, softFailed: true }
          }
          throw e
        }
      },
      runConsultStep: async () => {
        if (!canConsult || consultRounds >= maxConsultLoopRounds) return { handled: false }
        const calls = runState.actions.consults.splice(0)
        if (!calls.length) return { handled: false }
        const consultMode = resolveConsultMode({
          consultMode: this.opts().consultMode,
          consultEnabled: this.opts().consultEnabled
        })
        if (consultMode === 'off') {
          this.note(taskId, '⚠ 专项咨询已在设置中关闭', expected)
          return { handled: false }
        }
        consultRounds++
        try {
          const outcome = await this.executeConsultCalls(taskId, session, calls, consultMode, consultDepth, claim)
          if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (!outcome.handled) return { handled: false }
          return {
            handled: true,
            response: outcome.response,
            delegationText: outcome.delegationText,
            scanTexts: [outcome.delegationText, outcome.response]
          }
        } catch (e) {
          const endReason = readTurnEndReason(e)
          if (!endReason && !this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (!endReason && delegationSession?.hasChildren()) {
            delegationSession.syncTurnFeedback('')
            this.note(taskId, `⚠ 咨询回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
            return { handled: false, softFailed: true }
          }
          throw e
        }
      },
      runCouncilStep: async () => {
        if (!canCouncil || councilTurns >= councilLoopCap) return { handled: false }
        try {
          const councilTurn = await this.resolvePendingCouncilsTurn(taskId, session, claim)
          if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (!councilTurn.handled) return { handled: false }
          councilTurns++
          return {
            handled: true,
            response: councilTurn.response ?? '',
            delegationText: councilTurn.delegationText ?? '',
            scanTexts: [councilTurn.delegationText ?? '', councilTurn.response ?? '']
          }
        } catch (e) {
          const endReason = readTurnEndReason(e)
          if (!endReason && !this.isCurrentRun(claim)) return { handled: false, abandoned: true }
          if (!endReason && delegationSession?.hasChildren()) {
            delegationSession.syncTurnFeedback('')
            this.note(taskId, `⚠ 脑内会议纪要回灌失败: ${e instanceof Error ? e.message : String(e)}`, expected)
            return { handled: false, softFailed: true }
          }
          throw e
        }
      },
      runDelegationWaitStep: async () => {
        if (!delegationSession) return { handled: false }
        return delegationSession.waitAndDeliver()
      },
      formatFinalText: (text) => {
        if (isMcp) return delegationSession ? delegationSession.formatFinalText(text) : text
        let out = text
        if (isRestrictedHost) {
          out = stripContinue(stripConsults(stripReviews(stripRoundNotes(stripDelegates(out)))))
          if (this.onInvestigate) out = stripInvestigates(out)
          return out
        }
        if (delegationSession) out = delegationSession.formatFinalText(out)
        if (canInvestigate) out = stripInvestigates(out)
        if (canConsult) out = stripConsults(out)
        return out
      }
    })

    const coordResult = await coordinator.run({
      response: initialFinalText,
      delegationText: r.delegationText ?? '',
      scanTexts: initialScanTexts
    })
    let finalText = coordResult.finalText
    const scanTexts = coordResult.scanTexts
    if (coordResult.abandoned || !this.isCurrentRun(claim)) return finalText
    this.syncTaskRoundsUsed(taskId, claim)
    if (coordResult.parkedForUserQuestion || this.store.get(taskId)?.pendingQuestion?.status === 'pending') {
      this.note(taskId, '📋 已向用户展示选项栏，等待选择提交后继续', expected)
    } else {
      const latestTask = this.store.get(taskId) ?? task
      const contResult = this.handleContinue(taskId, latestTask, scanTexts, finalText, claim, relayRequested)
      // 阶段接力显式收官（接力优先）：handedOff 时丢弃残留收官申报，否则采集并条件落盘
      finalText = this.settleRelayConclusion(taskId, latestTask, contResult.handedOff, scanTexts, contResult.text, claim)
    }
    this.beginClosingRunFeedbackState(taskId, claim)
    await this.finalizeDone(taskId, finalText, claim)
    return finalText
  }

  /** 统一咨询回灌投递：在 RunFeedbackState.registry 登记短别名 cns_<n>_r<round>，经 FeedbackPipeline 防爆窗/无损落盘/锚点送达 */
  private async deliverConsultFeedback(
    taskId: string,
    session: BackendSession,
    answers: Array<{
      from: string
      text: string
      fullText?: string
      childTaskId?: string
      sourceRunId?: string
      consultId?: string
      round?: number
      skipped?: boolean
      copyPath?: string
      copyAbsPath?: string
      copyLocation?: 'repo' | 'userdata'
    }>,
    claim: RunClaim
  ): Promise<{ ok: boolean; response: string; delegationText: string; error?: string; endReason?: BackendTurnEndReason }> {
    const runState = this.ensureRunFeedbackState(claim)
    const transport: 'mcp' | 'prompt' = this.mcpServer.hasRun(taskId, claim.runId) ? 'mcp' : 'prompt'
    const entries: ConsultFeedbackEntry[] = []
    const registeredReports: FeedbackReport[] = []
    for (const answer of answers) {
      if (answer.skipped) {
        entries.push({
          from: answer.from,
          consultId: answer.consultId,
          round: answer.round,
          skipped: true,
          skippedText: answer.text
        })
        continue
      }
      const rawFullText = (answer.fullText ?? answer.text).trim()
      const report = runState.registry.registerConsultReport({
        sourceTaskId: answer.childTaskId ?? '',
        ...(answer.sourceRunId ? { sourceRunId: answer.sourceRunId } : {}),
        ...(answer.consultId ? { consultId: answer.consultId } : {}),
        round: answer.round ?? 1,
        title: `咨询 · ${answer.from}`,
        worker: answer.from,
        status: 'done',
        fullText: rawFullText || '（对方未返回文字意见）',
        ...(answer.copyPath ? { copyPath: answer.copyPath } : {}),
        ...(answer.copyAbsPath ? { copyAbsPath: answer.copyAbsPath } : {}),
        ...(answer.copyLocation ? { copyLocation: answer.copyLocation } : {})
      })
      registeredReports.push(report)
      entries.push({
        from: answer.from,
        consultId: answer.consultId,
        round: answer.round,
        skipped: false,
        report
      })
    }
    const pipeline = this.createFeedbackPipeline(taskId, session, claim)
    const plan = buildConsultFeedbackPlan(entries, transport)
    const result = await pipeline.deliver({
      channel: 'consult',
      boundaryText: '咨询回复已回灌，等待继续',
      reports: registeredReports,
      ...plan,
      onAcknowledge: () => { runState.budget.consultRounds++ }
    })
    return {
      ok: result.ok,
      response: result.response ?? '',
      delegationText: result.delegationText ?? '',
      ...(result.error ? { error: result.error } : {}),
      ...(result.endReason ? { endReason: result.endReason } : {})
    }
  }

  private async resolvePendingCouncilsTurn(
    taskId: string,
    session: BackendSession,
    claim: RunClaim
  ): Promise<{ handled: boolean; response?: string; delegationText?: string }> {
    if (!this.innerCouncil || !this.mcpServer.hasRun(taskId, claim.runId)) {
      return { handled: false }
    }
    const councilIds = this.mcpServer.drainCouncils(taskId, claim.runId)
    if (!councilIds.length) return { handled: false }
    const expected = runCondition(claim)
    this.note(taskId, `🧠 等待 ${councilIds.length} 场脑内会议完成…`, expected)
    const settledCouncils: Array<NonNullable<Awaited<ReturnType<InnerCouncilService['awaitCouncil']>>>> = []
    for (let ci = 0; ci < councilIds.length; ci++) {
      const cid = councilIds[ci]
      const remaining = councilIds.length - ci
      let settled: Awaited<ReturnType<InnerCouncilService['awaitCouncil']>> | undefined
      try {
        this.suspendForWait(taskId, claim, { reason: 'council', waitingCount: remaining })
        settled = await this.innerCouncil.awaitCouncil(cid, () => this.isCurrentRun(claim))
      } finally {
        await this.resumeFromWait(taskId, claim)
      }
      if (!this.isCurrentRun(claim)) return { handled: false }
      if (settled) {
        settledCouncils.push(settled)
      } else {
        // 活跃父任务绝不静默跳过已召集的脑内会议（等待触顶或异常均须明确告知未确认）
        const nowTs = Date.now()
        const parentTask = this.store.get(taskId)
        settledCouncils.push({
          id: cid,
          parentTaskId: taskId,
          leaderName: (this.getTeam?.() ?? []).find((a) => a.id === parentTask?.agentId)?.name ?? '',
          workdir: parentTask?.workdir ?? '',
          topic: `脑内会议（${cid}）`,
          context: '',
          plannedRounds: 1,
          currentRound: 1,
          status: 'failed',
          members: [],
          createdAt: nowTs,
          updatedAt: nowTs,
          error: '脑内会议未能产出纪要（可能已达等待总上限或编排异常，仍在运行的参会任务未被取消），请基于现有信息自行判断。'
        })
      }
    }
    if (!settledCouncils.length) return { handled: false }
    const task = this.store.get(taskId)
    const liveBackend = task ? this.backends.get(task.backend) : undefined
    const host = task && liveBackend ? this.resolveHostContext(task, liveBackend) : null
    const canDispatchWorker = host?.roleKind === 'leader' && (host.subs.length > 0)
    const runState = this.ensureRunFeedbackState(claim)
    const transport: 'mcp' | 'prompt' = this.mcpServer.hasRun(taskId, claim.runId) ? 'mcp' : 'prompt'
    const allRegisteredReports: FeedbackReport[] = []
    const councilSpecs: CouncilFeedbackSectionSpec[] = []

    for (const settled of settledCouncils) {
      const rawMembers = this.innerCouncil.getRawMemberOutputs(settled.id)
      const memberSpecs: CouncilFeedbackSectionSpec['members'] = []
      for (const m of rawMembers) {
        let round1Report: FeedbackReport | undefined
        let round2Report: FeedbackReport | undefined
        if (m.round1?.fullText?.trim()) {
          round1Report = runState.registry.registerCouncilReport({
            sourceTaskId: m.taskId,
            ...(m.round1.runId ? { sourceRunId: m.round1.runId } : {}),
            councilId: settled.id,
            memberIdx: m.memberIdx,
            round: 1,
            title: `脑内会议(${m.name}) · 第 1 轮：${settled.topic}`,
            worker: m.name,
            status: m.round1.status,
            fullText: m.round1.fullText,
            ...(m.round1.copyPath ? { copyPath: m.round1.copyPath } : {}),
            ...(m.round1.copyAbsPath ? { copyAbsPath: m.round1.copyAbsPath } : {}),
            ...(m.round1.copyLocation ? { copyLocation: m.round1.copyLocation } : {})
          })
          allRegisteredReports.push(round1Report)
        }
        if (m.round2?.fullText?.trim()) {
          round2Report = runState.registry.registerCouncilReport({
            sourceTaskId: m.taskId,
            ...(m.round2.runId ? { sourceRunId: m.round2.runId } : {}),
            councilId: settled.id,
            memberIdx: m.memberIdx,
            round: 2,
            title: `脑内会议(${m.name}) · 第 2 轮：${settled.topic}`,
            worker: m.name,
            status: m.round2.status,
            fullText: m.round2.fullText,
            ...(m.round2.copyPath ? { copyPath: m.round2.copyPath } : {}),
            ...(m.round2.copyAbsPath ? { copyAbsPath: m.round2.copyAbsPath } : {}),
            ...(m.round2.copyLocation ? { copyLocation: m.round2.copyLocation } : {})
          })
          allRegisteredReports.push(round2Report)
        }
        const round2FailedNote = m.round2 && m.round2.status === 'failed'
          ? (m.round2.error || m.error || '第 2 轮交叉质询失败，已保留第 1 轮独立观点')
          : undefined
        memberSpecs.push({
          name: m.name,
          backend: m.backend,
          status: m.status,
          ...(m.error ? { error: m.error } : {}),
          ...(round1Report ? { round1Report } : {}),
          ...(round2Report ? { round2Report } : {}),
          ...(round2FailedNote ? { round2FailedNote } : {})
        })
      }
      councilSpecs.push({
        councilId: settled.id,
        topic: settled.topic,
        plannedRounds: settled.plannedRounds,
        status: settled.status === 'done' || settled.status === 'cancelled' || settled.status === 'failed' ? settled.status : 'done',
        canDispatchWorker,
        members: memberSpecs
      })
    }

    const pipeline = this.createFeedbackPipeline(taskId, session, claim)
    const plan = buildCouncilFeedbackPlan(councilSpecs, transport)
    const delivered = await pipeline.deliver({
      channel: 'council',
      boundaryText: host?.roleKind === 'leader' ? '脑内会议纪要已回灌，等待领队继续' : '脑内会议纪要已回灌，等待继续',
      reports: allRegisteredReports,
      ...plan,
      onAcknowledge: () => { runState.budget.councilCount += settledCouncils.length }
    })
    if (!this.isCurrentRun(claim)) return { handled: false }
    if (!delivered.ok) throw turnErrorWithReason(delivered.error || '脑内会议纪要回灌回合失败', delivered.endReason)
    return {
      handled: true,
      response: delivered.response ?? '',
      delegationText: delivered.delegationText ?? ''
    }
  }

  /** 执行单批只读调查（批次并发 + 统一回灌管线投递 + 单写预算防重复计数） */
  private async executeInvestigateCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly InvestigateCall[],
    depth: number,
    claim: RunClaim,
    wake?: InvestigateBatchWake
  ): Promise<{ handled: boolean; finalText: string; scanTexts: string[] }> {
    const isMcp = this.mcpServer.hasRun(taskId, claim.runId)
    const seen = new Set<string>()
    const calls = rawCalls.filter((call) => {
      const key = `${call.to}\n${call.prompt}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!calls.length) return { handled: false, finalText: '', scanTexts: [] }
    const expected = runCondition(claim)
    const runState = this.ensureRunFeedbackState(claim)
    const invCountBefore = runState.budget.investigationCount
    type RawReportItem = { to: string; rawText: string; childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string }
    type RawNoticeItem = { to: string; text: string; pending?: boolean; childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string; retryQueuedCancel?: boolean }
    const reports: RawReportItem[] = []
    const notices: RawNoticeItem[] = []
    const batchWait = this.onInvestigate ? this.investigateBatchWait.get(this.onInvestigate) : undefined
    let receipts: Array<InvestigateReceipt | null>
    if (batchWait !== undefined) {
      if (!this.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
      receipts = await this.runInvestigateBatch(taskId, calls, depth, batchWait, wake)
      if (!this.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
    } else {
      receipts = []
      for (const call of calls) {
        if (!this.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
        const receipt = await this.onInvestigate?.({ sourceTaskId: taskId, call, depth }) ?? null
        if (!this.isCurrentRun(claim)) return { handled: false, finalText: '', scanTexts: [] }
        receipts.push(receipt)
      }
    }
    const safe = (text: string) => escapeProtocolLiterals(text.trim())
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i]
      const receipt = receipts[i]
      if (typeof receipt === 'string') {
        if (receipt.trim()) reports.push({ to: call.to, rawText: receipt.trim() })
      } else if (receipt?.kind === 'report') {
        if (receipt.text.trim()) reports.push({ to: call.to, rawText: receipt.text.trim(), childId: receipt.childId, runId: receipt.runId, expected: receipt.expected, monitorId: receipt.monitorId })
      } else if (receipt?.kind === 'pending' || receipt?.kind === 'failed') {
        notices.push({ to: call.to, text: safe(receipt.text), ...(receipt.kind === 'pending' ? { pending: true } : { childId: receipt.childId, runId: receipt.runId, expected: receipt.expected, monitorId: receipt.monitorId, retryQueuedCancel: receipt.retryQueuedCancel }) })
      }
    }
    if (!reports.length && !notices.length) return { handled: false, finalText: '', scanTexts: [] }
    // H2 送达凭据闭环（B1 / B4）+ 统一回灌管线：
    // 先按子单与版本期望（含无 runId 排队取消态）验身并经 wrapBatchPrompt 延迟到真正投递后端前零 await 领证；
    // 发送失败、归属失效或 confirmDelivery 拒签立即释放凭据且绝不落「调查结果已回灌」留痕；
    // 全部批次发送成功并双向核验版本与凭据后，才确认盖章并写入结构化边界事件。
    const canAdmitSnapshot = (item: { childId?: string; runId?: string; expected?: TaskExpectation; pending?: boolean }): boolean => {
      if (item.pending) return true
      if (!item.childId) return true
      const latest = this.store.get(item.childId)
      if (item.expected) {
        if (!latest || !this.isChildTerminalSettled(latest) || !this.store.matches(item.childId, item.expected)) return false
      } else if (item.runId !== undefined) {
        if (!latest || !this.isChildTerminalSettled(latest) || latest.runId !== item.runId) return false
      } else if (latest && !this.isChildTerminalSettled(latest)) {
        return false
      }
      if (latest?.delegateDeliveredAt) return false
      return true
    }
    const eligibleReports = reports.filter(canAdmitSnapshot)
    const eligibleNotices = notices.filter(canAdmitSnapshot)
    if (!eligibleReports.length && !eligibleNotices.length) return { handled: false, finalText: '', scanTexts: [] }
    const transport: 'mcp' | 'prompt' = isMcp ? 'mcp' : 'prompt'
    const reportMetaById = new Map<string, RawReportItem>()
    const registeredReports: FeedbackReport[] = eligibleReports.map((r) => {
      const reg = runState.registry.registerInvestigateReport({
        sourceTaskId: r.childId ?? '',
        ...(r.runId ? { sourceRunId: r.runId } : {}),
        title: `只读调查 · ${r.to}`,
        worker: r.to,
        status: 'done',
        fullText: r.rawText
      })
      reportMetaById.set(reg.reportId, r)
      return reg
    })
    type ClaimedReport = RawReportItem & { receipt?: MonitorDeliveryReceipt }
    type ClaimedNotice = RawNoticeItem & { receipt?: MonitorDeliveryReceipt }
    const claimedByBatch = new Map<number, MonitorDeliveryReceipt[]>()
    const deliverableReportsByBatch = new Map<number, ClaimedReport[]>()
    const deliverableNoticesByBatch = new Map<number, ClaimedNotice[]>()
    const releaseBatchClaimed = (batchIndex: number) => {
      const list = claimedByBatch.get(batchIndex)
      if (list) {
        for (const receipt of list) this.monitorManager.releaseDelivery(receipt)
        claimedByBatch.delete(batchIndex)
      }
      deliverableReportsByBatch.delete(batchIndex)
      deliverableNoticesByBatch.delete(batchIndex)
    }
    const releaseAllClaimed = () => {
      for (const batchIndex of [...claimedByBatch.keys()]) releaseBatchClaimed(batchIndex)
    }
    const claimForBatch = (batchIndex: number, item: { childId?: string; runId?: string; expected?: TaskExpectation; monitorId?: string; pending?: boolean }): { allowed: boolean; receipt?: MonitorDeliveryReceipt } => {
      if (!canAdmitSnapshot(item)) return { allowed: false }
      if (item.pending || !item.monitorId) return { allowed: true }
      const receipt = this.monitorManager.claimDelivery(item.monitorId, item.runId)
      if (!receipt) return { allowed: false }
      const bucket = claimedByBatch.get(batchIndex) ?? []
      bucket.push(receipt)
      claimedByBatch.set(batchIndex, bucket)
      return { allowed: true, receipt }
    }
    const hasPending = eligibleNotices.some((notice) => notice.pending)
    const noticeBlock = eligibleNotices.length
      ? investigationNoticeFeedback(eligibleNotices, { lateDelivery: !!this.store.get(taskId) && this.supportsLateInvestigationDelivery(this.store.get(taskId)!) })
      : ''
    const pipeline = this.createFeedbackPipeline(taskId, session, claim)
    const plan = buildInvestigateFeedbackPlan({ reports: registeredReports, noticeBlock, transport })
    let delivered: Awaited<ReturnType<FeedbackPipeline['deliver']>>
    try {
      delivered = await pipeline.deliver({
        channel: registeredReports.length ? 'investigate' : 'investigate_notice',
        boundaryText: registeredReports.length && !eligibleNotices.length ? '调查结果已回灌，等待继续'
          : registeredReports.length ? '调查结果已回灌（另有调查未产出结果，原因一并告知），等待继续'
            : hasPending ? '调查尚未完成：子单仍在运行，已如实告知领队'
              : '调查未产出结果，原因已告知领队',
        deferBoundary: true,
        reports: registeredReports,
        ...plan,
        wrapBatchPrompt: (batch) => () => {
          releaseBatchClaimed(batch.batchIndex)
          const batchReports: ClaimedReport[] = []
          for (const reportId of batch.reportIds) {
            const meta = reportMetaById.get(reportId)
            if (!meta) continue
            const admitted = claimForBatch(batch.batchIndex, meta)
            if (admitted.allowed) batchReports.push({ ...meta, receipt: admitted.receipt })
          }
          const batchNotices: ClaimedNotice[] = []
          const isLastBatch = batch.batchIndex === batch.batchCount - 1
          if (isLastBatch) {
            for (const n of eligibleNotices) {
              const admitted = claimForBatch(batch.batchIndex, n)
              if (admitted.allowed) batchNotices.push({ ...n, receipt: admitted.receipt })
            }
          }
          if (!batchReports.length && !batchNotices.length) {
            releaseBatchClaimed(batch.batchIndex)
            return null
          }
          deliverableReportsByBatch.set(batch.batchIndex, batchReports)
          deliverableNoticesByBatch.set(batch.batchIndex, batchNotices)
          return batch.prompt
        },
        onAcknowledge: (_deliveredReportIds, feedbackId) => {
          if (runState.budget.investigationCount === invCountBefore) {
            runState.budget.investigationCount += calls.length
          }
          let confirmedReports = 0
          let confirmedTerminalNotices = 0
          let pendingNotices = 0
          for (const list of deliverableReportsByBatch.values()) {
            for (const item of list) {
              const latestRunId = item.childId ? this.store.get(item.childId)?.runId : undefined
              const stillSameTarget = !item.childId || !item.expected || this.store.matches(item.childId, item.expected)
              if (item.receipt) {
                if (stillSameTarget && this.monitorManager.confirmDelivery(item.receipt, { currentTargetRunId: latestRunId })) {
                  confirmedReports++
                  if (item.childId) this.markChildReportDelivered(item.childId, item.runId, item.expected)
                } else {
                  this.monitorManager.releaseDelivery(item.receipt)
                }
              } else if (stillSameTarget) {
                confirmedReports++
                if (item.childId) this.markChildReportDelivered(item.childId, item.runId, item.expected)
              }
            }
          }
          for (const list of deliverableNoticesByBatch.values()) {
            for (const item of list) {
              if (item.pending) {
                pendingNotices++
                continue
              }
              const latestRunId = item.childId ? this.store.get(item.childId)?.runId : undefined
              const stillSameTarget = !item.childId || !item.expected || this.store.matches(item.childId, item.expected)
              if (item.receipt) {
                const confirmRunId = item.retryQueuedCancel ? item.runId : latestRunId
                if (stillSameTarget && this.monitorManager.confirmDelivery(item.receipt, { currentTargetRunId: confirmRunId })) {
                  confirmedTerminalNotices++
                  this.cancelledRetryLineage.delete(item.receipt.monitorId)
                  if (item.childId) this.markChildReportDelivered(item.childId, item.retryQueuedCancel ? undefined : item.runId, item.expected)
                } else {
                  this.monitorManager.releaseDelivery(item.receipt)
                }
              } else if (stillSameTarget) {
                confirmedTerminalNotices++
                if (item.childId) this.markChildReportDelivered(item.childId, item.runId, item.expected)
              }
            }
          }
          claimedByBatch.clear()
          deliverableReportsByBatch.clear()
          deliverableNoticesByBatch.clear()
          const hasNotice = confirmedTerminalNotices > 0 || pendingNotices > 0
          if (confirmedReports > 0 || hasNotice) {
            const finalBoundaryText = confirmedReports > 0 && !hasNotice ? '调查结果已回灌，等待继续'
              : confirmedReports > 0 ? '调查结果已回灌（另有调查未产出结果，原因一并告知），等待继续'
                : pendingNotices > 0 ? '调查尚未完成：子单仍在运行，已如实告知领队'
                  : '调查未产出结果，原因已告知领队'
            this.emitFeedbackBoundary(
              taskId,
              confirmedReports > 0 ? 'investigate' : 'investigate_notice',
              finalBoundaryText,
              expected,
              feedbackId
            )
          }
        }
      })
    } catch (error) {
      releaseAllClaimed()
      throw error
    }
    if (delivered.skippedEmpty) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!this.isCurrentRun(claim)) {
      releaseAllClaimed()
      return { handled: false, finalText: '', scanTexts: [] }
    }
    if (!delivered.ok) {
      releaseAllClaimed()
      throw turnErrorWithReason(delivered.error || '调查结果回灌回合失败', delivered.endReason)
    }
    const responseText = delivered.response ?? ''
    return { handled: true, finalText: responseText, scanTexts: [delivered.delegationText ?? '', responseText] }
  }

  /**
   * 执行单批编外借调审批与落地：
   * - 必须经 BorrowService 弹出人工审批条（绝不倒计时自动通过）；
   * - 批准的 readonly 项并发执行共享只读子单并登记 brw_<n> 回灌；
   * - 批准的 edit 项走 ChildSpawner 隔离 worktree 建单：
   *   - 宿主具备 leader 审核通道时纳入 DelegationSession，照常审核 pass/fail 与自动合入；
   *   - 宿主为 solo（无 submit_review 工具）时在此等待完成、自动提交并按配置合入后回灌报告与 diff 摘录。
   */
  private async executeBorrowCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly BorrowCall[],
    claim: RunClaim,
    canRouteEditToDelegation: boolean
  ): Promise<{ handled: boolean; recheck?: boolean; abandoned?: boolean; response?: string; delegationText?: string }> {
    if (!this.borrowService) return { handled: false }
    const task = this.store.get(taskId)
    if (!task) return { handled: false }
    const expected = runCondition(claim)
    const runState = this.ensureRunFeedbackState(claim)
    const workspaceKey = this.taskWorkspaceKeys.get(taskId) ?? deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
    const limit = this.opts().borrowEnabled === false ? 0 : (this.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK)

    const familyId = this.resolveTaskFamilyMeta(task).familyId
    let batchOutcome: Awaited<ReturnType<BorrowService['executeBatch']>>
    try {
      this.suspendForWait(taskId, claim, { reason: 'borrowing', waitingCount: rawCalls.length })
      batchOutcome = await this.borrowService.executeBatch({
        parentTaskId: taskId,
        familyId,
        parentRunId: claim.runId,
        calls: rawCalls,
        workspaceKey,
        maxBorrowsPerTask: limit,
        isActive: () => this.isCurrentRun(claim),
        onStatus: (text) => this.note(taskId, text, expected),
        onApprovalDecided: (item) => {
          if (!this.isCurrentRun(claim)) return
          const modeLabel = item.mode === 'edit' ? '可改代码' : '只读'
          const grantLabel = item.reusedIssueGrant
            ? '本 Issue 临时队员 · 免再审批'
            : item.grant === 'add_subordinate'
              ? '并加入名下队员'
              : item.grant === 'add_consultant'
                ? '本 Issue 临时队员 · 并加入可咨询专员'
                : '本 Issue 临时队员'
          this.emitProtocolAction(
            taskId,
            {
              kind: 'borrow',
              borrowId: item.borrowId,
              to: item.to,
              mode: item.mode,
              prompt: item.prompt,
              ...(item.reason ? { reason: item.reason } : {}),
              ...(item.sparse ? { sparse: item.sparse } : {}),
              ...(item.thinking ? { thinking: item.thinking } : {}),
              status: item.approved ? 'approved' : 'rejected',
              ...(item.grant ? { grant: item.grant } : {})
            },
            item.approved
              ? `✅ ${item.reusedIssueGrant ? '复用' : '已批准'}编外借调 → ${item.to} [${modeLabel} · ${grantLabel}]`
              : `❌ 已拒绝编外借调 → ${item.to} [${modeLabel}]${item.rejectNote ? `：${item.rejectNote}` : ''}`,
            expected
          )
        }
      })
    } finally {
      await this.resumeFromWait(taskId, claim)
    }

    if (!this.isCurrentRun(claim) || batchOutcome.abandoned) {
      return { handled: false, abandoned: true }
    }

    const grantNotes: string[] = []
    const editFailedNotes: string[] = []
    const delegatedEdits: Array<{ name: string; childId: string; borrowId: string }> = []
    const soloEditTasks: Array<{ item: (typeof batchOutcome.approvedEdits)[number]; child: Task }> = []

    const formatGrantNote = (
      name: string,
      mode: 'readonly' | 'edit',
      reusedIssueGrant: boolean | undefined,
      applied?: 'subordinate' | 'consultant',
      err?: string
    ) => {
      if (reusedIssueGrant) return
      if (applied === 'subordinate') {
        grantNotes.push(`- 用户已同时将「${name}」正式加入你的名下队员（后续可直接调用 \`agentdeck_dispatch_worker\` / \`agentdeck_investigate\`，无需再次借调）。`)
      } else if (applied === 'consultant') {
        grantNotes.push(`- 用户已同时将「${name}」正式加入你的可咨询专员（可直接调用 \`agentdeck_consult_captain\`），且在本 Issue 内已自动成为你的只读临时队员（后续可直接调用 \`agentdeck_investigate\` / \`agentdeck_dispatch_worker\`，无需再次审批）。`)
      } else if (err) {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（后续本 Issue 内无需再次审批），但同步加入永久编制失败：${err}。`)
      } else if (mode === 'edit') {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（可改代码 + 只读调查）；后续在本 Issue 内（含阶段接力）可直接通过 \`agentdeck_dispatch_worker\` / \`agentdeck_investigate\` 调用，无需再次审批。`)
      } else {
        grantNotes.push(`- 「${name}」已获批成为你在本 Issue 的临时队员（仅限只读）；后续在本 Issue 内（含阶段接力）可直接通过 \`agentdeck_investigate\` 或 \`agentdeck_dispatch_worker\`（自动以共享只读运行）调用，无需再次审批。`)
      }
    }

    for (const ro of batchOutcome.readonlyResults) {
      formatGrantNote(ro.targetName, 'readonly', ro.reusedIssueGrant, ro.grantApplied, ro.grantError)
    }

    for (const editItem of batchOutcome.approvedEdits) {
      formatGrantNote(editItem.targetName, 'edit', editItem.reusedIssueGrant, editItem.grantApplied, editItem.grantError)
      const delegateCall: DelegateCall = {
        to: editItem.targetName,
        prompt: editItem.call.prompt,
        ...(editItem.call.background ? { background: editItem.call.background } : {}),
        ...(editItem.call.reason ? { reason: editItem.call.reason } : {}),
        ...(editItem.call.sparse ? { sparse: editItem.call.sparse } : {}),
        ...(editItem.call.summary ? { summary: true } : {}),
        ...(editItem.call.thinking ? { thinking: editItem.call.thinking } : {}),
        ...(editItem.call.invalidThinking ? { invalidThinking: editItem.call.invalidThinking } : {})
      }
      const child = await this.childSpawner
        .spawnDelegateChild(taskId, delegateCall, claim.runId, { allowBorrowedTarget: true, borrow: editItem.meta })
        .catch((err) => {
          this.note(taskId, `⚠ 编外改代码借调建单异常（${editItem.targetName}）：${err instanceof Error ? err.message : String(err)}`, expected)
          return null
        })
      if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
      if (!child) {
        this.borrowService.markEditRecordSettled(editItem.borrowId, 'failed', { error: '建立隔离 worktree 借调子单失败' })
        editFailedNotes.push(`- 借调「${editItem.targetName}」（可改代码）已获用户批准，但建立隔离 worktree 子单失败，请改由其他方式处理。`)
        continue
      }
      this.borrowService.markEditRecordRunning(editItem.borrowId, child.id)
      if (canRouteEditToDelegation) {
        this.registerExternalSpawn(taskId, delegateCall, child, expected)
        delegatedEdits.push({ name: editItem.targetName, childId: child.id, borrowId: editItem.borrowId })
      } else {
        soloEditTasks.push({ item: editItem, child })
      }
    }

    // solo 宿主无 submit_review 工具：直接在此等待已批准的 edit 子单完成、自动提交并按配置合入后一并回灌
    const soloEditReports: FeedbackReport[] = []
    if (soloEditTasks.length > 0) {
      try {
        this.suspendForWait(taskId, claim, { reason: 'borrowing', waitingCount: soloEditTasks.length })
        const exit = await waitForChildTasks(
          {
            ids: () => soloEditTasks.map((s) => s.child.id),
            get: (id) => this.store.get(id),
            isSettled: (t) => t.status === 'done' || t.status === 'cancelled' || (t.status === 'failed' && !this.hasPendingRetry(t.id)),
            active: () => this.isCurrentRun(claim),
            onHeartbeat: ({ elapsedMs, live }) => {
              this.note(taskId, `⏳ 仍有 ${live.length} 个改代码借调子单执行中（已等待 ${Math.round(elapsedMs / 1000)}s）…`, expected)
            }
          },
          { pollMs: 300, totalCapMs: waitTotalCapMs(), heartbeatMs: 30_000 }
        )
        if (!this.isCurrentRun(claim) || exit === 'inactive') return { handled: false, abandoned: true }
      } finally {
        await this.resumeFromWait(taskId, claim)
      }

      const tracker = this.opts().autoMergeToBase === true ? this.getOrCreateMergeTracker(taskId, claim.runId) : null
      for (const { item, child } of soloEditTasks) {
        const latest = this.store.get(child.id) ?? child
        let mergeNote = ''
        if (latest.status === 'done' && latest.worktree) {
          const landed = await commitAllDetailed(latest.worktree.path, latest.id, latest.worktree).catch(error => ({ failed: true, reason: String(error) }))
          if (landed.failed) {
            mergeNote = `\n\n> 隔离工作树落盘失败，已保留现场。${landed.reason}`
          } else if (tracker) {
            const mergeRes = await mergeChildToBase(this.autoMergePorts(), tracker, {
              leaderTaskId: taskId,
              childId: latest.id,
              seq: 0,
              expectedLeader: expected,
              trigger: 'loop_end',
              isActive: () => this.isCurrentRun(claim)
            }).catch(() => null)
            if (mergeRes?.status === 'merged') {
              mergeNote = `\n\n> 改动已应用到 ${mergeRes.targetBranch ?? ''} 工作区，未提交。`
            } else if (!mergeRes || mergeRes.status === 'failed') {
              mergeNote = `\n\n> 应用失败，已保留来源。${mergeRes?.message || '请检查工作树状态'}`
            } else if (mergeRes.status === 'fallback_conflict' || mergeRes.status === 'fallback_dirty') {
              mergeNote = `\n\n> 子分支 \`${latest.worktree.branch}\` 已保留（未自动合入主分支：${mergeRes.status}）。`
            }
          } else {
            mergeNote = `\n\n> 改动已保留在隔离分支 \`${latest.worktree.branch}\`。`
          }
        }
        const statBlock = latest.gitStat?.trim() ? `\n\n\`\`\`\n${latest.gitStat.trim()}\n\`\`\`` : ''
        const body = `${latest.result?.trim() || (latest.error ? `（失败：${latest.error}）` : '（未返回文字内容）')}${statBlock}${mergeNote}`
        soloEditReports.push(runState.registry.registerBorrowReport({
          sourceTaskId: latest.id,
          ...(latest.runId ? { sourceRunId: latest.runId } : {}),
          borrowId: item.borrowId,
          title: latest.title,
          worker: item.targetName,
          status: latest.status,
          fullText: body
        }))
      }
    }

    const registeredReports: FeedbackReport[] = [
      ...batchOutcome.readonlyResults.map((r) => runState.registry.registerBorrowReport({
        sourceTaskId: r.childTaskId,
        ...(r.sourceRunId ? { sourceRunId: r.sourceRunId } : {}),
        borrowId: r.borrowId,
        title: r.title,
        worker: r.targetName,
        status: r.status,
        fullText: r.fullText,
        ...(r.copyPath ? { copyPath: r.copyPath } : {}),
        ...(r.copyAbsPath ? { copyAbsPath: r.copyAbsPath } : {}),
        ...(r.copyLocation ? { copyLocation: r.copyLocation } : {})
      })),
      ...soloEditReports
    ]

    const noticeSections: string[] = []
    if (batchOutcome.rejected.length > 0) {
      noticeSections.push(
        '【系统·编外借调未批准】\n' +
        batchOutcome.rejected.map((r) => `- 借调「${r.targetName}」（${r.mode === 'edit' ? '可改代码' : '只读'}）未通过：${r.reason}`).join('\n') +
        '\n请改由名下现有队员、可咨询专员或自行推进（勿原样重复申请被拒绝的借调）。'
      )
    }
    if (grantNotes.length > 0) {
      noticeSections.push(`【系统·团队编制已更新】\n${grantNotes.join('\n')}`)
    }
    if (editFailedNotes.length > 0) {
      noticeSections.push(`【系统·借调建单失败】\n${editFailedNotes.join('\n')}`)
    }
    if (delegatedEdits.length > 0 && (registeredReports.length > 0 || noticeSections.length > 0)) {
      noticeSections.push(
        `【系统·已批准改代码借调在途】\n以下改代码借调子单已获批准并正在隔离 worktree 执行：${delegatedEdits.map((e) => `「${e.name}」`).join('、')}。完成后将照常进入派单回灌供你审核与合入；请勿现在输出最终总结。`
      )
    }

    const freshApprovalCount =
      batchOutcome.readonlyResults.filter((r) => !r.reusedIssueGrant).length +
      batchOutcome.approvedEdits.filter((e) => !e.reusedIssueGrant).length +
      batchOutcome.rejected.length

    // 全部都是已批准且成功挂入 DelegationSession 的 edit 子单，且无只读报告/拒绝/失败要立刻告知：
    // 编制更新直接记入时间线留痕，返回 recheck=true 让 TurnCoordinator 立刻收编并等待 edit 子单完成审核。
    if (!registeredReports.length && !batchOutcome.rejected.length && !editFailedNotes.length && delegatedEdits.length > 0) {
      for (const note of grantNotes) this.note(taskId, note.replace(/^- /, '✅ '), expected)
      runState.budget.borrowCount += freshApprovalCount
      return { handled: false, recheck: true }
    }
    if (!registeredReports.length && !noticeSections.length) {
      return { handled: false }
    }

    const boundaryText = registeredReports.length > 0
      ? '编外借调结果已回灌，等待继续'
      : batchOutcome.rejected.length > 0
        ? '编外借调审批未通过，原因已告知领队'
        : '编外借调状态已回灌，等待继续'
    const pipeline = this.createFeedbackPipeline(taskId, session, claim)
    const plan = buildBorrowFeedbackPlan({
      reports: registeredReports,
      noticeBlock: noticeSections.join('\n\n'),
      transport: 'mcp'
    })
    const delivered = await pipeline.deliver({
      channel: 'borrow',
      boundaryText,
      reports: registeredReports,
      ...plan,
      onAcknowledge: () => {
        runState.budget.borrowCount += freshApprovalCount
      }
    })
    if (!this.isCurrentRun(claim)) return { handled: false, abandoned: true }
    if (!delivered.ok) throw new Error(delivered.error || '编外借调回灌回合失败')
    return {
      handled: true,
      response: delivered.response ?? '',
      delegationText: delivered.delegationText ?? ''
    }
  }

  /** 执行单批 1v1 专项咨询（ConsultService 确认与子单 / 兼容旧 onConsult 钩子）并经统一管线回灌 */
  private async executeConsultCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly ConsultCall[],
    consultMode: ConsultMode,
    consultDepth: number,
    claim: RunClaim
  ): Promise<{ handled: boolean; response: string; delegationText: string }> {
    const seen = new Set<string>()
    const calls = rawCalls.filter((call) => {
      const key = `${call.to}\n${call.consultId ?? ''}\n${call.prompt}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!calls.length) return { handled: false, response: '', delegationText: '' }
    let answers: Array<{
      from: string
      text: string
      fullText?: string
      childTaskId?: string
      sourceRunId?: string
      consultId?: string
      round?: number
      skipped?: boolean
      copyPath?: string
      copyAbsPath?: string
      copyLocation?: 'repo' | 'userdata'
    }> = []
    if (this.consultService) {
      const task = this.store.get(taskId)
      try {
        this.suspendForWait(taskId, claim, { reason: 'consult', waitingCount: calls.length })
        answers = await this.consultService.executeBatch({
          sourceTaskId: taskId,
          sourceRunId: claim.runId,
          sourceOwnerToken: claim.owner?.instance,
          sourceAgentId: task?.agentId,
          isCallerActive: () => this.isCurrentRun(claim),
          calls,
          consultMode,
          confirmSeconds: this.opts().consultConfirmSeconds ?? DEFAULT_CONSULT_CONFIRM_SECONDS,
          maxConsultsPerTask: this.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK,
          isStillActive: () => this.isCurrentRun(claim)
        })
      } finally {
        await this.resumeFromWait(taskId, claim)
      }
      if (!this.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
    } else {
      for (const call of calls) {
        if (!this.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
        const answer = await this.onConsult?.({ sourceTaskId: taskId, call, depth: consultDepth })
        if (!this.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
        if (answer?.trim()) answers.push({ from: call.to, text: answer.trim(), fullText: answer.trim() })
      }
    }
    if (!answers.length) return { handled: false, response: '', delegationText: '' }
    const delivered = await this.deliverConsultFeedback(taskId, session, answers, claim)
    if (!this.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
    if (!delivered.ok) throw turnErrorWithReason(delivered.error || '咨询回灌回合失败', delivered.endReason)
    return {
      handled: true,
      response: delivered.response,
      delegationText: delivered.delegationText
    }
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

  /** 迟到调查回灌的候选：本领队名下带调查标记、现已终局却从未送达的只读调查子单（失败/取消同样如实告知）。
   *  办公室/会议会话不适用——它们的调查只在发言回合内有意义。 */
  private undeliveredInvestigations(task: Task): Task[] {
    if (!this.supportsLateInvestigationDelivery(task)) return []
    return this.store.list().filter((child) => child.investigation === true && child.parentTaskId === task.id
      && !child.delegateDeliveredAt
      && this.isInvestigationSettled(child))
  }

  /** 迟到调查回灌的单篇原始正文（不做硬截断，由统一预算管线与无损副本承载全文） */
  private lateInvestigationRawText(child: Task): string {
    return child.status === 'done'
      ? (child.result?.trim() ? child.result : '（调查没有返回文字）')
      : `调查任务 ${child.status}：${child.error ?? '无最终报告'}`
  }

  private workerNameOf(child: Task): string {
    return (this.getTeam?.() ?? []).find((agent) => agent.id === child.agentId)?.name
      || child.title.split(':')[0]?.trim()
      || child.backend
  }

  /**
   * 阶段接力：回合文本里有 <continue>（或 MCP 模式调用了 agentdeck_handoff_phase）时在同一 Issue 创建后继执行（新会话硬切）。
   * 护栏：委派子任务不参与（生命周期归委派循环）；同 issue handoff 任务 ≥ 8 拒绝；
   * 剥掉标记防止外漏，并在结果末尾留指向。
   * 返回 handedOff：本回合是否以接力收场（true = 同回合残留的收官申报必须让位给接力）。
   */
  private handleContinue(taskId: string, task: Task, scanTexts: string[], finalText: string, claim?: RunClaim, relayRequested = false): { text: string; handedOff: boolean } {
    const issueId = task.issueId
    if (task.parentTaskId || !issueId) return { text: finalText, handedOff: false }
    // The caller normally passes the claim captured before the turn started.
    // Standalone harnesses may call this with the record they just read; that
    // record is the observation, never a freshly re-read newer Run.
    const expected: TaskExpectation = claim
      ? runCondition(claim)
      : { status: 'running', runId: task.runId, executionOwner: task.executionOwner }
    const isMcp = !!claim && this.mcpServer.hasRun(taskId, claim.runId)
    const mcpCont = isMcp ? this.mcpServer.drainHandoff(taskId, claim!.runId) : null
    const cont = mcpCont ?? (isMcp ? null : parseContinueMerged(...scanTexts))
    if (!cont) {
      // 可观测性：
      // 1) Prompt 模式下正文出现 <continue 字样但未构成有效接力（未闭合/示例复述/非末尾非 auto）→ 具名留痕；
      // 2) 用户显式点了「接力下一阶段」按钮（relayRequested）但本轮未触发接力（MCP 未调工具或误写 XML 文本、Prompt 未输出标记）→ 显式告警，不再静默落空。
      let warnText = ''
      if (!isMcp && scanTexts.some((text) => text.includes('<continue'))) {
        warnText = '⚠ 检测到 <continue> 字样但未构成有效接力（需完整闭合且位于回复末尾；不在末尾的标记必须显式 start="auto" 才走兜底），未触发'
      } else if (relayRequested) {
        if (isMcp) {
          warnText = scanTexts.some((text) => /<continue\b/i.test(text))
            ? '⚠ 本轮未触发阶段接力：当前后端使用 MCP 通道，模型仅在正文写了 <continue> 文本而未调用 agentdeck_handoff_phase 工具，未创建下一阶段任务'
            : '⚠ 本轮未触发阶段接力：模型未调用 agentdeck_handoff_phase 工具，未创建下一阶段任务'
        } else {
          warnText = '⚠ 本轮未触发阶段接力：模型未输出有效的阶段接力标记，未创建下一阶段任务'
        }
      }
      if (warnText) {
        const e = { ts: Date.now(), kind: 'status' as const, text: warnText }
        const full = this.store.appendEvent(taskId, e, expected)
        if (full) this.pushEvent(taskId, full)
      }
      return { text: finalText, handedOff: false }
    }
    const stripped = isMcp ? finalText.trim() : stripContinue(finalText)
    const note = (text: string) => {
      const e = { ts: Date.now(), kind: 'status' as const, text }
      const full = this.store.appendEvent(taskId, e, expected)
      if (full) this.pushEvent(taskId, full)
    }
    if (cont.loose) note('阶段接力标记不在回复末尾（其后仍有内容），已按显式 start="auto" 兜底解析')
    if (cont.invalidThinking) note(`⚠ 阶段接力 thinking 属性无效（${cont.invalidThinking}），仅接受 off/low/medium/high/xhigh/max，已忽略`)
    const existing = findHandoffSuccessor(this.store.list(), task)
    if (!existing && repeatsHandoffPhase(task, cont.brief)) {
      note('阶段接力已阻止：简报仍指向当前阶段，请在当前会话继续处理或等待用户回复')
      return { text: `${stripped}\n\n已阻止重复交接当前阶段，保留当前会话。`, handedOff: false }
    }
    // Cancelled handoffs are abandoned attempts and must not consume the
    // finite relay chain budget. Failed, queued, running and completed
    // handoffs remain durable chain members for audit and loop prevention.
    const chainLimit = this.opts().maxHandoffChain ?? MAX_HANDOFF_CHAIN
    const handoffCount = new Set(this.store.list().filter((t) =>
      t.issueId === task.issueId && t.trigger === 'handoff' && t.status !== 'cancelled'
    ).map((t) => t.continuesFrom ?? t.id)).size
    if (!existing && handoffCount >= chainLimit) {
      note(`⚠ 阶段接力已达上限（${chainLimit} 次），${isMcp ? '阶段接力请求' : '<continue>'} 被拒绝；请人工推进后续阶段`)
      return { text: stripped, handedOff: false }
    }
    let ok = false
    try {
      ok = !!this.onContinue?.({
        sourceTaskId: taskId,
        issueId,
        brief: cont.brief,
        start: cont.start,
        ...(cont.thinking ? { thinking: cont.thinking, thinkingSource: 'leader' as const, thinkingReason: '阶段接力指定思考强度' } : {})
      })
    } catch (e) {
      note(`⚠ 阶段接力创建失败：${e instanceof Error ? e.message : String(e)}`)
      return { text: stripped, handedOff: false }
    }
    if (!ok) {
      // 接线回归可观测：处理器未挂接（attachContinue 缺失）或拒绝建单（如源任务已不存在）。
      // 此前这里静默吞掉标记，与"agent 没输出标记"无从区分——正是硬切"看起来失效"的盲区。
      note('⚠ 阶段接力未生效：处理器未挂接或拒绝创建后继，标记已剥除')
      return { text: stripped, handedOff: false }
    }
    // P-2：阶段接力后继生效后，原任务交接票据立即作废（后继不继承原任务票据）
    this.invalidateRecoveryTicket(taskId)
    if (existing) {
      note(`阶段接力后继已存在（${existing.id}），已忽略重复交接`)
      // 接力链已在本回合表态继续：收官申报让位（handedOff=true）
      return { text: `${stripped}\n\n阶段接力后继已存在，未创建或启动新的执行。`, handedOff: true }
    }
    note(`阶段接力：下一阶段已${cont.start === 'auto' ? '排队（本阶段收尾后自动执行）' : '备好（等你启动）'}（同一 Issue 的新执行 #${handoffCount + 1}）`)
    return {
      text: `${stripped}\n\n→ 阶段接力：下一阶段已${cont.start === 'auto' ? '排队（本阶段收尾后自动执行）' : '备好（等你启动，见该 Issue 的「▶ 启动」）'}，见该 Issue 的最新执行。`,
      handedOff: true
    }
  }

  /**
   * 阶段接力显式收官（后继棒专用）：MCP 工具 agentdeck_conclude_relay / Prompt 模式
   * <relay-conclusion> 标签 → Task.relayConclusion 条件落盘 + 时间线状态事件。
   * 接力优先：本回合 handoff 生效（handedOff）时丢弃残留收官申报并剥离冲突标签，不落盘。
   * Prompt 路径同源剥离（parse/strip 同一匹配器）防止标签残渣外漏，并补发结构化协议动作。
   */
  private settleRelayConclusion(taskId: string, task: Task, handedOff: boolean, scanTexts: string[], finalText: string, claim: RunClaim): string {
    const isMcp = this.mcpServer.hasRun(taskId, claim.runId)
    const expected = runCondition(claim)
    const promptTagSeen = !isMcp && scanTexts.some((text) => text.includes('<relay-conclusion'))
    const stripPromptTag = () => (promptTagSeen && !isMcp ? stripRelayConclusion(finalText) : finalText)
    if (handedOff) {
      const discarded = isMcp ? this.mcpServer.drainRelayConclusion(taskId, claim.runId) : null
      if (discarded || promptTagSeen) {
        this.note(taskId, '同回合已登记阶段接力，收官申报以接力为准忽略', expected)
      }
      // 本回合已通过阶段接力延续链路：若此前保留着已完工收官（如 all_done 后追问又扩出新阶段），同步清除旧收官
      const current = this.store.get(taskId)
      if (current?.relayConclusion) {
        this.store.updateIf(taskId, expected, { relayConclusion: undefined })
      }
      return stripPromptTag()
    }
    // 收官语义只存在于顶层接力后继棒：委派子单生命周期归委派循环，首棒没有「整单收官」可言
    if (task.parentTaskId || !task.continuesFrom) return stripPromptTag()
    const raw = isMcp ? this.mcpServer.drainRelayConclusion(taskId, claim.runId) : parseRelayConclusionMerged(...scanTexts)
    const conclusion = normalizeRelayConclusion(raw ? { ...raw, source: isMcp ? 'mcp' : 'prompt' } : null)
    if (!conclusion) return stripPromptTag()
    const current = this.store.get(taskId)
    if (!current || !this.store.updateIf(taskId, expected, { relayConclusion: conclusion })) return stripPromptTag()
    const timeline = relayConclusionTimelineText(conclusion)
    this.note(taskId, timeline, expected)
    // Prompt 路径没有 MCP 工具回调，这里补发结构化收官动作（MCP 路径已在 onConcludeRelay 回调发过）
    if (!isMcp) {
      this.emitProtocolAction(
        taskId,
        {
          kind: 'conclude_relay',
          status: conclusion.status,
          summary: conclusion.summary,
          ...(conclusion.completedPhases?.length ? { completedPhases: conclusion.completedPhases } : {}),
          ...(conclusion.remainingPhases?.length ? { remainingPhases: conclusion.remainingPhases } : {})
        },
        timeline,
        expected
      )
    }
    return stripPromptTag()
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
        if (this.getSharedDir) await this.refreshTaskWorkspaceContext(taskId, task.workdir)
        if ((task.workdir ?? '').trim() && !task.parentTaskId && !task.council && !task.consult && !isOfficeTask(task) && !task.worktree?.sparseDirs?.length) {
          await this.refreshTaskLargeRepoHint(task)
        } else {
          this.taskLargeRepoHints.delete(taskId)
        }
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
        if (this.shuttingDown || !this.isCurrentRun(claim)) {
          throw new Error('Task execution was cancelled')
        }
        if (!this.kernel.hasActiveWatchdog(taskId)) {
          const expired = await sentinel.timeout
          throw new Error(expired.error || '回合超时')
        }
        const session = await this.executor.start(
          () => backend.start({
            idleTimeoutMs: this.backendIdleBudgetMs(taskId),
            prompt,
            workdir: this.store.backendCwd(task, backend.resumeRequiresSameCwd),
            mode: this.opts().mode,
            model: task.council?.model ?? me?.model,
            thinking: effectiveThinking,
            thinkingProtocol: me?.thinkingProtocol,
            connection: this.resolveConnection(task.agentId, task.council ? { model: task.council.model, presetId: task.council.presetId } : undefined),
            ...(systemPrompt ? { systemPrompt } : {}),
            ...(mcpEndpoint ? { mcpEndpoint } : {}),
            ...(extraMcpServers ? { extraMcpServers } : {}),
            taskId,
            resumeSessionId,
            turn: turn.stamp,
            events: channel
          }),
          sentinel.timeout,
          () => !this.shuttingDown && this.isCurrentRun(claim) && life.accepts(turn.token) && this.meetingGuardAllows(task),
          `${taskId}:${claim.runId}`
        )
        let bound: Task | undefined
        try {
          bound = this.store.updateIf(taskId, runCondition(claim), session.sessionId ? { sessionId: session.sessionId } : {})
        } catch (error) {
          await this.closeLateSession(session, claim)
          throw error
        }
        if (!bound) {
          await this.closeLateSession(session, claim)
          throw new Error('Task execution is no longer active')
        }
        // 会话安装唯一入口（六步序列；I1.1：持久绑定成功后才允许进内存表）
        this.kernel.installSession({ taskId, session, router, generation, workdir: task.workdir })
        // P-2：同 claim 重装会话后按 activeRunHandoffs 重建尚未被委派循环取走的收编等待登记
        this.rehydrateAdoptedSpawnsForRun(taskId, claim)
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
        // I2.2：回合仍归本运行且没收终态时，先提交待落盘事件再作废回合
        if (this.isCurrentRun(claim) && router.hasOpenTurn()) await this.eventPump.close(taskId)
        // 隔离回合自建会话的启动句柄同 run() 收尾清账，防 isIdle 永久 false（热更门堵死）；
        // 按捕获的运行归属判定（不依赖持久层当前状态），并撤销本回合记录（含其事件批）。
        this.kernel.dropLaunchHandleForClaim(taskId, claim)
        router.abandonTurn(turn.stamp.id)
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
    const claim = typeof expected === 'object' && expected !== null ? expected : this.claimForRun(taskId, expected)
    const installed = this.kernel.sessionOf(taskId)
    if (!claim || !this.store.matches(taskId, runCondition(claim)) || !installed) {
      return { ok: false, response: '', error: 'Task execution is no longer active' }
    }
    session = installed
    const router = this.kernel.routerOf(session)
    if (!router) return { ok: false, response: '', error: TURN_ISOLATION_REQUIRED }
    // A task owns at most one provider turn. This also prevents a delayed
    // orchestration callback from replacing the waiter for a live turn.
    const life = this.lifecycle(taskId)
    if (life.pendingResume) {
      return { ok: false, response: '', error: 'Task already has an active turn' }
    }
    let effectiveTurnOpts = turnOpts
    if (!effectiveTurnOpts?.thinking && this.doomEscalatedTasks.delete(taskId)) {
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
      // send 不阻塞裁决：立即失败（连接已死等）要马上浮出，不能干等空转上限；
      // 看门狗触发的 stop 会让 send 以 reject 收尾，统一按超时语义上报
      void session.send(outbound, turn.stamp, { ...effectiveTurnOpts, idleTimeoutMs: this.backendIdleBudgetMs(taskId) }).catch((e) => {
        // 只有这一回合自己的失败才作废它；迟到的 reject 不得连累后继回合
        router.abandonTurn(turn.stamp.id)
        const endReason = readTurnEndReason(e)
        settleTurn(
          idleFired !== undefined
            ? turnTimeoutError(idleFired)
            : { ok: false, response: '', error: e instanceof Error ? e.message : String(e), ...(endReason ? { endReason } : {}) }
        )
      })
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
    const errText = primaryResult.error ?? ''
    const preserveBgEnd = primaryResult.endReason === 'background-wait-capped' || primaryResult.endReason === 'background-wait-degraded'
    const isDisconnect = idleFired === undefined && !preserveBgEnd && (SESSION_DEAD_RE.test(errText) || errText === TURN_ISOLATION_REQUIRED)
    const allowRecovery = effectiveTurnOpts?.allowDisconnectRecovery !== false
    if (allowRecovery && isDisconnect && !hadSideEffects && this.isCurrentRun(claim)) {
      const latestTask = this.store.get(taskId)
      const backend = latestTask ? this.backends.get(latestTask.backend) : undefined
      const resumeSessionId = latestTask?.sessionId || session.sessionId
      if (backend?.supportsResume && resumeSessionId) {
        // 安全单次断链自动恢复：同 Run 复用 RunFeedbackState（不重发 agentdeck.feedback 边界事件、不切重复回合）
        this.note(taskId, '⟳ 会话连接中断（本回合无输出/工具副作用），自动重建隔离会话重试一次…', runCondition(claim))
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

  /** 执行一个任务（首回合） */
  private async run(taskId: string) {
    if (this.shuttingDown) return
    const task = this.store.get(taskId)
    if (!task || task.status !== 'queued') return
    if (!this.enforceMeetingGuard(task)) return
    this.doomWindows.forget(taskId)
    const backend = this.backends.get(task.backend)
    if (!backend) {
      this.failTask(taskId, `未知后端: ${task.backend}`)
      this.pushTask(taskId)
      return
    }
    const runId = this.newRunId(taskId)
    // Start a backend only after the queued -> running claim commits. The
    // expectation is the exact record observed when the scheduler decided to
    // dispatch: another instance (or another callback) that already claimed
    // this Task makes the claim fail, so the backend is never started twice.
    const owner = createExecutionOwner()
    const initialTransport = this.resolveDelegationTransport(backend)
    const claimed = this.store.claimRun(taskId, {
      status: 'queued',
      runId: task.runId,
      executionOwner: task.executionOwner
    }, runId, owner, {
      startedAt: Date.now(),
      endedAt: undefined,
      error: undefined,
      failure: undefined,
      // 新跑清旧收官：重跑（手动重试/自动重试）必须先抹掉上一棒的收官声明，防旧结论冒充本次交付
      ...(task.relayConclusion ? { relayConclusion: undefined } : {}),
      // 新跑防御性清残留后台等待态，防上一回合未清的横幅带入新回合
      ...(task.backgroundWait ? { backgroundWait: undefined } : {}),
      // 防御性清残留挂起态（中断/恢复残留不得带入新回合）
      ...(task.suspended ? { suspended: undefined } : {}),
      // §17.2：子单重新进入运行态时清除旧运行残留的送达戳，确保在途运行绝不带送达戳
      ...(task.parentTaskId && task.delegateDeliveredAt !== undefined ? { delegateDeliveredAt: undefined } : {}),
      ...(!task.delegationTransport ? { delegationTransport: initialTransport } : {})
    })
    if (!claimed) {
      // Nothing was started: the Task either moved on (foreign running owner is
      // never adopted) or is parked. Re-project the durable state and stop.
      this.pushTask(taskId)
      return
    }
    const claim: RunClaim = { taskId, runId, owner }
    const replacedClaim = this.kernel.claimOf(taskId)
    this.kernel.setClaim(taskId, claim)
    if (replacedClaim && replacedClaim.runId !== runId) this.notifyClaimInvalidated(replacedClaim.runId)
    type RunState = FlowState & { session?: BackendSession; result?: BackendTurnResult; errorEndReason?: BackendTurnEndReason; benign?: boolean; resolvedThinking?: ThinkingLevel; firstTurnPromise: Promise<BackendTurnResult> }
    let runFeedbackState: RunFeedbackState | undefined
    let router: SessionTurnRouter | undefined
    let state!: RunState
    let flowNodes!: FlowNode<RunState>[]
    let firstTurnState!: { turnRecord: TurnRecord; turnPromise: Promise<BackendTurnResult> }
    let sentinel!: { timeout: Promise<BackendTurnResult>; cancel: () => void }
    let failReasonPrefix: string | null = null
    // 认领成功起至 flowEngine.run 之前统一兜底（覆盖预占票据、盖戳、pushTask、recordUser 与前导准备）：
    // 任一步抛错时，先释放本 Run 按身份限定的自身资源（无论是否换手均释放，对新 Run 无副作用）；
    // 仅当本 claim 仍是当前运行时再执行任务级收尾（停看门狗、落 failed、摘 claim、对外 pushTask）。
    try {
    // P-2 B1 会话协议快照（首跑采样一次）与恢复交接票据预占（available → reserved；认领成功才预占）
    const sessionCollabProtocol = this.resolveSessionCollabProtocol(taskId, 'new')
    const reservedTicket = this.reserveRecoveryTicket(taskId, runId, backend)
    // B3 调查子单运行绑定：自动重试经 pendingAutoRetryFromRun 显式换绑；
    // 首次实际启动仅认领经 pendingInitialInvestigationRun 登记且未经取消/移动/重跑的原排队调查单
    const retryParentRunId = this.pendingAutoRetryFromRun.get(taskId)
    if (retryParentRunId) {
      this.pendingAutoRetryFromRun.delete(taskId)
      this.pendingInitialInvestigationRun.delete(taskId)
      this.runRetryOrigin.set(taskId, { runId, retryOfRunId: retryParentRunId })
      for (const snap of this.monitorManager.list('child-task')) {
        if (this.monitorManager.isAuthoritativeOwner(snap.monitorId) && (snap.lifecycle !== 'ended' || snap.end?.exit === 'capped') && snap.target.id === taskId && snap.target.runId === retryParentRunId && !snap.delivered) {
          this.monitorManager.rebindTargetRunId(snap.monitorId, retryParentRunId, runId)
        }
      }
    } else {
      this.runRetryOrigin.delete(taskId)
      if (this.pendingInitialInvestigationRun.delete(taskId) && task.investigation === true && !task.delegateDeliveredAt) {
        for (const snap of this.monitorManager.list('child-task')) {
          if (this.monitorManager.isAuthoritativeOwner(snap.monitorId) && (snap.lifecycle !== 'ended' || snap.end?.exit === 'capped') && snap.target.id === taskId && snap.target.runId === undefined && !snap.delivered) {
            this.monitorManager.bindTargetRunId(snap.monitorId, runId)
          }
        }
      }
    }
    runFeedbackState = this.openRunFeedbackState(claim, { resetArchive: !claimed.sessionId })
    // 重新进入执行：终态收尾登记重置（重跑后再终态，收尾钩子照常执行）
    this.pipeline.reopen(taskId)
    // P-1 首跑/重跑身份盖戳与跨度投影（办公室与会议豁免；指针写入带本次认领条件；失败不阻断启动）
    let userSpanStamp: RequestSpanStamp | undefined
    if (!this.isDispatchIdentityExempt(claimed)) {
      const existingSpanId = claimed.requestSpanId?.trim() || undefined
      // 任何无 parentTaskId 的顶层任务（含来源无跨度的接力/转接后继）首跑无跨度时都新建跨度；子任务保持无戳
      const isTopLevel = !claimed.parentTaskId
      const leaderCapable = this.isLeaderCapable(claimed, backend)
      let resolvedSpanId = existingSpanId
      let resolvedSegmentId = claimed.segmentId?.trim() || undefined
      let openedNewSpan = false
      let pointerOk = true
      if (!resolvedSpanId && isTopLevel) {
        resolvedSpanId = createRequestSpanId()
        resolvedSegmentId = resolvedSegmentId || deriveSegmentId(claimed.id)
        openedNewSpan = true
        try {
          pointerOk = Boolean(this.store.updateIf(taskId, runCondition(claim), {
            requestSpanId: resolvedSpanId,
            segmentId: resolvedSegmentId
          }))
        } catch {
          pointerOk = false
        }
      } else if (resolvedSpanId && !resolvedSegmentId) {
        resolvedSegmentId = deriveSegmentId(claimed.id)
        try {
          this.store.updateIf(taskId, runCondition(claim), { segmentId: resolvedSegmentId })
        } catch {}
      }
      if (resolvedSpanId && pointerOk) {
        const segmentIdForLedger = resolvedSegmentId || deriveSegmentId(claimed.id)
        this.mutateDispatchLedgerBestEffort(
          taskId,
          resolvedSpanId,
          (ledger) => openRequestSpan(ledger, {
            id: resolvedSpanId!,
            segmentId: segmentIdForLedger,
            origin: openedNewSpan ? 'create' : 'inherited',
            ...(claimed.trigger ? { trigger: claimed.trigger } : {}),
            openedAt: Date.now(),
            openedRunId: runId,
            leaderCapable,
            ...(openedNewSpan && sessionCollabProtocol === 'b1' && this.isMcpLeaderForCollabSpan(claimed, backend) ? { collabProtocol: 'b1' as const } : {})
          }),
          { notify: false, leaderCapable, exempt: false, runId }
        )
        userSpanStamp = this.buildRequestSpanStamp(resolvedSpanId, openedNewSpan, leaderCapable)
      }
    }
    if (claimed.parentTaskId && claimed.dispatchId) {
      this.recordChildDispatchAttempt(claimed, runId, 'run', { isAutoRetry: Boolean(retryParentRunId) })
    }
    this.pushTask(taskId)
    failReasonPrefix = '启动日志持久化失败'
    this.recordUser(taskId, task.prompt, runCondition(claim), userSpanStamp)
    failReasonPrefix = null
    const runGen = this.bumpTurnGen(taskId)
    // 本会话的回合路由器：会话级通道只负责把回调交给它，归属判定集中在路由器里
    const localRouter = new SessionTurnRouter()
    router = localRouter
    const channel = this.sessionChannel(localRouter)

    // 首回合完成信号（封装为可重建工厂：原生 Fork 失败自动回退快照时可安全切换为全新回合身份）
    const openFirstTurn = () => {
      let resolveTurn!: (v: BackendTurnResult) => void
      const turnPromise = new Promise<BackendTurnResult>((resolve) => {
        resolveTurn = resolve
      })
      const turnRecord = this.openTurn(taskId, localRouter, claim, runGen, undefined, (r) => resolveTurn(r))
      return { turnRecord, turnPromise }
    }
    // agent 身份注入与平台认知分层：
    // - systemPromptMode='native'（claude/codex）：Host Framing + 人设走原生系统/开发者提示层，免疫自动压缩；
    // - delegationTransport='mcp'（claude/codex/zcode）：MCP initialize.instructions 携带 Host Framing，
    //   首条消息改用瘦身版 MCP 约定（无 XML 语法墙），且不武装正文 XML 嗅探；
    // - 其余后端走 Prompt 兜底，Host Framing 前置在【任务】之前以兼容既有解析契约。
    if (this.getSharedDir) {
      await this.refreshTaskWorkspaceContext(taskId, task.workdir)
    }
    if ((task.workdir ?? '').trim() && !task.parentTaskId && !task.council && !task.consult && !isOfficeTask(task) && !task.worktree?.sparseDirs?.length) {
      await this.refreshTaskLargeRepoHint(task)
    } else {
      this.taskLargeRepoHints.delete(taskId)
    }
    const hostCtx = this.resolveHostContext(task, backend)
    const { me, team, office, isLeader, isWorker } = hostCtx
    const nativeSystemPrompt = this.buildNativeSystemPrompt(task, backend)
    // 统一家族坐标（接力链棒次/链头 + familyId）：首条消息注入原始总任务坐标与家族备注时复用
    const familyMeta = this.resolveTaskFamilyMeta(task)
    let memoryBlock = ''
    if (this.getSharedDir && task.workdir.trim()) {
      try {
        const memoryItems = await getWorkspaceMemoryIndex(this.getSharedDir(), task.workdir)
        memoryBlock = buildWorkspaceMemoryIndexBlock(memoryItems, hostCtx.transport, {
          readOnly: hostCtx.roleKind === 'worker' || hostCtx.roleKind === 'council' || hostCtx.roleKind === 'consult'
        })
      } catch (err) {
        console.warn('[TaskRunner] Failed to load workspace memory index', err)
      }
    }
    const assembleStandardPrompt = (bodyText: string) => {
      const structuredTask = isWorker && (bodyText.startsWith('【只读协作约定】\n') || bodyText.startsWith('【子任务指令】\n'))
      const taskBody = structuredTask ? bodyText : `【任务】\n${bodyText}`
      let assembled: string
      if (hostCtx.sysMode === 'native') {
        assembled = taskBody
      } else if (hostCtx.transport === 'mcp') {
        const brief = buildFallbackMcpBrief({
          agent: hostCtx.framingAgent, team, roleKind: hostCtx.roleKind,
          workspaceKind: hostCtx.workspaceKind, transport: 'mcp', workspaceKey: hostCtx.workspaceKey,
          readOnlyWorkspace: hostCtx.readOnlyWorkspace,
          canReadParentTask: !!hostCtx.parents,
          hasWorkspaceMemory: !!this.getSharedDir && !!task.workdir.trim(), userRules: hostCtx.activeRules,
          hasInvestigation: hostCtx.hasInvestigation,
          ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
          autoMergeToBase: this.opts().autoMergeToBase === true,
          largeRepoHint: this.taskLargeRepoHints.get(taskId),
          collabProtocol: sessionCollabProtocol
        })
        assembled = `${brief}\n\n${taskBody}`
      } else {
        const fallbackFraming = buildHostFraming({
          agent: hostCtx.framingAgent,
          team,
          roleKind: hostCtx.roleKind,
          workspaceKind: hostCtx.workspaceKind,
          readOnlyWorkspace: hostCtx.readOnlyWorkspace,
          transport: 'prompt',
          canHandoff: hostCtx.canHandoff,
          canConcludeRelay: hostCtx.canConcludeRelay,
          canReadParentTask: !!hostCtx.parents,
          familyNotePermission: this.familyNotesPort ? hostCtx.familyNotePermission : 'none',
          maxRounds: hostCtx.maxRounds,
          workspaceKey: hostCtx.workspaceKey,
          consultEnabled: hostCtx.consultEnabled,
          explicitConsultantsOnly: hostCtx.explicitConsultantsOnly,
          hasWorkspaceMemory: !!this.getSharedDir && !!task.workdir.trim(),
          hasTeamEvolution: !!this.teamEvolution,
          hasInnerCouncil: hostCtx.canConveneCouncil,
          hasBorrow: hostCtx.canBorrow,
          ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
          userRules: hostCtx.activeRules,
          includePersona: false,
          largeRepoHint: this.taskLargeRepoHints.get(taskId),
          autoMergeToBase: this.opts().autoMergeToBase === true,
          collabProtocol: sessionCollabProtocol
        })
        assembled = hostCtx.framingAgent
          ? `${fallbackFraming}\n\n${buildAgentPrompt(hostCtx.framingAgent, bodyText, team, { structuredTask })}`
          : `${fallbackFraming}\n\n${taskBody}`
      }
      if (task.handoff) assembled = `${assembled}\n\n${task.transfer ? transferContextBlock(task.handoff) : handoffNoteBlock(task.handoff)}`
      if (isLeader && me && hostCtx.subs.length > 0) {
        const block = hostCtx.transport === 'mcp'
          ? buildMcpDelegationBlock(me, team, {
              workspaceKey: hostCtx.workspaceKey,
              consultEnabled: hostCtx.canConsult,
              explicitConsultantsOnly: hostCtx.explicitConsultantsOnly,
              hasInvestigation: hostCtx.hasInvestigation,
              ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}),
              collabProtocol: sessionCollabProtocol
            })
          : buildDelegationBlock(me, team, { workspaceKey: hostCtx.workspaceKey, consultEnabled: hostCtx.consultEnabled, explicitConsultantsOnly: hostCtx.explicitConsultantsOnly, ...(hostCtx.extraSubs.length ? { extraSubordinates: hostCtx.extraSubs } : {}) })
        if (block) assembled = `${assembled}\n\n${block}`
      }
      // 阶段接力协议（仅支持接力的任务注入，即非子单、非办公室且关联了 Issue）
      if (hostCtx.canHandoff) {
        const protocol = hostCtx.transport === 'mcp'
          ? buildMcpContinueBlock(hostCtx.canConcludeRelay, !!this.familyNotesPort && hostCtx.familyNotePermission === 'manage')
          : CONTINUE_BLOCK
        assembled = `${assembled}\n\n${protocol}`
      }
      if (!isWorker && task.continuesFrom) {
        const receiveCue = hostCtx.transport === 'mcp' ? MCP_HANDOFF_RECEIVE_CUE : HANDOFF_RECEIVE_CUE
        assembled = `${assembled}\n\n${task.transfer ? buildTransferReceiveCue(task.transfer) : receiveCue}`
        if (task.manualStartConfirmedAt && Number.isFinite(task.manualStartConfirmedAt)) assembled = `${assembled}\n\n${HANDOFF_START_CONFIRMED_CUE}`
        // 原始总任务坐标（跨棒全盘保真）：链头存在才注入，防止多次传话丢失首棒全貌
        if (familyMeta.originTask) {
          assembled = `${assembled}\n\n${buildRelayOriginContextBlock({
            stageIndex: familyMeta.stageIndex,
            originTitle: familyMeta.originTask.title,
            originPromptExcerpt: familyMeta.originTask.prompt,
            ...(familyMeta.previousStages.length > 1 ? { previousStages: familyMeta.previousStages.slice(1) } : {})
          })}`
        }
      }
      if (memoryBlock) assembled = `${assembled}\n\n${memoryBlock}`
      // 家族临时备注首条注入（为空零开销）：无论是否有条目都记账当前版本——
      // 记 0 之后运行中从 0→1 的首条新增才能触发增量同步
      if (this.familyNotesPort && familyMeta.familyId) {
        const snapshot = this.familyNotesPort.snapshot(familyMeta.familyId)
        const block = buildFamilyNotesBlock(snapshot.notes, hostCtx.familyNotePermission)
        if (block) assembled = `${assembled}\n\n${block}`
        this.injectedFamilyNoteVersion.set(taskId, snapshot.version)
      }
      return assembled
    }
    const sourceTask = task.forkedFromTaskId ? this.store.get(task.forkedFromTaskId) : undefined
    const sourceLabel = sourceTask?.title || task.forkedFromIssueId || task.forkedFromTaskId || '原任务'
    const isFreshForkLaunch = !!task.forkedFromTaskId && !task.sessionId
    const wantNativeFork = isFreshForkLaunch && !!task.forkFromSessionId && backend.supportsFork === true
    const buildSnapshotTaskPrompt = () => {
      const sourceEvents = task.forkedFromTaskId ? this.store.readEvents(task.forkedFromTaskId) : []
      const snapshotSummary = buildForkSnapshotContext(sourceTask, undefined, sourceEvents)
      return assembleStandardPrompt(buildForkSnapshotPrompt(snapshotSummary, task.prompt, sourceLabel))
    }
    let prompt: string
    if (wantNativeFork) {
      prompt = assembleStandardPrompt(buildForkNativePrompt(task.prompt, sourceLabel))
    } else if (isFreshForkLaunch) {
      prompt = buildSnapshotTaskPrompt()
      this.note(taskId, `🔀 上下文快照派生模式（Fork 自「${sourceLabel}」，原会话未受影响）`, runCondition(claim))
    } else {
      prompt = assembleStandardPrompt(task.prompt)
    }
    // 前导准备完成：执行仍归本 claim 才占用首回合身份；已换手就直接让位（不开回合、
    // 不写启动句柄），把持久层状态留给替换执行。
    if (!this.isCurrentRun(claim)) {
      this.releaseReservedRecoveryTicket(taskId, runId)
      return
    }
    firstTurnState = openFirstTurn()
    // 领队会话武装台账：Prompt 模式启用流式正文 XML 嗅探，MCP 模式仅初始化台账、不扫正文 XML
    if (isLeader) this.armDelegateSniffer(taskId, { sniffText: hostCtx.transport !== 'mcp' })
    this.activeMeetingTurns.set(taskId, false)

    // 看门狗在 backend.start 之前武装：握手/建会话阶段挂死同样按空转判败并可硬杀，
    // 不再永久卡住 running 状态与并发槽；启动期间的线级心跳照常续命
    sentinel = this.idleSentinel(taskId)
    // 实际运行走执行流节点（Start→Running→Finalize）：主路径与续聊/隔离回合同构，
    // 节点在途账接管线账本（`${taskId}:node:*`）；原 try/catch/finally 语义逐条映射——
    // 良性早退（绑定换手/回合失效）用协作中断表达，真错误走流错误路径（关会话+落败
    // +自动重试），外层 finally 映射到流级 onFlowEnd 端口。
    state = { firstTurnPromise: firstTurnState.turnPromise }
    const needsTriage = !(task.thinking && isThinkingLevel(task.thinking))
      && !task.skipTriage
      && !task.council
      && !task.consult
      && !office
      && me?.thinking === 'auto'
      && !!backend.thinkingSwitchMode
      && backend.thinkingSwitchMode !== 'none'
      && !!this.triageAssessor
    if (!needsTriage) {
      state.resolvedThinking = resolveStaticThinking(task, me)
      if (task.thinking && isThinkingLevel(task.thinking) && task.thinkingSource && task.thinkingSource !== 'agent') {
        this.note(taskId, `思考强度：${THINKING_LABEL[task.thinking]}${task.thinkingReason ? `（${task.thinkingReason}）` : ''}`, runCondition(claim))
      }
    }
    const ports: ExecutionPorts<RunState> = {
      routeThinking: async (ctx) => {
        const latest = this.store.get(taskId) ?? task
        const kind: TriageAssessInput['kind'] = latest.parentTaskId
          ? 'delegate'
          : latest.goalId
            ? 'goal'
            : latest.continuesFrom
              ? 'handoff'
              : 'task'
        let res: TriageAssessResult
        try {
          res = await this.triageAssessor!({
            prompt: latest.prompt,
            handoff: latest.handoff,
            agentId: latest.agentId,
            workdir: latest.workdir,
            kind
          })
        } catch (err) {
          res = { ok: false, error: err instanceof Error ? err.message : String(err), fallback: 'medium' }
        }
        this.touchWatchdog(taskId)
        if (!this.isCurrentRun(claim)) {
          state.benign = true
          ctx.interrupted = { reason: '分诊返回时执行已换手' }
          return
        }
        if (res.ok) {
          const { level, reason } = res.decision
          state.resolvedThinking = level
          this.store.updateIf(taskId, runCondition(claim), {
            thinking: level,
            thinkingSource: 'triage',
            thinkingReason: reason
          })
          this.note(taskId, `思考强度：${THINKING_LABEL[level]}（分诊师：${reason}）`, runCondition(claim))
          this.pushTask(taskId)
        } else {
          const level = res.fallback
          const reason = res.error.slice(0, 120)
          state.resolvedThinking = level
          this.store.updateIf(taskId, runCondition(claim), {
            thinking: level,
            thinkingSource: 'fallback',
            thinkingReason: reason
          })
          this.note(taskId, `思考强度：${THINKING_LABEL[level]}（分诊降级：${reason}）`, runCondition(claim))
          this.pushTask(taskId)
        }
      },
      start: async (ctx) => {
        let launchTask = this.store.get(taskId) ?? task
        let effectiveNativeSystemPrompt = nativeSystemPrompt
        const needsBaselineCheck = Boolean(
          getResumableIntegrationBranch(launchTask.integration)
          || (launchTask.worktree && isIntegrationBranch(launchTask.worktree.branch))
        )
        if (needsBaselineCheck && !launchTask.council && !isOfficeTask(launchTask)) {
          const baseline = await this.ensureTaskIntegrationBaseline(taskId, launchTask, claim)
          if (!baseline.ok) {
            if (baseline.staleRun || !this.isCurrentRun(claim)) {
              state.benign = true
              ctx.interrupted = { reason: baseline.error }
              return
            }
            throw new Error(baseline.error)
          }
          launchTask = baseline.task
          if (baseline.materialized) {
            if (this.getSharedDir) await this.refreshTaskWorkspaceContext(taskId, launchTask.workdir)
            if (!this.isCurrentRun(claim)) {
              state.benign = true
              ctx.interrupted = { reason: '集成分支就绪后执行已换手' }
              return
            }
            effectiveNativeSystemPrompt = this.buildNativeSystemPrompt(launchTask, backend)
          }
        }
        const effectiveThinking = state.resolvedThinking ?? resolveStaticThinking(launchTask, me)
        // 非 MCP 后端零额外 microtask 让出，保持 claimRun 后立即同步进入 backend.start
        const mcpEndpoint = hostCtx.transport === 'mcp'
          ? await this.prepareMcpEndpoint(taskId, claim, backend, 'new')
          : undefined
        const extraMcpServers = this.resolveSessionExtraMcp(taskId, launchTask, me, backend, runCondition(claim), true)
        // 带 sessionId 的自动重试：仅当上一轮已有真实模型输出/工具进展时才改发精简续跑指令，
        // 若零进展即失败（如首调即 429）仍发完整 prompt 确保任务指令不丢失。
        const isResumingRetry = !!task.sessionId && (task.attempt ?? 0) >= 1 && backend.supportsResume
        const hasPriorProgress = isResumingRetry
          && this.store.readEvents(taskId).some((e) => e.kind === 'text' || e.kind === 'tool' || e.kind === 'final')
        const runRecoveryNotice = this.buildRunRecoveryNoticePreview(taskId, claim, reservedTicket, retryParentRunId)
        const launchPrompt = (hasPriorProgress
          ? '【系统·自动重试续跑】上一回合因瞬态错误中断，请基于当前会话已有进度继续完成原任务，不要从头重复已完成步骤。'
          : prompt) + runRecoveryNotice
        let nativeProducedOutput = false
        let usedNativeFork = wantNativeFork
        const attemptEvents: BackendSessionEvents = usedNativeFork
          ? {
              ...channel,
              onEvent: (event, turn) => {
                if (event.kind === 'text' || event.kind === 'tool' || (event.kind === 'final' && !!event.text?.trim())) {
                  nativeProducedOutput = true
                }
                channel.onEvent(event, turn)
              }
            }
          : channel
        const startSession = async (promptText: string, forkSid: string | undefined, turnRecord: TurnRecord, events: BackendSessionEvents) => {
          if (this.shuttingDown || !this.isCurrentRun(claim)) {
            throw new Error('Task execution was cancelled')
          }
          if (!this.kernel.hasActiveWatchdog(taskId)) {
            const expired = await sentinel.timeout
            throw new Error(expired.error || '回合超时')
          }
          return this.executor.start(
            () => backend.start({
              idleTimeoutMs: this.backendIdleBudgetMs(taskId),
              prompt: promptText,
              workdir: this.store.backendCwd(launchTask, backend.resumeRequiresSameCwd),
              mode: this.opts().mode,
              model: task.council?.model ?? me?.model,
              thinking: effectiveThinking,
              thinkingProtocol: me?.thinkingProtocol,
              connection: this.resolveConnection(task.agentId, task.council ? { model: task.council.model, presetId: task.council.presetId } : undefined),
              ...(effectiveNativeSystemPrompt ? { systemPrompt: effectiveNativeSystemPrompt } : {}),
              ...(mcpEndpoint ? { mcpEndpoint } : {}),
              ...(extraMcpServers ? { extraMcpServers } : {}),
              taskId,
              // 自动重试第 1 次带会话续跑（maybeAutoRetry 故意保留 sessionId）：从失败处接着干，
              // 不再整任务从头重来；新建分叉任务首回合走 forkFromSessionId（与 resumeSessionId 互斥）
              resumeSessionId: task.sessionId || undefined,
              ...(forkSid ? { forkFromSessionId: forkSid } : {}),
              turn: turnRecord.stamp,
              events
            }),
            sentinel.timeout,
            // The accept check captures this Run's claim: a start that resolves
            // after an external replacement (another instance, explicit cancel)
            // must be rejected, not installed under the newer Run.
            () => !this.shuttingDown && this.isCurrentRun(claim)
              && this.lifecycle(taskId).accepts(turnRecord.token) && this.meetingGuardAllows(task),
            `${taskId}:${claim.runId}`
          )
        }
        let session: BackendSession
        try {
          session = await startSession(launchPrompt, usedNativeFork ? task.forkFromSessionId : undefined, firstTurnState.turnRecord, attemptEvents)
        } catch (err) {
          if (!usedNativeFork || nativeProducedOutput || !this.isCurrentRun(claim)) throw err
          usedNativeFork = false
          const reason = err instanceof Error ? err.message : String(err)
          this.note(taskId, `⚠ 原生会话 Fork 失败（${reason.slice(0, 160)}），已自动回退为上下文快照模式启动`, runCondition(claim))
          this.store.updateIf(taskId, runCondition(claim), { forkMode: 'snapshot', forkFromSessionId: undefined })
          this.pushTask(taskId)
          firstTurnState = openFirstTurn()
          state.firstTurnPromise = firstTurnState.turnPromise
          const fallbackPrompt = buildSnapshotTaskPrompt() + runRecoveryNotice
          session = await startSession(fallbackPrompt, undefined, firstTurnState.turnRecord, channel)
        }
        if (usedNativeFork && session.sessionId) {
          this.note(taskId, `🔀 已从「${sourceLabel}」原生 Fork 新会话（原会话未受影响）`, runCondition(claim))
        }
        // The durable session binding is the commit point. Only a session whose
        // conditional write succeeded may be installed in memory: a start whose
        // Run was replaced while it was pending is closed as-is and never keeps
        // the scheduler slot waiting for its turn.
        let bound: Task | undefined
        try {
          bound = this.store.updateIf(taskId, runCondition(claim), session.sessionId ? { sessionId: session.sessionId } : {})
        } catch (error) {
          await this.closeLateSession(session, claim)
          throw error
        }
        if (!bound) {
          await this.closeLateSession(session, claim)
          if (!this.isCurrentRun(claim)) {
            state.benign = true
            ctx.interrupted = { reason: '会话绑定失败：执行已换手' }
            return
          }
          throw new Error('会话绑定失败：执行归属已变化')
        }
        // 会话安装唯一入口（六步序列；I1.1：持久绑定成功后才允许进内存表）
        this.kernel.installSession({ taskId, session, router: localRouter, generation: runGen, workdir: launchTask.workdir })
        // P-2：会话启动成功后立即提交恢复收编（若启动期间首个 MCP 工具已触发，此处幂等跳过）
        this.ensureRecoveryAdoptedForRun(taskId, claim)
        state.session = session
      },
      runTurn: async (ctx) => {
        // 首回合由同一哨兵继续护送：长时间无任何进展先停回合再判失败，不再无限等待
        try {
          state.result = await Promise.race([state.firstTurnPromise, sentinel.timeout])
        } finally {
          sentinel.cancel()
        }
        if (!this.isCurrentRun(claim)) {
          state.benign = true
          ctx.interrupted = { reason: '回合已失效' }
        }
      },
      finalize: async () => {
        const session = state.session as BackendSession
        const r = state.result as BackendTurnResult
        if (r.ok) {
          // 领队：进入委派循环（截获 <delegate> 标记 → 并行子任务 → 回灌 → 继续）
          // 0.7.0 起 worker 也可以是子领队（带 subordinates 即生效；delegate 内有防环与层级/预算闸）
          const finalText = await this.completeTurn(taskId, session, r, claim)
          if (this.store.matches(taskId, runIdentity(claim, { status: 'done' })) && this.opts().notify) this.notify(task, '完成', finalText)
        } else {
          const endReason = r.endReason
          const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
          if (preserveBgSession) {
            // M4 I06/I07：后台等待触顶或监测降级只释放逻辑等待，绝不走 closeSession/stop/close 树杀仍在跑的后台子进程，也绝不自动重试
            await this.eventPump.close(taskId)
            this.kernel.clearRetry(taskId)
          } else {
            await this.closeSession(taskId, runIdentity(claim))
          }
          if (this.failTask(taskId, r.error || '回合失败', claim, endReason ? { endReason } : undefined)) {
            if (!preserveBgSession) this.maybeAutoRetry(taskId, claim)
            this.notifyFailure(taskId, task, r.error || '')
          }
        }
      }
    }
    flowNodes = needsTriage
      ? [new RouteThinkingNode(ports), new StartNode(ports), new RunningNode(ports), new FinalizeNode(ports)]
      : [new StartNode(ports), new RunningNode(ports), new FinalizeNode(ports)]
    } catch (error) {
      // 认领后至执行流前任一步抛错：按身份限定且对新 Run 无副作用的自身资源（首回合路由、瞬态账、
      // 票据预占、反馈态、启动句柄）无论是否换手均释放；任务级收尾（停看门狗、落 failed、摘 claim、
      // 对外 pushTask）仅在仍持本 claim 时执行。
      const msg = error instanceof Error ? error.message : String(error)
      const fullError = failReasonPrefix ? `${failReasonPrefix}：${msg}` : msg
      router?.abandonOpen()
      this.clearRunDispatchTransientState(taskId, runId)
      this.releaseReservedRecoveryTicket(taskId, runId)
      if (runFeedbackState) this.closeRunFeedbackState(taskId, runFeedbackState, true)
      else this.closeRunFeedbackState(taskId, claim.runId, true)
      this.kernel.dropLaunchHandleForClaim(taskId, claim)
      if (this.isCurrentRun(claim)) {
        this.disarmWatchdog(taskId)
        try { this.failTask(taskId, fullError, claim) }
        catch (failure) { console.error('[TaskRunner] Could not persist launch preparation failure', failure) }
        this.kernel.dropClaimIfCurrent(taskId, claim)
        try { this.pushTask(taskId) }
        catch (pushErr) { console.error('[TaskRunner] Failed to push launch preparation failure', taskId, pushErr) }
      }
      return
    }
    const flow = await this.flowEngine.run<RunState>(taskId, flowNodes, state, {
      onFlowEnd: async (_ctx, error) => {
        if (error !== undefined) state.errorEndReason = readTurnEndReason(error)
        sentinel.cancel()
        this.runMergeTrackers.delete(taskId)
        this.activeMeetingTurns.delete(taskId)
        this.clearRunDispatchTransientState(taskId, claim.runId)
        this.releaseReservedRecoveryTicket(taskId, claim.runId)
        this.childSpawner.clearAcceptSnapshotsForTask(taskId, claim.runId)
        const currentHandoff = this.activeRunHandoffs.get(taskId)?.runId === claim.runId ? this.activeRunHandoffs.get(taskId) : undefined
        if (error === undefined || state.benign) {
          this.cleanupConsumedRecoveryTicket(taskId, claim.runId, currentHandoff?.consumedTicket)
          if (currentHandoff) this.activeRunHandoffs.delete(taskId)
        }
        this.mcpServer.deactivateRun(taskId, claim.runId)
        if (runFeedbackState) this.closeRunFeedbackState(taskId, runFeedbackState)
        this.closeRunFeedbackState(taskId, claim.runId)
        this.store.flushEvents(taskId)
        // I2.2 时序不变量：回合仍归本运行且没收终态时，先提交待落盘事件再作废回合。
        // 否则启动失败路径（如自动重试前的 429）已接受的进展事件会随批次作废被丢弃，
        // hasPriorProgress 失效、续跑改发完整首轮 prompt。归属已换手时不动新运行的批次。
        if (this.isCurrentRun(claim) && router?.hasOpenTurn()) await this.eventPump.close(taskId)
        // 按捕获的运行身份清启动句柄（delayMs===0 自动重试会先清 runId，旧的
        // store.matches 守卫会失效导致漏清 → isIdle 永久 false）；并撤销首回合记录。
        this.kernel.dropLaunchHandleForClaim(taskId, claim)
        router?.abandonTurn(firstTurnState.turnRecord.stamp.id)
        // 生命周期收尾：仍归本运行且残留挂起态（异常退出未走 onWaitEnd）则清除
        if (this.isCurrentRun(claim) && this.store.get(taskId)?.suspended) {
          this.store.updateIf(taskId, runCondition(claim), { suspended: undefined })
        }
        try { this.pushTask(taskId) }
        catch (pushErr) { console.error('[TaskRunner] Failed to push task on flow end', taskId, pushErr) }
      }
    })
    if (state.benign) return
    if (flow.error !== undefined) {
      // 原 try/catch 的 catch 段：归属不在则静默让位（同时清理本 Run 消费的 consumed 票据，不动新 Run 票据），
      // 否则关会话+落败+自动重试+失败通知（后台触顶/降级保留会话且禁重试）
      if (!this.isCurrentRun(claim)) {
        const staleHandoff = this.activeRunHandoffs.get(taskId)?.runId === runId ? this.activeRunHandoffs.get(taskId) : undefined
        this.cleanupConsumedRecoveryTicket(taskId, runId, staleHandoff?.consumedTicket)
        if (staleHandoff) this.activeRunHandoffs.delete(taskId)
        return
      }
      const msg = flow.error
      const endReason = state.errorEndReason ?? readTurnEndReason(state.result)
      const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
      if (preserveBgSession) {
        await this.eventPump.close(taskId)
        this.kernel.clearRetry(taskId)
      } else {
        await this.closeSession(taskId, runIdentity(claim))
      }
      if (this.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)) {
        if (!preserveBgSession) this.maybeAutoRetry(taskId, claim)
        this.notifyFailure(taskId, task, msg)
      }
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
    if (!this.meetingGuardAllows(task)) return
    const failure = task.failure
    const maxAttempts = this.opts().maxRetryAttempts ?? 2
    const decision = decideRetry(task, failure, maxAttempts, this.opts().retryBackoffMs)
    if (!decision.retry || !failure) return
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
      if (!current || !this.meetingGuardAllows(current)) return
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
      if (failedRun.runId) this.pendingAutoRetryFromRun.set(taskId, failedRun.runId)
      if (claim) this.kernel.dropClaim(taskId)
      const full = this.store.appendEvent(taskId, {
        ts: Date.now(),
        kind: 'status',
        text: `⟳ 自动重试 ${next}/2（${failure.title}）${fresh ? '· 新会话' : '· 续会话'}${escalated ? ` · 思考升档→${THINKING_LABEL[escalated]}` : ''}${goalBudget}`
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
        text: `⟳ ${failure.title}：退避 ${Math.round(delayMs / 1000)}s 后自动重试 ${next}/2（${fresh ? '新会话' : '续会话'}）${goalBudget}`
      }, failedRun)
      if (full) this.pushEvent(taskId, full)
      this.pushTask(taskId)
      const timer = setTimeout(schedule, delayMs)
      this.kernel.armRetryTimer(taskId, timer)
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

  /** 首回合启动与追问共用的集成基线核验/按需物化守卫：
   *  1. 若任务仍挂着已归池/被复用/丢失的托管集成 worktree，先安全回退到 repoDir 并摘除陈旧引用；
   *  2. 若存在活跃的独立集成分支（含接力继承与大仓延迟检出），区分「当前目录已检出目标分支」「可安全物化」「被占用或无法核验」；
   *     最后一种 fail-closed 明确报错，阻止在错误基线（如 main）上静默继续执行。 */
  private async ensureTaskIntegrationBaseline(
    taskId: string,
    initialTask: Task,
    claim: RunClaim
  ): Promise<{ ok: true; task: Task; materialized: boolean } | { ok: false; error: string; staleRun?: boolean }> {
    let activeTask = initialTask
    let materialized = false

    if (
      activeTask.worktree
      && isIntegrationBranch(activeTask.worktree.branch)
      && sameWorktreePath(activeTask.workdir, activeTask.worktree.path)
      && activeTask.worktree.repoDir
      && !verifyManagedIntegrationWorktreeSync(activeTask.worktree)
    ) {
      const recovered = this.store.updateIf(taskId, runCondition(claim), {
        workdir: activeTask.worktree.repoDir,
        worktree: undefined
      })
      if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
      if (recovered) {
        activeTask = recovered
        materialized = true
        this.pushTask(taskId)
      }
    }

    const integrationBranch = getResumableIntegrationBranch(activeTask.integration)
    if (!integrationBranch || activeTask.council || isOfficeTask(activeTask)) {
      return { ok: true, task: activeTask, materialized }
    }

    const worktreeAligned = Boolean(
      activeTask.worktree
      && activeTask.worktree.branch === integrationBranch
      && fs.existsSync(activeTask.worktree.path)
      && sameWorktreePath(activeTask.workdir, activeTask.worktree.path)
    )
    if (worktreeAligned) {
      return { ok: true, task: activeTask, materialized }
    }

    if (activeTask.workdir && fs.existsSync(activeTask.workdir)) {
      const cur = await probeCurrentBranch(activeTask.workdir)
      if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
      if (cur.ok && cur.branch === integrationBranch) {
        return { ok: true, task: activeTask, materialized }
      }
    }

    const repoDir = activeTask.worktree?.repoDir || (await resolveRepositoryRoot(activeTask.workdir))
    if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (!repoDir) {
      return { ok: false, error: `无法定位集成分支 ${integrationBranch} 所属仓库，已阻止在错误基线上执行` }
    }
    const branchProbe = await probeBranchExists(repoDir, integrationBranch)
    if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (!branchProbe.ok) {
      return { ok: false, error: `无法核验集成分支 ${integrationBranch} 是否存在（${branchProbe.reason}），已阻止在错误基线上执行，请重试` }
    }
    if (!branchProbe.exists) {
      return { ok: true, task: activeTask, materialized }
    }
    if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }

    const checked = await isBranchCheckedOut(repoDir, integrationBranch)
    if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
    if (!checked.ok) {
      return { ok: false, error: `无法核验集成分支 ${integrationBranch} 的检出状态，已阻止在错误基线上执行，请重试` }
    }
    if (checked.checkedOut) {
      return { ok: false, error: `集成分支 ${integrationBranch} 正被其他工作树占用，已阻止在错误基线上执行；请先释放占用工作树后再重试` }
    }

    const wt = await createWorktreeAtBranch(repoDir, `task-${taskId}-integrated`, integrationBranch, taskId, {
      allowPoolReuse: true,
      monitor: {
        manager: this.monitorManager,
        identity: { taskId, runId: claim.runId },
        targetId: `task-${taskId}-integrated`,
        targetLabel: `按需集成工作树 ${integrationBranch}`,
        isCallerActive: () => this.isCurrentRun(claim),
        onMonitorEvent: (event, meta?: WorktreeBuildMonitorEventMeta) => {
          const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
          this.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? runIdentity(claim) : runCondition(claim))
        }
      }
    })
    if (!wt) {
      if (!this.isCurrentRun(claim)) return { ok: false, error: '回合已失效', staleRun: true }
      return { ok: false, error: `无法按需检出集成分支 ${integrationBranch} 的工作树，已阻止在错误基线上执行` }
    }

    const auditIntegrationReclaim = async (cause: 'user-stop' | 'caller-inactive' | 'persist-failed', label: string) => {
      let reason = ''
      let rec: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
      try {
        rec = await reclaimWorktree(wt.path, { expectedOwnerTaskId: taskId, expectedGenerationId: wt.metadata.generationId })
        if (!rec.ok) reason = `回收结果 ${rec.status}：${rec.reason ?? '未知原因'}`
      } catch (error) {
        reason = `回收异常：${error instanceof Error ? error.message : String(error)}`
      }
      const ownership = reason && /owner|generation|pointer|not owned|mismatch/i.test(reason) ? 'foreign' as const : 'owned' as const
      const residue = rec?.residue?.length ? rec.residue : (reason ? [`目录 ${wt.path}`] : [])
      emitWorktreeCleanupVerificationEvent({
        manager: this.monitorManager,
        onMonitorEvent: (event) => this.emitHostMonitorEvent(taskId, event, runIdentity(claim)),
        sourceMonitorId: wt.monitorId,
        targetId: `task-${taskId}-integrated`,
        targetLabel: `按需集成工作树 ${integrationBranch}`,
        runId: claim.runId,
        cause,
        report: {
          cleaned: !reason,
          ownership,
          residue,
          summary: !reason
            ? `${label}，已核验归属并回收按需集成工作树（集成分支 ${integrationBranch} 保留），无残留`
            : `${label}，按需集成工作树回收存在残留（${reason}），现场保留`
        }
      })
    }

    if (!this.isCurrentRun(claim)) {
      const cause = this.store.get(taskId)?.status === 'cancelled' ? 'user-stop' as const : 'caller-inactive' as const
      await auditIntegrationReclaim(cause, '按需检出集成工作树后回合已失效')
      return { ok: false, error: '回合已失效', staleRun: true }
    }

    const persisted = this.store.updateIf(taskId, runCondition(claim), {
      workdir: wt.path,
      worktree: wt.metadata
    })
    if (!persisted) {
      await auditIntegrationReclaim('persist-failed', '按需检出集成工作树未落盘')
      return { ok: false, error: this.isCurrentRun(claim) ? `按需检出集成分支 ${integrationBranch} 的工作树落盘失败` : '回合已失效', staleRun: !this.isCurrentRun(claim) }
    }
    this.pushTask(taskId)
    this.note(taskId, `按需检出集成 worktree：领队工作区 → ${wt.path}（检出 ${integrationBranch}${wt.pooled ? '，复用池命中' : ''}）`, runCondition(claim))
    return { ok: true, task: persisted, materialized: true }
  }

  /** 续聊准备阶段的归属竞争：收到终止/关机/换代通知立即解除等待，不因上游挂死拖住 terminateTask 的退出确认。 */
  private raceFollowUpPrep<T>(claim: RunClaim, promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    if (this.shuttingDown || !this.isCurrentRun(claim)) {
      void promise.then(() => {}, () => {})
      return Promise.resolve({ ok: false })
    }
    return new Promise<{ ok: true; value: T } | { ok: false }>((resolve, reject) => {
      let done = false
      let waiterSet: Set<(reason?: 'shutdown' | 'invalidated') => void> | undefined
      const cleanup = () => {
        if (waiterSet) {
          waiterSet.delete(onInvalidated)
          if (waiterSet.size === 0 && this.claimInvalidationWaiters.get(claim.runId) === waiterSet) {
            this.claimInvalidationWaiters.delete(claim.runId)
          }
          waiterSet = undefined
        }
      }
      const onInvalidated = (reason?: 'shutdown' | 'invalidated') => {
        if (done) return
        if (reason === 'shutdown' || this.shuttingDown || !this.isCurrentRun(claim)) {
          done = true
          cleanup()
          resolve({ ok: false })
        }
      }
      waiterSet = this.claimInvalidationWaiters.get(claim.runId)
      if (!waiterSet) {
        waiterSet = new Set()
        this.claimInvalidationWaiters.set(claim.runId, waiterSet)
      }
      waiterSet.add(onInvalidated)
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

  private async followUpInternal(
    taskId: string,
    content: string,
    opts?: { relay?: boolean; origin?: 'user'; collectFinal?: boolean; consultDepth?: number; wait?: boolean; meetingTurn?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean; onExecution?: (identity: { taskId: string; runId: string; turnId: string }) => void },
    internalOpts?: { supersededPreviousRun?: boolean }
  ): Promise<{ ok: boolean; error?: string; code?: import('../shared/contracts').IpcResultCode; finalText?: string; sessionInvalid?: boolean }> {
    if (this.shuttingDown) return { ok: false, error: '运行器正在关闭' }
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    const message = content.trim()
    if (!message) return { ok: false, error: '追问不能为空' }
    if (!this.enforceMeetingGuard(task)) return { ok: false, error: '会议已停止或删除，会话不再恢复' }
    if (task.status === 'running') return { ok: false, code: 'task_busy', error: '任务正在运行（长时间无输出时可先「停止」再「重新运行」）' }
    if (this.compactingTasks.has(taskId)) return { ok: false, error: '当前会话正在压缩上下文，请稍候片刻再发送' }
    // cancelled 也放行：目标模式停止/用户取消后的任务仍可追问续聊，别把 Issue 卡死在"任务尚未完成"
    if (task.status !== 'done' && task.status !== 'failed' && task.status !== 'cancelled') return { ok: false, code: 'task_busy', error: '任务尚未完成' }
    if (task.pendingQuestion?.status === 'pending') {
      this.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { pendingQuestion: { ...task.pendingQuestion, status: 'cancelled', answeredAt: Date.now() } })
      this.pushTask(taskId)
    }
    // 显式接力入口（按钮）：把人工意图翻译成协议标记指令（recordUser 仍记原话）；
    // 追问正文里出现"下一阶段"等字样不会被再当成接力信号
    const wantsHandoff = !task.parentTaskId && opts?.relay === true
    if (wantsHandoff) {
      const existing = findHandoffSuccessor(this.store.list(), task)
      if (existing) {
        try {
          if (this.onContinue && !this.onContinue({ sourceTaskId: taskId, issueId: task.issueId!, brief: existing.prompt, start: 'parked' })) {
            return { ok: false, error: '阶段接力后继无法复用' }
          }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) }
        }
        const reuseSpanId = !this.isDispatchIdentityExempt(task) ? (task.requestSpanId?.trim() || undefined) : undefined
        const reuseStamp = reuseSpanId
          ? this.buildRequestSpanStamp(reuseSpanId, false, this.isLeaderCapable(task, this.backends.get(task.backend)))
          : undefined
        this.recordUser(taskId, message, {}, reuseStamp)
        if (task.relayConclusion) {
          this.store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, { relayConclusion: undefined })
          this.pushTask(taskId)
        }
        this.invalidateRecoveryTicket(taskId)
        const started = prepareManualTaskStart(this.store, existing.id)
        if (started) this.enqueue(started)
        return { ok: true, ...(opts?.collectFinal ? { finalText: '阶段接力后继已存在，未重复创建。' } : {}) }
      }
    }
    const backend = this.backends.get(task.backend)
    if (!backend) return { ok: false, error: '后端不可用' }
    if (!this.kernel.sessionOf(taskId) && !task.sessionId) return { ok: false, error: '无会话可恢复', sessionInvalid: true }
    const hostCtx = this.resolveHostContext(task, backend)
    const baseFollowUpContent = wantsHandoff ? `${hostCtx.transport === 'mcp' ? MCP_HANDOFF_CUE : HANDOFF_CUE}\n（用户原话：${message}）` : message
    // 领队续聊同样武装台账（Prompt 模式开正文嗅探，MCP 模式仅初始化台账）；办公室会话不武装
    const me = hostCtx.me
    if (hostCtx.isLeader) this.armDelegateSniffer(taskId, { sniffText: hostCtx.transport !== 'mcp' })

    const runId = this.newRunId(taskId)
    let reservedTicket: RecoveryHandoffTicket | null = null
    const beginRun = async (): Promise<{ claim: RunClaim; runFeedbackState: RunFeedbackState } | null> => {
      if (this.shuttingDown) return null
      this.doomWindows.forget(taskId)
      // Claim exactly the record this follow-up was built from. Only a
      // committed claim may start the backend; a Task that already moved on
      // (another instance, an explicit cancel, a newer Run) is left untouched.
      const owner = createExecutionOwner()
      const claimed = this.store.claimRun(taskId, {
        status: task.status,
        runId: task.runId,
        executionOwner: task.executionOwner,
        phaseIndex: task.phaseIndex
      }, runId, owner, {
        startedAt: Date.now(),
        ...(!task.delegationTransport ? { delegationTransport: hostCtx.transport } : {}),
        // A follow-up on the same compatibility Task is still a new Goal
        // phase. Advance the phase index so maxRuns/runCount account for
        // continuation turns instead of remaining pinned at phase zero.
        ...(task.goalId ? { phaseIndex: (task.phaseIndex ?? 0) + 1 } : {}),
        // 对子单追问（领队经 agentdeck_followup_worker 发起）时清掉上一轮的交付标记：
        // 崩溃恢复对账据此知道新追问的结果尚未交付领队，重启后按未确认派单回执兜底。
        ...(task.parentTaskId ? { delegateDeliveredAt: undefined } : {}),
        ...(opts?.thinking ? {
          thinking: opts.thinking,
          thinkingSource: opts.thinkingSource ?? 'user',
          thinkingReason: opts.thinkingReason?.trim().slice(0, 120) || undefined,
          skipTriage: undefined
        } : {}),
        endedAt: undefined,
        error: undefined,
        failure: undefined,
        // 仅非完工收官（paused / blocked）在追问启动时清旧，避免排障或确认后残留旧暂止/受阻状态；
        // 已声明全部完工（all_done）的最终阶段追问保留收官结论，防止追问完成后回退为「未声明是否完工」
        //（若追问回合实际重新发起阶段接力，由 settleRelayConclusion 的 handedOff 分支清除；若重新申报收官则直接覆盖）。
        ...(task.relayConclusion && task.relayConclusion.status !== 'all_done' ? { relayConclusion: undefined } : {}),
        // 防御性清残留后台等待态（配合 cancel 清理，避免立即发送后残留上一回合横幅）
        ...(task.backgroundWait ? { backgroundWait: undefined } : {}),
        // 防御性清残留挂起态（正常收尾 / 异常退出都不得带入新回合）
        ...(task.suspended ? { suspended: undefined } : {})
      })
      if (!claimed) return null
      const claim: RunClaim = { taskId, runId, owner }
      let runFeedbackState: RunFeedbackState | undefined
      let failReasonPrefix = '续聊启动失败'
      // P-2 #4：认领成功后到 beginRun 返回前统一兜底——任何一步（含 recordUser 与末尾 pushTask）抛错时，
      // 先释放本 Run 按身份限定的自身资源（瞬态账、票据预占、反馈态、启动句柄，无论是否换手均释放）；
      // closeSession（入口先无条件清 task 级映射且内核仅校验内存 claim）与任务级收尾（failTask、摘 claim）
      // 仅在仍持本 claim 时执行，避免误伤新 Run。
      try {
        this.sealInvestigationTask(taskId)
        const replacedClaim = this.kernel.claimOf(taskId)
        this.kernel.setClaim(taskId, claim)
        this.kernel.adoptIdleSessionClaim(taskId, claim)
        if (replacedClaim && replacedClaim.runId !== runId) this.notifyClaimInvalidated(replacedClaim.runId)
        this.runRetryOrigin.delete(taskId)
        // P-2 B1 会话协议快照（常驻会话/rebind 复用，不刷新）与恢复交接票据预占
        const sessionCollabProtocol = this.resolveSessionCollabProtocol(taskId, 'reuse')
        reservedTicket = this.reserveRecoveryTicket(taskId, runId, backend)
        runFeedbackState = this.openRunFeedbackState(claim)
        this.pipeline.reopen(taskId)
        // P-1 续聊跨度开闭与 user 事件戳：用户普通续聊（非显式接力、非办公室/会议）关闭上一跨度并新开跨度；
        // 其余续聊沿用原跨度（无身份旧任务保持无戳、不建账）。
        let userSpanStamp: RequestSpanStamp | undefined
        const exempt = this.isDispatchIdentityExempt(claimed)
        if (!exempt) {
          const leaderCapable = this.isLeaderCapable(claimed, backend)
          if (opts?.origin === 'user' && !wantsHandoff) {
            // P-2 #1：将「本 Run 意在开新跨度」与当时旧跨度既有 dispatchId 集合作为显式宿主内存事实记录
            // （与指针是否写成功无关），确保本 Run 与后续 Run 对换需求前旧交付一律 observe 且禁用去重，
            // 同时不误伤本 Run 及后继在旧跨度名下新派的新需求交付。
            this.newSpanIntentRuns.set(runId, taskId)
            const prevSpanId = claimed.requestSpanId?.trim() || undefined
            const newSpanId = createRequestSpanId()
            const segmentId = claimed.segmentId?.trim() || deriveSegmentId(claimed.id)
            const childTasksSnapshot = prevSpanId ? this.store.list().filter((c) => c.parentTaskId === taskId) : []
            this.markSpanDispatchesObserveOnly(taskId, prevSpanId, claimed, childTasksSnapshot)
            let pointerWritten = false
            try {
              pointerWritten = Boolean(this.store.updateIf(taskId, runCondition(claim), {
                requestSpanId: newSpanId,
                segmentId
              }))
            } catch {
              pointerWritten = false
            }
            if (pointerWritten) {
              const now = Date.now()
              this.mutateDispatchLedgerBestEffort(
                taskId,
                newSpanId,
                (ledger) => {
                  let next = ledger
                  if (prevSpanId) {
                    const outstanding = this.hasOutstandingDeliveries(prevSpanId, next, childTasksSnapshot)
                    let closeState: RequestSpanCloseState
                    if (internalOpts?.supersededPreviousRun) {
                      closeState = 'superseded'
                    } else if (task.status === 'cancelled') {
                      closeState = 'cancelled'
                    } else if (task.status === 'failed' || outstanding) {
                      closeState = 'incomplete'
                    } else {
                      closeState = 'settled'
                    }
                    const hasOutstanding = (closeState === 'superseded' || closeState === 'cancelled') && outstanding
                    next = closeRequestSpan(next, {
                      requestSpanId: prevSpanId,
                      closedAt: now,
                      closeState,
                      ...(hasOutstanding ? { hasOutstanding: true } : {})
                    })
                  }
                  return openRequestSpan(next, {
                    id: newSpanId,
                    segmentId,
                    origin: 'followup',
                    ...(claimed.trigger ? { trigger: claimed.trigger } : {}),
                    openedAt: now,
                    openedRunId: runId,
                    leaderCapable,
                    ...(sessionCollabProtocol === 'b1' && this.isMcpLeaderForCollabSpan(claimed, backend) ? { collabProtocol: 'b1' as const } : {})
                  })
                },
                { notify: false, leaderCapable, exempt: false, runId }
              )
              userSpanStamp = this.buildRequestSpanStamp(newSpanId, true, leaderCapable)
            }
          } else if (claimed.requestSpanId?.trim()) {
            userSpanStamp = this.buildRequestSpanStamp(claimed.requestSpanId.trim(), false, leaderCapable)
          }
        }
        if (claimed.parentTaskId && claimed.dispatchId) {
          this.recordChildDispatchAttempt(claimed, runId, 'followup', { followUpOrigin: opts?.origin })
        }
        failReasonPrefix = '续聊日志持久化失败'
        this.recordUser(taskId, message, runCondition(claim), userSpanStamp)
        failReasonPrefix = '续聊启动失败'
        this.pushTask(taskId)
        return { claim, runFeedbackState }
      } catch (error) {
        const failure = error instanceof Error ? error.message : String(error)
        this.clearRunDispatchTransientState(taskId, runId)
        this.releaseReservedRecoveryTicket(taskId, runId)
        if (runFeedbackState) this.closeRunFeedbackState(taskId, runFeedbackState, true)
        else this.closeRunFeedbackState(taskId, claim.runId, true)
        this.kernel.dropLaunchHandleForClaim(taskId, claim)
        if (this.isCurrentRun(claim)) {
          try { await this.closeSession(taskId, runIdentity(claim)) }
          catch (closeError) { console.error('[TaskRunner] Could not close failed follow-up session', closeError) }
          try { this.failTask(taskId, `${failReasonPrefix}：${failure}`, claim) }
          catch (persistError) { console.error('[TaskRunner] Could not persist follow-up failure', persistError) }
          this.kernel.dropClaimIfCurrent(taskId, claim)
        }
        throw error
      }
    }

    // A dead live session may fall through to resume. Both paths belong to
    // this one follow-up Run, so initialize its identity exactly once.
    let opened: { claim: RunClaim; runFeedbackState: RunFeedbackState } | null
    try { opened = await beginRun() }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
    if (!opened) return { ok: false, error: '任务已开始新的执行，本次追问未生效' }
    const { claim, runFeedbackState } = opened
    if (opts?.onExecution) this.kernel.registerTurnStartObserver(claim.runId, opts.onExecution)
    // B3 / B4 迟到调查监测凭据对账 + 统一无损落盘/预算附送：
    // 异步预落盘无损副本（纯幂等，不提前盖戳/不提前推进家族备注版本），
    // 延迟到真正调用后端 send / start 前零 await 同步复验、领证、导入本新 Run 的 FeedbackRegistry 并组装正文；
    // 发送失败在 live→resume 回落及 executeTurn.finally 统一释放凭据允许下次追问重试。
    const lateMonitorReceipts = new Map<string, MonitorDeliveryReceipt[]>()
    const persistedLateCopies = new Map<string, PersistedReportCopyInfo>()
    const registeredLateReports = new Map<string, FeedbackReport>()
    let deliverableLateBatch: Array<{ child: Task; expected: TaskExpectation; hasMonitor: boolean; confirmRunId?: string }> = []
    let recoveryChildrenToAck: Array<{ childId: string; runId?: string; delegateSourceRunId: string; expected: TaskExpectation }> = []
    let recoveryRejectsToAck: NonNullable<Task['delegateRejections']> = []
    let followUpFamilyDelta: { version: number; deltaText: string } | null = null
    const safeReceipt = (value: string, limit: number) => escapeProtocolLiterals(value.slice(0, limit).replace(/[\r\n]+/g, ' '))
    const releaseLateMonitorReceipts = () => {
      for (const receipts of lateMonitorReceipts.values()) {
        for (const receipt of receipts) this.monitorManager.releaseDelivery(receipt)
      }
      lateMonitorReceipts.clear()
    }
    const prepareLateDeliveryAndOutbound = (): string => {
      releaseLateMonitorReceipts()
      deliverableLateBatch = []
      recoveryChildrenToAck = []
      recoveryRejectsToAck = []
      const liveParent = this.store.get(taskId) ?? task
      // P-2：已收编与需人工核对的子单从 400 字旧摘要里排除，改由恢复提示分段展示（已收编走整篇回灌）
      const p2Buckets = this.inspectRecoveryNoticeBuckets(taskId, claim, reservedTicket)
      // §11.2 / §17.2：历史派单恢复对账在发送前零 await 现采现组——
      // 终局与在途子单均列入状态对账提示，但仅对本批确实送出终局结果的终态子单登记版本期望，
      // 严禁把 queued / running / 自动重试退避中的子单当成最终报告盖 delegateDeliveredAt。
      const allPendingChildren = this.store.list().filter((child) =>
        child.parentTaskId === taskId
        && Boolean(effectiveDelegateOwner(child))
        && child.investigation !== true
        && !child.delegateDeliveredAt
        && !p2Buckets.excludedChildIds.has(child.id)
      )
      const settledPendingChildren = allPendingChildren.filter((child) => this.isChildTerminalSettled(child))
      const inFlightPendingChildren = allPendingChildren.filter((child) => !this.isChildTerminalSettled(child))
      const orderedPendingChildren = [...settledPendingChildren, ...inFlightPendingChildren]
      const freshPendingRejects = (liveParent.delegateRejections ?? []).filter((entry) => !entry.deliveredAt)
      const recoveryLines: string[] = []
      for (const child of orderedPendingChildren) {
        if (recoveryLines.length >= 30) break
        const settled = this.isChildTerminalSettled(child)
        const statusLabel = child.status === 'failed' && !settled ? 'failed，自动重试中' : child.status
        // H1a：恢复正文严格按状态取值——仅 done 读 result；failed/cancelled 仅读 error（绝不复用上代成功 result）；在途只报状态
        const detail = !settled
          ? ''
          : child.status === 'done'
            ? (child.result ? `；结果：${safeReceipt(child.result, 400)}` : '')
            : child.status === 'failed'
              ? (child.error ? `；错误：${safeReceipt(child.error, 400)}` : '；执行失败（无详细错误）')
              : (child.error ? `；原因：${safeReceipt(child.error, 400)}` : '')
        recoveryLines.push(`- 已接单 ${child.id}（${statusLabel}）：${safeReceipt(child.title, 100)}${detail}`)
        if (settled) {
          recoveryChildrenToAck.push({
            childId: child.id,
            runId: child.runId,
            delegateSourceRunId: child.delegateSourceRunId!,
            expected: this.childVersionExpectation(child)
          })
        }
      }
      for (const entry of freshPendingRejects) {
        if (recoveryLines.length >= 30) break
        recoveryLines.push(`- 未建单（运行 ${entry.runId}）：${safeReceipt(entry.reason, 600)}`)
        recoveryRejectsToAck.push(entry)
      }
      const hasP2Notice = p2Buckets.adopted.length > 0 || p2Buckets.manualCheck.length > 0 || p2Buckets.abandonedBuilding.length > 0
      if (!p2Buckets.adoptedCommitted && p2Buckets.adopted.length > 0) {
        this.recordPreviewedRecoveryAdoptions(taskId, claim.runId, p2Buckets.adopted)
      }
      const recoveryNotice = recoveryLines.length || hasP2Notice
        ? delegateRecoveryNotice(recoveryLines, hasP2Notice ? {
            adopted: p2Buckets.adopted,
            adoptedCommitted: p2Buckets.adoptedCommitted,
            manualCheck: p2Buckets.manualCheck,
            abandonedBuilding: p2Buckets.abandonedBuilding
          } : undefined)
        : ''
      const freshLate = this.undeliveredInvestigations(liveParent).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      const enforceChildMonitors = this.monitorManager.modeFor('child-task') === 'enforce'
      let overflowEligible = 0
      // B2：5 篇限额仅施加于通过身份核验并实际可发送的有效报告，拒领/异代记录跳过且绝不挤占有效报告配额
      for (const child of freshLate) {
        const latestChild = this.store.get(child.id)
        if (!latestChild || latestChild.delegateDeliveredAt || !this.isInvestigationSettled(latestChild)) continue
        const childExpected = this.childVersionExpectation(latestChild)
        // H5 / H6 / H3：仅在 child-task 处于 enforce 时认领经 enforce+owner 授权创建的监测；
        // shadow/observer 及历史 shadow 升权记录绝不介入或阻断业务迟到回灌
        const allMonitors = enforceChildMonitors
          ? this.monitorManager.list('child-task').filter(
            (snap) => this.monitorManager.isAuthoritativeOwner(snap.monitorId) && snap.identity.taskId === taskId && snap.target.id === latestChild.id
          )
          : []
        if (!allMonitors.length) {
          if (deliverableLateBatch.length < LATE_INVESTIGATION_MAX_REPORTS) {
            deliverableLateBatch.push({ child: latestChild, expected: childExpected, hasMonitor: false })
          } else {
            overflowEligible++
          }
          continue
        }
        const alreadyDeliveredForRun = allMonitors.some((snap) => {
          if (!snap.delivered) return false
          const deliveredRunId = snap.settledTargetRunId ?? snap.lateTargetRunId ?? snap.target.runId
          return deliveredRunId === latestChild.runId
        })
        if (alreadyDeliveredForRun) continue
        const outcome = latestChild.status === 'done' ? 'succeeded' : 'failed'
        const eligibleMonitors: Array<{ snap: (typeof allMonitors)[number]; claimRunId: string | undefined; confirmRunId: string | undefined }> = []
        for (const snap of allMonitors) {
          if (snap.lifecycle !== 'ended' || snap.delivered || snap.deliveryClaimed) continue
          const boundRunId = snap.target.runId ?? snap.settledTargetRunId ?? snap.lateTargetRunId
          const retryCancelled = this.cancelledRetryLineage.get(snap.monitorId)
          if (retryCancelled && this.store.matches(latestChild.id, retryCancelled.expected) && boundRunId === retryCancelled.originRunId) {
            eligibleMonitors.push({ snap, claimRunId: retryCancelled.originRunId, confirmRunId: retryCancelled.originRunId })
            continue
          }
          // B3：严格核对监测已绑定的子运行身份，绝不用当前运行反填未绑定的历史监测，也绝不允许旧监测认领新替换运行
          if (boundRunId !== latestChild.runId) continue
          eligibleMonitors.push({ snap, claimRunId: latestChild.runId, confirmRunId: undefined })
        }
        if (!eligibleMonitors.length) continue
        if (deliverableLateBatch.length >= LATE_INVESTIGATION_MAX_REPORTS) {
          overflowEligible++
          continue
        }
        const claimedForChild: MonitorDeliveryReceipt[] = []
        let batchConfirmRunId: string | undefined
        for (const { snap, claimRunId, confirmRunId } of eligibleMonitors) {
          if (!isTerminalOutcome(snap.end?.targetOutcome) && !snap.lateTargetOutcome) {
            this.monitorManager.settleTarget(snap.monitorId, outcome, claimRunId)
          }
          const receipt = this.monitorManager.claimDelivery(snap.monitorId, claimRunId)
          if (receipt) {
            claimedForChild.push(receipt)
            if (confirmRunId !== undefined) batchConfirmRunId = confirmRunId
          }
        }
        if (!claimedForChild.length) continue
        lateMonitorReceipts.set(latestChild.id, claimedForChild)
        deliverableLateBatch.push({ child: latestChild, expected: childExpected, hasMonitor: true, ...(batchConfirmRunId !== undefined ? { confirmRunId: batchConfirmRunId } : {}) })
      }
      // 运行中家族备注热同步：先预览（≤4000 字封顶），仅在发送成功后经 acknowledgeRecovery 推进已见版本
      followUpFamilyDelta = this.peekFamilyNotesDelta(taskId)
      const familyNotesSuffix = followUpFamilyDelta ? `\n\n${followUpFamilyDelta.deltaText}` : ''
      // A1 领队续聊重评锚点：发送前零 await 现算，仅普通用户续聊且非显式接力时附于消息尾部；
      // 不改写 baseFollowUpContent（live→resume 多次调用恒仅包含一个锚点），字符数计入迟到调查附加预算。
      const dispatchAnchorText = this.buildUserFollowUpDispatchAnchor(taskId, claim.runId, liveParent, backend, {
        origin: opts?.origin,
        relay: opts?.relay
      })
      const deliveriesNotice = dispatchAnchorText ? this.openDeliveriesNotice(liveParent) : ''
      const dispatchAnchorSuffix = dispatchAnchorText ? `\n\n${dispatchAnchorText}${deliveriesNotice ? `\n\n${deliveriesNotice}` : ''}` : ''
      let lateNotice = ''
      if (deliverableLateBatch.length) {
        const lateReports: FeedbackReport[] = deliverableLateBatch.map(({ child }) => {
          const existing = registeredLateReports.get(child.id)
          if (existing && existing.sourceRunId === child.runId) return existing
          const worker = this.workerNameOf(child)
          const rawText = this.lateInvestigationRawText(child)
          const copy = persistedLateCopies.get(child.id)
          const registered = runFeedbackState.registry.registerInvestigateReport({
            sourceTaskId: child.id,
            sourceRunId: child.runId,
            title: child.title,
            worker,
            status: child.status,
            fullText: rawText,
            ...(copy ? { copyPath: copy.copyPath, copyAbsPath: copy.copyAbsPath, copyLocation: copy.copyLocation } : {})
          })
          registeredLateReports.set(child.id, registered)
          return registered
        })
        lateNotice = renderLateInvestigationAttachment({
          reports: lateReports,
          remainingCount: overflowEligible,
          transport: hostCtx.transport,
          reservedInjectCp: countCodepoints(recoveryNotice) + countCodepoints(familyNotesSuffix) + countCodepoints(dispatchAnchorSuffix)
        })
      }
      return `${baseFollowUpContent}${recoveryNotice}${lateNotice}${familyNotesSuffix}${dispatchAnchorSuffix}`
    }
    const acknowledgeRecovery = () => {
      if (!this.isCurrentRun(claim)) return
      if (followUpFamilyDelta !== null) {
        this.commitFamilyNotesVersion(taskId, followUpFamilyDelta.version)
        followUpFamilyDelta = null
      }
      for (const { child, expected: childExpected, hasMonitor, confirmRunId } of deliverableLateBatch) {
        const latestRunId = this.store.get(child.id)?.runId
        const stillSameTarget = this.store.matches(child.id, childExpected)
        if (hasMonitor) {
          const receipts = lateMonitorReceipts.get(child.id) ?? []
          let confirmed = false
          for (const receipt of receipts) {
            const targetRunForConfirm = confirmRunId ?? latestRunId
            if (stillSameTarget && this.monitorManager.confirmDelivery(receipt, { currentTargetRunId: targetRunForConfirm })) {
              confirmed = true
              this.cancelledRetryLineage.delete(receipt.monitorId)
            } else {
              this.monitorManager.releaseDelivery(receipt)
            }
          }
          lateMonitorReceipts.delete(child.id)
          if (confirmed) this.markChildReportDelivered(child.id, child.runId, childExpected)
        } else if (stillSameTarget) {
          this.markChildReportDelivered(child.id, child.runId, childExpected)
        }
      }
      for (const item of recoveryChildrenToAck) {
        const latest = this.store.get(item.childId)
        if (!latest || latest.parentTaskId !== taskId || latest.delegateSourceRunId !== item.delegateSourceRunId) continue
        this.markChildReportDelivered(item.childId, item.runId, item.expected)
      }
      if (recoveryRejectsToAck.length) {
        const current = this.store.get(taskId)
        const keys = new Set(recoveryRejectsToAck.map((entry) => JSON.stringify([entry.runId, entry.key ?? '', entry.reason])))
        if (current?.delegateRejections) this.store.updateIf(taskId, runCondition(claim), { delegateRejections: current.delegateRejections.map((entry) =>
          !entry.deliveredAt && keys.has(JSON.stringify([entry.runId, entry.key ?? '', entry.reason])) ? { ...entry, deliveredAt: Date.now() } : entry) })
      }
    }

    // UI 追问传 wait:false：回合在后台跑、IPC 在 beginRun 后即返回——渲染层 busy 不
    // 锁整轮，否则「停止」会禁用到回合结束。默认（goal/meeting/sidecar 等自动化
    // 调用方）仍等整轮结束以拿 finalText。
    const runTurn = async (): Promise<{ ok: boolean; error?: string; finalText?: string; sessionInvalid?: boolean }> => {
      // 归属与会议守卫拆开裁决：归属已换手 = 本次追问失效（不动替换执行）；仍是本 claim
      // 但会议已停止 = 必须显式收口（关会话 + 落失败终态），否则任务永久滞留 running。
      const abortIfInactive = async (): Promise<{ ok: false; error: string } | null> => {
        if (this.shuttingDown || !this.isCurrentRun(claim)) return { ok: false, error: '回合已失效' }
        if (!this.meetingGuardAllows(this.store.get(taskId) ?? task)) {
          await this.closeSession(taskId, runIdentity(claim))
          this.failTask(taskId, '会议执行已终止', claim)
          this.pushTask(taskId)
          return { ok: false, error: '会议执行已终止' }
        }
        return null
      }
      const initialAbort = await abortIfInactive()
      if (initialAbort) return initialAbort
      // 预落盘候选迟到调查的无损副本（纯幂等，不提前盖戳/领证），供发送前零 await 同步装配使用
      const latestTaskForCopies = this.store.get(taskId) ?? task
      const candidateLate = this.undeliveredInvestigations(latestTaskForCopies).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      if (candidateLate.length) {
        const isReadOnlyHost = hostCtx.readOnlyWorkspace
        for (const child of candidateLate) {
          const worker = this.workerNameOf(child)
          const rawText = this.lateInvestigationRawText(child)
          const copyRace = await this.raceFollowUpPrep(claim, this.persistFeedbackCopy({
            sourceTaskId: child.id,
            workdir: child.workdir || latestTaskForCopies.workdir,
            readOnlyWorkspace: isReadOnlyHost,
            markdown: buildFeedbackCopyMarkdown({
              kind: 'investigate',
              sourceTaskId: child.id,
              title: child.title,
              worker,
              status: child.status,
              runId: child.runId,
              finishedAt: child.endedAt ?? Date.now(),
              body: rawText
            })
          }))
          if (!copyRace.ok) return { ok: false, error: '回合已失效' }
          if (copyRace.value) persistedLateCopies.set(child.id, copyRace.value)
          const afterCopyAbort = await abortIfInactive()
          if (afterCopyAbort) return afterCopyAbort
        }
      }
      // 追问思考强度解析：显式传入 > doom-loop 待消费升档 > 后台静默分诊（auto + per-turn） > 沿用原档
      let resolvedFollowUpThinking: ThinkingLevel | undefined = opts?.thinking
      if (resolvedFollowUpThinking) {
        this.doomEscalatedTasks.delete(taskId)
        this.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}${opts?.thinkingReason ? `（${opts.thinkingReason}）` : ''}`, runCondition(claim))
      } else if (this.doomEscalatedTasks.delete(taskId)) {
        resolvedFollowUpThinking = resolveStaticThinking(this.store.get(taskId) ?? task, me)
      } else if (!opts?.skipTriage && !opts?.meetingTurn && !isOfficeTask(task) && !task.council && !task.consult && me?.thinking === 'auto' && backend.thinkingSwitchMode === 'per-turn' && this.triageAssessor) {
        const latest = this.store.get(taskId) ?? task
        let res: TriageAssessResult
        try {
          const triageRace = await this.raceFollowUpPrep(claim, this.triageAssessor({
            prompt: message,
            agentId: latest.agentId,
            workdir: latest.workdir,
            kind: 'followup',
            currentThinking: latest.thinking
          }))
          if (!triageRace.ok) return { ok: false, error: '回合已失效' }
          res = triageRace.value
        } catch (err) {
          res = { ok: false, error: err instanceof Error ? err.message : String(err), fallback: 'medium' }
        }
        const afterTriageAbort = await abortIfInactive()
        if (afterTriageAbort) return afterTriageAbort
        if (res.ok) {
          resolvedFollowUpThinking = res.decision.level
          this.store.updateIf(taskId, runCondition(claim), {
            thinking: resolvedFollowUpThinking,
            thinkingSource: 'triage',
            thinkingReason: res.decision.reason
          })
          this.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}（分诊师：${res.decision.reason}）`, runCondition(claim))
          this.pushTask(taskId)
        } else {
          resolvedFollowUpThinking = res.fallback
          const reason = res.error.slice(0, 120)
          this.store.updateIf(taskId, runCondition(claim), {
            thinking: resolvedFollowUpThinking,
            thinkingSource: 'fallback',
            thinkingReason: reason
          })
          this.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}（分诊降级：${reason}）`, runCondition(claim))
          this.pushTask(taskId)
        }
      } else {
        resolvedFollowUpThinking = resolveStaticThinking(this.store.get(taskId) ?? task, me)
      }
      // 1) 内存会话健在：直接续聊（核验既有托管集成树并在需要时按需物化独立集成分支，无法物化时 fail-closed 绝不在错误基线上执行）
      const baselineRace = await this.raceFollowUpPrep(claim, this.ensureTaskIntegrationBaseline(taskId, this.store.get(taskId) ?? task, claim))
      if (!baselineRace.ok) return { ok: false, error: '回合已失效' }
      const baseline = baselineRace.value
      if (!baseline.ok) {
        if (baseline.staleRun || !this.isCurrentRun(claim)) return { ok: false, error: '回合已失效' }
        this.failTask(taskId, baseline.error, claim)
        this.pushTask(taskId)
        return { ok: false, error: baseline.error }
      }
      const afterBaselineAbort = await abortIfInactive()
      if (afterBaselineAbort) return afterBaselineAbort
      const activeTask = baseline.task
      const materializedIntegrationTree = baseline.materialized
      if (this.getSharedDir) {
        const wsRace = await this.raceFollowUpPrep(claim, this.refreshTaskWorkspaceContext(taskId, activeTask.workdir))
        if (!wsRace.ok) return { ok: false, error: '回合已失效' }
        const afterWsAbort = await abortIfInactive()
        if (afterWsAbort) return afterWsAbort
      }
      if ((activeTask.workdir ?? '').trim() && !activeTask.parentTaskId && !activeTask.council && !activeTask.consult && !isOfficeTask(activeTask) && !activeTask.worktree?.sparseDirs?.length) {
        const hintRace = await this.raceFollowUpPrep(claim, this.refreshTaskLargeRepoHint(activeTask))
        if (!hintRace.ok) return { ok: false, error: '回合已失效' }
        const afterHintAbort = await abortIfInactive()
        if (afterHintAbort) return afterHintAbort
      } else {
        this.taskLargeRepoHints.delete(taskId)
      }
      let liveSession = this.kernel.sessionOf(taskId)
      // M2 会话绑定工作目录：内存会话跑在安装时的 cwd 上。集成后续链换基线
      // （task.workdir 指向集成分支的托管 worktree）后，直续会把追问跑回旧目录、
      // 拿旧基线重复劳动——强制丢弃内存会话走 resume 重建（新连接以新 workdir 启动，
      // 会话内容经 sessionId 恢复；detach 保证 provider 会话不被销毁）。
      const liveWorkdir = this.kernel.workdirOf(taskId)
      // 换基线判定按别名折叠等价（与 git.ts 路径键同源）：同一目录的大小写/盘符别名写法
      // 不是换基线，误判会每次追问都丢弃内存会话走 resume 重建（白丢会话上下文）
      if (liveSession && (materializedIntegrationTree || (activeTask.workdir && liveWorkdir && !sameWorktreePath(liveWorkdir, activeTask.workdir)))) {
        await this.closeSession(taskId, runIdentity(claim), true)
        liveSession = undefined
        const afterRebaseCloseAbort = await abortIfInactive()
        if (afterRebaseCloseAbort) return afterRebaseCloseAbort
      }
      // 连接无法证明新回合的归属（没有回合标识且上一回合归属已不可信）：不复用，
      // 关掉它走下面的 resume 重建——隔离连接 + 恢复，而不是猜回调属于谁。
      if (liveSession && !this.sessionMayOpenNewTurn(liveSession)) {
        await this.closeSession(taskId, runIdentity(claim), true)
        liveSession = undefined
        const afterIsolationCloseAbort = await abortIfInactive()
        if (afterIsolationCloseAbort) return afterIsolationCloseAbort
      }
      if (liveSession) {
        let initialTurnResult: BackendTurnResult | null = null
        try {
          // 同 runTurn 开头：归属与会议守卫拆开裁决（会议中途被停止必须显式收口）
          const beforeLiveAbort = await abortIfInactive()
          if (beforeLiveAbort) return beforeLiveAbort
          this.activeMeetingTurns.set(taskId, opts?.meetingTurn === true)
          // 常驻会话（如 zcode）续聊复用既有 MCP Token 并重绑到本次新 Run
          if (hostCtx.transport === 'mcp') {
            const mcpRace = await this.raceFollowUpPrep(claim, this.prepareMcpEndpoint(taskId, claim, backend, 'rebind'))
            if (!mcpRace.ok) return { ok: false, error: '回合已失效' }
            const afterMcpAbort = await abortIfInactive()
            if (afterMcpAbort) return afterMcpAbort
          }
          // P-2 #2：同 claim 重绑后若已提交收编，确保尚未被委派循环取走的收编单在台账内
          this.rehydrateAdoptedSpawnsForRun(taskId, claim)
          // 收窄 SESSION_DEAD_RE 捕获边界：仅覆盖首条用户追问投递（且要求零副作用才允许降级 resume 重建）；
          // B4：把同步复验/领证/组包延迟到 sendTurnInternal 真正调用后端前零 await 执行。
          const r = await this.sendTurnInternal(taskId, liveSession, prepareLateDeliveryAndOutbound, claim, {
            ...(resolvedFollowUpThinking ? { thinking: resolvedFollowUpThinking } : {}),
            skipFamilyNotesDelta: true,
            allowDisconnectRecovery: false
          })
          if (this.shuttingDown || !this.isCurrentRun(claim)) {
            releaseLateMonitorReceipts()
            return { ok: false, error: '回合已失效' }
          }
          if (!r.ok) {
            releaseLateMonitorReceipts()
            const msg = r.error || '续聊回合失败'
            const preserveBg = r.endReason === 'background-wait-capped' || r.endReason === 'background-wait-degraded'
            if (r.hadSideEffects) {
              if (preserveBg) {
                await this.eventPump.close(taskId)
                this.kernel.clearRetry(taskId)
              } else {
                await this.closeSession(taskId, runIdentity(claim))
              }
              this.failTask(taskId, msg, claim, r.endReason ? { endReason: r.endReason } : undefined)
              this.pushTask(taskId)
              return { ok: false, error: msg }
            }
            throw turnErrorWithReason(msg, r.endReason)
          }
          initialTurnResult = r
        } catch (e) {
          releaseLateMonitorReceipts()
          const msg = e instanceof Error ? e.message : String(e)
          if (this.shuttingDown || !this.isCurrentRun(claim)) return { ok: false, error: msg }
          const endReason = readTurnEndReason(e)
          const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
          if (preserveBgSession || (!SESSION_DEAD_RE.test(msg) && msg !== TURN_ISOLATION_REQUIRED)) {
            if (preserveBgSession) {
              await this.eventPump.close(taskId)
              this.kernel.clearRetry(taskId)
            } else {
              // A failed follow-up turn invalidates the provider session as well;
              // close it before dropping the session-wide delegate ledger.
              await this.closeSession(taskId, runIdentity(claim))
            }
            this.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)
            this.pushTask(taskId)
            return { ok: false, error: msg, ...(!preserveBgSession && isSessionInvalidError(msg) ? { sessionInvalid: true } : {}) }
          }
          // 后端连接已死（进程退出/管道断开，且本回合未产生工具/输出副作用）：丢弃内存会话，走下方 resume 重建
          await this.closeSession(taskId, runIdentity(claim), true)
          const afterFallbackCloseAbort = await abortIfInactive()
          if (afterFallbackCloseAbort) return afterFallbackCloseAbort
          liveSession = undefined
        }
        if (initialTurnResult) {
          try {
            // P-2：常驻会话续聊若首轮未触发 MCP 工具，在进入 completeTurn 前提交恢复收编（幂等）
            this.ensureRecoveryAdoptedForRun(taskId, claim)
            acknowledgeRecovery()
            const activeSession = this.kernel.sessionOf(taskId) ?? liveSession!
            const finalText = await this.completeTurn(taskId, activeSession, initialTurnResult, claim, opts?.consultDepth ?? 0, opts?.meetingTurn === true, wantsHandoff)
            if (!this.store.matches(taskId, runIdentity(claim, { status: 'done' }))) return { ok: false, error: '回合已失效' }
            if (this.opts().notify) this.notify(task, '完成', finalText)
            return opts?.collectFinal ? { ok: true, finalText } : { ok: true }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            if (this.shuttingDown || !this.isCurrentRun(claim)) return { ok: false, error: msg }
            const endReason = readTurnEndReason(e)
            const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
            if (preserveBgSession) {
              await this.eventPump.close(taskId)
              this.kernel.clearRetry(taskId)
            } else {
              await this.closeSession(taskId, runIdentity(claim))
            }
            this.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)
            this.pushTask(taskId)
            return { ok: false, error: msg }
          }
        }
      }

      // 2) resume 路径：内存会话丢失（应用重启/连接死亡/归属不可信）时按 sessionId 重建
      const beforeResumeAbort = await abortIfInactive()
      if (beforeResumeAbort) return beforeResumeAbort
      if (!task.sessionId) {
        const msg = '无会话可恢复'
        this.failTask(taskId, msg, claim)
        this.pushTask(taskId)
        return { ok: false, error: msg, sessionInvalid: true }
      }
      // 诚实降级：后端不支持跨进程恢复时不得重建（resumeSessionId 只会被静默忽略、
      // 开新会话冒充恢复成功）——按可行动报错落败，任务显式 failed
      if (!backend.supportsResume) {
        this.failTask(taskId, RESUME_UNSUPPORTED_MESSAGE, claim)
        this.pushTask(taskId)
        return { ok: false, error: RESUME_UNSUPPORTED_MESSAGE }
      }
      // 续聊沿用 agent 钉死的模型（zcode resume 后用 session/setModel 补设；CLI --model 与 --resume 正交）
      // 看门狗在 backend.start 之前武装：resume 重建阶段挂死同样按空转判败，
      // 不永久挂住 running 状态（此前只能重启应用）
      const sentinel = this.idleSentinel(taskId)
      let unregisterResume: () => void = () => {}
      // 实际运行走执行流节点（Start→Running→Finalize）：启动竞态/回合执行/终态收尾
      // 各自成节点，节点在途账接管线账本；原 try/catch/finally 语义逐条映射到节点
      // enter 与流级 onFlowEnd 端口。良性早退（「回合已失效」）用协作中断表达：
      // 引擎在节点边界停止、不进错误路径（不 failTask）。
      type ResumeState = FlowState & { errorEndReason?: BackendTurnEndReason; outcome?: { ok: boolean; error?: string; finalText?: string } }
      const state: ResumeState = {}
      const benignExit = (ctx: { interrupted?: { reason: string } }, error: string) => {
        state.outcome = { ok: false, error }
        ctx.interrupted = { reason: error }
      }
      const ports: ExecutionPorts<ResumeState> = {
        start: async (ctx) => {
          const gen = this.bumpTurnGen(taskId)
          const life = this.lifecycle(taskId)
          // 重建连接是独立会话：自己的通道、自己的回合身份，不与旧连接共享任何状态
          const router = new SessionTurnRouter()
          const channel = this.sessionChannel(router)
          const turnRecord = this.openTurn(taskId, router, claim, gen, undefined)
          const turn = new Promise<BackendTurnResult>((resolve) => {
            unregisterResume = life.registerResume(turnRecord.token, (v) => resolve(v as BackendTurnResult))
          })
          state.router = router
          state.turn = turn
          state.generation = gen
          // 本回合 stamp 记入 state：流级收尾按它精确撤销回合记录（含其事件批）
          state.turnStampId = turnRecord.stamp.id
          this.activeMeetingTurns.set(taskId, opts?.meetingTurn === true)
          const resumeSystemPrompt = this.buildNativeSystemPrompt(activeTask, backend)
          let resumeMcpEndpoint: BackendMcpEndpoint | undefined
          if (hostCtx.transport === 'mcp') {
            const mcpRace = await this.raceFollowUpPrep(claim, this.prepareMcpEndpoint(taskId, claim, backend, 'new'))
            if (!mcpRace.ok) {
              benignExit(ctx, '回合已失效')
              return
            }
            resumeMcpEndpoint = mcpRace.value
          }
          if (this.shuttingDown || !this.isCurrentRun(claim)) {
            benignExit(ctx, '回合已失效')
            return
          }
          if (!this.meetingGuardAllows(this.store.get(taskId) ?? task)) {
            throw new Error('会议执行已终止')
          }
          // P-2 #2：live→resume 回落经 closeSession 清空 delegateLedger 后，在 resume 启动前按
          // activeRunHandoffs.adoptedRecords 重建尚未取走的等待登记（确保首回合 ask_user 等也可见）
          this.rehydrateAdoptedSpawnsForRun(taskId, claim)
          const extraMcpServers = this.resolveSessionExtraMcp(taskId, activeTask, me, backend, runCondition(claim), false)
          // B4：在真正启动 resume 会话前同步复验迟到调查、领取 H2 凭据并组装最终消息
          const resumeOutboundContent = prepareLateDeliveryAndOutbound()
          if (this.shuttingDown || !this.isCurrentRun(claim)) {
            throw new Error('Task execution was cancelled')
          }
          if (!this.kernel.hasActiveWatchdog(taskId)) {
            const expired = await sentinel.timeout
            throw new Error(expired.error || '回合超时')
          }
          const resumeSession = await this.executor.start(
            () => backend.start({
              idleTimeoutMs: this.backendIdleBudgetMs(taskId),
              prompt: resumeOutboundContent,
              workdir: this.store.backendCwd(activeTask, backend.resumeRequiresSameCwd),
              mode: this.opts().mode,
              model: task.council?.model ?? me?.model,
              thinking: resolvedFollowUpThinking,
              connection: this.resolveConnection(task.agentId, task.council ? { model: task.council.model, presetId: task.council.presetId } : undefined),
              ...(resumeSystemPrompt ? { systemPrompt: resumeSystemPrompt } : {}),
              ...(resumeMcpEndpoint ? { mcpEndpoint: resumeMcpEndpoint } : {}),
              ...(extraMcpServers ? { extraMcpServers } : {}),
              taskId,
              resumeSessionId: task.sessionId,
              turn: turnRecord.stamp,
              events: channel
            }),
            sentinel.timeout,
            // Same captured-claim accept as the first run: a resume that resolves
            // after a replacement is closed instead of installed.
            () => !this.shuttingDown && this.isCurrentRun(claim)
              && this.lifecycle(taskId).accepts(turnRecord.token) && this.meetingGuardAllows(task),
            `${taskId}:${claim.runId}`
          )
          // Bind the resumed session to this Run before installing anything in
          // memory; a failed binding closes the exact session and writes no map.
          let bound: Task | undefined
          try {
            bound = this.store.updateIf(taskId, runCondition(claim), resumeSession.sessionId ? { sessionId: resumeSession.sessionId } : {})
          } catch (error) {
            await this.closeLateSession(resumeSession, claim)
            throw error
          }
          if (!bound) {
            await this.closeLateSession(resumeSession, claim)
            if (!this.isCurrentRun(claim)) {
              benignExit(ctx, '回合已失效')
              return
            }
            throw new Error('会话绑定失败：执行归属已变化')
          }
          // 会话安装唯一入口（六步序列；I1.1：持久绑定成功后才允许进内存表）
          this.kernel.installSession({ taskId, session: resumeSession, router, generation: gen, workdir: activeTask.workdir })
          // P-2：resume 会话启动成功后提交恢复收编（若启动期间首个 MCP 工具已触发，此处幂等跳过）
          this.ensureRecoveryAdoptedForRun(taskId, claim)
          state.session = resumeSession
        },
        runTurn: async (ctx) => {
          const r = await Promise.race([state.turn as Promise<BackendTurnResult>, sentinel.timeout])
          state.result = r
          sentinel.cancel()
          if (!this.isCurrentRun(claim)) {
            benignExit(ctx, '回合已失效')
            return
          }
          if (!r?.ok) throw turnErrorWithReason(r?.error || '续聊回合失败', r?.endReason)
        },
        finalize: async (ctx) => {
          acknowledgeRecovery()
          const finalText = await this.completeTurn(taskId, state.session as BackendSession, state.result as BackendTurnResult, claim, opts?.consultDepth ?? 0, opts?.meetingTurn === true, wantsHandoff)
          if (!this.store.matches(taskId, runIdentity(claim, { status: 'done' }))) {
            benignExit(ctx, '回合已失效')
            return
          }
          if (this.opts().notify) this.notify(task, '完成', finalText)
          state.outcome = opts?.collectFinal ? { ok: true, finalText } : { ok: true }
        }
      }
      const flow = await this.flowEngine.run<ResumeState>(taskId, [new StartNode(ports), new RunningNode(ports), new FinalizeNode(ports)], state, {
        onFlowEnd: async (ctx, error) => {
          if (error !== undefined) state.errorEndReason = readTurnEndReason(error)
          sentinel.cancel()
          if (error !== undefined) unregisterResume()
          else if (this.lifecycle(taskId).generation === (state.generation as number)) unregisterResume()
          // I2.2：回合仍归本运行且没收终态时，先提交待落盘事件再作废回合
          if (this.isCurrentRun(claim) && (state.router as SessionTurnRouter | undefined)?.hasOpenTurn()) {
            await this.eventPump.close(taskId)
          }
          // 重建会话的启动句柄随回合收尾清账（与 run() 的 finally 同语义）：漏清会让每次
          // 重建式续聊（换基线/重启后续聊）都漏一个句柄，isIdle 永久 false、热更 apply
          // 被「有任务在执行」挡死。按捕获的运行身份判定（不依赖持久层当前状态）。
          this.kernel.dropLaunchHandleForClaim(taskId, claim)
          // 生命周期收尾：仍归本运行且残留挂起态（异常退出未走 onWaitEnd）则清除
          if (this.isCurrentRun(claim) && this.store.get(taskId)?.suspended) {
            this.store.updateIf(taskId, runCondition(claim), { suspended: undefined })
          }
          // 会话没建成 / 流错误 / 归属已换手：本回合必无终态，按 id 精确撤销记录（含事件批）；
          // 会话始终未建成时连接也不可复用（retire）。
          if (!state.session || error !== undefined || !this.isCurrentRun(claim)) {
            (state.router as SessionTurnRouter | undefined)?.abandonTurn(state.turnStampId as string | undefined)
          }
          if (!state.session) (state.router as SessionTurnRouter | undefined)?.retire('closed')
        }
      })
      if (state.outcome) return state.outcome
      const msg = flow.error ?? '续聊回合失败'
      const endReason = state.errorEndReason ?? readTurnEndReason(state.result)
      const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
      // 失败出口：后台触顶/降级只释放逻辑等待、保留活会话；常规失败则先关会话（防后台僵尸）再落失败终态
      if (state.session) {
        if (preserveBgSession) {
          await this.eventPump.close(taskId)
          this.kernel.clearRetry(taskId)
        } else {
          try { await this.closeSession(taskId, runIdentity(claim)) }
          catch (closeError) { console.error('[TaskRunner] Could not close failed follow-up session', closeError) }
        }
      }
      this.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)
      this.pushTask(taskId)
      // resume 失败出口：只有错误文本明确表示会话不存在/不可恢复才算失效（backend.start 抛 503/429 等临时错误时
      // state.session 必为空，绝不能据此销毁 sessionId 重建），否则保留原会话按普通失败重试（增量上下文）
      const sessionInvalid = !preserveBgSession && isSessionInvalidError(msg)
      return { ok: false, error: msg, ...(sessionInvalid ? { sessionInvalid: true } : {}) }
    }

    const executeTurn = async (): Promise<{ ok: boolean; error?: string; finalText?: string; sessionInvalid?: boolean }> => {
      let releaseAgentSlot: (() => void) | undefined
      try {
        if (task.agentId) {
          releaseAgentSlot = await this.acquireFollowUpAgentSlot(task, claim)
          if (!releaseAgentSlot) return { ok: false, error: '任务等待名额时已取消或执行归属已变更' }
        }
        return await runTurn()
      } catch (error) {
        // 包住 wait:false 与 wait!==false 两条路：意外抛出（收尾/持久层异常）也要把本运行
        // 显式收口，不能只靠后台 .catch 或让调用方静默挂 running。
        const msg = error instanceof Error ? error.message : String(error)
        const endReason = readTurnEndReason(error)
        const preserveBgSession = endReason === 'background-wait-capped' || endReason === 'background-wait-degraded'
        if (this.isCurrentRun(claim)) {
          if (preserveBgSession) {
            await this.eventPump.close(taskId)
            this.kernel.clearRetry(taskId)
          } else {
            try { await this.closeSession(taskId, runIdentity(claim)) }
            catch (closeError) { console.error('[TaskRunner] Could not close failed follow-up session', closeError) }
          }
          this.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)
          this.pushTask(taskId)
        }
        return { ok: false, error: msg }
      } finally {
        releaseAgentSlot?.()
        releaseLateMonitorReceipts()
        this.kernel.dropTurnStartObserver(claim.runId)
        this.runMergeTrackers.delete(taskId)
        this.activeMeetingTurns.delete(taskId)
        this.clearRunDispatchTransientState(taskId, claim.runId)
        this.releaseReservedRecoveryTicket(taskId, claim.runId)
        this.childSpawner.clearAcceptSnapshotsForTask(taskId, claim.runId)
        const activeHandoff = this.activeRunHandoffs.get(taskId)?.runId === claim.runId ? this.activeRunHandoffs.get(taskId) : undefined
        this.cleanupConsumedRecoveryTicket(taskId, claim.runId, activeHandoff?.consumedTicket)
        if (activeHandoff) {
          this.activeRunHandoffs.delete(taskId)
        }
        this.mcpServer.deactivateRun(taskId, claim.runId)
        this.closeRunFeedbackState(taskId, runFeedbackState)
        this.closeRunFeedbackState(taskId, claim.runId)
        // liveSession 续聊与全部早退分支的启动句柄统一在此清账（followUp 从不清账的泄漏根因）
        this.kernel.dropLaunchHandleForClaim(taskId, claim)
      }
    }
    if (opts?.wait === false) {
      // 后台回合自身失败已走 failTask→pushTask 广播显错；这里只兜意外抛出，防静默挂 running
      void this.trackMap(this.activeTurns, taskId, executeTurn()).catch((e) => {
        const msg = e instanceof Error ? e.message : String(e)
        this.failTask(taskId, msg, claim)
        this.pushTask(taskId)
      })
      return { ok: true }
    }
    return this.trackMap(this.activeTurns, taskId, executeTurn())
  }

  // ---------------------------------------------------------------- 待发送队列（执行完成后自动发送）与立即发送（安全中断 + 保留会话续聊）

  /** 追问正文公共校验：trim 非空 + 长度上限。返回错误文案，null = 合法 */
  private validateFollowUpContent(content: string): string | null {
    const text = content.trim()
    if (!text) return '待发送内容不能为空'
    if (text.length > MAX_PENDING_FOLLOWUP_CONTENT) return `待发送内容过长（最多 ${MAX_PENDING_FOLLOWUP_CONTENT} 字）`
    return null
  }

  /** 待发送条目恢复（发送失败/中断失败时回插队头原位，绝不丢用户消息）。幂等：条目已被
   *  用户并发改动（含重新入队同 id）时不覆盖。 */
  private restorePendingFollowUp(taskId: string, item: PendingFollowUp, index: number, lastError: string) {
    this.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) return
      const list = current.pendingFollowUps ?? []
      if (list.some((entry) => entry.id === item.id)) return
      const next = list.slice()
      next.splice(Math.min(Math.max(index, 0), next.length), 0, { ...item, lastError: lastError.slice(0, 240) })
      tx.update(taskId, { pendingFollowUps: next })
    })
    this.pushTask(taskId)
  }

  /** 将追问加入待发送队列。执行/排队中（或 failed/cancelled 等暂不自动发送的态）一律排队；
   *  提交瞬间任务恰好已完成且无待答选项栏、无接力后继时，直接发起追问（dispatched）。 */
  async enqueuePendingFollowUp(taskId: string, content: string, opts?: { relay?: boolean }): Promise<import('../shared/contracts').PendingFollowUpAddResult> {
    const contentError = this.validateFollowUpContent(content)
    if (contentError) return { ok: false, error: contentError }
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.parentTaskId) return { ok: false, error: '子任务不支持待发送追问，请在领队任务上操作' }
    if (isOfficeTask(task)) return { ok: false, error: '办公室会话不支持待发送追问' }
    if (task.council) return { ok: false, error: '脑内会议成员不支持待发送追问' }
    if (task.consult) return { ok: false, error: '专项咨询会话不支持待发送追问' }
    if (!this.enforceMeetingGuard(task)) return { ok: false, error: '会议已停止或删除，会话不再恢复' }
    const text = content.trim()
    // done 快路径：点击瞬间任务恰好已完成（队列空、无待答选项栏、无接力后继）→ 不排队，直接续聊
    let directDispatch = false
    const queued = this.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) return null
      if (current.status === 'done'
        && (current.pendingFollowUps?.length ?? 0) === 0
        && current.pendingQuestion?.status !== 'pending'
        && !findHandoffSuccessor(tx.list(), current)) {
        directDispatch = true
        return null
      }
      const list = current.pendingFollowUps ?? []
      if (list.length >= MAX_PENDING_FOLLOWUPS) return { full: true as const }
      const item: PendingFollowUp = {
        id: `pfu_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
        content: text,
        createdAt: Date.now(),
        ...(opts?.relay === true ? { relay: true } : {})
      }
      tx.update(taskId, { pendingFollowUps: [...list, item] })
      return { full: false as const, item }
    })
    if (directDispatch) {
      let res: { ok: boolean; error?: string }
      try { res = await this.followUp(taskId, text, { wait: false, relay: opts?.relay, origin: 'user' }) }
      catch (error) { res = { ok: false, error: error instanceof Error ? error.message : String(error) } }
      if (!res.ok) {
        // TOCTOU 兜底：事务判定 done 到 followUp 认领之间，若任务恰好已被其他通道拉起为 running/queued，
        // 顺势改入待发送队列而不把用户刚提交的消息打回报错
        const fallback = this.store.transaction((tx) => {
          const current = tx.get(taskId)
          if (!current || (current.status !== 'running' && current.status !== 'queued')) return null
          const list = current.pendingFollowUps ?? []
          if (list.length >= MAX_PENDING_FOLLOWUPS) return { full: true as const }
          const item: PendingFollowUp = {
            id: `pfu_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`,
            content: text,
            createdAt: Date.now(),
            ...(opts?.relay === true ? { relay: true } : {})
          }
          tx.update(taskId, { pendingFollowUps: [...list, item] })
          return { full: false as const, item }
        })
        if (fallback && !fallback.full) {
          this.pushTask(taskId)
          return { ok: true, item: fallback.item, queued: true }
        }
        if (fallback?.full) return { ok: false, error: `待发送队列已满（最多 ${MAX_PENDING_FOLLOWUPS} 条）` }
      }
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}), dispatched: res.ok }
    }
    if (!queued) return { ok: false, error: '任务不存在' }
    if (queued.full) return { ok: false, error: `待发送队列已满（最多 ${MAX_PENDING_FOLLOWUPS} 条）` }
    this.pushTask(taskId)
    return { ok: true, item: queued.item, queued: true }
  }

  /** 修改待发送队列中指定条目的正文（清除 lastError，保留队位） */
  updatePendingFollowUp(taskId: string, itemId: string, content: string): { ok: boolean; error?: string } {
    const contentError = this.validateFollowUpContent(content)
    if (contentError) return { ok: false, error: contentError }
    if (!this.store.get(taskId)) return { ok: false, error: '任务不存在' }
    const text = content.trim()
    let found = false
    this.store.transaction((tx) => {
      const current = tx.get(taskId)
      const list = current?.pendingFollowUps ?? []
      const index = list.findIndex((entry) => entry.id === itemId)
      if (index < 0) return
      const next = list.slice()
      next[index] = { ...next[index], content: text, updatedAt: Date.now(), lastError: undefined }
      tx.update(taskId, { pendingFollowUps: next })
      found = true
    })
    if (!found) return { ok: false, error: '待发送消息不存在或已被发送' }
    this.pushTask(taskId)
    return { ok: true }
  }

  /** 已被取走派发的待发送条目 id（FIFO 有界）：移除时据此区分「已自动发出」与「不存在」 */
  private readonly dispatchedPendingFollowUpIds = new Set<string>()
  private readonly dispatchedPendingFollowUpOrder: string[] = []

  /** 标记一条待发送已被取走派发（自动 drain 或立即发送） */
  private markPendingFollowUpDispatched(id: string) {
    if (this.dispatchedPendingFollowUpIds.has(id)) return
    this.dispatchedPendingFollowUpIds.add(id)
    this.dispatchedPendingFollowUpOrder.push(id)
    while (this.dispatchedPendingFollowUpOrder.length > 64) {
      const oldest = this.dispatchedPendingFollowUpOrder.shift()
      if (oldest !== undefined) this.dispatchedPendingFollowUpIds.delete(oldest)
    }
  }

  /** 移除待发送条目；省略 itemId = 清空该任务全部待发送 */
  removePendingFollowUp(taskId: string, itemId?: string): { ok: boolean; error?: string; code?: import('../shared/contracts').IpcResultCode } {
    if (!this.store.get(taskId)) return { ok: false, error: '任务不存在' }
    let ok = true
    this.store.transaction((tx) => {
      const current = tx.get(taskId)
      if (!current) { ok = false; return }
      if (itemId === undefined) {
        // 清空整条队列：幂等成功（本就为空时无需写盘）
        if (!current.pendingFollowUps?.length) return
        tx.update(taskId, { pendingFollowUps: undefined })
        return
      }
      const list = current.pendingFollowUps ?? []
      const index = list.findIndex((entry) => entry.id === itemId)
      if (index < 0) { ok = false; return }
      const next = list.slice()
      next.splice(index, 1)
      tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
    })
    if (!ok) {
      const alreadySent = itemId !== undefined && this.dispatchedPendingFollowUpIds.has(itemId)
      return {
        ok: false,
        code: alreadySent ? 'pending_followup_already_sent' : 'pending_followup_not_found',
        error: alreadySent ? '该消息已自动发出' : '待发送消息不存在或已被发送'
      }
    }
    this.pushTask(taskId)
    return { ok: true }
  }

  /** 立即发送追问：任务执行中先安全中断当前回合（保留会话上下文）再立即续聊。
   *  支持正文直发（input.content）或从待发送队列挑指定条目（input.itemId），二选一。
   *  已知不可续聊（不支持 resume / 会话未建立 / 尚在排队）时绝不中断正在跑的任务。 */
  async sendFollowUpNow(taskId: string, input: import('../shared/contracts').SendFollowUpNowInput): Promise<import('../shared/contracts').SendFollowUpNowResult> {
    if (this.shuttingDown) return { ok: false, error: '运行器正在关闭' }
    if (this.immediateFollowUps.has(taskId)) return { ok: false, error: '正在中断当前回合，请稍候' }
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.parentTaskId) return { ok: false, error: '子任务不支持待发送追问，请在领队任务上操作' }
    if (isOfficeTask(task)) return { ok: false, error: '办公室会话不支持待发送追问' }
    if (task.council) return { ok: false, error: '脑内会议成员不支持待发送追问' }
    if (task.consult) return { ok: false, error: '专项咨询会话不支持待发送追问' }
    if (!this.enforceMeetingGuard(task)) return { ok: false, error: '会议已停止或删除，会话不再恢复' }
    // 解析待发正文与 relay：itemId 从队列取，content 直接取输入
    let targetContent = ''
    let targetRelay = input.relay === true
    if (input.itemId !== undefined) {
      const item = (task.pendingFollowUps ?? []).find((entry) => entry.id === input.itemId)
      if (!item) return { ok: false, error: '待发送消息不存在或已被发送' }
      targetContent = item.content
      if (input.relay === undefined) targetRelay = item.relay === true
    } else {
      const contentError = this.validateFollowUpContent(input.content ?? '')
      if (contentError) return { ok: false, error: contentError }
      targetContent = (input.content ?? '').trim()
    }
    const backend = this.backends.get(task.backend)
    if (!backend) return { ok: false, error: '后端不可用' }
    const wasRunning = task.status === 'running'
    if (task.status === 'queued') return { ok: false, error: '任务尚未开始执行，请先加入待发送队列' }
    if (wasRunning) {
      // 中断前严格前置校验：已知不可续聊（后端不支持 resume / 会话还没建立）时绝不误杀
      if (!backend.supportsResume) return { ok: false, error: `${backend.label} 不支持打断后立即续聊，请加入待发送等待本轮完成` }
      if (!(this.kernel.sessionOf(taskId)?.sessionId || task.sessionId)) return { ok: false, error: '当前会话尚未建立完成，请稍候再立即发送，或先加入待发送队列' }
    }
    this.immediateFollowUps.add(taskId)
    const pipelineKey = `${taskId}:immediate-followup`
    this.pipeline.begin(pipelineKey)
    try {
      let removedItem: PendingFollowUp | undefined
      let removedIndex = -1
      if (input.itemId !== undefined) {
        this.store.transaction((tx) => {
          const current = tx.get(taskId)
          const list = current?.pendingFollowUps ?? []
          const index = list.findIndex((entry) => entry.id === input.itemId)
          if (index < 0) return
          removedItem = list[index]
          removedIndex = index
          const next = list.slice()
          next.splice(index, 1)
          tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
        })
        if (!removedItem) return { ok: false, error: '待发送消息不存在或已被发送' }
        this.markPendingFollowUpDispatched(removedItem.id)
        this.pushTask(taskId)
      }
      let interrupted = false
      if (this.store.get(taskId)?.status === 'running') {
        // 捕获旧在途执行，等 cancel 与旧回合 finally 收尾完毕再开新回合，
        // 防旧回合的清理逻辑反手误清即将启动的新追问状态
        const activeWork = [this.activeRunsMap.get(taskId), this.activeTurns.get(taskId)].filter(Boolean)
        const cancelled = await this.cancel(taskId, { reason: '立即发送新追问', preserveProviderSession: true, customNote: '⚡ 已中断当前回合，立即发送新追问', releaseCause: 'superseded' })
        // cancel 的 settle 收尾会 endScope 清掉本方法的在途账；立刻补回（在等旧回合收尾之前），
        // 保证中断→等旧回合→续聊全程 isIdle 绝不闪烁为 true
        if (!this.pipeline.has(pipelineKey)) this.pipeline.begin(pipelineKey)
        if (cancelled.ok) {
          interrupted = true
          await Promise.race([Promise.allSettled(activeWork), sleep(2_000)])
        } else {
          // TOCTOU 竞态兜底：前置检查到 cancel 之间原回合恰好自然结束（done/failed/cancelled）时
          // 无需报错，直接落入下方 followUp 续聊即可；仍处于不可续聊态才回滚条目并报错
          const afterStatus = this.store.get(taskId)?.status
          if (afterStatus !== 'done' && afterStatus !== 'failed' && afterStatus !== 'cancelled') {
            if (removedItem) this.restorePendingFollowUp(taskId, removedItem, removedIndex, cancelled.error || '中断失败')
            return { ok: false, error: cancelled.error }
          }
          await Promise.race([Promise.allSettled(activeWork), sleep(2_000)])
        }
      }
      let res: { ok: boolean; error?: string }
      try {
        res = await this.followUpInternal(taskId, targetContent, {
          wait: false,
          relay: targetRelay,
          origin: 'user',
          ...(input.thinking !== undefined ? { thinking: input.thinking } : {}),
          ...(input.thinkingSource !== undefined ? { thinkingSource: input.thinkingSource } : {}),
          ...(input.thinkingReason !== undefined ? { thinkingReason: input.thinkingReason } : {}),
          ...(input.skipTriage !== undefined ? { skipTriage: input.skipTriage } : {})
        }, { supersededPreviousRun: interrupted })
      } catch (error) {
        res = { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      if (!res.ok && removedItem) this.restorePendingFollowUp(taskId, removedItem, removedIndex, res.error || '立即发送失败')
      return { ok: res.ok, ...(res.error ? { error: res.error } : {}), ...(interrupted ? { interrupted: true } : {}) }
    } finally {
      this.pipeline.end(pipelineKey)
      this.immediateFollowUps.delete(taskId)
    }
  }

  /** done 收尾钩子：待发送队列非空时按 FIFO 逐条自动派发。严格暂停守卫——任何一条不满足
   *  即不自动发送，队列原样保留供用户手动处置（立即发送 / 编辑 / 删除）。 */
  private maybeSchedulePendingFollowUpDrain(taskId: string) {
    if (this.shuttingDown || this.pendingFollowUpDrains.has(taskId) || this.immediateFollowUps.has(taskId)) return
    const latest = this.store.get(taskId)
    if (!latest?.pendingFollowUps?.length) return
    if (latest.pendingQuestion?.status === 'pending') return
    if (findHandoffSuccessor(this.store.list(), latest)) return
    if (latest.parentTaskId || isOfficeTask(latest) || latest.council || latest.consult) return
    if (!this.enforceMeetingGuard(latest)) return
    // finalizeDone 落库后到下一回合 claim 之间无缝保活 isIdle() === false
    this.pendingFollowUpDrains.add(taskId)
    const pipelineKey = `${taskId}:pending-followup`
    this.pipeline.begin(pipelineKey)
    const expected = { status: 'done' as const, runId: latest.runId, executionOwner: latest.executionOwner }
    const activeWork = [this.activeRunsMap.get(taskId), this.activeTurns.get(taskId)].filter(Boolean)
    void (async () => {
      try {
        // 等旧 run()/executeTurn() 的 onFlowEnd 与 .finally() 全部收尾，再原子摘队头派发
        await Promise.allSettled(activeWork)
        await new Promise<void>((resolve) => queueMicrotask(resolve))
        if (this.shuttingDown) return
        let head: PendingFollowUp
        const popped = this.store.transaction((tx) => {
          const current = tx.get(taskId)
          if (!current) return null
          if (current.status !== expected.status || current.runId !== expected.runId || !sameExecutionOwner(current.executionOwner, expected.executionOwner)) return null
          if (current.pendingQuestion?.status === 'pending') return null
          if (findHandoffSuccessor(tx.list(), current)) return null
          const list = current.pendingFollowUps ?? []
          if (!list.length) return null
          const [first, ...rest] = list
          tx.update(taskId, { pendingFollowUps: rest.length ? rest : undefined })
          return first
        })
        if (!popped) return
        head = popped
        this.markPendingFollowUpDispatched(head.id)
        this.pushTask(taskId)
        let res: { ok: boolean; error?: string }
        try { res = await this.followUp(taskId, head.content, { wait: false, relay: head.relay, origin: 'user' }) }
        catch (error) { res = { ok: false, error: error instanceof Error ? error.message : String(error) } }
        if (!res.ok) {
          // 放回队头并留时间线提示：自动发送失败 ≠ 丢弃，用户可立即发送/编辑/删除
          this.store.transaction((tx) => {
            const current = tx.get(taskId)
            if (!current) return
            const list = current.pendingFollowUps ?? []
            if (list.some((entry) => entry.id === head.id)) return
            tx.update(taskId, { pendingFollowUps: [{ ...head, lastError: (res.error || '自动发送失败').slice(0, 240) }, ...list] })
          })
          this.note(taskId, `⚠ 待发送追问未能自动发出：${res.error || '未知错误'}（已暂停保留在待发送队列）`)
          this.pushTask(taskId)
        }
      } finally {
        this.pendingFollowUpDrains.delete(taskId)
        this.pipeline.end(pipelineKey)
      }
    })()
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
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running') return { ok: false, error: '任务正在运行，请待当前回合结束后再压缩上下文' }
    if (task.status === 'queued') return { ok: false, error: '任务尚未启动，暂无可压缩的会话上下文' }
    if (task.meetingId) return { ok: false, error: '会议会话暂不支持手动压缩上下文' }
    if (this.compactingTasks.has(taskId)) return { ok: false, error: '正在压缩会话上下文，请稍候' }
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
          : `${backend.label} 暂不支持手动压缩上下文，可使用「接力下一阶段」开启全新上下文`
      }
    }
    const captured: TaskExpectation = {
      status: task.status,
      runId: task.runId,
      executionOwner: task.executionOwner
    }
    const beforeTokens = task.contextUsage?.usedTokens
    const pipelineKey = `compact:${taskId}:${Date.now()}`
    this.compactingTasks.add(taskId)
    this.pipeline.begin(pipelineKey)
    const applyPatch = (patch: ContextUsagePatch) => {
      const current = this.store.get(taskId)
      if (!current) return undefined
      const next = mergeContextUsage(current.contextUsage, patch, { backend: current.backend })
      if (sameContextUsage(current.contextUsage, next)) return current.contextUsage
      const updated = this.store.updateIf(taskId, captured, { contextUsage: next })
      if (updated) this.pushTask(taskId)
      return updated?.contextUsage ?? next
    }
    try {
      this.note(taskId, '🗜 正在压缩会话上下文…', captured)
      const me = this.resolveHostContext(task, backend).me
      const model = task.council?.model ?? me?.model
      const connection = this.resolveConnection(
        task.agentId,
        task.council ? { model: task.council.model, presetId: task.council.presetId } : undefined
      )
      let res: { ok: boolean; error?: string; contextUsage?: ContextUsagePatch }
      if (canLiveCompact && liveSession?.compact) {
        try {
          res = await liveSession.compact(instructions)
        } catch (err) {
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
      const afterTokens = merged?.usedTokens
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
      this.compactingTasks.delete(taskId)
      this.pipeline.end(pipelineKey)
    }
  }

  /** 检查任务是否仍挂有待触发的自动退避重试定时器（供转接停机门禁使用） */
  hasPendingRetry(taskId: string): boolean {
    return this.kernel.hasRetryTimer(taskId)
  }

  /** note.preserveProviderSession = 中断后立刻续聊（立即发送）专用：保留服务端可恢复会话
   *  （有 detach 的适配器走 detach 而非 close），并确保 sessionId 已落盘供紧随的 followUp 取到。 */
  async cancel(taskId: string, note?: { reason?: string; preserveProviderSession?: boolean; customNote?: string; releaseCause?: WatchdogReleaseCause }): Promise<{ ok: boolean; error?: string; warning?: string }> {
    const task = this.store.get(taskId)
    if (!task) {
      this.pendingAutoRetryFromRun.delete(taskId)
      this.pendingInitialInvestigationRun.delete(taskId)
      return { ok: false, error: '任务不存在' }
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
    if (task.pendingQuestion?.status === 'pending') {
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
      this.notifyClaimInvalidated(task.runId)
      if (!preserveProviderSession) this.sessionCollabProtocols.delete(taskId)
      cascadeBusinessCancel(task.runId)
      this.pendingAutoRetryFromRun.delete(taskId)
      this.pendingInitialInvestigationRun.delete(taskId)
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
      this.notifyClaimInvalidated(task.runId)
      if (!preserveProviderSession) this.sessionCollabProtocols.delete(taskId)
      cascadeBusinessCancel(task.runId)
      // 尚未获得 runId 或自动重试排队中被取消的调查子单：消费重试谱系并统一封口监测（H1 / B3）
      if (task.investigation === true) {
        this.sealInvestigationTask(taskId, { settleCancelled: true })
      } else {
        this.pendingAutoRetryFromRun.delete(taskId)
        this.pendingInitialInvestigationRun.delete(taskId)
      }
      if (interrupt) this.note(taskId, interrupt, { ...observed, status: 'cancelled' })
      this.kernel.sweepTaskExecutionState(taskId, { retry: true, invalidateTurns: true, claim: true, launch: true, lifecycle: 'dispose' })
      this.pushTask(taskId)
      void this.pipeline.settle(taskId, 'cancelled', { actor: 'runner', source: 'cancel', ...(task.runId ? { runId: task.runId } : {}), cancelDisposition: 'user-stop', ...(interrupt ? { reason: interrupt } : {}) }).catch(() => {})
      return { ok: true }
    }
    if (task.status !== 'running') return { ok: false, error: '任务不在运行中' }
    this.pendingAutoRetryFromRun.delete(taskId)
    this.pendingInitialInvestigationRun.delete(taskId)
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
      const prevCancelHandoff = this.activeRunHandoffs.get(taskId)?.runId === claim.runId ? this.activeRunHandoffs.get(taskId) : undefined
      if (cancelDisposition === 'superseded') {
        this.releaseReservedRecoveryTicket(taskId, claim.runId)
        this.maybeIssueRecoveryTicket(taskId, claim.runId, 'superseded')
        this.cleanupConsumedRecoveryTicket(taskId, claim.runId, prevCancelHandoff?.consumedTicket)
        if (prevCancelHandoff) {
          this.activeRunHandoffs.delete(taskId)
        }
      } else {
        this.invalidateRecoveryTicket(taskId)
        if (!preserveProviderSession) this.sessionCollabProtocols.delete(taskId)
      }
      this.notifyClaimInvalidated(claim.runId)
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
      if (!session) {
        try { await awaitCleanup(() => launchHandle?.stop()) } catch {}
      }
      if (session) await awaitCleanup(() => this.kernel.trackSessionRelease(session, sessionWorkdir, async () => {
        await awaitCleanup(() => session.stop())
        // 立即发送路径：有 detach 的适配器（zcode / opencode-server）走 detach 保留服务端
        // 可恢复会话，绝不 close——close 会销毁会话，紧随其后的续聊就断了上下文
        await (preserveProviderSession && session.detach ? session.detach() : session.close())
      }), 4_000)
      this.store.flushEvents(taskId)
      return persistenceWarning ? { ok: true, warning: persistenceWarning } : { ok: true }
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
    // （由 sweepTaskExecutionState 端口在清 claim 后触发），绝不可提前清空 claimInvalidationWaiters 导致
    // 准备阶段等待者看到 isCurrentRun 仍为 true 而漏唤醒。
    if (task && task.status !== 'running') this.notifyClaimInvalidated(task.runId)
    this.sessionCollabProtocols.delete(taskId)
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
    this.notifyAllClaimsInvalidated('shutdown')
    if (!await this.closeEventBatches(undefined, 2_000)) console.error('[TaskRunner] Shutdown left events in local recovery backups')
    this.disposeEventBatches()
    // First invalidate callbacks and stop owned sessions, then wait for any
    // Executor start races that resolve late and still need closing.
    // —— 执行态半部在内核 shutdownExecutionState 单点收口（F2）；runner 只清
    // 自己持有的工作流态与 executor/permissionBroker。
    this.monitorManager.dispose('shutdown')
    this.backgroundObserver.clearAll()
    try { this.backgroundTaskStore?.flush() } catch (error) { console.error('[TaskRunner] Failed to flush background task ledger on shutdown', error) }
    this.pendingAutoRetryFromRun.clear()
    this.runRetryOrigin.clear()
    this.activeLogicalTurns.clear()
    this.activeDispatchBatches.clear()
    this.activeWriteScopeReservations.clear()
    this.batchLeaderWriteScopes.clear()
    this.pendingDegradedSpans.clear()
    this.pendingInitialInvestigationRun.clear()
    this.cancelledRetryLineage.clear()
    this.recoveryTickets.clear()
    this.dispatchTaints.clear()
    this.observeOnlySpans.clear()
    this.newSpanIntentRuns.clear()
    this.previewedRecoveryAdoptions.clear()
    this.notifyAllClaimsInvalidated('shutdown')
    this.activeRunHandoffs.clear()
    this.sessionCollabProtocols.clear()
    await this.kernel.shutdownExecutionState()
    this.activeRunsMap.clear()
    this.activeTurns.clear()
    this.delegateLedger.clearSessionState()
    this.permissionBroker.shutdown()
    this.doomWindows.clear()
    this.doomEscalatedTasks.clear()
    for (const [tid, state] of this.runFeedbackStates) {
      this.closeRunFeedbackState(tid, state, true)
    }
    this.runFeedbackStates.clear()
    this.taskFeedbackArchives.clear()
    this.runMergeTrackers.clear()
    this.activeMeetingTurns.clear()
    this.pendingFollowUpDrains.clear()
    this.immediateFollowUps.clear()
    this.compactingTasks.clear()
    this.taskWorkspaceKeys.clear()
    this.taskWorkspaceRules.clear()
    this.taskLargeRepoHints.clear()
    await this.mcpServer.close()
    await this.executor.shutdown()
  }

  async answerUserQuestion(taskId: string, input: UserQuestionSubmitInput): Promise<{ ok: boolean; error?: string }> {
    if (this.shuttingDown) return { ok: false, error: '运行器正在关闭' }
    const task = this.store.get(taskId)
    if (!task) return { ok: false, error: '任务不存在' }
    if (task.status === 'running') return { ok: false, error: '任务正在执行中，暂不可提交选项' }
    const pq = task.pendingQuestion
    if (!pq || pq.status !== 'pending' || pq.questionId !== input.questionId) return { ok: false, error: '选项栏不存在或已失效' }
    const expected = { status: task.status, runId: task.runId, executionOwner: task.executionOwner }
    if (input.action === 'cancel') {
      if (!this.store.updateIf(taskId, expected, { pendingQuestion: { ...pq, status: 'cancelled', answeredAt: Date.now() } })) return { ok: false, error: '任务状态已变化' }
      this.note(taskId, '已跳过选项栏')
      this.pushTask(taskId)
      return { ok: true }
    }
    let formatted: string
    try { formatted = formatUserQuestionAnswer(pq, input.answers ?? []) } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
    if (!this.store.updateIf(taskId, expected, { pendingQuestion: { ...pq, status: 'answered', answeredAt: Date.now(), answers: input.answers } })) return { ok: false, error: '任务状态已变化' }
    this.pushTask(taskId)
    let result: { ok: boolean; error?: string }
    try { result = await this.followUp(taskId, formatted, { wait: false, skipTriage: true }) } catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) } }
    if (!result.ok) {
      const current = this.store.get(taskId)
      if (current?.pendingQuestion?.questionId === pq.questionId && current.pendingQuestion.status === 'answered') {
        this.store.updateIf(taskId, { status: current.status, runId: current.runId, executionOwner: current.executionOwner }, { pendingQuestion: pq })
        this.pushTask(taskId)
      }
    }
    return result
  }

  sessionCount() {
    return this.kernel.sessionCount()
  }
}

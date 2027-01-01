// 共享类型：主进程与渲染层之间的数据契约
import { DEFAULT_INNER_COUNCIL_MAX_MEMBERS, type TaskCouncilMeta } from './inner-council'
import {
  DEFAULT_BORROW_ENABLED,
  DEFAULT_MAX_BORROWS_PER_TASK,
  isBorrowGrant,
  isBorrowMode,
  type BorrowGrant,
  type BorrowMode,
  type TaskBorrowMeta
} from './borrow'
export type { BorrowGrant, BorrowMode, TaskBorrowMeta } from './borrow'
import {
  DEFAULT_CONSULT_CONFIRM_SECONDS,
  DEFAULT_CONSULT_MODE,
  DEFAULT_MAX_CONSULTS_PER_TASK,
  type ConsultMode,
  type TaskConsultMeta
} from './consult'
export type { ConsultMode, TaskConsultMeta } from './consult'
import type { UsageBreakdown } from './usage-breakdown'
import type { UsagePricing } from './usage-pricing'
import type { PendingUserQuestion } from './user-question'
import type { RelayTaskFields } from './relay-progress'
import type { RelayConclusion, RelayConclusionStatus } from './family'
import type { TaskContextUsage } from './context-usage'
import type { TaskRuntimeStatus } from './runtime-status'
import { BACKEND_IDS, backendHas, type BackendId } from './backend-capabilities'
import { isDispatchDecision, type DispatchDecision, type DispatchLedger } from './dispatch-identity'
export type { ContextAlertTier, ContextBreakdownItem, ContextCompactResult, ContextUsagePatch, ContextWindowSource, TaskContextUsage } from './context-usage'
export { NATIVE_COMPACT_BACKENDS, backendSupportsNativeCompact } from './context-usage'
export type {
  BackendRuntimeHint,
  RuntimeBlocker,
  RuntimeBlockerKind,
  RuntimeSilenceState,
  RuntimeStageDisplaySummary,
  RuntimeStageGroup,
  RuntimeStageHistoryEntry,
  RuntimeStageId,
  RuntimeStageMeta,
  TaskRuntimeDiagnostics,
  TaskRuntimeStatus
} from './runtime-status'

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled'

export type BackgroundTaskKind = 'bash' | 'subagent' | 'workflow' | 'timer' | 'other'
export const BACKGROUND_TASK_KINDS: readonly BackgroundTaskKind[] = ['bash', 'subagent', 'workflow', 'timer', 'other']
export function isBackgroundTaskKind(value: unknown): value is BackgroundTaskKind {
  return typeof value === 'string' && (BACKGROUND_TASK_KINDS as readonly string[]).includes(value)
}

export const MONITOR_EVENT_SCHEMA_VERSION = 1 as const
export type MonitorEventKind = 'child-task' | 'dispatch-ack' | 'background-task' | 'turn' | 'tool-call' | 'worktree-build' | 'external-process'
export type MonitorEventPhase = 'started' | 'changed' | 'ended'
export type MonitorEventLiveness = 'alive' | 'dead' | 'unknown'
export type MonitorEventProgress = 'advancing' | 'quiet' | 'stalled'
export type MonitorEventTargetOutcome = 'unknown' | 'running' | 'succeeded' | 'failed' | 'lost'
export type MonitorEventExit = 'settled' | 'woken' | 'capped' | 'inactive' | 'idle-expired' | 'released'
export type MonitorEventReasonCode =
  | 'all-terminal'
  | 'target-lost'
  | 'target-dead'
  | 'wake-condition'
  | 'manual-complete'
  | 'total-cap'
  | 'idle-budget'
  | 'unknown-budget'
  | 'caller-inactive'
  | 'superseded'
  | 'user-stop'
  | 'shutdown'
  | 'disposed'

export interface MonitorEventTarget {
  type: MonitorEventKind
  id: string
  attempt?: number
  runId?: string
  label?: string
  kind?: BackgroundTaskKind
}

export interface MonitorEventFileClue {
  outputPath: string
  exists: boolean
  bytes?: number
  mtimeMs?: number
  tailPreview?: string
  hasNewOutput?: boolean
}

export interface MonitorEventData {
  schema: typeof MONITOR_EVENT_SCHEMA_VERSION
  monitorId: string
  monitorKind: MonitorEventKind
  phase: MonitorEventPhase
  target: MonitorEventTarget
  liveness: MonitorEventLiveness
  progress: MonitorEventProgress
  evidenceKind: string
  elapsedMs: number
  exit?: MonitorEventExit
  reasonCode?: MonitorEventReasonCode
  endedBy?: 'target' | 'caller' | 'manager' | 'ownership'
  targetOutcome?: MonitorEventTargetOutcome
  reconciled?: boolean
  orphaned?: boolean
  fileClue?: MonitorEventFileClue
}

export interface BackgroundTaskItem {
  taskId: string
  label: string
  kind?: BackgroundTaskKind
  toolName?: string
  command?: string
  startedAt: number
  /** 最近一次观测到输出/状态进展的时间戳 */
  lastActivityAt: number
  outputBytes?: number
  cancellable?: boolean
  liveness?: MonitorEventLiveness
  orphaned?: boolean
  outputPath?: string
  fileClue?: MonitorEventFileClue
}

export interface TaskBackgroundWait {
  /** 本次进入后台等待态的时间戳 */
  since: number
  /** 当前仍在等待中的后台任务清单 */
  tasks: BackgroundTaskItem[]
  /** 最近一次任一后台任务产生进展的时间戳 */
  lastActivityAt: number
  /** 是否支持用户一键跳过等待按当前回复正常完成 */
  canCompleteNow: boolean
  /** 等待阶段：in-turn=回合内后台任务运行中；post-turn=等待后台回调；orphaned=重启对账后孤儿未知态投影 */
  phase?: 'in-turn' | 'post-turn' | 'orphaned'
  /** M4 监测器进展轴投影：advancing=有新进展；quiet=静默中；stalled=持续无新输出停滞提醒（绝不自动取消） */
  progress?: MonitorEventProgress
}

export type TaskSuspendedReason = 'delegating' | 'council' | 'consult' | 'investigating' | 'borrowing'

export interface TaskSuspendedState {
  /** 挂起原因：delegating=等待委派队员回报；council=等待脑内会议纪要；investigating=等待只读调查结果 */
  reason: TaskSuspendedReason
  /** 进入挂起态的时间戳（ms） */
  since: number
  /** 当前等待中的在途队员子单或脑内会议数量 */
  waitingCount?: number
}

export { BACKEND_IDS, type BackendId }
export const NATIVE_FORK_BACKENDS: readonly BackendId[] = BACKEND_IDS.filter((id) => backendHas(id, 'nativeFork'))
export function backendSupportsNativeFork(backend: string | undefined): boolean {
  return backendHas(backend, 'nativeFork')
}
export type TaskForkMode = 'native' | 'snapshot'

/** Agent 执行期思考强度档位（真实下发给后端；zcode/claude/codex/dsh/agy 支持；opencode 走其配置 variants） */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

/** Agent 配置面思考强度：固定 5 档 | 动态分诊（auto）；undefined = 跟随平台默认 */
export type AgentThinking = ThinkingLevel | 'auto'
export const AGENT_THINKING_VALUES: readonly AgentThinking[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']

/** 本次任务/回合生效档位的决策来源（审计、迟滞防抖与 UI 展示用） */
export type ThinkingSource = 'user' | 'leader' | 'triage' | 'escalation' | 'system' | 'agent' | 'fallback'
export const THINKING_SOURCES: readonly ThinkingSource[] = ['user', 'leader', 'triage', 'escalation', 'system', 'agent', 'fallback']

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value)
}

export function isAgentThinking(value: unknown): value is AgentThinking {
  return typeof value === 'string' && (AGENT_THINKING_VALUES as readonly string[]).includes(value)
}

export function isThinkingSource(value: unknown): value is ThinkingSource {
  return typeof value === 'string' && (THINKING_SOURCES as readonly string[]).includes(value)
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return value === 'queued' || value === 'running' || value === 'done' || value === 'failed' || value === 'cancelled'
}

/** Issue is the durable unit of work. A task is retained as the execution adapter during migration. */
export type IssueStatus = 'backlog' | 'todo' | 'in_progress' | 'in_review' | 'done' | 'blocked' | 'cancelled'
export type IssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none'
export type RunStatus = 'running' | 'completed' | 'cancelled' | 'error'
export type RunTrigger = 'assignment' | 'mention' | 'autopilot' | 'manual' | 'handoff' | 'meeting'

/** Lifecycle of a durable, multi-run user goal. */
export type GoalStatus = 'draft' | 'active' | 'waiting_user' | 'completed' | 'blocked' | 'cancelled' | 'failed'

/** Stable, positional acceptance criterion used by Loop 4 specification evolution. */
export type AcceptanceCriterionStatus = 'pending' | 'passed' | 'failed'
export interface AcceptanceCriterion {
  /** Never recycle this id: it is the criterion's audit identity across generations. */
  id: string
  text: string
  status: AcceptanceCriterionStatus
  passedAt?: number
  /** Optional evidence reference; this is advisory and never replaces the result gate. */
  evidence?: string
}

export type GoalPatchAction = 'keep' | 'revise' | 'add'
export interface GoalPatchProvenance {
  source: string
  rationale: string
  evidence?: string[]
  author?: string
  createdAt?: number
}
export interface GoalAcceptancePatch {
  action: GoalPatchAction
  /** Required for keep/revise; add receives a generated stable id when omitted. */
  criterionId?: string
  text?: string
  provenance?: GoalPatchProvenance
}
export interface GoalEvolutionPatch {
  /** Optional goal wording change. Acceptance criteria remain independently guarded. */
  text?: string
  criteria: GoalAcceptancePatch[]
  provenance: GoalPatchProvenance
}
/** Independent, auditable approval issued for one exact Goal specification. */
export interface GoalApprovalSnapshot {
  requestId: string
  goalId: string
  specGeneration: number
  workVersion: string
  approvedAt: number
  actor: string
}
export interface GoalSpecSnapshot {
  id: string
  goalId: string
  generation: number
  text: string
  acceptanceCriteria: AcceptanceCriterion[]
  completionConditions: string[]
  stopConditions: string[]
  createdAt: number
  outcomeGatePassed: boolean
  decision: 'initial' | 'applied' | 'rejected' | 'rollback'
  /** Full runtime/spec view and latest checkpoint captured for this generation. */
  goalSnapshot?: Goal
  checkpoint?: GoalCheckpoint
  patch?: GoalEvolutionPatch
  reason?: string
  approvalSnapshot?: GoalApprovalSnapshot
}

/** Durable decision ledger for both accepted and rejected Loop 4 proposals. */
export interface GoalSpecDecision {
  id: string
  goalId: string
  generation: number
  decision: 'applied' | 'rejected' | 'rollback'
  createdAt: number
  patch?: GoalEvolutionPatch
  reason: string
  provenance?: GoalPatchProvenance
  approvalSnapshot?: GoalApprovalSnapshot
}

export function isGoalStatus(value: unknown): value is GoalStatus {
  return value === 'draft' || value === 'active' || value === 'waiting_user' || value === 'completed'
    || value === 'blocked' || value === 'cancelled' || value === 'failed'
}

/** Durable product model for a long-running objective. */
export interface Goal {
  id: string
  /** A Goal always belongs to one Issue and reuses that Issue's execution history. */
  issueId: string
  text: string
  completionConditions: string[]
  /** Loop 4 criteria with stable positional identity. Older goals may omit this field. */
  acceptanceCriteria?: AcceptanceCriterion[]
  stopConditions: string[]
  maxRuns: number
  maxDurationMs: number
  status: GoalStatus
  runCount: number
  totalDurationMs: number
  /** 连续非重试失败次数（自动续轮上限用；续轮成功后清零） */
  failures?: number
  /** SHA-256 signature of the latest visible AI output. */
  progressKey?: string
  /** Consecutive terminal runs with the same progressKey. */
  noProgress?: number
  /** Maximum consecutive no-progress runs before human intervention. */
  noProgressCap?: number
  /** Consecutive checker blocks for this Goal. */
  blockCount?: number
  /** Maximum consecutive checker blocks before human intervention. */
  blockCap?: number
  /** Stable machine-readable reason for the latest guard decision. */
  stopReason?: string
  currentRunId?: string
  agentId?: string
  backend?: string
  workdir?: string
  blockedReason?: string
  createdAt: number
  updatedAt: number
}

export interface IssueAssignee {
  type: 'agent' | 'user'
  id: string
}

export interface Issue {
  id: string
  identifier: string
  title: string
  description: string
  status: IssueStatus
  /** Human workflow override for terminal executions (for example in_review -> done). */
  statusOverride?: IssueStatus
  priority: IssuePriority
  assignee?: IssueAssignee
  parentIssueId?: string
  projectId?: string
  labels: string[]
  dueDate?: number
  position: number
  /** 置顶 / 挂起标记：跨日期常驻看板顶部且豁免 30 天自动清理 */
  pinned?: boolean
  pinnedAt?: number
  /** 可选的一句话等待/挂起说明（如：等后端给验签字段，最多 120 字） */
  pinNote?: string
  /** 横向会话分叉来源（独立新 Issue，与阶段接力 continuesFrom 隔离） */
  forkedFromIssueId?: string
  forkedFromTaskId?: string
  forkMode?: TaskForkMode
  /** 统一家族 ID（创始顶层任务的根 Issue ID；同家族共享看板同源高亮、拓扑与临时备注库） */
  familyId?: string
  createdBy: string
  createdAt: number
  updatedAt: number
  /** Compatibility link to the task execution record. */
  taskId: string
}

export interface Run {
  id: string
  issueId: string
  taskId: string
  agentId?: string
  trigger: RunTrigger
  prompt: string
  status: RunStatus
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  usage?: TaskUsage
  transcriptEventCount: number
  /** Goal execution metadata; omitted for ordinary Issue runs. */
  goalId?: string
  phaseIndex?: number
}

/** A Run projected as one phase of a Goal. */
export interface GoalRun extends Run {
  goalId: string
  phaseIndex: number
}

/** Durable summary emitted at the end of each Goal phase. */
export interface GoalCheckpoint {
  id: string
  goalId: string
  runId: string
  phaseIndex: number
  summary: string
  completedConditions: string[]
  incompleteConditions: string[]
  nextPlan: string
  blockers: string[]
  createdAt: number
  durationMs?: number
  usage?: TaskUsage
}

/**
 * Internal execution boundary used while Task remains the on-disk/IPC
 * compatibility shape.  A record describes one concrete attempt; Run is the
 * user-facing projection that may outlive and group several Tasks.
 */
export interface ExecutionRecord {
  id: string
  issueId: string
  taskId: string
  agentId?: string
  trigger: RunTrigger
  prompt: string
  status: RunStatus
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  usage?: TaskUsage
  transcriptEventCount: number
  goalId?: string
  phaseIndex?: number
}

export interface Comment {
  id: string
  issueId: string
  author: IssueAssignee
  content: string
  reactions: string[]
  /** The execution that produced an agent report, when applicable. */
  runId?: string
  meetingId?: string
  sourceTurnId?: string
  createdAt: number
}

export type AutomationKind = 'playbook' | 'patrol'

/** 工程剧本内嵌变量定义（提示词中用 {{key}} 占位，启动台句子式参数就地修改） */
export interface PlaybookVariable {
  key: string
  label: string
  defaultValue?: string
  placeholder?: string
  options?: string[]
  required?: boolean
}

/** 智能值班调度规则 */
export type PatrolSchedule =
  | { mode: 'interval'; minutes: number }
  | { mode: 'daily'; hour: number; minute: number }
  | { mode: 'weekdays'; hour: number; minute: number }

/** 智能值班变动门控：无变更零 Token 跳过 */
export type PatrolChangeGate = 'always' | 'git_new_commit' | 'git_dirty_or_commit'

/** 自动化产出降噪模式 */
export type AutomationOutputMode = 'always_issue' | 'issue_on_alert' | 'log_only'

/** 订阅配额熔断保护档位 */
export type AutomationQuotaGuard = 'off' | 'tier2' | 'tier3'

export type AutomationRunStatus =
  | 'running'
  | 'ok'
  | 'alert'
  | 'failed'
  | 'skipped_no_change'
  | 'skipped_quota_low'

/** 自动化单次运行记录（落盘 automations/runs/<automationId>.jsonl，支撑历史刻度回放） */
export interface AutomationRunRecord {
  id: string
  automationId: string
  automationName?: string
  startedAt: number
  finishedAt?: number
  status: AutomationRunStatus
  trigger: 'schedule' | 'manual' | 'playbook'
  workdir: string
  taskId?: string
  issueId?: string
  issueIdentifier?: string
  gitFingerprint?: string
  gitNote?: string
  quotaNote?: string
  summary: string
  error?: string
}

/** 智能值班「预演下一次（Dry-Run）」结果（零 Token 预检工作区/Git/配额） */
export interface AutomationDryRunResult {
  ok: boolean
  automationId: string
  wouldRun: boolean
  stopAt: 'none' | 'disabled' | 'workdir' | 'git_gate' | 'quota_guard'
  gitFingerprint?: string
  gitNote: string
  quotaNote: string
  agentNote: string
  expectedOutput: AutomationOutputMode
  summary: string
}

export interface Automation {
  id: string
  /** 自动化类型：playbook = 一键工程剧本；patrol = 智能后台值班（旧数据缺省视作 patrol） */
  kind?: AutomationKind
  name: string
  description?: string
  prompt: string
  workdir: string
  agentId?: string
  thinking?: AgentThinking
  /** 剧本变量定义与收藏固定标记 */
  variables?: PlaybookVariable[]
  pinned?: boolean
  /** 智能值班结构化日程（缺省按 scheduleMinutes 间隔） */
  schedule?: PatrolSchedule
  scheduleMinutes: number
  missedPolicy?: 'skip' | 'run_once'
  changeGate?: PatrolChangeGate
  quotaGuard?: AutomationQuotaGuard
  outputMode?: AutomationOutputMode
  output: 'issue' | 'run_only'
  enabled: boolean
  createdAt: number
  updatedAt?: number
  lastRunAt?: number
  nextRunAt?: number
  lastStatus?: AutomationRunStatus
  lastGitFingerprint?: string
  lastSummary?: string
}

export type { RuntimeHealth, RuntimeSnapshot } from './platform-support'

export interface UsageAggregate extends UsageBreakdown {
  tasksWithTokens?: number
  tasksWithCost?: number
  runs: number
  completed: number
  failed: number
  cancelled: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  durationMs: number
}

export interface ErrorAggregate {
  code: FailureInfo['code']
  title: string
  count: number
  retryable: boolean
  lastSeenAt?: number
}

export interface AnalyticsSummary {
  since?: number
  until: number
  generatedAt: number
  totals: UsageAggregate
  pricing?: UsagePricing
  /** Local weekday (Sunday = 0) and hour. Only terminal tasks with a known end time. */
  endedByHour?: Array<{ weekday: number; hour: number; runs: number }>
  byBackend: Array<UsageAggregate & { key: string; label: string }>
  byAgent: Array<UsageAggregate & { key: string; label: string }>
  errors: ErrorAggregate[]
  /** 每日聚合（本地时区按天分桶，升序；零消耗日不产出） */
  byDay: Array<UsageAggregate & { date: string }>
  byHour?: Array<{ hour: string } & UsageAggregate>
}

/** 失败分类（main/failure.ts 产出；code 稳定，文案可变） */
export interface FailureInfo {
  code:
    | 'cli_missing' | 'protocol_config' | 'provider_auth' | 'provider_quota' | 'rate_limit'
    | 'provider_model_missing' | 'provider_channel_unavailable' | 'provider_server_error'
    | 'output_limit' | 'context_overflow' | 'timeout' | 'sandbox' | 'process_crash' | 'unknown'
  title: string
  hint: string
  retryable: boolean
}

/** 领队任务的 git 集成结果 */
export interface IntegrationInfo {
  /** 实际落盘的目标分支：直合模式成功时为当前基线分支（如 main），隔离/降级模式为集成分支 agentdeck/task-<id> */
  branch?: string
  /** 集成结果说明（已合入分支 / 降级原因 / 冲突等） */
  note?: string
  /** 合并落点模式（缺省按既有集成分支语义处理） */
  mode?: 'merged_to_base' | 'integration_branch' | 'fallback_dirty' | 'fallback_conflict' | 'failed' | 'dismissed'
  /** 标记弃用 / 已人工同步的时间戳 */
  dismissedAt?: number
  /** 原计划合入的目标基线分支（如 main），供降级后 UI「一键重试合并到 <targetBranch>」使用 */
  targetBranch?: string
  /** 尚未合入目标基线的待合入分支列表（降级到集成分支时为 [agentdeck/task-<id>]，或保留的子单工作分支） */
  pendingBranches?: string[]
  /** 可由后台自动重试的来源及其审核时的提交；分支再变化就不再自动合入 */
  retryHeads?: Record<string, string>
  /** 不会自动合入、需要人工决定去留的子单分支（执行失败或审核退回） */
  heldBranches?: Array<{ branch: string; reason: 'failed' | 'rejected'; taskId: string }>
  /** 产出本条集成状态的执行 runId（用于任务详情判断横幅归属当前运行，避免重试后展示陈旧横幅） */
  runId?: string
}

/** Durable ownership and cleanup record for an isolated delegate worktree.
 *  pooled = 已归还进程内复用池：目录与 git 注册保留、子分支已删、owner 挂池标记，
 *  下一次派单秒级换基线复用（只重写差异文件）；池是会话级资产，跨重启由启动清扫回收。 */
export type WorktreeCleanupStatus = 'active' | 'removed' | 'retained' | 'failed' | 'pooled'

export interface WorktreeInfo {
  ownerTaskId: string
  poolProcess?: { pid: number; instance: string }
  generationId?: string
  repoDir: string
  path: string
  branch: string
  baseSha: string
  createdAt: number
  cleanupStatus: WorktreeCleanupStatus
  cleanupReason?: string
  cleanedAt?: number
  manualKeep?: boolean
  /** 子单基线回放：领队未提交增量以一个提交（baseSha 即该提交）回放进子 worktree，
   *  digest/集成以它为基线——领队改动不算子产出。files 为回放增量文件数。 */
  replay?: { commitSha: string; files: number; at: number }
  /** 稀疏检出的生效范围（cone 目录前缀，docs/WORKTREE-BIG-REPO-PERF.md §6.2）：仅建树侧
   *  applied 时记录（回落全量/池化复用的全量树不记）。子单失败回灌据此附「本单稀疏检出
   *  范围」扩圈提示（§7.2）；全量单无此字段，回灌零变化。 */
  sparseDirs?: string[]
  /** 自动合入模式：本子单已成功合入的目标基线分支（如 main）与时间戳 */
  mergedIntoBranch?: string
  mergedAt?: number
}

/** 任务累计用量（finalize 时从 events 聚合） */
export interface TaskUsage extends UsageBreakdown {
  /** Explicit presence: a missing provider estimate is different from a reported $0. */
  costReported?: boolean
  /** Exact sum of reported USD amounts in pico, when available. */
  reportedCostPicoUsd?: string
  tokensReported?: boolean
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  source?: 'events' | 'native'

  inputTokens: number
  outputTokens: number
  totalTokens: number
  costUsd: number
  durationMs: number
  /** usage 事件条数（≈回合数） */
  turns: number
}

/** Provenance of a recorded Git snapshot; absent on legacy tasks. */
export interface TaskGitSnapshot {
  state: 'clean' | 'available' | 'unavailable' | 'error'
  scope: 'workspace' | 'integration'
  capturedAt: number
  runId?: string
  phaseIndex?: number
  startedAt?: number
  /** 采集时点的分支 HEAD（scope=integration 时记录）：finalizer 直接观测分支是否移动的依据 */
  headSha?: string
  reason?: string
  truncated?: boolean
}

export interface ExecutionOwner {
  pid: number
  instance: string
  token: string
  leaseExpiresAt?: number
}

export interface TaskGitOperation {
  token: string
  owner: ExecutionOwner
  createdAt: number
}

export type { DeliveryHandoff } from './relay-progress'

/** 跨队长转接元数据（同 Issue 从原队长转交至新队长时写入，供首轮提示词定调与 UI 谱系展示） */
export interface TaskTransferMeta {
  /** Only the explicitly entered supplement, never the generated handover. */
  userInstruction?: string
  fromTaskId: string
  fromAgentId?: string
  fromAgentName?: string
  fromBackend: string
  toAgentId?: string
  toAgentName?: string
  toBackend: string
  reason?: string
  transferredAt: number
}

/** 待发送追问队列容量与单条正文上限（防止任务索引 JSON 膨胀） */
export const MAX_PENDING_FOLLOWUPS = 20
export const MAX_PENDING_FOLLOWUP_CONTENT = 50_000

/** 待发送追问按 FIFO 自动发送。旧条目缺省为 queued，宿主受理后写入凭证。 */
export interface PendingFollowUp {
  id: string
  state?: 'queued' | 'claimed' | 'sending' | 'accepted' | 'uncertain'
  attemptId?: string
  fingerprint?: string
  owner?: ExecutionOwner
  runId?: string
  receipt?: { runId: string; eventId: string; eventSeq: number }
  retryUncertain?: boolean
  content: string
  relay?: boolean // 接力下一阶段
  createdAt: number
  updatedAt?: number
  lastError?: string // 待发送托盘展示的失败或受阻原因
}

export interface Task extends RelayTaskFields {
  privateCwd?: boolean
  id: string
  title: string
  prompt: string
  /** 任务绑定的本地目录（agent 的工作目录）；空字符串表示无绑定 */
  workdir: string
  /** 执行后端 id: zcode | claude | codex | opencode | dsh */
  backend: string
  /** 协作/接力协议通道：mcp = 走 MCP 工具调用（渲染层不扫正文 XML 协议标签），prompt = 文本 XML 协议 */
  delegationTransport?: 'mcp' | 'prompt'
  /** 执行队员（agent 身份）；空 = 默认 zcode 队员 */
  agentId?: string
  /** 本任务当前生效（或预设覆写）的执行思考档位；缺省按 Agent.thinking 决定 */
  thinking?: ThinkingLevel
  /** 当前生效思考档位的决策来源 */
  thinkingSource?: ThinkingSource
  /** 定档/升降档的一句话理由（≤120 字，时间线与徽章提示用） */
  thinkingReason?: string
  /** 用户在分诊前主动跳过动态评估：后端 RouteThinkingNode 见此标记直接短路，绝不二次触发分诊师 */
  skipTriage?: boolean
  /** 触发这次执行的产品动作，映射到 Issue 的 Run。 */
  trigger?: RunTrigger
  /** Durable issue that owns this execution. Added in the issue/run migration. */
  issueId?: string
  /** Run-only automation executions stay in task logs without creating an Issue. */
  suppressIssue?: boolean
  /** 归属的自动化条目 ID（剧本或智能值班） */
  automationId?: string
  /** 归属的自动化运行记录 ID（终态回写与异常升格 Issue 关联） */
  automationRunId?: string
  meetingId?: string
  meetingTaskRole?: 'container' | 'member' | 'investigation'
  terminatedRunId?: string
  /** Unique execution instance used to preserve Run history across retries/follow-ups. */
  runId?: string
  /** OS process identity and runner token; an expired lease is not death evidence. */
  executionOwner?: ExecutionOwner
  /** Blocks execution replacement while a claimed Git operation is in flight. */
  gitOperation?: TaskGitOperation
  /** Goal that owns this execution, when the task is one goal phase. */
  goalId?: string
  /** Zero-based phase number within the owning Goal. */
  phaseIndex?: number
  /** 委派子任务专用：指向领队任务 */
  parentTaskId?: string
  /** 委派子任务专用：序号（展示用） */
  workerIndex?: number
  /** Worktree 创建失败或工作区非 Git 时的显式降级原因。 */
  unavailableReason?: string
  /** 隔离 worktree 的 durable owner/base/cleanup metadata。 */
  worktree?: WorktreeInfo
  /** 领队任务专用：git 集成结果 */
  integration?: IntegrationInfo
  status: TaskStatus
  createdAt: number
  startedAt?: number
  endedAt?: number
  /** agent 的最终回复 */
  result?: string
  /** 失败原因 */
  error?: string
  /** 失败分类（error 的人话解读） */
  failure?: FailureInfo
  /** 自动重试次数（0/缺省 = 首次；仅 retryable 失败自动 +1，上限 2） */
  attempt?: number
  /** 委派循环已用轮数（二层委派共享预算用） */
  roundsUsed?: number
  /** 交接备注（本次执行重点，创建时填写，注入 prompt） */
  handoff?: string
  /** 前一执行，含阶段接力、同阶段换会话与转接 */
  continuesFrom?: string
  /** 统一家族 ID（创始顶层任务的根 Issue ID；接力/转接/委派子单/脑内会议自动继承） */
  familyId?: string
  /** 阶段接力显式收官声明（不接力时由后继棒通过 MCP/协议显式提交，消除沉默歧义） */
  relayConclusion?: RelayConclusion
  /** 跨队长转接元数据（同 Issue 转交指定新队长续跑时记录，与普通阶段接力区分） */
  transfer?: TaskTransferMeta
  /** 会话分叉来源（横向派生独立新 Issue，与阶段接力 continuesFrom / 委派 parentTaskId 隔离） */
  forkedFromTaskId?: string
  forkedFromIssueId?: string
  /** 首回合原生会话 Fork 源会话 ID（仅在尚无自身 sessionId 时消费一次，之后按普通 sessionId 续聊） */
  predictionRunModel?: import('./composer-prediction').PredictionRunModel
  checkpointOrigin?: { taskId: string; checkpointId: string; mode: 'session' | 'fork' }
  forkFromSessionId?: string
  forkMode?: TaskForkMode
  /** 暂不启动：创建后停放在队列外，等用户手动开始 */
  parked?: boolean
  /** 委派子单建单门禁：true = 归属绑定+登记核实未完成，调度器不可领取（三步全过翻面后才入队） */
  dispatchHold?: boolean
  /** 办公室会话标记：只由 AgentSessionRegistry 创建办公室任务时写入（会议发言/咨询应答专用）。
   *  不能用 dedupeKey 前缀代替判断——公开建单入口的 requestId/idempotencyKey 会变成 dedupeKey，
   *  用户任务因此可能自称 office_*，被误当办公室会话跳过派发协议、忽略派单 */
  officeAgentId?: string
  /** 脑内会议（Inner Council）参会者只读元数据：由 InnerCouncilService 写入（不走公开建单入口） */
  council?: TaskCouncilMeta
  /** 新版 1v1 专项咨询只读元数据：由 ConsultService 写入（不走公开建单入口） */
  consult?: TaskConsultMeta
  /** 编外借调子单元数据（仅经用户人工审批放行后由 BorrowService / ChildSpawner 写入） */
  borrow?: TaskBorrowMeta
  /** 只读调查子单标记：只由 ChildSpawner.spawnInvestigateChild 写入（不走公开建单入口）。
   *  迟到调查回灌只认它，不按「suppressIssue + trigger=meeting」的形状猜——专项咨询子单形状相同，
   *  升级前的旧调查子单也没有送达记录。 */
  investigation?: boolean
  /** Set only by an explicit start action; scoped to this task, not tool permissions. */
  manualStartConfirmedAt?: number
  /** Background work is still running; Goal evaluation must defer. */
  backgroundRunning?: boolean
  /** 后台任务等待态投影（运行态与重启对账孤儿未知态投影；已入持久化白名单清洗，非运行中终态自动剥离非孤儿态） */
  backgroundWait?: TaskBackgroundWait
  /** 运行期挂起态（领队已派发队员/脑内会议并主动让出并发调度槽、等待回报；非持久态，恢复/终态或重启后自动清空） */
  suspended?: TaskSuspendedState
  /** 运行期实时阶段与卡点快照（纯内存投影，绝不写入 tasks/index.json、不刷新 Issue.updatedAt，终态自动清空） */
  runtimeStatus?: TaskRuntimeStatus
  /** zcode 会话 id，用于续聊 */
  sessionId?: string
  /** Stable snapshot of task content used to invalidate stale approvals. */
  workVersion?: string
  /** Durable idempotency key for replayed creation requests. */
  dedupeKey?: string
  /** The transferable right to review this particular child run. */
  deliveryHandoff?: import('./relay-progress').DeliveryHandoff
  /** The prior leader may no longer retry its integration after transfer. */
  deliveryTransferToTaskId?: string
  /** Inherited pending branches require a fresh source/target review. */
  deliveryIntegrationNeedsReview?: boolean
  deliveryReview?: {
    verdict: 'pass' | 'fail'; childRunId: string; reviewerRunId: string; at: number
    /** 通过时有改动的来源及其提交。领队收尾后清掉；还留着说明领队在合入前中断，由待合入队列接手 */
    sources?: Record<string, string>
    targetBranch?: string
  }
  delegateSourceRunId?: string
  /** 委派子单当前有效 owner Run（P-2 经恢复交接收编后写入；缺省等于 delegateSourceRunId，外部建单不可注入） */
  delegateOwnerRunId?: string
  /** 报告送达领队的时间：委派子单由回灌确认写入；只读调查子单在调查结果回灌成功或迟到回灌送达后写入。
   *  带调查标记却始终没有送达时间的终态调查子单，就是待迟到回灌的那一张。 */
  delegateDeliveredAt?: number
  /** Dispatch identity `${to}\n${prompt}`; legacy records without a key dedupe by reason. */
  delegateRejections?: Array<{ runId: string; reason: string; key?: string; deliveredAt?: number }>
  /** 当前用户输入跨度标识（rsp_ 前缀；用户普通输入新建，其余继承） */
  requestSpanId?: string
  /** 当前阶段标识（确定性派生 seg_<本阶段顶层 Task id>；子单继承父单，接力后继取自身） */
  segmentId?: string
  /** 委派子单回指领队派单账受理记录的逻辑交付标识（dsp_ 前缀；仅子单写入） */
  dispatchId?: string
  dispatchLedger?: DispatchLedger
  feedbackDelivery?: import('./feedback-delivery').FeedbackDelivery
  /** 完成时抓取的 git 改动 */
  gitDiff?: string
  gitStat?: string
  gitSnapshot?: TaskGitSnapshot
  /** 完成时聚合的累计用量 */
  usage?: TaskUsage
  /** 实时会话上下文窗口占用快照（最新单步输入+缓存+输出与模型窗口上限；区别于累计计费 usage） */
  contextUsage?: TaskContextUsage
  /** Latest measured request per sampled turn in the current run, up to 24 turns. */
  contextHistory?: { runId: string; samples: Array<{ turnId: string; usedTokens: number; maxTokens?: number }> }
  /** 事件条数（详情按需加载） */
  eventCount: number
  pendingQuestion?: PendingUserQuestion
  /** 执行/排队期间排队的待发送追问（FIFO，正常完成后自动逐条发送；失败/取消/待选选项时暂停保留） */
  pendingFollowUps?: PendingFollowUp[]
}

/** 执行日志条目（落盘 events.jsonl，UI 逐条渲染） */
export interface TaskEvent {
  seq: number
  ts: number
  execution?: { runId: string; turnId?: string }
  /** Persisted event schema version. `v` is the wire/on-disk spelling. */
  v?: number
  /** Read-side alias accepted for callers that use a descriptive name. */
  version?: number
  /** Stable producer id used to make retries of an append idempotent. */
  id?: string
  eventId?: string
  /** Provider event name, when `kind` is only a compatibility category. */
  type?: string
  /** Original kind retained when an unknown provider event is normalized to raw. */
  rawKind?: string
  /** Whether the event is only an in-memory stream update or a durable record. */
  durability?: TaskEventDurability
  /** OpenCode-style durable declaration. `false` is accepted for live events. */
  durable?: TaskEventDurableMetadata | boolean
  /** Aggregate metadata for durable event streams. */
  aggregate?: TaskEventAggregateMetadata | string
  kind: TaskEventKind
  text?: string
  data?: unknown
}

/** Stable manifest for the compatibility `kind` field. Provider-specific
 * names remain in TASK_EVENT_MANIFEST below, while this list drives legacy
 * event normalization. */
export const TASK_EVENT_KINDS = ['user', 'status', 'text', 'final', 'tool', 'usage', 'error', 'raw', 'monitor'] as const
export type TaskEventKind = typeof TASK_EVENT_KINDS[number]
export function isTaskEventKind(value: unknown): value is TaskEventKind {
  return typeof value === 'string' && (TASK_EVENT_KINDS as readonly string[]).includes(value)
}

export const MONITOR_EVENT_KINDS: readonly MonitorEventKind[] = [
  'child-task', 'dispatch-ack', 'background-task', 'turn', 'tool-call', 'worktree-build', 'external-process'
]
export const MONITOR_EVENT_LIVENESS_VALUES: readonly MonitorEventLiveness[] = ['alive', 'dead', 'unknown']

export function isMonitorEventKind(value: unknown): value is MonitorEventKind {
  return typeof value === 'string' && (MONITOR_EVENT_KINDS as readonly string[]).includes(value)
}

export function isMonitorEventLiveness(value: unknown): value is MonitorEventLiveness {
  return typeof value === 'string' && (MONITOR_EVENT_LIVENESS_VALUES as readonly string[]).includes(value)
}

const MONITOR_EVENT_PHASES = new Set<string>(['started', 'changed', 'ended'])
const MONITOR_EVENT_PROGRESS_VALUES = new Set<string>(['advancing', 'quiet', 'stalled'])
const MONITOR_EVENT_TARGET_OUTCOMES = new Set<string>(['unknown', 'running', 'succeeded', 'failed', 'lost'])
const MONITOR_EVENT_EXITS = new Set<string>(['settled', 'woken', 'capped', 'inactive', 'idle-expired', 'released'])
const MONITOR_EVENT_REASON_CODES = new Set<string>([
  'all-terminal', 'target-lost', 'target-dead', 'wake-condition', 'manual-complete',
  'total-cap', 'idle-budget', 'unknown-budget', 'caller-inactive', 'superseded',
  'user-stop', 'shutdown', 'disposed'
])
const MONITOR_EVENT_ENDED_BY = new Set<string>(['target', 'caller', 'manager', 'ownership'])

function parseMonitorEventFileClue(raw: unknown): MonitorEventFileClue | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.outputPath !== 'string' || !record.outputPath.trim()) return undefined
  if (typeof record.exists !== 'boolean') return undefined
  const clue: MonitorEventFileClue = {
    outputPath: record.outputPath,
    exists: record.exists
  }
  if (typeof record.bytes === 'number' && Number.isFinite(record.bytes) && record.bytes >= 0) clue.bytes = record.bytes
  if (typeof record.mtimeMs === 'number' && Number.isFinite(record.mtimeMs) && record.mtimeMs >= 0) clue.mtimeMs = record.mtimeMs
  if (typeof record.tailPreview === 'string' && record.tailPreview.length > 0) clue.tailPreview = record.tailPreview
  if (typeof record.hasNewOutput === 'boolean') clue.hasNewOutput = record.hasNewOutput
  return clue
}

/** 从任务事件中严格提取结构化监测事件载荷；非 monitor 事件或必填校验失败返回 null */
export function extractMonitorEventData(event: Pick<TaskEvent, 'kind' | 'data'>): MonitorEventData | null {
  if (event.kind !== 'monitor') return null
  const data = taskEventDataRecord(event)
  if (!data || data.schema !== MONITOR_EVENT_SCHEMA_VERSION) return null
  if (typeof data.monitorId !== 'string' || !data.monitorId.trim()) return null
  if (!isMonitorEventKind(data.monitorKind)) return null
  if (typeof data.phase !== 'string' || !MONITOR_EVENT_PHASES.has(data.phase)) return null
  if (!data.target || typeof data.target !== 'object' || Array.isArray(data.target)) return null
  const rawTarget = data.target as Record<string, unknown>
  if (!isMonitorEventKind(rawTarget.type) || typeof rawTarget.id !== 'string' || !rawTarget.id.trim()) return null
  if (!isMonitorEventLiveness(data.liveness)) return null
  if (typeof data.progress !== 'string' || !MONITOR_EVENT_PROGRESS_VALUES.has(data.progress)) return null
  if (typeof data.evidenceKind !== 'string' || !data.evidenceKind.trim()) return null
  if (typeof data.elapsedMs !== 'number' || !Number.isFinite(data.elapsedMs) || data.elapsedMs < 0) return null

  const target: MonitorEventTarget = {
    type: rawTarget.type,
    id: rawTarget.id,
    ...(typeof rawTarget.attempt === 'number' && Number.isFinite(rawTarget.attempt) && rawTarget.attempt >= 0 ? { attempt: rawTarget.attempt } : {}),
    ...(typeof rawTarget.runId === 'string' && rawTarget.runId.trim() ? { runId: rawTarget.runId } : {}),
    ...(typeof rawTarget.label === 'string' && rawTarget.label.trim() ? { label: rawTarget.label } : {}),
    ...(isBackgroundTaskKind(rawTarget.kind) ? { kind: rawTarget.kind } : {})
  }

  const phase = data.phase as MonitorEventPhase
  const fileClue = data.fileClue !== undefined ? parseMonitorEventFileClue(data.fileClue) : undefined

  return {
    schema: MONITOR_EVENT_SCHEMA_VERSION,
    monitorId: data.monitorId,
    monitorKind: data.monitorKind,
    phase,
    target,
    liveness: data.liveness,
    progress: data.progress as MonitorEventProgress,
    evidenceKind: data.evidenceKind,
    elapsedMs: data.elapsedMs,
    ...(phase === 'ended' && typeof data.exit === 'string' && MONITOR_EVENT_EXITS.has(data.exit) ? { exit: data.exit as MonitorEventExit } : {}),
    ...(phase === 'ended' && typeof data.reasonCode === 'string' && MONITOR_EVENT_REASON_CODES.has(data.reasonCode) ? { reasonCode: data.reasonCode as MonitorEventReasonCode } : {}),
    ...(phase === 'ended' && typeof data.endedBy === 'string' && MONITOR_EVENT_ENDED_BY.has(data.endedBy) ? { endedBy: data.endedBy as MonitorEventData['endedBy'] } : {}),
    ...(phase === 'ended' && typeof data.targetOutcome === 'string' && MONITOR_EVENT_TARGET_OUTCOMES.has(data.targetOutcome) ? { targetOutcome: data.targetOutcome as MonitorEventTargetOutcome } : {}),
    ...(typeof data.reconciled === 'boolean' ? { reconciled: data.reconciled } : {}),
    ...(typeof data.orphaned === 'boolean' ? { orphaned: data.orphaned } : {}),
    ...(fileClue ? { fileClue } : {})
  }
}

/** Event schema version written by the local EventLog. */
export const TASK_EVENT_SCHEMA_VERSION = 1 as const

/**
 * 工具调用的编辑元数据，挂在 `kind: 'tool'` 事件的 `data.edit` 上（可选）。
 *
 * 契约（解析端 src/main/backends/edit-meta.ts 的 parseEditMeta，字段名/含义两边一致）：
 * - `file`     被改动的文件路径（patch 取 patch 头，写/编辑类取 file_path/path）
 * - `additions` 新增行数，`deletions` 删除行数（均 >= 0，按全文统计，不受截断影响）
 * - `content`  Write/NotebookEdit 类写入后的内容；`oldString`/`newString` Edit 类替换前后文本
 *   （MultiEdit 的 newString 为多段拼接）；三者各 64KB 上限
 * - `truncated` 任一字符串字段被截断时为 true，渲染层据此提示"内容不完整"
 *
 * 只有编辑类工具才有该字段；`TaskEvent.data` 是宽松类型，读取方需自行判形。
 */
export interface ToolEditMeta {
  file: string
  additions: number
  deletions: number
  content?: string
  oldString?: string
  newString?: string
  truncated?: boolean
}

/** AgentDeck MCP 协议动作事件的 `TaskEvent.type` 标识（附在 `kind: 'status'` 持久化事件上，供渲染层卡片化） */
export const PROTOCOL_ACTION_EVENT_TYPE = 'agentdeck.action' as const

/** 编排层向父会话回灌结果开启新逻辑回合的结构化边界事件标识（附在 `kind: 'status'` 持久化事件上，供 TurnTimeline 精准切分回合） */
export const FEEDBACK_BOUNDARY_EVENT_TYPE = 'agentdeck.feedback' as const

export type FeedbackBoundaryChannel =
  | 'delegate'
  | 'delegate_early_fail'
  | 'delegate_budget_tail'
  | 'delegate_reject'
  | 'delegate_policy_reject'
  | 'council'
  | 'consult'
  | 'investigate'
  | 'investigate_notice'
  | 'borrow'

export interface FeedbackBoundaryEventData {
  feedbackId?: string
  channel: FeedbackBoundaryChannel
  boundary: 'turn-start'
}

/** 判断一条任务事件是否为结构化回灌回合边界事件（与历史中文正则双轨兼容） */
export function isFeedbackBoundaryEvent(event: Pick<TaskEvent, 'kind' | 'type' | 'data'>): boolean {
  if (event.kind !== 'status' || event.type !== FEEDBACK_BOUNDARY_EVENT_TYPE) return false
  const rec = taskEventDataRecord(event)
  return rec?.boundary === 'turn-start'
}

/** MCP 结构化协作动作快照：主进程落盘于 `event.data.action`，渲染层按与 XML 相同的特殊卡片/芯片渲染 */
export type ProtocolActionData =
  | { kind: 'ask_user'; questionId: string; title?: string; description?: string; questions: Array<{ question: string; options: string[]; multiSelect?: boolean; allowCustom?: boolean }> }
  | {
      kind: 'delegate'
      to: string
      reason?: string
      prompt: string
      childId?: string
      thinking?: ThinkingLevel
      isolatedWorktree?: boolean
    }
  | {
      kind: 'followup'
      to: string
      childId: string
      reason?: string
      prompt: string
      thinking?: ThinkingLevel
      isolatedWorktree?: boolean
    }
  | {
      kind: 'continue'
      mode?: import('./relay-progress').RelayMode
      start: 'auto' | 'parked'
      brief: string
      thinking?: ThinkingLevel
    }
  | {
      kind: 'conclude_relay'
      status: RelayConclusionStatus
      summary: string
      completedPhases?: string[]
      remainingPhases?: string[]
    }
  | {
      kind: 'family_note'
      op: 'add' | 'update' | 'delete'
      noteId?: string
      content?: string
      authorName?: string
    }
  | {
      kind: 'round'
      outcome: 'action' | 'no_action' | 'failed'
      reason?: string
      dispatchDecision?: DispatchDecision
      dispatchReason?: string
    }
  | {
      kind: 'review'
      of: string
      verdict: 'pass' | 'fail'
      note?: string
      childId?: string
      /** 结论来自回复正文里的 <review>，正文已显示审核标记 */
      fromText?: true
    }
  | {
      kind: 'consult'
      consultId?: string
      childTaskId?: string
      targetAgentId?: string
      to: string
      reason?: string
      prompt: string
      continueConsultId?: string
      round?: number
    }
  | {
      kind: 'investigate'
      to: string
      reason?: string
      prompt: string
      thinking?: ThinkingLevel
    }
  | {
      kind: 'council'
      councilId: string
      topic: string
      rounds: 1 | 2
      members: Array<{ name: string; backend: string; rolePrompt: string; taskId?: string }>
    }
  | {
      kind: 'borrow'
      borrowId?: string
      to: string
      mode: BorrowMode
      prompt: string
      reason?: string
      sparse?: string
      thinking?: ThinkingLevel
      status?: 'pending_approval' | 'approved' | 'rejected'
      grant?: BorrowGrant
      childTaskId?: string
    }

/** 从任务事件中安全提取结构化 MCP 协议动作；普通状态事件返回 null */
export function extractProtocolAction(event: Pick<TaskEvent, 'type' | 'data'>): ProtocolActionData | null {
  if (event.type !== PROTOCOL_ACTION_EVENT_TYPE) return null
  const rec = taskEventDataRecord(event)
  const raw = rec?.action
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const a = raw as Record<string, unknown>
  const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
  const optThinking = (v: unknown): ThinkingLevel | undefined => (isThinkingLevel(v) ? v : undefined)
  switch (a.kind) {
    case 'ask_user': {
      if (typeof a.questionId !== 'string' || !a.questionId || !Array.isArray(a.questions)) return null
      const questions: Array<{ question: string; options: string[]; multiSelect?: boolean; allowCustom?: boolean }> = []
      for (const rawQuestion of a.questions) {
        if (!rawQuestion || typeof rawQuestion !== 'object' || Array.isArray(rawQuestion)) return null
        const q = rawQuestion as Record<string, unknown>
        if (typeof q.question !== 'string' || !Array.isArray(q.options) || !q.options.every((v: unknown) => typeof v === 'string')) return null
        if (q.multiSelect !== undefined && typeof q.multiSelect !== 'boolean') return null
        if (q.allowCustom !== undefined && typeof q.allowCustom !== 'boolean') return null
        questions.push({ question: q.question, options: q.options as string[], ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}), ...(q.allowCustom !== undefined ? { allowCustom: q.allowCustom } : {}) })
      }
      return { kind: 'ask_user', questionId: a.questionId, ...(optStr(a.title) ? { title: optStr(a.title) } : {}), ...(optStr(a.description) ? { description: optStr(a.description) } : {}), questions }
    }
    case 'delegate': {
      if (typeof a.to !== 'string' || !a.to || typeof a.prompt !== 'string') return null
      return {
        kind: 'delegate',
        to: a.to,
        prompt: a.prompt,
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(optStr(a.childId) ? { childId: optStr(a.childId) } : {}),
        ...(optThinking(a.thinking) ? { thinking: optThinking(a.thinking) } : {}),
        ...(a.isolatedWorktree === true ? { isolatedWorktree: true } : {})
      }
    }
    case 'followup': {
      if (typeof a.to !== 'string' || !a.to || typeof a.childId !== 'string' || !a.childId || typeof a.prompt !== 'string') return null
      return {
        kind: 'followup',
        to: a.to,
        childId: a.childId,
        prompt: a.prompt,
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(optThinking(a.thinking) ? { thinking: optThinking(a.thinking) } : {}),
        ...(a.isolatedWorktree === true ? { isolatedWorktree: true } : {})
      }
    }
    case 'continue': {
      if ((a.start !== 'auto' && a.start !== 'parked') || typeof a.brief !== 'string') return null
      return {
        kind: 'continue',
        ...(a.mode === 'context' || a.mode === 'phase' ? { mode: a.mode } : {}),
        start: a.start,
        brief: a.brief,
        ...(optThinking(a.thinking) ? { thinking: optThinking(a.thinking) } : {})
      }
    }
    case 'conclude_relay': {
      if ((a.status !== 'all_done' && a.status !== 'paused' && a.status !== 'blocked') || typeof a.summary !== 'string' || !a.summary) return null
      const completedPhases = Array.isArray(a.completedPhases) ? a.completedPhases.filter((v): v is string => typeof v === 'string' && !!v) : undefined
      const remainingPhases = Array.isArray(a.remainingPhases) ? a.remainingPhases.filter((v): v is string => typeof v === 'string' && !!v) : undefined
      return {
        kind: 'conclude_relay',
        status: a.status,
        summary: a.summary,
        ...(completedPhases?.length ? { completedPhases } : {}),
        ...(remainingPhases?.length ? { remainingPhases } : {})
      }
    }
    case 'family_note': {
      if (a.op !== 'add' && a.op !== 'update' && a.op !== 'delete') return null
      return {
        kind: 'family_note',
        op: a.op,
        ...(optStr(a.noteId) ? { noteId: optStr(a.noteId) } : {}),
        ...(optStr(a.content) ? { content: optStr(a.content) } : {}),
        ...(optStr(a.authorName) ? { authorName: optStr(a.authorName) } : {})
      }
    }
    case 'round': {
      if (a.outcome !== 'action' && a.outcome !== 'no_action' && a.outcome !== 'failed') return null
      const dispatchDecision = isDispatchDecision(a.dispatchDecision) ? a.dispatchDecision : undefined
      const rawDispatchReason = typeof a.dispatchReason === 'string' ? a.dispatchReason.trim() : ''
      const dispatchReason = rawDispatchReason ? rawDispatchReason.slice(0, 120) : undefined
      return {
        kind: 'round',
        outcome: a.outcome,
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(dispatchDecision ? { dispatchDecision } : {}),
        ...(dispatchReason ? { dispatchReason } : {})
      }
    }
    case 'review': {
      if (typeof a.of !== 'string' || !a.of || (a.verdict !== 'pass' && a.verdict !== 'fail')) return null
      return {
        kind: 'review',
        of: a.of,
        verdict: a.verdict,
        ...(optStr(a.note) ? { note: optStr(a.note) } : {}),
        ...(optStr(a.childId) ? { childId: optStr(a.childId) } : {}),
        ...(a.fromText === true ? { fromText: true as const } : {})
      }
    }
    case 'consult': {
      if (typeof a.to !== 'string' || !a.to || typeof a.prompt !== 'string') return null
      const round = typeof a.round === 'number' && Number.isInteger(a.round) && a.round > 0 ? a.round : undefined
      return {
        kind: 'consult',
        to: a.to,
        prompt: a.prompt,
        ...(optStr(a.consultId) ? { consultId: optStr(a.consultId) } : {}),
        ...(optStr(a.childTaskId) ? { childTaskId: optStr(a.childTaskId) } : {}),
        ...(optStr(a.targetAgentId) ? { targetAgentId: optStr(a.targetAgentId) } : {}),
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(optStr(a.continueConsultId) ? { continueConsultId: optStr(a.continueConsultId) } : {}),
        ...(round !== undefined ? { round } : {})
      }
    }
    case 'investigate': {
      if (typeof a.to !== 'string' || !a.to || typeof a.prompt !== 'string') return null
      return {
        kind: 'investigate',
        to: a.to,
        prompt: a.prompt,
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(optThinking(a.thinking) ? { thinking: optThinking(a.thinking) } : {})
      }
    }
    case 'council': {
      if (typeof a.councilId !== 'string' || !a.councilId || typeof a.topic !== 'string' || !a.topic) return null
      const rounds = a.rounds === 2 ? 2 : a.rounds === 1 ? 1 : null
      if (!rounds || !Array.isArray(a.members)) return null
      const members = a.members
        .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && !Array.isArray(m))
        .filter((m) => typeof m.name === 'string' && !!m.name && typeof m.backend === 'string' && typeof m.rolePrompt === 'string')
        .map((m) => ({
          name: m.name as string,
          backend: m.backend as string,
          rolePrompt: m.rolePrompt as string,
          ...(typeof m.taskId === 'string' && m.taskId ? { taskId: m.taskId } : {})
        }))
      if (!members.length) return null
      return {
        kind: 'council',
        councilId: a.councilId,
        topic: a.topic,
        rounds,
        members
      }
    }
    case 'borrow': {
      if (typeof a.to !== 'string' || !a.to || typeof a.prompt !== 'string' || !isBorrowMode(a.mode)) return null
      const status = a.status === 'pending_approval' || a.status === 'approved' || a.status === 'rejected' ? a.status : undefined
      return {
        kind: 'borrow',
        to: a.to,
        mode: a.mode,
        prompt: a.prompt,
        ...(optStr(a.borrowId) ? { borrowId: optStr(a.borrowId) } : {}),
        ...(optStr(a.reason) ? { reason: optStr(a.reason) } : {}),
        ...(optStr(a.sparse) ? { sparse: optStr(a.sparse) } : {}),
        ...(optThinking(a.thinking) ? { thinking: optThinking(a.thinking) } : {}),
        ...(status ? { status } : {}),
        ...(isBorrowGrant(a.grant) ? { grant: a.grant } : {}),
        ...(optStr(a.childTaskId) ? { childTaskId: optStr(a.childTaskId) } : {})
      }
    }
    default:
      return null
  }
}

export type TaskEventDurability = 'durable' | 'live'

/** Durable metadata follows the OpenCode event contract while remaining optional. */
export interface TaskEventDurableMetadata {
  aggregate: string
  aggregateId?: string
  seq?: number
  version: number
}

export interface TaskEventAggregateMetadata {
  aggregate?: string
  id?: string
  seq?: number
  version?: number
}

/** Single source of truth for the provider event names with special replay semantics. */
export const TASK_EVENT_MANIFEST = {
  'text.delta': 'live',
  'reasoning.delta': 'live',
  'tool.input.delta': 'live',
  'compaction.delta': 'live',
  'text.ended': 'durable',
  'tool.result': 'durable',
  'tool.success': 'durable',
  'tool.error': 'durable'
} as const

function taskEventDataRecord(event: Pick<TaskEvent, 'data'>): Record<string, unknown> | undefined {
  return event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : undefined
}

/** Return the provider event name used to select a manifest entry. */
export function taskEventType(event: Pick<TaskEvent, 'type' | 'data'>): string | undefined {
  if (typeof event.type === 'string' && event.type) return event.type
  const data = taskEventDataRecord(event)
  for (const key of ['type', 'eventType', 'event']) {
    if (typeof data?.[key] === 'string' && data[key]) return data[key] as string
  }
  return undefined
}

/** Stream fragments are live-only; old `kind: text` events remain durable. */
export function isTaskEventLiveOnly(event: Pick<TaskEvent, 'kind' | 'type' | 'data' | 'durability' | 'durable'>): boolean {
  if (event.durability === 'live' || event.durable === false) return true
  if (event.durability === 'durable' || event.durable === true || (event.durable && typeof event.durable === 'object')) return false
  const type = taskEventType(event)
  return !!type && TASK_EVENT_MANIFEST[type as keyof typeof TASK_EVENT_MANIFEST] === 'live'
}

export function isTaskEventDurable(event: Pick<TaskEvent, 'kind' | 'type' | 'data' | 'durability' | 'durable'>): boolean {
  return !isTaskEventLiveOnly(event)
}

export type Theme = 'dark' | 'light' | 'system'

/** 聊天渲染配色方案：根元素 data-chat-palette 属性驱动（tokens.css / chat-render.css 按属性选择器切换色板） */
export const CHAT_PALETTES = ['prism', 'neon', 'pastel', 'minimal'] as const
export type ChatPalette = (typeof CHAT_PALETTES)[number]

/** 界面主题：根元素 data-skin 驱动（tokens.css 为曜石基础值，skins.css 覆盖其余各套），与深浅 theme 正交 */
export const SKINS = ['obsidian', 'deck', 'aurora', 'ink', 'ember'] as const
export type Skin = (typeof SKINS)[number]

/** 窗口标题栏配色：与 tokens.css / skins.css 的 --app-shell、--text-dim 同值（smoke-skins 校验） */
export const SKIN_CHROME: Record<Skin, Record<'dark' | 'light', { backgroundColor: string; symbolColor: string }>> = {
  obsidian: { dark: { backgroundColor: '#0a0b0f', symbolColor: '#a4abba' }, light: { backgroundColor: '#e9ebf1', symbolColor: '#525a6b' } },
  deck: { dark: { backgroundColor: '#0a1012', symbolColor: '#a0b5b2' }, light: { backgroundColor: '#d9e1e0', symbolColor: '#435654' } },
  aurora: { dark: { backgroundColor: '#0d0b1f', symbolColor: '#bdb8d8' }, light: { backgroundColor: '#e4e0f5', symbolColor: '#554f70' } },
  ink: { dark: { backgroundColor: '#0d0d0d', symbolColor: '#b0b0ac' }, light: { backgroundColor: '#e9e9e6', symbolColor: '#4f4f4c' } },
  ember: { dark: { backgroundColor: '#130c11', symbolColor: '#c4b0b4' }, light: { backgroundColor: '#eee2e1', symbolColor: '#66494f' } }
}
/** 主任务与委派队员并发数合法区间（前后端与设置页滑杆唯一真相源） */
export const CONCURRENCY_MIN = 1
export const CONCURRENCY_MAX = 32

export interface AppSettings {
  theme: Theme
  skin: Skin // 界面主题（曜石/甲板/极光/墨纸/余烬），默认 obsidian
  calmEffects: boolean // 减少视效：停用环境光与运行态流光动画
  uiFontSize: number // 界面字号基准（px），字阶令牌由 calc(var(--ui-font-size) ± N) 推导；合法区间 [12,16]
  chatPalette: ChatPalette // 聊天渲染配色（棱镜/霓虹/柔彩/极简），默认 prism
  zcodePath: string // zcode.cjs 路径
  dshPath: string // deepseek-harness bin.js 路径（留空自动扫描）
  nodePath: string // 用来跑 zcode.cjs 的 node；空 = process.execPath 或 PATH 上的 node
  concurrency: number
  notifyOnDone: boolean
  codexControlled?: boolean
  mode: 'yolo' | 'build' | 'edit' | 'plan'
  workerConcurrency: number
  sharedDir: string // 共享目录（技能库）；空串 = 默认 ~/.agentdeck，实际路径解析集中在主进程
  // —— 运行调优参数（设置界面「调优」分区；保持默认 = 出厂行为）——
  turnIdleTimeoutMs: number // 回合空转看门狗：等待终态期间无任何事件达此时长判超时（有事件续命）
  permissionTimeoutMs: number // 权限请求无响应自动拒绝时限
  composerPrediction?: import('./composer-prediction').PredictionMode
  triageTimeoutMs: number // 分诊师评估超时兜底上限（默认 5 分钟；超时自动降级默认档）
  maxRetryAttempts: number // 瞬态失败（限流/超时/崩溃/沙箱）自动重试上限
  retryBackoffMs: number // 限流（429）退避时长
  delegateMaxRounds: number // 单领队委派循环轮数上限
  delegateMaxTotalRounds: number // 全链委派轮数预算（二层委派祖先轮数计入）
  delegateMaxDepth: number // 委派层级上限（领队→子领队→队员）
  doomLoopThreshold: number // 同名同参工具连续调用 N 次触发人工确认
  worktreeMaxAgeDays: number // 委派 worktree 回收年龄（天），手动清理时超过即回收
  /** 委派子单审核 pass 后自动合入当前工作分支（如 main），收尾时兜底合入未标 fail 的 done 子单；关闭时仅合入隔离集成分支 agentdeck/task-<id>；默认 true */
  autoMergeToBase?: boolean
  /** 咨询触发模式：off=关闭；confirm=发起前弹倒计时确认条（默认，超时默许）；auto=透明直跑无需确认 */
  consultMode?: ConsultMode
  /** 咨询倒计时确认条默认秒数（2–30，默认 5） */
  consultConfirmSeconds?: number
  /** 单任务允许发起咨询的次数上限（0–10，默认 3；0 = 禁用） */
  maxConsultsPerTask?: number
  /** @deprecated 旧开关，向后兼容归一化（仅当 consultMode 未显式指定时生效） */
  consultEnabled?: boolean
  /** 单领队允许 Copy 派生的全局专职分身上限（默认 6） */
  maxGlobalClonesPerLeader?: number
  /** 单领队单工作区允许 Copy 派生的工作区专属分身上限（默认 4） */
  maxWorkspaceClonesPerLeader?: number
  /** 单任务允许发起脑内会议次数上限（0 = 禁用，默认 3） */
  maxCouncilsPerTask?: number
  /** 单场脑内会议允许分裂的最大分身人数上限（1–10，默认 4；不限最少人数） */
  maxCouncilMembers?: number
  /** 是否允许领队申请借用未分配的编外队员（必须人工审批放行，默认 true） */
  borrowEnabled?: boolean
  /** 单任务允许发起编外借调审批的次数上限（0–10，默认 3；0 = 禁用） */
  maxBorrowsPerTask?: number
  rulesInjectMaxChars?: number // 开发规则注入系统提示词的总字符预算（默认 4000 = WORKSPACE_RULES_INJECT_MAX_CHARS，1000–200000）
  updateFeedUrl?: string // 热更 feed 基址；空 = 内置 DEFAULT_FEED_BASE
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'light',
  skin: 'obsidian',
  calmEffects: false,
  uiFontSize: 14,
  chatPalette: 'prism',
  zcodePath: '',
  dshPath: '',
  nodePath: '',
  concurrency: 1,
  notifyOnDone: true,
  mode: 'yolo',
  workerConcurrency: 3,
  sharedDir: '',
  turnIdleTimeoutMs: 600_000,
  permissionTimeoutMs: 300_000,
  composerPrediction: 'local',
  triageTimeoutMs: 300_000,
  maxRetryAttempts: 2,
  retryBackoffMs: 60_000,
  delegateMaxRounds: 6,
  delegateMaxTotalRounds: 8,
  delegateMaxDepth: 3,
  doomLoopThreshold: 3,
  worktreeMaxAgeDays: 30,
  autoMergeToBase: true,
  consultMode: DEFAULT_CONSULT_MODE,
  consultConfirmSeconds: DEFAULT_CONSULT_CONFIRM_SECONDS,
  maxConsultsPerTask: DEFAULT_MAX_CONSULTS_PER_TASK,
  maxGlobalClonesPerLeader: 6,
  maxWorkspaceClonesPerLeader: 4,
  maxCouncilsPerTask: 3,
  maxCouncilMembers: DEFAULT_INNER_COUNCIL_MAX_MEMBERS,
  borrowEnabled: DEFAULT_BORROW_ENABLED,
  maxBorrowsPerTask: DEFAULT_MAX_BORROWS_PER_TASK
}

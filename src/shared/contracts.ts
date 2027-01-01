import type { AcceptanceCriterion, AgentThinking, Automation, AutomationDryRunResult, AutomationRunRecord, AppSettings, AnalyticsSummary, Comment, ContextCompactResult, Goal, GoalApprovalSnapshot, GoalCheckpoint, GoalEvolutionPatch, GoalSpecDecision, GoalSpecSnapshot, GoalRun, GoalStatus, Issue, IssuePriority, IssueStatus, PendingFollowUp, Run, RunTrigger, RuntimeSnapshot, Task, TaskEvent, TaskForkMode, TaskRuntimeDiagnostics, TaskStatus, TaskTransferMeta, ThinkingLevel, ThinkingSource } from './types'
import type { SkillDetail, SkillMeta, SkillTarget, SyncState } from './skills'
import type { AgentBundleApplyResult, AgentBundleExportResult, AgentBundlePreviewResult } from './agent-bundle'
import type { AgentDraft, DraftResult, ExportResult, ImproveResult, ImportResult, EvaluateResult } from './forge'
import type { TriageAssessInput, TriageAssessResult } from './triage'
import type { MeetingDoc, MeetingExportResult, MeetingExportTarget, MeetingRoomCreateInput, MeetingUserAction } from './meeting-room'
import type { Meeting, MeetingTurnDetail, MeetingTurnReadQuery, MeetingTurnPage, MeetingMemberExecutions } from './meeting'
import type { AgyAccountStatus, AgySwitchSessionView, OAuthStartResult, OAuthStatusResult, PresetProbeResult, QuotaWidgetState, SubscriptionAccountView, SubscriptionProvider } from './subscriptions'
import type { WorkspaceMemoryListResult, WorkspaceMemoryMutationResult, WorkspaceMemoryUpsertInput } from './workspace-memory'
import type { RuleScope, WorkspaceRuleUpsertInput, WorkspaceRulesListResult, WorkspaceRulesMutationResult } from './workspace-rules'
import type { AgentRevisionRecord, WorkerReviewRecord, WorkerReviewSummary } from './team-evolution'
import type {
  DevServerDetection,
  DevServerState,
  SandboxRegisterInput,
  SandboxRegisterResult,
  WorkspaceFileChangedEvent,
  WorkspacePreviewMeta,
  WorkspaceWatchResult
} from './preview'
import type { InnerCouncilRecord } from './inner-council'
import type { ConsultConfirmResolution, ConsultRecord, PendingConsultBatch } from './consult'
import type { BorrowApprovalResolution, BorrowRecord, PendingBorrowBatch } from './borrow'
import type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueMutationInput, LastOpenIssueRecord } from './last-open-issue'
export type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueMutationInput, LastOpenIssueRecord } from './last-open-issue'
import type {
  FamilyNoteAddInput,
  FamilyNoteDeleteInput,
  FamilyNoteMutationResult,
  FamilyNotesListResult,
  FamilyNotesSnapshot,
  FamilyNoteToggleLockInput,
  FamilyNoteUpdateInput
} from './family'
export type {
  FamilyMeetingLike,
  FamilyNote,
  FamilyNoteActor,
  FamilyNoteAddInput,
  FamilyNoteAuthorType,
  FamilyNoteDeleteInput,
  FamilyNoteMutationErrorCode,
  FamilyNoteMutationResult,
  FamilyNoteRunnerPort,
  FamilyNotesListResult,
  FamilyNotesSnapshot,
  FamilyNoteToggleLockInput,
  FamilyNoteUpdateInput,
  FamilyTaskLike,
  RelayConclusion,
  RelayConclusionInput,
  RelayConclusionStatus
} from './family'
export type {
  EffectiveWorkspaceRule,
  RuleMatchContext,
  RuleScope,
  RuleTarget,
  WorkspaceRuleEntry,
  WorkspaceRulePreset,
  WorkspaceRuleUpsertInput,
  WorkspaceRulesListResult,
  WorkspaceRulesMutationResult
} from './workspace-rules'
export type {
  InnerCouncilMemberInput,
  InnerCouncilMemberRecord,
  InnerCouncilMemberStatus,
  InnerCouncilRecord,
  InnerCouncilRequest,
  InnerCouncilRoundEntry,
  InnerCouncilStatus,
  TaskCouncilMeta
} from './inner-council'
export type {
  AgentRevisionRecord,
  AgentRevisionSnapshot,
  CloneWorkerInput,
  TeamEvolutionLimits,
  TuneWorkerInput,
  WorkerReviewRecord,
  WorkerReviewSummary
} from './team-evolution'
export type {
  DevServerDetection,
  DevServerScriptInfo,
  DevServerState,
  PreviewCategory,
  SandboxRegisterInput,
  SandboxRegisterResult,
  WorkspaceFileChangedEvent,
  WorkspacePreviewMeta,
  WorkspaceWatchResult
} from './preview'
export type {
  MemoryActor,
  MemoryCategory,
  MemoryFreshnessState,
  MemoryRefAnchor,
  WorkspaceMemoryEntry,
  WorkspaceMemoryEntryView,
  WorkspaceMemoryFreshness,
  WorkspaceMemoryIndexItem,
  WorkspaceMemoryListResult,
  WorkspaceMemoryMutationResult,
  WorkspaceMemoryUpsertInput
} from './workspace-memory'
import type {
  CatalogEntry,
  CliImportItemInput,
  CliImportResult,
  CliScanResult,
  DiscoveredAsset,
  ExtSourceMeta,
  HookDetail,
  HookGroup,
  HookMeta,
  HookTarget,
  MarketplacePluginInfo,
  MarketplaceRegisterResult,
  MarketplaceStatus,
  McpImportJsonResult,
  McpMeta,
  McpProbeResult,
  McpTarget,
  McpTransport,
  PluginCliResult,
  PluginInventoryItem,
  RegisteredMarketplace,
  SkillDiscoveryGroup,
  SkillsFromUrlResult,
  SkillsShEntry
} from './extensions'

/** Loop 4 规格进化输入：patch 为提议的规格变更，approve=true 才会应用（结果闸门结论随行记录）。 */
export interface GoalEvolveInput {
  patch?: GoalEvolutionPatch
  approve?: boolean
  outcomeGatePassed?: boolean
  ambiguityScore?: number
  /** Independent approval record; required on the production IPC path. */
  approvalSnapshot?: GoalApprovalSnapshot
}

import type { PermissionReply, PublishedPermission } from './permission-protocol'
export type { PermissionDecision, PermissionReply, PublishedPermission } from './permission-protocol'

export interface PermissionRequest {
  connectionId?: string
  connectionSignal?: AbortSignal
  requestId: string | number
  /** Snapshot of the task content this approval was issued for. */
  workVersion?: string | number
  toolName: string
  reason: string
  riskLevel: string
  input?: unknown
  options: import('./permission-protocol').PermissionOption[]
}

/** 后台等待操作（tasks:complete-bg-wait）的乐观身份守卫，防旧横幅误触新运行的跳过/取消 */
export interface CompleteBackgroundWaitOptions {
  /** 显式动作类型：dismiss-orphaned 只允许收起孤儿未知态，绝不落入 post-turn 跳过；skip 只允许跳过在跑等待 */
  action?: 'skip' | 'dismiss-orphaned'
  /** 触发点击时观测到的 task.runId（可选） */
  runId?: string
  /** 触发点击时观测到的 backgroundWait.since（可选） */
  since?: number
}

export interface AgentInfo {
  maxConcurrentTasks?: number
  id: string
  name: string
  backend: string
  model?: string
  presetId?: string
  thinking?: AgentThinking
  /** 思考协议（档位词表）：'auto'/未设 = 按后端与模型名自动判断；协议表 id（见 shared/thinking.ts）；'custom:low,high' = 自定义档位列表 */
  thinkingProtocol?: string
  sharedWorkspace?: boolean
  note?: string
  color: string
  role?: string
  systemPrompt?: string
  subordinates?: string[]
  /** 可咨询的专员（agent id 列表）——1v1 专项讨论、共享只读查码给设计建议 */
  consultants?: string[]
  /** 源通用原型 ID（非空表示由领队 Copy 派生的专职队员） */
  derivedFrom?: string
  /** 派生此队员的领队 ID */
  ownerLeaderId?: string
  /** 工作区作用域键列表（空/缺省 = 全局专职；非空 = 仅匹配工作区可见） */
  workspaceKeys?: string[]
  /** 用户锁定标记（true 时领队不可再自动改写或退役） */
  locked?: boolean
  /** 用户停用标记（true 时保留编制但不参与协作：领队看不到、派不到、借不到，也不可被咨询） */
  disabled?: boolean
  /** 领队已停用的通用原型 ID 列表（需存在全局替代者才允许停用） */
  mutedPrototypes?: string[]
  /** 按需会话级挂载的 MCP 服务器名称列表 */
  attachedMcpServers?: string[]
  /** 所属自定义分组 ID（仅执行 Agent 可选；未设或指向已删分组时自动归入「未分组」） */
  groupId?: string
  /** 公共队员标记：true 时自动进入每位队长的有效队员清单（显式队员 ∪ 公共队员去重合并，不写进各队长 subordinates）；系统 Agent 强制剥离 */
  isPublic?: boolean
  /** 显式队长标记：true 时无需分配专属队员或填写队长头衔即认定为队长，并自动纳入所有公共队员；系统 Agent 强制剥离 */
  isLeader?: boolean
}

/** Agent 自定义分组（文件夹式单选）：执行 Agent 可选归属 1 组，未指定归入「未分组」；系统内置引擎不参与 */
export interface AgentGroup {
  id: string
  name: string
  color: string
  description?: string
  order: number
  createdAt: number
}

export interface AgentModelCatalog {
  /** 请求回显（agents:models 带；presets:models 不带——预设不绑定平台） */
  backend?: string
  source: 'catalog' | 'freeform'
  default?: string
  models: string[]
}

export interface PresetInfo {
  id: string
  name: string
  baseURL: string
  apiKey: string
  /** 线协议：openai = OpenAI 兼容（OpenRouter/OneAPI 等 /chat/completions），anthropic = /messages；缺省按 baseURL 推断 */
  protocol?: 'anthropic' | 'openai'
  note?: string
  createdAt: number
}

export interface TaskCreateInput {
  memoryBudget?: import('./memory-budget').MemoryBudget
  teamCollab?: import('./team-collab').TeamCollabRequest
  title: string
  prompt: string
  workdir: string
  backend?: string
  agentId?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  handoff?: string
  continuousRelay?: boolean
  startNow?: boolean
  trigger?: RunTrigger
  /** Stable request key for replay-safe Task creation across restarts. */
  requestId?: string
  /** Alias accepted by API clients. */
  idempotencyKey?: string
}

export interface IssueCreateInput {
  memoryBudget?: import('./memory-budget').MemoryBudget
  teamCollab?: import('./team-collab').TeamCollabRequest
  title: string
  description: string
  workdir: string
  agentId?: string
  backend?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  handoff?: string
  continuousRelay?: boolean
  startNow?: boolean
  trigger?: RunTrigger
  requestId?: string
  idempotencyKey?: string
}

export type { TaskForkMode }

export interface IssueUpdatePatch {
  priority?: IssuePriority
  labels?: string[]
  dueDate?: number
  status?: IssueStatus
  pinned?: boolean
  pinNote?: string
}

export interface IssueForkInput {
  sourceTaskId: string
  prompt: string
  title?: string
  agentId?: string
  backend?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  startNow?: boolean
  pinSource?: boolean
  pinNote?: string
  /** 是否把原家族的临时备注快照拷贝到 Fork 出的新 Issue 家族（默认 false） */
  copyFamilyNotes?: boolean
}

export interface IssueForkResult {
  ok: boolean
  error?: string
  issue?: Issue
  taskId?: string
  forkMode?: TaskForkMode
  sourceIssue?: Issue | null
}

export type { TaskTransferMeta }

export interface IssueTransferPreviewStats {
  chainLength: number
  turnsCount: number
  childrenCount: number
  touchedFilesCount: number
  gitBranch?: string
  gitDirtyCount?: number
  integrationBranch?: string
  failureCode?: string
}

/** 由主进程生成的转接快照版本，不向渲染层暴露运行凭据。 */
export interface IssueTransferPreview {
  previewRevision?: string
  latestTaskId?: string
  hasPendingQuestion?: boolean
  ok: boolean
  error?: string
  sourceTaskId?: string
  issueId?: string
  issueIdentifier?: string
  issueTitle?: string
  sourceStatus?: TaskStatus
  sourceAgentId?: string
  sourceAgentName?: string
  sourceBackend?: string
  running?: boolean
  hasRunningChildren?: boolean
  runningChildrenCount?: number
  goalId?: string
  goalStatus?: GoalStatus
  summary?: string
  stats?: IssueTransferPreviewStats
}

export interface IssueTransferInput {
  previewRevision?: string
  sourceTaskId: string
  targetAgentId: string
  instruction?: string
  summary?: string
  reason?: string
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
  startNow?: boolean
  stopRunning?: boolean
}

export interface IssueTransferResult {
  stalePreview?: boolean
  ok: boolean
  error?: string
  issue?: Issue
  task?: Task
  taskId?: string
  goal?: Goal | null
}

export interface GoalCreateInput {
  text: string
  /** 目标必须归属一个真实 Issue；循环在该 Issue 内自动推进（v2）。 */
  issueId: string
  completionConditions: string[]
  /** Optional stable criterion list; omitted values are derived from completionConditions. */
  acceptanceCriteria?: Array<Pick<AcceptanceCriterion, 'id' | 'text'> | string>
  stopConditions: string[]
  maxRuns: number
  maxDurationMs: number
  /** Maximum consecutive checker blocks; defaults to 8. */
  blockCap?: number
  /** Maximum consecutive identical outputs; defaults to 2. */
  noProgressCap?: number
  workdir: string
  agentId?: string
  backend?: string
  startNow?: boolean
  /** Optional pre-execution ambiguity score; high values require clarification. */
  ambiguityScore?: number
}

export interface GoalCheckpointInput {
  summary: string
  completedConditions: string[]
  incompleteConditions: string[]
  nextPlan: string
  blockers: string[]
}

/** 机器可判读的错误码：渲染层据此分流提示与兜底，严禁靠匹配中文文案判因 */
export type IpcResultCode = 'pending_followup_already_sent' | 'pending_followup_not_found' | 'task_busy'

export interface IpcResult {
  ok: boolean
  error?: string
  /** 失败细分码（可选）：pending_followup_already_sent = 待发送条目已被自动发出；task_busy = 任务运行/排队中追问被拒 */
  code?: IpcResultCode
  warning?: string
}

/** 仅未认领且已从队列移除时可报告撤回成功。未提供状态表示旧客户端或请求未进入撤回流程。 */
export type WithdrawalState = 'removed' | 'accepted' | 'uncertain'
export interface WithdrawalResult extends IpcResult {
  withdrawal?: WithdrawalState
}

export interface PendingFollowUpAddInput {
  content: string
  relay?: boolean
}

export interface PendingFollowUpAddResult extends IpcResult {
  item?: PendingFollowUp
  /** true = 已加入待发送队列（任务运行/排队中，或处于暂停态待手动触发） */
  queued?: boolean
  /** true = 提交瞬间任务已可续聊，已直接发起追问而无需排队 */
  dispatched?: boolean
}

export interface SendFollowUpNowInput {
  expected?: import('./relay-live').RelayTarget & { requirementVersion: number }
  /** 直接从输入框立即发送时的正文（与 itemId 二选一） */
  content?: string
  /** 从待发送队列挑选指定条目立即发送（与 content 二选一） */
  itemId?: string
  relay?: boolean
  thinking?: ThinkingLevel
  thinkingSource?: ThinkingSource
  thinkingReason?: string
  skipTriage?: boolean
}

/** 手动重试把任务的集成分支或残留子单分支合入主工作区当前分支（tasks:merge-to-base）的返回契约。 */
export interface TaskMergeToBaseResult extends IpcResult {
  mergedCount?: number
  targetBranch?: string
  sourceBranches?: string[]
  conflict?: boolean
  dirty?: boolean
  conflictFiles?: string[]
  note?: string
}

export interface SendFollowUpNowResult extends IpcResult {
  /** true = 触发前先安全中断了运行中的当前回合；false = 任务当时已结束，直接续聊 */
  interrupted?: boolean
}

/** 单文件未提交 diff 的失败原因码（`tasks:fileDiff`）。 */
export type FileDiffErrorCode =
  | 'bad-request'   // taskId/file 参数非法（空、绝对路径、.. 逃逸）
  | 'no-task'       // 任务不存在
  | 'no-workdir'    // 任务未绑定工作目录，或目录已不存在
  | 'not-a-repo'    // 工作目录不是 Git 仓库
  | 'file-missing'  // 文件既未被 git 跟踪，也不在工作区
  | 'git-failed'    // git 命令异常退出

/** `tasks:fileDiff` 的渲染契约：git 权威的单文件未提交改动。
 *  - diff = `git diff --unified=3`（索引→工作区）+ `git diff --cached --unified=3`（HEAD→索引）按序拼接，
 *    保留 git 原样的结尾换行；未跟踪新文件用 `--no-index` 生成「新增整文件」diff。
 *  - additions/deletions 取两段 numstat 之和，与展示文本是否截断无关。
 *  - binary=true（二进制，git 无 +/- 行数）时 diff 为空串；无改动但文件存在时 note='clean'；
 *    diff 超过 256KB 按行截断并置 truncated=true。
 *  - 失败不 reject：ok=false 且带 code（渲染层可分流提示）。 */
export interface FileDiffResult {
  ok: boolean
  /** 归一化后的仓库相对路径（与 git 一致，正斜杠）。 */
  file: string
  additions: number
  deletions: number
  diff: string
  binary: boolean
  truncated: boolean
  /** 目前只有 'clean'：无未提交改动，渲染层回退事件里的 +/- 快照。 */
  note?: 'clean'
  code?: FileDiffErrorCode
  error?: string
}

/** 工作区 git 概览（workspace:gitSummary）：派单前/任务详情「当前工作区」状态卡的数据契约。
 *  非仓库、坏目录、git 失败一律 ok:false 带码——UI 显示灰态，不报错不打扰。 */
export interface WorkspaceGitSummary {
  ok: boolean
  code?: 'bad-dir' | 'not-a-repo' | 'git-failed'
  error?: string
  /** 当前分支（detached 时为 'HEAD (no branch)' 这类原文） */
  branch?: string
  ahead?: number
  behind?: number
  staged?: number
  unstaged?: number
  untracked?: number
  /** 最近一次提交；空仓库时缺省 */
  lastCommit?: { hash: string; subject: string; when: string }
}

/** 工作区目录清单条目（workspace:listEntries）：@ 文件引用补全的数据源 */
export interface WorkspaceEntry {
  name: string
  kind: 'dir' | 'file'
}

/** 目录清单结果（workspace:listEntries）：目录在前文件在后、字典序；重目录按名单跳过 */
export interface WorkspaceEntriesResult {
  ok: boolean
  code?: 'bad-dir' | 'bad-subdir' | 'escapes-root' | 'list-failed'
  error?: string
  entries: WorkspaceEntry[]
  truncated?: boolean
}

/** 工作区文件读取（workspace:readFile）：文件浏览 tab 的内容通道。
 *  越界/二进制/超限一律 ok:false 带码，不 reject。 */
export interface WorkspaceFileRead {
  ok: boolean
  code?: 'bad-dir' | 'bad-path' | 'escapes-root' | 'missing' | 'binary' | 'too-large' | 'read-failed'
  error?: string
  path: string
  content?: string
  truncated?: boolean
  size?: number
  image?: { mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; base64: string }
}

/** 聊天文件引用核实结果（workspace:resolveLinks）：真实存在的文件及其所在根目录 */
export interface WorkspaceFileLink {
  workdir: string
  path: string
}

/** Renderer-safe snapshot of the optional business-brain sidecar. */
export interface SidecarSnapshot {
  protocolVersion: number
  port: number
  /** Omitted from renderer IPC responses; bearer tokens stay in main. */
  token?: string
  instanceId: string
  pid?: number
  startedAt: number
  status: 'stopped' | 'starting' | 'ready' | 'degraded' | 'reconnecting' | 'stopping'
  url: string
  orphanRuns: string[]
}

export interface WorktreePruneOptions {
  /** true = 忽略 worktreeMaxAgeDays 保留窗口，按 age=0 立即清扫 */
  forceNow?: boolean
  /** true = 先逐仓释放当前进程内空闲复用池条目后再清扫 */
  includePool?: boolean
  /** true = 同步回收已完成任务遗留的干净集成工作树目录（集成分支始终保留） */
  includeIntegrated?: boolean
}

export type WorktreeInspectKind = 'active' | 'pooled' | 'integrated' | 'retained' | 'corpse' | 'failed' | 'orphan'

export interface WorktreeInspectItem {
  repoDir: string
  name: string
  path: string
  branch?: string
  kind: WorktreeInspectKind
  ownerTaskId?: string
  createdAt?: number
  ageMs?: number
  sizeBytes: number
  sizeEstimated: boolean
  reclaimable: boolean
  reason: string
}

export interface WorktreeInspectReport {
  scannedAt: number
  repoCount: number
  totalCount: number
  totalBytes: number
  sizeEstimated: boolean
  countsByKind: Record<WorktreeInspectKind, number>
  items: WorktreeInspectItem[]
}


export interface RuntimeInstallSpecInfo {
  backend: import('./types').BackendId
  mode: 'command' | 'manual'
  command?: string
  docsUrl: string
  note: string
}
export interface RuntimeUpdateInfo {
  backend: import('./types').BackendId
  status: 'available' | 'latest' | 'manual' | 'error'
  current?: string
  target?: string
  detail?: string
  docsUrl: string
}
export interface RuntimeUpdateResult {
  backend: import('./types').BackendId
  ok: boolean
  error?: string
  version?: string
  snapshot?: RuntimeSnapshot
}
export interface RuntimeInstallResult {
  ok: boolean
  backend: import('./types').BackendId
  mode: 'command' | 'manual'
  command?: string
  output: string
  error?: string
  snapshot?: RuntimeSnapshot
}

export interface IssueUpdate {
  taskId: string
  issueId: string
  issue: Issue | null
  run: Run | null
  /** 同一主进程内递增，旧 preload 可缺省。 */
  revision?: number
  /** 仅用来判断相等，空评论为 "0"。 */
  commentsVersion?: string
}

export interface AgentDeckApi {
  worktrees: {
    prune: (options?: WorktreePruneOptions) => Promise<{ scanned: number; removed: string[]; retained: Array<{ name: string; reason: string }>; failed: Array<{ name: string; reason: string }> }>
    inspect?: () => Promise<WorktreeInspectReport>
  }
  tasks: {
    answerQuestion: (taskId: string, input: import('./user-question').UserQuestionSubmitInput) => Promise<{ ok: boolean; error?: string }>
    list: () => Promise<Task[]>
    get: (id: string) => Promise<Task | null>
    events: (id: string, afterSeq?: number) => Promise<TaskEvent[]>
    create: (input: TaskCreateInput) => Promise<Task>
    /** 取消任务；reason 契约：undefined = 系统取消不打标，string（含空串）= 用户主动打断
     *  ——回执文案（「用户打断：<原因>」/「用户打断（未填写原因）」）落任务时间线与 error 字段，随委派报告回灌领队 */
    cancel: (id: string, reason?: string) => Promise<IpcResult>
    /** 处于后台任务等待态时，跳过等待（并尝试清理残留后台任务），按已有回复正常完成本回合。热更兼容旧 preload 设为可选。 */
    completeBackgroundWait?: (id: string, opts?: CompleteBackgroundWaitOptions) => Promise<IpcResult>
    /** 对支持原生压缩的后端会话触发上下文压缩（空闲态可用，更新 Task.contextUsage）。热更兼容旧 preload 设为可选。 */
    compactSession?: (id: string, instructions?: string) => Promise<ContextCompactResult>
    followUp: (id: string, content: string, opts?: { relay?: boolean; collectFinal?: boolean; wait?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean }) => Promise<IpcResult>
    /** 将追问加入待发送队列（执行/排队中自动排队；恰已完成时直接发起追问）。可选字段兼容旧 preload。 */
    enqueueFollowUp?: (id: string, input: PendingFollowUpAddInput) => Promise<PendingFollowUpAddResult>
    relayCommand?: (input: import('./relay-live').RelayCommand) => Promise<IpcResult>
    /** 修改待发送队列中指定条目的正文。可选字段兼容旧 preload。 */
    updatePendingFollowUp?: (id: string, itemId: string, content: string) => Promise<IpcResult>
    /** 移除待发送队列中指定条目（不传 itemId 表示清空该任务全部待发送）。可选字段兼容旧 preload。 */
    removePendingFollowUp?: (id: string, itemId?: string) => Promise<WithdrawalResult>
    /** 立即发送追问：任务执行中先安全中断当前回合（保留会话上下文）再立即续聊；支持正文直发或指定待发送条目。 */
    sendFollowUpNow?: (id: string, input: SendFollowUpNowInput) => Promise<SendFollowUpNowResult>
    delete: (id: string) => Promise<IpcResult>
    retry: (id: string) => Promise<IpcResult>
    move: (id: string, status: Task['status']) => Promise<IpcResult>
    start: (id: string) => Promise<IpcResult>
    rewind: (id: string, toSeq: number) => Promise<IpcResult>
    rename: (id: string, title: string) => Promise<Task | null>
    /** 编辑详情：单文件的 git 权威未提交 diff（工作区 + 暂存对 HEAD），右侧只读代码分页用。 */
    fileDiff: (taskId: string, file: string) => Promise<FileDiffResult>
    /** Optional for compatibility with an older preload during renderer hot updates. */
    mergeToBase?: (taskId: string) => Promise<TaskMergeToBaseResult>
    /** 按需拉取当前任务深度运行态与卡点诊断快照（热更兼容旧 preload 设为可选）。 */
    runtimeDiagnostics?: (id: string) => Promise<TaskRuntimeDiagnostics | null>
    onEventsInvalidated: (cb: (taskId: string) => void) => () => void
    onRuntimeStatus?: (cb: (payload: import('./runtime-status').TaskRuntimeUpdate) => void) => () => void
    onUpdated: (cb: (task: Task) => void) => () => void
    onDeleted: (cb: (id: string) => void) => () => void
    onFocusTask: (cb: (id: string) => void) => () => void
    onEvent: (cb: (taskId: string, event: TaskEvent) => void) => () => void
    onPermission: (cb: (taskId: string, request: PublishedPermission) => void) => () => void
    /** Optional for compatibility with an older preload during renderer hot updates. */
    pendingPermissions?: (taskId: string) => Promise<PublishedPermission[]>
    respondPermission: (reply: PermissionReply) => Promise<IpcResult>
  }
  issues: {
    list: () => Promise<Issue[]>
    get: (id: string) => Promise<Issue | null>
    create: (input: IssueCreateInput) => Promise<Issue>
    runs: (id: string) => Promise<Run[]>
    comments: (id: string) => Promise<Comment[]>
    update: (id: string, patch: IssueUpdatePatch) => Promise<Issue | null>
    fork?: (input: IssueForkInput) => Promise<IssueForkResult>
    transferPreview?: (sourceTaskId: string) => Promise<IssueTransferPreview>
    transfer?: (input: IssueTransferInput) => Promise<IssueTransferResult>
    addComment: (id: string, content: string) => Promise<Comment | null>
    /** 读取上次打开的 Issue 持久化记录列表（openedAt 降序，≤5 条；userData/last-open-issue.json；Optional 兼容旧 preload） */
    getLastOpen?: () => Promise<LastOpenIssueRecord[] | null>
    /** 立即原子落盘：单条 upsert 进列表或按 removeTargetId 删除单条（任意退出/强杀/崩溃后可恢复；返回更新后列表；Optional 兼容旧 preload） */
    setLastOpen?: (record: LastOpenIssueMutationInput) => Promise<LastOpenIssueRecord[] | null>
    /** 清除已失效的上次打开记录（Optional 兼容旧 preload） */
    clearLastOpen?: () => Promise<{ ok: boolean }>
    onUpdated: (cb: (payload: IssueUpdate) => void) => () => void
  }
  goals: {
    list: () => Promise<Goal[]>
    get: (id: string) => Promise<Goal | null>
    create: (input: GoalCreateInput) => Promise<Goal>
    runs: (id: string) => Promise<GoalRun[]>
    checkpoints: (id: string) => Promise<GoalCheckpoint[]>
    snapshots: (id: string) => Promise<GoalSpecSnapshot[]>
    decisions: (id: string) => Promise<GoalSpecDecision[]>
    approveEvolution: (id: string, actor?: string) => Promise<GoalApprovalSnapshot | null>
    evolve: (id: string, input: GoalEvolveInput) => Promise<{ ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot; questions?: string[] }>
    evolveStep: (id: string, input: GoalEvolveInput) => Promise<{ ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot; questions?: string[] }>
    rollback: (id: string, generation: number) => Promise<{ ok: boolean; error?: string; goal?: Goal; snapshot?: GoalSpecSnapshot }>
    start: (id: string) => Promise<{ ok: boolean; error?: string }>
    pause: (id: string) => Promise<{ ok: boolean; error?: string }>
    resume: (id: string) => Promise<{ ok: boolean; error?: string }>
    cancel: (id: string) => Promise<{ ok: boolean; error?: string }>
    continue: (id: string) => Promise<{ ok: boolean; error?: string }>
    checkpoint: (id: string, input: GoalCheckpointInput) => Promise<GoalCheckpoint | null>
    delete: (id: string) => Promise<{ ok: boolean; error?: string }>
    onUpdated: (cb: (goal: Goal) => void) => () => void
    onDeleted: (cb: (goalId: string) => void) => () => void
  }
  meetings: {
    list: () => Promise<Meeting[]>
    get: (id: string) => Promise<Meeting | null>
    readTurns: (id: string, query?: MeetingTurnReadQuery) => Promise<MeetingTurnPage>
    getTurn: (id: string, turnId: string) => Promise<MeetingTurnDetail | null>
    memberExecutions: (id: string, agentId: string) => Promise<MeetingMemberExecutions | null>
    retryMirrors: (id: string) => Promise<IpcResult>
    /** v3：新建点子会 / 评审会 */
    createRoom: (input: MeetingRoomCreateInput) => Promise<Meeting>
    /** v3：共用文档；room.docRevision 变化后重新读取 */
    getDoc: (id: string) => Promise<MeetingDoc | null>
    /** v3：用户在会议里的全部操作；受理即返回，不等发言结束 */
    act: (id: string, action: MeetingUserAction) => Promise<IpcResult>
    /** v3：导出 Markdown；project = 默认存进工作区，由用户在保存框里确认 */
    exportDoc: (id: string, target: MeetingExportTarget) => Promise<MeetingExportResult>
    start: (id: string) => Promise<IpcResult>
    pause: (id: string) => Promise<IpcResult>
    resume: (id: string) => Promise<IpcResult>
    interject: (id: string, note: string) => Promise<IpcResult>
    cancel: (id: string) => Promise<IpcResult>
    delete: (id: string) => Promise<IpcResult>
    onUpdated: (cb: (meeting: Meeting) => void) => () => void
    onDeleted: (cb: (meetingId: string) => void) => () => void
  }
  councils?: {
    list: (parentTaskId?: string) => Promise<InnerCouncilRecord[]>
    get: (councilId: string) => Promise<InnerCouncilRecord | null>
    cancel: (councilId: string) => Promise<IpcResult>
    onUpdated: (cb: (council: InnerCouncilRecord) => void) => () => void
    onDeleted: (cb: (councilId: string) => void) => () => void
  }
  checkpoints?: import('./checkpoints').CheckpointApi
  composerPrediction?: import('./composer-prediction').ComposerPredictionApi
  relayReview?: import('./relay-review').RelayReviewApi
  consults?: {
    list: (parentTaskId?: string) => Promise<ConsultRecord[]>
    get: (consultId: string) => Promise<ConsultRecord | null>
    cancel: (consultId: string) => Promise<IpcResult>
    listPending: () => Promise<PendingConsultBatch[]>
    resolveConfirm: (resolution: ConsultConfirmResolution) => Promise<{ ok: boolean; error?: string }>
    pauseConfirm: (batchId: string, paused: boolean) => Promise<{ ok: boolean }>
    onUpdated: (cb: (record: ConsultRecord) => void) => () => void
    onDeleted: (cb: (consultId: string) => void) => () => void
    onConfirmRequest: (cb: (batch: PendingConsultBatch) => void) => () => void
    onConfirmClosed: (cb: (batchId: string) => void) => () => void
  }
  borrows?: {
    list: (parentTaskId?: string) => Promise<BorrowRecord[]>
    get: (borrowId: string) => Promise<BorrowRecord | null>
    listPending: () => Promise<PendingBorrowBatch[]>
    resolveApproval: (resolution: BorrowApprovalResolution) => Promise<{ ok: boolean; error?: string }>
    onUpdated: (cb: (record: BorrowRecord) => void) => () => void
    onDeleted: (cb: (borrowId: string) => void) => () => void
    onApprovalRequest: (cb: (batch: PendingBorrowBatch) => void) => () => void
    onApprovalClosed: (cb: (batchId: string) => void) => () => void
  }
  automations: {
    list: () => Promise<Automation[]>
    create: (input: Omit<Automation, 'id' | 'createdAt' | 'lastRunAt' | 'nextRunAt'>) => Promise<Automation>
    update: (id: string, patch: Partial<Automation>) => Promise<Automation | null>
    delete: (id: string) => Promise<{ ok: boolean }>
    runNow: (id: string) => Promise<{ ok: boolean; error?: string; task?: Task; run?: AutomationRunRecord }>
    runs?: (automationId?: string, limit?: number) => Promise<AutomationRunRecord[]>
    dryRun?: (id: string) => Promise<AutomationDryRunResult>
    runPlaybook?: (id: string, input?: { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }) => Promise<{ ok: boolean; error?: string; task?: Task; run?: AutomationRunRecord }>
  }
  settings: {
    get: () => Promise<AppSettings>
    set: (patch: Partial<AppSettings>) => Promise<AppSettings>
    onUpdated: (cb: (settings: AppSettings) => void) => () => void
    probe: () => Promise<{ ok: boolean; detail: string; searched: string[] }>
  }
  pickDir: () => Promise<string>
  /** 选一个文件，返回绝对路径；取消返回空串 */
  pickFile: () => Promise<string>
  openPath: (target: string) => Promise<void>
  openWebPreview: (url: string, rootId?: string) => Promise<void>
  onWebPreviewMaterial?: (cb: (material: import('./preview').WebPreviewMaterial) => void) => () => void
  /** 浏览器的独立内核窗口（private-browser:* IPC）；旧 preload 无此能力时缺省 */
  privateBrowser?: import('./browser/external').ExternalBrowserApi
  /** 浏览器（private-tabs:* IPC）；旧 preload 无此能力时缺省 */
  privateTabs?: import('./browser/embedded').EmbeddedBrowserApi
  workspace: {
    /** 目录 git 概览（分支/领先落后/未提交计数/最近提交）；非仓库返回 ok:false code:'not-a-repo' */
    gitSummary: (dir: string) => Promise<WorkspaceGitSummary>
    /** 目录清单（@ 文件引用补全）：subdir 相对路径，重目录跳过，单目录上限 */
    listEntries: (dir: string, subdir: string) => Promise<WorkspaceEntriesResult>
    /** 读文件（文件浏览 tab）：相对路径、realpath 防越界、512KB 上限、二进制拒绝 */
    readFile: (dir: string, path: string) => Promise<WorkspaceFileRead>
    /** 批量核实聊天里的文件引用（单次最多 200 条）；结果与入参等长，null = 不存在或同名不唯一；fresh = 重建文件索引 */
    resolveLinks?: (dir: string, paths: string[], fresh?: boolean) => Promise<Array<WorkspaceFileLink | null>>
    /** 桌面级全类型文件预览元数据与本地 127.0.0.1 流式预览 URL */
    previewMeta?: (dir: string, path: string) => Promise<WorkspacePreviewMeta>
    /** 注册独立沙箱 HTML（HTML / JSX / TSX 单文件预览） */
    registerSandbox?: (input: SandboxRegisterInput) => Promise<SandboxRegisterResult>
    /** 在系统文件管理器中定位工作区文件 */
    revealFile?: (dir: string, path: string) => Promise<IpcResult>
    /** 用系统默认应用打开工作区文件（拦截可执行程序与脚本） */
    openExternalFile?: (dir: string, path: string) => Promise<IpcResult>
    /** 监听预览中文件的磁盘修改 */
    previewWatch?: (dir: string, path: string) => Promise<WorkspaceWatchResult>
    previewUnwatch?: (watchId: string) => Promise<IpcResult>
    onFileChanged?: (cb: (event: WorkspaceFileChangedEvent) => void) => () => void
    /** 前端工程 Dev Server 探测与受管启停 */
    devServerDetect?: (dir: string) => Promise<DevServerDetection>
    devServerStatus?: (dir: string) => Promise<DevServerState>
    devServerStart?: (dir: string, script: string) => Promise<DevServerState>
    devServerStop?: (dir: string) => Promise<DevServerState>
    onDevServerUpdated?: (cb: (state: DevServerState) => void) => () => void
    /** 工作区避坑记忆：列表（含实时鲜度） */
    memoryList?: (dir: string) => Promise<WorkspaceMemoryListResult>
    /** 工作区避坑记忆：新建或更新 */
    memoryUpsert?: (dir: string, input: WorkspaceMemoryUpsertInput) => Promise<WorkspaceMemoryMutationResult>
    /** 工作区避坑记忆：删除 */
    memoryDelete?: (dir: string, id: string) => Promise<WorkspaceMemoryMutationResult>
    /** 工作区避坑记忆：锁定/解锁（用户保护） */
    memorySetPinned?: (dir: string, id: string, pinned: boolean) => Promise<WorkspaceMemoryMutationResult>
    /** 打开工作区记忆在共享目录的落盘文件夹 */
    memoryOpenDir?: (dir: string) => Promise<IpcResult>
    /** 工作区开发规则（用户唯一可编辑 · 全局 + 工作区双层叠加） */
    rulesList?: (dir?: string) => Promise<WorkspaceRulesListResult>
    rulesUpsert?: (dir: string, input: WorkspaceRuleUpsertInput) => Promise<WorkspaceRulesMutationResult>
    rulesDelete?: (dir: string, scope: RuleScope, id: string) => Promise<WorkspaceRulesMutationResult>
    rulesSetEnabled?: (dir: string, scope: RuleScope, id: string, enabled: boolean) => Promise<WorkspaceRulesMutationResult>
    rulesSetGlobalMuted?: (dir: string, globalRuleId: string, muted: boolean) => Promise<{ ok: boolean; error?: string }>
    rulesOpenDir?: (dir?: string, scope?: RuleScope) => Promise<IpcResult>
  }
  notify: (title: string, body: string) => void
  /** 主进程平台（preload 白名单注入的只读字面量）：渲染层据此选 sharedPathKey 的
   *  平台语义分支——渲染页没有 process，平台信息只能经这条通道显式进入。
   *  Optional for compatibility with an older preload during renderer hot updates. */
  platform?: string
  agents: {
    list: () => Promise<AgentInfo[]>
    save: (list: AgentInfo[]) => Promise<AgentInfo[]>
    models: (backend: string) => Promise<AgentModelCatalog>
    /** 锻造师：一句描述 → 草稿；描述含糊时先返回澄清问题（提供 answers 即强制出稿） */
    draft: (description: string, answers?: string[]) => Promise<DraftResult>
    /** 锻造师：按反馈改进既有 agent 的定义（backend/预设/可驱使不在改进范围） */
    improve: (agentId: string, feedback: string) => Promise<ImproveResult>
    /** 锻造师：对草稿做触发评测（should/should-not 实测路由，passRate 应用侧复算） */
    evaluate: (draft: AgentDraft) => Promise<EvaluateResult>
    /** 导入 .md（Claude subagent 格式）→ 草稿（系统对话框选文件） */
    importMd: () => Promise<ImportResult>
    /** 导出 agent 为 .md（Claude subagent 格式，另存对话框） */
    exportMd: (agentId: string) => Promise<ExportResult>
    /** 一键导出全部 Agent 与分组为配置包（不含 API Key；Optional：兼容热更期旧 preload） */
    exportAll?: () => Promise<AgentBundleExportResult>
    /** 选择配置包并预览影响，不写盘 */
    importAllPreview?: () => Promise<AgentBundlePreviewResult>
    /** 确认导入：先自动备份当前配置，再按 ID 合并 */
    importAllApply?: (token: string) => Promise<AgentBundleApplyResult>
    /** 预置队员影子存档：代码内置的默认队伍（只读、随版本更新），被删除的预置队员从这里按需添加（Optional：兼容热更期旧 preload） */
    defaults?: () => Promise<AgentInfo[]>
    /** 整队重置：名单整体换回默认队伍；expectedIds 是确认时的名单 id 快照，确认期间名单有变化则拒绝执行。执行前主进程自动备份当前名单到 userData/agent-backups（Optional：兼容热更期旧 preload） */
    resetDefaults?: (expectedIds?: string[]) => Promise<{ ok: boolean; agents?: AgentInfo[]; backupPath?: string; error?: string }>
    /** 订阅主进程队员名册变更（如领队后台派生/调优后实时刷新 UI） */
    onUpdated?: (cb: (agents: AgentInfo[]) => void) => () => void
    /** 查询队员审核战绩汇总与明细 */
    reviews?: (opts?: { workerId?: string; workspaceDir?: string }) => Promise<{ ok: boolean; summaries: Record<string, WorkerReviewSummary>; records?: WorkerReviewRecord[]; error?: string }>
    /** 调优提案只存在主进程内存，保存时仅回传标识和预览时的基准版本。 */
    listTuneProposals?: () => Promise<import('./worker-tune').WorkerTuneListResult>
    saveTuneProposal?: (id: string, baseVersion: string) => Promise<import('./worker-tune').WorkerTuneSaveResult>
    discardTuneProposal?: (id: string) => Promise<import('./worker-tune').WorkerTuneDiscardResult>
    onTuneProposalsChanged?: (cb: () => void) => () => void
    /** 查询指定队员的修订历史快照 */
    revisions?: (agentId: string) => Promise<{ ok: boolean; revisions: AgentRevisionRecord[]; error?: string }>
    /** 回滚指定队员到某个历史修订快照 */
    rollback?: (agentId: string, revisionId: string) => Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }>
    /** 锁定或解锁队员（防止领队自动修改/退役） */
    toggleLock?: (agentId: string, locked: boolean) => Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }>
    /** 启用/停用队员（停用后领队看不到、派不到该成员，编制关系保留） */
    toggleEnabled?: (agentId: string, disabled: boolean) => Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }>
    /** 恢复或停用领队名下的通用原型 */
    togglePrototype?: (leaderId: string, prototypeId: string, active: boolean) => Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }>
    /** 自定义分组：列表（Optional for compatibility with an older preload during renderer hot updates.） */
    groupsList?: () => Promise<AgentGroup[]>
    /** 自定义分组：整体保存（返回规范化后的列表；失效 groupId 引用已级联清理） */
    groupsSave?: (list: AgentGroup[]) => Promise<AgentGroup[]>
    /** 自定义分组：生成新分组 id */
    groupsNewId?: () => Promise<string>
    /** 订阅自定义分组变更（保存/级联清理后广播） */
    onGroupsUpdated?: (cb: (groups: AgentGroup[]) => void) => () => void
  }
  triage?: {
    assess: (input: TriageAssessInput) => Promise<TriageAssessResult>
    cancel: (requestId: string) => Promise<{ ok: boolean }>
  }
  presets: {
    list: () => Promise<PresetInfo[]>
    save: (list: PresetInfo[]) => Promise<PresetInfo[]>
    newId: () => Promise<string>
    models: (presetId: string) => Promise<AgentModelCatalog>
  }
  runtimes: { checkUpdates: () => Promise<RuntimeUpdateInfo[]>; update: (backend: import('./types').BackendId) => Promise<RuntimeUpdateResult>; snapshot: (options?: { force?: boolean }) => Promise<RuntimeSnapshot[]>; install: (backend: import('./types').BackendId) => Promise<RuntimeInstallResult>; installSpecs: () => Promise<RuntimeInstallSpecInfo[]> }
  analytics: { summary: (input?: { since?: number; until?: number }) => Promise<AnalyticsSummary> }
  subscriptions?: {
    getThreshold: () => Promise<number>
    setThreshold: (value: number) => Promise<number>
    getAlertTiers?: () => Promise<import('./subscriptions').QuotaAlertTiers>
    setAlertTiers?: (tiers: import('./subscriptions').QuotaAlertTiers) => Promise<import('./subscriptions').QuotaAlertTiers>
    onUpdated: (cb: (payload: { accounts: SubscriptionAccountView[]; threshold: number; alertTiers?: import('./subscriptions').QuotaAlertTiers; alerts: import('./subscriptions').QuotaAlert[] }) => void) => () => void
    list: () => Promise<SubscriptionAccountView[]>
    scanLocal: () => Promise<{ accounts: SubscriptionAccountView[]; discoveredCount: number }>
    refreshQuota: (accountId?: string) => Promise<SubscriptionAccountView[]>
    startOAuth: (provider: 'claude' | 'codex' | 'antigravity') => Promise<OAuthStartResult>
    oauthStatus: (sessionId: string) => Promise<OAuthStatusResult>
    submitOAuthCallback: (sessionId: string, callbackOrCode: string) => Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }>
    cancelOAuth: (sessionId: string) => Promise<{ ok: boolean }>
    importAuthFile: () => Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }>
    addManualToken: (input: { provider: SubscriptionProvider; label: string; token: string; accountId?: string; region?: 'cn' | 'intl' }) => Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }>
    remove: (accountId: string) => Promise<{ ok: boolean; error?: string }>
    probePreset: (presetId: string) => Promise<PresetProbeResult>
  }
  /** agy CLI 账号快捷切换（官方命令路线手动切号；每次切换需在浏览器完成一次 Google 授权；不读写 agy 凭据存储） */
  agyAccount: {
    status: () => Promise<AgyAccountStatus>
    onStatus: (cb: (status: AgyAccountStatus) => void) => () => void
    switchStart: (targetEmail?: string) => Promise<AgySwitchSessionView>
    switchSubmit: (sessionId: string, code: string) => Promise<AgySwitchSessionView>
    switchCancel: (sessionId: string) => Promise<{ ok: boolean }>
  }
  sidecar: {
    status: () => Promise<SidecarSnapshot | null>
    sync: () => Promise<unknown>
    reconnect: () => Promise<SidecarSnapshot | null>
    onStatus: (cb: (snapshot: SidecarSnapshot) => void) => () => void
  }
  skills: {
    list: () => Promise<{ root: string; skills: SkillMeta[] }>
    get: (name: string) => Promise<SkillDetail | null>
    save: (name: string, input: { description: string; body: string; originName?: string }) => Promise<SkillMeta>
    delete: (name: string) => Promise<IpcResult>
    import: (sourcePath: string) => Promise<SkillMeta>
    /** 从 git URL 直装：clone + 扫描 + 技能型资产全部导入共享库（入口在技能 tab） */
    installFromUrl: (ref: string) => Promise<SkillsFromUrlResult>
    /** 在线搜索 skills.sh 公共技能目录（发现区「skills.sh」来源；离线/超时返回空不报错） */
    searchOnline: (query: string, limit?: number, offset?: number) => Promise<{ entries: SkillsShEntry[]; total: number }>
    /** 从 skills.sh 条目安装：clone owner/repo 后定位 skillId 目录导入共享库 */
    installOnline: (entry: { skillId: string; owner: string; repo: string }) => Promise<{ name: string }>
    /** 浏览器打开外部链接（发现卡「查看 README」；仅允许 https） */
    openExternal: (url: string) => Promise<void>
    targets: () => Promise<{ targets: SkillTarget[]; states: Record<string, Record<string, SyncState>> }>
    install: (name: string, targetId: string) => Promise<IpcResult>
    uninstall: (name: string, targetId: string) => Promise<IpcResult>
    openDir: () => Promise<void>
  }
  mcp: {
    list: () => Promise<{ servers: McpMeta[] }>
    save: (def: { name: string; description: string; transport: McpTransport }, originName?: string) => Promise<McpMeta>
    delete: (name: string) => Promise<IpcResult>
    targets: () => Promise<{ targets: McpTarget[]; states: Record<string, Record<string, SyncState>> }>
    install: (name: string, targetId: string) => Promise<IpcResult>
    uninstall: (name: string, targetId: string) => Promise<IpcResult>
    probe?: (name: string) => Promise<McpProbeResult>
    importJson?: (rawJson: string) => Promise<McpImportJsonResult>
  }
  hooks: {
    list: () => Promise<{ hooks: HookMeta[] }>
    get: (name: string) => Promise<HookDetail | null>
    save: (name: string, input: { description: string; body: string; events: Record<string, HookGroup[]>; originName?: string }) => Promise<HookMeta>
    delete: (name: string) => Promise<IpcResult>
    targets: () => Promise<{ targets: HookTarget[]; states: Record<string, Record<string, SyncState>> }>
    install: (name: string, targetId: string) => Promise<IpcResult>
    uninstall: (name: string, targetId: string) => Promise<IpcResult>
  }
  plugins: {
    inventory: () => Promise<{ items: PluginInventoryItem[] }>
    setEnabled: (input: { cli: 'claude'; name: string; marketplace: string; enabled: boolean }) => Promise<IpcResult>
    openDir: (cli: 'claude' | 'zcode' | 'codex') => Promise<void>
    /** 安装插件（v1 仅 claude，借官方 CLI；spec = plugin@marketplace） */
    install: (input: { cli: 'claude'; spec: string }) => Promise<PluginCliResult>
    uninstall: (input: { cli: 'claude'; spec: string }) => Promise<PluginCliResult>
  }
  marketplaces: {
    status: () => Promise<MarketplaceStatus>
    /** 把源内发现的 marketplace.json 注册为 Claude/ZCode 市场（两侧成败独立返回） */
    register: (sourceId: string, assetPath: string) => Promise<MarketplaceRegisterResult>
    /** 读源内 marketplace.json 的插件清单（供浏览/筛选/逐项安装；installed 为 claude 侧交叉） */
    listPlugins: (sourceId: string, assetPath: string) => Promise<{ plugins: MarketplacePluginInfo[] }>
    /** 聚合已注册市场（AgentDeck 源 + claude/zcode 市场缓存）及其插件清单（入口在插件 tab） */
    listRegistered: () => Promise<{ marketplaces: RegisteredMarketplace[] }>
  }
  sources: {
    catalog: () => Promise<{ entries: CatalogEntry[] }>
    list: () => Promise<{ sources: ExtSourceMeta[] }>
    add: (ref: string, name?: string) => Promise<ExtSourceMeta>
    /** 从 URL 一键安装：addSource + 自动浏览，UI 收到后直接展开该源的资产面板 */
    quickAdd: (ref: string, name?: string) => Promise<{ source: ExtSourceMeta; assets: DiscoveredAsset[] }>
    remove: (id: string) => Promise<IpcResult>
    sync: (id: string) => Promise<ExtSourceMeta>
    browse: (id: string) => Promise<{ assets: DiscoveredAsset[] }>
    /** 聚合所有已添加源的技能资产（技能 tab「发现」区，按源分组） */
    listSkills: () => Promise<{ groups: SkillDiscoveryGroup[] }>
    importSkill: (id: string, relPath: string) => Promise<{ name: string }>
    scanLocal?: () => Promise<CliScanResult>
    importLocal?: (items: CliImportItemInput[]) => Promise<CliImportResult>
  }
  updates: {
    getState: () => Promise<UpdateStateSnapshot>
    check: () => Promise<UpdateStateSnapshot>            // 手动检查（三通道，串行）
    apply: (channel: UpdateChannel) => Promise<IpcResult>
    /** 一键更新：空闲态一次点击完成 shell/payload/renderer 全部待更新项（最多一次重启）；有任务在跑时仅下载暂存 */
    applyAll: () => Promise<IpcResult>
    rollback: (channel: UpdateChannel) => Promise<IpcResult>  // 指针回退上一保留版本
    onState: (cb: (snapshot: UpdateStateSnapshot) => void) => () => void
  }
  familyNotes: {
    list: (familyId: string) => Promise<FamilyNotesListResult>
    add: (input: FamilyNoteAddInput) => Promise<FamilyNoteMutationResult>
    update: (input: FamilyNoteUpdateInput) => Promise<FamilyNoteMutationResult>
    delete: (input: FamilyNoteDeleteInput) => Promise<FamilyNoteMutationResult>
    toggleLock: (input: FamilyNoteToggleLockInput) => Promise<FamilyNoteMutationResult>
    onUpdated: (cb: (snapshot: FamilyNotesSnapshot) => void) => () => void
    onDeleted: (cb: (familyId: string) => void) => () => void
  }
  /** Optional during hot updates with an older preload. */
  attention?: import('./attention').AttentionBridge
  /** 独立桌面悬浮订阅配额小窗（无边框紧凑窗 + 全局快捷键）。
   *  Optional for compatibility with an older preload during renderer hot updates. */
  quotaWidget?: {
    getState: () => Promise<QuotaWidgetState>
    open: () => Promise<QuotaWidgetState>
    close: () => Promise<QuotaWidgetState>
    toggle: () => Promise<QuotaWidgetState>
    setPinned: (pinned: boolean) => Promise<QuotaWidgetState>
    openUsageView: () => Promise<void>
    onState: (cb: (state: QuotaWidgetState) => void) => () => void
  }
  /** 主进程导航广播（'app:navigate'，如小窗「查看完整用量」跳主窗口用量页）。
   *  Optional for compatibility with an older preload during renderer hot updates. */
  onNavigate?: (cb: (view: string) => void) => () => void
  /** 内置 Git 工作台通道（git-ui:*）。
   *  Optional for compatibility with an older preload during renderer hot updates. */
  gitUi?: import('./git-ui').GitUiBridge
}

export type UpdateChannel = 'renderer' | 'payload' | 'shell'
export type UpdatePhase = 'idle' | 'checking' | 'downloading' | 'verifying' | 'staged' | 'applying' | 'failed'
export type PostUpdateStatus = 'checking' | 'complete' | 'has-more' | 'unverified'

export interface UpdateStateSnapshot {
  phase: UpdatePhase
  channel: UpdateChannel | null
  progress?: { receivedBytes: number; totalBytes: number }
  currentVersion: string          // 生效版本（载荷优先，否则壳版本）
  shellVersion?: string           // 当前运行壳版本（app.getVersion）
  stagedVersion?: string          // 已就绪待应用（空闲门控挂起时）
  activeRendererVersion?: string  // L2 指针生效中的版本（诊断用）
  /** 各通道可更新到的 feed 版本（check 后填充；无则不出现）*/
  available?: { renderer?: string; payload?: string; shell?: string }
  /** 忙态暂存/拒绝应用时的阻塞原因（运行中任务或在途管线诊断，空闲时清空） */
  busyReasons?: string[]
  /** 刚通过热更重启/重载生效的目标版本 */
  justAppliedVersion?: string
  /** 重启/重载后的线上复核结论（checking=复核中 / complete=全部完成 / has-more=仍有可更新 / unverified=未能联网复核） */
  postUpdateStatus?: PostUpdateStatus
  error?: string
}

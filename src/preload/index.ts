// preload：向渲染层暴露类型安全的 IPC 桥
import { contextBridge, ipcRenderer } from 'electron'
import type { Task, TaskEvent, TaskRuntimeDiagnostics, AppSettings, Issue, Run, Comment, ContextCompactResult, AgentThinking, Automation, AutomationDryRunResult, AutomationRunRecord, RuntimeSnapshot, AnalyticsSummary, IssuePriority, IssueStatus, ThinkingLevel, ThinkingSource } from '../shared/types'
import type { SkillDetail, SkillMeta, SkillTarget, SyncState } from '../shared/skills'
import type { AgentBundleApplyResult, AgentBundleExportResult, AgentBundlePreviewResult } from '../shared/agent-bundle'
import type { AgentDraft, DraftResult, ExportResult, ImproveResult, ImportResult, EvaluateResult } from '../shared/forge'
import type { TriageAssessInput, TriageAssessResult } from '../shared/triage'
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
} from '../shared/extensions'
import type { TaskRuntimeUpdate } from '../shared/runtime-status'
import type { IssueCreateInput, IssueUpdate } from '../shared/contracts'
import type { AgentDeckApi, AgentGroup, AgentInfo, AgentModelCatalog, AgentRevisionRecord, CompleteBackgroundWaitOptions, DevServerDetection, DevServerState, FamilyNoteAddInput, FamilyNoteDeleteInput, FamilyNoteMutationResult, FamilyNotesListResult, FamilyNotesSnapshot, FamilyNoteToggleLockInput, FamilyNoteUpdateInput, FileDiffResult, GoalCheckpointInput, GoalCreateInput, IpcResult, IssueForkInput, IssueForkResult, IssueTransferInput, IssueTransferPreview, IssueTransferResult, PendingFollowUpAddInput, PendingFollowUpAddResult, PermissionReply, PresetInfo, PublishedPermission, RuleScope, SandboxRegisterInput, SandboxRegisterResult, SendFollowUpNowInput, SendFollowUpNowResult, SidecarSnapshot, TaskCreateInput, TaskMergeToBaseResult, UpdateChannel, UpdateStateSnapshot, WorkerReviewRecord, WorkerReviewSummary, WorktreePruneOptions, WorkspaceEntriesResult, WorkspaceFileChangedEvent, WorkspaceFileLink, WorkspaceFileRead, WorkspaceGitSummary, WorkspaceMemoryListResult, WorkspaceMemoryMutationResult, WorkspaceMemoryUpsertInput, WorkspacePreviewMeta, WorkspaceRuleUpsertInput, WorkspaceRulesListResult, WorkspaceRulesMutationResult, WorkspaceWatchResult } from '../shared/contracts'
import type { LastOpenIssueMutationInput, LastOpenIssueRecord } from '../shared/last-open-issue'
import type { AgyAccountStatus, AgySwitchSessionView, OAuthStartResult, OAuthStatusResult, PresetProbeResult, QuotaWidgetState, SubscriptionAccountView, SubscriptionProvider } from '../shared/subscriptions'
import type {
  GitAiCommitMsgInput,
  GitApplyDeliveryInput, GitApplyHunkInput, GitConflictVersionsRequest,
  GitApplyLinesInput,
  GitBlameRequest,
  GitBranchOpInput,
  GitChangedEvent,
  GitClearStaleLockInput,
  GitCommitDetailRequest,
  GitCommitInput,
  GitCommitOpInput,
  GitCompareRefsRequest,
  GitMergePreviewRequest,
  GitConflictActionInput,
  GitConflictResolveSideInput,
  GitCredentialDeleteInput,
  GitCredentialSaveInput,
  GitCredentialSystemLoginInput,
  GitDiscardInput,
  GitDismissIntegrationInput,
  GitDispatchAgentInput,
  GitFetchAllInput,
  GitFetchAllProgressEvent,
  GitIgnoreInput,
  GitLogRequest,
  GitRebasePlanRequest,
  GitMergeIntegrationInput,
  GitOpLogEntry,
  GitOpUndoInput,
  GitRestackPlanRequest,
  GitRestackInput,
  GitWorktreeOpInput,
  GitOutputEntry,
  GitRevealFileInput,
  GitStageInput,
  GitStashOpInput,
  GitSyncInput,
  GitTagOpInput,
  GitUiDiffRequest
} from '../shared/git-ui'
import type { DeliveryHistoryInput, DeliveryRestoreInput } from '../shared/git-ui/types-history'

// 就绪屏障（启动契约，与主进程 initMain 的 app:ready 对应）：窗口先出、壳先画，
// 数据面（sidecar 握手、store 水合、启动对账、IPC 注册）完成前，所有 invoke 在此
// 排队——渲染层任何组件无需感知时序。广播通道不走 invoke，不受影响。
// app:ready 是唯一先于屏障注册的 handler（主进程在 createWindow 之前注册）；
// 屏障调用失败（新旧渲染层/主进程错峰热更）或超时则放行——退化为既有行为，
// 由各调用方自身的错误处理兜底。
let readyTimeout: ReturnType<typeof setTimeout> | undefined
const readyBarrier = Promise.race([
  ipcRenderer.invoke('app:ready').catch(() => {}),
  new Promise<void>((resolve) => { readyTimeout = setTimeout(resolve, 30_000) })
]).finally(() => clearTimeout(readyTimeout))
const invoke = <T = any>(channel: string, ...args: unknown[]): Promise<T> =>
  readyBarrier.then(() => ipcRenderer.invoke(channel, ...args)) as Promise<T>

const api: AgentDeckApi = {
  // 平台白名单注入：只交平台字面量，不暴露 process 对象——渲染层路径语义
  // （sharedPathKey 的 win32 折叠/posix 精确分支）据此选择，渲染页里没有 process
  platform: process.platform,
  worktrees: {
    prune: (options?: WorktreePruneOptions) => invoke('worktrees:prune', options),
    inspect: () => invoke('worktrees:inspect')
  },
  tasks: {
    answerQuestion: (taskId: string, input: import('../shared/user-question').UserQuestionSubmitInput) => invoke('tasks:answer-question', taskId, input) as Promise<{ ok: boolean; error?: string }>,
    list: (): Promise<Task[]> => invoke('tasks:list'),
    get: (id: string): Promise<Task | null> => invoke('tasks:get', id),
    runtimeDiagnostics: (id: string): Promise<TaskRuntimeDiagnostics | null> => invoke('tasks:runtime-diagnostics', id),
    events: (id: string, afterSeq = 0): Promise<TaskEvent[]> => invoke('tasks:events', id, afterSeq),
    create: (input: TaskCreateInput) =>
      invoke('tasks:create', input) as Promise<Task>,
    cancel: (id: string, reason?: string) => invoke('tasks:cancel', id, reason) as Promise<{ ok: boolean; error?: string; warning?: string }>,
    completeBackgroundWait: (id: string, opts?: CompleteBackgroundWaitOptions) => invoke('tasks:complete-bg-wait', id, opts) as Promise<{ ok: boolean; error?: string }>,
    compactSession: (id: string, instructions?: string) => invoke('tasks:compact', id, instructions) as Promise<ContextCompactResult>,
    followUp: (id: string, content: string, opts?: { relay?: boolean; collectFinal?: boolean; wait?: boolean; thinking?: ThinkingLevel; thinkingSource?: ThinkingSource; thinkingReason?: string; skipTriage?: boolean }) =>
      invoke('tasks:followup', id, content, opts) as Promise<{ ok: boolean; error?: string }>,
    relayCommand: (input: import('../shared/relay-live').RelayCommand) => invoke('tasks:relay-command', input) as Promise<IpcResult>,
    enqueueFollowUp: (id: string, input: PendingFollowUpAddInput) =>
      invoke('tasks:followup-queue-add', id, input) as Promise<PendingFollowUpAddResult>,
    updatePendingFollowUp: (id: string, itemId: string, content: string) =>
      invoke('tasks:followup-queue-update', id, itemId, content) as Promise<IpcResult>,
    removePendingFollowUp: (id: string, itemId?: string) =>
      invoke('tasks:followup-queue-remove', id, itemId) as Promise<IpcResult>,
    sendFollowUpNow: (id: string, input: SendFollowUpNowInput) =>
      invoke('tasks:followup-send-now', id, input) as Promise<SendFollowUpNowResult>,
    delete: (id: string) => invoke('tasks:delete', id) as Promise<{ ok: boolean; error?: string }>,
    retry: (id: string) => invoke('tasks:retry', id) as Promise<{ ok: boolean; error?: string }>,
    move: (id: string, status: Task['status']) => invoke('tasks:move', id, status) as Promise<{ ok: boolean; error?: string }>,
    start: (id: string) => invoke('tasks:start', id) as Promise<{ ok: boolean; error?: string }>,
    rewind: (id: string, toSeq: number): Promise<{ ok: boolean; error?: string }> =>
      invoke('tasks:rewind', id, toSeq),
    rename: (id: string, title: string): Promise<Task | null> =>
      invoke('tasks:rename', id, title),
    /** 编辑详情：单文件的 git 权威未提交 diff（工作区 + 暂存对 HEAD） */
    fileDiff: (taskId: string, file: string): Promise<FileDiffResult> =>
      invoke('tasks:fileDiff', taskId, file),
    mergeToBase: (taskId: string): Promise<TaskMergeToBaseResult> =>
      invoke('tasks:merge-to-base', taskId),
    onEventsInvalidated: (cb: (taskId: string) => void) => {
      const h = (_e: unknown, payload: { taskId: string }) => cb(payload.taskId)
      ipcRenderer.on('task:events-invalidated', h)
      return () => ipcRenderer.removeListener('task:events-invalidated', h)
    },
    onRuntimeStatus: (cb: (payload: TaskRuntimeUpdate) => void) => {
      const h = (_e: unknown, payload: TaskRuntimeUpdate) => cb(payload)
      ipcRenderer.on('task:runtime-status', h)
      return () => ipcRenderer.removeListener('task:runtime-status', h)
    },
    onUpdated: (cb: (t: Task) => void) => {
      const h = (_e: unknown, t: Task) => cb(t)
      ipcRenderer.on('task:updated', h)
      return () => ipcRenderer.removeListener('task:updated', h)
    },
    onDeleted: (cb: (id: string) => void) => {
      const h = (_e: unknown, id: string) => cb(id)
      ipcRenderer.on('task:deleted', h)
      return () => ipcRenderer.removeListener('task:deleted', h)
    },
    onFocusTask: (cb: (id: string) => void) => {
      const h = (_e: unknown, id: string) => cb(id)
      ipcRenderer.on('task:focus', h)
      return () => ipcRenderer.removeListener('task:focus', h)
    },
    onEvent: (cb: (taskId: string, e: TaskEvent) => void) => {
      const h = (_e: unknown, payload: { taskId: string; event: TaskEvent }) => cb(payload.taskId, payload.event)
      ipcRenderer.on('task:event', h)
      return () => ipcRenderer.removeListener('task:event', h)
    },
    onPermission: (cb: (taskId: string, req: PublishedPermission) => void) => {
      const h = (_e: unknown, payload: { taskId: string; request: PublishedPermission }) => cb(payload.taskId, payload.request)
      ipcRenderer.on('task:permission', h)
      return () => ipcRenderer.removeListener('task:permission', h)
    },
    pendingPermissions: (taskId: string): Promise<PublishedPermission[]> => invoke('tasks:permission-pending', taskId),
    respondPermission: (reply: PermissionReply): Promise<IpcResult> =>
      invoke('tasks:permission-respond', reply)
  },
  issues: {
    list: (): Promise<Issue[]> => invoke('issues:list'),
    get: (id: string): Promise<Issue | null> => invoke('issues:get', id),
    create: (input: IssueCreateInput): Promise<Issue> => invoke('issues:create', input),
    runs: (id: string): Promise<Run[]> => invoke('issues:runs', id),
    comments: (id: string): Promise<Comment[]> => invoke('issues:comments', id),
    update: (id: string, patch: { priority?: IssuePriority; labels?: string[]; dueDate?: number; status?: IssueStatus; pinned?: boolean; pinNote?: string }): Promise<Issue | null> => invoke('issues:update', id, patch),
    fork: (input: IssueForkInput): Promise<IssueForkResult> => invoke('issues:fork', input),
    transferPreview: (sourceTaskId: string): Promise<IssueTransferPreview> => invoke('issues:transfer-preview', sourceTaskId),
    transfer: (input: IssueTransferInput): Promise<IssueTransferResult> => invoke('issues:transfer', input),
    addComment: (id: string, content: string): Promise<Comment | null> => invoke('issues:add-comment', id, content),
    getLastOpen: (): Promise<LastOpenIssueRecord[] | null> => invoke('issues:last-open-get'),
    setLastOpen: (record: LastOpenIssueMutationInput): Promise<LastOpenIssueRecord[] | null> => invoke('issues:last-open-set', record),
    clearLastOpen: (): Promise<{ ok: boolean }> => invoke('issues:last-open-clear'),
    onUpdated: (cb: (payload: IssueUpdate) => void) => {
      const h = (_e: unknown, payload: IssueUpdate) => cb(payload)
      ipcRenderer.on('issues:updated', h)
      return () => ipcRenderer.removeListener('issues:updated', h)
    }
  },
  goals: {
    list: (): Promise<import('../shared/types').Goal[]> => invoke('goals:list'),
    get: (id: string): Promise<import('../shared/types').Goal | null> => invoke('goals:get', id),
    create: (input: GoalCreateInput): Promise<import('../shared/types').Goal> => invoke('goals:create', input),
    runs: (id: string): Promise<import('../shared/types').GoalRun[]> => invoke('goals:runs', id),
    checkpoints: (id: string): Promise<import('../shared/types').GoalCheckpoint[]> => invoke('goals:checkpoints', id),
    snapshots: (id: string): Promise<import('../shared/types').GoalSpecSnapshot[]> => invoke('goals:snapshots', id),
    decisions: (id: string): Promise<import('../shared/types').GoalSpecDecision[]> => invoke('goals:decisions', id),
    approveEvolution: (id: string, actor?: string) => invoke('goals:approve-evolution', id, actor) as Promise<import('../shared/types').GoalApprovalSnapshot | null>,
    evolve: (id: string, input: import('../shared/contracts').GoalEvolveInput) => invoke('goals:evolve', id, input) as Promise<{ ok: boolean; error?: string; goal?: import('../shared/types').Goal; snapshot?: import('../shared/types').GoalSpecSnapshot; questions?: string[] }>,
    evolveStep: (id: string, input: import('../shared/contracts').GoalEvolveInput) => invoke('goals:evolve-step', id, input) as Promise<{ ok: boolean; error?: string; goal?: import('../shared/types').Goal; snapshot?: import('../shared/types').GoalSpecSnapshot; questions?: string[] }>,
    rollback: (id: string, generation: number) => invoke('goals:rollback', id, generation) as Promise<{ ok: boolean; error?: string; goal?: import('../shared/types').Goal; snapshot?: import('../shared/types').GoalSpecSnapshot }>,
    start: (id: string) => invoke('goals:start', id) as Promise<{ ok: boolean; error?: string }>,
    pause: (id: string) => invoke('goals:pause', id) as Promise<{ ok: boolean; error?: string }>,
    resume: (id: string) => invoke('goals:resume', id) as Promise<{ ok: boolean; error?: string }>,
    cancel: (id: string) => invoke('goals:cancel', id) as Promise<{ ok: boolean; error?: string }>,
    continue: (id: string) => invoke('goals:continue', id) as Promise<{ ok: boolean; error?: string }>,
    checkpoint: (id: string, input: GoalCheckpointInput) => invoke('goals:checkpoint', id, input) as Promise<import('../shared/types').GoalCheckpoint | null>,
    delete: (id: string) => invoke('goals:delete', id) as Promise<{ ok: boolean; error?: string }>,
    onUpdated: (cb: (goal: import('../shared/types').Goal) => void) => {
      const h = (_e: unknown, goal: import('../shared/types').Goal) => cb(goal)
      ipcRenderer.on('goals:updated', h)
      return () => ipcRenderer.removeListener('goals:updated', h)
    },
    onDeleted: (cb: (goalId: string) => void) => {
      const h = (_e: unknown, goalId: string) => cb(goalId)
      ipcRenderer.on('goals:deleted', h)
      return () => ipcRenderer.removeListener('goals:deleted', h)
    }
  },
  meetings: {
    list: (): Promise<import('../shared/meeting').Meeting[]> => invoke('meetings:list'),
    get: (id: string): Promise<import('../shared/meeting').Meeting | null> => invoke('meetings:get', id),
    readTurns: (id, query) => invoke('meetings:read-turns', id, query),
    getTurn: (id, turnId) => invoke('meetings:get-turn', id, turnId),
    memberExecutions: (id, agentId) => invoke('meetings:member-executions', id, agentId),
    retryMirrors: (id) => invoke('meetings:retry-mirrors', id),
    createRoom: (input) => invoke('meetings:create-room', input),
    getDoc: (id) => invoke('meetings:get-doc', id),
    act: (id, action) => invoke('meetings:act', id, action),
    exportDoc: (id, target) => invoke('meetings:export-doc', id, target),
    start: (id: string) => invoke('meetings:start', id) as Promise<{ ok: boolean; error?: string }>,
    pause: (id: string) => invoke('meetings:pause', id) as Promise<{ ok: boolean; error?: string }>,
    resume: (id: string) => invoke('meetings:resume', id) as Promise<{ ok: boolean; error?: string }>,
    interject: (id: string, note: string) => invoke('meetings:interject', id, note) as Promise<{ ok: boolean; error?: string }>,
    cancel: (id: string) => invoke('meetings:cancel', id) as Promise<{ ok: boolean; error?: string }>,
    delete: (id: string) => invoke('meetings:delete', id) as Promise<{ ok: boolean; error?: string }>,
    onUpdated: (cb: (meeting: import('../shared/meeting').Meeting) => void) => {
      const h = (_e: unknown, meeting: import('../shared/meeting').Meeting) => cb(meeting)
      ipcRenderer.on('meetings:updated', h)
      return () => ipcRenderer.removeListener('meetings:updated', h)
    },
    onDeleted: (cb: (meetingId: string) => void) => {
      const h = (_e: unknown, meetingId: string) => cb(meetingId)
      ipcRenderer.on('meetings:deleted', h)
      return () => ipcRenderer.removeListener('meetings:deleted', h)
    }
  },
  councils: {
    list: (parentTaskId?: string): Promise<import('../shared/inner-council').InnerCouncilRecord[]> => invoke('councils:list', parentTaskId),
    get: (councilId: string): Promise<import('../shared/inner-council').InnerCouncilRecord | null> => invoke('councils:get', councilId),
    cancel: (councilId: string) => invoke('councils:cancel', councilId) as Promise<IpcResult>,
    onUpdated: (cb: (council: import('../shared/inner-council').InnerCouncilRecord) => void) => {
      const h = (_e: unknown, council: import('../shared/inner-council').InnerCouncilRecord) => cb(council)
      ipcRenderer.on('councils:updated', h)
      return () => ipcRenderer.removeListener('councils:updated', h)
    },
    onDeleted: (cb: (councilId: string) => void) => {
      const h = (_e: unknown, councilId: string) => cb(councilId)
      ipcRenderer.on('councils:deleted', h)
      return () => ipcRenderer.removeListener('councils:deleted', h)
    }
  },
  checkpoints: {
    list: input => invoke('checkpoints:list', input),
    preview: input => invoke('checkpoints:preview', input),
    apply: input => invoke('checkpoints:apply', input)
  },
  composerPrediction: {
    request: input => invoke('composer-prediction:request', input),
    cancel: input => invoke('composer-prediction:cancel', input),
    policy: input => invoke('composer-prediction:policy', input),
    setPolicy: input => invoke('composer-prediction:set-policy', input)
  },
  relayReview: {
    overview: id => invoke('relay-review:overview', id),
    policy: input => invoke('relay-review:policy', input),
    preview: input => invoke('relay-review:preview', input),
    ask: input => invoke('relay-review:ask', input),
    close: id => invoke('relay-review:close', id),
    promote: input => invoke('relay-review:promote', input),
    artifacts: input => invoke('relay-review:artifacts', input),
    detail: input => invoke('relay-review:detail', input),
    annotate: input => invoke('relay-review:annotate', input)
  },
  consults: {
    list: (parentTaskId?: string): Promise<import('../shared/consult').ConsultRecord[]> => invoke('consults:list', parentTaskId),
    get: (consultId: string): Promise<import('../shared/consult').ConsultRecord | null> => invoke('consults:get', consultId),
    cancel: (consultId: string) => invoke('consults:cancel', consultId) as Promise<IpcResult>,
    listPending: (): Promise<import('../shared/consult').PendingConsultBatch[]> => invoke('consults:confirm-pending'),
    resolveConfirm: (resolution: import('../shared/consult').ConsultConfirmResolution) => invoke('consults:confirm-resolve', resolution) as Promise<{ ok: boolean; error?: string }>,
    pauseConfirm: (batchId: string, paused: boolean) => invoke('consults:confirm-pause', { batchId, paused }) as Promise<{ ok: boolean }>,
    onUpdated: (cb: (record: import('../shared/consult').ConsultRecord) => void) => {
      const h = (_e: unknown, record: import('../shared/consult').ConsultRecord) => cb(record)
      ipcRenderer.on('consults:updated', h)
      return () => ipcRenderer.removeListener('consults:updated', h)
    },
    onDeleted: (cb: (consultId: string) => void) => {
      const h = (_e: unknown, consultId: string) => cb(consultId)
      ipcRenderer.on('consults:deleted', h)
      return () => ipcRenderer.removeListener('consults:deleted', h)
    },
    onConfirmRequest: (cb: (batch: import('../shared/consult').PendingConsultBatch) => void) => {
      const h = (_e: unknown, batch: import('../shared/consult').PendingConsultBatch) => cb(batch)
      ipcRenderer.on('consults:confirm-request', h)
      return () => ipcRenderer.removeListener('consults:confirm-request', h)
    },
    onConfirmClosed: (cb: (batchId: string) => void) => {
      const h = (_e: unknown, batchId: string) => cb(batchId)
      ipcRenderer.on('consults:confirm-closed', h)
      return () => ipcRenderer.removeListener('consults:confirm-closed', h)
    }
  },
  borrows: {
    list: (parentTaskId?: string): Promise<import('../shared/borrow').BorrowRecord[]> => invoke('borrows:list', parentTaskId),
    get: (borrowId: string): Promise<import('../shared/borrow').BorrowRecord | null> => invoke('borrows:get', borrowId),
    listPending: (): Promise<import('../shared/borrow').PendingBorrowBatch[]> => invoke('borrows:approval-pending'),
    resolveApproval: (resolution: import('../shared/borrow').BorrowApprovalResolution) => invoke('borrows:approval-resolve', resolution) as Promise<{ ok: boolean; error?: string }>,
    onUpdated: (cb: (record: import('../shared/borrow').BorrowRecord) => void) => {
      const h = (_e: unknown, record: import('../shared/borrow').BorrowRecord) => cb(record)
      ipcRenderer.on('borrows:updated', h)
      return () => ipcRenderer.removeListener('borrows:updated', h)
    },
    onDeleted: (cb: (borrowId: string) => void) => {
      const h = (_e: unknown, borrowId: string) => cb(borrowId)
      ipcRenderer.on('borrows:deleted', h)
      return () => ipcRenderer.removeListener('borrows:deleted', h)
    },
    onApprovalRequest: (cb: (batch: import('../shared/borrow').PendingBorrowBatch) => void) => {
      const h = (_e: unknown, batch: import('../shared/borrow').PendingBorrowBatch) => cb(batch)
      ipcRenderer.on('borrows:approval-request', h)
      return () => ipcRenderer.removeListener('borrows:approval-request', h)
    },
    onApprovalClosed: (cb: (batchId: string) => void) => {
      const h = (_e: unknown, batchId: string) => cb(batchId)
      ipcRenderer.on('borrows:approval-closed', h)
      return () => ipcRenderer.removeListener('borrows:approval-closed', h)
    }
  },
  automations: {
    list: (): Promise<Automation[]> => invoke('automations:list'),
    create: (input: Omit<Automation, 'id' | 'createdAt' | 'lastRunAt' | 'nextRunAt'>): Promise<Automation> => invoke('automations:create', input),
    update: (id: string, patch: Partial<Automation>): Promise<Automation | null> => invoke('automations:update', id, patch),
    delete: (id: string): Promise<{ ok: boolean }> => invoke('automations:delete', id),
    runNow: (id: string): Promise<{ ok: boolean; error?: string; task?: Task; run?: AutomationRunRecord }> => invoke('automations:run-now', id),
    runs: (automationId?: string, limit?: number): Promise<AutomationRunRecord[]> => invoke('automations:runs', automationId, limit),
    dryRun: (id: string): Promise<AutomationDryRunResult> => invoke('automations:dry-run', id),
    runPlaybook: (id: string, input?: { workdir?: string; variables?: Record<string, string>; agentId?: string; thinking?: AgentThinking }): Promise<{ ok: boolean; error?: string; task?: Task; run?: AutomationRunRecord }> => invoke('automations:run-playbook', id, input)
  },
  settings: {
    get: (): Promise<AppSettings> => invoke('settings:get'),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> => invoke('settings:set', patch),
    onUpdated: (cb: (s: AppSettings) => void): (() => void) => {
      const listener = (_e: unknown, s: AppSettings) => cb(s)
      ipcRenderer.on('settings:updated', listener)
      return () => ipcRenderer.removeListener('settings:updated', listener)
    },
    probe: (): Promise<{ ok: boolean; detail: string; searched: string[] }> => invoke('settings:probe')
  },
  pickDir: (): Promise<string> => invoke('dialog:pick-dir'),
  pickFile: (): Promise<string> => invoke('dialog:pick-file'),
  openPath: (target: string): Promise<void> => invoke('shell:open', target),
  privateBrowser: {
    getState: () => invoke('private-browser:get-state'),
    launch: (input) => invoke('private-browser:launch', input),
    close: (id) => invoke('private-browser:close', id),
    retryCleanup: (id) => invoke('private-browser:retry-cleanup', id),
    installEngine: (id) => invoke('private-browser:install-engine', id),
    cancelInstall: (id) => invoke('private-browser:cancel-install', id),
    removeEngine: (id) => invoke('private-browser:remove-engine', id),
    createEnvironment: (input) => invoke('private-browser:create-environment', input),
    updateEnvironment: (id, input) => invoke('private-browser:update-environment', id, input),
    renewFingerprint: (id) => invoke('private-browser:renew-fingerprint', id),
    clearEnvironment: (id) => invoke('private-browser:clear-environment', id),
    removeEnvironment: (id) => invoke('private-browser:remove-environment', id),
    launchEnvironment: (id) => invoke('private-browser:launch-environment', id),
    onUpdated: (cb) => {
      const listener = (_event: unknown, snapshot: import('../shared/browser/external').ExternalBrowserSnapshot) => cb(snapshot)
      ipcRenderer.on('private-browser:updated', listener)
      return () => ipcRenderer.removeListener('private-browser:updated', listener)
    }
  },
  privateTabs: {
    getState: () => invoke('private-tabs:get-state'),
    newTab: (auto) => invoke('private-tabs:new-tab', auto),
    navigate: (input) => invoke('private-tabs:navigate', input),
    select: (id) => invoke('private-tabs:select', id),
    command: (id, command) => invoke('private-tabs:command', id, command),
    closeTab: (id) => invoke('private-tabs:close-tab', id),
    closeAll: () => invoke('private-tabs:close-all'),
    setBounds: (bounds) => invoke('private-tabs:set-bounds', bounds),
    capture: () => invoke('private-tabs:capture'),
    detachTab: (id, atCursor) => invoke('private-tabs:detach-tab', id, atCursor),
    attachAll: () => invoke('private-tabs:attach-all'),
    setTabAgentShared: (id, shared) => invoke('private-tabs:set-tab-agent-shared', id, shared),
    onUpdated: (cb) => {
      const listener = (_event: unknown, snapshot: import('../shared/browser/embedded').EmbeddedBrowserSnapshot) => cb(snapshot)
      ipcRenderer.on('private-tabs:updated', listener)
      return () => ipcRenderer.removeListener('private-tabs:updated', listener)
    },
    onFocusAddress: (cb) => {
      const listener = () => cb()
      ipcRenderer.on('private-tabs:focus-address', listener)
      return () => ipcRenderer.removeListener('private-tabs:focus-address', listener)
    }
  },
  openWebPreview: (url, rootId) => invoke('web-preview:open', url, rootId),
  onWebPreviewMaterial: (cb) => {
    const listener = (_event: unknown, material: import('../shared/preview').WebPreviewMaterial) => cb(material)
    ipcRenderer.on('web-preview:material', listener)
    return () => ipcRenderer.removeListener('web-preview:material', listener)
  },
  workspace: {
    gitSummary: (dir: string): Promise<WorkspaceGitSummary> => invoke('workspace:gitSummary', dir),
    listEntries: (dir: string, subdir: string): Promise<WorkspaceEntriesResult> => invoke('workspace:listEntries', dir, subdir),
    readFile: (dir: string, file: string): Promise<WorkspaceFileRead> => invoke('workspace:readFile', dir, file),
    resolveLinks: (dir: string, files: string[], fresh?: boolean): Promise<Array<WorkspaceFileLink | null>> => invoke('workspace:resolveLinks', dir, files, fresh),
    previewMeta: (dir: string, file: string): Promise<WorkspacePreviewMeta> => invoke('workspace:previewMeta', dir, file),
    registerSandbox: (input: SandboxRegisterInput): Promise<SandboxRegisterResult> => invoke('workspace:registerSandbox', input),
    revealFile: (dir: string, file: string): Promise<IpcResult> => invoke('workspace:revealFile', dir, file),
    openExternalFile: (dir: string, file: string): Promise<IpcResult> => invoke('workspace:openExternalFile', dir, file),
    previewWatch: (dir: string, file: string): Promise<WorkspaceWatchResult> => invoke('workspace:previewWatch', dir, file),
    previewUnwatch: (watchId: string): Promise<IpcResult> => invoke('workspace:previewUnwatch', watchId),
    onFileChanged: (cb: (event: WorkspaceFileChangedEvent) => void): (() => void) => {
      const listener = (_e: unknown, event: WorkspaceFileChangedEvent) => cb(event)
      ipcRenderer.on('workspace:file-changed', listener)
      return () => ipcRenderer.removeListener('workspace:file-changed', listener)
    },
    devServerDetect: (dir: string): Promise<DevServerDetection> => invoke('workspace:devServerDetect', dir),
    devServerStatus: (dir: string): Promise<DevServerState> => invoke('workspace:devServerStatus', dir),
    devServerStart: (dir: string, script: string): Promise<DevServerState> => invoke('workspace:devServerStart', dir, script),
    devServerStop: (dir: string): Promise<DevServerState> => invoke('workspace:devServerStop', dir),
    onDevServerUpdated: (cb: (state: DevServerState) => void): (() => void) => {
      const listener = (_e: unknown, state: DevServerState) => cb(state)
      ipcRenderer.on('workspace:dev-server-updated', listener)
      return () => ipcRenderer.removeListener('workspace:dev-server-updated', listener)
    },
    memoryList: (dir: string): Promise<WorkspaceMemoryListResult> => invoke('workspace:memoryList', dir),
    memoryUpsert: (dir: string, input: WorkspaceMemoryUpsertInput): Promise<WorkspaceMemoryMutationResult> => invoke('workspace:memoryUpsert', dir, input),
    memoryDelete: (dir: string, id: string): Promise<WorkspaceMemoryMutationResult> => invoke('workspace:memoryDelete', dir, id),
    memorySetPinned: (dir: string, id: string, pinned: boolean): Promise<WorkspaceMemoryMutationResult> => invoke('workspace:memorySetPinned', dir, id, pinned),
    memoryOpenDir: (dir: string): Promise<IpcResult> => invoke('workspace:memoryOpenDir', dir),
    rulesList: (dir?: string): Promise<WorkspaceRulesListResult> => invoke('workspace:rulesList', dir),
    rulesUpsert: (dir: string, input: WorkspaceRuleUpsertInput): Promise<WorkspaceRulesMutationResult> => invoke('workspace:rulesUpsert', dir, input),
    rulesDelete: (dir: string, scope: RuleScope, id: string): Promise<WorkspaceRulesMutationResult> => invoke('workspace:rulesDelete', dir, scope, id),
    rulesSetEnabled: (dir: string, scope: RuleScope, id: string, enabled: boolean): Promise<WorkspaceRulesMutationResult> => invoke('workspace:rulesSetEnabled', dir, scope, id, enabled),
    rulesSetGlobalMuted: (dir: string, globalRuleId: string, muted: boolean): Promise<{ ok: boolean; error?: string }> => invoke('workspace:rulesSetGlobalMuted', dir, globalRuleId, muted),
    rulesOpenDir: (dir?: string, scope?: RuleScope): Promise<IpcResult> => invoke('workspace:rulesOpenDir', dir, scope)
  },
  notify: (title: string, body: string): void => ipcRenderer.send('notify', { title, body }),
  agents: {
    list: (): Promise<Array<AgentInfo>> =>
      invoke('agents:list'),
    save: (list: Array<AgentInfo>) =>
      invoke('agents:save', list) as Promise<Array<AgentInfo>>,
    // 预置队员影子存档（代码内置默认队伍，只读）；resetDefaults 为整队重置，执行前主进程自动备份当前名单
    defaults: (): Promise<Array<AgentInfo>> =>
      invoke('agents:defaults'),
    resetDefaults: (expectedIds?: string[]): Promise<{ ok: boolean; agents?: Array<AgentInfo>; backupPath?: string; error?: string }> =>
      invoke('agents:reset-defaults', expectedIds),
    models: (backend: string): Promise<AgentModelCatalog> =>
      invoke('agents:models', backend),
    draft: (description: string, answers?: string[]): Promise<DraftResult> => invoke('agents:draft', description, answers ?? null),
    improve: (agentId: string, feedback: string): Promise<ImproveResult> => invoke('agents:improve', agentId, feedback),
    evaluate: (draft: AgentDraft): Promise<EvaluateResult> => invoke('agents:evaluate', draft),
    importMd: (): Promise<ImportResult> => invoke('agents:import-md'),
    exportMd: (agentId: string): Promise<ExportResult> => invoke('agents:export-md', agentId),
    exportAll: (): Promise<AgentBundleExportResult> => invoke('agents:export-all'),
    importAllPreview: (): Promise<AgentBundlePreviewResult> => invoke('agents:import-all-preview'),
    importAllApply: (token: string): Promise<AgentBundleApplyResult> => invoke('agents:import-all-apply', token),
    onUpdated: (cb: (agents: AgentInfo[]) => void): (() => void) => {
      const listener = (_e: unknown, list: AgentInfo[]) => cb(list)
      ipcRenderer.on('agents:updated', listener)
      return () => ipcRenderer.removeListener('agents:updated', listener)
    },
    reviews: (opts?: { workerId?: string; workspaceDir?: string }): Promise<{ ok: boolean; summaries: Record<string, WorkerReviewSummary>; records?: WorkerReviewRecord[]; error?: string }> =>
      invoke('agents:reviews', opts),
    listTuneProposals: () => invoke('agents:tune-list'),
    saveTuneProposal: (id, baseVersion) => invoke('agents:tune-save', id, baseVersion),
    discardTuneProposal: (id) => invoke('agents:tune-discard', id),
    onTuneProposalsChanged: (cb) => {
      const listener = () => cb()
      ipcRenderer.on('agents:tune-changed', listener)
      return () => ipcRenderer.removeListener('agents:tune-changed', listener)
    },
    revisions: (agentId: string): Promise<{ ok: boolean; revisions: AgentRevisionRecord[]; error?: string }> =>
      invoke('agents:revisions', agentId),
    rollback: (agentId: string, revisionId: string): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> =>
      invoke('agents:rollback', agentId, revisionId),
    toggleLock: (agentId: string, locked: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> =>
      invoke('agents:toggle-lock', agentId, locked),
    togglePrototype: (leaderId: string, prototypeId: string, active: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> =>
      invoke('agents:toggle-prototype', leaderId, prototypeId, active),
    toggleEnabled: (agentId: string, disabled: boolean): Promise<{ ok: boolean; agents?: AgentInfo[]; error?: string }> =>
      invoke('agents:toggle-enabled', agentId, disabled),
    groupsList: (): Promise<AgentGroup[]> => invoke('agents:groups-list'),
    groupsSave: (list: AgentGroup[]): Promise<AgentGroup[]> => invoke('agents:groups-save', list) as Promise<AgentGroup[]>,
    groupsNewId: (): Promise<string> => invoke('agents:groups-new-id'),
    onGroupsUpdated: (cb: (groups: AgentGroup[]) => void): (() => void) => {
      const listener = (_e: unknown, groups: AgentGroup[]) => cb(groups)
      ipcRenderer.on('agents:groups-updated', listener)
      return () => ipcRenderer.removeListener('agents:groups-updated', listener)
    }
  },
  triage: {
    assess: (input: TriageAssessInput): Promise<TriageAssessResult> => invoke('triage:assess', input),
    cancel: (requestId: string): Promise<{ ok: boolean }> => invoke('triage:cancel', requestId)
  },
  presets: {
    list: (): Promise<Array<PresetInfo>> => invoke('presets:list'),
    save: (list: Array<PresetInfo>) => invoke('presets:save', list) as Promise<Array<PresetInfo>>,
    newId: (): Promise<string> => invoke('presets:new-id'),
    models: (presetId: string): Promise<AgentModelCatalog> => invoke('presets:models', presetId)
  },
  runtimes: {
    checkUpdates: (): Promise<import('../shared/contracts').RuntimeUpdateInfo[]> => invoke('runtime:check-updates'),
    update: (backend: import('../shared/types').BackendId): Promise<import('../shared/contracts').RuntimeUpdateResult> => invoke('runtime:update', backend),
    snapshot: (options?: { force?: boolean }): Promise<RuntimeSnapshot[]> => invoke('runtime:snapshot', options),
    install: (backend: import('../shared/types').BackendId): Promise<import('../shared/contracts').RuntimeInstallResult> => invoke('runtime:install', backend),
    installSpecs: (): Promise<import('../shared/contracts').RuntimeInstallSpecInfo[]> => invoke('runtime:install-specs')
  },
  analytics: {
    summary: (input?: { since?: number; until?: number }): Promise<AnalyticsSummary> => invoke('analytics:summary', input)
  },
  familyNotes: {
    list: (familyId: string): Promise<FamilyNotesListResult> => invoke('family-notes:list', familyId),
    add: (input: FamilyNoteAddInput): Promise<FamilyNoteMutationResult> => invoke('family-notes:add', input),
    update: (input: FamilyNoteUpdateInput): Promise<FamilyNoteMutationResult> => invoke('family-notes:update', input),
    delete: (input: FamilyNoteDeleteInput): Promise<FamilyNoteMutationResult> => invoke('family-notes:delete', input),
    toggleLock: (input: FamilyNoteToggleLockInput): Promise<FamilyNoteMutationResult> => invoke('family-notes:toggle-lock', input),
    onUpdated: (cb: (snapshot: FamilyNotesSnapshot) => void): (() => void) => {
      const listener = (_e: unknown, snapshot: FamilyNotesSnapshot) => cb(snapshot)
      ipcRenderer.on('family-notes:updated', listener)
      return () => ipcRenderer.removeListener('family-notes:updated', listener)
    },
    onDeleted: (cb: (familyId: string) => void): (() => void) => {
      const listener = (_e: unknown, familyId: string) => cb(familyId)
      ipcRenderer.on('family-notes:deleted', listener)
      return () => ipcRenderer.removeListener('family-notes:deleted', listener)
    }
  },

  subscriptions: {
    getThreshold: (): Promise<number> => invoke('subscriptions:threshold-get'),
    setThreshold: (value: number): Promise<number> => invoke('subscriptions:threshold-set', value),
    getAlertTiers: (): Promise<import('../shared/subscriptions').QuotaAlertTiers> => invoke('subscriptions:alert-tiers-get'),
    setAlertTiers: (tiers: import('../shared/subscriptions').QuotaAlertTiers): Promise<import('../shared/subscriptions').QuotaAlertTiers> => invoke('subscriptions:alert-tiers-set', tiers),
    onUpdated: (cb: (payload: { accounts: SubscriptionAccountView[]; threshold: number; alertTiers?: import('../shared/subscriptions').QuotaAlertTiers; alerts: import('../shared/subscriptions').QuotaAlert[] }) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { accounts: SubscriptionAccountView[]; threshold: number; alertTiers?: import('../shared/subscriptions').QuotaAlertTiers; alerts: import('../shared/subscriptions').QuotaAlert[] }) => cb(payload)
      ipcRenderer.on('subscriptions:updated', handler)
      return () => ipcRenderer.removeListener('subscriptions:updated', handler)
    },
    list: (): Promise<SubscriptionAccountView[]> => invoke('subscriptions:list'),
    scanLocal: (): Promise<{ accounts: SubscriptionAccountView[]; discoveredCount: number }> => invoke('subscriptions:scan-local'),
    refreshQuota: (accountId?: string): Promise<SubscriptionAccountView[]> => invoke('subscriptions:refresh-quota', accountId),
    startOAuth: (provider: 'claude' | 'codex' | 'antigravity'): Promise<OAuthStartResult> => invoke('subscriptions:oauth-start', provider),
    oauthStatus: (sessionId: string): Promise<OAuthStatusResult> => invoke('subscriptions:oauth-status', sessionId),
    submitOAuthCallback: (sessionId: string, callbackOrCode: string): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> =>
      invoke('subscriptions:oauth-callback', sessionId, callbackOrCode),
    cancelOAuth: (sessionId: string): Promise<{ ok: boolean }> => invoke('subscriptions:oauth-cancel', sessionId),
    importAuthFile: (): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> => invoke('subscriptions:import-file'),
    addManualToken: (input: { provider: SubscriptionProvider; label: string; token: string; accountId?: string; region?: 'cn' | 'intl' }): Promise<{ ok: boolean; account?: SubscriptionAccountView; error?: string }> =>
      invoke('subscriptions:add-manual', input),
    remove: (accountId: string): Promise<{ ok: boolean; error?: string }> => invoke('subscriptions:remove', accountId),
    probePreset: (presetId: string): Promise<PresetProbeResult> => invoke('subscriptions:probe-preset', presetId)
  },
  agyAccount: {
    status: (): Promise<AgyAccountStatus> => invoke('agy-account:status'),
    onStatus: (cb: (status: AgyAccountStatus) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, status: AgyAccountStatus) => cb(status)
      ipcRenderer.on('agy-account:changed', handler)
      return () => ipcRenderer.removeListener('agy-account:changed', handler)
    },
    switchStart: (targetEmail?: string): Promise<AgySwitchSessionView> => invoke('agy-account:switch-start', targetEmail),
    switchSubmit: (sessionId: string, code: string): Promise<AgySwitchSessionView> => invoke('agy-account:switch-submit', sessionId, code),
    switchCancel: (sessionId: string): Promise<{ ok: boolean }> => invoke('agy-account:switch-cancel', sessionId)
  },
  sidecar: {
    status: (): Promise<SidecarSnapshot | null> => invoke('sidecar:status'),
    sync: (): Promise<unknown> => invoke('sidecar:sync'),
    reconnect: (): Promise<SidecarSnapshot | null> => invoke('sidecar:reconnect'),
    onStatus: (cb: (snapshot: SidecarSnapshot) => void) => {
      const h = (_e: unknown, snapshot: SidecarSnapshot) => cb(snapshot)
      ipcRenderer.on('sidecar:status', h)
      return () => ipcRenderer.removeListener('sidecar:status', h)
    }
  },
  updates: {
    getState: (): Promise<UpdateStateSnapshot> => invoke('updates:get-state'),
    check: (): Promise<UpdateStateSnapshot> => invoke('updates:check'),
    apply: (channel: UpdateChannel): Promise<{ ok: boolean; error?: string }> => invoke('updates:apply', channel),
    applyAll: (): Promise<{ ok: boolean; error?: string }> => invoke('updates:apply-all'),
    rollback: (channel: UpdateChannel): Promise<{ ok: boolean; error?: string }> => invoke('updates:rollback', channel),
    onState: (cb: (snapshot: UpdateStateSnapshot) => void) => {
      const h = (_e: unknown, snapshot: UpdateStateSnapshot) => cb(snapshot)
      ipcRenderer.on('updates:state', h)
      return () => ipcRenderer.removeListener('updates:state', h)
    }
  },
  skills: {
    list: (): Promise<{ root: string; skills: SkillMeta[] }> => invoke('skills:list'),
    get: (name: string): Promise<SkillDetail | null> => invoke('skills:get', name),
    save: (name: string, input: { description: string; body: string; originName?: string }): Promise<SkillMeta> =>
      invoke('skills:save', name, input),
    delete: (name: string): Promise<{ ok: boolean }> => invoke('skills:delete', name),
    import: (sourcePath: string): Promise<SkillMeta> => invoke('skills:import', sourcePath),
    installFromUrl: (ref: string): Promise<SkillsFromUrlResult> => invoke('skills:install-from-url', ref),
    searchOnline: (query: string, limit?: number, offset?: number): Promise<{ entries: SkillsShEntry[]; total: number }> =>
      invoke('skills:search-online', query, limit, offset),
    installOnline: (entry: { skillId: string; owner: string; repo: string }): Promise<{ name: string }> =>
      invoke('skills:install-online', entry),
    openExternal: (url: string): Promise<void> => invoke('skills:open-external', url),
    targets: (): Promise<{ targets: SkillTarget[]; states: Record<string, Record<string, SyncState>> }> => invoke('skills:targets'),
    install: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('skills:install', name, targetId),
    uninstall: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('skills:uninstall', name, targetId),
    openDir: (): Promise<void> => invoke('skills:open-dir')
  },
  mcp: {
    list: (): Promise<{ servers: McpMeta[] }> => invoke('mcp:list'),
    save: (def: { name: string; description: string; transport: McpTransport }, originName?: string): Promise<McpMeta> =>
      invoke('mcp:save', def, originName),
    delete: (name: string): Promise<{ ok: boolean }> => invoke('mcp:delete', name),
    targets: (): Promise<{ targets: McpTarget[]; states: Record<string, Record<string, SyncState>> }> => invoke('mcp:targets'),
    install: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('mcp:install', name, targetId),
    uninstall: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('mcp:uninstall', name, targetId),
    probe: (name: string): Promise<McpProbeResult> => invoke('mcp:probe', name),
    importJson: (rawJson: string): Promise<McpImportJsonResult> => invoke('mcp:import-json', rawJson)
  },
  hooks: {
    list: (): Promise<{ hooks: HookMeta[] }> => invoke('hooks:list'),
    get: (name: string): Promise<HookDetail | null> => invoke('hooks:get', name),
    save: (
      name: string,
      input: { description: string; body: string; events: Record<string, HookGroup[]>; originName?: string }
    ): Promise<HookMeta> => invoke('hooks:save', name, input),
    delete: (name: string): Promise<{ ok: boolean }> => invoke('hooks:delete', name),
    targets: (): Promise<{ targets: HookTarget[]; states: Record<string, Record<string, SyncState>> }> => invoke('hooks:targets'),
    install: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('hooks:install', name, targetId),
    uninstall: (name: string, targetId: string): Promise<{ ok: boolean }> => invoke('hooks:uninstall', name, targetId)
  },
  plugins: {
    inventory: (): Promise<{ items: PluginInventoryItem[] }> => invoke('plugins:inventory'),
    setEnabled: (input: { cli: 'claude'; name: string; marketplace: string; enabled: boolean }): Promise<{ ok: boolean }> =>
      invoke('plugins:set-enabled', input),
    openDir: (cli: 'claude' | 'zcode' | 'codex'): Promise<void> => invoke('plugins:open-dir', cli),
    install: (input: { cli: 'claude'; spec: string }): Promise<PluginCliResult> => invoke('plugins:install', input),
    uninstall: (input: { cli: 'claude'; spec: string }): Promise<PluginCliResult> => invoke('plugins:uninstall', input)
  },
  marketplaces: {
    status: (): Promise<MarketplaceStatus> => invoke('marketplaces:status'),
    register: (sourceId: string, assetPath: string): Promise<MarketplaceRegisterResult> =>
      invoke('marketplaces:register', sourceId, assetPath),
    listPlugins: (sourceId: string, assetPath: string): Promise<{ plugins: MarketplacePluginInfo[] }> =>
      invoke('marketplaces:list-plugins', sourceId, assetPath),
    listRegistered: (): Promise<{ marketplaces: RegisteredMarketplace[] }> => invoke('marketplaces:list-registered')
  },
  sources: {
    catalog: (): Promise<{ entries: CatalogEntry[] }> => invoke('sources:catalog'),
    list: (): Promise<{ sources: ExtSourceMeta[] }> => invoke('sources:list'),
    add: (ref: string, name?: string): Promise<ExtSourceMeta> => invoke('sources:add', ref, name),
    quickAdd: (ref: string, name?: string): Promise<{ source: ExtSourceMeta; assets: DiscoveredAsset[] }> =>
      invoke('sources:quick-add', ref, name),
    remove: (id: string): Promise<{ ok: boolean }> => invoke('sources:remove', id),
    sync: (id: string): Promise<ExtSourceMeta> => invoke('sources:sync', id),
    browse: (id: string): Promise<{ assets: DiscoveredAsset[] }> => invoke('sources:browse', id),
    listSkills: (): Promise<{ groups: SkillDiscoveryGroup[] }> => invoke('sources:list-skills'),
    importSkill: (id: string, relPath: string): Promise<{ name: string }> => invoke('sources:import-skill', id, relPath),
    scanLocal: (): Promise<CliScanResult> => invoke('extensions:scan-local'),
    importLocal: (items: CliImportItemInput[]): Promise<CliImportResult> => invoke('extensions:import-local', items)
  },
  attention: {
    snapshot: () => invoke('attention:snapshot'),
    setVisible: (visible) => invoke('attention:set-visible', visible),
    onVisibility: (cb) => {
      const handler = (_event: Electron.IpcRendererEvent, visible: boolean) => cb(visible)
      ipcRenderer.on('attention:visibility', handler)
      return () => ipcRenderer.removeListener('attention:visibility', handler)
    },
    setExpanded: (expanded) => invoke('attention:set-expanded', expanded),
    openTask: (taskId) => invoke('attention:open-task', taskId),
    markSeen: (key) => invoke('attention:mark-seen', key),
    onSnapshot: (cb) => {
      const handler = (_event: Electron.IpcRendererEvent, state: import('../shared/attention').AttentionSnapshot) => cb(state)
      ipcRenderer.on('attention:updated', handler)
      return () => ipcRenderer.removeListener('attention:updated', handler)
    }
  },
  quotaWidget: {
    getState: (): Promise<QuotaWidgetState> => invoke('quota-widget:state'),
    open: (): Promise<QuotaWidgetState> => invoke('quota-widget:open'),
    close: (): Promise<QuotaWidgetState> => invoke('quota-widget:close'),
    toggle: (): Promise<QuotaWidgetState> => invoke('quota-widget:toggle'),
    setPinned: (pinned: boolean): Promise<QuotaWidgetState> => invoke('quota-widget:set-pinned', pinned),
    openUsageView: (): Promise<void> => invoke('quota-widget:open-usage'),
    onState: (cb: (state: QuotaWidgetState) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, state: QuotaWidgetState) => cb(state)
      ipcRenderer.on('quota-widget:state', handler)
      return () => ipcRenderer.removeListener('quota-widget:state', handler)
    }
  },
  gitUi: {
    repos: (recentDirs: string[]) => invoke('git-ui:repos', recentDirs),
    status: (dir: string) => invoke('git-ui:status', dir),
    diff: (input: GitUiDiffRequest) => invoke('git-ui:diff', input),
    integrations: (repoDir: string, mode?: 'summary') => invoke('git-ui:integrations', mode ? { repoDir, mode } : repoDir),
    mergeIntegration: (input: GitMergeIntegrationInput) => invoke('git-ui:merge-integration', input),
    dismissIntegration: (input: GitDismissIntegrationInput) => invoke('git-ui:dismiss-integration', input),
    applyDelivery: (input: GitApplyDeliveryInput) => invoke('git-ui:apply-delivery', input),
    stage: (input: GitStageInput) => invoke('git-ui:stage', input),
    unstage: (input: GitStageInput) => invoke('git-ui:unstage', input),
    discard: (input: GitDiscardInput) => invoke('git-ui:discard', input),
    commit: (input: GitCommitInput) => invoke('git-ui:commit', input),
    sync: (input: GitSyncInput) => invoke('git-ui:sync', input),
    cancelOp: (opId: string) => invoke('git-ui:cancel-op', opId),
    conflictResolveSide: (input: GitConflictResolveSideInput) => invoke('git-ui:conflict-resolve-side', input),
    conflictVersions: (input: GitConflictVersionsRequest) => invoke('git-ui:conflict-versions', input),
    conflictContinue: (input: GitConflictActionInput) => invoke('git-ui:conflict-continue', input),
    conflictAbort: (input: GitConflictActionInput) => invoke('git-ui:conflict-abort', input),
    aiCommitMsg: (input: GitAiCommitMsgInput) => invoke('git-ui:ai-commit-msg', input),
    dispatchAgent: (input: GitDispatchAgentInput) => invoke('git-ui:dispatch-agent', input),
    outputList: (repoDir: string) => invoke('git-ui:output-list', repoDir),
    openBackupsDir: (repoDir: string) => invoke('git-ui:open-backups-dir', repoDir),
    log: (input: GitLogRequest) => invoke('git-ui:log', input),
    commitDetail: (input: GitCommitDetailRequest) => invoke('git-ui:commit-detail', input),
    refs: (dir: string) => invoke('git-ui:refs', dir),
    branchOp: (input: GitBranchOpInput) => invoke('git-ui:branch-op', input),
    tagOp: (input: GitTagOpInput) => invoke('git-ui:tag-op', input),
    stashOp: (input: GitStashOpInput) => invoke('git-ui:stash-op', input),
    commitOp: (input: GitCommitOpInput) => invoke('git-ui:commit-op', input),
    rebasePlan: (input: GitRebasePlanRequest) => invoke('git-ui:rebase-plan', input),
    applyHunk: (input: GitApplyHunkInput) => invoke('git-ui:apply-hunk', input),
    applyLines: (input: GitApplyLinesInput) => invoke('git-ui:apply-lines', input),
    compareRefs: (input: GitCompareRefsRequest) => invoke('git-ui:compare-refs', input),
    mergePreview: (input: GitMergePreviewRequest) => invoke('git-ui:merge-preview', input),
    opLog: (repoDir: string) => invoke('git-ui:op-log', repoDir),
    opUndo: (input: GitOpUndoInput) => invoke('git-ui:op-undo', input),
    restackPlan: (input: GitRestackPlanRequest) => invoke('git-ui:restack-plan', input),
    restack: (input: GitRestackInput) => invoke('git-ui:restack', input),
    worktrees: (dir: string) => invoke('git-ui:worktrees', dir),
    worktreeOp: (input: GitWorktreeOpInput) => invoke('git-ui:worktree-op', input),
    blame: (input: GitBlameRequest) => invoke('git-ui:blame', input),
    fetchAll: (input: GitFetchAllInput) => invoke('git-ui:fetch-all', input),
    ignoreFile: (input: GitIgnoreInput) => invoke('git-ui:ignore-file', input),
    revealFile: (input: GitRevealFileInput) => invoke('git-ui:reveal-file', input),
    credentialList: () => invoke('git-ui:credential-list'),
    credentialSave: (input: GitCredentialSaveInput) => invoke('git-ui:credential-save', input),
    credentialDelete: (input: GitCredentialDeleteInput) => invoke('git-ui:credential-delete', input),
    credentialSystemLogin: (input: GitCredentialSystemLoginInput) => invoke('git-ui:credential-system-login', input),
    clearStaleLock: (input: GitClearStaleLockInput) => invoke('git-ui:clear-stale-lock', input),
    previewDeliveryHistory: (dir: string) => invoke('git-ui:preview-delivery-history', dir),
    organizeDeliveryHistory: (input: DeliveryHistoryInput) => invoke('git-ui:organize-delivery-history', input),
    restoreDeliveryArchive: (input: DeliveryRestoreInput) => invoke('git-ui:restore-delivery-archive', input),
    onOutput: (cb: (entry: GitOutputEntry) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, entry: GitOutputEntry) => cb(entry)
      ipcRenderer.on('git-ui:output', handler)
      return () => ipcRenderer.removeListener('git-ui:output', handler)
    },
    onChanged: (cb: (event: GitChangedEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, event: GitChangedEvent) => cb(event)
      ipcRenderer.on('git-ui:changed', handler)
      return () => ipcRenderer.removeListener('git-ui:changed', handler)
    },
    onFetchAllProgress: (cb: (event: GitFetchAllProgressEvent) => void) => {
      const handler = (_event: Electron.IpcRendererEvent, event: GitFetchAllProgressEvent) => cb(event)
      ipcRenderer.on('git-ui:fetch-all-progress', handler)
      return () => ipcRenderer.removeListener('git-ui:fetch-all-progress', handler)
    }
  },
  onNavigate: (cb: (view: string) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, view: string) => cb(view)
    ipcRenderer.on('app:navigate', handler)
    return () => ipcRenderer.removeListener('app:navigate', handler)
  }
}

contextBridge.exposeInMainWorld('agentdeck', api)

// Git 工作台（Git Workbench）跨进程共享契约与纯解析函数。
// 零 Node / Electron 依赖：主进程、preload、渲染层与 smoke 脚本共同消费。

export const GIT_AGENT_ID = 'ag_git'

export function isGitAgent(agent: { id: string }): boolean {
  return agent.id === GIT_AGENT_ID
}

/** Git UI 统一错误码（主进程全部 fail-closed 返回，绝不抛未处理 reject） */
export type GitUiErrorCode =
  | 'bad-request'
  | 'dir-not-allowed'
  | 'not-a-repo'
  | 'readonly-managed'
  | 'locked-by-task'
  | 'stale-ref'
  | 'conflict'
  | 'dirty-worktree'
  | 'auth-required'
  | 'no-git-identity'
  | 'amend-blocked'
  | 'cancelled'
  | 'timeout'
  | 'git-failed'
  | 'ai-failed'
  | 'not-found'
  | 'unsupported'

export type GitUiResult<T> =
  | { ok: true; data: T; outputId?: string }
  | {
    ok: false
    code: GitUiErrorCode
    error: string
    outputId?: string
    conflictFiles?: string[]
    conflictKind?: GitConflictKind
    /** 待写入内容里仍有冲突标记（标记已解决、提交、继续时返回），用户确认后可带 allowConflictMarkers 重试 */
    markerFiles?: GitConflictMarker[]
    /** 变基当前提交已无改动，需用户确认后带 skipEmpty 重试 */
    emptyStep?: { sha: string; subject: string }
    /** 硬重置会覆盖的未跟踪文件，需用户确认后带 allowOverwriteUntracked 重试 */
    overwriteFiles?: string[]
    authRequired?: boolean
    authHost?: string
    authHint?: GitAuthFailureHint
    authProviderHint?: GitCredentialProvider
    cancelled?: boolean
    backupPath?: string
    /** 写操作在执行期间被超时或取消强杀中断（可能遗留 .git/index.lock 或半写入文件） */
    interruptedWrite?: boolean
    /** 锁重试期间检测到陈旧 .git/index.lock 并提前结束退避 */
    staleLockDetected?: boolean
    /** 拉取/检出被未跟踪或已跟踪文件覆盖的细粒度分类 */
    overwriteKind?: 'untracked' | 'tracked'
    /** 拉取被未跟踪文件覆盖时的只读中断残留诊断摘要 */
    interruptedPullDiagnosis?: GitInterruptedPullDiagnosis
    /** 网络同步超时或连接失败时的内网代理冲突只读诊断 */
    proxyDiagnosis?: GitProxyDiagnosis
  }

export interface GitConflictMarker {
  path: string
  /** 首个冲突标记所在行（从 1 开始） */
  line: number
}

export interface GitConflictVersionsRequest {
  dir: string
  file: string
}

export interface GitConflictVersion {
  exists: boolean
  text?: string
  binary?: boolean
  truncated?: boolean
}

export interface GitConflictVersionsData {
  file: string
  base: GitConflictVersion
  /** 索引第 2 阶段；变基时为目标分支 */
  ours: GitConflictVersion
  /** 索引第 3 阶段；变基时为正在重放的提交 */
  theirs: GitConflictVersion
  oursLabel: string
  theirsLabel: string
}

export interface GitProxyDiagnosis {
  /** 规范化后的内网/本机远端 Origin（如 http://192.168.10.20:9080） */
  remoteOrigin: string
  /** 脱敏后的命中代理地址（如 http://127.0.0.1:7892，绝不含账号密码） */
  proxyUrl: string
  /** 命中代理来源：git-config（http.proxy / https.proxy）或 env（HTTP_PROXY / HTTPS_PROXY） */
  proxySource: 'git-config' | 'env'
  /** 推荐的一键跳过代理命令 */
  bypassCommand: string
  /** 面向用户的中文诊断说明 */
  summary: string
}

export interface GitIndexLockInfo {
  path: string
  size: number
  ageMs: number
  /** true = 锁文件已陈旧（>= 10s）且未检测到活跃占用句柄与本仓活跃 git 写进程；无法确认一律 false */
  likelyStale: boolean
}

export interface GitClearStaleLockInput {
  dir: string
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitClearStaleLockData {
  cleared: boolean
  path: string
  ageMs: number
  size: number
  summary: string
}

export interface GitInterruptedPullDiagnosis {
  /** 报错列出的冲突未跟踪文件总数 */
  totalConflictFiles: number
  /** 与远端 @{upstream} tree 内容 SHA 完全一致的文件数（疑似上次拉取中断残留） */
  matchingRemoteCount: number
  /** 与远端内容不一致（含本地改动或 0 字节残缺文件）的文件数 */
  differentCount: number
  /** 其中 0 字节空文件数（常见于写盘强杀半成品） */
  emptyFileCount: number
  /** 无法在远端 tree 或本地定位比对的文件数 */
  unmatchedCount: number
  /** 是否满足纯 fast-forward 未分叉前置（HEAD 是 @{upstream} 严格祖先） */
  fastForwardEligible: boolean
  /** 是否确认 0 个非空本地差异且存在远端一致残留（仅作只读建议参考，绝不自动覆盖） */
  safeToResetHint: boolean
  /** 面向用户的一句话中文只读诊断摘要 */
  summary: string
  /** 存在本地差异的文件样本（最多 20 条） */
  differentFiles?: string[]
}

/** 目录所有权三态（由主进程按 TaskStore 与 worktree 元数据实时判定） */
export type GitDirOwnership = 'writable-main' | 'readonly-managed' | 'locked-by-task' | 'not-a-repo'

export type GitConflictKind = 'merge' | 'rebase' | 'cherry-pick' | 'revert'

export type GitFileStatusCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'U' | '?'

export interface GitActiveTaskBadge {
  taskId: string
  issueId?: string
  issueIdentifier?: string
  title: string
  status: string
  gitOperation?: boolean
}

export interface GitStatusEntry {
  path: string
  origPath?: string
  /** 暂存区（Index）状态码 */
  staged?: GitFileStatusCode
  /** 工作区（Working Tree）状态码 */
  unstaged?: GitFileStatusCode
  untracked?: boolean
  conflicted?: boolean
  /** 原始 XY 双字符冲突码（如 UU / AA / DU / UD） */
  conflictCode?: string
  /** 可选行级变更统计（大仓超阈值时省略） */
  additions?: number
  deletions?: number
}

export interface GitLastCommitInfo {
  hash: string
  shortHash: string
  subject: string
  author: string
  when: string
}

export interface GitBranchSummary {
  sha?: string
  name: string
  current: boolean
  upstream?: string
  /** 当前分支对应远端的规范化 Origin（protocol://host[:port]，脱敏无凭据/路径），供密码库与登录窗预填 */
  remoteOrigin?: string
  ahead: number
  behind: number
  isIntegration: boolean
  /** 若该分支正被同一仓库的其它 worktree 检出，记录其目录路径，供 UI 禁用会必败的切换/删除操作 */
  checkedOutWorktree?: string
}

export interface GitRepoSummaryItem {
  repoDir: string
  name: string
  isRepo: boolean
  branch?: string
  detached?: boolean
  ahead: number
  behind: number
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
  pendingIntegrationCount: number
  pendingIntegrationUnknown?: boolean
  activeTaskCount: number
  conflictKind?: GitConflictKind
}

export interface GitWorkbenchStatus {
  /** 当前检视目录（可能是主仓或只读托管 worktree） */
  dir: string
  /** 归属主仓库根 */
  repoDir: string
  ownership: GitDirOwnership
  readOnlyReason?: string
  activeTasks: GitActiveTaskBadge[]
  branch: string
  headSha: string
  detached: boolean
  unborn: boolean
  upstream?: string
  /** 当前分支对应远端的规范化 Origin（protocol://host[:port]，脱敏无凭据/路径），供密码库与登录窗预填 */
  remoteOrigin?: string
  ahead: number
  behind: number
  conflictKind?: GitConflictKind
  conflictFiles: string[]
  /** 不在 conflictFiles 中、但内容里仍有冲突标记的已改动文件 */
  markerFiles?: string[]
  /** 暂存区内容标识；提交时回传，用于确认提交的就是用户看到的内容 */
  stagedToken?: string
  /** 检测到仓库存在 .git/index.lock 时的只读诊断信息 */
  indexLock?: GitIndexLockInfo
  pendingMerge?: { headSha: string; message: string }
  staged: GitStatusEntry[]
  unstaged: GitStatusEntry[]
  untracked: GitStatusEntry[]
  truncated: boolean
  totalEntries: number
  branches: GitBranchSummary[]
  lastCommit?: GitLastCommitInfo
  /** 当前工作区所绑定的托管任务（仅 readonly-managed 时有值） */
  managedTask?: {
    taskId: string
    issueId?: string
    issueIdentifier?: string
    title: string
    status: string
    branch?: string
  }
}

export type GitDiffScope = 'unstaged' | 'staged' | 'untracked' | 'commit' | 'range'

export type GitCompareMode = 'three-dot' | 'two-dot'

export interface GitUiDiffRequest {
  dir: string
  file: string
  scope: GitDiffScope
  /** scope='commit' 时目标 commit SHA；scope='range' 时基线 ref/SHA */
  baseRef?: string
  /** scope='range' 时目标 ref/SHA */
  targetRef?: string
  /** scope='range' 时可选：'three-dot'（默认，共同祖先）| 'two-dot'（两端直接差异） */
  compareMode?: GitCompareMode
}

export interface GitUiDiffData {
  file: string
  scope: GitDiffScope
  additions: number
  deletions: number
  diff: string
  binary: boolean
  truncated: boolean
  empty: boolean
  note?: string
  /** 非截断 unstaged/staged diff 中各 Hunk 原始字节的 SHA-256 摘要，用于块级写入防内容漂移 */
  hunkHashes?: string[]
}

export interface GitChangedFileSummary {
  status: string
  path: string
}

/**
 * 交付内容相对目标分支的落地状态（按内容判定，不依赖提交历史）：
 * - identical：目标当前内容与交付完全一致
 * - superseded：交付的这一版曾出现在目标历史中，之后又被继续修改
 * - contained：交付新增的行全部能在目标当前内容中找到（推断，非证明）
 * - partial：只找到一部分新增行
 * - missing：目标中没有找到这份改动
 */
export type GitDeliveryFileState = 'identical' | 'superseded' | 'contained' | 'partial' | 'missing'

/**
 * 整份交付的结论：
 * - empty：任务自身没有产生改动（只含领队基线）
 * - landed：全部文件为 identical / superseded，可证明已合入
 * - likely-landed：其余文件均为 contained，需用户确认
 * - partial：部分文件已落地
 * - pending：没有任何文件落地
 * - unknown：基线缺失或读取失败，不得据此归档或清理
 */
export type GitDeliveryVerdict = 'empty' | 'landed' | 'likely-landed' | 'partial' | 'pending' | 'unknown'

export interface GitDeliveryFile {
  path: string
  status: 'A' | 'M' | 'D'
  state: GitDeliveryFileState
  /** contained / partial / missing 时的新增行命中数 */
  matchedLines?: number
  totalLines?: number
  /** 在目标分支里没找到的新增行（最多 8 行，供直接展示） */
  missingLines?: string[]
  binary?: boolean
  /** 与主工作区当前内容（含未提交改动）逐文件三方合并的预演结果；applied = 工作区已含这份改动，提交后即算合入 */
  merge?: 'clean' | 'conflict' | 'applied' | 'unknown'
  /** 主工作区中该文件有未提交改动 */
  workspaceDirty?: boolean
}

export interface GitDeliveryReport {
  verdict: GitDeliveryVerdict
  /** 队员自身改动的起点（有基线回放时为回放提交，不把领队改动算进来） */
  baseSha: string
  /** 交付快照提交；含工作树未提交内容时为临时快照，可直接用于 range diff */
  snapshotSha: string
  includesUncommitted: boolean
  files: GitDeliveryFile[]
  reason?: string
}

export interface GitApplyDeliveryInput {
  dir: string
  taskId: string
  branch?: string
  worktreePath?: string
  files: string[]
  /** merge = 三方合并，冲突处写入标记；theirs = 直接采用任务版本 */
  mode: 'merge' | 'theirs'
  expectedBaseSha: string
  expectedSnapshotSha: string
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitApplyDeliveryData {
  applied: string[]
  /** 已写入冲突标记的文件 */
  conflictFiles: string[]
  /** 未写入的文件及原因 */
  skipped: Array<{ path: string; reason: string }>
  /** 覆盖前主工作区内容的备份位置 */
  backupPath?: string
  message: string
}

export interface GitIntegrationWorktreeItem {
  /** 按内容核对的交付报告；summary 模式只带结论，files 为空数组 */
  delivery?: GitDeliveryReport
  matchesDelivery?: boolean
  kind: 'integration' | 'worktree'
  taskId: string
  issueId?: string
  issueIdentifier?: string
  taskTitle: string
  taskStatus: string
  /** 实际完成这份改动的子任务。同一任务有多份交付时用它区分 */
  worker?: { taskId: string; title: string; status: string; endedAt?: number }
  /** 发起这份交付的顶层任务，与 taskId 不同时才有 */
  rootTask?: { taskId: string; title: string }
  branch: string
  sourceSha: string
  targetBranch: string
  targetSha: string
  aheadCount: number
  worktreePath?: string
  /** 合并状态模式（fallback_dirty / fallback_conflict / merged 等） */
  mode?: string
  note?: string
  conflictFiles?: string[]
  changedFiles: GitChangedFileSummary[]
  /** 是否需要用户手动点击合入主分支 */
  needsMerge: boolean
  preflight?: 'clean' | 'conflict' | 'identical' | 'equivalent' | 'merged' | 'unknown'
  preflightConflicts?: string[]
  mergeBaseSha?: string
  preflightReason?: string
  worktreeDirty?: boolean
  /** 状态分层归档标记：true 表示已同步/已弃用/孤立历史项，应在主待合入队列中折叠收起 */
  archived?: boolean
  archiveReason?: 'equivalent' | 'merged' | 'dismissed' | 'orphan'
  readOnly: true
}

/** 判定集成分支/工作树条目是否应归档折叠 */
export function isArchivedIntegrationItem(item: Pick<GitIntegrationWorktreeItem, 'archived' | 'mode' | 'preflight'>): boolean {
  if (item.archived !== undefined) return item.archived
  return item.mode === 'dismissed' || item.preflight === 'equivalent' || item.preflight === 'merged'
}

export interface GitDismissIntegrationInput {
  dir: string
  taskId?: string
  branch?: string
  worktreePath?: string
  cleanup?: boolean
  note?: string
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitDismissIntegrationData {
  taskId?: string
  branch?: string
  updatedTaskIds: string[]
  removedWorktree?: boolean
  deletedBranch?: boolean
  warnings?: string[]
  message: string
}

export interface GitIntegrationsData {
  repoDir: string
  summaryOnly?: true
  currentBranch: string
  currentHeadSha: string
  mainDirty: boolean
  items: GitIntegrationWorktreeItem[]
}

export interface GitMergeIntegrationInput {
  taskId: string
  expectedSourceBranch?: string
  expectedTargetBranch?: string
  conflictAgentId?: string
  expectedSourceSha: string
  expectedTargetSha: string
  /** 默认 abort-on-conflict（保持主线干净）；keep-conflict-for-agent 保留冲突态交给 Agent 解决 */
  strategy?: 'abort-on-conflict' | 'keep-conflict-for-agent'
}

export interface GitMergeIntegrationData {
  taskId: string
  mergedCount: number
  targetBranch: string
  headSha?: string
  conflict?: boolean
  conflictFiles?: string[]
  dirty?: boolean
  keptConflictForAgent?: boolean
  dispatchedTaskId?: string
  dispatchedTaskTitle?: string
  dispatchError?: string
  message: string
}

export interface GitStageInput {
  dir: string
  files: string[]
  /** 标记冲突已解决时传 true：内容仍有冲突标记则拒绝，除非 allowConflictMarkers */
  resolving?: boolean
  allowConflictMarkers?: boolean
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitStageData {
  affected: number
}

export interface GitDiscardInput {
  dir: string
  files: string[]
  includeUntracked?: boolean
  /** 为 true 时同时丢弃已暂存与工作区改动（git restore --staged --worktree；新暂存未入 HEAD 文件移出暂存并移入回收站） */
  includeStaged?: boolean
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitDiscardData {
  restoredCount: number
  trashedCount?: number
  backupPath?: string
}

export interface GitCommitInput {
  dir: string
  message: string
  amend?: boolean
  expectedMergeHeadSha?: string
  expectedStagedToken?: string
  allowConflictMarkers?: boolean
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitCommitData {
  sha: string
  shortSha: string
  branch: string
  summary: string
}

export type GitPullMode = 'ff-only' | 'merge' | 'manual-merge' | 'rebase'

/** 凭据认证方式：pat = 个人访问令牌（2FA 推荐）；password = 账号密码；system = 交给系统凭据管理器 (GCM / 浏览器 2FA/OAuth) 托管 */
export type GitCredentialMode = 'pat' | 'password' | 'system'

/** 远端 Git 托管平台提示（用于 PAT 快捷创建链接、默认用户名补全与系统 GCM provider 提示） */
export type GitCredentialProvider = 'gitlab' | 'github' | 'gitea' | 'gitee' | 'bitbucket' | 'azure' | 'generic'

/** 认证失败细粒度诊断原因（主进程结构化识别，供前端直出 2FA / PAT / GCM 引导） */
export type GitAuthFailureHint =
  | 'two-factor-required'
  | 'token-scope'
  | 'gcm-oauth-unconfigured'
  | 'gcm-unavailable'
  | 'interactive-cancelled'
  | 'invalid-credentials'

export interface GitSyncEphemeralCredential {
  username: string
  secret: string
  mode?: 'pat' | 'password'
  provider?: GitCredentialProvider
}

export interface GitSyncInput {
  previewPush?: boolean
  pushToken?: string
  dir: string
  op: 'fetch' | 'pull' | 'push'
  pullMode?: GitPullMode
  setUpstream?: boolean
  opId?: string
  expectedHeadSha?: string
  expectedBranch?: string
  /** 允许弹出 OS Git Credential Manager / 浏览器 OAuth (2FA) 登录窗 */
  allowInteractiveAuth?: boolean
  /** 配合 allowInteractiveAuth=true：先清除系统 GCM 中该 host 的旧缓存，强制重新交互登录（切换账号/2FA 过期） */
  resetSystemCredential?: boolean
  /** 配合 allowInteractiveAuth=true：可选平台提示（如企业自建 GitLab 传 'gitlab' 唤醒 GCM GitLab 协议） */
  authProviderHint?: GitCredentialProvider
  /** 仅本次同步使用的凭据（绝不进日志；配合 saveCredentialOnSuccess=true 时仅认证成功后才加密落盘） */
  ephemeralCredential?: GitSyncEphemeralCredential
  /** 为 true 时：仅本次同步认证真正成功后才把 ephemeralCredential 加密写入密码库（失败不污染密码库） */
  saveCredentialOnSuccess?: boolean
}

export interface GitSyncData {
  mergePending?: boolean
  canAutoPull?: boolean
  pushToken?: string
  pushTargetKey?: string
  pushWorkerKey?: string
  op: 'fetch' | 'pull' | 'push'
  summary: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
  /** 本次同步认证成功后是否顺带把凭据加密写入了密码库 */
  credentialSaved?: boolean
  /** 本次交互式系统登录成功后是否已将该服务器切换为系统凭据管理器托管 */
  systemCredentialAdopted?: boolean
}

export interface GitConflictResolveSideInput {
  dir: string
  file: string
  side: 'ours' | 'theirs'
  markResolved?: boolean
}

export interface GitConflictActionInput {
  dir: string
  kind: GitConflictKind
  allowConflictMarkers?: boolean
  skipEmpty?: boolean
}

export interface GitConflictActionData {
  kind: GitConflictKind
  completed: boolean
  message: string
}

export interface GitAiCommitMsgInput {
  dir: string
  agentId?: string
  hint?: string
  opId?: string
}

export interface GitAiCommitMsgData {
  message: string
  via: 'preset-http' | 'backend-cli'
  durationMs: number
  usedFallbackUnstaged?: boolean
  agentName: string
}

export type GitDispatchAgentAction =
  | 'resolve-conflict'
  | 'review-changes'
  | 'explain-commit'
  | 'split-commits'
  | 'summarize-compare'
  | 'integrate-delivery'

export interface GitDispatchAgentInput {
  dir: string
  action: GitDispatchAgentAction
  agentId?: string
  /** 可选额外说明 */
  note?: string
  /** 选中文件清单或冲突文件清单 */
  files?: string[]
  /** 冲突类型或目标提交 SHA */
  conflictKind?: GitConflictKind
  sourceBranch?: string
  targetBranch?: string
  commitSha?: string
  /** action='summarize-compare' 时的对比模式 */
  compareMode?: GitCompareMode
  /** 关联的原任务 ID（例如解集成分支冲突时） */
  relatedTaskId?: string
  /** action='integrate-delivery' 时必填：交付基线与快照提交 */
  deliveryBaseSha?: string
  deliverySnapshotSha?: string
}

export interface GitDispatchAgentData {
  taskId: string
  issueId?: string
  title: string
}

export type GitOpProgressPhase = 'fetch' | 'checkout' | 'merge' | 'rebase' | 'push' | 'other'

export interface GitOpProgress {
  phase: GitOpProgressPhase
  /** 人类可读的阶段/百分比/速率摘要 */
  label: string
  /** 0..100，若该阶段无百分比则省略 */
  percent?: number
  /** 是否允许常规取消（false 表示处于本地写工作区/写 index 阶段） */
  cancellable: boolean
  /** 粗粒度阶段：network = 网络传输期，writing = 本地写盘期 */
  stage?: 'network' | 'writing'
}

export interface GitOutputEntry {
  id: string
  repoDir: string
  ts: number
  cmd: string
  durationMs: number
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  cancelled?: boolean
  backupPath?: string
  /** 关联的前端活跃操作编号（用于向后兼容旧 preload 透传实时阶段与进度） */
  opId?: string
  /** 当前运行阶段与进度（仅带进度监测或分阶段同步的命令产出） */
  progress?: GitOpProgress
}

export interface GitChangedEvent {
  repoDir: string
  reason: string
  ts: number
}

export interface GitOpenTarget {
  dir: string
  mode?: 'log' | 'working-tree' | 'integrations'
  focusTaskId?: string
  focusBranch?: string
  focusFile?: string
}

/* ============================================================
   阶段 2 增量契约（Log Graph / Refs / Stash / Hunk / Ignore / Reveal）
   ============================================================ */

export type GitCommitRefKind = 'head' | 'branch' | 'remote' | 'tag' | 'integration'

export interface GitCommitRef {
  name: string
  kind: GitCommitRefKind
  isHead?: boolean
}

export interface GitLogCommit {
  hash: string
  shortHash: string
  parents: string[]
  subject: string
  author: string
  authorEmail: string
  authorDate: string
  refs: GitCommitRef[]
  /** 单文件演进历史（path + --follow）中该提交下文件当时的路径 */
  filePath?: string
  /** 若该提交发生了重命名/复制，记录变更前的旧路径 */
  fileOrigPath?: string
  /** 单文件历史中该提交对该文件的变更状态码（A / M / D / R / C） */
  fileStatus?: string
}

export interface GitLogRequest {
  dir: string
  /** 默认 200，上限 500 */
  limit?: number
  /** 分页偏移量，默认 0 */
  skip?: number
  /** 'all' = 全部分支/标签；'primary' = 本地与远端分支，不含 agentdeck/* 和仅由标签保留的历史；'current' = 仅当前分支；或指定具体 ref 名 */
  scope?: 'all' | 'primary' | 'current' | string
  /** 首屏返回的提交 tip SHA 快照，用于翻页期间固定拓扑序列不漂移 */
  snapshotTips?: string[]
  /** 按提交信息 / Hash / 作者 / Ref 关键词筛选 */
  query?: string
  author?: string
  path?: string
  /** 配合 path 使用：是否启用 --follow 追踪文件重命名历史（传入 path 时默认 true） */
  follow?: boolean
}

export interface GitLogData {
  commits: GitLogCommit[]
  hasMore: boolean
  nextSkip: number
  headSha: string
  /** 本次查询固定的引用 tip SHA 快照（后续翻页透传防漏项/错位） */
  snapshotTips?: string[]
}

export interface GitCommitDetailRequest {
  dir: string
  commitSha: string
}

export interface GitCommitFileChange {
  status: string
  path: string
  origPath?: string
  additions: number
  deletions: number
  binary?: boolean
}

export interface GitCommitDetail extends GitLogCommit {
  body: string
  committer: string
  committerDate: string
  files: GitCommitFileChange[]
  truncatedFiles?: boolean
}

export interface GitRemoteBranchSummary {
  name: string
  remote: string
  shortName: string
  sha: string
}

export interface GitTagSummary {
  name: string
  sha: string
  shortSha: string
  date?: string
  message?: string
}

export interface GitStashEntry {
  index: number
  ref: string
  message: string
  branch?: string
  date?: string
  sha: string
}

export interface GitRefsData {
  localBranches: GitBranchSummary[]
  remoteBranches: GitRemoteBranchSummary[]
  tags: GitTagSummary[]
  stashes: GitStashEntry[]
}

export type GitBranchOpInput =
  | { dir: string; op: 'create'; name: string; startPoint?: string; checkout?: boolean; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'checkout'; name: string; createLocal?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'rename'; name: string; newName: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'delete'; name: string; force?: boolean; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'merge'; name: string; refKind?: 'local' | 'remote'; noFf?: boolean; ffOnly?: boolean; expectedSourceSha?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'rebase'; name: string; refKind?: 'local' | 'remote'; expectedHeadSha?: string; expectedBranch?: string }

export interface GitBranchOpData {
  op: GitBranchOpInput['op']
  branch: string
  summary: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
}

export type GitTagOpInput =
  | { dir: string; op: 'create'; name: string; target?: string; message?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'delete'; name: string; expectedHeadSha?: string; expectedBranch?: string }

export interface GitTagOpData {
  op: GitTagOpInput['op']
  name: string
  summary: string
}

export type GitStashOpInput =
  | { dir: string; op: 'save'; message?: string; includeUntracked?: boolean; files?: string[]; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'apply'; ref: string; expectedSha?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'pop'; ref: string; expectedSha?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'drop'; ref: string; expectedSha?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'show-diff'; ref: string; expectedSha?: string }

export interface GitStashOpData {
  op: GitStashOpInput['op']
  summary: string
  ref?: string
  diff?: GitUiDiffData
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
}

export type GitCommitOpInput =
  | { dir: string; op: 'checkout'; commitSha: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'checkout-file'; commitSha: string; file: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'cherry-pick'; commitSha: string; mainline?: number; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'revert'; commitSha: string; mainline?: number; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'reset'; commitSha: string; resetMode: 'soft' | 'mixed' | 'hard'; allowOverwriteUntracked?: boolean; expectedHeadSha?: string; expectedBranch?: string }

export interface GitCommitOpData {
  op: GitCommitOpInput['op']
  summary: string
  headSha?: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
}

export type GitHunkAction = 'stage' | 'unstage' | 'discard'

export interface GitApplyHunkInput {
  dir: string
  file: string
  scope: 'unstaged' | 'staged'
  action: GitHunkAction
  hunkIndex: number
  expectedHunkHeader?: string
  expectedHunkHash?: string
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitApplyHunkData {
  file: string
  action: GitHunkAction
  hunkIndex: number
}

/* ============================================================
   阶段 3 增量契约（行级暂存 / 双 Ref 对比 / 轻量 Blame / 批量 Fetch）
   ============================================================ */

export interface GitApplyLinesInput {
  dir: string
  file: string
  scope: 'unstaged' | 'staged'
  action: GitHunkAction
  hunkIndex: number
  /** Hunk 体内 0-based 变更行索引（不含 @@ 头与 \ No newline 行） */
  lineIndices: number[]
  expectedHunkHeader?: string
  expectedHunkHash: string
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitApplyLinesData {
  file: string
  action: GitHunkAction
  hunkIndex: number
  appliedLines: number
}

export interface GitCompareRefsRequest {
  dir: string
  baseRef: string
  targetRef: string
  /** 'three-dot' (base...target 共同祖先，默认) | 'two-dot' (base..target 直接对比) */
  mode?: GitCompareMode
}

export interface GitCompareRefsData {
  baseRef: string
  targetRef: string
  baseSha: string
  targetSha: string
  mergeBaseSha?: string
  mode: GitCompareMode
  effectiveMode: GitCompareMode
  aheadCount: number
  behindCount: number
  totalAdditions: number
  totalDeletions: number
  files: GitCommitFileChange[]
  truncatedFiles?: boolean
  note?: string
}

export interface GitBlameRequest {
  dir: string
  file: string
  /** 可选：指定提交 SHA / Ref；省略则追溯当前工作区（包含未提交行） */
  ref?: string
  /** 忽略空白差异 (-w) */
  ignoreWhitespace?: boolean
  /** 最大返回行数（默认 2000，上限 5000） */
  maxLines?: number
}

export interface GitBlameLine {
  commitSha: string
  shortHash: string
  author: string
  authorEmail?: string
  authorTime: number
  summary: string
  origLine: number
  line: number
  content: string
  filename?: string
  uncommitted?: boolean
}

export interface GitBlameData {
  file: string
  ref?: string
  ignoreWhitespace: boolean
  binary: boolean
  truncated: boolean
  totalLines: number
  lines: GitBlameLine[]
  note?: string
}

export interface GitFetchAllInput {
  dirs: string[]
  /** 并发上限（默认 3，范围 1..5） */
  concurrency?: number
  opId?: string
}

export interface GitFetchAllItemResult {
  repoDir: string
  name: string
  ok: boolean
  code?: GitUiErrorCode
  summary?: string
  error?: string
  authRequired?: boolean
  authHost?: string
  cancelled?: boolean
  durationMs: number
  repo?: GitRepoSummaryItem
}

export interface GitFetchAllData {
  total: number
  succeeded: number
  failed: number
  cancelled: number
  results: GitFetchAllItemResult[]
}

export interface GitFetchAllProgressEvent {
  opId: string
  repoDir: string
  name: string
  phase: 'started' | 'done'
  completed: number
  total: number
  result?: GitFetchAllItemResult
}

export interface GitIgnoreInput {
  dir: string
  patterns: string[]
}

export interface GitIgnoreData {
  added: string[]
  skipped: string[]
}

export interface GitRevealFileInput {
  dir: string
  file: string
  /** false（默认）在资源管理器中定位；true 用系统默认应用打开该文件（拦截可执行脚本/程序） */
  open?: boolean
}

export interface GitRevealFileData {
  path: string
}

export interface GitCredentialEntry {
  id: string
  /** 规范化后的远端 Origin（protocol://host[:port]，不含账号密码与仓库路径） */
  host: string
  /** mode='system' 时可为空字符串或展示探测到的系统登录账号 */
  username: string
  /** 凭据类型（兼容旧记录缺省视为 'password'） */
  mode?: GitCredentialMode
  /** 可选平台提示（如企业自建 GitLab 记住为 'gitlab'） */
  provider?: GitCredentialProvider
  updatedAt: number
}

export interface GitCredentialListData {
  entries: GitCredentialEntry[]
  encryptionAvailable: boolean
  /** 探测本机 Git 是否配置了系统凭据管理器（credential.helper） */
  systemHelperAvailable?: boolean
  systemHelperName?: string
}

export interface GitCredentialSaveInput {
  /** 支持输入 Origin 或完整 http(s) 仓库地址，主进程统一规范化为 protocol://host[:port] */
  host: string
  /** mode='pat' 时可留空按平台自动补全（如 GitLab -> oauth2）；mode='system' 时可选 */
  username?: string
  /** mode='system' 时不传；mode='pat'|'password' 时必填 */
  secret?: string
  mode?: GitCredentialMode
  provider?: GitCredentialProvider
}

export interface GitCredentialDeleteInput {
  id: string
}

export interface GitCredentialSystemLoginInput {
  /** 支持 Origin 或完整 http(s) 仓库 URL */
  host: string
  /** 可选当前仓库目录：若仓库远端与 host 匹配，用只读 ls-remote 联调验证并由 Git 自动落盘到系统 GCM */
  dir?: string
  /** 可选平台提示（如企业自建 GitLab 传 'gitlab'） */
  provider?: GitCredentialProvider
  /** 是否先执行 git credential reject 清除系统旧缓存后再触发全新 2FA/OAuth 交互登录 */
  resetExisting?: boolean
  opId?: string
}

export interface GitCredentialSystemLoginData {
  entry: GitCredentialEntry
  verified: boolean
  summary: string
}

/** 将 HTTP(S) Git 远端地址规范化为 protocol://host[:port]（剥离内嵌凭据、路径与查询串；非法地址返回 null） */
export function normalizeGitCredentialHost(raw: string): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname) return null
    const defaultPort = parsed.protocol === 'https:' ? '443' : '80'
    const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}`
  } catch {
    return null
  }
}

/** 按主机名或远端报错特征识别 Git 托管平台（兼容 gitlab.com 与企业自建 GitLab 等） */
export function detectGitCredentialProvider(hostOrUrl: string, errorText = ''): GitCredentialProvider {
  const normalized = normalizeGitCredentialHost(hostOrUrl)
  if (normalized) {
    try {
      const host = new URL(normalized).hostname.toLowerCase()
      if (host === 'gitlab.com' || host.endsWith('.gitlab.com') || host.includes('gitlab')) return 'gitlab'
      if (host === 'github.com' || host.endsWith('.github.com') || host.includes('github')) return 'github'
      if (host === 'gitee.com' || host.endsWith('.gitee.com')) return 'gitee'
      if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org') || host.includes('bitbucket')) return 'bitbucket'
      if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) return 'azure'
      if (host.includes('gitea') || host.includes('forgejo') || host.includes('gogs')) return 'gitea'
    } catch {}
  }
  if (errorText) {
    if (/aka\.ms\/gcm\/gitlab|http basic:\s*access denied|\bread_repository\b|\bwrite_repository\b|\bgitlab\b/i.test(errorText)) return 'gitlab'
    if (/\bgithub\b|x-access-token|support for password authentication was removed/i.test(errorText)) return 'github'
    if (/\bgitea\b|\bforgejo\b/i.test(errorText)) return 'gitea'
    if (/\bgitee\b/i.test(errorText)) return 'gitee'
    if (/\bbitbucket\b|app password/i.test(errorText)) return 'bitbucket'
    if (/\bazure\b|dev\.azure\.com/i.test(errorText)) return 'azure'
  }
  return 'generic'
}

/** 各平台使用个人访问令牌 (PAT) 时的推荐默认 HTTP Basic 用户名（空字符串表示平台要求填写账号/邮箱） */
export function defaultGitPatUsername(provider: GitCredentialProvider): string {
  switch (provider) {
    case 'gitlab': return 'oauth2'
    case 'github': return 'x-access-token'
    case 'gitea': return 'token'
    case 'azure': return 'azure'
    case 'gitee':
    case 'bitbucket': return ''
    default: return 'oauth2'
  }
}

/** 构造各平台创建个人访问令牌 (PAT) 的浏览器直达地址（严格校验 http(s) origin，非法返回 null） */
export function buildGitPatCreateUrl(origin: string, provider: GitCredentialProvider): string | null {
  const normalized = normalizeGitCredentialHost(origin)
  if (!normalized) return null
  switch (provider) {
    case 'gitlab':
      return `${normalized}/-/user_settings/personal_access_tokens?name=AgentDeck&scopes=read_repository,write_repository`
    case 'github':
      return `${normalized}/settings/tokens/new?description=AgentDeck&scopes=repo`
    case 'gitea':
      return `${normalized}/user/settings/applications`
    case 'gitee':
      return `${normalized}/profile/personal_access_tokens/new`
    case 'bitbucket':
      return `${normalized}/account/settings/app-passwords/`
    case 'azure':
      return `${normalized}/_usersSettings/tokens`
    default:
      return null
  }
}

/** 轻量判断输入秘钥是否具备常见个人访问令牌前缀（绝不泄露明文，仅用于自动归类 mode='pat'） */
export function looksLikeGitPat(secret: string): boolean {
  if (typeof secret !== 'string') return false
  const trimmed = secret.trim()
  return /^(?:glpat-|gloas-|gldt-|glrt-|ghp_|github_pat_|gho_|ghu_|ghs_|ATBB)/i.test(trimmed)
}

/** 从 Git / GCM 脱敏输出中判定是否属于认证失败，并提取 2FA / PAT / GCM 细粒度诊断提示 */
export function classifyGitAuthFailure(text: string): {
  authRequired: boolean
  hint?: GitAuthFailureHint
  providerHint?: GitCredentialProvider
} {
  if (!text) return { authRequired: false }
  const provider = detectGitCredentialProvider('', text)
  const providerHint = provider !== 'generic' ? provider : undefined

  if (/missing oauth configuration|oauth[^\r\n]*not configured|aka\.ms\/gcm\/gitlab/i.test(text)) {
    return { authRequired: true, hint: 'gcm-oauth-unconfigured', providerHint: providerHint ?? 'gitlab' }
  }
  if (/user cancell?ed|cancell?ed by user|dialog[^\r\n]*cancell?ed|authentication[^\r\n]*cancell?ed/i.test(text)) {
    return { authRequired: true, hint: 'interactive-cancelled', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /\b(?:2fa|two[- ]factor|multi[- ]factor|mfa|second[- ]factor)\b|must use a personal access token|required to use a token instead of a password|password authentication (?:was removed|is not supported|has been disabled)|token instead of a password|app password|http basic:\s*access denied[^\r\n]*(?:token|password|2fa|two[- ]factor)|\b(?:saml|sso)\b[^\r\n]*(?:enforc|authoriz|token|sign[- ]in|login|auth)/i.test(text)
  ) {
    return { authRequired: true, hint: 'two-factor-required', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /improperly scoped|insufficient scope|token[^\r\n]*(?:expired|revoked)|(?:expired|revoked)[^\r\n]*token|\b(?:read_repository|write_repository)\b/i.test(text)
  ) {
    return { authRequired: true, hint: 'token-scope', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /cannot prompt because user interactivity has been disabled|interactive authentication is disabled|credential[- ]manager[^\r\n]*(?:not found|not a git command)|not a git command[^\r\n]*credential[- ]manager/i.test(text)
  ) {
    return { authRequired: true, hint: 'gcm-unavailable', ...(providerHint ? { providerHint } : {}) }
  }
  if (
    /authentication failed|authorization failed|access denied|permission denied \(publickey|could not read (?:username|password)|terminal prompts? disabled|(?:http|status|error|returned error)[^\r\n]*\b(?:401|403)\b|invalid (?:username|password|credentials|token)|repository not found.*authentication|logon failed|http basic:\s*access denied/i.test(text)
  ) {
    return { authRequired: true, hint: 'invalid-credentials', ...(providerHint ? { providerHint } : {}) }
  }
  return { authRequired: false }
}

export interface GitUiBridge {
  repos: (recentDirs: string[]) => Promise<GitUiResult<GitRepoSummaryItem[]>>
  status: (dir: string) => Promise<GitUiResult<GitWorkbenchStatus>>
  diff: (input: GitUiDiffRequest) => Promise<GitUiResult<GitUiDiffData>>
  integrations: (repoDir: string, mode?: 'summary') => Promise<GitUiResult<GitIntegrationsData>>
  mergeIntegration: (input: GitMergeIntegrationInput) => Promise<GitUiResult<GitMergeIntegrationData>>
  dismissIntegration?: (input: GitDismissIntegrationInput) => Promise<GitUiResult<GitDismissIntegrationData>>
  applyDelivery?: (input: GitApplyDeliveryInput) => Promise<GitUiResult<GitApplyDeliveryData>>
  stage: (input: GitStageInput) => Promise<GitUiResult<GitStageData>>
  unstage: (input: GitStageInput) => Promise<GitUiResult<GitStageData>>
  discard: (input: GitDiscardInput) => Promise<GitUiResult<GitDiscardData>>
  commit: (input: GitCommitInput) => Promise<GitUiResult<GitCommitData>>
  sync: (input: GitSyncInput) => Promise<GitUiResult<GitSyncData>>
  cancelOp: (opId: string) => Promise<{ ok: boolean }>
  conflictResolveSide: (input: GitConflictResolveSideInput) => Promise<GitUiResult<{ file: string; side: 'ours' | 'theirs'; staged: boolean; backupPath?: string }>>
  conflictVersions?: (input: GitConflictVersionsRequest) => Promise<GitUiResult<GitConflictVersionsData>>
  conflictContinue: (input: GitConflictActionInput) => Promise<GitUiResult<GitConflictActionData>>
  conflictAbort: (input: GitConflictActionInput) => Promise<GitUiResult<GitConflictActionData>>
  aiCommitMsg: (input: GitAiCommitMsgInput) => Promise<GitUiResult<GitAiCommitMsgData>>
  dispatchAgent: (input: GitDispatchAgentInput) => Promise<GitUiResult<GitDispatchAgentData>>
  outputList: (repoDir: string) => Promise<GitUiResult<GitOutputEntry[]>>
  openBackupsDir: (repoDir: string) => Promise<GitUiResult<{ dir: string }>>
  log: (input: GitLogRequest) => Promise<GitUiResult<GitLogData>>
  commitDetail: (input: GitCommitDetailRequest) => Promise<GitUiResult<GitCommitDetail>>
  refs: (dir: string) => Promise<GitUiResult<GitRefsData>>
  branchOp: (input: GitBranchOpInput) => Promise<GitUiResult<GitBranchOpData>>
  tagOp: (input: GitTagOpInput) => Promise<GitUiResult<GitTagOpData>>
  stashOp: (input: GitStashOpInput) => Promise<GitUiResult<GitStashOpData>>
  commitOp: (input: GitCommitOpInput) => Promise<GitUiResult<GitCommitOpData>>
  applyHunk: (input: GitApplyHunkInput) => Promise<GitUiResult<GitApplyHunkData>>
  applyLines?: (input: GitApplyLinesInput) => Promise<GitUiResult<GitApplyLinesData>>
  compareRefs?: (input: GitCompareRefsRequest) => Promise<GitUiResult<GitCompareRefsData>>
  blame?: (input: GitBlameRequest) => Promise<GitUiResult<GitBlameData>>
  fetchAll?: (input: GitFetchAllInput) => Promise<GitUiResult<GitFetchAllData>>
  ignoreFile: (input: GitIgnoreInput) => Promise<GitUiResult<GitIgnoreData>>
  revealFile: (input: GitRevealFileInput) => Promise<GitUiResult<GitRevealFileData>>
  credentialList?: () => Promise<GitUiResult<GitCredentialListData>>
  credentialSave?: (input: GitCredentialSaveInput) => Promise<GitUiResult<GitCredentialEntry>>
  credentialDelete?: (input: GitCredentialDeleteInput) => Promise<GitUiResult<{ deleted: boolean }>>
  credentialSystemLogin?: (input: GitCredentialSystemLoginInput) => Promise<GitUiResult<GitCredentialSystemLoginData>>
  clearStaleLock?: (input: GitClearStaleLockInput) => Promise<GitUiResult<GitClearStaleLockData>>
  onOutput: (cb: (entry: GitOutputEntry) => void) => () => void
  onChanged: (cb: (event: GitChangedEvent) => void) => () => void
  onFetchAllProgress?: (cb: (event: GitFetchAllProgressEvent) => void) => () => void
}

/* ============================================================
   纯解析函数（主进程、渲染层、smoke 共用）
   ============================================================ */

const SYSTEM_EXCLUDED_PREFIXES = ['.agentdeck-worktrees', '.agentdeck-reports'] as const

function isSystemArtifactPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/\/+$/, '')
  return SYSTEM_EXCLUDED_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`))
}

function toStatusCode(ch: string): GitFileStatusCode | undefined {
  if (ch === 'M' || ch === 'A' || ch === 'D' || ch === 'R' || ch === 'C' || ch === 'U') return ch
  if (ch === 'T') return 'M'
  return undefined
}

export interface ParsedPorcelainV2 {
  headSha: string
  branch: string
  detached: boolean
  unborn: boolean
  upstream?: string
  /** 当前分支对应远端的规范化 Origin（protocol://host[:port]，脱敏无凭据/路径），供密码库与登录窗预填 */
  remoteOrigin?: string
  ahead: number
  behind: number
  staged: GitStatusEntry[]
  unstaged: GitStatusEntry[]
  untracked: GitStatusEntry[]
  conflictFiles: string[]
  truncated: boolean
  totalEntries: number
}

/**
 * 解析 `git status --porcelain=v2 --branch -z --untracked-files=normal` 原始输出。
 * - 完整处理中文/空格路径（-z 不做八进制转义）；
 * - 正确消费 `2`（重命名/复制）记录紧随其后的 NUL 分隔 `origPath`；
 * - 自动过滤 `.agentdeck-worktrees/` 与 `.agentdeck-reports/` 运行态目录；
 * - 超出 maxEntries 时截断列表并保留精确 totalEntries 计数。
 */
export function parsePorcelainV2Z(raw: string, maxEntries = 2000): ParsedPorcelainV2 {
  const tokens = raw.split('\0')
  let headSha = ''
  let branch = ''
  let detached = false
  let unborn = false
  let upstream: string | undefined
  let ahead = 0
  let behind = 0

  const staged: GitStatusEntry[] = []
  const unstaged: GitStatusEntry[] = []
  const untracked: GitStatusEntry[] = []
  const conflictFiles: string[] = []
  let totalEntries = 0
  let truncated = false

  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i]
    if (!rec) continue

    if (rec.startsWith('# ')) {
      if (rec.startsWith('# branch.oid ')) {
        const oid = rec.slice('# branch.oid '.length).trim()
        if (oid === '(initial)') { unborn = true; headSha = '' }
        else headSha = oid
      } else if (rec.startsWith('# branch.head ')) {
        const head = rec.slice('# branch.head '.length).trim()
        if (head === '(detached)') { detached = true; branch = '' }
        else branch = head
      } else if (rec.startsWith('# branch.upstream ')) {
        upstream = rec.slice('# branch.upstream '.length).trim() || undefined
      } else if (rec.startsWith('# branch.ab ')) {
        const match = /\+(\d+)\s+-(\d+)/.exec(rec)
        if (match) {
          ahead = Number(match[1]) || 0
          behind = Number(match[2]) || 0
        }
      }
      continue
    }

    const kind = rec[0]
    if (kind === '?') {
      const filePath = rec.slice(2)
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      untracked.push({ path: filePath, untracked: true, unstaged: '?' })
      continue
    }

    if (kind === '1') {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = splitFields(rec, 8)
      if (parts.length < 9) continue
      const xy = parts[1]
      const filePath = parts[8]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      const x = toStatusCode(xy[0] ?? '.')
      const y = toStatusCode(xy[1] ?? '.')
      if (x) staged.push({ path: filePath, staged: x, ...(y ? { unstaged: y } : {}) })
      if (y) unstaged.push({ path: filePath, unstaged: y, ...(x ? { staged: x } : {}) })
      continue
    }

    if (kind === '2') {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
      const origPath = tokens[i + 1] ?? ''
      i++ // 无论是否截断都必须消费 origPath，避免错位
      const parts = splitFields(rec, 9)
      if (parts.length < 10) continue
      const xy = parts[1]
      const filePath = parts[9]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      const x = toStatusCode(xy[0] ?? '.')
      const y = toStatusCode(xy[1] ?? '.')
      if (x) staged.push({ path: filePath, ...(origPath ? { origPath } : {}), staged: x, ...(y ? { unstaged: y } : {}) })
      if (y) unstaged.push({ path: filePath, ...(origPath ? { origPath } : {}), unstaged: y, ...(x ? { staged: x } : {}) })
      continue
    }

    if (kind === 'u') {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = splitFields(rec, 10)
      if (parts.length < 11) continue
      const xy = parts[1]
      const filePath = parts[10]
      if (!filePath || isSystemArtifactPath(filePath)) continue
      conflictFiles.push(filePath)
      totalEntries++
      if (totalEntries > maxEntries) { truncated = true; continue }
      unstaged.push({ path: filePath, unstaged: 'U', conflicted: true, conflictCode: xy })
    }
  }

  return {
    headSha,
    branch,
    detached,
    unborn,
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    staged,
    unstaged,
    untracked,
    conflictFiles,
    truncated,
    totalEntries
  }
}

/** 按单空格拆分前 count 个字段，保留最后一段完整文本（允许路径含空格） */
function splitFields(line: string, count: number): string[] {
  const out: string[] = []
  let start = 0
  for (let k = 0; k < count; k++) {
    const idx = line.indexOf(' ', start)
    if (idx === -1) break
    out.push(line.slice(start, idx))
    start = idx + 1
  }
  out.push(line.slice(start))
  return out
}

/** 对命令文本与输出中的 URL 内嵌凭据（含 HTTP(S)/SOCKS 代理与含 @ 密码）及 Authorization 头做脱敏 */
export function sanitizeGitOutput(text: string): string {
  if (!text) return ''
  return text
    .replace(/((?:https?|socks(?:4a?|5h?)?):\/\/)[^\s/?#"'<>]+@/gi, '$1***@')
    .replace(/(authorization[ \t]*:[ \t]*(?:(?:bearer|basic)[ \t]+)?)[^\r\n]*/gi, '$1***')
}

/* ============================================================
   左右分栏 Diff 纯对齐模型（渲染层与 smoke 共用）
   ============================================================ */

export type SideBySideCellKind = 'ctx' | 'del' | 'add' | 'empty'

export interface SideBySideRow {
  kind: 'hunk' | 'pair'
  /** kind='hunk' 时的 hunk 头部原文 */
  hunkText?: string
  /** kind='hunk' 时的 0-based hunk 索引（供块级暂存/取消暂存/丢弃使用） */
  hunkIndex?: number
  /** kind='pair' 时所属的 0-based hunk 索引（供行级勾选使用） */
  lineHunkIndex?: number
  oldNo?: number
  oldText?: string
  oldKind: SideBySideCellKind
  /** kind='pair' 且 oldKind='del' 时，在当前 hunk 内的 0-based 变更行索引 */
  oldLineIndex?: number
  newNo?: number
  newText?: string
  newKind: SideBySideCellKind
  /** kind='pair' 且 newKind='add' 时，在当前 hunk 内的 0-based 变更行索引 */
  newLineIndex?: number
}

/**
 * 按 LF（`\n`）拆分 Diff 文本行，最多剥离每行末尾的一个 `\r`。
 * 严禁按裸 `\r` 切行，确保与补丁解析器（patch.ts）对 `@@` Hunk 序号的计数完全一致。
 */
export function splitDiffLines(diff: string): string[] {
  if (!diff) return []
  const lines = diff.split('\n')
  if (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
}

/**
 * 将 unified diff 转为左右分栏对齐行模型：
 * - 连续的删除段与紧随其后的新增段按索引成对并排展示，短侧补 empty 占位；
 * - 上下文行双侧同时展示；
 * - 忽略 diff --git / index / --- / +++ 元数据头，保留 @@ hunk 锚点；
 * - 为每条变更行标注与 patch.ts 严格对齐的 hunk 内 0-based 行索引。
 */
export function buildSideBySideDiff(diff: string): SideBySideRow[] {
  if (!diff) return []
  const rawLines = splitDiffLines(diff)

  const rows: SideBySideRow[] = []
  let oldNo = 0
  let newNo = 0
  let hunkIndex = 0
  let currentHunk = -1
  let hunkLineIdx = 0
  let delBuf: Array<{ no: number; text: string; lineIndex: number }> = []
  let addBuf: Array<{ no: number; text: string; lineIndex: number }> = []

  const flushChanges = () => {
    if (!delBuf.length && !addBuf.length) return
    const len = Math.max(delBuf.length, addBuf.length)
    for (let i = 0; i < len; i++) {
      const d = delBuf[i]
      const a = addBuf[i]
      rows.push({
        kind: 'pair',
        ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
        ...(d ? { oldNo: d.no, oldText: d.text, oldKind: 'del' as const, oldLineIndex: d.lineIndex } : { oldKind: 'empty' as const }),
        ...(a ? { newNo: a.no, newText: a.text, newKind: 'add' as const, newLineIndex: a.lineIndex } : { newKind: 'empty' as const })
      })
    }
    delBuf = []
    addBuf = []
  }

  for (const raw of rawLines) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      flushChanges()
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      currentHunk = hunkIndex
      hunkLineIdx = 0
      rows.push({ kind: 'hunk', hunkText: raw, hunkIndex: hunkIndex++, oldKind: 'empty', newKind: 'empty' })
      continue
    }
    if (
      raw.startsWith('diff --git ')
      || raw.startsWith('diff --cc ')
      || raw.startsWith('index ')
      || raw.startsWith('--- ')
      || raw.startsWith('+++ ')
      || raw.startsWith('new file mode')
      || raw.startsWith('deleted file mode')
      || raw.startsWith('old mode ')
      || raw.startsWith('new mode ')
      || raw.startsWith('similarity index')
      || raw.startsWith('rename from ')
      || raw.startsWith('rename to ')
      || raw.startsWith('Binary files')
      || raw.startsWith('\\ No newline')
    ) {
      if (raw.startsWith('diff --')) currentHunk = -1
      continue
    }
    if (currentHunk < 0) continue
    if (raw.startsWith('-')) {
      delBuf.push({ no: oldNo++, text: raw.slice(1), lineIndex: hunkLineIdx++ })
      continue
    }
    if (raw.startsWith('+')) {
      addBuf.push({ no: newNo++, text: raw.slice(1), lineIndex: hunkLineIdx++ })
      continue
    }
    flushChanges()
    hunkLineIdx++
    const text = raw.startsWith(' ') ? raw.slice(1) : raw
    rows.push({
      kind: 'pair',
      ...(currentHunk >= 0 ? { lineHunkIndex: currentHunk } : {}),
      oldNo: oldNo++,
      oldText: text,
      oldKind: 'ctx',
      newNo: newNo++,
      newText: text,
      newKind: 'ctx'
    })
  }
  flushChanges()
  return rows
}

/* ============================================================
   Log Graph 解析与多轨泳道纯算法（主进程、渲染层、smoke 共用）
   ============================================================ */

function parseDecorations(raw: string): GitCommitRef[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const refs: GitCommitRef[] = []
  for (const piece of trimmed.split(', ')) {
    const token = piece.trim()
    if (!token) continue
    if (token === 'HEAD') {
      refs.push({ name: 'HEAD', kind: 'head', isHead: true })
      continue
    }
    if (token.startsWith('HEAD -> ')) {
      const target = token.slice('HEAD -> '.length).trim()
      const name = target.startsWith('refs/heads/') ? target.slice('refs/heads/'.length) : target
      if (name) refs.push({ name, kind: 'head', isHead: true })
      continue
    }
    if (token.startsWith('tag: ')) {
      const target = token.slice('tag: '.length).trim()
      const name = target.startsWith('refs/tags/') ? target.slice('refs/tags/'.length) : target
      if (name) refs.push({ name, kind: 'tag' })
      continue
    }
    if (token.startsWith('refs/heads/')) {
      const name = token.slice('refs/heads/'.length)
      if (name) refs.push({ name, kind: name.startsWith('agentdeck/task-') ? 'integration' : 'branch' })
      continue
    }
    if (token.startsWith('refs/remotes/')) {
      const name = token.slice('refs/remotes/'.length)
      if (!name || name.endsWith('/HEAD')) continue
      refs.push({ name, kind: 'remote' })
      continue
    }
    if (token.startsWith('refs/tags/')) {
      const name = token.slice('refs/tags/'.length)
      if (name) refs.push({ name, kind: 'tag' })
      continue
    }
    if (token.endsWith('/HEAD') || token.startsWith('refs/stash')) continue
    refs.push({
      name: token,
      kind: token.startsWith('agentdeck/task-') ? 'integration' : 'branch'
    })
  }
  return refs
}

/**
 * 解析 `git log --decorate=full --format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s` 原始输出。
 */
export function parseGitLogOutput(raw: string): GitLogCommit[] {
  if (!raw) return []
  const records = raw.split('\x1e')
  const commits: GitLogCommit[] = []
  for (const record of records) {
    const cleaned = record.replace(/^\r?\n/, '').replace(/\r?\n$/, '')
    if (!cleaned) continue
    const fields = cleaned.split('\x1f')
    if (fields.length < 8) continue
    const [hash, shortHash, parentsRaw, author, authorEmail, authorDate, decorRaw, ...subjectParts] = fields
    if (!hash) continue
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      parents: parentsRaw ? parentsRaw.trim().split(/\s+/).filter(Boolean) : [],
      subject: subjectParts.join('\x1f'),
      author: author || '',
      authorEmail: authorEmail || '',
      authorDate: authorDate || '',
      refs: parseDecorations(decorRaw || '')
    })
  }
  return commits
}

export interface CommitLaneEdge {
  fromCol: number
  toCol: number
  colorIndex: number
  kind: 'straight' | 'branch-out' | 'merge-in'
}

export interface CommitLaneRow {
  hash: string
  col: number
  colorIndex: number
  /** 行顶（y=0）连入本行节点或贯通的泳道边 */
  incoming: CommitLaneEdge[]
  /** 本行节点或贯通泳道连出行底（y=rowHeight）的泳道边 */
  outgoing: CommitLaneEdge[]
  /** 本行所需最大泳道列数 */
  laneCount: number
}

const LANE_COLOR_COUNT = 8

/**
 * 单趟拓扑泳道布局算法：
 * - 为每个提交分配稳定列号与 0..7 语义色槽；
 * - 同一父提交被多条分支共享时在当前行即收敛回收空槽，避免泳道无限右扩；
 * - 保证每一行 outgoing 边的目标列与下一行 incoming 边的起始列严格首尾相接。
 */
export function computeCommitLanes(commits: readonly Pick<GitLogCommit, 'hash' | 'parents'>[]): CommitLaneRow[] {
  const lanes: Array<{ hash: string; colorIndex: number } | null> = []
  let nextColor = 0
  const rows: CommitLaneRow[] = []

  const allocSlot = (): number => {
    const empty = lanes.indexOf(null)
    if (empty !== -1) return empty
    lanes.push(null)
    return lanes.length - 1
  }

  for (const commit of commits) {
    const matching: number[] = []
    for (let k = 0; k < lanes.length; k++) {
      if (lanes[k]?.hash === commit.hash) matching.push(k)
    }

    let col: number
    let colorIndex: number
    if (matching.length > 0) {
      col = matching[0]
      colorIndex = lanes[col]!.colorIndex
    } else {
      col = allocSlot()
      colorIndex = nextColor++ % LANE_COLOR_COUNT
    }

    const incoming: CommitLaneEdge[] = []
    const outgoing: CommitLaneEdge[] = []

    // 1. 记录从行顶进入本行的全部已有泳道（含贯通与向本提交收敛的重复泳道）
    for (let k = 0; k < lanes.length; k++) {
      const slot = lanes[k]
      if (!slot) continue
      if (slot.hash === commit.hash) {
        incoming.push({
          fromCol: k,
          toCol: col,
          colorIndex: slot.colorIndex,
          kind: k === col ? 'straight' : 'merge-in'
        })
        lanes[k] = null
      } else {
        incoming.push({
          fromCol: k,
          toCol: k,
          colorIndex: slot.colorIndex,
          kind: 'straight'
        })
        outgoing.push({
          fromCol: k,
          toCol: k,
          colorIndex: slot.colorIndex,
          kind: 'straight'
        })
      }
    }

    // 2. 为父提交分配出边与下一行泳道槽（去重防畸形提交重复父引用）
    const uniqueParents: string[] = []
    for (const parent of commit.parents) {
      if (parent && !uniqueParents.includes(parent)) uniqueParents.push(parent)
    }

    for (let pIdx = 0; pIdx < uniqueParents.length; pIdx++) {
      const parent = uniqueParents[pIdx]
      const existingIdx = lanes.findIndex((slot) => slot?.hash === parent)
      if (existingIdx !== -1) {
        outgoing.push({
          fromCol: col,
          toCol: existingIdx,
          colorIndex: pIdx === 0 ? colorIndex : lanes[existingIdx]!.colorIndex,
          kind: pIdx === 0 ? 'merge-in' : 'branch-out'
        })
      } else if (pIdx === 0) {
        lanes[col] = { hash: parent, colorIndex }
        outgoing.push({
          fromCol: col,
          toCol: col,
          colorIndex,
          kind: 'straight'
        })
      } else {
        const slot = allocSlot()
        const branchColor = nextColor++ % LANE_COLOR_COUNT
        lanes[slot] = { hash: parent, colorIndex: branchColor }
        outgoing.push({
          fromCol: col,
          toCol: slot,
          colorIndex: branchColor,
          kind: 'branch-out'
        })
      }
    }

    let maxCol = col
    for (const edge of incoming) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }
    for (const edge of outgoing) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }

    rows.push({
      hash: commit.hash,
      col,
      colorIndex,
      incoming,
      outgoing,
      laneCount: maxCol + 1
    })

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) lanes.pop()
  }

  return rows
}

/* ============================================================
   Git Blame (--porcelain) 纯解析函数（主进程、渲染层、smoke 共用）
   ============================================================ */

const ZERO_COMMIT_SHA = /^0{40}(?:0{24})?$/

/**
 * 解析 `git blame --porcelain` 输出为结构化逐行追溯记录。
 * 同一提交 SHA 多次出现时自动复用首次解析的作者/时间/摘要缓存。
 */
export function parseGitBlamePorcelain(raw: string): GitBlameLine[] {
  if (!raw) return []
  const rawLines = raw.split('\n')
  if (rawLines.length && rawLines[rawLines.length - 1] === '') rawLines.pop()

  type CachedCommit = {
    author: string
    authorEmail?: string
    authorTime: number
    summary: string
    filename?: string
  }
  const cache = new Map<string, CachedCommit>()
  const result: GitBlameLine[] = []
  let i = 0

  while (i < rawLines.length) {
    const header = rawLines[i].replace(/\r$/, '')
    const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+)(?: \d+)?$/i.exec(header)
    if (!match) {
      i++
      continue
    }
    const commitSha = match[1].toLowerCase()
    const origLine = Number(match[2])
    const line = Number(match[3])
    const uncommitted = ZERO_COMMIT_SHA.test(commitSha)
    const meta: CachedCommit = cache.get(commitSha)
      ? { ...cache.get(commitSha)! }
      : { author: uncommitted ? '未提交改动' : '', authorTime: 0, summary: uncommitted ? '当前工作区尚未提交的修改' : '' }
    i++

    let content = ''
    let gotContent = false
    while (i < rawLines.length) {
      const current = rawLines[i]
      if (current.startsWith('\t')) {
        content = current.slice(1).replace(/\r$/, '')
        gotContent = true
        i++
        break
      }
      const cleaned = current.replace(/\r$/, '')
      if (cleaned.startsWith('author ')) meta.author = cleaned.slice('author '.length)
      else if (cleaned.startsWith('author-mail ')) meta.authorEmail = cleaned.slice('author-mail '.length).replace(/^<|>$/g, '')
      else if (cleaned.startsWith('author-time ')) meta.authorTime = Number(cleaned.slice('author-time '.length)) || 0
      else if (cleaned.startsWith('summary ')) meta.summary = cleaned.slice('summary '.length)
      else if (cleaned.startsWith('filename ')) meta.filename = cleaned.slice('filename '.length)
      i++
    }

    if (!gotContent) break
    if (uncommitted) {
      meta.author = '未提交改动'
      meta.summary = '当前工作区尚未提交的修改'
    }
    cache.set(commitSha, meta)
    result.push({
      commitSha,
      shortHash: uncommitted ? '未提交' : commitSha.slice(0, 7),
      author: meta.author || '未知作者',
      ...(meta.authorEmail && !uncommitted ? { authorEmail: meta.authorEmail } : {}),
      authorTime: meta.authorTime,
      summary: meta.summary,
      origLine,
      line,
      content,
      ...(meta.filename ? { filename: meta.filename } : {}),
      ...(uncommitted ? { uncommitted: true } : {})
    })
  }

  return result
}

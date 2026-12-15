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
  | { ok: false; code: GitUiErrorCode; error: string; outputId?: string; conflictFiles?: string[]; conflictKind?: GitConflictKind; authRequired?: boolean; authHost?: string; cancelled?: boolean; backupPath?: string }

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
  name: string
  current: boolean
  upstream?: string
  /** 当前分支对应远端的规范化 Origin（protocol://host[:port]，脱敏无凭据/路径），供密码库与登录窗预填 */
  remoteOrigin?: string
  ahead: number
  behind: number
  isIntegration: boolean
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

export interface GitUiDiffRequest {
  dir: string
  file: string
  scope: GitDiffScope
  /** scope='commit' 时目标 commit SHA；scope='range' 时基线 ref/SHA */
  baseRef?: string
  /** scope='range' 时目标 ref/SHA */
  targetRef?: string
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

export interface GitIntegrationWorktreeItem {
  kind: 'integration' | 'worktree'
  taskId: string
  issueId?: string
  issueIdentifier?: string
  taskTitle: string
  taskStatus: string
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
  readOnly: true
}

export interface GitIntegrationsData {
  repoDir: string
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
  expectedHeadSha?: string
  expectedBranch?: string
}

export interface GitCommitData {
  sha: string
  shortSha: string
  branch: string
  summary: string
}

export type GitPullMode = 'ff-only' | 'merge' | 'rebase'

export interface GitSyncEphemeralCredential {
  username: string
  secret: string
}

export interface GitSyncInput {
  dir: string
  op: 'fetch' | 'pull' | 'push'
  pullMode?: GitPullMode
  setUpstream?: boolean
  opId?: string
  expectedHeadSha?: string
  expectedBranch?: string
  /** 用户在登录弹窗点击「改用系统凭据弹窗」时允许弹出 OS Git Credential Manager 登录窗 */
  allowInteractiveAuth?: boolean
  /** 仅本次同步使用的一次性凭据（未勾选保存到密码库时传入，绝不落盘、绝不进日志） */
  ephemeralCredential?: GitSyncEphemeralCredential
}

export interface GitSyncData {
  op: 'fetch' | 'pull' | 'push'
  summary: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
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
  /** 关联的原任务 ID（例如解集成分支冲突时） */
  relatedTaskId?: string
}

export interface GitDispatchAgentData {
  taskId: string
  issueId?: string
  title: string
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
}

export interface GitLogRequest {
  dir: string
  /** 默认 200，上限 500 */
  limit?: number
  /** 分页偏移量，默认 0 */
  skip?: number
  /** 'all' = 全部分支/标签；'current' = 仅当前分支；或指定具体 ref 名 */
  scope?: 'all' | 'current' | string
  /** 首屏返回的提交 tip SHA 快照，用于翻页期间固定拓扑序列不漂移 */
  snapshotTips?: string[]
  /** 按提交信息 / Hash / 作者 / Ref 关键词筛选 */
  query?: string
  author?: string
  path?: string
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
  | { dir: string; op: 'merge'; name: string; refKind?: 'local' | 'remote'; noFf?: boolean; expectedHeadSha?: string; expectedBranch?: string }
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
  | { dir: string; op: 'reset'; commitSha: string; resetMode: 'soft' | 'mixed' | 'hard'; expectedHeadSha?: string; expectedBranch?: string }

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
  username: string
  updatedAt: number
}

export interface GitCredentialListData {
  entries: GitCredentialEntry[]
  encryptionAvailable: boolean
}

export interface GitCredentialSaveInput {
  /** 支持输入 Origin 或完整 http(s) 仓库地址，主进程统一规范化为 protocol://host[:port] */
  host: string
  username: string
  secret: string
}

export interface GitCredentialDeleteInput {
  id: string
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

export interface GitUiBridge {
  repos: (recentDirs: string[]) => Promise<GitUiResult<GitRepoSummaryItem[]>>
  status: (dir: string) => Promise<GitUiResult<GitWorkbenchStatus>>
  diff: (input: GitUiDiffRequest) => Promise<GitUiResult<GitUiDiffData>>
  integrations: (repoDir: string) => Promise<GitUiResult<GitIntegrationsData>>
  mergeIntegration: (input: GitMergeIntegrationInput) => Promise<GitUiResult<GitMergeIntegrationData>>
  stage: (input: GitStageInput) => Promise<GitUiResult<GitStageData>>
  unstage: (input: GitStageInput) => Promise<GitUiResult<GitStageData>>
  discard: (input: GitDiscardInput) => Promise<GitUiResult<GitDiscardData>>
  commit: (input: GitCommitInput) => Promise<GitUiResult<GitCommitData>>
  sync: (input: GitSyncInput) => Promise<GitUiResult<GitSyncData>>
  cancelOp: (opId: string) => Promise<{ ok: boolean }>
  conflictResolveSide: (input: GitConflictResolveSideInput) => Promise<GitUiResult<{ file: string; side: 'ours' | 'theirs'; staged: boolean }>>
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
  ignoreFile: (input: GitIgnoreInput) => Promise<GitUiResult<GitIgnoreData>>
  revealFile: (input: GitRevealFileInput) => Promise<GitUiResult<GitRevealFileData>>
  credentialList?: () => Promise<GitUiResult<GitCredentialListData>>
  credentialSave?: (input: GitCredentialSaveInput) => Promise<GitUiResult<GitCredentialEntry>>
  credentialDelete?: (input: GitCredentialDeleteInput) => Promise<GitUiResult<{ deleted: boolean }>>
  onOutput: (cb: (entry: GitOutputEntry) => void) => () => void
  onChanged: (cb: (event: GitChangedEvent) => void) => () => void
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

/** 对命令文本与输出中的 URL 内嵌凭据及 Authorization 头做脱敏 */
export function sanitizeGitOutput(text: string): string {
  if (!text) return ''
  return text
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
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
  oldNo?: number
  oldText?: string
  oldKind: SideBySideCellKind
  newNo?: number
  newText?: string
  newKind: SideBySideCellKind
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
 * - 忽略 diff --git / index / --- / +++ 元数据头，保留 @@ hunk 锚点。
 */
export function buildSideBySideDiff(diff: string): SideBySideRow[] {
  if (!diff) return []
  const rawLines = splitDiffLines(diff)

  const rows: SideBySideRow[] = []
  let oldNo = 0
  let newNo = 0
  let hunkIndex = 0
  let delBuf: Array<{ no: number; text: string }> = []
  let addBuf: Array<{ no: number; text: string }> = []

  const flushChanges = () => {
    if (!delBuf.length && !addBuf.length) return
    const len = Math.max(delBuf.length, addBuf.length)
    for (let i = 0; i < len; i++) {
      const d = delBuf[i]
      const a = addBuf[i]
      rows.push({
        kind: 'pair',
        ...(d ? { oldNo: d.no, oldText: d.text, oldKind: 'del' as const } : { oldKind: 'empty' as const }),
        ...(a ? { newNo: a.no, newText: a.text, newKind: 'add' as const } : { newKind: 'empty' as const })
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
      continue
    }
    if (raw.startsWith('-')) {
      delBuf.push({ no: oldNo++, text: raw.slice(1) })
      continue
    }
    if (raw.startsWith('+')) {
      addBuf.push({ no: newNo++, text: raw.slice(1) })
      continue
    }
    flushChanges()
    const text = raw.startsWith(' ') ? raw.slice(1) : raw
    rows.push({
      kind: 'pair',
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

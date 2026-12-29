// 状态与差异的接口类型：冲突/代理/索引锁诊断、工作台状态、状态条目与 diff 请求/数据。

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
  /** 上游已不存在（fetch --prune 后远端分支被删除，%(upstream:track)=gone）：孤儿分支信号之一 */
  upstreamGone?: boolean
  /** 已完整并入基础分支（基础分支探测见 GitRefsData.baseBranch）：值为基础分支名，可安全删除 */
  mergedInto?: string
  /** 相对基础分支落后的提交数（base 有而该分支没有）；已并入、无基础分支或超过统计上限时省略 */
  behindBase?: number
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
  /** 变基进行中：当前停在第几步 / 共几步（读 rebase-merge 的 msgnum 与 end） */
  conflictProgress?: { step: number; total: number }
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
  /** 上下文行数，默认 3（取值 0..100000，「全文」传 100000）；「展开上下文」时带新值重新请求 */
  contextLines?: number
  /** 忽略空白差异（-w）。开启后不返回 hunkHashes，块级/行级暂存按钮随之隐藏 */
  ignoreWhitespace?: boolean
  /** 识别重命名；默认关闭，与补丁引擎的 --no-renames 保持一致。只影响展示 */
  detectRenames?: boolean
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
  /** 本次差异实际使用的上下文行数（请求未指定时为 3） */
  contextLines?: number
  /** detectRenames=true 且 git 判定为重命名时的原路径 */
  renamedFrom?: string
}
export interface GitChangedFileSummary {
  status: string
  path: string
}

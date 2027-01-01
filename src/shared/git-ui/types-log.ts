// 提交日志与引用的接口类型：log 请求/数据、提交详情、分支/标签/stash 及其操作入参。

import type { GitBaseBranch } from './types-restack'
import type { GitConflictKind, GitBranchSummary, GitUiDiffData } from './types-status'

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
  /** 搜索词（下沉到 git）：message 模式按提交说明 ∪ 作者匹配（--grep / --author，字面量、默认忽略大小写）；content 模式按改动内容匹配（-S：增删了该字符串的提交）。query 为 7–64 位十六进制时始终按 Hash 前缀精确匹配 */
  query?: string
  /** 搜索模式，默认 'message'；见 query */
  searchMode?: GitLogSearchMode
  /** query 按扩展正则解释：message → --grep -E；content → --pickaxe-regex */
  regex?: boolean
  /** 大小写敏感（默认忽略大小写）；content 模式下无效（-S 不支持忽略大小写） */
  caseSensitive?: boolean
  /** 提交日期下界（ISO：YYYY-MM-DD 或完整时间戳，含）→ --since */
  since?: string
  /** 提交日期上界（ISO，不含）→ --until */
  until?: string
  author?: string
  /** 按提交者名称/邮箱匹配（字面量、忽略大小写）→ --committer */
  committer?: string
  path?: string
  /** 配合 path 使用：是否启用 --follow 追踪文件重命名历史（传入 path 时默认 true） */
  follow?: boolean
}
export type GitLogSearchMode = 'message' | 'content'
export interface GitLogData {
  commits: GitLogCommit[]
  hasMore: boolean
  nextSkip: number
  headSha: string
  /** 本次查询固定的引用 tip SHA 快照（后续翻页透传防漏项/错位） */
  snapshotTips?: string[]
  /** 尚未被任何远端引用包含的提交（本地分支可达 ∖ 远端可达）；仅首页返回，翻页沿用 */
  unpushed?: string[]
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
  /** 仓库默认/基础分支探测结果（孤儿分支判定与 Restack 的默认目标）；探测不到时省略 */
  baseBranch?: GitBaseBranch
}
export type GitBranchOpInput =
  | { dir: string; op: 'create'; name: string; startPoint?: string; checkout?: boolean; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'checkout'; name: string; createLocal?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'rename'; name: string; newName: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'delete'; name: string; force?: boolean; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'merge'; name: string; refKind?: 'local' | 'remote'; noFf?: boolean; ffOnly?: boolean; expectedSourceSha?: string; expectedHeadSha?: string; expectedBranch?: string }
  | { dir: string; op: 'rebase'; name: string; refKind?: 'local' | 'remote'; /** 用户选定来源时看到的提交；主进程把来源解析成 SHA 后必须与之相符，并始终变基到该 SHA */ expectedSourceSha?: string; expectedHeadSha?: string; expectedBranch?: string }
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
  | { dir: string; op: 'reset'; commitSha: string; resetMode: 'soft' | 'mixed' | 'hard'; allowOverwriteUntracked?: boolean; /** 首次返回的 overwriteToken：复扫清单一致才执行，否则再次返回清单 */ overwriteToken?: string; expectedHeadSha?: string; expectedBranch?: string }
  /** 把当前暂存内容记为 fixup! 提交；之后带 --autosquash 变基时并入目标提交 */
  | { dir: string; op: 'fixup'; commitSha: string; expectedHeadSha?: string; expectedBranch?: string }
  | {
    dir: string; op: 'rebase-interactive'
    /** 变基起点（基点提交）的完整 SHA */
    onto: string
    /** 用户确认后的待重排清单，按重放顺序（从旧到新，与 git todo 同序）；每个 sha 必须在 onto..HEAD 内 */
    steps: GitRebaseStep[]
    /** 同步移动范围内指向这些提交的本地分支（--update-refs，需 git >= 2.38） */
    updateRefs?: boolean
    /** 用户在计划对话框看到的 HEAD，主进程必须复核后才执行 */
    expectedHeadSha: string
    expectedBranch?: string
  }
export interface GitCommitOpData {
  op: GitCommitOpInput['op']
  summary: string
  headSha?: string
  conflictFiles?: string[]
  conflictKind?: GitConflictKind
}
/* ============================================================
   阶段 2 增量契约（交互式变基计划 / 冲突预检）
   ============================================================ */

export type GitRebaseStepAction = 'pick' | 'squash' | 'fixup' | 'reword' | 'drop'
export interface GitRebaseStep {
  /** 完整提交 SHA */
  sha: string
  action: GitRebaseStepAction
  /** 仅 action='reword'：新的提交说明（必填） */
  message?: string
}
export interface GitRebasePlanRequest {
  dir: string
  /** 变基起点的完整 SHA */
  onto: string
}
export interface GitRebasePlanCommit {
  sha: string
  shortHash: string
  subject: string
  author: string
  authorDate: string
  parents: string[]
  /** fixup! / squash! 提交的目标提交 SHA（git 自动排序时排到它后面） */
  fixupTarget?: string
}
export interface GitRebasePlanData {
  onto: string
  headSha: string
  branch: string
  /** 待重排的提交，从旧到新（重放顺序）；合并提交不在其中 */
  commits: GitRebasePlanCommit[]
  /** 范围内会被展平的合并提交数 */
  mergeCount: number
  /** git >= 2.38 支持 --update-refs */
  updateRefsSupported: boolean
  /** 范围内指向这些提交、开启 updateRefs 后会一起移动的本地分支 */
  movableBranches: string[]
  /** 无法规划时的原因（工作区有未提交改动、游离 HEAD、已有变基进行中等），此时 commits 为空 */
  blocked?: string
}
export interface GitMergePreviewRequest {
  dir: string
  /** 来源：分支名（配合 refKind）或完整提交 SHA */
  source: string
  refKind?: 'local' | 'remote'
  /** 'merge'（默认）：模拟把来源合入当前分支；'rebase'：模拟把当前分支变基到来源（按净变更近似） */
  mode?: 'merge' | 'rebase'
}
/** clean=无冲突；conflict=存在冲突；unknown=无法可靠模拟（见 reason）；merged=来源已包含在当前分支；up-to-date=当前分支已包含来源（变基无需进行） */
export type GitMergePreviewOutcome = 'clean' | 'conflict' | 'unknown' | 'merged' | 'up-to-date'
export interface GitMergePreviewData {
  outcome: GitMergePreviewOutcome
  sourceSha: string
  headSha: string
  mergeBaseSha?: string
  conflictFiles: string[]
  /** outcome='unknown' 时说明无法可靠模拟的原因 */
  reason?: string
}

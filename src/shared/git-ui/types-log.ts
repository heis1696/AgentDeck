// 提交日志与引用的接口类型：log 请求/数据、提交详情、分支/标签/stash 及其操作入参。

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

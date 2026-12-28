// 工作区操作与事件的接口类型：暂存/提交/丢弃、冲突动作、AI 提交语、进度与输出事件、行级操作与对照。

import type { GitConflictKind, GitCompareMode } from './types-status'
import type { GitCommitFileChange } from './types-log'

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

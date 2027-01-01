// 交付核对与集成分支的接口类型，以及交付归档判定 isArchivedIntegrationItem。

import type { GitChangedFileSummary } from './types-status'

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
  /** 工作区已包含全部增量，独立于已提交内容的 verdict，不授权清理。 */
  workspaceApplied?: true
  /** 人工解决或替代时展示具体决定，不改变对提交历史的 verdict。 */
  decision?: import('../workspace-delivery').DeliveryDecision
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

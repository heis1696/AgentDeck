// git 快照与委派 worktree 支持
// 本文件是门面，只做转出口；实现按职责分在 ./git/ 下。
export type {
  WorktreeBuildMonitorContext,
  WorktreeCreateResult,
  WorktreeSparseOutcome,
  WorktreeCleanupResult,
  WorktreePruneResult
} from './git/types'
export { runGit, gitPerfArgs, GIT_LOCK_ERROR_RE, isGitLockError } from './git/exec'
export type { GitCheckoutProgress, GitProgressWatchOptions, GitCommandResult } from './git/exec'
export {
  WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS,
  SYSTEM_SIDECAR_DIRS,
  worktreePathKey,
  sameWorktreePath,
  uniquePathsByKey
} from './git/paths'
export {
  isIntegrationBranch,
  isLegacyMislabeledIntegrationBranch,
  getResumableIntegrationBranch,
  probeGitRepository,
  isGitRepo,
  probeCurrentBranch,
  branchExists,
  probeBranchExists,
  branchHead,
  isBranchAncestor,
  currentBranch,
  worktreeAvailability,
  isBranchCheckedOut
} from './git/repo'
export type { GitRepositoryProbeResult } from './git/repo'
export { shouldKeepTaskWorktree, listWorktreeMetadata } from './git/worktree-metadata'
export {
  WORKTREE_LARGE_REPO_FILE_THRESHOLD,
  WORKTREE_LARGE_REPO_BYTES_THRESHOLD,
  WORKTREE_ADD_BASE_TIMEOUT_MS,
  WORKTREE_ADD_TIMEOUT_PER_10K_FILES_MS,
  WORKTREE_ADD_TIMEOUT_PER_GIB_MS,
  WORKTREE_ADD_MAX_TIMEOUT_MS,
  WORKTREE_ADD_PROGRESS_STALL_MS,
  WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
  WORKTREE_FILE_COUNT_TTL_MS,
  worktreeAddTimeoutFor,
  WORKTREE_CHECKOUT_WORKERS_ENV,
  checkoutWorkersArgs,
  gitOpTimeoutFor,
  clearWorktreeFileCountCache,
  estimateWorktreeFileCount,
  isLargeRepo,
  inspectLargeRepoHint
} from './git/scale'
export type { LargeRepoHint } from './git/scale'
export { acquireWorktreeDeleteLock, isWorktreeLockedForDelete, setWorktreePathLockProbeForTest } from './git/locks'
export type { WorktreePathLockProbe } from './git/locks'
export {
  REPORTS_DIR_NAME,
  resolveRepositoryRoot,
  writeReportCopy,
  reportCopyRelPath,
  deleteReportCopies,
  sweepReportCopies
} from './git/reports'
export { deleteBranch } from './git/worktree-remove'
export {
  WORKTREE_POOL_IDLE_TTL_MS,
  WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS,
  WORKTREE_POOL_MAX_PER_REPO,
  WORKTREE_POOL_OWNER,
  clearWorktreePool,
  worktreePoolEntriesForTest,
  worktreeInPool,
  worktreeOwnerTaskId
} from './git/pool-state'
export { verifyManagedIntegrationWorktreeSync, resolveInheritedIntegrationState } from './git/integration-state'
export type { InheritedIntegrationState } from './git/integration-state'
export {
  reclaimWorktree,
  isForeignWorktree,
  setWorktreeManualKeep,
  setWorktreeOwner,
  markWorktreeCleanup,
  removeWorktree
} from './git/reclaim'
export type { WorktreeOwnerExpectation } from './git/reclaim'
export { evictIdlePoolEntries, drainWorktreePool } from './git/pool-acquire'
export { createWorktree, createWorktreeAtBranch } from './git/worktree-create'
export type { WorktreeCreateOptions } from './git/worktree-create'
export { reopenWorktreeForBranch } from './git/worktree-reopen'
export type { WorktreeReopenOptions, WorktreeReopenResult } from './git/worktree-reopen'
export {
  workspaceGitSummary,
  snapshotGitAfter,
  FILE_DIFF_MAX_CHARS,
  fileDiffFailure,
  normalizeRepoFilePath,
  fileDiff,
  gitRangeStat,
  diffNameOnlyBetween,
  worktreeChangeDigest,
  branchDiffSummary
} from './git/diff'
export type {
  GitSnapshotResult,
  DiffNameOnlyResult,
  WorktreeChangeDigest,
  WorktreeChangeDigestBudgets
} from './git/diff'
export { GENERATED_EXCLUDES, commitAllDetailed, commitAll } from './git/commit'
export type { CommitAllResult } from './git/commit'
export { REPLAY_MAX_FILES, REPLAY_MAX_BYTES, replayLeaderBaseline } from './git/replay'
export type { BaselineReplayResult, BaselineReplayTestHooks, BaselineReplayOptions } from './git/replay'
export { pruneWorktrees, sweepWorktrees } from './git/sweep'
export type { WorktreePruneLease } from './git/sweep'
export { inspectWorktrees } from './git/inspect'
export {
  mergeBranchInto,
  mergeIntoManagedWorktree,
  realignCleanWorktreeToHead,
  mergeIntoManagedWorktreeDetached
} from './git/merge'
export { matchesWorkspaceDelivery, mergeBranchIntoWorkdir } from './git/apply-delivery'
export type { WorkdirMergeResult } from './git/apply-delivery'

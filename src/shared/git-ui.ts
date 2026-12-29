// 门面：实现按职责拆分到 ./git-ui/，导出面与拆分前完全一致（scripts/check-split.mjs 核对）。
export { GIT_AGENT_ID, isGitAgent } from './git-ui/core'
export type { GitUiErrorCode, GitUiResult } from './git-ui/core'
export type {
  GitConflictMarker,
  GitConflictVersionsRequest,
  GitConflictVersion,
  GitConflictVersionsData,
  GitProxyDiagnosis,
  GitIndexLockInfo,
  GitClearStaleLockInput,
  GitClearStaleLockData,
  GitInterruptedPullDiagnosis,
  GitDirOwnership,
  GitConflictKind,
  GitFileStatusCode,
  GitActiveTaskBadge,
  GitStatusEntry,
  GitLastCommitInfo,
  GitBranchSummary,
  GitRepoSummaryItem,
  GitWorkbenchStatus,
  GitDiffScope,
  GitCompareMode,
  GitUiDiffRequest,
  GitUiDiffData,
  GitChangedFileSummary,
} from './git-ui/types-status'
export { isArchivedIntegrationItem } from './git-ui/types-delivery'
export type {
  GitDeliveryFileState,
  GitDeliveryVerdict,
  GitDeliveryFile,
  GitDeliveryReport,
  GitApplyDeliveryInput,
  GitApplyDeliveryData,
  GitIntegrationWorktreeItem,
  GitDismissIntegrationInput,
  GitDismissIntegrationData,
  GitIntegrationsData,
  GitMergeIntegrationInput,
  GitMergeIntegrationData,
} from './git-ui/types-delivery'
export type {
  GitPullMode,
  GitCredentialMode,
  GitCredentialProvider,
  GitAuthFailureHint,
  GitSyncEphemeralCredential,
  GitSyncInput,
  GitSyncData,
  GitFetchAllInput,
  GitFetchAllItemResult,
  GitFetchAllData,
  GitFetchAllProgressEvent,
  GitIgnoreInput,
  GitIgnoreData,
  GitRevealFileInput,
  GitRevealFileData,
  GitCredentialEntry,
  GitCredentialListData,
  GitCredentialSaveInput,
  GitCredentialDeleteInput,
  GitCredentialSystemLoginInput,
  GitCredentialSystemLoginData,
} from './git-ui/types-sync'
export type {
  GitStageInput,
  GitStageData,
  GitDiscardInput,
  GitDiscardData,
  GitCommitInput,
  GitCommitData,
  GitConflictResolveSideInput,
  GitConflictActionInput,
  GitConflictActionData,
  GitAiCommitMsgInput,
  GitAiCommitMsgData,
  GitDispatchAgentAction,
  GitDispatchAgentInput,
  GitDispatchAgentData,
  GitOpProgressPhase,
  GitOpProgress,
  GitOutputEntry,
  GitChangedEvent,
  GitOpenTarget,
  GitHunkAction,
  GitApplyHunkInput,
  GitApplyHunkData,
  GitApplyLinesInput,
  GitApplyLinesData,
  GitCompareRefsRequest,
  GitCompareRefsData,
} from './git-ui/types-ops'
export type {
  GitCommitRefKind,
  GitCommitRef,
  GitLogCommit,
  GitLogRequest,
  GitLogData,
  GitCommitDetailRequest,
  GitCommitFileChange,
  GitCommitDetail,
  GitRemoteBranchSummary,
  GitTagSummary,
  GitStashEntry,
  GitRefsData,
  GitBranchOpInput,
  GitBranchOpData,
  GitTagOpInput,
  GitTagOpData,
  GitStashOpInput,
  GitStashOpData,
  GitCommitOpInput,
  GitCommitOpData,
  GitRebaseStepAction,
  GitRebaseStep,
  GitRebasePlanRequest,
  GitRebasePlanCommit,
  GitRebasePlanData,
  GitMergePreviewRequest,
  GitMergePreviewOutcome,
  GitMergePreviewData,
} from './git-ui/types-log'
export type {
  GitOpLogRefChange,
  GitOpLogEntry,
  GitOpLogData,
  GitOpUndoInput,
  GitOpUndoData,
  GitOpUndoConflict,
} from './git-ui/types-oplog'
export type { GitLogSearchMode } from './git-ui/types-log'
export type {
  GitBaseBranch,
  GitBaseBranchSource,
  GitRestackPlanRequest,
  GitRestackPlanCommit,
  GitRestackPlanData,
  GitRestackInput,
  GitRestackData,
} from './git-ui/types-restack'
export type {
  GitWorktreeKind,
  GitWorktreeItem,
  GitWorktreeListData,
  GitWorktreeOpInput,
  GitWorktreeOpData,
} from './git-ui/types-worktree'
export { GIT_UI_ERROR_CODES, GIT_UI_ERROR_META, describeGitUiError, classifyGitStderr } from './git-ui/errors'
export type { GitUiErrorKind, GitUiErrorMeta, GitStderrClassification } from './git-ui/errors'
export { parseGitBlamePorcelain } from './git-ui/blame'
export type { GitBlameRequest, GitBlameLine, GitBlameData } from './git-ui/blame'
export {
  normalizeGitCredentialHost,
  detectGitCredentialProvider,
  defaultGitPatUsername,
  buildGitPatCreateUrl,
  looksLikeGitPat,
  classifyGitAuthFailure,
} from './git-ui/credentials'
export type { GitUiBridge } from './git-ui/bridge'
export { parsePorcelainV2Z, sanitizeGitOutput } from './git-ui/status-parse'
export type { ParsedPorcelainV2 } from './git-ui/status-parse'
export { splitDiffLines, buildSideBySideDiff, computeWordDiff, computeUnifiedWordDiff } from './git-ui/diff-view'
export type { SideBySideCellKind, SideBySideRow, WordDiffSegment, WordDiffResult, GitDiffViewOptions } from './git-ui/diff-view'
export { parseGitLogOutput, computeCommitLanes, traceCommitLineage } from './git-ui/log-parse'
export type { CommitLaneEdge, CommitLaneRow, CommitLineage } from './git-ui/log-parse'

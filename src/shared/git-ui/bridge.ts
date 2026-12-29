// GitUiBridge：渲染层可见的 Git IPC 桥接口类型。

import type { GitUiResult } from './core'
import type {
  GitConflictVersionsRequest,
  GitConflictVersionsData,
  GitClearStaleLockInput,
  GitClearStaleLockData,
  GitRepoSummaryItem,
  GitWorkbenchStatus,
  GitUiDiffRequest,
  GitUiDiffData,
} from './types-status'
import type {
  GitApplyDeliveryInput,
  GitApplyDeliveryData,
  GitDismissIntegrationInput,
  GitDismissIntegrationData,
  GitIntegrationsData,
  GitMergeIntegrationInput,
  GitMergeIntegrationData,
} from './types-delivery'
import type {
  GitSyncInput,
  GitSyncData,
  GitFetchAllInput,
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
} from './types-sync'
import type {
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
  GitDispatchAgentInput,
  GitDispatchAgentData,
  GitOutputEntry,
  GitChangedEvent,
  GitApplyHunkInput,
  GitApplyHunkData,
  GitApplyLinesInput,
  GitApplyLinesData,
  GitCompareRefsRequest,
  GitCompareRefsData,
} from './types-ops'
import type {
  GitLogRequest,
  GitLogData,
  GitCommitDetailRequest,
  GitCommitDetail,
  GitRefsData,
  GitBranchOpInput,
  GitBranchOpData,
  GitTagOpInput,
  GitTagOpData,
  GitStashOpInput,
  GitStashOpData,
  GitCommitOpInput,
  GitCommitOpData,
  GitRebasePlanRequest,
  GitRebasePlanData,
  GitMergePreviewRequest,
  GitMergePreviewData,
} from './types-log'
import type { GitBlameRequest, GitBlameData } from './blame'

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
  /** 交互式变基计划：git 自动生成的 todo（含 fixup!/squash! 排序），只读 */
  rebasePlan?: (input: GitRebasePlanRequest) => Promise<GitUiResult<GitRebasePlanData>>
  /** 合并 / 变基前的只读冲突预检（一次性对象库 merge-tree） */
  mergePreview?: (input: GitMergePreviewRequest) => Promise<GitUiResult<GitMergePreviewData>>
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

import type { GitDeliveryReport, GitUiResult } from '../../shared/git-ui'
import type {
  DeliveryHistoryInput, DeliveryHistoryPreview, DeliveryHistoryResult, DeliveryRecoveryItem, DeliveryRestoreInput
} from '../../shared/git-ui/types-history'
import type { ArchiveSource } from '../delivery-archive-contract'
import type { TaskRunner } from '../runner'
import type { TaskStore } from '../store'

/** 来源的所有层均在临时对象库中盘点，摘要包含目标工作区相关路径。异常时禁止整理。 */
export type InspectHistorySource = (source: ArchiveSource, targetSha: string) => Promise<{
  report: GitDeliveryReport
  indexTreeSha: string
  rawTreeSha?: string
  dirty: boolean
  workspaceDigest: string
}>

export interface HistoryDeps {
  store: Pick<TaskStore, 'list' | 'get' | 'transaction' | 'claimGitOperation' | 'releaseGitOperation'>
  runner: Pick<TaskRunner, 'hasPendingRetry' | 'releaseWorktreeSessions' | 'pushTask'>
}

export type PreviewHistory = (deps: HistoryDeps, root: string, inspect: InspectHistorySource) =>
  Promise<Omit<DeliveryHistoryPreview, 'recoveries'>>
/** 由工作台在已授权的仓库写锁内调用。各项操作仍需自行持有任务租约并复验。 */
export type OrganizeHistory = (deps: HistoryDeps, root: string, input: DeliveryHistoryInput,
  inspect: InspectHistorySource) => Promise<GitUiResult<DeliveryHistoryResult>>
export type ListRecoveries = (deps: HistoryDeps, root: string) => Promise<DeliveryRecoveryItem[]>
/** 只从任务持久记录恢复到新目录，调用方持有已授权的仓库写锁。 */
export type RestoreHistory = (deps: HistoryDeps, root: string, input: DeliveryRestoreInput) =>
  Promise<GitUiResult<{ path: string }>>

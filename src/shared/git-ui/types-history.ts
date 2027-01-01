import type { DeliveryCleanup } from '../delivery-archive'
import type { GitUiResult } from './core'

/** 历史整理只接收本次预览中的版本。来源路径、分支和恢复凭据由主进程重新定位。 */
export type HistoryEvidence = 'landed' | 'empty' | 'workspace' | 'partial' | 'pending' | 'uncertain' | 'unknown'
export type HistoryReason = 'busy' | 'ownership' | 'protected' | 'dependency' | 'uncommitted'
  | 'incomplete' | 'unknown' | 'stale' | 'archive' | 'cleanup'

export interface DeliveryHistoryItem {
  /** 绑定仓库、目标、任务、租约和来源内容的 64 位小写十六进制摘要。 */
  version: string
  branch: string
  taskId?: string
  title?: string
  path?: string
  evidence: HistoryEvidence
  action: 'release' | 'retain'
  reason?: HistoryReason
  detail: string
}

export interface DeliveryRecoveryItem {
  taskId: string
  title: string
  branch: string
  status: DeliveryCleanup['status']
  updatedAt: number
  /** 仅在独立归档已通过验证时提供，绑定任务及该次归档记录。 */
  version?: string
  snapshotSha?: string
  dirty?: boolean
  reason?: HistoryReason
  detail?: string
}

export interface DeliveryHistoryPreview {
  repoDir: string
  headSha: string
  branch: string
  items: DeliveryHistoryItem[]
  recoveries: DeliveryRecoveryItem[]
}

export interface DeliveryHistoryInput {
  dir: string
  expectedHeadSha: string
  expectedBranch: string
  confirmed: true
  /** 1 到 100 项，无重复。 */
  versions: string[]
}

export interface DeliveryHistoryResult {
  results: Array<{
    version: string
    status: 'pooled' | 'removed' | 'skipped' | 'failed'
    reason?: HistoryReason
    detail: string
  }>
}

export interface DeliveryRestoreInput {
  dir: string
  taskId: string
  version: string
  confirmed: true
}

export interface GitHistoryBridge {
  previewDeliveryHistory?: (dir: string) => Promise<GitUiResult<DeliveryHistoryPreview>>
  organizeDeliveryHistory?: (input: DeliveryHistoryInput) => Promise<GitUiResult<DeliveryHistoryResult>>
  restoreDeliveryArchive?: (input: DeliveryRestoreInput) => Promise<GitUiResult<{ path: string }>>
}

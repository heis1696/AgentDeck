import type { DeliveryArchive } from '../shared/delivery-archive'
import type { WorktreeInfo } from '../shared/types'
import type { WorktreeCleanupResult } from './git/types'

export interface ArchiveSource {
  root: string
  branch: string
  baseSha: string
  sourceSha: string
  worktreePath?: string
  /** 已核对的版本，提供时必须与现场完整快照相符。 */
  expectedSnapshotSha?: string
}

export type PinDelivery = (source: ArchiveSource) => Promise<DeliveryArchive>
/** 检查恢复引用与对象，传入来源时还需核对当前磁盘、索引和分支未变。失败抛错。 */
export type VerifyDelivery = (root: string, archive: DeliveryArchive, source?: ArchiveSource) => Promise<void>
/** 只恢复至全新隔离目录，不修改原槽位、当前工作区或现有分支。 */
export type RestoreDelivery = (root: string, archive: DeliveryArchive) => Promise<{ path: string }>

/** 由调用方持任务操作凭据，底层负责路径互斥、磁盘身份和实际释放。 */
export type ReclaimDeliveryTree = (input: {
  tree: WorktreeInfo
  sourceSha: string
  allowDirty: boolean
  releaseSessions: (path: string) => Promise<boolean>
  /** 确认任务引用与归属仍有效，返回阻断原因或 null。 */
  guard: () => string | null
  /** 锁内固定并持久化恢复凭据，未成功时抛错。 */
  prepare: () => Promise<DeliveryArchive>
  /** 每次实际释放前复验恢复引用、来源内容，未通过时抛错。 */
  verify: (archive: DeliveryArchive) => Promise<void>
}) => Promise<WorktreeCleanupResult>

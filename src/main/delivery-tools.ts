import type { TaskExpectation } from './store'
import type { DiskFile, InspectDeliveryInput, Plan } from './git-ui/delivery'
import type { ConfirmDeliveryResult } from './delivery-confirmation'

/** MCP 只传单号。子任务标识及回灌版本由当前运行的报告登记表解析。 */
export interface DeliverySelection {
  seq: number
  childId: string
  expected?: TaskExpectation
}
export type DeliveryView = 'summary' | 'diff' | 'base' | 'source' | 'workspace' | 'merged'
export interface InspectRequest {
  selections: DeliverySelection[]
  files?: string[]
  view?: DeliveryView
  offset?: number
  limit?: number
  version?: string
}
export interface ApplyRequest {
  selections: DeliverySelection[]
  version: string
  mode: 'safe' | 'partial' | 'files'
  files?: string[]
}

export interface DeliverySourceInfo {
  seq: number
  branch: string
  baseSha: string
  sourceSha: string
  snapshotSha: string
}
export interface DeliveryFileInfo {
  path: string
  seqs: number[]
  status: 'add' | 'modify' | 'delete'
  action: 'direct' | 'merge' | 'applied' | 'conflict' | 'blocked'
  reason?: string
  binary?: boolean
  /** 行号从 1 开始，按建议合并文本定位。 */
  conflicts?: Array<{ start: number; end: number }>
}
export interface DeliveryPreview {
  ok: true
  version: string
  targetBranch: string
  targetSha: string
  sources: DeliverySourceInfo[]
  files: DeliveryFileInfo[]
  total: number
  nextOffset?: number
  content?: DeliveryContent[]
  /** 可直接传给 agentdeck_apply_delivery 的参数，只有已审核批次提供。 */
  apply?: { seqs: number[]; version: string; mode: 'safe' | 'partial' }
}
export interface DeliveryContent {
  seq: number
  branch: string
  path: string
  view: Exclude<DeliveryView, 'summary'>
  text?: string
  absent?: boolean
  binary?: boolean
  size?: number
  nextOffset?: number
}
export type DeliveryError = { ok: false; error: string; stale?: boolean; backupPath?: string; residual?: string[] }
export type InspectResult = DeliveryPreview | DeliveryError
export type ApplyResult = DeliveryError | {
  ok: true
  applied: string[]
  skipped: DeliveryFileInfo[]
  confirmations: Array<{ seq: number; branch: string; result: ConfirmDeliveryResult }>
  backupPath?: string
}
export interface DeliveryToolPorts {
  inspectDelivery?: (request: InspectRequest) => Promise<InspectResult>
  applyDelivery?: (request: ApplyRequest) => Promise<ApplyResult>
}

/** 以下为主进程内部对象，原始缓冲区和物理路径不得直接进入工具返回值。 */
export interface BatchSource extends InspectDeliveryInput {
  seq: number
  branch: string
}
export interface FileContribution {
  seq: number
  branch: string
  path: string
  base: DiskFile
  source: DiskFile
}
export interface BatchFile {
  info: DeliveryFileInfo
  /** original 是预览前实际工作区内容，next 为整批模拟结果。冲突标记仅供展示。 */
  plan: Plan
  contributions: FileContribution[]
}
export interface PreparedBatch {
  sources: DeliverySourceInfo[]
  files: BatchFile[]
  /** 不含目标工作区。用于写入后检查来源是否被外部修改。 */
  sourceDigest: string
  /** 绑定有序来源、快照、目标、涉及路径的磁盘及索引、结果和判定。 */
  digest: string
}
export type PrepareBatch = (sources: readonly BatchSource[]) => Promise<PreparedBatch>
/** 详情模式仅传入已选路径，offset / limit 以字符计，禁止截断 UTF-16 代理对。 */
export type ReadDeliveryContent = (files: readonly BatchFile[], view: Exclude<DeliveryView, 'summary'>,
  offset: number, limit: number) => Promise<DeliveryContent[]>
/** 调用者持有仓库锁和任务租约。写入前及最后一步后复验，失败抛错触发有条件回滚。 */
export type WriteDeliveryBatch = (root: string, plans: readonly Plan[],
  validate: (written: readonly string[]) => Promise<void>, persist?: () => void) =>
    Promise<DeliveryError | { ok: true; applied: string[]; backupPath?: string }>

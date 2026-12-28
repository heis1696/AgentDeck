// 工作树建树、回收、清扫的对外结果类型。
import type { WorktreeInfo, WorktreeCleanupStatus } from '../../shared/types'
import type { WorktreeBuildMonitorContext } from '../execution/worktree-build-monitor'

export type { WorktreeBuildMonitorContext }

export interface WorktreeCreateResult {
  path: string
  branch: string
  metadata: WorktreeInfo
  /** worktree add 实际采用的超时（ms）——规模自适应档位的观测出口（smoke/UI 说明用） */
  addTimeoutMs?: number
  /** 规模估计的文件数（缓存命中/注入时一并带回；计数失败缺省时不带） */
  fileCount?: number
  /** HEAD 追踪文件总字节数（ls-tree -r -l 估算；无法获取时省略） */
  totalBytes?: number
  /** true = 从复用池换基线获得（秒级，未走全量 worktree add）——观测出口，语义无差别 */
  pooled?: boolean
  /** 稀疏检出结果观测面（调用方落时间线注记用）；无此字段 = 未声明稀疏，全量原行为 */
  sparse?: WorktreeSparseOutcome
  /** 本次建树关联的统一监测器 ID（供调用方取消后同源清理留痕使用） */
  monitorId?: string
}

/** 稀疏检出（docs/WORKTREE-BIG-REPO-PERF.md §6）：applied = cone 范围生效；
 *  fallback = 回落全量（reason 供时间线注记——含被拒目录/失败原因，不静默、不拒单） */
export interface WorktreeSparseOutcome {
  status: 'applied' | 'fallback'
  /** applied 时：生效的目录前缀列表 */
  dirs?: string[]
  /** fallback 时：回落原因 */
  reason?: string
}

/** 回收被拒的归属类原因。判断归属只看这里，不解析 reason 文案。
 *  owner-changed：树已转给别的任务；identity-mismatch：元数据、世代或 .git 指针对不上；
 *  branch-drifted：树已回收，但分支偏离预期基线或受保护而保留。 */
export type WorktreeCleanupCode = 'owner-changed' | 'identity-mismatch' | 'branch-drifted'

export interface WorktreeCleanupResult {
  ok: boolean
  status: WorktreeCleanupStatus
  path: string
  branch?: string
  reason?: string
  code?: WorktreeCleanupCode
  /** 部分成功残留清单（目录已回收但分支/git 注册仍在）：调用方据此记时间线事件，不静默 */
  residue?: string[]
}

export interface WorktreePruneResult {
  repoDir: string
  scanned: number
  removed: string[]
  retained: Array<{ name: string; reason: string }>
  failed: Array<{ name: string; reason: string; ownerTaskId?: string }>
}

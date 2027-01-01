// 复用池的登记状态、归还入池与取用前核验。池登记表只归本文件所有。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { currentProcessIdentity } from '../persistence'
import { runGitWithLockRetry, gitPerfArgs } from './exec'
import {
  worktreePathKey,
  metadataFile,
  sameWorktreePath,
  resolveWorktreeGitDirSync,
  isWithin,
  SYSTEM_SIDECAR_DIRS
} from './paths'
import { probeCurrentBranch } from './repo'
import {
  resolveManagedWorktree,
  writeMetadata,
  readMetadataFile,
  verifyWorktreeGeneration,
  WORKTREE_GENERATION_FILE,
  updateMetadata
} from './worktree-metadata'
import { withRepoRepoolLock } from './locks'
import { isSparseWorktree } from './sparse'
import { REPORTS_DIR_NAME } from './reports'
import { worktreeDirty } from './worktree-remove'

/** 普通仓进程内复用池空闲逐出阈值（4 小时） */
export const WORKTREE_POOL_IDLE_TTL_MS = 4 * 60 * 60 * 1000

/** 大仓进程内复用池空闲逐出阈值（60 分钟，避免 68 GiB 热树长期占盘） */
export const WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS = 60 * 60 * 1000

/** 「目录确已就绪」核验（吞错封死的容错窄门）：合法仓库 + 检出在预期分支 + 无 index.lock 残留。
 *  目录看着像 worktree 但锁还在（孤儿/竞态写手）时绝不放行——放行了，子 agent 的基线回放
 *  就会撞上仍在刷新的 index.lock 活锁（那台机锁连环的第二环）。 */
// ---- worktree 池化复用（大仓派单提速） ----

/** 每仓库池容量。8 万文件级 Unity 仓全量 checkout 要 4-6 分钟；池化后派单只重写基线间
 *  差异文件（秒级）。容量 2 覆盖「同任务并行双队员」常态，第三个起现建，避免长尾占盘。 */
export const WORKTREE_POOL_MAX_PER_REPO = 2

/** 池条目的 owner 标记（非真实任务 id）：元数据/清扫据此识别池资产 */
export const WORKTREE_POOL_OWNER = '.agentdeck-pool'

interface WorktreePoolEntry {
  path: string
  pooledAt: number
  /** 入池时锁定的权威代际凭据（取池/逐出必须与内存凭据一致，绝不反信盘面 sidecar） */
  generationId: string
  /** 入池时锁定的本进程身份凭据 */
  poolProcess: NonNullable<WorktreeInfo['poolProcess']>
}

/** 进程内池：仓库规范键 → (树路径规范键 → { 树真实路径, 入池时间戳 })。会话级资产——重启即空，
 *  留盘池条目由启动清扫按 WORKTREE_POOL_OWNER 归属回收，不依赖任务册记录。
 *  双层键与 worktreePathKey 同源规范化：别名写法读写同一份登记。 */
export const worktreePoolByRepo = new Map<string, Map<string, WorktreePoolEntry>>()

function poolFor(repoRoot: string): Map<string, WorktreePoolEntry> {
  const key = worktreePathKey(repoRoot)
  let pool = worktreePoolByRepo.get(key)
  if (!pool) {
    pool = new Map<string, WorktreePoolEntry>()
    worktreePoolByRepo.set(key, pool)
  }
  return pool
}

/** 测试出口：清空进程内池 */
export function clearWorktreePool(): void {
  worktreePoolByRepo.clear()
}

/** 测试出口：指定仓库当前池内条目快照（只读，树真实路径）——并发归池容量守卫的观测面。
 *  仓库参数按规范化键查找：别名写法命中的是同一个池。 */
export function worktreePoolEntriesForTest(repoDir: string): string[] {
  const pool = worktreePoolByRepo.get(worktreePathKey(repoDir))
  return pool ? [...pool.values()].map((entry) => entry.path) : []
}

/** 树当前是否为活跃池条目（进程内池登记为准，路径键折叠别名）：delegate 集成段判断
 *  「子单终态已提前归池」的权威依据——登记先于 store 落盘，store 里的 cleanupStatus
 *  可能带着崩溃窗的滞后，池登记本身就是 releaseWorktreeToPool 的同一事实源。 */
export function worktreeInPool(repoDir: string, wtDir: string): boolean {
  const pool = worktreePoolByRepo.get(worktreePathKey(repoDir))
  return !!pool && pool.has(worktreePathKey(wtDir))
}

/** 树当前 sidecar 元数据登记的 owner 任务 id（缺失/非托管路径返回 null）：delegate 集成段
 *  判断「这棵树仍归属本单」用——归池前移后子单的 workdir 可能已指向被后续派单复用的树
 *  （池复用改写 owner），此时对本单的任何落盘/回收动作都必须让位。 */
export async function worktreeOwnerTaskId(wtDir: string): Promise<string | null> {
  const resolved = await resolveManagedWorktree(wtDir)
  return resolved?.metadata?.ownerTaskId ?? null
}

/** 归还入池：detach HEAD（同提交零文件重写，解除分支检出占用——否则调用方随后的
 *  分支删除会被 "used by worktree" 拒绝）。分支删除不在此做：归调用方决策（集成完成
 *  路径自行 deleteBranch 并跟踪失败；集成分支等保留分支不受影响）→ 元数据改挂池
 *  owner 并登记路径。目录与 git 注册保留。任何一步失败返回 false，调用方回落常规
 *  移除路径——归池是加速捷径，不改变回收语义。
 *  容量判定（check-then-add）整体持仓库级归池锁：同仓不同树的并发 reclaim(repool)
 *  各自只持自己的路径锁，若 check 不在仓级互斥，三棵并发归还都会在彼此 detach 的
 *  await 窗口里读到 pool.size < 上限而全部入池，击穿 WORKTREE_POOL_MAX_PER_REPO。
 *  锁序恒为 worktree 路径锁 → 仓库归池锁（本锁只在已持路径锁的 reclaim 上下文获取，
 *  持锁期间不再等任何路径锁；acquire 侧的 pool.delete 只缩不涨，不参与本锁），
 *  无反向等待不成死锁环。失败路径（容量满/detach 失败/元数据写失败）都不登记池条目
 *  ——无预占即无需回滚，不占死容量，后续归还与复用照常。 */
export async function releaseWorktreeToPool(
  repoDir: string,
  wtDir: string,
  branch: string,
  metadata?: WorktreeInfo | null,
  detachTimeoutMs = 30000,
  guards?: {
    beforeDetach: () => Promise<string | null>
    beforeRegister: () => Promise<string | null>
    beforeWrite: () => string | null
  }
): Promise<'pooled' | 'fallback' | 'unconfirmed-kill' | { blocked: string } | { failed: string }> {
  const root = path.resolve(repoDir)
  return withRepoRepoolLock(root, async () => {
    // 稀疏树入池（二期）：生效范围已记录在元数据（sparseDirs）才可入池——池条目记录稀疏
    // 范围，复用侧按范围匹配（同范围秒级换基线/异范围重设增量物化）；范围未知的稀疏树
    // （一期遗留/异常路径形态）一律不入池走常规回收（一期护栏保留为兜底）
    const sparse = await isSparseWorktree(wtDir)
    if (sparse && !metadata?.sparseDirs?.length) return 'fallback'
    const pool = poolFor(root)
    if (pool.size >= WORKTREE_POOL_MAX_PER_REPO || pool.has(worktreePathKey(wtDir)) || !metadata?.generationId) return 'fallback'
    const detached = await runGitWithLockRetry(wtDir, [...gitPerfArgs(false), 'switch', '--detach'], detachTimeoutMs, undefined, true, guards?.beforeDetach)
    if (detached.guardBlocked) return { blocked: detached.guardBlocked }
    if (detached.treeKillConfirmed === false) return 'unconfirmed-kill'
    if (!detached.ok) return 'fallback'
    if (guards) {
      // 异步盘面探测结束后，写池侧车前同步终检，避免使用探测期间已换主的记录。
      const blocked = (await guards.beforeRegister()) ?? guards.beforeWrite()
      if (blocked) return { blocked }
    }
    const now = Date.now()
    const poolProcess = currentProcessIdentity()
    try {
      writeMetadata({
        ownerTaskId: WORKTREE_POOL_OWNER,
        poolProcess,
        generationId: metadata.generationId,
        repoDir: root,
        path: wtDir,
        branch,
        baseSha: metadata?.baseSha ?? '',
        createdAt: now,
        cleanupStatus: 'pooled',
        cleanupReason: 'idle in worktree pool awaiting reuse',
        // 稀疏生效范围随条目入池（复用侧范围匹配的唯一依据）
        ...(sparse && metadata.sparseDirs?.length ? { sparseDirs: metadata.sparseDirs } : {})
      })
    } catch (error) {
      if (guards) return { failed: `could not write pool metadata: ${error instanceof Error ? error.message : String(error)}` }
      return 'fallback'
    }
    pool.set(worktreePathKey(wtDir), { path: wtDir, pooledAt: now, generationId: metadata.generationId, poolProcess })
    return 'pooled'
  })
}

/** 池条目取用前置身份与代际核验（I16）：
 *  以入池内存凭据（generationId + poolProcess）为准，同时核对磁盘 sidecar 的 WORKTREE_POOL_OWNER、
 *  cleanupStatus==='pooled'、路径一致性、盘面 generation 标记及 HEAD 仍处于 detached 态；
 *  原地换代/换主时 canMarkSidecarFailed=false，严禁覆写新主 sidecar 或对新树执行 clean/evict。 */
export async function verifyPoolEntryForAcquisition(
  root: string,
  entry: WorktreePoolEntry
): Promise<{
  ok: boolean
  metadata: WorktreeInfo | null
  generationId?: string
  canMarkSidecarFailed: boolean
  reason?: string
}> {
  const wtPath = entry.path
  const poolMetadata = readMetadataFile(metadataFile(root, path.basename(wtPath)))
  if (!poolMetadata) {
    return { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目元数据缺失' }
  }
  const sameOwnerAndGen = poolMetadata.ownerTaskId === WORKTREE_POOL_OWNER
    && poolMetadata.generationId === entry.generationId
    && sameWorktreePath(poolMetadata.repoDir, root)
    && sameWorktreePath(poolMetadata.path, wtPath)
  if (!sameOwnerAndGen) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目归属或代际已变更（期望 ${WORKTREE_POOL_OWNER}/${entry.generationId}，实际 ${poolMetadata.ownerTaskId}/${poolMetadata.generationId || 'none'}）`
    }
  }
  if (poolMetadata.cleanupStatus !== 'pooled') {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目状态已偏离 pooled（当前 ${poolMetadata.cleanupStatus ?? 'unknown'}）`
    }
  }
  const proc = poolMetadata.poolProcess
  if (!proc
    || proc.pid !== entry.poolProcess.pid
    || proc.instance !== entry.poolProcess.instance) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: '池条目所属进程身份与入池凭据不一致'
    }
  }
  const generationProblem = await verifyWorktreeGeneration(root, wtPath, entry.generationId)
  if (generationProblem) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: generationProblem }
  }
  const branchProbe = await probeCurrentBranch(wtPath)
  if (!branchProbe.ok) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目 HEAD 状态不可核验：${branchProbe.reason ?? 'unknown'}` }
  }
  if (branchProbe.branch && branchProbe.branch !== 'HEAD') {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目已附着分支 ${branchProbe.branch}（非 detached 池态），保留现场` }
  }
  return { ok: true, metadata: poolMetadata, generationId: entry.generationId, canMarkSidecarFailed: true }
}

/** 零 await 同步终检：在出池与首次写操作（git clean）之间零异步窗口复核磁盘 sidecar、代际标记、HEAD detached 状态与仓库归属，
 *  彻底封堵异步探测（probeCurrentBranch / isSparseWorktree）期间原地 G1→detached G2 换代导致的误清未跟踪文件。 */
export function verifyPoolEntryDiskSync(
  root: string,
  entry: WorktreePoolEntry
): { ok: boolean; metadata: WorktreeInfo | null; generationId?: string; canMarkSidecarFailed: boolean; reason?: string } {
  const wtPath = entry.path
  const poolMetadata = readMetadataFile(metadataFile(root, path.basename(wtPath)))
  if (!poolMetadata) {
    return { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目元数据缺失' }
  }
  const sameOwnerAndGen = poolMetadata.ownerTaskId === WORKTREE_POOL_OWNER
    && poolMetadata.generationId === entry.generationId
    && sameWorktreePath(poolMetadata.repoDir, root)
    && sameWorktreePath(poolMetadata.path, wtPath)
  if (!sameOwnerAndGen) {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目归属或代际已变更（期望 ${WORKTREE_POOL_OWNER}/${entry.generationId}，实际 ${poolMetadata.ownerTaskId}/${poolMetadata.generationId || 'none'}）`
    }
  }
  if (poolMetadata.cleanupStatus !== 'pooled') {
    return {
      ok: false,
      metadata: poolMetadata,
      canMarkSidecarFailed: false,
      reason: `池条目状态已偏离 pooled（当前 ${poolMetadata.cleanupStatus ?? 'unknown'}）`
    }
  }
  const proc = poolMetadata.poolProcess
  if (!proc || proc.pid !== entry.poolProcess.pid || proc.instance !== entry.poolProcess.instance) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目所属进程身份与入池凭据不一致' }
  }
  const expectedRepoGitDir = resolveWorktreeGitDirSync(root)
  const wtGitDir = resolveWorktreeGitDirSync(wtPath)
  if (!expectedRepoGitDir || !wtGitDir) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目缺少有效 .git 指针' }
  }
  if (!isWithin(path.join(expectedRepoGitDir, 'worktrees'), wtGitDir)) {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目 .git 管理目录超出当前仓库范围' }
  }
  try {
    const commonRaw = fs.readFileSync(path.join(wtGitDir, 'commondir'), 'utf8').trim()
    if (!commonRaw) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目缺少有效 commondir 实盘证据' }
    }
    const resolvedCommon = path.resolve(wtGitDir, commonRaw)
    if (!sameWorktreePath(resolvedCommon, expectedRepoGitDir)) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: '池条目 .git 指向已偏离当前仓库' }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目 commondir 不可核验' }
  }
  try {
    const actualGen = fs.readFileSync(path.join(wtGitDir, WORKTREE_GENERATION_FILE), 'utf8').trim()
    if (!actualGen || actualGen !== entry.generationId) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: false, reason: `池条目磁盘代际已变更（期望 ${entry.generationId}，实际 ${actualGen || 'none'}）` }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目磁盘代际文件不可读' }
  }
  try {
    const headRaw = fs.readFileSync(path.join(wtGitDir, 'HEAD'), 'utf8').trim()
    if (!/^[0-9a-f]{40,64}$/i.test(headRaw)) {
      return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: `池条目 HEAD 非有效 detached OID（${headRaw || 'empty'}），保留现场` }
    }
  } catch {
    return { ok: false, metadata: poolMetadata, canMarkSidecarFailed: true, reason: '池条目 HEAD 不可读' }
  }
  return { ok: true, metadata: poolMetadata, generationId: entry.generationId, canMarkSidecarFailed: true }
}

/** 池条目换基线/切分支未成功时的现场保护检查：
 *  若热树已附着未经本次成功创建证明的分支、存在未提交改动或代际变化，严禁 force 逐出删目录，必须脱池保留现场。 */
export async function probePoolSwitchFailurePreservation(root: string, wtPath: string, generationId: string): Promise<string | null> {
  const genProblem = await verifyWorktreeGeneration(root, wtPath, generationId)
  if (genProblem) return genProblem
  const branchProbe = await probeCurrentBranch(wtPath)
  if (!branchProbe.ok) return `无法核验当前分支状态（${branchProbe.reason ?? 'unknown'}）`
  if (branchProbe.branch && branchProbe.branch !== 'HEAD') return `热树已附着未经本次成功创建证明的分支 ${branchProbe.branch}`
  const dirt = await worktreeDirty(wtPath)
  if (!dirt.ok) return '无法核验热树工作区干净状态'
  if (dirt.dirty) return '热树存在未提交改动'
  return null
}

/** 池损坏条目脱池留痕：代际校验失败（或元数据缺世代）的原目录不再静默出池——
 *  sidecar 元数据改挂 failed + 待人工处置原因（重启清扫按既有 pooled-owner 流程
 *  识别，failed 记录随 failed 清单上报并附处置记录），目录与注册一律不动
 *  （fail-closed 保留现场，绝不代人工强删）；时间线出口即时通知派单方
 *  （noteOwnerTaskId = 触发复用的请求方任务，损坏发生在它的派单路径上）。 */
export async function retainUnverifiablePoolEntry(
  root: string,
  wtPath: string,
  metadata: WorktreeInfo | null,
  problem: string,
  noteOwnerTaskId: string | undefined,
  notify?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void,
  expectedEntry?: Pick<WorktreePoolEntry, 'generationId' | 'poolProcess'>
): Promise<void> {
  const reason = `池条目复用时代际校验失败脱池待人工处置：${problem}；目录与注册保留现场`
  if (metadata) {
    // H3（I16）：落盘前重读磁盘最新 sidecar，确认仍属于原池 owner、pooled 状态、入池 generationId 与 poolProcess；
    // 若 switch 执行期间已被原地换代为 G2，绝不用缓存的 G1 metadata 覆写 G2 侧车，仅走外部审计通知。
    const expectedGen = expectedEntry?.generationId ?? metadata.generationId
    const expectedProc = expectedEntry?.poolProcess ?? metadata.poolProcess
    const live = readMetadataFile(metadataFile(root, path.basename(wtPath)))
    const liveStillSamePoolEntry = Boolean(
      live
      && live.ownerTaskId === WORKTREE_POOL_OWNER
      && live.cleanupStatus === 'pooled'
      && expectedGen
      && live.generationId === expectedGen
      && sameWorktreePath(live.repoDir, root)
      && sameWorktreePath(live.path, wtPath)
      && (!expectedProc || (
        live.poolProcess
        && live.poolProcess.pid === expectedProc.pid
        && live.poolProcess.instance === expectedProc.instance
      ))
    )
    if (liveStillSamePoolEntry && live) {
      try { updateMetadata(live, { cleanupStatus: 'failed', cleanupReason: reason }) } catch { /* 标记失败不掩盖主失败，时间线照发 */ }
    }
  }
  try { notify?.({ name: path.basename(wtPath), reason: `${reason}（仓库 ${root}）`, ownerTaskId: noteOwnerTaskId }) } catch { /* 出口失败不掩盖主流程 */ }
}

/** 池复用清理的 pathspec 豁免只保托管资产（.agentdeck-worktrees 嵌套托管树）——
 *  报告目录（.agentdeck-reports）不豁免：换基线复用即换任务，上一任务的报告内容
 *  必须随 clean -x 离场（目录本身由复用路径清后重建保约定），旧任务文件不得泄入
 *  新子单目录。 */
export function managedAssetPathspecExcludes(): string[] {
  return SYSTEM_SIDECAR_DIRS.filter((dir) => dir !== REPORTS_DIR_NAME).flatMap((dir) => [`:(exclude,glob)**/${dir}/**`])
}

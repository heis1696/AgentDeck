// 从复用池取树换基线或换分支，以及空闲条目的逐出与清空。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import type { WorktreeBuildController } from '../execution/worktree-build-monitor'
import type { WorktreeCreateResult, WorktreeCleanupResult } from './types'
import { runGit, gitPerfArgs, readOnlyGitEnv } from './exec'
import type { GitCommandResult } from './exec'
import { worktreePathKey } from './paths'
import { branchExists, isGitRepo, repositoryRoot, isBranchCheckedOut } from './repo'
import { writeMetadata, resolveManagedWorktree, verifyWorktreeGeneration } from './worktree-metadata'
import { planGitOpTimeout, checkoutProgressWatch, checkoutWorkersArgs, isLargeRepo } from './scale'
import { withWorktreePathLock } from './locks'
import { isSparseWorktree, sparseCheckoutList, sameSparseDirs, runSparseSetCone } from './sparse'
import { REPORTS_DIR_NAME } from './reports'
import { deleteBranchAtExpectedSha } from './worktree-remove'
import {
  worktreePoolByRepo,
  verifyPoolEntryForAcquisition,
  retainUnverifiablePoolEntry,
  WORKTREE_POOL_OWNER,
  probePoolSwitchFailurePreservation,
  managedAssetPathspecExcludes,
  WORKTREE_POOL_IDLE_TTL_MS,
  WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS,
  verifyPoolEntryDiskSync
} from './pool-state'
import { isForeignWorktree, reclaimWorktreeUnlocked } from './reclaim'

/** 从池里取一棵复用：clean -ffdx（保留系统目录）→ switch -c <新分支> <基线>（只重写差异文件）
 *  → status 自洽核验（脏则 reset --hard 兜底一次）。任何一步失败都逐出该条目并返回 null，
 *  调用方回落全量 worktree add——池永远是加速捷径而非正确性依赖，复用失败不改变派单语义。
 *  switch/reset 沿用建树的规模自适应超时与进程树击杀通道（病态大差异下同样受控）。
 *  代际校验失败的条目走 retainUnverifiablePoolEntry 留痕后返回 null，不参与复用。
 *  onPoolMiss（归池可观测性）：池空/条目逐出都带具名原因回传，供调用方落时间线。
 *  稀疏感知（二期）：requestedSparseDirs 声明本单范围——同范围条目秒级 switch -c 换基线
 *  （cone 原样生效）；范围漂移/异范围条目换基线后 `sparse-checkout set` 重设并增量物化
 *  （秒-分钟级）；稀疏↔全量永不混用（全量条目不交稀疏单、稀疏条目不交全量单，范围未知
 *  的稀疏条目按一期护栏逐出）。 */
type PoolAcquireOutcome =
  | { status: 'reused'; result: WorktreeCreateResult }
  | { status: 'miss'; tried?: boolean }
  | { status: 'aborted'; reason: string }

type PoolBranchAcquireOutcome =
  | { status: 'reused'; result: WorktreeCreateResult }
  | { status: 'miss'; tried?: boolean; stopScanning?: boolean }
  | { status: 'occupied'; reason: string }
  | { status: 'aborted'; reason: string }

export const BRANCH_CHECKED_OUT_ERR_RE = /already used by worktree|already checked out/i

export async function acquirePooledWorktree(
  repoDir: string,
  name: string,
  branch: string,
  baseSha: string,
  ownerTaskId: string,
  timeoutMs: number,
  notifyUnverifiable?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void,
  onPoolMiss?: (reason: string) => void,
  requestedSparseDirs?: readonly string[],
  controller?: WorktreeBuildController
): Promise<PoolAcquireOutcome> {
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  const root = path.resolve(repoDir)
  const sparseRequest = !!requestedSparseDirs?.length
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) {
    onPoolMiss?.('池内无空闲树')
    return { status: 'miss', tried: false }
  }
  const misses: string[] = []
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  for (const poolEntry of [...pool.values()]) {
    if (controller?.aborted) {
      return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
    }
    const wtPath = poolEntry.path
    const entryKey = worktreePathKey(wtPath)
    const outcome = await withWorktreePathLock<PoolAcquireOutcome>(wtPath, async () => {
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      if (!pool.has(entryKey)) return { status: 'miss' }
      const verified = await verifyPoolEntryForAcquisition(root, poolEntry)
      if (!verified.ok || !verified.generationId || !verified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(
          root,
          wtPath,
          verified.canMarkSidecarFailed ? verified.metadata : null,
          verified.reason ?? '池条目身份或代际校验失败',
          ownerTaskId,
          notifyUnverifiable
        )
        misses.push(`${path.basename(wtPath)} ${verified.reason ?? '代际校验失败'}`)
        return { status: 'miss' }
      }
      const poolMetadata = verified.metadata
      const generationId = verified.generationId
      const evict = async (deleteRequestedBranch = false, forceEvict = true): Promise<{ cleaned: boolean; ownership: 'owned' | 'foreign' | 'unverifiable'; residue: string[] }> => {
        // 项1 + I16 归属拒收即停：逐出先核验本人池归属与入池代际并回收目录；若代际/归属拒收或回收未成功（!rec.ok），
        // 立即停止并绝不补删请求分支；仅归属确认回收成功且确由本次创建分支时，走带预期 baseSha 的原子条件删除（含 checkout 守卫）。
        const rec = await reclaimWorktreeUnlocked(wtPath, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId })
          .catch((): WorktreeCleanupResult => ({ ok: false, status: 'failed', path: wtPath, reason: 'reclaim threw', residue: [`目录 ${wtPath}`] }))
        if (!rec.ok) {
          const residue = [...(rec.residue ?? [`目录 ${wtPath}`])]
          if (deleteRequestedBranch && (await branchExists(root, branch))) {
            residue.push(`分支 ${branch}（目录归属/回收未确认，分支保留）`)
          }
          return { cleaned: false, ownership: isForeignWorktree(rec) ? 'foreign' : 'unverifiable', residue }
        }
        const residue = [...(rec.residue ?? [])]
        if (deleteRequestedBranch) {
          const del = await deleteBranchAtExpectedSha(root, branch, baseSha)
          if (!del.ok && (await branchExists(root, branch))) residue.push(`分支 ${branch}`)
        }
        return { cleaned: residue.length === 0, ownership: 'owned', residue }
      }
      const handleAbortedStep = async (stepName: string, stepRes: GitCommandResult, branchCreated: boolean, preserveCheckOnUnprovenSwitch = false): Promise<PoolAcquireOutcome> => {
        const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller?.abortDecision?.reasonCode ?? 'user-stop'}）`
        if (stepRes.treeKillConfirmed === false) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId, notifyUnverifiable)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: [`目录 ${wtPath}`, ...(branchCreated && (await branchExists(root, branch)) ? [`分支 ${branch}`] : [])],
            summary: `复用池${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
          })
          return { status: 'aborted', reason: `复用池${stepName}${why}且进程树未确认终止` }
        }
        if (preserveCheckOnUnprovenSwitch && !branchCreated) {
          const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
          if (preserveReason) {
            await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId, notifyUnverifiable)
            controller?.reportCleanupVerification({
              cleaned: false,
              ownership: 'foreign',
              residue: [`目录 ${wtPath}`, ...(await branchExists(root, branch) ? [`分支 ${branch}`] : [])],
              summary: `复用池${stepName}${why}时现场已附着未证明分支或存在未提交改动（${preserveReason}），保留目录与分支`
            })
            return { status: 'aborted', reason: `复用池${stepName}${why}（现场已变动，保留目录）` }
          }
        }
        const ev = await evict(branchCreated, !preserveCheckOnUnprovenSwitch || branchCreated)
        controller?.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: ev.ownership,
          residue: ev.residue,
          summary: ev.ownership !== 'owned'
            ? `复用池${stepName}${why}后归属核验拒收，停止删除并保留现场：${ev.residue.join('、')}`
            : ev.cleaned
              ? `复用池${stepName}${why}后已核验本人归属并回收工作树，无残留`
              : `复用池${stepName}${why}后已尝试回收，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `复用池${stepName}${why}` }
      }
      if (!(await isGitRepo(wtPath))) { pool.delete(entryKey); await evict(); misses.push(`${path.basename(wtPath)} 非 Git 仓库`); return { status: 'miss' } }
      // 稀疏感知匹配：稀疏↔全量不混用；但稀疏请求遇到全量热树时保留该全量热树在池内，
      // 不把 68 GiB 全量热树白白删掉；全量请求遇到稀疏树或范围未知稀疏树照旧逐出。
      const entrySparse = await isSparseWorktree(wtPath)
      const entryDirs = poolMetadata?.sparseDirs?.length ? poolMetadata.sparseDirs : undefined
      if (sparseRequest && !entrySparse) {
        misses.push(`${path.basename(wtPath)} 为全量树，本单声明稀疏（保留全量热树）`)
        return { status: 'miss' }
      }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      pool.delete(entryKey)
      if (!sparseRequest) {
        if (entrySparse) {
          await evict()
          misses.push(`${path.basename(wtPath)} 带稀疏配置（${entryDirs ? `范围 ${entryDirs.join('、')}` : '范围未知'}，本单全量——稀疏↔全量不混用）`)
          return { status: 'miss' }
        }
      } else if (!entryDirs) {
        await evict()
        misses.push(`${path.basename(wtPath)} 稀疏范围未记录，本单声明稀疏（稀疏↔全量不混用）`)
        return { status: 'miss' }
      }
      // 项5：清理豁免只保托管资产（managedAssetPathspecExcludes）——共享同一父 controller，零双裁决者
      const cleanWatch = controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理旧文件' }) : undefined
      const cleaned = await runGit(wtPath, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
      if (cleaned.timedOut || cleaned.aborted || controller?.aborted) {
        return handleAbortedStep('清理', cleaned, false)
      }
      if (!cleaned.ok) { await evict(); misses.push(`${path.basename(wtPath)} 清理失败`); return { status: 'miss' } }
      try {
        fs.rmSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true, force: true })
        fs.mkdirSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true })
      } catch { /* 非阻塞：clean 已兜底带走旧内容 */ }
      if (controller?.aborted) {
        const ev = await evict(false)
        controller.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: 'owned',
          residue: ev.residue,
          summary: ev.cleaned ? '复用池换基线前中止，已回收热树且无残留' : `复用池换基线前中止，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const switched = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', '-c', branch, baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池切换基线' }))
      // I16 分支创建证据：检出状态不等于创建权（并发方可能在同一热树创建并检出同基线同名分支）；
      // switch -c 超时、中止或失败时无独立创建凭据，一律保守保留分支（branchCreated=false）；
      // 仅当本次 switch -c 正常 exit 0 成功创建分支后，后续撤权/失败才允许按预期 baseSha 原子回收分支。
      const switchSucceeded = switched.ok && !switched.timedOut && !switched.aborted
      if (switched.timedOut || switched.aborted || controller?.aborted) {
        return handleAbortedStep('换基线', switched, switchSucceeded, true)
      }
      if (!switched.ok) {
        // I16 失败切换目录保护：若热树已附着未经本次成功创建证明的分支或存在未提交改动，严禁 force 逐出删目录，脱池保留现场
        const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
        if (preserveReason) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `换基线失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId, notifyUnverifiable)
          misses.push(`${path.basename(wtPath)} 换基线失败且现场已变动（保留目录）`)
          return { status: 'miss' }
        }
        await evict(false, false)
        misses.push(`${path.basename(wtPath)} 换基线失败`)
        return { status: 'miss' }
      }
      // 稀疏条目：换基线后 cone 对表请求范围——共享同一父 controller
      if (sparseRequest) {
        const current = await sparseCheckoutList(wtPath)
        if (controller?.aborted) return handleAbortedStep('稀疏范围检查', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
        if (!current || !sameSparseDirs(current, requestedSparseDirs!)) {
          const set = await runSparseSetCone(wtPath, requestedSparseDirs!, removeTimeout, controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池重设稀疏范围' }) : undefined)
          if (set.timedOut || set.aborted || controller?.aborted) {
            return handleAbortedStep('重设稀疏范围', set, true)
          }
          if (!set.ok) { await evict(true); misses.push(`${path.basename(wtPath)} 稀疏范围重设失败`); return { status: 'miss' } }
        }
      }
      let settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
      if (controller?.aborted) return handleAbortedStep('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
      if (!settled.ok || settled.stdout.trim()) {
        const resetRes = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置工作树' }))
        if (resetRes.timedOut || resetRes.aborted || controller?.aborted) {
          return handleAbortedStep('重置工作树', resetRes, true)
        }
        if (!resetRes.ok) {
          await evict(true)
          misses.push(`${path.basename(wtPath)} 换基线后重置失败`)
          return { status: 'miss' }
        }
        settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
        if (controller?.aborted) return handleAbortedStep('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
        if (!settled.ok || settled.stdout.trim()) { await evict(true); misses.push(`${path.basename(wtPath)} 换基线后状态不自洽`); return { status: 'miss' } }
      }
      if (controller?.aborted) return handleAbortedStep('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true }, true)
      const metadata: WorktreeInfo = {
        ownerTaskId,
        generationId,
        poolLeaseId: randomUUID(),
        repoDir: root,
        path: wtPath,
        branch,
        baseSha,
        createdAt: Date.now(),
        cleanupStatus: 'active',
        ...(sparseRequest ? { sparseDirs: [...requestedSparseDirs!] } : {})
      }
      try { writeMetadata(metadata) } catch { await evict(true); misses.push(`${path.basename(wtPath)} 元数据写入失败`); return { status: 'miss' } }
      return {
        status: 'reused',
        result: {
          path: wtPath,
          branch,
          metadata,
          pooled: true,
          ...(controller ? { monitorId: controller.monitorId } : {}),
          ...(sparseRequest ? { sparse: { status: 'applied' as const, dirs: [...requestedSparseDirs!] } } : {})
        }
      }
    })
    if (outcome.status === 'reused' || outcome.status === 'aborted') return outcome
  }
  onPoolMiss?.(`池内 ${misses.length} 条均不可复用：${misses.join('；')}`)
  return { status: 'miss', tried: true }
}

/** 逐出超过空闲 TTL 的进程内池条目：释放磁盘而不删上一任务待集成分支 */
export async function evictIdlePoolEntries(
  normalMaxIdleMs = WORKTREE_POOL_IDLE_TTL_MS,
  largeRepoMaxIdleMs = WORKTREE_POOL_LARGE_REPO_IDLE_TTL_MS,
  now = Date.now()
): Promise<{ evicted: string[]; failed: string[] }> {
  const evicted: string[] = []
  const failed: string[] = []
  for (const [, pool] of [...worktreePoolByRepo.entries()]) {
    for (const [entryKey, entry] of [...pool.entries()]) {
      const wtPath = entry.path
      const outcome = await withWorktreePathLock(wtPath, async () => {
        const current = pool.get(entryKey)
        if (!current) return 'skip' as const
        const resolved = await resolveManagedWorktree(wtPath)
        const repoDir = resolved?.repoDir
        const large = repoDir ? await isLargeRepo(repoDir) : false
        const ttl = large ? largeRepoMaxIdleMs : normalMaxIdleMs
        if (ttl > 0 && now - current.pooledAt < ttl) return 'skip' as const
        pool.delete(entryKey)
        if (!repoDir) return 'failed' as const
        // H2（I16）：TTL 逐出复用完整池身份守卫（owner/pooled/poolProcess/入池 generationId/detached HEAD），
        // 并在 removeWorktreeDir 每次尝试前维持该约束；已附着分支、含未提交改动或身份变化时脱池保留绝不强删。
        const verified = await verifyPoolEntryForAcquisition(repoDir, current)
        if (!verified.ok) {
          await retainUnverifiablePoolEntry(
            repoDir,
            wtPath,
            verified.canMarkSidecarFailed ? verified.metadata : null,
            verified.reason ?? 'TTL 逐出前池条目身份或状态已变化',
            undefined,
            undefined,
            current
          )
          return 'failed' as const
        }
        const reclaimed = await reclaimWorktreeUnlocked(wtPath, {
          force: false,
          expectedOwnerTaskId: WORKTREE_POOL_OWNER,
          expectedGenerationId: current.generationId,
          beforeRemoveAttempt: async () => {
            const again = await verifyPoolEntryForAcquisition(repoDir, current)
            return again.ok ? null : (again.reason ?? 'pool entry identity or detached state changed before TTL eviction')
          }
        })
        return reclaimed.ok ? 'evicted' as const : 'failed' as const
      })
      if (outcome === 'evicted') evicted.push(wtPath)
      else if (outcome === 'failed') failed.push(wtPath)
    }
  }
  return { evicted, failed }
}

/** 清空全部（或指定仓库的）进程内空闲池并回收目录（绝不删上一任务成果分支） */
export async function drainWorktreePool(repoDir?: string): Promise<{ evicted: string[]; failed: string[] }> {
  if (!repoDir) return evictIdlePoolEntries(0, 0)
  const root = (await repositoryRoot(repoDir)) ?? path.resolve(repoDir)
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) return { evicted: [], failed: [] }
  const evicted: string[] = []
  const failed: string[] = []
  for (const [entryKey, entry] of [...pool.entries()]) {
    const wtPath = entry.path
    const outcome = await withWorktreePathLock(wtPath, async () => {
      const current = pool.get(entryKey)
      if (!current) return 'skip' as const
      pool.delete(entryKey)
      // H2（I16）：手动排空复用完整池身份守卫（owner/pooled/poolProcess/入池 generationId/detached HEAD），
      // 并在 removeWorktreeDir 每次尝试前维持该约束；已附着分支、含未提交改动或身份变化时脱池保留绝不强删。
      const verified = await verifyPoolEntryForAcquisition(root, current)
      if (!verified.ok) {
        await retainUnverifiablePoolEntry(
          root,
          wtPath,
          verified.canMarkSidecarFailed ? verified.metadata : null,
          verified.reason ?? '排空池前池条目身份或状态已变化',
          undefined,
          undefined,
          current
        )
        return 'failed' as const
      }
      const reclaimed = await reclaimWorktreeUnlocked(wtPath, {
        force: false,
        expectedOwnerTaskId: WORKTREE_POOL_OWNER,
        expectedGenerationId: current.generationId,
        beforeRemoveAttempt: async () => {
          const again = await verifyPoolEntryForAcquisition(root, current)
          return again.ok ? null : (again.reason ?? 'pool entry identity or detached state changed before drain')
        }
      })
      return reclaimed.ok ? 'evicted' as const : 'failed' as const
    })
    if (outcome === 'evicted') evicted.push(wtPath)
    else if (outcome === 'failed') failed.push(wtPath)
  }
  return { evicted, failed }
}

export async function acquirePooledTreeForBranch(
  root: string,
  branch: string,
  baseSha: string,
  ownerTaskId: string,
  timeoutMs: number,
  controller?: WorktreeBuildController
): Promise<PoolBranchAcquireOutcome> {
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  const checked = await isBranchCheckedOut(root, branch)
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  if (checked.ok && checked.checkedOut) {
    return { status: 'occupied', reason: `分支 ${branch} 已被其他工作树检出` }
  }
  if (!checked.ok) return { status: 'miss' }
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  if (!pool || !pool.size) return { status: 'miss' }
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')
  if (controller?.aborted) {
    return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
  }
  for (const entry of [...pool.values()]) {
    if (controller?.aborted) {
      return { status: 'aborted', reason: `池复用已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
    }
    const wtPath = entry.path
    const entryKey = worktreePathKey(wtPath)
    const outcome = await withWorktreePathLock<PoolBranchAcquireOutcome>(wtPath, async () => {
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      if (!pool.has(entryKey)) return { status: 'miss' }
      const verified = await verifyPoolEntryForAcquisition(root, entry)
      if (!verified.ok || !verified.generationId || !verified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(root, wtPath, verified.canMarkSidecarFailed ? verified.metadata : null, verified.reason ?? '池条目身份或代际校验失败', ownerTaskId)
        return { status: 'miss' }
      }
      const poolMetadata = verified.metadata
      const generationId = verified.generationId
      if (!(await isGitRepo(wtPath))) return { status: 'miss' }
      if (await isSparseWorktree(wtPath)) return { status: 'miss' }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const preWriteVerified = pool.has(entryKey)
        ? await verifyPoolEntryForAcquisition(root, entry)
        : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已在写前移出' }
      if (controller?.aborted) {
        return { status: 'aborted', reason: `池复用前已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
      }
      const syncVerified = preWriteVerified.ok && pool.has(entryKey)
        ? verifyPoolEntryDiskSync(root, entry)
        : preWriteVerified
      if (!syncVerified.ok || !syncVerified.generationId || !syncVerified.metadata) {
        pool.delete(entryKey)
        await retainUnverifiablePoolEntry(root, wtPath, syncVerified.canMarkSidecarFailed ? syncVerified.metadata : null, syncVerified.reason ?? '写前池代际复验失败', ownerTaskId)
        return { status: 'miss' }
      }
      pool.delete(entryKey)
      const evict = async (forceEvict = true): Promise<{ cleaned: boolean; residue: string[] }> => {
        const rec = await reclaimWorktreeUnlocked(wtPath, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId }).catch(() => ({ ok: false, residue: [`目录 ${wtPath}`] }))
        const residue = [...(rec.residue ?? (!rec.ok ? [`目录 ${wtPath}`] : []))]
        return { cleaned: residue.length === 0, residue }
      }
      const handleAbortedStep = async (stepName: string, stepRes: GitCommandResult, preserveCheckOnFailedSwitch = false): Promise<PoolBranchAcquireOutcome> => {
        const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller?.abortDecision?.reasonCode ?? 'user-stop'}）`
        if (stepRes.treeKillConfirmed === false) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: [`目录 ${wtPath}`],
            summary: `复用池${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
          })
          return { status: 'aborted', reason: `复用池${stepName}${why}且进程树未确认终止` }
        }
        if (preserveCheckOnFailedSwitch && !(stepRes.ok && !stepRes.timedOut && !stepRes.aborted)) {
          const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
          if (preserveReason) {
            await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
            controller?.reportCleanupVerification({
              cleaned: false,
              ownership: 'foreign',
              residue: [`目录 ${wtPath}`],
              summary: `复用池${stepName}${why}时现场已变动（${preserveReason}），保留目录`
            })
            return { status: 'aborted', reason: `复用池${stepName}${why}（现场已变动，保留目录）` }
          }
        }
        const ev = await evict(!preserveCheckOnFailedSwitch)
        controller?.reportCleanupVerification({
          cleaned: ev.cleaned,
          ownership: 'owned',
          residue: ev.residue,
          summary: ev.cleaned
            ? `复用池${stepName}${why}后已核验本人归属并回收工作树，无残留`
            : `复用池${stepName}${why}后已尝试回收，仍有残留：${ev.residue.join('、')}`
        })
        return { status: 'aborted', reason: `复用池${stepName}${why}` }
      }
      const cleanWatch = controller ? checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理旧文件' }) : undefined
      const cleaned = await runGit(wtPath, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
      if (cleaned.timedOut || cleaned.aborted || controller?.aborted) return handleAbortedStep('清理', cleaned)
      if (!cleaned.ok) { await evict(); return { status: 'miss' } }
      try {
        fs.rmSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true, force: true })
        fs.mkdirSync(path.join(wtPath, REPORTS_DIR_NAME), { recursive: true })
      } catch {}
      const switched = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', branch], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池切换分支' }))
      if (switched.timedOut || switched.aborted || controller?.aborted) return handleAbortedStep('切换分支', switched, true)
      if (!switched.ok) {
        const preserveReason = await probePoolSwitchFailurePreservation(root, wtPath, generationId)
        if (preserveReason) {
          await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `切换分支失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
          controller?.reportCleanupVerification({
            cleaned: false,
            ownership: 'foreign',
            residue: [`目录 ${wtPath}`],
            summary: `复用池切换分支失败时现场已变动（${preserveReason}），保留目录`
          })
        } else {
          const ev = await evict(false)
          controller?.reportCleanupVerification({
            cleaned: ev.cleaned,
            ownership: 'owned',
            residue: ev.residue,
            summary: ev.cleaned
              ? '复用池切换分支失败后已核验本人归属并回收工作树，无残留'
              : `复用池切换分支失败后已尝试回收，仍有残留：${ev.residue.join('、')}`
          })
        }
        if (controller?.aborted) {
          return { status: 'aborted', reason: `复用池切换分支后已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
        }
        const rechecked = await isBranchCheckedOut(root, branch)
        if (controller?.aborted) {
          return { status: 'aborted', reason: `复用池切换分支复查后已中止（${controller.abortDecision?.reasonCode ?? 'user-stop'}）` }
        }
        const stderrOccupied = BRANCH_CHECKED_OUT_ERR_RE.test(`${switched.stderr}\n${switched.stdout}`)
        if ((rechecked.ok && rechecked.checkedOut) || stderrOccupied) {
          return { status: 'occupied', reason: `分支 ${branch} 已被其他工作树检出` }
        }
        if (!rechecked.ok) {
          return { status: 'miss', stopScanning: true }
        }
        return { status: 'miss' }
      }
      let settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
      if (controller?.aborted) return handleAbortedStep('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      if (!settled.ok || settled.stdout.trim()) {
        const resetRes = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', baseSha], timeoutMs, undefined, true, checkoutProgressWatch(timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置分支' }))
        if (resetRes.timedOut || resetRes.aborted || controller?.aborted) return handleAbortedStep('重置分支', resetRes)
        if (!resetRes.ok) { await evict(); return { status: 'miss' } }
        settled = await runGit(wtPath, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
        if (controller?.aborted) return handleAbortedStep('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
        if (!settled.ok || settled.stdout.trim()) { await evict(); return { status: 'miss' } }
      }
      if (controller?.aborted) return handleAbortedStep('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      const finalGenProblem = await verifyWorktreeGeneration(root, wtPath, generationId, branch)
      if (finalGenProblem) {
        await retainUnverifiablePoolEntry(root, wtPath, poolMetadata, `复用池交接前代际校验失败（${finalGenProblem}），脱池保留目录禁止强删`, ownerTaskId)
        return { status: 'miss', stopScanning: true }
      }
      if (controller?.aborted) return handleAbortedStep('交接前代际核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
      const metadata: WorktreeInfo = {
        ownerTaskId,
        generationId,
        poolLeaseId: randomUUID(),
        repoDir: root,
        path: wtPath,
        branch,
        baseSha,
        createdAt: Date.now(),
        cleanupStatus: 'active'
      }
      try { writeMetadata(metadata) } catch { await evict(); return { status: 'miss' } }
      return {
        status: 'reused',
        result: { path: wtPath, branch, metadata, pooled: true, ...(controller ? { monitorId: controller.monitorId } : {}) }
      }
    })
    if (outcome.status === 'reused' || outcome.status === 'aborted' || outcome.status === 'occupied' || (outcome.status === 'miss' && outcome.stopScanning)) return outcome
  }
  return { status: 'miss' }
}

// 按既有分支重开 worktree（续链与返工场景）。
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { openWorktreeBuildMonitor } from '../execution/worktree-build-monitor'
import type { WorktreeBuildMonitorContext, WorktreeBuildController } from '../execution/worktree-build-monitor'
import { gitPerfArgs, runGit, git, readOnlyGitEnv } from './exec'
import type { GitCommandResult } from './exec'
import {
  appendGitExcludes,
  SYSTEM_SIDECAR_DIRS,
  managedRoot,
  isWithin,
  worktreePathKey,
  metadataFile,
  validWorktreeName
} from './paths'
import { isGitRepo, commonGitDir, currentBranch, isBranchCheckedOut } from './repo'
import {
  writeWorktreeGenerationDetailed,
  verifyWorktreeGeneration,
  writeMetadata,
  readMetadataFile
} from './worktree-metadata'
import {
  isLargeRepoScale,
  checkoutWorkersArgs,
  WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
  WORKTREE_ADD_PROGRESS_STALL_MS,
  checkoutProgressWatch,
  planWorktreeAddTimeout,
  planGitOpTimeout
} from './scale'
import { withRepoCheckoutGate, withWorktreePathLock } from './locks'
import {
  runSparseCheckoutSteps,
  isSparseWorktree,
  sparseCheckoutList,
  sameSparseDirs,
  runSparseSetCone
} from './sparse'
import { REPORTS_DIR_NAME } from './reports'
import {
  inspectWorktreeAddResidue,
  safeVerifiedWorktreeRollback,
  preflightMonitorRejectReason,
  pathEntryExists
} from './worktree-add'
import {
  worktreePoolByRepo,
  verifyPoolEntryForAcquisition,
  retainUnverifiablePoolEntry,
  verifyPoolEntryDiskSync,
  WORKTREE_POOL_OWNER,
  probePoolSwitchFailurePreservation,
  managedAssetPathspecExcludes
} from './pool-state'
import { reclaimWorktreeUnlocked, reclaimWorktree } from './reclaim'
import { BRANCH_CHECKED_OUT_ERR_RE, acquirePooledTreeForBranch } from './pool-acquire'

export interface WorktreeReopenOptions {
  /** 仅就地复用时对照旧任务登记；从池重新领取时另发租约。 */
  expectedTree?: Pick<WorktreeInfo, 'generationId' | 'poolLeaseId'>
  /** 子单原始生效的稀疏目录范围（保留 cone 一致性） */
  sparseDirs?: string[]
  /** 子单原始领队基线回放摘要（随元数据延续，集成注记口径不断裂） */
  replay?: WorktreeInfo['replay']
  /** true = 后端 resumeSessionId 强绑定原 cwd（如 claude）：原路径被他单占用时必须诚实拒绝 */
  requireSamePath?: boolean
  /** 统一监测器上下文（M7：接宿主 MonitorManager('worktree-build') 与四阶段可见状态） */
  monitor?: WorktreeBuildMonitorContext
}

export type WorktreeReopenResult =
  | { ok: true; path: string; branch: string; metadata: WorktreeInfo; reusedSamePath: boolean; pooled: boolean; monitorId?: string }
  | { ok: false; reason: string; occupiedByOther?: boolean }

async function addWorktreeAtExistingBranch(
  root: string,
  gitDir: string,
  wtPath: string,
  branch: string,
  effectiveBaseSha: string,
  ownerTaskId: string,
  planned: { timeoutMs: number; fileCount?: number; totalBytes?: number },
  sparseDirs?: string[],
  replay?: WorktreeInfo['replay'],
  controllerOrMonitor?: WorktreeBuildController | WorktreeBuildMonitorContext
): Promise<{ ok: true; path: string; branch: string; metadata: WorktreeInfo; monitorId?: string } | { ok: false; reason: string }> {
  const heavyCheckout = !sparseDirs?.length && isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const addArgs = sparseDirs?.length
    ? [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--no-checkout', wtPath, branch]
    : [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, branch]
  const isParentController = !!controllerOrMonitor && typeof (controllerOrMonitor as WorktreeBuildController).finish === 'function'
  const ownedController = isParentController
    ? undefined
    : openWorktreeBuildMonitor({
        baseTimeoutMs: planned.timeoutMs,
        allowProgressExtension: true,
        maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
        stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
        deferEndEvent: true
      }, {
        targetId: path.basename(wtPath),
        targetLabel: `重开工作树 ${branch}`,
        ...((controllerOrMonitor as WorktreeBuildMonitorContext | undefined) ?? {})
      })
  const controller = isParentController ? (controllerOrMonitor as WorktreeBuildController) : ownedController!
  let outcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let detail: string | undefined
  try {
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'disposed'
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    const gated = await withRepoCheckoutGate(
      root,
      heavyCheckout,
      () => runGit(
        root,
        addArgs,
        planned.timeoutMs,
        undefined,
        true,
        checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: sparseDirs?.length ? '重开稀疏工作树骨架' : `重开工作树 ${branch}` })
      ),
      { onWaitStart: () => controller.pause(), onAcquired: () => controller.resume(), controller }
    )
    if (!gated.ok) {
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `重开子单工作树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      outcome = 'aborted'
      detail = gated.abortReason
      return { ok: false, reason: `重开子单工作树已中止（${gated.abortReason}）` }
    }
    const added = gated.value
    if (added.timedOut || added.aborted || !added.ok) {
      const cleaned = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      const killWarn = added.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `重开子单工作树${added.timedOut ? '超时' : added.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      detail = added.timedOut
        ? `git worktree add 超时（${Math.round(Math.max(planned.timeoutMs, added.elapsedMs ?? 0) / 1000)}s${added.lastProgress ? `，停滞于 ${added.lastProgress.percent}% (${added.lastProgress.done}/${added.lastProgress.total})` : ''}）`
        : added.aborted
          ? `git worktree add 已中止（${added.abortReason ?? 'user-stop'}）`
          : ((added.stderr || added.stdout).trim().slice(0, 240) || `git worktree add exit ${added.code}`)
      outcome = (added.timedOut || added.aborted) ? 'aborted' : 'failed'
      return { ok: false, reason: `重开子单工作树失败：${detail}${cleaned.residue.length ? `（残留：${cleaned.residue.join('、')}）` : ''}` }
    }
    let appliedSparse: string[] | undefined
    let skeletonGenerationId: string | undefined
    if (sparseDirs?.length) {
      const skelGen = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!skelGen.ok) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          unwrittenCode: skelGen.code,
          allowBranchDelete: false,
          reasonPrefix: '重开稀疏骨架代际标记写入失败',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        detail = skelGen.reason
        return { ok: false, reason: `重开稀疏工作树失败：${skelGen.reason}` }
      }
      skeletonGenerationId = skelGen.generationId
      const sparseRun = await runSparseCheckoutSteps(wtPath, sparseDirs, planned.timeoutMs, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '重开稀疏检出' }))
      if (!sparseRun.ok && !sparseRun.recovered) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          generationId: skeletonGenerationId,
          allowBranchDelete: false,
          treeKillConfirmed: sparseRun.treeKillConfirmed,
          reasonPrefix: sparseRun.aborted || sparseRun.timedOut ? '重开稀疏检出中止/超时' : '重开稀疏工作树失败且回落全量失败',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        outcome = (controller.aborted || sparseRun.aborted || sparseRun.timedOut) ? 'aborted' : 'failed'
        detail = sparseRun.reason
        return { ok: false, reason: `重开稀疏工作树失败且回落全量失败：${sparseRun.reason}` }
      }
      if (sparseRun.ok) appliedSparse = [...sparseDirs]
    }
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId: skeletonGenerationId,
        allowBranchDelete: false,
        reasonPrefix: `重开工作树收尾前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    let generationId: string
    if (skeletonGenerationId) {
      const verifyProblem = await verifyWorktreeGeneration(root, wtPath, skeletonGenerationId, branch)
      if (verifyProblem) {
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          generationId: skeletonGenerationId,
          allowBranchDelete: false,
          reasonPrefix: '重开工作树收尾代际核验不符',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        return { ok: false, reason: `重开子单工作树失败：代际核验不符（${verifyProblem}）` }
      }
      generationId = skeletonGenerationId
    } else {
      const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!genRes.ok) {
        // I16 Blocker 防线：代际标记写入失败绝不强删目录，fail-closed 保留现场
        await safeVerifiedWorktreeRollback({
          repoDir: root, root, gitDir, wtPath, branch,
          unwrittenCode: genRes.code,
          allowBranchDelete: false,
          reasonPrefix: '重开工作树无法写入世代标记',
          controller,
          ownerTaskId,
          name: path.basename(wtPath)
        })
        detail = genRes.reason
        return { ok: false, reason: `重开子单工作树失败：${genRes.reason}` }
      }
      generationId = genRes.generationId
    }
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: `重开工作树元数据落盘前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树已中止（${detail}）` }
    }
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha: effectiveBaseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active',
      ...(appliedSparse?.length ? { sparseDirs: appliedSparse } : {}),
      ...(replay ? { replay } : {})
    }
    try {
      writeMetadata(metadata)
    } catch (e) {
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: '重开工作树元数据写入失败',
        controller,
        ownerTaskId,
        name: path.basename(wtPath)
      })
      return { ok: false, reason: `重开子单工作树失败：元数据写入异常（${e instanceof Error ? e.message : String(e)}）` }
    }
    outcome = 'succeeded'
    return { ok: true, path: wtPath, branch, metadata, monitorId: controller.monitorId }
  } finally {
    ownedController?.finish(outcome, detail)
  }
}

/**
 * 为领队追问既有隔离 worktree 子单重新检出该子单的工作分支：
 * 0. 原路径仍归属本子单且已检出该分支 → 就地复用（零检出开销，cwd 不变）；
 * 1. 原路径正在同仓复用池内空闲 → 原路秒级 switch 回该分支（cwd 不变，保护 Claude 等按 cwd 索引会话的后端）；
 * 2. 原路径目录已不存在（如池满被回收） → 在原路径重新 `worktree add` 该分支（cwd 仍不变）；
 * 3. 原路径已被同轮其他派单占用 → `requireSamePath=true` 时诚实拒绝；否则另开托管目录（优先复用池）检出该分支。
 * 全程保留子单初始 `baseSha`（以及 `sparseDirs`/`replay`），确保累计 diff 摘录与最终集成口径一致。
 */
export async function reopenWorktreeForBranch(
  repoDir: string,
  preferredPath: string,
  branch: string,
  originalBaseSha: string,
  ownerTaskId: string,
  options: WorktreeReopenOptions = {}
): Promise<WorktreeReopenResult> {
  if (options.monitor?.manager?.isDisposed()) {
    return { ok: false, reason: '重开子单工作树在启动前已中止（disposed）' }
  }
  if (!(await isGitRepo(repoDir))) return { ok: false, reason: '仓库目录不是有效的 Git 仓库' }
  if (!branch?.trim() || !ownerTaskId?.trim() || !preferredPath?.trim()) {
    return { ok: false, reason: '缺少重开工作树必需的分支、路径或归属任务标识' }
  }
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  if (!gcd) return { ok: false, reason: '无法定位仓库公共 .git 目录' }
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const resolvedPreferred = path.resolve(preferredPath)
  if (!isWithin(worktreeDir, resolvedPreferred)) {
    return { ok: false, reason: '原工作树路径不在托管工作树目录内，拒绝重开' }
  }
  const branchTipSha = (await git(root, ['rev-parse', '--verify', '--quiet', branch], 15000, readOnlyGitEnv())).trim()
  if (!branchTipSha) {
    return { ok: false, reason: `子单工作分支 ${branch} 已不存在或已清理，无法在原分支上继续追问` }
  }
  const effectiveBaseSha = originalBaseSha?.trim() || branchTipSha
  const sparseDirs = options.sparseDirs?.length ? [...options.sparseDirs] : undefined
  const sparseRequest = !!sparseDirs?.length
  fs.mkdirSync(worktreeDir, { recursive: true })
  const planned = await planWorktreeAddTimeout(root, root)
  const removeTimeout = await planGitOpTimeout(root, 'remove')
  const statusTimeout = await planGitOpTimeout(root, 'status')

  const preferredOutcome = await withWorktreePathLock(resolvedPreferred, async (): Promise<WorktreeReopenResult | 'occupied'> => {
    const entryKey = worktreePathKey(resolvedPreferred)
    const pool = worktreePoolByRepo.get(worktreePathKey(root))
    const inPool = !!pool?.has(entryKey)
    const preferredName = path.basename(resolvedPreferred)

    // Path 0：原路径仍归属本子单、未入池且检出目标分支 → 就地复用
    if (!inPool && fs.existsSync(resolvedPreferred)) {
      const existingMeta = readMetadataFile(metadataFile(root, preferredName))
      if (options.expectedTree && existingMeta?.ownerTaskId === ownerTaskId && existingMeta.branch === branch
        && (!options.expectedTree.generationId || options.expectedTree.generationId !== existingMeta.generationId
          || options.expectedTree.poolLeaseId !== existingMeta.poolLeaseId)) {
        return { ok: false, reason: '原工作树世代或槽位租约已变化，拒绝就地重开' }
      }
      if (
        existingMeta
        && existingMeta.ownerTaskId === ownerTaskId
        && existingMeta.branch === branch
        && existingMeta.generationId
        && !(await verifyWorktreeGeneration(root, resolvedPreferred, existingMeta.generationId, branch))
      ) {
        const curBranch = await currentBranch(resolvedPreferred)
        if (curBranch === branch) {
          const rejectReason = preflightMonitorRejectReason(options.monitor)
          if (rejectReason) {
            return { ok: false, reason: `重开子单工作树在就地刷新前已中止（${rejectReason}）` }
          }
          const refreshed: WorktreeInfo = {
            ...existingMeta,
            ownerTaskId,
            repoDir: root,
            path: resolvedPreferred,
            branch,
            baseSha: effectiveBaseSha,
            cleanupStatus: 'active',
            cleanupReason: undefined,
            cleanedAt: undefined,
            ...(sparseDirs ? { sparseDirs } : {}),
            ...(options.replay ? { replay: options.replay } : {})
          }
          try {
            writeMetadata(refreshed)
            return { ok: true, path: resolvedPreferred, branch, metadata: refreshed, reusedSamePath: true, pooled: false }
          } catch (e) {
            return { ok: false, reason: `原工作树元数据刷新失败：${e instanceof Error ? e.message : String(e)}` }
          }
        }
      }
    }

    // 进入需写盘检出路径：在 Path 1/2/3 内共享单一 controller（零双裁决者）
    let reopenController: WorktreeBuildController | undefined
    const ensureReopenController = () => {
      if (!reopenController) {
        reopenController = openWorktreeBuildMonitor({
          baseTimeoutMs: planned.timeoutMs,
          allowProgressExtension: true,
          maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
          stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
          deferEndEvent: true
        }, {
          targetId: preferredName,
          targetLabel: `重开工作树 ${branch}`,
          ...(options.monitor ?? {})
        })
      }
      return reopenController
    }
    let preferredBuildOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
    let preferredBuildDetail: string | undefined
    try {
      // Path 1：原路径正在池内空闲 → 原路秒级 switch 回目标分支（cwd 不变）
      if (inPool && pool) {
        const controller = ensureReopenController()
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'disposed'
          return { ok: false, reason: `重开子单工作树在启动前已中止（${preferredBuildDetail}）` }
        }
        const branchOccupied = await isBranchCheckedOut(root, branch)
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
          return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
        }
        if (branchOccupied.ok && branchOccupied.checkedOut) {
          preferredBuildOutcome = 'failed'
          preferredBuildDetail = `分支 ${branch} 已被其他工作树检出`
          return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
        }
        if (!branchOccupied.ok) {
          preferredBuildOutcome = 'failed'
          preferredBuildDetail = `无法核验分支 ${branch} 检出状态`
          return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
        }
        const poolEntry = pool.get(entryKey)
        const verified = poolEntry ? await verifyPoolEntryForAcquisition(root, poolEntry) : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已移出' }
        const validRepo = verified.ok && !!verified.generationId && !!verified.metadata && (await isGitRepo(resolvedPreferred))
        if (!validRepo || !verified.generationId || !verified.metadata) {
          pool.delete(entryKey)
          if (poolEntry) {
            await retainUnverifiablePoolEntry(root, resolvedPreferred, verified.canMarkSidecarFailed ? verified.metadata : null, verified.reason || '非 Git 仓库', ownerTaskId)
          }
        } else {
          const entrySparse = await isSparseWorktree(resolvedPreferred)
          if (controller.aborted) {
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
            return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
          }
          // 首次写操作（git clean）前零额外异步窗口复验入池凭据（含零 await 磁盘同步终检），阻断探测期代际换手误清他人未跟踪文件
          const preWriteVerified = pool.has(entryKey)
            ? await verifyPoolEntryForAcquisition(root, poolEntry!)
            : { ok: false, metadata: null, canMarkSidecarFailed: false, reason: '池条目已在写前移出' }
          if (controller.aborted) {
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
            return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
          }
          const syncVerified = preWriteVerified.ok && pool.has(entryKey)
            ? verifyPoolEntryDiskSync(root, poolEntry!)
            : preWriteVerified
          if (!syncVerified.ok || !syncVerified.generationId || !syncVerified.metadata) {
            pool.delete(entryKey)
            await retainUnverifiablePoolEntry(root, resolvedPreferred, syncVerified.canMarkSidecarFailed ? syncVerified.metadata : null, syncVerified.reason || '写前池代际复验失败', ownerTaskId)
            preferredBuildOutcome = 'failed'
            preferredBuildDetail = syncVerified.reason || '写前池代际复验失败'
            return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
          }
          const poolMetadata = syncVerified.metadata
          const generationId = syncVerified.generationId
          pool.delete(entryKey)
          const evictPoolTree = async (forceEvict = true): Promise<{ cleaned: boolean; residue: string[] }> => {
            const rec = await reclaimWorktreeUnlocked(resolvedPreferred, { force: forceEvict, expectedOwnerTaskId: WORKTREE_POOL_OWNER, expectedGenerationId: generationId }).catch(() => ({ ok: false, residue: [`目录 ${resolvedPreferred}`] }))
            const residue = [...(rec.residue ?? (!rec.ok ? [`目录 ${resolvedPreferred}`] : []))]
            return { cleaned: residue.length === 0, residue }
          }
          const abortPath1 = async (stepName: string, stepRes: GitCommandResult, preserveCheckOnFailedSwitch = false): Promise<WorktreeReopenResult> => {
            const why = stepRes.timedOut ? '超时' : `中止（${stepRes.abortReason ?? controller.abortDecision?.reasonCode ?? 'user-stop'}）`
            preferredBuildOutcome = 'aborted'
            preferredBuildDetail = `${stepName}${why}`
            if (stepRes.treeKillConfirmed === false) {
              await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池${stepName}${why}后进程树未能确认完全终止，保留现场禁止逐出`, ownerTaskId)
              controller.reportCleanupVerification({
                cleaned: false,
                ownership: 'unverifiable',
                residue: [`目录 ${resolvedPreferred}`],
                summary: `重开工作树${stepName}${why}但进程树未能确认完全终止，保留现场禁止逐出或回落`
              })
              return { ok: false, reason: `重开子单工作树${stepName}${why}且进程树未确认终止` }
            }
            if (preserveCheckOnFailedSwitch && !(stepRes.ok && !stepRes.timedOut && !stepRes.aborted)) {
              const preserveReason = await probePoolSwitchFailurePreservation(root, resolvedPreferred, generationId)
              if (preserveReason) {
                await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池${stepName}${why}时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
                controller.reportCleanupVerification({
                  cleaned: false,
                  ownership: 'foreign',
                  residue: [`目录 ${resolvedPreferred}`],
                  summary: `重开工作树${stepName}${why}时现场已变动（${preserveReason}），保留目录`
                })
                return { ok: false, reason: `重开子单工作树${stepName}${why}（现场已变动，保留目录）` }
              }
            }
            const ev = await evictPoolTree(!preserveCheckOnFailedSwitch)
            controller.reportCleanupVerification({
              cleaned: ev.cleaned,
              ownership: 'owned',
              residue: ev.residue,
              summary: ev.cleaned
                ? `重开工作树${stepName}${why}后已核验本人归属并回收目录，无残留`
                : `重开工作树${stepName}${why}后仍有残留：${ev.residue.join('、')}`
            })
            return { ok: false, reason: `重开子单工作树${stepName}${why}` }
          }
          if (entrySparse !== sparseRequest) {
            await evictPoolTree()
          } else {
            const cleanWatch = checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池清理原路径' })
            const cleaned = await runGit(resolvedPreferred, [...gitPerfArgs(false), 'clean', '-ffd', '-x', '--', ...managedAssetPathspecExcludes()], removeTimeout, undefined, true, cleanWatch)
            if (cleaned.timedOut || cleaned.aborted || controller.aborted) return abortPath1('清理', cleaned)
            if (!cleaned.ok) {
              await evictPoolTree()
            } else {
              try {
                fs.rmSync(path.join(resolvedPreferred, REPORTS_DIR_NAME), { recursive: true, force: true })
                fs.mkdirSync(path.join(resolvedPreferred, REPORTS_DIR_NAME), { recursive: true })
              } catch {}
              const switched = await runGit(resolvedPreferred, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'switch', '--progress', branch], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '复用池检回原分支' }))
              if (switched.timedOut || switched.aborted || controller.aborted) return abortPath1('检回原分支', switched, true)
              if (!switched.ok) {
                const preserveReason = await probePoolSwitchFailurePreservation(root, resolvedPreferred, generationId)
                if (preserveReason) {
                  await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池检回原分支失败时现场已变动（${preserveReason}），脱池保留目录禁止强删`, ownerTaskId)
                  controller.reportCleanupVerification({
                    cleaned: false,
                    ownership: 'foreign',
                    residue: [`目录 ${resolvedPreferred}`],
                    summary: `重开工作树检回原分支失败时现场已变动（${preserveReason}），保留目录`
                  })
                } else {
                  const ev = await evictPoolTree(false)
                  controller.reportCleanupVerification({
                    cleaned: ev.cleaned,
                    ownership: 'owned',
                    residue: ev.residue,
                    summary: ev.cleaned
                      ? '重开工作树检回原分支失败后已核验本人归属并回收目录，无残留'
                      : `重开工作树检回原分支失败后仍有残留：${ev.residue.join('、')}`
                  })
                }
                if (controller.aborted) {
                  preferredBuildOutcome = 'aborted'
                  preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
                  return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
                }
                const rechecked = await isBranchCheckedOut(root, branch)
                if (controller.aborted) {
                  preferredBuildOutcome = 'aborted'
                  preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
                  return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
                }
                const stderrOccupied = BRANCH_CHECKED_OUT_ERR_RE.test(`${switched.stderr}\n${switched.stdout}`)
                if ((rechecked.ok && rechecked.checkedOut) || stderrOccupied) {
                  preferredBuildOutcome = 'failed'
                  preferredBuildDetail = `分支 ${branch} 已被其他工作树检出`
                  return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
                }
                if (!rechecked.ok) {
                  preferredBuildOutcome = 'failed'
                  preferredBuildDetail = `无法核验分支 ${branch} 检出状态`
                  return { ok: false, reason: `重开子单工作树失败：${preferredBuildDetail}` }
                }
              } else {
                let sparseOk = true
                if (sparseRequest && sparseDirs) {
                  const current = await sparseCheckoutList(resolvedPreferred)
                  if (controller.aborted) return abortPath1('稀疏范围检查', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  if (!current || !sameSparseDirs(current, sparseDirs)) {
                    const set = await runSparseSetCone(resolvedPreferred, sparseDirs, removeTimeout, checkoutProgressWatch(removeTimeout, false, undefined, { controller, phaseLabel: '复用池重设稀疏范围' }))
                    if (set.timedOut || set.aborted || controller.aborted) return abortPath1('重设稀疏范围', set)
                    if (!set.ok) sparseOk = false
                  }
                }
                let settled = sparseOk
                  ? await runGit(resolvedPreferred, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
                  : null
                if (controller.aborted) return abortPath1('状态自洽核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                if (sparseOk && (!settled?.ok || settled.stdout.trim())) {
                  const resetRes = await runGit(resolvedPreferred, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard', branchTipSha], planned.timeoutMs, undefined, true, checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: '复用池重置原分支' }))
                  if (resetRes.timedOut || resetRes.aborted || controller.aborted) return abortPath1('重置原分支', resetRes)
                  if (!resetRes.ok) {
                    sparseOk = false
                  } else {
                    settled = await runGit(resolvedPreferred, [...gitPerfArgs(), 'status', '--porcelain'], statusTimeout, readOnlyGitEnv())
                    if (controller.aborted) return abortPath1('重置后状态核验', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  }
                }
                if (controller.aborted) return abortPath1('状态自洽核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                if (!sparseOk || !settled?.ok || settled.stdout.trim()) {
                  await evictPoolTree()
                } else {
                  if (controller.aborted) return abortPath1('元数据落盘前', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  const finalGenProblem = await verifyWorktreeGeneration(root, resolvedPreferred, generationId, branch)
                  if (finalGenProblem) {
                    await retainUnverifiablePoolEntry(root, resolvedPreferred, poolMetadata, `重开池交接前代际校验失败（${finalGenProblem}），脱池保留目录禁止强删`, ownerTaskId)
                    preferredBuildOutcome = 'failed'
                    preferredBuildDetail = finalGenProblem
                    return { ok: false, reason: `重开子单工作树失败：${finalGenProblem}` }
                  }
                  if (controller.aborted) return abortPath1('交接前代际核验后', { ok: false, stdout: '', stderr: '', code: null, aborted: true, abortReason: controller.abortDecision?.reasonCode, treeKillConfirmed: true })
                  const metadata: WorktreeInfo = {
                    ownerTaskId,
                    generationId,
                    poolLeaseId: randomUUID(),
                    repoDir: root,
                    path: resolvedPreferred,
                    branch,
                    baseSha: effectiveBaseSha,
                    createdAt: Date.now(),
                    cleanupStatus: 'active',
                    ...(sparseDirs ? { sparseDirs } : {}),
                    ...(options.replay ? { replay: options.replay } : {})
                  }
                  try {
                    writeMetadata(metadata)
                    preferredBuildOutcome = 'succeeded'
                    return { ok: true, path: resolvedPreferred, branch, metadata, reusedSamePath: true, pooled: true, monitorId: controller.monitorId }
                  } catch {
                    await evictPoolTree()
                  }
                }
              }
            }
          }
        }
      }

      // Path 2：原路径目录当前空闲（池满已回收或刚逐出） → 原路径重建，共享同一 controller
      if (!pathEntryExists(resolvedPreferred)) {
        const controller = ensureReopenController()
        if (controller.aborted) {
          preferredBuildOutcome = 'aborted'
          preferredBuildDetail = controller.abortDecision?.reasonCode ?? 'disposed'
          return { ok: false, reason: `重开子单工作树已中止（${preferredBuildDetail}）` }
        }
        const added = await addWorktreeAtExistingBranch(root, gitDir, resolvedPreferred, branch, effectiveBaseSha, ownerTaskId, planned, sparseDirs, options.replay, controller)
        if (!added.ok) {
          preferredBuildOutcome = controller.aborted ? 'aborted' : 'failed'
          preferredBuildDetail = added.reason
          return added
        }
        preferredBuildOutcome = 'succeeded'
        return { ok: true, path: added.path, branch: added.branch, metadata: added.metadata, reusedSamePath: true, pooled: false, monitorId: controller.monitorId }
      }

      // Path 3：原路径正被他单占用
      return 'occupied'
    } finally {
      reopenController?.finish(preferredBuildOutcome, preferredBuildDetail)
    }
  })

  if (preferredOutcome !== 'occupied') return preferredOutcome

  if (options.requireSamePath) {
    return {
      ok: false,
      occupiedByOther: true,
      reason: '原工作树目录已被同轮其他派单占用，当前后端不支持切换工作目录恢复会话；请改用 agentdeck_dispatch_worker 派发新单，或在下一轮单独追问。'
    }
  }

  // 非 cwd 强绑定后端：另开托管目录（全量复用池 + 备用目录新建共享同一 altController，零双裁决者）
  const altName = `${path.basename(resolvedPreferred).slice(0, 64)}_f${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`
  const altPath = path.join(worktreeDir, altName)
  if (!validWorktreeName(altName) || !isWithin(worktreeDir, altPath)) {
    return { ok: false, reason: '无法生成合法的备用工作树路径' }
  }
  const altController = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: true,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: altName,
    targetLabel: `备用重开工作树 ${branch}`,
    ...(options.monitor ?? {})
  })
  let altOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let altDetail: string | undefined
  try {
    if (altController.aborted) {
      altOutcome = 'aborted'
      altDetail = altController.abortDecision?.reasonCode ?? 'disposed'
      return { ok: false, reason: `重开备用工作树在启动前已中止（${altDetail}）` }
    }
    if (!sparseRequest) {
      const pooledAlt = await acquirePooledTreeForBranch(root, branch, branchTipSha, ownerTaskId, planned.timeoutMs, altController)
      if (pooledAlt.status === 'occupied') {
        altOutcome = 'failed'
        altDetail = pooledAlt.reason
        return { ok: false, reason: `重开备用工作树失败：${pooledAlt.reason}` }
      }
      if (pooledAlt.status === 'aborted') {
        altOutcome = 'aborted'
        altDetail = pooledAlt.reason
        return { ok: false, reason: `重开备用工作树失败：${pooledAlt.reason}` }
      }
      if (pooledAlt.status === 'reused') {
        const metadata: WorktreeInfo = {
          ...pooledAlt.result.metadata,
          baseSha: effectiveBaseSha,
          ...(options.replay ? { replay: options.replay } : {})
        }
        if (altController.aborted) {
          altOutcome = 'aborted'
          altDetail = altController.abortDecision?.reasonCode ?? 'user-stop'
          await reclaimWorktree(pooledAlt.result.path, { force: true, expectedOwnerTaskId: ownerTaskId, expectedGenerationId: pooledAlt.result.metadata.generationId }).catch(() => {})
          return { ok: false, reason: `重开备用工作树在落盘前已中止（${altDetail}）` }
        }
        try {
          writeMetadata(metadata)
          altOutcome = 'succeeded'
          return { ok: true, path: pooledAlt.result.path, branch, metadata, reusedSamePath: false, pooled: true, monitorId: altController.monitorId }
        } catch {
          await reclaimWorktree(pooledAlt.result.path, { force: true, expectedOwnerTaskId: ownerTaskId, expectedGenerationId: pooledAlt.result.metadata.generationId }).catch(() => {})
        }
      }
    }
    return await withWorktreePathLock(altPath, async () => {
      const added = await addWorktreeAtExistingBranch(root, gitDir, altPath, branch, effectiveBaseSha, ownerTaskId, planned, sparseDirs, options.replay, altController)
      if (!added.ok) {
        altOutcome = altController.aborted ? 'aborted' : 'failed'
        altDetail = added.reason
        return added
      }
      altOutcome = 'succeeded'
      return { ok: true, path: added.path, branch: added.branch, metadata: added.metadata, reusedSamePath: false, pooled: false, monitorId: altController.monitorId }
    })
  } finally {
    altController.finish(altOutcome, altDetail)
  }
}

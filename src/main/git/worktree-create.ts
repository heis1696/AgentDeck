// 新建隔离 worktree：按新分支建树与按既有分支建集成树。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { emitWorktreeCleanupVerificationEvent, openWorktreeBuildMonitor } from '../execution/worktree-build-monitor'
import type {
  WorktreeBuildMonitorContext,
  WorktreeBuildAbortDecision,
  WorktreeBuildController
} from '../execution/worktree-build-monitor'
import type { WorktreeCreateResult, WorktreeSparseOutcome } from './types'
import { git, runGit, gitPerfArgs, readOnlyGitEnv } from './exec'
import type { GitCheckoutProgress, GitCommandResult } from './exec'
import { validWorktreeName, managedRoot, isWithin, appendGitExcludes, SYSTEM_SIDECAR_DIRS } from './paths'
import { isGitRepo, commonGitDir, branchExists } from './repo'
import { verifyWorktreeGeneration, writeWorktreeGenerationDetailed, writeMetadata } from './worktree-metadata'
import {
  planWorktreeAddTimeout,
  WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
  WORKTREE_ADD_PROGRESS_STALL_MS,
  checkoutWorkersArgs,
  checkoutProgressWatch,
  isLargeRepoScale
} from './scale'
import { withRepoCheckoutGate, withWorktreePathLock } from './locks'
import { validateSparseDirs, runSparseCheckoutSteps } from './sparse'
import {
  preflightAbortDecision,
  pathEntryExists,
  safeVerifiedWorktreeRollback,
  inspectWorktreeAddResidue
} from './worktree-add'
import { acquirePooledWorktree, acquirePooledTreeForBranch } from './pool-acquire'

export interface WorktreeCreateOptions {
  /** 调用方注入的仓库文件数估计（smoke 断言/特殊调用）；缺省走 ls-files 实测 + TTL 缓存 */
  estimateFileCount?: (repoRoot: string) => Promise<number>
  /** 强制指定 worktree add 超时（ms），跳过规模估计——测试与紧急止损用 */
  addTimeoutMs?: number
  /** 无法核验归属的失败现场时间线出口（runner 接 store.noteWorktreeCleanupFailure） */
  onCleanupResidue?: (failure: { name: string; reason: string; ownerTaskId?: string }) => void
  /** 取池未命中原因出口（归池可观测性）：池内有条目但全部不可复用、或池空，逐次带回
   *  具名原因（runner 落时间线注记，让「这次为什么没省时间」可查） */
  onPoolMiss?: (reason: string) => void
  /** 大仓冷检出进度回调（仅在 git 进度单调推进时触发，供调用方按需节流落时间线） */
  onCheckoutProgress?: (progress: GitCheckoutProgress) => void
  runAddForTest?: (run: () => Promise<GitCommandResult>) => Promise<GitCommandResult>
  /** 稀疏检出的目录前缀列表（cone 模式，`/` 分隔）：§6.2 三步建树（add --no-checkout →
   *  set --cone → checkout）。任一目录在基线中不存在、或设置/检出失败 → 回落全量并在结果
   *  sparse 字段附原因（调用方落注记），绝不因稀疏问题拒单；缺省 = 全量，行为零变化 */
  sparseDirs?: string[]
  /** 统一监测器上下文（M7：接宿主 MonitorManager('worktree-build')、四阶段可见事件与取消/失活中止） */
  monitor?: WorktreeBuildMonitorContext
  /** 监测器触发中止（取消/失活/降级/关停）时通知调用方停止外层重试循环 */
  onAborted?: (decision: WorktreeBuildAbortDecision) => void
}

async function createWorktreeUnlocked(
  repoDir: string,
  name: string,
  baseBranch?: string,
  ownerTaskId = '',
  onError?: (message: string) => void,
  options: WorktreeCreateOptions = {}
): Promise<WorktreeCreateResult | null> {
  const fail = (message: string) => { try { onError?.(message) } catch {} }
  if (options.monitor?.manager?.isDisposed()) {
    try { options.onAborted?.(preflightAbortDecision('disposed')) } catch {}
    fail('建工作树在启动前已中止（disposed）')
    return null
  }
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name)) { fail(`非 git 仓库或 worktree 名非法（${name}）`); return null }
  const branch = `agentdeck/${name}`
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const wtPath = path.join(worktreeDir, name)
  if (!isWithin(worktreeDir, wtPath)) { fail(`worktree 路径越界（${wtPath}）`); return null }
  const baseSha = (await git(repoDir, ['rev-parse', baseBranch || 'HEAD'])).trim()
  if (!baseSha) { fail(`无法解析基线 ${baseBranch || 'HEAD'} 的提交`); return null }
  fs.mkdirSync(worktreeDir, { recursive: true })
  // 归属前置盘点：失败清理只回收本次尝试自己创建的资产。既存同名分支/目录是外部资产
  // （用户残留、预置分支、上一轮现场），删了等于替别人清场，且会让内置重试从"秒败拒单"
  // 变成"意外建树成功"——派单语义被静默改写（锁专项③回归的教训）
  const branchPreexisting = await branchExists(repoDir, branch)
  const dirPreexisting = pathEntryExists(wtPath)
  const rejectOccupiedTarget = (branchExistsNow: boolean, directoryExistsNow: boolean) => {
    if (!branchExistsNow && !directoryExistsNow) return false
    const occupiedLabel = branchExistsNow ? `托管分支已存在（${branch}）` : `worktree 目录已存在（${wtPath}）`
    fail(occupiedLabel)
    if (options.monitor?.onMonitorEvent) {
      emitWorktreeCleanupVerificationEvent({
        manager: options.monitor.manager,
        onMonitorEvent: options.monitor.onMonitorEvent,
        targetId: options.monitor.targetId ?? name,
        targetLabel: options.monitor.targetLabel ?? name,
        runId: options.monitor.identity?.runId,
        cause: 'preexisting-foreign',
        report: {
          cleaned: false,
          ownership: 'foreign',
          residue: [branchExistsNow ? `分支 ${branch}` : `目录 ${wtPath}`],
          summary: `${occupiedLabel}，属非本人或既存资产，拒绝接管且未执行清理`
        }
      })
    }
    return true
  }
  if (rejectOccupiedTarget(branchPreexisting, dirPreexisting)) {
    return null
  }
  const planned = options.addTimeoutMs !== undefined
    ? { timeoutMs: options.addTimeoutMs, fileCount: undefined as number | undefined, totalBytes: undefined as number | undefined }
    : await planWorktreeAddTimeout(root, repoDir, options.estimateFileCount)
  if (rejectOccupiedTarget(await branchExists(repoDir, branch), pathEntryExists(wtPath))) return null

  // 全程唯一建树监测控制器（池复用 + 稀疏三步 + 全量检出共享同一 owner，零双裁决者）
  const buildController = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: options.addTimeoutMs === undefined,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: name,
    targetLabel: name,
    ...(options.monitor ?? {})
  })
  let buildOutcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let buildDetail: string | undefined
  let abortedNotified = false
  const notifyIfAborted = () => {
    if (abortedNotified) return
    if (buildController.aborted && buildController.abortDecision) {
      abortedNotified = true
      try { options.onAborted?.(buildController.abortDecision) } catch {}
    }
  }

  // 建树成功的收尾尾段（代际/撤权裁决/系统目录排除/元数据/结果装配）：全量 add 与稀疏三步共用同一出口
  const finalizeCreatedWorktree = async (
    controller: WorktreeBuildController,
    extra: { sparse?: WorktreeSparseOutcome; sparseDirs?: string[]; existingGenerationId?: string } = {}
  ): Promise<WorktreeCreateResult | null> => {
    let generationId: string
    if (extra.existingGenerationId) {
      if (controller.aborted) {
        buildOutcome = 'aborted'
        buildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          generationId: extra.existingGenerationId,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: `建树收尾前已中止（${buildDetail}）`,
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        notifyIfAborted()
        fail(`建工作树在收尾前已中止（${buildDetail}）`)
        return null
      }
      const verifyProblem = await verifyWorktreeGeneration(root, wtPath, extra.existingGenerationId, branch)
      if (verifyProblem) {
        fail(`worktree 代际归属核验失败：${verifyProblem}`)
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          generationId: extra.existingGenerationId,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: '建树收尾阶段代际校验不符',
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        return null
      }
      generationId = extra.existingGenerationId
    } else {
      // 全量 add 已 exit 0：先以 wx 独占写入代际标记确认本目录确无既有代际（EEXIST 即 fail-closed 保留），
      // 再做下方同步撤权裁决，确保建树瞬间取消仍能凭本代凭据安全回收本人刚建出的目录与分支。
      const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
      if (!genRes.ok) {
        // I16 Blocker 防线：代际标记写入失败（含 EEXIST 已有不同代际标记）绝不强删目录或分支，fail-closed 保留现场
        fail(`worktree Git 注册代际标记写入失败（${genRes.reason}）`)
        await safeVerifiedWorktreeRollback({
          repoDir, root, gitDir, wtPath, branch,
          unwrittenCode: genRes.code,
          allowBranchDelete: !branchPreexisting,
          expectedBranchTipSha: baseSha,
          reasonPrefix: '代际标记写入失败',
          controller,
          onCleanupResidue: options.onCleanupResidue,
          ownerTaskId,
          name
        })
        return null
      }
      generationId = genRes.generationId
    }
    // 代际核验/写标后、元数据落盘前再次同步裁决撤权：已撤权/中止绝不写入 sidecar 或交接成功
    if (controller.aborted) {
      buildOutcome = 'aborted'
      buildDetail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: !branchPreexisting,
        expectedBranchTipSha: baseSha,
        reasonPrefix: `建树落盘前已中止（${buildDetail}）`,
        controller,
        onCleanupResidue: options.onCleanupResidue,
        ownerTaskId,
        name
      })
      notifyIfAborted()
      fail(`建工作树在落盘前已中止（${buildDetail}）`)
      return null
    }
    // 把 worktree 目录从主仓库状态里排除，避免污染主目录的 status
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active',
      // 稀疏生效范围落进元数据（回落全量不记）：子单失败回灌的扩圈提示据此发射（§7.2）
      ...(extra.sparseDirs?.length ? { sparseDirs: extra.sparseDirs } : {})
    }
    try { writeMetadata(metadata) } catch (e) {
      fail(`worktree 元数据写入失败: ${e instanceof Error ? e.message : String(e)}`)
      await safeVerifiedWorktreeRollback({
        repoDir, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: !branchPreexisting,
        expectedBranchTipSha: baseSha,
        reasonPrefix: '元数据写入失败',
        controller,
        onCleanupResidue: options.onCleanupResidue,
        ownerTaskId,
        name
      })
      return null
    }
    return {
      path: wtPath,
      branch,
      metadata,
      addTimeoutMs: planned.timeoutMs,
      monitorId: controller.monitorId,
      ...(planned.fileCount !== undefined ? { fileCount: planned.fileCount } : {}), ...(planned.totalBytes !== undefined ? { totalBytes: planned.totalBytes } : {}),
      ...(extra.sparse ? { sparse: extra.sparse } : {})
    }
  }

  try {
    if (buildController.aborted) {
      buildOutcome = 'aborted'
      buildDetail = buildController.abortDecision?.reasonCode ?? 'disposed'
      notifyIfAborted()
      fail(`建工作树在启动前已中止（${buildDetail}）`)
      return null
    }

    // 稀疏检出一批（§6.2 三步）：共享同一 buildController，取消/中止绝不回落全量
    let sparseOutcome: WorktreeSparseOutcome | undefined
    if (options.sparseDirs?.length) {
      const check = await validateSparseDirs(repoDir, baseSha, options.sparseDirs)
      if (buildController.aborted) {
        buildOutcome = 'aborted'
        buildDetail = buildController.abortDecision?.reasonCode ?? 'user-stop'
        notifyIfAborted()
        fail(`建工作树在稀疏校验后已中止（${buildDetail}）`)
        return null
      }
      if (check.ok) {
        const pooledSparse = await acquirePooledWorktree(root, name, branch, baseSha, ownerTaskId, planned.timeoutMs, options.onCleanupResidue, options.onPoolMiss, check.dirs, buildController)
        if (pooledSparse.status === 'reused') {
          buildOutcome = 'succeeded'
          return pooledSparse.result
        }
        if (pooledSparse.status === 'aborted') {
          buildOutcome = 'aborted'
          buildDetail = pooledSparse.reason
          notifyIfAborted()
          fail(pooledSparse.reason)
          return null
        }
        const runSparseAdd = () => runGit(
          repoDir,
          [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '--no-checkout', '-b', branch, wtPath, ...(baseBranch ? [baseBranch] : [])],
          planned.timeoutMs,
          undefined,
          true,
          checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '创建稀疏工作树骨架' })
        )
        const sparseAdded = options.runAddForTest ? await options.runAddForTest(runSparseAdd) : await runSparseAdd()
        if (sparseAdded.timedOut || sparseAdded.aborted || !sparseAdded.ok) {
          const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
          const killWarn = sparseAdded.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
          buildController.reportCleanupVerification({
            cleaned: false,
            ownership: 'unverifiable',
            residue: cleaned.residue,
            summary: cleaned.residue.length
              ? `稀疏建树${sparseAdded.timedOut ? '超时' : sparseAdded.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
              : `未发现可确认归属的残留，未执行清理${killWarn}`
          })
          if (cleaned.residue.length) {
            try { options.onCleanupResidue?.({ name, reason: `稀疏建树${sparseAdded.timedOut ? '超时' : sparseAdded.aborted ? '中止' : '失败'}${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
          }
          const detail = (sparseAdded.stderr || sparseAdded.stdout).trim().slice(0, 300) || `git worktree add --no-checkout exit ${sparseAdded.code}`
          buildOutcome = (sparseAdded.timedOut || sparseAdded.aborted || buildController.aborted) ? 'aborted' : 'failed'
          buildDetail = detail
          notifyIfAborted()
          fail(sparseAdded.timedOut
            ? `git worktree add --no-checkout 超时（${Math.round(planned.timeoutMs / 1000)}s）${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : '；未发现可确认归属的残留，未执行清理'}；请重派`
            : `${detail}${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : ''}`)
          return null
        }
        // 骨架已建成功：立即写入本次唯一代际归属凭据；若写入失败（如注册已存在代际标记）立刻 fail-closed 保留现场
        const skeletonGen = writeWorktreeGenerationDetailed(wtPath, gitDir)
        if (!skeletonGen.ok) {
          buildDetail = skeletonGen.reason
          fail(`稀疏骨架代际标记写入失败（${skeletonGen.reason}）`)
          await safeVerifiedWorktreeRollback({
            repoDir, root, gitDir, wtPath, branch,
            unwrittenCode: skeletonGen.code,
            allowBranchDelete: !branchPreexisting,
            expectedBranchTipSha: baseSha,
            reasonPrefix: '稀疏骨架代际标记写入失败',
            controller: buildController,
            onCleanupResidue: options.onCleanupResidue,
            ownerTaskId,
            name
          })
          return null
        }
        const sparseRun = await runSparseCheckoutSteps(
          wtPath,
          check.dirs,
          planned.timeoutMs,
          checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '稀疏检出工作树' })
        )
        if (!sparseRun.ok && !sparseRun.recovered) {
          // 凭骨架成功时写入的代际标记重验本人归属：核验通过且树杀已确认才清理本人目录与未偏离基线的分支；
          // 现场若被替换或树杀未确认则严格 fail-closed 保留
          const rollback = await safeVerifiedWorktreeRollback({
            repoDir, root, gitDir, wtPath, branch,
            generationId: skeletonGen.generationId,
            allowBranchDelete: !branchPreexisting,
            expectedBranchTipSha: baseSha,
            treeKillConfirmed: sparseRun.treeKillConfirmed,
            reasonPrefix: sparseRun.aborted || sparseRun.timedOut ? '稀疏检出中止/超时' : '稀疏检出失败且回落全量失败',
            controller: buildController,
            onCleanupResidue: options.onCleanupResidue,
            ownerTaskId,
            name
          })
          buildOutcome = (buildController.aborted || sparseRun.aborted || sparseRun.timedOut) ? 'aborted' : 'failed'
          buildDetail = sparseRun.reason
          notifyIfAborted()
          fail(`稀疏检出失败且回落全量失败：${sparseRun.reason}${rollback.residue.length ? `；${rollback.summary}` : ''}`)
          return null
        }
        const created = await finalizeCreatedWorktree(buildController, {
          sparse: sparseRun.ok ? { status: 'applied', dirs: check.dirs } : { status: 'fallback', reason: sparseRun.reason },
          ...(sparseRun.ok ? { sparseDirs: check.dirs } : {}),
          existingGenerationId: skeletonGen.generationId
        })
        if (created) buildOutcome = 'succeeded'
        return created
      }
      sparseOutcome = { status: 'fallback', reason: check.reason }
    }

    // 池化复用先行：共享同一 buildController；中止/取消绝不当 pool miss 回落全量
    const pooled = await acquirePooledWorktree(root, name, branch, baseSha, ownerTaskId, planned.timeoutMs, options.onCleanupResidue, options.onPoolMiss, undefined, buildController)
    if (pooled.status === 'reused') {
      buildOutcome = 'succeeded'
      return sparseOutcome ? { ...pooled.result, sparse: sparseOutcome } : pooled.result
    }
    if (pooled.status === 'aborted') {
      buildOutcome = 'aborted'
      buildDetail = pooled.reason
      notifyIfAborted()
      fail(pooled.reason)
      return null
    }
    // 池非空经历异步复用尝试后才重查分支；池为空时入口刚核验过且零 await，避免在极短超时前多起一次 git 子进程
    const postPoolBranch = pooled.tried ? await branchExists(repoDir, branch) : false
    const postPoolDir = pathEntryExists(wtPath)
    if (postPoolBranch || postPoolDir) {
      const occupiedLabel = postPoolBranch ? `托管分支已存在（${branch}）` : `worktree 目录已存在（${wtPath}）`
      fail(occupiedLabel)
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'foreign',
        residue: [postPoolBranch ? `分支 ${branch}` : `目录 ${wtPath}`],
        summary: `${occupiedLabel}，属非本人或既存资产，拒绝接管且未执行清理`
      })
      buildDetail = occupiedLabel
      return null
    }

    const heavyFullCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
    const runAdd = () => runGit(
      repoDir,
      [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', '-b', branch, wtPath, ...(baseBranch ? [baseBranch] : [])],
      planned.timeoutMs,
      undefined,
      true,
      checkoutProgressWatch(planned.timeoutMs, options.addTimeoutMs === undefined, options.onCheckoutProgress, { controller: buildController, phaseLabel: '检出隔离工作树' })
    )
    const gated = await withRepoCheckoutGate(
      root,
      heavyFullCheckout,
      () => options.runAddForTest ? options.runAddForTest(runAdd) : runAdd(),
      { onWaitStart: () => buildController.pause(), onAcquired: () => buildController.resume(), controller: buildController }
    )
    if (!gated.ok) {
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `建树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      buildOutcome = 'aborted'
      buildDetail = gated.abortReason
      notifyIfAborted()
      fail(`git worktree add 在检出队列中已中止（${gated.abortReason}）`)
      return null
    }
    const out = gated.value
    if (out.timedOut) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      const killWarn = out.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树超时${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树超时${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      const cleanupNote = cleaned.residue.length
        ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}`
        : '；未发现可确认归属的残留，未执行清理'
      buildOutcome = 'aborted'
      notifyIfAborted()
      fail(`git worktree add 超时（${Math.round(Math.max(planned.timeoutMs, out.elapsedMs ?? 0) / 1000)}s${out.lastProgress ? `，停滞于 ${out.lastProgress.percent}% (${out.lastProgress.done}/${out.lastProgress.total})` : ''}）${cleanupNote}；请重派`)
      return null
    }
    if (out.aborted) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      const killWarn = out.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树中止（${out.abortReason ?? 'user-stop'}${killWarn}）后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `建树中止后未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树中止${killWarn}后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      buildOutcome = 'aborted'
      buildDetail = out.abortReason ?? 'user-stop'
      notifyIfAborted()
      fail(`git worktree add 已中止（${out.abortReason ?? 'user-stop'}）${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : '；未发现可确认归属的残留，未执行清理'}`)
      return null
    }
    if (!out.ok) {
      const cleaned = await inspectWorktreeAddResidue(repoDir, gitDir, wtPath, branch, !branchPreexisting, !dirPreexisting)
      buildController.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `建树失败后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : '未发现可确认归属的残留，未执行清理'
      })
      if (cleaned.residue.length) {
        try { options.onCleanupResidue?.({ name, reason: `建树失败后归属无法核验，保留现场：${cleaned.residue.join('、')}`, ownerTaskId }) } catch { /* 时间线出口失败不掩盖主失败 */ }
      }
      const detail = (out.stderr || out.stdout).trim().slice(0, 300) || `git worktree add exit ${out.code}`
      buildDetail = detail
      fail(`${detail}${cleaned.residue.length ? `；归属无法核验，现场保留：${cleaned.residue.join('、')}` : ''}`)
      return null
    }
    const created = await finalizeCreatedWorktree(buildController, sparseOutcome ? { sparse: sparseOutcome } : {})
    if (created) buildOutcome = 'succeeded'
    return created
  } finally {
    notifyIfAborted()
    buildController.finish(buildOutcome, buildDetail)
  }
}

export async function createWorktree(
  repoDir: string,
  name: string,
  baseBranch?: string,
  ownerTaskId = '',
  onError?: (message: string) => void,
  options: WorktreeCreateOptions = {}
): Promise<WorktreeCreateResult | null> {
  if (options.monitor?.manager?.isDisposed()) {
    try { options.onAborted?.(preflightAbortDecision('disposed')) } catch {}
    try { onError?.('建工作树在启动前已中止（disposed）') } catch {}
    return null
  }
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name)) {
    return createWorktreeUnlocked(repoDir, name, baseBranch, ownerTaskId, onError, options)
  }
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const root = path.dirname(commonGitDir(repoDir, gcd))
  const targetPath = path.join(managedRoot(root), name)
  return withWorktreePathLock(targetPath, () => createWorktreeUnlocked(repoDir, name, baseBranch, ownerTaskId, onError, options))
}

/** 为领队创建检出**既有分支**（集成分支）的托管 worktree——不建新分支。
 *  与 createWorktree 同一登记/回收渠道（owner metadata + 删任务连带回收 + 启动清扫）；
 *  元数据写失败回滚 worktree 但**绝不删分支**：集成分支承载集成结果。
 *  同名目录已存在（上一轮集成建过）时，仅当它恰好检出目标分支才复用；失败返回 null。 */
export async function createWorktreeAtBranch(
  repoDir: string,
  name: string,
  branch: string,
  ownerTaskId = '',
  options: { allowPoolReuse?: boolean; monitor?: WorktreeBuildMonitorContext } = {}
): Promise<WorktreeCreateResult | null> {
  if (options.monitor?.manager?.isDisposed()) return null
  if (!(await isGitRepo(repoDir)) || !validWorktreeName(name) || !branch) return null
  const gcd = (await git(repoDir, ['rev-parse', '--git-common-dir'])).trim()
  const gitDir = commonGitDir(repoDir, gcd)
  const root = path.dirname(gitDir)
  const worktreeDir = managedRoot(root)
  const wtPath = path.join(worktreeDir, name)
  if (!isWithin(worktreeDir, wtPath)) return null
  const baseSha = (await git(root, ['rev-parse', '--verify', '--quiet', branch], 15000, readOnlyGitEnv())).trim()
  if (!baseSha) return null
  fs.mkdirSync(worktreeDir, { recursive: true })
  // 集成建树与 worker 建树同一规模档位：8 万文件仓 60s 固定超时必被检出击穿（残尸现场
  // 见 locked=initializing + index.lock），小仓维持 60s 基线不变
  const planned = await planWorktreeAddTimeout(root, root)
  const heavyCheckout = isLargeRepoScale(planned.fileCount ?? 0, planned.totalBytes)
  const controller = openWorktreeBuildMonitor({
    baseTimeoutMs: planned.timeoutMs,
    allowProgressExtension: true,
    maxTimeoutMs: WORKTREE_ADD_PROGRESS_MAX_TIMEOUT_MS,
    stallTimeoutMs: WORKTREE_ADD_PROGRESS_STALL_MS,
    deferEndEvent: true
  }, {
    targetId: name,
    targetLabel: `集成分支 ${branch}`,
    ...(options.monitor ?? {})
  })
  let outcome: 'succeeded' | 'failed' | 'aborted' = 'failed'
  let detail: string | undefined
  try {
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'disposed'
      return null
    }
    if (options.allowPoolReuse) {
      const pooled = await acquirePooledTreeForBranch(root, branch, baseSha, ownerTaskId, planned.timeoutMs, controller)
      if (pooled.status === 'reused') {
        outcome = 'succeeded'
        return pooled.result
      }
      if (pooled.status === 'occupied') {
        outcome = 'failed'
        detail = pooled.reason
        return null
      }
      if (pooled.status === 'aborted') {
        outcome = 'aborted'
        detail = pooled.reason
        return null
      }
    }
    const gated = await withRepoCheckoutGate(
      root,
      heavyCheckout,
      () => runGit(
        root,
        [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'worktree', 'add', wtPath, branch],
        planned.timeoutMs,
        undefined,
        true,
        checkoutProgressWatch(planned.timeoutMs, true, undefined, { controller, phaseLabel: `检出分支 ${branch}` })
      ),
      { onWaitStart: () => controller.pause(), onAcquired: () => controller.resume(), controller }
    )
    if (!gated.ok) {
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: [],
        summary: `集成工作树在检出排队门闩等待期间中止（${gated.abortReason}），未启动 git 检出且无残留`
      })
      outcome = 'aborted'
      detail = gated.abortReason
      return null
    }
    const added = gated.value
    if (added.timedOut || added.aborted) {
      const cleaned = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      const killWarn = added.treeKillConfirmed === false ? '（进程树终止未确认）' : ''
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: cleaned.residue,
        summary: cleaned.residue.length
          ? `集成工作树${added.timedOut ? '超时' : '中止'}${killWarn}后归属无法核验，保留现场未执行清理：${cleaned.residue.join('、')}`
          : `未发现可确认归属的残留，未执行清理${killWarn}`
      })
      if (cleaned.residue.length) console.warn(`[git] 集成 worktree ${added.timedOut ? '超时' : '中止'}${killWarn}后归属无法核验，保留现场（${wtPath}）：${cleaned.residue.join('、')}`)
      outcome = 'aborted'
      return null
    }
    if (!added.ok) {
      const retained = await inspectWorktreeAddResidue(root, gitDir, wtPath, branch, false)
      controller.reportCleanupVerification({
        cleaned: false,
        ownership: 'unverifiable',
        residue: retained.residue,
        summary: retained.residue.length
          ? `集成工作树建立失败后归属无法核验，保留现场未执行清理：${retained.residue.join('、')}`
          : '未发现可确认归属的残留，未执行清理'
      })
      if (retained.residue.length) console.warn(`[git] 集成 worktree 建立失败，归属无法核验，保留现场（${wtPath}）：${retained.residue.join('、')}`)
      detail = (added.stderr || added.stdout).trim().slice(0, 240)
      return null
    }
    const genRes = writeWorktreeGenerationDetailed(wtPath, gitDir)
    if (!genRes.ok) {
      // I16 Blocker 防线：代际标记写入失败绝不强删目录，fail-closed 保留现场
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        unwrittenCode: genRes.code,
        allowBranchDelete: false,
        reasonPrefix: '集成工作树代际标记写入失败',
        controller,
        ownerTaskId,
        name
      })
      detail = genRes.reason
      return null
    }
    const generationId = genRes.generationId
    if (controller.aborted) {
      outcome = 'aborted'
      detail = controller.abortDecision?.reasonCode ?? 'user-stop'
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: `集成工作树元数据落盘前已中止（${detail}）`,
        controller,
        ownerTaskId,
        name
      })
      return null
    }
    appendGitExcludes(gitDir, SYSTEM_SIDECAR_DIRS)
    const metadata: WorktreeInfo = {
      ownerTaskId,
      generationId,
      repoDir: root,
      path: wtPath,
      branch,
      baseSha,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    }
    try { writeMetadata(metadata) } catch {
      await safeVerifiedWorktreeRollback({
        repoDir: root, root, gitDir, wtPath, branch,
        generationId,
        allowBranchDelete: false,
        reasonPrefix: '集成工作树元数据写入失败',
        controller,
        ownerTaskId,
        name
      })
      return null
    }
    outcome = 'succeeded'
    return { path: wtPath, branch, metadata, monitorId: controller.monitorId }
  } finally {
    controller.finish(outcome, detail)
  }
}

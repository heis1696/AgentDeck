// 过期与残尸工作树的清扫，以及已交付快照的退役。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo } from '../../shared/types'
import { processOwnerState } from '../persistence'
import type { WorktreePruneResult } from './types'
import { runGit, gitError, runGitWithLockRetry, readOnlyGitEnv } from './exec'
import {
  managedRoot,
  WORKTREE_METADATA_DIR,
  DEFAULT_WORKTREE_MAX_AGE_MS,
  WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS,
  worktreePathKey,
  metadataFile,
  sameWorktreePath,
  MANAGED_BRANCH_PREFIX
} from './paths'
import { repositoryRoot, commonGitDir, listLocalBranches, branchExists, isIntegrationBranch } from './repo'
// 变异测试（smoke-monitor-invariants）注入的旧实现会引用 currentWorktreeGeneration、writeMetadata，需在本文件作用域内。
import {
  currentWorktreeGeneration,
  writeMetadata,
  listWorktreeMetadata,
  listMetadataFileNames,
  listManagedWorktreeRegistrations,
  readMetadataFile,
  registeredWorktreeForPath,
  hasMergeScaffoldMarker,
  MERGE_SCAFFOLD_MARKER,
  removeMetadata,
  verifyWorktreeGeneration
} from './worktree-metadata'
import type { RegisteredWorktree } from './worktree-metadata'
import { withWorktreePathLock } from './locks'
// 变异测试（smoke-monitor-invariants）注入的旧实现会引用 deleteBranchWithRetry，需在本文件作用域内。
import { deleteBranchWithRetry, removeWorktreeDir } from './worktree-remove'
import { worktreePoolByRepo, WORKTREE_POOL_OWNER } from './pool-state'
import { reclaimWorktree } from './reclaim'

export interface WorktreePruneLease { release(): void }

/** 清扫带可靠 owner metadata 的遗留 worktree。缺失归属的目录或 Git 注册仅报告并保留；
 *  keepTask 第二参传入该目录的 owner metadata：续链集成 worktree 的保留判定需要它。 */
export async function pruneWorktrees(
  repoDir: string,
  keepTask: (taskId: string, worktree?: WorktreeInfo) => boolean = () => false,
  options: {
    maxAgeMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    claimWorktree?: (taskId: string, mergeWorktree: boolean) => WorktreePruneLease | undefined
    beforeReclaim?: (wtDir: string) => Promise<boolean>
  } = {}
): Promise<WorktreePruneResult> {
  const root = await repositoryRoot(repoDir)
  const result: WorktreePruneResult = { repoDir: root ?? repoDir, scanned: 0, removed: [], retained: [], failed: [] }
  if (!root) return result
  const worktreeDir = managedRoot(root)
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(worktreeDir, { withFileTypes: true }) } catch {}
  const names = new Set(entries.filter((entry) => entry.isDirectory() && entry.name !== WORKTREE_METADATA_DIR).map((entry) => entry.name))
  for (const metadata of listWorktreeMetadata(root)) names.add(path.basename(metadata.path))
  for (const name of listMetadataFileNames(root)) names.add(name)
  const common = await runGit(root, ['rev-parse', '--git-common-dir'])
  const gitDir = common.ok && common.stdout.trim() ? commonGitDir(root, common.stdout.trim()) : ''
  const registrations = gitDir ? listManagedWorktreeRegistrations(root, gitDir) : new Map<string, RegisteredWorktree>()
  for (const name of registrations.keys()) names.add(name)
  const localBranches = await listLocalBranches(root)
  const hasBranch = async (branch: string) => localBranches ? localBranches.has(branch) : await branchExists(root, branch)
  const now = options.now ?? Date.now()
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_WORKTREE_MAX_AGE_MS)
  const initializingCorpseMinAgeMs = Math.max(0, options.initializingCorpseMinAgeMs ?? WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS)
  // 遍历按路径键去重：磁盘目录（真实写法）与 sidecar/Git 注册表记录的别名写法是同一棵树，
  // 折叠后重复计数会把同一现场扫两遍（第二遍因第一遍已收场误报「元数据缺失」）
  const scannedKeys = new Set<string>()
  for (const name of names) {
    const scanKey = worktreePathKey(path.join(worktreeDir, name))
    if (scannedKeys.has(scanKey)) continue
    scannedKeys.add(scanKey)
    const wtPath = path.join(worktreeDir, name)
    const sidecarPath = metadataFile(root, name)
    const metadata = readMetadataFile(sidecarPath)
    result.scanned++
    // 登记查找与世代核验同一套折叠语义（registeredWorktreeForPath）：磁盘目录名与
    // Git 注册表键仅大小写不同（别名写法落盘的 gitdir）时，字面量键取不到登记。
    // I16 反归属自证红线：无独立 sidecar 凭据的 .agentdeck-merge-* 绝不读取现场 agentdeck-generation 自证归属，一律保留并上报 failed。
    const registration = registeredWorktreeForPath(registrations, wtPath)
    const reliableMetadata = metadata
      // 元数据 repoDir/path 与现场的一致性按别名折叠判定：另一进程按别名写法落盘的
      // 元数据不得被误判「不匹配」而拒绝清扫（漏回收），也不得放过真正错位的登记
      && sameWorktreePath(metadata.repoDir, root)
      && sameWorktreePath(metadata.path, wtPath)
      && !!metadata.ownerTaskId.trim()
    if (!metadata || !reliableMetadata) {
      // I16 合并脚手架优先拒收门禁：缺少可靠独立 owner sidecar 的 .agentdeck-merge-* 绝不得走 initializing 残尸或空目录例外强删
      if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)) {
        const registeredBranchExists = registration?.branch ? await hasBranch(registration.branch) : false
        const evidence = [
          fs.existsSync(wtPath) ? `目录 ${wtPath}` : '',
          registration ? `git 注册 ${registration.registrationPath}${registration.head ? '' : ' (missing HEAD)'}` : '',
          registeredBranchExists ? `分支 ${registration?.branch}` : ''
        ].filter(Boolean).join('；')
        result.failed.push({
          name,
          reason: `merge 脚手架缺少可靠 owner 元数据，现场保留且未尝试清理${evidence ? `：${evidence}` : ''}`
        })
        continue
      }
      // 磁盘目录与 Git 注册都已彻底不存在的坏/陈旧 sidecar：安全回收侧车文件本身（不删分支），
      // 不再作为无主残留误报进 failed 清单。
      if (!fs.existsSync(wtPath) && !registration) {
        removeMetadata(root, name)
        continue
      }
      const isInitializingCorpse = !metadata
        && !fs.existsSync(sidecarPath)
        && !!registration?.locked
        && registration.lockedReason === 'initializing'
      if (isInitializingCorpse) {
        const inPool = worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath)) ?? false
        const dirStat = (() => { try { return fs.statSync(wtPath) } catch { return null } })()
        const corpseStamp = registration.lockedMtimeMs ?? dirStat?.mtimeMs ?? dirStat?.birthtimeMs ?? now
        if (inPool) {
          result.retained.push({ name, reason: 'worktree is active in the reuse pool' })
          continue
        }
        if (initializingCorpseMinAgeMs > 0 && now - corpseStamp < initializingCorpseMinAgeMs) {
          result.retained.push({ name, reason: 'initializing worktree is within grace window' })
          continue
        }
        if (keepTask(name, {
          ownerTaskId: name,
          generationId: '',
          repoDir: root,
          path: wtPath,
          branch: registration.branch ?? '',
          baseSha: '',
          createdAt: corpseStamp,
          cleanupStatus: 'active'
        })) {
          result.retained.push({ name, reason: 'initializing worktree belongs to active task' })
          continue
        }
        const lease = options.claimWorktree?.(name, true)
        if (!lease) {
          result.retained.push({ name, reason: 'cleanup ownership could not be established' })
          continue
        }
        try {
          const outcome = await withWorktreePathLock(wtPath, async () => {
            if (readMetadataFile(sidecarPath)) return { status: 'retained' as const, reason: 'owner metadata appeared concurrently' }
            if (worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath))) {
              return { status: 'retained' as const, reason: 'worktree entered reuse pool concurrently' }
            }
            if (options.beforeReclaim && !(await options.beforeReclaim(wtPath))) {
              return { status: 'retained' as const, reason: 'worktree session release was aborted before cleanup' }
            }
            if (fs.existsSync(wtPath)) {
              const removed = await removeWorktreeDir(root, wtPath, { force: true, unlockLocked: true })
              if (!removed.ok) return { status: 'failed' as const, reason: gitError(removed) }
              return { status: 'removed' as const }
            }
            try { fs.rmSync(path.join(registration.registrationPath, 'locked'), { force: true }) } catch {}
            const pruned = await runGitWithLockRetry(root, ['worktree', 'prune'], 30000, undefined, true)
            if (!pruned.ok) return { status: 'failed' as const, reason: gitError(pruned) }
            return { status: 'removed' as const }
          })
          if (outcome.status === 'removed') result.removed.push(name)
          else if (outcome.status === 'retained') result.retained.push({ name, reason: outcome.reason ?? 'retained' })
          else result.failed.push({ name, reason: outcome.reason ?? 'cleanup failed' })
          continue
        } finally {
          lease.release()
        }
      }
      // 项8：无主空树残骸回收——三方归属证据全空（无 sidecar 元数据、无 Git 注册）
      // 且目录本身为空：识别为建树中断残骸回收。rmdir 只接受空目录，天然不误删
      // 有内容的树；有任何证据（注册/分支/元数据错位）的现场仍走下方 failed 清单
      // 保留（证据清单可见），绝不凭「看起来没主」动有内容的树。
      const ownerlessEmpty = !metadata && !registration && (() => {
        try { return fs.existsSync(wtPath) && fs.readdirSync(wtPath).length === 0 } catch { return false }
      })()
      if (ownerlessEmpty) {
        try { fs.rmdirSync(wtPath); result.removed.push(name); continue } catch { /* rmdir 失败（竞态占用等）落回 failed 清单 */ }
      }
      const registeredBranchExists = registration?.branch ? await hasBranch(registration.branch) : false
      const evidence = [
        fs.existsSync(wtPath) ? `目录 ${wtPath}` : '',
        registration ? `git 注册 ${registration.registrationPath}${registration.head ? '' : ' (missing HEAD)'}` : '',
        registeredBranchExists ? `分支 ${registration?.branch}` : ''
      ].filter(Boolean).join('；')
      result.failed.push({
        name,
        reason: `owner 元数据缺失或不匹配，现场保留且未尝试清理${evidence ? `：${evidence}` : ''}`
      })
      continue
    }
    // merge 临时目录（.agentdeck-merge-* / .agentdeck-merge-detach-*）是施工脚手架非成果载体：
    // 集成结果都落在分支上，owner 存续（哪怕在册且检出同一集成分支）不构成保留理由——
    // crashLeftover 判定先于 keepTask，直接进回收流程（租约照拿，拿不到 retain 待下轮）；
    // isIntegrationBranch 守卫照旧：只删目录与侧车，集成分支仅删任务的显式路径可带走。
    const crashLeftover = hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)
    const owner = metadata.ownerTaskId
    const pooledEntry = metadata?.ownerTaskId === WORKTREE_POOL_OWNER
    if (pooledEntry && worktreePoolByRepo.get(worktreePathKey(root))?.has(worktreePathKey(wtPath))) {
      result.retained.push({ name, reason: 'worktree is active in the reuse pool' })
      continue
    }
    if (pooledEntry && processOwnerState(metadata?.poolProcess) !== 'dead') {
      result.retained.push({ name, reason: 'pool owner process is live or cannot be verified dead' })
      continue
    }
    if (!crashLeftover && owner && owner !== WORKTREE_POOL_OWNER && keepTask(owner, metadata ?? undefined)) {
      result.retained.push({ name, reason: 'owner task or Git operation is still active' })
      continue
    }
    if (metadata?.cleanupStatus === 'removed' && !fs.existsSync(wtPath)
      && metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) && !(await hasBranch(metadata.branch))) {
      if (registration) {
        result.failed.push({ name, reason: `worktree directory and branch are gone but Git registration remains: ${registration.registrationPath}`, ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      }
      continue
    }
    if (!metadata.generationId) {
      result.failed.push({ name, reason: 'legacy worktree metadata has no generation identity', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      continue
    }
    const generationMismatch = await verifyWorktreeGeneration(
      root,
      wtPath,
      metadata.generationId,
      metadata.cleanupStatus === 'pooled' ? undefined : metadata.branch || undefined
    )
    // 项4：目录已消失的条目不再被盘面代际核验失败拦在 failed 清单外——核验依赖
    // 目录内指针/标记，目录不在必败；放行到下游（removed 状态的既有收场流程 /
    // reclaimWorktreeUnlocked 的受检 prune + 证据核验分支删除）。目录还在的树
    // 照旧 fail-closed。
    if (generationMismatch && fs.existsSync(wtPath)) {
      // 池损坏条目的脱池留痕（retainUnverifiablePoolEntry 标记的 failed 记录）随清扫
      // 上报一并可见：重启清扫可凭处置记录识别「这是复用时代际校验失败脱池的现场」
      const recordedDisposal = metadata.cleanupStatus === 'failed' && metadata.cleanupReason
        ? `；处置记录：${metadata.cleanupReason}`
        : ''
      const reason = `${generationMismatch}${metadata.branch ? `; branch ${metadata.branch} retained` : ''}${recordedDisposal}`
      result.failed.push({ name, reason, ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      continue
    }
    if (metadata?.cleanupStatus === 'removed' && !fs.existsSync(wtPath)) {
      if (metadata.branch.startsWith(MANAGED_BRANCH_PREFIX) && !(await hasBranch(metadata.branch))) {
        // Already fully reclaimed; retain the sidecar as an audit record.
        continue
      }
      if (isIntegrationBranch(metadata.branch)) {
        result.retained.push({ name, reason: 'integration branch is only deletable via explicit task deletion' })
      } else {
        // I16：历史 removed 审计侧车在目录与注册已清空后不具备删除同名重建/保留分支的独立归属凭据，一律保留分支
        result.retained.push({ name, reason: 'worktree already removed; audit sidecar cannot authorize deleting a recreated or kept branch' })
      }
      continue
    }
    if (metadata?.manualKeep) {
      result.retained.push({ name, reason: 'manual keep requested' })
      continue
    }
    const stat = (() => { try { return fs.statSync(wtPath) } catch { return null } })()
    const createdAt = metadata?.createdAt ?? stat?.birthtimeMs ?? stat?.mtimeMs ?? now
    if (!crashLeftover && maxAgeMs > 0 && now - createdAt < maxAgeMs) {
      result.retained.push({ name, reason: 'within retention window' })
      continue
    }
    const lease = pooledEntry ? undefined : options.claimWorktree?.(owner, crashLeftover)
    if (!lease && !pooledEntry) {
      result.retained.push({ name, reason: 'cleanup ownership could not be established' })
      continue
    }
    try {
      // 集成分支与死亡复用池条目对清扫路径只减目录、不减分支：
      // 集成分支结果落在分支上；复用池条目归池时已 detach，旧侧车所记分支可能已被外力重建，绝不凭旧池目录代际授权删枝。
      // 施工脚手架对脏判定豁免（force）：租约已确保无在途 Git 操作、仓库任务全部终态，
      // 崩溃残留的冲突/半成品状态不构成保留理由。
      const reclaimOptions = {
        ...(crashLeftover ? { force: true } : {}),
        deleteBranch: !pooledEntry && !isIntegrationBranch(metadata?.branch),
        expectedOwnerTaskId: metadata.ownerTaskId,
        expectedGenerationId: metadata.generationId,
        expectedPoolLeaseId: metadata.poolLeaseId,
        expectedBranch: metadata.branch,
        beforeReclaim: options.beforeReclaim
      }
      const reclaimed = await reclaimWorktree(wtPath, reclaimOptions)
      if (reclaimed.ok) result.removed.push(name)
      else if (reclaimed.residue?.length) {
        // 部分成功（目录已回收、分支/注册残留）映射进 failed：启动清扫的接线
        // （index.ts/system.ts → noteWorktreeCleanupFailure）据此把残留记上时间线，
        // 不再混进 retained 静默——这是「重派 branch already exists」连环的可见化出口。
        result.failed.push({ name, reason: reclaimed.reason ?? 'partial cleanup', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
      }
      else if (reclaimed.status === 'retained') result.retained.push({ name, reason: reclaimed.reason ?? 'retained by policy' })
      else result.failed.push({ name, reason: reclaimed.reason ?? 'cleanup failed', ...(owner && owner !== name ? { ownerTaskId: owner } : {}) })
    } finally {
      lease?.release()
    }
  }
  return result
}

/** Startup wrapper（maxAgeMs 默认 0）：返回完整报告而非仅 removed 名单——启动清扫据此把
 *  回收失败（含 merge 尸体占用）记上时间线，不再静默丢弃。 */
export async function sweepWorktrees(
  repoDir: string,
  keepTask: (taskId: string, worktree?: WorktreeInfo) => boolean,
  options: {
    maxAgeMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    claimWorktree?: (taskId: string, mergeWorktree: boolean) => WorktreePruneLease | undefined
    beforeReclaim?: (wtDir: string) => Promise<boolean>
  } = {}
): Promise<WorktreePruneResult> {
  // Ownerless worktrees remain fail-closed even when clean; callers receive them in failed.
  const report = await pruneWorktrees(repoDir, keepTask, {
    ...options,
    maxAgeMs: options.maxAgeMs ?? 0
  })
  await retireDeliveredSnapshots(repoDir, options.now ?? Date.now()).catch(() => {})
  return report
}

async function retireDeliveredSnapshots(root: string, now: number): Promise<void> {
  const env = readOnlyGitEnv()
  const snapshots = await runGit(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:unix)%00%(subject)%00%(symref)', 'refs/agentdeck/staging/'], 15000, env)
  if (!snapshots.ok || !snapshots.stdout.trim()) return
  const history = await runGit(root, ['log', '--first-parent', '-256', '--format=%T', 'HEAD', '--'], 15000, env)
  if (!history.ok) return
  const committed = new Set(history.stdout.trim().split(/\r?\n/))
  for (const record of snapshots.stdout.split(/\r?\n/)) {
    const [ref, oid, tree, timestamp, subject, symbolic] = record.split('\0')
    if (!/^refs\/agentdeck\/staging\/[a-f0-9]{64}$/.test(ref) || symbolic !== '' || subject !== 'agentdeck: workspace snapshot') continue
    if (!committed.has(tree) || !/^\d+$/.test(timestamp) || now - Number(timestamp) * 1000 < 30 * 86400000) continue
    await runGit(root, ['update-ref', '--no-deref', '-d', ref, oid], 15000, env)
  }
}

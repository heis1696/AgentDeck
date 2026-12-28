// 工作树盘点：分类、占用体积与可清理性。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInspectItem, WorktreeInspectKind } from '../../shared/contracts'
import type { Task } from '../../shared/types'
import { processOwnerState } from '../persistence'
import { runGit, readOnlyGitEnv } from './exec'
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
import {
  listWorktreeMetadata,
  listMetadataFileNames,
  listManagedWorktreeRegistrations,
  readMetadataFile,
  registeredWorktreeForPath,
  removeMetadata,
  hasMergeScaffoldMarker,
  MERGE_SCAFFOLD_MARKER,
  verifyWorktreeGeneration,
  shouldKeepTaskWorktree,
  isDismissedIntegration,
  isSharedManagedTreeHolder
} from './worktree-metadata'
import type { RegisteredWorktree } from './worktree-metadata'
import { worktreePoolByRepo, WORKTREE_POOL_OWNER } from './pool-state'

const DIR_SIZE_MAX_DEPTH = 32
const DIR_SIZE_TIME_BUDGET_MS = 1500

async function measureDirSizeBytes(dir: string, deadlineMs: number, depth = 0): Promise<{ bytes: number; truncated: boolean }> {
  if (!fs.existsSync(dir)) return { bytes: 0, truncated: false }
  if (depth > DIR_SIZE_MAX_DEPTH || Date.now() > deadlineMs) return { bytes: 0, truncated: true }
  let bytes = 0
  let truncated = false
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes: 0, truncated: true }
  }
  for (const entry of entries) {
    if (Date.now() > deadlineMs) {
      truncated = true
      break
    }
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      const sub = await measureDirSizeBytes(full, deadlineMs, depth + 1)
      bytes += sub.bytes
      if (sub.truncated) truncated = true
    } else if (entry.isFile()) {
      try {
        const st = await fs.promises.stat(full)
        bytes += st.size
      } catch {}
    }
  }
  return { bytes, truncated }
}

/** 盘点指定仓库下 `.agentdeck-worktrees` 的占盘与状态分类（只读扫描，不触发清理或解锁）。 */
export async function inspectWorktrees(
  repoDir: string,
  tasks: readonly Task[],
  options: {
    maxAgeMs?: number
    maxIntegratedIdleMs?: number
    initializingCorpseMinAgeMs?: number
    now?: number
    /** Git 工作台只读取归属和状态，跳过递归容量统计。清理页面默认保留统计。 */
    measureSize?: boolean
    recycleStaleMetadata?: boolean
  } = {}
): Promise<WorktreeInspectItem[]> {
  const root = await repositoryRoot(repoDir)
  if (!root) return []
  const worktreeDir = managedRoot(root)
  let entries: fs.Dirent[] = []
  try { entries = fs.readdirSync(worktreeDir, { withFileTypes: true }) } catch {}
  const names = new Set(entries.filter((entry) => entry.isDirectory() && entry.name !== WORKTREE_METADATA_DIR).map((entry) => entry.name))
  for (const metadata of listWorktreeMetadata(root)) names.add(path.basename(metadata.path))
  for (const name of listMetadataFileNames(root)) names.add(name)
  const common = await runGit(root, ['rev-parse', '--git-common-dir'], 15000, readOnlyGitEnv())
  const gitDir = common.ok && common.stdout.trim() ? commonGitDir(root, common.stdout.trim()) : ''
  const registrations = gitDir ? listManagedWorktreeRegistrations(root, gitDir) : new Map<string, RegisteredWorktree>()
  for (const name of registrations.keys()) names.add(name)
  const localBranches = await listLocalBranches(root)

  const now = options.now ?? Date.now()
  const maxAgeMs = Math.max(0, options.maxAgeMs ?? DEFAULT_WORKTREE_MAX_AGE_MS)
  const initializingCorpseMinAgeMs = Math.max(0, options.initializingCorpseMinAgeMs ?? WORKTREE_INITIALIZING_CORPSE_MIN_AGE_MS)
  const pool = worktreePoolByRepo.get(worktreePathKey(root))
  const scannedKeys = new Set<string>()
  const items: WorktreeInspectItem[] = []

  for (const name of names) {
    const wtPath = path.join(worktreeDir, name)
    const scanKey = worktreePathKey(wtPath)
    if (scannedKeys.has(scanKey)) continue
    scannedKeys.add(scanKey)

    const sidecarPath = metadataFile(root, name)
    const metadata = readMetadataFile(sidecarPath)
    const registration = registeredWorktreeForPath(registrations, wtPath)
    const existsOnDisk = fs.existsSync(wtPath)

    const reliableMetadata = metadata
      && sameWorktreePath(metadata.repoDir, root)
      && sameWorktreePath(metadata.path, wtPath)
      && !!metadata.ownerTaskId.trim()

    // 磁盘目录与 Git 注册都不存在的孤立侧车：无论 cleanupStatus 或元数据是否有效/错位，
    // 巡检一律忽略（不再产出幽灵条目）。仅在 recycleStaleMetadata 开关打开时回收侧车文件本身；
    // 严禁触碰任何 Git 分支（I16：审计侧车绝不授权删枝）。
    if (!existsOnDisk && !registration) {
      if (options.recycleStaleMetadata === true) {
        const metadataOwnerId = metadata?.ownerTaskId
        const activeHolder = !!metadataOwnerId
          && tasks.some((task) => task.id === metadataOwnerId
            && (task.status === 'running' || task.status === 'queued' || task.gitOperation !== undefined))
        const staleAgeMs = metadata ? Math.max(0, now - metadata.createdAt) : undefined
        if (!activeHolder && (!metadata || !reliableMetadata || metadata.cleanupStatus !== 'removed' || (staleAgeMs !== undefined && staleAgeMs >= maxAgeMs))) {
          removeMetadata(root, name)
        }
      }
      continue
    }
    if (!existsOnDisk && reliableMetadata && metadata?.cleanupStatus === 'removed') {
      const hasLiveBranch = Boolean(metadata.branch
        && metadata.branch.startsWith(MANAGED_BRANCH_PREFIX)
        && (localBranches ? localBranches.has(metadata.branch) : await branchExists(root, metadata.branch)))
      if (!hasLiveBranch) {
        if (registration) {
          items.push({
            repoDir: root,
            name,
            path: wtPath,
            ...(metadata.branch ? { branch: metadata.branch } : {}),
            ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
            kind: 'failed',
            createdAt: metadata.createdAt,
            ageMs: Math.max(0, now - metadata.createdAt),
            sizeBytes: 0,
            sizeEstimated: false,
            reclaimable: false,
            reason: `worktree directory and branch are gone but Git registration remains: ${registration.registrationPath}`
          })
        }
        continue
      }
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        branch: metadata.branch,
        ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
        kind: registration ? 'failed' : 'retained',
        createdAt: metadata.createdAt,
        ageMs: Math.max(0, now - metadata.createdAt),
        sizeBytes: 0,
        sizeEstimated: false,
        reclaimable: false,
        reason: registration
          ? `worktree already removed with residual Git registration (${registration.registrationPath}); branch retained (audit sidecar cannot authorize branch deletion)`
          : (isIntegrationBranch(metadata.branch)
            ? 'integration branch is only deletable via explicit task deletion'
            : 'worktree already removed; branch retained (audit sidecar cannot authorize branch deletion)')
      })
      continue
    }
    // 安全不变量（M1 / 14b-ii）：目录消失但 Git 注册残留时绝不能忽略。
    // 可靠 removed 侧车已在上一分支上报 failed；其余元数据状态在这里兜底为不可回收 failed。
    if (!existsOnDisk && registration && !(reliableMetadata && metadata?.cleanupStatus === 'removed')) {
      const branch = metadata?.branch || registration.branch
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        ...(branch ? { branch } : {}),
        ...(metadata?.ownerTaskId && metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
        kind: 'failed',
        ...(metadata?.createdAt !== undefined ? { createdAt: metadata.createdAt, ageMs: Math.max(0, now - metadata.createdAt) } : {}),
        sizeBytes: 0,
        sizeEstimated: false,
        reclaimable: false,
        reason: `worktree directory is gone but Git registration remains: ${registration.registrationPath}`
      })
      continue
    }

    const size = existsOnDisk && options.measureSize !== false
      ? await measureDirSizeBytes(wtPath, Date.now() + DIR_SIZE_TIME_BUDGET_MS)
      : { bytes: 0, truncated: existsOnDisk }
    const stat = existsOnDisk ? (() => { try { return fs.statSync(wtPath) } catch { return null } })() : null

    if (!metadata || !reliableMetadata) {
      // I16 合并脚手架优先拒收门禁：与 pruneWorktrees 同口径，无可靠独立 sidecar 的 merge 目录绝不标为可回收残尸
      if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)) {
        const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          ...(registration?.branch ? { branch: registration.branch } : {}),
          kind: 'orphan',
          ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: false,
          reason: 'merge scaffold missing reliable owner metadata'
        })
        continue
      }
      const isInitCorpse = !metadata && !fs.existsSync(sidecarPath) && !!registration?.locked && registration.lockedReason === 'initializing'
      if (isInitCorpse) {
        const corpseStamp = registration.lockedMtimeMs ?? stat?.mtimeMs ?? stat?.birthtimeMs ?? now
        const ageMs = Math.max(0, now - corpseStamp)
        const inGrace = initializingCorpseMinAgeMs > 0 && ageMs < initializingCorpseMinAgeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          ...(registration.branch ? { branch: registration.branch } : {}),
          kind: inGrace ? 'retained' : 'corpse',
          createdAt: corpseStamp,
          ageMs,
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: !inGrace && !(pool?.has(scanKey) ?? false),
          reason: inGrace ? 'initializing worktree is within grace window' : 'locked initializing corpse'
        })
        continue
      }
      const ownerlessEmpty = !metadata && !registration && (() => {
        try { return existsOnDisk && fs.readdirSync(wtPath).length === 0 } catch { return false }
      })()
      if (ownerlessEmpty) {
        const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
        items.push({
          repoDir: root,
          name,
          path: wtPath,
          kind: 'corpse',
          ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
          sizeBytes: size.bytes,
          sizeEstimated: size.truncated,
          reclaimable: true,
          reason: 'empty orphan directory'
        })
        continue
      }
      const stamp = stat?.birthtimeMs ?? stat?.mtimeMs
      items.push({
        repoDir: root,
        name,
        path: wtPath,
        ...(registration?.branch ? { branch: registration.branch } : {}),
        kind: 'orphan',
        ...(stamp !== undefined ? { createdAt: stamp, ageMs: Math.max(0, now - stamp) } : {}),
        sizeBytes: size.bytes,
        sizeEstimated: size.truncated,
        reclaimable: false,
        reason: 'owner metadata missing or invalid'
      })
      continue
    }

    const owner = tasks.find((t) => t.id === metadata.ownerTaskId)
    const branch = metadata.branch || registration?.branch
    const createdAt = metadata.createdAt ?? stat?.birthtimeMs ?? stat?.mtimeMs
    const ageMs = createdAt !== undefined ? Math.max(0, now - createdAt) : undefined
    const pooledEntry = metadata.ownerTaskId === WORKTREE_POOL_OWNER
    const crashLeftover = hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER)

    let kind: WorktreeInspectKind
    let reclaimable = false
    let reason = ''
    if (crashLeftover) {
      const genMismatch = !metadata.generationId
        ? 'legacy worktree metadata has no generation identity'
        : existsOnDisk
          ? await verifyWorktreeGeneration(root, wtPath, metadata.generationId, metadata.branch || undefined)
          : null
      if (genMismatch) {
        kind = 'failed'
        reclaimable = false
        reason = genMismatch
      } else {
        const kept = shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { now })
        kind = 'corpse'
        reclaimable = !kept
        reason = kept ? 'active merge scaffold' : 'merge scaffold leftover'
      }
    } else if (pooledEntry) {
      const inLivePool = pool?.has(scanKey) ?? false
      const deadProc = processOwnerState(metadata.poolProcess) === 'dead'
      kind = 'pooled'
      reclaimable = !inLivePool && deadProc
      reason = inLivePool
        ? 'active in reuse pool (drainable via deep clean)'
        : deadProc
          ? 'stale pool entry from dead process'
          : 'pool owner process is live or cannot be verified dead'
    } else if (metadata.cleanupStatus === 'failed') {
      kind = 'failed'
      reclaimable = !shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now }) && (maxAgeMs === 0 || (ageMs !== undefined && ageMs >= maxAgeMs))
      reason = metadata.cleanupReason ?? 'previous cleanup failed'
    } else if (
      (owner && owner.integration?.branch && owner.integration.branch === metadata.branch && owner.status !== 'cancelled' && !isDismissedIntegration(owner.integration?.mode))
      || tasks.some((t) => t.id !== metadata.ownerTaskId && isSharedManagedTreeHolder(t, metadata.branch, metadata.path) && sameWorktreePath(t.worktree?.path || t.workdir, metadata.path) && t.status !== 'cancelled')
    ) {
      const kept = shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now })
      const anyActiveHolder = (owner && (owner.status === 'running' || owner.status === 'queued'))
        || tasks.some((t) => t.id !== metadata.ownerTaskId && sameWorktreePath(t.worktree?.path || t.workdir, metadata.path) && (t.status === 'running' || t.status === 'queued'))
      kind = anyActiveHolder ? 'active' : 'integrated'
      reclaimable = !kept
      reason = kept
        ? (kind === 'integrated' ? 'integrated branch checkout (reclaimable via deep clean)' : 'owner or handoff task is active')
        : 'idle integrated worktree directory'
    } else if (shouldKeepTaskWorktree(tasks, root, metadata.ownerTaskId, metadata, { maxIntegratedIdleMs: options.maxIntegratedIdleMs, now })) {
      kind = owner?.status === 'cancelled' || metadata.manualKeep ? 'retained' : 'active'
      reclaimable = false
      reason = owner?.status === 'cancelled' ? 'cancelled task preserved' : 'owner task or Git operation is still active'
    } else if (metadata.manualKeep) {
      kind = 'retained'
      reclaimable = false
      reason = 'manual keep requested'
    } else if (maxAgeMs > 0 && ageMs !== undefined && ageMs < maxAgeMs) {
      kind = 'retained'
      reclaimable = false
      reason = 'within retention window'
    } else {
      kind = 'retained'
      reclaimable = true
      reason = 'expired terminal worktree'
    }

    items.push({
      repoDir: root,
      name,
      path: wtPath,
      ...(branch ? { branch } : {}),
      kind,
      ...(metadata.ownerTaskId !== WORKTREE_POOL_OWNER ? { ownerTaskId: metadata.ownerTaskId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(ageMs !== undefined ? { ageMs } : {}),
      sizeBytes: size.bytes,
      sizeEstimated: size.truncated,
      reclaimable,
      reason
    })
  }
  return items
}

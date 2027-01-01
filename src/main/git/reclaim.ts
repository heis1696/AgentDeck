// 工作树回收（含归还复用池的分派）以及保留标记、归属与清理状态的改写。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeCleanupStatus, WorktreeInfo } from '../../shared/types'
import type { WorktreeCleanupResult } from './types'
import { runGitWithLockRetry, gitError } from './exec'
import type { GitCommandResult } from './exec'
import { sameWorktreePath, worktreePathKey, MANAGED_BRANCH_PREFIX } from './paths'
import { branchExists } from './repo'
import {
  resolveManagedWorktree,
  hasMergeScaffoldMarker,
  MERGE_SCAFFOLD_MARKER,
  verifyWorktreeGeneration,
  isWorktreeIdentityMismatch,
  updateMetadata,
  managedWorktreeRegistrationPresent
} from './worktree-metadata'
import { withWorktreePathLock, acquireWorktreeDeleteLock } from './locks'
import {
  worktreeDirty,
  CLEANUP_RETRY_DELAY_MS,
  removeWorktreeDir,
  deleteBranchAtExpectedSha,
  deleteBranchWithRetry
} from './worktree-remove'
import { WORKTREE_POOL_OWNER, worktreePoolByRepo, releaseWorktreeToPool } from './pool-state'

/** 归属核验没通过（树或分支可能属于别人），区别于「是自己的但没清掉」。 */
export function isForeignWorktree(result: WorktreeCleanupResult | undefined): boolean {
  return !!result && !result.ok
    && (result.code === 'owner-changed' || result.code === 'identity-mismatch' || result.code === 'branch-drifted')
}

const identityCode = (reason: string): Pick<WorktreeCleanupResult, 'code'> =>
  isWorktreeIdentityMismatch(reason) ? { code: 'identity-mismatch' } : {}

interface VerifiedDeliveryReclaim {
  metadata: WorktreeInfo
  dirty: boolean
  beforeRelease: () => Promise<string | null>
  beforePoolRegistration: () => Promise<string | null>
  beforePoolWrite: () => string | null
  markRemoved: () => string | null
}

/** 调用者已持路径锁和删除锁。只走受检归池或定点移除，也不以旧侧车登记失败。 */
async function reclaimVerifiedDelivery(wtDir: string, delivery: VerifiedDeliveryReclaim): Promise<WorktreeCleanupResult> {
  const { metadata, dirty, beforeRelease, beforePoolRegistration, beforePoolWrite, markRemoved } = delivery
  const { repoDir, branch } = metadata
  const target = { path: wtDir, branch }
  if (!dirty && branch.startsWith(MANAGED_BRANCH_PREFIX)) {
    const state = await releaseWorktreeToPool(repoDir, wtDir, branch, metadata, undefined, {
      beforeDetach: beforeRelease, beforeRegister: beforePoolRegistration, beforeWrite: beforePoolWrite
    })
    if (state === 'pooled') return { ...target, ok: true, status: 'pooled', reason: 'returned to worktree pool for reuse' }
    if (state === 'unconfirmed-kill') {
      return { ...target, ok: false, status: 'failed', reason: 'repool switch --detach process-tree termination unconfirmed' }
    }
    if (typeof state === 'object') {
      if ('blocked' in state) return { ...target, ok: false, status: 'retained', reason: state.blocked }
      return { ...target, ok: false, status: 'failed', reason: state.failed }
    }
  }
  const removed = await removeWorktreeDir(repoDir, wtDir, { force: dirty, verifiedDeliveryGuard: beforeRelease })
  if (removed.guardBlocked) return { ...target, ok: false, status: 'retained', reason: removed.guardBlocked }
  if (!removed.ok) return { ...target, ok: false, status: 'failed', reason: gitError(removed) }
  const residue = markRemoved()
  return { ...target, ok: true, status: 'removed', ...(residue ? { residue: [residue] } : {}) }
}

/** Reclaim an isolated worktree with structured fail-closed status.
 *  repool: true 时（且非 force、工作区干净、管理分支）优先归还复用池而非移除——
 *  目录与 git 注册保留、HEAD detach 解绑分支占用（分支生命周期由调用方决定）、元数据挂池标记，下一次派单换基线秒级复用。 */
export async function reclaimWorktree(
  wtDir: string,
  options: { force?: boolean; deleteBranch?: boolean; expectedBranchTipSha?: string; repool?: boolean; repoolTimeoutMs?: number; unlockLocked?: boolean; expectedOwnerTaskId?: string; expectedGenerationId?: string; expectedPoolLeaseId?: string; expectedBranch?: string; allowDetached?: boolean; beforeReclaim?: (wtDir: string) => Promise<boolean>; beforeRemoveAttempt?: () => Promise<string | null> } = {}
): Promise<WorktreeCleanupResult> {
  return withWorktreePathLock(wtDir, () => reclaimWorktreeUnlocked(wtDir, options))
}

export async function reclaimWorktreeUnlocked(
  wtDir: string,
  options: {
    force?: boolean
    deleteBranch?: boolean
    expectedBranchTipSha?: string
    repool?: boolean
    repoolTimeoutMs?: number
    unlockLocked?: boolean
    expectedOwnerTaskId?: string
    expectedGenerationId?: string
    expectedPoolLeaseId?: string
    expectedBranch?: string
    /** 允许树处于分离 HEAD；调用方须在 beforeRemoveAttempt 中自行核对检出状态 */
    allowDetached?: boolean
    beforeReclaim?: (wtDir: string) => Promise<boolean>
    beforeRemoveAttempt?: () => Promise<string | null>
  } | { delivery: VerifiedDeliveryReclaim } = {}
): Promise<WorktreeCleanupResult> {
  if ('delivery' in options) return reclaimVerifiedDelivery(wtDir, options.delivery)
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved) return { ok: false, status: 'failed', path: wtDir, reason: 'path is outside .agentdeck-worktrees' }
  const { repoDir, name, metadata } = resolved
  if (!metadata
    || !metadata.ownerTaskId.trim()
    || !metadata.branch.trim()
    || !sameWorktreePath(metadata.repoDir, repoDir)
    || !sameWorktreePath(metadata.path, wtDir)) {
    return { ok: false, status: 'retained', path: wtDir, code: 'identity-mismatch', reason: 'worktree owner metadata is missing or invalid' }
  }
  if (hasMergeScaffoldMarker(name, MERGE_SCAFFOLD_MARKER) && options.expectedOwnerTaskId === undefined && !options.expectedGenerationId) {
    return { ok: false, status: 'retained', path: wtDir, code: 'identity-mismatch', reason: 'merge scaffold reclaim requires explicit expectedOwnerTaskId or expectedGenerationId' }
  }
  if (options.expectedOwnerTaskId !== undefined && metadata?.ownerTaskId !== options.expectedOwnerTaskId) {
    return { ok: false, status: 'retained', path: wtDir, code: 'owner-changed', reason: 'worktree ownership changed' }
  }
  if ('expectedPoolLeaseId' in options && options.expectedPoolLeaseId !== metadata.poolLeaseId) {
    return { ok: false, status: 'retained', path: wtDir, code: 'identity-mismatch', reason: 'worktree pool lease changed' }
  }
  if (metadata && !metadata.generationId) {
    return { ok: false, status: 'retained', path: wtDir, code: 'identity-mismatch', reason: 'legacy worktree metadata has no generation identity' }
  }
  if (options.expectedGenerationId && metadata?.generationId && options.expectedGenerationId !== metadata.generationId) {
    return { ok: false, status: 'retained', path: wtDir, code: 'identity-mismatch', reason: 'worktree generation metadata changed' }
  }
  if (options.expectedBranch && metadata?.branch !== options.expectedBranch) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree branch metadata changed' }
  }
  const expectedGenerationId = options.expectedGenerationId ?? metadata?.generationId
  // 项4：目录已被外力清掉（崩溃竞态/手工删除）时不因代际核验失败跳过分支处理——
  // 核验盘的是目录内的 .git 指针/admin 标记，目录不在则必败，托管分支会因此永久
  // 滞留（重派撞 already exists 连环的源头之一）。归属证据已由前置检查把门（元数据
  // repoDir/path 严格一致 + expectedOwnerTaskId/expectedGenerationId 匹配 + 池活跃
  // 拒收），盘面代际核验只对「目录还在的树」做；目录不在时走下方受检 prune +
  // 调用方决策的分支删除（集成/非托管分支照旧不动），不强删、可核验、留审计。
  if (expectedGenerationId && fs.existsSync(wtDir)) {
    const generationMismatch = await verifyWorktreeGeneration(
      repoDir,
      wtDir,
      expectedGenerationId,
      metadata?.cleanupStatus === 'pooled' || options.allowDetached ? undefined : metadata?.branch || undefined
    )
    if (generationMismatch) return { ok: false, status: 'retained', path: wtDir, ...identityCode(generationMismatch), reason: generationMismatch }
  }
  if (metadata?.ownerTaskId === WORKTREE_POOL_OWNER && worktreePoolByRepo.get(worktreePathKey(repoDir))?.has(worktreePathKey(wtDir))) {
    return { ok: false, status: 'retained', path: wtDir, reason: 'worktree is active in the reuse pool' }
  }
  // Reliable owner sidecar metadata is required above; branch is guaranteed non-empty.
  const branch = metadata.branch
  // 残留清单：目录已回收但 git 注册/分支仍在的部分成功残肢，随结果上报不静默
  const residue: string[] = []
  let branchDrifted = false
  if (metadata?.manualKeep) {
    try { updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: 'manual keep requested' }) } catch {}
    return { ok: false, status: 'retained', path: wtDir, branch, reason: 'manual keep requested' }
  }
  if (options.beforeReclaim) {
    let released = false
    try { released = await options.beforeReclaim(wtDir) } catch {}
    if (!released) {
      const reason = 'backend session is still active or could not be released; worktree retained'
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
  }
  // 项4 证据门槛：目录不在时的补清以 Git 注册仍在案为界——sidecar 独证不足（注册
  // 已被此前 prune 移除的旧记录无法核验树曾在案，同名分支可能是外置资产），保留
  // 分支并按 failed 持续报告；注册在案（可核验）才走下方受检 prune + 分支补清。
  if (expectedGenerationId && !fs.existsSync(wtDir)) {
    const registrationPresent = await managedWorktreeRegistrationPresent(repoDir, wtDir)
    if (!registrationPresent) {
      return { ok: false, status: 'failed', path: wtDir, branch, reason: `current Git worktree registration could not be found${branch ? `; branch ${branch} retained` : ''}` }
    }
  }
  let forceRemove = !!options.force
  if (fs.existsSync(wtDir)) {
    const cleanliness = await worktreeDirty(wtDir)
    if (!options.force && !cleanliness.ok) {
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: 'could not determine worktree status' }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason: 'could not determine worktree status' }
    }
    if (!options.force && cleanliness.dirty) {
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: 'uncommitted changes' }) } catch {}
      return { ok: false, status: 'retained', path: wtDir, branch, reason: 'uncommitted changes' }
    }
    if (cleanliness.artifactsOnly) forceRemove = true
    // 归池优先（仅限非 force 且干净的管理分支 worktree）：detach 解绑分支占用 + 挂池标记（不删分支），
    // 目录与注册留给下一次派单换基线复用；归还失败回落常规移除路径，回收语义不变
    if (options.repool && !options.force && cleanliness.ok && !cleanliness.dirty && branch.startsWith(MANAGED_BRANCH_PREFIX)) {
      const repoolState = await releaseWorktreeToPool(repoDir, wtDir, branch, metadata, options.repoolTimeoutMs)
      if (repoolState === 'pooled') {
        return { ok: true, status: 'pooled', path: wtDir, branch, reason: 'returned to worktree pool for reuse' }
      }
      if (repoolState === 'unconfirmed-kill') {
        const reason = 'repool switch --detach process-tree termination unconfirmed; worktree and branch preserved fail-closed'
        try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
        return { ok: false, status: 'failed', path: wtDir, branch, reason }
      }
    }
  }
  if (!fs.existsSync(wtDir)) {
    // 目录已被外力清掉（崩溃竞态/手工删除）：prune 从顺手一带变为受检步骤——
    // 失败即 .git/worktrees/<name> 注册残留，重试一次仍败进残留清单；树杀未确认则立刻停写保留分支
    let pruned = await runGitWithLockRetry(repoDir, ['worktree', 'prune'], 30000, undefined, true)
    if (!pruned.ok && pruned.treeKillConfirmed !== false) {
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_DELAY_MS))
      pruned = await runGitWithLockRetry(repoDir, ['worktree', 'prune'], 30000, undefined, true)
    }
    if (pruned.treeKillConfirmed === false) {
      const reason = `worktree prune process-tree termination unconfirmed; branch and registration preserved (${gitError(pruned)})`
      try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason }) } catch {}
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
    if (!pruned.ok) residue.push(`git 注册 ${path.join(repoDir, '.git', 'worktrees', name)}`)
  } else {
    const removeGuard = (expectedGenerationId || options.beforeRemoveAttempt)
      ? async () => {
          if (expectedGenerationId) {
            const g = await verifyWorktreeGeneration(
              repoDir,
              wtDir,
              expectedGenerationId,
              metadata?.cleanupStatus === 'pooled' || options.allowDetached ? undefined : metadata?.branch || undefined
            )
            if (g) return g
          }
          if (options.beforeRemoveAttempt) return options.beforeRemoveAttempt()
          return null
        }
      : undefined
    const releaseDeleteLock = acquireWorktreeDeleteLock(wtDir)
    let removed: GitCommandResult
    try {
      removed = await removeWorktreeDir(repoDir, wtDir, { force: forceRemove, unlockLocked: options.unlockLocked, beforeAttempt: removeGuard })
    } finally {
      releaseDeleteLock()
    }
    if (removed.guardBlocked) {
      return { ok: false, status: 'retained', path: wtDir, branch, ...identityCode(removed.guardBlocked), reason: removed.guardBlocked }
    }
    if (!removed.ok) {
      const reason = gitError(removed)
      if (metadata) updateMetadata(metadata, { cleanupStatus: 'failed', cleanupReason: reason })
      return { ok: false, status: 'failed', path: wtDir, branch, reason }
    }
  }
  if (options.deleteBranch && branch && branch.startsWith(MANAGED_BRANCH_PREFIX)) {
    const present = await branchExists(repoDir, branch)
    if (present) {
      if (options.expectedBranchTipSha) {
        const del = await deleteBranchAtExpectedSha(repoDir, branch, options.expectedBranchTipSha)
        if (!del.ok && (await branchExists(repoDir, branch))) {
          branchDrifted = true
          residue.push(`分支 ${branch}（已偏离预期基线或受保护：${del.reason ?? '保留'}）`)
        }
      } else {
        const deleted = await deleteBranchWithRetry(repoDir, branch)
        if (!deleted && (await branchExists(repoDir, branch))) residue.push(`分支 ${branch}`)
      }
    }
  }
  if (residue.length) {
    const reason = `worktree 目录已回收但存在残留：${residue.join('、')}`
    try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'retained', cleanupReason: reason }) } catch {}
    return { ok: false, status: 'retained', path: wtDir, branch, ...(branchDrifted ? { code: 'branch-drifted' as const } : {}), reason, residue }
  }
  try { if (metadata) updateMetadata(metadata, { cleanupStatus: 'removed', cleanedAt: Date.now(), cleanupReason: undefined }) } catch {
    return { ok: false, status: 'failed', path: wtDir, branch, reason: 'cleanup metadata could not be persisted' }
  }
  return { ok: true, status: 'removed', path: wtDir, branch }
}

/** Persist a user-visible keep marker without touching the worktree itself. */
export async function setWorktreeManualKeep(wtDir: string, manualKeep = true): Promise<boolean> {
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved?.metadata) return false
  try {
    updateMetadata(resolved.metadata, {
      manualKeep,
      cleanupStatus: manualKeep ? 'retained' : resolved.metadata.cleanupStatus,
      cleanupReason: manualKeep ? 'manual keep requested' : undefined
    })
  } catch { return false }
  return true
}

/** 改绑核验的任务侧证据（全部取自任务登记，绝不拿磁盘现场自证）。 */
export interface WorktreeOwnerExpectation {
  /** 任务登记里固化的世代 id——缺失即拒绝核实（同名删树重建后旧残单不得凭磁盘自证翻面） */
  generationId?: string
  /** 出生时的磁盘 owner（建单时挂在领队名下）；绑定-翻面之间崩溃的恢复重入按目标 owner 放行 */
  ownerTaskId?: string
  /** 出生分支——池化复用会换分支，世代不变，靠它挡「旧任务携原世代认领换branch后的树」 */
  branch?: string
}

/**
 * 磁盘归属核实+改绑（建单门禁翻面前的唯一绑定出口）。核验+写入整体持同一路径锁
 * （与池化复用/回收的临界区互斥，池化复用给新任务不能插进核验与写入之间）。
 * 全部条件过才允许改绑：
 * ① 任务侧独立证据齐备——世代/出生 owner/出生分支三项都取自任务登记；缺任一即
 *    拒绝核实（世代绝不退回 sidecar 元数据自带值自证：同名删树重建后磁盘是棵
 *    陌生新树，自证等于替别人认领）；
 * ② 目录存在——被外力清掉的目录（崩溃竞态/手工删除）一律 false，不认「元数据还在」；
 * ③ 身份对应——sidecar 元数据的 repoDir/path 与目标路径一致（同名不同位的登记不认），
 *    且元数据世代与任务证据世代严格相等；
 * ④ 树处于可绑定状态——未归池（owner 非池标记、状态非 pooled、不在进程内池登记）、
 *    磁盘 owner 恰为出生 owner（正常建单交接）或已是目标 owner（绑定-翻面之间崩溃
 *    的恢复重入）；池化复用已把树交给新任务时，旧任务携原世代调用必须 false 且
 *    新 owner 不被改写；
 * ⑤ Git 注册在案+分支一致+世代一致——verifyWorktreeGeneration 盘 .git 指针、admin
 *    目录、Git 注册表，分支以任务证据为准（不用元数据自带分支自证）。
 * 任一步不满足返回 false（fail-closed）：调用方保持门禁走具名终态，绝不把子单
 * 派发到不存在/不属于自己的树上。
 */
export async function setWorktreeOwner(wtDir: string, ownerTaskId: string, expected: WorktreeOwnerExpectation = {}): Promise<boolean> {
  if (!ownerTaskId.trim()) return false
  const generationId = expected.generationId?.trim()
  if (!generationId) return false
  const expectedOwner = expected.ownerTaskId?.trim()
  if (!expectedOwner) return false
  const expectedBranch = expected.branch?.trim()
  if (!expectedBranch) return false
  return withWorktreePathLock(wtDir, async () => {
    if (!fs.existsSync(wtDir)) return false
    const resolved = await resolveManagedWorktree(wtDir)
    if (!resolved?.metadata) return false
    const { repoDir, metadata } = resolved
    if (!sameWorktreePath(metadata.repoDir, repoDir) || !sameWorktreePath(metadata.path, wtDir)) return false
    if (!metadata.generationId || metadata.generationId !== generationId) return false
    if (metadata.ownerTaskId === WORKTREE_POOL_OWNER || metadata.cleanupStatus === 'pooled') return false
    if (worktreePoolByRepo.get(worktreePathKey(repoDir))?.has(worktreePathKey(wtDir))) return false
    if (metadata.ownerTaskId !== expectedOwner && metadata.ownerTaskId !== ownerTaskId.trim()) return false
    if (await verifyWorktreeGeneration(repoDir, wtDir, generationId, expectedBranch)) return false
    try { updateMetadata(metadata, { ownerTaskId: ownerTaskId.trim() }) } catch { return false }
    return true
  })
}

/** Update cleanup provenance when a secondary branch operation fails. */
export async function markWorktreeCleanup(
  wtDir: string,
  cleanupStatus: WorktreeCleanupStatus,
  cleanupReason?: string
): Promise<boolean> {
  const resolved = await resolveManagedWorktree(wtDir)
  if (!resolved?.metadata) return false
  try {
    updateMetadata(resolved.metadata, {
      cleanupStatus,
      cleanupReason,
      ...(cleanupStatus === 'removed' ? { cleanedAt: Date.now() } : {})
    })
  } catch { return false }
  return true
}

/** Backward-compatible boolean wrapper. It is fail-closed for dirty/manual-kept trees. */
export async function removeWorktree(wtDir: string, expectedOwnerTaskId?: string, beforeReclaim?: (wtDir: string) => Promise<boolean>): Promise<boolean> {
  const result = await reclaimWorktree(wtDir, { deleteBranch: true, beforeReclaim, ...(expectedOwnerTaskId !== undefined ? { expectedOwnerTaskId } : {}) })
  return result.ok
}

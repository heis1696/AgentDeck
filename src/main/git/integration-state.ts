// 续链任务继承集成分支与集成树时的核验与解析。
import fs from 'node:fs'
import path from 'node:path'
import type { WorktreeInfo, IntegrationInfo, Task } from '../../shared/types'
import { isWithin, managedRoot, resolveWorktreeGitDirSync, metadataFile, sameWorktreePath } from './paths'
import { getResumableIntegrationBranch, isIntegrationBranch, isLegacyMislabeledIntegrationBranch } from './repo'
import { readMetadataFile, WORKTREE_GENERATION_FILE } from './worktree-metadata'
import { isWorktreeLockedForDelete } from './locks'
import { worktreeInPool } from './pool-state'

/** 同步核验托管集成工作树在磁盘上是否仍归属原任务、未入池、未被删除锁占用、代际一致且实际检出目标分支。 */
export function verifyManagedIntegrationWorktreeSync(wt: WorktreeInfo): boolean {
  if (!wt.repoDir || !wt.path || !wt.branch || !wt.ownerTaskId || !wt.generationId) return false
  if (wt.cleanupStatus === 'removed' || wt.cleanupStatus === 'pooled') return false
  if (!isWithin(managedRoot(wt.repoDir), wt.path)) return false
  if (worktreeInPool(wt.repoDir, wt.path)) return false
  if (isWorktreeLockedForDelete(wt.path)) return false
  if (!fs.existsSync(wt.path)) return false
  const expectedRepoGitDir = resolveWorktreeGitDirSync(wt.repoDir)
  if (!expectedRepoGitDir) return false
  const live = readMetadataFile(metadataFile(wt.repoDir, path.basename(wt.path)))
  if (
    !live
    || live.ownerTaskId !== wt.ownerTaskId
    || live.cleanupStatus === 'pooled'
    || live.cleanupStatus === 'removed'
    || live.branch !== wt.branch
    || !sameWorktreePath(live.path, wt.path)
    || !sameWorktreePath(live.repoDir, wt.repoDir)
    || live.generationId !== wt.generationId
  ) {
    return false
  }
  const wtGitDir = resolveWorktreeGitDirSync(wt.path)
  if (!wtGitDir) return false
  if (!isWithin(path.join(expectedRepoGitDir, 'worktrees'), wtGitDir)) return false
  try {
    const commonRaw = fs.readFileSync(path.join(wtGitDir, 'commondir'), 'utf8').trim()
    if (!commonRaw) return false
    const resolvedCommon = path.resolve(wtGitDir, commonRaw)
    if (!sameWorktreePath(resolvedCommon, expectedRepoGitDir)) return false
  } catch {
    return false
  }
  try {
    const head = fs.readFileSync(path.join(wtGitDir, 'HEAD'), 'utf8').trim()
    if (head !== `ref: refs/heads/${wt.branch}`) return false
  } catch {
    return false
  }
  try {
    const actualGen = fs.readFileSync(path.join(wtGitDir, WORKTREE_GENERATION_FILE), 'utf8').trim()
    if (actualGen !== wt.generationId) return false
  } catch {
    return false
  }
  return true
}

export interface InheritedIntegrationState {
  workdir: string
  integration?: IntegrationInfo
  worktree?: WorktreeInfo
}

/** 阶段接力 / 队长转接继承源任务的集成记录与托管工作树引用：
 *  1. 集成语义继承（integration）：严格走 getResumableIntegrationBranch 白名单，保留 mode 与 targetBranch，不复制旧 runId；
 *     普通直合（merged_to_base）、降级（fallback_*）、失败与弃用记录不复制到后继（保留在原任务供工作台操作）。
 *  2. 托管目录继承（worktree / workdir）：独立按实际托管目录、分支、sidecar 归属/代际与当前检出状态判定——
 *     若源任务在托管集成树上手动合回失败转为 fallback_*，目录仍有效且归属未变时保留共享 worktree 引用；
 *     若托管目录已被回收、归池、丢失或源仓库 .git 损坏/缺失，自动回退 workdir 至 repoDir，绝不把陈旧目录交给后继启动。 */
export function resolveInheritedIntegrationState(
  source: Pick<Task, 'workdir' | 'integration' | 'worktree'>,
  requestedWorkdir: string,
  fallbackNoteLabel: string
): InheritedIntegrationState {
  const resumableBranch = getResumableIntegrationBranch(source.integration)
  const inheritedTargetBranch = source.integration?.targetBranch && !isIntegrationBranch(source.integration.targetBranch)
    ? source.integration.targetBranch
    : undefined
  const integration: IntegrationInfo | undefined = resumableBranch
    ? {
        branch: resumableBranch,
        ...(inheritedTargetBranch ? { targetBranch: inheritedTargetBranch } : {}),
        mode: 'integration_branch',
        note: source.integration?.note || `${fallbackNoteLabel} ${resumableBranch}，确认后可应用到工作区，由用户自行提交`
      }
    : undefined

  const wt = source.worktree
  if (!wt || !sameWorktreePath(requestedWorkdir, wt.path)) {
    return { workdir: requestedWorkdir, ...(integration ? { integration } : {}) }
  }

  const mode = source.integration?.mode
  const isAppliedBase = mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(source.integration)
  const reclaimed = wt.cleanupStatus === 'removed' || wt.cleanupStatus === 'pooled'
  const liveTreeValid = verifyManagedIntegrationWorktreeSync(wt)
  const canShareManagedTree = Boolean(
    !reclaimed
    && liveTreeValid
    && isIntegrationBranch(wt.branch)
    && mode !== 'dismissed'
    && !isAppliedBase
  )

  if (canShareManagedTree) {
    return {
      workdir: requestedWorkdir,
      ...(integration ? { integration } : {}),
      worktree: { ...wt }
    }
  }

  return {
    workdir: wt.repoDir || requestedWorkdir,
    ...(integration ? { integration } : {})
  }
}

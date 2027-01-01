import fs from 'node:fs'
import path from 'node:path'
import { deliverTeamCollab } from './team-collab/delivery'
import type { IntegrationInfo, Task, WorktreeInfo } from '../shared/types'
import { deliveryCleanupFor, needsArchivedSnapshot } from '../shared/delivery-archive'
import { workspaceDelivery } from '../shared/workspace-delivery'
import { relayHold } from './relay-gate'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { TaskMergeToBaseResult } from '../shared/contracts'
import { currentGitChanges } from '../shared/git-snapshot'
import type { TaskExpectation, TaskStore } from './store'
import { deliveryVersion } from './delivery-handoff'
import { archiveMergedBranch, continuedIntegration, releaseDeliveryTree, sameSourceTree, saveIntegrationResult, type CleanupContext } from './delivery-cleanup'
import { withRepoWriteLock } from './git-ui/lock'
import { readOnlyGitEnv } from './git/exec'
import { withWorktreePathLock } from './git/locks'
import { managedRoot, metadataFile } from './git/paths'
import { readMetadataFile, verifyWorktreeGeneration } from './git/worktree-metadata'
import type { WorktreeCleanupResult } from './git/types'
import {
  branchDiffSummary, branchExists, branchHead, commitAllDetailed, isBranchAncestor, isIntegrationBranch,
  isLegacyMislabeledIntegrationBranch, mergeBranchInto, mergeBranchIntoWorkdir,
  probeBranchExists, probeCurrentBranch, resolveRepositoryRoot, runGit, sameWorktreePath,
  WORKTREE_POOL_OWNER, worktreeInPool
} from './git'
import { answerWithinLimit, REVIEW_MERGE_LIMIT_MS, slowMergeNote } from './merge-limit'
import {
  buildAutoMergeIntegrationInfo, carryPendingIntegration, deliveryConfirmationGeneration, pickRetryHeads, pickWorkspaceApplied,
  RunBaseMergeTracker, type ReviewMergeOutcome
} from './merge-tracker'

export { buildAutoMergeIntegrationInfo, carryPendingIntegration, pickWorkspaceApplied, RunBaseMergeTracker, type ReviewMergeOutcome }

export interface AutoMergeHostPorts {
  store: TaskStore
  pushTask: (taskId: string) => void
  note: (taskId: string, text: string, expected?: TaskExpectation) => void
  releaseWorktreeSessions?: (workdir: string) => Promise<boolean>
  hasPendingRetry?: (taskId: string) => boolean
  /** P-2 正向恢复屏障：不可逆合入动作前按 (leaderTaskId, child, childRunId) 写 integration_started；
   *  非受保护通道直接旁路，写失败记录内存污点且绝不拒绝合入。 */
  recordIntegrationBarrier?: (input: { leaderTaskId: string; child: Task; childRunId?: string }) => void
}

export interface TaskMergeToBaseOptions {
  expectedSourceBranch?: string
  expectedTargetBranch?: string
  expectedSourceSha?: string
  expectedTargetSha?: string
  strategy?: 'abort-on-conflict' | 'keep-conflict-for-agent'
  /** 待合入队列的后台重试：只处理列出的来源，且提交须与审核时一致；未推进时不改任务记录 */
  auto?: { branches: readonly string[] }
  beforeMerge?: () => Promise<void>
  onKeptConflict?: (result: TaskMergeToBaseExtendedResult) => Promise<void>
}

export type TaskMergeToBaseExtendedResult = TaskMergeToBaseResult & {
  stale?: boolean
  abortFailed?: boolean
  keptConflictForAgent?: boolean
  headSha?: string
}

function childIdentityOf(child: Task): TaskExpectation {
  const owner = effectiveDelegateOwner(child)
  return {
    status: child.status,
    runId: child.runId,
    executionOwner: child.executionOwner,
    attempt: child.attempt,
    startedAt: child.startedAt,
    phaseIndex: child.phaseIndex,
    workdir: child.workdir,
    workVersion: child.workVersion,
    ...(owner ? { delegateOwnerRunId: owner } : {})
  }
}

export function resolveChildOwnBranch(child: Task, leaderTaskId: string, index: number): string {
  if (child.worktree?.branch) return child.worktree.branch
  return currentGitChanges(child) ? `agentdeck/${leaderTaskId}_c${index}` : ''
}

/** 子单当前这次运行是否已被退回 */
export function isRejectedDelivery(child: Task | undefined): boolean {
  return child?.deliveryReview?.verdict === 'fail' && child.deliveryReview.childRunId === child.runId
}

function deliveryOwner(tasks: Task[], parentId: string, branch: string): Task | undefined {
  const owner = tasks.find(task => task.worktree?.branch === branch && task.worktree.ownerTaskId === task.id)
    ?? tasks.find(task => branch === `agentdeck/task-${task.id}`)
  if (!owner) return undefined
  const seen = new Set<string>()
  let current: Task | undefined = owner
  while (current?.parentTaskId && !seen.has(current.id)) {
    if (current.parentTaskId === parentId) return owner
    seen.add(current.id)
    current = tasks.find(task => task.id === current?.parentTaskId)
  }
  return undefined
}

const managedSourcePath = (tree: WorktreeInfo) => !!tree.repoDir && !!tree.path && sameWorktreePath(path.dirname(tree.path), managedRoot(tree.repoDir))
const sourceTreeMetadata = (tree: WorktreeInfo) => managedSourcePath(tree)
  ? readMetadataFile(metadataFile(tree.repoDir, path.basename(tree.path))) : null
const sourceTreeUnverified = (tree: WorktreeInfo) => tree.path ? fs.existsSync(tree.path)
  && (!tree.repoDir || (managedSourcePath(tree) && originalTreeState(tree) === 'unverified')) : !!tree.generationId

/** 只读核对侧车，旧任务即使仍指向同一路径和注册也可能失去槽位。 */
function originalTreeState(tree: WorktreeInfo): 'attached' | 'released' | 'unverified' {
  const live = sourceTreeMetadata(tree)
  if (tree.cleanupStatus === 'pooled' && tree.cleanedAt && tree.generationId && live?.generationId === tree.generationId && live.branch === tree.branch
    && live.ownerTaskId === WORKTREE_POOL_OWNER && live.cleanupStatus === 'pooled'
    && sameWorktreePath(live.path, tree.path) && sameWorktreePath(live.repoDir, tree.repoDir)
    && live.createdAt <= tree.cleanedAt && worktreeInPool(tree.repoDir, tree.path)) return 'released'
  if (!tree.generationId || !sameSourceTree(live ?? undefined, tree)) return 'unverified'
  if (live?.cleanupStatus === 'removed' && !fs.existsSync(tree.path)) return 'released'
  if (live?.cleanupStatus === 'removed' || live?.cleanupStatus === 'pooled'
    || tree.cleanupStatus === 'removed' || tree.cleanupStatus === 'pooled' || !fs.existsSync(tree.path)) return 'unverified'
  return 'attached'
}

function sourceTreeStatus(tree: WorktreeInfo) {
  return runGit(tree.path, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], 30000, readOnlyGitEnv(), true)
}

async function commitOriginalTree(tree: WorktreeInfo, taskId: string) {
  const reason = tree.generationId && await verifyWorktreeGeneration(tree.repoDir, tree.path, tree.generationId, tree.branch)
  if (reason || originalTreeState(tree) !== 'attached') {
    return { failed: true, committed: false, reason: reason || '来源工作树的归属或池租约已变化' }
  }
  return commitAllDetailed(tree.path, taskId, tree)
}

function cleanupContext(ports: AutoMergeHostPorts, owner: Task, leaderId: string, token: string, active: () => boolean): CleanupContext {
  return { store: ports.store, owner, leaderId, token, active, host: ports }
}

/** 只维护合入标记，保留释放器写回的最新清理结果。 */
function markSourceMerged(ctx: CleanupContext, targetBranch: string) {
  const { store, owner, token } = ctx
  const previous = owner.worktree
  if (!previous) return
  store.transaction(tx => {
    const current = tx.get(owner.id)
    if (!ctx.active() || !sameSourceTree(current?.worktree, previous) || sourceTreeUnverified(current.worktree)) return
    tx.update(owner.id, { worktree: { ...current.worktree, mergedIntoBranch: targetBranch, mergedAt: Date.now() } },
      { ...childIdentityOf(owner), gitOperationToken: token })
  })
}

function markSourceRetained(store: TaskStore, owner: Task, expected: TaskExpectation, reason: string) {
  const previous = owner.worktree
  if (!previous || originalTreeState(previous) !== 'attached') return
  store.transaction(tx => {
    const current = tx.get(owner.id)?.worktree
    if (!sameSourceTree(current, previous) || current.cleanupStatus !== previous.cleanupStatus
      || current.cleanupReason !== previous.cleanupReason || current.cleanedAt !== previous.cleanedAt) return
    tx.update(owner.id, { worktree: { ...current, cleanupStatus: 'retained', cleanupReason: reason } }, expected)
  })
}

/** 合入已完成。仅来源版本推进、迟到改动或无法判定的释放异常需要继续处置该来源。 */
async function cleanupMergedSource(ports: AutoMergeHostPorts, ctx: CleanupContext, root: string, branch: string, sourceSha: string) {
  const tree = ctx.owner.worktree?.branch === branch ? ctx.owner.worktree : undefined
  if (tree && (!tree.path || !tree.repoDir)) return {} // 旧分支记录只提供回放基线，无目录或删枝授权。
  const treeState = tree && originalTreeState(tree)
  const log = (reason: string) => {
    if (ctx.active()) ports.note(ctx.leaderId, `⚠ 已应用 ${branch}，来源清理保留：${reason}`)
  }
  let released: WorktreeCleanupResult | undefined
  if (tree && treeState === 'attached') {
    try {
      released = await releaseDeliveryTree(ctx, sourceSha)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      log(reason)
      return { uncertain: reason }
    }
    if (!released.ok && !released.code && originalTreeState(tree) === 'attached') {
      const status = await sourceTreeStatus(tree)
      if (originalTreeState(tree) === 'attached' && (!status.ok || status.stdout.length)) {
        return { uncertain: released.reason || '无法确认来源工作树是否仍然干净' }
      }
    }
    if (!released.ok || released.residue?.length) log(released.reason || released.residue?.join('、') || released.status)
  }

  const archive = async () => {
    const latestTree = ctx.store.get(ctx.owner.id)?.worktree
    const liveState = tree && (sameSourceTree(latestTree, tree) ? originalTreeState(latestTree) : 'unverified')
    if (!ctx.active() || liveState === 'unverified' || (released && (!released.ok || released.residue?.length))) return 'skipped'
    return archiveMergedBranch(ctx, root, branch, sourceSha)
  }
  // 池复用和分支归档在同一条路径上串行，避免刚释放的槽位换主后删掉新检出的同名分支。
  const outcome = tree ? await withWorktreePathLock(tree.path, archive) : await archive()
  if (outcome === 'deleted') return { released }
  const head = await branchHead(root, `refs/heads/${branch}`)
  if (outcome === 'moved' || (head && head !== sourceSha)) return { released, moved: true }
  if (!released || released.ok) log(treeState === 'unverified' ? '槽位归属无法核验' : '分支尚未归档或仍需保留')
  return { released }
}

async function detachReleasedIntegration(store: TaskStore, owner: Task, root: string, tree: WorktreeInfo) {
  // 切换 workdir 会推进 workVersion，只能在合入租约释放后按旧登记和磁盘状态条件更新。
  return withWorktreePathLock(tree.path, async () => {
    return store.transaction(tx => {
      const current = tx.get(owner.id)
      const registration = current?.worktree
      if (!current || !sameSourceTree(registration, tree) || originalTreeState(registration) !== 'released'
        || !tx.update(owner.id, { workdir: root, worktree: undefined }, { ...childIdentityOf(owner), gitOperationToken: undefined })) return []
      const detached: string[] = [owner.id]
      for (const peer of tx.list()) {
        if (peer.id === owner.id || peer.status !== 'done' || !peer.continuesFrom || peer.gitOperation
          || !sameSourceTree(peer.worktree, tree) || !sameWorktreePath(peer.workdir, tree.path)) continue
        if (tx.update(peer.id, { workdir: root, worktree: undefined }, childIdentityOf(peer))) detached.push(peer.id)
      }
      return detached
    })
  })
}

function clearTrackerPending(tracker: RunBaseMergeTracker, branch: string): void {
  for (const m of [tracker.pendingBranches, tracker.conflictByBranch, tracker.deferReasons, tracker.notedConflicts]) m.delete(branch)
}

/** 把单个已完成的委派子单合入领队当前分支。只由 delivery-merge.ts 的 mergeDeliveries 调用。
 *  全程经 tracker.enqueue 串行排队并持 store.claimGitOperation 租约，确保并发安全与 fail-closed。 */
export function mergeChildToBase(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    childId: string
    seq: number
    expectedLeader: TaskExpectation
    /** 内存级子单报告版本期望（零持久化字段）：加锁后及申请 Git 租约前复验，阻断排队期间换代跨代合入 */
    expectedChild?: TaskExpectation
    isActive: () => boolean
    limitMs?: number
  }
): Promise<ReviewMergeOutcome> {
  const limitMs = input.limitMs ?? REVIEW_MERGE_LIMIT_MS
  return answerWithinLimit<ReviewMergeOutcome>(limitMs, (markStarted, deadline) => tracker.enqueue(async () => {
    const leader = ports.store.get(input.leaderTaskId)
    if (!leader?.workdir || !(await resolveRepositoryRoot(leader.workdir))) {
      return { status: 'no_changes', message: '领队无 Git 工作目录，跳过合并' }
    }
    return withRepoWriteLock(leader.workdir, () => {
      markStarted()
      // 已经答复过调用方，不再动任何分支或状态
      if (Date.now() >= deadline) return Promise.resolve<ReviewMergeOutcome>({ status: 'failed', message: `单 #${input.seq} 等到仓库时已超过时限，未合入` })
      return mergeChildToBaseExclusive(ports, tracker, input, leader.workdir, deadline)
    })
  }), () => ({
    status: 'failed',
    message: `单 #${input.seq} 未应用：仓库正被其他 Git 操作占用，等待超过 ${Math.round(limitMs / 1000)} 秒。工作区未改动，任务结束后会自动重试，无需重复操作`
  }))
}

async function mergeChildToBaseExclusive(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    childId: string
    seq: number
    expectedLeader: TaskExpectation
    expectedChild?: TaskExpectation
    isActive: () => boolean
  },
  lockedDir: string,
  deadline: number
): Promise<ReviewMergeOutcome> {
  const { store, pushTask, note } = ports
  const { leaderTaskId, childId, seq, expectedLeader, expectedChild } = input
  const isActive = () => input.isActive() && !relayHold(store.list(), leaderTaskId)

  if (!isActive()) {
    const hold = input.isActive() ? relayHold(store.list(), leaderTaskId) : undefined
    return { status: 'failed', message: hold ? `单 #${seq} 未合入：${hold}` : '领队运行已失效，跳过合并' }
  }
  if (isRejectedDelivery(store.get(childId))) return { status: 'no_changes', message: `单 #${seq} 已退回，不合入` }
  const leader = store.get(leaderTaskId)
  const child = store.get(childId)
  if (!leader || !leader.workdir) return { status: 'no_changes', message: '领队无工作目录，跳过合并' }
  if (leader.workdir !== lockedDir) return { status: 'failed', message: '领队工作目录已变化，取消合并' }
  if (!child) return { status: 'failed', message: `子单 #${seq} 不存在` }
  const handoff = child.deliveryHandoff
  if (handoff && (handoff.ownerTaskId !== leaderTaskId || handoff.ownerRunId !== tracker.runId
    || handoff.childRunId !== child.runId || handoff.childVersion !== deliveryVersion(child) || handoff.state !== 'approved'
    || expectedChild?.deliveryVersion !== handoff.childVersion)) {
    return { status: 'failed', message: `单 #${seq} 的转接交付未由当前运行审核或归属已变化` }
  }
  // P-2 所有权失权校验（仅约束发生过恢复交接的记录：已转移 delegateOwnerRunId 时旧 Run tracker 立即落空）
  if (child.delegateOwnerRunId && tracker.runId && effectiveDelegateOwner(child) !== tracker.runId) {
    const msg = `子单 #${seq} 归属已转移至其他运行，跳过旧运行的自动合入`
    note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
    return { status: 'failed', message: msg }
  }
  if (expectedChild && !store.matches(childId, expectedChild)) {
    const msg = `子单 #${seq} 已进入新运行，跳过基于旧版报告的自动合入`
    note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
    return { status: 'failed', message: msg }
  }
  if (child.status !== 'done') return { status: 'no_changes', message: `子单 #${seq} 状态为 ${child.status}，不自动合入主分支` }
  if (tracker.mergedChildIds.has(childId) || child.worktree?.mergedIntoBranch) {
    return {
      status: 'already_merged',
      targetBranch: child.worktree?.mergedIntoBranch ?? tracker.baseBranch,
      message: `单 #${seq} 已合入 ${child.worktree?.mergedIntoBranch ?? tracker.baseBranch}`
    }
  }
  if (tracker.needsReview.has(childId)) return { status: 'failed', message: `单 #${seq} 的交付已变化，请重新审核` }
  if (tracker.aggregatedChildIds.has(childId)) {
    const fallbackBranch = child.worktree?.branch && tracker.pendingBranches.has(child.worktree.branch)
      ? child.worktree.branch : `agentdeck/task-${leaderTaskId}`
    return {
      status: 'fallback_dirty',
      targetBranch: tracker.baseBranch,
      fallbackBranch,
      message: `单 #${seq} 已降级保存在集成分支 ${fallbackBranch}，待主工作区干净后合入 ${tracker.baseBranch}`
    }
  }

  const branchProbe = await probeCurrentBranch(leader.workdir)
  if (!isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }
  if (!branchProbe.ok || !branchProbe.branch) {
    return { status: 'no_changes', message: '领队工作目录非 Git 分支，跳过自动合入' }
  }
  const baseBranch = tracker.baseBranch || branchProbe.branch
  if (isIntegrationBranch(baseBranch) && leader.integration?.targetBranch && !isIntegrationBranch(leader.integration.targetBranch)) {
    tracker.originalTarget = leader.integration.targetBranch
  }
  if (!tracker.baseBranch) tracker.baseBranch = baseBranch
  if (!tracker.runBaseSha) {
    const initialHead = await branchHead(leader.workdir, baseBranch)
    if (initialHead) tracker.runBaseSha = initialHead
  }

  const ownBranch = resolveChildOwnBranch(child, leaderTaskId, child.workerIndex ?? seq)
  const targetHead = handoff && ownBranch ? await branchHead(leader.workdir, baseBranch) : ''
  if (handoff && ownBranch && (handoff.targetBranch !== baseBranch || !handoff.targetHead || !targetHead
    || (targetHead !== handoff.targetHead && !(targetHead === tracker.targetHead && tracker.ownTargets.has(handoff.targetHead))))) {
    return { status: 'failed', message: '审核后目标分支或基线已改变，请重新核对交付' }
  }
  if (handoff && ownBranch && (!handoff.sourceHead || await branchHead(leader.workdir, `refs/heads/${ownBranch}`) !== handoff.sourceHead)) {
    return { status: 'failed', message: `单 #${seq} 源分支已变化，需重新核对` }
  }
  const subIntegrationCandidate = `agentdeck/task-${childId}`
  // 探测失败不得当作不存在：按存在处理，交给来源循环按失败保留现场，避免误走「无独立工作分支改动」
  const subIntegrationProbe = await probeBranchExists(leader.workdir, subIntegrationCandidate)
  const subIntegration = (subIntegrationProbe.ok ? subIntegrationProbe.exists : true) ? subIntegrationCandidate : ''
  if (!isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }

  const inherited = (child.integration?.pendingBranches ?? []).filter(branch => branch.startsWith('agentdeck/') && branch !== baseBranch && branch !== ownBranch && branch !== subIntegration)
  const candidateBranches = [...new Set([ownBranch, subIntegration, ...inherited].filter(Boolean))]
  if (!candidateBranches.length) {
    tracker.mergedChildIds.add(childId)
    return { status: 'no_changes', targetBranch: baseBranch, message: `单 #${seq} 无独立工作分支改动` }
  }

  const capturedChild: TaskExpectation = expectedChild
    ? { ...childIdentityOf(child), ...expectedChild }
    : childIdentityOf(child)
  const latestLeader = store.get(leaderTaskId)
  if (!latestLeader || latestLeader.workdir !== lockedDir || !isActive()) return { status: 'failed', message: '领队运行已失效，跳过合并' }
  const leaderClaimExpected: TaskExpectation = {
    ...expectedLeader,
    workdir: latestLeader.workdir,
    workVersion: latestLeader.workVersion
  }
  // 与领取租约之间没有等待：领到之后退回会被拒绝，领到之前退回则不合入
  if (isRejectedDelivery(store.get(childId))) return { status: 'no_changes', message: `单 #${seq} 已退回，不合入` }
  const sourceOwners = new Map<string, Task>()
  const sourceTasks = store.list()
  for (const branch of inherited) {
    const owner = deliveryOwner(sourceTasks, childId, branch)
    if (child.integration?.mode === 'fallback_dirty' && owner?.status === 'done'
      && !owner.gitOperation && !isRejectedDelivery(owner)) sourceOwners.set(branch, owner)
  }
  const operation = store.claimGitOperation([
    { id: leaderTaskId, expected: leaderClaimExpected },
    { id: childId, expected: capturedChild },
    ...[...new Set(sourceOwners.values())].map(owner => ({ id: owner.id, expected: childIdentityOf(owner) }))
  ])
  if (!operation) {
    return { status: 'failed', targetBranch: baseBranch, sourceBranch: ownBranch || subIntegration,
      message: `单 #${seq} 合并暂缓：工作区正被其他 Git 操作占用或任务状态已变化` }
  }

  const integrationBranch = `agentdeck/task-${leaderTaskId}`
  const childOpExpected: TaskExpectation = { ...capturedChild, gitOperationToken: operation.token }
  const leaderOpExpected: TaskExpectation = { ...leaderClaimExpected, gitOperationToken: operation.token }

  try {
    if (handoff && !store.updateIf(childId, childOpExpected, { deliveryHandoff: { ...handoff, state: 'quarantined', reason: '集成已开始，需核对结果' } })) {
      return { status: 'failed', message: `单 #${seq} 无法持久化集成屏障` }
    }
    // 兜底落盘：正常子单在终态已经 commitAll，此处仅对仍归属本单的 worktree 做一次保险校验
    const ownTree = child.worktree?.path && child.worktree.ownerTaskId === child.id && sameWorktreePath(child.worktree.path, child.workdir)
      && !sameWorktreePath(child.workdir, leader.workdir) ? child.worktree : undefined
    if (ownBranch && handoff && ownTree && fs.existsSync(ownTree.path) && originalTreeState(ownTree) !== 'released') {
      if (sourceTreeUnverified(ownTree)) {
        return { status: 'failed', message: `单 #${seq} 的原工作树归属已变化，保留现场` }
      }
      const status = await sourceTreeStatus(ownTree)
      if (!status.ok || status.stdout.trim()) return { status: 'failed', message: `单 #${seq} 的原工作树有未核验改动，保留现场` }
    }
    if (ownBranch && ownTree && !handoff && !child.deliveryTransferToTaskId && !ownTree.manualKeep
      && !ports.hasPendingRetry?.(childId) && !needsArchivedSnapshot(store.get(childId), ownBranch)
      && !tracker.confirmed.has(ownBranch) && !tracker.revokedConfirmations.has(ownBranch)
      && originalTreeState(ownTree) === 'attached') {
      const before = await branchHead(leader.workdir, `refs/heads/${ownBranch}`)
      const landed = await commitOriginalTree(ownTree, child.id)
      if (!isActive()) return { status: 'failed', message: '领队运行已失效，合并已取消' }
      if (landed.failed) {
        const msg = `单 #${seq} 的 worktree 改动落盘失败：${landed.reason}（未合入 ${baseBranch}，现场保留）`
        tracker.deferReasons.set(ownBranch, msg)
        tracker.pendingBranches.add(ownBranch)
        markSourceRetained(store, child, childOpExpected, `合入前落盘失败：${landed.reason}`)
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        return { status: 'failed', targetBranch: baseBranch, sourceBranch: ownBranch, message: msg }
      }
      // 终态时没能落盘的改动，报告里的改动清单已包含，随审核过的提交一起合入
      if (landed.committed && before && tracker.deferredHeads.get(ownBranch) === before) {
        tracker.deferredHeads.set(ownBranch, await branchHead(leader.workdir, `refs/heads/${ownBranch}`))
      }
    }

    let advanced = false
    let slowNote = ''
    let lastHeadSha = await branchHead(leader.workdir, baseBranch)
    const saveAggregate = async (branch: string, reviewedSha: string) => {
      const ref = `refs/heads/${integrationBranch}`
      const head = await branchHead(leader.workdir, ref)
      const previous = tracker.aggregate
      tracker.aggregate = undefined
      tracker.retryHeads.set(integrationBranch, head)
      if (!head || !lastHeadSha || !expectedChild?.runId || handoff || child.deliveryIntegrationNeedsReview
        || branchProbe.branch !== baseBranch || branch !== ownBranch || !isActive()) return
      // 第一份只能从本次目标 HEAD 起步，后续必须直接延续本次已验证的提交。
      const parents = await runGit(leader.workdir, ['--no-replace-objects', 'show', '-s', '--format=%P', head], 15_000)
      if (!parents.ok || parents.stdout.trim() !== `${previous?.head ?? lastHeadSha} ${reviewedSha}`) return
      const members = new Map(previous?.members)
      members.set(childId, { expected: expectedChild, generation: deliveryConfirmationGeneration(child), review: child.deliveryReview })
      tracker.aggregate = { head, members }
    }
    const mergedBranches = new Map<string, string>()
    let fallbackDirtyTriggered = false, preservedWorkspace = false, confirmedWorkspace = false
    const hasConfirmedSource = candidateBranches.some(branch => tracker.confirmed.get(branch)?.childId === childId)
    let conflictOutcome: ReviewMergeOutcome | null = null
    const keepFrom = (branch: string) => {
      for (const rest of candidateBranches.slice(candidateBranches.indexOf(branch))) tracker.pendingBranches.add(rest)
    }
    let failedOutcome: ReviewMergeOutcome | null = null
    const noteConflict = (branch: string, message: string) => {
      if (tracker.notedConflicts.get(branch) === message) return
      tracker.notedConflicts.set(branch, message)
      note(leaderTaskId, `⚠ ${message}`, expectedLeader)
    }

    // P-2 进入分支应用或降级聚合前登记恢复屏障。
    try {
      ports.recordIntegrationBarrier?.({ leaderTaskId, child, childRunId: child.runId })
    } catch {}

    for (const branch of candidateBranches) {
      if (hasConfirmedSource && tracker.settledBranches.has(branch)) continue
      const confirmed = tracker.confirmed.get(branch)
      if (confirmed?.childId === childId) {
        const record = store.get(leaderTaskId)?.integration
        const valid = record && branchProbe.branch === baseBranch
          && await hasValidWorkspaceProof(leader.workdir, record, branch, baseBranch, lastHeadSha, child, store)
        if (valid) {
          confirmedWorkspace = preservedWorkspace = true
          continue
        }
        tracker.revokeConfirmation(branch)
      }
      if (confirmed || tracker.revokedConfirmations.has(branch)) {
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `来源 ${branch} 的确认已变化，保留分支待重新核对` }
        continue
      }
      const nestedOwner = sourceOwners.get(branch)
      if (inherited.includes(branch) && (!nestedOwner || nestedOwner.status !== 'done' || child.integration?.mode !== 'fallback_dirty')) {
        tracker.pendingBranches.add(branch)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `下级来源 ${branch} 需要单独审查` }
        continue
      }
      const existsProbe = await probeBranchExists(leader.workdir, branch)
      if (!existsProbe.ok) {
        tracker.pendingBranches.add(branch)
        tracker.deferReasons.set(branch, `无法确认来源 ${branch} 是否存在：${existsProbe.reason}`)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `无法确认来源 ${branch} 是否存在：${existsProbe.reason}` }
        continue
      }
      if (!existsProbe.exists) {
        if (!inherited.includes(branch) && !tracker.deferredHeads.has(branch)) continue
        tracker.pendingBranches.add(branch)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `待交付来源 ${branch} 不存在` }
        continue
      }
      const reviewedSha = tracker.deferredHeads.get(branch) || await branchHead(leader.workdir, `refs/heads/${branch}`)
      if (!reviewedSha) {
        tracker.pendingBranches.add(branch)
        tracker.deferReasons.set(branch, `无法确认 ${branch} 的源提交`)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `无法确认 ${branch} 的源提交` }
        break
      }
      if (handoff && (branch !== ownBranch || reviewedSha !== handoff.sourceHead)) {
        tracker.pendingBranches.add(branch)
        tracker.needsReview.add(childId)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `单 #${seq} 源提交已变化，需重新核对` }
        break
      }
      const leaderInteg = store.get(leaderTaskId)?.integration
      if (!handoff && leaderInteg && reviewedSha === workspaceDelivery(leaderInteg, branch)?.sourceSha
        && await hasValidWorkspaceProof(leader.workdir, leaderInteg, branch, baseBranch, lastHeadSha, nestedOwner ?? child, store)) {
        preservedWorkspace = true
        clearTrackerPending(tracker, branch)
        continue
      }
      const sourceOwner = nestedOwner ?? child
      const branchTree = sourceOwner.worktree?.branch === branch ? sourceOwner.worktree : undefined
      const latestSource = store.get(sourceOwner.id)
      const unsafeSnapshot = needsArchivedSnapshot(latestSource, branch)
      if (unsafeSnapshot || (!handoff && branchTree && sourceTreeUnverified(branchTree)
        && deliveryCleanupFor(latestSource, branch)?.archive?.sourceSha !== reviewedSha
        && tracker.deferredHeads.get(branch) !== reviewedSha)) {
        keepFrom(branch)
        tracker.retryHeads.delete(branch)
        tracker.needsReview.add(childId)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: unsafeSnapshot
          ? `来源 ${branch} 需要恢复归档快照，保留待核对` : `无法核验来源 ${branch} 的槽位与分支版本，已保留来源` }
        break
      }
      // P-2 下级来源使用自己的父任务登记恢复屏障。
      if (nestedOwner && nestedOwner.parentTaskId) {
        try {
          ports.recordIntegrationBarrier?.({
            leaderTaskId: nestedOwner.parentTaskId,
            child: nestedOwner,
            childRunId: nestedOwner.runId
          })
        } catch {}
      }
      const unfinished = tracker.incomplete.get(branch)
      if (unfinished?.sourceSha === reviewedSha) {
        failedOutcome = unfinished.outcome
        break
      }
      const replayBaseSha = branch === ownBranch ? child.worktree?.replay?.commitSha : nestedOwner?.worktree?.replay?.commitSha
      const res = await mergeBranchIntoWorkdir(leader.workdir, branch, {
        expectedBranch: baseBranch,
        expectedSourceSha: reviewedSha,
        ...(handoff ? { expectedTargetSha: targetHead } : {}),
        taskId: leader.issueId || leaderTaskId,
        managedTarget: isIntegrationBranch(baseBranch) ? leader.worktree : undefined,
        replayBaseSha,
        deadline
      })
      if (!isActive()) return { status: 'failed', message: '领队运行已失效，合并中断' }

      if (res.ok) {
        if (res.deliverySha) tracker.deliverySha = res.deliverySha
        if (res.advanced) advanced = true
        slowNote ||= slowMergeNote(res)
        if (res.headSha && res.headSha !== lastHeadSha) {
          // 外部推进目标基线后重新登记本轮的自有目标。
          if (tracker.targetHead && tracker.targetHead !== lastHeadSha) tracker.ownTargets.clear()
          tracker.ownTargets.add(lastHeadSha)
          tracker.targetHead = lastHeadSha = res.headSha
        }
        mergedBranches.set(branch, reviewedSha)
        tracker.settle(branch)
        continue
      }

      if (res.incomplete) {
        keepFrom(branch)
        tracker.deferredHeads.set(branch, reviewedSha)
        tracker.retryHeads.set(branch, reviewedSha)
        const msg = `单 #${seq} 未应用：${res.message}。改动保留在 ${branch}，任务结束后会自动重试，无需重复操作`
        tracker.deferReasons.set(branch, msg)
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        failedOutcome = { status: 'failed', targetBranch: baseBranch, fallbackBranch: branch, sourceBranch: branch, message: msg }
        tracker.incomplete.set(branch, { sourceSha: reviewedSha, outcome: failedOutcome })
        break
      }

      if (res.stale || ((replayBaseSha || isIntegrationBranch(baseBranch)) && !res.conflict)) {
        if (res.stale) tracker.needsReview.add(childId)
        keepFrom(branch)
        const msg = `单 #${seq} 未应用（${res.message}），保留 ${branch} 和原始基线供重试`
        if (res.dirty) {
          tracker.fallbackDirtyChildIds.add(childId)
          tracker.deferredHeads.set(branch, reviewedSha)
          tracker.retryHeads.set(branch, reviewedSha)
        }
        else tracker.deferReasons.set(branch, msg)
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        failedOutcome = { status: res.dirty ? 'fallback_dirty' : 'failed', targetBranch: baseBranch, fallbackBranch: branch, sourceBranch: branch, message: msg }
        break
      }
      if (res.dirty) {
        // 主工作区有未提交改动：绝不强行覆写，fail-closed 降级合入隔离集成分支（对象库零检出）
        const fb = await mergeBranchInto(leader.workdir, integrationBranch, reviewedSha)
        if (!isActive()) return { status: 'failed', message: '领队运行已失效，降级合入中断' }
        if (fb.ok) {
          fallbackDirtyTriggered = true
          tracker.fallbackDirtyChildIds.add(childId)
          tracker.pendingBranches.add(integrationBranch)
          tracker.settledBranches.delete(integrationBranch)
          tracker.settle(branch)
          await saveAggregate(branch, reviewedSha)
          mergedBranches.set(branch, reviewedSha)
          note(
            leaderTaskId,
            `⚠ 主工作区（${baseBranch}）有未提交改动，单 #${seq} 已安全降级合入集成分支 ${integrationBranch}（重叠的文件提交或还原后会自动重试）`,
            expectedLeader
          )
          continue
        }
        // 降级到集成分支本身也冲突或失败 → 保留原分支绝不丢提交
        keepFrom(branch)
        if (fb.conflict) {
          tracker.conflictByBranch.set(branch, [])
          tracker.retryHeads.set(branch, reviewedSha)
          conflictOutcome = {
            status: 'fallback_conflict',
            targetBranch: baseBranch,
            sourceBranch: branch,
            message: `主工作区（${baseBranch}）脏且降级合入 ${integrationBranch} 冲突：${fb.message}（分支 ${branch} 已保留）`
          }
          noteConflict(branch, conflictOutcome.message)
        } else {
          const msg = `主工作区（${baseBranch}）脏且降级合入失败：${fb.message}（分支 ${branch} 已保留）`
          tracker.deferReasons.set(branch, msg)
          failedOutcome = { status: 'failed', targetBranch: baseBranch, sourceBranch: branch, message: msg }
          note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        }
        break
      }

      if (res.conflict) {
        keepFrom(branch)
        tracker.conflictByBranch.set(branch, res.conflictFiles ?? [])
        tracker.retryHeads.set(branch, reviewedSha)
        markSourceRetained(store, child, childOpExpected, res.message)
        const filesLabel = res.conflictFiles?.length ? `（冲突文件：${res.conflictFiles.join('、')}）` : ''
        const msg = `单 #${seq} 应用到 ${baseBranch} 发生冲突${filesLabel}，工作区保持原样，分支 ${branch} 已保留${tracker.deliverySha ? `，可在隔离工作树基于交付快照 ${tracker.deliverySha} 解决冲突` : ''}`
        noteConflict(branch, msg)
        conflictOutcome = {
          status: 'fallback_conflict',
          targetBranch: baseBranch,
          sourceBranch: branch,
          ...(res.conflictFiles?.length ? { conflictFiles: res.conflictFiles } : {}),
          message: msg
        }
        break
      }

      // 其他失败（例如用户中途切走了分支）→ 尝试降级保存到集成分支，否则保留原分支
      const fb = await mergeBranchInto(leader.workdir, integrationBranch, reviewedSha)
      if (!isActive()) return { status: 'failed', message: '领队运行已失效' }
      if (fb.ok) {
        tracker.fallbackDirtyChildIds.add(childId)
        tracker.pendingBranches.add(integrationBranch)
        tracker.settledBranches.delete(integrationBranch)
        tracker.settle(branch)
        await saveAggregate(branch, reviewedSha)
        mergedBranches.set(branch, reviewedSha)
        const msg = `单 #${seq} 无法直接合入 ${baseBranch}（${res.message}），已安全降级保存到集成分支 ${integrationBranch}`
        note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
        fallbackDirtyTriggered = true
        continue
      }
      keepFrom(branch)
      const msg = `单 #${seq} 合入 ${baseBranch} 失败：${res.message}（分支 ${branch} 已保留）`
      tracker.deferReasons.set(branch, msg)
      note(leaderTaskId, `⚠ ${msg}`, expectedLeader)
      failedOutcome = { status: 'failed', targetBranch: baseBranch, sourceBranch: branch, message: msg }
      break
    }

    let allBranchesHandled = !conflictOutcome && !failedOutcome
    if (allBranchesHandled && preservedWorkspace && !mergedBranches.size) {
      return confirmedWorkspace
        ? { status: 'no_changes', targetBranch: baseBranch, message: `单 #${seq} 已核对的交付来源保留在待合入记录中` }
        : { status: 'already_merged', targetBranch: baseBranch, ...(lastHeadSha ? { headSha: lastHeadSha } : {}), message: `单 #${seq} 的改动已在 ${baseBranch} 工作区应用（未提交），来源保留` }
    }

    if (allBranchesHandled) {
      const root = !handoff && mergedBranches.size ? await resolveRepositoryRoot(leader.workdir) : null
      if (root) {
        for (const [mergedBr, reviewedSha] of mergedBranches) {
          if (mergedBr === baseBranch || mergedBr === integrationBranch) continue
          const owner: Task = sourceOwners.get(mergedBr) ?? child
          if (preservedWorkspace && owner === child && child.worktree?.branch === mergedBr) continue
          const ctx = cleanupContext(ports, owner, owner === child ? leaderTaskId : owner.parentTaskId!, operation.token, isActive)
          const cleanup = await cleanupMergedSource(ports, ctx, root, mergedBr, reviewedSha)
          if (!isActive()) return { status: 'failed', message: '领队运行已失效' }
          if (cleanup.moved || cleanup.uncertain) {
            const message = `来源 ${mergedBr} 需重新核对（${cleanup.uncertain || '分支已推进'}），已保留现场`
            tracker.settledBranches.delete(mergedBr)
            tracker.pendingBranches.add(mergedBr)
            tracker.deferReasons.set(mergedBr, message)
            tracker.fallbackDirtyChildIds.add(childId)
            tracker.needsReview.add(childId)
            allBranchesHandled = false
            failedOutcome = { status: 'fallback_dirty', targetBranch: baseBranch, fallbackBranch: mergedBr, sourceBranch: mergedBr, message }
          }
        }
      }

      if (allBranchesHandled && fallbackDirtyTriggered) tracker.aggregatedChildIds.add(childId)
      if (allBranchesHandled && !fallbackDirtyTriggered) {
        if (!preservedWorkspace && mergedBranches.has(ownBranch)) {
          markSourceMerged(cleanupContext(ports, child, leaderTaskId, operation.token, isActive), baseBranch)
        }
        tracker.fallbackDirtyChildIds.delete(childId)
        if (!confirmedWorkspace) tracker.mergedChildIds.add(childId)
        if (advanced) tracker.advancedChildIds.add(childId)
        if (advanced && !confirmedWorkspace) {
          note(
            leaderTaskId,
            `✅ 单 #${seq} 已应用到 ${baseBranch} 工作区，未提交${slowNote}`,
            expectedLeader
          )
        }
      }
    }

    if (handoff && allBranchesHandled && !fallbackDirtyTriggered && mergedBranches.size > 0) {
      store.updateIf(childId, childOpExpected, { deliveryHandoff: { ...handoff, state: 'merged', reason: undefined } })
    }
    const handoffNeedsCheck = !!handoff && (!allBranchesHandled || fallbackDirtyTriggered || mergedBranches.size === 0)
    const prevInteg = store.get(leaderTaskId)?.integration
    if (prevInteg) {
      for (const br of [...tracker.pendingBranches]) {
        if (!tracker.confirmed.has(br) && !candidateBranches.includes(br)
          && await hasValidWorkspaceProof(leader.workdir, prevInteg, br, baseBranch, lastHeadSha, deliveryOwner(store.list(), leaderTaskId, br), store)) {
          clearTrackerPending(tracker, br)
        }
      }
    }
    const liveIntegration = carryPendingIntegration(prevInteg, buildAutoMergeIntegrationInfo(tracker), tracker)
    if (liveIntegration) {
      store.updateIf(leaderTaskId, leaderOpExpected, { integration: liveIntegration, ...(handoffNeedsCheck ? { deliveryIntegrationNeedsReview: true } : {}) })
      pushTask(leaderTaskId)
    }

    if (conflictOutcome) return conflictOutcome
    if (failedOutcome) return failedOutcome
    if (fallbackDirtyTriggered) {
      return {
        status: 'fallback_dirty',
        targetBranch: baseBranch,
        fallbackBranch: integrationBranch,
        message: `主工作区（${baseBranch}）存在未提交改动，单 #${seq} 已安全降级合入集成分支 ${integrationBranch}（未改动主工作区）`
      }
    }
    if (!advanced) {
      return {
        status: 'already_merged',
        targetBranch: baseBranch,
        ...(lastHeadSha ? { headSha: lastHeadSha } : {}),
        message: `单 #${seq} 的改动已在 ${baseBranch} 中（无新增提交）`
      }
    }
    return {
      status: 'merged',
      targetBranch: baseBranch,
      ...(lastHeadSha ? { headSha: lastHeadSha } : {}),
      message: `单 #${seq} 已应用到 ${baseBranch} 工作区，未暂存、未提交`
    }
  } finally {
    store.releaseGitOperation(operation)
  }
}

export async function retryPendingIntegrationBranchToBase(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    expectedLeader: TaskExpectation
    isActive: () => boolean
    limitMs?: number
  }
): Promise<boolean> {
  return answerWithinLimit(input.limitMs ?? REVIEW_MERGE_LIMIT_MS, (markStarted, deadline) => tracker.enqueue(async () => {
    const { store, note } = ports
    const { leaderTaskId, expectedLeader } = input
    const isActive = () => input.isActive() && !relayHold(store.list(), leaderTaskId)
    const integrationBranch = `agentdeck/task-${leaderTaskId}`
    if (!tracker.pendingBranches.has(integrationBranch) || !tracker.baseBranch || tracker.incomplete.has(integrationBranch)) return false
    if (!isActive()) return false
    const leader = store.get(leaderTaskId)
    if (!leader?.workdir) return false
    return withRepoWriteLock(leader.workdir, async () => {
      markStarted()
      // 排队重试也要等待转接交付完成核对。
      if (store.get(leaderTaskId)?.deliveryIntegrationNeedsReview) return false
      if (!isActive() || store.get(leaderTaskId)?.workdir !== leader.workdir) return false
      if (!(await branchExists(leader.workdir, integrationBranch))) {
        tracker.deferReasons.set(integrationBranch, `待交付分支 ${integrationBranch} 已变化，请核对后重试`)
        return false
      }
      const leaderClaimExpected: TaskExpectation = {
        ...expectedLeader,
        workdir: leader.workdir,
        workVersion: leader.workVersion
      }
      const operation = store.claimGitOperation([{ id: leaderTaskId, expected: leaderClaimExpected }])
      if (!operation) return false
      try {
        if (needsArchivedSnapshot(store.get(leaderTaskId), integrationBranch)) return false
        for (const cid of tracker.aggregatedChildIds) {
          const aggChild = store.get(cid)
          if (aggChild) {
            try { ports.recordIntegrationBarrier?.({ leaderTaskId, child: aggChild, childRunId: aggChild.runId }) } catch {}
          }
        }
        const reviewedSha = await branchHead(leader.workdir, `refs/heads/${integrationBranch}`)
        const bound = tracker.aggregate?.head ?? tracker.retryHeads.get(integrationBranch)
        if ((bound && reviewedSha !== bound) || tracker.revokedConfirmations.has(integrationBranch)) return false
        const proof = workspaceDelivery(store.get(leaderTaskId)?.integration, integrationBranch)
        if (proof && proof.targetBranch === tracker.baseBranch && proof.sourceSha === reviewedSha
          && proof.targetSha === await branchHead(leader.workdir, tracker.baseBranch)) return false
        const res = await mergeBranchIntoWorkdir(leader.workdir, integrationBranch, {
          expectedBranch: tracker.baseBranch,
          expectedSourceSha: reviewedSha,
          taskId: leader.issueId || leaderTaskId,
          deadline
        })
        if (!res.ok) {
          if (res.incomplete) tracker.deferReasons.set(integrationBranch, res.message)
          return false
        }
        if (res.deliverySha) tracker.deliverySha = res.deliverySha
        tracker.settle(integrationBranch)
        const separatelyHandled = new Set([...tracker.confirmed.values(), ...tracker.revokedConfirmations.values()].map(confirmation => confirmation.childId))
        for (const cid of tracker.aggregatedChildIds) {
          if (!separatelyHandled.has(cid)) tracker.mergedChildIds.add(cid)
          tracker.advancedChildIds.add(cid)
          tracker.fallbackDirtyChildIds.delete(cid)
        }
        tracker.aggregatedChildIds.clear()
        const root = await resolveRepositoryRoot(leader.workdir)
        if (root) {
          const ctx = cleanupContext(ports, leader, leaderTaskId, operation.token, isActive)
          const cleanup = await cleanupMergedSource(ports, ctx, root, integrationBranch, reviewedSha)
          if (cleanup.moved || cleanup.uncertain) {
            const message = cleanup.uncertain || '来源分支已推进，需重新核对'
            tracker.settledBranches.delete(integrationBranch)
            tracker.pendingBranches.add(integrationBranch)
            tracker.deferReasons.set(integrationBranch, message)
            tracker.incomplete.set(integrationBranch, { sourceSha: reviewedSha, outcome: { status: 'fallback_dirty', message } })
          }
        }
        note(leaderTaskId, `✅ 主工作区已干净，降级集成分支 ${integrationBranch} 已收尾合入 ${tracker.baseBranch}`, expectedLeader)
        return true
      } finally {
        store.releaseGitOperation(operation)
      }
    })
  }), () => false)
}

/** UI「一键重试合并到当前分支」IPC（tasks:merge-to-base）的唯一实现：
 *  将任务尚未合入的集成分支或冲突保留子单分支合入主仓库当前检出分支（如 main）。 */
export async function mergeTaskIntegrationToBase(
  ports: AutoMergeHostPorts,
  taskId: string,
  options: TaskMergeToBaseOptions = {}
): Promise<TaskMergeToBaseExtendedResult> {
  const task = ports.store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  const candidateDir = task.worktree?.repoDir || task.workdir
  if (!candidateDir) return { ok: false, error: '任务没有绑定 Git 仓库工作目录' }
  const repoDir = await resolveRepositoryRoot(candidateDir)
  if (!repoDir || !fs.existsSync(repoDir)) return { ok: false, error: '无法定位主仓库目录' }
  return withRepoWriteLock(repoDir, async () => {
    const result = await mergeTaskIntegrationToBaseLocked(ports, taskId, repoDir, options)
    if (result.keptConflictForAgent && options.strategy === 'keep-conflict-for-agent') {
      await options.onKeptConflict?.(result)
    }
    return result
  })
}

async function hasValidWorkspaceProof(
  repoDir: string, integration: IntegrationInfo, branch: string, targetBranch: string, targetSha: string,
  ownerChild: Task | undefined, store: Pick<TaskStore, 'get'>
): Promise<boolean> {
  const proof = workspaceDelivery(integration, branch)
  if (!proof || !proof.sourceSha || !proof.snapshotSha || !proof.baseSha || !proof.targetSha) return false
  if (proof.targetBranch !== targetBranch || proof.targetSha !== targetSha) return false
  if (ownerChild && (ownerChild.status !== 'done' || isRejectedDelivery(ownerChild) || Boolean(ownerChild.worktree?.mergedIntoBranch))) return false
  if (proof.decision) {
    const { leaderTaskId, leaderRunId, childTaskId, childRunId } = proof.decision
    const leader = store.get(leaderTaskId)
    const child = store.get(childTaskId)
    if (!leader || leader.runId !== leaderRunId || leader.deliveryTransferToTaskId || integration.runId !== leaderRunId
      || !child || child.runId !== childRunId || child.status !== 'done' || child.parentTaskId !== leaderTaskId
      || effectiveDelegateOwner(child) !== leaderRunId || child.deliveryHandoff || child.deliveryTransferToTaskId
      || child.deliveryReview?.verdict !== 'pass' || child.deliveryReview.reviewerRunId !== leaderRunId
      || child.deliveryReview.childRunId !== childRunId) return false
  }
  return (await branchHead(repoDir, `refs/heads/${branch}`)) === proof.sourceSha
}

async function mergeTaskIntegrationToBaseLocked(
  ports: AutoMergeHostPorts,
  taskId: string,
  lockedRepoDir: string,
  options: TaskMergeToBaseOptions
): Promise<TaskMergeToBaseExtendedResult> {
  const { store, pushTask, note } = ports
  const task = store.get(taskId)
  if (!task) return { ok: false, error: '任务不存在' }
  if (task.teamCollabRef || task.teamCollab) return deliverTeamCollab(ports, task, lockedRepoDir, options)
  if (task.deliveryTransferToTaskId) return { ok: false, error: '该交付已转接，请在新负责人处核对与合入' }
  if (task.deliveryIntegrationNeedsReview && (options.auto || !options.expectedSourceSha || !options.expectedTargetSha)) {
    return { ok: false, error: '转接的集成分支需要重新核对源提交和目标提交' }
  }
  if (task.status === 'running' || task.status === 'queued') return { ok: false, error: '任务仍在执行或排队中，请等待结束后再合并' }
  if (task.gitOperation) return { ok: false, error: '当前有其他 Git 操作正在进行，请稍后重试' }
  const integration = task.integration
  if (!integration) return { ok: false, stale: options.expectedSourceSha !== undefined, error: '该任务没有可合并的集成分支记录' }
  if (integration.mode === 'dismissed') return { ok: false, error: '该任务的集成分支已标记为弃用 / 已人工同步，无需再次合入' }
  if (integration.mode === 'merged_to_base' && !isLegacyMislabeledIntegrationBranch(integration) && !integration.pendingBranches?.length) {
    return { ok: false, error: '该任务的改动已应用到当前分支工作区，无需再次应用' }
  }
  if ((options.expectedSourceBranch !== undefined || options.expectedTargetBranch !== undefined) && (!options.expectedSourceSha || !options.expectedTargetSha)) {
    return { ok: false, stale: true, error: '审查合入需要源和目标的完整提交，请刷新后重试' }
  }

  const candidateDir = task.worktree?.repoDir || task.workdir
  if (!candidateDir) return { ok: false, error: '任务没有绑定 Git 仓库工作目录' }
  const repoDir = (await resolveRepositoryRoot(candidateDir)) ?? candidateDir
  if (!repoDir || !fs.existsSync(repoDir)) return { ok: false, error: '无法定位主仓库目录' }
  if (!sameWorktreePath(repoDir, lockedRepoDir)) return { ok: false, error: '任务仓库已变化，请刷新后重试' }

  const rawSources = integration.pendingBranches?.length
    ? [...integration.pendingBranches]
    : (integration.branch && isIntegrationBranch(integration.branch) ? [integration.branch] : [])
  let sourceBranches: string[] = []
  for (const b of rawSources) {
    if (b && !sourceBranches.includes(b) && (await branchExists(repoDir, b))) sourceBranches.push(b)
  }
  if (sourceBranches.length && rawSources.some(source => !sourceBranches.includes(source))) {
    return { ok: false, stale: true, error: '部分待交付来源已丢失，请核对任务分支后重试' }
  }
  if (!sourceBranches.length) {
    return { ok: false, error: '没有找到可合并的待合入分支（可能已合并或分支已删除）', ...(options.expectedSourceSha !== undefined ? { stale: true } : {}) }
  }
  let deferredSources: string[] = []
  if (options.expectedSourceSha !== undefined) {
    const matches: string[] = []
    for (const source of sourceBranches) {
      if (options.expectedSourceBranch !== undefined && source !== options.expectedSourceBranch) continue
      if (await branchHead(repoDir, `refs/heads/${source}`) === options.expectedSourceSha) matches.push(source)
    }
    if (!matches.length) return { ok: false, stale: true, error: '审查的源分支已变化，请刷新后重试' }
    if (matches.length > 1) return { ok: false, stale: true, error: '多个待合入分支指向同一提交，无法确定审查的分支' }
    deferredSources = sourceBranches.filter((source) => source !== matches[0])
    sourceBranches = matches
  } else if (options.expectedTargetSha !== undefined && sourceBranches.length > 1) {
    return { ok: false, error: '多个待合入分支需要分别指定审查的源提交' }
  }

  const branchProbe = await probeCurrentBranch(repoDir)
  if ((options.expectedTargetBranch !== undefined && (!branchProbe.ok || branchProbe.branch !== options.expectedTargetBranch))
    || (options.expectedTargetSha !== undefined && (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD'
      || await branchHead(repoDir, `refs/heads/${branchProbe.branch}`) !== options.expectedTargetSha))) {
    return { ok: false, stale: true, error: '审查的目标分支已变化，请刷新后重试' }
  }
  if (!branchProbe.ok || !branchProbe.branch || branchProbe.branch === 'HEAD') {
    return { ok: false, error: branchProbe.ok ? '主仓库当前处于 detached HEAD 状态，请先切换到目标分支（如 main）再合并' : `无法读取主仓库当前分支：${branchProbe.reason}` }
  }
  const targetBranch = branchProbe.branch
  if (options.auto && targetBranch !== integration.targetBranch) {
    return { ok: false, targetBranch, error: `主仓库当前在 ${targetBranch}，等待切回 ${integration.targetBranch ?? '原目标分支'} 后再合入` }
  }
  if (isIntegrationBranch(targetBranch)) {
    return { ok: false, error: `主仓库当前检出的是集成分支 ${targetBranch}，请先切换回目标分支（如 main）再合并` }
  }
  const sourceOwners = new Map<string, Task>()
  const unverifiedOwners = new Set<string>()
  const tasks = store.list()
  for (const source of sourceBranches) {
    const owners = tasks.filter(candidate => candidate.worktree?.branch === source && candidate.worktree.ownerTaskId === candidate.id)
    const continued = !options.auto && options.expectedSourceSha && options.expectedTargetSha
      && continuedIntegration(owners[0], task, source) && owners[0].integration?.targetBranch === targetBranch
    const owner = continued ? owners[0] : deliveryOwner(tasks, taskId, source)
    if (owners.length > 1 || (owners.length && !owner && owners[0].id !== taskId)) unverifiedOwners.add(source)
    else if (owner) sourceOwners.set(source, owner)
  }
  if (options.auto) {
    const probedHead = await branchHead(repoDir, targetBranch)
    const eligible: string[] = []
    for (const source of sourceBranches) {
      const head = integration.retryHeads?.[source]
      const owner = sourceOwners.get(source)
      if (unverifiedOwners.has(source) || needsArchivedSnapshot(owner ?? task, source)
        || (owner && (owner.status !== 'done' || owner.gitOperation || isRejectedDelivery(owner)))) continue
      if (await hasValidWorkspaceProof(repoDir, integration, source, targetBranch, probedHead, owner, store)) continue
      if (head && options.auto.branches.includes(source) && await branchHead(repoDir, `refs/heads/${source}`) === head) eligible.push(source)
    }
    if (!eligible.length) return { ok: false, error: '没有可自动重试的来源' }
    deferredSources = sourceBranches.filter(source => !eligible.includes(source))
    sourceBranches = eligible
  }

  const expected: TaskExpectation = {
    status: task.status, runId: task.runId, executionOwner: task.executionOwner, attempt: task.attempt,
    startedAt: task.startedAt, phaseIndex: task.phaseIndex, workdir: task.workdir, workVersion: task.workVersion,
    deliveryTransferToTaskId: task.deliveryTransferToTaskId
  }
  const integrationBefore = JSON.stringify(integration)
  const worktreeBefore = JSON.stringify(task.worktree)
  await options.beforeMerge?.()
  const currentTask = store.get(taskId)
  if (!currentTask || JSON.stringify(currentTask.integration) !== integrationBefore
    || JSON.stringify(currentTask.worktree) !== worktreeBefore) {
    return { ok: false, stale: options.expectedSourceSha !== undefined, error: '任务集成信息或仓库已变化，请刷新后重试' }
  }
  const selectedOwners = [...new Set(sourceBranches.map(branch => sourceOwners.get(branch)))].flatMap(owner => {
    return owner && !owner.gitOperation && owner.status !== 'running' && owner.status !== 'queued'
      ? [{ id: owner.id, expected: childIdentityOf(owner) }] : []
  })
  const operation = store.claimGitOperation([{ id: taskId, expected }, ...selectedOwners])
  if (!operation) return { ok: false, error: '任务状态已变化或正被其他 Git 操作占用，请重试' }

  const opExpected: TaskExpectation = { ...expected, gitOperationToken: operation.token }
  const succeeded: string[] = [], remaining: string[] = [], preservedApplied: string[] = [], attemptedMerge = new Set<string>()
  const unretryable = new Set<string>()
  const pickPendingRetry = (branches: readonly string[]) => pickRetryHeads(
    targetBranch === integration.targetBranch ? integration.retryHeads : undefined,
    branches.filter(branch => !unretryable.has(branch))
  )
  let mergedCount = 0, failDirty = false, failConflict = false, failStale = false, failAbortFailed = false, failKeptConflict = false
  let failConflictFiles: string[] | undefined
  const failureReasons: string[] = []
  let finalHead = '', deliverySha = '', appliedIntegrationHead = ''
  let releasedIntegrationTree: WorktreeInfo | undefined
  let detachedPeers: string[] = []
  let earlyFailureResult: TaskMergeToBaseExtendedResult | null = null

  try {
    const headBefore = await branchHead(repoDir, targetBranch)
    for (let i = 0; i < sourceBranches.length; i++) {
      const src = sourceBranches[i]
      const ownerChild = sourceOwners.get(src)
      if (await hasValidWorkspaceProof(repoDir, integration, src, targetBranch, headBefore, ownerChild, store)) {
        if ((options.expectedTargetSha !== undefined && headBefore !== options.expectedTargetSha)
          || (options.expectedSourceSha !== undefined && (await branchHead(repoDir, `refs/heads/${src}`)) !== options.expectedSourceSha)) {
          failStale = true
          failureReasons.push(`${src}：审查的源分支或目标分支已变化，请刷新后重试`)
          remaining.push(...sourceBranches.slice(i), ...deferredSources)
          break
        }
        preservedApplied.push(src)
        if (!deferredSources.includes(src)) deferredSources.push(src)
        continue
      }
      attemptedMerge.add(src)
      const sourceOwner = ownerChild ?? task
      const continued = ownerChild && task.continuesFrom === ownerChild.id
      const sourceTree = sourceOwner.worktree?.branch === src ? sourceOwner.worktree : undefined
      const sourceActive = () => {
        const current = store.get(sourceOwner.id)
        return !!current && current.parentTaskId === sourceOwner.parentTaskId
          && (!continued || (continuedIntegration(current, store.get(taskId), src, operation.token)
            && !ports.hasPendingRetry?.(taskId) && !ports.hasPendingRetry?.(current.id)))
          && effectiveDelegateOwner(current) === effectiveDelegateOwner(sourceOwner)
          && store.matches(sourceOwner.id, { ...childIdentityOf(sourceOwner), gitOperationToken: operation.token })
          && (!sourceTree || sameSourceTree(current.worktree, sourceTree))
          && store.get(taskId)?.gitOperation?.token === operation.token
      }
      const unsafeSnapshot = needsArchivedSnapshot(store.get(sourceOwner.id), src)
      if (unverifiedOwners.has(src) || !sourceActive() || unsafeSnapshot) {
        failDirty = true
        if (unverifiedOwners.has(src) || unsafeSnapshot) unretryable.add(src)
        failureReasons.push(unsafeSnapshot
          ? `来源 ${src} 需要恢复归档快照，保留待核对` : `来源 ${src} 仍由其他任务占用或归属已变化`)
        remaining.push(src, ...deferredSources)
        continue
      }
      const attached = sourceTree && originalTreeState(sourceTree) === 'attached'
      if (sourceTree?.path && (attached || (!managedSourcePath(sourceTree) && !sameWorktreePath(sourceTree.path, repoDir) && fs.existsSync(sourceTree.path)))) {
        const shared = store.list().some(holder => holder.id !== taskId && holder.id !== sourceTree.ownerTaskId
          && (holder.status === 'running' || holder.status === 'queued' || holder.gitOperation || holder.status === 'cancelled')
          && sameWorktreePath(holder.worktree?.path || holder.workdir, sourceTree.path))
        const status = await sourceTreeStatus(sourceTree)
        if (shared || !status.ok || status.stdout.trim()) {
          // 手动重试可为仍持租约的终态所有者落盘，再读取新分支头。审查合入只应用已核对的提交。
          const canAutoCommit = attached && !shared && status.ok && !!status.stdout.trim()
            && sourceTree.ownerTaskId === sourceOwner.id && sourceActive()
            && (sourceOwner.status === 'done' || sourceOwner.status === 'failed')
            && !sourceOwner.deliveryHandoff && !sourceOwner.deliveryTransferToTaskId && !sourceTree.manualKeep
            && !ports.hasPendingRetry?.(sourceOwner.id) && !needsArchivedSnapshot(store.get(sourceOwner.id), src)
            && options.expectedSourceSha === undefined
            && !options.auto
          if (canAutoCommit) {
            const landed = await commitOriginalTree(sourceTree, sourceOwner.id)
            if (landed.failed) {
              failDirty = true
              failureReasons.push(`来源 ${src} 落盘失败：${landed.reason}（现场已保留）`)
              remaining.push(src, ...deferredSources)
              continue
            }
          } else {
            failDirty = true
            failureReasons.push(shared
              ? `来源 ${src} 仍由其他任务占用`
              : options.expectedSourceSha !== undefined && status.ok && !!status.stdout.trim()
                ? `来源 ${src} 尚有未保存到分支的改动；审查合入不自动落盘，请到 Git 工作台的「任务交付」中处理后再合入（现场已保留）`
                : `来源 ${src} 尚有未保存到分支的改动，已保留现场`)
            remaining.push(src, ...deferredSources)
            continue
          }
        }
      }
      const reviewedSha = options.expectedSourceSha ?? (options.auto && integration.retryHeads?.[src]) ?? await branchHead(repoDir, `refs/heads/${src}`)
      if (sourceTree && sourceTreeUnverified(sourceTree)
        && options.expectedSourceSha !== reviewedSha && integration.retryHeads?.[src] !== reviewedSha
        && deliveryCleanupFor(store.get(sourceOwner.id), src)?.archive?.sourceSha !== reviewedSha) {
        failDirty = true
        unretryable.add(src)
        failureReasons.push(`无法核验来源 ${src} 的槽位与分支版本，已保留来源`)
        remaining.push(src, ...deferredSources)
        continue
      }
      if (ownerChild) {
        try { ports.recordIntegrationBarrier?.({ leaderTaskId: ownerChild.parentTaskId || taskId, child: ownerChild, childRunId: ownerChild.runId }) } catch {}
      } else if (isIntegrationBranch(src)) {
        const srcRef = reviewedSha || `refs/heads/${src}`
        for (const directChild of store.list()) {
          if (directChild.parentTaskId !== taskId || !directChild.dispatchId) continue
          let confirmedInSrc = directChild.worktree?.mergedIntoBranch === src
          if (!confirmedInSrc && directChild.worktree?.branch) {
            try {
              const childHead = await branchHead(repoDir, `refs/heads/${directChild.worktree.branch}`)
              if (childHead && (!directChild.worktree.baseSha || childHead !== directChild.worktree.baseSha)) {
                confirmedInSrc = await isBranchAncestor(repoDir, childHead, srcRef)
              }
            } catch {
              confirmedInSrc = false
            }
          }
          if (!confirmedInSrc) continue
          try {
            ports.recordIntegrationBarrier?.({
              leaderTaskId: taskId,
              child: directChild,
              childRunId: directChild.runId
            })
          } catch {}
        }
      }
      const res = await mergeBranchIntoWorkdir(repoDir, src, {
        expectedBranch: targetBranch,
        expectedSourceSha: reviewedSha,
        expectedTargetSha: options.expectedTargetSha,
        keepConflict: options.strategy === 'keep-conflict-for-agent',
        taskId: task.issueId || taskId,
        replayBaseSha: ownerChild?.worktree?.replay?.commitSha
      })
      if (res.ok) {
        succeeded.push(src)
        if (src === `agentdeck/task-${taskId}`) appliedIntegrationHead = reviewedSha
        if (res.deliverySha) deliverySha = res.deliverySha
        if (res.advanced) mergedCount++
        if (options.expectedSourceSha !== undefined) {
          const currentSource = await branchHead(repoDir, `refs/heads/${src}`)
          if (currentSource && currentSource !== options.expectedSourceSha) {
            if (!deferredSources.includes(src)) deferredSources.push(src)
            unretryable.add(src)
            continue
          }
        }
        const ctx = cleanupContext(ports, sourceOwner, continued ? taskId : ownerChild?.parentTaskId ?? taskId, operation.token, sourceActive)
        const cleanup = await cleanupMergedSource(ports, ctx, repoDir, src, reviewedSha)
        if ((continued || sourceOwner.id === taskId) && sourceTree && cleanup.released?.ok) releasedIntegrationTree = sourceTree
        if (cleanup.uncertain) {
          failDirty = true
          unretryable.add(src)
          failureReasons.push(`来源工作树回收失败（${cleanup.uncertain}），分支与现场已保留`)
          remaining.push(...sourceBranches.slice(i), ...deferredSources)
          break
        }
        if (cleanup.moved) {
          if (!deferredSources.includes(src)) deferredSources.push(src)
          unretryable.add(src)
        } else if (ownerChild && !continued) markSourceMerged(ctx, targetBranch)
      } else {
        failDirty = failDirty || res.dirty === true
        failConflict = failConflict || res.conflict === true
        if (!failConflictFiles?.length && res.conflictFiles?.length) failConflictFiles = res.conflictFiles
        failStale = res.stale === true
        failAbortFailed = res.abortFailed === true
        failKeptConflict = failKeptConflict || res.keptConflict === true
        failureReasons.push(`${src}：${res.message}`)
        if (failStale || failAbortFailed || res.incomplete || (res.dirty && !res.overlapFiles?.length) || res.keptConflict) {
          remaining.push(...sourceBranches.slice(i), ...deferredSources)
          break
        }
        remaining.push(src, ...deferredSources)
        continue
      }
    }

    // 只销账已确认是集成提交祖先的隔离转接交付。
    if (appliedIntegrationHead) {
      for (const child of store.list()) {
        const handoff = child.deliveryHandoff
        if (!handoff || handoff.ownerTaskId !== taskId || handoff.state !== 'quarantined' || !handoff.sourceHead || child.gitOperation) continue
        let confirmed = false
        try { confirmed = await isBranchAncestor(repoDir, handoff.sourceHead, appliedIntegrationHead) } catch {}
        if (confirmed) store.updateIf(child.id, { status: child.status, runId: child.runId }, { deliveryHandoff: { ...handoff, state: 'merged', reason: undefined } })
      }
    }

    const keptWorkspaceApplied = async (branches: readonly string[], retryHeads?: Record<string, string>) => {
      if (targetBranch !== integration.targetBranch) return {}
      const valid: string[] = []
      for (const br of branches) {
        if (attemptedMerge.has(br)) continue
        if (await hasValidWorkspaceProof(repoDir, integration, br, targetBranch, headBefore, deliveryOwner(store.list(), taskId, br), store)) valid.push(br)
      }
      return pickWorkspaceApplied(integration.workspaceApplied, valid, targetBranch, retryHeads)
    }

    const failError = failureReasons.join('；')
    if (remaining.length > 0) {
      if (failStale && !succeeded.length) return { ok: false, stale: true, targetBranch, error: failError }
      const uniqueRemaining = [...new Set([...remaining, ...deferredSources])]
      const mode: IntegrationInfo['mode'] = failConflict ? 'fallback_conflict' : failDirty ? 'fallback_dirty' : 'failed'
      const partialNote = succeeded.length > 0 ? `已合入 ${succeeded.join('、')} 到 ${targetBranch}；` : ''
      const noteText = `${partialNote}合并到 ${targetBranch} 失败：${failError}（剩余分支 ${uniqueRemaining.join('、')} 已保留）`
      const nextRetry = pickPendingRetry(uniqueRemaining)
      const nextApplied = await keptWorkspaceApplied(uniqueRemaining, nextRetry.retryHeads)
      if (!options.auto || succeeded.length) store.updateIf(taskId, opExpected, {
        integration: {
          branch: uniqueRemaining[0], targetBranch, mode, pendingBranches: uniqueRemaining,
          ...nextRetry, ...nextApplied,
          ...(integration.heldBranches?.length ? { heldBranches: integration.heldBranches } : {}),
          ...(task.runId ? { runId: task.runId } : {}), note: noteText
        }
      })
      if (!options.auto) note(taskId, `⚠ 手动合并到 ${targetBranch} 失败：${failError}`)
      else if (succeeded.length) note(taskId, `✅ 自动重试已把 ${succeeded.join('、')} 应用到 ${targetBranch} 工作区，未提交；其余 ${uniqueRemaining.length} 个仍待合入`)
      earlyFailureResult = {
        ok: false, mergedCount, targetBranch, sourceBranches: succeeded, dirty: failDirty, conflict: failConflict,
        ...(failConflictFiles?.length ? { conflictFiles: failConflictFiles } : {}), ...(failStale ? { stale: true } : {}),
        ...(failAbortFailed ? { abortFailed: true } : {}), ...(failKeptConflict ? { keptConflictForAgent: true } : {}),
        error: failError, note: noteText
      }
    } else if (preservedApplied.length > 0 && !succeeded.length) {
      if (options.auto) return { ok: false, error: '没有可自动重试的来源' }
      return { ok: true, mergedCount: 0, targetBranch, sourceBranches: [], ...(headBefore ? { headSha: headBefore } : {}), note: `待合入来源（${preservedApplied.join('、')}）已在 ${targetBranch} 工作区应用，未提交，无需重复合入` }
    } else {
      finalHead = await branchHead(repoDir, targetBranch)
      let diffPatch: Partial<Task> = {}
      if (headBefore && deliverySha && mergedCount) {
        const sum = await branchDiffSummary(repoDir, headBefore, deliverySha)
        diffPatch = { ...(sum.diff ? { gitDiff: sum.diff } : {}), ...(sum.stat ? { gitStat: sum.stat } : {}), gitSnapshot: { ...sum.snapshot, runId: task.runId, phaseIndex: task.phaseIndex, startedAt: task.startedAt } }
      }
      const doneNote = `已应用到 ${targetBranch} 工作区，未提交（来源：${succeeded.join('、')}）${deferredSources.length ? `；待应用分支已保留：${deferredSources.join('、')}` : ''}`
      const { retryHeads: _r, workspaceApplied: _w, ...integrationRest } = integration
      const nextRetry = pickPendingRetry(deferredSources)
      const nextApplied = deferredSources.length ? await keptWorkspaceApplied(deferredSources, nextRetry.retryHeads) : {}
      saveIntegrationResult(store, task, opExpected, {
        ...diffPatch,
        ...(task.deliveryIntegrationNeedsReview && !deferredSources.length ? { deliveryIntegrationNeedsReview: undefined } : {}),
        integration: deferredSources.length
          ? { ...integrationRest, branch: deferredSources[0], targetBranch, ...(integration.mode === 'merged_to_base' ? { mode: 'integration_branch' as const } : {}), pendingBranches: deferredSources, ...nextRetry, ...nextApplied, note: doneNote }
          : { branch: targetBranch, targetBranch, mode: 'merged_to_base', ...(integration.heldBranches?.length ? { heldBranches: integration.heldBranches } : {}), ...(task.runId ? { runId: task.runId } : {}), note: doneNote }
      }, releasedIntegrationTree && sourceOwners.get(releasedIntegrationTree.branch))
      note(taskId, `✅ ${doneNote}`)
    }
  } finally {
    store.releaseGitOperation(operation)
    if (releasedIntegrationTree) detachedPeers = await detachReleasedIntegration(store, sourceOwners.get(releasedIntegrationTree.branch) ?? task, repoDir, releasedIntegrationTree)
  }

  for (const peer of detachedPeers) if (peer !== taskId) pushTask(peer)
  if (!options.auto || succeeded.length) pushTask(taskId)
  if (earlyFailureResult) return earlyFailureResult
  return {
    ok: true, mergedCount, targetBranch, sourceBranches: succeeded, ...(finalHead ? { headSha: finalHead } : {}),
    note: `已应用到 ${targetBranch} 工作区，未提交（来源：${succeeded.join('、')}）${deferredSources.length ? `；待应用分支已保留：${deferredSources.join('、')}` : ''}`
  }
}

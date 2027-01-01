import fs from 'node:fs'
import { deliverTeamCollab } from './team-collab/delivery'
import type { IntegrationInfo, Task } from '../shared/types'
import { relayHold } from './relay-gate'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { TaskMergeToBaseResult } from '../shared/contracts'
import { currentGitChanges } from '../shared/git-snapshot'
import type { TaskExpectation, TaskStore } from './store'
import { deliveryVersion } from './delivery-handoff'
import { withRepoWriteLock } from './git-ui/lock'
import {
  branchDiffSummary,
  branchExists,
  branchHead,
  commitAllDetailed,
  isBranchAncestor,
  isIntegrationBranch,
  isLegacyMislabeledIntegrationBranch,
  markWorktreeCleanup,
  mergeBranchInto,
  mergeBranchIntoWorkdir,
  probeBranchExists,
  probeCurrentBranch,
  resolveRepositoryRoot,
  runGit,
  sameWorktreePath,
  worktreeInPool,
  worktreeOwnerTaskId
} from './git'
import { answerWithinLimit, REVIEW_MERGE_LIMIT_MS, slowMergeNote } from './merge-limit'
import { RunBaseMergeTracker, type ReviewMergeOutcome } from './merge-tracker'
import { isWorktreeTransferred, returnWorktree, withCleanupResult } from './worktree-return'

export { RunBaseMergeTracker, type ReviewMergeOutcome }

export interface AutoMergeHostPorts {
  store: TaskStore
  pushTask: (taskId: string) => void
  note: (taskId: string, text: string, expected?: TaskExpectation) => void
  releaseWorktreeSessions?: (workdir: string) => Promise<boolean>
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

function childOwnsItsWorktree(leader: Task, child: Task): boolean {
  if (!child.worktree || !child.workdir) return false
  if (leader.workdir && sameWorktreePath(child.workdir, leader.workdir)) return false
  return child.worktree.ownerTaskId === child.id && sameWorktreePath(child.worktree.path, child.workdir)
}

/** 子单当前这次运行是否已被退回 */
export function isRejectedDelivery(child: Task | undefined): boolean {
  return child?.deliveryReview?.verdict === 'fail' && child.deliveryReview.childRunId === child.runId
}

function deliveryOwner(tasks: Task[], parentId: string, branch: string): Task | undefined {
  const owner = tasks.find(task => task.worktree?.branch === branch && task.worktree.ownerTaskId === task.id)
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

/** 按期望提交原子删除分支（先确认未被任何 worktree 检出，避免破坏检出中的工作树） */
async function deleteBranchIfAt(repoDir: string, branch: string, expectedSha: string): Promise<'deleted' | 'moved' | 'skipped'> {
  if (!repoDir || !branch || !expectedSha) return 'skipped'
  const trees = await runGit(repoDir, ['worktree', 'list', '--porcelain', '-z'], 15000)
  if (!trees.ok) return 'skipped'
  const checkedOutRef = `branch refs/heads/${branch}`
  if (trees.stdout.split('\0').some((entry) => entry === checkedOutRef)) return 'skipped'
  const removed = await runGit(repoDir, ['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, expectedSha], 15000)
  if (removed.ok) return 'deleted'
  const current = await branchHead(repoDir, `refs/heads/${branch}`)
  if (current && current !== expectedSha) return 'moved'
  return 'skipped'
}

function pickRetryHeads(heads: Record<string, string> | undefined, branches: readonly string[]): Pick<IntegrationInfo, 'retryHeads'> {
  const kept = Object.entries(heads ?? {}).filter(([branch]) => branches.includes(branch))
  return kept.length ? { retryHeads: Object.fromEntries(kept) } : {}
}

/** 根据当前 tracker 构造领队任务的 IntegrationInfo 快照 */
export function buildAutoMergeIntegrationInfo(
  tracker: RunBaseMergeTracker,
  opts: { skippedFailCount?: number; skippedFailedCount?: number; replayedFiles?: number } = {}
): IntegrationInfo | undefined {
  const info = describeAutoMerge(tracker, opts)
  return info && { ...info, ...pickRetryHeads(Object.fromEntries(tracker.retryHeads), info.pendingBranches ?? []) }
}

function describeAutoMerge(
  tracker: RunBaseMergeTracker,
  opts: { skippedFailCount?: number; skippedFailedCount?: number; replayedFiles?: number }
): IntegrationInfo | undefined {
  const baseBranch = tracker.baseBranch
  if (!baseBranch) return undefined
  const integrationBranch = `agentdeck/task-${tracker.taskId}`
  const pending = [...tracker.pendingBranches]
  const mergedCount = tracker.advancedChildIds.size
  const fallbackDirtyCount = tracker.fallbackDirtyChildIds.size
  const skippedFailCount = opts.skippedFailCount ?? 0
  const skippedFailedCount = opts.skippedFailedCount ?? 0
  const replayedFiles = opts.replayedFiles ?? 0

  const extras: string[] = []
  if (skippedFailCount > 0) extras.push(`${skippedFailCount} 个 fail 废弃单未合入（工作分支保留待查）`)
  if (skippedFailedCount > 0) extras.push(`${skippedFailedCount} 个失败子单未合入主分支（工作分支保留待查）`)
  if (replayedFiles > 0) extras.push(`含领队回放基线 ${replayedFiles} 文件`)
  const reasons = [...new Set(tracker.deferReasons.values())]
  const reasonSuffix = reasons.length ? `；${reasons.join('；')}` : ''
  const extraSuffix = extras.length ? `；${extras.join('；')}` : ''

  if (tracker.conflictByBranch.size > 0) {
    const conflictSummary = [...tracker.conflictByBranch.entries()]
      .map(([br, files]) => files.length ? `${br}（${files.slice(0, 5).join('、')}${files.length > 5 ? ' 等' : ''}）` : br)
      .join('；')
    const mergedPrefix = mergedCount > 0 ? `已合入 ${mergedCount} 个子单到 ${baseBranch}；` : ''
    const dirtyMid = fallbackDirtyCount > 0 && pending.includes(integrationBranch)
      ? `另有 ${fallbackDirtyCount} 个子单降级保存在 ${integrationBranch}；`
      : ''
    return {
      branch: pending[0] ?? integrationBranch,
      targetBranch: baseBranch,
      mode: 'fallback_conflict',
      pendingBranches: pending,
      runId: tracker.runId,
      note: `${mergedPrefix}${dirtyMid}应用到 ${baseBranch} 工作区存在冲突：${conflictSummary}（工作区保持原样，来源已保留，解决后可重试${extraSuffix}）${reasonSuffix}`
    }
  }

  if (pending.length > 0 && (fallbackDirtyCount > 0 || pending.includes(integrationBranch))) {
    const mergedPrefix = mergedCount > 0 ? `已有 ${mergedCount} 个子单合入 ${baseBranch}；` : ''
    return {
      branch: pending.includes(integrationBranch) ? integrationBranch : pending[0],
      targetBranch: baseBranch,
      mode: 'fallback_dirty',
      pendingBranches: pending,
      runId: tracker.runId,
      note: `${mergedPrefix}主工作区（${baseBranch}）有与交付重叠的未提交改动，来源已保存在 ${pending.join('、')}（${fallbackDirtyCount || pending.length} 项待合入${extraSuffix}）；这些文件提交或还原后会自动重试，也可手动应用到 ${baseBranch}${reasonSuffix}`
    }
  }

  if (reasons.length > 0 || pending.length > 0) {
    return {
      branch: pending[0] ?? baseBranch,
      targetBranch: baseBranch,
      mode: 'failed',
      ...(pending.length ? { pendingBranches: pending } : {}),
      runId: tracker.runId,
      note: `自动合入 ${baseBranch} 未完全成功：${reasons.join('；') || '仍有来源待审查'}（现场已保留${extraSuffix}）`
    }
  }

  if (mergedCount > 0) {
    const isInteg = isIntegrationBranch(baseBranch)
    return {
      branch: baseBranch,
      targetBranch: isInteg ? tracker.originalTarget || baseBranch : baseBranch,
      mode: isInteg ? 'integration_branch' : 'merged_to_base',
      runId: tracker.runId,
      note: isInteg
        ? `改动已合入集成分支 ${baseBranch}（${mergedCount} 个子任务${extraSuffix}），确认后可应用到工作区，由用户自行提交`
        : `改动已应用到 ${baseBranch} 工作区，未提交（${mergedCount} 个子任务${extraSuffix}）`
    }
  }

  return undefined
}

/** 把上一轮仍未处置的来源并入本轮记录，避免新一轮覆盖后无人跟进。 */
export function carryPendingIntegration(
  previous: IntegrationInfo | undefined,
  next: IntegrationInfo | undefined,
  tracker: RunBaseMergeTracker
): IntegrationInfo | undefined {
  if (!previous) return next
  const settled = (branch: string) => tracker.settledBranches.has(branch)
  const current = next?.pendingBranches ?? []
  const rejected = new Set((next?.heldBranches ?? []).map(item => item.branch))
  const carried = (previous.mode === 'dismissed' ? [] : previous.pendingBranches ?? []).filter(branch => branch && !settled(branch) && !rejected.has(branch) && !current.includes(branch))
  const held = new Map([...(previous.heldBranches ?? []), ...(next?.heldBranches ?? [])]
    .filter(item => !settled(item.branch) && !current.includes(item.branch)).map(item => [item.branch, item]))
  const base = next ?? previous
  const { heldBranches: _held, ...rest } = base
  const result: IntegrationInfo = { ...rest, ...(held.size ? { heldBranches: [...held.values()] } : {}) }
  if (!carried.length) return result
  const pendingBranches = [...current, ...carried]
  const unresolved = base.mode === 'fallback_dirty' || base.mode === 'fallback_conflict' || base.mode === 'failed'
  const suffix = `另有 ${carried.length} 个此前的来源待合入`
  // 记录只有一个目标分支，目标不同的新来源不自动重试，避免合错分支
  const sameTarget = !previous.targetBranch || !next?.targetBranch || previous.targetBranch === next.targetBranch
  // 合并记录只有一个目标分支：跨目标接手时剔除带入的 retryHeads，只写回按目标过滤后的结果
  const { retryHeads: _carriedRetry, ...withoutRetry } = result
  return {
    ...withoutRetry,
    branch: unresolved && base.branch ? base.branch : pendingBranches[0],
    targetBranch: previous.targetBranch ?? base.targetBranch,
    mode: unresolved ? base.mode : previous.mode === 'fallback_conflict' || previous.mode === 'failed' ? previous.mode : 'fallback_dirty',
    pendingBranches,
    ...pickRetryHeads({ ...previous.retryHeads, ...(sameTarget ? next?.retryHeads : {}) }, pendingBranches),
    note: [base.note?.replace(/(?:；|^)另有 \d+ 个此前的来源待合入/g, ''), suffix].filter(Boolean).join('；')
  }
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
  const operation = store.claimGitOperation([
    { id: leaderTaskId, expected: leaderClaimExpected },
    { id: childId, expected: capturedChild }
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
    const earlyPooled = !!child.workdir && worktreeInPool(leader.workdir, child.workdir)
    const terminalReclaimed = !!child.workdir && !fs.existsSync(child.workdir) && child.worktree?.cleanupStatus === 'removed'

    // 兜底落盘：正常子单在终态已经 commitAll，此处仅对仍归属本单的 worktree 做一次保险校验
    const treeStillOurs = !earlyPooled && !terminalReclaimed
      && !!child.workdir && (await worktreeOwnerTaskId(child.workdir)) === child.id
    if (ownBranch && handoff && child.workdir && fs.existsSync(child.workdir) && !earlyPooled) {
      const status = await runGit(child.workdir, ['status', '--porcelain=v1', '--untracked-files=all'])
      if (!status.ok || status.stdout.trim()) return { status: 'failed', message: `单 #${seq} 的原工作树有未核验改动，保留现场` }
    }
    if (ownBranch && treeStillOurs && !handoff) {
      const before = await branchHead(leader.workdir, `refs/heads/${ownBranch}`)
      const landed = await commitAllDetailed(child.workdir, child.id, child.worktree)
      if (!isActive()) return { status: 'failed', message: '领队运行已失效，合并已取消' }
      if (landed.failed) {
        const msg = `单 #${seq} 的 worktree 改动落盘失败：${landed.reason}（未合入 ${baseBranch}，现场保留）`
        tracker.deferReasons.set(ownBranch, msg)
        tracker.pendingBranches.add(ownBranch)
        if (child.worktree) {
          store.updateIf(childId, childOpExpected, {
            worktree: { ...child.worktree, cleanupStatus: 'retained', cleanupReason: `合入前落盘失败：${landed.reason}` }
          })
        }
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
    const mergedBranches = new Map<string, string>()
    let fallbackDirtyTriggered = false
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

    // P-2 正向恢复屏障：进入分支应用或降级聚合之前写入 integration_started 屏障；
    // 屏障只影响恢复资格，非受保护通道旁路，写失败打内存污点且绝不拒合入。
    try {
      ports.recordIntegrationBarrier?.({ leaderTaskId, child, childRunId: child.runId })
    } catch {}

    for (const branch of candidateBranches) {
      const nestedOwner = inherited.includes(branch) ? deliveryOwner(store.list(), childId, branch) : undefined
      if (inherited.includes(branch) && (!nestedOwner || nestedOwner.status !== 'done' || child.integration?.mode !== 'fallback_dirty')) {
        tracker.pendingBranches.add(branch)
        failedOutcome = { status: 'failed', sourceBranch: branch, message: `下级来源 ${branch} 需要单独审查` }
        continue
      }
      const existsProbe = await probeBranchExists(leader.workdir, branch)
      if (!existsProbe.ok) {
        // 探测失败按失败处理：来源留在 pendingBranches 并写下原因，不进入回收和「已处理」路径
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
      // P-2：实际应用 inherited 来源时为 nestedOwner 补写正向恢复屏障（leaderTaskId 用它自己的 parentTaskId）；
      // 外层 child 屏障已保留在循环前，屏障只影响恢复资格、绝不阻断合入。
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
          // 目标基线在上次记录后被外部推进（当前 HEAD 与本次记录不符）时，先清空再登记，
          // 绝不把外部推进认成自己推进过的目标基线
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
          tracker.retryHeads.set(integrationBranch, await branchHead(leader.workdir, `refs/heads/${integrationBranch}`))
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
        if (child.worktree && !earlyPooled && !terminalReclaimed) {
          store.updateIf(childId, childOpExpected, {
            worktree: { ...child.worktree, cleanupStatus: 'retained', cleanupReason: res.message }
          })
        }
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
        tracker.retryHeads.set(integrationBranch, await branchHead(leader.workdir, `refs/heads/${integrationBranch}`))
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

    const allBranchesHandled = !conflictOutcome && !failedOutcome

    // 全部源分支已安全落入目标分支或降级集成分支后，回收 worktree 并清理已合并的子单分支
    if (allBranchesHandled) {
      if (fallbackDirtyTriggered) tracker.aggregatedChildIds.add(childId)
      let treeTransferred = false
      let cleanupOk = true
      if (!handoff && childOwnsItsWorktree(leader, child) && !earlyPooled && !terminalReclaimed) {
        const reclaimed = await returnWorktree({ path: child.workdir, ownerTaskId: child.id, generationId: child.worktree?.generationId }, ports)
        if (!isActive()) return { status: 'failed', message: '领队运行已失效' }
        treeTransferred = isWorktreeTransferred(reclaimed)
        if (!treeTransferred && child.worktree) {
          store.updateIf(childId, childOpExpected, {
            worktree: {
              ...withCleanupResult(child.worktree, reclaimed),
              ...(mergedBranches.size > 0 && !fallbackDirtyTriggered ? { mergedIntoBranch: baseBranch, mergedAt: Date.now() } : {})
            }
          })
          if (!reclaimed.ok && (reclaimed.status === 'failed' || reclaimed.residue?.length)) cleanupOk = false
        }
      } else if (child.worktree && mergedBranches.size > 0 && !fallbackDirtyTriggered) {
        store.updateIf(childId, childOpExpected, {
          worktree: {
            ...child.worktree,
            mergedIntoBranch: baseBranch,
            mergedAt: Date.now()
          }
        })
      }

      if (cleanupOk && !handoff) {
        for (const [mergedBr, reviewedSha] of mergedBranches) {
          if (mergedBr === baseBranch || mergedBr === integrationBranch) continue
          const deleted = await deleteBranchIfAt(leader.workdir, mergedBr, reviewedSha) === 'deleted'
          if (!deleted && child.worktree && !earlyPooled && !terminalReclaimed && !treeTransferred) {
            await markWorktreeCleanup(child.workdir, 'retained', `branch ${mergedBr} could not be deleted`)
          }
        }
      }

      if (!fallbackDirtyTriggered) {
        tracker.fallbackDirtyChildIds.delete(childId)
        tracker.mergedChildIds.add(childId)
        if (advanced) tracker.advancedChildIds.add(childId)
        if (advanced) {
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
    // 实时刷新领队 integration 元数据，UI 横幅与上下文立即可见
    const liveIntegration = carryPendingIntegration(store.get(leaderTaskId)?.integration, buildAutoMergeIntegrationInfo(tracker), tracker)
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

/** 重试把降级留在集成分支 agentdeck/task-<id> 的改动合回主分支（若主工作区此时已干净） */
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
    if (!tracker.pendingBranches.has(integrationBranch) || !tracker.baseBranch) return false
    if (!isActive()) return false
    const leader = store.get(leaderTaskId)
    if (!leader?.workdir) return false
    return withRepoWriteLock(leader.workdir, async () => {
      markStarted()
      // 转接交付降级后要先人工核对，不自动重试：判断放在取得仓库锁之后、领取租约之前，排队路径同样受约束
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
        // P-2 集成分支收尾重试前幂等强化所有已聚合子单的 integration_started 屏障（写失败不拒合入）
        for (const cid of tracker.aggregatedChildIds) {
          const aggChild = store.get(cid)
          if (aggChild) {
            try { ports.recordIntegrationBarrier?.({ leaderTaskId, child: aggChild, childRunId: aggChild.runId }) } catch {}
          }
        }
        const reviewedSha = await branchHead(leader.workdir, `refs/heads/${integrationBranch}`)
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
        for (const cid of tracker.aggregatedChildIds) {
          tracker.mergedChildIds.add(cid)
          tracker.advancedChildIds.add(cid)
          tracker.fallbackDirtyChildIds.delete(cid)
        }
        tracker.aggregatedChildIds.clear()
        await deleteBranchIfAt(leader.workdir, integrationBranch, reviewedSha)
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
  if (task.status === 'running' || task.status === 'queued') {
    return { ok: false, error: '任务仍在执行或排队中，请等待结束后再合并' }
  }
  if (task.gitOperation) {
    return { ok: false, error: '当前有其他 Git 操作正在进行，请稍后重试' }
  }
  const integration = task.integration
  if (!integration) return { ok: false, stale: options.expectedSourceSha !== undefined, error: '该任务没有可合并的集成分支记录' }
  if (integration.mode === 'dismissed') {
    return { ok: false, error: '该任务的集成分支已标记为弃用 / 已人工同步，无需再次合入' }
  }
  if (
    integration.mode === 'merged_to_base'
    && !isLegacyMislabeledIntegrationBranch(integration)
    && !integration.pendingBranches?.length
  ) {
    return { ok: false, error: '该任务的改动已应用到当前分支工作区，无需再次应用' }
  }
  if ((options.expectedSourceBranch !== undefined || options.expectedTargetBranch !== undefined)
    && (!options.expectedSourceSha || !options.expectedTargetSha)) {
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
    if (b && !sourceBranches.includes(b) && (await branchExists(repoDir, b))) {
      sourceBranches.push(b)
    }
  }
  if (sourceBranches.length && rawSources.some(source => !sourceBranches.includes(source))) {
    return { ok: false, stale: true, error: '部分待交付来源已丢失，请核对任务分支后重试' }
  }
  if (!sourceBranches.length) {
    return { ok: false, error: '没有找到可合并的待合入分支（可能已合并或分支已删除）', ...(options.expectedSourceSha !== undefined ? { stale: true } : {}) }
  }
  let deferredSources: string[] = []
  const autoOwners = new Map<string, Task>()
  if (options.auto) {
    const eligible: string[] = []
    for (const source of sourceBranches) {
      const head = integration.retryHeads?.[source]
      // 正在返工、已取消或已退回的来源不自动合入
      const owner = deliveryOwner(store.list(), taskId, source)
      if (owner && (owner.status !== 'done' || owner.gitOperation || isRejectedDelivery(owner))) continue
      if (head && options.auto.branches.includes(source) && await branchHead(repoDir, `refs/heads/${source}`) === head) {
        eligible.push(source)
        if (owner) autoOwners.set(owner.id, owner)
      }
    }
    if (!eligible.length) return { ok: false, error: '没有可自动重试的来源' }
    deferredSources = sourceBranches.filter(source => !eligible.includes(source))
    sourceBranches = eligible
  }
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

  const expected: TaskExpectation = {
    status: task.status,
    runId: task.runId,
    executionOwner: task.executionOwner,
    attempt: task.attempt,
    startedAt: task.startedAt,
    phaseIndex: task.phaseIndex,
    workdir: task.workdir,
    workVersion: task.workVersion,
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
  const operation = store.claimGitOperation([{ id: taskId, expected },
    ...[...autoOwners.values()].map(owner => ({ id: owner.id, expected: childIdentityOf(owner) }))])
  if (!operation) return { ok: false, error: '任务状态已变化或正被其他 Git 操作占用，请重试' }

  const opExpected: TaskExpectation = { ...expected, gitOperationToken: operation.token }
  const succeeded: string[] = []
  const remaining: string[] = []
  let mergedCount = 0
  let failDirty = false
  let failConflict = false
  let failConflictFiles: string[] | undefined
  let failStale = false
  let failAbortFailed = false
  let failKeptConflict = false
  /** 各失败分支的原因（逐分支留痕，聚合为最终错误信息） */
  const failureReasons: string[] = []
  let finalHead = ''
  let deliverySha = ''
  /** 人工成功应用领队集成分支时的提交，用于把确认随之落地的隔离转接交付销账 */
  let appliedIntegrationHead = ''
  let integratedTreeToReset: { path: string; generationId?: string } | null = null
  let earlyFailureResult: TaskMergeToBaseExtendedResult | null = null

  try {
    const headBefore = await branchHead(repoDir, targetBranch)
    for (let i = 0; i < sourceBranches.length; i++) {
      const src = sourceBranches[i]
      const ownerChild = deliveryOwner(store.list(), taskId, src)
      const sourceTree = task.worktree?.branch === src ? task.worktree : ownerChild?.worktree
      if (sourceTree && fs.existsSync(sourceTree.path) && !worktreeInPool(repoDir, sourceTree.path)) {
        const shared = store.list().some(holder => holder.id !== taskId && holder.id !== sourceTree.ownerTaskId
          && (holder.status === 'running' || holder.status === 'queued' || holder.gitOperation || holder.status === 'cancelled')
          && sameWorktreePath(holder.worktree?.path || holder.workdir, sourceTree.path))
        const status = await runGit(sourceTree.path, ['status', '--porcelain', '--untracked-files=all'], 30000)
        if (shared || !status.ok || status.stdout.trim()) {
          // 兜底落盘：残留改动多来自队员装依赖后 git add 被字面排除路径 exit 1 拒绝、成果滞留现场，
          // 之后每次合入都报「来源工作树尚有未保存改动」且重试永远失败。树未被其他任务占用、
          // 所有者已终态（done/failed；cancelled 现场保持人工处置，绝不自动落盘）、归属核对一致
          // 时，先把现场提交到来源分支再继续合入；commitAllDetailed 内部还会复核归属与代际，
          // 失败带具体原因并保留现场。审查合入（expectedSourceSha）只应用用户看过的提交，绝不自动落盘。
          const ownerTask = sourceTree.ownerTaskId ? store.get(sourceTree.ownerTaskId) : undefined
          const canAutoCommit = !shared && status.ok && !!status.stdout.trim()
            && (ownerTask?.status === 'done' || ownerTask?.status === 'failed')
            && !ownerTask?.gitOperation
            && options.expectedSourceSha === undefined
            && !options.auto
            && (await worktreeOwnerTaskId(sourceTree.path)) === sourceTree.ownerTaskId
          if (canAutoCommit) {
            const landed = await commitAllDetailed(sourceTree.path, sourceTree.ownerTaskId, sourceTree)
            if (landed.failed) {
              failDirty = true
              failureReasons.push(`来源 ${src} 落盘失败：${landed.reason}（现场已保留）`)
              remaining.push(src, ...deferredSources)
              continue
            }
            // 落盘成功：下方 reviewedSha 会重新读取分支头，按新提交继续合入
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
      // P-2 手动应用已有集成记录前写正向恢复屏障：覆盖直接来源分支的 ownerChild 与集成分支下可识别子单；
      // 非受保护通道直接旁路，屏障写失败打污点且绝不阻断合入。
      if (ownerChild) {
        try {
          ports.recordIntegrationBarrier?.({
            leaderTaskId: ownerChild.parentTaskId || taskId,
            child: ownerChild,
            childRunId: ownerChild.runId
          })
        } catch {}
      } else if (isIntegrationBranch(src)) {
        const srcRef = reviewedSha || `refs/heads/${src}`
        for (const directChild of store.list()) {
          if (directChild.parentTaskId !== taskId || !directChild.dispatchId) continue
          // 只给能确认在该集成分支里的成员写屏障（worktree.mergedIntoBranch === src，或子分支确有提交且是 src 的祖先）；
          // 不能确认的不写（已聚合的成员在聚合阶段已写过屏障），绝不误伤集成分支外的兄弟子单。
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
      const deleteSourceBranch = async () => {
        const outcome = await deleteBranchIfAt(repoDir, src, reviewedSha)
        if (outcome === 'moved' && !deferredSources.includes(src)) deferredSources.push(src)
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
            deferredSources.push(src)
            continue
          }
        }
        // 若该集成分支正被任务的托管集成 worktree 检出，先释放并回收托管目录再删分支
        if (
          task.worktree?.branch === src
          && task.worktree.path
          && !sameWorktreePath(task.worktree.path, repoDir)
        ) {
          const reclaimed = await returnWorktree({ ...task.worktree, ownerTaskId: task.worktree.ownerTaskId || task.id }, ports).catch((error) => ({ ok: false as const, status: 'failed' as const, reason: error instanceof Error ? error.message : String(error) }))
          if (reclaimed.ok) {
            integratedTreeToReset = { path: task.worktree.path, generationId: task.worktree.generationId }
            await deleteSourceBranch()
          } else {
            failDirty = true
            failureReasons.push(`来源工作树回收失败（${reclaimed.reason || reclaimed.status}），分支与现场已保留`)
            remaining.push(...sourceBranches.slice(i), ...deferredSources)
            break
          }
        } else {
          // 若 src 是冲突保留的子单工作分支且其 worktree 尚未归池/回收，先回收目录再删分支（避免 git 拒绝删检出中的分支）
          if (
            ownerChild?.worktree?.path
            && !sameWorktreePath(ownerChild.worktree.path, repoDir)
            && !worktreeInPool(repoDir, ownerChild.worktree.path)
            && fs.existsSync(ownerChild.worktree.path)
          ) {
            const childReclaimed = await returnWorktree({ ...ownerChild.worktree, ownerTaskId: ownerChild.worktree.ownerTaskId || ownerChild.id }, ports).catch((error) => ({ ok: false as const, status: 'failed' as const, reason: error instanceof Error ? error.message : String(error) }))
            if (!childReclaimed.ok) {
              failDirty = true
              failureReasons.push(`子单来源工作树回收失败（${childReclaimed.reason || childReclaimed.status}），分支与现场已保留`)
              remaining.push(...sourceBranches.slice(i), ...deferredSources)
              break
            }
          }
          await deleteSourceBranch()
          if (ownerChild?.worktree && !deferredSources.includes(src)) {
            store.updateIf(ownerChild.id, { ...childIdentityOf(ownerChild), ...(autoOwners.has(ownerChild.id) ? { gitOperationToken: operation.token } : {}) }, {
              worktree: { ...ownerChild.worktree, mergedIntoBranch: targetBranch, mergedAt: Date.now() }
            })
          }
        }
      } else {
        failDirty = failDirty || res.dirty === true
        failConflict = failConflict || res.conflict === true
        if (!failConflictFiles?.length && res.conflictFiles?.length) failConflictFiles = res.conflictFiles
        failStale = res.stale === true
        failAbortFailed = res.abortFailed === true
        failKeptConflict = failKeptConflict || res.keptConflict === true
        failureReasons.push(`${src}：${res.message}`)
        // 只与本来源重叠的本地改动不影响其余来源，整体状态不允许应用时才停止整批
        if (failStale || failAbortFailed || res.incomplete || (res.dirty && !res.overlapFiles?.length) || res.keptConflict) {
          // stale / abortFailed / 目标工作区脏 / 冲突内容已写入现场（keep-conflict-for-agent）：
          // 立即停止整批——要么审查信息已过期必须刷新，要么目标工作区状态会阻断或污染后续所有分支的合入
          remaining.push(...sourceBranches.slice(i), ...deferredSources)
          break
        }
        // 冲突/来源侧失败只影响本分支：现场已保留，继续尝试其余互不依赖的待合入分支
        remaining.push(src, ...deferredSources)
        continue
      }
    }

    // 人工成功应用领队集成分支后，把确认随之落地的隔离转接交付销账为 merged，不再挡下一次接力；
    // sourceHead 无法确认为已应用提交祖先的保持 quarantined，继续人工核对
    if (appliedIntegrationHead) {
      for (const child of store.list()) {
        const handoff = child.deliveryHandoff
        if (!handoff || handoff.ownerTaskId !== taskId || handoff.state !== 'quarantined' || !handoff.sourceHead || child.gitOperation) continue
        let confirmed = false
        try { confirmed = await isBranchAncestor(repoDir, handoff.sourceHead, appliedIntegrationHead) } catch {}
        if (!confirmed) continue
        store.updateIf(child.id, { status: child.status, runId: child.runId }, {
          deliveryHandoff: { ...handoff, state: 'merged', reason: undefined }
        })
      }
    }

    const failError = failureReasons.join('；')
    if (remaining.length > 0) {
      if (failStale && !succeeded.length) {
        return { ok: false, stale: true, targetBranch, error: failError }
      }
      const uniqueRemaining = [...new Set(remaining)]
      const mode: IntegrationInfo['mode'] = failConflict ? 'fallback_conflict' : failDirty ? 'fallback_dirty' : 'failed'
      const partialNote = succeeded.length > 0 ? `已合入 ${succeeded.join('、')} 到 ${targetBranch}；` : ''
      const noteText = `${partialNote}合并到 ${targetBranch} 失败：${failError}（剩余分支 ${uniqueRemaining.join('、')} 已保留）`
      if (!options.auto || succeeded.length) store.updateIf(taskId, opExpected, {
        integration: {
          branch: uniqueRemaining[0],
          targetBranch,
          mode,
          pendingBranches: uniqueRemaining,
          // 目标与原记录不同时旧 retryHeads 不随迁，避免剩余来源在新目标被按旧 SHA 自动重试
          ...pickRetryHeads(targetBranch === integration.targetBranch ? integration.retryHeads : undefined, uniqueRemaining),
          ...(integration.heldBranches?.length ? { heldBranches: integration.heldBranches } : {}),
          ...(task.runId ? { runId: task.runId } : {}),
          note: noteText
        }
      })
      if (!options.auto) note(taskId, `⚠ 手动合并到 ${targetBranch} 失败：${failError}`)
      else if (succeeded.length) note(taskId, `✅ 自动重试已把 ${succeeded.join('、')} 应用到 ${targetBranch} 工作区，未提交；其余 ${uniqueRemaining.length} 个仍待合入`)
      earlyFailureResult = {
        ok: false,
        mergedCount,
        targetBranch,
        sourceBranches: succeeded,
        dirty: failDirty,
        conflict: failConflict,
        ...(failConflictFiles?.length ? { conflictFiles: failConflictFiles } : {}),
        ...(failStale ? { stale: true } : {}),
        ...(failAbortFailed ? { abortFailed: true } : {}),
        ...(failKeptConflict ? { keptConflictForAgent: true } : {}),
        error: failError,
        note: noteText
      }
    } else {
      const headAfter = await branchHead(repoDir, targetBranch)
      finalHead = headAfter
      let diffPatch: Partial<Task> = {}
      if (headBefore && deliverySha && mergedCount) {
        const sum = await branchDiffSummary(repoDir, headBefore, deliverySha)
        diffPatch = {
          ...(sum.diff ? { gitDiff: sum.diff } : {}),
          ...(sum.stat ? { gitStat: sum.stat } : {}),
          gitSnapshot: {
            ...sum.snapshot,
            runId: task.runId,
            phaseIndex: task.phaseIndex,
            startedAt: task.startedAt
          }
        }
      }
      const doneNote = `已应用到 ${targetBranch} 工作区，未提交（来源：${succeeded.join('、')}）${deferredSources.length ? `；待应用分支已保留：${deferredSources.join('、')}` : ''}`
      store.updateIf(taskId, opExpected, {
        ...diffPatch,
        ...(task.deliveryIntegrationNeedsReview && !deferredSources.length ? { deliveryIntegrationNeedsReview: undefined } : {}),
        integration: deferredSources.length ? {
          ...integration,
          branch: deferredSources[0],
          targetBranch,
          ...(integration.mode === 'merged_to_base' ? { mode: 'integration_branch' as const } : {}),
          pendingBranches: deferredSources,
          // 目标与原记录不同时旧 retryHeads 不随迁（同上）
          retryHeads: pickRetryHeads(targetBranch === integration.targetBranch ? integration.retryHeads : undefined, deferredSources).retryHeads,
          note: doneNote
        } : {
          branch: targetBranch,
          targetBranch,
          mode: 'merged_to_base',
          ...(integration.heldBranches?.length ? { heldBranches: integration.heldBranches } : {}),
          ...(task.runId ? { runId: task.runId } : {}),
          note: doneNote
        }
      })
      note(taskId, `✅ ${doneNote}`)
    }
  } finally {
    store.releaseGitOperation(operation)
  }

  // M1 两步：无论整批成功或后续分支失败，只要前面已有托管集成树被归池/回收，释放 gitOperation 后立即把源任务及共享持有者切回主仓库根
  if (integratedTreeToReset) {
    store.updateIf(taskId, { status: task.status, runId: task.runId, executionOwner: task.executionOwner }, {
      workdir: repoDir,
      worktree: undefined
    })
    for (const peer of store.list()) {
      if (peer.id === taskId) continue
      if (peer.status === 'running' || peer.status === 'queued' || peer.gitOperation !== undefined) continue
      if (!peer.worktree?.path || !sameWorktreePath(peer.worktree.path, integratedTreeToReset.path)) continue
      if (integratedTreeToReset.generationId && peer.worktree.generationId && peer.worktree.generationId !== integratedTreeToReset.generationId) continue
      const peerReset = store.updateIf(peer.id, { status: peer.status, runId: peer.runId, executionOwner: peer.executionOwner }, {
        ...(sameWorktreePath(peer.workdir, integratedTreeToReset.path) ? { workdir: repoDir } : {}),
        worktree: undefined
      })
      if (peerReset) pushTask(peer.id)
    }
  }
  if (!options.auto || succeeded.length) pushTask(taskId)
  if (earlyFailureResult) return earlyFailureResult

  return {
    ok: true,
    mergedCount,
    targetBranch,
    sourceBranches: succeeded,
    ...(finalHead ? { headSha: finalHead } : {}),
    note: `已应用到 ${targetBranch} 工作区，未提交（来源：${succeeded.join('、')}）${deferredSources.length ? `；待应用分支已保留：${deferredSources.join('、')}` : ''}`
  }
}

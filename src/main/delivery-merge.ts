// 审核与合入分开：审核只记结论，合入统一走 mergeDeliveries（队长主动合入、收尾、单兵借调共用）。
import type { IntegrationInfo, Task } from '../shared/types'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import {
  buildAutoMergeIntegrationInfo,
  isRejectedDelivery,
  carryPendingIntegration,
  mergeChildToBase,
  pickWorkspaceApplied,
  resolveChildOwnBranch,
  retryPendingIntegrationBranchToBase,
  type AutoMergeHostPorts,
  type ReviewMergeOutcome,
  type RunBaseMergeTracker
} from './auto-merge'
import { branchHead, probeCurrentBranch, runGit } from './git'
import { needsArchivedSnapshot } from '../shared/delivery-archive'
import { REVIEW_MERGE_LIMIT_MS } from './merge-limit'
import { deliveryConfirmationGeneration } from './merge-tracker'
import type { TaskExpectation, TaskStore } from './store'

export interface DeliveryToMerge {
  childId: string
  seq: number
  /** 审核或送达时的子单版本，换代后不合入 */
  expectedChild?: TaskExpectation
}

export interface DeliveryMergeResult {
  childId: string
  seq: number
  outcome: ReviewMergeOutcome
}

type LeaderInput = { leaderTaskId: string; childId: string; seq: number }

/** 子单的全部待合入来源：自身工作分支、子单集成分支，以及降级聚合时继承的下级来源 */
export const childSources = (child: Task, leaderTaskId: string, seq: number): string[] =>
  [...new Set([
    resolveChildOwnBranch(child, leaderTaskId, child.workerIndex ?? seq),
    `agentdeck/task-${child.id}`,
    ...(child.integration?.mode === 'fallback_dirty' ? child.integration.pendingBranches ?? [] : [])
  ])].filter(Boolean)

export interface ReviewSources {
  /** 审核时各来源分支的提交 */
  heads: Record<string, string>
  /** 其中有改动的部分 */
  sources: Record<string, string>
  targetBranch?: string
}

/** 审核通过前读出来源分支当时的提交，只查引用，不等合入。 */
export async function readReviewSources(store: Pick<TaskStore, 'get'>, tracker: RunBaseMergeTracker, input: LeaderInput): Promise<ReviewSources> {
  const child = store.get(input.childId)
  const dir = store.get(input.leaderTaskId)?.workdir
  if (!child || !dir || child.worktree?.mergedIntoBranch) return { heads: {}, sources: {} }
  const names = childSources(child, input.leaderTaskId, input.seq)
  const [refs, checkout] = await Promise.all([
    runGit(dir, ['for-each-ref', '--format=%(refname:strip=2) %(objectname)', ...names.map(name => `refs/heads/${name}`)], 15_000),
    tracker.baseBranch ? undefined : probeCurrentBranch(dir)
  ])
  const found = refs.stdout.split(/\r?\n/).map(line => line.split(' ')).filter(([name]) => names.includes(name))
  const untouched = child.worktree?.replay?.commitSha ?? child.worktree?.baseSha
  const targetBranch = tracker.baseBranch || (checkout?.ok && checkout.branch !== 'HEAD' ? checkout.branch : '')
  return {
    heads: Object.fromEntries(found),
    sources: Object.fromEntries(found.filter(([branch, sha]) => branch !== child.worktree?.branch || sha !== untouched || needsArchivedSnapshot(child, branch))),
    ...(targetBranch ? { targetBranch } : {})
  }
}

/** 审核结论落盘后同步本次运行的合入状态。返回是否有改动等待合入。 */
export function trackReview(
  store: Pick<TaskStore, 'get'> & Partial<Pick<TaskStore, 'updateIf'>>,
  tracker: RunBaseMergeTracker,
  input: LeaderInput & { verdict: 'pass' | 'fail'; expected?: TaskExpectation; read?: ReviewSources }
): boolean {
  const { leaderTaskId, childId, seq, verdict, read } = input
  const child = store.get(childId)
  if (!child) return false
  if (verdict === 'pass' && tracker.aggregatedChildIds.has(childId)) return true
  if (tracker.mergedChildIds.has(childId) || child.worktree?.mergedIntoBranch) return false
  forgetReview(tracker, leaderTaskId, child)
  removeRevokedConfirmations(store, tracker)
  if (verdict === 'fail') {
    tracker.fallbackDirtyChildIds.delete(childId)
    // 退回的来源改由收尾列为「审核退回」，不再算待合入
    for (const branch of childSources(child, leaderTaskId, seq)) {
      tracker.pendingBranches.delete(branch)
      for (const map of [tracker.conflictByBranch, tracker.deferReasons, tracker.notedConflicts]) map.delete(branch)
    }
    return false
  }
  for (const [branch, sha] of Object.entries(read?.heads ?? {})) {
    const revoked = tracker.revokedConfirmations.get(branch)
    if (revoked && (revoked.childRunId !== child.runId || revoked.sourceSha !== sha)
      && !store.get(leaderTaskId)?.integration?.workspaceApplied?.[branch]) tracker.revokedConfirmations.delete(branch)
    tracker.deferredHeads.set(branch, sha)
  }
  tracker.approved.set(childId, { seq, expected: input.expected ?? { status: child.status, runId: child.runId } })
  return Object.keys(read?.sources ?? {}).length > 0
}

/** 原单返工后旧结论不再适用 */
export function forgetReview(tracker: RunBaseMergeTracker, leaderTaskId: string, child: Task): void {
  tracker.approved.delete(child.id)
  tracker.needsReview.delete(child.id)
  for (const branch of childSources(child, leaderTaskId, 0)) tracker.forget(branch)
  for (const [branch, confirmation] of tracker.confirmed) {
    if (confirmation.childId === child.id) tracker.revokeConfirmation(branch)
  }
}

function removeRevokedConfirmations(
  store: Pick<TaskStore, 'get'> & Partial<Pick<TaskStore, 'updateIf'>>,
  tracker: RunBaseMergeTracker
): boolean {
  if (!tracker.revokedConfirmations.size) return false
  const leader = store.get(tracker.taskId)
  const previous = leader?.integration
  if (!leader || leader.runId !== tracker.runId || leader.gitOperation || !previous) return false
  const kept = ([branch]: [string, unknown]) => !tracker.revokedConfirmations.has(branch)
  const { workspaceApplied, retryHeads, ...rest } = previous
  const proofs = Object.entries(workspaceApplied ?? {}).filter(kept)
  const retries = Object.entries(retryHeads ?? {}).filter(kept)
  if (proofs.length === Object.keys(workspaceApplied ?? {}).length && retries.length === Object.keys(retryHeads ?? {}).length) return false
  return !!store.updateIf?.(leader.id, { runId: tracker.runId, status: leader.status, gitOperationToken: undefined }, {
    integration: { ...rest, ...(proofs.length ? { workspaceApplied: Object.fromEntries(proofs) } : {}),
      ...(retries.length ? { retryHeads: Object.fromEntries(retries) } : {}) }
  })
}

function revalidateConfirmations(ports: AutoMergeHostPorts, tracker: RunBaseMergeTracker): void {
  const { store } = ports
  for (const [branch, confirmation] of tracker.confirmed) {
    const child = store.get(confirmation.childId)
    if (branch === `agentdeck/task-${tracker.taskId}` && tracker.aggregate?.head === confirmation.proof.sourceSha
      && [...tracker.aggregate.members].every(([id, member]) => {
        const current = store.get(id)
        return current && !current.gitOperation && store.matches(id, member.expected)
          && deliveryConfirmationGeneration(current) === member.generation
      })) continue
    const approval = tracker.approved.get(confirmation.childId)
    const review = child?.deliveryReview
    const sameGenerations = Object.entries(confirmation.generations).every(([id, generation]) => {
      const source = store.get(id)
      return source && deliveryConfirmationGeneration(source) === generation
    })
    if (!child || !sameGenerations || child.deliveryIntegrationNeedsReview || tracker.needsReview.has(child.id)
      || tracker.mergedChildIds.has(child.id) || !approval || !store.matches(child.id, approval.expected)
      || review?.sources?.[branch] !== confirmation.proof.sourceSha
      || (review.targetBranch || tracker.baseBranch) !== confirmation.proof.targetBranch) tracker.revokeConfirmation(branch)
  }
  if (removeRevokedConfirmations(store, tracker)) ports.pushTask(tracker.taskId)
}

/** 子单已有改动落入的位置，有值就不能再改判退回 */
export function landedTarget(tracker: RunBaseMergeTracker | undefined, leaderTaskId: string, child: Task | undefined): string | undefined {
  if (!tracker || !child) return undefined
  if (tracker.aggregatedChildIds.has(child.id)) return `集成分支 agentdeck/task-${leaderTaskId}`
  return tracker.mergedChildIds.has(child.id) || childSources(child, leaderTaskId, 0).some(branch => tracker.settledBranches.has(branch))
    ? tracker.baseBranch : undefined
}

const isCurrentPass = (child: Task | undefined): child is Task =>
  child?.status === 'done' && child.deliveryReview?.verdict === 'pass' && child.deliveryReview.childRunId === child.runId

/** 审核仍有效且尚未合入的交付 */
function openApprovals(store: Pick<TaskStore, 'get'>, tracker: RunBaseMergeTracker) {
  return [...tracker.approved].filter(([id]) => !tracker.mergedChildIds.has(id) && isCurrentPass(store.get(id)))
}

/** 已通过、有改动且尚未合入的份数 */
export function countUnmergedApprovals(store: Pick<TaskStore, 'get'>, tracker: RunBaseMergeTracker): number {
  return openApprovals(store, tracker).filter(([id]) => {
    const child = store.get(id)
    const sources = Object.keys(child?.deliveryReview?.sources ?? {})
    const hasConfirmation = sources.some(branch => tracker.confirmed.has(branch))
    if (tracker.aggregatedChildIds.has(id) && tracker.confirmed.has(`agentdeck/task-${tracker.taskId}`)) return false
    if (!hasConfirmation || tracker.aggregatedChildIds.has(id)) {
      return !!child?.deliveryReview?.sources || !!child?.deliveryHandoff?.sourceHead
    }
    return sources.some(branch => !tracker.confirmed.has(branch) && !tracker.settledBranches.has(branch))
  }).length
}

/** 领队收尾已给每份交付留下结果，或原单开始返工：不再需要中断接手 */
export function clearReviewSources(store: Pick<TaskStore, 'get' | 'updateIf'>, childIds: Iterable<string>): void {
  for (const id of childIds) {
    const review = store.get(id)?.deliveryReview
    if (!review?.sources) continue
    const { sources: _sources, targetBranch: _target, ...rest } = review
    store.updateIf(id, {}, { deliveryReview: rest })
  }
}

/** 领队在审核后、收尾前中断：把仍有效的已通过来源转成待合入，由待合入队列继续。 */
export function adoptInterruptedApprovals(store: Pick<TaskStore, 'list' | 'get' | 'updateIf'>): void {
  const tasks = store.list()
  for (const child of tasks) {
    const review = child.deliveryReview
    if (!review?.sources || !child.parentTaskId || !isCurrentPass(child) || child.gitOperation || child.deliveryHandoff) continue
    if (child.worktree?.mergedIntoBranch || (effectiveDelegateOwner(child) ?? review.reviewerRunId) !== review.reviewerRunId) continue
    const leader = store.get(child.parentTaskId)
    if (!leader || !['done', 'failed', 'cancelled'].includes(leader.status) || leader.gitOperation || leader.deliveryTransferToTaskId) continue
    const kept = leader.integration?.mode === 'dismissed' ? undefined : leader.integration
    const held = new Set((kept?.heldBranches ?? []).map(item => item.branch))
    const fresh = Object.entries(review.sources).filter(([branch]) => !held.has(branch) && !kept?.pendingBranches?.includes(branch))
    const target = kept?.pendingBranches?.length ? kept.targetBranch : review.targetBranch
    // 目标不同，或目标是隔离分支时，只列出来源，不自动合入
    const retryable = !!target && target === review.targetBranch && !target.startsWith('agentdeck/')
    const retryHeads = { ...kept?.retryHeads, ...(retryable ? Object.fromEntries(fresh.filter(([branch]) => !needsArchivedSnapshot(child, branch))) : {}) }
    const existingApplied = kept?.workspaceApplied
    // 只继承原待核对列表中同目标、同版本且未被新审核结论覆盖的落地证据
    const keptAppliedSource = existingApplied ? Object.fromEntries(Object.entries(existingApplied).filter(([branch, proof]) => {
      const reviewedSha = review.sources![branch]
      return !reviewedSha || (proof?.sourceSha === reviewedSha && (!review.targetBranch || proof?.targetBranch === review.targetBranch))
    })) : undefined
    const nextApplied = pickWorkspaceApplied(keptAppliedSource, kept?.pendingBranches ?? [], target, retryHeads, held)
    if (fresh.length) {
      const pendingBranches = [...(kept?.pendingBranches ?? []), ...fresh.map(([branch]) => branch)]
      const written = store.updateIf(leader.id, { status: leader.status, runId: leader.runId }, {
        integration: {
          branch: pendingBranches[0],
          ...(target ? { targetBranch: target } : {}),
          mode: UNRESOLVED.has(kept?.mode) ? kept?.mode : 'failed',
          pendingBranches,
          retryHeads,
          ...nextApplied,
          ...(kept?.heldBranches?.length ? { heldBranches: kept.heldBranches } : {}),
          ...(leader.runId ? { runId: leader.runId } : {}),
          note: `队长在合入前中断，${pendingBranches.length} 个来源待合入 ${target ?? '目标分支'}`
        }
      })
      if (!written) continue
    } else if (existingApplied && Object.keys(nextApplied.workspaceApplied ?? {}).length !== Object.keys(existingApplied).length) {
      const { workspaceApplied: _droppedApplied, ...rest } = leader.integration!
      const written = store.updateIf(leader.id, { status: leader.status, runId: leader.runId }, {
        integration: { ...rest, ...nextApplied }
      })
      if (!written) continue
    }
    clearReviewSources(store, [child.id])
  }
}

const UNRESOLVED = new Set<IntegrationInfo['mode']>(['fallback_dirty', 'fallback_conflict', 'failed'])

/** 把已审核通过的交付合入当前分支。整批共用一个总时限，没轮到的留到收尾。 */
export function mergeApprovedDeliveries(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: { leaderTaskId: string; expectedLeader: TaskExpectation; isActive: () => boolean; totalLimitMs?: number }
): Promise<DeliveryMergeResult[]> {
  const items = openApprovals(ports.store, tracker)
    .map(([childId, item]) => ({ childId, seq: item.seq, expectedChild: item.expected }))
  return mergeDeliveries(ports, tracker, { ...input, items, totalLimitMs: input.totalLimitMs ?? REVIEW_MERGE_LIMIT_MS })
}

/** 自动合入的唯一入口：先重试降级保存的集成分支，再逐份合入。没合入的都留下来源和原因。 */
export async function mergeDeliveries(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  input: {
    leaderTaskId: string
    expectedLeader: TaskExpectation
    isActive: () => boolean
    items: readonly DeliveryToMerge[]
    /** 整批总时限；缺省时每份各用自己的时限 */
    totalLimitMs?: number
  }
): Promise<DeliveryMergeResult[]> {
  const { leaderTaskId, expectedLeader, isActive, totalLimitMs } = input
  if (isActive() && tracker.taskId === leaderTaskId && ports.store.matches(leaderTaskId, expectedLeader)) revalidateConfirmations(ports, tracker)
  const deadline = totalLimitMs === undefined ? undefined : Date.now() + totalLimitMs
  const limit = () => deadline === undefined ? {} : { limitMs: Math.max(0, deadline - Date.now()) }
  const results: DeliveryMergeResult[] = []
  let kept = false
  // 转接交付降级后要先人工核对，不自动重试：needsReview 与时限由重试入口在取得仓库锁后统一核对
  if (tracker.pendingBranches.has(`agentdeck/task-${leaderTaskId}`)) {
    await retryPendingIntegrationBranchToBase(ports, tracker, { leaderTaskId, expectedLeader, isActive, ...limit() })
    kept = true
  }
  for (const { childId, seq, expectedChild } of input.items) {
    if (!isActive()) break
    if (deadline !== undefined && Date.now() >= deadline) {
      results.push({ childId, seq, outcome: { status: 'waiting', message: `单 #${seq} 还没轮到，本次合入时限已用完，收尾时继续` } })
      continue
    }
    let outcome: ReviewMergeOutcome
    try {
      outcome = await mergeChildToBase(ports, tracker, {
        leaderTaskId, childId, seq, expectedLeader, ...(expectedChild ? { expectedChild } : {}), isActive, ...limit()
      })
    } catch (error) {
      outcome = { status: 'failed', message: `单 #${seq} 合入出错：${error instanceof Error ? error.message : String(error)}` }
    }
    if (outcome.status === 'failed' && isActive() && await keepUnmerged(ports, tracker, leaderTaskId, { childId, seq, expectedChild }, outcome.message, expectedLeader)) kept = true
    results.push({ childId, seq, outcome })
  }
  if (kept && isActive()) {
    const integration = carryPendingIntegration(ports.store.get(leaderTaskId)?.integration, buildAutoMergeIntegrationInfo(tracker), tracker)
    if (integration && ports.store.updateIf(leaderTaskId, expectedLeader, { integration })) ports.pushTask(leaderTaskId)
  }
  return results
}

/** 合入在动到 Git 之前就失败（仓库被占用、施工暂停等）时，来源还没有登记过，在这里补上。 */
async function keepUnmerged(
  ports: AutoMergeHostPorts,
  tracker: RunBaseMergeTracker,
  leaderTaskId: string,
  item: DeliveryToMerge,
  message: string,
  expectedLeader: TaskExpectation
): Promise<boolean> {
  const child = ports.store.get(item.childId)
  const dir = ports.store.get(leaderTaskId)?.workdir
  if (!child || !dir) return false
  // 已换代或归属已转移的来源不归本次运行处置
  const owner = effectiveDelegateOwner(child)
  if ((owner && tracker.runId && owner !== tracker.runId) || (item.expectedChild && !ports.store.matches(child.id, item.expectedChild))) return false
  // 单兵借调没有委派会话，还没轮到合入时目标分支尚未确定
  if (!tracker.baseBranch) {
    const probe = await probeCurrentBranch(dir)
    if (probe.ok && probe.branch && probe.branch !== 'HEAD') tracker.baseBranch = probe.branch
  }
  // 转接交付的工作分支即使已被删除也要留下原因
  const transferredBranch = child.deliveryHandoff ? child.worktree?.branch : undefined
  let kept = false
  for (const branch of childSources(child, leaderTaskId, item.seq)) {
    if (tracker.pendingBranches.has(branch) || tracker.settledBranches.has(branch) || tracker.revokedConfirmations.has(branch)) continue
    const head = await branchHead(dir, `refs/heads/${branch}`)
    if ((!head && branch !== transferredBranch) || isRejectedDelivery(ports.store.get(child.id))) continue
    tracker.deferReasons.set(branch, `${message}（来源 ${branch}）`)
    kept = true
    // 转接交付须重新核对，不进自动重试
    if (child.deliveryHandoff) continue
    tracker.pendingBranches.add(branch)
    if (!tracker.needsReview.has(child.id) && !needsArchivedSnapshot(child, branch)) tracker.retryHeads.set(branch, tracker.deferredHeads.get(branch) ?? head)
  }
  if (kept) ports.note(leaderTaskId, `⚠ ${message}`, expectedLeader)
  return kept
}

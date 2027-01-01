// 单次领队运行内的自动合入状态。
import type { IntegrationInfo, Task, WorkspaceDelivery } from '../shared/types'
import { feedbackDigest, taskReportVersion } from './execution/feedback-journal'
import { isIntegrationBranch } from './git/repo'
import type { TaskExpectation } from './store'

/** 单份交付的自动合入结果（回传领队，也用于时间线与最终汇总）。waiting 表示本次没轮到，尚未尝试 */
export interface ReviewMergeOutcome {
  status: 'merged' | 'already_merged' | 'no_changes' | 'fallback_dirty' | 'fallback_conflict' | 'failed' | 'waiting'
  targetBranch?: string
  fallbackBranch?: string
  sourceBranch?: string
  headSha?: string
  conflictFiles?: string[]
  message: string
}

/** 单次领队 Run 内的自动合入状态追踪器（审核登记、主动合入与收尾共用） */
export class RunBaseMergeTracker {
  readonly taskId: string
  readonly runId: string
  baseBranch = ''
  /** 本次 Run 首次合入前的目标分支 HEAD，用于结束时精确计算 branchDiffSummary */
  runBaseSha = ''
  deliverySha = ''
  /** 已成功合入目标分支（含已是祖先的零改动单）的子单 id */
  readonly mergedChildIds = new Set<string>()
  readonly advancedChildIds = new Set<string>()
  /** 因主工作区脏而降级合入集成分支的子单 id */
  readonly fallbackDirtyChildIds = new Set<string>()
  readonly aggregatedChildIds = new Set<string>()
  /** 连续验证过双亲的本轮集成提交。继承来的旧集成分支不据此发放确认权。 */
  aggregate?: {
    head: string
    members: Map<string, { expected: TaskExpectation; generation: string; review?: Task['deliveryReview'] }>
  }
  readonly needsReview = new Set<string>()
  /** 本次运行审核通过的交付及其版本。结论是否仍有效以子单的 deliveryReview 为准 */
  readonly approved = new Map<string, { seq: number; expected: TaskExpectation }>()
  /** 唯一一次 Git 收尾实际处理过的未决版本。普通送达凭据不改变审核结论。 */
  readonly finalDeliveries = new Map<string, {
    seq: number; expected: TaskExpectation; sources: Record<string, string>
    review?: Task['deliveryReview']
  }>()
  deliveryCheckSent = false
  /** 本次运行自己推进过的目标提交（托管集成树每次合入都会前进），之后的转接交付据此认得新基线 */
  readonly ownTargets = new Set<string>()
  targetHead = ''
  /** 审核或首次尝试时的来源提交，之后只合入这个提交 */
  readonly deferredHeads = new Map<string, string>()
  originalTarget?: string
  /** 尚未合入目标基线的待合并分支（集成分支或冲突保留的子单分支） */
  readonly pendingBranches = new Set<string>()
  /** 本次 Run 已落入目标分支或集成分支的来源，跨轮累计时据此销账 */
  readonly settledBranches = new Set<string>()
  /** 因工作区重叠或冲突暂缓的来源及其审核时的提交，供待合入队列重试 */
  readonly retryHeads = new Map<string, string>()
  /** 本次 Run 里没跑完的合入。同一来源再次合入直接返回上次结果，留给任务结束后的待合入队列重试 */
  readonly incomplete = new Map<string, { sourceSha: string; outcome: ReviewMergeOutcome }>()
  /** 各冲突分支对应的冲突文件清单 */
  readonly conflictByBranch = new Map<string, string[]>()
  /** 各来源没合入的原因（冲突与重叠除外），合入或退回后移除 */
  readonly deferReasons = new Map<string, string>()
  /** 各来源最近一次写进时间线的冲突说明，内容相同不重复写 */
  readonly notedConflicts = new Map<string, string>()
  /** 本次运行核对过的来源，保留原始分支，供收尾按版本跳过重放。 */
  readonly confirmed = new Map<string, {
    childId: string
    childRunId: string
    identity: string
    generations: Readonly<Record<string, string>>
    proof: WorkspaceDelivery
  }>()
  readonly pendingConfirmationVersions = new Map<string, { version: string; binding: string }>()
  /** 结论已撤回，不能再从上次集成记录带回证明或重试资格。 */
  readonly revokedConfirmations = new Map<string, { childId: string; childRunId: string; sourceSha: string }>()
  private tail: Promise<unknown> = Promise.resolve()

  constructor(taskId: string, runId: string) {
    this.taskId = taskId
    this.runId = runId
  }

  /** 串行化同一领队 Run 内的并发合入调用 */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  /** 重新审核、追问或退回时清掉旧结论留下的记录 */
  forget(branch: string): void {
    this.settledBranches.delete(branch)
    this.revokeConfirmation(branch)
    for (const map of [this.deferredHeads, this.retryHeads, this.incomplete]) map.delete(branch)
  }

  revokeConfirmation(branch: string): void {
    this.pendingConfirmationVersions.delete(branch)
    const confirmation = this.confirmed.get(branch)
    if (confirmation) {
      this.confirmed.delete(branch)
      this.revokedConfirmations.set(branch, {
        childId: confirmation.childId, childRunId: confirmation.childRunId, sourceSha: confirmation.proof.sourceSha
      })
      this.retryHeads.delete(branch)
    }
  }

  /** 来源已落入目标分支或集成分支，清掉它的全部暂缓记录 */
  settle(branch: string): void {
    if (branch === `agentdeck/task-${this.taskId}`) this.aggregate = undefined
    this.settledBranches.add(branch)
    this.revokeConfirmation(branch)
    this.pendingBranches.delete(branch)
    for (const map of [this.deferredHeads, this.retryHeads, this.incomplete, this.conflictByBranch, this.deferReasons, this.notedConflicts]) map.delete(branch)
  }
}

export function deliveryConfirmationGeneration(task: Task): string {
  return feedbackDigest([taskReportVersion(task), task.workdir, task.worktree?.generationId, task.worktree?.ownerTaskId,
    task.worktree?.repoDir, task.worktree?.path, task.worktree?.replay?.commitSha,
    task.worktree?.mergedIntoBranch, task.worktree?.mergedAt, task.parentTaskId, task.delegateSourceRunId,
    task.delegateOwnerRunId, task.deliveryHandoff, task.deliveryTransferToTaskId, task.deliveryIntegrationNeedsReview, task.deliveryReview])
}

export function pickRetryHeads(heads: Record<string, string> | undefined, branches: readonly string[]): Pick<IntegrationInfo, 'retryHeads'> {
  const kept = Object.entries(heads ?? {}).filter(([branch]) => branches.includes(branch))
  return kept.length ? { retryHeads: Object.fromEntries(kept) } : {}
}

/** 筛选同目标、同版本且未受排除的 workspaceApplied 证据 */
export function pickWorkspaceApplied(
  applied: IntegrationInfo['workspaceApplied'],
  branches: readonly string[],
  targetBranch: string | undefined,
  retryHeads?: Record<string, string>,
  exclude?: ReadonlySet<string>
): Pick<IntegrationInfo, 'workspaceApplied'> {
  if (!targetBranch || !applied) return {}
  const kept = Object.entries(applied).filter(([branch, p]) => branches.includes(branch) && !exclude?.has(branch) && p?.targetBranch === targetBranch
    && Boolean(p.sourceSha && p.snapshotSha && p.baseSha && p.targetSha) && (!retryHeads?.[branch] || p.sourceSha === retryHeads[branch]))
  return kept.length ? { workspaceApplied: Object.fromEntries(kept) } : {}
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
  const excluded = new Set([...tracker.settledBranches, ...tracker.revokedConfirmations.keys(), ...(previous?.heldBranches ?? []).map(i => i.branch), ...(next?.heldBranches ?? []).map(i => i.branch)])
  for (const record of [previous, next]) {
    for (const [branch, proof] of Object.entries(record?.workspaceApplied ?? {})) {
      if (proof.decision && (proof.decision.leaderTaskId !== tracker.taskId || proof.decision.leaderRunId !== tracker.runId)) excluded.add(branch)
    }
  }
  if (!previous) {
    if (!next?.workspaceApplied) return next
    const { workspaceApplied, ...rest } = next
    return { ...rest, ...(rest.mode === 'dismissed' ? {} : pickWorkspaceApplied(workspaceApplied, rest.pendingBranches ?? [], rest.targetBranch, rest.retryHeads, excluded)) }
  }
  const settled = (branch: string) => tracker.settledBranches.has(branch)
  const current = next?.pendingBranches ?? []
  const rejected = new Set((next?.heldBranches ?? []).map(item => item.branch))
  const carried = (previous.mode === 'dismissed' ? [] : previous.pendingBranches ?? []).filter(branch => branch && !settled(branch) && !rejected.has(branch) && !current.includes(branch))
  const held = new Map([...(previous.heldBranches ?? []), ...(next?.heldBranches ?? [])]
    .filter(item => !settled(item.branch) && !current.includes(item.branch)).map(item => [item.branch, item]))
  const heldKeys = new Set([...excluded, ...held.keys()])
  if (!carried.length) {
    if (!next && previous.mode !== 'dismissed' && previous.pendingBranches?.length) {
      const target = previous.targetBranch ?? (tracker.baseBranch && !isIntegrationBranch(tracker.baseBranch) ? tracker.baseBranch : tracker.originalTarget)
      const { pendingBranches: _p, retryHeads: _r, workspaceApplied: _w, heldBranches: _h, ...clean } = previous
      return { ...clean, ...(target ? { branch: target, targetBranch: target } : {}), mode: tracker.baseBranch && isIntegrationBranch(tracker.baseBranch) ? 'integration_branch' : 'merged_to_base', ...(held.size ? { heldBranches: [...held.values()] } : {}), ...(tracker.runId ? { runId: tracker.runId } : {}) }
    }
    const base = next ?? previous
    const { heldBranches: _held, workspaceApplied: baseApplied, retryHeads: baseRetry, ...rest } = base
    const heads = Object.entries(baseRetry ?? {}).filter(([branch]) => !tracker.confirmed.has(branch)
      && (!tracker.revokedConfirmations.has(branch) || tracker.retryHeads.has(branch)))
    const keptRetry = pickRetryHeads(Object.fromEntries(heads), rest.pendingBranches ?? [])
    const inheritedApplied = previous.mode !== 'dismissed' && previous.targetBranch === rest.targetBranch
      ? Object.fromEntries(Object.entries(previous.workspaceApplied ?? {}).filter(([branch]) => tracker.confirmed.has(branch))) : undefined
    const keptApplied = rest.mode === 'dismissed' ? {} : pickWorkspaceApplied(
      { ...inheritedApplied, ...baseApplied }, rest.pendingBranches ?? [], rest.targetBranch, keptRetry.retryHeads, heldKeys
    )
    return { ...rest, ...keptRetry, ...keptApplied, ...(held.size ? { heldBranches: [...held.values()] } : {}) }
  }
  const base = next ?? previous
  const { heldBranches: _held, retryHeads: _carriedRetry, workspaceApplied: _carriedApplied, ...withoutRetry } = base
  const pendingBranches = [...current, ...carried]
  const unresolved = base.mode === 'fallback_dirty' || base.mode === 'fallback_conflict' || base.mode === 'failed'
  const suffix = `另有 ${carried.length} 个此前的来源待合入`
  const targetBranch = previous.targetBranch ?? base.targetBranch
  // 记录只有一个目标分支，目标不同的新来源不自动重试，避免合错分支
  const sameTarget = !previous.targetBranch || !next?.targetBranch || previous.targetBranch === next.targetBranch
  const previousRetry = Object.fromEntries(Object.entries(previous.mode === 'dismissed' ? {} : previous.retryHeads ?? {})
    .filter(([branch]) => !tracker.confirmed.has(branch) && !tracker.revokedConfirmations.has(branch)))
  const mergedRetry = pickRetryHeads({ ...previousRetry, ...(sameTarget ? next?.retryHeads : {}) }, pendingBranches)
  const pickOwned = (src: IntegrationInfo | undefined, allow: Set<string>) =>
    Object.fromEntries(Object.entries(src?.workspaceApplied ?? {}).filter(([b]) => allow.has(b)))
  const rawApplied = {
    ...(previous.mode !== 'dismissed' && (!previous.targetBranch || previous.targetBranch === targetBranch)
      ? pickOwned(previous, new Set([...carried, ...current.filter(branch => sameTarget && tracker.confirmed.has(branch))])) : {}),
    ...(next && next.mode !== 'dismissed' && sameTarget && next.targetBranch === targetBranch ? pickOwned(next, new Set(current)) : {})
  }
  return {
    ...withoutRetry, branch: unresolved && base.branch ? base.branch : pendingBranches[0], targetBranch,
    mode: unresolved ? base.mode : previous.mode === 'fallback_conflict' || previous.mode === 'failed' ? previous.mode : 'fallback_dirty',
    pendingBranches, ...mergedRetry, ...pickWorkspaceApplied(rawApplied, pendingBranches, targetBranch, mergedRetry.retryHeads, heldKeys),
    ...(held.size ? { heldBranches: [...held.values()] } : {}),
    note: [base.note?.replace(/(?:；|^)另有 \d+ 个此前的来源待合入/g, ''), suffix].filter(Boolean).join('；')
  }
}

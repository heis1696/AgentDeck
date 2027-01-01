import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { IntegrationInfo, Task, WorkspaceDelivery } from '../shared/types'
import { workspaceDelivery } from '../shared/workspace-delivery'
import type {
  ConfirmDeliveryContext, ConfirmDeliveryInput, ConfirmDeliveryResult, LeaderDeliveryProbe
} from './delivery-confirmation'
import { childSources, type DeliveryToMerge } from './delivery-merge'
import { feedbackDigest, taskReportVersion } from './execution/feedback-journal'
import { branchHead, probeCurrentBranch, runGit } from './git'
import { withRepoWriteLock } from './git-ui/lock'
import { deliveryConfirmationGeneration } from './merge-tracker'
import { relayHold } from './relay-gate'

const versionPattern = /^[a-f0-9]{64}$/
const objectIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const denied = (error: string): ConfirmDeliveryResult => ({ ok: false, error })
const changed = () => denied('领队运行、交付授权或 Git 版本已变化，请重新核对')

type AuthorizedSource = LeaderDeliveryProbe & {
  childRunId: string; identity: string; generations: Readonly<Record<string, string>>
  participants?: Record<string, string>
}

export function leaderFor(ctx: ConfirmDeliveryContext, tasks: readonly Task[]) {
  const { ports: { store }, tracker, expectedLeader } = ctx
  const leader = tasks.find(task => task.id === tracker.taskId)
  if (!ctx.isActive() || !leader?.workdir || !tracker.runId || leader.status !== 'running' || leader.runId !== tracker.runId
    || leader.gitOperation || leader.deliveryHandoff || leader.deliveryTransferToTaskId || leader.deliveryIntegrationNeedsReview
    || !store.matches(leader.id, expectedLeader) || relayHold(tasks, leader.id)) return
  return leader
}

export function deliveredToLeader(leader: Task, child: Task, expectedReport: string | undefined, reportVersion: string): boolean {
  if (child.delegateDeliveredAt) return true
  // MCP 审核只能从当前回灌的可审核报告发起。该批次还在执行时，送达戳尚未写入。
  if (expectedReport !== reportVersion || leader.feedbackDelivery?.blocked) return false
  const owner = leader.executionOwner
  const ownerDigest = feedbackDigest([leader.id, leader.runId, owner?.pid, owner?.instance, owner?.token])
  return !!leader.feedbackDelivery?.entries.some(entry => entry.batches.some(batch =>
    (batch.state === 'sending' || batch.state === 'confirmed') && batch.ownerDigest === ownerDigest
    && batch.reportVersions.includes(reportVersion)))
}

/** 下级独立来源必须仍属于已审核子单的子树。 */
function nestedSourceOwners(tasks: readonly Task[], child: Task, branch: string): Task[] | undefined {
  const owners = tasks.filter(t => t.worktree?.branch === branch && t.worktree.ownerTaskId === t.id && t.status === 'done'
    && !t.worktree.mergedIntoBranch && !t.worktree.mergedAt)
  if (owners.length !== 1) return
  const lineage: Task[] = []
  let owner: Task | undefined = owners[0]
  while (owner && owner.id !== child.id) {
    if (lineage.includes(owner) || owner.status !== 'done' || owner.gitOperation || owner.deliveryHandoff
      || owner.deliveryTransferToTaskId || (owner.deliveryReview?.verdict === 'fail' && owner.deliveryReview.childRunId === owner.runId)) return
    lineage.push(owner)
    const parent = tasks.find(t => t.id === owner?.parentTaskId)
    if (!parent?.runId || effectiveDelegateOwner(owner) !== parent.runId) return
    owner = parent
  }
  if (owner?.id === child.id && lineage.length) return lineage
}

/** 只登记实际参与收尾、匹配送达版本且仍待核对的分支。审核来源在收尾落库后会被清掉。 */
export function captureFinalDeliveries(ctx: ConfirmDeliveryContext, items: readonly DeliveryToMerge[]): void {
  const { tracker, ports: { store } } = ctx
  for (const { childId, expectedChild: expected, seq } of items) {
    const child = store.get(childId)
    if (!child || !expected?.runId || !child.delegateDeliveredAt || !store.matches(childId, expected)
      || child.deliveryHandoff || child.deliveryTransferToTaskId || child.deliveryIntegrationNeedsReview
      || child.status !== 'done' || child.parentTaskId !== tracker.taskId || effectiveDelegateOwner(child) !== tracker.runId) continue
    const review = child.deliveryReview
    if (review && (!tracker.approved.has(childId) || review.verdict !== 'pass'
      || review.childRunId !== child.runId || review.reviewerRunId !== tracker.runId)) continue
    const sources: Record<string, string> = {}
    for (const branch of childSources(child, tracker.taskId, seq)) {
      if (!tracker.pendingBranches.has(branch) || tracker.settledBranches.has(branch)) continue
      const sha = review ? review.sources?.[branch] : tracker.retryHeads.get(branch)
      if (sha && (!tracker.deferredHeads.has(branch) || tracker.deferredHeads.get(branch) === sha)) sources[branch] = sha
    }
    if (Object.keys(sources).length) tracker.finalDeliveries.set(childId, { seq, expected, sources, review })
  }
}

function authorizedAggregate(ctx: ConfirmDeliveryContext, tasks: readonly Task[], leader: Task): AuthorizedSource | undefined {
  const { tracker, ports: { store } } = ctx
  const branch = `agentdeck/task-${leader.id}`
  const aggregate = tracker.aggregate
  if (!aggregate || !tracker.pendingBranches.has(branch) || !tracker.baseBranch
    || aggregate.members.size !== tracker.aggregatedChildIds.size || leader.integration?.mode === 'dismissed'
    || leader.integration?.heldBranches?.some(item => item.branch === branch)
    || (leader.integration?.pendingBranches?.length && leader.integration.targetBranch !== tracker.baseBranch)) return
  const generations: Record<string, string> = {}
  const participants: Record<string, string> = {}
  for (const [id, member] of aggregate.members) {
    const child = tasks.find(t => t.id === id)
    if (!child?.runId || !tracker.aggregatedChildIds.has(id) || tracker.needsReview.has(id)
      || child.parentTaskId !== leader.id || effectiveDelegateOwner(child) !== tracker.runId
      || child.status !== 'done' || child.gitOperation || child.deliveryHandoff || child.deliveryIntegrationNeedsReview
      || child.deliveryTransferToTaskId || !store.matches(id, member.expected)
      || !deliveredToLeader(leader, child, member.expected.reportVersionDigest, taskReportVersion(child))) return
    const review = child.deliveryReview
    if (member.review ? review?.verdict !== 'pass' || review.childRunId !== child.runId
      || review.reviewerRunId !== tracker.runId || review.at !== member.review.at : !!review) return
    const generation = deliveryConfirmationGeneration(review && !review.sources ? { ...child, deliveryReview: member.review } : child)
    if (generation !== member.generation) return
    generations[id] = generation
    participants[id] = child.runId
  }
  const [childTaskId] = Object.keys(participants)
  if (!childTaskId) return
  return { root: leader.workdir, tasks, leaderTaskId: leader.id, leaderRunId: tracker.runId, childTaskId,
    childRunId: participants[childTaskId], branch, sourceSha: aggregate.head, targetBranch: tracker.baseBranch,
    generations, participants, identity: feedbackDigest([aggregate.head, generations]) }
}

export function authorizedSources(ctx: ConfirmDeliveryContext, tasks: readonly Task[], leader: Task, onlyBranch?: string): AuthorizedSource[] {
  const { ports: { store }, tracker } = ctx
  const sources: AuthorizedSource[] = []
  if (!onlyBranch || onlyBranch === `agentdeck/task-${leader.id}`) {
    const aggregate = authorizedAggregate(ctx, tasks, leader)
    if (aggregate) sources.push(aggregate)
  }
  for (const childId of new Set([...tracker.approved.keys(), ...tracker.finalDeliveries.keys()])) {
    const final = tracker.finalDeliveries.get(childId)
    const approval = tracker.approved.get(childId) ?? final
    if (!approval) continue
    const child = tasks.find(task => task.id === childId)
    const review = child?.deliveryReview
    if (!child?.runId || child.parentTaskId !== leader.id || child.status !== 'done' || approval.expected.runId !== child.runId
      || effectiveDelegateOwner(child) !== tracker.runId || (child.delegateSourceRunId && child.delegateSourceRunId !== tracker.runId)
      || child.gitOperation || child.deliveryHandoff || child.deliveryTransferToTaskId || child.deliveryIntegrationNeedsReview
      || child.worktree?.mergedIntoBranch || child.worktree?.mergedAt || tracker.mergedChildIds.has(child.id)
      || tracker.needsReview.has(child.id) || !store.matches(child.id, approval.expected)) continue
    if (review) {
      if (review.verdict !== 'pass' || review.childRunId !== child.runId || review.reviewerRunId !== tracker.runId
        || !tracker.approved.has(childId) || (final && final.review?.at !== review.at)) continue
    } else if (!final || final.review || tracker.approved.has(childId)) continue
    const reportVersion = taskReportVersion(child)
    if (!deliveredToLeader(leader, child, approval.expected.reportVersionDigest, reportVersion)) continue
    const integration = leader.integration
    const owned = childSources(child, leader.id, approval.seq)
    for (const [branch, sourceSha] of Object.entries(review?.sources ?? final?.sources ?? {})) {
      const heads = [tracker.deferredHeads.get(branch), tracker.retryHeads.get(branch)]
      const targetBranch = review?.targetBranch || final?.review?.targetBranch
        || (tracker.pendingBranches.has(branch) && (heads.includes(sourceSha) || final?.sources[branch] === sourceSha) ? tracker.baseBranch : '')
      if (!targetBranch || (tracker.baseBranch && tracker.baseBranch !== targetBranch)
        || (integration?.targetBranch && integration.targetBranch !== targetBranch && integration.pendingBranches?.length)) continue
      if ((onlyBranch !== undefined && branch !== onlyBranch) || !owned.includes(branch) || branch === targetBranch
        || !branch.startsWith('agentdeck/') || !objectIdPattern.test(sourceSha)
        || tracker.settledBranches.has(branch) || integration?.heldBranches?.some(item => item.branch === branch)
        || (integration?.mode === 'dismissed' && integration.pendingBranches?.includes(branch))
        || (child.worktree?.branch === branch && child.worktree.ownerTaskId !== child.id)) continue
      // 冲突后的 pendingBranches 只是恢复清单。它不能替代当前审核和版本绑定。
      if (heads.some(head => head !== undefined && head !== sourceSha)) continue
      const direct = branch === owned[0] || branch === `agentdeck/task-${child.id}`
      const lineage = direct ? [] : nestedSourceOwners(tasks, child, branch)
      if (!lineage) continue
      const original = final?.review && !review?.sources ? { ...child, deliveryReview: final.review } : child
      const generations = Object.fromEntries([original, ...lineage].map(task => [task.id, deliveryConfirmationGeneration(task)]))
      sources.push({ root: leader.workdir, tasks, leaderTaskId: leader.id, leaderRunId: tracker.runId, childTaskId: child.id,
        childRunId: child.runId, branch, sourceSha, targetBranch, generations, identity: feedbackDigest([approval, generations]) })
    }
  }
  return sources
}

async function readTarget(source: AuthorizedSource): Promise<string> {
  const { root, branch, sourceSha, targetBranch } = source
  const [checkout, head, ref] = await Promise.all([
    probeCurrentBranch(root), branchHead(root, 'HEAD'), branchHead(root, `refs/heads/${branch}`)
  ])
  return checkout.ok && checkout.branch === targetBranch && ref === sourceSha && objectIdPattern.test(head) ? head : ''
}

function sameProof(a: WorkspaceDelivery | undefined, b: WorkspaceDelivery): boolean {
  return a?.sourceSha === b.sourceSha && a.snapshotSha === b.snapshotSha && a.baseSha === b.baseSha
    && a.targetBranch === b.targetBranch && a.targetSha === b.targetSha && a.decision?.version === b.decision?.version
}

function writeConfirmation(ctx: ConfirmDeliveryContext, leader: Task, source: AuthorizedSource, proof?: WorkspaceDelivery): boolean {
  const { ports: { store }, tracker } = ctx
  const { branch, targetBranch } = source
  const previous = leader.integration
  const applied = { ...previous?.workspaceApplied }
  const retryHeads = { ...previous?.retryHeads }
  delete retryHeads[branch]
  if (proof) applied[branch] = proof
  else delete applied[branch]
  const { workspaceApplied: _applied, retryHeads: _retry, ...rest } = previous ?? {}
  const integration: IntegrationInfo = {
    ...rest,
    branch: rest.branch && rest.pendingBranches?.includes(rest.branch) ? rest.branch : branch,
    targetBranch, runId: tracker.runId,
    mode: rest.mode === 'fallback_dirty' || rest.mode === 'fallback_conflict' ? rest.mode : 'failed',
    pendingBranches: [...new Set([...(rest.pendingBranches ?? []), branch])],
    ...(Object.keys(retryHeads).length ? { retryHeads } : {}),
    ...(Object.keys(applied).length ? { workspaceApplied: applied } : {})
  }
  // readDocument 在 store 事务内从同一个已提交快照读取。写前再复核授权和当前记录。
  return store.transaction(tx => {
    const all = tx.list()
    const current = leaderFor(ctx, all)
    const currentSources = current ? authorizedSources(ctx, all, current, branch) : []
    if (current?.workdir !== leader.workdir || current.workVersion !== leader.workVersion
      || feedbackDigest([current.integration]) !== feedbackDigest([previous])
      || currentSources.length !== 1 || currentSources[0].identity !== source.identity
      || currentSources[0].targetBranch !== targetBranch || currentSources[0].sourceSha !== source.sourceSha) return false
    return !!tx.update(leader.id, { integration }, { ...ctx.expectedLeader, status: 'running', runId: tracker.runId,
      workdir: leader.workdir, workVersion: leader.workVersion, gitOperationToken: undefined, deliveryTransferToTaskId: undefined })
  })
}

function alreadyConfirmed(ctx: ConfirmDeliveryContext, leader: Task, source: AuthorizedSource): boolean {
  const confirmed = ctx.tracker.confirmed.get(source.branch)
  return confirmed?.childId === source.childTaskId && confirmed.childRunId === source.childRunId
    && confirmed.identity === source.identity
    && confirmed.proof.sourceSha === source.sourceSha && confirmed.proof.targetBranch === source.targetBranch
    && sameProof(workspaceDelivery(leader.integration, source.branch), confirmed.proof)
}

export async function confirmLocked(
  ctx: ConfirmDeliveryContext, input: ConfirmDeliveryInput, lockedDir: string, reason: string, skipConfirmed: boolean
): Promise<ConfirmDeliveryResult | undefined> {
  const { tracker, ports: { store, pushTask, note } } = ctx
  const { branch, disposition } = input
  const tasks = store.list()
  const leader = leaderFor(ctx, tasks)
  if (!leader || leader.workdir !== lockedDir) return changed()
  const sources = authorizedSources(ctx, tasks, leader, branch)
  if (sources.length !== 1) return skipConfirmed ? undefined : denied('该来源没有本次领队运行中唯一有效的交付审核授权')
  const source = sources[0]
  if (skipConfirmed && alreadyConfirmed(ctx, leader, source)) return
  const root = await runGit(lockedDir, ['rev-parse', '--show-toplevel'], 15_000)
  const rootDir = root.stdout.replace(/\r?\n$/, '')
  if (!root.ok || !rootDir) return denied('无法定位领队所在的 Git 工作区')
  const targetSha = await readTarget(source)
  if (!targetSha) return changed()
  const currentTasks = store.list()
  const currentLeader = leaderFor(ctx, currentTasks)
  const currentSources = currentLeader ? authorizedSources(ctx, currentTasks, currentLeader, branch) : []
  if (currentLeader?.workdir !== lockedDir || currentLeader.workVersion !== leader.workVersion
    || currentSources.length !== 1 || currentSources[0].identity !== source.identity || currentSources[0].targetBranch !== source.targetBranch) return changed()
  const measured = await ctx.inspect({
    root: rootDir, tasks: currentTasks, leaderTaskId: source.leaderTaskId, leaderRunId: source.leaderRunId,
    childTaskId: source.childTaskId, branch, sourceSha: source.sourceSha, targetBranch: source.targetBranch
  })
  const { sourceSha, snapshotSha, baseSha, targetBranch, targetSha: measuredHead } = measured.proof
  if (sourceSha !== source.sourceSha || targetBranch !== source.targetBranch || measuredHead !== targetSha
    || !objectIdPattern.test(snapshotSha) || !objectIdPattern.test(baseSha)
    || await readTarget(source) !== targetSha) return changed()
  const liveTasks = store.list()
  const liveLeader = leaderFor(ctx, liveTasks)
  const liveSources = liveLeader ? authorizedSources(ctx, liveTasks, liveLeader, branch) : []
  if (!liveLeader || liveLeader.workdir !== lockedDir || liveLeader.workVersion !== leader.workVersion
    || liveSources.length !== 1 || liveSources[0].identity !== source.identity || liveSources[0].targetBranch !== targetBranch) return changed()

  const previous = workspaceDelivery(liveLeader.integration, branch)
  // 只接受注入探测的实测字段。人工决定只能由本入口生成。
  const proof: WorkspaceDelivery = { sourceSha, snapshotSha, baseSha, targetBranch, targetSha }
  // applied 允许核对后修改工作区，但不能沿用别的子单、来源快照或目标提交的版本。
  const binding = feedbackDigest([source.leaderTaskId, source.leaderRunId, source.childTaskId, source.childRunId,
    source.identity, lockedDir, leader.workVersion, branch, sourceSha, snapshotSha, baseSha, targetBranch, targetSha])
  const issued = tracker.pendingConfirmationVersions.get(branch)
  if (input.version !== undefined && (issued?.version !== input.version || issued.binding !== binding)) return changed()
  let status: 'applied' | 'landed' | 'resolved' | 'superseded'
  if (measured.status === 'pending') {
    if (!measured.workspaceDigest) return denied('探测未返回可复核的工作区摘要')
    const paths = [...new Set(measured.paths)].sort()
    const version = feedbackDigest([binding, measured.workspaceDigest, paths])
    const decision = previous?.decision
    if (disposition === 'applied') {
      if (decision?.version === version && previous && sameProof(previous, { ...proof, decision })) {
        return { ok: true, branch, status: decision.kind }
      }
      if (previous?.sourceSha === sourceSha && previous.targetBranch === targetBranch) {
        if (!writeConfirmation(ctx, liveLeader, source)) return changed()
        tracker.revokeConfirmation(branch)
        tracker.revokedConfirmations.set(branch, { childId: source.childTaskId, childRunId: source.childRunId, sourceSha })
        tracker.retryHeads.delete(branch)
        pushTask(leader.id)
      }
      tracker.pendingConfirmationVersions.set(branch, { version, binding })
      return { ok: true, branch, status: 'pending', version, paths }
    }
    if (input.version !== version) {
      return denied('交付核对版本已变化，请重新检查后再记录人工决定')
    }
    if (decision?.version === version) {
      return decision.kind === disposition && decision.reason === reason
        ? { ok: true, branch, status: disposition }
        : denied('该版本已记录人工决定')
    }
    status = disposition
    proof.decision = { kind: disposition, reason, at: Date.now(),
      ...(source.participants ? { participants: source.participants } : {}),
      leaderTaskId: leader.id, leaderRunId: tracker.runId, childTaskId: source.childTaskId, childRunId: source.childRunId,
      version, workspaceDigest: measured.workspaceDigest }
  } else {
    if (disposition !== 'applied') return denied('交付实测结果已变化，请重新核对')
    status = measured.status
  }

  const unchanged = sameProof(previous, proof) && !liveLeader.integration?.retryHeads?.[branch]
  if (!unchanged && !writeConfirmation(ctx, liveLeader, source, proof)) return changed()
  tracker.pendingBranches.add(branch)
  tracker.retryHeads.delete(branch)
  tracker.incomplete.delete(branch)
  tracker.conflictByBranch.delete(branch)
  tracker.deferReasons.delete(branch)
  tracker.notedConflicts.delete(branch)
  tracker.revokedConfirmations.delete(branch)
  tracker.confirmed.set(branch, { childId: source.childTaskId, childRunId: source.childRunId,
    identity: source.identity, generations: source.generations, proof })
  if (!proof.decision) tracker.pendingConfirmationVersions.delete(branch)
  if (!unchanged) {
    if (proof.decision) note(leader.id, `交付 ${branch}（子单 ${source.childTaskId} / ${source.childRunId}）人工${status === 'resolved' ? '解决' : '替代'}，核对版本 ${proof.decision.version}。理由：${reason}`,
      { ...ctx.expectedLeader, status: 'running', runId: tracker.runId, gitOperationToken: undefined })
    pushTask(leader.id)
  }
  return { ok: true, branch, status }
}

async function runConfirmation(
  ctx: ConfirmDeliveryContext, input: ConfirmDeliveryInput, skipConfirmed: boolean
): Promise<ConfirmDeliveryResult | undefined> {
  if (typeof input.branch !== 'string' || !input.branch.startsWith('agentdeck/')) return denied('缺少有效的交付来源分支')
  if (!['applied', 'resolved', 'superseded'].includes(input.disposition)) return denied('未知的交付处置方式')
  const reason = input.disposition === 'applied' || typeof input.reason !== 'string' ? '' : input.reason.trim()
  if (input.disposition !== 'applied' && (!versionPattern.test(input.version) || !reason || reason.length > 1000)) {
    return denied('人工处置须提供核对版本和 1 至 1000 字符的理由')
  }
  try {
    return await ctx.tracker.enqueue(async () => {
      const leader = leaderFor(ctx, ctx.ports.store.list())
      if (!leader) return changed()
      return withRepoWriteLock(leader.workdir, () => confirmLocked(ctx, input, leader.workdir, reason, skipConfirmed))
    })
  } catch (error) {
    return denied(error instanceof Error ? error.message : String(error))
  }
}

export async function confirmDelivery(ctx: ConfirmDeliveryContext, input: ConfirmDeliveryInput): Promise<ConfirmDeliveryResult> {
  return await runConfirmation(ctx, input, false) ?? changed()
}

export async function reconcileLeaderDeliveries(ctx: ConfirmDeliveryContext, closing = false): Promise<ConfirmDeliveryResult[]> {
  const tasks = ctx.ports.store.list()
  const leader = leaderFor(ctx, tasks)
  if (!leader) return []
  const results: ConfirmDeliveryResult[] = []
  const sources = authorizedSources(ctx, tasks, leader)
  const branches = new Set(sources.filter(source => closing
    ? ctx.tracker.pendingBranches.has(source.branch)
    : !alreadyConfirmed(ctx, leader, source)).map(source => source.branch))
  for (const branch of branches) {
    if (!ctx.isActive()) break
    const result = await runConfirmation(ctx, { branch, disposition: 'applied' }, !closing)
    if (result) results.push(result)
  }
  return results
}

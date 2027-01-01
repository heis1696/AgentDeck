import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { TeamCollab, TeamCollabProgress, TeamCollabReview } from '../../shared/team-collab'
import type { Task, WorktreeInfo } from '../../shared/types'
import { findOutOfScopePaths, normalizeWriteScopeEntry } from '../../shared/write-scope'
import { decideChildReview, type ChildReviewInput, type ChildReviewPorts } from '../child-review'
import { taskReportVersion } from '../execution/feedback-journal'
import { diffNameOnlyBetween, isBranchAncestor, sameWorktreePath, verifyManagedIntegrationWorktreeSync } from '../git'
import { withRepoWriteLock } from '../git-ui/lock'
import { sameExecutionOwner, type TaskExpectation, type TaskStore, type TaskTransaction } from '../store'
import { sameTeamCollabRef, validateTrustedChildTeamCollabRef } from './dispatch'
import { checkedPaths, cleanManagedHead } from './evidence'
import { currentReview, integrationPolicy, unresolvedChildren } from './policy'

export interface TeamCollabActor {
  taskId: string
  runId: string
  expected: TaskExpectation
  isActive: () => boolean
}

export interface TeamCollabDeliveryPorts {
  store: TaskStore
  pushTask: (taskId: string) => void
}

type TaskReader = Pick<TaskTransaction, 'get' | 'list'>

export interface TeamCollabDelivery {
  root: Task
  parent: Task
  child: Task
  state: TeamCollab
  group?: TeamCollabProgress
  planScope: string[]
  childScope: string[]
  replayBaseSha: string
  source: WorktreeInfo
  target: WorktreeInfo
  rootTree: WorktreeInfo
  review?: TeamCollabReview
}

export function requiresTeamCollabReview(parent?: Task, child?: Task): boolean {
  return [parent, child].some(task => task && integrationPolicy(task) !== 'ordinary-branch')
}

export function readTeamCollabDelivery(
  reader: TaskReader, actor: TeamCollabActor, childId: string, verdict: 'pass' | 'fail', operationToken?: string
): TeamCollabDelivery {
  const parent = reader.get(actor.taskId)
  const child = reader.get(childId)
  if (!parent || parent.runId !== actor.runId || parent.status !== 'running'
    || !sameExecutionOwner(parent.executionOwner, actor.expected.executionOwner)
    || !child || child.parentTaskId !== parent.id || child.status !== 'done' || !child.runId
    || effectiveDelegateOwner(child) !== actor.runId || child.deliveryHandoff || child.deliveryTransferToTaskId
    || parent.gitOperation?.token !== operationToken || child.gitOperation?.token !== operationToken) {
    throw new Error('当前运行只能处置归属自身的已完成直属子单')
  }
  const ref = child.teamCollabRef
  const root = ref && reader.get(ref.rootTaskId)
  const state = root?.teamCollab
  if (!ref || !root || !state?.plan || !state.baseline || root.status !== 'running' || !root.runId || child.teamCollab
    || ref.planVersion !== state.planVersion || (parent.id !== root.id &&
      (parent.parentTaskId !== root.id || effectiveDelegateOwner(parent) !== root.runId || parent.deliveryHandoff))) {
    throw new Error('子单或队长不属于当前根任务、计划版本或运行')
  }
  const trusted = validateTrustedChildTeamCollabRef({
    parent, childAgentId: child.agentId, teamCollabRef: ref,
    isExemptInternal: !!child.officeAgentId || !!child.meetingId, isInvestigation: !!child.investigation,
    isConsult: !!child.consult, isCouncil: !!child.council, isBorrow: !!child.borrow,
    getTask: id => reader.get(id)
  })
  if (!trusted.ok) throw new Error(trusted.reason)
  if (!trusted.ref?.writeScope?.length) throw new Error('子单没有登记本次派单的写入范围')

  const groupId = trusted.ref.groupId
  const group = state.groups.find(item => item.groupId === groupId)
  const definition = state.plan.groups.find(item => item.captainId === groupId)
  const captain = trusted.ref.role === 'captain' ? child : parent.id !== root.id ? parent : undefined
  if (captain && (!group || !definition || (group.taskId && group.taskId !== captain.id)
    || (group.runId && group.runId !== captain.runId))) throw new Error('队长和分组进度不属于同一个当前运行')
  if (verdict === 'pass' && (group?.status === 'blocked'
    || (trusted.ref.role === 'captain' && unresolvedChildren(state, child, reader.list()).length))) {
    throw new Error('分组已阻塞或队长仍有未解决的队员交付')
  }
  const source = child.worktree
  const target = parent.worktree
  const rootTree = root.worktree
  if (!source || !target || !rootTree || rootTree.branch !== `agentdeck/task-${root.id}`
    || !sameWorktreePath(state.baseline.repoDir, source.repoDir) || !sameWorktreePath(source.repoDir, target.repoDir)
    || !sameWorktreePath(source.repoDir, rootTree.repoDir) || sameWorktreePath(source.path, target.path)
    || source.branch === target.branch || !ownsTree(child, source) || !ownsTree(parent, target)
    || (parent.id !== root.id && !ownsTree(root, rootTree))) {
    throw new Error('联合攻坚工作树的仓库、归属、代际或检出分支已变化')
  }
  return { root, parent, child, state, group, source, target, rootTree,
    planScope: definition?.writeScope ?? state.plan.coordinatorScope,
    childScope: trusted.ref.writeScope, replayBaseSha: state.baseline.replayBaseSha,
    review: currentReview(state, parent, child) }
}

function ownsTree(task: Task, tree: WorktreeInfo): boolean {
  return tree.ownerTaskId === task.id && sameWorktreePath(tree.path, task.workdir) && verifyManagedIntegrationWorktreeSync(tree)
}

function sameTree(a: WorktreeInfo, b: WorktreeInfo): boolean {
  return a.ownerTaskId === b.ownerTaskId && a.generationId === b.generationId && a.branch === b.branch && a.baseSha === b.baseSha
    && sameWorktreePath(a.repoDir, b.repoDir) && sameWorktreePath(a.path, b.path)
}

export function sameReview(a?: TeamCollabReview, b?: TeamCollabReview): boolean {
  if (!a || !b) return a === b
  return a.parentTaskId === b.parentTaskId && a.parentRunId === b.parentRunId
    && a.childTaskId === b.childTaskId && a.childRunId === b.childRunId && a.planVersion === b.planVersion
    && a.baseSha === b.baseSha && a.sourceSha === b.sourceSha && a.verdict === b.verdict && a.integratedSha === b.integratedSha
}

export function sameTeamCollabDelivery(a: TeamCollabDelivery, b: TeamCollabDelivery): boolean {
  return a.root.id === b.root.id && a.root.runId === b.root.runId && a.state.planVersion === b.state.planVersion
    && sameExecutionOwner(a.root.executionOwner, b.root.executionOwner)
    && a.replayBaseSha === b.replayBaseSha
    && taskReportVersion(a.child) === taskReportVersion(b.child)
    && sameTeamCollabRef(a.child.teamCollabRef, b.child.teamCollabRef)
    && sameTree(a.source, b.source) && sameTree(a.target, b.target) && sameTree(a.rootTree, b.rootTree)
    && a.planScope.length === b.planScope.length && a.planScope.every((path, i) => path === b.planScope[i])
}

async function checkTeamCollabPaths(delivery: TeamCollabDelivery, base: string, head: string): Promise<string[]> {
  const paths = await checkedPaths(delivery.source.repoDir, base, head, delivery.planScope)
  const outside = findOutOfScopePaths(paths, delivery.childScope)
  if (outside.length) throw new Error(`交付越过子单写入范围：${outside.slice(0, 5).join('、')}`)
  return paths
}

/** Git can route a source edit to a different target path through rename detection. */
export async function checkTeamCollabMergedTree(delivery: TeamCollabDelivery, targetSha: string, mergedTree: string) {
  const result = await diffNameOnlyBetween(delivery.target.path, targetSha, mergedTree)
  if (!result.ok) throw new Error(`无法核对实际合入路径：${result.reason}`)
  for (const path of result.paths) {
    const parsed = normalizeWriteScopeEntry(path)
    if (!parsed.ok || parsed.entry.path !== path) throw new Error(`无法安全核对合入路径：${path}`)
  }
  const outside = new Set([...findOutOfScopePaths(result.paths, delivery.planScope), ...findOutOfScopePaths(result.paths, delivery.childScope)])
  if (outside.size) throw new Error(`合入结果越界：${[...outside].slice(0, 5).join('、')}`)
}

export async function checkTeamCollabSource(delivery: TeamCollabDelivery, sourceSha: string, verdict: 'pass' | 'fail') {
  const base = delivery.source.baseSha
  const replayBase = delivery.replayBaseSha
  const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
  if (!oid.test(base) || !oid.test(replayBase) || !await isBranchAncestor(delivery.source.path, replayBase, base)) {
    throw new Error('交付基线不属于联合攻坚根基线')
  }
  if (verdict === 'pass') return checkTeamCollabPaths(delivery, base, sourceSha)
  if (!await isBranchAncestor(delivery.source.path, base, sourceSha)) throw new Error('交付提交不属于登记基线')
  return []
}

function sameProjection(a?: Task['deliveryReview'], b?: Task['deliveryReview']): boolean {
  return a?.at === b?.at && a?.verdict === b?.verdict && a?.childRunId === b?.childRunId && a?.reviewerRunId === b?.reviewerRunId
}

export function reviewProjectionMatches(child: Task, review: TeamCollabReview): boolean {
  const projection = child.deliveryReview
  return !!projection && projection.verdict === review.verdict && projection.childRunId === review.childRunId
    && projection.reviewerRunId === review.parentRunId
}

export async function submitTeamCollabReview(
  ports: TeamCollabDeliveryPorts, actor: TeamCollabActor, childPorts: ChildReviewPorts, input: ChildReviewInput
) {
  const { store, pushTask } = ports
  const { childId, seq, verdict } = input
  try {
    const before = readTeamCollabDelivery(store, actor, childId, verdict)
    return await withRepoWriteLock(before.target.path, async () => {
      const assertCurrent = (reader: TaskReader) => {
        const live = readTeamCollabDelivery(reader, actor, childId, verdict)
        if (!sameTeamCollabDelivery(before, live) || !sameReview(before.review, live.review)
          || !sameProjection(before.child.deliveryReview, live.child.deliveryReview)
          || live.state.intents.some(intent => intent.sourceTaskId === childId)) {
          throw new Error('审核期间交付版本或已记账的结论发生变化')
        }
        return live
      }
      if (!actor.isActive()) throw new Error('当前运行已失效')
      const initial = assertCurrent(store)
      const baseSha = initial.source.baseSha
      const sourceSha = await cleanManagedHead(initial.child)
      await checkTeamCollabSource(initial, sourceSha, verdict)
      if (initial.review?.integratedSha && (verdict !== 'pass' || initial.review.sourceSha !== sourceSha || initial.review.baseSha !== baseSha)) {
        throw new Error('已合入的交付不可改判或替换来源')
      }
      if (sourceSha !== await cleanManagedHead(initial.child) || !actor.isActive()) throw new Error('审核期间来源提交或运行发生变化')

      let changed = false
      const decided = decideChildReview(childPorts, input, (_child, expected) => store.transaction(tx => {
        const live = assertCurrent(tx)
        const review: TeamCollabReview = {
          parentTaskId: live.parent.id, parentRunId: actor.runId, childTaskId: childId, childRunId: live.child.runId!,
          planVersion: live.state.planVersion, baseSha, sourceSha, verdict,
          ...(live.review?.integratedSha ? { integratedSha: live.review.integratedSha } : {})
        }
        if (sameReview(live.review, review) && reviewProjectionMatches(live.child, review)) return 'unchanged'
        if (!tx.update(childId, {
          deliveryReview: { verdict, childRunId: review.childRunId, reviewerRunId: actor.runId, at: Date.now() }
        }, expected)) return 'stale'
        tx.update(live.root.id, { teamCollab: { ...live.state,
          reviews: [...live.state.reviews.filter(item => !sameReview(item, live.review)), review]
        } })
        changed = true
        return 'written'
      }))
      if (!decided.ok) return decided
      if (changed) {
        pushTask(initial.root.id)
        pushTask(childId)
      }
      return { ...decided, pendingMerge: verdict === 'pass' && !initial.review?.integratedSha }
    })
  } catch (error) {
    return { ok: false as const, error: `子单 #${seq} 无法审核：${error instanceof Error ? error.message : String(error)}` }
  }
}

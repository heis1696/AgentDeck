import type { TeamCollabIntent } from '../../shared/team-collab'
import type { Task } from '../../shared/types'
import { findOutOfScopePaths, normalizeWriteScopeEntry } from '../../shared/write-scope'
import { commitAllDetailed, verifyManagedIntegrationWorktreeSync, sameWorktreePath } from '../git'
import type { AutoMergeHostPorts } from '../auto-merge'
import { branchHead, isBranchAncestor, isIntegrationBranch, mergeBranchIntoWorkdir, mergeIntoManagedWorktree, runGit } from '../git'
import { readOnlyGitEnv } from '../git/exec'
import { withWorktreePathLock } from '../git/locks'
import { planGitOpTimeout } from '../git/scale'
import { withRepoWriteLock } from '../git-ui/lock'
import type { ReviewMergeOutcome } from '../merge-tracker'
import type { TaskStore } from '../store'
import { checkedPaths, cleanManagedHead } from './evidence'
import { currentReview, integrationPolicy } from './policy'
import {
  checkTeamCollabMergedTree, checkTeamCollabSource, readTeamCollabDelivery, reviewProjectionMatches,
  sameReview, sameTeamCollabDelivery,
  type TeamCollabActor, type TeamCollabDelivery
} from './review'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sameIntent(a: TeamCollabIntent, b: TeamCollabIntent): boolean {
  return a.kind === b.kind && a.planVersion === b.planVersion && a.ownerTaskId === b.ownerTaskId
    && a.ownerRunId === b.ownerRunId && a.sourceTaskId === b.sourceTaskId && a.sourceSha === b.sourceSha
    && a.targetSha === b.targetSha && a.baseSha === b.baseSha
}

async function previewMergeTree(delivery: TeamCollabDelivery, intent: TeamCollabIntent, rootMerge: boolean): Promise<string> {
  const dir = delivery.target.path
  const { baseSha, sourceSha, targetSha } = intent
  if (await isBranchAncestor(dir, sourceSha, targetSha)) return branchHead(dir, `${targetSha}^{tree}`)
  const timeout = await planGitOpTimeout(dir, 'merge')
  const preview = await runGit(dir, ['merge-tree', '--write-tree', '--name-only', '-z',
    ...(rootMerge ? [] : [`--merge-base=${baseSha}`]), targetSha, sourceSha], timeout, readOnlyGitEnv())
  const [tree] = preview.stdout.split('\0', 1)
  if ((!preview.ok && preview.code !== 1) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tree)) {
    throw new Error(`无法预先核对实际合入路径：${preview.stderr.trim().slice(0, 300) || `Git 退出码 ${preview.code}`}`)
  }
  return tree
}

function approvedChildren(store: TaskStore, actor: TeamCollabActor): Task[] {
  const parent = store.get(actor.taskId)
  const state = parent?.teamCollab ?? (parent?.teamCollabRef && store.get(parent.teamCollabRef.rootTaskId)?.teamCollab)
  if (!parent || !state) return []
  return store.list().filter(child => {
    const review = currentReview(state, parent, child)
    return child.status === 'done' && review?.verdict === 'pass' && !review.integratedSha && reviewProjectionMatches(child, review)
  }).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

async function integrateOne(
  ports: AutoMergeHostPorts, actor: TeamCollabActor, childId: string
): Promise<ReviewMergeOutcome> {
  const { store, pushTask } = ports
  const before = readTeamCollabDelivery(store, actor, childId, 'pass')
  const review = before.review
  if (review?.verdict !== 'pass' || !reviewProjectionMatches(before.child, review)) throw new Error('子单缺少当前有效的通过审核')
  const branches = { sourceBranch: before.source.branch, targetBranch: before.target.branch }
  if (review.integratedSha) return { ...branches, status: 'already_merged', headSha: review.integratedSha, message: '交付已记账' }
  if (!isIntegrationBranch(before.target.branch)) throw new Error('队长工作树尚未登记为 agentdeck/task-* 托管集成分支')
  const operation = store.claimGitOperation([
    { id: before.parent.id, expected: actor.expected },
    { id: childId, expected: { status: 'done', runId: review.childRunId, delegateOwnerRunId: actor.runId, workdir: before.child.workdir } }
  ])
  if (!operation) throw new Error('交付或目标正在处理其他 Git 操作，或运行已变化')

  let intent: TeamCollabIntent | undefined
  let startedGit = false
  const rootId = before.root.id
  const assertCurrent = (reader: Pick<TaskStore, 'get' | 'list'>, verdict: 'pass' | 'fail' = 'pass') => {
    const live = readTeamCollabDelivery(reader, actor, childId, verdict, operation.token)
    if (!sameTeamCollabDelivery(before, live) || !sameReview(review, live.review) || !reviewProjectionMatches(live.child, review)) {
      throw new Error('合入期间审核、来源身份或计划发生变化')
    }
    return live
  }
  const settleFailure = (detail: string, uncertain: boolean, blocked: boolean) => {
    const pending = intent
    if (!pending) return
    store.transaction(tx => {
      const state = tx.get(rootId)?.teamCollab
      if (!state?.intents.some(item => sameIntent(item, pending))) return
      const groups = blocked ? assertCurrent(tx, 'fail').group : undefined
      tx.update(rootId, { teamCollab: uncertain
        ? { ...state, status: 'needs_check', verification: undefined, detail }
        : { ...state, intents: state.intents.filter(item => !sameIntent(item, pending)),
            ...(groups ? { groups: state.groups.map(group => group.groupId === groups.groupId
              ? { ...group, status: 'blocked' as const, blocker: detail } : group) } : {}) } })
    })
    intent = undefined
    pushTask(rootId)
  }
  const rootMerge = before.parent.id === rootId
  try {
    if (!actor.isActive()) throw new Error('当前运行已失效')
    const current = assertCurrent(store)
    const sourceSha = await cleanManagedHead(current.child)
    if (sourceSha !== review.sourceSha || current.source.baseSha !== review.baseSha) throw new Error('交付来源 SHA 或基线已变化，请重新审核')
    const paths = await checkTeamCollabSource(current, sourceSha, 'pass')
    const targetSha = await cleanManagedHead(current.parent)
    if (rootMerge && !await isBranchAncestor(current.target.path, review.baseSha, targetSha)) {
      throw new Error('源基线尚未进入根集成树，合并会带入未经审核的基线改动')
    }

    const pending: TeamCollabIntent = {
      kind: 'integrate', planVersion: review.planVersion, ownerTaskId: actor.taskId, ownerRunId: actor.runId,
      sourceTaskId: childId, sourceSha, targetSha, baseSha: review.baseSha
    }
    if (!actor.isActive()) throw new Error('当前运行已失效')
    store.transaction(tx => {
      const live = assertCurrent(tx)
      if (live.state.intents.some(item => item.ownerTaskId === actor.taskId || item.sourceTaskId === childId)) {
        throw new Error('该交付或目标有未核对的合入意图')
      }
      tx.update(rootId, { teamCollab: { ...live.state, intents: [...live.state.intents, pending] } })
    })
    intent = pending
    pushTask(rootId)
    const mergedTree = await previewMergeTree(current, pending, rootMerge)
    await checkTeamCollabMergedTree(current, targetSha, mergedTree)

    const checkBeforeGit = async () => {
      const [source, target] = await Promise.all([cleanManagedHead(current.child), cleanManagedHead(current.parent)])
      if (source !== sourceSha || target !== targetSha || !actor.isActive()) throw new Error('开始写入前来源、目标或运行已变化')
      ports.recordIntegrationBarrier?.({ leaderTaskId: actor.taskId, child: current.child, childRunId: review.childRunId })
      if (!actor.isActive()
        || !assertCurrent(store).state.intents.some(item => sameIntent(item, pending))) {
        throw new Error('开始写入前运行或合入意图已变化')
      }
      startedGit = true
    }
    if (!rootMerge) await checkBeforeGit()
    const result = rootMerge ? await withWorktreePathLock(current.target.path, async () => {
      await checkBeforeGit()
      return mergeIntoManagedWorktree(current.target.path, sourceSha, actor.taskId)
    }) : await mergeBranchIntoWorkdir(current.target.path, current.source.branch, {
      managedTarget: current.target, expectedBranch: current.target.branch, expectedSourceSha: sourceSha,
      expectedTargetSha: targetSha, taskId: actor.taskId, replayBaseSha: review.baseSha, keepConflict: true
    })

    if (!result.ok) {
      const keptConflict = 'keptConflict' in result && result.keptConflict === true
      const targetUnchanged = keptConflict || await cleanManagedHead(current.parent).catch(() => '') === targetSha
      const uncertain = !targetUnchanged || ('cleanupWarning' in result && !!result.cleanupWarning)
        || result.message.includes('unconfirmed process-tree kill')
      const detail = result.message || '合入失败，来源已保留'
      settleFailure(detail, uncertain, result.conflict && !uncertain)
      return { ...branches, status: 'failed', message: detail,
        ...('conflictFiles' in result && result.conflictFiles?.length ? { conflictFiles: result.conflictFiles } : {}) }
    }

    const integratedHead = await cleanManagedHead(current.parent)
    // A captain's application receipt is the snapshot produced by managedTarget, or the existing HEAD
    // when the source is already an ancestor. The root receipt is its actual post-merge HEAD.
    const integratedSha = rootMerge || !('deliverySha' in result) ? integratedHead : result.deliverySha ?? integratedHead
    if (integratedSha !== integratedHead || !await isBranchAncestor(current.target.path, sourceSha, integratedSha)
      || !await isBranchAncestor(current.target.path, targetSha, integratedSha)
      || await branchHead(current.target.path, `${integratedHead}^{tree}`) !== mergedTree
      || (rootMerge && targetSha !== integratedHead && (await branchHead(current.target.path, `${integratedHead}^1`) !== targetSha
        || await branchHead(current.target.path, `${integratedHead}^2`) !== sourceSha))) {
      throw new Error('无法确认合入提交只来自登记的来源和目标')
    }
    if (await cleanManagedHead(current.child) !== sourceSha || await cleanManagedHead(current.parent) !== integratedHead
      || !actor.isActive()) throw new Error('记账前合入凭证、来源或运行发生变化')

    store.transaction(tx => {
      const live = assertCurrent(tx)
      if (!live.state.intents.some(item => sameIntent(item, pending))) throw new Error('合入意图已变化')
      tx.update(rootId, { teamCollab: { ...live.state, verification: undefined,
        intents: live.state.intents.filter(item => !sameIntent(item, pending)),
        reviews: live.state.reviews.map(item => sameReview(item, review) ? { ...item, integratedSha } : item),
        ...(live.child.teamCollabRef?.role === 'captain' ? {
          groups: live.state.groups.map(group => group.groupId === live.group?.groupId
            ? { groupId: group.groupId, status: 'integrated' as const, taskId: childId, runId: review.childRunId } : group)
        } : {}) } })
    })
    intent = undefined
    pushTask(rootId)
    return { ...branches, status: targetSha === integratedHead ? 'already_merged' : paths.length ? 'merged' : 'no_changes',
      headSha: integratedSha, message: `交付已在托管树记账（${integratedSha}）` }
  } catch (error) {
    const detail = messageOf(error)
    settleFailure(detail, startedGit, false)
    throw error
  } finally {
    store.releaseGitOperation(operation)
  }
}

/** An explicit merge can also seal a leader's own edits, even before the first dispatch. */
async function snapshotOwnChanges(store: TaskStore, actor: TeamCollabActor) {
  const task = store.get(actor.taskId)
  const tree = task?.worktree
  const ref = task?.teamCollabRef
  const state = ref ? store.get(ref.rootTaskId)?.teamCollab : task?.teamCollab
  const scope = ref ? ref.writeScope : state?.plan?.coordinatorScope
  if (!task || !tree || !state?.plan || !scope || state.status !== 'active' || task.runId !== actor.runId
    || task.status !== 'running' || !actor.isActive() || tree.ownerTaskId !== task.id
    || !sameWorktreePath(tree.path, task.workdir) || !verifyManagedIntegrationWorktreeSync(tree)
    || (ref && (ref.role !== 'captain' || state.planVersion !== ref.planVersion))
    || state.intents.some(i => i.ownerTaskId === task.id)) throw new Error('当前任务无法保存托管工作树快照')
  const probe = await runGit(tree.path, ['status', '--porcelain=v1', '--no-renames', '-uall', '-z'], 30000, readOnlyGitEnv())
  if (!probe.ok) throw new Error('无法盘点当前工作树')
  if (!probe.stdout) return
  const paths = probe.stdout.split('\0').filter(Boolean).map(line => line.slice(3))
  for (const path of paths) {
    const item = normalizeWriteScopeEntry(path)
    if (!item.ok || item.entry.path !== path || path.includes('\ufffd')) throw new Error('无法安全核对本地改动路径')
  }
  if (findOutOfScopePaths(paths, scope).length) throw new Error('本地改动超出授权路径，已保留现场')
  const op = store.claimGitOperation([{ id: task.id, expected: actor.expected }])
  if (!op) throw new Error('无法占用托管工作树')
  try {
    const before = await branchHead(tree.path, 'HEAD')
    const latest = store.get(ref?.rootTaskId ?? task.id)?.teamCollab
    if (!actor.isActive() || latest?.planVersion !== state.planVersion || latest.status !== 'active') throw new Error('保存快照时计划或运行发生变化')
    const saved = await commitAllDetailed(tree.path, task.id, tree)
    if (saved.failed) throw new Error(saved.reason)
    await checkedPaths(tree.path, before, await cleanManagedHead(task), scope)
  } finally {
    store.releaseGitOperation(op)
  }
}

export async function mergeTeamCollabReviews(
  ports: AutoMergeHostPorts, actor: TeamCollabActor, reviewSeq: (childId: string) => number | undefined
) {
  const { store } = ports
  const parent = store.get(actor.taskId)
  const policy = parent && integrationPolicy(parent)
  const state = parent?.teamCollab ?? (parent?.teamCollabRef && store.get(parent.teamCollabRef.rootTaskId)?.teamCollab)
  if (!parent || (policy !== 'root' && policy !== 'captain') || state?.status !== 'active' || !actor.isActive()) {
    return { ok: false as const, error: '当前运行或联合攻坚计划不允许合入，需要核对状态' }
  }
  try {
    return await withRepoWriteLock(parent.workdir, async () => {
      if (!actor.isActive()) return { ok: false as const, error: '当前运行已失效' }
      await snapshotOwnChanges(store, actor)
      const results: Array<{ seq: number } & ReviewMergeOutcome> = []
      for (const child of approvedChildren(store, actor)) {
        if (!actor.isActive()) break
        const seq = reviewSeq(child.id) ?? child.workerIndex ?? 0
        try {
          const live = store.get(actor.taskId)
          if (live?.workdir !== parent.workdir) throw new Error('目标工作树在等待锁时发生变化')
          results.push({ seq, ...await integrateOne(ports, actor, child.id) })
        } catch (error) {
          results.push({ seq, status: 'failed', message: messageOf(error) })
        }
      }
      return actor.isActive()
        ? { ok: true as const, results, remaining: approvedChildren(store, actor).length }
        : { ok: false as const, error: '当前运行已失效，请核对已记录的合入凭证' }
    })
  } catch (error) {
    return { ok: false as const, error: messageOf(error) }
  }
}

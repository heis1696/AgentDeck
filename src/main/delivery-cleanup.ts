import { deliveryCleanupFor, type DeliveryArchive, type DeliveryCleanup } from '../shared/delivery-archive'
import type { Task, WorktreeInfo, WorkspaceDelivery } from '../shared/types'
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import { reclaimDeliveryTree } from './git/delivery-reclaim'
import { sameWorktreePath } from './git/paths'
import { branchHead, isBranchCheckedOut, isIntegrationBranch, probeCurrentBranch } from './git/repo'
import type { WorktreeCleanupResult } from './git/types'
import { pinDelivery, verifyDelivery } from './git-ui/delivery-archive'
import { git, inspectDelivery, message, OID } from './git-ui/delivery'
import type { TaskExpectation, TaskStore } from './store'

export interface CleanupContext {
  store: Pick<TaskStore, 'list' | 'get' | 'transaction'>
  owner: Task
  token: string
  leaderId: string
  active: () => boolean
  host: {
    hasPendingRetry?: (taskId: string) => boolean
    releaseWorktreeSessions?: (path: string) => Promise<boolean>
  }
}

export function sameSourceTree(a: WorktreeInfo | undefined, b: WorktreeInfo): a is WorktreeInfo {
  return !!a?.repoDir && !!b.repoDir && !!a.path && !!b.path && a.generationId === b.generationId && a.poolLeaseId === b.poolLeaseId
    && a.ownerTaskId === b.ownerTaskId && a.branch === b.branch && a.baseSha === b.baseSha
    && sameWorktreePath(a.path, b.path) && sameWorktreePath(a.repoDir, b.repoDir)
}

function sameTree(a: WorktreeInfo | undefined, b: WorktreeInfo) {
  return sameSourceTree(a, b) && !!a.generationId && a.replay?.commitSha === b.replay?.commitSha
}

function protectedTask(task: Task) {
  return task.deliveryHandoff || task.deliveryTransferToTaskId || task.deliveryIntegrationNeedsReview
    || task.teamCollab || task.teamCollabRef || task.investigation || task.borrow?.mode === 'readonly'
    || task.consult || task.worktree?.manualKeep || task.status === 'cancelled' || task.status === 'queued'
    || (task.deliveryReview?.verdict === 'fail' && task.deliveryReview.childRunId === task.runId)
}

/** 接力的展示任务与建树任务不同。仅限同一棵集成树的直接后继，不能借此处理其他来源。 */
export function continuedIntegration(owner: Task | undefined, next: Task | undefined, branch: string, token?: string) {
  const tree = owner?.worktree
  if (!owner || !next || !tree || !isIntegrationBranch(branch) || tree.branch !== branch
    || next.continuesFrom !== owner.id || tree.ownerTaskId !== owner.id || !sameTree(next.worktree, tree)) return false
  return [owner, next].every(task => {
    const record = task.integration
    return task.status === 'done' && !protectedTask(task) && !task.transfer && !task.executionOwner
      && task.gitOperation?.token === token && sameWorktreePath(task.workdir, tree.path)
      && record?.branch === branch && (!record.mode || record.mode === 'integration_branch')
      && !record.pendingBranches?.length && !record.heldBranches?.length && !record.workspaceApplied && !record.retryHeads
      && !task.deliveryReview && !deliveryCleanupFor(task, branch)?.archive?.dirty
  })
}

/** 工作台展示后继，但恢复凭据挂在建树任务。成功后两条记录必须同时结清。 */
export function saveIntegrationResult(store: TaskStore, task: Task, expected: TaskExpectation, patch: Partial<Task>,
  source?: Task) {
  if (!source || source.id !== task.continuesFrom) return store.updateIf(task.id, expected, patch)
  return store.transaction(tx => {
    const owner = tx.get(source.id)
    const next = tx.get(task.id)
    const branch = source.worktree?.branch
    const target = patch.integration?.targetBranch
    if (!owner || !next || !branch || !target || patch.integration?.mode !== 'merged_to_base'
      || owner.integration?.targetBranch !== target || !deliveryCleanupFor(owner, branch)?.archive
      || !continuedIntegration(owner, next, branch, expected.gitOperationToken)) {
      throw new Error('接力任务或恢复记录已变化，保留原待办')
    }
    const saved = tx.update(task.id, patch, expected)
    if (!saved || !tx.update(owner.id, {
      integration: { ...patch.integration, runId: owner.runId }
    }, { status: 'done', runId: source.runId, workVersion: source.workVersion, gitOperationToken: expected.gitOperationToken })) {
      throw new Error('无法同时更新接力双方的合入记录')
    }
    return saved
  })
}

/** 与原有合入共用任务租约。归还终态子树时领队还在执行，可以保留分支继续审核。 */
function guard(ctx: CleanupContext, tasks: readonly Task[], branch: string, deleting: boolean): string | null {
  const { owner, leaderId, token } = ctx
  const current = tasks.find(t => t.id === owner.id)
  const leader = tasks.find(t => t.id === leaderId)
  const tree = owner.worktree?.branch === branch ? owner.worktree : undefined
  if (!token || !current || current.gitOperation?.token !== token || current.status !== owner.status
    || current.workVersion !== owner.workVersion || current.runId !== owner.runId || current.attempt !== owner.attempt
    || current.workdir !== owner.workdir || current.parentTaskId !== owner.parentTaskId
    || effectiveDelegateOwner(current) !== effectiveDelegateOwner(owner)
    || !leader || protectedTask(current) || protectedTask(leader)
    || (leader.gitOperation && leader.gitOperation.token !== token)
    || (owner.id !== leaderId && !continuedIntegration(current, leader, branch, token) && (current.status !== 'done' || current.parentTaskId !== leaderId
      || (effectiveDelegateOwner(current) && effectiveDelegateOwner(current) !== leader.runId)))
    || (tree && (tree.ownerTaskId !== owner.id || !sameTree(current.worktree, tree) || !sameWorktreePath(tree.path, current.workdir)))) {
    return '交付归属、运行版本或操作权限已变化'
  }
  for (const task of tasks) {
    const record = task.integration
    const participant = Object.values(record?.workspaceApplied ?? {}).some(proof =>
      proof.decision && (proof.decision.childTaskId === owner.id || proof.decision.participants?.[owner.id]))
    if (participant || record?.heldBranches?.some(item => item.branch === branch)
      || record?.workspaceApplied?.[branch]?.decision) return '来源仍用于人工处置或保留记录'
    const involved = task.id === owner.id || task.id === leaderId
    if ((deleting || !involved) && record?.workspaceApplied?.[branch]) return '未提交的工作区证据仍需保留来源'
    if (involved) continue
    if (record?.pendingBranches?.includes(branch) || record?.retryHeads?.[branch] || task.deliveryReview?.sources?.[branch]
      || (record?.branch === branch && record.mode !== 'dismissed')) return '其他任务仍依赖交付分支'
    if (!tree && task.worktree?.branch === branch) return '分支仍有其他任务的工作树登记'
    if (tree && (task.worktree?.branch === branch || [task.worktree?.path, task.workdir].some(p => p && sameWorktreePath(p, tree.path)))) {
      // 旧任务指向已交出的同名槽位，不再是当前租约的持有者。
      if (task.worktree && task.worktree.branch !== branch && ['removed', 'pooled'].includes(task.worktree.cleanupStatus)
        && !task.gitOperation && !['running', 'queued'].includes(task.status) && !sameTree(task.worktree, tree)) continue
      if (!protectedTask(task) && task.status === 'done' && !task.gitOperation && task.continuesFrom && sameTree(task.worktree, tree)) continue
      return '其他任务仍持有该工作树'
    }
  }
  return null
}

function check(ctx: CleanupContext, branch: string, deleting: boolean) {
  if (!ctx.active() || ctx.host.hasPendingRetry?.(ctx.owner.id)) return '任务已失效或仍在等待重试'
  return guard(ctx, ctx.store.list(), branch, deleting)
}

/** 归档与释放之间的崩溃窗口由 pinned 记录覆盖。凭据按引用更新，绝不覆盖其他版本。 */
function record(ctx: CleanupContext, root: string, branch: string, status: DeliveryCleanup['status'],
  archive?: DeliveryArchive, reason?: string, treeResult?: WorktreeCleanupResult) {
  const { owner, token } = ctx
  const tree = owner.worktree?.branch === branch ? owner.worktree : undefined
  ctx.store.transaction(tx => {
    const task = tx.get(owner.id)
    if (!task || task.gitOperation?.token !== token || task.runId !== owner.runId || task.workVersion !== owner.workVersion
      || (tree && !sameTree(task.worktree, tree))) throw new Error('归档任务已换代')
    if (status === 'pinned') {
      const blocked = guard(ctx, tx.list(), branch, !treeResult && !archive?.rawTreeSha)
      if (blocked) throw new Error(blocked)
    }
    const row: DeliveryCleanup = {
      branch, repoDir: root, generationId: tree?.generationId, poolLeaseId: tree?.poolLeaseId,
      status, archive, runId: owner.runId, updatedAt: Date.now(), reason
    }
    const kept = (task.deliveryCleanup ?? []).filter(entry => entry.branch !== branch || entry.runId !== row.runId
      || entry.generationId !== row.generationId || entry.poolLeaseId !== row.poolLeaseId
      || (entry.archive && entry.archive.ref !== archive?.ref))
    const worktree = treeResult && task.worktree ? {
      ...task.worktree, cleanupStatus: treeResult.status, cleanupReason: reason,
      cleanedAt: treeResult.ok ? row.updatedAt : undefined
    } : undefined
    if (!tx.update(owner.id, { deliveryCleanup: [...kept, row], ...(worktree ? { worktree } : {}) },
      { gitOperationToken: token, runId: owner.runId, workVersion: owner.workVersion, status: owner.status })) {
      throw new Error('无法持久化交付归档状态')
    }
  })
}

/** 提前归还和整支合入只允许干净树。脏树另需本次逐路径核对出的完整版本。 */
export async function releaseDeliveryTree(ctx: CleanupContext, sourceSha: string, proof?: WorkspaceDelivery, history?: {
  guard: (archive?: DeliveryArchive) => string | null
  verify: (archive: DeliveryArchive) => Promise<void>
}): Promise<WorktreeCleanupResult> {
  const tree = ctx.owner.worktree
  const path = tree?.path ?? ctx.owner.workdir
  if (!tree || !tree.branch.startsWith('agentdeck/') || !OID.test(sourceSha) || ctx.owner.status === 'running'
    || (proof && (proof.decision || proof.sourceSha !== sourceSha || !OID.test(proof.snapshotSha)))) {
    return { path, ok: false, status: 'retained', reason: '缺少可核验的交付来源' }
  }
  const { branch, repoDir: root } = tree
  const source = {
    root, branch, sourceSha, baseSha: tree.replay?.commitSha || tree.baseSha,
    worktreePath: path, expectedSnapshotSha: proof?.snapshotSha ?? sourceSha
  }
  if (proof && proof.baseSha !== source.baseSha) return { path, ok: false, status: 'retained', reason: '交付基线已变化' }
  let archive: DeliveryArchive | undefined
  const guardTree = () => {
    const blocked = check(ctx, branch, false)
    if (blocked) return blocked
    const latest = ctx.store.get(ctx.owner.id)
    if (archive && deliveryCleanupFor(latest, branch)?.archive?.ref !== archive.ref) return '任务恢复凭据已变化'
    if (proof && JSON.stringify(ctx.store.get(ctx.leaderId)?.integration?.workspaceApplied?.[branch]) !== JSON.stringify(proof)) return '工作区证据已变化'
    return history?.guard(archive) ?? null
  }
  try {
    const result = await reclaimDeliveryTree({
      tree, sourceSha, allowDirty: !!proof, guard: guardTree,
      releaseSessions: dir => ctx.host.releaseWorktreeSessions?.(dir) ?? Promise.resolve(!ctx.owner.sessionId),
      prepare: async () => {
        const pinned = await pinDelivery(source)
        const blocked = guardTree()
        if (blocked) throw new Error(blocked)
        record(ctx, root, branch, 'pinned', pinned)
        archive = pinned
        return pinned
      },
      verify: async pinned => {
        await verifyDelivery(root, pinned, source)
        await history?.verify(pinned)
        if (proof) {
          const report = await inspectDelivery({ ...source, targetSha: proof.targetSha, summary: true })
          const checkout = await probeCurrentBranch(root)
          if (!report.workspaceApplied || report.snapshotSha !== proof.snapshotSha || !checkout.ok
            || checkout.branch !== proof.targetBranch || await branchHead(root, 'HEAD') !== proof.targetSha) {
            throw new Error('回收前工作区落地证据已失效')
          }
        }
      }
    })
    if (!result.code && ctx.active()) {
      record(ctx, root, branch, result.residue?.length ? 'failed' : result.status === 'active' ? 'retained' : result.status,
        archive, result.residue?.join('、') ?? result.reason, result)
    }
    return result
  } catch (error) {
    return { path, ok: false, status: 'failed', reason: message(error) }
  }
}

/** 只处理本次对账确认、且已进入新归档流程的直接子单。旧存量留给用户预览。 */
export async function reclaimVerifiedWorkspace(store: TaskStore, host: CleanupContext['host'], root: string,
  leader: Task, branch: string, proof: WorkspaceDelivery, active: () => boolean) {
  const current = store.get(leader.id)
  if (!current || current.status !== 'done' || current.runId !== leader.runId || current.workVersion !== leader.workVersion
    || current.gitOperation || protectedTask(current) || proof.decision || host.hasPendingRetry?.(leader.id)
    || !current.integration?.pendingBranches?.includes(branch)
    || JSON.stringify(current.integration.workspaceApplied?.[branch]) !== JSON.stringify(proof)) return
  const owners = store.list().filter(t => t.parentTaskId === leader.id && t.worktree?.branch === branch)
  if (owners.length !== 1) return
  const owner = owners[0]
  const tree = owner.worktree
  const prior = deliveryCleanupFor(owner, branch)
  if (!tree || !sameWorktreePath(tree.repoDir, root) || tree.ownerTaskId !== owner.id || tree.mergedIntoBranch
    || !prior || prior.status !== 'retained' || prior.archive || owner.gitOperation || protectedTask(owner)
    || owner.status !== 'done' || host.hasPendingRetry?.(owner.id) || !active()) return
  const claim = store.claimGitOperation([current, owner].map(t => ({ id: t.id, expected: {
    status: t.status, runId: t.runId, workVersion: t.workVersion, workdir: t.workdir, attempt: t.attempt,
    executionOwner: t.executionOwner, deliveryTransferToTaskId: t.deliveryTransferToTaskId
  } })))
  if (!claim) return
  try {
    const result = await releaseDeliveryTree({ store, owner, leaderId: leader.id, token: claim.token, host,
      active: () => active() && store.get(leader.id)?.gitOperation?.token === claim.token }, proof.sourceSha, proof)
    return { ownerId: owner.id, result }
  } finally { store.releaseGitOperation(claim) }
}

/** 只用于已由合入流程判定完成的来源，不能拿工作区对账或人工声明触发删枝。 */
export async function archiveMergedBranch(ctx: CleanupContext, root: string, branch: string, sourceSha: string):
  Promise<'deleted' | 'moved' | 'skipped'> {
  if (!branch.startsWith('agentdeck/') || !OID.test(sourceSha) || check(ctx, branch, true)) return 'skipped'
  const current = ctx.store.get(ctx.owner.id)
  const prior = deliveryCleanupFor(current, branch)
  if (prior?.archive?.dirty || (prior?.archive && prior.archive.sourceSha !== sourceSha)) return 'skipped'
  let archive = prior?.archive
  try {
    if (archive) {
      await verifyDelivery(root, archive)
    } else {
      const tree = current?.worktree?.branch === branch ? current.worktree : undefined
      const baseSha = tree?.replay?.commitSha || tree?.baseSha || sourceSha
      archive = await pinDelivery({ root, branch, sourceSha, baseSha })
      record(ctx, root, branch, 'pinned', archive)
    }
    const checked = await isBranchCheckedOut(root, branch)
    if (!checked.ok || checked.checkedOut || check(ctx, branch, true)
      || deliveryCleanupFor(ctx.store.get(ctx.owner.id), branch)?.archive?.ref !== archive.ref) return 'skipped'
    const proof = archive.ref.slice('refs/agentdeck/deliveries/'.length)
    // 同一引用事务核验两条恢复引用和待删除分支，杜绝核验后分支被推进。
    await git(root, ['update-ref', '--no-deref', '--stdin'], {
      input: ['start', 'verify ' + archive.ref + ' ' + sourceSha, 'verify ' + archive.ref + '-proof ' + proof,
        'delete refs/heads/' + branch + ' ' + sourceSha, 'prepare', 'commit', ''].join('\n')
    })
    record(ctx, root, branch, 'archived', archive)
    return 'deleted'
  } catch (error) {
    try { record(ctx, root, branch, 'failed', archive, message(error)) } catch { /* 已固定的引用继续保留 */ }
    const head = await branchHead(root, 'refs/heads/' + branch)
    return head && head !== sourceSha ? 'moved' : 'skipped'
  }
}

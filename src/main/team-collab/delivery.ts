import type { TeamCollabIntent } from '../../shared/team-collab'
import type { Task } from '../../shared/types'
import type { AutoMergeHostPorts, TaskMergeToBaseExtendedResult, TaskMergeToBaseOptions, mergeTaskIntegrationToBase } from '../auto-merge'
import { mergeBranchIntoWorkdir, sameWorktreePath } from '../git'
import { checkTeamCollabHead } from './evidence'

export async function finishTeamCollab(
  ports: AutoMergeHostPorts, root: Task, auto: boolean | undefined,
  merge: typeof mergeTaskIntegrationToBase
): Promise<void> {
  const state = root.teamCollab
  const verification = state?.verification
  const base = state?.baseline
  const expected = { status: 'done' as const, runId: root.runId }
  if (!verification || !base || state?.status !== 'ready' || verification.runId !== root.runId) {
    ports.note(root.id, '联合攻坚尚未完成当前运行的验证，未交付主工作区。', expected)
    return
  }
  if (auto !== true) {
    ports.note(root.id, '联合攻坚验证已记录，自动合入关闭，等待用户在主任务应用。', expected)
    return
  }
  try {
    const result = await merge(ports, root.id, {
      expectedSourceSha: verification.sha, expectedTargetSha: base.targetSha,
      expectedSourceBranch: root.worktree?.branch, expectedTargetBranch: base.targetBranch
    })
    if (!result.ok) ports.note(root.id, result.error || '未能确认联合攻坚交付，请核对。', expected)
  } catch (error) {
    ports.note(root.id, `联合攻坚交付未完成，请核对。原因是 ${String(error)}`, expected)
  }
}

function refused(error: string): TaskMergeToBaseExtendedResult {
  return { ok: false, error }
}

/** Caller holds the repository write lock. Never select pending branches from another delivery. */
export async function deliverTeamCollab(
  ports: AutoMergeHostPorts, root: Task, repo: string, options: TaskMergeToBaseOptions
): Promise<TaskMergeToBaseExtendedResult> {
  const { store, pushTask, note } = ports
  const state = root.teamCollab
  const base = state?.baseline
  const proof = state?.verification
  const branch = root.worktree?.branch
  const id = root.id
  if (root.parentTaskId || root.teamCollabRef || !state || !base || !proof || !branch
    || root.status !== 'done' || !root.runId || root.runId !== proof.runId || proof.planVersion !== state.planVersion
    || state.status !== 'ready' || state.intents.length || !proof.evidence.trim() || root.deliveryTransferToTaskId
    || root.deliveryIntegrationNeedsReview || root.integration?.mode !== 'integration_branch'
    || root.integration.branch !== branch || root.integration.targetBranch !== base.targetBranch
    || root.integration.pendingBranches?.some(name => name !== branch) || !sameWorktreePath(repo, base.repoDir)) {
    return refused('联合攻坚只允许在总协调结束后应用当前计划已验证的完整交付')
  }
  if (options.auto || options.strategy === 'keep-conflict-for-agent') return refused('联合攻坚不允许后台重试或写入冲突标记')
  if ((options.expectedSourceBranch !== undefined && options.expectedSourceBranch !== branch)
    || (options.expectedTargetBranch !== undefined && options.expectedTargetBranch !== base.targetBranch)
    || (options.expectedSourceSha !== undefined && options.expectedSourceSha !== proof.sha)
    || (options.expectedTargetSha !== undefined && options.expectedTargetSha !== base.targetSha)) {
    return { ...refused('提交或分支与联合攻坚验证记录不符'), stale: true }
  }
  const expected = { status: 'done' as const, runId: root.runId, workVersion: root.workVersion, workdir: root.workdir }
  await options.beforeMerge?.()
  const operation = store.claimGitOperation([{ id, expected }])
  if (!operation) return refused('运行已变化或正在处理其他 Git 操作')
  const locked = { ...expected, gitOperationToken: operation.token }
  const intent: TeamCollabIntent = {
    kind: 'deliver', planVersion: state.planVersion, ownerTaskId: id, ownerRunId: root.runId,
    sourceTaskId: id, sourceSha: proof.sha, targetSha: base.targetSha, baseSha: base.replayBaseSha
  }
  const same = (live: Task | undefined, pending: boolean) =>
    JSON.stringify(live?.teamCollab) === JSON.stringify(pending ? { ...state, intents: [intent] } : state)
    && JSON.stringify(live?.worktree) === JSON.stringify(root.worktree)
    && JSON.stringify(live?.integration) === JSON.stringify(root.integration) && !live?.deliveryTransferToTaskId
  let writing = false
  try {
    try {
      await checkTeamCollabHead(root, store.list(), proof.sha)
    } catch (error) {
      const detail = `联合攻坚验证失效，请重新核验。原因是 ${String(error)}`
      store.transaction(tx => {
        if (same(tx.get(id), false)) tx.update(id, { teamCollab: { ...state, status: 'active', verification: undefined, detail } }, locked)
      })
      return refused(detail)
    }
    const saved = store.transaction(tx => same(tx.get(id), false)
      && !!tx.update(id, { teamCollab: { ...state, intents: [intent] } }, locked))
    if (!saved) return refused('交付前计划或归属变化，请重新核对')
    writing = true
    const result = await mergeBranchIntoWorkdir(repo, branch, {
      expectedBranch: base.targetBranch, expectedTargetSha: base.targetSha,
      expectedSourceSha: proof.sha, replayBaseSha: base.replayBaseSha, taskId: id
    })
    // Only known pre-write refusals can be retried. Keep the intent after an ambiguous publish.
    const uncertain = !result.ok && !(result.dirty || result.conflict || result.incomplete
      || (result.stale && /源分支或目标分支已变化|当前分支已切换|源分支不存在/.test(result.message)))
    const detail = result.ok ? `已将验证提交 ${proof.sha.slice(0, 12)} 的净改动应用到 ${base.targetBranch} 工作区，未提交`
      : `联合攻坚未确认交付，已保留来源。原因是 ${result.message}`
    const written = store.transaction(tx => same(tx.get(id), true) && !!tx.update(id, {
      teamCollab: { ...state, status: result.ok ? 'delivered' : uncertain ? 'needs_check' : 'ready',
        intents: uncertain ? [intent] : [], detail },
      integration: result.ok
        ? { branch: base.targetBranch, targetBranch: base.targetBranch, mode: 'merged_to_base', runId: root.runId, note: detail }
        : { ...root.integration!, note: detail }
    }, locked))
    if (!written) throw new Error('交付后任务记录发生变化')
    writing = false
    note(id, detail, locked)
    if (!result.ok) return { ...refused(detail), dirty: result.dirty, conflict: result.conflict,
      stale: result.stale, conflictFiles: result.conflictFiles ?? result.overlapFiles }
    return { ok: true, note: detail, sourceBranches: [branch], targetBranch: base.targetBranch,
      headSha: result.headSha, mergedCount: result.advanced ? 1 : 0 }
  } catch (error) {
    const detail = `联合攻坚交付需核对：${String(error)}`
    if (writing) store.transaction(tx => {
      const live = tx.get(id)?.teamCollab
      if (live?.intents.some(item => item.kind === 'deliver' && item.ownerRunId === root.runId)) {
        tx.update(id, { teamCollab: { ...live, status: 'needs_check', detail } }, locked)
      }
    })
    return refused(detail)
  } finally {
    store.releaseGitOperation(operation)
    pushTask(id)
  }
}

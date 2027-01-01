import { isDeepStrictEqual } from 'node:util'
import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import type { Task, TaskEvent } from '../../shared/types'
import type { TeamCollabIntent } from '../../shared/team-collab'
import { withRepoWriteLock } from '../git-ui/lock'
import type { TaskStore } from '../store'
import { settleCollabCaptain } from './progress'
import { proveTeamCollabIntent } from './recovery-evidence'

type RecoveryStore = Pick<TaskStore, 'get' | 'list' | 'transaction'>
type Proof = Awaited<ReturnType<typeof proveTeamCollabIntent>>

// Recheck the entire plan and its sources under the storage lock after asynchronous Git reads.
function family(tasks: readonly Task[], id: string) {
  return tasks.filter(t => t.id === id || t.teamCollabRef?.rootTaskId === id)
    .sort((a, b) => a.id.localeCompare(b.id))
}

function receipt(root: Task, tasks: Task[], intent: TeamCollabIntent, proof: Proof): Partial<Task> {
  const state = root.teamCollab!
  const intents = state.intents.filter(i => i !== intent)
  if (proof.kind === 'deliver') {
    const branch = state.baseline!.targetBranch
    const detail = `启动对账已确认主工作区交付快照 ${proof.deliverySha}，未重复应用`
    return {
      teamCollab: { ...state, status: 'delivered', intents, detail },
      integration: { mode: 'merged_to_base', branch, targetBranch: branch, runId: root.runId, note: detail }
    }
  }
  const source = tasks.find(t => t.id === intent.sourceTaskId)!
  const ref = source.teamCollabRef!
  const detail = `启动对账已确认合入提交 ${proof.integratedSha}，未重复合入`
  return { teamCollab: {
    ...state, intents, verification: undefined, detail,
    reviews: state.reviews.map(r => r.childTaskId === source.id && r.childRunId === source.runId
      && r.parentTaskId === intent.ownerTaskId && r.parentRunId === intent.ownerRunId
      && r.planVersion === intent.planVersion && r.verdict === 'pass' && r.sourceSha === intent.sourceSha
      && r.baseSha === intent.baseSha ? { ...r, integratedSha: proof.integratedSha } : r),
    groups: state.groups.map(g => ref.role === 'captain' && g.groupId === ref.groupId
      ? { groupId: g.groupId, status: 'integrated', taskId: source.id, runId: source.runId } : g)
  } }
}

// A queued child has no model session to resume. Once its parent has stopped, leaving it
// parked would block both a replacement dispatch and verification indefinitely.
function reconcileChildren(
  store: RecoveryStore, notify: (task: Task) => void, pushEvent: (id: string, event: TaskEvent) => void
) {
  for (const task of store.list()) {
    const ref = task.teamCollabRef
    if (!ref || !task.parentTaskId || task.gitOperation) continue
    const root = store.get(ref.rootTaskId)
    const state = root?.teamCollab
    if (!root || !state || state.planVersion !== ref.planVersion || root.status === 'running'
      || state.intents.length || state.status !== 'active') continue
    if (task.status === 'queued' && !task.dispatchHold) {
      const result = store.transaction(tx => {
        const parent = tx.get(task.parentTaskId!)
        const live = tx.get(task.id)
        if (!parent || !parent.runId || !['failed', 'cancelled', 'done'].includes(parent.status)
          || !live || live.status !== 'queued' || live.gitOperation || effectiveDelegateOwner(live) !== parent.runId
          || !isDeepStrictEqual(live.teamCollabRef, ref) || !isDeepStrictEqual(tx.get(root.id)?.teamCollab, state)
          || tx.get(root.id)?.status === 'running') return
        const text = '联合攻坚父运行已中断，本单尚未启动，已取消排队并保留工作树，可由直属队长重新派单'
        const cancelled = tx.update(live.id, { status: 'cancelled', endedAt: Date.now(), error: text })
        if (!cancelled) return
        return { cancelled, event: tx.appendEvent(live.id, { ts: Date.now(), kind: 'status', text }) }
      })
      if (!result) continue
      if (result.event) pushEvent(task.id, result.event)
      notify(result.cancelled)
    }
    const progress = state.groups.find(group => group.taskId === task.id)
    if (ref.role === 'captain' && progress?.status === 'running' && settleCollabCaptain(store, task)) {
      const updated = store.get(root.id)
      if (updated) notify(updated)
    }
  }
}

/** Startup only. Live/unknown owners keep their reservations. No Git writes or model launches. */
export async function recoverTeamCollabIntents(
  store: RecoveryStore, notify: (task: Task) => void, pushEvent: (id: string, event: TaskEvent) => void
): Promise<void> {
  for (const candidate of store.list()) {
    if (!candidate.teamCollab?.intents.length || candidate.teamCollab.status === 'needs_check') continue
    const id = candidate.id
    for (const pending of candidate.teamCollab.intents) {
      const tasks = family(store.list(), id)
      const root = tasks.find(t => t.id === id)
      const state = root?.teamCollab
      const intent = state?.intents.find(i => isDeepStrictEqual(i, pending))
      if (!root || !state || !intent || state.status === 'needs_check') break
      if (tasks.some(t => (t.id === id || t.id === intent.ownerTaskId || t.id === intent.sourceTaskId)
        && (t.gitOperation || t.status === 'running'))) continue

      const save = (patch: Partial<Task>) => {
        const result = store.transaction(tx => {
          if (!isDeepStrictEqual(tasks, family(tx.list(), id))) return
          const task = tx.update(id, patch)
          if (!task) return
          const event = tx.appendEvent(id, { ts: Date.now(), kind: 'status', text: patch.teamCollab!.detail! })
          return { task, event }
        })
        if (result?.event) pushEvent(id, result.event)
        if (result) notify(result.task)
      }
      try {
        await withRepoWriteLock(state.baseline?.repoDir ?? root.workdir, async () => {
          const proof = await proveTeamCollabIntent(root, tasks, intent)
          save(receipt(root, tasks, intent, proof))
        })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        const detail = `启动对账无法确认${intent.kind === 'deliver' ? '交付' : '合入'}，保留现场待核对。原因是 ${reason.slice(0, 500)}`
        try {
          save({ teamCollab: { ...state, status: 'needs_check', detail } })
        } catch (failure) {
          console.error('[team-collab] 无法记录启动对账结果', id, failure)
        }
      }
    }
  }
  reconcileChildren(store, notify, pushEvent)
}

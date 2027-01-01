import { effectiveDelegateOwner } from '../../shared/dispatch-identity'
import { deriveWorkspaceKeySync } from '../../shared/team-evolution'
import type { Task } from '../../shared/types'
import type { AgentLike } from '../collab-types'
import type { TaskStore } from '../store'
import { validateTrustedChildTeamCollabRef } from './dispatch'
import { teamCollabCaptainAdmissionError } from './roster'

export function collabFollowUpError(store: Pick<TaskStore, 'get'>, child: Task): string | undefined {
  const ref = child.teamCollabRef
  if (!ref) return
  const state = store.get(ref.rootTaskId)?.teamCollab
  if (!state || state.planVersion !== ref.planVersion || state.status !== 'active'
    || state.intents.some(i => i.sourceTaskId === child.id || i.ownerTaskId === child.id)) {
    return '当前计划版本或交付状态不允许返工'
  }
  if (state.reviews.some(r => r.childTaskId === child.id && r.integratedSha)
    || state.groups.some(g => g.groupId === ref.groupId && g.status === 'integrated')) return '已集成的成果不可原单返工'
}

/** The launcher and resume path both pass here after acquiring the run, before starting a model. */
export function startCollabRun(store: TaskStore, task: Task, team: readonly AgentLike[], canUseMcp: (id: string) => boolean) {
  const ref = task.teamCollabRef
  const rootId = ref?.rootTaskId ?? task.id
  return store.transaction(tx => {
    const root = tx.get(rootId)
    const state = root?.teamCollab
    const live = tx.get(task.id)
    if (!root || !state || !live || live.status !== 'running' || live.runId !== task.runId || !live.runId
      || root.status !== 'running' || !root.runId || !root.agentId) throw new Error('联合攻坚运行已失效')
    const agent = team.find(a => a.id === live.agentId)
    if (!agent || agent.disabled || agent.sharedWorkspace || live.backend !== agent.backend) throw new Error('联合攻坚成员已停用、只读或后端已变化')
    if (ref?.role !== 'worker') {
      const error = teamCollabCaptainAdmissionError(agent.id, {
        coordinatorId: root.agentId, team, canUseMcp,
        workspaceKey: deriveWorkspaceKeySync(root.workdir, root.worktree?.repoDir)
      }, { selfCoordinator: !ref })
      if (error) throw new Error(error)
    }
    if (!ref) return
    const parent = live.parentTaskId && tx.get(live.parentTaskId)
    if (!parent || parent.status !== 'running' || !parent.runId || effectiveDelegateOwner(live) !== parent.runId
      || (parent.id !== rootId && effectiveDelegateOwner(parent) !== root.runId)) throw new Error('父单运行或归属已变化')
    const valid = validateTrustedChildTeamCollabRef({
      parent, childAgentId: live.agentId, teamCollabRef: ref, getTask: id => tx.get(id)
    })
    if (!valid.ok) throw new Error(valid.reason)
    const error = collabFollowUpError(tx, live)
    if (error) throw new Error(error)
    const group = state.groups.find(g => g.groupId === ref.groupId)
    if (ref.role === 'captain' && (!group || (group.taskId && group.taskId !== live.id && group.status !== 'failed'))) {
      throw new Error('当前组已分配给其他任务')
    }
    // Only invalidate this delivery. Other groups can be writing their receipts concurrently.
    tx.update(rootId, { teamCollab: { ...state, verification: undefined,
      reviews: state.reviews.filter(r => r.childTaskId !== live.id),
      groups: state.groups.map(g => g === group && ref.role === 'captain'
        ? { groupId: g.groupId, status: 'running', taskId: live.id, runId: live.runId } : g)
    } })
    if (live.deliveryReview) tx.update(live.id, { deliveryReview: undefined })
    return rootId
  })
}

export function settleCollabCaptain(store: Pick<TaskStore, 'transaction'>, task: Task) {
  const ref = task.teamCollabRef
  if (ref?.role !== 'captain') return
  return store.transaction(tx => {
    const root = tx.get(ref.rootTaskId)
    const state = root?.teamCollab
    const live = tx.get(task.id)
    if (!root || !state || !live || live.runId !== task.runId || state.planVersion !== ref.planVersion
      || effectiveDelegateOwner(live) !== root.runId || !['done', 'failed', 'cancelled'].includes(live.status)) return
    const group = state.groups.find(g => g.groupId === ref.groupId)
    if (!group || group.status === 'integrated' || group.status === 'blocked'
      || (group.taskId && group.taskId !== live.id && group.status !== 'failed')
      || (group.status === 'running' && group.runId !== live.runId)) return
    tx.update(root.id, { teamCollab: { ...state, groups: state.groups.map(g => g !== group ? g : {
      groupId: g.groupId, taskId: live.id, runId: live.runId, status: live.status === 'done' ? 'review' : 'failed'
    }) } })
    return root.id
  })
}

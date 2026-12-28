import type { Task } from '../shared/types'

/** 上一轮已经结束时，用户仍可能有未答问题或等待送达的消息。 */
export function hasPendingRelayInput(task: Pick<Task, 'pendingQuestion' | 'pendingFollowUps'>): boolean {
  return task.pendingQuestion?.status === 'pending' || !!task.pendingFollowUps?.length
}

/**
 * 换队长后，旧队长名下的子单不能自行恢复执行。按调度快照计算一次，
 * 只沿 parentTaskId 查找旧团队，不顺着 continuesFrom 误停新队长。
 * 后继后来被取消也不构成把执行权还给旧团队的授权。
 */
export function transferredWorkerIds(tasks: readonly Task[]): Set<string> {
  const sources = new Set<string>()
  for (const task of tasks) {
    if (task.continuesFrom && task.transfer?.fromTaskId === task.continuesFrom) {
      sources.add(task.continuesFrom)
    }
  }
  const workers = new Set<string>()
  if (!sources.size) return workers

  const children = new Map<string, string[]>()
  for (const task of tasks) {
    if (!task.parentTaskId) continue
    const siblings = children.get(task.parentTaskId)
    if (siblings) siblings.push(task.id)
    else children.set(task.parentTaskId, [task.id])
  }
  const pending = [...sources]
  while (pending.length) {
    const id = pending.pop()!
    for (const childId of children.get(id) ?? []) {
      if (workers.has(childId)) continue
      workers.add(childId)
      pending.push(childId)
    }
  }
  return workers
}

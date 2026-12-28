// 任务详情页用到的顶层纯函数与常量。
import type { PendingFollowUp, Task } from '../../../../shared/types'

export function walkToRootTask(task: Task, tasks: readonly Task[]): Task {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set<string>([task.id])
  let cur = task
  while (cur.parentTaskId) {
    const parent = byId.get(cur.parentTaskId)
    if (!parent || seen.has(parent.id)) break
    seen.add(parent.id)
    cur = parent
  }
  return cur
}

export function nodeStatusTone(status: string): string {
  if (status === 'running' || status === 'active') return 'running'
  if (status === 'done' || status === 'completed' || status === 'concluded') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'queued'
}

/** 稳定空数组引用：保证 TaskComposer 的 memo 在无待发送时不因每次渲染换引用而失效 */
export const EMPTY_PENDING_FOLLOWUPS: readonly PendingFollowUp[] = []

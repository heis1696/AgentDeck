import type { Task } from '../../shared/types'
import type { TaskRuntimeUpdate } from '../../shared/runtime-status'

let revision = 0

/** 目录快照和窄推送共享同一顺序，避免列表异步返回时覆盖更新的阶段。 */
export function stampRuntime(task: Task): Task {
  if (!task.runtimeStatus) return task
  return { ...task, runtimeStatus: { ...task.runtimeStatus, revision: ++revision } }
}

/** 同一轮同步工具事件可能触发多次阶段变更，只在微任务执行时读取一次最终投影。 */
export function runtimePublisher(
  read: (id: string) => Task | undefined,
  send: (payload: TaskRuntimeUpdate) => void
): (id: string) => void {
  const pending = new Set<string>()
  return (id) => {
    if (pending.has(id)) return
    pending.add(id)
    queueMicrotask(() => {
      pending.delete(id)
      const task = read(id)
      if (!task || (task.status !== 'running' && task.status !== 'queued')) return
      const runtimeStatus = task.runtimeStatus
      if (!runtimeStatus || (runtimeStatus.runId && runtimeStatus.runId !== task.runId)) return
      send({ taskId: id, status: task.status, runtimeStatus })
    })
  }
}

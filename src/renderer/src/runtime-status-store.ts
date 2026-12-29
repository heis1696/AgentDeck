import type { Task } from '../../shared/types'
import type { TaskRuntimeStatus, TaskRuntimeUpdate } from '../../shared/runtime-status'

type Listener = () => void
type ActiveTask = Pick<Task, 'status' | 'runId' | 'runtimeStatus'>

const active = new Map<string, ActiveTask>()
const listeners = new Map<string, Set<Listener>>()
// 首载期间可能先收到阶段，再拿到该任务。只保留每个未知任务的最后一条。
const pending = new Map<string, TaskRuntimeUpdate>()
const removed = new Set<string>()
let connected = false

function notify(id: string) {
  listeners.get(id)?.forEach((listener) => listener())
}

export function subscribeRuntimeStatus(id: string, listener: Listener) {
  const group = listeners.get(id) ?? new Set<Listener>()
  listeners.set(id, group)
  group.add(listener)
  return () => {
    group.delete(listener)
    if (!group.size) listeners.delete(id)
  }
}

function matches(task: ActiveTask, update: TaskRuntimeUpdate) {
  const runId = task.runId ?? task.runtimeStatus?.runId
  return task.status === update.status
    && (!runId || !update.runtimeStatus.runId || runId === update.runtimeStatus.runId)
}

function newer(current: TaskRuntimeStatus | undefined, next: TaskRuntimeStatus) {
  if (current?.revision != null) return next.revision != null && next.revision > current.revision
  return !current || next.revision != null || next.lastActivityAt >= current.lastActivityAt
}

export function readRuntimeStatus(task: Task) {
  if (!connected) return task.runtimeStatus
  const current = active.get(task.id)
  if (!current || current.status !== task.status || current.runId !== task.runId) return undefined
  return current.runtimeStatus
}

function push(update: TaskRuntimeUpdate, reading: boolean) {
  const { taskId, runtimeStatus } = update
  const current = active.get(taskId)
  if (!current) {
    if (!reading || removed.has(taskId) || !newer(pending.get(taskId)?.runtimeStatus, runtimeStatus)) return
    if (pending.size >= 1024 && !pending.has(taskId)) pending.delete(pending.keys().next().value!)
    pending.set(taskId, update)
    return
  }
  if (!matches(current, update) || !newer(current.runtimeStatus, runtimeStatus)) return
  active.set(taskId, { ...current, runtimeStatus })
  notify(taskId)
}

export function removeRuntimeStatus(id: string, reading: boolean) {
  pending.delete(id)
  if (reading) removed.add(id)
  if (active.delete(id)) notify(id)
}

export function hydrateRuntimeStatus(task: Task, reading: boolean) {
  if (!connected) return
  const { id, status, runId } = task
  if (status !== 'running' && status !== 'queued') {
    removeRuntimeStatus(id, reading)
    return
  }
  removed.delete(id)
  const current = active.get(id)
  const early = pending.get(id)
  pending.delete(id)
  let runtimeStatus = task.runtimeStatus
  if (runtimeStatus?.runId && runId && runtimeStatus.runId !== runId) runtimeStatus = undefined
  if (current?.status === status && current.runId === runId && current.runtimeStatus
    && (!runtimeStatus || !newer(current.runtimeStatus, runtimeStatus))) {
    runtimeStatus = current.runtimeStatus
  }
  if (early && matches(task, early) && newer(runtimeStatus, early.runtimeStatus)) runtimeStatus = early.runtimeStatus
  active.set(id, { status, runId, runtimeStatus })
  if (runtimeStatus !== current?.runtimeStatus) notify(id)
}

export function finishRuntimeRead(tasks?: Task[]) {
  if (!connected) return
  if (tasks) {
    const ids = new Set(tasks.map((task) => task.id))
    for (const id of active.keys()) if (!ids.has(id)) removeRuntimeStatus(id, false)
    for (const task of tasks) hydrateRuntimeStatus(task, false)
  }
  pending.clear()
  removed.clear()
}

export function connectRuntimeStatus(
  subscribe: ((cb: (update: TaskRuntimeUpdate) => void) => () => void) | undefined,
  reading: () => boolean
) {
  if (!subscribe) return
  connected = true
  let disposed = false
  const off = subscribe((update) => {
    if (!disposed) push(update, reading())
  })
  return () => {
    disposed = true
    off()
    connected = false
    active.clear()
    pending.clear()
    removed.clear()
    listeners.forEach((_, id) => notify(id))
  }
}

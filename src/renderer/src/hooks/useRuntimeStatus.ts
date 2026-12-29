import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { Task } from '../../../shared/types'
import { readRuntimeStatus, subscribeRuntimeStatus } from '../runtime-status-store'

export function useRuntimeTask(task: Task): Task {
  const { id, status } = task
  const subscribe = useCallback((listener: () => void) => {
    if (status !== 'running' && status !== 'queued') return () => {}
    return subscribeRuntimeStatus(id, listener)
  }, [id, status])
  const runtimeStatus = useSyncExternalStore(subscribe, () => readRuntimeStatus(task))
  return useMemo(() => runtimeStatus === task.runtimeStatus ? task : { ...task, runtimeStatus }, [task, runtimeStatus])
}

// 诊断浮层展示直属子单，快照只在其中某一项变化时换引用。
export function useRuntimeChildren(tasks: Task[]) {
  const subscribe = useCallback((listener: () => void) => {
    const off = tasks.map((task) => subscribeRuntimeStatus(task.id, listener))
    return () => off.forEach((unsubscribe) => unsubscribe())
  }, [tasks])
  const snapshot = useMemo(() => {
    let current = tasks
    return () => {
      if (tasks.some((task, index) => readRuntimeStatus(task) !== current[index].runtimeStatus)) {
        current = tasks.map((task) => ({ ...task, runtimeStatus: readRuntimeStatus(task) }))
      }
      return current
    }
  }, [tasks])
  return useSyncExternalStore(subscribe, snapshot)
}

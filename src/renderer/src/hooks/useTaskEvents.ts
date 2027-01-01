import { startTransition, useCallback, useEffect, useRef, useState } from 'react'
import { bridge } from '../api'
import type { TaskEvent } from '../../../shared/types'
import { TaskEventsCache } from './taskEventsCache'
import { TaskEventsController, type TaskEventsSource } from './taskEventsController'
import { usePermissions } from './usePermissions'

export { mergeTaskEvents } from './eventMerge'

const taskEventsSource: TaskEventsSource = {
  readSnapshot: (taskId, afterSeq) => bridge.tasks.events(taskId, afterSeq ?? 0),
  onEvent: (callback) => bridge.tasks.onEvent(callback),
  onEventsInvalidated: (callback) => bridge.tasks.onEventsInvalidated(callback),
  onSidecarStatus: (callback) => bridge.sidecar.onStatus((snapshot) => callback(snapshot.status)),
  onTaskDeleted: (callback) => bridge.tasks.onDeleted?.(callback) ?? (() => {})
}

const taskEventsCache = new TaskEventsCache()
const NO_EVENTS: TaskEvent[] = []
const cachedView = (taskId: string) => ({ taskId, events: taskEventsCache.peek(taskId)?.events ?? NO_EVENTS })

export function useTaskEvents(taskId: string) {
  const [state, setState] = useState(() => cachedView(taskId))
  const permissions = usePermissions(taskId)
  // 本次渲染就用新任务的缓存，避免先拿上一个任务的事件白算一遍
  let view = state
  if (state.taskId !== taskId) {
    view = cachedView(taskId)
    setState(view)
  }

  const taskIdRef = useRef(taskId)
  taskIdRef.current = taskId
  const controllerRef = useRef<TaskEventsController | null>(null)
  const refreshEvents = useCallback(() => {
    const controller = controllerRef.current
    if (!controller || controller.taskId !== taskIdRef.current) return Promise.resolve([])
    return controller.refresh()
  }, [])

  useEffect(() => {
    const controller = new TaskEventsController(taskId, taskEventsSource, (next, urgent) => {
      if (taskIdRef.current !== taskId) return
      const apply = () => setState((prev) => prev.taskId === taskId && prev.events === next ? prev : { taskId, events: next })
      if (urgent) apply()
      else startTransition(apply)
    }, { cache: taskEventsCache })
    controllerRef.current = controller
    void controller.load().catch(() => {})
    return () => {
      controller.dispose()
      if (controllerRef.current === controller) controllerRef.current = null
    }
  }, [taskId])

  return { events: view.events, refreshEvents, ...permissions }
}

import { contextAlertTier } from '../shared/context-usage'
import type { RelayMode } from '../shared/relay-progress'
import { buildRelayArchive, relayChain, relayEligible } from './relay-archive'
import type { Task } from '../shared/types'
import type { TaskStore, TaskExpectation } from './store'
import { relayGuardForAdvance } from './relay-watch'
import { relayHold } from './relay-gate'
import { hasPendingRelayInput } from './relay-safety'

type Store = Pick<TaskStore, 'list'> & Partial<Pick<TaskStore, 'relayArchive' | 'transaction' | 'readEvents'>>

/** An untracked first request can be checked without creating a durable project.
 * Rebuild against the transaction's own list for the final context switch. */
export function contextArchive(store: Partial<Pick<TaskStore, 'readEvents'>>, task: Task, tasks: Task[]) {
  if (!store.readEvents) return
  const byId = new Map(tasks.map(t => [t.id, t]))
  const route = relayChain(task, byId)
  if (route.gap || !route.chain.length) return
  return buildRelayArchive(route, byId, store.readEvents.bind(store))
}

export function canSwitchContext(task: Task) {
  return relayEligible(task) && task.status === 'running' && !!task.runId && !task.parked
    && !task.relayConclusion && !task.dispatchHold && !task.suspended
    && contextAlertTier(task.contextUsage) === 'critical'
}

/** Both protocols check the same facts before accepting the handoff. The
 * creation transaction checks all durable holds again. An existing successor
 * is handled by the caller before this decision. */
export function checkRelayAdvance(store: Store, task: Task, brief: string, expected: TaskExpectation,
  mode: RelayMode = 'phase', busy?: (id: string) => boolean): string | undefined {
  if (mode === 'context' && !canSwitchContext(task)) return '同阶段换会话仅适用于仍在施工且上下文已达紧张预警的执行'
  if (task.goalId || task.parentTaskId) return
  const tasks = store.list()
  const blocked = relayHold(tasks, task.id)
  if (blocked) return blocked
  if (task.parked || task.dispatchHold || task.status !== 'running' || task.runId !== expected.runId
    || task.relayControl === 'pause' || task.relayControl === 'stop') return '当前执行已失效、暂停或停放'
  if (busy?.(task.id) || tasks.some(t => t.parentTaskId === task.id && busy?.(t.id))) return '仍在等待审批或重试，请先处理'
  if (hasPendingRelayInput(task)) return '请先处理待答问题或待发送消息'
  if (!task.relayProgress && mode === 'phase' && !task.continuesFrom) return
  const archive = store.relayArchive?.(task.id) ?? (mode === 'context' && store.readEvents
    ? contextArchive(store, task, tasks) : undefined)
  if (!archive || !store.transaction) return mode === 'context' || task.relayProgress ? '施工档案不可用，请先核实' : undefined
  if (mode === 'context' && archive.gaps.length) return '施工记录不完整，请先核实会话增量'
  const guard = relayGuardForAdvance(archive, brief, mode)
  if (!task.relayProgress && guard.decision !== 'continue') return guard.reason
  if (guard.decision === 'continue' && !task.relayGuard) return
  const saved = store.transaction(tx => {
    const current = tx.get(task.id)
    if (!current || current.runId !== task.runId || current.relayProgress?.requirementVersion !== archive.progress.requirementVersion ||
      hasPendingRelayInput(current) || relayHold(tx.list(), current.id)) return false
    return !!tx.update(current.id, {
      relayGuard: guard,
      ...(guard.decision === 'pause' ? { relayControl: 'pause' as const } : {}),
      ...(guard.decision !== 'continue' ? { relayIntent: undefined } : {})
    }, expected)
  })
  if (!saved) return '当前执行或用户要求已变化，重新核对后再接力'
  if (guard.decision !== 'continue') return guard.reason
}

import type { Task } from '../shared/types'
import type { RelayTarget } from '../shared/relay-live'
import { actionsInLineage } from './relay-actions'

export const relayTarget = (t: Task): RelayTarget => ({
  taskId: t.id, runId: t.runId ?? null, requestSpanId: t.requestSpanId ?? null
})
export function matchesTarget(t: Task, target: RelayTarget) {
  return t.id === target.taskId && (t.runId ?? null) === target.runId && (t.requestSpanId ?? null) === target.requestSpanId
}

export function pendingGuidance(t: Task, targetId?: string) {
  return t.relayMessages?.some(m => m.action === 'guide' && (!m.receipts.length || m.receipts.some(r =>
    (!targetId || r.taskId === targetId) && r.state !== 'delivered' && r.state !== 'withdrawn'))) ?? false
}

export function awaitingVerification(tasks: readonly Task[], id: string) {
  if (!tasks.some(t => t.relayActions?.length)) return false
  return actionsInLineage(tasks, id).actions.some(a => a.state === 'inflight' || a.state === 'unknown')
}

export function relayHold(tasks: readonly Task[], id: string): string | undefined {
  let task = tasks.find(t => t.id === id)
  const seen = new Set<string>()
  while (task && !seen.has(task.id)) {
    seen.add(task.id)
    if (task.goalId) return
    if (task.deliveryTransferToTaskId) return '执行权已转接'
    if (task.relayControl === 'pause' || task.relayControl === 'stop' || task.relayGuard?.decision === 'pause') {
      if (task.relayProgress || task.transfer || task.relayMessages?.length || task.relayGuard) return '施工已暂停或停止'
    }
    if (pendingGuidance(task)) return '用户指导尚未全部送达，请先核对指导'
    if (task.relayMessages?.some(m => m.receipts.some(r => r.state === 'stopping'))) return '仍在等待停止回执'
    const parentId: string | undefined = task.parentTaskId
    task = parentId ? tasks.find(t => t.id === parentId) : undefined
  }
  if (awaitingVerification(tasks, id)) return '外部操作待核实，不能重放或自动推进'
}

/** A command already captured exact identities for the entire team. Avoid a
 * second, unbound cascade which could cancel a replacement run or its question. */
export function stopManagedByCommand(tasks: readonly Task[], id: string) {
  return tasks.some(t => t.relayMessages?.some(m => m.receipts.some(r => r.taskId === id && r.state === 'stopping')))
}

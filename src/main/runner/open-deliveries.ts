import type { Task } from '../../shared/types'
import { pendingDeliveryBranches } from '../../shared/workspace-delivery'
import { deliveryRepoKey, hasOpenDelivery } from '../merge-queue'
import { buildOpenDeliveriesNotice } from '../prompts/host'

/** 续聊时附带本家族未处置的交付，并提示同仓库其他任务的数量 */
export function openDeliveriesNotice(task: Task, tasks: readonly Task[]): string {
  const key = deliveryRepoKey(task)
  if (!key) return ''
  const own = []
  let otherCount = 0
  for (const item of tasks) {
    if (!hasOpenDelivery(item) || deliveryRepoKey(item) !== key) continue
    const pending = pendingDeliveryBranches(item.integration)
    const held = item.integration?.heldBranches ?? []
    if (!pending.length && !held.length) continue
    if (item.id === task.id || (task.issueId && item.issueId === task.issueId)) {
      own.push({ title: item.title, pending, held })
    } else {
      otherCount += pending.length + held.length
    }
  }
  return buildOpenDeliveriesNotice(own, otherCount)
}

// 追问队列三态撤回：仅事务确认未认领且已移除才报 removed；已受理不可删只报 accepted；
// 发送中/凭证不足/重启不明等保留原记录并报 uncertain（绝不静默删掉或绕开限制）。
import type { WithdrawalResult } from '../../../shared/contracts'
import type { PendingFollowUp, TaskEvent } from '../../../shared/types'
import { isJsonObject } from '../../persistence'
import { followUpFingerprint, isUnclaimedPendingFollowUp, matchesFollowUpEvent } from '../../pending-follow-up'
import type { TaskStore } from '../../store'

export type PendingFollowUpDisposition = 'unclaimed' | 'accepted' | 'uncertain'

export interface PendingFollowUpWithdrawalPorts {
  readonly store: Pick<TaskStore, 'transaction' | 'readEvents'>
  isDispatched(itemId: string): boolean
}

export interface PendingFollowUpWithdrawalOutcome {
  readonly result: WithdrawalResult
  readonly changed: boolean
}

/** 核验受理凭证与已落盘 user 事件是否一一对应，防缺失/伪造/篡改回执误报已受理 */
export function hasVerifiedFollowUpReceipt(
  store: Pick<TaskStore, 'readEvents'>,
  taskId: string,
  item: PendingFollowUp
): boolean {
  const receipt = item.receipt
  if (
    item.state !== 'accepted' ||
    typeof item.attemptId !== 'string' || !item.attemptId ||
    !isJsonObject(item.owner) ||
    typeof item.owner.pid !== 'number' || !Number.isSafeInteger(item.owner.pid) || item.owner.pid <= 0 ||
    typeof item.owner.instance !== 'string' || !item.owner.instance ||
    typeof item.owner.token !== 'string' || !item.owner.token ||
    typeof item.runId !== 'string' || !item.runId ||
    !receipt ||
    typeof receipt.runId !== 'string' || receipt.runId !== item.runId ||
    typeof receipt.eventId !== 'string' || !receipt.eventId ||
    !Number.isSafeInteger(receipt.eventSeq) || receipt.eventSeq <= 0 ||
    item.fingerprint !== followUpFingerprint(taskId, item)
  ) {
    return false
  }
  let event: TaskEvent | undefined
  try {
    event = store.readEvents(taskId, receipt.eventSeq - 1, 1)[0]
  } catch {
    return false
  }
  return event?.seq === receipt.eventSeq && event.eventId === receipt.eventId && matchesFollowUpEvent(item, event)
}

/** 判定单条待发送消息的撤回处置态：仅干净未认领返回 unclaimed，其余均不可删除 */
export function classifyPendingFollowUp(
  store: Pick<TaskStore, 'readEvents'>,
  taskId: string,
  item: PendingFollowUp
): PendingFollowUpDisposition {
  if (isUnclaimedPendingFollowUp(item)) return 'unclaimed'
  if (item.state === 'accepted' && hasVerifiedFollowUpReceipt(store, taskId, item)) return 'accepted'
  return 'uncertain'
}

function singleUncertainError(item: PendingFollowUp): string {
  if (item.state === 'claimed') return '该消息已被认领等待发送，状态未确认，已保留记录不可删除'
  if (item.state === 'sending') return '该消息正在发送中，结果尚未确认，已保留记录不可删除'
  if (item.state === 'accepted') return '该消息的受理回执校验未通过，结果尚不明朗，已保留记录不可删除；请核实状态'
  return '该消息发送结果不明，已保留记录不可删除；请核实运行状态后手动重试'
}

function batchBlockedOutcome(counts: { unclaimed: number; accepted: number; uncertain: number; hasInFlight: boolean }): PendingFollowUpWithdrawalOutcome {
  if (counts.uncertain > 0) {
    const error = counts.accepted > 0
      ? '队列含状态不明与已由宿主受理的消息，未执行清空；请核实不明消息，已受理消息需走协议取消'
      : counts.hasInFlight
        ? '队列含发送中或认领中的消息，结果尚未确认，已保留全部记录未执行清空'
        : '队列含发送结果不明的消息，已保留全部记录未执行清空；请核实状态后手动重试'
    return { result: { ok: false, withdrawal: 'uncertain', error }, changed: false }
  }
  const error = counts.unclaimed > 0
    ? '队列含已由宿主受理的消息，整队清空已拒绝并保留全部记录；已受理消息需走协议取消，可逐条移除未发送项'
    : '队列消息已由宿主受理，不可删除；如需终止请走协议取消'
  return {
    result: { ok: false, withdrawal: 'accepted', code: 'pending_followup_already_sent', error },
    changed: false
  }
}

/**
 * 事务内执行三态撤回（单条或整队清空）：
 * - removed：仅确认全部目标均未认领且事务写入确认移除（含空队列清空幂等）时返回 ok:true；
 * - accepted：已由宿主受理（含已验证回执或已自动发出记录），不可通过删队撤回，只告知需走协议取消；
 * - uncertain：认领/发送中、回执校验失败、重启不明等，一律保留记录返回 ok:false。
 */
export function withdrawPendingFollowUp(
  ports: PendingFollowUpWithdrawalPorts,
  taskId: string,
  itemId?: string
): PendingFollowUpWithdrawalOutcome {
  return ports.store.transaction((tx) => {
    const current = tx.get(taskId)
    if (!current) return { result: { ok: false, error: '任务不存在' }, changed: false }
    const queue = current.pendingFollowUps ?? []

    if (itemId === undefined) {
      if (!queue.length) return { result: { ok: true, withdrawal: 'removed' }, changed: false }
      const counts = { unclaimed: 0, accepted: 0, uncertain: 0, hasInFlight: false }
      for (const entry of queue) {
        const disposition = classifyPendingFollowUp(ports.store, taskId, entry)
        counts[disposition]++
        if (entry.state === 'claimed' || entry.state === 'sending') counts.hasInFlight = true
      }
      if (counts.uncertain > 0 || counts.accepted > 0) return batchBlockedOutcome(counts)
      const updated = tx.update(taskId, { pendingFollowUps: undefined })
      if (!updated || (updated.pendingFollowUps?.length ?? 0) > 0) {
        return { result: { ok: false, withdrawal: 'uncertain', error: '更新待发送队列失败，无法确认队列已清空' }, changed: false }
      }
      return { result: { ok: true, withdrawal: 'removed' }, changed: true }
    }

    const index = queue.findIndex((entry) => entry.id === itemId)
    if (index < 0) {
      const alreadySent = ports.isDispatched(itemId)
      return {
        result: alreadySent
          ? { ok: false, withdrawal: 'accepted', code: 'pending_followup_already_sent', error: '该消息已自动发出' }
          : { ok: false, withdrawal: 'uncertain', code: 'pending_followup_not_found', error: '待发送消息不存在或已被发送' },
        changed: false
      }
    }

    const target = queue[index]
    const disposition = classifyPendingFollowUp(ports.store, taskId, target)
    if (disposition === 'accepted') {
      return {
        result: {
          ok: false,
          withdrawal: 'accepted',
          code: 'pending_followup_already_sent',
          error: '该消息已由宿主受理，不可删除；如需终止请走协议取消'
        },
        changed: false
      }
    }
    if (disposition === 'uncertain') {
      return {
        result: { ok: false, withdrawal: 'uncertain', error: singleUncertainError(target) },
        changed: false
      }
    }

    const next = queue.slice()
    next.splice(index, 1)
    const updated = tx.update(taskId, { pendingFollowUps: next.length ? next : undefined })
    if (!updated || updated.pendingFollowUps?.some((entry) => entry.id === itemId)) {
      return { result: { ok: false, withdrawal: 'uncertain', error: '更新待发送队列失败，无法确认条目已删除' }, changed: false }
    }
    return { result: { ok: true, withdrawal: 'removed' }, changed: true }
  })
}

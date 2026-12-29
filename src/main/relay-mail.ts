// Run-bound relay mailbox. Only the current team can read or acknowledge its mail.
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { RelayMessage, RelayTarget } from '../shared/relay-live'
import type { Task } from '../shared/types'
import type { RunClaim } from './execution/identity'
import { sameExecutionOwner, type TaskStore } from './store'

type Store = Pick<TaskStore, 'transaction'>
type Result = { ok: true; messages: RelayMessage[]; requirementVersion?: number; deduped?: boolean } | { ok: false; error: string }
const target = (t: Task): RelayTarget => ({ taskId: t.id, runId: t.runId ?? null, requestSpanId: t.requestSpanId ?? null })
const matches = (a: RelayTarget, b: RelayTarget) => a.taskId === b.taskId && a.runId === b.runId && a.requestSpanId === b.requestSpanId

/** 当前运行可收的信件范围。读取、确认与等待唤醒共用这一条规则：
 * 规则不一致时，等待会被一封读不出来的信反复唤醒。 */
export function relayMailbox(get: (id: string) => Task | undefined, actor: Task): { root: Task; version: number; eligible: (m: RelayMessage) => boolean } | undefined {
  if (actor.status !== 'running' || !actor.runId || actor.suppressIssue || actor.investigation) return
  let root = actor
  const seen = new Set<string>()
  while (root.parentTaskId) {
    if (seen.has(root.id)) return
    seen.add(root.id)
    const parent = get(root.parentTaskId)
    if (!parent || parent.status !== 'running' || !parent.runId || effectiveDelegateOwner(root) !== parent.runId || parent.deliveryTransferToTaskId) return
    root = parent
  }
  if (root.relayControl === 'pause' || root.relayControl === 'stop' || root.deliveryTransferToTaskId) return
  const version = root.relayProgress?.requirementVersion ?? 1
  const actorTarget = target(actor)
  const rootTarget = target(root)
  const eligible = (m: RelayMessage) => {
    if (m.requirementVersion !== version) return false
    if (m.action === 'guide') {
      if (!matches(m, rootTarget)) return false
    } else if (m.action === 'blocker' || m.action === 'finding') {
      const source = get(m.taskId)
      if (!source || source.parentTaskId !== actor.id || effectiveDelegateOwner(source) !== actor.runId || !matches(m, target(source))) return false
    } else return false
    return m.receipts.some(r => r.state === 'queued' && matches(r, actorTarget))
  }
  return { root, version, eligible }
}

/** Read or explicitly acknowledge individual message IDs; reading alone never marks delivery. */
export function readRelayMail(store: Store, claim: RunClaim, ackIds: string[] = []): Result {
  return store.transaction(tx => {
    const actor = tx.get(claim.taskId)
    if (!actor || actor.runId !== claim.runId || !sameExecutionOwner(actor.executionOwner, claim.owner)) return { ok: false, error: 'Relay identity or message is invalid' }
    const mailbox = relayMailbox(id => tx.get(id), actor)
    if (!mailbox) return { ok: false, error: 'Relay identity or message is invalid' }
    const { root, version, eligible } = mailbox
    const actorTarget = target(actor)
    const messages = (root.relayMessages ?? []).filter(eligible).sort((a, b) => Number(b.action === 'guide') - Number(a.action === 'guide'))
    const ids = new Set(ackIds)
    if (messages.some(m => ids.has(m.id))) {
      const now = Date.now()
      const updated = (root.relayMessages ?? []).map(m => eligible(m) && ids.has(m.id) ? { ...m, receipts: m.receipts.map(r => r.state === 'queued' && matches(r, actorTarget) ? { ...r, state: 'delivered' as const, at: now } : r) } : m)
      if (!tx.update(root.id, { relayMessages: updated })) return { ok: false, error: 'Relay identity or message is invalid' }
    }
    return { ok: true, messages, requirementVersion: version }
  })
}

/** A worker can only report to its current direct leader; the caller supplies no source identity. */
export function reportRelayProgress(store: Store, claim: RunClaim, input: { id: string; action: 'blocker' | 'finding'; content: string; requirementVersion: number }): Result {
  if (!input.id.trim() || input.id.length > 200 || !input.content.trim() || input.content.length > 4000 || !['blocker', 'finding'].includes(input.action)) return { ok: false, error: 'Relay identity or message is invalid' }
  return store.transaction(tx => {
    const actor = tx.get(claim.taskId)
    if (!actor || actor.status !== 'running' || actor.runId !== claim.runId || !sameExecutionOwner(actor.executionOwner, claim.owner) || !actor.parentTaskId || actor.suppressIssue || actor.investigation) return { ok: false, error: 'Relay identity or message is invalid' }
    const leader = tx.get(actor.parentTaskId)
    if (!leader || leader.status !== 'running' || !leader.runId || effectiveDelegateOwner(actor) !== leader.runId || leader.deliveryTransferToTaskId) return { ok: false, error: 'Relay identity or message is invalid' }
    let root = leader
    const seen = new Set<string>([actor.id])
    while (root.parentTaskId) {
      if (seen.has(root.id)) return { ok: false, error: 'Relay identity or message is invalid' }
      seen.add(root.id)
      const parent = tx.get(root.parentTaskId)
      if (!parent || parent.status !== 'running' || !parent.runId || effectiveDelegateOwner(root) !== parent.runId || parent.deliveryTransferToTaskId) return { ok: false, error: 'Relay identity or message is invalid' }
      root = parent
    }
    const version = root.relayProgress?.requirementVersion ?? 1
    if (root.relayControl === 'pause' || root.relayControl === 'stop') return { ok: false, error: '已暂停或停止，不接受旧运行上报' }
    if (input.requirementVersion !== version) return { ok: false, error: 'Requirement revision has changed' }
    const previous = (root.relayMessages ?? []).find(m => m.id === input.id)
    if (previous) {
      if (previous.action !== input.action || previous.content !== input.content || previous.requirementVersion !== version || !matches(previous, target(actor)) || !previous.receipts.some(r => matches(r, target(leader)))) return { ok: false, error: '消息 ID 已被其他内容或运行占用' }
      return { ok: true, messages: [previous], deduped: true }
    }
    const at = Date.now()
    const message: RelayMessage = { ...target(actor), id: input.id, action: input.action, content: input.content, requirementVersion: version, at, receipts: [{ ...target(leader), state: 'queued', at }] }
    if (!tx.update(root.id, { relayMessages: [...(root.relayMessages ?? []), message] })) return { ok: false, error: 'Relay identity or message is invalid' }
    return { ok: true, messages: [message] }
  })
}

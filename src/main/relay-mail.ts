// Run-bound relay mailbox. Only the current team can read or acknowledge its mail.
import { effectiveDelegateOwner } from '../shared/dispatch-identity'
import type { RelayMessage, RelayTarget } from '../shared/relay-live'
import type { Task } from '../shared/types'
import type { RunClaim } from './execution/identity'
import { sameExecutionOwner, type TaskStore } from './store'

type Store = Pick<TaskStore, 'transaction'>
type Result = { ok: true; messages: RelayMessage[]; requirementVersion?: number } | { ok: false; error: string }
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
  // 只投递用户指导。旧版队员中途上报的记录仍可查看，不再送进回合
  const eligible = (m: RelayMessage) => m.action === 'guide' && m.requirementVersion === version && matches(m, rootTarget)
    && m.receipts.some(r => r.state === 'queued' && matches(r, actorTarget))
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
    const messages = (root.relayMessages ?? []).filter(eligible)
    const ids = new Set(ackIds)
    if (messages.some(m => ids.has(m.id))) {
      const now = Date.now()
      const updated = (root.relayMessages ?? []).map(m => eligible(m) && ids.has(m.id) ? { ...m, receipts: m.receipts.map(r => r.state === 'queued' && matches(r, actorTarget) ? { ...r, state: 'delivered' as const, at: now } : r) } : m)
      if (!tx.update(root.id, { relayMessages: updated })) return { ok: false, error: 'Relay identity or message is invalid' }
    }
    return { ok: true, messages, requirementVersion: version }
  })
}

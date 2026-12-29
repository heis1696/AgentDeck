import type { RequestSpanStamp } from '../../shared/dispatch-identity'
import type { RelayInputOrigin } from '../../shared/relay-progress'
import type { TaskEvent } from '../../shared/types'
import type { TaskExpectation, TaskStore } from '../store'
import { relayControl, relayEligible } from '../relay-archive'

/** Hosts also record reminders in user-shaped bubbles. Classify at the call
 * site while the sender is known, including prompts generated for successors. */
export function recordRelayInput(store: TaskStore, push: (id: string, event: TaskEvent) => void,
  id: string, text: string, expected: TaskExpectation = {}, requestSpan?: RequestSpanStamp, origin: RelayInputOrigin = 'initial', eventId?: string) {
  const task = store.get(id)
  const relayOrigin = !task || !relayEligible(task) || (origin === 'initial' && task.continuesFrom) ? 'system' : origin
  const event: Omit<TaskEvent, 'seq'> = { ts: Date.now(), kind: 'user', text,
    ...(eventId ? { eventId } : {}),
    ...(expected.runId ? { execution: { runId: expected.runId } } : {}),
    ...(requestSpan || relayOrigin === 'user' || task?.relayProgress
      ? { data: { relayOrigin, ...(requestSpan ? { requestSpan } : {}) } }
      : relayOrigin === 'system' ? { type: 'agentdeck.system-input' } : {}) }
  const control = relayOrigin === 'user' ? relayControl(text) : undefined
  const full = relayOrigin === 'user' && (control || task?.relayProgress || task?.continuousRelay)
    ? store.transaction(tx => {
      const current = tx.get(id)
      if (!current || current.deliveryTransferToTaskId) return null
      const appended = tx.appendEvent(id, event, expected)
      if (appended) tx.update(id, { relayControl: control ?? current.relayControl,
        ...(control === 'enable' ? { continuousRelay: true } : {}) }, expected)
      return appended
    })
    : store.appendEvent(id, event, expected)
  if (full) push(id, full)
  return full
}

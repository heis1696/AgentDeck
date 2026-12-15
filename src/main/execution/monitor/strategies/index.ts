import type { MonitorBudgets, MonitorSnapshot, StrategyEffect } from '../monitor'
import type { MonitorKind, MonitorLiveness, MonitorSignal, MonitorTargetOutcome } from '../monitor-signal'

export interface MonitorClassification { liveness: MonitorLiveness; targetOutcome?: MonitorTargetOutcome; terminal?: boolean; inactive?: boolean }
export interface MonitorStrategy {
  readonly kind: MonitorKind
  accepts(signal: MonitorSignal): boolean
  interpret(signal: MonitorSignal, snapshot: MonitorSnapshot): StrategyEffect | undefined
  classify(facts: unknown, snapshot: MonitorSnapshot): MonitorClassification
  budgets(snapshot: MonitorSnapshot): MonitorBudgets
}
export function applicableBudgets(snapshot: MonitorSnapshot): MonitorBudgets {
  const { totalMs, idleMs, unknownMs, evidenceTtlMs, quietMs, stallMs, heartbeatMs } = snapshot.budgets
  if (snapshot.liveness === 'alive') return { totalMs, evidenceTtlMs, quietMs, stallMs, heartbeatMs }
  if (snapshot.liveness === 'dead') return { totalMs, idleMs, heartbeatMs }
  return { totalMs, unknownMs, quietMs, stallMs, heartbeatMs }
}
const record = (facts: unknown): Record<string, unknown> => facts && typeof facts === 'object' ? facts as Record<string, unknown> : {}
const outcome = (value: unknown): MonitorTargetOutcome | undefined => value === 'unknown' || value === 'running' || value === 'succeeded' || value === 'failed' || value === 'lost' ? value : undefined
const liveness = (value: unknown): MonitorLiveness => value === 'alive' || value === 'dead' ? value : 'unknown'
const classify = (facts: unknown): MonitorClassification => {
  const data = record(facts)
  return { liveness: liveness(data.liveness), targetOutcome: outcome(data.outcome), terminal: data.terminal === true, inactive: data.callerActive === false }
}
const terminal = (signal: MonitorSignal): StrategyEffect | undefined => signal.outcome ? { terminal: { outcome: signal.outcome, evidence: signal.evidence ?? 'target-result' } } : undefined
const base = (kind: MonitorKind, interpret: MonitorStrategy['interpret'], classifyFacts: MonitorStrategy['classify'] = classify): MonitorStrategy => ({ kind, accepts: (signal) => !signal.target || signal.target.type === kind, interpret, classify: classifyFacts, budgets: applicableBudgets })

export const childTaskStrategy = base('child-task', (signal) => {
  if (signal.kind === 'terminal') return terminal(signal)
  if (signal.kind === 'progress' && signal.fingerprint !== undefined) return { progress: { fingerprint: signal.fingerprint } }
  if (signal.kind === 'lease') return { lease: true }
  if (signal.kind === 'evidence' && (signal.evidence === 'target-status' || signal.evidence === 'target-result' || signal.evidence === 'process-identity')) return { evidence: signal.evidence }
  return undefined
}, (facts) => {
  const data = record(facts)
  const status = data.status
  const settled = data.settled === true || status === 'done' || status === 'failed' || status === 'cancelled'
  return { liveness: liveness(data.ownerState), terminal: settled, targetOutcome: status === 'done' ? 'succeeded' : status === 'failed' || status === 'cancelled' ? 'failed' : outcome(data.outcome) ?? (settled ? 'lost' : undefined), inactive: data.callerActive === false }
})
export const dispatchAckStrategy = base('dispatch-ack', (signal) => signal.kind === 'evidence' && signal.evidence === 'target-result' ? { terminal: { outcome: signal.outcome ?? 'succeeded', evidence: 'target-result' } } : signal.kind === 'terminal' ? terminal(signal) : undefined)

// Running is pushed only at registration; silence has no updates. The 60-second
// resourceSample is transport, not task evidence. backgroundBashOutput is a
// same-instance protocol request and may only be sampled in enforce mode.
export const backgroundTaskStrategy = base('background-task', (signal) => {
  if (signal.kind === 'terminal' || signal.evidence === 'target-result' || signal.evidence === 'exit') return terminal(signal)
  if (signal.kind === 'evidence' && (signal.evidence === 'target-status' || signal.evidence === 'target-query')) return { evidence: signal.evidence }
  return undefined
})
// Attributed messages and tool phases establish turn evidence; transport alone does not.
export const turnStrategy = base('turn', (signal) => {
  if (signal.kind === 'terminal') return terminal(signal)
  if (signal.kind === 'evidence' && signal.evidence === 'tool-phase') return { evidence: signal.evidence, ...(signal.detail ? { progress: { fingerprint: signal.detail } } : {}) }
  if (signal.kind === 'evidence' && signal.evidence === 'attributed-message') return { evidence: signal.evidence }
  if (signal.kind === 'progress' && signal.fingerprint !== undefined) return { progress: { fingerprint: signal.fingerprint } }
  return undefined
})
export const toolCallStrategy = base('tool-call', (signal, snapshot) => {
  if (signal.kind === 'terminal') return terminal(signal)
  if (signal.kind !== 'evidence' || signal.evidence !== 'tool-phase' || !signal.detail) return undefined
  const parts = signal.detail.split(':')
  if (parts[0] !== snapshot.target.id) return undefined
  if (parts[1] === 'result' || parts[1] === 'completed' || parts[1] === 'failed') return { terminal: { outcome: parts[1] === 'failed' ? 'failed' : 'succeeded', evidence: 'tool-phase' } }
  return { evidence: 'tool-phase', progress: { fingerprint: signal.detail } }
})
export const builtInStrategies: Partial<Record<MonitorKind, MonitorStrategy>> = { 'child-task': childTaskStrategy, 'dispatch-ack': dispatchAckStrategy, 'background-task': backgroundTaskStrategy, turn: turnStrategy, 'tool-call': toolCallStrategy }

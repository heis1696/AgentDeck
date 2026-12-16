import type { MonitorBudgets, MonitorSnapshot, StrategyEffect } from '../monitor'
import type { MonitorKind, MonitorLiveness, MonitorSignal, MonitorTargetOutcome } from '../monitor-signal'

export interface MonitorClassification { liveness: MonitorLiveness; authoritativeState?: boolean; targetOutcome?: MonitorTargetOutcome; terminal?: boolean; inactive?: boolean; wake?: 'wake-condition' | 'manual-complete'; targetRunId?: string }
export interface MonitorStrategy {
  readonly kind: MonitorKind
  accepts(signal: MonitorSignal): boolean
  interpret(signal: MonitorSignal, snapshot: MonitorSnapshot): StrategyEffect | undefined
  classify(facts: unknown, snapshot: MonitorSnapshot): MonitorClassification
  budgets(snapshot: MonitorSnapshot): MonitorBudgets
}
export function applicableBudgets(snapshot: MonitorSnapshot): MonitorBudgets {
  const { totalMs, idleMs, unknownMs, evidenceTtlMs, quietMs, stallMs, heartbeatMs, pollMs } = snapshot.budgets
  if (snapshot.liveness === 'alive') return { totalMs, evidenceTtlMs, quietMs, stallMs, heartbeatMs, pollMs }
  if (snapshot.liveness === 'dead') return { totalMs, idleMs, heartbeatMs, pollMs }
  return { totalMs, unknownMs, quietMs, stallMs, heartbeatMs, pollMs }
}
const record = (facts: unknown): Record<string, unknown> => facts && typeof facts === 'object' ? facts as Record<string, unknown> : {}
const outcome = (value: unknown): MonitorTargetOutcome | undefined => value === 'unknown' || value === 'running' || value === 'succeeded' || value === 'failed' || value === 'lost' ? value : undefined
const liveness = (value: unknown): MonitorLiveness => value === 'alive' || value === 'dead' ? value : 'unknown'
const wakeReason = (value: unknown): 'wake-condition' | 'manual-complete' | undefined => value === 'wake-condition' || value === 'manual-complete' ? value : undefined
const classify = (facts: unknown): MonitorClassification => {
  const data = record(facts)
  return {
    liveness: liveness(data.liveness),
    targetOutcome: outcome(data.outcome),
    terminal: data.terminal === true,
    inactive: data.callerActive === false,
    ...(wakeReason(data.wake) ? { wake: wakeReason(data.wake) } : {}),
    ...(typeof data.targetRunId === 'string' ? { targetRunId: data.targetRunId } : {})
  }
}
const terminal = (signal: MonitorSignal): StrategyEffect | undefined => {
  if (!signal.outcome) return undefined
  const targetRunId = signal.targetRunId ?? signal.target?.runId
  return { terminal: { outcome: signal.outcome, evidence: signal.evidence ?? 'target-result', ...(targetRunId === undefined ? {} : { targetRunId }) } }
}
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
  const wake = wakeReason(data.wake) ?? (data.woken === true ? 'wake-condition' : undefined)
  return {
    liveness: liveness(data.ownerState),
    terminal: settled,
    targetOutcome: status === 'done' ? 'succeeded' : status === 'failed' || status === 'cancelled' ? 'failed' : outcome(data.outcome) ?? (settled ? 'lost' : undefined),
    inactive: data.callerActive === false,
    ...(wake ? { wake } : {}),
    ...(typeof data.targetRunId === 'string' ? { targetRunId: data.targetRunId } : {})
  }
})
export const dispatchAckStrategy = base('dispatch-ack', (signal) => signal.kind === 'evidence' && signal.evidence === 'target-result' ? { terminal: { outcome: signal.outcome ?? 'succeeded', evidence: 'target-result' } } : signal.kind === 'terminal' ? terminal(signal) : undefined)

// Running is pushed only at registration; silence has no updates. The 60-second
// resourceSample is transport, not task evidence. backgroundBashOutput is a
// same-instance protocol request and may only be sampled in enforce mode.
export const backgroundTaskStrategy = base('background-task', (signal) => {
  if (signal.kind === 'terminal' || signal.evidence === 'target-result' || signal.evidence === 'exit') return terminal(signal)
  if (signal.kind === 'progress' && signal.fingerprint !== undefined) {
    const evidence = signal.evidence === 'target-status' || signal.evidence === 'target-query' ? signal.evidence : undefined
    return {
      progress: { fingerprint: signal.fingerprint },
      ...(evidence ? { evidence } : {}),
      ...(signal.outcome === 'running' && evidence ? { targetRunning: true } : {})
    }
  }
  if (signal.kind === 'evidence' && signal.evidence === 'target-query' && signal.outcome === 'unknown') {
    // 查询撤销历史 running 证据（如回报终态/非 running 状态）：只收敛聚合 liveness/targetOutcome，绝不刷新 lastEvidenceAt
    return {
      syncState: {
        liveness: signal.detail === 'alive' ? 'alive' : 'unknown',
        targetOutcome: 'unknown'
      }
    }
  }
  if (signal.kind === 'evidence' && (signal.evidence === 'target-status' || signal.evidence === 'target-query')) {
    return {
      evidence: signal.evidence,
      ...(signal.outcome === 'running' ? { targetRunning: true } : {})
    }
  }
  return undefined
}, (facts) => {
  const baseResult = classify(facts)
  const data = record(facts)
  return data.authoritativeState === true ? { ...baseResult, authoritativeState: true } : baseResult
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
  const sep = signal.detail.lastIndexOf(':')
  if (sep <= 0) return undefined
  const id = signal.detail.slice(0, sep)
  const phase = signal.detail.slice(sep + 1)
  if (id !== snapshot.target.id) return undefined
  if (phase === 'result' || phase === 'completed' || phase === 'failed') return { terminal: { outcome: phase === 'failed' ? 'failed' : 'succeeded', evidence: 'tool-phase' } }
  return { evidence: 'tool-phase', progress: { fingerprint: signal.detail } }
})
export const builtInStrategies: Partial<Record<MonitorKind, MonitorStrategy>> = { 'child-task': childTaskStrategy, 'dispatch-ack': dispatchAckStrategy, 'background-task': backgroundTaskStrategy, turn: turnStrategy, 'tool-call': toolCallStrategy }

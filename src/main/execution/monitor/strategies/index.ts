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

// Structured checkout progress fingerprint: `checkout:<phase>:<percent>:<done>/<total>`
const CHECKOUT_FINGERPRINT_RE = /^checkout:([^:]*):(\d+):(\d+)\/(\d+)$/

function parseCheckoutFingerprint(fingerprint: string | undefined): { phase: string; percent: number; done: number; total: number } | undefined {
  if (!fingerprint) return undefined
  const match = CHECKOUT_FINGERPRINT_RE.exec(fingerprint)
  if (!match) return undefined
  const percent = Number.parseInt(match[2], 10)
  const done = Number.parseInt(match[3], 10)
  const total = Number.parseInt(match[4], 10)
  if (!Number.isFinite(percent) || !Number.isFinite(done) || !Number.isFinite(total)) return undefined
  if (total <= 0 || percent < 0 || percent > 100 || done < 0 || done > total) return undefined
  return { phase: match[1].trim() || 'Updating files', percent, done, total }
}

/**
 * 建工作树适用预算（I03/I04/I16）：
 * - 零单调进展前：不活动截止固定为 startedAt + unknownMs（初始 process-identity 只建立存活，不顺延截止）；
 * - 收到单调进展后：不活动截止 = max(startedAt + unknownMs, lastProgressAt + (stallMs ?? unknownMs))，
 *   绝不缩短初始基础预算（I03），且始终受 totalMs 绝对硬上限约束；
 * - 暂停期间 startedAt / lastProgressAt / lastEvidenceAt 整体顺延，差值保持暂停冻结语义。
 */
export function worktreeBuildApplicableBudgets(snapshot: MonitorSnapshot): MonitorBudgets {
  const raw = snapshot.budgets
  const baseMs = raw.unknownMs
  if (baseMs === undefined) return applicableBudgets(snapshot)
  const evidenceAt = Math.max(snapshot.startedAt, snapshot.lastEvidenceAt ?? snapshot.startedAt)
  const desiredAt = snapshot.lastProgressAt !== undefined
    ? Math.max(snapshot.startedAt + baseMs, snapshot.lastProgressAt + (raw.stallMs ?? baseMs))
    : snapshot.startedAt + baseMs
  const effectiveWindow = Math.max(0, desiredAt - evidenceAt)
  if (snapshot.liveness === 'alive') {
    const ttlMs = raw.evidenceTtlMs !== undefined
      ? Math.min(Math.max(1, raw.evidenceTtlMs), Math.max(1, effectiveWindow))
      : Math.max(1, effectiveWindow)
    return {
      totalMs: raw.totalMs,
      evidenceTtlMs: ttlMs,
      quietMs: raw.quietMs,
      stallMs: raw.stallMs,
      heartbeatMs: raw.heartbeatMs,
      pollMs: raw.pollMs
    }
  }
  if (snapshot.liveness === 'dead') {
    return { totalMs: raw.totalMs, idleMs: raw.idleMs, heartbeatMs: raw.heartbeatMs, pollMs: raw.pollMs }
  }
  return {
    totalMs: raw.totalMs,
    unknownMs: effectiveWindow,
    quietMs: raw.quietMs,
    stallMs: raw.stallMs,
    heartbeatMs: raw.heartbeatMs,
    pollMs: raw.pollMs
  }
}

// Worktree build: initial process-identity establishes liveness without extending the base deadline;
// only strictly monotonic checkout-progress fingerprints advance progress and extend up to totalMs.
// Repeated/regressive progress text and heartbeats never extend the budget (I03/I04/I05/I16).
export const worktreeBuildStrategy: MonitorStrategy = {
  kind: 'worktree-build',
  accepts: (signal) => !signal.target || signal.target.type === 'worktree-build',
  interpret(signal, snapshot) {
    if (signal.kind === 'terminal' || signal.evidence === 'exit') {
      return terminal(signal)
    }
    if ((signal.kind === 'progress' || (signal.kind === 'evidence' && signal.evidence === 'checkout-progress')) && signal.fingerprint !== undefined) {
      let phaseWatermark: { phase: string; percent: number; done: number } | undefined
      if (signal.fingerprint.startsWith('checkout:')) {
        const next = parseCheckoutFingerprint(signal.fingerprint)
        if (!next) return undefined
        // 纯记录级每阶段高水位（存于 Monitor.state.progressWatermarks，随记录生命周期自然回收，零全局表淘汰/泄漏）
        const prev = snapshot.progressWatermarks?.[next.phase]
        if (prev && next.done <= prev.done && next.percent <= prev.percent) {
          return undefined
        }
        phaseWatermark = { phase: next.phase, percent: next.percent, done: next.done }
      }
      const evidence = signal.evidence === 'progress' ? 'progress' : 'checkout-progress'
      return {
        progress: { fingerprint: signal.fingerprint, ...(phaseWatermark ? { phaseWatermark } : {}) },
        evidence,
        targetRunning: true
      }
    }
    if (signal.kind === 'evidence' && signal.evidence === 'process-identity') {
      // 仅首次子进程身份建立初始存活（liveness:'alive'）；重复 PID 存在绝不反复刷新 lastEvidenceAt 续命（§5.4）
      if (snapshot.lastEvidenceAt !== undefined) return undefined
      return { evidence: 'process-identity', targetRunning: true }
    }
    return undefined
  },
  classify: (facts) => {
    const baseResult = classify(facts)
    const data = record(facts)
    return data.authoritativeState === true ? { ...baseResult, authoritativeState: true } : baseResult
  },
  budgets: worktreeBuildApplicableBudgets
}

// External process (read-only identity/exit classification, no extra polling — §5.4 / §6).
export const externalProcessStrategy = base('external-process', (signal) => {
  if (signal.kind === 'terminal' || signal.evidence === 'exit') return terminal(signal)
  if (signal.kind === 'evidence' && signal.evidence === 'process-identity') {
    return { evidence: 'process-identity', ...(signal.outcome === 'running' ? { targetRunning: true } : {}) }
  }
  if (signal.kind === 'progress' && signal.fingerprint !== undefined) return { progress: { fingerprint: signal.fingerprint } }
  return undefined
})

export const builtInStrategies: Partial<Record<MonitorKind, MonitorStrategy>> = {
  'child-task': childTaskStrategy,
  'dispatch-ack': dispatchAckStrategy,
  'background-task': backgroundTaskStrategy,
  turn: turnStrategy,
  'tool-call': toolCallStrategy,
  'worktree-build': worktreeBuildStrategy,
  'external-process': externalProcessStrategy
}

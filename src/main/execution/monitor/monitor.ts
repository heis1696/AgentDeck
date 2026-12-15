import type { MonitorEvidenceKind, MonitorExit, MonitorIdentity, MonitorKind, MonitorLiveness, MonitorProgress, MonitorReasonCode, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'

export interface MonitorBudgets { totalMs?: number; idleMs?: number; unknownMs?: number; evidenceTtlMs?: number; quietMs?: number; stallMs?: number; heartbeatMs?: number }
export interface MonitorEnd { exit: MonitorExit; reasonCode: MonitorReasonCode; endedBy: 'target' | 'caller' | 'manager' | 'ownership'; liveness: MonitorLiveness; progress: MonitorProgress; targetOutcome: MonitorTargetOutcome; elapsedMs: number; atWall: number; evidenceKind: MonitorEvidenceKind }
export interface StrategyEffect { evidence?: MonitorEvidenceKind; progress?: { fingerprint: string }; terminal?: { outcome: MonitorTargetOutcome; evidence: MonitorEvidenceKind }; wake?: 'wake-condition' | 'manual-complete'; lease?: boolean }
export interface MonitorState {
  lifecycle: 'open' | 'paused' | 'ended'; liveness: MonitorLiveness; progress: MonitorProgress
  startedAt: number; lastProgressAt?: number; lastEvidenceAt?: number; lastTransportAt?: number; lastReportedAt?: number; lastLeaseAt?: number; pausedAt?: number; pausedTotalMs: number
  monitorId: string; kind: MonitorKind; hostInstanceId: string; identity: MonitorIdentity; target: MonitorTargetRef; ownerToken?: string; authority: 'owner' | 'observer'; waitsOn?: string
  budgets: MonitorBudgets; revision: number; transitionSeq: number; progressFingerprint?: string; end?: MonitorEnd; targetOutcome: MonitorTargetOutcome; evidenceKind: MonitorEvidenceKind; idleDeadline?: number
  delivered: boolean; lateTargetOutcome?: MonitorTargetOutcome; signalsAccepted: number; signalsIgnored: number; heartbeatCount: number; traceDropped: number
}
export type MonitorSnapshot = Readonly<Omit<MonitorState, 'identity' | 'target' | 'budgets' | 'end'>> & { readonly identity: Readonly<MonitorIdentity>; readonly target: Readonly<MonitorTargetRef>; readonly budgets: Readonly<MonitorBudgets>; readonly end?: Readonly<MonitorEnd> }
export const isTerminalOutcome = (outcome: MonitorTargetOutcome | undefined): boolean => outcome === 'succeeded' || outcome === 'failed' || outcome === 'lost'

export class Monitor {
  readonly state: MonitorState
  private lateTaken = false
  constructor(init: Pick<MonitorState, 'monitorId' | 'kind' | 'hostInstanceId' | 'identity' | 'target' | 'startedAt' | 'authority' | 'budgets'> & Partial<Pick<MonitorState, 'ownerToken' | 'waitsOn'>>) {
    this.state = { ...init, identity: { ...init.identity }, target: { ...init.target }, budgets: { ...init.budgets }, lifecycle: 'open', liveness: 'unknown', progress: 'quiet', pausedTotalMs: 0, revision: 0, transitionSeq: 0, targetOutcome: 'unknown', evidenceKind: 'none', delivered: false, signalsAccepted: 0, signalsIgnored: 0, heartbeatCount: 0, traceDropped: 0 }
  }
  snapshot(): MonitorSnapshot {
    const state = this.state
    return Object.freeze({ ...state, identity: Object.freeze({ ...state.identity }), target: Object.freeze({ ...state.target }), budgets: Object.freeze({ ...state.budgets }), end: state.end ? Object.freeze({ ...state.end }) : undefined })
  }
  apply(effect: StrategyEffect, now: number): 'accepted' | 'ignored' {
    const state = this.state
    if (state.lifecycle === 'ended') return 'ignored'
    if (state.liveness === 'dead' && effect.terminal?.outcome === 'succeeded') return 'ignored'
    if (effect.progress && effect.progress.fingerprint === state.progressFingerprint && !effect.evidence && !effect.terminal && !effect.lease && !effect.wake) return 'ignored'
    if (effect.progress && effect.progress.fingerprint !== state.progressFingerprint) {
      state.progressFingerprint = effect.progress.fingerprint
      state.lastProgressAt = now
      state.lastEvidenceAt = now
      state.progress = 'advancing'
    }
    if (effect.evidence && !['platform-heartbeat', 'transport', 'lease', 'none'].includes(effect.evidence)) {
      state.lastEvidenceAt = now
      state.evidenceKind = effect.evidence
      if (state.liveness === 'unknown') state.liveness = 'alive'
    }
    if (effect.lease) state.lastLeaseAt = now
    if (effect.terminal && isTerminalOutcome(effect.terminal.outcome)) {
      state.targetOutcome = effect.terminal.outcome
      state.evidenceKind = effect.terminal.evidence
      if (state.targetOutcome === 'failed' || state.targetOutcome === 'lost') state.liveness = 'dead'
      else if (state.liveness === 'unknown') state.liveness = 'alive'
    }
    state.transitionSeq++
    return 'accepted'
  }
  end(partial: Pick<MonitorEnd, 'exit' | 'reasonCode' | 'endedBy' | 'evidenceKind'>, now: { monotonic: number; wall: number }): MonitorEnd | undefined {
    const state = this.state
    if (state.lifecycle === 'ended') return undefined
    const targetOutcome = partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown') : state.targetOutcome
    const end: MonitorEnd = Object.freeze({ ...partial, liveness: state.liveness, progress: state.progress, targetOutcome, elapsedMs: Math.max(0, now.monotonic - state.startedAt), atWall: now.wall })
    state.end = end
    state.lifecycle = 'ended'
    state.transitionSeq++
    return end
  }
  markDelivered(now: number): boolean {
    const state = this.state
    if (state.delivered || (!isTerminalOutcome(state.end?.targetOutcome) && !isTerminalOutcome(state.lateTargetOutcome))) return false
    state.delivered = true
    state.lastReportedAt = now
    return true
  }
  recordLateOutcome(outcome: MonitorTargetOutcome): void {
    if (this.state.lifecycle === 'ended' && !isTerminalOutcome(this.state.end?.targetOutcome) && isTerminalOutcome(outcome) && !this.state.lateTargetOutcome) this.state.lateTargetOutcome = outcome
  }
  takeLateDelivery(): MonitorTargetOutcome | undefined {
    if (this.lateTaken || !this.state.lateTargetOutcome) return undefined
    this.lateTaken = true
    return this.state.lateTargetOutcome
  }
  pause(now: number): void { if (this.state.lifecycle === 'open') { this.state.lifecycle = 'paused'; this.state.pausedAt = now; this.state.transitionSeq++ } }
  resume(now: number): void {
    const state = this.state
    if (state.lifecycle !== 'paused' || state.pausedAt === undefined) return
    const elapsed = Math.max(0, now - state.pausedAt)
    state.pausedTotalMs += elapsed
    state.startedAt += elapsed
    if (state.lastProgressAt !== undefined) state.lastProgressAt += elapsed
    if (state.lastEvidenceAt !== undefined) state.lastEvidenceAt += elapsed
    if (state.lastReportedAt !== undefined) state.lastReportedAt += elapsed
    if (state.idleDeadline !== undefined) state.idleDeadline += elapsed
    state.pausedAt = undefined
    state.lifecycle = 'open'
    state.transitionSeq++
  }
}

export function nextCheckAt(snapshot: MonitorSnapshot, applicable: MonitorBudgets): number | undefined {
  if (snapshot.lifecycle !== 'open') return undefined
  const deadlines: number[] = []
  const add = (base: number, duration: number | undefined) => { if (duration !== undefined && Number.isFinite(duration)) deadlines.push(base + Math.max(0, duration)) }
  add(snapshot.startedAt, applicable.totalMs)
  const evidenceBase = Math.max(snapshot.startedAt, snapshot.lastEvidenceAt ?? snapshot.startedAt)
  if (snapshot.liveness === 'dead' && applicable.idleMs !== undefined) deadlines.push(Math.max(snapshot.idleDeadline ?? -Infinity, evidenceBase + applicable.idleMs))
  if (snapshot.liveness === 'unknown' && applicable.unknownMs !== undefined) deadlines.push(Math.max(snapshot.idleDeadline ?? -Infinity, evidenceBase + applicable.unknownMs))
  if (snapshot.liveness === 'alive' && snapshot.lastEvidenceAt !== undefined && applicable.evidenceTtlMs !== undefined) add(snapshot.lastEvidenceAt, Math.max(1, applicable.evidenceTtlMs))
  const progressBase = snapshot.lastProgressAt ?? snapshot.startedAt
  if (snapshot.progress === 'advancing') add(progressBase, applicable.quietMs)
  if (snapshot.progress !== 'stalled') add(progressBase, applicable.stallMs)
  if (applicable.heartbeatMs !== undefined) add(Math.max(snapshot.startedAt, snapshot.lastReportedAt ?? snapshot.startedAt), Math.max(1, applicable.heartbeatMs))
  return deadlines.length ? Math.min(...deadlines) : undefined
}

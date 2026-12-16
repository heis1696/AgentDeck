import type { MonitorEvidenceKind, MonitorExit, MonitorIdentity, MonitorKind, MonitorLiveness, MonitorProgress, MonitorReasonCode, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'

export interface MonitorBudgets { totalMs?: number; idleMs?: number; unknownMs?: number; evidenceTtlMs?: number; quietMs?: number; stallMs?: number; heartbeatMs?: number }
/** detail 保留结束来源的结构化说明（如看门狗借道到期的 sweep 与真超时的 timer），只读快照不必回查 trace */
export interface MonitorEnd { exit: MonitorExit; reasonCode: MonitorReasonCode; endedBy: 'target' | 'caller' | 'manager' | 'ownership'; liveness: MonitorLiveness; progress: MonitorProgress; targetOutcome: MonitorTargetOutcome; elapsedMs: number; atWall: number; evidenceKind: MonitorEvidenceKind; detail?: string }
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

// 进展指纹去重保留的条数上限：防重放（A → B → 重放 A）同时不让集合无限增长
const FINGERPRINT_LIMIT = 128
const budgetKeys: readonly (keyof MonitorBudgets)[] = ['totalMs', 'idleMs', 'unknownMs', 'evidenceTtlMs', 'quietMs', 'stallMs', 'heartbeatMs']
/** 预算归一化：NaN / Infinity 视为未配置（否则会排进调度器），负数按 0 计（与各截止处的口径一致） */
export function normalizeBudgets(budgets: MonitorBudgets): MonitorBudgets {
  const normalized: MonitorBudgets = {}
  for (const key of budgetKeys) { const value = budgets[key]; if (value !== undefined && Number.isFinite(value)) normalized[key] = Math.max(0, value) }
  return normalized
}

export class Monitor {
  readonly state: MonitorState
  private lateTaken = false
  private readonly seenFingerprints = new Set<string>()
  private readonly fingerprintOrder: string[] = []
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
    if (effect.progress) {
      // 只比上一条挡不住重放：看过的指纹一律不算新进展
      const fingerprint = effect.progress.fingerprint
      if (this.seenFingerprints.has(fingerprint)) return 'ignored'
      if (this.seenFingerprints.size >= FINGERPRINT_LIMIT) this.seenFingerprints.delete(this.fingerprintOrder.shift() as string)
      this.seenFingerprints.add(fingerprint)
      this.fingerprintOrder.push(fingerprint)
      state.progressFingerprint = fingerprint
      state.lastProgressAt = now
      state.lastEvidenceAt = now
      state.progress = 'advancing'
    }
    // 真实终态是事实，采样得到的 dead 只是推断：终态一律写入（记录已结束时在上方就已忽略，不会改写已定的结果）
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
  end(partial: Pick<MonitorEnd, 'exit' | 'reasonCode' | 'endedBy' | 'evidenceKind'> & { detail?: string }, now: { monotonic: number; wall: number }): MonitorEnd | undefined {
    const state = this.state
    if (state.lifecycle === 'ended') return undefined
    const targetOutcome = partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown') : state.targetOutcome
    const end: MonitorEnd = Object.freeze({ exit: partial.exit, reasonCode: partial.reasonCode, endedBy: partial.endedBy, evidenceKind: partial.evidenceKind, ...(partial.detail === undefined ? {} : { detail: partial.detail }), liveness: state.liveness, progress: state.progress, targetOutcome, elapsedMs: Math.max(0, now.monotonic - state.startedAt), atWall: now.wall })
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

export type MonitorDeadlineKind = 'total' | 'idle' | 'unknown' | 'ttl' | 'quiet' | 'stall' | 'heartbeat'
export interface MonitorDeadline { kind: MonitorDeadlineKind; at: number }

/** 适用预算下的全部下次检查时间（纯函数），每项带种类，调用方可按种类跳过。 */
export function monitorDeadlines(snapshot: MonitorSnapshot, applicable: MonitorBudgets): MonitorDeadline[] {
  if (snapshot.lifecycle !== 'open') return []
  const deadlines: MonitorDeadline[] = []
  const duration = (value: number | undefined): number | undefined => value !== undefined && Number.isFinite(value) ? Math.max(0, value) : undefined
  const add = (kind: MonitorDeadlineKind, base: number, value: number | undefined) => { const ms = duration(value); if (ms !== undefined) deadlines.push({ kind, at: base + ms }) }
  add('total', snapshot.startedAt, applicable.totalMs)
  const evidenceBase = Math.max(snapshot.startedAt, snapshot.lastEvidenceAt ?? snapshot.startedAt)
  const idle = duration(snapshot.liveness === 'dead' ? applicable.idleMs : undefined)
  const unknown = duration(snapshot.liveness === 'unknown' ? applicable.unknownMs : undefined)
  if (idle !== undefined) deadlines.push({ kind: 'idle', at: Math.max(snapshot.idleDeadline ?? -Infinity, evidenceBase + idle) })
  if (unknown !== undefined) deadlines.push({ kind: 'unknown', at: Math.max(snapshot.idleDeadline ?? -Infinity, evidenceBase + unknown) })
  add('ttl', snapshot.lastEvidenceAt ?? snapshot.startedAt, snapshot.liveness === 'alive' && snapshot.lastEvidenceAt !== undefined && applicable.evidenceTtlMs !== undefined ? Math.max(1, applicable.evidenceTtlMs) : undefined)
  const progressBase = snapshot.lastProgressAt ?? snapshot.startedAt
  add('quiet', progressBase, snapshot.progress === 'advancing' ? applicable.quietMs : undefined)
  add('stall', progressBase, snapshot.progress !== 'stalled' ? applicable.stallMs : undefined)
  add('heartbeat', Math.max(snapshot.startedAt, snapshot.lastReportedAt ?? snapshot.startedAt), applicable.heartbeatMs === undefined ? undefined : Math.max(1, applicable.heartbeatMs))
  return deadlines
}

/** 下次检查时间：适用预算里最早的截止，可按种类排除 */
export function nextCheckAt(snapshot: MonitorSnapshot, applicable: MonitorBudgets, exclude: ReadonlySet<MonitorDeadlineKind> = new Set()): number | undefined {
  const at = monitorDeadlines(snapshot, applicable).filter((item) => !exclude.has(item.kind)).map((item) => item.at)
  return at.length ? Math.min(...at) : undefined
}

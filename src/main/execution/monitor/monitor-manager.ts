import type { CancelHandle, MonitorClock } from './monitor-clock'
import { Monitor, isTerminalOutcome, nextCheckAt, type MonitorBudgets, type MonitorEnd, type MonitorSnapshot } from './monitor'
import type { MonitorIdentity, MonitorKind, MonitorReasonCode, MonitorSignal, MonitorSignalPort, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'
import { builtInStrategies, type MonitorStrategy } from './strategies'

export type MonitorMode = 'off' | 'shadow' | 'enforce'
export interface MonitorModeConfig { default: MonitorMode; kinds?: Partial<Record<MonitorKind, MonitorMode>> }
export interface MonitorTraceEntry { seq: number; at: { monotonic: number; wall: number }; monitorId: string; kind: MonitorKind; type: 'opened' | 'signal' | 'liveness' | 'progress' | 'ended' | 'would-end' | 'verdict' | 'error'; detail?: string }
export interface TraceSink { write(entry: MonitorTraceEntry): void }
export interface MonitorHandle { monitorId: string; ended: Promise<MonitorEnd>; snapshot(): MonitorSnapshot; release(reasonCode: MonitorReasonCode): void; pause(): void; resume(): void }
export interface MonitorOpenOptions { kind: MonitorKind; identity: MonitorIdentity; target: MonitorTargetRef; ownerToken?: string; authority?: 'owner' | 'observer'; waitsOn?: string; budgets?: MonitorBudgets; strategy?: MonitorStrategy; read?: () => unknown; onEnded?: (end: MonitorEnd, handle: MonitorHandle) => void; onHeartbeat?: (snap: MonitorSnapshot) => void }
export interface MonitorManagerOptions { clock: MonitorClock; hostInstanceId: string; mode: MonitorModeConfig; traceSink?: TraceSink; ringCapacity?: number; onError?: (error: unknown) => void; ids?: () => string }
interface Entry { monitor: Monitor; mode: MonitorMode; strategy: MonitorStrategy; read?: () => unknown; onEnded?: MonitorOpenOptions['onEnded']; onHeartbeat?: MonitorOpenOptions['onHeartbeat']; resolve: (end: MonitorEnd) => void; handle: MonitorHandle; backgroundStatusFingerprint?: string }
const matches = (left: MonitorIdentity, right: MonitorIdentity): boolean => left.taskId === right.taskId && (left.runId === undefined || right.runId === undefined || left.runId === right.runId) && (left.turnId === undefined || right.turnId === undefined || left.turnId === right.turnId) && (left.generation === undefined || right.generation === undefined || left.generation === right.generation)
const releaseReasons: readonly MonitorReasonCode[] = ['superseded', 'user-stop', 'shutdown', 'disposed']

export class MonitorManager {
  readonly port: MonitorSignalPort
  private readonly entries = new Map<string, Entry>()
  private readonly trace: MonitorTraceEntry[] = []
  private readonly clock: MonitorClock
  private readonly options: MonitorManagerOptions
  private mode: MonitorModeConfig
  private timer?: CancelHandle
  private revision = 0
  private sequence = 0
  private idSequence = 0
  private disposed = false
  constructor(options: MonitorManagerOptions) {
    this.options = options
    this.clock = options.clock
    this.mode = options.mode
    this.port = { deliver: (signal) => { try { this.deliver(signal) } catch (error) { this.error(error) } } }
  }
  modeFor(kind: MonitorKind): MonitorMode { return this.mode.kinds?.[kind] ?? this.mode.default }
  setMode(mode: MonitorModeConfig): void {
    const owners = new Set<string>()
    for (const entry of this.entries.values()) {
      const state = entry.monitor.state
      if ((mode.kinds?.[state.kind] ?? mode.default) !== 'enforce' || state.authority !== 'owner' || state.lifecycle === 'ended') continue
      const key = JSON.stringify([state.kind, state.identity.taskId, state.identity.runId, state.identity.turnId, state.identity.generation, state.target.type, state.target.id, state.target.attempt])
      if (owners.has(key)) throw new Error('Monitor target already has an owner')
      owners.add(key)
    }
    this.mode = mode
    for (const entry of this.entries.values()) entry.mode = this.modeFor(entry.monitor.state.kind)
    this.reschedule()
  }
  private now(): { monotonic: number; wall: number } { return { monotonic: this.clock.monotonicNow(), wall: this.clock.wallNow() } }
  private error(error: unknown): void { try { this.options.onError?.(error) } catch {} }
  private write(entry: Entry, type: MonitorTraceEntry['type'], detail?: string): void {
    if (entry.mode === 'off') return
    const item: MonitorTraceEntry = { seq: ++this.sequence, at: this.now(), monitorId: entry.monitor.state.monitorId, kind: entry.monitor.state.kind, type, detail }
    const capacity = Math.max(0, Math.floor(this.options.ringCapacity ?? 1024))
    if (capacity > 0) { if (this.trace.length >= capacity) { this.trace.shift(); entry.monitor.state.traceDropped++ } this.trace.push(item) }
    else entry.monitor.state.traceDropped++
    try { this.options.traceSink?.write(item) } catch (error) { this.error(error) }
  }
  open(options: MonitorOpenOptions): MonitorHandle | undefined { return this.openRecord(options) }
  private openRecord(options: MonitorOpenOptions, monitorId?: string): MonitorHandle | undefined {
    const mode = this.modeFor(options.kind)
    if (mode === 'off' || this.disposed) return undefined
    if (mode === 'enforce' && (options.authority ?? 'owner') === 'owner') {
      for (const existing of this.entries.values()) {
        const state = existing.monitor.state
        const identity = state.identity
        if (existing.mode === 'enforce' && state.authority === 'owner' && state.lifecycle !== 'ended' && state.kind === options.kind && identity.taskId === options.identity.taskId && identity.runId === options.identity.runId && identity.turnId === options.identity.turnId && identity.generation === options.identity.generation && state.target.type === options.target.type && state.target.id === options.target.id && state.target.attempt === options.target.attempt) throw new Error('Monitor target already has an owner')
      }
    }
    const strategy = options.strategy ?? builtInStrategies[options.kind]
    if (!strategy) throw new Error(`No monitor strategy for ${options.kind}`)
    const id = monitorId ?? this.options.ids?.() ?? `${this.options.hostInstanceId}:${++this.idSequence}`
    if (this.entries.has(id)) throw new Error(`Duplicate monitor ID: ${id}`)
    const monitor = new Monitor({ monitorId: id, kind: options.kind, hostInstanceId: this.options.hostInstanceId, identity: options.identity, target: options.target, ownerToken: options.ownerToken, authority: options.authority ?? 'owner', waitsOn: options.waitsOn, budgets: options.budgets ?? {}, startedAt: this.clock.monotonicNow() })
    let resolve!: (end: MonitorEnd) => void
    const ended = new Promise<MonitorEnd>((done) => { resolve = done })
    const handle: MonitorHandle = { monitorId: id, ended, snapshot: () => monitor.snapshot(), release: (reason) => this.release(id, reason), pause: () => this.pause(id), resume: () => this.resume(id) }
    const entry: Entry = { monitor, mode, strategy, read: options.read, onEnded: options.onEnded, onHeartbeat: options.onHeartbeat, resolve, handle }
    this.entries.set(id, entry)
    this.write(entry, 'opened')
    if (mode === 'enforce') this.reschedule()
    return handle
  }
  private find(value: string | MonitorIdentity): Entry[] {
    if (typeof value === 'string') { const item = this.entries.get(value); return item ? [item] : [] }
    return [...this.entries.values()].filter((entry) => matches(entry.monitor.state.identity, value))
  }
  private deliver(signal: MonitorSignal): void {
    const kind = signal.target?.type ?? (signal.monitorId ? this.entries.get(signal.monitorId)?.monitor.state.kind : undefined) ?? 'turn'
    if (this.modeFor(kind) === 'off' || this.disposed) return
    let entry = signal.monitorId ? this.entries.get(signal.monitorId) : [...this.entries.values()].find((item) => matches(item.monitor.state.identity, signal.identity) && item.monitor.state.kind === kind && (!signal.target || (item.monitor.state.target.type === signal.target.type && item.monitor.state.target.id === signal.target.id && item.monitor.state.target.attempt === signal.target.attempt)))
    if (!entry && this.modeFor(kind) === 'shadow') {
      const handle = this.openRecord({ kind, identity: signal.identity, target: signal.target ?? { type: kind, id: signal.identity.taskId }, authority: 'observer', ownerToken: signal.ownerToken }, signal.monitorId)
      if (handle) entry = this.entries.get(handle.monitorId)
    }
    if (!entry) return
    const state = entry.monitor.state
    if (signal.target && (signal.target.type !== state.target.type || signal.target.id !== state.target.id || (signal.target.attempt !== undefined && state.target.attempt !== undefined && signal.target.attempt !== state.target.attempt))) { state.signalsIgnored++; return }
    if (!matches(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || (state.ownerToken !== undefined && signal.ownerToken !== undefined && state.ownerToken !== signal.ownerToken)) { state.signalsIgnored++; return }
    if (state.lifecycle === 'ended') {
      if (signal.kind === 'terminal' && signal.outcome) { entry.monitor.recordLateOutcome(signal.outcome); state.signalsAccepted++ } else state.signalsIgnored++
      return
    }
    const now = signal.at?.monotonic ?? this.clock.monotonicNow()
    this.write(entry, 'signal', signal.kind)
    if (signal.kind === 'control') {
      state.signalsAccepted++
      if (signal.control === 'pause') this.pause(state.monitorId)
      else if (signal.control === 'resume') this.resume(state.monitorId)
      else if (signal.control === 'release' && signal.releaseReason && releaseReasons.includes(signal.releaseReason)) this.release(state.monitorId, signal.releaseReason)
      else if (signal.control === 'wake' && !this.checkPriority(entry)) this.finish(entry, 'woken', 'wake-condition', 'caller')
      return
    }
    if (signal.kind === 'verdict') {
      if (entry.mode === 'shadow' && signal.verdict) { state.signalsAccepted++; this.write(entry, 'verdict', signal.verdict.detail); this.finish(entry, signal.verdict.exit, signal.verdict.reasonCode, 'caller') }
      else state.signalsIgnored++
      return
    }
    if (signal.kind === 'heartbeat') state.heartbeatCount++
    if (signal.kind === 'transport') state.lastTransportAt = now
    if (signal.kind === 'terminal' && this.checkPriority(entry)) return
    if (state.kind === 'background-task' && signal.kind === 'evidence' && signal.evidence === 'target-status') {
      const fingerprint = signal.fingerprint ?? signal.detail ?? ''
      if (entry.backgroundStatusFingerprint === fingerprint) { state.signalsIgnored++; return }
      entry.backgroundStatusFingerprint = fingerprint
    }
    const effect = entry.strategy.accepts(signal) ? entry.strategy.interpret(signal, entry.monitor.snapshot()) : undefined
    if (!effect || entry.monitor.apply(effect, now) === 'ignored') state.signalsIgnored++
    else {
      state.signalsAccepted++
      if (effect.terminal && isTerminalOutcome(effect.terminal.outcome)) this.finishTarget(entry, effect.terminal.outcome)
      else if (effect.wake) this.finish(entry, 'woken', effect.wake, 'caller')
    }
    if (entry.mode === 'enforce') this.reschedule()
  }
  private finishTarget(entry: Entry, outcome: MonitorTargetOutcome): void {
    const reason = outcome === 'lost' ? (entry.monitor.state.liveness === 'dead' ? 'target-dead' : 'target-lost') : 'all-terminal'
    this.finish(entry, 'settled', reason, 'target')
  }
  private checkPriority(entry: Entry): boolean {
    if (entry.mode !== 'enforce' || entry.monitor.state.lifecycle !== 'open') return false
    try {
      const classification = entry.strategy.classify(entry.read?.(), entry.monitor.snapshot())
      if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return true }
      if (classification.terminal && classification.targetOutcome && isTerminalOutcome(classification.targetOutcome)) {
        if (entry.monitor.apply({ terminal: { outcome: classification.targetOutcome, evidence: 'target-status' } }, this.clock.monotonicNow()) === 'accepted') { this.finishTarget(entry, classification.targetOutcome); return true }
      }
    } catch (error) { this.error(error) }
    return false
  }
  private finish(entry: Entry, exit: MonitorEnd['exit'], reasonCode: MonitorReasonCode, endedBy: MonitorEnd['endedBy']): void {
    const end = entry.monitor.end({ exit, reasonCode, endedBy, evidenceKind: entry.monitor.state.evidenceKind }, this.now())
    if (!end) return
    const authoritative = entry.mode === 'enforce' && entry.monitor.state.authority === 'owner'
    this.write(entry, authoritative ? 'ended' : 'would-end', reasonCode)
    if (entry.mode === 'enforce') this.reschedule()
    if (authoritative) { entry.resolve(end); try { entry.onEnded?.(end, entry.handle) } catch (error) { this.error(error) } }
  }
  private evaluate(entry: Entry): void {
    const state = entry.monitor.state
    if (state.lifecycle !== 'open') return
    const now = this.clock.monotonicNow()
    let facts: unknown
    try { facts = entry.read?.() } catch (error) { this.error(error) }
    let classification
    try { classification = entry.strategy.classify(facts, entry.monitor.snapshot()) } catch (error) { this.error(error); classification = { liveness: 'unknown' as const } }
    if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return }
    if (classification.terminal && classification.targetOutcome && isTerminalOutcome(classification.targetOutcome)) {
      if (entry.monitor.apply({ terminal: { outcome: classification.targetOutcome, evidence: 'target-status' } }, now) === 'accepted') { this.finishTarget(entry, classification.targetOutcome); return }
    }
    if (classification.targetOutcome === 'running') state.targetOutcome = 'running'
    if (state.liveness !== 'dead') {
      if (classification.liveness === 'dead') state.liveness = 'dead'
      else if (classification.liveness === 'alive') { state.liveness = 'alive'; state.lastEvidenceAt = now }
      else if (state.liveness === 'alive' && state.lastEvidenceAt !== undefined && state.budgets.evidenceTtlMs !== undefined && now >= state.lastEvidenceAt + Math.max(1, state.budgets.evidenceTtlMs)) state.liveness = 'unknown'
    }
    const progressAt = state.lastProgressAt ?? state.startedAt
    if (state.budgets.stallMs !== undefined && now >= progressAt + state.budgets.stallMs) state.progress = 'stalled'
    else if (state.budgets.quietMs !== undefined && now >= progressAt + state.budgets.quietMs) state.progress = 'quiet'
    const budgets = entry.strategy.budgets(entry.monitor.snapshot())
    if (budgets.totalMs !== undefined && now >= state.startedAt + budgets.totalMs) { this.finish(entry, 'capped', 'total-cap', 'manager'); return }
    const evidenceAt = Math.max(state.startedAt, state.lastEvidenceAt ?? state.startedAt)
    if (state.liveness === 'dead' && budgets.idleMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + budgets.idleMs)) { this.finish(entry, 'idle-expired', 'idle-budget', 'manager'); return }
    if (state.liveness === 'unknown' && budgets.unknownMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + budgets.unknownMs)) { this.finish(entry, 'idle-expired', 'unknown-budget', 'manager'); return }
    if (budgets.heartbeatMs !== undefined && now >= Math.max(state.startedAt, state.lastReportedAt ?? state.startedAt) + Math.max(1, budgets.heartbeatMs)) {
      state.lastReportedAt = now
      if (state.authority === 'owner') { try { entry.onHeartbeat?.(entry.monitor.snapshot()) } catch (error) { this.error(error) } }
    }
  }
  private reschedule(): void {
    const revision = ++this.revision
    this.timer?.cancel()
    this.timer = undefined
    if (this.disposed) return
    let earliest: number | undefined
    for (const entry of this.entries.values()) {
      if (entry.mode !== 'enforce') continue
      const state = entry.monitor.state
      state.revision++
      const snapshot = entry.monitor.snapshot()
      const budgets = entry.strategy.budgets(snapshot)
      const idle = state.liveness === 'dead' ? budgets.idleMs : state.liveness === 'unknown' ? budgets.unknownMs : undefined
      if (state.lifecycle === 'open' && idle !== undefined) state.idleDeadline = Math.max(state.idleDeadline ?? -Infinity, Math.max(state.startedAt, state.lastEvidenceAt ?? state.startedAt) + idle)
      const deadline = nextCheckAt(entry.monitor.snapshot(), budgets)
      if (deadline !== undefined && (earliest === undefined || deadline < earliest)) earliest = deadline
    }
    if (earliest === undefined) return
    this.timer = this.clock.schedule(Math.max(0, earliest - this.clock.monotonicNow()), () => {
      if (revision !== this.revision) return
      this.timer = undefined
      for (const entry of [...this.entries.values()]) if (entry.mode === 'enforce') this.evaluate(entry)
      this.reschedule()
    })
  }
  release(value: string | MonitorIdentity, reasonCode: MonitorReasonCode): void {
    if (!releaseReasons.includes(reasonCode)) return
    for (const entry of this.find(value)) {
      if (entry.mode === 'enforce') this.evaluate(entry)
      this.finish(entry, 'released', reasonCode, 'caller')
    }
  }
  pause(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.pause(this.clock.monotonicNow()); if (entry.mode === 'enforce') this.reschedule() }
  resume(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.resume(this.clock.monotonicNow()); if (entry.mode === 'enforce') this.reschedule() }
  settleTarget(value: string | MonitorIdentity, outcome: MonitorTargetOutcome): void {
    if (!isTerminalOutcome(outcome)) return
    for (const entry of this.find(value)) {
      if (entry.monitor.state.lifecycle === 'ended') entry.monitor.recordLateOutcome(outcome)
      else if (!this.checkPriority(entry) && entry.monitor.apply({ terminal: { outcome, evidence: 'target-result' } }, this.clock.monotonicNow()) === 'accepted') this.finishTarget(entry, outcome)
    }
  }
  takeLateDelivery(id: string): MonitorTargetOutcome | undefined { return this.entries.get(id)?.monitor.takeLateDelivery() }
  markDelivered(id: string, at?: number): boolean { return this.entries.get(id)?.monitor.markDelivered(at ?? this.clock.monotonicNow()) ?? false }
  get(id: string): MonitorSnapshot | undefined { return this.entries.get(id)?.monitor.snapshot() }
  findByIdentity(identity: MonitorIdentity): MonitorSnapshot[] { return this.find(identity).map((entry) => entry.monitor.snapshot()) }
  list(kind?: MonitorKind): MonitorSnapshot[] { return [...this.entries.values()].filter((entry) => !kind || entry.monitor.state.kind === kind).map((entry) => entry.monitor.snapshot()) }
  listWaitingOn(id: string): MonitorSnapshot[] { return this.list().filter((entry) => entry.waitsOn === id) }
  drainTrace(): MonitorTraceEntry[] { return this.trace.splice(0) }
  isIdle(): boolean { return ![...this.entries.values()].some((entry) => entry.mode === 'enforce' && entry.monitor.state.lifecycle !== 'ended') }
  dispose(reasonCode: MonitorReasonCode): void {
    this.disposed = true
    this.revision++
    this.timer?.cancel()
    this.timer = undefined
    for (const entry of this.entries.values()) this.finish(entry, 'released', releaseReasons.includes(reasonCode) ? reasonCode : 'disposed', 'caller')
  }
}

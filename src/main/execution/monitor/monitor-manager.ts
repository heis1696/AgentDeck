import type { CancelHandle, MonitorClock } from './monitor-clock'
import { Monitor, isTerminalOutcome, monitorDeadlines, normalizeBudgets, type MonitorEnd, type MonitorSnapshot, type MonitorState, type StrategyEffect } from './monitor'
import type { MonitorEvidenceKind, MonitorIdentity, MonitorKind, MonitorReasonCode, MonitorSignal, MonitorSignalKind, MonitorSignalPort, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'
import { builtInStrategies, type MonitorClassification, type MonitorStrategy } from './strategies'

export type MonitorMode = 'off' | 'shadow' | 'enforce'
export interface MonitorModeConfig { default: MonitorMode; kinds?: Partial<Record<MonitorKind, MonitorMode>> }
export interface MonitorTraceEntry { seq: number; at: { monotonic: number; wall: number }; monitorId: string; kind: MonitorKind; type: 'opened' | 'signal' | 'liveness' | 'progress' | 'ended' | 'would-end' | 'verdict' | 'error'; detail?: string }
export interface TraceSink { write(entry: MonitorTraceEntry): void }
export interface MonitorHandle { monitorId: string; ended: Promise<MonitorEnd>; snapshot(): MonitorSnapshot; release(reasonCode: MonitorReasonCode): void; pause(): void; resume(): void }
export interface MonitorOpenOptions { kind: MonitorKind; identity: MonitorIdentity; target: MonitorTargetRef; ownerToken?: string; authority?: 'owner' | 'observer'; waitsOn?: string; budgets?: MonitorBudgets; strategy?: MonitorStrategy; read?: () => unknown; onEnded?: (end: MonitorEnd, handle: MonitorHandle) => void; onHeartbeat?: (snap: MonitorSnapshot) => void }
/** 按身份与目标定位一条记录：目标终态、释放这类写操作必须给出完整目标键，不能只凭 taskId / runId 写给一次运行里的所有监测 */
export interface MonitorTargetKey { identity: MonitorIdentity; target: MonitorTargetRef }
export interface MonitorManagerOptions { clock: MonitorClock; hostInstanceId: string; mode: MonitorModeConfig; traceSink?: TraceSink; ringCapacity?: number; onError?: (error: unknown) => void; ids?: () => string }
interface Entry { monitor: Monitor; mode: MonitorMode; strategy: MonitorStrategy; read?: MonitorOpenOptions['read']; onEnded?: MonitorOpenOptions['onEnded']; onHeartbeat?: MonitorOpenOptions['onHeartbeat']; resolve: (end: MonitorEnd) => void; handle: MonitorHandle; backgroundStatusFingerprint?: string; wouldEndKeys: Set<string>; version: number; evaluatedVersion: number }
type TargetKey = { kind: MonitorKind; identity: MonitorIdentity; target: MonitorTargetRef }
type SignalSource = { monitorId?: string; identity: MonitorIdentity; target?: MonitorTargetRef }
type MonitorBudgets = MonitorSnapshot['budgets']

// R2「不符才无效」：缺字段不当成不符。但只有 taskId 不足以把一条信号定位到某条记录（§5.1：monitorId 不能用 taskId 代替），
// 所以按身份投递 / 释放还必须对得上一个区分键：定向 monitorId；目标带 attempt 时必须是同一个 attempt；否则 runId / turnId / generation 之一
const differs = (left: unknown, right: unknown): boolean => left !== undefined && right !== undefined && left !== right
const identityDiffers = (left: MonitorIdentity, right: MonitorIdentity): boolean => left.taskId !== right.taskId || differs(left.runId, right.runId) || differs(left.turnId, right.turnId) || differs(left.generation, right.generation)
const targetDiffers = (left: MonitorTargetRef, right: MonitorTargetRef): boolean => left.type !== right.type || left.id !== right.id || differs(left.attempt, right.attempt)
const attributable = (source: SignalSource, state: MonitorState): boolean => {
  if (differs(source.monitorId, state.monitorId)) return false
  if (source.monitorId !== undefined) return true
  if (state.target.attempt !== undefined || source.target?.attempt !== undefined) return source.target?.attempt !== undefined && source.target.attempt === state.target.attempt
  return (source.identity.runId !== undefined && source.identity.runId === state.identity.runId) || (source.identity.turnId !== undefined && source.identity.turnId === state.identity.turnId) || (source.identity.generation !== undefined && source.identity.generation === state.identity.generation)
}
const hasRoutingKey = (signal: SignalSource): boolean => signal.monitorId !== undefined || signal.target?.attempt !== undefined || signal.identity.runId !== undefined || signal.identity.turnId !== undefined || signal.identity.generation !== undefined
/** 两条记录「可能是同一目标」：两边都给出的字段不符才是不同目标——缺字段的记录不能靠省略字段绕过唯一裁决者检查 */
const couldBeSameTarget = (left: TargetKey, right: TargetKey): boolean => left.kind === right.kind && !identityDiffers(left.identity, right.identity) && !targetDiffers(left.target, right.target)
/** 目标终态的结束定性（写死在管理器，策略不参与）：lost 且终态到来之前已确认死亡 → target-dead，否则 target-lost */
const settledReason = (outcome: MonitorTargetOutcome, wasDead: boolean): MonitorReasonCode => outcome !== 'lost' ? 'all-terminal' : wasDead ? 'target-dead' : 'target-lost'
const releaseReasons: readonly MonitorReasonCode[] = ['superseded', 'user-stop', 'shutdown', 'disposed']
// R5/I05：只计数的信号种类与非证据的证据种类不能带来进展、终态或存活证据（内核硬约束，策略不可覆盖）
const countedSignalKinds: ReadonlySet<MonitorSignalKind> = new Set(['heartbeat', 'transport', 'lease'])
const nonEvidenceKinds: ReadonlySet<MonitorEvidenceKind> = new Set(['platform-heartbeat', 'transport', 'lease', 'none'])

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
    const owners: TargetKey[] = []
    for (const entry of this.entries.values()) {
      const state = entry.monitor.state
      if ((mode.kinds?.[state.kind] ?? mode.default) !== 'enforce' || state.authority !== 'owner' || state.lifecycle === 'ended') continue
      if (owners.some((existing) => couldBeSameTarget(existing, state))) throw new Error('Monitor target already has an owner')
      owners.push(state)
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
  private touch(entry: Entry): void { entry.version++ }
  /** 裁决可能在同一次求值里结束记录：用单独的读取避开类型层对 lifecycle 的收窄 */
  private ended(entry: Entry): boolean { return entry.monitor.state.lifecycle === 'ended' }
  open(options: MonitorOpenOptions): MonitorHandle | undefined { return this.openRecord(options) }
  private openRecord(options: MonitorOpenOptions, monitorId?: string): MonitorHandle | undefined {
    const mode = this.modeFor(options.kind)
    if (mode === 'off' || this.disposed) return undefined
    if (options.target.type !== options.kind) throw new Error(`Monitor target type does not match kind: ${options.target.type} / ${options.kind}`)
    // 裁决权必须显式给出：enforce 下省略 authority 即拒绝，不能靠默认值获得（shadow 下缺省为观察者）
    if (mode === 'enforce' && options.authority === undefined) throw new Error('Monitor authority must be explicit in enforce mode')
    const authority = options.authority ?? 'observer'
    if (mode === 'enforce' && authority === 'owner') {
      for (const existing of this.entries.values()) {
        const state = existing.monitor.state
        if (existing.mode === 'enforce' && state.authority === 'owner' && state.lifecycle !== 'ended' && couldBeSameTarget(state, { kind: options.kind, identity: options.identity, target: options.target })) throw new Error('Monitor target already has an owner')
      }
    }
    const strategy = options.strategy ?? builtInStrategies[options.kind]
    if (!strategy) throw new Error(`No monitor strategy for ${options.kind}`)
    const id = monitorId ?? this.options.ids?.() ?? `${this.options.hostInstanceId}:${++this.idSequence}`
    if (this.entries.has(id)) throw new Error(`Duplicate monitor ID: ${id}`)
    const monitor = new Monitor({ monitorId: id, kind: options.kind, hostInstanceId: this.options.hostInstanceId, identity: options.identity, target: options.target, ownerToken: options.ownerToken, authority, waitsOn: options.waitsOn, budgets: normalizeBudgets(options.budgets ?? {}), startedAt: this.clock.monotonicNow() })
    let resolve!: (end: MonitorEnd) => void
    const ended = new Promise<MonitorEnd>((done) => { resolve = done })
    const handle: MonitorHandle = { monitorId: id, ended, snapshot: () => monitor.snapshot(), release: (reason) => this.release(id, reason), pause: () => this.pause(id), resume: () => this.resume(id) }
    const entry: Entry = { monitor, mode, strategy, read: options.read, onEnded: options.onEnded, onHeartbeat: options.onHeartbeat, resolve, handle, wouldEndKeys: new Set(), version: 0, evaluatedVersion: -1 }
    this.entries.set(id, entry)
    this.write(entry, 'opened')
    if (mode === 'enforce') { this.evaluate(entry); this.reschedule() }
    return handle
  }
  /** 写操作用：字符串是定向 monitorId；否则按身份（可带目标）匹配，且必须对得上区分键 */
  private find(value: string | MonitorTargetKey | MonitorIdentity): Entry[] {
    if (typeof value === 'string') { const item = this.entries.get(value); return item ? [item] : [] }
    const identity = 'target' in value ? value.identity : value
    const target: MonitorTargetRef | undefined = 'target' in value ? value.target : undefined
    return [...this.entries.values()].filter((entry) => { const state = entry.monitor.state; return !identityDiffers(state.identity, identity) && (!target || !targetDiffers(state.target, target)) && attributable({ identity, target }, state) })
  }
  private deliver(signal: MonitorSignal): void {
    const kind = signal.target?.type ?? (signal.monitorId ? this.entries.get(signal.monitorId)?.monitor.state.kind : undefined) ?? 'turn'
    if (this.modeFor(kind) === 'off' || this.disposed) return
    // 按身份匹配时优先未结束的记录：已结束的记录只在定向（monitorId）或再无在途记录时承接迟到终态
    const sameTarget = (item: Entry) => !identityDiffers(item.monitor.state.identity, signal.identity) && item.monitor.state.kind === kind && (!signal.target || !targetDiffers(item.monitor.state.target, signal.target)) && attributable(signal, item.monitor.state)
    const candidates = signal.monitorId ? undefined : [...this.entries.values()].filter(sameTarget)
    let entry = signal.monitorId ? this.entries.get(signal.monitorId) : candidates?.find((item) => item.monitor.state.lifecycle !== 'ended') ?? candidates?.[0]
    if (!entry && this.modeFor(kind) === 'shadow' && hasRoutingKey(signal)) {
      const handle = this.openRecord({ kind, identity: signal.identity, target: signal.target ?? { type: kind, id: signal.identity.taskId }, authority: 'observer', ownerToken: signal.ownerToken }, signal.monitorId)
      if (handle) entry = this.entries.get(handle.monitorId)
    }
    if (!entry) return
    const state = entry.monitor.state
    if (signal.target && targetDiffers(state.target, signal.target)) { state.signalsIgnored++; return }
    if (identityDiffers(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || !attributable(signal, state) || differs(state.ownerToken, signal.ownerToken)) { state.signalsIgnored++; return }
    if (state.lifecycle === 'ended') {
      if (signal.kind === 'terminal' && signal.outcome) { entry.monitor.recordLateOutcome(signal.outcome); state.signalsAccepted++ } else state.signalsIgnored++
      return
    }
    const now = signal.at?.monotonic ?? this.clock.monotonicNow()
    this.write(entry, 'signal', signal.kind)
    this.touch(entry)
    if (signal.kind === 'control') {
      state.signalsAccepted++
      if (signal.control === 'pause') this.pause(state.monitorId)
      else if (signal.control === 'resume') this.resume(state.monitorId)
      else if (signal.control === 'release' && signal.releaseReason && releaseReasons.includes(signal.releaseReason)) this.release(state.monitorId, signal.releaseReason)
      // 运行归属换手：本宿主不再是归属持有者，监测随调用方失活而结束（没有归属的宿主只能观察，不能裁决）
      else if (signal.control === 'owner-changed') this.finish(entry, 'inactive', 'caller-inactive', 'ownership')
      else if (signal.control === 'wake' && !this.checkPriority(entry)) this.finish(entry, 'woken', 'wake-condition', 'caller')
      return
    }
    if (signal.kind === 'verdict') {
      if (entry.mode === 'shadow' && signal.verdict) { state.signalsAccepted++; this.write(entry, 'verdict', signal.verdict.detail); this.finish(entry, signal.verdict.exit, signal.verdict.reasonCode, 'caller', signal.verdict.detail) }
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
    let effect = entry.strategy.accepts(signal) ? this.withoutCountedEvidence(signal, entry.strategy.interpret(signal, entry.monitor.snapshot())) : undefined
    // 任何出口的终态与唤醒都过同一套优先级（调用方失活、采样到的终态优先），不只限 terminal 信号
    if (effect && signal.kind !== 'terminal' && (effect.terminal || effect.wake) && this.checkPriority(entry)) return
    const wasDead = state.liveness === 'dead'
    if (!effect || entry.monitor.apply(effect, now) === 'ignored') state.signalsIgnored++
    else {
      state.signalsAccepted++
      if (effect.terminal && isTerminalOutcome(effect.terminal.outcome)) this.finish(entry, 'settled', settledReason(effect.terminal.outcome, wasDead), 'target')
      else if (effect.wake) this.finish(entry, 'woken', effect.wake, 'caller')
    }
    if (entry.mode === 'enforce') this.reschedule()
  }
  /** R5/I05：只计数的信号种类、非证据的证据种类，只保留租约时间戳与非证据种类的记录，进展 / 终态 / 存活证据一律去掉 */
  private withoutCountedEvidence(signal: MonitorSignal, effect: StrategyEffect | undefined): StrategyEffect | undefined {
    // 触发条件：信号种类本身只计数，或信号自带的证据种类属于非证据（如带 platform-heartbeat 标签的 progress）
    if (!effect || (!countedSignalKinds.has(signal.kind) && (signal.evidence === undefined || !nonEvidenceKinds.has(signal.evidence)))) return effect
    const gated: StrategyEffect = {}
    if (effect.lease) gated.lease = true
    if (effect.evidence !== undefined && nonEvidenceKinds.has(effect.evidence)) gated.evidence = effect.evidence
    return gated.lease || gated.evidence ? gated : undefined
  }
  /** 把目标终态写入并结束；终态随 effect 一并写入的路径只做定性，不重复写 */
  private settle(entry: Entry, outcome: MonitorTargetOutcome, evidence: MonitorEvidenceKind): void {
    const wasDead = entry.monitor.state.liveness === 'dead'
    if (entry.monitor.apply({ terminal: { outcome, evidence } }, this.clock.monotonicNow()) !== 'accepted') return
    this.touch(entry)
    this.finish(entry, 'settled', settledReason(outcome, wasDead), 'target')
  }
  /** 同一次求值的优先级（R11 前两档）：调用方失活 → 目标终态；返回 true 表示已按更高优先级结束 */
  private checkPriority(entry: Entry): boolean {
    if (entry.mode !== 'enforce' || entry.monitor.state.lifecycle !== 'open') return false
    try {
      const classification = entry.strategy.classify(entry.read?.(), entry.monitor.snapshot())
      if (this.disposed || entry.monitor.state.lifecycle !== 'open') return true
      if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return true }
      if (classification.terminal && classification.targetOutcome !== undefined && isTerminalOutcome(classification.targetOutcome)) { this.settle(entry, classification.targetOutcome, 'target-status'); return true }
    } catch (error) { this.error(error) }
    return false
  }
  private finish(entry: Entry, exit: MonitorEnd['exit'], reasonCode: MonitorReasonCode, endedBy: MonitorEnd['endedBy'], detail?: string): void {
    const ended = this.endRecord(entry, exit, reasonCode, endedBy, detail)
    if (!ended) return
    this.notify(entry, ended)
    if (entry.mode === 'enforce') this.reschedule()
  }
  /** 只落结束事实与 trace，不通知（dispose 分两步用） */
  private endRecord(entry: Entry, exit: MonitorEnd['exit'], reasonCode: MonitorReasonCode, endedBy: MonitorEnd['endedBy'], detail?: string): { end: MonitorEnd; authoritative: boolean } | undefined {
    const end = entry.monitor.end({ exit, reasonCode, endedBy, evidenceKind: entry.monitor.state.evidenceKind, ...(detail === undefined ? {} : { detail }) }, this.now())
    if (!end) return
    this.write(entry, 'ended', reasonCode)
    // 是否握有裁决权在 trace 之后判定：TraceSink 若同步改了模式，不沿用旧判断
    return { end, authoritative: entry.mode === 'enforce' && entry.monitor.state.authority === 'owner' }
  }
  private notify(entry: Entry, ended: { end: MonitorEnd; authoritative: boolean }): void {
    // 先交付结束事实再回调：其后的任何异常都不能吞掉已提交的结束
    if (ended.authoritative) {
      entry.resolve(ended.end)
      try { entry.onEnded?.(ended.end, entry.handle) } catch (error) { this.error(error) }
    }
    // 结束后不再持有业务闭包；迟到终态只落在记录上
    entry.read = entry.onEnded = entry.onHeartbeat = undefined
  }
  /** 管理器裁决（总上限 / 空转 / 未知预算）：没有运行归属的观察记录只记「本该裁决」的预测并继续观察，
   *  不被裁决结束（R9/I12：没有运行归属的宿主只能观察，不能裁决） */
  private verdict(entry: Entry, exit: 'capped' | 'idle-expired', reasonCode: MonitorReasonCode): void {
    if (entry.monitor.state.authority === 'observer') {
      const key = `${exit}:${reasonCode}`
      if (entry.wouldEndKeys.has(key)) return
      entry.wouldEndKeys.add(key)
      this.touch(entry)
      this.write(entry, 'would-end', reasonCode)
      return
    }
    this.finish(entry, exit, reasonCode, 'manager')
  }
  private signature(entry: Entry): string {
    const state = entry.monitor.state
    return `${state.liveness}|${state.progress}|${state.targetOutcome}|${state.lastEvidenceAt}|${state.lastReportedAt}`
  }
  private evaluate(entry: Entry): void {
    const state = entry.monitor.state
    if (state.lifecycle !== 'open') return
    const before = this.signature(entry)
    const now = this.clock.monotonicNow()
    // 求值与调度用同一份有效预算（策略按存活状态筛选）。各用各的会让策略排出的截止到了却没有任何状态会变，调度器零延迟空转
    const budgets = entry.strategy.budgets(entry.monitor.snapshot())
    let facts: unknown
    try { facts = entry.read?.() } catch (error) { this.error(error) }
    // 读取事实期间可能被关停或被结束
    if (this.disposed || state.lifecycle !== 'open') return
    let classification: MonitorClassification
    try { classification = entry.strategy.classify(facts, entry.monitor.snapshot()) } catch (error) { this.error(error); classification = { liveness: 'unknown' } }
    if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return }
    if (classification.terminal && classification.targetOutcome !== undefined && isTerminalOutcome(classification.targetOutcome)) { this.settle(entry, classification.targetOutcome, 'target-status'); return }
    if (classification.targetOutcome === 'running') state.targetOutcome = 'running'
    if (state.liveness !== 'dead') {
      if (classification.liveness === 'dead') state.liveness = 'dead'
      else if (classification.liveness === 'alive') { state.liveness = 'alive'; state.lastEvidenceAt = now }
      else if (state.liveness === 'alive' && budgets.evidenceTtlMs !== undefined && now >= (state.lastEvidenceAt ?? state.startedAt) + Math.max(1, budgets.evidenceTtlMs)) state.liveness = 'unknown'
    }
    const progressAt = state.lastProgressAt ?? state.startedAt
    if (budgets.stallMs !== undefined && now >= progressAt + Math.max(0, budgets.stallMs)) state.progress = 'stalled'
    else if (budgets.quietMs !== undefined && now >= progressAt + Math.max(0, budgets.quietMs)) state.progress = 'quiet'
    const evidenceAt = Math.max(state.startedAt, state.lastEvidenceAt ?? state.startedAt)
    // R11 顺序：总上限 → 空转 / 未知预算。观察记录不结束，继续把余下到期的裁决也记成预测
    if (budgets.totalMs !== undefined && now >= state.startedAt + Math.max(0, budgets.totalMs)) { this.verdict(entry, 'capped', 'total-cap'); if (this.ended(entry)) return }
    if (state.liveness === 'dead' && budgets.idleMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + Math.max(0, budgets.idleMs))) { this.verdict(entry, 'idle-expired', 'idle-budget'); if (this.ended(entry)) return }
    if (state.liveness === 'unknown' && budgets.unknownMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + Math.max(0, budgets.unknownMs))) { this.verdict(entry, 'idle-expired', 'unknown-budget'); if (this.ended(entry)) return }
    if (budgets.heartbeatMs !== undefined && now >= Math.max(state.startedAt, state.lastReportedAt ?? state.startedAt) + Math.max(1, budgets.heartbeatMs)) {
      state.lastReportedAt = now
      if (state.authority === 'owner' && entry.mode === 'enforce' && !this.disposed) { try { entry.onHeartbeat?.(entry.monitor.snapshot()) } catch (error) { this.error(error) } }
    }
    if (this.signature(entry) !== before) this.touch(entry)
  }
  private reschedule(): void {
    const revision = ++this.revision
    this.timer?.cancel()
    this.timer = undefined
    if (this.disposed) return
    try {
      const now = this.clock.monotonicNow()
      let earliest: number | undefined
      for (const entry of this.entries.values()) {
        if (entry.mode !== 'enforce') continue
        const state = entry.monitor.state
        if (state.lifecycle === 'ended') continue
        state.revision++
        const budgets = entry.strategy.budgets(entry.monitor.snapshot())
        const idle = state.liveness === 'dead' ? budgets.idleMs : state.liveness === 'unknown' ? budgets.unknownMs : undefined
        if (state.lifecycle === 'open' && idle !== undefined && Number.isFinite(idle)) state.idleDeadline = Math.max(state.idleDeadline ?? -Infinity, Math.max(state.startedAt, state.lastEvidenceAt ?? state.startedAt) + Math.max(0, idle))
        // 上次求值之后没有任何变化的记录，它已到期的截止再求值也不会有结果（观察记录记过预测的裁决、策略与求值口径不一致的截止）：
        // 跳过这些只看更晚的，否则会零延迟空转；从未求值过的记录（evaluatedVersion < 0）不适用
        const inert = entry.evaluatedVersion === entry.version
        for (const item of monitorDeadlines(entry.monitor.snapshot(), budgets)) {
          if (inert && item.at <= now) continue
          if (earliest === undefined || item.at < earliest) earliest = item.at
        }
      }
      // 计算期间若有同步重入（策略里改模式、开关记录），以那次重排装上的定时器为准，这里不再覆盖
      if (earliest === undefined || revision !== this.revision) return
      this.timer = this.clock.schedule(Math.max(0, earliest - now), () => {
        if (revision !== this.revision) return
        this.timer = undefined
        try {
          for (const entry of [...this.entries.values()]) {
            if (entry.mode !== 'enforce') continue
            // 记下求值前的版本：求值改了状态就不算「已求值且无变化」，到期截止允许再求值一轮
            const seen = entry.version
            this.evaluate(entry)
            entry.evaluatedVersion = seen
          }
        } catch (error) { this.error(error) }
        this.reschedule()
      })
    } catch (error) { this.error(error) }
  }
  release(value: string | MonitorTargetKey | MonitorIdentity, reasonCode: MonitorReasonCode): void {
    if (!releaseReasons.includes(reasonCode)) return
    for (const entry of this.find(value)) {
      if (entry.mode === 'enforce') this.evaluate(entry)
      this.finish(entry, 'released', reasonCode, 'caller')
    }
  }
  pause(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.pause(this.clock.monotonicNow()); this.touch(entry); if (entry.mode === 'enforce') this.reschedule() }
  resume(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.resume(this.clock.monotonicNow()); this.touch(entry); if (entry.mode === 'enforce') this.reschedule() }
  settleTarget(value: string | MonitorTargetKey, outcome: MonitorTargetOutcome): void {
    if (!isTerminalOutcome(outcome)) return
    for (const entry of this.find(value)) {
      if (entry.monitor.state.lifecycle === 'ended') entry.monitor.recordLateOutcome(outcome)
      else if (!this.checkPriority(entry)) this.settle(entry, outcome, 'target-result')
    }
  }
  takeLateDelivery(id: string): MonitorTargetOutcome | undefined { return this.entries.get(id)?.monitor.takeLateDelivery() }
  markDelivered(id: string, at?: number): boolean { return this.entries.get(id)?.monitor.markDelivered(at ?? this.clock.monotonicNow()) ?? false }
  get(id: string): MonitorSnapshot | undefined { return this.entries.get(id)?.monitor.snapshot() }
  /** 只读查询（展示用）：按身份模糊匹配，不要求区分键 */
  findByIdentity(identity: MonitorIdentity): MonitorSnapshot[] { return [...this.entries.values()].filter((entry) => !identityDiffers(entry.monitor.state.identity, identity)).map((entry) => entry.monitor.snapshot()) }
  list(kind?: MonitorKind): MonitorSnapshot[] { return [...this.entries.values()].filter((entry) => !kind || entry.monitor.state.kind === kind).map((entry) => entry.monitor.snapshot()) }
  listWaitingOn(id: string): MonitorSnapshot[] { return this.list().filter((entry) => entry.waitsOn === id) }
  drainTrace(): MonitorTraceEntry[] { return this.trace.splice(0) }
  isIdle(): boolean { return ![...this.entries.values()].some((entry) => entry.mode === 'enforce' && entry.monitor.state.lifecycle !== 'ended') }
  dispose(reasonCode: MonitorReasonCode): void {
    this.disposed = true
    this.revision++
    this.timer?.cancel()
    this.timer = undefined
    // 先把全部记录落成 released，再逐条通知：前一条的结束回调里若去结算别的记录或改模式，改不掉其余记录的 released 出口与裁决权判断
    const ended: { entry: Entry; result: { end: MonitorEnd; authoritative: boolean } }[] = []
    for (const entry of this.entries.values()) { const result = this.endRecord(entry, 'released', releaseReasons.includes(reasonCode) ? reasonCode : 'disposed', 'caller'); if (result) ended.push({ entry, result }) }
    for (const item of ended) this.notify(item.entry, item.result)
  }
}

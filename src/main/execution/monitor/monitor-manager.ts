import type { CancelHandle, MonitorClock } from './monitor-clock'
import { Monitor, isTerminalOutcome, monitorDeadlines, normalizeBudgets, type MonitorDeliveryReceipt, type MonitorEnd, type MonitorSnapshot, type MonitorState, type StrategyEffect } from './monitor'
import type { MonitorEvidenceKind, MonitorIdentity, MonitorKind, MonitorLiveness, MonitorProgress, MonitorReasonCode, MonitorSignal, MonitorSignalKind, MonitorSignalPort, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'
import { builtInStrategies, type MonitorClassification, type MonitorStrategy } from './strategies'

export type MonitorMode = 'off' | 'shadow' | 'enforce'
export interface MonitorModeConfig { default: MonitorMode; kinds?: Partial<Record<MonitorKind, MonitorMode>> }
export interface MonitorTraceEntry { seq: number; at: { monotonic: number; wall: number }; monitorId: string; kind: MonitorKind; type: 'opened' | 'signal' | 'liveness' | 'progress' | 'ended' | 'would-end' | 'verdict' | 'error'; detail?: string }
export interface TraceSink { write(entry: MonitorTraceEntry): void }
export interface MonitorReleaseOptions {
  /** 跳过释放前求值（用于回合主动取消/立即发送/拆除/关机等调用方显式退场，避免事件循环晚到时把取消错裁成 idle-expired/capped） */
  skipEvaluation?: boolean
}
export interface MonitorHandle { monitorId: string; ended: Promise<MonitorEnd>; snapshot(): MonitorSnapshot; release(reasonCode: MonitorReasonCode, options?: MonitorReleaseOptions): void; pause(): void; resume(): void }
export interface MonitorOpenOptions { kind: MonitorKind; identity: MonitorIdentity; target: MonitorTargetRef; ownerToken?: string; authority?: 'owner' | 'observer'; waitsOn?: string; deliveryObligation?: boolean; deferInitialBudgets?: boolean; budgets?: MonitorBudgets; strategy?: MonitorStrategy; read?: () => unknown; onEnded?: (end: MonitorEnd, handle: MonitorHandle) => void; onHeartbeat?: (snap: MonitorSnapshot) => void; onStateChange?: (snap: MonitorSnapshot, prev: { liveness: MonitorLiveness; progress: MonitorProgress }) => void }
/** 按身份与目标定位一条记录：目标终态、释放这类写操作必须给出完整目标键，不能只凭 taskId / runId 写给一次运行里的所有监测 */
export interface MonitorTargetKey { identity: MonitorIdentity; target: MonitorTargetRef }
export interface MonitorManagerOptions {
  clock: MonitorClock
  hostInstanceId: string
  mode: MonitorModeConfig
  traceSink?: TraceSink
  ringCapacity?: number
  /** 已结束记录保留上限（默认 512；超出时惰性淘汰可回收记录，零额外定时器；未送达的迟到结果与在途凭据受保护） */
  endedRetentionLimit?: number
  /** 已结束可回收记录的最大保留时长（ms，默认 30 分钟；仅在惰性清理/prune 时生效，不建后台定时器） */
  endedRetentionMs?: number
  onError?: (error: unknown) => void
  ids?: () => string
}
interface Entry {
  monitor: Monitor
  mode: MonitorMode
  openedMode: MonitorMode
  openedAuthoritative: boolean
  deferInitialBudgets: boolean
  strategy: MonitorStrategy
  read?: MonitorOpenOptions['read']
  onEnded?: MonitorOpenOptions['onEnded']
  onHeartbeat?: MonitorOpenOptions['onHeartbeat']
  onStateChange?: MonitorOpenOptions['onStateChange']
  resolve: (end: MonitorEnd) => void
  handle: MonitorHandle
  backgroundStatusFingerprint?: string
  wouldEndKeys: Set<string>
  version: number
  evaluatedVersion: number
  evaluatedAt: number
  evaluating: boolean
  endedAtMonotonic?: number
  endedOrder?: number
}
type TargetKey = { kind: MonitorKind; identity: MonitorIdentity; target: MonitorTargetRef }
type SignalSource = { monitorId?: string; identity: MonitorIdentity; target?: MonitorTargetRef }
type MonitorBudgets = MonitorSnapshot['budgets']

const DEFAULT_ENDED_RETENTION_LIMIT = 512
const DEFAULT_ENDED_RETENTION_MS = 30 * 60_000

// R2「不符才无效」：缺字段不当成不符。但只有 taskId 不足以把一条信号定位到某条记录（§5.1：monitorId 不能用 taskId 代替），
// 所以按身份投递 / 释放还必须对得上一个区分键：定向 monitorId；目标带 attempt 时必须是同一个 attempt；否则 runId / turnId / generation 之一
const differs = (left: unknown, right: unknown): boolean => left !== undefined && right !== undefined && left !== right
const identityDiffers = (left: MonitorIdentity, right: MonitorIdentity): boolean => left.taskId !== right.taskId || differs(left.runId, right.runId) || differs(left.turnId, right.turnId) || differs(left.generation, right.generation)
const targetDiffers = (left: MonitorTargetRef, right: MonitorTargetRef): boolean => left.type !== right.type || left.id !== right.id || differs(left.attempt, right.attempt) || differs(left.runId, right.runId)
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
  private claimSequence = 0
  private endedSequence = 0
  private disposed = false
  constructor(options: MonitorManagerOptions) {
    this.options = options
    this.clock = options.clock
    this.mode = options.mode
    this.port = { deliver: (signal) => { try { this.deliver(signal) } catch (error) { this.error(error) } } }
  }
  modeFor(kind: MonitorKind): MonitorMode { return this.mode.kinds?.[kind] ?? this.mode.default }
  /** 暴露只读单调时钟供宿主协调器与内核共享单一单调时间域（R11 / §14.2） */
  monotonicNow(): number { return this.clock.monotonicNow() }
  /** 暴露当前唯一物理定时器句柄（只读兼容投影用，绝不建第二套定时器） */
  activeTimerHandle(): unknown { return this.timer?.timer }
  /** 宿主管理器是否已关停（disposed 后禁止新开受控操作与补发正式事件） */
  isDisposed(): boolean { return this.disposed }
  setMode(mode: MonitorModeConfig): void {
    const owners: TargetKey[] = []
    for (const entry of this.entries.values()) {
      const state = entry.monitor.state
      // H3-R：历史 shadow 创建的记录永不追溯升权为 enforce，因此不参与 enforce 唯一 owner 冲突判定
      if (entry.openedMode !== 'enforce' || (mode.kinds?.[state.kind] ?? mode.default) !== 'enforce' || state.authority !== 'owner' || state.lifecycle === 'ended') continue
      if (owners.some((existing) => couldBeSameTarget(existing, state))) throw new Error('Monitor target already has an owner')
      owners.push(state)
    }
    this.mode = mode
    const downgraded: Array<{ entry: Entry; result: { end: MonitorEnd; authoritative: boolean } }> = []
    let enforceAffected = false
    for (const entry of this.entries.values()) {
      const state = entry.monitor.state
      const prevMode = entry.mode
      const requestedMode = this.modeFor(state.kind)
      // H3-R：历史 shadow 创建的记录绝不因 setMode(enforce) 升权为 enforce（保持纯观察 shadow，零定时器、零回调、零 owner 占位）
      const nextMode: MonitorMode = entry.openedMode === 'shadow' && requestedMode === 'enforce' ? 'shadow' : requestedMode
      if (prevMode === nextMode) continue
      const wasEnforce = prevMode === 'enforce'
      const isEnforce = nextMode === 'enforce'
      const wasEnforceOwner = wasEnforce && entry.openedAuthoritative && state.authority === 'owner' && state.lifecycle !== 'ended'
      entry.mode = nextMode
      this.touch(entry)
      // 门 5：仅当在途记录实际进出 enforce 时才重排定时器；切换其他种类的 off↔shadow 绝不取消或重挂仍在 enforce 的定时器
      if (state.lifecycle !== 'ended' && (wasEnforce || isEnforce)) enforceAffected = true
      // 在途 enforce+owner 降级到 shadow/off 时立刻以 released 收口：不触发 onEnded（shadow 零业务回调），
      // 但兑现 handle.ended 让挂起在 await handle.ended 上的业务等待立即退出并归还调度槽（H3）
      if (wasEnforceOwner && !isEnforce) {
        const result = this.endRecord(entry, 'released', 'disposed', 'caller')
        if (result) downgraded.push({ entry, result })
      }
    }
    for (const item of downgraded) this.notify(item.entry, item.result)
    if (downgraded.length) this.evictBucket('observer')
    if (enforceAffected) this.reschedule()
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
        if (existing.openedAuthoritative && existing.mode === 'enforce' && state.authority === 'owner' && state.lifecycle !== 'ended' && couldBeSameTarget(state, { kind: options.kind, identity: options.identity, target: options.target })) throw new Error('Monitor target already has an owner')
      }
    }
    const strategy = options.strategy ?? builtInStrategies[options.kind]
    if (!strategy) throw new Error(`No monitor strategy for ${options.kind}`)
    const id = monitorId ?? this.options.ids?.() ?? `${this.options.hostInstanceId}:${++this.idSequence}`
    if (this.entries.has(id)) throw new Error(`Duplicate monitor ID: ${id}`)
    this.evictBucket(mode === 'enforce' && authority === 'owner' ? 'business' : 'observer')
    const monitor = new Monitor({ monitorId: id, kind: options.kind, hostInstanceId: this.options.hostInstanceId, identity: options.identity, target: options.target, ownerToken: options.ownerToken, authority, waitsOn: options.waitsOn, deliveryObligation: options.deliveryObligation === true, budgets: normalizeBudgets(options.budgets ?? {}), startedAt: this.clock.monotonicNow() })
    let resolve!: (end: MonitorEnd) => void
    const ended = new Promise<MonitorEnd>((done) => { resolve = done })
    const handle: MonitorHandle = { monitorId: id, ended, snapshot: () => monitor.snapshot(), release: (reason, releaseOpts) => this.release(id, reason, releaseOpts), pause: () => this.pause(id), resume: () => this.resume(id) }
    // H3-R：shadow 下创建的记录不保留任何业务回调/采样闭包，且永久锁定在纯观察态（openedMode='shadow'），绝不因后续升权执行业务副作用
    const isShadow = mode === 'shadow'
    const entry: Entry = { monitor, mode, openedMode: mode, openedAuthoritative: mode === 'enforce' && authority === 'owner', deferInitialBudgets: options.deferInitialBudgets === true, strategy, read: isShadow ? undefined : options.read, onEnded: isShadow ? undefined : options.onEnded, onHeartbeat: isShadow ? undefined : options.onHeartbeat, onStateChange: isShadow ? undefined : options.onStateChange, resolve, handle, wouldEndKeys: new Set(), version: 0, evaluatedVersion: -1, evaluatedAt: -Infinity, evaluating: false }
    this.entries.set(id, entry)
    this.write(entry, 'opened')
    if (mode === 'enforce') { this.runEvaluation(entry, { isEntry: true }); this.reschedule() }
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
    // 按身份匹配时在 enforce 模式下严格隔离历史 shadow 记录：在途授权业务记录优先，其次仍在等待迟到终态的已结束授权业务记录，
    // 再其次在途/已结束 enforce 观察记录；历史 shadow 绝不得截胡业务记录（含已触顶等待迟到终态的记录）
    const sameTarget = (item: Entry) => !identityDiffers(item.monitor.state.identity, signal.identity) && item.monitor.state.kind === kind && (!signal.target || !targetDiffers(item.monitor.state.target, signal.target)) && attributable(signal, item.monitor.state)
    const candidates = signal.monitorId ? undefined : [...this.entries.values()].filter(sameTarget)
    const pickCandidate = (list: Entry[] | undefined): Entry | undefined => {
      if (!list?.length) return undefined
      const liveOwner = list.find((item) => item.openedAuthoritative && item.mode === 'enforce' && item.monitor.state.lifecycle !== 'ended')
      if (liveOwner) return liveOwner
      if (this.modeFor(kind) === 'enforce') {
        const awaitingLateOwner = list.find((item) => item.openedAuthoritative && item.mode === 'enforce' && item.monitor.state.lifecycle === 'ended' && !isTerminalOutcome(item.monitor.state.end?.targetOutcome) && !item.monitor.state.lateTargetOutcome)
        if (awaitingLateOwner) return awaitingLateOwner
        const liveEnforce = list.find((item) => item.mode === 'enforce' && item.monitor.state.lifecycle !== 'ended')
        if (liveEnforce) return liveEnforce
        return list.find((item) => item.mode === 'enforce')
      }
      return list.find((item) => item.monitor.state.lifecycle !== 'ended') ?? list[0]
    }
    let entry = signal.monitorId ? this.entries.get(signal.monitorId) : pickCandidate(candidates)
    if (!entry && this.modeFor(kind) === 'shadow' && hasRoutingKey(signal)) {
      const handle = this.openRecord({ kind, identity: signal.identity, target: signal.target ?? { type: kind, id: signal.identity.taskId }, authority: 'observer', ownerToken: signal.ownerToken }, signal.monitorId)
      if (handle) entry = this.entries.get(handle.monitorId)
    }
    if (!entry) return
    const state = entry.monitor.state
    if (signal.target && targetDiffers(state.target, signal.target)) { state.signalsIgnored++; return }
    if (signal.target?.runId !== undefined && signal.targetRunId !== undefined && signal.target.runId !== signal.targetRunId) { state.signalsIgnored++; return }
    if (differs(state.target.runId, signal.targetRunId)) { state.signalsIgnored++; return }
    if (identityDiffers(state.identity, signal.identity) || (signal.monitorId !== undefined && signal.monitorId !== state.monitorId) || !attributable(signal, state) || differs(state.ownerToken, signal.ownerToken)) { state.signalsIgnored++; return }
    if (state.lifecycle === 'ended') {
      // H2：迟到终态与在途路径共用同一套策略与 R5/I05 证据门禁，且严格核验已绑定的目标 runId，绝不允许非证据或匿名信号伪造迟到终态
      const lateEffect = entry.strategy.accepts(signal) ? this.withoutCountedEvidence(signal, entry.strategy.interpret(signal, entry.monitor.snapshot())) : undefined
      if (lateEffect?.terminal && isTerminalOutcome(lateEffect.terminal.outcome) && (state.target.runId === undefined || lateEffect.terminal.targetRunId === state.target.runId) && entry.monitor.recordLateOutcome(lateEffect.terminal.outcome, lateEffect.terminal.targetRunId)) {
        state.signalsAccepted++
      } else {
        state.signalsIgnored++
      }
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
      else if (signal.control === 'wake' && !this.checkPriority(entry)) {
        const wakeReason = signal.detail === 'manual-complete' ? 'manual-complete' : 'wake-condition'
        this.finish(entry, 'woken', wakeReason, 'caller')
      }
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
    const prevLiveness = state.liveness
    const prevProgress = state.progress
    if (!effect || entry.monitor.apply(effect, now) === 'ignored') state.signalsIgnored++
    else {
      state.signalsAccepted++
      if (effect.terminal && isTerminalOutcome(effect.terminal.outcome)) this.finish(entry, 'settled', settledReason(effect.terminal.outcome, wasDead), 'target')
      else if (effect.wake) this.finish(entry, 'woken', effect.wake, 'caller')
      else if (entry.mode === 'enforce' && (state.liveness !== prevLiveness || state.progress !== prevProgress)) {
        if (state.liveness !== prevLiveness) this.write(entry, 'liveness', state.liveness)
        if (state.progress !== prevProgress) this.write(entry, 'progress', state.progress)
        if (entry.openedAuthoritative && state.authority === 'owner' && !this.disposed) {
          try { entry.onStateChange?.(entry.monitor.snapshot(), { liveness: prevLiveness, progress: prevProgress }) } catch (error) { this.error(error) }
        }
      }
    }
    if (entry.mode === 'enforce') this.reschedule()
  }
  /** R5/I05：只计数的信号种类、非证据的证据种类，只保留租约时间戳与非证据种类的记录，进展 / 终态 / 存活证据一律去掉 */
  private withoutCountedEvidence(signal: MonitorSignal, effect: StrategyEffect | undefined): StrategyEffect | undefined {
    if (!effect) return undefined
    // 触发条件：信号种类本身只计数，或信号/策略产出的证据种类属于非证据（如带 platform-heartbeat 标签的 progress/terminal）
    const signalBlocked = countedSignalKinds.has(signal.kind) || (signal.evidence !== undefined && nonEvidenceKinds.has(signal.evidence))
    if (signalBlocked) {
      const gated: StrategyEffect = {}
      if (effect.lease) gated.lease = true
      if (effect.evidence !== undefined && nonEvidenceKinds.has(effect.evidence)) gated.evidence = effect.evidence
      return gated.lease || gated.evidence ? gated : undefined
    }
    const terminalBlocked = effect.terminal !== undefined && nonEvidenceKinds.has(effect.terminal.evidence)
    if (!terminalBlocked) return effect
    const { terminal: _dropped, ...rest } = effect
    return Object.keys(rest).length ? rest : undefined
  }
  /** 把目标终态写入并结束；终态随 effect 一并写入的路径只做定性，不重复写 */
  private settle(entry: Entry, outcome: MonitorTargetOutcome, evidence: MonitorEvidenceKind, targetRunId?: string): void {
    const wasDead = entry.monitor.state.liveness === 'dead'
    if (entry.monitor.apply({ terminal: { outcome, evidence, ...(targetRunId === undefined ? {} : { targetRunId }) } }, this.clock.monotonicNow()) !== 'accepted') return
    this.touch(entry)
    this.finish(entry, 'settled', settledReason(outcome, wasDead), 'target')
  }
  /** 多任务后台等待等策略按独立任务 TTL/终态撤销产出当前权威聚合态时，在冻结 MonitorEnd 前同步收敛 state，绝不篡改 lastEvidenceAt */
  private syncAuthoritativeState(state: MonitorState, classification: MonitorClassification): void {
    if (!classification.authoritativeState) return
    if (classification.targetOutcome === 'running') state.targetOutcome = 'running'
    else if (classification.targetOutcome === 'unknown' && state.targetOutcome === 'running') state.targetOutcome = 'unknown'
    if (state.liveness !== 'dead') {
      if (classification.liveness === 'dead') state.liveness = 'dead'
      else if (classification.liveness === 'unknown') state.liveness = 'unknown'
      else if (classification.liveness === 'alive') state.liveness = 'alive'
    }
  }
  /** 同一次求值的优先级（R11 前两档）：调用方失活 → 目标终态；返回 true 表示已按更高优先级结束。
   *  绝不赋予通用 checkPriority 匿名终态归因能力（H1-R）：已绑定 target.runId 时非 lost 终态必须携带匹配的 targetRunId，否则按 superseded 收口 */
  private checkPriority(entry: Entry): boolean {
    if (entry.mode !== 'enforce' || entry.monitor.state.lifecycle !== 'open') return false
    try {
      const classification = entry.strategy.classify(entry.read?.(), entry.monitor.snapshot())
      if (this.disposed || entry.monitor.state.lifecycle !== 'open') return true
      this.syncAuthoritativeState(entry.monitor.state, classification)
      if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return true }
      if (classification.terminal && classification.targetOutcome !== undefined && isTerminalOutcome(classification.targetOutcome)) {
        const boundRunId = entry.monitor.state.target.runId
        if (boundRunId !== undefined && classification.targetRunId !== boundRunId && classification.targetOutcome !== 'lost') {
          this.finish(entry, 'released', 'superseded', 'ownership')
          return true
        }
        const resolvedRunId = classification.targetOutcome === 'lost' ? (classification.targetRunId ?? boundRunId) : classification.targetRunId
        this.settle(entry, classification.targetOutcome, 'target-status', resolvedRunId)
        return true
      }
    } catch (error) { this.error(error) }
    return false
  }
  private finish(entry: Entry, exit: MonitorEnd['exit'], reasonCode: MonitorReasonCode, endedBy: MonitorEnd['endedBy'], detail?: string): void {
    const ended = this.endRecord(entry, exit, reasonCode, endedBy, detail)
    if (!ended) return
    this.notify(entry, ended)
    this.evictBucket(this.bucketOf(entry), entry.monitor.state.monitorId)
    if (entry.mode === 'enforce') this.reschedule()
  }
  /** 只落结束事实与 trace，不通知（dispose 分两步用） */
  private endRecord(entry: Entry, exit: MonitorEnd['exit'], reasonCode: MonitorReasonCode, endedBy: MonitorEnd['endedBy'], detail?: string): { end: MonitorEnd; authoritative: boolean } | undefined {
    const now = this.now()
    const end = entry.monitor.end({ exit, reasonCode, endedBy, evidenceKind: entry.monitor.state.evidenceKind, ...(detail === undefined ? {} : { detail }) }, now)
    if (!end) return
    entry.endedAtMonotonic = now.monotonic
    entry.endedOrder = ++this.endedSequence
    this.write(entry, 'ended', reasonCode)
    // 是否握有裁决权在 trace 之后判定：TraceSink 若同步改了模式，不沿用旧判断；且历史 shadow 记录永无业务裁决权（H3-R）
    return { end, authoritative: entry.openedAuthoritative && entry.mode === 'enforce' && entry.monitor.state.authority === 'owner' }
  }
  private notify(entry: Entry, ended: { end: MonitorEnd; authoritative: boolean }): void {
    // 先交付结束事实再回调：其后的任何异常都不能吞掉已提交的结束；
    // 曾经以 enforce+owner 建单的等待承诺即使中途降级也必须兑现（防止 await handle.ended 永挂漏槽），但 onEnded 仅在当前仍具裁决权时投递
    if (ended.authoritative || entry.openedAuthoritative) {
      entry.resolve(ended.end)
    }
    if (ended.authoritative) {
      try { entry.onEnded?.(ended.end, entry.handle) } catch (error) { this.error(error) }
    }
    // 结束后不再持有业务闭包；迟到终态只落在记录上
    entry.read = entry.onEnded = entry.onHeartbeat = entry.onStateChange = undefined
  }
  /** 管理器裁决（总上限 / 空转 / 未知预算）：没有运行归属的观察记录只记「本该裁决」的预测并继续观察，
   *  不被裁决结束（R9/I12：没有运行归属的宿主只能观察，不能裁决） */
  private verdict(entry: Entry, exit: 'capped' | 'idle-expired', reasonCode: MonitorReasonCode): void {
    if (!entry.openedAuthoritative || entry.monitor.state.authority === 'observer') {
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
  private runEvaluation(entry: Entry, options?: { isEntry?: boolean }): void {
    if (entry.evaluating) return
    const seen = entry.version
    entry.evaluating = true
    try {
      this.evaluate(entry, options)
    } finally {
      entry.evaluating = false
    }
    // deferInitialBudgets 入口只做身份/终态判定、不求值预算，因此不把当前时刻标为「已求值」，确保 totalMs=0 仍排进定时器
    if (options?.isEntry && entry.deferInitialBudgets) return
    entry.evaluatedVersion = seen
    entry.evaluatedAt = this.clock.monotonicNow()
  }
  private evaluate(entry: Entry, options?: { isEntry?: boolean }): void {
    const state = entry.monitor.state
    if (state.lifecycle !== 'open') return
    const before = this.signature(entry)
    let facts: unknown
    try { facts = entry.read?.() } catch (error) { this.error(error) }
    // 读取事实期间可能被关停或被结束
    if (this.disposed || state.lifecycle !== 'open') return
    let classification: MonitorClassification
    try { classification = entry.strategy.classify(facts, entry.monitor.snapshot()) } catch (error) { this.error(error); classification = { liveness: 'unknown' } }
    // 调度、预算、轮询与结束耗时共用同一单调时间域（clock.monotonicNow）；系统钟早醒在触发入口按 isDueAt 重挂，不伪造到期
    const now = this.clock.monotonicNow()
    if (!options?.isEntry && state.budgets.pollMs !== undefined) state.lastPollAt = now
    // B3：首次观察到实际子运行 runId 时即刻冻结到 target.runId；若在途期间子运行被独立替换，原监测按 superseded 立即收口不认领新运行
    if (classification.targetRunId !== undefined) {
      if (state.target.runId === undefined) {
        entry.monitor.bindTargetRunId(classification.targetRunId)
      } else if (state.target.runId !== classification.targetRunId) {
        this.finish(entry, 'released', 'superseded', 'ownership')
        return
      }
    }
    // R11 完整优先级：caller inactive → 目标终态 → wake → 总上限 → 空转 / 未知预算 → 心跳
    if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return }
    if (classification.terminal && classification.targetOutcome !== undefined && isTerminalOutcome(classification.targetOutcome)) {
      const boundRunId = state.target.runId
      if (boundRunId !== undefined && classification.targetRunId !== boundRunId && classification.targetOutcome !== 'lost') {
        this.finish(entry, 'released', 'superseded', 'ownership')
        return
      }
      const resolvedRunId = classification.targetOutcome === 'lost' ? (classification.targetRunId ?? boundRunId) : classification.targetRunId
      this.settle(entry, classification.targetOutcome, 'target-status', resolvedRunId)
      return
    }
    if (classification.wake) { this.finish(entry, 'woken', classification.wake, 'caller'); return }
    const prevLiveness = state.liveness
    const prevProgress = state.progress
    if (classification.authoritativeState) {
      this.syncAuthoritativeState(state, classification)
    } else {
      if (classification.targetOutcome === 'running') state.targetOutcome = 'running'
      else if (classification.targetOutcome === 'unknown' && state.targetOutcome === 'running') state.targetOutcome = 'unknown'
    }
    // 求值与调度用同一份有效预算（策略按存活状态筛选）；存活状态变化后立即刷新预算
    let budgets = entry.strategy.budgets(entry.monitor.snapshot())
    if (!classification.authoritativeState && state.liveness !== 'dead') {
      if (classification.liveness === 'dead') state.liveness = 'dead'
      else if (classification.liveness === 'alive') { state.liveness = 'alive'; state.lastEvidenceAt = now }
      else if (state.liveness === 'alive' && budgets.evidenceTtlMs !== undefined && now >= (state.lastEvidenceAt ?? state.startedAt) + Math.max(1, budgets.evidenceTtlMs)) {
        state.liveness = 'unknown'
        if (state.targetOutcome === 'running') state.targetOutcome = 'unknown'
      }
    }
    if (options?.isEntry && entry.deferInitialBudgets) {
      if (this.signature(entry) !== before) this.touch(entry)
      return
    }
    budgets = entry.strategy.budgets(entry.monitor.snapshot())
    const progressAt = state.lastProgressAt ?? state.startedAt
    if (budgets.stallMs !== undefined && now >= progressAt + Math.max(0, budgets.stallMs)) state.progress = 'stalled'
    else if (budgets.quietMs !== undefined && now >= progressAt + Math.max(0, budgets.quietMs)) state.progress = 'quiet'
    const evidenceAt = Math.max(state.startedAt, state.lastEvidenceAt ?? state.startedAt)
    // R11 顺序：总上限 → 空转 / 未知预算。观察记录不结束，继续把余下到期的裁决也记成预测
    if (budgets.totalMs !== undefined && now >= state.startedAt + Math.max(0, budgets.totalMs)) { this.verdict(entry, 'capped', 'total-cap'); if (this.ended(entry)) return }
    if (state.liveness === 'dead' && budgets.idleMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + Math.max(0, budgets.idleMs))) { this.verdict(entry, 'idle-expired', 'idle-budget'); if (this.ended(entry)) return }
    if (state.liveness === 'unknown' && budgets.unknownMs !== undefined && now >= Math.max(state.idleDeadline ?? -Infinity, evidenceAt + Math.max(0, budgets.unknownMs))) { this.verdict(entry, 'idle-expired', 'unknown-budget'); if (this.ended(entry)) return }
    if (state.liveness !== prevLiveness || state.progress !== prevProgress) {
      if (state.liveness !== prevLiveness) this.write(entry, 'liveness', state.liveness)
      if (state.progress !== prevProgress) this.write(entry, 'progress', state.progress)
      if (entry.openedAuthoritative && state.authority === 'owner' && entry.mode === 'enforce' && !this.disposed) {
        try { entry.onStateChange?.(entry.monitor.snapshot(), { liveness: prevLiveness, progress: prevProgress }) } catch (error) { this.error(error) }
      }
    }
    if (budgets.heartbeatMs !== undefined && now >= Math.max(state.startedAt, state.lastReportedAt ?? state.startedAt) + Math.max(1, budgets.heartbeatMs)) {
      state.lastReportedAt = now
      if (entry.openedAuthoritative && state.authority === 'owner' && entry.mode === 'enforce' && !this.disposed) { try { entry.onHeartbeat?.(entry.monitor.snapshot()) } catch (error) { this.error(error) } }
    }
    if (this.signature(entry) !== before) this.touch(entry)
  }
  /** 该条目是否有一条截止在本轮 now 真正到期（且非已求值无变化的旧截止）：避免短定时器触发误轮询长周期监测，也挡住系统钟早醒 */
  private isDueAt(entry: Entry, now: number): boolean {
    const state = entry.monitor.state
    if (entry.mode !== 'enforce' || state.lifecycle !== 'open') return false
    const budgets = entry.strategy.budgets(entry.monitor.snapshot())
    const inert = entry.evaluatedVersion === entry.version
    for (const item of monitorDeadlines(entry.monitor.snapshot(), budgets)) {
      if (inert && item.kind !== 'poll' && item.at <= entry.evaluatedAt) continue
      if (item.at <= now) return true
    }
    return false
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
        // 上次求值之后没有任何变化的记录，它上次已覆盖的截止（item.at <= evaluatedAt）再求值也不会有结果：
        // 跳过这些只看更晚的截止，否则会零延迟空转；新变化（version !== evaluatedVersion）允许零延迟补求值一轮
        const inert = entry.evaluatedVersion === entry.version
        for (const item of monitorDeadlines(entry.monitor.snapshot(), budgets)) {
          if (inert && item.kind !== 'poll' && item.at <= entry.evaluatedAt) continue
          if (earliest === undefined || item.at < earliest) earliest = item.at
        }
      }
      // 计算期间若有同步重入（策略里改模式、开关记录），以那次重排装上的定时器为准，这里不再覆盖
      if (earliest === undefined || revision !== this.revision) return
      this.timer = this.clock.schedule(Math.max(0, earliest - now), () => {
        if (revision !== this.revision) return
        this.timer = undefined
        try {
          const firedAt = this.clock.monotonicNow()
          for (const entry of [...this.entries.values()]) {
            if (!this.isDueAt(entry, firedAt)) continue
            this.runEvaluation(entry)
          }
        } catch (error) { this.error(error) }
        this.reschedule()
      })
    } catch (error) { this.error(error) }
  }
  /** H5 / H3：严格隔离业务记录（enforce+owner 授权创建）与观察记录（shadow/off/observer 或历史 shadow 升权）的淘汰配额 */
  private bucketOf(entry: Entry): 'business' | 'observer' {
    return entry.openedAuthoritative && entry.mode === 'enforce' && entry.monitor.state.authority === 'owner' ? 'business' : 'observer'
  }
  /** 仅保护明确登记了送达义务且尚未送达的授权业务记录（含正常 settled、capped、idle-expired 与迟到终态），以及已领取未确认的在途凭据（M1 / H5 / H3） */
  private isProtectedEnded(entry: Entry): boolean {
    const state = entry.monitor.state
    if (state.deliveryClaimed) return true
    if (!entry.openedAuthoritative || entry.mode !== 'enforce' || state.authority !== 'owner' || !state.deliveryObligation || state.delivered) return false
    return isTerminalOutcome(state.end?.targetOutcome) || state.end?.exit === 'capped' || state.end?.exit === 'idle-expired' || isTerminalOutcome(state.lateTargetOutcome)
  }
  /** 惰性淘汰指定配额桶内的已结束记录（零额外定时器）：业务桶与观察桶完全独立计数，shadow 观察永不淘汰业务记录 */
  private evictBucket(bucket: 'business' | 'observer', keepId?: string): number {
    const rawLimit = this.options.endedRetentionLimit
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : DEFAULT_ENDED_RETENTION_LIMIT
    const rawTtl = this.options.endedRetentionMs
    const ttlMs = rawTtl !== undefined && Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : DEFAULT_ENDED_RETENTION_MS
    const now = this.clock.monotonicNow()
    const endedEntries: Entry[] = []
    for (const entry of this.entries.values()) {
      if (entry.monitor.state.lifecycle === 'ended' && this.bucketOf(entry) === bucket) endedEntries.push(entry)
    }
    if (!endedEntries.length) return 0
    endedEntries.sort((a, b) => (a.endedOrder ?? 0) - (b.endedOrder ?? 0))
    let removed = 0
    const drop = (entry: Entry) => {
      this.entries.delete(entry.monitor.state.monitorId)
      removed++
    }
    const remaining: Entry[] = []
    for (const entry of endedEntries) {
      const id = entry.monitor.state.monitorId
      const age = now - (entry.endedAtMonotonic ?? now)
      if (id !== keepId && !this.isProtectedEnded(entry) && age > ttlMs) {
        drop(entry)
      } else {
        remaining.push(entry)
      }
    }
    if (remaining.length > limit) {
      let excess = remaining.length - limit
      const afterDisposable: Entry[] = []
      for (const entry of remaining) {
        const id = entry.monitor.state.monitorId
        if (excess > 0 && id !== keepId && !this.isProtectedEnded(entry)) {
          drop(entry)
          excess--
        } else {
          afterDisposable.push(entry)
        }
      }
      const hardCap = Math.max(limit * 4, limit + 16)
      if (afterDisposable.length > hardCap) {
        let hardExcess = afterDisposable.length - hardCap
        for (const entry of afterDisposable) {
          if (hardExcess <= 0) break
          const id = entry.monitor.state.monitorId
          if (id === keepId || entry.monitor.state.deliveryClaimed) continue
          drop(entry)
          hardExcess--
        }
      }
    }
    return removed
  }
  private evictEnded(keepId?: string): number {
    return this.evictBucket('business', keepId) + this.evictBucket('observer', keepId)
  }
  release(value: string | MonitorTargetKey | MonitorIdentity, reasonCode: MonitorReasonCode, options?: MonitorReleaseOptions): void {
    if (!releaseReasons.includes(reasonCode)) return
    for (const entry of this.find(value)) {
      // H4：runEvaluation 入口自带 entry.evaluating 防重入守卫，evaluate 回调内触发 release 不会递归栈溢出；
      // 调用方显式指定 skipEvaluation（如回合层 releaseWaiter/disarm/shutdown）时直接按调用方原因释放，不让逾期预算覆写取消原因
      if (entry.mode === 'enforce' && !options?.skipEvaluation) this.runEvaluation(entry)
      this.finish(entry, 'released', reasonCode, 'caller')
    }
  }
  pause(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.pause(this.clock.monotonicNow()); this.touch(entry); if (entry.mode === 'enforce') this.reschedule() }
  resume(id: string): void { const entry = this.entries.get(id); if (!entry) return; entry.monitor.resume(this.clock.monotonicNow()); this.touch(entry); if (entry.mode === 'enforce') this.reschedule() }
  settleTarget(value: string | MonitorTargetKey, outcome: MonitorTargetOutcome, targetRunId?: string): void {
    if (!isTerminalOutcome(outcome)) return
    if (typeof value !== 'string' && differs(value.target.runId, targetRunId)) return
    const resolvedRunId = targetRunId ?? (typeof value !== 'string' ? value.target.runId : undefined)
    for (const entry of this.find(value)) {
      if (entry.monitor.state.target.runId !== undefined && resolvedRunId !== entry.monitor.state.target.runId) continue
      if (entry.monitor.state.lifecycle === 'ended') entry.monitor.recordLateOutcome(outcome, resolvedRunId)
      else if (!this.checkPriority(entry)) this.settle(entry, outcome, 'target-result', resolvedRunId)
    }
  }
  /** H1-R：明确经过重试谱系验证的排队取消专用结算入口（不污染通用 checkPriority）：
   *  仅对已绑定 target.runId === expectedTargetRunId 的授权业务记录生效；按 R11 仍优先检查 caller inactive，
   *  若采样到异代 runId 或与取消矛盾的非 failed 终态（如匿名 succeeded），绝不归因为原运行成功，一律按 superseded 收口。 */
  settleCancelledRetry(id: string, expectedTargetRunId: string): boolean {
    if (!expectedTargetRunId) return false
    const entry = this.entries.get(id)
    if (!entry || !entry.openedAuthoritative || entry.mode !== 'enforce' || entry.monitor.state.authority !== 'owner') return false
    const state = entry.monitor.state
    if (state.target.runId !== expectedTargetRunId) return false
    if (state.lifecycle === 'ended') {
      return entry.monitor.recordLateOutcome('failed', expectedTargetRunId)
    }
    if (state.lifecycle === 'open') {
      try {
        const classification = entry.strategy.classify(entry.read?.(), entry.monitor.snapshot())
        if (this.disposed || state.lifecycle !== 'open') return false
        if (classification.inactive) { this.finish(entry, 'inactive', 'caller-inactive', 'ownership'); return false }
        if (classification.targetRunId !== undefined && classification.targetRunId !== expectedTargetRunId) {
          this.finish(entry, 'released', 'superseded', 'ownership')
          return false
        }
        if (classification.terminal && classification.targetOutcome !== undefined && classification.targetOutcome !== 'failed') {
          if (classification.targetOutcome === 'lost') {
            this.settle(entry, 'lost', 'target-status', expectedTargetRunId)
            return false
          }
          this.finish(entry, 'released', 'superseded', 'ownership')
          return false
        }
      } catch (error) { this.error(error) }
    }
    this.settle(entry, 'failed', 'target-result', expectedTargetRunId)
    return this.ended(entry) && state.end?.exit === 'settled' && state.end?.targetOutcome === 'failed'
  }
  /** H3：该记录是否在 enforce + owner 授权下创建（历史 shadow/observer 记录即使后续 setMode 升权也绝不追溯获得业务送达权） */
  isAuthoritativeOwner(id: string): boolean {
    const entry = this.entries.get(id)
    return !!entry && entry.openedAuthoritative && entry.monitor.state.authority === 'owner'
  }
  /** B3：绑定首个实际子运行身份（仅 enforce + owner 授权创建的可写） */
  bindTargetRunId(id: string, targetRunId: string): boolean {
    const entry = this.entries.get(id)
    if (!entry || !entry.openedAuthoritative || entry.mode !== 'enforce' || entry.monitor.state.authority !== 'owner') return false
    return entry.monitor.bindTargetRunId(targetRunId)
  }
  /** B3：明确继承关系的自动重试换绑（仅 enforce + owner 授权创建的可写，且须匹配前一次已绑定 runId） */
  rebindTargetRunId(id: string, previousRunId: string, nextRunId: string): boolean {
    const entry = this.entries.get(id)
    if (!entry || !entry.openedAuthoritative || entry.mode !== 'enforce' || entry.monitor.state.authority !== 'owner') return false
    return entry.monitor.rebindTargetRunId(previousRunId, nextRunId)
  }
  /** 领取送达凭据（H2 / H3）：仅 enforce + owner 授权创建的记录在 enforce 下可领取；并发领取互斥，发送失败用 releaseDelivery 释放后可重领 */
  claimDelivery(id: string, ...expectedArgs: [] | [string | undefined]): MonitorDeliveryReceipt | undefined {
    const entry = this.entries.get(id)
    if (!entry || !entry.openedAuthoritative || entry.mode !== 'enforce' || entry.monitor.state.authority !== 'owner') return undefined
    const token = `${this.options.hostInstanceId}:dlv:${++this.claimSequence}`
    return entry.monitor.claimDelivery(token, expectedArgs.length ? { expectedTargetRunId: expectedArgs[0] } : {})
  }
  /** 领取迟到终态的送达凭据（H2 / H3）：仅 enforce + owner 授权创建的记录在 enforce 下对迟到终态生效；失败后调用 releaseDelivery 可重领重试 */
  takeLateDelivery(id: string, ...expectedArgs: [] | [string | undefined]): MonitorDeliveryReceipt | undefined {
    const entry = this.entries.get(id)
    if (!entry || !entry.openedAuthoritative || entry.mode !== 'enforce' || entry.monitor.state.authority !== 'owner') return undefined
    const token = `${this.options.hostInstanceId}:dlv:${++this.claimSequence}`
    return entry.monitor.claimDelivery(token, { lateOnly: true, ...(expectedArgs.length ? { expectedTargetRunId: expectedArgs[0] } : {}) })
  }
  /** 确认送达成功（H2）：凭内核在 enforce+owner 下签发的当前有效凭据核验后盖章，至多一次；发送期间发生模式降级仍允许按实确认已发出的在途凭据，避免已发报告漏盖戳重发 */
  confirmDelivery(receipt: MonitorDeliveryReceipt | undefined, opts: { currentTargetRunId?: string; at?: number } = {}): boolean {
    if (!receipt) return false
    const entry = this.entries.get(receipt.monitorId)
    if (!entry || !entry.openedAuthoritative || entry.monitor.state.authority !== 'owner') return false
    const ok = entry.monitor.confirmDelivery(receipt, opts.at ?? this.clock.monotonicNow(), opts.currentTargetRunId)
    if (ok) this.evictBucket(this.bucketOf(entry), receipt.monitorId)
    return ok
  }
  /** 发送失败释放送达凭据（H2）：允许后续重新领取并重试送达 */
  releaseDelivery(receipt: MonitorDeliveryReceipt | undefined): boolean {
    if (!receipt) return false
    return this.entries.get(receipt.monitorId)?.monitor.releaseDelivery(receipt) ?? false
  }
  /** 收紧后的送达确认入口：必须携带对应 monitorId 的合法凭据，禁止绕过实际送达直接盖章 */
  markDelivered(id: string, receipt?: MonitorDeliveryReceipt, opts: { currentTargetRunId?: string; at?: number } = {}): boolean {
    if (!receipt || receipt.monitorId !== id) return false
    return this.confirmDelivery(receipt, opts)
  }
  /** 显式移除已结束且无在途凭据的记录；在途记录或未确认凭据拒绝移除 */
  forget(id: string): boolean {
    const entry = this.entries.get(id)
    if (!entry || entry.monitor.state.lifecycle !== 'ended' || entry.monitor.state.deliveryClaimed) return false
    return this.entries.delete(id)
  }
  /** 显式触发一次已结束记录淘汰，返回清理条数 */
  prune(): number { return this.evictEnded() }
  get(id: string): MonitorSnapshot | undefined { return this.entries.get(id)?.monitor.snapshot() }
  /** 只读查询（展示用）：按身份模糊匹配，不要求区分键 */
  findByIdentity(identity: MonitorIdentity): MonitorSnapshot[] { return [...this.entries.values()].filter((entry) => !identityDiffers(entry.monitor.state.identity, identity)).map((entry) => entry.monitor.snapshot()) }
  list(kind?: MonitorKind): MonitorSnapshot[] { return [...this.entries.values()].filter((entry) => !kind || entry.monitor.state.kind === kind).map((entry) => entry.monitor.snapshot()) }
  listWaitingOn(id: string): MonitorSnapshot[] { return this.list().filter((entry) => entry.waitsOn === id) }
  drainTrace(): MonitorTraceEntry[] { return this.trace.splice(0) }
  /** 在途且握有授权裁决权的 enforce 监测数（TaskRunner.pipeline / 热更空闲判定口径：off、shadow、observer、历史 shadow 升权与 ended 均不计忙） */
  activeOwnerCount(): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.openedAuthoritative && entry.mode === 'enforce' && entry.monitor.state.authority === 'owner' && entry.monitor.state.lifecycle !== 'ended') count++
    }
    return count
  }
  /** 空闲判定口径：当且仅当不存在 enforce + owner + 未结束（open/paused）的监测记录时为 true */
  isIdle(): boolean { return this.activeOwnerCount() === 0 }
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

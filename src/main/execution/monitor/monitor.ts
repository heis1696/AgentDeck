import type { MonitorEvidenceKind, MonitorExit, MonitorIdentity, MonitorKind, MonitorLiveness, MonitorProgress, MonitorReasonCode, MonitorTargetOutcome, MonitorTargetRef } from './monitor-signal'

export interface MonitorBudgets { totalMs?: number; idleMs?: number; unknownMs?: number; evidenceTtlMs?: number; quietMs?: number; stallMs?: number; heartbeatMs?: number; pollMs?: number }
/** detail 保留结束来源的结构化说明（如看门狗借道到期的 sweep 与真超时的 timer），只读快照不必回查 trace */
export interface MonitorEnd { exit: MonitorExit; reasonCode: MonitorReasonCode; endedBy: 'target' | 'caller' | 'manager' | 'ownership'; liveness: MonitorLiveness; progress: MonitorProgress; targetOutcome: MonitorTargetOutcome; elapsedMs: number; atWall: number; evidenceKind: MonitorEvidenceKind; detail?: string }
export interface WorktreePhaseWatermark { readonly percent: number; readonly done: number }
export interface StrategyEffect { evidence?: MonitorEvidenceKind; progress?: { fingerprint: string; phaseWatermark?: { phase: string; percent: number; done: number } }; terminal?: { outcome: MonitorTargetOutcome; evidence: MonitorEvidenceKind; targetRunId?: string }; wake?: 'wake-condition' | 'manual-complete'; lease?: boolean; targetRunning?: boolean; syncState?: { liveness?: MonitorLiveness; targetOutcome?: 'running' | 'unknown' } }
/** H2 送达凭据：由内核在存在真实终态时签发，业务层发完回灌后凭此确认送达；发送失败可 release 重试，防止绕过实际送达或失败丢结果 */
export interface MonitorDeliveryReceipt {
  readonly monitorId: string
  readonly token: string
  readonly target: Readonly<MonitorTargetRef>
  readonly targetRunId?: string
  readonly outcome: MonitorTargetOutcome
  readonly late: boolean
}
export interface MonitorState {
  lifecycle: 'open' | 'paused' | 'ended'; liveness: MonitorLiveness; progress: MonitorProgress
  startedAt: number; lastProgressAt?: number; lastEvidenceAt?: number; lastTransportAt?: number; lastReportedAt?: number; lastLeaseAt?: number; lastPollAt?: number; pausedAt?: number; pausedTotalMs: number
  monitorId: string; kind: MonitorKind; hostInstanceId: string; identity: MonitorIdentity; target: MonitorTargetRef; ownerToken?: string; authority: 'owner' | 'observer'; waitsOn?: string
  budgets: MonitorBudgets; revision: number; transitionSeq: number; progressFingerprint?: string; progressWatermarks?: Record<string, WorktreePhaseWatermark>; end?: MonitorEnd; targetOutcome: MonitorTargetOutcome; evidenceKind: MonitorEvidenceKind; idleDeadline?: number
  deliveryObligation: boolean; delivered: boolean; deliveryClaimed: boolean; settledTargetRunId?: string; lateTargetOutcome?: MonitorTargetOutcome; lateTargetRunId?: string; signalsAccepted: number; signalsIgnored: number; heartbeatCount: number; traceDropped: number
}
export type MonitorSnapshot = Readonly<Omit<MonitorState, 'identity' | 'target' | 'budgets' | 'end' | 'progressWatermarks'>> & { readonly identity: Readonly<MonitorIdentity>; readonly target: Readonly<MonitorTargetRef>; readonly budgets: Readonly<MonitorBudgets>; readonly progressWatermarks?: Readonly<Record<string, WorktreePhaseWatermark>>; readonly end?: Readonly<MonitorEnd> }
export const isTerminalOutcome = (outcome: MonitorTargetOutcome | undefined): boolean => outcome === 'succeeded' || outcome === 'failed' || outcome === 'lost'

// 进展指纹去重保留的条数上限：防重放（A → B → 重放 A）同时不让集合无限增长
const FINGERPRINT_LIMIT = 128
const budgetKeys: readonly (keyof MonitorBudgets)[] = ['totalMs', 'idleMs', 'unknownMs', 'evidenceTtlMs', 'quietMs', 'stallMs', 'heartbeatMs', 'pollMs']
/** 预算归一化：NaN / Infinity 视为未配置（否则会排进调度器），负数按 0 计（与各截止处的口径一致） */
export function normalizeBudgets(budgets: MonitorBudgets): MonitorBudgets {
  const normalized: MonitorBudgets = {}
  for (const key of budgetKeys) { const value = budgets[key]; if (value !== undefined && Number.isFinite(value)) normalized[key] = Math.max(0, value) }
  return normalized
}

export class Monitor {
  readonly state: MonitorState
  private activeClaim?: MonitorDeliveryReceipt
  private readonly seenFingerprints = new Set<string>()
  private readonly fingerprintOrder: string[] = []
  constructor(init: Pick<MonitorState, 'monitorId' | 'kind' | 'hostInstanceId' | 'identity' | 'target' | 'startedAt' | 'authority' | 'budgets'> & Partial<Pick<MonitorState, 'ownerToken' | 'waitsOn' | 'deliveryObligation'>>) {
    this.state = { ...init, identity: { ...init.identity }, target: { ...init.target }, budgets: { ...init.budgets }, deliveryObligation: init.deliveryObligation === true, lifecycle: 'open', liveness: 'unknown', progress: 'quiet', pausedTotalMs: 0, revision: 0, transitionSeq: 0, targetOutcome: 'unknown', evidenceKind: 'none', delivered: false, deliveryClaimed: false, signalsAccepted: 0, signalsIgnored: 0, heartbeatCount: 0, traceDropped: 0 }
  }
  /** 有效预算单调时间：暂停期间冻结在 pausedAt，使暂停中写入的证据时间戳与结束耗时均不含暂停时长 */
  private effectiveNow(now: number): number {
    return this.state.lifecycle === 'paused' && this.state.pausedAt !== undefined ? this.state.pausedAt : now
  }
  snapshot(): MonitorSnapshot {
    const state = this.state
    return Object.freeze({
      ...state,
      identity: Object.freeze({ ...state.identity }),
      target: Object.freeze({ ...state.target }),
      budgets: Object.freeze({ ...state.budgets }),
      ...(state.progressWatermarks ? { progressWatermarks: Object.freeze({ ...state.progressWatermarks }) } : {}),
      end: state.end ? Object.freeze({ ...state.end }) : undefined
    })
  }
  apply(effect: StrategyEffect, now: number): 'accepted' | 'ignored' {
    const state = this.state
    if (state.lifecycle === 'ended') return 'ignored'
    // 门 1 / 门 3：已绑定 target.runId 的在途监测同样拒绝匿名（undefined）或异代终态，与迟到路径同口径
    if (effect.terminal && isTerminalOutcome(effect.terminal.outcome) && state.target.runId !== undefined && effect.terminal.targetRunId !== state.target.runId) {
      return 'ignored'
    }
    const at = this.effectiveNow(now)
    if (effect.progress) {
      // 只比上一条挡不住重放：看过的指纹一律不算新进展
      const fingerprint = effect.progress.fingerprint
      if (this.seenFingerprints.has(fingerprint)) return 'ignored'
      if (this.seenFingerprints.size >= FINGERPRINT_LIMIT) this.seenFingerprints.delete(this.fingerprintOrder.shift() as string)
      this.seenFingerprints.add(fingerprint)
      this.fingerprintOrder.push(fingerprint)
      state.progressFingerprint = fingerprint
      if (effect.progress.phaseWatermark) {
        const { phase, percent, done } = effect.progress.phaseWatermark
        const prev = state.progressWatermarks?.[phase]
        state.progressWatermarks = {
          ...(state.progressWatermarks ?? {}),
          [phase]: Object.freeze({
            percent: Math.max(prev?.percent ?? -1, percent),
            done: Math.max(prev?.done ?? -1, done)
          })
        }
      }
      state.lastProgressAt = at
      state.lastEvidenceAt = at
      state.progress = 'advancing'
    }
    // 真实终态是事实，采样得到的 dead 只是推断：终态一律写入（记录已结束时在上方就已忽略，不会改写已定的结果）
    if (effect.evidence && !['platform-heartbeat', 'transport', 'lease', 'none'].includes(effect.evidence)) {
      state.lastEvidenceAt = at
      state.evidenceKind = effect.evidence
      // 工具阶段变迁（如工具完成撤销 3x 宽限）开启全新动态窗口，清除旧 idleDeadline 棘轮以便按当前策略预算回落
      if (effect.evidence === 'tool-phase') state.idleDeadline = undefined
      if (state.liveness === 'unknown') state.liveness = 'alive'
      if (effect.targetRunning) state.targetOutcome = 'running'
    }
    if (effect.syncState) {
      if (effect.syncState.targetOutcome === 'unknown' && state.targetOutcome === 'running') state.targetOutcome = 'unknown'
      else if (effect.syncState.targetOutcome === 'running') state.targetOutcome = 'running'
      if (effect.syncState.liveness && state.liveness !== 'dead') state.liveness = effect.syncState.liveness
    }
    if (effect.lease) state.lastLeaseAt = now
    if (effect.terminal && isTerminalOutcome(effect.terminal.outcome)) {
      state.targetOutcome = effect.terminal.outcome
      state.evidenceKind = effect.terminal.evidence
      const targetRunId = effect.terminal.targetRunId ?? state.target.runId
      if (targetRunId !== undefined) state.settledTargetRunId = targetRunId
      if (state.targetOutcome === 'failed' || state.targetOutcome === 'lost') state.liveness = 'dead'
      else if (state.liveness === 'unknown') state.liveness = 'alive'
    }
    state.transitionSeq++
    return 'accepted'
  }
  end(partial: Pick<MonitorEnd, 'exit' | 'reasonCode' | 'endedBy' | 'evidenceKind'> & { detail?: string }, now: { monotonic: number; wall: number }): MonitorEnd | undefined {
    const state = this.state
    if (state.lifecycle === 'ended') return undefined
    const at = this.effectiveNow(now.monotonic)
    if (state.lifecycle === 'paused' && state.pausedAt !== undefined) {
      state.pausedTotalMs += Math.max(0, now.monotonic - state.pausedAt)
      state.pausedAt = undefined
    }
    const targetOutcome = partial.exit === 'capped' || partial.exit === 'idle-expired' ? (state.targetOutcome === 'running' ? 'running' : 'unknown') : state.targetOutcome
    const end: MonitorEnd = Object.freeze({ exit: partial.exit, reasonCode: partial.reasonCode, endedBy: partial.endedBy, evidenceKind: partial.evidenceKind, ...(partial.detail === undefined ? {} : { detail: partial.detail }), liveness: state.liveness, progress: state.progress, targetOutcome, elapsedMs: Math.max(0, at - state.startedAt), atWall: now.wall })
    state.end = end
    state.lifecycle = 'ended'
    state.transitionSeq++
    return end
  }
  /** 领取送达凭据（H2）：仅真实终态可领、未确认前互斥（防并发双发），并按目标 runId 核验 */
  claimDelivery(token: string, opts: { lateOnly?: boolean; expectedTargetRunId?: string } = {}): MonitorDeliveryReceipt | undefined {
    const state = this.state
    if (state.delivered || this.activeClaim) return undefined
    const settled = isTerminalOutcome(state.end?.targetOutcome)
    const late = !settled && isTerminalOutcome(state.lateTargetOutcome)
    if (!settled && !late) return undefined
    if (opts.lateOnly && !late) return undefined
    const outcome = (late ? state.lateTargetOutcome : state.end?.targetOutcome) as MonitorTargetOutcome
    const recordedRunId = late ? (state.lateTargetRunId ?? state.target.runId) : (state.settledTargetRunId ?? state.target.runId)
    if ('expectedTargetRunId' in opts && opts.expectedTargetRunId !== recordedRunId) return undefined
    const targetRunId = recordedRunId ?? opts.expectedTargetRunId
    const receipt: MonitorDeliveryReceipt = Object.freeze({
      monitorId: state.monitorId,
      token,
      target: Object.freeze({ ...state.target }),
      ...(targetRunId === undefined ? {} : { targetRunId }),
      outcome,
      late
    })
    this.activeClaim = receipt
    state.deliveryClaimed = true
    state.transitionSeq++
    return receipt
  }
  /** 确认送达成功（H2）：必须持内核签发的当前有效凭据；目标 runId 双向严格判等（有 runId 拒绝 undefined/换代，无 runId 拒绝人工重跑的新 runId）；至多盖章一次 */
  confirmDelivery(receipt: MonitorDeliveryReceipt | undefined, now: number, currentTargetRunId?: string): boolean {
    const state = this.state
    if (!receipt || state.delivered || !this.activeClaim) return false
    if (receipt.monitorId !== state.monitorId || receipt.token !== this.activeClaim.token) return false
    if (!isTerminalOutcome(state.end?.targetOutcome) && !isTerminalOutcome(state.lateTargetOutcome)) return false
    if (currentTargetRunId !== this.activeClaim.targetRunId) return false
    state.delivered = true
    state.deliveryClaimed = false
    this.activeClaim = undefined
    state.lastReportedAt = now
    state.transitionSeq++
    return true
  }
  /** 发送失败释放凭据（H2）：退回未领取态，允许下一次领取重试，绝不丢弃迟到报告 */
  releaseDelivery(receipt: MonitorDeliveryReceipt | undefined): boolean {
    const state = this.state
    if (!receipt || state.delivered || !this.activeClaim) return false
    if (receipt.monitorId !== state.monitorId || receipt.token !== this.activeClaim.token) return false
    this.activeClaim = undefined
    state.deliveryClaimed = false
    state.transitionSeq++
    return true
  }
  /** 收紧后的送达盖章入口：必须携带内核签发的合法凭据，禁止无凭据绕过实际送达 */
  markDelivered(now: number, receipt?: MonitorDeliveryReceipt, currentTargetRunId?: string): boolean {
    return this.confirmDelivery(receipt, now, currentTargetRunId)
  }
  recordLateOutcome(outcome: MonitorTargetOutcome, targetRunId?: string): boolean {
    if (this.state.lifecycle !== 'ended' || isTerminalOutcome(this.state.end?.targetOutcome) || !isTerminalOutcome(outcome) || this.state.lateTargetOutcome) return false
    if (this.state.target.runId !== undefined && targetRunId !== this.state.target.runId) return false
    this.state.lateTargetOutcome = outcome
    const resolvedRunId = targetRunId ?? this.state.target.runId
    if (resolvedRunId !== undefined) this.state.lateTargetRunId = resolvedRunId
    this.state.transitionSeq++
    return true
  }
  /** B3：绑定首个实际子运行身份（仅未绑定且尚未终态/送达时允许，防历史监测被后续独立运行反填） */
  bindTargetRunId(runId: string): boolean {
    if (!runId || this.state.target.runId !== undefined) return false
    if (this.state.delivered || this.state.deliveryClaimed || isTerminalOutcome(this.state.end?.targetOutcome) || this.state.lateTargetOutcome) return false
    this.state.target.runId = runId
    this.state.transitionSeq++
    return true
  }
  /** B3：仅允许有明确继承关系的自动重试按原已绑定 runId 换绑，拒绝独立替换运行冒领旧监测 */
  rebindTargetRunId(previousRunId: string, nextRunId: string): boolean {
    if (!previousRunId || !nextRunId || this.state.target.runId !== previousRunId) return false
    if (this.state.delivered || this.state.deliveryClaimed || isTerminalOutcome(this.state.end?.targetOutcome) || this.state.lateTargetOutcome) return false
    this.state.target.runId = nextRunId
    this.state.transitionSeq++
    return true
  }
  pause(now: number): void { if (this.state.lifecycle === 'open') { this.state.lifecycle = 'paused'; this.state.pausedAt = now; this.state.transitionSeq++ } }
  resume(now: number): void {
    const state = this.state
    if (state.lifecycle !== 'paused' || state.pausedAt === undefined) return
    // 2026-12-16 用户拍板口径（§13 M4）：暂停期间冻结 totalMs 与各等待预算，恢复时统一顺延
    const elapsed = Math.max(0, now - state.pausedAt)
    state.pausedTotalMs += elapsed
    state.startedAt += elapsed
    if (state.lastProgressAt !== undefined) state.lastProgressAt += elapsed
    if (state.lastEvidenceAt !== undefined) state.lastEvidenceAt += elapsed
    if (state.lastReportedAt !== undefined) state.lastReportedAt += elapsed
    if (state.lastPollAt !== undefined) state.lastPollAt += elapsed
    if (state.idleDeadline !== undefined) state.idleDeadline += elapsed
    state.pausedAt = undefined
    state.lifecycle = 'open'
    state.transitionSeq++
  }
}

export type MonitorDeadlineKind = 'total' | 'idle' | 'unknown' | 'ttl' | 'quiet' | 'stall' | 'heartbeat' | 'poll'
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
  add('poll', Math.max(snapshot.startedAt, snapshot.lastPollAt ?? snapshot.startedAt), applicable.pollMs === undefined ? undefined : Math.max(1, applicable.pollMs))
  return deadlines
}

/** 下次检查时间：适用预算里最早的截止，可按种类排除 */
export function nextCheckAt(snapshot: MonitorSnapshot, applicable: MonitorBudgets, exclude: ReadonlySet<MonitorDeadlineKind> = new Set()): number | undefined {
  const at = monitorDeadlines(snapshot, applicable).filter((item) => !exclude.has(item.kind)).map((item) => item.at)
  return at.length ? Math.min(...at) : undefined
}

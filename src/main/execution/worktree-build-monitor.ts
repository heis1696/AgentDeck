// 建工作树（worktree-build）统一监测驱动器（M7 资源层交权，docs/plan/unified-monitor.md §2.2/§5.4/§6/§8/§10/§13 M7/§14 I03/I04/I05/I16）。
// 零 Electron 依赖、零 runner.ts 依赖、零 git.ts 依赖：
// - 监测器只决定「应当中止 / 状态可见」，绝不直接杀进程、删目录、删分支或修改 Git 状态；
// - Git 层（src/main/git.ts）负责进程树终止（killProcessTree）、归属核验（绝不清理非本人资源）、残留检查与失败报告；
// - 支持四阶段可见状态经独立宿主写入口（kind:'monitor'）落时间线：
//   1. initial-no-progress：建树已启动、尚未收到任何 git 进度帧时，按 heartbeatMs 周期性报告可见状态（消除 16 分钟盲等）；
//   2. checking-out：已进入 git 检出/过滤阶段；
//   3. monotonic-progress：携带严格单调递增的 percent / done / total 与阶段描述（重复/回退指纹拒收，不续期）；
//   4. cleanup-verification：取消/超时/失败后对本人归属目录执行清理或对无法核验/非本人现场保留，明确报告清理结果与残留清单。
// - 严格四态模式隔离：
//   - 宿主 enforce：直连宿主唯一 MonitorManager（authority:'owner'），零局部管理器、零双裁决者；
//   - 宿主 shadow：宿主建纯 observer 记录镜像信号与 verdict（零定时器、零正式事件、零回调），业务走作用域局部管理器并在结束立即 dispose；
//   - 宿主 off：宿主零记录、零定时器、零正式事件，业务走作用域局部管理器并在结束立即 dispose；
//   - 独立调用（无宿主 manager）：走作用域局部管理器并在结束立即 dispose。
import type { TaskEvent } from '../../shared/types'
import {
  MonitorManager,
  createSystemMonitorClock,
  type MonitorClock,
  type MonitorEnd,
  type MonitorHandle,
  type MonitorIdentity,
  type MonitorLiveness,
  type MonitorProgress,
  type MonitorReasonCode,
  type MonitorSnapshot
} from './monitor'
import { buildMonitorTaskEvent } from './monitor-events'

/** 建工作树周期可见状态默认汇报间隔（15 秒；环境变量 AGENTDECK_WORKTREE_HEARTBEAT_MS 可覆盖） */
export const DEFAULT_WORKTREE_HEARTBEAT_MS = 15_000
/** 建工作树调用方活性轮询默认间隔（1 秒；仅传入 isCallerActive 时启用） */
export const DEFAULT_WORKTREE_CALLER_POLL_MS = 1_000
/** 连续单调百分比进度的默认最小落盘节流间隔（5 秒） */
export const DEFAULT_WORKTREE_PROGRESS_THROTTLE_MS = 5_000

export function worktreeBuildHeartbeatMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) return Math.max(1, Math.floor(override))
  const env = Number(process.env.AGENTDECK_WORKTREE_HEARTBEAT_MS)
  if (Number.isFinite(env) && env > 0) return Math.max(1, Math.floor(env))
  return DEFAULT_WORKTREE_HEARTBEAT_MS
}

export type WorktreeBuildStage =
  | 'initial-no-progress'
  | 'checking-out'
  | 'monotonic-progress'
  | 'cleanup-verification'

export interface WorktreeCheckoutProgress {
  percent: number
  done: number
  total: number
  phase?: string
}

export interface WorktreeCleanupVerificationReport {
  /** 是否执行了实际清理（false = 归属无法核验或非本人资源，fail-closed 保留未删；或无残留无需清理） */
  cleaned: boolean
  /** 归属核验结果：owned = 本人归属已验证；foreign = 非本人/既存资产；unverifiable = 归属无法核验（fail-closed 保留） */
  ownership: 'owned' | 'foreign' | 'unverifiable'
  /** 残留清单（空数组 = 零残留） */
  residue: string[]
  /** 人可读核验摘要 */
  summary: string
}

export interface WorktreeBuildStageUpdate {
  monitorId: string
  stage: WorktreeBuildStage
  phase: 'started' | 'changed' | 'ended'
  text: string
  elapsedMs: number
  liveness: MonitorLiveness
  progress: MonitorProgress
  checkoutPhase?: string
  checkoutProgress?: WorktreeCheckoutProgress
  cleanup?: WorktreeCleanupVerificationReport
  end?: MonitorEnd
}

export interface WorktreeBuildAbortDecision {
  exit: 'idle-expired' | 'capped' | 'inactive' | 'released'
  reasonCode: MonitorReasonCode
  endedBy: MonitorEnd['endedBy']
  elapsedMs: number
  /** true = 超时判停（idle-expired / capped）；false = 外部取消 / 调用方失活 / 模式降级或关机释放 */
  timedOut: boolean
}

export interface WorktreeBuildMonitorEventMeta {
  stage: WorktreeBuildStage
  phase: 'started' | 'changed' | 'ended'
  auditKind?: 'build' | 'post-cleanup'
}

export type WorktreeCleanupAuditCause =
  | 'user-stop'
  | 'caller-inactive'
  | 'replay-refused'
  | 'bind-failed'
  | 'persist-failed'
  | 'followup-failed'
  | 'preexisting-foreign'

export interface WorktreeBuildMonitorContext {
  /** 宿主唯一 MonitorManager（enforce 直连复用；shadow 只建 observer 零定时零事件；off 零记录） */
  manager?: MonitorManager
  identity?: MonitorIdentity
  targetId?: string
  targetLabel?: string
  attempt?: number
  ownerToken?: string
  /** 调用方运行归属是否仍有效（失活时按 R11 以 inactive 中止建树） */
  isCallerActive?: () => boolean
  /** 外部取消信号（触发 released/user-stop 中止建树） */
  signal?: AbortSignal
  /** 仅无宿主 manager 或局部回落时使用的可注入时钟 */
  clock?: MonitorClock
  hostInstanceId?: string
  /** 周期可见状态汇报间隔（ms）；缺省读 AGENTDECK_WORKTREE_HEARTBEAT_MS 或 15s */
  heartbeatMs?: number
  /** 调用方活性轮询间隔（ms）；缺省 1000ms */
  callerPollMs?: number
  /** 单调百分比进展节流间隔（ms）；缺省 min(heartbeatMs, 5000) */
  progressThrottleMs?: number
  /** 仅局部管理器有效：是否 unref 物理定时器 */
  unref?: boolean
  /** 独立宿主监测事件写入口（生产直连 runner.emitHostMonitorEvent；严禁经 onEvent，绝不续命看门狗，I05） */
  onMonitorEvent?: (event: Omit<TaskEvent, 'seq'>, meta?: WorktreeBuildMonitorEventMeta) => void
  /** 可选结构化四阶段状态回调（仅非 shadow/off 触发，供调用方与回归观测） */
  onStage?: (update: WorktreeBuildStageUpdate) => void
}

export interface WorktreeBuildMonitorRequest {
  /** 基础超时（ms）：零进展时在此到期；有单调进展时不得被进展缩短（I03）；<= 0 表示不设超时 */
  baseTimeoutMs: number
  /** 是否允许严格单调的 git 检出进度在总上限内顺延 */
  allowProgressExtension: boolean
  /** 允许顺延时的绝对硬上限（ms，必须 >= baseTimeoutMs） */
  maxTimeoutMs?: number
  /** 收到单调进展后连续无新进展的停滞窗口（ms） */
  stallTimeoutMs?: number
  /** 是否把 phase:'ended' 正式事件延后到 finish() 发射（用于建树层先异步完成清理与残留核验阶段 4 再落终态） */
  deferEndEvent?: boolean
  /** 监测器唯一中止裁决回调（只发指令，由 Git 层负责进程树终止、归属核验与清理） */
  onAbort?: (decision: WorktreeBuildAbortDecision) => void
}

export interface WorktreeBuildController {
  readonly monitorId: string
  readonly stage: WorktreeBuildStage
  /** 是否已被监测器裁决中止（含超时、取消、失活、降级/关机释放） */
  readonly aborted: boolean
  /** 若已被中止，返回裁决详情 */
  readonly abortDecision: WorktreeBuildAbortDecision | undefined
  /** 绑定当前子进程的中止执行器（用于多步建树复用同一个 owner 监测器，零双裁决者） */
  setAbortHandler(handler: ((decision: WorktreeBuildAbortDecision) => void) | undefined): void
  /** 订阅中止事件（用于大仓门闩排队期间立即响应取消/失活/降级退出）；返回取消订阅函数 */
  subscribeAbort(listener: (decision: WorktreeBuildAbortDecision) => void): () => void
  /** 上报 Git 子进程已启动（唯一一次 process-identity 存活证据） */
  noteProcessStarted(pid?: number): void
  /** 进入阶段 2「检出中」（如 Preparing worktree / checkout / filtering；不刷新单调进度） */
  noteCheckingOut(phaseDescription?: string): void
  /** 上报候选检出进度：严格单调推进才接受并更新阶段 3，重复/回退一律拒绝（I04） */
  noteProgress(progress: WorktreeCheckoutProgress): boolean
  /** 上报普通心跳或无进展噪音：受 R5/I05 约束，绝不续命或重置进展 */
  noteHeartbeat(detail?: string): void
  /** 阶段 4：Git 层完成清理与残留核验后上报（非本人/无法核验现场绝不误删） */
  reportCleanupVerification(report: WorktreeCleanupVerificationReport): void
  /** 暂停预算（例如等待大仓串行门闩期间冻结预算，恢复时顺延） */
  pause(): void
  /** 恢复预算 */
  resume(): void
  /** 结束本次建树监测并按顺序落最终 phase:'ended' 事件（严格幂等，释放全部定时器与信号监听） */
  finish(outcome: 'succeeded' | 'failed' | 'aborted', detail?: string): void
  /** 最近一次接受的单调检出进度 */
  lastProgress(): WorktreeCheckoutProgress | undefined
  /** 当前单调耗时（ms） */
  elapsedMs(): number
  /** 底层监测快照（仅在存在记录时返回） */
  snapshot(): MonitorSnapshot | undefined
}

let standaloneWorktreeAttemptSeq = 0

function sanitizePhase(phase?: string): string {
  const cleaned = (phase ?? 'Updating files').replace(/:/g, ' ').trim()
  return cleaned || 'Updating files'
}

function describeCheckoutPhase(phase?: string): string {
  const raw = (phase ?? '').trim()
  if (!raw) return '检出文件'
  if (/^Updating files$/i.test(raw)) return '更新工作树文件'
  if (/^Checking out files$/i.test(raw)) return '检出文件'
  if (/^Filtering content$/i.test(raw)) return '过滤文件内容'
  return raw
}

export function formatCheckoutProgressFingerprint(progress: WorktreeCheckoutProgress): string {
  const phase = sanitizePhase(progress.phase)
  const percent = Math.max(0, Math.floor(progress.percent))
  const done = Math.max(0, Math.floor(progress.done))
  const total = Math.max(0, Math.floor(progress.total))
  return `checkout:${phase}:${percent}:${done}/${total}`
}

/** 严格单调进度门禁（按阶段记忆最高水位，跨阶段切回旧阶段也绝不接受回退或重复帧，拒绝 0/0 与越界值，I04） */
export function isMonotonicCheckoutProgress(
  progress: WorktreeCheckoutProgress,
  maxByPhase: Map<string, { percent: number; done: number }>
): boolean {
  if (!Number.isFinite(progress.percent) || !Number.isFinite(progress.done) || !Number.isFinite(progress.total)) return false
  if (progress.total <= 0 || progress.percent < 0 || progress.percent > 100 || progress.done < 0 || progress.done > progress.total) return false
  const phase = sanitizePhase(progress.phase)
  const prev = maxByPhase.get(phase)
  if (prev && progress.done <= prev.done && progress.percent <= prev.percent) return false
  maxByPhase.set(phase, {
    percent: Math.max(prev?.percent ?? -1, progress.percent),
    done: Math.max(prev?.done ?? -1, progress.done)
  })
  return true
}

function normalizePositiveMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined
  return Math.max(1, value)
}

function formatSeconds(ms: number): number {
  return Math.max(0, Math.round(ms / 1000))
}

function describeEndSummary(
  outcome: 'succeeded' | 'failed' | 'aborted',
  end: MonitorEnd | undefined,
  cleanup: WorktreeCleanupVerificationReport | undefined,
  detail?: string
): string {
  const suffix = cleanup ? `；${cleanup.summary}` : ''
  if (outcome === 'succeeded' || end?.targetOutcome === 'succeeded') {
    return detail ? `建工作树完成：${detail}` : '建工作树完成'
  }
  if (end?.exit === 'capped') {
    return `建工作树达到绝对总上限（${formatSeconds(end.elapsedMs)}s），已中止检出${suffix}`
  }
  if (end?.exit === 'idle-expired') {
    return `建工作树超时无单调进展（${formatSeconds(end.elapsedMs)}s），已中止检出${suffix}`
  }
  if (end?.exit === 'inactive') {
    return `建工作树因调用方运行已失效而中止${suffix}`
  }
  if (end?.exit === 'released') {
    const why = end.reasonCode === 'user-stop'
      ? '用户取消'
      : end.reasonCode === 'superseded'
        ? '被新执行取代'
        : end.reasonCode === 'shutdown'
          ? '宿主关机'
          : '监测已释放'
    return `建工作树已中止（${why}）${suffix}`
  }
  const reasonText = detail ? `：${detail}` : ''
  return `建工作树失败${reasonText}${suffix}`
}

/**
 * 打开一次建工作树（worktree-build）统一监测控制器。
 * - 宿主 enforce：直连宿主唯一 MonitorManager（authority:'owner'），零局部管理器、零双定时器；
 * - 宿主 shadow：宿主建纯 observer 记录（零定时、零正式事件、零业务回调），业务走作用域局部管理器；
 * - 宿主 off / 独立调用：宿主零记录（off），业务走作用域局部管理器并在 finish/中止时立即 dispose。
 */
export function openWorktreeBuildMonitor(
  request: WorktreeBuildMonitorRequest,
  context: WorktreeBuildMonitorContext = {}
): WorktreeBuildController {
  const external = context.manager
  const attempt = context.attempt ?? ++standaloneWorktreeAttemptSeq
  const targetId = context.targetId ?? `worktree-build:${attempt}`
  const targetLabel = context.targetLabel ?? targetId

  // 硬拒绝：宿主 MonitorManager 已关停（disposed）时，不论模式为 enforce / shadow / off 一律直接拒绝，
  // 零局部管理器创建、零定时器、零伪事件、零 Git spawn 放行。
  if (external?.isDisposed()) {
    const decision: WorktreeBuildAbortDecision = {
      exit: 'released',
      reasonCode: 'disposed',
      endedBy: 'manager',
      elapsedMs: 0,
      timedOut: false
    }
    const rejectedMonitorId = `worktree-build:disposed:${attempt}`
    if (request.onAbort) {
      try { request.onAbort(decision) } catch {}
    }
    return {
      get monitorId() { return rejectedMonitorId },
      get stage(): WorktreeBuildStage { return 'initial-no-progress' },
      get aborted() { return true },
      get abortDecision() { return decision },
      setAbortHandler(handler) {
        if (handler) { try { handler(decision) } catch {} }
      },
      subscribeAbort(listener) {
        try { listener(decision) } catch {}
        return () => {}
      },
      noteProcessStarted() {},
      noteCheckingOut() {},
      noteProgress() { return false },
      noteHeartbeat() {},
      reportCleanupVerification() {},
      pause() {},
      resume() {},
      finish() {},
      lastProgress() { return undefined },
      elapsedMs() { return 0 },
      snapshot() { return undefined }
    }
  }

  const externalMode = external?.modeFor('worktree-build')
  const useExternal = !!external && externalMode === 'enforce'
  const mirrorShadow = !!external && externalMode === 'shadow'
  const hostExplicitOff = !!external && externalMode === 'off'
  const identity: MonitorIdentity = context.identity ?? {
    taskId: `worktree:${attempt}`,
    runId: `worktree-run:${attempt}`
  }
  const target = { type: 'worktree-build' as const, id: targetId, attempt }

  const baseTimeoutMs = normalizePositiveMs(request.baseTimeoutMs)
  const allowExt = request.allowProgressExtension === true && baseTimeoutMs !== undefined
  const totalMs = baseTimeoutMs !== undefined
    ? (allowExt ? Math.max(baseTimeoutMs, normalizePositiveMs(request.maxTimeoutMs) ?? baseTimeoutMs) : baseTimeoutMs)
    : undefined
  const stallMs = allowExt
    ? (normalizePositiveMs(request.stallTimeoutMs) ?? baseTimeoutMs)
    : undefined

  const wantsVisibility = Boolean(context.onMonitorEvent || context.onStage || context.heartbeatMs !== undefined)
  const heartbeatMs = wantsVisibility ? worktreeBuildHeartbeatMs(context.heartbeatMs) : undefined
  const progressThrottleMs = context.progressThrottleMs !== undefined && Number.isFinite(context.progressThrottleMs) && context.progressThrottleMs >= 0
    ? context.progressThrottleMs
    : Math.min(heartbeatMs ?? DEFAULT_WORKTREE_PROGRESS_THROTTLE_MS, DEFAULT_WORKTREE_PROGRESS_THROTTLE_MS)
  const callerPollMs = context.isCallerActive
    ? (normalizePositiveMs(context.callerPollMs) ?? DEFAULT_WORKTREE_CALLER_POLL_MS)
    : undefined
  const quietMs = heartbeatMs !== undefined && stallMs !== undefined
    ? Math.min(heartbeatMs, stallMs)
    : (heartbeatMs ?? stallMs)

  const budgets = {
    ...(totalMs !== undefined ? { totalMs } : {}),
    ...(baseTimeoutMs !== undefined ? { unknownMs: baseTimeoutMs } : {}),
    ...(stallMs !== undefined ? { stallMs } : {}),
    ...(quietMs !== undefined ? { quietMs } : {}),
    ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
    ...(callerPollMs !== undefined ? { pollMs: callerPollMs } : {})
  }

  const localClock = context.clock ?? createSystemMonitorClock({ unref: context.unref })
  const localManager = useExternal
    ? undefined
    : new MonitorManager({
        clock: localClock,
        hostInstanceId: context.hostInstanceId ?? `worktree-local:${attempt}`,
        mode: { default: 'enforce' }
      })
  const activeManager = useExternal ? external! : localManager!
  const wallNow = (): number => context.clock ? context.clock.wallNow() : Date.now()

  let currentStage: WorktreeBuildStage = 'initial-no-progress'
  let currentCheckoutPhase: string | undefined
  let latestProgress: WorktreeCheckoutProgress | undefined
  let cleanupReport: WorktreeCleanupVerificationReport | undefined
  const maxByPhase = new Map<string, { percent: number; done: number }>()
  let lastProgressEventMono = -Infinity
  let lastProgressEventPercent = -1
  let lastProgressEventPhase: string | undefined
  let reportSeq = 0
  let startedEmitted = false
  let cleanupEmitted = false
  let finalEventEmitted = false
  let monitorClosed = false
  /** 永久撤权锁存：一旦因宿主降级（含同 tick enforce→off→enforce 往返）或宿主 disposed 被撤权，旧建树记录永不复权 */
  let revoked = false
  let localDisposed = false
  let abortTriggered = false
  let recordedAbortDecision: WorktreeBuildAbortDecision | undefined
  let frozenEnd: MonitorEnd | undefined
  let activeAbortHandler: ((decision: WorktreeBuildAbortDecision) => void) | undefined = request.onAbort
  const abortListeners = new Set<(decision: WorktreeBuildAbortDecision) => void>()
  let pauseCallerPollCancel: (() => void) | undefined
  let handle: MonitorHandle | undefined
  let shadowHandle: MonitorHandle | undefined
  let openedMonitorId = `worktree-build:init:${attempt}`
  const startedMono = activeManager.monotonicNow()

  const clearPauseCallerPoll = () => {
    if (!pauseCallerPollCancel) return
    const cancel = pauseCallerPollCancel
    pauseCallerPollCancel = undefined
    try { cancel() } catch {}
  }

  // 同步检测外部撤权（含同事件循环 enforce→off→enforce 快速往返与宿主 dispose）：
  // MonitorManager.setMode(off/shadow) 与 dispose() 会同步把 record.lifecycle 置为 ended 且跳过 onEnded；
  // 一旦观测到撤权即永久锁存 revoked=true，禁止旧记录重新落盘或继续放行 Git。
  const checkExternalRevocation = (): boolean => {
    if (revoked) return true
    if (!external) return false
    if (external.isDisposed()) {
      revoked = true
      clearPauseCallerPoll()
      if (!monitorClosed) {
        const snap = handle?.snapshot()
        const end = snap?.end ?? {
          exit: 'released' as const,
          reasonCode: 'disposed' as const,
          endedBy: 'manager' as const,
          liveness: snap?.liveness ?? 'unknown',
          progress: snap?.progress ?? 'quiet',
          targetOutcome: snap?.targetOutcome ?? 'unknown',
          elapsedMs: computeElapsedMs(snap),
          atWall: wallNow(),
          evidenceKind: snap?.evidenceKind ?? 'none'
        }
        handleMonitorEnded(end, true, handle)
      }
      return true
    }
    if (!useExternal) return false
    if (!handle) {
      revoked = true
      clearPauseCallerPoll()
      return true
    }
    if (external.modeFor('worktree-build') !== 'enforce') {
      revoked = true
      clearPauseCallerPoll()
      const snap = handle.snapshot()
      if (!monitorClosed && snap.lifecycle === 'ended' && snap.end) {
        handleMonitorEnded(snap.end, true, handle)
      }
      return true
    }
    const snap = handle.snapshot()
    if (!monitorClosed && snap.lifecycle === 'ended') {
      revoked = true
      clearPauseCallerPoll()
      if (snap.end) {
        handleMonitorEnded(snap.end, true, handle)
      }
      return true
    }
    return false
  }

  // 正式 kind:'monitor' 事件与外部阶段回调仅在「宿主 enforce 且从未被撤权」或「无宿主独立调用」时放行（§9 / M5 降级守卫）
  const canEmitMonitorEvent = (): boolean => {
    if (!context.onMonitorEvent) return false
    if (external) {
      if (!useExternal || checkExternalRevocation()) return false
      return true
    }
    return !revoked
  }
  const canEmitStage = (): boolean => {
    if (!context.onStage) return false
    if (hostExplicitOff || mirrorShadow) return false
    if (external) {
      if (!useExternal || checkExternalRevocation()) return false
      return true
    }
    return !revoked
  }

  const computeElapsedMs = (snap?: MonitorSnapshot): number => {
    if (snap?.end) return snap.end.elapsedMs
    const base = snap?.startedAt ?? startedMono
    const nowMono = snap?.lifecycle === 'paused' && snap.pausedAt !== undefined
      ? snap.pausedAt
      : activeManager.monotonicNow()
    return Math.max(0, nowMono - base)
  }

  const emitVisibility = (
    phase: 'started' | 'changed' | 'ended',
    stage: WorktreeBuildStage,
    text: string,
    opts?: {
      snapshot?: MonitorSnapshot
      end?: MonitorEnd
      cleanup?: WorktreeCleanupVerificationReport
      eventId?: string
    }
  ): void => {
    const snap = opts?.snapshot ?? handle?.snapshot()
    const end = opts?.end ?? snap?.end
    const elapsedMs = end?.elapsedMs ?? computeElapsedMs(snap)
    const liveness: MonitorLiveness = end?.liveness ?? snap?.liveness ?? 'unknown'
    const progress: MonitorProgress = end?.progress ?? snap?.progress ?? 'quiet'
    const evidenceKind = end?.evidenceKind ?? snap?.evidenceKind ?? 'none'
    const id = snap?.monitorId ?? openedMonitorId

    if (canEmitStage()) {
      try {
        context.onStage?.({
          monitorId: id,
          stage,
          phase,
          text,
          elapsedMs,
          liveness,
          progress,
          ...(currentCheckoutPhase ? { checkoutPhase: currentCheckoutPhase } : {}),
          ...(latestProgress ? { checkoutProgress: { ...latestProgress } } : {}),
          ...(opts?.cleanup ? { cleanup: opts.cleanup } : {}),
          ...(end ? { end } : {})
        })
      } catch {}
    }
    if (!canEmitMonitorEvent()) return
    const event = buildMonitorTaskEvent({
      monitorId: id,
      monitorKind: 'worktree-build',
      phase,
      text,
      ts: wallNow(),
      liveness,
      progress,
      evidenceKind,
      elapsedMs,
      targetId,
      targetLabel,
      targetAttempt: attempt,
      ...(identity.runId ? { runId: identity.runId } : {}),
      ...(identity.turnId ? { turnId: identity.turnId } : {}),
      ...(phase === 'ended' && end
        ? {
            exit: end.exit,
            reasonCode: end.reasonCode,
            endedBy: end.endedBy,
            targetOutcome: end.targetOutcome
          }
        : {}),
      eventId: opts?.eventId ?? (phase === 'started'
        ? `monitor:${id}:wb:start`
        : phase === 'ended'
          ? `monitor:${id}:wb:end`
          : `monitor:${id}:wb:${++reportSeq}`)
    })
    const meta: WorktreeBuildMonitorEventMeta = { stage, phase, auditKind: 'build' }
    try { context.onMonitorEvent?.(event, meta) } catch {}
  }

  const disposeLocal = () => {
    if (localDisposed || !localManager) return
    localDisposed = true
    try { localManager.dispose('disposed') } catch {}
  }

  const cleanupSignalListener = () => {
    if (context.signal) {
      try { context.signal.removeEventListener('abort', onExternalAbortSignal) } catch {}
    }
  }

  const closeShadow = (end?: MonitorEnd) => {
    if (!shadowHandle) return
    const sh = shadowHandle
    shadowHandle = undefined
    try {
      if (end && (end.exit === 'idle-expired' || end.exit === 'capped' || end.exit === 'settled' || end.exit === 'inactive')) {
        external!.port.deliver({
          kind: 'verdict',
          identity,
          monitorId: sh.monitorId,
          target,
          ownerToken: context.ownerToken,
          verdict: { exit: end.exit, reasonCode: end.reasonCode, detail: 'worktree-build' }
        })
      }
      if (sh.snapshot().lifecycle !== 'ended') {
        sh.release(end?.exit === 'released' ? end.reasonCode : 'disposed', { skipEvaluation: true })
      }
    } catch {}
  }

  const triggerAbort = (decision: WorktreeBuildAbortDecision) => {
    if (abortTriggered) return
    abortTriggered = true
    recordedAbortDecision = decision
    const handler = activeAbortHandler
    if (handler) {
      try { handler(decision) } catch {}
    }
    for (const listener of [...abortListeners]) {
      try { listener(decision) } catch {}
    }
    abortListeners.clear()
  }

  const handleMonitorEnded = (end: MonitorEnd, fromExternalPromise: boolean, endedHandle?: MonitorHandle) => {
    if (endedHandle) {
      handle = handle ?? endedHandle
      openedMonitorId = endedHandle.monitorId
    }
    if (monitorClosed) return
    if (fromExternalPromise) revoked = true
    monitorClosed = true
    frozenEnd = end
    clearPauseCallerPoll()
    cleanupSignalListener()
    closeShadow(end)
    disposeLocal()

    const abortExit = end.exit === 'idle-expired' || end.exit === 'capped' || end.exit === 'inactive' || end.exit === 'released'
      ? end.exit
      : undefined
    if (abortExit) {
      const decision: WorktreeBuildAbortDecision = {
        exit: abortExit,
        reasonCode: end.reasonCode,
        endedBy: end.endedBy,
        elapsedMs: end.elapsedMs,
        timedOut: abortExit === 'idle-expired' || abortExit === 'capped'
      }
      triggerAbort(decision)
    }

    // 非延后模式（如独立 runGit）直接发射 ended；延后模式（createWorktree 等）等待阶段 4 清理核验后由 finish() 发射
    // 注意：若因 setMode 降级或宿主关停经 handle.ended 兑现（fromExternalPromise），revoked=true 永久禁发正式事件
    if (!request.deferEndEvent && !finalEventEmitted) {
      finalEventEmitted = true
      const outcome = end.targetOutcome === 'succeeded' ? 'succeeded' : abortExit ? 'aborted' : 'failed'
      const text = describeEndSummary(outcome, end, cleanupReport)
      emitVisibility('ended', currentStage, text, { snapshot: endedHandle?.snapshot(), end })
    } else if (fromExternalPromise && !finalEventEmitted && !canEmitMonitorEvent()) {
      finalEventEmitted = true
    }
  }

  const onExternalAbortSignal = () => {
    if (monitorClosed || !handle) return
    handle.release('user-stop', { skipEvaluation: true })
  }

  if (mirrorShadow && !external!.isDisposed()) {
    try {
      shadowHandle = external!.open({
        kind: 'worktree-build',
        identity,
        target,
        ownerToken: context.ownerToken,
        authority: 'observer',
        budgets
      })
    } catch {}
  }

  if (context.signal) {
    context.signal.addEventListener('abort', onExternalAbortSignal, { once: true })
  }

  // 若打开前信号已取消，先建好受控状态直接以 released/user-stop 结束，绝不遗留定时或启动 git
  const preAborted = context.signal?.aborted === true

  // fail-closed 调用方活性探针：探针本身抛异常等同于无法证明归属/活性，严禁假定 active=true 放行交接，一律走唯一 manager 撤权
  const probeCallerActiveFailClosed = (): boolean => {
    if (!context.isCallerActive) return true
    try {
      return Boolean(context.isCallerActive())
    } catch {
      return false
    }
  }

  handle = activeManager.open({
    kind: 'worktree-build',
    identity,
    target,
    ownerToken: context.ownerToken,
    authority: 'owner',
    budgets,
    ...(context.isCallerActive ? { read: () => ({ callerActive: probeCallerActiveFailClosed() }) } : {}),
    onHeartbeat: (snap) => {
      if (monitorClosed || checkExternalRevocation()) return
      const elapsedSec = formatSeconds(computeElapsedMs(snap))
      if (currentStage === 'initial-no-progress') {
        const stallNote = snap.progress === 'stalled' ? '，持续无进展' : ''
        emitVisibility(
          'changed',
          'initial-no-progress',
          `建工作树等待中（初始无进展，尚未收到 git 进度帧${stallNote}，已等待 ${elapsedSec}s）`,
          { snapshot: snap }
        )
      } else if (currentStage === 'checking-out') {
        const stallNote = snap.progress === 'stalled' ? '，等待进展' : ''
        emitVisibility(
          'changed',
          'checking-out',
          `建工作树检出中（${describeCheckoutPhase(currentCheckoutPhase)}，尚未收到百分比进度${stallNote}，已等待 ${elapsedSec}s）`,
          { snapshot: snap }
        )
      } else if (currentStage === 'monotonic-progress' && latestProgress) {
        const stallNote = snap.progress === 'stalled' ? '，进度停滞' : ''
        emitVisibility(
          'changed',
          'monotonic-progress',
          `建工作树检出中：最近单调进度 ${latestProgress.percent}%（${latestProgress.done}/${latestProgress.total}，${describeCheckoutPhase(latestProgress.phase)}${stallNote}，已等待 ${elapsedSec}s）`,
          { snapshot: snap }
        )
      }
    },
    onStateChange: (snap, prev) => {
      if (monitorClosed || checkExternalRevocation()) return
      if (snap.progress === 'stalled' && prev.progress !== 'stalled') {
        const elapsedSec = formatSeconds(computeElapsedMs(snap))
        const detail = latestProgress
          ? `停滞于 ${latestProgress.percent}%（${latestProgress.done}/${latestProgress.total}，${describeCheckoutPhase(latestProgress.phase)}）`
          : '尚未收到 git 进度帧'
        emitVisibility(
          'changed',
          currentStage,
          `建工作树进展停滞（${detail}，已等待 ${elapsedSec}s）`,
          { snapshot: snap }
        )
      }
    },
    onEnded: (end, endedHandle) => {
      handleMonitorEnded(end, false, endedHandle)
    }
  })

  if (!handle) {
    // 空句柄是硬拒绝（如宿主 MonitorManager 已 dispose 或模式已降级）：绝不回退局部管理器、绝不发伪 started、绝不放行 Git spawn
    revoked = true
    monitorClosed = true
    finalEventEmitted = true
    clearPauseCallerPoll()
    cleanupSignalListener()
    closeShadow()
    disposeLocal()
    triggerAbort({
      exit: 'released',
      reasonCode: 'disposed',
      endedBy: 'manager',
      elapsedMs: 0,
      timedOut: false
    })
  } else {
    openedMonitorId = handle.monitorId
  }

  // 在途 setMode 降级（enforce → shadow/off）或宿主 dispose 时不会回调 onEnded，只兑现 handle.ended：
  // 必须通过 handle.ended 通知 Git 层立即中止在途进程，防止挂死或泄漏 activeOwnerCount（H3 / I13）。
  if (handle && useExternal) {
    void handle.ended.then((end) => {
      handleMonitorEnded(end, true, handle)
    })
  }

  // 入口未同步结束且未被撤权时，立即发射阶段 1「初始无进展」的 started 正式事件（消除 16 分钟盲等）
  if (handle && !monitorClosed && !preAborted && !startedEmitted && !checkExternalRevocation()) {
    startedEmitted = true
    emitVisibility(
      'started',
      'initial-no-progress',
      `建工作树已启动（初始无进展，等待 git 检出输出：${targetLabel}）`
    )
  }

  if (preAborted && handle && !monitorClosed) {
    handle.release('user-stop', { skipEvaluation: true })
  }

  // 同步复核调用方活性（消除两次轮询之间的交接间隙）：若调用方已失活或探针异常（fail-closed），经唯一 activeManager.port 同步触发 owner-changed 撤权，零双裁决者
  const checkCallerStillActiveSync = (): boolean => {
    if (monitorClosed || abortTriggered || !context.isCallerActive) return !abortTriggered
    const active = probeCallerActiveFailClosed()
    if (active) return true
    if (handle && !monitorClosed) {
      activeManager.port.deliver({
        kind: 'control',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: context.ownerToken,
        control: 'owner-changed'
      })
      if (!abortTriggered) {
        const snap = handle.snapshot()
        const end = snap.end ?? {
          exit: 'inactive' as const,
          reasonCode: 'caller-inactive' as const,
          endedBy: 'ownership' as const,
          liveness: snap.liveness,
          progress: snap.progress,
          targetOutcome: snap.targetOutcome,
          elapsedMs: computeElapsedMs(snap),
          atWall: wallNow(),
          evidenceKind: snap.evidenceKind
        }
        handleMonitorEnded(end, false, handle)
      }
    }
    return false
  }

  return {
    get monitorId() { return openedMonitorId },
    get stage() { return currentStage },
    get aborted() {
      checkExternalRevocation()
      checkCallerStillActiveSync()
      return abortTriggered
    },
    get abortDecision() {
      checkExternalRevocation()
      checkCallerStillActiveSync()
      return recordedAbortDecision
    },
    setAbortHandler(handler) {
      checkExternalRevocation()
      activeAbortHandler = handler
      if (abortTriggered && recordedAbortDecision && handler) {
        try { handler(recordedAbortDecision) } catch {}
      }
    },
    subscribeAbort(listener) {
      checkExternalRevocation()
      if (abortTriggered && recordedAbortDecision) {
        try { listener(recordedAbortDecision) } catch {}
        return () => {}
      }
      abortListeners.add(listener)
      return () => { abortListeners.delete(listener) }
    },
    noteProcessStarted(pid?: number) {
      if (monitorClosed || !handle || checkExternalRevocation()) return
      const detail = pid ? `pid=${pid}` : 'git-spawned'
      activeManager.port.deliver({
        kind: 'evidence',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: context.ownerToken,
        evidence: 'process-identity',
        outcome: 'running',
        detail
      })
      if (shadowHandle) {
        try {
          external!.port.deliver({
            kind: 'evidence',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: context.ownerToken,
            evidence: 'process-identity',
            outcome: 'running',
            detail
          })
        } catch {}
      }
    },
    noteCheckingOut(phaseDescription?: string) {
      if (monitorClosed || !handle || checkExternalRevocation()) return
      const nextPhase = phaseDescription?.trim() || currentCheckoutPhase || '检出文件'
      // 已进入单调进度阶段后，不再回退回阶段 2「检出中」
      if (currentStage === 'monotonic-progress' || currentStage === 'cleanup-verification') return
      const stageChanged = currentStage !== 'checking-out'
      const phaseChanged = nextPhase !== currentCheckoutPhase
      currentStage = 'checking-out'
      currentCheckoutPhase = nextPhase
      if (stageChanged || phaseChanged) {
        emitVisibility(
          'changed',
          'checking-out',
          `建工作树检出中（${describeCheckoutPhase(nextPhase)}）`
        )
      }
    },
    noteProgress(progress: WorktreeCheckoutProgress): boolean {
      if (monitorClosed || !handle || checkExternalRevocation()) return false
      if (!isMonotonicCheckoutProgress(progress, maxByPhase)) return false
      const normalized: WorktreeCheckoutProgress = {
        percent: Math.floor(progress.percent),
        done: Math.floor(progress.done),
        total: Math.floor(progress.total),
        phase: sanitizePhase(progress.phase)
      }
      const fingerprint = formatCheckoutProgressFingerprint(normalized)
      const prevAccepted = handle.snapshot().signalsAccepted
      activeManager.port.deliver({
        kind: 'progress',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: context.ownerToken,
        evidence: 'checkout-progress',
        fingerprint,
        outcome: 'running'
      })
      if (shadowHandle) {
        try {
          external!.port.deliver({
            kind: 'progress',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: context.ownerToken,
            evidence: 'checkout-progress',
            fingerprint,
            outcome: 'running'
          })
        } catch {}
      }
      const afterSnap = handle.snapshot()
      if (afterSnap.signalsAccepted <= prevAccepted) return false

      const wasNotProgress = currentStage !== 'monotonic-progress'
      latestProgress = normalized
      currentCheckoutPhase = normalized.phase
      currentStage = 'monotonic-progress'

      const nowMono = activeManager.monotonicNow()
      const percentJump = lastProgressEventPercent < 0 || normalized.percent - lastProgressEventPercent >= 20
      const phaseChanged = normalized.phase !== lastProgressEventPhase
      const completed = normalized.percent >= 100 && lastProgressEventPercent < 100
      const throttleDue = nowMono - lastProgressEventMono >= progressThrottleMs
      if (wasNotProgress || phaseChanged || completed || percentJump || throttleDue) {
        lastProgressEventMono = nowMono
        lastProgressEventPercent = normalized.percent
        lastProgressEventPhase = normalized.phase
        emitVisibility(
          'changed',
          'monotonic-progress',
          `建工作树最近单调进度：${normalized.percent}%（${normalized.done}/${normalized.total}，${describeCheckoutPhase(normalized.phase)}）`,
          { snapshot: afterSnap }
        )
      }
      return true
    },
    noteHeartbeat(detail?: string) {
      if (monitorClosed || !handle || checkExternalRevocation()) return
      // R5/I05：普通心跳只计数，绝不刷新空转预算、停滞判断或总上限
      activeManager.port.deliver({
        kind: 'heartbeat',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: context.ownerToken,
        evidence: 'platform-heartbeat',
        ...(detail ? { detail } : {})
      })
      if (shadowHandle) {
        try {
          external!.port.deliver({
            kind: 'heartbeat',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: context.ownerToken,
            evidence: 'platform-heartbeat',
            ...(detail ? { detail } : {})
          })
        } catch {}
      }
    },
    reportCleanupVerification(report: WorktreeCleanupVerificationReport) {
      checkExternalRevocation()
      if (cleanupEmitted) return
      cleanupEmitted = true
      cleanupReport = { ...report, residue: [...report.residue] }
      currentStage = 'cleanup-verification'
      const prefix = report.ownership === 'foreign'
        ? '非本人/既存资源保留'
        : report.ownership === 'unverifiable'
          ? '归属无法核验保留'
          : report.cleaned
            ? (report.residue.length ? '本人归属部分清理' : '本人归属已清理')
            : '本人归属未清理'
      const residueText = report.residue.length ? `；残留：${report.residue.join('、')}` : '；残留核验：无残留'
      emitVisibility(
        'changed',
        'cleanup-verification',
        `建工作树清理与残留核验（${prefix}）：${report.summary}${report.summary.includes('残留') ? '' : residueText}`,
        { cleanup: cleanupReport }
      )
    },
    pause() {
      if (monitorClosed || !handle || checkExternalRevocation()) return
      handle.pause()
      shadowHandle?.pause()
      // 暂停期间预算（totalMs/unknownMs/stallMs）冻结，但若提供 isCallerActive，仍周期复查调用方活性以便门闩排队及时退场
      if (context.isCallerActive && !pauseCallerPollCancel) {
        const interval = callerPollMs ?? DEFAULT_WORKTREE_CALLER_POLL_MS
        let pollActive = true
        const scheduleNext = () => {
          if (!pollActive || monitorClosed || !handle || checkExternalRevocation()) { clearPauseCallerPoll(); return }
          if (context.clock) {
            const c = context.clock.schedule(context.clock.monotonicNow() + interval, checkCaller)
            pauseCallerPollCancel = () => { pollActive = false; c.cancel() }
          } else {
            const t = setTimeout(checkCaller, interval)
            t.unref?.()
            pauseCallerPollCancel = () => { pollActive = false; clearTimeout(t) }
          }
        }
        const checkCaller = () => {
          pauseCallerPollCancel = undefined
          if (!pollActive || monitorClosed || !handle || checkExternalRevocation()) { pollActive = false; return }
          const stillActive = probeCallerActiveFailClosed()
          if (!stillActive) {
            pollActive = false
            clearPauseCallerPoll()
            activeManager.port.deliver({
              kind: 'control',
              identity,
              monitorId: handle.monitorId,
              target,
              ownerToken: context.ownerToken,
              control: 'owner-changed'
            })
            return
          }
          scheduleNext()
        }
        // 先同步检查一次，防止进入门闩瞬间调用方已失活
        checkCaller()
      }
    },
    resume() {
      clearPauseCallerPoll()
      if (monitorClosed || !handle || checkExternalRevocation()) return
      handle.resume()
      shadowHandle?.resume()
    },
    finish(outcome: 'succeeded' | 'failed' | 'aborted', detail?: string) {
      clearPauseCallerPoll()
      cleanupSignalListener()
      checkExternalRevocation()
      if (!monitorClosed && handle) {
        if (outcome === 'succeeded' || outcome === 'failed') {
          activeManager.port.deliver({
            kind: 'terminal',
            identity,
            monitorId: handle.monitorId,
            target,
            ownerToken: context.ownerToken,
            evidence: 'exit',
            outcome: outcome === 'succeeded' ? 'succeeded' : 'failed'
          })
        } else {
          handle.release('disposed', { skipEvaluation: true })
        }
        // 若因模式已降级或状态已变更导致上述信号未结算，强制以本地安全兜底收口
        if (!monitorClosed) {
          monitorClosed = true
          frozenEnd = handle.snapshot().end
          closeShadow(frozenEnd)
          disposeLocal()
        }
      } else {
        closeShadow(frozenEnd)
        disposeLocal()
      }
      abortListeners.clear()
      if (!finalEventEmitted) {
        finalEventEmitted = true
        const end = frozenEnd ?? handle?.snapshot().end
        const text = describeEndSummary(outcome, end, cleanupReport, detail)
        emitVisibility('ended', currentStage, text, { end })
      }
    },
    lastProgress() {
      return latestProgress ? { ...latestProgress } : undefined
    },
    elapsedMs() {
      return computeElapsedMs(handle?.snapshot())
    },
    snapshot() {
      return handle?.snapshot()
    }
  }
}

let standaloneCleanupSeq = 0

function resolveAuditEndFields(
  cause: WorktreeCleanupAuditCause,
  report: WorktreeCleanupVerificationReport
): {
  exit: MonitorEnd['exit']
  reasonCode: MonitorReasonCode
  endedBy: MonitorEnd['endedBy']
  targetOutcome: MonitorEnd['targetOutcome']
} {
  // 取消/失败后回收工作树绝不把目标结果伪造为 succeeded（§11.4 / R6）
  const cleanUnknownOrFailed = report.cleaned && report.residue.length === 0 ? 'unknown' as const : 'failed' as const
  switch (cause) {
    case 'caller-inactive':
      return { exit: 'inactive', reasonCode: 'caller-inactive', endedBy: 'ownership', targetOutcome: cleanUnknownOrFailed }
    case 'replay-refused':
      return { exit: 'settled', reasonCode: 'target-dead', endedBy: 'caller', targetOutcome: 'failed' }
    case 'bind-failed':
      return { exit: 'settled', reasonCode: 'target-dead', endedBy: 'caller', targetOutcome: 'failed' }
    case 'followup-failed':
      return { exit: 'settled', reasonCode: 'target-dead', endedBy: 'caller', targetOutcome: 'failed' }
    case 'persist-failed':
      return { exit: 'released', reasonCode: 'superseded', endedBy: 'ownership', targetOutcome: cleanUnknownOrFailed }
    case 'preexisting-foreign':
      return { exit: 'settled', reasonCode: 'target-dead', endedBy: 'manager', targetOutcome: 'failed' }
    case 'user-stop':
    default:
      return { exit: 'released', reasonCode: 'user-stop', endedBy: 'caller', targetOutcome: cleanUnknownOrFailed }
  }
}

/**
 * 独立阶段 4 清理与残留核验审计发射器（建树前既存资产拒单，或建树成功交接后取消/回放拒绝/落盘失败的回收审计）：
 * - 始终签发独立的关联审计 monitorId（绝不向已终结的原建树 monitorId 追加第二条 ended 污染时间线聚合）；
 * - 严格按「阶段 4 changed → 唯一 ended」顺序落盘，并按 cause 准确映射 exit / reasonCode / endedBy / targetOutcome；
 * - 严守 I05（只走独立宿主写入口）、enforce 模式门禁与宿主 disposed 门禁。
 */
export function emitWorktreeCleanupVerificationEvent(input: {
  manager?: MonitorManager
  onMonitorEvent?: (event: Omit<TaskEvent, 'seq'>, meta?: WorktreeBuildMonitorEventMeta) => void
  /** 关联的原建树 monitorId（用于构造独立关联审计 ID，绝不复用原 ID 重写原建树终态） */
  sourceMonitorId?: string
  /** @deprecated 兼容别名，同 sourceMonitorId（同样生成独立关联审计 ID） */
  monitorId?: string
  targetId: string
  targetLabel?: string
  runId?: string
  cause?: WorktreeCleanupAuditCause
  report: WorktreeCleanupVerificationReport
  ts?: number
}): void {
  if (!input.onMonitorEvent) return
  if (input.manager && (input.manager.isDisposed() || input.manager.modeFor('worktree-build') !== 'enforce')) return
  const seq = ++standaloneCleanupSeq
  const baseId = input.sourceMonitorId ?? input.monitorId
  const auditMonitorId = baseId ? `${baseId}:cleanup:${seq}` : `worktree-cleanup:${input.targetId}:${seq}`
  const cause: WorktreeCleanupAuditCause = input.cause ?? (input.report.ownership === 'foreign' ? 'preexisting-foreign' : 'user-stop')
  const endFields = resolveAuditEndFields(cause, input.report)
  const ts = input.ts ?? Date.now()
  const liveness: MonitorLiveness = input.report.cleaned && input.report.residue.length === 0 ? 'dead' : 'unknown'
  const prefix = input.report.ownership === 'foreign'
    ? '非本人/既存资源保留'
    : input.report.ownership === 'unverifiable'
      ? '归属无法核验保留'
      : input.report.cleaned
        ? (input.report.residue.length ? '本人归属部分清理' : '本人归属已清理')
        : '本人归属未清理'
  const residueText = input.report.residue.length ? `；残留：${input.report.residue.join('、')}` : '；残留核验：无残留'
  const stageText = `建工作树清理与残留核验（${prefix}）：${input.report.summary}${input.report.summary.includes('残留') ? '' : residueText}`

  const changedEvent = buildMonitorTaskEvent({
    monitorId: auditMonitorId,
    monitorKind: 'worktree-build',
    phase: 'changed',
    text: stageText,
    ts,
    liveness,
    progress: 'quiet',
    evidenceKind: 'exit',
    elapsedMs: 0,
    targetId: input.targetId,
    ...(input.targetLabel ? { targetLabel: input.targetLabel } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    eventId: `monitor:${auditMonitorId}:wb:cleanup`
  })
  const endedEvent = buildMonitorTaskEvent({
    monitorId: auditMonitorId,
    monitorKind: 'worktree-build',
    phase: 'ended',
    text: stageText,
    ts,
    liveness,
    progress: 'quiet',
    evidenceKind: 'exit',
    elapsedMs: 0,
    targetId: input.targetId,
    ...(input.targetLabel ? { targetLabel: input.targetLabel } : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    exit: endFields.exit,
    reasonCode: endFields.reasonCode,
    endedBy: endFields.endedBy,
    targetOutcome: endFields.targetOutcome,
    eventId: `monitor:${auditMonitorId}:wb:end`
  })
  try { input.onMonitorEvent(changedEvent, { stage: 'cleanup-verification', phase: 'changed', auditKind: 'post-cleanup' }) } catch {}
  try { input.onMonitorEvent(endedEvent, { stage: 'cleanup-verification', phase: 'ended', auditKind: 'post-cleanup' }) } catch {}
}

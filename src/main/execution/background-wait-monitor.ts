// 后台任务等待统一监测驱动器（M4 后台静默裁决，docs/plan/unified-monitor.md §2.2/§5.4/§9/§13 M4/§14 I06/I07/§19.2）。
// 零 Electron 依赖、零 runner.ts 依赖：宿主 BackgroundTaskObserver 与独立直跑适配器（冒烟/单测）共用
// 本模块同一套 MonitorManager('background-task') 裁决逻辑，彻底消除「适配器旧定时器 + MonitorManager」双裁决者。
//
// 核心契约：
// 1. 静默不判死、不误杀、不按成功收尾（I06）：不配 unknownMs / idleMs；无进展仅推进 quiet → stalled 并
//    衰减 liveness 为 unknown，绝不触发自动取消或提前收尾；
// 2. 总上限裁决（I07）：仅 totalMs（bgWaitCapMs）到达才触发 exit:'capped' / reasonCode:'total-cap'，
//    targetOutcome 严格保持 'running'（仅经未过期的同实例主动查询证实）或 'unknown'，绝不伪造 succeeded / failed；
// 3. 严格模式隔离（§9 / §19.2）：
//    - 宿主显式 off：零管理器、零定时器、零主动查询、零回调（纯空句柄）；
//    - 宿主显式 shadow：仅在宿主 manager 建 observer 记录并转发观测信号，零局部管理器、零定时器、零主动查询、零业务回调；
//    - 宿主 enforce / 无宿主独立直跑：启用唯一 owner 裁决与同实例主动查询；
// 4. 单任务存活与 running 证据按 taskId 与 TTL 严格隔离，绝不因其他任务终态/进展发生双向跨任务传染（§16 风险 #1）；
// 5. 在途降级（setMode enforce→shadow/off）、外部 dispose 或 caller-inactive 必触发 onReleased，绝不泄漏运行槽。
import type {
  BackgroundTaskQueryResult,
  BackgroundWaitCappedDecision,
  BackgroundWaitController,
  BackgroundWaitMonitorRequest,
  BackgroundWaitStateUpdate
} from '../backends/types'
import {
  MonitorManager,
  createSystemMonitorClock,
  type MonitorClock,
  type MonitorHandle,
  type MonitorIdentity,
  type MonitorLiveness,
  type MonitorReasonCode,
  type MonitorSnapshot
} from './monitor'
import { waitTotalCapMs } from './wait-policy'

/**
 * 后台任务持续无新输出的停滞提醒阈值（stallMs）：默认 20 分钟（AGENTDECK_BG_STALE_CAP_MS 可覆盖）。
 * M4 语义纠偏（I06）：到点仅标记 progress:'stalled' 发出可见提醒，严禁自动取消后台任务，严禁按 ok:true 收尾。
 */
export function bgStaleCapMs(): number {
  const env = Number(process.env.AGENTDECK_BG_STALE_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 20 * 60 * 1000
}

/**
 * 后台任务静默提醒阈值（quietMs）：AGENTDECK_BG_QUIET_MS 可覆盖；
 * 默认取 min(5 分钟, floor(stallMs / 2))，确保长等待默认 5 分钟静默提醒、短测试阈值自动按比例收紧。
 */
export function bgQuietMs(stallMs = bgStaleCapMs()): number {
  const env = Number(process.env.AGENTDECK_BG_QUIET_MS)
  if (Number.isFinite(env) && env > 0) return Math.min(env, stallMs)
  return Math.min(5 * 60 * 1000, Math.max(1, Math.floor(stallMs / 2)))
}

/** 同实例主动查询采样间隔（仅 enforce 模式对支持主动查询的适配器生效，如 ZCode backgroundBashOutput；默认 60s） */
export function bgQueryPollMs(): number {
  const env = Number(process.env.AGENTDECK_BG_QUERY_POLL_MS)
  return Number.isFinite(env) && env > 0 ? env : 60_000
}

const QUERY_REQUEST_TIMEOUT_MS = 3_000
/** §19.2 实测口径：仅明确的 `running` 才证实目标正在运行；queued/pending/starting/started 绝不得进入 runningTaskIds 或产出 targetOutcome:'running' */
const isRunningQueryStatus = (status: string): boolean => status === 'running'
const NON_TERMINAL_NON_RUNNING_STATUSES = new Set(['queued', 'pending', 'starting', 'started'])

export interface OpenBackgroundWaitMonitorOptions {
  /** 宿主唯一 MonitorManager（缺省时为独立直跑适配器在作用域内建局部管理器并在结束时立即 dispose） */
  manager?: MonitorManager
  identity?: MonitorIdentity
  targetId?: string
  attempt?: number
  ownerToken?: string
  /** 调用方运行归属是否仍有效（失活时按 R11 立即以 inactive 退出，不回调 onCapped） */
  isCallerActive?: () => boolean
  /** 仅未传外部 manager 时生效的时钟注入 */
  clock?: MonitorClock
  quietMs?: number
  stallMs?: number
  totalMs?: number
  evidenceTtlMs?: number
  queryPollMs?: number
  /** 供宿主观察器投影 kind:'monitor' 与刷新 Task.backgroundWait */
  onStateProjected?: (update: BackgroundWaitStateUpdate, snapshot: MonitorSnapshot) => void
  /** 供宿主观察器在适配器结束回合前先写入 capped 结束事件 */
  onBeforeCapped?: (decision: BackgroundWaitCappedDecision, snapshot: MonitorSnapshot) => void
  /** 供宿主观察器在人工跳过时写入 manual-complete 结束事件 */
  onManualComplete?: (snapshot: MonitorSnapshot) => void
  /** 供宿主观察器在途降级/外部释放/调用方失活时同步摘除在途记录 */
  onReleased?: (reason: 'disposed' | 'shutdown' | 'caller-inactive') => void
  /** 供宿主观察器在任意同步/异步结束（含 totalMs=0 同步 capped）时立即标记句柄已终结，防止反插死句柄 */
  onSettled?: () => void
}

interface PerTaskEvidence {
  liveness: MonitorLiveness
  /** 最近一次任何存活证据时间戳（普通状态/日志进展或主动查询） */
  livenessAt: number
  /** 最近一次经同实例主动查询确证 running 的时间戳：绝不被普通 noteProgress/noteEvidence 续期 */
  runningVerifiedAt: number
}

let standaloneAttemptSeq = 0

const NOOP_CONTROLLER: BackgroundWaitController = {
  noteProgress() {},
  noteEvidence() {},
  finish() {}
}

function deriveAggregateLiveness(
  taskLiveness: Record<string, MonitorLiveness>,
  fallback: MonitorLiveness
): MonitorLiveness {
  const values = Object.values(taskLiveness)
  if (values.length === 0) return fallback === 'dead' ? 'unknown' : fallback
  return values.some((v) => v === 'alive') ? 'alive' : 'unknown'
}

/**
 * 打开一次后台等待的唯一监测句柄：
 * - 宿主 manager 显式 off：返回空句柄，零管理器、零定时器、零主动查询、零回调；
 * - 宿主 manager 显式 shadow：仅在宿主 manager 建 observer 旁听记录，零局部管理器、零定时器、零主动查询、零业务回调；
 * - 宿主 manager 为 enforce：直接使用宿主 manager（authority:'owner'），启用同实例查询与总上限裁决；
 * - 无宿主 manager（独立适配器直跑冒烟/单测）：建作用域局部 enforce 管理器并在结束时 dispose('disposed')。
 */
export function openBackgroundWaitMonitor(
  request: BackgroundWaitMonitorRequest,
  options: OpenBackgroundWaitMonitorOptions = {}
): BackgroundWaitController {
  const external = options.manager
  const externalMode = external?.modeFor('background-task')

  // 1) 宿主显式 off：绝对零副作用（零管理器、零定时器、零主动查询、零回调）
  if (external && externalMode === 'off') {
    return NOOP_CONTROLLER
  }

  const attempt = options.attempt ?? ++standaloneAttemptSeq
  const identity: MonitorIdentity = options.identity ?? { taskId: `bg-wait:${attempt}`, runId: `bg-wait-run:${attempt}` }
  const targetId = options.targetId ?? 'bg-wait'
  const target = { type: 'background-task' as const, id: targetId, attempt }

  const rawTotalMs = options.totalMs ?? request.totalMs
  const totalMs = rawTotalMs !== undefined && Number.isFinite(rawTotalMs)
    ? Math.max(0, rawTotalMs)
    : waitTotalCapMs()
  const stallMs = options.stallMs !== undefined && Number.isFinite(options.stallMs)
    ? Math.max(1, options.stallMs)
    : bgStaleCapMs()
  const quietMs = options.quietMs !== undefined && Number.isFinite(options.quietMs)
    ? Math.min(Math.max(1, options.quietMs), stallMs)
    : bgQuietMs(stallMs)
  const queryPollMs = options.queryPollMs !== undefined && Number.isFinite(options.queryPollMs)
    ? Math.max(1, options.queryPollMs)
    : bgQueryPollMs()

  // 2) 宿主显式 shadow：仅建纯观察记录并转发观测信号；绝不建局部 enforce 管理器、绝不调度定时器、绝不主动查询、绝不触发任何业务回调（§9 / §19.2）
  if (external && externalMode === 'shadow') {
    const shadowEvidenceTtlMs = options.evidenceTtlMs !== undefined && Number.isFinite(options.evidenceTtlMs)
      ? Math.max(1, options.evidenceTtlMs)
      : quietMs
    let shadowHandle: MonitorHandle | undefined
    try {
      shadowHandle = external.open({
        kind: 'background-task',
        identity,
        target,
        ownerToken: options.ownerToken,
        authority: 'observer',
        budgets: { totalMs, quietMs, stallMs, evidenceTtlMs: shadowEvidenceTtlMs }
      })
    } catch {}
    if (!shadowHandle) return NOOP_CONTROLLER
    let shadowSettled = false
    try {
      external.port.deliver({
        kind: 'progress',
        identity,
        monitorId: shadowHandle.monitorId,
        target,
        ownerToken: options.ownerToken,
        evidence: 'target-status',
        fingerprint: `enter:${request.since}:${request.tasks().map((t) => t.taskId).sort().join(',')}`
      })
    } catch {}
    return {
      noteProgress(fingerprint: string, evidenceKind: 'target-status' | 'target-query' = 'target-status') {
        if (shadowSettled || !shadowHandle) return
        try {
          external.port.deliver({
            kind: 'progress',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: options.ownerToken,
            evidence: evidenceKind,
            fingerprint
          })
        } catch {}
      },
      noteEvidence(evidenceKind: 'target-status' | 'target-query', detail?: string) {
        if (shadowSettled || !shadowHandle) return
        try {
          external.port.deliver({
            kind: 'evidence',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: options.ownerToken,
            evidence: evidenceKind,
            ...(detail ? { detail } : {})
          })
        } catch {}
      },
      finish(outcome: 'settled' | 'manual-complete' | 'released', releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed') {
        if (shadowSettled || !shadowHandle) return
        shadowSettled = true
        try {
          if (outcome === 'manual-complete') {
            external.port.deliver({
              kind: 'verdict',
              identity,
              monitorId: shadowHandle.monitorId,
              target,
              ownerToken: options.ownerToken,
              verdict: { exit: 'woken', reasonCode: 'manual-complete' }
            })
          } else if (outcome === 'settled') {
            external.port.deliver({
              kind: 'verdict',
              identity,
              monitorId: shadowHandle.monitorId,
              target,
              ownerToken: options.ownerToken,
              verdict: { exit: 'settled', reasonCode: 'all-terminal' }
            })
          } else {
            shadowHandle.release(releaseReason)
          }
        } catch {}
      },
      monotonicNow: () => external.monotonicNow()
    }
  }

  // 3) 宿主 enforce 或无宿主独立直跑：唯一 owner 裁决路径
  const useExternal = !!external
  const allowQuery = typeof request.queryTask === 'function'
  const localClock = options.clock ?? createSystemMonitorClock()
  const localManager = useExternal
    ? undefined
    : new MonitorManager({
        clock: localClock,
        hostInstanceId: 'bg-wait-local',
        mode: { default: 'enforce' }
      })
  const manager = useExternal ? external! : localManager!

  const evidenceTtlMs = options.evidenceTtlMs !== undefined && Number.isFinite(options.evidenceTtlMs)
    ? Math.max(1, options.evidenceTtlMs)
    : (allowQuery ? Math.max(quietMs, queryPollMs * 2) : quietMs)

  let settled = false
  let settledNotified = false
  let initializing = true
  let queryInFlight = false
  let queryAbort: AbortController | undefined
  let handle: MonitorHandle | undefined
  /** 最近一次权威 read() 求值冻结的完整逐任务投影：触顶通知直接消费该冻结快照，绝不在 Monitor.end 之后二次取时跨 TTL 边界 */
  let lastReadEval: {
    taskLiveness: Record<string, MonitorLiveness>
    taskOutcomes: Record<string, 'running' | 'unknown'>
    runningTaskIds: string[]
    liveness: MonitorLiveness
    targetOutcome: 'running' | 'unknown'
  } | undefined
  const notifySettledOnce = () => {
    if (settledNotified) return
    settledNotified = true
    try { options.onSettled?.() } catch {}
  }
  const monoNow = (): number => (useExternal ? external!.monotonicNow() : localClock.monotonicNow())
  /** 扣除暂停冻结时长后的有效单调时间：pause() 期间冻结，resume() 后无跳变，使每任务 TTL 与 Monitor 暂停口径完全一致 */
  const activeMonoNow = (): number => {
    const raw = monoNow()
    if (!handle) return raw
    const snap = handle.snapshot()
    const effective = snap.lifecycle === 'paused' && snap.pausedAt !== undefined ? snap.pausedAt : raw
    return effective - snap.pausedTotalMs
  }
  const computeRemainingTotalMs = (): number => {
    if (settled || !handle) return 0
    const snap = handle.snapshot()
    if (snap.lifecycle === 'ended') return 0
    const budgetTotal = snap.budgets.totalMs ?? totalMs
    const effective = snap.lifecycle === 'paused' && snap.pausedAt !== undefined ? snap.pausedAt : monoNow()
    return Math.max(0, budgetTotal - Math.max(0, effective - snap.startedAt))
  }

  const startedMono = monoNow()
  let lastQueryAt = startedMono
  let lastEvidenceKey = ''
  const taskEvidence = new Map<string, PerTaskEvidence>()
  const lastQuerySignatures = new Map<string, string>()

  const abortQueries = () => {
    if (queryAbort) {
      try { queryAbort.abort() } catch {}
      queryAbort = undefined
    }
  }

  const cleanupLocal = () => {
    if (localManager) {
      try { localManager.dispose('disposed') } catch {}
    }
  }

  const notifyExternalRelease = (end: { exit?: string; reasonCode?: string }) => {
    if (settled) return
    settled = true
    notifySettledOnce()
    abortQueries()
    cleanupLocal()
    const reason: 'disposed' | 'shutdown' | 'caller-inactive' =
      end.exit === 'inactive' || end.reasonCode === 'caller-inactive'
        ? 'caller-inactive'
        : end.reasonCode === 'shutdown'
          ? 'shutdown'
          : 'disposed'
    // 观察器 onReleased 立即同步执行（令 waitReleased=true，绝不把已结束句柄登记进 activeWaits）；
    // 适配器 request.onReleased 在初始化阶段延后一微任务投递，避免开单返回前同步重入适配器
    try { options.onReleased?.(reason) } catch {}
    const notifyAdapter = () => {
      try { request.onReleased?.(reason) } catch {}
    }
    if (initializing) queueMicrotask(notifyAdapter)
    else notifyAdapter()
  }

  const syncTaskEvidence = (nowActive: number) => {
    const currentIds = new Set<string>()
    for (const task of request.tasks()) {
      currentIds.add(task.taskId)
      if (!taskEvidence.has(task.taskId)) {
        taskEvidence.set(task.taskId, { liveness: 'alive', livenessAt: nowActive, runningVerifiedAt: -Infinity })
      }
    }
    for (const id of [...taskEvidence.keys()]) {
      if (!currentIds.has(id)) {
        taskEvidence.delete(id)
        lastQuerySignatures.delete(id)
      }
    }
  }
  syncTaskEvidence(startedMono)

  const computeTaskStates = (nowActive: number): {
    taskLiveness: Record<string, MonitorLiveness>
    taskOutcomes: Record<string, 'running' | 'unknown'>
    runningTaskIds: string[]
  } => {
    syncTaskEvidence(nowActive)
    const taskLiveness: Record<string, MonitorLiveness> = {}
    const taskOutcomes: Record<string, 'running' | 'unknown'> = {}
    const runningTaskIds: string[] = []
    for (const task of request.tasks()) {
      const ev = taskEvidence.get(task.taskId)
      const aliveFresh = !!ev && nowActive - ev.livenessAt < evidenceTtlMs
      const runningFresh = !!ev && nowActive - ev.runningVerifiedAt < evidenceTtlMs
      if (aliveFresh || runningFresh) {
        taskLiveness[task.taskId] = runningFresh ? 'alive' : ev.liveness
        taskOutcomes[task.taskId] = runningFresh ? 'running' : 'unknown'
        if (runningFresh) runningTaskIds.push(task.taskId)
      } else {
        taskLiveness[task.taskId] = 'unknown'
        taskOutcomes[task.taskId] = 'unknown'
      }
    }
    return { taskLiveness, taskOutcomes, runningTaskIds }
  }

  const emitStateUpdate = (snap: MonitorSnapshot, force = false) => {
    if (settled || initializing) return
    const nowActive = activeMonoNow()
    const { taskLiveness, runningTaskIds } = computeTaskStates(nowActive)
    const liveness = deriveAggregateLiveness(taskLiveness, snap.liveness)
    const elapsedMs = Math.max(0, Math.round(nowActive - startedMono))
    const key = `${snap.progress}|${liveness}|${snap.evidenceKind}|${JSON.stringify(taskLiveness)}|${runningTaskIds.join(',')}`
    if (!force && key === lastEvidenceKey) return
    lastEvidenceKey = key
    const update: BackgroundWaitStateUpdate = {
      progress: snap.progress,
      liveness,
      evidenceKind: snap.evidenceKind,
      elapsedMs,
      taskLiveness,
      runningTaskIds
    }
    try { options.onStateProjected?.(update, snap) } catch {}
    try { request.onStateChange?.(update) } catch {}
  }

  /** 将最新聚合存活/运行态同步给 Monitor，确保撤销 running 或过期后 Monitor.state / MonitorEnd 与业务投影零分裂 */
  const syncMonitorOutcomeIfCleared = (nowActive: number) => {
    if (settled || !handle) return
    const { taskLiveness, runningTaskIds } = computeTaskStates(nowActive)
    if (runningTaskIds.length > 0) return
    const aggLiveness = deriveAggregateLiveness(taskLiveness, 'unknown')
    const snap = handle.snapshot()
    if (snap.targetOutcome === 'running' || snap.liveness !== aggLiveness) {
      manager.port.deliver({
        kind: 'evidence',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: options.ownerToken,
        evidence: 'target-query',
        outcome: 'unknown',
        detail: aggLiveness
      })
    }
  }

  const runQueries = () => {
    if (settled || !allowQuery || !request.queryTask || queryInFlight) return
    const queryFn = request.queryTask
    const currentTasks = [...request.tasks()]
    if (!currentTasks.length) return
    queryInFlight = true
    lastQueryAt = activeMonoNow()
    const outerAc = new AbortController()
    queryAbort = outerAc
    const runSingleQuery = async (taskId: string): Promise<BackgroundTaskQueryResult | null> => {
      if (settled || outerAc.signal.aborted) return null
      const callAc = new AbortController()
      let resolveAbort: ((value: null) => void) | undefined
      const abortPromise = new Promise<null>((resolve) => { resolveAbort = resolve })
      const onOuterAbort = () => {
        callAc.abort()
        resolveAbort?.(null)
      }
      outerAc.signal.addEventListener('abort', onOuterAbort, { once: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          queryFn(taskId, callAc.signal).catch(() => null),
          abortPromise,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => {
              callAc.abort()
              resolve(null)
            }, QUERY_REQUEST_TIMEOUT_MS)
            ;(timer as { unref?: () => void }).unref?.()
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
        outerAc.signal.removeEventListener('abort', onOuterAbort)
      }
    }
    void (async () => {
      try {
        for (const task of currentTasks) {
          if (settled || outerAc.signal.aborted) return
          const res: BackgroundTaskQueryResult | null = await runSingleQuery(task.taskId)
          if (settled || outerAc.signal.aborted) return
          // 复查该任务是否仍在当前活跃清单（查询期间若已终态移除则丢弃过时结果）
          if (!request.tasks().some((item) => item.taskId === task.taskId)) continue
          const at = activeMonoNow()
          if (!res) continue
          if (res.kind === 'output') {
            const st = res.status?.trim().toLowerCase() ?? ''
            if (isRunningQueryStatus(st)) {
              taskEvidence.set(task.taskId, { liveness: 'alive', livenessAt: at, runningVerifiedAt: at })
              const sig = res.outputSignature
              const prevSig = lastQuerySignatures.get(task.taskId)
              if (sig !== undefined) lastQuerySignatures.set(task.taskId, sig)
              const hasRealOutputChange = sig !== undefined && prevSig !== undefined && sig !== prevSig
              if (hasRealOutputChange) {
                manager.port.deliver({
                  kind: 'progress',
                  identity,
                  monitorId: handle?.monitorId,
                  target,
                  ownerToken: options.ownerToken,
                  evidence: 'target-query',
                  fingerprint: `query:${task.taskId}:${sig}`,
                  outcome: 'running'
                })
              } else {
                // 静默但活着（如 sleep 720）：只刷新存活证据（liveness=alive, targetOutcome=running），
                // 绝不刷新 lastProgressAt，静默任务照常推进 quiet → stalled 提醒（§19.2）
                manager.port.deliver({
                  kind: 'evidence',
                  identity,
                  monitorId: handle?.monitorId,
                  target,
                  ownerToken: options.ownerToken,
                  evidence: 'target-query',
                  outcome: 'running'
                })
              }
              if (handle) emitStateUpdate(handle.snapshot())
            } else if (NON_TERMINAL_NON_RUNNING_STATUSES.has(st)) {
              // queued/pending/starting/started 并非实测证实的 running：保留存活证据但不置 runningVerifiedAt，并撤销该任务过往 running 标记
              taskEvidence.set(task.taskId, { liveness: 'alive', livenessAt: at, runningVerifiedAt: -Infinity })
              const sig = res.outputSignature
              const prevSig = lastQuerySignatures.get(task.taskId)
              if (sig !== undefined) lastQuerySignatures.set(task.taskId, sig)
              const hasRealOutputChange = sig !== undefined && prevSig !== undefined && sig !== prevSig
              if (hasRealOutputChange) {
                manager.port.deliver({
                  kind: 'progress',
                  identity,
                  monitorId: handle?.monitorId,
                  target,
                  ownerToken: options.ownerToken,
                  evidence: 'target-query',
                  fingerprint: `query:${task.taskId}:${sig}`
                })
              } else {
                manager.port.deliver({
                  kind: 'evidence',
                  identity,
                  monitorId: handle?.monitorId,
                  target,
                  ownerToken: options.ownerToken,
                  evidence: 'target-query'
                })
              }
              syncMonitorOutcomeIfCleared(at)
              if (handle) emitStateUpdate(handle.snapshot())
            } else {
              // 查询回报终态 status（completed/failed/cancelled 等）：不抢跑协议回调回合（交给既有终态推送与排水窗收敛），
              // 但立即撤销本地与 Monitor 的矛盾旧 running/alive 缓存，防止 MonitorEnd 与 onCapped 分裂
              const prev = taskEvidence.get(task.taskId)
              if (prev && (prev.runningVerifiedAt > -Infinity || prev.livenessAt > -Infinity)) {
                taskEvidence.set(task.taskId, { liveness: 'unknown', livenessAt: -Infinity, runningVerifiedAt: -Infinity })
                syncMonitorOutcomeIfCleared(at)
                if (handle) emitStateUpdate(handle.snapshot())
              }
            }
          } else {
            // unavailable / read_failed / unsupported 绝不判 dead（§19.2），仅保持/归为 unknown 并收敛过期 running
            const prev = taskEvidence.get(task.taskId)
            if (!prev || (at - prev.livenessAt >= evidenceTtlMs && at - prev.runningVerifiedAt >= evidenceTtlMs)) {
              taskEvidence.set(task.taskId, { liveness: 'unknown', livenessAt: -Infinity, runningVerifiedAt: -Infinity })
            }
            syncMonitorOutcomeIfCleared(at)
          }
        }
      } finally {
        if (queryAbort === outerAc) queryAbort = undefined
        queryInFlight = false
      }
    })()
  }

  try {
    handle = manager.open({
      kind: 'background-task',
      identity,
      target,
      ownerToken: options.ownerToken,
      authority: 'owner',
      // I06 铁律：只设 quietMs / stallMs / evidenceTtlMs / totalMs（与可选 pollMs），严禁配置 unknownMs / idleMs
      budgets: {
        totalMs,
        quietMs,
        stallMs,
        evidenceTtlMs,
        ...(allowQuery ? { pollMs: queryPollMs } : {})
      },
      read: () => {
        // 每次求值入口先使上一轮历史快照失效：若当次 isCallerActive() 遇瞬态读 EIO 抛出，
        // 绝不得复用旧一轮已过期的 lastReadEval 与 MonitorEnd 产生分裂
        lastReadEval = undefined
        const callerActive = options.isCallerActive ? options.isCallerActive() : true
        if (!callerActive) return { callerActive: false }
        const nowActive = activeMonoNow()
        // 仅在活跃态且 pollMs 周期到达后触发非阻塞同实例主动查询（刚进入等待的 0ms 不多发无谓 RPC；
        // 绝不把内部 settled 标记伪造成 callerActive:false，否则 finish('manual-complete'/'settled') 经 checkPriority 会被误判 inactive）
        if (!settled && allowQuery && !queryInFlight && nowActive - lastQueryAt >= queryPollMs) {
          runQueries()
        }
        // 在 Monitor 冻结 MonitorEnd（capped/woken/settled）前冻结同一份完整逐任务投影，
        // 保证 MonitorEnd、onCapped 决策与持久化 kind:'monitor' 事件消费同一份冻结快照（即使期间同步 trace 推进时间跨越 TTL 边界也不分裂）
        const { taskLiveness, taskOutcomes, runningTaskIds } = computeTaskStates(nowActive)
        const aggLiveness = deriveAggregateLiveness(taskLiveness, 'unknown')
        const aggOutcome: 'running' | 'unknown' = runningTaskIds.length > 0 ? 'running' : 'unknown'
        lastReadEval = {
          taskLiveness,
          taskOutcomes,
          runningTaskIds,
          liveness: aggLiveness,
          targetOutcome: aggOutcome
        }
        return {
          callerActive: true,
          liveness: aggLiveness,
          outcome: aggOutcome,
          authoritativeState: true
        }
      },
      onStateChange: (snap) => {
        emitStateUpdate(snap)
      },
      onEnded: (end, endedHandle) => {
        if (settled) return
        if (end.exit === 'capped') {
          settled = true
          notifySettledOnce()
          abortQueries()
          const snap = endedHandle.snapshot()
          // 直接消费与 MonitorEnd 同源冻结的 lastReadEval（绝不二次取时重算跨越 TTL 边界）；
          // 若当次 read() 抛异常导致无冻结快照，按 MonitorEnd 的保守口径对齐逐任务投影，保证三方绝不分裂
          const frozen = lastReadEval ?? (() => {
            const computed = computeTaskStates(activeMonoNow())
            const targetOutcome: 'running' | 'unknown' =
              end.targetOutcome === 'running' && computed.runningTaskIds.length > 0 ? 'running' : 'unknown'
            const runningTaskIds = targetOutcome === 'running' ? computed.runningTaskIds : []
            const taskOutcomes: Record<string, 'running' | 'unknown'> = {}
            const taskLiveness: Record<string, MonitorLiveness> = {}
            for (const id of Object.keys(computed.taskOutcomes)) {
              taskOutcomes[id] = targetOutcome === 'running' ? computed.taskOutcomes[id] : 'unknown'
              taskLiveness[id] = end.liveness === 'unknown' ? 'unknown' : computed.taskLiveness[id]
            }
            const liveness: MonitorLiveness =
              end.liveness === 'unknown' ? 'unknown' : deriveAggregateLiveness(taskLiveness, end.liveness)
            return { taskLiveness, taskOutcomes, runningTaskIds, liveness, targetOutcome }
          })()
          const decision: BackgroundWaitCappedDecision = {
            exit: 'capped',
            reasonCode: 'total-cap',
            endedBy: 'manager',
            liveness: frozen.liveness,
            progress: end.progress,
            targetOutcome: frozen.targetOutcome,
            evidenceKind: end.evidenceKind,
            elapsedMs: end.elapsedMs,
            runningTaskIds: frozen.runningTaskIds,
            taskLiveness: frozen.taskLiveness,
            taskOutcomes: frozen.taskOutcomes
          }
          try { options.onBeforeCapped?.(decision, snap) } catch {}
          try { request.onCapped(decision) } catch {}
          cleanupLocal()
          return
        }
        // 非 capped 且非本句柄主动 finish 触发的结束（如 caller-inactive 或外部 release）：通知适配器干净退场
        notifyExternalRelease(end)
      }
    })
  } catch {
    handle = undefined
  }

  // 宿主管理器已 dispose、拒接开单，或在 open() 内同步 capped / opened traceSink 中被同步 dispose/ended：
  // 已触发 capped 的不再重复触发 onSettled 或 onReleased；未 settled 的通知 onReleased，一律返回空句柄
  const openedSnap = handle?.snapshot()
  if (!handle || settled || openedSnap?.lifecycle === 'ended') {
    if (!settled) notifyExternalRelease(openedSnap?.end ?? { exit: 'released', reasonCode: 'disposed' })
    else notifySettledOnce()
    initializing = false
    return NOOP_CONTROLLER
  }

  // 进入 post-turn 等待时锚定一次初始进展（advancing + alive），保证 quietMs → quiet、stallMs → stalled 两段可观测
  if (!settled) {
    // 若在途被 setMode 降级（enforce→shadow/off）或外部 dispose，onEnded 不回调但 handle.ended 必兑现：
    // 立即中止在途查询并通知适配器按未确认结果干净退场，绝不保留心跳空转泄漏运行槽
    void handle.ended.then((end) => {
      notifyExternalRelease(end)
    })
    manager.port.deliver({
      kind: 'progress',
      identity,
      monitorId: handle.monitorId,
      target,
      ownerToken: options.ownerToken,
      evidence: 'target-status',
      fingerprint: `enter:${request.since}:${request.tasks().map((t) => t.taskId).sort().join(',')}`
    })
    // 记录初始基线后才解除 initializing 静音门，避免进入等待瞬间多发一条无意义的「恢复进展」changed 事件
    const snap = handle.snapshot()
    const { taskLiveness, runningTaskIds } = computeTaskStates(activeMonoNow())
    const liveness = deriveAggregateLiveness(taskLiveness, snap.liveness)
    lastEvidenceKey = `${snap.progress}|${liveness}|${snap.evidenceKind}|${JSON.stringify(taskLiveness)}|${runningTaskIds.join(',')}`
  }
  initializing = false

  return {
    noteProgress(fingerprint: string, evidenceKind: 'target-status' | 'target-query' = 'target-status', taskId?: string) {
      if (settled || !handle) return
      const at = activeMonoNow()
      // 严格拆分集合进展与单目标存活证据，并把普通存活时间戳与查询 running 确认时间戳彻底解耦：
      // - 携带 taskId：只刷新该任务自身 livenessAt，绝不刷新 runningVerifiedAt（普通状态/日志进展绝不能给旧查询 running 续期）；
      // - 未带 taskId（如任务 A 终态但 B 仍在挂起）：只同步增删并刷新聚合 progress 轴，绝不把剩余任务 B 刷成 alive（§16 风险 #1）
      syncTaskEvidence(at)
      if (taskId) {
        const prev = taskEvidence.get(taskId)
        taskEvidence.set(taskId, {
          liveness: 'alive',
          livenessAt: at,
          runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity
        })
      }
      manager.port.deliver({
        kind: 'progress',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: options.ownerToken,
        evidence: evidenceKind,
        fingerprint
      })
      syncMonitorOutcomeIfCleared(at)
      if (handle) emitStateUpdate(handle.snapshot())
    },
    noteEvidence(evidenceKind: 'target-status' | 'target-query', detail?: string, taskId?: string) {
      if (settled || !handle) return
      const at = activeMonoNow()
      syncTaskEvidence(at)
      if (taskId) {
        const prev = taskEvidence.get(taskId)
        taskEvidence.set(taskId, {
          liveness: 'alive',
          livenessAt: at,
          runningVerifiedAt: prev?.runningVerifiedAt ?? -Infinity
        })
      }
      manager.port.deliver({
        kind: 'evidence',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: options.ownerToken,
        evidence: evidenceKind,
        ...(detail ? { detail } : {})
      })
      syncMonitorOutcomeIfCleared(at)
      if (handle) emitStateUpdate(handle.snapshot())
    },
    finish(outcome: 'settled' | 'manual-complete' | 'released', releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed') {
      if (settled) return
      settled = true
      notifySettledOnce()
      abortQueries()
      if (handle) {
        if (outcome === 'manual-complete') {
          manager.port.deliver({
            kind: 'control',
            control: 'wake',
            detail: 'manual-complete',
            identity,
            monitorId: handle.monitorId,
            target,
            ownerToken: options.ownerToken
          })
          try { options.onManualComplete?.(handle.snapshot()) } catch {}
        } else if (outcome === 'settled') {
          manager.settleTarget(handle.monitorId, 'succeeded')
        } else {
          const reason: MonitorReasonCode = releaseReason
          handle.release(reason)
        }
      }
      cleanupLocal()
    },
    remainingTotalMs: computeRemainingTotalMs,
    monotonicNow: monoNow
  }
}

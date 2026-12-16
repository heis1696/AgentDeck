// 回合静默/超时统一监测驱动器（M6 回合层交权，docs/plan/unified-monitor.md §2.2/§5.4/§6/§8/§13 M6/§14 I03/I05/I13）。
// 零 Electron 依赖、零 runner.ts 依赖：一次性 CLI（cli-common.ts）、ZCode 回合静默判停（zcode.ts）、
// OpenCode Server 回合预算（opencode-server.ts）与总结回合（runner.ts）共用同一套 MonitorManager('turn') 引擎，
// 彻底消除散落的手写 setTimeout / clearTimeout / 双裁决者。
//
// 核心契约：
// 1. 证据严格分层（I03/I05）：noteActivity 仅用于有归属协议消息/工具阶段/真实流输出（attributed-message / tool-phase），
//    可把空转截止往后推但绝不移动绝对总上限 totalMs；noteHeartbeat 仅记为 heartbeat / platform-heartbeat，
//    受 MonitorManager R5/I05 硬约束，绝不刷新空转预算或绝对总上限；
// 2. 暂停冻结口径（§5.5 / §13 M4）：pause() 冻结所有预算（含 totalMs / unknownMs / evidenceTtlMs），resume() 顺延；
// 3. 模式隔离与唯一物理定时器（§8 / §9）：
//    - 宿主 manager 为 enforce：直接使用宿主 manager（authority:'owner'），零局部管理器、零多余物理定时器；
//    - 宿主 manager 为 shadow / off 或独立直跑：业务使用作用域局部 MonitorManager 并在结束/释放时立即 dispose('disposed')；
//      若宿主为 shadow，仅向宿主投递只读观察信号（宿主零调度、零回调）；
// 4. 防同步到期死句柄与防泄漏（I13）：支持 totalMs=0 / idleMs=0 同步到期，且在途降级（setMode→shadow/off）或外部 dispose
//    必通过 onReleased 通知调用方干净退场、绝不泄漏 activeOwnerCount()。
import {
  MonitorManager,
  applicableBudgets,
  createSystemMonitorClock,
  turnStrategy,
  type MonitorClock,
  type MonitorEnd,
  type MonitorHandle,
  type MonitorIdentity,
  type MonitorReasonCode,
  type MonitorStrategy
} from './monitor'

export type TurnMonitorReleaseReason = 'superseded' | 'user-stop' | 'shutdown' | 'disposed'

export type TurnSettleTimeoutEnd = Omit<MonitorEnd, 'exit'> & { exit: 'idle-expired' | 'capped' }

export interface TurnSettleMonitorRequest {
  /** 监测作用域标签（用于拼装不碰撞的 target.id，例如 'cli' / 'zcode-send' / 'zcode-callback' / 'opencode-server' / 'summary'） */
  scope: string
  /** 空转上限（ms），支持动态函数（如 OpenCode Server 随工具在途切换宽限预算） */
  idleMs: number | (() => number)
  /** 可选绝对总上限（ms）；省略时不设固定总时长硬截断（持续有归属活动可合法长跑） */
  totalMs?: number
  /** 空转到期或总上限到期回调（唯一裁决出口） */
  onTimeout: (end: TurnSettleTimeoutEnd) => void
  /** 外部降级（setMode→shadow/off）、外部 dispose 或调用方失活释放时回调 */
  onReleased?: (reason: 'disposed' | 'shutdown' | 'caller-inactive') => void
}

export interface TurnSettleController {
  readonly monitorId: string
  /** 真实有归属活动（协议消息 / 工具阶段 / CLI 输出）：刷新空转证据，绝不移动 totalMs */
  noteActivity(evidenceKind?: 'attributed-message' | 'tool-phase', detail?: string): void
  /** 平台/连接心跳（如 process/resourceSample）：只计数，受 R5/I05 约束绝不刷新空转预算或总上限 */
  noteHeartbeat(detail?: string): void
  /** 冻结预算（例如进入 post-turn 后台等待时把唯一裁决权让给 background-task 监测器） */
  pause(): void
  /** 恢复预算（顺延暂停时长） */
  resume(): void
  /** 结束本次监测（settled=回合正常/异常收尾；released=被取代/主动停止/关机/清理）；幂等且释放全部定时器 */
  finish(outcome: 'settled' | 'released', releaseReason?: TurnMonitorReleaseReason): void
}

export interface OpenTurnSettleMonitorOptions {
  /** 宿主唯一 MonitorManager；仅 modeFor('turn') === 'enforce' 时直连复用，shadow/off 不在其上调度定时器 */
  manager?: MonitorManager
  identity?: MonitorIdentity
  targetId?: string
  attempt?: number
  ownerToken?: string
  isCallerActive?: () => boolean
  /** 仅使用局部管理器时生效的时钟注入（供单测与 I14 同毫秒排列使用） */
  clock?: MonitorClock
  hostInstanceId?: string
  /** 仅作用域局部管理器使用：子进程看门狗可按需 unref */
  unref?: boolean
}

let standaloneTurnAttemptSeq = 0

function normalizeBudget(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined
  return Math.max(0, value)
}

/**
 * 打开一次回合/进程静默监测句柄。
 * 宿主 manager 为 enforce 时直连宿主唯一调度器；否则使用作用域局部 MonitorManager 并在结束时立即 dispose。
 */
export function openTurnSettleMonitor(
  request: TurnSettleMonitorRequest,
  options: OpenTurnSettleMonitorOptions = {}
): TurnSettleController {
  const external = options.manager
  const externalMode = external?.modeFor('turn')
  const useExternal = !!external && externalMode === 'enforce'
  const mirrorShadow = !!external && externalMode === 'shadow'

  const attempt = options.attempt ?? ++standaloneTurnAttemptSeq
  const scope = request.scope || 'turn'
  const identity: MonitorIdentity = options.identity ?? {
    taskId: `${scope}:${attempt}`,
    runId: `${scope}-run:${attempt}`
  }
  const targetId = options.targetId ?? `${scope}:${attempt}`
  const target = { type: 'turn' as const, id: targetId, attempt }
  const totalMs = normalizeBudget(request.totalMs)

  const resolveIdleMs = (): number => {
    const raw = typeof request.idleMs === 'function' ? request.idleMs() : request.idleMs
    return normalizeBudget(raw) ?? 0
  }

  const localManager = useExternal
    ? undefined
    : new MonitorManager({
        clock: options.clock ?? createSystemMonitorClock({ unref: options.unref }),
        hostInstanceId: options.hostInstanceId ?? `turn-local:${scope}`,
        mode: { default: 'enforce' }
      })
  const activeManager = useExternal ? external! : localManager!

  let finished = false
  let localDisposed = false
  let lastEvidenceMono = -Infinity
  let handle: MonitorHandle | undefined
  let shadowHandle: MonitorHandle | undefined

  const disposeLocal = () => {
    if (localDisposed || !localManager) return
    localDisposed = true
    try { localManager.dispose('disposed') } catch {}
  }

  if (mirrorShadow) {
    try {
      shadowHandle = external!.open({
        kind: 'turn',
        identity,
        target,
        ownerToken: options.ownerToken,
        authority: 'observer',
        budgets: {
          unknownMs: resolveIdleMs(),
          evidenceTtlMs: Math.max(1, resolveIdleMs()),
          ...(totalMs !== undefined ? { totalMs } : {})
        }
      })
    } catch {}
  }

  const strategy: MonitorStrategy = {
    kind: 'turn',
    accepts: (signal) => turnStrategy.accepts(signal),
    interpret: (signal, snapshot) => turnStrategy.interpret(signal, snapshot),
    classify: (facts, snapshot) => turnStrategy.classify(facts, snapshot),
    budgets: (snapshot) => {
      const idle = resolveIdleMs()
      return applicableBudgets({
        ...snapshot,
        budgets: {
          ...snapshot.budgets,
          unknownMs: idle,
          evidenceTtlMs: Math.max(1, idle),
          ...(totalMs !== undefined ? { totalMs } : {})
        }
      })
    }
  }

  const initialIdle = resolveIdleMs()
  handle = activeManager.open({
    kind: 'turn',
    identity,
    target,
    ownerToken: options.ownerToken,
    authority: 'owner',
    strategy,
    budgets: {
      unknownMs: initialIdle,
      evidenceTtlMs: Math.max(1, initialIdle),
      ...(totalMs !== undefined ? { totalMs } : {})
    },
    ...(options.isCallerActive
      ? { read: () => ({ callerActive: options.isCallerActive!() }) }
      : {}),
    onEnded: (end) => {
      if (finished) return
      finished = true
      if (shadowHandle) {
        try {
          if (end.exit === 'idle-expired' || end.exit === 'capped') {
            external!.port.deliver({
              kind: 'verdict',
              identity,
              monitorId: shadowHandle.monitorId,
              target,
              ownerToken: options.ownerToken,
              verdict: { exit: end.exit, reasonCode: end.reasonCode, detail: scope }
            })
          }
          // shadow → off 切换后 deliver 会被 off 直接丢弃，兜底幂等 release 确保不残留 open 观察记录
          if (shadowHandle.snapshot().lifecycle !== 'ended') {
            shadowHandle.release('disposed', { skipEvaluation: true })
          }
        } catch {}
      }
      disposeLocal()
      if (end.exit === 'idle-expired' || end.exit === 'capped') {
        request.onTimeout({ ...end, exit: end.exit })
      } else if (end.exit === 'inactive') {
        request.onReleased?.('caller-inactive')
      } else if (end.exit === 'released') {
        request.onReleased?.(end.reasonCode === 'shutdown' ? 'shutdown' : 'disposed')
      }
    }
  })

  // 在途 setMode 降级（enforce → shadow/off）或外部 dispose 时不会回调 onEnded，只兑现 handle.ended：
  // 必须经微任务监听通知调用方退场，防止挂起等待或槽位泄漏（H3 / I13）。
  if (handle && useExternal) {
    void handle.ended.then((end) => {
      if (finished) return
      finished = true
      if (end.exit === 'released' || end.exit === 'inactive') {
        const reason = end.exit === 'inactive'
          ? 'caller-inactive'
          : end.reasonCode === 'shutdown' ? 'shutdown' : 'disposed'
        request.onReleased?.(reason)
      }
    })
  }

  const monitorId = handle?.monitorId ?? `${scope}:closed:${attempt}`

  return {
    monitorId,
    noteActivity(evidenceKind: 'attributed-message' | 'tool-phase' = 'attributed-message', detail?: string) {
      if (finished || !handle) return
      const nowMono = activeManager.monotonicNow()
      // 同一单调毫秒内的高频流式分片（如 stdout chunk）合并为单次刷新；tool-phase 变化或动态预算函数始终放行
      if (typeof request.idleMs !== 'function' && evidenceKind === 'attributed-message' && detail === undefined && nowMono === lastEvidenceMono) return
      lastEvidenceMono = nowMono
      activeManager.port.deliver({
        kind: 'evidence',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: options.ownerToken,
        evidence: evidenceKind,
        ...(detail ? { detail } : {})
      })
      if (shadowHandle) {
        try {
          external!.port.deliver({
            kind: 'evidence',
            identity,
            monitorId: shadowHandle.monitorId,
            target,
            ownerToken: options.ownerToken,
            evidence: evidenceKind,
            ...(detail ? { detail } : {})
          })
        } catch {}
      }
    },
    noteHeartbeat(detail?: string) {
      if (finished || !handle) return
      // R5/I05：平台心跳只计数，绝不刷新空转截止或绝对总上限
      activeManager.port.deliver({
        kind: 'heartbeat',
        identity,
        monitorId: handle.monitorId,
        target,
        ownerToken: options.ownerToken,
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
            ownerToken: options.ownerToken,
            evidence: 'platform-heartbeat',
            ...(detail ? { detail } : {})
          })
        } catch {}
      }
    },
    pause() {
      if (finished || !handle) return
      handle.pause()
      shadowHandle?.pause()
    },
    resume() {
      if (finished || !handle) return
      handle.resume()
      shadowHandle?.resume()
    },
    finish(outcome: 'settled' | 'released', releaseReason: TurnMonitorReleaseReason = 'disposed') {
      if (finished) return
      finished = true
      try {
        if (handle) {
          if (outcome === 'settled') activeManager.settleTarget(handle.monitorId, 'succeeded')
          else handle.release(releaseReason as MonitorReasonCode, { skipEvaluation: true })
        }
        if (shadowHandle) {
          if (outcome === 'settled') {
            external!.port.deliver({
              kind: 'verdict',
              identity,
              monitorId: shadowHandle.monitorId,
              target,
              ownerToken: options.ownerToken,
              verdict: { exit: 'settled', reasonCode: 'all-terminal', detail: scope }
            })
          }
          // shadow → off 切换后 deliver 会被 off 丢弃，兜底幂等 release 确保不残留 open 观察记录
          if (shadowHandle.snapshot().lifecycle !== 'ended') {
            shadowHandle.release(releaseReason as MonitorReasonCode, { skipEvaluation: true })
          }
        }
      } finally {
        disposeLocal()
      }
    }
  }
}

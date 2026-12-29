// 后台任务统一观察协调器（M3 可见性，docs/plan/unified-monitor.md §7/§13 M3/§14 I05/I10/I15）。
// 窄端口注入、严禁 import runner.ts：所有宿主能力经 BackgroundObserverPorts 单动作端口进入。
// 职责：消费适配器 BackendMonitorSignal（registered/updated/terminal）与适配器 onBackgroundWait
// 快照，把登记/进展/终态落盘 BackgroundTaskStore 并投影 kind:'monitor' 事件——经
// emitHostMonitorEvent 独立宿主写入口，绝不经 onEvent、不续命看门狗、不触委派嗅探、不计工具（I05）。
// Task.backgroundWait 的三相投影归这里收口：in-turn（回合内登记即观察，I10，不可跳过）/
// post-turn（回合后回调等待，保留适配器 canCompleteNow）/ orphaned（重启对账未知态，I15）。
// 硬红线：绝不伪造终态——clearRun/onTurnEnd 只清内存观察态与节流态，台账中未确认的 running
// 记录保持 running 等重启对账定性；静默/上限/杀进程裁决权仍在各适配器（M3 不交出）。
import type {
  MonitorEventLiveness,
  MonitorEventProgress,
  MonitorEventTargetOutcome,
  Task,
  TaskBackgroundWait,
  TaskEvent
} from '../../shared/types'
import {
  backgroundRecordKey,
  buildOrphanedBackgroundWait,
  type BackgroundRecordStatus,
  type BackgroundTaskStore,
  type PersistedBackgroundTaskRecord
} from '../background-task-store'
import { buildBackgroundWaitSnapshot, type BackgroundTaskRecord } from '../backends/background-tasks'
import type {
  BackendMonitorSignal,
  BackendTurnStamp,
  BackgroundWaitCappedDecision,
  BackgroundWaitController,
  BackgroundWaitMonitorRequest,
  BackgroundWaitStateUpdate
} from '../backends/types'
import type { TaskExpectation } from '../store'
import { openBackgroundWaitMonitor } from './background-wait-monitor'
import { runCondition, runIdentity, type RunClaim } from './identity'
import type { MonitorManager } from './monitor'
import { buildMonitorTaskEvent, MonitorEventThrottle, type MonitorEventProjectionInput } from './monitor-events'

/** 可选 Claude 宿主进程注册表探针窄返回（仅表达主进程身份与存活证据，绝不代表子任务完成或进展） */
export interface ClaudeHostProcessObservation {
  trusted: boolean
  hostLiveness: MonitorEventLiveness
  providerInstanceId?: string
  reason?: string
}

/**
 * 观察协调器端口：每个端口都是单个动作，不暴露任何 Map（窄端口注入，非「Context 袋」）。
 * emitHostMonitorEvent 是独立宿主写入口——绝不经过 onEvent、不续命看门狗、不触委派嗅探、不计工具。
 */
export interface BackgroundObserverPorts {
  /** 持久化台账（缺省时只维护内存投影与 Task.backgroundWait，不落盘） */
  backgroundStore?: BackgroundTaskStore
  /** 宿主唯一 MonitorManager（M4 后台静默/上限裁决交权；缺省时由 openBackgroundWaitMonitor 局部兜底） */
  monitorManager?: MonitorManager
  taskOf(taskId: string): Task | undefined
  isCurrentRun(claim: RunClaim): boolean
  updateIf(taskId: string, expected: TaskExpectation, patch: Partial<Task>): Task | undefined
  emitHostMonitorEvent(taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation): TaskEvent | null
  pushTask(taskId: string): void
  /** M6：进入 post-turn 后台等待时冻结回合看门狗（把唯一裁决权让给 background-task 监测器，彻底替代心跳续命），退出时恢复 */
  pauseWatchdog?(taskId: string, reason?: string): void
  resumeWatchdog?(taskId: string, reason?: string, runId?: string): void
  /** 可选 Claude 宿主进程注册表（sessions/<pid>.json）探针（供宿主接线或测试注入；缺省仅消费适配器请求） */
  claudeProcessProbe?: (ctx: {
    taskId: string
    runId: string
    providerSessionId?: string
    workdir?: string
    signal?: AbortSignal
  }) => Promise<ClaudeHostProcessObservation | null>
  /** 时钟注入（缺省 Date.now）；changeThrottleMs 覆盖 'changed' 相节流窗（缺省 5s） */
  now?: () => number
  changeThrottleMs?: number
}

/** 内存活跃表条目：(taskId, runId, providerTaskId) 隔离，旧运行不污染新运行 */
interface ActiveBackgroundEntry {
  providerTaskId: string
  kind: BackgroundTaskRecord['kind']
  label: string
  startedAt: number
  lastActivityAt: number
  outputPath?: string
  outputBytes?: number
  outputSignature?: string
  cancellable?: boolean
  status?: string
  toolCallId?: string
  providerSessionId?: string
  providerInstanceId?: string
  /** 首次登记所属回合 ID：后续 updated/terminal 仅在回合未切换时附带该 turnId，防 ZCode send() 切回合后错贴新回合 ID */
  registeredTurnId?: string
  liveness: MonitorEventLiveness
}

/** 观测信号 → 内存条目（缺省键不带） */
function entryFromObservation(
  observation: Extract<BackendMonitorSignal, { type: 'background-task' }>['observation'],
  registeredTurnId?: string
): ActiveBackgroundEntry {
  return {
    providerTaskId: observation.providerTaskId,
    kind: observation.kind,
    label: observation.label,
    startedAt: observation.startedAt,
    lastActivityAt: observation.lastActivityAt,
    ...(observation.outputPath ? { outputPath: observation.outputPath } : {}),
    ...(observation.outputBytes !== undefined ? { outputBytes: observation.outputBytes } : {}),
    ...(observation.outputSignature !== undefined ? { outputSignature: observation.outputSignature } : {}),
    ...(observation.cancellable !== undefined ? { cancellable: observation.cancellable } : {}),
    ...(observation.status ? { status: observation.status } : {}),
    ...(observation.toolCallId ? { toolCallId: observation.toolCallId } : {}),
    ...(observation.providerSessionId ? { providerSessionId: observation.providerSessionId } : {}),
    ...(observation.providerInstanceId ? { providerInstanceId: observation.providerInstanceId } : {}),
    ...(registeredTurnId ? { registeredTurnId } : {}),
    liveness: 'alive'
  }
}

/** 内存条目 → 等待快照条目（复用共享投影的缺省键口径） */
function entryAsRecord(entry: ActiveBackgroundEntry): BackgroundTaskRecord {
  return {
    taskId: entry.providerTaskId,
    label: entry.label,
    kind: entry.kind,
    startedAt: entry.startedAt,
    lastActivityAt: entry.lastActivityAt,
    outputBytes: entry.outputBytes,
    outputSignature: entry.outputSignature,
    cancellable: entry.cancellable,
    outputPath: entry.outputPath,
    liveness: entry.liveness
  }
}

const LEDGER_TERMINAL_STATUSES = new Set<string>(['completed', 'failed', 'cancelled', 'timed_out', 'lost'])

/** 观测终态 → 台账终态：仅当有明确终态状态或明确 outcome（succeeded/failed/lost）才返回；无确证绝不捏造 completed */
function mapConfirmedTerminalInput(
  status: string | undefined,
  outcome: MonitorEventTargetOutcome | undefined
): { status: Exclude<BackgroundRecordStatus, 'running' | 'orphaned'>; outcome: MonitorEventTargetOutcome } | undefined {
  const raw = status?.trim().toLowerCase()
  const hasExplicitStatus = Boolean(raw && LEDGER_TERMINAL_STATUSES.has(raw))
  const hasConfirmedOutcome = outcome === 'succeeded' || outcome === 'failed' || outcome === 'lost'
  if (!hasExplicitStatus && !hasConfirmedOutcome) return undefined
  const ledgerStatus = hasExplicitStatus
    ? raw as Exclude<BackgroundRecordStatus, 'running' | 'orphaned'>
    : outcome === 'lost' ? 'lost' : outcome === 'failed' ? 'failed' : 'completed'
  const ledgerOutcome: MonitorEventTargetOutcome = hasConfirmedOutcome
    ? outcome
    : raw === 'lost' ? 'lost' : raw === 'completed' ? 'succeeded' : 'failed'
  return { status: ledgerStatus, outcome: ledgerOutcome }
}

export class BackgroundTaskObserver {
  private readonly ports: BackgroundObserverPorts
  private readonly nowFn: () => number
  private readonly throttle: MonitorEventThrottle
  /** taskId → runId → providerTaskId → 条目 */
  private readonly active = new Map<string, Map<string, Map<string, ActiveBackgroundEntry>>>()
  /** taskId → 当前处于 post-turn 回调等待的 runId */
  private readonly postTurn = new Map<string, { runId: string; attempt?: number }>()
  /** monitorId → 过渡序号（eventId 幂等源；仅在 clearRun/clearAll 清空，同 run 内单调不回退防 eventId 冲突） */
  private readonly transitionSeqs = new Map<string, number>()
  /** 本 run 内已持久化 started 相事件的 monitorId 集合（重复 registered 不重复发 started） */
  private readonly startedMonitors = new Set<string>()
  /** M4：每个 (taskId, runId) 当前在途的 post-turn 等待监测句柄（按 attempt 精准标识身份，防同步重入新等待被旧句柄误删） */
  private readonly activeWaits = new Map<string, { runId: string; attempt: number; authoritative: boolean; controller: BackgroundWaitController; progress: MonitorEventProgress; superseded?: boolean }>()
  /** M6：权威 background-task 监测器刚因在途降级触发 onReleased 接手退场的任务记录（供 ExecutionKernel 零猜测核验交接身份） */
  private readonly recentDowngradedWaits = new Map<string, { runId: string; attempt: number }>()
  /** 每次进入 post-turn 等待递增 attempt，防同 run 内多轮回调等待在 MonitorManager 撞车（§5.5） */
  private waitAttemptSeq = 0

  constructor(ports: BackgroundObserverPorts) {
    this.ports = ports
    this.nowFn = ports.now ?? Date.now
    this.throttle = new MonitorEventThrottle({ throttleMs: ports.changeThrottleMs, now: this.nowFn })
  }

  // ---------------------------------------------------------------- 内部投影

  private monitorIdOf(runId: string, providerTaskId: string): string {
    return `bg:${runId}:${providerTaskId}`
  }

  private nextTransition(monitorId: string): number {
    const next = (this.transitionSeqs.get(monitorId) ?? 0) + 1
    this.transitionSeqs.set(monitorId, next)
    return next
  }

  private backendOf(taskId: string): string {
    return this.ports.taskOf(taskId)?.backend?.trim() ?? ''
  }

  private recordIdOf(taskId: string, runId: string, providerTaskId: string): string {
    const backend = this.backendOf(taskId)
    return backend ? backgroundRecordKey(backend, taskId, runId, providerTaskId) : ''
  }

  private runTable(taskId: string, runId: string): Map<string, ActiveBackgroundEntry> {
    let byTask = this.active.get(taskId)
    if (!byTask) {
      byTask = new Map()
      this.active.set(taskId, byTask)
    }
    let byRun = byTask.get(runId)
    if (!byRun) {
      byRun = new Map()
      byTask.set(runId, byRun)
    }
    return byRun
  }

  /** 当前 run 活跃表 → in-turn 相等待投影（空表 → undefined；canCompleteNow 强制 false：回合内不可跳过） */
  private projectInTurnWait(taskId: string, runId: string): TaskBackgroundWait | undefined {
    const table = this.active.get(taskId)?.get(runId)
    if (!table || table.size === 0) return undefined
    let since = Number.POSITIVE_INFINITY
    for (const entry of table.values()) if (entry.startedAt < since) since = entry.startedAt
    return buildBackgroundWaitSnapshot({
      since: Number.isFinite(since) ? since : this.nowFn(),
      canCompleteNow: false,
      phase: 'in-turn',
      tasks: [...table.values()].map(entryAsRecord)
    }) ?? undefined
  }

  /** 条件写入 Task.backgroundWait（内容无变化不写不推；写路径核对运行归属） */
  private writeBackgroundWait(taskId: string, claim: RunClaim | undefined, next: TaskBackgroundWait | undefined): void {
    const task = this.ports.taskOf(taskId)
    if (!task) return
    if (JSON.stringify(task.backgroundWait ?? null) === JSON.stringify(next ?? null)) return
    try {
      if (this.ports.updateIf(taskId, claim ? runCondition(claim) : {}, { backgroundWait: next })) {
        this.ports.pushTask(taskId)
      }
    } catch {}
  }

  /** 发持久 kind:'monitor' 事件（经独立宿主写入口；异常吞掉，绝不打断适配器事件流） */
  private emitMonitor(taskId: string, claim: RunClaim | undefined, input: MonitorEventProjectionInput): void {
    try {
      this.ports.emitHostMonitorEvent(taskId, buildMonitorTaskEvent(input), claim ? runIdentity(claim) : undefined)
    } catch {}
  }

  /** post-turn 期间登记/补全：往现有快照合并 outputPath/liveness（新任务追加条目），不改 canCompleteNow 与 phase */
  private mergeIntoPostTurnWait(taskId: string, claim: RunClaim, entry: ActiveBackgroundEntry): void {
    const wait = this.ports.taskOf(taskId)?.backgroundWait
    if (!wait) return
    const item = buildBackgroundWaitSnapshot({
      since: entry.startedAt,
      canCompleteNow: wait.canCompleteNow,
      tasks: [entryAsRecord(entry)]
    })?.tasks[0]
    if (!item) return
    const items = [...wait.tasks]
    const index = items.findIndex((existing) => existing.taskId === entry.providerTaskId)
    if (index >= 0) {
      const existing = items[index]
      items[index] = {
        ...existing,
        label: item.label || existing.label,
        lastActivityAt: Math.max(existing.lastActivityAt, item.lastActivityAt),
        ...(item.outputBytes !== undefined ? { outputBytes: item.outputBytes } : {}),
        ...(item.outputPath ? { outputPath: item.outputPath } : {}),
        ...(item.liveness ? { liveness: item.liveness } : {})
      }
    } else {
      items.push(item)
    }
    this.writeBackgroundWait(taskId, claim, {
      ...wait,
      tasks: items,
      lastActivityAt: Math.max(wait.lastActivityAt, item.lastActivityAt)
    })
  }

  // ---------------------------------------------------------------- 信号入口

  /** 适配器结构化监测信号入口：严格按 (taskId, claim.runId) 隔离，旧运行/未知运行直接丢弃 */
  onMonitorSignal(taskId: string, signal: BackendMonitorSignal, claim: RunClaim, stamp: BackendTurnStamp): void {
    if (signal.type !== 'background-task') return
    if (!this.ports.isCurrentRun(claim)) return
    const { observation } = signal
    if (!observation.providerTaskId) return
    const runId = claim.runId
    const table = this.runTable(taskId, runId)
    const monitorId = this.monitorIdOf(runId, observation.providerTaskId)
    const backend = this.backendOf(taskId)
    const recordId = backend ? backgroundRecordKey(backend, taskId, runId, observation.providerTaskId) : ''
    const postTurnRun = this.postTurn.get(taskId)?.runId
    const ts = this.nowFn()

    if (observation.event === 'registered') {
      const existingInMemory = table.get(observation.providerTaskId)
      if (existingInMemory) {
        // 重复 registered 视为幂等更新：绝不重复生成新的 started 事件与 eventId
        this.applyUpdatedObservation(taskId, claim, stamp, runId, table, monitorId, recordId, postTurnRun, ts, observation, existingInMemory)
        return
      }
      const entry = entryFromObservation(observation, stamp.id)
      table.set(observation.providerTaskId, entry)
      let ledgerCreated = true
      try {
        if (backend && this.ports.backgroundStore) {
          const registered = this.ports.backgroundStore.register({
            backend,
            taskId,
            runId,
            turnId: stamp.id,
            executionOwner: claim.owner,
            providerTaskId: observation.providerTaskId,
            providerSessionId: observation.providerSessionId,
            providerInstanceId: observation.providerInstanceId,
            toolCallId: observation.toolCallId,
            kind: observation.kind,
            label: observation.label,
            outputPath: observation.outputPath,
            lastOutputBytes: observation.outputBytes,
            startedAt: observation.startedAt > 0 ? observation.startedAt : undefined,
            lastEvidenceAt: observation.lastActivityAt > 0 ? observation.lastActivityAt : undefined,
            lastProgressAt: observation.lastActivityAt > 0 ? observation.lastActivityAt : undefined,
            liveness: 'alive'
          })
          ledgerCreated = registered.created
        }
      } catch {}
      // 登记即观察（I10）：仅首次登记持久 started 相事件，并锚定节流基线；重复登记跳过 started
      if (!this.startedMonitors.has(monitorId) && ledgerCreated) {
        this.startedMonitors.add(monitorId)
        const startedFileClue = observation.outputPath
          ? {
              outputPath: observation.outputPath,
              exists: true,
              ...(observation.outputBytes !== undefined ? { bytes: observation.outputBytes } : {})
            }
          : undefined
        const startedInput: MonitorEventProjectionInput = {
          monitorId,
          phase: 'started',
          text: `后台任务已登记：${observation.label}`,
          ts,
          liveness: 'alive',
          progress: 'advancing',
          evidenceKind: 'target-status',
          elapsedMs: 0,
          runId,
          turnId: stamp.id,
          targetId: observation.providerTaskId,
          targetLabel: observation.label,
          targetKind: observation.kind,
          transitionSeq: this.nextTransition(monitorId),
          ...(startedFileClue ? { fileClue: startedFileClue } : {})
        }
        const startedEvent = buildMonitorTaskEvent(startedInput)
        this.throttle.shouldPersist(monitorId, startedEvent.data as import('../../shared/types').MonitorEventData, ts)
        try {
          this.ports.emitHostMonitorEvent(taskId, startedEvent, runIdentity(claim))
        } catch {}
      }
      if (postTurnRun === runId) this.mergeIntoPostTurnWait(taskId, claim, entry)
      else this.writeBackgroundWait(taskId, claim, this.projectInTurnWait(taskId, runId))
      return
    }

    if (observation.event === 'updated') {
      const previous = table.get(observation.providerTaskId)
      this.applyUpdatedObservation(taskId, claim, stamp, runId, table, monitorId, recordId, postTurnRun, ts, observation, previous)
      return
    }

    // terminal：真实终态信号（仅适配器确认的终态走到这里；finish() 清台账绝不经过本路径）
    const previous = table.get(observation.providerTaskId)
    table.delete(observation.providerTaskId)
    const confirmedTerminal = mapConfirmedTerminalInput(observation.status, observation.outcome)
    let terminalRecord: PersistedBackgroundTaskRecord | undefined
    try {
      if (recordId && this.ports.backgroundStore && confirmedTerminal) {
        terminalRecord = this.ports.backgroundStore.markTerminal(recordId, confirmedTerminal)
      }
    } catch {}
    // 重复终态（内存与台账都已终态）：不再重复发 monitor 事件
    if (!previous && !terminalRecord) return
    const startedAt = previous?.startedAt ?? observation.startedAt
    const effectiveOutcome = confirmedTerminal?.outcome
    // §11.4：lost / unknown 严禁判成 dead；仅 confirmed failed 才投影 dead
    const terminalLiveness: MonitorEventLiveness = effectiveOutcome === 'succeeded'
      ? 'alive'
      : effectiveOutcome === 'failed'
        ? 'dead'
        : 'unknown'
    // 仅当本次终态与首次登记属同一回合时才附带 turnId；跨回合迟到终态不伪造新回合身份
    const attributedTurnId = previous?.registeredTurnId && previous.registeredTurnId === stamp.id
      ? stamp.id
      : undefined
    this.emitMonitor(taskId, claim, {
      monitorId,
      phase: 'ended',
      text: effectiveOutcome === 'succeeded'
        ? `后台任务已完成：${observation.label}`
        : effectiveOutcome === 'lost'
          ? `后台任务失联（存活未知）：${observation.label}`
          : effectiveOutcome === 'failed'
            ? `后台任务失败：${observation.label}`
            : `后台任务等待已解除（结果未确认）：${observation.label}`,
      ts,
      liveness: terminalLiveness,
      progress: 'quiet',
      evidenceKind: confirmedTerminal ? 'exit' : 'target-status',
      elapsedMs: Math.max(0, ts - startedAt),
      runId,
      ...(attributedTurnId ? { turnId: attributedTurnId } : {}),
      targetId: observation.providerTaskId,
      targetLabel: observation.label,
      targetKind: observation.kind,
      exit: confirmedTerminal ? 'settled' : 'woken',
      reasonCode: effectiveOutcome === 'lost'
        ? 'target-lost'
        : confirmedTerminal
          ? 'all-terminal'
          : 'disposed',
      endedBy: confirmedTerminal ? 'target' : 'caller',
      targetOutcome: effectiveOutcome ?? 'unknown',
      transitionSeq: this.nextTransition(monitorId)
    })
    this.throttle.forget(monitorId)
    // 注意：此处绝不删除 transitionSeqs(monitorId)，防同 run 同 ID 重现时 eventId 回退撞车
    if (postTurnRun !== runId) {
      const tableNow = this.active.get(taskId)?.get(runId)
      this.writeBackgroundWait(taskId, claim, tableNow && tableNow.size > 0 ? this.projectInTurnWait(taskId, runId) : undefined)
    }
  }

  private applyUpdatedObservation(
    taskId: string,
    claim: RunClaim,
    stamp: BackendTurnStamp,
    runId: string,
    table: Map<string, ActiveBackgroundEntry>,
    monitorId: string,
    recordId: string,
    postTurnRun: string | undefined,
    ts: number,
    observation: Extract<BackendMonitorSignal, { type: 'background-task' }>['observation'],
    previous: ActiveBackgroundEntry | undefined
  ): void {
    const visibleChanged = !previous
      || (observation.outputBytes !== undefined && observation.outputBytes !== previous.outputBytes)
      || (!!observation.outputPath && observation.outputPath !== previous.outputPath)
      || (!!observation.outputSignature && observation.outputSignature !== previous.outputSignature)
      || observation.label !== previous.label
      || (!!observation.status && observation.status !== previous.status)
    const entry: ActiveBackgroundEntry = {
      ...(previous ?? entryFromObservation(observation, stamp.id)),
      label: observation.label || previous?.label || observation.providerTaskId,
      lastActivityAt: Math.max(previous?.lastActivityAt ?? 0, observation.lastActivityAt),
      ...(observation.outputPath ? { outputPath: observation.outputPath } : {}),
      ...(observation.outputBytes !== undefined ? { outputBytes: observation.outputBytes } : {}),
      ...(observation.outputSignature !== undefined ? { outputSignature: observation.outputSignature } : {}),
      ...(observation.cancellable !== undefined ? { cancellable: observation.cancellable } : {}),
      ...(observation.status ? { status: observation.status } : {}),
      ...(observation.providerSessionId ? { providerSessionId: observation.providerSessionId } : {}),
      ...(observation.providerInstanceId
        ? { providerInstanceId: observation.providerInstanceId }
        : previous?.providerInstanceId
          ? { providerInstanceId: previous.providerInstanceId }
          : {}),
      liveness: 'alive'
    }
    table.set(observation.providerTaskId, entry)
    try {
      if (recordId && this.ports.backgroundStore) {
        this.ports.backgroundStore.recordProgress(recordId, {
          ...(entry.label ? { label: entry.label } : {}),
          lastEvidenceAt: observation.lastActivityAt > 0 ? observation.lastActivityAt : undefined,
          lastProgressAt: observation.lastActivityAt > 0 ? observation.lastActivityAt : undefined,
          lastOutputBytes: observation.outputBytes,
          outputPath: observation.outputPath,
          liveness: 'alive'
        })
      }
    } catch {}
    // 仅真实状态/阶段变化经节流落盘；高频心跳（仅 elapsedMs 增长）被 MonitorEventThrottle 拦下
    const elapsedMs = Math.max(0, ts - entry.startedAt)
    const attributedTurnId = entry.registeredTurnId && entry.registeredTurnId === stamp.id ? stamp.id : undefined
    this.emitChangedThroughThrottle(taskId, claim, attributedTurnId, monitorId, entry, elapsedMs, ts)
    if (visibleChanged) {
      if (postTurnRun === runId) this.mergeIntoPostTurnWait(taskId, claim, entry)
      else this.writeBackgroundWait(taskId, claim, this.projectInTurnWait(taskId, runId))
    }
  }

  /**
   * 'changed' 相事件的持久化节流门：先经 MonitorEventThrottle 裁决（存活轴变化去重立即放行、
   * 真实变化按节流窗放行、高频心跳拦下），通过后才发 phase:'changed' 的 monitor 事件。
   */
  private emitChangedThroughThrottle(
    taskId: string,
    claim: RunClaim,
    turnId: string | undefined,
    monitorId: string,
    entry: ActiveBackgroundEntry,
    elapsedMs: number,
    ts: number
  ): void {
    const fileClue = entry.outputPath
      ? { outputPath: entry.outputPath, exists: true, ...(entry.outputBytes !== undefined ? { bytes: entry.outputBytes } : {}) }
      : undefined
    const persisted = this.throttle.shouldPersist(monitorId, {
      schema: 1,
      monitorId,
      monitorKind: 'background-task',
      phase: 'changed',
      target: {
        type: 'background-task',
        id: entry.providerTaskId,
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.kind ? { kind: entry.kind } : {})
      },
      liveness: entry.liveness,
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs,
      ...(fileClue ? { fileClue } : {})
    }, ts)
    if (!persisted) return
    this.emitMonitor(taskId, claim, {
      monitorId,
      phase: 'changed',
      text: entry.label ? `后台任务有新进展：${entry.label}` : '后台任务有新进展',
      ts,
      liveness: entry.liveness,
      progress: 'advancing',
      evidenceKind: 'target-status',
      elapsedMs,
      runId: claim.runId,
      ...(turnId ? { turnId } : {}),
      targetId: entry.providerTaskId,
      targetLabel: entry.label,
      targetKind: entry.kind,
      transitionSeq: this.nextTransition(monitorId),
      ...(fileClue ? { fileClue } : {})
    })
  }

  // ---------------------------------------------------------------- 适配器等待快照

  /** 适配器 onBackgroundWait 快照入口：post-turn 标记 + 合并 outputPath/liveness + phase 投影收口 */
  onAdapterBackgroundWait(taskId: string, wait: TaskBackgroundWait | null, claim: RunClaim, _stamp: BackendTurnStamp): void {
    if (!this.ports.isCurrentRun(claim)) return
    const runId = claim.runId
    if (wait && wait.tasks.length > 0) {
      const existingPost = this.postTurn.get(taskId)
      this.postTurn.set(taskId, { runId, ...(existingPost?.runId === runId && existingPost.attempt !== undefined ? { attempt: existingPost.attempt } : {}) })
      this.ports.pauseWatchdog?.(taskId, 'bg-wait')
      const backend = this.backendOf(taskId)
      const items = wait.tasks.map((item) => {
        const entry = this.active.get(taskId)?.get(runId)?.get(item.taskId)
        let outputPath = entry?.outputPath
        let liveness = entry?.liveness
        if ((!outputPath || !liveness) && backend && this.ports.backgroundStore) {
          try {
            const record = this.ports.backgroundStore.findByProviderTask(backend, taskId, runId, item.taskId)
            if (record) {
              outputPath = outputPath ?? record.outputPath
              liveness = liveness ?? record.liveness
            }
          } catch {}
        }
        return {
          ...item,
          ...(outputPath ? { outputPath } : {}),
          ...(liveness ? { liveness } : {})
        }
      })
      const activeWait = this.activeWaits.get(taskId)
      const waitProgress = activeWait && activeWait.runId === runId ? activeWait.progress : undefined
      this.writeBackgroundWait(taskId, claim, { ...wait, tasks: items, phase: 'post-turn', ...(waitProgress ? { progress: waitProgress } : {}) })
      return
    }
    // wait === null：退出 post-turn；仅当该 run 已无在途等待监测句柄时恢复 'bg-wait' 暂停，
    // 防止旧等待 attempt 迟到 null 提前解冻同 run 下新开启的后台等待；同 runId 下仍有活跃内存任务则回切 in-turn 投影
    const liveWait = this.activeWaits.get(taskId)
    if (this.postTurn.get(taskId)?.runId === runId && (!liveWait || liveWait.runId !== runId)) {
      this.postTurn.delete(taskId)
      this.ports.resumeWatchdog?.(taskId, 'bg-wait', runId)
    }
    const remaining = this.active.get(taskId)?.get(runId)
    this.writeBackgroundWait(taskId, claim, remaining && remaining.size > 0 ? this.projectInTurnWait(taskId, runId) : undefined)
  }

  /**
   * M4 后台等待唯一裁决入口：适配器进入 post-turn 等待时申请挂载宿主 MonitorManager('background-task')。
   * - 旧运行或归属已失效：直接返回 undefined（不武装任何定时器）；
   * - 静默期仅通过 onStateProjected 推进 quiet/stalled 与 liveness（零取消、零收尾，I06）；
   * - 总上限到期先经 onBeforeCapped 落盘结构化 kind:'monitor' 结束事件（exit:'capped', targetOutcome:'running'|'unknown'），
   *   再交适配器以 ok:false 收尾，绝不伪造成功或修改台账为 completed/dead（I07）。
   */
  onBackgroundWaitStart(
    taskId: string,
    request: BackgroundWaitMonitorRequest,
    claim: RunClaim,
    stamp: BackendTurnStamp
  ): BackgroundWaitController | undefined {
    if (!this.ports.isCurrentRun(claim)) return undefined
    const runId = claim.runId
    // 同一任务重新进入 post-turn 等待前，释放可能残留的旧等待监测句柄（保证同一时刻只有一个裁决者）
    const previousWait = this.activeWaits.get(taskId)
    if (previousWait) {
      previousWait.superseded = true
      this.activeWaits.delete(taskId)
      try { previousWait.controller.finish('released', 'superseded') } catch {}
    }

    const attempt = ++this.waitAttemptSeq
    const authoritative = !this.ports.monitorManager || this.ports.monitorManager.modeFor('background-task') === 'enforce'
    this.recentDowngradedWaits.delete(taskId)
    this.postTurn.set(taskId, { runId, attempt })
    this.ports.pauseWatchdog?.(taskId, 'bg-wait')
    const targetList = () => {
      const fromRequest = request.tasks()
      if (fromRequest.length > 0) return fromRequest
      const mem = this.active.get(taskId)?.get(runId)
      if (!mem) return []
      return [...mem.values()].map((entry) => ({
        taskId: entry.providerTaskId,
        label: entry.label,
        kind: entry.kind,
        startedAt: entry.startedAt,
        lastActivityAt: entry.lastActivityAt,
        outputPath: entry.outputPath,
        outputBytes: entry.outputBytes,
        outputSignature: entry.outputSignature
      }))
    }

    const resolveAttributedTurnId = (providerTaskId: string): string | undefined => {
      const mem = this.active.get(taskId)?.get(runId)?.get(providerTaskId)
      if (!mem) return stamp.id
      return mem.registeredTurnId && mem.registeredTurnId === stamp.id ? stamp.id : undefined
    }

    const handleWaitStateUpdate = (update: BackgroundWaitStateUpdate) => {
      if (!this.ports.isCurrentRun(claim)) return
      const current = this.activeWaits.get(taskId)
      if (current && current.attempt === attempt) current.progress = update.progress
      const ts = this.nowFn()
      const table = this.active.get(taskId)?.get(runId)
      const tasks = targetList()
      for (const item of tasks) {
        const taskLiveness: MonitorEventLiveness = update.taskLiveness[item.taskId] ?? update.liveness
        const mem = table?.get(item.taskId)
        if (mem) mem.liveness = taskLiveness
        const recordId = this.recordIdOf(taskId, runId, item.taskId)
        try {
          if (recordId && this.ports.backgroundStore) {
            this.ports.backgroundStore.recordProgress(recordId, { liveness: taskLiveness })
          }
        } catch {}
        const monitorId = this.monitorIdOf(runId, item.taskId)
        const fileClue = (mem?.outputPath ?? item.outputPath)
          ? {
              outputPath: (mem?.outputPath ?? item.outputPath)!,
              exists: true,
              ...((mem?.outputBytes ?? item.outputBytes) !== undefined ? { bytes: mem?.outputBytes ?? item.outputBytes } : {})
            }
          : undefined
        const shouldPersist = this.throttle.shouldPersist(monitorId, {
          schema: 1,
          monitorId,
          monitorKind: 'background-task',
          phase: 'changed',
          target: {
            type: 'background-task',
            id: item.taskId,
            ...(item.label ? { label: item.label } : {}),
            ...(item.kind ? { kind: item.kind } : {})
          },
          liveness: taskLiveness,
          progress: update.progress,
          evidenceKind: update.evidenceKind,
          elapsedMs: update.elapsedMs,
          ...(fileClue ? { fileClue } : {})
        }, ts)
        if (!shouldPersist) continue
        const label = mem?.label ?? item.label
        const text = update.progress === 'stalled'
          ? `后台任务持续无新输出（停滞提醒，未自动取消）：${label}`
          : update.progress === 'quiet'
            ? `后台任务静默运行中（未自动取消）：${label}`
            : taskLiveness === 'unknown'
              ? `后台任务进程证据不足（存活未知，未自动取消）：${label}`
              : update.evidenceKind === 'target-query'
                ? `后台任务宿主进程已关联（存活已核验，未自动取消）：${label}`
                : `后台任务恢复进展：${label}`
        const turnId = resolveAttributedTurnId(item.taskId)
        this.emitMonitor(taskId, claim, {
          monitorId,
          phase: 'changed',
          text,
          ts,
          liveness: taskLiveness,
          progress: update.progress,
          evidenceKind: update.evidenceKind,
          elapsedMs: Math.max(0, ts - (mem?.startedAt ?? item.startedAt)),
          runId,
          ...(turnId ? { turnId } : {}),
          targetId: item.taskId,
          targetLabel: label,
          targetKind: mem?.kind ?? item.kind,
          transitionSeq: this.nextTransition(monitorId),
          ...(fileClue ? { fileClue } : {})
        })
      }
      // 同步刷新 Task.backgroundWait（progress + 按任务隔离的 liveness），让等待横幅实时可见静默/停滞态
      const wait = this.ports.taskOf(taskId)?.backgroundWait
      if (wait && wait.phase === 'post-turn') {
        const nextTasks = wait.tasks.map((existing) => {
          const nextLiveness = update.taskLiveness[existing.taskId] ?? existing.liveness
          return nextLiveness ? { ...existing, liveness: nextLiveness } : existing
        })
        this.writeBackgroundWait(taskId, claim, {
          ...wait,
          progress: update.progress,
          tasks: nextTasks
        })
      }
    }

    let waitReleased = false
    let removedSelf = false
    let waitEntry: { runId: string; attempt: number; authoritative: boolean; controller: BackgroundWaitController; progress: MonitorEventProgress; superseded?: boolean } | undefined
    /** 仅删除属于本次 attempt 自身登记的 activeWait，绝不在同步重入开启同 runId 新等待后误删新句柄 */
    const deleteOwnWait = (): boolean => {
      const current = this.activeWaits.get(taskId)
      if (current && current.attempt === attempt) {
        this.activeWaits.delete(taskId)
        removedSelf = true
        return true
      }
      return false
    }
    /** 仅在仍属本次 attempt 时对称解除 'bg-wait' 暂停（正常排水交权 finish('settled') 与被新等待取代 'superseded' 不提前解冻） */
    const releaseOwnPostTurnPause = () => {
      const cur = this.postTurn.get(taskId)
      if (cur && cur.runId === runId && (cur.attempt === undefined || cur.attempt === attempt)) {
        this.postTurn.delete(taskId)
        this.ports.resumeWatchdog?.(taskId, 'bg-wait', runId)
      }
    }
    const handleBeforeCapped = (decision: BackgroundWaitCappedDecision) => {
      waitReleased = true
      deleteOwnWait()
      releaseOwnPostTurnPause()
      const ts = this.nowFn()
      const table = this.active.get(taskId)?.get(runId)
      const tasks = targetList()
      if (tasks.length === 0) {
        // 兜底等待级 capped 结束事件：即使目标列表恰好已空，也不允许总上限裁决静默漏写结构化 kind:'monitor' 结束事件
        const waitMonitorId = this.monitorIdOf(runId, 'bg-wait')
        this.emitMonitor(taskId, claim, {
          monitorId: waitMonitorId,
          phase: 'ended',
          text: decision.targetOutcome === 'running'
            ? '等待后台任务达到总上限，任务仍在运行、被预算截断（未取消）'
            : '等待后台任务达到总上限，结果尚未确认（未取消）',
          ts,
          liveness: decision.liveness,
          progress: decision.progress,
          evidenceKind: decision.evidenceKind,
          elapsedMs: decision.elapsedMs,
          runId,
          turnId: stamp.id,
          targetId: 'bg-wait',
          targetLabel: '后台任务等待',
          exit: 'capped',
          reasonCode: 'total-cap',
          endedBy: 'manager',
          targetOutcome: decision.targetOutcome,
          transitionSeq: this.nextTransition(waitMonitorId)
        })
        this.throttle.forget(waitMonitorId)
        return
      }
      for (const item of tasks) {
        const mem = table?.get(item.taskId)
        const monitorId = this.monitorIdOf(runId, item.taskId)
        const taskLiveness: MonitorEventLiveness = decision.taskLiveness[item.taskId] ?? decision.liveness
        const taskOutcome: MonitorEventTargetOutcome = decision.taskOutcomes[item.taskId] ?? 'unknown'
        const label = mem?.label ?? item.label
        const turnId = resolveAttributedTurnId(item.taskId)
        const text = taskOutcome === 'running'
          ? `等待后台任务达到总上限，任务仍在运行、被预算截断（未取消）：${label}`
          : `等待后台任务达到总上限，结果尚未确认（未取消）：${label}`
        // 绝不把台账中未确认任务伪造为 completed/failed/dead（I07/I15），只同步最新已知 liveness
        const recordId = this.recordIdOf(taskId, runId, item.taskId)
        try {
          if (recordId && this.ports.backgroundStore) {
            this.ports.backgroundStore.recordProgress(recordId, { liveness: taskLiveness })
          }
        } catch {}
        this.emitMonitor(taskId, claim, {
          monitorId,
          phase: 'ended',
          text,
          ts,
          liveness: taskLiveness,
          progress: decision.progress,
          evidenceKind: decision.evidenceKind,
          elapsedMs: Math.max(0, ts - (mem?.startedAt ?? item.startedAt)),
          runId,
          ...(turnId ? { turnId } : {}),
          targetId: item.taskId,
          targetLabel: label,
          targetKind: mem?.kind ?? item.kind,
          exit: 'capped',
          reasonCode: 'total-cap',
          endedBy: 'manager',
          targetOutcome: taskOutcome,
          transitionSeq: this.nextTransition(monitorId)
        })
        this.throttle.forget(monitorId)
      }
    }

    const handleManualComplete = () => {
      waitReleased = true
      deleteOwnWait()
      releaseOwnPostTurnPause()
      const ts = this.nowFn()
      const table = this.active.get(taskId)?.get(runId)
      const tasks = targetList()
      for (const item of tasks) {
        const mem = table?.get(item.taskId)
        const monitorId = this.monitorIdOf(runId, item.taskId)
        const label = mem?.label ?? item.label
        const turnId = resolveAttributedTurnId(item.taskId)
        this.emitMonitor(taskId, claim, {
          monitorId,
          phase: 'ended',
          text: `已人工跳过后台任务等待（结果未确认）：${label}`,
          ts,
          liveness: 'unknown',
          progress: 'quiet',
          evidenceKind: 'attributed-message',
          elapsedMs: Math.max(0, ts - (mem?.startedAt ?? item.startedAt)),
          runId,
          ...(turnId ? { turnId } : {}),
          targetId: item.taskId,
          targetLabel: label,
          targetKind: mem?.kind ?? item.kind,
          exit: 'woken',
          reasonCode: 'manual-complete',
          endedBy: 'caller',
          targetOutcome: 'unknown',
          transitionSeq: this.nextTransition(monitorId)
        })
        this.throttle.forget(monitorId)
      }
    }

    // 仅 enforce 模式（或无宿主模式开关的独立测试）向正式事件日志写裁决/阶段跃迁事件；
    // shadow/off 严禁向正式事件日志写入监测器裁决事件（§9）
    const emitFormalDecisions = !this.ports.monitorManager || this.ports.monitorManager.modeFor('background-task') === 'enforce'
    const claudeProbe = this.backendOf(taskId) === 'claude' && !request.queryTask ? this.ports.claudeProcessProbe : undefined
    const effectiveRequest: BackgroundWaitMonitorRequest = claudeProbe
      ? {
          ...request,
          queryTask: async (providerTaskId, signal) => {
            if (!this.ports.isCurrentRun(claim)) return null
            const mem = this.active.get(taskId)?.get(runId)?.get(providerTaskId)
            const task = this.ports.taskOf(taskId)
            const obs = await claudeProbe({
              taskId,
              runId,
              providerSessionId: mem?.providerSessionId ?? task?.sessionId,
              workdir: task?.workdir,
              signal
            }).catch(() => null)
            if (!this.ports.isCurrentRun(claim)) return null
            if (obs && obs.trusted && obs.hostLiveness === 'alive') {
              if (mem && obs.providerInstanceId) mem.providerInstanceId = obs.providerInstanceId
              return { kind: 'output', status: 'started' }
            }
            if (mem) mem.providerInstanceId = undefined
            return { kind: 'output', status: 'unknown' }
          }
        }
      : request
    let wrappedController!: BackgroundWaitController
    const rawController = openBackgroundWaitMonitor(effectiveRequest, {
      manager: this.ports.monitorManager,
      identity: { taskId, runId, turnId: stamp.id },
      targetId: 'bg-wait',
      attempt,
      ownerToken: claim.owner?.token,
      isCallerActive: () => this.ports.isCurrentRun(claim),
      onSettled: () => {
        waitReleased = true
        deleteOwnWait()
      },
      onReleased: () => {
        waitReleased = true
        // 外部降级释放时 background-wait-monitor 先调 onSettled 摘除 activeWaits 再调 onReleased：
        // 用 removedSelf + !waitEntry?.superseded + !activeWaits.has(taskId) 精确识别真实外部降级，绝不漏记，也不被旧 attempt 污染
        const owned = deleteOwnWait() || removedSelf
        if (owned && authoritative && !waitEntry?.superseded && !this.activeWaits.has(taskId)) {
          this.recentDowngradedWaits.set(taskId, { runId, attempt })
        }
        releaseOwnPostTurnPause()
      },
      ...(emitFormalDecisions
        ? {
            onStateProjected: (update) => handleWaitStateUpdate(update),
            onBeforeCapped: (decision) => handleBeforeCapped(decision),
            onManualComplete: () => handleManualComplete()
          }
        : {})
    })

    wrappedController = {
      noteProgress: (fingerprint, evidenceKind, providerTaskId) => rawController.noteProgress(fingerprint, evidenceKind, providerTaskId),
      noteEvidence: (evidenceKind, detail, providerTaskId) => rawController.noteEvidence(evidenceKind, detail, providerTaskId),
      finish: (outcome, releaseReason) => {
        waitReleased = true
        deleteOwnWait()
        // 非 superseded 的显式释放（如 disposed / shutdown / user-stop）或人工跳过须对称解除 'bg-wait' 暂停；
        // finish('settled') 保留给排水宽限交权（由随后 onBackgroundWait(null) 或 onTurnEnd/clearRun 恢复）
        if ((outcome === 'released' && releaseReason !== 'superseded') || outcome === 'manual-complete') {
          releaseOwnPostTurnPause()
        }
        rawController.finish(outcome, releaseReason)
      },
      ...(rawController.remainingTotalMs ? { remainingTotalMs: () => rawController.remainingTotalMs!() } : {}),
      ...(rawController.monotonicNow ? { monotonicNow: () => rawController.monotonicNow!() } : {})
    }
    if (!waitReleased) {
      waitEntry = { runId, attempt, authoritative, controller: wrappedController, progress: 'advancing' }
      this.activeWaits.set(taskId, waitEntry)
    }
    return wrappedController
  }

  /**
   * M6 显式交接探针（按 taskId + runId + 权威 owner 精确核验，零 50ms 墙钟猜测）：
   * - 'active'：本 (taskId, runId) 当前有在途权威 background-task owner 且后台监测仍处于 enforce（仅 turn 单降场景）；
   * - 'downgraded'：本 (taskId, runId) 的权威 background-task owner 刚随双降进入 onReleased 接手优雅退场；
   * - 'none'：无权威后台等待（含 shadow 观察者、历史旧 run 或已正常退出），turn 降级必须由 ExecutionKernel 立即兑现。
   */
  backgroundWaitHandoverState(taskId: string, runId?: string): 'active' | 'downgraded' | 'none' {
    const active = this.activeWaits.get(taskId)
    if (active && active.authoritative && (runId === undefined || active.runId === runId)) {
      const bgStillEnforce = !this.ports.monitorManager || this.ports.monitorManager.modeFor('background-task') === 'enforce'
      return bgStillEnforce ? 'active' : 'downgraded'
    }
    const recent = this.recentDowngradedWaits.get(taskId)
    if (recent && (runId === undefined || recent.runId === runId)) {
      return 'downgraded'
    }
    return 'none'
  }

  // ---------------------------------------------------------------- 清扫与人工处置

  /**
   * 回合终态清扫：清内存观察态与节流态；有非 orphaned 的 backgroundWait 时条件清空并广播。
   * 绝不把台账中未确认的 running 记录伪造为 completed/failed/dead（I15）——那些留给重启对账。
   */
  onTurnEnd(taskId: string, claim: RunClaim): void {
    this.clearRun(taskId, claim.runId)
    const task = this.ports.taskOf(taskId)
    if (task?.backgroundWait && task.backgroundWait.phase !== 'orphaned') {
      this.writeBackgroundWait(taskId, claim, undefined)
    }
  }

  /** 清理内存跟踪态与节流态（runId 缺省清该任务全部 run）；不影响持久台账 */
  clearRun(taskId: string, runId?: string): void {
    const byTask = this.active.get(taskId)
    const forgetTable = (run: string, table: Map<string, ActiveBackgroundEntry>) => {
      for (const providerTaskId of table.keys()) {
        const monitorId = this.monitorIdOf(run, providerTaskId)
        this.throttle.forget(monitorId)
        this.transitionSeqs.delete(monitorId)
        this.startedMonitors.delete(monitorId)
      }
    }
    if (byTask) {
      if (runId === undefined) {
        for (const [run, table] of byTask) forgetTable(run, table)
        this.active.delete(taskId)
      } else {
        const table = byTask.get(runId)
        if (table) forgetTable(runId, table)
        byTask.delete(runId)
        if (byTask.size === 0) this.active.delete(taskId)
      }
    }
    if (runId !== undefined) {
      // 同步清理该 run 下已终态但仍保留单调序号/已启动标记的 monitorId
      const prefix = `bg:${runId}:`
      for (const monitorId of [...this.transitionSeqs.keys()]) {
        if (monitorId.startsWith(prefix)) {
          this.transitionSeqs.delete(monitorId)
          this.startedMonitors.delete(monitorId)
          this.throttle.forget(monitorId)
        }
      }
    }
    const prevPost = this.postTurn.get(taskId)
    if (prevPost && (runId === undefined || prevPost.runId === runId)) {
      this.postTurn.delete(taskId)
      this.ports.resumeWatchdog?.(taskId, 'bg-wait', prevPost.runId)
    }
    const recentDowngraded = this.recentDowngradedWaits.get(taskId)
    if (recentDowngraded && (runId === undefined || recentDowngraded.runId === runId)) {
      this.recentDowngradedWaits.delete(taskId)
    }
    const activeWait = this.activeWaits.get(taskId)
    if (activeWait && (runId === undefined || activeWait.runId === runId)) {
      activeWait.superseded = true
      this.activeWaits.delete(taskId)
      try { activeWait.controller.finish('released', 'disposed') } catch {}
    }
  }

  /** 关机清扫全部内存观察态与节流态；不影响持久台账（未确认 running 留给下次启动对账） */
  clearAll(): void {
    for (const activeWait of [...this.activeWaits.values()]) {
      activeWait.superseded = true
      try { activeWait.controller.finish('released', 'shutdown') } catch {}
    }
    this.activeWaits.clear()
    this.recentDowngradedWaits.clear()
    this.active.clear()
    const postTurnEntries = [...this.postTurn.entries()]
    this.postTurn.clear()
    for (const [taskId, entry] of postTurnEntries) this.ports.resumeWatchdog?.(taskId, 'bg-wait', entry.runId)
    this.transitionSeqs.clear()
    this.startedMonitors.clear()
    this.throttle.clear()
  }

  /**
   * 人工确认并收起重启后的孤儿未知态提示（供 TaskRunner.completeBackgroundWait 在
   * phase === 'orphaned' 时调用）：
   * - 读取/提交失败绝不吞错假成功；
   * - 仅对 CAS 真正提交成功（markNotificationState 返回更新后记录）的孤儿写人工确认事件（liveness/targetOutcome 保持 unknown）；
   * - 发生 CAS 冲突或写盘失败时按最新剩余未处置记录重建 backgroundWait 并返回失败，绝不假收起。
   */
  dismissOrphaned(taskId: string): { ok: boolean; error?: string } {
    const task = this.ports.taskOf(taskId)
    let orphans: PersistedBackgroundTaskRecord[] = []
    if (this.ports.backgroundStore) {
      try {
        orphans = this.ports.backgroundStore.list({ taskId, statuses: ['orphaned'] })
          .filter((record) => record.notificationState !== 'dismissed')
      } catch (error) {
        return { ok: false, error: `读取后台任务台账失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (orphans.length === 0 && task?.backgroundWait?.phase !== 'orphaned') {
      return { ok: false, error: '当前没有待处置的失管后台任务' }
    }
    const ts = this.nowFn()
    let failedCount = 0
    for (const record of orphans) {
      const monitorId = this.monitorIdOf(record.runId, record.providerTaskId)
      let committed: PersistedBackgroundTaskRecord | undefined
      try {
        committed = this.ports.backgroundStore?.markNotificationState(record.backgroundRecordId, 'dismissed', record.revision)
      } catch {
        failedCount++
        continue
      }
      if (!committed) {
        failedCount++
        continue
      }
      this.emitMonitor(taskId, undefined, {
        monitorId,
        phase: 'ended',
        text: `已人工确认失管后台任务并收起提示：${record.label}`,
        ts,
        liveness: 'unknown',
        progress: 'quiet',
        evidenceKind: 'attributed-message',
        elapsedMs: Math.max(0, ts - record.startedAt),
        // 对账事件没有回合身份：execution 仅写 { runId }，绝不捏造 turnId
        ...(record.runId ? { runId: record.runId } : {}),
        targetId: record.providerTaskId,
        targetLabel: record.label,
        targetKind: record.kind,
        exit: 'woken',
        reasonCode: 'manual-complete',
        endedBy: 'caller',
        targetOutcome: 'unknown',
        reconciled: true,
        orphaned: true,
        ...(committed.fileClue ? { fileClue: committed.fileClue } : record.fileClue ? { fileClue: record.fileClue } : {}),
        // 独立幂等 eventId（统一带 monitor: 前缀）：重复点击不产生第二条对账事件
        eventId: `monitor:${monitorId}:manual-dismiss:${record.backgroundRecordId}`
      })
      this.throttle.forget(monitorId)
      this.transitionSeqs.delete(monitorId)
      this.startedMonitors.delete(monitorId)
    }

    if (failedCount > 0) {
      // CAS 冲突或部分写盘失败：按最新剩余未处置记录重建横幅投影，绝不伪造成功清空
      let remainingWait: TaskBackgroundWait | undefined
      if (this.ports.backgroundStore) {
        try {
          const remaining = this.ports.backgroundStore.list({ taskId, statuses: ['orphaned'] })
          remainingWait = buildOrphanedBackgroundWait(remaining)
        } catch {}
      }
      const latest = this.ports.taskOf(taskId)
      if (latest?.backgroundWait?.phase === 'orphaned' && remainingWait) {
        try {
          const expected: TaskExpectation = {
            status: latest.status,
            runId: latest.runId,
            executionOwner: latest.executionOwner
          }
          if (this.ports.updateIf(taskId, expected, { backgroundWait: remainingWait })) this.ports.pushTask(taskId)
        } catch {}
      }
      return { ok: false, error: '后台任务台账已被其他操作更新，部分记录未确认，请重试' }
    }

    // 条件清空：仅当仍为同一观察快照且仍为 orphaned 相（并发启动新运行时绝不误清）
    const latest = this.ports.taskOf(taskId)
    if (latest?.backgroundWait?.phase === 'orphaned') {
      try {
        const expected: TaskExpectation = {
          status: latest.status,
          runId: latest.runId,
          executionOwner: latest.executionOwner
        }
        if (this.ports.updateIf(taskId, expected, { backgroundWait: undefined })) this.ports.pushTask(taskId)
      } catch {}
    }
    return { ok: true }
  }

  /** 该任务当前是否处于 in-turn（且非 post-turn）后台任务观察态（供 completeBackgroundWait 拒绝回合内提前跳过） */
  isInTurnWait(taskId: string): boolean {
    if (this.postTurn.has(taskId)) return false
    const byTask = this.active.get(taskId)
    if (!byTask) return false
    for (const table of byTask.values()) {
      if (table.size > 0) return true
    }
    return false
  }
}

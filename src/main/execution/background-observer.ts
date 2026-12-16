// 后台任务统一观察协调器（M3 可见性，docs/plan/unified-monitor.md §7/§13 M3/§14 I05/I10/I15）。
// 窄端口注入、严禁 import runner.ts：所有宿主能力经 BackgroundObserverPorts 单动作端口进入。
// 职责：消费适配器 BackendMonitorSignal（registered/updated/terminal）与适配器 onBackgroundWait
// 快照，把登记/进展/终态落盘 BackgroundTaskStore 并投影 kind:'monitor' 事件——经
// emitHostMonitorEvent 独立宿主写入口，绝不经 onEvent、不续命看门狗、不触委派嗅探、不计工具（I05）。
// Task.backgroundWait 的三相投影归这里收口：in-turn（回合内登记即观察，I10，不可跳过）/
// post-turn（回合后回调等待，保留适配器 canCompleteNow）/ orphaned（重启对账未知态，I15）。
// 硬红线：绝不伪造终态——clearRun/onTurnEnd 只清内存观察态与节流态，台账中未确认的 running
// 记录保持 running 等重启对账定性；静默/上限/杀进程裁决权仍在各适配器（M3 不交出）。
import type { MonitorEventLiveness, MonitorEventTargetOutcome, Task, TaskBackgroundWait, TaskEvent } from '../../shared/types'
import {
  backgroundRecordKey,
  type BackgroundRecordStatus,
  type BackgroundTaskStore,
  type PersistedBackgroundTaskRecord
} from '../background-task-store'
import { buildBackgroundWaitSnapshot, type BackgroundTaskRecord } from '../backends/background-tasks'
import type { BackendMonitorSignal, BackendTurnStamp } from '../backends/types'
import type { TaskExpectation } from '../store'
import { runCondition, runIdentity, type RunClaim } from './identity'
import { buildMonitorTaskEvent, MonitorEventThrottle, type MonitorEventProjectionInput } from './monitor-events'

/**
 * 观察协调器端口：每个端口都是单个动作，不暴露任何 Map（窄端口注入，非「Context 袋」）。
 * emitHostMonitorEvent 是独立宿主写入口——绝不经过 onEvent、不续命看门狗、不触委派嗅探、不计工具。
 */
export interface BackgroundObserverPorts {
  /** 持久化台账（缺省时只维护内存投影与 Task.backgroundWait，不落盘） */
  backgroundStore?: BackgroundTaskStore
  taskOf(taskId: string): Task | undefined
  isCurrentRun(claim: RunClaim): boolean
  updateIf(taskId: string, expected: TaskExpectation, patch: Partial<Task>): Task | undefined
  emitHostMonitorEvent(taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation): TaskEvent | null
  pushTask(taskId: string): void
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
  liveness: MonitorEventLiveness
}

/** 观测信号 → 内存条目（缺省键不带） */
function entryFromObservation(observation: Extract<BackendMonitorSignal, { type: 'background-task' }>['observation']): ActiveBackgroundEntry {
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

/** 观测终态 → 台账终态：原始 status 命中台账枚举优先，否则按 outcome 兜底 */
function mapTerminalInput(
  status: string | undefined,
  outcome: MonitorEventTargetOutcome | undefined
): { status: Exclude<BackgroundRecordStatus, 'running' | 'orphaned'>; outcome: MonitorEventTargetOutcome } {
  const raw = status?.toLowerCase()
  const ledgerStatus = raw && LEDGER_TERMINAL_STATUSES.has(raw)
    ? raw as Exclude<BackgroundRecordStatus, 'running' | 'orphaned'>
    : outcome === 'lost' ? 'lost' : outcome === 'failed' ? 'failed' : 'completed'
  const ledgerOutcome = outcome ?? (raw === 'lost' ? 'lost' : raw && raw !== 'completed' ? 'failed' : 'unknown')
  return { status: ledgerStatus, outcome: ledgerOutcome }
}

export class BackgroundTaskObserver {
  private readonly ports: BackgroundObserverPorts
  private readonly nowFn: () => number
  private readonly throttle: MonitorEventThrottle
  /** taskId → runId → providerTaskId → 条目 */
  private readonly active = new Map<string, Map<string, Map<string, ActiveBackgroundEntry>>>()
  /** taskId → 当前处于 post-turn 回调等待的 runId */
  private readonly postTurn = new Map<string, string>()
  /** monitorId → 过渡序号（eventId 幂等源） */
  private readonly transitionSeqs = new Map<string, number>()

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
    const postTurnRun = this.postTurn.get(taskId)
    const ts = this.nowFn()

    if (observation.event === 'registered') {
      const entry = entryFromObservation(observation)
      table.set(observation.providerTaskId, entry)
      try {
        if (backend && this.ports.backgroundStore) {
          this.ports.backgroundStore.register({
            backend,
            taskId,
            runId,
            turnId: stamp.id,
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
        }
      } catch {}
      // 登记即观察（I10）：持久 started 相事件
      this.emitMonitor(taskId, claim, {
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
        transitionSeq: this.nextTransition(monitorId)
      })
      if (postTurnRun === runId) this.mergeIntoPostTurnWait(taskId, claim, entry)
      else this.writeBackgroundWait(taskId, claim, this.projectInTurnWait(taskId, runId))
      return
    }

    if (observation.event === 'updated') {
      const previous = table.get(observation.providerTaskId)
      const visibleChanged = !previous
        || (observation.outputBytes !== undefined && observation.outputBytes !== previous.outputBytes)
        || (!!observation.outputPath && observation.outputPath !== previous.outputPath)
        || (!!observation.outputSignature && observation.outputSignature !== previous.outputSignature)
        || observation.label !== previous.label
        || (!!observation.status && observation.status !== previous.status)
      const entry: ActiveBackgroundEntry = {
        ...(previous ?? entryFromObservation(observation)),
        label: observation.label || previous?.label || observation.providerTaskId,
        lastActivityAt: Math.max(previous?.lastActivityAt ?? 0, observation.lastActivityAt),
        ...(observation.outputPath ? { outputPath: observation.outputPath } : {}),
        ...(observation.outputBytes !== undefined ? { outputBytes: observation.outputBytes } : {}),
        ...(observation.outputSignature !== undefined ? { outputSignature: observation.outputSignature } : {}),
        ...(observation.cancellable !== undefined ? { cancellable: observation.cancellable } : {}),
        ...(observation.status ? { status: observation.status } : {}),
        ...(observation.providerSessionId ? { providerSessionId: observation.providerSessionId } : {}),
        liveness: 'alive'
      }
      table.set(observation.providerTaskId, entry)
      try {
        if (recordId && this.ports.backgroundStore) {
          this.ports.backgroundStore.recordProgress(recordId, {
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
      this.emitChangedThroughThrottle(taskId, claim, monitorId, entry, elapsedMs, ts)
      if (postTurnRun !== runId && visibleChanged) {
        this.writeBackgroundWait(taskId, claim, this.projectInTurnWait(taskId, runId))
      }
      return
    }

    // terminal：真实终态信号（仅适配器确认的终态走到这里；finish() 清台账绝不经过本路径）
    const previous = table.get(observation.providerTaskId)
    table.delete(observation.providerTaskId)
    const outcome = observation.outcome
    let terminalRecord: PersistedBackgroundTaskRecord | undefined
    try {
      if (recordId && this.ports.backgroundStore && (outcome || observation.status)) {
        const mapped = mapTerminalInput(observation.status, outcome)
        terminalRecord = this.ports.backgroundStore.markTerminal(recordId, mapped)
      }
    } catch {}
    // 重复终态（内存与台账都已终态）：不再重复发 monitor 事件
    if (!previous && !terminalRecord) return
    const startedAt = previous?.startedAt ?? observation.startedAt
    this.emitMonitor(taskId, claim, {
      monitorId,
      phase: 'ended',
      text: outcome === 'succeeded'
        ? `后台任务已完成：${observation.label}`
        : outcome === 'lost'
          ? `后台任务失去跟踪：${observation.label}`
          : outcome === 'failed'
            ? `后台任务失败：${observation.label}`
            : `后台任务已结束（结果未确认）：${observation.label}`,
      ts,
      liveness: outcome === 'succeeded' ? 'alive' : 'dead',
      progress: 'quiet',
      evidenceKind: 'exit',
      elapsedMs: Math.max(0, ts - startedAt),
      runId,
      turnId: stamp.id,
      targetId: observation.providerTaskId,
      targetLabel: observation.label,
      targetKind: observation.kind,
      exit: 'settled',
      reasonCode: outcome === 'lost' ? 'target-lost' : 'all-terminal',
      endedBy: 'target',
      ...(outcome ? { targetOutcome: outcome } : {}),
      transitionSeq: this.nextTransition(monitorId)
    })
    this.throttle.forget(monitorId)
    this.transitionSeqs.delete(monitorId)
    if (postTurnRun !== runId) {
      const tableNow = this.active.get(taskId)?.get(runId)
      this.writeBackgroundWait(taskId, claim, tableNow && tableNow.size > 0 ? this.projectInTurnWait(taskId, runId) : undefined)
      this.ports.pushTask(taskId)
    }
  }

  /**
   * 'changed' 相事件的持久化节流门：先经 MonitorEventThrottle 裁决（存活轴变化去重立即放行、
   * 真实变化按节流窗放行、高频心跳拦下），通过后才发 phase:'changed' 的 monitor 事件。
   */
  private emitChangedThroughThrottle(
    taskId: string,
    claim: RunClaim,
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
      target: { type: 'background-task', id: entry.providerTaskId, ...(entry.kind ? { kind: entry.kind } : {}) },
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
      this.postTurn.set(taskId, runId)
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
      this.writeBackgroundWait(taskId, claim, { ...wait, tasks: items, phase: 'post-turn' })
      return
    }
    // wait === null：退出 post-turn；同 runId 下仍有活跃内存任务则回切 in-turn 投影，否则清空
    if (this.postTurn.get(taskId) === runId) this.postTurn.delete(taskId)
    const remaining = this.active.get(taskId)?.get(runId)
    this.writeBackgroundWait(taskId, claim, remaining && remaining.size > 0 ? this.projectInTurnWait(taskId, runId) : undefined)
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
      this.ports.pushTask(taskId)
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
    if (runId === undefined || this.postTurn.get(taskId) === runId) this.postTurn.delete(taskId)
  }

  /**
   * 人工确认并收起重启后的孤儿未知态提示（供 TaskRunner.completeBackgroundWait 在
   * phase === 'orphaned' 时调用）：台账未处置孤儿全部标 dismissed，逐条写人工处置
   * monitor 事件（liveness/targetOutcome 保持 unknown，绝不伪造成功或死亡），
   * 并条件清空仍为 orphaned 相的 backgroundWait。
   */
  dismissOrphaned(taskId: string): { ok: boolean; error?: string } {
    const task = this.ports.taskOf(taskId)
    let orphans: PersistedBackgroundTaskRecord[] = []
    if (this.ports.backgroundStore) {
      try {
        orphans = this.ports.backgroundStore.list({ taskId, statuses: ['orphaned'] })
          .filter((record) => record.notificationState !== 'dismissed')
      } catch {}
    }
    if (orphans.length === 0 && task?.backgroundWait?.phase !== 'orphaned') {
      return { ok: false, error: '当前没有待处置的失管后台任务' }
    }
    const ts = this.nowFn()
    for (const record of orphans) {
      const monitorId = this.monitorIdOf(record.runId, record.providerTaskId)
      try {
        this.ports.backgroundStore?.markNotificationState(record.backgroundRecordId, 'dismissed', record.revision)
      } catch {}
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
        ...(record.fileClue ? { fileClue: record.fileClue } : {}),
        // 独立幂等 eventId：重复点击不产生第二条对账事件
        eventId: `${monitorId}:manual-dismiss:${record.backgroundRecordId}`
      })
      this.throttle.forget(monitorId)
      this.transitionSeqs.delete(monitorId)
    }
    // 条件清空：仅当仍为 orphaned 相（并发处置/新对账落地时不误清）
    const latest = this.ports.taskOf(taskId)
    if (latest?.backgroundWait?.phase === 'orphaned') {
      try {
        if (this.ports.updateIf(taskId, {}, { backgroundWait: undefined })) this.ports.pushTask(taskId)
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

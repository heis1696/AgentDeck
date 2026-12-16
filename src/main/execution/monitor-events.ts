// 结构化监测事件投影与持久化节流/去重器（M3 可见性，docs/plan/unified-monitor.md §10/§13 M3）。
// 纯逻辑、零 runner 依赖（execution/* → runner.ts 反向 import 严禁）：把内核 MonitorSnapshot
// 或观察协调器的观测投影为 kind:'monitor' 事件（data.schema: 1），缺省字段不捏造——
// 无 turnId 绝不伪造 execution.turnId，exit/reasonCode/endedBy/targetOutcome 仅 phase:'ended' 携带。
// 持久化口径（§10 表）：启动/结束/对账持久；真实阶段切换持久但节流；存活状态改变持久并去重；
// 高频心跳（仅 elapsedMs 增长）绝不落盘。
import type {
  BackgroundTaskKind,
  MonitorEventData,
  MonitorEventExit,
  MonitorEventFileClue,
  MonitorEventKind,
  MonitorEventLiveness,
  MonitorEventPhase,
  MonitorEventProgress,
  MonitorEventReasonCode,
  MonitorEventTargetOutcome,
  TaskEvent
} from '../../shared/types'
import { MONITOR_EVENT_SCHEMA_VERSION } from '../../shared/types'
import type { MonitorSnapshot } from './monitor/monitor'

/** 'changed' 相事件的最小持久间隔：高频心跳被拦下，真实状态变化仍及时落盘 */
export const DEFAULT_MONITOR_CHANGE_THROTTLE_MS = 5_000

/** buildMonitorTaskEvent 的输入：调用方给什么投影什么，缺省键不写入 */
export interface MonitorEventProjectionInput {
  monitorId: string
  /** 监测种类（目标类型）；缺省 background-task（M3 目前唯一投影源） */
  monitorKind?: MonitorEventKind
  phase: MonitorEventPhase
  text: string
  ts: number
  liveness: MonitorEventLiveness
  progress: MonitorEventProgress
  evidenceKind: string
  elapsedMs: number
  /** 目标 id（target.id，必填：事件必须可归因到一个目标） */
  targetId: string
  targetLabel?: string
  targetKind?: BackgroundTaskKind
  /** 目标自身的运行身份（如子任务 runId），与 identity.runId 区分 */
  targetRunId?: string
  targetAttempt?: number
  /** 宿主运行/回合身份：runId 非空才写 execution；无 turnId 绝不捏造 */
  runId?: string
  turnId?: string
  /** 仅 phase:'ended' 时携带 */
  exit?: MonitorEventExit
  reasonCode?: MonitorEventReasonCode
  endedBy?: MonitorEventData['endedBy']
  targetOutcome?: MonitorEventTargetOutcome
  reconciled?: boolean
  orphaned?: boolean
  fileClue?: MonitorEventFileClue
  /** 显式幂等 eventId（如对账事件的独立身份）；缺省 monitor:${monitorId}:${transitionSeq} */
  eventId?: string
  transitionSeq?: number
}

/** 投影为合法 kind:'monitor' 事件（缺 seq；由持久层补）：缺省字段不捏造 */
export function buildMonitorTaskEvent(input: MonitorEventProjectionInput): Omit<TaskEvent, 'seq'> {
  const ended = input.phase === 'ended'
  return {
    kind: 'monitor',
    eventId: input.eventId ?? `monitor:${input.monitorId}:${input.transitionSeq ?? 0}`,
    ts: input.ts,
    ...(input.runId ? { execution: { runId: input.runId, ...(input.turnId ? { turnId: input.turnId } : {}) } } : {}),
    text: input.text,
    data: {
      schema: MONITOR_EVENT_SCHEMA_VERSION,
      monitorId: input.monitorId,
      monitorKind: input.monitorKind ?? 'background-task',
      phase: input.phase,
      target: {
        type: input.monitorKind ?? 'background-task',
        id: input.targetId,
        ...(input.targetAttempt !== undefined ? { attempt: input.targetAttempt } : {}),
        ...(input.targetRunId ? { runId: input.targetRunId } : {}),
        ...(input.targetLabel ? { label: input.targetLabel } : {}),
        ...(input.targetKind ? { kind: input.targetKind } : {})
      },
      liveness: input.liveness,
      progress: input.progress,
      evidenceKind: input.evidenceKind,
      elapsedMs: input.elapsedMs,
      ...(ended && input.exit ? { exit: input.exit } : {}),
      ...(ended && input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      ...(ended && input.endedBy ? { endedBy: input.endedBy } : {}),
      ...(ended && input.targetOutcome ? { targetOutcome: input.targetOutcome } : {}),
      ...(input.reconciled ? { reconciled: true } : {}),
      ...(input.orphaned ? { orphaned: true } : {}),
      ...(input.fileClue ? { fileClue: input.fileClue } : {})
    }
  }
}

/** 从内核 MonitorSnapshot 直接投影（§10：载荷字段是快照的投影，不另造一套词） */
export function projectMonitorSnapshotToEvent(
  snapshot: MonitorSnapshot,
  phase: MonitorEventPhase,
  text: string,
  opts?: {
    wallNow?: number
    label?: string
    bgKind?: BackgroundTaskKind
    fileClue?: MonitorEventFileClue
    reconciled?: boolean
    orphaned?: boolean
    eventId?: string
  }
): Omit<TaskEvent, 'seq'> {
  const wallNow = opts?.wallNow ?? Date.now()
  return buildMonitorTaskEvent({
    monitorId: snapshot.monitorId,
    monitorKind: snapshot.kind,
    phase,
    text,
    ts: wallNow,
    liveness: snapshot.liveness,
    progress: snapshot.progress,
    evidenceKind: snapshot.evidenceKind,
    elapsedMs: snapshot.end?.elapsedMs ?? Math.max(0, wallNow - snapshot.startedAt),
    targetId: snapshot.target.id,
    ...(snapshot.target.attempt !== undefined ? { targetAttempt: snapshot.target.attempt } : {}),
    ...(snapshot.target.runId ? { targetRunId: snapshot.target.runId } : {}),
    ...(opts?.label ? { targetLabel: opts.label } : {}),
    ...(opts?.bgKind ? { targetKind: opts.bgKind } : {}),
    ...(snapshot.identity.runId ? { runId: snapshot.identity.runId } : {}),
    ...(snapshot.identity.turnId ? { turnId: snapshot.identity.turnId } : {}),
    ...(phase === 'ended' && snapshot.end
      ? {
          exit: snapshot.end.exit,
          reasonCode: snapshot.end.reasonCode,
          endedBy: snapshot.end.endedBy,
          targetOutcome: snapshot.end.targetOutcome
        }
      : {}),
    ...(opts?.reconciled ? { reconciled: true } : {}),
    ...(opts?.orphaned ? { orphaned: true } : {}),
    ...(opts?.fileClue ? { fileClue: opts.fileClue } : {}),
    ...(opts?.eventId ? { eventId: opts.eventId } : { transitionSeq: snapshot.transitionSeq })
  })
}

/** 上次持久记录的关键态指纹：'changed' 相事件的节流/去重裁决输入 */
interface ThrottleState {
  liveness: MonitorEventLiveness
  progress: MonitorEventProgress
  label?: string
  fileClue?: MonitorEventFileClue
  lastPersistedAt: number
}

function sameFileClue(a: MonitorEventFileClue | undefined, b: MonitorEventFileClue | undefined): boolean {
  if (a === undefined || b === undefined) return a === b
  return a.outputPath === b.outputPath
    && a.exists === b.exists
    && a.bytes === b.bytes
    && a.mtimeMs === b.mtimeMs
    && a.tailPreview === b.tailPreview
    && a.hasNewOutput === b.hasNewOutput
}

/**
 * kind:'monitor' 事件的持久化节流/去重器（§10 持久化表）：
 * - started / ended / reconciled → 永远持久（记录状态）；
 * - changed：存活轴变化 → 去重后立即持久；真实进展/文案/文件线索变化 → 按 throttleMs 节流；
 *   高频心跳（仅 elapsedMs 增长）→ 不持久。
 * 每次 shouldPersist 返回 true 都会刷新上次持久记录，后续 'changed' 相对它比较。
 */
export class MonitorEventThrottle {
  private readonly throttleMs: number
  private readonly now: () => number
  private readonly lastByMonitor = new Map<string, ThrottleState>()

  constructor(opts?: { throttleMs?: number; now?: () => number }) {
    this.throttleMs = opts?.throttleMs !== undefined && Number.isFinite(opts.throttleMs) && opts.throttleMs >= 0
      ? opts.throttleMs
      : DEFAULT_MONITOR_CHANGE_THROTTLE_MS
    this.now = opts?.now ?? Date.now
  }

  shouldPersist(monitorId: string, data: MonitorEventData, nowMs?: number): boolean {
    const at = nowMs !== undefined && Number.isFinite(nowMs) && nowMs >= 0 ? nowMs : this.now()
    const last = this.lastByMonitor.get(monitorId)
    const next: ThrottleState = {
      liveness: data.liveness,
      progress: data.progress,
      ...(data.target.label ? { label: data.target.label } : {}),
      ...(data.fileClue ? { fileClue: data.fileClue } : {}),
      lastPersistedAt: last?.lastPersistedAt ?? at
    }
    // started/ended/对账事件永远持久（记录状态）
    if (data.phase !== 'changed' || data.reconciled === true) {
      next.lastPersistedAt = at
      this.lastByMonitor.set(monitorId, next)
      return true
    }
    if (!last) {
      // 首个 changed 相事件无既有持久记录可比：按真实变化处理并落盘锚点
      next.lastPersistedAt = at
      this.lastByMonitor.set(monitorId, next)
      return true
    }
    const livenessChanged = next.liveness !== last.liveness
    const progressChanged = next.progress !== last.progress
    const labelChanged = next.label !== last.label
    const fileClueChanged = !sameFileClue(next.fileClue, last.fileClue)
    if (livenessChanged || progressChanged || labelChanged || fileClueChanged) {
      // 存活轴与进展轴的离散跃迁（如 advancing→quiet→stalled、alive→unknown）去重后立即持久；
      // 字节/文件线索/标签等连续变化按节流窗放行；仅在真正落盘时刷新锚点，避免被节流拦下导致后续漏判
      const due = livenessChanged || progressChanged || at - last.lastPersistedAt >= this.throttleMs
      if (due) {
        next.lastPersistedAt = at
        this.lastByMonitor.set(monitorId, next)
      }
      return due
    }
    // 高频心跳（仅 elapsedMs 增长、关键态无变化）：不持久落盘，保留上次落盘锚点
    return false
  }

  /** 摘除单条监测的节流态（终态/清理后调用，防跨生命周期串味） */
  forget(monitorId: string): void {
    this.lastByMonitor.delete(monitorId)
  }

  clear(): void {
    this.lastByMonitor.clear()
  }
}

import {
  getRuntimeStageMeta,
  type RuntimeBlocker,
  type RuntimeStageId,
  type TaskRuntimeDiagnostics,
  type TaskRuntimeStatus
} from '../../shared/runtime-status'
import type {
  MonitorEventKind,
  MonitorEventLiveness,
  MonitorEventProgress,
  Task,
  TaskSuspendedReason
} from '../../shared/types'

export interface RuntimeStatusReader {
  get(taskId: string): TaskRuntimeStatus | undefined
}

export interface RuntimeStatusPhaseWriter {
  setPhase(
    taskId: string,
    phase: RuntimeStageId,
    opts?: {
      runId?: string
      detail?: string
      label?: string
      blocker?: RuntimeBlocker | null
      afterReply?: boolean
    }
  ): void
}

function buildDerivedStatus(
  phase: RuntimeStageId,
  opts: { runId?: string; since: number; detail?: string; blocker?: RuntimeBlocker }
): TaskRuntimeStatus {
  const meta = getRuntimeStageMeta(phase)
  return {
    ...(opts.runId ? { runId: opts.runId } : {}),
    phase,
    group: meta.group,
    label: meta.label,
    ...(opts.detail ? { detail: opts.detail } : {}),
    since: opts.since,
    lastActivityAt: opts.since,
    ...(meta.afterReply ? { afterReply: true } : {}),
    ...(opts.blocker ? { blocker: opts.blocker } : {})
  }
}

/** 为外发 Task 快照挂载纯内存态 runtimeStatus；终态一律剥离；外发时再次校验 runId 防串代 */
export function hydrateTaskWithRuntimeStatus(
  task: Task,
  tracker: RuntimeStatusReader,
  opts: { hasPendingRetry: (taskId: string) => boolean; now?: () => number }
): Task {
  if (task.status === 'done' || task.status === 'failed' || task.status === 'cancelled') {
    if (task.runtimeStatus === undefined) return task
    const { runtimeStatus: _omit, ...clean } = task
    return clean
  }
  const now = opts.now?.() ?? Date.now()
  const rawTracked = tracker.get(task.id)
  const tracked = rawTracked && task.runId && rawTracked.runId && rawTracked.runId !== task.runId
    ? undefined
    : rawTracked
  if (task.status === 'queued') {
    if (task.parked) {
      return { ...task, runtimeStatus: buildDerivedStatus('queued_parked', { runId: task.runId, since: task.createdAt, detail: '等待用户手动点击启动' }) }
    }
    if (task.dispatchHold) {
      return { ...task, runtimeStatus: buildDerivedStatus('queued_hold', { runId: task.runId, since: task.createdAt, detail: '委派子单归属绑定与建单核验中' }) }
    }
    if (opts.hasPendingRetry(task.id)) {
      return {
        ...task,
        runtimeStatus: tracked?.phase === 'retrying'
          ? tracked
          : buildDerivedStatus('retrying', { runId: task.runId, since: task.endedAt ?? task.createdAt, detail: '等待自动重试定时器触发' })
      }
    }
    if (tracked && tracked.group === 'prepare' && tracked.phase !== 'queued_parked' && tracked.phase !== 'queued_hold') {
      return { ...task, runtimeStatus: tracked }
    }
    return {
      ...task,
      runtimeStatus: buildDerivedStatus('queued_slot', {
        runId: task.runId, since: task.createdAt, detail: '排队等待调度并发槽位', blocker: { kind: 'slot', label: '等待调度并发槽位' }
      })
    }
  }
  return { ...task, runtimeStatus: tracked ?? buildDerivedStatus('preparing', { runId: task.runId, since: task.startedAt ?? now }) }
}

/** 根据挂起等待态 reason 统一映射到协作等待阶段 */
export function syncSuspendedWaitPhase(
  tracker: RuntimeStatusPhaseWriter,
  taskId: string,
  runId: string | undefined,
  info: { reason: TaskSuspendedReason; waitingCount?: number; targetId?: string; detail?: string; blockerLabel?: string }
): void {
  const count = info.waitingCount
  const mapping: Record<TaskSuspendedReason, { phase: RuntimeStageId; kind: RuntimeBlocker['kind']; label: string }> = {
    delegating: { phase: 'waiting_workers', kind: 'child', label: count && count > 0 ? `等待 ${count} 个委派子单完成` : '等待委派队员回报' },
    investigating: { phase: 'waiting_investigate', kind: 'investigate', label: count && count > 0 ? `等待 ${count} 个只读调查子单完成` : '等待只读调查结果' },
    borrowing: { phase: 'waiting_borrow', kind: 'borrow', label: count && count > 0 ? `等待 ${count} 个借调任务执行` : '等待编外借调执行' },
    consult: { phase: 'waiting_consult', kind: 'consult', label: '等待专员咨询回复' },
    council: { phase: 'waiting_council', kind: 'council', label: count && count > 0 ? `等待 ${count} 位参会者发言` : '等待脑内会议纪要' }
  }
  const spec = mapping[info.reason]
  tracker.setPhase(taskId, spec.phase, {
    runId,
    detail: info.detail ?? spec.label,
    blocker: { kind: spec.kind, label: info.blockerLabel ?? spec.label, ...(count !== undefined ? { count } : {}), ...(info.targetId ? { targetId: info.targetId } : {}) },
    afterReply: true
  })
}

export interface CollectTaskRuntimeDiagnosticsDeps {
  taskId: string
  tracker: RuntimeStatusReader
  getTask: (taskId: string) => Task | undefined
  listTasks: () => Task[]
  activeFlows: () => ReadonlyArray<{ flowId: string; taskId: string; stoppedAt?: string }>
  ledgerEntries: () => readonly string[]
  hasSession: (taskId: string) => boolean
  hasLaunchHandle: (taskId: string) => boolean
  hasPendingRetry: (taskId: string) => boolean
  pendingPermissionCount: (taskId: string) => number
  watchdogSnapshot: (taskId: string) => { lastActivityAt: number; budgetMs: number; pausedReasons: string[]; openTools: string[]; anonymousTools: number } | undefined
  monitorsForTask: (taskId: string) => ReadonlyArray<{
    monitorId: string; kind: MonitorEventKind; lifecycle: 'open' | 'paused' | 'ended'
    target: { id: string }; liveness: MonitorEventLiveness; progress: MonitorEventProgress; startedAt: number; evidenceKind: string; end?: { elapsedMs: number }
  }>
  now?: () => number
}

/** 从运行器各只读子系统聚合单任务的深度诊断快照 */
export function collectTaskRuntimeDiagnostics(deps: CollectTaskRuntimeDiagnosticsDeps): TaskRuntimeDiagnostics | null {
  const task = deps.getTask(deps.taskId)
  if (!task) return null
  const collectedAt = deps.now?.() ?? Date.now()
  const hasRetry = deps.hasPendingRetry(deps.taskId)
  const hydrated = hydrateTaskWithRuntimeStatus(task, deps.tracker, { hasPendingRetry: deps.hasPendingRetry, now: () => collectedAt })
  const rawTracked = deps.tracker.get(deps.taskId)
  const retryTracked = rawTracked && (!task.runId || !rawTracked.runId || rawTracked.runId === task.runId) ? rawTracked : undefined
  const runtimeStatus = hydrated.runtimeStatus ?? (hasRetry ? retryTracked : undefined)
  const prefix = `${deps.taskId}:`
  const nodePrefix = `${deps.taskId}:node:`
  const pipelineOps = deps.ledgerEntries().filter((entry) => entry.startsWith(prefix))
  const activeNodeEntry = pipelineOps.find((entry) => entry.startsWith(nodePrefix))
  const flowNode = (activeNodeEntry ? activeNodeEntry.slice(nodePrefix.length) : undefined)
    ?? deps.activeFlows().find((f) => f.taskId === deps.taskId)?.stoppedAt
  const monitors = deps.monitorsForTask(deps.taskId)
    .filter((m) => m.lifecycle !== 'ended')
    .map((m) => {
      const targetTask = deps.getTask(m.target.id)
      return {
        monitorId: m.monitorId, kind: m.kind, targetId: m.target.id,
        ...(targetTask?.title ? { targetLabel: targetTask.title } : {}),
        liveness: m.liveness, progress: m.progress,
        elapsedMs: m.end?.elapsedMs ?? Math.max(0, collectedAt - m.startedAt), evidenceKind: m.evidenceKind
      }
    })
  const activeChildren = deps.listTasks()
    .filter((child) => child.parentTaskId === deps.taskId && (child.status === 'running' || child.status === 'queued'))
    .map((child) => {
      const hc = hydrateTaskWithRuntimeStatus(child, deps.tracker, { hasPendingRetry: deps.hasPendingRetry, now: () => collectedAt })
      const kind: 'worker' | 'investigate' | 'borrow' = child.borrow ? 'borrow' : child.investigation ? 'investigate' : 'worker'
      return {
        id: child.id, title: child.title, status: child.status, kind,
        ...(hc.runtimeStatus ? { phaseLabel: hc.runtimeStatus.label, phaseSince: hc.runtimeStatus.since } : {})
      }
    })
  const wd = deps.watchdogSnapshot(deps.taskId)
  return {
    taskId: task.id,
    status: task.status,
    ...(task.runId ? { runId: task.runId } : {}),
    backend: task.backend,
    collectedAt,
    ...(runtimeStatus ? { runtimeStatus } : {}),
    ...(flowNode ? { flowNode } : {}),
    pipelineOps,
    sessionConnected: deps.hasSession(deps.taskId),
    launchHandleActive: deps.hasLaunchHandle(deps.taskId),
    hasPendingRetry: hasRetry,
    pendingPermissionCount: deps.pendingPermissionCount(deps.taskId),
    pendingFollowUpCount: task.pendingFollowUps?.length ?? 0,
    ...(wd ? { watchdog: { ...wd, idleMs: Math.max(0, collectedAt - wd.lastActivityAt) } } : {}),
    monitors,
    activeChildren,
    ...(task.backgroundWait ? { backgroundWait: task.backgroundWait } : {}),
    ...(task.suspended ? { suspended: task.suspended } : {})
  }
}

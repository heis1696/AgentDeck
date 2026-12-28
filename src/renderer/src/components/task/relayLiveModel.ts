/**
 * 运行中指导与施工控制共享纯模型：
 * 供 RelayLivePanel、RelayQuickGuidePopover、RelayAlertStrip 与 TaskDetailPage 共享
 * 同一套寻址、未决外部操作聚合、运行目标筛选与紧急提示推导口径，避免重复计算和口径漂移。
 */
import { effectiveDelegateOwner } from '../../../../shared/dispatch-identity'
import type { RelayAction, RelayTarget } from '../../../../shared/relay-live'
import type { Task } from '../../../../shared/types'
import { isParkedQueued } from '../../labels'

export interface GuideTargetOption {
  /** RelayTarget.taskId */
  taskId: string
  label: string
  /** 寻址目标自身运行：队长=rootTask.runId；队员=child.runId（owner 只用于过滤归属） */
  runId: string | null
  requestSpanId: string | null
}

export interface RelayActionEntry {
  action: RelayAction
  /** 动作来源任务（当前棒次 / 子孙 / 历史棒次） */
  sourceLabel: string
  /** 仅当前顶层（最新执行）的未决动作可核实 */
  verifiable: boolean
}

export type RelayUrgentKind = 'verify' | 'guard_pause' | 'paused' | 'guard_correct' | 'blocker' | 'pending_delivery'

export interface RelayLiveSignals {
  /** 当前根任务是否具备施工/运行控制抽屉内容 */
  showRelayLive: boolean
  running: boolean
  queued: boolean
  latest: boolean
  executionLive: boolean
  controlLive: boolean
  paused: boolean
  topTarget: RelayTarget
  requirementVersion: number
  /** 用于指导草稿与目标勾选覆写的 CAS 寻址指纹 */
  guideAddress: string
  guideTargets: GuideTargetOption[]
  pendingActions: RelayActionEntry[]
  verifiableUnknownCount: number
  pendingDeliveriesCount: number
  memberReportsCount: number
  blockerReportsCount: number
  guardAlert: 'pause' | 'correct' | null
  /** 顶栏角标与单行按需紧急提示条级别；无待处置紧急信号时为 null（0px 占高） */
  urgentTone: 'err' | 'warn' | null
  urgentCount: number
  urgentKind: RelayUrgentKind | null
  urgentSummary: string | null
}

/** 每条施工控制指令唯一 id（一次操作一个，重放不会重复执行） */
export function newRelayCommandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `rlc_${crypto.randomUUID()}`
  return `rlc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

/** 直属委派队员（排除脑内会议 / 咨询 / 办公室 / 调查会话，口径同 missionTreeModel） */
export function isDirectDelegateMember(task: Task, rootId: string): boolean {
  return task.parentTaskId === rootId && !task.council && !task.consult && !task.officeAgentId
    && task.meetingTaskRole !== 'member' && task.meetingTaskRole !== 'investigation' && !task.investigation
}

/** 同 Issue continuesFrom 上溯链（不含自身，防环）：历史棒次的执行任务 */
export function collectRelayAncestorTasks(task: Task, tasksById: Map<string, Task>): Task[] {
  const chain: Task[] = []
  const seen = new Set<string>([task.id])
  let cursor = task.continuesFrom
  while (cursor) {
    if (seen.has(cursor)) break
    seen.add(cursor)
    const prev = tasksById.get(cursor)
    if (!prev || prev.issueId !== task.issueId || prev.parentTaskId) break
    chain.push(prev)
    cursor = prev.continuesFrom
  }
  return chain
}

/** 指定任务的全部子孙（parentTaskId 递归，防环）：本棒派生任务 */
export function collectDescendantTasks(roots: Task[], tasks: readonly Task[]): Task[] {
  const byParent = new Map<string, Task[]>()
  for (const item of tasks) {
    if (!item.parentTaskId) continue
    const list = byParent.get(item.parentTaskId) ?? []
    list.push(item)
    byParent.set(item.parentTaskId, list)
  }
  const out: Task[] = []
  const seen = new Set(roots.map((t) => t.id))
  const walk = (id: string) => {
    for (const child of byParent.get(id) ?? []) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      out.push(child)
      walk(child.id)
    }
  }
  for (const root of roots) walk(root.id)
  return out
}

/** 根任务是否具备施工控制资格（口径与主进程 relayEligible 对齐；单测无 issueId 时不阻断） */
export function isRelayControlEligible(rootTask: Task): boolean {
  return !rootTask.goalId && !rootTask.suppressIssue && !rootTask.parentTaskId
    && !rootTask.meetingId && !rootTask.officeAgentId && !rootTask.council
    && !rootTask.consult && !rootTask.investigation && !rootTask.automationId
}

/** 聚合当前顶层、历史棒次与全部子孙中的未决外部操作（unknown / inflight） */
function collectPendingRelayActions(rootTask: Task, rootId: string, tasks: readonly Task[], latest: boolean): RelayActionEntry[] {
  const tasksById = new Map(tasks.map((task) => [task.id, task]))
  const roots = [rootTask, ...collectRelayAncestorTasks(rootTask, tasksById)]
  const scope = [...roots, ...collectDescendantTasks(roots, tasks)]
  const seenActionIds = new Set<string>()
  const pendingActions: RelayActionEntry[] = []
  for (const task of scope) {
    for (const action of task.relayActions ?? []) {
      if (action.state !== 'unknown' && action.state !== 'inflight') continue
      if (seenActionIds.has(action.id)) continue
      seenActionIds.add(action.id)
      pendingActions.push({
        action,
        sourceLabel: task.id === rootId ? (task.title || '当前棒次') : (task.title || task.id),
        verifiable: latest && (action.state === 'unknown' || task.status !== 'running')
      })
    }
  }
  return pendingActions
}

/** 是否应展示施工控制面板（统一覆盖当前任务、历史棒次及全部后代未决外部操作） */
export function shouldShowRelayLive(rootTask: Task, rootId: string, tasks: readonly Task[]): boolean {
  if (!isRelayControlEligible(rootTask)) return false
  if (Boolean(rootTask.relayProgress) || rootTask.status === 'running' || rootTask.status === 'queued'
    || Boolean(rootTask.relayMessages?.length) || Boolean(rootTask.relayActions?.length)
    || Boolean(rootTask.relayGuard) || Boolean(rootTask.relayResources)) {
    return true
  }
  return collectPendingRelayActions(rootTask, rootId, tasks, true).length > 0
}

/**
 * 推导当前根任务的施工实时状态、指导对象、待核实外部操作与紧急提示信号。
 * 纯函数，无副作用，供主舞台顶栏角标、运行檐快捷指导、紧急单行提示与抽屉面板共享。
 */
export function deriveRelayLiveSignals(rootTask: Task, rootId: string, tasks: readonly Task[]): RelayLiveSignals {
  const progress = rootTask.relayProgress
  const guard = rootTask.relayGuard
  const messages = rootTask.relayMessages ?? []
  const eligible = isRelayControlEligible(rootTask)

  const running = rootTask.status === 'running'
  const queued = rootTask.status === 'queued'
  const latest = !rootTask.deliveryTransferToTaskId && !tasks.some((t) =>
    t.continuesFrom === rootId && (t.status !== 'cancelled' || t.relayControl === 'pause' || t.relayControl === 'stop'))
  const executionLive = eligible && latest && (running || queued)
  const controlLive = eligible && ((latest && rootTask.relayControl === 'pause') || Boolean(progress
    && (progress.state === 'active' || progress.state === 'paused' || progress.state === 'blocked')
    && latest && (executionLive || progress.state === 'paused')))
  const isParked = isParkedQueued(rootTask)
  const paused = rootTask.relayControl === 'pause' || (progress?.state === 'paused' && !isParked)

  const topTarget: RelayTarget = {
    taskId: rootId,
    runId: rootTask.runId ?? null,
    requestSpanId: rootTask.requestSpanId ?? null
  }
  const requirementVersion = progress?.requirementVersion ?? 1

  const pendingActions = eligible ? collectPendingRelayActions(rootTask, rootId, tasks, latest) : []
  const verifiableUnknownCount = pendingActions.filter((entry) => entry.verifiable).length
  const showRelayLive = eligible && (
    pendingActions.length > 0
    || Boolean(progress)
    || running
    || queued
    || messages.length > 0
    || Boolean(rootTask.relayActions?.length)
    || Boolean(guard)
    || Boolean(rootTask.relayResources)
  )

  const runningChildFingerprints = tasks
    .filter((t) => t.parentTaskId === rootId && t.status === 'running' && effectiveDelegateOwner(t) === rootTask.runId)
    .map((t) => [t.id, t.runId, t.requestSpanId])
    .sort()
  const guideAddress = JSON.stringify([rootId, rootTask.runId, rootTask.requestSpanId, progress?.requirementVersion, runningChildFingerprints])

  const guideTargets: GuideTargetOption[] = []
  if (eligible && latest && rootTask.relayControl !== 'pause' && rootTask.relayControl !== 'stop') {
    if (running && rootTask.runId) {
      guideTargets.push({
        taskId: rootId,
        label: '队长',
        runId: rootTask.runId,
        requestSpanId: rootTask.requestSpanId ?? null
      })
    }
    if (rootTask.runId) {
      for (const task of tasks) {
        if (!isDirectDelegateMember(task, rootId)) continue
        if (task.suppressIssue || task.deliveryHandoff) continue
        if (task.status !== 'running' || !task.runId) continue
        if (effectiveDelegateOwner(task) !== rootTask.runId) continue
        guideTargets.push({
          taskId: task.id,
          label: task.title || task.agentId || '队员',
          runId: task.runId,
          requestSpanId: task.requestSpanId ?? null
        })
      }
    }
  }

  // 仅统计当前未送达的用户 guide 指导（避免把非指导消息误算为「指导待送达」）
  const pendingDeliveriesCount = messages.filter((message) =>
    message.action === 'guide' && message.receipts.some((receipt) => receipt.state === 'queued')).length
  const memberReports = messages.filter((message) => message.action === 'blocker' || message.action === 'finding')
  const memberReportsCount = memberReports.length
  // 当前阻塞仅统计归属当前需求版本与当前运行（或尚未结束的阻塞态）的上报，避免历史上报在新运行误报
  const blockerReportsCount = messages.filter((message) => {
    if (message.action !== 'blocker') return false
    if (message.requirementVersion !== requirementVersion) return false
    if (rootTask.runId && message.runId && message.runId !== rootTask.runId) return false
    return true
  }).length

  const liveActive = eligible && latest && (running || queued || controlLive || progress?.state === 'blocked')
  const guardAlert: 'pause' | 'correct' | null =
    liveActive && guard && (guard.decision === 'pause' || guard.decision === 'correct')
      ? guard.decision
      : null

  let urgentTone: 'err' | 'warn' | null = null
  let urgentKind: RelayUrgentKind | null = null
  let urgentSummary: string | null = null

  if (verifiableUnknownCount > 0) {
    urgentTone = 'err'
    urgentKind = 'verify'
    urgentSummary = `有 ${verifiableUnknownCount} 项外部操作结果未知，请核实远端后确认`
  } else if (guardAlert === 'pause' && guard) {
    urgentTone = 'err'
    urgentKind = 'guard_pause'
    urgentSummary = `防空转已暂停：${guard.reason}`
  } else if (paused && controlLive) {
    urgentTone = 'warn'
    urgentKind = 'paused'
    urgentSummary = '施工已暂停，已保留断点，可随时恢复'
  } else if (guardAlert === 'correct' && guard) {
    urgentTone = 'warn'
    urgentKind = 'guard_correct'
    urgentSummary = `防空转纠偏：${guard.reason}`
  } else if (liveActive && blockerReportsCount > 0) {
    urgentTone = 'warn'
    urgentKind = 'blocker'
    urgentSummary = `队员上报 ${blockerReportsCount} 条阻塞，待查看处理`
  } else if (eligible && latest && pendingDeliveriesCount > 0) {
    urgentTone = 'warn'
    urgentKind = 'pending_delivery'
    urgentSummary = `${pendingDeliveriesCount} 条指导等待安全执行点送达`
  }

  const urgentCount =
    verifiableUnknownCount
    + (liveActive ? blockerReportsCount : 0)
    + (eligible && latest ? pendingDeliveriesCount : 0)
    + (guardAlert ? 1 : 0)

  return {
    showRelayLive,
    running,
    queued,
    latest,
    executionLive,
    controlLive,
    paused,
    topTarget,
    requirementVersion,
    guideAddress,
    guideTargets,
    pendingActions,
    verifiableUnknownCount,
    pendingDeliveriesCount,
    memberReportsCount,
    blockerReportsCount,
    guardAlert,
    urgentTone,
    urgentCount,
    urgentKind,
    urgentSummary
  }
}

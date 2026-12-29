// Issue / Task 实时运行状态与卡点诊断的纯共享契约（零主进程/渲染层/Electron 依赖）。
// `Task.runtimeStatus` 严格为运行期内存态投影，绝不写入 tasks/index.json，也不刷新 Issue.updatedAt。
import type {
  MonitorEventKind,
  MonitorEventLiveness,
  MonitorEventProgress,
  TaskBackgroundWait,
  TaskStatus,
  TaskSuspendedState
} from './types'

/** 诊断浮层顶部 4 步流水线总览分组 */
export type RuntimeStageGroup = 'prepare' | 'turn' | 'collab' | 'finalize'

export const RUNTIME_STAGE_GROUPS: readonly { id: RuntimeStageGroup; label: string }[] = [
  { id: 'prepare', label: '准备' },
  { id: 'turn', label: '执行' },
  { id: 'collab', label: '协作' },
  { id: 'finalize', label: '收尾' }
] as const

export function stageGroupIndex(group: RuntimeStageGroup): number {
  const idx = RUNTIME_STAGE_GROUPS.findIndex((item) => item.id === group)
  return idx >= 0 ? idx : 0
}

/** 全链路实时运行阶段枚举（覆盖排队/启动前、回合中、回复后后端收口、协作编排与 Git/快照落盘） */
export type RuntimeStageId =
  // 排队与准备（prepare）
  | 'queued_parked'
  | 'queued_hold'
  | 'queued_slot'
  | 'retrying'
  | 'preparing'
  | 'triage'
  | 'starting'
  // 回合与后端（turn）
  | 'thinking'
  | 'streaming'
  | 'tool'
  | 'waiting_permission'
  | 'backend_settling'
  | 'background_wait'
  // 协作编排与回复后轮转（collab）
  | 'adopting_delegates'
  | 'waiting_workers'
  | 'waiting_investigate'
  | 'waiting_borrow_approval'
  | 'waiting_borrow'
  | 'waiting_consult_confirm'
  | 'waiting_consult'
  | 'waiting_council'
  | 'reclaiming_slot'
  | 'collecting_reports'
  | 'summarizing_worker'
  | 'delivering_feedback'
  | 'waiting_user_question'
  | 'rechecking_relay'
  // 终态集成与落盘（finalize）
  | 'integrating_git'
  | 'waiting_merge_lock'
  | 'finalizing_snapshot'
  | 'flushing_events'

export interface RuntimeStageMeta {
  group: RuntimeStageGroup
  /** 详情页运行檐与诊断浮层主文案 */
  label: string
  /** 看板卡片/窄栏紧凑短标签（≤7 字） */
  shortLabel: string
  /** 该阶段语义上通常发生在回复已输出之后 */
  afterReply?: boolean
  /** 超过该静默时长（ms）标为 quiet 柔和提醒 */
  quietAfterMs: number
  /** 超过该静默时长（ms）标为 stalled 停滞预警 */
  stalledAfterMs: number
}

export const RUNTIME_STAGE_META: Record<RuntimeStageId, RuntimeStageMeta> = {
  queued_parked: { group: 'prepare', label: '等你手动启动', shortLabel: '等你启动', quietAfterMs: 300_000, stalledAfterMs: 900_000 },
  queued_hold: { group: 'prepare', label: '委派建单核验中', shortLabel: '建单核验', quietAfterMs: 15_000, stalledAfterMs: 45_000 },
  queued_slot: { group: 'prepare', label: '排队等待并发槽', shortLabel: '等待槽位', quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  retrying: { group: 'prepare', label: '退避等待自动重试', shortLabel: '等待重试', quietAfterMs: 60_000, stalledAfterMs: 180_000 },
  preparing: { group: 'prepare', label: '准备运行环境', shortLabel: '准备环境', quietAfterMs: 20_000, stalledAfterMs: 60_000 },
  triage: { group: 'prepare', label: '动态思考分诊中', shortLabel: '思考分诊', quietAfterMs: 30_000, stalledAfterMs: 120_000 },
  starting: { group: 'prepare', label: '启动后端会话', shortLabel: '启动会话', quietAfterMs: 20_000, stalledAfterMs: 60_000 },

  thinking: { group: 'turn', label: '模型思考中', shortLabel: '思考中', quietAfterMs: 45_000, stalledAfterMs: 180_000 },
  streaming: { group: 'turn', label: '正在生成回复', shortLabel: '生成中', quietAfterMs: 45_000, stalledAfterMs: 180_000 },
  tool: { group: 'turn', label: '执行工具中', shortLabel: '跑工具中', quietAfterMs: 45_000, stalledAfterMs: 180_000 },
  waiting_permission: { group: 'turn', label: '等待权限审批', shortLabel: '待审批', quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  backend_settling: { group: 'turn', label: '等待后端进程收口', shortLabel: '等后端收口', afterReply: true, quietAfterMs: 10_000, stalledAfterMs: 35_000 },
  background_wait: { group: 'turn', label: '等待后台任务回调', shortLabel: '等后台回调', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },

  adopting_delegates: { group: 'collab', label: '收编委派并建工作树', shortLabel: '建工作树', afterReply: true, quietAfterMs: 15_000, stalledAfterMs: 60_000 },
  waiting_workers: { group: 'collab', label: '等待队员回报', shortLabel: '等队员回报', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_investigate: { group: 'collab', label: '等待只读调查结果', shortLabel: '等调查结果', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_borrow_approval: { group: 'collab', label: '等待编外借调审批', shortLabel: '待借调审批', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_borrow: { group: 'collab', label: '等待编外借调执行', shortLabel: '等借调执行', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_consult_confirm: { group: 'collab', label: '等待专项咨询确认', shortLabel: '待咨询确认', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_consult: { group: 'collab', label: '等待专员咨询回复', shortLabel: '等咨询回复', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  waiting_council: { group: 'collab', label: '等待脑内会议纪要', shortLabel: '等脑内会议', afterReply: true, quietAfterMs: 120_000, stalledAfterMs: 300_000 },
  reclaiming_slot: { group: 'collab', label: '等待恢复并发槽', shortLabel: '等恢复槽位', afterReply: true, quietAfterMs: 60_000, stalledAfterMs: 180_000 },
  collecting_reports: { group: 'collab', label: '子单落盘与报告归档', shortLabel: '归档报告', afterReply: true, quietAfterMs: 15_000, stalledAfterMs: 60_000 },
  summarizing_worker: { group: 'collab', label: '子单总结压缩中', shortLabel: '子单总结', afterReply: true, quietAfterMs: 30_000, stalledAfterMs: 120_000 },
  delivering_feedback: { group: 'collab', label: '回灌结果并等待续轮', shortLabel: '回灌续轮', afterReply: true, quietAfterMs: 30_000, stalledAfterMs: 120_000 },
  waiting_user_question: { group: 'collab', label: '等待用户回答选项栏', shortLabel: '等你选择', afterReply: true, quietAfterMs: 180_000, stalledAfterMs: 600_000 },
  rechecking_relay: { group: 'collab', label: '持续施工收尾核对', shortLabel: '施工核对', afterReply: true, quietAfterMs: 30_000, stalledAfterMs: 120_000 },

  integrating_git: { group: 'finalize', label: 'Git 集成合入中', shortLabel: 'Git 合入中', afterReply: true, quietAfterMs: 15_000, stalledAfterMs: 60_000 },
  waiting_merge_lock: { group: 'finalize', label: '等待 Git 合并锁', shortLabel: '等合并锁', afterReply: true, quietAfterMs: 15_000, stalledAfterMs: 60_000 },
  finalizing_snapshot: { group: 'finalize', label: '生成 Git 快照与用量', shortLabel: '生成快照', afterReply: true, quietAfterMs: 12_000, stalledAfterMs: 45_000 },
  flushing_events: { group: 'finalize', label: '排空事件日志与落盘', shortLabel: '日志落盘', afterReply: true, quietAfterMs: 5_000, stalledAfterMs: 15_000 }
}

export function getRuntimeStageMeta(phase: RuntimeStageId): RuntimeStageMeta {
  return RUNTIME_STAGE_META[phase]
}

export type RuntimeBlockerKind =
  | 'child'
  | 'investigate'
  | 'council'
  | 'consult'
  | 'borrow'
  | 'background'
  | 'permission'
  | 'question'
  | 'slot'
  | 'merge_lock'
  | 'backend'

export interface RuntimeBlocker {
  kind: RuntimeBlockerKind
  label: string
  count?: number
  /** 可跳转目标标识（子单 taskId / 脑内会议 id / 咨询 id 等） */
  targetId?: string
}

export interface RuntimeStageHistoryEntry {
  phase: RuntimeStageId
  group: RuntimeStageGroup
  label: string
  detail?: string
  startedAt: number
  endedAt?: number
}

/** 阶段变动单独派发。全量任务仍携带同序列的初值，便于首次挂载和重载。 */
export interface TaskRuntimeUpdate {
  taskId: string
  status: 'running' | 'queued'
  runtimeStatus: TaskRuntimeStatus
}

/** 运行期内存态实时阶段快照，绝不落盘 tasks/index.json。 */
export interface TaskRuntimeStatus {
  /** 主进程投递顺序，同一毫秒内的切换也可区分。 */
  revision?: number
  runId?: string
  phase: RuntimeStageId
  group: RuntimeStageGroup
  label: string
  /** 具体上下文（如正在执行的工具、后端退出宽限说明、等待目标、合入分支等） */
  detail?: string
  /** 当前阶段开始时间戳（ms） */
  since: number
  /** 最近一次观测到真实进展的时间戳（ms） */
  lastActivityAt: number
  /** 最新一轮回复文本已输出的时间戳（ms）；用于清晰标明「回复已于 Xs 前输出，当前停留在…」 */
  replyEmittedAt?: number
  /** 是否处于回复输出后的收口/编排/集成/落盘阶段 */
  afterReply?: boolean
  /** 当前卡点或等待对象 */
  blocker?: RuntimeBlocker
  /** 本次 Run 最近的阶段轨迹（环形保留最近 10 条，旧在前新在后） */
  history?: RuntimeStageHistoryEntry[]
}

/** 适配器向运行器上报的回合内/收口期轻量提示（严禁触发看门狗续命，仅更新可观测运行态） */
export interface BackendRuntimeHint {
  phase: 'thinking' | 'streaming' | 'tool' | 'backend_settling' | 'background_wait'
  detail?: string
  afterReply?: boolean
  replyEmittedAt?: number
}

/** 按需拉取的深度运行态诊断快照（tasks:runtime-diagnostics 返回） */
export interface TaskRuntimeDiagnostics {
  taskId: string
  status: TaskStatus
  runId?: string
  backend: string
  collectedAt: number
  /** true 表示未能连接主进程诊断接口（如旧版 preload 降级），内核字段未经核实 */
  partial?: boolean
  runtimeStatus?: TaskRuntimeStatus
  /** FlowEngine 当前在途节点（route-thinking / start / running / finalize） */
  flowNode?: string
  /** IssuePipeline 当前归属本任务的在途账本条目 */
  pipelineOps: string[]
  sessionConnected: boolean
  launchHandleActive: boolean
  hasPendingRetry: boolean
  pendingPermissionCount: number
  pendingFollowUpCount: number
  watchdog?: {
    lastActivityAt: number
    idleMs: number
    budgetMs: number
    pausedReasons: string[]
    openTools: string[]
    anonymousTools: number
  }
  monitors: Array<{
    monitorId: string
    kind: MonitorEventKind
    targetId: string
    targetLabel?: string
    liveness: MonitorEventLiveness
    progress: MonitorEventProgress
    elapsedMs: number
    evidenceKind: string
  }>
  activeChildren: Array<{
    id: string
    title: string
    status: TaskStatus
    kind: 'worker' | 'investigate' | 'borrow'
    phaseLabel?: string
    phaseSince?: number
  }>
  backgroundWait?: TaskBackgroundWait
  suspended?: TaskSuspendedState
}

export type RuntimeSilenceState = 'normal' | 'quiet' | 'stalled'

/** 根据当前阶段的合理静默阈值判定正常/静默/停滞 */
export function evaluateRuntimeSilence(
  status: Pick<TaskRuntimeStatus, 'phase' | 'since' | 'lastActivityAt'>,
  nowMs = Date.now()
): { state: RuntimeSilenceState; silentMs: number; stageElapsedMs: number } {
  const meta = getRuntimeStageMeta(status.phase)
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now()
  const stageElapsedMs = Math.max(0, safeNow - (status.since || safeNow))
  const anchor = Math.max(status.lastActivityAt || 0, 0)
  const silentMs = anchor > 0 ? Math.max(0, safeNow - anchor) : stageElapsedMs
  // 同时受当前阶段停留时长与距最近真实活动时长约束：刚切阶段不误报，持续有活动也不误判停滞
  const effectiveMs = Math.min(silentMs, stageElapsedMs)
  const state: RuntimeSilenceState = effectiveMs >= meta.stalledAfterMs
    ? 'stalled'
    : effectiveMs >= meta.quietAfterMs
      ? 'quiet'
      : 'normal'
  return { state, silentMs, stageElapsedMs }
}

/** 纯文本紧凑耗时格式（0s / 14s / 2m 08s / 1h 05m） */
export function formatRuntimeAge(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}m ${String(remSec).padStart(2, '0')}s` : `${min}m`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}h ${String(remMin).padStart(2, '0')}m` : `${hr}h`
}

export interface RuntimeStageDisplaySummary {
  phase?: RuntimeStageId
  label: string
  shortLabel: string
  detail?: string
  afterReply: boolean
  since?: number
}

/** 统一推导看板/页签/运行檐展示用的运行阶段摘要（无 runtimeStatus 时优雅降级到 suspended/backgroundWait/parked） */
export function describeTaskRuntimeStage(task: {
  status: TaskStatus
  parked?: boolean
  dispatchHold?: boolean
  suspended?: TaskSuspendedState
  backgroundWait?: TaskBackgroundWait
  runtimeStatus?: TaskRuntimeStatus
}): RuntimeStageDisplaySummary | null {
  if (task.status !== 'running' && task.status !== 'queued') return null
  if (task.runtimeStatus) {
    const meta = getRuntimeStageMeta(task.runtimeStatus.phase)
    return {
      phase: task.runtimeStatus.phase,
      label: task.runtimeStatus.label || meta.label,
      shortLabel: meta.shortLabel,
      ...(task.runtimeStatus.detail ? { detail: task.runtimeStatus.detail } : {}),
      afterReply: Boolean(task.runtimeStatus.afterReply || meta.afterReply),
      since: task.runtimeStatus.since
    }
  }
  if (task.status === 'queued') {
    if (task.parked) return { phase: 'queued_parked', label: '等你手动启动', shortLabel: '等你启动', afterReply: false }
    if (task.dispatchHold) return { phase: 'queued_hold', label: '委派建单核验中', shortLabel: '建单核验', afterReply: false }
    return { phase: 'queued_slot', label: '排队等待并发槽', shortLabel: '排队中', afterReply: false }
  }
  if (task.backgroundWait?.tasks?.length && task.backgroundWait.phase !== 'orphaned') {
    const count = task.backgroundWait.tasks.length
    return {
      phase: 'background_wait',
      label: task.backgroundWait.phase === 'in-turn' ? `关联后台任务运行中 (${count})` : `等待后台任务回调 (${count})`,
      shortLabel: '等后台回调',
      detail: task.backgroundWait.tasks.map((item) => item.label).slice(0, 3).join('、'),
      afterReply: task.backgroundWait.phase !== 'in-turn',
      since: task.backgroundWait.since
    }
  }
  if (task.suspended) {
    const count = task.suspended.waitingCount ?? 0
    const reasonMap: Record<TaskSuspendedState['reason'], { phase: RuntimeStageId; label: string; shortLabel: string }> = {
      delegating: { phase: 'waiting_workers', label: count > 0 ? `等待 ${count} 队员回报` : '等待队员回报', shortLabel: '等队员回报' },
      investigating: { phase: 'waiting_investigate', label: count > 1 ? `等待 ${count} 项只读调查` : '等待只读调查结果', shortLabel: '等调查结果' },
      borrowing: { phase: 'waiting_borrow', label: count > 1 ? `等待 ${count} 项编外借调` : '等待编外借调', shortLabel: '等编外借调' },
      consult: { phase: 'waiting_consult', label: count > 1 ? `等待 ${count} 位专员咨询` : '等待专员咨询回复', shortLabel: '等咨询回复' },
      council: { phase: 'waiting_council', label: count > 1 ? `等待 ${count} 场脑内会议` : '等待脑内会议纪要', shortLabel: '等脑内会议' }
    }
    const mapped = reasonMap[task.suspended.reason]
    return {
      phase: mapped.phase,
      label: mapped.label,
      shortLabel: mapped.shortLabel,
      detail: '已让出并发槽',
      afterReply: true,
      since: task.suspended.since
    }
  }
  return null
}

/** 生成可一键复制的纯文本诊断快照（便于排查卡顿或反馈 Bug） */
export function formatRuntimeDiagnosticsMarkdown(
  diag: TaskRuntimeDiagnostics,
  taskMeta?: { title?: string; identifier?: string; agentName?: string }
): string {
  const lines: string[] = []
  const now = diag.collectedAt || Date.now()
  const titlePart = [taskMeta?.identifier, taskMeta?.title].filter(Boolean).join(' ')
  lines.push(`# AgentDeck 运行态诊断快照`)
  lines.push(`- Task ID: \`${diag.taskId}\`${diag.runId ? ` (runId: \`${diag.runId}\`)` : ''}`)
  if (titlePart) lines.push(`- 标题: ${titlePart}`)
  lines.push(`- 状态 / 后端: \`${diag.status}\` / \`${diag.backend}\`${taskMeta?.agentName ? `（${taskMeta.agentName}）` : ''}`)
  lines.push(`- 采样时间: ${new Date(now).toISOString()}`)

  if (diag.runtimeStatus) {
    const rt = diag.runtimeStatus
    const silence = evaluateRuntimeSilence(rt, now)
    lines.push(`- 当前阶段: **${rt.label}** (\`${rt.phase}\`, group=\`${rt.group}\`${rt.afterReply ? ', 回复后阶段' : ''})`)
    if (rt.detail) lines.push(`- 阶段详情: ${rt.detail}`)
    lines.push(`- 阶段停留: ${formatRuntimeAge(silence.stageElapsedMs)} | 距上次活动: ${formatRuntimeAge(silence.silentMs)} (${silence.state})`)
    if (rt.replyEmittedAt) lines.push(`- 最新回复输出于: ${formatRuntimeAge(Math.max(0, now - rt.replyEmittedAt))} 前`)
    if (rt.blocker) lines.push(`- 阻塞对象: [${rt.blocker.kind}] ${rt.blocker.label}${rt.blocker.targetId ? ` (\`${rt.blocker.targetId}\`)` : ''}`)
  }

  if (diag.partial) {
    lines.push(`- 内核状态: 未采集（旧版桥接降级，以下仅含前端已知字段；pendingFollowUps=${diag.pendingFollowUpCount}）`)
  } else {
    lines.push(`- 内核状态: flowNode=\`${diag.flowNode ?? 'none'}\`, sessionConnected=${diag.sessionConnected}, launchHandle=${diag.launchHandleActive}, pendingRetry=${diag.hasPendingRetry}, pendingPerms=${diag.pendingPermissionCount}, pendingFollowUps=${diag.pendingFollowUpCount}`)
  }

  if (diag.pipelineOps.length) {
    lines.push(`- Pipeline 在途账本 (${diag.pipelineOps.length}): ${diag.pipelineOps.join(', ')}`)
  }
  if (diag.watchdog) {
    const w = diag.watchdog
    lines.push(`- 看门狗: idle=${formatRuntimeAge(w.idleMs)} / budget=${formatRuntimeAge(w.budgetMs)}${w.pausedReasons.length ? `, paused=[${w.pausedReasons.join(', ')}]` : ''}${w.openTools.length ? `, openTools=[${w.openTools.join(', ')}]` : ''}${w.anonymousTools > 0 ? `, anonymousTools=${w.anonymousTools}` : ''}`)
  }
  if (diag.backgroundWait?.tasks?.length) {
    lines.push(`- 后台等待 (${diag.backgroundWait.phase ?? 'post-turn'}, progress=${diag.backgroundWait.progress ?? 'unknown'}): ${diag.backgroundWait.tasks.map((t) => `${t.label}[${t.liveness ?? 'unknown'}]`).join('；')}`)
  }
  if (diag.activeChildren.length) {
    lines.push(`- 在途子单 (${diag.activeChildren.length}):`)
    for (const c of diag.activeChildren) {
      const age = c.phaseSince ? ` · ${formatRuntimeAge(Math.max(0, now - c.phaseSince))}` : ''
      lines.push(`  - [${c.kind}] ${c.title} (\`${c.id}\`) — ${c.status}${c.phaseLabel ? ` · ${c.phaseLabel}${age}` : ''}`)
    }
  }
  if (diag.monitors.length) {
    lines.push(`- 活跃监测器 (${diag.monitors.length}):`)
    for (const m of diag.monitors) {
      lines.push(`  - [${m.kind}] ${m.targetLabel || m.targetId}: liveness=${m.liveness}, progress=${m.progress}, elapsed=${formatRuntimeAge(m.elapsedMs)}, evidence=${m.evidenceKind}`)
    }
  }
  if (diag.runtimeStatus?.history?.length) {
    lines.push(`- 阶段轨迹 (最近 ${diag.runtimeStatus.history.length} 步):`)
    for (const step of diag.runtimeStatus.history) {
      const dur = formatRuntimeAge(Math.max(0, (step.endedAt ?? now) - step.startedAt))
      lines.push(`  - ${step.label} (\`${step.phase}\`) — ${dur}${step.endedAt ? '' : ' (当前)'}${step.detail ? `：${step.detail}` : ''}`)
    }
  }
  return lines.join('\n')
}

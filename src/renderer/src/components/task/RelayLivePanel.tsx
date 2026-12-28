/**
 * 运行中指导与施工控制面板（阶段 3–4，视觉基准 docs/plan/relay-live-preview.html）。
 *
 * 只在根任务视图挂载（挂载点：TaskDetailPage 的施工简报下方）；没有 relayProgress 的普通任务
 * 执行中同样挂载（精简态：仅紧急停止 + 指导），保证非持续施工任务也能指导与紧急停止；
 * 已停止 / 结束后仍可见既有逐人回执与待核实动作（控制按钮禁用）。
 * 职责边界：
 * - 施工控制：暂停 / 恢复 / 结束施工 / 紧急停止，全部经 tasks.relayCommand（IpcResult）下发，
 *   结束与紧急停止走 ui.confirm 危险确认；历史执行（终态 / 已收官 / 已停止）整块禁用。
 * - 消息与回执：用户指导（含逐人回执、撤回未送达）与队员上报（阻塞 / 发现）分开呈现；
 *   撤回经 action:'withdraw' + referenceId=消息 id。
 * - 外部动作：从 tasks 聚合当前顶层、同 Issue continuesFrom 上溯链与全部子孙的未决记录
 *   （unknown / inflight）；仅当前顶层（最新执行）可核实，核实未执行需二次确认「尝试已终止且
 *   不会迟到」，历史执行的动作只读展示。
 * - 资源：分模型耗时 / Token / 无进展消耗，缺字段显示「用量未知」；档案占用与连续无进展阶段
 *   进 summary；资源预警仅本地提示，不自动停止。
 * - 指导输入：折叠非常驻（避免重复输入框常驻占空间）。目标只含当前运行的队长 / 队员——
 *   成员用 effectiveDelegateOwner(child) 过滤归属当前 rootTask.runId 的子单，但 RelayTarget
 *   仍用 child.runId / child.requestSpanId；未运行（旧团队 / 已结束 / 排队）目标不出现。
 *   排队发送与停止并发送复用下方 TaskComposer 既有入口（完成后发送 / 立即发送，内容只发
 *   队长），面板不重复提供输入入口，避免误以为会发给队员。
 * 旧 preload 不支持施工控制时，保留草稿并提示用户重启。
 */
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  AlertOctagon, ChevronDown, PauseCircle, Play, ShieldAlert,
  Square, Undo2, Zap
} from 'lucide-react'
import { effectiveDelegateOwner } from '../../../../shared/dispatch-identity'
import type { RelayAction, RelayCommand, RelayTarget } from '../../../../shared/relay-live'
import type { Task } from '../../../../shared/types'
import { fmtTime, relayCommand } from '../../api'
import { isParkedQueued, PARKED_QUEUED_LABEL } from '../../labels'
import { ui } from '../../ui/interaction-center'
import { useTaskScopedState } from '../../hooks/taskDrafts'
import { buildRelayChain, formatRelayTrailStep, resolveRelayMetrics } from './missionTreeModel'
import './relay-live.css'

export interface RelayLivePanelProps {
  /** 根任务（接力链当前棒次的顶层任务） */
  rootTask: Task
  rootId: string
  /** 家族任务全集：用于列出当前队员（直属委派子单）与聚合外部动作 */
  tasks: readonly Task[]
  /** 与既有追问发送同源的刷新：待发送队列 / 事件流 */
  onSentFollowUp: () => void
  onRefreshEvents: () => Promise<unknown> | void
}

const PROGRESS_STATE_LABEL = {
  active: '施工中',
  paused: '已暂停',
  blocked: '受阻',
  finished: '已收官',
  stopped: '已停止'
} as const

const PROGRESS_STATE_TONE = {
  active: '',
  paused: 'is-warn',
  blocked: 'is-err',
  finished: 'is-ok',
  stopped: 'is-dim'
} as const

const GUARD_DECISION_LABEL = { continue: '继续施工', correct: '纠偏', pause: '已暂停' } as const

const RECEIPT_LABEL = {
  sending: '发送中',
  queued: '排队中',
  delivered: '已送达',
  failed: '送达失败',
  stale: '已过期',
  withdrawn: '已撤回',
  stopping: '停止中',
  stopped: '已停止'
} as const

const RECEIPT_TONE = {
  sending: 'is-warn',
  queued: 'is-warn',
  delivered: 'is-ok',
  failed: 'is-err',
  stale: 'is-err',
  withdrawn: 'is-dim',
  stopping: 'is-warn',
  stopped: 'is-dim'
} as const

const MESSAGE_ACTION_LABEL = {
  guide: '你的指导',
  pause: '暂停施工',
  resume: '恢复施工',
  end: '结束施工',
  emergency: '紧急停止',
  withdraw: '撤回指导',
  verify: '核实外部操作',
  blocker: '队员上报 · 阻塞',
  finding: '队员上报 · 发现'
} as const

const ACTION_STATE_LABEL = {
  inflight: '执行中',
  unknown: '结果未知 · 请核实远端后确认',
  confirmed: '已确认成功',
  not_executed: '已确认未执行'
} as const

const ACTION_STATE_TONE = {
  inflight: 'is-warn',
  unknown: 'is-err',
  confirmed: 'is-ok',
  not_executed: 'is-dim'
} as const

/** 每条施工控制指令唯一 id（一次操作一个，重放不会重复执行） */
function newCommandId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `rlc_${crypto.randomUUID()}`
  return `rlc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function formatDuration(ms?: number): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '耗时未知'
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.round(ms / 360_000) / 10} 小时`
}

function formatTokens(tokens?: number): string {
  return typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? tokens.toLocaleString() : '用量未知'
}

function formatBytes(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${Math.round(bytes / (1024 * 1024) * 10) / 10} MB`
}

/** 直属委派队员（排除脑内会议 / 咨询 / 办公室 / 调查会话，口径同 missionTreeModel） */
function isDirectDelegateMember(task: Task, rootId: string): boolean {
  return task.parentTaskId === rootId && !task.council && !task.consult && !task.officeAgentId
    && task.meetingTaskRole !== 'member' && task.meetingTaskRole !== 'investigation' && !task.investigation
}

/** 同 Issue continuesFrom 上溯链（不含自身，防环）：历史棒次的执行任务 */
function collectRelayAncestorTasks(task: Task, tasksById: Map<string, Task>): Task[] {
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
function collectDescendantTasks(roots: Task[], tasks: readonly Task[]): Task[] {
  const byParent = new Map<string, Task[]>()
  for (const item of tasks) {
    if (!item.parentTaskId) continue
    const list = byParent.get(item.parentTaskId) ?? []
    list.push(item)
    byParent.set(item.parentTaskId, list)
  }
  const out: Task[] = []
  const seen = new Set(roots.map(t => t.id))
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

interface GuideTargetOption {
  /** RelayTarget.taskId */
  taskId: string
  label: string
  /** 寻址目标自身运行：队长=rootTask.runId；队员=child.runId（owner 只用于过滤归属） */
  runId: string | null
  requestSpanId: string | null
}

interface RelayActionEntry {
  action: RelayAction
  /** 动作来源任务（当前棒次 / 子孙 / 历史棒次） */
  sourceLabel: string
  /** 仅当前顶层（最新执行）的未决动作可核实 */
  verifiable: boolean
}

/** 折叠区块：受控 open + onToggle 同步（默认收起次要信息） */
function RelayCollapse(props: {
  id: string
  className?: string
  defaultOpen: boolean
  summary: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(props.defaultOpen)
  return (
    <details
      className={props.className ? `relay-live-section ${props.className}` : 'relay-live-section'}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="relay-live-summary" id={`${props.id}-summary`}>
        <span className="relay-live-summary-text">{props.summary}</span>
        <ChevronDown size={13} className="relay-live-caret" aria-hidden="true" />
      </summary>
      <div className="relay-live-section-body" role="region" aria-labelledby={`${props.id}-summary`}>
        {props.children}
      </div>
    </details>
  )
}

function RelayLivePanelInner({ rootTask, rootId, tasks, onSentFollowUp, onRefreshEvents }: RelayLivePanelProps) {
  const progress = rootTask.relayProgress
  const guard = rootTask.relayGuard
  const resources = rootTask.relayResources
  const messages = rootTask.relayMessages ?? []

  // 操作防连点锁（同 useRelayActions：state 异步批量更新挡不住同帧连点，只有 ref 拦得住）
  const [opBusy, setOpBusy] = useState(false)
  const opBusyRef = useRef(false)
  const withOpLock = useCallback(async (work: () => Promise<void>) => {
    if (opBusyRef.current) return
    opBusyRef.current = true
    setOpBusy(true)
    try {
      await work()
    } finally {
      opBusyRef.current = false
      setOpBusy(false)
    }
  }, [])

  // 指导草稿与本地偏好按任务分槽：切任务即作废，不串味也不残留（陈旧草稿另由 expected CAS 兜底）
  const address = JSON.stringify([rootId, rootTask.runId, rootTask.requestSpanId, progress?.requirementVersion,
    tasks.filter(t => t.parentTaskId === rootId && t.status === 'running' && effectiveDelegateOwner(t) === rootTask.runId)
      .map(t => [t.id, t.runId, t.requestSpanId]).sort()])
  const [guideDraft, setGuideDraft] = useTaskScopedState(rootId, '')
  const [draftAddress, setDraftAddress] = useTaskScopedState(rootId, '')
  const [resourceWarn, setResourceWarn] = useTaskScopedState(rootId, false)
  // 目标勾选覆写：新出现的成员按默认值浮出，用户手动改过的保持不变
  const [targetOverrides, setTargetOverrides] = useTaskScopedState<Record<string, boolean>>(address, {})

  const running = rootTask.status === 'running'
  const queued = rootTask.status === 'queued'
  const latest = !rootTask.deliveryTransferToTaskId && !tasks.some(t => t.continuesFrom === rootId &&
    (t.status !== 'cancelled' || t.relayControl === 'pause' || t.relayControl === 'stop'))
  const executionLive = latest && (running || queued)
  const controlLive = (latest && rootTask.relayControl === 'pause') || Boolean(progress
    && (progress.state === 'active' || progress.state === 'paused' || progress.state === 'blocked')
    && latest && (executionLive || progress.state === 'paused'))

  /** 顶层 Target：指导 / 控制指令的寻址与 expected CAS 口径（runId / requestSpanId 缺省 null） */
  const topTarget = useMemo<RelayTarget>(() => ({
    taskId: rootId,
    runId: rootTask.runId ?? null,
    requestSpanId: rootTask.requestSpanId ?? null
  }), [rootId, rootTask.runId, rootTask.requestSpanId])
  const requirementVersion = progress?.requirementVersion ?? 1

  /**
   * 指导对象：只含当前运行的队长 / 队员，未运行目标不出现。
   * effectiveDelegateOwner(child) 仅用于过滤「是否归属当前 rootTask.runId」的成员；
   * RelayTarget 一律用 child 自身 runId / requestSpanId，绝不用 owner run 替代。
   */
  const guideTargets = useMemo<GuideTargetOption[]>(() => {
    const list: GuideTargetOption[] = []
    if (!latest || rootTask.relayControl === 'pause' || rootTask.relayControl === 'stop') return list
    if (running) {
      list.push({
        taskId: rootId,
        label: '队长',
        runId: rootTask.runId ?? null,
        requestSpanId: rootTask.requestSpanId ?? null
      })
    }
    if (rootTask.runId) {
      for (const task of tasks) {
        if (!isDirectDelegateMember(task, rootId)) continue
        if (task.status !== 'running') continue
        if (effectiveDelegateOwner(task) !== rootTask.runId) continue
        list.push({
          taskId: task.id,
          label: task.title || task.agentId || '队员',
          runId: task.runId ?? null,
          requestSpanId: task.requestSpanId ?? null
        })
      }
    }
    return list
  }, [latest, queued, rootId, rootTask.relayControl, rootTask.requestSpanId, rootTask.runId, running, tasks])

  const selectedTargets = useMemo(
    () => guideTargets.filter((target) => targetOverrides[target.taskId] ?? true),
    [guideTargets, targetOverrides]
  )

  /** 回执里的 taskId → 展示名（队长 / 队员标题；未知 id 原样展示） */
  const targetNames = useMemo(() => {
    const map = new Map<string, string>()
    map.set(rootId, '队长')
    for (const task of tasks) {
      if (isDirectDelegateMember(task, rootId)) map.set(task.id, task.title || task.agentId || '队员')
    }
    return map
  }, [rootId, tasks])

  /**
   * 外部动作跨任务聚合：当前顶层 + 全部子孙 + continuesFrom 上溯链的未决记录
   * （unknown / inflight）；已确认成功的动作只读取回执，不重复进列表。
   */
  const pendingActions = useMemo<RelayActionEntry[]>(() => {
    const tasksById = new Map(tasks.map((task) => [task.id, task]))
    const roots = [rootTask, ...collectRelayAncestorTasks(rootTask, tasksById)]
    const scope = [...roots, ...collectDescendantTasks(roots, tasks)]
    const seen = new Set<string>()
    const entries: RelayActionEntry[] = []
    for (const task of scope) {
      for (const action of task.relayActions ?? []) {
        if (action.state !== 'unknown' && action.state !== 'inflight') continue
        if (seen.has(action.id)) continue
        seen.add(action.id)
        entries.push({
          action,
          sourceLabel: task.id === rootId ? (task.title || '当前棒次') : (task.title || task.id),
          verifiable: latest && (action.state === 'unknown' || task.status !== 'running')
        })
      }
    }
    return entries
  }, [latest, rootId, rootTask, tasks])
  const verifiableUnknownCount = pendingActions.filter((entry) => entry.verifiable).length

  // 受理只说明宿主已登记，实际送达看逐人回执。
  const issueRelayCommand = useCallback(async (
    partial: Omit<RelayCommand, 'id' | 'taskId' | 'runId' | 'requestSpanId' | 'requirementVersion'>
  ): Promise<boolean> => {
    const command: RelayCommand = { ...topTarget, id: newCommandId(), requirementVersion, ...partial }
    try {
      const res = await relayCommand(command)
      if (!res.ok) {
        ui.toast.error(`施工控制指令未受理：${res.error ?? '当前环境暂不支持，请重启应用加载新版组件'}`)
        return false
      }
      if (res.warning) ui.toast.info(res.warning)
      return true
    } catch (error) {
      ui.toast.error(`施工控制指令失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }, [requirementVersion, topTarget])

  const relays = useMemo(() => buildRelayChain(rootTask, tasks), [rootTask, tasks])
  const metrics = useMemo(() => resolveRelayMetrics(rootTask, relays), [relays, rootTask])
  const hasRelayContext = Boolean(progress) || relays.length > 1 || rootTask.continuousRelay === true || rootTask.relayMode === 'context' || Boolean(rootTask.transfer)
  const isParked = isParkedQueued(rootTask)
  const isContextEntry = rootTask.relayMode === 'context' && !rootTask.transfer
  const isParkedContext = isParked && isContextEntry

  // ---- 施工控制 ----
  const paused = rootTask.relayControl === 'pause' || (progress?.state === 'paused' && !isParked)
  const handlePauseResume = () => withOpLock(async () => {
    const ok = await issueRelayCommand({ action: paused ? 'resume' : 'pause' })
    if (ok) {
      ui.toast.info(paused ? '已请求恢复施工，恢复前将复核现场与最新要求' : '已请求暂停，将在安全执行点停下并保留断点')
      void onRefreshEvents()
    }
  })
  const handleEnd = () => withOpLock(async () => {
    const confirmed = await ui.confirm({
      title: '结束施工',
      body: '将通知队长在安全点收尾当前阶段施工。结束后不会自行恢复，需要重新发起接力或追问。',
      confirmText: '结束施工'
    })
    if (!confirmed) return
    const ok = await issueRelayCommand({ action: 'end' })
    if (ok) {
      ui.toast.info('已请求结束施工')
      void onRefreshEvents()
    }
  })
  const handleEmergency = () => withOpLock(async () => {
    const confirmed = await ui.confirm({
      title: '紧急停止',
      danger: true,
      body: '将立即阻止新派单、接力与重试，并逐项停止仍在运行的工作；无法立即停止的项会单独报告。',
      confirmText: '紧急停止'
    })
    if (!confirmed) return
    const ok = await issueRelayCommand({ action: 'emergency' })
    if (ok) {
      ui.toast.info('已请求紧急停止')
      void onRefreshEvents()
    }
  })

  // ---- 消息回执：撤回未送达指导 ----
  const pendingDeliveries = messages.filter((message) =>
    message.receipts.some((receipt) => receipt.state === 'queued'))
  const userMessages = messages.filter((message) => message.action !== 'blocker' && message.action !== 'finding')
  const memberReports = messages.filter((message) => message.action === 'blocker' || message.action === 'finding')
  const handleWithdraw = (messageId: string) => withOpLock(async () => {
    const ok = await issueRelayCommand({ action: 'withdraw', referenceId: messageId })
    if (ok) {
      ui.toast.info('已请求撤回未送达的指导')
      void onRefreshEvents()
    }
  })

  // ---- 外部动作核实（仅当前顶层可核实） ----
  const handleVerify = (actionId: string, outcome: 'confirmed' | 'not_executed') => withOpLock(async () => {
    if (outcome === 'not_executed') {
      // 显式提示后果：尝试按未执行终止，不再接受迟到回执
      const confirmed = await ui.confirm({
        title: '确认未执行',
        danger: true,
        body: '确认后本次尝试视为已终止，不会迟到、也不再等待迟到回执；若远端稍后出现实际结果，请重新人工核实并另行处置。',
        confirmText: '确认未执行'
      })
      if (!confirmed) return
    }
    const ok = await issueRelayCommand({ action: 'verify', referenceId: actionId, outcome })
    if (ok) {
      ui.toast.success(outcome === 'confirmed' ? '已记录：该操作确认成功' : '已记录：该操作确认未执行，尝试已终止')
      void onRefreshEvents()
    }
  })

  // ---- 指导输入（折叠非常驻） ----
  const draft = guideDraft.trim()
  const needsConfirmation = !!draft && draftAddress !== address
  const guideGate = running && latest && !needsConfirmation
    ? { ok: true, reason: '' }
    : { ok: false, reason: needsConfirmation ? '请重新确认对象和草稿' : queued ? '任务尚未开始执行，请等待运行或改用下方排队发送' : '当前没有进行中的施工' }

  const handleGuideNow = () => withOpLock(async () => {
    if (!draft || !guideGate.ok || selectedTargets.length === 0) return
    // guide 必须显式 targets；逐人回执 / 排队降级由宿主写回 relayMessages
    const ok = await issueRelayCommand({
      action: 'guide',
      content: draft,
      targets: selectedTargets.map((target) => ({
        taskId: target.taskId,
        runId: target.runId,
        requestSpanId: target.requestSpanId
      }))
    })
    if (ok) {
      setGuideDraft('')
      ui.toast.info('指导已受理，将在安全执行点送达')
      void onRefreshEvents()
    }
  })

  const archiveText = formatBytes(resources?.archiveBytes)
  const idleStages = resources?.idleStages ?? 0
  const hasIdleUsage = Boolean(resources?.models.some((model) =>
    (typeof model.idleMs === 'number' && model.idleMs > 0) || (typeof model.idleTokens === 'number' && model.idleTokens > 0)))
  const warnModels = resourceWarn && resources
    ? resources.models.filter((model) =>
      (typeof model.idleMs === 'number' && model.idleMs > 0)
      || (typeof model.idleTokens === 'number' && model.idleTokens > 0)
      || typeof model.tokens !== 'number')
    : []

  const stateTag = isParked
    ? { label: PARKED_QUEUED_LABEL, tone: 'is-warn' }
    : progress
      ? { label: PROGRESS_STATE_LABEL[progress.state], tone: PROGRESS_STATE_TONE[progress.state] }
      : running
        ? { label: '运行中', tone: '' }
        : queued
          ? { label: '排队中', tone: 'is-warn' }
          : { label: '已结束', tone: 'is-dim' }

  const sessionMetaText = hasRelayContext
    ? [
        metrics.sessionIndex != null ? `会话 ${metrics.sessionIndex}` : '',
        metrics.handoffCount != null ? `已接力 ${metrics.handoffCount} 次` : ''
      ].filter(Boolean).join(' · ')
    : ''
  const contextDetail = progress?.nextStep || progress?.latestEvidence || progress?.reason || rootTask.handoff?.trim().split(/\r?\n/)[0] || ''
  const parkedHint = isParked && (rootTask.continuesFrom || isContextEntry || rootTask.transfer)
    ? (isContextEntry || rootTask.transfer
      ? '保留当前阶段和最新要求，启动后先核对工作区与未决交付。'
      : '保留最新要求，启动后先核对工作区与未决交付。')
    : ''
  const contextNoteText = isParkedContext
    ? `第 ${metrics.stage} 阶段${sessionMetaText ? ` · ${sessionMetaText}` : ''}`
    : isContextEntry
      ? `同阶段续做${contextDetail ? ` · ${contextDetail}` : ''}`
      : rootTask.transfer
        ? `队长转接 · ${rootTask.transfer.fromAgentName || rootTask.transfer.fromBackend} → ${rootTask.transfer.toAgentName || rootTask.transfer.toBackend}`
        : ''
  const stageTrailText = metrics.stageEntries.length > 1
    ? metrics.stageEntries.map(formatRelayTrailStep).join('　→　')
    : ''

  return (
    <section className="relay-live" aria-label="运行中指导与施工控制">
      <div className="relay-live-head">
        {isParkedContext ? (
          <b className="relay-live-stage">同阶段续做</b>
        ) : hasRelayContext ? (
          <b className="relay-live-stage">第 {metrics.stage} 阶段</b>
        ) : (
          <b className="relay-live-stage">施工控制</b>
        )}
        <span className={`relay-live-tag ${stateTag.tone}`}>{stateTag.label}</span>
        {!isParkedContext && sessionMetaText && (
          <small className="relay-live-meta">{sessionMetaText}</small>
        )}
        <span className="relay-live-head-spacer" />
        <div className="relay-live-controls">
        {paused && controlLive ? (
          <button
            type="button"
            className="relay-live-btn"
            disabled={opBusy}
            title="恢复施工：恢复前将复核现场与最新要求"
            onClick={() => { void handlePauseResume() }}
          >
            <Play size={12} aria-hidden="true" /> 恢复施工
          </button>
        ) : progress ? (
          <button
            type="button"
            className="relay-live-btn"
            disabled={opBusy || !controlLive || !running || paused}
            title={!controlLive
              ? '当前没有可暂停的进行中施工'
              : paused
                ? '施工已处于暂停态'
                : running ? '暂停施工：在安全执行点停下并保留断点' : '任务尚未开始执行，无可暂停的运行'}
            onClick={() => { void handlePauseResume() }}
          >
            <PauseCircle size={12} aria-hidden="true" /> 暂停
          </button>
        ) : null}
        {progress && (
          <button
            type="button"
            className="relay-live-btn"
            disabled={opBusy || !controlLive}
            title={controlLive ? '通知队长在安全点收尾当前阶段施工' : '当前没有进行中的施工'}
            onClick={() => { void handleEnd() }}
          >
            <Square size={12} aria-hidden="true" /> 结束施工
          </button>
        )}
        <button
          type="button"
          className="relay-live-btn is-danger"
          disabled={opBusy || !executionLive}
          title={executionLive ? '立即阻止新派单、接力与重试' : '当前没有进行中的施工'}
          onClick={() => { void handleEmergency() }}
        >
          <AlertOctagon size={12} aria-hidden="true" /> 紧急停止
        </button>
        </div>
      </div>

      {guard && (
        <div className={`relay-live-guard ${guard.decision === 'continue' ? '' : guard.decision === 'correct' ? 'is-warn' : 'is-err'}`}>
          <ShieldAlert size={12} aria-hidden="true" />
          <span>防空转 · {GUARD_DECISION_LABEL[guard.decision]}：{guard.reason}</span>
        </div>
      )}

      {(contextNoteText || parkedHint || stageTrailText) && (
        <div className="relay-live-context">
          {contextNoteText && <p className="relay-live-context-note">{contextNoteText}</p>}
          {parkedHint && <div className="relay-live-context-trail">{parkedHint}</div>}
          {stageTrailText && <div className="relay-live-context-trail">{stageTrailText}</div>}
        </div>
      )}

      <div className="relay-live-scroll">
        {messages.length > 0 && <RelayCollapse
          id="relay-live-messages"
          defaultOpen={pendingDeliveries.length > 0 || memberReports.length > 0}
          summary={<>消息与回执{pendingDeliveries.length > 0 ? ` · ${pendingDeliveries.length} 条待送达` : ''}</>}
        >
          {userMessages.map((message) => {
            const withdrawable = latest && message.action === 'guide' && message.receipts.some(r => !['withdrawn', 'delivered'].includes(r.state))
            return (
              <div className="relay-live-msg" key={message.id}>
                <div className="relay-live-msg-head">
                  <b>{MESSAGE_ACTION_LABEL[message.action] ?? '施工操作'}</b>
                  <span className="relay-live-msg-time">{fmtTime(message.at)}</span>
                  {withdrawable && (
                    <button
                      type="button"
                      className="relay-live-btn is-small"
                      disabled={opBusy}
                      title="撤回尚未送达的指导（已送达的回执不可撤回）"
                      onClick={() => { void handleWithdraw(message.id) }}
                    >
                      <Undo2 size={11} aria-hidden="true" /> 撤回待送达
                    </button>
                  )}
                </div>
                {message.content && <p className="relay-live-msg-content">{message.content}</p>}
                {message.receipts.length > 0 && (
                  <div className="relay-live-receipts">
                    {message.receipts.map((receipt, index) => (
                      <span
                        key={`${receipt.taskId}:${receipt.at}:${index}`}
                        className={`relay-live-receipt ${RECEIPT_TONE[receipt.state]}`}
                      >
                        {targetNames.get(receipt.taskId) ?? receipt.taskId} · {RECEIPT_LABEL[receipt.state]}
                        {receipt.detail ? `，${receipt.detail}` : ''}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )
          })}
          {memberReports.map((message) => (
            <div className="relay-live-msg is-report" key={message.id}>
              <div className="relay-live-msg-head">
                <b>{MESSAGE_ACTION_LABEL[message.action]}</b>
                <small>{targetNames.get(message.taskId) ?? message.taskId}</small>
                <span className="relay-live-msg-time">{fmtTime(message.at)}</span>
              </div>
              {message.content && <p className="relay-live-msg-content">{message.content}</p>}
            </div>
          ))}
        </RelayCollapse>}

        {resources && (
          <RelayCollapse
            id="relay-live-resources"
            defaultOpen={false}
            summary={<>资源{warnModels.length > 0 ? ' · 已触发消耗预警' : ''}{archiveText ? ` · 档案 ${archiveText}` : ''}{idleStages > 0 ? ` · 连续 ${idleStages} 阶段无进展` : ''}</>}
          >
            {resources.models.map((model) => {
              const warned = warnModels.includes(model)
              return (
                <p className={`relay-live-res-row${warned ? ' is-warned' : ''}`} key={model.model}>
                  <b>{model.model}</b>
                  <span>{formatDuration(model.durationMs)}</span>
                  <span>{formatTokens(model.tokens)}{model.tokens == null ? '' : ' Token'}</span>
                  {hasIdleUsage && (typeof model.idleMs === 'number' || typeof model.idleTokens === 'number') && (
                    <small>无进展消耗 {formatDuration(model.idleMs)} · {formatTokens(model.idleTokens)} Token</small>
                  )}
                  {warned && <small className="relay-live-res-warn">用量异常，请留意</small>}
                </p>
              )
            })}
            <label className="relay-live-res-warn-toggle">
              <input
                type="checkbox"
                checked={resourceWarn}
                onChange={(event) => setResourceWarn(event.currentTarget.checked)}
              />
              资源预警（仅本地提示，不自动停止施工）
            </label>
          </RelayCollapse>
        )}

        {pendingActions.length > 0 && <RelayCollapse
          id="relay-live-actions"
          defaultOpen={verifiableUnknownCount > 0}
          className={pendingActions.length > 0 ? 'is-danger' : undefined}
          summary={<>待核实的外部操作{verifiableUnknownCount > 0 ? ` · ${verifiableUnknownCount}` : ''}</>}
        >
          {pendingActions.map(({ action, sourceLabel, verifiable }) => (
            <div className="relay-live-action" key={action.id}>
              <div className="relay-live-row">
                <b>{action.kind}</b>
                <span title={action.target}>{action.target.startsWith('sha256:') ? '目标摘要 ' + action.target.slice(7, 19) : action.target}</span>
                <small>{fmtTime(action.at)}</small>
                {action.scope && <small title={action.scope}>{action.scope.startsWith('sha256:') ? '范围摘要 ' + action.scope.slice(7, 19) : action.scope}</small>}
                <small>来源：{sourceLabel}</small>
              </div>
              {verifiable ? (
                <div className="relay-live-row">
                  <span className={`relay-live-receipt ${ACTION_STATE_TONE[action.state]}`}>{ACTION_STATE_LABEL[action.state]}</span>
                  <button
                    type="button"
                    className="relay-live-btn is-small"
                    disabled={opBusy}
                    title="核实目标系统确认成功后勾选"
                    onClick={() => { void handleVerify(action.id, 'confirmed') }}
                  >
                    已确认成功
                  </button>
                  <button
                    type="button"
                    className="relay-live-btn is-small"
                    disabled={opBusy}
                    title="核实后确认该操作未实际执行（需二次确认）"
                    onClick={() => { void handleVerify(action.id, 'not_executed') }}
                  >
                    确认未执行
                  </button>
                </div>
              ) : action.state === 'unknown' ? (
                <div className="relay-live-row">
                  <span className="relay-live-receipt is-err">结果未知 · 请前往最新执行核实</span>
                  <small>历史执行无核实权限</small>
                </div>
              ) : (
                <div className="relay-live-row">
                  <span className={`relay-live-receipt ${ACTION_STATE_TONE[action.state]}`}>{ACTION_STATE_LABEL[action.state]}</span>
                  {action.receipt && <small>回执：{action.receipt}</small>}
                </div>
              )}
            </div>
          ))}
        </RelayCollapse>}
      </div>

      {guideTargets.length > 0 && (
        <RelayCollapse
          id="relay-live-guide"
          className="relay-live-guide"
          defaultOpen={false}
          summary={<>追加指导（安全执行点送达）{selectedTargets.length > 0 ? ` · 已选 ${selectedTargets.length} 个对象` : ''}</>}
        >
          <div className="relay-live-targets" role="group" aria-label="选择指导对象">
            {guideTargets.map((target) => (
              <label key={target.taskId} className="relay-live-target">
                <input
                  type="checkbox"
                  checked={targetOverrides[target.taskId] ?? true}
                  disabled={opBusy}
                  onChange={(event) => {
                    // state 更新器晚于事件派发执行，届时 currentTarget 已置空，先取值再进 updater
                    const checked = event.currentTarget.checked
                    setTargetOverrides((current) => ({ ...current, [target.taskId]: checked }))
                  }}
                />
                <span>{target.label}</span>
              </label>
            ))}
            <small className="relay-live-targets-hint">仅当前运行中的目标可选</small>
          </div>
          <textarea
            className="relay-live-input"
            aria-label="追加要求"
            placeholder="向所选目标追加要求…"
            rows={2}
            value={guideDraft}
            disabled={opBusy}
            onChange={(event) => { setGuideDraft(event.currentTarget.value); setDraftAddress(address) }}
          />
          {needsConfirmation && (
            <button type="button" className="relay-live-btn" onClick={() => setDraftAddress(address)}>
              运行或需求已变化，确认当前对象和草稿
            </button>
          )}
          <div className="relay-live-guide-actions">
            <button
              type="button"
              className="relay-live-btn is-primary"
              disabled={opBusy || !draft || !guideGate.ok || selectedTargets.length === 0}
              title={!guideGate.ok
                ? guideGate.reason
                : selectedTargets.length === 0 ? '请至少选择一位指导对象' : '在后端支持的安全执行点送达所选目标'}
              onClick={() => { void handleGuideNow() }}
            >
              <Zap size={12} aria-hidden="true" /> 立即指导
            </button>
          </div>
          <small className="relay-live-hint">
            下方「完成后发送」和「停止并发送」仅发给队长。
          </small>
        </RelayCollapse>
      )}
    </section>
  )
}

/** 面板按任务换代重挂载：区块折叠态与本地偏好回到初始值，不跨任务残留 */
export const RelayLivePanel = memo(function RelayLivePanel(props: RelayLivePanelProps) {
  return <RelayLivePanelInner key={props.rootId} {...props} />
})

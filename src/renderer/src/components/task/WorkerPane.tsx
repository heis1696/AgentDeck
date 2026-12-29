/**
 * R3 契约：<WorkerPane taskId={id} tasks={tasks} onOpen={onSelect} /> 为 Dock 内紧凑详情。
 * tasks 由宿主持续传入最新列表；内部按 taskId 订阅 useTaskEvents/useTurnModel，切换任务重建订阅。
 * onOpen(id) 仅在「打开完整详情」按钮触发；唯一运行操作是「停止」打断（running/queued 可用，
 * 经 InterruptDialog 收集可空回执，回灌领队）；无追问/回退操作，待审批工具请求就地处理。最终回复
 * 本身就在时间线末尾，不再额外挂底部执行结果区（反馈二轮7）。
 * 样式依赖 polish/dock.css；独立使用时回退按钮由 CSS 隐藏且回调为空操作。
 *
 * 本轮升级（密度 / 运行反馈 / 长内容阅读）：页头收成两行（标题 + 只读元信息行），
 * 执行中显示不定量进度檐与实时用时；回合数/tokens/最近事件时间一次看全。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Clock, ExternalLink, RefreshCw, Square } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { fmtTime, fmtTokens } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { ui } from '../../ui/interaction-center'
import { taskService } from '../../task-service'
import { TASK_STATUS_LABELS, taskDisplayStatusLabel } from '../../labels'
import { useTaskEvents } from '../../hooks/useTaskEvents'
import { useTurnTimeline } from '../../hooks/turnModel'
import { scrollElementTo } from '../../ui/motion'
import { FOLLOW_EPSILON, TurnTimeline } from './TurnTimeline'
import { BackgroundWaitBanner } from './BackgroundWaitBanner'
import { permissionKey } from '../../../../shared/permission'
import { PermissionPrompt } from './PermissionPrompt'
import { InterruptDialog } from './InterruptDialog'
import { ContextWindowBadge } from './ContextWindowMonitor'
import { resolveWorkerExecution, type WorkerExecution } from './workerExecution'

export type { WorkerExecution } from './workerExecution'

export interface WorkerPaneProps {
  taskId: string
  tasks: Task[]
  onOpen: (id: string) => void
  readOnly?: boolean
  dockRootId?: string
  execution?: WorkerExecution
}
const noRewind = () => {}

export function WorkerPane({ taskId, tasks, onOpen, readOnly = false, dockRootId, execution }: WorkerPaneProps) {
  const task = tasks.find((item) => item.id === taskId)
  if (!task) return <div className="worker-pane worker-pane-empty" role="status">找不到该子任务，可能已删除。</div>
  const key = readOnly ? `${taskId}:${execution?.runId ?? 'unlocated'}:${execution?.turnId ?? 'run'}` : taskId
  return <WorkerDetail key={key} task={task} onOpen={onOpen} readOnly={readOnly} dockRootId={dockRootId} execution={execution} />
}

function WorkerDetail({ task, onOpen, readOnly, dockRootId, execution }: { task: Task; onOpen: (id: string) => void; readOnly: boolean; dockRootId?: string; execution?: WorkerExecution }) {
  const { events: taskEvents, permission, permissionCount, permissionBusy, permissionError, permissionNotice, refreshPermissions, answerPermission } = useTaskEvents(task.id)
  const executionView = useMemo(() => (readOnly ? resolveWorkerExecution(taskEvents, execution) : null), [readOnly, taskEvents, execution])
  const events = readOnly ? executionView!.events : taskEvents
  const { turns, detachedMonitors } = useTurnTimeline(events, readOnly ? '' : task.prompt, { dedupeXmlDelegates: task.delegationTransport !== 'mcp' })
  const logRef = useRef<HTMLDivElement>(null)
  const followRef = useRef(true)
  const navFrameRef = useRef(0)
  const [following, setFollowing] = useState(true)
  const [activeNav, setActiveNav] = useState(0)
  // 打断（唯一运行操作）：回执对话框 + 提交 busy；失败走既有 toast 通道
  const [interrupting, setInterrupting] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const [retryBusy, setRetryBusy] = useState(false)
  const rerun = async () => {
    setRetryBusy(true)
    try {
      const result = await taskService.retry(task.id)
      if (!result.ok && result.error) ui.toast.error(result.error)
    } catch (e) {
      ui.toast.error(e instanceof Error ? e.message : String(e))
    } finally { setRetryBusy(false) }
  }
  const confirmInterrupt = async (reason: string) => {
    setStopBusy(true)
    try {
      // 空串也按用户打断提交（主进程记「未填写原因」）；undefined 才是系统取消不打标
      const result = await taskService.cancel(task.id, reason.trim() ? reason : '')
      if (!result.ok && result.error) ui.toast.error(result.error)
      else if (result.warning) ui.toast.error(result.warning)
    } catch (e) {
      ui.toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setStopBusy(false)
      setInterrupting(false)
    }
  }
  // 后台任务等待：Dock 内一键跳过子单的孤儿后台等待或收起失管提示（带动作与快照守卫防跨运行误触）
  const [bgCompleteBusy, setBgCompleteBusy] = useState(false)
  const handleCompleteBgWait = async () => {
    if (bgCompleteBusy) return
    const wait = task.backgroundWait
    if (!wait) return
    const opts = {
      action: (wait.phase === 'orphaned' ? 'dismiss-orphaned' : 'skip') as 'dismiss-orphaned' | 'skip',
      ...(task.runId ? { runId: task.runId } : {}),
      since: wait.since
    }
    setBgCompleteBusy(true)
    try {
      const result = await taskService.completeBackgroundWait(task.id, opts)
      if (!result.ok && result.error) ui.toast.error(result.error)
    } catch (e) {
      ui.toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBgCompleteBusy(false)
    }
  }
  useEffect(() => () => {
    if (navFrameRef.current) {
      cancelAnimationFrame(navFrameRef.current)
      navFrameRef.current = 0
    }
  }, [])
  // 贴底跟随是宿主状态：只有用户在底部时才自动滚到流式末尾（审查项 2）
  const syncFollowing = () => {
    const log = logRef.current
    if (!log) return
    const next = log.scrollHeight - log.scrollTop - log.clientHeight < FOLLOW_EPSILON
    followRef.current = next
    setFollowing((current) => (current === next ? current : next))
  }
  useEffect(() => {
    const log = logRef.current
    if (log && followRef.current) { log.scrollTop = log.scrollHeight; setActiveNav(Math.max(0, turns.length - 1)) }
  }, [events, turns.length])
  const onScroll = () => {
    const log = logRef.current
    if (!log) return
    syncFollowing()
    if (navFrameRef.current) return
    navFrameRef.current = requestAnimationFrame(() => {
      navFrameRef.current = 0
      const currentLog = logRef.current
      if (!currentLog) return
      if (followRef.current) {
        setActiveNav(Math.max(0, turns.length - 1))
        return
      }
      // 窗口化后 .turn 只含最近 N 个回合：高亮索引取 data-turn-idx（全局回合号），不数 DOM 序
      const nodes = currentLog.querySelectorAll<HTMLElement>('[data-turn-idx]')
      let active = nodes.length ? Number(nodes[0].dataset.turnIdx ?? '0') : 0
      const top = currentLog.getBoundingClientRect().top
      nodes.forEach((node) => { if (node.getBoundingClientRect().top - top <= 70) active = Number(node.dataset.turnIdx ?? '0') })
      setActiveNav(active)
    })
  }
  /** 「回到最新」：滚到末尾并把跟随状态重新打开（滚动本身尊重 prefers-reduced-motion） */
  const followLatest = () => {
    const log = logRef.current
    followRef.current = true
    setFollowing(true)
    if (log) scrollElementTo(log, log.scrollHeight)
    setActiveNav(Math.max(0, turns.length - 1))
  }
  const navigate = (index: number) => {
    const log = logRef.current
    // 按全局回合号定位（#turn-<n>）：窗口化后 DOM 序号 ≠ 回合号；未渲染回合由
    // TurnTimeline 的 navigateTo 先扩窗再回调到这里，此时节点必已存在
    const target = log?.querySelector<HTMLElement>(`#turn-${index}`)
    if (!log || !target) return
    followRef.current = false
    setFollowing(false)
    scrollElementTo(log, Math.max(0, log.scrollTop + target.getBoundingClientRect().top - log.getBoundingClientRect().top - 8))
    setActiveNav(index)
  }
  const status = readOnly ? executionView?.status : task.status
  const startedAt = readOnly ? executionView?.startedAt : task.startedAt
  const endedAt = readOnly ? executionView?.endedAt : task.endedAt
  const lastEventAt = readOnly ? executionView?.lastEventAt ?? 0 : events.length ? events[events.length - 1].ts : 0
  const running = status === 'running'
  const effectiveEndedAt = readOnly
    ? (running ? undefined : (endedAt ?? lastEventAt ?? startedAt))
    : task.endedAt
  const timeTitle = readOnly
    ? startedAt ? `${fmtTime(startedAt)} → ${endedAt ? fmtTime(endedAt) : status === 'running' ? '进行中' : lastEventAt ? fmtTime(lastEventAt) : '—'}` : '未开始'
    : task.startedAt ? `${fmtTime(task.startedAt)} → ${task.endedAt ? fmtTime(task.endedAt) : running ? '进行中' : '—'}` : '未开始'
  const state = readOnly
    ? status ? TASK_STATUS_LABELS[status] : '状态未记录'
    : taskDisplayStatusLabel(task)
  const stoppable = !readOnly && (running || task.status === 'queued')
  const bgWait = !readOnly && task.backgroundWait?.tasks?.length && (running || task.backgroundWait.phase === 'orphaned')
    ? task.backgroundWait
    : null
  const error = readOnly ? executionView?.error : task.error ? task.failure?.title ?? task.error : undefined
  return <section className={`worker-pane status-${status ?? 'unknown'}${running ? ' is-live' : ''}`} aria-label={readOnly ? '会议执行详情' : '子任务详情'}>
    <header className="worker-pane-header">
      <div className="worker-pane-title">
        <h2 title={task.title}>{task.title}</h2>
        {stoppable && <button type="button" className="btn danger worker-pane-stop" disabled={stopBusy} onClick={() => setInterrupting(true)} title="打断该队员任务（可附回执）"><Square size={12} aria-hidden="true" /><span className="worker-pane-stop-text">停止</span></button>}
        {!readOnly && (task.status === 'failed' || task.status === 'cancelled') && <button type="button" className="btn worker-pane-retry" disabled={retryBusy} onClick={() => void rerun()} title={task.meetingTaskRole === 'container' ? '从会议失败处继续：保留发言、上下文与成员会话（不是从头开始）' : task.meetingTaskRole === 'member' ? '会议成员执行由会议驱动，请在会议页继续' : '重新运行本执行'}><RefreshCw size={12} aria-hidden="true" /><span className="worker-pane-retry-text">{task.meetingTaskRole === 'container' ? '从失败处继续' : '重新运行'}</span></button>}
        {!readOnly && <button type="button" onClick={() => onOpen(task.id)} title="打开完整详情" aria-label="打开子任务完整详情"><ExternalLink size={14} aria-hidden="true" /><span className="worker-pane-open-text">完整详情</span></button>}
      </div>
      <div className="worker-pane-meta">
        <span className={`status-chip status-${status ?? 'unknown'}`}><span className={`dot dot-${status ?? 'unknown'}`} aria-hidden="true" />{state}</span>
        {readOnly && executionView?.locatable && <span className="worker-pane-item" title={execution!.turnId ? `Run ${execution!.runId} · Turn ${execution!.turnId}` : `Run ${execution!.runId}`}>{execution!.turnId ? `Run ${execution!.runId} · Turn ${execution!.turnId}` : `Run ${execution!.runId}`}</span>}
        <span className="worker-pane-backend">{task.backend}</span>
        <span className="worker-pane-item" title={timeTitle}><Clock size={11} aria-hidden="true" /> <ElapsedTime startedAt={startedAt} endedAt={effectiveEndedAt} running={running} /></span>
        <span className="worker-pane-item">{turns.length} 回合</span>
        {!readOnly && task.contextUsage && <ContextWindowBadge contextUsage={task.contextUsage} backend={task.backend} />}
        {!readOnly && task.usage && (() => {
          const io = (task.usage.inputTokens || 0) + (task.usage.outputTokens || 0)
          const total = Math.max(task.usage.totalTokens || 0, io)
          if (total <= 0) return null
          const tip = io > 0
            ? `输入 ${task.usage.inputTokens.toLocaleString()} · 输出 ${task.usage.outputTokens.toLocaleString()}${total > io ? ` · 总计 ${total.toLocaleString()}` : ''}`
            : `总计 ${total.toLocaleString()} tokens`
          return <span className="worker-pane-item" title={tip}>{fmtTokens(total)} tokens</span>
        })()}
        {lastEventAt > 0 && <span className="worker-pane-item">最近 {fmtTime(lastEventAt)}</span>}
        <span className="worker-pane-readonly">{readOnly ? '历史只读' : permission ? '等待审批' : '只读'}</span>
      </div>
      {running && <span className="worker-pane-progress" aria-hidden="true" />}
    </header>
    {error && <div className="worker-pane-error" role="status">{error}</div>}
    {bgWait && <BackgroundWaitBanner compact wait={bgWait} busy={bgCompleteBusy} onCompleteNow={() => void handleCompleteBgWait()} />}
    {!readOnly && permission && <PermissionPrompt key={permissionKey(permission)} permission={permission} busy={permissionBusy} onAnswer={(decision) => void answerPermission(decision)} />}
    {!readOnly && permission && permissionCount > 1 && <div className="data-state-banner" role="status">还有 {permissionCount - 1} 条待审批</div>}
    {!readOnly && permissionError && <div className="data-state-banner" role="alert"><span>{permissionError}</span><button type="button" className="btn" onClick={() => void refreshPermissions()}><RefreshCw size={13} /> 刷新审批</button></div>}
    {!readOnly && permissionNotice && <div className="data-state-banner" role="status">{permissionNotice}</div>}
    {readOnly && !executionView?.locatable && <div className="data-state-banner" role="status">未提供有效的 Run 标识，无法安全定位会议执行记录；为避免显示其他历史日志，已隐藏日志。</div>}
    {readOnly && executionView?.locatable && executionView.missingAssociationCount > 0 && <div className="data-state-banner" role="status">有 {executionView.missingAssociationCount} 条事件缺少可验证的执行关联，未纳入本次记录。</div>}
    {readOnly && executionView?.locatable && events.length === 0 && executionView.missingAssociationCount === 0 && <div className="data-state-banner" role="status">所选 Run/Turn 没有可验证的事件记录。</div>}
    {executionView?.locatable !== false && <div className="worker-pane-timeline"><TurnTimeline task={task} turns={turns} detachedMonitors={detachedMonitors} activeNav={activeNav} following={following} onFollowLatest={followLatest} onNavigate={navigate} onRewind={noRewind} logRef={logRef} onScroll={onScroll} dockRootId={dockRootId} snapshotOnly={readOnly} snapshotStatus={readOnly ? status : undefined} contextLabel={readOnly ? execution?.contextLabel : undefined} /></div>}
    {!readOnly && interrupting && <InterruptDialog title={task.title} busy={stopBusy} onConfirm={(reason) => void confirmInterrupt(reason)} onClose={() => setInterrupting(false)} />}
  </section>
}

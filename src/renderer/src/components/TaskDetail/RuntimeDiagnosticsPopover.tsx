// 实时运行态卡点诊断浮层：对齐 docs/preview/issue-runtime-status-v1.html，支持内核拉取、4步流水线、轨迹与安全快捷处置。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare, RefreshCw, X } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import {
  RUNTIME_STAGE_GROUPS,
  evaluateRuntimeSilence,
  formatRuntimeAge,
  formatRuntimeDiagnosticsMarkdown,
  getRuntimeStageMeta,
  stageGroupIndex,
  type RuntimeSilenceState,
  type TaskRuntimeDiagnostics,
  type TaskRuntimeStatus
} from '../../../../shared/runtime-status'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import { taskRuntimeDiagnostics } from '../../api'
import { isParkedQueued, isSuspendedRunning, suspendedDetailLabel } from '../../labels'
import { ui } from '../../ui/interaction-center'
import { useRuntimeChildren } from '../../hooks/useRuntimeStatus'
import type { ResolvedRunRailStage, RunRailActivity } from './useRunRailInfo'

const POLL_INTERVAL_MS = 3000

export interface RuntimeDiagnosticsPopoverProps {
  focusedTask: Task
  stage: ResolvedRunRailStage
  silenceState: RuntimeSilenceState
  silentMs: number
  stageElapsedMs: number
  now: number
  agentName?: string
  currentActivity: RunRailActivity | null
  activeChildren: Task[]
  focusedCouncils?: InnerCouncilRecord[]
  runningCouncil: InnerCouncilRecord | null
  focusedConsults?: ConsultRecord[]
  runningConsult: ConsultRecord | null
  bgWait: Task['backgroundWait'] | null
  bgCompleteBusy?: boolean
  onCompleteBgWait?: () => Promise<void> | void
  onStopTask?: () => void
  stopBusy?: boolean
  onFocusNode: (nodeId: string) => void
  pinConsultSplit: (consultId: string, parentTaskId: string, title: string) => void
  onClose: () => void
}

function resolveBadgeText(params: {
  suspended: boolean
  taskStatus: Task['status']
  parked: boolean
  silenceState: RuntimeSilenceState
  phase: string
  afterReply: boolean
}): { text: string; cls: string } {
  const { suspended, taskStatus, parked, silenceState, phase, afterReply } = params
  if (suspended) return { text: '已让出并发槽', cls: 'is-suspended' }
  if (taskStatus === 'queued') return { text: parked ? '等你启动' : '排队等待', cls: 'is-queued' }
  if (silenceState === 'stalled') {
    return { text: phase === 'background_wait' ? '疑似残留进程' : '疑似停滞', cls: 'is-stalled' }
  }
  if (silenceState === 'quiet') return { text: '静默偏久', cls: 'is-quiet' }
  return { text: afterReply ? '正常推进' : '进行中', cls: '' }
}

export function RuntimeDiagnosticsPopover({
  focusedTask,
  stage,
  silenceState,
  silentMs,
  stageElapsedMs,
  now,
  agentName,
  currentActivity,
  activeChildren: children,
  focusedCouncils = [],
  runningCouncil,
  focusedConsults = [],
  runningConsult,
  bgWait,
  bgCompleteBusy = false,
  onCompleteBgWait,
  onStopTask,
  stopBusy = false,
  onFocusNode,
  pinConsultSplit,
  onClose
}: RuntimeDiagnosticsPopoverProps) {
  const activeChildren = useRuntimeChildren(children)
  const [diagnostics, setDiagnostics] = useState<TaskRuntimeDiagnostics | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const seqRef = useRef(0)
  const inFlightRef = useRef<Promise<void> | null>(null)
  const manualPendingRef = useRef(0)

  const fetchDiagnostics = useCallback(async (silent: boolean) => {
    if (silent && inFlightRef.current) return
    const seq = ++seqRef.current
    if (!silent) {
      manualPendingRef.current += 1
      setRefreshing(true)
    }
    const job = (async () => {
      try {
        const next = await taskRuntimeDiagnostics(focusedTask.id)
        if (seq !== seqRef.current) return
        setDiagnostics(next)
      } catch {
        // 旧版 preload 或瞬间拉取失败静默降级，不打扰用户
      } finally {
        if (!silent) {
          manualPendingRef.current = Math.max(0, manualPendingRef.current - 1)
          if (manualPendingRef.current === 0) setRefreshing(false)
        }
      }
    })()
    inFlightRef.current = job
    try {
      await job
    } finally {
      if (inFlightRef.current === job) inFlightRef.current = null
    }
  }, [focusedTask.id])

  useEffect(() => {
    setDiagnostics(null)
    manualPendingRef.current = 0
    setRefreshing(false)
    void fetchDiagnostics(false)
    const timer = window.setInterval(() => {
      void fetchDiagnostics(true)
    }, POLL_INTERVAL_MS)
    return () => {
      seqRef.current++
      inFlightRef.current = null
      manualPendingRef.current = 0
      window.clearInterval(timer)
    }
  }, [fetchDiagnostics, focusedTask.runId])

  const matchedDiag = diagnostics
    && diagnostics.taskId === focusedTask.id
    && (!focusedTask.runId || !diagnostics.runId || diagnostics.runId === focusedTask.runId)
    ? diagnostics
    : null
  const suspended = isSuspendedRunning(focusedTask)
  const parked = isParkedQueued(focusedTask)

  // 若本地任务尚未带 runtimeStatus 而按需诊断拉回了最新运行态，补全展示信息
  const effectiveRt: TaskRuntimeStatus | undefined = useMemo(() => {
    if (focusedTask.runtimeStatus) return focusedTask.runtimeStatus
    if (matchedDiag?.runtimeStatus) return matchedDiag.runtimeStatus
    return {
      ...(focusedTask.runId ? { runId: focusedTask.runId } : {}),
      phase: stage.phase,
      group: stage.group,
      label: stage.label,
      ...(stage.detail ? { detail: stage.detail } : {}),
      since: stage.since,
      lastActivityAt: stage.lastActivityAt,
      ...(stage.replyEmittedAt ? { replyEmittedAt: stage.replyEmittedAt } : {}),
      ...(stage.afterReply ? { afterReply: true } : {})
    }
  }, [focusedTask.runId, focusedTask.runtimeStatus, matchedDiag?.runtimeStatus, stage])

  const activePhase = effectiveRt?.phase ?? stage.phase
  const activeMeta = getRuntimeStageMeta(activePhase)
  const activeGroup = effectiveRt?.group ?? stage.group ?? activeMeta.group
  const activeLabel = effectiveRt?.label ?? stage.label ?? activeMeta.label
  const activeShortLabel = activeMeta.shortLabel
  const activeDetail = effectiveRt?.detail ?? stage.detail ?? (suspended ? suspendedDetailLabel(focusedTask) : undefined)
  const activeAfterReply = Boolean(effectiveRt?.afterReply ?? stage.afterReply ?? activeMeta.afterReply)
  const activeReplyEmittedAt = effectiveRt?.replyEmittedAt ?? stage.replyEmittedAt

  const liveTiming = useMemo(() => {
    if (focusedTask.runtimeStatus || matchedDiag?.runtimeStatus) {
      return evaluateRuntimeSilence(
        {
          phase: activePhase,
          since: effectiveRt?.since ?? stage.since,
          lastActivityAt: effectiveRt?.lastActivityAt ?? stage.lastActivityAt
        },
        now
      )
    }
    return { state: silenceState, silentMs, stageElapsedMs }
  }, [
    activePhase,
    effectiveRt?.lastActivityAt,
    effectiveRt?.since,
    focusedTask.runtimeStatus,
    matchedDiag?.runtimeStatus,
    now,
    silenceState,
    silentMs,
    stage.lastActivityAt,
    stage.since,
    stageElapsedMs
  ])

  const effectiveSilence = suspended ? 'normal' : liveTiming.state
  const badge = resolveBadgeText({
    suspended,
    taskStatus: focusedTask.status,
    parked,
    silenceState: effectiveSilence,
    phase: activePhase,
    afterReply: activeAfterReply
  })

  const blockerText = useMemo(() => {
    if (effectiveRt?.blocker?.label) return effectiveRt.blocker.label
    if (bgWait?.tasks?.length) {
      const names = bgWait.tasks.map((item) => item.label).slice(0, 2).join('、')
      return `${bgWait.tasks.length} 个后台任务${names ? `（${names}）` : ''}`
    }
    if (activeChildren.length > 0) {
      const names = activeChildren.slice(0, 2).map((item) => item.title).join('、')
      return `${activeChildren.length} 个在途子单（${names}）`
    }
    if (runningCouncil) return `脑内会议：${runningCouncil.topic}`
    if (runningConsult) return `专项咨询：${runningConsult.targetAgentName}`
    if (activePhase === 'backend_settling') {
      const conn = matchedDiag?.sessionConnected ? '已连接会话' : '等待退出'
      const launch = matchedDiag?.launchHandleActive ? ' · 活跃启动句柄' : ''
      return `后端进程 ${matchedDiag?.backend ?? focusedTask.backend}（${conn}${launch}）`
    }
    if (currentActivity) return `工具调用：${currentActivity.toolName}`
    if (suspended) return suspendedDetailLabel(focusedTask) || '已让出并发槽'
    return `${matchedDiag?.backend ?? focusedTask.backend} 会话`
  }, [
    activeChildren,
    activePhase,
    bgWait?.tasks,
    currentActivity,
    effectiveRt?.blocker?.label,
    focusedTask,
    matchedDiag?.backend,
    matchedDiag?.launchHandleActive,
    matchedDiag?.sessionConnected,
    runningConsult,
    runningCouncil,
    suspended
  ])

  const jumpTarget = useMemo<{ label: string; action: () => void } | null>(() => {
    const blocker = effectiveRt?.blocker
    const consultCandidates = focusedConsults.length > 0
      ? focusedConsults
      : (runningConsult ? [runningConsult] : [])
    const councilCandidates = focusedCouncils.length > 0
      ? focusedCouncils
      : (runningCouncil ? [runningCouncil] : [])

    const resolveConsultJump = (targetId?: string) => {
      const matched = targetId
        ? consultCandidates.find((c) => c.id === targetId || c.childTaskId === targetId)
        : (runningConsult ?? consultCandidates.find((c) => c.status === 'running' || c.status === 'pending_confirm'))
      if (!matched) return null
      return {
        label: '查看阻塞咨询 →',
        action: () => {
          pinConsultSplit(matched.id, matched.parentTaskId, `咨询 · ${matched.targetAgentName}`)
          onClose()
        }
      }
    }

    const resolveCouncilJump = (targetId?: string) => {
      const matched = targetId
        ? councilCandidates.find((c) => c.id === targetId)
        : (runningCouncil ?? councilCandidates.find((c) => c.status === 'running'))
      if (!matched) return null
      return {
        label: '查看阻塞会议 →',
        action: () => {
          onFocusNode(`council:${matched.id}`)
          onClose()
        }
      }
    }

    const resolveChildJump = (targetId?: string) => {
      const matched = targetId
        ? activeChildren.find((c) => c.id === targetId)
        : activeChildren[0]
      if (!matched) return null
      return {
        label: '查看阻塞子单 →',
        action: () => {
          onFocusNode(matched.id)
          onClose()
        }
      }
    }

    if (blocker) {
      if (blocker.kind === 'council') return resolveCouncilJump(blocker.targetId)
      if (blocker.kind === 'consult') return resolveConsultJump(blocker.targetId)
      if (blocker.kind === 'child' || blocker.kind === 'investigate' || blocker.kind === 'borrow') {
        return resolveChildJump(blocker.targetId)
      }
      // 已知为权限、后台任务、槽位、合并锁、后端收口或用户提问等非协作卡点，不显示无关跳转
      return null
    }

    return resolveChildJump() ?? resolveCouncilJump() ?? resolveConsultJump()
  }, [activeChildren, effectiveRt?.blocker, focusedConsults, focusedCouncils, onClose, onFocusNode, pinConsultSplit, runningConsult, runningCouncil])

  // 严格门禁：仅当显式处于 post-turn 且 canCompleteNow=true 时才允许显示跳过后台等待按钮（缺失 phase / in-turn / orphaned 绝不误显）
  const canSkipBgWait = Boolean(
    bgWait
    && bgWait.phase === 'post-turn'
    && bgWait.canCompleteNow === true
    && onCompleteBgWait
  )

  const diagChildren = matchedDiag?.activeChildren?.length
    ? matchedDiag.activeChildren.map((child) => {
      const rt = activeChildren.find((item) => item.id === child.id)?.runtimeStatus
      return rt ? { ...child, phaseLabel: rt.label, phaseSince: rt.since } : child
    })
    : activeChildren.map((child) => ({
      id: child.id,
      title: child.title,
      status: child.status,
      kind: 'worker' as const,
      ...(child.runtimeStatus?.label ? { phaseLabel: child.runtimeStatus.label } : {}),
      ...(child.runtimeStatus?.since ? { phaseSince: child.runtimeStatus.since } : {})
    }))

  const handleCopyDiagnostics = async () => {
    const effectiveDiag: TaskRuntimeDiagnostics = matchedDiag ? {
      ...matchedDiag,
      ...(focusedTask.runtimeStatus ? { runtimeStatus: focusedTask.runtimeStatus } : {}),
      activeChildren: matchedDiag.activeChildren.length ? diagChildren : []
    } : {
      taskId: focusedTask.id,
      status: focusedTask.status,
      ...(focusedTask.runId ? { runId: focusedTask.runId } : {}),
      backend: focusedTask.backend,
      collectedAt: now,
      partial: true,
      ...(effectiveRt ? { runtimeStatus: effectiveRt } : {}),
      pipelineOps: [],
      sessionConnected: false,
      launchHandleActive: false,
      hasPendingRetry: false,
      pendingPermissionCount: 0,
      pendingFollowUpCount: focusedTask.pendingFollowUps?.length ?? 0,
      monitors: [],
      activeChildren: activeChildren.map((child) => ({
        id: child.id,
        title: child.title,
        status: child.status,
        kind: child.borrow ? 'borrow' : child.investigation ? 'investigate' : 'worker',
        ...(child.runtimeStatus?.label ? { phaseLabel: child.runtimeStatus.label } : {}),
        ...(child.runtimeStatus?.since ? { phaseSince: child.runtimeStatus.since } : {})
      })),
      ...(focusedTask.backgroundWait ? { backgroundWait: focusedTask.backgroundWait } : {}),
      ...(focusedTask.suspended ? { suspended: focusedTask.suspended } : {})
    }
    const markdown = formatRuntimeDiagnosticsMarkdown(effectiveDiag, {
      title: focusedTask.title,
      ...(agentName ? { agentName } : {})
    })
    const writeText = navigator.clipboard?.writeText
    if (typeof writeText !== 'function') {
      ui.toast.error('复制失败：当前环境无法写入剪贴板')
      return
    }
    try {
      await writeText.call(navigator.clipboard, markdown)
      ui.toast.success('诊断摘要已复制')
    } catch {
      ui.toast.error('复制失败：剪贴板写入被拒绝')
    }
  }

  const activeGroupIdx = stageGroupIndex(activeGroup)
  const historyList = effectiveRt?.history?.length
    ? effectiveRt.history
    : [{
      phase: activePhase,
      group: activeGroup,
      label: activeLabel,
      ...(activeDetail ? { detail: activeDetail } : {}),
      startedAt: effectiveRt?.since ?? stage.since
    }]

  const watchdogMetric = (() => {
    if (matchedDiag?.watchdog) {
      if (matchedDiag.watchdog.pausedReasons.length > 0) return { text: '已暂停', cls: '' }
      const remaining = Math.max(0, matchedDiag.watchdog.budgetMs - matchedDiag.watchdog.idleMs)
      return { text: formatRuntimeAge(remaining), cls: remaining < 60_000 ? ' is-warn' : '' }
    }
    if (suspended) return { text: '已暂停', cls: '' }
    if (bgWait) return { text: '后台托管', cls: '' }
    return { text: '—', cls: '' }
  })()

  const subParts = [
    `phase: ${activePhase}`,
    `backend: ${matchedDiag?.backend ?? focusedTask.backend}`,
    `flow: ${matchedDiag?.flowNode ?? focusedTask.status}`
  ]
  if (focusedTask.suspended) subParts.push(`suspended: ${focusedTask.suspended.reason}`)
  if (bgWait) subParts.push(`bgPhase: ${bgWait.phase ?? 'post-turn'}`)

  const replyAgeText = activeReplyEmittedAt
    ? formatRuntimeAge(Math.max(0, now - activeReplyEmittedAt))
    : null

  return (
    <div
      className="rt-diag-popover"
      data-runtime-diag-popover={effectiveSilence}
      role="dialog"
      aria-label="实时运行状态与卡点诊断"
    >
      <div className="rt-diag-head">
        <div className="rt-diag-title-group">
          <div className="rt-diag-title-row">
            <span className="rt-diag-title">{activeLabel}</span>
            <span className={`rt-diag-badge${badge.cls ? ` ${badge.cls}` : ''}`}>{badge.text}</span>
          </div>
          <span className="rt-diag-sub mono">{subParts.join(' · ')}</span>
        </div>
        <div className="rt-diag-head-btns">
          <button
            type="button"
            className="btn ghost icon-only"
            onClick={() => { void fetchDiagnostics(false) }}
            disabled={refreshing}
            title="刷新实时诊断"
            aria-label="刷新实时诊断"
          >
            <RefreshCw size={13} className={refreshing ? 'rt-spin' : undefined} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="btn ghost icon-only"
            onClick={onClose}
            title="关闭诊断浮层 (Esc)"
            aria-label="关闭诊断浮层"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {activeAfterReply && (
        <div className={`rt-after-reply-callout${effectiveSilence === 'stalled' ? ' is-stalled' : ''}`}>
          <MessageSquare size={14} className="rt-after-reply-callout-icon" aria-hidden="true" />
          <span>
            {suspended ? (
              <>领队本轮已派单并让出并发槽，正在等待 <strong>{blockerText}</strong> 完成后回灌。</>
            ) : activePhase === 'background_wait' ? (
              <>
                模型回复已于{replyAgeText ? <> <strong>{replyAgeText} 前</strong></> : null} 输出，仍在等待后台任务结束。
                {canSkipBgWait ? '如为残留常驻进程可跳过完成。' : ''}
              </>
            ) : replyAgeText ? (
              <>模型回复已于 <strong>{replyAgeText} 前</strong> 输出，当前并非在思考，而是在「{activeLabel}」。</>
            ) : (
              <>模型回复阶段已结束，当前正在推进回复后流程「{activeLabel}」。</>
            )}
          </span>
        </div>
      )}

      <div className="rt-pipeline" aria-label="执行流水线阶段">
        {RUNTIME_STAGE_GROUPS.map((group, idx) => {
          const isDone = idx < activeGroupIdx
          const isActive = idx === activeGroupIdx
          const stepTone = !isActive
            ? ''
            : suspended
              ? ' is-suspended'
              : effectiveSilence === 'stalled'
                ? ' is-stalled'
                : effectiveSilence === 'quiet'
                  ? ' is-quiet'
                  : focusedTask.status === 'queued'
                    ? ' is-queued'
                    : ''
          const subLabel = isDone ? '已完成' : isActive ? activeShortLabel : '未到'
          return (
            <div
              key={group.id}
              className={`rt-pipe-step${isDone ? ' is-done' : ''}${isActive ? ` is-active${stepTone}` : ''}`}
              aria-current={isActive ? 'step' : undefined}
            >
              <div className="rt-pipe-step-top">
                <span className="rt-pipe-dot" aria-hidden="true" />
                <span>{group.label}</span>
              </div>
              <span className="rt-pipe-step-sub" title={subLabel}>{subLabel}</span>
            </div>
          )
        })}
      </div>

      <div className="rt-metrics">
        <div className="rt-metric">
          <span className="rt-metric-k">本阶段停留</span>
          <span className="rt-metric-v">{formatRuntimeAge(liveTiming.stageElapsedMs)}</span>
        </div>
        <div className="rt-metric">
          <span className="rt-metric-k">距上次输出</span>
          <span className={`rt-metric-v${effectiveSilence === 'stalled' ? ' is-err' : effectiveSilence === 'quiet' ? ' is-warn' : ''}`}>
            {formatRuntimeAge(liveTiming.silentMs)}
          </span>
        </div>
        <div className="rt-metric">
          <span className="rt-metric-k">看门狗余量</span>
          <span className={`rt-metric-v${watchdogMetric.cls}`}>{watchdogMetric.text}</span>
        </div>
      </div>

      <div className="rt-detail-box">
        <div className="rt-detail-row">
          <span className="rt-detail-label">当前详情</span>
          <span className="rt-detail-val" title={activeDetail || undefined}>{activeDetail || '—'}</span>
        </div>
        <div className="rt-detail-row">
          <span className="rt-detail-label">阻塞对象</span>
          <span className="rt-detail-val" title={blockerText}>{blockerText}</span>
        </div>
      </div>

      <div className="rt-history">
        <div className="rt-section-title">最近阶段轨迹</div>
        <div className="rt-history-list">
          {historyList.map((entry, idx) => {
            const isCurrent = !entry.endedAt && idx === historyList.length - 1
            const dur = Math.max(0, (entry.endedAt ?? now) - entry.startedAt)
            return (
              <div
                key={`${entry.phase}-${entry.startedAt}-${idx}`}
                className={`rt-history-item${isCurrent ? ' is-current' : ''}`}
              >
                <span className="rt-history-dot" aria-hidden="true" />
                <span className="rt-history-name">{entry.label}</span>
                {entry.detail && <span className="rt-history-detail" title={entry.detail}>{entry.detail}</span>}
                <span className="rt-history-dur">{formatRuntimeAge(dur)}</span>
              </div>
            )
          })}
        </div>
      </div>

      <details className="rt-tech-details">
        <summary>内核诊断明细（Flow / Pipeline / Watchdog / Monitor / 在途子单）</summary>
        <div className="rt-tech-grid">
          {matchedDiag ? (
            <>
              <div>
                flowNode: {matchedDiag.flowNode ?? 'none'} · sessionConnected: {String(matchedDiag.sessionConnected)} · launchHandle: {String(matchedDiag.launchHandleActive)} · pendingPerms: {matchedDiag.pendingPermissionCount} · followUps: {matchedDiag.pendingFollowUpCount}
              </div>
              <div>
                pipelineOps: {matchedDiag.pipelineOps.length ? `[${matchedDiag.pipelineOps.join(', ')}]` : '[]'}
              </div>
              {matchedDiag.watchdog && (
                <div>
                  watchdog: idle={formatRuntimeAge(matchedDiag.watchdog.idleMs)} / budget={formatRuntimeAge(matchedDiag.watchdog.budgetMs)}
                  {matchedDiag.watchdog.pausedReasons.length ? ` · paused=[${matchedDiag.watchdog.pausedReasons.join(', ')}]` : ''}
                  {matchedDiag.watchdog.openTools.length ? ` · openTools=[${matchedDiag.watchdog.openTools.join(', ')}]` : ''}
                </div>
              )}
              <div>
                monitors: {matchedDiag.monitors.length
                  ? matchedDiag.monitors.map((m) => `${m.kind}(${m.liveness}, ${m.progress}, ${formatRuntimeAge(m.elapsedMs)})`).join(' · ')
                  : '无活跃监测器'}
              </div>
            </>
          ) : (
            <div>
              内核状态未采集（当前为旧版桥接降级）：taskId={focusedTask.id}{focusedTask.runId ? ` · runId=${focusedTask.runId}` : ''} · backend={focusedTask.backend}
            </div>
          )}
          {diagChildren.length > 0 && (
            <div className="rt-tech-children">
              {diagChildren.map((child) => (
                <button
                  key={child.id}
                  type="button"
                  className="rt-tech-child-link"
                  onClick={() => {
                    onFocusNode(child.id)
                    onClose()
                  }}
                >
                  <span className="rt-tech-child-title">{child.title}</span>
                  <span className="rt-tech-child-meta">
                    {child.phaseLabel ? `${child.phaseLabel}` : child.status}
                    {child.phaseSince ? ` · ${formatRuntimeAge(Math.max(0, now - child.phaseSince))}` : ''}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </details>

      <div className="rt-diag-actions">
        {jumpTarget && (
          <button type="button" className="btn" onClick={jumpTarget.action}>
            {jumpTarget.label}
          </button>
        )}
        {canSkipBgWait && (
          <button
            type="button"
            className="btn warn"
            disabled={bgCompleteBusy}
            onClick={() => { void onCompleteBgWait?.() }}
          >
            {bgCompleteBusy ? '正在收尾…' : '跳过等待并按当前回复完成'}
          </button>
        )}
        <button type="button" className="btn" onClick={() => { void handleCopyDiagnostics() }}>
          复制诊断摘要
        </button>
        {(focusedTask.status === 'running' || focusedTask.status === 'queued') && onStopTask && (
          <>
            <span className="spacer" />
            <button
              type="button"
              className="btn danger"
              disabled={stopBusy}
              onClick={() => {
                onClose()
                onStopTask()
              }}
            >
              {stopBusy ? '停止中…' : '停止运行'}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

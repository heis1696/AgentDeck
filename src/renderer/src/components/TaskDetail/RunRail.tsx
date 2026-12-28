// 运行檐：运行 / 排队中的实时阶段状态条与可展开诊断浮层。
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { BrainCircuit, ChevronDown, MessageSquare, Users, Wrench, Zap } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import {
  describeTaskRuntimeStage,
  evaluateRuntimeSilence,
  formatRuntimeAge,
  getRuntimeStageMeta
} from '../../../../shared/runtime-status'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { isParkedQueued, isSuspendedRunning, suspendedDetailLabel } from '../../labels'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { RuntimeDiagnosticsPopover } from './RuntimeDiagnosticsPopover'
import type { ResolvedRunRailStage, useRunRailInfo } from './useRunRailInfo'

type RunRailInfo = ReturnType<typeof useRunRailInfo>

interface RunRailProps {
  focusedTask: Task
  statusLabel: string
  currentActivity: RunRailInfo['currentActivity']
  stage?: ResolvedRunRailStage | null
  turns: { length: number }
  lastEventAt: number
  runningWorkersCount: number
  activeChildren?: Task[]
  focusedCouncils?: RunRailInfo['focusedCouncils']
  runningCouncil: RunRailInfo['runningCouncil']
  handleFocusNode: (nodeId: string) => void
  focusedConsults?: RunRailInfo['focusedConsults']
  runningConsult: RunRailInfo['runningConsult']
  pinConsultSplit: (consultId: string, parentTaskId: string, title: string) => void
  agentName?: string
  bgWait?: Task['backgroundWait'] | null
  bgCompleteBusy?: boolean
  onCompleteBgWait?: () => Promise<void> | void
  stopBusy?: boolean
  onStopTask?: () => void
  /** 运行中悬浮「追加指导」入口（仅存在运行目标时出现，盖在聊天区上方零推挤） */
  canQuickGuide?: boolean
  quickGuideOpen?: boolean
  quickGuideTriggerRef?: RefObject<HTMLButtonElement>
  onToggleQuickGuide?: () => void
  onCloseQuickGuide?: () => void
  quickGuidePopover?: ReactNode
}

export function RunRail({
  focusedTask,
  statusLabel,
  currentActivity,
  stage: providedStage,
  turns,
  lastEventAt,
  runningWorkersCount,
  activeChildren = [],
  focusedCouncils = [],
  runningCouncil,
  handleFocusNode,
  focusedConsults = [],
  runningConsult,
  pinConsultSplit,
  agentName,
  bgWait = null,
  bgCompleteBusy = false,
  onCompleteBgWait,
  stopBusy = false,
  onStopTask,
  canQuickGuide = false,
  quickGuideOpen = false,
  quickGuideTriggerRef,
  onToggleQuickGuide,
  onCloseQuickGuide,
  quickGuidePopover
}: RunRailProps) {
  const [diagOpen, setDiagOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  // 切换聚焦任务时自动收起浮层，避免诊断面板跨任务串味
  useEffect(() => {
    setDiagOpen(false)
  }, [focusedTask.id])

  // 运行/排队期间每秒 tick 一次本地 now，让「本步 Xs」「静默 Xs」「回复已于 Xs 前输出」实时跳动
  useEffect(() => {
    setNow(Date.now())
    if (focusedTask.status !== 'running' && focusedTask.status !== 'queued') return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [focusedTask.id, focusedTask.status])

  // 诊断浮层与悬浮「追加指导」共用同一个层根 wrapRef（包含两侧触发按钮与弹层主体）：
  // 1) 再点触发按钮落在层内，不会触发外点 mousedown 先关、click 又开的抖动；
  // 2) 由 interactionLayers 统一写内联 z-index 到 .wb-run-rail-host，保证后开的浮层压过右侧抽屉。
  const anyPopoverOpen = diagOpen || quickGuideOpen
  useInteractionLayer<HTMLDivElement>({
    open: anyPopoverOpen,
    onClose: () => {
      if (quickGuideOpen) onCloseQuickGuide?.()
      if (diagOpen) setDiagOpen(false)
    },
    kind: 'popover',
    name: quickGuideOpen ? 'relay-quick-guide' : 'runtime-diagnostics',
    closeOnOutside: true,
    restoreFocusRef: quickGuideOpen && quickGuideTriggerRef ? quickGuideTriggerRef : triggerRef,
    autoFocus: false,
    layerRef: wrapRef
  })

  // 允许单测或调用方不显式传 stage 时自行从 focusedTask / currentActivity 兜底合成
  const resolvedStage = useMemo<ResolvedRunRailStage>(() => {
    if (providedStage) return providedStage
    const described = describeTaskRuntimeStage(focusedTask)
    const phase = described?.phase ?? (currentActivity ? 'tool' : 'thinking')
    const meta = getRuntimeStageMeta(phase)
    const since = described?.since || currentActivity?.startedAt || lastEventAt || focusedTask.startedAt || focusedTask.createdAt || now
    return {
      phase,
      group: meta.group,
      label: described?.label ?? meta.label,
      shortLabel: meta.shortLabel,
      ...(described?.detail ? { detail: described.detail } : currentActivity ? { detail: currentActivity.label } : {}),
      since,
      lastActivityAt: focusedTask.runtimeStatus?.lastActivityAt || focusedTask.backgroundWait?.lastActivityAt || lastEventAt || since,
      ...(focusedTask.runtimeStatus?.replyEmittedAt ? { replyEmittedAt: focusedTask.runtimeStatus.replyEmittedAt } : {}),
      afterReply: Boolean(described?.afterReply),
      fromRuntimeStatus: Boolean(focusedTask.runtimeStatus)
    }
  }, [currentActivity, focusedTask, lastEventAt, now, providedStage])

  const suspended = isSuspendedRunning(focusedTask)
  const silence = useMemo(
    () => evaluateRuntimeSilence(
      {
        phase: resolvedStage.phase,
        since: resolvedStage.since,
        lastActivityAt: resolvedStage.lastActivityAt
      },
      now
    ),
    [now, resolvedStage.lastActivityAt, resolvedStage.phase, resolvedStage.since]
  )

  const effectiveSilence = suspended ? 'normal' : silence.state
  const railToneCls = suspended
    ? ' is-suspended'
    : effectiveSilence === 'stalled'
      ? ' is-stalled'
      : effectiveSilence === 'quiet'
        ? ' is-quiet'
        : focusedTask.status === 'running'
          ? ' is-live'
          : ''

  const phaseText = suspended
    ? (resolvedStage.fromRuntimeStatus ? `${statusLabel} · ${resolvedStage.label}` : statusLabel)
    : resolvedStage.label

  const detailText = suspended
    ? (resolvedStage.fromRuntimeStatus && resolvedStage.detail ? resolvedStage.detail : suspendedDetailLabel(focusedTask))
    : (resolvedStage.detail || currentActivity?.label || '')

  const showToolIcon = !suspended && resolvedStage.phase === 'tool' && Boolean(currentActivity)
  const showSilenceBadge = !suspended && (effectiveSilence === 'quiet' || effectiveSilence === 'stalled')
  const firstActiveChild = activeChildren[0]

  return (
    <div className="wb-run-rail-host" ref={wrapRef}>
      <div
        className={`run-rail wb-run-rail status-${focusedTask.status}${railToneCls}`}
      >
        <div className="wb-run-rail-inner">
          <button
            ref={triggerRef}
            type="button"
            className={`run-rail-trigger${diagOpen ? ' is-open' : ''}`}
            aria-haspopup="dialog"
            aria-expanded={diagOpen}
            title="点击展开实时运行态与卡点诊断"
            onClick={() => {
              if (!diagOpen) onCloseQuickGuide?.()
              setDiagOpen((open) => !open)
            }}
          >
            <span className="run-rail-pulse" aria-hidden="true" />
            <span className="run-rail-phase-chip run-rail-state" role="status" aria-live="polite">{phaseText}</span>
            {resolvedStage.afterReply && (
              <span className="run-rail-after-reply-tag">回复已出</span>
            )}
            {detailText && (
              <span
                className={`run-rail-detail${showToolIcon ? ' is-activity' : ''}`}
                title={!suspended && currentActivity ? currentActivity.title : detailText}
              >
                {showToolIcon && <Wrench size={11} aria-hidden="true" />}
                <span>{detailText}</span>
              </span>
            )}
            <ChevronDown size={12} className="run-rail-chevron" aria-hidden="true" />
          </button>

          <div className="run-rail-meta" aria-live="off">
            <span className="mono">本步 {formatRuntimeAge(silence.stageElapsedMs)}</span>
            {showSilenceBadge && (
              <span className={`run-rail-silence is-${effectiveSilence}`}>
                {effectiveSilence === 'stalled' ? '停滞' : '静默'} {formatRuntimeAge(silence.silentMs)}
              </span>
            )}
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span>
              {focusedTask.status === 'running'
                ? <>总计 <ElapsedTime startedAt={focusedTask.startedAt} endedAt={focusedTask.endedAt} running fallback="0s" /></>
                : isParkedQueued(focusedTask) ? '等你启动' : '等待调度'}
            </span>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span>{turns.length} 回合</span>
          </div>

          {(runningWorkersCount > 0 || runningCouncil || runningConsult) && (
            <div className="run-rail-squads">
              {runningWorkersCount > 0 && (
                firstActiveChild ? (
                  <button
                    type="button"
                    className="run-rail-item is-squad"
                    onClick={() => handleFocusNode(firstActiveChild.id)}
                    title={`查看运行中队员：${firstActiveChild.title}`}
                  >
                    <Users size={11} aria-hidden="true" /> {runningWorkersCount} 队员运行中
                  </button>
                ) : (
                  <span className="run-rail-item is-squad" aria-hidden="true">
                    <Users size={11} aria-hidden="true" /> {runningWorkersCount} 队员运行中
                  </span>
                )
              )}
              {runningCouncil && (
                <button
                  type="button"
                  className="run-rail-item is-squad"
                  onClick={() => handleFocusNode(`council:${runningCouncil.id}`)}
                  title={`打开脑内会议：${runningCouncil.topic}`}
                >
                  <BrainCircuit size={11} aria-hidden="true" /> 脑内会议 {runningCouncil.currentRound}/{runningCouncil.plannedRounds}
                </button>
              )}
              {runningConsult && (
                <button
                  type="button"
                  className="run-rail-item is-squad"
                  onClick={() => pinConsultSplit(runningConsult.id, runningConsult.parentTaskId, `咨询 · ${runningConsult.targetAgentName}`)}
                  title={`打开右侧分屏查看向「${runningConsult.targetAgentName}」的专项咨询实况`}
                >
                  <MessageSquare size={11} aria-hidden="true" />
                  {runningConsult.status === 'pending_confirm' ? `待确认咨询 ${runningConsult.targetAgentName}` : `正在咨询 ${runningConsult.targetAgentName}`}
                </button>
              )}
            </div>
          )}

          {canQuickGuide && onToggleQuickGuide && (
            <button
              ref={quickGuideTriggerRef}
              type="button"
              className={`run-rail-guide-btn${quickGuideOpen ? ' is-open' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={quickGuideOpen}
              title="在安全执行点向运行中的队长或队员追加指导"
              onClick={() => {
                setDiagOpen(false)
                onToggleQuickGuide()
              }}
            >
              <Zap size={11} aria-hidden="true" />
              <span>追加指导</span>
            </button>
          )}
        </div>
        <span className="run-rail-bar" aria-hidden="true"><i /></span>
      </div>

      {diagOpen && (
        <RuntimeDiagnosticsPopover
          focusedTask={focusedTask}
          stage={resolvedStage}
          silenceState={effectiveSilence}
          silentMs={silence.silentMs}
          stageElapsedMs={silence.stageElapsedMs}
          now={now}
          agentName={agentName}
          currentActivity={currentActivity}
          activeChildren={activeChildren}
          focusedCouncils={focusedCouncils}
          runningCouncil={runningCouncil}
          focusedConsults={focusedConsults}
          runningConsult={runningConsult}
          bgWait={bgWait ?? (focusedTask.backgroundWait?.tasks?.length ? focusedTask.backgroundWait : null)}
          bgCompleteBusy={bgCompleteBusy}
          onCompleteBgWait={onCompleteBgWait}
          stopBusy={stopBusy}
          onStopTask={onStopTask}
          onFocusNode={handleFocusNode}
          pinConsultSplit={pinConsultSplit}
          onClose={() => setDiagOpen(false)}
        />
      )}

      {quickGuidePopover}
    </div>
  )
}

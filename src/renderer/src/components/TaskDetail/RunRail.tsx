// 运行檐：运行 / 排队中的实时阶段状态条与可展开诊断浮层。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { BrainCircuit, ChevronDown, MessageSquare, Square, Users, Wrench, X, Zap } from 'lucide-react'
import type { ConsultRecord } from '../../../../shared/consult'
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
import { useRuntimeTask } from '../../hooks/useRuntimeStatus'
import { runtimeRailStage, type ResolvedRunRailStage, type useRunRailInfo } from './useRunRailInfo'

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
  activeConsults?: ConsultRecord[]
  pinnedSplitId?: string | null
  cancellingConsultIds?: ReadonlySet<string>
  onCancelConsult?: (consultId: string) => Promise<void>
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
  focusedTask: task,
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
  activeConsults,
  pinnedSplitId = null,
  cancellingConsultIds,
  onCancelConsult,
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
  const focusedTask = useRuntimeTask(task)
  const [diagOpen, setDiagOpen] = useState(false)
  const [consultListOpen, setConsultListOpen] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const consultTriggerRef = useRef<HTMLButtonElement>(null)

  const dedupedActiveConsults = useMemo(() => {
    if (!activeConsults?.length) return []
    const seen = new Set<string>()
    const out: ConsultRecord[] = []
    for (const item of activeConsults) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      out.push(item)
    }
    return out
  }, [activeConsults])

  // 切换聚焦任务时自动收起浮层，避免诊断或咨询浮层跨任务串味
  useEffect(() => {
    setDiagOpen(false)
    setConsultListOpen(false)
  }, [focusedTask.id])

  // 活跃咨询降到 <2 条时立即收起多条展开浮层，防止残留空壳状态
  const effectiveConsultListOpen = consultListOpen && dedupedActiveConsults.length >= 2
  if (consultListOpen && dedupedActiveConsults.length < 2) {
    setConsultListOpen(false)
  }

  // 若外部把 quickGuideOpen 由关切开，同步关闭 RunRail 内部弹层以保持互斥
  const prevQuickGuideOpenRef = useRef(quickGuideOpen)
  if (quickGuideOpen && !prevQuickGuideOpenRef.current) {
    if (diagOpen) setDiagOpen(false)
    if (consultListOpen) setConsultListOpen(false)
  }
  prevQuickGuideOpenRef.current = quickGuideOpen

  // 运行/排队期间每秒 tick 一次本地 now，让「本步 Xs」「静默 Xs」「回复已于 Xs 前输出」实时跳动
  useEffect(() => {
    setNow(Date.now())
    if (focusedTask.status !== 'running' && focusedTask.status !== 'queued') return undefined
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [focusedTask.id, focusedTask.status])

  const activePopover: 'guide' | 'consult' | 'diag' | null = quickGuideOpen
    ? 'guide'
    : effectiveConsultListOpen
      ? 'consult'
      : diagOpen
        ? 'diag'
        : null

  // 诊断浮层、咨询列表浮层与悬浮「追加指导」共用同一个层根 wrapRef（包含各触发按钮与弹层主体）：
  // 1) 再点触发按钮落在层内，不会触发外点 mousedown 先关、click 又开的抖动；
  // 2) 由 interactionLayers 统一写内联 z-index 到 .wb-run-rail-host，保证后开的浮层压过右侧抽屉；
  // 3) 关闭归焦由 RunRail 统一处理（restoreFocus: false），避免 wrapRef 包住触发器导致通用层误跳到旧层外控件（P1 #4）。
  const anyPopoverOpen = activePopover !== null
  useInteractionLayer<HTMLDivElement>({
    open: anyPopoverOpen,
    onClose: () => {
      if (quickGuideOpen) onCloseQuickGuide?.()
      if (diagOpen) setDiagOpen(false)
      if (consultListOpen) setConsultListOpen(false)
    },
    kind: 'popover',
    name: activePopover === 'guide'
      ? 'relay-quick-guide'
      : activePopover === 'consult'
        ? 'run-consult-list'
        : 'runtime-diagnostics',
    closeOnOutside: true,
    restoreFocus: false,
    autoFocus: false,
    layerRef: wrapRef
  })

  // 三个浮层的统一归焦：若焦点仍在 RunRail 内或因卸载掉回 body，归还到对应触发按钮；
  // 若用户已主动把焦点移到层外或点击咨询切入分屏抽屉（skipNextFocusRestoreRef），则不抢焦点。
  const skipNextFocusRestoreRef = useRef(false)
  const prevActivePopoverRef = useRef<'guide' | 'consult' | 'diag' | null>(null)
  useLayoutEffect(() => {
    const prev = prevActivePopoverRef.current
    prevActivePopoverRef.current = activePopover
    if (prev && !activePopover) {
      if (skipNextFocusRestoreRef.current) {
        skipNextFocusRestoreRef.current = false
        return
      }
      const active = document.activeElement
      const inWrap = Boolean(active && wrapRef.current?.contains(active))
      const dropped = !active || active === document.body || active === document.documentElement
      if (inWrap || dropped) {
        const target = prev === 'guide'
          ? quickGuideTriggerRef?.current
          : prev === 'consult'
            ? consultTriggerRef.current
            : triggerRef.current
        if (target && target.isConnected && target !== active) target.focus()
      }
    }
  }, [activePopover, quickGuideTriggerRef])

  // 允许单测或调用方不显式传 stage 时自行从 focusedTask / currentActivity 兜底合成
  const resolvedStage = useMemo<ResolvedRunRailStage>(() => {
    if (focusedTask !== task) {
      const live = runtimeRailStage(focusedTask, lastEventAt, providedStage?.replyEmittedAt)
      if (live) return live
    }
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
  }, [currentActivity, focusedTask, lastEventAt, now, providedStage, task])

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
  const tone: 'live' | 'suspended' | 'stalled' | 'quiet' | 'queued' = suspended
    ? 'suspended'
    : effectiveSilence === 'stalled'
      ? 'stalled'
      : effectiveSilence === 'quiet'
        ? 'quiet'
        : focusedTask.status === 'running'
          ? 'live'
          : 'queued'
  const railToneCls = tone === 'queued' ? '' : ` is-${tone}`

  const phaseText = suspended
    ? (resolvedStage.fromRuntimeStatus ? `${statusLabel} · ${resolvedStage.label}` : statusLabel)
    : resolvedStage.label

  const detailText = suspended
    ? (resolvedStage.fromRuntimeStatus && resolvedStage.detail ? resolvedStage.detail : suspendedDetailLabel(focusedTask))
    : (resolvedStage.detail || currentActivity?.label || '')

  const showToolIcon = !suspended && resolvedStage.phase === 'tool' && Boolean(currentActivity)
  const showSilenceBadge = !suspended && (effectiveSilence === 'quiet' || effectiveSilence === 'stalled')
  const firstActiveChild = activeChildren[0]
  const showFallbackConsult = dedupedActiveConsults.length === 0 && Boolean(runningConsult)
  const hasSquads = runningWorkersCount > 0 || Boolean(runningCouncil) || dedupedActiveConsults.length > 0 || showFallbackConsult
  const hasAnyLiveConsult = dedupedActiveConsults.some((item) => item.status === 'running')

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
              if (!diagOpen) {
                onCloseQuickGuide?.()
                setConsultListOpen(false)
              }
              setDiagOpen((open) => !open)
            }}
          >
            <span className={`run-rail-pulse${tone === 'live' ? ' is-wave' : ''}`} aria-hidden="true">
              {tone === 'live' && (
                <>
                  <i />
                  <i />
                  <i />
                </>
              )}
            </span>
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

          {hasSquads && (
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
              {dedupedActiveConsults.length === 1 && (() => {
                const item = dedupedActiveConsults[0]
                const pinned = pinnedSplitId === `consult:${item.id}`
                const isLive = item.status === 'running'
                const isPending = item.status === 'pending_confirm'
                const toneCls = isLive ? 'is-running' : isPending ? 'is-pending' : `is-${item.status}`
                const cancelling = cancellingConsultIds?.has(item.id) ?? false
                return (
                  <span className="run-consult-group">
                    <button
                      type="button"
                      className={`run-consult-chip ${toneCls}${pinned ? ' is-pinned' : ''}`}
                      title={item.reason ? `${item.targetAgentName} · ${item.reason}（点击分屏查看）` : `点击分屏查看向「${item.targetAgentName}」的专项咨询实况`}
                      onClick={() => pinConsultSplit(item.id, item.parentTaskId, `咨询 · ${item.targetAgentName}`)}
                    >
                      {isLive && <span className="consult-pulse-dot" aria-hidden="true" />}
                      <MessageSquare size={11} aria-hidden="true" />
                      <span className="run-consult-chip-label">
                        {isLive
                          ? <>咨询 {item.targetAgentName} · <ElapsedTime startedAt={item.createdAt} running fallback="0s" /></>
                          : isPending
                            ? <>待确认咨询 {item.targetAgentName}</>
                            : <>{item.targetAgentName}</>}
                      </span>
                      {pinned && <span className="run-consult-chip-flag">分屏中</span>}
                    </button>
                    {(isLive || isPending) && (
                      <button
                        type="button"
                        className="run-consult-stop"
                        disabled={cancelling}
                        title={cancelling ? '正在停止这条咨询…' : `中止向 ${item.targetAgentName} 的咨询（不停止主任务）`}
                        aria-label={`停止咨询 ${item.targetAgentName}`}
                        onClick={() => { void onCancelConsult?.(item.id) }}
                      >
                        <Square size={9} aria-hidden="true" />
                      </button>
                    )}
                  </span>
                )
              })()}
              {dedupedActiveConsults.length >= 2 && (
                <button
                  ref={consultTriggerRef}
                  type="button"
                  className={`run-consult-chip is-summary${hasAnyLiveConsult ? ' is-running' : ''}${effectiveConsultListOpen ? ' is-open' : ''}`}
                  aria-haspopup="dialog"
                  aria-expanded={effectiveConsultListOpen}
                  title={`展开查看全部 ${dedupedActiveConsults.length} 项活跃咨询`}
                  onClick={() => {
                    if (!effectiveConsultListOpen) {
                      setDiagOpen(false)
                      onCloseQuickGuide?.()
                    }
                    setConsultListOpen((open) => !open)
                  }}
                >
                  {hasAnyLiveConsult && <span className="consult-pulse-dot" aria-hidden="true" />}
                  <MessageSquare size={11} aria-hidden="true" />
                  <span>{dedupedActiveConsults.length} 项咨询</span>
                  <ChevronDown size={11} className="run-consult-chevron" aria-hidden="true" />
                </button>
              )}
              {showFallbackConsult && runningConsult && (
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
                setConsultListOpen(false)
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
          focusedConsults={focusedConsults.length > 0 ? focusedConsults : dedupedActiveConsults}
          runningConsult={runningConsult ?? dedupedActiveConsults[0] ?? null}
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

      {effectiveConsultListOpen && (
        <div
          className="rt-consult-popover"
          role="dialog"
          aria-label={`活跃专项咨询（${dedupedActiveConsults.length} 项）`}
        >
          <div className="rt-consult-popover-head">
            <span className="rt-consult-popover-title">活跃专项咨询（{dedupedActiveConsults.length}）</span>
            <button
              type="button"
              className="rt-consult-popover-close"
              aria-label="关闭咨询列表"
              title="关闭（Esc）"
              onClick={() => setConsultListOpen(false)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <div className="rt-consult-popover-list">
            {dedupedActiveConsults.map((item) => {
              const pinned = pinnedSplitId === `consult:${item.id}`
              const isLive = item.status === 'running'
              const isPending = item.status === 'pending_confirm'
              const toneCls = isLive ? 'is-running' : isPending ? 'is-pending' : `is-${item.status}`
              const cancelling = cancellingConsultIds?.has(item.id) ?? false
              return (
                <div key={item.id} className={`rt-consult-popover-row${pinned ? ' is-pinned' : ''}`}>
                  <button
                    type="button"
                    className={`rt-consult-popover-item ${toneCls}${pinned ? ' is-pinned' : ''}`}
                    title={item.reason ? `${item.targetAgentName} · ${item.reason}（点击分屏查看）` : `点击分屏查看向「${item.targetAgentName}」的专项咨询实况`}
                    onClick={() => {
                      skipNextFocusRestoreRef.current = true
                      setConsultListOpen(false)
                      pinConsultSplit(item.id, item.parentTaskId, `咨询 · ${item.targetAgentName}`)
                    }}
                  >
                    <span className="rt-consult-popover-item-main">
                      {isLive && <span className="consult-pulse-dot" aria-hidden="true" />}
                      <MessageSquare size={12} aria-hidden="true" />
                      <span className="rt-consult-popover-name">{item.targetAgentName}</span>
                      {pinned && <span className="run-consult-chip-flag">分屏中</span>}
                    </span>
                    <span className="rt-consult-popover-item-meta">
                      {isLive
                        ? <>正在咨询 · <ElapsedTime startedAt={item.createdAt} running fallback="0s" /></>
                        : isPending
                          ? '待确认'
                          : item.status}
                      {item.reason ? ` · ${item.reason}` : ''}
                    </span>
                  </button>
                  {(isLive || isPending) && (
                    <button
                      type="button"
                      className="run-consult-stop rt-consult-popover-stop"
                      disabled={cancelling}
                      title={cancelling ? '正在停止这条咨询…' : `中止向 ${item.targetAgentName} 的咨询（不停止主任务）`}
                      aria-label={`停止咨询 ${item.targetAgentName}`}
                      onClick={() => { void onCancelConsult?.(item.id) }}
                    >
                      <Square size={9} aria-hidden="true" />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {quickGuidePopover}
    </div>
  )
}

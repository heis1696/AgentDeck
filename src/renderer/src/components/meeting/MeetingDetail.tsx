/**
 * 独立会议详情页（团队会议 v2：一句话状态 + 并行成员栏 + 分歧裁定结论卡 + 可折叠发言记录 + 插话框 + 固定成员执行侧栏）。
 *
 * 生命周期与安全保证：
 * - 控制按钮全部走 meetings API 并尊重主进程结果；start/resume 的 IPC 要等整场会议结束才返回——
 *   转入 active 即释放自身占用，绝不因此禁用停止/散会/插话；
 * - stopState 优先于普通终态（停止受阻即使 status=cancelled 也不显示停止成功）；
 * - 迟到的控制响应一律先核对会议 id（meetingIdRef）再落地，不覆盖新会议，不清空发送期间编辑的新插话；
 * - 侧栏按会议 root 显式 ui.dock.open，默认不抢开；用户关闭后任何事件都不重开，保留显式重开入口；
 *   删除成功后清空本会议 dock 桶与选择缓存。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare, Pause, Play, Square, Trash2 } from 'lucide-react'
import type { Meeting, MeetingRulingInput, MeetingTurnDetail } from '../../../../shared/meeting'
import type { AgentInfo, IpcResult } from '../../../../shared/contracts'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { ui, type DockEntry } from '../../ui/interaction-center'
import { useInteractionSelector } from '../../hooks/useInteraction'
import { useMeetingTurns } from '../../hooks/useMeetingTurns'
import { PageHeader } from '../../ui/PageHeader'
import { Markdown } from '../Markdown'
import { SideDock } from '../../ui/SideDock'
import {
  blockingResolutionLabel,
  currentMeetingRound,
  currentMeetingSpeech,
  currentTurnsList,
  meetingPresentation,
  meetingResultTag,
  meetingRootId,
  meetingStageLabel,
  resumeGuard
} from './meetingViewState'
import {
  CHAIR_RESPONSE_VERDICT_LABEL,
  formatLiveTimer,
  formatMeetingDuration,
  formatMeetingTokens,
  formatSpeechDuration,
  resolveMeetingTurnBody
} from './meetingSpeech'
import { useMeetingSelection } from './meetingSelection'
import {
  MeetingInvestigationPane,
  MeetingMemberPane,
  MEETING_ROLE_LABEL,
  MEETING_TURN_STATUS_LABEL,
  meetingMemberDisplayName,
  meetingMemberItemId,
  meetingTurnContextLabel
} from './MeetingMemberPane'
import '../../polish/meeting-detail.css'

const INVESTIGATION_PREFIX = 'meeting-investigation:'

export function MeetingDetail({ meeting, tasks, onDeleted, embedded = false }: {
  meeting: Meeting
  tasks: Task[]
  onDeleted?: (meetingId: string) => void
  embedded?: boolean
}) {
  const meetingId = meeting.id
  const rootId = meetingRootId(meetingId)
  const meetingIdRef = useRef(meetingId)
  meetingIdRef.current = meetingId

  const { turns, initialized, loading, error: turnsError, refresh: refreshTurns } = useMeetingTurns(meeting)
  const [agents, setAgents] = useState<AgentInfo[]>([])
  useEffect(() => {
    let alive = true
    if (typeof bridge?.agents?.list === 'function') {
      void bridge.agents.list().then((list) => {
        if (alive && Array.isArray(list)) setAgents(list)
      }).catch(() => {})
    }
    return () => { alive = false }
  }, [])

  const resolveMemberName = useCallback(
    (agentId: string) => meetingMemberDisplayName(turns, agentId, agents),
    [turns, agents]
  )

  const [selection, setSelection] = useMeetingSelection(meetingId)
  const bucket = useInteractionSelector((state) => state.docks[rootId])
  const dockOpen = !!bucket && bucket.items.length > 0
  const presentation = meetingPresentation(meeting, resolveMemberName)
  const speech = currentMeetingSpeech(meeting, turns)
  const activeTurns = currentTurnsList(meeting)
  const round = currentMeetingRound(meeting, turns)
  const latestMinutes = meeting.minutes.length ? meeting.minutes[meeting.minutes.length - 1] ?? null : null
  const memberItemId = meetingMemberItemId(meetingId)
  const guard = useMemo(() => resumeGuard(meeting, turns), [meeting, turns])

  // 并行发言实时计时器：仅在 active 且有在途成员时每秒刷新
  const [now, setNow] = useState(() => Date.now())
  const hasLiveSpeakers = meeting.status === 'active' && !meeting.stopState && !(meeting.deleting && !meeting.deleteFailed) && activeTurns.length > 0
  useEffect(() => {
    if (!hasLiveSpeakers) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasLiveSpeakers, activeTurns.length])

  const [pending, setPending] = useState<{ meetingId: string; name: string } | null>(null)
  const pendingRef = useRef<{ meetingId: string; name: string } | null>(null)
  const setPendingFor = (value: { meetingId: string; name: string } | null) => {
    pendingRef.current = value
    setPending(value)
  }
  useEffect(() => {
    if (pendingRef.current && pendingRef.current.meetingId !== meeting.id) setPendingFor(null)
  }, [meeting.id])
  useEffect(() => {
    return bridge.meetings.onUpdated((next) => {
      const current = pendingRef.current
      if (next.id !== meeting.id || current?.meetingId !== next.id) return
      if ((current.name === 'start' || current.name === 'resume')
        && (next.status === 'active' || next.status === 'concluded' || next.status === 'cancelled' || next.status === 'failed')) {
        setPendingFor(null)
      }
    })
  }, [meeting.id])

  const pendingName = pending && pending.meetingId === meetingId ? pending.name : null
  const shortBusy = pendingName === 'pause' || pendingName === 'stop' || pendingName === 'delete' || pendingName === 'adopt'

  const runLongControl = async (name: 'start' | 'resume', action: () => Promise<IpcResult>, failureLabel: string) => {
    const id = meetingIdRef.current
    if (pendingRef.current?.meetingId === id && pendingRef.current.name === name) return
    setPendingFor({ meetingId: id, name })
    try {
      const result = await action()
      if (meetingIdRef.current === id && !result.ok) ui.toast.error(result.error ?? failureLabel)
    } catch (cause) {
      if (meetingIdRef.current === id) ui.toast.error(cause instanceof Error ? cause.message : failureLabel)
    } finally {
      if (pendingRef.current?.meetingId === id && pendingRef.current?.name === name) setPendingFor(null)
    }
  }
  const runControl = async (
    name: 'pause' | 'stop' | 'delete' | 'adopt',
    action: () => Promise<IpcResult>,
    failureLabel: string,
    confirmOptions?: Parameters<typeof ui.confirm>[0]
  ) => {
    const id = meetingIdRef.current
    const current = pendingRef.current
    if (current?.meetingId === id && (current.name === 'pause' || current.name === 'stop' || current.name === 'delete' || current.name === 'adopt')) return
    if (confirmOptions && !(await ui.confirm(confirmOptions))) return
    if (meetingIdRef.current !== id) return
    setPendingFor({ meetingId: id, name })
    try {
      const result = await action()
      if (meetingIdRef.current !== id) return
      if (!result.ok) {
        ui.toast.error(result.error ?? failureLabel)
      } else if (name === 'delete') {
        ui.dock.clear(rootId)
        setSelection(null)
        onDeleted?.(id)
      }
    } catch (cause) {
      if (meetingIdRef.current === id) ui.toast.error(cause instanceof Error ? cause.message : failureLabel)
    } finally {
      if (pendingRef.current?.meetingId === id && pendingRef.current?.name === name) setPendingFor(null)
    }
  }

  // 删除失败后（deleteFailed）放开重试，不致假死
  const deletingLive = !!meeting.deleting && !meeting.deleteFailed
  const stoppingOrDeleting = deletingLive || meeting.stopState === 'stopping'
  const stopFailed = meeting.stopState === 'failed'
  const retryAdopt = meeting.status === 'waiting_user' && stopFailed && meeting.stopIntent === 'adopt'

  const canStart = !stoppingOrDeleting && !stopFailed && (meeting.status === 'draft' || meeting.status === 'failed')
  const canPause = !stoppingOrDeleting && !stopFailed && meeting.status === 'active' && !meeting.pauseRequested
  const canResume = !stoppingOrDeleting && meeting.status === 'waiting_user'
  const canAdopt = !stoppingOrDeleting && (meeting.status === 'waiting_user' || (!stopFailed && meeting.status === 'active'))
  const canStop = !deletingLive && meeting.stopState !== 'stopping'
    && (meeting.status === 'active' || meeting.status === 'waiting_user' || stopFailed)
  const canDelete = !stoppingOrDeleting && !stopFailed
    && (meeting.status === 'draft' || meeting.status === 'failed' || meeting.status === 'concluded' || meeting.status === 'cancelled')

  const openMemberDock = (agentId: string) => {
    ui.dock.open({ id: memberItemId, kind: 'task', title: resolveMemberName(agentId), payload: { taskId: rootId } }, { rootId })
  }
  const selectMember = (agentId: string, turnId: string | null = null) => {
    setSelection({ agentId, turnId, follow: false })
    openMemberDock(agentId)
  }
  useEffect(() => {
    if (!selection?.follow || !speech) return
    if (selection.agentId === speech.agentId && selection.turnId === speech.id) return
    setSelection({ agentId: speech.agentId, turnId: speech.id, follow: true })
  }, [selection?.follow, selection?.agentId, selection?.turnId, speech?.agentId, speech?.id, setSelection])
  useEffect(() => {
    if (!selection || !dockOpen || !bucket) return
    const entry = bucket.items.find((item) => item.id === memberItemId)
    if (!entry) return
    const title = resolveMemberName(selection.agentId)
    if (entry.title !== title) ui.dock.update({ id: entry.id, token: entry.token, rootId }, { title })
  }, [bucket, dockOpen, memberItemId, resolveMemberName, rootId, selection])

  const renderDockTask = useCallback((entry: Extract<DockEntry, { kind: 'task' }>) => {
    if (entry.id === meetingMemberItemId(meeting.id)) return <MeetingMemberPane meeting={meeting} tasks={tasks} turns={turns} agents={agents} />
    if (entry.id.startsWith(INVESTIGATION_PREFIX)) {
      return <MeetingInvestigationPane key={`${entry.id}:${entry.token}`} meeting={meeting} tasks={tasks} taskId={entry.id.slice(INVESTIGATION_PREFIX.length)} runId={entry.payload.execution?.runId} />
    }
    return <div className="mtd-pane" role="note">未知的会议分栏内容。</div>
  }, [agents, meeting, tasks, turns])

  // 分歧裁定交互状态（按 meetingId 隔离，切换会议立即复位）
  const [selectedPositions, setSelectedPositions] = useState<Record<string, string>>({})
  const [customEditor, setCustomEditor] = useState<{ disputeId: string; text: string } | null>(null)
  const [rulingBusyKey, setRulingBusyKey] = useState<string | null>(null)
  const rulingBusyRef = useRef<string | null>(null)
  const setRulingBusy = (value: string | null) => {
    rulingBusyRef.current = value
    setRulingBusyKey(value)
  }

  // 发言记录默认展开/折叠（无结论时展开，waiting_user/concluded 有结论时默认折叠；用户手动操作不被重渲染覆盖）
  const defaultLogOpen = !((meeting.status === 'waiting_user' || meeting.status === 'concluded') && !!latestMinutes)
  const [logOpen, setLogOpen] = useState(defaultLogOpen)
  const userToggledLogRef = useRef(false)
  const prevMeetingIdForStateRef = useRef(meetingId)
  useEffect(() => {
    if (prevMeetingIdForStateRef.current !== meetingId) {
      prevMeetingIdForStateRef.current = meetingId
      userToggledLogRef.current = false
      setSelectedPositions({})
      setCustomEditor(null)
      setRulingBusy(null)
      setLogOpen(defaultLogOpen)
      return
    }
    if (!userToggledLogRef.current) {
      setLogOpen(defaultLogOpen)
    }
  }, [meetingId, defaultLogOpen])

  const ruleDispute = async (disputeId: string, input: MeetingRulingInput) => {
    const id = meetingIdRef.current
    if (rulingBusyRef.current) return
    const ruleFn = bridge?.meetings?.rule
    if (typeof ruleFn !== 'function') {
      ui.toast.error('当前运行环境暂不支持裁定分歧（请重启以加载新版 preload）')
      return
    }
    const key = `${id}:${disputeId}`
    setRulingBusy(key)
    try {
      const result = await ruleFn(id, disputeId, input)
      if (meetingIdRef.current !== id) return
      if (!result.ok) {
        ui.toast.error(result.error ?? '裁定提交失败')
      } else {
        setCustomEditor((cur) => (cur?.disputeId === disputeId ? null : cur))
      }
    } catch (cause) {
      if (meetingIdRef.current === id) ui.toast.error(cause instanceof Error ? cause.message : '裁定提交失败')
    } finally {
      if (rulingBusyRef.current === key) setRulingBusy(null)
    }
  }

  const adoptMeeting = () => {
    if (typeof bridge?.meetings?.adopt !== 'function') {
      ui.toast.error('当前运行环境暂不支持提前散会（请重启以加载新版 preload）')
      return
    }
    void runControl('adopt', () => bridge.meetings.adopt(meeting.id), '提前散会失败', {
      title: '按现在的结论散会？',
      body: '会停止当前在途发言并按现有结论结束会议；未决分歧会原样保留，不会自动裁决或补齐共识。',
      confirmText: '按现在的结论散会'
    })
  }

  const [approvalBusy, setApprovalBusy] = useState<string | null>(null)
  const approvalBusyRef = useRef<string | null>(null)
  const setApproval = (value: string | null) => {
    approvalBusyRef.current = value
    setApprovalBusy(value)
  }
  const decideActionItem = async (index: number, verdict: 'approved' | 'rejected') => {
    const id = meetingIdRef.current
    const busyKey = `${id}:${index}:${verdict}`
    if (approvalBusyRef.current) return
    if (verdict === 'approved') {
      const item = latestMinutes?.actionItems[index]
      if (!item) return
      const owner = resolveMemberName(item.ownerAgentId)
      const yes = await ui.confirm({
        title: '批准并开始执行？',
        body: `将批准行动项「${item.title}」，负责人：${owner}。批准后会释放已停放的任务并立即开始执行；验收条件：${item.acceptance.length ? item.acceptance.join('；') : '未提供'}。`,
        confirmText: '批准并开始执行'
      })
      if (!yes || meetingIdRef.current !== id) return
    }
    setApproval(busyKey)
    try {
      const result = await bridge.meetings.approveAction(id, index, verdict)
      if (meetingIdRef.current === id && !result.ok) ui.toast.error(result.error ?? '行动项审批失败')
    } catch (cause) {
      if (meetingIdRef.current === id) ui.toast.error(cause instanceof Error ? cause.message : '行动项审批失败')
    } finally {
      if (approvalBusyRef.current === busyKey) setApproval(null)
    }
  }

  // 页头用量行：v2 显示阶段（进行中）、发言进度、tokens（含「至少」前缀）、用时；绝不显示轮次/水位/上下文版本号
  const isV2 = meeting.flow === 2 || meeting.stage !== undefined || meeting.speechCount !== undefined || meeting.maxSpeeches !== undefined
  const speechCount = meeting.speechCount ?? turns.filter((turn) => turn.purpose !== 'chair' && turn.purpose !== 'minutes').length
  const maxSpeeches = meeting.maxSpeeches ?? (2 * meeting.participants.length + 2)
  const tokensText = formatMeetingTokens(meeting.usage)
  const durationText = formatMeetingDuration(meeting.activeMs)
  const metaParts: string[] = []
  if (isV2) {
    if (meeting.status === 'active' && !meeting.stopState && !deletingLive) {
      metaParts.push(`${meetingStageLabel(meeting)}阶段`)
    }
    metaParts.push(meeting.status === 'concluded' || meeting.status === 'cancelled'
      ? `共 ${speechCount} 次发言`
      : `已用 ${speechCount}/${maxSpeeches} 次发言`)
  } else {
    metaParts.push(`${meeting.participants.length} 位成员`)
    if (turns.length > 0) {
      metaParts.push(`已记录 ${turns.filter((turn) => turn.purpose !== 'minutes').length} 条发言`)
    }
  }
  if (tokensText) metaParts.push(tokensText)
  if (durationText) metaParts.push(durationText)
  const metaSummary = metaParts.join('，')

  // 成员卡状态辅助数据
  const pendingExitsSet = new Set(meeting.pendingExits ?? [])
  const hasPendingExits = pendingExitsSet.size > 0
  const absenteesMap = new Map((latestMinutes?.absentees ?? []).map((entry) => [entry.agentId, entry.reason]))

  // 结论卡数据
  const rawDisputes = latestMinutes?.disputes ?? meeting.disputes ?? []
  const visibleDisputes = rawDisputes.filter((dispute) => dispute.status === 'open' || dispute.status === 'ruled')
  const hasResultCard = !!latestMinutes || rawDisputes.length > 0
  const canRuleDisputes = meeting.status === 'waiting_user' && !stoppingOrDeleting && !stopFailed

  const resultTag = meetingResultTag(meeting)

  const resultHeadline = latestMinutes?.headline?.trim()
    || latestMinutes?.summary?.trim()
    || (visibleDisputes.length > 0 ? '存在未决分歧，请由主席决定。' : '')

  const decisions = latestMinutes?.decisions ?? []
  const actionItems = latestMinutes?.actionItems ?? []
  const chairResponses = latestMinutes?.chairResponses ?? []
  const suggestions = latestMinutes?.suggestions ?? []
  const openQuestions = latestMinutes?.openQuestions ?? []
  const blockingItems = latestMinutes?.blocking ?? []
  const absentees = latestMinutes?.absentees ?? []
  const legacyObjections = latestMinutes?.objections ?? []
  const extraParts: string[] = []
  if (suggestions.length > 0) extraParts.push(`${suggestions.length} 条小建议`)
  if (openQuestions.length > 0) extraParts.push(`${openQuestions.length} 个待定问题`)
  if (blockingItems.length > 0) extraParts.push(`${blockingItems.length} 条阻塞意见去向`)
  if (absentees.length > 0) extraParts.push(`${absentees.length} 位缺席成员`)
  if (legacyObjections.length > 0) extraParts.push(`${legacyObjections.length} 条历史反对`)
  const hasExtraSection = extraParts.length > 0

  const resumeHint = canResume ? (guard.reason ?? guard.budgetAddition ?? null) : null
  const turnMap = useMemo(() => new Map(turns.map((turn) => [turn.id, turn])), [turns])

  return (
    <div className={`detail meeting-detail${embedded ? ' is-embedded' : ''}`} data-meeting-detail={meeting.id}>
      <div className="detail-left">
        <PageHeader
          title={<span className="task-title-text" title={meeting.topic}>{meeting.topic}</span>}
          icon={<MessageSquare size={15} aria-hidden="true" />}
          metadata={
            <div className="mtd-meta" data-meeting-round={round}>
              <span className={`status-chip status-${presentation.status}`} data-meeting-status={presentation.label}>{presentation.label}</span>
              <span className="mtd-meta-text">{metaSummary}</span>
            </div>
          }
          actions={
            <>
              {canStart && (
                <button
                  type="button"
                  className="btn primary"
                  disabled={pendingName === 'start'}
                  data-control="start"
                  title={meeting.status === 'failed' ? '保留已有发言、上下文与成员会话，从失败阶段继续' : undefined}
                  onClick={() => void runLongControl('start', () => bridge.meetings.start(meeting.id), '会议启动失败')}
                >
                  <Play size={13} aria-hidden="true" /> {meeting.status === 'failed' ? '从失败处继续' : '开始会议'}
                </button>
              )}
              {canResume && (
                <button
                  type="button"
                  className="btn"
                  disabled={pendingName === 'resume' || guard.disabled}
                  data-control="resume"
                  title={guard.reason ?? guard.budgetAddition ?? undefined}
                  onClick={() => void runLongControl('resume', () => bridge.meetings.resume(meeting.id), '会议继续失败')}
                >
                  <Play size={13} aria-hidden="true" /> 继续
                </button>
              )}
              {canPause && (
                <button
                  type="button"
                  className="btn"
                  disabled={shortBusy}
                  data-control="pause"
                  onClick={() => void runControl('pause', () => bridge.meetings.pause(meeting.id), '暂停会议失败')}
                >
                  <Pause size={13} aria-hidden="true" /> 暂停
                </button>
              )}
              {canAdopt && (
                <button
                  type="button"
                  className={retryAdopt ? 'btn primary' : 'btn'}
                  disabled={shortBusy}
                  data-control="adopt"
                  onClick={adoptMeeting}
                >
                  {retryAdopt ? '重试散会' : '按现在的结论散会'}
                </button>
              )}
              {canStop && (
                <button
                  type="button"
                  className="btn danger"
                  disabled={shortBusy}
                  data-control="stop"
                  title={stopFailed && meeting.status !== 'waiting_user' ? '上一次停止未取得退出确认，可重试' : '停止整场会议并等待退出确认'}
                  onClick={() => void runControl('stop', () => bridge.meetings.cancel(meeting.id), '停止失败：会议仍未取得退出确认，可重试', {
                    title: '停止整场会议？',
                    body: '会停止当前会议及全部成员与调查执行，并等待退出确认；会议会标为已取消，行动项将不能再批准；独立咨询办公室不在停止范围。已产生的发言和纪要保留。',
                    danger: true,
                    confirmText: '停止会议'
                  })}
                >
                  <Square size={12} aria-hidden="true" /> {stopFailed && meeting.status !== 'waiting_user' ? '重试停止' : '停止'}
                </button>
              )}
              {canDelete && (
                <button
                  type="button"
                  className="btn danger"
                  disabled={shortBusy}
                  data-control="delete"
                  onClick={() => void runControl('delete', () => bridge.meetings.delete(meeting.id), '删除失败：会议记录保留，可重试', {
                    title: '删除会议任务和日志？',
                    body: '会先停止并等待整场会议全部执行退出，再删除成员、调查、公开发言、纪要与镜像评论；工作目录中的源文件与已批准的独立行动项不在删除范围。删除失败会保留可诊断记录并可重试。',
                    danger: true,
                    confirmText: '删除'
                  })}
                >
                  <Trash2 size={13} aria-hidden="true" /> 删除
                </button>
              )}
            </>
          }
        />

        <div className="mtd-scroll">
          <div className="mtd-col">
            <div className="mtd-now-wrap">
              <div
                className="mtd-now"
                role="status"
                data-tone={presentation.tone}
                data-state={presentation.status}
                data-status={meeting.status}
                data-meeting-banner={presentation.label}
              >
                <i className="mtd-now-dot" aria-hidden="true" />
                <span>{presentation.detail}</span>
              </div>
              {resumeHint && (
                <div className="mtd-now-hint" data-resume-hint>{resumeHint}</div>
              )}
            </div>

            <div className="mtd-members" role="group" aria-label="参会成员" data-members>
              {meeting.participants.map((participant) => {
                const name = resolveMemberName(participant.agentId)
                const roleLabel = MEETING_ROLE_LABEL[participant.role] ?? participant.role
                const roleLine = participant.focus?.trim() ? `${roleLabel}，${participant.focus.trim()}` : roleLabel
                const activeTurn = activeTurns.find((item) => item.agentId === participant.agentId)
                const absenteeReason = absenteesMap.get(participant.agentId)
                const memberTurns = turns.filter((turn) => turn.agentId === participant.agentId && turn.purpose !== 'chair' && turn.purpose !== 'minutes')
                const hasDone = memberTurns.some((turn) => turn.status === 'done')
                const latestMemberTurn = memberTurns[memberTurns.length - 1]
                const hasFailed = latestMemberTurn?.status === 'failed' && (!hasDone || latestMemberTurn.round === meeting.round)

                let stateText: string
                let stateTone: 'normal' | 'live' | 'bad' = 'normal'
                let stateTitle: string | undefined

                if (meeting.stopState === 'stopping') {
                  if (!hasPendingExits) {
                    stateText = '正在确认退出'
                    stateTone = 'live'
                  } else if (pendingExitsSet.has(participant.agentId)) {
                    stateText = '等待退出'
                    stateTone = 'live'
                  } else {
                    stateText = '已退出'
                  }
                } else if (meeting.stopState === 'failed') {
                  if (!hasPendingExits || pendingExitsSet.has(participant.agentId)) {
                    stateText = '未确认退出'
                    stateTone = 'bad'
                  } else {
                    stateText = '已退出'
                  }
                } else if (activeTurn && meeting.status === 'active' && !deletingLive) {
                  stateText = `发言中 ${formatLiveTimer(activeTurn.startedAt, now)}`
                  stateTone = 'live'
                } else if (absenteeReason !== undefined) {
                  stateText = '未能发言，已跳过'
                  stateTone = 'bad'
                  stateTitle = absenteeReason
                } else if (hasFailed) {
                  stateText = '发言失败'
                  stateTone = 'bad'
                  stateTitle = latestMemberTurn?.error
                } else if (hasDone) {
                  stateText = '已发言'
                } else if (meeting.status === 'concluded' || meeting.status === 'cancelled') {
                  stateText = '未发言'
                } else {
                  stateText = meeting.status === 'draft' ? '待开始' : '等待发言'
                }

                const pressed = dockOpen && selection?.agentId === participant.agentId
                return (
                  <button
                    key={participant.agentId}
                    type="button"
                    className="mtd-member"
                    data-member={participant.agentId}
                    aria-pressed={pressed}
                    onClick={() => selectMember(participant.agentId)}
                  >
                    <span className="mtd-avatar" aria-hidden="true">{name.slice(0, 1)}</span>
                    <span className="mtd-member-info">
                      <strong>{name}</strong>
                      <small>{roleLine}</small>
                      <small className={stateTone !== 'normal' ? `is-${stateTone}` : undefined} title={stateTitle}>{stateText}</small>
                    </span>
                  </button>
                )
              })}
            </div>

            {selection && !dockOpen && (
              <div className="mtd-dock-bar">
                <button type="button" className="btn quiet mtd-reopen" data-reopen-dock onClick={() => openMemberDock(selection.agentId)}>
                  重新打开成员侧栏
                </button>
              </div>
            )}

            {hasResultCard && (
              <section className="mtd-result" data-result>
                <div>
                  <span className={`mtd-tag${resultTag.tone !== 'done' ? ` is-${resultTag.tone}` : ''}`} data-result-tag>
                    {resultTag.label}
                  </span>
                  {resultHeadline && <p className="mtd-headline">{resultHeadline}</p>}
                </div>

                {visibleDisputes.length > 0 && (
                  <div className="mtd-disputes" data-disputes>
                    {visibleDisputes.map((dispute) => {
                      const selectedAgentId = selectedPositions[dispute.id]
                      const hasValidSelection = !!selectedAgentId && dispute.positions.some((pos) => pos.agentId === selectedAgentId)
                      const busy = rulingBusyKey === `${meeting.id}:${dispute.id}`
                      const isCustomOpen = customEditor?.disputeId === dispute.id
                      const customText = isCustomOpen ? customEditor.text : ''
                      const isInteractive = dispute.status === 'open' && canRuleDisputes

                      return (
                        <div className="mtd-dispute" key={dispute.id} data-dispute-id={dispute.id} data-dispute-status={dispute.status}>
                          <div className="mtd-dispute-head">
                            <h3>{dispute.question}</h3>
                            {dispute.status === 'open' && dispute.needsChair && meeting.status !== 'concluded' && (
                              <span className="mtd-tag is-wait" data-dispute-needs-chair={dispute.id}>需要你决定</span>
                            )}
                            {dispute.status === 'ruled' && <span className="mtd-tag is-rule">已裁定</span>}
                            {meeting.status === 'concluded' && dispute.status === 'open' && (
                              <span className="mtd-tag is-wait">未决分歧已原样保留</span>
                            )}
                          </div>

                          {dispute.positions.length > 0 && (
                            <div className="mtd-positions">
                              {dispute.positions.map((pos) => {
                                const memberName = resolveMemberName(pos.agentId)
                                const isSelected = selectedAgentId === pos.agentId
                                return isInteractive ? (
                                  <button
                                    key={pos.agentId}
                                    type="button"
                                    className="mtd-position"
                                    data-position-agent={pos.agentId}
                                    aria-pressed={isSelected}
                                    onClick={() => setSelectedPositions((prev) => ({
                                      ...prev,
                                      [dispute.id]: prev[dispute.id] === pos.agentId ? '' : pos.agentId
                                    }))}
                                  >
                                    <b>{memberName}：{pos.stance}</b>
                                    {pos.evidence && <span>{pos.evidence}</span>}
                                  </button>
                                ) : (
                                  <div key={pos.agentId} className="mtd-position is-readonly" data-position-agent={pos.agentId}>
                                    <b>{memberName}：{pos.stance}</b>
                                    {pos.evidence && <span>{pos.evidence}</span>}
                                  </div>
                                )
                              })}
                            </div>
                          )}

                          {dispute.responses && dispute.responses.length > 0 && (
                            <ul className="mtd-responses" data-dispute-responses={dispute.id}>
                              {dispute.responses.map((resp, idx) => (
                                <li key={`${resp.agentId}-${idx}`}>
                                  <strong>{resolveMemberName(resp.agentId)}</strong>
                                  <span className={`mtd-verdict-chip is-${resp.verdict}`}>
                                    {resp.verdict === 'accept' ? '接受建议' : '坚持原立场'}
                                  </span>
                                  <span>{resp.reason}</span>
                                </li>
                              ))}
                            </ul>
                          )}

                          {(dispute.recommendation || dispute.consequence) && (
                            <div className="mtd-dispute-advice">
                              {dispute.recommendation && <span>主持人建议：{dispute.recommendation}</span>}
                              {dispute.consequence && <span className="mtd-meta-text">{dispute.recommendation ? ` ${dispute.consequence}` : dispute.consequence}</span>}
                            </div>
                          )}

                          {isInteractive && (
                            <>
                              <div className="mtd-row">
                                {dispute.recommendation?.trim() && (
                                  <button
                                    type="button"
                                    className="btn primary"
                                    disabled={busy}
                                    data-rule-recommendation={dispute.id}
                                    onClick={() => void ruleDispute(dispute.id, { choice: 'recommendation' })}
                                  >
                                    采纳建议
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={busy || !hasValidSelection}
                                  data-rule-position={dispute.id}
                                  onClick={() => hasValidSelection && void ruleDispute(dispute.id, { choice: 'position', agentId: selectedAgentId })}
                                >
                                  采纳选中的一方
                                </button>
                                <button
                                  type="button"
                                  className="btn quiet"
                                  disabled={busy}
                                  aria-expanded={isCustomOpen}
                                  data-rule-custom-toggle={dispute.id}
                                  onClick={() => setCustomEditor((cur) => (cur?.disputeId === dispute.id ? null : { disputeId: dispute.id, text: '' }))}
                                >
                                  写下我的决定
                                </button>
                              </div>

                              {isCustomOpen && (
                                <div className="mtd-custom-ruling">
                                  <input
                                    type="text"
                                    className="mtd-custom-input"
                                    aria-label={`为分歧「${dispute.question}」写下决定`}
                                    placeholder="输入你的最终决定…"
                                    value={customText}
                                    data-rule-custom-input={dispute.id}
                                    onChange={(event) => setCustomEditor({ disputeId: dispute.id, text: event.target.value })}
                                    onKeyDown={(event) => {
                                      if (event.key !== 'Enter' || event.nativeEvent.isComposing || !customText.trim() || busy) return
                                      event.preventDefault()
                                      void ruleDispute(dispute.id, { choice: 'custom', text: customText.trim() })
                                    }}
                                  />
                                  <button
                                    type="button"
                                    className="btn primary"
                                    disabled={busy || !customText.trim()}
                                    data-rule-custom-submit={dispute.id}
                                    onClick={() => void ruleDispute(dispute.id, { choice: 'custom', text: customText.trim() })}
                                  >
                                    确认决定
                                  </button>
                                  <button
                                    type="button"
                                    className="btn quiet"
                                    disabled={busy}
                                    onClick={() => setCustomEditor(null)}
                                  >
                                    取消
                                  </button>
                                </div>
                              )}
                            </>
                          )}

                          {dispute.status === 'ruled' && dispute.ruling && (
                            <div className="mtd-ruling-box" data-dispute-ruling={dispute.id}>
                              <strong>主席裁定：</strong>
                              <span>{dispute.ruling.text}</span>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {decisions.length > 0 && (
                  <div className="mtd-result-block" data-decisions>
                    <h2>已定事项</h2>
                    <ul>
                      {decisions.map((decision, idx) => <li key={idx}>{decision}</li>)}
                    </ul>
                  </div>
                )}

                {actionItems.length > 0 && (
                  <div className="mtd-result-block" data-action-items>
                    <h2>行动项</h2>
                    {actionItems.map((item, index) => {
                      const owner = resolveMemberName(item.ownerAgentId)
                      const busy = approvalBusy === `${meeting.id}:${index}:approved` || approvalBusy === `${meeting.id}:${index}:rejected`
                      return (
                        <div className="mtd-item" key={`${item.title}-${index}`} data-action-item={index}>
                          <div className="mtd-item-copy">
                            <div>{item.title}</div>
                            <small>{owner}负责{item.acceptance.length ? `。验收：${item.acceptance.join('；')}` : ''}</small>
                          </div>
                          {meeting.status === 'concluded' && (
                            item.approval === 'pending' ? (
                              <div className="mtd-row">
                                <button type="button" className="btn" disabled={busy} data-action-approve={index} onClick={() => void decideActionItem(index, 'approved')}>
                                  批准并开始
                                </button>
                                <button type="button" className="btn quiet" disabled={busy} data-action-reject={index} title="拒绝行动项，不会启动任务" onClick={() => void decideActionItem(index, 'rejected')}>
                                  拒绝
                                </button>
                              </div>
                            ) : (
                              <span className="mtd-tag">{item.approval === 'approved' ? '已批准并已启动' : '已拒绝（未启动）'}</span>
                            )
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {chairResponses.length > 0 && (
                  <div className="mtd-result-block" data-chair-responses>
                    <h2>对你插话的回应</h2>
                    <ul>
                      {chairResponses.map((row, idx) => {
                        const matchedTurn = turnMap.get(row.turnId)
                        const quote = matchedTurn?.body?.trim() || matchedTurn?.summary?.trim() || '你的插话'
                        const verdictLabel = CHAIR_RESPONSE_VERDICT_LABEL[row.verdict] ?? row.verdict
                        return (
                          <li key={`${row.turnId}-${idx}`}>
                            “{quote}”：{verdictLabel}{row.reason ? `，${row.reason}` : ''}
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {hasExtraSection && (
                  <details className="mtd-extra" data-result-extras>
                    <summary>{extraParts.join('、')}</summary>
                    <ul>
                      {suggestions.map((suggestion, idx) => <li key={`sug-${idx}`}>{suggestion}</li>)}
                      {openQuestions.map((question, idx) => <li key={`oq-${idx}`}>待定：{question}</li>)}
                      {blockingItems.map((item) => (
                        <li key={`blk-${item.id}`} data-blocking-id={item.id}>
                          阻塞 {item.id}（{resolveMemberName(item.agentId)}）：{item.text} → {blockingResolutionLabel(item, meeting.status)}
                        </li>
                      ))}
                      {absentees.map((absentee) => (
                        <li key={`abs-${absentee.agentId}`}>
                          缺席：{resolveMemberName(absentee.agentId)}（{absentee.reason}）
                        </li>
                      ))}
                      {legacyObjections.map((obj) => (
                        <li key={`obj-${obj.id}`}>
                          {obj.resolved ? '已解决' : '待处理'}（{resolveMemberName(obj.raisedBy)}）：{obj.text}{obj.resolution ? ` → ${obj.resolution}` : ''}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>
            )}

            <details
              className="mtd-log"
              id="mtd-log"
              open={logOpen}
              onToggle={(event) => {
                const next = event.currentTarget.open
                if (next !== logOpen) {
                  userToggledLogRef.current = true
                  setLogOpen(next)
                }
              }}
            >
              <summary>发言记录{turns.length > 0 ? `（${turns.length}）` : ''}</summary>
              <div className="mtd-timeline" data-timeline-scroll>
                {turnsError && (
                  <div className="mtd-note" data-tone="error" role="alert" data-turns-error>
                    发言读取失败：{turnsError}。已保留上次成功的时间线，不降级读取兼容评论。
                    <button type="button" className="btn" onClick={() => void refreshTurns()}>重试读取</button>
                  </div>
                )}
                {!initialized && loading && <div className="mtd-note" role="status">正在读取发言记录…</div>}
                {initialized && !turns.length && <div className="mtd-note" data-timeline-empty>还没有公开发言。准备完成后，成员发言会实名出现在这里。</div>}
                <div className="mtd-turns" aria-label="会议发言记录" aria-busy={!initialized && loading ? 'true' : 'false'} data-timeline>
                  {turns.map((turn) => {
                    const body = resolveMeetingTurnBody(turn)
                    const isChair = turn.purpose === 'chair'
                    const isMinutes = turn.purpose === 'minutes'
                    const name = isChair ? '你' : (turn.speaker?.name ?? resolveMemberName(turn.agentId))
                    const contextLabel = isChair ? '插话' : isMinutes ? '会议纪要' : meetingTurnContextLabel(turn)
                    const duration = !isChair && !isMinutes && turn.status === 'done'
                      ? formatSpeechDuration(turn.startedAt, turn.endedAt)
                      : null
                    const speechMeta = duration ? `${contextLabel}，${duration}` : contextLabel
                    const selected = dockOpen && selection?.turnId === turn.id
                    const canInspect = !isChair && !isMinutes

                    return (
                      <article
                        key={turn.id}
                        className={`mtd-speech${isChair ? ' is-chair' : ''}${selected ? ' is-selected' : ''}`}
                        data-turn-id={turn.id}
                        data-purpose={turn.purpose}
                        data-status={turn.status}
                      >
                        <div className="mtd-speech-head">
                          <b>{name}</b>{isChair && ' '}
                          <span className="mtd-meta-text">{isChair ? '· 插话' : speechMeta}</span>
                          {!isChair && turn.status !== 'done' && (
                            <span className="mtd-chip" data-state={turn.status}>
                              {MEETING_TURN_STATUS_LABEL[turn.status] ?? turn.status}
                            </span>
                          )}
                          {canInspect && (
                            <button
                              type="button"
                              className="mtd-exec-link"
                              data-execution-link={turn.id}
                              aria-label={`查看 ${name} ${contextLabel}的本次执行`}
                              onClick={() => selectMember(turn.agentId, turn.id)}
                            >
                              查看执行
                            </button>
                          )}
                        </div>
                        {body.markdown !== undefined
                          ? <div className="mtd-body" data-body="markdown"><Markdown text={body.markdown} parseProtocolTags={false} /></div>
                          : <div className="mtd-body" data-body={body.kind}>{body.text}</div>}
                      </article>
                    )
                  })}
                </div>
              </div>
            </details>
          </div>
        </div>

        <MeetingComposer key={meeting.id} meeting={meeting} deletingLive={deletingLive} />
      </div>
      <SideDock key={meeting.id} taskId={rootId} tasks={tasks} onOpen={() => {}} renderTask={renderDockTask} />
    </div>
  )
}

/** 底部插话输入：active（含暂停中）与 waiting_user 都可用；草稿修订号防迟到响应误清 */
function MeetingComposer({ meeting, deletingLive }: { meeting: Meeting; deletingLive: boolean }) {
  const meetingId = meeting.id
  const meetingIdRef = useRef(meetingId)
  meetingIdRef.current = meetingId
  const [note, setNote] = useState('')
  const noteRevision = useRef(0)
  const sendingRef = useRef(false)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const canInterject = (meeting.status === 'active' || meeting.status === 'waiting_user')
    && !meeting.stopState
    && !deletingLive

  const deliveryHint = (() => {
    if (meeting.stopState === 'failed') return '会议记录已保留。'
    if (meeting.stopState === 'stopping' || deletingLive) return '停止完成前不能插话。'
    if (meeting.status === 'concluded' || meeting.status === 'cancelled') return '会议已结束。'
    if (meeting.status === 'draft' || meeting.status === 'failed') return '会议开始后可以补充要求。'
    if (meeting.status === 'active' && meeting.pauseRequested) return '可以继续写，恢复后会一并回应。'
    if (meeting.status === 'waiting_user') return '发送后点“继续”，主持人会更新一次结论，多用 1 次发言。'
    if (meeting.stage === 'triage' || meeting.stage === 'verdict') return '现在发送，下一步会逐条回应。'
    return '现在发送，主持人归纳时会回应。'
  })()

  const send = async () => {
    const text = note.trim()
    if (!text || sendingRef.current || !canInterject) return
    const targetId = meetingIdRef.current
    const submittedRevision = noteRevision.current
    sendingRef.current = true
    setSending(true)
    setError(null)
    try {
      const result = await bridge.meetings.interject(targetId, text)
      if (meetingIdRef.current !== targetId) return
      if (result.ok) {
        if (noteRevision.current === submittedRevision) {
          noteRevision.current += 1
          setNote('')
        }
      } else {
        setError(result.error ?? '插话发送失败，草稿已保留')
      }
    } catch (cause) {
      if (meetingIdRef.current === targetId) {
        setError(cause instanceof Error ? cause.message : '插话发送失败，草稿已保留')
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  return (
    <footer className="mtd-composer" data-meeting-composer={meetingId}>
      <div className="mtd-composer-row">
        <textarea
          id="mtd-chair-note"
          aria-label="向会议插话"
          value={note}
          disabled={!canInterject}
          placeholder="补充要求或提问，下一步会逐条回应"
          onChange={(event) => {
            noteRevision.current += 1
            setNote(event.target.value)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
            event.preventDefault()
            void send()
          }}
        />
        <button
          type="button"
          className="btn"
          disabled={!canInterject || sending || !note.trim()}
          data-interject-send
          onClick={() => void send()}
        >
          {sending ? '发送中…' : '发送'}
        </button>
      </div>
      <div className="mtd-hint">{deliveryHint}</div>
      <div
        className="mtd-delivery"
        role="status"
        data-interject-state={sending ? 'pending' : error ? 'error' : 'idle'}
        data-tone={error ? 'error' : sending ? 'live' : undefined}
      >
        {error ?? (sending ? '插话发送中…' : '')}
      </div>
    </footer>
  )
}

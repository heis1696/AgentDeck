import {
  MEETING_FLOW_VERSION,
  type Meeting,
  type MeetingBlockingResolution,
  type MeetingCurrentTurn,
  type MeetingStage,
  type MeetingTurn
} from '../../../../shared/meeting'
import type { Issue, Task, TaskStatus } from '../../../../shared/types'
import { formatTokenCount } from './meetingSpeech'
import { isDone, roomStatus } from './meetingRoomModel'

export type MeetingPresentationTone = 'running' | 'wait' | 'done' | 'bad'
export type MeetingResultTagTone = 'done' | 'wait' | 'rule' | 'bad' | 'running'

export interface MeetingResultTag {
  label: string
  tone: MeetingResultTagTone
}

export interface MeetingPresentation {
  label: string
  detail: string
  status: TaskStatus
  tone: MeetingPresentationTone
}

export interface ResumeGuardResult {
  disabled: boolean
  reason?: string
  budgetAddition?: string
}

const STAGE_LABEL: Record<MeetingStage, string> = {
  opening: '独立发言',
  triage: '主持人归纳',
  rebuttal: '分歧回应',
  verdict: '最终定稿'
}

export function meetingRootId(meetingId: string): string { return `meeting:${meetingId}` }

export function currentMeetingRound(meeting: Meeting, turns: readonly MeetingTurn[]): number {
  return turns.reduce((round, turn) => turn.meetingId === meeting.id && Number.isSafeInteger(turn.round)
    ? Math.max(round, turn.round) : round, Math.max(1, meeting.round || 0))
}

export function isMeetingInternalTask(task: Pick<Task, 'meetingTaskRole' | 'suppressIssue' | 'trigger' | 'officeAgentId'>): boolean {
  return task.meetingTaskRole === 'member' || task.meetingTaskRole === 'investigation'
    || (task.meetingTaskRole !== 'container' && !!task.suppressIssue && task.trigger === 'meeting' && !task.officeAgentId)
}

export function currentTurnsList(meeting: Pick<Meeting, 'currentTurns' | 'currentTurn'>): MeetingCurrentTurn[] {
  if (meeting.currentTurns && meeting.currentTurns.length > 0) return meeting.currentTurns
  return meeting.currentTurn ? [meeting.currentTurn] : []
}

function isRebuttalConfirmationOnly(
  meeting: Pick<Meeting, 'stage'> & Partial<Pick<Meeting, 'minutes' | 'disputes'>>
): boolean {
  if (meeting.stage !== 'rebuttal') return false
  const minutes = meeting.minutes ?? []
  const latestMinutes = minutes.length ? minutes[minutes.length - 1] : undefined
  const disputes = latestMinutes?.disputes ?? meeting.disputes ?? []
  if (disputes.some((d) => d.status === 'open' && !d.needsChair)) return false
  return (latestMinutes?.blocking ?? []).some((item) => item.coveredBy === 'consensus' && !item.confirmation)
}

export function meetingStageLabel(
  meeting: Pick<Meeting, 'stage' | 'currentTurns' | 'currentTurn'> & Partial<Pick<Meeting, 'minutes' | 'disputes'>>
): string {
  if (isRebuttalConfirmationOnly(meeting)) return '意见确认'
  if (meeting.stage && STAGE_LABEL[meeting.stage]) return STAGE_LABEL[meeting.stage]
  const activePhase = meeting.currentTurns?.[0]?.phase ?? meeting.currentTurn?.phase
  if (activePhase && activePhase in STAGE_LABEL) return STAGE_LABEL[activePhase as MeetingStage]
  if (activePhase === 'report') return '汇报'
  if (activePhase === 'challenge') return '质疑'
  if (activePhase === 'defense') return '答辩'
  if (activePhase === 'synthesis') return '综合'
  return '独立发言'
}

export function meetingResultTag(meeting: Meeting): MeetingResultTag {
  if (meeting.status === 'cancelled' || meeting.status === 'failed') {
    return { label: '会议未完成', tone: 'bad' }
  }
  if (meeting.status === 'active' || meeting.status === 'draft') {
    return { label: '讨论中，尚未定稿', tone: 'running' }
  }

  const minutes = meeting.minutes ?? []
  const latestMinutes = minutes.length ? minutes[minutes.length - 1] : undefined
  const rawDisputes = latestMinutes?.disputes ?? meeting.disputes ?? []
  const openDisputesCount = rawDisputes.filter((d) => d.status === 'open').length
  const ruledDisputesCount = rawDisputes.filter((d) => d.status === 'ruled').length

  if (meeting.status === 'waiting_user') {
    return openDisputesCount > 0
      ? { label: '未达成共识，等你决定', tone: 'wait' }
      : { label: '等待确认', tone: 'wait' }
  }

  if (openDisputesCount > 0) {
    return { label: '提前散会（保留未决分歧）', tone: 'wait' }
  }
  if (latestMinutes?.outcome === 'consensus') {
    return { label: '已达成共识', tone: 'done' }
  }
  if (latestMinutes?.outcome === 'user_ruling' || ruledDisputesCount > 0 || meeting.stopReason === 'user_ruling') {
    return { label: '主席裁定', tone: 'rule' }
  }
  if (latestMinutes?.outcome === undefined) {
    return { label: '历史纪要', tone: 'done' }
  }
  return { label: '未达成共识', tone: 'wait' }
}

export function blockingResolutionLabel(item: MeetingBlockingResolution, status: Meeting['status']): string {
  if (item.confirmation === 'accepted') return '提出者已确认解决'
  if (item.confirmation === 'self') return '主持人本人提出，已处理'
  if (item.confirmation === 'held') return item.ref ? `提出者不认可，已转为分歧 ${item.ref}` : '提出者不认可，已转为分歧'
  if (item.coveredBy === 'consensus') {
    return status === 'draft' || status === 'active' || status === 'waiting_user'
      ? '等提出者确认'
      : '已并入共识'
  }
  return item.ref ? `已转为分歧 ${item.ref}` : '已转为分歧'
}

/** 与后端 MeetingController.unansweredChairTurns 完全一致 */
export function unansweredChairTurns(meeting: Meeting, turns: readonly MeetingTurn[]): MeetingTurn[] {
  const answered = new Set<string>()
  for (const entry of meeting.minutes ?? []) {
    for (const row of entry.chairResponses ?? []) {
      if (row.verdict !== 'unanswered') answered.add(row.turnId)
    }
  }
  return turns
    .filter((turn) => (!turn.meetingId || turn.meetingId === meeting.id)
      && turn.purpose === 'chair'
      && turn.status === 'done'
      && !answered.has(turn.id))
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0) || a.id.localeCompare(b.id))
}

export function resumeGuard(meeting: Meeting, turns: readonly MeetingTurn[]): ResumeGuardResult {
  if (meeting.status !== 'waiting_user') return { disabled: false }

  const unanswered = unansweredChairTurns(meeting, turns)
  const stage = meeting.stage ?? 'opening'
  const minutes = meeting.minutes ?? []
  const latestMinutes = minutes.length ? minutes[minutes.length - 1] : undefined
  const disputes = latestMinutes?.disputes ?? meeting.disputes ?? []
  const openDisputes = disputes.filter((d) => d.status === 'open')
  const hasPendingConfirmations = (latestMinutes?.blocking ?? []).some((item) => item.coveredBy === 'consensus' && !item.confirmation)
  const triageDoneChairOnly = stage === 'triage'
    && meeting.triageCompletedRound !== undefined
    && meeting.triageCompletedRound === meeting.round
    && openDisputes.length > 0
    && openDisputes.every((d) => d.needsChair === true)
    && !hasPendingConfirmations
  if (
    meeting.flow === MEETING_FLOW_VERSION
    && unanswered.length === 0
    && (
      (stage === 'verdict' && meeting.verdictCompletedRound !== undefined && meeting.verdictCompletedRound === meeting.round)
      || triageDoneChairOnly
    )
  ) {
    return {
      disabled: true,
      reason: '先在下方补充要求，或直接裁定分歧'
    }
  }

  const additions: string[] = []
  const maxSpeeches = meeting.maxSpeeches ?? (2 * (meeting.participants?.length ?? 0) + 2)
  const speechCount = meeting.speechCount ?? 0
  if (meeting.stopReason === 'budget' && speechCount >= maxSpeeches) {
    additions.push(`追加 ${(meeting.participants?.length ?? 0) + 2} 次发言`)
  }
  const usedTokens = meeting.usage?.totalTokens ?? 0
  if (meeting.maxTokens !== undefined && usedTokens >= meeting.maxTokens) {
    const step = meeting.tokenBudgetStep ?? meeting.maxTokens
    additions.push(`追加 ${formatTokenCount(step)} tokens`)
  }

  return {
    disabled: false,
    ...(additions.length > 0 ? { budgetAddition: `继续将${additions.join('、')}` } : {})
  }
}

export function meetingPresentation(meeting: Meeting, nameOf?: (agentId: string) => string): MeetingPresentation {
  const resolveName = (agentId: string) => nameOf?.(agentId) || agentId

  if (meeting.stopState === 'failed') {
    const pendingNames = (meeting.pendingExits ?? []).map(resolveName).filter(Boolean)
    const detail = pendingNames.length > 0
      ? `${pendingNames.join('、')}没有确认退出，可能仍在运行`
      : meeting.blockedReason || '仍有会议执行未取得退出证明，不能视为停止成功或删除。'
    return { label: '停止受阻', detail, status: 'failed', tone: 'bad' }
  }

  if (meeting.stopState === 'stopping') {
    const pendingCount = meeting.pendingExits?.length ?? 0
    const detail = pendingCount > 0
      ? `正在停止：还有 ${pendingCount} 位没有确认退出`
      : '已请求停止整场会议，正在等待成员和内部调查的退出确认。独立咨询办公室不受影响。'
    return { label: '正在停止', detail, status: 'queued', tone: 'wait' }
  }

  if (meeting.deleting) {
    return { label: '正在删除', detail: '正在核验整场会议的退出证明并清理任务和日志。', status: 'queued', tone: 'wait' }
  }

  if (meeting.status === 'cancelled') {
    return meeting.executionEpoch === undefined
      ? {
          label: '历史已取消',
          detail: '旧记录没有提供整场会议的退出证明；清理仍由宿主核验，不能从页面状态推断进程已退出。',
          status: 'cancelled',
          tone: 'wait'
        }
      : {
          label: '已停止',
          detail: '会议停止已完成。独立咨询办公室不归本会议停止或删除。',
          status: 'cancelled',
          tone: 'wait'
        }
  }

  if (meeting.flow === 3 && meeting.room) {
    if (isDone(meeting)) return { label: '已结束', detail: '会议已结束', status: 'done', tone: 'done' }
    const detail = roomStatus(meeting, null, [], resolveName).text
    if (meeting.status === 'failed') return { label: '执行失败', detail, status: 'failed', tone: 'bad' }
    if (meeting.status === 'draft') return { label: '待开始', detail, status: 'queued', tone: 'wait' }
    if (meeting.status === 'waiting_user') return { label: '等你决定', detail, status: 'queued', tone: 'wait' }
    return { label: meeting.pauseRequested ? '正在暂停' : '进行中', detail, status: 'running', tone: 'running' }
  }

  const minutes = meeting.minutes ?? []
  const participants = meeting.participants ?? []
  const latestMinutes = minutes.length ? minutes[minutes.length - 1] : undefined
  const disputes = latestMinutes?.disputes ?? meeting.disputes ?? []

  if (meeting.status === 'concluded') {
    const openCount = disputes.filter((d) => d.status === 'open').length
    const ruledCount = disputes.filter((d) => d.status === 'ruled').length
    const outcome = latestMinutes?.outcome
    if (openCount > 0) {
      return {
        label: '已结束',
        detail: ruledCount > 0
          ? `会议已提前结束，${ruledCount} 个分歧由你裁定，${openCount} 个未决分歧已原样保留`
          : `会议已提前结束，${openCount} 个未决分歧已原样保留`,
        status: 'done',
        tone: 'done'
      }
    }
    if (outcome === 'user_ruling' || meeting.stopReason === 'user_ruling' || ruledCount > 0) {
      return {
        label: '已结束',
        detail: ruledCount > 0
          ? `会议已结束，${ruledCount} 个分歧由你裁定`
          : latestMinutes?.headline === '主席提前散会，尚未归纳'
            ? '会议已提前散会，尚未归纳结论'
            : '会议已提前结束，已按当前结论收尾',
        status: 'done',
        tone: 'done'
      }
    }
    if (meeting.flow === MEETING_FLOW_VERSION || outcome === 'consensus' || meeting.stopReason === 'converged') {
      return {
        label: '已结束',
        detail: '会议已结束，没有未决分歧',
        status: 'done',
        tone: 'done'
      }
    }
    return {
      label: '已完成',
      detail: '公开讨论已结束；纪要和逐成员确认保留在时间线。行动项执行需要单独批准。',
      status: 'done',
      tone: 'done'
    }
  }

  if (meeting.status === 'failed') {
    return {
      label: '执行失败',
      detail: meeting.blockedReason || '执行失败不代表整场进程退出已确认；恢复和删除由宿主重新核验。',
      status: 'failed',
      tone: 'bad'
    }
  }

  if (meeting.status === 'waiting_user') {
    const openCount = disputes.filter((d) => d.status === 'open').length
    if (meeting.stopReason === 'insufficient_speeches') {
      return {
        label: '等你决定',
        detail: meeting.blockedReason || '有效独立发言不足 2 份，继续时将只补跑缺席成员',
        status: 'queued',
        tone: 'wait'
      }
    }
    if (meeting.stopReason === 'budget') {
      const base = meeting.blockedReason || '会议预算已耗尽，你可以点“继续”追加额度，或按现在的结论散会'
      return {
        label: '等你决定',
        detail: openCount > 0 ? `${base}；有 ${openCount} 个分歧等你决定` : base,
        status: 'queued',
        tone: 'wait'
      }
    }
    if (meeting.stopReason === 'user_pause') {
      return {
        label: '等你决定',
        detail: openCount > 0
          ? `会议已暂停，有 ${openCount} 个分歧等你决定`
          : '会议已暂停，可以补充要求或点“继续”恢复',
        status: 'queued',
        tone: 'wait'
      }
    }
    if (openCount > 0) {
      return {
        label: '等你决定',
        detail: `有 ${openCount} 个分歧等你决定`,
        status: 'queued',
        tone: 'wait'
      }
    }
    return {
      label: '等你决定',
      detail: meeting.blockedReason || '等待你的补充要求或决定',
      status: 'queued',
      tone: 'wait'
    }
  }

  if (meeting.status === 'draft') {
    return { label: '待开始', detail: '会议已创建，尚未启动成员会话。', status: 'queued', tone: 'wait' }
  }

  // active
  const activeTurns = currentTurnsList(meeting)
  if (meeting.pauseRequested) {
    const detail = activeTurns.length > 0
      ? `正在暂停：不会再有新发言，等 ${activeTurns.length} 位说完当前这段`
      : '正在暂停：不会再有新发言，等待当前阶段收束'
    return { label: '正在暂停', detail, status: 'running', tone: 'wait' }
  }

  if (meeting.stage === 'opening') {
    const count = activeTurns.length || participants.length
    return {
      label: '独立发言',
      detail: `${count} 位成员正在各自发言，互相看不到对方的内容`,
      status: 'running',
      tone: 'running'
    }
  }
  if (meeting.stage === 'triage') {
    return { label: '主持人归纳', detail: '主持人正在归纳各方意见', status: 'running', tone: 'running' }
  }
  if (meeting.stage === 'rebuttal') {
    if (isRebuttalConfirmationOnly(meeting)) {
      return { label: '等待确认', detail: '正在请提出者确认意见是否已解决', status: 'running', tone: 'running' }
    }
    const involvedCount = activeTurns.length || (() => {
      const ids = new Set<string>()
      for (const dispute of disputes) {
        if (dispute.status === 'open' && !dispute.needsChair) {
          for (const pos of dispute.positions) ids.add(pos.agentId)
        }
      }
      return ids.size || participants.length
    })()
    return { label: '分歧回应', detail: `${involvedCount} 位成员正在回应分歧`, status: 'running', tone: 'running' }
  }
  if (meeting.stage === 'verdict') {
    return { label: '最终定稿', detail: '主持人正在整理最终结论', status: 'running', tone: 'running' }
  }

  if (meeting.flow === MEETING_FLOW_VERSION) {
    return { label: '正在准备', detail: '正在准备会议成员，马上进入独立发言。', status: 'running', tone: 'running' }
  }

  return {
    label: activeTurns.length > 0 ? '讨论中' : '正在准备',
    detail: activeTurns.length > 0
      ? '成员正在发言；工具和执行过程可在成员侧栏查看。'
      : '正在准备会议成员。',
    status: 'running',
    tone: 'running'
  }
}

export function currentMeetingSpeech(meeting: Meeting, turns: readonly MeetingTurn[]): MeetingTurn | null {
  if (meeting.status !== 'active' || meeting.stopState || meeting.deleting) return null
  const activeAgents = new Set(currentTurnsList(meeting).map((item) => item.agentId))
  if (activeAgents.size === 0) return null
  return [...turns].reverse().find(
    (turn) => activeAgents.has(turn.agentId) && turn.status === 'speaking' && turn.purpose !== 'chair'
  ) ?? null
}

export function meetingForNavigation(id: string, tasks: readonly Task[], meetings: readonly Meeting[]): Meeting | null {
  const direct = meetings.find((meeting) => id === meetingRootId(meeting.id) || id === meeting.id)
  if (direct) return direct
  const task = tasks.find((item) => item.id === id)
  if (task && isMeetingInternalTask(task)) return null
  return meetings.find((meeting) => (meeting.ownsIssue !== false || task?.meetingTaskRole === 'container')
    && (id === meeting.issueId || id === meeting.containerTaskId || task?.meetingId === meeting.id || task?.issueId === meeting.issueId)) ?? null
}

export function meetingNavigationTasks(tasks: readonly Task[], meetings: readonly Meeting[], issues: readonly Issue[]): Task[] {
  const issueById = new Map(issues.map((item) => [item.id, item]))
  return [...tasks, ...meetings.map((meeting): Task => {
    const issue = issueById.get(meeting.issueId)
    return {
      id: meetingRootId(meeting.id), title: issue?.title ?? meeting.topic, prompt: issue?.description ?? meeting.topic,
      workdir: meeting.workdir ?? '', backend: 'meeting', issueId: meeting.issueId, meetingId: meeting.id,
      meetingTaskRole: 'container', status: meetingPresentation(meeting).status, createdAt: meeting.createdAt,
      startedAt: meeting.createdAt, endedAt: meeting.concludedAt, eventCount: 0
    }
  })]
}

export function meetingNavigationCatalog(tasks: readonly Task[], meetings: readonly Meeting[], issues: readonly Issue[]) {
  const taskById = new Map(tasks.map((item) => [item.id, item]))
  const meetingById = new Map(meetings.map((item) => [item.id, item]))
  const issueById = new Map(issues.map((item) => [item.id, item]))
  const catalog = meetingNavigationTasks(tasks, meetings, issues).map((task) => {
    const internal = isMeetingInternalTask(task)
    const meeting = task.meetingId ? meetingById.get(task.meetingId) ?? null : meetingForNavigation(task.id, tasks, meetings)
    const root = meeting ? meetingRootId(meeting.id) : undefined
    let tabGroupKey: string | undefined
    if (!task.parentTaskId && !task.id.startsWith('meeting:') && !root) {
      let origin = task
      const visited = new Set([task.id])
      while (origin.continuesFrom && !visited.has(origin.continuesFrom)) {
        const previous = taskById.get(origin.continuesFrom)
        if (!previous) break
        visited.add(previous.id)
        origin = previous
      }
      const issueId = task.issueId?.trim() || origin.issueId?.trim()
      if (issueId) tabGroupKey = `issue:${issueId}`
      else if (origin.id !== task.id) tabGroupKey = `relay:${origin.id}`
    }
    return { id: task.id, title: task.title, parentTaskId: task.parentTaskId, ...(root && root !== task.id ? { viewRootId: root } : {}), ...(internal ? { hidden: true } : {}), ...(tabGroupKey ? { tabGroupKey } : {}) }
  })
  const ids = new Set(catalog.map((item) => item.id))
  for (const meeting of meetings) {
    const title = issueById.get(meeting.issueId)?.title ?? meeting.topic
    for (const id of [meeting.id, meeting.containerTaskId, ...(meeting.ownsIssue !== false ? [meeting.issueId] : [])]) {
      if (!id || ids.has(id)) continue
      catalog.push({ id, title, parentTaskId: undefined, viewRootId: meetingRootId(meeting.id) })
      ids.add(id)
    }
  }
  return catalog
}

export function meetingNavigationEntries(tasks: readonly Task[], meetings: readonly Meeting[], issues: readonly Issue[]): Task[] {
  return meetingNavigationTasks(tasks, meetings, issues).filter((task) => {
    if (isMeetingInternalTask(task)) return false
    const meeting = meetingForNavigation(task.id, tasks, meetings)
    return !meeting || task.id === meetingRootId(meeting.id)
  })
}

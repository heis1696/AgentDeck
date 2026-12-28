import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import type { Task } from '../../../../shared/types'
import { isSuspendedRunning, SUSPENDED_RUNNING_LABEL } from '../../labels'
import { meetingPresentation, meetingStageLabel } from '../meeting/meetingViewState'

export type MissionNodeKind = 'task' | 'round' | 'council' | 'council_member' | 'consult' | 'meeting'

export interface MissionTreeNode {
  id: string
  kind: MissionNodeKind
  title: string
  subtitle: string
  status: string
  suspended?: boolean
  taskId?: string
  councilId?: string
  consultId?: string
  meetingId?: string
  depth: number
  children: MissionTreeNode[]
  parentId: string | null
  workerIndex?: number
  backend?: string
  roundIndex?: number
  roundStats?: { total: number; done: number; running: number; failed: number; cancelled: number; queued: number; allSettled: boolean }
  startedAt?: number
  endedAt?: number
}

export type RelayEdgeKind = 'root' | 'phase' | 'context' | 'transfer'

export interface RelayChainEntry {
  task: Task
  stage: number
  sessionIndex?: number
  handoffCount?: number
  edgeKind: RelayEdgeKind
  stageTaskId: string
}

export interface RelayMetrics {
  stage: number
  totalStages: number
  sessionIndex?: number
  totalSessions: number
  handoffCount?: number
  stageEntries: RelayChainEntry[]
}

function taskSortOrder(a: Task, b: Task): number {
  const ai = a.workerIndex ?? Number.MAX_SAFE_INTEGER
  const bi = b.workerIndex ?? Number.MAX_SAFE_INTEGER
  if (ai !== bi) return ai - bi
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

function resolveRelayEdgeKind(entry: Task, index: number): RelayEdgeKind {
  if (entry.transfer) return 'transfer'
  if (index === 0 && !entry.continuesFrom) return 'root'
  if (entry.relayMode === 'context') return 'context'
  return 'phase'
}

/**
 * 沿 continuesFrom 构造完整接力/会话谱系链（从第 1 棒到最新一棒，防环）：
 * - transfer 独立，不计入阶段升阶也不计入 handoffCount；
 * - relayMode === 'context' 表示同阶段换会话续做，不升阶但计入 handoffCount；
 * - 旧记录缺省 relayMode 按 phase（升阶）兼容；
 * - 若链头缺少更早历史且未提供 sessionIndex / handoffCount，则仅输出可确知的字段。
 */
export function buildRelayChain(task: Task, tasks: readonly Task[]): RelayChainEntry[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const successors = new Map<string, Task>()
  for (const candidate of tasks) {
    const parent = candidate.continuesFrom
    if (!parent || candidate.issueId !== task.issueId) continue
    const prior = successors.get(parent)
    if (!prior || (prior.status === 'cancelled' && candidate.status !== 'cancelled')) successors.set(parent, candidate)
  }
  const backward: Task[] = [task]
  const seen = new Set<string>([task.id])
  let cursor = task.continuesFrom ? byId.get(task.continuesFrom) : undefined
  while (cursor && cursor.issueId === task.issueId && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    backward.push(cursor)
    cursor = cursor.continuesFrom ? byId.get(cursor.continuesFrom) : undefined
  }
  const chain = backward.reverse()
  let tail = task
  while (true) {
    const next = successors.get(tail.id)
    if (!next || seen.has(next.id)) break
    seen.add(next.id)
    chain.push(next)
    tail = next
  }

  const edgeKinds = chain.map((entry, index) => resolveRelayEdgeKind(entry, index))
  const relStage = new Array<number>(chain.length).fill(0)
  const relSession = new Array<number>(chain.length).fill(0)
  const relHandoff = new Array<number>(chain.length).fill(0)
  for (let i = 1; i < chain.length; i++) {
    relSession[i] = relSession[i - 1] + 1
    relHandoff[i] = relHandoff[i - 1] + (edgeKinds[i] === 'transfer' ? 0 : 1)
    relStage[i] = relStage[i - 1] + (edgeKinds[i] === 'phase' ? 1 : 0)
  }

  let anchorStageIdx = -1
  let anchorSessionIdx = -1
  let anchorHandoffIdx = -1
  for (let i = chain.length - 1; i >= 0; i--) {
    const p = chain[i].relayProgress
    if (!p) continue
    if (anchorStageIdx < 0) anchorStageIdx = i
    if (anchorSessionIdx < 0 && typeof p.sessionIndex === 'number') anchorSessionIdx = i
    if (anchorHandoffIdx < 0 && typeof p.handoffCount === 'number') anchorHandoffIdx = i
  }

  const baseStage = anchorStageIdx >= 0
    ? Math.max(1, chain[anchorStageIdx].relayProgress!.stage - relStage[anchorStageIdx])
    : 1
  const stageShifted = baseStage > 1
  const fromRoot = !chain[0].continuesFrom && !stageShifted

  const sessionKnown = anchorSessionIdx >= 0 || fromRoot
  const baseSession = anchorSessionIdx >= 0
    ? Math.max(1, chain[anchorSessionIdx].relayProgress!.sessionIndex! - relSession[anchorSessionIdx])
    : 1

  const handoffKnown = anchorHandoffIdx >= 0 || fromRoot
  const baseHandoff = anchorHandoffIdx >= 0
    ? Math.max(0, chain[anchorHandoffIdx].relayProgress!.handoffCount! - relHandoff[anchorHandoffIdx])
    : 0

  let currentStageTaskId = chain[0].id
  return chain.map((entry, index) => {
    const p = entry.relayProgress
    const edgeKind = edgeKinds[index]
    if (p?.stageTaskId) currentStageTaskId = p.stageTaskId
    else if (index === 0 || edgeKind === 'phase') currentStageTaskId = entry.id
    return {
      task: entry,
      stage: p?.stage ?? (baseStage + relStage[index]),
      ...(sessionKnown ? { sessionIndex: p?.sessionIndex ?? (baseSession + relSession[index]) } : {}),
      ...(handoffKnown ? { handoffCount: p?.handoffCount ?? (baseHandoff + relHandoff[index]) } : {}),
      edgeKind,
      stageTaskId: currentStageTaskId
    }
  })
}

export function resolveRelayMetrics(task: Task, relays: readonly RelayChainEntry[]): RelayMetrics {
  const activeEntry = relays.find((entry) => entry.task.id === task.id)
  const stage = task.relayProgress?.stage ?? activeEntry?.stage ?? 1
  const totalStages = Math.max(stage, ...relays.map((entry) => entry.stage))
  const sessionIndex = task.relayProgress?.sessionIndex ?? activeEntry?.sessionIndex
  const handoffCount = task.relayProgress?.handoffCount ?? activeEntry?.handoffCount
  const totalSessions = Math.max(relays.length, sessionIndex ?? relays.length)
  const stageEntries = relays.filter((entry) => entry.stage === stage)
  return { stage, totalStages, sessionIndex, totalSessions, handoffCount, stageEntries }
}

export function formatRelayTrailStep(entry: RelayChainEntry): string {
  const sessionPart = entry.sessionIndex != null ? ` · 会话 ${entry.sessionIndex}` : ''
  if (entry.edgeKind === 'transfer') return `转接${sessionPart}`
  if (entry.edgeKind === 'context') return `同阶段续做${sessionPart}`
  return `第 ${entry.stage} 阶段${sessionPart}`
}

/**
 * 为当前根任务构建统一执行拓扑树：领队 → 嵌套派单（含二/三层子单）+ 脑内会议（含成员实况）+ 关联团队会议。
 * 纯函数，零 React/DOM 依赖。
 */
export function buildMissionTree(
  rootTask: Task,
  tasks: readonly Task[],
  councils: readonly InnerCouncilRecord[],
  attachedMeetings: readonly Meeting[],
  consults: readonly ConsultRecord[] = []
): MissionTreeNode {
  const byParent = new Map<string, Task[]>()
  for (const item of tasks) {
    if (!item.parentTaskId || item.council || item.consult || item.officeAgentId || item.meetingTaskRole === 'member' || item.meetingTaskRole === 'investigation') continue
    const list = byParent.get(item.parentTaskId) ?? []
    list.push(item)
    byParent.set(item.parentTaskId, list)
  }
  const councilsByParent = new Map<string, InnerCouncilRecord[]>()
  for (const council of councils) {
    const list = councilsByParent.get(council.parentTaskId) ?? []
    list.push(council)
    councilsByParent.set(council.parentTaskId, list)
  }
  const consultsByParent = new Map<string, ConsultRecord[]>()
  for (const consult of consults) {
    const list = consultsByParent.get(consult.parentTaskId) ?? []
    list.push(consult)
    consultsByParent.set(consult.parentTaskId, list)
  }

  const visited = new Set<string>()

  const buildTaskNode = (task: Task, depth: number, parentId: string | null): MissionTreeNode => {
    visited.add(task.id)
    const children: MissionTreeNode[] = []

    const nodeCouncils = (councilsByParent.get(task.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt)
    for (const council of nodeCouncils) {
      const councilNodeId = `council:${council.id}`
      const memberNodes: MissionTreeNode[] = council.members.map((member) => ({
        id: member.taskId,
        kind: 'council_member',
        title: member.name,
        subtitle: `${member.backend}${member.model ? ` · ${member.model}` : ''}`,
        status: member.status === 'pending' ? 'queued' : member.status,
        taskId: member.taskId,
        councilId: council.id,
        depth: depth + 2,
        children: [],
        parentId: councilNodeId,
        backend: member.backend
      }))
      children.push({
        id: councilNodeId,
        kind: 'council',
        title: `脑内会议 · ${council.topic}`,
        subtitle: `${council.members.length} 专家 · 第 ${council.currentRound}/${council.plannedRounds} 轮`,
        status: council.status,
        councilId: council.id,
        depth: depth + 1,
        children: memberNodes,
        parentId: task.id
      })
    }

    const nodeConsults = (consultsByParent.get(task.id) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt)
    for (const consult of nodeConsults) {
      const consultNodeId = `consult:${consult.id}`
      const normalizedStatus = consult.status === 'pending_confirm'
        ? 'queued'
        : consult.status === 'rejected'
          ? 'cancelled'
          : consult.status
      const statusHint = consult.status === 'pending_confirm'
        ? '待确认'
        : consult.status === 'running'
          ? '讨论中'
          : consult.status === 'done'
            ? `${consult.rounds.length} 轮 · 已回复`
            : consult.status === 'rejected'
              ? '已跳过'
              : consult.status === 'cancelled'
                ? '已中止'
                : '失败'
      children.push({
        id: consultNodeId,
        kind: 'consult',
        title: `专项咨询 · ${consult.targetAgentName}`,
        subtitle: `${consult.targetModel || consult.targetBackend} · ${statusHint}`,
        status: normalizedStatus,
        consultId: consult.id,
        ...(consult.childTaskId ? { taskId: consult.childTaskId } : {}),
        depth: depth + 1,
        children: [],
        parentId: task.id,
        backend: consult.targetBackend,
        startedAt: consult.createdAt,
        endedAt: consult.endedAt
      })
    }

    const childTasks = (byParent.get(task.id) ?? []).slice().sort(taskSortOrder)
    const rounds: Task[][] = []
    for (const child of childTasks) {
      if (visited.has(child.id)) continue
      const current = rounds[rounds.length - 1]
      const hasDifferentRun = current && child.delegateSourceRunId && current.some(
        (entry) => entry.delegateSourceRunId && entry.delegateSourceRunId !== child.delegateSourceRunId
      )
      const previousSettled = current && current.every((entry) =>
        entry.status !== 'running' && entry.status !== 'queued' &&
        typeof entry.endedAt === 'number' && Number.isFinite(entry.endedAt) && entry.endedAt > 0
      )
      const afterPrevious = previousSettled && child.createdAt > Math.max(...current.map((entry) => entry.endedAt!))
      if (!current || hasDifferentRun || afterPrevious) rounds.push([child])
      else current.push(child)
    }
    for (const [index, round] of rounds.entries()) {
      const roundIndex = index + 1
      const id = `round:${task.id}:${roundIndex}`
      const count = (status: Task['status']) => round.filter((entry) => entry.status === status).length
      const done = count('done')
      const running = count('running')
      const failed = count('failed')
      const cancelled = count('cancelled')
      const queued = count('queued')
      const starts = round.map((entry) => entry.startedAt).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      const ends = round.map((entry) => entry.endedAt).filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0)
      children.push({
        id, kind: 'round', title: `第 ${roundIndex} 轮派单`, subtitle: '',
        status: running ? 'running' : failed ? 'failed' : queued ? 'queued' : done ? 'done' : 'cancelled',
        depth: depth + 1, parentId: task.id, roundIndex,
        roundStats: { total: round.length, done, running, failed, cancelled, queued, allSettled: running === 0 && queued === 0 },
        startedAt: starts.length ? Math.min(...starts) : undefined,
        endedAt: ends.length === round.length ? Math.max(...ends) : undefined,
        children: round.filter((child) => !visited.has(child.id)).map((child) => buildTaskNode(child, depth + 2, id))
      })
    }

    if (depth === 0) {
      for (const meeting of attachedMeetings) {
        if (meeting.ownsIssue === false) continue
        const meetingNodeId = `meeting:${meeting.id}`
        const presentation = meetingPresentation(meeting)
        const isV2 = meeting.flow === 2 || meeting.stage !== undefined || meeting.speechCount !== undefined || meeting.maxSpeeches !== undefined
        const speechCount = meeting.speechCount ?? 0
        const maxSpeeches = meeting.maxSpeeches ?? (2 * meeting.participants.length + 2)
        const progress = isV2
          ? (meeting.status === 'concluded' || meeting.status === 'cancelled'
            ? ` · 共 ${speechCount} 次发言`
            : ` · ${speechCount}/${maxSpeeches} 次发言`)
          : ''
        const stageText = meeting.status === 'active' && !meeting.pauseRequested && !meeting.stopState && !meeting.deleting
          ? meetingStageLabel(meeting)
          : presentation.label
        children.push({
          id: meetingNodeId,
          kind: 'meeting',
          title: `团队会议 · ${meeting.topic}`,
          subtitle: `${stageText}${progress} · ${meeting.participants.length} 成员`,
          status: presentation.status,
          meetingId: meeting.id,
          depth: 1,
          children: [],
          parentId: task.id
        })
      }
    }

    const suspended = isSuspendedRunning(task)
    const backendLabel = task.investigation ? `${task.backend} · 只读调查` : task.backend
    const subtitle = task.parked && task.status === 'queued'
      ? `${backendLabel} · 等你启动`
      : suspended
        ? `${backendLabel} · ${SUSPENDED_RUNNING_LABEL}`
        : backendLabel

    return {
      id: task.id,
      kind: 'task',
      title: task.title,
      subtitle,
      status: task.status,
      ...(suspended ? { suspended: true } : {}),
      taskId: task.id,
      depth,
      children,
      parentId,
      workerIndex: task.workerIndex,
      backend: task.backend,
      startedAt: task.startedAt,
      endedAt: task.endedAt
    }
  }

  return buildTaskNode(rootTask, 0, null)
}

export function flattenMissionNodes(root: MissionTreeNode): MissionTreeNode[] {
  const out: MissionTreeNode[] = [root]
  for (const child of root.children) out.push(...flattenMissionNodes(child))
  return out
}

function searchBreadcrumb(node: MissionTreeNode, targetId: string): MissionTreeNode[] | null {
  if (node.id === targetId) return [node]
  for (const child of node.children) {
    const sub = searchBreadcrumb(child, targetId)
    if (sub) return [node, ...sub]
  }
  return null
}

export function findBreadcrumb(root: MissionTreeNode, targetId: string): MissionTreeNode[] {
  return (searchBreadcrumb(root, targetId) ?? [root]).filter((node) => node.kind !== 'round')
}

export function countDescendantStats(root: MissionTreeNode): { total: number; running: number; failed: number; queued: number } {
  const all = flattenMissionNodes(root).slice(1).filter((n) => n.kind === 'task')
  return {
    total: all.length,
    running: all.filter((n) => n.status === 'running').length,
    failed: all.filter((n) => n.status === 'failed').length,
    queued: all.filter((n) => n.status === 'queued').length
  }
}

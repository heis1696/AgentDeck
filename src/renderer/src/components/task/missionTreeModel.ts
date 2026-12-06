import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import type { Task } from '../../../../shared/types'

export type MissionNodeKind = 'task' | 'council' | 'council_member' | 'meeting'

export interface MissionTreeNode {
  id: string
  kind: MissionNodeKind
  title: string
  subtitle: string
  status: string
  taskId?: string
  councilId?: string
  meetingId?: string
  depth: number
  children: MissionTreeNode[]
  parentId: string | null
  workerIndex?: number
  backend?: string
}

export interface RelayChainEntry {
  task: Task
  stage: number
}

function taskSortOrder(a: Task, b: Task): number {
  const ai = a.workerIndex ?? Number.MAX_SAFE_INTEGER
  const bi = b.workerIndex ?? Number.MAX_SAFE_INTEGER
  if (ai !== bi) return ai - bi
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

/**
 * 沿 continuesFrom 构造完整阶段接力链（从第 1 棒到最新一棒，防环）。
 */
export function buildRelayChain(task: Task, tasks: readonly Task[]): RelayChainEntry[] {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const backward: Task[] = [task]
  const seen = new Set<string>([task.id])
  let cursor = task.continuesFrom ? byId.get(task.continuesFrom) : undefined
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    backward.unshift(cursor)
    cursor = cursor.continuesFrom ? byId.get(cursor.continuesFrom) : undefined
  }
  const chain: Task[] = [...backward]
  let tail = task
  while (true) {
    const next = tasks.find((candidate) => candidate.continuesFrom === tail.id && !seen.has(candidate.id))
    if (!next) break
    seen.add(next.id)
    chain.push(next)
    tail = next
  }
  return chain.map((entry, index) => ({ task: entry, stage: index + 1 }))
}

/**
 * 为当前根任务构建统一执行拓扑树：领队 → 嵌套派单（含二/三层子单）+ 脑内会议（含成员实况）+ 关联团队会议。
 * 纯函数，零 React/DOM 依赖。
 */
export function buildMissionTree(
  rootTask: Task,
  tasks: readonly Task[],
  councils: readonly InnerCouncilRecord[],
  attachedMeetings: readonly Meeting[]
): MissionTreeNode {
  const byParent = new Map<string, Task[]>()
  for (const item of tasks) {
    if (!item.parentTaskId || item.council || item.officeAgentId || item.meetingTaskRole === 'member' || item.meetingTaskRole === 'investigation') continue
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

    const childTasks = (byParent.get(task.id) ?? []).slice().sort(taskSortOrder)
    for (const child of childTasks) {
      if (visited.has(child.id)) continue
      children.push(buildTaskNode(child, depth + 1, task.id))
    }

    if (depth === 0) {
      for (const meeting of attachedMeetings) {
        if (meeting.ownsIssue === false) continue
        const meetingNodeId = `meeting:${meeting.id}`
        children.push({
          id: meetingNodeId,
          kind: 'meeting',
          title: `团队会议 · ${meeting.topic}`,
          subtitle: `第 ${meeting.round}/${meeting.maxRounds} 轮 · ${meeting.participants.length} 成员`,
          status: meeting.status === 'active' ? 'running' : meeting.status === 'concluded' ? 'done' : meeting.status === 'failed' ? 'failed' : 'queued',
          meetingId: meeting.id,
          depth: 1,
          children: [],
          parentId: task.id
        })
      }
    }

    const subtitle = task.parked && task.status === 'queued'
      ? `${task.backend} · 等你启动`
      : task.backend

    return {
      id: task.id,
      kind: 'task',
      title: task.title,
      subtitle,
      status: task.status,
      taskId: task.id,
      depth,
      children,
      parentId,
      workerIndex: task.workerIndex,
      backend: task.backend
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
  return searchBreadcrumb(root, targetId) ?? [root]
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

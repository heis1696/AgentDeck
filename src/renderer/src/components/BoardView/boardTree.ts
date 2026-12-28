// 看板任务树与卡片类型：历史领队归并到现卡、会议导航虚拟卡、卡片类型判定与扁平卡条目类型。
import type { Issue, Task } from '../../../../shared/types'
import type { Meeting } from '../../../../shared/meeting'
import { publicTasksOf } from '../../../../shared/task-visibility'
import { meetingForNavigation, meetingNavigationTasks, meetingRootId } from '../meeting/meetingViewState'

export type CardKind = 'normal' | 'delegate' | 'handoff' | 'fork' | 'goal' | 'meeting'
export type BoardNode = { task: Task; issue?: Issue; children: BoardNode[] }
export const KIND_LABELS: Record<CardKind, string> = { normal: '普通', delegate: '委派', handoff: '接力', fork: 'Fork', goal: '目标', meeting: '会议' }

export function boardCardKind(task: Task, issue: Issue | undefined, goalIssues: Set<string>, meetingIssues: Set<string>): CardKind {
  if (task.id.startsWith('meeting:') && task.backend === 'meeting') return 'meeting'
  if (issue && meetingIssues.has(issue.id)) return 'meeting'
  if (task.goalId || (issue && goalIssues.has(issue.id))) return 'goal'
  if (task.trigger === 'handoff') return 'handoff'
  if (task.forkedFromTaskId || issue?.forkedFromIssueId) return 'fork'
  if (task.parentTaskId || issue?.createdBy === 'agent') return 'delegate'
  return 'normal'
}

/** Historical leader runs resolve to the current card of the same Issue. */
export function buildBoardTree(tasks: Task[], issues: Issue[]): { roots: BoardNode[]; orphans: BoardNode[] } {
  const byIssue = new Map(issues.map((issue) => [issue.id, issue]))
  const byTask = new Map(issues.map((issue) => [issue.taskId, issue]))
  const issueOf = (task: Task) => byIssue.get(task.issueId ?? `iss_${task.id}`) ?? byTask.get(task.id)
  const visibleTasks = publicTasksOf(tasks)
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  const nodes = new Map<string, BoardNode>()
  for (const task of visibleTasks) {
    const issue = issueOf(task)
    if (issue && issue.taskId !== task.id) continue
    if (!issue && !task.parentTaskId) continue
    nodes.set(task.id, { task, issue, children: [] })
  }
  const aliases = new Map(visibleTasks.map((task) => [task.id, nodes.get(issueOf(task)?.taskId ?? task.id)]))
  const roots: BoardNode[] = []
  const orphans: BoardNode[] = []
  for (const node of nodes.values()) {
    let parentId = node.task.parentTaskId
    if (!parentId) { roots.push(node); continue }
    const parentPath = new Set([node.task.id])
    let parent: BoardNode | undefined
    while (parentId && !parentPath.has(parentId)) {
      parentPath.add(parentId)
      parent = aliases.get(parentId)
      if (parent) break
      parentId = taskById.get(parentId)?.parentTaskId
    }
    const seen = new Set([node.task.id])
    let ancestor = parent
    while (ancestor && !seen.has(ancestor.task.id)) {
      seen.add(ancestor.task.id)
      ancestor = ancestor.task.parentTaskId ? aliases.get(ancestor.task.parentTaskId) : undefined
    }
    if (parent && !ancestor) parent.children.push(node)
    else orphans.push(node)
  }
  return { roots, orphans }
}

export function buildMeetingBoardTree(tasks: Task[], issues: Issue[], meetings: Meeting[]) {
  const tree = buildBoardTree(tasks, issues)
  const retained = (node: BoardNode) => !meetingForNavigation(node.task.id, tasks, meetings)
  const meetingNodes = meetingNavigationTasks([], meetings, issues).map((task): BoardNode => {
    const meeting = meetings.find((item) => meetingRootId(item.id) === task.id)!
    const issue = meeting.ownsIssue === false ? undefined : issues.find((item) => item.id === meeting.issueId)
    return { task, issue, children: [] }
  })
  return { roots: [...tree.roots.filter(retained), ...meetingNodes], orphans: tree.orphans.filter(retained) }
}

export interface FlatBoardCard {
  node: BoardNode
  rootId: string
  /** 统一家族身份：接力/转接/多层子单/会议归同族，看板同源高亮按它分组（rootId 仅保留兼容旧选择器） */
  familyId: string
  rootTitle: string
  parentTitle?: string
  depth: number
  isOrphan: boolean
  lineage: string
}

// 执行拓扑树、左栏收起偏好与当前聚焦节点的推导。
import { useMemo } from 'react'
import type { Goal, Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import { useInteractionSelector } from '../../hooks/useInteraction'
import { buildMissionTree, findBreadcrumb, flattenMissionNodes, type buildRelayChain, type MissionTreeNode } from '../task/missionTreeModel'

export function useMissionTree(
  rootTask: Task,
  tasks: Task[],
  councils: InnerCouncilRecord[],
  attachedMeetings: Meeting[],
  consults: ConsultRecord[]
) {
  const tree = useMemo(
    () => buildMissionTree(rootTask, tasks, councils, attachedMeetings, consults),
    [attachedMeetings, consults, councils, rootTask, tasks]
  )
  const treeNodes = useMemo(() => flattenMissionNodes(tree), [tree])
  return { tree, treeNodes }
}

interface TreeCollapseOptions {
  rootId: string
  tree: MissionTreeNode
  relays: ReturnType<typeof buildRelayChain>
  forkParent: Task | null
  forkedChildren: Task[]
  activeGoal: Goal | null
  viewportWidth: number
  narrowTreeCollapsed: boolean
}

export function useTreeCollapse({
  rootId, tree, relays, forkParent, forkedChildren, activeGoal, viewportWidth, narrowTreeCollapsed
}: TreeCollapseOptions) {
  const hasTopology = tree.children.length > 0 || relays.length > 1 || !!forkParent || forkedChildren.length > 0 || !!activeGoal
  // 仅当存在真实子节点（派单/脑内会议/会议）或目标模式停靠卡时默认自动展开左树；
  // 纯转接/接力/分叉谱系不强行展开单节点侧栏，用户仍可随时通过左上角按钮展开查看谱系。
  const shouldAutoExpandTree = tree.children.length > 0 || !!activeGoal
  const treeOpenByRoot = useInteractionSelector((state) => state.treeOpenByRoot)
  const storedTreeOpen = useMemo(() => {
    if (treeOpenByRoot[rootId] !== undefined) return treeOpenByRoot[rootId]
    const idx = relays.findIndex((entry) => entry.task.id === rootId)
    for (let i = idx - 1; i >= 0; i--) {
      const pref = treeOpenByRoot[relays[i].task.id]
      if (pref !== undefined) return pref
    }
    for (let i = idx + 1; i < relays.length; i++) {
      const pref = treeOpenByRoot[relays[i].task.id]
      if (pref !== undefined) return pref
    }
    return undefined
  }, [relays, rootId, treeOpenByRoot])
  const baseTreeCollapsed = (viewportWidth <= 960 && narrowTreeCollapsed)
    ? true
    : !(storedTreeOpen !== undefined ? storedTreeOpen : shouldAutoExpandTree)

  return { hasTopology, baseTreeCollapsed, treeCollapsed: baseTreeCollapsed }
}

interface StageFocusOptions {
  task: Task
  tasks: Task[]
  rootTask: Task
  rootId: string
  tree: MissionTreeNode
  treeNodes: MissionTreeNode[]
  councils: InnerCouncilRecord[]
  consults: ConsultRecord[]
  attachedMeetings: Meeting[]
}

export function useStageFocus({
  task, tasks, rootTask, rootId, tree, treeNodes, councils, consults, attachedMeetings
}: StageFocusOptions) {
  const storedFocus = useInteractionSelector((state) => state.stageFocusByRoot[rootId])
  const defaultFocus = task.id !== rootId ? task.id : rootId
  const candidateFocus = storedFocus ?? defaultFocus
  const focusedNode = useMemo(() => {
    if (candidateFocus === 'goal') return null
    return treeNodes.find((n) => n.id === candidateFocus) ?? tree
  }, [candidateFocus, tree, treeNodes])
  const focusedNodeId = candidateFocus === 'goal' ? 'goal' : (focusedNode?.id ?? rootId)
  const focusedTask = useMemo(() => {
    if (focusedNode?.kind === 'consult') return rootTask
    if (focusedNode?.taskId) return tasks.find((t) => t.id === focusedNode.taskId) ?? rootTask
    return rootTask
  }, [focusedNode?.kind, focusedNode?.taskId, rootTask, tasks])

  const childTasksOfFocused = useMemo(
    () => tasks.filter((t) => t.parentTaskId === focusedTask.id),
    [focusedTask.id, tasks]
  )
  const activeCouncil = focusedNode?.kind === 'council' && focusedNode.councilId
    ? councils.find((c) => c.id === focusedNode.councilId) ?? null
    : null
  const activeConsult = focusedNode?.kind === 'consult' && focusedNode.consultId
    ? consults.find((c) => c.id === focusedNode.consultId) ?? null
    : null
  const activeMeeting = focusedNode?.kind === 'meeting' && focusedNode.meetingId
    ? attachedMeetings.find((m) => m.id === focusedNode.meetingId) ?? null
    : null
  const breadcrumb = useMemo(() => findBreadcrumb(tree, focusedNodeId), [focusedNodeId, tree])

  return { focusedNode, focusedNodeId, focusedTask, childTasksOfFocused, activeCouncil, activeConsult, activeMeeting, breadcrumb }
}

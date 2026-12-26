import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Copy,
  FastForward,
  FileCode2,
  FolderOpen,
  GitFork,
  GitMerge,
  Info,
  MessageSquare,
  MessagesSquare,
  PanelLeft,
  PanelLeftClose,
  Play,
  RotateCcw,
  Search,
  SplitSquareHorizontal,
  Square,
  StickyNote,
  Target,
  Trash2,
  Users,
  Wrench,
  X,
  Zap
} from 'lucide-react'
import type { Goal, PendingFollowUp, Task } from '../../../shared/types'
import type { AgentInfo } from '../../../shared/contracts'
import type { Meeting } from '../../../shared/meeting'
import type { ConsultRecord } from '../../../shared/consult'
import type { InnerCouncilRecord } from '../../../shared/inner-council'
import type { FamilyNote } from '../../../shared/family'
import { RELAY_CHECK_REMAINING_PROMPT, buildTaskLookup, collectFamilyTaskIds, resolveFamilyId } from '../../../shared/family'
import { currentGitChanges, currentGitSnapshot } from '../../../shared/git-snapshot'
import type { SkillMeta } from '../../../shared/skills'
import { bridge, familyNotesList, fmtTime, fmtTokens, onFamilyNotesDeleted, onFamilyNotesUpdated } from '../api'
import { isParkedQueued, isSuspendedRunning, suspendedDetailLabel, taskDisplayStatusLabel } from '../labels'
import { taskService } from '../task-service'
import { ElapsedTime } from '../ui/ElapsedTime'
import { isComposingKey, ui } from '../ui/interaction-center'
import { scrollElementTo } from '../ui/motion'
import { ChatResources } from './ChatResources'
import { previewDirectory, worktreeReclaimed } from '../ui/openWorkspacePreview'
import { useInteractionSelector } from '../hooks/useInteraction'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { useTaskEvents } from '../hooks/useTaskEvents'
import { useTurnTimeline } from '../hooks/turnModel'
import { useIssueDetails } from '../hooks/useIssueDetails'
import { Markdown } from './Markdown'
import { ForkIssueModal } from './ForkIssueModal'
import { TransferIssueModal } from './TransferIssueModal'
import { GoalCreateDialog } from './goal/GoalCreateDialog'
import { MeetingDetail } from './meeting/MeetingDetail'
import { MeetingPanel } from './meeting/MeetingPanel'
import { meetingPresentation } from './meeting/meetingViewState'
import { ActionMenu, type ActionMenuItem } from './task/ActionMenu'
import { BackgroundWaitBanner } from './task/BackgroundWaitBanner'
import { CouncilPane } from './task/CouncilPane'
import { ConsultPane } from './task/ConsultPane'
import { GoalStage } from './task/GoalStage'
import { InterruptDialog } from './task/InterruptDialog'
import { IssueReviewReminder, readReviewInterval } from './task/IssueReviewReminder'
import { MissionTree } from './task/MissionTree'
import { PermissionPrompt } from './task/PermissionPrompt'
import { UserQuestionCard } from './task/UserQuestionCard'
import { RelayConclusionBanner } from './task/RelayConclusionBanner'
import { RightDrawer, type DrawerTab } from './task/RightDrawer'
import { TaskComposer } from './task/TaskComposer'
import { FOLLOW_EPSILON, TurnTimeline } from './task/TurnTimeline'
import { buildMissionTree, buildRelayChain, findBreadcrumb, flattenMissionNodes, type MissionTreeNode } from './task/missionTreeModel'

function walkToRootTask(task: Task, tasks: readonly Task[]): Task {
  const byId = new Map(tasks.map((t) => [t.id, t]))
  const seen = new Set<string>([task.id])
  let cur = task
  while (cur.parentTaskId) {
    const parent = byId.get(cur.parentTaskId)
    if (!parent || seen.has(parent.id)) break
    seen.add(parent.id)
    cur = parent
  }
  return cur
}

function nodeStatusTone(status: string): string {
  if (status === 'running' || status === 'active') return 'running'
  if (status === 'done' || status === 'completed' || status === 'concluded') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'queued'
}

/** 稳定空数组引用：保证 TaskComposer 的 memo 在无待发送时不因每次渲染换引用而失效 */
const EMPTY_PENDING_FOLLOWUPS: readonly PendingFollowUp[] = []

export function TaskDetail({ task, tasks, onSelect }: { task: Task; tasks: Task[]; onSelect: (id: string) => void }) {
  const rootTask = useMemo(() => walkToRootTask(task, tasks), [task, tasks])
  const rootId = rootTask.id
  const issueId = rootTask.issueId ?? `iss_${rootId}`
  const dockRootId = ui.rootTaskId(rootId)

  // 统一家族身份（familyId）：接力/转接/多层委派/脑内会议同源（src/shared/family.ts）；
  // 家族任务 id 列表用于同步深层嵌套脑内会议——collectFamilyTaskIds 覆盖跨接力链节点，
  // 比旧手写 parentTaskId BFS 多覆盖接力前棒上的深层节点。
  const familyId = useMemo(() => resolveFamilyId(rootTask, buildTaskLookup(tasks)), [rootTask, tasks])
  const familyIds = useMemo(() => collectFamilyTaskIds(rootTask, tasks), [rootTask, tasks])
  const familyKey = familyIds.join(',')

  const [councils, setCouncils] = useState<InnerCouncilRecord[]>([])
  const [consults, setConsults] = useState<ConsultRecord[]>([])
  // 停止咨询按咨询各自记录进行中：停第一条未返回时第二条照常可停（同步 ref 拦同一条连点）
  const [cancellingConsultIds, setCancellingConsultIds] = useState<ReadonlySet<string>>(() => new Set())
  const cancellingConsultIdsRef = useRef<ReadonlySet<string>>(new Set())
  const [goals, setGoals] = useState<Goal[]>([])
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [skills, setSkills] = useState<SkillMeta[]>([])

  const [narrowTreeCollapsed, setNarrowTreeCollapsed] = useState(false)
  const [lineageOpenSeq, setLineageOpenSeq] = useState(0)
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null)
  const [propsFocus, setPropsFocus] = useState<'meta' | 'activity' | 'result'>('meta')
  const [drawerFocusSeq, setDrawerFocusSeq] = useState(0)
  const filesTriggerRef = useRef<HTMLButtonElement>(null)
  const splitTriggerRef = useRef<HTMLButtonElement>(null)
  const notesTriggerRef = useRef<HTMLButtonElement>(null)
  const propsTriggerRef = useRef<HTMLButtonElement>(null)
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))

  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const renameTriggerRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const restoreRenameFocusRef = useRef(false)

  const [forkOpen, setForkOpen] = useState(false)
  const [transferOpen, setTransferOpen] = useState(false)
  const [goalCreateOpen, setGoalCreateOpen] = useState(false)
  const [meetingOpen, setMeetingOpen] = useState(false)
  const [interruptOpen, setInterruptOpen] = useState(false)
  const [interruptBusy, setInterruptBusy] = useState(false)

  // 跨家族时抽屉与窄屏临时收起回归默认；同家族切根保留，左树偏好保存在交互中心
  const prevRootRef = useRef(rootId)
  const prevFamilyRef = useRef(familyId)
  const reportedMeetingRef = useRef<string | null>(null)
  const meetingOpenRef = useRef(false)
  meetingOpenRef.current = meetingOpen
  if (prevRootRef.current !== rootId) {
    prevRootRef.current = rootId
    reportedMeetingRef.current = null
    if (renaming) setRenaming(false)
    if (prevFamilyRef.current !== familyId) {
      if (narrowTreeCollapsed) setNarrowTreeCollapsed(false)
      if (drawerTab !== null) setDrawerTab(null)
    }
  }
  prevFamilyRef.current = familyId

  useEffect(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth)
      if (window.innerWidth > 960) setNarrowTreeCollapsed(false)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    let alive = true
    const api = bridge.councils
    if (!api) {
      setCouncils([])
      return () => {}
    }
    const ids = familyKey ? familyKey.split(',') : [rootId]
    const idSet = new Set(ids)
    void Promise.all(ids.map((id) => api.list(id).catch(() => [] as InnerCouncilRecord[]))).then((lists) => {
      if (!alive) return
      const seen = new Map<string, InnerCouncilRecord>()
      for (const list of lists) {
        for (const item of list) seen.set(item.id, item)
      }
      setCouncils([...seen.values()].sort((a, b) => a.createdAt - b.createdAt))
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive || !idSet.has(next.parentTaskId)) return
      setCouncils((prev) => {
        const idx = prev.findIndex((c) => c.id === next.id)
        if (idx >= 0) {
          const copy = prev.slice()
          copy[idx] = next
          return copy
        }
        return [...prev, next].sort((a, b) => a.createdAt - b.createdAt)
      })
    })
    const offDelete = api.onDeleted((deletedId) => {
      if (alive) setCouncils((prev) => prev.filter((c) => c.id !== deletedId))
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [familyKey, rootId])

  useEffect(() => {
    let alive = true
    const api = bridge.consults
    if (!api) {
      setConsults([])
      return () => {}
    }
    const ids = familyKey ? familyKey.split(',') : [rootId]
    const idSet = new Set(ids)
    void Promise.all(ids.map((id) => api.list(id).catch(() => [] as ConsultRecord[]))).then((lists) => {
      if (!alive) return
      const seen = new Map<string, ConsultRecord>()
      for (const list of lists) {
        for (const item of list) seen.set(item.id, item)
      }
      setConsults([...seen.values()].sort((a, b) => a.createdAt - b.createdAt))
    })
    const offUpdate = api.onUpdated((next) => {
      if (!alive || !idSet.has(next.parentTaskId)) return
      setConsults((prev) => {
        const idx = prev.findIndex((c) => c.id === next.id)
        if (idx >= 0) {
          const copy = prev.slice()
          copy[idx] = next
          return copy
        }
        return [...prev, next].sort((a, b) => a.createdAt - b.createdAt)
      })
    })
    const offDelete = api.onDeleted((deletedId) => {
      if (alive) setConsults((prev) => prev.filter((c) => c.id !== deletedId))
    })
    return () => {
      alive = false
      offUpdate()
      offDelete()
    }
  }, [familyKey, rootId])

  // 家族临时备注（family-notes:*）：familyId 变化拉全量 + 实时订阅增量/删除广播；
  // 快照自带 familyId，仅命中当前家族才落位，跨家族广播不串台。
  const [familyNotes, setFamilyNotes] = useState<FamilyNote[]>([])
  const [familyNotesLoading, setFamilyNotesLoading] = useState(false)
  const notesSeqRef = useRef(0)
  useEffect(() => {
    let alive = true
    const seq = ++notesSeqRef.current
    setFamilyNotesLoading(true)
    void familyNotesList(familyId).then((res) => {
      if (!alive || seq !== notesSeqRef.current) return
      setFamilyNotes(res.notes ?? [])
      setFamilyNotesLoading(false)
    }).catch(() => {
      if (!alive || seq !== notesSeqRef.current) return
      setFamilyNotes([])
      setFamilyNotesLoading(false)
    })
    const offUpdated = onFamilyNotesUpdated((snapshot) => {
      if (!alive || snapshot.familyId !== familyId) return
      setFamilyNotes(snapshot.notes ?? [])
      setFamilyNotesLoading(false)
    })
    const offDeleted = onFamilyNotesDeleted((deletedFamilyId) => {
      if (!alive || deletedFamilyId !== familyId) return
      setFamilyNotes([])
    })
    return () => {
      alive = false
      offUpdated()
      offDeleted()
    }
  }, [familyId])

  const refreshFamilyNotes = useCallback(async () => {
    const seq = ++notesSeqRef.current
    const res = await familyNotesList(familyId).catch(() => null)
    if (!res || seq !== notesSeqRef.current) return
    setFamilyNotes(res.notes ?? [])
  }, [familyId])

  useEffect(() => {
    let alive = true
    void bridge.goals.list().then((list) => {
      if (alive) setGoals(list)
    }).catch(() => {})
    const offUp = bridge.goals.onUpdated((goal) => {
      if (!alive) return
      setGoals((prev) => (prev.some((g) => g.id === goal.id) ? prev.map((g) => (g.id === goal.id ? goal : g)) : [goal, ...prev]))
    })
    const offDel = bridge.goals.onDeleted((id) => {
      if (alive) setGoals((prev) => prev.filter((g) => g.id !== id))
    })
    return () => {
      alive = false
      offUp()
      offDel()
    }
  }, [])

  useEffect(() => {
    let alive = true
    void bridge.meetings.list().then((list) => {
      if (alive) setMeetings(list)
    }).catch(() => {})
    const offUp = bridge.meetings.onUpdated((meeting) => {
      if (!alive) return
      setMeetings((prev) => (prev.some((m) => m.id === meeting.id) ? prev.map((m) => (m.id === meeting.id ? meeting : m)) : [meeting, ...prev]))
    })
    const offDel = bridge.meetings.onDeleted((id) => {
      if (alive) setMeetings((prev) => prev.filter((m) => m.id !== id))
    })
    return () => {
      alive = false
      offUp()
      offDel()
    }
  }, [])

  useEffect(() => {
    let alive = true
    void bridge.agents.list().then((list) => { if (alive) setAgents(list) }).catch(() => {})
    void bridge.skills.list().then((res) => { if (alive) setSkills(res.skills) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const attachedMeetings = useMemo(
    () => meetings.filter((m) => m.issueId === issueId).sort((a, b) => b.createdAt - a.createdAt),
    [issueId, meetings]
  )
  const activeGoal = useMemo(
    () => goals.find((g) => g.issueId === issueId && (g.status === 'active' || g.status === 'waiting_user' || g.status === 'draft'))
      ?? goals.find((g) => g.issueId === issueId)
      ?? null,
    [goals, issueId]
  )

  const relays = useMemo(() => buildRelayChain(rootTask, tasks), [rootTask, tasks])
  const handoffSuccessor = useMemo(
    () => relays.find((entry) => entry.task.continuesFrom === rootId && entry.task.status !== 'cancelled')?.task ?? null,
    [relays, rootId]
  )
  // 当用户停留在当前任务详情页期间实时产出新的阶段接力后继时，自动切到新阶段并提示；
  // 若用户是主动切回历史阶段查阅，仅展示顶部跳转横幅，不强制拉走。
  const observedSuccessorRef = useRef<{ rootId: string; successorId: string | null }>({
    rootId,
    successorId: handoffSuccessor?.id ?? null
  })
  useEffect(() => {
    const prev = observedSuccessorRef.current
    const nextId = handoffSuccessor?.id ?? null
    observedSuccessorRef.current = { rootId, successorId: nextId }
    if (prev.rootId !== rootId) return
    if (!prev.successorId && handoffSuccessor && !handoffSuccessor.transfer) {
      ui.toast.success(
        isParkedQueued(handoffSuccessor)
          ? '阶段接力已备好（等你启动），已切换到下一阶段'
          : '阶段接力已创建，已自动切换到下一阶段'
      )
      onSelect(handoffSuccessor.id)
    }
  }, [handoffSuccessor, onSelect, rootId])
  const forkParent = useMemo(
    () => (rootTask.forkedFromTaskId ? tasks.find((t) => t.id === rootTask.forkedFromTaskId) ?? null : null),
    [rootTask.forkedFromTaskId, tasks]
  )
  const forkedChildren = useMemo(
    () => tasks.filter((t) => t.forkedFromTaskId === rootId),
    [rootId, tasks]
  )

  const tree = useMemo(
    () => buildMissionTree(rootTask, tasks, councils, attachedMeetings, consults),
    [attachedMeetings, consults, councils, rootTask, tasks]
  )
  const treeNodes = useMemo(() => flattenMissionNodes(tree), [tree])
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
  const treeCollapsed = (viewportWidth <= 960 && narrowTreeCollapsed)
    ? true
    : !(storedTreeOpen !== undefined ? storedTreeOpen : shouldAutoExpandTree)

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

  // 接力链定位：activeRelayIndex = 当前根任务在链中的棒次；顶栏胶囊仅多棒时显示，
  // 链尾收官横幅仅「最后一棒 + 根任务已完结 + 非选项栏等待中」时显示（未申报收官也以兜底态呈现）。
  const activeRelayIndex = useMemo(() => relays.findIndex((entry) => entry.task.id === rootId), [relays, rootId])
  const relayStage = Math.max(activeRelayIndex + 1, 1)
  const isLastRelay = relays.length > 0 && activeRelayIndex === relays.length - 1
  const relayConclusion = rootTask.relayConclusion
  const showRelayPill = relays.length > 1 && focusedNodeId === rootId
  const showRelayEndBanner = focusedNodeId === rootId && relays.length > 1 && isLastRelay && rootTask.status === 'done' && rootTask.pendingQuestion?.status !== 'pending'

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

  const { events, refreshEvents, permission, permissionCount, permissionBusy, permissionError, permissionNotice, answerPermission } = useTaskEvents(focusedTask.id)
  const { turns, detachedMonitors } = useTurnTimeline(events, focusedTask.prompt, { dedupeXmlDelegates: focusedTask.delegationTransport !== 'mcp' })
  const issueRefreshKey = `${rootTask.status}:${rootTask.endedAt ?? ''}:${rootTask.result?.length ?? 0}`
  const { issue, comments, runs, loading: issueLoading, error: issueError, refreshIssue, updateWorkflow } = useIssueDetails(issueId, issueRefreshKey)

  const dockBucket = useInteractionSelector((state) => state.docks[dockRootId])
  const pinnedSplitId = dockBucket?.activeId ?? dockBucket?.items[0]?.id ?? null
  const dockCount = dockBucket?.items.length ?? 0
  // 打开令牌也进签名：同 id 重开（token 递增）同样是一次新的展开请求
  const dockMaxToken = dockBucket?.items.reduce((max, item) => Math.max(max, item.token), 0) ?? 0
  const dockSig = `${dockRootId}:${dockCount}:${dockBucket?.activeId ?? ''}:${dockMaxToken}`

  // dock 被主动写入（点击文件改动徽章、分屏、或 ui.openTask(子单)）时自动展开右侧「分屏对照」；
  // 无 dock 项时抽屉保持默认关闭。只认交互中心的一次性展开请求：切窗口/切视图重挂载时
  // 桶里已有的旧分页不算新请求，用户收起的抽屉不会被自动顶开（bug：收起后切页签又打开）。
  useEffect(() => {
    if (!ui.dock.takeReveal(dockRootId)) return
    if (dockCount === 0) return
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, dockCount, dockSig, viewportWidth])

  const openDrawer = useCallback((next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
    const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
      files: filesTriggerRef.current,
      split: splitTriggerRef.current,
      notes: notesTriggerRef.current,
      props: propsTriggerRef.current
    }
    if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
    if (next === 'props' && focusProps) setPropsFocus(focusProps)
    setDrawerTab((prev) => {
      const target = prev === next && !focusProps ? null : next
      if (target && viewportWidth <= 960) setNarrowTreeCollapsed(true)
      return target
    })
  }, [viewportWidth])

  const switchDrawerFromInside = useCallback((next: DrawerTab) => {
    setDrawerTab(next)
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [viewportWidth])

  const setRelayTreeOpen = useCallback((open: boolean) => {
    if (relays.length <= 1) {
      ui.setTreeOpen(rootId, open)
      return
    }
    for (const entry of relays) ui.setTreeOpen(entry.task.id, open)
  }, [relays, rootId])

  const handleToggleTree = useCallback(() => {
    const nextOpen = treeCollapsed
    if (nextOpen && viewportWidth <= 960) setDrawerTab(null)
    setNarrowTreeCollapsed(false)
    setRelayTreeOpen(nextOpen)
  }, [setRelayTreeOpen, treeCollapsed, viewportWidth])

  const handleFocusNode = useCallback((nodeId: string) => {
    ui.focusStageNode(rootId, nodeId)
    if (viewportWidth <= 700) setNarrowTreeCollapsed(true)
  }, [rootId, viewportWidth])

  // 顶栏接力胶囊：收起状态下先展开左栏拓扑，并自动展开接力谱系 rail 定位各棒
  const handleRelayPillClick = useCallback(() => {
    if (treeCollapsed) {
      setNarrowTreeCollapsed(false)
    }
    if (treeCollapsed || relays.length > 1) setRelayTreeOpen(true)
    setLineageOpenSeq((seq) => seq + 1)
    handleFocusNode(rootId)
  }, [handleFocusNode, relays.length, rootId, setRelayTreeOpen, treeCollapsed])

  const handleMeetingReport = useCallback((meeting: Meeting | null) => {
    if (!meeting) {
      reportedMeetingRef.current = null
      return
    }
    const prevId = reportedMeetingRef.current
    reportedMeetingRef.current = meeting.id
    if (meetingOpenRef.current && prevId !== meeting.id) {
      setMeetingOpen(false)
      handleFocusNode(`meeting:${meeting.id}`)
    }
  }, [handleFocusNode])

  const handlePinSplit = useCallback((node: MissionTreeNode) => {
    if (node.kind === 'council' && node.councilId) {
      ui.dock.open(
        { id: `council:${node.councilId}`, kind: 'council', title: node.title, payload: { councilId: node.councilId, taskId: rootId } },
        { rootId: dockRootId }
      )
    } else if (node.kind === 'consult' && node.consultId) {
      const targetConsult = consults.find((c) => c.id === node.consultId)
      ui.dock.open(
        {
          id: `consult:${node.consultId}`,
          kind: 'consult',
          title: targetConsult ? `咨询 · ${targetConsult.targetAgentName}` : node.title,
          payload: { consultId: node.consultId, taskId: targetConsult?.parentTaskId ?? rootId }
        },
        { rootId: dockRootId }
      )
    } else if (node.taskId) {
      ui.dock.open(
        { id: `task:${node.taskId}`, kind: 'task', title: node.title, payload: { taskId: node.taskId } },
        { rootId: dockRootId }
      )
    }
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [consults, dockRootId, rootId, viewportWidth])

  const pinWorkerSplit = useCallback((workerTaskId: string, title: string) => {
    ui.dock.open(
      { id: `task:${workerTaskId}`, kind: 'task', title, payload: { taskId: workerTaskId } },
      { rootId: dockRootId }
    )
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, viewportWidth])

  const pinConsultSplit = useCallback((consultId: string, parentTaskId: string, title: string) => {
    ui.dock.open(
      { id: `consult:${consultId}`, kind: 'consult', title, payload: { consultId, taskId: parentTaskId } },
      { rootId: dockRootId }
    )
    setDrawerTab('split')
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [dockRootId, viewportWidth])

  const handleCancelConsult = useCallback(async (consultId: string) => {
    if (!bridge?.consults?.cancel) return
    if (cancellingConsultIdsRef.current.has(consultId)) return
    const next = new Set(cancellingConsultIdsRef.current)
    next.add(consultId)
    cancellingConsultIdsRef.current = next
    setCancellingConsultIds(next)
    try {
      const res = await bridge.consults.cancel(consultId)
      if (!res.ok) ui.toast.error(res.error ?? '停止咨询失败')
    } catch (err) {
      ui.toast.error(err instanceof Error ? err.message : '停止咨询失败')
    } finally {
      const rest = new Set(cancellingConsultIdsRef.current)
      rest.delete(consultId)
      cancellingConsultIdsRef.current = rest
      setCancellingConsultIds(rest)
    }
  }, [])

  // Ctrl+1..5 快捷打开/切换右侧抽屉并将焦点移入抽屉页签（与键盘契约一致）
  useEffect(() => {
    const activateByShortcut = (next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
      const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
        files: filesTriggerRef.current,
        split: splitTriggerRef.current,
        notes: notesTriggerRef.current,
        props: propsTriggerRef.current
      }
      if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
      if (next === 'props' && focusProps) setPropsFocus(focusProps)
      setDrawerTab(next)
      setDrawerFocusSeq((seq) => seq + 1)
      if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposingKey(event)) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key === '1') { event.preventDefault(); activateByShortcut('files') }
      else if (event.key === '2') { event.preventDefault(); activateByShortcut('split') }
      else if (event.key === '3') { event.preventDefault(); activateByShortcut('props', 'meta') }
      else if (event.key === '4') { event.preventDefault(); activateByShortcut('props', 'result') }
      else if (event.key === '5') { event.preventDefault(); activateByShortcut('notes') }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewportWidth])

  // 时间线滚动与跟随
  const logRef = useRef<HTMLDivElement>(null!)
  const navFrameRef = useRef(0)
  const [following, setFollowing] = useState(true)
  const [activeNav, setActiveNav] = useState(0)
  const followingRef = useRef(true)
  followingRef.current = following

  useEffect(() => () => {
    if (navFrameRef.current) cancelAnimationFrame(navFrameRef.current)
  }, [])

  const updateActiveNav = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const nodes = Array.from(el.querySelectorAll<HTMLElement>('[data-turn-idx]'))
    if (!nodes.length) {
      setActiveNav(0)
      return
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_EPSILON) {
      setActiveNav(Number(nodes[nodes.length - 1].dataset.turnIdx ?? '0'))
      return
    }
    const threshold = el.getBoundingClientRect().top + Math.max(48, el.clientHeight * 0.28)
    let activeIdx = Number(nodes[0].dataset.turnIdx ?? '0')
    for (const node of nodes) {
      if (node.getBoundingClientRect().top <= threshold) {
        activeIdx = Number(node.dataset.turnIdx ?? '0')
      } else {
        break
      }
    }
    setActiveNav(activeIdx)
  }, [])

  const scheduleUpdateActiveNav = useCallback(() => {
    if (navFrameRef.current) return
    navFrameRef.current = requestAnimationFrame(() => {
      navFrameRef.current = 0
      updateActiveNav()
    })
  }, [updateActiveNav])

  useEffect(() => {
    followingRef.current = true
    setFollowing(true)
    setActiveNav(Math.max(0, turns.length - 1))
  }, [focusedNodeId, focusedTask.id])

  useEffect(() => {
    if (!followingRef.current) return
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
    scheduleUpdateActiveNav()
  }, [turns, focusedNodeId, focusedTask.id, scheduleUpdateActiveNav])

  const handleLogScroll = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_EPSILON
    followingRef.current = nearBottom
    setFollowing(nearBottom)
    scheduleUpdateActiveNav()
  }, [scheduleUpdateActiveNav])

  const followLatest = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    const el = logRef.current
    if (!el) return
    scrollElementTo(el, el.scrollHeight)
    if (turns.length) setActiveNav(turns.length - 1)
  }, [turns.length])

  const navigateToTurn = useCallback((index: number) => {
    const log = logRef.current
    const target = log?.querySelector<HTMLElement>(`#turn-${index}`)
    if (!log || !target) return
    followingRef.current = false
    setActiveNav(index)
    setFollowing(false)
    scrollElementTo(log, Math.max(0, log.scrollTop + target.getBoundingClientRect().top - log.getBoundingClientRect().top - 40))
  }, [])

  const handleRewind = useCallback(async (index: number) => {
    const turn = turns[index]
    const seq = turn?.firstSeq
    if (seq === undefined) return
    if (focusedTask.status === 'running' || focusedTask.status === 'queued') {
      ui.toast.info(focusedTask.status === 'running' ? '任务运行中，停止后再回退' : '任务排队中，暂不能回退')
      return
    }
    const ok = await ui.confirm({
      title: '回滚到此回合？',
      body: `将把任务会话回退到第 ${index + 1} 轮之前，之后的对话记录将被截断。`,
      danger: true,
      confirmText: '确认回滚'
    })
    if (!ok) return
    // 确认框停留期间任务可能已被切换状态或开始新一轮：以主进程最新快照为准再放行
    const latest = await bridge.tasks.get(focusedTask.id).catch(() => null)
    if (!latest) {
      ui.toast.error('任务已不存在，无法回退')
      return
    }
    if (latest.status === 'running' || latest.status === 'queued') {
      ui.toast.info(latest.status === 'running' ? '任务已开始运行，停止后再回退' : '任务已进入排队，暂不能回退')
      return
    }
    // 主进程保留 seq <= 传入值的事件：要去掉这一回合，得传它首条事件的前一个序号
    const res = await taskService.rewind(focusedTask.id, Math.max(0, seq - 1))
    if (res.ok) {
      ui.toast.success('已回滚到指定回合')
      void refreshEvents()
    } else {
      ui.toast.error(`回滚失败：${res.error ?? '未知错误'}`)
    }
  }, [focusedTask.id, focusedTask.status, refreshEvents, turns])

  const onSentFollowUp = useCallback(() => {
    followingRef.current = true
    setFollowing(true)
    const log = logRef.current
    if (log) log.scrollTop = log.scrollHeight
  }, [])

  // 链尾收官横幅动作：标记 Issue 完成 / 接力下一阶段 / 继续追问排障 / 核对剩余阶段并收尾。
  // 四个动作共用一把同步 ref 锁：state 异步批量更新挡不住同帧连点，只有 ref 拦得住。
  const [bannerBusy, setBannerBusy] = useState(false)
  const bannerBusyRef = useRef(false)
  const beginBannerAction = useCallback(() => {
    if (bannerBusyRef.current) return false
    bannerBusyRef.current = true
    setBannerBusy(true)
    return true
  }, [])
  const endBannerAction = useCallback(() => {
    bannerBusyRef.current = false
    setBannerBusy(false)
  }, [])
  const handleMarkIssueDone = useCallback(async () => {
    if (!beginBannerAction()) return false
    try {
      const ok = await updateWorkflow('done')
      if (ok) ui.toast.success('已标记 Issue 完成')
      else ui.toast.error('状态未更新：流转不合法或 Issue 不存在')
      return Boolean(ok)
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, updateWorkflow])
  // 待审查提醒确认前重核：取 Issue 最新状态与任务最新快照，避免陈旧面板误标完成
  const recheckReviewState = useCallback(async (): Promise<'ok' | 'changed' | 'error'> => {
    const [next, latest] = await Promise.all([refreshIssue(true), bridge.tasks.get(rootId)])
    if (!next) return 'error'
    if (next.id !== issueId || next.taskId !== rootId || next.status !== 'in_review') return 'changed'
    if (!latest || latest.status !== 'done' || latest.runId !== rootTask.runId ||
        latest.endedAt !== rootTask.endedAt || latest.attempt !== rootTask.attempt) return 'changed'
    return 'ok'
  }, [refreshIssue, issueId, rootId, rootTask.runId, rootTask.endedAt, rootTask.attempt])
  const handleRelayNext = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(rootId, '确认进入下一阶段，请按计划继续推进。', { relay: true, wait: false })
      if (!res.ok) {
        ui.toast.error(`接力失败：${res.error ?? '未知错误'}`)
        return
      }
      onSentFollowUp()
      refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  const handleCheckRemaining = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(rootId, RELAY_CHECK_REMAINING_PROMPT, { wait: false })
      if (!res.ok) {
        ui.toast.error(`追问发送失败：${res.error ?? '未知错误'}`)
        return
      }
      onSentFollowUp()
      refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  // 会话上下文窗口：主动压缩 / 从上下文预警直接发起接力（按目标任务 id 记 busy，输入框与抽屉共用同一态）
  const [compactingTaskId, setCompactingTaskId] = useState<string | null>(null)
  const handleCompactSession = useCallback(async (targetTaskId: string) => {
    if (compactingTaskId) return
    setCompactingTaskId(targetTaskId)
    try {
      const res = await taskService.compactSession(targetTaskId)
      if (!res.ok) {
        ui.toast.error(`压缩失败：${res.error ?? '未知错误'}`)
        return
      }
      const before = typeof res.beforeTokens === 'number' ? res.beforeTokens : undefined
      const after = typeof res.afterTokens === 'number' ? res.afterTokens : undefined
      ui.toast.success(
        before !== undefined && after !== undefined
          ? `已压缩会话上下文：${before.toLocaleString()} → ${after.toLocaleString()} tokens`
          : '已压缩会话上下文，窗口占用已释放'
      )
      void refreshEvents()
    } catch (error) {
      ui.toast.error(`压缩失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setCompactingTaskId(null)
    }
  }, [compactingTaskId, refreshEvents])
  const handleCompactRootSession = useCallback(() => handleCompactSession(rootId), [handleCompactSession, rootId])
  const handleCompactFocusedSession = useCallback(() => handleCompactSession(focusedTask.id), [focusedTask.id, handleCompactSession])
  const handleRelayFromContext = useCallback(async () => {
    if (!beginBannerAction()) return
    try {
      const res = await taskService.followUp(
        rootId,
        '当前会话上下文占用较高，请基于已完成进展生成完整交接简报并接力到下一阶段继续推进。',
        { relay: true, wait: false }
      )
      if (!res.ok) {
        ui.toast.error(`接力失败：${res.error ?? '未知错误'}`)
        return
      }
      ui.toast.info('已发起接力请求，交接简报生成后将创建或启动下一阶段')
      onSentFollowUp()
      void refreshEvents()
    } finally {
      endBannerAction()
    }
  }, [beginBannerAction, endBannerAction, onSentFollowUp, refreshEvents, rootId])
  const handleFocusComposer = useCallback(() => {
    document.querySelector<HTMLTextAreaElement>('.wb-stage .followup textarea')?.focus()
  }, [])
  const onSelectRootTask = useCallback((id: string) => onSelect(id), [onSelect])
  const onOpenGoalCreate = useCallback(() => setGoalCreateOpen(true), [])
  const onOpenFilesDrawer = useCallback(() => openDrawer('files'), [openDrawer])
  const onOpenMeetingModal = useCallback(() => setMeetingOpen(true), [])
  const onOpenForkModal = useCallback(() => setForkOpen(true), [])

  // 重命名逻辑（保留 .title-edit / .title-edit-input 契约与 IME 防护 + autoFocus + 焦点归还）
  useEffect(() => {
    if (!renaming && restoreRenameFocusRef.current) {
      restoreRenameFocusRef.current = false
      renameTriggerRef.current?.focus()
    }
  }, [renaming])

  const startRename = () => {
    setRenameDraft(rootTask.title)
    restoreRenameFocusRef.current = false
    setRenaming(true)
  }
  const commitRename = async (restoreFocus = false) => {
    restoreRenameFocusRef.current = restoreFocus
    const trimmed = renameDraft.trim()
    setRenaming(false)
    if (!trimmed || trimmed === rootTask.title) return
    const updated = await taskService.rename(rootId, trimmed)
    if (!updated) ui.toast.error('重命名失败')
  }
  const cancelRename = () => {
    restoreRenameFocusRef.current = true
    setRenaming(false)
  }

  useInteractionLayer({
    open: renaming,
    onClose: cancelRename,
    kind: 'popover',
    name: 'title-rename',
    closeOnOutside: false,
    autoFocus: false,
    restoreFocus: false
  })

  // 顶部主按钮 & 更多菜单
  const handleStartTask = async (target: Task) => {
    const res = await taskService.start(target.id)
    if (!res.ok) ui.toast.error(`启动失败：${res.error ?? '未知错误'}`)
  }
  const handleRetryTask = async (target: Task) => {
    const res = await taskService.retry(target.id)
    if (!res.ok) ui.toast.error(`重试失败：${res.error ?? '未知错误'}`)
  }
  const stopRootTask = async () => {
    if (interruptBusy) return
    setInterruptBusy(true)
    try {
      const res = await taskService.cancel(focusedTask.id)
      if (res.ok) ui.toast.success('任务已停止')
      else ui.toast.error(`停止失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`停止失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setInterruptBusy(false)
    }
  }
  const confirmInterrupt = async (reason: string) => {
    setInterruptBusy(true)
    try {
      const res = await taskService.cancel(focusedTask.id, reason)
      if (res.ok) {
        setInterruptOpen(false)
        ui.toast.success(focusedTask.parentTaskId ? '已打断该队员并回灌回执' : '任务已停止')
      } else {
        ui.toast.error(`停止失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setInterruptBusy(false)
    }
  }
  // 后台任务等待：一键跳过等待并按当前回复完成，或确认失管孤儿状态并收起提示（带动作与快照守卫防跨运行误触）
  const [bgCompleteBusy, setBgCompleteBusy] = useState(false)
  const handleCompleteBgWait = async () => {
    if (bgCompleteBusy) return
    const wait = focusedTask.backgroundWait
    if (!wait) return
    const orphaned = wait.phase === 'orphaned'
    const opts = {
      action: (orphaned ? 'dismiss-orphaned' : 'skip') as 'dismiss-orphaned' | 'skip',
      ...(focusedTask.runId ? { runId: focusedTask.runId } : {}),
      since: wait.since
    }
    setBgCompleteBusy(true)
    try {
      const res = await taskService.completeBackgroundWait(focusedTask.id, opts)
      if (res.ok) ui.toast.success(orphaned ? '已确认失管状态并收起提示' : '已跳过等待，按当前回复完成本回合')
      else ui.toast.error(`${orphaned ? '收起提示' : '跳过等待'}失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`${orphaned ? '收起提示' : '跳过等待'}失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBgCompleteBusy(false)
    }
  }

  const [mergingToBase, setMergingToBase] = useState(false)
  const handleMergeToBase = async () => {
    if (mergingToBase || typeof bridge?.tasks?.mergeToBase !== 'function') return
    setMergingToBase(true)
    try {
      const res = await bridge.tasks.mergeToBase(focusedTask.id)
      if (res.ok) ui.toast.success(res.note || `已应用到 ${res.targetBranch || '当前分支'} 工作区，未提交`)
      else ui.toast.error(`合并失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`合并失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setMergingToBase(false)
    }
  }

  const gitChanges = currentGitChanges(focusedTask)
  const hasInheritedIntegration = Boolean(
    focusedTask.continuesFrom
    && focusedTask.integration?.branch
    && focusedTask.worktree?.branch === focusedTask.integration.branch
  )
  const currentIntegration = focusedTask.integration && (
    currentGitSnapshot(focusedTask)?.scope === 'integration'
    || hasInheritedIntegration
    || (Boolean(focusedTask.integration.runId) && focusedTask.integration.runId === focusedTask.runId)
  ) ? focusedTask.integration : undefined
  const hasMergeableBranch = Boolean(
    currentIntegration
    && currentIntegration.mode !== 'merged_to_base'
    && currentIntegration.mode !== 'dismissed'
    && (
      (currentIntegration.pendingBranches && currentIntegration.pendingBranches.length > 0)
      || (currentIntegration.branch && currentIntegration.branch.startsWith('agentdeck/task-'))
    )
  )
  const canMergeToBase = Boolean(
    hasMergeableBranch
    && typeof bridge?.tasks?.mergeToBase === 'function'
    && focusedTask.status !== 'running'
    && focusedTask.status !== 'queued'
    && !focusedTask.gitOperation
  )
  const mergeTargetLabel = currentIntegration?.targetBranch && !currentIntegration.targetBranch.startsWith('agentdeck/task-')
    ? currentIntegration.targetBranch
    : '当前分支'
  const isIntegrationWarn = Boolean(
    currentIntegration?.note?.includes('未完成')
    || currentIntegration?.mode === 'fallback_dirty'
    || currentIntegration?.mode === 'fallback_conflict'
    || currentIntegration?.mode === 'failed'
  )
  const gitRepoDir = focusedTask.worktree?.repoDir || rootTask.worktree?.repoDir || rootTask.workdir || previewDirectory(focusedTask)
  const hasPendingDeliveryBranch = Boolean(
    currentIntegration
    && currentIntegration.mode !== 'merged_to_base'
    && currentIntegration.mode !== 'dismissed'
    && (
      hasMergeableBranch
      || (currentIntegration.pendingBranches && currentIntegration.pendingBranches.length > 0)
      || currentIntegration.mode === 'integration_branch'
      || Boolean(currentIntegration.branch && currentIntegration.branch.startsWith('agentdeck/'))
    )
  )
  const canOpenGitDelivery = Boolean(
    gitRepoDir
    && currentIntegration
    && currentIntegration.mode !== 'dismissed'
    && (isIntegrationWarn || hasPendingDeliveryBranch)
  )
  const fileStatMatch = gitChanges?.stat.match(/(\d+)\s+file/)
  const diffLinesCount = gitChanges?.stat ? gitChanges.stat.split(/\r?\n/).filter((l) => l.includes('|')).length : 0
  const diffTotal = fileStatMatch ? Number(fileStatMatch[1]) : (diffLinesCount || (gitChanges?.diff ? 1 : 0))

  const copyResultText = () => {
    const parts = [
      focusedTask.result ?? '',
      gitChanges?.stat ? `\n\n## Git 改动\n${gitChanges.stat}` : '',
      currentIntegration?.branch ? `\n分支: ${currentIntegration.branch}` : ''
    ].filter(Boolean)
    void navigator.clipboard?.writeText(parts.join(''))
    ui.toast.success('已复制执行结果')
  }

  const copyPrText = () => {
    const changeNote = diffTotal > 0 ? `${diffTotal} 个文件有改动` : '见提交记录'
    const parts = [
      `## ${rootTask.title}`,
      `变更概览：${changeNote}`,
      currentIntegration?.branch ? `集成分支：${currentIntegration.branch}` : '',
      gitChanges?.stat ? `\n\`\`\`diff\n${gitChanges.stat}\n\`\`\`` : '',
      focusedTask.result ? `\n${focusedTask.result}` : ''
    ].filter(Boolean)
    void navigator.clipboard?.writeText(parts.join('\n'))
    ui.toast.success('已复制 PR 说明')
  }

  const isChildView = focusedNode?.kind === 'task' && focusedTask.id !== rootId
  const isMemberView = focusedNode?.kind === 'council_member'
  const showTaskContext = focusedNodeId !== 'goal' && !activeCouncil && !activeConsult && !activeMeeting
  const canTransferRoot = showTaskContext && !isChildView && !isMemberView && !rootTask.parentTaskId && !rootTask.officeAgentId && !rootTask.council && !rootTask.meetingId

  const moreActions: ActionMenuItem[] = [
    {
      key: 'fork',
      label: 'Fork 新 Issue…',
      icon: <GitFork size={13} aria-hidden="true" />,
      hint: '横向派生',
      run: () => setForkOpen(true)
    },
    ...(canTransferRoot ? [{ key: 'transfer', label: '转接指定队长…', icon: <ArrowRightLeft size={13} aria-hidden="true" />, hint: '换队长续跑', run: () => setTransferOpen(true) }] : []),
    {
      key: 'goal',
      label: activeGoal ? '查看目标模式' : '开启目标模式…',
      icon: <Target size={13} aria-hidden="true" />,
      hint: '/goal',
      run: () => (activeGoal ? handleFocusNode('goal') : setGoalCreateOpen(true))
    },
    {
      key: 'meeting',
      label: '召集团队会议…',
      icon: <MessagesSquare size={13} aria-hidden="true" />,
      hint: '/meeting',
      run: () => setMeetingOpen(true)
    },
    {
      key: 'pr',
      label: '复制 PR 说明',
      icon: <Copy size={13} aria-hidden="true" />,
      run: copyPrText
    },
    {
      key: 'copy-prompt',
      label: '复制任务提示词',
      icon: <Copy size={13} aria-hidden="true" />,
      run: () => {
        void navigator.clipboard?.writeText(focusedTask.prompt || '')
        ui.toast.success('已复制提示词')
      }
    },
    {
      key: 'duplicate',
      label: '复制为新任务',
      icon: <Copy size={13} aria-hidden="true" />,
      run: async () => {
        const created = await taskService.duplicate(rootTask)
        if (created?.id) {
          ui.toast.success('已复制为新任务')
          onSelect(created.id)
        } else {
          ui.toast.error('复制失败')
        }
      }
    },
    ...((previewDirectory(focusedTask) || rootTask.workdir) ? [{
      key: 'open-workdir',
      label: '在文件管理器打开目录',
      icon: <FolderOpen size={13} aria-hidden="true" />,
      run: () => { void bridge.openPath(previewDirectory(focusedTask) || rootTask.workdir) }
    }] : []),
    {
      key: 'delete',
      label: '删除此 Issue',
      icon: <Trash2 size={13} aria-hidden="true" />,
      danger: true,
      run: async () => {
        // 普通 Issue 开过的会随最后一个任务一起删：删之前说清楚
        const met = await bridge.meetings.list().then((list) => list.some((meeting) => meeting.ownsIssue === false && meeting.issueId === rootTask.issueId)).catch(() => false)
        const yes = await ui.confirm({
          title: `删除任务「${rootTask.title}」？`,
          body: met
            ? '会删除任务及其历史记录，此操作不可撤销。这个 Issue 开过会：删掉它最后一个任务时，会议记录和共用文档会一起删除，需要保留请先打开会议导出。'
            : '会删除任务及其历史记录，此操作不可撤销。',
          danger: true,
          confirmText: '确认删除'
        })
        if (!yes) return
        const res = await taskService.delete(rootId)
        if (res.ok) ui.toast.success('任务已删除')
        else ui.toast.error(`删除失败：${res.error ?? '未知错误'}`)
      }
    }
  ]

  const breadcrumb = useMemo(() => findBreadcrumb(tree, focusedNodeId), [focusedNodeId, tree])
  const statusLabel = activeCouncil
    ? (activeCouncil.status === 'running' ? '讨论中' : activeCouncil.status === 'done' ? '已收束' : activeCouncil.status === 'failed' ? '失败' : '已中止')
    : activeConsult
      ? (activeConsult.status === 'running' ? '讨论中' : activeConsult.status === 'pending_confirm' ? '待确认' : activeConsult.status === 'done' ? '已回复' : activeConsult.status === 'rejected' ? '已跳过' : activeConsult.status === 'failed' ? '失败' : '已中止')
      : activeMeeting
        ? meetingPresentation(activeMeeting).label
        : focusedNodeId === 'goal'
          ? (activeGoal ? '目标模式' : '未开启')
          : taskDisplayStatusLabel(focusedTask)
  const statusTone = activeCouncil
    ? nodeStatusTone(activeCouncil.status)
    : activeConsult
      ? nodeStatusTone(activeConsult.status === 'pending_confirm' ? 'queued' : activeConsult.status === 'rejected' ? 'cancelled' : activeConsult.status)
      : activeMeeting
        ? nodeStatusTone(meetingPresentation(activeMeeting).status)
        : focusedNodeId === 'goal'
          ? nodeStatusTone(activeGoal?.status ?? 'queued')
          : isSuspendedRunning(focusedTask)
            ? 'suspended'
            : focusedTask.status

  const compactOverlayOpen = (drawerTab !== null && viewportWidth <= 1160) || (!treeCollapsed && viewportWidth <= 700)
  const showFollowUpComposer = showTaskContext && !isChildView && !isMemberView

  const rootElapsedNode = useMemo(
    () => (rootTask.startedAt
      ? <ElapsedTime startedAt={rootTask.startedAt} endedAt={rootTask.endedAt} running={rootTask.status === 'running'} />
      : undefined),
    [rootTask.startedAt, rootTask.endedAt, rootTask.status]
  )
  const rootTokenText = useMemo(() => {
    const u = rootTask.usage
    if (!u) return undefined
    const total = Math.max(u.totalTokens || 0, (u.inputTokens || 0) + (u.outputTokens || 0))
    return total > 0 ? `${fmtTokens(total)} tokens` : undefined
  }, [rootTask.usage])

  const currentActivity = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.kind !== 'tool' || !ev.text) continue
      const data = ev.data as { phase?: string; args?: string } | undefined
      const firstArg = data?.args ? data.args.split('\n')[0].trim().slice(0, 64) : ''
      return {
        started: data?.phase === 'started',
        label: firstArg ? `${ev.text} · ${firstArg}` : ev.text,
        title: data?.args ? `${ev.text}: ${data.args}` : ev.text
      }
    }
    return null
  }, [events])
  const lastEventAt = events.length ? events[events.length - 1].ts : 0
  const runningWorkersCount = useMemo(
    () => tasks.filter((item) => item.parentTaskId === rootId && !item.consult && !item.council && item.status === 'running').length,
    [rootId, tasks]
  )
  const runningCouncil = useMemo(
    () => councils.find((item) => item.status === 'running') ?? null,
    [councils]
  )
  const focusedConsults = useMemo(
    () => consults.filter((item) => item.parentTaskId === focusedTask.id),
    [consults, focusedTask.id]
  )
  const runningConsult = useMemo(
    () => focusedConsults.find((item) => item.status === 'running' || item.status === 'pending_confirm')
      ?? consults.find((item) => item.status === 'running')
      ?? null,
    [consults, focusedConsults]
  )
  const showRunRail = showTaskContext && (focusedTask.status === 'running' || focusedTask.status === 'queued')
  const showErrorBanner = showTaskContext && focusedTask.status === 'failed' && Boolean(focusedTask.error)
  const showHandoffSuccessorBanner = showTaskContext && !isChildView && !isMemberView && Boolean(handoffSuccessor)
  const showIntegrationBanner = showTaskContext && Boolean(currentIntegration?.note)
  // 后台任务等待态（仅任务视图上下文；running 且仍有后台任务，或重启对账后的 orphaned 孤儿未知态）：复用 BackgroundWaitBanner 三态呈现
  const bgWait = showTaskContext
    && focusedTask.backgroundWait?.tasks?.length
    && (focusedTask.status === 'running' || focusedTask.backgroundWait.phase === 'orphaned')
    ? focusedTask.backgroundWait
    : null
  const showHandoffBrief = showTaskContext && (isChildView || isMemberView || Boolean(focusedTask.handoff) || Boolean(focusedTask.transfer) || turns.length > 2)

  return (
    <ChatResources taskId={focusedTask.id} dockRootId={dockRootId} workdir={previewDirectory(focusedTask) || rootTask.workdir} revision={focusedTask.status} reclaimedDir={worktreeReclaimed(focusedTask) ? focusedTask.worktree?.path : undefined}>
    <div className="detail detail-page wb-shell">
      <MissionTree
        rootTask={rootTask}
        tree={tree}
        focusedNodeId={focusedNodeId}
        pinnedSplitId={pinnedSplitId}
        collapsed={treeCollapsed}
        relays={relays}
        lineageOpenSeq={lineageOpenSeq}
        forkParent={forkParent}
        forkedChildren={forkedChildren}
        goal={activeGoal}
        diffCount={diffTotal}
        turnCount={turns.length}
        elapsedText={rootElapsedNode}
        tokenText={rootTokenText}
        onSelectTask={onSelectRootTask}
        onFocusNode={handleFocusNode}
        onPinSplit={handlePinSplit}
        onOpenGoalCreate={onOpenGoalCreate}
        onOpenFiles={onOpenFilesDrawer}
        onOpenMeeting={onOpenMeetingModal}
        onOpenFork={onOpenForkModal}
      />

      <div className="wb-stage">
        <header className="wb-stage-head">
          <div className="wb-stage-crumb-bar">
            <button
              type="button"
              className={`btn mini ghost wb-tree-toggle${!treeCollapsed ? ' is-on' : ''}`}
              onClick={handleToggleTree}
              title={treeCollapsed ? (hasTopology ? '展开执行拓扑' : '展开任务概览与协作扩展') : '收起侧栏'}
              aria-label={treeCollapsed ? '展开执行拓扑' : '收起执行拓扑'}
            >
              {treeCollapsed ? <PanelLeft size={14} aria-hidden="true" /> : <PanelLeftClose size={14} aria-hidden="true" />}
              {treeCollapsed && hasTopology && treeNodes.length > 1 && <span className="wb-tree-count">{treeNodes.length}</span>}
            </button>

            {focusedNodeId !== rootId && (
              <button type="button" className="wb-return-root" onClick={() => handleFocusNode(rootId)}>
                <ArrowLeft size={14} aria-hidden="true" /> 返回母单
              </button>
            )}
            {isMemberView ? (
              <span className="wb-stage-kind"><BrainCircuit size={13} aria-hidden="true" /> 会诊成员</span>
            ) : isChildView ? (
              <span className="wb-stage-kind">{focusedTask.investigation ? <Search size={13} aria-hidden="true" /> : <Zap size={13} aria-hidden="true" />} {focusedTask.investigation ? '只读调查' : '派单'}{focusedTask.workerIndex != null ? ` #${focusedTask.workerIndex}` : ''}</span>
            ) : null}

            {focusedNodeId === rootId ? (
              renaming ? (
                <input
                  ref={renameInputRef}
                  autoFocus
                  className="title-edit-input"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => { void commitRename(false) }}
                  onKeyDown={(e) => {
                    if (isComposingKey(e.nativeEvent)) return
                    if (e.key === 'Enter') { e.preventDefault(); void commitRename(true) }
                    else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
                  }}
                />
              ) : (
                <button
                  ref={renameTriggerRef}
                  type="button"
                  className="title-edit wb-stage-title"
                  onClick={startRename}
                  title="点击重命名"
                >
                  <span className="task-title-text">{rootTask.title}</span>
                </button>
              )
            ) : (
              <nav className="wb-breadcrumb" aria-label="执行路径">
                {focusedNodeId === 'goal' ? (
                  <>
                    <button type="button" className="wb-crumb-btn" onClick={() => handleFocusNode(rootId)}>
                      {rootTask.title}
                    </button>
                    <ChevronRight size={12} className="wb-crumb-sep" aria-hidden="true" />
                    <span className="wb-crumb-current"><Target size={12} aria-hidden="true" /> 目标模式</span>
                  </>
                ) : (
                  breadcrumb.map((crumb, idx) => (
                    <span key={crumb.id} className="wb-crumb-seg">
                      {idx > 0 && <ChevronRight size={12} className="wb-crumb-sep" aria-hidden="true" />}
                      {idx === breadcrumb.length - 1 ? (
                        <span className="wb-crumb-current">{crumb.title}</span>
                      ) : (
                        <button type="button" className="wb-crumb-btn" onClick={() => handleFocusNode(crumb.id)}>
                          {crumb.title}
                        </button>
                      )}
                    </span>
                  ))
                )}
              </nav>
            )}

            {showRelayPill && (
              <button
                type="button"
                className={`wb-relay-pill${relayConclusion ? ` is-${relayConclusion.status.replace('_', '-')}` : ''}`}
                onClick={handleRelayPillClick}
                title="点击展开执行拓扑查看接力谱系"
              >
                <span className="wb-relay-dot" aria-hidden="true" />
                <span>
                  接力 {relayStage}/{relays.length}
                  {relayConclusion?.status === 'all_done' ? ' · 全部完工' : relayConclusion?.status === 'paused' ? ' · 已暂止' : relayConclusion?.status === 'blocked' ? ' · 受阻' : ''}
                </span>
              </button>
            )}

            {showTaskContext && (
              <span className="wb-meta-inline mono" title={`执行后端 ${focusedTask.backend}`}>
                {focusedTask.backend}{focusedTask.thinking ? ` · 思考:${focusedTask.thinking}` : ''}{!(previewDirectory(focusedTask) || rootTask.workdir) ? ' · 无工作区' : ''}
              </span>
            )}

            <span className={`wb-status-pill is-${statusTone}`} title={suspendedDetailLabel(focusedTask) || undefined}>
              <i className={`wb-dot is-${statusTone}`} />
              {statusLabel}
            </span>
          </div>

          <div className="wb-stage-actions">
            {canTransferRoot && <button type="button" className="btn mini" onClick={() => setTransferOpen(true)}><ArrowRightLeft size={12} aria-hidden="true" /> 转接队长</button>}
            {focusedNodeId !== 'goal' && !activeCouncil && !activeConsult && !activeMeeting && (
              <>
                {isParkedQueued(focusedTask) && (
                  <button type="button" className="btn mini primary" onClick={() => { void handleStartTask(focusedTask) }}>
                    <Play size={12} aria-hidden="true" /> 启动执行
                  </button>
                )}
                {focusedTask.status === 'running' && (
                  <button type="button" className="btn mini danger" disabled={interruptBusy} onClick={() => focusedTask.parentTaskId ? setInterruptOpen(true) : void stopRootTask()}>
                    <Square size={12} aria-hidden="true" /> {interruptBusy ? '停止中…' : '停止'}
                  </button>
                )}
                {(focusedTask.status === 'failed' || focusedTask.status === 'cancelled') && (
                  <button type="button" className="btn mini" onClick={() => { void handleRetryTask(focusedTask) }}>
                    <RotateCcw size={12} aria-hidden="true" /> 重试
                  </button>
                )}
                {focusedTask.result && (
                  <button type="button" className="btn mini" onClick={copyResultText} title="复制最终结果与当前 Git 摘要">
                    <Copy size={12} aria-hidden="true" /> 复制结果
                  </button>
                )}
              </>
            )}

            <div className="wb-drawer-triggers" role="toolbar" aria-label="右侧检视抽屉">
              <button
                ref={filesTriggerRef}
                type="button"
                aria-expanded={drawerTab === 'files'}
                aria-controls={drawerTab === 'files' ? 'wb-right-drawer' : undefined}
                className={`btn mini wb-drawer-pill${drawerTab === 'files' ? ' is-active' : ''}`}
                onClick={() => openDrawer('files')}
                title="文件与改动 (Ctrl+1)"
              >
                <FileCode2 size={13} aria-hidden="true" />
                <span>文件</span>
                {diffTotal > 0 && <span className="wb-pill-badge">{diffTotal}</span>}
              </button>
              <button
                ref={splitTriggerRef}
                type="button"
                aria-expanded={drawerTab === 'split'}
                aria-controls={drawerTab === 'split' ? 'wb-right-drawer' : undefined}
                className={`btn mini wb-drawer-pill${drawerTab === 'split' ? ' is-active' : ''}`}
                onClick={() => openDrawer('split')}
                title="分屏对照 (Ctrl+2)"
              >
                <SplitSquareHorizontal size={13} aria-hidden="true" />
                <span>分屏</span>
                {dockCount > 0 && <span className="wb-pill-badge">{dockCount}</span>}
              </button>
              <button
                ref={propsTriggerRef}
                type="button"
                aria-expanded={drawerTab === 'props'}
                aria-controls={drawerTab === 'props' ? 'wb-right-drawer' : undefined}
                className={`btn mini wb-drawer-pill${drawerTab === 'props' ? ' is-active' : ''}`}
                onClick={() => openDrawer('props')}
                title="属性与动态 (Ctrl+3)"
              >
                <Info size={13} aria-hidden="true" />
                <span>属性</span>
              </button>
              <button
                ref={notesTriggerRef}
                type="button"
                aria-expanded={drawerTab === 'notes'}
                aria-controls={drawerTab === 'notes' ? 'wb-right-drawer' : undefined}
                className={`btn mini wb-drawer-pill${drawerTab === 'notes' ? ' is-active' : ''}`}
                onClick={() => openDrawer('notes')}
                title="家族临时备注 (Ctrl+5)"
              >
                <StickyNote size={13} aria-hidden="true" />
                <span>备注</span>
                {familyNotes.length > 0 && <span className="wb-pill-badge">{familyNotes.length}</span>}
              </button>
            </div>

            <ActionMenu items={moreActions} />
          </div>
        </header>

        {showRunRail && (
          <div className={`run-rail wb-run-rail status-${focusedTask.status}${isSuspendedRunning(focusedTask) ? ' is-suspended' : focusedTask.status === 'running' ? ' is-live' : ''}`} role="status" aria-live="polite">
            <div className="wb-run-rail-inner">
              <span className="run-rail-pulse" aria-hidden="true" />
              <strong className="run-rail-state">{statusLabel}</strong>
              {isSuspendedRunning(focusedTask) ? (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <span className="run-rail-item is-suspended-detail" title={suspendedDetailLabel(focusedTask)}>
                    {suspendedDetailLabel(focusedTask)}
                  </span>
                </>
              ) : currentActivity && (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <span className="run-rail-item is-activity" aria-hidden="true" title={currentActivity.title}>
                    {currentActivity.started && <Wrench size={11} aria-hidden="true" />}
                    {currentActivity.label}
                  </span>
                </>
              )}
              <span className="run-rail-item" aria-hidden="true">
                {focusedTask.status === 'running'
                  ? <ElapsedTime startedAt={focusedTask.startedAt} endedAt={focusedTask.endedAt} running prefix="已用 " fallback="已用 0s" />
                  : isParkedQueued(focusedTask) ? '等你启动' : '等待调度'}
              </span>
              <span className="run-rail-sep" aria-hidden="true">·</span>
              <span className="run-rail-item">{turns.length} 回合</span>
              {lastEventAt > 0 && (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <span className="run-rail-item" aria-hidden="true">最近事件 {fmtTime(lastEventAt)}</span>
                </>
              )}
              {runningWorkersCount > 0 && (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <span className="run-rail-item is-squad" aria-hidden="true">
                    <Users size={11} aria-hidden="true" /> {runningWorkersCount} 队员运行中
                  </span>
                </>
              )}
              {runningCouncil && (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="run-rail-item is-squad"
                    onClick={() => handleFocusNode(`council:${runningCouncil.id}`)}
                    title={`打开脑内会议：${runningCouncil.topic}`}
                  >
                    <BrainCircuit size={11} aria-hidden="true" /> 脑内会议 {runningCouncil.currentRound}/{runningCouncil.plannedRounds}
                  </button>
                </>
              )}
              {runningConsult && (
                <>
                  <span className="run-rail-sep" aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="run-rail-item is-squad"
                    onClick={() => pinConsultSplit(runningConsult.id, runningConsult.parentTaskId, `咨询 · ${runningConsult.targetAgentName}`)}
                    title={`打开右侧分屏查看向「${runningConsult.targetAgentName}」的专项咨询实况`}
                  >
                    <MessageSquare size={11} aria-hidden="true" />
                    {runningConsult.status === 'pending_confirm' ? `待确认咨询 ${runningConsult.targetAgentName}` : `正在咨询 ${runningConsult.targetAgentName}`}
                  </button>
                </>
              )}
            </div>
            <span className="run-rail-bar" aria-hidden="true"><i /></span>
          </div>
        )}

        {showTaskContext && focusedConsults.length > 0 && (
          <div className="wb-consult-strip" role="region" aria-label="本任务专项咨询记录">
            <span className="wb-consult-strip-label">专项咨询</span>
            {focusedConsults.map((item) => {
              const pinned = pinnedSplitId === `consult:${item.id}`
              const isLive = item.status === 'running'
              const isPending = item.status === 'pending_confirm'
              const toneCls = isLive ? 'is-running' : isPending ? 'is-pending' : `is-${item.status}`
              return (
                <span key={item.id} className="wb-consult-chip-group">
                  <button
                    type="button"
                    className={`wb-consult-chip ${toneCls}${pinned ? ' is-pinned' : ''}`}
                    title={item.reason ? `${item.targetAgentName} · ${item.reason}（点击分屏查看）` : `点击分屏查看与 ${item.targetAgentName} 的咨询`}
                    onClick={() => pinConsultSplit(item.id, item.parentTaskId, `咨询 · ${item.targetAgentName}`)}
                  >
                    {isLive && <span className="consult-pulse-dot" aria-hidden="true" />}
                    <MessageSquare size={11} aria-hidden="true" />
                    <span>
                      {isLive
                        ? <>正在咨询 {item.targetAgentName} · <ElapsedTime startedAt={item.createdAt} running fallback="0s" /></>
                        : isPending
                          ? `${item.targetAgentName} · 待确认`
                          : item.status === 'done'
                            ? `${item.targetAgentName} · 已回复（${item.rounds.length} 轮）`
                            : item.status === 'rejected'
                              ? `${item.targetAgentName} · 已跳过`
                              : item.status === 'cancelled'
                                ? `${item.targetAgentName} · 已中止`
                                : `${item.targetAgentName} · 失败`}
                    </span>
                    {pinned && <span className="wb-consult-chip-flag">分屏中</span>}
                  </button>
                  {(isLive || isPending) && (
                    <button
                      type="button"
                      className="wb-consult-chip-stop"
                      disabled={cancellingConsultIds.has(item.id)}
                      title={cancellingConsultIds.has(item.id) ? '正在停止这条咨询…' : `中止向 ${item.targetAgentName} 的咨询（不停止主任务）`}
                      aria-label={`停止咨询 ${item.targetAgentName}`}
                      onClick={() => void handleCancelConsult(item.id)}
                    >
                      <Square size={9} aria-hidden="true" />
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        )}

        {(bgWait || permission || showErrorBanner || showHandoffSuccessorBanner || showIntegrationBanner) && (
          <div className="wb-stage-banners">
            {bgWait && (
              <BackgroundWaitBanner wait={bgWait} busy={bgCompleteBusy} onCompleteNow={() => void handleCompleteBgWait()} />
            )}

            {permission && (
              <div className="wb-approval-strip">
                <PermissionPrompt permission={permission} onAnswer={answerPermission} busy={permissionBusy} />
                {permissionCount > 1 && <div className="wb-approval-msg">还有 {permissionCount - 1} 条待审批</div>}
                {permissionError && <div className="wb-approval-msg is-err">{permissionError}</div>}
                {permissionNotice && <div className="wb-approval-msg">{permissionNotice}</div>}
              </div>
            )}

            {showErrorBanner && (
              <div className="error-banner">
                <div className="error-head">
                  <AlertTriangle size={14} className="error-icon" aria-hidden="true" />
                  <span className="error-title">{focusedTask.failure?.title ?? '执行失败'}</span>
                  {focusedTask.failure?.code && <span className="failure-code">{focusedTask.failure.code}</span>}
                  {focusedTask.failure?.retryable && <span className="failure-retryable">可重试</span>}
                  <button
                    type="button"
                    className="error-copy"
                    onClick={() => {
                      void navigator.clipboard?.writeText(focusedTask.error ?? '')
                      ui.toast.success('错误原文已复制')
                    }}
                  >
                    复制错误
                  </button>
                  {canTransferRoot && <button type="button" className="error-transfer-btn" onClick={() => setTransferOpen(true)}>转接其他队长…</button>}
                </div>
                {focusedTask.failure?.hint && <div className="error-hint">{focusedTask.failure.hint}</div>}
                <details className="failure-raw">
                  <summary>错误原文</summary>
                  <pre>{focusedTask.error}</pre>
                </details>
              </div>
            )}

            {showHandoffSuccessorBanner && handoffSuccessor && (
              <div className="handoff-successor-banner" role="status">
                <FastForward size={13} aria-hidden="true" />
                <span className="handoff-successor-text">
                  {handoffSuccessor.transfer
                    ? `已转接给 ${handoffSuccessor.transfer.toAgentName || handoffSuccessor.transfer.toBackend}（${taskDisplayStatusLabel(handoffSuccessor)}）`
                    : `已接力到下一阶段（${taskDisplayStatusLabel(handoffSuccessor)}）：${handoffSuccessor.title}`}
                </span>
                <button
                  type="button"
                  className="btn mini handoff-successor-jump"
                  onClick={() => onSelect(handoffSuccessor.id)}
                >
                  <span>{handoffSuccessor.transfer ? '前往新队长执行' : '前往下一阶段'}</span>
                  <ArrowRight size={12} aria-hidden="true" />
                </button>
              </div>
            )}

            {showIntegrationBanner && currentIntegration?.note && (
              <div className={`integration-banner${isIntegrationWarn ? ' warn' : ''}`}>
                <GitMerge size={13} aria-hidden="true" />
                <span>{currentIntegration.note}</span>
                {canMergeToBase && (
                  <button
                    type="button"
                    className="mini link"
                    disabled={mergingToBase}
                    onClick={() => void handleMergeToBase()}
                  >
                    {mergingToBase ? '应用中…' : `应用到 ${mergeTargetLabel} 工作区`}
                  </button>
                )}
                {canOpenGitDelivery && (
                  <button
                    type="button"
                    className="mini link"
                    onClick={() => ui.openGit({
                      dir: gitRepoDir,
                      mode: 'integrations',
                      focusTaskId: focusedTask.id,
                      ...(currentIntegration.branch || currentIntegration.pendingBranches?.[0]
                        ? { focusBranch: currentIntegration.branch || currentIntegration.pendingBranches?.[0] }
                        : {})
                    })}
                  >
                    在 Git 工作台处理
                  </button>
                )}
                {currentIntegration.branch && (previewDirectory(focusedTask) || rootTask.workdir) && (
                  <button
                    type="button"
                    className="mini link"
                    onClick={() => void bridge.openPath(previewDirectory(focusedTask) || rootTask.workdir)}
                  >
                    打开仓库
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {showHandoffBrief && (
          <details className="wb-handoff-brief">
            <summary className="wb-handoff-summary">
              <span className="wb-handoff-tag">{isChildView ? (focusedTask.investigation ? '只读调查指令' : '派单指令') : focusedTask.transfer ? '队长转接' : '交接摘要'}</span>
              <span className="wb-handoff-meta">{focusedTask.transfer ? `${focusedTask.transfer.fromAgentName || focusedTask.transfer.fromBackend} → ${focusedTask.transfer.toAgentName || focusedTask.transfer.toBackend}` : focusedTask.backend}{focusedTask.thinking ? ` · 思考:${focusedTask.thinking}` : ''}</span>
              <span className="wb-handoff-preview">{focusedTask.prompt.replace(/\s+/g, ' ').slice(0, 120)}</span>
              <ChevronDown size={12} className="wb-handoff-caret" aria-hidden="true" />
            </summary>
            <div className="wb-handoff-body">
              <Markdown text={focusedTask.prompt} parseProtocolTags={false} />
              {focusedTask.handoff && <div className="wb-handoff-packet"><strong>交接上下文包</strong><Markdown text={focusedTask.handoff} parseProtocolTags={false} /></div>}
            </div>
          </details>
        )}

        <div className="wb-stage-body">
          {focusedNodeId === 'goal' ? (
            <GoalStage
              task={rootTask}
              issueId={issueId}
              goal={activeGoal}
              onGoalDeleted={() => handleFocusNode(rootId)}
            />
          ) : activeCouncil ? (
            <CouncilPane
              councilId={activeCouncil.id}
              taskId={rootId}
              tasks={tasks}
              onOpen={onSelect}
              dockRootId={dockRootId}
              variant="stage"
              onPinMember={pinWorkerSplit}
            />
          ) : activeConsult ? (
            <ConsultPane
              consultId={activeConsult.id}
              taskId={activeConsult.parentTaskId}
              tasks={tasks}
              onOpen={onSelect}
              dockRootId={dockRootId}
              variant="stage"
              onPinLive={pinWorkerSplit}
            />
          ) : activeMeeting ? (
            <MeetingDetail
              meeting={activeMeeting}
              tasks={tasks}
              embedded
              onDeleted={() => handleFocusNode(rootId)}
            />
          ) : (
            <TurnTimeline
              task={focusedTask}
              agentName={agents.find((agent) => agent.id === focusedTask.agentId)?.name}
              turns={turns}
              detachedMonitors={detachedMonitors}
              activeNav={activeNav}
              following={following}
              onFollowLatest={followLatest}
              onNavigate={navigateToTurn}
              onRewind={(idx) => { void handleRewind(idx) }}
              logRef={logRef as RefObject<HTMLDivElement>}
              onScroll={handleLogScroll}
              dockRootId={dockRootId}
              childTasks={childTasksOfFocused}
              consults={consults}
              pinnedSplitId={pinnedSplitId}
              onFocusNode={handleFocusNode}
              onPinSplit={pinWorkerSplit}
              onPinConsultSplit={pinConsultSplit}
            />
          )}
        </div>

        {showRelayEndBanner && (
          <div className="relay-end-banner-host">
            <RelayConclusionBanner
              state={relayConclusion?.status ?? 'undeclared'}
              stage={relayStage}
              totalStages={relays.length}
              conclusion={relayConclusion}
              issueStatus={issue?.status}
              busy={bannerBusy}
              onMarkIssueDone={() => { void handleMarkIssueDone() }}
              onRelayNext={() => { void handleRelayNext() }}
              onFocusComposer={handleFocusComposer}
              onCheckRemaining={() => { void handleCheckRemaining() }}
            />
          </div>
        )}

        {showFollowUpComposer && (
          <IssueReviewReminder
            issue={issue}
            task={rootTask}
            loading={issueLoading}
            interval={readReviewInterval()}
            onRecheck={recheckReviewState}
            onApprove={handleMarkIssueDone}
          />
        )}

        {(isChildView || isMemberView) && (
          <footer className="wb-worker-monitor">
            <div className="wb-worker-monitor-info">
              <span>{isMemberView ? '正在检视脑内会议专家发言实况' : focusedTask.investigation ? '正在检视只读调查子任务对话（共享工作区 · 不改文件）' : '正在检视派单子任务对话'}</span>
              {focusedTask.worktree?.path && <span className="mono">{focusedTask.worktree.branch}</span>}
            </div>
            <div className="wb-worker-monitor-actions">
              <button
                type="button"
                className="btn mini"
                onClick={() => handleFocusNode(focusedNode?.parentId ?? rootId)}
              >
                返回上级
              </button>
              <button type="button" className="btn mini" onClick={() => openDrawer('files')}>
                <FileCode2 size={12} aria-hidden="true" /> 查看改动
              </button>
              {focusedTask.status === 'running' && (
                <button type="button" className="btn mini danger" onClick={() => setInterruptOpen(true)}>
                  打断此子单
                </button>
              )}
            </div>
          </footer>
        )}

        {showFollowUpComposer && rootTask.pendingQuestion?.status === 'pending' && (
          <UserQuestionCard taskId={rootId} question={rootTask.pendingQuestion} disabled={rootTask.status === 'running'} onSubmitted={() => { void refreshEvents() }} />
        )}
        {showFollowUpComposer && (
          <TaskComposer
            rootId={rootId}
            rootWorkdir={rootTask.workdir}
            rootStatus={rootTask.status}
            rootAgentId={rootTask.agentId}
            rootThinking={rootTask.thinking}
            rootBackend={rootTask.backend}
            rootSessionId={rootTask.sessionId}
            rootPendingFollowUps={rootTask.pendingFollowUps ?? EMPTY_PENDING_FOLLOWUPS}
            rootHasPendingQuestion={rootTask.pendingQuestion?.status === 'pending'}
            rootHasHandoff={Boolean(handoffSuccessor)}
            rootContextUsage={rootTask.contextUsage}
            rootUsage={rootTask.usage}
            compacting={compactingTaskId === rootId}
            onCompactSession={handleCompactRootSession}
            onRelayFromContext={handleRelayFromContext}
            agents={agents}
            skills={skills}
            onSentFollowUp={onSentFollowUp}
            onRefreshEvents={refreshEvents}
            onOpenGoalCreate={onOpenGoalCreate}
            onOpenMeeting={onOpenMeetingModal}
            onOpenFork={onOpenForkModal}
          />
        )}
      </div>

      {compactOverlayOpen && (
        <div
          className="wb-overlay-scrim"
          aria-hidden="true"
          onClick={() => {
            setDrawerTab(null)
            if (viewportWidth <= 700) setNarrowTreeCollapsed(true)
          }}
        />
      )}

      {drawerTab !== null && (
        <RightDrawer
          tab={drawerTab}
          rootTask={rootTask}
          focusedTask={focusedTask}
          tasks={tasks}
          treeNodes={treeNodes}
          issue={issue ?? undefined}
          issueId={issueId}
          runs={runs}
          comments={comments}
          issueLoading={issueLoading}
          issueError={issueError}
          familyId={familyId}
          familyNotes={familyNotes}
          familyNotesLoading={familyNotesLoading}
          onRefreshFamilyNotes={() => { void refreshFamilyNotes() }}
          initialPropsFocus={propsFocus}
          restoreFocusRef={lastDrawerTriggerRef}
          focusTabSeq={drawerFocusSeq}
          compacting={compactingTaskId === focusedTask.id}
          onCompactSession={handleCompactFocusedSession}
          onTabChange={switchDrawerFromInside}
          onClose={() => setDrawerTab(null)}
          onOpenTask={onSelect}
          onFocusStageNode={handleFocusNode}
          onPinSplit={handlePinSplit}
          onRefreshIssue={() => { void refreshIssue() }}
          onUpdateWorkflow={async (status) => !!(await updateWorkflow(status))}
        />
      )}

      {interruptOpen && (
        <InterruptDialog
          title={focusedTask.title}
          busy={interruptBusy}
          onConfirm={(reason) => { void confirmInterrupt(reason) }}
          onClose={() => setInterruptOpen(false)}
        />
      )}

      <TransferIssueModal open={transferOpen} sourceTask={rootTask} sourceIssue={issue} onClose={() => setTransferOpen(false)} onTransferred={(res) => { setTransferOpen(false); if (res.taskId) onSelect(res.taskId) }} />
      <ForkIssueModal
        open={forkOpen}
        sourceTask={rootTask}
        sourceIssue={issue}
        onClose={() => setForkOpen(false)}
        onCreated={(res) => {
          setForkOpen(false)
          if (res.taskId) onSelect(res.taskId)
        }}
      />

      {goalCreateOpen && (
        <GoalCreateDialog
          issueId={issueId}
          prefill={{ text: rootTask.prompt, workdir: rootTask.workdir, agentId: rootTask.agentId, backend: rootTask.backend }}
          onClose={() => setGoalCreateOpen(false)}
        />
      )}

      <MeetingPanel
        issueId={issueId}
        open={meetingOpen}
        onToggle={(next) => setMeetingOpen(typeof next === 'boolean' ? next : !meetingOpen)}
        onMeeting={handleMeetingReport}
      />
    </div>
    </ChatResources>
  )
}

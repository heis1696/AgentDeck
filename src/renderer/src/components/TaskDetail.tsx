import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from 'react'
import {
  AlertTriangle,
  BrainCircuit,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FolderOpen,
  GitFork,
  GitMerge,
  Info,
  MessagesSquare,
  PanelLeft,
  PanelLeftClose,
  Play,
  RotateCcw,
  Send,
  SplitSquareHorizontal,
  Square,
  Target,
  Trash2,
  Users,
  Wrench,
  X
} from 'lucide-react'
import type { Goal, Task } from '../../../shared/types'
import type { AgentInfo } from '../../../shared/contracts'
import type { Meeting } from '../../../shared/meeting'
import type { InnerCouncilRecord } from '../../../shared/inner-council'
import { currentGitChanges, currentGitSnapshot } from '../../../shared/git-snapshot'
import type { SkillMeta } from '../../../shared/skills'
import { bridge, fmtDuration, fmtTime, fmtTokens } from '../api'
import { isParkedQueued, PARKED_QUEUED_LABEL, TASK_STATUS_LABELS } from '../labels'
import { taskService } from '../task-service'
import { isComposingKey, ui } from '../ui/interaction-center'
import { scrollBehavior, scrollElementTo } from '../ui/motion'
import { TriageBar } from '../ui/TriageBar'
import { shouldPromptTriage } from '../ui/triage-flow'
import { useInteractionSelector } from '../hooks/useInteraction'
import { useTaskEvents } from '../hooks/useTaskEvents'
import { useTurnModel } from '../hooks/turnModel'
import { useIssueDetails } from '../hooks/useIssueDetails'
import { useFileReferenceMenu } from '../hooks/useFileReferenceMenu'
import { usePromptHistory } from '../hooks/usePromptHistory'
import { patchTaskDraft, taskDraftSlot, useTaskDraftField } from '../hooks/taskDrafts'
import { Markdown } from './Markdown'
import { ForkIssueModal } from './ForkIssueModal'
import { FILE_MENU_LISTBOX_ID, WorkspaceFileMenu, fileMenuOptionId } from './WorkspaceFileMenu'
import { GoalCreateDialog } from './goal/GoalCreateDialog'
import { MeetingDetail } from './meeting/MeetingDetail'
import { MeetingPanel } from './meeting/MeetingPanel'
import { ActionMenu, type ActionMenuItem } from './task/ActionMenu'
import { CouncilPane } from './task/CouncilPane'
import { GoalStage } from './task/GoalStage'
import { InterruptDialog } from './task/InterruptDialog'
import { MissionTree } from './task/MissionTree'
import { PermissionPrompt } from './task/PermissionPrompt'
import { RightDrawer, type DrawerTab } from './task/RightDrawer'
import {
  SKILL_MENU_LISTBOX_ID,
  SkillMenu,
  buildMenuItems,
  parseSkillDirective,
  skillMenuOptionId,
  wrapSkillDirective,
  type LocalCommandKey
} from './task/SkillMenu'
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

export function TaskDetail({ task, tasks, onSelect }: { task: Task; tasks: Task[]; onSelect: (id: string) => void }) {
  const rootTask = useMemo(() => walkToRootTask(task, tasks), [task, tasks])
  const rootId = rootTask.id
  const issueId = rootTask.issueId ?? `iss_${rootId}`
  const dockRootId = ui.rootTaskId(rootId)

  const [councils, setCouncils] = useState<InnerCouncilRecord[]>([])
  const [goals, setGoals] = useState<Goal[]>([])
  const [meetings, setMeetings] = useState<Meeting[]>([])
  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [skills, setSkills] = useState<SkillMeta[]>([])

  const [manualTreeOverride, setManualTreeOverride] = useState<boolean | null>(null)
  const [drawerTab, setDrawerTab] = useState<DrawerTab | null>(null)
  const [propsFocus, setPropsFocus] = useState<'meta' | 'activity' | 'result'>('meta')
  const [drawerFocusSeq, setDrawerFocusSeq] = useState(0)
  const filesTriggerRef = useRef<HTMLButtonElement>(null)
  const splitTriggerRef = useRef<HTMLButtonElement>(null)
  const propsTriggerRef = useRef<HTMLButtonElement>(null)
  const lastDrawerTriggerRef = useRef<HTMLElement | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))
  const [nowTick, setNowTick] = useState(() => Date.now())

  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const renameTriggerRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const restoreRenameFocusRef = useRef(false)

  const [forkOpen, setForkOpen] = useState(false)
  const [goalCreateOpen, setGoalCreateOpen] = useState(false)
  const [meetingOpen, setMeetingOpen] = useState(false)
  const [interruptOpen, setInterruptOpen] = useState(false)
  const [interruptBusy, setInterruptBusy] = useState(false)

  // 切根任务时抽屉默认回归关闭，避免跨单继承上一个任务的浮层；拓扑恢复自适应
  const prevRootRef = useRef(rootId)
  const reportedMeetingRef = useRef<string | null>(null)
  const meetingOpenRef = useRef(false)
  meetingOpenRef.current = meetingOpen
  if (prevRootRef.current !== rootId) {
    prevRootRef.current = rootId
    reportedMeetingRef.current = null
    if (manualTreeOverride !== null) setManualTreeOverride(null)
    if (drawerTab !== null) setDrawerTab(null)
    if (renaming) setRenaming(false)
  }

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 家族任务 id 列表（用于同步深层嵌套脑内会议）
  const familyIds = useMemo(() => {
    const byParent = new Map<string, Task[]>()
    for (const item of tasks) {
      if (!item.parentTaskId) continue
      const list = byParent.get(item.parentTaskId) ?? []
      list.push(item)
      byParent.set(item.parentTaskId, list)
    }
    const ids = new Set<string>([rootId])
    const queue = [rootId]
    while (queue.length) {
      const current = queue.shift()!
      for (const child of byParent.get(current) ?? []) {
        if (!ids.has(child.id)) {
          ids.add(child.id)
          queue.push(child.id)
        }
      }
    }
    return [...ids]
  }, [rootId, tasks])
  const familyKey = familyIds.join(',')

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
  const forkParent = useMemo(
    () => (rootTask.forkedFromTaskId ? tasks.find((t) => t.id === rootTask.forkedFromTaskId) ?? null : null),
    [rootTask.forkedFromTaskId, tasks]
  )
  const forkedChildren = useMemo(
    () => tasks.filter((t) => t.forkedFromTaskId === rootId),
    [rootId, tasks]
  )

  const tree = useMemo(
    () => buildMissionTree(rootTask, tasks, councils, attachedMeetings),
    [attachedMeetings, councils, rootTask, tasks]
  )
  const treeNodes = useMemo(() => flattenMissionNodes(tree), [tree])
  const hasTopology = tree.children.length > 0 || relays.length > 1 || !!forkParent || forkedChildren.length > 0 || !!activeGoal
  const treeCollapsed = manualTreeOverride !== null ? !manualTreeOverride : !hasTopology

  const storedFocus = useInteractionSelector((state) => state.stageFocusByRoot[rootId])
  const defaultFocus = task.id !== rootId ? task.id : rootId
  const candidateFocus = storedFocus ?? defaultFocus
  const focusedNode = useMemo(() => {
    if (candidateFocus === 'goal') return null
    return treeNodes.find((n) => n.id === candidateFocus) ?? tree
  }, [candidateFocus, tree, treeNodes])
  const focusedNodeId = candidateFocus === 'goal' ? 'goal' : (focusedNode?.id ?? rootId)
  const focusedTask = useMemo(() => {
    if (focusedNode?.taskId) return tasks.find((t) => t.id === focusedNode.taskId) ?? rootTask
    return rootTask
  }, [focusedNode?.taskId, rootTask, tasks])

  const childTasksOfFocused = useMemo(
    () => tasks.filter((t) => t.parentTaskId === focusedTask.id),
    [focusedTask.id, tasks]
  )
  const activeCouncil = focusedNode?.kind === 'council' && focusedNode.councilId
    ? councils.find((c) => c.id === focusedNode.councilId) ?? null
    : null
  const activeMeeting = focusedNode?.kind === 'meeting' && focusedNode.meetingId
    ? attachedMeetings.find((m) => m.id === focusedNode.meetingId) ?? null
    : null

  const { events, refreshEvents, permission, permissionBusy, permissionError, permissionNotice, answerPermission } = useTaskEvents(focusedTask.id)
  const turns = useTurnModel(events, focusedTask.prompt)
  const issueRefreshKey = `${rootTask.status}:${rootTask.endedAt ?? ''}:${rootTask.result?.length ?? 0}:${events.length}`
  const { issue, comments, runs, loading: issueLoading, error: issueError, refreshIssue, updateWorkflow } = useIssueDetails(issueId, issueRefreshKey)

  const dockBucket = useInteractionSelector((state) => state.docks[dockRootId])
  const pinnedSplitId = dockBucket?.activeId ?? dockBucket?.items[0]?.id ?? null
  const dockCount = dockBucket?.items.length ?? 0
  const dockSig = `${dockRootId}:${dockCount}:${dockBucket?.activeId ?? ''}`
  const lastDockSigRef = useRef('')

  // dock 被主动写入/切换（点击文件改动徽章、分屏、或 ui.openTask(子单)）时自动展开右侧「分屏对照」；无 dock 项时抽屉保持默认关闭
  useEffect(() => {
    if (dockCount > 0 && dockSig !== lastDockSigRef.current) {
      lastDockSigRef.current = dockSig
      setDrawerTab('split')
      if (viewportWidth <= 960) setManualTreeOverride(false)
    } else if (dockCount === 0) {
      lastDockSigRef.current = dockSig
    }
  }, [dockCount, dockSig, viewportWidth])

  const openDrawer = useCallback((next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
    const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
      files: filesTriggerRef.current,
      split: splitTriggerRef.current,
      props: propsTriggerRef.current
    }
    if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
    if (next === 'props' && focusProps) setPropsFocus(focusProps)
    setDrawerTab((prev) => {
      const target = prev === next && !focusProps ? null : next
      if (target && viewportWidth <= 960) setManualTreeOverride(false)
      return target
    })
  }, [viewportWidth])

  const switchDrawerFromInside = useCallback((next: DrawerTab) => {
    setDrawerTab(next)
    if (viewportWidth <= 960) setManualTreeOverride(false)
  }, [viewportWidth])

  const handleToggleTree = useCallback(() => {
    setManualTreeOverride((prev) => {
      const currentlyOpen = prev !== null ? prev : hasTopology
      const nextOpen = !currentlyOpen
      if (nextOpen && viewportWidth <= 960) setDrawerTab(null)
      return nextOpen
    })
  }, [hasTopology, viewportWidth])

  const handleFocusNode = useCallback((nodeId: string) => {
    ui.focusStageNode(rootId, nodeId)
    if (viewportWidth <= 700) setManualTreeOverride(false)
  }, [rootId, viewportWidth])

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
    } else if (node.taskId) {
      ui.dock.open(
        { id: `task:${node.taskId}`, kind: 'task', title: node.title, payload: { taskId: node.taskId } },
        { rootId: dockRootId }
      )
    }
    setDrawerTab('split')
    if (viewportWidth <= 960) setManualTreeOverride(false)
  }, [dockRootId, rootId, viewportWidth])

  const pinWorkerSplit = useCallback((workerTaskId: string, title: string) => {
    ui.dock.open(
      { id: `task:${workerTaskId}`, kind: 'task', title, payload: { taskId: workerTaskId } },
      { rootId: dockRootId }
    )
    setDrawerTab('split')
    if (viewportWidth <= 960) setManualTreeOverride(false)
  }, [dockRootId, viewportWidth])

  // Ctrl+1..4 快捷打开/切换右侧抽屉并将焦点移入抽屉页签（与键盘契约一致）
  useEffect(() => {
    const activateByShortcut = (next: DrawerTab, focusProps?: 'meta' | 'activity' | 'result') => {
      const triggerMap: Record<DrawerTab, HTMLButtonElement | null> = {
        files: filesTriggerRef.current,
        split: splitTriggerRef.current,
        props: propsTriggerRef.current
      }
      if (triggerMap[next]) lastDrawerTriggerRef.current = triggerMap[next]
      if (next === 'props' && focusProps) setPropsFocus(focusProps)
      setDrawerTab(next)
      setDrawerFocusSeq((seq) => seq + 1)
      if (viewportWidth <= 960) setManualTreeOverride(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (isComposingKey(event)) return
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return
      if (event.key === '1') { event.preventDefault(); activateByShortcut('files') }
      else if (event.key === '2') { event.preventDefault(); activateByShortcut('split') }
      else if (event.key === '3') { event.preventDefault(); activateByShortcut('props', 'meta') }
      else if (event.key === '4') { event.preventDefault(); activateByShortcut('props', 'result') }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewportWidth])

  useEffect(() => {
    if (focusedTask.status !== 'running' && rootTask.status !== 'running') return
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [focusedTask.status, rootTask.status])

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
    const nodes = Array.from(el.querySelectorAll<HTMLElement>('.turn[data-turn-idx]'))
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

  useEffect(() => {
    setFollowing(true)
    setActiveNav(Math.max(0, turns.length - 1))
  }, [focusedTask.id])

  useEffect(() => {
    if (!followingRef.current) return
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
    updateActiveNav()
  }, [turns.length, events.length, focusedTask.id, updateActiveNav])

  const handleLogScroll = useCallback(() => {
    const el = logRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_EPSILON
    setFollowing(nearBottom)
    if (!navFrameRef.current) {
      navFrameRef.current = requestAnimationFrame(() => {
        navFrameRef.current = 0
        updateActiveNav()
      })
    }
  }, [updateActiveNav])

  const followLatest = useCallback(() => {
    setFollowing(true)
    const el = logRef.current
    if (!el) return
    scrollElementTo(el, el.scrollHeight)
    if (turns.length) setActiveNav(turns.length - 1)
  }, [turns.length])

  const navigateToTurn = useCallback((index: number) => {
    setActiveNav(index)
    setFollowing(false)
    const el = logRef.current?.querySelector<HTMLElement>(`#turn-${index}`)
    el?.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() })
  }, [])

  const handleRewind = useCallback(async (index: number) => {
    const turn = turns[index]
    const seq = turn?.firstSeq
    if (seq === undefined || focusedTask.status === 'running') return
    const ok = await ui.confirm({
      title: '回滚到此回合？',
      body: `将把任务会话回退到第 ${index + 1} 轮之前，之后的对话记录将被截断。`,
      danger: true,
      confirmText: '确认回滚'
    })
    if (!ok) return
    const res = await taskService.rewind(focusedTask.id, seq)
    if (res.ok) {
      ui.toast.success('已回滚到指定回合')
      void refreshEvents()
    } else {
      ui.toast.error(`回滚失败：${res.error ?? '未知错误'}`)
    }
  }, [focusedTask.id, focusedTask.status, refreshEvents, turns])

  // 追问草稿 + 技能菜单 + @文件菜单 + 上下条历史（按 rootTask.id 隔离）
  const [prompt, setPrompt] = useTaskDraftField(rootId, 'prompt')
  const [busy, setBusy] = useTaskDraftField(rootId, 'busy')
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const promptHistory = usePromptHistory(rootId)
  const fileMenu = useFileReferenceMenu({ workdir: rootTask.workdir, textareaRef: composerRef })

  const [skillAllowed, setSkillAllowed] = useState(false)
  const slashMatch = skillAllowed && prompt.startsWith('/') && !prompt.includes('\n') && !/\s/.test(prompt.slice(1))
  const slashQuery = slashMatch ? prompt.slice(1) : ''
  const menuItems = useMemo(
    () => (slashMatch ? buildMenuItems(skills, slashQuery, true) : []),
    [skills, slashMatch, slashQuery]
  )
  const skillOpen = slashMatch && menuItems.length > 0
  const [skillActive, setSkillActive] = useState(0)
  useEffect(() => { setSkillActive(0) }, [slashQuery])
  useEffect(() => { setSkillAllowed(false) }, [rootId])

  const sendFollowUp = useCallback(async (relay = false) => {
    const raw = prompt.trim()
    if (!raw || busy || rootTask.status === 'running') return
    const submittedRevision = taskDraftSlot(rootId).promptRevision
    const parsed = parseSkillDirective(raw, skills)
    const content = parsed ? wrapSkillDirective(parsed.skill, parsed.rest) : raw
    const agent = agents.find((a) => a.id === rootTask.agentId) ?? null
    setBusy(true)
    try {
      let opts: { relay?: boolean; thinking?: Task['thinking']; thinkingSource?: Task['thinkingSource']; thinkingReason?: string; skipTriage?: boolean } = { relay }
      if (!relay && bridge.triage && shouldPromptTriage({ agent, kind: 'followup' })) {
        const outcome = await ui.triage.start({
          kind: 'followup',
          prompt: content,
          agentId: agent?.id,
          agentName: agent?.name,
          workdir: rootTask.workdir,
          currentThinking: rootTask.thinking,
          assess: bridge.triage.assess,
          cancel: bridge.triage.cancel,
          onFallbackToast: (msg) => ui.toast.info(msg)
        })
        if (outcome.action !== 'proceed') {
          setBusy(false)
          return
        }
        opts = {
          ...opts,
          thinking: outcome.thinking,
          thinkingSource: outcome.thinkingSource,
          thinkingReason: outcome.thinkingReason,
          skipTriage: outcome.skipTriage
        }
      }
      const res = await taskService.followUp(rootId, content, opts)
      if (res.ok) {
        promptHistory.push(raw)
        if (taskDraftSlot(rootId).promptRevision === submittedRevision) {
          setPrompt('')
          promptHistory.exitBrowse()
        }
        fileMenu.clear()
        setFollowing(true)
        if (relay) ui.toast.success('已发起下一阶段接力')
        void refreshEvents()
      } else {
        ui.toast.error(`发送失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setBusy(false)
    }
  }, [agents, busy, fileMenu, prompt, promptHistory, refreshEvents, rootId, rootTask.agentId, rootTask.status, rootTask.thinking, rootTask.workdir, setBusy, setPrompt, skills])

  const onPickCommand = useCallback((key: LocalCommandKey) => {
    setSkillAllowed(false)
    setPrompt('')
    if (key === 'goal') setGoalCreateOpen(true)
    else if (key === 'meeting') setMeetingOpen(true)
  }, [setPrompt])

  const onPickSkill = useCallback((skill: SkillMeta) => {
    setSkillAllowed(false)
    setPrompt(`/${skill.name} `)
    requestAnimationFrame(() => composerRef.current?.focus())
  }, [setPrompt])

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (skillOpen) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setSkillActive((i) => Math.min(menuItems.length - 1, i + 1)); return }
      if (event.key === 'ArrowUp') { event.preventDefault(); setSkillActive((i) => Math.max(0, i - 1)); return }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = menuItems[Math.min(skillActive, menuItems.length - 1)]
        if (picked?.kind === 'command') onPickCommand(picked.key)
        else if (picked?.kind === 'skill') onPickSkill(picked.skill)
        return
      }
      if (event.key === 'Escape') { event.preventDefault(); setSkillAllowed(false); setPrompt(''); return }
    }
    if (fileMenu.handleKeyDown(event, prompt, (next) => {
      setPrompt(next.value)
      requestAnimationFrame(() => {
        const el = composerRef.current
        if (el) { el.focus(); el.setSelectionRange(next.caret, next.caret) }
      })
    })) return

    if (event.key === 'ArrowUp' && (event.currentTarget.selectionStart ?? 0) === 0 && !prompt.includes('\n')) {
      const prevVal = promptHistory.navigate(-1)
      if (prevVal !== null) { event.preventDefault(); setPrompt(prevVal) }
      return
    }
    if (event.key === 'ArrowDown' && promptHistory.index >= 0 && !prompt.includes('\n')) {
      const nextVal = promptHistory.navigate(1)
      if (nextVal !== null) { event.preventDefault(); setPrompt(nextVal) }
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void sendFollowUp(false)
    }
  }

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

  // 顶部主按钮 & 更多菜单
  const handleStartTask = async (target: Task) => {
    const res = await taskService.start(target.id)
    if (!res.ok) ui.toast.error(`启动失败：${res.error ?? '未知错误'}`)
  }
  const handleRetryTask = async (target: Task) => {
    const res = await taskService.retry(target.id)
    if (!res.ok) ui.toast.error(`重试失败：${res.error ?? '未知错误'}`)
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

  const gitChanges = currentGitChanges(focusedTask)
  const currentIntegration = currentGitSnapshot(focusedTask)?.scope === 'integration' ? focusedTask.integration : undefined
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

  const moreActions: ActionMenuItem[] = [
    {
      key: 'fork',
      label: 'Fork 新 Issue…',
      icon: <GitFork size={13} aria-hidden="true" />,
      hint: '横向派生',
      run: () => setForkOpen(true)
    },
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
    {
      key: 'open-workdir',
      label: '在文件管理器打开目录',
      icon: <FolderOpen size={13} aria-hidden="true" />,
      run: () => { void bridge.openPath(focusedTask.worktree?.path || rootTask.workdir) }
    },
    {
      key: 'delete',
      label: '删除此 Issue',
      icon: <Trash2 size={13} aria-hidden="true" />,
      danger: true,
      run: async () => {
        const yes = await ui.confirm({
          title: `删除任务「${rootTask.title}」？`,
          body: '会删除任务及其历史记录，此操作不可撤销。',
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
    : activeMeeting
      ? (activeMeeting.status === 'active' ? '会议中' : activeMeeting.status === 'concluded' ? '已结案' : activeMeeting.status)
      : focusedNodeId === 'goal'
        ? (activeGoal ? '目标模式' : '未开启')
        : isParkedQueued(focusedTask)
          ? PARKED_QUEUED_LABEL
          : TASK_STATUS_LABELS[focusedTask.status]
  const statusTone = activeCouncil
    ? nodeStatusTone(activeCouncil.status)
    : activeMeeting
      ? nodeStatusTone(activeMeeting.status)
      : focusedNodeId === 'goal'
        ? nodeStatusTone(activeGoal?.status ?? 'queued')
        : focusedTask.status

  const compactOverlayOpen = (drawerTab !== null && viewportWidth <= 1160) || (!treeCollapsed && viewportWidth <= 700)
  const isChildView = focusedNode?.kind === 'task' && focusedTask.id !== rootId
  const isMemberView = focusedNode?.kind === 'council_member'
  const showTaskContext = focusedNodeId !== 'goal' && !activeCouncil && !activeMeeting
  const showFollowUpComposer = showTaskContext && !isChildView && !isMemberView

  useEffect(() => {
    const el = composerRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [prompt, rootId, showFollowUpComposer])

  const focusedElapsed = focusedTask.startedAt ? Math.max(0, (focusedTask.endedAt ?? nowTick) - focusedTask.startedAt) : 0
  const rootElapsed = rootTask.startedAt ? Math.max(0, (rootTask.endedAt ?? nowTick) - rootTask.startedAt) : 0
  const rootElapsedText = rootElapsed > 0 ? fmtDuration(rootElapsed) : undefined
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
    () => tasks.filter((item) => item.parentTaskId === rootId && item.status === 'running').length,
    [rootId, tasks]
  )
  const runningCouncil = useMemo(
    () => councils.find((item) => item.status === 'running') ?? null,
    [councils]
  )
  const showRunRail = showTaskContext && (focusedTask.status === 'running' || focusedTask.status === 'queued')
  const showErrorBanner = showTaskContext && focusedTask.status === 'failed' && Boolean(focusedTask.error)
  const showIntegrationBanner = showTaskContext && Boolean(currentIntegration?.note)
  const showHandoffBrief = showTaskContext && (isChildView || isMemberView || Boolean(focusedTask.handoff) || turns.length > 2)

  return (
    <div className="detail detail-page wb-shell">
      <MissionTree
        rootTask={rootTask}
        tree={tree}
        focusedNodeId={focusedNodeId}
        pinnedSplitId={pinnedSplitId}
        collapsed={treeCollapsed}
        relays={relays}
        forkParent={forkParent}
        forkedChildren={forkedChildren}
        goal={activeGoal}
        diffCount={diffTotal}
        turnCount={turns.length}
        elapsedText={rootElapsedText}
        tokenText={rootTokenText}
        onSelectTask={(id: string) => onSelect(id)}
        onFocusNode={handleFocusNode}
        onPinSplit={handlePinSplit}
        onOpenGoalCreate={() => setGoalCreateOpen(true)}
        onOpenFiles={() => openDrawer('files')}
        onOpenMeeting={() => setMeetingOpen(true)}
        onOpenFork={() => setForkOpen(true)}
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

            {showTaskContext && (
              <span className="wb-meta-inline mono" title={`执行后端 ${focusedTask.backend}`}>
                {focusedTask.backend}{focusedTask.thinking ? ` · 思考:${focusedTask.thinking}` : ''}
              </span>
            )}

            <span className={`wb-status-pill is-${statusTone}`}>
              <i className={`wb-dot is-${statusTone}`} />
              {statusLabel}
            </span>
          </div>

          <div className="wb-stage-actions">
            {focusedNodeId !== 'goal' && !activeCouncil && !activeMeeting && (
              <>
                {isParkedQueued(focusedTask) && (
                  <button type="button" className="btn mini primary" onClick={() => { void handleStartTask(focusedTask) }}>
                    <Play size={12} aria-hidden="true" /> 启动执行
                  </button>
                )}
                {focusedTask.status === 'running' && (
                  <button type="button" className="btn mini danger" onClick={() => setInterruptOpen(true)}>
                    <Square size={12} aria-hidden="true" /> 停止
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
            </div>

            <ActionMenu items={moreActions} />
          </div>
        </header>

        {showRunRail && (
          <div className={`run-rail wb-run-rail status-${focusedTask.status}${focusedTask.status === 'running' ? ' is-live' : ''}`} role="status" aria-live="polite">
            <div className="wb-run-rail-inner">
              <span className="run-rail-pulse" aria-hidden="true" />
              <strong className="run-rail-state">{statusLabel}</strong>
              {currentActivity && (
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
                  ? `已用 ${fmtDuration(focusedElapsed)}`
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
            </div>
            <span className="run-rail-bar" aria-hidden="true"><i /></span>
          </div>
        )}

        {(permission || showErrorBanner || showIntegrationBanner) && (
          <div className="wb-stage-banners">
            {permission && (
              <div className="wb-approval-strip">
                <PermissionPrompt permission={permission} onAnswer={answerPermission} busy={permissionBusy} />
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
                </div>
                {focusedTask.failure?.hint && <div className="error-hint">{focusedTask.failure.hint}</div>}
                <details className="failure-raw">
                  <summary>错误原文</summary>
                  <pre>{focusedTask.error}</pre>
                </details>
              </div>
            )}

            {showIntegrationBanner && currentIntegration?.note && (
              <div className={`integration-banner${currentIntegration.note.includes('未完成') ? ' warn' : ''}`}>
                <GitMerge size={13} aria-hidden="true" />
                <span>{currentIntegration.note}</span>
                {currentIntegration.branch && (focusedTask.worktree?.path || rootTask.workdir) && (
                  <button
                    type="button"
                    className="mini link"
                    onClick={() => void bridge.openPath(focusedTask.worktree?.path || rootTask.workdir)}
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
              <span className="wb-handoff-tag">{isChildView ? '派单指令' : '交接摘要'}</span>
              <span className="wb-handoff-meta">{focusedTask.backend}{focusedTask.thinking ? ` · 思考:${focusedTask.thinking}` : ''}</span>
              <span className="wb-handoff-preview">{focusedTask.prompt.replace(/\s+/g, ' ').slice(0, 120)}</span>
              <ChevronDown size={12} className="wb-handoff-caret" aria-hidden="true" />
            </summary>
            <div className="wb-handoff-body">
              <Markdown text={focusedTask.prompt} />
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
              turns={turns}
              activeNav={activeNav}
              following={following}
              onFollowLatest={followLatest}
              onNavigate={navigateToTurn}
              onRewind={(idx) => { void handleRewind(idx) }}
              logRef={logRef as RefObject<HTMLDivElement>}
              onScroll={handleLogScroll}
              dockRootId={dockRootId}
              childTasks={childTasksOfFocused}
              onFocusNode={handleFocusNode}
              onPinSplit={pinWorkerSplit}
            />
          )}
        </div>

        {(isChildView || isMemberView) && (
          <footer className="wb-worker-monitor">
            <div className="wb-worker-monitor-info">
              <span>{isMemberView ? '正在检视脑内会议专家发言实况' : '正在检视派单子任务对话'}</span>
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

        {showFollowUpComposer && (
          <footer className="wb-stage-compose">
            <TriageBar />
            <div className="followup">
              {skillOpen && (
                <SkillMenu
                  items={menuItems}
                  activeIndex={Math.min(skillActive, menuItems.length - 1)}
                  onHover={setSkillActive}
                  onPickCommand={onPickCommand}
                  onPickSkill={onPickSkill}
                />
              )}
              {fileMenu.open && (
                <WorkspaceFileMenu
                  items={fileMenu.items}
                  activeIndex={fileMenu.active}
                  onHover={fileMenu.setActive}
                  onPick={(item) => {
                    const res = fileMenu.pick(item, prompt)
                    if (res) {
                      setPrompt(res.value)
                      requestAnimationFrame(() => {
                        const el = composerRef.current
                        if (el) { el.focus(); el.setSelectionRange(res.caret, res.caret) }
                      })
                    }
                  }}
                />
              )}
              <div className="followup-row">
                <textarea
                  ref={composerRef}
                  rows={2}
                  value={prompt}
                  placeholder="继续追问领队…（Enter 发送 · Shift+Enter 换行 · / 调用技能或命令 · @ 引用文件）"
                  role="combobox"
                  aria-haspopup="listbox"
                  aria-autocomplete="list"
                  aria-expanded={skillOpen || fileMenu.open}
                  aria-controls={skillOpen ? SKILL_MENU_LISTBOX_ID : fileMenu.open ? FILE_MENU_LISTBOX_ID : undefined}
                  aria-activedescendant={
                    skillOpen
                      ? skillMenuOptionId(Math.min(skillActive, menuItems.length - 1))
                      : fileMenu.open && fileMenu.items.length
                        ? fileMenuOptionId(Math.min(fileMenu.active, fileMenu.items.length - 1))
                        : undefined
                  }
                  onChange={(e) => {
                    const val = e.target.value
                    setSkillAllowed(val.startsWith('/'))
                    setPrompt(val)
                    promptHistory.exitBrowse()
                    fileMenu.onTextChange(val, e.target.selectionStart ?? val.length)
                  }}
                  onKeyDown={onComposerKeyDown}
                />
                <div className="wb-compose-bar">
                  <div className="followup-hint">
                    {busy ? (
                      <span className="is-live">正在发送…</span>
                    ) : (
                      <span>
                        <kbd>Enter</kbd> 发送 · <kbd>Shift+Enter</kbd> 换行 · <kbd>/</kbd> 技能 · <kbd>@</kbd> 文件
                      </span>
                    )}
                  </div>
                  <div className="followup-actions">
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() => setForkOpen(true)}
                      title="从当前会话横向分叉出一个独立的新 Issue"
                    >
                      <GitFork size={13} aria-hidden="true" /> Fork
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy || !prompt.trim() || rootTask.status === 'running'}
                      onClick={() => { void sendFollowUp(true) }}
                      title="带上下文接力到新阶段任务"
                    >
                      接力下一阶段
                    </button>
                    <button
                      type="button"
                      className="btn primary followup-send"
                      disabled={busy || !prompt.trim() || rootTask.status === 'running'}
                      onClick={() => { void sendFollowUp(false) }}
                    >
                      <Send size={13} aria-hidden="true" />
                      <span>发送</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </footer>
        )}
      </div>

      {compactOverlayOpen && (
        <div
          className="wb-overlay-scrim"
          aria-hidden="true"
          onClick={() => {
            setDrawerTab(null)
            if (viewportWidth <= 700) setManualTreeOverride(false)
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
          initialPropsFocus={propsFocus}
          restoreFocusRef={lastDrawerTriggerRef}
          focusTabSeq={drawerFocusSeq}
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
  )
}

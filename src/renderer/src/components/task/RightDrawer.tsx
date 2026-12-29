import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ArrowLeftRight, Ban, Clock, Copy, FileCode2, FolderTree, GitBranch, Info, Pin, PinOff, SplitSquareHorizontal, StickyNote, X, Zap } from 'lucide-react'
import { previewDirectory } from '../../ui/openWorkspacePreview'
import type { Comment, Issue, IssuePriority, IssueStatus, Run, Task, ThinkingLevel, ThinkingSource } from '../../../../shared/types'
import type { FamilyNote } from '../../../../shared/family'
import { issueTransitionTargets } from '../../../../shared/taskflow'
import { currentGitChanges, currentGitSnapshot } from '../../../../shared/git-snapshot'
import { bridge, fmtTime, fmtTokens } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'
import { taskDisplayStatusLabel } from '../../labels'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { useInteractionSelector } from '../../hooks/useInteraction'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { SideDock } from '../../ui/SideDock'
import { CodeViewer } from '../../ui/CodeViewer'
import { IssueIdChip } from '../../ui/IssueIdChip'
import { Markdown } from '../Markdown'
import { GitSummary } from './GitSummary'
import { FilesPane } from './FilesPane'
import { FamilyNotesPane } from './FamilyNotesPane'
import { ActivityTimeline } from './ActivityTimeline'
import { DispatchTimeline } from './DispatchTimeline'
import { ContextWindowCard } from './ContextWindowMonitor'
import { ContextHistory } from './ContextHistory'
import { buildRelayChain, resolveRelayMetrics, type MissionTreeNode } from './missionTreeModel'

export type DrawerTab = 'files' | 'split' | 'relay' | 'notes' | 'props'

const DRAWER_WIDTH_KEY = 'agentdeck:drawer-width'
const DRAWER_MIN = 320
const DRAWER_DEFAULT = 400
/** 最右侧轻量检视轨（InspectorRail）固定占宽，预算时从窗口里扣掉 */
const INSPECTOR_RAIL_WIDTH = 44
/** 左侧导航轨固定占宽 */
const NAV_RAIL_WIDTH = 56

function maxDrawerWidth(treeVisibleWidth = 0): number {
  return Math.max(DRAWER_MIN, Math.min(1400, Math.floor(window.innerWidth * 0.72), window.innerWidth - NAV_RAIL_WIDTH - INSPECTOR_RAIL_WIDTH - treeVisibleWidth - 420))
}

/** ≤1160 浮层态：抽屉悬浮在右轨左侧，上限只受右轨与窗口右缘留白约束 */
function maxOverlayDrawerWidth(): number {
  return Math.max(DRAWER_MIN, Math.min(560, window.innerWidth - INSPECTOR_RAIL_WIDTH - 16))
}

/** 统一按当前断点选取抽屉最大宽度：>1160 走并排预算，≤1160 走浮层预算 */
function activeMaxDrawerWidth(treeVisibleWidth = 0): number {
  return window.innerWidth > 1160 ? maxDrawerWidth(treeVisibleWidth) : maxOverlayDrawerWidth()
}

/** 读取持久化的抽屉偏好宽度（与宿主双侧栏预算共用同一数据源，避免首次挂载两拍跳动） */
export function readSavedDrawerWidth(): number {
  try {
    const saved = Number(localStorage.getItem(DRAWER_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= DRAWER_MIN ? Math.min(1400, saved) : DRAWER_DEFAULT
  } catch {
    return DRAWER_DEFAULT
  }
}

const WORKFLOW_OPTIONS: Array<{ value: IssueStatus; label: string }> = [
  { value: 'backlog', label: '待梳理' }, { value: 'todo', label: '待办' }, { value: 'in_progress', label: '进行中' },
  { value: 'in_review', label: '审查中' }, { value: 'done', label: '已完成' }, { value: 'blocked', label: '受阻' },
  { value: 'cancelled', label: '已取消' }
]
const WORKFLOW_LABELS: Record<IssueStatus, string> = Object.fromEntries(WORKFLOW_OPTIONS.map((o) => [o.value, o.label])) as Record<IssueStatus, string>
const FLOW_STATIONS: ReadonlyArray<IssueStatus> = ['backlog', 'todo', 'in_progress', 'in_review', 'done']
const PRIORITY_OPTIONS: Array<{ value: IssuePriority; label: string }> = [
  { value: 'none', label: '无优先级' }, { value: 'urgent', label: '紧急' }, { value: 'high', label: '高' }, { value: 'medium', label: '中' }, { value: 'low', label: '低' }
]
const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = { off: '关', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极致' }
const THINKING_SOURCE_LABELS: Record<ThinkingSource, string> = { agent: 'Agent 固定', triage: '分诊师', user: '用户指定', leader: '领队指派', escalation: '自动升档', fallback: '降级兜底', system: '系统辅助' }

export interface RightDrawerProps {
  tab: DrawerTab
  rootTask: Task
  focusedTask: Task
  tasks: Task[]
  treeNodes: MissionTreeNode[]
  issue: Issue | undefined
  issueId: string
  runs: Run[]
  comments: Comment[]
  issueLoading: boolean
  issueError: string | null
  familyId: string
  familyNotes: FamilyNote[]
  familyNotesLoading?: boolean
  onRefreshFamilyNotes?: () => void
  initialPropsFocus?: 'meta' | 'activity' | 'result'
  restoreFocusRef?: RefObject<HTMLElement | null>
  focusTabSeq?: number
  /** 上下文压缩进行中（宿主状态） */
  compacting?: boolean
  onCompactSession?: () => Promise<void> | void
  onTabChange: (tab: DrawerTab) => void
  onClose: () => void
  onOpenTask: (id: string) => void
  onFocusStageNode: (nodeId: string) => void
  onPinSplit: (node: MissionTreeNode) => void
  onRefreshIssue: () => void
  onUpdateWorkflow: (status: IssueStatus) => Promise<boolean>
  /** 是否在抽屉中展示条件性「施工」页签（运行/排队/持续施工/回执/资源/外部操作时开启） */
  showRelayTab?: boolean
  relayBadgeCount?: number
  relayBadgeTone?: 'err' | 'warn' | 'live' | null
  relayContent?: ReactNode
  /** 顶部页签已上移到 InspectorRail 时置真：头部改渲染单一面板标题 + 关闭按钮（缺省保留横页签以兼容独立单测） */
  hideTabs?: boolean
  /** 左树当前实际占用宽度（缺省 0）：桌面并排态的最大抽屉宽度据此精确扣减 */
  treeVisibleWidth?: number
  /** 初始挂载与拖拽/resize 导致宽度变化时通知宿主（供双侧栏空间协调） */
  onWidthChange?: (width: number) => void
}

function IssueFlowRail({ status }: { status: IssueStatus }) {
  const onMain = FLOW_STATIONS.indexOf(status)
  return (
    <span className="issue-flow" role="img" aria-label={`工作流：${WORKFLOW_LABELS[status]}`}>
      {FLOW_STATIONS.map((station, index) => (
        <span key={station} className={`issue-flow-seg${index < onMain ? ' passed' : ''}${station === status ? ' current' : ''}`}>
          <i className="issue-flow-dot" title={WORKFLOW_LABELS[station]} />
        </span>
      ))}
      {status === 'blocked' && <span className="issue-flow-side is-blocked" title="受阻"><Ban size={10} aria-hidden="true" /></span>}
      {status === 'cancelled' && <span className="issue-flow-side is-cancelled" title="已取消"><X size={10} aria-hidden="true" /></span>}
    </span>
  )
}

/**
 * 右侧按需检视抽屉（默认关闭，不常驻抢占聊天阅读面）：
 * 聚合「文件与改动（Git Diff / 工作区文件树 / 代码预览）」、「分屏对照（SideDock）」、
 * 条件性「施工（控制/简报/回执/资源/指导）」、「属性与动态」与「家族临时备注（FamilyNotesPane）」。
 */
export function RightDrawer({
  tab,
  rootTask,
  focusedTask,
  tasks,
  treeNodes,
  issue,
  issueId,
  runs,
  comments,
  issueLoading,
  issueError,
  familyId,
  familyNotes,
  familyNotesLoading = false,
  onRefreshFamilyNotes,
  initialPropsFocus = 'meta',
  restoreFocusRef,
  focusTabSeq = 0,
  compacting = false,
  onCompactSession,
  onTabChange,
  onClose,
  onOpenTask,
  onFocusStageNode,
  onPinSplit,
  onRefreshIssue,
  onUpdateWorkflow,
  showRelayTab = false,
  relayBadgeCount = 0,
  relayBadgeTone = null,
  relayContent,
  hideTabs = false,
  treeVisibleWidth = 0,
  onWidthChange
}: RightDrawerProps) {
  const drawerTabOrder = useMemo<readonly DrawerTab[]>(
    () => (showRelayTab ? ['files', 'split', 'relay', 'props', 'notes'] : ['files', 'split', 'props', 'notes']),
    [showRelayTab]
  )
  const effectiveTab: DrawerTab = tab === 'relay' && !showRelayTab ? 'props' : tab
  const rootId = ui.rootTaskId(rootTask.id)
  const bucket = useInteractionSelector((state) => state.docks[rootId])
  const dockItems = bucket?.items ?? []
  const activeDock = dockItems.find((item) => item.id === bucket?.activeId) ?? dockItems[0] ?? null
  const activeFileEntry = activeDock?.kind === 'file' ? activeDock : dockItems.find((item) => item.kind === 'file') ?? null

  const preferredWidthRef = useRef<number>(readSavedDrawerWidth())
  const [width, setWidth] = useState(() => {
    const preferred = readSavedDrawerWidth()
    preferredWidthRef.current = preferred
    return Math.max(DRAWER_MIN, Math.min(activeMaxDrawerWidth(treeVisibleWidth), preferred))
  })
  const [fileSubTab, setFileSubTab] = useState<'changes' | 'tree' | 'preview'>(() => (activeFileEntry ? 'preview' : 'changes'))
  const [propsSubTab, setPropsSubTab] = useState<'meta' | 'activity' | 'result'>(initialPropsFocus)
  const [labelDraft, setLabelDraft] = useState('')
  // 换到另一个 Issue 时清空标签草稿：残留草稿回车会把上一个 Issue 想加的标签落到新 Issue 上
  const labelDraftIssueRef = useRef(issueId)
  if (labelDraftIssueRef.current !== issueId) {
    labelDraftIssueRef.current = issueId
    setLabelDraft('')
  }
  const [pinNoteEditing, setPinNoteEditing] = useState(false)
  const [pinNoteDraft, setPinNoteDraft] = useState('')
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const widthRef = useRef(width)
  widthRef.current = width
  // resize 事件闭包里读取最新左树宽（效果只挂一次，避免打断 stayedDesktop 的窗口宽度差分）
  const treeWidthRef = useRef(treeVisibleWidth)
  treeWidthRef.current = treeVisibleWidth
  const onWidthChangeRef = useRef(onWidthChange)
  onWidthChangeRef.current = onWidthChange
  useEffect(() => {
    let prevWinWidth = window.innerWidth
    const onResize = () => {
      const nextWinWidth = window.innerWidth
      const desktop = nextWinWidth > 1160
      const stayedDesktop = desktop && prevWinWidth > 1160
      const limit = desktop ? maxDrawerWidth(treeWidthRef.current) : maxOverlayDrawerWidth()
      const candidate = stayedDesktop ? widthRef.current + (nextWinWidth - prevWinWidth) : preferredWidthRef.current
      const next = Math.max(DRAWER_MIN, Math.min(limit, candidate))
      prevWinWidth = nextWinWidth
      widthRef.current = next
      setWidth(next)
    }
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  // 并排态下左树手动恢复或拖宽时实时共同结算宽度，确保舞台 >= 420px 且不污染持久化偏好（P1 #1）；拖拽抽屉期间不干预
  useEffect(() => {
    if (window.innerWidth <= 1160 || dragRef.current) return
    const limit = maxDrawerWidth(treeVisibleWidth)
    const next = treeVisibleWidth === 0
      ? Math.max(DRAWER_MIN, Math.min(limit, preferredWidthRef.current))
      : Math.max(DRAWER_MIN, Math.min(limit, widthRef.current))
    if (next !== widthRef.current) {
      widthRef.current = next
      setWidth(next)
    }
  }, [treeVisibleWidth])
  // 初始挂载与拖拽/resize 宽度变化时通知宿主，供左树/抽屉双侧空间协调
  useEffect(() => {
    onWidthChangeRef.current?.(width)
  }, [width])
  const pendingWidthRef = useRef<number | null>(null)
  const dragFrameRef = useRef(0)
  const splitterRef = useRef<HTMLDivElement>(null)
  const tabRefs = useRef<Record<DrawerTab, HTMLButtonElement | null>>({ files: null, split: null, relay: null, notes: null, props: null })
  const pendingKeyFocusRef = useRef(false)
  const lastFocusSeqRef = useRef(0)

  const layerRef = useInteractionLayer<HTMLElement>({
    open: true,
    onClose,
    kind: 'popover',
    name: 'right-drawer',
    closeOnOutside: false,
    autoFocus: false,
    // hideTabs 态由抽屉在卸载时按最新激活页签（restoreFocusRef）精准归焦，避免层栈沿用最初挂载时捕获的旧触发器（P1 #5）
    restoreFocus: !hideTabs,
    restoreFocusRef
  })

  const restoreFocusRefLatest = useRef(restoreFocusRef)
  restoreFocusRefLatest.current = restoreFocusRef
  useLayoutEffect(() => {
    if (!hideTabs) return
    return () => {
      const root = layerRef.current
      const active = document.activeElement
      const inDrawer = Boolean(root && active instanceof Node && root.contains(active))
      const dropped = !active || active === document.body || active === document.documentElement
      if (!inDrawer && !dropped) return
      const target = restoreFocusRefLatest.current?.current
      if (target && target.isConnected) target.focus()
    }
  }, [hideTabs, layerRef])

  useInteractionLayer({
    open: pinNoteEditing,
    onClose: () => setPinNoteEditing(false),
    kind: 'popover',
    name: 'pin-note-edit',
    closeOnOutside: false,
    autoFocus: false,
    restoreFocus: false
  })

  useEffect(() => {
    setPropsSubTab(initialPropsFocus)
  }, [initialPropsFocus])

  useEffect(() => {
    // 顶部页签已上移到 InspectorRail 时，focusTabSeq 的焦点迁移由检视轨接管，抽屉自身不再抢焦
    if (hideTabs) return
    const seqChanged = focusTabSeq > 0 && focusTabSeq !== lastFocusSeqRef.current
    if (seqChanged) lastFocusSeqRef.current = focusTabSeq
    if (seqChanged || pendingKeyFocusRef.current) {
      pendingKeyFocusRef.current = false
      tabRefs.current[effectiveTab]?.focus()
    }
  }, [focusTabSeq, effectiveTab, hideTabs])

  const onTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    const currentIndex = drawerTabOrder.indexOf(effectiveTab)
    if (currentIndex < 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % drawerTabOrder.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + drawerTabOrder.length) % drawerTabOrder.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = drawerTabOrder.length - 1
    if (nextIndex === null) return
    event.preventDefault()
    pendingKeyFocusRef.current = true
    const nextTab = drawerTabOrder[nextIndex]
    if (nextTab === effectiveTab) {
      pendingKeyFocusRef.current = false
      tabRefs.current[nextTab]?.focus()
    } else {
      onTabChange(nextTab)
    }
  }

  const onSplitterDown = useCallback((event: React.PointerEvent) => {
    event.preventDefault()
    dragRef.current = { startX: event.clientX, startWidth: Math.min(widthRef.current, activeMaxDrawerWidth(treeWidthRef.current)) }
    splitterRef.current?.setPointerCapture(event.pointerId)
  }, [])

  const onSplitterMove = useCallback((event: React.PointerEvent) => {
    const drag = dragRef.current
    if (!drag) return
    const next = Math.min(activeMaxDrawerWidth(treeWidthRef.current), Math.max(DRAWER_MIN, drag.startWidth - (event.clientX - drag.startX)))
    pendingWidthRef.current = next
    if (dragFrameRef.current) return
    dragFrameRef.current = requestAnimationFrame(() => {
      dragFrameRef.current = 0
      const pending = pendingWidthRef.current
      if (pending !== null) {
        pendingWidthRef.current = null
        widthRef.current = pending
        setWidth(pending)
      }
    })
  }, [])

  const onSplitterUp = useCallback((event: React.PointerEvent) => {
    if (!dragRef.current) return
    dragRef.current = null
    if (dragFrameRef.current) {
      cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = 0
    }
    if (pendingWidthRef.current !== null) {
      widthRef.current = pendingWidthRef.current
      pendingWidthRef.current = null
      setWidth(widthRef.current)
    }
    // 仅在并排桌面态持久化抽屉偏好，避免 ≤1160 浮层窄限宽覆写用户的宽屏偏好（P1 #2）
    if (window.innerWidth > 1160) {
      preferredWidthRef.current = widthRef.current
      try { localStorage.setItem(DRAWER_WIDTH_KEY, String(widthRef.current)) } catch { /* storage may be unavailable */ }
    }
    if (splitterRef.current?.hasPointerCapture?.(event.pointerId)) {
      splitterRef.current.releasePointerCapture(event.pointerId)
    }
  }, [])

  useEffect(() => () => {
    if (dragFrameRef.current) {
      cancelAnimationFrame(dragFrameRef.current)
      dragFrameRef.current = 0
    }
  }, [])

  const workdir = previewDirectory(focusedTask) || rootTask.workdir
  const gitChanges = currentGitChanges(focusedTask)
  const hasInheritedIntegration = Boolean(
    focusedTask.continuesFrom
    && focusedTask.integration?.branch
    && focusedTask.worktree?.branch === focusedTask.integration.branch
  )
  const integration = (currentGitSnapshot(focusedTask)?.scope === 'integration' || hasInheritedIntegration)
    ? focusedTask.integration
    : undefined
  const stateLabel = taskDisplayStatusLabel(focusedTask)
  const workflowOptions = [issue?.status ?? 'todo', ...issueTransitionTargets(issue?.status ?? 'todo')].map((value) => ({
    value,
    label: WORKFLOW_LABELS[value]
  }))

  const setIssuePriority = async (priority: IssuePriority) => {
    try {
      const next = await bridge.issues.update(issueId, { priority })
      if (!next) ui.toast.error('优先级未更新：Issue 不存在')
      else onRefreshIssue()
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '优先级更新失败')
    }
  }

  const setIssueLabels = async (labels: string[]) => {
    try {
      const next = await bridge.issues.update(issueId, { labels })
      if (!next) ui.toast.error('标签未更新：Issue 不存在')
      else onRefreshIssue()
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '标签更新失败')
    }
  }

  const togglePinned = async () => {
    if (!issue) return
    try {
      const next = await bridge.issues.update(issueId, { pinned: !issue.pinned })
      if (!next) ui.toast.error('置顶状态未更新')
      else {
        if (!next.pinned) setPinNoteEditing(false)
        onRefreshIssue()
        ui.toast.success(next.pinned ? '已置顶 / 挂起到看板顶部' : '已取消置顶')
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '置顶更新失败')
    }
  }

  const savePinNote = async () => {
    if (!issue || !pinNoteEditing) return
    setPinNoteEditing(false)
    try {
      const next = await bridge.issues.update(issueId, { pinned: true, pinNote: pinNoteDraft.trim() })
      if (next) {
        onRefreshIssue()
        ui.toast.success(next.pinNote ? '挂起备注已保存' : '已清除挂起备注')
      }
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '挂起备注更新失败')
    }
  }

  const splitSwapNodeId = activeDock?.kind === 'task'
    ? activeDock.payload.taskId
    : activeDock?.kind === 'council'
      ? `council:${activeDock.payload.councilId}`
      : activeDock?.kind === 'consult'
        ? `consult:${activeDock.payload.consultId}`
        : null

  // hideTabs 态的单一面板标题栏：图标 + 标题 + 可选数量角标（与竖排检视轨页签语义一一对应）
  const drawerTitleMeta: Record<DrawerTab, { icon: ReactNode; title: string }> = {
    files: { icon: <FileCode2 size={14} aria-hidden="true" />, title: '文件与改动' },
    split: { icon: <SplitSquareHorizontal size={14} aria-hidden="true" />, title: '分屏对照' },
    relay: { icon: <Zap size={14} aria-hidden="true" />, title: '施工' },
    props: { icon: <Info size={14} aria-hidden="true" />, title: '属性与动态' },
    notes: { icon: <StickyNote size={14} aria-hidden="true" />, title: '备注' }
  }
  const drawerTitle = drawerTitleMeta[effectiveTab]
  const drawerTitleBadge = effectiveTab === 'split' && dockItems.length > 0
    ? <span className="wb-pill-badge">{dockItems.length}</span>
    : effectiveTab === 'relay' && showRelayTab && (relayBadgeCount > 0 || relayBadgeTone)
      ? relayBadgeCount > 0
        ? (
          <span className={`wb-pill-badge${relayBadgeTone === 'err' ? ' is-err' : relayBadgeTone === 'warn' ? ' is-warn' : ''}`}>
            {relayBadgeCount}
          </span>
        )
        : <span className={`wb-pill-dot is-${relayBadgeTone}`} aria-hidden="true" />
      : effectiveTab === 'notes' && familyNotes.length > 0
        ? <span className="wb-pill-badge">{familyNotes.length}</span>
        : null

  return (
    <aside id="wb-right-drawer" ref={layerRef} className="wb-right-drawer" style={{ width }} aria-label="上下文检视区">
      <div
        ref={splitterRef}
        className="wb-drawer-splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖动调整右侧抽屉宽度"
        onPointerDown={onSplitterDown}
        onPointerMove={onSplitterMove}
        onPointerUp={onSplitterUp}
        onPointerCancel={onSplitterUp}
      />
      <div className="wb-drawer-inner">
        <header className="wb-drawer-head">
          {hideTabs ? (
            <div className="wb-drawer-title">
              {drawerTitle.icon}
              <h2 className="wb-drawer-title-text">{drawerTitle.title}</h2>
              {drawerTitleBadge}
            </div>
          ) : (
            <div className="wb-drawer-tabs" role="tablist" aria-label="右侧检视页签">
            <button
              ref={(el) => { tabRefs.current.files = el }}
              id="wb-drawer-tab-files"
              type="button"
              role="tab"
              tabIndex={effectiveTab === 'files' ? 0 : -1}
              aria-selected={effectiveTab === 'files'}
              aria-controls="wb-drawer-tabpanel"
              className={`wb-drawer-tab${effectiveTab === 'files' ? ' is-active' : ''}`}
              onClick={() => onTabChange('files')}
              onKeyDown={onTabKeyDown}
            >
              文件与改动
            </button>
            <button
              ref={(el) => { tabRefs.current.split = el }}
              id="wb-drawer-tab-split"
              type="button"
              role="tab"
              tabIndex={effectiveTab === 'split' ? 0 : -1}
              aria-selected={effectiveTab === 'split'}
              aria-controls="wb-drawer-tabpanel"
              className={`wb-drawer-tab${effectiveTab === 'split' ? ' is-active' : ''}`}
              onClick={() => onTabChange('split')}
              onKeyDown={onTabKeyDown}
            >
              分屏对照{dockItems.length > 0 ? ` (${dockItems.length})` : ''}
            </button>
            {showRelayTab && (
              <button
                ref={(el) => { tabRefs.current.relay = el }}
                id="wb-drawer-tab-relay"
                type="button"
                role="tab"
                tabIndex={effectiveTab === 'relay' ? 0 : -1}
                aria-selected={effectiveTab === 'relay'}
                aria-controls="wb-drawer-tabpanel"
                className={`wb-drawer-tab${effectiveTab === 'relay' ? ' is-active' : ''}`}
                onClick={() => onTabChange('relay')}
                onKeyDown={onTabKeyDown}
              >
                <Zap size={12} aria-hidden="true" />
                施工
                {relayBadgeCount > 0 ? (
                  <span className={`wb-pill-badge${relayBadgeTone === 'err' ? ' is-err' : relayBadgeTone === 'warn' ? ' is-warn' : ''}`}>
                    {relayBadgeCount}
                  </span>
                ) : relayBadgeTone ? (
                  <span className={`wb-pill-dot is-${relayBadgeTone}`} aria-hidden="true" />
                ) : null}
              </button>
            )}
            <button
              ref={(el) => { tabRefs.current.props = el }}
              id="wb-drawer-tab-props"
              type="button"
              role="tab"
              tabIndex={effectiveTab === 'props' ? 0 : -1}
              aria-selected={effectiveTab === 'props'}
              aria-controls="wb-drawer-tabpanel"
              className={`wb-drawer-tab${effectiveTab === 'props' ? ' is-active' : ''}`}
              onClick={() => onTabChange('props')}
              onKeyDown={onTabKeyDown}
            >
              属性与动态
            </button>
            <button
              ref={(el) => { tabRefs.current.notes = el }}
              id="wb-drawer-tab-notes"
              type="button"
              role="tab"
              tabIndex={effectiveTab === 'notes' ? 0 : -1}
              aria-selected={effectiveTab === 'notes'}
              aria-controls="wb-drawer-tabpanel"
              className={`wb-drawer-tab${effectiveTab === 'notes' ? ' is-active' : ''}`}
              onClick={() => onTabChange('notes')}
              onKeyDown={onTabKeyDown}
            >
              <StickyNote size={12} aria-hidden="true" />
              备注{familyNotes.length > 0 && <span className="wb-pill-badge">{familyNotes.length}</span>}
            </button>
            </div>
          )}
          <button type="button" className="icon-btn wb-drawer-close" onClick={onClose} title="收起右侧抽屉（Esc）" aria-label="收起右侧抽屉">
            <X size={15} aria-hidden="true" />
          </button>
        </header>

        <div id="wb-drawer-tabpanel" className="wb-drawer-body" role="tabpanel" aria-labelledby={`wb-drawer-tab-${effectiveTab}`}>
          {effectiveTab === 'files' && (
            <div className="wb-drawer-files">
              <div className="wb-drawer-subbar">
                <div className="wb-subseg" role="tablist">
                  <button type="button" role="tab" aria-selected={fileSubTab === 'changes'} className={`wb-subseg-btn${fileSubTab === 'changes' ? ' is-active' : ''}`} onClick={() => setFileSubTab('changes')}>
                    <GitBranch size={12} aria-hidden="true" /> Git 改动
                  </button>
                  <button type="button" role="tab" aria-selected={fileSubTab === 'tree'} className={`wb-subseg-btn${fileSubTab === 'tree' ? ' is-active' : ''}`} disabled={!workdir} title={workdir ? undefined : '此任务未分配工作区'} onClick={() => setFileSubTab('tree')}>
                    <FolderTree size={12} aria-hidden="true" /> 工作区文件
                  </button>
                  {activeFileEntry && (
                    <button type="button" role="tab" aria-selected={fileSubTab === 'preview'} className={`wb-subseg-btn${fileSubTab === 'preview' ? ' is-active' : ''}`} onClick={() => setFileSubTab('preview')}>
                      <FileCode2 size={12} aria-hidden="true" /> 代码预览
                    </button>
                  )}
                </div>
              </div>
              <div className="wb-drawer-files-body">
                {fileSubTab === 'preview' && activeFileEntry?.kind === 'file' ? (
                  <div className="wb-drawer-code-wrap">
                    <div className="wb-drawer-code-bar">
                      <span className="mono">{activeFileEntry.payload.file}</span>
                      <button type="button" className="btn ghost" onClick={() => { ui.dock.close(activeFileEntry.id, { rootId }); setFileSubTab('changes') }}>
                        关闭预览
                      </button>
                    </div>
                    <CodeViewer key={activeFileEntry.id} {...activeFileEntry.payload} />
                  </div>
                ) : fileSubTab === 'tree' ? (
                  workdir ? (
                    <div className="wb-drawer-scroll">
                      <FilesPane key={`${focusedTask.id}:${workdir}`} taskId={focusedTask.id} workdir={workdir} dockRootId={rootId} onPreview={() => onTabChange('split')} />
                    </div>
                  ) : (
                    <div className="list-empty">此任务未分配工作区，无本地文件目录</div>
                  )
                ) : (
                  <GitSummary task={focusedTask} onBrowseFiles={() => setFileSubTab('tree')} />
                )}
              </div>
            </div>
          )}

          {effectiveTab === 'split' && (
            <div className="wb-drawer-split">
              <div className="wb-split-toolbar">
                <select
                  className="wb-split-picker"
                  aria-label="选择右侧分屏对照节点"
                  value=""
                  onChange={(event) => {
                    const node = treeNodes.find((n) => n.id === event.target.value)
                    if (node) onPinSplit(node)
                  }}
                >
                  <option value="">选择节点钉到右侧分屏…</option>
                  {treeNodes.filter((n) => n.id !== focusedTask.id && (n.kind === 'task' || n.kind === 'council' || n.kind === 'council_member' || n.kind === 'consult')).map((n) => (
                    <option key={n.id} value={n.id}>{n.title}</option>
                  ))}
                </select>
                {splitSwapNodeId && (
                  <button
                    type="button"
                    className="btn"
                    title="把右侧正在对照的节点切换到主舞台全宽显示"
                    onClick={() => onFocusStageNode(splitSwapNodeId)}
                  >
                    <ArrowLeftRight size={12} aria-hidden="true" /> 换到主舞台
                  </button>
                )}
              </div>
              {dockItems.length > 0 ? (
                <div className="wb-split-dock-host">
                  <SideDock embedded key={rootTask.id} taskId={rootTask.id} tasks={tasks} onOpen={onOpenTask} />
                </div>
              ) : (
                <div className="list-empty">在左侧执行树悬停任意节点点击「分屏」，或从上方下拉框选择节点，即可在这里并排对照。</div>
              )}
            </div>
          )}

          {effectiveTab === 'relay' && showRelayTab && (
            <div className="wb-drawer-relay">
              {relayContent}
            </div>
          )}

          {effectiveTab === 'notes' && (
            <FamilyNotesPane
              familyId={familyId}
              notes={familyNotes}
              loading={familyNotesLoading}
              onRefresh={onRefreshFamilyNotes}
            />
          )}

          {effectiveTab === 'props' && (
            <div className="wb-drawer-props">
              <div className="wb-drawer-subbar">
                <div className="wb-subseg" role="tablist">
                  <button type="button" role="tab" aria-selected={propsSubTab === 'meta'} className={`wb-subseg-btn${propsSubTab === 'meta' ? ' is-active' : ''}`} onClick={() => setPropsSubTab('meta')}>
                    属性与元数据
                  </button>
                  <button type="button" role="tab" aria-selected={propsSubTab === 'activity'} className={`wb-subseg-btn${propsSubTab === 'activity' ? ' is-active' : ''}`} onClick={() => setPropsSubTab('activity')}>
                    动态 ({runs.length + comments.filter((c) => c.author.type === 'agent').length})
                  </button>
                  <button type="button" role="tab" aria-selected={propsSubTab === 'result'} className={`wb-subseg-btn${propsSubTab === 'result' ? ' is-active' : ''}`} onClick={() => setPropsSubTab('result')}>
                    最终结果{focusedTask.result ? <span className="wb-subseg-result-dot" aria-hidden="true" /> : ''}
                  </button>
                </div>
              </div>

              <div className="wb-drawer-scroll">
                {propsSubTab === 'meta' && (
                <div className="wb-props-sections">
                  <section className="wb-prop-card">
                    <div className="wb-prop-head">
                      <strong>工作流与优先级</strong>
                      <IssueIdChip id={issueId} />
                    </div>
                    {issue && <IssueFlowRail status={issue.status} />}
                    <div className="wb-prop-row">
                      <span>工作流状态</span>
                      <select
                        className="meta-workflow"
                        aria-label="工作流"
                        value={issue?.status ?? 'todo'}
                        onChange={(event) => {
                          void onUpdateWorkflow(event.target.value as IssueStatus).then((ok) => {
                            if (!ok) ui.toast.error('状态未更新：流转不合法或 Issue 不存在')
                          })
                        }}
                      >
                        {workflowOptions.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                      </select>
                    </div>
                    {issue && (
                      <div className="wb-prop-row">
                        <span>优先级</span>
                        <select className="meta-priority" aria-label="优先级" value={issue.priority ?? 'none'} onChange={(event) => void setIssuePriority(event.target.value as IssuePriority)}>
                          {PRIORITY_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                        </select>
                      </div>
                    )}
                    {issue && (
                      <div className="wb-prop-row">
                        <span>看板置顶 / 挂起</span>
                        <button type="button" className={`btn${issue.pinned ? ' primary' : ''}`} onClick={() => void togglePinned()}>
                          {issue.pinned ? <PinOff size={12} aria-hidden="true" /> : <Pin size={12} aria-hidden="true" />}
                          <span>{issue.pinned ? '取消挂起' : '挂起置顶'}</span>
                        </button>
                      </div>
                    )}
                    {issue?.pinned && (
                      pinNoteEditing ? (
                        <input
                          className="detail-pin-note-input"
                          autoFocus
                          maxLength={120}
                          value={pinNoteDraft}
                          placeholder="填写等待原因，回车保存…"
                          aria-label="编辑挂起等待备注"
                          onChange={(event) => setPinNoteDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (isComposingKey(event.nativeEvent)) return
                            if (event.key === 'Enter') { event.preventDefault(); void savePinNote() }
                            else if (event.key === 'Escape') { event.preventDefault(); setPinNoteEditing(false) }
                          }}
                          onBlur={() => void savePinNote()}
                        />
                      ) : (
                        <button
                          type="button"
                          className="wb-pin-note-btn"
                          onClick={() => { setPinNoteDraft(issue.pinNote ?? ''); setPinNoteEditing(true) }}
                        >
                          {issue.pinNote ? `等待备注：${issue.pinNote}` : '+ 添加一句等待备注…'}
                        </button>
                      )
                    )}
                  </section>

                  {issue && (
                    <section className="wb-prop-card">
                      <strong>标签</strong>
                      <div className="meta-labels">
                        {issue.labels.filter((l) => l !== '委派').map((label) => (
                          <span className="meta-label-chip" key={label}>
                            {label}
                            <button type="button" className="meta-label-remove" aria-label={`移除标签 ${label}`} onClick={() => void setIssueLabels(issue.labels.filter((i) => i !== label))}>×</button>
                          </span>
                        ))}
                        <input
                          className="meta-label-input"
                          value={labelDraft}
                          placeholder={issue.labels.length ? '添加…' : '回车添加标签'}
                          aria-label="添加标签"
                          onChange={(event) => setLabelDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (isComposingKey(event.nativeEvent)) return
                            if (event.key !== 'Enter' && event.key !== ' ') return
                            const value = labelDraft.trim().slice(0, 24)
                            if (!value) return
                            event.preventDefault()
                            setLabelDraft('')
                            if (!issue.labels.includes(value)) void setIssueLabels([...issue.labels, value])
                          }}
                        />
                      </div>
                    </section>
                  )}

                  <section className="wb-prop-card">
                    <strong>执行环境与用量</strong>
                    <div className="wb-prop-row"><span>状态</span><span className={`status-chip status-${focusedTask.status}`}>{stateLabel}</span></div>
                    {focusedTask.id === rootTask.id && (Boolean(focusedTask.relayProgress) || Boolean(focusedTask.continuesFrom) || focusedTask.continuousRelay === true || focusedTask.relayMode === 'context' || Boolean(focusedTask.transfer)) && (() => {
                      const relays = buildRelayChain(rootTask, tasks)
                      const m = resolveRelayMetrics(rootTask, relays)
                      const edgeTag = focusedTask.transfer
                        ? '队长转接'
                        : focusedTask.relayMode === 'context'
                          ? '同阶段续做'
                          : ''
                      const parts = [
                        `第 ${m.stage} 阶段`,
                        m.sessionIndex != null ? `会话 ${m.sessionIndex}` : '',
                        m.handoffCount != null ? `已接力 ${m.handoffCount} 次` : '',
                        edgeTag
                      ].filter(Boolean)
                      return <div className="wb-prop-row"><span>施工阶段</span><span>{parts.join(' · ')}</span></div>
                    })()}
                    <div className="wb-prop-row"><span>后端</span><span className="mono">{focusedTask.backend}</span></div>
                    {focusedTask.thinking && (
                      <div className="wb-prop-row">
                        <span>思考强度</span>
                        <span>{THINKING_LEVEL_LABELS[focusedTask.thinking]}{focusedTask.thinkingSource ? ` · ${THINKING_SOURCE_LABELS[focusedTask.thinkingSource]}` : ''}</span>
                      </div>
                    )}
                    <div className="wb-prop-row">
                      <span>耗时</span>
                      <span className="mono"><Clock size={11} aria-hidden="true" /> <ElapsedTime startedAt={focusedTask.startedAt} endedAt={focusedTask.endedAt} running={focusedTask.status === 'running'} /></span>
                    </div>
                    {focusedTask.contextUsage && (
                      <ContextWindowCard
                        contextUsage={focusedTask.contextUsage}
                        cumulativeUsage={focusedTask.usage}
                        backend={focusedTask.backend}
                        status={focusedTask.status}
                        hasSession={Boolean(focusedTask.sessionId)}
                        compacting={compacting}
                        onCompact={onCompactSession}
                      />
                    )}
                    <ContextHistory key={focusedTask.id} task={focusedTask} />
                    {focusedTask.usage && (() => {
                      const u = focusedTask.usage
                      const io = (u.inputTokens || 0) + (u.outputTokens || 0)
                      const total = Math.max(u.totalTokens || 0, io)
                      if (total <= 0 && u.costUsd <= 0) return null
                      return (
                        <div className="wb-prop-row">
                          <span>累计消耗</span>
                          <span className="mono">{fmtTokens(total)} tokens{u.costUsd > 0 ? ` · $${u.costUsd.toFixed(4)}` : ''}</span>
                        </div>
                      )
                    })()}
                    {integration?.branch && (
                      <div className="wb-prop-row"><span>集成分支</span><span className="mono">{integration.branch}</span></div>
                    )}
                    <div className="wb-prop-row">
                      <span>工作目录</span>
                      {workdir ? (
                        <button type="button" className="mini link mono" title={workdir} onClick={() => void bridge.openPath(workdir)}>{workdir}</button>
                      ) : (
                        <span className="dim">未分配工作区</span>
                      )}
                    </div>
                    {focusedTask.sessionId && (
                      <div className="wb-prop-row"><span>会话 ID</span><code className="mono">{focusedTask.sessionId.slice(0, 18)}…</code></div>
                    )}
                    {gitChanges?.stat && <div className="wb-prop-row"><span>Git 快照</span><span>已记录改动</span></div>}
                  </section>

                  <section className="wb-prop-card">
                    <div className="wb-prop-head">
                      <strong>原始指令</strong>
                      <button type="button" className="btn ghost" onClick={() => { void navigator.clipboard.writeText(focusedTask.prompt); ui.toast.success('原始指令已复制') }}>
                        <Copy size={12} aria-hidden="true" /> 复制
                      </button>
                    </div>
                    <pre className="meta-info-prompt">{focusedTask.prompt}</pre>
                    {focusedTask.handoff && <p className="dim">交接备注：{focusedTask.handoff}</p>}
                  </section>
                </div>
              )}

              {propsSubTab === 'activity' && (
                <>
                {/* 派单泳道（最近一次执行）：无派单不占位；仅展开单行才懒读事件 */}
                <DispatchTimeline
                  key={focusedTask.id}
                  runs={runs}
                  rootTask={rootTask}
                  task={focusedTask}
                  tasks={tasks}
                  onOpenTask={onOpenTask}
                />
                <ActivityTimeline
                  task={focusedTask}
                  tasks={tasks}
                  issueIdentifier={issue?.identifier}
                  runs={runs}
                  comments={comments}
                  loading={issueLoading}
                  error={issueError}
                  onRetry={onRefreshIssue}
                  onShowLog={() => onClose()}
                />
                </>
              )}

                {propsSubTab === 'result' && (
                  <div className="result wb-drawer-result">
                    {focusedTask.result ? <Markdown text={focusedTask.result} parseProtocolTags={focusedTask.delegationTransport !== 'mcp'} /> : <div className="list-empty">暂无最终结果</div>}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </aside>
  )
}

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, BrainCircuit, ChevronDown, ChevronRight, FileCode2, GitFork, MessageSquare, MessagesSquare, PanelRight, Target, Waypoints, ChevronsDownUp, ChevronsUpDown } from 'lucide-react'
import type { Goal, Task } from '../../../../shared/types'
import { GOAL_STATUS_LABELS, isParkedQueued, PARKED_QUEUED_LABEL, SUSPENDED_RUNNING_LABEL, TASK_STATUS_LABELS } from '../../labels'
import { countDescendantStats, flattenMissionNodes, resolveRelayMetrics, type MissionTreeNode, type RelayChainEntry } from './missionTreeModel'

export interface MissionTreeProps {
  rootTask: Task
  tree: MissionTreeNode
  focusedNodeId: string
  pinnedSplitId?: string | null
  collapsed: boolean
  relays: RelayChainEntry[]
  /** 外部递增触发自动展开接力谱系（如点击顶栏接力进度胶囊） */
  lineageOpenSeq?: number
  forkParent?: Task | null
  forkedChildren: Task[]
  goal: Goal | null
  diffCount?: number
  turnCount?: number
  elapsedText?: ReactNode
  tokenText?: string
  onSelectTask: (taskId: string) => void
  onFocusNode: (nodeId: string) => void
  onPinSplit: (node: MissionTreeNode) => void
  onOpenGoalCreate?: () => void
  onOpenFiles?: () => void
  onOpenMeeting?: () => void
  onOpenFork?: () => void
  /** 并排桌面态当前右侧抽屉宽度（0 表示未开或浮层态），用于防止左树拖宽把中央舞台压碎 */
  drawerVisibleWidth?: number
  /** 初始挂载、窗口缩放或拖拽变化时通知当前左树宽度与是否正在拖拽 */
  onWidthChange?: (width: number, dragging: boolean) => void
}

function relayLabel({ task, edgeKind }: RelayChainEntry): string {
  if (edgeKind !== 'phase' || !task.title.startsWith('▶ ')) return task.title
  // 自动标题只保留简报首行前 40 字。能对上原文时，从完整首行取接棒阶段。
  const title = task.title.slice(2)
  const firstLine = task.prompt?.trimStart().split(/\r?\n/, 1)[0] ?? ''
  const line = firstLine.startsWith(title) ? firstLine : title
  const target = line.match(/^(?:全局)?阶段\s*\d+\s*\/\s*\d+.*?(?:[，,。；;：:\s](?:自动|现已|现在|已)?(?:进入|转入|推进至)|→)\s*(?:阶段\s*)?(\d+\s*\/\s*\d+.*)$/)
  return target?.[1] ?? task.title
}

function nodeStatusDot(status: string): string {
  if (status === 'running') return 'running'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'queued'
}

const TREE_WIDTH_KEY = 'agentdeck:mission-tree-width'
const MIN_WIDTH = 210
const DEFAULT_WIDTH = 264
const maxTreeWidth = (drawerVisibleWidth = 0) => {
  const base = Math.max(240, Math.min(540, Math.floor(window.innerWidth * 0.42)))
  if (drawerVisibleWidth > 0 && window.innerWidth > 1160) {
    // 并排态双侧栏共存时预留左轨 56 + 右轨 44 + 右抽屉最小宽 320 + 舞台最小宽 420
    return Math.max(MIN_WIDTH, Math.min(base, window.innerWidth - 56 - 44 - Math.min(drawerVisibleWidth, 320) - 420))
  }
  return base
}
const clampTreeWidth = (value: number, drawerVisibleWidth = 0) => Math.max(MIN_WIDTH, Math.min(maxTreeWidth(drawerVisibleWidth), value))
function saveTreeWidth(value: number) {
  try { localStorage.setItem(TREE_WIDTH_KEY, String(value)) } catch { /* storage may be unavailable */ }
}

export const MissionTree = memo(function MissionTree({
  rootTask,
  tree,
  focusedNodeId,
  pinnedSplitId,
  collapsed,
  relays,
  lineageOpenSeq = 0,
  forkParent,
  forkedChildren,
  goal,
  diffCount = 0,
  turnCount,
  elapsedText,
  tokenText,
  onSelectTask,
  onFocusNode,
  onPinSplit,
  onOpenGoalCreate,
  onOpenFiles,
  onOpenMeeting,
  onOpenFork,
  drawerVisibleWidth = 0,
  onWidthChange
}: MissionTreeProps) {
  // 谱系默认折叠，避免窄左树常态占用过多纵向空间；外部点击顶栏接力胶囊时自动展开
  const [lineageOpen, setLineageOpen] = useState(false)
  useEffect(() => {
    if (lineageOpenSeq > 0) setLineageOpen(true)
  }, [lineageOpenSeq])
  const [expanded, setExpanded] = useState<Map<string, boolean>>(() => new Map())
  const [width, setWidth] = useState(() => {
    try {
      const saved = localStorage.getItem(TREE_WIDTH_KEY)
      const value = saved === null ? DEFAULT_WIDTH : Number(saved)
      return clampTreeWidth(Number.isFinite(value) ? value : DEFAULT_WIDTH)
    } catch { return clampTreeWidth(DEFAULT_WIDTH) }
  })
  const [resizing, setResizing] = useState(false)
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; nextWidth: number; frame: number | null } | null>(null)
  const drawerVisibleWidthRef = useRef(drawerVisibleWidth)
  drawerVisibleWidthRef.current = drawerVisibleWidth
  const onWidthChangeRef = useRef(onWidthChange)
  onWidthChangeRef.current = onWidthChange
  useEffect(() => {
    onWidthChangeRef.current?.(width, resizing)
  }, [resizing, width])
  // 并排态右抽屉展开或窗口变窄时，若左树超出剩余预算则临时钳制（不覆写用户持久化偏好）
  useEffect(() => {
    setWidth((value) => clampTreeWidth(value, drawerVisibleWidth))
  }, [drawerVisibleWidth])
  useEffect(() => {
    const onResize = () => setWidth((value) => clampTreeWidth(value, drawerVisibleWidthRef.current))
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('resize', onResize)
      if (drag.current?.frame != null) cancelAnimationFrame(drag.current.frame)
    }
  }, [])
  const nodes = useMemo(() => flattenMissionNodes(tree), [tree])
  const focusAncestors = useMemo(() => {
    const path = new Set<string>()
    const visit = (node: MissionTreeNode): boolean => {
      if (node.id === focusedNodeId) return true
      if (node.children.some(visit)) { path.add(node.id); return true }
      return false
    }
    visit(tree)
    return path
  }, [tree, focusedNodeId])
  const historicalRounds = useMemo(() => {
    const ids = new Set<string>()
    for (const parent of nodes) {
      const rounds = parent.children.filter((node) => node.kind === 'round')
      for (const round of rounds.slice(0, -1)) if (round.roundStats?.allSettled) ids.add(round.id)
    }
    return ids
  }, [nodes])
  const isNodeExpanded = (node: MissionTreeNode) => focusAncestors.has(node.id) ||
    (expanded.get(node.id) ?? (node.kind === 'round' ? !historicalRounds.has(node.id) : node.kind === 'task' || node.depth === 0))
  const toggleExpand = (node: MissionTreeNode) => setExpanded((prev) => new Map(prev).set(node.id, !isNodeExpanded(node)))
  const collapsible = nodes.filter((node) => node.children.length > 0)
  const settledRounds = nodes.filter((node) => node.kind === 'round' && node.roundStats?.allSettled)
  const canCollapseSettled = settledRounds.some((node) => isNodeExpanded(node) && !focusAncestors.has(node.id))
  const toggleAll = () => setExpanded((prev) => {
    const next = new Map(prev)
    if (canCollapseSettled) {
      for (const node of settledRounds) if (!focusAncestors.has(node.id)) next.set(node.id, false)
    } else {
      for (const node of collapsible) next.set(node.id, true)
    }
    return next
  })

  const hasLineage = relays.length > 1 || !!forkParent || forkedChildren.length > 0
  const activeRelayIndex = Math.max(0, relays.findIndex((entry) => entry.task.id === rootTask.id))
  const relayMetrics = useMemo(() => resolveRelayMetrics(rootTask, relays), [relays, rootTask])
  const forkCount = (forkParent ? 1 : 0) + forkedChildren.length
  const relayPillText = relays.length > 1
    ? (relayMetrics.totalSessions > relayMetrics.totalStages
      ? `${relayMetrics.totalStages > 1 ? `第 ${relayMetrics.stage}/${relayMetrics.totalStages} 阶段` : `第 ${relayMetrics.stage} 阶段`} · 会话 ${relayMetrics.sessionIndex ?? (activeRelayIndex + 1)}/${relayMetrics.totalSessions}`
      : `接力 ${relayMetrics.stage}/${relayMetrics.totalStages}`)
    : ''
  const lineageSummary = [
    relayPillText,
    forkCount > 0 ? `分叉 ${forkCount}` : ''
  ].filter(Boolean).join(' · ')

  const renderNode = (node: MissionTreeNode): React.ReactNode => {
    const hasChildren = node.children.length > 0
    const isExpanded = isNodeExpanded(node)
    const isActive = focusedNodeId === node.id
    const isPinned = pinnedSplitId === node.id
      || (node.taskId != null && pinnedSplitId === `task:${node.taskId}`)
      || (node.councilId != null && pinnedSplitId === `council:${node.councilId}`)
      || (node.consultId != null && pinnedSplitId === `consult:${node.consultId}`)
    // 根节点就是队长本人这张单：主舞台已在展示它，钉到右侧只会自己对照自己
    const canSplit = node.depth > 0 && (node.kind === 'task' || node.kind === 'council_member' || node.kind === 'council' || node.kind === 'consult')
    const onCaretClick = (event: React.MouseEvent) => { event.stopPropagation(); toggleExpand(node) }
    const icon = node.kind === 'council' ? <BrainCircuit size={13} aria-hidden="true" />
      : node.kind === 'consult' ? <MessageSquare size={13} aria-hidden="true" />
        : node.kind === 'meeting' ? <MessagesSquare size={13} aria-hidden="true" />
          : <span className={`dot dot-${node.suspended ? 'suspended' : nodeStatusDot(node.status)}`} aria-hidden="true" />
    const stats = node.roundStats
    const roundLabel = stats ? stats.running ? `${stats.running} 跑 · ${stats.done}/${stats.total}`
      : stats.failed ? `${stats.failed} 失败 · ${stats.total}`
        : stats.queued ? `${stats.queued} 排队 · ${stats.done}/${stats.total}`
          : `${stats.done}/${stats.total} 完成` : ''
    const directRounds = node.children.filter((child) => child.kind === 'round')
    const childTotal = directRounds.reduce((sum, round) => sum + (round.roundStats?.total ?? 0), 0)
    const childDone = directRounds.reduce((sum, round) => sum + (round.roundStats?.done ?? 0), 0)

    const statusText = node.suspended
      ? SUSPENDED_RUNNING_LABEL
      : node.kind === 'task' && node.status in TASK_STATUS_LABELS
        ? (node.subtitle.includes(PARKED_QUEUED_LABEL) ? PARKED_QUEUED_LABEL : TASK_STATUS_LABELS[node.status as Task['status']])
        : ''

    return (
      <div key={node.id} className="wb-topo-branch">
        <div
          role="button"
          tabIndex={0}
          className={`wb-topo-row${node.kind === 'round' ? ' is-round' : ''}${isActive ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}${node.status === 'failed' ? ' is-failed' : ''}`}
          data-node-id={node.id}
          onClick={(event) => {
            if (node.kind === 'round') { toggleExpand(node); return }
            if (event.shiftKey && canSplit) {
              event.preventDefault()
              onPinSplit(node)
              return
            }
            onFocusNode(node.id)
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (node.kind === 'round') toggleExpand(node)
              else onFocusNode(node.id)
            }
          }}
          aria-expanded={hasChildren ? isExpanded : undefined}
          title={node.kind === 'round' || !canSplit ? node.title : `${node.title}\n点击在主舞台打开 · Shift+点击在右侧分屏对照`}
        >
          <button
            type="button"
            className={`wb-topo-caret${hasChildren ? '' : ' is-leaf'}`}
            tabIndex={hasChildren ? 0 : -1}
            aria-label={isExpanded ? '折叠子节点' : '展开子节点'}
            onClick={onCaretClick}
          >
            {isExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          </button>
          {node.kind !== 'round' && <span className={`wb-topo-icon status-${node.suspended ? 'suspended' : nodeStatusDot(node.status)}`}>{icon}</span>}
          <span className="wb-topo-main">
            <span className="wb-topo-title">{node.workerIndex != null && <span className="wb-topo-worker">#{node.workerIndex}</span>}{node.title}</span>
            {node.kind === 'round' && stats ? (
              <span className="wb-topo-progress"><span style={{ width: `${stats.done / Math.max(1, stats.total) * 100}%` }} /></span>
            ) : (
              <span className="wb-topo-sub">{node.subtitle}{statusText && !node.subtitle.includes(statusText) ? ` · ${statusText}` : ''}{childTotal ? ` · ${childDone}/${childTotal} 完成` : ''}</span>
            )}
          </span>
          {stats && <span className={`wb-topo-round-stats status-${nodeStatusDot(node.status)}`}>{roundLabel}</span>}
          {canSplit && (
            <button
              type="button"
              className="wb-topo-split-btn"
              title="在右侧分屏对照打开"
              onClick={(event) => {
                event.stopPropagation()
                onPinSplit(node)
              }}
            >
              <PanelRight size={11} aria-hidden="true" />
              <span>{isPinned ? '分屏中' : '分屏'}</span>
            </button>
          )}
        </div>
        {hasChildren && isExpanded && (
          <div className="wb-topo-children">
            {node.children.map(renderNode)}
          </div>
        )}
      </div>
    )
  }

  const descendantStats = useMemo(() => countDescendantStats(tree), [tree])
  const parkedChildrenCount = nodes.filter((n) => n.id !== tree.id && n.kind === 'task' && n.subtitle.includes('等你启动')).length
  const queuedNormalCount = Math.max(0, descendantStats.queued - parkedChildrenCount)
  const workerSummaryTitle = [
    descendantStats.running > 0 ? `${descendantStats.running} 执行中` : '',
    queuedNormalCount > 0 ? `${queuedNormalCount} 排队` : '',
    parkedChildrenCount > 0 ? `${parkedChildrenCount} 等待启动` : ''
  ].filter(Boolean).join(' · ')

  const isSingleNode = descendantStats.total === 0 && !hasLineage && !goal

  return (
    <aside
      className={`wb-mission-tree${collapsed ? ' is-collapsed' : ''}${resizing ? ' is-resizing' : ''}`}
      style={collapsed ? undefined : { width }}
      aria-label="任务执行导航树"
      aria-hidden={collapsed || undefined}
    >
      <div className="wb-tree-head">
        <span className="wb-tree-head-title">
          <Waypoints size={13} aria-hidden="true" />
          <span>{isSingleNode ? '任务概览' : '执行拓扑'}</span>
        </span>
        {collapsible.length > 0 && (
          <button type="button" className="wb-tree-action" onClick={toggleAll}
            title={canCollapseSettled ? '折叠已完成' : '全部展开'} aria-label={canCollapseSettled ? '折叠已完成' : '全部展开'}>
            {canCollapseSettled ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
          </button>
        )}
        {descendantStats.total > 0 ? (
          <span className="wb-topo-stats" title={workerSummaryTitle || `${descendantStats.total} 节点`}>
            {descendantStats.running > 0 ? `${descendantStats.running} 跑 / ` : ''}
            {descendantStats.total} 子节点
          </span>
        ) : (
          <span className="wb-topo-stats">单节点</span>
        )}
      </div>

      <div className="wb-tree-scroll">
        {hasLineage && (
          <div className="wb-lineage-wrap">
            <button
              type="button"
              className="wb-lineage-toggle"
              aria-expanded={lineageOpen}
              onClick={() => setLineageOpen((prev) => !prev)}
            >
              <Waypoints size={13} aria-hidden="true" />
              <span>谱系</span>
              <span className="wb-lineage-pill">{lineageSummary}</span>
              <span className="wb-lineage-caret" aria-hidden="true">
                {lineageOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
            </button>
            {lineageOpen && (
              <div className="wb-lineage-box">
                {relays.length > 1 && (
                  <>
                    <div className="wb-relay-meta-line">
                      第 {relayMetrics.stage} 阶段
                      {relayMetrics.sessionIndex != null ? ` · 会话 ${relayMetrics.sessionIndex}` : ''}
                      {relayMetrics.handoffCount != null ? ` · 已接力 ${relayMetrics.handoffCount} 次` : ''}
                    </div>
                    <div className="wb-relay-rail" aria-label="阶段接力">
                      {relays.map((entry) => {
                        const edgeText = entry.edgeKind === 'transfer'
                          ? '转接'
                          : entry.edgeKind === 'context'
                            ? '同阶段续做'
                            : ''
                        const metaParts = [
                          entry.sessionIndex != null ? `会话 ${entry.sessionIndex}` : '',
                          edgeText,
                          entry.task.backend,
                          isParkedQueued(entry.task) ? PARKED_QUEUED_LABEL : ''
                        ].filter(Boolean)
                        const stepTitle = `第 ${entry.stage} 阶段${entry.sessionIndex != null ? ` · 会话 ${entry.sessionIndex}` : ''}${edgeText ? `（${edgeText}）` : ''}：${entry.task.title}${isParkedQueued(entry.task) ? `（${PARKED_QUEUED_LABEL}）` : ''}${entry.task.transfer ? ` · 转接自 ${entry.task.transfer.fromAgentName || entry.task.transfer.fromBackend} → ${entry.task.transfer.toAgentName || entry.task.transfer.toBackend}` : ''}`
                        return (
                          <button
                            key={entry.task.id}
                            type="button"
                            className={`wb-relay-step${entry.task.id === rootTask.id ? ' is-current' : ''}`}
                            title={stepTitle}
                            onClick={() => onSelectTask(entry.task.id)}
                          >
                            <span className="wb-relay-num">{entry.stage}</span>
                            <span className="wb-relay-label">{relayLabel(entry)}</span>
                            <span className="wb-relay-backend">{metaParts.join(' · ')}</span>
                          </button>
                        )
                      })}
                    </div>
                  </>
                )}
                {forkParent && (
                  <button type="button" className="wb-fork-chip" onClick={() => onSelectTask(forkParent.id)} title={`返回源任务：${forkParent.title}`}>
                    <GitFork size={12} aria-hidden="true" />
                    <span>Fork 自：{forkParent.title}</span>
                  </button>
                )}
                {forkedChildren.map((child) => (
                  <button type="button" className="wb-fork-chip" key={child.id} onClick={() => onSelectTask(child.id)} title={`打开派生分支：${child.title}`}>
                    <GitFork size={12} aria-hidden="true" />
                    <span>派生 <ArrowRight size={11} aria-hidden="true" /> {child.title}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="wb-topo-section">
          <div className="wb-topo-list">
            {renderNode(tree)}
          </div>
        </div>

        {isSingleNode && (
          <>
            <div className="wb-single-summary">
              <div className="wb-single-summary-row">
                <span>执行后端</span>
                <strong className="mono">{rootTask.backend}</strong>
              </div>
              {rootTask.thinking && (
                <div className="wb-single-summary-row">
                  <span>思考强度</span>
                  <strong>{rootTask.thinking}</strong>
                </div>
              )}
              {typeof turnCount === 'number' && (
                <div className="wb-single-summary-row">
                  <span>对话回合</span>
                  <strong className="mono">{turnCount} 轮</strong>
                </div>
              )}
              {elapsedText && (
                <div className="wb-single-summary-row">
                  <span>运行时长</span>
                  <strong className="mono">{elapsedText}</strong>
                </div>
              )}
              {tokenText && (
                <div className="wb-single-summary-row">
                  <span>累计用量</span>
                  <strong className="mono">{tokenText}</strong>
                </div>
              )}
              {diffCount > 0 && onOpenFiles && (
                <button type="button" className="wb-single-summary-btn" onClick={onOpenFiles}>
                  <FileCode2 size={12} aria-hidden="true" />
                  <span>工作区改动 {diffCount} 个文件</span>
                  <span>查看 <ArrowRight size={11} aria-hidden="true" /></span>
                </button>
              )}
            </div>

            <div className="wb-single-starters">
              <div className="wb-single-starters-label">协作扩展</div>
              {onOpenGoalCreate && !rootTask.parentTaskId && (
                <button type="button" className="wb-single-starter-btn" onClick={onOpenGoalCreate}>
                  <Target size={13} aria-hidden="true" />
                  <span>开启目标模式</span>
                  <span className="mono">/goal</span>
                </button>
              )}
              {onOpenMeeting && (
                <button type="button" className="wb-single-starter-btn" onClick={onOpenMeeting}>
                  <MessagesSquare size={13} aria-hidden="true" />
                  <span>召集团队会议</span>
                  <span className="mono">/meeting</span>
                </button>
              )}
              {onOpenFork && (
                <button type="button" className="wb-single-starter-btn" onClick={onOpenFork}>
                  <GitFork size={13} aria-hidden="true" />
                  <span>横向派生新 Issue</span>
                  <span className="mono">Fork</span>
                </button>
              )}
              <p className="wb-single-note">派单、脑内会议或会议触发后将在此自动展开拓扑树。</p>
            </div>
          </>
        )}
      </div>

      {goal ? (
        <div
          role="button"
          tabIndex={0}
          className={`wb-goal-dock${focusedNodeId === 'goal' ? ' is-active' : ''}`}
          onClick={() => onFocusNode('goal')}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onFocusNode('goal')
            }
          }}
          title="在主舞台打开目标模式进度与 Checkpoint"
        >
          <div className="wb-goal-dock-top">
            <Target size={13} aria-hidden="true" />
            <span>目标模式</span>
            <span className="wb-goal-dock-count">{goal.runCount}/{goal.maxRuns} 轮</span>
          </div>
          <div className="wb-goal-dock-bar">
            <span style={{ width: `${Math.min(100, Math.round((goal.runCount / Math.max(1, goal.maxRuns)) * 100))}%` }} />
          </div>
          <div className="wb-goal-dock-meta">
            <span>{GOAL_STATUS_LABELS[goal.status]}</span>
            <span>{goal.currentRunId ? '推进中' : <>查看详情 <ArrowRight size={11} aria-hidden="true" /></>}</span>
          </div>
        </div>
      ) : (!isSingleNode && (onOpenGoalCreate || onOpenMeeting)) ? (
        <div className="wb-tree-footer-actions">
          {onOpenGoalCreate && !rootTask.parentTaskId && (
            <button type="button" className="wb-tree-footer-btn" onClick={onOpenGoalCreate} title="开启目标模式 (/goal)">
              <Target size={12} aria-hidden="true" />
              <span>目标</span>
            </button>
          )}
          {onOpenMeeting && (
            <button type="button" className="wb-tree-footer-btn" onClick={onOpenMeeting} title="召集团队会议 (/meeting)">
              <MessagesSquare size={12} aria-hidden="true" />
              <span>会议</span>
            </button>
          )}
        </div>
      ) : null}
      {!collapsed && <div className="wb-tree-splitter" role="separator" tabIndex={0}
        aria-orientation="vertical" aria-label="拖动调整执行拓扑宽度"
        aria-valuemin={MIN_WIDTH} aria-valuemax={maxTreeWidth(drawerVisibleWidth)} aria-valuenow={width}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: width, nextWidth: width, frame: null }
          setResizing(true)
        }}
        onPointerMove={(event) => {
          const current = drag.current
          if (!current || current.pointerId !== event.pointerId) return
          current.nextWidth = clampTreeWidth(current.startWidth + event.clientX - current.startX, drawerVisibleWidthRef.current)
          if (current.frame === null) current.frame = requestAnimationFrame(() => {
            current.frame = null
            setWidth(current.nextWidth)
          })
        }}
        onPointerUp={(event) => {
          const current = drag.current
          if (!current || current.pointerId !== event.pointerId) return
          if (current.frame !== null) cancelAnimationFrame(current.frame)
          setWidth(current.nextWidth); saveTreeWidth(current.nextWidth)
          drag.current = null; setResizing(false)
        }}
        onLostPointerCapture={() => {
          const current = drag.current
          if (!current) return
          if (current.frame !== null) cancelAnimationFrame(current.frame)
          setWidth(current.nextWidth); saveTreeWidth(current.nextWidth)
          drag.current = null; setResizing(false)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const next = clampTreeWidth(width + (event.key === 'ArrowLeft' ? -10 : 10), drawerVisibleWidthRef.current)
          setWidth(next); saveTreeWidth(next)
        }}
        onDoubleClick={() => { const next = clampTreeWidth(DEFAULT_WIDTH, drawerVisibleWidthRef.current); setWidth(next); saveTreeWidth(next) }}
      />}
    </aside>
  )
})

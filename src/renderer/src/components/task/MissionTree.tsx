import { useState } from 'react'
import { BrainCircuit, ChevronDown, ChevronRight, GitFork, MessagesSquare, PanelRight, Target, Waypoints, Zap } from 'lucide-react'
import type { Goal, Task } from '../../../../shared/types'
import { GOAL_STATUS_LABELS, isParkedQueued, PARKED_QUEUED_LABEL, TASK_STATUS_LABELS } from '../../labels'
import { countDescendantStats, type MissionTreeNode, type RelayChainEntry } from './missionTreeModel'

export interface MissionTreeProps {
  rootTask: Task
  tree: MissionTreeNode
  focusedNodeId: string
  pinnedSplitId?: string | null
  collapsed: boolean
  relays: RelayChainEntry[]
  forkParent?: Task | null
  forkedChildren: Task[]
  goal: Goal | null
  onSelectTask: (taskId: string) => void
  onFocusNode: (nodeId: string) => void
  onPinSplit: (node: MissionTreeNode) => void
  onOpenGoalCreate?: () => void
}

function nodeStatusDot(status: string): string {
  if (status === 'running') return 'running'
  if (status === 'done') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'queued'
}

export function MissionTree({
  rootTask,
  tree,
  focusedNodeId,
  pinnedSplitId,
  collapsed,
  relays,
  forkParent,
  forkedChildren,
  goal,
  onSelectTask,
  onFocusNode,
  onPinSplit,
  onOpenGoalCreate
}: MissionTreeProps) {
  // 谱系默认折叠，避免窄左树常态占用过多纵向空间
  const [lineageOpen, setLineageOpen] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set([tree.id]))

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const hasLineage = relays.length > 1 || !!forkParent || forkedChildren.length > 0
  const activeRelayIndex = Math.max(0, relays.findIndex((entry) => entry.task.id === rootTask.id))
  const forkCount = (forkParent ? 1 : 0) + forkedChildren.length
  const lineageSummary = [
    relays.length > 1 ? `接力 ${activeRelayIndex + 1}/${relays.length}` : '',
    forkCount > 0 ? `分叉 ${forkCount}` : ''
  ].filter(Boolean).join(' · ')

  const renderNode = (node: MissionTreeNode): React.ReactNode => {
    const hasChildren = node.children.length > 0
    // 根与一级派单默认展开（用户可手动收起）
    const isExpanded = expanded.has(node.id) || (node.depth === 0 && !expanded.has(`closed:${node.id}`))
    const isActive = focusedNodeId === node.id
    const isPinned = pinnedSplitId === node.id || (node.taskId != null && pinnedSplitId === `task:${node.taskId}`) || (node.councilId != null && pinnedSplitId === `council:${node.councilId}`)
    const canSplit = node.kind === 'task' || node.kind === 'council_member' || node.kind === 'council'

    const onCaretClick = (event: React.MouseEvent) => {
      event.stopPropagation()
      if (node.depth === 0) {
        setExpanded((prev) => {
          const next = new Set(prev)
          if (isExpanded) {
            next.delete(node.id)
            next.add(`closed:${node.id}`)
          } else {
            next.delete(`closed:${node.id}`)
            next.add(node.id)
          }
          return next
        })
      } else {
        toggleExpand(node.id)
      }
    }

    const icon = node.kind === 'council'
      ? <BrainCircuit size={13} aria-hidden="true" />
      : node.kind === 'meeting'
        ? <MessagesSquare size={13} aria-hidden="true" />
        : node.depth > 0
          ? <Zap size={12} aria-hidden="true" />
          : <span className={`dot dot-${nodeStatusDot(node.status)}`} aria-hidden="true" />

    const statusText = node.kind === 'task' && node.status in TASK_STATUS_LABELS
      ? (node.subtitle.includes(PARKED_QUEUED_LABEL) ? PARKED_QUEUED_LABEL : TASK_STATUS_LABELS[node.status as Task['status']])
      : ''

    const descendantStats = countDescendantStats(tree)
  const parkedChildrenCount = tree.children.filter((n) => n.kind === 'task' && n.subtitle.includes('等你启动')).length
  const queuedNormalCount = Math.max(0, descendantStats.queued - parkedChildrenCount)
  const workerSummaryTitle = [
    descendantStats.running > 0 ? `${descendantStats.running} 执行中` : '',
    queuedNormalCount > 0 ? `${queuedNormalCount} 排队` : '',
    parkedChildrenCount > 0 ? `${parkedChildrenCount} 等待启动` : ''
  ].filter(Boolean).join(' · ')

  return (
      <div key={node.id} className="wb-topo-branch">
        <div
          role="button"
          tabIndex={0}
          className={`wb-topo-row${isActive ? ' is-active' : ''}${isPinned ? ' is-pinned' : ''}${node.status === 'failed' ? ' is-failed' : ''}`}
          data-node-id={node.id}
          onClick={(event) => {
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
              onFocusNode(node.id)
            }
          }}
          title={`${node.title}\n点击在主舞台打开 · Shift+点击在右侧分屏对照`}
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
          <span className={`wb-topo-icon status-${nodeStatusDot(node.status)}`}>{icon}</span>
          <span className="wb-topo-main">
            <span className="wb-topo-title">{node.title}</span>
            <span className="wb-topo-sub">
              {node.subtitle}{statusText && !node.subtitle.includes(statusText) ? ` · ${statusText}` : ''}
            </span>
          </span>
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

  const descendantStats = countDescendantStats(tree)
  const parkedChildrenCount = tree.children.filter((n) => n.kind === 'task' && n.subtitle.includes('等你启动')).length
  const queuedNormalCount = Math.max(0, descendantStats.queued - parkedChildrenCount)
  const workerSummaryTitle = [
    descendantStats.running > 0 ? `${descendantStats.running} 执行中` : '',
    queuedNormalCount > 0 ? `${queuedNormalCount} 排队` : '',
    parkedChildrenCount > 0 ? `${parkedChildrenCount} 等待启动` : ''
  ].filter(Boolean).join(' · ')

  return (
    <aside className={`wb-mission-tree${collapsed ? ' is-collapsed' : ''}`} aria-label="任务执行导航树">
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
                  <div className="wb-relay-rail" aria-label="阶段接力">
                    {relays.map((entry, idx) => (
                      <button
                        key={entry.task.id}
                        type="button"
                        className={`wb-relay-step${entry.task.id === rootTask.id ? ' is-active' : ''}`}
                        title={`第 ${entry.stage} 棒：${entry.task.title}${isParkedQueued(entry.task) ? `（${PARKED_QUEUED_LABEL}）` : ''}`}
                        onClick={() => onSelectTask(entry.task.id)}
                      >
                        <span className="wb-relay-num">{entry.stage}</span>
                        <span className="wb-relay-label">{entry.task.title}</span>
                      </button>
                    ))}
                  </div>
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
                    <span>派生 → {child.title}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="wb-topo-section">
          <div className="wb-tree-section-head">
            <span>执行拓扑</span>
            {descendantStats.total > 0 && (
              <span className="wb-topo-stats" title={workerSummaryTitle || `${descendantStats.total} 节点`}>
                {descendantStats.running > 0 ? `${descendantStats.running} 跑/` : ''}
                {descendantStats.total} 子单
              </span>
            )}
          </div>
          <div className="wb-topo-list">
            {renderNode(tree)}
          </div>
        </div>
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
            <i style={{ width: `${Math.min(100, Math.round((goal.runCount / Math.max(1, goal.maxRuns)) * 100))}%` }} />
          </div>
          <div className="wb-goal-dock-meta">
            <span>{GOAL_STATUS_LABELS[goal.status]}</span>
            <span>{goal.currentRunId ? '推进中' : '查看详情 →'}</span>
          </div>
        </div>
      ) : onOpenGoalCreate && !rootTask.parentTaskId ? (
        <button type="button" className="wb-goal-start-hint" onClick={onOpenGoalCreate}>
          <Target size={13} aria-hidden="true" />
          <span>开启目标模式（/goal）</span>
        </button>
      ) : null}
    </aside>
  )
}

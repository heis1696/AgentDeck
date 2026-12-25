import { useMemo, useState, type DragEvent } from 'react'
import {
  FolderPlus, Star,
  ChevronsDownUp,
  ChevronsUpDown,
  Layers,
  LayoutGrid,
  SlidersHorizontal
} from 'lucide-react'

export interface AgentGroupItem {
  id: string
  name: string
  color: string
  description?: string
  order: number
  createdAt: number
}

export type AgentGroupFilterValue = 'all' | 'ungrouped' | string
export type AgentViewMode = 'grouped' | 'flat'

export const AGENT_DRAG_MIME = 'application/x-agentdeck-agent-id'

export interface AgentGroupFilterBarProps {
  groups: AgentGroupItem[]
  favoriteOnly: boolean
  onFavoriteOnlyChange: (value: boolean) => void
  sort: 'manual' | 'name'
  onSortChange: (value: 'manual' | 'name') => void
  onCreateGroup: () => void
  selectedGroup: AgentGroupFilterValue
  onSelectGroup: (next: AgentGroupFilterValue) => void
  totalExecutionCount: number
  countsByGroupId: Record<string, number>
  ungroupedCount: number
  viewMode: AgentViewMode
  onViewModeChange: (mode: AgentViewMode) => void
  allCollapsed: boolean
  onToggleCollapseAll: () => void
  canManage: boolean
  canDropAgents: boolean
  isDraggingAgent?: boolean
  activeDropGroupId?: string | null
  onOpenManager: () => void
  onDropAgentToGroup: (agentId: string, targetGroupId: string | undefined) => void
}

export const UNGROUPED_DROP_KEY = '__ungrouped__'

export function AgentGroupFilterBar({
  groups,
  favoriteOnly, onFavoriteOnlyChange, sort, onSortChange, onCreateGroup,
  selectedGroup,
  onSelectGroup,
  totalExecutionCount,
  countsByGroupId,
  ungroupedCount,
  viewMode,
  onViewModeChange,
  allCollapsed,
  onToggleCollapseAll,
  canManage,
  canDropAgents,
  isDraggingAgent = false,
  activeDropGroupId = null,
  onOpenManager,
  onDropAgentToGroup
}: AgentGroupFilterBarProps) {
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)

  const sortedGroups = useMemo(
    () => [...groups].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt),
    [groups]
  )


  const makeDropHandlers = (key: string, targetGroupId: string | undefined) => {
    if (!canDropAgents) return {}
    return {
      onDragEnter: (e: DragEvent<HTMLButtonElement>) => {
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        setDropTargetKey(key)
      },
      onDragOver: (e: DragEvent<HTMLButtonElement>) => {
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
        if (dropTargetKey !== key) setDropTargetKey(key)
      },
      onDragLeave: (e: DragEvent<HTMLButtonElement>) => {
        const related = e.relatedTarget as Node | null
        if (related && e.currentTarget.contains(related)) return
        setDropTargetKey((prev) => (prev === key ? null : prev))
      },
      onDrop: (e: DragEvent<HTMLButtonElement>) => {
        e.preventDefault()
        setDropTargetKey(null)
        const agentId =
          e.dataTransfer?.getData(AGENT_DRAG_MIME) || e.dataTransfer?.getData('text/plain')
        if (agentId) onDropAgentToGroup(agentId, targetGroupId)
      }
    }
  }

  const ungroupedActive = selectedGroup === 'ungrouped'
  const ungroupedDropping =
    canDropAgents && (dropTargetKey === UNGROUPED_DROP_KEY || activeDropGroupId === UNGROUPED_DROP_KEY)

  return (
    <div
      className={`tm-group-bar ${isDraggingAgent ? 'is-drag-active' : ''}`}
      role="region"
      aria-label="Agent 自定义分组筛选与视图工具栏"
    >
      <div className="tm-group-chips" role="group" aria-label="按自定义分组筛选">
        <span className="tm-group-bar-label">
          {isDraggingAgent ? '拖到目标分组' : '分组'}
        </span>
        <button
          type="button"
          className={`tm-group-chip ${selectedGroup === 'all' ? 'is-active' : ''}`}
          aria-pressed={selectedGroup === 'all'}
          onClick={() => onSelectGroup('all')}
        >
          <span>全部分组</span>
          <span className="tm-group-chip-count">{totalExecutionCount}</span>
        </button>

        {sortedGroups.map((g) => {
          const active = selectedGroup === g.id
          const isDropTarget = canDropAgents && (dropTargetKey === g.id || activeDropGroupId === g.id)
          return (
            <button
              key={g.id}
              type="button"
              data-drop-group-id={g.id}
              className={`tm-group-chip ${active ? 'is-active' : ''} ${isDropTarget ? 'is-drop-target' : ''}`}
              title={g.description || g.name}
              aria-pressed={active}
              onClick={() => onSelectGroup(active ? 'all' : g.id)}
              {...makeDropHandlers(g.id, g.id)}
            >
              <span className="tm-group-dot" style={{ background: g.color }} aria-hidden="true" />
              <span>{g.name}</span>
              <span className="tm-group-chip-count">{countsByGroupId[g.id] ?? 0}</span>
            </button>
          )
        })}

        <button
          type="button"
          data-drop-group-id={UNGROUPED_DROP_KEY}
          className={`tm-group-chip ${ungroupedActive ? 'is-active' : ''} ${ungroupedDropping ? 'is-drop-target' : ''}`}
          title="查看未归类到自定义分组的 Agent（可拖入卡片以移出分组）"
          aria-pressed={ungroupedActive}
          onClick={() => onSelectGroup(ungroupedActive ? 'all' : 'ungrouped')}
          {...makeDropHandlers(UNGROUPED_DROP_KEY, undefined)}
        >
          <span className="tm-group-dot is-ungrouped" aria-hidden="true" />
          <span>未分组</span>
          <span className="tm-group-chip-count">{ungroupedCount}</span>
        </button>
      </div>

      <div className="tm-group-bar-actions">
        <button type="button" className={`tm-group-chip ${favoriteOnly ? 'is-active' : ''}`} aria-pressed={favoriteOnly} onClick={() => onFavoriteOnlyChange(!favoriteOnly)}><Star size={12} fill={favoriteOnly ? 'currentColor' : 'none'} /> 爱用</button>
        <select aria-label="Agent 排序" value={sort} onChange={e => onSortChange(e.target.value as 'manual' | 'name')}><option value="manual">手动排序</option><option value="name">按名称</option></select>
        <button type="button" className="btn sm" disabled={!canManage} onClick={onCreateGroup}><FolderPlus size={12} /> 创建分组</button>
        <div className="tm-view-toggle" role="group" aria-label="Agent 列表视图模式">
          <button
            type="button"
            className={`tm-view-btn ${viewMode === 'grouped' ? 'is-active' : ''}`}
            aria-pressed={viewMode === 'grouped'}
            onClick={() => onViewModeChange('grouped')}
          >
            <Layers size={12} aria-hidden="true" />
            分组
          </button>
          <button
            type="button"
            className={`tm-view-btn ${viewMode === 'flat' ? 'is-active' : ''}`}
            aria-pressed={viewMode === 'flat'}
            onClick={() => onViewModeChange('flat')}
          >
            <LayoutGrid size={12} aria-hidden="true" />
            平铺
          </button>
        </div>

        {viewMode === 'grouped' && selectedGroup === 'all' && (
          <button
            type="button"
            className="btn sm"
            onClick={onToggleCollapseAll}
          >
            {allCollapsed ? (
              <>
                <ChevronsUpDown size={12} aria-hidden="true" />
                全部展开
              </>
            ) : (
              <>
                <ChevronsDownUp size={12} aria-hidden="true" />
                全部折叠
              </>
            )}
          </button>
        )}

        <button
          type="button"
          className="btn sm"
          disabled={!canManage}
          onClick={onOpenManager}
        >
          <SlidersHorizontal size={12} aria-hidden="true" />
          管理分组
        </button>
      </div>
    </div>
  )
}

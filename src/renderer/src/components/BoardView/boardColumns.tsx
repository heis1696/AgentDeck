// 看板列区：七列布局、非法落点提示、加载态、列内空态与「放置到」反馈，卡片经 renderCard 渲染函数平铺。
import type { Dispatch, MutableRefObject, ReactNode, SetStateAction } from 'react'
import type { IssueStatus } from '../../../../shared/types'
import { LoaderCircle, X } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { EmptyState } from '../../ui/EmptyState'
import { SIDE_COLUMNS } from './boardCardMeta'
import type { CardColorMode } from '../board/boardFilters'
import type { FlatBoardCard } from './boardTree'

/** 列区容器（.board.issue-board）：data-card-color 挂在容器上，列的展开/折叠状态由 columnGroups 决定。 */
export function BoardColumns({ cardColor, visibleColumns, expandedSideCols, toggleSideColumn, illegalDropFor, dropTarget, setDropTarget, lastHoverRef, move, loading, issuesCount, renderCard, columnEmptyTitle, draggingTask }: {
  cardColor: CardColorMode
  visibleColumns: { column: { key: IssueStatus; label: string; icon: LucideIcon }; colCards: FlatBoardCard[]; isEmptySide: boolean }[]
  expandedSideCols: Set<IssueStatus>
  toggleSideColumn: (col: IssueStatus) => void
  illegalDropFor: (column: IssueStatus) => boolean
  dropTarget: IssueStatus | null
  setDropTarget: Dispatch<SetStateAction<IssueStatus | null>>
  lastHoverRef: MutableRefObject<{ column: IssueStatus; illegal: boolean } | null>
  move: (taskId: string, next: IssueStatus) => void
  loading: boolean
  issuesCount: number
  renderCard: (entry: FlatBoardCard) => ReactNode
  columnEmptyTitle: string
  draggingTask: string | null
}) {
  return (
    <div className="board issue-board" data-card-color={cardColor}>
      {visibleColumns.map(({ column, colCards }) => {
        const items = colCards.filter((entry) => !entry.isOrphan)
        const orphans = colCards.filter((entry) => entry.isOrphan)
        const illegal = illegalDropFor(column.key)
        return (
          <section
            key={column.key}
            className={`board-col${dropTarget === column.key && !illegal ? ' is-drag-target' : ''}${illegal ? ' is-illegal-target' : ''}`}
            aria-label={column.label}
            data-col-status={column.key}
            onDragEnter={() => setDropTarget(column.key)}
            onDragOver={(event) => {
              lastHoverRef.current = { column: column.key, illegal }
              if (illegal) { event.dataTransfer.dropEffect = 'none'; return }
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onDragLeave={(event) => { if (event.currentTarget === event.target) setDropTarget(null) }}
            onDrop={(event) => {
              event.preventDefault()
              const id = event.dataTransfer.getData('text/task-id')
              if (id) void move(id, column.key)
              setDropTarget(null)
            }}
          >
            <div className="board-col-head">
              <span className={`dot board-col-dot board-col-dot-${column.key}`} />
              <column.icon size={14} aria-hidden="true" />
              <span className="board-col-title">{column.label}</span>
              <span className="board-col-count">{colCards.length}</span>
              {SIDE_COLUMNS.has(column.key) && expandedSideCols.has(column.key) && colCards.length === 0 && (
                <button type="button" className="board-col-hide" onClick={() => toggleSideColumn(column.key)} title="收起此空列">
                  <X size={11} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="board-col-body">
              {loading && !issuesCount ? (
                <div className="board-loading-state" aria-live="polite"><LoaderCircle size={17} className="spin" /><span>正在加载</span></div>
              ) : (
                <>
                  {items.map(renderCard)}
                  {orphans.length > 0 && (
                    <section className="board-orphans">
                      <h3 className="board-orphans-head">（无领队）<span>{orphans.length}</span></h3>
                      {orphans.map(renderCard)}
                    </section>
                  )}
                  {!items.length && !orphans.length && <EmptyState compact title={columnEmptyTitle} />}
                </>
              )}
            </div>
            {draggingTask && dropTarget === column.key && <div className="board-drop-hint"><span>放置到</span><strong>{column.label}</strong></div>}
          </section>
        )
      })}
    </div>
  )
}

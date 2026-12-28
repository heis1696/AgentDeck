// 看板工具栏第 1 行：卡片计数、时间范围分段器、搜索框、纯单日日期导航、已折叠空列药丸与新建入口。
import { ChevronLeft, ChevronRight, Plus, Search, X } from 'lucide-react'
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type { IssueStatus } from '../../../../shared/types'
import { formatBoardDay, shiftBoardDay } from './boardDay'
import type { TimeScope } from './boardFiltersStorage'
import type { FlatBoardCard } from './boardTree'

/** 工具栏第 1 行；时间范围的唯一入口在分段器，右侧日期导航只列具体日期。 */
export function BoardToolbar({ loading, visibleCount, dayTotal, timeScope, goTimeScope, query, setQuery, dayNavPlaceholder, dayNavValue, selectableDays, dayCounts, todayFloor, selectedDay, setSelectedDay, setTimeScope, collapsedSideCols, illegalDropFor, dropTarget, setDropTarget, lastHoverRef, move, toggleSideColumn, onCreate }: {
  loading: boolean
  visibleCount: number
  dayTotal: number
  timeScope: TimeScope
  goTimeScope: (next: Exclude<TimeScope, 'day'>) => void
  query: string
  setQuery: Dispatch<SetStateAction<string>>
  dayNavPlaceholder: boolean
  dayNavValue: string
  selectableDays: number[]
  dayCounts: Map<number, number>
  todayFloor: number
  selectedDay: number | null
  setSelectedDay: Dispatch<SetStateAction<number | null>>
  setTimeScope: Dispatch<SetStateAction<TimeScope>>
  collapsedSideCols: { column: { key: IssueStatus; label: string; icon: unknown }; colCards: FlatBoardCard[]; isEmptySide: boolean }[]
  illegalDropFor: (column: IssueStatus) => boolean
  dropTarget: IssueStatus | null
  setDropTarget: Dispatch<SetStateAction<IssueStatus | null>>
  lastHoverRef: MutableRefObject<{ column: IssueStatus; illegal: boolean } | null>
  move: (taskId: string, next: IssueStatus) => void
  toggleSideColumn: (col: IssueStatus) => void
  onCreate?: () => void
}) {
  return (
    <div className="board-toolbar-row1">
      <div className="board-toolbar-count" aria-live="polite">
        <span>{loading ? '同步中…' : visibleCount === dayTotal ? `${dayTotal} 卡片` : `${visibleCount} / ${dayTotal} 卡片`}</span>
      </div>

      {/* 时间范围的唯一入口：切换入口只此一处，右侧日期导航不再重复列出范围 */}
      <div className="issues-scopes" role="tablist" aria-label="看板时间范围">
        {([
          ['active', '活跃', '所有未完成 + 今日已完成'],
          ['today', '今天', '今天有更新的 Issue'],
          ['7d', '近 7 天', '最近 7 天有更新的 Issue'],
          ['all', '全部', '全部保留窗口内的 Issue（30 天内及受保护项）']
        ] as const).map(([key, label, hint]) => (
          <button
            key={key}
            type="button"
            className={timeScope === key ? 'active' : ''}
            role="tab"
            aria-selected={timeScope === key}
            data-scope={key}
            title={hint}
            onClick={() => goTimeScope(key)}
          >
            {label}
          </button>
        ))}
      </div>

      <label className="issues-search">
        <Search size={14} />
        <input aria-label="搜索 Issue" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索 Issue 或子单…" />
        {query.length > 0 && (
          <button type="button" className="board-search-clear" aria-label="清空搜索" title="清空搜索" onClick={() => setQuery('')}>
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </label>

      <div className="board-row1-right">
        {/* 纯单日导航：只列具体日期，绝不重复范围；任意日期翻动后下拉里永远有匹配项 */}
        <div className={`board-day-nav${timeScope === 'day' ? ' is-active' : ''}`} role="group" aria-label="按指定日期查看">
          <button
            type="button"
            className="board-day-nav-btn"
            aria-label="前一天"
            title="前一天"
            onClick={() => {
              const base = timeScope === 'day' && selectedDay != null ? selectedDay : todayFloor
              setSelectedDay(shiftBoardDay(base, -1, todayFloor))
              setTimeScope('day')
            }}
          >
            <ChevronLeft size={14} />
          </button>
          <select
            className={`board-day-nav-select${dayNavPlaceholder ? ' is-placeholder' : ''}`}
            aria-label="按最后更新时间跳转日期"
            value={dayNavValue}
            onChange={(event) => {
              const floor = Number(event.target.value)
              if (!Number.isFinite(floor)) return
              setSelectedDay(floor)
              // 选中今天不额外造一个「单日态」：直接归位今天，绝不出现两个「今天」
              setTimeScope(floor === todayFloor ? 'today' : 'day')
            }}
          >
            {dayNavPlaceholder && <option value="" disabled>按日查看…</option>}
            {selectableDays.map((floor) => (
              <option key={floor} value={String(floor)}>{`${formatBoardDay(floor, todayFloor)} · ${dayCounts.get(floor) ?? 0}张`}</option>
            ))}
          </select>
          <button
            type="button"
            className="board-day-nav-btn"
            aria-label="后一天"
            title="后一天"
            disabled={!(timeScope === 'day' && selectedDay != null && selectedDay < todayFloor)}
            onClick={() => {
              if (!(timeScope === 'day' && selectedDay != null)) return
              const next = shiftBoardDay(selectedDay, 1, todayFloor)
              setSelectedDay(next)
              // 越过今天自动归位「今天」范围态，日期导航随之收起到占位
              setTimeScope(next >= todayFloor ? 'today' : 'day')
            }}
          >
            <ChevronRight size={14} />
          </button>
        </div>

        {collapsedSideCols.length > 0 && (
          <div className="board-side-pills" aria-label="已折叠空列">
            {collapsedSideCols.map(({ column }) => {
              const pillIllegal = illegalDropFor(column.key)
              return (
                <button
                  key={column.key}
                  type="button"
                  className={`board-side-pill${dropTarget === column.key && !pillIllegal ? ' is-drag-target' : ''}${pillIllegal ? ' is-illegal-target' : ''}`}
                  data-pill-status={column.key}
                  onClick={() => toggleSideColumn(column.key)}
                  title={`展开「${column.label}」空列（也可直接把卡片拖进来）`}
                  onDragEnter={() => setDropTarget(column.key)}
                  onDragOver={(event) => {
                    lastHoverRef.current = { column: column.key, illegal: pillIllegal }
                    if (pillIllegal) { event.dataTransfer.dropEffect = 'none'; return }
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
                  + {column.label}
                </button>
              )
            })}
          </div>
        )}

        {onCreate && (
          <button type="button" className="btn primary board-create-btn" onClick={onCreate}>
            <Plus size={13} aria-hidden="true" /> 新建任务
          </button>
        )}
      </div>
    </div>
  )
}

import { ChevronDown } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { extractProtocolAction, type TaskEvent, type TodoItem } from '../../../../shared/types'
import { TodoCard } from '../task/TodoCard'
import './todo-dock.css'

const POSITIONS = {
  inline: '仅对话内',
  top: '顶部常驻',
  bottom: '底部常驻',
  right: '右侧面板'
}
type Position = keyof typeof POSITIONS
type DockPlacement = Exclude<Position, 'inline'>
const POSITION_KEY = 'agentdeck:todo-dock-position'
// 560px 聊天区 + 335px 待办面板 + 两侧间距。
const MIN_SIDE_LANE_WIDTH = 920

function isPosition(value: string): value is Position {
  return Object.hasOwn(POSITIONS, value)
}

function readPosition(): Position {
  try {
    const value = window.localStorage.getItem(POSITION_KEY)
    if (value && isPosition(value)) return value
  } catch { /* 存储不可用时沿用默认位置 */ }
  return 'bottom'
}

function latestTodos(events: readonly TaskEvent[] | null): readonly TodoItem[] | null {
  if (!events) return null
  // useTaskEvents 合并后的事件按 seq 升序排列。空数组也是有效快照。
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.kind !== 'status') continue
    const action = extractProtocolAction(event)
    if (action?.kind === 'todo') return action.todos
  }
  return null
}

export function useTodoDock(events: readonly TaskEvent[] | null) {
  const todos = useMemo(() => latestTodos(events), [events])
  const [position, setPosition] = useState(readPosition)
  const [sideFits, setSideFits] = useState(false)
  const laneRef = useRef<HTMLDivElement>(null)
  const measureSide = position === 'right' && events !== null

  useLayoutEffect(() => {
    const lane = laneRef.current
    if (!measureSide || !lane) return
    setSideFits(lane.clientWidth >= MIN_SIDE_LANE_WIDTH)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      setSideFits(entry.contentRect.width >= MIN_SIDE_LANE_WIDTH)
    })
    observer.observe(lane)
    return () => observer.disconnect()
  }, [measureSide])

  return {
    laneRef,
    todos,
    position,
    placement: position === 'right' && !sideFits ? 'bottom' as const : position,
    setPosition: (next: Position) => {
      setPosition(next)
      try { window.localStorage.setItem(POSITION_KEY, next) } catch { /* 保留本次选择 */ }
    }
  }
}

export function TodoDockPositionSelect({ position, placement, onChange }: {
  position: Position
  placement: Position
  onChange: (position: Position) => void
}) {
  return (
    <select
      className="todo-dock-position"
      aria-label="待办位置"
      title={position !== placement ? '可用宽度不足，已暂放底部' : '待办位置'}
      value={position}
      onChange={(event) => {
        const value = event.currentTarget.value
        if (isPosition(value)) onChange(value)
      }}
    >
      {Object.entries(POSITIONS).map(([value, label]) => <option key={value} value={value}>待办 · {label}</option>)}
    </select>
  )
}

export function TodoDock({ todos, placement }: { todos: readonly TodoItem[]; placement: DockPlacement }) {
  const completed = todos.filter((item) => item.status === 'completed').length
  const complete = completed === todos.length
  const percent = Math.round(completed / todos.length * 100)
  const current = todos.find((item) => item.status === 'in_progress') ?? todos.find((item) => item.status === 'pending')
  const [expanded, setExpanded] = useState(placement === 'right' && !complete)
  const [previous, setPrevious] = useState({ placement, complete })
  if (previous.placement !== placement || previous.complete !== complete) {
    setPrevious({ placement, complete })
    if (previous.placement !== placement) setExpanded(placement === 'right' && !complete)
    else if (complete) setExpanded(false)
  }
  const cardId = useId()

  return (
    <aside className={`todo-dock is-${placement}`} aria-label="最新待办清单">
      <button className="todo-dock-mini" type="button" aria-expanded={expanded} aria-controls={cardId} onClick={() => setExpanded(!expanded)}>
        <strong>待办 {completed}/{todos.length}</strong>
        <progress max={todos.length} value={completed} aria-hidden="true" />
        <small aria-hidden="true">{percent}%</small>
        <span className="todo-dock-current" title={current?.content}>{current?.content ?? '全部完成'}</span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <div id={cardId} hidden={!expanded} className="todo-dock-card">
        {expanded && <TodoCard todos={todos} />}
      </div>
    </aside>
  )
}

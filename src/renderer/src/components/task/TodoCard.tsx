import { useId, useState } from 'react'
import type { TodoItem } from '../../../../shared/types'
import './todo-card.css'

/** 三态视觉符号（纯装饰，语义由 aria-label 承载） */
const TODO_GLYPHS: Record<TodoItem['status'], string> = {
  completed: '✓',
  in_progress: '◉',
  pending: '○'
}

const TODO_STATUS_LABELS: Record<TodoItem['status'], string> = {
  completed: '已完成',
  in_progress: '进行中',
  pending: '待处理'
}

/* —— 动态登山图（视觉基准：docs/preview/todo-timeline.html 的 article section）——
   基准折线自谷底通往峰顶旗帜；进度按弧长均布取途经点，已走实线、未走虚线，
   攀登者圆标停在最新进度点，全部完成时随峰顶一同转完成色。 */
const ROUTE_BASE: ReadonlyArray<readonly [number, number]> = [
  [22, 125],
  [55, 115],
  [109, 109],
  [155, 91],
  [198, 66],
  [226, 40]
]

const ROUTE_SEGMENTS = ROUTE_BASE.slice(1).map(([x, y], i) =>
  Math.hypot(x - ROUTE_BASE[i][0], y - ROUTE_BASE[i][1]))
const ROUTE_LENGTH = ROUTE_SEGMENTS.reduce((sum, len) => sum + len, 0)

/** 按弧长比例取路线上的一点（t ∈ [0,1]；坐标保留 1 位小数避免路径串膨胀） */
function routePointAt(t: number): [number, number] {
  let remain = ROUTE_LENGTH * Math.min(1, Math.max(0, t))
  for (let i = 0; i < ROUTE_SEGMENTS.length; i += 1) {
    if (remain <= ROUTE_SEGMENTS[i] || i === ROUTE_SEGMENTS.length - 1) {
      const [ax, ay] = ROUTE_BASE[i]
      const [bx, by] = ROUTE_BASE[i + 1]
      const ratio = ROUTE_SEGMENTS[i] > 0 ? remain / ROUTE_SEGMENTS[i] : 0
      return [
        Math.round((ax + (bx - ax) * ratio) * 10) / 10,
        Math.round((ay + (by - ay) * ratio) * 10) / 10
      ]
    }
    remain -= ROUTE_SEGMENTS[i]
  }
  const [x, y] = ROUTE_BASE[ROUTE_BASE.length - 1]
  return [x, y]
}

/** 途经点序列 → SVG path d 串 */
function routePath(points: ReadonlyArray<readonly [number, number]>): string {
  return points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ')
}

/** MCP todo 快照卡片：只读渲染单次快照（历史回看沿用同一份事件数据），不做 Markdown 解析。
    折叠交互仅作用于视图（整卡收起 / 收起已完成项），不改动快照数据；视觉基准见 todo-card.css 头注。 */
export function TodoCard({ todos }: { todos: readonly TodoItem[] }) {
  // useId 逐卡唯一：SVG 渐变与列表 id 不能跨卡复用，否则多卡同屏时 fill(url(#…)) 会串到别卡的渐变
  const uid = useId().replace(/:/g, '')
  const ridgeId = `${uid}ridge`
  const listId = `${uid}list`
  const [collapsed, setCollapsed] = useState(false)
  const [folded, setFolded] = useState(false)

  const total = todos.length
  const completed = todos.reduce((count, item) => (item.status === 'completed' ? count + 1 : count), 0)
  const allDone = total > 0 && completed === total
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0
  // 分段进度的「当前」段：首个进行中条目，若没有则退到首个未完成条目
  const firstActiveIndex = todos.findIndex((item) => item.status === 'in_progress')
  const firstOpenIndex = todos.findIndex((item) => item.status !== 'completed')

  // n 项任务 → n+1 个等弧长途经点；第 completed 个点即当前攀登位置
  const waypoints: Array<[number, number]> = []
  if (total > 0) for (let i = 0; i <= total; i += 1) waypoints.push(routePointAt(i / total))
  const climber = waypoints[completed] ?? [22, 125]
  const donePath = routePath(waypoints.slice(0, completed + 1))
  const restPath = routePath(waypoints.slice(completed))

  return (
    <div
      className={`todo-card${collapsed ? ' is-collapsed' : ''}`}
      role="group"
      aria-label={total > 0 ? `待办清单，已完成 ${completed}/${total}` : '待办清单，已清空'}
    >
      <div className="todo-card-head">
        <svg className="todo-card-land" viewBox="0 0 350 130" preserveAspectRatio="xMidYMax meet" aria-hidden="true">
          <defs>
            <linearGradient id={ridgeId} x2="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".4" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".03" />
            </linearGradient>
          </defs>
          <circle cx="235" cy="74" r="63" fill="currentColor" opacity=".045" />
          <circle cx="235" cy="74" r="50" fill="currentColor" opacity=".06" />
          <path d="M0 130 86 75 114 91 161 49 201 86 260 82 309 58 350 96V130" fill="currentColor" opacity=".08" />
          <path d="M15 130 103 85 149 101 226 39 272 86 290 78 350 120V130" fill={`url(#${ridgeId})`} />
          <path d="m226 39-11 35 21-9 14 10-4-15z" fill="currentColor" opacity=".35" />
          <path d="M15 130 103 85 149 101 226 39 272 86 290 78 350 120" stroke="currentColor" opacity=".45" />
          <path d="M226 40V14" stroke="currentColor" />
          <path d="M226 14q6-4 13 0t13 0v14q-6 4-13 0t-13 0" style={{ fill: 'var(--status-done)' }} />
          {total > 0 && (
            <g className="todo-card-route">
              <path d={restPath} stroke="currentColor" strokeWidth="2" strokeDasharray="3 5" strokeLinecap="round" strokeLinejoin="round" />
              <path d={donePath} style={{ stroke: 'var(--status-done)' }} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              {waypoints.slice(1, completed + 1).map(([x, y], index) => (
                <circle key={index} cx={x} cy={y} r="3.5" style={{ fill: 'var(--status-done)' }} />
              ))}
              <g transform={`translate(${climber[0]} ${climber[1]})`} style={{ color: allDone ? 'var(--status-done)' : 'var(--accent)' }}>
                <circle r="12" fill="currentColor" opacity=".2" />
                <circle r="5" style={{ fill: 'var(--bg-raised)' }} stroke="currentColor" strokeWidth="3" />
              </g>
            </g>
          )}
        </svg>
        <div className="todo-card-head-row">
          <span className="todo-card-title">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 6 2 2 4-5M12 6h9M3 13l2 2 4-5M12 13h9M4 20h3m5 0h9" /></svg>
            待办清单
          </span>
          {total > 0 && (
            <button
              type="button"
              className="todo-card-collapse"
              aria-label="展开或收起清单"
              aria-expanded={!collapsed}
              aria-controls={listId}
              onClick={() => setCollapsed((value) => !value)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </button>
          )}
        </div>
        <div className="todo-card-metrics" aria-live="polite">
          <span className="todo-card-percent">{total > 0 ? `${percent}%` : '已清空'}</span>
          {total > 0 && <span className="todo-card-count">已完成 {completed}/{total}</span>}
        </div>
        {total > 0 && (
          <>
            <div className="todo-card-track" aria-hidden="true">
              {todos.map((item, index) => (
                <i
                  key={index}
                  className={item.status === 'completed'
                    ? 'is-done'
                    : index === firstActiveIndex || (firstActiveIndex === -1 && index === firstOpenIndex)
                      ? 'is-now'
                      : undefined}
                />
              ))}
            </div>
            <div
              className="todo-card-progress"
              role="progressbar"
              aria-label="待办完成进度"
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={completed}
              aria-valuetext={`已完成 ${completed}/${total}`}
            >
              <div className="todo-card-progress-fill" style={{ width: `${percent}%` }} />
            </div>
          </>
        )}
      </div>
      {total > 0 ? (
        <div className="todo-card-items" id={listId} hidden={collapsed}>
          {completed > 0 && (
            <button type="button" className="todo-card-fold" aria-expanded={!folded} onClick={() => setFolded((value) => !value)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
              {folded ? '展开' : '收起'}已完成项 · {completed}
            </button>
          )}
          <ul className="todo-card-list">
            {todos.map((item, index) => {
              if (item.status === 'completed' && folded) return null
              return (
                <li key={index} className={`todo-card-item is-${item.status}`} aria-label={`${TODO_STATUS_LABELS[item.status]}：${item.content}`}>
                  <span className="todo-card-item-glyph" aria-hidden="true">{TODO_GLYPHS[item.status]}</span>
                  <span className="todo-card-item-text">{item.content}</span>
                  <span className="todo-card-item-label" aria-hidden="true">{TODO_STATUS_LABELS[item.status]}</span>
                </li>
              )
            })}
          </ul>
        </div>
      ) : (
        <p className="todo-card-empty">待办已清空</p>
      )}
      <div className="todo-card-foot">
        <span className={`todo-card-state${allDone ? ' is-live' : ''}`}>{total === 0 ? '已清空' : allDone ? '全部完成' : '进度快照'}</span>
        <code className="todo-card-tool">· agentdeck_todo</code>
      </div>
    </div>
  )
}

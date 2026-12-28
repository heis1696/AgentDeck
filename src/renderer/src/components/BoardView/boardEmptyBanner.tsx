// 看板上下文空态横幅：库里有卡但当前范围/筛选下 0 张时给出一键去处，杜绝「数据丢了」的错觉。
import type { TimeScope } from './boardFiltersStorage'
import { formatBoardDay } from './boardDay'

/** 空态横幅：按「单日 0 卡 / 今天无动态 / 活跃无卡 / 7 天无更新 / 筛选无匹配」五种语义分别给出去处。 */
export function BoardEmptyBanner({ loading, visibleCount, totalCards, dayTotal, timeScope, selectedDay, todayFloor, goTimeScope, clearCardFilters }: {
  loading: boolean
  visibleCount: number
  totalCards: number
  dayTotal: number
  timeScope: TimeScope
  selectedDay: number | null
  todayFloor: number
  goTimeScope: (next: Exclude<TimeScope, 'day'>) => void
  clearCardFilters: () => void
}) {
  const emptyAction = (label: string, onClick: () => void, primary = false) => (
    <button key={label} type="button" className={`board-empty-action${primary ? ' is-primary' : ''}`} onClick={onClick}>{label}</button>
  )
  // 上下文空态引导：库里有卡但当前范围/筛选下 0 张时给出一键去处，杜绝「数据丢了」的错觉
  if (loading || visibleCount > 0 || !totalCards) return null
  const total = totalCards
  if (dayTotal === 0 && timeScope === 'day' && selectedDay != null) {
    return (
      <div className="board-empty-banner" role="status">
        <span><strong>{formatBoardDay(selectedDay, todayFloor)}</strong> 没有 Issue（工作区共有 {total} 张卡片）</span>
        <div className="board-empty-actions">
          {emptyAction('回到今天', () => goTimeScope('today'), true)}
          {emptyAction('查看活跃', () => goTimeScope('active'))}
          {emptyAction('查看全部', () => goTimeScope('all'))}
        </div>
      </div>
    )
  }
  if (dayTotal === 0 && timeScope === 'today') {
    return (
      <div className="board-empty-banner" role="status">
        <span><strong>今天</strong> 还没有新动态（工作区共有 {total} 张卡片）</span>
        <div className="board-empty-actions">
          {emptyAction('查看活跃', () => goTimeScope('active'), true)}
          {emptyAction('近 7 天', () => goTimeScope('7d'))}
          {emptyAction('查看全部', () => goTimeScope('all'))}
        </div>
      </div>
    )
  }
  if (dayTotal === 0 && timeScope === 'active') {
    return (
      <div className="board-empty-banner" role="status">
        <span>当前没有未完成或今日完成的 Issue（工作区共有 {total} 张卡片）</span>
        <div className="board-empty-actions">
          {emptyAction('近 7 天', () => goTimeScope('7d'), true)}
          {emptyAction('查看全部', () => goTimeScope('all'))}
        </div>
      </div>
    )
  }
  if (dayTotal === 0 && timeScope === '7d') {
    return (
      <div className="board-empty-banner" role="status">
        <span>近 7 天没有更新的 Issue（工作区共有 {total} 张卡片）</span>
        <div className="board-empty-actions">
          {emptyAction('查看活跃', () => goTimeScope('active'), true)}
          {emptyAction('查看全部', () => goTimeScope('all'))}
        </div>
      </div>
    )
  }
  return (
    <div className="board-empty-banner" role="status">
      <span>当前筛选条件下没有匹配的卡片（本范围共 {dayTotal} 张）</span>
      <div className="board-empty-actions">
        {emptyAction('清除筛选', clearCardFilters, true)}
      </div>
    </div>
  )
}

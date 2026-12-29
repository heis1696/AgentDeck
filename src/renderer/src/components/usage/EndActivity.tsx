import { memo, useMemo } from 'react'
import { CalendarClock } from 'lucide-react'
import type { AnalyticsSummary } from '../../../../shared/types'

type EndedByHourRow = NonNullable<AnalyticsSummary['endedByHour']>[number]

const pad2 = (n: number) => `${n}`.padStart(2, '0')
/** 行序 = 周一开头；行 d 对应本地 weekday（Date.getDay，周日 = 0） */
const DAY_LABELS = '一二三四五六日'
const weekdayOfRow = (row: number): number => (row + 1) % 7
/** weekday（周日 = 0）→ 中文字符：0→日、1→一 … 6→六 */
const dayChar = (weekday: number): string => DAY_LABELS[(weekday + 6) % 7]

/** 稀疏计数 → (weekday,hour) 查找表；越界/非整数/非正条目按脏数据丢弃。
 *  缺字段或清洗后为空（空数组 / 旧快照）返回 null：整段不渲染，绝不画一张全灰图冒充「没有活跃」。 */
function sanitize(rows: ReadonlyArray<EndedByHourRow> | undefined): Map<number, number> | null {
  if (!Array.isArray(rows)) return null
  const map = new Map<number, number>()
  for (const row of rows) {
    const weekday = row?.weekday
    const hour = row?.hour
    const runs = row?.runs
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) continue
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue
    if (!Number.isInteger(runs) || runs <= 0) continue
    map.set(weekday * 24 + hour, runs)
  }
  return map.size ? map : null
}

/** 强度档位：0 = 无数据；有数据按峰值占比分 4 档（≤25% / ≤50% / ≤75% / 更高），与色阶一一对应 */
function levelOf(runs: number, peak: number): number {
  if (peak <= 0) return 0
  const ratio = runs / peak
  if (ratio <= 0.25) return 1
  if (ratio <= 0.5) return 2
  if (ratio <= 0.75) return 3
  return 4
}

/** 任务结束活跃度热力图（AGENT-HUD ⑱ §7.2 第四批）：
 *  周一~周日 × 24 小时，单位为任务结束次数，只消费 summary.endedByHour
 *  （主进程严格按终态 endedAt 的本地时间计数，weekday 0 = 周日，稀疏）。
 *  与上方 Token 消耗趋势完全分开：绝不把 byHour / byDay 当作真实 Token 活跃度。 */
export const EndActivity = memo(function EndActivity({ endedByHour }: { endedByHour?: AnalyticsSummary['endedByHour'] }) {
  const grid = useMemo(() => {
    const map = sanitize(endedByHour)
    if (!map) return null
    const peak = Math.max(...map.values())
    let total = 0
    for (const runs of map.values()) total += runs
    const peakKey = [...map.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]
    return { map, peak, total, peakKey }
  }, [endedByHour])
  if (!grid) return null

  const ariaLabel = `任务结束活跃度热力图：本地时间，按周一至周日 × 24 小时统计任务结束次数，共 ${grid.total} 次；` +
    `最活跃为周${dayChar(Math.floor(grid.peakKey / 24))} ${pad2(grid.peakKey % 24)} 点（${grid.peak} 次）`

  return <section className="us-panel us-ea" data-usage-end-activity>
    <div className="us-panel-head">
      <h3><CalendarClock size={13} className="us-hicon" />任务结束活跃度</h3>
      <span className="us-subtle">本地时间 · 按结束次数统计</span>
    </div>
    <div className="us-ea-grid" role="img" aria-label={ariaLabel} data-ea-grid>
      <i className="us-ea-corner" aria-hidden="true" />
      {Array.from({ length: 24 }, (_, hour) => (
        <span key={`h-${hour}`} className="us-ea-hlabel" aria-hidden="true">{hour % 6 === 0 ? pad2(hour) : ''}</span>
      ))}
      {DAY_LABELS.split('').map((label, row) => {
        const weekday = weekdayOfRow(row)
        return [
          <span key={`d-${row}`} className="us-ea-day" aria-hidden="true">周{label}</span>,
          ...Array.from({ length: 24 }, (_, hour) => {
            const runs = grid.map.get(weekday * 24 + hour)
            const level = runs ? levelOf(runs, grid.peak) : 0
            return <i
              key={`c-${row}-${hour}`}
              className="us-ea-cell"
              data-ea-cell
              data-ea-level={level || undefined}
              title={`周${label} ${pad2(hour)}:00 · ${runs ?? 0} 次结束`}
            />
          })
        ]
      })}
    </div>
    <div className="us-ea-foot">
      <small className="us-ea-note">仅统计有结束时间的已结束任务</small>
      <small className="us-ea-legend" aria-hidden="true">
        少
        <i /><i data-ea-level="1" /><i data-ea-level="2" /><i data-ea-level="3" /><i data-ea-level="4" />
        多
      </small>
    </div>
  </section>
})

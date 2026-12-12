import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, AlertTriangle, CheckCircle2, CircleAlert, Coins, Gauge, PictureInPicture2, RefreshCw, Server, Timer, Users, Wallet } from 'lucide-react'
import { bridge, fmtDuration, fmtTime, fmtTokens, quotaWidgetGetState, quotaWidgetSupported, quotaWidgetToggle, subscribeQuotaWidgetState } from '../api'
import type { QuotaWidgetState } from '../../../shared/subscriptions'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import { SubscriptionDangerBanner, SubscriptionModals, SubscriptionPanel, useSubscriptionMonitor } from './usage/SubscriptionPanel'
import type { AnalyticsSummary, UsageAggregate } from '../../../shared/types'

/** 运行时分布的固定色板（按占比顺序取色，与状态色无冲突） */
const BACKEND_HUES = [
  'var(--backend-hue-1)',
  'var(--backend-hue-2)',
  'var(--backend-hue-3)',
  'var(--backend-hue-4)',
  'var(--backend-hue-5)',
  'var(--backend-hue-6)',
  'var(--backend-hue-7)'
]

type Range = 'today' | '7d' | '30d' | 'all'

const RANGE_ITEMS: ReadonlyArray<Readonly<[Range, string]>> = [['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天'], ['all', '全部']]
const RANGE_LABEL: Record<Range, string> = { today: '今天', '7d': '近 7 天', '30d': '近 30 天', all: '全部' }

/** 一份成功快照连同它自己的范围——范围是快照的属性，不是页面的当前选择 */
interface UsageSnapshot {
  range: Range
  summary: AnalyticsSummary
}

interface TrendBucket {
  key: string
  label: string
  full: string
  runs: number
  failed: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

const pad2 = (n: number) => `${n}`.padStart(2, '0')
const dayKeyOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const resolvedTokens = (u: Pick<UsageAggregate, 'inputTokens' | 'outputTokens' | 'totalTokens'>): number =>
  u.totalTokens || (u.inputTokens || 0) + (u.outputTokens || 0)
const fmtCost = (usd: number, known: boolean): string => (!known ? '未知' : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`)

/** 把每日序列装进图表桶：7/30 天按自然日补零；「全部」跨度 >60 天时真正按月聚合并成月桶。
 *  右边界取快照自己的 until，而不是渲染时刻的 now。 */
function buildTrend(summary: AnalyticsSummary | null, range: Range, end: number): TrendBucket[] {
  const byDay = summary?.byDay ?? []
  if (range === 'today' && summary) {
    const last = new Date(end)
    const day = dayKeyOf(last)
    if (summary.byHour) {
      const byHour = new Map(summary.byHour.map((row) => [row.hour, row]))
      return Array.from({ length: last.getHours() + 1 }, (_, hour) => {
        const label = `${pad2(hour)}:00`
        const key = `${day} ${pad2(hour)}`
        const row = byHour.get(key)
        return { key, label, full: `${day} ${label}`, runs: row?.runs ?? 0, failed: row?.failed ?? 0,
          inputTokens: row?.inputTokens ?? 0, outputTokens: row?.outputTokens ?? 0,
          totalTokens: row ? resolvedTokens(row) : 0 }
      })
    }
    const row = byDay.find((item) => item.date === day)
    return row ? [{ key: day, label: `${last.getMonth() + 1}/${last.getDate()}`, full: day,
      runs: row.runs, failed: row.failed, inputTokens: row.inputTokens, outputTokens: row.outputTokens,
      totalTokens: resolvedTokens(row) }] : []
  }
  if (!byDay.length) return []
  const last = new Date(end)
  const first = new Date(`${byDay[0].date}T00:00:00`)
  const endDay = new Date(last.getFullYear(), last.getMonth(), last.getDate())
  const spanDays = Math.round((endDay.getTime() - first.getTime()) / 86_400_000)
  const monthMode = range === 'all' && spanDays > 60
  const buckets: TrendBucket[] = []
  if (monthMode) {
    const byMonth = new Map<string, { runs: number; failed: number; inputTokens: number; outputTokens: number; totalTokens: number }>()
    for (const d of byDay) {
      const monthKey = d.date.slice(0, 7)
      const prev = byMonth.get(monthKey) ?? { runs: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      prev.runs += d.runs
      prev.failed += d.failed
      prev.inputTokens += d.inputTokens
      prev.outputTokens += d.outputTokens
      prev.totalTokens += resolvedTokens(d)
      byMonth.set(monthKey, prev)
    }
    const start = new Date(first.getFullYear(), first.getMonth(), 1)
    const stop = new Date(endDay.getFullYear(), endDay.getMonth(), 1)
    const multiYear = start.getFullYear() !== stop.getFullYear()
    for (let cursor = new Date(start); cursor <= stop; cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)) {
      const key = `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}`
      const row = byMonth.get(key)
      buckets.push({
        key,
        label: multiYear ? `${String(cursor.getFullYear()).slice(2)}/${pad2(cursor.getMonth() + 1)}` : `${cursor.getMonth() + 1}月`,
        full: key,
        runs: row?.runs ?? 0,
        failed: row?.failed ?? 0,
        inputTokens: row?.inputTokens ?? 0,
        outputTokens: row?.outputTokens ?? 0,
        totalTokens: row?.totalTokens ?? 0
      })
    }
  } else {
    const byKey = new Map(byDay.map((d) => [d.date, d]))
    const startDay = range === '7d'
      ? new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - 6)
      : range === '30d'
        ? new Date(endDay.getFullYear(), endDay.getMonth(), endDay.getDate() - 29)
        : new Date(first.getFullYear(), first.getMonth(), first.getDate())
    for (let cursor = new Date(startDay); cursor <= endDay; cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() + 1)) {
      const key = dayKeyOf(cursor)
      const row = byKey.get(key)
      buckets.push({
        key,
        label: `${pad2(cursor.getMonth() + 1)}-${pad2(cursor.getDate())}`,
        full: key,
        runs: row?.runs ?? 0,
        failed: row?.failed ?? 0,
        inputTokens: row?.inputTokens ?? 0,
        outputTokens: row?.outputTokens ?? 0,
        totalTokens: row ? resolvedTokens(row) : 0
      })
    }
  }
  return buckets
}

/** Fritsch-Carlson 单调三次样条：平滑且保证在谷底与尖峰处绝不越界下穿基线 */
function smoothPath(pts: Array<[number, number]>, minY: number, maxY: number): { line: string; startX: number; endX: number } {
  if (!pts.length) return { line: '', startX: 0, endX: 0 }
  if (pts.length === 1) {
    const [x, y] = pts[0]
    const x1 = Math.max(0, x - 220)
    const x2 = Math.min(CHART_W, x + 220)
    return {
      line: `M ${x1.toFixed(2)},${y.toFixed(2)} L ${x2.toFixed(2)},${y.toFixed(2)}`,
      startX: x1,
      endX: x2
    }
  }
  const n = pts.length
  const dx: number[] = []
  const delta: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const d = Math.max(1e-6, pts[i + 1][0] - pts[i][0])
    dx.push(d)
    delta.push((pts[i + 1][1] - pts[i][1]) / d)
  }
  const m = new Array<number>(n).fill(0)
  m[0] = delta[0]
  m[n - 1] = delta[n - 2]
  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] === 0 || delta[i] === 0 || Math.sign(delta[i - 1]) !== Math.sign(delta[i])) {
      m[i] = 0
    } else {
      m[i] = (delta[i - 1] + delta[i]) / 2
    }
  }
  for (let i = 0; i < n - 1; i++) {
    if (delta[i] === 0) {
      m[i] = 0
      m[i + 1] = 0
      continue
    }
    const a = m[i] / delta[i]
    const b = m[i + 1] / delta[i]
    const h = Math.hypot(a, b)
    if (h > 3) {
      const t = 3 / h
      m[i] = t * a * delta[i]
      m[i + 1] = t * b * delta[i]
    }
  }
  const clampY = (y: number) => Math.min(maxY, Math.max(minY, y))
  let d = `M ${pts[0][0].toFixed(2)},${pts[0][1].toFixed(2)}`
  for (let i = 0; i < n - 1; i++) {
    const step = dx[i] / 3
    const c1x = pts[i][0] + step
    const c1y = clampY(pts[i][1] + m[i] * step)
    const c2x = pts[i + 1][0] - step
    const c2y = clampY(pts[i + 1][1] - m[i + 1] * step)
    d += ` C ${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${pts[i + 1][0].toFixed(2)},${pts[i + 1][1].toFixed(2)}`
  }
  return { line: d, startX: pts[0][0], endX: pts[n - 1][0] }
}

const CHART_W = 1000
const CHART_H = 230
const PAD_TOP = 20
const PAD_BOTTOM = 14

/** SVG 面积趋势图：单调平滑曲线 + 渐变填充 + Y 轴参考刻度 + 峰值光点 + 悬停准星 + 失败日红刻度；HTML 覆盖层负责点位与悬停提示 */
const TrendChart = memo(function TrendChart({ buckets, peak }: { buckets: TrendBucket[]; peak: number }) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const scalePeak = Math.max(1, peak)
  const baselineY = CHART_H - PAD_BOTTOM
  const plotH = CHART_H - PAD_TOP - PAD_BOTTOM
  const { points, hasOutputSeries, primary, outLine, area, peakIndex, labelStep } = useMemo(() => {
    const pts = buckets.map((b, i) => {
      const x = ((i + 0.5) / buckets.length) * CHART_W
      const v = b.totalTokens
      const y = baselineY - (v / scalePeak) * plotH
      return { x, y, v }
    })
    const hasOut = buckets.some((b) => b.outputTokens > 0)
    const outPts = hasOut
      ? buckets.map((b, i) => ({
          x: ((i + 0.5) / buckets.length) * CHART_W,
          y: baselineY - (b.outputTokens / scalePeak) * plotH
        }))
      : []
    const pri = smoothPath(pts.map((p) => [p.x, p.y]), PAD_TOP, baselineY)
    const outL = hasOut ? smoothPath(outPts.map((p) => [p.x, p.y]), PAD_TOP, baselineY).line : ''
    // 单桶（如「今天」只有当前小时）没有可填充的走势：只画线与点，不渲染面积，避免整块色柱
    const ar = pri.line && buckets.length > 1
      ? `${pri.line} L ${pri.endX.toFixed(2)},${baselineY} L ${pri.startX.toFixed(2)},${baselineY} Z`
      : ''
    const pIdx = peak > 0 ? pts.findIndex((p) => p.v === peak) : -1
    const lStep = Math.max(1, Math.ceil(buckets.length / 8))
    return { points: pts, hasOutputSeries: hasOut, primary: pri, outLine: outL, area: ar, peakIndex: pIdx, labelStep: lStep }
  }, [buckets, peak, scalePeak, baselineY, plotH])
  const hovered = hoveredIdx !== null ? buckets[hoveredIdx] : null
  const hoveredPt = hoveredIdx !== null ? points[hoveredIdx] : null
  // 轻量 Y 轴参考刻度：峰值 / 50% / 0（全零时段不渲染，避免无意义的 1/0.5/0）
  const yTicks = peak > 0 ? [
    { value: fmtTokens(scalePeak), y: PAD_TOP },
    { value: fmtTokens(scalePeak / 2), y: PAD_TOP + plotH / 2 },
    { value: '0', y: baselineY }
  ] : []

  return <div className="us-chart" onMouseLeave={() => setHoveredIdx(null)}>
    <div className="us-chart-head">
      <div className="us-chart-title">
        <span className="us-chart-name">消耗趋势</span>
        <span className="us-legend">
          <i className="us-dot us-dot-total" />总消耗
          {hasOutputSeries ? <><i className="us-dot us-dot-out" />输出</> : null}
          <i className="us-dot us-dot-fail" />失败日
        </span>
      </div>
      <span className="us-chart-max">峰值 {fmtTokens(peak)}</span>
    </div>
    <div className="us-chart-plot">
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" aria-hidden>
        <defs>
          <linearGradient id="us-area-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="us-area-stop-a" />
            <stop offset="100%" className="us-area-stop-b" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => {
          const y = PAD_TOP + f * plotH
          return <line key={f} className="us-gridline" x1="0" x2={CHART_W} y1={y} y2={y} />
        })}
        {area ? <path className="us-area" d={area} fill="url(#us-area-fill)" /> : null}
        {outLine ? <path className="us-line-out" d={outLine} pathLength={1} /> : null}
        {primary.line ? <path className="us-line" d={primary.line} pathLength={1} /> : null}
      </svg>
      <div className="us-chart-overlay" aria-hidden>
        {yTicks.length ? (
          <div className="us-chart-yaxis">
            {yTicks.map((tick) => (
              <span key={`${tick.value}-${tick.y}`} style={{ top: `${(tick.y / CHART_H) * 100}%` }}>{tick.value}</span>
            ))}
          </div>
        ) : null}
        {points.map((p, i) => (buckets[i].totalTokens > 0 || hoveredIdx === i) ? (
          <span
            key={buckets[i].key}
            className={`us-pline${hoveredIdx === i ? ' is-hot' : ''}`}
            style={{ left: `${(p.x / CHART_W) * 100}%`, top: `${(p.y / CHART_H) * 100}%` }}
          />
        ) : null)}
        {peakIndex >= 0 ? (
          <span
            className="us-peak-pin"
            style={{ left: `${(points[peakIndex].x / CHART_W) * 100}%`, top: `${(points[peakIndex].y / CHART_H) * 100}%` }}
          />
        ) : null}
        {hoveredPt ? (
          <span className="us-crosshair" style={{ left: `${(hoveredPt.x / CHART_W) * 100}%` }} />
        ) : null}
        {buckets.map((b, i) => b.failed ? (
          <span key={`f-${b.key}`} className="us-fail-pin" style={{ left: `${((i + 0.5) / buckets.length) * 100}%` }} />
        ) : null)}
        {hovered && hoveredPt ? (
          <div
            className={`us-chart-tip ${hoveredPt.x > CHART_W * 0.65 ? 'is-left' : ''}`}
            style={{ left: `${(hoveredPt.x / CHART_W) * 100}%` }}
          >
            <strong>{hovered.full}</strong>
            <span>总计 {fmtTokens(hovered.totalTokens)} tokens</span>
            {(hovered.inputTokens > 0 || hovered.outputTokens > 0) ? (
              <span>入 {fmtTokens(hovered.inputTokens)} · 出 {fmtTokens(hovered.outputTokens)}</span>
            ) : null}
            <span>{hovered.runs} 次运行{hovered.failed ? ` · 失败 ${hovered.failed}` : ''}</span>
          </div>
        ) : null}
      </div>
      <div className="us-chart-cols">
        {buckets.map((b, i) => (
          <div
            key={b.key}
            className="us-chart-col"
            onMouseEnter={() => setHoveredIdx(i)}
            title={`${b.full} · ${fmtTokens(b.totalTokens)} tokens · ${b.runs} 次运行${b.failed ? ` · 失败 ${b.failed}` : ''}`}
          />
        ))}
      </div>
    </div>
    <div className="us-chart-x">
      {buckets.map((b, i) => <span key={b.key}>{buckets.length <= 10 || (i % labelStep === 0 && buckets.length - 1 - i >= labelStep) || i === buckets.length - 1 ? b.label : ''}</span>)}
    </div>
  </div>
})

export function UsageView() {
  const [range, setRange] = useState<Range>('today')
  // 数值与图表一律从这份快照读，范围也随它一起存：切范围时旧快照仍按旧范围展示，
  // 不会被当前选中的范围重新贴标签或重新分桶。
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const refresh = useCallback(async (opts?: { silent?: boolean }) => {
    const request = ++requestSeq.current
    const requested = range
    const now = new Date()
    const since = range === 'all'
      ? undefined
      : new Date(now.getFullYear(), now.getMonth(), now.getDate() - (range === 'today' ? 0 : range === '7d' ? 6 : 29)).getTime()
    if (!opts?.silent) setLoading(true)
    try {
      const next = await bridge.analytics.summary({ since })
      if (request !== requestSeq.current) return
      setSnapshot({ range: requested, summary: next })
      setError(null)
    } catch (cause) {
      if (request === requestSeq.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === requestSeq.current && !opts?.silent) setLoading(false)
    }
  }, [range])
  useEffect(() => {
    void refresh()
    let debounceTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleSilentRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => { void refresh({ silent: true }) }, 400)
    }
    const offUpdated = bridge.tasks.onUpdated(scheduleSilentRefresh)
    const offDeleted = bridge.tasks.onDeleted?.(scheduleSilentRefresh)
    return () => {
      requestSeq.current++
      if (debounceTimer) clearTimeout(debounceTimer)
      offUpdated()
      offDeleted?.()
    }
  }, [refresh])

  const subscriptionMonitor = useSubscriptionMonitor()
  // 订阅配额小窗入口：主进程支持时注入「快捷小窗」按钮（注入点在 SubscriptionPanel 的
  // us-sub-actions，绝不改 .us-controls > button 顺序——smoke-ui-reliability 依赖它）
  const widgetSupported = quotaWidgetSupported()
  const [widgetOpen, setWidgetOpen] = useState(false)
  useEffect(() => {
    if (!widgetSupported) return
    void quotaWidgetGetState().then((state) => setWidgetOpen(state.open)).catch(() => {})
    return subscribeQuotaWidgetState((state) => setWidgetOpen(state.open))
  }, [widgetSupported])
  // 图表桶用快照自己的范围与 until（不是当前选中范围、也不是渲染时刻）：
  // 它必须在早退分支之前求值——React 要求每次渲染的 hooks 数量一致
  const trendSummary = snapshot?.summary ?? null
  const trendScope = snapshot?.range ?? range
  const trend = useMemo(() => buildTrend(trendSummary, trendScope, trendSummary?.until ?? Date.now()), [trendSummary, trendScope])

  // 还没有任何成功快照：加载与失败必须是两种可分辨的状态
  if (!snapshot) {
    const failed = !loading && error !== null
    return <div className="psh-page">
      <PageHeader title="用量" icon={<Gauge size={16} />} actions={failed
        ? <button className="btn" type="button" onClick={() => void refresh()} disabled={loading}><RefreshCw size={14} className={loading ? 'spin' : ''} /> 重试</button>
        : undefined} />
      <div className="psh-body">
        <SubscriptionDangerBanner state={subscriptionMonitor} />
        <EmptyState
          icon={failed ? CircleAlert : Gauge}
          title={failed ? '统计加载失败' : '统计加载中'}
          description={failed ? error ?? '无法读取用量数据。' : '正在读取用量数据。'}
          action={failed ? <button className="btn" type="button" onClick={() => void refresh()}><RefreshCw size={14} /> 重试</button> : undefined}
        />
      </div>
    </div>
  }

  const { summary } = snapshot
  const scope = snapshot.range
  const scopeSwitching = scope !== range
  const total = summary.totals
  const tokens = resolvedTokens(total)
  const ioTokens = (total.inputTokens || 0) + (total.outputTokens || 0)
  const hasFailures = total.failed > 0
  const rawFailureRate = total.runs ? (total.failed / total.runs) * 100 : 0
  const failureRateText = total.runs === 0 ? '0' : (hasFailures && rawFailureRate < 1 ? '<1' : String(Math.round(rawFailureRate)))
  const avgDuration = total.runs ? total.durationMs / total.runs : 0
  const avgDurationText = avgDuration >= 500 ? fmtDuration(avgDuration) : ''
  // runs 覆盖该范围内所有运行记录：完成/失败/取消之外的都是仍在进行（或排队）的
  const pending = Math.max(0, total.runs - total.completed - total.failed - total.cancelled)
  const trendPeak = Math.max(0, ...trend.map((b) => b.totalTokens))
  const backendTotal = Math.max(1, summary.byBackend.reduce((sum, row) => sum + resolvedTokens(row), 0))
  const agentTokenMax = Math.max(1, ...summary.byAgent.map((row) => resolvedTokens(row)))

  return <div className="psh-page">
    {/* 唯一主标题：KPI 数值走 us-stat-figure，不会被页题排版接管 */}
    <PageHeader
      title="用量"
      icon={<Gauge size={16} />}
      actions={<div className="us-controls">
        <div className="us-seg" role="tablist">
          {RANGE_ITEMS.map(([value, label]) =>
            <button key={value} role="tab" aria-selected={range === value} className={range === value ? 'active' : ''} onClick={() => setRange(value)}>{label}</button>)}
        </div>
        <button className="btn" onClick={() => void refresh()} disabled={loading}><RefreshCw size={14} className={loading ? 'spin' : ''} /> 刷新</button>
      </div>}
    />
    <div className="psh-body">
      <SubscriptionDangerBanner state={subscriptionMonitor} />
      <SubscriptionPanel state={subscriptionMonitor} extraActions={widgetSupported ? (
        <button
          type="button"
          className={`btn btn-sm us-widget-btn${widgetOpen ? ' is-active' : ''}`}
          onClick={() => void quotaWidgetToggle()}
          title={widgetOpen ? '隐藏订阅配额小窗' : '打开订阅配额悬浮小窗'}
          aria-label="订阅配额小窗"
          aria-pressed={widgetOpen}
        >
          <PictureInPicture2 size={13} aria-hidden="true" /> 快捷小窗
          {widgetOpen && <span className="us-widget-btn-dot" aria-hidden="true" />}
        </button>
      ) : undefined} />
      {error && <div className="data-state-banner data-state-stale" role="status" data-usage-stale>
        <CircleAlert size={14} />
        <span>读取「{RANGE_LABEL[range]}」失败：{error}。以下仍是「{RANGE_LABEL[scope]}」的成功快照（{fmtTime(summary.generatedAt)}）。</span>
        <button className="btn" type="button" onClick={() => void refresh()} disabled={loading}><RefreshCw size={13} className={loading ? 'spin' : ''} /> 重试</button>
      </div>}
      {!error && scopeSwitching && <div className="data-state-banner" role="status" data-usage-scope-switch>
        <RefreshCw size={14} className="spin" />
        <span>正在读取「{RANGE_LABEL[range]}」…页面仍是「{RANGE_LABEL[scope]}」的成功快照。</span>
      </div>}
      {total.runs === 0 && <div className="data-state-banner data-state-empty" role="status"><Gauge size={14} /><span>「{RANGE_LABEL[scope]}」没有用量记录。</span></div>}
      <section className="us-hero">
        <div className="us-section-head">
          <span className="us-section-icon" aria-hidden><Activity size={13} /></span>
          <h2>运行与消耗概览</h2>
          <span className="us-scope-pill">统计范围 · {RANGE_LABEL[scope]}</span>
        </div>
        <div className="us-stats">
          <div className="us-stat us-stat-lead">
            <div className="us-stat-top">
              <span className="us-stat-icon"><Coins size={14} /></span>
              <span className="us-stat-label">已记录 Tokens</span>
            </div>
            <div className="us-stat-figure us-tokens">{total.tasksWithTokens || !total.runs ? fmtTokens(tokens) : '未知'}</div>
            {ioTokens > 0 ? (
              <div className="us-io-bar" aria-hidden>
                <i className="us-io-in" style={{ width: `${Math.max(2, ((total.inputTokens || 0) / ioTokens) * 100)}%` }} />
                <i className="us-io-out" style={{ width: `${Math.max(2, ((total.outputTokens || 0) / ioTokens) * 100)}%` }} />
              </div>
            ) : null}
            <span className="us-stat-sub">{ioTokens > 0
              ? `输入 ${fmtTokens(total.inputTokens)} · 输出 ${fmtTokens(total.outputTokens)}${tokens > ioTokens ? ' · 含未拆分' : ''}`
              : tokens > 0 ? `总计 ${fmtTokens(tokens)}（仅上报总量）` : '暂无用量报告'}</span>
          </div>
          <div className="us-stat">
            <div className="us-stat-top">
              <span className="us-stat-icon"><Wallet size={14} /></span>
              <span className="us-stat-label">CLI 上报估算</span>
            </div>
            <div className="us-stat-figure">{total.tasksWithCost ? <>$<span className="us-figure-unit">{total.costUsd < 0.01 ? total.costUsd.toFixed(4) : total.costUsd.toFixed(2)}</span></> : '未知'}</div>
            <span className="us-stat-sub">{total.tasksWithCost ?? 0} / {total.runs} 项有金额 · 实扣以服务商账单为准</span>
          </div>
          <div className="us-stat">
            <div className="us-stat-top">
              <span className="us-stat-icon"><Activity size={14} /></span>
              <span className="us-stat-label">运行次数</span>
            </div>
            <div className="us-stat-figure">{total.runs}</div>
            {total.runs > 0 ? (
              <div className="us-run-bar" aria-hidden>
                {total.completed > 0 ? <i className="is-done" style={{ flexGrow: total.completed }} /> : null}
                {total.failed > 0 ? <i className="is-failed" style={{ flexGrow: total.failed }} /> : null}
                {total.cancelled > 0 ? <i className="is-cancelled" style={{ flexGrow: total.cancelled }} /> : null}
                {pending > 0 ? <i className="is-running" style={{ flexGrow: pending }} /> : null}
              </div>
            ) : null}
            <span className="us-stat-sub">{total.runs
              ? <>成功 {total.completed} · 失败 {total.failed}{total.cancelled ? <> · 取消 {total.cancelled}</> : null}{pending ? <> · 进行中 {pending}</> : null}{avgDurationText ? <> · 均次 {avgDurationText}</> : null}</>
              : '该时段没有运行'}</span>
          </div>
          <div className="us-stat us-stat-ring">
            <span className={`us-ring ${total.runs === 0 ? 'is-idle' : hasFailures ? 'is-bad' : 'is-ok'}`}>
              <svg viewBox="0 0 48 48" width="56" height="56">
                <circle className="us-ring-bg" cx="24" cy="24" r="20" fill="none" strokeWidth="4.5" />
                {total.runs > 0 ? (
                  <circle
                    className="us-ring-arc" cx="24" cy="24" r="20" fill="none" strokeWidth="4.5" strokeLinecap="round"
                    strokeDasharray={!hasFailures ? '125.66 125.66' : `${Math.max(4, (125.66 * rawFailureRate) / 100)} 125.66`}
                    transform="rotate(-90 24 24)"
                  />
                ) : null}
              </svg>
              <b>{failureRateText}<small>%</small></b>
            </span>
            <span className="us-ring-side">
              <span className="us-stat-label">失败率</span>
              <span className="us-stat-sub">{total.runs === 0
                ? '没有运行，失败率不适用'
                : total.failed > 0
                  ? <span className="us-warn-text"><AlertTriangle size={11} /> {total.failed} 次失败{pending ? ` · ${pending} 次进行中` : ''}</span>
                  : pending > 0
                    ? <span className="us-ok-text"><CheckCircle2 size={11} /> 暂无失败 · {pending} 次进行中</span>
                    : total.cancelled > 0
                      ? <span className="us-ok-text"><CheckCircle2 size={11} /> 无失败 · {total.cancelled} 次取消</span>
                      : <span className="us-ok-text"><CheckCircle2 size={11} /> 运行全部成功</span>}</span>
            </span>
          </div>
        </div>
        {trend.length
          ? <TrendChart buckets={trend} peak={trendPeak} />
          : <div className="us-trend-empty">「{RANGE_LABEL[scope]}」没有消耗记录{scope === 'all' ? '。' : '，切到更大范围看看。'}</div>}
      </section>

      <div className="us-grid">
        <section className="us-panel">
          <div className="us-panel-head"><h3><AlertTriangle size={13} className="us-hicon us-hicon-err" />失败构成</h3><span className="us-subtle">{summary.errors.length ? `${summary.errors.length} 类错误` : total.runs ? '没有失败记录' : '没有运行记录'}</span></div>
          {summary.errors.length ? <div className="us-mix">
            {summary.errors.map((error, index) => {
              const max = Math.max(...summary.errors.map((item) => item.count))
              return <div className="us-mix-row" key={error.code} style={{ '--d': `${index * 50}ms` } as React.CSSProperties}>
                <span className="us-mix-rank">{index + 1}</span>
                <span className="us-mix-info">
                  <b>{error.title}</b>
                  <small><i className={error.retryable ? 'us-chip us-chip-retry' : 'us-chip'}>{error.retryable ? '可重试' : (error.code === 'unknown' ? '未知错误' : error.code)}</i></small>
                </span>
                <span className="us-mix-track"><i style={{ width: `${Math.max(6, error.count / max * 100)}%` }} /></span>
                <b className="us-mix-count">{error.count}</b>
              </div>
            })}
          </div> : <div className="us-blank"><CheckCircle2 size={20} /><span>{total.runs ? `「${RANGE_LABEL[scope]}」没有失败记录。` : `「${RANGE_LABEL[scope]}」没有运行记录。`}</span></div>}
        </section>
        <section className="us-panel">
          <div className="us-panel-head"><h3><Server size={13} className="us-hicon" />按运行时</h3><span className="us-subtle">运行次数与 token 占比</span></div>
          {summary.byBackend.length ? <div className="us-back">
            {summary.byBackend.map((row, index) => {
              const amount = resolvedTokens(row)
              const share = amount / backendTotal * 100
              const shareText = share > 0 && share < 1 ? '<1' : Math.round(share)
              const hue = BACKEND_HUES[index % BACKEND_HUES.length]
              return <div className="us-back-row" key={row.key} style={{ '--d': `${index * 50}ms`, '--hue': hue } as React.CSSProperties}>
                <span className="us-back-name"><i />{row.label}</span>
                <span className="us-back-meta">{row.runs} 次</span>
                <span className="us-back-track">{amount > 0 ? <i style={{ width: `${Math.max(share, 2)}%` }} /> : null}</span>
                <b className="us-back-share">{row.tasksWithTokens ? `${shareText}%` : '—'}</b>
                <span className="us-back-tokens">{row.tasksWithTokens ? fmtTokens(amount) : '未知'}</span>
              </div>
            })}
          </div> : <div className="us-blank"><Gauge size={20} /><span>「{RANGE_LABEL[scope]}」没有运行时活动。</span></div>}
        </section>
      </div>

      <section className="us-panel us-agents">
        <div className="us-panel-head"><h3><Users size={13} className="us-hicon" />队员明细</h3><span className="us-subtle"><Timer size={11} /> 用时为累计执行时长</span></div>
        {summary.byAgent.length ? <div className="us-table-scroll"><table className="us-table">
          <thead><tr><th className="us-num">#</th><th>队员</th><th className="us-num">运行</th><th className="us-num">成功</th><th className="us-num">失败</th><th>Tokens</th><th className="us-num">成本</th><th className="us-num">用时</th></tr></thead>
          <tbody>
            {summary.byAgent.map((row, index) => {
              const amount = resolvedTokens(row)
              return <tr key={row.key}>
                <td className="us-num us-rank">{pad2(index + 1)}</td>
                <td className="us-agent">{row.label}</td>
                <td className="us-num">{row.runs}</td>
                <td className="us-num us-ok-cell">{row.completed}</td>
                <td className="us-num">{row.failed ? <span className="us-chip us-chip-fail">{row.failed}</span> : <span className="us-num-dim">0</span>}</td>
                <td>
                  <div className="us-token-cell">
                    <span>{row.tasksWithTokens ? fmtTokens(amount) : '未知'}</span>
                    {amount ? <i style={{ width: `${Math.max(4, amount / agentTokenMax * 100)}%` }} /> : null}
                  </div>
                </td>
                <td className="us-num">{fmtCost(row.costUsd, !!row.tasksWithCost)}</td>
                <td className="us-num">{row.durationMs ? fmtDuration(row.durationMs) : '—'}</td>
              </tr>
            })}
          </tbody>
        </table></div> : <div className="us-blank"><Users size={20} /><span>「{RANGE_LABEL[scope]}」没有队员活动。</span></div>}
      </section>
      <footer className="us-foot" data-usage-scope={scope}>
        有用量记录的任务 {total.tasksWithTokens ?? 0} / {total.runs} 项 · 统计范围：{RANGE_LABEL[scope]} · 统计生成于 {fmtTime(summary.generatedAt)}{scopeSwitching ? ` · 正在加载「${RANGE_LABEL[range]}」` : ''}
      </footer>
    </div>
    <SubscriptionModals state={subscriptionMonitor} />
  </div>
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, AlertTriangle, CheckCircle2, CircleAlert, Coins, Gauge, RefreshCw, Server, Timer, Users, Wallet } from 'lucide-react'
import { bridge, fmtDuration, fmtTime, fmtTokens } from '../api'
import { PageHeader } from '../ui/PageHeader'
import { EmptyState } from '../ui/EmptyState'
import type { AnalyticsSummary } from '../../../shared/types'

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

type Range = '7d' | '30d' | 'all'

const RANGE_ITEMS: ReadonlyArray<Readonly<[Range, string]>> = [['7d', '近 7 天'], ['30d', '近 30 天'], ['all', '全部']]
const RANGE_LABEL: Record<Range, string> = { '7d': '近 7 天', '30d': '近 30 天', all: '全部' }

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
}

const pad2 = (n: number) => `${n}`.padStart(2, '0')
const dayKeyOf = (d: Date) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`

/** 把每日序列装进图表桶：7/30 天按天补零；「全部」跨度 >60 天时并成月桶。
 *  右边界取快照自己的 until，而不是渲染时刻的 now：陈旧快照按今天的日期补零，
 *  会把「它只统计到那天」伪装成「这些天确实没有消耗」，也会随重渲染漂移。 */
function buildTrend(summary: AnalyticsSummary | null, range: Range, end: number): TrendBucket[] {
  const byDay = summary?.byDay ?? []
  if (!byDay.length) return []
  const byKey = new Map(byDay.map((d) => [d.date, d]))
  const last = new Date(end)
  const first = new Date(`${byDay[0].date}T00:00:00`)
  const spanDays = Math.round((last.getTime() - first.getTime()) / 86_400_000)
  const monthMode = range === 'all' && spanDays > 60
  const buckets: TrendBucket[] = []
  if (monthMode) {
    const start = new Date(first.getFullYear(), first.getMonth(), 1)
    const stop = new Date(last.getFullYear(), last.getMonth(), 1)
    for (const cursor = new Date(start); cursor <= stop; cursor.setMonth(cursor.getMonth() + 1)) {
      const key = `${cursor.getFullYear()}-${pad2(cursor.getMonth() + 1)}`
      const row = byKey.get(key)
      buckets.push({
        key,
        label: `${cursor.getMonth() + 1}月`,
        full: key,
        runs: row?.runs ?? 0,
        failed: row?.failed ?? 0,
        inputTokens: row?.inputTokens ?? 0,
        outputTokens: row?.outputTokens ?? 0
      })
    }
  } else {
    const start = range === '7d' ? new Date(last.getTime() - 6 * 86_400_000)
      : range === '30d' ? new Date(last.getTime() - 29 * 86_400_000)
      : new Date(`${byDay[0].date}T00:00:00`)
    for (const cursor = new Date(start); cursor <= last; cursor.setDate(cursor.getDate() + 1)) {
      const key = dayKeyOf(cursor)
      const row = byKey.get(key)
      buckets.push({
        key,
        label: `${pad2(cursor.getMonth() + 1)}-${pad2(cursor.getDate())}`,
        full: key,
        runs: row?.runs ?? 0,
        failed: row?.failed ?? 0,
        inputTokens: row?.inputTokens ?? 0,
        outputTokens: row?.outputTokens ?? 0
      })
    }
  }
  return buckets
}

/** Catmull-Rom → 三次贝塞尔，产出平滑曲线 path */
function smoothPath(pts: Array<[number, number]>): string {
  if (!pts.length) return ''
  if (pts.length === 1) return `M ${pts[0][0]},${pts[0][1]}`
  let d = `M ${pts[0][0]},${pts[0][1]}`
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)]
    const p1 = pts[i]
    const p2 = pts[i + 1]
    const p3 = pts[Math.min(pts.length - 1, i + 2)]
    const c1x = p1[0] + (p2[0] - p0[0]) / 6
    const c1y = p1[1] + (p2[1] - p0[1]) / 6
    const c2x = p2[0] - (p3[0] - p1[0]) / 6
    const c2y = p2[1] - (p3[1] - p1[1]) / 6
    d += ` C ${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p2[0].toFixed(2)},${p2[1].toFixed(2)}`
  }
  return d
}

const CHART_W = 1000
const CHART_H = 230
const PAD_TOP = 18
const PAD_BOTTOM = 12

/** SVG 面积趋势图：平滑曲线 + 渐变填充 + 峰值光点 + 失败日红刻度；HTML 覆盖层负责交互 */
function TrendChart({ buckets, peak }: { buckets: TrendBucket[]; peak: number }) {
  const points = buckets.map((b, i) => {
    const x = (i + 0.5) / buckets.length * CHART_W
    const v = b.inputTokens + b.outputTokens
    const y = CHART_H - PAD_BOTTOM - (v / peak) * (CHART_H - PAD_TOP - PAD_BOTTOM)
    return { x, y, v }
  })
  const line = smoothPath(points.map((p) => [p.x, p.y]))
  const area = `${line} L ${points[points.length - 1].x.toFixed(2)},${CHART_H - PAD_BOTTOM} L ${points[0].x.toFixed(2)},${CHART_H - PAD_BOTTOM} Z`
  const peakIndex = peak > 0 ? points.findIndex((p) => p.v === peak) : -1
  const labelStep = Math.max(1, Math.ceil(buckets.length / 8))
  return <div className="us-chart">
    <div className="us-chart-head">
      <span className="us-legend"><i className="us-dot us-dot-in" />输入<i className="us-dot us-dot-out" />输出<i className="us-dot us-dot-fail" />失败日</span>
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
          const y = PAD_TOP + f * (CHART_H - PAD_TOP - PAD_BOTTOM)
          return <line key={f} className="us-gridline" x1="0" x2={CHART_W} y1={y} y2={y} />
        })}
        <path className="us-area" d={area} fill="url(#us-area-fill)" />
        {line ? <path className="us-line" d={line} pathLength={1} /> : null}
      </svg>
      <div className="us-chart-overlay" aria-hidden>
        {points.map((p, i) => <span key={buckets[i].key} className="us-pline" style={{ left: `${p.x / CHART_W * 100}%`, bottom: `${(CHART_H - p.y) / CHART_H * 100}%` }} />)}
        {peakIndex >= 0 ? <span className="us-peak-pin" style={{ left: `${points[peakIndex].x / CHART_W * 100}%`, bottom: `${(CHART_H - points[peakIndex].y) / CHART_H * 100}%` }} /> : null}
        {buckets.map((b, i) => b.failed ? <span key={`f-${b.key}`} className="us-fail-pin" style={{ left: `${(i + 0.5) / buckets.length * 100}%` }} /> : null)}
      </div>
      <div className="us-chart-cols">
        {buckets.map((b, i) => {
          const amount = b.inputTokens + b.outputTokens
          return <div key={b.key} className="us-chart-col" title={`${b.full} · ${fmtTokens(amount)} tokens · ${b.runs} 次运行${b.failed ? ` · 失败 ${b.failed}` : ''}`} />
        })}
      </div>
    </div>
    <div className="us-chart-x">
      {buckets.map((b, i) => <span key={b.key}>{buckets.length <= 10 || (i % labelStep === 0 && buckets.length - 1 - i >= labelStep) || i === buckets.length - 1 ? b.label : ''}</span>)}
    </div>
  </div>
}

export function UsageView() {
  const [range, setRange] = useState<Range>('7d')
  // 数值与图表一律从这份快照读，范围也随它一起存：切范围时旧快照仍按旧范围展示，
  // 不会被当前选中的范围重新贴标签或重新分桶。
  const [snapshot, setSnapshot] = useState<UsageSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const refresh = useCallback(async () => {
    const request = ++requestSeq.current
    const requested = range
    const since = range === 'all' ? undefined : Date.now() - (range === '7d' ? 7 : 30) * 86_400_000
    setLoading(true)
    try {
      const next = await bridge.analytics.summary({ since })
      if (request !== requestSeq.current) return
      setSnapshot({ range: requested, summary: next })
      setError(null)
    } catch (cause) {
      if (request === requestSeq.current) setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (request === requestSeq.current) setLoading(false)
    }
  }, [range])
  useEffect(() => {
    void refresh()
    const off = bridge.tasks.onUpdated(() => { void refresh() })
    return () => {
      requestSeq.current++
      off()
    }
  }, [refresh])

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
  // 区间快照会因切换范围、删除任务或统计重算而合法下降；不适用 Math.max(prev, next) 锁定。
  // 若增加同范围、无重置语义的实时累计值，可用 display = Math.max(prev, next)，显式重置时须清空 prev。
  const tokens = total.inputTokens + total.outputTokens
  const failureRate = total.runs ? Math.round(total.failed / total.runs * 100) : 0
  const avgDuration = total.runs ? total.durationMs / total.runs : 0
  const costPerMTok = tokens ? total.costUsd / (tokens / 1_000_000) : 0
  // runs 覆盖该范围内所有运行记录：完成/失败/取消之外的都是仍在进行（或排队）的
  const pending = Math.max(0, total.runs - total.completed - total.failed - total.cancelled)
  const trendPeak = Math.max(1, ...trend.map((b) => b.inputTokens + b.outputTokens))
  const backendTotal = Math.max(1, summary.byBackend.reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0))
  const agentTokenMax = Math.max(1, ...summary.byAgent.map((row) => row.inputTokens + row.outputTokens))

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
        <div className="us-stats">
          <div className="us-stat us-stat-lead">
            <span className="us-stat-icon"><Coins size={15} /></span>
            <div className="us-stat-figure us-tokens">{fmtTokens(tokens)}</div>
            <span className="us-stat-label">Tokens 总消耗</span>
            <span className="us-stat-sub">输入 {fmtTokens(total.inputTokens)} · 输出 {fmtTokens(total.outputTokens)}</span>
          </div>
          <div className="us-stat">
            <span className="us-stat-icon"><Wallet size={15} /></span>
            <div className="us-stat-figure">{total.costUsd ? <>$<span className="us-figure-unit">{total.costUsd.toFixed(2)}</span></> : '—'}</div>
            <span className="us-stat-label">预估成本</span>
            <span className="us-stat-sub">{tokens && total.costUsd ? `$${costPerMTok.toFixed(3)} / 1M tok` : '暂无计费数据'}</span>
          </div>
          <div className="us-stat">
            <span className="us-stat-icon"><Activity size={15} /></span>
            <div className="us-stat-figure">{total.runs}</div>
            <span className="us-stat-label">运行次数</span>
            <span className="us-stat-sub">{total.runs
              ? <>成功 {total.completed} · 失败 {total.failed}{total.cancelled ? <> · 取消 {total.cancelled}</> : null}{pending ? <> · 进行中 {pending}</> : null} · 均次 {fmtDuration(avgDuration)}</>
              : '该时段没有运行'}</span>
          </div>
          <div className="us-stat us-stat-ring">
            <span className={`us-ring ${total.runs === 0 ? 'is-idle' : failureRate > 0 ? 'is-bad' : 'is-ok'}`}>
              <svg viewBox="0 0 48 48" width="54" height="54">
                <circle className="us-ring-bg" cx="24" cy="24" r="20" fill="none" strokeWidth="4.5" />
                <circle
                  className="us-ring-arc" cx="24" cy="24" r="20" fill="none" strokeWidth="4.5" strokeLinecap="round"
                  strokeDasharray={`${125.66 * failureRate / 100} 125.66`} transform="rotate(-90 24 24)"
                />
              </svg>
              <b>{failureRate}<small>%</small></b>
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
                  <small><i className={error.retryable ? 'us-chip us-chip-retry' : 'us-chip'}>{error.retryable ? '可重试' : error.code}</i></small>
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
              const amount = row.inputTokens + row.outputTokens
              const share = amount / backendTotal * 100
              const shareText = share > 0 && share < 1 ? '<1' : Math.round(share)
              const hue = BACKEND_HUES[index % BACKEND_HUES.length]
              return <div className="us-back-row" key={row.key} style={{ '--d': `${index * 50}ms`, '--hue': hue } as React.CSSProperties}>
                <span className="us-back-name"><i />{row.label}</span>
                <span className="us-back-meta">{row.runs} 次</span>
                <span className="us-back-track"><i style={{ width: `${Math.max(share, 2)}%` }} /></span>
                <b className="us-back-share">{shareText}%</b>
                <span className="us-back-tokens">{fmtTokens(amount)}</span>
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
              const amount = row.inputTokens + row.outputTokens
              return <tr key={row.key}>
                <td className="us-num us-rank">{pad2(index + 1)}</td>
                <td className="us-agent">{row.label}</td>
                <td className="us-num">{row.runs}</td>
                <td className="us-num us-ok-text">{row.completed}</td>
                <td className="us-num">{row.failed ? <span className="us-chip us-chip-fail">{row.failed}</span> : <span className="us-num-dim">0</span>}</td>
                <td>
                  <div className="us-token-cell">
                    <span>{fmtTokens(amount)}</span>
                    {amount ? <i style={{ width: `${Math.max(4, amount / agentTokenMax * 100)}%` }} /> : null}
                  </div>
                </td>
                <td className="us-num">{row.costUsd ? `$${row.costUsd.toFixed(2)}` : '—'}</td>
                <td className="us-num">{row.durationMs ? fmtDuration(row.durationMs) : '—'}</td>
              </tr>
            })}
          </tbody>
        </table></div> : <div className="us-blank"><Users size={20} /><span>「{RANGE_LABEL[scope]}」没有队员活动。</span></div>}
      </section>
      <footer className="us-foot" data-usage-scope={scope}>
        统计范围：{RANGE_LABEL[scope]} · 统计生成于 {fmtTime(summary.generatedAt)}{scopeSwitching ? ` · 正在加载「${RANGE_LABEL[range]}」` : ''}
      </footer>
    </div>
  </div>
}

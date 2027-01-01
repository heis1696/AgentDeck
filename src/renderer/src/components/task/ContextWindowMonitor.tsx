/**
 * 会话上下文窗口监测（视觉基准：docs/preview/context-window-monitor-v1.html）：
 * - ContextWindowTrigger：TaskComposer 底栏常驻环形胶囊 + 点击展开的详单 Popover；
 * - ContextWindowCard：RightDrawer「执行环境与用量」内嵌的紧凑监测块；
 * - ContextWindowBadge：WorkerPane 元信息行的 12px 环形徽章。
 *
 * 口径分工（与 src/shared/context-usage.ts 一致）：
 * - contextUsage 是「当前活跃会话最新单步请求的窗口占用」，用于环形/分段/预警；
 * - cumulativeUsage（TaskUsage）是「全会话跨轮计费累计」，只作参考，绝不混进窗口占比。
 * 样式全部走 polish/context-monitor.css（令牌 + color-mix，零硬编码色值/字号）。
 */
import { useMemo, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { Task, TaskContextUsage, TaskUsage } from '../../../../shared/types'
import type { ContextAlertTier } from '../../../../shared/context-usage'
import {
  CONTEXT_WINDOW_SOURCE_LABELS,
  backendSupportsNativeCompact,
  computeCacheHitRate,
  computeContextRatio,
  contextAlertTier,
  formatBreakdownLabel,
  formatContextPercent
} from '../../../../shared/context-usage'
import { fmtTime, fmtTokens } from '../../api'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

const TIER_LABELS: Record<ContextAlertTier, string> = { normal: '健康', warn: '偏高', critical: '告急' }
const EMPTY_LABEL = '等待采样'

function usedOf(usage?: TaskContextUsage): number {
  if (!usage || typeof usage.usedTokens !== 'number' || !Number.isFinite(usage.usedTokens)) return 0
  return Math.max(0, usage.usedTokens)
}

function maxOf(usage?: TaskContextUsage): number {
  if (!usage || typeof usage.maxTokens !== 'number' || !Number.isFinite(usage.maxTokens)) return 0
  return Math.max(0, usage.maxTokens)
}

function hasSample(usage?: TaskContextUsage): boolean {
  return usedOf(usage) > 0
}

function tierOf(usage?: TaskContextUsage): ContextAlertTier {
  return hasSample(usage) ? contextAlertTier(usage) : 'normal'
}

/** 环形 SVG：viewBox 固定 16×16，r=5.6（与视觉原型一致），尺寸由入参决定 */
function ContextRing({ ratio, tier, size }: { ratio: number | null; tier: ContextAlertTier; size: number }) {
  const r = 5.6
  const circumference = 2 * Math.PI * r
  const clamped = Math.max(0, Math.min(1, ratio ?? 0))
  const offset = circumference * (1 - clamped)
  return (
    <svg className="ctx-ring" style={{ width: size, height: size }} viewBox="0 0 16 16" aria-hidden="true">
      <circle className="ctx-ring-track" cx="8" cy="8" r={r} />
      <circle
        className={`ctx-ring-fill is-${tier}`}
        cx="8"
        cy="8"
        r={r}
        strokeDasharray={circumference.toFixed(2)}
        strokeDashoffset={offset.toFixed(2)}
      />
    </svg>
  )
}

interface ContextSegments {
  max: number
  cache: number
  uncached: number
  output: number
  /** 后端是否上报了分项（否则只有 usedTokens，只能画单色占用段） */
  hasParts: boolean
}

function readSegments(usage?: TaskContextUsage): ContextSegments {
  const max = maxOf(usage)
  const totalInput = typeof usage?.inputTokens === 'number' ? Math.max(0, usage.inputTokens) : usedOf(usage)
  const cache = typeof usage?.cacheReadTokens === 'number' ? Math.max(0, usage.cacheReadTokens) : 0
  const uncached = Math.max(0, totalInput - cache)
  const output = typeof usage?.outputTokens === 'number'
    ? Math.max(0, usage.outputTokens)
    : typeof usage?.reasoningTokens === 'number' ? Math.max(0, usage.reasoningTokens) : 0
  const hasParts = Boolean(usage) && (
    typeof usage?.inputTokens === 'number'
    || typeof usage?.cacheReadTokens === 'number'
    || typeof usage?.outputTokens === 'number'
    || typeof usage?.reasoningTokens === 'number'
  )
  return { max, cache, uncached, output, hasParts }
}

/** 归一化分项占比（tokens 优先，chars 兜底） */
function readBreakdown(usage?: TaskContextUsage): Array<{ key: string; label: string; pct: number; pctText: string }> {
  const items = usage?.breakdown ?? []
  const values = items.map((item) => (item.tokens && item.tokens > 0 ? item.tokens : item.chars && item.chars > 0 ? item.chars : 0))
  const sum = values.reduce((acc, value) => acc + value, 0)
  if (!sum) return []
  return items.map((item, index) => {
    const pct = (values[index] / sum) * 100
    return {
      key: `${item.source}-${index}`,
      label: formatBreakdownLabel(item.source),
      pct,
      pctText: pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`
    }
  })
}

function clampWidth(value: number): string {
  if (!Number.isFinite(value)) return '0%'
  return `${Math.max(0, Math.min(100, value)).toFixed(2)}%`
}

/* ------------------------------------------------------------------ 触发胶囊 + 详单浮层 */

export interface ContextWindowTriggerProps {
  contextUsage?: TaskContextUsage
  cumulativeUsage?: TaskUsage
  backend?: string
  status: Task['status']
  hasSession: boolean
  hasHandoff?: boolean
  compacting?: boolean
  onCompact?: () => Promise<void> | void
  onRelay?: () => Promise<void> | void
}

export function ContextWindowTrigger({
  contextUsage,
  cumulativeUsage,
  backend,
  status,
  hasSession,
  hasHandoff = false,
  compacting = false,
  onCompact,
  onRelay
}: ContextWindowTriggerProps) {
  const [open, setOpen] = useState(false)
  const [compactPending, setCompactPending] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const wrapRef = useRef<HTMLSpanElement>(null)
  // 接力在途锁（同步 ref）：状态更新前的连点不会再发起第二条接力
  const relayBusyRef = useRef(false)

  useInteractionLayer<HTMLSpanElement>({
    open,
    onClose: () => setOpen(false),
    kind: 'popover',
    name: 'context-window-monitor',
    closeOnOutside: true,
    restoreFocusRef: triggerRef,
    autoFocus: false,
    layerRef: wrapRef
  })

  const sampled = hasSample(contextUsage)
  const ratio = computeContextRatio(contextUsage)
  const tier = tierOf(contextUsage)
  const max = maxOf(contextUsage)
  const used = usedOf(contextUsage)
  const pctText = sampled ? formatContextPercent(ratio) : '--'
  const segments = readSegments(contextUsage)
  const breakdown = useMemo(() => readBreakdown(contextUsage), [contextUsage])
  const hitRate = computeCacheHitRate(contextUsage)
  const compactions = contextUsage?.compactions ?? 0
  const lastCompactedAt = contextUsage?.lastCompactedAt
  const remaining = sampled && max > 0 ? Math.max(0, max - used) : null
  const thresholdPct = contextUsage?.autoCompactThresholdTokens && max > 0
    ? (contextUsage.autoCompactThresholdTokens / max) * 100
    : null
  const sourceLabel = max > 0
    ? CONTEXT_WINDOW_SOURCE_LABELS[contextUsage?.maxTokensSource ?? 'inferred']
    : null
  const tierLabel = sampled ? TIER_LABELS[tier] : EMPTY_LABEL

  const cumulativeTotal = cumulativeUsage
    ? Math.max(cumulativeUsage.totalTokens || 0, (cumulativeUsage.inputTokens || 0) + (cumulativeUsage.outputTokens || 0))
    : 0

  const compactBusy = compacting || compactPending
  const statusBusy = status === 'running' || status === 'queued'
  const canCompact = backendSupportsNativeCompact(backend) && typeof onCompact === 'function'
  const compactDisabled = compactBusy || statusBusy || !hasSession
  const compactTitle = compactBusy
    ? '正在压缩会话上下文…'
    : statusBusy
      ? '任务执行中，本轮完成后再压缩上下文'
      : !hasSession
        ? '当前任务还没有可压缩的会话'
        : '请后端原生压缩当前会话上下文，释放上下文窗口占用'

  const relayDisabled = statusBusy || hasHandoff
  const relayTitle = statusBusy
    ? '任务执行中，本轮完成后再发起核对接力'
    : hasHandoff
      ? '已生成交接简报，无需重复接力'
      : '由后端核对当前阶段是否已完成，或未完成且有新进展时换会话续做'

  const runCompact = async () => {
    if (!onCompact || compactDisabled) return
    setCompactPending(true)
    try {
      await onCompact()
    } catch {
      // 宿主负责把失败原因 toast 出来，这里只收尾 busy
    } finally {
      setCompactPending(false)
    }
  }

  const runRelay = async () => {
    if (!onRelay || relayDisabled || relayBusyRef.current) return
    relayBusyRef.current = true
    try {
      await onRelay()
    } catch {
      // 同上：错误提示归宿主
    } finally {
      relayBusyRef.current = false
    }
  }

  const triggerTitle = sampled
    ? `会话上下文窗口 ${pctText} · ${fmtTokens(used)}${max > 0 ? ` / ${fmtTokens(max)}` : ''}`
    : contextUsage?.pendingMeasurement ? '会话上下文窗口：等待新采样' : '会话上下文窗口：等待首步采样'

  return (
    <span className="ctx-wrap" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`ctx-trigger is-${tier}${sampled ? '' : ' is-empty'}${open ? ' is-open' : ''}`}
        data-context-trigger={tier}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerTitle}
        title={triggerTitle}
        onClick={() => setOpen((current) => !current)}
      >
        <ContextRing ratio={ratio} tier={tier} size={15} />
        <span className="ctx-pct">{sampled ? (ratio === null ? fmtTokens(used) : pctText) : contextUsage?.pendingMeasurement ? '待采样' : '上下文'}</span>
        {sampled && max > 0 && <span className="ctx-frac">{fmtTokens(used)}/{fmtTokens(max)}</span>}
      </button>

      {open && (
        <div
          className="ctx-popover"
          data-context-popover={tier}
          role="dialog"
          aria-label="会话上下文窗口详情"
        >
          <div className="ctx-pop-head">
            <span className="ctx-pop-title">会话上下文窗口</span>
            <span className="ctx-pop-badges">
              {sourceLabel && <span className="ctx-chip is-src">{sourceLabel}</span>}
              <span className={`ctx-chip is-${tier}`}>{tierLabel}</span>
            </span>
          </div>

          <div className="ctx-model-row">
            <span className="ctx-model-name" title={contextUsage?.model}>{contextUsage?.model ?? '未知模型'}</span>
            <span className="mono">{backend ?? '—'}</span>
          </div>

          <div className="ctx-hero">
            <div className="ctx-hero-val">
              <strong>{sampled ? fmtTokens(used) : contextUsage?.pendingMeasurement ? '等待新采样' : '等待首步采样'}</strong>
              <span>/ {max > 0 ? fmtTokens(max) : '—'}</span>
            </div>
            <div className="ctx-hero-right">
              <span className={`ctx-hero-pct is-${tier}`}>{pctText}</span>
              <span className="ctx-hero-rem">剩余 {remaining === null ? '—' : fmtTokens(remaining)}</span>
            </div>
          </div>

          {contextUsage?.aggregateFallback && <p className="hint">仅有回合汇总，暂作估算。此读数不会触发续聊前压缩。</p>}
          <div className="ctx-bar-wrap">
            <div className="ctx-bar-track" role="img" aria-label={`上下文占用 ${pctText}`}>
              {segments.hasParts ? (
                <>
                  <span className="ctx-bar-seg is-cache" style={{ width: clampWidth(segments.max ? (segments.cache / segments.max) * 100 : 0) }} />
                  <span
                    className={`ctx-bar-seg ${tier === 'critical' ? 'is-critical' : 'is-input'}`}
                    style={{ width: clampWidth(segments.max ? (segments.uncached / segments.max) * 100 : 0) }}
                  />
                  <span className="ctx-bar-seg is-output" style={{ width: clampWidth(segments.max ? (segments.output / segments.max) * 100 : 0) }} />
                </>
              ) : (
                <span
                  className={`ctx-bar-seg ${tier === 'critical' ? 'is-critical' : tier === 'warn' ? 'is-warn' : 'is-input'}`}
                  style={{ width: clampWidth(ratio === null ? 0 : ratio * 100) }}
                />
              )}
              {thresholdPct !== null && (
                <span
                  className="ctx-bar-threshold"
                  style={{ left: clampWidth(thresholdPct) }}
                  title={`自动压缩阈值 ${Math.round(thresholdPct)}%`}
                />
              )}
            </div>
            <div className="ctx-legend">
              {segments.hasParts ? (
                <>
                  <span className="ctx-legend-item"><i className="ctx-dot is-cache" />缓存 {fmtTokens(segments.cache)}</span>
                  <span className="ctx-legend-item"><i className="ctx-dot is-input" />新增 {fmtTokens(segments.uncached)}</span>
                  <span className="ctx-legend-item"><i className="ctx-dot is-output" />输出 {fmtTokens(segments.output)}</span>
                </>
              ) : (
                <span className="ctx-legend-item">
                  <i className="ctx-dot is-input" />占用 {fmtTokens(used)}
                </span>
              )}
              {thresholdPct !== null && (
                <span className="ctx-legend-item"><i className="ctx-dot is-threshold" />压缩线 {Math.round(thresholdPct)}%</span>
              )}
            </div>
          </div>

          <div className="ctx-metrics">
            <div className="ctx-metric">
              <span className="ctx-metric-k">缓存命中率</span>
              <span className="ctx-metric-v">{hitRate === null ? '—' : `${(hitRate * 100).toFixed(1)}%`}</span>
            </div>
            <div className="ctx-metric" title={lastCompactedAt ? `最近压缩：${fmtTime(lastCompactedAt)}` : undefined}>
              <span className="ctx-metric-k">自动/手动压缩</span>
              <span className="ctx-metric-v">{compactions > 0 ? `已压缩 ${compactions} 次` : '未触发'}</span>
            </div>
            <div className="ctx-metric">
              <span className="ctx-metric-k">可用余量</span>
              <span className="ctx-metric-v">{remaining === null ? '—' : `${fmtTokens(remaining)} tokens`}</span>
            </div>
            <div className="ctx-metric">
              <span className="ctx-metric-k">会话累计消耗</span>
              <span className="ctx-metric-v">{cumulativeTotal > 0 ? fmtTokens(cumulativeTotal) : '暂无'}</span>
              <span className="ctx-metric-sub">全轮计费累计，非当前窗口</span>
            </div>
          </div>

          {breakdown.length > 0 && (
            <div className="ctx-breakdown">
              <div className="ctx-breakdown-title">上下文构成占比</div>
              {breakdown.map((item) => (
                <div className="ctx-bd-row" key={item.key}>
                  <span className="ctx-bd-label" title={item.label}>{item.label}</span>
                  <span className="ctx-bd-track"><i style={{ width: clampWidth(item.pct) }} /></span>
                  <span className="ctx-bd-pct">{item.pctText}</span>
                </div>
              ))}
            </div>
          )}

          {(tier === 'warn' || tier === 'critical') && sampled && (
            <div className={`ctx-advisory is-${tier}`}>
              {tier === 'critical'
                ? `上下文已占 ${pctText}，接近窗口上限。可先压缩会话；当前阶段还没做完且有新进展，或本阶段已完成时，可点「核对接力」由后端判断是否换会话续做。`
                : `上下文已达 ${pctText}${thresholdPct !== null ? `，接近自动压缩阈值（${Math.round(thresholdPct)}%）` : ''}。可先压缩会话；当前阶段还没做完且有新进展时，也可点「核对接力」由后端判断是否换会话续做。`}
            </div>
          )}

          {(canCompact || onRelay) && (
            <div className="ctx-actions">
              {canCompact && (
                <button
                  type="button"
                  className="btn"
                  data-context-compact
                  disabled={compactDisabled}
                  title={compactTitle}
                  onClick={() => { void runCompact() }}
                >
                  {compactBusy && <Loader2 className="ctx-spin" size={12} aria-hidden="true" />}
                  <span>{compactBusy ? '压缩中…' : '压缩上下文'}</span>
                </button>
              )}
              {onRelay && (
                <button
                  type="button"
                  className={`btn${tier === 'warn' || tier === 'critical' ? ' primary' : ''}`}
                  data-context-relay
                  disabled={relayDisabled}
                  title={relayTitle}
                  onClick={() => { void runRelay() }}
                >
                  核对接力
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </span>
  )
}

/* ------------------------------------------------------------------ RightDrawer 内嵌卡片 */

export interface ContextWindowCardProps {
  contextUsage?: TaskContextUsage
  cumulativeUsage?: TaskUsage
  backend?: string
  status: Task['status']
  hasSession: boolean
  compacting?: boolean
  onCompact?: () => Promise<void> | void
}

export function ContextWindowCard({
  contextUsage,
  cumulativeUsage,
  backend,
  status,
  hasSession,
  compacting = false,
  onCompact
}: ContextWindowCardProps) {
  const [pending, setPending] = useState(false)
  const sampled = hasSample(contextUsage)
  const ratio = computeContextRatio(contextUsage)
  const tier = tierOf(contextUsage)
  const max = maxOf(contextUsage)
  const used = usedOf(contextUsage)
  const pctText = sampled ? formatContextPercent(ratio) : '--'
  const segments = readSegments(contextUsage)
  const hitRate = computeCacheHitRate(contextUsage)
  const compactions = contextUsage?.compactions ?? 0
  const remaining = max > 0 ? Math.max(0, max - used) : null
  const cumulativeTotal = cumulativeUsage
    ? Math.max(cumulativeUsage.totalTokens || 0, (cumulativeUsage.inputTokens || 0) + (cumulativeUsage.outputTokens || 0))
    : 0

  const supported = backendSupportsNativeCompact(backend) && typeof onCompact === 'function'
  const busy = compacting || pending
  const statusBusy = status === 'running' || status === 'queued'
  const disabled = busy || statusBusy || !hasSession
  const title = busy
    ? '正在压缩会话上下文…'
    : statusBusy
      ? '任务执行中，本轮完成后再压缩上下文'
      : !hasSession
        ? '当前任务还没有可压缩的会话'
        : '请后端原生压缩当前会话上下文，释放窗口占用'

  const runCompact = async () => {
    if (!onCompact || disabled) return
    setPending(true)
    try {
      await onCompact()
    } catch {
      // 宿主负责 toast，这里只收尾 busy
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="ctx-drawer-block" data-context-card={tier}>
      <div className="ctx-drawer-top">
        <span className="ctx-drawer-title">上下文窗口</span>
        <span className="ctx-drawer-val mono">
          {sampled ? `${fmtTokens(used)} / ${max > 0 ? fmtTokens(max) : '—'} (${pctText})` : '-- / --'}
        </span>
      </div>
      <div className="ctx-bar-track is-compact" role="img" aria-label={`上下文占用 ${pctText}`}>
        {segments.hasParts ? (
          <>
            <span className="ctx-bar-seg is-cache" style={{ width: clampWidth(segments.max ? (segments.cache / segments.max) * 100 : 0) }} />
            <span
              className={`ctx-bar-seg ${tier === 'critical' ? 'is-critical' : 'is-input'}`}
              style={{ width: clampWidth(segments.max ? (segments.uncached / segments.max) * 100 : 0) }}
            />
            <span className="ctx-bar-seg is-output" style={{ width: clampWidth(segments.max ? (segments.output / segments.max) * 100 : 0) }} />
          </>
        ) : (
          <span
            className={`ctx-bar-seg ${tier === 'critical' ? 'is-critical' : tier === 'warn' ? 'is-warn' : 'is-input'}`}
            style={{ width: clampWidth(ratio === null ? 0 : ratio * 100) }}
          />
        )}
      </div>
      <div className="ctx-drawer-meta">
        <span className="mono" title={contextUsage?.model}>{contextUsage?.model ?? '未知模型'}</span>
        {max > 0 && <span>{CONTEXT_WINDOW_SOURCE_LABELS[contextUsage?.maxTokensSource ?? 'inferred']}</span>}
        <span>{hitRate === null ? '缓存 —' : `缓存 ${(hitRate * 100).toFixed(0)}%`}</span>
        <span>{compactions > 0 ? `压缩 ${compactions} 次` : '未压缩'}</span>
        {remaining !== null && <span>余量 {fmtTokens(remaining)}</span>}
        {cumulativeTotal > 0 && <span>累计 {fmtTokens(cumulativeTotal)}</span>}
      </div>
      {supported && (
        <div className="ctx-drawer-actions">
          <button type="button" className="btn mini" disabled={disabled} title={title} onClick={() => { void runCompact() }}>
            {busy && <Loader2 className="ctx-spin" size={11} aria-hidden="true" />}
            <span>{busy ? '压缩中…' : '压缩'}</span>
          </button>
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ WorkerPane 紧凑徽章 */

export interface ContextWindowBadgeProps {
  contextUsage?: TaskContextUsage
  backend?: string
}

export function ContextWindowBadge({ contextUsage, backend }: ContextWindowBadgeProps) {
  if (!contextUsage) return null
  const sampled = hasSample(contextUsage)
  const ratio = computeContextRatio(contextUsage)
  const tier = tierOf(contextUsage)
  const used = usedOf(contextUsage)
  const max = maxOf(contextUsage)
  const pctText = sampled ? formatContextPercent(ratio) : '--'
  const hitRate = computeCacheHitRate(contextUsage)
  const compactions = contextUsage.compactions ?? 0
  const title = `上下文：${fmtTokens(used)} / ${max > 0 ? fmtTokens(max) : '未知上限'} (${pctText})${
    hitRate === null ? '' : ` · 缓存命中 ${(hitRate * 100).toFixed(1)}%`
  } · 压缩 ${compactions} 次${backend ? ` · ${backend}` : ''}`
  return (
    <span className={`ctx-worker-badge is-${tier}`} data-context-worker-badge={tier} title={contextUsage.pendingMeasurement ? '上下文等待新采样' : title}>
      <ContextRing ratio={ratio} tier={tier} size={12} />
      <span>{contextUsage.pendingMeasurement ? '待采样' : sampled && ratio === null ? fmtTokens(used) : pctText}</span>
    </span>
  )
}

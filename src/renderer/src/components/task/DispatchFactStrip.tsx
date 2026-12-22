import { Fragment, useState } from 'react'
import type {
  DispatchRecordStatusTone,
  DispatchSpanSummary,
  DispatchSummaryTone
} from '../../../../shared/dispatch-identity'
import { fmtTime } from '../../api'

export const DISPATCH_FACT_STRIP_PREF_KEY = 'agentdeck:dispatch-fact-strip'

const TONE_CLASS: Readonly<Record<DispatchSummaryTone, string>> = {
  ok: 'df-ok',
  progress: 'df-progress',
  warn: 'df-warn',
  fail: 'df-fail',
  neutral: '',
  unknown: 'df-unknown'
}

const RECORD_STATUS_CLASS: Readonly<Record<DispatchRecordStatusTone, string>> = {
  queued: 's-queued',
  running: 's-running',
  done: 's-done',
  failed: 's-failed',
  cancelled: 's-cancelled'
}

const HISTORY_VISIBLE_CAP = 3

/** 读取本地隐藏偏好：agentdeck:dispatch-fact-strip === 'off' 时整条不渲染（默认显示） */
export function isDispatchFactStripHidden(): boolean {
  try {
    const storage = typeof window !== 'undefined' && window.localStorage
      ? window.localStorage
      : (typeof localStorage !== 'undefined' ? localStorage : undefined)
    if (!storage) return false
    return storage.getItem(DISPATCH_FACT_STRIP_PREF_KEY) === 'off'
  } catch {
    return false
  }
}

/** 提取事实条可搜索文本（供时间线页内搜索并入对应跨度末回合） */
export function dispatchSummarySearchText(summary: DispatchSpanSummary): string {
  const parts: string[] = [summary.headline]
  if (summary.sub) parts.push(summary.sub)
  const { detail } = summary
  if (detail.unavailableNote) {
    parts.push(detail.unavailableNote)
    return parts.join('\n')
  }
  for (const rec of detail.records) {
    if (rec.to) parts.push(rec.to)
    if (rec.promptExcerpt) parts.push(rec.promptExcerpt)
    if (rec.failReason) parts.push(rec.failReason)
  }
  if (detail.rejections) {
    for (const item of detail.rejections.items) {
      if (item.label) parts.push(item.label)
    }
    if (detail.rejections.last?.reason) parts.push(detail.rejections.last.reason)
  }
  if (detail.decision) {
    if (detail.decision.label) parts.push(detail.decision.label)
    if (detail.decision.reason) parts.push(detail.decision.reason)
  }
  return parts.join('\n')
}

export interface DispatchFactStripProps {
  summary: DispatchSpanSummary | null
  onOpenChild?: (childTaskId: string) => void
  canOpenChild?: (childTaskId: string) => boolean
}

export function DispatchFactStrip({
  summary,
  onOpenChild,
  canOpenChild
}: DispatchFactStripProps) {
  const [openSpanId, setOpenSpanId] = useState<string | null>(null)

  if (!summary || isDispatchFactStripHidden()) return null

  const open = openSpanId === summary.spanId
  const toggle = () => {
    setOpenSpanId((prev) => (prev === summary.spanId ? null : summary.spanId))
  }

  const toneClass = TONE_CLASS[summary.tone] ?? ''
  // 唯一允许读取 variant 的位置：variant === 'none' 标题降为字重 500、dim 色
  const isNone = summary.variant === 'none'
  const rootClass = [
    'dispatch-fact',
    toneClass,
    isNone ? 'df-none' : '',
    open ? 'is-open' : ''
  ].filter(Boolean).join(' ')

  const canNavigate = (childTaskId: string | undefined): childTaskId is string =>
    Boolean(childTaskId && onOpenChild && (!canOpenChild || canOpenChild(childTaskId)))

  const { detail } = summary
  const hasUnavailable = Boolean(detail.unavailableNote)
  const hasRecords = !hasUnavailable && detail.records.length > 0
  const hasRejections = !hasUnavailable && Boolean(detail.rejections && detail.rejections.count > 0)
  const hasInvestigations = !hasUnavailable && detail.investigations > 0
  const hasDecision = !hasUnavailable && Boolean(detail.decision)
  const hasHistory = !hasUnavailable && summary.counts.created === 0 && Boolean(
    detail.history && (detail.history.latestRecords.length > 0 || detail.history.totalCreated > 0)
  )
  const hasPruned = !hasUnavailable && detail.recordsPruned > 0
  const hasAnySection =
    hasUnavailable
    || hasRecords
    || hasRejections
    || hasInvestigations
    || hasDecision
    || hasHistory
    || hasPruned

  const visibleHistory = hasHistory && detail.history
    ? detail.history.latestRecords.slice(0, HISTORY_VISIBLE_CAP)
    : []
  const historyMoreCount = hasHistory && detail.history
    ? Math.max(0, Math.max(detail.history.totalCreated, detail.history.latestRecords.length) - visibleHistory.length)
    : 0
  const historyTime = hasHistory && detail.history ? fmtTime(detail.history.latestSpanOpenedAt) : ''
  const historyHasOpenLink = visibleHistory.some((rec) => canNavigate(rec.childTaskId))

  return (
    <div className={rootClass} data-span-id={summary.spanId}>
      <button
        type="button"
        className="dispatch-fact-bar"
        aria-expanded={open}
        onClick={toggle}
      >
        <span className="dispatch-fact-dot" aria-hidden="true" />
        <span className="dispatch-fact-tag">调度</span>
        <b className="dispatch-fact-head">{summary.headline}</b>
        {summary.sub && (
          <span className="dispatch-fact-sub" title={summary.sub}>· {summary.sub}</span>
        )}
        <span className="dispatch-fact-caret" aria-hidden="true">›</span>
      </button>

      {open && (
        <div className="dispatch-fact-body">
          {hasUnavailable ? (
            <div className="df-section">
              <div className="df-note">{detail.unavailableNote}</div>
            </div>
          ) : (
            <>
              {hasRecords && (
                <div className="df-section">
                  <div className="df-section-title">开发派单</div>
                  {detail.records.map((rec) => {
                    const statusClass = RECORD_STATUS_CLASS[rec.statusTone] ?? 's-done'
                    const navigable = canNavigate(rec.childTaskId)
                    return (
                      <Fragment key={rec.dispatchId}>
                        {navigable ? (
                          <button
                            type="button"
                            className="df-row df-row-action"
                            onClick={() => onOpenChild!(rec.childTaskId!)}
                          >
                            <span className="df-row-who" title={rec.to}>{rec.to}</span>
                            <span className="df-row-what" title={rec.promptExcerpt}>{rec.promptExcerpt}</span>
                            <span className={`df-state ${statusClass}`}>{rec.statusLabel}</span>
                          </button>
                        ) : (
                          <div className="df-row">
                            <span className="df-row-who" title={rec.to}>{rec.to}</span>
                            <span className="df-row-what" title={rec.promptExcerpt}>{rec.promptExcerpt}</span>
                            <span className={`df-state ${statusClass}`}>{rec.statusLabel}</span>
                          </div>
                        )}
                        {rec.failReason && (
                          <div className="df-note df-row-note">{rec.failReason}</div>
                        )}
                      </Fragment>
                    )
                  })}
                </div>
              )}

              {hasRejections && detail.rejections && (
                <div className="df-section">
                  <div className="df-section-title">未受理 {detail.rejections.count}</div>
                  {detail.rejections.items.length > 0 ? (
                    detail.rejections.items.map((item) => (
                      <div className="df-row" key={item.code}>
                        <span className="df-row-who" title={item.label}>{item.label}</span>
                        <span className="df-row-what">{item.count} 次</span>
                        <span />
                      </div>
                    ))
                  ) : detail.rejections.last ? (
                    <div className="df-row">
                      <span className="df-row-who" title={detail.rejections.last.label}>{detail.rejections.last.label}</span>
                      <span className="df-row-what">{detail.rejections.count} 次</span>
                      <span />
                    </div>
                  ) : null}
                  {detail.rejections.last?.reason && (
                    <div className="df-note">{detail.rejections.last.reason}</div>
                  )}
                </div>
              )}

              {hasInvestigations && (
                <div className="df-section">
                  <div className="df-section-title">只读调查</div>
                  <div>只读调查 {detail.investigations} 单</div>
                </div>
              )}

              {hasDecision && detail.decision && (
                <div className="df-section">
                  <div className="df-section-title">领队说明</div>
                  <div className="df-reason">
                    {detail.decision.label}
                    {detail.decision.reason ? ` · ${detail.decision.reason}` : ''}
                  </div>
                </div>
              )}

              {hasHistory && detail.history && (
                <div className="df-section">
                  <div className="df-section-title">
                    最近一批交付{historyTime ? ` · ${historyTime}` : ''}
                  </div>
                  {visibleHistory.map((rec) => {
                    const navigable = canNavigate(rec.childTaskId)
                    return (
                      <div className="df-row" key={rec.dispatchId}>
                        <span className="df-row-who" title={rec.to}>{rec.to}</span>
                        <span className="df-row-what" title={rec.promptExcerpt}>{rec.promptExcerpt}</span>
                        {navigable ? (
                          <button
                            type="button"
                            className="df-link"
                            onClick={() => onOpenChild!(rec.childTaskId)}
                          >
                            打开
                          </button>
                        ) : (
                          <span />
                        )}
                      </div>
                    )
                  })}
                  {historyMoreCount > 0 && (
                    <div className="df-note">
                      {historyHasOpenLink
                        ? `另有 ${historyMoreCount} 张，点「打开」进入子单后可在任务树里查看全部。`
                        : `另有 ${historyMoreCount} 张历史交付。`}
                    </div>
                  )}
                </div>
              )}

              {hasPruned && (
                <div className="df-section">
                  <div className="df-note">另有 {detail.recordsPruned} 条记录已归档</div>
                </div>
              )}

              {!hasAnySection && (
                <div className="df-section">
                  <div className="df-note">本跨度未记录开发派单、拒单或调度说明。</div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

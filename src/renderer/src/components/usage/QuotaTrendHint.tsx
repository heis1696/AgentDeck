import { memo } from 'react'
import { TrendingDown } from 'lucide-react'
import type { QuotaTrend, QuotaWindow } from '../../../../shared/subscriptions'
import { isValidResetTimestamp } from './subscriptionMeta'
import { formatResetClock } from './subscriptionVisuals'
import '../../polish/usage-breakdown.css'

/** 窗口配额趋势的展示视图：全部字段就绪才算可见，绝不半真半假地外推 */
export interface QuotaTrendView {
  /** 趋势是否可信、值得展示（预算行 + 可选耗尽预测） */
  visible: boolean
  /** 「每小时可用 X%」文案 */
  budgetText: string | null
  /** 「按近期耗速预计 HH:MM 耗尽」文案（仅未来且早于重置窗口时才有） */
  exhaustionText: string | null
  /** 悬浮说明：采样数与估算性质（不是告警、不是剩余额度真值） */
  tooltip: string | null
}

const HIDDEN: QuotaTrendView = { visible: false, budgetText: null, exhaustionText: null, tooltip: null }

/** 百分点/小时文案：整数不带小数，其余保留一位（6 → 6%，6.25 → 6.3%） */
function formatBudgetPerHour(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1)
}

/**
 * 判定窗口配额趋势（QuotaWindow.trend）是否可信并可展示。任一条件不满足就整段隐藏：
 * 无数据 / staleReason（最近拉取失败，样本已不可信）/ 无有效样本 / 速率非正或非有限 /
 * 观察时间戳缺失或来自未来（时钟回拨）/ 观察过期（validUntil 已到）/ 重置窗口已过（读数属上一周期）。
 * 耗尽预测只在「未来发生且早于重置」时给出——重置会先到时外推失真，宁可不报；
 * 结果仅为估算参考，不得当作告警或剩余额度的真值。
 */
export function resolveQuotaTrendView(window: QuotaWindow, now = Date.now()): QuotaTrendView {
  const trend: QuotaTrend | undefined = window.trend
  const safeNow = Number.isFinite(now) ? now : Date.now()
  if (!trend || window.staleReason) return HIDDEN
  const { observedAt, validUntil, sampleCount, budgetPerHour, exhaustionAt } = trend
  if (!Number.isFinite(budgetPerHour) || budgetPerHour <= 0) return HIDDEN
  if (!Number.isFinite(sampleCount) || !Number.isInteger(sampleCount) || sampleCount < 1) return HIDDEN
  if (!Number.isFinite(observedAt) || observedAt > safeNow) return HIDDEN
  if (!Number.isFinite(validUntil) || safeNow >= validUntil) return HIDDEN
  const resetAt = isValidResetTimestamp(window.resetAt) ? window.resetAt : undefined
  if (resetAt === undefined || resetAt <= safeNow || validUntil > resetAt || safeNow - observedAt >= 3_600_000) return HIDDEN
  if (window.remainingPercent == null && window.usedPercent == null) return HIDDEN
  const budgetText = `每小时可用 ${formatBudgetPerHour(budgetPerHour)}%`
  const tooltip = sampleCount === 1 ? '按剩余额度和重置时间计算匀速预算，尚无耗速估算' : `按最近 ${sampleCount} 次采样估算耗速，仅供参考，不作为告警`
  const exhaustionMs = typeof exhaustionAt === 'number' && Number.isFinite(exhaustionAt) ? exhaustionAt : null
  const exhaustionFuture = exhaustionMs !== null && exhaustionMs > safeNow
  const exhaustionBeforeReset = sampleCount >= 2 && exhaustionFuture && exhaustionMs < resetAt
  const exhaustionClock = exhaustionFuture ? formatResetClock(exhaustionMs, safeNow) : null
  const exhaustionText = exhaustionFuture && exhaustionBeforeReset && exhaustionClock
    ? `按近期耗速预计 ${exhaustionClock} 耗尽`
    : null
  return { visible: true, budgetText, exhaustionText, tooltip }
}

/** 配额窗口趋势轻提示：一行中性灰估算（预算 + 可选耗尽时刻），不可信时渲染为空 */
export const QuotaTrendHint = memo(function QuotaTrendHint({ window, now }: { window: QuotaWindow; now?: number }) {
  const view = resolveQuotaTrendView(window, now)
  if (!view.visible) return null
  return (
    <div className="quota-trend-hint" data-quota-trend title={view.tooltip ?? undefined}>
      <TrendingDown size={11} aria-hidden="true" />
      <span>{view.budgetText}</span>
      {view.exhaustionText ? <span className="quota-trend-exhaustion">{view.exhaustionText}</span> : null}
    </div>
  )
})

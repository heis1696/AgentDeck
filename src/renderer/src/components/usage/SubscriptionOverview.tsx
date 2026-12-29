import { useMemo, type CSSProperties } from 'react'
import type { QuotaAlertTiers, SubscriptionAccountView, SubscriptionProvider } from '../../../../shared/subscriptions'
import { quotaWindowShortLabel } from './QuotaMatrix'
import { PROVIDER_META, findTightestWindow, formatAccountHeading, hasValidResetTimestamp, summarizeProviderGroup, type ProviderAccountGroup } from './subscriptionMeta'
import { ProviderIconBadge, computeQuotaWindowView, useQuotaClockNow } from './subscriptionVisuals'

/** 订阅总览：左侧是全部账号里最紧张的一项额度，右侧逐家列出最低剩余，点击跳到对应分组 */
export function SubscriptionOverview({ accounts, groups, alertTiers, onSelect, now: nowProp }: {
  accounts: readonly SubscriptionAccountView[]
  groups: readonly ProviderAccountGroup[]
  alertTiers: QuotaAlertTiers
  onSelect: (provider: SubscriptionProvider) => void
  now?: number
}) {
  const hasResetDeadline = useMemo(() => hasValidResetTimestamp(accounts), [accounts])
  const localNow = useQuotaClockNow(nowProp === undefined && hasResetDeadline, accounts)
  const now = nowProp ?? localNow
  const tightest = findTightestWindow(accounts)
  const view = tightest ? computeQuotaWindowView(tightest.window, alertTiers, now) : null
  const meta = tightest ? PROVIDER_META[tightest.account.provider] : null
  const accountName = tightest && meta
    ? formatAccountHeading(tightest.account, meta.label) || tightest.account.email || tightest.account.label
    : null

  return (
    <section className="us-ov" aria-label="订阅总览" data-subscription-overview>
      <div className="us-ov-lead">
        <span className="us-ov-kicker">当前最低余量</span>
        {tightest && view && meta ? (
          <>
            <div className="us-ov-reading">
              <strong className={`us-ov-num ${view.tone}`}>{view.rem}<small>%</small></strong>
              <div className="us-ov-what">
                <b>{meta.shortLabel} · {quotaWindowShortLabel(tightest.window)}</b>
                <span title={accountName ?? undefined}>{accountName}</span>
              </div>
            </div>
            <span className="quota-matrix-track" aria-hidden="true"><i className={view.tone} style={{ width: `${view.remPct}%` }} /></span>
            <span className="us-ov-reset">{view.resetTooltip ?? '未提供重置时间'}</span>
          </>
        ) : <span className="us-ov-none">暂无百分比额度读数</span>}
      </div>
      <div className="us-ov-grid">
        {groups.map(({ provider, accounts: groupAccounts }) => {
          const summary = summarizeProviderGroup(groupAccounts, alertTiers)
          const min = summary.minRemainingPercent
          const value = min !== null ? `${min}%` : summary.balanceSummary ?? (summary.errorCount ? '异常' : '暂无读数')
          const tone = min !== null ? summary.minTone : summary.balanceSummary ? '' : summary.errorCount ? 'is-bad' : 'is-unknown'
          return (
            <button
              key={provider}
              type="button"
              className="us-ov-cell"
              style={{ '--hue': PROVIDER_META[provider].hue } as CSSProperties}
              title={`查看 ${PROVIDER_META[provider].label}`}
              onClick={() => onSelect(provider)}
            >
              <span className="us-ov-cell-top">
                <ProviderIconBadge provider={provider} size="sm" />
                <span className="us-ov-cell-name">{PROVIDER_META[provider].shortLabel}</span>
              </span>
              <strong className={`us-ov-cell-num ${tone}`}>{value}</strong>
              {min !== null
                ? <span className="quota-matrix-track" aria-hidden="true"><i className={summary.minTone} style={{ width: `${min}%` }} /></span>
                : <span className="us-ov-cell-note">{summary.balanceSummary ? '账户余额' : summary.errorCount ? '需要处理' : '刷新后显示'}</span>}
            </button>
          )
        })}
      </div>
    </section>
  )
}

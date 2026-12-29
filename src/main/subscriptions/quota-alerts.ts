import { QUOTA_ALERT_LEVELS, quotaWindowCrossedAlertLevels, quotaWindowRemainingPercent } from '../../shared/subscriptions'
import type { QuotaAlert, QuotaWindow } from '../../shared/subscriptions'
import type { PersistedState, StoredAccount } from './types'
import { redactSecrets } from './utils'

export function collectQuotaAlerts(account: StoredAccount, fresh: QuotaWindow[], state: PersistedState): QuotaAlert[] {
  if (!fresh.length) return []
  const alerts: QuotaAlert[] = []
  const tiers = state.alertTiers
  const ledger = new Map(Object.entries(state.alertedTiers[account.id] ?? {}))
  const redact = redactSecrets([account.accessToken, account.refreshToken ?? ''])
  for (const window of fresh) {
    const rem = quotaWindowRemainingPercent(window)
    if (rem === null) continue
    const prior = (ledger.get(window.id) ?? []).filter(level => rem <= tiers[level].remainingPercent)
    const crossed = quotaWindowCrossedAlertLevels(window, tiers)
    const newlyCrossed = crossed.filter(level => !prior.includes(level))
    // 一次跨多档取最严重一条，其余档位一并记账；缺失或未观测窗口的档位保持原状。
    const level = newlyCrossed.at(-1)
    if (level) {
      alerts.push({
        accountId: account.id, accountLabel: redact(account.label), provider: account.provider,
        window: { ...window }, level, thresholdRemainingPercent: tiers[level].remainingPercent
      })
    }
    const next = QUOTA_ALERT_LEVELS.filter(level => prior.includes(level) || crossed.includes(level))
    if (next.length) ledger.set(window.id, next)
    else ledger.delete(window.id)
  }
  if (ledger.size) state.alertedTiers[account.id] = Object.fromEntries(ledger)
  else delete state.alertedTiers[account.id]
  return alerts
}

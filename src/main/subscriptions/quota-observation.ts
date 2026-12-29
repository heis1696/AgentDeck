import { quotaWindowRemainingPercent } from '../../shared/subscriptions'
import type { QuotaStaleReason, QuotaWindow, SubscriptionQuota } from '../../shared/subscriptions'
import { PROVIDER_DEFAULT_LABELS } from './constants'
import type { AccountQuotaState, QuotaCooldown, StoredAccount } from './types'
import { observationFields } from './utils'

export type QuotaAttempt = { at: number } & (
  | { quota: SubscriptionQuota; projectId?: string }
  | { error: string; reason: Exclude<QuotaStaleReason, 'partial'>; cooldown?: QuotaCooldown }
)

function hasWindowValue(window: QuotaWindow): boolean {
  return quotaWindowRemainingPercent(window) !== null || Number.isFinite(window.used) || Number.isFinite(window.limit)
}

export function quotaQuality(quota: SubscriptionQuota): 'valid' | 'partial' | 'empty' {
  const count = quota.windows.filter(hasWindowValue).length
  const hasCredits = !!quota.credits && (!!quota.credits.remaining || quota.credits.unlimited === true || quota.quality === 'valid')
  if (!count && !hasCredits) return 'empty'
  return count < quota.windows.length || quota.quality === 'partial' ? 'partial' : 'valid'
}

export function latestQuotaTime(account: StoredAccount): number {
  return Math.max(account.lastCheckedAt ?? -Infinity, account.lastAttemptAt ?? -Infinity,
    account.observedAt ?? -Infinity, account.quota?.checkedAt ?? -Infinity, account.quota?.observedAt ?? -Infinity,
    ...(account.quota?.windows ?? []).map(window => Math.max(window.observedAt ?? -Infinity, window.lastAttemptAt ?? -Infinity)))
}

function stripTrend(window: QuotaWindow): QuotaWindow {
  if (!('trend' in window)) return window
  const { trend: _trend, ...rest } = window
  return rest
}

function cleanQuota(quota: SubscriptionQuota | undefined): SubscriptionQuota | undefined {
  if (!quota) return undefined
  return { ...quota, windows: quota.windows.map(stripTrend) }
}

export function quotaState(account: AccountQuotaState): AccountQuotaState {
  const { lastCheckedAt, quota, error, status, cooldown } = account
  return { ...observationFields(account), lastCheckedAt, quota: cleanQuota(quota), error, status, cooldown }
}

export function restoreLegacyObservation(account: StoredAccount): StoredAccount {
  const quota = account.quota
  if (!quota) return account
  if (!Array.isArray(quota.windows)) {
    delete account.quota
    return account
  }
  const strippedWindows = quota.windows.map(stripTrend)
  if (quota.quality) {
    account.quota = { ...quota, windows: strippedWindows }
    return account
  }
  const lastAttemptAt = account.lastCheckedAt ?? quota.checkedAt
  const quality = quotaQuality(quota)
  const reason = account.status === 'error' || account.status === 'expired' ? account.status
    : quality === 'empty' || quality === 'partial' ? quality : undefined
  account.observedAt = quality === 'empty' ? undefined : quota.checkedAt
  account.lastAttemptAt = lastAttemptAt
  account.staleReason = reason
  if (quality === 'empty' && account.status === 'ok') account.status = 'error'
  account.quota = {
    ...quota, observedAt: account.observedAt, lastAttemptAt, source: account.source, staleReason: reason,
    quality: reason === 'error' || reason === 'expired' ? 'unavailable' : quality,
    windows: strippedWindows.map(window => ({
      ...window, source: account.source, lastAttemptAt,
      observedAt: hasWindowValue(window) ? quota.checkedAt : undefined,
      staleReason: reason === 'partial' && hasWindowValue(window) ? undefined : reason
    }))
  }
  return account
}

export function applyQuotaAttempt(account: StoredAccount, attempt: QuotaAttempt): QuotaWindow[] {
  const { at } = attempt
  const source = account.source
  const prior = account.quota
  account.lastAttemptAt = at
  account.lastCheckedAt = at

  const incoming = 'quota' in attempt ? attempt.quota : undefined
  const quality = incoming ? quotaQuality(incoming) : undefined
  if ('error' in attempt || quality === 'empty') {
    const reason = 'error' in attempt ? attempt.reason : 'empty'
    const cooldown = 'error' in attempt ? attempt.cooldown : undefined
    const retryAt = cooldown?.retryAt
    account.status = reason === 'expired' ? 'expired' : 'error'
    account.error = 'error' in attempt ? attempt.error : `${PROVIDER_DEFAULT_LABELS[account.provider]} 配额接口返回空数据（HTTP 200 无有效额度）`
    account.staleReason = reason
    account.cooldown = cooldown
    account.retryAt = retryAt
    const windows = prior?.windows.length ? prior.windows : incoming?.windows ?? []
    account.quota = {
      ...prior, checkedAt: prior?.checkedAt ?? at, observedAt: account.observedAt, lastAttemptAt: at, retryAt, source,
      staleReason: reason, quality: reason === 'empty' ? 'empty' : 'unavailable',
      windows: windows.map(window => ({
        ...stripTrend(window), lastAttemptAt: at, retryAt, staleReason: reason, source
      }))
    }
    return []
  }

  // 明确缺数值的窗口沿用上次读数。完整响应可移除套餐已不再提供的窗口。
  const fresh: QuotaWindow[] = []
  const staleReason = quality === 'partial' ? 'partial' : undefined
  const previous = new Map(prior?.windows.map(window => [window.id, window]))
  const windows = attempt.quota.windows.map<QuotaWindow>(window => {
    const old = previous.get(window.id)
    previous.delete(window.id)
    if (!hasWindowValue(window)) {
      return { ...stripTrend(old ?? window), lastAttemptAt: at, retryAt: undefined, staleReason, source }
    }
    const observed = { ...stripTrend(window), observedAt: at, lastAttemptAt: at, source }
    fresh.push(observed)
    return observed
  })
  if (staleReason) {
    for (const window of previous.values()) windows.push({ ...stripTrend(window), lastAttemptAt: at, retryAt: undefined, staleReason, source })
  }
  account.quota = {
    ...attempt.quota, windows, checkedAt: at, observedAt: at, lastAttemptAt: at, staleReason, source, quality,
    ...(prior?.plan && !attempt.quota.plan ? { plan: prior.plan } : {}),
    ...(prior?.email && !attempt.quota.email ? { email: prior.email } : {}),
    ...(staleReason && !attempt.quota.credits && prior?.credits ? { credits: prior.credits } : {})
  }
  account.observedAt = at
  account.staleReason = staleReason
  delete account.cooldown
  delete account.retryAt
  delete account.error
  account.status = 'ok'
  if (attempt.projectId) account.projectId = attempt.projectId
  if (attempt.quota.plan) account.plan = attempt.quota.plan
  if (attempt.quota.email) {
    account.email = attempt.quota.email
    if (!account.label.includes(account.email)) account.label = `${PROVIDER_DEFAULT_LABELS[account.provider]} (${account.email})`
  }
  return fresh
}

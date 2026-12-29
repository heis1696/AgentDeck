import type { Automation } from '../shared/types'
import {
  DEFAULT_QUOTA_ALERT_TIERS,
  quotaWindowRemainingPercent,
  type QuotaAlertTiers,
  type QuotaObservation,
  type QuotaWindow,
  type SubscriptionAccountView,
  type SubscriptionProvider
} from '../shared/subscriptions'

export interface QuotaGuardResult {
  blocked: boolean
  quotaNote: string
}

const BACKEND_PROVIDER: Record<string, SubscriptionProvider> = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
  dsh: 'deepseek',
  deepseek: 'deepseek',
  kimi: 'kimi',
  glm: 'glm'
}

export function resolveQuotaProvider(agentBackend: string | undefined): SubscriptionProvider | undefined {
  const key = (agentBackend ?? '').trim().toLowerCase()
  return Object.hasOwn(BACKEND_PROVIDER, key) ? BACKEND_PROVIDER[key] : undefined
}

// 订阅定时刷新每 30 分钟一次，允许错过一个周期。
const MAX_AGE_MS = 2 * 30 * 60_000

function isRecent(timestamp: number | undefined, now: number): boolean {
  return timestamp !== undefined && timestamp > 0 && timestamp <= now && now - timestamp <= MAX_AGE_MS
}

function isLimited(observation: QuotaObservation, now: number): boolean {
  return observation.staleReason === 'rate-limited' || (observation.retryAt ?? 0) > now
}

function remainingPercent(window: QuotaWindow): number | null {
  const value = window.remainingPercent ?? window.usedPercent
  if (value === null || value < 0 || value > 100) return null
  return quotaWindowRemainingPercent(window)
}

function checkAccount(account: SubscriptionAccountView, now: number): QuotaGuardResult | undefined {
  const { provider, quota, status } = account
  const attempt = account.lastAttemptAt ?? account.lastCheckedAt ?? quota?.lastAttemptAt ?? account.observedAt
  const expired = status === 'expired' || account.staleReason === 'expired' || quota?.staleReason === 'expired'
  if (expired && isRecent(attempt ?? account.expiresAt, now)) {
    return { blocked: true, quotaNote: `${provider} 账号身份已过期，熔断跳过` }
  }
  // 旧版仅通过错误文案标记 HTTP 429，记录中只使用固定说明。
  const legacyLimit = status === 'error' && /\b429\b|请求过于频繁|限流|rate[ _-]?limit/i.test(account.error ?? '')
  if (legacyLimit || isLimited(account, now) || (quota && isLimited(quota, now))) {
    return { blocked: false, quotaNote: `${provider} 配额查询受限，放行` }
  }
  // 旧版仅记录账号错误与检查时间。失败后保留的窗口不能作为当前配额。
  if (status === 'error' && !quota && !account.staleReason && isRecent(attempt, now)) {
    return { blocked: true, quotaNote: `${provider} 账号异常，熔断跳过` }
  }
  // 部分响应仍可能含有刚更新的窗口，保留旧值的窗口由下方逐项过滤。
  const stale = [account.staleReason, quota?.staleReason].some(reason => reason && reason !== 'partial')
  if (expired || status === 'error' || stale ||
      quota?.quality === 'empty' || quota?.quality === 'unavailable') {
    return { blocked: false, quotaNote: `${provider} 账号状态或配额观测不可用，放行` }
  }
  return undefined
}

export function checkQuotaGuard(
  agentBackend: string | undefined,
  quotaGuard: Automation['quotaGuard'],
  subscriptionAccounts: SubscriptionAccountView[] | undefined,
  alertTiers: QuotaAlertTiers | undefined,
  now = Date.now()
): QuotaGuardResult {
  if (!quotaGuard || quotaGuard === 'off') return { blocked: false, quotaNote: '配额熔断已关闭' }
  const provider = resolveQuotaProvider(agentBackend)
  if (!provider) return { blocked: false, quotaNote: '后端无对应订阅配额账户，放行' }
  const accounts = (subscriptionAccounts ?? []).filter(account => account?.provider === provider)
  if (!accounts.length) return { blocked: false, quotaNote: `未找到 ${provider} 订阅账号，放行` }

  // 预设连接已由订阅管理器按凭据筛选。默认连接优先采用唯一的本地登录。
  const local = accounts.filter(account => account.source === 'local-cli')
  const candidates = local.length ? local : accounts
  if (candidates.length !== 1) {
    return { blocked: false, quotaNote: `${provider} 存在多个候选账号，无法确定目标账号，放行` }
  }
  const account = candidates[0]
  const state = checkAccount(account, now)
  if (state) return state

  const quota = account.quota
  const unavailable = { blocked: false, quotaNote: `${provider} 暂无有效配额窗口，放行` }
  if (!quota) return unavailable
  let lowest = Infinity
  let partial = quota.quality === 'partial'
  for (const window of quota.windows) {
    const observedAt = window.observedAt ?? quota.observedAt ?? account.observedAt ?? quota.checkedAt
    const lastAttempt = Math.max(account.lastAttemptAt ?? 0, quota.lastAttemptAt ?? 0, window.lastAttemptAt ?? 0)
    const remaining = remainingPercent(window)
    if (!isRecent(observedAt, now) || lastAttempt > observedAt || window.staleReason ||
        isLimited(window, now) || (window.resetAt !== undefined && !(window.resetAt > now)) ||
        remaining === null) {
      partial = true
      continue
    }
    lowest = Math.min(lowest, remaining)
  }
  if (lowest === Infinity) return unavailable

  const tier = quotaGuard === 'tier3' ? 'tier3' : 'tier2'
  const threshold = alertTiers?.[tier]?.remainingPercent ?? DEFAULT_QUOTA_ALERT_TIERS[tier].remainingPercent
  if (lowest <= threshold) {
    return { blocked: true, quotaNote: `${provider} 最低剩余 ${lowest}% ≤ ${tier} 阈值 ${threshold}%，熔断跳过` }
  }
  const scope = partial ? '部分有效窗口' : '有效窗口'
  return { blocked: false, quotaNote: `${provider} ${scope}最低剩余 ${lowest}% > 阈值 ${threshold}%，放行` }
}

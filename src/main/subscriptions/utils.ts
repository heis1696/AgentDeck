// 订阅解析通用工具函数：类型守卫、时间与百分比格式化、JWT 解码、脱敏视图与 HTTP 错误文案。

import crypto from 'node:crypto'
import { QUOTA_ALERT_LEVELS } from '../../shared/subscriptions'
import type { QuotaAlertLevel, QuotaObservation, QuotaTrend, QuotaWindow, SubscriptionAccountView, SubscriptionQuota } from '../../shared/subscriptions'
import type { StoredAccount } from './types'

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export const num = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const parsed = Number(v.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export const pctNum = (v: unknown): number | null => {
  const n = num(v)
  if (n !== undefined) return Math.min(100, Math.max(0, Math.round(n * 10) / 10))
  if (typeof v === 'string' && v.trim().endsWith('%')) {
    const parsed = num(v.trim().slice(0, -1))
    if (parsed !== undefined) return clampPercent(parsed)
  }
  return null
}

export const isAlertLevel = (v: unknown): v is QuotaAlertLevel =>
  typeof v === 'string' && (QUOTA_ALERT_LEVELS as readonly string[]).includes(v)

/** 清洗持久化的三档预警记账：剔除非法档位值 / 空数组 / 非对象形状（旧文件与脏数据兜底） */
export function sanitizeAlertedTiers(raw: unknown): Record<string, Record<string, QuotaAlertLevel[]>> {
  if (!isRecord(raw)) return {}
  const result: Record<string, Record<string, QuotaAlertLevel[]>> = {}
  for (const [accountId, windows] of Object.entries(raw)) {
    if (!isRecord(windows)) continue
    const cleaned: Record<string, QuotaAlertLevel[]> = {}
    for (const [windowId, levels] of Object.entries(windows)) {
      if (!Array.isArray(levels)) continue
      const valid = [...new Set(levels.filter(isAlertLevel))]
      if (valid.length > 0) cleaned[windowId] = valid
    }
    if (Object.keys(cleaned).length > 0) result[accountId] = cleaned
  }
  return result
}

export function parseTimestampMs(value: unknown): number | undefined {
  const numeric = num(value)
  if (numeric !== undefined && numeric > 0) return numeric < 1e11 ? numeric * 1000 : numeric
  const raw = str(value)
  if (!raw) return undefined
  const normalized = raw.replace(/(\.\d{6})\d+/, '$1')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : undefined
}

export function formatResetRelative(resetAt?: number, now = Date.now()): string | undefined {
  if (!resetAt || !Number.isFinite(resetAt)) return undefined
  const diffMin = Math.round((resetAt - now) / 60_000)
  if (diffMin <= 0) return '即将重置'
  if (diffMin < 60) return `${diffMin}m 后重置`
  const h = Math.floor(diffMin / 60)
  const m = diffMin % 60
  if (h < 24) return m > 0 ? `${h}h ${m}m 后重置` : `${h}h 后重置`
  const d = Math.floor(h / 24)
  const remH = h % 24
  return remH > 0 ? `${d}d ${remH}h 后重置` : `${d}d 后重置`
}

export function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (isRecord(token)) return token
  const raw = str(token)
  if (!raw) return null
  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  const parts = raw.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function stableId(seed: string): string {
  return `sub_${crypto.createHash('sha1').update(seed).digest('hex').slice(0, 12)}`
}

export function digest(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function clampPercent(v: number): number {
  return Math.min(100, Math.max(0, Math.round(v * 10) / 10))
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ============================================================
// SubscriptionManager：持久化 + OAuth PKCE + 配额刷新 + 预设探测
// ============================================================

export function redactSecrets(secrets: Iterable<string>): (value: string) => string {
  const variants = new Set<string>()
  for (const secret of secrets) {
    if (!secret) continue
    variants.add(secret)
    variants.add(new URLSearchParams({ value: secret }).toString().slice('value='.length))
    try { variants.add(encodeURIComponent(secret)) } catch { /* 非法 Unicode 只按原文和表单编码匹配 */ }
  }
  const ordered = [...variants].sort((left, right) => right.length - left.length)
  return (value) => ordered.reduce((text, secret) => text.split(secret).join('[已隐藏]'), value)
}

export function observationFields(observation: QuotaObservation): QuotaObservation {
  const { observedAt, lastAttemptAt, retryAt, staleReason, source } = observation
  return {
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
    ...(staleReason ? { staleReason } : {}),
    ...(source ? { source } : {})
  }
}

export function safeQuota(quota: SubscriptionQuota, redact: (value: string) => string): SubscriptionQuota {
  const windows: QuotaWindow[] = quota.windows.map((window) => {
    const { id, label, durationMs, usedPercent, remainingPercent, used, limit, unit, resetAt, resetLabel } = window
    const validDuration = typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0 ? durationMs : undefined
    return {
      ...observationFields(window), id: redact(id), label: redact(label),
      ...(validDuration !== undefined ? { durationMs: validDuration } : {}),
      usedPercent, remainingPercent,
      ...(used !== undefined ? { used } : {}), ...(limit !== undefined ? { limit } : {}),
      ...(unit !== undefined ? { unit: redact(unit) } : {}), ...(resetAt !== undefined ? { resetAt } : {}),
      ...(resetLabel !== undefined ? { resetLabel: redact(resetLabel) } : {})
    }
  })
  const { quality, checkedAt, plan, email, credits, rawSummary } = quota
  return {
    ...observationFields(quota), checkedAt, windows,
    ...(quality ? { quality } : {}), ...(plan ? { plan: redact(plan) } : {}), ...(email ? { email: redact(email) } : {}),
    ...(credits ? { credits: {
      label: redact(credits.label),
      ...(credits.remaining !== undefined ? { remaining: redact(credits.remaining) } : {}),
      ...(credits.detail !== undefined ? { detail: redact(credits.detail) } : {}),
      ...(credits.unlimited !== undefined ? { unlimited: credits.unlimited } : {})
    } } : {}),
    ...(rawSummary !== undefined ? { rawSummary: redact(rawSummary) } : {})
  }
}

export function toPublicView(
  account: StoredAccount,
  projectTrend?: (window: QuotaWindow, account: StoredAccount) => QuotaTrend | undefined
): SubscriptionAccountView {
  const redact = redactSecrets([account.accessToken, account.refreshToken ?? ''])
  const quota = account.quota ? safeQuota(account.quota, redact) : undefined
  if (quota && projectTrend) {
    quota.windows = quota.windows.map((window) => {
      const trend = projectTrend(window, account)
      return trend ? { ...window, trend } : window
    })
  }
  return {
    ...observationFields(account),
    id: account.id,
    provider: account.provider,
    source: account.source,
    ...(account.sourcePath ? { sourcePath: redact(account.sourcePath) } : {}),
    label: redact(account.label),
    ...(account.email ? { email: redact(account.email) } : {}),
    ...(account.plan ? { plan: redact(account.plan) } : {}),
    ...(account.accountId ? { accountId: redact(account.accountId) } : {}),
    status: account.status ?? (account.error ? 'error' : account.quota ? 'ok' : 'idle'),
    ...(account.expiresAt ? { expiresAt: account.expiresAt } : {}),
    ...(account.lastCheckedAt !== undefined ? { lastCheckedAt: account.lastCheckedAt } : {}),
    ...(quota ? { quota } : {}),
    ...(account.error ? { error: redact(account.error) } : {}),
    canRefreshToken: !!account.refreshToken
  }
}

export function quotaHttpError(status: number, label: string): string {
  if (status === 401) return `${label} 凭证已过期或未授权 (HTTP 401)`
  if (status === 403) return `${label} 权限不足或凭证无效 (HTTP 403)`
  if (status === 404) return `${label} 配额接口不可用 (HTTP 404)`
  if (status === 429) return `${label} 请求过于频繁 (HTTP 429)`
  return `${label} 配额查询失败 (HTTP ${status})`
}

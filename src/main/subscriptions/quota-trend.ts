// 窗口配额采样与趋势预测（仅投影到对外 SubscriptionAccountView.quota.windows，不污染底层账号与缓存）。

import { quotaWindowRemainingPercent } from '../../shared/subscriptions'
import type { QuotaTrend, QuotaWindow } from '../../shared/subscriptions'
import type { QuotaSamplePoint, QuotaSamplesMap, QuotaWindowSamples, StoredAccount } from './types'
import { digest, isRecord, str } from './utils'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const MAX_RESET_TIMESTAMP = 8.64e15
const MAX_SAMPLES_PER_WINDOW = 48
const MAX_WINDOWS_PER_ACCOUNT = 32
const MAX_SAMPLE_ACCOUNTS = 64
const DROP_EPSILON = 1e-6

function normalizePlan(plan: string | undefined): string | undefined {
  const trimmed = str(plan)
  return trimmed ? trimmed.toLowerCase() : undefined
}

function accountIdentityHash(account: StoredAccount, fingerprint?: string): string {
  return digest(JSON.stringify([
    account.provider,
    account.source,
    account.accountId ?? '',
    account.email?.trim().toLowerCase() ?? '',
    account.region ?? '',
    account.sourcePath ?? '',
    fingerprint ?? ''
  ]))
}

function cycleToleranceMs(durationMs: number): number {
  return Math.min(120_000, Math.max(5_000, Math.floor(durationMs * 0.02)))
}

interface CycleWindow {
  observedAt: number
  resetAt: number
  durationMs: number
}

function validCycleWindow(
  observedAt: number | undefined,
  resetAt: number | undefined,
  durationMs: number | undefined
): CycleWindow | undefined {
  if (typeof observedAt !== 'number' || !Number.isFinite(observedAt) || observedAt <= 0) return undefined
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return undefined
  if (typeof resetAt !== 'number' || !Number.isFinite(resetAt) || resetAt <= observedAt || resetAt > MAX_RESET_TIMESTAMP) return undefined
  if (resetAt - observedAt > durationMs + cycleToleranceMs(durationMs)) return undefined
  return { observedAt, resetAt, durationMs }
}

function isSameCycle(
  series: QuotaWindowSamples,
  observedAt: number,
  resetAt: number,
  durationMs: number,
  plan: string | undefined,
  identityHash: string
): boolean {
  if (series.identityHash !== identityHash || series.durationMs !== durationMs || series.plan !== plan) return false
  const tolerance = cycleToleranceMs(durationMs)
  if (Math.abs(series.resetAt - resetAt) > tolerance) return false
  const cycleStart = resetAt - durationMs - tolerance
  if (observedAt < cycleStart || observedAt >= resetAt) return false
  const first = series.points[0]
  const last = series.points.at(-1)
  return !first || !last || (first.at >= cycleStart && last.at < resetAt)
}

function compactPoints(points: QuotaSamplePoint[]): QuotaSamplePoint[] {
  const out = points.map((p) => ({ at: p.at, rem: p.rem }))
  while (out.length > MAX_SAMPLES_PER_WINDOW) {
    // 优先压缩较早期区间内的致密中间点，保留首点、尾点与最近 8 个样本。
    const protectedTailStart = Math.max(2, out.length - 8)
    let dropIndex = -1
    let minSpan = Infinity
    for (let i = 1; i < protectedTailStart; i++) {
      const span = out[i + 1].at - out[i - 1].at
      if (span < minSpan) {
        minSpan = span
        dropIndex = i
      }
    }
    if (dropIndex < 0) {
      for (let i = 1; i < out.length - 1; i++) {
        const span = out[i + 1].at - out[i - 1].at
        if (span < minSpan) {
          minSpan = span
          dropIndex = i
        }
      }
    }
    if (dropIndex < 0) break
    out.splice(dropIndex, 1)
  }
  return out
}

function minTrendSpanMs(durationMs: number): number {
  return durationMs >= DAY_MS ? HOUR_MS : Math.min(15 * 60_000, durationMs / 2)
}

function paceWindowMs(durationMs: number): number {
  if (durationMs >= 28 * DAY_MS) return 7 * DAY_MS
  if (durationMs >= 7 * DAY_MS) return DAY_MS
  return durationMs / 5
}

function sanitizePoints(raw: unknown): QuotaSamplePoint[] {
  if (!Array.isArray(raw)) return []
  const cleaned: QuotaSamplePoint[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const at = item.at
    const rem = item.rem
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue
    if (typeof rem !== 'number' || !Number.isFinite(rem) || rem < 0 || rem > 100) continue
    const prev = cleaned.at(-1)
    if (prev) {
      if (at <= prev.at) continue
      if (rem > prev.rem + DROP_EPSILON) {
        cleaned.length = 0
      }
    }
    cleaned.push({ at, rem })
  }
  return compactPoints(cleaned)
}

function pruneMapByRecency<T>(
  entries: Array<[string, T]>,
  limit: number,
  getRecency: (value: T) => number
): Record<string, T> {
  if (entries.length <= limit) return Object.fromEntries(entries)
  entries.sort((a, b) => getRecency(b[1]) - getRecency(a[1]))
  return Object.fromEntries(entries.slice(0, limit))
}

/** 清洗持久化窗口采样历史：兼容旧文件缺失/脏数据并强制账号/窗口/样本数上界。 */
export function sanitizeQuotaSamples(raw: unknown, validAccountIds?: ReadonlySet<string>): QuotaSamplesMap {
  if (!isRecord(raw)) return {}
  const accountEntries: Array<[string, Record<string, QuotaWindowSamples>]> = []
  for (const [accountId, windows] of Object.entries(raw)) {
    if (!accountId || (validAccountIds && !validAccountIds.has(accountId)) || !isRecord(windows)) continue
    const windowEntries: Array<[string, QuotaWindowSamples]> = []
    for (const [windowId, entry] of Object.entries(windows)) {
      if (!windowId || !isRecord(entry)) continue
      const identityHash = str(entry.identityHash)
      const durationMs = entry.durationMs
      const resetAt = entry.resetAt
      const updatedAt = entry.updatedAt
      if (!identityHash) continue
      if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) continue
      if (typeof resetAt !== 'number' || !Number.isFinite(resetAt) || resetAt <= 0 || resetAt > MAX_RESET_TIMESTAMP) continue
      if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) continue
      const points = sanitizePoints(entry.points)
      if (!points.length) continue
      const lastPoint = points[points.length - 1]
      if (!validCycleWindow(lastPoint.at, resetAt, durationMs)) continue
      const plan = normalizePlan(typeof entry.plan === 'string' ? entry.plan : undefined)
      windowEntries.push([windowId, {
        identityHash,
        durationMs,
        resetAt,
        ...(plan ? { plan } : {}),
        updatedAt,
        points
      }])
    }
    if (windowEntries.length) {
      accountEntries.push([
        accountId,
        pruneMapByRecency(windowEntries, MAX_WINDOWS_PER_ACCOUNT, (item) => item.updatedAt)
      ])
    }
  }
  return pruneMapByRecency(accountEntries, MAX_SAMPLE_ACCOUNTS, (byWindow) =>
    Math.max(...Object.values(byWindow).map((item) => item.updatedAt))
  )
}

/** 仅由 SubscriptionManager 在提交代际核实后的 fresh 有效窗口时记录采样。 */
export function recordQuotaSamples(
  store: QuotaSamplesMap,
  account: StoredAccount,
  fresh: readonly QuotaWindow[],
  fingerprint?: string
): void {
  if (!fresh.length || account.status !== 'ok') return
  const identityHash = accountIdentityHash(account, fingerprint)
  const plan = normalizePlan(account.quota?.plan ?? account.plan)
  const byWindow: Record<string, QuotaWindowSamples> = { ...(store[account.id] ?? {}) }

  for (const window of fresh) {
    const rem = quotaWindowRemainingPercent(window)
    const cycle = validCycleWindow(window.observedAt, window.resetAt, window.durationMs)
    if (window.staleReason || rem === null || !cycle) {
      delete byWindow[window.id]
      continue
    }
    const { observedAt: at, resetAt, durationMs } = cycle

    const existing = byWindow[window.id]
    if (!existing || !isSameCycle(existing, at, resetAt, durationMs, plan, identityHash)) {
      byWindow[window.id] = {
        identityHash,
        durationMs,
        resetAt,
        ...(plan ? { plan } : {}),
        updatedAt: at,
        points: [{ at, rem }]
      }
      continue
    }

    const last = existing.points.at(-1)
    if (last && at < last.at) continue
    if (last && at === last.at) {
      const nextPoints = rem > last.rem + DROP_EPSILON
        ? [{ at, rem }]
        : existing.points.map((pt, idx) => (idx === existing.points.length - 1 && rem < pt.rem ? { at, rem } : pt))
      byWindow[window.id] = {
        ...existing,
        resetAt,
        updatedAt: at,
        points: nextPoints
      }
      continue
    }

    const nextPoints = last && rem > last.rem + DROP_EPSILON
      ? [{ at, rem }]
      : compactPoints([...existing.points, { at, rem }])
    byWindow[window.id] = {
      ...existing,
      resetAt,
      updatedAt: at,
      points: nextPoints
    }
  }

  const prunedWindows = pruneMapByRecency(Object.entries(byWindow), MAX_WINDOWS_PER_ACCOUNT, (item) => item.updatedAt)
  if (!Object.keys(prunedWindows).length) {
    delete store[account.id]
    return
  }
  store[account.id] = prunedWindows
  const trimmed = pruneMapByRecency(Object.entries(store), MAX_SAMPLE_ACCOUNTS, (windows) =>
    Math.max(...Object.values(windows).map((item) => item.updatedAt))
  )
  for (const key of Object.keys(store)) {
    if (!(key in trimmed)) delete store[key]
  }
}

/** 完整响应下架的遗留窗口同步清理采样，避免后续同名窗口恢复时串数据。 */
export function pruneRemovedWindowSamples(store: QuotaSamplesMap, account: StoredAccount): void {
  if (account.status !== 'ok' || account.quota?.quality !== 'valid') return
  const byWindow = store[account.id]
  if (!byWindow) return
  const active = new Map(account.quota.windows.map((window) => [window.id, window]))
  for (const windowId of Object.keys(byWindow)) {
    const window = active.get(windowId)
    if (!window || !validCycleWindow(window.observedAt, window.resetAt, window.durationMs)) {
      delete byWindow[windowId]
    }
  }
  if (!Object.keys(byWindow).length) delete store[account.id]
}

/** 纯计算对外窗口的趋势预测；缺时长、失败/陈旧/过期/未来观测或无匹配采样均返回 undefined。 */
export function projectWindowTrend(
  store: QuotaSamplesMap,
  account: StoredAccount,
  window: QuotaWindow,
  now: number,
  fingerprint?: string
): QuotaTrend | undefined {
  if (!Number.isFinite(now) || now <= 0) return undefined
  if (account.status !== 'ok' || window.staleReason || (account.expiresAt ?? Infinity) <= now) return undefined

  const rem = quotaWindowRemainingPercent(window)
  if (rem === null) return undefined

  const cycle = validCycleWindow(window.observedAt, window.resetAt, window.durationMs)
  if (!cycle || cycle.observedAt > now) return undefined
  const { observedAt, resetAt, durationMs } = cycle

  const validUntil = Math.min(resetAt, observedAt + HOUR_MS, account.expiresAt ?? Infinity)
  if (now >= validUntil) return undefined

  const series = store[account.id]?.[window.id]
  if (!series?.points?.length) return undefined

  const identityHash = accountIdentityHash(account, fingerprint)
  const plan = normalizePlan(account.quota?.plan ?? account.plan)
  if (!isSameCycle(series, observedAt, resetAt, durationMs, plan, identityHash)) return undefined

  const last = series.points[series.points.length - 1]
  if (last.at !== observedAt || Math.abs(last.rem - rem) > DROP_EPSILON) return undefined

  const cycleStart = resetAt - durationMs - cycleToleranceMs(durationMs)
  const points = series.points.filter((pt) => pt.at >= cycleStart && pt.at <= observedAt)
  if (!points.length) return undefined

  const remainingWindowMs = resetAt - observedAt
  const budgetPerHour = (rem * HOUR_MS) / remainingWindowMs
  if (!Number.isFinite(budgetPerHour) || budgetPerHour < 0) return undefined

  let exhaustionAt: number | undefined
  if (rem > 0 && points.length >= 2) {
    const minSpan = minTrendSpanMs(durationMs)
    const lookback = Math.max(paceWindowMs(durationMs), minSpan)
    const cutoff = observedAt - lookback
    const firstRecentIndex = points.findIndex((pt) => pt.at >= cutoff)
    let baseline: QuotaSamplePoint | undefined
    if (firstRecentIndex >= 0 && observedAt - points[firstRecentIndex].at >= minSpan) {
      baseline = points[firstRecentIndex]
    } else {
      for (let i = points.length - 2; i >= 0; i--) {
        if (points[i].at <= cutoff) {
          baseline = points[i]
          break
        }
      }
      if (!baseline) baseline = points[0]
    }
    const dtMs = observedAt - baseline.at
    const drop = baseline.rem - rem
    if (dtMs >= minSpan && drop > DROP_EPSILON) {
      const predicted = Math.round(observedAt + (rem * dtMs) / drop)
      if (Number.isFinite(predicted) && predicted > observedAt && predicted > now && predicted < resetAt) {
        exhaustionAt = predicted
      }
    }
  }

  return {
    observedAt,
    validUntil,
    sampleCount: points.length,
    budgetPerHour,
    ...(exhaustionAt !== undefined ? { exhaustionAt } : {})
  }
}

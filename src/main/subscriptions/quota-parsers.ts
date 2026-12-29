// 各服务商（Claude / Codex / Antigravity / GLM / Kimi / DeepSeek）配额与余额响应纯函数解析器。

import type { QuotaWindow, SubscriptionQuota } from '../../shared/subscriptions'
import { isRecord, str, num, pctNum, parseTimestampMs, formatResetRelative, clampPercent } from './utils'

// ============================================================
// 纯函数配额解析器（与 CLIProxyAPI management.html 响应口径对齐）
// ============================================================

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

function validDurationMs(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : undefined
}

function antigravityDurationMs(bucket: Record<string, unknown>, bucketId?: string): number | undefined {
  const tag = str(bucket.window)
  if (tag) {
    const lower = tag.toLowerCase()
    if (lower === '5h') return 5 * HOUR_MS
    if (lower === 'weekly') return WEEK_MS
    return undefined
  }
  if (!bucketId) return undefined
  const match = /^(?:.*[-_])?(5h|weekly)$/i.exec(bucketId)
  if (!match) return undefined
  return match[1].toLowerCase() === '5h' ? 5 * HOUR_MS : WEEK_MS
}

function glmDurationMs(type: string, entry: Record<string, unknown>): number | undefined {
  if (entry.unit !== undefined || entry.number !== undefined) {
    const unit = num(entry.unit)
    const count = num(entry.number)
    if (type === 'TIME_LIMIT' && unit === 5 && count === 1) return undefined
    if (count === undefined || count <= 0) return undefined
    if (unit === 1) return validDurationMs(DAY_MS * count)
    if (unit === 3) return validDurationMs(HOUR_MS * count)
    if (unit === 5) return validDurationMs(MINUTE_MS * count)
    if (unit === 6) return validDurationMs(WEEK_MS * count)
    return undefined
  }
  return type === 'TOKENS_LIMIT' ? 5 * HOUR_MS : undefined
}

function kimiDurationMs(dur: number | undefined, unitRaw: string | undefined): number | undefined {
  if (dur === undefined || dur <= 0 || !unitRaw) return undefined
  if (unitRaw === 'MINUTE' || unitRaw === 'MINUTES') return validDurationMs(dur * MINUTE_MS)
  if (unitRaw === 'HOUR' || unitRaw === 'HOURS') return validDurationMs(dur * HOUR_MS)
  if (unitRaw === 'DAY' || unitRaw === 'DAYS') return validDurationMs(dur * DAY_MS)
  if (unitRaw === 'WEEK' || unitRaw === 'WEEKS') return validDurationMs(dur * WEEK_MS)
  return undefined
}

export function parseClaudeQuota(raw: unknown, profile?: unknown, now = Date.now()): SubscriptionQuota {
  const data = isRecord(raw) ? raw : {}
  const windows: QuotaWindow[] = []
  let incomplete = false
  const known: Array<[string, string, string, number]> = [
    ['five_hour', 'five-hour', '5 小时限额', 5 * HOUR_MS],
    ['seven_day', 'seven-day', '周限额', WEEK_MS],
    ['seven_day_sonnet', 'seven-day-sonnet', 'Sonnet 周限额', WEEK_MS],
    ['seven_day_opus', 'seven-day-opus', 'Opus 周限额', WEEK_MS],
    ['seven_day_cowork', 'seven-day-cowork', 'Cowork 周限额', WEEK_MS],
    ['seven_day_oauth_apps', 'seven-day-oauth-apps', 'OAuth 周限额', WEEK_MS],
    ['iguana_necktie', 'seven-day-fable', 'Fable 周限额', WEEK_MS]
  ]
  for (const [key, id, label, durationMs] of known) {
    const w = data[key]
    if (!isRecord(w)) continue
    const used = pctNum(w.utilization)
    if (used === null) { incomplete = true; continue }
    const resetAt = parseTimestampMs(w.resets_at ?? w.reset_at)
    windows.push({
      id,
      label,
      durationMs,
      usedPercent: used,
      remainingPercent: clampPercent(100 - used),
      resetAt,
      resetLabel: formatResetRelative(resetAt, now)
    })
  }
  const extra = isRecord(data.extra_usage) ? data.extra_usage : null
  let credits: SubscriptionQuota['credits']
  if (extra) {
    const usedCents = num(extra.used_credits)
    const limitCents = num(extra.monthly_limit)
    const util = pctNum(extra.utilization)
    const currency = str(extra.currency) ?? 'USD'
    if (extra.is_enabled) {
      const prefix = currency === 'USD' ? '$' : `${currency} `
      const remaining = limitCents !== undefined && usedCents !== undefined
        ? `${prefix}${((limitCents - usedCents) / 100).toFixed(2)}`
        : util !== null
          ? `已用 ${util}%`
          : undefined
      const detail = limitCents !== undefined && usedCents !== undefined
        ? `已花费 ${prefix}${(usedCents / 100).toFixed(2)} / ${prefix}${(limitCents / 100).toFixed(2)}`
        : undefined
      credits = { label: '额外用量', remaining, detail }
    } else if (extra.is_enabled === false) {
      credits = { label: '额外用量', detail: '未开启' }
    }
  }
  const prof = isRecord(profile) ? profile : {}
  const accountObj = isRecord(prof.account) ? prof.account : prof
  const orgObj = isRecord(prof.organization) ? prof.organization : {}
  const email = str(accountObj.email ?? prof.email)
  const rawPlan = str(orgObj.organization_type ?? orgObj.rate_limit_tier ?? prof.subscription_type ?? data.plan_type)
  const plan = normalizeClaudePlan(rawPlan)
  return { checkedAt: now, ...(plan ? { plan } : {}), ...(email ? { email } : {}), windows, ...(credits ? { credits } : {}), ...(incomplete ? { quality: 'partial' } : {}) }
}

export function normalizeClaudePlan(raw?: string): string | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower.includes('max_20') || lower.includes('20x')) return 'Max 20x'
  if (lower.includes('max_5') || lower.includes('5x')) return 'Max 5x'
  if (lower.includes('max')) return 'Max'
  if (lower.includes('pro')) return 'Pro'
  if (lower.includes('team')) return 'Team'
  if (lower.includes('free')) return 'Free'
  return raw
}

export function parseCodexQuota(raw: unknown, now = Date.now()): SubscriptionQuota {
  const data = isRecord(raw) ? raw : {}
  const windows: QuotaWindow[] = []
  const pushRateLimit = (rl: unknown, idPrefix: string, titlePrefix: string) => {
    if (!isRecord(rl)) return
    const p = rl.primary_window ?? rl.primaryWindow
    const s = rl.secondary_window ?? rl.secondaryWindow
    const pushWin = (win: unknown, fallbackId: string, fallbackLabel: string) => {
      if (!isRecord(win)) return
      const sec = num(win.limit_window_seconds ?? win.limitWindowSeconds)
      const durationMs = sec !== undefined && sec > 0 ? validDurationMs(sec * 1000) : undefined
      const is5h = sec === 18_000
      const isWeek = sec === 604_800
      const isMonth = sec !== undefined && sec >= 2_419_200 && sec <= 2_678_400
      const label = titlePrefix
        ? `${titlePrefix} ${is5h ? '5 小时限额' : isWeek ? '周限额' : isMonth ? '月度限额' : fallbackLabel}`
        : (is5h ? '5 小时限额' : isWeek ? '周限额' : isMonth ? '月度限额' : fallbackLabel)
      const used = pctNum(win.used_percent ?? win.usedPercent) ?? (rl.limit_reached || rl.allowed === false ? 100 : null)
      const resetAt = parseTimestampMs(win.reset_at ?? win.resetAt)
        ?? (num(win.reset_after_seconds ?? win.resetAfterSeconds) !== undefined
          ? now + num(win.reset_after_seconds ?? win.resetAfterSeconds)! * 1000
          : undefined)
      windows.push({
        id: `${idPrefix}-${is5h ? '5h' : isWeek ? 'weekly' : isMonth ? 'monthly' : fallbackId}`,
        label,
        ...(durationMs !== undefined ? { durationMs } : {}),
        usedPercent: used,
        remainingPercent: used === null ? null : clampPercent(100 - used),
        resetAt,
        resetLabel: formatResetRelative(resetAt, now)
      })
    }
    pushWin(p, 'primary', '5 小时限额')
    pushWin(s, 'secondary', '周限额')
  }
  pushRateLimit(data.rate_limit ?? data.rateLimit, 'codex', '')
  pushRateLimit(data.code_review_rate_limit ?? data.codeReviewRateLimit, 'review', '代码审查')
  const additional = Array.isArray(data.additional_rate_limits ?? data.additionalRateLimits)
    ? ((data.additional_rate_limits ?? data.additionalRateLimits) as unknown[])
    : []
  for (let i = 0; i < additional.length; i++) {
    const item = additional[i]
    if (!isRecord(item)) continue
    const name = str(item.limit_name ?? item.metered_feature ?? item.name) ?? `扩展限额 ${i + 1}`
    pushRateLimit(item.rate_limit ?? item.rateLimit ?? item, `extra-${i}`, name)
  }
  const cred = isRecord(data.credits) ? data.credits : null
  let credits: SubscriptionQuota['credits']
  if (cred && (cred.has_credits || cred.unlimited || num(cred.balance) !== undefined)) {
    const bal = num(cred.balance)
    credits = {
      label: 'Credit 余额',
      unlimited: cred.unlimited === true,
      remaining: cred.unlimited === true ? '无限额' : (bal !== undefined ? `$${bal.toFixed(2)}` : undefined)
    }
  }
  const plan = str(data.plan_type ?? data.planType)
  return { checkedAt: now, ...(plan ? { plan: plan.toUpperCase() === 'PLUS' ? 'Plus' : plan } : {}), windows, ...(credits ? { credits } : {}) }
}

// Antigravity retrieveUserQuotaSummary 响应：groups[].buckets[]（脱敏样本形如
// 「Gemini Models / Claude and GPT models」组 + gemini-5h/gemini-weekly/3p-5h/3p-weekly 桶）。
// 桶缺 remainingFraction（字段缺失/null/不可解析）时不再丢窗：保留 ID/标签/重置时间，比例记 null，绝不猜额度。
export function parseAntigravityQuota(raw: unknown, tierRaw?: unknown, now = Date.now()): SubscriptionQuota {
  const body = isRecord(raw) ? (isRecord(raw.body) ? raw.body : raw) : {}
  const groups = Array.isArray(body.groups) ? body.groups : []
  const windows: QuotaWindow[] = []
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi]
    if (!isRecord(group)) continue
    const groupName = str(group.displayName ?? group.display_name) ?? `配额组 ${gi + 1}`
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (let bi = 0; bi < buckets.length; bi++) {
      const b = buckets[bi]
      if (!isRecord(b)) continue
      const fracRaw = b.remainingFraction ?? b.remaining_fraction
      let remFrac = num(fracRaw)
      if (remFrac === undefined && typeof fracRaw === 'string' && fracRaw.trim().endsWith('%')) {
        const parsed = num(fracRaw.trim().slice(0, -1))
        if (parsed !== undefined) remFrac = parsed / 100
      }
      const remPct = remFrac === undefined ? null : clampPercent(remFrac > 1 ? remFrac : remFrac * 100)
      const resetAt = parseTimestampMs(b.resetTime ?? b.reset_time)
      const winLabel = str(b.displayName ?? b.display_name ?? b.window ?? b.description)
      const label = winLabel && winLabel !== groupName ? `${groupName} · ${winLabel}` : groupName
      const bucketId = str(b.bucketId ?? b.bucket_id)
      const durationMs = antigravityDurationMs(b, bucketId)
      windows.push({
        id: bucketId ?? `ag-${gi}-${bi}`,
        label,
        ...(durationMs !== undefined ? { durationMs } : {}),
        usedPercent: remPct === null ? null : clampPercent(100 - remPct),
        remainingPercent: remPct,
        resetAt,
        resetLabel: formatResetRelative(resetAt, now)
      })
    }
  }
  let plan: string | undefined
  if (isRecord(tierRaw)) {
    const paid = isRecord(tierRaw.paidTier ?? tierRaw.paid_tier) ? (tierRaw.paidTier ?? tierRaw.paid_tier) as Record<string, unknown> : null
    const cur = isRecord(tierRaw.currentTier ?? tierRaw.current_tier) ? (tierRaw.currentTier ?? tierRaw.current_tier) as Record<string, unknown> : null
    const tierId = str(paid?.id ?? cur?.id)
    const tierName = str(paid?.name ?? cur?.name)
    if (tierId === 'g1-ultra-tier') plan = 'AI Ultra'
    else if (tierId === 'g1-ultra-lite-tier') plan = 'AI Ultra Lite'
    else if (tierId === 'g1-pro-tier') plan = 'AI Pro'
    else if (tierId === 'free-tier') plan = 'Free'
    else plan = tierName ?? tierId
  }
  return { checkedAt: now, ...(plan ? { plan } : {}), windows }
}

/**
 * 智谱 GLM Coding Plan 用量：GET {open.bigmodel.cn | api.z.ai}/api/monitor/usage/quota/limit 的响应体。
 * 契约口径取自 Z.ai 官方 usage 插件与 cc-switch 社区脚本（个人版）：
 *   { code, msg, success, data: { level, limits: [
 *     { type: 'TOKENS_LIMIT', percentage, nextResetTime },                      // 5 小时 Token 额度
 *     { type: 'TIME_LIMIT', percentage, nextResetTime, currentValue, usage }   // 每月 MCP 调用：currentValue 已用、usage 总量
 *   ] } }
 * 鉴权失败同样是 HTTP 200（success:false），由调用方按 success/msg 分流，这里只管成功体。
 */
export function parseGlmQuota(raw: unknown, now = Date.now()): SubscriptionQuota {
  const data = isRecord(raw) && isRecord(raw.data) ? raw.data : {}
  const limits = Array.isArray(data.limits) ? data.limits : []
  const seen = new Map<string, number>()
  const windows: QuotaWindow[] = []
  let incomplete = false
  for (const entry of limits) {
    if (!isRecord(entry)) continue
    const type = str(entry.type)
    // 窗口名按官方插件给的语义写死；其它类型（团队版等）不猜
    const label = type === 'TOKENS_LIMIT' ? 'Token 额度 · 5 小时' : type === 'TIME_LIMIT' ? 'MCP 调用 · 每月' : undefined
    const percent = num(entry.percentage)
    if (!type || !label) continue
    if (percent === undefined) { incomplete = true; continue }
    // 窗口 id 要跨次刷新稳定（危险线去重按 id 记账）：同类型出现多条时以序号区分
    const count = seen.get(type) ?? 0
    seen.set(type, count + 1)
    const usedPercent = clampPercent(percent)
    const used = num(entry.currentValue)
    const limit = num(entry.usage)
    const resetAt = parseTimestampMs(entry.nextResetTime)
    const durationMs = glmDurationMs(type, entry)
    windows.push({
      id: `glm-${type}${count ? `-${count}` : ''}`, label,
      ...(durationMs !== undefined ? { durationMs } : {}),
      usedPercent,
      remainingPercent: clampPercent(100 - usedPercent),
      ...(used !== undefined ? { used } : {}), ...(limit !== undefined ? { limit } : {}),
      resetAt, resetLabel: formatResetRelative(resetAt, now)
    })
  }
  const plan = str(data.level)
  return { checkedAt: now, ...(plan ? { plan } : {}), windows, ...(incomplete ? { quality: 'partial' } : {}) }
}

export function parseKimiQuota(raw: unknown, now = Date.now()): SubscriptionQuota {
  const data = isRecord(raw) ? raw : {}
  const windows: QuotaWindow[] = []
  let incomplete = false
  const buildFromLimitObj = (obj: Record<string, unknown>, id: string, defaultLabel: string, winObj?: Record<string, unknown>, fallbackDurationMs?: number) => {
    const limit = num(obj.limit)
    let used = num(obj.used)
    const remaining = num(obj.remaining)
    if (used === undefined && remaining !== undefined && limit !== undefined) used = Math.max(0, limit - remaining)
    if (limit === undefined && used === undefined) { incomplete = true; return }
    const resetAt = parseTimestampMs(obj.reset_at ?? obj.resetAt ?? obj.reset_time ?? obj.resetTime)
      ?? (num(obj.reset_in ?? obj.resetIn ?? obj.ttl) !== undefined ? now + num(obj.reset_in ?? obj.resetIn ?? obj.ttl)! * 1000 : undefined)
    const usedPercent = limit && limit > 0 && used !== undefined ? clampPercent((used / limit) * 100) : null
    const dur = num(winObj?.duration ?? obj.duration)
    const unitRaw = str(winObj?.timeUnit ?? obj.timeUnit)?.toUpperCase().replace(/^TIME_UNIT_/, '')
    const durationMs = kimiDurationMs(dur, unitRaw) ?? fallbackDurationMs
    const derivedLabel = dur ? `${dur}${unitRaw?.startsWith('HOUR') ? 'h' : unitRaw?.startsWith('DAY') ? 'd' : unitRaw?.startsWith('WEEK') ? 'w' : 'm'} 限额` : defaultLabel
    const label = str(obj.name ?? obj.title ?? obj.scope) ?? derivedLabel
    windows.push({
      id,
      label,
      ...(durationMs !== undefined ? { durationMs } : {}),
      usedPercent,
      remainingPercent: usedPercent === null ? null : clampPercent(100 - usedPercent),
      used,
      limit,
      resetAt,
      resetLabel: formatResetRelative(resetAt, now)
    })
  }
  const limits = Array.isArray(data.limits) ? data.limits : []
  limits.forEach((entry, idx) => {
    if (!isRecord(entry)) return
    const detail = isRecord(entry.detail) ? entry.detail : entry
    const win = isRecord(entry.window) ? entry.window : undefined
    buildFromLimitObj(detail, `kimi-limit-${idx}`, `限额窗口 ${idx + 1}`, win)
  })
  if (isRecord(data.usage)) {
    buildFromLimitObj(data.usage, 'kimi-weekly', '周限额', undefined, !isRecord(data.usages) ? WEEK_MS : undefined)
  }
  const usages = isRecord(data.usages) ? data.usages : null
  const monthly = usages && isRecord(usages.limit_month_total) ? usages.limit_month_total : null
  if (monthly && monthly.used_ratio !== undefined) {
    const ratio = num(monthly.used_ratio)
    if (ratio !== undefined) {
      const pct = clampPercent(ratio * 100)
      const resetAt = parseTimestampMs(monthly.reset_time)
      windows.push({
        id: 'kimi-monthly',
        label: '月度限额',
        usedPercent: pct,
        remainingPercent: clampPercent(100 - pct),
        resetAt,
        resetLabel: formatResetRelative(resetAt, now)
      })
    } else incomplete = true
  }
  return { checkedAt: now, windows, ...(incomplete ? { quality: 'partial' } : {}) }
}

const DEEPSEEK_CURRENCY_SYMBOLS: Record<string, string> = { CNY: '¥', USD: '$' }

function formatDeepSeekAmount(value: number, currency?: string): string {
  const symbol = currency ? DEEPSEEK_CURRENCY_SYMBOLS[currency] : undefined
  const amount = value.toFixed(2)
  return symbol ? `${symbol}${amount}` : `${amount}${currency ? ` ${currency}` : ''}`
}

/**
 * DeepSeek 开放平台余额：GET https://api.deepseek.com/user/balance 的响应体。
 * 契约（金额均为字符串）：
 *   { is_available: boolean,
 *     balance_infos: [{ currency: 'CNY' | 'USD', total_balance, granted_balance, topped_up_balance }] }
 * 没有滚动窗口，余额投影到 credits（与 Codex Credit 余额同一展示位）。
 */
export function parseDeepSeekBalance(raw: unknown, now = Date.now()): SubscriptionQuota {
  const data = isRecord(raw) ? raw : {}
  const entries = Array.isArray(data.balance_infos) ? data.balance_infos.filter(isRecord) : []
  const rows = entries.map((entry) => {
    const currency = str(entry.currency)?.toUpperCase()
    const fmt = (value: unknown): string | undefined => {
      const parsed = num(value)
      return parsed === undefined ? undefined : formatDeepSeekAmount(parsed, currency)
    }
    const total = fmt(entry.total_balance)
    const toppedUp = fmt(entry.topped_up_balance)
    const granted = fmt(entry.granted_balance)
    return {
      total,
      breakdown: [toppedUp ? `充值 ${toppedUp}` : undefined, granted ? `赠金 ${granted}` : undefined].filter((value): value is string => !!value)
    }
  })
  const remaining = rows.map((row) => row.total).filter((value): value is string => !!value).join(' · ')
  const detail = rows.flatMap((row) => row.breakdown)
  const quality = remaining || detail.length ? 'valid' : 'empty'
  if (data.is_available === false) detail.unshift('余额不足，API 调用将被拒绝')
  const credits: SubscriptionQuota['credits'] | undefined = remaining || detail.length
    ? { label: '账户余额', ...(remaining ? { remaining } : {}), ...(detail.length ? { detail: detail.join(' · ') } : {}) }
    : undefined
  return { checkedAt: now, plan: '按量付费', windows: [], quality, ...(credits ? { credits } : {}) }
}

export type SubscriptionProvider = 'claude' | 'codex' | 'antigravity' | 'kimi' | 'glm' | 'deepseek'

export type SubscriptionSource = 'oauth' | 'local-cli' | 'cliproxy' | 'manual'

export type QuotaStaleReason = 'rate-limited' | 'expired' | 'error' | 'empty' | 'partial'

/** 成功观测与最近尝试分开记录，失败沿用旧值时不能延长其有效期。 */
export interface QuotaObservation {
  observedAt?: number
  lastAttemptAt?: number
  retryAt?: number
  staleReason?: QuotaStaleReason
  source?: SubscriptionSource
}

/** Computed for the public view only. Rates use percentage points per hour. */
export interface QuotaTrend {
  observedAt: number
  validUntil: number
  sampleCount: number
  budgetPerHour: number
  exhaustionAt?: number
}

export interface QuotaWindow extends QuotaObservation {
  id: string
  label: string
  durationMs?: number
  trend?: QuotaTrend
  usedPercent: number | null
  remainingPercent: number | null
  used?: number
  limit?: number
  unit?: string
  resetAt?: number
  resetLabel?: string
}

export interface SubscriptionQuota extends QuotaObservation {
  quality?: 'valid' | 'partial' | 'empty' | 'unavailable'
  checkedAt: number
  plan?: string
  email?: string
  windows: QuotaWindow[]
  credits?: {
    label: string
    remaining?: string
    unlimited?: boolean
    detail?: string
  }
  rawSummary?: string
}

/** 渲染层安全视图：严禁携带任何 accessToken / refreshToken / apiKey 原文 */
export interface SubscriptionAccountView extends QuotaObservation {
  id: string
  provider: SubscriptionProvider
  source: SubscriptionSource
  sourcePath?: string
  label: string
  email?: string
  plan?: string
  accountId?: string
  status: 'ok' | 'expired' | 'error' | 'idle'
  expiresAt?: number
  lastCheckedAt?: number
  quota?: SubscriptionQuota
  error?: string
  canRefreshToken?: boolean
}

export interface OAuthStartResult {
  ok: boolean
  sessionId?: string
  provider?: SubscriptionProvider
  authUrl?: string
  mode?: 'loopback' | 'manual-code'
  error?: string
}

export interface OAuthStatusResult {
  status: 'pending' | 'completed' | 'failed' | 'cancelled' | 'not_found'
  account?: SubscriptionAccountView
  error?: string
}

export interface PresetProbeResult {
  presetId: string
  ok: boolean
  latencyMs: number
  modelCount?: number
  modelsSample?: string[]
  balance?: string
  error?: string
  checkedAt: number
}

export const DEFAULT_QUOTA_THRESHOLD = 80

/** 三档剩余配额预警级别：tier1=轻度提醒 / tier2=偏低警告 / tier3=紧急告急 */
export type QuotaAlertLevel = 'tier1' | 'tier2' | 'tier3'

export const QUOTA_ALERT_LEVELS: readonly QuotaAlertLevel[] = ['tier1', 'tier2', 'tier3']

export interface QuotaAlertTier {
  enabled: boolean
  /** 剩余百分比触发阈值（1–99 整数）：剩余 ≤ remainingPercent 时触发 */
  remainingPercent: number
}

/** 三档剩余配额预警配置：要求 tier1 > tier2 > tier3（均按剩余百分比计） */
export interface QuotaAlertTiers {
  tier1: QuotaAlertTier
  tier2: QuotaAlertTier
  tier3: QuotaAlertTier
}

export const DEFAULT_QUOTA_ALERT_TIERS: QuotaAlertTiers = {
  tier1: { enabled: true, remainingPercent: 50 },
  tier2: { enabled: true, remainingPercent: 25 },
  tier3: { enabled: true, remainingPercent: 5 }
}

/** 订阅配额悬浮小窗：全局快捷键默认值（占用时降级为不注册，不崩溃） */
export const DEFAULT_QUOTA_WIDGET_SHORTCUT = 'Alt+Shift+Q'

/** 小窗几何（屏幕坐标 + 尺寸；持久化与显示器 workArea 钳制共用同一形状） */
export interface QuotaWidgetBounds { x: number; y: number; width: number; height: number }

/** 小窗状态（渲染层展示与托盘/快捷键联动共用的最小视图） */
export interface QuotaWidgetState {
  open: boolean
  pinned: boolean
  shortcut: string
  shortcutRegistered: boolean
}

export function cloneDefaultQuotaAlertTiers(): QuotaAlertTiers {
  return {
    tier1: { ...DEFAULT_QUOTA_ALERT_TIERS.tier1 },
    tier2: { ...DEFAULT_QUOTA_ALERT_TIERS.tier2 },
    tier3: { ...DEFAULT_QUOTA_ALERT_TIERS.tier3 }
  }
}

function isValidAlertTier(value: unknown): value is QuotaAlertTier {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return typeof record.enabled === 'boolean'
    && typeof record.remainingPercent === 'number'
    && Number.isInteger(record.remainingPercent)
    && record.remainingPercent >= 1
    && record.remainingPercent <= 99
}

export function isValidQuotaAlertTiers(value: unknown): value is QuotaAlertTiers {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!isValidAlertTier(record.tier1) || !isValidAlertTier(record.tier2) || !isValidAlertTier(record.tier3)) return false
  return record.tier1.remainingPercent > record.tier2.remainingPercent
    && record.tier2.remainingPercent > record.tier3.remainingPercent
}

export function normalizeQuotaAlertTiers(value: unknown): QuotaAlertTiers {
  if (!isValidQuotaAlertTiers(value)) return cloneDefaultQuotaAlertTiers()
  return {
    tier1: { enabled: value.tier1.enabled, remainingPercent: value.tier1.remainingPercent },
    tier2: { enabled: value.tier2.enabled, remainingPercent: value.tier2.remainingPercent },
    tier3: { enabled: value.tier3.enabled, remainingPercent: value.tier3.remainingPercent }
  }
}

function clampSharePercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

export function isValidQuotaThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 50 && value <= 100
}
export function quotaWindowUsedPercent(window: QuotaWindow): number | null {
  if (window.usedPercent !== null && window.usedPercent !== undefined && Number.isFinite(window.usedPercent)) {
    return clampSharePercent(window.usedPercent)
  }
  if (window.remainingPercent !== null && window.remainingPercent !== undefined && Number.isFinite(window.remainingPercent)) {
    return clampSharePercent(100 - window.remainingPercent)
  }
  return null
}
export function quotaWindowRemainingPercent(window: QuotaWindow): number | null {
  if (window.remainingPercent !== null && window.remainingPercent !== undefined && Number.isFinite(window.remainingPercent)) {
    return clampSharePercent(window.remainingPercent)
  }
  if (window.usedPercent !== null && window.usedPercent !== undefined && Number.isFinite(window.usedPercent)) {
    return clampSharePercent(100 - window.usedPercent)
  }
  return null
}
export function quotaWindowIsDangerous(window: QuotaWindow, threshold: number): boolean {
  const used = quotaWindowUsedPercent(window)
  return used !== null && Number.isFinite(used) && used >= threshold
}
export function dangerousQuotaWindows(quota: SubscriptionQuota | undefined, threshold: number): QuotaWindow[] {
  return quota?.windows.filter((window) => quotaWindowIsDangerous(window, threshold)) ?? []
}
/** 窗口当前命中的最高严重度【已启用】预警档位（用于通知触发与侧栏告急判断） */
export function quotaWindowAlertLevel(window: QuotaWindow, tiers: QuotaAlertTiers): QuotaAlertLevel | null {
  const remaining = quotaWindowRemainingPercent(window)
  if (remaining === null) return null
  if (tiers.tier3.enabled && remaining <= tiers.tier3.remainingPercent) return 'tier3'
  if (tiers.tier2.enabled && remaining <= tiers.tier2.remainingPercent) return 'tier2'
  if (tiers.tier1.enabled && remaining <= tiers.tier1.remainingPercent) return 'tier1'
  return null
}
/** 窗口当前所处的视觉档位（按三档剩余阈值分段着色，不受单档通知开关关闭影响） */
export function quotaWindowVisualLevel(window: QuotaWindow, tiers: QuotaAlertTiers): QuotaAlertLevel | null {
  const remaining = quotaWindowRemainingPercent(window)
  if (remaining === null) return null
  if (remaining <= tiers.tier3.remainingPercent) return 'tier3'
  if (remaining <= tiers.tier2.remainingPercent) return 'tier2'
  if (remaining <= tiers.tier1.remainingPercent) return 'tier1'
  return null
}
/** 窗口已触达的全部【已启用】档位（按 tier1 → tier2 → tier3 顺序） */
export function quotaWindowCrossedAlertLevels(window: QuotaWindow, tiers: QuotaAlertTiers): QuotaAlertLevel[] {
  const remaining = quotaWindowRemainingPercent(window)
  if (remaining === null) return []
  const crossed: QuotaAlertLevel[] = []
  for (const level of QUOTA_ALERT_LEVELS) {
    if (tiers[level].enabled && remaining <= tiers[level].remainingPercent) crossed.push(level)
  }
  return crossed
}
/** 筛选触达第三档（告急，且已启用）的窗口列表 */
export function urgentQuotaWindows(quota: SubscriptionQuota | undefined, tiers: QuotaAlertTiers): QuotaWindow[] {
  return quota?.windows.filter((window) => quotaWindowAlertLevel(window, tiers) === 'tier3') ?? []
}
/** 账号是否需要侧栏/卡片轻提示关注（仅限第三档告急或账号本身 error/expired） */
export function accountNeedsUrgentAttention(account: Pick<SubscriptionAccountView, 'status' | 'quota'>, tiers: QuotaAlertTiers): boolean {
  return account.status === 'error' || account.status === 'expired' || urgentQuotaWindows(account.quota, tiers).length > 0
}
export interface QuotaAlert {
  accountId: string
  accountLabel: string
  provider: SubscriptionProvider
  window: QuotaWindow
  /** 触发的预警档位（新主进程必传；缺省按 tier3 兜底以兼容旧壳） */
  level?: QuotaAlertLevel
  /** 触发该次提醒的剩余百分比阈值（如 50 / 25 / 5） */
  thresholdRemainingPercent?: number
}

/** agy CLI 登录态快照（`agy login --status` 解析结果；只读邮箱，不接触任何凭据存储） */
export interface AgyAccountStatus { installed: boolean; email: string | null }

export type AgySwitchState = 'preparing' | 'awaiting_code' | 'exchanging' | 'done' | 'failed' | 'cancelled'

export interface AgySwitchSessionView {
  sessionId: string
  state: AgySwitchState
  /** 目标账号邮箱（仅用于 login_hint 预选与展示），未知为 null */
  targetEmail: string | null
  /** 仅 awaiting_code 时非空 */
  authUrl: string | null
  /** 仅 done 时非空 */
  email: string | null
  error: string | null
}

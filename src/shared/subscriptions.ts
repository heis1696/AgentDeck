export type SubscriptionProvider = 'claude' | 'codex' | 'antigravity' | 'kimi' | 'glm' | 'deepseek'

export type SubscriptionSource = 'oauth' | 'local-cli' | 'cliproxy' | 'manual'

export interface QuotaWindow {
  id: string
  label: string
  usedPercent: number | null
  remainingPercent: number | null
  used?: number
  limit?: number
  unit?: string
  resetAt?: number
  resetLabel?: string
}

export interface SubscriptionQuota {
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
export interface SubscriptionAccountView {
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
export function isValidQuotaThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 50 && value <= 100
}
export function quotaWindowUsedPercent(window: QuotaWindow): number | null {
  return window.usedPercent ?? (window.remainingPercent === null ? null : 100 - window.remainingPercent)
}
export function quotaWindowIsDangerous(window: QuotaWindow, threshold: number): boolean {
  const used = quotaWindowUsedPercent(window)
  return used !== null && Number.isFinite(used) && used >= threshold
}
export function dangerousQuotaWindows(quota: SubscriptionQuota | undefined, threshold: number): QuotaWindow[] {
  return quota?.windows.filter((window) => quotaWindowIsDangerous(window, threshold)) ?? []
}
export interface QuotaAlert { accountId: string; accountLabel: string; provider: SubscriptionProvider; window: QuotaWindow }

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

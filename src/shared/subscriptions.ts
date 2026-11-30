export type SubscriptionProvider = 'claude' | 'codex' | 'antigravity' | 'kimi'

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

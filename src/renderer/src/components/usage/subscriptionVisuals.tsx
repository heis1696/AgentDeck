import { useEffect, useRef, useState } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Compass, Cpu, Layers, Sparkles, Terminal, Zap } from 'lucide-react'
import {
  accountNeedsUrgentAttention,
  quotaWindowAlertLevel,
  type QuotaAlertLevel,
  type QuotaAlertTiers,
  type QuotaWindow,
  type SubscriptionAccountView,
  type SubscriptionProvider
} from '../../../../shared/subscriptions'
import {
  formatResetCountdown,
  isValidResetTimestamp,
  quotaBarTone,
  quotaWindowRemaining,
  quotaWindowUsed,
  type QuotaBarTone
} from './subscriptionMeta'

const PROVIDER_ICON_MAP: Record<SubscriptionProvider, LucideIcon> = {
  antigravity: Sparkles,
  claude: Cpu,
  codex: Terminal,
  kimi: Zap,
  glm: Layers,
  deepseek: Compass
}

const ALERT_LEVEL_LABEL: Record<QuotaAlertLevel, string> = {
  tier1: '提醒',
  tier2: '偏低',
  tier3: '告急'
}

const pad2 = (n: number): string => String(n).padStart(2, '0')

/** 服务商主题色小图标徽章（与 tokens.css 的 --hue 联动，复用 Lucide 矢量图标） */
export function ProviderIconBadge({
  provider,
  size = 'md',
  className = ''
}: {
  provider: SubscriptionProvider
  size?: 'sm' | 'md'
  className?: string
}) {
  const Icon = PROVIDER_ICON_MAP[provider] ?? Sparkles
  const iconPx = size === 'sm' ? 14 : 16
  return (
    <span className={`us-provider-ico is-${size}${className ? ` ${className}` : ''}`} aria-hidden="true">
      <Icon size={iconPx} />
    </span>
  )
}

/** 重置倒计时文案：把「后重置」拆成独立后缀，窄容器只留时长（完整文案仍在 DOM 与 title 里） */
export function ResetText({ text }: { text: string }) {
  const match = /^(.*\S)(\s*后重置)$/.exec(text)
  if (!match) return <>{text}</>
  return <>{match[1]}<span className="quota-reset-suffix">{match[2]}</span></>
}

const MINUTE_MS = 60_000

/**
 * 在订阅配额视图可见且存在有效重置时间时，以单一分钟级定时器驱动重算；
 * 不可见（小窗隐藏、页面不可见或切离页签）时暂停计时，恢复可见或账号数据更新时立即按当前时间补算，卸载清理。
 */
export function useQuotaClockNow(enabled: boolean, syncDeps?: unknown): number {
  const [documentVisible, setDocumentVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'
  )
  const [now, setNow] = useState<number>(() => Date.now())
  const active = enabled && documentVisible
  const activeRef = useRef(active)
  activeRef.current = active
  const prevSyncRef = useRef(syncDeps)

  useEffect(() => {
    if (!enabled || typeof document === 'undefined') return undefined
    setDocumentVisible(document.visibilityState !== 'hidden')
    const onVisibilityChange = () => {
      const visible = document.visibilityState !== 'hidden'
      setDocumentVisible(visible)
      if (visible) setNow(Date.now())
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [enabled])

  useEffect(() => {
    if (!active) return undefined
    setNow(Date.now())
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      setNow(Date.now())
    }, MINUTE_MS)
    return () => clearInterval(timer)
  }, [active])

  useEffect(() => {
    if (prevSyncRef.current === syncDeps) return
    prevSyncRef.current = syncDeps
    if (activeRef.current) setNow(Date.now())
  }, [syncDeps])

  return now
}

/** 格式化重置时刻（用于悬浮提示或辅助展示）：当日内显示 HH:MM，跨日显示 M/D HH:MM */
export function formatResetClock(resetAt: number | undefined, now = Date.now()): string | null {
  if (!isValidResetTimestamp(resetAt)) return null
  const safeNow = Number.isFinite(now) ? now : Date.now()
  const target = new Date(resetAt)
  if (Number.isNaN(target.getTime())) return null
  const clock = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`
  const diffMs = resetAt - safeNow
  if (diffMs >= -60_000 && diffMs <= 24 * 3_600_000) return clock
  return `${target.getMonth() + 1}/${target.getDate()} ${clock}`
}

export interface QuotaWindowViewModel {
  rem: number | null
  used: number | null
  tone: QuotaBarTone
  alertLevel: QuotaAlertLevel | null
  alertTag: string | null
  isUnknown: boolean
  remPct: number
  usedPct: number
  remWidth: number
  usedWidth: number
  hasBoth: boolean
  resetText: string | null
  resetClock: string | null
  resetExpired: boolean
  resetTooltip: string | null
}

/** 统一计算单个配额窗口的剩余/已用方向比例、预警段位与重置时间展示口径 */
export function computeQuotaWindowView(
  window: QuotaWindow,
  alertTiers: QuotaAlertTiers,
  now = Date.now()
): QuotaWindowViewModel {
  const safeNow = Number.isFinite(now) ? now : Date.now()
  const rem = quotaWindowRemaining(window)
  const used = quotaWindowUsed(window)
  const tone = quotaBarTone(window, alertTiers)
  const alertLevel = quotaWindowAlertLevel(window, alertTiers)
  const alertTag = alertLevel ? ALERT_LEVEL_LABEL[alertLevel] : null
  const isUnknown = rem === null && used === null
  const remPct = rem !== null ? Math.min(100, Math.max(0, rem)) : 0
  const usedPct = used !== null ? Math.min(100, Math.max(0, used)) : (rem !== null ? Math.max(0, 100 - remPct) : 0)
  const remWidth = remPct > 0 ? Math.max(3, remPct) : 0
  const usedWidth = usedPct > 0 ? Math.max(3, usedPct) : 0
  const hasBoth = remPct > 0 && usedPct > 0

  const validResetAt = isValidResetTimestamp(window.resetAt)
  const fallbackLabel = typeof window.resetLabel === 'string' && window.resetLabel.trim() ? window.resetLabel.trim() : null
  const resetExpired = validResetAt && window.resetAt! <= safeNow
  const countdown = validResetAt
    ? (resetExpired ? null : formatResetCountdown(window.resetAt, safeNow))
    : fallbackLabel
  const resetClock = validResetAt ? formatResetClock(window.resetAt, safeNow) : null
  const resetText = resetExpired ? '已到重置窗口' : countdown
  const resetTooltip = resetClock
    ? (resetText && !resetText.includes(resetClock) ? `${resetText}（${resetClock}）` : `${resetClock} 重置`)
    : resetText

  return {
    rem,
    used,
    tone,
    alertLevel,
    alertTag,
    isUnknown,
    remPct,
    usedPct,
    remWidth,
    usedWidth,
    hasBoth,
    resetText,
    resetClock,
    resetExpired,
    resetTooltip
  }
}

export interface AccountStatusViewModel {
  isCurrent: boolean
  isErrorCard: boolean
  statusTag: string | null
  statusTone: 'bad' | 'idle' | null
  issueMessage: string | null
}

/** 统一判定账号当前态、错误/过期/待查状态标识及提示文案，绝不把未知/异常粉饰为正常 */
export function resolveAccountStatusView(
  account: SubscriptionAccountView,
  alertTiers: QuotaAlertTiers,
  isCurrent: boolean
): AccountStatusViewModel {
  const isErrorCard = accountNeedsUrgentAttention(account, alertTiers)
  if (account.status === 'expired') {
    return {
      isCurrent,
      isErrorCard,
      statusTag: '已过期',
      statusTone: 'bad',
      issueMessage: account.error ?? '凭证已过期，请重新登录或刷新凭证。'
    }
  }
  if (account.status === 'error') {
    return {
      isCurrent,
      isErrorCard,
      statusTag: '异常',
      statusTone: 'bad',
      issueMessage: account.error ?? '配额查询异常，请点击刷新重试。'
    }
  }
  if (account.status === 'idle' || !account.quota) {
    return {
      isCurrent,
      isErrorCard,
      statusTag: account.status === 'idle' ? '待刷新' : null,
      statusTone: account.status === 'idle' ? 'idle' : null,
      issueMessage: account.error ?? null
    }
  }
  return {
    isCurrent,
    isErrorCard,
    statusTag: null,
    statusTone: null,
    issueMessage: account.error ?? null
  }
}

/** 提取全部账号中最近一次实际检查时间戳 */
export function formatLatestCheckTime(
  accounts: readonly SubscriptionAccountView[],
  fmtTimeFn: (ts: number) => string
): string | null {
  let latest = 0
  for (const acc of accounts) {
    const ts = acc.quota?.checkedAt ?? acc.lastCheckedAt ?? 0
    if (Number.isFinite(ts) && ts > latest) latest = ts
  }
  return latest > 0 ? fmtTimeFn(latest) : null
}

import { useEffect, useRef, useState } from 'react'
import type { AttentionSnapshot } from '../../../../shared/attention'
import type { AppSettings } from '../../../../shared/types'
import {
  cloneDefaultQuotaAlertTiers,
  normalizeQuotaAlertTiers,
  quotaWindowRemainingPercent,
  quotaWindowVisualLevel,
  type QuotaAlertTiers,
  type SubscriptionAccountView
} from '../../../../shared/subscriptions'
import { bridge } from '../../api'
import { PROVIDER_META } from '../usage/subscriptionMeta'
import { useQuotaClockNow } from '../usage/subscriptionVisuals'

export function useAttentionSnapshot() {
  const attention = bridge?.attention
  const latest = useRef<AttentionSnapshot | null>(null)
  const [snapshot, setSnapshot] = useState<AttentionSnapshot | null>(null)
  const [failed, setFailed] = useState(!attention)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (!attention) return
    let active = true
    const apply = (next: AttentionSnapshot) => {
      if (!active || (latest.current && next.revision <= latest.current.revision)) return
      latest.current = next
      setSnapshot(next)
      setFailed(false)
    }
    const unsubscribe = attention.onSnapshot(apply)
    void attention.snapshot().then(apply).catch(() => {
      if (active && !latest.current) setFailed(true)
    })
    return () => { active = false; unsubscribe() }
  }, [attention, attempt])

  return {
    attention, latest, snapshot, failed,
    retry: attention ? () => { setFailed(false); setAttempt((n) => n + 1) } : undefined
  }
}

// Match the quota guard's allowance for one missed 30-minute refresh.
const MAX_OBSERVATION_AGE = 60 * 60_000

function tightestQuota(accounts: SubscriptionAccountView[], tiers: QuotaAlertTiers, now: number) {
  let tightest: { label: string; remaining: number; tone: ReturnType<typeof quotaWindowVisualLevel>; validUntil: number } | null = null
  for (const account of accounts) {
    const { quota } = account
    if (account.status !== 'ok' || !quota || quota.quality === 'empty' || quota.quality === 'unavailable') continue
    if ([account.staleReason, quota.staleReason].some((reason) => reason && reason !== 'partial')) continue
    if ((account.retryAt ?? 0) > now || (quota.retryAt ?? 0) > now) continue
    for (const window of quota.windows) {
      const observedAt = window.observedAt ?? quota.observedAt ?? account.observedAt ?? quota.checkedAt
      const lastAttempt = Math.max(account.lastAttemptAt ?? 0, quota.lastAttemptAt ?? 0, window.lastAttemptAt ?? 0)
      const validUntil = Math.min(observedAt + MAX_OBSERVATION_AGE, window.resetAt ?? Infinity, account.expiresAt ?? Infinity)
      if (!(observedAt > 0 && observedAt <= now && validUntil > now) || lastAttempt > observedAt ||
          window.staleReason || (window.retryAt ?? 0) > now) continue
      const value = window.remainingPercent ?? window.usedPercent
      if (value == null || !Number.isFinite(value) || value < 0 || value > 100) continue
      const remaining = quotaWindowRemainingPercent(window)
      if (remaining === null || (tightest && remaining >= tightest.remaining)) continue
      tightest = {
        label: `${PROVIDER_META[account.provider]?.shortLabel ?? account.provider} ${window.label}`,
        remaining,
        tone: quotaWindowVisualLevel(window, tiers),
        validUntil
      }
    }
  }
  return tightest
}

export function useEdgeQuota() {
  const api = bridge?.subscriptions
  const [accounts, setAccounts] = useState<SubscriptionAccountView[]>([])
  const [tiers, setTiers] = useState(cloneDefaultQuotaAlertTiers)
  const now = useQuotaClockNow(accounts.length > 0, accounts)
  const [deadlineNow, setDeadlineNow] = useState(0)
  const quota = tightestQuota(accounts, tiers, Math.max(now, deadlineNow, Date.now()))
  const deadline = quota?.validUntil

  useEffect(() => {
    if (deadline === undefined) return
    const timer = window.setTimeout(() => setDeadlineNow(Date.now()), Math.max(0, deadline - Date.now()))
    return () => window.clearTimeout(timer)
  }, [deadline])

  useEffect(() => {
    if (!api) return
    let active = true
    let accountsUpdated = false
    let tiersUpdated = false
    const unsubscribe = api.onUpdated(({ accounts: next, alertTiers }) => {
      if (!active) return
      accountsUpdated = true
      setAccounts(next)
      if (alertTiers) {
        tiersUpdated = true
        setTiers(normalizeQuotaAlertTiers(alertTiers))
      }
    })
    void api.list().then((next) => {
      if (active && !accountsUpdated) setAccounts(next)
    }).catch(() => {})
    void api.getAlertTiers?.().then((next) => {
      if (active && !tiersUpdated) setTiers(normalizeQuotaAlertTiers(next))
    }).catch(() => {})
    return () => { active = false; unsubscribe() }
  }, [api])

  return quota
}

export function useEdgeTheme() {
  const api = bridge?.settings
  const [settings, setSettings] = useState<AppSettings | null>(null)
  useEffect(() => {
    if (!api) return
    let active = true
    let updated = false
    const unsubscribe = api.onUpdated((next) => { updated = true; setSettings(next) })
    void api.get().then((next) => {
      if (active && !updated) setSettings(next)
    }).catch(() => {})
    return () => { active = false; unsubscribe() }
  }, [api])

  useEffect(() => {
    if (!settings) return
    const root = document.documentElement
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const apply = () => root.classList.toggle('light', settings.theme === 'light' || (settings.theme === 'system' && media.matches))
    apply()
    root.style.setProperty('--ui-font-size', `${settings.uiFontSize ?? 14}px`)
    root.dataset.skin = settings.skin ?? 'obsidian'
    root.dataset.effects = settings.calmEffects ? 'calm' : 'full'
    if (settings.theme === 'system') {
      media.addEventListener('change', apply)
      return () => media.removeEventListener('change', apply)
    }
  }, [settings])
}

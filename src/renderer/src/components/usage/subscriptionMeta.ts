import {
  quotaWindowRemainingPercent,
  quotaWindowUsedPercent,
  quotaWindowVisualLevel,
  urgentQuotaWindows
} from '../../../../shared/subscriptions'
import type {
  AgyAccountStatus,
  AgySwitchSessionView,
  QuotaAlertTiers,
  QuotaWindow,
  SubscriptionAccountView,
  SubscriptionProvider,
  SubscriptionSource
} from '../../../../shared/subscriptions'

/**
 * 订阅展示共享元数据与纯函数：SubscriptionPanel / SubscriptionsView 与「快捷配额小窗」
 * 都从这里取厂商配色、来源文案、分组摘要与配额换算，保证主窗与小窗展示口径一致。
 * 全部为无副作用的纯函数/常量（折叠态读写除外，且有安全兜底）。
 */

/** 服务商稳定展示顺序（官方 CLI 订阅优先，API Key 余额类紧随） */
export const PROVIDER_ORDER: readonly SubscriptionProvider[] = ['antigravity', 'claude', 'codex', 'kimi', 'glm', 'deepseek']
const KNOWN_PROVIDERS = new Set<string>(PROVIDER_ORDER)

/** 厂商元数据：label 与存储的账号 label 前缀一致（用于去前缀），shortLabel 供紧凑卡片 */
export const PROVIDER_META: Record<SubscriptionProvider, { label: string; shortLabel: string; hue: string }> = {
  claude: { label: 'Claude', shortLabel: 'Claude', hue: 'var(--backend-hue-3)' },
  codex: { label: 'Codex', shortLabel: 'Codex', hue: 'var(--backend-hue-2)' },
  antigravity: { label: 'Antigravity', shortLabel: 'Antigravity', hue: 'var(--backend-hue-1)' },
  kimi: { label: 'Kimi', shortLabel: 'Kimi', hue: 'var(--backend-hue-4)' },
  glm: { label: 'GLM · 智谱 BigModel', shortLabel: 'GLM', hue: 'var(--backend-hue-5)' },
  deepseek: { label: 'DeepSeek', shortLabel: 'DeepSeek', hue: 'var(--backend-hue-6)' }
}

/** 只认 API Key、没有 OAuth 的服务商（手动添加与卡片来源徽标用 Key 语义的文案） */
export const API_KEY_PROVIDERS = new Set<SubscriptionProvider>(['glm', 'deepseek'])

export const SOURCE_LABELS: Record<SubscriptionSource, string> = {
  oauth: 'OAuth',
  'local-cli': '本机 CLI',
  cliproxy: 'CLIProxyAPI',
  manual: '导入/Token'
}

/** 密钥脱敏展示：`sk-or-v1-xxxxxxxx•••1234` 形态，空值显示占位符 */
export function maskSecret(secret: string): string {
  const s = secret.trim()
  if (!s) return '—'
  if (s.length <= 10) return '••••'
  return `${s.slice(0, 6)}•••${s.slice(-4)}`
}

/** 去掉与左侧厂商徽标重复的前缀（如 "Claude (xxx)" -> "xxx"） */
export function formatAccountHeading(acc: { label: string; email?: string }, providerLabel: string): string {
  const raw = acc.label.trim()
  const escaped = providerLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parenMatch = new RegExp(`^${escaped}\\s*\\((.+)\\)$`, 'i').exec(raw)
  if (parenMatch) return parenMatch[1].trim()
  const sepMatch = new RegExp(`^${escaped}\\s*[·:\\-/]\\s*(.+)$`, 'i').exec(raw)
  if (sepMatch) return sepMatch[1].trim()
  if (raw.toLowerCase() === providerLabel.toLowerCase()) return acc.email?.trim() ?? ''
  return raw
}

/** agy CLI 当前账号一行文案：检测中 / 未安装 / 未登录 / 当前邮箱 */
export function formatAgyStatusLine(status: AgyAccountStatus | null): string {
  if (!status) return '检测中…'
  if (!status.installed) return '未检测到 agy CLI'
  return status.email ?? '未登录'
}

/** agy 切换会话是否仍在进行中（关闭弹窗前要据此 cancel，避免残留 logout / login 进程） */
export function agySessionActive(session: AgySwitchSessionView | null): boolean {
  return !!session && (session.state === 'preparing' || session.state === 'awaiting_code' || session.state === 'exchanging')
}

/** 窗口已用百分比（0–100）：直接复用共享换算（优先 usedPercent，其次 100 - remainingPercent） */
export function quotaWindowUsed(window: QuotaWindow): number | null {
  return quotaWindowUsedPercent(window)
}

/** 窗口剩余百分比（0–100）：剩余电量条的填色宽度口径，与已用互补 */
export function quotaWindowRemaining(window: QuotaWindow): number | null {
  return quotaWindowRemainingPercent(window)
}

/** 判断重置时间戳是否有效（排除缺失、NaN、Infinity、非正数及超出 Date 可表示范围的值） */
export function isValidResetTimestamp(resetAt: unknown): resetAt is number {
  return typeof resetAt === 'number' && Number.isFinite(resetAt) && resetAt > 0 && Math.abs(resetAt) <= 8.64e15
}

/** 账号列表中是否至少存在一个带有效重置时间戳的配额窗口 */
export function hasValidResetTimestamp(accounts: readonly SubscriptionAccountView[]): boolean {
  return accounts.some((acc) => acc.quota?.windows.some((w) => isValidResetTimestamp(w.resetAt)))
}

/** resetAt 相对当前时刻的倒计时文案（有效未来时间按实时差值计算；已过期或无效返回 null） */
export function formatResetCountdown(resetAt: number | undefined, now = Date.now()): string | null {
  if (!isValidResetTimestamp(resetAt) || !Number.isFinite(now)) return null
  const diffMs = resetAt - now
  if (diffMs <= 0) return null
  const totalMinutes = Math.round(diffMs / 60_000)
  if (totalMinutes <= 0) return '即将重置'
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h 后重置`
  if (hours > 0) return `${hours}h ${minutes}m 后重置`
  return `${minutes}m 后重置`
}

export type QuotaBarTone = 'is-ok' | 'is-notice' | 'is-warn' | 'is-bad' | ''

/** 剩余电量条语义色：按三档剩余阈值分段着色（翠绿→钴靛→琥珀→红）；无读数返回空（中性） */
export function quotaBarTone(window: QuotaWindow, tiers: QuotaAlertTiers): QuotaBarTone {
  const level = quotaWindowVisualLevel(window, tiers)
  if (level === 'tier3') return 'is-bad'
  if (level === 'tier2') return 'is-warn'
  if (level === 'tier1') return 'is-notice'
  return quotaWindowRemaining(window) !== null ? 'is-ok' : ''
}

/** 空间同侧双标文案：`剩余 X% · 已用 Y% (used/limit)`；缺一侧只展已有侧，均缺返回 '—' */
export function formatQuotaPercentText(window: QuotaWindow): string {
  const rem = quotaWindowRemaining(window)
  const used = quotaWindowUsed(window)
  const remPart = rem !== null ? `剩余 ${rem}%` : null
  const usedPart = used !== null ? `已用 ${used}%` : null
  const frac = window.used !== undefined && window.limit !== undefined ? ` (${window.used}/${window.limit})` : ''
  if (remPart && usedPart) return `${remPart} · ${usedPart}${frac}`
  if (remPart) return remPart
  if (usedPart) return `${usedPart}${frac}`
  return '—'
}

/** 三档预警紧凑概览：`50% / 25% / 5%`（关闭档位淡化标注）；三档全关返回「已关闭」 */
export function formatAlertTiersBrief(tiers: QuotaAlertTiers): string {
  const parts = [
    { enabled: tiers.tier1.enabled, remainingPercent: tiers.tier1.remainingPercent },
    { enabled: tiers.tier2.enabled, remainingPercent: tiers.tier2.remainingPercent },
    { enabled: tiers.tier3.enabled, remainingPercent: tiers.tier3.remainingPercent }
  ]
  if (!parts.some((part) => part.enabled)) return '已关闭'
  return parts
    .map((part) => (part.enabled ? `${part.remainingPercent}%` : `(${part.remainingPercent}%)`))
    .join(' / ')
}

export interface ProviderAccountGroup {
  provider: SubscriptionProvider
  accounts: SubscriptionAccountView[]
}

/** 按稳定服务商顺序分组；仅产出存在账号的组（未知服务商兜底追加在末尾） */
export function groupAccountsByProvider(accounts: readonly SubscriptionAccountView[]): ProviderAccountGroup[] {
  const map = new Map<SubscriptionProvider, SubscriptionAccountView[]>()
  for (const acc of accounts) {
    const list = map.get(acc.provider)
    if (list) list.push(acc)
    else map.set(acc.provider, [acc])
  }
  const groups: ProviderAccountGroup[] = []
  for (const provider of PROVIDER_ORDER) {
    const list = map.get(provider)
    if (list?.length) {
      groups.push({ provider, accounts: list })
      map.delete(provider)
    }
  }
  for (const [provider, list] of map) {
    if (list.length) groups.push({ provider, accounts: list })
  }
  return groups
}

export interface ProviderGroupSummary {
  count: number
  /** 触达第三档（告急，且已启用）的窗口数：组头红色轻提示只认这个 */
  urgentCount: number
  errorCount: number
  /** 组内所有窗口的最低剩余百分比（无读数窗口不参与；全缺为 null） */
  minRemainingPercent: number | null
  minTone: QuotaBarTone
  balanceSummary: string | null
}

/** 单个服务商分组头摘要：告急窗口数 / 异常账号数 / 最低剩余百分比（按对应语义色展示） / 纯余额摘要 */
export function summarizeProviderGroup(accounts: readonly SubscriptionAccountView[], tiers: QuotaAlertTiers): ProviderGroupSummary {
  let urgentCount = 0
  let errorCount = 0
  let minRemainingPercent: number | null = null
  let minTone: QuotaBarTone = ''
  let balanceSummary: string | null = null

  for (const acc of accounts) {
    if (acc.status === 'error' || acc.status === 'expired') errorCount++
    urgentCount += urgentQuotaWindows(acc.quota, tiers).length
    for (const w of acc.quota?.windows ?? []) {
      const remaining = quotaWindowRemaining(w)
      if (remaining !== null && (minRemainingPercent === null || remaining < minRemainingPercent)) {
        minRemainingPercent = remaining
        minTone = quotaBarTone(w, tiers)
      }
    }
    if (!balanceSummary && acc.quota?.credits?.remaining) {
      balanceSummary = acc.quota.credits.remaining
    }
  }
  return { count: accounts.length, urgentCount, errorCount, minRemainingPercent, minTone, balanceSummary }
}

/** 全部账号里剩余百分比最低的窗口（总览主读数）；没有任何读数时返回 null */
export function findTightestWindow(accounts: readonly SubscriptionAccountView[]): { account: SubscriptionAccountView; window: QuotaWindow } | null {
  let best: { account: SubscriptionAccountView; window: QuotaWindow } | null = null
  let lowest = Infinity
  for (const account of accounts) {
    for (const window of account.quota?.windows ?? []) {
      const remaining = quotaWindowRemaining(window)
      if (remaining !== null && remaining < lowest) {
        lowest = remaining
        best = { account, window }
      }
    }
  }
  return best
}

/** 订阅服务商折叠偏好持久化键（默认空 = 全部展开） */
export const COLLAPSED_PROVIDERS_STORAGE_KEY = 'agentdeck:subscription-collapsed-providers'

export function loadCollapsedProviders(): Set<SubscriptionProvider> {
  try {
    if (typeof localStorage === 'undefined') return new Set()
    const raw = localStorage.getItem(COLLAPSED_PROVIDERS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    const out = new Set<SubscriptionProvider>()
    for (const item of parsed) {
      if (typeof item === 'string' && KNOWN_PROVIDERS.has(item)) out.add(item as SubscriptionProvider)
    }
    return out
  } catch {
    return new Set()
  }
}

export function saveCollapsedProviders(collapsed: ReadonlySet<SubscriptionProvider>): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(COLLAPSED_PROVIDERS_STORAGE_KEY, JSON.stringify([...collapsed]))
  } catch {
    // 隐私模式或存储受限时静默降级，不阻断折叠交互
  }
}

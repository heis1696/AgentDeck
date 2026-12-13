<<<<<<< HEAD
import { dangerousQuotaWindows, quotaWindowIsDangerous } from '../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, QuotaWindow, SubscriptionAccountView, SubscriptionProvider, SubscriptionSource } from '../../../../shared/subscriptions'

/**
 * 订阅展示共享元数据与纯函数：SubscriptionPanel / SubscriptionsView 与「快捷配额小窗」
 * 都从这里取厂商配色、来源文案、分组摘要与配额换算，保证主窗与小窗展示口径一致。
 * 全部为无副作用的纯函数/常量（折叠态读写除外，且有安全兜底）。
 */

/** 服务商稳定展示顺序（官方 CLI 订阅优先，API Key 余额类紧随） */
export const PROVIDER_ORDER: readonly SubscriptionProvider[] = ['antigravity', 'claude', 'codex', 'kimi', 'glm', 'deepseek']
const KNOWN_PROVIDERS = new Set<string>(PROVIDER_ORDER)

=======
import { quotaWindowIsDangerous } from '../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, QuotaWindow, SubscriptionProvider, SubscriptionSource } from '../../../../shared/subscriptions'

/**
 * 订阅展示共享元数据与纯函数：SubscriptionPanel 与下一轮「快捷用量小窗」
 * 都从这里取厂商配色、来源文案与配额换算，保证两处展示口径一致。
 * 全部为无副作用的纯函数/常量，禁止在这里发请求或读桥。
 */

>>>>>>> agentdeck/t_mxkvp5cg_a52d6fd5c44b_c5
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

/** 窗口已用百分比：优先 usedPercent，其次 100 - remainingPercent（夹到 ≥0），都缺为 null */
export function quotaWindowUsed(window: QuotaWindow): number | null {
  if (window.usedPercent !== null && window.usedPercent !== undefined) return window.usedPercent
  if (window.remainingPercent !== null && window.remainingPercent !== undefined) return Math.max(0, 100 - window.remainingPercent)
  return null
}

export type QuotaBarTone = 'is-ok' | 'is-warn' | 'is-bad' | ''

/** 配额窗口语义色：达危险线或 ≥90% 红、≥75% 琥珀、其余翠绿；无读数返回空（中性） */
export function quotaBarTone(window: QuotaWindow, threshold: number): QuotaBarTone {
  const used = quotaWindowUsed(window)
  if (used === null) return ''
  if (quotaWindowIsDangerous(window, threshold) || used >= 90) return 'is-bad'
  if (used >= 75) return 'is-warn'
  return 'is-ok'
}

/** 单行配额文案：`已用 85% (42/50)` / `剩余 66%` / `—`，紧凑小窗直接可用 */
export function formatQuotaPercentText(window: QuotaWindow): string {
  const used = quotaWindowUsed(window)
  if (used !== null) {
    const frac = window.used !== undefined && window.limit !== undefined ? ` (${window.used}/${window.limit})` : ''
    return `已用 ${used}%${frac}`
  }
  return window.remainingPercent !== null ? `剩余 ${window.remainingPercent}%` : '—'
}
<<<<<<< HEAD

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
  dangerCount: number
  errorCount: number
  maxUsedPercent: number | null
  maxTone: QuotaBarTone
  balanceSummary: string | null
}

/** 单个服务商分组头摘要：告警窗口数 / 异常账号数 / 最高窗口使用率 / 纯余额摘要 */
export function summarizeProviderGroup(accounts: readonly SubscriptionAccountView[], threshold: number): ProviderGroupSummary {
  let dangerCount = 0
  let errorCount = 0
  let maxUsedPercent: number | null = null
  let maxTone: QuotaBarTone = ''
  let balanceSummary: string | null = null

  for (const acc of accounts) {
    if (acc.status === 'error' || acc.status === 'expired') errorCount++
    const dangers = dangerousQuotaWindows(acc.quota, threshold)
    dangerCount += dangers.length
    for (const w of acc.quota?.windows ?? []) {
      const used = quotaWindowUsed(w)
      if (used !== null && (maxUsedPercent === null || used > maxUsedPercent)) {
        maxUsedPercent = used
        maxTone = quotaBarTone(w, threshold)
      }
    }
    if (!balanceSummary && acc.quota?.credits?.remaining) {
      balanceSummary = acc.quota.credits.remaining
    }
  }
  return { count: accounts.length, dangerCount, errorCount, maxUsedPercent, maxTone, balanceSummary }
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
=======
>>>>>>> agentdeck/t_mxkvp5cg_a52d6fd5c44b_c5

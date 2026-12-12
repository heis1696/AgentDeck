import { quotaWindowIsDangerous } from '../../../../shared/subscriptions'
import type { AgyAccountStatus, AgySwitchSessionView, QuotaWindow, SubscriptionProvider, SubscriptionSource } from '../../../../shared/subscriptions'

/**
 * 订阅展示共享元数据与纯函数：SubscriptionPanel 与下一轮「快捷用量小窗」
 * 都从这里取厂商配色、来源文案与配额换算，保证两处展示口径一致。
 * 全部为无副作用的纯函数/常量，禁止在这里发请求或读桥。
 */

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

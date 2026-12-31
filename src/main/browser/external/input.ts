import {
  FINGERPRINT_LANGUAGES, FINGERPRINT_ENVIRONMENT_NAME_MAX,
  type FingerprintLanguage, type ExternalEngineId, type FingerprintEnvironmentInput, type IncognitoLaunchInput, type ExternalManagedEngineId, type ExternalProxy
} from '../../../shared/browser/external'

const ENGINE_IDS: readonly ExternalEngineId[] = ['ungoogled', 'edge', 'chrome', 'brave']
const PROXY_SCHEMES = ['http:', 'https:', 'socks5:']

/** 只接受 协议://主机:端口，返回重新拼装的值，避免把多余内容带进启动参数 */
export function parseProxyServer(value: unknown): string {
  const invalid = () => new Error('代理地址格式应为 http://主机:端口、https://主机:端口 或 socks5://主机:端口')
  if (typeof value !== 'string' || value.length > 300) throw invalid()
  const match = /^(https?|socks5):\/\/(\[[0-9a-f:.]+\]|[a-z0-9._-]+):(\d{1,5})\/?$/i.exec(value.trim())
  if (!match) {
    if (/^[a-z0-9]+:\/\/[^/]*@/i.test(value.trim())) throw new Error('暂不支持带账号密码的代理，请改用本机代理端口')
    throw invalid()
  }
  const scheme = match[1].toLowerCase()
  const port = Number(match[3])
  if (!PROXY_SCHEMES.includes(`${scheme}:`) || port < 1 || port > 65535) throw invalid()
  return `${scheme}://${match[2].toLowerCase()}:${port}`
}

export function parseExternalProxy(value: unknown): ExternalProxy {
  const proxy = value as { mode?: unknown; server?: unknown } | null
  if (proxy && typeof proxy === 'object') {
    if (proxy.mode === 'system' || proxy.mode === 'direct') return { mode: proxy.mode }
    if (proxy.mode === 'custom') return { mode: 'custom', server: parseProxyServer(proxy.server) }
  }
  throw new Error('代理设置无效')
}

export function parseIncognitoLaunchInput(value: unknown): IncognitoLaunchInput {
  if (!value || typeof value !== 'object') throw new Error('启动参数无效')
  const input = value as { engineId?: unknown; proxy?: unknown }
  if (!ENGINE_IDS.includes(input.engineId as ExternalEngineId)) throw new Error('未知的浏览器内核')
  return { engineId: input.engineId as ExternalEngineId, proxy: parseExternalProxy(input.proxy) }
}

export function parseManagedEngineId(value: unknown): ExternalManagedEngineId {
  if (value !== 'ungoogled' && value !== 'fingerprint') throw new Error('未知的浏览器内核')
  return value
}

function parseTimezone(value: unknown): string | null {
  if (value === null) return null
  // 只收地区名：「+08:00」这类偏移写法内核不认，会悄悄退回本机时区
  if (typeof value === 'string' && value.length <= 64 && /^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value })
      return value
    } catch { /* 落到下面统一报错 */ }
  }
  throw new Error('时区无效，请从列表中选择')
}

/** 界面入参与磁盘上的环境列表共用，返回只含已知字段的新对象 */
export function parseFingerprintEnvironmentInput(value: unknown): FingerprintEnvironmentInput {
  if (!value || typeof value !== 'object') throw new Error('环境设置无效')
  const input = value as Record<string, unknown>
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (!name) throw new Error('请填写环境名称')
  if (name.length > FINGERPRINT_ENVIRONMENT_NAME_MAX || /\p{Cc}/u.test(name)) throw new Error(`环境名称最多 ${FINGERPRINT_ENVIRONMENT_NAME_MAX} 个字`)
  if (input.brand !== 'chrome' && input.brand !== 'edge') throw new Error('浏览器品牌无效')
  if (input.language !== null && !FINGERPRINT_LANGUAGES.includes(input.language as FingerprintLanguage)) throw new Error('语言无效')
  if (typeof input.keepData !== 'boolean') throw new Error('数据保留设置无效')
  return {
    name, brand: input.brand, timezone: parseTimezone(input.timezone),
    language: input.language as FingerprintLanguage | null, proxy: parseExternalProxy(input.proxy), keepData: input.keepData
  }
}

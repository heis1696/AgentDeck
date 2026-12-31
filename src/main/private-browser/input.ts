import type { PrivateEngineId, PrivateLaunchInput, PrivateProxy } from '../../shared/private-browser'

const ENGINE_IDS: readonly PrivateEngineId[] = ['ungoogled', 'edge', 'chrome', 'brave']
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

export function parsePrivateProxy(value: unknown): PrivateProxy {
  const proxy = value as { mode?: unknown; server?: unknown } | null
  if (proxy && typeof proxy === 'object') {
    if (proxy.mode === 'system' || proxy.mode === 'direct') return { mode: proxy.mode }
    if (proxy.mode === 'custom') return { mode: 'custom', server: parseProxyServer(proxy.server) }
  }
  throw new Error('代理设置无效')
}

export function parsePrivateLaunchInput(value: unknown): PrivateLaunchInput {
  if (!value || typeof value !== 'object') throw new Error('启动参数无效')
  const input = value as { engineId?: unknown; proxy?: unknown }
  if (!ENGINE_IDS.includes(input.engineId as PrivateEngineId)) throw new Error('未知的浏览器内核')
  return { engineId: input.engineId as PrivateEngineId, proxy: parsePrivateProxy(input.proxy) }
}

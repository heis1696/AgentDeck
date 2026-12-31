// 无痕侧栏的网址解析：纯函数，错误信息不回显输入内容。
import { isIPv4, isIPv6 } from 'node:net'

const INCOMPLETE = '请输入完整网址'
const UNSUPPORTED = '只支持 http 和 https 网址'
const CREDENTIALS = '不支持带账号密码的网址'

const isWeb = (url: URL): boolean => url.protocol === 'http:' || url.protocol === 'https:'

function parse(value: string): URL | undefined {
  try { return new URL(value) } catch { return undefined }
}

/** 把用户输入变成可以加载的网址；不合法时抛中文错误 */
export function parseAddress(input: string): string {
  const text = input.trim()
  if (!text) throw new Error('请输入网址')
  // URL 会悄悄删掉换行和制表符，必须先拦
  if (/[\s\p{Cc}]/u.test(text)) throw new Error(INCOMPLETE)

  let source = text
  let explicit = false
  if (isIPv6(text)) source = `[${text}]`
  else {
    const scheme = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(text)
    // 「主机:端口」与「协议:」写法相同，冒号后只有端口数字时按主机处理
    if (scheme && !/^\d{1,5}(?:[/?#]|$)/.test(scheme[2])) {
      explicit = scheme[2].startsWith('//')
      if (!explicit) {
        if (/^[^/?#]*@/.test(scheme[2]) && !/^mailto$/i.test(scheme[1])) throw new Error(CREDENTIALS)
        throw new Error(/^https?$/i.test(scheme[1]) ? INCOMPLETE : UNSUPPORTED)
      }
      if (!/^https?$/i.test(scheme[1])) throw new Error(UNSUPPORTED)
    }
  }
  if (!explicit) {
    const authority = /^[^/\\?#]*/.exec(source)![0]
    if (!authority) throw new Error(INCOMPLETE)
    if (authority.includes('@')) throw new Error(CREDENTIALS)
    // 「3.14」「2024」会被 URL 当成 IPv4 简写
    if (/^[\d.]+$/.test(authority.replace(/:\d+$/, '')) && !isIPv4(authority.replace(/:\d+$/, ''))) throw new Error(INCOMPLETE)
  }

  let url = parse(explicit ? source : `http://${source}`)
  if (!url) throw new Error(INCOMPLETE)
  if (url.username || url.password) throw new Error(CREDENTIALS)
  const host = url.hostname
  const ipv6 = host.startsWith('[')
  if (!ipv6 && !/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.?$/.test(host)) throw new Error(INCOMPLETE)
  if (!explicit) {
    const single = !host.includes('.')
    // 单独一个中文词更像搜索词，不是主机名
    if (single && host.startsWith('xn--') && !url.port) throw new Error(INCOMPLETE)
    if (!ipv6 && !single && !isIPv4(host) && !host.endsWith('.localhost')) url = parse(`https://${source}`)
    if (!url) throw new Error(INCOMPLETE)
  }
  return url.href
}

/** 网页要求打开的新标签：只接受不带账号密码的 http/https */
export function isPageUrl(value: string): boolean {
  const url = parse(value)
  return !!url && isWeb(url) && !url.username && !url.password
}

/** 网页内的导航与重定向；子框架另允许几种不离开网页的地址 */
export function isFrameUrlAllowed(value: string, mainFrame: boolean): boolean {
  const url = parse(value)
  if (!url) return false
  if (isWeb(url)) return true
  return !mainFrame && (url.protocol === 'blob:' || url.protocol === 'data:' ||
    (url.protocol === 'about:' && (url.pathname === 'blank' || url.pathname === 'srcdoc')))
}

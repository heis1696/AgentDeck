export type ChatResource =
  | { kind: 'web'; url: string }
  | { kind: 'file'; path: string; line?: number }

const sourceFile = /(?:\.(?:[cm]?[jt]sx?|pyw?|rb|rs|go|java|kt|kts|swift|vue|svelte|php|html?|css|scss|less|sh|fish|zsh|bash|ps1|bat|cmd|c|cpp|cc|h|hpp|cs|fs|lua|r|dart|sql|mdx?|txt|log|jsonc?|jsonl|toml|properties|ya?ml|xml|ini|conf|cfg|csv|tsv|svg|png|jpe?g|webp|gif|bmp|ico|avif|pdf|docx?|xlsx?|pptx?|mp4|m4v|webm|mov|ogv|mkv|mp3|wav|ogg|flac|m4a|aac|opus|zip|7z|tar|gz|wasm|sqlite|db)|(?:^|\/)(?:Makefile|Dockerfile|LICENSE|README|\.gitignore))$/i
const locationSuffix = /(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?(?:-L?\d+)?)$/i
const webAddress = /^https?:\/\//i

export function chatResource(raw: string, workdir?: string, explicit = false): ChatResource | null {
  let value = raw.trim()
  if (!value || /[\x00-\x1f]/.test(value)) return null
  if (webAddress.test(value)) {
    try {
      const url = new URL(value)
      return { kind: 'web', url: url.href }
    } catch { return null }
  }
  if (!workdir) return null
  const fileUrl = /^file:\/\/\//i.test(value)
  if (fileUrl) value = value.slice(7)
  // 先从原文拆行号再解码：%23L7 是文件名的一部分，不是定位符
  const match = locationSuffix.exec(value)
  const line = match ? Number(match[1] ?? match[2]) : undefined
  if (match) value = value.slice(0, match.index)
  if (explicit) value = value.replace(/#.*$/, '') // 文档内锚点（guide.md#install）只用来定位文件
  if (/[?#]/.test(value)) return null
  if (explicit || fileUrl) {
    try { value = decodeURIComponent(value) } catch { /* 文件名里的普通 %，按原文处理 */ }
  }
  value = value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1')
  if (value.startsWith('//') || /[\x00-\x1f]/.test(value)) return null
  const base = workdir.replace(/\\/g, '/').replace(/\/+$/, '') + '/'
  if (/^[a-z]:\//i.test(value) || value.startsWith('/')) {
    const windows = /^[a-z]:\//i.test(base)
    if (!(windows ? value.toLowerCase().startsWith(base.toLowerCase()) : value.startsWith(base))) return null
    value = value.slice(base.length)
  }
  const parts = value.split('/').filter((part) => part && part !== '.')
  if (!parts.length || parts.includes('..') || value.includes(':')) return null
  const path = parts.join('/')
  if (!explicit && !sourceFile.test(path)) return null
  return { kind: 'file', path, line }
}

const absolutePath = /^(?:file:\/\/\/|[a-z]:[\\/]|[\\/])/i

export function resourceSpans(text: string, workdir?: string) {
  const spans: { start: number; end: number; resource: ChatResource }[] = []
  // 没认出来的绝对路径结束的位置：紧跟一个空格的下一段可能是同一文件名的后半截，不能单独当成文件
  let brokenAt = -1
  const tokens = /(?:^|[\s`'"(<@=，。；：（【「“])((?:https?:\/\/|file:\/\/\/|[a-z]:[\\/]|\.?\.?[\\/])?[^\s`'"()<>\[\]{}，。；：（）【】「」“”！？、,;]+)/giu
  for (const match of text.matchAll(tokens)) {
    const token = match[1].replace(/[.!?:]+$/, '')
    const tail = match.index === brokenAt && match[0].startsWith(' ')
    brokenAt = -1
    const stop = match.index! + match[0].length
    if (tail && !absolutePath.test(token) && !webAddress.test(token)) { brokenAt = /\.\w+$/.test(token) ? -1 : stop; continue }
    if (!token || (!token.includes('.') && !webAddress.test(token) && !token.includes('/') && !token.includes('\\'))) continue
    const resource = chatResource(token, workdir)
    if (!resource) {
      if (absolutePath.test(token)) brokenAt = stop
      continue
    }
    const start = match.index! + match[0].length - match[1].length
    spans.push({ start, end: start + token.length, resource })
    if (spans.length === 100) break
  }
  return spans
}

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
  if (/^file:\/\/\//i.test(value)) value = value.slice(7)
  if (explicit) {
    try { value = decodeURIComponent(value) } catch { return null }
  }
  value = value.replace(/\\/g, '/').replace(/^\/([a-z]:\/)/i, '$1')
  const match = locationSuffix.exec(value)
  const line = match ? Number(match[1] ?? match[2]) : undefined
  if (match) value = value.slice(0, match.index)
  if (value.startsWith('//') || /[\x00-\x1f?#]/.test(value)) return null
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

export function resourceSpans(text: string, workdir?: string) {
  const spans: { start: number; end: number; resource: ChatResource }[] = []
  const tokens = /(?:^|[\s`'"(<@=，。；：（【「“])((?:https?:\/\/|file:\/\/\/|[a-z]:[\\/]|\.?\.?[\\/])?[^\s`'"()<>\[\]{}，。；：（）【】「」“”！？、,;]+)/giu
  for (const match of text.matchAll(tokens)) {
    const token = match[1].replace(/[.!?:]+$/, '')
    if (!token || (!token.includes('.') && !webAddress.test(token) && !token.includes('/'))) continue
    const resource = chatResource(token, workdir)
    if (!resource) continue
    const start = match.index! + match[0].length - match[1].length
    spans.push({ start, end: start + token.length, resource })
    if (spans.length === 100) break
  }
  return spans
}

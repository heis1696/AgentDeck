import { buildChatRequest, type LlmChatMessage } from '../llm-client'
import { systemFetch } from '../net-fetch'
import type { ApiPreset } from '../presets'

const MAX_RESPONSE_BYTES = 64 * 1024

function loopback(host: string) {
  return host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function endpointBase(base: string): URL | undefined {
  if (!/^https?:\/\/[^/]/i.test(base) || /[\s\\?#]/.test(base) || /^https?:\/\/[^/]*@/i.test(base)) return
  let url: URL
  try { url = new URL(base) } catch { return }
  if (url.username || url.password) return
  // Fix the HTTP alias to a loopback address even on hosts with a custom resolver.
  if (url.protocol === 'http:' && url.hostname === 'localhost') url.hostname = '127.0.0.1'
  if (url.protocol !== 'https:' && !loopback(url.hostname)) return
  return url
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    let bytes = 0
    let content = ''
    const decoder = new TextDecoder()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_RESPONSE_BYTES) throw new Error()
      content += decoder.decode(chunk.value, { stream: true })
    }
    signal.throwIfAborted()
    return JSON.parse(content + decoder.decode())
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

export async function requestText(preset: ApiPreset, base: URL, model: string, messages: LlmChatMessage[],
  signal: AbortSignal, transport?: typeof fetch): Promise<string> {
  const draft = buildChatRequest({ ...preset, baseURL: base.href }, messages, model, 1024)
  // Use a single endpoint. Bare origins and /v1 use the conventional endpoint;
  // custom gateway paths and full endpoints are honored without a fallback POST.
  const path = base.pathname.replace(/\/+$/, '')
  const url = (!path || path.endsWith('/v1')) && draft.urls.length === 2 ? draft.urls[1] : draft.urls[0]
  if (endpointBase(url)?.origin !== base.origin) throw new Error()
  const direct = loopback(base.hostname) || base.hostname === 'localhost'
  const response = await (transport ?? (direct ? globalThis.fetch : systemFetch))(url, {
    method: 'POST',
    headers: draft.headers,
    body: draft.body,
    credentials: 'omit',
    redirect: 'error',
    signal
  })
  if (signal.aborted || !response.ok || response.redirected || (response.url && response.url !== url)) {
    void response.body?.cancel().catch(() => {})
    throw new Error()
  }
  const json = await readJson(response, signal)
  if (draft.protocol === 'openai') {
    const text = (json as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content
    return typeof text === 'string' ? text : ''
  }
  const parts = (json as { content?: Array<{ type?: unknown; text?: unknown }> })?.content
  return Array.isArray(parts)
    ? parts.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
    : ''
}

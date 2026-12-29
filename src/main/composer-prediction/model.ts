import { buildChatRequest } from '../llm-client'
import { systemFetch } from '../net-fetch'
import type { ApiPreset } from '../presets'
import { endpointBase } from '../relay-discussion/transport'

export function predictionEndpoint(preset: ApiPreset) {
  if (preset.baseURL.length > 512) return
  const base = endpointBase(preset.baseURL)
  if (!base) return
  const draft = buildChatRequest({ ...preset, baseURL: base.href }, [])
  const path = base.pathname.replace(/\/+$/, '')
  const url = (!path || path.endsWith('/v1')) && draft.urls.length === 2 ? draft.urls[1] : draft.urls[0]
  if (endpointBase(url)?.origin === base.origin) return { url, base, protocol: draft.protocol }
}

export async function askPredictionModel(preset: ApiPreset, endpoint: NonNullable<ReturnType<typeof predictionEndpoint>>,
  model: string, content: string, signal: AbortSignal, transport?: typeof fetch, thinking?: import('../../shared/types').AgentThinking): Promise<string | null> {
  const draft = buildChatRequest({ ...preset, baseURL: endpoint.base.href }, [{ role: 'user', content }], model, 48)
  const body = { ...JSON.parse(draft.body), max_tokens: 48, stream: false }
  if (thinking && thinking !== 'off' && thinking !== 'auto') {
    const effort = thinking === 'low' || thinking === 'medium' ? thinking : 'high'
    if (draft.protocol === 'openai') {
      body.reasoning_effort = effort
      delete body.max_tokens
      body.max_completion_tokens = 512
    } else {
      body.thinking = { type: 'enabled', budget_tokens: 1024 }
      body.max_tokens = 1152
    }
  }
  if (draft.protocol === 'openai') delete draft.headers['x-api-key']
  else delete draft.headers.authorization
  const { hostname } = endpoint.base
  const loopback = hostname === '[::1]' || hostname === 'localhost' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
  signal.throwIfAborted()
  const response = await (transport ?? (loopback ? globalThis.fetch : systemFetch))(endpoint.url, {
    method: 'POST', headers: draft.headers, body: JSON.stringify(body), credentials: 'omit', redirect: 'error', signal
  })
  if (signal.aborted || !response.ok || response.redirected || (response.url && response.url !== endpoint.url)) {
    void response.body?.cancel().catch(() => {})
    throw new Error()
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let size = 0
    let json = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 16_384) throw new Error()
      json += decoder.decode(value, { stream: true })
    }
    signal.throwIfAborted()
    const data = JSON.parse(json + decoder.decode())
    if (draft.protocol === 'openai') {
      const choice = data?.choices?.length === 1 ? data.choices[0] : undefined
      const message = choice?.message
      return typeof message?.content === 'string' && !message.tool_calls && !message.function_call && !message.refusal &&
        (choice.finish_reason === undefined || choice.finish_reason === 'stop') ? message.content : null
    }
    // Extended thinking can precede the one visible text block. Never include
    // reasoning or accept any tool invocation as part of a suggestion.
    if (!Array.isArray(data?.content)) return null
    const parts = data.content.filter((item: { type?: string } | null) =>
      item?.type !== 'thinking' && item?.type !== 'redacted_thinking')
    const part = parts.length === 1 ? parts[0] : undefined
    return part?.type === 'text' && typeof part.text === 'string' &&
      (data.stop_reason === undefined || data.stop_reason === 'end_turn') ? part.text : null
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
  }
}

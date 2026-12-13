import type { PermissionRequest } from '../../shared/contracts'
import type { TaskEvent } from '../../shared/types'
import type { AgentBackend, BackendSession, BackendSessionEvents, BackendTurnStamp } from './types'
import { bindTurn } from './types'
import { jsonObject } from './cli-common'
import { parseEditMeta, stringifyToolArgs } from './edit-meta'

type RecordValue = Record<string, unknown>
export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
const LIVE_TYPES = new Set(['text.delta', 'reasoning.delta', 'tool.input.delta', 'compaction.delta'])

/** provider 上下文窗口表缓存：按 baseUrl 10 分钟，避免每回合打 `/config/providers`；失败不缓存空表 */
const PROVIDER_LIMITS_TTL_MS = 10 * 60 * 1000
const PROVIDER_LIMITS_TIMEOUT_MS = 5_000
const providerLimitsCache = new Map<string, { expiresAt: number; limits: Map<string, number> }>()

/** 解析 `/config/providers`（或回退 `/provider`）里每个 provider 下各 model 的 limit.context，
 *  同时索引 `${providerId}/${modelId}` 与 `${modelId}` 两种小写键，供不同形态的 activeModel 命中 */
function collectProviderContextLimits(payload: unknown, limits: Map<string, number>): void {
  const root = jsonObject(payload)
  const data = jsonObject(root.data)
  const source = root.providers ?? data.providers ?? payload
  const addProvider = (providerId: string, rawModels: unknown) => {
    const pid = providerId.trim().toLowerCase()
    for (const [modelId, rawModel] of Object.entries(jsonObject(rawModels))) {
      const model = jsonObject(rawModel)
      const rawLimit = model.limit
      const context = numberValue(rawLimit)
        ?? numberValue(jsonObject(rawLimit).context)
        ?? numberValue(jsonObject(rawLimit).contextWindow)
        ?? numberValue(jsonObject(rawLimit).maxTokens)
        ?? numberValue(model.context)
        ?? numberValue(model.contextWindow)
      if (context === undefined || !Number.isFinite(context) || context <= 0) continue
      const maxTokens = Math.round(context)
      const mid = modelId.trim().toLowerCase()
      if (!mid) continue
      if (pid) limits.set(`${pid}/${mid}`, maxTokens)
      limits.set(mid, maxTokens)
    }
  }
  if (Array.isArray(source)) {
    for (const entry of source) {
      const provider = jsonObject(entry)
      const pid = stringValue(provider.id ?? provider.providerID ?? provider.providerId ?? provider.name)
      addProvider(pid, provider.models)
    }
    return
  }
  for (const [providerId, entry] of Object.entries(jsonObject(source))) {
    const provider = jsonObject(entry)
    addProvider(providerId, provider.models ?? provider)
  }
}

function stringValue(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback }
function numberValue(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function parseJson(text: string): unknown { try { return JSON.parse(text) } catch { return undefined } }
function responseJson(response: Response, timeoutMs = 15_000): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<unknown>((_, reject) => { timer = setTimeout(() => reject(new OpencodeServerUnavailableError('OpenCode response timed out')), timeoutMs) })
  const body = response.text().then((text) => text ? parseJson(text) : undefined)
  return Promise.race([body, timeout]).finally(() => { if (timer) clearTimeout(timer) })
}
function payloadOf(value: RecordValue): RecordValue { return jsonObject(value.properties ?? value.payload ?? value.data ?? value) }
function eventType(value: RecordValue): string { return stringValue(value.type ?? value.event ?? value.name) }
function eventSession(value: RecordValue, payload: RecordValue): string { return stringValue(value.sessionID ?? value.sessionId ?? payload.sessionID ?? payload.sessionId) }
function eventSequence(value: RecordValue, payload: RecordValue): number | undefined { return numberValue(value.seq) ?? numberValue(value.sequence) ?? numberValue(payload.seq) ?? numberValue(payload.sequence) }

export class OpencodeServerVersionError extends Error {
  constructor(message: string) { super(message); this.name = 'OpencodeServerVersionError' }
}
export class OpencodeServerUnavailableError extends Error {
  constructor(message: string) { super(message); this.name = 'OpencodeServerUnavailableError' }
}
export function validateOpencodeVersion(version: string): string {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim())
  if (!match) throw new OpencodeServerVersionError(`Unrecognised OpenCode server version: ${version || '(empty)'}`)
  if (Number(match[1]) !== 1) throw new OpencodeServerVersionError(`Unsupported OpenCode server version: ${version}`)
  return version.trim()
}

export interface OpencodeServerClientOptions {
  baseUrl: string
  fetch?: FetchLike
  directory?: string
  skipVersionProbe?: boolean
  requestTimeoutMs?: number
}

/** REST/SSE client for OpenCode. Current endpoint names are used first, with
 * compatibility fallbacks for the short-lived server protocol. */
export class OpencodeServerClient {
  readonly baseUrl: string
  private readonly fetchFn: FetchLike
  private readonly directory?: string
  private readonly requestTimeoutMs: number
  private streamMode: 'global' | 'session' = 'global'
  constructor(options: OpencodeServerClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.fetchFn = options.fetch ?? fetch
    this.directory = options.directory
    this.requestTimeoutMs = options.requestTimeoutMs ?? 15_000
  }
  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers)
    if (!headers.has('accept')) headers.set('accept', 'application/json')
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
    if (this.directory) headers.set('x-opencode-directory', this.directory)
    const request = this.fetchFn(new URL(path, this.baseUrl), { ...init, headers })
    // Health/command calls must not leave a TaskRunner blocked forever while
    // a sidecar is half-started. SSE is intentionally excluded because its
    // response remains open until the caller aborts it.
    if (headers.get('accept') === 'text/event-stream') return request
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<Response>((_, reject) => { timer = setTimeout(() => reject(new OpencodeServerUnavailableError(`OpenCode request timed out: ${path}`)), this.requestTimeoutMs) })
    try { return await Promise.race([request, timeout]) } finally { if (timer) clearTimeout(timer) }
  }
  private query(path: string, directory?: string): string { return directory ? `${path}${path.includes('?') ? '&' : '?'}directory=${encodeURIComponent(directory)}` : path }
  async version(): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
    let lastError = ''
    for (const path of ['/global/health', '/health', '/version']) {
      try {
        const response = await this.request(path)
        const value = jsonObject(await responseJson(response, this.requestTimeoutMs))
        if (!response.ok) { lastError = `${path} HTTP ${response.status}`; continue }
        const data = jsonObject(value.data)
        const raw = stringValue(value.version ?? data.version ?? value.opencodeVersion)
        if (!raw) { lastError = `${path} returned no version`; continue }
        return { ok: true, version: validateOpencodeVersion(raw) }
      } catch (error) {
        if (error instanceof OpencodeServerVersionError) throw error
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    return { ok: false, error: `OpenCode server version probe failed: ${lastError || 'unknown error'}` }
  }
  private async json(path: string, method: string, body?: unknown): Promise<unknown> {
    let response: Response
    try { response = await this.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }) }
    catch (error) { throw new OpencodeServerUnavailableError(error instanceof Error ? error.message : String(error)) }
    const value = await responseJson(response, this.requestTimeoutMs)
    if (!response.ok) {
      const object = jsonObject(value)
      throw new Error(`OpenCode ${method} ${path} failed: ${stringValue(object.message ?? object.error, `HTTP ${response.status}`)}`)
    }
    return value
  }
  async createSession(directory = this.directory || process.cwd(), model?: string): Promise<string> {
    const body: RecordValue = {}
    const parsed = model?.includes('/') ? model.split('/', 2) : undefined
    if (parsed) body.model = { providerID: parsed[0], id: parsed[1] }
    let value: RecordValue
    try { value = jsonObject(await this.json(`/session?directory=${encodeURIComponent(directory)}`, 'POST', body)) }
    catch (error) {
      if (!String(error).includes('HTTP 404')) throw error
      value = jsonObject(await this.json('/session/create', 'POST', { ...body, directory }))
    }
    const data = jsonObject(value.data)
    const session = jsonObject(value.session)
    const result = jsonObject(value.result)
    const id = stringValue(value.id ?? value.sessionID ?? value.sessionId ?? data.id ?? data.sessionID ?? data.sessionId ?? session.id ?? session.sessionID ?? session.sessionId ?? result.id ?? result.sessionID ?? result.sessionId)
    if (!id) throw new Error('OpenCode server returned no session id')
    return id
  }
  async forkSession(sourceSessionId: string, directory = this.directory || process.cwd()): Promise<string> {
    const value = jsonObject(await this.json(this.query(`/session/${encodeURIComponent(sourceSessionId)}/fork`, directory), 'POST', {}))
    const data = jsonObject(value.data)
    const session = jsonObject(value.session)
    const result = jsonObject(value.result)
    const id = stringValue(value.id ?? value.sessionID ?? value.sessionId ?? data.id ?? data.sessionID ?? data.sessionId ?? session.id ?? session.sessionID ?? session.sessionId ?? result.id ?? result.sessionID ?? result.sessionId)
    if (!id || id === sourceSessionId) throw new Error('OpenCode server fork returned no new session id')
    return id
  }
  async prompt(sessionId: string, directoryOrText: string, textOrModel?: string, model?: string): Promise<void> {
    // Keep the original client shape `(sessionId, text, model?)` available to
    // callers while the backend uses `(sessionId, directory, text, model)`.
    const legacy = arguments.length < 4
    const directory = legacy ? (this.directory || process.cwd()) : directoryOrText
    const text = legacy ? directoryOrText : (textOrModel ?? '')
    if (legacy) model = textOrModel
    const body: RecordValue = { parts: [{ type: 'text', text }] }
    const parsed = model?.includes('/') ? model.split('/', 2) : undefined
    if (parsed) body.model = { providerID: parsed[0], modelID: parsed[1] }
    const base = `/session/${encodeURIComponent(sessionId)}`
    try { await this.json(this.query(`${base}/prompt_async`, directory), 'POST', body) }
    catch (error) { if (!String(error).includes('HTTP 404')) throw error; await this.json(this.query(`${base}/prompt`, directory), 'POST', body) }
  }
  async interrupt(sessionId: string, directory = this.directory || process.cwd()): Promise<void> {
    const base = `/session/${encodeURIComponent(sessionId)}`
    let response: unknown
    try { response = await this.json(this.query(`${base}/abort`, directory), 'POST') }
    catch (error) { if (!String(error).includes('HTTP 404')) throw error; response = await this.json(this.query(`${base}/interrupt`, directory), 'POST') }
    if (response === false || response && typeof response === 'object' && (response as { ok?: unknown }).ok === false) throw new Error('OpenCode refused to interrupt the session')
  }
  async close(sessionId: string, directory = this.directory || process.cwd()): Promise<void> {
    const path = this.query(`/session/${encodeURIComponent(sessionId)}`, directory)
    let response: unknown
    try { response = await this.json(path, 'DELETE') }
    catch (error) {
      if (!String(error).includes('HTTP 404')) throw error
      try { response = await this.json(this.query(`/session/${encodeURIComponent(sessionId)}/close`, directory), 'POST') }
      catch (fallback) {
        if (!String(fallback).includes('HTTP 404')) throw fallback
        try { await this.json(path, 'GET') }
        catch (lookup) { if (String(lookup).includes('HTTP 404')) return; throw lookup }
        throw fallback
      }
    }
    if (response === false || response && typeof response === 'object' && (response as { ok?: unknown }).ok === false) throw new Error('OpenCode refused to close the session')
  }
  async messages(sessionId: string, directory = this.directory || process.cwd()): Promise<unknown[]> {
    const value = await this.json(this.query(`/session/${encodeURIComponent(sessionId)}/message`, directory), 'GET')
    return Array.isArray(value) ? value : Array.isArray(jsonObject(value).data) ? jsonObject(value).data as unknown[] : []
  }
  /**
   * provider 直报的模型上下文窗口表（key 兼容 `providerId/modelId` 与裸 `modelId`，均小写）。
   * 5s 超时、按 baseUrl 内存缓存 10 分钟；任何失败静默返回空 Map，绝不阻断回合。
   */
  async providerContextLimits(directory = this.directory || process.cwd()): Promise<Map<string, number>> {
    const cacheKey = this.baseUrl
    const cached = providerLimitsCache.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return new Map(cached.limits)
    const limits = new Map<string, number>()
    const fetchLimits = async (path: string): Promise<Response | null> => {
      const controller = new AbortController()
      const timer = setTimeout(() => { try { controller.abort() } catch {} }, PROVIDER_LIMITS_TIMEOUT_MS)
      try {
        const headers = new Headers({ accept: 'application/json' })
        if (this.directory) headers.set('x-opencode-directory', this.directory)
        return await this.fetchFn(new URL(this.query(path, directory), this.baseUrl), { headers, signal: controller.signal })
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      let response = await fetchLimits('/config/providers')
      if (!response || response.status === 404) response = await fetchLimits('/provider')
      if (response?.ok) {
        collectProviderContextLimits(await responseJson(response, PROVIDER_LIMITS_TIMEOUT_MS), limits)
      }
    } catch {
      // 静默失败：窗口上限交给推断/目录兜底，不阻断回合
    }
    if (limits.size > 0) {
      providerLimitsCache.set(cacheKey, { expiresAt: Date.now() + PROVIDER_LIMITS_TTL_MS, limits: new Map(limits) })
    }
    return limits
  }
  /** 触发一次服务端原生上下文压缩：优先 `POST /session/{id}/summarize`，404 回退 `/compact`。
   *  model 形如 `providerId/modelId` 时精确指定模型，否则沿用会话当前模型（空 body）。 */
  async summarize(sessionId: string, directory = this.directory || process.cwd(), model?: string): Promise<void> {
    const body: RecordValue = {}
    const parsed = model?.includes('/') ? model.split('/', 2) : undefined
    if (parsed && parsed[0] && parsed[1]) body.model = { providerID: parsed[0], modelID: parsed[1] }
    const base = `/session/${encodeURIComponent(sessionId)}`
    try {
      await this.json(this.query(`${base}/summarize`, directory), 'POST', body)
    } catch (error) {
      if (!String(error).includes('HTTP 404')) throw error
      await this.json(this.query(`${base}/compact`, directory), 'POST', body)
    }
  }
  async permissionReply(requestId: string | number, decision: 'allow' | 'deny', directory = this.directory || process.cwd(), replyOverride?: 'once' | 'always' | 'reject'): Promise<void> {
    const id = encodeURIComponent(String(requestId))
    const reply = decision === 'deny' ? 'reject' : replyOverride ?? 'once'
    try {
      await this.json(this.query(`/permission/${id}/reply`, directory), 'POST', { reply, message: decision === 'allow' ? 'Allowed by AgentDeck' : 'Denied by AgentDeck' })
    } catch (error) {
      if (!String(error).includes('HTTP 404')) throw error
      await this.json(this.query(`/permission/${id}`, directory), 'POST', { response: decision })
    }
  }
  async stream(sessionId: string, after: number, directory: string, signal: AbortSignal, onEvent: (value: unknown) => Promise<void> | void): Promise<void>
  async stream(sessionId: string, after: number, signal: AbortSignal, onEvent: (value: unknown) => Promise<void> | void): Promise<void>
  async stream(sessionId: string, after: number, directoryOrSignal: string | AbortSignal, signalOrHandler: AbortSignal | ((value: unknown) => Promise<void> | void), maybeHandler?: (value: unknown) => Promise<void> | void): Promise<void> {
    const legacy = typeof directoryOrSignal !== 'string'
    const directory = legacy ? (this.directory || process.cwd()) : directoryOrSignal
    const signal = (legacy ? directoryOrSignal : signalOrHandler) as AbortSignal
    const onEvent = (legacy ? signalOrHandler : maybeHandler) as (value: unknown) => Promise<void> | void
    const cursor = Math.max(0, Math.floor(after))
    const globalPath = this.query(`/event?after=${cursor}`, directory)
    const sessionPath = this.query(`/session/${encodeURIComponent(sessionId)}/event?after=${cursor}`, directory)
    const paths = this.streamMode === 'session' ? [sessionPath, globalPath] : [globalPath, sessionPath]
    let response: Response | undefined
    let chosen = 0
    for (const path of paths) {
      const candidate = await this.request(path, { headers: { accept: 'text/event-stream' }, signal })
      if (candidate.ok) { response = candidate; break }
      if (candidate.status !== 404) throw new Error(`OpenCode SSE failed: HTTP ${candidate.status}`)
      chosen++
    }
    if (!response) throw new Error('OpenCode SSE endpoint unavailable')
    this.streamMode = chosen === 1 ? 'session' : 'global'
    if (!response.body) throw new Error('OpenCode SSE response has no body')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let dataLines: string[] = []
    const dispatch = async () => { if (!dataLines.length) return; const value = parseJson(dataLines.join('\n')); dataLines = []; if (value !== undefined) await onEvent(value) }
    try {
      while (!signal.aborted) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        let newline = -1
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '')
          buffer = buffer.slice(newline + 1)
          if (!line) { await dispatch(); continue }
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
      }
      if (buffer.startsWith('data:')) dataLines.push(buffer.slice(5).trimStart())
      await dispatch()
    } finally { try { await reader.cancel() } catch {} }
  }
}

function permissionRequest(payload: RecordValue): PermissionRequest | null {
  const requestId = payload.id ?? payload.requestID ?? payload.requestId
  if (typeof requestId !== 'string' && typeof requestId !== 'number') return null
  const metadata = jsonObject(payload.metadata)
  const options = Array.isArray(payload.options) ? payload.options.map((item, index) => {
    const option = jsonObject(item)
    const optionId = stringValue(option.optionId ?? option.id, index === 0 ? 'allow' : 'deny')
    const decision = stringValue(jsonObject(option.response).decision ?? option.decision, optionId === 'allow' ? 'allow' : 'deny')
    return { optionId, name: stringValue(option.name ?? option.label, optionId), ...(stringValue(option.description) ? { description: stringValue(option.description) } : {}), response: { decision } }
  }) : []
  if (!options.length) options.push({ optionId: 'allow', name: 'Allow', response: { decision: 'allow' } }, { optionId: 'deny', name: 'Deny', response: { decision: 'deny' } })
  return { requestId, toolName: stringValue(payload.toolName ?? payload.permission ?? payload.tool ?? metadata.tool, 'opencode'), reason: stringValue(payload.reason ?? payload.description ?? metadata.description, 'OpenCode requested permission'), riskLevel: stringValue(payload.riskLevel ?? payload.risk ?? payload.permission, 'unknown'), input: payload.input ?? metadata, options }
}
function usageData(payload: RecordValue): { total?: number; data: RecordValue } {
  const tokens = jsonObject(payload.tokens)
  const cache = jsonObject(tokens.cache)
  const cacheRead = numberValue(cache.read) ?? 0
  const cacheWrite = numberValue(cache.write) ?? 0
  const input = numberValue(tokens.input) ?? numberValue(payload.inputTokens)
  const output = numberValue(tokens.output) ?? numberValue(payload.outputTokens)
  const reasoning = numberValue(tokens.reasoning) ?? numberValue(payload.reasoningTokens)
  const total = numberValue(tokens.total) ?? numberValue(payload.totalTokens) ?? (input !== undefined || output !== undefined || reasoning !== undefined ? (input ?? 0) + (output ?? 0) + (reasoning ?? 0) + cacheRead + cacheWrite : undefined)
  const cost = numberValue(payload.cost) ?? numberValue(payload.costUsd)
  const time = jsonObject(payload.time)
  const durationMs = numberValue(payload.durationMs) ?? (numberValue(time.end) !== undefined && numberValue(time.start) !== undefined ? (numberValue(time.end)! - numberValue(time.start)!) : undefined)
  return { total, data: { ...payload, ...(input !== undefined || output !== undefined || reasoning !== undefined || total !== undefined ? { cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, inputTokens: input === undefined ? undefined : input + cacheRead + cacheWrite, outputTokens: output, reasoningTokens: reasoning, totalTokens: total } : {}), ...(cost !== undefined ? { costUsd: cost } : {}), ...(durationMs !== undefined ? { durationMs } : {}) } }
}

export interface OpencodeServerBackendOptions extends OpencodeServerClientOptions { required?: boolean }

export function createOpencodeServerBackend(options: OpencodeServerBackendOptions): AgentBackend {
  return {
    id: 'opencode', label: 'OpenCode', thinkingSwitchMode: 'none',
    // resumeSessionId 直接复用 server 侧既有会话（resumeSessionId || createSession），
    // 后续 prompt 全部投给该会话 id：不悄悄新建
    supportsResume: true,
    // forkFromSessionId 走 POST /session/{id}/fork
    supportsFork: true,
    // 原生压缩：POST /session/{id}/summarize（404 回退 /compact）
    supportsCompact: true,
    async probe() {
      try {
        const result = await new OpencodeServerClient(options).version()
        return result.ok ? { ok: true, detail: `OpenCode server ${result.version}` } : { ok: false, detail: result.error }
      } catch (error) { return { ok: false, detail: error instanceof Error ? error.message : String(error) } }
    },
    async start({ prompt, workdir, mode, events: rawEvents, resumeSessionId, forkFromSessionId, model, turn, idleTimeoutMs }) {
      const directory = workdir || options.directory || process.cwd()
      const client = new OpencodeServerClient({ ...options, directory, requestTimeoutMs: options.requestTimeoutMs ?? 5_000 })
      if (!options.skipVersionProbe) {
        const result = await client.version()
        if (!result.ok) throw new OpencodeServerUnavailableError(result.error)
      }
      const sessionId = resumeSessionId || (forkFromSessionId ? await client.forkSession(forkFromSessionId, directory) : await client.createSession(directory, model))
      /** 当前活跃模型（model 入参兜底；message.updated / poll 的 info.providerID+modelID 覆盖） */
      let activeModel = model?.trim() || ''
      const noteModel = (providerId: string, modelId: string) => {
        const mid = modelId.trim()
        if (!mid) return
        const pid = providerId.trim()
        activeModel = pid && !mid.includes('/') ? `${pid}/${mid}` : mid
      }
      /** provider 直报的上下文窗口表（会话建立后异步预取，不阻塞首回合；失败静默） */
      let contextLimits = new Map<string, number>()
      let contextLimitsPending: Promise<Map<string, number>> | undefined
      const ensureContextLimits = () => {
        if (!contextLimitsPending) {
          contextLimitsPending = client.providerContextLimits(directory)
            .then((limits) => { if (limits.size > 0) contextLimits = limits; return contextLimits })
            .catch(() => contextLimits)
        }
        return contextLimitsPending
      }
      const lookupContextLimit = (modelId: string): number | undefined => {
        const key = modelId.trim().toLowerCase()
        if (!key) return undefined
        return contextLimits.get(key) ?? (key.includes('/') ? contextLimits.get(key.slice(key.lastIndexOf('/') + 1)) : undefined)
      }
      /** 单步完成的上下文占用上报：命中 provider 窗口表时附带 provider 上限 */
      const reportContextUsage = (payload: RecordValue) => {
        const tokens = jsonObject(payload.tokens)
        const cache = jsonObject(tokens.cache)
        const cacheRead = numberValue(cache.read) ?? 0
        const cacheWrite = numberValue(cache.write) ?? 0
        const input = numberValue(tokens.input) ?? numberValue(payload.inputTokens)
        const output = numberValue(tokens.output) ?? numberValue(payload.outputTokens)
        const reasoning = numberValue(tokens.reasoning) ?? numberValue(payload.reasoningTokens)
        const totalInput = (input ?? 0) + cacheRead + cacheWrite
        const usedTokens = numberValue(tokens.total) ?? numberValue(payload.totalTokens) ?? (totalInput + (output ?? 0) + (reasoning ?? 0))
        if (!Number.isFinite(usedTokens) || usedTokens <= 0) return
        const maxTokens = lookupContextLimit(activeModel)
        turnEvents?.onContextUsage?.({
          usedTokens,
          inputTokens: totalInput,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          ...(output !== undefined ? { outputTokens: output } : {}),
          ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
          ...(activeModel ? { model: activeModel } : {}),
          ...(maxTokens ? { maxTokens, maxTokensSource: 'provider' as const } : {})
        })
      }
      void ensureContextLimits()
      /**
       * 常驻 server 连接上"在飞回合"的发射通道：每回合一个不可变通道（bindTurn 固定身份），
       * 换回合只换指针；没有回合身份时退回会话级通道（老调用方零变化）。
       */
      let turnEvents: BackendSessionEvents = turn ? bindTurn(rawEvents, turn) : rawEvents
      const setTurn = (stamp?: BackendTurnStamp) => { turnEvents = stamp ? bindTurn(rawEvents, stamp) : rawEvents }
      turnEvents.onSessionId?.(sessionId)
      const abort = new AbortController()
      let closed = false
      let idleTimer: ReturnType<typeof setTimeout> | undefined
      let turnIdleTimeout: number | undefined
      let turnGeneration = 0
      const activeTools = new Set<string>()
      let anonymousTools = 0
      /** 最近一次工具启动之后是否又流出了新的助手文本：有 → server 在工具之后继续了回合，
       *  后续 idle 即权威终态（即使个别工具 part 永缺完成事件）；无 → idle 更可能是工具启动间隙的过渡态 */
      let textAfterToolStart = false
      const armIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer)
        if (!active) return
        const base = turnIdleTimeout ?? 10 * 60 * 1000
        // The runner also enforces its own (usually shorter) tool budget.
        const budget = activeTools.size || anonymousTools
          ? (base < 60_000 ? base * 3 : Math.max(base * 3, 30 * 60 * 1000)) : base
        idleTimer = setTimeout(() => {
          finish(false, 'OpenCode session prompt timed out')
          void client.interrupt(sessionId, directory).catch(() => {})
        }, budget)
      }
      let cursor = 0
      let active: { startedAt: number; text: Map<string, string>; reasoning: Map<string, string>; tokens?: number; resolve: (r: { ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }) => void; ended: boolean } | undefined
      const seen = new Set<string>()
      const accountedSteps = new Set<string>()
      const emit = (event: Omit<TaskEvent, 'seq' | 'ts'>) => {
        if (event.kind === 'tool' && event.data && typeof event.data === 'object') {
          const data = event.data as Record<string, unknown>
          const id = typeof data.toolId === 'string' && data.toolId ? data.toolId : undefined
          if (data.phase === 'started') { if (id) activeTools.add(id); else anonymousTools++; textAfterToolStart = false }
          else if (data.phase === 'result' || data.phase === 'completed' || data.phase === 'failed') {
            if (id) activeTools.delete(id); else anonymousTools = Math.max(0, anonymousTools - 1)
          }
          armIdleTimer()
        } else if (event.kind === 'text') {
          textAfterToolStart = true
        }
        turnEvents?.onEvent({ ...event, ts: Date.now() })
      }
      const finish = (ok: boolean, error?: string, responseOverride?: string) => {
        const turn = active
        if (!turn || turn.ended) return
        turn.ended = true; active = undefined
        const explicit = [...turn.text.entries()].filter(([id, value]) => id !== '__stream' && value).map(([, value]) => value)
        const allText = explicit.join('\n').trim()
        const response = responseOverride ?? (explicit.length ? explicit[explicit.length - 1].trim() : (turn.text.get('__stream') ?? '').trim())
        if (response) emit({ kind: 'final', type: 'text.ended', durability: 'durable', durable: true, text: response })
        const durationMs = Date.now() - turn.startedAt
        // 收口用本回合自己的通道：终态带着本回合身份发出，随后到达的旧回合事件不会被记到新回合
        turnEvents.onTurnEnd({ ok, response, error, tokenCount: turn.tokens, durationMs, delegationText: allText && allText !== response ? allText : undefined })
        turn.resolve({ ok, response, error, tokenCount: turn.tokens, durationMs })
      }
      const handleEvent = async (value: unknown) => {
        const raw = jsonObject(value); const type = eventType(raw); const payload = payloadOf(raw); const sid = eventSession(raw, payload)
        const seq = eventSequence(raw, payload)
        cursor = Math.max(cursor, seq ?? cursor + 1)
        if (sid && sid !== sessionId) return
        const id = stringValue(raw.id ?? payload.eventId)
        if (id) { if (seen.has(id)) return; seen.add(id); if (seen.size > 5000) seen.delete(seen.values().next().value as string) }
        if (type === 'server.connected') return
        // 非增量压缩事件（如 session.compacted / compaction）：显式标记一次上下文压缩
        if (/(?:compaction|compacted)/i.test(type) && !type.endsWith('delta')) {
          turnEvents?.onContextUsage?.({ compactEvent: true })
        }
        if (active) armIdleTimer()
        turnEvents?.onHeartbeat?.()
        if (type === 'permission.asked' || type === 'permission.ask') {
          const request = permissionRequest(payload); if (!request) return
          const choice = mode === 'yolo'
            ? { decision: 'allow' as const }
            : await turnEvents?.onPermission?.(request) ?? { decision: 'deny' as const }
          const selected = request.options.find((option) => ['allow', 'once', 'always'].includes(option.response.decision)
            && (choice.optionId === undefined || option.optionId === choice.optionId))
          const allow = choice.decision === 'allow' && (mode === 'yolo' || !!selected)
          const selectedReply = allow ? selected?.response.decision === 'always' ? 'always' : 'once' : 'reject'
          try { await client.permissionReply(request.requestId, allow ? 'allow' : 'deny', directory, selectedReply) } catch (error) { emit({ kind: 'error', type: 'permission.error', durability: 'durable', durable: true, text: error instanceof Error ? error.message : String(error) }) }
          return
        }
        if (type === 'message.part.delta') {
          const field = stringValue(payload.field).toLowerCase(); const delta = stringValue(payload.delta); if (!delta) return
          const mapped = field.includes('reason') ? 'reasoning.delta' : field.includes('compaction') ? 'compaction.delta' : field.includes('input') || field.includes('tool') ? 'tool.input.delta' : 'text.delta'
          if (mapped === 'text.delta' && active) active.text.set('__stream', (active.text.get('__stream') ?? '') + delta)
          emit({ kind: 'text', type: mapped, durability: 'live', durable: false, text: delta, data: payload }); return
        }
        if (type === 'message.updated') {
          // assistant info 直报 providerID/modelID：更新活跃模型（供窗口上限命中与上报标注）
          const info = jsonObject(payload.info ?? raw.info)
          noteModel(stringValue(info.providerID ?? info.providerId), stringValue(info.modelID ?? info.modelId))
        }
        if (type === 'message.updated' && Array.isArray(payload.parts)) {
          for (const part of payload.parts) await handleEvent({ id: `part:${stringValue(jsonObject(part).id)}`, type: 'message.part.updated', properties: { sessionID: sessionId, part } })
          return
        }
        const part = jsonObject(payload.part ?? raw.part); const partType = stringValue(part.type)
        if (type === 'message.part.updated' || type === 'message.part' || (type === 'message.part.delta' && Object.keys(part).length)) {
          if (partType === 'text' && typeof part.text === 'string') {
            const id = stringValue(part.id, `text-${active?.text.size ?? 0}`); const previous = active?.text.get(id) ?? ''; active?.text.set(id, part.text)
            if (part.text.length > previous.length && part.text.startsWith(previous)) emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: part.text.slice(previous.length) })
            else if (part.text !== previous) emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: part.text })
          } else if (partType === 'reasoning' && typeof part.text === 'string') {
            const id = stringValue(part.id, `reasoning-${active?.reasoning.size ?? 0}`)
            const previous = active?.reasoning.get(id) ?? ''
            active?.reasoning.set(id, part.text)
            const delta = part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text
            if (delta) emit({ kind: 'text', type: 'reasoning.delta', durability: 'live', durable: false, text: delta, data: { reasoning: true } })
          }
          else if (partType === 'tool') {
            const state = jsonObject(part.state); const status = stringValue(state.status ?? part.status); const name = stringValue(part.tool ?? part.name, 'tool')
            // 编辑元数据用**未截断**的原始入参算（完成态的 state 通常仍带 input）
            const edit = parseEditMeta(name, stringifyToolArgs(state.input ?? part.input))
            if (status === 'pending' || status === 'running') emit({ kind: 'tool', type: 'tool.started', text: name, data: { phase: 'started', toolId: stringValue(part.callID ?? part.id), args: state.input ?? part.input, ...(edit ? { edit } : {}) } })
            else if (status === 'completed' || status === 'error') emit({ kind: 'tool', type: status === 'error' ? 'tool.error' : 'tool.result', durability: 'durable', durable: true, text: name, data: { phase: 'result', toolId: stringValue(part.callID ?? part.id), ok: status !== 'error', output: state.output ?? state.error, ...(edit ? { edit } : {}) } })
          } else if (partType === 'step-finish' || partType === 'step_finish') {
            const stepId = stringValue(part.id)
            if (stepId && accountedSteps.has(stepId)) return
            if (stepId) accountedSteps.add(stepId)
            const usage = usageData(part); if (usage.total !== undefined && active) active.tokens = usage.total; emit({ kind: 'usage', type: 'step-finish', durability: 'durable', durable: true, data: usage.data })
            reportContextUsage(part)
          } else if (partType === 'subtask' || partType === 'agent') emit({ kind: 'status', type: 'agent.fork', durability: 'durable', durable: true, text: stringValue(part.agent ?? part.name), data: part })
          return
        }
        if (type === 'session.next.reasoning.delta') { emit({ kind: 'text', type: 'reasoning.delta', durability: 'live', durable: false, text: stringValue(payload.delta), data: payload }); return }
        if (type === 'session.next.text.delta') { const delta = stringValue(payload.delta); if (delta) { if (active) active.text.set('__stream', (active.text.get('__stream') ?? '') + delta); emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: delta, data: payload }) }; return }
        if (type === 'session.next.tool.input.delta' || type === 'session.next.compaction.delta') { emit({ kind: 'text', type: type.endsWith('compaction.delta') ? 'compaction.delta' : 'tool.input.delta', durability: 'live', durable: false, text: stringValue(payload.delta ?? payload.text), data: payload }); return }
        if (type === 'session.next.step.ended' || type === 'step-finish' || type === 'step_finish') { const stepId = stringValue(payload.partID ?? payload.partId ?? payload.stepId)
          if (stepId && accountedSteps.has(stepId)) return
          if (stepId) accountedSteps.add(stepId)
          const usage = usageData(payload); if (usage.total !== undefined && active) active.tokens = usage.total; emit({ kind: 'usage', type, durability: 'durable', durable: true, data: usage.data }); reportContextUsage(payload); return }
        if (type === 'session.error' || type === 'error' || type === 'session.next.step.failed') {
          const errorObject = jsonObject(payload.error); const errorData = jsonObject(errorObject.data)
          const message = stringValue(payload.message ?? errorObject.message ?? errorData.message ?? errorData.error ?? payload.error, 'OpenCode session error')
          emit({ kind: 'error', type: 'session.error', durability: 'durable', durable: true, text: message, data: payload }); finish(false, message); return
        }
        if (type.includes('compaction')) { const delta = stringValue(payload.delta ?? payload.text); if (type.endsWith('.delta')) emit({ kind: 'text', type: 'compaction.delta', durability: 'live', durable: false, text: delta, data: payload }); else emit({ kind: 'status', type, durability: 'durable', durable: true, text: stringValue(payload.reason ?? payload.message), data: payload }); return }
        if (type === 'session.created' && (payload.parentID || payload.parentId || jsonObject(payload.info).parentID)) { emit({ kind: 'status', type: 'session.fork', durability: 'durable', durable: true, text: stringValue(payload.id ?? payload.sessionID ?? jsonObject(payload.info).id), data: payload }); return }
        if (type === 'session.fork' || type === 'session.forked' || type === 'fork') { emit({ kind: 'status', type: 'session.fork', durability: 'durable', durable: true, text: stringValue(payload.childID ?? payload.sessionID), data: payload }); return }
        const status = stringValue(payload.status ?? jsonObject(payload.status).type)
        if (type === 'session.idle' || (type === 'session.status' && ['idle', 'completed', 'done'].includes(status))) {
          // OpenCode can briefly become idle between tool-call steps. Treat
          // an empty idle as provisional and wait for the assistant text (or
          // a subsequent idle) so a tool-only intermediate message is not a
          // false durable turn completion.
          // 工具/后台子任务仍在跑（running/pending）时的过渡 idle 同样不可提前收口，
          // 避免回合被静默截断——例外：工具启动之后 server 又流出了新的助手文本，
          // 说明回合在该工具之后仍在继续，此时的 idle 是权威终态（个别工具 part 缺完成
          // 事件的老版本 server 不能把回合拖到空闲超时）。
          const hasResponse = !!active && ([...active.text.values()].some((value) => !!value))
          const hasActiveTools = activeTools.size > 0 || anonymousTools > 0
          if (hasResponse && (!hasActiveTools || textAfterToolStart)) finish(true)
          return
        }
        if (type) emit({ kind: 'raw', type, rawKind: type, durability: LIVE_TYPES.has(type) ? 'live' : 'durable', durable: !LIVE_TYPES.has(type), data: payload })
      }
      const stream = (async () => {
        let failures = 0
        while (!abort.signal.aborted && !closed) {
          try { await client.stream(sessionId, cursor, directory, abort.signal, handleEvent); failures = 0; if (!abort.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1_000)) }
          catch (error) {
            if (abort.signal.aborted || closed) break
            failures++; if (failures >= 5 && active) finish(false, error instanceof Error ? error.message : String(error)); await new Promise((resolve) => setTimeout(resolve, Math.min(1000, failures * 100)))
          }
        }
      })()
      // A few OpenCode builds keep the global SSE connection alive but do not
      // publish message events. Polling is deliberately a read-side safety
      // net; discovered parts go through handleEvent, so replay/idempotency
      // and durable/live classification remain identical.
      const poll = (async () => {
        const delivered = new Map<string, string>()
        while (!abort.signal.aborted && !closed) {
          try {
            // Session ids are globally addressable. Prefer an unscoped read:
            // some versions pin sessions to the server project and block or
            // ignore a mismatching directory query on the message endpoint.
            let messages = await client.messages(sessionId, '')
            if (!messages.length && directory) messages = await client.messages(sessionId, directory)
            const turn = active
            if (turn) {
              let latestCompleted: string | undefined
              let latestCreated = -Infinity
              for (const item of messages) {
                const message = jsonObject(item)
                const info = jsonObject(message.info ?? message)
                if (stringValue(info.role) !== 'assistant') continue
                noteModel(stringValue(info.providerID ?? info.providerId), stringValue(info.modelID ?? info.modelId))
                const created = numberValue(info.time && jsonObject(info.time).created)
                if (created !== undefined && created + 1000 < turn.startedAt) continue
                const parts = Array.isArray(message.parts) ? message.parts : []
                const hasText = parts.some((part) => stringValue(jsonObject(part).type) === 'text' && !!stringValue(jsonObject(part).text))
                if (hasText && info.time && jsonObject(info.time).completed !== undefined && (created ?? 0) >= latestCreated) { latestCreated = created ?? 0; latestCompleted = stringValue(info.id) }
                for (const part of parts) {
                  const id = stringValue(jsonObject(part).id)
                  if (!id) continue
                  let signature = ''
                  try { signature = JSON.stringify(part) } catch { signature = String(jsonObject(part).type) }
                  if (delivered.get(id) === signature) continue
                  delivered.set(id, signature)
                  await handleEvent({ id: `poll:${id}`, type: 'message.part.updated', properties: { sessionID: sessionId, part } })
                }
              }
              if (latestCompleted) await handleEvent({ id: `poll:idle:${latestCompleted}`, type: 'session.idle', properties: { sessionID: sessionId } })
            }
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      })()
      const runTurn = async (content: string, stamp?: BackendTurnStamp, turnIdleTimeoutMs = idleTimeoutMs) => {
        if (closed) throw new Error('OpenCode session is closed')
        if (active && !active.ended) finish(false, 'OpenCode turn superseded')
        // 新回合先立新通道：旧通道连同身份作废，旧回合的迟到事件带不回新回合
        const generation = ++turnGeneration
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = undefined
        setTurn(stamp)
        turnIdleTimeout = turnIdleTimeoutMs
        activeTools.clear()
        anonymousTools = 0
        textAfterToolStart = false
        const result = new Promise<{ ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }>((resolve) => { active = { startedAt: Date.now(), text: new Map(), reasoning: new Map(), resolve, ended: false } })
        try { await client.prompt(sessionId, directory, content, model) }
        catch (error) {
          if (turnGeneration === generation) {
            if (idleTimer) clearTimeout(idleTimer)
            idleTimer = undefined
            active?.resolve({ ok: false, response: '', error: error instanceof Error ? error.message : String(error) })
            active = undefined
          }
          return result
        }
        if (turnGeneration === generation) armIdleTimer()
        try { return await result } finally {
          if (turnGeneration === generation) { if (idleTimer) clearTimeout(idleTimer); idleTimer = undefined }
        }
      }
      rawEvents.onLaunch?.({ stop: () => client.interrupt(sessionId, directory) })
      const first = await runTurn(prompt, turn)
      if (!first.ok) { abort.abort(); throw new Error(first.error || 'OpenCode server turn failed') }
      let deleted = false
      const disconnect = async () => {
        if (closed) return
        if (active) finish(false, 'OpenCode session disconnected')
        closed = true
        abort.abort()
        await Promise.race([Promise.allSettled([stream, poll]), new Promise((resolve) => setTimeout(resolve, 1000))])
      }
      const session: BackendSession = {
        sessionId,
        turnScoped: true,
        // 空闲态原生压缩：server 端 summarize（404 回退 compact）；回执标记一次压缩事件
        async compact() {
          await client.summarize(sessionId, directory, activeModel)
          return { ok: true, contextUsage: { compactEvent: true as const } }
        },
        async send(content, stamp, opts) { const result = await runTurn(content, stamp, opts?.idleTimeoutMs); if (!result.ok) throw new Error(result.error || 'OpenCode server turn failed') },
        async stop() { try { await client.interrupt(sessionId, directory) } finally { finish(false, 'OpenCode session interrupted') } },
        detach: disconnect,
        async close() { await disconnect(); if (!deleted) { await client.close(sessionId, directory); deleted = true } }
      }
      return session
    }
  }
}

import type { PermissionRequest } from '../../shared/contracts'
import { permissionRequest } from './opencode-permission'
import type { PermissionDecision } from '../../shared/permission-protocol'
import type { TaskEvent } from '../../shared/types'
import type { AgentBackend, BackendSession, BackendSessionEvents, BackendTurnStamp, TurnMonitorController } from './types'
import { bindTurn } from './types'
import { bindPermissionConnection, selectPublishedOption } from './permission-connection'
import { openTurnSettleMonitor } from '../execution/turn-settle-monitor'
import { jsonObject, resolveBackendCwd } from './cli-common'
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
  // OpenCode 1.19.6 的 `/provider` 返回 `{ all: [...], default, connected }`，无 providers 字段：
  // 依次识别 providers / data.providers / all / data.all，最后才按原始容器/数组兜底
  const root = jsonObject(payload),
    source = root.providers ?? jsonObject(root.data).providers ?? root.all ?? jsonObject(root.data).all ?? payload
  const addProvider = (providerId: string, rawModels: unknown) => {
    const pid = providerId.trim().toLowerCase()
    for (const [modelId, rawModel] of Object.entries(jsonObject(rawModels))) {
      const model = jsonObject(rawModel), rawLimit = model.limit, lim = jsonObject(rawLimit)
      const context = numberValue(rawLimit) ?? numberValue(lim.context) ?? numberValue(lim.contextWindow) ?? numberValue(lim.maxTokens) ?? numberValue(model.context) ?? numberValue(model.contextWindow)
      if (context === undefined || !Number.isFinite(context) || context <= 0) continue
      const maxTokens = Math.round(context), mid = modelId.trim().toLowerCase()
      if (!mid) continue
      if (pid) limits.set(`${pid}/${mid}`, maxTokens)
      limits.set(mid, maxTokens)
    }
  }
  if (Array.isArray(source)) {
    for (const entry of source) {
      const p = jsonObject(entry)
      addProvider(stringValue(p.id ?? p.providerID ?? p.providerId ?? p.name), p.models)
    }
    return
  }
  for (const [providerId, entry] of Object.entries(jsonObject(source))) {
    const p = jsonObject(entry)
    addProvider(providerId, p.models ?? p)
  }
}

function splitOpencodeModel(raw?: string): { providerID: string; modelID: string } | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash >= trimmed.length - 1) return undefined
  const providerID = trimmed.slice(0, slash).trim()
  const modelID = trimmed.slice(slash + 1).trim()
  return providerID && modelID ? { providerID, modelID } : undefined
}
function extractSessionId(value: RecordValue): string {
  const data = jsonObject(value.data), session = jsonObject(value.session), result = jsonObject(value.result)
  return stringValue(value.id ?? value.sessionID ?? value.sessionId ?? data.id ?? data.sessionID ?? data.sessionId ?? session.id ?? session.sessionID ?? session.sessionId ?? result.id ?? result.sessionID ?? result.sessionId)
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
function eventSession(value: RecordValue, payload: RecordValue): string {
  const part = jsonObject(payload.part ?? value.part), info = jsonObject(payload.info ?? value.info)
  return stringValue(value.sessionID ?? value.sessionId ?? payload.sessionID ?? payload.sessionId ?? part.sessionID ?? part.sessionId ?? info.sessionID ?? info.sessionId)
}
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
  private async request(path: string, init: RequestInit = {}, timeoutMs = this.requestTimeoutMs): Promise<Response> {
    const headers = new Headers(init.headers)
    if (!headers.has('accept')) headers.set('accept', 'application/json')
    if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json')
    if (this.directory) headers.set('x-opencode-directory', encodeURIComponent(this.directory))
    // Health/command calls must not leave a TaskRunner blocked forever while
    // a sidecar is half-started. SSE is intentionally excluded because its
    // response remains open until the caller aborts it.
    if (headers.get('accept') === 'text/event-stream') {
      return this.fetchFn(new URL(path, this.baseUrl), { ...init, headers })
    }
    const controller = new AbortController()
    const parentSignal = init.signal
    const onParentAbort = () => controller.abort(parentSignal?.reason)
    if (parentSignal) {
      if (parentSignal.aborted) controller.abort(parentSignal.reason)
      else parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const request = this.fetchFn(new URL(path, this.baseUrl), { ...init, headers, signal: controller.signal })
    request.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<Response>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new OpencodeServerUnavailableError(`OpenCode request timed out: ${path}`)) }, timeoutMs)
    })
    try { return await Promise.race([request, timeout]) } finally {
      if (timer) clearTimeout(timer)
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort)
    }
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
  private async json(path: string, method: string, body?: unknown, timeoutMs = this.requestTimeoutMs): Promise<unknown> {
    let response: Response
    try { response = await this.request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, timeoutMs) }
    catch (error) { throw new OpencodeServerUnavailableError(error instanceof Error ? error.message : String(error)) }
    const value = await responseJson(response, timeoutMs)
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
    const id = extractSessionId(value)
    if (!id) throw new Error('OpenCode server returned no session id')
    return id
  }
  async forkSession(sourceSessionId: string, directory = this.directory || process.cwd()): Promise<string> {
    const value = jsonObject(await this.json(this.query(`/session/${encodeURIComponent(sourceSessionId)}/fork`, directory), 'POST', {}))
    const id = extractSessionId(value)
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
        if (this.directory) headers.set('x-opencode-directory', encodeURIComponent(this.directory))
        return await this.fetchFn(new URL(this.query(path, directory), this.baseUrl), { headers, signal: controller.signal })
      } catch { return null } finally { clearTimeout(timer) }
    }
    try {
      let response = await fetchLimits('/config/providers')
      if (!response || response.status === 404) response = await fetchLimits('/provider')
      if (response?.ok) collectProviderContextLimits(await responseJson(response, PROVIDER_LIMITS_TIMEOUT_MS), limits)
    } catch { /* 静默失败：窗口上限交给推断/目录兜底，不阻断回合 */ }
    if (limits.size > 0) providerLimitsCache.set(cacheKey, { expiresAt: Date.now() + PROVIDER_LIMITS_TTL_MS, limits: new Map(limits) })
    return limits
  }
  /** 触发一次服务端原生上下文压缩：优先 `POST /session/{id}/summarize`，404 回退 `/compact`。
   *  OpenCode 1.19.6 要求顶层 `{ providerID, modelID }`；缺省时从最近消息反查，默认超时 120s。 */
  async summarize(sessionId: string, directory = this.directory || process.cwd(), model?: string, timeoutMs = Math.max(this.requestTimeoutMs, 120_000)): Promise<void> {
    let resolved = splitOpencodeModel(model)
    if (!resolved) {
      let msgs: unknown[] = []
      try { msgs = await this.messages(sessionId, '') } catch (err) { if (!directory || err instanceof OpencodeServerUnavailableError) throw err }
      if (!msgs.length && directory) msgs = await this.messages(sessionId, directory)
      for (let i = msgs.length - 1; i >= 0 && !resolved; i--) {
        const info = jsonObject(jsonObject(msgs[i]).info ?? msgs[i])
        const infoModel = jsonObject(info.model)
        const pid = stringValue(info.providerID ?? info.providerId ?? infoModel.providerID ?? infoModel.providerId).trim()
        const mid = stringValue(info.modelID ?? info.modelId ?? infoModel.modelID ?? infoModel.modelId).trim()
        resolved = pid && mid ? { providerID: pid, modelID: mid } : (typeof info.model === 'string' ? splitOpencodeModel(info.model) : undefined)
      }
    }
    if (!resolved) throw new Error('OpenCode 上下文压缩需要明确模型（providerID/modelID），当前会话尚无模型记录')
    const base = `/session/${encodeURIComponent(sessionId)}`
    try {
      await this.json(this.query(`${base}/summarize`, directory), 'POST', resolved, timeoutMs)
    } catch (error) {
      if (!String(error).includes('HTTP 404')) throw error
      await this.json(this.query(`${base}/compact`, directory), 'POST', resolved, timeoutMs)
    }
  }
  async permissionReply(requestId: string | number, decision: 'allow' | 'deny', directory = this.directory || process.cwd(), replyOverride?: 'once' | 'always' | 'reject', reason?: string): Promise<void> {
    const id = encodeURIComponent(String(requestId))
    const reply = decision === 'deny' ? 'reject' : replyOverride ?? 'once'
    try {
      await this.json(this.query(`/permission/${id}/reply`, directory), 'POST', { reply, message: decision === 'allow' ? 'Allowed by AgentDeck' : reason ?? 'Denied by AgentDeck' })
    } catch (error) {
      if (reply === 'always' || !String(error).includes('HTTP 404')) throw error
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

interface OpencodeRemoteSessionGuard {
  readonly baseUrlKey: string
  readonly sessionId: string
  readonly inFlightAborts: Set<Promise<void>>
  abortPoisonError?: string
  readonly priorAssistantMessageIds: Set<string>
  readonly priorPartIds: Set<string>
  readonly priorPartSignatures: Map<string, string>
  lastTurnEndedAt?: number
}

const MAX_REMOTE_SESSION_GUARDS = 256
/** 跨适配器实例共享的远端会话安全态（按规范化服务端地址 + sessionId 隔离）：
 *  保留在途 /abort 集合、未确认中止毒化标志与历史已结助手消息 ID，防止 detach → resumeSessionId 绕过防护或误吃旧回合历史回复 */
const remoteSessionGuards = new Map<string, OpencodeRemoteSessionGuard>()

function normalizeServerBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  try { const p = new URL(trimmed); return `${p.protocol}//${p.host}${p.pathname.replace(/\/+$/, '')}` } catch { return trimmed }
}

function remoteSessionGuardKey(baseUrl: string, sessionId: string): string { return `${normalizeServerBaseUrl(baseUrl)}::${sessionId}` }

function getOrCreateRemoteSessionGuard(baseUrl: string, sessionId: string): { key: string; guard: OpencodeRemoteSessionGuard } {
  const baseUrlKey = normalizeServerBaseUrl(baseUrl)
  const key = `${baseUrlKey}::${sessionId}`
  let guard = remoteSessionGuards.get(key)
  if (!guard) {
    guard = { baseUrlKey, sessionId, inFlightAborts: new Set(), priorAssistantMessageIds: new Set(), priorPartIds: new Set(), priorPartSignatures: new Map() }
    remoteSessionGuards.set(key, guard)
    if (remoteSessionGuards.size > MAX_REMOTE_SESSION_GUARDS) {
      let evictKey: string | undefined
      for (const [k, c] of remoteSessionGuards) {
        if (k !== key && c.inFlightAborts.size === 0 && !c.abortPoisonError) { evictKey = k; break }
      }
      if (!evictKey) for (const k of remoteSessionGuards.keys()) if (k !== key) { evictKey = k; break }
      if (evictKey) remoteSessionGuards.delete(evictKey)
    }
  }
  return { key, guard }
}

function clearRemoteSessionGuard(key: string, guard: OpencodeRemoteSessionGuard): void {
  if (remoteSessionGuards.get(key) === guard && guard.inFlightAborts.size === 0) remoteSessionGuards.delete(key)
}

/** 跨实例查询某远端 sessionId 是否存在未确认或仍在途的 /abort（供 opencode.ts CLI 回退门禁拦截绕过） */
export function findUnconfirmedOpencodeAbort(sessionId: string | undefined, baseUrl?: string): string | undefined {
  const trimmed = sessionId?.trim()
  if (!trimmed) return undefined
  const check = (g?: OpencodeRemoteSessionGuard) => g?.abortPoisonError ?? (g && g.inFlightAborts.size > 0 ? 'OpenCode session abort still in flight; session cannot be safely reused' : undefined)
  if (baseUrl) return check(remoteSessionGuards.get(remoteSessionGuardKey(baseUrl, trimmed)))
  for (const g of remoteSessionGuards.values()) if (g.sessionId === trimmed) { const err = check(g); if (err) return err }
  return undefined
}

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
      const directory = resolveBackendCwd(workdir?.trim() || options.directory)
      const client = new OpencodeServerClient({ ...options, directory, requestTimeoutMs: options.requestTimeoutMs ?? 5_000 })
      if (!options.skipVersionProbe) {
        const result = await client.version()
        if (!result.ok) throw new OpencodeServerUnavailableError(result.error)
      }
      const isResumedSession = !!resumeSessionId || !!forkFromSessionId
      const sessionId = resumeSessionId || (forkFromSessionId ? await client.forkSession(forkFromSessionId, directory) : await client.createSession(directory, model))
      const { key: guardKey, guard } = getOrCreateRemoteSessionGuard(options.baseUrl, sessionId)
      // 连接级许可身份：本次本地会话上下文稳定不复用的 connectionId + 单回包闸门。
      // connectionSignal 只在真实断开/关闭时 abort——可重连的临时 SSE 断开在 stream 循环里
      // 自愈重连，不算最终退出。
      const permission = bindPermissionConnection({ opencodeServerSession: sessionId })
      // 跨实例恢复门禁：若原实例在同一远端会话上发生未确认 /abort（超时/失败/拒认），重建新适配器不得绕过毒化继续发 prompt
      if (guard.abortPoisonError) {
        throw new Error(guard.abortPoisonError)
      }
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
      let turnEvents: BackendSessionEvents | undefined = turn ? bindTurn(rawEvents, turn) : rawEvents
      const setTurn = (stamp?: BackendTurnStamp) => { turnEvents = stamp ? bindTurn(rawEvents, stamp) : rawEvents }
      turnEvents.onSessionId?.(sessionId)
      const abort = new AbortController()
      let closed = false
      let turnMonitor: TurnMonitorController | undefined
      let turnIdleTimeout: number | undefined
      let turnGeneration = 0
      let stoppedGeneration = 0
      /** 全部在途会话级 /abort 集合（跨实例共享，涵盖 session.stop / 本地超时 / onLaunch.stop），新回合 prompt 必须全部排空后再开放事件通道与发送 */
      const inFlightAborts = guard.inFlightAborts
      const requestAbort = (): Promise<void> => {
        const raw = client.interrupt(sessionId, directory)
        const tracked = raw.then(
          () => {},
          (error) => {
            const detail = error instanceof Error ? error.message : String(error)
            if (!guard.abortPoisonError) {
              guard.abortPoisonError = `OpenCode session abort unconfirmed (${detail}); session cannot be safely reused`
            }
          }
        ).finally(() => {
          inFlightAborts.delete(tracked)
        })
        inFlightAborts.add(tracked)
        return raw
      }
      const waitForPendingAborts = async (): Promise<void> => {
        while (inFlightAborts.size > 0) {
          await Promise.allSettled([...inFlightAborts])
        }
      }
      const activeTools = new Set<string>()
      let anonymousTools = 0
      /** 最近一次工具启动之后是否又流出了新的助手文本：有 → server 在工具之后继续了回合，
       *  后续 idle 即权威终态（即使个别工具 part 永缺完成事件）；无 → idle 更可能是工具启动间隙的过渡态 */
      let textAfterToolStart = false
      const currentIdleBudgetMs = () => {
        const base = turnIdleTimeout ?? 10 * 60 * 1000
        // The runner also enforces its own (usually shorter) tool budget.
        return activeTools.size || anonymousTools
          ? (base < 60_000 ? base * 3 : Math.max(base * 3, 30 * 60 * 1000))
          : base
      }
      const finishTurnMonitor = (outcome: 'settled' | 'released', reason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed') => {
        const mon = turnMonitor
        turnMonitor = undefined
        mon?.finish(outcome, reason)
      }
      const startTurnIdleMonitor = (generation: number) => {
        finishTurnMonitor('released', 'superseded')
        if (!active || turnGeneration !== generation) return
        const req = {
          scope: 'opencode-server',
          idleMs: currentIdleBudgetMs,
          onTimeout: () => {
            if (turnGeneration !== generation || !active) return
            finish(false, 'OpenCode session prompt timed out')
            void requestAbort().catch(() => {})
          },
          onReleased: (reason: 'disposed' | 'shutdown' | 'caller-inactive') => {
            if (reason === 'shutdown' || turnGeneration !== generation || !active) return
            finish(false, 'OpenCode session monitor released')
          }
        }
        const opened = turnEvents?.onTurnMonitorStart?.(req)
          ?? openTurnSettleMonitor(req, { hostInstanceId: 'opencode-server-local' })
        if (turnGeneration === generation && active && !active.ended) {
          turnMonitor = opened
        } else {
          opened.finish('released', 'disposed')
        }
      }
      let cursor = 0
      type PendingOverflow = { message: string; payload: RecordValue; timer: ReturnType<typeof setTimeout> }
      type ActiveTurn = { startedAt: number; text: Map<string, string>; reasoning: Map<string, string>; messageIds: Set<string>; partIds: Set<string>; promptSent: boolean; tokens?: number; resolve: (r: { ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }) => void; ended: boolean; errorMessageIds?: Set<string>; pendingOverflow?: PendingOverflow }
      let active: ActiveTurn | undefined
      /** 跨实例共享的历史已结回合消息/分片 ID 集合：防止跨回合或 detach→resume 后轮询或 SSE 重放把旧消息冒充新回合回复 */
      const priorAssistantMessageIds = guard.priorAssistantMessageIds
      const priorPartIds = guard.priorPartIds
      const seen = new Set<string>()
      const accountedSteps = new Set<string>()
      const compactionParts = new Set<string>()
      const clearPendingOverflow = (turn: ActiveTurn | undefined) => {
        if (!turn?.pendingOverflow) return
        clearTimeout(turn.pendingOverflow.timer)
        turn.pendingOverflow = undefined
      }
      const cancelPendingOverflow = () => {
        if (!active || active.ended || !active.pendingOverflow) return
        clearPendingOverflow(active)
        emit({ kind: 'status', type: 'session.overflow.recovering', durability: 'live', durable: false, text: '✦ OpenCode 上下文溢出，正在自动压缩恢复…' })
      }
      const emit = (event: Omit<TaskEvent, 'seq' | 'ts'>) => {
        if (event.kind === 'tool' && event.data && typeof event.data === 'object') {
          const data = event.data as Record<string, unknown>
          const id = typeof data.toolId === 'string' && data.toolId ? data.toolId : undefined
          if (data.phase === 'started') { if (id) activeTools.add(id); else anonymousTools++; textAfterToolStart = false }
          else if (data.phase === 'result' || data.phase === 'completed' || data.phase === 'failed') {
            if (id) activeTools.delete(id); else anonymousTools = Math.max(0, anonymousTools - 1)
          }
          turnMonitor?.noteActivity('tool-phase', `${id ?? ''}:${String(data.phase)}`)
        } else if (event.kind === 'text') {
          textAfterToolStart = true
        }
        turnEvents?.onEvent({ ...event, ts: Date.now() })
      }
      const finish = (ok: boolean, error?: string, responseOverride?: string) => {
        const turn = active
        if (!turn || turn.ended) return
        clearPendingOverflow(turn)
        turn.ended = true; active = undefined
        for (const mid of turn.messageIds) priorAssistantMessageIds.add(mid)
        for (const pid of turn.partIds) priorPartIds.add(pid)
        guard.lastTurnEndedAt = Date.now()
        finishTurnMonitor(ok ? 'settled' : 'released', 'disposed')
        const explicit = [...turn.text.entries()].filter(([id, value]) => id !== '__stream' && value).map(([, value]) => value)
        const allText = explicit.join('\n').trim()
        const response = responseOverride ?? (explicit.length ? explicit[explicit.length - 1].trim() : (turn.text.get('__stream') ?? '').trim())
        if (response) emit({ kind: 'final', type: 'text.ended', durability: 'durable', durable: true, text: response })
        const durationMs = Date.now() - turn.startedAt
        // 收口用本回合自己的通道：终态带着本回合身份发出，随后到达的旧回合事件不会被记到新回合
        turnEvents?.onTurnEnd({ ok, response, error, tokenCount: turn.tokens, durationMs, delegationText: allText && allText !== response ? allText : undefined })
        turn.resolve({ ok, response, error, tokenCount: turn.tokens, durationMs })
      }
      const failPendingOverflow = (turn: ActiveTurn) => {
        const pending = turn.pendingOverflow
        if (!pending) return
        clearPendingOverflow(turn)
        if (closed || active !== turn || turn.ended) return
        emit({ kind: 'error', type: 'session.error', durability: 'durable', durable: true, text: pending.message, data: pending.payload })
        finish(false, pending.message)
      }
      const overflowGraceMs = () => {
        const raw = process.env.AGENTDECK_OPENCODE_OVERFLOW_GRACE_MS?.trim()
        const parsed = raw ? Number(raw) : NaN
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2500
      }
      const handleEvent = async (value: unknown) => {
        const raw = jsonObject(value); const type = eventType(raw); const payload = payloadOf(raw); const sid = eventSession(raw, payload)
        const seq = eventSequence(raw, payload)
        cursor = Math.max(cursor, seq ?? cursor + 1)
        // I03/I05 归属白名单：全局 SSE 流必须携带与当前 sessionId 严格匹配的归属字段才可推进空转预算或进入事件管道；
        // 无 sessionID 帧（如 server.heartbeat / server.connected / global.*）与显式心跳帧绝不续命也不回落为 raw 事件
        if (!sid) {
          if (/heartbeat|ping/i.test(type)) {
            if (active) turnMonitor?.noteHeartbeat(type)
            turnEvents?.onHeartbeat?.()
          }
          return
        }
        if (sid !== sessionId) return
        const id = stringValue(raw.id ?? payload.eventId)
        if (id) { if (seen.has(id)) return; seen.add(id); if (seen.size > 5000) seen.delete(seen.values().next().value as string) }
        if (type === 'server.connected') return
        if (/heartbeat|ping/i.test(type)) {
          if (active) turnMonitor?.noteHeartbeat(type)
          turnEvents?.onHeartbeat?.()
          return
        }
        // 在途旧 /abort 排空隔离窗期间 turnEvents === undefined：丢弃全部旧回合迟到事件（error / text / tool / idle），绝不提前结算或污染新回合
        if (!turnEvents) return
        // 统一历史消息/分片归属过滤（前移至公共 handleEvent 入口，覆盖 message.updated / message.part.updated / message.part / message.part.delta 等）：
        // 在活动续命（noteActivity / onTurnActivity）、文本累积及工具状态变更之前直接拒绝已知历史消息与旧 part 的 SSE 重放
        const isMessageOrPartEvent =
          type === 'message.updated' ||
          type === 'message.part.updated' ||
          type === 'message.part' ||
          type === 'message.part.delta' ||
          type === 'session.next.text.delta' ||
          type === 'session.next.reasoning.delta' ||
          type === 'session.next.tool.input.delta' ||
          type === 'session.next.step.ended' ||
          type === 'step-finish' ||
          type === 'step_finish'
        if (isMessageOrPartEvent) {
          const infoObj = type === 'message.updated' ? jsonObject(payload.info ?? raw.info) : undefined
          const partObj = jsonObject(payload.part ?? raw.part)
          const eventMsgId = stringValue(
            infoObj?.id ??
            partObj.messageID ??
            partObj.messageId ??
            payload.messageID ??
            payload.messageId ??
            raw.messageID ??
            raw.messageId
          )
          const eventPartId = stringValue(
            partObj.id ??
            payload.partID ??
            payload.partId ??
            raw.partID ??
            raw.partId
          )
          if (eventMsgId && priorAssistantMessageIds.has(eventMsgId)) return
          if (eventPartId && (priorPartIds.has(eventPartId) || guard.priorPartSignatures.has(eventPartId))) return
          if (type === 'message.updated' && Array.isArray(payload.parts) && payload.parts.length > 0) {
            const allPartsHistorical = payload.parts.every((item) => {
              const p = jsonObject(item)
              const pMid = stringValue(p.messageID ?? p.messageId)
              const pId = stringValue(p.id)
              return (!!pMid && priorAssistantMessageIds.has(pMid)) || (!!pId && (priorPartIds.has(pId) || guard.priorPartSignatures.has(pId)))
            })
            if (allPartsHistorical) return
          }
        }
        // 非增量压缩事件（如 session.compacted / compaction）：显式标记一次上下文压缩并取消待决 overflow
        if (/(?:compaction|compacted)/i.test(type) && !type.endsWith('delta')) {
          cancelPendingOverflow()
          turnEvents?.onContextUsage?.({ compactEvent: true })
        }
        if (active) turnMonitor?.noteActivity('attributed-message', type)
        turnEvents?.onTurnActivity?.(type)
        if (type === 'permission.replied') {
          const id = payload.requestID ?? payload.requestId ?? payload.id
          if (typeof id === 'string' || typeof id === 'number') permission.revoke(id)
          return
        }
        if (type === 'permission.asked' || type === 'permission.ask') {
          const owner = active
          const request = permissionRequest(payload)
          if (!owner || !request) return
          // 同号权限请求登记回包槽：至多回包一次，闭连/被替换后迟到的决策静默丢弃
          const slot = permission.acquire(request.requestId)
          const bound: PermissionRequest = { ...request, connectionId: permission.connectionId, connectionSignal: slot.requestSignal }
          // Keep the SSE reader available for revocation, replacement, or session termination.
          const respond = (choice: PermissionDecision) => {
            if (closed || owner !== active || owner.ended) return
            const selected = selectPublishedOption(bound.options, choice)
            const reply = choice.decision === 'allow' && (mode === 'yolo' || selected) ? 'once'
              : choice.decision === 'always' && selected ? 'always' : 'reject'
            slot.reply(() => {
              const reason = choice.decision === 'deny' ? choice.reason : undefined
              void client.permissionReply(request.requestId, reply === 'reject' ? 'deny' : 'allow', directory, reply, reason)
                .catch((error: unknown) => {
                  if (owner === active) emit({ kind: 'error', type: 'permission.error', durability: 'durable', durable: true, text: error instanceof Error ? error.message : String(error) })
                })
            })
          }
          if (mode === 'yolo') respond({ decision: 'allow' })
          else if (turnEvents.onPermission) void turnEvents.onPermission(bound).then(respond, () => respond({ decision: 'deny' }))
          else respond({ decision: 'deny' })
          return
        }
        if (type === 'message.part.delta') {
          const deltaMid = stringValue(payload.messageID ?? payload.messageId ?? raw.messageID ?? raw.messageId)
          const deltaPid = stringValue(payload.partID ?? payload.partId ?? raw.partID ?? raw.partId)
          if (deltaMid) active?.messageIds.add(deltaMid)
          if (deltaPid) active?.partIds.add(deltaPid)
          const field = stringValue(payload.field).toLowerCase(); const delta = stringValue(payload.delta); if (!delta) return
          const mapped = field.includes('reason') ? 'reasoning.delta' : field.includes('compaction') ? 'compaction.delta' : field.includes('input') || field.includes('tool') ? 'tool.input.delta' : 'text.delta'
          if ((mapped === 'text.delta' || mapped === 'reasoning.delta' || mapped === 'compaction.delta') && (!deltaMid || !active?.errorMessageIds?.has(deltaMid))) cancelPendingOverflow()
          if (mapped === 'text.delta' && active) active.text.set('__stream', (active.text.get('__stream') ?? '') + delta)
          emit({ kind: 'text', type: mapped, durability: 'live', durable: false, text: delta, data: payload }); return
        }
        if (type === 'message.updated') {
          // assistant info 直报 providerID/modelID：更新活跃模型（供窗口上限命中与上报标注）
          const info = jsonObject(payload.info ?? raw.info)
          noteModel(stringValue(info.providerID ?? info.providerId), stringValue(info.modelID ?? info.modelId))
          const mid = stringValue(info.id); const role = stringValue(info.role)
          if (mid && role !== 'user') active?.messageIds.add(mid)
          const hasErr = typeof info.error === 'string' ? !!info.error.trim() : Object.keys(jsonObject(info.error)).length > 0
          if (hasErr && mid && active) (active.errorMessageIds ??= new Set()).add(mid)
          else if (role === 'assistant' && !hasErr && (!mid || !active?.errorMessageIds?.has(mid))) cancelPendingOverflow()
        }
        if (type === 'message.updated' && Array.isArray(payload.parts)) {
          for (const part of payload.parts) await handleEvent({ id: `part:${stringValue(jsonObject(part).id)}`, type: 'message.part.updated', properties: { sessionID: sessionId, part } })
          return
        }
        const part = jsonObject(payload.part ?? raw.part); const partType = stringValue(part.type)
        if (type === 'message.part.updated' || type === 'message.part' || (type === 'message.part.delta' && Object.keys(part).length)) {
          const partMid = stringValue(part.messageID ?? part.messageId ?? payload.messageID ?? payload.messageId)
          const partId = stringValue(part.id ?? payload.partID ?? payload.partId)
          if (partMid) active?.messageIds.add(partMid)
          if (partId) active?.partIds.add(partId)
          if (partType === 'text' && typeof part.text === 'string') {
            const id = stringValue(part.id, `text-${active?.text.size ?? 0}`); const previous = active?.text.get(id) ?? ''; active?.text.set(id, part.text)
            if (part.text && part.text !== previous && (!partMid || !active?.errorMessageIds?.has(partMid))) cancelPendingOverflow()
            if (part.text.length > previous.length && part.text.startsWith(previous)) emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: part.text.slice(previous.length) })
            else if (part.text !== previous) emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: part.text })
          } else if (partType === 'reasoning' && typeof part.text === 'string') {
            const id = stringValue(part.id, `reasoning-${active?.reasoning.size ?? 0}`)
            const previous = active?.reasoning.get(id) ?? ''
            active?.reasoning.set(id, part.text)
            const delta = part.text.startsWith(previous) ? part.text.slice(previous.length) : part.text
            if (delta) { if (!partMid || !active?.errorMessageIds?.has(partMid)) cancelPendingOverflow(); emit({ kind: 'text', type: 'reasoning.delta', durability: 'live', durable: false, text: delta, data: { reasoning: true } }) }
          } else if (partType === 'compaction') {
            cancelPendingOverflow()
            if (!partId || !compactionParts.has(partId)) {
              if (partId) compactionParts.add(partId)
              const label = part.overflow ? '✦ OpenCode 上下文溢出，正在自动压缩…' : part.auto === false ? '✦ OpenCode 正在手动压缩会话上下文…' : '✦ OpenCode 正在自动压缩会话上下文…'
              emit({ kind: 'status', type: 'compaction.started', durability: 'durable', durable: true, text: label, data: part })
            }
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
        if (type === 'session.next.reasoning.delta') { const delta = stringValue(payload.delta); if (delta) cancelPendingOverflow(); emit({ kind: 'text', type: 'reasoning.delta', durability: 'live', durable: false, text: delta, data: payload }); return }
        if (type === 'session.next.text.delta') { const delta = stringValue(payload.delta); if (delta) { cancelPendingOverflow(); if (active) active.text.set('__stream', (active.text.get('__stream') ?? '') + delta); emit({ kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: delta, data: payload }) }; return }
        if (type === 'session.next.tool.input.delta' || type === 'session.next.compaction.delta') { const delta = stringValue(payload.delta ?? payload.text); if (delta && type.endsWith('compaction.delta')) cancelPendingOverflow(); emit({ kind: 'text', type: type.endsWith('compaction.delta') ? 'compaction.delta' : 'tool.input.delta', durability: 'live', durable: false, text: delta, data: payload }); return }
        if (type === 'session.next.step.ended' || type === 'step-finish' || type === 'step_finish') { const stepId = stringValue(payload.partID ?? payload.partId ?? payload.stepId)
          if (stepId && accountedSteps.has(stepId)) return
          if (stepId) accountedSteps.add(stepId)
          const usage = usageData(payload); if (usage.total !== undefined && active) active.tokens = usage.total; emit({ kind: 'usage', type, durability: 'durable', durable: true, data: usage.data }); reportContextUsage(payload); return }
        if (type === 'session.error' || type === 'error' || type === 'session.next.step.failed') {
          const errorObject = jsonObject(payload.error); const errorData = jsonObject(errorObject.data)
          const message = stringValue(payload.message ?? errorObject.message ?? errorData.message ?? errorData.error ?? payload.error, 'OpenCode session error')
          const errMid = stringValue(payload.messageID ?? payload.messageId ?? errorObject.messageID ?? errorObject.messageId)
          if (errMid && active) (active.errorMessageIds ??= new Set()).add(errMid)
          if (stringValue(errorObject.name ?? payload.name ?? errorData.name) === 'ContextOverflowError' && active && !active.ended) {
            const owner = active; clearPendingOverflow(owner)
            emit({ kind: 'status', type: 'session.overflow', durability: 'live', durable: false, text: '✦ OpenCode 上下文溢出，等待自动压缩恢复…', data: payload })
            owner.pendingOverflow = { message, payload, timer: setTimeout(() => failPendingOverflow(owner), overflowGraceMs()) }
            return
          }
          emit({ kind: 'error', type: 'session.error', durability: 'durable', durable: true, text: message, data: payload }); finish(false, message); return
        }
        if (type.includes('compaction')) { const delta = stringValue(payload.delta ?? payload.text); if (type.endsWith('.delta')) { if (delta) cancelPendingOverflow(); emit({ kind: 'text', type: 'compaction.delta', durability: 'live', durable: false, text: delta, data: payload }) } else { cancelPendingOverflow(); emit({ kind: 'status', type, durability: 'durable', durable: true, text: stringValue(payload.reason ?? payload.message), data: payload }) } return }
        if (type === 'session.created' && (payload.parentID || payload.parentId || jsonObject(payload.info).parentID)) { emit({ kind: 'status', type: 'session.fork', durability: 'durable', durable: true, text: stringValue(payload.id ?? payload.sessionID ?? jsonObject(payload.info).id), data: payload }); return }
        if (type === 'session.fork' || type === 'session.forked' || type === 'fork') { emit({ kind: 'status', type: 'session.fork', durability: 'durable', durable: true, text: stringValue(payload.childID ?? payload.sessionID), data: payload }); return }
        const status = stringValue(payload.status ?? jsonObject(payload.status).type)
        if (type === 'session.idle' || (type === 'session.status' && ['idle', 'completed', 'done'].includes(status))) {
          if (active?.pendingOverflow) { failPendingOverflow(active); return }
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
        const delivered = new Map<string, string>(guard.priorPartSignatures)
        while (!abort.signal.aborted && !closed) {
          try {
            // 发起轮询前捕获当前回合实例与代次：无活跃回合、尚未发 prompt 或处于 /abort 排空隔离窗期间绝不发起用于结算的轮询；
            // 每次异步返回、逐条投递及合成 idle 前均复检归属，杜绝跨窗轮询把旧回合回复判成新回合成功
            const pollTurn = active
            const pollGen = turnGeneration
            const stillSameTurn = () =>
              !abort.signal.aborted &&
              !closed &&
              turnGeneration === pollGen &&
              !!pollTurn &&
              active === pollTurn &&
              !pollTurn.ended &&
              pollTurn.promptSent &&
              !!turnEvents &&
              inFlightAborts.size === 0
            if (!stillSameTurn()) {
              await new Promise((resolve) => setTimeout(resolve, 250))
              continue
            }
            // Session ids are globally addressable. Prefer an unscoped read:
            // some versions pin sessions to the server project and block or
            // ignore a mismatching directory query on the message endpoint.
            let messages = await client.messages(sessionId, '')
            if (!stillSameTurn()) { await new Promise((resolve) => setTimeout(resolve, 250)); continue }
            if (!messages.length && directory) {
              messages = await client.messages(sessionId, directory)
              if (!stillSameTurn()) { await new Promise((resolve) => setTimeout(resolve, 250)); continue }
            }
            const hasPriorHistory = isResumedSession || pollGen > 1 || priorAssistantMessageIds.size > 0 || guard.lastTurnEndedAt !== undefined
            let latestCompleted: string | undefined
            let latestCreated = -Infinity
            for (const item of messages) {
              if (!stillSameTurn()) break
              const message = jsonObject(item)
              const info = jsonObject(message.info ?? message)
              if (stringValue(info.role) !== 'assistant') continue
              const msgId = stringValue(info.id)
              if (msgId && priorAssistantMessageIds.has(msgId)) continue
              const timeObj = info.time ? jsonObject(info.time) : undefined
              const created = numberValue(timeObj?.created)
              const completed = numberValue(timeObj?.completed)
              // 历史消息归属收紧：区分「全新会话首轮」与「续聊/恢复已有会话」——
              // 恢复会话（resumeSessionId/fork）或续聊（pollGen > 1）均严禁享受 1000ms 向后容差，
              // 且结合恢复前服务端消息 ID 快照（priorAssistantMessageIds）防止服务端时钟略快时误吞旧回复
              const staleByTime =
                (completed !== undefined && (completed < pollTurn!.startedAt || (hasPriorHistory && guard.lastTurnEndedAt !== undefined && completed <= guard.lastTurnEndedAt))) ||
                (hasPriorHistory
                  ? ((created !== undefined && created < pollTurn!.startedAt) || (created === undefined && completed === undefined && (!msgId || !pollTurn!.messageIds.has(msgId))))
                  : (created !== undefined && created + 1000 < pollTurn!.startedAt))
              if (staleByTime) {
                if (msgId) priorAssistantMessageIds.add(msgId)
                continue
              }
              noteModel(stringValue(info.providerID ?? info.providerId), stringValue(info.modelID ?? info.modelId))
              if (msgId) pollTurn!.messageIds.add(msgId)
              const parts = Array.isArray(message.parts) ? message.parts : []
              const hasText = parts.some((part) => stringValue(jsonObject(part).type) === 'text' && !!stringValue(jsonObject(part).text))
              if (hasText && completed !== undefined && (created ?? 0) >= latestCreated) { latestCreated = created ?? 0; latestCompleted = msgId }
              for (const part of parts) {
                if (!stillSameTurn()) break
                const id = stringValue(jsonObject(part).id)
                if (!id) continue
                let signature = ''
                try { signature = JSON.stringify(part) } catch { signature = String(jsonObject(part).type) }
                if (delivered.get(id) === signature || guard.priorPartSignatures.get(id) === signature || priorPartIds.has(id)) continue
                delivered.set(id, signature)
                await handleEvent({ id: `poll:${id}`, type: 'message.part.updated', properties: { sessionID: sessionId, part } })
              }
            }
            if (latestCompleted && stillSameTurn() && !pollTurn?.pendingOverflow) {
              await handleEvent({ id: `poll:idle:${latestCompleted}`, type: 'session.idle', properties: { sessionID: sessionId } })
            }
          } catch {}
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
      })()
      const snapshotPriorMessages = async () => {
        try {
          let existing = await client.messages(sessionId, '')
          if (!existing.length && directory) existing = await client.messages(sessionId, directory)
          for (const item of existing) {
            const message = jsonObject(item)
            const info = jsonObject(message.info ?? message)
            const msgId = stringValue(info.id)
            // 本轮 prompt 尚未发出，恢复前已存在的全部服务端消息与分片均属历史回合
            if (msgId) priorAssistantMessageIds.add(msgId)
            const parts = Array.isArray(message.parts) ? message.parts : []
            for (const part of parts) {
              const pid = stringValue(jsonObject(part).id)
              if (!pid) continue
              priorPartIds.add(pid)
              let sig = ''
              try { sig = JSON.stringify(part) } catch { sig = String(jsonObject(part).type) }
              guard.priorPartSignatures.set(pid, sig)
            }
          }
        } catch {}
      }
      const abortErrorForPrePrompt = (generation: number): string | undefined => {
        if (guard.abortPoisonError) return guard.abortPoisonError
        if (closed) return 'OpenCode session is closed'
        if (turnGeneration !== generation) return 'OpenCode turn superseded'
        if (stoppedGeneration >= generation) return 'OpenCode session interrupted'
        if (inFlightAborts.size > 0) return 'OpenCode session abort still in flight'
        return undefined
      }
      const runTurn = async (content: string, stamp?: BackendTurnStamp, turnIdleTimeoutMs = idleTimeoutMs) => {
        if (closed) throw Object.assign(new Error('OpenCode session is closed'), { delivery: 'not_sent' })
        if (guard.abortPoisonError) return { ok: false, response: '', error: guard.abortPoisonError }
        if (active && !active.ended) finish(false, 'OpenCode turn superseded')
        // 新回合先占代次并隔离事件归属（turnEvents = undefined, active = undefined），
        // 等全部在途会话级 /abort（含并发 stop / 超时 / onLaunch.stop / 跨实例原会话在途 abort）排空后再开放新回合通道与发送 prompt，
        // 避免等待期内旧回合迟到 session.error 或 text+idle 污染/提前结算 B
        const generation = ++turnGeneration
        finishTurnMonitor('released', 'superseded')
        turnEvents = undefined
        active = undefined
        turnIdleTimeout = turnIdleTimeoutMs
        activeTools.clear()
        anonymousTools = 0
        textAfterToolStart = false
        if (inFlightAborts.size > 0) {
          await waitForPendingAborts()
        }
        const preSnapshotErr = abortErrorForPrePrompt(generation)
        if (preSnapshotErr) {
          return { ok: false, response: '', error: preSnapshotErr }
        }
        // 恢复已有远端会话的首回合在发送 prompt 前抓取服务端已有消息 ID 快照，
        // 即使远端时钟略快（completed > 本地 now）也绝不把历史消息误判为本轮新回复
        if (isResumedSession && generation === 1) {
          await snapshotPriorMessages()
          // 快照异步期间可能新增了在途 /abort（如 onLaunch.stop 或跨实例中断），必须重新排空并执行发送前最终门禁
          if (inFlightAborts.size > 0) {
            await waitForPendingAborts()
          }
          const postSnapshotErr = abortErrorForPrePrompt(generation)
          if (postSnapshotErr) {
            return { ok: false, response: '', error: postSnapshotErr }
          }
        }
        setTurn(stamp)
        let currentTurn!: ActiveTurn
        const result = new Promise<{ ok: boolean; response: string; error?: string; tokenCount?: number; durationMs?: number }>((resolve) => {
          currentTurn = { startedAt: Date.now(), text: new Map(), reasoning: new Map(), messageIds: new Set(), partIds: new Set(), promptSent: true, resolve, ended: false }
          active = currentTurn
        })
        try { await client.prompt(sessionId, directory, content, model) }
        catch (error) {
          if (turnGeneration === generation) {
            finishTurnMonitor('released', 'disposed')
            if (!currentTurn.ended) {
              currentTurn.ended = true
              currentTurn.resolve({ ok: false, response: '', error: error instanceof Error ? error.message : String(error) })
            }
            if (active === currentTurn) active = undefined
          }
          return result
        }
        if (turnGeneration === generation && !currentTurn.ended) startTurnIdleMonitor(generation)
        try { return await result } finally {
          if (turnGeneration === generation) finishTurnMonitor('released', 'disposed')
        }
      }
      rawEvents.onLaunch?.({
        stop: async () => {
          const myGen = Math.max(1, turnGeneration)
          stoppedGeneration = Math.max(stoppedGeneration, myGen)
          const targetTurn = active
          const interruptP = requestAbort()
          try { await interruptP }
          finally {
            if (turnGeneration === myGen && targetTurn && active === targetTurn) {
              finish(false, 'OpenCode session interrupted')
            }
          }
        }
      })
      const first = await runTurn(prompt, turn)
      if (!first.ok) { closed = true; permission.close(new Error('OpenCode session failed')); abort.abort(); throw new Error(first.error || 'OpenCode server turn failed') }
      let deleted = false
      const disconnect = async () => {
        if (closed) return
        if (active) finish(false, 'OpenCode session disconnected')
        closed = true
        permission.close(new Error('OpenCode session disconnected'))
        abort.abort()
        await Promise.race([Promise.allSettled([stream, poll]), new Promise((resolve) => setTimeout(resolve, 1000))])
      }
      const session: BackendSession = {
        sessionId,
        turnScoped: true,
        // 空闲态原生压缩：server 端 summarize（404 回退 compact）；回执标记一次压缩事件
        async compact() {
          try {
            await client.summarize(sessionId, directory, activeModel, 120_000)
            return { ok: true, contextUsage: { compactEvent: true as const, ...(activeModel ? { model: activeModel } : {}) } }
          } catch (error) {
            if (error instanceof OpencodeServerUnavailableError) throw error
            return { ok: false, error: error instanceof Error ? error.message : String(error) }
          }
        },
        async send(content, stamp, opts) { const result = await runTurn(content, stamp, opts?.idleTimeoutMs); if (!result.ok) throw new Error(result.error || 'OpenCode server turn failed') },
        async stop() {
          const myGen = turnGeneration
          stoppedGeneration = Math.max(stoppedGeneration, myGen)
          const targetTurn = active
          const interruptP = requestAbort()
          try { await interruptP }
          finally {
            // 仅在仍属发起 stop 的原回合代次与实例时本地收口，防止延迟返回的旧 /abort 误杀后继回合
            if (turnGeneration === myGen && targetTurn && active === targetTurn) {
              finish(false, 'OpenCode session interrupted')
            }
          }
        },
        detach: disconnect,
        async close() { await disconnect(); if (!deleted) { await client.close(sessionId, directory); deleted = true; clearRemoteSessionGuard(guardKey, guard) } }
      }
      return session
    }
  }
}

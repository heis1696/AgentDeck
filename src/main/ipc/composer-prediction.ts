import { randomUUID } from 'node:crypto'
import { app, ipcMain, type WebContents } from 'electron'
import type { PredictionPolicy, PredictionRequest, PredictionSuggestion } from '../../shared/composer-prediction'
import type { Task } from '../../shared/types'
import { acceptPrediction, buildPredictionPrompt, predictionContent, predictionStyle } from '../composer-prediction/content'
import { askPredictionModel } from '../composer-prediction/model'
import { PredictionInbox, registerPredictionReceiver } from '../composer-prediction/inbox'
import { requestCodexPrediction } from '../backends/codex-prediction'
import { observePredictionPolicy, predictionDigest, type PolicyMode } from '../composer-prediction/policy'
import { atomicWriteJson } from '../persistence'
import { relayEligible } from '../relay-archive'
import { pendingGuidance } from '../relay-gate'
import type { IpcContext } from './context'

const PREVIEW_MS = 5 * 60_000
const MODEL_TIMEOUT_MS = 15_000
const EVENT_LIMIT = 128
const failure: PredictionPolicy = { workspace: '', revision: '', outbound: false, unavailable: '预测设置不可用' }

function parse(input: unknown, keys: readonly string[]) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== keys.length ||
    !keys.every(key => Object.hasOwn(input, key))) throw new Error()
  return input as Record<string, unknown>
}

function identifier(value: unknown) {
  if (typeof value !== 'string' || !/^[\w-]{1,160}$/.test(value)) throw new Error()
  return value
}

function request(input: unknown): PredictionRequest {
  const { taskId, sourceRunId, requestId } = parse(input, ['taskId', 'sourceRunId', 'requestId'])
  return { taskId: identifier(taskId), sourceRunId: identifier(sourceRunId), requestId: identifier(requestId) }
}

function eligible(task: Task) {
  return relayEligible(task) && !task.parked && task.pendingQuestion?.status !== 'pending' && !task.pendingFollowUps?.length &&
    !task.gitOperation && !task.backgroundWait && !task.suspended && !task.deliveryTransferToTaskId && !task.relayIntent &&
    task.relayControl !== 'pause' && task.relayControl !== 'stop' && task.relayGuard?.decision !== 'pause' && !pendingGuidance(task)
}

type WindowState = {
  previews: Map<string, { revision: string; scopeId: string; signature: string; expires: number }>
  notices: Map<string, { runId: string; mode: string; message: string }>
}
type Flight = { sender: WebContents; input: PredictionRequest; workspace: string; controller: AbortController }
type Policy = ReturnType<typeof observePredictionPolicy>

export function registerComposerPredictionIpc(ctx: IpcContext, codex = requestCodexPrediction): void {
  const dir = ctx.userDataDir ?? app.getPath('userData')
  const windows = new WeakMap<WebContents, WindowState>()
  const flights = new Map<string, Flight>()
  const seen = new Map<string, number>()
  const blocked = new Set<string>()
  const inbox = new PredictionInbox()
  const unavailableRuns = new Map<string, string>()
  let shuttingDown = false

  function abortWhere(matches: (flight: Flight) => boolean) {
    for (const flight of flights.values()) if (matches(flight)) flight.controller.abort()
  }

  function forWindow(sender: WebContents) {
    const existing = windows.get(sender)
    if (existing) return existing
    const state: WindowState = { previews: new Map(), notices: new Map() }
    windows.set(sender, state)
    function clear() {
      windows.delete(sender)
      abortWhere(flight => flight.sender === sender)
      sender.off('destroyed', clear)
      sender.off('render-process-gone', clear)
      sender.off('did-navigate', clear)
    }
    sender.once('destroyed', clear)
    sender.once('render-process-gone', clear)
    sender.once('did-navigate', clear)
    return state
  }

  function taskFor(id: string) {
    const { tasks } = ctx.store.documentForProjection().document
    const task = tasks.find(task => task.id === id)
    if (!task || (task.issueId && ctx.issueStore.get(task.issueId)?.taskId !== id)) return
    if (task.issueId && tasks.some(next => next.issueId === task.issueId && next.continuesFrom === id)) return
    return task
  }

  function observe(id: string, mode: PolicyMode) {
    const policy = observePredictionPolicy(ctx, dir, taskFor(id), mode)
    if (policy.scope && blocked.has(policy.scope.file)) {
      policy.view = { ...policy.view, outbound: false, unavailable: '工作区同意记录写入失败' }
      policy.signature = predictionDigest([policy.signature, 'blocked'])
    }
    return policy
  }

  const dispose = registerPredictionReceiver(ctx.store, (task, turnId) => {
    if (shuttingDown || ctx.settings.composerPrediction !== 'native' || !eligible(task)) return
    const current = taskFor(task.id)
    if (!current || current.runId !== task.runId || current.status !== 'running' || !eligible(current)) return
    const policy = observe(task.id, 'native')
    const scope = policy.scope
    if (!policy.view.outbound || !scope?.grant || scope.target?.kind !== 'native' || scope.target.capability !== 'push') return
    const sink = inbox.open(task, turnId, scope.key, scope.grant)
    sink.isAllowed = (model, connection) => {
      try {
        if (shuttingDown || ctx.settings.composerPrediction !== 'native') return false
        const latest = taskFor(task.id)
        if (!latest || latest.runId !== task.runId || latest.status !== 'running' || !eligible(latest)) return false
        const policyNow = observe(task.id, 'native')
        const target = policyNow.scope?.target
        if (!policyNow.view.outbound || policyNow.scope?.grant !== scope.grant || target?.kind !== 'native') return false
        return target.model === model?.trim() && target.preset?.baseURL === connection?.baseURL &&
          target.preset?.apiKey === connection?.apiKey
      } catch { return false }
    }
    return sink
  })
  app.once('before-quit', () => {
    shuttingDown = true
    dispose()
    inbox.clear()
    abortWhere(() => true)
  })

  function present(state: WindowState, id: string, policy: Policy, unavailable?: string): PredictionPolicy {
    const key = id + ':' + policy.view.mode
    const previous = state.previews.get(key)
    const now = Date.now()
    const revision = previous?.signature === policy.signature && previous.expires > now ? previous.revision : randomUUID()
    const scopeId = previous?.signature === policy.signature ? previous.scopeId : revision
    if (previous?.revision !== revision) {
      if (!previous && state.previews.size >= 128) state.previews.delete(state.previews.keys().next().value!)
      state.previews.set(key, { revision, scopeId, signature: policy.signature, expires: now + PREVIEW_MS })
    }
    return { ...policy.view, revision, scopeId, ...(unavailable ? { unavailable } : {}) }
  }

  function policyRequest(state: WindowState, input: unknown, change: boolean) {
    const secondary = change && !!input && typeof input === 'object' && Object.hasOwn(input, 'target')
    const raw = parse(input, !change ? ['taskId'] : ['taskId', 'revision', 'outbound', ...(secondary ? ['target'] : [])])
    const id = identifier(raw.taskId)
    const mode = ctx.settings.composerPrediction
    if (mode !== 'model' && mode !== 'issue' && mode !== 'native') return { ...failure, workspace: taskFor(id)?.workdir ?? '' }
    if (secondary && (mode !== 'native' || raw.target !== 'fallback')) return failure
    const show = (warning?: string) => {
      const result = present(state, id, observe(id, mode), !secondary ? warning : undefined)
      const task = taskFor(id)
      const notice = state.notices.get(id)
      if (notice && notice.mode === mode && notice.runId === task?.runId) result.notice = notice.message
      if (mode === 'native') {
        if (task?.runId && unavailableRuns.get(id) === task.runId) {
          result.nativeNotice = task.backend === 'codex' ? '当前 Codex 版本未提供可用的原生预测接口' : '当前 Claude 版本不支持原生预测'
        }
        const extra = present(state, id + ':fallback', observe(id, 'fallback'), secondary ? warning : undefined)
        const { recipient, outbound, unavailable, revision, scopeId } = extra
        result.fallback = { recipient, outbound, unavailable, revision, scopeId }
      }
      return result
    }
    if (!change) return show()
    const policy = observe(id, secondary ? 'fallback' : mode)
    const key = (secondary ? id + ':fallback' : id) + ':' + policy.view.mode
    const preview = state.previews.get(key)
    if (typeof raw.outbound !== 'boolean') return failure
    if (!preview || preview.revision !== identifier(raw.revision) || preview.signature !== policy.signature || preview.expires <= Date.now()) {
      return show('同意确认已过期，请重新核对工作区和接收方')
    }
    const scope = policy.scope
    if (!scope || (raw.outbound && !scope.target)) return show(policy.view.unavailable)
    state.previews.delete(key)
    state.notices.delete(id)
    abortWhere(flight => flight.workspace === scope.key)
    if (mode === 'native' && !secondary) inbox.clear(scope.key)
    try {
      const grant = randomUUID()
      atomicWriteJson(scope.file, { id: grant, ...(raw.outbound ? { binding: scope.binding(grant) } : {}) })
      blocked.delete(scope.file)
    } catch { blocked.add(scope.file) }
    return show()
  }

  function snapshot(input: PredictionRequest) {
    const task = taskFor(input.taskId)
    if (!task || task.runId !== input.sourceRunId || task.status !== 'done' || !eligible(task)) return
    const events = ctx.store.readEvents(task.id, Math.max(0, task.eventCount - EVENT_LIMIT), EVENT_LIMIT + 1)
    if (events.length > EVENT_LIMIT) return
    // A trailing bookkeeping event does not change the conversation. The quote
    // check below still rejects any subsequent user, tool or assistant activity.
    const tail = events.slice().reverse().find(event => event.kind !== 'status')
    const signature = predictionDigest([task.id, task.runId, task.issueId, task.workVersion, task.requestSpanId, task.status,
      task.privateCwd, task.workdir, task.worktree?.repoDir, task.worktree?.generationId, task.sessionId, task.agentId,
      task.backend, task.predictionRunModel, tail?.seq, tail?.ts, tail?.execution])
    return { task, events, signature }
  }

  function attempted(key: string, seq: number) {
    if (seen.get(key) === seq) return true
    seen.delete(key)
    if (seen.size >= 1024) seen.delete(seen.keys().next().value!)
    seen.set(key, seq)
    return false
  }

  async function predict(sender: WebContents, state: WindowState, input: PredictionRequest): Promise<PredictionSuggestion | null> {
    const mode = ctx.settings.composerPrediction ?? 'local'
    if (mode === 'off') return null
    const key = input.taskId + ':' + input.sourceRunId
    if (flights.has(key)) return null
    state.notices.delete(input.taskId)
    const note = (message: string) => {
      if (mode === 'local') return
      if (state.notices.size >= 128) state.notices.delete(state.notices.keys().next().value!)
      state.notices.set(input.taskId, { runId: input.sourceRunId, mode, message })
    }
    const source = snapshot(input)
    if (!source) { note('当前回合暂不满足预测条件'); return null }
    const { task, events } = source
    const secrets = ctx.presets.map(preset => preset.apiKey)
    const content = predictionContent(task, events, secrets)
    if (!content) { note('本轮没有可安全用于预测的回复'); return null }
    const quoteRevision = predictionDigest(content)
    const valid = () => {
      if (shuttingDown || windows.get(sender) !== state || sender !== ctx.getWindow()?.webContents ||
        (ctx.settings.composerPrediction ?? 'local') !== mode) return false
      const current = snapshot(input)
      if (current?.signature !== source.signature) return false
      const quote = predictionContent(current.task, current.events, ctx.presets.map(preset => preset.apiKey))
      return !!quote && predictionDigest(quote) === quoteRevision
    }
    const local = (): PredictionSuggestion | null => valid() && content.local && !attempted(key + ':local', content.seq)
      ? { source: 'local', text: content.local } : null
    if (mode === 'local') return local()
    const policy = observe(task.id, mode)
    const secondary = mode === 'native' ? observe(task.id, 'fallback') : undefined
    const target = policy.view.outbound ? policy.scope?.target : undefined
    // An opt-out is never an unsupported backend. A fallback grant covers only an unavailable source.
    if (!target && !(mode === 'native' && policy.view.unavailable && secondary?.view.outbound)) return local()
    if (flights.size >= 8 || !valid()) return null
    const controller = new AbortController()
    const { signal } = controller
    const flight = { sender, input, workspace: policy.scope?.key ?? secondary?.scope?.key ?? '', controller }
    flights.set(key, flight)
    const live = () => valid() && observe(task.id, mode).signature === policy.signature &&
      (!secondary || observe(task.id, 'fallback').signature === secondary.signature)
    const guard = setInterval(() => {
      try { if (!live()) controller.abort() } catch { controller.abort() }
    }, 125)
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error()), { once: true })
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(() => controller.abort('timeout'), ms)
    }
    let provider = target?.kind === 'native' ? '原生预测' : mode === 'issue' ? '主模型' : '预测师'
    const accept = (text: string | null, source: PredictionSuggestion['source']): PredictionSuggestion | null => {
      const safe = acceptPrediction(text, content, secrets)
      if (signal.aborted || !live()) return null
      if (!safe) note(provider + (text ? '的建议未通过安全检查' : '未返回可用建议'))
      return safe ? { source, text: safe } : null
    }
    try {
      if (!live()) return null
      if (target?.kind === 'native') {
        const final = events.find(event => event.seq === content.seq)
        if (!task.sessionId || !final?.text) { note('无法核对原生会话'); return local() }
        if (attempted(key + ':native', content.seq)) {
          if (unavailableRuns.get(task.id) !== task.runId) return null
        } else {
          limit(target.capability === 'push' ? 3500 : 12000)
          const result = await Promise.race([cancelled, target.capability === 'push'
            ? inbox.take(task, final.execution?.turnId, policy.scope!.grant!, signal)
            : codex({ threadId: task.sessionId, finalText: final.text, workdir: task.workdir, signal, isCurrent: live })])
          if (!live() || signal.aborted) return null
          if (result.status === 'completed') return accept(result.text, 'native')
          if (result.status !== 'unavailable') { note('原生预测请求失败或无法核对会话'); return local() }
          if (unavailableRuns.size >= 256) unavailableRuns.delete(unavailableRuns.keys().next().value!)
          unavailableRuns.set(task.id, task.runId!)
        }
      }
      const api = mode === 'native' ? (secondary?.view.outbound ? secondary.scope?.target : undefined) : target
      if (!api || api.kind !== 'api') return local()
      const kind = mode === 'issue' ? 'issue' : 'model'
      if (attempted(key + ':' + kind, content.seq)) return null
      const style = kind === 'model' ? predictionStyle(api.agent.systemPrompt, secrets) : undefined
      const prompt = buildPredictionPrompt(content, style)
      provider = kind === 'model' ? '预测师' : '主模型'
      limit(MODEL_TIMEOUT_MS)
      const answer = await Promise.race([cancelled, askPredictionModel(api.preset, api.endpoint,
        api.model, prompt, signal, undefined, kind === 'model' ? api.agent.thinking : undefined)])
      return accept(answer, kind)
    } catch {
      if ((signal.aborted && signal.reason !== 'timeout') || !live()) return null
      note(provider + (signal.reason === 'timeout' ? '请求超时' : '请求失败，请检查连接和模型配置'))
      return local()
    } finally {
      clearTimeout(timer)
      clearInterval(guard)
      flights.delete(key)
    }
  }

  for (const channel of ['request', 'cancel', 'policy', 'set-policy'] as const) {
    ipcMain.handle('composer-prediction:' + channel, async (event, input: unknown) => {
      const fallback = channel === 'request' ? null : channel === 'cancel' ? { ok: false } : failure
      const sender = event.sender
      if (shuttingDown || sender !== ctx.getWindow()?.webContents || !event.senderFrame || event.senderFrame !== sender.mainFrame) return fallback
      try {
        const state = forWindow(sender)
        if (channel === 'request') return await predict(sender, state, request(input))
        if (channel === 'cancel') {
          const id = request(input)
          const flight = flights.get(id.taskId + ':' + id.sourceRunId)
          if (!flight || flight.sender !== sender || flight.input.requestId !== id.requestId || flight.controller.signal.aborted) return { ok: false }
          flight.controller.abort()
          return { ok: true }
        }
        return policyRequest(state, input, channel === 'set-policy')
      } catch { return fallback }
    })
  }
}

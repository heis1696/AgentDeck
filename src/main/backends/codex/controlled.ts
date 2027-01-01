import { platformSupport } from '../../../shared/platform-support'
import { ladderFor } from '../../../shared/thinking'
import { openTurnSettleMonitor } from '../../execution/turn-settle-monitor'
import { jsonObject, jsonString, resolveBackendCwd, type JsonObject } from '../cli-common'
import { resolveCli } from '../cli-locator'
import { CODEX_RPC_MAX_FRAME_BYTES, CodexRpcConnection, CodexRpcError, type CodexRpcId } from '../codex-rpc'
import { buildCodexMcpOverrides } from '../mcp-injection'
import { bindTurn, readTurnDelivery, type AgentBackend, type BackendSession, type BackendTurnResult, type BackendTurnStamp,
  type BackendTurnOptions, type TurnDelivery, type TurnMonitorController, type TurnMonitorRequest } from '../types'
import { CodexApprovals } from './approvals'
import { CodexCompaction, codexRpcContextUsage } from './compact'
import { codexEffortFor } from './models'
import { codexCompactConfig, codexSystemArgs } from './options'
import { CodexTurnEvents } from './turn-events'

type StartOptions = Parameters<AgentBackend['start']>[0]
type Frame = { method: string; params: JsonObject; requestId?: CodexRpcId }
interface ActiveTurn {
  id?: string
  cancelling: boolean
  delivery: TurnDelivery
  frames: Frame[]
  frameBytes: number
  monitor?: TurnMonitorController
  notify: ReturnType<typeof bindTurn>
  output: CodexTurnEvents
  resolve: (result: BackendTurnResult) => void
  done: Promise<BackendTurnResult>
}

const MAX_EARLY_FRAMES = 64
const MAX_EARLY_BYTES = 2 * 1024 * 1024
const MAX_SESSION_TURNS = 4096
const INTERRUPT_MS = 3_000

function outcomeError(error: unknown, delivery: TurnDelivery): Error {
  return Object.assign(new Error(error instanceof Error ? error.message : String(error)), { delivery })
}

function connect(opts: StartOptions) {
  const resolved = resolveCli('codex')
  if (!resolved) throw new Error('PATH 上找不到 codex')
  const cwd = resolveBackendCwd(opts.workdir)
  const mcp = buildCodexMcpOverrides(opts.mcpEndpoint, opts.extraMcpServers)
  const rpc = new CodexRpcConnection(resolved, {
    cwd, args: ['-c', 'approvals_reviewer="user"', ...codexSystemArgs(opts.systemPrompt), ...mcp.args], env: mcp.env, taskId: opts.taskId
  })
  return { rpc, cwd }
}

export async function startControlledCodex(opts: StartOptions): Promise<BackendSession> {
  if (opts.connection || opts.forkFromSessionId) {
    throw outcomeError(new Error('受控 Codex 暂不支持 API 预设连接或会话分叉'), 'not_sent')
  }
  let connection: ReturnType<typeof connect>
  try { connection = connect(opts) }
  catch (error) { throw outcomeError(error, 'not_sent') }
  const { rpc, cwd } = connection
  const approvals = new CodexApprovals(rpc)
  let threadId = ''
  let active: ActiveTurn | undefined
  let compaction: CodexCompaction | undefined
  const usedTurns = new Set<string>()
  let stopping: Promise<void> | undefined

  const finish = (turn: ActiveTurn, ok: boolean, error?: string) => {
    if (active !== turn) return
    active = undefined
    turn.frames.length = 0
    approvals.clear()
    turn.monitor?.finish('settled')
    const { response, delegationText } = turn.output
    const result = { ok, error, response, delegationText, delivery: turn.delivery }
    try {
      if (response) turn.output.emit({ kind: 'final', text: response })
      turn.notify.onTurnEnd(result)
    } finally {
      turn.resolve(result)
    }
  }

  const closeQuietly = (reason: string) => { void rpc.close(reason).catch(() => {}) }
  rpc.onEnd = reason => {
    compaction?.end(reason)
    if (active) finish(active, false, reason)
  }

  const receive = ({ method, params, requestId }: Frame) => {
    const turn = active
    const matchingThread = !!threadId && params.threadId === threadId
    if (requestId !== undefined) {
      const turnId = matchingThread ? turn?.id : undefined
      if (turnId && params.turnId === turnId) turn?.monitor?.noteActivity('attributed-message')
      approvals.request(method, params, requestId, turn?.cancelling ? undefined : turn?.notify, turnId)
      return
    }
    if (!turn?.id || !matchingThread) return
    if (method === 'serverRequest/resolved') {
      approvals.notice(method, params, turn.id)
      return
    }
    const providerTurn = jsonObject(params.turn)
    const id = method.startsWith('turn/') ? providerTurn.id : params.turnId
    if (id !== turn.id) return
    turn.monitor?.noteActivity('attributed-message')
    turn.notify.onTurnActivity?.()
    if (method === 'turn/completed') {
      const status = providerTurn.status
      if (status === 'completed' && !turn.output.response && Array.isArray(providerTurn.items)) {
        for (const item of providerTurn.items) {
          if (jsonObject(item).type === 'agentMessage') turn.output.item('item/completed', jsonObject(item))
        }
      }
      const ok = !turn.cancelling && status === 'completed'
      finish(turn, ok, ok ? undefined : jsonString(jsonObject(providerTurn.error).message,
        turn.cancelling || status === 'interrupted' ? 'Codex 回合已取消' : 'Codex 回合失败'))
      return
    }
    if (method === 'error' && params.willRetry !== true) closeQuietly('Codex 受控回合异常')
    approvals.notice(method, params)
    turn.output.item(method, jsonObject(params.item))
  }

  rpc.onMessage = (method, params, requestId, bytes) => {
    const turn = active
    if (requestId === undefined && threadId && params.threadId === threadId) {
      if (compaction) {
        compaction.receive(method, params, usedTurns)
        return
      }
      if (method === 'thread/tokenUsage/updated') {
        const patch = codexRpcContextUsage(params, opts.model)
        if (patch) (turn?.notify ?? opts.events).onContextUsage?.(patch)
        return
      }
    }
    const frame = { method, params, requestId }
    if (turn && !turn.id && params.threadId === threadId) {
      // Native requests/notifications can precede the turn/start reply. Wait for its ID before exposing approvals.
      turn.frameBytes += bytes
      if (turn.frames.length >= MAX_EARLY_FRAMES || turn.frameBytes > MAX_EARLY_BYTES) {
        closeQuietly('Codex RPC 回合确认前的消息超过上限')
      } else {
        turn.frames.push(frame)
      }
      return
    }
    receive(frame)
  }

  const stop = () => {
    if (stopping) return stopping
    const turn = active
    if (turn) turn.cancelling = true
    approvals.clear()
    const cancel = async () => {
      // If the start reply is still outstanding, there is no verified target for interrupt.
      if (turn?.id && rpc.canWrite) {
        const deadline = setTimeout(() => closeQuietly('Codex 回合取消超时'), INTERRUPT_MS)
        try {
          await rpc.request('turn/interrupt', { threadId, turnId: turn.id }, { timeoutMs: INTERRUPT_MS })
          await turn.done
        } catch { /* Close the transport when interrupt cannot be confirmed. */ }
        finally { clearTimeout(deadline) }
      }
      await rpc.close('Codex 回合已取消')
    }
    stopping = cancel()
    return stopping
  }

  async function runTurn(content: string, stamp: BackendTurnStamp | undefined, idleMs: number | undefined, first: boolean) {
    if (active || compaction || !rpc.canWrite || stopping || usedTurns.size >= MAX_SESSION_TURNS) {
      throw outcomeError(new Error('Codex 受控连接无法开启新回合'), 'not_sent')
    }
    if (Buffer.byteLength(content) > CODEX_RPC_MAX_FRAME_BYTES) {
      throw outcomeError(new Error('Codex 受控回合提示词超过上限'), 'not_sent')
    }
    const notify = bindTurn(opts.events, stamp)
    let resolve!: ActiveTurn['resolve']
    const done = new Promise<BackendTurnResult>(settle => { resolve = settle })
    const turn: ActiveTurn = { cancelling: false, delivery: 'not_sent', frames: [], frameBytes: 0,
      notify, output: new CodexTurnEvents(notify), resolve, done }
    active = turn
    try {
      const monitor: TurnMonitorRequest = {
        scope: 'codex-app-server', idleMs: idleMs ?? 10 * 60_000,
        onTimeout: () => closeQuietly('Codex 受控回合没有响应'),
        onReleased: reason => { if (reason !== 'shutdown' && active === turn) closeQuietly('Codex 受控回合已撤销') }
      }
      const opened = notify.onTurnMonitorStart?.(monitor) ?? openTurnSettleMonitor(monitor)
      if (active === turn) turn.monitor = opened
      else opened.finish('released', 'disposed')
      await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: content }] }, {
        onWrite: () => {
          if (first) notify.onInitialPromptWrite?.()
          turn.delivery = 'uncertain'
        },
        onResult: result => {
          if (active !== turn) return
          const id = jsonString(jsonObject(jsonObject(result).turn).id)
          if (!id.trim() || id.length > 256 || usedTurns.has(id)) throw new Error('Codex RPC 回合 ID 无效')
          usedTurns.add(id)
          turn.id = id
          turn.delivery = 'accepted'
          turn.monitor?.noteActivity('attributed-message')
          const frames = turn.frames.splice(0)
          for (const frame of frames) {
            if (active !== turn) break
            receive(frame)
          }
        }
      })
    } catch (error) {
      if (active === turn) {
        if (turn.delivery !== 'accepted' && error instanceof CodexRpcError) turn.delivery = error.delivery
        const message = error instanceof Error ? error.message : 'Codex 受控回合失败'
        // Poison the connection before publishing a terminal result for an ambiguous mutation.
        if (turn.delivery === 'uncertain' || turn.delivery === 'accepted') closeQuietly(message)
        else finish(turn, false, message)
      }
    }
    const result = await done
    if (!result.ok) throw outcomeError(result.error ?? 'Codex 受控回合失败', result.delivery ?? 'uncertain')
  }

  let firstTurnStarted = false
  try {
    opts.events.onLaunch?.({ stop })
    const version = await rpc.initialize()
    const policy = { cwd, approvalPolicy: 'on-request', sandbox: 'read-only' }
    const config = {
      ...codexCompactConfig(opts.autoCompact),
      ...(opts.thinking ? { model_reasoning_effort: codexEffortFor(opts.thinking, ladderFor({ backend: 'codex', model: opts.model,
        thinkingProtocol: opts.thinkingProtocol }).ladder) } : {})
    }
    const params = { ...policy, ...(opts.model ? { model: opts.model } : {}), ...(Object.keys(config).length ? { config } : {}) }
    const result = jsonObject(await (opts.resumeSessionId
      ? rpc.request('thread/resume', { ...params, threadId: opts.resumeSessionId })
      : rpc.request('thread/start', { ...params, ephemeral: false })))
    const id = jsonString(jsonObject(result.thread).id)
    if (!id.trim() || id.length > 256 || (opts.resumeSessionId && id !== opts.resumeSessionId)) {
      throw new Error('Codex RPC session ID mismatch')
    }
    const verdict = platformSupport({
      backend: 'codex', os: process.platform, action: 'approval', version,
      approval: { policy: result.approvalPolicy, sandbox: jsonObject(result.sandbox).type, reviewer: result.approvalsReviewer }
    })
    if (verdict.status !== 'verified') throw new Error('Codex RPC 无法核验受控审批策略与只读沙箱 · ' + verdict.reason)
    threadId = id
    const notify = bindTurn(opts.events, opts.turn)
    notify.onSessionId?.(id)
    if (opts.autoCompact?.mode === 'off') notify.onContextUsage?.({ clearAutoCompactThreshold: true })
    firstTurnStarted = true
    await runTurn(opts.prompt, opts.turn, opts.idleTimeoutMs, true)
  } catch (error) {
    await rpc.close().catch(() => {})
    throw outcomeError(error, firstTurnStarted ? readTurnDelivery(error) : 'not_sent')
  }

  return {
    sessionId: threadId,
    turnScoped: true,
    async compact(instructions) {
      if (active || compaction || !rpc.canWrite || stopping || usedTurns.size >= MAX_SESSION_TURNS) {
        return { ok: false, error: 'Codex 受控会话正在执行操作或连接不可用' }
      }
      const pending = new CodexCompaction(rpc, threadId, opts.events, opts.model)
      compaction = pending
      try {
        return await pending.run(instructions)
      } finally {
        if (pending.turnId) usedTurns.add(pending.turnId)
        compaction = undefined
      }
    },
    async send(content: string, stamp?: BackendTurnStamp, options?: BackendTurnOptions) {
      if ((options?.thinking !== undefined && options.thinking !== opts.thinking)
        || (options?.thinkingProtocol !== undefined && options.thinkingProtocol !== (opts.thinkingProtocol ?? 'auto'))) {
        throw outcomeError(new Error('受控 Codex 暂不支持逐回合切换思考设置'), 'not_sent')
      }
      await runTurn(content, stamp, options?.idleTimeoutMs ?? opts.idleTimeoutMs, false)
    },
    stop,
    close: () => stop()
  }
}

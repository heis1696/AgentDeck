import type { ContextUsagePatch } from '../../../shared/types'
import { jsonObject, jsonString, resolveBackendCwd, type JsonObject } from '../cli-common'
import { resolveCli } from '../cli-locator'
import { CodexRpcConnection, CodexRpcError } from '../codex-rpc'
import { isCodexContextEstimate, parseCodexTokenUsage } from '../codex-session-reader'
import type { AgentBackend, BackendSessionEvents } from '../types'
import { CodexTurnEvents } from './turn-events'

const COMPACT_TIMEOUT_MS = 120_000
const COMPACT_TURN_GRACE_MS = 100

export function codexRpcContextUsage(params: JsonObject, model?: string): ContextUsagePatch | undefined {
  const usage = jsonObject(params.tokenUsage ?? params.token_usage)
  const patch = parseCodexTokenUsage(usage.last, usage.modelContextWindow ?? usage.model_context_window, model)
  if (patch && !isCodexContextEstimate(patch)) return patch
}

type CompactEvents = Partial<Pick<BackendSessionEvents, 'onEvent' | 'onContextUsage'>>

export class CodexCompaction {
  turnId?: string
  private usage?: ContextUsagePatch
  private settled = false
  private itemGrace?: NodeJS.Timeout
  private readonly output: CodexTurnEvents
  private resolve!: (error?: string) => void
  private readonly done = new Promise<string | undefined>(resolve => { this.resolve = resolve })

  constructor(private readonly rpc: CodexRpcConnection, private readonly threadId: string,
    private readonly events: CompactEvents, private readonly model?: string) {
    this.output = new CodexTurnEvents({ onEvent: events.onEvent, onContextUsage: () => this.noteCompacted() })
  }

  end(reason: string): void {
    this.finish(reason)
  }

  receive(method: string, params: JsonObject, previousTurns?: ReadonlySet<string>): void {
    if (params.threadId !== this.threadId) return
    if (method === 'thread/tokenUsage/updated') {
      if (!this.usage?.compactEvent) return
      const patch = codexRpcContextUsage(params, this.model)
      if (patch) this.report(patch)
      return
    }
    if (this.settled) return

    const turn = jsonObject(params.turn)
    const turnId = jsonString(method.startsWith('turn/') ? turn.id : params.turnId)
    if (turnId && (previousTurns?.has(turnId) || (this.turnId && this.turnId !== turnId))) return
    const item = jsonObject(params.item)
    if (method === 'turn/started') {
      if (turnId) this.turnId = turnId
    } else if ((method === 'item/started' || method === 'item/completed') && item.type === 'contextCompaction') {
      if (turnId) this.turnId = turnId
      if (method === 'item/completed' && this.itemGrace) return
      this.output.item(method, item)
      // Prefer the turn's status and give trailing usage frames time to arrive. Some servers only send the item.
      if (method === 'item/completed') this.itemGrace = setTimeout(() => this.finish(), COMPACT_TURN_GRACE_MS)
    } else if (method === 'turn/completed' && turnId) {
      this.turnId = turnId
      if (turn.status === 'completed') {
        this.noteCompacted()
        this.finish()
      } else if (turn.status === 'failed' || turn.status === 'interrupted') {
        this.finish(jsonString(jsonObject(turn.error).message) ||
          (turn.status === 'interrupted' ? 'Codex 上下文压缩已中断' : 'Codex 上下文压缩失败'))
      }
    } else if (method === 'error' && params.willRetry !== true) {
      if (turnId) this.turnId = turnId
      this.finish(jsonString(jsonObject(params.error).message) || 'Codex 上下文压缩失败')
    }
  }

  async run(instructions?: string): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> {
    if (instructions?.trim()) this.output.emit({ kind: 'status', text: '✦ Codex 压缩将使用 CLI 默认指令' })
    const configured = Number(process.env.AGENTDECK_CODEX_COMPACT_TIMEOUT_MS)
    const timeoutMs = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647
      ? configured : COMPACT_TIMEOUT_MS
    const deadline = setTimeout(() => {
      if (this.itemGrace) this.finish()
      else this.closeUncertain('Codex 上下文压缩超时')
    }, timeoutMs)
    try {
      void this.rpc.request('thread/compact/start', { threadId: this.threadId }).catch(error => {
        if (error instanceof CodexRpcError && error.delivery === 'uncertain') this.closeUncertain(error.message)
        else this.finish(error instanceof Error ? error.message : String(error))
      })
      const error = await this.done
      return error ? { ok: false, error } : { ok: true, contextUsage: this.usage }
    } finally {
      clearTimeout(deadline)
      clearTimeout(this.itemGrace)
    }
  }

  private report(patch: ContextUsagePatch): void {
    this.usage = { ...this.usage, ...patch }
    this.events.onContextUsage?.(patch)
  }

  private noteCompacted(): void {
    if (!this.usage?.compactEvent) this.report({ compactEvent: true })
  }

  private finish(error?: string): void {
    if (this.settled) return
    this.settled = true
    this.resolve(error)
  }

  private closeUncertain(reason: string): void {
    if (this.settled) return
    this.finish(reason)
    void this.rpc.close(reason).catch(() => {})
  }
}

export async function runCodexCompact(
  opts: Parameters<NonNullable<AgentBackend['compactSession']>>[0] & { taskId?: string }
): Promise<{ ok: boolean; error?: string; contextUsage?: ContextUsagePatch }> {
  const { sessionId, workdir, model, instructions, taskId, onContextUsage } = opts
  if (!sessionId?.trim()) return { ok: false, error: '缺少 Codex 会话 ID' }
  let rpc: CodexRpcConnection | undefined
  try {
    const resolved = resolveCli('codex')
    if (!resolved) return { ok: false, error: 'PATH 上找不到 codex' }
    const cwd = resolveBackendCwd(workdir)
    rpc = new CodexRpcConnection(resolved, { cwd, taskId })
    await rpc.initialize()
    const resumed = jsonObject(await rpc.request('thread/resume', { threadId: sessionId, cwd, ...(model ? { model } : {}) }))
    if (jsonObject(resumed.thread).id !== sessionId) return { ok: false, error: 'Codex RPC session ID mismatch' }
    const compaction = new CodexCompaction(rpc, sessionId, { onContextUsage }, model)
    rpc.onMessage = (method, params, requestId) => {
      if (requestId !== undefined) rpc?.rejectRequest(requestId, -32601)
      else compaction.receive(method, params)
    }
    rpc.onEnd = reason => compaction.end(reason)
    return await compaction.run(instructions)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  } finally {
    await rpc?.close().catch(() => {})
  }
}

export const compactCodexSession: NonNullable<AgentBackend['compactSession']> = opts => runCodexCompact(opts)

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { cliExecutionEnv, isJsonObject, jsonObject, killProcessTree, normalizeGuardTaskId, type JsonObject } from './cli-common'
import type { ResolvedCli } from './cli-locator'
import { watchRpcExit } from './rpc-drain'
import type { TurnDelivery } from './types'
import { guardProcess } from '../platform/process-guard'

export const CODEX_RPC_MAX_FRAME_BYTES = 2 * 1024 * 1024
export const CODEX_RPC_MAX_IN_FLIGHT = 16
const RPC_TIMEOUT_MS = 8_000

export type CodexRpcId = string | number

export function isCodexRpcId(value: unknown): value is CodexRpcId {
  return (typeof value === 'string' && value.length > 0 && value.length <= 256) || Number.isSafeInteger(value)
}

export class CodexRpcError extends Error {
  constructor(
    message: string,
    readonly delivery: TurnDelivery,
    readonly code?: number,
    readonly data?: unknown
  ) {
    super(message)
  }
}

interface RequestOptions {
  timeoutMs?: number
  onWrite?: () => void
  onResult?: (value: unknown) => void
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: CodexRpcError) => void
  options: RequestOptions
  timer: NodeJS.Timeout
}

export class CodexRpcConnection {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly stopWatch: () => void
  private readonly pending = new Map<number, Pending>()
  private readonly wire = new AbortController()
  private sequence = 0
  private buffer?: Buffer
  private buffered = 0
  private cleanup?: ReturnType<typeof killProcessTree>
  private ended = false

  readonly wireSignal = this.wire.signal
  onMessage?: (method: string, params: JsonObject, id: CodexRpcId | undefined, bytes: number) => void
  onEnd?: (reason: string) => void

  constructor(resolved: ResolvedCli, opts: { cwd?: string; args?: string[]; env?: NodeJS.ProcessEnv; taskId?: string } = {}) {
    this.child = spawn(resolved.command, [...resolved.prefixArgs, ...(opts.args ?? []), 'app-server'], {
      cwd: opts.cwd ?? process.cwd(),
      env: cliExecutionEnv(resolved.command, opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    const child = this.child
    guardProcess(child, opts.cwd, normalizeGuardTaskId(opts.taskId))
    child.stdin.on('error', () => {
      if (!this.wireSignal.aborted) this.fail('Codex RPC 写入失败')
    })
    child.stdout.on('error', () => {
      if (!this.wireSignal.aborted) this.fail('Codex RPC 读取失败')
    })
    child.stderr.on('error', () => {})
    child.stderr.resume()
    child.stdout.on('data', (chunk: Buffer) => this.consume(chunk))
    child.stdout.on('end', () => {
      this.flush()
      if (this.canWrite) this.fail('Codex RPC stdout 已关闭')
    })
    child.once('exit', () => {
      // The shared exit watcher owns the remaining drain deadline.
      for (const pending of this.pending.values()) clearTimeout(pending.timer)
      this.wire.abort()
    })
    this.stopWatch = watchRpcExit(child, ({ code, signal, error, drainTimedOut }) => {
      this.wire.abort()
      if (!error && !drainTimedOut) this.flush()
      this.fail(error ? 'Codex RPC 进程异常' : `Codex RPC 退出 (${signal ?? code ?? 'unknown'})`)
    })
  }

  get canWrite() {
    return !this.wireSignal.aborted && this.child.exitCode === null && this.child.signalCode === null
      && this.child.stdin.writable && !this.child.stdin.destroyed
  }

  async initialize(timeoutMs?: number): Promise<string | undefined> {
    const result = await this.request('initialize', { clientInfo: { name: 'agentdeck', version: '1.0.0' } }, { timeoutMs })
    this.write({ method: 'initialized' })
    const agent = jsonObject(result).userAgent
    return typeof agent === 'string' ? /(?:^|\s)[\w.-]+\/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/.exec(agent)?.[1] : undefined
  }

  request(method: string, params?: JsonObject, options: RequestOptions = {}): Promise<unknown> {
    if (this.pending.size >= CODEX_RPC_MAX_IN_FLIGHT) {
      return Promise.reject(new CodexRpcError('Codex RPC 在途请求达到上限', 'not_sent'))
    }
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new CodexRpcError(`Codex RPC 超时 (${method})`, 'uncertain'))
      }, options.timeoutMs ?? RPC_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, options, timer })
      try {
        this.write({ id, method, params }, options.onWrite)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  reply(id: CodexRpcId, result: unknown): void {
    this.write({ id, result })
  }

  rejectRequest(id: CodexRpcId, code: number): void {
    this.write({ id, error: { code, message: code === -32601 ? 'Unsupported server request' : 'Invalid request scope' } })
  }

  close(reason = 'Codex RPC 已关闭'): Promise<void> {
    if (!this.ended) {
      this.ended = true
      this.stopWatch()
      this.wire.abort()
      const child = this.child
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform !== 'win32') {
          // npm 的 Node 垫片可能启动真正的 Codex 子进程。
          try { process.kill(-child.pid, 'SIGKILL') } catch { /* 进程已退出时由公共清理逻辑收口 */ }
        }
        this.cleanup = killProcessTree(child)
      }
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      this.buffer = undefined
      this.buffered = 0
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new CodexRpcError(reason, 'uncertain'))
      }
      this.pending.clear()
      try { this.onEnd?.(reason) } catch { /* Teardown is complete even if the caller's listener throws. */ }
    }
    return this.cleanup?.then(result => {
      if (!result.ok) throw new Error(result.error || 'Codex 进程清理失败')
    }) ?? Promise.resolve()
  }

  private fail(reason: string): void {
    void this.close(reason).catch(() => {})
  }

  private write(frame: object, onWrite?: () => void): void {
    if (!this.canWrite) throw new CodexRpcError('Codex RPC 无法写入', 'not_sent')
    const line = JSON.stringify(frame) + '\n'
    const bytes = Buffer.byteLength(line)
    if (bytes > CODEX_RPC_MAX_FRAME_BYTES + 1 || this.child.stdin.writableLength + bytes > CODEX_RPC_MAX_FRAME_BYTES + 1) {
      throw new CodexRpcError('Codex RPC 出站帧或队列达到上限', 'not_sent')
    }
    onWrite?.()
    if (!this.canWrite) throw new CodexRpcError('Codex RPC 无法写入', 'not_sent')
    try {
      this.child.stdin.write(line)
    } catch {
      const error = new CodexRpcError('Codex RPC 写入失败', 'uncertain')
      this.fail(error.message)
      throw error
    }
  }

  private consume(chunk: Buffer): void {
    for (let start = 0; !this.ended && start < chunk.length;) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? chunk.length : end)
      if (this.buffered + part.length > CODEX_RPC_MAX_FRAME_BYTES) {
        this.fail('Codex RPC 入站帧超过上限')
        return
      }
      if (!this.buffered && end !== -1) {
        this.dispatch(part)
      } else {
        this.buffer ??= Buffer.allocUnsafe(CODEX_RPC_MAX_FRAME_BYTES)
        part.copy(this.buffer, this.buffered)
        this.buffered += part.length
        if (end !== -1) this.flush()
      }
      if (end === -1) return
      start = end + 1
    }
  }

  private flush(): void {
    if (this.ended || !this.buffered || !this.buffer) return
    const frame = this.buffer.subarray(0, this.buffered)
    this.buffered = 0
    this.dispatch(frame)
  }

  private dispatch(frame: Buffer): void {
    let value: unknown
    try { value = JSON.parse(frame.toString('utf8')) } catch { return }
    if (!isJsonObject(value)) return
    const { id, method, params, result, error } = value
    try {
      if (typeof method === 'string') {
        if (!('id' in value) || isCodexRpcId(id)) {
          this.onMessage?.(method, jsonObject(params), isCodexRpcId(id) ? id : undefined, frame.length)
        }
        return
      }
      if (typeof id !== 'number' || (!('result' in value) && !('error' in value))) return
      const pending = this.pending.get(id)
      if (!pending) return
      this.pending.delete(id)
      clearTimeout(pending.timer)
      if (error != null) {
        const detail = jsonObject(error)
        const code = typeof detail.code === 'number' ? detail.code : undefined
        // Internal/server errors can occur after a mutation. Only protocol validation errors prove rejection.
        const delivery = code === -32600 || code === -32601 || code === -32602 ? 'rejected' : 'uncertain'
        const message = typeof detail.message === 'string' ? detail.message.slice(0, 400) : 'Codex RPC 请求失败'
        pending.reject(new CodexRpcError(message, delivery, code, detail.data))
        return
      }
      try {
        pending.options.onResult?.(result)
        pending.resolve(result)
      } catch (cause) {
        pending.reject(new CodexRpcError(cause instanceof Error ? cause.message : 'Codex RPC 响应无效', 'uncertain'))
      }
    } catch {
      this.fail('Codex RPC 消息处理失败')
    }
  }
}

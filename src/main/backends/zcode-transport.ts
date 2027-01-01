import { spawn, type ChildProcess } from 'node:child_process'
import { isJsonObject, killProcessTree, normalizeGuardTaskId, sameExecutablePath, type JsonValue, type KillProcessResult } from './cli-common'
import { PIPE_DRAIN_MS, watchRpcExit } from './rpc-drain'
import { guardProcess } from '../platform/process-guard'

export interface ZcodeWireMessage {
  id?: number | string
  method?: string
  params?: JsonValue
  result?: JsonValue
  error?: { code: number; message: string; data?: JsonValue }
}

function parseWireMessage(value: unknown): ZcodeWireMessage | null {
  if (!isJsonObject(value)) return null
  const id = typeof value.id === 'number' || typeof value.id === 'string' ? value.id : undefined
  const method = typeof value.method === 'string' ? value.method : undefined
  const error = isJsonObject(value.error) && typeof value.error.code === 'number' && typeof value.error.message === 'string'
    ? { code: value.error.code, message: value.error.message, ...(value.error.data !== undefined ? { data: value.error.data } : {}) }
    : undefined
  return { ...(id !== undefined ? { id } : {}), ...(method ? { method } : {}), ...(value.params !== undefined ? { params: value.params } : {}), ...(value.result !== undefined ? { result: value.result } : {}), ...(error ? { error } : {}) }
}

export class ZcodeConnection {
  private readonly child: ChildProcess
  private nextId = 1
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; cleanup?: () => void }>()
  private buffer = ''
  private stderrTail = ''
  private handlers = new Set<(message: ZcodeWireMessage) => void>()
  private draining = false
  private stdinError?: Error
  private writeFailureTimer?: NodeJS.Timeout
  private readonly cancelDrain: () => void
  exited = false

  constructor(nodePath: string, zcodePath: string, cwd: string, extraEnv?: NodeJS.ProcessEnv, taskId?: string) {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (sameExecutablePath(nodePath, process.execPath)) env.ELECTRON_RUN_AS_NODE = '1'
    else delete env.ELECTRON_RUN_AS_NODE
    // provider 配置路径等按次覆盖（zcodeProviderRuntimeEnv）：必须在 ELECTRON_RUN_AS_NODE 处理之后并入
    Object.assign(env, extraEnv)
    this.child = spawn(nodePath, [zcodePath, 'app-server', '--stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    guardProcess(this.child, cwd, normalizeGuardTaskId(taskId))
    this.child.stdout!.on('error', () => {})
    this.child.stdout!.setEncoding('utf8')
    this.child.stdout!.on('data', (chunk: string) => {
      if (this.exited) return
      this.buffer += chunk
      let index: number
      while (!this.exited && (index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        this.processLine(line)
      }
    })
    this.child.stdout!.once('end', () => {
      const tail = this.buffer
      this.buffer = ''
      if (!this.exited) this.processLine(tail)
    })
    this.child.stderr!.on('error', () => {})
    this.child.stderr!.setEncoding('utf8')
    this.child.stderr!.on('data', (chunk: string) => {
      if (this.exited) return
      this.stderrTail = (this.stderrTail + chunk).slice(-1500)
      const text = chunk.trim()
      if (text) console.warn('[zcode:stderr]', text.slice(0, 400))
    })
    this.child.stdin?.on('error', (error) => {
      if (this.exited || this.draining || this.stdinError) return
      this.stdinError = error
      this.writeFailureTimer = setTimeout(() => {
        if (this.exited || this.draining || this.child.exitCode !== null || this.child.signalCode !== null) return
        for (const [id, pending] of this.pending) {
          this.pending.delete(id)
          pending.cleanup?.()
          pending.reject(error)
        }
      }, PIPE_DRAIN_MS)
      this.writeFailureTimer.unref()
    })
    this.child.once('exit', () => { this.draining = true })
    this.cancelDrain = watchRpcExit(this.child, ({ code, error, drainTimedOut }) => {
      this.draining = true
      const tail = this.buffer
      this.buffer = ''
      if (!error && !drainTimedOut) this.processLine(tail)
      this.finish(code, drainTimedOut, error?.message)
    })
  }

  private finish(code: number | null, drainTimedOut: boolean, detail = this.stderrTail.trim()) {
    if (this.exited) return
    this.exited = true
    if (this.writeFailureTimer) {
      clearTimeout(this.writeFailureTimer)
      this.writeFailureTimer = undefined
    }
    this.buffer = ''
    const error = new Error(`zcode app-server 进程退出 (code ${code})${detail ? `: ${detail}` : ''}`)
    for (const pending of this.pending.values()) {
      pending.cleanup?.()
      pending.reject(error)
    }
    this.pending.clear()
    for (const handler of [...this.handlers]) {
      try {
        handler({ method: 'zcode.exit', params: { code, stderr: detail.slice(-400), drainTimedOut } })
      } catch (err) {
        console.error('[zcode:dispatch] exit handler failed', err)
      }
    }
  }

  private processLine(line: string) {
    if (this.exited) return
    line = line.trim()
    if (!line) return
    let raw: unknown
    try {
      raw = JSON.parse(line) as unknown
    } catch {
      return /* malformed protocol line */
    }
    const message = parseWireMessage(raw)
    if (message) this.dispatch(message)
  }

  private dispatch(message: ZcodeWireMessage) {
    if (!message.method && message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      if (typeof message.id !== 'number') return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      pending.cleanup?.()
      if (message.error) pending.reject(new Error(message.error.message))
      else pending.resolve(message.result)
      return
    }
    for (const handler of [...this.handlers]) {
      if (this.exited) break
      try {
        handler(message)
      } catch (err) {
        console.error('[zcode:dispatch] message handler failed', err)
      }
    }
  }

  onMessage(handler: (message: ZcodeWireMessage) => void): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  /** 当前在途 RPC 数量（供测试与诊断核查超时/取消后零泄漏） */
  pendingCount(): number {
    return this.pending.size
  }

  private get canWrite(): boolean {
    return !this.exited && !this.draining && !this.stdinError && this.child.exitCode === null &&
      this.child.signalCode === null && !!this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (!this.canWrite) {
      return Promise.reject(Object.assign(this.stdinError ?? new Error('连接已关闭'), { delivery: 'not_sent' }))
    }
    if (opts?.signal?.aborted) {
      return Promise.reject(Object.assign(new Error(`RPC 已取消: ${method}`), { delivery: 'not_sent' }))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        if (!this.pending.delete(id)) return
        cleanup()
        reject(new Error(`RPC 已取消: ${method}`))
      }
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = undefined }
        opts?.signal?.removeEventListener('abort', onAbort)
      }
      if (opts?.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (this.draining) return
          if (!this.pending.delete(id)) return
          cleanup()
          reject(new Error(`RPC 超时 (${opts.timeoutMs}ms): ${method}`))
        }, opts.timeoutMs)
        ;(timer as { unref?: () => void }).unref?.()
      }
      if (opts?.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, cleanup })
      try {
        this.child.stdin!.write(`${JSON.stringify({ id, method, params })}\n`, (err) => {
          if (!err || this.draining) return
          if (!this.pending.delete(id)) return
          cleanup()
          reject(err)
        })
      } catch (err) {
        if (this.pending.delete(id)) {
          cleanup()
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  respond(id: number | string, result: unknown) {
    if (!this.canWrite) return
    try {
      this.child.stdin!.write(`${JSON.stringify({ id, result })}\n`, () => {})
    } catch {}
  }

  kill(): Promise<KillProcessResult> {
    this.draining = true
    this.cancelDrain()
    const result = killProcessTree(this.child)
    this.finish(this.child.exitCode, false)
    this.child.stdin?.destroy()
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
    return result
  }
}

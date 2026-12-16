import { spawn, type ChildProcess } from 'node:child_process'
import { isJsonObject, killProcessTree, sameExecutablePath, type JsonValue, type KillProcessResult } from './cli-common'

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
  exited = false

  constructor(nodePath: string, zcodePath: string, cwd: string, extraEnv?: NodeJS.ProcessEnv) {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (sameExecutablePath(nodePath, process.execPath)) env.ELECTRON_RUN_AS_NODE = '1'
    else delete env.ELECTRON_RUN_AS_NODE
    // provider 配置路径等按次覆盖（zcodeProviderRuntimeEnv）：必须在 ELECTRON_RUN_AS_NODE 处理之后并入
    Object.assign(env, extraEnv)
    this.child = spawn(nodePath, [zcodePath, 'app-server', '--stdio'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child.stdout!.setEncoding('utf8')
    this.child.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk
      let index: number
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim()
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        try {
          const message = parseWireMessage(JSON.parse(line) as unknown)
          if (message) this.dispatch(message)
        } catch { /* malformed protocol line */ }
      }
    })
    this.child.stderr!.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (!text) return
      this.stderrTail = `${this.stderrTail}\n${text}`.slice(-1500)
      console.warn('[zcode:stderr]', text.slice(0, 400))
    })
    const finish = (code: number | null, detailOverride?: string) => {
      if (this.exited) return
      this.exited = true
      const detail = detailOverride ?? this.stderrTail.trim()
      const error = new Error(`zcode app-server 进程退出 (code ${code})${detail ? `: ${detail}` : ''}`)
      for (const pending of this.pending.values()) {
        pending.cleanup?.()
        pending.reject(error)
      }
      this.pending.clear()
      for (const handler of [...this.handlers]) handler({ method: 'zcode.exit', params: { code, stderr: detail.slice(-400) } })
    }
    this.child.stdin?.on('error', () => {})
    this.child.on('exit', (code) => finish(code))
    this.child.on('error', (error) => finish(-1, error.message))
  }

  private dispatch(message: ZcodeWireMessage) {
    if (typeof message.id === 'number' && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id)
      if (pending) {
        this.pending.delete(message.id)
        pending.cleanup?.()
        if (message.error) pending.reject(new Error(message.error.message))
        else pending.resolve(message.result)
        return
      }
    }
    for (const handler of this.handlers) handler(message)
  }

  onMessage(handler: (message: ZcodeWireMessage) => void): () => void {
    this.handlers.add(handler)
    return () => this.handlers.delete(handler)
  }

  /** 当前在途 RPC 数量（供测试与诊断核查超时/取消后零泄漏） */
  pendingCount(): number {
    return this.pending.size
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (this.exited) return Promise.reject(new Error('连接已关闭'))
    if (opts?.signal?.aborted) return Promise.reject(new Error(`RPC 已取消: ${method}`))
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
          if (!err) return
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
    if (this.exited || this.child.stdin?.destroyed) return
    try {
      this.child.stdin!.write(`${JSON.stringify({ id, result })}\n`, () => {})
    } catch {}
  }

  kill(): Promise<KillProcessResult> {
    return killProcessTree(this.child)
  }
}

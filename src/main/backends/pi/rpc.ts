import { spawn, type ChildProcess } from 'node:child_process'
import { isJsonObject, jsonString, killProcessTree, normalizeGuardTaskId, type KillProcessResult } from '../cli-common'
import { PIPE_DRAIN_MS, watchRpcExit } from '../rpc-drain'
import { piExecEnv } from './locator'
import { guardProcess } from '../../platform/process-guard'

export const HANDSHAKE_TIMEOUT_MS = 30_000
export const STATS_TIMEOUT_MS = 2_000
export const CLOSE_GRACE_MS = 2_000

interface PiExit {
  code: number | null
  signal: NodeJS.Signals | null
  stderrTail: string
  drainTimedOut: boolean
}

interface PendingRpcRequest {
  id: string
  command: string
  resolve: (res: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * Pi `--mode rpc` 双向 JSONL 传输层：
 * 严格按 `\n` 拆行并剥离行尾 `\r`，绝不使用 node:readline（避免把 U+2028/U+2029 误判为行边界）。
 */
export class PiRpcConnection {
  readonly child: ChildProcess
  private reqSeq = 0
  private pending = new Map<string, PendingRpcRequest>()
  private buffer = ''
  private stderrTail = ''
  private exitedResolved = false
  private draining = false
  private stdinError?: Error
  private writeFailureTimer?: NodeJS.Timeout
  private readonly cancelDrain: () => void
  private readonly exitPromise: Promise<PiExit>
  private resolveExit!: (info: PiExit) => void

  onEvent: (event: Record<string, unknown>) => void = () => {}
  onWireActivity: (source: 'stdout' | 'stderr') => void = () => {}

  constructor(command: string, prefixArgs: string[], args: string[], cwd: string, taskId?: string) {
    let child: ChildProcess
    try {
      child = spawn(command, [...prefixArgs, ...args], {
        cwd,
        env: piExecEnv(command),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`启动 pi 失败: ${msg}`)
    }
    this.child = child
    guardProcess(child, cwd, normalizeGuardTaskId(taskId))
    this.child.stdin?.on('error', (error) => {
      if (this.exitedResolved || this.draining || this.stdinError) return
      this.stdinError = error
      this.writeFailureTimer = setTimeout(() => {
        if (this.exitedResolved || this.draining || this.child.exitCode !== null || this.child.signalCode !== null) return
        this.rejectAllPending(error)
      }, PIPE_DRAIN_MS)
      this.writeFailureTimer.unref()
    })

    this.child.stdout?.on('error', () => {})
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => {
      if (!this.exitedResolved) this.consumeChunk(chunk)
    })
    this.child.stdout?.once('end', () => this.flushTrailingBuffer())
    this.child.stderr?.on('error', () => {})
    this.child.stderr?.setEncoding('utf8')
    this.child.stderr?.on('data', (chunk: string) => {
      if (this.exitedResolved) return
      this.stderrTail = (this.stderrTail + chunk).slice(-1500)
      this.notifyWireActivity('stderr')
    })

    this.exitPromise = new Promise((resolve) => { this.resolveExit = resolve })
    this.child.once('exit', () => { this.draining = true })
    this.cancelDrain = watchRpcExit(this.child, ({ code, signal, error, drainTimedOut }) => {
      this.draining = true
      if (error) this.stderrTail = (this.stderrTail + String(error)).slice(-1500)
      if (!error && !drainTimedOut) this.flushTrailingBuffer()
      this.finish(code, signal, drainTimedOut)
    })
  }

  private notifyWireActivity(source: 'stdout' | 'stderr') {
    try {
      this.onWireActivity(source)
    } catch (error) {
      console.error(`[pi:rpc] onWireActivity(${source}) failed`, error)
    }
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, drainTimedOut: boolean) {
    if (this.exitedResolved) return
    this.exitedResolved = true
    if (this.writeFailureTimer) {
      clearTimeout(this.writeFailureTimer)
      this.writeFailureTimer = undefined
    }
    this.buffer = ''
    const stderrTail = this.stderrTail.trim()
    const detail = stderrTail ? ': ' + stderrTail.slice(0, 200) : ''
    this.rejectAllPending(new Error(`Pi 进程已退出 code=${code}${detail}`))
    this.resolveExit({ code, signal, stderrTail, drainTimedOut })
  }

  get exited() {
    return this.exitPromise
  }

  get isAlive(): boolean {
    return !this.draining && !this.exitedResolved && !this.stdinError && this.child.exitCode === null && this.child.signalCode === null
  }

  get hasWritableStdin(): boolean {
    return this.isAlive && !!this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable
  }

  private consumeChunk(chunk: string) {
    this.buffer += chunk
    let idx: number
    while (!this.exitedResolved && (idx = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.processLine(line)
    }
  }

  private flushTrailingBuffer() {
    if (this.exitedResolved || !this.buffer) return
    let line = this.buffer
    this.buffer = ''
    if (line.endsWith('\r')) line = line.slice(0, -1)
    this.processLine(line)
  }

  private processLine(line: string) {
    if (this.exitedResolved || !line.trim()) return
    this.notifyWireActivity('stdout')
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!isJsonObject(parsed)) return
    if (parsed.type === 'response') {
      const id = jsonString(parsed.id)
      const command = jsonString(parsed.command)
      let waiter = id ? this.pending.get(id) : undefined
      if (parsed.id == null && command) {
        for (const candidate of this.pending.values()) {
          if (candidate.command === command) {
            waiter = candidate
            break
          }
        }
      }
      if (waiter) {
        this.pending.delete(waiter.id)
        clearTimeout(waiter.timer)
        waiter.resolve(parsed)
      }
      return
    }
    try {
      this.onEvent(parsed)
    } catch (error) {
      console.error('[pi:rpc] onEvent handler failed', error)
    }
  }

  write(payload: Record<string, unknown>, onWriteError?: (err: Error) => void): boolean {
    if (!this.hasWritableStdin) return false
    try {
      this.child.stdin!.write(JSON.stringify(payload) + '\n', (err) => {
        if (err) onWriteError?.(err)
      })
      return true
    } catch {
      return false
    }
  }

  request(command: string, fields: Record<string, unknown> = {}, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (!this.hasWritableStdin) {
      return Promise.reject(this.stdinError ?? new Error(`Pi 进程不可用，无法执行 ${command}`))
    }
    const id = `req-${++this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.draining || !this.pending.delete(id)) return
        reject(new Error(`Pi RPC ${command} 超时（${Math.round(timeoutMs / 1000)}s 无响应）`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { id, command, resolve, reject, timer })
      const sent = this.write({ id, type: command, ...fields }, (err) => {
        if (this.draining || !this.pending.delete(id)) return
        clearTimeout(timer)
        reject(err)
      })
      if (!sent) {
        if (this.pending.delete(id)) {
          clearTimeout(timer)
          reject(new Error(`Pi stdin 写入失败，无法执行 ${command}`))
        }
      }
    })
  }

  rejectAllPending(error: Error) {
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  closeStdin() {
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end()
      }
    } catch {}
  }

  destroyStreams() {
    this.draining = true
    this.cancelDrain()
    this.finish(this.child.exitCode, this.child.signalCode, false)
    try { this.child.stdin?.destroy() } catch {}
    try { this.child.stdout?.destroy() } catch {}
    try { this.child.stderr?.destroy() } catch {}
  }

  async kill(): Promise<KillProcessResult> {
    this.draining = true
    this.rejectAllPending(new Error('Pi 会话已关闭'))
    const result = killProcessTree(this.child)
    this.destroyStreams()
    return result
  }
}

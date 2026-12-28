import { spawn, type ChildProcess } from 'node:child_process'
import { isJsonObject, jsonString, killProcessTree, type KillProcessResult } from '../cli-common'
import { piExecEnv } from './locator'

export const HANDSHAKE_TIMEOUT_MS = 30_000
export const STATS_TIMEOUT_MS = 2_000
export const CLOSE_GRACE_MS = 2_000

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
  private closedFlag = false
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string }>

  onEvent: (event: Record<string, unknown>) => void = () => {}
  onWireActivity: (source: 'stdout' | 'stderr') => void = () => {}

  constructor(command: string, prefixArgs: string[], args: string[], cwd: string) {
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
    this.child.stdin?.on('error', () => {})

    let stdoutEnded = false
    let resolveStdoutEnd!: () => void
    const stdoutDone = new Promise<void>((r) => {
      resolveStdoutEnd = r
    })

    if (this.child.stdout) {
      this.child.stdout.setEncoding('utf8')
      this.child.stdout.on('data', (chunk: string) => {
        this.consumeChunk(chunk)
      })
      this.child.stdout.once('end', () => {
        stdoutEnded = true
        this.flushTrailingBuffer()
        resolveStdoutEnd()
      })
    } else {
      stdoutEnded = true
      resolveStdoutEnd()
    }

    if (this.child.stderr) {
      this.child.stderr.setEncoding('utf8')
      this.child.stderr.on('data', (chunk: string) => {
        this.stderrTail = (this.stderrTail + chunk).slice(-1500)
        this.onWireActivity('stderr')
      })
    }

    this.exitPromise = new Promise((resolve) => {
      const settleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitedResolved) return
        this.exitedResolved = true
        this.flushTrailingBuffer()
        const err = new Error(`Pi 进程已退出 code=${code}${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(0, 200)}` : ''}`)
        this.rejectAllPending(err)
        resolve({ code, signal, stderrTail: this.stderrTail.trim() })
      }

      this.child.once('exit', (code, signal) => {
        if (stdoutEnded) {
          settleExit(code, signal)
        } else {
          void Promise.race([
            stdoutDone,
            new Promise<void>((r) => setTimeout(r, 50))
          ]).then(() => settleExit(code, signal))
        }
      })

      this.child.once('error', (err) => {
        this.stderrTail = (this.stderrTail + String(err)).slice(-1500)
        settleExit(-1, null)
      })
    })
  }

  get exited() {
    return this.exitPromise
  }

  get isAlive(): boolean {
    return !this.closedFlag && !this.exitedResolved && this.child.exitCode === null && this.child.signalCode === null
  }

  get hasWritableStdin(): boolean {
    return !!this.child.stdin && !this.child.stdin.destroyed && this.child.stdin.writable
  }

  private consumeChunk(chunk: string) {
    this.buffer += chunk
    let idx: number
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, idx)
      this.buffer = this.buffer.slice(idx + 1)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      this.processLine(line)
    }
  }

  private flushTrailingBuffer() {
    if (!this.buffer) return
    let line = this.buffer
    this.buffer = ''
    if (line.endsWith('\r')) line = line.slice(0, -1)
    this.processLine(line)
  }

  private processLine(line: string) {
    if (!line.trim()) return
    this.onWireActivity('stdout')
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
      if (!waiter && command) {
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
    this.onEvent(parsed)
  }

  write(payload: Record<string, unknown>): boolean {
    if (!this.hasWritableStdin) return false
    try {
      this.child.stdin!.write(JSON.stringify(payload) + '\n')
      return true
    } catch {
      return false
    }
  }

  request(command: string, fields: Record<string, unknown> = {}, timeoutMs = HANDSHAKE_TIMEOUT_MS): Promise<Record<string, unknown>> {
    if (!this.isAlive || !this.hasWritableStdin) {
      return Promise.reject(new Error(`Pi 进程不可用，无法执行 ${command}`))
    }
    const id = `req-${++this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Pi RPC ${command} 超时（${Math.round(timeoutMs / 1000)}s 无响应）`))
      }, timeoutMs)
      this.pending.set(id, { id, command, resolve, reject, timer })
      const sent = this.write({ id, type: command, ...fields })
      if (!sent) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new Error(`Pi stdin 写入失败，无法执行 ${command}`))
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
    try { this.child.stdin?.destroy() } catch {}
    try { this.child.stdout?.destroy() } catch {}
    try { this.child.stderr?.destroy() } catch {}
  }

  async kill(): Promise<KillProcessResult> {
    this.closedFlag = true
    this.rejectAllPending(new Error('Pi 会话已关闭'))
    const result = await killProcessTree(this.child)
    this.destroyStreams()
    return result
  }
}

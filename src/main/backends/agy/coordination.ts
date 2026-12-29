import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 与 CLI 默认落盘位置一致。brain 测试覆写和 --add-dir 都只影响各自的读取/挂载路径。 */
function providerKey(): string {
  let dir = path.resolve(os.homedir(), '.gemini', 'antigravity-cli')
  const suffix: string[] = []
  // 首次启动时目录可能还没建好，沿最近的存在目录解析符号链接和 Windows 联接。
  for (;;) {
    try {
      dir = path.join(fs.realpathSync.native(dir), ...suffix)
      break
    } catch {
      const parent = path.dirname(dir)
      if (parent === dir) {
        dir = path.join(dir, ...suffix)
        break
      }
      suffix.unshift(path.basename(dir))
      dir = parent
    }
  }
  return process.platform === 'win32' ? dir.toLowerCase() : dir
}

export interface AgyLease {
  bindSession: (sessionId: string) => boolean
  release: () => void
}

interface AgyProcess {
  parallel: boolean
  sessionId?: string
}

export class AgyProvider {
  private readonly active = new Set<AgyProcess>()
  private readonly waiting = new Set<() => void>()

  /** 同步检查并占位，覆盖从启动到实际退出的整个窗口。只有允许并发的不同会话能共存。 */
  tryAcquire(parallel = false, sessionId?: string): AgyLease | undefined {
    for (const other of this.active) {
      if (!parallel || !other.parallel || (sessionId && sessionId === other.sessionId)) return
    }
    const current = { parallel, sessionId }
    this.active.add(current)
    return {
      bindSession: (id) => {
        for (const other of this.active) {
          if (other !== current && other.sessionId === id) return false
        }
        current.sessionId = id
        return true
      },
      release: () => {
        if (!this.active.delete(current)) return
        for (const wake of this.waiting) wake()
      }
    }
  }

  /** 只等本次占用变化。复查冲突时沿用同一截止时间，避免领队等子单时形成循环等待。 */
  waitForRelease(signal: AbortSignal, deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const remaining = deadline - performance.now()
      const busy = () => new Error('agy 数据目录仍被其他进程占用，等待启动超时，请在其退出后重试')
      if (remaining <= 0) return reject(busy())
      const cleanup = () => {
        clearTimeout(timer)
        this.waiting.delete(wake)
        signal.removeEventListener('abort', cancel)
      }
      const wake = () => { cleanup(); resolve() }
      const cancel = () => { cleanup(); reject(signal.reason) }
      const timer = setTimeout(() => { cleanup(); reject(busy()) }, remaining)
      this.waiting.add(wake)
      signal.addEventListener('abort', cancel, { once: true })
    })
  }
}

// 同一 JS 线程的后端、目录探测和账号管理器共享，手工终端及其他进程仍能启动 agy。
const providersKey = Symbol.for('agentdeck.agyProviders')
const host = globalThis as Record<PropertyKey, unknown>
const providers = (host[providersKey] ??= new Map<string, AgyProvider>()) as Map<string, AgyProvider>

export function agyProvider(): AgyProvider {
  const key = providerKey()
  let provider = providers.get(key)
  if (!provider) {
    provider = new AgyProvider()
    providers.set(key, provider)
  }
  return provider
}

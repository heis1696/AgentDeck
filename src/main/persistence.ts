import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { types } from 'node:util'
import type { ExecutionOwner } from '../shared/types'

export interface ProcessIdentity {
  pid: number
  /** OS process creation identity, not a lease or an application timestamp. */
  instance: string
}

export type ProcessObservation = { state: 'alive' | 'dead' | 'unknown'; instance?: string }
export type ProcessProbe = (pid: number) => ProcessObservation
export type OwnerState = 'live' | 'dead' | 'unknown'
type LockKind = 'storage' | 'event'

export interface TransactionToken {
  readonly path: string
  readonly kind: LockKind
  readonly nonce: string
}

export type SynchronousAction<T, C = TransactionToken> = ((context: C) => T) & (T extends PromiseLike<unknown> ? never : unknown)

export function assertSynchronousAction(action: Function): void {
  if (types.isAsyncFunction(action) || Object.prototype.toString.call(action) === '[object AsyncFunction]') {
    throw new Error('Storage transactions must be synchronous')
  }
}

export function assertTransactionToken(token: TransactionToken): void {
  if (context.stack.at(-1)?.token !== token) throw new Error('Transaction token is no longer active')
}

type LockFrame = { token: TransactionToken }
type PersistenceContext = { stack: LockFrame[]; own?: ProcessIdentity }
const contextKey = Symbol.for('agentdeck.persistence.context.v1')
const globals = globalThis as typeof globalThis & { [contextKey]?: PersistenceContext }
const context = globals[contextKey] ??= { stack: [] }
const pause = new Int32Array(new SharedArrayBuffer(4))

function errorCode(error: unknown): string | undefined { return (error as NodeJS.ErrnoException)?.code }
/** 存储族共享的对象谓词（不含数组）。注意与 backends/cli-common 的 isJsonObject（JsonObject 窄化）同名不同型：此处按 Record 窄化，宽容度更高。 */
export function isJsonObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }

export function probeProcess(pid: number): ProcessObservation {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: 'unknown' }
  try { process.kill(pid, 0) }
  catch (error) { return { state: errorCode(error) === 'ESRCH' ? 'dead' : 'unknown' } }
  if (pid === process.pid && context.own) return { state: 'alive', instance: context.own.instance }
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z' || fields[0] === 'X') return { state: 'dead' }
      const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      if (!boot || !/^\d+$/.test(fields[19] ?? '')) return { state: 'unknown' }
      return { state: 'alive', instance: `${boot}:${fields[19]}` }
    }
    if (process.platform === 'win32') {
      const instance = execFileSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `[Console]::Write((Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks)`], {
        encoding: 'utf8', windowsHide: true, timeout: pid === process.pid ? 2000 : 750, stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
      return /^\d+$/.test(instance) ? { state: 'alive', instance } : { state: 'unknown' }
    }
    // A coarse ps timestamp cannot distinguish rapid PID reuse.
    return { state: 'unknown' }
  } catch {
    try { process.kill(pid, 0) }
    catch (error) { if (errorCode(error) === 'ESRCH') return { state: 'dead' } }
    return { state: 'unknown' }
  }
}

export function currentProcessIdentity(): ProcessIdentity {
  if (context.own) return { ...context.own }
  const observed = probeProcess(process.pid)
  if (observed.state !== 'alive' || !observed.instance) throw new Error(`Cannot determine strong process identity on ${process.platform}`)
  context.own = { pid: process.pid, instance: observed.instance }
  return { ...context.own }
}

export function createExecutionOwner(): ExecutionOwner {
  return { ...currentProcessIdentity(), token: randomUUID(), leaseExpiresAt: Date.now() + 30000 }
}

export function processOwnerState(owner: unknown, probe: ProcessProbe = probeProcess): OwnerState {
  if (!isJsonObject(owner) || !Number.isSafeInteger(owner.pid) || Number(owner.pid) <= 0 || typeof owner.instance !== 'string' || !owner.instance) return 'unknown'
  const validIdentity = (instance: string) => process.platform === 'win32'
    ? /^[1-9]\d{16,18}$/.test(instance)
    : process.platform === 'linux' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d+$/i.test(instance)
  if (!validIdentity(owner.instance)) return 'unknown'
  let observed: ProcessObservation
  try { observed = probe(Number(owner.pid)) } catch { return 'unknown' }
  if (observed.state === 'dead') return 'dead'
  if (observed.state !== 'alive' || !observed.instance || !validIdentity(observed.instance)) return 'unknown'
  return observed.instance === owner.instance ? 'live' : 'dead'
}

function removeEmptyDirectory(dir: string) {
  try { fs.rmdirSync(dir) }
  catch (error) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) throw error }
}

/** Never remove a directory recursively: a successor may already own it. */
function releaseOwner(dir: string, ownerFile: string) {
  try { fs.unlinkSync(path.join(dir, ownerFile)) }
  catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
  // 唯一的 owner 文件已移除，锁已释放。Windows 下另一进程可能仍打开该目录，
  // 或后继已占用它。空目录由下次获取锁时回收，避免把已提交的写入误报为失败。
  try { removeEmptyDirectory(dir) }
  catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(errorCode(error) ?? '')) throw error
  }
}

export interface FileLockOptions {
  kind?: LockKind
  timeoutMs?: number
  token?: TransactionToken
  probe?: ProcessProbe
}

/** Nonempty-directory publication and token-specific removal avoid stale-lock ABA. */
export function withFileLock<T>(lockPath: string, action: SynchronousAction<T>, options: FileLockOptions = {}): T {
  assertSynchronousAction(action)
  const kind = options.kind ?? 'storage'
  const top = context.stack.at(-1)?.token
  if (top?.kind === 'event' && kind === 'storage') throw new Error('Lock order violation: event -> storage')
  fs.mkdirSync(path.dirname(path.resolve(lockPath)), { recursive: true })
  const absolute = path.join(fs.realpathSync(path.dirname(path.resolve(lockPath))), path.basename(lockPath))
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const held = context.stack.find((frame) => frame.token.path === key)
  if (held) {
    if (options.token !== held.token || top !== held.token) throw new Error(`Explicit transaction token required for reentry: ${absolute}`)
    const result = action(held.token)
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Storage transactions must be synchronous')
    return result
  }
  if (options.token) throw new Error('Transaction token is not active for this lock')
  if (top && top.kind === kind) throw new Error(`Nested ${kind} locks are not allowed`)

  const identity = currentProcessIdentity()
  const nonce = randomUUID()
  const candidate = `${absolute}.${process.pid}.${nonce}.candidate`
  const ownerFile = `owner-${nonce}.json`
  const token: TransactionToken = Object.freeze({ path: key, kind, nonce })
  let acquired = false
  let entered = false
  fs.mkdirSync(candidate, { mode: 0o700 })
  try {
    fs.writeFileSync(path.join(candidate, ownerFile), JSON.stringify({ ...identity, nonce }), { flag: 'wx', mode: 0o600 })
    const started = performance.now()
    let lastOwnerState: OwnerState = 'unknown'
    const checkDeadline = () => {
      if (performance.now() - started >= (options.timeoutMs ?? 1000)) {
         throw new Error(`Timed out acquiring ${kind} lock: ${absolute} (owner ${lastOwnerState}; inspect ownership before manual cleanup)`)
      }
    }
    for (;;) {
      // Windows rename may replace a regular file with a directory. Legacy
      // file locks are a different protocol and must never be overwritten.
      try {
        const target = fs.lstatSync(absolute)
        if (!target.isDirectory() || target.isSymbolicLink()) {
          checkDeadline()
          Atomics.wait(pause, 0, 0, 5)
          continue
        }
      } catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
      try {
        fs.renameSync(candidate, absolute)
        acquired = true
        break
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EISDIR', 'ENOTDIR'].includes(errorCode(error) ?? '')) throw error
        checkDeadline()
        try {
          const names = fs.readdirSync(absolute)
          if (names.length === 0) {
            // No valid holder can publish an empty directory.
            removeEmptyDirectory(absolute)
            continue
          }
          if (names.length === 1 && /^owner-[0-9a-f-]{36}\.json$/.test(names[0])) {
            const ownerPath = path.join(absolute, names[0])
            let owner: unknown
            try { owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8')) } catch {}
            if (isJsonObject(owner) && owner.nonce === names[0].slice(6, -5)) {
              // Avoid an OS subprocess during ordinary short fsync contention.
              if (owner.pid === process.pid || performance.now() - started >= 50 || options.probe) {
                lastOwnerState = processOwnerState(owner, options.probe)
                if (lastOwnerState === 'dead') {
                  releaseOwner(absolute, names[0])
                  continue
                }
              }
            }
          }
        } catch (probeError) {
          if (errorCode(probeError) === 'ENOENT') continue
          // Legacy file locks and unrecognizable metadata fail closed.
          if (!['ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(probeError) ?? '')) throw probeError
        }
        Atomics.wait(pause, 0, 0, 5)
      }
    }
    context.stack.push({ token })
    entered = true
    const result = action(token)
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new Error('Storage transactions must be synchronous')
    return result
  } finally {
    if (entered) context.stack.pop()
    if (acquired) releaseOwner(absolute, ownerFile)
    else releaseOwner(candidate, ownerFile)
  }
}

export function withStorageTransaction<T>(userDataDir: string, action: SynchronousAction<T>, token?: TransactionToken): T {
  return withFileLock<T>(path.join(userDataDir, '.storage.lock'), action, { kind: 'storage', token })
}

/** Missing data is an initial state; corrupt JSON and access errors are not. */
export function readJsonFile<T>(file: string, fallback: T): T {
  let text: string
  try { text = fs.readFileSync(file, 'utf8') }
  catch (error) { if (errorCode(error) === 'ENOENT') return fallback; throw error }
  return JSON.parse(text) as T
}

/**
 * Windows 上 rename 会被瞬态占用挡住：目标文件或刚写完的 tmp 正被别的句柄读着（并发读取、
 * 杀毒 / 搜索索引器扫描新文件），报 EPERM / EACCES / EBUSY / ENOTEMPTY。这类占用几毫秒到几百
 * 毫秒就释放，短退避重试；重试用尽才把最后的错误原样抛出（目标文件自始至终没被动过，仍然有效）。
 * rename / retryDelaysMs 仅供 smoke 注入（模拟瞬态占用），生产路径走默认值。
 */
const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'])
const RENAME_RETRY_DELAYS_MS = [20, 50, 100, 200, 400]

export function replaceFileSync(
  temporary: string,
  file: string,
  options: { rename?: (from: string, to: string) => void; retryDelaysMs?: number[] } = {}
): void {
  const rename = options.rename ?? ((from, to) => fs.renameSync(from, to))
  const delays = options.retryDelaysMs ?? RENAME_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    try {
      rename(temporary, file)
      return
    } catch (error) {
      if (attempt >= delays.length || !TRANSIENT_RENAME_CODES.has(errorCode(error) ?? '')) throw error
      Atomics.wait(pause, 0, 0, delays[attempt])
    }
  }
}

/** The destination remains valid when write, fsync or rename fails.
 *  - `mode`：tmp 写入与改盘后的权限位；给了就 rename 后再 chmod 兜底（对抗 umask 抠位），不给则保持既有的 0600 默认、不做 chmod。
 *  - `compact`：大型索引文件使用紧凑 JSON 序列化，跳过缩进排版开销。 */
export function atomicWriteJson(file: string, value: unknown, options: { mode?: number; compact?: boolean } = {}): void {
  atomicWriteText(file, options.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2), options)
}

/** 原子写的文本通道：唯一 tmp + fsync + 带占用重试的改名。 */
export function atomicWriteText(file: string, text: string, options: { mode?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx', mode: options.mode ?? 0o600 })
    const fd = fs.openSync(temporary, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    replaceFileSync(temporary, file)
    if (options.mode !== undefined) fs.chmodSync(file, options.mode)
  } finally {
    // 改名成功后 tmp 已不存在（ENOENT 属正常）；改名失败且 tmp 仍被占用（删不掉）时不掩盖
    // 原始错误，稍后再清一次
    try { fs.unlinkSync(temporary) } catch (error) {
      const code = errorCode(error)
      if (code !== 'ENOENT' && !TRANSIENT_RENAME_CODES.has(code ?? '')) throw error
      if (code !== 'ENOENT') setTimeout(() => { try { fs.unlinkSync(temporary) } catch { /* 残留一个 .tmp，不影响目标文件 */ } }, 1_000).unref?.()
    }
  }
}

/**
 * 存档读不出来、调用方即将回退默认值时先留一份副本，避免下次保存把原内容盖掉。
 * 副本名取内容摘要：同一份坏文件反复启动只留一份。
 */
export function preserveUnreadableFile(file: string): string | null {
  try {
    const digest = createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8)
    const copy = `${file}.corrupt-${digest}`
    if (!fs.existsSync(copy)) fs.copyFileSync(file, copy)
    console.error(`[persistence] ${path.basename(file)} 无法读取，已保留副本 ${copy}`)
    return copy
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') console.error(`[persistence] ${path.basename(file)} 无法读取，副本也未能保留`, error)
    return null
  }
}

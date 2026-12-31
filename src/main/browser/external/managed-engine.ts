// 托管内核：下载锁定版本的 ungoogled-chromium 或 fingerprint-chromium，校验后解压安装。
// 两者的 chrome.exe 都没有数字签名，SHA-256 是唯一的完整性依据，任何路径都不得跳过校验。
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs, { promises as fsp } from 'node:fs'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ManagedEngineState, ManagedEngineStatus } from '../../../shared/browser/external'
import { systemFetch } from '../../net-fetch'

export interface EngineArchive {
  url: string
  bytes: number
  sha256: string
}

export interface EngineRelease {
  version: string
  tag: string
  archives: Partial<Record<string, EngineArchive>>
}

const TAG = '159.0.8154.112-1.1'
const BASE = `https://github.com/ungoogled-software/ungoogled-chromium-windows/releases/download/${TAG}`

const RELEASE: EngineRelease = {
  version: '159.0.8154.112',
  tag: TAG,
  archives: {
    x64: {
      url: `${BASE}/ungoogled-chromium_${TAG}_windows_x64.zip`,
      bytes: 207_526_857,
      sha256: '0605aabc71e05a580023bc660d07ba2bbc704c2605f641d955e35d01d27d311f'
    },
    arm64: {
      url: `${BASE}/ungoogled-chromium_${TAG}_windows_arm64.zip`,
      bytes: 201_147_091,
      sha256: '3feb8deafc9f39e442298d6bb44dc318afeade3728bd724b06ac7725613b0799'
    }
  }
}

const FINGERPRINT_TAG = '158.0.8127.107-1.1'

/** fingerprint-chromium：源码晚一版公开，158 目前只有编译好的程序。只有 x64 包 */
export const FINGERPRINT_RELEASE: EngineRelease = {
  version: '158.0.8127.107',
  tag: FINGERPRINT_TAG,
  archives: {
    x64: {
      url: `https://github.com/adryfish/fingerprint-chromium/releases/download/158.0.8127.107/ungoogled-chromium_${FINGERPRINT_TAG}_windows_x64.zip`,
      bytes: 219_185_550,
      sha256: 'c075b5a28cb07cf1729bd3d85768c8839b839b4202d70e50a030ac41b367056f'
    }
  }
}

/** 仅供测试注入；生产代码不传，也不从环境变量读取 */
export interface ManagedEngineDeps {
  release?: EngineRelease
  arch?: string
  fetch?: typeof systemFetch
  stallMs?: number
  retryDelaysMs?: number[]
  disposeMs?: number
}

export interface ManagedEngine {
  status(): ManagedEngineStatus
  /** 核对完成标记与 chrome.exe，返回其路径 */
  resolve(): Promise<string>
  install(): void
  cancelInstall(): Promise<void>
  remove(): Promise<void>
  dispose(): Promise<void>
}

interface Marker {
  schema: 1
  archiveSha256: string
  exeBytes: number
  exeSha256: string
}

/** message 直接展示给用户，不得含路径和网址 */
class EngineError extends Error {
  constructor(message: string, readonly retryable = false) { super(message) }
}

const MARKER = '.agentdeck-engine.json'
const EXE = 'chrome.exe'
/** 本模块在 managedDir 内创建的全部条目（两种内核各用一个 managedDir，目录名沿用发布包的 ungoogled 前缀）：版本目录、.part 下载、.tmp-* 解压目录、.old-* 待删目录 */
const OWN_ENTRY = /^ungoogled-\d+(?:\.\d+){3}-\d+(?:\.\d+)*-(?:x64|arm64)(\.part|\.tmp-[0-9a-f]+|\.old-[0-9a-f]+)?$/
const CHECKSUM_ERROR = '下载的文件校验不通过，已删除'
const BUSY_ERROR = '内核文件正在使用，请关闭相关窗口后重试'

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
const suffix = () => crypto.randomBytes(6).toString('hex')

/** 刚写完的文件常被杀毒软件短暂占用，改名需要重试 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fsp.rename(from, to)
    } catch (error) {
      if (attempt >= 9 || !['EPERM', 'EACCES', 'EBUSY'].includes(errorCode(error) ?? '')) throw error
      await sleep(200)
    }
  }
}

/** rm 对符号链接和目录联接只删链接本身，不进入目标 */
const removeTree = (target: string) => fsp.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })

async function hashFile(file: string, signal?: AbortSignal): Promise<{ bytes: number; sha256: string }> {
  const handle = await fsp.open(file, 'r')
  try {
    const hash = crypto.createHash('sha256')
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let bytes = 0
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) return { bytes, sha256: hash.digest('hex') }
      hash.update(buffer.subarray(0, bytesRead))
      bytes += bytesRead
    }
  } finally {
    await handle.close()
  }
}

/** signal 中止时立即拒绝，不依赖底层请求响应中止 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function extract(archiveName: string, target: string, signal: AbortSignal): Promise<void> {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new EngineError('找不到系统解压工具，无法安装')
  const tar = path.join(systemRoot, 'System32', 'tar.exe')
  signal.throwIfAborted()
  // 参数只含 ASCII 相对路径：目录可能带中文用户名，而 tar.exe 按系统代码页解析参数
  const child = spawn(tar, ['-xf', `../${archiveName}`, '--strip-components', '1'], {
    cwd: target, shell: false, windowsHide: true, stdio: 'ignore'
  })
  const kill = () => { child.kill() }
  signal.addEventListener('abort', kill, { once: true })
  try {
    const code = await new Promise<number | null>((resolve) => {
      child.once('error', () => { if (child.pid === undefined) resolve(null) })
      child.once('close', resolve)
    })
    signal.throwIfAborted()
    if (code !== 0) throw new EngineError('解压失败，请检查磁盘空间后重试')
  } finally {
    signal.removeEventListener('abort', kill)
  }
}

export function createManagedEngine(
  options: { managedDir: string; onChange: () => void; release?: EngineRelease },
  deps: ManagedEngineDeps = {}
): ManagedEngine {
  const release = deps.release ?? options.release ?? RELEASE
  const arch = deps.arch ?? process.arch
  const archive = release.archives[arch]
  const fetchFile = deps.fetch ?? systemFetch
  const stallMs = deps.stallMs ?? 30_000
  const retryDelays = deps.retryDelaysMs ?? [1_000, 2_000, 4_000, 8_000]

  const root = options.managedDir
  const versionName = `ungoogled-${release.tag}-${arch}`
  const versionDir = path.join(root, versionName)
  const exePath = path.join(versionDir, EXE)
  const partName = `${versionName}.part`
  const partPath = path.join(root, partName)

  let status = makeStatus(readMarker() ? 'ready' : 'absent')
  let current: AbortController | null = null
  let removing = 0
  let disposing: Promise<void> | undefined
  // 所有改动磁盘的操作依次执行：取消后立即重装时，新任务等旧任务释放句柄后才开始
  let tail: Promise<unknown> = sweep(status.state === 'ready').catch(() => {})

  function makeStatus(state: ManagedEngineState, extra: Partial<ManagedEngineStatus> = {}): ManagedEngineStatus {
    return { supported: !!archive, state, version: release.version, downloadBytes: archive?.bytes ?? 0, ...extra }
  }

  function setStatus(state: ManagedEngineState, extra?: Partial<ManagedEngineStatus>): void {
    status = makeStatus(state, extra)
    if (!disposing) options.onChange()
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = tail.then(task)
    tail = result.catch(() => {})
    return result
  }

  function isRealDir(target: string): boolean {
    try { return fs.lstatSync(target).isDirectory() } catch { return false }
  }

  /** 标记有效且 chrome.exe 大小相符才返回；只读元数据，开销很小 */
  function readMarker(): Marker | null {
    if (!archive || !isRealDir(root) || !isRealDir(versionDir)) return null
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(versionDir, MARKER), 'utf8')) as Marker
      const exe = fs.lstatSync(exePath)
      const valid = marker.schema === 1 && marker.archiveSha256 === archive.sha256 && exe.isFile() && exe.size === marker.exeBytes
      return valid ? marker : null
    } catch {
      return null
    }
  }

  async function verifyInstalled(): Promise<boolean> {
    const marker = readMarker()
    return !!marker && (await hashFile(exePath)).sha256 === marker.exeSha256
  }

  /** 版本目录先改名再删：被占用时改名失败，原目录保持完整；改名后就不会再被当成可用内核 */
  async function discard(name: string): Promise<void> {
    const match = OWN_ENTRY.exec(name)
    if (!match || !isRealDir(root)) return
    let target = path.join(root, name)
    if (!match[1]) {
      const old = `${target}.old-${suffix()}`
      try {
        await renameWithRetry(target, old)
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return
        throw error
      }
      target = old
    }
    await removeTree(target)
  }

  async function ownEntries(): Promise<string[]> {
    if (!isRealDir(root)) return []
    return (await fsp.readdir(root)).filter((name) => OWN_ENTRY.test(name))
  }

  /** 清理解压和删除的半成品；当前版本就绪时连同旧版本和下载残件一起清理。失败留给下次 */
  async function sweep(ready: boolean): Promise<void> {
    for (const name of await ownEntries()) {
      if (ready ? name !== versionName : /\.(tmp|old)-/.test(name)) await discard(name).catch(() => {})
    }
  }

  async function partSize(): Promise<number> {
    const stat = await fsp.lstat(partPath).catch(() => null)
    if (!stat) return 0
    if (stat.isFile() && stat.size <= archive!.bytes) return stat.size
    await removeTree(partPath)
    return 0
  }

  async function downloadOnce(jobSignal: AbortSignal, onProgress: (bytes: number) => void): Promise<void> {
    const { url, bytes } = archive!
    let received = await partSize()
    onProgress(received)
    if (received === bytes) return

    const controller = new AbortController()
    const { signal } = controller
    const onJobAbort = () => controller.abort(jobSignal.reason)
    jobSignal.throwIfAborted()
    jobSignal.addEventListener('abort', onJobAbort, { once: true })
    const stalled = () => controller.abort(new EngineError('下载长时间没有进展，请检查网络后重试', true))
    let idle = setTimeout(stalled, stallMs)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      const pending = fetchFile(url, {
        signal, redirect: 'follow', cache: 'no-store', headers: received ? { range: `bytes=${received}-` } : {}
      })
      const response = await abortable(pending, signal)
      if (response.status === 416 && received) {
        await removeTree(partPath)
        throw new EngineError('续传失败，请重新下载', true)
      }
      if (response.status !== 200 && response.status !== 206) {
        const retryable = response.status >= 500 || response.status === 408 || response.status === 429
        throw new EngineError(`下载服务器返回错误（HTTP ${response.status}）`, retryable)
      }
      if (response.status === 206) {
        const range = /^bytes (\d+)-\d+\/(\d+|\*)$/i.exec(response.headers.get('content-range') ?? '')
        if (!received || !range || Number(range[1]) !== received || (range[2] !== '*' && Number(range[2]) !== bytes)) {
          await removeTree(partPath)
          throw new EngineError('续传失败，请重新下载', true)
        }
      } else {
        // 网络登录页等会以 200 返回无关内容，写盘前拦下，保住已有的续传进度
        const length = response.headers.get('content-length')
        const html = /^text\/html/i.test(response.headers.get('content-type') ?? '')
        if (html || (length && !response.headers.get('content-encoding') && Number(length) !== bytes)) {
          throw new EngineError('下载到的内容不是预期的文件，请检查网络或代理后重试')
        }
        received = 0
        onProgress(0)
      }
      if (!response.body) throw new EngineError('下载中断，请重试', true)
      reader = response.body.getReader()
      const handle = await fsp.open(partPath, received ? 'a' : 'w')
      let oversized = false
      try {
        for (;;) {
          const { done, value } = await abortable(reader.read(), signal)
          if (done) break
          clearTimeout(idle)
          if (received + value.byteLength > bytes) {
            oversized = true
            break
          }
          await handle.writeFile(value)
          received += value.byteLength
          onProgress(received)
          idle = setTimeout(stalled, stallMs)
        }
      } finally {
        await handle.close()
      }
      if (oversized) {
        await removeTree(partPath)
        throw new EngineError(CHECKSUM_ERROR)
      }
      if (received < bytes) throw new EngineError('下载中断，请重试', true)
    } finally {
      clearTimeout(idle)
      jobSignal.removeEventListener('abort', onJobAbort)
      void reader?.cancel().catch(() => {})
      controller.abort()
    }
  }

  async function download(signal: AbortSignal, onProgress: (bytes: number) => void): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await downloadOnce(signal, onProgress)
      } catch (error) {
        signal.throwIfAborted()
        if (errorCode(error) === 'ENOSPC') throw error
        if (error instanceof EngineError && !error.retryable) throw error
        if (attempt >= retryDelays.length) {
          throw error instanceof EngineError ? error : new EngineError('下载失败，请检查网络或代理后重试')
        }
      }
      await sleep(retryDelays[attempt], undefined, { signal })
    }
  }

  async function runInstall(job: AbortController): Promise<void> {
    const { signal } = job
    const update = (state: ManagedEngineState, extra?: Partial<ManagedEngineStatus>) => {
      if (current === job) setStatus(state, extra)
    }
    const finish = () => {
      if (current !== job) return
      current = null
      setStatus('ready')
    }
    let tmpName: string | undefined
    let ownsVersionDir = false
    try {
      signal.throwIfAborted()
      if (await verifyInstalled().catch(() => false)) return finish()
      await fsp.mkdir(root, { recursive: true })
      if (!isRealDir(root)) throw new EngineError('内核目录不可用，请检查后重试')
      await sweep(false)
      await discard(versionName).catch(() => { throw new EngineError(BUSY_ERROR) })

      await download(signal, (receivedBytes) => update('downloading', { receivedBytes }))

      update('verifying')
      const actual = await hashFile(partPath, signal)
      if (actual.bytes !== archive!.bytes || actual.sha256 !== archive!.sha256) {
        await removeTree(partPath)
        throw new EngineError(CHECKSUM_ERROR)
      }

      update('extracting')
      tmpName = `${versionName}.tmp-${suffix()}`
      const tmpDir = path.join(root, tmpName)
      await fsp.mkdir(tmpDir)
      await extract(partName, tmpDir, signal)
      const exe = await fsp.lstat(path.join(tmpDir, EXE)).catch(() => null)
      if (!exe?.isFile()) throw new EngineError('安装包内容不完整，请重新下载')
      const exeHash = await hashFile(path.join(tmpDir, EXE), signal)
      signal.throwIfAborted()
      await renameWithRetry(tmpDir, versionDir)
      ownsVersionDir = true

      const marker: Marker = { schema: 1, archiveSha256: archive!.sha256, exeBytes: exeHash.bytes, exeSha256: exeHash.sha256 }
      const markerPath = path.join(versionDir, MARKER)
      await fsp.writeFile(`${markerPath}.tmp`, JSON.stringify(marker), { flush: true })
      signal.throwIfAborted()
      await renameWithRetry(`${markerPath}.tmp`, markerPath)
      ownsVersionDir = false
      finish()
      await sweep(true).catch(() => {})
    } catch (error) {
      if (ownsVersionDir) await discard(versionName).catch(() => {})
      if (tmpName) await discard(tmpName).catch(() => {})
      if (current !== job) return
      current = null
      const message = error instanceof EngineError ? error.message
        : errorCode(error) === 'ENOSPC' ? '磁盘空间不足，请清理后重试' : '安装失败，请稍后重试'
      setStatus('failed', { error: message })
    }
  }

  async function cancelInstall(): Promise<void> {
    const job = current
    if (job) {
      current = null
      setStatus('absent')
      job.abort(new EngineError('已取消'))
    }
    await tail
    // 取消时安装可能恰好完成，以磁盘为准
    if (job && !current && status.state === 'absent' && readMarker()) setStatus('ready')
  }

  return {
    status: () => ({ ...status }),

    async resolve() {
      if (!archive) throw new Error('当前系统架构没有可用的内核')
      if (removing) throw new Error('内核正在删除')
      const before = status
      if (before.state === 'failed') throw new Error(before.error ?? '内核不可用，请重新下载')
      if (before.state === 'absent') throw new Error('内核尚未下载')
      if (before.state !== 'ready') throw new Error('内核正在安装，请稍后再试')
      let valid: boolean
      try {
        valid = await verifyInstalled()
      } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw new Error('暂时无法读取内核文件，请稍后重试')
        valid = false
      }
      if (status !== before || removing) throw new Error('内核状态已变化，请重试')
      if (valid) return exePath
      const message = '内核文件缺失或已被改动，请重新下载'
      setStatus('failed', { error: message })
      throw new Error(message)
    },

    install() {
      if (!archive) throw new Error('当前系统架构没有可用的内核')
      if (disposing) throw new Error('AgentDeck 正在退出')
      if (current || (status.state === 'ready' && !removing)) return
      const job = new AbortController()
      current = job
      setStatus('downloading', { receivedBytes: 0 })
      void enqueue(() => runInstall(job))
    },

    cancelInstall,

    async remove() {
      if (disposing) throw new Error('AgentDeck 正在退出')
      removing++
      try {
        const cancelled = cancelInstall()
        await enqueue(async () => {
          try {
            await discard(versionName)
            for (const name of await ownEntries()) await discard(name)
          } catch {
            throw new Error(BUSY_ERROR)
          } finally {
            if (!current) setStatus(readMarker() ? 'ready' : 'absent')
          }
        })
        await cancelled
      } finally {
        removing--
      }
    },

    dispose() {
      disposing ??= (async () => {
        // 先让 disposing 赋值完成，再取消，避免退出期间继续广播
        await Promise.resolve()
        const timeout = new AbortController()
        await Promise.race([
          cancelInstall().catch(() => {}),
          sleep(deps.disposeMs ?? 5_000, undefined, { signal: timeout.signal }).catch(() => {})
        ])
        timeout.abort()
      })()
      return disposing
    }
  }
}

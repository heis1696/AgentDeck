import { agyParallel } from '../../../shared/platform-support'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectCliPath, resolveCli, type ResolvedCli } from '../cli-locator'
import { cliExecutionEnv } from '../cli-common'
import { agyProvider, type AgyLease, type AgyProvider } from './coordination'

/**
 * 解析 agy 可执行文件：优先 PATH（支持测试伪装与常规安装），
 * 找不到时兜底检查官方安装脚本默认落点（Windows: %LOCALAPPDATA%\agy\bin\agy.exe；
 * POSIX: ~/.local/bin/agy），避免 Electron 先于安装启动、未继承新 PATH 时误报未安装。
 * 官方落点必须是普通文件：目录伪装不当作可执行文件。
 */
export function resolveAgy(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const onPath = resolveCli('agy')
  if (onPath) return onPath
  if (options?.disableFallback || process.env.AGENTDECK_AGY_DISABLE_FALLBACK === '1') return null
  const candidate = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : path.join(os.homedir(), '.local', 'bin', 'agy')
  const result = inspectCliPath(candidate)
  return 'command' in result ? { command: result.command, prefixArgs: result.prefixArgs, origin: candidate } : null
}

interface AgyVersion {
  major: number
  minor: number
  patch: number
}

interface AgyVersionFact {
  probe: { ok: boolean; detail: string }
  version: AgyVersion | null
}

export function parseAgyVersion(stdout: string): AgyVersion | null {
  const match = /^(?:(?:agy|antigravity(?: cli)?)\s+)?(?:version[:\s]+)?v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[\w.-]+)?$/i.exec(stdout.trim())
  if (!match) return null
  const [major, minor, patch] = match.slice(1).map(Number)
  if (![major, minor, patch].every(Number.isSafeInteger)) return null
  return { major, minor, patch }
}

function versionText(version: AgyVersion | null) {
  return version ? [version.major, version.minor, version.patch].join('.') : undefined
}

/** 仅作排队提示。真正启动仍核对路径、文件版本和目录租约。 */
let latest: { file: string; key: string; version?: string } | undefined
export function agySchedulingVersion(): string | undefined {
  if (!latest) return
  const cli = resolveAgy()
  const stamp = cli && executableStamp(cli)
  if (stamp && stamp.file === latest.file && stamp.key === latest.key) return latest.version
}

/** POSIX 软链接由 realpath 解析。已知 exec 包装追到脚本，动态目标按未知版本处理。 */
function posixScript(file: string, size: number): string | null | undefined {
  if (process.platform === 'win32' || size > 64 * 1024) return
  const text = fs.readFileSync(file, 'utf8')
  if (!/^#![^\n]*\b(?:ba|da|z)?sh\b/.test(text)) return
  if (!/^\s*exec\s+/m.test(text)) return
  const match = /^\s*exec\s+(?:(?:node|"\$basedir\/node")\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"']+))\s+"\$@"\s*$/m.exec(text)
  const target = match?.[1] ?? match?.[2] ?? match?.[3]
  if (!target) return null
  const script = target.replace(/^\$basedir\//, path.dirname(file) + '/')
  return path.isAbsolute(script) ? fs.realpathSync.native(script) : null
}

function executableStamp(cli: ResolvedCli): { file: string; key: string } | undefined {
  try {
    // .cmd 解析为 node + prefixArgs[0] 时，脚本才是 agy 本体。原生 exe 和软链接也走真实路径。
    const entry = fs.realpathSync.native(cli.prefixArgs[0] ?? cli.command)
    const script = posixScript(entry, fs.statSync(entry).size)
    if (script === null) return
    const files = new Set([entry, script ?? entry, fs.realpathSync.native(cli.command)])
    const key = JSON.stringify([...files].map((file) => {
      const { size, mtimeMs } = fs.statSync(file)
      return [file, size, mtimeMs]
    }))
    return { file: script ?? entry, key }
  } catch {
    return undefined
  }
}

const versionCache = new Map<string, { key: string; result: Promise<AgyVersionFact> }>()

/** 一次性读命令的回调可能早于 close（例如超时或输出溢出），占用由子进程关闭事件归还。 */
function readCli(cli: ResolvedCli, arg: '--version' | 'models', lease: AgyLease): Promise<{ stdout: string; error?: string }> {
  return new Promise((resolve) => {
    try {
      const child = execFile(cli.command, [...cli.prefixArgs, arg], { timeout: 15_000, killSignal: 'SIGKILL', windowsHide: true, env: cliExecutionEnv(cli.command) }, (err, stdout) => {
        resolve(err ? { stdout: '', error: String(err.message).slice(0, 120) } : { stdout })
      })
      child.once('close', lease.release)
      child.stdin?.on('error', () => {})
      child.stdin?.end()
    } catch (err) {
      lease.release()
      resolve({ stdout: '', error: String(err).slice(0, 120) })
    }
  })
}

function versionFact(cli: ResolvedCli, provider: AgyProvider): Promise<AgyVersionFact> | undefined {
  const stamp = executableStamp(cli)
  const cached = stamp && versionCache.get(stamp.file)
  if (stamp && cached && cached.key === stamp.key) {
    if (latest?.key !== stamp.key) void cached.result.then(fact => { latest = { ...stamp, version: versionText(fact.version) } })
    return cached.result
  }
  const lease = provider.tryAcquire()
  if (!lease) return
  const result = readCli(cli, '--version', lease).then(({ stdout, error }): AgyVersionFact => {
    if (error) return { probe: { ok: false, detail: error }, version: null }
    const ver = stdout.trim().split('\n')[0]?.slice(0, 60) ?? ''
    const version = stamp && executableStamp(cli)?.key === stamp.key ? parseAgyVersion(stdout) : null
    return { probe: { ok: true, detail: ver ? `agy ${ver}` : 'agy' }, version }
  })
  if (stamp) {
    versionCache.set(stamp.file, { key: stamp.key, result })
    void result.then(({ probe, version }) => {
      if (versionCache.get(stamp.file)?.result === result) latest = { ...stamp, version: versionText(version) }
      if (!probe.ok && versionCache.get(stamp.file)?.result === result) versionCache.delete(stamp.file)
    })
  }
  return result
}

export async function probeAgy(): Promise<{ ok: boolean; detail: string }> {
  const cli = resolveAgy()
  if (!cli) return { ok: false, detail: 'PATH 或默认安装路径上找不到 agy' }
  const pending = versionFact(cli, agyProvider())
  if (!pending) return { ok: false, detail: 'agy 数据目录使用中，请稍后重试探测' }
  return { ...(await pending).probe }
}

/** 等待可取消，共用的版本探测仍由自己的进程退出事件收口。 */
async function waitForVersion(pending: Promise<AgyVersionFact>, signal: AbortSignal): Promise<AgyVersionFact> {
  let cancel!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason)
    signal.addEventListener('abort', cancel, { once: true })
  })
  try {
    return await Promise.race([pending, cancelled])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

export async function acquireAgyTurn(cli: ResolvedCli, sessionId: string | undefined, signal: AbortSignal, idleTimeoutMs?: number): Promise<AgyLease> {
  const provider = agyProvider()
  const deadline = performance.now() + Math.min(5_000, idleTimeoutMs ?? 5_000)
  for (;;) {
    signal.throwIfAborted()
    const pending = versionFact(cli, provider)
    if (pending) {
      const fact = await waitForVersion(pending, signal)
      signal.throwIfAborted()
      const lease = provider.tryAcquire(agyParallel(process.platform, versionText(fact.version)), sessionId)
      if (lease) return lease
    }
    await provider.waitForRelease(signal, deadline)
  }
}

/** 解析 `agy models` 的 stdout（每行 `<slug>\t<Display Name>`）为去重后的模型 slug 列表 */
export function parseAgyModelsOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const slug = line.split('\t')[0]?.trim() ?? ''
    if (!slug || /\s/.test(slug) || slug.endsWith(':')) continue
    if (seen.has(slug)) continue
    seen.add(slug)
    models.push(slug)
  }
  return models
}

/** 目录忙时立即走现有空目录回退，后台模型发现不排队。 */
export async function listAgyModels(): Promise<{ models: string[] }> {
  const cli = resolveAgy()
  if (!cli) return { models: [] }
  const lease = agyProvider().tryAcquire()
  if (!lease) return { models: [] }
  const { stdout } = await readCli(cli, 'models', lease)
  return { models: parseAgyModelsOutput(stdout) }
}

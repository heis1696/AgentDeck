import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type ClaudePidDomain = 'win32' | 'darwin' | 'linux'

export type ClaudeProcessProbeResult =
  | { state: 'alive'; startedAtSec?: number }
  | { state: 'dead' }
  | { state: 'unknown' }

export type ClaudeProcessProbe = (pid: number, signal?: AbortSignal) => Promise<ClaudeProcessProbeResult>

export type SafeClaudeRegistryFileResult =
  | { kind: 'ok'; filePath: string; content: string; size: number; mtimeMs: number }
  | { kind: 'missing' }
  | { kind: 'suspicious'; filePath: string; reason: string }
  | { kind: 'unreadable'; filePath: string; reason: string }

export const MAX_CLAUDE_REGISTRY_BYTES = 64 * 1024
const MAX_PROC_STAT_BYTES = 64 * 1024
const PROBE_TIMEOUT_MS = 2_000
const WINDOWS_DOTNET_EPOCH_TICKS = 621_355_968_000_000_000n
const WINDOWS_TICKS_PER_SECOND = 10_000_000n
const MONTHS: Readonly<Record<string, number>> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11
}
const CTIME_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?Z$/

let cachedLinuxClkTck: number | undefined

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

/** 当前运行平台的 PID 域（与 Node `process.platform` 及 Claude Code `pidDomain` 对齐） */
export function currentPidDomain(platform: NodeJS.Platform = process.platform): string {
  return platform
}

/** 解析 UTC 时间戳字符串（C ctime/asctime 或显式 Z 的 ISO-8601）为 Unix 秒；格式不明确或越界返回 undefined */
export function parseUtcTimestampSec(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (!text) return undefined

  const ctime = CTIME_RE.exec(text)
  if (ctime) {
    const month = MONTHS[ctime[1]]
    const day = Number.parseInt(ctime[2], 10)
    const hour = Number.parseInt(ctime[3], 10)
    const minute = Number.parseInt(ctime[4], 10)
    const second = Number.parseInt(ctime[5], 10)
    const year = Number.parseInt(ctime[6], 10)
    return validatedUtcSeconds(year, month, day, hour, minute, second)
  }

  const iso = ISO_UTC_RE.exec(text)
  if (iso) {
    const year = Number.parseInt(iso[1], 10)
    const month = Number.parseInt(iso[2], 10) - 1
    const day = Number.parseInt(iso[3], 10)
    const hour = Number.parseInt(iso[4], 10)
    const minute = Number.parseInt(iso[5], 10)
    const second = Number.parseInt(iso[6], 10)
    return validatedUtcSeconds(year, month, day, hour, minute, second)
  }

  return undefined
}

function validatedUtcSeconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number
): number | undefined {
  if (
    year < 1970 || month < 0 || month > 11 ||
    day < 1 || day > 31 || hour < 0 || hour > 23 ||
    minute < 0 || minute > 59 || second < 0 || second > 59
  ) {
    return undefined
  }
  const ms = Date.UTC(year, month, day, hour, minute, second)
  const check = new Date(ms)
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return undefined
  }
  return Math.floor(ms / 1000)
}

function isValidPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 2_147_483_647
}

function checkSignalZero(pid: number): 'alive' | 'dead' | 'unknown' {
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    return errorCode(error) === 'ESRCH' ? 'dead' : 'unknown'
  }
}

function resolvePowerShellExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR
  if (sysRoot) {
    const candidate = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return 'powershell.exe'
}

function execFileText(
  file: string,
  args: readonly string[],
  opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<string | null> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve(null)
      return
    }
    execFile(file, [...args], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: opts.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxBuffer: 16 * 1024,
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.signal ? { signal: opts.signal } : {})
    }, (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      resolve(stdout)
    })
  })
}

async function probeWindowsProcess(pid: number, signal?: AbortSignal): Promise<ClaudeProcessProbeResult> {
  const script = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.HasExited) { [Console]::Write('EXITED') } else { [Console]::Write($p.StartTime.ToUniversalTime().Ticks) } } catch { [Console]::Write('ERR') }`
  const stdout = await execFileText(
    resolvePowerShellExe(),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { signal }
  )
  if (stdout === null) {
    return checkSignalZero(pid) === 'dead' ? { state: 'dead' } : { state: 'unknown' }
  }
  const trimmed = stdout.trim()
  if (trimmed === 'EXITED') return { state: 'dead' }
  if (/^\d{17,20}$/.test(trimmed)) {
    try {
      const ticks = BigInt(trimmed)
      if (ticks >= WINDOWS_DOTNET_EPOCH_TICKS) {
        const unixSec = Number((ticks - WINDOWS_DOTNET_EPOCH_TICKS) / WINDOWS_TICKS_PER_SECOND)
        if (Number.isSafeInteger(unixSec) && unixSec >= 0) {
          return { state: 'alive', startedAtSec: unixSec }
        }
      }
    } catch {}
  }
  return checkSignalZero(pid) === 'dead' ? { state: 'dead' } : { state: 'unknown' }
}

function readBoundedTextFile(filePath: string, maxBytes: number): string | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY)
    const buf = Buffer.allocUnsafe(maxBytes + 1)
    let total = 0
    while (total <= maxBytes) {
      const read = fs.readSync(fd, buf, total, maxBytes + 1 - total, null)
      if (read <= 0) break
      total += read
    }
    if (total === 0 || total > maxBytes) return null
    return buf.subarray(0, total).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

async function resolveLinuxClkTck(signal?: AbortSignal): Promise<number> {
  if (cachedLinuxClkTck !== undefined) return cachedLinuxClkTck
  const raw = await execFileText('getconf', ['CLK_TCK'], { signal, timeoutMs: 1_000 })
  const parsed = raw ? Number.parseInt(raw.trim(), 10) : Number.NaN
  cachedLinuxClkTck = Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 10_000 ? parsed : 100
  return cachedLinuxClkTck
}

async function probeLinuxProcess(pid: number, signal?: AbortSignal): Promise<ClaudeProcessProbeResult> {
  const stat = readBoundedTextFile(`/proc/${pid}/stat`, MAX_PROC_STAT_BYTES)
  if (!stat) return checkSignalZero(pid) === 'dead' ? { state: 'dead' } : { state: 'unknown' }
  const closeParen = stat.lastIndexOf(')')
  if (closeParen < 0) return { state: 'unknown' }
  const after = stat.slice(closeParen + 2).trim().split(/\s+/)
  if (after[0] === 'Z' || after[0] === 'X') return { state: 'dead' }
  const startTicksStr = after[19]
  if (!startTicksStr || !/^\d+$/.test(startTicksStr)) return { state: 'alive' }

  const procStat = readBoundedTextFile('/proc/stat', MAX_PROC_STAT_BYTES)
  const btimeMatch = procStat ? /^btime\s+(\d+)$/m.exec(procStat) : null
  if (!btimeMatch) return { state: 'alive' }
  const btimeSec = Number.parseInt(btimeMatch[1], 10)
  const startTicks = Number.parseInt(startTicksStr, 10)
  if (!Number.isSafeInteger(btimeSec) || !Number.isSafeInteger(startTicks)) return { state: 'alive' }
  const clkTck = await resolveLinuxClkTck(signal)
  return { state: 'alive', startedAtSec: btimeSec + Math.floor(startTicks / clkTck) }
}

async function probeDarwinProcess(pid: number, signal?: AbortSignal): Promise<ClaudeProcessProbeResult> {
  const stdout = await execFileText(
    '/bin/ps',
    ['-o', 'stat=,lstart=', '-p', String(pid)],
    { env: { ...process.env, TZ: 'UTC' }, signal }
  )
  if (stdout === null) return checkSignalZero(pid) === 'dead' ? { state: 'dead' } : { state: 'unknown' }
  const line = stdout.trim()
  if (!line) return checkSignalZero(pid) === 'dead' ? { state: 'dead' } : { state: 'unknown' }
  const match = /^(\S+)\s+(.+)$/.exec(line)
  if (!match) return { state: 'unknown' }
  if (match[1].startsWith('Z')) return { state: 'dead' }
  const startedAtSec = parseUtcTimestampSec(match[2])
  return startedAtSec !== undefined ? { state: 'alive', startedAtSec } : { state: 'alive' }
}

/** 跨平台探测目标 PID 存活状态与进程启动时间（Unix 秒）；权限不足或无法验证一律降级为 unknown */
export async function probeClaudeProcess(pid: number, signal?: AbortSignal): Promise<ClaudeProcessProbeResult> {
  if (!isValidPid(pid) || signal?.aborted) return { state: 'unknown' }
  const liveness = checkSignalZero(pid)
  if (liveness === 'dead') return { state: 'dead' }
  if (liveness === 'unknown') return { state: 'unknown' }

  if (process.platform === 'win32') return probeWindowsProcess(pid, signal)
  if (process.platform === 'linux') return probeLinuxProcess(pid, signal)
  if (process.platform === 'darwin') return probeDarwinProcess(pid, signal)
  return { state: 'alive' }
}

/** 解析 Claude Code 配置根目录候选（严禁硬编码真实用户路径，优先遵守环境变量隔离） */
export function resolveClaudeConfigHomes(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const explicit = env.CLAUDE_CONFIG_DIR?.trim()
  if (explicit) {
    return path.isAbsolute(explicit) ? [path.resolve(explicit)] : []
  }
  const home = (platform === 'win32'
    ? env.USERPROFILE?.trim() || env.HOME?.trim()
    : env.HOME?.trim() || env.USERPROFILE?.trim()) || os.homedir()
  if (!home || !path.isAbsolute(home)) return []
  const resolvedHome = path.resolve(home)
  const homes = [path.join(resolvedHome, '.claude')]
  if (platform !== 'win32') {
    homes.push(path.join(resolvedHome, '.config', 'claude'))
  }
  return homes
}

function lstatSafe(targetPath: string): { stat?: fs.Stats; missing?: boolean; error?: string } {
  try {
    return { stat: fs.lstatSync(targetPath) }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return { missing: true }
    return { error: code || 'lstat_failed' }
  }
}

/**
 * 有界且防链接跟随读取 `<configHome>/sessions/<pid>.json`：
 * - 拒绝非正整数 PID、相对 configHome、文件名漂移；
 * - 拒绝符号链接、Windows 目录联接（lstat + realpathSync.native + O_NOFOLLOW + fstat inode 校验）；
 * - 读取上限默认 64 KiB，防止大文件或 FIFO/设备节点阻塞主进程。
 */
export function safeReadClaudeSessionFile(
  configHome: string,
  pid: number,
  maxBytes: number = MAX_CLAUDE_REGISTRY_BYTES
): SafeClaudeRegistryFileResult {
  if (!isValidPid(pid) || !configHome || !path.isAbsolute(configHome) || configHome.includes('\0')) {
    return { kind: 'missing' }
  }
  const resolvedHome = path.resolve(configHome)
  const homeStat = lstatSafe(resolvedHome)
  if (homeStat.missing) return { kind: 'missing' }
  if (homeStat.error || !homeStat.stat) return { kind: 'unreadable', filePath: resolvedHome, reason: homeStat.error ?? 'unreadable-home' }
  if (homeStat.stat.isSymbolicLink() || !homeStat.stat.isDirectory()) {
    return { kind: 'suspicious', filePath: resolvedHome, reason: 'suspicious-config-home' }
  }

  const sessionsDir = path.join(resolvedHome, 'sessions')
  const dirStat = lstatSafe(sessionsDir)
  if (dirStat.missing) return { kind: 'missing' }
  if (dirStat.error || !dirStat.stat) return { kind: 'unreadable', filePath: sessionsDir, reason: dirStat.error ?? 'unreadable-sessions-dir' }
  if (dirStat.stat.isSymbolicLink() || !dirStat.stat.isDirectory()) {
    return { kind: 'suspicious', filePath: sessionsDir, reason: 'suspicious-sessions-dir' }
  }

  const fileName = `${pid}.json`
  const filePath = path.join(sessionsDir, fileName)
  if (path.dirname(filePath) !== path.resolve(sessionsDir) || path.basename(filePath) !== fileName) {
    return { kind: 'suspicious', filePath, reason: 'invalid-registry-path' }
  }

  const fileLstat = lstatSafe(filePath)
  if (fileLstat.missing) return { kind: 'missing' }
  if (fileLstat.error || !fileLstat.stat) return { kind: 'unreadable', filePath, reason: fileLstat.error ?? 'unreadable-file' }
  if (fileLstat.stat.isSymbolicLink() || !fileLstat.stat.isFile()) {
    return { kind: 'suspicious', filePath, reason: 'suspicious-registry-link' }
  }

  let realSessionsDir: string
  let realFilePath: string
  try {
    realSessionsDir = fs.realpathSync.native(sessionsDir)
    realFilePath = fs.realpathSync.native(filePath)
  } catch (error) {
    return { kind: 'unreadable', filePath, reason: errorCode(error) ?? 'realpath-failed' }
  }
  if (realFilePath !== path.join(realSessionsDir, fileName)) {
    return { kind: 'suspicious', filePath, reason: 'registry-realpath-mismatch' }
  }

  const boundedMax = Math.max(1, Math.min(maxBytes, 1024 * 1024))
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  let fd: number | undefined
  try {
    fd = fs.openSync(filePath, flags)
    const fstat = fs.fstatSync(fd)
    if (!fstat.isFile()) {
      return { kind: 'suspicious', filePath, reason: 'registry-not-regular-file' }
    }
    if (fileLstat.stat.ino !== 0 && (fstat.ino !== fileLstat.stat.ino || fstat.dev !== fileLstat.stat.dev)) {
      return { kind: 'suspicious', filePath, reason: 'registry-fd-swap' }
    }
    if (fstat.size <= 0 || fstat.size > boundedMax) {
      return { kind: 'unreadable', filePath, reason: fstat.size <= 0 ? 'empty-registry-file' : 'oversized-registry-file' }
    }
    const buf = Buffer.allocUnsafe(boundedMax + 1)
    let total = 0
    while (total <= boundedMax) {
      const n = fs.readSync(fd, buf, total, boundedMax + 1 - total, null)
      if (n <= 0) break
      total += n
    }
    if (total <= 0 || total > boundedMax) {
      return { kind: 'unreadable', filePath, reason: total <= 0 ? 'empty-registry-file' : 'oversized-registry-file' }
    }
    return {
      kind: 'ok',
      filePath,
      content: buf.subarray(0, total).toString('utf8'),
      size: total,
      mtimeMs: fstat.mtimeMs
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') return { kind: 'missing' }
    if (code === 'ELOOP') return { kind: 'suspicious', filePath, reason: 'registry-symlink-loop' }
    return { kind: 'unreadable', filePath, reason: code ?? 'open-failed' }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function normalizePathForCompare(rawPath: string, platform: NodeJS.Platform): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  let resolved = pathApi.resolve(rawPath)
  try {
    resolved = fs.realpathSync.native(resolved)
  } catch {}
  return platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** OS 感知的路径等值比较（用于校验 sessions/<pid>.json 的 cwd 与当前工作区是否一致；拒收相对路径） */
export function claudePathsMatch(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!left || !right || left.includes('\0') || right.includes('\0')) return false
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(left) || !pathApi.isAbsolute(right)) return false
  return normalizePathForCompare(left, platform) === normalizePathForCompare(right, platform)
}

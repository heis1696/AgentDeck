// Windows 兼容的 CLI 查找：npm 全局装的是 .cmd 垫片，Node 18+ 禁止直接 spawn .cmd
// 解析垫片找到真实目标：原生 .exe 直接用；node 脚本用 node 跑
import { platformSupport } from '../../shared/platform-support'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { cliExecutionEnv } from './cli-common'
import { inspectWindowsCli, isRegularFile, realFile, scoopSidecar } from './windows-shim'

export type CliResolution =
  | ({ kind: 'native' | 'node' } & ResolvedCli)
  | { kind: 'discovered' | 'rejected'; origin: string; reason: string }

export interface ResolvedCli {
  /** 可直接 spawn 的命令 */
  command: string
  /** 前置参数（如 node 跑脚本时的脚本路径） */
  prefixArgs: string[]
  /** 原始找到的路径 */
  origin: string
}

function* searchDirectories(): Generator<string> {
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')
  const home = process.env.USERPROFILE || process.env.HOME
  const fallback = process.platform === 'win32'
    ? [process.env.APPDATA && path.join(process.env.APPDATA, 'npm'), home && path.join(home, '.local', 'bin'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs'), process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'nodejs')]
    : [home && path.join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', home && path.join(home, '.npm-global', 'bin')]
  const seen = new Set<string>()
  for (const dir of [...dirs, ...fallback]) {
    if (!dir) continue
    const key = process.platform === 'win32' ? path.resolve(dir).toLowerCase() : path.resolve(dir)
    if (seen.has(key)) continue
    seen.add(key)
    yield dir
  }
}

/** 在 PATH 里找可执行文件；找不到返回 null */
export function findOnPath(name: string): string | null {
  const windows = process.platform === 'win32'
  const extensions = windows && !/\.(exe|cmd|bat|ps1|js|cjs|mjs)$/i.test(name)
    ? ['.exe', '.cmd', '.bat', '', '.ps1', '.js', '.cjs', '.mjs']
    : ['']
  for (const dir of searchDirectories()) {
    for (const ext of extensions) {
      const file = path.join(dir, name + ext)
      if (windows ? isRegularFile(file) : fs.existsSync(file)) return file
    }
  }
  return null
}

/**
 * 找系统安装的 node.exe。Electron 应用里 process.execPath 是 GUI 的
 * electron/exe，充当 node 跑第三方 CLI 时必须带 ELECTRON_RUN_AS_NODE=1，
 * 且 Electron 内置 Node 版本可能与目标 CLI 的模块解析不兼容，
 * 优先用系统 node，找不到才回退 process.execPath
 */
export function findSystemNode(): string | null {
  if (process.platform !== 'win32') return null
  const roots = [process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)']]
  const installs = roots.flatMap(root => root ? [path.join(root, 'nodejs')] : [])
  for (const dir of [...(process.env.PATH ?? '').split(';'), ...installs]) {
    if (!dir || !path.isAbsolute(dir)) continue
    const file = path.join(dir, 'node.exe')
    const real = realFile(file)
    if (real && path.basename(real).toLowerCase() === 'node.exe' &&
        !fs.existsSync(scoopSidecar(file)) && !fs.existsSync(scoopSidecar(real))) return file
  }
  return null
}

export function inspectCliPath(origin: string, args: readonly string[] = []): CliResolution {
  if (process.platform === 'win32') {
    const resolved = inspectWindowsCli(origin, args, findSystemNode)
    const verdict = platformSupport({ backend: 'cli', os: process.platform, action: 'shim', shim: resolved.kind })
    if (verdict.status !== 'verified' && 'command' in resolved) return { kind: 'rejected', origin, reason: verdict.reason }
    return resolved
  }
  if (!isRegularFile(origin)) return { kind: 'rejected', origin, reason: 'CLI 路径不是普通文件' }
  return { kind: 'native', command: origin, prefixArgs: [], origin }
}

export function inspectCli(name: string, args: readonly string[] = []): CliResolution | null {
  const origin = findOnPath(name)
  return origin ? inspectCliPath(origin, args) : null
}

export function resolveCli(name: string): ResolvedCli | null {
  const result = inspectCli(name)
  if (!result || !('command' in result)) return null
  const { command, prefixArgs, origin } = result
  return { command, prefixArgs, origin }
}

/** 探测 CLI 版本（存在性 + 版本号） */
export function probeCli(name: string, args = ['--version']): Promise<{ ok: boolean; version?: string; path?: string; error?: string }> {
  return new Promise((resolve) => {
    const result = inspectCli(name, args)
    if (!result) return resolve({ ok: false, error: `PATH 上找不到 ${name}` })
    if ('reason' in result) return resolve({ ok: false, path: result.origin, error: result.reason })
    const { command, prefixArgs, origin } = result
    execFile(command, [...prefixArgs, ...args], {
      timeout: 15000, windowsHide: true, env: cliExecutionEnv(command)
    }, (err, stdout) => {
      if (err) return resolve({ ok: false, path: origin, error: String(err.message).slice(0, 120) })
      resolve({ ok: true, path: origin, version: stdout.trim().split('\n')[0].slice(0, 60) })
    })
  })
}

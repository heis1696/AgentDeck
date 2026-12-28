import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { sameExecutablePath } from '../cli-common'
import { findOnPath, findSystemNode, resolveCli, type ResolvedCli } from '../cli-locator'

export function piExecEnv(command: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = extra ? { ...process.env, ...extra } : { ...process.env }
  if (process.versions.electron && sameExecutablePath(command, process.execPath)) {
    env.ELECTRON_RUN_AS_NODE = '1'
  }
  return env
}

function resolvePiNode(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const piNode = path.join(localAppData, 'pi-node', 'current', 'node.exe')
  try {
    if (fs.existsSync(piNode)) return piNode
  } catch {}
  return findSystemNode() ?? process.execPath
}

/**
 * 解析 pi 可执行文件：
 * 1) 优先 PATH（标准 exe / posix 脚本 / npm .cmd）；
 * 2) Windows 官方 install.ps1 生成的 pi.cmd 调用同目录 pi-launcher.js（无 node_modules 布局）；
 * 3) 未禁用兜底时检查平台默认落点。
 */
export function resolvePi(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const direct = resolveCli('pi')
  if (direct) return direct

  const found = findOnPath('pi')
  if (found && found.toLowerCase().endsWith('.cmd')) {
    const launcherJs = path.join(path.dirname(found), 'pi-launcher.js')
    try {
      if (fs.existsSync(launcherJs)) {
        return { command: resolvePiNode(), prefixArgs: [launcherJs], origin: found }
      }
    } catch {}
  }

  if (!options?.disableFallback && process.env.AGENTDECK_PI_DISABLE_FALLBACK !== '1') {
    if (process.platform === 'win32') {
      const launcherJs = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi-launcher.js')
      try {
        if (fs.existsSync(launcherJs)) {
          return { command: resolvePiNode(), prefixArgs: [launcherJs], origin: launcherJs }
        }
      } catch {}
    } else {
      const bin = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi')
      try {
        if (fs.existsSync(bin)) {
          return { command: bin, prefixArgs: [], origin: bin }
        }
      } catch {}
    }
  }

  return null
}

/** 解析 `pi --offline --list-models` 输出表格，提取去重保序的 `${provider}/${model}` */
export function parsePiModelsOutput(stdout: string): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.includes(':') || /^no\s+models\b/i.test(line)) continue
    const cols = line.split(/\s+/)
    if (cols.length < 2) continue
    const provider = cols[0]
    const model = cols[1]
    if (provider.toLowerCase() === 'provider' && model.toLowerCase() === 'model') continue
    if (/^-+$/.test(provider) && /^-+$/.test(model)) continue
    const entry = `${provider}/${model}`
    if (seen.has(entry)) continue
    seen.add(entry)
    models.push(entry)
  }
  return models
}

/** 离线拉取 Pi 可用模型目录（失败静默返回空表） */
export function listPiModels(): Promise<{ models: string[] }> {
  return new Promise((resolve) => {
    const resolved = resolvePi()
    if (!resolved) return resolve({ models: [] })
    execFile(
      resolved.command,
      [...resolved.prefixArgs, '--offline', '--list-models'],
      {
        timeout: 15_000,
        windowsHide: true,
        env: piExecEnv(resolved.command, { PI_OFFLINE: '1' })
      },
      (err, stdout) => {
        if (err) return resolve({ models: [] })
        resolve({ models: parsePiModelsOutput(stdout) })
      }
    )
  })
}

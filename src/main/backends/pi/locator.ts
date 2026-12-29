import { execFile } from 'node:child_process'
import { realFile, scoopSidecar, isRegularFile } from '../windows-shim'
import os from 'node:os'
import path from 'node:path'
import { cliExecutionEnv } from '../cli-common'
import { findSystemNode, inspectCliPath, resolveCli, type ResolvedCli } from '../cli-locator'

/** Electron fallback 环境统一走 cli-common 公共实现（平台路径大小写处理一致）；保留原公开签名 */
export function piExecEnv(command: string, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return cliExecutionEnv(command, extra)
}

function resolvePiNode(): string {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const piNode = path.join(localAppData, 'pi-node', 'current', 'node.exe')
  const real = realFile(piNode)
  if (real && path.basename(real).toLowerCase() === 'node.exe' && !isRegularFile(scoopSidecar(piNode)) && !isRegularFile(scoopSidecar(real))) return piNode
  return findSystemNode() ?? process.execPath
}

/**
 * 解析 pi 可执行文件：
 * 1) 优先 PATH（标准 exe / posix 脚本 / npm .cmd）；
 * 2) Windows 官方 install.ps1 生成的 pi.cmd 调用同目录 pi-launcher.js（无 node_modules 布局）；
 *    仅在垫片实际执行行校验通过（同目录 launcher + %* 原样转发）时采用；
 * 3) 未禁用兜底时检查平台默认落点（普通文件才有效，目录伪装不算）。
 */
export function resolvePi(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const direct = resolveCli('pi')
  if (direct) {
    if (process.platform === 'win32' && path.basename(direct.origin).toLowerCase() === 'pi.cmd' &&
        direct.prefixArgs[0]?.toLowerCase() === path.join(path.dirname(direct.origin), 'pi-launcher.js').toLowerCase()) {
      return { ...direct, command: resolvePiNode() }
    }
    return direct
  }

  if (!options?.disableFallback && process.env.AGENTDECK_PI_DISABLE_FALLBACK !== '1') {
    if (process.platform === 'win32') {
      const launcherJs = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi-launcher.js')
      if (inspectCliPath(launcherJs).kind === 'node') {
        return { command: resolvePiNode(), prefixArgs: [launcherJs], origin: launcherJs }
      }
    } else {
      const bin = path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi')
      if (isRegularFile(bin)) {
        return { command: bin, prefixArgs: [], origin: bin }
      }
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

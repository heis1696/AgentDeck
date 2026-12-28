import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveCli, type ResolvedCli } from '../cli-locator'

/**
 * 解析 agy 可执行文件：优先 PATH（支持测试伪装与常规安装），
 * 找不到时兜底检查官方安装脚本默认落点（Windows: %LOCALAPPDATA%\agy\bin\agy.exe；
 * POSIX: ~/.local/bin/agy），避免 Electron 先于安装启动、未继承新 PATH 时误报未安装。
 */
export function resolveAgy(options?: { disableFallback?: boolean }): ResolvedCli | null {
  const onPath = resolveCli('agy')
  if (onPath) return onPath
  if (options?.disableFallback || process.env.AGENTDECK_AGY_DISABLE_FALLBACK === '1') return null
  const candidate = process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : path.join(os.homedir(), '.local', 'bin', 'agy')
  try {
    if (fs.existsSync(candidate)) return { command: candidate, prefixArgs: [], origin: candidate }
  } catch {}
  return null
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

/** 在线拉取 agy 可用模型目录（失败静默返回空表，不阻断 Agent 表单编辑） */
export function listAgyModels(): Promise<{ models: string[] }> {
  return new Promise((resolve) => {
    const resolved = resolveAgy()
    if (!resolved) return resolve({ models: [] })
    execFile(resolved.command, [...resolved.prefixArgs, 'models'], { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve({ models: [] })
      resolve({ models: parseAgyModelsOutput(stdout) })
    })
  })
}

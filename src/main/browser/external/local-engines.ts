// 发现本机已安装的浏览器：只查固定的标准安装路径，不查 PATH、不扫盘。
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import type { ExternalEngineId } from '../../../shared/browser/external'

export type LocalEngineId = Exclude<ExternalEngineId, 'ungoogled'>

export interface LocalEngine {
  id: LocalEngineId
  name: string
  exePath?: string
  version?: string
}

type InstallRoot = 'ProgramFiles' | 'ProgramFiles(x86)' | 'LOCALAPPDATA'

const LOCAL_BROWSERS: ReadonlyArray<{ id: LocalEngineId; name: string; roots: InstallRoot[]; exe: string[] }> = [
  { id: 'edge', name: 'Microsoft Edge', roots: ['ProgramFiles(x86)', 'ProgramFiles', 'LOCALAPPDATA'], exe: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
  { id: 'chrome', name: 'Google Chrome', roots: ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'], exe: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
  { id: 'brave', name: 'Brave', roots: ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'], exe: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'] }
]

const VERSION_DIR = /^\d+\.\d+\.\d+\.\d+$/
// list() 在下载期间每 150ms 被调用一次，缓存避免反复访问磁盘
const CACHE_MS = 5_000

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < 4; i++) if (left[i] !== right[i]) return left[i] - right[i]
  return 0
}

/** 更新后新旧版本目录会并存，按数字取最高；只作展示 */
async function readVersion(exePath: string): Promise<string | undefined> {
  try {
    const entries = await fsp.readdir(path.dirname(exePath), { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() && VERSION_DIR.test(entry.name))
      .map((entry) => entry.name).sort(compareVersions).at(-1)
  } catch {
    return undefined
  }
}

export interface LocalEngineFinder {
  list(): Promise<LocalEngine[]>
  /** 不使用缓存，重新核实文件存在 */
  find(id: LocalEngineId): Promise<LocalEngine>
}

export function createLocalEngineFinder(env: NodeJS.ProcessEnv = process.env): LocalEngineFinder {
  let cache: { at: number; value: Promise<LocalEngine[]> } | undefined

  async function find(id: LocalEngineId): Promise<LocalEngine> {
    const browser = LOCAL_BROWSERS.find((item) => item.id === id)
    if (!browser) throw new Error('未知的浏览器内核')
    for (const root of browser.roots) {
      const base = env[root]
      if (!base || !path.isAbsolute(base)) continue
      const exePath = path.join(base, ...browser.exe)
      const stat = await fsp.stat(exePath).catch(() => null)
      if (stat?.isFile()) return { id, name: browser.name, exePath, version: await readVersion(exePath) }
    }
    return { id, name: browser.name }
  }

  return {
    list() {
      const now = performance.now()
      if (!cache || now - cache.at >= CACHE_MS) {
        cache = { at: now, value: Promise.all(LOCAL_BROWSERS.map((item) => find(item.id))) }
      }
      return cache.value
    },
    async find(id) {
      const engine = await find(id)
      if (!engine.exePath) cache = undefined
      return engine
    }
  }
}

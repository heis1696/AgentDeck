// 无痕浏览器：主进程、preload、渲染层共用契约。设计见 docs/plan/private-browser.md。
// 契约里刻意没有网址：网址不进命令行、不进日志、不进 IPC，用户在浏览器窗口里自己输入。

export type PrivateEngineId = 'ungoogled' | 'edge' | 'chrome' | 'brave'

export interface PrivateEngine {
  id: PrivateEngineId
  name: string
  /** managed = AgentDeck 下载并校验的内核；local = 本机已安装的浏览器 */
  kind: 'managed' | 'local'
  available: boolean
  version?: string
}

/** system = 跟随系统代理；direct = 强制直连；custom = 指定代理，失败时不回退直连 */
export type PrivateProxy =
  | { mode: 'system' }
  | { mode: 'direct' }
  | { mode: 'custom'; server: string }

export interface PrivateLaunchInput {
  engineId: PrivateEngineId
  proxy: PrivateProxy
}

/** clean = 会话目录已确认不存在；residue = 删除未完成，可重试；failed = 没能启动（目录已清理） */
export type PrivateSessionState = 'starting' | 'running' | 'cleaning' | 'clean' | 'residue' | 'failed'

export interface PrivateSession {
  id: string
  engineId: PrivateEngineId
  engineName: string
  engineVersion?: string
  proxyMode: PrivateProxy['mode']
  state: PrivateSessionState
  startedAt: number
  endedAt?: number
  /** state=residue 时剩余的文件数 */
  leftoverFiles?: number
  /** 面向用户的中文说明，不含路径、网址和代理地址 */
  error?: string
}

export type ManagedEngineState = 'absent' | 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed'

export interface ManagedEngineStatus {
  /** 当前系统与架构是否有对应的内核包 */
  supported: boolean
  state: ManagedEngineState
  version: string
  /** 下载包大小（字节） */
  downloadBytes: number
  receivedBytes?: number
  error?: string
}

export interface PrivateBrowserSnapshot {
  /** 当前系统是否支持本功能（首版仅 Windows） */
  supported: boolean
  engines: PrivateEngine[]
  managed: ManagedEngineStatus
  /** 仅保留在内存中，应用重启即清空；新的在前 */
  sessions: PrivateSession[]
  /** 上次异常退出遗留的会话：已清掉的数量与尚未清掉的数量 */
  recovery?: { removed: number; remaining: number }
}

export interface PrivateBrowserApi {
  getState: () => Promise<PrivateBrowserSnapshot>
  launch: (input: PrivateLaunchInput) => Promise<PrivateSession>
  close: (id: string) => Promise<void>
  retryCleanup: (id: string) => Promise<void>
  /** 受理后立即返回，进度走 onUpdated */
  installEngine: () => Promise<void>
  cancelInstall: () => Promise<void>
  removeEngine: () => Promise<void>
  onUpdated: (cb: (snapshot: PrivateBrowserSnapshot) => void) => () => void
}

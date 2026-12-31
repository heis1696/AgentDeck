// 无痕浏览器：主进程、preload、渲染层共用契约。设计见 docs/plan/private-browser.md。
// 契约里刻意没有网址：网址不进命令行、不进日志、不进 IPC，用户在浏览器窗口里自己输入。

/** fingerprint 只用于指纹环境，不出现在临时窗口的内核列表里 */
export type ExternalEngineId = 'ungoogled' | 'edge' | 'chrome' | 'brave' | 'fingerprint'
export type ExternalManagedEngineId = 'ungoogled' | 'fingerprint'

export interface ExternalEngine {
  id: ExternalEngineId
  name: string
  /** managed = AgentDeck 下载并校验的内核；local = 本机已安装的浏览器 */
  kind: 'managed' | 'local'
  available: boolean
  version?: string
}

/** system = 跟随系统代理；direct = 强制直连；custom = 指定代理，失败时不回退直连 */
export type ExternalProxy =
  | { mode: 'system' }
  | { mode: 'direct' }
  | { mode: 'custom'; server: string }

export interface IncognitoLaunchInput {
  engineId: ExternalEngineId
  proxy: ExternalProxy
}

/** closed = 指纹环境已关闭，数据按设置保留；clean = 会话目录已确认不存在；residue = 删除未完成，可重试；failed = 没能启动（目录已清理） */
export type ExternalSessionState = 'starting' | 'running' | 'cleaning' | 'closed' | 'clean' | 'residue' | 'failed'

export interface ExternalSession {
  id: string
  engineId: ExternalEngineId
  engineName: string
  engineVersion?: string
  proxyMode: ExternalProxy['mode']
  state: ExternalSessionState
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

/** 指纹环境里网站能看到的浏览器品牌 */
export type FingerprintBrand = 'chrome' | 'edge'
export const FINGERPRINT_LANGUAGES = [
  'zh-CN', 'zh-TW', 'en-US', 'en-GB', 'ja-JP', 'ko-KR', 'de-DE', 'fr-FR', 'es-ES', 'it-IT', 'pt-BR', 'ru-RU', 'vi-VN', 'th-TH', 'id-ID'
] as const
export type FingerprintLanguage = (typeof FINGERPRINT_LANGUAGES)[number]
export const FINGERPRINT_ENVIRONMENTS_MAX = 50
export const FINGERPRINT_ENVIRONMENT_NAME_MAX = 40

export interface FingerprintEnvironmentInput {
  name: string
  brand: FingerprintBrand
  /** IANA 时区名；null = 与本机相同 */
  timezone: string | null
  /** null = 与本机相同 */
  language: FingerprintLanguage | null
  proxy: ExternalProxy
  /** true = 关闭后保留 Cookie 和登录状态；false = 关闭即清除 */
  keepData: boolean
}

export interface FingerprintEnvironment extends FingerprintEnvironmentInput {
  /** 同时是数据目录名和会话 id */
  id: string
  /** 指纹种子：同一个值得到同一套指纹 */
  seed: number
  createdAt: number
  lastOpenedAt?: number
}

export interface FingerprintEnvironmentView extends FingerprintEnvironment {
  /** 本机存有这个环境的浏览数据 */
  hasData: boolean
  /** 本次运行中最近一次打开的状态 */
  session?: ExternalSession
}

export interface ExternalBrowserSnapshot {
  /** 当前系统是否支持本功能（首版仅 Windows） */
  supported: boolean
  engines: ExternalEngine[]
  managed: ManagedEngineStatus
  /** 指纹环境专用内核 */
  fingerprint: ManagedEngineStatus
  environments: FingerprintEnvironmentView[]
  /** 环境列表读不出来时的说明；此时不能新建或修改，已有数据不会被清除 */
  environmentsError?: string
  /** 临时窗口，不含指纹环境。仅保留在内存中，应用重启即清空；新的在前 */
  sessions: ExternalSession[]
  /** 上次异常退出遗留的会话：已清掉的数量与尚未清掉的数量 */
  recovery?: { removed: number; remaining: number }
}

export interface ExternalBrowserApi {
  getState: () => Promise<ExternalBrowserSnapshot>
  launch: (input: IncognitoLaunchInput) => Promise<ExternalSession>
  /** 临时窗口与指纹环境通用 */
  close: (id: string) => Promise<void>
  retryCleanup: (id: string) => Promise<void>
  /** 受理后立即返回，进度走 onUpdated */
  installEngine: (id: ExternalManagedEngineId) => Promise<void>
  cancelInstall: (id: ExternalManagedEngineId) => Promise<void>
  removeEngine: (id: ExternalManagedEngineId) => Promise<void>
  createEnvironment: (input: FingerprintEnvironmentInput) => Promise<FingerprintEnvironment>
  /** 环境开着时拒绝；从保留改为关闭即清除时会先清掉已有数据 */
  updateEnvironment: (id: string, input: FingerprintEnvironmentInput) => Promise<void>
  /** 换一套指纹，不影响已保存的数据 */
  renewFingerprint: (id: string) => Promise<void>
  clearEnvironment: (id: string) => Promise<void>
  /** 连同数据一起删除 */
  removeEnvironment: (id: string) => Promise<void>
  launchEnvironment: (id: string) => Promise<ExternalSession>
  onUpdated: (cb: (snapshot: ExternalBrowserSnapshot) => void) => () => void
}

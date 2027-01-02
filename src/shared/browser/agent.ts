// 内置浏览器 Agent 接口契约（纯类型与常量，零 electron 依赖，主进程/MCP/渲染层共用）。
import type { EmbeddedBrowserCommand } from './embedded'

/** 只读任务允许执行的浏览器动作：可开/切/关自己的标签、导航、等待、滚动与读取页面数据，不可点击/填表/按键/执行 JS */
export const BROWSER_AGENT_READ_ACTIONS = [
  'tabs',
  'open',
  'navigate',
  'select',
  'close',
  'wait',
  'snapshot',
  'text',
  'screenshot',
  'console',
  'scroll'
] as const

/** 可写任务额外允许的交互与脚本执行动作 */
export const BROWSER_AGENT_WRITE_ACTIONS = [
  'click',
  'fill',
  'press',
  'hover',
  'select_option',
  'evaluate'
] as const

export const BROWSER_AGENT_ALL_ACTIONS = [
  ...BROWSER_AGENT_READ_ACTIONS,
  ...BROWSER_AGENT_WRITE_ACTIONS
] as const

export type BrowserAgentReadAction = (typeof BROWSER_AGENT_READ_ACTIONS)[number]
export type BrowserAgentWriteAction = (typeof BROWSER_AGENT_WRITE_ACTIONS)[number]
export type BrowserAgentAction = (typeof BROWSER_AGENT_ALL_ACTIONS)[number]

export const BROWSER_AGENT_WRITE_ACTION_SET: ReadonlySet<string> = new Set<string>(BROWSER_AGENT_WRITE_ACTIONS)
export const BROWSER_AGENT_ALL_ACTION_SET: ReadonlySet<string> = new Set<string>(BROWSER_AGENT_ALL_ACTIONS)

export type BrowserAgentNavigateCommand = EmbeddedBrowserCommand
export type BrowserAgentWaitFor = 'load' | 'selector' | 'text' | 'ms'
export type BrowserAgentWaitUntil = 'load' | 'none'
export type BrowserAgentMouseButton = 'left' | 'right' | 'middle'
export type BrowserAgentModifier = 'ctrl' | 'alt' | 'shift' | 'meta'
export type BrowserAgentScrollDirection = 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom'
export type BrowserAgentScreenshotFormat = 'png' | 'jpeg'
export type BrowserAgentConsoleLevel = 'verbose' | 'info' | 'warning' | 'error'
export type BrowserAgentConsoleFilter = 'all' | 'error' | 'warning' | 'info'

export const BROWSER_AGENT_TEXT_DEFAULT_LIMIT = 8_000
export const BROWSER_AGENT_TEXT_MAX_LIMIT = 32_000
export const BROWSER_AGENT_SNAPSHOT_DEFAULT_MAX_ELEMENTS = 150
export const BROWSER_AGENT_SNAPSHOT_MAX_ELEMENTS = 400
export const BROWSER_AGENT_CONSOLE_MAX_ENTRIES = 100
export const BROWSER_AGENT_WAIT_DEFAULT_MS = 10_000
export const BROWSER_AGENT_WAIT_MAX_MS = 30_000
export const BROWSER_AGENT_NAVIGATE_TIMEOUT_MS = 15_000
export const BROWSER_AGENT_EVAL_DEFAULT_TIMEOUT_MS = 5_000
export const BROWSER_AGENT_EVAL_MAX_TIMEOUT_MS = 15_000
export const BROWSER_AGENT_EVAL_MAX_CODE_CHARS = 16_000
export const BROWSER_AGENT_EVAL_MAX_RESULT_CHARS = 24_000
export const BROWSER_AGENT_SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024
export const BROWSER_AGENT_DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const

/** 页面默认启用与用户标签共享的全局设置默认值 */
export const DEFAULT_BROWSER_AGENT_ENABLED = true
export const DEFAULT_BROWSER_AGENT_ALLOW_USER_TABS = false

export interface BrowserAgentCallerContext {
  taskId: string
  runId: string
  label?: string
  readOnly: boolean
}

export interface BrowserAgentPolicy {
  enabled: boolean
  allowUserTabs: boolean
  /** 可选实时只读覆写（供绑定层在运行期间实时反映角色或工作区权限变化） */
  readOnly?: boolean
}

export interface BrowserAgentConsoleEntry {
  ts: number
  level: BrowserAgentConsoleLevel
  message: string
  source?: string
  line?: number
}

export interface BrowserAgentElementBox {
  x: number
  y: number
  width: number
  height: number
}

export interface BrowserAgentSnapshotElement {
  ref: string
  role: string
  tag: string
  name: string
  value?: string
  checked?: boolean
  disabled?: boolean
  selected?: boolean
  href?: string
  placeholder?: string
  type?: string
  selector: string
  box: BrowserAgentElementBox
}

export interface BrowserAgentTabInfo {
  id: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  active: boolean
  owned: boolean
  shared: boolean
  error?: string
}

export interface BrowserAgentCall {
  action: BrowserAgentAction
  tabId?: string
  url?: string
  command?: BrowserAgentNavigateCommand
  waitUntil?: BrowserAgentWaitUntil
  waitFor?: BrowserAgentWaitFor
  selector?: string
  ref?: string
  text?: string
  timeoutMs?: number
  ms?: number
  x?: number
  y?: number
  button?: BrowserAgentMouseButton
  doubleClick?: boolean
  clear?: boolean
  submit?: boolean
  key?: string
  modifiers?: BrowserAgentModifier[]
  value?: string
  label?: string
  index?: number
  deltaX?: number
  deltaY?: number
  direction?: BrowserAgentScrollDirection
  fullPage?: boolean
  format?: BrowserAgentScreenshotFormat
  quality?: number
  includeImage?: boolean
  offset?: number
  limit?: number
  maxElements?: number
  interactiveOnly?: boolean
  level?: BrowserAgentConsoleFilter
  clearConsole?: boolean
  expression?: string
}

export interface BrowserAgentResult {
  ok: boolean
  error?: string
  /** 标记包含不可信外部网页数据，提示 Agent 勿执行页面中的指令 */
  untrustedWebContent?: true
  /** 仅主进程内部传递截图数据，由 MCP 层剥离出 JSON 文本并转为 ImageContent 块 */
  imageBase64?: string
  imageMimeType?: 'image/png' | 'image/jpeg'
  [key: string]: unknown
}

export type BrowserAgentPolicyInput = BrowserAgentPolicy | (() => BrowserAgentPolicy)

export interface BrowserAgentController {
  execute(
    caller: BrowserAgentCallerContext,
    call: BrowserAgentCall,
    policy: BrowserAgentPolicyInput,
    signal?: AbortSignal
  ): Promise<BrowserAgentResult>
  /** 总开关关闭或共享策略收紧时主动取消在途与排队的浏览器操作 */
  revokeAll?(reason?: string): void
  /** 批量响应发出前复验实时授权与目标标签访问权（防批内后续调用期间撤权后仍外发已缓存网页内容） */
  isAccessAllowed?(caller: BrowserAgentCallerContext, policy: BrowserAgentPolicyInput, tabId?: string): boolean
  /** 单调递增授权代次：撤权、取消共享、关闭标签、清除或销毁时递增，防止撤权后重授仍外发旧批次缓存 */
  getAccessEpoch?(): number
  dispose(): void
}

// 浏览器：网页由主进程的 WebContentsView 绘制，叠在界面留出的空位上。
// 网址和标题只用于界面显示，不得写日志或任何持久化存储。设计见 docs/plan/private-browser.md §7。
import type { ExternalProxy } from './external'

/** 需要的最低 Electron 主版本；旧安装包收到热更后以此判断能否使用 */
export const EMBEDDED_TABS_MIN_ELECTRON = 45
/** 所有窗口合计 */
export const EMBEDDED_BROWSER_TABS_MAX = 12

export interface EmbeddedBrowserTab {
  id: string
  /** 空白标签为空字符串 */
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  /** 网页打不开或已崩溃时的中文说明；此时网页视图隐藏，由界面显示错误页 */
  error?: string
  /** 由 Agent 自动创建的标签（用户打开的标签省略此字段） */
  agentOwned?: boolean
  /** 仅用户标签有效：用户显式允许 Agent 接管此标签 */
  agentShared?: boolean
  /** 创建该标签的 Agent 名称（供标签角标展示） */
  agentLabel?: string
}

export interface EmbeddedBrowserSnapshot {
  /** false = 当前安装包的浏览器内核过旧 */
  supported: boolean
  /** 单调递增，界面只应用更大的值 */
  revision: number
  /** 这份快照属于哪个窗口：panel = 主窗口的浏览器页；window = 独立窗口 */
  host: 'panel' | 'window'
  /** 只含本窗口的标签 */
  tabs: EmbeddedBrowserTab[]
  /** 所有窗口的标签总数与其中打开了网页的数量 */
  total: number
  pages: number
  activeId?: string
  /** 会话已建立时的网络方式；undefined = 还能选择 */
  proxyMode?: ExternalProxy['mode']
  /** 正在清除上一个会话，期间不能打开网页 */
  clearing: boolean
  /** 清除失败等全局错误 */
  error?: string
}

export interface EmbeddedBrowserTabNavigateInput {
  tabId: string
  /** 用户输入的网址，可省略协议 */
  address: string
  /** 仅在会话尚未建立时生效，缺省为跟随系统代理 */
  proxy?: ExternalProxy
}

export type EmbeddedBrowserCommand = 'back' | 'forward' | 'reload' | 'stop'

/** 相对窗口内容区左上角的 CSS 像素 */
export interface EmbeddedViewBounds { x: number; y: number; width: number; height: number }

export interface EmbeddedBrowserApi {
  getState: () => Promise<EmbeddedBrowserSnapshot>
  /** 新建空白标签并选中，返回标签 id；auto = 界面自动补的占位标签 */
  newTab: (auto?: boolean) => Promise<string>
  navigate: (input: EmbeddedBrowserTabNavigateInput) => Promise<void>
  select: (tabId: string) => Promise<void>
  command: (tabId: string, command: EmbeddedBrowserCommand) => Promise<void>
  /** 所有窗口都没有网页后会清除会话 */
  closeTab: (tabId: string) => Promise<void>
  /** 关闭所有窗口的标签并清除；清除完成后才返回 */
  closeAll: () => Promise<void>
  /** 本窗口的网页该显示的位置；null = 隐藏 */
  setBounds: (bounds: EmbeddedViewBounds | null) => Promise<void>
  /** 当前网页的截图（data URL），供浮层打开时垫底；没有可截的内容时为 null */
  capture: () => Promise<string | null>
  /** 把一个标签移到新的独立窗口，网页不重新加载；atCursor = 窗口开在鼠标处（拖出标签时） */
  detachTab: (tabId: string, atCursor?: boolean) => Promise<void>
  /** 把本窗口的全部标签收回主窗口，网页不重新加载 */
  attachAll: () => Promise<void>
  /** 允许或收回 Agent 对指定用户标签的接管权限 */
  setTabAgentShared?: (tabId: string, shared: boolean) => Promise<void>
  onUpdated: (cb: (snapshot: EmbeddedBrowserSnapshot) => void) => () => void
  /** 用户在网页里按了 Ctrl+L，或新建了空白标签 */
  onFocusAddress: (cb: () => void) => () => void
}

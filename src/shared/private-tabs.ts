// 无痕侧栏：网页由主进程的 WebContentsView 绘制，叠在界面留出的空位上。
// 网址和标题只用于界面显示，不得写日志或任何持久化存储。设计见 docs/plan/private-browser.md §7。
import type { PrivateProxy } from './private-browser'

/** 需要的最低 Electron 主版本；旧安装包收到热更后以此判断能否使用 */
export const PRIVATE_TABS_MIN_ELECTRON = 45
export const PRIVATE_TABS_MAX = 12

export interface PrivateTab {
  id: string
  /** 空白标签为空字符串 */
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  /** 网页打不开或已崩溃时的中文说明；此时网页视图隐藏，由界面显示错误页 */
  error?: string
}

export interface PrivateTabsSnapshot {
  /** false = 当前安装包的浏览器内核过旧 */
  supported: boolean
  /** 单调递增，界面只应用更大的值 */
  revision: number
  /** 网页当前显示在主窗口侧栏还是独立窗口 */
  host: 'panel' | 'window'
  tabs: PrivateTab[]
  activeId?: string
  /** 会话已建立时的网络方式；undefined = 还能选择 */
  proxyMode?: PrivateProxy['mode']
  /** 正在清除上一个会话，期间不能打开网页 */
  clearing: boolean
  /** 清除失败等全局错误 */
  error?: string
}

export interface PrivateTabNavigateInput {
  tabId: string
  /** 用户输入的网址，可省略协议 */
  address: string
  /** 仅在会话尚未建立时生效，缺省为跟随系统代理 */
  proxy?: PrivateProxy
}

export type PrivateTabCommand = 'back' | 'forward' | 'reload' | 'stop'

/** 相对窗口内容区左上角的 CSS 像素 */
export interface PrivateViewBounds { x: number; y: number; width: number; height: number }

export interface PrivateTabsApi {
  getState: () => Promise<PrivateTabsSnapshot>
  /** 新建空白标签并选中，返回标签 id */
  newTab: () => Promise<string>
  navigate: (input: PrivateTabNavigateInput) => Promise<void>
  select: (tabId: string) => Promise<void>
  command: (tabId: string, command: PrivateTabCommand) => Promise<void>
  /** 关掉最后一个标签会清除会话 */
  closeTab: (tabId: string) => Promise<void>
  /** 关闭全部并清除；清除完成后才返回 */
  closeAll: () => Promise<void>
  /** 网页该显示的位置；null = 隐藏。只接受当前宿主窗口的调用 */
  setBounds: (bounds: PrivateViewBounds | null) => Promise<void>
  /** 当前网页的截图（data URL），供浮层打开时垫底；没有可截的内容时为 null */
  capture: () => Promise<string | null>
  /** 在侧栏与独立窗口之间移动，网页不重新加载 */
  setHost: (host: PrivateTabsSnapshot['host']) => Promise<void>
  onUpdated: (cb: (snapshot: PrivateTabsSnapshot) => void) => () => void
  /** 用户在网页里按了 Ctrl+L，或新建了空白标签 */
  onFocusAddress: (cb: () => void) => () => void
}

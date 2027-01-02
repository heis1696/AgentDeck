// 浏览器：网页由 WebContentsView 绘制，叠在主窗口的浏览器页或独立窗口上。
// 网址、标题和代理只进快照，不得写日志或落盘。设计见 docs/plan/private-browser.md §7。
import {
  clipboard, dialog, Menu, session, WebContentsView,
  type BrowserWindow, type DownloadItem, type LoadURLOptions, type MenuItemConstructorOptions,
  type Session, type WebContents
} from 'electron'
import { randomUUID } from 'node:crypto'
import type { ExternalProxy } from '../../../shared/browser/external'
import type { BrowserAgentConsoleEntry } from '../../../shared/browser/agent'
import {
  appendTabConsoleLog,
  createHiddenAgentHostWindow,
  ensureViewHasViewportBounds,
  type EmbeddedBrowserAgentBridge,
  type EmbeddedBrowserAgentTabRecord
} from './agent-bridge'
export type { EmbeddedBrowserAgentBridge, EmbeddedBrowserAgentTabRecord } from './agent-bridge'
import {
  EMBEDDED_BROWSER_TABS_MAX, EMBEDDED_TABS_MIN_ELECTRON,
  type EmbeddedBrowserTab, type EmbeddedBrowserCommand, type EmbeddedBrowserTabNavigateInput, type EmbeddedBrowserSnapshot, type EmbeddedViewBounds
} from '../../../shared/browser/embedded'
import { isFrameUrlAllowed, isPageUrl, parseAddress } from './tab-url'
import { createTabWindow } from './tab-window'
import { CLEAR_FAILED, closeContents, loadError, muteLoadWarning, prepareSession, sameProxy, wipeSession, within } from './session-helpers'

export interface EmbeddedBrowserOptions {
  getMainWindow: () => BrowserWindow | null
  /** 独立窗口加载的渲染入口，带 ?window=private-tabs */
  resolveTarget: () => { devUrl?: string; htmlPath: string }
  preloadPath: string
  iconPath: string
  /** 可选：当前是否开启全局共享全部用户标签（决定未单标签共享的用户标签是否实时采集控制台） */
  isBrowserAgentEnabled?: () => boolean
  isAllUserTabsShared?: () => boolean
}

export interface EmbeddedBrowserService {
  /** 每个窗口只看到自己的标签；省略 sender = 主窗口 */
  snapshot(sender?: WebContents): EmbeddedBrowserSnapshot
  /** auto：界面自动补的空白标签，收回独立窗口时可以去掉 */
  newTab(sender?: WebContents, auto?: boolean): string
  navigate(input: EmbeddedBrowserTabNavigateInput, assertAllowed?: () => void): Promise<void>
  select(tabId: string): void
  command(tabId: string, command: EmbeddedBrowserCommand): void
  closeTab(tabId: string): Promise<void>
  closeAll(): Promise<void>
  setBounds(sender: WebContents, bounds: EmbeddedViewBounds | null): void
  capture(sender?: WebContents): Promise<string | null>
  /** 把一个标签移到新的独立窗口；atCursor：窗口开在鼠标处 */
  detachTab(tabId: string, atCursor?: boolean): Promise<void>
  /** 把 sender 窗口的全部标签收回主窗口 */
  attachAll(sender: WebContents): void
  /** 允许或收回 Agent 对指定用户标签的接管权限 */
  setTabAgentShared(tabId: string, shared: boolean): void
  /** 仅供主进程内 Agent 自动化控制器使用的窄内部桥接（不经 IPC 暴露） */
  agentBridge(): EmbeddedBrowserAgentBridge
  /** 调用方是否为主窗口或独立窗口 */
  accepts(sender: WebContents): boolean
  dispose(): Promise<void>
}

/** 一个显示网页的窗口：主窗口的浏览器页，或一个独立窗口 */
interface Surface {
  /** 主窗口为 undefined，用 getMainWindow 取 */
  window?: BrowserWindow
  bounds: EmbeddedViewBounds | null
  activeId?: string
}

interface Tab extends EmbeddedBrowserTab {
  auto?: boolean
  surface: Surface
  /** 用户原本想去的网址；重试时用，不受重定向影响 */
  wanted: string
  /** 上一次的错误；新导航没有产生页面就停下时要恢复 */
  lastError?: string
  /** 重试前错误页在历史里的位置；重试产生新页面后删掉，否则「后退」会回到它 */
  retryFrom?: number
  ownerTaskId?: string
  ownerRunId?: string
  ownerLabel?: string
  agentShared?: boolean
  consoleLogs: BrowserAgentConsoleEntry[]
  view?: WebContentsView
  parent?: BrowserWindow
}

interface Current { session: Session; proxy: ExternalProxy; ready: Promise<void> }

const CLEAR_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 2_500
const CAPTURE_TIMEOUT_MS = 2_000
const BROADCAST_MS = 50

const alive = (window: BrowserWindow | null | undefined): window is BrowserWindow => !!window && !window.isDestroyed()
const cleanTitle = (title: string): string => title.replace(/\p{Cc}/gu, '').slice(0, 200)

export function createEmbeddedBrowser(options: EmbeddedBrowserOptions): EmbeddedBrowserService {
  const supported = Number.parseInt(process.versions.electron ?? '', 10) >= EMBEDDED_TABS_MIN_ELECTRON
  let tabs: Tab[] = []
  let revision = 0
  const home: Surface = { bounds: null }
  const popped = new Set<Surface>()
  /** 按归属隔离内存会话：用户标签共用 'user'，各任务自建 Agent 标签按 'agent:<taskId>' 独立分区 */
  const sessions = new Map<string, Current>()
  let activeProxy: ExternalProxy | undefined
  let proxyMode: ExternalProxy['mode'] | undefined
  let error: string | undefined
  let clearing: Promise<void> | undefined
  let disposed = false
  let disposing: Promise<void> | undefined
  let broadcastTimer: NodeJS.Timeout | undefined
  /** 还没有确认清除干净的旧会话，下次清除时一并重试 */
  const uncleared = new Set<Session>()
  const downloads = new Set<DownloadItem>()
  const closingContents = new Set<Promise<void>>()
  const failedCloses = new Set<WebContents>()
  const watched = new WeakSet<BrowserWindow>()
  const closingWindows = new WeakSet<BrowserWindow>()
  const clearListeners = new Set<() => void | boolean>()
  let clearResourceFailed = false
  let closeFailed = false
  const accessListeners = new Set<(tabId?: string) => void>()
  let hiddenHost: BrowserWindow | undefined

  const destroyHiddenHost = (): void => {
    const host = hiddenHost
    hiddenHost = undefined
    if (alive(host)) host.destroy()
  }
  const notifyCleared = (): void => {
    clearResourceFailed = false
    for (const listener of [...clearListeners]) {
      try { if (listener() === false) clearResourceFailed = true } catch { clearResourceFailed = true; /* 清理回调失败不阻断关闭 */ }
    }
  }
  const notifyAccessChanged = (tabId?: string): void => {
    for (const listener of [...accessListeners]) {
      try { listener(tabId) } catch { /* 撤权回调失败不阻断关闭 */ }
    }
  }
  const sessionKeyOf = (tab: Pick<Tab, 'ownerTaskId'>): string => tab.ownerTaskId ? `agent:${tab.ownerTaskId}` : 'user'

  const mainWindow = (): BrowserWindow | undefined => {
    const window = options.getMainWindow()
    if (!alive(window)) return undefined
    watch(window)
    return window
  }
  const windowOf = (surface: Surface) => surface === home ? mainWindow() : alive(surface.window) ? surface.window : undefined
  const surfaces = () => [home, ...popped]
  const surfaceOf = (sender: WebContents) => surfaces().find((surface) => windowOf(surface)?.webContents === sender)
  const tabsOf = (surface: Surface) => tabs.filter((tab) => tab.surface === surface)
  const activeTab = (surface: Surface) => tabs.find((tab) => tab.id === surface.activeId)
  /** 打开过或正在打开网页，与空白标签相对 */
  const hasPage = (tab: Tab) => !!tab.view || !!tab.wanted
  const findTab = (id: string): Tab => {
    const tab = tabs.find((item) => item.id === id)
    if (!tab) throw new Error('标签已关闭')
    return tab
  }

  function assertUsable(): void {
    if (!supported) throw new Error('需要新版安装包')
    if (disposed) throw new Error('浏览器已关闭')
  }
  function assertReady(): void {
    assertUsable()
    if (clearing) throw new Error('正在清除，请稍候')
  }

  function snapshot(surface: Surface): EmbeddedBrowserSnapshot {
    return {
      supported, revision, host: surface === home ? 'panel' : 'window', clearing: !!clearing,
      total: tabs.length,
      pages: tabs.filter((tab) => tab.url).length,
      tabs: tabsOf(surface).map(({ id, url, title, loading, canGoBack, canGoForward, error: tabError, ownerTaskId, ownerLabel, agentShared }) => ({
        id, url, title, loading, canGoBack, canGoForward,
        ...(tabError ? { error: tabError } : {}),
        ...(ownerTaskId ? { agentOwned: true } : {}),
        ...(ownerLabel ? { agentLabel: ownerLabel } : {}),
        ...(agentShared ? { agentShared: true } : {})
      })),
      ...(surface.activeId ? { activeId: surface.activeId } : {}),
      ...(proxyMode ? { proxyMode } : {}),
      ...(error ? { error } : {})
    }
  }

  function send(window: BrowserWindow | undefined, channel: string, ...args: unknown[]): void {
    if (!alive(window) || window.webContents.isDestroyed()) return
    try { window.webContents.send(channel, ...args) } catch { /* 界面正在重新加载 */ }
  }

  function changed(): void {
    revision++
    if (disposed) return
    broadcastTimer ??= setTimeout(() => {
      broadcastTimer = undefined
      for (const surface of surfaces()) send(windowOf(surface), 'private-tabs:updated', snapshot(surface))
    }, BROADCAST_MS)
  }

  // ---- 显示 ----

  function detach(tab: Tab): void {
    if (tab.view && alive(tab.parent)) tab.parent.contentView.removeChildView(tab.view)
    tab.parent = undefined
  }

  function viewRect(window: BrowserWindow, bounds: EmbeddedViewBounds | null): Electron.Rectangle | undefined {
    if (!bounds) return undefined
    const zoom = window.webContents.getZoomFactor()
    const [width, height] = window.getContentSize()
    const clip = (value: number, max: number) => Math.max(0, Math.min(max, Math.round(value * zoom)))
    const x = clip(bounds.x, width)
    const y = clip(bounds.y, height)
    const rect = {
      x, y,
      width: clip(bounds.x + bounds.width, width) - x,
      height: clip(bounds.y + bounds.height, height) - y
    }
    return rect.width > 0 && rect.height > 0 ? rect : undefined
  }

  function layout(): void {
    for (const tab of tabs) {
      const { view, surface } = tab
      if (!view) continue
      const window = windowOf(surface)
      const target = window && !closingWindows.has(window) ? window : undefined
      const rect = target && viewRect(target, surface.bounds)
      const visible = !!rect && tab.id === surface.activeId && !tab.error
      if (!visible) view.setVisible(false)
      if (target && tab.parent !== target) {
        detach(tab)
        target.contentView.addChildView(view)
        tab.parent = target
      }
      if (visible) {
        view.setBounds(rect)
        view.setVisible(true)
      }
    }
  }

  function hide(surface: Surface): void {
    surface.bounds = null
    layout()
  }

  /** 主窗口与独立窗口共用：界面重载、崩溃时隐藏网页，窗口销毁前移出视图 */
  function watch(window: BrowserWindow, surface = home): void {
    if (watched.has(window)) return
    watched.add(window)
    const isHost = () => (surface === home ? options.getMainWindow() : surface.window) === window
    window.webContents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && isHost()) hide(surface)
    })
    window.webContents.on('render-process-gone', () => { if (isHost()) hide(surface) })
    window.on('close', (event) => {
      // 主窗口的关闭默认只是收进托盘；独立窗口走 onWindowClosing
      if (event.defaultPrevented || surface !== home) return
      closingWindows.add(window)
      for (const tab of tabs) if (tab.parent === window) { tab.view?.setVisible(false); detach(tab) }
      if (isHost()) home.bounds = null
    })
    window.on('closed', () => {
      for (const tab of tabs) if (tab.parent === window) tab.parent = undefined
      if (surface === home) home.bounds = null
    })
  }

  function focusAddress(surface: Surface): void {
    const window = windowOf(surface)
    if (!window) return
    window.webContents.focus()
    send(window, 'private-tabs:focus-address')
  }

  /** 快捷键切换标签后，焦点不能留在已隐藏的网页上 */
  function focusActive(surface: Surface): void {
    const tab = activeTab(surface)
    if (tab?.view && !tab.error) tab.view.webContents.focus()
    else if (tab) focusAddress(surface)
    else windowOf(surface)?.webContents.focus()
  }

  /** 标签离开原窗口后，原窗口选中相邻的标签 */
  function leave(tab: Tab): void {
    const { surface } = tab
    if (surface.activeId !== tab.id) return
    const siblings = tabsOf(surface)
    const index = siblings.indexOf(tab)
    surface.activeId = (siblings[index + 1] ?? siblings[index - 1])?.id
  }

  function move(tab: Tab, target: Surface): void {
    leave(tab)
    tab.surface = target
    tabs = [...tabs.filter((item) => item !== tab), tab]
    target.activeId ??= tab.id
  }

  function destroyWindow(surface: Surface): void {
    popped.delete(surface)
    if (alive(surface.window)) surface.window.destroy()
  }

  /** 独立窗口要关了：网页回到主窗口；主窗口已不存在时没有地方可放，只能关掉 */
  function returnTabs(surface: Surface, keepBlank = false): void {
    if (!popped.delete(surface)) return
    const main = mainWindow()
    for (const tab of tabsOf(surface)) {
      if (main && (keepBlank || hasPage(tab))) move(tab, home)
      else {
        tabs = tabs.filter((item) => item !== tab)
        destroyView(tab)
      }
    }
    layout()
    changed()
    if (!main) clearIfUnused()
  }

  async function openWindow(tab: Tab, atCursor: boolean): Promise<void> {
    const { window, loaded } = createTabWindow(options, atCursor)
    const surface: Surface = { window, bounds: null }
    popped.add(surface)
    watch(window, surface)
    window.on('close', () => returnTabs(surface))
    window.on('closed', () => returnTabs(surface))
    move(tab, surface)
    layout()
    changed()
    try {
      await loaded
    } catch {
      // 加载中被用户关掉或收回，不算失败
      if (!popped.has(surface)) return
      returnTabs(surface, true)
      destroyWindow(surface)
      throw new Error('独立窗口打不开')
    }
  }

  // ---- 会话 ----

  /** requested 省略时沿用已有代理；与已有会话代理不同必须报错；用户与各 Agent 任务各自独立内存分区 */
  function openSession(scopeKey: string, requested?: ExternalProxy): Current {
    if (activeProxy && requested && !sameProxy(requested, activeProxy)) {
      throw new Error('其他窗口已用另一种代理设置打开了网页，关掉所有网页后才能重选')
    }
    const existing = sessions.get(scopeKey)
    if (existing) {
      if (requested && !sameProxy(requested, existing.proxy)) throw new Error('其他窗口已用另一种代理设置打开了网页，关掉所有网页后才能重选')
      return existing
    }
    const proxy = requested ?? activeProxy ?? { mode: 'system' }
    const prefix = scopeKey === 'user' ? 'private-tabs-' : 'private-tabs-agent-'
    const target = session.fromPartition(`${prefix}${randomUUID()}`, { cache: false })
    prepareSession(target, downloads)
    activeProxy = proxy
    const owns = () => sessions.get(scopeKey)?.session === target
    const opened: Current = {
      session: target,
      proxy,
      ready: (async () => {
        await Promise.resolve()
        try {
          await target.setProxy(proxy.mode === 'custom'
            ? { proxyRules: proxy.server, proxyBypassRules: '<-loopback>' }
            : { mode: proxy.mode })
        } catch {
          if (owns()) sessions.delete(scopeKey)
          if (!sessions.size) activeProxy = undefined
          throw new Error('代理设置失败，网页没有打开')
        }
        if (owns()) {
          proxyMode = proxy.mode
          changed()
        }
      })()
    }
    sessions.set(scopeKey, opened)
    return opened
  }

  function retireSession(scopeKey: string): void {
    const entry = sessions.get(scopeKey)
    if (!entry) return
    sessions.delete(scopeKey)
    uncleared.add(entry.session)
    const closed = Promise.all(closingContents)
    void closed.then(() => { if (closeFailed) throw new Error(CLEAR_FAILED); return wipeSession(entry.session) }).then(() => { uncleared.delete(entry.session) }, () => {})
  }

  function clearAll(limit = CLEAR_TIMEOUT_MS): Promise<void> {
    if (clearing) return clearing
    closeFailed = false
    for (const contents of failedCloses) closeViewContents(contents)
    notifyAccessChanged(undefined)
    for (const tab of tabs) destroyView(tab)
    destroyHiddenHost()
    notifyCleared()
    tabs = []
    for (const surface of surfaces()) surface.activeId = undefined
    for (const item of downloads) item.cancel()
    downloads.clear()
    for (const entry of sessions.values()) uncleared.add(entry.session)
    sessions.clear()
    activeProxy = undefined
    const closed = Promise.all(closingContents)
    const work = Promise.all([...uncleared].map(async (target) => {
      await closed
      if (closeFailed) return
      try { await wipeSession(target) } catch { return }
      uncleared.delete(target)
      // 超时之后才清完的，撤回失败提示
      if (!clearing && error && !uncleared.size && !closeFailed && !failedCloses.size && !clearResourceFailed) {
        error = undefined
        changed()
      }
    }))
    clearing = (async () => {
      try { await within(work, limit) } finally {
        clearing = undefined
        proxyMode = undefined
        error = uncleared.size || closeFailed || failedCloses.size || clearResourceFailed ? CLEAR_FAILED : undefined
        for (const surface of [...popped]) destroyWindow(surface)
        changed()
      }
    })()
    error = undefined
    changed()
    return clearing
  }

  /** 所有窗口都没有网页了就清除；只剩空白标签也算，否则数据会一直留着 */
  function clearIfUnused(): Promise<void> | undefined {
    if (!tabs.length || (sessions.size > 0 && !tabs.some(hasPage))) return clearAll()
    return undefined
  }

  // ---- 标签 ----

  function addTab(surface: Surface, index = tabs.length): Tab {
    if (tabs.length >= EMBEDDED_BROWSER_TABS_MAX) throw new Error(`最多打开 ${EMBEDDED_BROWSER_TABS_MAX} 个标签`)
    const tab: Tab = { surface, id: randomUUID(), url: '', wanted: '', title: '', loading: false, canGoBack: false, canGoForward: false, consoleLogs: [] }
    tabs.splice(index, 0, tab)
    return tab
  }

  function activate(tab: Tab): void {
    tab.surface.activeId = tab.id
    layout()
    changed()
  }

  function closeViewContents(contents: WebContents): void {
    failedCloses.delete(contents)
    const closing = closeContents(contents).catch(() => { closeFailed = true; failedCloses.add(contents) })
      .finally(() => closingContents.delete(closing))
    closingContents.add(closing)
  }

  function destroyView(tab: Tab): void {
    const view = tab.view
    if (!view) return
    view.setVisible(false)
    detach(tab)
    // 先清掉引用，之后到达的事件都会被忽略
    tab.view = undefined
    tab.consoleLogs.length = 0
    closeViewContents(view.webContents)
  }

  async function removeTab(id: string): Promise<void> {
    const tab = tabs.find((item) => item.id === id)
    if (!tab) return
    notifyAccessChanged(id)
    const { surface } = tab
    const scopeKey = sessionKeyOf(tab)
    leave(tab)
    tabs = tabs.filter((item) => item !== tab)
    destroyView(tab)
    const cleared = clearIfUnused()
    if (cleared) return cleared
    if (!tabs.some((item) => sessionKeyOf(item) === scopeKey && hasPage(item))) retireSession(scopeKey)
    if (surface !== home && !tabsOf(surface).length) destroyWindow(surface)
    layout()
    changed()
  }

  function load(tab: Tab, target: Session, url: string, loadOptions?: LoadURLOptions): void {
    const view = tab.view ?? createView(tab, target)
    tab.url = tab.wanted = url
    tab.error = undefined
    tab.loading = true
    layout()
    changed()
    // 失败由 did-fail-load 处理
    view.webContents.loadURL(url, loadOptions).catch(() => {})
  }

  function openFromPage(opener: Tab, url: string, background: boolean, loadOptions?: LoadURLOptions): void {
    const openerSession = opener.view?.webContents.session ?? sessions.get(sessionKeyOf(opener))?.session
    if (!openerSession || clearing || disposed || !tabs.includes(opener) || !isPageUrl(url)) return
    if (tabs.length >= EMBEDDED_BROWSER_TABS_MAX) return
    const { surface } = opener
    const tab = addTab(surface, tabs.indexOf(opener) + 1)
    // 仅 Agent 自建标签继承任务归属；用户共享标签新开子标签默认保持私密，不自动扩大授权
    if (opener.ownerTaskId) {
      tab.ownerTaskId = opener.ownerTaskId
      tab.ownerRunId = opener.ownerRunId
      tab.ownerLabel = opener.ownerLabel
    }
    // 后台标签里的网页不能抢走用户正在看的标签
    const switchTo = !background && surface.activeId === opener.id
    if (switchTo) surface.activeId = tab.id
    load(tab, openerSession, url, loadOptions)
    if (switchTo && windowOf(surface)?.isFocused()) focusActive(surface)
  }

  function runCommand(tab: Tab, command: EmbeddedBrowserCommand): void {
    const contents = tab.view?.webContents
    if (!contents || contents.isDestroyed()) return
    if (command === 'stop') contents.stop()
    else if (command === 'back') { if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack() }
    else if (command === 'forward') { if (contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward() }
    else if (tab.error || !contents.getURL()) {
      tab.retryFrom = contents.getURL() ? contents.navigationHistory.getActiveIndex() : undefined
      load(tab, contents.session, tab.wanted)
    }
    else contents.reload()
  }

  function shortcut(surface: Surface, input: Electron.Input): (() => void) | undefined {
    const key = input.key.toLowerCase()
    const tab = activeTab(surface)
    if (input.meta || !tab) return undefined
    const plain = !input.control && !input.alt && !input.shift
    if (input.control && !input.alt && key === 'tab') {
      return () => {
        const step = input.shift ? -1 : 1
        const siblings = tabsOf(surface)
        activate(siblings[(siblings.indexOf(tab) + step + siblings.length) % siblings.length])
        focusActive(surface)
      }
    }
    if ((plain && key === 'f5') || (input.control && !input.alt && !input.shift && key === 'r')) return () => runCommand(tab, 'reload')
    if (input.alt && !input.control && !input.shift) {
      if (key === 'arrowleft') return () => runCommand(tab, 'back')
      if (key === 'arrowright') return () => runCommand(tab, 'forward')
    }
    if (!input.control || input.alt || input.shift) return undefined
    if (key === 'l') return () => focusAddress(surface)
    if (key === 't') return () => { if (!clearing && tabs.length < EMBEDDED_BROWSER_TABS_MAX) { activate(addTab(surface)); focusAddress(surface) } }
    if (key === 'w') return () => { void removeTab(tab.id).then(() => focusActive(surface)).catch(() => {}) }
    return undefined
  }

  async function copyText(surface: Surface, text: string): Promise<void> {
    try {
      // Electron 45 起返回 Promise，旧版为同步
      await clipboard.writeText(text)
    } catch {
      const window = windowOf(surface)
      const message = { type: 'warning' as const, message: '没能复制链接，请重试' }
      await (window ? dialog.showMessageBox(window, message) : dialog.showMessageBox(message)).catch(() => {})
    }
  }

  function showMenu(tab: Tab, contents: WebContents, params: Electron.ContextMenuParams): void {
    const items: MenuItemConstructorOptions[] = []
    const { editFlags } = params
    if (params.linkURL) {
      items.push(
        { label: '在新标签打开', enabled: isPageUrl(params.linkURL) && tabs.length < EMBEDDED_BROWSER_TABS_MAX, click: () => openFromPage(tab, params.linkURL, true) },
        { label: '复制链接', click: () => { void copyText(tab.surface, params.linkURL) } }
      )
    }
    const edit = (label: string, enabled: boolean, run: () => void): MenuItemConstructorOptions =>
      ({ label, enabled, click: () => { if (!contents.isDestroyed()) run() } })
    if (params.isEditable) {
      if (items.length) items.push({ type: 'separator' })
      items.push(
        edit('剪切', editFlags.canCut, () => contents.cut()),
        edit('复制', editFlags.canCopy, () => contents.copy()),
        edit('粘贴', editFlags.canPaste, () => contents.paste()),
        edit('全选', editFlags.canSelectAll, () => contents.selectAll())
      )
    } else if (params.selectionText) {
      if (items.length) items.push({ type: 'separator' })
      items.push(edit('复制', editFlags.canCopy, () => contents.copy()))
    }
    if (!items.length) {
      items.push(
        { label: '后退', enabled: tab.canGoBack, click: () => runCommand(tab, 'back') },
        { label: '前进', enabled: tab.canGoForward, click: () => runCommand(tab, 'forward') },
        { label: '刷新', click: () => runCommand(tab, 'reload') }
      )
    }
    Menu.buildFromTemplate(items).popup({ window: windowOf(tab.surface) })
  }

  function createView(tab: Tab, target: Session): WebContentsView {
    const view = new WebContentsView({ webPreferences: {
      session: target, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, devTools: false, spellcheck: false,
      // 网页弹窗是系统级窗口，后台网页也能借它抢走焦点
      disableDialogs: true
    } })
    tab.view = view
    view.setVisible(false)
    const contents = view.webContents
    muteLoadWarning(contents)
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    // 否则应用菜单会抢走按键，例如 Ctrl+Shift+R 会刷新 AgentDeck 自己
    contents.setIgnoreMenuShortcuts(true)
    const owned = () => tab.view === view && !contents.isDestroyed()

    const update = () => {
      tab.canGoBack = contents.navigationHistory.canGoBack()
      tab.canGoForward = contents.navigationHistory.canGoForward()
      layout()
      changed()
    }
    const dropRetried = () => {
      const history = contents.navigationHistory
      if (tab.retryFrom !== undefined && history.getActiveIndex() === tab.retryFrom + 1) history.removeEntryAtIndex(tab.retryFrom)
      tab.retryFrom = undefined
    }
    const fail = (message: string) => {
      tab.error = tab.lastError = message
      tab.loading = false
      update()
      // 网页即将隐藏，焦点交还界面
      if (tab.id === tab.surface.activeId && contents.isFocused()) windowOf(tab.surface)?.webContents.focus()
    }

    contents.setWindowOpenHandler((details) => {
      const { postBody } = details
      const loadOptions: LoadURLOptions = {
        ...(details.referrer.url ? { httpReferrer: details.referrer } : {}),
        ...(postBody ? {
          postData: postBody.data,
          extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ''}`
        } : {})
      }
      setImmediate(() => { if (owned()) openFromPage(tab, details.url, details.disposition === 'background-tab', loadOptions) })
      return { action: 'deny' }
    })
    contents.on('will-frame-navigate', (details) => {
      if (!isFrameUrlAllowed(details.url, details.isMainFrame)) details.preventDefault()
    })
    contents.on('will-redirect', (details) => {
      if (!isFrameUrlAllowed(details.url, details.isMainFrame)) details.preventDefault()
    })
    contents.on('will-prevent-unload', (event) => event.preventDefault())
    contents.on('select-client-certificate', (event, _url, _list, callback) => {
      // 默认会自动交出第一张本机证书，等于暴露身份
      event.preventDefault()
      ;(callback as (certificate?: Electron.Certificate) => void)()
    })
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !owned()) return
      const run = shortcut(tab.surface, input)
      if (!run) return
      event.preventDefault()
      // 等按键事件处理完再执行，其中可能销毁当前网页
      if (!input.isAutoRepeat) setImmediate(() => { if (owned()) run() })
    })
    contents.on('context-menu', (_event, params) => { if (owned()) showMenu(tab, contents, params) })
    contents.on('console-message', (event) => {
      if (owned() && (options.isBrowserAgentEnabled?.() ?? true) && (tab.ownerTaskId || tab.agentShared || options.isAllUserTabsShared?.())) appendTabConsoleLog(tab.consoleLogs, event)
    })

    contents.on('did-start-navigation', (details) => {
      if (!owned() || !details.isMainFrame || details.isSameDocument || !isFrameUrlAllowed(details.url, true)) return
      tab.url = tab.wanted = details.url
      tab.error = undefined
      update()
    })
    contents.on('did-navigate', (_event, url) => {
      if (!owned()) return
      tab.url = url
      tab.title = ''
      tab.error = tab.lastError = undefined
      tab.consoleLogs.length = 0
      dropRetried()
      update()
    })
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (!owned() || !isMainFrame) return
      tab.url = tab.wanted = url
      update()
    })
    contents.on('page-title-updated', (_event, title) => {
      if (!owned() || tab.error) return
      tab.title = cleanTitle(title)
      changed()
    })
    contents.on('did-start-loading', () => {
      if (!owned()) return
      tab.loading = true
      changed()
    })
    contents.on('did-stop-loading', () => {
      if (!owned()) return
      tab.loading = false
      if (!tab.error && tab.lastError) tab.error = tab.lastError
      else if (!tab.error && contents.getURL()) {
        // 导航中途停下或变成下载时，地址栏回到仍在显示的网页
        const history = contents.navigationHistory
        tab.url = tab.wanted = contents.getURL()
        // 后退到缓存的网页时不一定再发标题事件
        tab.title = cleanTitle(history.getEntryAtIndex(history.getActiveIndex())?.title ?? '') || tab.title
      }
      update()
    })
    contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
      if (!owned() || !isMainFrame || code === -3) return
      dropRetried()
      fail(loadError(code))
    })
    contents.on('render-process-gone', () => { if (owned()) fail('网页已崩溃，请刷新重试') })
    // 网页自己调用 window.close()
    contents.on('destroyed', () => {
      if (tab.view !== view) return
      detach(tab)
      tab.view = undefined
      void removeTab(tab.id).catch(() => {})
    })
    return view
  }

  const service: EmbeddedBrowserService = {
    snapshot: (sender) => snapshot((sender && surfaceOf(sender)) ?? home),
    newTab(sender, auto = false) {
      assertReady()
      const surface = (sender && surfaceOf(sender)) ?? home
      const tab = addTab(surface)
      tab.auto = auto
      activate(tab)
      send(windowOf(surface), 'private-tabs:focus-address')
      return tab.id
    },
    async navigate(input, assertAllowed) {
      assertReady()
      const tab = findTab(input.tabId)
      const url = parseAddress(input.address)
      const scopeKey = sessionKeyOf(tab)
      const opened = openSession(scopeKey, input.proxy)
      tab.wanted = url
      if (!tab.view) {
        tab.url = url
        tab.loading = true
        changed()
      }
      try {
        await opened.ready
        assertAllowed?.()
      } catch (reason) {
        if (tabs.includes(tab) && tab.wanted === url) {
          tab.url = tab.wanted = ''
          tab.loading = false
          changed()
        }
        throw reason
      }
      // 等待期间标签被关闭，或用户又输入了别的网址
      if (sessions.get(scopeKey) !== opened || clearing || !tabs.includes(tab) || tab.wanted !== url) return
      load(tab, opened.session, url)
    },
    select(tabId) {
      assertUsable()
      activate(findTab(tabId))
    },
    command(tabId, command) {
      assertUsable()
      runCommand(findTab(tabId), command)
    },
    async closeTab(tabId) {
      assertUsable()
      await removeTab(tabId)
    },
    async closeAll() {
      assertUsable()
      await clearAll()
    },
    setBounds(sender, value) {
      assertUsable()
      const surface = surfaceOf(sender)
      const window = surface && windowOf(surface)
      if (!surface || !window) return
      closingWindows.delete(window)
      surface.bounds = value
      layout()
    },
    async capture(sender) {
      assertUsable()
      const surface = (sender && surfaceOf(sender)) ?? home
      const tab = activeTab(surface)
      const view = tab?.view
      const window = windowOf(surface)
      if (!view || !window || !view.getVisible() || !window.isVisible() || window.isMinimized() || !view.webContents.getURL()) return null
      // 窗口被完全遮挡时截图可能迟迟不返回
      const image = await within(view.webContents.capturePage().catch(() => undefined), CAPTURE_TIMEOUT_MS)
      return image && !image.isEmpty() && tab.view === view ? image.toDataURL() : null
    },
    async detachTab(tabId, atCursor = false) {
      assertReady()
      const tab = findTab(tabId)
      // 独立窗口里唯一的标签已经是单独一个窗口
      if (tab.surface !== home && tabsOf(tab.surface).length === 1) return
      await openWindow(tab, atCursor)
    },
    attachAll(sender) {
      assertReady()
      const surface = surfaceOf(sender)
      if (!surface || surface === home) return
      const main = mainWindow()
      if (!main) throw new Error('主窗口没有打开，无法收回')
      const shown = surface.activeId
      // 自动补的空白标签不留着；用户自己开的可能正在输入网址，要保留
      tabs = tabs.filter((tab) => tab.surface !== home || !tab.auto || hasPage(tab))
      returnTabs(surface, true)
      home.activeId = shown
      destroyWindow(surface)
      layout()
      changed()
      // 主窗口可能停在别的页面，收回后要让用户看到网页
      send(main, 'app:navigate', 'private-browser')
      if (main.isMinimized()) main.restore()
      main.show()
    },
    setTabAgentShared(tabId, shared) {
      assertUsable()
      const tab = findTab(tabId)
      if (tab.ownerTaskId) return
      const next = shared === true
      if (Boolean(tab.agentShared) === next) return
      // 授权切换（开启与撤销）均清空控制台缓存，避免暴露授权前的历史控制台日志
      tab.consoleLogs.length = 0
      tab.agentShared = next || undefined
      if (!next) notifyAccessChanged(tabId)
      changed()
    },
    agentBridge() {
      const toRecord = (tab: Tab): EmbeddedBrowserAgentTabRecord => ({
        id: tab.id, url: tab.url, title: tab.title, loading: tab.loading,
        canGoBack: tab.canGoBack, canGoForward: tab.canGoForward,
        ...(tab.error ? { error: tab.error } : {}),
        active: tab.surface.activeId === tab.id,
        ...(tab.ownerTaskId ? { ownerTaskId: tab.ownerTaskId } : {}),
        ...(tab.ownerRunId ? { ownerRunId: tab.ownerRunId } : {}),
        ...(tab.ownerLabel ? { ownerLabel: tab.ownerLabel } : {}),
        agentShared: tab.agentShared === true,
        ...(tab.view ? { view: tab.view } : {}),
        consoleLogs: tab.consoleLogs
      })
      return {
        isUsable() {
          if (!supported) return { ok: false, error: '当前安装包浏览器内核过旧，需升级安装包后使用' }
          if (disposed) return { ok: false, error: '内置浏览器已关闭' }
          if (clearing) return { ok: false, error: '内置浏览器正在清除会话数据，请稍候重试' }
          return { ok: true }
        },
        listTabs: () => tabs.map(toRecord),
        getTab: (tabId) => { const found = tabs.find((item) => item.id === tabId); return found ? toRecord(found) : undefined },
        openTab(owner) {
          assertReady()
          const tab = addTab(home)
          tab.ownerTaskId = owner.taskId
          tab.ownerRunId = owner.runId
          tab.ownerLabel = owner.label ? cleanTitle(owner.label).slice(0, 32) : undefined
          const currentActive = activeTab(home)
          if (!currentActive || !hasPage(currentActive)) home.activeId = tab.id
          layout()
          changed()
          return tab.id
        },
        async navigate(tabId, address, assertAllowed) { await service.navigate({ tabId, address }, assertAllowed) },
        select(tabId) { service.select(tabId) },
        command(tabId, command) { service.command(tabId, command) },
        closeTab(tabId) { return service.closeTab(tabId) },
        ensureHostAttached(tabId) {
          assertUsable()
          const tab = findTab(tabId)
          if (!tab.view) throw new Error('标签尚未加载网页')
          if (tab.parent && alive(tab.parent)) {
            if (!tab.view.getVisible()) ensureViewHasViewportBounds(tab.view)
            return { window: tab.parent, wasHidden: !tab.view.getVisible() }
          }
          const target = windowOf(tab.surface) ?? (alive(hiddenHost) ? hiddenHost : (hiddenHost = createHiddenAgentHostWindow()))
          detach(tab)
          target.contentView.addChildView(tab.view)
          tab.parent = target
          ensureViewHasViewportBounds(tab.view)
          tab.view.setVisible(false)
          return { window: target, wasHidden: true }
        },
        onCleared(listener) {
          clearListeners.add(listener)
          return () => { clearListeners.delete(listener) }
        },
        onAccessChanged(listener) {
          accessListeners.add(listener)
          return () => { accessListeners.delete(listener) }
        },
        clearSharedConsoleLogs(includeManuallyShared = false) {
          for (const tab of tabs) {
            if (!tab.ownerTaskId && (includeManuallyShared || !tab.agentShared)) tab.consoleLogs.length = 0
          }
        }
      }
    },
    accepts(sender) {
      return !!surfaceOf(sender)
    },
    dispose() {
      disposed = true
      disposing ??= (async () => {
        clearTimeout(broadcastTimer)
        const work = clearAll()
        for (const surface of [...popped]) destroyWindow(surface)
        destroyHiddenHost()
        await within(work, DISPOSE_TIMEOUT_MS)
      })()
      return disposing
    }
  }
  return service
}

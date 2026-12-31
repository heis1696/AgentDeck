// 浏览器：网页由 WebContentsView 绘制，叠在主窗口的浏览器页或独立窗口上。
// 网址、标题和代理只进快照，不得写日志或落盘。设计见 docs/plan/private-browser.md §7。
import {
  clipboard, dialog, Menu, session, WebContentsView,
  type BrowserWindow, type DownloadItem, type LoadURLOptions, type MenuItemConstructorOptions,
  type Session, type WebContents
} from 'electron'
import { randomUUID } from 'node:crypto'
import type { ExternalProxy } from '../../../shared/browser/external'
import {
  EMBEDDED_BROWSER_TABS_MAX, EMBEDDED_TABS_MIN_ELECTRON,
  type EmbeddedBrowserTab, type EmbeddedBrowserCommand, type EmbeddedBrowserTabNavigateInput, type EmbeddedBrowserSnapshot, type EmbeddedViewBounds
} from '../../../shared/browser/embedded'
import { isFrameUrlAllowed, isPageUrl, parseAddress } from './tab-url'
import { createTabWindow } from './tab-window'

export interface EmbeddedBrowserOptions {
  getMainWindow: () => BrowserWindow | null
  /** 独立窗口加载的渲染入口，带 ?window=private-tabs */
  resolveTarget: () => { devUrl?: string; htmlPath: string }
  preloadPath: string
  iconPath: string
}

export interface EmbeddedBrowserService {
  /** 每个窗口只看到自己的标签；省略 sender = 主窗口 */
  snapshot(sender?: WebContents): EmbeddedBrowserSnapshot
  /** auto：界面自动补的空白标签，收回独立窗口时可以去掉 */
  newTab(sender?: WebContents, auto?: boolean): string
  navigate(input: EmbeddedBrowserTabNavigateInput): Promise<void>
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
  view?: WebContentsView
  parent?: BrowserWindow
}

interface Current { session: Session; proxy: ExternalProxy; ready: Promise<void> }

const CLEAR_TIMEOUT_MS = 10_000
const DISPOSE_TIMEOUT_MS = 2_500
const CAPTURE_TIMEOUT_MS = 2_000
/** 卡死的网页不会响应关闭，超过这个时间就结束它的渲染进程 */
const CLOSE_TIMEOUT_MS = 1_000
const BROADCAST_MS = 50
const CLEAR_FAILED = '部分数据没能清除，退出 AgentDeck 后会释放'
const CLIPBOARD_WRITE = 'clipboard-sanitized-write'

const alive = (window: BrowserWindow | null | undefined): window is BrowserWindow => !!window && !window.isDestroyed()
const cleanTitle = (title: string): string => title.replace(/\p{Cc}/gu, '').slice(0, 200)

/** 等待有上限；到时返回 undefined，原操作继续在后台进行 */
function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout
  return Promise.race([
    work,
    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms) })
  ]).finally(() => clearTimeout(timer))
}

function loadError(code: number): string {
  const reason = [-105, -137].includes(code) ? '找不到这个网站，请检查网址'
    : [-111, -115, -120, -121, -127, -130, -136, -140].includes(code) ? '代理连不上，请检查代理设置'
      : code <= -200 && code > -300 ? '网站的证书不安全，已停止打开'
        : code === -106 ? '没有连接网络'
          : [-7, -100, -101, -102, -103, -104, -108, -109, -118].includes(code) ? '连不上这个网站'
            : '网页打不开'
  return `${reason}（错误 ${code}）`
}

const sameProxy = (a: ExternalProxy, b: ExternalProxy): boolean =>
  a.mode === b.mode && (a.mode !== 'custom' || b.mode !== 'custom' || a.server === b.server)

/** 正处在「加载失败、警告即将输出」这一小段时间里的网页 */
const failing = new Set<WebContents>()
let restoreWarning: (() => void) | undefined

/**
 * Electron 在 did-fail-provisional-load 与 did-fail-load 之间同步输出一条带完整网址的警告（含子框架）。
 * 只在这一小段时间里丢掉它；多个网页同时失败时共用一层包装，全部结束才恢复。
 */
function muteLoadWarning(contents: WebContents): void {
  const done = () => {
    if (failing.delete(contents) && !failing.size) restoreWarning?.()
  }
  contents.on('did-fail-provisional-load', (_event, code) => {
    if (code === -3) return
    failing.add(contents)
    if (!restoreWarning) {
      const original = process.emitWarning
      process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
        if (String(warning).startsWith('Failed to load URL:')) return
        ;(original as (...args: unknown[]) => void).call(process, warning, ...rest)
      }) as typeof process.emitWarning
      restoreWarning = () => {
        process.emitWarning = original
        restoreWarning = undefined
      }
    }
    // did-fail-load 没有到来时的兜底
    setImmediate(done)
  })
  contents.on('did-fail-load', done)
}

/** 去掉应用名与 Electron，Chrome 只保留主版本，与普通 Chrome 一致 */
function plainUserAgent(value: string): string {
  return value
    .replace(/(\(KHTML, like Gecko\)) .*?(Chrome\/\d+)\S*/, '$1 $2.0.0.0')
    .replace(/ (?:Electron|AgentDeck)\/\S+/gi, '')
}

function prepareSession(target: Session, downloads: Set<DownloadItem>): void {
  // 必须最先关闭：拼写检查会从 Google 下载词典
  target.setSpellCheckerEnabled(false)
  target.setUserAgent(plainUserAgent(target.getUserAgent()))
  target.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === CLIPBOARD_WRITE))
  target.setPermissionCheckHandler((_contents, permission) => (permission as string) === CLIPBOARD_WRITE)
  target.setDevicePermissionHandler(() => false)
  target.setDisplayMediaRequestHandler((_request, callback) => callback(null))
  target.on('will-download', (_event, item) => {
    // 不设保存路径，Electron 就会弹出系统保存对话框，取消即中止。
    // 不用 file-dialog.ts：它会把保存目录写进 userData
    item.setSaveDialogOptions({ title: '保存下载的文件' })
    downloads.add(item)
    item.once('done', () => downloads.delete(item))
  })
}

/** close() 是异步的：网页的 unload 脚本跑完才真正销毁，必须等它结束再清除，否则可能写回数据 */
async function closeContents(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) return
  const gone = new Promise<void>((resolve) => contents.once('destroyed', () => resolve()))
  // 默认不等待 beforeunload
  contents.close()
  await within(gone, CLOSE_TIMEOUT_MS)
  if (contents.isDestroyed()) return
  contents.forcefullyCrashRenderer()
  contents.close()
  await gone
}

async function wipeSession(target: Session): Promise<void> {
  // 先断开连接，避免还在传输的响应写回数据
  const first = await Promise.allSettled([(async () => target.closeAllConnections())()])
  const rest = await Promise.allSettled([
    (async () => target.clearStorageData())(),
    (async () => target.clearCache())(),
    (async () => target.clearAuthCache())(),
    (async () => target.clearHostResolverCache())()
  ])
  if ([...first, ...rest].some((item) => item.status === 'rejected')) throw new Error(CLEAR_FAILED)
}

export function createEmbeddedBrowser(options: EmbeddedBrowserOptions): EmbeddedBrowserService {
  const supported = Number.parseInt(process.versions.electron ?? '', 10) >= EMBEDDED_TABS_MIN_ELECTRON
  let tabs: Tab[] = []
  let revision = 0
  const home: Surface = { bounds: null }
  const popped = new Set<Surface>()
  let current: Current | undefined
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
  const watched = new WeakSet<BrowserWindow>()
  const closingWindows = new WeakSet<BrowserWindow>()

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
      tabs: tabsOf(surface).map(({ id, url, title, loading, canGoBack, canGoForward, error: tabError }) => ({
        id, url, title, loading, canGoBack, canGoForward, ...(tabError ? { error: tabError } : {})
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

  /** requested 省略时沿用已有会话；与已有会话不同必须报错，不能悄悄改走别的网络 */
  function openSession(requested?: ExternalProxy): Current {
    if (current) {
      if (requested && !sameProxy(requested, current.proxy)) throw new Error('其他窗口已用另一种代理设置打开了网页，关掉所有网页后才能重选')
      return current
    }
    const proxy = requested ?? { mode: 'system' }
    const target = session.fromPartition(`private-tabs-${randomUUID()}`, { cache: false })
    prepareSession(target, downloads)
    const owns = () => current?.session === target
    const opened: Current = {
      session: target,
      proxy,
      ready: (async () => {
        // 让 current 先赋值；setProxy 同步抛错时才能正确撤销
        await Promise.resolve()
        try {
          await target.setProxy(proxy.mode === 'custom'
            ? { proxyRules: proxy.server, proxyBypassRules: '<-loopback>' }
            : { mode: proxy.mode })
        } catch {
          if (owns()) current = undefined
          // 不带原始错误，它可能含代理地址
          throw new Error('代理设置失败，网页没有打开')
        }
        if (owns()) {
          proxyMode = proxy.mode
          changed()
        }
      })()
    }
    current = opened
    return opened
  }

  function clearAll(limit = CLEAR_TIMEOUT_MS): Promise<void> {
    if (clearing) return clearing
    for (const tab of tabs) destroyView(tab)
    tabs = []
    for (const surface of surfaces()) surface.activeId = undefined
    for (const item of downloads) item.cancel()
    downloads.clear()
    if (current) uncleared.add(current.session)
    current = undefined
    const closed = Promise.all(closingContents)
    const work = Promise.all([...uncleared].map(async (target) => {
      await closed
      try { await wipeSession(target) } catch { return }
      uncleared.delete(target)
      // 超时之后才清完的，撤回失败提示
      if (!clearing && error && !uncleared.size) {
        error = undefined
        changed()
      }
    }))
    clearing = (async () => {
      await within(work, limit)
      clearing = undefined
      proxyMode = undefined
      error = uncleared.size ? CLEAR_FAILED : undefined
      for (const surface of [...popped]) destroyWindow(surface)
      changed()
    })()
    error = undefined
    changed()
    return clearing
  }

  /** 所有窗口都没有网页了就清除；只剩空白标签也算，否则数据会一直留着 */
  function clearIfUnused(): Promise<void> | undefined {
    if (!tabs.length || (current && !tabs.some(hasPage))) return clearAll()
    return undefined
  }

  // ---- 标签 ----

  function addTab(surface: Surface, index = tabs.length): Tab {
    if (tabs.length >= EMBEDDED_BROWSER_TABS_MAX) throw new Error(`最多打开 ${EMBEDDED_BROWSER_TABS_MAX} 个标签`)
    const tab: Tab = { surface, id: randomUUID(), url: '', wanted: '', title: '', loading: false, canGoBack: false, canGoForward: false }
    tabs.splice(index, 0, tab)
    return tab
  }

  function activate(tab: Tab): void {
    tab.surface.activeId = tab.id
    layout()
    changed()
  }

  function destroyView(tab: Tab): void {
    const view = tab.view
    if (!view) return
    view.setVisible(false)
    detach(tab)
    // 先清掉引用，之后到达的事件都会被忽略
    tab.view = undefined
    const closing = closeContents(view.webContents).finally(() => closingContents.delete(closing))
    closingContents.add(closing)
  }

  async function removeTab(id: string): Promise<void> {
    const tab = tabs.find((item) => item.id === id)
    if (!tab) return
    const { surface } = tab
    leave(tab)
    tabs = tabs.filter((item) => item !== tab)
    destroyView(tab)
    const cleared = clearIfUnused()
    if (cleared) return cleared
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
    if (!current || clearing || disposed || !tabs.includes(opener) || !isPageUrl(url)) return
    if (tabs.length >= EMBEDDED_BROWSER_TABS_MAX) return
    const { surface } = opener
    const tab = addTab(surface, tabs.indexOf(opener) + 1)
    // 后台标签里的网页不能抢走用户正在看的标签
    const switchTo = !background && surface.activeId === opener.id
    if (switchTo) surface.activeId = tab.id
    load(tab, current.session, url, loadOptions)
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
    if (key === 'w') return () => { void removeTab(tab.id).then(() => focusActive(surface)) }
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
      void removeTab(tab.id)
    })
    return view
  }

  return {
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
    async navigate(input) {
      assertReady()
      const tab = findTab(input.tabId)
      const url = parseAddress(input.address)
      const opened = openSession(input.proxy)
      tab.wanted = url
      if (!tab.view) {
        tab.url = url
        tab.loading = true
        changed()
      }
      try {
        await opened.ready
      } catch (reason) {
        if (tabs.includes(tab) && tab.wanted === url) {
          tab.url = tab.wanted = ''
          tab.loading = false
          changed()
        }
        throw reason
      }
      // 等待期间标签被关闭，或用户又输入了别的网址
      if (current !== opened || clearing || !tabs.includes(tab) || tab.wanted !== url) return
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
    accepts(sender) {
      return !!surfaceOf(sender)
    },
    dispose() {
      disposed = true
      disposing ??= (async () => {
        clearTimeout(broadcastTimer)
        const work = clearAll()
        for (const surface of [...popped]) destroyWindow(surface)
        await within(work, DISPOSE_TIMEOUT_MS)
      })()
      return disposing
    }
  }
}

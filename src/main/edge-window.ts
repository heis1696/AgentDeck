import path from 'node:path'
import { BrowserWindow, powerMonitor, screen, type Rectangle } from 'electron'
import type { AppSettings } from '../shared/types'
import { widgetAlwaysOnTopLevel, widgetThemeColor, writeWidgetAlwaysOnTop } from './quota-widget'

interface EdgeWindowOptions {
  resolveTarget: () => { url?: string; htmlPath: string }
  iconPath?: string
  preloadPath?: string
  onChange: () => void
}

export interface EdgeWindowController {
  open(): void
  hide(): void
  toggle(): void
  setExpanded(expanded: boolean): void
  isExpanded(): boolean
  isVisible(): boolean
  getWindow(): BrowserWindow | null
  applyTheme(theme: 'light' | 'dark', skin?: AppSettings['skin']): void
  dispose(): void
}

const MARGIN = 16
const RETRY_DELAYS = [500, 1500, 5000]

// Electron 的窗口坐标与 workArea 均为 DIP。展开时保持右边缘，底部空间不足时向上移。
function edgeBounds(expanded: boolean, current?: Rectangle): Rectangle {
  const area = (current ? screen.getDisplayMatching(current) : screen.getPrimaryDisplay()).workArea
  const width = Math.min(expanded ? 400 : 304, area.width)
  const height = Math.min(expanded ? 420 : 40, area.height)
  const right = current ? current.x + current.width : area.x + area.width - MARGIN
  const top = current?.y ?? area.y + MARGIN
  return {
    x: Math.max(area.x, Math.min(right, area.x + area.width) - width),
    y: Math.max(area.y, Math.min(top, area.y + area.height - height)),
    width,
    height
  }
}

export function createEdgeWindow(options: EdgeWindowOptions): EdgeWindowController {
  let window: BrowserWindow | null = null
  let visible = false
  let expanded = false
  let ready = false
  let disposed = false
  let backgroundColor = widgetThemeColor(undefined)
  let retryCount = 0
  let retryTimer: NodeJS.Timeout | undefined
  let displayTimer: NodeJS.Timeout | undefined
  let topTimer: NodeJS.Timeout | undefined
  let detachWindow: (() => void) | undefined
  let checkingTop = false
  let topAttempts = 0

  function active(win: BrowserWindow): boolean {
    return visible && ready && window === win && !win.isDestroyed()
  }

  function resize(win: BrowserWindow): void {
    if (window !== win || win.isDestroyed()) return
    try {
      const current = win.getBounds()
      const next = edgeBounds(expanded, current)
      if (current.x !== next.x || current.y !== next.y ||
        current.width !== next.width || current.height !== next.height) {
        win.setBounds(next)
      }
    } catch { /* 显示器切换时工作区可能暂时不可用 */ }
  }

  function checkTop(win: BrowserWindow, force = false, recheck = false): void {
    if (!active(win) || checkingTop) return
    if (force) topAttempts = 0
    checkingTop = true
    try {
      if (force || !win.isAlwaysOnTop()) {
        if (topAttempts >= 2) return
        topAttempts++
        if (writeWidgetAlwaysOnTop(win, true, widgetAlwaysOnTopLevel()) && win.isVisible()) {
          win.moveTop()
        }
      }
      if (win.isAlwaysOnTop()) topAttempts = 0
      clearTimeout(topTimer)
      if (topAttempts < 2 && (force || recheck || topAttempts > 0)) {
        topTimer = setTimeout(() => checkTop(win), 120)
      }
    } catch {
      // 原生窗口可能正在销毁。
    } finally {
      checkingTop = false
    }
  }

  function onPower(): void {
    console.info('[desktop] resume or unlock')
    if (window) checkTop(window, true)
  }

  function onDisplay(): void {
    const win = window
    if (!win || !active(win)) return
    checkTop(win, true)
    clearTimeout(displayTimer)
    displayTimer = setTimeout(() => {
      console.info('[desktop] display configuration changed')
      if (active(win)) resize(win)
    }, 200)
  }

  function cancelChecks(): void {
    clearTimeout(displayTimer)
    clearTimeout(topTimer)
  }

  function hide(): void {
    if (!visible) return
    visible = false
    expanded = false
    clearTimeout(retryTimer)
    retryTimer = undefined
    cancelChecks()
    if (window && !window.isDestroyed()) {
      if (window.isVisible()) window.hide()
      if (ready) resize(window)
    }
    options.onChange()
  }

  function present(win: BrowserWindow): void {
    if (!active(win)) return
    resize(win)
    win.showInactive()
    checkTop(win, true)
  }

  function destroyWindow(): void {
    const win = window
    window = null
    ready = false
    cancelChecks()
    detachWindow?.()
    detachWindow = undefined
    if (win && !win.isDestroyed()) win.destroy()
  }

  function recover(win: BrowserWindow | null): void {
    if (disposed || win !== window) return
    destroyWindow()
    if (!visible) return
    const delay = RETRY_DELAYS[retryCount++]
    if (delay === undefined) {
      hide()
      return
    }
    const timer = retryTimer = setTimeout(() => {
      if (retryTimer === timer && visible && !window) void create()
    }, delay)
  }

  async function create(): Promise<void> {
    let win: BrowserWindow | null = null
    try {
      win = window = new BrowserWindow({
        ...edgeBounds(expanded),
        frame: false,
        transparent: false,
        focusable: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        show: false,
        backgroundColor,
        ...(options.iconPath ? { icon: options.iconPath } : {}),
        webPreferences: {
          preload: options.preloadPath ?? path.join(__dirname, '../preload/index.js'),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false
        }
      })
      const current = win
      const failed = () => recover(current)
      const contents = current.webContents
      const blockInput = (event: Electron.Event) => event.preventDefault()
      const onClose = (event: Electron.Event) => {
        if (window !== current) return
        event.preventDefault()
        hide()
      }
      const onHide = () => {
        if (window === current) hide()
      }
      const verifyTop = () => checkTop(current)
      const onBlur = () => checkTop(current, false, true)
      const onReady = () => {
        if (window !== current || current.isDestroyed()) return
        ready = true
        present(current)
      }
      current.once('closed', failed)
      contents.once('render-process-gone', failed)
      contents.on('before-input-event', blockInput)
      contents.on('will-navigate', blockInput)
      contents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
      current.on('close', onClose)
      current.on('hide', onHide)
      current.on('blur', onBlur)
      current.on('focus', verifyTop)
      current.on('show', verifyTop)
      current.on('restore', verifyTop)
      current.on('always-on-top-changed', verifyTop)
      current.once('ready-to-show', onReady)
      detachWindow = () => {
        current.removeListener('closed', failed)
        contents.removeListener('render-process-gone', failed)
        contents.removeListener('before-input-event', blockInput)
        contents.removeListener('will-navigate', blockInput)
        current.removeListener('close', onClose)
        current.removeListener('hide', onHide)
        current.removeListener('blur', onBlur)
        current.removeListener('focus', verifyTop)
        current.removeListener('show', verifyTop)
        current.removeListener('restore', verifyTop)
        current.removeListener('always-on-top-changed', verifyTop)
        current.removeListener('ready-to-show', onReady)
      }
      const target = options.resolveTarget()
      if (target.url) {
        const url = new URL(target.url)
        url.searchParams.set('window', 'edge-bar')
        await current.loadURL(url.toString())
      } else {
        await current.loadFile(target.htmlPath, { query: { window: 'edge-bar' } })
      }
    } catch {
      recover(win)
    }
  }

  function open(): void {
    if (disposed || visible) return
    visible = true
    retryCount = 0
    if (window) present(window)
    else void create()
    if (visible) options.onChange()
  }

  screen.on('display-added', onDisplay)
  screen.on('display-removed', onDisplay)
  screen.on('display-metrics-changed', onDisplay)
  powerMonitor.on('resume', onPower)
  powerMonitor.on('unlock-screen', onPower)
  return {
    open,
    hide,
    toggle: () => visible ? hide() : open(),
    setExpanded(value) {
      if (!window || !active(window) || expanded === value) return
      expanded = value
      resize(window)
      options.onChange()
    },
    isExpanded: () => expanded,
    isVisible: () => visible,
    getWindow: () => window,
    applyTheme(theme, skin) {
      backgroundColor = widgetThemeColor(theme, skin)
      if (window && !window.isDestroyed()) window.setBackgroundColor(backgroundColor)
    },
    dispose() {
      if (disposed) return
      disposed = true
      screen.removeListener('display-added', onDisplay)
      screen.removeListener('display-removed', onDisplay)
      screen.removeListener('display-metrics-changed', onDisplay)
      powerMonitor.removeListener('resume', onPower)
      powerMonitor.removeListener('unlock-screen', onPower)
      clearTimeout(retryTimer)
      destroyWindow()
      hide()
    }
  }
}

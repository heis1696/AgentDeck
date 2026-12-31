// 浏览器弹出后的独立窗口：只承载界面，网页视图由 tabs.ts 加入。
import { BrowserWindow, screen, type Rectangle } from 'electron'
import type { EmbeddedBrowserOptions } from './tabs'

const TITLE = '浏览器 · AgentDeck'
const WIDTH = 1100
const HEIGHT = 760

/** 标题栏落在鼠标下，并保证整个窗口留在鼠标所在的屏幕内 */
function boundsAtCursor(): Rectangle {
  const cursor = screen.getCursorScreenPoint()
  const area = screen.getDisplayNearestPoint(cursor).workArea
  const width = Math.min(WIDTH, area.width)
  const height = Math.min(HEIGHT, area.height)
  return {
    x: Math.max(area.x, Math.min(cursor.x - 120, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(cursor.y - 16, area.y + area.height - height)),
    width, height
  }
}

export function createTabWindow(options: Omit<EmbeddedBrowserOptions, 'getMainWindow'>, atCursor = false): { window: BrowserWindow; loaded: Promise<void> } {
  const window = new BrowserWindow({
    width: WIDTH, height: HEIGHT, ...(atCursor ? boundsAtCursor() : {}), minWidth: 420, minHeight: 320,
    title: TITLE, show: false, autoHideMenuBar: true, icon: options.iconPath,
    webPreferences: { preload: options.preloadPath, contextIsolation: true, nodeIntegration: false, sandbox: false }
  })
  // 默认菜单带有刷新、关闭窗口和开发者工具的快捷键
  window.removeMenu()
  window.on('page-title-updated', (event) => event.preventDefault())
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.once('ready-to-show', () => { if (!window.isDestroyed()) window.show() })
  const load = async (): Promise<void> => {
    const target = options.resolveTarget()
    if (target.devUrl) {
      const url = new URL(target.devUrl)
      url.searchParams.set('window', 'private-tabs')
      await window.loadURL(url.toString())
    } else {
      await window.loadFile(target.htmlPath, { query: { window: 'private-tabs' } })
    }
  }
  return { window, loaded: load() }
}

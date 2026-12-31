// 无痕侧栏弹出后的独立窗口：只承载界面，网页视图由 tabs.ts 加入。
import { BrowserWindow } from 'electron'
import type { PrivateTabsOptions } from './tabs'

const TITLE = '无痕浏览 · AgentDeck'

export function createTabWindow(options: Omit<PrivateTabsOptions, 'getMainWindow'>): { window: BrowserWindow; loaded: Promise<void> } {
  const window = new BrowserWindow({
    width: 1100, height: 760, minWidth: 420, minHeight: 320,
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

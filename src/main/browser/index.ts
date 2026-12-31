import { app, type BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { ExternalBrowserService } from './external/service'
import { createEmbeddedBrowser, type EmbeddedBrowserOptions, type EmbeddedBrowserService } from './embedded/tabs'

/** 创建外部进程（无痕窗口、指纹环境）服务，并在后台清扫上次异常退出的遗留 */
export function startExternalBrowser(getWindow: () => BrowserWindow | null): ExternalBrowserService {
  // 放本机非漫游目录：浏览器数据不应随漫游配置同步到别的机器。
  // 按 userData 分目录，与单实例锁的粒度一致，开发版和正式版互不干扰
  const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local')
  const instance = createHash('sha256').update(app.getPath('userData').toLowerCase()).digest('hex').slice(0, 12)
  const service = new ExternalBrowserService({
    baseDir: path.join(local, 'AgentDeck-PrivateBrowser', instance),
    broadcast: (snapshot) => {
      const window = getWindow()
      if (window && !window.isDestroyed()) window.webContents.send('private-browser:updated', snapshot)
    }
  })
  void service.sweep().catch(() => {})
  return service
}

export function startEmbeddedBrowser(
  getMainWindow: EmbeddedBrowserOptions['getMainWindow'], resolveTarget: EmbeddedBrowserOptions['resolveTarget']
): EmbeddedBrowserService {
  return createEmbeddedBrowser({
    getMainWindow, resolveTarget,
    preloadPath: path.join(__dirname, '../preload/index.js'),
    iconPath: path.join(__dirname, '../../build/icon.png')
  })
}

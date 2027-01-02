import { app, type BrowserWindow } from 'electron'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { BrowserAgentController } from '../../shared/browser/agent'
import type { AppSettings } from '../../shared/types'
import { ExternalBrowserService } from './external/service'
import { createEmbeddedBrowser, type EmbeddedBrowserOptions, type EmbeddedBrowserService } from './embedded/tabs'
import { createEmbeddedBrowserAgentController } from './embedded/agent-controller'

export type BrowserAgentPolicySettings = Pick<AppSettings, 'browserAgentEnabled' | 'browserAgentAllowUserTabs'>
export type EmbeddedBrowserMainService = EmbeddedBrowserService & {
  syncAgentPolicy(next: BrowserAgentPolicySettings): void
}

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
  getMainWindow: EmbeddedBrowserOptions['getMainWindow'],
  resolveTarget: EmbeddedBrowserOptions['resolveTarget'],
  agentOptions?: {
    attachAgent: (controller: BrowserAgentController) => void
    isBrowserAgentEnabled?: () => boolean
    isAllUserTabsShared?: () => boolean
  }
): EmbeddedBrowserService {
  const service = createEmbeddedBrowser({
    getMainWindow, resolveTarget,
    preloadPath: path.join(__dirname, '../preload/index.js'),
    iconPath: path.join(__dirname, '../../build/icon.png'),
    isBrowserAgentEnabled: agentOptions?.isBrowserAgentEnabled,
    isAllUserTabsShared: agentOptions?.isAllUserTabsShared
  })
  if (agentOptions) {
    const controller = createEmbeddedBrowserAgentController(service.agentBridge())
    agentOptions.attachAgent(controller)
    const dispose = service.dispose.bind(service)
    service.dispose = async () => {
      try { controller.dispose() } catch { /* 截图目录清理失败不得阻断浏览器视图与会话销毁 */ }
      await dispose()
    }
  }
  return service
}

export function startEmbeddedBrowserWithAgent(
  getMainWindow: EmbeddedBrowserOptions['getMainWindow'],
  resolveTarget: EmbeddedBrowserOptions['resolveTarget'],
  attachAgent: (controller: BrowserAgentController) => void,
  getSettings: () => BrowserAgentPolicySettings | undefined
): EmbeddedBrowserMainService {
  let controller: BrowserAgentController | undefined
  let prevEnabled = getSettings()?.browserAgentEnabled !== false
  let prevAllowAll = getSettings()?.browserAgentAllowUserTabs === true
  const service = startEmbeddedBrowser(getMainWindow, resolveTarget, {
    attachAgent: (next) => {
      controller = next
      attachAgent(next)
    },
    isBrowserAgentEnabled: () => getSettings()?.browserAgentEnabled !== false,
    isAllUserTabsShared: () => getSettings()?.browserAgentAllowUserTabs === true
  })
  return Object.assign(service, {
    syncAgentPolicy(next: BrowserAgentPolicySettings) {
      const nextEnabled = next.browserAgentEnabled !== false
      const nextAllowAll = next.browserAgentAllowUserTabs === true
      if (prevEnabled && !nextEnabled) service.agentBridge().clearSharedConsoleLogs?.(true)
      if (prevAllowAll && !nextAllowAll) service.agentBridge().clearSharedConsoleLogs?.(false)
      if ((prevEnabled && !nextEnabled) || (prevAllowAll && !nextAllowAll)) {
        controller?.revokeAll?.('内置浏览器 Agent 权限已关闭或收紧')
      }
      prevEnabled = nextEnabled
      prevAllowAll = nextAllowAll
    }
  })
}

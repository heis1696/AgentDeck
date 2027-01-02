// 内置浏览器供 Agent 自动化控制器消费的窄内部桥接类型与辅助函数（不经 IPC 暴露）。
import { BrowserWindow, type WebContentsView } from 'electron'
import type { EmbeddedBrowserCommand } from '../../../shared/browser/embedded'
import {
  BROWSER_AGENT_CONSOLE_MAX_ENTRIES,
  BROWSER_AGENT_DEFAULT_VIEWPORT,
  type BrowserAgentConsoleEntry,
  type BrowserAgentConsoleLevel
} from '../../../shared/browser/agent'

export interface EmbeddedBrowserAgentTabRecord {
  id: string
  url: string
  title: string
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  error?: string
  active: boolean
  ownerTaskId?: string
  ownerRunId?: string
  ownerLabel?: string
  agentShared: boolean
  view?: WebContentsView
  consoleLogs: BrowserAgentConsoleEntry[]
}

export interface EmbeddedBrowserAgentBridge {
  isUsable(): { ok: true } | { ok: false; error: string }
  listTabs(): EmbeddedBrowserAgentTabRecord[]
  getTab(tabId: string): EmbeddedBrowserAgentTabRecord | undefined
  openTab(owner: { taskId: string; runId: string; label?: string }): string
  navigate(tabId: string, address: string, assertAllowed?: () => void): Promise<void>
  select(tabId: string): void
  command(tabId: string, command: EmbeddedBrowserCommand): void
  closeTab(tabId: string): Promise<void>
  ensureHostAttached(tabId: string): { window: BrowserWindow; wasHidden: boolean }
  /** 清除完成通知：返回 false 表示关联资源（如临时截图）未能全部清除，需进入失败重试提示 */
  onCleared(listener: () => void | boolean): () => void
  /** 标签共享撤销、关闭或全局清除时通知控制器立即中止相关在途/排队操作（tabId 缺省表示全局清除） */
  onAccessChanged(listener: (tabId?: string) => void): () => void
  /** 权限关闭/收紧时清空对应用户标签控制台缓存（includeManuallyShared=true 表示连同单标签共享的缓存一并清空） */
  clearSharedConsoleLogs?(includeManuallyShared?: boolean): void
  /** @deprecated 由 clearSharedConsoleLogs 替代 */
  clearUnsharedConsoleLogs?(): void
}

export function appendTabConsoleLog(
  logs: BrowserAgentConsoleEntry[],
  event: { level?: string; message?: string; sourceId?: string; lineNumber?: number }
): void {
  const raw = typeof event.level === 'string' ? event.level : 'info'
  const level: BrowserAgentConsoleLevel = raw === 'error' || raw === 'warning' || raw === 'verbose' ? raw : 'info'
  logs.push({
    ts: Date.now(),
    level,
    message: String(event.message ?? '').slice(0, 1000),
    ...(event.sourceId ? { source: String(event.sourceId).slice(0, 200) } : {}),
    ...(typeof event.lineNumber === 'number' && event.lineNumber > 0 ? { line: event.lineNumber } : {})
  })
  if (logs.length > BROWSER_AGENT_CONSOLE_MAX_ENTRIES) {
    logs.splice(0, logs.length - BROWSER_AGENT_CONSOLE_MAX_ENTRIES)
  }
}

export function createHiddenAgentHostWindow(): BrowserWindow {
  return new BrowserWindow({
    show: false,
    x: -20000,
    y: -20000,
    width: BROWSER_AGENT_DEFAULT_VIEWPORT.width,
    height: BROWSER_AGENT_DEFAULT_VIEWPORT.height,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
}

export function ensureViewHasViewportBounds(view: WebContentsView): void {
  const rect = view.getBounds()
  if (!rect.width || !rect.height) {
    view.setBounds({ x: 0, y: 0, ...BROWSER_AGENT_DEFAULT_VIEWPORT })
  }
}

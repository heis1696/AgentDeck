import { app, ipcMain, Menu, Tray, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import path from 'node:path'
import type { AttentionSnapshot, AttentionState } from '../../shared/attention'
import type { PublishedPermission } from '../../shared/permission-protocol'
import type { TaskRuntimeUpdate } from '../../shared/runtime-status'
import { DEFAULT_QUOTA_WIDGET_SHORTCUT } from '../../shared/subscriptions'
import type { Task } from '../../shared/types'
import { hudSnapshot } from '../attention/hud-snapshot'
import { AttentionQueue } from '../attention/queue'
import { createEdgeWindow } from '../edge-window'
import { atomicWriteJson, readJsonFile } from '../persistence'

interface HostOptions {
  storageDir?: string
  iconPath: string
  resolveTarget(): { url?: string; htmlPath: string }
  main(): BrowserWindow | null
  focusMain(): void
  toggleQuota(): void
  quit(): void
  pendingAll(): Array<{ taskId: string; request: PublishedPermission }>
  agentName?(agentId: string): string | undefined
}

export function createAttentionHost(options: HostOptions) {
  const preferenceFile = path.join(options.storageDir ?? app.getPath('userData'), 'attention-hud.json')
  let preference: boolean | undefined
  try {
    const saved = readJsonFile<{ visible?: unknown } | null>(preferenceFile, null)
    if (typeof saved?.visible === 'boolean') preference = saved.visible
  } catch {
    console.warn('[desktop] could not read HUD preference')
  }
  let state: AttentionState = { running: 0, pending: [], failures: [] }
  let revision = 0
  let disposed = false
  let tray: Tray | null = null
  let menuKey = ''
  let publishedVisibility = false
  const edge = createEdgeWindow({ ...options, onChange: publish })
  const queue = new AttentionQueue({
    pendingAll: options.pendingAll,
    agentName: options.agentName,
    onChange(next) {
      state = next
      publish()
    }
  })

  function focusTask(id: string) {
    options.focusMain()
    const win = options.main()
    if (!win || win.isDestroyed()) return
    const send = () => {
      if (win === options.main() && !win.isDestroyed()) win.webContents.send('task:focus', id)
    }
    if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', send)
    else send()
  }

  function updateTray() {
    if (!tray) return
    const { pending, running, failures } = state
    const visible = edge.isVisible()
    const summary = `待处理 ${pending.length} · 运行 ${running}` + (failures.length ? ` · 失败未读 ${failures.length}` : '')
    const key = summary + visible
    if (key === menuKey) return
    // Tray and OS tooltip never contain titles, questions, tool arguments or account data.
    tray.setToolTip(`AgentDeck · ${summary}`)
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主窗口', click: options.focusMain },
      { label: summary, enabled: !!(pending.length || failures.length), click: () => {
        const current = queue.snapshot()
        const next = current.pending[0] ?? current.failures[0]
        if (next) focusTask(next.taskId)
      } },
      { label: visible ? '隐藏屏幕边缘条（桌面 HUD）' : '显示屏幕边缘条（桌面 HUD）', click: () => {
        try { setVisible(!edge.isVisible()) } catch { console.warn('[desktop] could not save HUD preference') }
      } },
      { label: `订阅配额小窗（${DEFAULT_QUOTA_WIDGET_SHORTCUT}）`, click: options.toggleQuota },
      { type: 'separator' },
      { label: '退出（结束后台任务）', click: options.quit }
    ]))
    menuKey = key
  }

  function snapshot(): AttentionSnapshot {
    const expanded = edge.isExpanded()
    return { ...hudSnapshot(state, expanded), revision, expanded, visible: edge.isVisible() }
  }

  function setVisible(visible: boolean): void {
    if (preference !== visible) {
      try { atomicWriteJson(preferenceFile, { visible }) }
      catch { throw new Error('无法保存桌面 HUD 可见性') }
      preference = visible
    }
    if (visible) edge.open()
    else edge.hide()
  }

  function publish() {
    if (disposed) return
    revision++
    try { updateTray() } catch { /* Tray unavailable during shell restart. */ }
    const visible = edge.isVisible()
    if (publishedVisibility !== visible) {
      publishedVisibility = visible
      const main = options.main()
      try {
        if (main && !main.isDestroyed()) main.webContents.send('attention:visibility', visible)
      } catch { /* Reload pulls the current visibility. */ }
    }
    const win = edge.getWindow()
    if (!win || win.isDestroyed()) return
    try { win.webContents.send('attention:updated', snapshot()) } catch { /* Reload pulls a fresh snapshot. */ }
  }

  function owns(event: IpcMainInvokeEvent, win: BrowserWindow | null) {
    return !disposed && win && !win.isDestroyed() && event.sender === win.webContents &&
      event.senderFrame && event.senderFrame === event.sender.mainFrame
  }

  function checkSender(event: IpcMainInvokeEvent, edgeOnly = false) {
    if (!owns(event, edge.getWindow()) && (edgeOnly || !owns(event, options.main()))) throw new Error('窗口不可用')
  }

  ipcMain.handle('attention:snapshot', event => {
    checkSender(event)
    queue.permissionsChanged()
    return snapshot()
  })
  ipcMain.handle('attention:set-expanded', (event, value: unknown) => {
    checkSender(event, true)
    if (typeof value !== 'boolean') throw new Error('展开状态无效')
    edge.setExpanded(value)
  })
  ipcMain.handle('attention:set-visible', (event, value: unknown) => {
    if (!owns(event, options.main())) throw new Error('窗口不可用')
    if (typeof value !== 'boolean') throw new Error('可见性状态无效')
    setVisible(value)
  })
  ipcMain.handle('attention:open-task', (event, id: unknown) => {
    checkSender(event)
    const current = queue.snapshot()
    if (typeof id !== 'string' || ![...current.pending, ...current.failures].some(item => item.taskId === id)) {
      throw new Error('待处理项已失效')
    }
    focusTask(id)
  })
  ipcMain.handle('attention:mark-seen', (event, key: unknown) => {
    checkSender(event)
    if (typeof key !== 'string' || !key) throw new Error('失败标记无效')
    queue.markSeen(key)
  })

  // Record lifecycle metadata only. A single child exit does not warrant rebuilding all windows.
  const gone = (_event: Electron.Event, details: Electron.Details) => {
    console.warn('[desktop] child-process-gone', details.type, details.reason, details.exitCode)
  }
  app.on('child-process-gone', gone)
  try {
    tray = new Tray(options.iconPath)
    tray.on('click', options.focusMain)
    updateTray()
  } catch {
    tray?.destroy()
    tray = null
  }
  if (preference === true) edge.open()
  return {
    tray, queue, checkSender, applyTheme: edge.applyTheme,
    onRunnerUpdate(channel: string, payload: unknown) {
      if (channel === 'task:permission') queue.permissionsChanged()
      if (channel === 'task:updated') queue.update(payload as Task)
      if (channel === 'task:runtime-status') queue.updateRuntime(payload as TaskRuntimeUpdate)
    },
    dispose() {
      if (disposed) return
      disposed = true
      app.off('child-process-gone', gone)
      for (const name of ['snapshot', 'set-expanded', 'set-visible', 'open-task', 'mark-seen']) ipcMain.removeHandler('attention:' + name)
      queue.dispose()
      edge.dispose()
      tray?.destroy()
      tray = null
    }
  }
}

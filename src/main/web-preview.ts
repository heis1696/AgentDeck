import * as electron from 'electron'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { createWebPicker, type PickDestination, type ToolbarPickState } from './web-preview/picker'
import { TOOLBAR, TOOLBAR_HEIGHT } from './web-preview/toolbar'

function httpUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('网页地址必须是 HTTP 或 HTTPS URL')
  let url: URL
  try { url = new URL(value) } catch { throw new Error('网页地址必须是 HTTP 或 HTTPS URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('网页地址必须是 HTTP 或 HTTPS URL')
  return url.href
}

function isHttpUrl(value: string): boolean {
  try { httpUrl(value); return true } catch { return false }
}

/** Each preview owns an in-memory session and is destroyed with its parent. */
export async function openWebPreview(parent: BrowserWindow, value: unknown, destination?: PickDestination): Promise<void> {
  const { BrowserWindow, WebContentsView, session, shell }: typeof electron = electron
  const initialUrl = httpUrl(value)
  if (parent.isDestroyed()) throw new Error('主窗口已关闭')
  const parentContents = parent.webContents
  const previewSession = session.fromPartition(`web-preview-${randomUUID()}`, { cache: false })
  previewSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  previewSession.setPermissionCheckHandler(() => false)
  previewSession.on('will-download', (event) => event.preventDefault())
  const window = new BrowserWindow({
    parent, modal: false, width: 1000, height: 720, minWidth: 420, minHeight: 240,
    title: '网页窗口 · AgentDeck', show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  })
  const view = new WebContentsView({ webPreferences: {
    session: previewSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
    webSecurity: true, webviewTag: false
  } })
  window.contentView.addChildView(view)
  const remote = view.webContents
  // 默认策略会把全部内网 IP 暴露给网页
  remote.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  let currentUrl = initialUrl
  let failed = false
  let loaded = false
  let revision = 0
  let pickState: ToolbarPickState = { phase: 'idle' }
  const canPick = () => loaded && !failed && !remote.isLoadingMainFrame()
  const resize = () => {
    if (window.isDestroyed()) return
    const [width, height] = window.getContentSize()
    const y = TOOLBAR_HEIGHT + (pickState.message ? 28 : 0)
    view.setBounds({ x: 0, y, width, height: Math.max(0, height - y) })
  }
  const update = () => {
    if (window.isDestroyed() || remote.isDestroyed()) return
    view.setVisible(!failed && pickState.phase !== 'review')
    const state = { url: currentUrl, back: remote.navigationHistory.canGoBack(), forward: remote.navigationHistory.canGoForward(), failed, canPick: canPick() }
    void window.webContents.executeJavaScript(`window.setPreviewState(${JSON.stringify(state)})`).catch(() => {})
  }
  const picker = createWebPicker(parent, window, view, destination, state => {
    if (window.isDestroyed() || remote.isDestroyed()) return
    pickState = state
    resize()
    update()
    if (state.phase === 'review' || (state.phase === 'idle' && state.focus)) window.webContents.focus()
    void window.webContents.executeJavaScript(`window.setPickState(${JSON.stringify(state)}, ${++revision})`).catch(() => {})
  })
  const reset = () => {
    picker.reset()
    if (pickState.message) {
      pickState = { phase: 'idle' }
      resize()
      void window.webContents.executeJavaScript(`window.setPickState({ phase: 'idle' }, ${++revision})`).catch(() => {})
    }
  }
  const load = (url: string) => {
    reset()
    loaded = false
    failed = false
    currentUrl = url
    update()
    return remote.loadURL(url)
  }
  const closeOnParent = () => { if (!window.isDestroyed()) window.destroy() }
  const parentNavigation = (_event: Electron.Event, _url: string, inPlace: boolean, isMainFrame: boolean) => {
    if (isMainFrame && !inPlace) closeOnParent()
  }
  parent.once('closed', closeOnParent)
  window.on('closed', () => {
    parent.removeListener('closed', closeOnParent)
    parentContents.removeListener('did-start-navigation', parentNavigation)
    if (!remote.isDestroyed()) remote.close()
  })
  parentContents.on('did-start-navigation', parentNavigation)
  window.on('resize', () => {
    if (pickState.phase === 'picking') reset()
    resize()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('page-title-updated', (event, title) => {
    event.preventDefault()
    const [command, , id] = title.split(':', 3)
    if (remote.isDestroyed()) return
    picker.command(command, id, canPick())
    if (command === 'back' && remote.navigationHistory.canGoBack()) { reset(); remote.navigationHistory.goBack() }
    if (command === 'forward' && remote.navigationHistory.canGoForward()) { reset(); remote.navigationHistory.goForward() }
    if (command === 'retry' || (command === 'reload' && failed)) void load(currentUrl).catch(() => {})
    else if (command === 'reload') { reset(); remote.reload() }
    if (command === 'external' && isHttpUrl(currentUrl)) void shell.openExternal(currentUrl).catch(() => {})
  })
  remote.setWindowOpenHandler(() => ({ action: 'deny' }))
  remote.on('will-frame-navigate', (details) => { if (!isHttpUrl(details.url)) details.preventDefault() })
  remote.on('will-redirect', (details, url) => { if (!isHttpUrl(url)) details.preventDefault() })
  remote.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape' && picker.escape()) event.preventDefault()
  })
  remote.on('did-start-navigation', (_event, url, inPlace, isMainFrame) => {
    if (!isMainFrame) return
    if (!inPlace) loaded = false
    reset()
    if (isHttpUrl(url)) { currentUrl = url; failed = false; update() }
  })
  remote.on('did-stop-loading', () => { loaded = !failed; update() })
  remote.on('render-process-gone', () => { reset(); loaded = false; failed = true; update() })
  remote.on('did-navigate', (_event, url) => { currentUrl = url; failed = false; update() })
  remote.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) { currentUrl = url; update() } })
  remote.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) {
      reset()
      if (isHttpUrl(url)) currentUrl = url
      loaded = false
      failed = true
      update()
    }
  })
  let toolbarReady = false
  try {
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(TOOLBAR)}`)
    toolbarReady = true
    if (window.isDestroyed() || remote.isDestroyed()) throw new Error('网页窗口已关闭')
    resize()
    update()
    window.show()
    await load(initialUrl)
  } catch (error) {
    // A failed page remains open so the user can retry; setup failures have no usable toolbar.
    if (!window.isDestroyed() && !toolbarReady) window.destroy()
    throw error
  }
}

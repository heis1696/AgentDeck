import * as electron from 'electron'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'

const TOOLBAR_HEIGHT = 48
const TOOLBAR = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}body{margin:0;color:#222630;background:#fff;font:14px system-ui,'Microsoft YaHei',sans-serif}
nav{height:48px;display:flex;align-items:center;gap:3px;padding:8px;border-bottom:1px solid #dfe3ea}
button{border:0;border-radius:8px;background:none;color:inherit;padding:5px 9px;font:inherit;cursor:pointer}
button:hover,button:focus-visible{background:#f0f2f6;color:#4855ca}button:disabled{opacity:.35;cursor:default}
#url{flex:1;min-width:0;background:#f0f2f6;border-radius:7px;padding:5px 10px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:#667085}
#error{display:none;padding:36px;color:#667085}#error button{background:#4855ca;color:white}
@media(prefers-color-scheme:dark){body{background:#1e2128;color:#e4e8ef}nav{border-color:#353a45}#url,button:hover,button:focus-visible{background:#292d35;color:#c7d0e3}#error{color:#c7d0e3}}
</style><nav><button id="back" title="后退" aria-label="后退">←</button><button id="forward" title="前进" aria-label="前进">→</button><button id="reload" title="刷新" aria-label="刷新">↻</button><span id="url"></span><button id="external" title="在外部浏览器打开" aria-label="在外部浏览器打开">↗</button></nav>
<div id="error"><p>网页加载失败，请检查地址或网络连接。</p><button id="retry">重试</button></div>
<script>
let sequence=0;for(const id of ['back','forward','reload','external','retry']) document.getElementById(id).onclick=()=>{document.title=id+':'+(++sequence)};
window.setPreviewState=(s)=>{document.getElementById('url').textContent=s.url;document.getElementById('url').title=s.url;document.getElementById('back').disabled=!s.back;document.getElementById('forward').disabled=!s.forward;document.getElementById('error').style.display=s.failed?'block':'none'};
</script></html>`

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
export async function openWebPreview(parent: BrowserWindow, value: unknown): Promise<void> {
  const { BrowserWindow, WebContentsView, session, shell }: typeof electron = electron
  const initialUrl = httpUrl(value)
  if (parent.isDestroyed()) throw new Error('主窗口已关闭')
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
  let currentUrl = initialUrl
  let failed = false
  const resize = () => {
    if (window.isDestroyed()) return
    const [width, height] = window.getContentSize()
    view.setBounds({ x: 0, y: TOOLBAR_HEIGHT, width, height: Math.max(0, height - TOOLBAR_HEIGHT) })
  }
  const update = () => {
    if (window.isDestroyed() || remote.isDestroyed()) return
    view.setVisible(!failed)
    const state = { url: currentUrl, back: remote.navigationHistory.canGoBack(), forward: remote.navigationHistory.canGoForward(), failed }
    void window.webContents.executeJavaScript(`window.setPreviewState(${JSON.stringify(state)})`).catch(() => {})
  }
  const load = (url: string) => {
    failed = false
    currentUrl = url
    update()
    return remote.loadURL(url)
  }
  const closeOnParent = () => { if (!window.isDestroyed()) window.destroy() }
  parent.once('closed', closeOnParent)
  window.on('closed', () => {
    parent.removeListener('closed', closeOnParent)
    if (!remote.isDestroyed()) remote.close()
  })
  window.on('resize', resize)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('page-title-updated', (event, title) => {
    event.preventDefault()
    const command = title.split(':', 1)[0]
    if (remote.isDestroyed()) return
    if (command === 'back' && remote.navigationHistory.canGoBack()) remote.navigationHistory.goBack()
    if (command === 'forward' && remote.navigationHistory.canGoForward()) remote.navigationHistory.goForward()
    if (command === 'retry' || (command === 'reload' && failed)) void load(currentUrl).catch(() => {})
    else if (command === 'reload') remote.reload()
    if (command === 'external' && isHttpUrl(currentUrl)) void shell.openExternal(currentUrl).catch(() => {})
  })
  remote.setWindowOpenHandler(() => ({ action: 'deny' }))
  remote.on('will-frame-navigate', (details) => { if (!isHttpUrl(details.url)) details.preventDefault() })
  remote.on('will-redirect', (details, url) => { if (!isHttpUrl(url)) details.preventDefault() })
  remote.on('did-start-navigation', (_event, url, _inPlace, isMainFrame) => {
    if (isMainFrame && isHttpUrl(url)) { currentUrl = url; failed = false; update() }
  })
  remote.on('did-navigate', (_event, url) => { currentUrl = url; failed = false; update() })
  remote.on('did-navigate-in-page', (_event, url, isMainFrame) => { if (isMainFrame) { currentUrl = url; update() } })
  remote.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (isMainFrame && code !== -3) { if (isHttpUrl(url)) currentUrl = url; failed = true; update() }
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

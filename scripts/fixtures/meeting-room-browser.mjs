// 团队会议 v3 的无头浏览器辅助：界面 smoke 与逐屏截图脚本共用（Edge + CDP，无额外依赖）。
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

export const root = path.resolve(import.meta.dirname, '../..')
const edgePath = process.env.MEETING_BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function until(read, label, timeout = 20000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const value = await read()
    if (value) return value
    await sleep(60)
  }
  throw new Error(`Timed out: ${label}`)
}

/** 用 vite 打包夹具入口并起一个只服务产物的本地静态服务器 */
export async function serveFixture(name, entry) {
  const output = path.join(root, `out/${name}`)
  const source = path.join(root, `out/${name}-source`)
  await fs.mkdir(source, { recursive: true })
  await fs.writeFile(path.join(source, 'index.html'), `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>团队会议夹具</title></head><body><div id="root"></div><script type="module" src="../../${entry}"></script></body></html>`)
  await build({ configFile: false, root: source, plugins: [react()], base: '/', logLevel: 'error', build: { outDir: output, emptyOutDir: true, chunkSizeWarningLimit: 4000 } })
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' }
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url, 'http://localhost').pathname
      const file = path.resolve(output, '.' + (pathname === '/' ? '/index.html' : decodeURIComponent(pathname)))
      if (!file.startsWith(output + path.sep)) { response.writeHead(403).end(); return }
      response.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream')
      response.end(await fs.readFile(file))
    } catch { response.writeHead(404).end() }
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise((resolve) => server.close(resolve)) }
}

export async function openBrowser({ width = 1440, height = 900 } = {}) {
  await fs.access(edgePath)
  const profile = path.join(root, 'out', `meeting-room-profile-${randomUUID()}`)
  await fs.mkdir(profile, { recursive: true })
  const child = spawn(edgePath, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync', '--hide-scrollbars=false', '--force-color-profile=srgb', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
  let launchError
  child.on('error', (error) => { launchError = error })
  const port = await until(async () => {
    if (launchError) throw launchError
    try {
      const lines = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n')
      return lines.length === 2 ? lines : null
    } catch { return null }
  }, 'Edge debugging port')
  const socket = new WebSocket(`ws://127.0.0.1:${port[0]}${port[1]}`)
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }) })
  let sessionId
  let commandId = 0
  const pending = new Map()
  const errors = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') errors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '))
    const waiting = pending.get(message.id)
    if (!waiting) return
    pending.delete(message.id)
    clearTimeout(waiting.timeout)
    if (message.error) waiting.reject(new Error(message.error.message))
    else waiting.resolve(message.result)
  })
  const send = (method, params = {}, scoped = true) => new Promise((resolve, reject) => {
    const id = ++commandId
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)) }, 20000)
    pending.set(id, { resolve, reject, timeout })
    socket.send(JSON.stringify({ id, method, params, ...(scoped && sessionId ? { sessionId } : {}) }))
  })
  const target = await send('Target.createTarget', { url: 'about:blank' }, false)
  sessionId = (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, false)).sessionId
  await send('Page.enable')
  await send('Runtime.enable')

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const viewport = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
  await viewport(width, height)
  const KEYS = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Tab: 9, Delete: 46, ' ': 32 }
  return {
    errors,
    send,
    evaluate,
    viewport,
    goto: async (url) => {
      await send('Page.navigate', { url: 'about:blank' })
      await send('Page.navigate', { url })
      await until(() => evaluate('document.readyState === "complete"').catch(() => false), `load ${url}`)
    },
    /** 真实鼠标点击元素中心（先滚入视野） */
    click: async (selector) => {
      // 吸顶栏会盖住刚滚到顶边的元素：先就近滚，被盖住再滚到中间
      const probe = (block) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null; el.scrollIntoView({ block: '${block}', inline: 'nearest' }); const r = el.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, covered: !(hit && (hit === el || el.contains(hit) || hit.contains(el))), hit: hit?.className } })()`)
      let point = await probe('nearest')
      if (point?.covered) point = await probe('center')
      if (!point) throw new Error(`click target missing: ${selector}`)
      if (point.covered) throw new Error(`click target covered: ${selector} by ${point.hit}`)
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 })
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 })
    },
    hover: async (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }),
    type: async (selector, text) => {
      await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) throw new Error('missing ' + ${JSON.stringify(selector)}); el.focus(); el.select?.() })()`)
      await send('Input.insertText', { text })
    },
    key: async (key, { shift = false, composing = false } = {}) => {
      const code = composing ? 229 : KEYS[key]
      const base = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: shift ? 8 : 0, ...(composing ? { isComposing: true } : {}) }
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(key === 'Enter' && !composing ? { text: '\r', unmodifiedText: '\r' } : {}) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },
    screenshot: async (file) => {
      const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, Buffer.from(result.data, 'base64'))
    },
    close: async () => {
      try { await send('Browser.close', {}, false) } catch {}
      socket.close()
      child.kill()
      await sleep(400)
      await fs.rm(profile, { recursive: true, force: true }).catch(() => {})
    }
  }
}

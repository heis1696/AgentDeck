/**
 * 主进程隔离本地预览静态 HTTP 服务（纯 Node，零 npm 依赖）。
 *
 * 职责与安全边界：
 * 1. 仅绑定 127.0.0.1:0（随机回环端口），局域网不可访问；与主渲染进程（file:// 或 Vite dev 端口）
 *    天然跨源，隔离沙箱 iframe 绝不可能访问 window.parent / window.agentdeck IPC 桥。
 * 2. /w/<token>/<relPath>：按已登记 workdir 的 128-bit 随机能力令牌提供只读静态资源；
 *    拒绝 .. / 反斜杠 / 空字节，经 fs.realpathSync 双重 containment 校验杜绝符号链接逃逸；
 *    支持完整 HTTP Range (206 Partial Content) 流式传输（大视频/音频/PDF 零内存拷贝）；
 *    对携带 ?__ad_bridge=1&ch=<nonce> 的 HTML 注入极简错误/console 转发脚本。
 * 3. /s/<sandboxId>：托管内存 LRU（上限 32 项、单项 ≤ 4 MiB）单文件沙箱 HTML，供 HTML/JSX/TSX 预览。
 * 4. /v/<vendorToken>/{react.js,react-dom.js}：缓存离线 React 18 UMD 运行时，确保单文件 JSX/TSX 100% 离线运行。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { SandboxRegisterInput, SandboxRegisterResult } from '../shared/preview'

const MAX_SANDBOX_ENTRIES = 32
const MAX_SANDBOX_HTML_BYTES = 4 * 1024 * 1024
const MAX_BRIDGE_HTML_BYTES = 4 * 1024 * 1024
const MAX_VENDOR_JS_BYTES = 2 * 1024 * 1024

const MIME_BY_EXT: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  cjs: 'application/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonl: 'application/x-ndjson; charset=utf-8',
  map: 'application/json; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  tsv: 'text/tab-separated-values; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
  pdf: 'application/pdf',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  opus: 'audio/opus',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
}

export function mimeForExt(ext: string): string {
  return MIME_BY_EXT[ext.toLowerCase()] ?? 'application/octet-stream'
}

function buildConsoleBridgeScript(channel: string): string {
  const safeChannel = JSON.stringify(channel)
  return `<script data-ad-bridge="1">(function(){var C=${safeChannel};function send(level,text,source,line){try{window.parent&&window.parent!==window&&window.parent.postMessage({__adPreview:true,channel:C,level:level,text:String(text||'').slice(0,2000),source:source||'',line:line||0},'*')}catch(_){}}function fmt(args){var out=[];for(var i=0;i<args.length;i++){var a=args[i];if(typeof a==='string')out.push(a);else if(a instanceof Error)out.push(a.stack||a.message);else{try{out.push(JSON.stringify(a))}catch(_){out.push(String(a))}}}return out.join(' ')}window.addEventListener('error',function(e){send('error',e.message||(e.error&&e.error.message)||'Script error',e.filename||'',e.lineno||0)});window.addEventListener('unhandledrejection',function(e){var r=e.reason;send('error','Unhandled Rejection: '+(r&&r.message?r.message:String(r)),'',0)});['error','warn'].forEach(function(lv){var orig=console[lv];if(typeof orig==='function'){console[lv]=function(){send(lv,fmt(arguments),'',0);return orig.apply(console,arguments)}}});})();</script>`
}

function injectHtmlBridge(html: string, channel: string): string {
  const script = buildConsoleBridgeScript(channel)
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (match) => `${match}${script}`)
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, (match) => `${match}<head>${script}</head>`)
  }
  return `${script}${html}`
}

function normalizeDirKey(dir: string): string {
  return process.platform === 'win32' ? dir.toLowerCase() : dir
}

function parseByteRange(header: string, size: number): { start: number; end: number } | 'invalid' | null {
  if (!header.startsWith('bytes=')) return null
  const spec = header.slice(6).split(',')[0]?.trim() ?? ''
  const match = /^(\d*)-(\d*)$/.exec(spec)
  if (!match) return 'invalid'
  const [, rawStart, rawEnd] = match
  if (rawStart === '' && rawEnd === '') return 'invalid'
  if (size === 0) return 'invalid'
  let start: number
  let end: number
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Math.min(size - 1, Number(rawEnd))
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
    return 'invalid'
  }
  return { start, end }
}

interface SandboxEntry {
  html: string
  workdirToken?: string
}

export class PreviewStaticServer {
  private server: http.Server | null = null
  private starting: Promise<{ port: number; origin: string }> | null = null
  private port = 0
  private origin = ''
  private readonly dirKeyToToken = new Map<string, string>()
  private readonly tokenToDir = new Map<string, string>()
  private readonly sandboxes = new Map<string, SandboxEntry>()
  private readonly vendorToken = crypto.randomBytes(12).toString('hex')
  private readonly vendorAssets = new Map<string, Buffer>()
  private disposed = false

  async ensureStarted(): Promise<{ port: number; origin: string }> {
    if (this.disposed) throw new Error('预览静态服务已关闭')
    if (this.port > 0 && this.server?.listening) {
      return { port: this.port, origin: this.origin }
    }
    if (this.starting) return this.starting
    this.starting = new Promise<{ port: number; origin: string }>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this.handleRequest(req, res)
      })
      server.once('error', (error) => {
        this.starting = null
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo | null
        if (!addr || !addr.port) {
          server.close()
          this.starting = null
          reject(new Error('无法绑定本地预览端口'))
          return
        }
        this.server = server
        this.port = addr.port
        this.origin = `http://127.0.0.1:${addr.port}`
        this.starting = null
        resolve({ port: this.port, origin: this.origin })
      })
    })
    return this.starting
  }

  async registerWorkdir(baseDir: string): Promise<{ token: string; baseUrl: string }> {
    const { origin } = await this.ensureStarted()
    const real = fs.realpathSync(path.resolve(baseDir))
    const key = normalizeDirKey(real)
    let token = this.dirKeyToToken.get(key)
    if (!token) {
      token = crypto.randomBytes(16).toString('hex')
      this.dirKeyToToken.set(key, token)
      this.tokenToDir.set(token, real)
    }
    return { token, baseUrl: `${origin}/w/${token}/` }
  }

  async urlForFile(baseDir: string, relative: string): Promise<{ url: string; baseUrl: string }> {
    const { baseUrl } = await this.registerWorkdir(baseDir)
    const clean = relative.trim().replace(/\\/g, '/')
    const encoded = clean
      .split('/')
      .filter((seg) => seg.length > 0 && seg !== '.')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return { url: `${baseUrl}${encoded}`, baseUrl }
  }

  async registerSandbox(input: SandboxRegisterInput): Promise<SandboxRegisterResult> {
    if (!input || typeof input.html !== 'string') {
      return { ok: false, error: '沙箱 HTML 内容无效' }
    }
    if (Buffer.byteLength(input.html, 'utf8') > MAX_SANDBOX_HTML_BYTES) {
      return { ok: false, error: '沙箱文档超过 4 MB 上限' }
    }
    const { origin } = await this.ensureStarted()
    if (input.vendor?.react && !this.vendorAssets.has('react.js')) {
      const buf = Buffer.from(input.vendor.react, 'utf8')
      if (buf.length <= MAX_VENDOR_JS_BYTES) this.vendorAssets.set('react.js', buf)
    }
    if (input.vendor?.reactDom && !this.vendorAssets.has('react-dom.js')) {
      const buf = Buffer.from(input.vendor.reactDom, 'utf8')
      if (buf.length <= MAX_VENDOR_JS_BYTES) this.vendorAssets.set('react-dom.js', buf)
    }
    this.ensureBundledVendorAssets()
    let workdirToken: string | undefined
    if (input.workdir && fs.existsSync(input.workdir)) {
      try {
        workdirToken = (await this.registerWorkdir(input.workdir)).token
      } catch {
        workdirToken = undefined
      }
    }
    const vendorBaseUrl = `${origin}/v/${this.vendorToken}`
    const html = input.html.replaceAll('__AGENTDECK_VENDOR_BASE__', vendorBaseUrl)
    const id = crypto.randomBytes(16).toString('hex')
    if (this.sandboxes.size >= MAX_SANDBOX_ENTRIES) {
      const oldest = this.sandboxes.keys().next().value
      if (oldest) this.sandboxes.delete(oldest)
    }
    this.sandboxes.set(id, { html, workdirToken })
    return { ok: true, id, url: `${origin}/s/${id}`, vendorBaseUrl }
  }

  hasVendorRuntime(): boolean {
    this.ensureBundledVendorAssets()
    return this.vendorAssets.has('react.js') && this.vendorAssets.has('react-dom.js')
  }

  private ensureBundledVendorAssets(): void {
    const loadOne = (assetName: string, bundledName: string, nodeModulesRel: string) => {
      if (this.vendorAssets.has(assetName)) return
      const candidates: string[] = []
      if (typeof __dirname === 'string') {
        candidates.push(
          path.join(__dirname, 'preview-vendor', bundledName),
          path.join(__dirname, '..', 'preview-vendor', bundledName)
        )
      }
      candidates.push(
        path.resolve(process.cwd(), 'out', 'main', 'preview-vendor', bundledName),
        path.resolve(process.cwd(), 'node_modules', nodeModulesRel)
      )
      for (const candidate of candidates) {
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const buf = fs.readFileSync(candidate)
            if (buf.length <= MAX_VENDOR_JS_BYTES) {
              this.vendorAssets.set(assetName, buf)
              return
            }
          }
        } catch { /* try next candidate */ }
      }
    }
    loadOne('react.js', 'react.production.min.js', path.join('react', 'umd', 'react.production.min.js'))
    loadOne('react-dom.js', 'react-dom.production.min.js', path.join('react-dom', 'umd', 'react-dom.production.min.js'))
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = (req.method ?? 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Method Not Allowed')
      return
    }
    const rawUrl = req.url ?? '/'
    const rawPathOnly = rawUrl.split('?', 1)[0] ?? ''
    if (/(?:^|\/)(?:\.\.|%2e%2e|\.%2e|%2e\.)(?:\/|$)/i.test(rawPathOnly)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    let parsed: URL
    try {
      parsed = new URL(rawUrl, this.origin || 'http://127.0.0.1')
    } catch {
      res.writeHead(400)
      res.end('Bad Request')
      return
    }
    const pathname = parsed.pathname

    // 1. Vendor runtime (/v/<vendorToken>/<asset>)
    if (pathname.startsWith('/v/')) {
      const rest = pathname.slice(3)
      const slash = rest.indexOf('/')
      if (slash <= 0) { res.writeHead(404); res.end('Not Found'); return }
      const token = rest.slice(0, slash)
      const asset = rest.slice(slash + 1)
      if (token !== this.vendorToken || !this.vendorAssets.has(asset)) {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      const data = this.vendorAssets.get(asset)!
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Content-Length': String(data.length),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff'
      })
      if (method === 'HEAD') { res.end(); return }
      res.end(data)
      return
    }

    // 2. Ephemeral sandbox (/s/<sandboxId>)
    if (pathname.startsWith('/s/')) {
      const rest = pathname.slice(3)
      const slash = rest.indexOf('/')
      const id = slash === -1 ? rest : rest.slice(0, slash)
      const entry = this.sandboxes.get(id)
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Sandbox Expired')
        return
      }
      if (slash === -1 || rest.slice(slash) === '/') {
        const ch = parsed.searchParams.get('ch') ?? ''
        const bodyStr = parsed.searchParams.get('__ad_bridge') === '1' && /^[a-zA-Z0-9_-]{1,64}$/.test(ch)
          ? injectHtmlBridge(entry.html, ch)
          : entry.html
        const buf = Buffer.from(bodyStr, 'utf8')
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': String(buf.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        if (method === 'HEAD') { res.end(); return }
        res.end(buf)
        return
      }
      if (entry.workdirToken) {
        const subRel = rest.slice(slash + 1)
        this.serveWorkdirFile(entry.workdirToken, subRel, parsed, req, res, method)
        return
      }
      res.writeHead(404)
      res.end('Not Found')
      return
    }

    // 3. Workdir static files (/w/<token>/<relPath>)
    if (pathname.startsWith('/w/')) {
      const rest = pathname.slice(3)
      const slash = rest.indexOf('/')
      if (slash <= 0) { res.writeHead(404); res.end('Not Found'); return }
      const token = rest.slice(0, slash)
      const rawRel = rest.slice(slash + 1)
      this.serveWorkdirFile(token, rawRel, parsed, req, res, method)
      return
    }

    res.writeHead(404)
    res.end('Not Found')
  }

  private serveWorkdirFile(
    token: string,
    rawRel: string,
    parsed: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string
  ): void {
    const baseDir = this.tokenToDir.get(token)
    if (!baseDir) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden')
      return
    }
    const rawSegments = rawRel.split('/').filter((seg) => seg.length > 0)
    if (!rawSegments.length) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    const decoded: string[] = []
    for (const seg of rawSegments) {
      let part: string
      try {
        part = decodeURIComponent(seg)
      } catch {
        res.writeHead(400)
        res.end('Bad Path')
        return
      }
      if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\') || part.includes('\0')) {
        res.writeHead(403)
        res.end('Forbidden')
        return
      }
      decoded.push(part)
    }
    const joined = path.resolve(baseDir, ...decoded)
    let real: string
    try {
      real = fs.realpathSync(joined)
    } catch {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    const relCheck = path.relative(baseDir, real)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      res.writeHead(403)
      res.end('Forbidden')
      return
    }
    let stat: fs.Stats
    try {
      stat = fs.statSync(real)
    } catch {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    if (!stat.isFile()) {
      res.writeHead(404)
      res.end('Not Found')
      return
    }
    const ext = path.extname(real).slice(1).toLowerCase()
    const mime = mimeForExt(ext)

    // Optional console/error bridge injection for HTML preview iframes
    const ch = parsed.searchParams.get('ch') ?? ''
    if (
      (ext === 'html' || ext === 'htm')
      && parsed.searchParams.get('__ad_bridge') === '1'
      && /^[a-zA-Z0-9_-]{1,64}$/.test(ch)
      && stat.size <= MAX_BRIDGE_HTML_BYTES
    ) {
      try {
        const html = fs.readFileSync(real, 'utf8')
        const patched = Buffer.from(injectHtmlBridge(html, ch), 'utf8')
        res.writeHead(200, {
          'Content-Type': mime,
          'Content-Length': String(patched.length),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        if (method === 'HEAD') { res.end(); return }
        res.end(patched)
        return
      } catch {
        res.writeHead(500)
        res.end('Read Error')
        return
      }
    }

    // Standard + HTTP Range (206 Partial Content) streaming
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : ''
    const commonHeaders: Record<string, string> = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
    if (ext === 'pdf') {
      commonHeaders['Content-Disposition'] = 'inline'
    }
    if (rangeHeader) {
      const parsedRange = parseByteRange(rangeHeader, stat.size)
      if (parsedRange === 'invalid') {
        res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${stat.size}` })
        res.end()
        return
      }
      if (parsedRange) {
        const { start, end } = parsedRange
        const chunkLen = end - start + 1
        res.writeHead(206, {
          ...commonHeaders,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': String(chunkLen)
        })
        if (method === 'HEAD') { res.end(); return }
        const stream = fs.createReadStream(real, { start, end })
        stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end() })
        stream.pipe(res)
        return
      }
    }

    res.writeHead(200, {
      ...commonHeaders,
      'Content-Length': String(stat.size)
    })
    if (method === 'HEAD') { res.end(); return }
    const stream = fs.createReadStream(real)
    stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end() })
    stream.pipe(res)
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.sandboxes.clear()
    this.vendorAssets.clear()
    this.tokenToDir.clear()
    this.dirKeyToToken.clear()
    const srv = this.server
    this.server = null
    this.port = 0
    this.origin = ''
    if (!srv) return Promise.resolve()
    return new Promise<void>((resolve) => {
      try {
        srv.closeAllConnections?.()
        srv.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }
}

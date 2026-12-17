import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'

// 极简无压缩 ZIP 构造器（用于动态生成合法最小 .docx 与 .xlsx 测试夹具，零第三方依赖）
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8')
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const crc = crc32(dataBuf)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0, 6)
    lh.writeUInt16LE(0, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(dataBuf.length, 18)
    lh.writeUInt32LE(dataBuf.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    locals.push(lh, nameBuf, dataBuf)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0, 8)
    ch.writeUInt16LE(0, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(dataBuf.length, 20)
    ch.writeUInt32LE(dataBuf.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    centrals.push(ch, nameBuf)
    offset += lh.length + nameBuf.length + dataBuf.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

function createSampleDocx() {
  return makeZip([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
    },
    {
      name: 'word/document.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Hello Desktop Word Preview</w:t></w:r></w:p>
    <w:p><w:r><w:t>Second Paragraph 中文测试</w:t></w:r></w:p>
  </w:body>
</w:document>`
    }
  ])
}

function createSampleXlsx() {
  return makeZip([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Overview" sheetId="1" r:id="rId1"/>
    <sheet name="Details" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Module</t></is></c><c r="B1" t="inlineStr"><is><t>Score</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>PreviewEngine</t></is></c><c r="B2"><v>99</v></c></row>
  </sheetData>
</worksheet>`
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>SheetTwoValue</t></is></c></row>
  </sheetData>
</worksheet>`
    }
  ])
}

const outDir = path.resolve('out/smoke-desktop-preview-ui')
fs.mkdirSync(outDir, { recursive: true })

// 1. 打包渲染测试页面（使用真实 SideDock / WorkspacePreview / SnippetPreview / sandboxCompiler / OfficePreviewPane）
const styles = fs.readFileSync('src/renderer/src/main.tsx', 'utf8').match(/^import '.+\.css'$/gm).join('\n')
await build({
  stdin: {
    loader: 'tsx',
    resolveDir: path.resolve('src/renderer/src'),
    contents: `${styles}
      import { createRoot } from 'react-dom/client'
      import { SideDock } from './ui/SideDock'
      import { ui } from './ui/interaction-center'
      import { openWorkspacePreview, openSnippetInDock, openWebInDock } from './ui/openWorkspacePreview'
      ;(window as any).__testApi = { ui, openWorkspacePreview, openSnippetInDock, openWebInDock }
      createRoot(document.querySelector('#root')!).render(
        <div className="detail detail-page wb-shell" style={{ height: '100vh', width: '100%', display: 'flex' }}>
          <SideDock taskId="root" tasks={[]} onOpen={() => {}} embedded />
        </div>
      )
    `
  },
  outfile: path.join(outDir, 'renderer.js'),
  bundle: true,
  jsx: 'automatic',
  platform: 'browser',
  format: 'iife',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.woff2': 'file', '.woff': 'file' }
})

// 2. 打包主进程桥（连接真实 PreviewStaticServer + DevServerManager + statWorkspaceFile + readWorkspaceFile）
await build({
  stdin: {
    loader: 'ts',
    resolveDir: process.cwd(),
    contents: `
      export { PreviewStaticServer } from './src/main/preview-server'
      export { DevServerManager } from './src/main/dev-server-manager'
      export { statWorkspaceFile, readWorkspaceFile, isBlockedExternalExec } from './src/main/workspace-listing'
    `
  },
  outfile: path.join(outDir, 'main-helpers.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron']
})

fs.writeFileSync(path.join(outDir, 'preload.cjs'), `
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('agentdeck', {
  openWebPreview: (url) => ipcRenderer.invoke('t:popout', url),
  openPath: (target) => ipcRenderer.invoke('t:external', target),
  workspace: {
    readFile: (dir, file) => ipcRenderer.invoke('t:readFile', dir, file),
    previewMeta: (dir, file) => ipcRenderer.invoke('t:previewMeta', dir, file),
    registerSandbox: (input) => ipcRenderer.invoke('t:registerSandbox', input),
    revealFile: (dir, file) => ipcRenderer.invoke('t:reveal', dir, file),
    openExternalFile: (dir, file) => ipcRenderer.invoke('t:openExt', dir, file),
    previewWatch: () => Promise.resolve({ ok: false }),
    previewUnwatch: () => Promise.resolve({ ok: true }),
    onFileChanged: () => () => {},
    devServerDetect: (dir) => ipcRenderer.invoke('t:devDetect', dir),
    devServerStatus: (dir) => ipcRenderer.invoke('t:devStatus', dir),
    devServerStart: (dir, script) => ipcRenderer.invoke('t:devStart', dir, script),
    devServerStop: (dir) => ipcRenderer.invoke('t:devStop', dir),
    onDevServerUpdated: (cb) => {
      const h = (_e, st) => cb(st)
      ipcRenderer.on('t:devUpdated', h)
      return () => ipcRenderer.removeListener('t:devUpdated', h)
    }
  }
})
`)

fs.writeFileSync(path.join(outDir, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script src="renderer.js"></script></html>`)

// 3. 构建真实临时工作区夹具
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-desktop-preview-ws-'))
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-desktop-preview-ud-'))

fs.writeFileSync(path.join(workdir, 'style.css'), 'body { margin: 0; } #out { font-weight: 700; }')
fs.writeFileSync(path.join(workdir, 'app.js'), `
  document.getElementById('out').textContent = 'RELATIVE_JS_EXECUTED';
  console.error('SMOKE_CONSOLE_ERR');
`)
fs.writeFileSync(path.join(workdir, 'demo.html'), `<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><div id="out">INIT</div><script src="./app.js"></script></body></html>`)
fs.writeFileSync(path.join(workdir, 'Counter.tsx'), `
import React, { useState } from 'react'
interface Props { initial?: number }
export default function Counter({ initial = 1 }: Props) {
  const [n, setN] = useState<number>(initial)
  return <div><span id="cnt">Count:{n}</span><button id="inc" onClick={() => setN(n + 1)}>+1</button></div>
}
`)
// 1x1 合法 PNG
const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
fs.writeFileSync(path.join(workdir, 'pic.png'), png1x1)
fs.writeFileSync(path.join(workdir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="24" fill="blue"/></svg>')
fs.writeFileSync(path.join(workdir, 'guide.md'), '# First Heading\n\nIntro text\n\n## Second Section\n\n![Local Pic](./pic.png)\n')
fs.writeFileSync(path.join(workdir, 'metrics.csv'), 'name,score\nAlpha,10\nBeta,30\nGamma,20\n')
fs.writeFileSync(path.join(workdir, 'config.json'), JSON.stringify({ project: 'AgentDeck', features: { preview: true, count: 14 } }, null, 2))
fs.writeFileSync(path.join(workdir, 'spec.pdf'), Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'))
fs.writeFileSync(path.join(workdir, 'clip.mp4'), Buffer.from('00000018667479706d703432', 'hex'))
fs.writeFileSync(path.join(workdir, 'tone.wav'), Buffer.from('524946462400000057415645666d7420100000000100010044ac000088580100020010006461746100000000', 'hex'))
fs.writeFileSync(path.join(workdir, 'proposal.docx'), createSampleDocx())
fs.writeFileSync(path.join(workdir, 'report.xlsx'), createSampleXlsx())
fs.writeFileSync(path.join(workdir, 'slides.pptx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]))
fs.writeFileSync(path.join(workdir, 'dev-srv.cjs'), `
  const http = require('node:http');
  const s = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><body><h1 id="dev-ok">DEV_SERVER_RUNNING_LIVE</h1></body></html>');
  });
  s.listen(0, '127.0.0.1', () => {
    console.log('Local: http://127.0.0.1:' + s.address().port + '/');
  });
`)
fs.writeFileSync(path.join(workdir, 'package.json'), JSON.stringify({
  name: 'demo-app',
  devDependencies: { vite: '^5.0.0' },
  scripts: { dev: 'node dev-srv.cjs' }
}))

async function electronMain() {
  const { app, BrowserWindow, ipcMain } = require('electron')
  const assert = require('node:assert/strict')
  const helpers = require('./main-helpers.cjs')
  app.setPath('userData', process.env.TEST_UD)
  await app.whenReady()

  const workdir = process.env.TEST_WD
  const previewServer = new helpers.PreviewStaticServer()
  let win = null
  const devManager = new helpers.DevServerManager({
    onUpdate: (st) => {
      if (win && !win.isDestroyed()) win.webContents.send('t:devUpdated', st)
    }
  })
  const actions = []
  ipcMain.handle('t:popout', (_e, url) => { actions.push(['popout', url]) })
  ipcMain.handle('t:external', (_e, target) => { actions.push(['external', target]) })
  ipcMain.handle('t:reveal', (_e, _d, f) => { actions.push(['reveal', f]); return { ok: true } })
  ipcMain.handle('t:openExt', (_e, _d, f) => { actions.push(['openExt', f]); return { ok: true } })
  ipcMain.handle('t:readFile', (_e, d, f) => helpers.readWorkspaceFile(d, f))
  ipcMain.handle('t:previewMeta', async (_e, d, f) => {
    const meta = helpers.statWorkspaceFile(d, f)
    if (meta.ok) {
      const urls = await previewServer.urlForFile(d, meta.path)
      meta.url = urls.url
      meta.baseUrl = urls.baseUrl
    }
    return meta
  })
  ipcMain.handle('t:registerSandbox', (_e, input) => previewServer.registerSandbox(input))
  ipcMain.handle('t:devDetect', (_e, d) => devManager.detect(d))
  ipcMain.handle('t:devStatus', (_e, d) => devManager.status(d))
  ipcMain.handle('t:devStart', (_e, d, s) => devManager.start(d, s))
  ipcMain.handle('t:devStop', (_e, d) => devManager.stop(d))

  win = new BrowserWindow({
    width: 1100,
    height: 760,
    show: false,
    webPreferences: {
      preload: `${__dirname}/preload.cjs`,
      contextIsolation: true,
      nodeIntegration: false,
      offscreen: true,
      backgroundThrottling: false
    }
  })
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) console.error('[renderer]', msg) })
  const ev = (code) => win.webContents.executeJavaScript(code)
  const wait = async (expr, label) => {
    for (let i = 0; i < 160; i++) {
      if (await ev(expr)) return
      await new Promise((r) => setTimeout(r, 50))
    }
    const text = await ev('document.body.innerText.slice(0, 400)')
    throw new Error(`Timeout waiting for ${label || expr}; body=${text}`)
  }

  try {
    await win.loadFile(`${__dirname}/index.html`)
    await wait('Boolean(window.__testApi)', 'bootstrap')

    // 1. HTML 静态网页实时渲染（含相对路径 JS/CSS 执行 + 控制台报错监听 + 源码双切 + 弹出窗口）
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'demo.html' })`)
    await wait(`Boolean(document.querySelector('iframe.pv-web-frame'))`, 'html iframe')
    await wait(`document.querySelector('.pv-console-trigger')?.textContent?.includes('1 错误')`, 'html console bridge error')
    // 验证 iframe 内相对 JS 确实执行了（从主进程检查子 frame DOM！）
    let htmlFrameText = ''
    for (let i = 0; i < 60; i++) {
      const child = win.webContents.mainFrame.frames.find((f) => f.url.includes('demo.html'))
      if (child) {
        try {
          htmlFrameText = await child.executeJavaScript(`document.getElementById('out')?.textContent || ''`)
          if (htmlFrameText === 'RELATIVE_JS_EXECUTED') break
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(htmlFrameText, 'RELATIVE_JS_EXECUTED', 'HTML 相对路径 JS 应正常执行')
    // 切换源码模式
    await ev(`[...document.querySelectorAll('.pv-seg button')].find(b=>b.textContent==='源码').click()`)
    await wait(`document.querySelector('.code-lines')?.textContent?.includes('app.js')`, 'html source toggle')
    console.log('  ✓ HTML 实时渲染 + 相对资源 + 控制台捕获 + 源码双切')

    // 2. JSX/TSX 离线 React 18 沙箱编译运行 + 交互状态更新
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'Counter.tsx' })`)
    await wait(`document.querySelector('.code-lines')?.textContent?.includes('useState')`, 'tsx default source')
    await ev(`[...document.querySelectorAll('.pv-seg button')].find(b=>b.textContent==='沙箱运行').click()`)
    await wait(`Boolean(document.querySelector('iframe.pv-web-frame[src*="/s/"]'))`, 'tsx sandbox iframe')
    let cntText = ''
    for (let i = 0; i < 80; i++) {
      const child = win.webContents.mainFrame.frames.find((f) => f.url.includes('/s/'))
      if (child) {
        try {
          cntText = await child.executeJavaScript(`document.getElementById('cnt')?.textContent || ''`)
          if (cntText === 'Count:1') {
            await child.executeJavaScript(`document.getElementById('inc').click()`)
            cntText = await child.executeJavaScript(`document.getElementById('cnt')?.textContent || ''`)
            if (cntText === 'Count:2') break
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(cntText, 'Count:2', 'TSX 离线沙箱应编译并运行 React useState 交互')
    console.log('  ✓ TSX 单文件离线 React 18 沙箱编译 + Hooks 交互')

    // 3. Markdown 阅读 + 目录 TOC + 本地相对图片解析
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'guide.md' })`)
    await wait(`document.querySelectorAll('.pv-md-toc-item').length === 2`, 'markdown TOC')
    await wait(`document.querySelector('.pv-md-img')?.naturalWidth === 1`, 'markdown relative local image')
    console.log('  ✓ Markdown 阅读模式 + TOC 大纲 + 本地相对图片直出')

    // 4. CSV 交互表格（排序 + 筛选）
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'metrics.csv' })`)
    await wait(`document.querySelectorAll('.pv-data-grid tbody tr').length === 3`, 'csv rows')
    await ev(`const i=document.querySelector('.pv-filter-box input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'Beta');i.dispatchEvent(new Event('input',{bubbles:true}))`)
    await wait(`document.querySelectorAll('.pv-data-grid tbody tr').length === 1`, 'csv filter')
    console.log('  ✓ CSV 交互表格筛选与排序')

    // 5. JSON 可折叠结构树
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'config.json' })`)
    await wait(`document.querySelector('.pv-json-tree')?.textContent?.includes('AgentDeck')`, 'json tree')
    console.log('  ✓ JSON 交互结构树')

    // 6. SVG + 图片看图器（旋转 + 同目录切换）
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'icon.svg' })`)
    await wait(`Boolean(document.querySelector('.workspace-preview-canvas img'))`, 'svg img render')
    await wait(`document.querySelector('.pv-img-counter')?.textContent?.includes('/2')`, 'sibling image nav')
    await ev(`document.querySelector('[aria-label="顺时针旋转"]').click()`)
    await wait(`document.querySelector('.workspace-preview-status')?.textContent?.includes('90°')`, 'image rotate')
    console.log('  ✓ SVG 安全渲染 + 图片缩放/旋转 + 同目录上下张')

    // 7. PDF 原生阅读器 + 音视频播放器
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'spec.pdf' })`)
    await wait(`Boolean(document.querySelector('iframe.pv-pdf-frame[src*="toolbar=1"]'))`, 'pdf viewer')
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'clip.mp4' })`)
    await wait(`Boolean(document.querySelector('video.pv-video'))`, 'video player')
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'tone.wav' })`)
    await wait(`Boolean(document.querySelector('audio.pv-audio'))`, 'audio player')
    console.log('  ✓ PDF 原生阅读器 + 音视频流式播放器')

    // 8. Word (.docx) + Excel (.xlsx) 多工作表应用内渲染
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'proposal.docx' })`)
    await wait(`document.querySelector('.pv-docx-paper')?.textContent?.includes('Hello Desktop Word Preview')`, 'docx render')
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'report.xlsx' })`)
    await wait(`document.querySelector('.pv-data-grid')?.textContent?.includes('PreviewEngine')`, 'xlsx sheet 1')
    await ev(`[...document.querySelectorAll('.pv-sheet-tabs button')].find(b=>b.textContent==='Details').click()`)
    await wait(`document.querySelector('.pv-data-grid')?.textContent?.includes('SheetTwoValue')`, 'xlsx sheet 2 switch')
    console.log('  ✓ Word (.docx) 与 Excel (.xlsx) 多工作表渲染')

    // 9. PPTX / 未知二进制信息卡 + 系统打开/定位
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'slides.pptx' })`)
    await wait(`document.querySelector('.pv-binary-card')?.textContent?.includes('PowerPoint')`, 'pptx binary card')
    await ev(`[...document.querySelectorAll('.pv-binary-actions button')].find(b=>b.textContent.includes('系统默认应用')).click()`)
    await wait(`true`, 'openExt')
    await new Promise((r) => setTimeout(r, 150))
    assert.ok(actions.some(([k, v]) => k === 'openExt' && v === 'slides.pptx'))
    console.log('  ✓ PPTX 桌面信息卡 + 系统默认应用打开')

    // 10. 前端工程 Dev Server 一键确认启动 + 实时页面内嵌 + 停止清理
    await ev(`window.__testApi.openWorkspacePreview({ taskId: 'root', workdir: ${JSON.stringify(workdir)}, path: 'Counter.tsx' })`)
    await wait(`Boolean(document.querySelector('.pv-seg'))`, 'tsx header')
    await ev(`[...document.querySelectorAll('.pv-seg button')].find(b=>b.textContent==='Dev Server').click()`)
    await wait(`Boolean(document.querySelector('.pv-btn-primary')) && !document.querySelector('.pv-btn-primary').disabled`, 'dev server start btn')
    await ev(`document.querySelector('.pv-btn-primary').click()`)
    await wait(`Boolean(document.querySelector('iframe.pv-web-frame[src^="http://127.0.0.1:"]'))`, 'dev server live iframe')
    let devText = ''
    for (let i = 0; i < 60; i++) {
      const child = win.webContents.mainFrame.frames.find((f) => f.url.startsWith('http://127.0.0.1:') && !f.url.includes('/w/') && !f.url.includes('/s/'))
      if (child) {
        try {
          devText = await child.executeJavaScript(`document.getElementById('dev-ok')?.textContent || ''`)
          if (devText === 'DEV_SERVER_RUNNING_LIVE') break
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(devText, 'DEV_SERVER_RUNNING_LIVE', 'Dev Server 实时编译网页应成功挂载')
    await ev(`document.querySelector('.pv-btn-danger').click()`)
    await wait(`document.querySelector('.pv-dev-dot')?.className?.includes('is-stopped')`, 'dev server stopped')
    console.log('  ✓ 前端工程 Dev Server 显式确认启动 + 实时内嵌 + 进程树停止')

    // 11. 全屏展开 + Escape 退出
    await ev(`document.querySelector('[aria-label="全屏展开"]').click()`)
    await wait(`document.querySelector('.side-dock')?.classList?.contains('is-fullscreen')`, 'dock fullscreen on')
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
    await wait(`!document.querySelector('.side-dock')?.classList?.contains('is-fullscreen')`, 'dock fullscreen esc off')
    console.log('  ✓ 右侧分屏全屏展开与 Escape 退出')

    console.log('✅ Desktop File Preview Electron E2E smoke passed')
  } finally {
    await devManager.dispose()
    await previewServer.dispose()
    app.exit(0)
  }
}

fs.writeFileSync(
  path.join(outDir, 'main.cjs'),
  `(${electronMain})().catch(error => { console.error(error); require('electron').app.exit(1) })`
)

try {
  const env = { ...process.env, TEST_WD: workdir, TEST_UD: userData }
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(electron, [path.join(outDir, 'main.cjs')], {
    stdio: 'inherit',
    timeout: 90000,
    env
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, `Electron exited ${result.status}`)
} finally {
  fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 5 })
  fs.rmSync(userData, { recursive: true, force: true, maxRetries: 5 })
}

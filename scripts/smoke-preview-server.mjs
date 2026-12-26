import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    sourcefile: 'smoke-preview-server-entry.ts',
    contents: `
      export { PreviewStaticServer, mimeForExt } from './src/main/preview-server'
      export { DevServerManager, detectProjectDevServer, extractLocalDevUrl } from './src/main/dev-server-manager'
      export { statWorkspaceFile, isBlockedExternalExec } from './src/main/workspace-listing'
      export { classifyPreviewFile } from './src/shared/preview'
    `
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
})

const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString('base64')}`)
const { PreviewStaticServer, DevServerManager, detectProjectDevServer, extractLocalDevUrl, statWorkspaceFile, isBlockedExternalExec, classifyPreviewFile } = mod

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-preview-srv-'))
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-preview-out-'))
const server = new PreviewStaticServer()
const devManager = new DevServerManager()

try {
  // 1. 准备多类型测试文件
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'demo.html'), '<!doctype html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>')
  fs.writeFileSync(path.join(dir, 'media.bin'), Buffer.from('0123456789ABCDEF'))
  fs.writeFileSync(path.join(dir, 'sample.mp4'), Buffer.from('ABCDEFGHIJKLMNOP'))
  fs.writeFileSync(path.join(dir, 'spec.pdf'), Buffer.from('%PDF-1.4\n%EOF\n'))
  fs.writeFileSync(path.join(dir, 'sub', 'a.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  fs.writeFileSync(path.join(dir, 'sub', 'b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  fs.writeFileSync(path.join(dir, 'sub', 'c.webp'), Buffer.from('RIFF1234WEBP'))
  fs.writeFileSync(path.join(dir, 'deck.pptx'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET')

  // 2. 文件分类 + 元数据 + 同目录图片列表 + 可执行拦截
  assert.equal(statWorkspaceFile(dir, 'demo.html').category, 'html')
  assert.equal(statWorkspaceFile(dir, 'spec.pdf').category, 'pdf')
  assert.equal(statWorkspaceFile(dir, 'sample.mp4').category, 'video')
  assert.equal(statWorkspaceFile(dir, 'deck.pptx').category, 'binary')
  const imgMeta = statWorkspaceFile(dir, 'sub/a.png')
  assert.equal(imgMeta.ok, true)
  assert.equal(imgMeta.category, 'image')
  assert.deepEqual(imgMeta.siblingImages, ['sub/a.png', 'sub/b.svg', 'sub/c.webp'])
  assert.equal(classifyPreviewFile('App.tsx'), 'jsx')
  assert.equal(classifyPreviewFile('report.xlsx'), 'xlsx')
  assert.equal(classifyPreviewFile('doc.docx'), 'docx')
  assert.equal(classifyPreviewFile('table.tsv'), 'csv')
  assert.equal(classifyPreviewFile('data.jsonl'), 'json')
  assert.equal(isBlockedExternalExec('run.bat'), true)
  assert.equal(isBlockedExternalExec('hack.ps1'), true)
  assert.equal(isBlockedExternalExec('setup.exe'), true)
  assert.equal(isBlockedExternalExec('deck.pptx'), false)
  assert.equal(isBlockedExternalExec('spec.pdf'), false)
  assert.equal(isBlockedExternalExec('demo.html'), false)

  // 3. PreviewStaticServer：回环绑定、MIME、HTML 控制台桥、Range 206、防逃逸
  const { url: htmlUrl, baseUrl } = await server.urlForFile(dir, 'demo.html')
  assert.ok(htmlUrl.startsWith('http://127.0.0.1:'))
  assert.ok(baseUrl.startsWith('http://127.0.0.1:'))

  const plainHtmlRes = await fetch(htmlUrl)
  assert.equal(plainHtmlRes.status, 200)
  assert.match(plainHtmlRes.headers.get('content-type') || '', /text\/html/)
  assert.equal(plainHtmlRes.headers.get('x-content-type-options'), 'nosniff')
  const plainHtmlText = await plainHtmlRes.text()
  assert.equal(plainHtmlText.includes('data-ad-bridge'), false)

  // 刷新计数查询参数（?v=N）不影响命中同一文件（预览刷新靠它换地址绕开旧缓存）
  const bustedHtmlRes = await fetch(`${htmlUrl}?v=1`)
  assert.equal(bustedHtmlRes.status, 200)
  assert.equal(await bustedHtmlRes.text(), plainHtmlText, '带 ?v= 查询参数仍返回同一文件（#8）')
  const bustedBridgeRes = await fetch(`${htmlUrl}?__ad_bridge=1&ch=smoke_ch2&v=2`)
  assert.equal(await bustedBridgeRes.text().then((t) => t.includes('data-ad-bridge="1"')), true, '查询参数与控制台桥共存（#8）')

  const bridgeHtmlRes = await fetch(`${htmlUrl}?__ad_bridge=1&ch=smoke_ch1`)
  assert.equal(bridgeHtmlRes.status, 200)
  const bridgeHtmlText = await bridgeHtmlRes.text()
  assert.equal(bridgeHtmlText.includes('data-ad-bridge="1"'), true)
  assert.equal(bridgeHtmlText.includes('"smoke_ch1"'), true)

  // HTTP Range 206 Partial Content 验证
  const { url: mp4Url } = await server.urlForFile(dir, 'sample.mp4')
  const rangeRes = await fetch(mp4Url, { headers: { Range: 'bytes=2-5' } })
  assert.equal(rangeRes.status, 206)
  assert.equal(rangeRes.headers.get('content-range'), 'bytes 2-5/16')
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes')
  assert.equal(await rangeRes.text(), 'CDEF')

  const suffixRangeRes = await fetch(mp4Url, { headers: { Range: 'bytes=-4' } })
  assert.equal(suffixRangeRes.status, 206)
  assert.equal(await suffixRangeRes.text(), 'MNOP')

  const invalidRangeRes = await fetch(mp4Url, { headers: { Range: 'bytes=999-1000' } })
  assert.equal(invalidRangeRes.status, 416)

  // PDF inline 头
  const { url: pdfUrl } = await server.urlForFile(dir, 'spec.pdf')
  const pdfRes = await fetch(pdfUrl)
  assert.equal(pdfRes.status, 200)
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
  assert.equal(pdfRes.headers.get('content-disposition'), 'inline')

  // 安全防逃逸：错 token / 原始 %2e%2e 路径穿越（用 node:http 绕过 fetch 的客户端 URL 归一化直接测试服务端校验）
  const badTokenRes = await fetch(htmlUrl.replace(/\/w\/[^/]+\//, '/w/deadbeef/'))
  assert.equal(badTokenRes.status, 403)
  const rawTraversalStatus = await new Promise((resolve, reject) => {
    import('node:http').then(({ default: http }) => {
      const u = new URL(baseUrl)
      const req = http.get({ host: u.hostname, port: Number(u.port), path: `${u.pathname}%2e%2e/secret.txt` }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error', reject)
    })
  })
  assert.equal(rawTraversalStatus, 403)

  // 4. 沙箱托管 + 离线 React UMD 运行时 + LRU 上限
  const sb = await server.registerSandbox({
    html: '<!doctype html><script src="__AGENTDECK_VENDOR_BASE__/react.js"></script><script src="__AGENTDECK_VENDOR_BASE__/react-dom.js"></script><p>ok</p>',
    workdir: dir
  })
  assert.equal(sb.ok, true)
  assert.ok(sb.url && sb.vendorBaseUrl)
  const sbHtml = await (await fetch(sb.url)).text()
  assert.ok(sbHtml.includes(`${sb.vendorBaseUrl}/react.js`))
  const reactVendorRes = await fetch(`${sb.vendorBaseUrl}/react.js`)
  assert.equal(reactVendorRes.status, 200)
  assert.ok((await reactVendorRes.text()).length > 5000)
  const reactDomVendorRes = await fetch(`${sb.vendorBaseUrl}/react-dom.js`)
  assert.equal(reactDomVendorRes.status, 200)
  assert.ok((await reactDomVendorRes.text()).length > 50000)

  // 5. DevServerManager：探测 + URL 嗅探 + 真实子进程启停与清理 + 注入拒绝
  assert.equal(extractLocalDevUrl('\x1b[32m  ➜  Local:   http://localhost:5173/\x1b[0m'), 'http://localhost:5173/')
  assert.equal(extractLocalDevUrl('ready on http://0.0.0.0:3000/app'), 'http://127.0.0.1:3000/app')

  const projDir = path.join(dir, 'vite-app')
  fs.mkdirSync(projDir, { recursive: true })
  fs.writeFileSync(path.join(projDir, 'server.cjs'), `
    const http = require('node:http');
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>LIVE_DEV_SERVER_OK</h1>');
    });
    srv.listen(0, '127.0.0.1', () => {
      console.log('  Local: http://127.0.0.1:' + srv.address().port + '/');
    });
  `)
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
    name: 'demo-vite-app',
    devDependencies: { vite: '^5.0.0' },
    scripts: { dev: 'node server.cjs', preview: 'node server.cjs' }
  }))

  const detected = detectProjectDevServer(projDir)
  assert.equal(detected.ok, true)
  assert.equal(detected.hasPackageJson, true)
  assert.equal(detected.framework, 'Vite')
  assert.equal(detected.scripts[0].name, 'dev')
  assert.equal(detected.scripts[0].recommended, true)

  // 拒绝非法/未声明脚本名
  await assert.rejects(devManager.start(projDir, 'dev && echo pwned'))
  await assert.rejects(devManager.start(projDir, 'nonexistent'))

  // 真实启动 → 自动嗅探 URL → 实测 HTTP 200 → 停止后端口关闭
  await devManager.start(projDir, 'dev')
  let liveUrl = ''
  for (let i = 0; i < 80; i++) {
    const st = devManager.status(projDir)
    if (st.url) { liveUrl = st.url; break }
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.ok(liveUrl.startsWith('http://127.0.0.1:'), `Dev server URL not detected; logs=${devManager.status(projDir).logs.join(' | ')}`)
  const liveBody = await (await fetch(liveUrl)).text()
  assert.ok(liveBody.includes('LIVE_DEV_SERVER_OK'))

  const stopped = await devManager.stop(projDir)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.url, undefined, '手动停止后 url 已清除（#10，修复前继续返回旧地址）')
  assert.equal(devManager.status(projDir).url, undefined, 'status 查询同样不再返回旧地址（#10）')
  // 等待端口释放
  let closed = false
  for (let i = 0; i < 20; i++) {
    try {
      await fetch(liveUrl)
      await new Promise((r) => setTimeout(r, 100))
    } catch {
      closed = true
      break
    }
  }
  assert.equal(closed, true, '停止 Dev Server 后端口应释放')

  // 异常退出：url 一并清除，status 落到 error，界面能看到错误说明（#10）
  fs.writeFileSync(path.join(projDir, 'crash-srv.cjs'), `
    console.log('  Local: http://127.0.0.1:59999/');
    process.exit(3);
  `)
  fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({
    name: 'demo-vite-app',
    devDependencies: { vite: '^5.0.0' },
    scripts: { dev: 'node server.cjs', preview: 'node server.cjs', 'serve-crash': 'node crash-srv.cjs' }
  }))
  await devManager.start(projDir, 'serve-crash')
  let crashState
  for (let i = 0; i < 80; i++) {
    crashState = devManager.status(projDir)
    if (crashState.status === 'error') break
    await new Promise((r) => setTimeout(r, 100))
  }
  assert.equal(crashState.status, 'error', '异常退出落到 error')
  assert.equal(crashState.url, undefined, '异常退出后 url 已清除（#10，修复前保留打不开的地址）')
  assert.ok(crashState.error, '异常退出带错误说明（#10）')

  console.log('✅ preview server & dev server smoke passed')
} finally {
  await devManager.dispose()
  await server.dispose()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(outside, { recursive: true, force: true })
}

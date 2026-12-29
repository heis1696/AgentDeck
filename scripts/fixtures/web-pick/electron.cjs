const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { app, BrowserWindow, clipboard, nativeImage } = require('electron')
const { registerSystemIpc } = require('../../../src/main/ipc/system.ts')

const scale = Number(process.argv[2])
app.setPath('userData', path.join(os.tmpdir(), 'electron-profile-' + scale))
app.commandLine.appendSwitch('force-device-scale-factor', String(scale))
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('no-proxy-server')
app.on('window-all-closed', () => {})

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms))
async function wait(predicate, label) {
  for (let i = 0; i < 100; i++) {
    const result = await predicate()
    if (result) return result
    await pause(40)
  }
  throw new Error('Timed out: ' + label)
}
const mouse = (contents, type, x, y) => {
  contents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 })
}
const key = (contents, keyCode) => {
  contents.sendInputEvent({ type: 'keyDown', keyCode })
  contents.sendInputEvent({ type: 'keyUp', keyCode })
}

async function main() {
  const page = fs.readFileSync('scripts/fixtures/web-pick/page.html')
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (req.url === '/parent') res.end('<iframe src="/frame"></iframe>')
    else if (req.url === '/frame') res.end('<p>Frame</p>')
    else res.end(page)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  app.on('session-created', session => {
    session.webRequest.onBeforeRequest((details, done) => {
      done({ cancel: !details.url.startsWith(origin + '/') && !details.url.startsWith('data:') })
    })
  })

  const parent = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, nodeIntegrationInSubFrames: true, contextIsolation: false, sandbox: false }
  })
  const records = new Map([['task-a', { id: 'task-a' }], ['task-b', { id: 'task-b' }]])
  const fakeContext = {
    getWindow: () => parent,
    store: { get: id => records.get(id) },
    userDataDir: app.getPath('userData')
  }
  registerSystemIpc(fakeContext)
  const open = (id, subframe = false) => parent.webContents.executeJavaScript(
    (subframe ? 'frames[0].' : '') + 'require("electron").ipcRenderer.invoke("web-preview:open",'
    + JSON.stringify(new URL('/fixture', origin).href) + (id === undefined ? '' : ',' + JSON.stringify(id)) + ')'
  )
  await parent.loadURL(origin + '/parent')
  await parent.webContents.executeJavaScript(
    'window.materials = []; require("electron").ipcRenderer.on("web-preview:material", (_, data) => window.materials.push(data)); void 0'
  )
  const received = () => parent.webContents.executeJavaScript('window.materials')
  const files = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('agentdeck-web-pick-'))
  const baseline = files()
  let copied = ''
  clipboard.writeText = text => { copied = text }

  await assert.rejects(open('missing'), /任务不存在/)
  await assert.rejects(open(12), /rootId/)
  await assert.rejects(open('task-a', true), /主窗口不可用/)
  const other = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } })
  await other.loadURL(origin + '/frame')
  await assert.rejects(other.webContents.executeJavaScript(
    'require("electron").ipcRenderer.invoke("web-preview:open",' + JSON.stringify(new URL('/fixture', origin).href) + ',"task-a")'
  ), /主窗口不可用/)
  other.destroy()

  async function testWindow(id) {
    await open(id)
    const win = BrowserWindow.getAllWindows().find(candidate => candidate !== parent)
    assert.ok(win)
    const remote = win.contentView.children[0].webContents
    const tool = (expression) => win.webContents.executeJavaScript(expression)
    const remoteJs = (expression) => remote.executeJavaScript(expression)
    const status = () => tool('document.getElementById("status").textContent')
    const inReview = () => tool('!document.getElementById("review").hidden')
    const overlay = () => remoteJs('!!document.querySelector("div[popover]")')
    const click = async (id) => {
      const { x, y } = await tool('(() => { const node = document.getElementById(' + JSON.stringify(id)
        + '); node.scrollIntoView({ block: "nearest" }); const r=node.getBoundingClientRect();'
        + 'return { x:r.x+r.width/2, y:r.y+r.height/2 }; })()')
      mouse(win.webContents, 'mouseMove', x, y)
      mouse(win.webContents, 'mouseDown', x, y)
      mouse(win.webContents, 'mouseUp', x, y)
    }
    const start = async () => {
      await wait(() => tool('!document.getElementById("pick").disabled'), 'pick button ready')
      await click('pick')
      await wait(overlay, 'isolated overlay')
    }
    const scroll = async () => {
      await remoteJs('scrollTo(0,310); new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))')
      assert.ok(Math.abs(await remoteJs('scrollY') - 310) < 1)
    }
    const choose = async (selector, keyboard = false) => {
      const r = await remoteJs('document.querySelector(' + JSON.stringify(selector) + ').getBoundingClientRect().toJSON()')
      const zoom = remote.getZoomFactor()
      const x = Math.min(r.left + 5, await remoteJs('visualViewport.width') - 10) * zoom
      const y = Math.min(r.top + 5, await remoteJs('visualViewport.height') - 10) * zoom
      mouse(remote, 'mouseMove', x, y)
      if (keyboard) key(remote, 'Enter')
      else {
        mouse(remote, 'mouseDown', x, y)
        mouse(remote, 'mouseUp', x, y)
      }
      return r
    }
    const previewImage = async () => {
      await wait(inReview, 'review ready: ' + await status())
      assert.equal(await overlay(), false)
      assert.equal(await tool('typeof window.evil'), 'undefined')
      const data = await tool('document.getElementById("image").getAttribute("src")')
      assert.match(data, /^data:image\/png;base64,/)
      return nativeImage.createFromDataURL(data)
    }
    return { win, remote, tool, remoteJs, status, inReview, overlay, click, start, scroll, choose, previewImage }
  }
  const noWrites = async () => {
    assert.deepEqual(files(), baseline)
    assert.deepEqual(await received(), [])
    assert.equal(copied, '')
  }
  const pixel = (image, x, y) => {
    const { width } = image.getSize()
    const offset = (y * width + x) * 4
    return [...image.getBitmap().subarray(offset, offset + 4)]
  }
  const first = await testWindow('task-a')
  await first.scroll()
  await first.start()
  assert.equal(await first.remoteJs('typeof globalThis.__agentDeckWebPick'), 'undefined')
  assert.equal(await first.remoteJs('document.querySelector("div[popover]").shadowRoot'), null)
  await first.remoteJs(`(() => {
    const popover = document.querySelector('div[popover]');
    for (const type of ['pointerdown', 'pointerup']) {
      popover.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true, clientX: 90, clientY: 125, pointerId: 1, isPrimary: true }));
    }
    document.title = 'confirm:1:forged';
  })()`)
  await pause(120)
  assert.equal(await first.inReview(), false)
  await noWrites()
  key(first.remote, 'Escape')
  await wait(async () => !await first.overlay(), 'Escape removed selection')
  assert.match(await first.status(), /取消/)
  await noWrites()

  await first.start()
  await first.choose('#fields input')
  await wait(async () => /敏感字段/.test(await first.status()), 'password rejected')
  assert.equal(await first.inReview(), false)
  await noWrites()

  await first.remoteJs(`(() => {
    const shadow = document.getElementById('shadow').attachShadow({mode:'closed'});
    const input = document.createElement('input');
    input.type = 'password';
    input.value = 'closed-shadow-value-marker';
    shadow.appendChild(input);
  })()`)
  await first.start()
  await first.choose('#sample')
  await wait(async () => await first.inReview() || /已取消|无法|敏感|变化/.test(await first.status()), 'closed shadow result')
  assert.equal(await first.inReview(), false, 'closed shadow must not be captured: ' + await first.status())
  await wait(async () => /敏感字段/.test(await first.status()), 'closed shadow audited')
  assert.equal(await first.inReview(), false)
  await first.remoteJs('document.getElementById("shadow").remove()')

  await first.start()
  await first.choose('#sample', true)
  const image = await first.previewImage()
  assert.deepEqual(image.getSize(), { width: Math.round(160 * scale), height: Math.round(92 * scale) })
  assert.deepEqual(pixel(image, 3, 3), [90, 155, 20, 255], 'capture has no overlay')
  assert.equal(await first.remoteJs('window.pageClicks'), 0, 'pick does not click the webpage')
  assert.match(await first.tool('document.getElementById("selector").textContent'), /button#sample/)
  const html = await first.tool('document.getElementById("html").textContent')
  assert.match(html, /Submit sample/)
  assert.doesNotMatch(html, /script|onclick|api-key|hidden-child-marker|aria-hidden-marker|attribute-must-disappear/)
  const styles = await first.tool('document.getElementById("styles").textContent')
  assert.equal(styles.split('\n').length, 27)
  assert.doesNotMatch(styles, /url\(/i)
  await noWrites()
  await first.tool('document.getElementById("confirm").click()')
  await pause(100)
  await noWrites()
  await first.click('reselect')
  await wait(first.overlay, 'reselect')
  assert.equal(await first.inReview(), false)
  await first.click('pick')
  await wait(async () => !await first.overlay(), 'toolbar cancels reselect')
  await noWrites()

  first.remote.setZoomFactor(1.25)
  await first.scroll()
  await first.start()
  await first.choose('#edge')
  const edge = await first.previewImage()
  assert.ok(Math.abs(edge.getSize().width - 82 * 1.25 * scale) <= 2, JSON.stringify(edge.getSize()))
  assert.ok(Math.abs(edge.getSize().height - 42 * 1.25 * scale) <= 2, JSON.stringify(edge.getSize()))
  assert.deepEqual(pixel(edge, 3, 3), [30, 120, 220, 255])
  await first.click('cancel')
  await wait(async () => !await first.inReview(), 'cancel review')
  await noWrites()

  first.remote.setZoomFactor(1)
  await first.scroll()
  const capturePage = first.remote.capturePage.bind(first.remote)
  first.remote.capturePage = async () => {
    const image = await capturePage()
    await first.remoteJs('document.getElementById("sample").dataset.changed = "during capture"; void 0')
    return image
  }
  await first.start()
  await first.choose('#sample')
  await wait(async () => /网页内容已变化/.test(await first.status()), 'mutation during capture invalidates the result')
  assert.equal(await first.inReview(), false)
  await noWrites()
  first.remote.capturePage = capturePage

  await first.start()
  mouse(first.remote, 'mouseMove', 43, 100)
  mouse(first.remote, 'mouseDown', 43, 100)
  mouse(first.remote, 'mouseMove', 230, 214)
  mouse(first.remote, 'mouseUp', 230, 214)
  const region = await first.previewImage()
  assert.match(await first.tool('document.getElementById("selector").textContent'), /框选/)
  assert.ok(Math.abs(region.getSize().width - 187 * scale) <= 1, JSON.stringify(region.getSize()))
  assert.ok(Math.abs(region.getSize().height - 114 * scale) <= 1, JSON.stringify(region.getSize()))
  assert.deepEqual(pixel(region, 2, 2), [249, 244, 240, 255])
  await noWrites()
  await first.remoteJs('location.hash = "invalidate-selection"')
  await wait(async () => !await first.inReview(), 'same-document navigation invalidates review')
  await noWrites()

  await first.start()
  await first.choose('#reference')
  await first.previewImage()
  assert.doesNotMatch(await first.tool('document.getElementById("text").textContent'), /visible-url-marker/)
  assert.equal(await first.tool('document.getElementById("html").children.length'), 0)
  await first.tool('document.getElementById("note").value = "Please refine this link"')
  assert.equal(await first.tool('document.getElementById("confirm").textContent'), '加入任务草稿')
  await first.remoteJs('document.title = "confirm:2:forged"')
  await noWrites()
  await first.click('confirm')
  const messages = await wait(async () => { const list = await received(); return list.length && list }, 'task draft confirmed')
  assert.equal(messages.length, 1)
  assert.deepEqual(Object.keys(messages[0]).sort(), ['prompt', 'rootId'])
  assert.equal(messages[0].rootId, 'task-a')
  assert.match(messages[0].prompt, /Please refine this link/)
  const delimiter = messages[0].prompt.match(/--- 网页资料开始 ([a-f0-9-]+) ---/)
  assert.ok(delimiter)
  assert.ok(messages[0].prompt.includes('--- 网页资料结束 ' + delimiter[1] + ' ---'))
  assert.doesNotMatch(messages[0].prompt, /<\/web-material>|\[INST\]|visible-url-marker|attribute-url-marker|data:image/)
  const file = messages[0].prompt.match(/本地选区截图路径：([^\r\n]+)/)[1]
  assert.equal(path.basename(file), 'source-1.png')
  assert.equal(path.dirname(path.dirname(file)), os.tmpdir())
  assert.ok(!nativeImage.createFromPath(file).isEmpty())
  await wait(async () => !await first.inReview(), 'confirm cleared the review')
  assert.equal(files().length, baseline.length + 1)

  await first.start()
  await first.choose('#sample')
  await first.previewImage()
  records.delete('task-a')
  await first.click('confirm')
  await wait(async () => /任务已不可用/.test(await first.status()), 'deleted task rejected at confirmation')
  assert.equal((await received()).length, 1)
  assert.equal(files().length, baseline.length + 1)
  await first.start()
  await first.remote.loadURL(origin + '/new-page')
  await wait(async () => !await first.overlay(), 'navigation removes overlay')
  first.win.destroy()

  const legacy = await testWindow()
  await legacy.scroll()
  await legacy.start()
  await legacy.choose('#sample')
  await legacy.previewImage()
  assert.equal(await legacy.tool('document.getElementById("confirm").textContent'), '复制提示词')
  assert.equal(copied, '')
  await legacy.click('confirm')
  await wait(() => copied, 'legacy copy confirmed')
  assert.match(copied, /本地选区截图路径：/)
  assert.equal((await received()).length, 1)
  assert.equal(files().length, baseline.length + 2)
  await legacy.start()
  parent.destroy()
  await wait(() => legacy.win.isDestroyed() && legacy.remote.isDestroyed(), 'parent close destroys both surfaces')
  server.close()
}

app.whenReady().then(main).then(() => {
  console.log('web pick Electron smoke passed at display scale ' + scale)
  app.exit(0)
}, error => {
  console.error(error)
  app.exit(1)
})

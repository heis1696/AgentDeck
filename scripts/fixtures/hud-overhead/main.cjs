const { app, BrowserWindow, ipcMain, session } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL, fileURLToPath } = require('node:url')
const { measureEvents } = require('./events.cjs')

const { HUD_ROOT: root, HUD_PROFILE: profile, HUD_KIND: kind } = process.env
const race = process.env.HUD_RACE === 'true'
if (!profile || !root || !['edge-bar', 'quota-widget'].includes(kind)) throw Error('Invalid fixture')
app.setPath('userData', profile)
app.setPath('sessionData', profile)
app.disableHardwareAcceleration()
for (const flag of ['disable-background-networking', 'disable-component-update', 'disable-sync']) {
  app.commandLine.appendSwitch(flag)
}
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND')

function state(revision) {
  const remainingPercent = revision === 1 ? 61 : 82
  return {
    snapshot: { revision, running: revision, expanded: false, pending: [], failures: [] },
    list: [{
      id: 'fixture', source: 'manual', provider: 'codex', label: 'sample-' + revision, status: 'ok',
      quota: {
        checkedAt: Date.now(), quality: 'valid',
        windows: [{ id: 'fixture', label: '5h', usedPercent: 100 - remainingPercent, remainingPercent }]
      }
    }],
    getState: { open: true, pinned: true, shortcut: '', shortcutRegistered: false },
    get: { theme: 'light', uiFontSize: 14 }
  }
}

function restrictRequests(browserSession, assets) {
  const requests = browserSession.webRequest
  requests.onBeforeRequest((request, done) => {
    let allowed = false
    try {
      const url = new URL(request.url)
      if (url.protocol === 'file:' && !url.host) {
        const file = fs.realpathSync(fileURLToPath(url))
        const relative = path.relative(root, file)
        allowed = !path.isAbsolute(relative) && !relative.startsWith('..')
          && /\.(html|css|js|woff2?|png|svg|webp)$/i.test(relative)
      }
    } catch {}
    done({ cancel: !allowed })
  })
  requests.onCompleted(request => {
    if (!request.url.startsWith('file:///')) return
    const file = fileURLToPath(request.url)
    if (/\.(js|css)$/i.test(file)) {
      assets[path.relative(root, file).split(path.sep).join('/')] = fs.statSync(file).size
    }
  })
  browserSession.setPermissionRequestHandler((_contents, _permission, done) => done(false))
  browserSession.setPermissionCheckHandler(() => false)
  browserSession.on('will-download', event => event.preventDefault())
}

async function run() {
  const assets = {}
  const isolated = session.fromPartition('hud-overhead', { cache: false })
  restrictRequests(isolated, assets)
  const window = new BrowserWindow({
    show: false, width: 400, height: 480,
    webPreferences: {
      session: isolated, preload: path.join(__dirname, 'bridge.cjs'), sandbox: true,
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false
    }
  })
  const contents = window.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect', 'will-attach-webview']) {
    contents.on(name, event => event.preventDefault())
  }
  const old = state(1)
  const fresh = state(2)
  const pending = new Map()
  const ready = new Promise((resolve, reject) => {
    contents.on('render-process-gone', (_event, details) => reject(Error(details.reason)))
    ipcMain.once('hud:error', (_event, error) => reject(Error(error)))
    ipcMain.once('hud:ready', (_event, report) => resolve(report))
    ipcMain.handle('hud:initial', (_event, key) => {
      if (!race || !['snapshot', 'list'].includes(key)) return old[key]
      return new Promise(reply => {
        pending.set(key, reply)
        if (pending.size === (kind === 'edge-bar' ? 2 : 1)) {
          contents.send('hud:push', fresh)
        }
      })
    })
    ipcMain.once('hud:release', () => {
      for (const [key, reply] of pending) reply(old[key])
    })
  })
  const entry = fs.existsSync(path.join(root, 'widget.html')) ? 'widget.html' : 'index.html'
  const url = pathToFileURL(path.join(root, entry))
  url.searchParams.set('window', kind)
  const [, report] = await Promise.all([contents.loadURL(url.href), ready])
  const pid = contents.getOSProcessId()
  const memory = app.getAppMetrics().find(item => item.pid === pid)?.memory
  if (!memory) throw Error('Renderer memory unavailable')
  const bytes = ext => Object.entries(assets).reduce((sum, [name, size]) => sum + (name.endsWith(ext) ? size : 0), 0)
  if (!bytes('.js') || !bytes('.css')) throw Error('Missing completed JS/CSS requests')
  const result = {
    kind, entry, race, electron: process.versions.electron, chromium: process.versions.chrome,
    assets, jsBytes: bytes('.js'), cssBytes: bytes('.css'), memoryKiB: memory, ...report
  }
  if (process.env.HUD_EVENTS === 'true') {
    result.events = await measureEvents('electron-webContents.send', (channel, frames) =>
      new Promise(resolve => {
        const delivered = []
        function receive(_event, payload) {
          delivered.push(payload)
          if (delivered.length === frames.length) {
            ipcMain.removeListener('hud:echo', receive)
            resolve(delivered)
          }
        }
        ipcMain.on('hud:echo', receive)
        for (const frame of frames) contents.send(channel, frame)
      }))
  }
  window.destroy()
  process.stdout.write('HUD_RESULT ' + JSON.stringify(result) + '\n', () => app.exit(0))
}

const timer = setTimeout(() => {
  console.error('HUD fixture timeout')
  app.exit(1)
}, 15000)
app.whenReady().then(run).catch(error => {
  console.error(error)
  app.exit(1)
}).finally(() => clearTimeout(timer))

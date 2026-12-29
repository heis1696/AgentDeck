// node scripts/smoke-edge-window.mjs
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import { build } from 'esbuild'

const pending = new Map()
const clock = {
  start(fn, ms) {
    const id = Symbol()
    pending.set(id, { fn, ms })
    return id
  },
  clear(id) { pending.delete(id) },
  fire(ms) {
    const due = [...pending].filter(([, job]) => job.ms === ms)
    assert.equal(due.length, 1, 'expected one timer at ' + ms)
    const [id, job] = due[0]
    pending.delete(id)
    job.fn()
  }
}

const primary = { workArea: { x: -1600, y: -800, width: 1600, height: 760 }, scaleFactor: 1.5 }
const secondary = { workArea: { x: 0, y: 0, width: 1000, height: 700 }, scaleFactor: 2 }
const screen = new EventEmitter()
screen.getPrimaryDisplay = () => primary
screen.getDisplayMatching = bounds => bounds.x < 0 ? primary : secondary
const powerMonitor = new EventEmitter()
const windows = []
let load = () => Promise.resolve()
class BrowserWindow extends EventEmitter {
  webContents = new EventEmitter()
  boundsWrites = 0
  topWrites = []
  raises = 0
  shows = 0
  visible = false
  destroyed = false
  pinned = false
  rejectPins = 0
  constructor(options) {
    super()
    this.options = options
    const { x, y, width, height } = options
    this.bounds = { x, y, width, height }
    windows.push(this)
  }
  loadURL(url) { this.url = url; return load() }
  loadFile(file, options) { this.file = { file, options }; return load() }
  getBounds() { return this.bounds }
  setBounds(bounds) { this.bounds = bounds; this.boundsWrites++ }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  showInactive() { this.visible = true; this.shows++; this.emit('show') }
  hide() { this.visible = false; this.emit('hide') }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed') }
  setBackgroundColor(color) { this.color = color }
  isAlwaysOnTop() { return this.pinned }
  setAlwaysOnTop(...args) {
    this.topWrites.push(args)
    this.pinned = args[0]
    if (this.pinned && this.rejectPins > 0) {
      this.rejectPins--
      this.pinned = false
    }
    this.emit('always-on-top-changed', {}, this.pinned)
  }
  moveTop() { this.raises++ }
}

const result = await build({
  stdin: {
    contents: "export * from './src/main/edge-window'; export * from './src/main/index/widget-target'",
    resolveDir: process.cwd()
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  define: {
    'process.platform': '"win32"',
    setTimeout: 'globalThis.edgeFixture.clock.start',
    clearTimeout: 'globalThis.edgeFixture.clock.clear'
  },
  plugins: [{
    name: 'fake-electron',
    setup(plugin) {
      plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture' }))
      plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: 'export const { BrowserWindow, screen, powerMonitor, globalShortcut } = globalThis.edgeFixture'
      }))
    }
  }]
})
globalThis.edgeFixture = { BrowserWindow, screen, powerMonitor, clock }
const bundle = { exports: {} }
new Function('module', 'require', '__dirname', result.outputFiles[0].text)(bundle, createRequire(import.meta.url), import.meta.dirname)
const { createEdgeWindow, widgetTarget } = bundle.exports
const htmlPath = path.resolve('src/renderer/index.html')
assert.equal(widgetTarget({ htmlPath }).htmlPath, path.resolve('src/renderer/widget.html'))
const legacy = path.resolve('scripts/fixtures/old-renderer/index.html')
assert.equal(widgetTarget({ htmlPath: legacy }).htmlPath, legacy, 'do not mix desktop and widget versions')
const devUrl = 'http://localhost:5173/?test=1#local'
assert.deepEqual(widgetTarget({ devUrl, htmlPath }), { url: devUrl, htmlPath })
const changes = []
let target = { url: 'http://localhost:5173/?hot=1&window=old#main', htmlPath: 'unused' }
const edge = createEdgeWindow({
  resolveTarget: () => target,
  iconPath: 'icon.png',
  preloadPath: 'preload.js',
  onChange: () => changes.push([edge.isVisible(), edge.isExpanded()])
})
const displayEvents = ['display-added', 'display-removed', 'display-metrics-changed']
const emitSystemEvents = () => {
  for (const event of displayEvents) screen.emit(event)
  powerMonitor.emit('resume')
  powerMonitor.emit('unlock-screen')
}
emitSystemEvents()
assert.equal(edge.getWindow(), null)
assert.equal(windows.length, 0)
assert.equal(pending.size, 0)
edge.applyTheme('dark', 'aurora')
edge.open()
edge.open()
const win = edge.getWindow()
assert.deepEqual(win.bounds, { x: -320, y: -784, width: 304, height: 40 })
assert.equal(win.url, 'http://localhost:5173/?hot=1&window=edge-bar#main')
assert.equal(win.options.icon, 'icon.png')
assert.equal(win.options.backgroundColor, '#0d0b1f')
for (const key of ['frame', 'focusable', 'transparent', 'show', 'resizable']) assert.equal(win.options[key], false)
assert.deepEqual(win.options.webPreferences, {
  preload: 'preload.js', contextIsolation: true, nodeIntegration: false, sandbox: false
})
let blocked = false
win.webContents.emit('before-input-event', { preventDefault: () => { blocked = true } })
assert.ok(blocked)
edge.hide()
edge.setExpanded(true)
win.emit('ready-to-show')
emitSystemEvents()
assert.equal(win.shows, 0)
assert.equal(pending.size, 0)
edge.toggle()
assert.equal(win.shows, 1)
assert.equal(win.visible, true)
edge.applyTheme('light', 'deck')
assert.equal(win.color, '#d9e1e0')
win.bounds = { x: 696, y: 660, width: 304, height: 40 }
edge.setExpanded(true)
edge.setExpanded(true)
assert.deepEqual(win.bounds, { x: 600, y: 280, width: 400, height: 420 })
assert.equal(win.boundsWrites, 1)
assert.deepEqual(changes, [[true, false], [false, false], [true, false], [true, true]])
win.pinned = false
win.rejectPins = 1
win.emit('blur')
assert.deepEqual(win.topWrites.slice(-3), [[true, 'screen-saver'], [false], [true, 'screen-saver']])
assert.ok(win.pinned)
win.emit('blur')
win.pinned = false
clock.fire(120)
assert.ok(win.pinned)
const raises = win.raises
emitSystemEvents()
win.pinned = false
clock.fire(120)
assert.ok(win.pinned && win.raises > raises)
secondary.workArea = { x: 80, y: 50, width: 220, height: 180 }
clock.fire(200)
assert.deepEqual(win.bounds, secondary.workArea)
assert.equal(win.boundsWrites, 2)
win.pinned = false
win.rejectPins = 10
win.emit('always-on-top-changed', {}, false)
clock.fire(120)
assert.equal(pending.size, 0)
assert.equal(win.rejectPins, 6)
emitSystemEvents()
let prevented = false
win.emit('close', { preventDefault: () => { prevented = true } })
assert.ok(prevented && !edge.isVisible() && !edge.isExpanded() && !win.visible)
assert.equal(pending.size, 0)
const writes = win.topWrites.length
edge.setExpanded(true)
emitSystemEvents()
assert.equal(win.topWrites.length, writes)
assert.equal(win.shows, 1)
edge.open()
assert.equal(win.bounds.height, 40)
win.webContents.emit('render-process-gone')
assert.ok(win.destroyed && edge.isVisible())
assert.deepEqual(win.eventNames(), [])
assert.deepEqual(win.webContents.eventNames(), [])
assert.equal(edge.getWindow(), null)
target = { htmlPath: 'fresh.html' }
let rejectOld
load = () => new Promise((_, reject) => { rejectOld = reject })
clock.fire(500)
const old = edge.getWindow()
assert.deepEqual(old.file, { file: 'fresh.html', options: { query: { window: 'edge-bar' } } })
old.webContents.emit('render-process-gone')
load = () => Promise.resolve()
clock.fire(1500)
const next = edge.getWindow()
rejectOld(new Error('stale load'))
await Promise.resolve()
old.emit('ready-to-show')
assert.equal(old.shows, 0)
assert.equal(edge.getWindow(), next)
edge.hide()
edge.open()
next.emit('ready-to-show')
assert.equal(next.shows, 1)
next.destroy()
edge.hide()
assert.equal(pending.size, 0)
load = async () => { throw new Error('load failure') }
edge.open()
for (const delay of [500, 1500, 5000]) {
  await Promise.resolve()
  assert.equal(edge.getWindow(), null)
  clock.fire(delay)
}
await Promise.resolve()
assert.ok(!edge.isVisible() && !edge.isExpanded())
assert.equal(pending.size, 0)
load = () => Promise.resolve()
edge.open()
const last = edge.getWindow()
last.emit('ready-to-show')
emitSystemEvents()
edge.dispose()
edge.dispose()
edge.open()
assert.ok(last.destroyed && !edge.isVisible())
assert.deepEqual(last.eventNames(), [])
assert.deepEqual(last.webContents.eventNames(), [])
assert.equal(edge.getWindow(), null)
assert.equal(pending.size, 0)
assert.deepEqual(screen.eventNames(), [])
assert.deepEqual(powerMonitor.eventNames(), [])
delete globalThis.edgeFixture
console.log('edge-window smoke passed')

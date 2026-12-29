import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const temp = mkdtempSync(path.join(os.tmpdir(), 'agentdeck-attention-host-'))
const require = createRequire(import.meta.url)
const app = new EventEmitter()
const handlers = new Map()
const frame = () => {
  const messages = []
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: {}, send: (...args) => messages.push(structuredClone(args)), isLoadingMainFrame: () => false
  })
  return { webContents, messages, isDestroyed: () => false, event: { sender: webContents, senderFrame: webContents.mainFrame } }
}
const main = frame(), bar = frame(), other = frame()
const menu = []
let tip, opened = false, expanded = false, focused = 0, toggled = 0, quit = false, destroyed = false
let host, broker
globalThis.fixture = {
  app,
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) },
  Menu: { buildFromTemplate: items => items },
  Tray: class extends EventEmitter {
    setToolTip(text) { tip = text }
    setContextMenu(items) { menu.splice(0, menu.length, ...items) }
    destroy() { destroyed = true }
  },
  createEdgeWindow: ({ onChange }) => ({
    isExpanded: () => expanded, isVisible: () => opened,
    getWindow: () => opened ? bar : null,
    toggle() { opened = !opened; expanded = false; onChange() },
    setExpanded(value) { expanded = value; onChange() },
    dispose() { opened = false }
  })
}
try {
  const outfile = path.join(temp, 'host.cjs')
  await build({
    stdin: { contents: "export * from './src/main/index/attention'; export * from './src/main/permission-broker'", resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', outfile,
    plugins: [{ name: 'desktop', setup(b) {
      b.onResolve({ filter: /^(electron|\.\.\/edge-window)$/ }, args => ({ path: args.path, namespace: 'fake' }))
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: 'module.exports = globalThis.fixture' }))
    } }]
  })
  const { createAttentionHost, PermissionBroker } = require(outfile)
  broker = new PermissionBroker(() => host.queue.permissionsChanged(), 60_000)
  host = createAttentionHost({
    main: () => main, focusMain: () => focused++, toggleQuota: () => toggled++, quit: () => { quit = true },
    pendingAll: () => broker.pendingAll()
  })
  const task = { id: 'a', title: 'private title', runId: 'r', status: 'running', createdAt: 1 }
  const question = { ...task, status: 'done', id: 'q', pendingQuestion: {
    questionId: 'q1', status: 'pending', questions: [{ question: 'private question', options: [] }], createdAt: 2
  } }
  host.queue.reset([task, question])
  const invoke = (name, sender, ...args) => handlers.get('attention:' + name)(sender.event, ...args)
  const click = pattern => menu.find(item => pattern.test(item.label)).click()
  assert.match(tip, /待处理 1 · 运行 1/)
  click(/配额小窗/)
  assert.equal(toggled, 1)
  click(/显示屏幕边缘条/)
  assert.equal(focused, 0)
  assert.throws(() => invoke('snapshot', other))
  assert.throws(() => invoke('snapshot', { event: { ...bar.event, senderFrame: {} } }))
  assert.throws(() => invoke('set-expanded', main, true))
  assert.throws(() => invoke('set-expanded', bar, 'yes'))
  invoke('set-expanded', bar, true)
  const pending = broker.ask('a', {
    requestId: 4, connectionId: 'secret', toolName: 'private tool', reason: 'private reason', riskLevel: 'low',
    options: [{ optionId: 'yes', name: 'allow', response: { decision: 'allow' } }]
  }, 'v1', { source: 'provider', runId: 'r', turnId: 't' })
  const snapshot = invoke('snapshot', bar)
  assert.equal(snapshot.expanded, true)
  assert.deepEqual(snapshot.pending.map(row => row.kind), ['permission', 'question'])
  assert.match(tip, /待处理 2/)
  assert.doesNotMatch(tip + JSON.stringify(menu), /private|secret/)
  assert.equal(main.messages.length, 0)
  const card = snapshot.pending[0].request
  assert.equal(card.connectionId, undefined)
  assert.equal(card.requestId, undefined)
  click(/待处理/)
  assert.deepEqual(main.messages.pop(), ['task:focus', 'a'])
  for (const sender of [bar, main]) host.checkSender(sender.event)
  assert.throws(() => host.checkSender(other.event))
  const answer = { brokerId: card.brokerId, requestToken: card.requestToken, decision: { decision: 'allow', optionId: 'yes' } }
  assert.equal(broker.resolve(answer).ok, true)
  assert.equal(broker.resolve(answer).ok, false)
  await pending
  assert.equal(bar.messages.at(-1)[1].pending.length, 1)
  assert.throws(() => invoke('open-task', bar, 'a'))
  invoke('open-task', bar, 'q')
  assert.deepEqual(main.messages.pop(), ['task:focus', 'q'])
  host.queue.remove('q')
  host.queue.update({ ...task, status: 'failed', endedAt: 4 })
  const old = invoke('snapshot', bar).failures[0].key
  click(/隐藏屏幕边缘条/)
  assert.match(tip, /失败未读 1/)
  assert.throws(() => invoke('mark-seen', bar, old))
  click(/显示屏幕边缘条/)
  host.queue.update({ ...task, runId: 'r2', status: 'failed', endedAt: 5 })
  invoke('mark-seen', bar, old)
  assert.match(tip, /失败未读 1/)
  invoke('mark-seen', bar, invoke('snapshot', bar).failures[0].key)
  assert.doesNotMatch(tip, /失败未读/)
  assert.match(tip, /待处理 0 · 运行 0/)
  const revisions = bar.messages.map(([name, snap]) => {
    assert.equal(name, 'attention:updated')
    return snap.revision
  })
  assert.ok(revisions.every((n, i) => i === 0 || n > revisions[i - 1]))
  click(/退出/)
  assert.equal(quit, true)
  host.dispose()
  assert.equal(handlers.size, 0)
  assert.equal(app.listenerCount('child-process-gone'), 0)
  assert.ok(destroyed)
  console.log('Attention host passed: tray, focused task, frame ownership, competing replies, failure identity and disposal.')
} finally {
  host?.dispose()
  broker?.shutdown()
  delete globalThis.fixture
  rmSync(temp, { recursive: true, force: true })
}

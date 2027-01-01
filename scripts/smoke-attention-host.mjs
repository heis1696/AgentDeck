import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    open() { if (!opened) { opened = true; onChange() } },
    hide() { if (opened) { opened = false; expanded = false; onChange() } },
    setExpanded(value) { expanded = value; onChange() },
    dispose() { opened = false; expanded = false }
  })
}
try {
  const outfile = path.join(temp, 'host.cjs')
  await build({
    stdin: { contents: `export * from './src/main/index/attention'; export * from './src/main/permission-broker';
      export * from './src/main/execution/runtime-push'`, resolveDir: process.cwd() },
    bundle: true, platform: 'node', format: 'cjs', outfile,
    plugins: [{ name: 'desktop', setup(b) {
      b.onResolve({ filter: /^(electron|\.\.\/edge-window)$/ }, args => ({ path: args.path, namespace: 'fake' }))
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: 'module.exports = globalThis.fixture' }))
    } }]
  })
  const { createAttentionHost, PermissionBroker, runtimePublisher, stampRuntime } = require(outfile)
  broker = new PermissionBroker((taskId, request) => host.onRunnerUpdate('task:permission', { taskId, request }), 60_000)
  const options = {
    storageDir: path.join(temp, 'profile'),
    main: () => main, focusMain: () => focused++, toggleQuota: () => toggled++, quit: () => { quit = true },
    pendingAll: () => broker.pendingAll(), agentName: () => '疾风'
  }
  const preferenceFile = path.join(options.storageDir, 'attention-hud.json')
  host = createAttentionHost(options)
  const task = { id: 'a', title: 'private title', agentId: 'wind', runId: 'r', status: 'running', createdAt: 1,
    workdir: 'C:/private/repo', contextUsage: { usedTokens: 62, maxTokens: 100, model: 'private model' } }
  const question = { ...task, status: 'done', id: 'q', pendingQuestion: {
    questionId: 'q1', status: 'pending', questions: [{ question: 'private question', options: [] }], createdAt: 2
  } }
  host.queue.reset([task, question])
  const invoke = (name, sender, ...args) => handlers.get('attention:' + name)(sender.event, ...args)
  const click = pattern => menu.find(item => pattern.test(item.label)).click()
  assert.match(tip, /待处理 1 · 运行 1/)
  assert.equal(invoke('snapshot', main).visible, false)
  assert.throws(() => readFileSync(preferenceFile), { code: 'ENOENT' })
  assert.deepEqual(main.messages, [])
  click(/配额小窗/)
  assert.equal(toggled, 1)
  click(/显示屏幕边缘条/)
  assert.deepEqual(main.messages.pop(), ['attention:visibility', true])
  assert.match(menu[2].label, /隐藏/)
  assert.equal(invoke('snapshot', main).visible, true)
  assert.equal(focused, 0)
  assert.throws(() => invoke('snapshot', other))
  assert.throws(() => invoke('snapshot', { event: { ...bar.event, senderFrame: {} } }))
  assert.throws(() => invoke('set-visible', bar, false))
  assert.throws(() => invoke('set-visible', { event: { ...main.event, senderFrame: {} } }, false))
  assert.throws(() => invoke('set-visible', main, 'yes'))
  assert.throws(() => invoke('set-expanded', main, true))
  assert.throws(() => invoke('set-expanded', bar, 'yes'))
  assert.equal(invoke('snapshot', bar).runningAgents, undefined)
  invoke('set-expanded', bar, true)
  assert.deepEqual(invoke('snapshot', bar).runningAgents, [{ key: 1, name: '疾风', phase: undefined, action: undefined, contextRatio: 0.62 }])
  let runtime = { phase: 'tool', runId: task.runId, label: 'private label', detail: 'Read · C:/private/argument',
    blocker: { label: 'private blocker' }, history: [{ detail: 'private transcript' }] }
  const live = runtimePublisher(() => stampRuntime({ ...task, runtimeStatus: runtime }), update => host.onRunnerUpdate('task:runtime-status', update))
  live(task.id)
  await Promise.resolve()
  const toolSnapshot = bar.messages.at(-1)[1]
  assert.equal(toolSnapshot.runningAgents[0].phase, 'tool')
  assert.equal(toolSnapshot.runningAgents[0].action, 'read')
  runtime = { ...runtime, detail: 'apply_patch · C:/private/edit' }
  live(task.id)
  await Promise.resolve()
  const edited = bar.messages.at(-1)[1]
  assert.ok(edited.revision > toolSnapshot.revision)
  assert.equal(edited.runningAgents[0].phase, 'tool')
  assert.equal(edited.runningAgents[0].action, 'edit')
  runtime = { ...runtime, phase: 'streaming' }
  live(task.id)
  await Promise.resolve()
  const streaming = bar.messages.at(-1)[1]
  assert.ok(streaming.revision > edited.revision)
  assert.equal(streaming.runningAgents[0].phase, 'streaming')
  host.queue.updateRuntime({ taskId: task.id, status: 'running', runtimeStatus: { ...runtime, phase: 'thinking', revision: 1 } })
  host.queue.updateRuntime({ taskId: task.id, status: 'running', runtimeStatus: { ...runtime, phase: 'tool', runId: 'stale', revision: 100 } })
  host.onRunnerUpdate('task:updated', { ...task, contextUsage: { usedTokens: 105, maxTokens: 100 } })
  assert.deepEqual(bar.messages.at(-1)[1].runningAgents[0], { key: 1, name: '疾风', phase: 'streaming', action: undefined, contextRatio: 1.05 })
  const pending = broker.ask('a', {
    requestId: 4, connectionId: 'secret', toolName: 'private tool', reason: 'private reason', riskLevel: 'low',
    input: { filename: 'C:/private/argument', command: 'secret parameter' },
    options: [{ optionId: 'yes', name: 'allow private file', description: 'C:/private/description', response: { decision: 'allow' } }]
  }, 'v1', { source: 'provider', runId: 'r', turnId: 't' })
  const snapshot = invoke('snapshot', bar)
  assert.equal(snapshot.expanded, true)
  assert.deepEqual(snapshot.pending.map(row => row.kind), ['permission', 'question'])
  assert.match(tip, /待处理 2/)
  assert.doesNotMatch(tip + JSON.stringify(menu), /private|secret/)
  assert.doesNotMatch(JSON.stringify(bar.messages), /private|secret/)
  assert.equal(main.messages.length, 0)
  assert.equal(snapshot.pending[1].detailsInMain, true)
  assert.deepEqual(snapshot.pending[1].question.questions, [])
  const card = snapshot.pending[0].request
  assert.equal(card.connectionId, undefined)
  assert.equal(card.requestId, undefined)
  assert.equal(card.input, undefined)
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
  assert.deepEqual(main.messages.pop(), ['attention:visibility', false])
  assert.match(tip, /失败未读 1/)
  assert.throws(() => invoke('mark-seen', bar, old))
  click(/显示屏幕边缘条/)
  assert.deepEqual(main.messages.pop(), ['attention:visibility', true])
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

  assert.deepEqual(JSON.parse(readFileSync(preferenceFile, 'utf8')), { visible: true })
  host = createAttentionHost(options)
  assert.equal(invoke('snapshot', main).visible, true, 'restart restores tray choice')
  assert.deepEqual(main.messages.pop(), ['attention:visibility', true])
  invoke('set-visible', main, false)
  assert.deepEqual(main.messages.pop(), ['attention:visibility', false])
  assert.equal(invoke('snapshot', main).visible, false)
  assert.match(menu[2].label, /显示/)
  host.dispose()
  host = createAttentionHost(options)
  assert.equal(invoke('snapshot', main).visible, false, 'restart restores main-window choice')
  assert.deepEqual(JSON.parse(readFileSync(preferenceFile, 'utf8')), { visible: false })
  host.dispose()
  writeFileSync(preferenceFile, '{ malformed json')
  host = createAttentionHost(options)
  assert.equal(invoke('snapshot', main).visible, false, 'corrupt preference falls back to closed')
  rmSync(preferenceFile)
  mkdirSync(preferenceFile)
  assert.throws(() => invoke('set-visible', main, true), /无法保存桌面 HUD 可见性/)
  assert.equal(invoke('snapshot', main).visible, false, 'failed write leaves both controls on the current state')
  assert.match(menu[2].label, /显示/)
  console.log('PASS attention host persisted visibility, boolean-only sync, independent runtime updates, safe snapshots, approvals and frame ownership')
} finally {
  host?.dispose()
  broker?.shutdown()
  delete globalThis.fixture
  rmSync(temp, { recursive: true, force: true })
}

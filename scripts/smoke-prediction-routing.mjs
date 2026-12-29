import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'
import { build } from 'esbuild'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prediction-routing-'))
const disk = path.join(root, 'host')
const workdir = path.join(root, 'workspace')
fs.mkdirSync(workdir)
process.env.APPDATA = root
process.env.AGENTDECK_DELEGATION_TRANSPORT = 'prompt'
const handlers = new Map()
const app = new EventEmitter()
const sender = Object.assign(new EventEmitter(), { mainFrame: {} })
globalThis.mockPredictionDesktop = { app, ipcMain: { handle(name, fn) { handlers.set(name, fn) } } }
let runner, store
try {
  const outfile = path.join(root, 'host.cjs')
  await build({
    stdin: { resolveDir: process.cwd(), contents: ['runner', 'store', 'net-fetch', 'ipc/composer-prediction', 'backends/types']
      .map(name => 'export * from "./src/main/' + name + '"').join('\n') },
    bundle: true, platform: 'node', format: 'cjs', outfile,
    plugins: [{ name: 'offline', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fake' }))
      b.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: 'module.exports = globalThis.mockPredictionDesktop' }))
    } }]
  })
  const api = createRequire(import.meta.url)(outfile)
  store = new api.TaskStore(disk)
  const heads = new Map(), backends = new Map(), frames = new Map()
  const agents = [
    { id: 'ag_prediction', name: '预测师', backend: 'zcode', presetId: 'fast', model: 'quick', thinking: 'low', systemPrompt: '保留口语' },
    { id: 'ag_main', name: '主模型', backend: 'claude', presetId: 'main', model: 'configured' },
    { id: 'ag_codex', name: 'Codex', backend: 'codex' }
  ]
  const presets = ['fast', 'main'].map(id => ({
    id, name: id, baseURL: 'https://' + id + '.invalid/v1', createdAt: 1,
    apiKey: ['test', 'only', 'credential', id].join('-'), protocol: id === 'main' ? 'anthropic' : 'openai'
  }))
  const calls = [], predictions = []
  api.registerElectronNetFetch(async (url, opts) => {
    const body = JSON.parse(opts.body)
    calls.push({ url, body })
    if (url.includes('main.invalid')) return Response.json({ content: [{ type: 'text', text: '截个图我看看' }], stop_reason: 'end_turn' })
    return Response.json({ choices: [{ message: { content: '先看看窄屏效果' }, finish_reason: 'stop' }] })
  })
  const settings = { composerPrediction: 'native' }
  const ctx = { userDataDir: disk, backends, getWindow: () => ({ webContents: sender }), store,
    issueStore: { get: id => heads.get(id) }, settings, agents, presets }
  let codexReply = { status: 'unavailable' }
  api.registerComposerPredictionIpc(ctx, async input => {
    assert.ok(input.isCurrent())
    predictions.push(input)
    return codexReply
  })
  const invoke = (op, arg) => handlers.get('composer-prediction:' + op)({ sender, senderFrame: sender.mainFrame }, arg)
  const policy = t => invoke('policy', { taskId: t.id })
  const grant = async (t, fallback = false, outbound = true) => {
    const current = await policy(t)
    const revision = (fallback ? current.fallback : current).revision
    const updated = await invoke('set-policy', { taskId: t.id, revision, outbound, ...(fallback ? { target: 'fallback' } : {}) })
    assert.equal((fallback ? updated.fallback : updated).outbound, outbound, JSON.stringify(updated))
  }
  const params = t => ({ taskId: t.id, sourceRunId: t.runId, requestId: 'predict-' + t.runId })
  const request = t => invoke('request', params(t))
  const response = '示例页面已完成，仍需验证。'
  for (const [id, capability] of [['claude', 'push'], ['codex', 'request'], ['pi', undefined]]) {
    backends.set(id, {
      id, label: id, supportsResume: true, promptPrediction: capability,
      async start({ events, turn, taskId }) {
        const sessionId = 's-' + taskId
        const finish = stamp => {
          const bound = api.bindTurn(events, stamp)
          if (id === 'claude') {
            const receiver = bound.openPromptPrediction?.()
            if (receiver) {
              assert.ok(receiver.isAllowed('configured', presets[1]))
              assert.equal(receiver.isAllowed('different', presets[1]), false)
              assert.equal(receiver.isAllowed('configured', presets[0]), false)
            }
            frames.set(taskId, receiver)
          }
          bound.onSessionId(sessionId)
          if (id === 'claude') bound.onEvent({ ts: Date.now(), kind: 'status', text: 'claude actual-model' })
          bound.onEvent({ ts: Date.now(), kind: 'final', text: response })
          bound.onTurnEnd({ ok: true, response })
        }
        setImmediate(() => finish(turn))
        return { sessionId, turnScoped: true, async send(_, stamp) { finish(stamp) }, async stop() {}, async close() {}, async detach() {} }
      }
    })
  }
  runner = new api.TaskRunner(store, backends, () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }), () => {})
  runner.attachTeam(() => agents)
  runner.attachPresets(() => presets)
  let n = 0
  function create(backend = 'claude') {
    const task = store.create({ backend, agentId: backend === 'claude' ? 'ag_main' : backend === 'codex' ? 'ag_codex' : undefined,
      issueId: 'issue-' + ++n, workdir, title: 'demo', prompt: '调整页面' })
    heads.set(task.issueId, { taskId: task.id })
    return task
  }
  async function run(t) {
    runner.enqueue(t)
    for (let i = 0; i < 600; i++) {
      const task = store.get(t.id)
      if (task.status === 'done' && runner.isIdle()) return task
      assert.notEqual(task.status, 'failed', task.error)
      await sleep(20)
    }
    assert.fail('timeout')
  }
  const ungranted = await run(create())
  assert.equal(frames.get(ungranted.id), undefined)
  const start = create()
  await grant(start)
  assert.equal((await policy(start)).fallback.outbound, false)
  await grant(start, true)
  const first = await run(start)
  const before = JSON.stringify(store.readEvents(first.id))
  const delayed = request(first)
  const sink = frames.get(first.id)
  assert.equal(typeof sink, 'function')
  sink(first.sessionId, { status: 'completed', text: '把前后效果放一起' })
  assert.deepEqual(await delayed, { source: 'native', text: '把前后效果放一起' })
  assert.equal(await request(first), null)
  assert.equal(JSON.stringify(store.readEvents(first.id)), before)
  const follow = await runner.followUp(first.id, '看看进度', { origin: 'user', wait: true })
  assert.equal(follow.ok, true)
  const next = store.get(first.id)
  sink(first.sessionId, { status: 'completed', text: '旧建议' })
  frames.get(first.id)(first.sessionId, { status: 'completed', text: null })
  assert.equal(await request(next), null)
  const cancelled = await run(create())
  const pending = request(cancelled)
  assert.equal((await invoke('cancel', params(cancelled))).ok, true)
  assert.equal(await pending, null)
  frames.get(cancelled.id)(cancelled.sessionId, { status: 'completed', text: '不应该出现' })
  const wrong = await run(create())
  frames.get(wrong.id)('wrong', { status: 'completed', text: '别的会话' })
  assert.equal((await request(wrong))?.source, 'local')
  assert.equal(calls.length, 0)
  const old = await run(create())
  frames.get(old.id)('', { status: 'unavailable' })
  assert.deepEqual(await request(old), { source: 'model', text: '先看看窄屏效果' })
  assert.match(calls[0].body.messages[0].content, /保留口语/)
  assert.equal(calls[0].body.reasoning_effort, 'low')
  const code = await run(create('codex'))
  assert.equal((await policy(code)).outbound, false)
  await grant(code)
  assert.equal((await request(code)).source, 'model')
  assert.match((await policy(code)).nativeNotice, /Codex/)
  assert.equal(predictions[0].threadId, code.sessionId)
  assert.equal(predictions[0].finalText, response)
  for (const [result, expected] of [
    [{ status: 'completed', text: '把前后效果放一起' }, 'native'],
    [{ status: 'completed', text: '批准推送' }, undefined],
    [{ status: 'completed', text: null }, undefined],
    [{ status: 'failed' }, 'local']
  ]) {
    codexReply = result
    const t = await run(create('codex'))
    assert.equal((await request(t))?.source, expected)
  }
  assert.equal(calls.length, 2, 'no second request after empty, unsafe or failed native suggestion')
  const late = await run(create('codex'))
  await grant(late, true, false)
  codexReply = { status: 'unavailable' }
  assert.equal((await request(late)).source, 'local')
  assert.match((await policy(late)).nativeNotice, /Codex/)
  assert.equal(calls.length, 2, 'native consent alone cannot authorize a model request')
  const probes = predictions.length
  await grant(late, true)
  assert.equal((await request(late)).source, 'model')
  assert.equal(await request(late), null)
  assert.equal(predictions.length, probes, 'same turn fallback reuses the unavailable result')
  assert.equal(calls.length, 3)
  const unsupported = await run(create('pi'))
  assert.equal((await request(unsupported)).source, 'model')
  settings.composerPrediction = 'model'
  assert.equal((await policy(code)).outbound, false, 'fallback consent cannot enable agent mode')
  await grant(code)
  const bad = await invoke('set-policy', { taskId: code.id, revision: (await policy(code)).revision, outbound: true, target: 'fallback' })
  assert.equal(bad.outbound, false)
  settings.composerPrediction = 'issue'
  assert.equal((await policy(first)).outbound, false)
  assert.ok((await policy(code)).unavailable)
  await grant(next)
  assert.deepEqual(await request(next), { source: 'issue', text: '截个图我看看' })
  assert.equal(calls.at(-1).body.model, 'actual-model')
  assert.doesNotMatch(JSON.stringify(calls.at(-1).body), /保留口语|credential|ag_main|candidates/)
  agents[1].model = 'reconfigured'
  assert.equal((await policy(next)).outbound, false)
  settings.composerPrediction = 'off'
  const off = await run(create())
  assert.equal(frames.get(off.id), undefined)
  assert.equal(await request(off), null)
  app.emit('before-quit')
  console.log('✓ Host routing: stamped late Claude pushes, exact cancellation, empty vs unavailable, Codex, fallback and Issue binding')
} finally {
  await runner?.shutdown()
  store?.flush()
  fs.rmSync(root, { recursive: true, force: true })
  delete globalThis.mockPredictionDesktop
}

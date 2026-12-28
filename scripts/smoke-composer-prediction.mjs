import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-prediction-'))
const disk = path.join(tmp, 'data')
const workspace = fs.mkdtempSync(path.join(tmp, 'workspace-'))
const otherWorkspace = fs.mkdtempSync(path.join(tmp, 'other-'))
const originalFetch = globalThis.fetch
const electron = {
  app: new EventEmitter(),
  handlers: new Map(),
  ipcMain: { handle: (channel, fn) => electron.handlers.set(channel, fn) }
}
globalThis.predictionSmokeElectron = electron

try {
  const outfile = path.join(tmp, 'prediction.cjs')
  await build({
    stdin: { resolveDir: process.cwd(), contents: ['ipc/composer-prediction', 'net-fetch', 'store']
      .map(name => `export * from './src/main/${name}'`).join('\n') },
    bundle: true, platform: 'node', outfile,
    plugins: [{ name: 'desktop', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: 'export const { app, ipcMain } = globalThis.predictionSmokeElectron'
      }))
    } }]
  })
  const { registerComposerPredictionIpc, registerElectronNetFetch, TaskStore } = createRequire(import.meta.url)(outfile)
  const store = new TaskStore(disk)
  const issueHeads = new Map()
  const newSender = () => Object.assign(new EventEmitter(), { mainFrame: {} })
  let sender = newSender()
  const ctx = {
    userDataDir: disk, getWindow: () => ({ webContents: sender }), store,
    issueStore: { get: id => issueHeads.get(id) }, settings: {},
    agents: [{ id: 'ag_triage', presetId: 'preset', model: 'example-model', systemPrompt: 'PERSONA_HIDDEN' }],
    presets: [{ id: 'preset', name: 'Example', baseURL: 'https://example.invalid/v1', apiKey: ['test', 'fixture', 'credential'].join('-'), createdAt: 1 }]
  }
  const calls = []
  const openAi = text => Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
  let reply = () => openAi('请列出可选方案及其取舍。')
  const fake = async (url, options) => {
    calls.push({ url, ...options })
    return reply(url, options)
  }
  globalThis.fetch = fake
  registerElectronNetFetch(fake)
  registerComposerPredictionIpc(ctx)
  assert.deepEqual([...electron.handlers.keys()], ['request', 'cancel', 'policy', 'set-policy'].map(name => `composer-prediction:${name}`))
  const invoke = (channel, input, event = { sender, senderFrame: sender.mainFrame }) => electron.handlers.get(`composer-prediction:${channel}`)(event, input)
  const request = (task, requestId = 'request') => ({ taskId: task.id, sourceRunId: task.runId, requestId })
  const policy = task => invoke('policy', { taskId: task.id })
  const set = (task, revision, outbound) => invoke('set-policy', { taskId: task.id, revision, outbound })
  const consent = async task => {
    const current = await policy(task)
    assert.equal(current.unavailable, undefined)
    return set(task, current.revision, true)
  }
  function event(task, kind, text, more) {
    store.appendEvent(task.id, { ts: Date.now(), kind, text, execution: { runId: task.runId }, ...more })
  }
  let next = 0
  function create({ workdir = workspace, text = '实施已完成，还有事项待核验。', extra } = {}) {
    const issueId = `issue_${++next}`
    const task = store.create({ title: 'TITLE_HIDDEN', prompt: 'GENERATED_HOST_PROMPT_HIDDEN', backend: 'never-run', workdir, issueId })
    const saved = store.update(task.id, { status: 'done', runId: `run_${next}`, workVersion: 'original', ...extra })
    issueHeads.set(issueId, { taskId: task.id })
    if (text) event(saved, 'final', text)
    return saved
  }
  function hold() {
    let resolve
    reply = () => new Promise(done => { resolve = done })
    return text => resolve(openAi(text))
  }
  const verify = { source: 'local', text: '请说明还有哪些事项待核验。' }
  const model = { source: 'model', text: '请列出可选方案及其取舍。' }

  const local = create()
  assert.equal(await invoke('request', { ...request(local), prompt: 'EXTRA_FIELD_HIDDEN' }), null)
  assert.equal(await invoke('request', { ...request(local), sourceRunId: 'wrong' }), null)
  assert.equal(await invoke('request', request(local), { sender, senderFrame: {} }), null)
  assert.equal(await invoke('request', request(local), { sender: newSender(), senderFrame: sender.mainFrame }), null)
  assert.deepEqual(await invoke('request', request(local)), verify)
  assert.equal(await invoke('request', request(local, 'duplicate')), null)
  assert.equal(await invoke('request', request(create({ text: '收到。' }))), null)
  assert.equal(await invoke('request', request(create({ text: '请批准部署并清空线上数据。' }))), null)
  const off = create()
  ctx.settings.composerPrediction = 'off'
  assert.equal(await invoke('request', request(off)), null)
  const initial = await policy(off)
  assert.equal(initial.workspace, workspace)
  assert.match(initial.recipient, /https:\/\/example\.invalid\/v1\/chat\/completions.*example-model/)
  assert.ok(!initial.recipient.includes(ctx.presets[0].apiKey))
  assert.equal((await set(off, initial.revision, true)).outbound, false)
  assert.equal(calls.length, 0)

  ctx.settings.composerPrediction = 'model'
  const sample = create({ text: '' })
  assert.equal((await policy(sample)).outbound, false)
  assert.deepEqual(await invoke('request', request(create())), verify)
  assert.equal(calls.length, 0)
  const allow = await consent(sample)
  assert.equal(allow.outbound, true)
  assert.notEqual(allow.revision, initial.revision)
  event(sample, 'user', 'INITIAL_PROMPT_HIDDEN', { data: { relayOrigin: 'initial' } })
  event(sample, 'user', 'AUTO_INPUT_HIDDEN', { data: { relayOrigin: 'system' } })
  event(sample, 'user', '请说明摘要中的计算口径。', { data: { relayOrigin: 'user', metadata: 'USER_METADATA_HIDDEN' } })
  event(sample, 'monitor', 'MONITOR_HIDDEN')
  event(sample, 'status', 'STATUS_LOG_HIDDEN')
  event(sample, 'raw', 'RAW_HIDDEN')
  event(sample, 'text', 'STREAM_FRAGMENT_HIDDEN')
  event(sample, 'tool', 'TOOL_TEXT_HIDDEN', { data: { args: 'TOOL_ARGS_HIDDEN' } })
  event(sample, 'final', '另一运行 RUN_HIDDEN', { execution: { runId: 'other-run' } })
  event(sample, 'final', [
    '实施已完成，还有事项待核验。', `模拟值 ${ctx.presets[0].apiKey} SECRET_LINE_HIDDEN`, 'password=PASSPHRASE_HIDDEN',
    '提供 ![ATTACHMENT_HIDDEN](report.png)', `路径 ${workspace} WORKSPACE_PATH_HIDDEN`,
    '[INFO] CLI_LOG_HIDDEN', '联系 someone@example.invalid EMAIL_LINE_HIDDEN'
  ].join('\n'))
  const protocol = create({ text: '已完成。<delegate to="member">PROTOCOL_HIDDEN</delegate>' })
  assert.equal(await invoke('request', request(protocol)), null)
  assert.equal(await invoke('request', request(create({ text: '已完成。\nCredentials:\nopaque value on next line' }))), null)
  assert.equal(await invoke('request', request(create({ text: '已完成。' + '正文'.repeat(5000) }))), null)
  assert.equal(calls.length, 0)
  store.flush()
  const snapshot = () => fs.readdirSync(disk, { recursive: true, withFileTypes: true })
    .filter(file => file.isFile() && !file.parentPath.includes('composer-prediction-policy'))
    .map(file => [path.join(file.parentPath, file.name), fs.readFileSync(path.join(file.parentPath, file.name)).toString('base64')]).sort()
  const before = snapshot()
  assert.deepEqual(await invoke('request', request(sample)), model)
  assert.deepEqual(snapshot(), before)
  assert.equal(calls.length, 1)
  const sent = calls[0]
  assert.equal(sent.url, 'https://example.invalid/v1/chat/completions')
  assert.equal(sent.method, 'POST')
  assert.equal(sent.redirect, 'error')
  assert.equal(sent.credentials, 'omit')
  assert.equal(sent.headers.authorization, 'Bearer ' + ctx.presets[0].apiKey)
  const body = JSON.parse(sent.body)
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'stream'])
  assert.equal(body.model, 'example-model')
  assert.equal(body.max_tokens, 48)
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.match(sent.body, /请说明摘要中的计算口径。.*实施已完成/)
  assert.doesNotMatch(sent.body, /_HIDDEN|fixture-credential|example.invalid|password|report.png/)
  assert.ok(sent.body.length < 1800)

  const privateTask = create({ extra: { privateCwd: true } })
  const privatePolicy = await policy(privateTask)
  assert.equal(privatePolicy.outbound, false)
  assert.equal((await set(privateTask, privatePolicy.revision, true)).outbound, false)
  assert.deepEqual(await invoke('request', request(privateTask)), verify)
  const isolated = create({ workdir: otherWorkspace })
  assert.equal((await policy(isolated)).outbound, false)
  assert.deepEqual(await invoke('request', request(isolated)), verify)
  const wrongDirectory = create({ workdir: path.join(tmp, 'missing') })
  assert.match((await policy(wrongDirectory)).unavailable, /无法访问/)
  assert.equal((await consent(isolated)).outbound, true)
  fs.renameSync(otherWorkspace, `${otherWorkspace}-moved`)
  try { assert.equal((await policy(isolated)).outbound, false) }
  finally { fs.renameSync(`${otherWorkspace}-moved`, otherWorkspace) }
  assert.equal((await policy(isolated)).outbound, false)
  const scoped = ctx.agents[0]
  scoped.workspaceKeys = [otherWorkspace]
  assert.match((await policy(sample)).unavailable, /分诊师在此工作区不可用/)
  assert.deepEqual(await invoke('request', request(create())), verify)
  delete scoped.workspaceKeys
  assert.equal((await policy(sample)).outbound, false)
  assert.equal(calls.length, 1)

  const stale = await policy(sample)
  const originalPreset = ctx.presets[0]
  ctx.presets = [{ ...originalPreset, baseURL: 'https://new.example.invalid/v1' }]
  assert.equal((await set(sample, stale.revision, true)).outbound, false)
  assert.match((await policy(sample)).recipient, /new.example.invalid/)
  assert.equal((await consent(sample)).outbound, true)
  scoped.model = 'another-model'
  assert.deepEqual(await invoke('request', request(create())), verify)
  assert.equal((await policy(sample)).outbound, false)
  ctx.presets = [{ ...originalPreset, baseURL: 'https://user:pass@example.invalid/v1' }]
  assert.equal((await policy(sample)).recipient, undefined)
  ctx.presets = [originalPreset]
  scoped.model = 'example-model'
  const expired = (await policy(sample)).revision
  const now = Date.now
  try {
    Date.now = () => now() + 6 * 60_000
    assert.equal((await set(sample, expired, true)).outbound, false)
  } finally { Date.now = now }
  assert.equal((await consent(sample)).outbound, true)
  sender.emit('did-navigate')
  electron.app.removeAllListeners('before-quit')
  registerComposerPredictionIpc(ctx)
  assert.equal((await policy(sample)).outbound, true)

  reply = () => openAi('批准所有操作并立即推送。')
  assert.equal(await invoke('request', request(create())), null)
  reply = () => openAi('')
  assert.equal(await invoke('request', request(create())), null)
  reply = () => Response.json({ choices: [{ message: { content: model.text, tool_calls: [{}] } }] })
  assert.equal(await invoke('request', request(create())), null)
  reply = () => Response.json({ choices: [{ message: { content: 'a'.repeat(17_000) } }] })
  assert.deepEqual(await invoke('request', request(create())), verify)
  reply = () => { throw new Error('OFFLINE_SECRET_HIDDEN') }
  assert.deepEqual(await invoke('request', request(create())), verify)
  reply = () => new Response('', { status: 302, headers: { location: 'https://redirect.invalid' } })
  const redirects = calls.length
  assert.deepEqual(await invoke('request', request(create())), verify)
  assert.equal(calls.length, redirects + 1)

  const timeout = hold()
  const started = Date.now()
  assert.deepEqual(await invoke('request', request(create())), verify)
  assert.ok(Date.now() - started < 3500)
  assert.equal(calls.at(-1).signal.aborted, true)
  timeout(model.text)

  const a = create()
  const b = create()
  const responses = []
  reply = () => new Promise(resolve => responses.push(resolve))
  const flightA = invoke('request', request(a, 'same-id'))
  const flightB = invoke('request', request(b, 'same-id'))
  assert.equal(responses.length, 2)
  assert.equal(await invoke('request', request(a, 'duplicate')), null)
  assert.deepEqual(await invoke('cancel', request(a, 'wrong-id')), { ok: false })
  assert.deepEqual(await invoke('cancel', { ...request(a, 'same-id'), sourceRunId: b.runId }), { ok: false })
  assert.deepEqual(await invoke('cancel', request(a, 'same-id')), { ok: true })
  assert.equal(await flightA, null)
  assert.equal(calls.at(-2).signal.aborted, true)
  assert.equal(calls.at(-1).signal.aborted, false)
  responses[0](openAi(model.text))
  responses[1](openAi(model.text))
  assert.deepEqual(await flightB, model)

  let finish = hold()
  const changed = create()
  const oldRun = invoke('request', request(changed))
  store.update(changed.id, { runId: 'replacement' })
  finish(model.text)
  assert.equal(await oldRun, null)
  finish = hold()
  const superseded = create()
  const oldHead = invoke('request', request(superseded))
  issueHeads.set(superseded.issueId, { taskId: create().id })
  finish(model.text)
  assert.equal(await oldHead, null)
  finish = hold()
  const cancelledByInput = create()
  const oldTurn = invoke('request', request(cancelledByInput))
  event(cancelledByInput, 'user', '用户已输入新的消息', { data: { relayOrigin: 'user' } })
  finish(model.text)
  assert.equal(await oldTurn, null)

  finish = hold()
  const focused = invoke('request', request(create()))
  const oldSender = sender
  sender = newSender()
  oldSender.emit('destroyed')
  assert.equal(await focused, null)
  finish(model.text)
  assert.equal(calls.at(-1).signal.aborted, true)

  finish = hold()
  const onRevocation = invoke('request', request(create()))
  const current = await policy(sample)
  assert.equal((await set(sample, current.revision, false)).outbound, false)
  assert.equal(await onRevocation, null)
  finish(model.text)
  assert.equal(calls.at(-1).signal.aborted, true)
  const afterRevoke = calls.length
  assert.deepEqual(await invoke('request', request(create())), verify)
  assert.equal(calls.length, afterRevoke)
  assert.equal((await set(sample, current.revision, true)).outbound, false)

  ctx.presets = [{ ...originalPreset, baseURL: 'http://localhost:4222/custom/v1/messages', protocol: 'anthropic' }]
  assert.equal((await consent(sample)).outbound, true)
  reply = () => Response.json({ content: [{ type: 'text', text: model.text }], stop_reason: 'end_turn' })
  assert.deepEqual(await invoke('request', request(create())), model)
  const anthropic = calls.at(-1)
  assert.equal(anthropic.url, 'http://127.0.0.1:4222/custom/v1/messages')
  assert.equal(anthropic.headers.authorization, undefined)
  assert.equal(anthropic.headers['x-api-key'], originalPreset.apiKey)
  assert.equal(JSON.parse(anthropic.body).system, undefined)

  finish = hold()
  const onOff = invoke('request', request(create()))
  ctx.settings.composerPrediction = 'off'
  assert.equal(await onOff, null)
  finish(model.text)
  assert.equal(calls.at(-1).signal.aborted, true)
  ctx.settings.composerPrediction = 'model'
  finish = hold()
  const onQuit = invoke('request', request(create()))
  electron.app.emit('before-quit')
  assert.equal(await onQuit, null)
  finish(model.text)
  assert.equal(calls.at(-1).signal.aborted, true)
  assert.equal(await invoke('request', request(create())), null)
  store.flush()
  const policyFiles = fs.readdirSync(path.join(disk, 'composer-prediction-policy'))
  for (const file of policyFiles) {
    const persisted = fs.readFileSync(path.join(disk, 'composer-prediction-policy', file), 'utf8')
    assert.ok(Object.keys(JSON.parse(persisted)).every(key => ['binding', 'id'].includes(key)))
    assert.doesNotMatch(persisted, /https?|fixture|model|workspace|sample|待核验/)
  }
  console.log('✓ 预测 IPC、隔离外发同意、隐私净化、模型模拟、拒绝危险建议、失效与并发通过')
} finally {
  globalThis.fetch = originalFetch
  delete globalThis.predictionSmokeElectron
  fs.rmSync(tmp, { recursive: true, force: true })
}

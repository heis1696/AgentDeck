import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-restore-'))
const dir = path.join(tmp, 'data')
const cwd = path.join(tmp, 'workspace')
const sender = { mainFrame: {} }
const handlers = new Map()
globalThis.testCheckpointDesktop = {
  ipcMain: { handle(name, fn) { handlers.set(name, fn) } },
  app: { getPath: () => dir }
}
let store
try {
  fs.mkdirSync(cwd)
  const outfile = path.join(tmp, 'checkpoint.cjs')
  await build({ stdin: { resolveDir: process.cwd(), contents: ['ipc/checkpoints', 'store', 'execution/turn-events',
    'ipc-validation', 'runner/first-run/prompt', 'composer-prediction/content', 'relay-actions']
    .map(name => 'export * from "./src/main/' + name + '"').join('\n') }, platform: 'node', bundle: true, outfile,
    plugins: [{ name: 'desktop', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = globalThis.testCheckpointDesktop' }))
    } }] })
  const api = createRequire(import.meta.url)(outfile)
  store = new api.TaskStore(dir)
  const published = []
  const ctx = { store, getWindow: () => ({ webContents: sender }), publishIssueUpdate: t => published.push(t.id),
    runner: { pushTask() {} } }
  api.registerCheckpointIpc(ctx)
  const invoke = async (method, args, frame = sender.mainFrame) => handlers.get('checkpoints:' + method)({ sender, senderFrame: frame }, args)
  for (const mode of ['off', 'local', 'model']) assert.equal(api.parseSettingsPatch({ composerPrediction: mode }).composerPrediction, mode)
  for (const invalid of [true, ['model'], null, 1, 'other']) assert.throws(() => api.parseSettingsPatch({ composerPrediction: invalid }))
  const original = store.create({ title: '界面', prompt: '调整标题', workdir: cwd, backend: 'opencode', issueId: 'iss_current',
    continuousRelay: true, requestSpanId: 'req-a', workVersion: '2' })
  const taskId = original.id
  const runId = 'run-a'
  const row = { taskId }
  const task = store.update(taskId, { runId, status: 'running' })
  const claim = { taskId, runId, owner: { pid: process.pid, instance: 'mock', token: 'fixture' } }
  const noop = () => {}
  const log = (kind, text, data) => store.appendEvent(taskId, { kind, text, ts: Date.now(), execution: { runId }, data })
  log('user', original.prompt, { relayOrigin: 'initial' })
  let finish
  const finished = new Promise(resolve => { finish = resolve })
  const session = api.createTurnEvents({
    taskOf: () => task, claimOf: () => claim, isCurrentRun: () => true,
    lifecycle: () => ({ accepts: () => true, setStatus: noop, resolveResume: finish }),
    register: noop, revoke: b => b.dispose(), forget: noop, isCancelling: () => false, isShuttingDown: () => false,
    stagePendingEvents: () => true, clearPendingEvents: noop, updateIf: noop, observeToolCall: noop, pushEvent: noop,
    pushTask: noop, sniffDelegates: noop, touchWatchdog: noop, appendEvents: (id, events) => store.appendEvents(id, events)
  })({ taskId, claim, router: { closeTurn: noop, abandonTurn: finish }, token: { generation: 1 }, stamp: { id: 'turn-a', seq: 1 } })
  const second = path.join(cwd, 'second.txt')
  const file = path.join(cwd, 'title.txt')
  const userFile = path.join(cwd, 'user.txt')
  fs.writeFileSync(userFile, 'keep')
  fs.writeFileSync(file, 'before')
  const tool = data => session.onEvent({ kind: 'tool', text: 'edit', ts: Date.now(), data: { ...data, toolId: 'change-title' } })
  tool({ phase: 'started', args: { filePath: 'title.txt', oldString: 'before', newString: 'after' } })
  fs.writeFileSync(file, 'after')
  tool({ phase: 'result', ok: true, edit: { file: 'title.txt' } })
  fs.writeFileSync(second, 'old')
  const other = data => session.onEvent({ kind: 'tool', text: 'edit', ts: Date.now(), data: { ...data, toolId: 'second' } })
  other({ phase: 'started', args: { filePath: 'second.txt', oldString: 'old', newString: 'new' } })
  fs.writeFileSync(second, 'new')
  other({ phase: 'result', ok: true, edit: { file: 'second.txt' } })
  session.onEvent({ kind: 'final', ts: Date.now(), text: '标题调整已完成，仍需验证布局。' })
  session.onTurnEnd({ ok: true, response: '标题调整已完成，仍需验证布局。' })
  await finished
  const done = store.update(taskId, { status: 'done', endedAt: Date.now(), relayGuard: { decision: 'correct', fingerprint: 'sample', reason: '需验证' } })
  assert.ok(api.predictionContent(done, store.readEvents(taskId), []).local)
  const ref = { taskId, checkpointId: (await invoke('list', row)).points.find(p => p.kind === 'turn').id }
  const preview = () => invoke('preview', ref)
  const apply = (view, mode, extra = {}) => invoke('apply', { ...ref, revision: view.revision, mode, ...extra })
  await assert.rejects(invoke('list', row, {}))
  await assert.rejects(invoke('preview', { ...ref, path: file }))
  const first = await preview()
  assert.equal(first.files[0]?.restorable, true, JSON.stringify(first))
  const fileIds = [first.files.find(f => f.path === 'title.txt').id]
  await assert.rejects(apply(first, 'code', { fileIds: ['../user.txt'] }))
  store.update(taskId, { pendingFollowUps: [{ id: 'wait', content: '保留待发', createdAt: Date.now() }] })
  assert.equal((await apply(first, 'code', { fileIds })).ok, false)
  assert.ok((await preview()).sessionBlocked)
  assert.ok(store.get(taskId).pendingFollowUps.length)
  store.update(taskId, { pendingFollowUps: undefined })
  const staleAfterApply = await preview()
  const chosen = await preview()
  const restored = await apply(chosen, 'code', { fileIds: [chosen.files.find(f => f.path === 'second.txt').id] })
  assert.ok(restored.ok, restored.error)
  assert.deepEqual(restored.restored, ['second.txt'])
  assert.equal(fs.readFileSync(second, 'utf8'), 'old')
  assert.equal(fs.readFileSync(file, 'utf8'), 'after')
  assert.ok(!store.get(taskId).gitOperation)
  assert.equal(store.get(taskId).workVersion, '3')
  assert.equal((await apply(staleAfterApply, 'fork')).ok, false)
  const replacement = await preview()
  fs.writeFileSync(file, 'human')
  assert.equal((await apply(replacement, 'code', { fileIds })).ok, false)
  assert.equal(fs.readFileSync(file, 'utf8'), 'human')
  assert.equal((await preview()).files.find(f => f.path === 'title.txt').restorable, false)
  const action = { id: 'relay:v1:' + '1'.repeat(64), taskId, runId, kind: 'message', scope: 'demo', target: 'demo',
    at: Date.now(), state: 'unknown' }
  store.update(taskId, { relayActions: [action] })
  assert.ok((await preview()).forkBlocked)
  store.update(taskId, { relayActions: [{ ...action, state: 'confirmed', receipt: 'receipt' }] })
  log('user', '只允许改标题', { relayOrigin: 'user' })
  log('user', 'host-only', { relayOrigin: 'system' })
  log('final', 'late-output')
  const originalEvents = JSON.parse(JSON.stringify(store.readEvents(taskId)))
  const eventFile = path.join(dir, 'tasks', taskId, 'events.jsonl')
  const beforeEvents = fs.readFileSync(eventFile)
  const view = await preview()
  assert.equal(view.actions[0].receipt, 'receipt')
  assert.doesNotMatch(view.conversation, /late-output|host-only|只允许/)
  const fork = await apply(view, 'fork')
  assert.ok(fork.ok, fork.error)
  const branch = store.get(fork.taskId)
  assert.ok(branch.parked && !branch.continuesFrom && !branch.sessionId && !branch.relayProgress)
  assert.notEqual(branch.issueId, original.issueId)
  assert.equal(branch.familyId, branch.issueId)
  assert.doesNotMatch(branch.prompt, /late-output|host-only|只允许/)
  assert.equal((await apply(view, 'fork')).ok, false)
  const restore = await apply(await preview(), 'session')
  assert.ok(restore.ok, restore.error)
  const successor = store.get(restore.taskId)
  assert.equal(successor.issueId, original.issueId)
  assert.equal(successor.continuesFrom, taskId)
  assert.equal(successor.relayProgress.stage, 1)
  assert.equal(successor.relayProgress.sessionIndex, 2)
  assert.equal(successor.relayProgress.requirementVersion, 2)
  assert.equal(successor.relayGuard.fingerprint, 'sample')
  assert.ok(successor.parked && !successor.sessionId && !successor.runId)
  assert.match(successor.prompt, /只允许改标题/)
  assert.doesNotMatch(successor.prompt, /late-output|host-only/)
  assert.deepEqual(published, [branch.id, successor.id])
  for (const task of [successor, branch]) {
    const prompt = api.prepareFirstPrompt({ store: { get: id => store.get(id),
      readEvents: () => assert.fail('checkpoint must not hydrate the current transcript'),
      relayArchive: () => assert.fail('checkpoint must not inject later reports') } }, {
      task, taskId: task.id, backend: { supportsFork: true }, hostCtx: { sysMode: 'native', team: [] },
      familyMeta: { previousStages: [] }
    })
    assert.equal(prompt.wantNativeFork, false)
    assert.doesNotMatch(prompt.prompt, /late-output|host-only/)
  }
  await assert.rejects(preview())
  store.flush()
  store = new api.TaskStore(dir)
  assert.deepEqual(store.readEvents(taskId), originalEvents)
  assert.deepEqual(fs.readFileSync(eventFile), beforeEvents)
  assert.equal(store.get(branch.id).checkpointOrigin.checkpointId, ref.checkpointId)
  assert.equal(store.get(successor.id).parked, true)
  for (const id of [taskId, branch.id, successor.id]) assert.equal(api.actionsInLineage(store.list(), id).actions[0].receipt, 'receipt')
  assert.equal(fs.readFileSync(file, 'utf8'), 'human')
  assert.equal(fs.readFileSync(userFile, 'utf8'), 'keep')
  console.log('Checkpoint IPC, real turn observations, isolated fork, parked session and restart passed')
} finally {
  store?.flush()
  delete globalThis.testCheckpointDesktop
  fs.rmSync(tmp, { recursive: true, force: true })
}

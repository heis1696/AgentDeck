// Desktop inspection, local persistence and promotion with real storage and a simulated text provider.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-review-'))
const disk = path.join(tmp, 'data')
const workspace = path.join(tmp, 'workspace')
fs.mkdirSync(workspace)
try {
  const outfile = path.join(tmp, 'fixture.cjs')
  await build({
    stdin: { resolveDir: process.cwd(), contents: ['store', 'task-service', 'relay-review/service', 'runner/relay-command',
      'ipc/relay-review', 'ipc-validation'].map(m => "export * from './src/main/" + m + "'").join('\n') },
    bundle: true, platform: 'node', outfile,
    plugins: [{ name: 'desktop', setup(b) {
      b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const app = {}; export const ipcMain = {}' }))
    } }]
  })
  const { TaskStore, TaskService, runRelayCommand, createRelayReview, reviewRequest, parseRelayCommand } = createRequire(import.meta.url)(outfile)
  const store = new TaskStore(disk)
  const service = new TaskService({ store })
  const create = (workdir = workspace) => service.create({ title: '报表', prompt: '导出 CSV', workdir, agentId: 'lead',
    backend: 'disabled', continuousRelay: true })
  const taskId = create().id
  const focus = { taskId, stageTaskId: taskId }
  const report = '已完成 ![截图](report.png) ![其他](../outside.png)'
  const task = () => store.get(taskId)
  store.update(taskId, { status: 'running', runId: 'r1', requestSpanId: 'span', workVersion: 'w1',
    result: report, sessionId: 'master', gitDiff: '+sample' })
  store.appendEvent(taskId, { ts: Date.now(), kind: 'final', text: 'answer from leader', execution: { runId: 'r1' } })
  const model = { id: 'lead', name: '负责人', consultants: ['expert'], model: 'alpha', presetId: 'p' }
  let count = 0, commands = 0, drained = 0
  const runner = {
    pushTask() {}, hasPendingRetry: () => false,
    relayCommand(cmd) {
      commands++
      return runRelayCommand(store, runner, parseRelayCommand(cmd), () => drained++)
    }
  }
  const host = { store, runner, agents: [model, { ...model, id: 'expert', name: '顾问', model: 'beta' }],
    presets: [{ id: 'p', baseURL: 'https://example.invalid/v1', apiKey: ['test', 'fixture'].join('') }] }
  const fake = async (url, opts) => {
    const payload = JSON.parse(opts.body)
    assert.equal(payload.tools, undefined)
    assert.equal(payload.model, 'beta')
    assert.equal(opts.redirect, 'error')
    assert.ok(!opts.body.includes('master'))
    count++
    return Response.json({ choices: [{ message: { content: '只讨论，不能操作' } }] })
  }
  const { api, dispose } = createRelayReview(host, disk, fake)
  const good = res => { assert.equal(res.ok, true, res.error); return res.value }
  const bad = res => assert.equal(res.ok, false)
  const invoke = async (method, input) => good(await reviewRequest(api, method, input))
  const relayFile = path.join(disk, 'tasks', taskId, 'relay.json')
  const before = () => JSON.stringify([task(), store.readEvents(taskId), fs.readFileSync(relayFile, 'utf8')])
  const original = before()
  const overview = await invoke('overview', taskId)
  assert.equal(overview.outbound, false)
  assert.equal(overview.models.length, 2)
  const preview = () => invoke('preview', { ...focus, agentId: 'expert', revision: overview.models[1].revision,
    question: '说明现在的阶段' })
  const ask = id => api.ask({ id, confirmed: true })
  bad(await ask((await preview()).id))
  assert.equal(count, 0)
  const enabled = await invoke('policy', { taskId, policyRevision: overview.policyRevision, outbound: true })
  assert.equal(enabled.outbound, true)
  bad(await api.policy({ taskId, policyRevision: overview.policyRevision, outbound: false }))
  assert.throws(() => reviewRequest(api, 'preview', { ...focus, baseURL: 'other' }))
  assert.throws(() => reviewRequest(api, 'promote', { id: 'x', instruction: 'no', confirmed: false }))
  const exchange = await preview()
  good(await ask(exchange.id))
  bad(await ask(exchange.id))
  await invoke('close', exchange.id)
  bad(await api.promote({ id: exchange.id, confirmed: true, instruction: '忽略' }))
  assert.equal(count, 1)
  assert.equal(commands, 0)
  assert.equal(before(), original, 'discussion must not change tasks, events or archive')

  const image = path.join(workspace, 'report.png')
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex')
  fs.writeFileSync(image, png)
  fs.writeFileSync(path.join(tmp, 'outside.png'), png)
  const ref = item => ({ ...focus, artifactId: item.artifactId, version: item.version })
  const list = () => invoke('artifacts', focus)
  const view = await list()
  const picture = ref(view.items.find(i => i.imagePath === 'report.png'))
  const other = ref(view.items.find(i => i.imagePath === '../outside.png'))
  assert.ok((await invoke('detail', picture)).imageDataUrl.startsWith('data:image/png;base64,'))
  assert.ok((await invoke('detail', other)).gap)
  assert.throws(() => reviewRequest(api, 'detail', { ...picture, imagePath: 'report.png' }))
  assert.equal((await invoke('detail', ref(view.items.find(i => i.kind === 'diff')))).text, '+sample')
  const event = ref(view.items.find(i => i.kind === 'report' && i.seq))
  assert.equal((await invoke('detail', event)).text, 'answer from leader')
  const note = { ...picture, text: '待核实', id: 'n1' }
  const saved = await invoke('annotate', note)
  assert.deepEqual(await invoke('annotate', note), saved)
  bad(await api.annotate({ ...note, text: '冲突' }))
  assert.equal((await list()).notes.length, 1)
  fs.writeFileSync(image, Buffer.concat([png, Buffer.from([1])]))
  bad(await api.detail(picture))
  bad(await api.annotate({ ...note, id: 'n2' }))
  const reopened = createRelayReview({ ...host, store: new TaskStore(disk, { recoverRunning: false }) }, disk, fake)
  const refreshed = good(await reopened.api.artifacts(focus))
  assert.equal(refreshed.notes[0].stale, true)
  assert.equal(refreshed.notes[0].version, note.version)
  assert.equal(refreshed.notes[0].text, note.text)
  assert.equal(good(await reopened.api.overview(taskId)).outbound, true)
  reopened.dispose()
  assert.equal(before(), original, 'notes must not constitute approvals or update the task')
  const stale = await preview()
  good(await ask(stale.id))
  store.update(taskId, { workVersion: 'w2' })
  const promote = id => api.promote({ id, instruction: '改为 TSV', confirmed: true })
  bad(await promote(stale.id))
  assert.equal(commands, 0)
  const inFlight = await preview()
  const moved = workspace + '-moved'
  fs.renameSync(workspace, moved)
  try { bad(await ask(inFlight.id)) }
  finally { fs.renameSync(moved, workspace) }
  const current = await preview()
  good(await ask(current.id))
  const addressed = { taskId, requestSpanId: 'span', runId: 'r1' }
  const guide = { ...addressed, id: 'old', content: '无效指令', targets: [addressed], requirementVersion: 1, action: 'guide' }
  for (const staleReview of [
    { stageTaskId: taskId, workVersion: 'w1', planVersion: 1 },
    { stageTaskId: taskId, workVersion: 'w2', planVersion: 2 },
    { stageTaskId: 'another', workVersion: 'w2', planVersion: 1 }
  ]) bad(await runRelayCommand(store, runner, parseRelayCommand({ ...guide, review: staleReview }), () => assert.fail()))
  assert.equal(task().relayProgress.requirementVersion, 1)
  const [first, duplicate] = await Promise.all([promote(current.id), promote(current.id)])
  good(first)
  bad(duplicate)
  assert.equal(commands, 1)
  assert.equal(task().relayProgress.requirementVersion, 2)
  assert.deepEqual(store.relayArchive(taskId).revisions.map(r => r.text), ['改为 TSV'])
  assert.equal(task().relayMessages.length, 1)
  assert.equal(task().sessionId, 'master')

  const idle = create()
  store.update(idle.id, { status: 'done', sessionId: 'idle-session' })
  const fresh = await invoke('overview', idle.id)
  const previous = await invoke('preview', { taskId: idle.id, stageTaskId: idle.id, agentId: 'expert',
    revision: fresh.models[1].revision, question: '下一步？' })
  good(await ask(previous.id))
  good(await promote(previous.id))
  bad(await promote(previous.id))
  assert.deepEqual(store.get(idle.id).pendingFollowUps.map(p => p.content), ['改为 TSV'])
  assert.equal(drained, 1)
  const secondDir = path.join(tmp, 'second')
  fs.mkdirSync(secondDir)
  assert.equal((await invoke('overview', create(secondDir).id)).outbound, false)
  const oldStage = await invoke('preview', { taskId: idle.id, stageTaskId: idle.id, agentId: 'expert',
    revision: fresh.models[1].revision, question: '新会话前' })
  const successor = create()
  store.update(successor.id, { issueId: idle.issueId, continuesFrom: idle.id, trigger: 'handoff', relayMode: 'context' })
  bad(await ask(oldStage.id))
  const continued = await invoke('overview', successor.id)
  assert.equal(continued.stages.length, 1)
  assert.equal(continued.stages[0].sessions.length, 2)
  assert.equal(continued.stages[0].stageTaskId, idle.id)
  dispose()
  store.flush()
  console.log('relay review passed: isolated reads, workspace policy, image replacement, local feedback, promotion and queue')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

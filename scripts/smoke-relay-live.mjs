// End-to-end local store and host seams. Never launches a provider or a remote operation.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-controls-'))
try {
  const bundle = path.join(tmp, 'live.cjs')
  await build({
    stdin: { contents: ['store', 'task-service', 'relay-gate', 'relay-admission', 'transfer', 'runner/relay-command',
      'runner/mail-boundary', 'runner', 'runner/permission-work-version', 'failure', 'relay-mail', 'ipc-validation', 'retry-policy', 'persistence']
      .map(m => "export * from './src/main/" + m + "'").join('\n'), resolveDir: process.cwd(), loader: 'ts' },
    external: ['electron'], bundle: true, outfile: bundle, platform: 'node', format: 'cjs'
  })
  const { TaskStore, TaskService, TaskRunner, recordRelayPermission, classifyFailure, resolveTransferTask, relayHold, runRelayCommand, deliverBoundaryMail,
    readRelayMail, reportRelayProgress, relayTarget, parseRelayCommand, parseSendFollowUpNow, checkRelayAdvance,
    createExecutionOwner, decideRetry } = createRequire(import.meta.url)(bundle)
  const store = new TaskStore(tmp)
  const service = new TaskService({ store })
  const create = (prompt, fields = {}) => service.create({ title: prompt, prompt, workdir: '', backend: 'disabled', continuousRelay: true, ...fields })
  const start = (task, runId) => store.update(task.id, { status: 'running', runId, requestSpanId: 's-' + runId })
  const root = start(create('完成报表', { sessionId: 'mock' }), 'leader')
  store.update(root.id, { sessionId: 'mock' })
  const child = start(create('导出', { parentTaskId: root.id, delegateSourceRunId: root.runId, continuousRelay: false }), 'worker')
  store.update(child.id, { delegateOwnerRunId: root.runId })
  const stopped = [], resumed = []
  const runner = {
    pumpScheduler() {}, pushTask() {}, hasPendingRetry: () => false,
    async cancel(id, { transferExpected }) {
      assert.ok(relayHold(store.list(), id), 'freeze precedes first cancellation')
      assert.ok(store.matches(id, transferExpected))
      stopped.push(id)
      store.update(id, { status: 'cancelled' })
      return { ok: true }
    },
    async followUp(id, text) { resumed.push(text); return { ok: true } }
  }
  let counter = 0
  const command = (task, action, extra = {}) => parseRelayCommand({ ...relayTarget(store.get(task.id)), id: 'msg-' + (++counter),
    requirementVersion: store.get(task.id).relayProgress?.requirementVersion ?? 1, action, ...extra })
  const run = cmd => runRelayCommand(store, runner, cmd, () => {})
  const parent = () => store.get(root.id)
  const receipts = () => parent().relayMessages.at(-1).receipts
  const guide = command(root, 'guide', { content: '撤销 PDF 导出', targets: [relayTarget(root), relayTarget(child)] })
  assert.throws(() => parseRelayCommand({ ...guide, origin: 'system' }))
  assert.throws(() => parseRelayCommand({ ...guide, targets: [guide.targets[0], guide.targets[0]] }))
  const expected = { ...relayTarget(root), requirementVersion: 1 }
  assert.deepEqual(parseSendFollowUpNow({ content: 'x', expected }).expected, expected)
  assert.throws(() => parseSendFollowUpNow({ content: 'x', expected: { ...expected, runId: 5 } }))
  assert.equal((await run({ ...guide, requestSpanId: 'old' })).ok, false)
  assert.equal((await run(guide)).ok, true)
  assert.equal((await run(guide)).ok, true)
  assert.equal((await run({ ...guide, content: 'replay mismatch' })).ok, false)
  assert.equal(parent().relayMessages.length, 1)
  assert.equal(parent().relayProgress.requirementVersion, 2)
  assert.equal(store.relayArchive(root.id).revisions.length, 1)
  assert.ok(relayHold(store.list(), root.id))
  const claim = t => ({ taskId: t.id, runId: t.runId })
  const ack = (t, id) => readRelayMail(store, claim(t), [id])
  assert.equal(readRelayMail(store, claim(root)).messages.length, 1)
  assert.equal(receipts()[0].state, 'queued')
  assert.equal(ack(root, guide.id).ok, true)
  assert.equal(receipts()[0].state, 'delivered')
  assert.ok(relayHold(store.list(), child.id))
  assert.equal(readRelayMail(store, { taskId: child.id, runId: 'stale' }, [guide.id]).ok, false)
  let sends = 0
  await deliverBoundaryMail(store, claim(child), async produce => {
    assert.match(produce(), /撤销 PDF/)
    sends++
    return { ok: true, response: '已更新' }
  }, () => {})
  assert.equal(sends, 1)
  assert.equal(receipts()[1].state, 'delivered')
  assert.equal(relayHold(store.list(), root.id), undefined)
  const report = { id: 'block', action: 'blocker', content: '缺少数据', requirementVersion: 2 }
  assert.equal(reportRelayProgress(store, claim(child), report).ok, true)
  await deliverBoundaryMail(store, claim(root), async produce => {
    assert.match(produce(), /队员上报/)
    return { ok: true, response: '已知悉' }
  }, () => {})
  assert.equal(receipts()[0].state, 'delivered')
  assert.equal(parent().relayProgress.requirementVersion, 2)
  const question = { id: 'qa', status: 'pending', title: '确认范围', createdAt: Date.now(), options: [{ id: '1', label: 'A' }] }
  const queue = [{ id: 'queued', content: '保留原队列', relay: true, createdAt: Date.now() }]
  store.update(root.id, { pendingQuestion: question, pendingFollowUps: queue })
  const pause = command(root, 'pause')
  assert.equal((await run(pause)).ok, true)
  assert.equal((await run(pause)).ok, true)
  assert.equal(stopped.length, 2)
  assert.ok(receipts().every(r => r.state === 'stopped'))
  assert.equal(parent().relayProgress.state, 'paused')
  assert.deepEqual(parent().pendingFollowUps, queue)
  assert.equal(parent().pendingQuestion?.status, 'pending')
  assert.equal(store.claimRun(root.id, { status: 'cancelled' }, 'retry', createExecutionOwner(), {}), undefined)
  assert.equal((await run(command(root, 'resume'))).ok, true)
  assert.equal(resumed.length, 0, 'pending question takes priority')
  store.update(root.id, { pendingQuestion: undefined, pendingFollowUps: undefined })
  start(root, 'new-run')
  assert.equal((await run({ ...pause, id: 'late' })).ok, false)
  assert.equal(stopped.length, 2)
  await run(command(root, 'pause'))
  assert.equal((await run(command(root, 'resume'))).ok, true)
  assert.match(resumed[0], /撤销 PDF/)
  start(root, 'last-run')
  await run(command(root, 'emergency'))
  assert.equal(parent().relayControl, 'stop')
  assert.equal((await run(command(root, 'resume'))).ok, false)
  assert.equal(service.resolveHandoffTask({ sourceTaskId: root.id, issueId: root.issueId, brief: 'blocked', start: 'auto' }), null)

  const prior = create('迁移后核实')
  store.update(prior.id, { status: 'failed', runId: 'r', relayActions: [{
    taskId: prior.id, runId: 'r', at: Date.now(), state: 'unknown', id: 'a', kind: 'migration', scope: 'project', target: 'server'
  }] })
  const result = resolveTransferTask(store, { sourceTaskId: prior.id, issueId: prior.issueId, expectedRunId: 'r',
    title: '移交', prompt: '核实断点', handoff: '', workdir: '', backend: 'mock', agentId: 'B',
    transfer: { fromTaskId: prior.id, fromBackend: 'disabled', toAgentId: 'B', toBackend: 'mock', transferredAt: Date.now() } })
  assert.ok(result.ok)
  const successor = result.task
  assert.equal(successor.parked, true)
  assert.ok(relayHold(store.list(), successor.id))
  assert.equal((await run(command(prior, 'verify', { referenceId: 'a', outcome: 'confirmed' }))).ok, false)
  assert.equal((await run(command(successor, 'resume'))).ok, false)
  assert.equal((await run(command(successor, 'verify', { referenceId: 'a', outcome: 'confirmed' }))).ok, true)
  assert.equal((await run(command(successor, 'resume'))).ok, true)
  assert.equal(store.get(prior.id).relayActions[0].state, 'confirmed')
  const spin = start(create('阶段1：实现登录模块'), 'spin')
  const gate = brief => checkRelayAdvance(store, store.get(spin.id), brief, { status: 'running', runId: 'spin' })
  assert.ok(gate('阶段2：实现登录模块'))
  assert.equal(store.get(spin.id).relayGuard.decision, 'correct')
  gate('阶段3：实现登录模块')
  assert.equal(store.get(spin.id).relayGuard.decision, 'pause')
  assert.ok(relayHold(store.list(), spin.id))
  assert.equal(decideRetry({ attempt: 2 }, { retryable: true, code: 'rate_limit' }).retry, false)
  const denied = start(create('反复拒绝时暂停'), 'deny-run')
  const answer = () => recordRelayPermission(store, denied.id, { toolName: 'Write', input: { file: 'report' } }, 'deny', () => {})
  answer()
  assert.equal(relayHold(store.list(), denied.id), undefined)
  answer()
  assert.equal(store.get(denied.id).relayControl, 'pause')
  const quota = classifyFailure({ error: '402 Insufficient Balance' })
  assert.equal(decideRetry({ attempt: 0 }, quota).retry, false)
  assert.equal(decideRetry({ attempt: 0 }, classifyFailure({ error: '429 rate limit' })).retry, true)
  const reopened = new TaskStore(tmp)
  assert.equal(reopened.get(root.id).relayControl, 'stop')
  assert.equal(reopened.get(prior.id).relayActions[0].state, 'confirmed')
  // Exercise the real cancellation/claim/session path with no external CLI.
  const runtime = new TaskStore(path.join(tmp, 'runner'))
  const runtimeService = new TaskService({ store: runtime })
  const sent = []
  let release, starts = 0
  const provider = {
    id: 'fake', label: 'fake', supportsResume: true,
    async start({ prompt, turn, events, resumeSessionId }) {
      starts++
      const finish = (text, stamp) => {
        events.onEvent({ ts: Date.now(), kind: 'final', text }, stamp)
        events.onTurnEnd({ ok: true, response: text }, stamp)
      }
      release = () => finish('原回合完成', turn)
      if (resumeSessionId) {
        sent.push(prompt)
        setTimeout(() => finish('恢复成功', turn), 5)
      }
      return { sessionId: 'session-' + starts, turnScoped: true, async stop() {}, async detach() {}, async close() {},
        async send(content, stamp) {
          sent.push(content)
          setTimeout(() => finish('已处理', stamp), 5)
        } }
    }
  }
  const host = new TaskRunner(runtime, new Map([['fake', provider]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }), () => {})
  const wait = async test => {
    for (let n = 0; n < 600; n++) { if (test()) return; await new Promise(done => setTimeout(done, 25)) }
    assert.fail('timeout: ' + test + ' ' + JSON.stringify(runtime.list().map(t => [t.status, t.error, t.relayProgress])))
  }
  const launch = async continuousRelay => {
    const t = runtimeService.create({ title: '运行中', prompt: '验证断点', workdir: '', backend: 'fake', continuousRelay })
    host.enqueue(t)
    await wait(() => runtime.get(t.id)?.sessionId)
    return runtime.get(t.id)
  }
  try {
    const t = await launch(false)
    const addr = relayTarget(t)
    const message = { ...addr, id: 'live-guide', action: 'guide', requirementVersion: 1, targets: [addr], content: '保留格式' }
    assert.equal((await host.relayCommand(message)).ok, true)
    assert.equal(runtime.get(t.id).relayMessages[0].receipts[0].state, 'queued')
    release()
    await wait(() => runtime.get(t.id).status === 'done')
    assert.equal(sent.filter(text => text.includes('保留格式')).length, 1)
    assert.equal(runtime.get(t.id).relayMessages[0].receipts[0].state, 'delivered')
    const paused = await launch(true)
    const pauseCommand = { ...relayTarget(paused), id: 'live-pause', action: 'pause', requirementVersion: 1 }
    assert.equal((await host.relayCommand(pauseCommand)).ok, true)
    await wait(() => host.isIdle())
    const checkpoint = runtime.get(paused.id)
    assert.equal(checkpoint.status, 'cancelled')
    assert.equal(checkpoint.relayProgress.state, 'paused')
    const result = await host.relayCommand({ ...pauseCommand, id: 'live-resume', action: 'resume' })
    assert.ok(result.ok, result.error)
    await wait(() => runtime.get(paused.id).status === 'done')
    assert.ok(sent.some(text => text.includes('恢复施工')))
    assert.equal((await host.relayCommand({ ...pauseCommand, id: 'old-run' })).ok, false)
  } finally { await host.shutdown() }
  console.log('Relay controls, mailbox, stale identity, safety fence, transfer and progress checks passed')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

// 离线回灌断点矩阵。子进程在真实 tasks.json 写入前后退出，恢复进程重新构造 TaskStore 与 Run。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const [stage, bundleDir, caseDir] = process.argv.slice(2)
const privateText = 'REPORT_BODY_FIXTURE'
const ownerToken = 'FAKE_OWNER_TOKEN'
const ownerOf = runId => ({ pid: process.pid, instance: 'fixture', token: ownerToken + runId, startedAt: 1 })
const expectedOf = task => ({ status: 'running', runId: task.runId, executionOwner: task.executionOwner })
const ok = { ok: true, response: 'reply' }
const resolve = prompt => typeof prompt === 'function' ? prompt() : prompt

async function compile(dir) {
  await build({
    absWorkingDir: root,
    entryPoints: {
      store: 'src/main/store.ts',
      persistence: 'src/main/persistence.ts',
      pipeline: 'src/main/execution/feedback-pipeline.ts',
      reports: 'src/main/execution/feedback-store.ts',
      journal: 'src/main/execution/feedback-journal.ts',
      delivery: 'src/shared/feedback-delivery.ts',
      delegate: 'src/main/delegate/session.ts',
      investigate: 'src/main/runner/collab/investigate-turn.ts'
    },
    outdir: dir, outExtension: { '.js': '.cjs' }, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent'
  })
}

function modules(dir) {
  const load = name => require(path.join(dir, name + '.cjs'))
  return {
    ...load('store'), ...load('persistence'), ...load('pipeline'), ...load('reports'), ...load('journal'), ...load('delivery'),
    ...load('delegate'), ...load('investigate')
  }
}

function createParent(store, id = 'parent-1') {
  const task = store.create({ title: 'leader', prompt: 'request', backend: 'fake', workdir: '', requestSpanId: 'rsp_scope_1' })
  return store.update(task.id, { status: 'running', runId: id, executionOwner: ownerOf(id) })
}

function switchRun(store, parent, index = 2) {
  const runId = 'parent-' + index
  return store.update(parent.id, { runId, executionOwner: ownerOf(runId), sessionId: 'session-' + index })
}

function fixture(mod, store, task, opts = {}) {
  const runState = mod.createRunFeedbackState(task.id, task.runId, 0, new mod.TaskFeedbackArchive(task.id))
  const expected = expectedOf(task)
  const seen = { sent: [], boundaries: [], notes: [], ack: [], published: 0 }
  for (let i = 0; i < (opts.aliasOffset ?? 0); i++) {
    runState.registry.registerInvestigateReport({
      sourceTaskId: 'alias-' + i, title: 'alias', status: 'done', worker: 'mock', fullText: 'alias'
    })
  }
  const reports = [0, 1, 2].map(index => runState.registry.registerInvestigateReport({
    sourceTaskId: (opts.source ?? 'source') + index, sourceRunId: opts.reportRun ?? 'source-v1',
    title: 'report ' + index, worker: 'worker', status: 'done',
    fullText: privateText + ':' + index + ':' + 'a'.repeat(43) + (opts.body ?? '')
  }))
  const pipeline = new mod.FeedbackPipeline({
    store, expected, runState, transport: 'mcp',
    isStillActive: () => opts.active?.() ?? true,
    peekFamilyNotesDelta: () => ({ version: opts.notesVersion ?? 8, deltaText: 'family-notes-fixture' }),
    commitFamilyNotesVersion: v => seen.notes.push(v),
    buildTurnAnchor: () => 'anchor-' + task.runId,
    emitBoundary: e => {
      assert.ok(seen.published > 0, '先登记原始索引再发边界')
      seen.boundaries.push({ ...e, publication: seen.published })
      if (store) {
        const entry = new mod.TaskStore(opts.dir).get(task.id).feedbackDelivery.entries.find(row => row.feedbackId === e.feedbackId)
        assert.equal(entry.batches[e.batchIndex].state, 'sending', '发包前已有持久预写')
        assert.ok(entry.batches.slice(0, e.batchIndex).every(b => b.state === 'confirmed'))
      }
      opts.onBoundary?.(e)
    },
    sendTurn: async prompt => {
      const text = resolve(prompt)
      if (text === null) return { ok: true, response: '' }
      const index = Number(text[0])
      seen.sent.push(index)
      assert.equal(text.includes('family-notes-fixture'), index === 0)
      assert.equal(seen.boundaries.at(-1).publication, seen.published, '原始索引先于发送发布')
      assert.equal(runState.registry.getByReportId(reports[index].reportId).fullText, reports[index].fullText)
      return opts.send ? opts.send(index, runState) : ok
    }
  })
  const spec = {
    channel: 'investigate', feedbackId: randomUUID(), boundaryText: 'feedback', reports,
    batchBodyMaxCp: 85, totalInjectMaxCp: 160,
    publish: () => { seen.published++ },
    buildBudgetItems: prepared => prepared.map(report => ({
      ...report, rawText: report.fullText, allowPreview: false, renderEntry: () => report.fullText
    })),
    assemblePrompt: ({ bodyText, batchIndex, familyNotesDelta, anchor }) =>
      [batchIndex, bodyText, familyNotesDelta, anchor].join('\n'),
    onAcknowledge: (ids, feedbackId) => {
      if (store) {
        const entry = store.get(task.id).feedbackDelivery.entries.find(e => e.feedbackId === feedbackId)
        assert.ok(entry.batches.every(b => b.state === 'confirmed'), '总确认只能在最后一批持久确认后运行')
      }
      opts.onAck?.()
      seen.ack.push(ids)
    }
  }
  return { pipeline, spec, runState, seen }
}

async function worker(mod, dir, mode) {
  const store = new mod.TaskStore(dir)
  const previous = store.list()[0] ?? createParent(store)
  const task = mode === 'resume' ? previous : store.update(previous.id, {
    executionOwner: { ...mod.createExecutionOwner(), token: ownerToken + previous.runId }
  })
  const sentFile = path.join(dir, 'sent')
  let returned = false
  const originalTransaction = store.transaction.bind(store)
  store.transaction = action => {
    if (mode === 'before-prewrite') throw new Error('prewrite failure')
    if (mode === 'before-confirm' && returned) process.exit(73)
    const result = originalTransaction(action)
    if (mode === 'after-first-confirm' && store.get(task.id).feedbackDelivery?.entries[0].batches[0].state === 'confirmed') {
      process.exit(74)
    }
    return result
  }
  const { pipeline, spec, seen, runState } = fixture(mod, store, task, {
    dir,
    notesVersion: mode === 'resume' ? 9 : 8,
    aliasOffset: mode === 'resume' ? 4 : 0,
    onBoundary: () => { if (mode === 'after-prewrite') process.exit(71) },
    send: index => {
      fs.appendFileSync(sentFile, String(index))
      if (mode === 'after-send') process.exit(72)
      if (mode === 'not_sent' && index === 1) return { ok: false, response: '', delivery: 'not_sent' }
      if (mode === 'rejected' && index === 1) throw Object.assign(new Error('declined'), { delivery: 'rejected' })
      returned = true
      return ok
    },
    onAck: () => { if (mode === 'before-total') process.exit(75) }
  })
  if (mode === 'before-prewrite' || mode === 'rejected') {
    await assert.rejects(pipeline.deliver(spec), mode === 'rejected' ? /declined/ : /prewrite failure/)
    assert.equal(runState.budget.feedbackTurns, 0)
    assert.deepEqual(seen.notes, [])
    return
  }
  const result = await pipeline.deliver(spec)
  process.stdout.write(JSON.stringify({
    result, sent: seen.sent, notes: seen.notes, acks: seen.ack, turns: runState.budget.feedbackTurns
  }))
}

function invoke(dir, mode, exit = 0) {
  const result = spawnSync(process.execPath, [import.meta.filename, mode, path.join(path.dirname(dir), 'bundle'), dir], {
    encoding: 'utf8', timeout: 25000, windowsHide: true
  })
  assert.equal(result.status, exit, result.stderr || result.error?.message || mode)
  if (result.stdout) return JSON.parse(result.stdout)
}

function restartMatrix(mod, temp) {
  const matrix = [
    ['before-prewrite', 0, undefined, '', '012'],
    ['after-prewrite', 71, 'sending', '', ''],
    ['after-send', 72, 'sending', '0', ''],
    ['before-confirm', 73, 'sending', '0', ''],
    ['after-first-confirm', 74, 'confirmed', '0', '12'],
    ['not_sent', 0, 'not_sent', '01', '12'],
    ['rejected', 0, 'rejected', '01', '12'],
    ['before-total', 75, 'confirmed', '012', '']
  ]
  for (const [mode, exit, state, prior, suffix] of matrix) {
    const dir = path.join(temp, mode)
    const first = invoke(dir, mode, exit)
    if (first) {
      assert.equal(first.result.ok, false)
      assert.equal(first.turns, 0)
      assert.deepEqual(first.notes, [])
      assert.deepEqual(first.acks, [])
    }
    const store = new mod.TaskStore(dir, { recoverRunning: true })
    const task = store.list()[0]
    assert.equal(task.status, 'failed', '持有者进程已退出，真实恢复路径判定旧 Run 中断')
    const entry = task.feedbackDelivery?.entries[0]
    const sentFile = path.join(dir, 'sent')
    const readSent = () => fs.existsSync(sentFile) ? fs.readFileSync(sentFile, 'utf8') : ''
    assert.equal(readSent(), prior, mode)
    if (state) {
      assert.equal(entry.batches[prior === '01' ? 1 : 0].state, state)
      assert.equal(entry.acknowledged, undefined)
      assert.equal(JSON.stringify(entry).includes(privateText), false)
      assert.equal(JSON.stringify(entry).includes(ownerToken), false)
      assert.equal(JSON.stringify(entry).includes('family-notes-fixture'), false)
    } else assert.equal(entry, undefined)
    const recovered = store.claimRun(task.id, {
      status: 'failed', runId: task.runId, executionOwner: task.executionOwner
    }, 'parent-2', mod.createExecutionOwner(), { sessionId: 'session-2', error: undefined, endedAt: undefined })
    assert.ok(recovered)
    const replay = invoke(dir, 'resume')
    assert.equal(replay.sent.join(''), suffix, mode)
    assert.equal(readSent(), prior + suffix, mode)
    if (entry) assert.equal(replay.result.feedbackId, entry.feedbackId, '重启后短别名、随机 ID、时间和 Run 改变仍命中原凭据')
    if (state === 'sending') {
      assert.equal(replay.result.ok, false)
      assert.equal(replay.turns, 0)
      assert.deepEqual(replay.acks, [])
      assert.deepEqual(replay.notes, [])
      assert.equal(store.get(task.id).feedbackDelivery.entries[0].acknowledged, undefined)
    } else {
      assert.equal(replay.result.ok, true)
      assert.equal(replay.result.recovered === true, mode === 'before-total')
      assert.deepEqual(replay.notes, [prior ? 8 : 9], '只提交实际随首批送出的备注版本')
      assert.equal(replay.turns, 3)
      assert.deepEqual(replay.acks, [['inv_5', 'inv_6', 'inv_7']])
      assert.equal(store.get(task.id).feedbackDelivery.entries[0].acknowledged, true)
      const duplicate = invoke(dir, 'resume')
      assert.equal(duplicate.result.deduplicated, true)
      assert.deepEqual(duplicate.sent, [])
      assert.deepEqual(duplicate.acks, [])
      assert.deepEqual(duplicate.notes, [])
      assert.equal(duplicate.turns, 0)
    }
  }
  console.log('PASS 真实进程重启、预写/发送/确认断点、明确拒收与总确认补签')
}

async function guards(mod, temp) {
  const setup = name => {
    const dir = path.join(temp, name)
    const store = new mod.TaskStore(dir)
    return { store, dir, task: createParent(store) }
  }
  {
    const { store, dir, task } = setup('race')
    let release
    let started
    const startedPromise = new Promise(resolve => { started = resolve })
    const first = fixture(mod, store, task, {
      dir, send: () => new Promise(resolve => { release = resolve; started() })
    })
    const flight = first.pipeline.deliver(first.spec)
    await startedPromise
    const peer = fixture(mod, new mod.TaskStore(dir), task, { dir, aliasOffset: 3 })
    assert.equal((await peer.pipeline.deliver(peer.spec)).ok, false)
    assert.deepEqual(peer.seen.sent, [])
    const next = switchRun(store, task)
    release(ok)
    assert.equal((await flight).ok, false)
    assert.deepEqual(first.seen.notes, [])
    assert.deepEqual(first.seen.ack, [])
    assert.equal(first.runState.budget.feedbackTurns, 0)
    const retired = fixture(mod, new mod.TaskStore(dir), next, { dir, aliasOffset: 6 })
    assert.equal((await retired.pipeline.deliver(retired.spec)).ok, false)
    assert.deepEqual(retired.seen.sent, [])
    assert.equal(store.get(task.id).feedbackDelivery.entries[0].batches[0].state, 'sending')
    const fresh = store.update(task.id, { requestSpanId: 'rsp_scope_2' })
    const newRequest = fixture(mod, store, fresh, { dir })
    assert.equal((await newRequest.pipeline.deliver(newRequest.spec)).ok, true)
    assert.deepEqual(newRequest.seen.sent, [0, 1, 2])
  }
  for (const [name, result] of [
    ['legacy-error', { ok: false, response: '' }],
    ['accepted-error', { ok: false, response: '', delivery: 'accepted' }],
    ['uncertain', { ok: false, response: '', delivery: 'uncertain' }],
    ['contradiction', { ok: true, response: '', delivery: 'uncertain' }],
    ['tool', { ok: false, response: '', delivery: 'not_sent', hadSideEffects: true }],
    ['text', { ok: false, response: 'provider-output', delivery: 'rejected' }],
    ['mcp', { ok: false, response: '', delivery: 'not_sent' }]
  ]) {
    const { store, dir, task } = setup(name)
    const first = fixture(mod, store, task, { dir, send: (_index, state) => {
      if (name === 'mcp') state.mcpMutationSeq++
      return result
    } })
    assert.equal((await first.pipeline.deliver(first.spec)).ok, false)
    assert.equal(store.get(task.id).feedbackDelivery.entries[0].batches[0].state, 'uncertain')
    const retry = fixture(mod, new mod.TaskStore(dir), task, { dir, aliasOffset: 2 })
    assert.equal((await retry.pipeline.deliver(retry.spec)).ok, false)
    assert.deepEqual(retry.seen.sent, [])
    assert.deepEqual(retry.seen.ack, [])
    assert.deepEqual(retry.seen.notes, [])
  }
  {
    const { store, dir, task } = setup('final-write')
    const calls = fixture(mod, store, task, { dir })
    const original = store.transaction.bind(store)
    let fail = true
    store.transaction = action => {
      if (fail && store.get(task.id).feedbackDelivery?.entries[0].batches.every(b => b.state === 'confirmed')) {
        fail = false
        throw new Error('final transaction failure')
      }
      return original(action)
    }
    await assert.rejects(calls.pipeline.deliver(calls.spec), /final transaction failure/)
    assert.equal(calls.runState.budget.feedbackTurns, 0)
    assert.deepEqual(calls.seen.notes, [])
    assert.equal((await calls.pipeline.deliver(calls.spec)).recovered, true)
    assert.deepEqual(calls.seen.sent, [0, 1, 2])
    assert.equal(calls.seen.ack.length, 1)
    assert.equal(calls.runState.budget.feedbackTurns, 3)
    assert.deepEqual(calls.seen.notes, [8])
  }
  {
    const { store, dir, task } = setup('reentrant')
    const rival = fixture(mod, new mod.TaskStore(dir), task, { dir, aliasOffset: 5 })
    let competing
    const calls = fixture(mod, store, task, {
      dir, onAck: () => { competing = rival.pipeline.deliver(rival.spec) }
    })
    assert.equal((await calls.pipeline.deliver(calls.spec)).ok, true)
    assert.equal((await competing).ok, false)
    assert.deepEqual(rival.seen.sent, [])
    assert.deepEqual(rival.seen.ack, [])
    assert.equal(calls.seen.ack.length, 1)
  }
  {
    const { store, dir, task } = setup('factory')
    const calls = fixture(mod, store, task, { dir })
    const skipped = await calls.pipeline.deliver({ ...calls.spec, wrapBatchPrompt: () => () => null })
    assert.equal(skipped.skippedEmpty, true)
    assert.equal(store.get(task.id).feedbackDelivery.entries[0].batches[0].state, 'not_sent')
    assert.deepEqual(calls.seen.ack, [])
    assert.deepEqual(calls.seen.notes, [])
    assert.equal((await calls.pipeline.deliver(calls.spec)).ok, true)
  }
  {
    const { store, dir, task } = setup('closed')
    const calls = fixture(mod, store, task, {
      dir, send: (_, state) => { state.phase = 'closing'; return ok }
    })
    assert.equal((await calls.pipeline.deliver(calls.spec)).ok, false)
    assert.deepEqual(calls.seen.ack, [])
    assert.deepEqual(calls.seen.notes, [])
    assert.equal(store.get(task.id).feedbackDelivery.entries[0].batches[0].state, 'sending')
  }
  {
    const { store, dir, task } = setup('reordered')
    const first = fixture(mod, store, task, { dir, send: index => index === 1
      ? { ok: false, response: '', delivery: 'not_sent' } : ok })
    assert.equal((await first.pipeline.deliver(first.spec)).ok, false)
    const next = fixture(mod, new mod.TaskStore(dir), task, { dir, aliasOffset: 2 })
    const reordered = { ...next.spec, reports: [...next.spec.reports].reverse() }
    assert.equal((await next.pipeline.deliver(reordered)).ok, false)
    assert.deepEqual(next.seen.sent, [])
    const subset = { ...next.spec, reports: next.spec.reports.slice(1) }
    assert.equal((await next.pipeline.deliver(subset)).ok, false)
    assert.deepEqual(next.seen.sent, [])
  }
  {
    const { store, dir, task } = setup('report-change')
    const calls = fixture(mod, store, task, {
      dir, send: (i, state) => {
        if (i === 0) state.registry.registerInvestigateReport({ ...calls.spec.reports[0], fullText: 'new version' })
        return ok
      }
    })
    assert.equal((await calls.pipeline.deliver(calls.spec)).ok, false)
    assert.deepEqual(calls.seen.sent, [0])
    assert.deepEqual(calls.seen.ack, [])
    assert.equal(calls.runState.budget.feedbackTurns, 0)
  }
  {
    const { store, dir, task } = setup('versions')
    const ids = new Set()
    for (const opts of [{}, { body: 'B' }, { reportRun: 'source-v2' }, { source: 'other' }]) {
      const calls = fixture(mod, store, task, { dir, ...opts })
      const res = await calls.pipeline.deliver({ ...calls.spec, feedbackId: 'same-external-id' })
      assert.equal(res.ok, true)
      assert.deepEqual(calls.seen.sent, [0, 1, 2])
      ids.add(res.feedbackId)
    }
    assert.equal(ids.size, 4)
    const copy = createParent(store, 'new-task')
    const other = fixture(mod, store, copy, { dir })
    const result = await other.pipeline.deliver(other.spec)
    assert.equal(result.ok, true)
    assert.equal(ids.has(result.feedbackId), false)
    const memory = fixture(mod, undefined, task)
    assert.equal((await memory.pipeline.deliver(memory.spec)).ok, true)
    assert.equal((await memory.pipeline.deliver(memory.spec)).deduplicated, true)
    assert.equal(memory.seen.ack.length, 1)
    assert.equal(memory.runState.budget.feedbackTurns, 3)
    const raw = store.get(task.id).feedbackDelivery
    const clean = mod.normalizeFeedbackDelivery({ ...raw, secret: privateText })
    assert.deepEqual(clean, raw)
    assert.equal(mod.normalizeFeedbackDelivery({ ...raw, entries: [raw.entries[0], raw.entries[0]] }).blocked, true)
    assert.equal(mod.normalizeFeedbackDelivery({ ...raw, entries: Array(65).fill(raw.entries[0]) }).blocked, true)
    assert.equal(mod.normalizeFeedbackDelivery(undefined), undefined)
    store.update(task.id, { status: 'done', endedAt: Date.now() })
    const projections = structuredClone(store.documentForProjection().document.pendingIssueProjections)
    store.updateIf(task.id, { status: 'done' }, { feedbackDelivery: { version: 1, entries: [] } })
    assert.deepEqual(store.documentForProjection().document.pendingIssueProjections, projections)
  }
  console.log('PASS 并发争用、迟到回复、传输证据、换代、幂等总确认、容量与 Issue 投影')
}

async function delegateRounds(mod, temp) {
  const dir = path.join(temp, 'delegate')
  const store = new mod.TaskStore(dir)
  const parent = createParent(store)
  const worker = 'Worker'.repeat(730)
  const children = [0, 1, 2].map(index => {
    const child = store.create({ title: 'child-' + index, prompt: 'work', workdir: '', backend: 'fake',
      parentTaskId: parent.id, delegateSourceRunId: parent.runId })
    return store.update(child.id, { status: 'done', runId: 'worker-' + index, result: 'BODY-' + index, endedAt: 100 + index })
  })
  const sent = []
  const notes = []
  let failSecond = true
  const session = async (tasks, leader, start) => {
    const state = mod.createRunFeedbackState(leader.id, leader.runId)
    const runner = {
      peekDelegateRejections: () => [], hasPendingRetry: () => false,
      async sendTurn(_taskId, _session, prompt) {
        const text = resolve(prompt)
        assert.ok(text)
        const index = Number(text.match(/BODY-(\d)/)[1])
        sent.push(index)
        assert.ok(children.every(child => !tasks.get(child.id).delegateDeliveredAt), '部分成功不能给任何子单盖戳')
        if (failSecond && index === 1) return { ok: false, response: '', delivery: 'not_sent' }
        return ok
      }
    }
    const delegation = await mod.createDelegationSession(leader.id, {}, expectedOf(leader), {
      store: tasks, runner, feedbackState: state, pushTask() {}, pushEvent() {},
      opts: () => ({ mode: 'yolo', notify: false, maxParallel: 2, maxRounds: 4, maxTotalRounds: 8, maxDepth: 2 }),
      getTeam: () => [{ id: 'worker', name: worker, backend: 'fake', role: '队员' }],
      peekFamilyNotesDelta: () => ({ version: start + 1, deltaText: 'family' }),
      commitFamilyNotesVersion: version => notes.push(version),
      onFeedbackTurnSent: count => { state.budget.feedbackTurns += count }
    })
    delegation.state.deliveredReportSeq = start
    for (const child of children) {
      delegation.state.pendingChildren.set(child.id, { to: worker, prompt: 'work' })
      delegation.state.allChildren.push(child.id)
    }
    return { delegation, state }
  }
  const first = await session(store, parent, 0)
  assert.equal((await first.delegation.waitAndDeliver()).halted, true)
  assert.deepEqual(sent, [0, 1])
  assert.equal(first.state.budget.feedbackTurns, 0)
  assert.deepEqual(notes, [])
  assert.ok(children.every(c => !store.get(c.id).delegateDeliveredAt))
  assert.ok(mod.hasFeedbackReceipt(store.get(parent.id), children[0]))
  assert.equal(mod.hasFeedbackReceipt(store.get(parent.id), children[1]), false)
  const next = switchRun(store, parent)
  for (const child of children) store.update(child.id, { delegateOwnerRunId: next.runId })
  const reopened = new mod.TaskStore(dir)
  failSecond = false
  const resumed = await session(reopened, next, 5)
  assert.equal((await resumed.delegation.waitAndDeliver()).handled, true)
  assert.deepEqual(sent, [0, 1, 1, 2])
  assert.deepEqual(notes, [1])
  assert.equal(resumed.state.budget.feedbackTurns, 3)
  assert.ok(children.every(c => reopened.get(c.id).delegateDeliveredAt > 0))
  assert.equal(reopened.get(parent.id).feedbackDelivery.entries[0].acknowledged, true)
  assert.equal(resumed.delegation.state.deliveredChildExpectations.size, 3)
  console.log('PASS 委派 wait-step 跨 Run 收编、跳过首批、同事务盖戳和预算')
}

async function versionGate(mod, temp) {
  const dir = path.join(temp, 'version-gate')
  const store = new mod.TaskStore(dir)
  const parent = createParent(store)
  const children = ['A', 'B', 'C'].map((name, index) => {
    const child = store.create({ title: name, prompt: 'work', workdir: '', backend: 'fake',
      parentTaskId: parent.id, delegateSourceRunId: parent.runId })
    return store.update(child.id, { status: 'done', runId: 'child-' + index, result: 'OLD-' + name, endedAt: index + 1 })
  })
  let sent
  let registry
  const runner = {
    peekDelegateRejections: () => [],
    sendTurn: async (_id, _session, prompt) => {
      store.update(children[0].id, { result: 'NEW-A' })
      sent = resolve(prompt)
      store.update(children[1].id, { result: 'NEW-B' })
      return ok
    }
  }
  const delegation = await mod.createDelegationSession(parent.id, {}, expectedOf(parent), {
    store, runner, pushTask() {}, pushEvent() {}, transport: 'mcp',
    setMcpActiveReports: reports => { registry = reports },
    opts: () => ({ mode: 'yolo', notify: false, maxParallel: 2, maxRounds: 4, maxTotalRounds: 8, maxDepth: 2 }),
    getTeam: () => [{ id: 'worker', name: 'W', backend: 'fake', role: '队员' }]
  })
  for (const child of children) delegation.state.pendingChildren.set(child.id, { to: 'W', prompt: 'work' })
  assert.equal((await delegation.waitAndDeliver()).handled, true)
  assert.ok(!sent.includes('OLD-A') && !sent.includes('NEW-A'))
  assert.ok(sent.includes('OLD-B') && sent.includes('OLD-C'))
  assert.equal(registry[0].reviewable, false)
  assert.equal(store.get(children[0].id).delegateDeliveredAt, undefined)
  assert.equal(store.get(children[1].id).delegateDeliveredAt, undefined)
  assert.ok(store.get(children[2].id).delegateDeliveredAt)
  assert.equal(delegation.state.deliveredChildExpectations.size, 1)
  console.log('PASS 同 Run 原文换代、发前复验与回合中换代的版本门禁')
}

async function investigateReceipt(mod, temp) {
  const dir = path.join(temp, 'investigate')
  const store = new mod.TaskStore(dir)
  const parent = createParent(store)
  const child = store.create({ title: 'investigation', workdir: '', backend: 'fake', prompt: 'child',
    parentTaskId: parent.id, investigation: true })
  const settled = store.update(child.id, { status: 'done', result: 'investigation body', runId: 'investigator', endedAt: 1 })
  const expected = { status: 'done', runId: settled.runId, reportVersionDigest: mod.taskReportVersion(settled) }
  const state = mod.createRunFeedbackState(parent.id, parent.runId)
  const claim = { taskId: parent.id, runId: parent.runId, owner: parent.executionOwner }
  let blocked = true
  let failConfirm = true
  let sends = 0
  let boundaries = 0
  const ports = {
    store, ensureRunFeedbackState: () => state, isCurrentRun: () => true,
    mcpServer: { hasRun: () => true }, currentBatchWait: () => undefined,
    investigate: async () => ({ kind: 'report', childId: child.id, runId: settled.runId,
      expected, monitorId: 'monitor', text: settled.result }),
    monitorManager: {
      claimDelivery: () => blocked ? undefined : { monitorId: 'monitor' },
      releaseDelivery: () => true,
      confirmDelivery: () => !failConfirm
    },
    isChildTerminalSettled: () => true, emitFeedbackBoundary: () => { boundaries++ },
    createFeedbackPipeline: () => new mod.FeedbackPipeline({
      runState: state, store, expected: expectedOf(parent), isStillActive: () => true, transport: 'mcp',
      emitBoundary: () => assert.fail('不得提前落调查边界'),
      sendTurn: async prompt => {
        const text = resolve(prompt)
        if (text === null) return { ok: true, response: '' }
        sends++
        return ok
      }
    })
  }
  const execute = () => new mod.InvestigateTurn(ports).executeInvestigateCalls(parent.id, {}, [{ to: 'W', prompt: 'check' }], 0, claim)
  assert.equal((await execute()).handled, false)
  assert.equal(sends, 0)
  blocked = false
  await assert.rejects(execute(), /回灌总确认被拒绝/)
  assert.equal(sends, 1)
  assert.equal(boundaries, 0)
  assert.equal(state.budget.feedbackTurns, 0)
  assert.equal(state.budget.investigationCount, 0)
  assert.equal(store.get(child.id).delegateDeliveredAt, undefined)
  assert.ok(mod.hasFeedbackReceipt(store.get(parent.id), settled))
  failConfirm = false
  assert.equal((await execute()).handled, false, '补签不生成新的模型回合')
  assert.equal(sends, 1)
  assert.equal(boundaries, 1)
  assert.equal(state.budget.feedbackTurns, 1)
  assert.equal(state.budget.investigationCount, 1)
  assert.ok(store.get(child.id).delegateDeliveredAt)
  console.log('PASS 调查拒领、拒签、重领凭据并补总确认')
}

if (stage) {
  await worker(modules(bundleDir), caseDir, stage)
} else {
  const tmpRoot = path.resolve(os.tmpdir())
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'agentdeck-feedback-delivery-'))
  try {
    const bundle = path.join(dir, 'bundle')
    await compile(bundle)
    const mod = modules(bundle)
    restartMatrix(mod, dir)
    await guards(mod, dir)
    await delegateRounds(mod, dir)
    await versionGate(mod, dir)
    await investigateReceipt(mod, dir)
    console.log('[smoke-feedback-delivery] ALL PASSED')
  } finally {
    assert.equal(path.dirname(dir), tmpRoot)
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

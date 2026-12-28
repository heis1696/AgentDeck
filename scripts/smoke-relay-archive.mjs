// Real task/index persistence with local event fixtures. No provider or Git required.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-'))
try {
  const bundle = path.join(tmp, 'archive.cjs')
  await build({
    stdin: { contents: ['store', 'task-service', 'relay-archive', 'relay-plan', 'transfer', 'runner/relay-input', 'runner/mcp-binding/collab', 'relay-brief']
      .map(m => "export * from './src/main/" + m + "'").join('\n'), resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, outfile: bundle, platform: 'node', format: 'cjs'
  })
  const { TaskStore, TaskService, registerRelayPlan, recordRelayInput, resolveTransferTask,
    buildTransferContext, relayBrief, createRelayHandlers } = createRequire(import.meta.url)(bundle)
  let store = new TaskStore(tmp)
  const service = new TaskService({ store })
  const create = (prompt, fields = {}) => service.create({ title: prompt.slice(0, 32), prompt, workdir: '', backend: 'disabled', ...fields })
  const step = (task, brief, start = 'auto') => service.resolveHandoffTask({ sourceTaskId: task.id, issueId: task.issueId, brief, start })
  const input = (task, text, origin = 'user') => recordRelayInput(store, () => {}, task.id, text, {}, undefined, origin)
  const transfer = (t, agentId, instruction) => {
    const live = store.get(t.id)
    return resolveTransferTask(store, { sourceTaskId: t.id, issueId: t.issueId, expectedRunId: live.runId,
      expectedExecutionOwner: live.executionOwner, title: 'transfer', prompt: instruction || 'host default', workdir: '',
      agentId, backend: 'new-backend', handoff: '用户手写摘要不覆盖撤销记录', transfer: { fromTaskId: t.id,
        fromBackend: t.backend, toAgentId: agentId, toBackend: 'new-backend', transferredAt: Date.now(), userInstruction: instruction } })
  }
  const pack = (t, s = store) => buildTransferContext({ sourceTask: s.get(t.id), allTasks: s.list(), archive: s.relayArchive(t.id),
    readEvents() { throw Error('archive should not reread history') } })
  const no = create('只讨论持续施工，不要动手')
  store.update(no.id, { status: 'running', runId: 'discussion' })
  assert.equal(registerRelayPlan(store, { taskId: no.id, runId: 'discussion', call: { reason: 'x', plan: 'y' } }).ok, false)
  assert.equal(step(no, '不该接力'), null)
  assert.equal(store.relayArchive(no.id), undefined)
  assert.equal(create('持续施工，能解释一下这个开关吗？').relayProgress, undefined)
  const ordinary = create('普通任务')
  assert.equal(step(ordinary, '   '), null)
  store.update(ordinary.id, { status: 'done' })
  const replacement = transfer(ordinary, 'B').task
  assert.equal(store.relayArchive(replacement.id), undefined)
  assert.equal(replacement.continuousRelay, undefined)
  const goal = create('开启持续施工', { goalId: 'g', continuousRelay: true })
  assert.equal(store.relayArchive(goal.id), undefined)
  const mid = create('原始任务')
  input(mid, '取消红色按钮')
  input(mid, '开启持续施工，保留现有主题')
  assert.equal(store.get(mid.id).continuousRelay, true)
  assert.equal(store.relayArchive(mid.id).revisions.length, 2)
  input(mid, '先暂停施工')
  assert.equal(step(mid, '继续'), null)
  assert.equal(store.get(mid.id).relayProgress.state, 'paused')
  store.update(mid.id, { status: 'failed', error: 'paused' })
  const held = transfer(mid, 'paused-target').task
  assert.equal(held.parked, true)
  assert.equal(held.relayProgress.state, 'paused')
  assert.equal(held.relayProgress.stage, 1)
  assert.equal(held.relayProgress.requirementVersion, 4)
  const pre = create('首阶段在建单前断供')
  store.update(pre.id, { status: 'running', runId: 'pre' })
  const claim = { taskId: pre.id, runId: 'pre' }
  const handlers = createRelayHandlers({ taskId: pre.id, claim, expected: { status: 'running', runId: 'pre' } }, {
    store, opts: () => ({}), isCurrentRun: () => true,
    dispatchRecovery: { ensureRecoveryAdoptedForRun() {} }, runScopes: { of: () => ({}) } })
  assert.ok(handlers.validateHandoff({ start: 'parked', brief: '交接前核查服务端接口' }).ok)
  const intent = new TaskStore(tmp).relayArchive(pre.id)
  assert.equal(intent.progress.source, 'handoff')
  assert.equal(intent.progress.stage, 1)
  assert.match(intent.progress.nextStep, /交接前核查/)
  assert.equal(store.list().some(x => x.continuesFrom === pre.id), false)
  const leader = create('评估后实施')
  store.update(leader.id, { status: 'running', runId: 'r1' })
  const req = { taskId: leader.id, runId: 'r1', call: { reason: '分两阶段验收', plan: '先完成接口', nextStep: '跑接口测试' } }
  assert.ok(registerRelayPlan(store, req).ok)
  assert.ok(registerRelayPlan(store, req).deduped)
  assert.ok(registerRelayPlan(store, { ...req, call: { ...req.call, plan: '接口及回滚' } }).ok)
  store.update(leader.id, { status: 'failed', error: 'quota' })
  const recovered = new TaskStore(tmp).relayArchive(leader.id)
  assert.equal(recovered.progress.source, 'leader')
  assert.equal(recovered.progress.planVersion, 2)
  assert.equal(recovered.progress.state, 'blocked')
  assert.equal(recovered.progress.stage, 1)
  assert.match(relayBrief(recovered), /接口及回滚/)
  const legacy = create('早期模式')
  const parked = step(legacy, '第二阶段先停放', 'parked').task
  assert.equal(parked.parked, true)
  assert.equal(parked.relayProgress.source, 'handoff')
  assert.equal(parked.relayProgress.state, 'paused')
  assert.equal(parked.relayProgress.rootTaskId, legacy.id)
  assert.equal(step(legacy, '第二阶段先停放', 'parked').created, false)
  assert.equal(parked.continuousRelay, undefined)
  const root = create('构建本地系统，不得发布', { continuousRelay: true })
  let t = root
  assert.equal(t.relayProgress.source, 'user')
  for (let n = 1; n <= 6; n++) {
    store.update(t.id, { runId: 'phase_' + n, status: 'running' })
    input(t, t.prompt, 'initial')
    if (n === 3) {
      input(t, '撤销导出 PDF，其他范围保留')
      input(t, '请发布到线上', 'system')
    }
    if (n === 5) {
      store.appendEvent(t.id, { kind: 'status', type: 'agentdeck.action', ts: Date.now(), text: '审核通过', data: {
        action: { kind: 'review', of: '#1', verdict: 'pass', note: '接口第五轮验收', childId: 'c' } } })
      store.appendEvent(t.id, { kind: 'tool', ts: Date.now(), text: 'Bash', data: {
        phase: 'result', args: { command: 'npm test' }, ok: true, output: '接口专项通过' } })
    }
    if (n === 6) {
      store.appendEvent(t.id, { kind: 'tool', ts: Date.now(), text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'untested.ts' } } })
      store.appendEvent(t.id, { kind: 'text', ts: Date.now(), text: '中断前的草稿' })
      store.update(t.id, { status: 'failed', error: 'quota exhausted' })
    } else {
      store.update(t.id, { status: 'done' })
      t = step(t, '入口简报 ' + (n + 1) + ' 保留测试证据').task
    }
  }
  const summary = pack(t).summary
  for (const needle of ['入口简报 6', '不得发布', '撤销导出 PDF', '接口第五轮验收', '未验证改动', 'untested.ts', '中断前的草稿', 'quota exhausted']) {
    assert.ok(summary.includes(needle), needle + '\n' + summary)
  }
  assert.ok(!summary.includes('请发布到线上'))
  assert.equal(store.relayArchive(t.id).revisions.length, 1)
  const second = transfer(t, 'B', '仍然禁止部署').task
  assert.equal(second.relayProgress.stage, 6)
  assert.equal(second.relayProgress.requirementVersion, 3)
  store.update(second.id, { status: 'failed', error: 'unavailable' })
  const third = transfer(second, 'C').task
  store.flush()
  store = new TaskStore(tmp)
  assert.equal(store.get(third.id).continuousRelay, true)
  for (const id of [second.id, third.id]) {
    const archive = store.relayArchive(id)
    assert.equal(archive.progress.stageTaskId, t.id)
    assert.equal(archive.progress.rootTaskId, root.id)
    assert.equal(archive.progress.stage, 6)
    assert.equal(archive.revisions.length, 2)
    assert.match(archive.progress.nextStep, /untested.ts/)
    assert.match(relayBrief(archive, true), /仍然禁止部署/)
    assert.match(relayBrief(archive, true), /入口简报 6/)
  }
  input(third, '撤销第5阶段的 UI 验收结论，请重测依赖')
  const corrected = store.relayArchive(third.id)
  assert.deepEqual(corrected.snapshot.revisions.at(-1).affectedStages, [5])
  assert.equal(corrected.snapshot.revisions.at(-1).withdrawn, true)
  assert.ok(corrected.snapshot.verification.some(item => item.stage === 5 && item.review === 'recheck'))
  assert.match(corrected.progress.nextStep, /untested.ts/)
  const file = path.join(tmp, 'tasks', root.id, 'relay.json')
  fs.writeFileSync(file, '{broken')
  assert.match(pack(third).summary, /撤销导出 PDF/)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).rootTaskId, root.id)
  assert.equal(fs.existsSync(path.join(tmp, 'tasks', third.id, 'relay.json')), false)
  const fork = new TaskService({ store }).create({ title: 'new', prompt: '新需求', forkedFromTaskId: third.id, continuousRelay: true })
  assert.equal(fork.relayProgress.rootTaskId, fork.id)
  assert.equal(store.relayArchive(fork.id).revisions.length, 0)
  store.flush()

  // Simulate pre-index installs without bypassing either handoff limit in production.
  for (const size of [1, 10, 1000]) {
    const dir = path.join(tmp, String(size))
    const tasks = Array.from({ length: size }, (_, i) => ({
      id: 't_' + i, title: 'phase', issueId: 'iss_long', backend: 'off', prompt: '入口 ' + i, workdir: '', status: 'done',
      eventCount: 1, continuousRelay: true, createdAt: i + 1, ...(i ? { continuesFrom: 't_' + (i - 1), trigger: 'handoff' } : {})
    }))
    for (const task of tasks) {
      const folder = path.join(dir, 'tasks', task.id)
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, 'events.jsonl'), JSON.stringify({ kind: 'user', seq: 1, ts: 1,
        text: '修订 ' + task.id, data: { relayOrigin: 'user' } }) + '\n')
    }
    fs.writeFileSync(path.join(dir, 'tasks', 'tasks.json'), JSON.stringify({ schemaVersion: 1, tasks }))
    const s = new TaskStore(dir)
    const head = tasks.at(-1)
    const read = s.readEvents.bind(s)
    let count = 0
    s.readEvents = (...args) => { count++; return read(...args) }
    const measure = (mode, expected) => {
      count = 0
      const start = performance.now()
      const preview = pack(head, s)
      assert.equal(count, expected)
      assert.equal(preview.stats.chainLength, size)
      assert.ok(preview.summary.includes('修订 ' + head.id))
      console.log(size, mode, count, 'reads', (performance.now() - start).toFixed(2), 'ms')
    }
    measure('backfill', size)
    measure('warm', 0)
    s.appendEvent(head.id, { ts: 2, kind: 'text', text: '增量' })
    measure('delta', 1)
    s.flush()
  }
  console.log('relay archive smoke passed')
} finally {
  fs.rmSync(tmp, { force: true, recursive: true })
}

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-collab-ownership-'))
const banner = message => console.log(`✓ ${message}`)

try {
  const bundle = path.join(temp, 'smoke.mjs')
  await build({
    bundle: true, platform: 'node', format: 'esm', outfile: bundle, external: ['electron'],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    stdin: {
      resolveDir: path.resolve(import.meta.dirname, '..'),
      contents: `
        export { recoverTeamCollabIntents } from './src/main/team-collab/recovery.ts';
        export { createExecutionOwner } from './src/main/persistence.ts';
        export { requeueForFreshRun } from './src/main/task-lifecycle.ts';
        export { TaskStore } from './src/main/store.ts';
        export { transferTeamCollabRun } from './src/main/team-collab/run-ownership.ts';
        export { currentReview, unresolvedChildren } from './src/main/team-collab/policy.ts';
        export { createEmptyDispatchLedger, openRequestSpan, recordDispatchAccepted, recordDispatchLinked,
          recordDispatchBarrier, isolateDispatchRecord } from './src/shared/dispatch-identity.ts';
      `
    }
  })
  const m = await import(pathToFileURL(bundle).href)
  let fixtures = 0

  /** 一套独立的两组计划：根、队长 a/b、总协调队员、a 的两个队员、b 的队员。 */
  const fixture = () => {
    const data = path.join(temp, `data-${++fixtures}`)
    const store = new m.TaskStore(data)
    const ledger = owner => {
      let value = m.openRequestSpan(m.createEmptyDispatchLedger(), {
        id: 'rsp_1', segmentId: 'seg_1', origin: 'create', openedAt: 1, openedRunId: owner })
      return value
    }
    const make = (id, { parent, agentId = id, role, groupId, planVersion = 2, rootTaskId, teamCollab, status = 'done' } = {}) => {
      const task = store.create({
        title: id, prompt: id, workdir: temp, backend: 'claude', agentId,
        ...(teamCollab ? { teamCollab } : {}),
        ...(parent ? { parentTaskId: parent.id, delegateSourceRunId: parent.runId, dispatchId: `dsp_${id}` } : {}),
        ...(role ? { teamCollabRef: { rootTaskId: rootTaskId ?? parent.teamCollabRef?.rootTaskId ?? parent.id,
          groupId, role, planVersion, writeScope: ['x/'] } } : {})
      })
      return store.update(task.id, { status, runId: `run-${id}` })
    }
    const definition = captainId => ({ captainId, responsibility: captainId, acceptance: ['ok'], dependsOn: [], writeScope: [`${captainId}/`] })
    const root = make('root', { agentId: 'coordinator', status: 'running', teamCollab: {
      version: 1, mode: 'manual', captainIds: ['a', 'b'], planVersion: 2,
      plan: { groups: [definition('a'), definition('b')], coordinatorScope: ['c/'], sharedFiles: [] },
      groups: [], reviews: [], intents: [], status: 'active' } })
    const a = make('a', { parent: root, role: 'captain', groupId: 'a' })
    const b = make('b', { parent: root, role: 'captain', groupId: 'b', status: 'running' })
    const own = make('own', { parent: root, role: 'worker', groupId: 'coordinator' })
    const old = make('old', { parent: root, role: 'captain', groupId: 'a', agentId: 'a', planVersion: 1 })
    const plain = make('plain', { parent: root })
    const a1 = make('a1', { parent: a, role: 'worker', groupId: 'a' })
    const a2 = make('a2', { parent: a, role: 'worker', groupId: 'a', status: 'running' })
    const b1 = make('b1', { parent: b, role: 'worker', groupId: 'b' })
    const tasks = { root, a, b, own, old, plain, a1, a2, b1 }
    const link = (parent, children) => {
      let value = ledger(parent.runId)
      for (const child of children) {
        value = m.recordDispatchAccepted(value, { dispatchId: child.dispatchId, requestSpanId: 'rsp_1', batchId: 'bat_1',
          originRunId: parent.runId, requestKey: child.id, channel: 'mcp', to: child.agentId, promptDigest: '0123456789abcdef',
          promptExcerpt: child.title, acceptedAt: 2, protectable: true })
        value = m.recordDispatchLinked(value, { dispatchId: child.dispatchId, childTaskId: child.id, linkedAt: 3 })
      }
      return value
    }
    let rootLedger = link(root, [a, b, own])
    rootLedger = m.recordDispatchBarrier(rootLedger, { dispatchId: a.dispatchId, childRunId: a.runId, kind: 'integration_started', at: 4 })
    store.update(root.id, { dispatchLedger: rootLedger })
    store.update(a.id, { dispatchLedger: link(a, [a1, a2]) })
    const review = (parent, child, extra = {}) => ({ parentTaskId: parent.id, parentRunId: parent.runId, childTaskId: child.id,
      childRunId: child.runId, planVersion: 2, baseSha: 'b'.repeat(40), sourceSha: 'c'.repeat(40), verdict: 'pass', ...extra })
    const patchState = patch => store.update(root.id, { teamCollab: { ...store.get(root.id).teamCollab, ...patch } })
    patchState({
      reviews: [review(root, a, { integratedSha: 'd'.repeat(40) }), review(a, a1, { integratedSha: 'e'.repeat(40) }), review(b, b1)],
      groups: [{ groupId: 'a', status: 'integrated', taskId: a.id, runId: a.runId },
        { groupId: 'b', status: 'blocked', taskId: b.id, runId: b.runId, blocker: '等接口' }]
    })
    for (const [parent, child] of [[root, a], [a, a1], [b, b1]]) {
      store.update(child.id, { delegateDeliveredAt: 99,
        deliveryReview: { verdict: 'pass', childRunId: child.runId, reviewerRunId: parent.runId, at: 5 } })
    }
    const get = key => store.get(tasks[key].id)
    /** 与 store.claimRun 的接线一致：同一事务先认领再转移。 */
    const claim = (key, runId) => store.transaction(tx => {
      const before = structuredClone(tx.get(tasks[key].id))
      tx.update(before.id, { status: 'running', runId })
      m.transferTeamCollabRun(tx, before, runId)
    })
    const dump = () => JSON.stringify(new m.TaskStore(data).list())
    return { data, store, tasks, get, claim, dump, patchState, review, make, state: () => store.get(root.id).teamCollab }
  }
  const owner = task => task.delegateOwnerRunId ?? task.delegateSourceRunId
  const records = task => Object.fromEntries(task.dispatchLedger.records.map(r => [r.childTaskId, r]))

  {
    const f = fixture()
    const { tasks: t } = f
    f.patchState({ status: 'ready', verification: { planVersion: 2, runId: 'run-root', sha: 'f'.repeat(40), evidence: 'ok' },
      intents: [{ kind: 'integrate', planVersion: 2, ownerTaskId: t.b.id, ownerRunId: 'run-b', sourceTaskId: t.b1.id,
        sourceSha: 'c'.repeat(40), targetSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) }] })
    const before = f.state()
    const untouched = ['old', 'plain', 'a1', 'a2', 'b1'].map(key => JSON.stringify(f.get(key)))
    f.claim('root', 'run-root-2')
    for (const key of ['a', 'b', 'own']) {
      assert.equal(owner(f.get(key)), 'run-root-2', key)
      assert.equal(f.get(key).delegateSourceRunId, 'run-root')
      const record = records(f.get('root'))[t[key].id]
      assert.equal(record.ownerRunId, 'run-root-2')
      assert.equal(record.originRunId, 'run-root')
    }
    assert.equal(records(f.get('root'))[t.a.id].barrier.kind, 'integration_started')
    assert.equal(f.get('a').delegateDeliveredAt, 99)
    assert.equal(f.get('a').deliveryReview.reviewerRunId, 'run-root-2')
    assert.deepEqual(['old', 'plain', 'a1', 'a2', 'b1'].map(key => JSON.stringify(f.get(key))), untouched)
    const state = f.state()
    assert.equal(state.status, 'active')
    assert.equal(state.verification, undefined)
    assert.deepEqual(state.groups, before.groups)
    assert.deepEqual(state.intents, before.intents)
    assert.deepEqual(state.reviews.map(r => r.parentRunId), ['run-root-2', 'run-a', 'run-b'])
    assert.equal(m.currentReview(state, f.get('root'), f.get('a')).integratedSha, 'd'.repeat(40))
    const reloaded = new m.TaskStore(f.data)
    assert.equal(records(reloaded.get(t.root.id))[t.a.id].ownerRunId, 'run-root-2')
    assert.equal(reloaded.get(t.a.id).delegateOwnerRunId, 'run-root-2')
    banner('根换 run：直属子单、派单账、审核凭证同步，屏障与送达保留，ready 回 active，他组意图不拦')
  }
  {
    const f = fixture()
    const { tasks: t } = f
    const others = ['root', 'b', 'own', 'b1'].map(key => owner(f.get(key)))
    f.claim('a', 'run-a-2')
    for (const key of ['a1', 'a2']) {
      assert.equal(owner(f.get(key)), 'run-a-2')
      assert.equal(records(f.get('a'))[t[key].id].ownerRunId, 'run-a-2')
    }
    assert.deepEqual(['root', 'b', 'own', 'b1'].map(key => owner(f.get(key))), others)
    assert.equal(f.get('a1').delegateDeliveredAt, 99)
    assert.equal(f.get('a1').deliveryReview.reviewerRunId, 'run-a-2')
    assert.equal(m.currentReview(f.state(), f.get('a'), f.get('a1')).integratedSha, 'e'.repeat(40))
    assert.deepEqual(m.unresolvedChildren(f.state(), f.get('a'), f.store.list()).map(x => x.id), [t.a2.id])
    assert.deepEqual(f.state().reviews.map(r => r.parentRunId), ['run-root', 'run-a-2', 'run-b'])
    assert.equal(f.state().groups[1].blocker, '等接口')
    banner('队长换 run：本组已集成凭证仍有效，其他组和根归属不变，阻塞保留')
  }
  {
    const f = fixture()
    f.store.update(f.tasks.a1.id, { runId: 'run-a1-2' })
    f.claim('a', 'run-a-2')
    assert.equal(owner(f.get('a1')), 'run-a-2')
    assert.equal(f.get('a1').deliveryReview.reviewerRunId, 'run-a')
    assert.equal(f.state().reviews[1].parentRunId, 'run-a')
    assert.equal(m.currentReview(f.state(), f.get('a'), f.get('a1')), undefined)
    banner('子单已换 run 的失效审核不升级')
  }
  const rejects = (name, arrange, key, pattern) => {
    const f = fixture()
    arrange(f)
    const before = f.dump()
    assert.throws(() => f.claim(key, `run-${key}-2`), pattern, name)
    assert.equal(f.dump(), before, `${name}：认领与归属须整体回滚`)
    assert.equal(f.get(key).runId, `run-${key}`)
  }
  const intent = (ownerId, sourceId) => [{ kind: 'integrate', planVersion: 2, ownerTaskId: ownerId, ownerRunId: 'x',
    sourceTaskId: sourceId, sourceSha: 'c'.repeat(40), targetSha: 'a'.repeat(40), baseSha: 'b'.repeat(40) }]
  rejects('needs_check', f => f.patchState({ status: 'needs_check' }), 'root', /待人工核对/)
  rejects('delivered', f => f.patchState({ status: 'delivered' }), 'a', /已交付/)
  rejects('own intent', f => f.patchState({ intents: intent(f.tasks.a.id, f.tasks.a1.id) }), 'a', /意图/)
  rejects('source intent', f => f.patchState({ intents: intent(f.tasks.root.id, f.tasks.a.id) }), 'a', /意图/)
  rejects('wrong group', f => f.store.update(f.tasks.a2.id, {
    teamCollabRef: { ...f.get('a2').teamCollabRef, groupId: 'b' } }), 'a', /角色或分组/)
  rejects('stranded review', f => f.store.update(f.tasks.a1.id, { delegateOwnerRunId: 'someone-else' }), 'a', /审核凭证/)
  // 派单账 owner 与子单不一致。
  rejects('ledger mismatch', f => {
    const ledger = f.get('a').dispatchLedger
    f.store.update(f.tasks.a.id, { dispatchLedger: { ...ledger, records: ledger.records.map(r =>
      r.childTaskId === f.tasks.a2.id ? { ...r, ownerRunId: 'someone-else' } : r) } })
  }, 'a', /派单账归属/)
  rejects('isolated', f => f.store.update(f.tasks.a.id, { dispatchLedger:
    m.isolateDispatchRecord(f.get('a').dispatchLedger, { dispatchId: f.tasks.a2.dispatchId, reason: '核对', at: 9 }) }), 'a', /已隔离/)
  banner('待核对、已交付、本任务意图、错误分组、游离凭证、账目不符与隔离记录均抛错，真实事务连认领一起回滚')

  {
    // 第二个子单写入失败，第一个已写入的内容也须回滚。
    const f = fixture()
    const before = f.dump()
    assert.throws(() => f.store.transaction(tx => {
      const task = structuredClone(tx.get(f.tasks.a.id))
      tx.update(task.id, { status: 'running', runId: 'run-a-2' })
      let writes = 0
      m.transferTeamCollabRun({ get: tx.get, list: tx.list,
        update: (id, patch) => ++writes === 2 ? undefined : tx.update(id, patch) }, task, 'run-a-2')
    }), /未能保存/)
    assert.equal(f.dump(), before)
    banner('中途写入落空不留部分结果')
  }
  {
    const f = fixture()
    const snapshot = () => JSON.stringify([f.store.list().filter(x => x.parentTaskId), f.state()])
    // 首次认领、队员、旧计划队长、普通任务都不动任何归属或计划。
    const before = snapshot()
    f.store.transaction(tx => {
      const task = { ...tx.get(f.tasks.a.id), runId: undefined }
      m.transferTeamCollabRun(tx, task, 'run-first')
      m.transferTeamCollabRun({ get: () => assert.fail('普通任务不应读取'), list: () => assert.fail(), update: () => assert.fail() },
        { id: 'ordinary', runId: 'r1' }, 'r2')
      for (const [key, runId] of [['a1', 'run-a1-2'], ['old', 'run-old-2']]) {
        const prior = structuredClone(tx.get(f.tasks[key].id))
        tx.update(prior.id, { status: 'running', runId })
        m.transferTeamCollabRun({ get: tx.get, list: tx.list, update: () => assert.fail(`${key} 不应写入`) }, prior, runId)
        tx.update(prior.id, { status: prior.status, runId: prior.runId })
      }
    })
    assert.equal(snapshot(), before)
    banner('首次认领、普通任务、队员与旧计划任务无操作')
  }
  {
    const f = fixture()
    const { store, tasks: t } = f
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true })
    assert.equal(dead.status, 0)
    const executionOwner = { ...m.createExecutionOwner(), pid: dead.pid }
    for (const task of [t.root, t.b]) store.update(task.id, { executionOwner })
    const queued = f.make('queued', { parent: t.b, role: 'worker', groupId: 'b', status: 'queued' })
    store.update(queued.id, { runId: undefined })
    const liveOwner = m.createExecutionOwner()
    store.update(t.a2.id, { executionOwner: liveOwner })
    const plain = f.make('ordinary', { status: 'running' })
    store.update(plain.id, { executionOwner })
    const recovered = store.recoverDeadRuns('queued')
    assert.deepEqual(recovered.map(t => t.id).sort(), [t.root.id, t.b.id, plain.id].sort())
    assert.equal(store.get(plain.id).status, 'queued')
    assert.equal(store.get(plain.id).runId, undefined)
    assert.equal(f.get('a2').status, 'running')
    for (const key of ['root', 'b']) {
      assert.equal(f.get(key).status, 'failed')
      assert.equal(f.get(key).runId, t[key].runId)
    }
    const notices = []
    const recover = () => m.recoverTeamCollabIntents(store, task => notices.push(task.id), () => {})
    await recover()
    assert.equal(store.get(queued.id).status, 'cancelled')
    assert.equal(f.state().groups[1].blocker, '等接口')
    assert.equal(f.state().groups[0].status, 'integrated')
    await recover()
    assert.deepEqual(notices, [queued.id])
    const deps = { store, runner: { closeSession: async () => {} } }
    assert.equal((await m.requeueForFreshRun(deps, t.a.id, 'start')).ok, false)
    assert.equal((await m.requeueForFreshRun(deps, t.root.id, 'start')).ok, true)
    assert.equal(f.get('root').runId, t.root.runId)
    const claimed = store.claimRun(t.root.id, { status: 'queued', runId: t.root.runId }, 'next-root', liveOwner)
    assert.equal(claimed.runId, 'next-root')
    assert.equal(owner(f.get('a')), claimed.runId)
    assert.equal(f.state().groups[1].blocker, '等接口')
    assert.equal(m.currentReview(f.state(), claimed, f.get('a')).integratedSha, 'd'.repeat(40))
    banner('接管只重排普通任务，保留协作 run、阻塞与活 owner，未启动孤单取消，显式重跑迁移凭证')
  }
  console.log('smoke-team-collab-run-ownership: PASS')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}
process.exit(0)

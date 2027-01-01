import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-store-performance-'))
const outfile = path.join(temporary, 'store.cjs')
await build({
  stdin: {
    contents: "export { TaskStore } from './src/main/store'; export { EventLog } from './src/main/event-log'; export { IssueStore } from './src/main/issue-store'",
    resolveDir: root,
    loader: 'ts'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskStore, EventLog, IssueStore } = await import(pathToFileURL(outfile).href)
const dataDir = path.join(temporary, 'data')
const store = new TaskStore(dataDir)
const originalCount = EventLog.prototype.count
const stores = [store]
let countCalls = 0
EventLog.prototype.count = function (...args) {
  countCalls++
  return originalCount.apply(this, args)
}

try {
  const taskCount = 128
  const tasks = store.transaction((transaction) => Array.from({ length: taskCount }, (_unused, index) => {
    const task = transaction.create({ title: `Task ${index}`, prompt: 'test', workdir: temporary, backend: 'codex' })
    transaction.appendEvent(task.id, { ts: Date.now(), kind: 'text', text: 'seed' })
    return task
  }))
  const target = tasks[0]
  countCalls = 0
  assert.equal(store.get(target.id).eventCount, 1)
  assert.equal(countCalls, 1, 'single-task reads reconcile only the requested log')

  countCalls = 0
  const stagedTask = tasks[2]
  assert.equal(store.stagePendingEvents(stagedTask.id, 'performance-turn', 'performance-run', [
    { eventId: 'staged-event', ts: Date.now(), kind: 'text', text: 'staged' }
  ], {}), true)
  assert.equal(countCalls, 0, 'recovery staging keeps durability without unrelated log scans')
  const pendingDirectory = path.join(dataDir, 'tasks', stagedTask.id, 'pending-events')
  const pendingFiles = fs.readdirSync(pendingDirectory)
  assert.equal(pendingFiles.length, 1)
  const pending = JSON.parse(fs.readFileSync(path.join(pendingDirectory, pendingFiles[0]), 'utf8'))
  assert.equal(pending.events[0].eventId, 'staged-event')
  const recovered = new TaskStore(dataDir)
  stores.push(recovered)
  assert.equal(recovered.get(stagedTask.id).eventCount, 2)
  assert.deepEqual(fs.readdirSync(pendingDirectory), [])
  const recoveredAgain = new TaskStore(dataDir)
  stores.push(recoveredAgain)
  assert.equal(recoveredAgain.get(stagedTask.id).eventCount, 2, 'recovery replays staged events once')

  countCalls = 0
  const started = performance.now()
  for (let index = 0; index < 64; index++) {
    assert.ok(store.appendEvent(target.id, {
      eventId: `delta-${index}`, ts: Date.now(), kind: 'text', text: String(index)
    }))
  }
  const elapsed = performance.now() - started
  const appendCounts = countCalls
  // An unchanged file is answered by the identity cache, so the first append may need one count less.
  assert.ok(appendCounts <= 128, '64 appends count the target at most twice, never all 128 tasks')

  countCalls = 0
  store.transaction((transaction) => assert.equal(transaction.get(target.id).eventCount, 65))
  assert.equal(countCalls, 0, 'cached transactions skip the full count sweep (counts maintained incrementally)')

  const peer = new TaskStore(dataDir)
  stores.push(peer)
  const other = tasks[taskCount - 1]
  peer.update(other.id, { title: 'peer update' })
  peer.appendEvent(other.id, { ts: Date.now(), kind: 'text', text: 'peer append' })
  assert.equal(store.get(other.id).title, 'peer update')
  assert.equal(store.get(other.id).eventCount, 2)
  const batchTask = tasks[3]
  store.update(batchTask.id, { status: 'running', runId: 'old-run' })
  peer.update(batchTask.id, { status: 'running', runId: 'new-run' })
  const batchFile = path.join(dataDir, 'tasks', batchTask.id, 'events.jsonl')
  const beforeRejected = fs.readFileSync(batchFile)
  const batch = [
    { eventId: 'batch-one', ts: Date.now(), kind: 'text', text: 'first' },
    { eventId: 'batch-two', ts: Date.now(), kind: 'text', text: 'second' }
  ]
  const staleExpectation = { status: 'running', runId: 'old-run' }
  assert.equal(store.stagePendingEvents(batchTask.id, 'stale-turn', 'old-run', batch, staleExpectation), false)
  assert.deepEqual(store.appendEvents(batchTask.id, batch, staleExpectation), [])
  assert.deepEqual(fs.readFileSync(batchFile), beforeRejected)
  assert.equal(fs.existsSync(path.join(dataDir, 'tasks', batchTask.id, 'pending-events')), false)
  countCalls = 0
  assert.equal(store.appendEvents(batchTask.id, batch, { status: 'running', runId: 'new-run' }).length, 2)
  assert.ok(countCalls <= 2, 'batch append reconciles only the requested log')
  countCalls = 0
  assert.equal(store.list().find((task) => task.id === target.id).eventCount, 65)
  assert.equal(countCalls, 0, 'cached lists skip the full count sweep (single-task reads still reconcile on demand)')
  const restarted = new TaskStore(dataDir)
  stores.push(restarted)
  assert.equal(restarted.get(other.id).eventCount, 2)
  assert.equal(restarted.get(target.id).eventCount, 65)
  // 跨实例延迟索引窗口守护：对端纯 append（索引写延迟到 flush）期间，本进程 get()
  // 的单任务对账必须立即看到 JSONL 新值；对端 flush 落索引后，身份失效让 list() 也新鲜
  const peerDeferred = new TaskStore(dataDir)
  stores.push(peerDeferred)
  peerDeferred.appendEvent(other.id, { ts: Date.now(), kind: 'text', text: 'deferred append' })
  assert.equal(store.get(other.id).eventCount, 3, 'cross-instance deferred append reconciles on single-task read')
  peerDeferred.flush()
  assert.equal(store.list().find((task) => task.id === other.id).eventCount, 3, 'peer flush propagates through identity invalidation')

  // A peer commit reloads the whole index here, but only logs whose file changed are parsed again.
  {
    store.flush()
    const reader = new TaskStore(dataDir)
    stores.push(reader)
    assert.ok(reader.logs.size <= 32, 'the reader holds far fewer logs than tasks')
    const logOpens = []
    const openSync = fs.openSync
    fs.openSync = (file, ...args) => {
      if (args[0] === 'r' && String(file).endsWith('events.jsonl')) logOpens.push(path.basename(path.dirname(String(file))))
      return openSync(file, ...args)
    }
    const reloaded = () => { logOpens.length = 0; const list = reader.list(); return { opened: [...new Set(logOpens)], countOf: (id) => list.find((task) => task.id === id)?.eventCount } }
    try {
      peer.update(other.id, { title: 'peer commit without events' })
      const unchanged = reloaded()
      assert.equal(reader.get(other.id).title, 'peer commit without events')
      assert.deepEqual(unchanged.opened, [], 'a peer commit does not reread logs whose identity is unchanged')
      assert.equal(unchanged.countOf(target.id), 65)

      const [appended, truncated, replaced, removed] = tasks.slice(40, 44)
      for (const task of [truncated, replaced]) peer.appendEvents(task.id, [1, 2].map((ts) => ({ ts, kind: 'text', text: 'old-' + ts, eventId: task.id + ts })))
      peer.flush()
      reader.list()
      fs.appendFileSync(path.join(dataDir, 'tasks', appended.id, 'events.jsonl'), JSON.stringify({ seq: 2, ts: 1, kind: 'text', text: 'external' }) + '\n')
      assert.equal(peer.truncateEvents(truncated.id, 1), true)
      const replacedFile = path.join(dataDir, 'tasks', replaced.id, 'events.jsonl')
      const size = fs.statSync(replacedFile).size
      const line = (text) => JSON.stringify({ seq: 1, ts: 1, kind: 'text', text }) + '\n'
      fs.writeFileSync(replacedFile + '.new', line('x'.repeat(size - line('').length)))
      fs.renameSync(replacedFile + '.new', replacedFile)
      assert.equal(fs.statSync(replacedFile).size, size)
      peer.delete(removed.id)
      const changed = reloaded()
      assert.deepEqual(changed.opened.sort(), [appended.id, truncated.id, replaced.id].sort(), 'only logs that changed are read')
      assert.equal(changed.countOf(appended.id), 2, 'an external append is counted')
      assert.equal(changed.countOf(truncated.id), 1, 'a truncation is counted')
      assert.equal(changed.countOf(replaced.id), 1, 'a same-size replacement is counted')
      assert.equal(changed.countOf(removed.id), undefined, 'a deleted task is gone')
      assert.ok(reader.logs.size <= 32, 'the log cache keeps its limit')
    } finally { fs.openSync = openSync }
  }
  console.log(`PASS store-performance: ${taskCount} tasks; 64 appends use ${appendCounts} count calls instead of ${64 * (taskCount + 1)}; ${elapsed.toFixed(1)}ms; staging 0 scans; peer updates and restart counts preserved`)

  // A library shaped like a heavy real one: 700 tasks, 500 with an 80KB diff.
  // Timings are reported only; the assertions cover index size and write counts.
  {
    const largeDir = path.join(temporary, 'large')
    const index = path.join(largeDir, 'tasks', 'tasks.json')
    fs.mkdirSync(path.dirname(index), { recursive: true })
    const body = 'task prompt and report text '.repeat(180)
    const diffOf = (id) => `diff --git a/${id} b/${id}\n` + `+const value = "${id}"\n`.repeat(Math.ceil(80_000 / (id.length + 18)))
    const seeded = Array.from({ length: 700 }, (_unused, position) => {
      const id = 't_large_' + position
      return { id, title: id, prompt: body, workdir: temporary, backend: 'codex', issueId: 'iss_' + id, runId: 'run_' + position, status: 'done',
        createdAt: position + 1, startedAt: position + 1, endedAt: position + 2, result: body, eventCount: 0, ...(position < 500 ? { gitDiff: diffOf(id) } : {}) }
    })
    fs.writeFileSync(index, JSON.stringify({ schemaVersion: 1, tasks: seeded }))
    const legacyBytes = fs.statSync(index).size
    const large = new TaskStore(largeDir)
    stores.push(large)
    const issues = new IssueStore(largeDir, { taskDocument: () => large.documentForProjection(), noteTaskIndexWritten: () => large.noteIndexWrittenExternally() })
    const rename = fs.renameSync
    let publishes = 0
    fs.renameSync = (from, to) => { if (to === index) publishes++; return rename(from, to) }
    const measure = (action, expectedPublishes) => {
      const samples = Array.from({ length: 7 }, (_unused, round) => {
        const prepared = action(round)
        const before = publishes
        const at = performance.now()
        prepared()
        const duration = performance.now() - at
        assert.equal(publishes - before, expectedPublishes)
        return duration
      }).sort((a, b) => a - b)
      return samples[3].toFixed(1) + 'ms'
    }
    try {
      // A process without the background migration moves only a few old bodies per write.
      const inline = () => JSON.parse(fs.readFileSync(index, 'utf8')).tasks.filter((task) => task.gitDiff).length
      let syncBodies = 0
      const write = fs.writeFileSync
      fs.writeFileSync = (file, ...args) => { if (String(file).includes('git-diff-')) syncBodies++; return write(file, ...args) }
      try {
        large.update('t_large_699', { title: 'first write' })
        assert.ok(syncBodies < 100 && inline() === 500 - syncBodies, `one write moves a few old diffs, not ${syncBodies}`)
      } finally { fs.writeFileSync = write }
      publishes = 0
      const { monitorEventLoopDelay } = await import('node:perf_hooks')
      const delay = monitorEventLoopDelay({ resolution: 5 })
      const migrationStarted = performance.now()
      delay.enable()
      await large.externalizeDiffs()
      delay.disable()
      const migration = `${(performance.now() - migrationStarted).toFixed(0)}ms, longest block ${(delay.max / 1e6).toFixed(0)}ms`
      assert.equal(publishes, 1, 'the background migration publishes the index once')
      assert.equal(inline(), 0, 'every large diff leaves the index')
      assert.ok(fs.statSync(index).size < legacyBytes / 3, 'the index shrinks to task metadata')
      issues.sync(large.list())
      const update = measure((round) => () => large.update('t_large_600', { title: 'update ' + round }), 1)
      issues.sync(large.list())
      const flush = measure((round) => {
        large.appendEvent('t_large_601', { ts: Date.now(), kind: 'status', text: 'event ' + round })
        return () => large.flush()
      }, 1)
      const receipt = measure((round) => {
        large.update('t_large_602', { status: 'done', runId: 'receipt-' + round, result: 'result ' + round, gitDiff: diffOf('receipt-' + round) })
        return () => issues.syncTaskEventually(large.get('t_large_602'))
      }, 1)
      const plain = measure((round) => {
        large.update('t_large_603', { status: 'queued', title: 'plain ' + round })
        return () => issues.syncTaskEventually(large.get('t_large_603'))
      }, 0)
      const reopened = new TaskStore(largeDir)
      stores.push(reopened)
      assert.ok(seeded.slice(0, 500).every((task) => reopened.get(task.id).gitDiff === task.gitDiff), 'every migrated diff is intact')
      console.log(`INFO store-performance: index ${(legacyBytes / 1e6).toFixed(1)}MB -> ${(fs.statSync(index).size / 1e6).toFixed(1)}MB; background migration ${migration}; first write moved ${syncBodies}; median update ${update}, flush after append ${flush}, issue sync ${plain}, issue sync with receipt ${receipt}`)
    } finally {
      fs.renameSync = rename
      issues.close()
    }
  }
} finally {
  EventLog.prototype.count = originalCount
  for (const current of stores) current.flush()
  fs.rmSync(temporary, { recursive: true, force: true })
}

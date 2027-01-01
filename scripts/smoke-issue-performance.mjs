import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-issue-performance-'))
const bundle = path.join(tempRoot, 'issue-store.cjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let store

try {
  await build({
    stdin: { contents: "export { IssueStore } from './src/main/issue-store'; export { TaskStore } from './src/main/store'", resolveDir: root, loader: 'ts' },
    external: ['electron'],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent'
  })

  const { IssueStore, TaskStore } = await import(pathToFileURL(bundle).href)
  const sampleCount = 2000
  const roots = Array.from({ length: sampleCount / 2 }, (_, index) => ({
    id: `root-${index}`,
    title: `Root ${index}`,
    prompt: `Root prompt ${index}`,
    workdir: '',
    backend: 'fake',
    status: 'done',
    createdAt: 1000 + index,
    startedAt: 1100 + index,
    endedAt: 1200 + index,
    eventCount: 2,
    issueId: `iss-root-${index}`,
    runId: `run-root-${index}`,
    result: `Root report ${index}`
  }))
  const children = roots.map((parent, index) => ({
    id: `child-${index}`,
    title: `Child ${index}`,
    prompt: `Child prompt ${index}`,
    workdir: '',
    backend: 'fake',
    status: 'done',
    createdAt: 3000 + index,
    startedAt: 3100 + index,
    endedAt: 3200 + index,
    eventCount: 2,
    issueId: `iss-child-${index}`,
    parentTaskId: parent.id,
    runId: `run-child-${index}`,
    result: `Child report ${index}`
  }))
  const tasks = [...roots, ...children]
  store = new IssueStore(path.join(tempRoot, 'data'))

  const originalFind = Array.prototype.find
  const originalFilter = Array.prototype.filter
  const originalMapGet = Map.prototype.get
  let arrayPredicateVisits = 0
  let indexedLookups = 0
  Array.prototype.find = function (predicate, thisArg) {
    return originalFind.call(this, function (...args) {
      arrayPredicateVisits++
      return predicate.apply(thisArg, args)
    })
  }
  Array.prototype.filter = function (predicate, thisArg) {
    return originalFilter.call(this, function (...args) {
      arrayPredicateVisits++
      return predicate.apply(thisArg, args)
    })
  }
  Map.prototype.get = function (key) {
    indexedLookups++
    return originalMapGet.call(this, key)
  }

  const startedAt = performance.now()
  try {
    store.sync(tasks)
  } finally {
    Array.prototype.find = originalFind
    Array.prototype.filter = originalFilter
    Map.prototype.get = originalMapGet
  }
  const elapsedMs = performance.now() - startedAt

  const issues = store.list()
  const linkedChildren = issues.filter((issue) => issue.parentIssueId).length
  assert.equal(issues.length, sampleCount)
  assert.equal(store.runs('iss-root-0').length, 1)
  assert.equal(store.comments('iss-child-0').length, 1)
  assert.equal(linkedChildren, sampleCount / 2)
  assert.equal(arrayPredicateVisits, 0, 'projection hot path should not scan entity arrays with find/filter')
  assert.ok(indexedLookups <= sampleCount * 25, `expected linear indexed lookups, got ${indexedLookups}`)

  // The projection works on per-record copies. A failed write must leave the
  // in-memory records untouched, and the retry must then project everything.
  const snapshot = () => JSON.stringify([store.list(), store.runs('iss-root-0'), store.comments('iss-root-0')])
  const committed = snapshot()
  const indexFile = path.join(tempRoot, 'data', 'issues', 'index.json')
  const changed = tasks.map((task) => ({ ...task, title: task.title + ' changed', result: task.result + ' changed', usage: { totalTokens: 1 } }))
  const rename = fs.renameSync
  try {
    fs.renameSync = (from, to) => {
      if (to === indexFile) throw Object.assign(new Error('injected projection failure'), { code: 'EIO' })
      return rename(from, to)
    }
    assert.throws(() => store.sync(changed), /injected projection failure/)
  } finally { fs.renameSync = rename }
  assert.equal(snapshot(), committed, 'a failed projection write keeps the in-memory records')
  store.sync(changed)
  assert.equal(store.get('iss-root-0').title, 'Root 0 changed')
  assert.equal(store.comments('iss-root-0')[0].content, 'Root report 0 changed', 'the retry projects the same change')

  // Run counters can be rebuilt from the task index and JSONL, so a change that touches
  // nothing else must not rewrite the whole Issue index.
  {
    const scenario = (name) => {
      const dir = path.join(tempRoot, name)
      const file = path.join(dir, 'issues', 'index.json')
      const index = path.join(dir, 'tasks', 'tasks.json')
      const tasks = new TaskStore(dir)
      const issues = new IssueStore(dir, { taskDocument: () => tasks.documentForProjection(), noteTaskIndexWritten: () => tasks.noteIndexWrittenExternally() })
      const open = (title) => {
        const task = tasks.create({ title, prompt: title, workdir: '', backend: 'fake' })
        tasks.update(task.id, { status: 'running', runId: 'run-' + title, startedAt: Date.now() })
        issues.syncEventually(tasks.list())
        return task.id
      }
      // Each step commits the task index, so every sync sees a new document.
      const emit = (id, usage) => {
        tasks.appendEvent(id, { ts: Date.now(), kind: 'status', text: 'step' })
        if (usage) tasks.update(id, { usage: { totalTokens: usage } })
        else tasks.flush()
        issues.syncTaskEventually(tasks.get(id))
      }
      const onDisk = (id) => JSON.parse(fs.readFileSync(file, 'utf8')).runs.find((run) => run.taskId === id)
      return { dir, file, index, tasks, issues, open, emit, onDisk }
    }
    const order = []
    let watched = []
    const realRename = fs.renameSync
    fs.renameSync = (from, to) => { if (watched.includes(to)) order.push(path.basename(path.dirname(to))); return realRename(from, to) }
    const writes = (action) => { order.length = 0; action(); return [...order] }
    try {
      {
        const { file, tasks, issues, open, emit, onDisk } = scenario('counters')
        const id = open('counting'), other = open('other')
        watched = [file]
        const updatedAt = issues.get('iss_' + id).updatedAt
        assert.deepEqual(writes(() => { for (let step = 1; step <= 6; step++) emit(id, step % 2 ? step * 10 : 0) }), [], 'counter-only changes do not write the Issue index')
        assert.equal(issues.runForTask(id).transcriptEventCount, 6, 'readers see the new count at once')
        assert.equal(issues.runs('iss_' + id)[0].usage.totalTokens, 50, 'readers see the running usage at once')
        assert.equal(issues.get('iss_' + id).updatedAt, updatedAt, 'counters do not touch updatedAt')
        assert.equal(onDisk(id).transcriptEventCount, 0)
        order.length = 0
        await sleep(5300)
        assert.deepEqual(order, ['issues'], 'the merged write happens once')
        assert.deepEqual([onDisk(id).transcriptEventCount, onDisk(id).usage.totalTokens], [6, 50], 'the merged write has the latest values')
        emit(id)
        emit(other)
        assert.equal(onDisk(other).transcriptEventCount, 0)
        assert.deepEqual(writes(() => { tasks.update(id, { status: 'done', endedAt: Date.now(), result: 'finished', usage: { totalTokens: 99 } }); issues.syncTaskEventually(tasks.get(id)) }), ['issues'], 'finishing a run writes at once')
        assert.deepEqual([onDisk(id).status, onDisk(id).usage.totalTokens, onDisk(id).transcriptEventCount, onDisk(other).transcriptEventCount], ['completed', 99, 7, 1], 'the immediate write carries the deferred counters along')
        emit(other)
        assert.deepEqual(writes(() => issues.addComment('iss_' + other, 'note')), ['issues'], 'a comment writes at once')
        assert.equal(onDisk(other).transcriptEventCount, 2)
        emit(other)
        assert.deepEqual(writes(() => issues.updateMetadata('iss_' + other, { priority: 'high' })), ['issues'], 'an edit writes at once')
        assert.equal(onDisk(other).transcriptEventCount, 3)
        emit(other)
        // A failing merged write keeps the counters; close reports it instead of throwing.
        const failing = fs.renameSync, error = console.error
        let reported = 0
        fs.renameSync = (from, to) => { if (to === file) throw Object.assign(new Error('injected counter failure'), { code: 'EIO' }); return failing(from, to) }
        console.error = () => { reported++ }
        try { issues.close() } finally { fs.renameSync = failing; console.error = error }
        assert.equal(reported, 1)
        assert.equal(issues.runForTask(other).transcriptEventCount, 4)
        assert.deepEqual(writes(() => issues.close()), ['issues'], 'close writes what is still deferred')
        assert.equal(onDisk(other).transcriptEventCount, 4)
        assert.deepEqual(writes(() => issues.close()), [], 'a clean close writes nothing')
        tasks.flush()
      }
      {
        // The terminal receipt may only be cleared after the Issue index holds everything it covers.
        const { file, index, tasks, issues, open, emit, onDisk } = scenario('receipts')
        const id = open('receipt'), other = open('receipt-other')
        emit(other)
        tasks.update(id, { status: 'done', endedAt: Date.now(), result: 'done' })
        watched = [file, index]
        assert.deepEqual(writes(() => issues.syncTaskEventually(tasks.get(id))), ['issues', 'tasks'], 'the Issue commit precedes the acknowledgement')
        // A rerun drops the finished run from startup projection, so its count must not wait in memory.
        assert.deepEqual(writes(() => emit(id)).filter((name) => name === 'issues'), ['issues'], 'a late event of a finished run writes at once')
        assert.equal(onDisk(id).transcriptEventCount, 1)
        emit(other)
        assert.equal(onDisk(other).transcriptEventCount, 1)
        tasks.update(id, { title: 'receipt' })
        assert.ok(JSON.parse(fs.readFileSync(index, 'utf8')).pendingIssueProjections.length)
        assert.deepEqual(writes(() => issues.syncTaskEventually(tasks.get(id))), ['issues', 'tasks'], 'deferred counters are written before a receipt is cleared')
        assert.deepEqual([onDisk(id).transcriptEventCount, onDisk(other).transcriptEventCount], [1, 2])
        issues.close()
        tasks.flush()
      }
      {
        // Another process rewrites the Issue index while counters are only in memory.
        const { dir, file, tasks, issues, open, emit, onDisk } = scenario('counter-peer')
        const kept = open('kept'), newer = open('newer'), ended = open('ended'), removed = open('removed')
        for (const id of [kept, newer, ended, removed]) emit(id)
        const peer = new IssueStore(dir)
        assert.ok(peer.addComment('iss_' + kept, 'from the peer'))
        peer.deleteIssue('iss_' + removed)
        const document = JSON.parse(fs.readFileSync(file, 'utf8'))
        document.runs.find((run) => run.taskId === newer).transcriptEventCount = 5
        Object.assign(document.runs.find((run) => run.taskId === ended), { status: 'completed', transcriptEventCount: 9 })
        fs.writeFileSync(file + '.new', JSON.stringify(document))
        realRename(file + '.new', file)
        assert.equal(issues.comments('iss_' + kept).length, 1, 'the peer comment is visible')
        assert.equal(issues.runForTask(kept).transcriptEventCount, 1, 'the deferred counter survives the reload')
        assert.equal(issues.runForTask(newer).transcriptEventCount, 5, 'a newer counter from the peer is not rolled back')
        assert.deepEqual([issues.runForTask(ended).status, issues.runForTask(ended).transcriptEventCount], ['completed', 9], 'a run the peer finished is not reopened')
        assert.equal(issues.get('iss_' + removed), undefined)
        peer.addComment('iss_' + newer, 'second comment')
        issues.close()
        const final = JSON.parse(fs.readFileSync(file, 'utf8'))
        assert.deepEqual(final.comments.map((comment) => comment.content).sort(), ['from the peer', 'second comment'], 'the merged write keeps both peer comments')
        assert.ok(!final.issues.some((issue) => issue.id === 'iss_' + removed) && !onDisk(removed), 'a deleted Issue stays deleted')
        assert.deepEqual([kept, newer].map((id) => onDisk(id).transcriptEventCount), [1, 5])
        peer.close()
        // After a conflict the next projection recomputes from the tasks even if they did not change.
        const again = new IssueStore(dir, { taskDocument: () => tasks.documentForProjection(), noteTaskIndexWritten: () => tasks.noteIndexWrittenExternally() })
        again.syncEventually(tasks.list())
        assert.equal(again.runForTask(newer).transcriptEventCount, 1, 'the task log has the final say')
        tasks.appendEvent(newer, { ts: Date.now(), kind: 'status', text: 'step' })
        tasks.flush()
        again.syncEventually(tasks.list())
        const conflicting = JSON.parse(fs.readFileSync(file, 'utf8'))
        conflicting.runs.find((run) => run.taskId === newer).transcriptEventCount = 8
        fs.writeFileSync(file + '.new', JSON.stringify(conflicting))
        realRename(file + '.new', file)
        assert.equal(again.runForTask(newer).transcriptEventCount, 8)
        again.syncEventually(tasks.list())
        assert.equal(again.runForTask(newer).transcriptEventCount, 2, 'a conflict noticed by a read is settled by the next projection')
        again.close()
        tasks.flush()
      }
      {
        // Exit without close: only the JSONL has the last events.
        const { dir, tasks, issues, open, emit, onDisk } = scenario('counter-crash')
        const id = open('crash')
        open('crash-other') // the second projection of a new library always writes its one-time repair flag
        emit(id, 7)
        tasks.appendEvent(id, { ts: Date.now(), kind: 'status', text: 'never flushed' })
        assert.equal(onDisk(id).transcriptEventCount, 0)
        const restarted = new TaskStore(dir)
        const reopened = new IssueStore(dir, { taskDocument: () => restarted.documentForProjection(), noteTaskIndexWritten: () => restarted.noteIndexWrittenExternally() })
        reopened.syncEventually(restarted.list())
        assert.deepEqual([reopened.runForTask(id).transcriptEventCount, reopened.runForTask(id).usage.totalTokens], [2, 7], 'a restart rebuilds the counters')
        reopened.close()
        assert.equal(onDisk(id).transcriptEventCount, 2)
        issues.close()
        assert.equal(onDisk(id).transcriptEventCount, 2, 'the stale instance does not write its older counter back')
        for (const current of [tasks, restarted]) current.flush()
      }
      {
        // Counters of a finished run are results, not running counters.
        const dir = path.join(tempRoot, 'counter-final')
        const issues = new IssueStore(dir)
        const task = { ...roots[0], usage: { totalTokens: 1 } }
        issues.sync([task])
        issues.sync([task, roots[1]])
        watched = [path.join(dir, 'issues', 'index.json')]
        assert.deepEqual(writes(() => issues.sync([{ ...task, eventCount: 3 }, roots[1]])), ['issues'], 'the final count writes at once')
        assert.deepEqual(writes(() => issues.sync([{ ...task, eventCount: 3, usage: { totalTokens: 2 } }, roots[1]])), ['issues'], 'final usage writes at once')
        issues.close()
      }
    } finally { fs.renameSync = realRename }
    console.log('PASS run counters: deferred writes, immediate writes, receipts, peer writes and crash recovery')
  }

  console.log(`PASS ${sampleCount} tasks: ${arrayPredicateVisits} find/filter predicate visits, ${indexedLookups} Map.get lookups, ${linkedChildren} parent links, ${elapsedMs.toFixed(1)} ms`)
} finally {
  store?.close()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}

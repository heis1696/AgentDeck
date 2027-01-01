// Event log persistence smoke: append durability, batched snapshots, recovery.
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const root = path.resolve(import.meta.dirname, '..')
// stage6 also starts this fixture through smoke-event-log-slow-probe.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-event-log-'))
const outfile = path.join(tmp, 'smoke-event-log-store.cjs')
const logOutfile = path.join(tmp, 'smoke-event-log.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/store.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
await build({
  entryPoints: [path.join(root, 'src/main/event-log.ts')],
  outfile: logOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const { TaskStore } = await import(pathToFileURL(outfile).href)
const { EventLog, UnsupportedTaskEventVersionError, migrateTaskEvent } = await import(pathToFileURL(logOutfile).href)

const store = new TaskStore(tmp)
const task = store.create({ title: 'event log', prompt: 'test', workdir: '', backend: 'fake' })

for (let i = 0; i < 3; i++) store.appendEvent(task.id, { ts: Date.now(), kind: 'text', text: `chunk-${i}` })

const eventFile = path.join(tmp, 'tasks', task.id, 'events.jsonl')
const taskFile = path.join(tmp, 'tasks', task.id, 'task.json')
const events = fs.readFileSync(eventFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
if (events.length !== 3 || events.map((event) => event.seq).join(',') !== '1,2,3') throw new Error('events are not appended with monotonic seq')

// A fresh store must recover eventCount from the durable JSONL even before the
// original process has flushed its delayed task snapshot.
const recovered = new TaskStore(tmp).get(task.id)
if (recovered?.eventCount !== 3) throw new Error(`eventCount recovery failed: ${recovered?.eventCount}`)

store.flush()
const saved = JSON.parse(fs.readFileSync(taskFile, 'utf8'))
if (saved.eventCount !== 3) throw new Error(`batched snapshot flush failed: ${saved.eventCount}`)
if (store.readEvents(task.id, 1).length !== 2) throw new Error('incremental event read failed')
if (!store.truncateEvents(task.id, 1)) throw new Error('event truncation failed')
store.appendEvent(task.id, { ts: Date.now(), kind: 'text', text: 'after-truncate' })
const afterTruncate = store.readEvents(task.id, 1)
if (afterTruncate.length !== 1 || afterTruncate[0].seq !== 2) throw new Error('offset index was not rebuilt after truncation')

// Failed snapshot/index writes must remain pending until a later flush succeeds.
const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-store-retry-'))
const retryStore = new TaskStore(retryDir)
const retryTask = retryStore.create({ title: 'retry', prompt: 'test', workdir: '', backend: 'fake' })
const retryIndex = path.join(retryDir, 'tasks', 'tasks.json')
const retrySnapshot = path.join(retryDir, 'tasks', retryTask.id, 'task.json')
const injectedError = () => Object.assign(new Error('injected persistence failure'), { code: 'EIO' })
const realWrite = fs.writeFileSync
const realRename = fs.renameSync
const realOpen = fs.openSync
const realSync = fs.fsyncSync
const faultTargets = ['snapshot', 'index-write', 'index-sync', 'index-rename']
for (const target of faultTargets) {
  retryStore.appendEvent(retryTask.id, { ts: Date.now(), kind: 'status', text: target })
  const count = retryStore.get(retryTask.id).eventCount
  const opened = new Map()
  const temporaryOf = (file, targetFile) => typeof file === 'string' && file.startsWith(targetFile + '.') && file.endsWith('.tmp')
  try {
    fs.writeFileSync = (file, ...args) => {
      if ((target === 'snapshot' && temporaryOf(file, retrySnapshot)) || (target === 'index-write' && temporaryOf(file, retryIndex))) throw injectedError()
      return realWrite(file, ...args)
    }
    fs.openSync = (file, ...args) => { const fd = realOpen(file, ...args); opened.set(fd, file); return fd }
    fs.fsyncSync = (fd) => { if (target === 'index-sync' && temporaryOf(opened.get(fd), retryIndex)) throw injectedError(); return realSync(fd) }
    fs.renameSync = (from, to) => {
      if (target === 'index-rename' && to === retryIndex) throw injectedError()
      return realRename(from, to)
    }
    assert.throws(() => retryStore.flush(), /injected persistence failure/, `${target}: explicit flush reports the error`)
    assert.equal(JSON.parse(fs.readFileSync(retryIndex, 'utf8')).tasks[0].eventCount, target === 'snapshot' ? count : count - 1, `${target}: authoritative index remains readable`)
  } finally {
    fs.writeFileSync = realWrite
    fs.renameSync = realRename
    fs.openSync = realOpen
    fs.fsyncSync = realSync
  }
  const deadline = Date.now() + 3000
  // flush publishes the snapshot before the index, so wait for both files.
  const persisted = () => JSON.parse(fs.readFileSync(retrySnapshot, 'utf8')).eventCount === count
    && JSON.parse(fs.readFileSync(retryIndex, 'utf8')).tasks[0].eventCount === count
  while (!persisted() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(JSON.parse(fs.readFileSync(retryIndex, 'utf8')).tasks[0].eventCount, count, `${target}: retry persists the index`)
  assert.equal(JSON.parse(fs.readFileSync(retrySnapshot, 'utf8')).eventCount, count, `${target}: explicit flush failure retains its automatic retry`)
}

// A committed update leaves its snapshot registered on disk until the next index
// write. When the explicit flush that clears it fails, the durable queue must
// survive even though the memory queue is already empty.
retryStore.appendEvent(retryTask.id, { ts: Date.now(), kind: 'status', text: 'ack retry' })
let indexReplacements = 0
try {
  fs.renameSync = (from, to) => {
    if (to === retryIndex) indexReplacements++
    return realRename(from, to)
  }
  retryStore.update(retryTask.id, { title: 'ack retry' })
  assert.equal(indexReplacements, 1, 'one update publishes the index once')
  fs.renameSync = (from, to) => {
    if (to === retryIndex && ++indexReplacements === 2) throw injectedError()
    return realRename(from, to)
  }
  assert.throws(() => retryStore.flush(), /injected persistence failure/)
  assert.equal(indexReplacements, 2, 'fault targets the acknowledgement replacement')
  assert.ok(JSON.parse(fs.readFileSync(retryIndex, 'utf8')).pendingTaskSnapshots.includes(retryTask.id), 'failed acknowledgement retains durable work')
  assert.equal(JSON.parse(fs.readFileSync(retrySnapshot, 'utf8')).eventCount, faultTargets.length + 1, 'snapshot already succeeded before acknowledgement failed')
} finally { fs.renameSync = realRename }
const ackDeadline = Date.now() + 3000
while (JSON.parse(fs.readFileSync(retryIndex, 'utf8')).pendingTaskSnapshots?.length && Date.now() < ackDeadline) {
  await new Promise((resolve) => setTimeout(resolve, 20))
}
assert.equal(JSON.parse(fs.readFileSync(retryIndex, 'utf8')).pendingTaskSnapshots, undefined, 'automatic retry acknowledges completed work')

// An asynchronous failure must be reported and retried without an uncaught exception.
const flushErrors = []
const realConsoleError = console.error
let failingRenames = 2
try {
  console.error = (...args) => flushErrors.push(args)
  fs.renameSync = (from, to) => {
    if (to === retryIndex && failingRenames-- > 0) throw injectedError()
    return realRename(from, to)
  }
  retryStore.appendEvent(retryTask.id, { ts: Date.now(), kind: 'status', text: 'background retry' })
  // Event-only index writes are merged for 5s; leave room for two retries after that.
  const deadline = Date.now() + 10000
  while (JSON.parse(fs.readFileSync(retryIndex, 'utf8')).tasks[0].eventCount !== faultTargets.length + 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(JSON.parse(fs.readFileSync(retryIndex, 'utf8')).tasks[0].eventCount, faultTargets.length + 2, 'background flush recovers after repeated failures')
  assert.equal(flushErrors.length, 2, 'background failures are reported')
} finally {
  fs.writeFileSync = realWrite
  fs.renameSync = realRename
  console.error = realConsoleError
  retryStore.flush()
}
console.log('✓ snapshot/index failures preserve pending writes and background flush retries safely')

// A future event schema must fail closed through TaskStore as well, rather than
// being swallowed while reconciling the task snapshot on restart.
fs.appendFileSync(eventFile, JSON.stringify({ seq: 99, ts: 1, v: 99, kind: 'final', text: 'future' }) + '\n')
let taskStoreFutureRejected = false
try {
  new TaskStore(tmp)
} catch (error) {
  taskStoreFutureRejected = /Unsupported task event schema version/.test(String(error))
}
if (!taskStoreFutureRejected) throw new Error('TaskStore silently accepted a future event version')
fs.writeFileSync(eventFile, fs.readFileSync(eventFile, 'utf8').split('\n').filter((line) => !line.includes('"v":99')).filter(Boolean).join('\n') + '\n')

// Stage 6 contract: version normalization, live-only classification,
// idempotent at-least-once append, and torn-tail recovery.
const directFile = path.join(tmp, 'direct-events.jsonl')
const direct = new EventLog(directFile)
const first = direct.append({ ts: 1, kind: 'status', text: 'one', eventId: 'evt-1' })
if (!first || first.seq !== 1 || first.v !== 1 || first.durability !== 'durable') throw new Error('new events were not normalized to durable v1')
const duplicate = direct.append({ ts: 1, kind: 'status', text: 'one', eventId: 'evt-1' })
if (!duplicate || duplicate.seq !== first.seq || direct.count() !== 1) throw new Error('duplicate eventId was not idempotent')
const taskEvent = store.appendEvent(task.id, { ts: 10, kind: 'status', text: 'idempotent', eventId: 'task-idem' })
const taskDuplicate = store.appendEvent(task.id, { ts: 10, kind: 'status', text: 'idempotent', eventId: 'task-idem' })
const duplicateTask = store.get(task.id)
if (!taskEvent || !taskDuplicate || taskDuplicate.seq !== taskEvent.seq || duplicateTask?.eventCount !== 3) throw new Error(`duplicate event inflated task eventCount: ${duplicateTask?.eventCount}`)
const directLive = direct.append({ ts: 2, kind: 'text', type: 'text.delta', text: 'fragment', eventId: 'live-1' })
if (!directLive || directLive.durability !== 'live' || Number.isInteger(directLive.seq) || direct.count() !== 1 || direct.read().length !== 1) throw new Error('live-only event crossed durable replay boundary')
const final = direct.append({ ts: 3, kind: 'final', type: 'text.ended', text: 'done', eventId: 'evt-final' })
if (!final || final.seq !== 2 || direct.count() !== 2) throw new Error('durable sequence was consumed by live event')
fs.appendFileSync(directFile, '{"seq":999,"kind":"status"')
const recoveredDirect = new EventLog(directFile)
const afterTornTail = recoveredDirect.append({ ts: 4, kind: 'status', text: 'after crash' })
if (!afterTornTail || afterTornTail.seq !== 3) throw new Error('torn tail was not truncated before append')
if (recoveredDirect.read().map((event) => event.seq).join(',') !== '1,2,3') throw new Error('recovered durable sequence diverged')
const directReplay = recoveredDirect.verifyReplay(recoveredDirect.read().map((event) => ({ seq: event.seq, ts: event.ts, kind: event.kind, text: event.text, eventId: event.eventId, type: event.type })))
if (!directReplay.ok) throw new Error('legacy replay candidate did not normalize to current event schema')
const batch = new EventLog(path.join(tmp, 'batch-events.jsonl'))
const batched = batch.appendBatch([
  { ts: 1, kind: 'status', text: 'batch-1', eventId: 'batch-1', durable: { aggregate: 'task', seq: 99, version: 1 } },
  { ts: 2, kind: 'status', text: 'batch-2', eventId: 'batch-2' }
])
if (batched.length !== 2 || batched[0].seq !== 1 || batched[0].durable?.seq !== 1 || batched[1].seq !== 2 || batched[1].durable?.seq !== 2) throw new Error('appendBatch durable sequence metadata diverged')
const migratedUnknown = migrateTaskEvent({ seq: 1, ts: 1, kind: 'future.provider.event', text: 'kept' })
if (!migratedUnknown || migratedUnknown.kind !== 'raw' || migratedUnknown.rawKind !== 'future.provider.event') throw new Error('unknown event kind was not compatibility-normalized')

const noNewlineFile = path.join(tmp, 'legacy-no-newline.jsonl')
fs.writeFileSync(noNewlineFile, JSON.stringify({ seq: 1, ts: 1, kind: 'status', text: 'complete line' }))
const noNewlineLog = new EventLog(noNewlineFile)
if (noNewlineLog.read().length !== 1 || noNewlineLog.append({ ts: 2, kind: 'status', text: 'next' })?.seq !== 2) throw new Error('valid no-newline legacy event was discarded')

// Memory-resident reads: the index caches parsed durable events, so a second
// read must serve from memory instead of re-reading the whole file per event
// (the pathology that made a 1.86MB log take 5s per events.read). Structural
// evidence: count file-open syscalls, never wall-clock timing.
{
  const bigFile = path.join(tmp, 'big-events.jsonl')
  fs.writeFileSync(bigFile, Array.from({ length: 3000 }, (_, i) => JSON.stringify({ seq: i + 1, ts: 1, kind: 'status', text: `event-${i}` })).join('\n') + '\n')
  const realReadFileSync = fs.readFileSync
  const realOpenSync = fs.openSync
  let fileOpens = 0
  fs.readFileSync = (...args) => { fileOpens++; return realReadFileSync(...args) }
  fs.openSync = (...args) => { fileOpens++; return realOpenSync(...args) }
  try {
    const big = new EventLog(bigFile)
    const first = big.read()
    const opensAfterFirstRead = fileOpens
    if (first.length !== 3000 || first[2999].seq !== 3000) throw new Error(`large log first read incomplete: ${first.length}`)
    const secondPage = big.read(1500, 500)
    if (secondPage.length !== 500 || secondPage[0].seq !== 1501 || secondPage[499].seq !== 2000) throw new Error('large log second page returned wrong slice')
    if (big.read().length !== 3000) throw new Error('large log full second read incomplete')
    if (fileOpens !== opensAfterFirstRead) throw new Error(`subsequent reads re-opened the file ${fileOpens - opensAfterFirstRead} times instead of serving memory`)
  } finally {
    fs.readFileSync = realReadFileSync
    fs.openSync = realOpenSync
  }
}

// Freshness: an external writer appending behind a live instance's back must
// be folded in by the watermark check, so the next append continues after the
// external seq instead of reallocating it (the duplicate-3611/3613 mode).
{
  const extFile = path.join(tmp, 'freshness-events.jsonl')
  const mine = new EventLog(extFile)
  if (mine.append({ ts: 1, kind: 'status', text: 'mine-1', eventId: 'fresh-1' })?.seq !== 1) throw new Error('freshness setup append failed')
  const other = new EventLog(extFile)
  if (other.append({ ts: 2, kind: 'status', text: 'external', eventId: 'fresh-2' })?.seq !== 2) throw new Error('external writer did not observe seq 1')
  const seen = mine.read()
  if (seen.length !== 2 || seen[1].eventId !== 'fresh-2') throw new Error('stale instance missed externally appended events on read')
  const next = mine.append({ ts: 3, kind: 'status', text: 'mine-2', eventId: 'fresh-3' })
  if (!next || next.seq !== 3) throw new Error(`stale instance reallocated a seq after external append: ${next?.seq}`)
  const disk = fs.readFileSync(extFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const seqs = disk.map((event) => event.seq)
  if (seqs.join(',') !== '1,2,3' || new Set(seqs).size !== 3) throw new Error(`duplicate or lost seq on disk after external append: ${seqs.join(',')}`)
  if (new EventLog(extFile).read().map((event) => event.seq).join(',') !== '1,2,3') throw new Error('fresh instance replay diverged after external append')
}

for (const replacementMode of ['same-size', 'larger']) {
  const replacementFile = path.join(tmp, `replacement-${replacementMode}.jsonl`)
  const writer = new EventLog(replacementFile)
  writer.append({ ts: 1, kind: 'status', text: 'old', eventId: 'old-1' })
  writer.append({ ts: 2, kind: 'status', text: 'old', eventId: 'old-2' })
  const reader = new EventLog(replacementFile)
  assert.deepEqual(reader.read().map((event) => event.eventId), ['old-1', 'old-2'])
  const originalSize = fs.statSync(replacementFile).size
  assert.deepEqual(writer.truncate(0), [])
  writer.append({ ts: 1, kind: 'status', text: 'new', eventId: 'new-1' })
  writer.append({ ts: 2, kind: 'status', text: 'new', eventId: 'new-2' })
  const expectedIds = ['new-1', 'new-2']
  if (replacementMode === 'larger') {
    writer.append({ ts: 3, kind: 'status', text: 'new', eventId: 'new-3' })
    expectedIds.push('new-3')
    assert.ok(fs.statSync(replacementFile).size > originalSize)
  } else {
    assert.equal(fs.statSync(replacementFile).size, originalSize)
  }
  assert.deepEqual(reader.read().map((event) => event.eventId), expectedIds,
    `${replacementMode}: a replaced log must invalidate the cached prefix`)
  assert.equal(reader.append({ ts: 4, kind: 'status', text: 'restored', eventId: 'old-1' })?.seq,
    expectedIds.length + 1, `${replacementMode}: removed identities must not suppress new appends`)
  assert.deepEqual(JSON.parse(JSON.stringify(reader.read())), JSON.parse(JSON.stringify(new EventLog(replacementFile).read())),
    `${replacementMode}: cached replay must match the replaced file`)
}

{
  const replacementFile = path.join(tmp, 'replacement-during-open.jsonl')
  const writer = new EventLog(replacementFile)
  writer.append({ ts: 1, kind: 'status', text: 'old', eventId: 'old-1' })
  const reader = new EventLog(replacementFile)
  assert.equal(reader.read()[0]?.eventId, 'old-1')
  writer.append({ ts: 2, kind: 'status', text: 'old', eventId: 'old-2' })
  const originalOpen = fs.openSync
  let replacedWhileOpening = false
  fs.openSync = (file, ...args) => {
    if (file === replacementFile && args[0] === 'r' && !replacedWhileOpening) {
      replacedWhileOpening = true
      assert.deepEqual(writer.truncate(0), [])
      writer.appendBatch([
        { ts: 1, kind: 'status', text: 'new', eventId: 'new-1' },
        { ts: 2, kind: 'status', text: 'new', eventId: 'new-2' }
      ])
    }
    return originalOpen(file, ...args)
  }
  try {
    assert.deepEqual(reader.read().map((event) => event.eventId), ['new-1', 'new-2'],
      'a replacement between stat and open must not mix old and new histories')
    assert.equal(replacedWhileOpening, true)
  } finally {
    fs.openSync = originalOpen
  }
}

{
  const dataDir = path.join(tmp, 'replacement-store')
  const writerStore = new TaskStore(dataDir)
  const replacementTask = writerStore.create({ title: 'replacement', prompt: 'test', workdir: '', backend: 'fake' })
  writerStore.appendEvent(replacementTask.id, { ts: 1, kind: 'status', text: 'old', eventId: 'old-1' })
  const readerStore = new TaskStore(dataDir)
  assert.equal(readerStore.readEvents(replacementTask.id)[0]?.text, 'old')
  assert.equal(writerStore.truncateEvents(replacementTask.id, 0), true)
  writerStore.appendEvent(replacementTask.id, { ts: 1, kind: 'status', text: 'new', eventId: 'new-1' })
  assert.deepEqual(readerStore.readEvents(replacementTask.id).map((event) => event.eventId), ['new-1'],
    'a second TaskStore must observe replaced events without restarting')
  writerStore.flush()
  readerStore.flush()
}

// Trailing partial line: a torn fragment without its newline must not leak
// into reads, and a later append must reconcile it instead of concatenating.
{
  const tailFile = path.join(tmp, 'torn-tail-events.jsonl')
  const tail = new EventLog(tailFile)
  if (tail.append({ ts: 1, kind: 'status', text: 'kept', eventId: 'tail-1' })?.seq !== 1) throw new Error('torn-tail setup append failed')
  fs.appendFileSync(tailFile, '{"seq":999,"kind":"status"')
  if (tail.read().map((event) => event.seq).join(',') !== '1') throw new Error('torn tail fragment leaked into reads')
  const after = tail.append({ ts: 2, kind: 'status', text: 'after fragment', eventId: 'tail-2' })
  if (!after || after.seq !== 2) throw new Error(`append after torn fragment got a dirty seq: ${after?.seq}`)
  const lines = fs.readFileSync(tailFile, 'utf8').trim().split('\n')
  if (lines.length !== 2 || lines.some((line) => { try { return !JSON.parse(line) } catch { return true } })) throw new Error('torn fragment survived on disk after append')
  if (new EventLog(tailFile).read().map((event) => event.seq).join(',') !== '1,2') throw new Error('replay diverged after torn-tail append')
  // A complete event that merely lacks its trailing newline is folded in at
  // append time (with a separator) instead of being concatenated onto.
  const legFile = path.join(tmp, 'legacy-tail-events.jsonl')
  const leg = new EventLog(legFile)
  if (leg.append({ ts: 1, kind: 'status', text: 'first', eventId: 'leg-1' })?.seq !== 1) throw new Error('legacy-tail setup append failed')
  fs.appendFileSync(legFile, JSON.stringify({ seq: 2, ts: 2, kind: 'status', text: 'no-newline', eventId: 'leg-2' }))
  const legNext = leg.append({ ts: 3, kind: 'status', text: 'after legacy tail', eventId: 'leg-3' })
  if (!legNext || legNext.seq !== 3) throw new Error(`append after valid no-newline tail got a dirty seq: ${legNext?.seq}`)
  const legLines = fs.readFileSync(legFile, 'utf8').trim().split('\n')
  if (legLines.length !== 3) throw new Error('valid no-newline tail was concatenated or dropped on append')
  if (new EventLog(legFile).read().map((event) => event.seq).join(',') !== '1,2,3') throw new Error('replay diverged after valid no-newline tail append')
}

// Hold writer A between allocation and disk append. Writer B must either
// report lock contention or (on the broken implementation) finish first.
{
  const file = path.join(tmp, 'concurrent-events.jsonl')
  const release = path.join(tmp, 'release-writer')
  const writerScript = String.raw`
    const fs = require('node:fs')
    const { EventLog } = require(process.argv[1])
    const [file, role, release] = process.argv.slice(2)
    const originalOpen = fs.openSync
    const originalRename = fs.renameSync
    const originalWrite = fs.writeSync
    let eventFd
    let paused = false
    let reported = false
    const childProcess = require('node:child_process')
    const originalExec = childProcess.execFileSync
    childProcess.execFileSync = function(...args) {
      const delay = Number(process.env.EVENT_LOG_PROBE_DELAY_MS || 0)
      const started = Date.now()
      if (reported && role === 'T' && delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
      try { return originalExec.apply(this, args) }
      finally { if (reported) process.send({ kind: 'owner-probe', elapsedMs: Date.now() - started }) }
    }
    fs.openSync = function(target, flags, ...args) {
      const fd = originalOpen.call(fs, target, flags, ...args)
      if (target === file && flags === 'a') eventFd = fd
      return fd
    }
    fs.writeSync = function(fd, buffer, offset, length, ...args) {
      if (fd === eventFd && role === 'A' && !paused) {
        paused = true
        const written = originalWrite(fd, buffer, offset, Math.max(1, Math.floor(length / 2)), ...args)
        process.send({ kind: 'paused' })
        const until = Date.now() + 8000
        while (!fs.existsSync(release)) {
          if (Date.now() > until) throw new Error('writer release timed out')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
        }
        return written
      }
      return originalWrite(fd, buffer, offset, length, ...args)
    }
    fs.renameSync = function(source, target) {
      try { return originalRename.call(fs, source, target) }
      catch (error) {
        if (target === file + '.lock' && ['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code) && !reported) {
          reported = true
          process.send({ kind: 'contended' })
        }
        throw error
      }
    }
    const log = new EventLog(file)
    const event = { ts: 1, kind: 'status', text: role, eventId: role }
    const result = role === 'T' ? log.truncate(1)?.at(-1) : role === 'B' ? log.appendBatch([event])[0] : log.append(event)
    process.send({ kind: 'done', seq: result?.seq })
    process.disconnect()
  `
  const launch = (role) => {
    const child = spawn(process.execPath, ['-e', writerScript, logOutfile, file, role, release], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    const messages = []
    const timeline = []
    const startedAt = Date.now()
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('message', (message) => { messages.push(message); timeline.push({ elapsedMs: Date.now() - startedAt, ...message }) })
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)))
    const evidence = () => ({ role, pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, elapsedMs: Date.now() - startedAt, timeline, stderr })
    const waitMessage = async (kinds) => {
      const deadline = Date.now() + 10_000
      while (!messages.some((message) => kinds.includes(message.kind))) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(JSON.stringify(evidence()))
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    return { child, exited, waitMessage, evidence }
  }
  const a = launch('A')
  let b
  try {
    await a.waitMessage(['paused'])
    const inFlightBytes = fs.readFileSync(file)
    assert.deepEqual(new EventLog(file).read(), [], 'concurrent readers ignore an incomplete append')
    assert.deepEqual(fs.readFileSync(file), inFlightBytes, 'concurrent read does not truncate an active writer')
    b = launch('B')
    await b.waitMessage(['contended', 'done'])
    fs.writeFileSync(release, '')
    assert.deepEqual(await Promise.all([a.exited, b.exited]), [0, 0], JSON.stringify([a.evidence(), b.evidence()]))
    const disk = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(disk.map((event) => event.seq), [1, 2], 'concurrent single/batch append allocates unique cursors')
    assert.deepEqual(new Set(new EventLog(file).read().map((event) => event.text)), new Set(['A', 'B']), 'both process events survive replay')
    assert.equal(fs.existsSync(file + '.lock'), false, 'successful writers release the lock')
  } finally {
    fs.writeFileSync(release, '')
    if (a.child.exitCode === null) a.child.kill()
    if (b?.child.exitCode === null) b.child.kill()
    await Promise.all([a.exited, b?.exited])
  }

  fs.unlinkSync(release)
  fs.writeFileSync(file, JSON.stringify({ seq: 1, ts: 0, kind: 'status', text: 'seed' }) + '\n')
  const appending = launch('A')
  let truncating
  try {
    await appending.waitMessage(['paused'])
    truncating = launch('T')
    await truncating.waitMessage(['contended', 'done'])
    if (process.env.EVENT_LOG_RELEASE_DELAY_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.EVENT_LOG_RELEASE_DELAY_MS)))
    fs.writeFileSync(release, '')
    assert.deepEqual(await Promise.all([appending.exited, truncating.exited]), [0, 0], JSON.stringify([appending.evidence(), truncating.evidence()]))
    assert.deepEqual(new EventLog(file).read().map((event) => event.text), ['seed'], 'truncate serializes after an active append')
  } finally {
    fs.writeFileSync(release, '')
    if (appending.child.exitCode === null) appending.child.kill()
    if (truncating?.child.exitCode === null) truncating.child.kill()
    await Promise.all([appending.exited, truncating?.exited])
  }

  fs.unlinkSync(release)
  const crashed = launch('A')
  try { await crashed.waitMessage(['paused']) }
  finally { crashed.child.kill(); await crashed.exited }
  assert.equal(new EventLog(file).append({ ts: 2, kind: 'status', text: 'after crash' })?.seq, 2, 'dead writer lock is recoverable')
  const placeOwner = (value) => {
    const nonce = randomUUID()
    const name = `owner-${nonce}.json`
    fs.mkdirSync(file + '.lock')
    fs.writeFileSync(path.join(file + '.lock', name), typeof value === 'string' ? value : JSON.stringify({ ...value, nonce }))
    return name
  }
  const malformed = placeOwner('invalid-owner')
  assert.throws(() => new EventLog(file).append({ ts: 3, kind: 'status', text: 'unknown owner' }), /Timed out acquiring/)
  assert.equal(fs.readFileSync(path.join(file + '.lock', malformed), 'utf8'), 'invalid-owner', 'unknown owner stays unchanged')
  fs.unlinkSync(path.join(file + '.lock', malformed))
  fs.rmdirSync(file + '.lock')
  const realRename = fs.renameSync
  let validOwner
  let validOwnerName
  fs.renameSync = (source, target) => {
    const result = realRename(source, target)
    if (target === file + '.lock') {
      validOwnerName = fs.readdirSync(target)[0]
      validOwner = fs.readFileSync(path.join(target, validOwnerName), 'utf8')
    }
    return result
  }
  try { new EventLog(file).append({ ts: 4, kind: 'status', text: 'capture owner' }) }
  finally { fs.renameSync = realRename }
  const instance = JSON.parse(validOwner).instance
  const oldInstance = instance.slice(0, -1) + (instance.endsWith('0') ? '1' : '0')
  placeOwner({ pid: process.pid, instance: oldInstance })
  assert.ok(new EventLog(file).append({ ts: 3, kind: 'status', text: 'recovered owner' }), 'reused live PID identifies a dead former owner')
  fs.mkdirSync(file + '.lock')
  fs.writeFileSync(path.join(file + '.lock', validOwnerName), validOwner)
  const blockedAt = performance.now()
  assert.throws(() => new EventLog(file).append({ ts: 5, kind: 'status', text: 'must not steal' }), /Timed out acquiring/)
  assert.ok(performance.now() - blockedAt < 1000, 'live-owner contention is bounded rather than freezing for ten seconds')
  assert.equal(fs.readFileSync(path.join(file + '.lock', validOwnerName), 'utf8'), validOwner, 'a live process instance keeps ownership')
  fs.unlinkSync(path.join(file + '.lock', validOwnerName))
  fs.rmdirSync(file + '.lock')
}

// Existing collision damage must remain visible and retain both payloads.
{
  const file = path.join(tmp, 'collision-events.jsonl')
  fs.writeFileSync(file, [1, 2, 2, 3].map((seq, i) => JSON.stringify({ seq, ts: 1, kind: 'status', text: `record-${i}` })).join('\n') + '\n')
  const log = new EventLog(file)
  assert.equal(log.count(), 4)
  assert.deepEqual(log.read().map((event) => event.text), ['record-0', 'record-1', 'record-2', 'record-3'])
  assert.equal(log.verifyReplay(log.read()).ok, false, 'a corrupt log cannot verify itself as healthy')
  assert.equal(log.verifyReplay(log.read()).divergence?.seq, 2)
  assert.equal(log.verifyReplay(log.read()).checked, 1, 'records before the first collision are checked')
  const earlierMismatch = log.read().map((event, i) => i === 0 ? { ...event, text: 'wrong first record' } : event)
  assert.equal(log.verifyReplay(earlierMismatch).divergence?.seq, 1, 'an earlier candidate mismatch wins over a later disk collision')
  assert.equal(log.append({ ts: 2, kind: 'status', text: 'next' })?.seq, 5)
  assert.deepEqual(JSON.parse(JSON.stringify(new EventLog(file).read())), JSON.parse(JSON.stringify(log.read())), 'collision recovery has stable cursors after restart')
}

// Readers must not truncate bytes from a writer paused midway through JSON.
{
  const file = path.join(tmp, 'in-progress-events.jsonl')
  const partial = '{"seq":1,"ts":1,"kind":"status","text":"in progress"'
  fs.writeFileSync(file, partial)
  const log = new EventLog(file)
  assert.deepEqual(log.read(), [])
  assert.equal(fs.readFileSync(file, 'utf8'), partial)
  fs.appendFileSync(file, '}\n')
  assert.equal(log.read()[0]?.text, 'in progress')
}

// OS writes can stop inside a UTF-8 character; offsets must count bytes.
{
  const file = path.join(tmp, 'partial-utf8-events.jsonl')
  const originalWrite = fs.writeSync
  fs.writeSync = (fd, buffer, offset, length, ...args) => Buffer.isBuffer(buffer)
    ? originalWrite(fd, buffer, offset, Math.min(length, 7), ...args)
    : originalWrite(fd, buffer, offset, length, ...args)
  try {
    assert.ok(new EventLog(file).append({ ts: 1, kind: 'status', text: '中文事件不能丢失' }))
  } finally { fs.writeSync = originalWrite }
  assert.equal(new EventLog(file).read()[0]?.text, '中文事件不能丢失')
}

console.log('✓ append, recovery, flush and incremental read')
console.log('✓ versioning, live/durable boundary, idempotency, replay and torn-tail recovery')
console.log('✓ memory-resident reads, external-append freshness, torn-tail reconciliation')
console.log('✓ concurrent writers, crashed lock recovery, collision detection, read-only recovery and partial UTF-8 writes')
console.log('✅ EVENT LOG SMOKE PASSED')

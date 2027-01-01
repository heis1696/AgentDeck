// Persistence smoke: isolated temp data, two in-process instances, and real
// child processes exercising the public TaskStore/TaskService/IssueStore APIs.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const worker = path.join(root, 'scripts', 'fixtures', 'persistence-worker.mjs')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-persistence-bundles-'))
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-persistence-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const files = [
  ['src/main/store.ts', 'store.cjs'],
  ['src/main/issue-store.ts', 'issue-store.cjs'],
  ['src/main/task-service.ts', 'task-service.cjs'],
  ['src/main/persistence.ts', 'persistence.cjs'],
  ['src/main/task-index-io.ts', 'task-index-io.cjs']
]

let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}

async function loadBundles() {
  for (const [source, output] of files) {
    await build({
      entryPoints: [path.join(root, source)],
      outfile: path.join(bundleDir, output),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron']
    })
  }
  const [{ TaskStore }, { IssueStore }, { TaskService }] = await Promise.all([
    import(pathToFileURL(path.join(bundleDir, 'store.cjs')).href),
    import(pathToFileURL(path.join(bundleDir, 'issue-store.cjs')).href),
    import(pathToFileURL(path.join(bundleDir, 'task-service.cjs')).href)
  ])
  return { TaskStore, IssueStore, TaskService }
}

function makeDir(name) {
  const dir = path.join(dataRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function startWorker(dataDir, name) {
  const child = spawn(process.execPath, [worker, dataDir], {
    cwd: root,
    env: { ...process.env, AGENTDECK_PERSISTENCE_BUNDLE_DIR: bundleDir },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  let buffer = ''
  let nextId = 1
  let readyResolve
  let readyReject
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject })
  const readyTimer = setTimeout(() => readyReject(new Error(`${name} readiness timed out`)), 15000)
  void ready.then(() => clearTimeout(readyTimer), () => clearTimeout(readyTimer))
  const pending = new Map()
  let stderr = ''
  let resolveExit
  const exited = new Promise((resolve) => { resolveExit = resolve })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch (error) {
        const invalid = new Error(`${name} emitted invalid JSON: ${line}`)
        readyReject(invalid)
        for (const callback of pending.values()) callback.reject(invalid)
        pending.clear()
        continue
      }
      if (message.ready) {
        readyResolve(message)
        continue
      }
      const callback = pending.get(message.id)
      if (!callback) continue
      pending.delete(message.id)
      if (message.error) callback.reject(new Error(message.error))
      else callback.resolve(message.value)
    }
  })
  child.once('error', (error) => {
    readyReject(error)
    for (const callback of pending.values()) callback.reject(error)
    pending.clear()
  })
  child.once('exit', (code, signal) => {
    const error = new Error(`${name} exited (${code ?? signal})${stderr ? `: ${stderr.trim()}` : ''}`)
    resolveExit()
    readyReject(error)
    for (const callback of pending.values()) callback.reject(error)
    pending.clear()
  })
  return {
    child,
    ready,
    request(op, fields = {}) {
      const id = `${name}-${nextId++}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${name} request ${op} timed out`)) }, 15000)
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value) },
          reject: (error) => { clearTimeout(timer); reject(error) }
        })
        child.stdin.write(`${JSON.stringify({ id, op, ...fields })}\n`)
      })
    },
    stop() {
      child.stdin.end()
      if (!child.killed) child.kill()
    },
    exited
  }
}

async function withWorkers(dataDir, callback) {
  const workers = [startWorker(dataDir, 'worker-a'), startWorker(dataDir, 'worker-b')]
  try {
    await Promise.all(workers.map((item) => item.ready))
    return await callback(workers)
  } finally {
    for (const item of workers) item.stop()
    await Promise.all(workers.map((item) => item.exited))
  }
}

function fulfilledValues(results) {
  return results.map((result) => result.status === 'fulfilled' ? result.value : undefined)
}

function reportRejected(results, label) {
  for (const result of results) {
    if (result.status === 'rejected') console.log(`  INFO ${label}: ${result.reason?.message ?? result.reason}`)
  }
}

function seedTask(dataDir, TaskStore, TaskService, input = {}) {
  const store = new TaskStore(dataDir, { recoverRunning: false })
  const issueStore = new (loaded.IssueStore)(dataDir)
  const service = new TaskService({ store, issueStore })
  return service.create({
    title: input.title ?? 'seed task',
    prompt: input.prompt ?? 'seed prompt',
    workdir: '',
    backend: 'fake',
    ...input
  })
}

let loaded
try {
  loaded = await loadBundles()
  if (process.platform === 'win32') {
    const { withFileLock } = await import(pathToFileURL(path.join(bundleDir, 'persistence.cjs')).href)
    const dir = path.join(makeDir('lock-release'), '.storage.lock')
    const rmdir = fs.rmdirSync
    let interrupted = false
    try {
      fs.rmdirSync = function (filename, ...args) {
        if (filename === dir && !interrupted) {
          interrupted = true
          throw Object.assign(new Error('injected busy directory'), { code: 'EPERM' })
        }
        return rmdir.call(this, filename, ...args)
      }
      check(withFileLock(dir, () => 'committed') === 'committed' && interrupted &&
        fs.readdirSync(dir).length === 0, 'Windows release keeps the committed receipt on rmdir contention')
    } finally { fs.rmdirSync = rmdir }
    check(withFileLock(dir, () => true) && !fs.existsSync(dir), 'the next transaction reclaims the empty directory')
  }

  console.log('\n[scenario] two TaskStore instances preserve independent creates')
  {
    const dataDir = makeDir('same-instance-create')
    const first = new loaded.TaskStore(dataDir, { recoverRunning: false })
    const second = new loaded.TaskStore(dataDir, { recoverRunning: false })
    first.create({ title: 'instance A', prompt: 'a', workdir: '', backend: 'fake' })
    second.create({ title: 'instance B', prompt: 'b', workdir: '', backend: 'fake' })
    const final = new loaded.TaskStore(dataDir, { recoverRunning: false }).list()
    check(final.length === 2 && final.some((task) => task.title === 'instance A') && final.some((task) => task.title === 'instance B'), 'same-process creates are merged')
  }

  console.log('\n[scenario] two TaskStore instances preserve independent updates')
  {
    const dataDir = makeDir('same-instance-update')
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    const first = new loaded.TaskStore(dataDir, { recoverRunning: false })
    const second = new loaded.TaskStore(dataDir, { recoverRunning: false })
    first.update(seed.id, { title: 'updated title' })
    second.update(seed.id, { prompt: 'updated prompt' })
    const final = new loaded.TaskStore(dataDir, { recoverRunning: false }).get(seed.id)
    check(final?.title === 'updated title' && final.prompt === 'updated prompt', 'same-process updates are merged')
  }

  console.log('\n[scenario] real child processes preserve independent creates and updates')
  {
    const createDir = makeDir('dual-process-create')
    await withWorkers(createDir, async ([first, second]) => {
      const results = await Promise.allSettled([
        first.request('create', { input: { title: 'process A', prompt: 'a', workdir: '', backend: 'fake' } }),
        second.request('create', { input: { title: 'process B', prompt: 'b', workdir: '', backend: 'fake' } })
      ])
      const [a, b] = fulfilledValues(results)
      reportRejected(results, 'dual-process create error')
      check(results.every((result) => result.status === 'fulfilled'), 'dual-process create operations complete without persistence errors')
      const final = new loaded.TaskStore(createDir, { recoverRunning: false }).list()
      check(final.length === 2 && final.some((task) => task.title === 'process A') && final.some((task) => task.title === 'process B'), 'dual-process creates are merged')
      check(!!a?.id && !!b?.id && a.id !== b.id, 'independent process creates receive distinct task IDs')
    })

    const updateDir = makeDir('dual-process-update')
    const seed = seedTask(updateDir, loaded.TaskStore, loaded.TaskService)
    await withWorkers(updateDir, async ([first, second]) => {
      const results = await Promise.allSettled([
        first.request('update', { taskId: seed.id, patch: { title: 'process title' } }),
        second.request('update', { taskId: seed.id, patch: { prompt: 'process prompt' } })
      ])
      reportRejected(results, 'dual-process update error')
      check(results.every((result) => result.status === 'fulfilled'), 'dual-process update operations complete without persistence errors')
      const final = new loaded.TaskStore(updateDir, { recoverRunning: false }).get(seed.id)
      check(final?.title === 'process title' && final.prompt === 'process prompt', 'dual-process updates are merged')
    })
  }

  console.log('\n[scenario] delete followed by a stale update does not resurrect a task')
  {
    const dataDir = makeDir('delete-then-update')
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    await withWorkers(dataDir, async ([stale, deleter]) => {
      await stale.request('snapshot', { taskId: seed.id })
      await deleter.request('delete', { taskId: seed.id })
      await stale.request('update', { taskId: seed.id, patch: { title: 'must stay deleted' } })
      const final = new loaded.TaskStore(dataDir, { recoverRunning: false }).get(seed.id)
      check(!final, 'stale update cannot resurrect a deleted task')
    })
  }

  console.log('\n[scenario] the same dedupe key creates one task and one projection')
  {
    const dataDir = makeDir('dedupe')
    const input = { title: 'deduped', prompt: 'one request', workdir: '', backend: 'fake', dedupeKey: 'persistence-dedupe-key' }
    await withWorkers(dataDir, async ([first, second]) => {
      const results = await Promise.allSettled([
        first.request('create', { input }),
        second.request('create', { input: { ...input, title: 'replayed request' } })
      ])
      const [a, b] = fulfilledValues(results)
      reportRejected(results, 'dedupe error')
      check(results.every((result) => result.status === 'fulfilled'), 'concurrent dedupe operations complete without persistence errors')
      const tasks = new loaded.TaskStore(dataDir, { recoverRunning: false }).list().filter((task) => task.dedupeKey === input.dedupeKey)
      const issues = new loaded.IssueStore(dataDir).list()
      check(!!a?.id && a.id === b?.id, 'concurrent dedupe requests return one task identity')
      check(tasks.length === 1, 'concurrent dedupe requests persist one task')
      check(issues.length === 1 && issues[0].taskId === tasks[0]?.id, 'concurrent dedupe requests persist one Issue projection')
    })
  }

  console.log('\n[scenario] stale projection sync preserves comments and human fields')
  {
    const dataDir = makeDir('stale-projection')
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    await withWorkers(dataDir, async ([stale, editor]) => {
      const snapshot = await stale.request('snapshot', { taskId: seed.id })
      await editor.request('add-comment', { issueId: seed.issueId, content: 'human comment survives' })
      await editor.request('metadata', { issueId: seed.issueId, patch: { priority: 'high', labels: ['manual-review'] } })
      await editor.request('workflow', { issueId: seed.issueId, status: 'blocked' })
      // A late execution callback changes the derived status, forcing the
      // stale projection instance through its durable save path.
      await stale.request('project-stale', { task: { ...snapshot, status: 'running', runId: 'run_stale', startedAt: Date.now() } })
      const issue = new loaded.IssueStore(dataDir).get(seed.issueId)
      const comments = new loaded.IssueStore(dataDir).comments(seed.issueId)
      check(comments.some((comment) => comment.content === 'human comment survives'), 'stale projection keeps human comments')
      check(issue?.priority === 'high' && issue.labels.includes('manual-review'), 'stale projection keeps manual metadata')
      check(issue?.status === 'blocked' && issue.statusOverride === 'blocked', 'stale projection keeps manual workflow status')
    })
  }

  console.log('\n[scenario] execution claims are conditional and require death evidence for recovery')
  {
    const dataDir = makeDir('execution-claims')
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    const control = new loaded.TaskStore(dataDir, { recoverRunning: false })
    let winner
    await withWorkers(dataDir, async ([first, second]) => {
      const results = await Promise.all([first.request('claim', { taskId: seed.id, runId: 'run-a' }), second.request('claim', { taskId: seed.id, runId: 'run-b' })])
      const winners = results.filter(Boolean)
      check(winners.length === 1, 'two processes claim the queued task exactly once')
      winner = winners[0]
      control.update(seed.id, { executionOwner: { ...winner.executionOwner, leaseExpiresAt: Date.now() - 60000 } })
      check(control.recoverDeadRuns('queued').length === 0 && control.get(seed.id).status === 'running', 'an expired lease never takes over a live process')
      const staleOwner = { ...winner.executionOwner, token: 'different-runner-token' }
      check(control.updateIf(seed.id, { status: 'running', runId: winner.runId, executionOwner: staleOwner }, { status: 'done' }) === undefined, 'a stale owner cannot finish another execution even with the same run id')
      check(control.appendEvent(seed.id, { ts: Date.now(), kind: 'final', text: 'stale result' }, { runId: winner.runId, executionOwner: staleOwner }) === null, 'a stale owner cannot append execution events')
    })
    check(control.recoverDeadRuns('queued').length === 1 && control.recoverDeadRuns('queued').length === 0, 'a confirmed dead execution is recovered once')
    const unknown = control.create({ title: 'unknown', prompt: 'unknown', workdir: '', backend: 'fake' })
    control.update(unknown.id, { status: 'running', runId: 'unknown-owner' })
    check(control.recoverDeadRuns('queued').length === 0 && new loaded.TaskStore(dataDir).get(unknown.id).status === 'running', 'ownerless execution is not recovered by startup or takeover')
    control.flush()
  }

  console.log('\n[scenario] delete wins over stale append, truncate and delayed flush')
  {
    const dataDir = makeDir('delete-flush')
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    const stale = new loaded.TaskStore(dataDir)
    const deleter = new loaded.TaskStore(dataDir)
    stale.appendEvent(seed.id, { ts: 1, kind: 'status', text: 'pending snapshot' })
    deleter.delete(seed.id)
    check(stale.appendEvent(seed.id, { ts: 2, kind: 'status', text: 'must not revive' }) === null, 'deleted task rejects stale append')
    check(stale.truncateEvents(seed.id, 0) === false, 'deleted task rejects stale truncate')
    stale.flush()
    check(!stale.get(seed.id) && !fs.existsSync(path.join(dataDir, 'tasks', seed.id)), 'delayed flush does not recreate an entry or directory')
  }

  console.log('\n[scenario] restart repairs an append followed by immediate process exit')
  for (const interveningWrite of [false, true]) {
    const dataDir = makeDir('append-exit-' + interveningWrite)
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    const peer = new loaded.TaskStore(dataDir)
    const taskDir = path.join(dataDir, 'tasks', seed.id)
    const index = path.join(dataDir, 'tasks', 'tasks.json')
    const writer = startWorker(dataDir, 'append-exit-writer')
    try {
      await writer.ready
      try { await writer.request('append-exit', { taskId: seed.id }) }
      catch (error) { if (!error.message.includes('exited (0)')) throw error }
      await writer.exited
      check(writer.child.exitCode === 0, 'the append writer exited before the flush timer')
      check(fs.readFileSync(path.join(taskDir, 'events.jsonl'), 'utf8').trim().split('\n').length === 1, 'the event reached durable JSONL')
      check(JSON.parse(fs.readFileSync(index, 'utf8')).tasks[0].eventCount === 0, 'the crash window leaves the old index count')
      if (interveningWrite) peer.create({ title: 'unrelated', prompt: 'unrelated', workdir: '', backend: 'fake' })
      const restarted = new loaded.TaskStore(dataDir)
      const repaired = () => JSON.parse(fs.readFileSync(index, 'utf8')).tasks.find((task) => task.id === seed.id).eventCount === 1
        && JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8')).eventCount === 1
      const deadline = Date.now() + 3000
      while (!repaired() && Date.now() < deadline) await sleep(20)
      check(repaired(), interveningWrite ? 'an unrelated peer commit cannot hide the unflushed event' : 'constructor schedules index and snapshot repair without a manual flush')
      restarted.flush()
      peer.flush()
    } finally { writer.stop(); await writer.exited }
  }

  console.log('\n[scenario] snapshot and deletion retries survive writer exit')
  for (const fault of ['write', 'fsync', 'rename', 'delete']) {
    const dataDir = makeDir('restart-' + fault)
    const seed = seedTask(dataDir, loaded.TaskStore, loaded.TaskService)
    const taskDir = path.join(dataDir, 'tasks', seed.id)
    const index = path.join(dataDir, 'tasks', 'tasks.json')
    await withWorkers(dataDir, async ([writer]) => {
      if (fault === 'delete') await writer.request('fault-delete', { taskId: seed.id })
      else await writer.request('fault-snapshot', { taskId: seed.id, fault, patch: { title: 'committed ' + fault } })
      const document = JSON.parse(fs.readFileSync(index, 'utf8'))
      check((fault === 'delete' ? document.pendingTaskDeletes : document.pendingTaskSnapshots)?.includes(seed.id), fault + ': failed derived work is committed with the index')
      check(fs.existsSync(taskDir), fault + ': fault leaves the old task directory for restart recovery')
      if (fault !== 'delete') check(JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8')).title === seed.title, fault + ': the old snapshot remains valid')
    })
    const restarted = new loaded.TaskStore(dataDir)
    const deadline = Date.now() + 3000
    const repaired = () => fault === 'delete'
      ? !fs.existsSync(taskDir)
      : JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8')).title === 'committed ' + fault
    while (!repaired() && Date.now() < deadline) await sleep(20)
    check(repaired(), fault + ': a new instance repairs the derived file without the old in-memory queue')
    const acknowledged = JSON.parse(fs.readFileSync(index, 'utf8'))
    check(!acknowledged.pendingTaskSnapshots?.length && !acknowledged.pendingTaskDeletes?.length, fault + ': restart acknowledges completed work')
    restarted.flush()
  }

  console.log('\n[scenario] legacy terminal attempts survive delayed projection and restart')
  {
    const dataDir = makeDir('legacy-projection-outbox')
    const store = new loaded.TaskStore(dataDir)
    const item = store.create({ title: 'legacy outbox', prompt: 'go', workdir: '', backend: 'fake' })
    store.update(item.id, { status: 'failed', attempt: 1, error: 'first legacy error' })
    store.update(item.id, { status: 'queued', attempt: 2, error: undefined })
    store.update(item.id, { status: 'failed', error: 'second legacy error' })
    const reloaded = new loaded.IssueStore(dataDir)
    reloaded.sync(new loaded.TaskStore(dataDir).list())
    reloaded.sync(store.list())
    const issueId = 'iss_' + item.id
    check(reloaded.runs(issueId).length === 2, 'each unprojected legacy attempt survives restart')
    const comments = reloaded.comments(issueId)
    check(comments.length === 2 && comments.some((comment) => comment.content.includes('first legacy error')) && comments.some((comment) => comment.content.includes('second legacy error')), 'legacy projection retries retain one report per attempt')
    reloaded.close()
    store.flush()
  }

  console.log('\n[scenario] terminal projection survives failure, restart and a newer run')
  {
    const dataDir = makeDir('projection-outbox')
    const store = new loaded.TaskStore(dataDir)
    const issues = new loaded.IssueStore(dataDir)
    const service = new loaded.TaskService({ store, issueStore: issues })
    const item = service.create({ title: 'outbox', prompt: 'outbox', backend: 'fake' })
    const index = path.join(dataDir, 'tasks', 'tasks.json')
    const issueIndex = path.join(dataDir, 'issues', 'index.json')
    const rename = fs.renameSync
    const report = console.error
    const errors = []
    let reloaded
    try {
      console.error = (...args) => errors.push(args)
      store.update(item.id, { status: 'done', runId: 'outbox-r1', result: 'first terminal report', endedAt: Date.now() })
      fs.renameSync = (from, to) => { if (to === issueIndex) throw Object.assign(new Error('injected projection failure'), { code: 'EIO' }); return rename(from, to) }
      issues.syncEventually(store.list())
      store.update(item.id, { status: 'running', runId: 'outbox-r2', result: undefined, endedAt: undefined })
      check(JSON.parse(fs.readFileSync(index, 'utf8')).pendingIssueProjections?.some((task) => task.runId === 'outbox-r1'), 'committed terminal run remains durable while its Task advances')
      issues.close()
      fs.renameSync = rename
      reloaded = new loaded.IssueStore(dataDir)
      reloaded.sync(store.list())
      reloaded.sync(store.list())
      check(reloaded.runs(item.issueId).some((run) => run.id === 'outbox-r1' && run.status === 'completed') && reloaded.runs(item.issueId).some((run) => run.id === 'outbox-r2'), 'restart projects the older terminal run and the current run')
      check(reloaded.comments(item.issueId).filter((comment) => comment.content === 'first terminal report').length === 1, 'replayed terminal projection creates one report')
      check(!JSON.parse(fs.readFileSync(index, 'utf8')).pendingIssueProjections?.length, 'projection acknowledgement follows the Issue commit')

      store.update(item.id, { status: 'done', result: 'second terminal report', endedAt: Date.now() })
      fs.renameSync = (from, to) => { if (to === issueIndex) throw Object.assign(new Error('injected projection failure'), { code: 'EIO' }); return rename(from, to) }
      reloaded.syncEventually(store.list())
      fs.renameSync = rename
      const deadline = Date.now() + 3000
      while (!reloaded.comments(item.issueId).some((comment) => comment.content === 'second terminal report') && Date.now() < deadline) await sleep(20)
      check(reloaded.comments(item.issueId).filter((comment) => comment.content === 'second terminal report').length === 1, 'background retry repairs a failed projection once')
      check(errors.length === 2, 'projection errors are reported without failing the committed Task')
    } finally {
      fs.renameSync = rename
      console.error = report
      issues.close()
      reloaded?.close()
      store.flush()
    }
  }

  // ---- gitDiff bodies live beside the task; tasks.json keeps only a reference ----
  const indexOf = (dataDir) => path.join(dataDir, 'tasks', 'tasks.json')
  const rawTask = (dataDir, id) => JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).tasks.find((task) => task.id === id)
  const diffFiles = (dataDir, id) => {
    try { return fs.readdirSync(path.join(dataDir, 'tasks', id)).filter((name) => name.startsWith('git-diff-')) } catch { return [] }
  }
  const bigDiff = (seed) => '\ufeffdiff --git a/' + seed + ' b/' + seed + '\r\n' + ('+' + seed + ' 中文 😀 \t\u0000 line\n').repeat(600)
  const makeTask = (store, title, patch = {}) => {
    const task = store.create({ title, prompt: title, workdir: '', backend: 'fake' })
    return store.update(task.id, { status: 'done', runId: 'run-' + title, result: title, endedAt: Date.now(), ...patch })
  }

  console.log('\n[scenario] large diffs leave the index and survive reopen byte for byte')
  {
    const dataDir = makeDir('diff-split')
    const store = new loaded.TaskStore(dataDir)
    const text = bigDiff('split')
    const task = makeTask(store, 'split', { gitDiff: text })
    const raw = rawTask(dataDir, task.id)
    check(raw.gitDiff === undefined && raw.gitDiffRef?.bytes === Buffer.byteLength(text) && /^[a-f0-9]{64}$/.test(raw.gitDiffRef.sha256), 'the index holds a digest reference instead of the body')
    check(JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).schemaVersion === 1, 'the index schema version stays readable by older builds')
    check(!JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingIssueProjections.some((entry) => entry.gitDiff || entry.gitDiffRef), 'pending Issue projections do not copy the diff')
    check(diffFiles(dataDir, task.id).length === 1, 'one body file is stored in the task directory')
    const reopened = new loaded.TaskStore(dataDir).get(task.id)
    check(reopened.gitDiff === text && !('gitDiffRef' in reopened) && !('gitDiffRef' in store.get(task.id)), 'reopen restores identical text without exposing the reference')
    const torn = '+' + 'x'.repeat(5000) + '\ud83d'
    store.update(task.id, { gitDiff: torn })
    check(new loaded.TaskStore(dataDir).get(task.id).gitDiff === torn, 'text that UTF-8 cannot represent still round-trips')
    store.update(task.id, { gitDiff: 'small' })
    check(rawTask(dataDir, task.id).gitDiff === 'small' && !rawTask(dataDir, task.id).gitDiffRef && !diffFiles(dataDir, task.id).length, 'small diffs stay inline and the unused body is removed')
    store.flush()
  }

  console.log('\n[scenario] the body is durable before the index, and old bodies go only after the commit')
  {
    const dataDir = makeDir('diff-order')
    const store = new loaded.TaskStore(dataDir)
    const first = bigDiff('first'), second = bigDiff('second')
    const task = makeTask(store, 'order', { gitDiff: first })
    store.flush()
    const [firstFile] = diffFiles(dataDir, task.id)
    const rename = fs.renameSync
    const unlink = fs.unlinkSync
    const warn = console.warn
    let bodiesAtPublish = 0
    let publishes = 0
    try {
      fs.renameSync = (from, to) => {
        if (to !== indexOf(dataDir)) return rename(from, to)
        bodiesAtPublish = diffFiles(dataDir, task.id).filter((name) => name.endsWith('.patch')).length
        throw Object.assign(new Error('injected index failure'), { code: 'EIO' })
      }
      let rejected = false
      try { store.update(task.id, { gitDiff: second }) } catch { rejected = true }
      check(rejected && bodiesAtPublish === 2, 'the new body exists before the index is replaced, next to the old one')
      check(store.get(task.id).gitDiff === first && new loaded.TaskStore(dataDir).get(task.id).gitDiff === first, 'a failed commit keeps the previous diff in memory and on disk')
      console.warn = () => {}
      fs.renameSync = (from, to) => { if (to === indexOf(dataDir)) publishes++; return rename(from, to) }
      fs.unlinkSync = (file, ...args) => {
        if (String(file).endsWith(firstFile)) throw Object.assign(new Error('injected busy body'), { code: 'EBUSY' })
        return unlink(file, ...args)
      }
      check(store.update(task.id, { gitDiff: second })?.gitDiff === second, 'failing to remove an old body does not fail the transaction')
      check(publishes === 1, 'one update publishes tasks.json once')
    } finally {
      fs.renameSync = rename
      fs.unlinkSync = unlink
      console.warn = warn
    }
    store.update(task.id, { gitDiff: bigDiff('third') })
    check(diffFiles(dataDir, task.id).length === 1 && new loaded.TaskStore(dataDir).get(task.id).gitDiff === bigDiff('third'), 'the next diff change sweeps leftover bodies')
    store.flush()
  }

  console.log('\n[scenario] inline diffs from older builds migrate on ordinary writes')
  {
    const dataDir = makeDir('diff-legacy')
    fs.mkdirSync(path.join(dataDir, 'tasks'), { recursive: true })
    const legacy = ['a', 'b'].map((id, index) => ({ id: 'legacy-' + id, title: id, prompt: id, workdir: '', backend: 'fake', status: 'done', createdAt: index + 1, eventCount: 0, gitDiff: bigDiff(id) }))
    fs.writeFileSync(indexOf(dataDir), JSON.stringify({ schemaVersion: 1, tasks: legacy, pendingIssueProjections: [legacy[0]] }))
    const store = new loaded.TaskStore(dataDir)
    check(store.list().every((task) => task.gitDiff === bigDiff(task.title)) && rawTask(dataDir, 'legacy-a').gitDiff === bigDiff('a'), 'opening an old index reads it without rewriting it')
    for (let round = 0; round < 10 && ['legacy-a', 'legacy-b'].some((id) => rawTask(dataDir, id).gitDiff); round++) store.update('legacy-a', { title: 'renamed ' + round })
    check(['legacy-a', 'legacy-b'].every((id) => !rawTask(dataDir, id).gitDiff && rawTask(dataDir, id).gitDiffRef), 'writes without a background migration still move every large diff out')
    check(!JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingIssueProjections.some((entry) => entry.gitDiff), 'old projection copies drop their diff')
    const reopened = new loaded.TaskStore(dataDir)
    check(reopened.get('legacy-a').gitDiff === bigDiff('a') && reopened.get('legacy-b').gitDiff === bigDiff('b'), 'migrated diffs are intact after reopen')
    store.flush()
  }

  // ---- background migration: bodies are written without the lock, references only under it ----
  const legacyIndex = (dataDir, count, extra = {}) => {
    fs.mkdirSync(path.join(dataDir, 'tasks'), { recursive: true })
    const tasks = Array.from({ length: count }, (_, index) => ({ id: 'old-' + index, title: 'old-' + index, prompt: 'p', workdir: '', backend: 'fake', status: 'done', createdAt: index + 1, eventCount: 0, gitStat: ' a | 1 +', gitDiff: bigDiff('old-' + index), ...extra }))
    fs.writeFileSync(indexOf(dataDir), JSON.stringify({ schemaVersion: 1, tasks }))
    return tasks.map((task) => task.id)
  }
  const residue = (dataDir, id) => diffFiles(dataDir, id).filter((name) => !name.endsWith(rawTask(dataDir, id)?.gitDiffRef?.sha256 + '.patch'))
  // Every reference on disk must point at a body with exactly that digest.
  const referencesHold = (dataDir) => JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).tasks.every((task) => {
    if (!task.gitDiffRef) return true
    const file = path.join(dataDir, 'tasks', task.id, 'git-diff-' + task.gitDiffRef.sha256 + '.patch')
    return fs.existsSync(file) && createHash('sha256').update(fs.readFileSync(file)).digest('hex') === task.gitDiffRef.sha256
  })
  const countPublishes = async (dataDir, action) => {
    const rename = fs.renameSync
    let publishes = 0
    fs.renameSync = (from, to) => { if (to === indexOf(dataDir)) publishes++; return rename(from, to) }
    try { await action() } finally { fs.renameSync = rename }
    return publishes
  }
  /** Run `hook` right after the background migration has put the body of `id` in place. */
  const afterPrepared = async (store, id, hook, signal) => {
    const rename = fs.promises.rename
    let fired = false
    fs.promises.rename = async (from, to) => {
      await rename(from, to)
      if (!fired && path.basename(path.dirname(String(to))) === id) { fired = true; await hook(String(to)) }
    }
    try { await store.externalizeDiffs(signal) } finally { fs.promises.rename = rename }
    check(fired, 'the hook ran while ' + id + ' was being migrated')
  }

  console.log('\n[scenario] the background migration moves every body and publishes once')
  {
    const dataDir = makeDir('diff-background')
    const ids = legacyIndex(dataDir, 8)
    const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
    const torn = '+' + 'x'.repeat(5000) + '\ud83d'
    document.tasks.push({ ...document.tasks[0], id: 'torn', gitDiff: torn }, { ...document.tasks[0], id: 'small', gitDiff: 'small' })
    fs.writeFileSync(indexOf(dataDir), JSON.stringify(document))
    fs.mkdirSync(path.join(dataDir, 'tasks', ids[0]), { recursive: true })
    for (const name of ['.patch', '.patch.1.dead.tmp']) fs.writeFileSync(path.join(dataDir, 'tasks', ids[0], 'git-diff-' + '0'.repeat(64) + name), 'left by a crash')
    const store = new loaded.TaskStore(dataDir)
    const lock = path.join(dataDir, '.storage.lock')
    let lockedDuringWrite = 0, bodies = 0
    const open = fs.promises.open
    fs.promises.open = async (...args) => { bodies++; if (fs.existsSync(lock)) lockedDuringWrite++; return open(...args) }
    let publishes
    try { publishes = await countPublishes(dataDir, () => store.externalizeDiffs()) } finally { fs.promises.open = open }
    check(publishes === 1 && bodies === ids.length && !lockedDuringWrite, 'bodies are written without the storage lock and the index is published once')
    check(ids.every((id) => !rawTask(dataDir, id).gitDiff && rawTask(dataDir, id).gitDiffRef && !residue(dataDir, id).length) && referencesHold(dataDir), 'every large body is referenced with a matching digest and nothing is left over')
    const reopened = new loaded.TaskStore(dataDir)
    check(ids.every((id) => reopened.get(id).gitDiff === bigDiff(id) && store.get(id).gitDiff === bigDiff(id)), 'migrated diffs are identical byte for byte')
    check(reopened.get('torn').gitDiff === torn && reopened.get('small').gitDiff === 'small', 'text that cannot leave the index stays inline')
    check(await countPublishes(dataDir, () => store.externalizeDiffs()) === 0, 'a second run has nothing to do')
  }

  console.log('\n[scenario] the time limit for old bodies does not hold back a new diff')
  {
    const dataDir = makeDir('diff-budget')
    const ids = legacyIndex(dataDir, 3)
    const store = new loaded.TaskStore(dataDir)
    const now = performance.now
    let clock = now.call(performance)
    performance.now = () => (clock += 1000)
    try { store.update(ids[0], { gitDiff: bigDiff('just-now') }) } finally { delete performance.now }
    check(rawTask(dataDir, ids[0]).gitDiffRef && ids.slice(1).every((id) => rawTask(dataDir, id).gitDiff === bigDiff(id)), 'with no time left only the new diff is written')
    store.flush()
  }

  console.log('\n[scenario] an ordinary write during the migration uses the bodies that are ready')
  {
    const dataDir = makeDir('diff-background-adopt')
    const ids = legacyIndex(dataDir, 4)
    const store = new loaded.TaskStore(dataDir)
    let syncBodies = 0
    await afterPrepared(store, ids[2], async () => {
      const write = fs.writeFileSync
      fs.writeFileSync = (file, ...args) => { if (String(file).includes('git-diff-')) syncBodies++; return write(file, ...args) }
      try { store.update(ids[3], { title: 'busy' }) } finally { fs.writeFileSync = write }
      check(['old-0', 'old-1'].every((id) => rawTask(dataDir, id).gitDiffRef) && rawTask(dataDir, ids[3]).gitDiff, 'finished bodies become references, the rest stays inline')
      store.update(ids[3], { gitDiff: bigDiff('fresh') })
      check(rawTask(dataDir, ids[3]).gitDiffRef && !rawTask(dataDir, ids[3]).gitDiff, 'a diff produced just now is still written at once')
    })
    check(syncBodies === 0, 'a transaction does not write old bodies itself while the migration runs')
    check(referencesHold(dataDir) && ids.every((id) => rawTask(dataDir, id).gitDiffRef && !residue(dataDir, id).length), 'the migration finishes around the concurrent writes')
  }

  for (const peer of [false, true]) {
    const who = peer ? 'another store' : 'the same store'
    console.log('\n[scenario] ' + who + ' changes, clears or deletes a diff whose body was just written')
    for (const [name, act] of Object.entries({
      change: (store, id) => store.update(id, { gitDiff: bigDiff('newer') }),
      clear: (store, id) => store.update(id, { gitDiff: undefined }),
      empty: (store, id) => store.update(id, { gitDiff: '' }),
      delete: (store, id) => store.delete(id)
    })) {
      const dataDir = makeDir('diff-race-' + name + '-' + peer)
      const ids = legacyIndex(dataDir, 3)
      const store = new loaded.TaskStore(dataDir)
      const actor = peer ? new loaded.TaskStore(dataDir) : store
      const label = name + (peer ? ' by a peer' : '')
      await afterPrepared(store, ids[1], () => { act(actor, ids[1]) })
      const final = new loaded.TaskStore(dataDir)
      const expected = name === 'change' ? bigDiff('newer') : undefined
      check((final.get(ids[1])?.gitDiff || undefined) === expected && (store.get(ids[1])?.gitDiff || undefined) === expected, label + ': the later value wins in memory and after reopen')
      check(name === 'delete' ? !fs.existsSync(path.join(dataDir, 'tasks', ids[1])) : !residue(dataDir, ids[1]).length, label + ': the unused body is removed')
      check(referencesHold(dataDir) && [ids[0], ids[2]].every((id) => final.get(id).gitDiff === bigDiff(id) && rawTask(dataDir, id).gitDiffRef), label + ': the other tasks migrate normally')
      // Without the marker an unreferenced body could be mistaken for a lost reference.
      const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
      if (name === 'clear') {
        delete document.gitDiffRefs
        fs.writeFileSync(indexOf(dataDir), JSON.stringify(document))
        check(!new loaded.TaskStore(dataDir).get(ids[1]).gitDiff, label + ': an older build rewriting the index later does not bring the diff back')
      }
      actor.flush()
    }
  }

  console.log('\n[scenario] an older build clearing an inline diff during the migration is respected')
  {
    const dataDir = makeDir('diff-race-old-build')
    const ids = legacyIndex(dataDir, 2)
    const store = new loaded.TaskStore(dataDir)
    await afterPrepared(store, ids[0], () => {
      const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
      delete document.tasks.find((task) => task.id === ids[0]).gitDiff
      fs.writeFileSync(indexOf(dataDir), JSON.stringify(document))
    })
    check(!store.get(ids[0]).gitDiff && !new loaded.TaskStore(dataDir).get(ids[0]).gitDiff && !diffFiles(dataDir, ids[0]).length, 'the prepared body is not taken for a lost reference')
  }

  console.log('\n[scenario] a prepared body that vanished or changed is never referenced')
  for (const damage of ['removed', 'overwritten']) {
    const dataDir = makeDir('diff-prepared-' + damage)
    const ids = legacyIndex(dataDir, 3)
    const store = new loaded.TaskStore(dataDir)
    await afterPrepared(store, ids[2], () => {
      const file = path.join(dataDir, 'tasks', ids[0], diffFiles(dataDir, ids[0])[0])
      if (damage === 'removed') fs.unlinkSync(file)
      else fs.writeFileSync(file, 'x'.repeat(fs.statSync(file).size))
      store.update(ids[1], { title: 'commit' })
      check(rawTask(dataDir, ids[0]).gitDiff === bigDiff(ids[0]) && rawTask(dataDir, ids[1]).gitDiffRef, damage + ': the commit keeps that text inline and uses the intact body')
    })
    check(referencesHold(dataDir) && rawTask(dataDir, ids[0]).gitDiffRef && new loaded.TaskStore(dataDir).get(ids[0]).gitDiff === bigDiff(ids[0]), damage + ': the next pass writes it again')
  }

  console.log('\n[scenario] a migration that stops halfway resumes, and its leftovers go away')
  {
    const dataDir = makeDir('diff-interrupted')
    const ids = legacyIndex(dataDir, 4)
    const before = fs.readFileSync(indexOf(dataDir), 'utf8')
    const stop = new AbortController()
    await afterPrepared(new loaded.TaskStore(dataDir), ids[2], () => stop.abort(), stop.signal)
    check(fs.readFileSync(indexOf(dataDir), 'utf8') === before && diffFiles(dataDir, ids[0]).length === 1, 'stopping leaves the index alone with a few unreferenced bodies')
    for (const id of ids.slice(0, 2)) fs.writeFileSync(path.join(dataDir, 'tasks', id, diffFiles(dataDir, id)[0] + '.1.dead.tmp'), 'half')
    fs.writeFileSync(path.join(dataDir, 'tasks', ids[2], diffFiles(dataDir, ids[2])[0]), 'damaged')
    const store = new loaded.TaskStore(dataDir)
    store.update(ids[1], { gitDiff: undefined })
    check(!store.get(ids[1]).gitDiff && !diffFiles(dataDir, ids[1]).length, 'clearing a diff after the restart also removes its leftovers')
    let rewritten = 0
    const open = fs.promises.open
    fs.promises.open = async (...args) => { rewritten++; return open(...args) }
    try { await store.externalizeDiffs() } finally { fs.promises.open = open }
    const final = new loaded.TaskStore(dataDir)
    check([ids[0], ids[2], ids[3]].every((id) => final.get(id).gitDiff === bigDiff(id) && !residue(dataDir, id).length) && referencesHold(dataDir), 'the next run finishes the job and sweeps temporary files')
    check(rewritten <= 2 && !final.get(ids[1]).gitDiff, 'intact bodies are reused, damaged ones are rewritten, the cleared diff stays cleared')
  }

  console.log('\n[scenario] a missing or damaged body keeps its reference until it is replaced or cleared')
  for (const damage of ['missing', 'corrupt']) {
    const dataDir = makeDir('diff-' + damage)
    const seed = new loaded.TaskStore(dataDir)
    const text = bigDiff(damage)
    const task = makeTask(seed, damage, { gitDiff: text })
    const other = makeTask(seed, damage + '-other')
    seed.flush()
    const body = path.join(dataDir, 'tasks', task.id, diffFiles(dataDir, task.id)[0])
    const ref = JSON.stringify(rawTask(dataDir, task.id).gitDiffRef)
    if (damage === 'missing') fs.unlinkSync(body)
    else fs.writeFileSync(body, 'damaged')
    const warn = console.warn
    const warnings = []
    try {
      console.warn = (...args) => warnings.push(args)
      const store = new loaded.TaskStore(dataDir)
      check(!store.get(task.id).gitDiff && store.list().length === 2, damage + ': the store opens with an empty diff')
      store.update(other.id, { title: 'unrelated' })
      store.update(task.id, { title: 'same task, diff untouched' })
      store.reload()
      store.flush()
      check(JSON.stringify(rawTask(dataDir, task.id).gitDiffRef) === ref, damage + ': later writes keep the reference')
      const provided = new loaded.IssueStore(dataDir, { taskDocument: () => store.documentForProjection(), noteTaskIndexWritten: () => store.noteIndexWrittenExternally() })
      provided.sync(store.list())
      provided.close()
      check(JSON.stringify(rawTask(dataDir, task.id).gitDiffRef) === ref, damage + ': an Issue acknowledgement keeps the reference')
      check(warnings.length === 1, damage + ': the problem is reported once')
    } finally { console.warn = warn }
    fs.writeFileSync(body, text)
    const healed = new loaded.TaskStore(dataDir)
    check(healed.get(task.id).gitDiff === text, damage + ': restoring the body restores the diff')
    fs.unlinkSync(body)
    try {
      console.warn = () => {}
      const store = new loaded.TaskStore(dataDir)
      store.update(task.id, { gitDiff: undefined })
      check(!rawTask(dataDir, task.id).gitDiffRef && !new loaded.TaskStore(dataDir).get(task.id).gitDiff, damage + ': an explicit clear also drops a dangling reference')
      store.flush()
    } finally { console.warn = warn }
  }

  console.log('\n[scenario] clearing a diff and deleting a task remove the body')
  {
    const dataDir = makeDir('diff-clear')
    const store = new loaded.TaskStore(dataDir)
    for (const empty of [undefined, '']) {
      const task = makeTask(store, 'clear-' + String(empty), { gitDiff: bigDiff('clear') })
      store.update(task.id, { gitDiff: empty })
      check(!rawTask(dataDir, task.id).gitDiff && !rawTask(dataDir, task.id).gitDiffRef && !diffFiles(dataDir, task.id).length, 'clearing with ' + JSON.stringify(empty) + ' removes text, reference and body')
      check(!new loaded.TaskStore(dataDir).get(task.id).gitDiff, 'the cleared diff does not return after reopen')
    }
    const gone = makeTask(store, 'gone', { gitDiff: bigDiff('gone') })
    check(diffFiles(dataDir, gone.id).length === 1, 'the doomed task has a body')
    store.delete(gone.id)
    check(!fs.existsSync(path.join(dataDir, 'tasks', gone.id)), 'deleting the task removes the body with its directory')
    store.flush()
  }

  console.log('\n[scenario] Issue acknowledgements keep diffs external on both paths')
  for (const provider of [true, false]) {
    const label = provider ? 'provider' : 'standalone'
    const dataDir = makeDir('diff-ack-' + label)
    const store = new loaded.TaskStore(dataDir)
    const text = bigDiff(label)
    const task = makeTask(store, label, { gitDiff: text })
    const issues = new loaded.IssueStore(dataDir, provider
      ? { taskDocument: () => store.documentForProjection(), noteTaskIndexWritten: () => store.noteIndexWrittenExternally() }
      : {})
    issues.sync(store.list())
    const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
    check(!document.pendingIssueProjections && issues.runs('iss_' + task.id).length === 1, label + ': the terminal run was projected and acknowledged')
    check(!document.tasks[0].gitDiff && document.tasks[0].gitDiffRef && !('detachedGitDiffs' in document) && diffFiles(dataDir, task.id).length === 1, label + ': the acknowledgement neither inlines the diff nor drops its reference')
    check(store.get(task.id).gitDiff === text && new loaded.TaskStore(dataDir).get(task.id).gitDiff === text, label + ': the live and reopened stores still have the diff')
    store.update(task.id, { title: 'after ack' })
    check(new loaded.TaskStore(dataDir).get(task.id).gitDiff === text, label + ': a write after the acknowledgement keeps the diff')
    issues.close()
    store.flush()
  }

  console.log('\n[scenario] two stores alternating writes keep every diff and do not accumulate derived work')
  {
    const dataDir = makeDir('diff-alternate')
    const first = new loaded.TaskStore(dataDir)
    const ids = Array.from({ length: 6 }, (_, index) => makeTask(first, 'alt-' + index, { gitDiff: bigDiff('alt-' + index) }).id)
    const second = new loaded.TaskStore(dataDir)
    let most = 0
    for (let round = 0; round < 12; round++) {
      const store = round % 2 ? second : first
      store.update(ids[round % ids.length], { gitDiff: bigDiff('round-' + round) })
      most = Math.max(most, JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingTaskSnapshots?.length ?? 0)
    }
    const final = new loaded.TaskStore(dataDir)
    check(ids.every((id, index) => final.get(id).gitDiff === bigDiff('round-' + (index + 6))), 'the latest diff of every task survives')
    check(ids.every((id) => diffFiles(dataDir, id).length === 1), 'superseded bodies are removed')
    check(most <= 1, 'finished derived work from the other store is not registered again')
    first.flush()
    second.flush()
  }

  console.log('\n[scenario] finished derived work left on disk is harmless to repeat')
  {
    const dataDir = makeDir('derived-residue')
    const store = new loaded.TaskStore(dataDir)
    const task = makeTask(store, 'residue', { gitDiff: bigDiff('residue') })
    const snapshot = path.join(dataDir, 'tasks', task.id, 'task.json')
    const contents = () => JSON.stringify(Object.entries(JSON.parse(fs.readFileSync(snapshot, 'utf8'))).sort())
    const before = contents()
    check(JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingTaskSnapshots?.includes(task.id), 'the commit leaves its receipt for the next write')
    const restarted = new loaded.TaskStore(dataDir)
    restarted.flush()
    check(contents() === before && !JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingTaskSnapshots, 'a restart rebuilds the same snapshot and clears the receipt')
    store.delete(task.id)
    check(JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingTaskDeletes?.includes(task.id), 'a deletion also leaves its receipt')
    store.flush()
    check(!JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).pendingTaskDeletes, 'an explicit flush leaves no receipt behind')
  }

  console.log('\n[scenario] event counts stay correct across stores while index writes are merged')
  {
    const dataDir = makeDir('merged-counts')
    const first = new loaded.TaskStore(dataDir)
    const streaming = makeTask(first, 'streaming'), other = makeTask(first, 'other')
    const second = new loaded.TaskStore(dataDir)
    for (let index = 0; index < 5; index++) first.appendEvent(streaming.id, { ts: Date.now(), kind: 'status', text: 'e' + index })
    check(rawTask(dataDir, streaming.id).eventCount === 0 && second.get(streaming.id).eventCount === 5, 'another store reads the durable log before the index catches up')
    second.update(other.id, { title: 'peer commit' })
    first.readEvents(streaming.id)
    check(first.list().find((task) => task.id === streaming.id).eventCount === 5, 'reloading a peer commit does not roll back unflushed counts')
    first.appendEvent(streaming.id, { ts: Date.now(), kind: 'status', text: 'last' })
    first.flush()
    check(rawTask(dataDir, streaming.id).eventCount === 6, 'an explicit flush writes the final count')
    second.flush()
  }

  // An older build (rollback, or an old sidecar still running) rewrites the index
  // without the marker and without any reference, but leaves the body files alone.
  const rewriteAsOldBuild = (dataDir, edit = () => {}) => {
    const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
    delete document.gitDiffRefs
    for (const task of document.tasks) {
      delete task.gitDiffRef
      edit(task)
    }
    fs.writeFileSync(indexOf(dataDir), JSON.stringify(document))
  }
  const evidence = { gitStat: ' a | 1 +', gitSnapshot: { state: 'available', scope: 'workspace', capturedAt: 1 } }
  const snapshotOf = (dataDir, id) => path.join(dataDir, 'tasks', id, 'task.json')
  // The old build also rewrites task.json for every task it touches.
  const dropSnapshotDiff = (dataDir, id) => {
    const snapshot = JSON.parse(fs.readFileSync(snapshotOf(dataDir, id), 'utf8'))
    delete snapshot.gitDiff
    fs.writeFileSync(snapshotOf(dataDir, id), JSON.stringify(snapshot))
  }

  console.log('\n[scenario] references erased by an older build are recovered from the body files')
  {
    const dataDir = makeDir('diff-old-writer')
    const store = new loaded.TaskStore(dataDir)
    const untouched = makeTask(store, 'untouched', { gitDiff: bigDiff('untouched') })
    const touched = makeTask(store, 'touched', { gitDiff: bigDiff('touched'), ...evidence })
    const inline = makeTask(store, 'inline', { gitDiff: bigDiff('inline-old'), ...evidence })
    const small = makeTask(store, 'small', { gitDiff: bigDiff('small-old'), ...evidence })
    const emptied = makeTask(store, 'emptied', { gitDiff: bigDiff('emptied'), ...evidence })
    const cleared = makeTask(store, 'cleared', { gitDiff: bigDiff('cleared'), ...evidence })
    const clearedByOld = makeTask(store, 'cleared-by-old', { gitDiff: bigDiff('cleared-by-old'), ...evidence })
    store.update(cleared.id, { gitDiff: undefined, gitStat: undefined, gitSnapshot: undefined })
    store.flush()
    check(JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).gitDiffRefs === 1, 'the index carries the reference marker')
    dropSnapshotDiff(dataDir, touched.id)
    dropSnapshotDiff(dataDir, clearedByOld.id)
    rewriteAsOldBuild(dataDir, (task) => {
      if (task.id === inline.id) task.gitDiff = bigDiff('inline-new')
      if (task.id === small.id) task.gitDiff = 'small-new'
      if (task.id === emptied.id) task.gitDiff = ''
      if (task.id === clearedByOld.id) { delete task.gitStat; delete task.gitSnapshot }
    })
    const warn = console.warn
    try {
      console.warn = () => {}
      const verify = (current, label) => {
        check(current.get(untouched.id).gitDiff === bigDiff('untouched') && current.get(touched.id).gitDiff === bigDiff('touched'), label + ': erased diffs come back byte for byte')
        check(current.get(inline.id).gitDiff === bigDiff('inline-new') && current.get(small.id).gitDiff === 'small-new', label + ': a newer inline diff wins over the old body')
        check(!current.get(emptied.id).gitDiff && !current.get(cleared.id).gitDiff && !current.get(clearedByOld.id).gitDiff, label + ': cleared diffs stay cleared')
      }
      verify(store, 'running store')
      const reopened = new loaded.TaskStore(dataDir)
      verify(reopened, 'reopened store')
      reopened.update(untouched.id, { title: 'persist the recovery' })
      check(rawTask(dataDir, touched.id).gitDiffRef && JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8')).gitDiffRefs === 1, 'the next write restores references and marker')
      const readdir = fs.readdirSync
      const scanned = []
      try {
        fs.readdirSync = (directory, ...args) => { scanned.push(path.resolve(String(directory))); return readdir(directory, ...args) }
        const settled = new loaded.TaskStore(dataDir)
        verify(settled, 'after the write')
        check(![untouched, touched, inline, small, emptied, cleared, clearedByOld].some((task) => scanned.includes(path.resolve(dataDir, 'tasks', task.id))), 'a marked index never scans task directories')
      } finally { fs.readdirSync = readdir }
      reopened.flush()
    } finally { console.warn = warn }
  }

  console.log('\n[scenario] the standalone IssueStore recovers references before it writes the marker')
  {
    const dataDir = makeDir('diff-old-writer-issues')
    const store = new loaded.TaskStore(dataDir)
    const task = makeTask(store, 'issue-recovery', { gitDiff: bigDiff('issue-recovery'), ...evidence })
    const lost = makeTask(store, 'issue-lost', { gitDiff: bigDiff('issue-lost'), ...evidence })
    store.flush()
    fs.writeFileSync(path.join(dataDir, 'tasks', lost.id, diffFiles(dataDir, lost.id)[0]), 'damaged')
    rewriteAsOldBuild(dataDir)
    const warn = console.warn
    try {
      console.warn = () => {}
      const issues = new loaded.IssueStore(dataDir)
      issues.sync([])
      const document = JSON.parse(fs.readFileSync(indexOf(dataDir), 'utf8'))
      check(!document.pendingIssueProjections && document.gitDiffRefs === 1, 'the acknowledgement was written')
      check(rawTask(dataDir, task.id).gitDiffRef && !rawTask(dataDir, task.id).gitDiff && !rawTask(dataDir, lost.id).gitDiffRef, 'the reference is restored before the marker; a damaged body is not referenced')
      check(new loaded.TaskStore(dataDir).get(task.id).gitDiff === bigDiff('issue-recovery'), 'the diff survives the acknowledgement')
      issues.close()
    } finally { console.warn = warn }
  }

  console.log('\n[scenario] recovery from several or damaged bodies follows a fixed rule')
  {
    const dataDir = makeDir('diff-old-writer-ambiguous')
    const store = new loaded.TaskStore(dataDir)
    const plant = (id, text) => fs.writeFileSync(path.join(dataDir, 'tasks', id, 'git-diff-' + createHash('sha256').update(text).digest('hex') + '.patch'), text)
    const confirmed = makeTask(store, 'confirmed', { gitDiff: bigDiff('confirmed'), ...evidence })
    const ambiguous = makeTask(store, 'ambiguous', { gitDiff: bigDiff('ambiguous'), ...evidence })
    const damaged = makeTask(store, 'damaged', { gitDiff: bigDiff('damaged'), ...evidence })
    store.flush()
    fs.writeFileSync(path.join(dataDir, 'tasks', damaged.id, diffFiles(dataDir, damaged.id)[0]), 'damaged')
    for (const task of [confirmed, ambiguous]) plant(task.id, bigDiff('leftover'))
    dropSnapshotDiff(dataDir, ambiguous.id)
    rewriteAsOldBuild(dataDir)
    const warn = console.warn
    const warnings = []
    try {
      console.warn = (...args) => warnings.push(args)
      const reopened = new loaded.TaskStore(dataDir)
      check(reopened.get(confirmed.id).gitDiff === bigDiff('confirmed'), 'of several bodies the one matching task.json is restored')
      check(!reopened.get(ambiguous.id).gitDiff && !reopened.get(damaged.id).gitDiff, 'without confirmation, or with a wrong digest, nothing is restored')
      reopened.reload()
      reopened.update(confirmed.id, { title: 'still writable' })
      check(warnings.length === 2, 'each unresolved task is reported once')
      check(diffFiles(dataDir, ambiguous.id).length === 2, 'unresolved bodies are kept for manual recovery')
      reopened.flush()
    } finally { console.warn = warn }
  }

  console.log('\n[scenario] a snapshot older than the index cannot revive a replaced or cleared diff')
  {
    const dataDir = makeDir('diff-old-writer-stale-snapshot')
    const store = new loaded.TaskStore(dataDir)
    const replaced = makeTask(store, 'replaced', { gitDiff: bigDiff('old-replaced'), ...evidence })
    const cleared = makeTask(store, 'cleared', { gitDiff: bigDiff('old-cleared'), ...evidence })
    store.flush()
    // The process dies after publishing the index, before sweeping the old body and rewriting task.json.
    const leftovers = [replaced, cleared].flatMap(({ id }) => [snapshotOf(dataDir, id), path.join(dataDir, 'tasks', id, diffFiles(dataDir, id)[0])])
      .map((file) => [file, fs.readFileSync(file)])
    store.update(replaced.id, { gitDiff: bigDiff('new-replaced'), gitStat: ' a | 2 +', gitSnapshot: { ...evidence.gitSnapshot, capturedAt: 2 } })
    store.update(cleared.id, { gitDiff: undefined, gitStat: undefined, gitSnapshot: undefined })
    store.flush()
    for (const [file, bytes] of leftovers) fs.writeFileSync(file, bytes)
    rewriteAsOldBuild(dataDir)
    const warn = console.warn
    try {
      console.warn = () => {}
      const reopened = new loaded.TaskStore(dataDir)
      check(!reopened.get(replaced.id).gitDiff && diffFiles(dataDir, replaced.id).length === 2, 'the replaced diff is not revived and both bodies are kept')
      check(!reopened.get(cleared.id).gitDiff, 'the cleared diff stays cleared')
      reopened.flush()
    } finally { console.warn = warn }
  }

  console.log('\n[scenario] raw index readers can restore a diff without seeing the reference')
  {
    const { hydrateRawTask } = await import(pathToFileURL(path.join(bundleDir, 'task-index-io.cjs')).href)
    const dataDir = makeDir('diff-raw-reader')
    const store = new loaded.TaskStore(dataDir)
    const task = makeTask(store, 'raw', { gitDiff: bigDiff('raw') })
    const restored = hydrateRawTask(path.join(dataDir, 'tasks'), rawTask(dataDir, task.id))
    check(restored.gitDiff === bigDiff('raw') && !('gitDiffRef' in restored), 'the sidecar view of a stored task is unchanged')
    store.flush()
  }
} finally {
  try { fs.rmSync(bundleDir, { recursive: true, force: true }) } catch {}
  try { fs.rmSync(dataRoot, { recursive: true, force: true }) } catch {}
}

console.log('\nAcceptance after persistence fixes: all checks above must pass with two instances and real two-process races; stale updates cannot revive deleted tasks; one dedupe key must return one Task and one Issue; projection retries must retain comments, metadata, and workflow overrides.')
if (failed) {
  console.error(`SMOKE PERSISTENCE: ${failed} check(s) failed (current implementation reproduction)`)
  process.exitCode = 1
} else {
  console.log('SMOKE PERSISTENCE: all checks passed')
}

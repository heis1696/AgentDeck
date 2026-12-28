import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-checkpoint-code-'))
const disk = path.join(temp, 'data')
const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'missing-git-config'), GIT_TERMINAL_PROMPT: '0' }
const git = (where, ...args) => execFileSync('git', args, { cwd: where, env: gitEnv, encoding: 'utf8', windowsHide: true }).trimEnd()
const write = (where, file, value) => fs.writeFileSync(path.join(where, file), value)
const read = (where, file) => fs.readFileSync(path.join(where, file), 'utf8')
const exists = (where, file) => fs.existsSync(path.join(where, file))
const workspace = name => {
  const directory = path.join(temp, name)
  fs.mkdirSync(directory)
  return directory
}
const identity = { pid: process.pid, instance: 'smoke', token: 'test-owner' }
const task = (id, workdir, more = {}) => ({ id, issueId: 'issue-fixture', workdir, status: 'done', backend: 'opencode',
  runId: `run-${id}`, executionOwner: identity, ...more })
const scope = (current, events = [], workers = [], kind = 'turn') => ({ current, conversation: '', digest: 'scope-v1', gaps: [],
  point: { id: `point-${kind}`, kind, label: kind, sourceTaskId: current.id, stageTaskId: current.id, stage: 1, sessionIndex: 0, throughSeq: 0 },
  sessions: events.length ? [{ task: current, events }] : [], workers })
const row = (view, name) => {
  const found = view.files.find(item => item.path === name)
  assert.ok(found, `missing ${name}: ${JSON.stringify(view)}`)
  return found
}

try {
  // The runtime Git helper inherits this process's environment. All calls and
  // fixture setup are local and isolated from the machine's Git config.
  Object.assign(process.env, gitEnv)
  const bundle = path.join(temp, 'checkpoint.cjs')
  await build({ stdin: { resolveDir: process.cwd(), contents: [
    './src/main/checkpoint-code.ts', './src/main/execution/turn-events.ts',
    './src/main/git/apply-delivery.ts', './src/main/git/worktree-metadata.ts'
  ].map(file => `export * from ${JSON.stringify(file)}`).join('\n') }, platform: 'node', bundle: true, outfile: bundle,
  plugins: [{ name: 'desktop', setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'mock' }))
    builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({ contents: `export const app = { getPath: () => ${JSON.stringify(disk)} }` }))
  } }] })
  const { createTurnEvents, previewCheckpointCode: preview, restoreCheckpointCode: restore,
    mergeBranchIntoWorkdir, registerWorktreeGeneration, writeMetadata } = createRequire(import.meta.url)(bundle)

  async function turn(owner, turnId, play) {
    fs.mkdirSync(path.join(disk, 'tasks', owner.id), { recursive: true })
    const events = []
    const claim = { taskId: owner.id, runId: owner.runId, owner: identity }
    let current = true
    let revoked
    let finish
    const finished = new Promise(resolve => { finish = resolve })
    const noop = () => {}
    const callbacks = createTurnEvents({
      taskOf: () => ({ ...owner, status: 'running' }), claimOf: () => current ? claim : undefined, isCurrentRun: () => current,
      lifecycle: () => ({ accepts: () => true, setStatus: noop, resolveResume: finish }),
      register: noop, revoke: batch => batch.dispose(), forget: noop,
      isCancelling: () => false, isShuttingDown: () => false, stagePendingEvents: () => true,
      clearPendingEvents: noop, updateIf: noop, observeToolCall: noop, pushEvent: noop, pushTask: noop,
      sniffDelegates: noop, touchWatchdog: noop,
      appendEvents(_id, batch) {
        const committed = batch.map((item, index) => ({ ...item, seq: events.length + index + 1 }))
        events.push(...JSON.parse(JSON.stringify(committed)))
        return committed
      }
    })({ taskId: owner.id, claim, router: { closeTurn: noop, abandonTurn: finish }, token: { generation: 1 },
      stamp: { id: turnId, seq: 1 }, onRevokeRegister: fn => { revoked = fn } })
    const event = (name, data) => callbacks.onEvent({ kind: 'tool', text: name, ts: Date.now(), data })
    const start = (toolId, file, from, to) => event('edit', { phase: 'started', toolId, args: { filePath: file, oldString: from, newString: to } })
    const result = (toolId, file, ok = true) => event('edit', { phase: 'result', toolId, ok, edit: { file } })
    play({ start, result, event, retire() { current = false; revoked() } })
    callbacks.onTurnEnd({ ok: true, response: '' })
    await finished
    return events
  }

  const top = workspace('top')
  const owner = task('leader', top)
  const original = 'user CRLF\r\nagent value\nuntouched\r\n'
  write(top, 'mixed.txt', original)
  write(top, 'second.txt', 'old\n')
  write(top, 'untouched.txt', 'user file\n')
  const events = await turn(owner, 'one', ({ start, result }) => {
    start('first', 'mixed.txt', 'agent value', 'middle')
    write(top, 'mixed.txt', original.replace('agent value', 'middle'))
    result('first', 'mixed.txt')
    start('second', 'second.txt', 'old', 'new')
    write(top, 'second.txt', 'new\n')
    result('second', 'second.txt')
  })
  const more = await turn(owner, 'two', ({ start, result, event }) => {
    start('first', 'mixed.txt', 'middle', 'latest')
    write(top, 'mixed.txt', original.replace('agent value', 'latest'))
    result('first', 'mixed.txt')
    write(top, 'failed.txt', 'before\n')
    start('failed', 'failed.txt', 'before', 'changed')
    write(top, 'failed.txt', 'changed\n')
    result('failed', 'failed.txt', false)
    write(top, 'late.txt', 'already changed\n')
    start('late', 'late.txt', 'before', 'already changed')
    result('late', 'late.txt')
    const token = events.find(item => item.data?.hostCheckpointEdit).data.hostCheckpointEdit
    event('edit', { phase: 'result', toolId: 'forged', ok: true, edit: { file: 'forged.txt' }, hostCheckpointEdit: token })
    start('escape', path.join(temp, 'outside.txt'), 'before', 'after')
    result('escape', path.join(temp, 'outside.txt'))
  })
  assert.equal(more.find(event => event.data?.toolId === 'forged').data.hostCheckpointEdit, undefined)
  const stage = scope(owner, [...events, ...more], [], 'stage')
  const stageView = await preview(stage)
  const mixed = row(stageView, 'mixed.txt')
  const second = row(stageView, 'second.txt')
  assert.ok(mixed.restorable && mixed.diff.includes('+agent value\n'))
  assert.ok(second.restorable)
  assert.ok(['failed.txt', 'late.txt', 'forged.txt'].every(name => !row(stageView, name).restorable))
  assert.ok(stageView.gaps.length)
  assert.equal(row(await preview(scope(owner, events)), 'mixed.txt').restorable, false, 'a later turn protects the same file')
  await assert.rejects(restore(stage, stageView.revision, [mixed.id, 'bogus'], () => {}), /证据/)
  assert.equal(read(top, 'mixed.txt'), original.replace('agent value', 'latest'))
  await assert.rejects(restore({ ...stage, digest: 'scope-v2' }, stageView.revision, [second.id], () => {}), /过期/)
  assert.deepEqual(await restore(stage, stageView.revision, [mixed.id], () => {}), ['mixed.txt'])
  assert.equal(read(top, 'mixed.txt'), original)
  assert.equal(read(top, 'second.txt'), 'new\n')
  assert.equal(read(top, 'untouched.txt'), 'user file\n')
  await assert.rejects(restore(stage, stageView.revision, [second.id], () => {}), /过期/)

  const current = await preview(stage)
  fs.utimesSync(path.join(top, 'second.txt'), new Date('2025-01-01'), new Date('2025-01-01'))
  assert.equal(row(await preview(stage), 'second.txt').restorable, false, 'same bytes with a later write stamp are stale')
  await assert.rejects(restore(stage, current.revision, [second.id], () => {}), /过期/)
  const stale = await turn(owner, 'retired', ({ start, result, retire }) => {
    write(top, 'retired.txt', 'before')
    start('retired', 'retired.txt', 'before', 'after')
    retire()
    write(top, 'retired.txt', 'after')
    result('retired', 'retired.txt')
  })
  assert.ok(stale.every(item => !item.data?.hostCheckpointEdit))

  const claude = task('writer', top, { backend: 'claude' })
  const creates = await turn(claude, 'write', ({ event }) => {
    event('Write', { phase: 'started', toolId: 'new', args: JSON.stringify({ file_path: 'made.txt', content: 'created\r\n' }) })
    write(top, 'made.txt', 'created\r\n')
    event('', { phase: 'result', toolId: 'new', ok: true, edit: { file: 'made.txt' } })
  })
  const createScope = scope(claude, creates)
  const createView = await preview(createScope)
  assert.ok(row(createView, 'made.txt').restorable)
  assert.deepEqual(await restore(createScope, createView.revision, [row(createView, 'made.txt').id], () => {}), ['made.txt'])
  assert.ok(!exists(top, 'made.txt'))

  async function twoEdits(names) {
    return turn(owner, `turn-${names[0]}`, ({ start, result }) => {
      for (const name of names) {
        write(top, name, 'before\n')
        start(name, name, 'before', 'after')
        write(top, name, 'after\n')
        result(name, name)
      }
    })
  }
  const partialScope = scope(owner, await twoEdits(['a.txt', 'b.txt']))
  const partial = await preview(partialScope)
  await assert.rejects(restore(partialScope, partial.revision, ['a.txt', 'b.txt'].map(name => row(partial, name).id), () => {
    if (exists(top, 'a.txt') && read(top, 'a.txt') === 'before\n') write(top, 'b.txt', 'my concurrent change\n')
  }), error => {
    assert.deepEqual(error.restored, ['a.txt'])
    assert.match(error.message, /b\.txt/)
    return true
  })
  assert.equal(read(top, 'a.txt'), 'before\n')
  assert.equal(read(top, 'b.txt'), 'my concurrent change\n')

  const raceScope = scope(owner, await twoEdits(['race.txt']))
  const race = await preview(raceScope)
  await assert.rejects(restore(raceScope, race.revision, [row(race, 'race.txt').id], () => {
    if (!exists(top, 'race.txt')) write(top, 'race.txt', 'concurrent replacement\n')
  }), /原文件保存在/)
  assert.equal(read(top, 'race.txt'), 'concurrent replacement\n')
  const journal = fs.readdirSync(top).find(name => name.startsWith('.agentdeck-checkpoint-'))
  assert.equal(read(top, path.join(journal, 'original')), 'after\n')

  const openScope = scope(owner, await twoEdits(['open.txt']))
  const openView = await preview(openScope)
  const descriptor = fs.openSync(path.join(top, 'open.txt'), 'r+')
  try {
    await assert.rejects(restore(openScope, openView.revision, [row(openView, 'open.txt').id], () => {
      if (!exists(top, 'open.txt')) fs.writeSync(descriptor, Buffer.from('dirty\n'), 0, 6, 0)
    }), /open\.txt/)
    assert.equal(read(top, 'open.txt'), 'dirty\n')
  } finally { fs.closeSync(descriptor) }

  const linkScope = scope(owner, await twoEdits(['link.txt']))
  const outside = workspace('outside')
  write(outside, 'host.txt', 'safe\n')
  fs.unlinkSync(path.join(top, 'link.txt'))
  fs.linkSync(path.join(outside, 'host.txt'), path.join(top, 'link.txt'))
  assert.equal(row(await preview(linkScope), 'link.txt').restorable, false)
  assert.equal(read(outside, 'host.txt'), 'safe\n')
  fs.mkdirSync(path.join(top, 'parent'))
  const junctionScope = scope(owner, await twoEdits(['parent/file.txt']))
  fs.renameSync(path.join(top, 'parent'), path.join(top, 'parent-old'))
  write(outside, 'file.txt', 'after\n')
  fs.symlinkSync(outside, path.join(top, 'parent'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(row(await preview(junctionScope), 'parent/file.txt').restorable, false)
  assert.equal(read(outside, 'file.txt'), 'after\n')
  fs.unlinkSync(path.join(top, 'parent'))

  function gitFixture(name) {
    const root = workspace(name)
    git(root, 'init', '-b', 'main')
    git(root, 'config', 'user.name', 'checkpoint smoke')
    git(root, 'config', 'user.email', 'checkpoint-smoke@example.invalid')
    git(root, 'config', 'core.autocrlf', 'false')
    git(root, 'config', 'core.hooksPath', path.join(temp, 'nonexistent-hooks'))
    for (const file of ['work.txt', 'removable.txt', 'staged.txt']) write(root, file, 'baseline\r\nsecond\n')
    git(root, 'add', '--', '.')
    git(root, 'commit', '-m', 'fixture baseline')
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n.agentdeck-worktrees/\n')
    return root
  }

  async function worktree(root, ownerTaskId, branch, base) {
    const folder = path.join(root, '.agentdeck-worktrees', ownerTaskId)
    git(root, 'worktree', 'add', '-b', branch, folder, base)
    const generationId = await registerWorktreeGeneration(root, folder)
    assert.ok(generationId)
    const info = { ownerTaskId, path: folder, repoDir: root, branch, generationId, baseSha: base, createdAt: Date.now(), cleanupStatus: 'active' }
    writeMetadata(info)
    return info
  }

  const gitRoot = gitFixture('repository')
  const lead = task('git-leader', gitRoot, { integration: { branch: 'main', mode: 'merged_to_base' } })
  const head = git(gitRoot, 'rev-parse', 'HEAD')
  const wt = await worktree(gitRoot, 'worker', 'agentdeck/worker', head)
  write(wt.path, 'replayed.txt', 'leader-only replay\n')
  git(wt.path, 'add', '--', 'replayed.txt')
  git(wt.path, 'commit', '-m', 'fixture uncommitted leader replay')
  wt.baseSha = git(wt.path, 'rev-parse', 'HEAD')
  wt.replay = { commitSha: wt.baseSha, files: 1, at: Date.now() }
  writeMetadata(wt)
  write(gitRoot, 'replayed.txt', 'leader-only replay\n')
  write(gitRoot, 'staged.txt', 'user staged\n')
  git(gitRoot, 'add', '--', 'staged.txt')
  const staged = git(gitRoot, 'diff', '--cached', '--binary')
  write(wt.path, 'work.txt', 'worker\r\nsecond\n')
  write(wt.path, 'added.txt', 'new file\n')
  fs.unlinkSync(path.join(wt.path, 'removable.txt'))
  git(wt.path, 'add', '--', 'work.txt', 'added.txt', 'removable.txt')
  git(wt.path, 'commit', '-m', 'fixture worker delta')
  const source = git(wt.path, 'rev-parse', 'HEAD')
  const endedAt = Date.now()
  const delivery = await mergeBranchIntoWorkdir(gitRoot, wt.branch, { expectedBranch: 'main', expectedSourceSha: source,
    taskId: lead.issueId, replayBaseSha: wt.replay.commitSha })
  assert.ok(delivery.ok && delivery.deliverySha, JSON.stringify(delivery))
  const worker = task(wt.ownerTaskId, wt.path, { issueId: 'worker-issue', familyId: lead.issueId, endedAt,
    parentTaskId: lead.id, worktree: { ...wt, mergedIntoBranch: 'main', mergedAt: Date.now() } })
  const workerScope = scope(lead, [], [worker], 'worker')
  const workerView = await preview(workerScope)
  assert.deepEqual(workerView.files.map(file => file.path), ['added.txt', 'removable.txt', 'work.txt'], JSON.stringify(workerView))
  assert.ok(workerView.files.every(file => file.restorable), JSON.stringify(workerView))
  git(gitRoot, 'add', '--', 'work.txt')
  assert.match(row(await preview(workerScope), 'work.txt').reason, /暂存/)
  git(gitRoot, 'update-index', '--cacheinfo', `100644,${git(gitRoot, 'rev-parse', 'HEAD:work.txt')},work.txt`)
  git(gitRoot, 'update-ref', `refs/heads/${wt.branch}`, wt.baseSha, source)
  assert.ok((await preview(workerScope)).gaps.length, 'a moved source branch invalidates the delivery')
  git(gitRoot, 'update-ref', `refs/heads/${wt.branch}`, source, wt.baseSha)
  for (const tree of [{ ...worker.worktree, generationId: 'different' }, { ...worker.worktree, replay: undefined },
    { ...worker.worktree, mergedIntoBranch: 'other' }]) {
    assert.ok((await preview(scope(lead, [], [{ ...worker, worktree: tree }], 'worker'))).gaps.length)
  }
  const unsettled = await preview(scope(lead, [], [{ ...worker, deliveryIntegrationNeedsReview: true }], 'worker'))
  assert.ok(unsettled.gaps.length)
  assert.ok((await preview(scope(lead, [], [{ ...worker, endedAt: Date.now(), runId: 'later-run' }], 'worker'))).gaps.length)
  const receiptFile = path.join(gitRoot, '.git', 'agentdeck-checkpoint-deliveries', `${delivery.deliverySha}.json`)
  assert.ok(fs.existsSync(receiptFile))
  fs.renameSync(receiptFile, `${receiptFile}.hidden`)
  assert.ok((await preview(workerScope)).gaps.length, 'legacy private snapshot does not prove applied bytes')
  fs.renameSync(`${receiptFile}.hidden`, receiptFile)
  // Source cleanup is performed only in the fixture, after real application.
  git(gitRoot, 'worktree', 'remove', wt.path)
  git(gitRoot, 'branch', '-D', wt.branch)
  worker.worktree.cleanupStatus = 'removed'
  assert.ok(row(await preview(workerScope), 'work.txt').restorable, 'proof survives normal source cleanup')
  write(gitRoot, 'added.txt', 'user later change\n')
  write(gitRoot, 'untracked.txt', 'user untracked\n')
  const changed = await preview(workerScope)
  assert.equal(row(changed, 'added.txt').restorable, false)
  await assert.rejects(restore(workerScope, workerView.revision, [row(workerView, 'work.txt').id], () => {}), /过期/)
  const restoredFiles = ['work.txt', 'removable.txt']
  assert.deepEqual(await restore(workerScope, changed.revision, restoredFiles.map(name => row(changed, name).id), () => {}), restoredFiles)
  assert.equal(read(gitRoot, 'work.txt'), 'baseline\r\nsecond\n')
  assert.equal(read(gitRoot, 'removable.txt'), 'baseline\r\nsecond\n')
  assert.equal(read(gitRoot, 'added.txt'), 'user later change\n')
  assert.equal(read(gitRoot, 'replayed.txt'), 'leader-only replay\n')
  assert.equal(read(gitRoot, 'untracked.txt'), 'user untracked\n')
  assert.equal(git(gitRoot, 'diff', '--cached', '--binary'), staged)
  assert.equal(git(gitRoot, 'rev-parse', 'HEAD'), head)
  assert.ok(fs.existsSync(receiptFile))

  const managedRoot = gitFixture('managed')
  const managedBase = git(managedRoot, 'rev-parse', 'HEAD')
  const target = await worktree(managedRoot, 'target', 'agentdeck/task-target', managedBase)
  const managedSource = await worktree(managedRoot, 'managed-source', 'agentdeck/managed-source', managedBase)
  const managedLead = task('target', target.path, { worktree: target, integration: { branch: target.branch, mode: 'integration_branch' } })
  write(managedSource.path, 'work.txt', 'managed worker\n')
  git(managedSource.path, 'add', '--', 'work.txt')
  git(managedSource.path, 'commit', '-m', 'fixture managed worker delta')
  const managedEndedAt = Date.now()
  const landed = await mergeBranchIntoWorkdir(target.path, managedSource.branch, { taskId: managedLead.issueId,
    expectedBranch: target.branch, managedTarget: target })
  assert.ok(landed.ok && landed.deliverySha, JSON.stringify(landed))
  const managedWorker = task(managedSource.ownerTaskId, managedSource.path, { parentTaskId: managedLead.id, endedAt: managedEndedAt,
    worktree: { ...managedSource, mergedIntoBranch: target.branch, mergedAt: Date.now() } })
  const managedScope = scope(managedLead, [], [managedWorker], 'worker')
  assert.ok((await preview({ ...managedScope, current: { ...managedLead, worktree: { ...target, generationId: 'another' } } })).gaps.length)
  const managedView = await preview(managedScope)
  assert.ok(row(managedView, 'work.txt').restorable, JSON.stringify(managedView))
  await restore(managedScope, managedView.revision, [row(managedView, 'work.txt').id], () => {})
  assert.equal(read(target.path, 'work.txt'), 'baseline\r\nsecond\n')
  assert.equal(git(target.path, 'rev-parse', 'HEAD'), landed.deliverySha)
  assert.equal(git(target.path, 'diff', '--cached', '--binary'), '')
  console.log('checkpoint code: host tool edits, stale previews, partial writes, private Git delivery, replay, staged state and worktree ownership passed')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 4 })
}

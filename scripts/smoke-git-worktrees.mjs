import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-worktrees-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-worktrees-'))

function data(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.data
}

function failure(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result))
  assert.equal(result.code, code, result.error)
  return result.error
}

let passed = 0
function pass(name) {
  passed++
  console.log('[ok] ' + name)
}

try {
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name]
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C'
  })
  const modules = ['worktrees', 'guard', 'exec', 'output']
  const entryPoints = modules.map(name => path.join(root, 'src/main/git-ui', name + '.ts'))
  entryPoints.push(path.join(root, 'src/shared/path-key.ts'))
  await build({
    entryPoints, bundle: true, platform: 'node', format: 'cjs', outdir: temp,
    outbase: path.join(root, 'src'), outExtension: { '.js': '.cjs' }
  })
  const load = createRequire(import.meta.url)
  const { listWorktrees, worktreeOp, worktreeReveal } = load(path.join(temp, 'main/git-ui/worktrees.cjs'))
  const { guardDirectory, detectConflict } = load(path.join(temp, 'main/git-ui/guard.cjs'))
  const { runGitStream } = load(path.join(temp, 'main/git-ui/exec.cjs'))
  const { GitOutput } = load(path.join(temp, 'main/git-ui/output.cjs'))
  const { sharedPathKey } = load(path.join(temp, 'shared/path-key.cjs'))

  const target = name => path.join(temp, name)
  const dir = target('repo root')
  fs.mkdirSync(dir)
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000
  }).trim()
  git('init', '--initial-branch=main')
  git('config', 'user.name', 'Worktree Smoke')
  git('config', 'user.email', 'worktree@example.invalid')
  git('config', 'core.autocrlf', 'false')
  fs.writeFileSync(path.join(dir, 'tracked.txt'), 'initial\n')
  git('add', '--all')
  git('commit', '-m', 'initial')
  const base = git('rev-parse', 'HEAD')
  git('branch', 'existing')
  git('commit', '--allow-empty', '-m', 'second')
  const head = git('rev-parse', 'HEAD')
  const guard = dir => guardDirectory({ store: { list: () => [] }, issueStore: { get: () => undefined } }, dir)
  const ctx = await guard(dir)
  const { gitDir } = ctx
  const output = new GitOutput(temp)
  const write = {
    gitDir, git: (args, opts) => runGitStream(dir, args, opts),
    trashFile: async () => {}, conflictKind: () => detectConflict(gitDir), output
  }
  const calls = []
  const deps = {
    showItemInFolder: dir => calls.push(['reveal', dir]),
    openPath: async dir => { calls.push(['open', dir]); return '' }
  }
  const list = async (context = ctx) => data(await listWorktrees(context))
  const op = input => worktreeOp(write, ctx, { dir, ...input }, deps)
  const add = (path, options = {}) => op({ op: 'add', path, ...options })
  const remove = (path, force = false) => op({ op: 'remove', path, force })
  const find = (items, dir) => items.find(item => sharedPathKey(item.path) === sharedPathKey(dir))

  const linked = target('linked tree')
  const detached = target('detached')
  const locked = target('locked')
  const managed = path.join(dir, '.agentdeck-worktrees', 'task')
  git('worktree', 'add', '-b', 'occupied', linked)
  git('worktree', 'add', '--detach', detached, base)
  git('worktree', 'add', '-b', 'locked-branch', locked)
  git('worktree', 'lock', '--reason', 'keep this tree', locked)
  fs.writeFileSync(path.join(linked, 'tracked.txt'), 'changed\n')
  const first = await list()
  assert.equal(first.items.length, 4)
  for (const key of ['repoDir', 'mainPath', 'currentPath']) assert.equal(sharedPathKey(first[key]), sharedPathKey(dir))
  const main = find(first.items, dir)
  assert.equal(main.kind, 'main')
  assert.equal(main.current, true)
  assert.equal(main.branch, 'main')
  assert.equal(main.dirty, undefined)
  assert.equal(main.headSha, head)
  const occupied = find(first.items, linked)
  assert.equal(occupied.kind, 'linked')
  assert.equal(occupied.current, false)
  assert.equal(occupied.branch, 'occupied')
  assert.equal(occupied.detached, false)
  assert.equal(occupied.headSha, head)
  assert.equal(occupied.dirty, true)
  const free = find(first.items, detached)
  assert.equal(free.detached, true)
  assert.equal(free.branch, undefined)
  assert.equal(free.headSha, base)
  assert.equal(free.dirty, false)
  assert.equal(find(first.items, locked).locked, true)
  assert.equal(find(first.items, locked).lockReason, 'keep this tree')
  const linkedCtx = await guard(linked)
  const fromLinked = await list(linkedCtx)
  assert.equal(find(fromLinked.items, linked).current, true)
  assert.equal(find(fromLinked.items, dir).current, false)
  git('worktree', 'add', '-b', 'task-branch', managed)
  const task = find((await list()).items, managed)
  assert.equal(task.kind, 'managed')
  assert.equal(task.dirty, undefined)
  assert.equal(task.taskId, undefined)
  pass('listWorktrees')

  const created = target('new branch')
  const existing = target('existing branch')
  const loose = target('loose')
  fs.mkdirSync(existing)
  assert.equal(data(await add(created, { newBranch: 'feature/new', startPoint: base })).branch, 'feature/new')
  assert.equal(git('-C', created, 'symbolic-ref', '--short', 'HEAD'), 'feature/new')
  assert.equal(git('-C', created, 'rev-parse', 'HEAD'), base)
  assert.equal(data(await add(existing, { branch: 'existing' })).branch, 'existing')
  assert.equal(git('-C', existing, 'symbolic-ref', '--short', 'HEAD'), 'existing')
  assert.equal(git('-C', existing, 'rev-parse', 'HEAD'), base)
  assert.equal(data(await add(loose)).branch, undefined)
  assert.equal(git('-C', loose, 'rev-parse', 'HEAD'), head)
  assert.equal(find((await list()).items, loose).detached, true)
  const rejected = target('rejected')
  failure(await add(rejected, { branch: 'occupied' }), 'bad-request')
  failure(await add(rejected, { branch: 'missing' }), 'not-found')
  failure(await add(rejected, { newBranch: 'main' }), 'bad-request')
  failure(await add(rejected, { newBranch: '-invalid' }), 'bad-request')
  failure(await add(rejected, { startPoint: 'missing' }), 'not-found')
  failure(await add(linked), 'bad-request')
  failure(await add('relative'), 'bad-request')
  failure(await add(path.join(dir, '.agentdeck-worktrees', 'other')), 'bad-request')
  assert.equal(fs.existsSync(rejected), false)
  fs.mkdirSync(rejected)
  fs.writeFileSync(path.join(rejected, 'file'), 'data')
  assert.equal(failure(await add(rejected), 'bad-request'), '目标目录非空')
  pass('add')

  data(await remove(created))
  assert.equal(fs.existsSync(created), false)
  git('show-ref', '--verify', 'refs/heads/feature/new')
  fs.writeFileSync(path.join(detached, 'untracked.txt'), 'new')
  assert.match(failure(await remove(detached), 'dirty-worktree'), /1 个未提交改动/)
  assert.equal(fs.existsSync(path.join(detached, 'untracked.txt')), true)
  fs.writeFileSync(path.join(linked, 'untracked.txt'), 'new')
  assert.match(failure(await remove(linked), 'dirty-worktree'), /2 个未提交改动/)
  assert.equal(fs.existsSync(linked), true)
  failure(await remove(dir), 'bad-request')
  const linkedWrite = { ...write, gitDir: linkedCtx.gitDir, git: (args, opts) => runGitStream(linkedCtx.dir, args, opts) }
  failure(await worktreeOp(linkedWrite, linkedCtx, { op: 'remove', dir: linked, path: dir }, deps), 'bad-request')
  data(await remove(linked, true))
  assert.equal(fs.existsSync(linked), false)
  git('show-ref', '--verify', 'refs/heads/occupied')
  failure(await remove(locked, true), 'bad-request')
  failure(await remove(managed, true), 'readonly-managed')
  failure(await remove(rejected), 'not-found')
  pass('remove')

  fs.rmSync(detached, { recursive: true, force: true })
  failure(await worktreeReveal(ctx, { op: 'open', dir, path: detached }, deps), 'not-found')
  assert.match(data(await remove(detached)).summary, /仅清理登记/)
  assert.equal(find((await list()).items, detached), undefined)
  fs.rmSync(loose, { recursive: true, force: true })
  assert.equal(find((await list()).items, loose).prunable, true)
  const pruned = data(await op({ op: 'prune' }))
  assert.ok(pruned.pruned.includes('loose'), JSON.stringify(pruned))
  assert.equal(find((await list()).items, loose), undefined)
  assert.deepEqual(data(await op({ op: 'prune' })).pruned, [])
  pass('prune')

  for (const op of ['reveal', 'open']) {
    failure(await worktreeReveal(ctx, { op, dir, path: rejected }, deps), 'bad-request')
    const result = data(await worktreeReveal(ctx, { op, dir, path: existing }, deps))
    assert.equal(sharedPathKey(result.path), sharedPathKey(existing))
  }
  assert.deepEqual(calls.map(([op, dir]) => [op, sharedPathKey(dir)]),
    [['reveal', sharedPathKey(existing)], ['open', sharedPathKey(existing)]])
  pass('reveal / open')
  console.log(passed + ' worktree groups passed')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}

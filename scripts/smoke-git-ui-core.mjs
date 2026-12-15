import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-ui-core-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-ui-core-'))
const dir = path.join(temp, '中文 repo')
const wt = path.join(dir, '.agentdeck-worktrees', 'task')
const file = '中文 文件.txt'
const write = (name, text) => fs.writeFileSync(path.join(dir, name), text)
const read = name => fs.readFileSync(path.join(dir, name), 'utf8')
const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
const data = result => { assert.equal(result.ok, true, result.error); return result.data }
const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
const tasks = []
let service
try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome, { recursive: true })
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name]
  // exec.ts 刻意剥离 GIT_CONFIG_GLOBAL/SYSTEM，须同时隔离 HOME/USERPROFILE/XDG_CONFIG_HOME
  // 才能防止无身份提交用例泄漏宿主机 ~/.gitconfig
  Object.assign(process.env, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0'
  })
  const outfile = path.join(temp, 'core.cjs')
  await build({
    stdin: { contents: ['index', 'lock', 'exec', 'output', 'sync'].map(name => `export * from './src/main/git-ui/${name}'`).join('\n') + `
      export * from './src/shared/git-ui'
      export * from './src/main/ipc/git-ui'
      export { handlers } from 'electron'`, resolveDir: root },
    plugins: [{ name: 'ipc-stub', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `export const handlers = new Map(); export const ipcMain = { handle: (name, fn) => handlers.set(name, fn) }`
      }))
    } }],
    bundle: true, platform: 'node', format: 'cjs', outfile
  })
  const { GitWorkbenchService, GitOutput, parsePorcelainV2Z, runGitStream, withRepoWriteLock, registerGitUiIpc, handlers } = createRequire(import.meta.url)(outfile)
  const { sanitizeGitOutput, sync } = createRequire(import.meta.url)(outfile)
  assert.equal(sanitizeGitOutput('https://abc@host http://user:pass@host'), 'https://***@host http://***@host')
  assert.equal(sanitizeGitOutput('Authorization: Bearer partial'), 'Authorization: Bearer ***')
  assert.equal(sanitizeGitOutput('Authorization: xyz\nnext'), 'Authorization: ***\nnext')
  const events = []
  const trashed = []
  const dispatched = []
  const revealed = []
  const opened = []
  service = new GitWorkbenchService({
    userData: temp, recentDirs: () => [dir], openPath: async target => { opened.push(target); return '' },
    trashItem: async file => {
      trashed.push(file)
      if (path.basename(file) === 'child') throw new Error('trash unavailable')
      fs.unlinkSync(file)
    },
    showItemInFolder: file => revealed.push(file),
    store: { list: () => tasks, get: id => tasks.find(task => task.id === id) }, issueStore: { get: () => undefined },
    runner: {}, ai: {
      agents: [{ id: 'dev', name: 'dev', backend: 'codex' }], presets: [],
      createTask: input => ({ ...input, id: 'review' }), enqueueTask: task => dispatched.push(task)
    }
  })
  service.onChanged(event => events.push(event))
  registerGitUiIpc({ gitWorkbench: service })
  const preload = fs.readFileSync(path.join(root, 'src/preload/index.ts'), 'utf8')
  const invokes = [...preload.matchAll(/invoke\('(git-ui:[^']+)'/g)].map(match => match[1])
  assert.equal(invokes.length, 28)
  assert.deepEqual([...handlers.keys()].sort(), invokes.sort())
  for (const handle of handlers.values()) code(await handle({}, null), 'bad-request')
  code(await handlers.get('git-ui:stage')({}, { dir, files: ['../outside'] }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'push', force: true }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'fetch', allowInteractiveAuth: 'true' }), 'bad-request')
  for (const [channel, input] of [
    ['log', { dir, limit: 0 }], ['log', { dir, skip: 1.5 }], ['log', { dir, scope: '--all' }],
    ['commit-detail', { dir, commitSha: 'HEAD' }], ['refs', path.join(dir, '.git')],
    ['branch-op', { dir, op: 'create', name: 'topic', force: true }],
    ['branch-op', { dir, op: 'rename', name: 'a' }], ['branch-op', { dir, op: 'constructor', name: 'a' }],
    ['tag-op', { dir, op: 'delete', name: '-d' }], ['stash-op', { dir, op: 'drop', ref: 'stash@{x}' }],
    ['stash-op', { dir, op: 'drop', ref: 'stash@{0}' }],
    ['commit-op', { dir, op: 'reset', commitSha: 'a'.repeat(40), resetMode: 'keep' }],
    ['apply-hunk', { dir, file, scope: 'staged', action: 'stage', hunkIndex: 0 }],
    ['apply-hunk', { dir, file, scope: 'unstaged', action: 'stage', hunkIndex: 0 }],
    ['ignore-file', { dir, patterns: ['foo\n!bar'] }], ['reveal-file', { dir, file: '.git/config' }]
  ]) code(await handlers.get('git-ui:' + channel)({}, input), 'bad-request')
  const review = { taskId: 'task', expectedSourceSha: 'a'.repeat(40), expectedTargetSha: 'b'.repeat(40),
    expectedSourceBranch: 'topic', expectedTargetBranch: 'main', conflictAgentId: 'dev', strategy: 'keep-conflict-for-agent' }
  const submit = handlers.get('git-ui:merge-integration')
  code(await submit({}, review), 'not-found')
  for (const field of ['expectedSourceBranch', 'expectedTargetBranch', 'conflictAgentId']) {
    code(await submit({}, { ...review, [field]: 'bad\nvalue' }), 'bad-request')
  }
  fs.mkdirSync(dir)
  git('init', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  git('config', 'core.quotePath', 'false')
  assert.equal(data(await handlers.get('git-ui:status')({}, dir)).unborn, true)
  write(file, 'base\n')
  data(await service.revealFile({ dir, file, open: true }))
  for (const blocked of ['install.bat', 'app.EXE', 'run.Ps1']) {
    write(blocked, '')
    code(await service.revealFile({ dir, file: blocked, open: true }), 'unsupported')
    fs.unlinkSync(path.join(dir, blocked))
  }
  assert.deepEqual(opened, [path.join(dir, file)])
  assert.deepEqual(revealed, [])

  const lockPath = path.join(dir, '.git', 'index.lock')
  fs.writeFileSync(lockPath, '', { flag: 'wx' })
  let releaseLock, lockedId
  const finishedAdds = []
  const unsubscribe = service.onOutput(entry => {
    if (entry.code !== null && entry.cmd.includes(' add -- ')) finishedAdds.push(entry.code)
    if (!releaseLock && /index\.lock/i.test(entry.stderr)) {
      lockedId = entry.id
      releaseLock = setTimeout(() => fs.unlinkSync(lockPath), 150)
    }
  })
  const staged = await service.stage({ dir, files: [file], expectedHeadSha: '' })
  unsubscribe()
  data(staged)
  assert.ok(lockedId)
  assert.equal(staged.outputId, lockedId)
  assert.deepEqual(finishedAdds, [0])
  const logged = data(await service.outputList(dir)).filter(entry => entry.id === lockedId)
  assert.equal(logged.length, 1)
  assert.equal(logged[0].ok, true)
  assert.doesNotMatch(logged[0].stderr, /index\.lock/i)
  assert.equal(git('show', `:${file}`), 'base')

  fs.writeFileSync(lockPath, '', { flag: 'wx' })
  try {
    const failed = await service.stage({ dir, files: [file] })
    code(failed, 'git-failed')
    assert.match(failed.error, /index\.lock/i)
    const abort = new AbortController()
    const log = new GitOutput(temp)
    let abortAt
    log.subscribe(entry => {
      if (!abortAt && /index\.lock/i.test(entry.stderr)) {
        abortAt = Date.now() + 100
        setTimeout(() => abort.abort(), 100)
      }
    })
    const add = ['add', '--', file]
    const writeOptions = { readOnly: false, lockRetryDelaysMs: [5000] }
    const stopped = await runGitStream(dir, add, { ...writeOptions, output: log, signal: abort.signal })
    assert.equal(stopped.cancelled, true)
    assert.ok(Date.now() - abortAt < 1500)
    assert.equal(log.list(dir)[0].cancelled, true)
    log.dispose()
    const timed = await runGitStream(dir, add, { ...writeOptions, timeoutMs: 400 })
    assert.equal(timed.ok, false)
    assert.match(timed.stderr, /timed out after 400 ms/)
    assert.ok(fs.existsSync(lockPath))
  } finally { fs.unlinkSync(lockPath) }
  const partial = await runGitStream(dir, ['-c', 'alias.partial=!echo written >> attempts; echo saved; echo index.lock >&2; exit 1', 'partial'], { readOnly: false, lockRetryDelaysMs: [1] })
  assert.equal(partial.ok, false)
  assert.equal(read('attempts').trim(), 'written')
  fs.unlinkSync(path.join(dir, 'attempts'))
  // Regression: CRLF warning on stderr line 1 followed by fatal index.lock on line 2 must still trigger retry.
  const multilineLock = await runGitStream(dir, [
    '-c', 'alias.mlock=!if [ -f mlock-tried ]; then echo retried-ok; exit 0; fi; : > mlock-tried; printf "warning: LF will be replaced by CRLF\\r\\nfatal: Unable to create \'.git/index.lock\': File exists.\\r\\n" >&2; exit 128',
    'mlock'
  ], { readOnly: false, lockRetryDelaysMs: [1] })
  assert.equal(multilineLock.ok, true)
  assert.equal(multilineLock.stdout.trim(), 'retried-ok')
  fs.unlinkSync(path.join(dir, 'mlock-tried'))
  code(await service.commit({ dir, message: 'no identity' }), 'no-git-identity')
  git('config', 'user.name', 'Local User')
  git('config', 'user.email', 'local@example.invalid')
  process.env.GIT_AUTHOR_NAME = 'Unexpected override'
  const first = data(await service.commit({ dir, message: 'initial', expectedHeadSha: '' }))
  delete process.env.GIT_AUTHOR_NAME
  assert.equal(git('log', '-1', '--format=%an <%ae>'), 'Local User <local@example.invalid>')
  assert.equal(git('rev-parse', 'HEAD'), first.sha)
  const renamed = '改名 文件.txt'
  git('mv', file, renamed)
  const status = parsePorcelainV2Z(git('status', '--porcelain=v2', '--branch', '-z'))
  assert.equal(status.staged[0].origPath, file)
  assert.equal(status.staged[0].path, renamed)
  assert.equal(data(await service.status(dir)).staged[0].origPath, file)
  git('mv', renamed, file)
  git('worktree', 'add', '-b', 'task', wt, 'HEAD')
  code(await service.stage({ dir: wt, files: [file] }), 'readonly-managed')
  assert.equal(data(await service.status(wt)).ownership, 'readonly-managed')
  tasks.push({ id: 'pooled', status: 'done', workdir: wt, worktree: { path: wt, repoDir: dir, cleanupStatus: 'pooled' } })
  code(await service.status(wt), 'dir-not-allowed')
  tasks.pop()
  const other = path.join(temp, 'other')
  fs.mkdirSync(other)
  execFileSync('git', ['-C', other, 'init', '-q'])
  const missing = path.join(temp, 'gone')
  const damaged = path.join(temp, 'damaged')
  execFileSync('git', ['init', '-q', damaged])
  fs.writeFileSync(path.join(damaged, '.git', 'index'), 'broken')
  const repos = data(await service.repos([missing, other, damaged]))
  assert.deepEqual(repos.map(item => item.repoDir).sort(), [dir, other].sort())
  assert.equal(data(await service.status(other)).ownership, 'writable-main')
  assert.deepEqual(data(await service.log({ dir: other, scope: 'all' })).commits, [])
  fs.writeFileSync(path.join(other, file), 'keep me')
  code(await service.stage({ dir: other, files: [file] }), 'dir-not-allowed')
  code(await service.discard({ dir: other, files: [file], includeUntracked: true }), 'dir-not-allowed')
  code(await service.branchOp({ dir: other, op: 'create', name: 'denied' }), 'dir-not-allowed')
  assert.equal(fs.readFileSync(path.join(other, file), 'utf8'), 'keep me')
  const nested = path.join(other, 'nested')
  fs.mkdirSync(nested)
  tasks.push({ id: 'bound', status: 'done', workdir: nested })
  data(await service.stage({ dir: other, files: [file] }))
  tasks.pop()
  code(await service.unstage({ dir: other, files: [file] }), 'dir-not-allowed')
  code(await service.status(temp), 'not-a-repo')
  for (const invalid of [missing, '', '.', dir + '/..', dir + '/.git', dir + '/\x01', path.join(dir, file), wt + '/nested', path.dirname(wt)]) {
    code(await service.status(invalid), 'dir-not-allowed')
  }
  data(await service.revealFile({ dir: wt, file }))
  assert.equal(revealed.at(-1), path.join(wt, file))
  const isolated = async protectedDir => {
    for (const action of ['explain-commit', 'review-changes']) {
      data(await service.dispatchAgent({ dir: protectedDir, action, commitSha: first.sha }))
      const { workdir, prompt } = dispatched.at(-1)
      assert.notEqual(workdir, wt)
      assert.notEqual(workdir, dir)
      assert.equal(path.dirname(workdir), path.join(temp, 'git-readonly-sessions'))
      assert.deepEqual(fs.readdirSync(workdir), ['CONTEXT.md'])
      assert.equal(fs.readFileSync(path.join(workdir, 'CONTEXT.md'), 'utf8'), prompt)
      assert.ok(prompt.includes(action === 'explain-commit' ? first.sha : '已暂存'))
    }
  }
  await isolated(wt)
  data(await service.dispatchAgent({ dir, action: 'review-changes' }))
  assert.equal(dispatched.at(-1).workdir, dir)
  const remote = path.join(temp, 'local.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  git('remote', 'add', 'origin', remote)
  git('push', 'origin', 'main')
  execFileSync('git', ['-C', remote, 'tag', 'remote-only', 'main'])
  const protectedFetch = async (target, ownership) => {
    for (const spec of ['+refs/heads/*:refs/heads/*', 'refs/heads/main', '+refs/heads/*:refs/remotes/origin/../../heads/*']) {
      git('config', 'remote.origin.fetch', spec)
      code(await service.sync({ dir: target, op: 'fetch' }), ownership)
    }
    git('config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    git('update-ref', '-d', 'refs/remotes/origin/main')
    data(await service.sync({ dir: target, op: 'fetch' }))
    assert.equal(git('rev-parse', 'refs/remotes/origin/main'), first.sha)
    assert.equal(git('tag', '--list', 'remote-only'), '')
    assert.equal(fs.existsSync(git('-C', target, 'rev-parse', '--path-format=absolute', '--git-path', 'FETCH_HEAD')), false)
  }
  await protectedFetch(wt, 'readonly-managed')
  code(await service.dispatchAgent({ dir: wt, action: 'split-commits' }), 'readonly-managed')
  git('switch', '-c', 'agentdeck/task-locked')
  assert.equal(data(await service.status(dir)).ownership, 'readonly-managed')
  git('switch', 'main')
  for (const task of [{ status: 'running' }, { status: 'queued' }, { status: 'queued', parked: true, gitOperation: {} },
    { status: 'running', worktree: { repoDir: dir, path: wt } }]) {
    tasks.push({ id: 'active', workdir: dir, title: 'active', ...task })
    const state = data(await service.status(dir))
    assert.equal(state.ownership, 'writable-main')
    assert.deepEqual(state.activeTasks.map(item => item.taskId), task.status === 'running' && !task.worktree ? ['active'] : [])
    data(await service.stage({ dir, files: [file] }))
    tasks.pop()
  }
  tasks.push({ id: 'busy', workdir: wt, status: 'done', worktree: { repoDir: dir, path: wt }, gitOperation: {} })
  const locked = data(await service.status(dir))
  assert.equal(locked.ownership, 'locked-by-task')
  assert.equal(locked.activeTasks[0].gitOperation, true)
  code(await service.stage({ dir, files: [file] }), 'locked-by-task')
  code(await service.sync({ dir, op: 'push' }), 'locked-by-task')
  code(await service.dispatchAgent({ dir, action: 'resolve-conflict' }), 'locked-by-task')
  await protectedFetch(dir, 'locked-by-task')
  await isolated(dir)
  git('remote', 'remove', 'origin')
  data(await handlers.get('git-ui:log')({}, { dir, scope: 'current' }))
  data(await handlers.get('git-ui:commit-detail')({}, { dir, commitSha: first.sha }))
  data(await handlers.get('git-ui:refs')({}, dir))
  tasks.pop()
  let concurrent = 0
  await Promise.all([dir, wt, dir, wt].map(cwd => withRepoWriteLock(cwd, async () => {
    assert.equal(++concurrent, 1)
    await delay(120)
    concurrent--
  })))
  write(file, 'edited\n')
  code(await service.discard({ dir, files: [file], expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  const diff = data(await service.diff({ dir, file, scope: 'unstaged' }))
  assert.equal(diff.additions, 1)
  assert.equal(diff.deletions, 1)
  const discard = data(await service.discard({ dir, files: [file], expectedHeadSha: first.sha }))
  assert.equal(read(file), 'base\n')
  assert.deepEqual(discard, { restoredCount: 1, trashedCount: 0 })
  write(file, 'edited\n')
  data(await service.stage({ dir, files: [file] }))
  write(file, 'edited\nextra\n')
  const counts = data(await service.status(dir))
  assert.deepEqual([counts.staged[0].additions, counts.staged[0].deletions], [1, 1])
  assert.deepEqual([counts.unstaged[0].additions, counts.unstaged[0].deletions], [1, 0])
  assert.ok(data(await service.diff({ dir, file, scope: 'staged' })).diff.includes('+edited'))
  data(await service.unstage({ dir, files: [file] }))
  assert.equal(git('diff', '--cached'), '')
  data(await service.discard({ dir, files: [file] }))
  write('new file', 'untracked data\n')
  assert.equal(data(await service.diff({ dir, file: 'new file', scope: 'untracked' })).additions, 1)
  const removed = data(await service.discard({ dir, files: ['new file'], includeUntracked: true }))
  assert.equal(fs.existsSync(path.join(dir, 'new file')), false)
  assert.deepEqual(removed, { restoredCount: 0, trashedCount: 1 })
  assert.equal(path.basename(trashed.at(-1)), 'new file')
  assert.equal(path.dirname(path.dirname(trashed.at(-1))), path.join(dir, '.git', 'agentdeck-trash'))
  assert.ok(!fs.existsSync(path.dirname(trashed.at(-1))))
  fs.mkdirSync(path.join(dir, 'new folder'))
  write('new folder/child', 'child\n')
  const folder = { dir, files: ['new folder/'] }
  assert.equal(data(await service.stage(folder)).affected, 1)
  data(await service.unstage({ dir, files: ['new folder/child'] }))
  assert.equal(data(await service.discard({ ...folder, includeUntracked: true })).trashedCount, 1)
  assert.equal(path.basename(trashed.at(-1)), 'child')
  assert.equal(path.dirname(path.dirname(trashed.at(-1))), path.join(dir, '.git', 'agentdeck-trash'))
  assert.ok(!fs.existsSync(path.dirname(trashed.at(-1))))
  assert.equal(fs.existsSync(path.join(dir, 'new folder/child')), false)
  code(await service.stage({ dir, files: ['.agentdeck-worktrees/task/' + file] }), 'bad-request')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  code(await service.commit({ dir, message: 'rewrite', amend: true }), 'amend-blocked')
  git('switch', '-c', 'other')
  write(file, 'theirs\n')
  git('commit', '-am', 'theirs')
  git('switch', 'main')
  write(file, 'ours\n')
  git('commit', '-am', 'ours')
  // 真实双分支分叉回归：range 预览必须是三点语义（merge-base），不得把目标分支独有改动当成源分支删除
  code(await service.diff({ dir, file, scope: 'range', baseRef: 'no-such-ref', targetRef: 'other' }), 'bad-request')
  const diverged = data(await service.diff({ dir, file, scope: 'range', baseRef: 'main', targetRef: 'other' }))
  assert.equal(diverged.scope, 'range')
  assert.equal(diverged.additions, 1)
  assert.equal(diverged.deletions, 1)
  assert.ok(diverged.diff.includes('-base'), '应相对 merge-base 删除基线内容')
  assert.ok(diverged.diff.includes('+theirs'), '应展示源分支（other）的改动')
  assert.ok(!diverged.diff.includes('ours'), '目标分支（main）独有改动不得出现在预览中')
  assert.equal(diverged.note, undefined)
  const conflict = () => assert.throws(() => git('merge', '--no-edit', 'other'))
  conflict()
  assert.deepEqual(data(await service.status(dir)).conflictFiles, [file])
  data(await service.conflictResolveSide({ dir, file, side: 'ours', markResolved: true }))
  assert.equal(read(file), 'ours\n')
  data(await service.conflictAbort({ dir, kind: 'merge' }))
  assert.equal(data(await service.status(dir)).conflictKind, undefined)
  conflict()
  data(await service.conflictResolveSide({ dir, file, side: 'theirs', markResolved: true }))
  assert.equal(read(file), 'theirs\n')
  data(await service.conflictContinue({ dir, kind: 'merge' }))
  assert.equal(git('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3)
  code(await service.commit({ dir, message: 'merge', amend: true }), 'amend-blocked')
  assert.ok(events.some(event => event.reason === 'continue'))
  git('remote', 'add', 'origin', remote)
  code(await service.sync({ dir, op: 'push', setUpstream: true, expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
  code(await service.sync({ dir, op: 'push', setUpstream: true, expectedBranch: 'other' }), 'stale-ref')
  data(await service.sync({ dir, op: 'push', setUpstream: true, expectedHeadSha: git('rev-parse', 'HEAD'), expectedBranch: 'main' }))
  assert.equal(git('rev-parse', '@{upstream}'), git('rev-parse', 'HEAD'))
  data(await service.sync({ dir, op: 'fetch' }))
  for (const allowInteractiveAuth of [false, true]) {
    data(await handlers.get('git-ui:sync')({}, { dir, op: 'fetch', allowInteractiveAuth }))
  }
  for (const allowInteractiveAuth of [undefined, false, true]) {
    const authResult = await sync({ git: async (_args, options) => {
      const probe = await runGitStream(dir, ['-c', 'alias.probe=!echo $GIT_TERMINAL_PROMPT:$GCM_INTERACTIVE', 'probe'], options)
      assert.equal(probe.stdout.trim(), allowInteractiveAuth ? '0:always' : '0:never')
      return { ok: false, stderr: 'Authentication failed for https://user:secret@host/repo' }
    } }, { dir, op: 'fetch', allowInteractiveAuth })
    code(authResult, 'auth-required')
    assert.equal(authResult.authRequired, true)
    assert.match(authResult.error, /Authentication failed for https:\/\/\*\*\*@host\/repo/)
    assert.doesNotMatch(authResult.error, /secret/)
  }
  code(await service.sync({ dir, op: 'pull', pullMode: 'ff-only', expectedBranch: 'other' }), 'stale-ref')
  data(await service.sync({ dir, op: 'pull', pullMode: 'ff-only', expectedHeadSha: git('rev-parse', 'HEAD'), expectedBranch: 'main' }))
  const fetching = service.sync({ dir, op: 'fetch', opId: 'sync' })
  assert.equal((await service.cancelOp('sync')).ok, true)
  code(await fetching, 'cancelled')
  assert.equal((await service.cancelOp('sync')).ok, false)
  // 无共同祖先（orphan 提交）：明确降级为两端直接差异，并在 note 说明
  const rawGit = (args, input = '') => execFileSync('git', ['-C', dir, ...args], { input, encoding: 'utf8' }).trim()
  const orphanBlob = rawGit(['hash-object', '-w', '--stdin'], 'island\n')
  const orphanTree = rawGit(['mktree'], `100644 blob ${orphanBlob}\t${file}\n`)
  const orphan = rawGit(['commit-tree', orphanTree], 'orphan root')
  let mergeBaseStatus
  try { git('merge-base', 'main', orphan) } catch (error) { mergeBaseStatus = error.status }
  assert.equal(mergeBaseStatus, 1, '前提自检：orphan 提交与 main 应无共同祖先（git merge-base 退出 1）')
  const orphanDiff = data(await service.diff({ dir, file, scope: 'range', baseRef: 'main', targetRef: orphan }))
  assert.equal(orphanDiff.note, '两分支无共同祖先，当前展示两端直接差异')
  assert.equal(orphanDiff.additions, 1)
  assert.equal(orphanDiff.deletions, 1)
  assert.ok(orphanDiff.diff.includes('+island'), '降级后应展示 orphan 端内容')
  assert.ok(orphanDiff.diff.includes('-theirs'), '降级后应展示 main 端内容（两端直接差异）')
  write('large', 'a'.repeat(3 * 1024 * 1024))
  const blob = git('hash-object', '-w', 'large')
  const stream = await runGitStream(dir, ['cat-file', 'blob', blob], { maxBytes: 1250000 })
  assert.equal(stream.truncated, true)
  assert.equal(stream.stdout.length, 1250000)
  const controller = new AbortController()
  const pending = runGitStream(dir, ['-c', 'alias.wait=!sleep 20', 'wait'], { signal: controller.signal })
  await delay(250)
  controller.abort()
  const cancelled = await pending
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.ok, false)
  const output = new GitOutput(temp)
  for (let index = 0; index < 201; index++) output.record({ id: String(index), repoDir: dir, cmd: 'git', stdout: 'https://a:secret@example.org', stderr: '' })
  assert.equal(output.list(dir).length, 200)
  assert.ok(!output.list(dir)[0].stdout.includes('secret'))
  await assert.rejects(output.backup(dir, 'large', Buffer.alloc(2 * 1024 * 1024 + 1)))
  for (let index = 0; index < 31; index++) await output.backup(dir, 'test', 'backup')
  assert.equal(fs.readdirSync(await output.backupDir(dir)).length, 30)
  output.dispose()
  console.log('Git UI core smoke passed')
} finally {
  service?.dispose()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

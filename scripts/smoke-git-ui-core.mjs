import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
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
    stdin: { contents: ['index', 'lock', 'exec', 'output', 'sync', 'credentials', 'integration', 'guard'].map(name => `export * from './src/main/git-ui/${name}'`).join('\n') + `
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
  const { sanitizeGitOutput, sync, formatSyncSummary, normalizeGitCredentialHost } = createRequire(import.meta.url)(outfile)
  assert.equal(sanitizeGitOutput('https://abc@host http://user:pass@host'), 'https://***@host http://***@host')
  assert.equal(sanitizeGitOutput('Authorization: Bearer partial'), 'Authorization: Bearer ***')
  assert.equal(sanitizeGitOutput('Authorization: xyz\nnext'), 'Authorization: ***\nnext')
  assert.equal(normalizeGitCredentialHost('http://user:pass@192.168.70.253:9080/GaryQK/nxii.git?x=1'), 'http://192.168.70.253:9080')
  assert.equal(normalizeGitCredentialHost('https://GitHub.com:443/org/repo.git'), 'https://github.com')
  assert.equal(normalizeGitCredentialHost('ssh://git@github.com/org/repo.git'), null)
  assert.equal(normalizeGitCredentialHost('http://bad\nhost'), null)
  assert.equal(formatSyncSummary('pull', 'Already up to date.\n', ''), '拉取完成 · 已是最新，无需更新')
  assert.equal(formatSyncSummary('pull', 'Updating a..b\nFast-forward\n a | 1 +\n 14 files changed, 787142 insertions(+), 386 deletions(-)\n', ''), '拉取完成 · 更新 14 个文件（+787142 / -386）')
  assert.equal(formatSyncSummary('push', '', 'Everything up-to-date\n'), '推送完成 · 远端已是最新')
  const events = []
  const trashed = []
  const dispatched = []
  const revealed = []
  const opened = []
  let cryptoAvailable = true
  const credentialCrypto = {
    isEncryptionAvailable: () => cryptoAvailable,
    encrypt: plain => `enc:${Buffer.from(plain, 'utf8').toString('base64')}`,
    decrypt: cipher => cipher.startsWith('enc:') ? Buffer.from(cipher.slice(4), 'base64').toString('utf8') : ''
  }
  service = new GitWorkbenchService({
    userData: temp, recentDirs: () => [dir], openPath: async target => { opened.push(target); return '' },
    credentialCrypto,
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
  assert.equal(invokes.length, 35)
  assert.deepEqual([...handlers.keys()].sort(), invokes.sort())
  for (const handle of handlers.values()) code(await handle({}, null), 'bad-request')
  code(await handlers.get('git-ui:stage')({}, { dir, files: ['../outside'] }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'push', force: true }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'fetch', allowInteractiveAuth: 'true' }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'fetch', ephemeralCredential: { username: 'a\nb', secret: 'ok' } }), 'bad-request')
  code(await handlers.get('git-ui:sync')({}, { dir, op: 'fetch', ephemeralCredential: { username: 'a', secret: 'ok\r\npassword=x' } }), 'bad-request')
  code(await handlers.get('git-ui:credential-save')({}, { host: 'ssh://git@example.com/a', username: 'u', secret: 'p' }), 'bad-request')
  code(await handlers.get('git-ui:credential-save')({}, { host: 'http://127.0.0.1:9080', username: 'u\nx', secret: 'p' }), 'bad-request')
  code(await handlers.get('git-ui:credential-save')({}, { host: 'http://127.0.0.1:9080', username: 'u', secret: 'p\nx' }), 'bad-request')
  code(await handlers.get('git-ui:credential-delete')({}, { id: '../bad' }), 'bad-request')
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
    ['apply-lines', { dir, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [], expectedHunkHash: 'a'.repeat(64) }],
    ['apply-lines', { dir, file, scope: 'staged', action: 'stage', hunkIndex: 0, lineIndices: [1], expectedHunkHash: 'a'.repeat(64) }],
    ['apply-lines', { dir, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [-1], expectedHunkHash: 'a'.repeat(64) }],
    ['compare-refs', { dir, baseRef: '--bad', targetRef: 'main' }],
    ['compare-refs', { dir, baseRef: 'main', targetRef: 'HEAD', mode: 'four-dot' }],
    ['blame', { dir, file: '../escape.txt' }],
    ['blame', { dir, file, maxLines: 0 }],
    ['blame', { dir, file, maxLines: 99999 }],
    ['fetch-all', { dirs: ['relative/path'] }],
    ['fetch-all', { dirs: [dir], concurrency: 0 }],
    ['fetch-all', { dirs: [dir], concurrency: 99 }],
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
    const authResult = await sync({ git: async (args, options) => {
      if (args[0] === 'remote') return { ok: true, stdout: 'origin\n', stderr: '', truncated: false, cancelled: false, code: 0 }
      if (args[0] === 'symbolic-ref') return { ok: true, stdout: 'main\n', stderr: '', truncated: false, cancelled: false, code: 0 }
      if (args[0] === 'config') return { ok: true, stdout: 'https://host/repo.git\n', stderr: '', truncated: false, cancelled: false, code: 0 }
      const probe = await runGitStream(dir, ['-c', 'alias.probe=!echo $GIT_TERMINAL_PROMPT:$GCM_INTERACTIVE', 'probe'], options)
      assert.equal(probe.stdout.trim(), allowInteractiveAuth ? '0:always' : '0:never')
      return { ok: false, stderr: 'Authentication failed for https://user:secret@host/repo' }
    } }, { dir, op: 'fetch', allowInteractiveAuth })
    code(authResult, 'auth-required')
    assert.equal(authResult.authRequired, true)
    assert.equal(authResult.authHost, 'https://host')
    assert.match(authResult.error, /Authentication failed for https:\/\/\*\*\*@host\/repo/)
    assert.doesNotMatch(authResult.error, /secret/)
  }

  // 回归：Windows core.fscache=false 写命令修复（checkout.workers=16 同目录 40 文件并发恢复不得报 unable to stat just-written file）
  git('config', 'checkout.workers', '16')
  const batchDir = path.join(dir, 'batch-mats')
  fs.mkdirSync(batchDir)
  const batchFiles = []
  for (let i = 0; i < 40; i++) {
    const rel = `batch-mats/mat ${i}.mat`
    batchFiles.push(rel)
    write(rel, `original-content-${i}\n`.repeat(20))
  }
  git('add', 'batch-mats')
  git('commit', '-m', 'add 40 batch files')
  for (const rel of batchFiles) fs.appendFileSync(path.join(dir, rel), 'dirty-line\n')
  const batchRestored = data(await service.discard({ dir, files: batchFiles }))
  assert.equal(batchRestored.restoredCount, 40)
  for (let i = 0; i < 40; i++) assert.equal(read(batchFiles[i]), `original-content-${i}\n`.repeat(20))

  // 凭据密码库（safeStorage 加密、fail-closed、脱敏投影、真实 HTTP Basic Auth 端到端 + 跨主机零泄露）
  cryptoAvailable = false
  code(await handlers.get('git-ui:credential-save')({}, { host: 'http://127.0.0.1:9080/org/repo.git', username: 'alice', secret: 's3cr3t-pass!' }), 'unsupported')
  assert.equal(fs.existsSync(path.join(temp, 'git-credentials.json')), false)
  assert.equal(data(await handlers.get('git-ui:credential-list')({})).encryptionAvailable, false)
  cryptoAvailable = true

  let evilAuthSeen = ''
  const evilServer = http.createServer((req, res) => {
    if (req.headers.authorization) evilAuthSeen = String(req.headers.authorization)
    res.statusCode = 401
    res.setHeader('WWW-Authenticate', 'Basic realm="evil"')
    res.end('nope')
  })
  let authMode = 'require-alice'
  const seenAuthHeaders = []
  const authServer = http.createServer((req, res) => {
    if (authMode === 'redirect-evil') {
      const evilPort = evilServer.address().port
      res.statusCode = 302
      res.setHeader('Location', `http://127.0.0.1:${evilPort}/repo.git/info/refs?service=git-upload-pack`)
      res.end()
      return
    }
    const auth = req.headers.authorization || ''
    if (auth) seenAuthHeaders.push(auth)
    const expected = 'Basic ' + Buffer.from('alice:s3cr3t-pass!').toString('base64')
    if (authMode === 'require-alice' && auth === expected) {
      res.statusCode = 404
      res.end('authed-ok')
      return
    }
    res.statusCode = 401
    res.setHeader('WWW-Authenticate', 'Basic realm="nxii"')
    res.end('unauthorized')
  })
  await new Promise(resolve => evilServer.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => authServer.listen(0, '127.0.0.1', resolve))
  const authOrigin = `http://127.0.0.1:${authServer.address().port}`
  const evilOrigin = `http://127.0.0.1:${evilServer.address().port}`
  try {
    git('config', `http.${authOrigin}.proxy`, '')
    git('config', `http.${evilOrigin}.proxy`, '')
    git('remote', 'set-url', 'origin', `${authOrigin}/org/repo.git`)
    assert.equal(data(await service.status(dir)).remoteOrigin, authOrigin)
    // 无凭据时返回 auth-required + authHost
    const unauth = await service.sync({ dir, op: 'fetch' })
    code(unauth, 'auth-required')
    assert.equal(unauth.authRequired, true)
    assert.equal(unauth.authHost, authOrigin)
    // 存入密码库后，真实 git 进程通过 helper 发送 Basic 凭据且输出/磁盘均无明文密码
    const savedCred = data(await handlers.get('git-ui:credential-save')({}, {
      host: `${authOrigin}/org/repo.git`, username: 'alice', secret: 's3cr3t-pass!'
    }))
    assert.equal(savedCred.host, authOrigin)
    assert.equal(savedCred.username, 'alice')
    assert.equal('secret' in savedCred, false)
    const rawStore = fs.readFileSync(path.join(temp, 'git-credentials.json'), 'utf8')
    assert.ok(!rawStore.includes('s3cr3t-pass!'), '凭据文件绝不能包含明文密码')
    const listed = data(await handlers.get('git-ui:credential-list')({}))
    assert.equal(listed.encryptionAvailable, true)
    assert.equal(listed.entries.length, 1)
    assert.equal('secret' in listed.entries[0], false)
    seenAuthHeaders.length = 0
    await service.sync({ dir, op: 'fetch' })
    assert.ok(seenAuthHeaders.includes('Basic ' + Buffer.from('alice:s3cr3t-pass!').toString('base64')), '真实 git 进程应通过密码库 helper 提交正确 Basic 凭据')
    const outputs = data(await service.outputList(dir))
    assert.ok(outputs.every(entry => !entry.cmd.includes('credential.helper') && !entry.cmd.includes('s3cr3t-pass!') && !entry.stdout.includes('s3cr3t-pass!') && !entry.stderr.includes('s3cr3t-pass!')))
    // 跨主机 302 重定向绝不泄露凭据
    authMode = 'redirect-evil'
    await service.sync({ dir, op: 'fetch' })
    assert.equal(evilAuthSeen, '', '跨主机重定向绝不得携带目标主机凭据')
    // 错误密码触发 erase 且不死循环，清晰返回 auth-required + authHost
    authMode = 'reject-all'
    const badPass = await service.sync({ dir, op: 'fetch' })
    code(badPass, 'auth-required')
    assert.equal(badPass.authHost, authOrigin)
    // 删除凭据后验证一次性 ephemeralCredential 生效且不落盘
    assert.equal(data(await handlers.get('git-ui:credential-delete')({}, { id: savedCred.id })).deleted, true)
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.length, 0)
    authMode = 'require-alice'
    seenAuthHeaders.length = 0
    await service.sync({ dir, op: 'fetch', ephemeralCredential: { username: 'alice', secret: 's3cr3t-pass!' } })
    assert.ok(seenAuthHeaders.includes('Basic ' + Buffer.from('alice:s3cr3t-pass!').toString('base64')))
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.length, 0)
  } finally {
    git('remote', 'set-url', 'origin', remote)
    await new Promise(resolve => authServer.close(resolve))
    await new Promise(resolve => evilServer.close(resolve))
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

  // ===== 阶段 3：多仓库批量 Fetch（限流并发、单仓失败隔离、凭据库复用与取消） =====
  const batchRepoOk = path.join(temp, 'batch-ok')
  const batchRepoFail = path.join(temp, 'batch-no-remote')
  const batchRemote = path.join(temp, 'batch-remote.git')
  fs.mkdirSync(batchRepoOk)
  fs.mkdirSync(batchRepoFail)
  execFileSync('git', ['-C', batchRepoOk, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', batchRepoOk, 'config', 'user.name', 'B'])
  execFileSync('git', ['-C', batchRepoOk, 'config', 'user.email', 'b@example.invalid'])
  fs.writeFileSync(path.join(batchRepoOk, 'f.txt'), 'v1\n')
  execFileSync('git', ['-C', batchRepoOk, 'add', '.'])
  execFileSync('git', ['-C', batchRepoOk, 'commit', '-qm', 'init'])
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', batchRemote])
  execFileSync('git', ['-C', batchRepoOk, 'remote', 'add', 'origin', batchRemote])
  execFileSync('git', ['-C', batchRepoOk, 'push', '-q', '-u', 'origin', 'main'])
  execFileSync('git', ['-C', batchRepoFail, 'init', '-q', '-b', 'main'])
  execFileSync('git', ['-C', batchRepoFail, 'config', 'user.name', 'B'])
  execFileSync('git', ['-C', batchRepoFail, 'config', 'user.email', 'b@example.invalid'])
  fs.writeFileSync(path.join(batchRepoFail, 'g.txt'), 'v1\n')
  execFileSync('git', ['-C', batchRepoFail, 'add', '.'])
  execFileSync('git', ['-C', batchRepoFail, 'commit', '-qm', 'init fail'])
  // 指向不存在的远端路径制造单仓失败，验证不阻断其他仓库
  execFileSync('git', ['-C', batchRepoFail, 'remote', 'add', 'origin', path.join(temp, 'missing-remote.git')])
  const batchService = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => [dir, batchRepoOk, batchRepoFail],
    openPath: async () => '',
    credentialCrypto,
    trashItem: async target => fs.unlinkSync(target),
    showItemInFolder: () => {},
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [], createTask: input => ({ ...input, id: 't' }), enqueueTask: () => {} }
  })
  try {
    const progressEvents = []
    let inflight = 0
    let maxInflight = 0
    const unsubProgress = batchService.onFetchAllProgress(ev => {
      progressEvents.push(ev)
      if (ev.phase === 'started') { inflight++; maxInflight = Math.max(maxInflight, inflight) }
      if (ev.phase === 'done') inflight = Math.max(0, inflight - 1)
    })
    const batchResult = data(await batchService.fetchAll({ dirs: [dir, batchRepoOk, batchRepoFail, batchRepoOk], concurrency: 2, opId: 'batch-1' }))
    unsubProgress()
    assert.equal(batchResult.total, 3, '重复路径应自动去重')
    assert.equal(batchResult.succeeded, 2, '两个有效远端仓应独立成功')
    assert.equal(batchResult.failed, 1, '无效远端仓应独立失败且不阻断其余仓库')
    assert.equal(batchResult.cancelled, 0)
    assert.ok(maxInflight <= 2, `并发上限 2 不得超限，实际 ${maxInflight}`)
    assert.ok(progressEvents.some(ev => ev.phase === 'done' && ev.completed === 3 && ev.total === 3))
    const okItem = batchResult.results.find(item => item.repoDir === batchRepoOk)
    assert.ok(okItem?.ok && okItem.repo?.isRepo === true)
    const failItem = batchResult.results.find(item => item.repoDir === batchRepoFail)
    assert.ok(failItem && !failItem.ok)

    // 取消正在运行的批量 Fetch
    const pendingBatch = batchService.fetchAll({ dirs: [dir, batchRepoOk, batchRepoFail], concurrency: 1, opId: 'batch-cancel' })
    assert.equal((await batchService.cancelOp('batch-cancel')).ok, true)
    const cancelledBatch = data(await pendingBatch)
    assert.ok(cancelledBatch.cancelled >= 1, '取消批量检查应至少中止未完成仓库')
  } finally {
    batchService.dispose()
  }

  // Verify integration preflight and pending counts in a disposable repository.
  {
    const { inspectIntegrationHistory, getIntegrations, guardDirectory } = createRequire(import.meta.url)(outfile)
    const repo = path.join(temp, 'preflight-repo')
    fs.mkdirSync(repo)
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
    const put = (name, value) => fs.writeFileSync(path.join(repo, name), value)
    g('init', '-b', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.com')
    put('shared', 'base\n'); g('add', '.'); g('commit', '-m', 'base')
    const base = g('rev-parse', 'HEAD')
    g('checkout', '-b', 'agentdeck/task-one'); put('source', 'source\n'); g('add', '.'); g('commit', '-m', 'source')
    const source = g('rev-parse', 'HEAD')
    g('checkout', 'main'); put('target', 'target\n'); g('add', '.'); g('commit', '-m', 'target')
    const target = g('rev-parse', 'HEAD')
    put('uncommitted', 'preserve\n')
    const beforeStatus = g('status', '--porcelain=v1', '-z')
    const beforeRefs = g('show-ref')
    const beforeIndex = fs.readFileSync(path.join(repo, '.git', 'index'))
    const clean = await inspectIntegrationHistory(repo, target, source)
    assert.equal(clean.preflight, 'clean', JSON.stringify(clean))
    assert.equal((await inspectIntegrationHistory(repo, source, base)).preflight, 'merged')
    g('checkout', '-b', 'identical', base); put('source', 'source\n'); g('add', 'source'); g('commit', '-m', 'same tree different commit')
    const identical = g('rev-parse', 'HEAD')
    assert.equal((await inspectIntegrationHistory(repo, source, identical)).preflight, 'identical')
    g('checkout', '-b', 'conflicting', base); put('shared', 'source change\n'); g('add', 'shared'); g('commit', '-m', 'conflict source')
    const conflictSource = g('rev-parse', 'HEAD')
    g('checkout', 'main'); put('shared', 'target change\n'); g('add', 'shared'); g('commit', '-m', 'conflict target')
    const conflictTarget = g('rev-parse', 'HEAD')
    g('checkout', '-b', 'equivalent', conflictTarget); put('source', 'source\n'); g('add', 'source'); g('commit', '-m', 'same change')
    const equivalent = g('rev-parse', 'HEAD')
    const simulatedIdentical = await inspectIntegrationHistory(repo, equivalent, source)
    assert.equal(simulatedIdentical.preflight, 'identical')
    assert.match(simulatedIdentical.preflightReason, /\u6a21\u62df/)
    g('checkout', 'main')
    const conflict = await inspectIntegrationHistory(repo, conflictTarget, conflictSource)
    assert.equal(conflict.preflight, 'conflict')
    assert.deepEqual(conflict.preflightConflicts, ['shared'])
    assert.equal(conflict.mergeBaseSha, base)
    const orphan = execFileSync('git', ['-C', repo, 'commit-tree', g('rev-parse', `${source}^{tree}`)], { input: 'orphan\n', encoding: 'utf8' }).trim()
    g('branch', 'agentdeck/task-orphan', orphan)
    assert.equal((await inspectIntegrationHistory(repo, conflictTarget, orphan)).preflight, 'unknown')
    const snapshotStatus = g('status', '--porcelain=v1', '-z')
    const snapshotRefs = g('show-ref')
    const snapshotIndex = fs.readFileSync(path.join(repo, '.git', 'index'))
    const task = { id: 'one', title: 'one', status: 'done', workdir: repo, integration: { mode: 'fallback_dirty', branch: 'agentdeck/task-one' } }
    const duplicate = { ...task, id: 'two', title: 'two' }
    const missing = { ...task, id: 'missing', integration: { mode: 'fallback_dirty', branch: 'agentdeck/task-missing' } }
    const orphanTask = { ...task, id: 'orphan', integration: { mode: 'fallback_dirty', branch: 'agentdeck/task-orphan' } }
    const taskList = [task, duplicate, missing, orphanTask]
    const deps = { store: { list: () => taskList, get: id => taskList.find(item => item.id === id) }, issueStore: { get: () => undefined }, runner: {}, output: new GitOutput(temp) }
    const detail = data(await getIntegrations(deps, repo))
    const guarded = await guardDirectory(deps, repo)
    assert.equal(detail.items.filter(item => item.needsMerge).length, 2)
    assert.equal(guarded.pendingIntegrationCount, 2)
    assert.equal(detail.items.some(item => item.taskId === 'missing'), false)
    assert.equal((await inspectIntegrationHistory(repo, target, '')).preflight, 'unknown')
    assert.equal(detail.items.find(item => item.taskId === 'orphan').preflight, 'unknown')
    assert.equal(detail.mainDirty, true)
    assert.equal(g('status', '--porcelain=v1', '-z'), snapshotStatus)
    assert.equal(g('show-ref'), snapshotRefs)
    assert.deepEqual(fs.readFileSync(path.join(repo, '.git', 'index')), snapshotIndex)
    assert.ok(beforeStatus.includes('uncommitted'))
    assert.ok(beforeRefs.includes('agentdeck/task-one'))
    assert.ok(beforeIndex.length > 0)
  }

  console.log('Git UI core smoke passed')
} finally {
  service?.dispose()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

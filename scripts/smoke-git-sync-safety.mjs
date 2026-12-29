import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-sync-safety-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-sync-safety-'))

try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome)
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name]
  Object.assign(process.env, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C'
  })

  const outfile = path.join(temp, 'sync-safety.cjs')
  await build({
    stdin: {
      contents: ['sync', 'sync-safety', 'exec', 'output', 'index'].map(name => `export * from './src/main/git-ui/${name}'`).join('\n'),
      resolveDir: root
    },
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }'
        }))
      }
    }],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile
  })
  const { sync, forceWithLeaseArg, isLeaseRejected, LEASE_REJECTED_MESSAGE, runGitStream, GitOutput, GitWorkbenchService } = createRequire(import.meta.url)(outfile)
  const target = 'refs/heads/main'
  const sample = 'a'.repeat(40)
  assert.equal(forceWithLeaseArg(target, sample), `--force-with-lease=${target}:${sample}`)
  assert.equal(forceWithLeaseArg('refs/heads/release/next', 'b'.repeat(64)), `--force-with-lease=refs/heads/release/next:${'b'.repeat(64)}`)
  assert.equal(forceWithLeaseArg(target), undefined)
  assert.equal(forceWithLeaseArg(target, 'a'.repeat(41)), undefined)
  assert.equal(forceWithLeaseArg('refs/tags/main', sample), undefined)
  for (const message of ['[rejected] (stale info)', 'hint: fetch first', '[remote rejected]', `cannot lock ref '${target}': is at ${sample} but expected ${'b'.repeat(40)}`]) {
    assert.equal(isLeaseRejected(message), true)
  }
  assert.equal(isLeaseRejected('fatal: Authentication failed'), false)
  console.log('✓ 租约参数和拒绝识别')

  const origin = path.join(temp, 'origin.git')
  const first = path.join(temp, 'first')
  const second = path.join(temp, 'second')
  function git(dir, ...args) {
    return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  function commit(dir, message) {
    git(dir, 'commit', '--allow-empty', '-m', message)
    return git(dir, 'rev-parse', 'HEAD')
  }
  git(temp, 'init', '--bare', '--initial-branch=main', origin)
  git(temp, 'clone', origin, first)
  git(first, 'config', 'user.name', 'Sync Safety')
  git(first, 'config', 'user.email', 'sync-safety@example.invalid')
  const initial = commit(first, 'initial')
  git(first, 'push', '-u', 'origin', 'main')
  git(temp, 'clone', origin, second)
  git(second, 'config', 'user.name', 'Sync Safety')
  git(second, 'config', 'user.email', 'sync-safety@example.invalid')
  const tracked = commit(second, 'remote history to replace')
  git(second, 'push')
  git(first, 'fetch')
  const rewritten = commit(first, 'rewritten history')

  const output = new GitOutput(temp)
  const commands = []
  let beforePush
  const ctx = {
    gitDir: path.join(first, '.git'),
    git: async (args, opts) => {
      commands.push([...args])
      if (args[0] === 'push' && beforePush) beforePush()
      return runGitStream(first, args, { ...opts, output, repoDir: first })
    },
    conflictKind: async () => undefined
  }
  const push = { dir: first, op: 'push' }
  const forcePush = { ...push, forceWithLease: true }
  const fetch = { dir: first, op: 'fetch' }
  const remoteHead = () => git(origin, 'rev-parse', target)
  const preview = async () => {
    const result = await sync(ctx, { ...push, previewPush: true })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(result.data.pushToken)
    return result.data.pushToken
  }
  const stale = result => {
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.equal(result.code, 'stale-ref')
    assert.equal(result.error, LEASE_REJECTED_MESSAGE)
  }

  const pushToken = await preview()
  assert.equal((await sync(ctx, forcePush)).code, 'bad-request')
  stale(await sync(ctx, { ...forcePush, pushToken: '0'.repeat(64) }))
  stale(await sync(ctx, { ...forcePush, previewPush: true, pushToken: '0'.repeat(64) }))
  const rejected = await sync(ctx, { ...push, pushToken })
  assert.equal(rejected.code, 'git-failed')
  assert.match(rejected.error, /non-fast-forward|fetch first/i)
  assert.equal(remoteHead(), tracked)
  const forced = await sync(ctx, { ...forcePush, pushToken })
  assert.equal(forced.ok, true, JSON.stringify(forced))
  assert.equal(forced.data.forceWithLease, true)
  assert.match(forced.data.summary, /带保护覆盖远端/)
  assert.equal(remoteHead(), rewritten)
  const actualPushes = commands.filter(args => args[0] === 'push')
  assert.equal(actualPushes.length, 2)
  assert.ok(actualPushes[1].includes(`--force-with-lease=${target}:${tracked}`))
  assert.ok(actualPushes.every(args => !args.includes('--force') && !args.includes('--force-with-lease')))
  console.log('✓ 普通推送被拒、带显式租约强推成功、缺失或不匹配的令牌被拒')

  git(second, 'fetch')
  git(second, 'reset', '--hard', 'origin/main')
  git(first, 'reset', '--hard', initial)
  commit(first, 'different rewrite')
  const staleToken = await preview()
  const advance = commit(second, 'another contributor')
  git(second, 'push')
  stale(await sync(ctx, { ...forcePush, pushToken: staleToken }))
  stale(await sync(ctx, { ...forcePush, pushToken: await preview() }))
  assert.equal(commands.filter(args => args[0] === 'push').length, 2)
  assert.equal(remoteHead(), advance)

  git(first, 'fetch')
  const racingAdvance = commit(second, 'concurrent contributor')
  beforePush = () => {
    beforePush = undefined
    git(second, 'push')
  }
  stale(await sync(ctx, { ...forcePush, pushToken: await preview() }))
  assert.equal(commands.filter(args => args[0] === 'push').length, 3)
  assert.equal(remoteHead(), racingAdvance)
  assert.ok(output.list(first).some(entry => /stale info/i.test(entry.stderr)))
  console.log('✓ 预检后及最终校验后抢先推送均被拒，远端提交保留')

  git(second, 'push', 'origin', 'HEAD:refs/heads/obsolete', 'HEAD:refs/tags/remote-tag')
  git(first, 'fetch', '--tags')
  git(first, 'branch', 'obsolete', 'origin/obsolete')
  git(first, 'tag', 'local-tag')
  git(first, 'config', 'remote.origin.pruneTags', 'true')
  const retained = args => git(first, 'for-each-ref', '--format=%(refname) %(objectname)', ...args)
  const before = retained(['refs/heads', 'refs/tags'])
  git(second, 'push', 'origin', '--delete', 'refs/heads/obsolete', 'refs/tags/remote-tag')
  git(second, 'push', 'origin', 'HEAD:refs/tags/new-remote-tag')
  git(first, 'config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*')
  assert.equal((await sync(ctx, { ...fetch, prune: true })).code, 'bad-request')
  assert.equal(retained(['refs/remotes/origin/obsolete']).length > 0, true)
  git(first, 'config', '--fixed-value', '--unset-all', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*')
  const pruned = await sync(ctx, { ...fetch, prune: true })
  assert.equal(pruned.ok, true, JSON.stringify(pruned))
  assert.deepEqual(pruned.data.pruned, ['origin/obsolete'])
  assert.equal(retained(['refs/remotes/origin/obsolete']), '')
  assert.equal(retained(['refs/heads', 'refs/tags']), before)
  assert.ok(commands.some(args => args.includes('--prune') && args.includes('--no-prune-tags')))
  console.log('✓ 清理远端跟踪分支并返回分支名，保留本地分支和标签')

  git(second, 'push', 'origin', 'HEAD:refs/heads/batch-obsolete')
  for (const dir of [first, second]) git(dir, 'fetch', 'origin')
  git(second, 'push', 'origin', '--delete', 'batch-obsolete')
  git(second, 'update-ref', 'refs/remotes/origin/batch-obsolete', 'HEAD')
  const service = new GitWorkbenchService({
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: { createAndStart: () => { throw new Error('unused') } },
    userData: path.join(temp, 'userdata'),
    recentDirs: () => [first, second],
    trashItem: async () => {},
    showItemInFolder: () => {},
    openPath: async () => '',
    ai: { getAgents: () => [], getConfig: () => ({}), runReadOnlyPrompt: async () => { throw new Error('unused') } }
  })
  try {
    const dirs = [first, second]
    const ordinary = await service.fetchAll({ dirs })
    assert.equal(ordinary.data.succeeded, 2, JSON.stringify(ordinary))
    assert.ok(ordinary.data.results.every(item => item.pruned === undefined))
    const batch = await service.fetchAll({ dirs, prune: true })
    assert.equal(batch.data.succeeded, 2, JSON.stringify(batch))
    assert.deepEqual(batch.data.results.map(item => item.pruned), [['origin/batch-obsolete'], ['origin/batch-obsolete']])
    for (const dir of dirs) assert.equal(git(dir, 'branch', '-r', '--list', 'origin/batch-obsolete'), '')
  } finally {
    await service.dispose()
  }
  console.log('✓ 批量清理默认关闭，开启后逐仓清理并返回结果')

  const server = http.createServer((_request, response) => {
    response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="sync-safety-smoke"' }).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const username = 'sync-safety-fixture-user'
    const password = 'sync-safety-fixture-password'
    git(first, 'remote', 'set-url', 'origin', `http://${username}:${password}@127.0.0.1:${server.address().port}/origin.git`)
    const authFailure = await sync(ctx, { ...forcePush, pushToken: await preview() })
    assert.equal(authFailure.code, 'auth-required', JSON.stringify(authFailure))
    const entries = output.list(first)
    assert.ok(entries.some(entry => entry.cmd.includes('get-url') && entry.stdout.includes('http://***')))
    const logs = JSON.stringify(entries)
    assert.ok(!logs.includes(username) && !logs.includes(password), '凭据出现在命令日志里')
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    output.dispose()
  }
  console.log('✓ 强推的命令日志隐藏 URL 凭据')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

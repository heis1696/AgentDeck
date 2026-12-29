import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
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
  const { sync, forceWithLeaseArg, isLeaseRejected, LEASE_REJECTED_MESSAGE, readLeaseSha, runGitStream, GitOutput, GitWorkbenchService } = createRequire(import.meta.url)(outfile)
  const target = 'refs/heads/main'
  const sample = 'a'.repeat(40)
  assert.equal(forceWithLeaseArg(target, sample), `--force-with-lease=${target}:${sample}`)
  assert.equal(forceWithLeaseArg('refs/heads/release/next', 'b'.repeat(64)), `--force-with-lease=refs/heads/release/next:${'b'.repeat(64)}`)
  assert.equal(forceWithLeaseArg(target), undefined)
  assert.equal(forceWithLeaseArg(target, ''), `--force-with-lease=${target}:`)
  assert.equal(forceWithLeaseArg(target, 'a'.repeat(41)), undefined)
  assert.equal(forceWithLeaseArg('refs/tags/main', sample), undefined)
  for (const message of [' ! [rejected] main -> main (stale info)', `cannot lock ref '${target}': is at ${sample} but expected ${'b'.repeat(40)}`]) {
    assert.equal(isLeaseRejected(message), true)
  }
  for (const message of ['fatal: Authentication failed', ' ! [rejected] main -> main (fetch first)', ' ! [remote rejected] main -> main (pre-receive hook declined)']) {
    assert.equal(isLeaseRejected(message), false)
  }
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
    output,
    git: async (args, opts) => {
      commands.push([...args])
      if (args[0] === 'push' && beforePush) beforePush()
      return runGitStream(first, args, { output, ...opts, repoDir: first })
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
    assert.equal(result.syncReason, 'lease-rejected')
    assert.equal(result.error, LEASE_REJECTED_MESSAGE)
  }

  const pushToken = await preview()
  assert.equal(await readLeaseSha(ctx.git, 'origin', target), tracked)
  assert.equal((await sync(ctx, forcePush)).code, 'bad-request')
  stale(await sync(ctx, { ...forcePush, pushToken: '0'.repeat(64) }))
  stale(await sync(ctx, { ...forcePush, previewPush: true, pushToken: '0'.repeat(64) }))
  const rejected = await sync(ctx, { ...push, pushToken })
  assert.equal(rejected.code, 'git-failed')
  assert.equal(rejected.syncReason, 'remote-ahead')
  assert.equal(remoteHead(), tracked)
  const forced = await sync(ctx, { ...forcePush, pushToken })
  assert.equal(forced.ok, true, JSON.stringify(forced))
  assert.equal(forced.data.forceWithLease, true)
  assert.match(forced.data.summary, /带保护覆盖远端/)
  assert.equal(remoteHead(), rewritten)
  const actualPushes = commands.filter(args => args[0] === 'push')
  assert.equal(actualPushes.length, 1, '普通推送不得为非快进的更新附加可覆盖历史的租约')
  assert.ok(actualPushes[0].includes(`--force-with-lease=${target}:${tracked}`))
  assert.ok(actualPushes.every(args => !args.includes('--force') && !args.includes('--force-with-lease')))
  console.log('✓ 普通推送被拒、带显式租约强推成功、缺失或不匹配的令牌被拒')

  git(second, 'fetch')
  git(second, 'reset', '--hard', 'origin/main')
  git(first, 'reset', '--hard', initial)
  commit(first, 'different rewrite')
  const staleToken = await preview()
  const advance = commit(second, 'another contributor')
  git(second, 'push')
  const gitRejected = await sync(ctx, { ...push, pushToken: await preview() })
  assert.equal(gitRejected.code, 'git-failed')
  assert.equal(gitRejected.syncReason, 'remote-ahead')
  assert.match(gitRejected.error, /non-fast-forward|fetch first/i)
  assert.ok(!commands.findLast(args => args[0] === 'push').some(arg => arg.startsWith('--force-with-lease=')))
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

  git(first, 'switch', '-q', '-c', 'force-create')
  const createdHead = git(first, 'rev-parse', 'HEAD')
  const created = await sync(ctx, { ...forcePush, pushToken: await preview() })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(git(origin, 'rev-parse', 'refs/heads/force-create'), createdHead)
  assert.equal(git(first, 'rev-parse', '@{upstream}'), createdHead)
  assert.ok(commands.findLast(args => args[0] === 'push').includes('--force-with-lease=refs/heads/force-create:'))
  git(first, 'switch', '-q', '-c', 'force-race')
  beforePush = () => {
    beforePush = undefined
    git(second, 'push', 'origin', 'HEAD:refs/heads/force-race')
  }
  stale(await sync(ctx, { ...forcePush, pushToken: await preview() }))
  assert.equal(git(origin, 'rev-parse', 'refs/heads/force-race'), racingAdvance)
  git(first, 'switch', '-q', '-c', 'force-same-oid')
  git(second, 'fetch', 'origin', 'force-create')
  beforePush = () => {
    beforePush = undefined
    git(second, 'push', 'origin', 'FETCH_HEAD:refs/heads/force-same-oid')
  }
  stale(await sync(ctx, { ...forcePush, pushToken: await preview() }))
  assert.equal(git(origin, 'rev-parse', 'refs/heads/force-same-oid'), createdHead)
  git(first, 'switch', '-q', '-c', 'force-truncated')
  const truncatedProbeCtx = {
    ...ctx,
    git: async (args, opts) => {
      const result = await ctx.git(args, opts)
      return args[0] === 'ls-remote' ? { ...result, truncated: true } : result
    }
  }
  const truncatedPreview = await sync(truncatedProbeCtx, { ...push, previewPush: true })
  assert.equal((await sync(truncatedProbeCtx, { ...forcePush, pushToken: truncatedPreview.data.pushToken })).code, 'bad-request')
  assert.equal(git(origin, 'for-each-ref', 'refs/heads/force-truncated'), '')
  console.log('✓ 首次强推用空租约创建分支，防止抢先创建被覆盖，截断探测阻断推送')

  git(first, 'switch', '-q', 'main')
  git(first, 'fetch')
  git(first, 'reset', '--hard', 'origin/main')
  const next = commit(first, 'fast-forward for ordinary leased push')
  beforePush = () => {
    beforePush = undefined
    git(second, 'push', '--force', 'origin', `${advance}:${target}`)
  }
  stale(await sync(ctx, { ...push, pushToken: await preview() }))
  assert.ok(commands.findLast(args => args[0] === 'push').includes(`--force-with-lease=${target}:${racingAdvance}`))
  assert.equal(remoteHead(), advance, '并发回退仍快进可达，普通推送也必须拒绝')
  git(first, 'fetch')
  const hook = path.join(origin, 'hooks', 'pre-receive')
  fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const hookRejected = await sync(ctx, { ...push, pushToken: await preview() })
  assert.equal(hookRejected.code, 'git-failed')
  assert.equal(hookRejected.syncReason, undefined)
  assert.match(hookRejected.error, /pre-receive hook declined/)
  assert.equal(remoteHead(), advance)
  fs.unlinkSync(hook)
  console.log('✓ 普通租约拒绝并发回退，钩子拒绝保留 Git 原文')

  const rewrittenOrigin = path.join(temp, 'rewritten-origin.git')
  git(temp, 'init', '--bare', rewrittenOrigin)
  const confirmedUrl = git(first, 'remote', 'get-url', '--push', 'origin')
  git(first, 'config', 'remote.origin.pushurl', confirmedUrl)
  const rewritePush = `url.${rewrittenOrigin}.pushInsteadOf`
  const rewriteAll = `url.${rewrittenOrigin}.insteadOf`
  git(first, 'config', rewritePush, confirmedUrl)
  beforePush = () => {
    beforePush = undefined
    git(first, 'config', rewriteAll, confirmedUrl)
  }
  const pinned = await sync(ctx, { ...push, pushToken: await preview() })
  assert.equal(pinned.ok, true, JSON.stringify(pinned))
  const pinnedCommand = commands.findLast(args => args[0] === 'push')
  assert.equal(pinnedCommand[pinnedCommand.indexOf('--') + 1], confirmedUrl.startsWith('/') ? pathToFileURL(confirmedUrl).href : confirmedUrl)
  assert.equal(remoteHead(), next)
  assert.equal(git(rewrittenOrigin, 'for-each-ref', 'refs/heads'), '')
  git(first, 'config', '--unset', rewritePush)
  git(first, 'config', '--unset', rewriteAll)
  git(first, 'config', '--unset', 'remote.origin.pushurl')
  git(second, 'fetch')
  git(second, 'reset', '--hard', 'origin/main')
  console.log('✓ 推送使用已确认 URL，pushInsteadOf 和确认后修改的 insteadOf 均未改变目标')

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

  for (const file of ['local.txt', 'other.txt', 'remote.txt']) fs.writeFileSync(path.join(second, file), 'base\n')
  git(second, 'add', '.')
  commit(second, 'add tracked stash fixtures')
  git(second, 'push')
  git(first, 'pull', '--ff-only', 'origin', 'main')
  fs.writeFileSync(path.join(second, 'remote.txt'), 'remote update\n')
  git(second, 'add', 'remote.txt')
  commit(second, 'remote update outside stash paths')
  git(second, 'push')
  fs.writeFileSync(path.join(first, 'local.txt'), 'local dirty\n')

  let otherStash
  let appliedStash
  const legacyCtx = {
    ...ctx,
    git: async (args, opts) => {
      if (args[0] === '--version') return { ok: true, stdout: 'git version 2.26.0', stderr: '' }
      if (args.includes('--no-write-fetch-head')) return { ok: false, code: 129, stdout: '', stderr: "error: unknown option `no-write-fetch-head'\n" }
      if (args[0] === 'stash' && args[1] === 'apply' && !otherStash) {
        appliedStash = args[2]
        fs.writeFileSync(path.join(first, 'other.txt'), 'concurrent edit\n')
        git(first, 'stash', 'push', '-m', 'external stash')
        otherStash = git(first, 'rev-parse', 'stash@{0}')
      }
      return ctx.git(args, opts)
    }
  }
  const pull = { dir: first, op: 'pull', pullMode: 'merge' }
  const restored = await sync(legacyCtx, pull)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.match(appliedStash, /^[a-f0-9]{40}$/)
  assert.notEqual(appliedStash, otherStash)
  assert.equal(git(first, 'stash', 'list', '--format=%H'), otherStash)
  assert.equal(fs.readFileSync(path.join(first, 'local.txt'), 'utf8'), 'local dirty\n')
  assert.equal(fs.readFileSync(path.join(first, 'other.txt'), 'utf8'), 'base\n')

  fs.writeFileSync(path.join(second, 'local.txt'), 'remote conflicting change\n')
  git(second, 'add', 'local.txt')
  commit(second, 'remote update conflicts with stash')
  git(second, 'push')
  const stashConflict = await sync(legacyCtx, pull)
  assert.equal(stashConflict.code, 'conflict', JSON.stringify(stashConflict))
  assert.deepEqual(stashConflict.conflictFiles, ['local.txt'])
  const pendingSha = git(first, 'rev-parse', 'stash@{0}')
  assert.deepEqual(stashConflict.pendingStash, { sha: pendingSha, ref: 'stash@{0}' })
  assert.equal(stashConflict.error, `自动贮藏未能恢复，已保留为 stash@{0}: ${pendingSha.slice(0, 7)}`)
  assert.deepEqual(git(first, 'stash', 'list', '--format=%H').split(/\r?\n/), [pendingSha, otherStash])
  git(first, 'reset', '--hard', 'HEAD')
  console.log('✓ 旧 Git 按 OID 恢复贮藏并保留并发写入，冲突时返回贮藏位置')

  const server = http.createServer((_request, response) => {
    response.writeHead(401, { 'WWW-Authenticate': 'Basic realm="sync-safety-smoke"' }).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const username = 'sync-safety-fixture-user'
    const password = 'sync-safety-fixture=password'
    git(first, 'remote', 'set-url', 'origin', `http://${username}:${password}@127.0.0.1:${server.address().port}/origin.git`)
    const authFailure = await sync(ctx, { ...push, pushToken: await preview() })
    assert.equal(authFailure.code, 'auth-required', JSON.stringify(authFailure))
    const entries = output.list(first)
    assert.ok(entries.some(entry => entry.cmd.includes('get-url') && entry.stdout.includes('http://***')))
    assert.ok(entries.some(entry => entry.cmd.includes(' push ') && entry.cmd.includes('http://***')))
    const logs = JSON.stringify(entries)
    assert.ok(!logs.includes(username) && !logs.includes(password), '凭据出现在命令日志里')
    assert.ok(!authFailure.error.includes(username) && !authFailure.error.includes(password), '凭据出现在错误文案里')
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    output.dispose()
  }
  console.log('✓ get-url 和 push 命令日志及认证错误隐藏 URL 凭据')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

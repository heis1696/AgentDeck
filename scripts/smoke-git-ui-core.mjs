import assert from 'node:assert/strict'
import childProcess, { execFileSync, spawn } from 'node:child_process'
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
  // 受控「系统」凭据管理器：exec.ts 会剥离 GIT_CONFIG_GLOBAL 但保留 HOME，
  // 因此在隔离 HOME 放一个惰性 helper（不输出、不落盘），保证 detectSystemHelper 与
  // 系统登录路径在任意宿主机上都确定性可用，真机 GCM 绝不参与
  fs.writeFileSync(path.join(emptyHome, '.gitconfig'), '[credential]\n\thelper = !exit 0\n')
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
      export { createWorktreeAtBranch, resolveInheritedIntegrationState } from './src/main/git'
      export { TaskStore } from './src/main/store'
      export { createExecutionOwner } from './src/main/persistence'
      export { mergeTaskIntegrationToBase } from './src/main/auto-merge'
      export { handlers } from 'electron'`, resolveDir: root },
    plugins: [{ name: 'ipc-stub', setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
        contents: `export const handlers = new Map(); export const ipcMain = { handle: (name, fn) => handlers.set(name, fn) }`
      }))
    } }],
    bundle: true, platform: 'node', format: 'cjs', outfile
  })
  const { GitWorkbenchService, GitOutput, GitCredentialVault, parsePorcelainV2Z, runGitStream, withRepoWriteLock, registerGitUiIpc, handlers } = createRequire(import.meta.url)(outfile)
  const { sanitizeGitOutput, sync, formatSyncSummary, normalizeGitCredentialHost, detectGitCredentialProvider, defaultGitPatUsername, buildGitPatCreateUrl, looksLikeGitPat, classifyGitAuthFailure, detectSystemHelper, parseSystemHelperValues, isArchivedIntegrationItem } = createRequire(import.meta.url)(outfile)
  assert.equal(sanitizeGitOutput('https://abc@host http://user:pass@host'), 'https://***@host http://***@host')
  assert.equal(sanitizeGitOutput('Authorization: Bearer partial'), 'Authorization: Bearer ***')
  assert.equal(sanitizeGitOutput('Authorization: xyz\nnext'), 'Authorization: ***\nnext')
  assert.equal(normalizeGitCredentialHost('http://user:pass@192.0.2.10:9080/org/sample-repo.git?x=1'), 'http://192.0.2.10:9080')
  assert.equal(normalizeGitCredentialHost('https://GitHub.com:443/org/repo.git'), 'https://github.com')
  assert.equal(normalizeGitCredentialHost('ssh://git@github.com/org/repo.git'), null)
  assert.equal(normalizeGitCredentialHost('http://bad\nhost'), null)
  assert.equal(formatSyncSummary('pull', 'Already up to date.\n', ''), '拉取完成 · 已是最新，无需更新')
  assert.equal(formatSyncSummary('pull', 'Updating a..b\nFast-forward\n a | 1 +\n 14 files changed, 787142 insertions(+), 386 deletions(-)\n', ''), '拉取完成 · 更新 14 个文件（+787142 / -386）')
  assert.equal(formatSyncSummary('push', '', 'Everything up-to-date\n'), '推送完成 · 远端已是最新')
  // ===== 2FA 底座纯函数回归（平台识别 / 默认用户名 / PAT 直达链接 / 令牌形态 / 认证失败分类 / 系统 helper 解析） =====
  assert.equal(detectGitCredentialProvider('https://gitlab.com/org/repo.git'), 'gitlab')
  assert.equal(detectGitCredentialProvider('https://gitlab.mycompany.com:8443/org/repo'), 'gitlab')
  assert.equal(detectGitCredentialProvider('http://192.0.2.10:9080', 'remote: HTTP Basic: Access Denied. The provided password or token is incorrect for read_repository'), 'gitlab')
  assert.equal(detectGitCredentialProvider('https://github.com/org/repo.git'), 'github')
  assert.equal(detectGitCredentialProvider('https://git.mycompany.com/org/repo.git', 'x-access-token required'), 'github')
  assert.equal(detectGitCredentialProvider('https://gitea.internal:3000/a/b'), 'gitea')
  assert.equal(detectGitCredentialProvider('https://gitee.com/a/b'), 'gitee')
  assert.equal(detectGitCredentialProvider('https://bitbucket.org/a/b'), 'bitbucket')
  assert.equal(detectGitCredentialProvider('https://dev.azure.com/org/proj'), 'azure')
  assert.equal(detectGitCredentialProvider('https://example.com/a/b'), 'generic')
  assert.equal(defaultGitPatUsername('gitlab'), 'oauth2')
  assert.equal(defaultGitPatUsername('github'), 'x-access-token')
  assert.equal(defaultGitPatUsername('gitea'), 'token')
  assert.equal(defaultGitPatUsername('gitee'), '')
  assert.equal(defaultGitPatUsername('bitbucket'), '')
  assert.ok(buildGitPatCreateUrl('https://gitlab.com', 'gitlab')?.includes('/-/user_settings/personal_access_tokens'))
  assert.equal(buildGitPatCreateUrl('https://gitlab.com', 'generic'), null)
  assert.equal(buildGitPatCreateUrl('not a url', 'gitlab'), null)
  assert.equal(looksLikeGitPat(' glpat-AbC123 '), true)
  assert.equal(looksLikeGitPat('ghp_0123456789abcdef'), true)
  assert.equal(looksLikeGitPat('github_pat_XXXX'), true)
  assert.equal(looksLikeGitPat('password123'), false)
  assert.equal(looksLikeGitPat(''), false)
  assert.deepEqual(
    classifyGitAuthFailure('remote: HTTP Basic: Access Denied\nremote: You must use a GitLab personal access token with 2FA enabled\nfatal: Authentication failed'),
    { authRequired: true, hint: 'two-factor-required', providerHint: 'gitlab' })
  assert.deepEqual(
    classifyGitAuthFailure('fatal: could not read Username for \'https://git.corp.example\': terminal prompts disabled\nerror: missing OAuth configuration for git.corp.example\nsee https://aka.ms/gcm/gitlab for more information'),
    { authRequired: true, hint: 'gcm-oauth-unconfigured', providerHint: 'gitlab' })
  assert.deepEqual(
    classifyGitAuthFailure('remote: HTTP 403: insufficient scope\nremote: The provided token does not contain the read_repository scope or has expired'),
    { authRequired: true, hint: 'token-scope', providerHint: 'gitlab' })
  assert.deepEqual(
    classifyGitAuthFailure('fatal: your account is marked as requiring 2FA, token revoked and expired'),
    { authRequired: true, hint: 'two-factor-required' })
  assert.deepEqual(classifyGitAuthFailure('fatal: authentication canceled by user'), { authRequired: true, hint: 'interactive-cancelled' })
  assert.deepEqual(classifyGitAuthFailure('fatal: cannot prompt because user interactivity has been disabled.'), { authRequired: true, hint: 'gcm-unavailable' })
  assert.deepEqual(classifyGitAuthFailure('fatal: Authentication failed for \'https://host/repo\''), { authRequired: true, hint: 'invalid-credentials' })
  assert.deepEqual(classifyGitAuthFailure(''), { authRequired: false })
  // git 语义：空字符串 helper（credential.helper=）重置之前的全部定义，只取最后一段生效列表
  assert.deepEqual(parseSystemHelperValues('manager\n\nstore'), ['store'])
  assert.deepEqual(parseSystemHelperValues('a\nb'), ['a', 'b'])
  assert.deepEqual(parseSystemHelperValues(''), [])
  const helperInfo = await detectSystemHelper()
  assert.equal(typeof helperInfo.available, 'boolean')
  if (helperInfo.available) assert.equal(typeof helperInfo.name, 'string')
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
  // 钉住门面表面规模：新增 git-ui 通道时同步 +1（下一行的 deepEqual 负责逐条穷举）
  assert.equal(invokes.length, 48)
  assert.ok(invokes.includes('git-ui:apply-delivery') && invokes.includes('git-ui:conflict-versions'))
  assert.deepEqual([...handlers.keys()].sort(), invokes.sort())
  for (const handle of handlers.values()) code(await handle({}, null), 'bad-request')
  code(await handlers.get('git-ui:integrations')({}, { repoDir: dir, mode: 'invalid' }), 'bad-request')
  code(await handlers.get('git-ui:integrations')({}, { repoDir: dir, mode: 'summary', extra: true }), 'bad-request')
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
    ['ignore-file', { dir, patterns: ['foo\n!bar'] }], ['reveal-file', { dir, file: '.git/config' }],
    ['clear-stale-lock', { dir: 'relative/path' }], ['clear-stale-lock', { dir, extra: true }]
  ]) code(await handlers.get('git-ui:' + channel)({}, input), 'bad-request')
  const review = { taskId: 'task', expectedSourceSha: 'a'.repeat(40), expectedTargetSha: 'b'.repeat(40),
    expectedSourceBranch: 'topic', expectedTargetBranch: 'main', conflictAgentId: 'dev', strategy: 'keep-conflict-for-agent' }
  const submit = handlers.get('git-ui:merge-integration')
  code(await submit({}, review), 'not-found')
  for (const field of ['expectedSourceBranch', 'expectedTargetBranch', 'conflictAgentId']) {
    code(await submit({}, { ...review, [field]: 'bad\nvalue' }), 'bad-request')
  }
  const dismissIpc = handlers.get('git-ui:dismiss-integration')
  for (const badDismiss of [
    { dir },
    { dir, taskId: 'task', unknownKey: true },
    { dir, taskId: '../bad' },
    { dir, branch: '--bad' },
    { dir, branch: 'a..b' },
    { dir, worktreePath: 'relative/wt' },
    { dir, taskId: 'task', cleanup: 'yes' },
    { dir, taskId: 'task', note: 'bad\x01note' }
  ]) code(await dismissIpc({}, badDismiss), 'bad-request')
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
  {
    // 只跟踪临时仓库的真实 Git 子进程，按调用数断言，不依赖宿主机时钟。
    const commands = []
    const original = childProcess.spawn
    childProcess.spawn = function (bin, args, ...rest) {
      if (/git(?:\.exe)?$/i.test(bin)) commands.push(args)
      return original.call(this, bin, args, ...rest)
    }
    try {
      const [snapshot, summary, output] = await Promise.all([
        service.status(dir), service.integrations(dir, 'summary'), service.outputList(dir)
      ])
      assert.equal(data(snapshot).headSha, data(summary).currentHeadSha)
      data(output)
      assert.equal(commands.filter(args => args.includes('--absolute-git-dir')).length, 1, '一次打开只做一轮目录检查')
      assert.equal(commands.filter(args => args.includes('status')).length, 1, '状态和主仓摘要共用一次扫描')
      write(file, 'changed\n')
      const changed = data(await service.status(dir))
      assert.equal(changed.unstaged[0].path, file, '完成后再次读必须看到外部编辑')
      assert.equal(commands.filter(args => args.includes('status')).length, 2)
      commands.length = 0
      const patch = data(await service.diff({ dir, scope: 'unstaged', file }))
      assert.equal(commands.filter(args => args.includes('diff')).length, 1)
      assert.match(patch.diff, /^diff --git /)
      assert.ok(!patch.diff.includes('\0') && patch.hunkHashes?.length === 1)
      assert.deepEqual([patch.additions, patch.deletions], [1, 1])
      write(file, 'binary\0data')
      const binary = data(await service.diff({ dir, scope: 'unstaged', file }))
      assert.deepEqual([binary.binary, binary.diff], [true, ''])
      write(file, '0123456789\n'.repeat(31000))
      const large = data(await service.diff({ dir, scope: 'unstaged', file }))
      assert.equal(large.additions, 31000)
      assert.ok(large.truncated && !large.hunkHashes && Buffer.byteLength(large.diff) <= 256 * 1024)
      write(file, 'base\n')
      assert.ok(data(await service.diff({ dir, scope: 'unstaged', file })).empty)
    } finally {
      childProcess.spawn = original
    }
  }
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
  write(file, 'main only\n')
  const [linked, mainSummary] = await Promise.all([service.status(wt), service.integrations(wt, 'summary')])
  assert.equal(data(linked).unstaged.length, 0)
  assert.equal(data(mainSummary).mainDirty, true, '关联工作树的摘要必须另读主仓')
  write(file, 'base\n')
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
  assert.deepEqual(repos.map(item => item.repoDir), [other, dir], '并发探测仍按候选顺序返回并跳过损坏与缺失目录')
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
  for (const task of [{ status: 'running' }, { status: 'queued' }, { status: 'queued', parked: true },
    { status: 'running', worktree: { repoDir: dir, path: wt } }]) {
    tasks.push({ id: 'active', workdir: dir, title: 'active', ...task })
    const state = data(await service.status(dir))
    assert.equal(state.ownership, 'writable-main')
    assert.deepEqual(state.activeTasks.map(item => item.taskId), task.status === 'running' && !task.worktree ? ['active'] : [])
    data(await service.stage({ dir, files: [file] }))
    tasks.pop()
  }
  tasks.push({ id: 'busy', workdir: wt, status: 'queued', worktree: { repoDir: dir, path: wt }, gitOperation: {} })
  assert.equal(data(await service.status(dir)).ownership, 'locked-by-task', 'queued tasks with a live Git operation must block writes')
  tasks[0].status = 'done'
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
  const previewPush = () => service.sync({ dir, op: 'push', previewPush: true })
  git('config', 'remote.origin.mirror', 'true')
  code(await previewPush(), 'bad-request')
  git('config', '--unset', 'remote.origin.mirror')
  git('config', 'push.default', 'matching')
  git('config', 'push.followTags', 'true')
  git('config', 'remote.origin.push', 'refs/heads/*:refs/heads/*')
  git('branch', 'agentdeck/private')
  git('tag', '-a', 'private-test', '-m', 'local')
  code(await service.branchOp({ dir, op: 'merge', name: 'agentdeck/private', refKind: 'local' }), 'bad-request')
  const preview = data(await previewPush())
  assert.match(preview.summary, /main → origin\/main/)
  assert.match(preview.pushTargetKey, /^[0-9a-f]{64}$/)
  assert.equal(preview.pushWorkerKey, undefined)
  code(await service.sync({ dir, op: 'push', pushToken: 'stale' }), 'stale-ref')
  data(await service.sync({ dir, op: 'push', pushToken: preview.pushToken, setUpstream: true, expectedHeadSha: git('rev-parse', 'HEAD'), expectedBranch: 'main' }))
  data(await service.sync({ dir, op: 'push', pushToken: data(await previewPush()).pushToken }))
  assert.deepEqual(git('ls-remote', '--refs', 'origin').split(/\r?\n/).map(line => line.split('\t')[1]), ['refs/heads/main', 'refs/tags/remote-only'])
  git('config', '--unset', 'remote.origin.push')
  git('switch', 'agentdeck/private')
  code(await previewPush(), 'bad-request')
  git('switch', '-c', 'legacy-worker-test')
  git('commit', '--allow-empty', '--author=AgentDeck Worker <agentdeck@local>', '-m', 'legacy')
  const legacy = data(await previewPush())
  assert.match(legacy.summary, /本地历史.*AgentDeck Worker/)
  assert.match(legacy.pushWorkerKey, /^[0-9a-f]{64}$/)
  assert.notEqual(legacy.pushTargetKey, preview.pushTargetKey)
  git('commit', '--allow-empty', '-m', 'ordinary')
  const ordinary = data(await previewPush())
  assert.equal(ordinary.pushWorkerKey, legacy.pushWorkerKey)
  assert.equal(ordinary.pushTargetKey, legacy.pushTargetKey)
  assert.notEqual(ordinary.pushToken, legacy.pushToken)
  git('-c', 'user.name=AgentDeck Worker', 'commit', '--allow-empty', '--author=User <user@example.com>', '-m', 'worker-committer')
  assert.notEqual(data(await previewPush()).pushWorkerKey, legacy.pushWorkerKey)
  git('switch', 'main')
  assert.equal(git('rev-parse', '@{upstream}'), git('rev-parse', 'HEAD'))
  const confirmedPush = data(await previewPush())
  assert.equal(confirmedPush.pushTargetKey, preview.pushTargetKey)
  git('config', 'remote.origin.pushurl', `${remote}/`)
  assert.notEqual(data(await previewPush()).pushTargetKey, confirmedPush.pushTargetKey)
  git('config', '--unset', 'remote.origin.pushurl')
  assert.equal(confirmedPush.canAutoPull, true)
  git('remote', 'add', 'fork', remote)
  git('config', 'branch.main.pushRemote', 'fork')
  assert.equal(data(await previewPush()).canAutoPull, false)
  code(await service.sync({ dir, op: 'pull', pushToken: confirmedPush.pushToken }), 'stale-ref')
  git('config', '--unset', 'branch.main.pushRemote')
  git('remote', 'remove', 'fork')
  const mergeMain = git('rev-parse', 'HEAD')
  git('switch', '-c', 'manual-target')
  git('config', 'branch.manual-target.mergeOptions', '--no-commit')
  const mergeInput = { dir, op: 'merge', name: 'legacy-worker-test', refKind: 'local', noFf: true, expectedHeadSha: mergeMain, expectedBranch: 'manual-target' }
  code(await service.branchOp({ ...mergeInput, expectedSourceSha: mergeMain }), 'stale-ref')
  data(await service.branchOp({ ...mergeInput, expectedSourceSha: git('rev-parse', 'legacy-worker-test') }))
  assert.equal(git('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3)
  git('switch', 'main')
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
  // 交互模式显式设置 GCM_GUI_PROMPT=true（Windows/macOS 无 TTY 下可靠弹出 GCM GUI / 浏览器 2FA 窗口），非交互不强设
  const probeGui = await runGitStream(dir, ['-c', 'alias.probegui=!echo "$GCM_INTERACTIVE:$GCM_GUI_PROMPT"', 'probegui'], { env: { GCM_INTERACTIVE: 'always' } })
  assert.equal(probeGui.stdout.trim(), 'always:true')
  const probeNoGui = await runGitStream(dir, ['-c', 'alias.probenogui=!echo "$GCM_INTERACTIVE:${GCM_GUI_PROMPT:-unset}"', 'probenogui'], { env: { GCM_INTERACTIVE: 'never' } })
  assert.equal(probeNoGui.stdout.trim(), 'never:unset')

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
  // 最小 smart-HTTP 服务端：认证闸门通过后以 CGI 方式转发给本机 git http-backend，
  // 让「正确凭据 → 同步真正成功」走完整协议握手（v0/v2 自动协商），而非仅发送认证头的假响应。
  const parseCgi = (raw, res) => {
    const split = raw.indexOf('\r\n\r\n')
    const headText = raw.subarray(0, split < 0 ? raw.length : split).toString('utf8')
    const body = split < 0 ? Buffer.alloc(0) : raw.subarray(split + 4)
    let status = 200
    let contentType
    for (const line of headText.split('\r\n')) {
      const colon = line.indexOf(':')
      if (colon <= 0) continue
      const name = line.slice(0, colon).trim().toLowerCase()
      const value = line.slice(colon + 1).trim()
      if (name === 'status') status = Number((value.match(/\d{3}/) || ['200'])[0])
      else if (name === 'content-type') contentType = value
    }
    res.statusCode = status
    if (contentType) res.setHeader('Content-Type', contentType)
    return body
  }
  const serveUploadPack = (req, res, body) => {
    const url = new URL(req.url, 'http://localhost')
    const input = Buffer.concat(body)
    const child = spawn('git', ['http-backend'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: temp,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: decodeURIComponent(url.pathname),
        QUERY_STRING: url.search.startsWith('?') ? url.search.slice(1) : url.search,
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: String(req.headers['content-type'] || ''),
        CONTENT_LENGTH: String(input.length),
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {})
      }
    })
    const out = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.on('close', code => {
      if (code !== 0 && !out.length) {
        res.statusCode = 500
        res.end('http-backend failed')
        return
      }
      res.end(parseCgi(Buffer.concat(out), res))
    })
    child.stderr.resume()
    child.stdin.end(input)
  }
  const authServer = http.createServer((req, res) => {
    if (authMode === 'redirect-evil') {
      const evilPort = evilServer.address().port
      res.statusCode = 302
      res.setHeader('Location', `http://127.0.0.1:${evilPort}/repo.git/info/refs?service=git-upload-pack`)
      res.end()
      return
    }
    const expectedByMode = {
      'require-alice': 'Basic ' + Buffer.from('alice:s3cr3t-pass!').toString('base64'),
      'require-pat': 'Basic ' + Buffer.from('oauth2:glpat-e2e-token').toString('base64')
    }
    if (authMode !== 'open') {
      const auth = req.headers.authorization || ''
      if (auth) seenAuthHeaders.push(auth)
      const expected = expectedByMode[authMode]
      if (!expected || auth !== expected) {
        res.statusCode = 401
        res.setHeader('WWW-Authenticate', 'Basic realm="sample-repo"')
        res.end('unauthorized')
        return
      }
    }
    const body = []
    req.on('data', chunk => body.push(chunk))
    req.on('end', () => serveUploadPack(req, res, body))
  })
  await new Promise(resolve => evilServer.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => authServer.listen(0, '127.0.0.1', resolve))
  const authOrigin = `http://127.0.0.1:${authServer.address().port}`
  const evilOrigin = `http://127.0.0.1:${evilServer.address().port}`
  try {
    git('config', `http.${authOrigin}.proxy`, '')
    git('config', `http.${evilOrigin}.proxy`, '')
    git('remote', 'set-url', 'origin', `${authOrigin}/local.git`)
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

    // ===== 2FA 回归：先验再存不变量 / PAT 归类 / 系统托管彻底解除 GCM 冲突 =====
    const adoptVault = new GitCredentialVault(temp, credentialCrypto)
    authMode = 'require-pat'
    // 错误令牌：返回 auth-required 且密码库绝不新增任何条目（先验再存不变量）
    const badPat = await service.sync({ dir, op: 'fetch', ephemeralCredential: { username: 'oauth2', secret: 'glpat-wrong-token', mode: 'pat' }, saveCredentialOnSuccess: true })
    code(badPat, 'auth-required')
    assert.equal(badPat.authRequired, true)
    assert.equal(badPat.authHost, authOrigin)
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.length, 0)
    // GitLab 2FA 报错 → 结构化 authHint: 'two-factor-required' + 平台提示，且同样不落盘
    const twoFa = await sync({
      git: async (args, options) => {
        if (args[0] === 'remote') return { ok: true, stdout: 'origin\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'symbolic-ref') return { ok: true, stdout: 'main\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'config') return { ok: true, stdout: 'https://gitlab.com/org/repo.git\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        assert.equal(options?.env?.GCM_INTERACTIVE, 'never')
        return { ok: false, code: 128, stdout: '', stderr: 'remote: HTTP Basic: Access Denied. The provided password or token is incorrect or you do not have access to this repository. Use a GitLab personal access token instead of a password.', truncated: false, cancelled: false }
      },
      conflictKind: async () => undefined
    }, { dir, op: 'fetch', ephemeralCredential: { username: 'oauth2', secret: 'glpat-wrong-2fa', mode: 'pat' }, saveCredentialOnSuccess: true }, undefined, 'writable-main', adoptVault)
    code(twoFa, 'auth-required')
    assert.equal(twoFa.authHint, 'two-factor-required')
    assert.equal(twoFa.authProviderHint, 'gitlab')
    assert.equal(twoFa.authHost, 'https://gitlab.com')
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.length, 0)
    // 正确令牌：先验通过后才加密写入密码库并返回 credentialSaved: true
    seenAuthHeaders.length = 0
    const patSync = await service.sync({ dir, op: 'fetch', ephemeralCredential: { username: 'oauth2', secret: 'glpat-e2e-token', mode: 'pat' }, saveCredentialOnSuccess: true })
    data(patSync)
    assert.equal(patSync.data.credentialSaved, true)
    assert.ok(seenAuthHeaders.includes('Basic ' + Buffer.from('oauth2:glpat-e2e-token').toString('base64')), '真实 git 进程应携带 PAT Basic 凭据')
    const patEntry = data(await handlers.get('git-ui:credential-list')({})).entries.find(entry => entry.host === authOrigin)
    assert.equal(patEntry?.username, 'oauth2')
    assert.equal(patEntry?.mode, 'pat')
    assert.equal(fs.readFileSync(path.join(temp, 'git-credentials.json'), 'utf8').includes('glpat-e2e-token'), false)
    // PAT 自动归类（glpat- 前缀）+ GitLab 留空用户名自动补 oauth2，落盘无明文
    const autoPat = data(await service.credentialSave({ host: 'https://gitlab.company.test/org/repo.git', username: 'someone', secret: 'glpat-auto-classified' }))
    assert.equal(autoPat.host, 'https://gitlab.company.test')
    const autoPatListed = data(await handlers.get('git-ui:credential-list')({})).entries.find(entry => entry.host === 'https://gitlab.company.test')
    assert.equal(autoPatListed?.mode, 'pat')
    assert.equal(autoPatListed?.username, 'someone')
    assert.equal(autoPatListed?.provider, 'gitlab')
    const oauthAuto = data(await service.credentialSave({ host: 'https://gitlab.company.test/org/repo.git', username: '', secret: 'whatever-secret', mode: 'pat' }))
    assert.equal(oauthAuto.username, 'oauth2')
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.find(entry => entry.host === 'https://gitlab.company.test')?.username, 'oauth2')
    assert.equal(fs.readFileSync(path.join(temp, 'git-credentials.json'), 'utf8').includes('glpat-auto-classified'), false)

    // 系统托管模式彻底解除与系统 GCM 的冲突
    data(await handlers.get('git-ui:credential-save')({}, { host: authOrigin, username: 'alice', secret: 's3cr3t-pass!' }))
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.find(entry => entry.host === authOrigin)?.mode, 'password')
    // allowInteractiveAuth 同步成功 → 采纳为系统托管：旧密文彻底清除、resolve 返回 null
    let adoptFetchSeen = false
    const adopted = await sync({
      git: async (args, options) => {
        if (args[0] === 'remote') return { ok: true, stdout: 'origin\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'symbolic-ref') return { ok: true, stdout: 'main\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'config') return { ok: true, stdout: `${authOrigin}/org/repo.git\n`, stderr: '', truncated: false, cancelled: false, code: 0 }
        adoptFetchSeen = true
        assert.equal(options?.env?.GCM_INTERACTIVE, 'always')
        assert.equal(options?.env?.GCM_GUI_PROMPT, 'true')
        assert.equal(options?.internalArgs, undefined)
        return { ok: true, stdout: '', stderr: '', truncated: false, cancelled: false, code: 0 }
      },
      conflictKind: async () => undefined
    }, { dir, op: 'fetch', allowInteractiveAuth: true }, undefined, 'writable-main', adoptVault)
    data(adopted)
    assert.ok(adoptFetchSeen)
    assert.equal(adopted.data.systemCredentialAdopted, true)
    assert.equal(data(await handlers.get('git-ui:credential-list')({})).entries.find(entry => entry.host === authOrigin)?.mode, 'system')
    assert.equal(await adoptVault.resolve(authOrigin), null)
    const adoptRecords = JSON.parse(fs.readFileSync(path.join(temp, 'git-credentials.json'), 'utf8'))
    const adoptRecord = adoptRecords.find(record => record.host === authOrigin)
    assert.equal(adoptRecord.mode, 'system')
    assert.equal('secret' in adoptRecord, false, '采纳系统托管后旧密文必须被彻底清除')
    assert.ok(!fs.readFileSync(path.join(temp, 'git-credentials.json'), 'utf8').includes('s3cr3t-pass!'))
    // 常规 sync 不再注入本地 helper（resolve 为 null），系统托管下仍要求认证 → auth-required
    const afterAdopt = await service.sync({ dir, op: 'fetch' })
    code(afterAdopt, 'auth-required')
    assert.ok(data(await service.outputList(dir)).every(entry => !entry.cmd.includes('credential.helper') && !entry.stderr.includes('s3cr3t-pass!')))
    // mode:'system' 保存无需加密可用（不含秘钥）；PAT 仍严格拒绝明文落盘
    cryptoAvailable = false
    const sysSave = data(await handlers.get('git-ui:credential-save')({}, { host: authOrigin, mode: 'system' }))
    assert.equal(sysSave.mode, 'system')
    assert.equal(sysSave.username, '')
    code(await handlers.get('git-ui:credential-save')({}, { host: authOrigin, username: 'alice', secret: 'x', mode: 'pat' }), 'unsupported')
    cryptoAvailable = true
    // mode:'system' + provider → 常规 sync 注入 -c credential.<origin>.provider=<p> 唤醒 GCM 对应协议
    data(await handlers.get('git-ui:credential-save')({}, { host: 'https://gitlab.company.test', mode: 'system', provider: 'gitlab' }))
    let policyInternalArgs
    const policySync = await sync({
      git: async (args, options) => {
        if (args[0] === 'remote') return { ok: true, stdout: 'origin\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'symbolic-ref') return { ok: true, stdout: 'main\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        if (args[0] === 'config') return { ok: true, stdout: 'https://gitlab.company.test/org/repo.git\n', stderr: '', truncated: false, cancelled: false, code: 0 }
        policyInternalArgs = options?.internalArgs
        assert.equal(options?.env?.GCM_INTERACTIVE, 'never')
        return { ok: true, stdout: '', stderr: '', truncated: false, cancelled: false, code: 0 }
      },
      conflictKind: async () => undefined
    }, { dir, op: 'fetch' }, undefined, 'writable-main', adoptVault)
    data(policySync)
    assert.deepEqual(policyInternalArgs, ['-c', 'credential.https://gitlab.company.test.provider=gitlab'])
    assert.ok(!policySync.data.systemCredentialAdopted)

    // ===== credential-system-login：IPC 参数验证 + 隔离注入行为测试（绝不污染宿主真实凭据） =====
    code(await handlers.get('git-ui:credential-system-login')({}, { host: 'ssh://git@example.com/a' }), 'bad-request')
    code(await handlers.get('git-ui:credential-system-login')({}, { host: authOrigin, dir: 'relative/path' }), 'bad-request')
    code(await handlers.get('git-ui:credential-system-login')({}, { host: authOrigin, unknown: 1 }), 'bad-request')
    code(await handlers.get('git-ui:credential-system-login')({}, { host: authOrigin, dir: other }), 'dir-not-allowed')
    const isolatedVault = new GitCredentialVault(path.join(temp, 'isolated-cred'), credentialCrypto)
    const helperAlways = async () => ({ available: true, name: 'manager' })
    const unsupported = await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test', provider: 'gitlab' }, { detectHelper: async () => ({ available: false }) })
    code(unsupported, 'unsupported')
    assert.equal(unsupported.authHint, 'gcm-unavailable')
    assert.equal(unsupported.authProviderHint, 'gitlab')
    assert.match(unsupported.error, /访问令牌 \(PAT\)/)
    code(await isolatedVault.interactiveSystemLogin({ host: 'not-a-url' }), 'bad-request')
    const isolatedCalls = []
    const isolatedRunner = async options => {
      isolatedCalls.push(options)
      const op = options.args[0] === 'ls-remote' ? 'ls-remote' : options.args.at(-1)
      if (op === 'ls-remote') return { ok: true, code: 0, stdout: '1234abcd\trefs/heads/main\n', stderr: '', cancelled: false }
      if (op === 'reject') return { ok: true, code: 0, stdout: '', stderr: '', cancelled: false }
      if (op === 'approve') return { ok: true, code: 0, stdout: '', stderr: '', cancelled: false }
      if (op === 'fill') {
        if (options.env.GCM_INTERACTIVE === 'never') {
          return { ok: true, code: 0, stdout: 'protocol=https\nhost=gitlab.example.test\nusername=probe-user\n', stderr: '', cancelled: false }
        }
        return { ok: true, code: 0, stdout: 'protocol=https\nhost=gitlab.example.test\nusername=bob\npassword=SUPER-SECRET-PW\n', stderr: '', cancelled: false }
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected command', cancelled: false }
    }
    // 路径 A：匹配仓库只读 ls-remote 验证 → 系统托管 + 静默探测用户名
    const loginA = data(await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test', provider: 'gitlab' }, {
      detectHelper: helperAlways,
      runCommand: isolatedRunner,
      verifyRepo: { dir, remoteTarget: 'origin' }
    }))
    assert.equal(loginA.verified, true)
    assert.equal(loginA.entry.mode, 'system')
    assert.equal(loginA.entry.username, 'probe-user')
    assert.deepEqual(isolatedCalls[0].args, ['ls-remote', '--heads', '--', 'origin'])
    assert.equal(isolatedCalls[0].env.GCM_INTERACTIVE, 'always')
    assert.equal(isolatedCalls[0].env.GCM_GUI_PROMPT, 'true')
    assert.deepEqual(isolatedCalls[0].internalArgs, ['-c', 'credential.https://gitlab.example.test.provider=gitlab'])
    assert.equal('output' in isolatedCalls[0], false, '系统登录命令绝不携带 output，防止明文入日志')
    assert.equal(await isolatedVault.resolve('https://gitlab.example.test'), null)
    assert.ok(!fs.readFileSync(path.join(temp, 'isolated-cred', 'git-credentials.json'), 'utf8').includes('SUPER-SECRET-PW'))
    // 路径 B：credential fill 弹窗 → approve 持久化 → 明文即刻丢弃，密码库只留 system 记录
    isolatedCalls.length = 0
    const loginB = data(await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test' }, {
      detectHelper: helperAlways,
      runCommand: isolatedRunner
    }))
    assert.equal(loginB.verified, false)
    assert.equal(loginB.entry.mode, 'system')
    assert.equal(loginB.entry.username, 'bob')
    const bFill = isolatedCalls.find(call => call.args.at(-1) === 'fill' && call.env.GCM_INTERACTIVE === 'always')
    assert.ok(bFill.input.startsWith('protocol=https\nhost=gitlab.example.test\n\n'))
    assert.equal(bFill.internalArgs, undefined)
    assert.equal('output' in bFill, false)
    const bApprove = isolatedCalls.find(call => call.args.at(-1) === 'approve')
    assert.ok(bApprove.input.includes('username=bob'))
    assert.ok(bApprove.input.includes('password=SUPER-SECRET-PW'))
    assert.equal(bApprove.env.GCM_INTERACTIVE, 'never')
    assert.ok(!JSON.stringify(loginB).includes('SUPER-SECRET-PW'))
    assert.ok(!fs.readFileSync(path.join(temp, 'isolated-cred', 'git-credentials.json'), 'utf8').includes('SUPER-SECRET-PW'))
    // resetExisting：先 reject 清缓存（generic + 特定 provider 各一次），全程非交互
    isolatedCalls.length = 0
    await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test', provider: 'gitlab', resetExisting: true }, {
      detectHelper: helperAlways,
      runCommand: isolatedRunner
    })
    const rejectCalls = isolatedCalls.filter(call => call.args.at(-1) === 'reject')
    assert.equal(rejectCalls.length, 2, 'reset 应同时清除 generic 与特定 provider 的系统缓存')
    assert.ok(rejectCalls.every(call => call.env.GCM_INTERACTIVE === 'never' && call.env.GIT_TERMINAL_PROMPT === '0'))
    assert.ok(rejectCalls.every(call => call.input.includes('host=gitlab.example.test')))
    assert.ok(rejectCalls.some(call => (call.internalArgs ?? []).includes('credential.https://gitlab.example.test.provider=gitlab')))
    // 失败分类：自建 GitLab missing OAuth → gcm-oauth-unconfigured + gitlab
    const oauthFail = await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test', provider: 'gitlab' }, {
      detectHelper: helperAlways,
      runCommand: async options => options.args.at(-1) === 'fill'
        ? { ok: false, code: 1, stdout: '', stderr: 'fatal: could not read Username\ngitlab: missing OAuth configuration\nsee https://aka.ms/gcm/gitlab', cancelled: false }
        : { ok: false, code: 1, stdout: '', stderr: '', cancelled: false }
    })
    code(oauthFail, 'auth-required')
    assert.equal(oauthFail.authHint, 'gcm-oauth-unconfigured')
    assert.equal(oauthFail.authProviderHint, 'gitlab')
    // 用户在弹窗取消 → cancelled
    const cancelledLogin = await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test' }, {
      detectHelper: helperAlways,
      runCommand: async () => ({ ok: false, code: null, stdout: '', stderr: '', cancelled: true })
    })
    code(cancelledLogin, 'cancelled')
    assert.equal(cancelledLogin.cancelled, true)
    // fill 成功但无密码 → auth-required，绝不写密码库
    const noSecret = await isolatedVault.interactiveSystemLogin({ host: 'https://gitlab.example.test' }, {
      detectHelper: helperAlways,
      runCommand: async options => options.args.at(-1) === 'fill'
        ? { ok: true, code: 0, stdout: 'protocol=https\nhost=gitlab.example.test\nusername=bob\n', stderr: '', cancelled: false }
        : { ok: true, code: 0, stdout: '', stderr: '', cancelled: false }
    })
    code(noSecret, 'auth-required')
    assert.equal(noSecret.authHint, 'invalid-credentials')
    // 服务层真实路径 A（authorize → 远端匹配 → verifyRepo → 只读 ls-remote）：开放模式无认证挑战，
    // 绝不触发系统凭据弹窗，验证通过后该 host 采纳为系统托管
    authMode = 'open'
    const loginOpen = data(await service.credentialSystemLogin({ host: authOrigin, dir }))
    assert.equal(loginOpen.verified, true)
    assert.equal(loginOpen.entry.mode, 'system')
    assert.equal(loginOpen.entry.host, authOrigin)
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

  // ===== v6 回归：孤立 REBASE_HEAD 不得误报 rebase 冲突，且只读探针不刷屏命令日志 =====
  const quietService = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => [batchRepoOk],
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
    const okHead = execFileSync('git', ['-C', batchRepoOk, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    const staleRebaseHead = path.join(batchRepoOk, '.git', 'REBASE_HEAD')
    fs.writeFileSync(staleRebaseHead, `${okHead}\n`)
    try {
      const staleStatus = data(await quietService.status(batchRepoOk))
      assert.equal(staleStatus.conflictKind, undefined, '孤立残留的 .git/REBASE_HEAD 不得误判为正在 rebase')
    } finally {
      fs.rmSync(staleRebaseHead, { force: true })
    }
    const realRebaseDir = path.join(batchRepoOk, '.git', 'rebase-merge')
    fs.mkdirSync(realRebaseDir)
    try {
      assert.equal(data(await quietService.status(batchRepoOk)).conflictKind, 'rebase', '真实 rebase-merge 目录仍应识别为 rebase')
    } finally {
      fs.rmSync(realRebaseDir, { recursive: true, force: true })
    }
    data(await quietService.status(batchRepoOk))
    data(await quietService.refs(batchRepoOk))
    data(await quietService.log({ dir: batchRepoOk, limit: 10 }))
    data(await quietService.integrations(batchRepoOk))
    data(await quietService.repos([batchRepoOk]))
    assert.equal(data(await quietService.outputList(batchRepoOk)).length, 0, '后台只读状态探针不得刷屏用户可见命令日志')
    fs.writeFileSync(path.join(batchRepoOk, 'f.txt'), 'v2\n')
    data(await quietService.stage({ dir: batchRepoOk, files: ['f.txt'] }))
    assert.ok(data(await quietService.outputList(batchRepoOk)).some(entry => entry.cmd.includes(' add -- ')), '显式写操作仍应记录到命令日志')

    // 额外排雷回归：worktree 占用标注 + 未跟踪目录贮藏与定位 + 脏工作区 autostash 拉取
    execFileSync('git', ['-C', batchRepoOk, 'restore', '--staged', '--worktree', 'f.txt'])
    const linkedWt = path.join(temp, 'linked-wt-occupied')
    execFileSync('git', ['-C', batchRepoOk, 'worktree', 'add', '-q', '-b', 'wt-occupied', linkedWt])
    try {
      const refsWithWt = data(await quietService.refs(batchRepoOk))
      const occupiedBranch = refsWithWt.localBranches.find(b => b.name === 'wt-occupied')
      assert.ok(occupiedBranch?.checkedOutWorktree, '被其他 worktree 占用的分支应标出 checkedOutWorktree')
    } finally {
      execFileSync('git', ['-C', batchRepoOk, 'worktree', 'remove', '--force', linkedWt])
    }
    const untrackedFolder = path.join(batchRepoOk, 'new-folder')
    fs.mkdirSync(untrackedFolder)
    fs.writeFileSync(path.join(untrackedFolder, 'a.txt'), 'dir stash\n')
    data(await quietService.revealFile({ dir: batchRepoOk, file: 'new-folder/', open: false }))
    code(await quietService.revealFile({ dir: batchRepoOk, file: 'new-folder/', open: true }), 'bad-request')
    data(await quietService.stashOp({ dir: batchRepoOk, op: 'save', files: ['new-folder/'], includeUntracked: true }))
    assert.equal(fs.existsSync(path.join(untrackedFolder, 'a.txt')), false, '未跟踪目录应能正确展开并贮藏')

    const localGit = (...args) => execFileSync('git', ['-C', batchRepoOk, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
    const manualPull = () => quietService.sync({ dir: batchRepoOk, op: 'pull', pullMode: 'manual-merge', expectedBranch: 'main', expectedHeadSha: localGit('rev-parse', 'HEAD') })
    const localChange = (name, value) => {
      fs.writeFileSync(path.join(batchRepoOk, name), `${value}\n`)
      localGit('add', '--', name)
      localGit('commit', '-qm', value)
      return localGit('rev-parse', 'HEAD')
    }
    localGit('config', 'pull.ff', 'only')
    localGit('config', 'pull.rebase', 'true')
    localGit('switch', '-c', 'remote-source')
    const fastForward = localChange('remote.txt', 'remote-first')
    localGit('push', 'origin', 'HEAD:main')
    localGit('switch', 'main')
    assert.equal(data(await manualPull()).mergePending, undefined)
    assert.equal(localGit('rev-parse', 'HEAD'), fastForward)
    const localHead = localChange('local.txt', 'local-only')
    localGit('switch', 'remote-source')
    const incoming = localChange('remote.txt', 'remote-second')
    localGit('push', 'origin', 'HEAD:main')
    localGit('switch', 'main')
    fs.writeFileSync(path.join(batchRepoOk, 'private.txt'), 'private\n')
    localGit('add', 'private.txt')
    code(await manualPull(), 'dirty-worktree')
    assert.equal(localGit('diff', '--cached', '--name-only'), 'private.txt')
    localGit('restore', '--staged', 'private.txt')
    assert.equal(data(await manualPull()).mergePending, true)
    assert.equal(localGit('rev-parse', 'HEAD'), localHead)
    const merging = data(await quietService.status(batchRepoOk))
    assert.deepEqual(merging.pendingMerge, { headSha: incoming, message: 'Merge origin/main into main' })
    assert.deepEqual(merging.conflictFiles, [])
    assert.deepEqual(merging.staged.map(entry => entry.path), ['remote.txt'])
    code(await quietService.sync({ dir: batchRepoOk, op: 'push', previewPush: true }), 'conflict')
    const mergeInput = { dir: batchRepoOk, expectedHeadSha: localHead, expectedBranch: 'main', expectedMergeHeadSha: incoming, message: 'reviewed by user' }
    code(await quietService.commit({ ...mergeInput, expectedMergeHeadSha: localHead }), 'stale-ref')
    data(await quietService.conflictAbort({ dir: batchRepoOk, kind: 'merge' }))
    code(await quietService.commit(mergeInput), 'stale-ref')
    assert.equal(localGit('rev-parse', 'HEAD'), localHead)
    assert.equal(data(await manualPull()).mergePending, true)
    data(await quietService.commit(mergeInput))
    assert.equal(localGit('log', '-1', '--format=%P|%s|%an'), `${localHead} ${incoming}|reviewed by user|B`)
    assert.equal(localGit('status', '--porcelain'), '?? private.txt')
    const ours = localChange('f.txt', 'ours')
    localGit('switch', 'remote-source')
    const theirs = localChange('f.txt', 'theirs')
    localGit('push', 'origin', 'HEAD:main')
    localGit('switch', 'main')
    code(await manualPull(), 'conflict')
    const resolvedInput = { ...mergeInput, expectedHeadSha: ours, expectedMergeHeadSha: theirs }
    code(await quietService.commit(resolvedInput), 'conflict')
    data(await quietService.conflictResolveSide({ dir: batchRepoOk, file: 'f.txt', side: 'ours', markResolved: true }))
    assert.equal(localGit('diff', '--cached', '--name-only'), '')
    data(await quietService.commit(resolvedInput))
    assert.equal(localGit('log', '-1', '--format=%P'), `${ours} ${theirs}`)
    assert.equal(localGit('rev-parse', 'origin/main'), theirs)
  } finally {
    quietService.dispose()
  }

  // Verify integration preflight and pending counts in a disposable repository.
  {
    const { inspectIntegrationHistory, getIntegrations, guardDirectory, dismissIntegration, createWorktreeAtBranch, mergeTaskIntegrationToBase } = createRequire(import.meta.url)(outfile)
    // Pure helper checks for isArchivedIntegrationItem
    assert.equal(isArchivedIntegrationItem({ archived: true, mode: 'fallback_dirty', preflight: 'conflict' }), true)
    assert.equal(isArchivedIntegrationItem({ archived: false, mode: 'dismissed', preflight: 'equivalent' }), false)
    assert.equal(isArchivedIntegrationItem({ mode: 'dismissed' }), true)
    assert.equal(isArchivedIntegrationItem({ preflight: 'equivalent' }), true)
    assert.equal(isArchivedIntegrationItem({ preflight: 'merged' }), true)
    assert.equal(isArchivedIntegrationItem({ mode: 'fallback_dirty', preflight: 'conflict' }), false)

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
    // Single-commit cherry-equivalent matches git cherry before trees/merge-tree.
    g('checkout', '-b', 'identical', base); put('source', 'source\n'); g('add', 'source'); g('commit', '-m', 'same tree different commit')
    const identical = g('rev-parse', 'HEAD')
    assert.equal((await inspectIntegrationHistory(repo, source, identical)).preflight, 'equivalent')
    // Multi-commit source vs single-commit same tree (different patch-ids) still hits direct 'identical'.
    g('checkout', '-b', 'identical-multi', base)
    put('source', 'step1\n'); g('add', 'source'); g('commit', '-m', 'step1')
    put('source', 'source\n'); g('add', 'source'); g('commit', '-m', 'step2')
    const identicalMulti = g('rev-parse', 'HEAD')
    assert.equal((await inspectIntegrationHistory(repo, source, identicalMulti)).preflight, 'identical')
    g('checkout', '-b', 'conflicting', base); put('shared', 'source change\n'); g('add', 'shared'); g('commit', '-m', 'conflict source')
    const conflictSource = g('rev-parse', 'HEAD')
    g('checkout', 'main'); put('shared', 'target change\n'); g('add', 'shared'); g('commit', '-m', 'conflict target')
    const conflictTarget = g('rev-parse', 'HEAD')
    g('checkout', '-b', 'equivalent', conflictTarget); put('source', 'source\n'); g('add', 'source'); g('commit', '-m', 'same change')
    const equivalent = g('rev-parse', 'HEAD')
    const cherryEquiv = await inspectIntegrationHistory(repo, equivalent, source)
    assert.equal(cherryEquiv.preflight, 'equivalent')
    // Simulated merge-tree identical (two commits vs one equivalent result + unrelated shared change) returns 'identical' with simulation reason.
    const simulatedIdentical = await inspectIntegrationHistory(repo, equivalent, identicalMulti)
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
    const summary = data(await getIntegrations(deps, repo, 'summary'))
    assert.equal(summary.summaryOnly, true)
    assert.equal(detail.summaryOnly, undefined)
    const badges = list => list.items.map(({ branch, aheadCount, needsMerge }) => ({ branch, aheadCount, needsMerge }))
    assert.deepEqual(badges(summary), badges(detail))
    assert.ok(summary.items.every(item => !item.preflight && !item.changedFiles.length))
    assert.equal(data(await handlers.get('git-ui:integrations')({}, { repoDir: repo, mode: 'summary' })).summaryOnly, true)
    const guarded = await guardDirectory(deps, repo)
    assert.equal(detail.items.filter(item => item.needsMerge).length, 1)
    assert.equal(guarded.pendingIntegrationCount, 1)
    assert.equal(detail.items.find(item => item.taskId === 'orphan').delivery.verdict, 'unknown')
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

  // ===== 等价同步识别 + 状态分层 + 弃用/清理闭环（git cherry / squash / tiering / dismissIntegration） =====
  {
    const { inspectIntegrationHistory, getIntegrations, guardDirectory, dismissIntegration, createWorktreeAtBranch, mergeTaskIntegrationToBase } = createRequire(import.meta.url)(outfile)
    const repo = path.join(temp, 'equivalent-dismiss-repo')
    fs.mkdirSync(repo)
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
    const put = (name, value) => fs.writeFileSync(path.join(repo, name), value)
    g('init', '-b', 'main'); g('config', 'user.name', 'Test'); g('config', 'user.email', 'test@example.com')
    put('app.txt', 'v0\n'); g('add', '.'); g('commit', '-m', 'base')

    // 1) 多提交 cherry-pick 等价同步 + main 后续修改同一文件（原本 merge-tree 会报 conflict）
    g('checkout', '-b', 'agentdeck/task-cherry')
    put('cherry1.txt', 'c1\n'); g('add', '.'); g('commit', '-m', 'cherry commit 1')
    const c1 = g('rev-parse', 'HEAD')
    put('cherry2.txt', 'c2\n'); g('add', '.'); g('commit', '-m', 'cherry commit 2')
    const c2 = g('rev-parse', 'HEAD')
    g('checkout', 'main')
    put('main-ahead.txt', 'ahead\n'); g('add', '.'); g('commit', '-m', 'main moves before cherry-pick')
    const cherryBaseMain = g('rev-parse', 'HEAD')
    g('cherry-pick', c1, c2)
    put('cherry1.txt', 'c1-edited-on-main\n'); g('add', '.'); g('commit', '-m', 'main diverges on same file')

    // 2) 多提交 squash 合并到 main + main 后续修改同一文件（原本 merge-tree 会报 conflict）
    g('checkout', '-b', 'agentdeck/task-squash')
    put('sq.txt', 'sq-step1\n'); g('add', '.'); g('commit', '-m', 'squash step 1')
    put('sq.txt', 'sq-final\n'); put('sq2.txt', 'sq2\n'); g('add', '.'); g('commit', '-m', 'squash step 2')
    g('checkout', 'main')
    g('merge', '--squash', 'agentdeck/task-squash'); g('commit', '-m', 'squashed task-squash')
    put('sq.txt', 'sq-edited-on-main\n'); g('add', '.'); g('commit', '-m', 'main modifies squashed file')

    // 3) 真正未同步且有冲突的分支
    g('checkout', '-b', 'agentdeck/task-conflict')
    put('app.txt', 'task-conflict-change\n'); g('add', '.'); g('commit', '-m', 'real conflict')
    g('checkout', 'main')
    put('app.txt', 'main-conflict-change\n'); g('add', '.'); g('commit', '-m', 'main conflict')

    // 4) 非 pending 孤立 agentdeck/task-* 分支（未合入且无任务记录）
    g('checkout', '-b', 'agentdeck/task-orphan-unmerged')
    put('orphan-file.txt', 'orphan\n'); g('add', '.'); g('commit', '-m', 'orphan commit')
    g('checkout', 'main')

    // 5) 含 merge commit 的分支不应被 git cherry 误判为 equivalent
    g('checkout', '-b', 'agentdeck/task-has-merge', cherryBaseMain)
    g('merge', '--no-ff', '-m', 'merge into task', 'agentdeck/task-cherry')
    g('checkout', 'main')
    assert.notEqual((await inspectIntegrationHistory(repo, g('rev-parse', 'HEAD'), g('rev-parse', 'agentdeck/task-has-merge'))).preflight, 'equivalent')
    g('branch', '-D', 'agentdeck/task-has-merge')

    const cherryPreflight = await inspectIntegrationHistory(repo, g('rev-parse', 'HEAD'), g('rev-parse', 'agentdeck/task-cherry'))
    assert.equal(cherryPreflight.preflight, 'equivalent')
    assert.match(cherryPreflight.preflightReason || '', /等价补丁/)

    const squashPreflight = await inspectIntegrationHistory(repo, g('rev-parse', 'HEAD'), g('rev-parse', 'agentdeck/task-squash'))
    assert.equal(squashPreflight.preflight, 'equivalent')
    assert.match(squashPreflight.preflightReason || '', /累计变更.*等价提交/)

    const storeTasks = [
      { id: 'cherry', title: 'cherry synced', status: 'done', workdir: repo, createdAt: 100, integration: { branch: 'agentdeck/task-cherry', mode: 'fallback_conflict' } },
      { id: 'squash', title: 'squash synced', status: 'done', workdir: repo, createdAt: 200, integration: { branch: 'agentdeck/task-squash', mode: 'fallback_conflict' } },
      { id: 'conflict', title: 'real conflict', status: 'done', workdir: repo, createdAt: 300, integration: { branch: 'agentdeck/task-conflict', mode: 'fallback_conflict', pendingBranches: ['agentdeck/task-conflict'] } }
    ]
    const pushedIds = []
    const releasedDirs = []
    const store = {
      list: () => storeTasks,
      get: id => storeTasks.find(t => t.id === id),
      update: (id, patch) => {
        const t = storeTasks.find(item => item.id === id)
        if (!t) return undefined
        Object.assign(t, patch)
        return t
      },
      claimGitOperation: () => ({ token: 'tok', owner: { pid: process.pid, instance: 'smoke', token: 'tok' }, createdAt: Date.now() }),
      releaseGitOperation: () => {}
    }
    const runner = {
      mergeTaskToBase: (id, opts) => mergeTaskIntegrationToBase({ store, pushTask: id => pushedIds.push(id), note: () => {}, releaseWorktreeSessions: async d => { releasedDirs.push(d); return true } }, id, opts),
      pushTask: id => pushedIds.push(id),
      releaseWorktreeSessions: async d => { releasedDirs.push(d); return true }
    }
    const deps = { store, issueStore: { get: () => undefined }, runner, output: new GitOutput(temp) }
    const tierSvc = new GitWorkbenchService({
      userData: temp,
      recentDirs: () => [repo],
      openPath: async () => '',
      credentialCrypto,
      trashItem: async target => fs.unlinkSync(target),
      showItemInFolder: () => {},
      store,
      issueStore: deps.issueStore,
      runner,
      ai: { agents: [], presets: [], createTask: input => input, enqueueTask: async () => {} }
    })
    registerGitUiIpc({ gitWorkbench: tierSvc })
    try {
      // Historical-scale snapshot: removed worktrees and integrations must not
      // turn into hundreds of Git probes or change the current repository view.
      const baselineSummary = data(await tierSvc.integrations(repo, 'summary'))
      const historical = Array.from({ length: 374 }, (_, i) => ({
        id: `history-${i}`, status: 'done', title: `history ${i}`,
        workdir: i < 232 ? path.join(temp, `removed-history-${i}`) : repo,
        ...(i < 232 ? { worktree: { path: path.join(temp, `removed-history-${i}`), repoDir: path.join(temp, `removed-history-${i}`), cleanupStatus: 'removed' } } : {}),
        ...(i < 40 ? { integration: { branch: `agentdeck/task-history-${i}`, mode: 'integration_branch' } } : {})
      }))
      storeTasks.push(...historical)
      const started = performance.now()
      const historicalSummary = data(await tierSvc.integrations(repo, 'summary'))
      console.log(`historical summary: 374 tasks, 232 removed worktrees, 40 integrations: ${Math.round(performance.now() - started)}ms`)
      assert.deepEqual(historicalSummary, baselineSummary)
      storeTasks.splice(-historical.length)
      const listed1 = data(await tierSvc.integrations(repo))
      const guard1 = await guardDirectory(deps, repo)
      assert.equal(guard1.pendingIntegrationCount, 2, '未合入的无记录分支也计入待合入')
      const cherryItem = listed1.items.find(i => i.taskId === 'cherry')
      const squashItem = listed1.items.find(i => i.taskId === 'squash')
      const conflictItem = listed1.items.find(i => i.taskId === 'conflict')
      const orphanItem = listed1.items.find(i => i.branch === 'agentdeck/task-orphan-unmerged')
      assert.equal(cherryItem?.preflight, 'equivalent')
      assert.equal(cherryItem?.needsMerge, false)
      assert.equal(cherryItem?.archived, true)
      assert.equal(cherryItem?.archiveReason, 'equivalent')
      assert.equal(isArchivedIntegrationItem(cherryItem), true)
      assert.equal(squashItem?.preflight, 'equivalent')
      assert.equal(squashItem?.needsMerge, false)
      assert.equal(squashItem?.archived, true)
      assert.equal(squashItem?.archiveReason, 'equivalent')
      assert.equal(conflictItem?.preflight, 'conflict')
      assert.equal(conflictItem?.needsMerge, true)
      assert.equal(conflictItem?.archived, false)
      assert.equal(isArchivedIntegrationItem(conflictItem), false)
      assert.equal(orphanItem?.needsMerge, true)
      assert.equal(orphanItem?.archived, false)
      assert.equal(orphanItem?.delivery.verdict, 'pending')
      assert.notEqual(orphanItem?.preflight, 'conflict')
      // 非归档待合入排最前，已归档排在末尾
      assert.equal(listed1.items[0].taskId, 'conflict')
      assert.ok(listed1.items.slice(2).every(item => item.archived === true))

      // 多阶段接力任务：仅标记弃用（不清理分支），联动更新同分支所有阶段，计数仅剩无记录分支
      storeTasks.push(
        { id: 'conflict-s1', title: 'stage 1', status: 'done', workdir: repo, phaseIndex: 0, createdAt: 310, integration: { branch: 'agentdeck/task-conflict', mode: 'integration_branch' } },
        { id: 'conflict-s2', title: 'stage 2', status: 'done', workdir: repo, phaseIndex: 1, continuesFrom: 'conflict-s1', createdAt: 320, integration: { branch: 'agentdeck/task-conflict', mode: 'fallback_conflict', pendingBranches: ['agentdeck/task-conflict'] } }
      )
      const dismissedOnly = data(await handlers.get('git-ui:dismiss-integration')({}, {
        dir: repo,
        taskId: 'conflict-s2',
        branch: 'agentdeck/task-conflict',
        cleanup: false,
        note: '已人工cherry-pick同步',
        expectedHeadSha: g('rev-parse', 'HEAD'),
        expectedBranch: 'main'
      }))
      assert.deepEqual(dismissedOnly.updatedTaskIds.sort(), ['conflict', 'conflict-s1', 'conflict-s2'].sort())
      assert.equal(store.get('conflict-s1').integration.mode, 'dismissed')
      assert.equal(store.get('conflict-s2').integration.mode, 'dismissed')
      assert.equal(store.get('conflict').integration.mode, 'dismissed')
      assert.equal(store.get('conflict-s2').integration.pendingBranches, undefined)
      assert.ok(typeof store.get('conflict-s2').integration.dismissedAt === 'number')
      assert.equal(store.get('conflict-s2').integration.note, '已人工cherry-pick同步')
      assert.ok(pushedIds.includes('conflict-s2'))
      assert.equal(await guardDirectory(deps, repo).then(r => r.pendingIntegrationCount), 1)
      const listed2 = data(await tierSvc.integrations(repo))
      const dismissedConflictItem = listed2.items.find(i => i.branch === 'agentdeck/task-conflict')
      assert.equal(dismissedConflictItem?.mode, 'dismissed')
      assert.equal(dismissedConflictItem?.needsMerge, false)
      assert.equal(dismissedConflictItem?.archived, true)
      assert.equal(dismissedConflictItem?.archiveReason, 'dismissed')
      assert.notEqual(dismissedConflictItem?.preflight, 'conflict')
      // 已弃用任务再调用合入应被拒绝
      const rejectedMerge = await mergeTaskIntegrationToBase({ store, pushTask: () => {}, note: () => {} }, 'conflict-s2')
      assert.equal(rejectedMerge.ok, false)
      assert.match(rejectedMerge.error, /已标记为弃用/)
      // 审计日志已记录
      assert.ok(data(await tierSvc.outputList(repo)).some(entry => entry.cmd.includes('dismiss-integration')))

      // 同分支旧任务未更新时（旧任务仍挂 pending），首选任务已 dismissed 绝不复活待合入计数
      storeTasks.push(
        { id: 'revive-old', title: 'old', status: 'done', workdir: repo, phaseIndex: 0, createdAt: 100, integration: { branch: 'agentdeck/task-revive', mode: 'integration_branch' } },
        { id: 'revive-new', title: 'new', status: 'done', workdir: repo, phaseIndex: 1, continuesFrom: 'revive-old', createdAt: 200, integration: { branch: 'agentdeck/task-revive', mode: 'dismissed', dismissedAt: Date.now() } }
      )
      g('branch', 'agentdeck/task-revive', 'agentdeck/task-orphan-unmerged')
      assert.equal((await guardDirectory(deps, repo)).pendingIntegrationCount, 1)

      // 弃用并清理：移除非活跃托管 worktree + 删除 agentdeck/task-* 分支；拒绝删普通分支；拒绝弃用运行中任务
      g('checkout', '-b', 'agentdeck/task-cleanwt')
      put('wt-file.txt', 'wt work\n'); g('add', '.'); g('commit', '-m', 'wt commit')
      g('checkout', 'main')
      const cleanWt = await createWorktreeAtBranch(repo, 'task-cleanwt-wt', 'agentdeck/task-cleanwt', 'cleanwt')
      assert.ok(cleanWt)
      fs.writeFileSync(path.join(cleanWt.path, 'dirty-leftover.txt'), 'wip\n')
      storeTasks.push({
        id: 'cleanwt', title: 'cleanup target', status: 'done', workdir: cleanWt.path, worktree: cleanWt.metadata,
        integration: { branch: 'agentdeck/task-cleanwt', mode: 'fallback_dirty' }
      })
      storeTasks.push(...historical)
      const cleanupStarted = performance.now()
      const cleaned = data(await tierSvc.dismissIntegration({
        dir: repo, taskId: 'cleanwt', branch: 'agentdeck/task-cleanwt', worktreePath: cleanWt.path, cleanup: true
      }))
      console.log(`historical cleanup: ${Math.round(performance.now() - cleanupStarted)}ms`)
      storeTasks.splice(-historical.length)
      assert.equal(cleaned.removedWorktree, true)
      assert.equal(cleaned.deletedBranch, true)
      assert.equal(fs.existsSync(cleanWt.path), false)
      assert.equal(g('branch', '--list', 'agentdeck/task-cleanwt'), '')
      assert.equal(store.get('cleanwt').worktree.cleanupStatus, 'removed')
      assert.ok(releasedDirs.includes(cleanWt.path))

      // 拒绝删除普通分支（cleanup: true 且非 agentdeck/task-*）
      g('branch', 'feature/keep-me')
      code(await tierSvc.dismissIntegration({ dir: repo, taskId: 'cherry', branch: 'feature/keep-me', cleanup: true }), 'bad-request')
      assert.equal(g('branch', '--list', 'feature/keep-me').trim(), 'feature/keep-me')

      // 孤立无主且干净的 worktree 项与非活跃已弃用 worktree 项归档分层
      g('checkout', '-b', 'orphan-wt-branch')
      put('orphan-wt.txt', 'orphan wt\n'); g('add', '.'); g('commit', '-m', 'orphan wt')
      g('checkout', 'main')
      const orphanWt = await createWorktreeAtBranch(repo, 'orphan-wt-dir', 'orphan-wt-branch', 'missing-owner')
      assert.ok(orphanWt)
      const originalReadDir = fs.promises.readdir
      let worktreeScans = 0
      fs.promises.readdir = function (dir, ...args) {
        if (path.resolve(String(dir)) === path.resolve(orphanWt.path)) worktreeScans++
        return originalReadDir.call(this, dir, ...args)
      }
      try {
        data(await tierSvc.integrations(repo, 'summary'))
        assert.equal(worktreeScans, 0, '仓库摘要不递归统计工作树容量')
      } finally {
        fs.promises.readdir = originalReadDir
      }
      const listedOrphanWt = data(await tierSvc.integrations(repo)).items.find(i => i.kind === 'worktree' && i.worktreePath === orphanWt.path)
      assert.equal(listedOrphanWt?.archived, false)
      assert.equal(listedOrphanWt?.delivery.verdict, 'pending')
      assert.equal(listedOrphanWt?.needsMerge, true)
      // 绑定非活跃已弃用任务 -> archiveReason: 'dismissed'
      storeTasks.push({ id: 'missing-owner', title: 'dismissed wt', status: 'done', workdir: orphanWt.path, worktree: orphanWt.metadata, integration: { mode: 'dismissed', dismissedAt: Date.now() } })
      const listedDismissedWt = data(await tierSvc.integrations(repo)).items.find(i => i.kind === 'worktree' && i.worktreePath === orphanWt.path)
      assert.equal(listedDismissedWt?.archived, true)
      assert.equal(listedDismissedWt?.archiveReason, 'dismissed')
      // 清理托管目录但不删普通分支 orphan-wt-branch
      const cleanedOrphanWt = data(await tierSvc.dismissIntegration({ dir: repo, worktreePath: orphanWt.path, cleanup: true }))
      assert.equal(cleanedOrphanWt.removedWorktree, true)
      assert.equal(cleanedOrphanWt.deletedBranch, false)
      assert.equal(g('branch', '--list', 'orphan-wt-branch').trim(), 'orphan-wt-branch')

      // 乐观锁校验（stale-ref）
      code(await tierSvc.dismissIntegration({ dir: repo, taskId: 'cherry', expectedHeadSha: '0'.repeat(40) }), 'stale-ref')
      code(await tierSvc.dismissIntegration({ dir: repo, taskId: 'cherry', expectedBranch: 'other-branch' }), 'stale-ref')

      // 多分支 pendingBranches 部分弃用：仅移除指定分支并保留其余待合入分支，全部移除后才转 dismissed
      storeTasks.push({
        id: 'multi-pending', title: 'multi pending', status: 'done', workdir: repo,
        integration: { branch: 'agentdeck/task-m1', mode: 'fallback_conflict', pendingBranches: ['agentdeck/task-m1', 'agentdeck/task-m2'] }
      })
      data(await tierSvc.dismissIntegration({ dir: repo, taskId: 'multi-pending', branch: 'agentdeck/task-m1' }))
      assert.equal(store.get('multi-pending').integration.mode, 'fallback_conflict')
      assert.deepEqual(store.get('multi-pending').integration.pendingBranches, ['agentdeck/task-m2'])
      assert.equal(store.get('multi-pending').integration.branch, 'agentdeck/task-m2')
      data(await tierSvc.dismissIntegration({ dir: repo, taskId: 'multi-pending', branch: 'agentdeck/task-m2' }))
      assert.equal(store.get('multi-pending').integration.mode, 'dismissed')

      // Blocker 回归：源任务 pendingBranches=[B, A] 且托管目录 P 检出 A（接力后继共享 P）；
      // 仅对 B 请求 cleanup:true 时，绝不可误标后继 dismissed 或强删检出 A 的托管目录 P！
      g('checkout', '-b', 'agentdeck/task-branch-a')
      put('branch-a.txt', 'branch a\n'); g('add', '.'); g('commit', '-m', 'branch a')
      g('checkout', 'main')
      g('checkout', '-b', 'agentdeck/task-branch-b')
      put('branch-b.txt', 'branch b\n'); g('add', '.'); g('commit', '-m', 'branch b')
      g('checkout', 'main')
      const wtA = await createWorktreeAtBranch(repo, 'task-branch-a-integrated', 'agentdeck/task-branch-a', 'src-ab')
      assert.ok(wtA)
      fs.writeFileSync(path.join(wtA.path, 'uncommitted-a.txt'), 'must survive\n')
      storeTasks.push(
        {
          id: 'src-ab', title: 'src AB', status: 'done', workdir: wtA.path, worktree: wtA.metadata,
          createdAt: Date.now() - 10_000,
          integration: { branch: 'agentdeck/task-branch-b', mode: 'fallback_dirty', pendingBranches: ['agentdeck/task-branch-b', 'agentdeck/task-branch-a'] }
        },
        {
          id: 'succ-a', title: 'successor on A', status: 'done', continuesFrom: 'src-ab', workdir: wtA.path, worktree: { ...wtA.metadata },
          createdAt: Date.now() - 5_000
        }
      )
      const dismissB = data(await tierSvc.dismissIntegration({ dir: repo, taskId: 'src-ab', branch: 'agentdeck/task-branch-b', cleanup: true }))
      assert.equal(dismissB.deletedBranch, true, 'target branch B deleted')
      assert.equal(dismissB.removedWorktree, false, 'worktree P checked out on A must NOT be deleted when dismissing B')
      assert.equal(fs.existsSync(wtA.path), true, 'directory P survives')
      assert.equal(fs.readFileSync(path.join(wtA.path, 'uncommitted-a.txt'), 'utf8'), 'must survive\n', 'uncommitted changes on A survive')
      assert.deepEqual(store.get('src-ab').integration.pendingBranches, ['agentdeck/task-branch-a'])
      assert.equal(store.get('succ-a').integration, undefined, 'successor holding P(A) must NOT be marked dismissed when dismissing B')

      // Medium 回归：共享 P(A) 的后继记录了无关降级分支 C 时，工作台仍必须把 A 判作待合入（归属源任务 src-ab）
      g('checkout', '-b', 'agentdeck/task-branch-c')
      put('branch-c.txt', 'branch c\n'); g('add', '.'); g('commit', '-m', 'branch c')
      g('checkout', 'main')
      store.update('succ-a', {
        integration: { branch: 'agentdeck/task-branch-c', mode: 'fallback_dirty', pendingBranches: ['agentdeck/task-branch-c'] }
      })
      const itemsAfterC = data(await tierSvc.integrations(repo)).items
      const itemA = itemsAfterC.find((i) => i.branch === 'agentdeck/task-branch-a')
      assert.ok(itemA && itemA.needsMerge === true && itemA.taskId === 'src-ab', `branch A must stay pending under src-ab despite successor fallback C (got ${JSON.stringify(itemA)})`)

      // Medium 回归 2：弃用后继上的无关分支 C 后，工作台绝不可仅凭后继共享 worktree(A) 把源任务的 A 判作 dismissed/archived
      data(await tierSvc.dismissIntegration({ dir: repo, taskId: 'succ-a', branch: 'agentdeck/task-branch-c', cleanup: false }))
      const itemsAfterDismissC = data(await tierSvc.integrations(repo)).items
      const itemAAfterDismissC = itemsAfterDismissC.find((i) => i.branch === 'agentdeck/task-branch-a')
      assert.ok(
        itemAAfterDismissC && itemAAfterDismissC.needsMerge === true && !itemAAfterDismissC.archived && itemAAfterDismissC.taskId === 'src-ab',
        `dismissing unrelated branch C on successor must NOT archive or dismiss A (got ${JSON.stringify(itemAAfterDismissC)})`
      )

      // Medium 回归 3：后继在共享树 P(A) 上记录 { branch:'main', mode:'merged_to_base', pendingBranches:[C2] } 时，
      // 弃用 C2 必须落 branch:C2（而非保留 branch:'main'），否则工作台会把源任务的 A 误判 dismissed/archived
      g('checkout', '-b', 'agentdeck/task-branch-c2')
      put('branch-c2.txt', 'branch c2\n'); g('add', '.'); g('commit', '-m', 'branch c2')
      g('checkout', 'main')
      store.update('succ-a', {
        integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', pendingBranches: ['agentdeck/task-branch-c2'] }
      })
      data(await tierSvc.dismissIntegration({ dir: repo, taskId: 'succ-a', branch: 'agentdeck/task-branch-c2', cleanup: false }))
      assert.equal(store.get('succ-a').integration.branch, 'agentdeck/task-branch-c2', 'dismissing last pending C2 from merged_to_base/main records branch=C2')
      assert.equal(store.get('succ-a').integration.mode, 'dismissed')
      const itemsAfterDismissC2 = data(await tierSvc.integrations(repo)).items
      const itemAAfterDismissC2 = itemsAfterDismissC2.find((i) => i.branch === 'agentdeck/task-branch-a')
      assert.ok(
        itemAAfterDismissC2 && itemAAfterDismissC2.needsMerge === true && !itemAAfterDismissC2.archived && itemAAfterDismissC2.taskId === 'src-ab',
        `dismissing C2 from merged_to_base/main+pendingBranches on shared-tree successor must NOT archive A (got ${JSON.stringify(itemAAfterDismissC2)})`
      )

      // Blocker 并发回归 1：会话释放期间持有者任务进入 running → 锁内复验与 remove 前守卫必须阻止 force:true 删工作树
      const raceDeps = {
        ...deps,
        runner: {
          ...deps.runner,
          releaseWorktreeSessions: async () => {
            store.update('succ-a', { status: 'running' })
            return true
          }
        }
      }
      const dismissARace = data(await dismissIntegration(raceDeps, repo, { dir: repo, taskId: 'src-ab', branch: 'agentdeck/task-branch-a', cleanup: true }))
      assert.equal(dismissARace.removedWorktree, false, 'dismissIntegration must NOT force-delete worktree when holder enters running during releaseWorktreeSessions')
      assert.equal(fs.existsSync(wtA.path), true, 'worktree P survives mid-cleanup running holder race')
      assert.equal(fs.readFileSync(path.join(wtA.path, 'uncommitted-a.txt'), 'utf8'), 'must survive\n', 'uncommitted file survives mid-cleanup running holder race')
      store.update('succ-a', { status: 'done' })
      const gitOpRaceDeps = {
        ...deps,
        runner: { ...deps.runner, releaseWorktreeSessions: async () => {
          store.update('succ-a', { gitOperation: { token: 'another-operation' } })
          return true
        } }
      }
      const gitOpRace = data(await dismissIntegration(gitOpRaceDeps, repo, { dir: repo, taskId: 'src-ab', branch: 'agentdeck/task-branch-a', cleanup: true }))
      assert.equal(gitOpRace.removedWorktree, false, 'a finished holder acquiring a Git operation during cleanup must block removal')
      assert.equal(fs.existsSync(wtA.path), true)
      store.update('succ-a', { gitOperation: undefined })

      // Blocker 并发回归 2（真实 TaskStore 互斥）：清理开始且已取样持有者之后，新增持有者在删除窗口内尝试 claimRun 或继承绑定该目录，
      // 均必须被共享目录删除锁原子拒绝，彻底闭合新增持有者与 worktree remove 的竞态窗口
      const { TaskStore, createExecutionOwner, resolveInheritedIntegrationState } = createRequire(import.meta.url)(outfile)
      const lockStoreDir = fs.mkdtempSync(path.join(temp, 'dismiss-lock-store-'))
      const realStore = new TaskStore(lockStoreDir)
      g('checkout', '-b', 'agentdeck/task-lock-del')
      put('lock-del.txt', 'lock del\n'); g('add', '.'); g('commit', '-m', 'lock del')
      g('checkout', 'main')
      const wtLock = await createWorktreeAtBranch(repo, 'task-lock-del-integrated', 'agentdeck/task-lock-del', 'lock-seed')
      assert.ok(wtLock)
      const lockTask = realStore.create({ title: 'lock-src', prompt: 'p', workdir: wtLock.path, backend: 'zcode', worktree: wtLock.metadata })
      const lockMeta = { ...wtLock.metadata, ownerTaskId: lockTask.id }
      fs.writeFileSync(path.join(repo, '.agentdeck-worktrees', '.metadata', 'task-lock-del-integrated.json'), JSON.stringify(lockMeta))
      realStore.update(lockTask.id, {
        status: 'done',
        workdir: wtLock.path,
        worktree: lockMeta,
        integration: { branch: 'agentdeck/task-lock-del', targetBranch: 'main', mode: 'integration_branch' }
      })
      let lateClaimResult = 'not-called'
      let lateInheritResult = null
      let existingClaimResult = 'not-called'
      const lockDeps = {
        store: realStore,
        issueStore: { get: () => undefined },
        runner: {
          mergeTaskToBase: async () => ({ ok: false, error: 'unused' }),
          releaseWorktreeSessions: async () => {
            const owner = createExecutionOwner()
            // 1. 已有持有者尝试 claimRun → 拒绝
            existingClaimResult = realStore.claimRun(lockTask.id, { status: 'done' }, 'run_existing', owner)
            // 2. 在初始取样之后新加入的持有者尝试绑定并 claimRun → 同样被共享删除锁拒绝！
            lateInheritResult = resolveInheritedIntegrationState(
              { workdir: wtLock.path, worktree: lockMeta, integration: { branch: 'agentdeck/task-lock-del', mode: 'integration_branch' } },
              wtLock.path,
              '沿用'
            )
            const brandNewHolder = realStore.create({ title: 'late-holder', prompt: 'p', workdir: wtLock.path, backend: 'zcode', worktree: lockMeta })
            lateClaimResult = realStore.claimRun(brandNewHolder.id, { status: 'queued' }, 'run_late_new', owner)
            return true
          }
        },
        output: deps.output
      }
      const lockDismiss = data(await dismissIntegration(lockDeps, repo, { dir: repo, taskId: lockTask.id, branch: 'agentdeck/task-lock-del', cleanup: true }))
      assert.equal(existingClaimResult, undefined, 'existing holder claimRun must be rejected during dismiss cleanup')
      assert.equal(lateClaimResult, undefined, 'newly added holder claimRun must ALSO be rejected during dismiss cleanup via shared delete lock')
      assert.equal(lateInheritResult?.worktree, undefined, 'resolveInheritedIntegrationState must NOT bind worktree while delete lock is held')
      assert.equal(lateInheritResult?.workdir, repo, 'resolveInheritedIntegrationState falls back to repoDir while delete lock is held')
      // 且由于 brandNewHolder 处于 queued 活跃持有状态，会话释放后的同步复验同样保住了目录未强删
      assert.equal(lockDismiss.removedWorktree, false, 'newly added queued holder also blocks force-delete after session release')
      assert.equal(fs.existsSync(wtLock.path), true, 'worktree survives when late queued holder exists')
      for (const t of realStore.list()) {
        if (t.status === 'queued') realStore.update(t.id, { status: 'done', workdir: repo, worktree: undefined })
      }
      const lockDismissAfterDone = data(await dismissIntegration(
        { ...lockDeps, runner: { mergeTaskToBase: async () => ({ ok: false, error: 'unused' }) } },
        repo,
        { dir: repo, taskId: lockTask.id, branch: 'agentdeck/task-lock-del', cleanup: true }
      ))
      assert.equal(lockDismissAfterDone.removedWorktree, true, 'cleanup completes cleanly once no active holder remains')
      await realStore.flush()

      // Low 回归：带显式 pendingBranches 的 merged_to_base/main 记录在工作台仍必须保持待处理可见（与手动应用入口口径一致）
      g('checkout', '-b', 'agentdeck/task-pending-m2b')
      put('pending-m2b.txt', 'pending m2b\n'); g('add', '.'); g('commit', '-m', 'pending m2b')
      g('checkout', 'main')
      storeTasks.push({
        id: 'm2b-with-pending',
        title: 'm2b with pending',
        status: 'done',
        workdir: repo,
        integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', pendingBranches: ['agentdeck/task-pending-m2b'] }
      })
      const itemsWithM2bPending = data(await tierSvc.integrations(repo)).items
      const m2bPendingItem = itemsWithM2bPending.find((i) => i.branch === 'agentdeck/task-pending-m2b')
      assert.ok(m2bPendingItem && m2bPendingItem.needsMerge === true, `merged_to_base/main with explicit pendingBranches must remain pending in workbench (got ${JSON.stringify(m2bPendingItem)})`)
      storeTasks.pop()

      assert.equal(store.get('multi-pending').integration.pendingBranches, undefined)

      // 拒绝弃用运行中 / 执行 Git 操作中的任务（locked-by-task）
      storeTasks.push({ id: 'running-task', title: 'running', status: 'running', workdir: repo, integration: { branch: 'agentdeck/task-running-task', mode: 'integration_branch' } })
      code(await tierSvc.dismissIntegration({ dir: repo, taskId: 'running-task' }), 'locked-by-task')
      code(await dismissIntegration(deps, repo, { dir: repo, taskId: 'running-task' }), 'locked-by-task')
      storeTasks.pop()
      storeTasks.push({ id: 'gitop-task', title: 'gitop', status: 'done', workdir: repo, gitOperation: { token: 'op' }, integration: { branch: 'agentdeck/task-gitop-task', mode: 'integration_branch' } })
      code(await dismissIntegration(deps, repo, { dir: repo, taskId: 'gitop-task' }), 'locked-by-task')
      storeTasks.pop()
    } finally {
      tierSvc.dispose()
      // 恢复之前由 registerGitUiIpc 注册的默认 service handler（虽然本脚本已到末尾）
      registerGitUiIpc({ gitWorkbench: service })
    }
  }

  console.log('Git UI core smoke passed')
} finally {
  service?.dispose()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

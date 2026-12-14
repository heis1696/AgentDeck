import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-git-ai-'))
const repo = path.join(temp, 'repo')
const bundle = path.join(temp, 'git-ai.cjs')
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(temp, 'no-global-config'), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
delete env.GIT_DIR
delete env.GIT_WORK_TREE
const commands = []
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', env, maxBuffer: 8 * 1024 * 1024 })
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(promise) {
  let timer
  try {
    await Promise.race([promise, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('stub did not start')), 5000) })])
  } finally {
    clearTimeout(timer)
  }
}

function gitPort(dir, args, opts = {}) {
  assert.equal(args[0], '--no-optional-locks')
  assert.ok(['diff', 'log', 'status', 'show', 'rev-parse', 'symbolic-ref'].includes(args[5]), `unexpected Git write: ${args.join(' ')}`)
  commands.push(args)
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const maxBytes = opts.maxBytes ?? 1024 * 1024
    const stdout = []
    const stderr = []
    let used = 0
    let truncated = false
    let cancelled = false
    const collect = (target) => (chunk) => {
      const remaining = Math.max(0, maxBytes - used)
      if (chunk.length > remaining) truncated = true
      if (remaining) target.push(chunk.subarray(0, remaining))
      used += Math.min(chunk.length, remaining)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    const abort = () => { cancelled = true; child.kill() }
    if (opts.signal?.aborted) abort()
    else opts.signal?.addEventListener('abort', abort, { once: true })
    child.on('error', reject)
    child.on('close', (code) => {
      opts.signal?.removeEventListener('abort', abort)
      resolve({ ok: code === 0 && !cancelled, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), truncated, cancelled })
    })
  })
}

const originalFetch = globalThis.fetch
const fetchSymbol = Symbol.for('agentdeck.systemFetchBackend')
const originalBackend = globalThis[fetchSymbol]
let httpRequests = []
let fetchHandler = async (url, init) => {
  httpRequests.push({ url: String(url), body: JSON.parse(init.body), headers: init.headers })
  return new Response(JSON.stringify({ choices: [{ message: { content: '```text\nfeat: 草拟提交\n```' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
}
globalThis.fetch = async () => { throw new Error('unexpected real network request') }
globalThis[fetchSymbol] = (url, init) => fetchHandler(url, init)

try {
  fs.mkdirSync(repo)
  await build({ entryPoints: [path.join(root, 'src/main/git-ui/ai.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent' })
  const { generateCommitMessage, dispatchGitAgent } = await import(pathToFileURL(bundle).href)
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Smoke')
  git('config', 'user.email', 'smoke@example.com')
  fs.mkdirSync(path.join(repo, 'src'))
  fs.mkdirSync(path.join(repo, 'dist'))
  fs.writeFileSync(path.join(repo, 'src', 'example.ts'), 'base source\n')
  fs.writeFileSync(path.join(repo, 'other.ts'), 'other base\n')
  fs.writeFileSync(path.join(repo, 'package-lock.json'), 'old lock\n')
  fs.writeFileSync(path.join(repo, 'dist', 'output.js'), 'old generated\n')
  git('add', '.')
  git('commit', '-qm', 'initial commit')
  for (let index = 1; index <= 6; index++) {
    fs.writeFileSync(path.join(repo, 'history.txt'), `history ${index}\n`)
    git('add', 'history.txt')
    git('commit', '-qm', `recent-${index}`)
  }
  const head = git('rev-parse', 'HEAD').trim()
  fs.writeFileSync(path.join(repo, 'src', 'example.ts'), `staged source starts\n${'大'.repeat(9000)}\n`)
  fs.writeFileSync(path.join(repo, 'package-lock.json'), `NEVER_INCLUDE_LOCK\n${'x'.repeat(25000)}\n`)
  fs.writeFileSync(path.join(repo, 'dist', 'output.js'), 'NEVER_INCLUDE_GENERATED\n')
  git('add', 'src/example.ts', 'package-lock.json', 'dist/output.js')
  fs.writeFileSync(path.join(repo, 'other.ts'), 'unstaged only marker\n')

  const agents = [
    { id: 'ag_git', name: 'Git 助手', backend: 'zcode', presetId: 'preset', model: 'test-model' },
    { id: 'engineer', name: '工程师', backend: 'test-cli' },
    { id: 'api-agent', name: '其他助手', backend: 'test-cli', presetId: 'preset' },
    { id: 'ag_triage', name: '分诊师', backend: 'zcode' }
  ]
  const presets = [{ id: 'preset', name: 'stub', baseURL: 'https://stub.invalid/v1', apiKey: 'secret-key', protocol: 'openai', createdAt: 0 }]
  const tasks = []
  const queued = []
  const deps = {
    git: gitPort,
    agents,
    presets,
    createTask(input) {
      const task = { ...input, id: `task-${tasks.length + 1}`, issueId: `issue-${tasks.length + 1}` }
      tasks.push(task)
      return task
    },
    enqueueTask(task) { queued.push(task) }
  }

  const staged = await generateCommitMessage(deps, { dir: repo, hint: '请保持简洁' })
  assert.equal(staged.ok, true, JSON.stringify(staged))
  assert.equal(staged.data.via, 'preset-http')
  assert.equal(staged.data.message, 'feat: 草拟提交')
  assert.equal(staged.data.agentName, 'Git 助手')
  assert.equal(staged.data.usedFallbackUnstaged, false)
  assert.equal(httpRequests.length, 1)
  assert.equal(httpRequests[0].body.model, 'test-model')
  assert.equal(httpRequests[0].headers.authorization, 'Bearer secret-key')
  const system = httpRequests[0].body.messages[0].content
  const user = httpRequests[0].body.messages[1].content
  assert.match(system, /不运行工具/)
  assert.match(user, /staged source starts/)
  assert.doesNotMatch(user, /unstaged only marker|NEVER_INCLUDE_LOCK|NEVER_INCLUDE_GENERATED/)
  assert.match(user, /package-lock\.json/)
  assert.match(user, /recent-6/)
  assert.match(user, /recent-2/)
  assert.doesNotMatch(user, /recent-1/)
  const statBlock = user.split('【文件统计】\n')[1].split('\n\n【变更 Diff')[0]
  const diffBlock = user.split(/【变更 Diff[^】]*】\n/)[1].split('\n\n【最近提交】')[0]
  assert.ok(Buffer.byteLength(statBlock + diffBlock) <= 16 * 1024)
  assert.match(user, /已裁剪/)
  assert.doesNotMatch(diffBlock, /\ufffd/)

  const explicit = await generateCommitMessage(deps, { dir: repo, agentId: 'api-agent' })
  assert.equal(explicit.ok, true)
  assert.equal(explicit.data.agentName, '其他助手')
  assert.equal(httpRequests[1].body.model, undefined)
  assert.equal((await generateCommitMessage(deps, { dir: repo, agentId: 'missing' })).code, 'not-found')
  const missingPreset = await generateCommitMessage({ ...deps, presets: [] }, { dir: repo })
  assert.equal(missingPreset.code, 'not-found')
  assert.equal(httpRequests.length, 2)

  git('reset', '-q', '--', 'src/example.ts', 'dist/output.js')
  const lockOnly = await generateCommitMessage(deps, { dir: repo })
  assert.equal(lockOnly.ok, true, JSON.stringify(lockOnly))
  assert.equal(lockOnly.data.usedFallbackUnstaged, false)
  assert.match(httpRequests.at(-1).body.messages[1].content, /package-lock\.json/)
  assert.doesNotMatch(httpRequests.at(-1).body.messages[1].content, /NEVER_INCLUDE_LOCK|staged source starts|unstaged only marker/)

  git('reset', '-q')
  const fallback = await generateCommitMessage(deps, { dir: repo })
  assert.equal(fallback.ok, true, JSON.stringify(fallback))
  assert.equal(fallback.data.usedFallbackUnstaged, true)
  assert.match(httpRequests.at(-1).body.messages[1].content, /暂存区为空/)

  let stopped = 0
  let closed = 0
  let receivedOptions
  const session = { sessionId: 'stub', stop: async () => { stopped++ }, close: async () => { closed++ } }
  const safeBackend = {
    start: async (options) => {
      receivedOptions = options
      options.events.onLaunch({ stop: () => { stopped++ } })
      assert.deepEqual(await options.events.onPermission({}), { decision: 'deny' })
      options.events.onTurnEnd({ ok: true, response: 'fix: cli result' })
      return session
    }
  }
  const cliDeps = { ...deps, readOnlyBackends: new Map([['test-cli', { backend: safeBackend, guaranteesReadOnly: true }]]) }
  const cli = await generateCommitMessage(cliDeps, { dir: repo, agentId: 'engineer' })
  assert.equal(cli.ok, true, JSON.stringify(cli))
  assert.equal(cli.data.via, 'backend-cli')
  assert.equal(cli.data.message, 'fix: cli result')
  assert.equal(receivedOptions.mode, 'plan')
  assert.equal(receivedOptions.thinking, 'off')
  assert.notEqual(receivedOptions.workdir, repo)
  assert.equal(closed, 1)
  const unsafe = await generateCommitMessage(deps, { dir: repo, agentId: 'engineer' })
  assert.equal(unsafe.code, 'unsupported')

  let lateStopped = 0
  let lateClosed = 0
  const late = { start: async (options) => {
    await delay(60)
    options.events.onLaunch({ stop: () => { lateStopped++ } })
    return { sessionId: 'late', stop: async () => { lateStopped++ }, close: async () => { lateClosed++ } }
  } }
  const timeoutResult = await generateCommitMessage({ ...deps, cliTimeoutMs: 10, readOnlyBackends: new Map([['test-cli', { backend: late, guaranteesReadOnly: true }]]) }, { dir: repo, agentId: 'engineer' })
  assert.equal(timeoutResult.code, 'timeout')
  await delay(80)
  assert.ok(lateStopped >= 1)
  assert.equal(lateClosed, 1)

  const controller = new AbortController()
  let signalLaunch
  const launched = new Promise((resolve) => { signalLaunch = resolve })
  const hanging = { start: async (options) => {
    options.events.onLaunch({ stop: () => { stopped++ } })
    signalLaunch()
    return new Promise(() => {})
  } }
  const cancelling = generateCommitMessage({ ...deps, readOnlyBackends: new Map([['test-cli', { backend: hanging, guaranteesReadOnly: true }]]) }, { dir: repo, agentId: 'engineer' }, controller.signal)
  await waitFor(launched)
  controller.abort()
  const cancelled = await cancelling
  assert.equal(cancelled.code, 'cancelled')
  assert.equal(cancelled.cancelled, true)
  assert.ok(stopped >= 1)

  let signalHttpStart
  const httpStarted = new Promise((resolve) => { signalHttpStart = resolve })
  fetchHandler = (_url, init) => new Promise((_resolve, reject) => {
    signalHttpStart()
    const abort = () => reject(new Error('aborted'))
    if (init.signal.aborted) abort()
    else init.signal.addEventListener('abort', abort, { once: true })
  })
  const httpController = new AbortController()
  const httpCancel = generateCommitMessage(deps, { dir: repo }, httpController.signal)
  await waitFor(httpStarted)
  httpController.abort()
  assert.equal((await httpCancel).code, 'cancelled')

  const beforeDispatch = git('status', '--porcelain=v1', '-z')
  const review = await dispatchGitAgent(deps, { dir: repo, action: 'review-changes', files: ['other.ts'], note: '关注风险' })
  assert.equal(review.ok, true, JSON.stringify(review))
  assert.equal(review.data.issueId, 'issue-1')
  assert.equal(tasks[0].agentId, 'engineer')
  assert.equal(tasks[0].workdir, repo)
  assert.match(tasks[0].prompt, /只读审查/)
  assert.match(tasks[0].prompt, /unstaged only marker/)
  assert.doesNotMatch(tasks[0].prompt, /staged source starts/)
  assert.equal(tasks[0].parentTaskId, undefined)
  assert.equal(tasks[0].worktree, undefined)

  const split = await dispatchGitAgent(deps, { dir: repo, action: 'split-commits' })
  assert.equal(split.ok, true, JSON.stringify(split))
  assert.match(tasks[1].prompt, /严禁修改业务代码逻辑/)
  assert.match(tasks[1].prompt, /每次提交后核验 git status/)
  const explain = await dispatchGitAgent(deps, { dir: repo, action: 'explain-commit', commitSha: head })
  assert.equal(explain.ok, true, JSON.stringify(explain))
  assert.match(tasks[2].prompt, /parents [a-f0-9]{40,64}/)
  assert.match(tasks[2].prompt, /recent-6/)
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'review-changes', agentId: 'ag_git' })).ok, false)
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'review-changes', files: ['../outside'] })).code, 'bad-request')
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'explain-commit', commitSha: '--all' })).code, 'bad-request')
  assert.equal(git('status', '--porcelain=v1', '-z'), beforeDispatch)
  assert.equal(git('rev-parse', 'HEAD').trim(), head)

  git('reset', '--hard', '-q', 'HEAD')
  git('checkout', '-qb', 'feature')
  fs.writeFileSync(path.join(repo, 'other.ts'), 'feature side\n')
  git('commit', '-qam', 'feature change')
  git('checkout', '-q', 'main')
  fs.writeFileSync(path.join(repo, 'other.ts'), 'main side\n')
  git('commit', '-qam', 'main change')
  try { git('merge', '--no-edit', 'feature') } catch {}
  const beforeConflict = git('status', '--porcelain=v1', '-z')
  const resolve = await dispatchGitAgent(deps, { dir: repo, action: 'resolve-conflict', sourceBranch: 'feature', targetBranch: 'main', files: [], relatedTaskId: 'original-task' })
  assert.equal(resolve.ok, true, JSON.stringify(resolve))
  assert.equal(tasks[3].workdir, repo)
  assert.equal(tasks[3].parentTaskId, undefined)
  assert.equal(tasks[3].worktree, undefined)
  assert.match(tasks[3].prompt, /【冲突类型】\nmerge/)
  assert.match(tasks[3].prompt, /> \x22other\.ts\x22/)
  assert.match(tasks[3].prompt, /> feature/)
  assert.match(tasks[3].prompt, /不得残留冲突标记/)
  assert.match(tasks[3].prompt, /不得转交到看不到冲突现场的隔离 worktree/)
  assert.match(tasks[3].prompt, /只允许 git add 已解决的冲突文件/)
  assert.match(tasks[3].prompt, /不要自行 commit、continue、abort、reset 或 push/)
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'resolve-conflict', conflictKind: 'rebase' })).code, 'stale-ref')
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'resolve-conflict', conflictKind: 'invalid' })).code, 'bad-request')
  assert.equal((await dispatchGitAgent(deps, { dir: repo, action: 'resolve-conflict', targetBranch: 'feature' })).code, 'stale-ref')
  const inferred = await dispatchGitAgent(deps, { dir: repo, action: 'resolve-conflict' })
  assert.equal(inferred.ok, true, JSON.stringify(inferred))
  assert.match(tasks[4].prompt, /【源分支】\n> [a-f0-9]{40,64}/)
  assert.match(tasks[4].prompt, /【目标分支】\n> main/)
  assert.equal(git('status', '--porcelain=v1', '-z'), beforeConflict)
  assert.equal(tasks.length, 5)
  assert.equal(queued.length, 5)
  assert.ok(commands.length > 20)
  console.log('✅ Git AI smoke: real Git, systemFetch stub, staged/unstaged, byte budget, safe CLI, cancellation and four task actions')
} finally {
  globalThis.fetch = originalFetch
  if (originalBackend === undefined) delete globalThis[fetchSymbol]
  else globalThis[fetchSymbol] = originalBackend
  const realTemp = fs.realpathSync(temp)
  const realParent = fs.realpathSync(os.tmpdir())
  if (path.dirname(realTemp) !== realParent || !path.basename(realTemp).startsWith('agentdeck-git-ai-')) throw new Error('Unexpected temporary directory')
  fs.rmSync(realTemp, { recursive: true, force: true })
}

// 两套 git 执行入口共用零件的对照：环境变量清理、性能参数、Windows 树杀。
// 共用的只是零件，两边有意不同的语义（配置变量去留、树杀结果字段）在这里一并固定。
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-git-process-'))
const require = createRequire(import.meta.url)
const real = require('node:child_process')

let calls = []
let killMode
globalThis.__gitProcessCp = {
  ...real,
  execFile: (file, args, options, done) => { calls.push({ file, args, env: options.env }); return real.execFile(file, args, options, done) },
  spawnSync: (file, args, options) => { calls.push({ file, args, env: options.env }); return real.spawnSync(file, args, options) },
  spawn: (file, args, options) => {
    calls.push({ file, args, env: options.env })
    if (!killMode) return real.spawn(file, args, options)
    if (file === 'taskkill') {
      if (killMode === 'throw') throw new Error('spawn UNKNOWN')
      const killer = new EventEmitter()
      killer.kill = () => true
      if (killMode === 'exit') setImmediate(() => killer.emit('exit', 128))
      if (killMode === 'error') setImmediate(() => killer.emit('error', new Error('ENOENT')))
      return killer
    }
    // 永不退出的假 git
    const child = new EventEmitter()
    child.pid = 4242
    for (const name of ['stdout', 'stderr']) child[name] = Object.assign(new EventEmitter(), { setEncoding() {}, destroy() {} })
    child.unref = () => {}
    child.kill = (signal) => { calls.push({ file: 'child.kill', args: [signal] }); return true }
    return child
  }
}
const unhandled = []
process.on('unhandledRejection', (error) => unhandled.push(error))
const bounded = (promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, 6000, 'HANG'))])

const saved = { ...process.env }
try {
  const outfile = path.join(temp, 'git-process.cjs')
  await build({
    stdin: { contents: `
      export { runGit, repoProbeEnv, readOnlyGitEnv, gitPerfArgs } from './src/main/git/exec'
      export { runGitStream } from './src/main/git-ui/exec'
      export { withRepoWriteLock } from './src/main/git-ui/lock'
      export { computeGitFingerprint } from './src/main/automation-engine'`, resolveDir: root },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'error',
    plugins: [{ name: 'cp', setup(builder) {
      builder.onResolve({ filter: /^node:child_process$/ }, () => ({ path: 'cp', namespace: 'cp' }))
      builder.onLoad({ filter: /.*/, namespace: 'cp' }, () => ({ contents: 'module.exports = globalThis.__gitProcessCp', loader: 'js' }))
    } }]
  })
  const git = require(outfile)

  const repo = path.join(temp, 'repo')
  fs.mkdirSync(repo)
  const run = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=s', '-c', 'user.email=s@example.com', ...args], { encoding: 'utf8' }).trim()
  run('init', '-q', '-b', 'main')
  run('commit', '-q', '--allow-empty', '-m', 'base')
  const head = run('rev-parse', 'HEAD')

  // ---- 环境变量 ----
  const globalConfig = path.join(temp, 'global')
  fs.writeFileSync(globalConfig, '')
  const redirect = { GIT_DIR: path.join(temp, 'nowhere'), git_work_tree: temp, GIT_NAMESPACE: 'n' }
  Object.assign(process.env, redirect, { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_COUNT: '0', GIT_AUTHOR_NAME: 'inherited' })
  const envKeys = () => Object.keys(calls.find((call) => call.file === 'git').env ?? process.env).map((key) => key.toUpperCase())
  const observe = async (fn) => { calls = []; const result = await fn(); return { result, keys: envKeys(), args: calls[0].args } }

  const short = await observe(() => git.runGit(repo, ['rev-parse', 'HEAD']))
  const stream = await observe(() => git.runGitStream(repo, ['rev-parse', 'HEAD']))
  const lock = await observe(() => git.withRepoWriteLock(repo, async () => 'locked'))
  const patrol = await observe(() => git.computeGitFingerprint(repo, 'git_new_commit'))
  assert.equal(short.result.stdout.trim(), head)
  assert.equal(stream.result.stdout.trim(), head)
  assert.equal(lock.result, 'locked')
  assert.equal(patrol.result.fingerprint, head, '巡检指纹不得被继承的 GIT_DIR 带到别的仓库')
  for (const [name, seen] of Object.entries({ short, stream, lock, patrol })) {
    for (const key of Object.keys(redirect)) assert.ok(!seen.keys.includes(key.toUpperCase()), `${name} 必须剥离 ${key}`)
  }
  assert.ok(patrol.keys.includes('GIT_OPTIONAL_LOCKS'), '巡检只读，不得抢 index.lock')
  // 有意差异：委派侧沿用用户的配置来源与身份；工作台都不沿用；写锁只清命令级配置注入，仍认 GIT_CONFIG_GLOBAL
  assert.ok(short.keys.includes('GIT_CONFIG_GLOBAL') && short.keys.includes('GIT_AUTHOR_NAME'))
  for (const seen of [stream, lock]) assert.ok(!seen.keys.includes('GIT_CONFIG_COUNT'))
  assert.ok(!stream.keys.includes('GIT_CONFIG_GLOBAL') && !stream.keys.includes('GIT_AUTHOR_NAME'))
  assert.ok(lock.keys.includes('GIT_CONFIG_GLOBAL'))
  assert.equal(git.repoProbeEnv({ Git_Index_File: 'x', KEEP: '1' }).Git_Index_File, undefined)
  // 显式 env 原样使用：回放靠它传私有 GIT_INDEX_FILE
  const explicit = await observe(() => git.runGit(repo, ['rev-parse', 'HEAD'], 15000, { ...git.readOnlyGitEnv(), GIT_INDEX_FILE: path.join(temp, 'index') }))
  assert.ok(explicit.keys.includes('GIT_INDEX_FILE'))
  console.log('✓ 四个入口都剥离仓库重定向变量，配置与身份变量的有意差异不变')

  // ---- 性能参数 ----
  for (const readOnly of [true, false]) {
    const seen = await observe(() => git.runGitStream(repo, ['rev-parse', 'HEAD'], { readOnly }))
    assert.deepEqual(seen.args, ['-C', repo, ...git.gitPerfArgs(readOnly), 'rev-parse', 'HEAD'])
  }
  assert.deepEqual(short.args, ['-C', repo, 'rev-parse', 'HEAD'], 'runGit 不擅自追加性能参数')
  console.log('✓ 性能参数同源')

  // ---- Windows 树杀失败：两边都有界返回，且委派侧必须标未确认 ----
  if (process.platform === 'win32') {
    const reasons = { exit: 'taskkill exit 128', error: 'taskkill error: ENOENT', throw: 'taskkill error: spawn UNKNOWN', deadline: 'tree kill deadline exceeded' }
    for (const [mode, reason] of Object.entries(reasons)) {
      killMode = mode
      calls = []
      const delegated = await bounded(git.runGit(repo, ['x'], 30, { A: '1' }, true))
      assert.notEqual(delegated, 'HANG', `runGit 在 taskkill ${mode} 时必须有界返回`)
      assert.equal(delegated.timedOut, true)
      assert.equal(delegated.treeKillConfirmed, false, `taskkill ${mode} 不得算已确认停写`)
      assert.ok(delegated.stderr.includes(reason), delegated.stderr)
      assert.equal(calls.some((call) => call.file === 'child.kill'), mode !== 'exit', '委派侧仅在 taskkill 没跑成时补杀父进程')
      calls = []
      const streamed = await bounded(git.runGitStream(repo, ['x'], { timeoutMs: 30 }))
      assert.notEqual(streamed, 'HANG', `runGitStream 在 taskkill ${mode} 时必须有界返回`)
      assert.ok(streamed.timedOut && /Unable to terminate the Git process tree/.test(streamed.stderr))
      assert.ok(calls.some((call) => call.file === 'child.kill'), '工作台侧失败一律补杀父进程')
    }
    killMode = undefined
    assert.deepEqual(unhandled, [], '树杀通道不得留下未处理的 rejection')
    console.log('✓ taskkill 非零退出、启动失败、同步抛错、超时都有界收口')
  }
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

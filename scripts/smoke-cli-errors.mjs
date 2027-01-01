import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { IsolatedProcessFence, isolatedEnvironment } from './fixtures/isolated-release-processes.mjs'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-cli-common.cjs')
await build({ entryPoints: [path.join(root, 'src/main/backends/cli-common.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { resolveBackendCwd, runCliJsonl, sameExecutablePath, cliExecutionEnv } = await import(pathToFileURL(outfile).href)

const run = (code, extraOpts = {}) => new Promise((resolve) => {
  const lines = []; const raw = []; const stderr = []; const callbackErrors = []
  const runner = runCliJsonl({
    command: process.execPath, prefixArgs: [], args: ['-e', code], cwd: root, idleTimeoutMs: 5000,
    onLine: (obj) => lines.push(obj),
    onRaw: (line) => raw.push(line),
    onStderr: (chunk) => stderr.push(chunk),
    onCallbackError: (source, error) => callbackErrors.push([source, error instanceof Error ? error.message : String(error)]),
    ...extraOpts
  })
  runner.exited.then((result) => resolve({ result, lines, raw, stderr, callbackErrors }))
})

const failed = await run("console.error('boom'); process.exit(7)")
if (failed.result.code !== 7 || !failed.result.stderrTail.includes('boom')) throw new Error('non-zero exit was not preserved')
const malformed = await run("process.stdout.write('{bad-json}\\n')")
if (malformed.result.parseErrors !== 1 || malformed.raw.length !== 1 || malformed.result.callbackErrors !== 0) throw new Error('JSON parse failure was not surfaced')
const empty = await run('process.exit(0)')
if (empty.result.code !== 0 || empty.result.stdoutBytes !== 0 || empty.result.lineCount !== 0 || empty.result.callbackErrors !== 0) throw new Error('empty output result is incorrect')
// Windows 命名管道排空回归：子进程写完多行 JSONL 后立刻 process.exit(0)，exited 兑现前必须收齐最后一行
for (let i = 0; i < 10; i++) {
  const burst = await run("process.stdout.write(JSON.stringify({event:'init',i:" + i + "})+'\\n'); process.stdout.write(JSON.stringify({event:'result',ok:true,i:" + i + "})+'\\n'); process.exit(0)")
  if (burst.result.code !== 0 || burst.lines.length !== 2 || burst.lines[1]?.event !== 'result') {
    throw new Error(`stdout was truncated before exited resolved on burst #${i}: got ${burst.lines.length} lines`)
  }
}
console.log('✓ non-zero exit, JSON parse failure, empty output and rapid-exit stdout drain')

// 回调异常严格分层：onSideChannel / onLine / onRaw / onStderr 抛错不崩溃、不被吞作解析错误、不二次投递
const runLayered = (code, buildOpts) => new Promise((resolve) => {
  const lines = []; const raw = []; const stderr = []; const callbackErrors = []
  const extra = buildOpts({ lines, raw, stderr, callbackErrors })
  const runner = runCliJsonl({
    command: process.execPath, prefixArgs: [], args: ['-e', code], cwd: root, idleTimeoutMs: 5000,
    onLine: (obj) => lines.push(obj),
    onRaw: (line) => raw.push(line),
    onStderr: (chunk) => stderr.push(chunk),
    onCallbackError: (source, error) => callbackErrors.push([source, error instanceof Error ? error.message : String(error)]),
    ...extra
  })
  runner.exited.then((result) => resolve({ result, lines, raw, stderr, callbackErrors }))
})
const origConsoleError = console.error
const loggedErrors = []
console.error = (...args) => loggedErrors.push(args.map(String).join(' '))
try {
  const lineThrow = await runLayered(
    "process.stdout.write(JSON.stringify({id:1})+'\\n'+JSON.stringify({id:2})+'\\n')",
    ({ lines }) => ({
      onLine: (obj) => {
        if (obj.id === 1) throw new Error('boom-line')
        lines.push(obj)
      }
    })
  )
  if (lineThrow.result.code !== 0 || lineThrow.result.parseErrors !== 0 || lineThrow.result.callbackErrors !== 1 ||
      lineThrow.result.lineCount !== 2 || lineThrow.raw.length !== 0 || lineThrow.lines.length !== 1 || lineThrow.lines[0]?.id !== 2 ||
      !lineThrow.result.callbackErrorTail?.includes('[line]') || lineThrow.callbackErrors[0]?.[0] !== 'line') {
    throw new Error('onLine exception was misclassified or re-delivered: ' + JSON.stringify(lineThrow))
  }

  const sideThrow = await runLayered(
    "process.stdout.write(JSON.stringify({side:true})+'\\n'+JSON.stringify({main:true})+'\\n')",
    () => ({
      onSideChannel: (obj) => {
        if (obj.side) throw new Error('boom-side')
        return false
      }
    })
  )
  if (sideThrow.result.code !== 0 || sideThrow.result.parseErrors !== 0 || sideThrow.result.callbackErrors !== 1 ||
      sideThrow.result.lineCount !== 1 || sideThrow.raw.length !== 0 || sideThrow.lines.length !== 1 || sideThrow.lines[0]?.main !== true ||
      !sideThrow.result.callbackErrorTail?.includes('[sideChannel]') || sideThrow.callbackErrors[0]?.[0] !== 'sideChannel') {
    throw new Error('onSideChannel exception was misclassified or re-delivered: ' + JSON.stringify(sideThrow))
  }

  const rawThrow = await runLayered(
    "process.stdout.write('{bad-json}\\n'+JSON.stringify({ok:true})+'\\n')",
    () => ({
      onRaw: () => { throw new Error('boom-raw') },
      onCallbackError: () => { throw new Error('hook-boom') }
    })
  )
  if (rawThrow.result.code !== 0 || rawThrow.result.parseErrors !== 1 || rawThrow.result.callbackErrors !== 1 ||
      rawThrow.result.lineCount !== 2 || rawThrow.lines.length !== 1 || rawThrow.lines[0]?.ok !== true ||
      !rawThrow.result.callbackErrorTail?.includes('[raw]')) {
    throw new Error('onRaw exception crashed or broke subsequent lines: ' + JSON.stringify(rawThrow))
  }

  const stderrThrow = await runLayered(
    "process.stderr.write('err-payload\\n'); process.stdout.write(JSON.stringify({ok:true})+'\\n')",
    () => ({
      onStderr: () => { throw new Error('boom-stderr') }
    })
  )
  if (stderrThrow.result.code !== 0 || stderrThrow.result.parseErrors !== 0 || stderrThrow.result.callbackErrors !== 1 ||
      !stderrThrow.result.stderrTail.includes('err-payload') || stderrThrow.raw.length !== 0 ||
      stderrThrow.lines.length !== 1 || stderrThrow.lines[0]?.ok !== true ||
      !stderrThrow.result.callbackErrorTail?.includes('[stderr]') || stderrThrow.callbackErrors[0]?.[0] !== 'stderr') {
    throw new Error('onStderr exception crashed or broke stdout/stderrTail: ' + JSON.stringify(stderrThrow))
  }
  if (!loggedErrors.some((l) => l.includes('[cli-common]'))) {
    throw new Error('callback failures were not logged via console.error')
  }
} finally {
  console.error = origConsoleError
}
console.log('✓ callback exceptions (sideChannel/line/raw/stderr) isolated without parseErrors inflation or re-delivery')

// Buffer.byteLength 多字节 UTF-8 计量与 maxTotalBytes 字节上限校验
const utf8Line = JSON.stringify({ text: '中文尾帧🌍🚀' }) + '\n'
const utf8Res = await run(`process.stdout.write(${JSON.stringify(utf8Line)})`)
if (utf8Res.result.stdoutBytes !== Buffer.byteLength(utf8Line) || utf8Res.result.stdoutBytes <= utf8Line.length) {
  throw new Error(`stdoutBytes must count UTF-8 bytes (${Buffer.byteLength(utf8Line)}), got ${utf8Res.result.stdoutBytes}`)
}
const byteCapPayload = JSON.stringify({ s: '🌍'.repeat(20) }) + '\n' // UTF-16 length ~47, UTF-8 bytes ~87
const byteCap = await run(
  `process.stdout.write(${JSON.stringify(byteCapPayload)}); setInterval(() => {}, 1000)`,
  { maxTotalBytes: 60 }
)
if (byteCap.result.code === 0 || byteCap.lines.length !== 0) {
  throw new Error('maxTotalBytes did not enforce UTF-8 byte length over UTF-16 string length')
}
const envCheck = cliExecutionEnv(process.execPath, { AGENTDECK_ENV_TEST: '1' })
if (envCheck.AGENTDECK_ENV_TEST !== '1') throw new Error('cliExecutionEnv dropped extra env')
console.log('✓ UTF-8 Buffer.byteLength accounting, maxTotalBytes byte enforcement and cliExecutionEnv')

if (process.platform === 'win32') {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck 尾帧 (rpc) '))
  const fence = new IsolatedProcessFence(cwd)
  const stdout = path.join(cwd, 'stdout.log')
  const stderr = path.join(cwd, 'stderr.log')
  const job = await fence.launch(process.execPath, [path.join(import.meta.dirname, 'fixtures/rpc-inherited-stdout.mjs'), outfile],
    { env: isolatedEnvironment(cwd), cwd, stdout, stderr })
  try {
    const deadline = Date.now() + 25000
    while (job.exitCode === null && Date.now() < deadline) await delay(100)
    const log = fs.readFileSync(stdout, 'utf8')
    if (job.exitCode !== 0 || !log.includes('timeout') || !log.includes('stderr-hold')) {
      throw new Error('Windows stdout fixture failed: ' + log + fs.readFileSync(stderr, 'utf8'))
    }
    console.log('✓ Windows inherited stdout after exit:', log.trim())
  } finally {
    await fence.cleanup(job)
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

// stdin 投喂：超长 prompt 不再走 argv（Windows CreateProcess 32767 字符命令行上限，
// 会议上下文随轮次膨胀到 46K 时 claude/codex spawn ENAMETOOLONG 实战）。含一例
// 超限载荷——argv 版在 win32 必炸，stdin 版必须原样送达。
const readStdin = "let d='';process.stdin.setEncoding('utf8').on('data',c=>d+=c).on('end',()=>{process.stdout.write(JSON.stringify({len:d.length,head:d.slice(0,6)}))+'\\n'})"
const small = await new Promise((resolve) => {
  const lines = []
  const runner = runCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', readStdin], cwd: root, stdin: 'secret', idleTimeoutMs: 5000, onLine: (obj) => lines.push(obj) })
  runner.exited.then((result) => resolve({ result, lines }))
})
if (small.result.code !== 0 || small.lines[0]?.len !== 6 || small.lines[0]?.head !== 'secret') throw new Error('stdin payload was not delivered intact')
const hugePayload = 'x'.repeat(46_116)
const huge = await new Promise((resolve) => {
  const lines = []
  const runner = runCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', readStdin], cwd: root, stdin: hugePayload, idleTimeoutMs: 5000, onLine: (obj) => lines.push(obj) })
  runner.exited.then((result) => resolve({ result, lines }))
})
if (huge.result.code !== 0 || huge.lines[0]?.len !== hugePayload.length) throw new Error('oversized (46K) stdin payload failed — the ENAMETOOLONG class is not fixed')
console.log('✓ stdin delivery intact, including a 46K payload beyond the Windows argv limit')

// 空闲看门狗必须在输出后续命：clearTimeout 之后的 refresh() 不复活定时器（Node 22 实测），
// 原先先 clear 再 refresh——首个输出分片后看门狗永久缴械，挂死 CLI 只能等 5MB 上限
let hangdogReady = false
const hangdog = runCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', "process.stdout.write('{\"a\":1}\\n'); setInterval(()=>{}, 1000)"], cwd: root, idleTimeoutMs: 2000, onLine: row => { hangdogReady = row.a === 1 } })
const watchdogKilled = await Promise.race([
  hangdog.exited.then((r) => r.code !== 0),
  delay(8000, 'timeout', { ref: false })
])
if (!hangdogReady) throw new Error('watchdog fired before CLI readiness')
if (watchdogKilled !== true) throw new Error('idle watchdog stayed armed after output — clearTimeout+refresh disarms it forever')
console.log('✓ idle watchdog keeps working after output (refresh revives, clear-then-refresh did not)')

// spawn 同步抛（Windows 长 argv 的 ENAMETOOLONG 正是当初事故机制；另用非数组 args
// 作跨平台载体）：折算成已退出的 stub runner，错误统一走 exited 通道——调用方的
// 句柄注册与清理不会因 spawn 抛错而全部落空（DeepSeek 扫雷 P0）
const stubbed = (args) => runCliJsonl({ command: process.execPath, prefixArgs: [], args, cwd: root, onLine: () => {} })
const iterStub = stubbed(null)
const iterExit = await iterStub.exited
if (iterExit.code !== -1 || !/not iterable|args/i.test(iterExit.stderrTail)) throw new Error('synchronous spawn throw did not surface through the exited channel')
if (!(await iterStub.kill()).ok) throw new Error('stub runner kill must report ok (nothing was ever spawned)')
if (process.platform === 'win32') {
  const longStub = stubbed(['-e', 'process.exit(0)', 'x'.repeat(40_000)])
  const longExit = await longStub.exited
  if (longExit.code !== -1 || !/ENAMETOOLONG/.test(longExit.stderrTail)) throw new Error('Windows ENAMETOOLONG sync throw did not surface through the exited channel')
}
console.log('✓ synchronous spawn throws surface via exited with a killable stub runner')

// 可执行路径等值判定两形态：大小写不敏感平台（win32）折叠——同一可执行文件的别名
// 写法（大小写差异）判等，ELECTRON_RUN_AS_NODE 兜底不漏打；大小写敏感平台精确比较。
// 别名构造按平台通用：POSIX 绝对路径的首段是空串（/usr/...），从根分隔符后的第一个
// 非空段翻起——首段直接翻会让 head[0] 为 undefined 抛错（空-首段）
const flipFirstSegment = (candidate) => {
  const segments = candidate.split(path.sep)
  const index = segments.findIndex((segment) => segment !== '')
  if (index === -1) return candidate
  const segment = segments[index]
  segments[index] = segment[0] === segment[0].toLowerCase() ? segment[0].toUpperCase() + segment.slice(1) : segment[0].toLowerCase() + segment.slice(1)
  return segments.join(path.sep)
}
const aliasExecPath = flipFirstSegment(process.execPath)
const platformAware = (platform, fn) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform })
  try { return fn() } finally { Object.defineProperty(process, 'platform', descriptor) }
}
if (platformAware('win32', () => sameExecutablePath(aliasExecPath, process.execPath)) !== true) throw new Error('case-insensitive platform must fold alias executable spellings')
if (platformAware('win32', () => sameExecutablePath(process.execPath, process.execPath)) !== true) throw new Error('identical spellings must compare equal on any platform')
if (platformAware('win32', () => sameExecutablePath(path.join(path.dirname(process.execPath), 'definitely-not-the-same'), process.execPath)) !== false) throw new Error('distinct executables must not compare equal on a case-insensitive platform')
if (platformAware('linux', () => sameExecutablePath(aliasExecPath, process.execPath)) !== false) throw new Error('case-sensitive platform must compare alias spellings exactly (a case alias is a different file)')
if (platformAware('linux', () => sameExecutablePath(process.execPath, process.execPath)) !== true) throw new Error('identical spellings must compare equal on a case-sensitive platform')
console.log('✓ executable path equality folds alias spellings on win32 and compares exactly on case-sensitive platforms')

const neutralCwd = resolveBackendCwd('')
const blankCwd = resolveBackendCwd('   ')
if (neutralCwd === blankCwd || neutralCwd === os.tmpdir()) throw new Error('unbound launches must have distinct directories')
fs.rmdirSync(blankCwd)
if (path.resolve(neutralCwd) === path.resolve(process.cwd())) throw new Error('empty workdir must not fall back to process.cwd()')
if (!fs.existsSync(neutralCwd) || !fs.statSync(neutralCwd).isDirectory()) throw new Error('neutral no-workspace directory must exist on disk')
if (resolveBackendCwd('  C:\\repo\\alpha  ') !== 'C:\\repo\\alpha') throw new Error('explicit workdir must be preserved trimmed')
fs.rmdirSync(neutralCwd)
console.log('✓ resolveBackendCwd isolates unbound launches')

// ---- 进程守护 taskId 显式归属与共享/非任务路径隔离回归 ----
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-cli-guard-'))
  const spyPath = path.join(tmpRoot, 'process-guard-spy.mjs')
  const entryBundle = path.join(tmpRoot, 'backends-guard-regression.cjs')
  const fakeBin = path.join(tmpRoot, 'fake-bin')
  const fakeHome = path.join(tmpRoot, 'home')
  const fakeLocalAppData = path.join(tmpRoot, 'localappdata')
  const fakeAppData = path.join(tmpRoot, 'appdata')
  const workdir = path.join(tmpRoot, 'workspace')
  const traceFile = path.join(tmpRoot, 'fake-cli-trace.jsonl')
  const gateDir = path.join(tmpRoot, 'gates')
  fs.mkdirSync(fakeBin, { recursive: true })
  fs.mkdirSync(fakeHome, { recursive: true })
  fs.mkdirSync(fakeLocalAppData, { recursive: true })
  fs.mkdirSync(fakeAppData, { recursive: true })
  fs.mkdirSync(workdir, { recursive: true })
  fs.mkdirSync(gateDir, { recursive: true })

  fs.writeFileSync(spyPath, `
export const guardCalls = []
export function resetGuardCalls() { guardCalls.length = 0 }
export function guardProcess(child, label = '', taskId) {
  guardCalls.push({ pid: child?.pid ?? null, label, taskId })
}
export function startProcessGuard() {}
export function memorySample() { return undefined }
export function isMemoryTight() { return false }
export function memoryLimits() { return { processBytes: 0, treeBytes: 0 } }
export function effectiveMemoryBudget() { return { processGiB: 1, treeGiB: 2 } }
export function isTight() { return false }
`, 'utf8')

  const isWin = process.platform === 'win32'
  const installFakeCli = (name, source) => {
    if (isWin) {
      const pkgDir = path.join(fakeBin, 'node_modules', `fake-${name}`)
      fs.mkdirSync(pkgDir, { recursive: true })
      const scriptPath = path.join(pkgDir, 'cli.cjs')
      fs.writeFileSync(scriptPath, source, 'utf8')
      fs.writeFileSync(path.join(fakeBin, `${name}.cmd`), `"%dp0%\\node_modules\\fake-${name}\\cli.cjs" %*\r\n`, 'utf8')
    } else {
      const binPath = path.join(fakeBin, name)
      fs.writeFileSync(binPath, `#!/usr/bin/env node\n${source}`, { encoding: 'utf8', mode: 0o755 })
    }
  }

  installFakeCli('agy', `
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('1.5.24\\n'); process.exit(0) }
if (args[0] === 'models') { process.stdout.write('gemini-4-neon\\tGemini 4 Neon\\n'); process.exit(0) }
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { buf += c })
process.stdin.on('end', () => {
  const line = buf.trim().split(/\\r?\\n/).filter(Boolean)[0] || ''
  let prompt = ''
  try { prompt = JSON.parse(line)?.message?.content || '' } catch {}
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'agy', pid: process.pid, prompt }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'init', init: { conversation_id: 'agy-conv-1' } }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'step_update', conversation_id: 'agy-conv-1', step_update: { step_index: 0, state: 'DONE', step_type: 'agent_response', text_delta: 'agy-ok:' + prompt } }) + '\\n')
  process.stdout.write(JSON.stringify({ event: 'result', conversation_id: 'agy-conv-1', result: { status: 'SUCCESS', response: 'agy-ok:' + prompt } }) + '\\n')
})
`)

  installFakeCli('claude', `
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('2.1.300\\n'); process.exit(0) }
if (args.includes('--help')) { process.stdout.write('Usage: claude [options]\\n'); process.exit(0) }
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { buf += c })
process.stdin.on('end', async () => {
  const prompt = buf.trim()
  const sid = '11111111-1111-4111-8111-111111111111'
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'claude', pid: process.pid, prompt }) + '\\n')
  if (prompt.startsWith('hold:')) {
    const token = prompt.split(':')[1]
    fs.writeFileSync(path.join(process.env.FAKE_GATES, 'ready-' + token), String(process.pid))
    const deadline = Date.now() + 8000
    while (!fs.existsSync(path.join(process.env.FAKE_GATES, 'go-' + token)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  if (prompt.startsWith('/compact')) {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'compacted' }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'claude-ok:' + prompt }] } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: 'claude-ok:' + prompt }) + '\\n')
})
`)

  installFakeCli('codebuddy', `
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('2.191.3\\n'); process.exit(0) }
if (args.includes('--help')) { process.stdout.write('WorkBuddy Code CLI\\nCurrently supported: (glm-5.4)\\n'); process.exit(0) }
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { buf += c })
process.stdin.on('end', () => {
  const prompt = buf.trim()
  const sid = 'wb-sess-1'
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'workbuddy', pid: process.pid, prompt }) + '\\n')
  if (prompt.startsWith('/compact')) {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: sid, result: 'compacted' }) + '\\n')
    return
  }
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'glm-5.4' }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'assistant', message: { model: 'glm-5.4', content: [{ type: 'text', text: 'wb-ok:' + prompt }] } }) + '\\n')
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: sid, result: 'wb-ok:' + prompt }) + '\\n')
})
`)

  installFakeCli('codex', `
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('0.185.0\\n'); process.exit(0) }
if (args.includes('app-server')) {
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'codex-rpc', pid: process.pid, args }) + '\\n')
  let buf = ''
  let turnSeq = 0
  let threadId = 'codex-thread-1'
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { userAgent: 'codex/0.185.0' } })
      } else if (msg.method === 'model/list') {
        send({ id: msg.id, result: { data: [{ id: 'gpt-5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } })
      } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        threadId = msg.params?.threadId || 'codex-thread-1'
        send({ id: msg.id, result: { thread: { id: threadId }, approvalPolicy: 'on-request', sandbox: { type: 'readOnly' }, approvalsReviewer: 'user' } })
      } else if (msg.method === 'thread/read') {
        send({ id: msg.id, result: { thread: { id: threadId, status: { type: 'idle' }, turns: [{ id: 'src-turn-1', status: 'completed', items: [{ type: 'agentMessage', text: 'source reply' }] }] } } })
      } else if (msg.method === 'thread/prediction/request') {
        send({ id: msg.id, result: { type: 'completed', text: null } })
        send({ method: 'thread/prediction/updated', params: { threadId, sourceTurnId: 'src-turn-1', result: { type: 'completed', text: null } } })
      } else if (msg.method === 'turn/start') {
        const turnId = 'turn-' + (++turnSeq)
        const text = msg.params?.input?.[0]?.text || ''
        send({ id: msg.id, result: { turn: { id: turnId } } })
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'item-' + turnSeq, type: 'agentMessage', text: 'codex-ctrl:' + text } } })
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
      } else if (msg.method === 'thread/compact/start') {
        const turnId = 'compact-' + (++turnSeq)
        send({ id: msg.id, result: {} })
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } })
      }
    }
  })
} else {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { buf += c })
  process.stdin.on('end', () => {
    const prompt = buf.trim()
    if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'codex-exec', pid: process.pid, prompt }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'codex-exec-1' }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'codex-ok:' + prompt } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n')
  })
}
`)

  installFakeCli('pi', `
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('1.0.0\\n'); process.exit(0) }
if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'pi', pid: process.pid }) + '\\n')
let buf = ''
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (msg.type === 'get_state') {
      send({ type: 'response', id: msg.id, command: 'get_state', success: true, data: { sessionId: 'pi-sess-' + process.pid, model: { provider: 'openai', id: 'gpt-5', contextWindow: 128000 } } })
    } else if (msg.type === 'prompt') {
      send({ type: 'response', id: msg.id, command: 'prompt', success: true })
      send({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'pi-ok:' + msg.message }] }] })
    } else if (msg.type === 'compact') {
      send({ type: 'response', id: msg.id, command: 'compact', success: true, data: { estimatedTokensAfter: 120 } })
    }
  }
})
`)

  installFakeCli('opencode', `
const fs = require('node:fs')
const http = require('node:http')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('1.19.6\\n'); process.exit(0) }
if (args[0] === 'serve') {
  const port = Number(args[args.indexOf('--port') + 1])
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'opencode-serve', pid: process.pid, port }) + '\\n')
  let sessSeq = 0
  const sseClients = new Set()
  const messagesBySession = new Map()
  const broadcast = (payload) => {
    const frame = 'data: ' + JSON.stringify(payload) + '\\n\\n'
    for (const res of sseClients) res.write(frame)
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:' + port)
    const pathname = url.pathname
    if (pathname === '/global/health' || pathname === '/health' || pathname === '/version') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ version: '1.19.6' }))
      return
    }
    if (pathname === '/event' || /^\\/session\\/[^/]+\\/event$/.test(pathname)) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      res.write('data: ' + JSON.stringify({ type: 'server.connected' }) + '\\n\\n')
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }
    if (pathname === '/config/providers' || pathname === '/provider') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ all: [] }))
      return
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      if (req.method === 'POST' && (pathname === '/session' || pathname === '/session/create')) {
        const id = 'oc-srv-' + (++sessSeq)
        messagesBySession.set(id, [])
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id }))
        return
      }
      const promptMatch = /^\\/session\\/([^/]+)\\/prompt(?:_async)?$/.exec(pathname)
      if (req.method === 'POST' && promptMatch) {
        const sid = decodeURIComponent(promptMatch[1])
        let parsed = {}
        try { parsed = JSON.parse(body || '{}') } catch {}
        const text = parsed.parts?.[0]?.text || ''
        const mid = 'msg-' + Date.now() + '-' + Math.random().toString(36).slice(2)
        const pid = 'part-' + Date.now() + '-' + Math.random().toString(36).slice(2)
        const now = Date.now()
        const part = { id: pid, sessionID: sid, messageID: mid, type: 'text', text: 'oc-srv-ok:' + text }
        const list = messagesBySession.get(sid) || []
        list.push({ info: { id: mid, role: 'assistant', providerID: 'mock', modelID: 'm1', time: { created: now + 1, completed: now + 1 } }, parts: [part] })
        messagesBySession.set(sid, list)
        res.writeHead(204)
        res.end()
        setTimeout(() => {
          broadcast({ type: 'message.part.updated', properties: { sessionID: sid, part } })
          broadcast({ type: 'session.idle', properties: { sessionID: sid } })
        }, 10)
        return
      }
      const msgMatch = /^\\/session\\/([^/]+)\\/message$/.exec(pathname)
      if (req.method === 'GET' && msgMatch) {
        const sid = decodeURIComponent(msgMatch[1])
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(messagesBySession.get(sid) || []))
        return
      }
      const summarizeMatch = /^\\/session\\/([^/]+)\\/(?:summarize|compact)$/.exec(pathname)
      if (req.method === 'POST' && summarizeMatch) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.method === 'DELETE' && /^\\/session\\/[^/]+$/.test(pathname)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
    })
  })
  server.listen(port, '127.0.0.1')
  process.stdin.resume()
} else {
  let buf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (c) => { buf += c })
  process.stdin.on('end', () => {
    const prompt = buf.trim()
    if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'opencode-run', pid: process.pid, prompt }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'step_start', sessionID: 'oc-cli-sess-1' }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'oc-cli-sess-1', part: { id: 'p1', text: 'oc-cli-ok:' + prompt } }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'step_finish', sessionID: 'oc-cli-sess-1', part: { reason: 'stop' } }) + '\\n')
  })
}
`)

  const dshAcpRepo = path.join(tmpRoot, 'dsh-acp-repo')
  const dshHeadlessRepo = path.join(tmpRoot, 'dsh-headless-repo')
  for (const [repoDir, hasAcp] of [[dshAcpRepo, true], [dshHeadlessRepo, false]]) {
    const cliDir = path.join(repoDir, 'apps', 'cli')
    fs.mkdirSync(path.join(cliDir, 'lib'), { recursive: true })
    fs.writeFileSync(path.join(cliDir, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh',
      version: '0.4.0',
      ...(hasAcp ? { dependencies: { '@deepseek-ai/dsh-acp-app': '0.4.0' } } : {})
    }), 'utf8')
    fs.writeFileSync(path.join(cliDir, 'lib', 'bin.js'), `
const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('--version')) { process.stdout.write('0.4.0\\n'); process.exit(0) }
if (args.includes('acp')) {
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'dsh-acp', pid: process.pid }) + '\\n')
  let buf = ''
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buf += chunk
    let idx
    while ((idx = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { http: true } } } })
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dsh-sess-' + process.pid } })
      } else if (msg.method === 'session/prompt') {
        const text = (msg.params?.prompt || []).map((p) => p.text).join('')
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'dsh-acp-ok:' + text } } } })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      } else if (msg.method === 'session/close') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    }
  })
} else {
  if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'dsh-headless', pid: process.pid }) + '\\n')
  process.stdout.write('dsh-headless-ok\\n')
}
`, 'utf8')
  }

  const fakeZcodeDir = path.join(tmpRoot, 'zcode-bundle')
  const fakeZcodePath = path.join(fakeZcodeDir, 'zcode.cjs')
  fs.mkdirSync(path.join(fakeZcodeDir, 'provider'), { recursive: true })
  fs.writeFileSync(path.join(fakeZcodeDir, 'provider', 'zcode-builtin.json'), '{"revision":1}', 'utf8')
  fs.mkdirSync(path.join(fakeHome, '.zcode', 'cli'), { recursive: true })
  fs.writeFileSync(path.join(fakeHome, '.zcode', 'cli', 'config.json'), JSON.stringify({
    provider: { 'smoke-fake': { kind: 'anthropic', name: 'smoke-fake', options: { apiKeyRequired: true, baseURL: 'http://127.0.0.1:9', apiKey: 'offline' }, models: { 'glm-fake': { name: 'glm-fake' } } } },
    model: { main: 'smoke-fake/glm-fake', lite: 'smoke-fake/glm-fake' }
  }), 'utf8')
  fs.writeFileSync(fakeZcodePath, `
const fs = require('node:fs')
if (process.env.FAKE_TRACE) fs.appendFileSync(process.env.FAKE_TRACE, JSON.stringify({ cli: 'zcode', pid: process.pid }) + '\\n')
let buf = ''
let turnN = 0
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    if (!msg.method || msg.id === undefined) continue
    if (msg.method === 'session/create' || msg.method === 'session/resume') {
      send({ id: msg.id, result: { session: { sessionId: String(msg.params?.sessionId ?? ('zcode-sess-' + process.pid)) } } })
    } else if (msg.method === 'session/subscribe' || msg.method === 'session/setModel' || msg.method === 'session/close' || msg.method === 'session/stop') {
      send({ id: msg.id, result: {} })
    } else if (msg.method === 'session/send') {
      const tid = 'z-turn-' + (++turnN)
      send({ id: msg.id, result: {} })
      setTimeout(() => {
        send({ method: 'session/event', params: { turnId: tid, type: 'model.streaming', payload: { kind: 'text_delta', delta: 'zcode-ok:' + (msg.params?.content || '') } } })
        send({ method: 'session/event', params: { turnId: tid, type: 'turn.completed', payload: { kind: 'turn.terminal', status: 'success', resultType: 'finish', durationMs: 5, tokenCount: 10, toolCallCount: 0 } } })
      }, 15)
    } else if (msg.method === 'session/compact') {
      send({ id: msg.id, result: { compact: { state: 'started' } } })
      setTimeout(() => {
        send({ method: 'v4/telemetry/event', params: { kind: 'compaction.terminal', status: 'completed', postCompactTokenCount: 88 } })
      }, 15)
    }
  }
})
`, 'utf8')

  await build({
    stdin: {
      resolveDir: root,
      contents: [
        'export * from "./src/main/backends/cli-common"',
        'export { createAgyBackend } from "./src/main/backends/agy"',
        'export { createClaudeBackend } from "./src/main/backends/claude"',
        'export { createCodexBackend } from "./src/main/backends/codex"',
        'export { fetchCodexEfforts as probeCodexEfforts } from "./src/main/backends/codex/models"',
        'export { requestCodexPrediction } from "./src/main/backends/codex-prediction"',
        'export { createPiBackend } from "./src/main/backends/pi"',
        'export { createDshBackend } from "./src/main/backends/dsh"',
        'export { createZcodeBackend } from "./src/main/backends/zcode"',
        'export { createOpencodeBackend } from "./src/main/backends/opencode"',
        'export { createWorkbuddyBackend } from "./src/main/backends/workbuddy"',
        'export * from "./src/main/platform/process-guard"'
      ].join('\n')
    },
    outfile: entryBundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    plugins: [{
      name: 'spy-process-guard',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /(?:^|\/)platform\/process-guard$/ }, () => ({ path: spyPath }))
      }
    }]
  })

  const envBackup = new Map()
  const setEnv = (patch) => {
    for (const [k, v] of Object.entries(patch)) {
      if (!envBackup.has(k)) envBackup.set(k, process.env[k])
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  const providerBins = isWin
    ? ['agy.cmd', 'agy.exe', 'claude.cmd', 'claude.exe', 'codex.cmd', 'codex.exe', 'pi.cmd', 'pi.exe', 'codebuddy.cmd', 'codebuddy.exe', 'opencode.cmd', 'opencode.exe']
    : ['agy', 'claude', 'codex', 'pi', 'codebuddy', 'opencode']
  const basePathDirs = [path.dirname(process.execPath)]
  if (isWin && process.env.SystemRoot) basePathDirs.push(path.join(process.env.SystemRoot, 'System32'))
  const safeBasePath = basePathDirs.filter((dir) => !providerBins.some((bin) => fs.existsSync(path.join(dir, bin))))
  setEnv({
    PATH: [fakeBin, ...safeBasePath].join(path.delimiter),
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    LOCALAPPDATA: fakeLocalAppData,
    APPDATA: fakeAppData,
    DSH_HOME: path.join(tmpRoot, 'dsh-home'),
    CODEX_HOME: path.join(fakeHome, '.codex'),
    CODEBUDDY_CONFIG_DIR: path.join(fakeHome, '.codebuddy'),
    FAKE_TRACE: traceFile,
    FAKE_GATES: gateDir,
    AGENTDECK_AGY_DISABLE_FALLBACK: '1',
    AGENTDECK_PI_DISABLE_FALLBACK: '1',
    AGENTDECK_WORKBUDDY_DISABLE_FALLBACK: '1',
    AGENTDECK_OPENCODE_SERVER_URL: undefined,
    OPENCODE_SERVER_URL: undefined,
    AGENTDECK_OPENCODE_SERVER_REQUIRED: undefined,
    AGENTDECK_OPENCODE_CLI_ONLY: undefined,
    AGENTDECK_OPENCODE_SERVER_SKIP_VERSION: undefined
  })

  try {
    const reg = await import(pathToFileURL(entryBundle).href)
    const {
      guardCalls, resetGuardCalls,
      runCliJsonl: spiedRunCliJsonl,
      createAgyBackend, createClaudeBackend, createCodexBackend, probeCodexEfforts,
      requestCodexPrediction, createPiBackend, createDshBackend, createZcodeBackend,
      createOpencodeBackend, createWorkbuddyBackend
    } = reg
    const noopEvents = () => ({ onEvent: () => {}, onTurnEnd: () => {} })
    const traceRows = () => fs.existsSync(traceFile)
      ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : []
    const takeCalls = () => {
      const snap = [...guardCalls]
      resetGuardCalls()
      return snap
    }

    // 1) cli-common 直接透传与空白 taskId 归一化
    {
      resetGuardCalls()
      const r1 = spiedRunCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', 'process.exit(0)'], cwd: workdir, taskId: 't-direct', onLine: () => {} })
      const r2 = spiedRunCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', 'process.exit(0)'], cwd: workdir, onLine: () => {} })
      const r3 = spiedRunCliJsonl({ command: process.execPath, prefixArgs: [], args: ['-e', 'process.exit(0)'], cwd: workdir, taskId: '   ', onLine: () => {} })
      await Promise.all([r1.exited, r2.exited, r3.exited])
      const calls = takeCalls()
      assert.equal(calls.length, 3)
      assert.equal(calls[0].taskId, 't-direct')
      assert.equal(calls[1].taskId, undefined)
      assert.equal(calls[2].taskId, undefined)
      console.log('  ✓ [guard] cli-common direct & blank normalization')
    }

    // 2) claude 并发不同 taskId 不串 + send + live compact + 离线 compactSession 走全局
    {
      resetGuardCalls()
      const claude = createClaudeBackend()
      const p1 = claude.start({ prompt: 'hold:alpha:1', workdir, mode: 'yolo', taskId: 't-claude-alpha', events: noopEvents() })
      const p2 = claude.start({ prompt: 'hold:beta:1', workdir, mode: 'yolo', taskId: 't-claude-beta', events: noopEvents() })
      const deadline = Date.now() + 8000
      while (!(fs.existsSync(path.join(gateDir, 'ready-alpha')) && fs.existsSync(path.join(gateDir, 'ready-beta'))) && Date.now() < deadline) {
        await delay(15)
      }
      const alphaPid = Number(fs.readFileSync(path.join(gateDir, 'ready-alpha'), 'utf8'))
      const betaPid = Number(fs.readFileSync(path.join(gateDir, 'ready-beta'), 'utf8'))
      assert.notEqual(alphaPid, betaPid)
      fs.writeFileSync(path.join(gateDir, 'go-alpha'), '1')
      fs.writeFileSync(path.join(gateDir, 'go-beta'), '1')
      const [s1, s2] = await Promise.all([p1, p2])
      const firstCalls = takeCalls()
      assert.equal(firstCalls.find((c) => c.pid === alphaPid)?.taskId, 't-claude-alpha')
      assert.equal(firstCalls.find((c) => c.pid === betaPid)?.taskId, 't-claude-beta')

      await s1.send('follow-alpha')
      await s2.send('follow-beta')
      await s1.compact()
      const followCalls = takeCalls()
      assert.deepEqual(followCalls.map((c) => c.taskId), ['t-claude-alpha', 't-claude-beta', 't-claude-alpha'])
      await s1.close()
      await s2.close()

      const offline = await claude.compactSession({ sessionId: s1.sessionId, workdir })
      assert.equal(offline.ok, true)
      const offlineCalls = takeCalls()
      assert.equal(offlineCalls.length, 1)
      assert.equal(offlineCalls[0].taskId, undefined)
      console.log('  ✓ [guard] claude concurrent + send + compact + offline')
    }

    // 3) agy 首轮 + send
    {
      resetGuardCalls()
      const agy = createAgyBackend()
      const sess = await agy.start({ prompt: 'agy-1', workdir, mode: 'yolo', taskId: 't-agy', events: noopEvents() })
      await sess.send('agy-2')
      await sess.close()
      const calls = takeCalls()
      assert.deepEqual(calls.map((c) => c.taskId), ['t-agy', 't-agy'])
      console.log('  ✓ [guard] agy first + send')
    }

    // 4) workbuddy 首轮 + send + live compact + 离线 compactSession 走全局
    {
      resetGuardCalls()
      const wb = createWorkbuddyBackend()
      const sess = await wb.start({ prompt: 'wb-1', workdir, mode: 'yolo', taskId: 't-wb', events: noopEvents() })
      await sess.send('wb-2')
      const liveCompact = await sess.compact()
      assert.equal(liveCompact.ok, true)
      await sess.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId), ['t-wb', 't-wb', 't-wb'])
      const offlineCompact = await wb.compactSession({ sessionId: sess.sessionId, workdir })
      assert.equal(offlineCompact.ok, true)
      assert.deepEqual(takeCalls().map((c) => c.taskId), [undefined])
      console.log('  ✓ [guard] workbuddy first + send + compact + offline')
    }

    // 5) codex 一次性 + 模型探测 + 预测 + 离线压缩 + codexControlled 并发不串
    {
      resetGuardCalls()
      const codex = createCodexBackend()
      const sess = await codex.start({ prompt: 'codex-1', workdir, mode: 'yolo', thinking: 'high', taskId: 't-codex-exec', events: noopEvents() })
      await sess.send('codex-2')
      const liveCompact = await sess.compact()
      assert.equal(liveCompact.ok, true)
      await sess.close()
      const calls = takeCalls()
      // 含内部 model/list 探测（无 taskId）+ 首轮/续轮/存活压缩（均为 t-codex-exec）
      assert.equal(calls.filter((c) => c.taskId === 't-codex-exec').length, 3)
      assert.equal(calls.filter((c) => c.taskId === undefined).length, 1)

      const ctrl1 = await codex.start({ prompt: 'ctrl-1', workdir, mode: 'plan', codexControlled: true, taskId: 't-codex-ctrl-1', events: noopEvents() })
      const ctrl2 = await codex.start({ prompt: 'ctrl-2', workdir, mode: 'plan', codexControlled: true, taskId: 't-codex-ctrl-2', events: noopEvents() })
      await ctrl1.send('ctrl-1-send')
      await ctrl2.send('ctrl-2-send')
      await ctrl1.compact()
      await ctrl1.close()
      await ctrl2.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId), ['t-codex-ctrl-1', 't-codex-ctrl-2'])

      // 模型探测、预测、离线压缩均不传 taskId
      await probeCodexEfforts({ command: isWin ? process.execPath : path.join(fakeBin, 'codex'), prefixArgs: isWin ? [path.join(fakeBin, 'node_modules', 'fake-codex', 'cli.cjs')] : [], origin: 'fake' }, 'gpt-5')
      const ac = new AbortController()
      await requestCodexPrediction({ threadId: 'codex-thread-1', finalText: 'source reply', workdir, signal: ac.signal, isCurrent: () => true })
      const offline = await codex.compactSession({ sessionId: 'codex-thread-1', workdir })
      assert.equal(offline.ok, true)
      assert.deepEqual(takeCalls().map((c) => c.taskId), [undefined, undefined, undefined])
      console.log('  ✓ [guard] codex oneshot + controlled + probe + prediction + offline')
    }

    // 6) pi 并发不串 + send + live compact + 离线 compactSession 走全局
    {
      resetGuardCalls()
      const pi = createPiBackend()
      const [s1, s2] = await Promise.all([
        pi.start({ prompt: 'pi-1', workdir, mode: 'yolo', taskId: 't-pi-1', events: noopEvents() }),
        pi.start({ prompt: 'pi-2', workdir, mode: 'yolo', taskId: 't-pi-2', events: noopEvents() })
      ])
      await s1.send('pi-1-send')
      await s2.send('pi-2-send')
      const liveCompact = await s1.compact()
      assert.equal(liveCompact.ok, true)
      await s1.close()
      await s2.close()
      const calls = takeCalls().map((c) => c.taskId).sort()
      assert.deepEqual(calls, ['t-pi-1', 't-pi-2'])

      const offline = await pi.compactSession({ sessionId: s1.sessionId, workdir })
      assert.equal(offline.ok, true)
      assert.deepEqual(takeCalls().map((c) => c.taskId), [undefined])
      console.log('  ✓ [guard] pi concurrent + send + compact + offline')
    }

    // 7) dsh ACP 并发不串 + send + headless 回退
    {
      resetGuardCalls()
      const dshAcp = createDshBackend(() => ({ dshPath: dshAcpRepo }))
      const [s1, s2] = await Promise.all([
        dshAcp.start({ prompt: 'acp-1', workdir, mode: 'yolo', taskId: 't-dsh-acp-1', events: noopEvents() }),
        dshAcp.start({ prompt: 'acp-2', workdir, mode: 'yolo', taskId: 't-dsh-acp-2', events: noopEvents() })
      ])
      await s1.send('acp-1-send')
      await s2.send('acp-2-send')
      await s1.close()
      await s2.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId).sort(), ['t-dsh-acp-1', 't-dsh-acp-2'])

      const dshHeadless = createDshBackend(() => ({ dshPath: dshHeadlessRepo }))
      const sh = await dshHeadless.start({ prompt: 'headless-1', workdir, mode: 'yolo', taskId: 't-dsh-headless', events: noopEvents() })
      await sh.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId), ['t-dsh-headless'])
      console.log('  ✓ [guard] dsh ACP concurrent + send + headless')
    }

    // 8) zcode 并发不串 + send + live compact + 离线 compactSession 走全局
    {
      resetGuardCalls()
      const zcode = createZcodeBackend(() => ({ nodePath: process.execPath, zcodePath: fakeZcodePath }))
      const makeTurnWaiter = () => {
        let resolveTurn = null
        let pending = new Promise((r) => { resolveTurn = r })
        return {
          events: {
            onEvent: () => {},
            onTurnEnd: (r) => {
              const res = resolveTurn
              pending = new Promise((next) => { resolveTurn = next })
              res?.(r)
            }
          },
          nextTurn: () => pending
        }
      }
      const w1 = makeTurnWaiter()
      const w2 = makeTurnWaiter()
      const t1First = w1.nextTurn()
      const t2First = w2.nextTurn()
      const [s1, s2] = await Promise.all([
        zcode.start({ prompt: 'zc-1', workdir, mode: 'yolo', taskId: 't-zcode-1', events: w1.events }),
        zcode.start({ prompt: 'zc-2', workdir, mode: 'yolo', taskId: 't-zcode-2', events: w2.events })
      ])
      await Promise.all([t1First, t2First])
      const t1Second = w1.nextTurn()
      const t2Second = w2.nextTurn()
      await s1.send('zc-1-send')
      await s2.send('zc-2-send')
      await Promise.all([t1Second, t2Second])
      const liveCompact = await s1.compact()
      assert.equal(liveCompact.ok, true)
      await s1.close()
      await s2.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId).sort(), ['t-zcode-1', 't-zcode-2'])

      const offline = await zcode.compactSession({ sessionId: s1.sessionId, workdir })
      assert.equal(offline.ok, true)
      assert.deepEqual(takeCalls().map((c) => c.taskId), [undefined])
      console.log('  ✓ [guard] zcode concurrent + send + compact + offline')
    }

    // 9) opencode：共享 opencode serve sidecar 不得传 taskId；cliOnly 回退首轮与 send 必传 taskId
    {
      resetGuardCalls()
      const ocServer = createOpencodeBackend()
      const s1 = await ocServer.start({ prompt: 'oc-srv-1', workdir, mode: 'yolo', taskId: 't-oc-srv-1', events: noopEvents() })
      await s1.send('oc-srv-1-send')
      const s2 = await ocServer.start({ prompt: 'oc-srv-2', workdir, mode: 'yolo', taskId: 't-oc-srv-2', events: noopEvents() })
      await s1.close()
      await s2.close()
      const sidecarCalls = takeCalls()
      assert.equal(sidecarCalls.length, 1)
      assert.equal(sidecarCalls[0].label, 'opencode')
      assert.equal(sidecarCalls[0].taskId, undefined)

      const ocCli = createOpencodeBackend({ cliOnly: true })
      const sc = await ocCli.start({ prompt: 'oc-cli-1', workdir, mode: 'yolo', taskId: 't-oc-cli', events: noopEvents() })
      await sc.send('oc-cli-2')
      await sc.close()
      assert.deepEqual(takeCalls().map((c) => c.taskId), ['t-oc-cli', 't-oc-cli'])
      console.log('  ✓ [guard] opencode sidecar global + cli fallback')
    }

    // 10) Windows 真实 Job Object 按 taskId 预算隔离校验（专属放宽、收紧与全局未放宽）
    if (isWin) {
      const realGuardBundle = path.join(tmpRoot, 'real-guard-cli-common.mjs')
      await build({
        stdin: {
          resolveDir: root,
          contents: [
            'export { runCliJsonl } from "./src/main/backends/cli-common"',
            'export { startProcessGuard, effectiveMemoryBudget, memorySample } from "./src/main/platform/process-guard"'
          ].join('\n')
        },
        outfile: realGuardBundle,
        bundle: true,
        platform: 'node',
        format: 'esm',
        target: 'node18'
      })
      const hostScript = path.join(tmpRoot, 'real-guard-host.mjs')
      const allocCode = 'const a=[]; const t=setInterval(()=>{ if(a.length>=12){ clearInterval(t); console.log(JSON.stringify({allocated:a.length})); process.exit(0) } a.push(Buffer.alloc(20*1024*1024,1)) }, 20)'
      fs.writeFileSync(hostScript, `
import { runCliJsonl, startProcessGuard, effectiveMemoryBudget, memorySample } from ${JSON.stringify(pathToFileURL(realGuardBundle).href)}
const hits = []
startProcessGuard({
  onLimit: (hit) => hits.push({ label: hit.label, taskId: hit.taskId ?? null, scope: hit.scope, processBytes: hit.limits.processBytes }),
  onError: (msg) => { process.stderr.write(msg + '\\n') }
}, {
  budgets: {
    global: () => ({ processGiB: 160 / 1024, treeGiB: 320 / 1024 }),
    task: (id) => id === 'task-wide'
      ? { processGiB: 600 / 1024, treeGiB: 960 / 1024 }
      : id === 'task-narrow'
        ? { processGiB: 160 / 1024, treeGiB: 320 / 1024 }
        : undefined
  }
})
const waitReady = async () => {
  const end = Date.now() + 20000
  while (!memorySample() && Date.now() < end) await new Promise((r) => setTimeout(r, 100))
  if (!memorySample()) throw new Error('process guard helper did not become ready')
}
await waitReady()
const runAlloc = (taskId) => {
  const lines = []
  const runner = runCliJsonl({
    command: process.execPath,
    prefixArgs: [],
    args: ['-e', ${JSON.stringify(allocCode)}],
    cwd: ${JSON.stringify(workdir)},
    taskId,
    idleTimeoutMs: 15000,
    onLine: (obj) => lines.push(obj)
  })
  return runner.exited.then((res) => ({ code: res.code, lines }))
}
const wide = await runAlloc('task-wide')
const narrow = await runAlloc('task-narrow')
const shared = await runAlloc(undefined)
await new Promise((r) => setTimeout(r, 400))
process.stdout.write(JSON.stringify({
  wide,
  narrow,
  shared,
  hits,
  budgets: {
    wide: effectiveMemoryBudget('task-wide'),
    narrow: effectiveMemoryBudget('task-narrow'),
    global: effectiveMemoryBudget()
  }
}) + '\\n')
process.exit(0)
`, 'utf8')
      const hostEnv = { ...process.env }
      if (envBackup.has('PATH')) {
        const origPath = envBackup.get('PATH')
        if (origPath !== undefined) hostEnv.PATH = origPath
      }
      const hostRes = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [hostScript], { cwd: root, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        let stderr = ''
        const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {}; reject(new Error('real Job Object host timed out: ' + stderr)) }, 35_000)
        child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c })
        child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c })
        child.once('error', (err) => { clearTimeout(timer); reject(err) })
        child.once('close', (code) => {
          clearTimeout(timer)
          if (code !== 0) reject(new Error(`real Job Object host exited ${code}: ${stderr}\n${stdout}`))
          else resolve(JSON.parse(stdout.trim().split('\n').at(-1)))
        })
      })
      assert.equal(hostRes.wide.code, 0)
      assert.equal(hostRes.wide.lines[0]?.allocated, 12)
      assert.notEqual(hostRes.narrow.code, 0)
      assert.notEqual(hostRes.shared.code, 0)
      assert.ok(hostRes.hits.some((h) => h.taskId === 'task-narrow' && h.scope === 'process'))
      assert.ok(hostRes.hits.some((h) => h.taskId === null && h.scope === 'process'))
      assert.ok(!hostRes.hits.some((h) => h.taskId === 'task-wide'))
      assert.equal(Math.round(hostRes.budgets.wide.processGiB * 1024), 600)
      assert.equal(Math.round(hostRes.budgets.narrow.processGiB * 1024), 160)
      assert.equal(Math.round(hostRes.budgets.global.processGiB * 1024), 160)
      console.log('  ✓ [guard] Windows real Job Object per-task vs global enforcement')
    }

    assert.ok(traceRows().length > 0)
    console.log('✓ taskId guardProcess attribution, concurrency isolation, global exclusions, and Job Object enforcement verified')
  } finally {
    for (const [k, v] of envBackup) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

console.log('✅ CLI ERROR SMOKE PASSED')

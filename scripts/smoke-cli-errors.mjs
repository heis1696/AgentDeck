import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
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
console.log('✅ CLI ERROR SMOKE PASSED')

import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const backends = path.join(root, 'src/main/backends')
// 只在冒烟构建中导出内部实现，不扩大后端对外接口。
async function load(file, symbol) {
  const entry = path.join(backends, file + '.ts')
  const outfile = path.join(root, 'out', 'smoke-rpc-' + symbol + '.cjs')
  await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    plugins: [{
      name: 'expose-local',
      setup(b) {
        b.onLoad({ filter: /\.ts$/ }, ({ path: filename }) => {
          if (filename !== entry || symbol !== 'AcpConnection') return
          return { contents: fs.readFileSync(entry, 'utf8') + '\nexport { ' + symbol + ' }', loader: 'ts' }
        })
      }
    }]
  })
  return (await import(pathToFileURL(outfile).href))[symbol]
}

const [Zcode, Pi, Acp, fetchEfforts, runCli, cliCommonMod, rpcDrainMod] = await Promise.all([
  load('zcode-transport', 'ZcodeConnection'), load('pi/rpc', 'PiRpcConnection'),
  load('dsh-acp', 'AcpConnection'), load('codex/models', 'fetchCodexEfforts'), load('cli-common', 'runCliJsonl'),
  load('cli-common', 'cliExecutionEnv').then(() => import(pathToFileURL(path.join(root, 'out', 'smoke-rpc-cliExecutionEnv.cjs')).href)),
  load('rpc-drain', 'watchRpcExit').then(() => import(pathToFileURL(path.join(root, 'out', 'smoke-rpc-watchRpcExit.cjs')).href))
])
const word = '尾帧🌍'
const command = process.execPath
const adapters = {
  zcode(child, events) {
    const conn = new Zcode(command, 'fake', root)
    let exitInfo
    const exit = new Promise(resolve => conn.onMessage(m => {
      if (m.method === 'zcode.exit') { exitInfo = m.params; resolve(m.params) }
      else events.push(m.params)
    }))
    return {
      conn, exit, reply: conn.request('probe'), frame: { id: 1, result: word },
      late: { method: 'late', params: 'late' }, pending: () => conn.pendingCount(),
      requestTimed: ms => conn.request('timed', {}, ms),
      stderrText: () => exitInfo?.stderr ?? ''
    }
  },
  pi(child, events) {
    const conn = new Pi(command, [], [], root)
    conn.onEvent = e => events.push(e.type)
    conn.onWireActivity = source => events.push(source)
    let exitInfo
    const exit = conn.exited.then(info => { exitInfo = info; return info })
    return {
      conn, exit, reply: conn.request('probe').then(r => r.data),
      frame: { type: 'response', command: 'probe', id: 'req-1', data: word }, late: { type: 'late' },
      requestTimed: ms => conn.request('timed', {}, ms),
      stderrText: () => exitInfo?.stderrTail ?? ''
    }
  },
  dsh(child, events) {
    const conn = new Acp(command, [], root, {})
    conn.onNotification = method => events.push(method)
    let exitInfo
    const exit = conn.exited.then(info => { exitInfo = info; return info })
    return {
      conn, exit, reply: conn.request('probe', {}, 5000).then(r => r.result),
      frame: { jsonrpc: '2.0', id: 1, result: word }, late: { jsonrpc: '2.0', method: 'late' },
      requestTimed: ms => conn.request('timed', {}, ms),
      stderrText: () => exitInfo?.stderrTail ?? ''
    }
  },
  codex(child) {
    const reply = fetchEfforts({ command, prefixArgs: [] }, word)
    assert.match(child.stdin.read().toString(), /"method":"initialize"/)
    child.stdout.write('{"id":1,"result":{}}\n')
    const ready = delay(0).then(() => assert.match(child.stdin.read().toString(), /model\/list/))
    return {
      ready, exit: reply, frame: { id: 2, result: { data: [{ model: word, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] } },
      late: { id: 1, result: {} }
    }
  },
  cli(child, events, extraOpts = {}) {
    const runner = runCli({
      command, prefixArgs: [], args: [], cwd: root, onLine: m => events.push(m.text),
      onStderr: text => events.push(text), onRaw: line => events.push(line), ...extraOpts
    })
    let exitInfo
    const exit = runner.exited.then(info => { exitInfo = info; return info })
    return {
      runner, exit, frame: { text: word }, late: { text: 'late' },
      stderrText: () => exitInfo?.stderrTail ?? ''
    }
  }
}

// 精确重现 Windows 时序，避免依赖 OS 是否在本次运行中恰好合并了两次写入。
async function open(name, extraOpts) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: () => true
  })
  const events = []
  const original = childProcess.spawn
  let test
  try {
    childProcess.spawn = () => child
    test = adapters[name](child, events, extraOpts)
  } finally {
    childProcess.spawn = original
  }
  // 接住在排空前后到达的拒绝，初始化探测后才注入终态帧。
  const reply = test.reply?.then(value => ({ value }), error => ({ error }))
  await test.ready
  return { ...test, child, events, reply }
}

async function check(name, timeout) {
  const { child, conn, events, reply, frame, late, exit, pending } = await open(name)
  let ended = false
  void exit.then(() => { ended = true })
  const bytes = Buffer.from(JSON.stringify(frame))
  const split = bytes.indexOf('🌍') + 2
  if (!timeout) child.stdout.write(bytes.subarray(0, split))
  child.exitCode = 0
  child.emit('exit', 0, null)
  if (conn) {
    const written = child.stdin.writableLength
    await assert.rejects(conn.request('after-exit', {}, 500))
    assert.equal(child.stdin.writableLength, written)
  }
  await delay(90) // 超过 Pi 原先的 50ms 窗口
  assert.equal(ended, false, name + ' settled before pipe drain')
  if (!timeout) {
    child.stdout.end(bytes.subarray(split)) // 最后一行无换行符
    child.stderr.end()
    if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
    child.emit('close', 0, null)
  }
  const info = await exit
  if (name === 'codex') assert.deepEqual(info, timeout ? null : ['high'])
  else {
    assert.equal(info.code, 0)
    assert.equal(!!info.drainTimedOut, timeout, name + ' drainTimedOut')
  }
  if (reply) {
    const result = await reply
    if (timeout) assert.ok(result.error instanceof Error, name + ' did not reject unanswered RPC')
    else assert.equal(result.value, word, name + ' lost final reply')
  }
  if (pending) assert.equal(pending(), 0)
  if (name === 'cli' && !timeout) {
    assert.deepEqual(events, [word])
    assert.equal(info.stdoutBytes, bytes.length)
  }
  const before = [...events]
  const written = child.stdin.writableLength
  // 即使数据已经排到事件队列，结算后也不能再触发业务回调或写入。
  child.stdout.emit('data', JSON.stringify(late) + '\n')
  child.stderr.emit('data', 'late stderr')
  child.emit('close', 0, null)
  assert.deepEqual(events, before, name + ' dispatched late frames')
  assert.equal(child.stdin.writableLength, written, name + ' wrote after settlement')
  console.log('✓', name, timeout ? 'bounded drain and late frames' : 'exit → UTF-8 tail → close')
}

// 不可只看到 exit 或单一流结束即丢另一条流
async function singleStreamEnd(name, mode) {
  const { child, events, reply, frame, late, exit, stderrText } = await open(name)
  let ended = false
  void exit.then(() => { ended = true })
  const bytes = Buffer.from(JSON.stringify(frame))
  const split = bytes.indexOf('🌍') + 2

  if (mode === 'stderr-first') {
    child.stdout.write(bytes.subarray(0, split))
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.stderr.end()
    await delay(90)
    assert.equal(ended, false, `${name} settled when only stderr ended`)
    child.stdout.end(bytes.subarray(split))
    if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
    child.emit('close', 0, null)
    const info = await exit
    if (name === 'codex') assert.deepEqual(info, ['high'])
    else assert.equal(!!info.drainTimedOut, false)
    if (reply) assert.equal((await reply).value, word)
    if (name === 'cli') assert.deepEqual(events, [word])
  } else if (mode === 'stdout-first-stderr-drains') {
    child.stdout.write(bytes.subarray(0, split))
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.stdout.end(bytes.subarray(split))
    if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
    await delay(90)
    if (name === 'codex') {
      assert.equal(ended, true, 'codex probe must settle immediately on trailing stdout frame')
      assert.deepEqual(await exit, ['high'])
      child.stderr.write('tail-stderr\n')
      child.stderr.end()
      child.emit('close', 0, null)
    } else {
      assert.equal(ended, false, `${name} settled before stderr drained`)
      child.stderr.write('tail-stderr\n')
      child.stderr.end()
      if (!child.stderr.readableEnded && !child.stderr.destroyed) await once(child.stderr, 'end')
      child.emit('close', 0, null)
      const info = await exit
      assert.equal(!!info.drainTimedOut, false)
      assert.match(stderrText(), /tail-stderr/, `${name} dropped stderr after stdout ended`)
      if (reply) assert.equal((await reply).value, word)
      if (name === 'cli') assert.ok(events.includes(word) && events.includes('tail-stderr\n'))
      if (name === 'pi') assert.ok(events.includes('stderr'))
    }
  } else if (mode === 'stdout-first-stderr-hangs') {
    const startAt = performance.now()
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.stdout.end(bytes)
    if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
    if (name === 'codex') {
      const info = await exit
      assert.deepEqual(info, ['high'])
      assert.ok(performance.now() - startAt < 300, 'codex waited for hung stderr instead of settling early')
    } else {
      await delay(90)
      assert.equal(ended, false, `${name} settled before stderr drain timeout`)
      const info = await exit
      assert.equal(!!info.drainTimedOut, true, `${name} did not report drainTimedOut on hung stderr`)
      if (reply) assert.equal((await reply).value, word, `${name} lost stdout tail when stderr hung`)
      if (name === 'cli') assert.deepEqual(events, [word])
    }
  }
  child.stdout.emit('data', JSON.stringify(late) + '\n')
  child.emit('close', 0, null)
  console.log('✓', name, mode)
}

async function exitStopsMonitorAndPausesTimers(name) {
  if (name === 'cli') {
    const { child, events, frame, exit } = await open('cli', { idleTimeoutMs: 120 })
    child.exitCode = 0
    child.emit('exit', 0, null)
    await delay(200) // > idleTimeoutMs(120ms), < PIPE_DRAIN_MS(1000ms)
    child.stdout.end(Buffer.from(JSON.stringify(frame)))
    child.stderr.end()
    if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
    child.emit('close', 0, null)
    const info = await exit
    assert.equal(info.timedOut, false, 'cli idle monitor kept ticking after exit')
    assert.equal(info.drainTimedOut, false)
    assert.deepEqual(events, [word])
    console.log('✓ cli exit stops idle monitor during drain')
    return
  }
  if (!['zcode', 'pi', 'dsh'].includes(name)) return
  const { child, frame, reply, exit, requestTimed } = await open(name)
  void reply?.catch(() => {})
  const req = requestTimed(60)
  child.exitCode = 0
  child.emit('exit', 0, null)
  await delay(120) // > request timeout(60ms), < PIPE_DRAIN_MS(1000ms)
  const targetFrame = name === 'pi' ? { ...frame, id: 'req-2' } : { ...frame, id: 2 }
  child.stdout.end(Buffer.from(JSON.stringify(targetFrame)))
  child.stderr.end()
  if (!child.stdout.readableEnded && !child.stdout.destroyed) await once(child.stdout, 'end')
  child.emit('close', 0, null)
  const res = await req
  const value = name === 'pi' ? res.data : name === 'dsh' ? res.result : res
  assert.equal(value, word, `${name} request timed out while draining`)
  await exit
  console.log('✓', name, 'draining pauses request timeout until close')
}

async function codexEarlyTermination() {
  // 1) \n 终态行提前结束（进程尚未退出）
  {
    const { child, exit } = await open('codex')
    let killed = false
    child.pid = 43210
    const originalSpawn = childProcess.spawn
    const originalKill = process.kill
    const terminate = () => {
      killed = true
      child.exitCode = 0
      child.emit('close', 0, null)
      return true
    }
    child.kill = terminate
    try {
      process.kill = (pid, signal) => {
        assert.equal(pid, -child.pid)
        assert.equal(signal, 'SIGKILL')
        return terminate()
      }
      childProcess.spawn = (command, args) => {
        assert.equal(command, 'taskkill')
        assert.deepEqual(args, ['/pid', String(child.pid), '/T', '/F'])
        const killer = new EventEmitter()
        queueMicrotask(() => { terminate(); killer.emit('close', 0) })
        return killer
      }
      const startAt = performance.now()
      child.stdout.write(JSON.stringify({ id: 2, result: { data: [{ model: word, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] } }) + '\n')
      assert.deepEqual(await exit, ['low'])
      assert.ok(performance.now() - startAt < 250, 'codex did not settle early on newline frame')
      assert.equal(killed, true, 'codex did not terminate live probe child after early result')
    } finally {
      childProcess.spawn = originalSpawn
      process.kill = originalKill
    }
  }
  // 2) id:2 RPC error 提前结束（不挂等 8 秒）
  {
    const { child, exit } = await open('codex')
    const startAt = performance.now()
    child.stdout.write(JSON.stringify({ id: 2, error: { code: -32601, message: 'unsupported' } }) + '\n')
    assert.equal(await exit, null)
    assert.ok(performance.now() - startAt < 250, 'codex did not settle early on id:2 error')
  }
  // 3) id:1 RPC error 提前结束且不再写 initialized / model/list
  {
    const original = childProcess.spawn
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => true
    })
    let promise
    try {
      childProcess.spawn = () => child
      promise = fetchEfforts({ command, prefixArgs: [] }, word)
    } finally {
      childProcess.spawn = original
    }
    child.stdin.read() // drain initialize
    const startAt = performance.now()
    child.stdout.write(JSON.stringify({ id: 1, error: { code: -32600, message: 'bad init' } }) + '\n')
    assert.equal(await promise, null)
    assert.ok(performance.now() - startAt < 250, 'codex did not settle early on id:1 error')
    assert.equal(child.stdin.writableLength, 0)
  }
  // 4) cliExecutionEnv 保留验证
  {
    const env = cliCommonMod.cliExecutionEnv(command, { CODEX_PROBE_KEEP: 'ok' })
    assert.equal(env.CODEX_PROBE_KEEP, 'ok')
  }
  console.log('✓ codex short-probe early termination and cliExecutionEnv')
}

async function noDoubleSettle(name) {
  // A) error -> close -> late data，只结算一次
  {
    const { child, conn, events, reply, late, exit } = await open(name)
    let count = 0
    if (name === 'zcode') conn.onMessage(m => { if (m.method === 'zcode.exit') count++ })
    void exit.then(() => { if (name !== 'zcode') count++ })
    child.emit('error', new Error('boom'))
    child.emit('close', 1, null)
    child.stdout.emit('data', JSON.stringify(late) + '\n')
    const info = await exit
    if (name === 'codex') assert.equal(info, null)
    if (reply) assert.ok((await reply).error instanceof Error)
    await delay(30)
    assert.equal(count, 1, `${name} double-settled on error + close`)
    assert.equal(events.filter(e => e === 'late' || e?.params === 'late').length, 0)
  }
  // B) exit -> error during drain -> close，只结算一次
  {
    const { child, conn, reply, exit } = await open(name)
    let count = 0
    if (name === 'zcode') conn.onMessage(m => { if (m.method === 'zcode.exit') count++ })
    void exit.then(() => { if (name !== 'zcode') count++ })
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('error', new Error('drain-error'))
    child.emit('close', 0, null)
    await exit
    if (reply) assert.ok((await reply).error instanceof Error)
    await delay(30)
    assert.equal(count, 1, `${name} double-settled on exit + error + close`)
  }
  // C) 取消（kill / detach / AbortSignal）+ exit/close/error 不重复结算
  if (name === 'zcode' || name === 'pi' || name === 'dsh') {
    const { child, conn, events, reply, late, exit, pending } = await open(name)
    let exitCount = 0
    if (name === 'zcode') conn.onMessage(m => { if (m.method === 'zcode.exit') exitCount++ })
    void exit.then(() => { if (name !== 'zcode') exitCount++ })
    await conn.kill()
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    child.emit('error', new Error('post-kill'))
    child.stdout.emit('data', JSON.stringify(late) + '\n')
    await exit
    assert.ok((await reply).error instanceof Error)
    if (pending) assert.equal(pending(), 0)
    await delay(30)
    assert.equal(exitCount, 1, `${name} kill + exit/close/error double-settled`)
    assert.equal(events.length, 0, `${name} delivered late frame after kill`)
  } else if (name === 'cli') {
    const { child, runner, events, late, exit } = await open('cli')
    let count = 0
    void exit.then(() => { count++ })
    runner.detach()
    child.exitCode = 0
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
    child.emit('error', new Error('post-detach'))
    child.stdout.emit('data', JSON.stringify(late) + '\n')
    await exit
    await delay(30)
    assert.equal(count, 1, 'cli detach + exit/close/error double-settled')
    assert.deepEqual(events, [])
  }
  console.log('✓', name, 'error & cancellation settle once with zero late leakage')
}

async function brokenStdin(name) {
  const { child, reply, exit } = await open(name)
  child.stdin.emit('error', new Error('broken pipe'))
  assert.match((await reply).error.message, /broken pipe/)
  child.emit('close', 1, null)
  await exit
  console.log('✓', name, 'stdin failure without process exit')
}

async function zcodeDispatchIsolation() {
  const { conn, child, events, exit } = await open('zcode')
  const origErr = console.error
  const logs = []
  console.error = (...args) => logs.push(args.map(String).join(' '))
  try {
    conn.onMessage(m => { if (m.method === 'boom') throw new Error('handler-boom') })
    child.stdout.write(JSON.stringify({ method: 'boom', params: 'one' }) + '\n')
    child.stdout.write(JSON.stringify({ method: 'ok', params: 'two' }) + '\n')
    await delay(20)
    assert.ok(events.includes('two'), 'throwing handler blocked sibling handlers or later lines')
    assert.ok(logs.some(line => line.includes('[zcode:dispatch]')), 'throwing handler was silently swallowed')
  } finally {
    console.error = origErr
  }
  child.emit('close', 0, null)
  await exit
  console.log('✓ zcode handler exception isolated from JSON parse and sibling listeners')
}

async function watchRpcExitDirect() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null
  })
  const calls = []
  const cancel = rpcDrainMod.watchRpcExit(child, info => calls.push(info))
  child.exitCode = 0
  child.emit('exit', 0, null)
  cancel()
  child.emit('close', 0, null)
  child.emit('error', new Error('after-cancel'))
  await delay(50)
  assert.equal(calls.length, 0, 'watchRpcExit fired after cancel()')

  const child2 = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null
  })
  const calls2 = []
  rpcDrainMod.watchRpcExit(child2, info => calls2.push(info))
  child2.exitCode = 0
  child2.emit('exit', 0, null)
  child2.emit('error', new Error('mid-drain'))
  child2.emit('close', 0, null)
  assert.equal(calls2.length, 1)
  assert.equal(calls2[0].code, 0)
  assert.equal(calls2[0].drainTimedOut, false)
  assert.equal(calls2[0].error?.message, 'mid-drain')
  console.log('✓ watchRpcExit direct cancel & error-after-exit checks')
}

async function staleResponse(name) {
  const { conn, child, frame, events, reply, exit } = await open(name)
  const send = row => child.stdout.write(JSON.stringify(row) + '\n')
  send(frame)
  assert.equal((await reply).value, word)
  const next = conn.request('probe')
  send({ ...frame, data: 'old', result: 'old' })
  if (name === 'pi') {
    send({ type: 'response', command: 'probe', data: 'new' })
    assert.equal((await next).data, 'new')
  } else {
    send({ id: 2, result: 'new' })
    assert.equal(await next, 'new')
    assert.deepEqual(events, [])
  }
  child.emit('close', 0, null)
  await exit
  console.log('✓', name, 'stale reply cannot settle next request')
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(adapters)
const guard = setTimeout(() => { throw new Error('RPC drain did not settle within 8s') }, 8000)
try {
  if (names.includes('codex')) await codexEarlyTermination()
  const checks = names.flatMap(name => [
    check(name, false),
    check(name, true),
    singleStreamEnd(name, 'stderr-first'),
    singleStreamEnd(name, 'stdout-first-stderr-drains'),
    singleStreamEnd(name, 'stdout-first-stderr-hangs'),
    exitStopsMonitorAndPausesTimers(name),
    noDoubleSettle(name)
  ])
  for (const name of ['dsh', 'zcode', 'pi']) if (names.includes(name)) checks.push(brokenStdin(name))
  if (names.includes('zcode')) checks.push(zcodeDispatchIsolation())
  for (const name of ['zcode', 'pi']) if (names.includes(name)) checks.push(staleResponse(name))
  checks.push(watchRpcExitDirect())
  const results = await Promise.allSettled(checks)
  const failures = results.filter(r => r.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(r => r.reason), 'RPC drain regression')
} finally {
  clearTimeout(guard)
}

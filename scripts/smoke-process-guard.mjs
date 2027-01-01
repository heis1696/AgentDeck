#!/usr/bin/env node
/**
 * 进程守护冒烟：真实 Job Object 的超限拦截、宿主崩溃后的整树清理、辅助进程退出不误杀，
 * 以及内存紧张时的派单暂停和异常退出记录。
 * 分配由小额度和显式迭代上限约束。
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-smoke-guard-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (check, ms, what) => {
  const end = Date.now() + ms
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(100) }
  throw new Error(`等待超时：${what}`)
}
const bundle = async (entry, name) => {
  const outfile = path.join(work, name)
  await build({ entryPoints: [path.join(root, entry)], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error' })
  return pathToFileURL(outfile).href
}
const leftovers = new Set()

try {
  const guardUrl = await bundle('src/main/platform/process-guard.ts', 'guard.mjs')
  const { applyTaskMemoryBudget, isTight, memoryLimits } = await import(guardUrl)
  const GB = 1024 ** 3
  const MiB = 1024 ** 2
  const budget = (processMiB, treeMiB) => ({ processGiB: processMiB / 1024, treeGiB: treeMiB / 1024 })
  const expectRejected = (result, reason) => {
    assert.equal(result.ok, false)
    assert.equal(result.updated, 0)
    assert.match(result.error, reason)
  }

  console.log('[1] 上限与紧张判定')
  assert.equal(memoryLimits(32 * GB).processBytes, 16 * GB)
  assert.equal(memoryLimits(32 * GB).treeBytes, 24 * GB)
  assert.equal(memoryLimits(8 * GB).processBytes, 6 * GB, '小内存机器保底')
  const at = (free) => ({ commitLimit: 100 * GB, commitUsed: (100 - free) * GB, physicalFree: 0 })
  assert.equal(isTight(at(5), false), false)
  assert.equal(isTight(at(3), false), true)
  assert.equal(isTight(at(5), true), true, '恢复阈值高于进入阈值')
  assert.equal(isTight(at(7), true), false)
  expectRejected(await applyTaskMemoryBudget('', budget(128, 192)), /无效/)
  expectRejected(await applyTaskMemoryBudget('demo', budget(192, 128)), /无效/)
  expectRejected(await applyTaskMemoryBudget('demo', budget(128, 192)), process.platform === 'win32' ? /未启动/ : /不支持/)

  if (process.platform === 'win32') {
    // 宿主独立成进程才能验证「宿主崩溃」。通过与实际宿主相同的配置入口限制测试用量。
    const host = path.join(work, 'host.mjs')
    const cli = path.join(work, 'cli.mjs')
    const budgetCli = path.join(work, 'budget-cli.mjs')
    fs.writeFileSync(host, `
import childProcess, { spawn } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createInterface } from 'node:readline'
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = process.argv[2]
const roots = new Map()
let helperInput
if (mode === 'budgets') {
  const originalSpawn = spawn
  childProcess.spawn = (file, ...args) => {
    const child = originalSpawn(file, ...args)
    if (file === 'powershell.exe') {
      helperInput = child.stdin
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (/^updated \\d+ error expired$/.test(line)) say({ expired: true })
      })
    }
    return child
  }
  syncBuiltinESMExports()
}
const { applyTaskMemoryBudget, effectiveMemoryBudget, startProcessGuard, guardProcess, memorySample } = await import(${JSON.stringify(guardUrl)})
startProcessGuard({ onLimit: (hit) => say({ limit: hit }), onError: (error) => say({ error }) }, {
  budgets: {
    global: () => mode === 'budgets' ? ${JSON.stringify(budget(144, 272))} : ${JSON.stringify(budget(300, 900))},
    task: (id) => id === 'task b' ? ${JSON.stringify(budget(112, 240))} : undefined
  }
})
if (mode === 'budgets') {
  for (const [name, task] of [['a', 'task a'], ['a-extra', 'task a'], ['b', 'task b'], ['shared']]) {
    const child = spawn(process.execPath, [${JSON.stringify(budgetCli)}, name], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true })
    guardProcess(child, name, task)
    roots.set(name, child)
    say({ root: name, cli: child.pid, effective: effectiveMemoryBudget(task) })
  }
} else {
  const child = spawn(process.execPath, [${JSON.stringify(cli)}, mode], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
  guardProcess(child, 'demo', 'demo')
  child.stdout.pipe(process.stdout, { end: false })
}
process.on('message', async (request) => {
  if (request.exitRoot) { roots.get(request.exitRoot).send('exit'); return }
  if (request.killHelper) process.kill(request.killHelper, 'SIGKILL')
  if (request.stallHelper) helperInput.cork()
  try {
    say({ response: request.id, result: await applyTaskMemoryBudget(request.task, request.budget) })
  } finally {
    if (request.stallHelper) helperInput.uncork()
  }
})
const timer = setInterval(() => { if (memorySample()) { clearInterval(timer); say({ sample: memorySample() }) } }, 50)
setInterval(() => {}, 1000)
`)
    fs.writeFileSync(budgetCli, `
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const [name, probe] = process.argv.slice(2)
if (probe) {
  const marker = (op) => join(import.meta.dirname, name + '-' + op)
  const held = []
  say({ probe: name, grandchild: process.pid })
  const timer = setInterval(() => {
    if (existsSync(marker('exit'))) process.exit(0)
    if (held.length || !existsSync(marker('allocate'))) return
    try {
      for (let i = 0; i < 21; i++) held.push(Buffer.alloc(8 * 1024 ** 2, 1))
    } catch (error) {
      if (error.code !== 'ERR_MEMORY_ALLOCATION_FAILED') throw error
      process.exitCode = 1
      clearInterval(timer)
      clearTimeout(fallback)
      say({ allocationFailed: name, mib: held.length * 8 })
      return
    }
    say({ allocated: name, mib: held.length * 8 })
  }, 50)
  const fallback = setTimeout(() => { clearInterval(timer); process.exit(0) }, 60_000)
} else {
  const probes = name === 'a' ? ['a1', 'a2'] : name === 'a-extra' ? [] : [name]
  for (const id of probes) {
    const child = spawn(process.execPath, [import.meta.filename, id, 'probe'], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true
    })
    child.unref()
  }
  process.on('message', (cmd) => { if (cmd === 'exit') process.exit(0) })
}
`)
    // cli → 孙进程：hog 逐步吃内存；idle 只是活着
    fs.writeFileSync(cli, `
import { spawn } from 'node:child_process'
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = process.argv[2]
const run = () => {
  const code = mode === 'hog'
    ? 'const a=[];setInterval(()=>{ if(a.length>=18) process.exit(0); a.push(Buffer.alloc(20*1024*1024,1)) },20)'
    : 'setInterval(()=>{},1000)'
  const g = spawn(process.execPath, ['-e', code], { stdio: 'ignore', windowsHide: true, detached: mode !== 'hog' })
  if (mode === 'orphan') g.unref()
  say({ cli: process.pid, grandchild: g.pid })
  g.on('exit', (code) => say({ grandchildExit: code }))
}
// idle 立即起孙进程：覆盖辅助进程就绪前已存在的后代
if (mode === 'idle') run(); else if (mode === 'hog') setTimeout(run, 4000)
if (mode === 'orphan') { run(); setTimeout(() => process.exit(0), 2500) } else setInterval(() => {}, 1000)
`)
    let requestId = 0
    const startHost = (mode) => {
      const child = spawn(process.execPath, [host, mode], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'], windowsHide: true })
      const seen = []
      let buffer = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop()
        for (const line of lines) {
          const item = JSON.parse(line)
          for (const pid of [item.cli, item.grandchild]) if (pid) leftovers.add(pid)
          seen.push(item)
        }
      })
      leftovers.add(child.pid)
      const apply = async (task, value, options) => {
        const id = ++requestId
        child.send({ id, task, budget: value, ...options })
        return (await until(() => seen.find((item) => item.response === id), 15_000, `调额结果 ${task}`)).result
      }
      return { child, find: (key) => seen.find((item) => key in item), seen, apply }
    }
    const helperOf = (pid) => Number(execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid} AND Name='powershell.exe'").ProcessId`], { encoding: 'utf8' }).trim())

    console.log('[2] 孙进程超限：只有它失败，CLI 与宿主不受影响')
    const hog = startHost('hog')
    const limit = (await until(() => hog.find('limit'), 30_000, '超限上报')).limit
    const exit = await until(() => hog.find('grandchildExit'), 15_000, '孙进程退出')
    const ids = hog.find('cli')
    assert.equal(limit.scope, 'process')
    assert.equal(limit.label, 'demo')
    assert.equal(limit.pid, ids.grandchild, '上报的是失控进程')
    assert.notEqual(exit.grandchildExit, 0, '分配失败而非正常跑完')
    assert.ok(alive(ids.cli), 'CLI 仍在运行')
    assert.equal(hog.seen.filter((item) => item.limit).length, 1, '每棵树只报一次')
    assert.ok(hog.find('sample').sample.commitLimit > 0, '能读到系统内存')
    hog.child.kill('SIGKILL')

    console.log('[3] 宿主崩溃：脱离的后代一并清理')
    const crash = startHost('idle')
    await until(() => crash.find('sample') && crash.find('cli'), 30_000, '守护就绪')
    await sleep(1500)
    const tree = crash.find('cli')
    assert.ok(alive(tree.cli) && alive(tree.grandchild))
    crash.child.kill('SIGKILL')
    await until(() => !alive(tree.cli) && !alive(tree.grandchild), 5_000, '整树清理')

    console.log('[4] 辅助进程退出：任务不受影响，宿主结束时仍会清理')
    const lost = startHost('idle')
    await until(() => lost.find('sample') && lost.find('cli'), 30_000, '守护就绪')
    await sleep(1500)
    const kept = lost.find('cli')
    expectRejected(await lost.apply('demo', budget(384, 900), { killHelper: helperOf(lost.child.pid) }), /辅助进程/)
    await until(() => lost.find('error'), 5_000, '上报守护退出')
    await sleep(500)
    assert.ok(alive(kept.cli) && alive(kept.grandchild), '任务未被误杀')
    lost.child.kill('SIGKILL')
    await until(() => !alive(kept.cli) && !alive(kept.grandchild), 5_000, '整树清理')

    console.log('[4b] CLI 先退出：后代不被误杀，宿主结束时仍会清理')
    const orphan = startHost('orphan')
    await until(() => orphan.find('cli'), 10_000, 'CLI 启动')
    const ids2 = orphan.find('cli')
    await until(() => !alive(ids2.cli), 10_000, 'CLI 退出')
    await sleep(5000) // 覆盖两轮回收
    assert.ok(alive(ids2.grandchild), '仍在运行的后代未被回收误杀')
    orphan.child.kill('SIGKILL')
    await until(() => !alive(ids2.grandchild), 5_000, '后代清理')

    console.log('[4c] 同宿主审批调额，保留退出根 PID，隔离其他任务与共享进程')
    const budgets = startHost('budgets')
    const row = (key, name) => budgets.seen.find((item) => item[key] === name)
    const getRow = (key, name) => until(() => row(key, name), 15_000, `${key} ${name}`)
    const a = await getRow('root', 'a')
    const aExtra = await getRow('root', 'a-extra')
    const b = await getRow('root', 'b')
    const shared = await getRow('root', 'shared')
    const a1 = await getRow('probe', 'a1')
    const a2 = await getRow('probe', 'a2')
    const bProbe = await getRow('probe', 'b')
    const sharedProbe = await getRow('probe', 'shared')
    assert.deepEqual(a.effective, budget(144, 272))
    assert.deepEqual(b.effective, budget(112, 240))
    await until(() => budgets.find('sample'), 30_000, '内存采样')
    // 确认两个 Job 都已登记，再令其中一个根进程先退出。
    assert.deepEqual(await budgets.apply('task a', budget(144, 272)), { ok: true, updated: 2 })
    budgets.child.send({ exitRoot: 'a' })
    await until(() => !alive(a.cli), 5_000, '任务 A 根退出')
    await sleep(2200) // 至少一轮 Job 回收，仍有两个存活后代
    assert.ok(alive(a1.grandchild) && alive(a2.grandchild))
    expectRejected(await budgets.apply('shared', budget(240, 320)), /没有活跃/)
    expectRejected(await budgets.apply('task b', budget(320, 240)), /无效/)
    assert.deepEqual(await budgets.apply('task a', budget(240, 320)), { ok: true, updated: 2 })
    const mark = (name, op) => fs.writeFileSync(path.join(work, `${name}-${op}`), '')
    const hitFor = (pid) => until(() => budgets.seen.find(({ limit }) => limit?.pid === pid)?.limit, 10_000, `触顶 PID ${pid}`)
    const expectedHit = (label, taskId, rootPid, pid, scope, processMiB, treeMiB) => ({
      label, ...(taskId ? { taskId } : {}), rootPid, pid, scope,
      limits: { processBytes: processMiB * MiB, treeBytes: treeMiB * MiB }
    })
    mark('a1', 'allocate')
    assert.equal((await getRow('allocated', 'a1')).mib, 168, '实际分配超过原单进程额度')
    mark('a2', 'allocate')
    assert.deepEqual(await hitFor(a2.grandchild), expectedHit('a', 'task a', a.cli, a2.grandchild, 'tree', 240, 320))
    assert.ok((await getRow('allocationFailed', 'a2')).mib < 168)
    await until(() => !alive(a2.grandchild), 5_000, '任务 A 整树触顶的进程退出')
    mark('a1', 'exit')
    budgets.child.send({ exitRoot: 'a-extra' })
    await until(() => !alive(a1.grandchild) && !alive(aExtra.cli), 5_000, '任务 A 作业清空')
    expectRejected(await budgets.apply('task a', budget(240, 320)), /没有活跃/)

    // 请求超时以后才送到真实 helper，原任务额度必须继续生效。
    expectRejected(await budgets.apply('task b', budget(240, 320), { stallHelper: true }), /超时/)
    await until(() => budgets.find('expired'), 5_000, 'helper 拒绝过期调额')
    mark('b', 'allocate')
    assert.deepEqual(await hitFor(bProbe.grandchild), expectedHit('b', 'task b', b.cli, bProbe.grandchild, 'process', 112, 240))
    assert.ok((await getRow('allocationFailed', 'b')).mib < 168)
    mark('shared', 'allocate')
    assert.deepEqual(await hitFor(sharedProbe.grandchild), expectedHit('shared', undefined, shared.cli, sharedProbe.grandchild, 'process', 144, 272))
    assert.ok((await getRow('allocationFailed', 'shared')).mib < 168)
    assert.equal(budgets.seen.some(({ allocated }) => allocated === 'b' || allocated === 'shared'), false)
    budgets.child.kill('SIGKILL')
    await until(() => !alive(b.cli) && !alive(shared.cli) && !alive(bProbe.grandchild) && !alive(sharedProbe.grandchild), 5_000, '隔离 Job 清理')
    console.log('[4c] A 两个 Job 已更新，分配 168 MiB 成功，320 MiB 整树额度触顶；B 和共享 Job 仍按各自原额度拦截')
  } else console.log('[skip] Job Object 用例只在 Windows 运行')

  console.log('[5] 内存告急时暂停派单，空闲时仍放行')
  const { Scheduler } = await import(await bundle('src/main/scheduler.ts', 'scheduler.mjs'))
  const tasks = ['a', 'b'].map((id, index) => ({ id, status: 'queued', createdAt: index, agentId: id }))
  let tight = true
  const finish = {}
  const started = []
  const scheduler = new Scheduler(() => tasks, () => ({ concurrency: 4 }), (id) => {
    started.push(id)
    tasks.find((task) => task.id === id).status = 'running'
    return new Promise((resolve) => { finish[id] = () => { tasks.find((task) => task.id === id).status = 'done'; resolve() } })
  }, undefined, () => tight)
  scheduler.enqueue()
  assert.deepEqual(started, ['a'], '空闲时放行一个，其余等待')
  tight = false
  scheduler.enqueue()
  assert.deepEqual(started, ['a', 'b'], '内存回落后继续')
  finish.a(); finish.b()

  console.log('[6] 异常退出记录')
  const { openRunJournal } = await import(await bundle('src/main/run-journal.ts', 'journal.mjs'))
  const entries = () => fs.existsSync(path.join(work, 'diagnostics.jsonl'))
    ? fs.readFileSync(path.join(work, 'diagnostics.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
  const memory = at(1)
  openRunJournal(work, '1.0.0', () => memory).close()
  openRunJournal(work, '1.0.0', () => memory) // 不关闭 = 异常退出
  assert.equal(entries().length, 0, '正常退出不留记录')
  const next = openRunJournal(work, '1.0.1', () => undefined)
  const [abnormal] = entries()
  assert.equal(abnormal.kind, 'abnormal-exit')
  assert.equal(abnormal.cause, 'unknown')
  assert.deepEqual(abnormal.previous.memory, memory, '带出退出前最后的内存读数')
  next.close()
  const state = path.join(work, 'run-state.json')
  fs.writeFileSync(state, JSON.stringify({ pid: 1, version: '1.0.1', startedAt: 0, seenAt: 1 }))
  openRunJournal(work, '1.0.2', () => undefined).close()
  assert.equal(entries().at(-1).cause, 'system-restart', '关机单独标出')
  assert.equal(fs.existsSync(state), false)

  console.log('smoke-process-guard 通过')
} finally {
  for (const pid of leftovers) { try { process.kill(pid, 'SIGKILL') } catch {} }
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
process.exit(0)

#!/usr/bin/env node
/**
 * 进程守护冒烟：真实 Job Object 的超限拦截、宿主崩溃后的整树清理、辅助进程退出不误杀，
 * 以及内存紧张时的派单暂停和异常退出记录。
 * 超限用例把上限压到 300MB，不会给系统造成内存压力。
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
  const { isTight, memoryLimits } = await import(guardUrl)
  const GB = 1024 ** 3

  console.log('[1] 上限与紧张判定')
  assert.equal(memoryLimits(32 * GB).processBytes, 16 * GB)
  assert.equal(memoryLimits(32 * GB).treeBytes, 24 * GB)
  assert.equal(memoryLimits(8 * GB).processBytes, 6 * GB, '小内存机器保底')
  const at = (free) => ({ commitLimit: 100 * GB, commitUsed: (100 - free) * GB, physicalFree: 0 })
  assert.equal(isTight(at(5), false), false)
  assert.equal(isTight(at(3), false), true)
  assert.equal(isTight(at(5), true), true, '恢复阈值高于进入阈值')
  assert.equal(isTight(at(7), true), false)

  if (process.platform === 'win32') {
    // 宿主独立成进程才能验证「宿主崩溃」。300MB 上限通过改写打包产物注入，不为测试开后门。
    const small = path.join(work, 'guard-small.mjs')
    const source = fs.readFileSync(path.join(work, 'guard.mjs'), 'utf8')
    const patched = source.replace('limits = memoryLimits()', 'limits = { processBytes: 300 * 1024 * 1024, treeBytes: 900 * 1024 * 1024 }')
    assert.notEqual(patched, source, '注入测试上限')
    fs.writeFileSync(small, patched)
    const host = path.join(work, 'host.mjs')
    fs.writeFileSync(host, `
import { spawn } from 'node:child_process'
import { startProcessGuard, guardProcess, memorySample } from ${JSON.stringify(pathToFileURL(small).href)}
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
startProcessGuard({ onLimit: (hit) => say({ limit: hit }), onError: (error) => say({ error }) })
const child = spawn(process.execPath, [${JSON.stringify(path.join(work, 'cli.mjs'))}, process.argv[2]], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
guardProcess(child, 'demo')
child.stdout.pipe(process.stdout, { end: false })
const timer = setInterval(() => { if (memorySample()) { clearInterval(timer); say({ sample: memorySample() }) } }, 50)
setInterval(() => {}, 1000)
`)
    // cli → 孙进程：hog 逐步吃内存；idle 只是活着
    fs.writeFileSync(path.join(work, 'cli.mjs'), `
import { spawn } from 'node:child_process'
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const mode = process.argv[2]
const run = () => {
  const code = mode === 'hog'
    ? 'const a=[];setInterval(()=>{ if(a.length>60) process.exit(0); a.push(Buffer.alloc(20*1024*1024,1)) },20)'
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
    const startHost = (mode) => {
      const child = spawn(process.execPath, [host, mode], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true })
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
      return { child, find: (key) => seen.find((item) => key in item), seen }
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
    process.kill(helperOf(lost.child.pid), 'SIGKILL')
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

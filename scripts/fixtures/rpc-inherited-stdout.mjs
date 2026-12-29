// Windows Job 内的真实管道。CLI 退出后，孙进程仍持有 stdout 写端。
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const [, , role, mode] = process.argv
const release = mode + '.release'
const attempted = mode + '.attempted'
const frame = JSON.stringify({ text: '尾帧🌍' })
const guard = setTimeout(() => { throw new Error('inherited stdout fixture timed out') }, 15000)
guard.unref()
if (role === 'holder') {
  process.stdout.on('error', () => {}) // 超时后读端已经关闭
  process.stderr.on('error', () => {})
  if (mode === 'stderr-hold') {
    process.stderr.write('stderr-ready\n', () => fs.writeFileSync(mode + '.ready', 'ready'))
    while (!fs.existsSync(release)) await delay(10)
    process.stderr.write('late-stderr\n', () => fs.writeFileSync(attempted, 'done'))
  } else {
    process.stdout.write('{"ready":true}\n', () => fs.writeFileSync(mode + '.ready', 'ready'))
    while (!fs.existsSync(release)) await delay(10)
    process.stdout.write(frame + '\n', () => fs.writeFileSync(attempted, 'done'))
  }
} else if (role === 'cli') {
  // 脱离 Node 的父进程退出清理，外层不可逃逸的 Windows Job 仍负责兜底回收。
  const stdio = mode === 'stderr-hold' ? ['ignore', 'ignore', 'inherit'] : ['ignore', 'inherit', 'inherit']
  const holder = spawn(process.execPath, [import.meta.filename, 'holder', mode], {
    detached: true, windowsHide: true, stdio
  })
  holder.unref()
  while (!fs.existsSync(mode + '.ready')) await delay(10)
  if (mode === 'stderr-hold') {
    // 孙进程只占 stderr，CLI 自己写无换行尾帧后立刻退出
    await new Promise((resolve) => process.stdout.write(frame, resolve))
  }
} else {
  const { runCliJsonl } = await import(pathToFileURL(role).href)
  for (const scenario of ['tail', 'timeout', 'stderr-hold']) {
    const lines = []
    const runner = runCliJsonl({
      command: process.execPath, prefixArgs: [], args: [import.meta.filename, 'cli', scenario],
      cwd: process.cwd(), idleTimeoutMs: 10000, onLine: row => lines.push(row)
    })
    let exitAt
    runner.child.once('exit', () => {
      exitAt = performance.now()
      if (scenario === 'tail') fs.writeFileSync(scenario + '.release', 'send')
    })
    const result = await runner.exited
    const elapsed = performance.now() - exitAt
    assert.equal(result.code, 0)
    assert.equal(result.drainTimedOut, scenario !== 'tail')
    if (scenario === 'stderr-hold') {
      assert.ok(elapsed >= 900 && elapsed < 4000, 'unexpected stderr-hold drain delay ' + elapsed)
      assert.equal(result.stderrTail.includes('stderr-ready'), true, 'stderr before timeout was not captured')
      fs.writeFileSync(scenario + '.release', 'late')
      while (!fs.existsSync(scenario + '.attempted')) await delay(10)
      assert.deepEqual(lines, [JSON.parse(frame)])
      console.log(scenario, Math.round(elapsed), 'ms')
      continue
    }
    assert.equal(lines[0]?.ready, true, 'grandchild did not acquire stdout')
    if (scenario === 'timeout') {
      assert.ok(elapsed >= 900 && elapsed < 4000, 'unexpected drain delay ' + elapsed)
      fs.writeFileSync(scenario + '.release', 'late')
    }
    while (!fs.existsSync(scenario + '.attempted')) await delay(10)
    assert.deepEqual(lines, scenario === 'tail' ? [{ ready: true }, JSON.parse(frame)] : [{ ready: true }])
    console.log(scenario, Math.round(elapsed), 'ms')
  }
}

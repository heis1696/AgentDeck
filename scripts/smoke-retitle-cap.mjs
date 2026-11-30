// An old queued task must finish without a hidden title request, even after a manual rename.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-retitle-'))

const outfile = path.join(root, 'out', 'smoke-retitle-runner.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/runner.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskRunner } = await import(pathToFileURL(outfile).href)
await build({
  entryPoints: [path.join(root, 'src/main/store.ts')],
  outfile: path.join(root, 'out', 'smoke-retitle-store.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskStore } = await import(pathToFileURL(path.join(root, 'out', 'smoke-retitle-store.cjs')).href)

const tasksDir = path.join(tmp, 'tasks')
fs.mkdirSync(tasksDir)
const legacy = { id: 't_legacy', status: 'queued', backend: 'fake', prompt: '修复登录超时', title: '修复登录超时', titleAuto: true, workdir: '', createdAt: 1, eventCount: 0 }
fs.writeFileSync(path.join(tasksDir, 'tasks.json'), JSON.stringify([legacy]))
const store = new TaskStore(tmp)
let firstTurn, starts = 0, sends = 0
const backend = {
  id: 'fake',
  async start({ events, turn }) {
    starts++
    firstTurn = { events, turn }
    return { sessionId: 'sess_title_test', turnScoped: true,
      async send() { sends++; throw new Error('Unexpected follow-up') }, async stop() {}, async close() {} }
  }
}
const runner = new TaskRunner(store, new Map([[backend.id, backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
async function waitFor(check, message) {
  for (let i = 0; i < 300; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail(message)
}
try {
  const task = store.get(legacy.id)
  assert.equal(task.title, legacy.title)
  assert.equal(task.titleAuto, undefined)
  runner.enqueue(task)
  await waitFor(() => firstTurn && store.get(task.id)?.sessionId, 'Task failed to start')
  store.update(task.id, { title: '登录请求超时' })
  firstTurn.events.onEvent({ kind: 'final', ts: Date.now(), text: '已修复超时' }, firstTurn.turn)
  firstTurn.events.onTurnEnd({ ok: true, response: '已修复超时' }, firstTurn.turn)
  await waitFor(() => store.get(task.id)?.status === 'done', 'Task failed to finish')
  const saved = store.get(task.id)
  assert.equal(saved.title, '登录请求超时')
  assert.equal(saved.result, '已修复超时')
  assert.equal(starts, 1)
  assert.equal(sends, 0)
  console.log('PASS: legacy task finishes in one work turn and preserves its manually edited title')
} finally {
  await runner.shutdown()
  store.flush()
  fs.rmSync(tmp, { recursive: true, force: true })
}

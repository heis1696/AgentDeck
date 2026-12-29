// 同一轮比较 20 次工具启停、Issue 推送和多窗口订阅刷新。字节数为 JSON UTF-8 估算。
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { act, createElement as h } from 'react'
import assert from 'node:assert/strict'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-refresh-'))
const metrics = { full: 0, narrow: 0, bytes: 0, summary: 0, issue: 0, runs: 0, comments: 0, lists: 0, broadcasts: 0, subscriptionBytes: 0, fetch: 0 }
const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' })
globalThis.window = dom.window
globalThis.document = window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { createRoot } = await import('react-dom/client')
const root = createRoot(document.getElementById('root'))
const size = value => Buffer.byteLength(JSON.stringify(value))
const issue = { id: 'iss_t', taskId: 't', updatedAt: 1 }
const run = { id: 'run', taskId: 't', issueId: issue.id, startedAt: 1 }
let sendTask, sendIssue
const sub = fn => cb => { fn(cb); return () => {} }
window.agentdeck = {
  tasks: { onUpdated: sub(cb => sendTask = cb), onDeleted: sub(() => {}), list: async () => [] },
  issues: { get: async () => { metrics.issue++; return issue }, runs: async () => { metrics.runs++; return [run] },
    comments: async () => { metrics.comments++; return [] }, onUpdated: sub(cb => sendIssue = cb) },
  analytics: { summary: async () => { metrics.summary++; return { generatedAt: Date.now(), totals: { runs: 0, failed: 0 }, byDay: [], byBackend: [], byAgent: [], errors: [] } } }
}
const sends = []
const handlers = new Map()
globalThis.testElectron = { ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
  BrowserWindow: { getAllWindows: () => [1,2].map(() => ({ isDestroyed: () => false, webContents: { send: (name, args) => {
    metrics.broadcasts++; metrics.subscriptionBytes += size(args); sends.push(args)
  } } })) } }
try {
  const outfile = path.resolve('out/smoke-refresh-load.cjs')
  await build({ stdin: { resolveDir: process.cwd(), contents: [
    "export { TaskRunner } from './src/main/runner'",
    "export { TaskStore } from './src/main/store'",
    "export { SubscriptionManager } from './src/main/subscriptions/manager'",
    "export { registerSubscriptionsIpc } from './src/main/ipc/subscriptions'",
    "export { UsageView } from './src/renderer/src/components/UsageView'",
    "export { useIssueDetails } from './src/renderer/src/hooks/useIssueDetails'"
  ].join('\n') }, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', outfile,
  external: ['react', 'react-dom', 'lucide-react'], plugins: [{ name: 'stub', setup(b) {
    b.onResolve({filter: /^electron$/}, () => ({path: 'electron', namespace: 'stub'}))
    b.onLoad({filter: /.*/, namespace: 'stub'}, () => ({ contents: 'module.exports = globalThis.testElectron' }))
  } }] })
  const { TaskRunner, TaskStore, SubscriptionManager, registerSubscriptionsIpc, UsageView, useIssueDetails } = createRequire(import.meta.url)(outfile)
  function Page({ tick }) {
    useIssueDetails(issue.id, String(tick))
    return h(UsageView)
  }
  await act(async () => root.render(h(Page, {tick: 0})))
  const store = new TaskStore(dir)
  const task = store.create({ title: 'Refresh', prompt: 'a'.repeat(8192), workdir: 'D:/bench', backend: 'fake' })
  store.update(task.id, { runId: 'run', status: 'running' })
  const runner = new TaskRunner(store, new Map(), () => ({ concurrency: 1, mode: 'prompt', notify: false }), undefined, {
    send: (name, payload) => {
      if (name === 'task:updated') { metrics.full++; sendTask(payload) }
      else if (name === 'task:runtime-status') metrics.narrow++
      else return
      metrics.bytes += size(payload)
    }
  })
  runner.kernel.claimOf = () => ({runId: 'run'})
  for (let i = 1; i <= 20; i++) {
    await act(async () => {
      const tool = { toolId: 'tool' + i, name: 'read', runId: 'run' }
      runner.runtimeStatus.noteToolStart(task.id, tool)
      await Promise.resolve()
      runner.runtimeStatus.noteToolEnd(task.id, tool)
      await Promise.resolve()
      sendIssue({taskId: 't', issueId: issue.id, issue: {...issue, updatedAt: i + 1}, run, commentsVersion: '0', revision: i})
      root.render(h(Page, {tick: i}))
    })
  }
  await act(async () => delay(1300))
  runner.runtimeStatus.dispose()
  const manager = new SubscriptionManager({storageDir: dir, homedir: dir, fetchFn: async () => {
    metrics.fetch++
    return Response.json({ balance_infos: [{ currency: 'CNY', total_balance: '9' }] })
  }})
  for (let i = 0; i < 4; i++) manager.addManualToken({provider: 'deepseek', label: 'fake' + i, token: 'fixture-' + i})
  const interval = globalThis.setInterval
  let tick
  try {
    globalThis.setInterval = (callback, ms) => {
      assert.equal(ms, 30 * 60_000)
      tick = callback
      return { unref() {} }
    }
    registerSubscriptionsIpc({ subscriptions: manager })
  } finally {
    globalThis.setInterval = interval
  }
  const list = manager.list.bind(manager)
  manager.list = () => { metrics.lists++; return list() }
  tick()
  const accounts = await handlers.get('subscriptions:refresh-quota')({})
  await delay(30)
  assert.equal(accounts.filter(a => a.status === 'ok').length, 4)
  // 改造前同一夹具完整任务 41 条，391875 字节，三项详情查询各 41 次。
  assert.deepEqual([metrics.full, metrics.narrow], [0, 40])
  assert.ok(metrics.bytes > 0 && metrics.bytes < 8192 * 20, '窄推送不得携带提示词等任务正文')
  assert.deepEqual([metrics.summary, metrics.issue, metrics.runs, metrics.comments], [1, 1, 1, 1])
  assert.deepEqual([metrics.fetch, metrics.broadcasts, metrics.lists], [4, 2, 0])
  assert.strictEqual(sends[0], sends[1], '两窗口复用同一份视图')
  assert.deepEqual(sends[0].accounts, accounts)
  assert.deepEqual(manager.accountsForAutomation({ model: 'test', presetId: 'p' }, [{ id: 'p', apiKey: 'fixture-2' }]), [accounts[2]])
  assert.deepEqual(manager.accountsForAutomation({ model: 'test', presetId: 'p' }, [{ id: 'p', apiKey: 'unrelated' }]), [])
  manager.dispose()
  console.log(JSON.stringify(metrics))
  await act(async () => root.unmount())
} finally {
  dom.window.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)

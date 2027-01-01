// Real runner binding, task store, permission broker and rendered user decisions. No external CLI or model.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

const root = path.resolve(import.meta.dirname, '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-budget-'))
const outfile = path.join(root, 'out', 'smoke-memory-approval.cjs')
await build({
  stdin: { resolveDir: root, contents: [
    "export { TaskStore } from './src/main/store'",
    "export { TaskRunner } from './src/main/runner'",
    "export { startProcessGuard, guardProcess, registeredMemoryBudgets } from './src/main/platform/process-guard'",
    "export { PermissionPrompt } from './src/renderer/src/components/task/PermissionPrompt'",
    "export { act, createElement } from 'react'",
    "export { createRoot } from 'react-dom/client'"
  ].join('\n') },
  outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', jsx: 'automatic',
  external: ['electron', 'react', 'react-dom/client', 'react/jsx-runtime', 'lucide-react']
})
const dom = new JSDOM('<div id="test"></div>', { pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const { TaskRunner, TaskStore, PermissionPrompt, startProcessGuard, guardProcess, registeredMemoryBudgets,
  act, createElement, createRoot } = createRequire(import.meta.url)(outfile)
const store = new TaskStore(dir)
const backend = { id: 'codex', supportsResume: true, delegationTransport: 'mcp' }
const backends = new Map([[backend.id, backend]])
const team = [{ id: 'lead', name: 'Lead', backend: 'codex', subordinates: ['helper'] },
  { id: 'helper', name: 'Worker', backend: 'codex' }]
let timeout = 10000
const options = () => ({ mode: 'yolo', concurrency: 2, notify: false, permissionTimeoutMs: timeout })
const runner = new TaskRunner(store, backends, options, undefined, { memoryApprovalUI: true })
const headless = new TaskRunner(store, backends, options)
for (const r of [runner, headless]) r.attachTeam(() => team)
const make = (agentId, extras = {}, host = runner) => {
  const { id } = store.create({ backend: 'codex', title: agentId, agentId, prompt: 'work', workdir: '', ...extras })
  const runId = 'run_' + id
  const claim = { taskId: id, runId }
  store.update(id, { runId, status: 'running', sessionId: 'session_' + id })
  host.kernel.setClaim(id, claim)
  const binding = host.buildMcpRunBinding(id, claim, backend)
  return { id, runId, binding, call: binding.memoryBudget, role: binding.getContextSnapshot().roleKind }
}
const low = { processGiB: 0.5, treeGiB: 1 }
const mid = { processGiB: 0.625, treeGiB: 1.25 }
const high = { processGiB: 0.75, treeGiB: 1.5 }
const reason = '两路本地测试并发'
const request = (budget) => ({ action: 'request', ...budget, reason })
const decision = (id, result, approve = true) => ({ action: 'decide', childTaskId: id, requestId: result.requestId, approve })
const read = (item) => store.get(item.id).memoryBudget
const reply = (card, decision) => runner.resolvePermission({ brokerId: card.brokerId, requestToken: card.requestToken, decision })
async function answer(allow) {
  const pending = runner.pendingAllPermissions()
  assert.equal(pending.length, 1)
  const card = pending[0].request
  assert.equal(card.riskLevel, 'high')
  const mount = document.getElementById('test')
  const root = createRoot(mount)
  let result
  await act(async () => root.render(createElement(PermissionPrompt, { permission: card, onAnswer: d => { result = reply(card, d) } })))
  const visible = mount.querySelector('.permission-reason').textContent
  for (const part of ['单进程', '整树', 'GiB', reason, '耗尽', card.input.taskId]) assert(visible.includes(part))
  await act(async () => mount.querySelector(allow ? '[data-decision=allow]' : '[data-decision=deny]').click())
  await act(async () => root.unmount())
  assert.equal(result.ok, true)
  assert.equal(reply(card, { decision: 'allow', optionId: 'grant' }).ok, false)
}

let proc
try {
  const lead = make('lead', { memoryBudget: mid })
  assert.equal(lead.role, 'leader')
  const estimate = await lead.call({ action: 'estimate', ...high, reason })
  assert.equal(estimate.granted, false)
  assert.equal(estimate.fitsTask, false)
  assert.deepEqual(read(lead), mid)
  assert.equal(runner.pendingAllPermissions().length, 0)
  console.log('PASS estimate does not grant or open a permission')
  if (process.platform === 'win32') {
    const solo = make('lead', {}, headless)
    assert.equal((await solo.call(request(high))).ok, false)
    assert.equal(read(solo), undefined)
    const other = make('lead', { memoryBudget: high })
    const submit = async (budget) => {
      const worker = make('helper', { parentTaskId: lead.id, delegateSourceRunId: lead.runId })
      assert.equal(worker.role, 'worker')
      const result = await worker.call(request(budget))
      assert.equal(result.pending, true, JSON.stringify(result))
      const decide = decision(worker.id, result)
      assert.equal((await worker.call(decide)).ok, false)
      assert.equal((await lead.call(decide)).ok, false)
      assert.equal(read(worker), undefined)
      store.update(worker.id, { status: 'done' })
      assert.equal((await other.call(decide)).ok, false)
      assert.equal((await lead.call({ ...decide, requestId: 'fake' })).ok, false)
      return { worker, decide }
    }
    const denied = await submit(mid)
    assert.equal((await lead.call({ ...denied.decide, approve: false })).granted, false)
    assert.equal((await lead.call(denied.decide)).ok, false)
    assert.equal(read(denied.worker), undefined)
    const local = await submit(mid)
    const listing = await lead.call({ action: 'status' })
    assert.equal(listing.requests.length, 1)
    assert.equal(listing.requests[0].requestId, local.decide.requestId)
    const grant = await lead.call(local.decide)
    assert.equal(grant.granted, true, JSON.stringify(grant))
    assert.equal(grant.applied.ok, false)
    assert.equal(grant.applied.updated, 0)
    assert.deepEqual(read(local.worker), mid)
    assert.equal((await lead.call(local.decide)).ok, false)
    console.log('PASS headless denied, child pending, owner, forged ID, leader deny/grant, replay, no active Job')
    for (const patch of [{ delegateOwnerRunId: 'replaced' }, { status: 'cancelled' }, { runId: 'retry' }, { prompt: 'new scope' }, { expiresAt: Date.now() - 1 }]) {
      const { worker, decide } = await submit(mid)
      store.update(worker.id, patch.expiresAt ? { memoryBudgetRequest: { ...store.get(worker.id).memoryBudgetRequest, ...patch } } : patch)
      assert.equal((await lead.call(decide)).ok, false)
      assert.equal(read(worker), undefined)
    }
    const stale = await submit(high)
    const staleGrant = lead.call(stale.decide)
    assert.equal((await lead.call(stale.decide)).ok, false)
    store.update(stale.worker.id, { status: 'cancelled' })
    await answer(true)
    assert.equal((await staleGrant).ok, false)
    assert.equal(read(stale.worker), undefined)
    const escalated = await submit(high)
    const pending = lead.call(escalated.decide)
    await answer(true)
    assert.equal((await pending).granted, true)
    assert.deepEqual(read(escalated.worker), high)
    assert.deepEqual(read(lead), mid)
    assert.deepEqual(read(other), high)
    console.log('PASS changed run or scope, cancellation during approval, expiry, concurrent decision, scoped user escalation')
    const refused = lead.call(request(high))
    await answer(false)
    assert.equal((await refused).granted, false)
    timeout = 35
    assert.equal((await lead.call(request(high))).granted, false)
    timeout = 10000
    assert.deepEqual(read(lead), mid)
    const cancelled = other.call(request(high))
    store.update(other.id, { status: 'cancelled' })
    assert.equal(runner.pendingAllPermissions().length, 0)
    assert.equal((await cancelled).ok, false)
    console.log('PASS actual PermissionPrompt deny, broker timeout, root cancellation even in yolo mode')

    const endpoint = await runner.mcpServer.registerRun(lead.binding)
    const send = async (args, signal) => {
      const response = await fetch(endpoint.url, {
        method: 'POST', signal, headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'agentdeck_memory_budget', arguments: args } })
      })
      return JSON.parse((await response.json()).result.content[0].text)
    }
    const waitFor = async fn => {
      const end = Date.now() + 1500
      while (!fn() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 15))
      assert(fn(), 'permission card should follow the MCP request lifetime')
    }
    const cancel = new AbortController()
    const disconnected = send(request(high), cancel.signal)
    await waitFor(() => runner.pendingAllPermissions().length === 1)
    const staleCard = runner.pendingAllPermissions()[0].request
    cancel.abort()
    await assert.rejects(disconnected, { name: 'AbortError' })
    await waitFor(() => runner.pendingAllPermissions().length === 0)
    assert.equal(reply(staleCard, { decision: 'allow', optionId: 'grant' }).ok, false)
    assert.deepEqual(read(lead), mid)
    console.log('PASS HTTP disconnect invalidated the live approval card')
    const oldRun = send(request(high))
    await waitFor(() => runner.pendingAllPermissions().length === 1)
    await runner.mcpServer.rebindOrRegisterRun(lead.binding)
    assert.equal((await oldRun).ok, false)
    assert.equal(runner.pendingAllPermissions().length, 0)
    assert.deepEqual(read(lead), mid)
    console.log('PASS rebind cancelled pending user permission')
    // A batch is authenticated once. Its next call must not switch to the new run after an approval wait.
    const batch = fetch(endpoint.url, {
      method: 'POST', headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify([request(high), { action: 'estimate', ...high, reason }].map((args, id) => ({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'agentdeck_memory_budget', arguments: args }
      })))
    })
    await waitFor(() => runner.pendingAllPermissions().length === 1)
    await runner.mcpServer.rebindOrRegisterRun(lead.binding)
    const replies = await (await batch).json()
    assert.deepEqual(replies.map(item => JSON.parse(item.result.content[0].text).ok), [false, false],
      'an old batch must not record a fresh estimate after rebind')
    assert.equal(runner.pendingAllPermissions().length, 0)
    assert.deepEqual(read(lead), mid)
    console.log('PASS rebind invalidated the remaining calls in the original HTTP batch')
    let defaults = low
    startProcessGuard({}, { budgets: { global: () => defaults, task: id => store.get(id)?.memoryBudget } })
    proc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' })
    guardProcess(proc, 'smoke-budget', lead.id)
    assert.deepEqual(registeredMemoryBudgets(lead.id), [mid])
    defaults = high
    const status = await send({ action: 'status' })
    assert.deepEqual(status.registered, [mid])
    assert.deepEqual(status.global, high)
    assert.deepEqual(status.ceiling, mid)
    const approved = send(request(high))
    await waitFor(() => runner.pendingAllPermissions().length === 1)
    await answer(true)
    const active = await approved
    assert.equal(active.applied?.ok, true, JSON.stringify(active))
    assert.equal(active.applied.updated, 1)
    assert.deepEqual(registeredMemoryBudgets(lead.id), [high])
    assert.deepEqual(new TaskStore(dir, { recoverRunning: false }).get(lead.id).memoryBudget, high)
    assert.deepEqual(read(local.worker), mid)
    console.log('PASS user allow updated 1 Windows Job, persisted after reload, unrelated child unchanged')
  } else console.log('SKIP Windows Job and permissions on non-Windows host')
} finally {
  proc?.kill()
  await runner.shutdown()
  await headless.shutdown()
  dom.window.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
process.exit(0)

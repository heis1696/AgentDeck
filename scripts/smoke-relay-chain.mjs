import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// A local harness: all task state and events are in memory; no backend is launched.
const root = path.resolve(import.meta.dirname, '..')
const countArg = process.argv[2] ?? '1000'
const count = Number(countArg)
assert.ok(Number.isSafeInteger(count) && count > 0, 'usage: node scripts/smoke-relay-chain.mjs [positive handoff count]')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-chain-'))
const bundle = async (source, name) => {
  const outfile = path.join(tmp, name + '.cjs')
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
try {
  const [{ TaskService }, { createStageRelayHandler }, { handleContinue }, { createRelayHandlers }, { McpDelegationServer }, { relayChain, buildRelayArchive }, { evaluateRelayWatch }] = await Promise.all([
    bundle('src/main/task-service.ts', 'service'), bundle('src/main/host-assembly.ts', 'host'),
    bundle('src/main/runner/turn-completion/relay.ts', 'completion'), bundle('src/main/runner/mcp-binding/collab.ts', 'binding'),
    bundle('src/main/mcp-delegation-server.ts', 'mcp'), bundle('src/main/relay-archive.ts', 'archive'),
    bundle('src/main/relay-watch.ts', 'watch')
  ])
  class MemoryStore {
    tasks = new Map()
    events = new Map()
    serial = 0
    get(id) { return this.tasks.get(id) }
    list() { return [...this.tasks.values()] }
    create(fields) {
      const task = { id: `t_${++this.serial}`, status: 'queued', createdAt: Date.now(), eventCount: 0, ...fields }
      this.tasks.set(task.id, task)
      return task
    }
    update(id, fields) { const t = this.get(id); if (!t) return null; Object.assign(t, fields); return t }
    updateIf(id, expected, fields) { const t = this.get(id); if (!t || (expected.runId && expected.runId !== t.runId) || (expected.status && expected.status !== t.status)) return null; return this.update(id, fields) }
    transaction(fn) { return fn({ get: id => this.get(id), list: () => this.list(), create: f => this.create(f), update: (id, f, expected) => expected ? this.updateIf(id, expected, f) : this.update(id, f) }) }
    appendEvent(id, event, expected) {
      const t = this.get(id)
      if (!t || (expected?.runId && expected.runId !== t.runId)) return null
      const events = this.events.get(id) ?? []
      const full = { ...event, seq: events.length + 1 }
      events.push(full); this.events.set(id, events); t.eventCount = events.length
      return full
    }
    readEvents(id, after = 0, limit = 5000) { return (this.events.get(id) ?? []).filter(e => e.seq > after).slice(0, limit) }
    relayArchive(id) { const task = this.get(id); return buildRelayArchive(relayChain(task, this.tasks), this.tasks, (key, after, limit) => this.readEvents(key, after, limit)) }
  }
  const failures = []
  for (const protocol of ['mcp', 'text']) {
    const started = Date.now(), store = new MemoryStore(), service = new TaskService({ store })
    const server = new McpDelegationServer(), queued = []
    const host = createStageRelayHandler({ store, taskService: service, enqueueTask: t => queued.push(t.id), notifyTaskChanged: () => {}, issueRelay: {} })
    let current = store.create({ title: 'phase 1', prompt: 'phase 1 implement module 1', workdir: root, backend: 'fake', agentId: 'leader', issueId: `issue_${protocol}`, familyId: `family_${protocol}`, requestSpanId: `request_${protocol}`, continuousRelay: true })
    try {
      for (let n = 1; n <= count; n++) {
        store.update(current.id, { status: 'running', runId: `run_${n}` })
        const archive = store.relayArchive(current.id)
        store.update(current.id, { relayProgress: archive.progress })
        assert.equal(archive.progress.stage, n)
        assert.equal(archive.progress.sessionIndex, n)
        assert.equal(archive.progress.handoffCount, n - 1)
        const claim = { taskId: current.id, runId: current.runId }
        store.appendEvent(current.id, { ts: Date.now(), kind: 'tool', text: 'Edit', execution: { runId: current.runId }, data: { phase: 'result', ok: true, edit: { file: `module-${n}.ts`, additions: n + 1, deletions: 1 }, toolId: `edit_${n}` } })
        store.appendEvent(current.id, { ts: Date.now(), kind: 'tool', text: 'Bash', execution: { runId: current.runId }, data: { phase: 'result', ok: true, args: { command: `npm run smoke:module-${n}` }, preview: `passed module ${n}`, toolId: `verify_${n}` } })
        const evidence = store.relayArchive(current.id)
        const index = evidence.snapshot.indexes.at(-1)
        assert.equal(index.postEditVerification, 'passed', `${protocol} ${n}: event evidence`)
        const brief = `phase ${n + 1}: implement unique component ${n + 1}`
        assert.equal(evaluateRelayWatch(evidence, brief).guard.decision, 'continue', `${protocol} ${n}: watch must see real progress`)
        const ports = { store, mcpServer: server, continueWith: host, pushEvent: () => {}, invalidateRecoveryTicket: () => {} }
        let endpoint
        if (protocol === 'mcp') {
          const handlers = createRelayHandlers({ taskId: current.id, claim, expected: { status: 'running', runId: claim.runId }, backend: {}, sessionCollabProtocol: 'legacy', getLiveContext: () => null }, {
            store, dispatchRecovery: { ensureRecoveryAdoptedForRun: () => {} }, runScopes: { of: () => ({}) }, isCurrentRun: () => true,
            emitProtocolAction: () => {}
          })
          endpoint = await server.registerRun({ taskId: current.id, runId: claim.runId, isActive: () => true, getInstructions: () => '', getContextSnapshot: () => ({ taskId: current.id, title: 'leader', roleKind: 'leader', workspaceKind: 'main-workspace', workdir: root, subordinates: [], consultPeers: [], canHandoff: true }), ...handlers })
        }
        const invoke = async () => {
          if (endpoint) {
            const response = await fetch(endpoint.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name: 'agentdeck_handoff_phase', arguments: { start: 'auto', brief } } }) })
            const json = await response.json()
            const result = json.result
            assert.ok(result && !result.isError, `${protocol} handoff ${n}: ${JSON.stringify(result ?? json)}`)
          }
          const text = endpoint ? 'stage complete' : `stage complete\n<continue start="auto">${brief}</continue>`
          return handleContinue(ports, current.id, current, [text], text, claim)
        }
        const result = await invoke()
        assert.equal(result.handedOff, true, `${protocol} handoff ${n}: ${JSON.stringify(result)}; events ${JSON.stringify(store.readEvents(current.id).slice(-2))}`)
        const successor = store.list().find(t => t.continuesFrom === current.id)
        assert.ok(successor, `${protocol} ${n}: successor`)
        assert.equal(store.list().filter(t => t.continuesFrom === current.id).length, 1)
        assert.equal(queued.filter(id => id === successor.id).length, 1)
        assert.equal(successor.issueId, current.issueId)
        assert.equal(successor.familyId, current.familyId)
        assert.equal(successor.workdir, current.workdir)
        assert.equal(successor.agentId, current.agentId)
        assert.equal(successor.backend, current.backend)
        assert.equal(successor.requestSpanId, current.requestSpanId)
        assert.equal(successor.trigger, 'handoff')
        assert.equal(successor.relayMode ?? 'phase', 'phase')
        const replay = await invoke()
        assert.equal(replay.handedOff, true, `${protocol} ${n}: replay`)
        assert.equal(store.list().filter(t => t.continuesFrom === current.id).length, 1)
        assert.equal(queued.filter(id => id === successor.id).length, 1)
        if ([8, 100, 1000].includes(n)) console.log(`${protocol}: handoff ${n} passed`)
        if (endpoint) server.unregisterRun(current.id, claim.runId)
        store.update(current.id, { status: 'done' })
        current = successor
      }
      const final = store.relayArchive(current.id)
      assert.equal(final.progress.stage, count + 1)
      assert.equal(final.progress.sessionIndex, count + 1)
      assert.equal(final.progress.handoffCount, count)
      console.log(`${protocol}: ${count} handoffs passed in ${Date.now() - started}ms`)
    } catch (e) { failures.push(`${protocol}: ${e.stack ?? e}`); console.error(failures.at(-1)) }
    finally { await server.close() }
  }
  if (failures.length) process.exitCode = 1
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }

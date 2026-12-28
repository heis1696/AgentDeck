// Real storage, production relay handlers, and simulated provider results only.
import { build } from 'esbuild'
import { createRequire } from 'node:module'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-session-'))
try {
  const outfile = path.join(tmp, 'test.cjs')
  const modules = ['store', 'task-service', 'handoff', 'host-assembly', 'runner/mcp-binding/collab',
    'runner/turn-completion/relay', 'runner/relay-input', 'relay-brief', 'mcp-delegation-server', 'transfer', 'runner']
  await build({ stdin: { contents: modules.map(m => "export * from './src/main/" + m + "'").join('\n'),
    resolveDir: process.cwd(), loader: 'ts' }, outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  const { TaskStore, TaskService, TaskRunner, createStageRelayHandler, createRelayHandlers, handleContinue, recordRelayInput,
    relayBrief, McpDelegationServer, prepareManualTaskStart, reconcileStartupTasks, resolveTransferTask } = createRequire(import.meta.url)(outfile)
  const noop = () => {}
  for (const protocol of ['mcp', 'text']) {
    const dir = path.join(tmp, protocol)
    let store = new TaskStore(dir)
    const mcpServer = new McpDelegationServer()
    const queue = []
    const enqueue = t => queue.push(t.id)
    const create = (label) => {
      const t = store.create({ title: label, prompt: '阶段1：整理目录并验证', issueId: 'issue_' + label,
        workdir: dir, agentId: 'L', backend: 'fake', familyId: 'family_' + label, requestSpanId: 'request-A', continuousRelay: true })
      return store.update(t.id, { status: 'running', runId: 'run_' + label, contextUsage: high })
    }
    const high = { usedTokens: 8800, maxTokens: 10000, updatedAt: Date.now() }
    const evidence = (t, file) => store.appendEvent(t.id, { kind: 'tool', ts: Date.now(), text: 'Edit',
      execution: { runId: t.runId }, data: { phase: 'result', ok: true, toolId: t.id, edit: { file, additions: 1 } } })
    const successors = t => store.list().filter(c => c.continuesFrom === t.id)
    const resume = '阶段1：已修改 export.ts，待验证取消导出和超时后的清理'
    async function handoff(t, { brief = resume, start = 'auto', mode = 'context', busy = false, beforeSettle, beforeCreate } = {}) {
      const claim = { taskId: t.id, runId: t.runId }
      const expected = { status: 'running', runId: t.runId }
      const host = createStageRelayHandler({ store, taskService: new TaskService({ store }), enqueueTask: enqueue,
        notifyTaskChanged: noop, issueRelay: { addComment: () => true, appendEvent: noop, pushEvent: noop } })
      const ports = { store, mcpServer, relayBusy: () => busy, pushEvent: noop, invalidateRecoveryTicket: noop,
        continueWith(input) { beforeCreate?.(); return host(input) } }
      const text = protocol === 'text' ? '<continue mode="' + mode + '" start="' + start + '">' + brief + '</continue>' : '交接'
      try {
        if (protocol === 'mcp') {
          const handlers = createRelayHandlers({ taskId: t.id, claim, expected }, { ...ports, dispatchRecovery: { ensureRecoveryAdoptedForRun: noop },
            runScopes: { of: () => ({}) }, isCurrentRun: () => true, emitProtocolAction: noop })
          const ep = await mcpServer.registerRun({ ...claim, isActive: () => true, getInstructions: () => '',
            getContextSnapshot: () => ({ taskId: t.id, roleKind: 'leader', canHandoff: true, subordinates: [], consultPeers: [] }), ...handlers })
          const reply = await fetch(ep.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ep.token },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'agentdeck_handoff_phase', arguments: { start, brief, mode } } }) })
          const json = await reply.json()
          assert.ok(json.result, JSON.stringify(json.error))
          if (json.result.isError) return false
          if (!successors(t).length) assert.equal(store.get(t.id).relayIntent.mode, mode)
        }
        beforeSettle?.()
        return handleContinue(ports, t.id, store.get(t.id), [text], text, claim).handedOff
      } finally {
        if (protocol === 'mcp') mcpServer.unregisterRun(t.id, claim.runId)
      }
    }
    try {
      const root = create('root')
      recordRelayInput(store, noop, root.id, '撤销 PDF，保留 CSV', {}, undefined, 'user')
      recordRelayInput(store, noop, root.id, '内部通知', {}, undefined, 'system')
      evidence(root, 'export.ts')
      store.update(root.id, { relayRechecked: true })
      assert.equal(await handoff(root, { start: 'parked' }), true, JSON.stringify(store.readEvents(root.id).slice(-2)))
      assert.equal(await handoff(root), true)
      assert.equal(successors(root).length, 1)
      store.update(root.id, { status: 'done' })
      store = new TaskStore(dir)
      const [next] = successors(root)
      assert.equal(next.relayMode, 'context')
      assert.equal(next.parked, true)
      assert.equal(next.relayRechecked, true)
      assert.equal(next.relayConclusion, undefined)
      assert.equal(next.runId, undefined)
      assert.equal(next.sessionId, undefined)
      for (const key of ['issueId', 'workdir', 'agentId', 'backend', 'familyId', 'requestSpanId']) assert.equal(next[key], root[key])
      const p = next.relayProgress
      assert.deepEqual([p.stage, p.stageTaskId, p.sessionIndex, p.handoffCount, p.planVersion, p.requirementVersion], [1, root.id, 2, 1, 1, 2])
      assert.equal(p.state, 'paused')
      await reconcileStartupTasks({ store, enqueue, pushEvent: noop, notifyTaskChanged: noop })
      assert.deepEqual(queue, [])
      assert.ok(prepareManualTaskStart(store, next.id))
      const launch = relayBrief(store.relayArchive(next.id), true)
      for (const hint of ['同阶段', '工作区', '撤销 PDF', '未决交付', '外部回执']) assert.ok(launch.includes(hint), hint)
      const live = store.update(next.id, { status: 'running', runId: 'second', contextUsage: high })
      assert.equal(await handoff(live, { brief: '阶段1：仅仅改写交接描述，剩余事项后续再看' }), false)
      evidence(live, 'export.ts')
      assert.equal(new TaskService({ store }).createHandoffTask({ sourceTaskId: live.id, issueId: live.issueId,
        start: 'auto', brief: '阶段1：重复编辑同一路径，待测试', mode: 'context' }), null)
      evidence(live, 'timeout.ts')
      assert.equal(await handoff(live, { mode: 'phase', brief: '阶段2：接入界面' }), true)
      const [phase] = successors(live)
      assert.deepEqual(queue, [phase.id])
      assert.equal(phase.relayRechecked, undefined)
      assert.deepEqual([phase.relayProgress.stage, phase.relayProgress.sessionIndex, phase.relayProgress.handoffCount], [2, 3, 2])
      store.update(live.id, { status: 'done' })
      store.update(phase.id, { status: 'failed', runId: 'quota', error: '模拟中断' })
      assert.equal(store.get(phase.id).relayProgress.state, 'blocked')
      const transferred = resolveTransferTask(store, { sourceTaskId: phase.id, issueId: phase.issueId, expectedRunId: 'quota',
        title: '接管', prompt: '核对现场', handoff: '已核实', workdir: dir, agentId: 'B', backend: 'secondary',
        transfer: { fromTaskId: phase.id, fromBackend: 'fake', toAgentId: 'B', toBackend: 'secondary', transferredAt: Date.now() } })
      assert.ok(transferred.ok, JSON.stringify(transferred))
      const after = new TaskStore(dir).get(transferred.task.id).relayProgress
      assert.deepEqual([after.stage, after.stageTaskId, after.sessionIndex, after.handoffCount], [2, phase.id, 4, 2])
      for (const [label, patch] of Object.entries({
        enough: { contextUsage: { ...high, usedTokens: 1000 } }, unknown: { contextUsage: undefined },
        pause: { relayControl: 'pause' }, stop: { relayControl: 'stop' }, cancelled: { status: 'cancelled' },
        failed: { status: 'failed' }, pending: { pendingFollowUps: [{ id: 'q', content: '更正', createdAt: Date.now() }] },
        parked: { parked: true }, waiting: { suspended: { reason: 'borrowing', waitingCount: 1, since: Date.now() } },
        done: { relayConclusion: { status: 'all_done', summary: '完成', source: 'prompt', at: Date.now() } }
      })) {
        const source = create(label)
        evidence(source, 'export.ts')
        store.update(source.id, patch)
        assert.equal(await handoff(source), false, label)
        assert.equal(successors(source).length, 0)
      }
      const repeated = create('repeated')
      evidence(repeated, 'export.ts')
      assert.equal(await handoff(repeated, { mode: 'phase', brief: '阶段1：改写同一阶段标题' }), false)
      assert.equal(successors(repeated).length, 0)
      const swap = create('swap')
      evidence(swap, 'export.ts')
      assert.equal(await handoff(swap), true)
      const [handoffTask] = successors(swap)
      store.update(swap.id, { status: 'done' })
      store.update(handoffTask.id, { status: 'failed', runId: 'failed-session' })
      const takeover = resolveTransferTask(store, { sourceTaskId: handoffTask.id, issueId: handoffTask.issueId, expectedRunId: 'failed-session',
        title: '换负责人', prompt: '接管', handoff: '手写摘要', workdir: dir, agentId: 'B', backend: 'secondary',
        transfer: { fromTaskId: handoffTask.id, fromBackend: 'fake', toAgentId: 'B', toBackend: 'secondary', transferredAt: Date.now() } })
      assert.ok(takeover.ok)
      const restored = new TaskStore(dir).relayArchive(takeover.task.id)
      assert.ok(relayBrief(restored, true).includes(resume))
      assert.equal(restored.progress.stageTaskId, swap.id)
      assert.deepEqual([restored.progress.stage, restored.progress.sessionIndex, restored.progress.handoffCount], [1, 3, 1])
      const race = create('race')
      evidence(race, 'export.ts')
      assert.equal(await handoff(race, { busy: true }), false)
      assert.equal(await handoff(race, { beforeCreate: () => store.update(race.id, { runId: 'replaced' }) }), false)
      assert.equal(successors(race).length, 0)
      const cancel = create('cancel')
      evidence(cancel, 'export.ts')
      assert.equal(await handoff(cancel, { beforeSettle: () => store.update(cancel.id, { status: 'cancelled' }) }), false)
      assert.equal(successors(cancel).length, 0)
      console.log(protocol, 'context switch, manual start, reload, phase, transfer, holds and races passed')
    } finally { await mcpServer.close() }
  }

  // Exercise the actual first-run pipeline, context usage callbacks, automatic
  // scheduling, and a same-stage successor that concludes without a new phase.
  for (const mcp of [false, true]) {
    const db = new TaskStore(path.join(tmp, mcp ? 'real-mcp' : 'real-text'))
    const service = new TaskService({ store: db })
    const brief = '阶段1：export.ts 的表头转义已完成，剩余工作是核对多语言编码'
    const prompts = []
    const backend = {
      id: 'fake', label: 'fake', supportsResume: true,
      ...(mcp ? { systemPromptMode: 'native', delegationTransport: 'mcp' } : {}),
      async start({ events, turn, prompt, mcpEndpoint }) {
        prompts.push(prompt)
        const n = prompts.length
        if (n > 2) throw Error('unexpected third session')
        if (n === 1) {
          events.onContextUsage({ usedTokens: 9300, maxTokens: 10000 }, turn)
          events.onEvent({ kind: 'tool', ts: Date.now(), text: 'Edit', data: {
            phase: 'result', toolId: 'export', ok: true, edit: { file: 'export.ts', additions: 3, deletions: 0 }
          } }, turn)
        }
        if (mcp) {
          const params = n === 1
            ? { name: 'agentdeck_handoff_phase', arguments: { brief, start: 'auto', mode: 'context' } }
            : { name: 'agentdeck_conclude_relay', arguments: { status: 'all_done', summary: '编码已核对' } }
          const res = await fetch(mcpEndpoint.url, { method: 'POST', headers: { 'Content-Type': 'application/json',
            Authorization: 'Bearer ' + mcpEndpoint.token }, body: JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params }) })
          const json = await res.json()
          if (!json.result || json.result.isError) throw Error(JSON.stringify(json))
        }
        const text = mcp ? '本次执行结束' : n === 1 ? '<continue mode="context" start="auto">' + brief + '</continue>'
          : '<relay-conclusion status="all_done">编码已核对</relay-conclusion>'
        setTimeout(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
          events.onTurnEnd({ response: text, ok: true }, turn)
        }, 10)
        return { sessionId: 'session-' + n, turnScoped: true, async close() {}, async stop() {}, async send() { throw Error('unexpected recheck') } }
      }
    }
    const runner = new TaskRunner(db, new Map([['fake', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }), noop)
    runner.attachTeam(() => [{ id: 'L', name: 'Boss', backend: 'fake', role: '领队', systemPrompt: '', subordinates: [] }])
    runner.attachContinue(createStageRelayHandler({ store: db, taskService: service, enqueueTask: t => runner.enqueue(t),
      notifyTaskChanged: noop, issueRelay: {} }))
    try {
      const root = service.create({ title: '导出', prompt: '阶段1：处理 CSV', backend: 'fake', agentId: 'L', continuousRelay: true, workdir: '' })
      runner.enqueue(root)
      for (let n = 0; n < 800; n++) {
        if (db.list().every(t => ['done', 'cancelled', 'failed'].includes(t.status))) break
        await new Promise(r => setTimeout(r, 25))
      }
      const next = db.list().find(t => t.continuesFrom === root.id)
      assert.ok(next, JSON.stringify([db.get(root.id).error, db.readEvents(root.id).slice(-4)]))
      assert.equal(prompts.length, 2)
      assert.match(prompts[1], /同阶段换会话。当前阶段尚未验收/)
      assert.match(prompts[1], /前一会话新增证据 .+#\d+ .*export\.ts/)
      assert.equal(next.relayConclusion?.status, 'all_done', next.error)
      assert.equal(next.relayProgress.stage, 1)
      assert.equal(next.relayProgress.requirementVersion, 1)
      assert.equal(next.relayProgress.state, 'finished')
      assert.notEqual(next.runId, db.get(root.id).runId)
      assert.notEqual(next.sessionId, db.get(root.id).sessionId)
      assert.equal(next.requestSpanId, db.get(root.id).requestSpanId)
      console.log(mcp ? 'MCP' : 'text', 'runner automatically resumed stage 1 in a fresh session and concluded')
    } finally { await runner.shutdown() }
  }
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }

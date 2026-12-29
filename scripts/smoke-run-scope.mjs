// 任务级 / 运行级状态的释放：删除、取代、重试、关停之后不留残余，仍在用的状态不被提前清掉。
// 残留检测直接遍历 runner 的对象图找含任务 id 的 Map/Set 条目，不依赖字段名，新增状态漏释放也能发现。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-run-scope-'))
let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = predicate()
    if (value) return value
    await wait(10)
  }
  throw new Error(`等待超时：${label}`)
}

// 持久层、后端与监测器不归 runner 释放：监测记录要留给迟到回执对账
const SKIP = new Set(['store', 'backends', 'monitorManager', 'backgroundTaskStore', 'taskCreator', 'ports', 'opts'])
/** 返回仍含 taskId 的 Map/Set 路径（运行 id 内含任务 id，因此运行级残留同样会命中） */
function residue(runner, taskId) {
  const hits = new Set()
  const seen = new Set()
  const mentions = (value) => typeof value === 'string' && value.includes(taskId)
  const visit = (value, where, container) => {
    if (mentions(value)) { if (container) hits.add(container); return }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    if (value instanceof Promise || ArrayBuffer.isView(value) || value instanceof AbortSignal) return
    seen.add(value)
    if (value instanceof Map || value instanceof Set) {
      for (const [key, entry] of value.entries()) { visit(key, where, where); visit(entry, where, where) }
      return
    }
    const proto = Object.getPrototypeOf(value)
    const fromNode = proto?.constructor?.name && ['Server', 'Socket', 'Timeout', 'Immediate', 'AbortController'].includes(proto.constructor.name)
    if (fromNode) return
    for (const key of Object.keys(value)) {
      if (SKIP.has(key)) continue
      visit(value[key], where ? `${where}.${key}` : key, container)
    }
  }
  visit(runner, '', undefined)
  return [...hits].sort()
}

async function mcpCall(endpoint, name, args = {}) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  const text = (await res.json()).result?.content?.[0]?.text
  return text ? JSON.parse(text) : null
}

const finish = (events, turn, text) => queueMicrotask(() => {
  events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
  events.onTurnEnd({ ok: true, response: text }, turn)
})
const failTurn = (events, turn, error) => queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error }, turn))
const session = (sessionId, extra = {}) => ({ sessionId, turnScoped: true, async send() {}, async stop() {}, async close() {}, ...extra })
const TEAM = [
  { id: 'L1', name: 'Boss', backend: 'lead', role: '领队', systemPrompt: '', subordinates: ['W1'] },
  { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' }
]

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: {
      contents: "export { TaskStore } from './src/main/store'\nexport { TaskService } from './src/main/task-service'\nexport { TaskRunner } from './src/main/runner'\nexport { upsertWorkspaceRule } from './src/main/workspace-rules'",
      resolveDir: root,
      loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent'
  })
  const { TaskStore, TaskService, TaskRunner, upsertWorkspaceRule } = createRequire(import.meta.url)(outfile)

  const fixture = (start, options = {}) => {
    const store = new TaskStore(fs.mkdtempSync(path.join(temp, 'data-')))
    const service = new TaskService({ store })
    const settings = { concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0, retryBackoffMs: 0, ...options }
    const backend = (id, onStart) => ({
      id, label: id, supportsResume: true, systemPromptMode: 'native', delegationTransport: options.transport ?? 'mcp',
      async probe() { return { ok: true, detail: 'ok' } }, start: onStart
    })
    const runner = new TaskRunner(store, new Map([
      ['lead', backend('lead', start)],
      ['worker', backend('worker', options.worker ?? (async ({ events, turn }) => { finish(events, turn, 'worker done'); return session('sw') }))]
    ]), () => settings)
    runner.attachTeam(() => options.team ?? TEAM)
    runner.attachTaskCreator(service)
    const create = (extra = {}) => service.create({ title: '领队', prompt: '执行', workdir: '', backend: 'lead', agentId: 'L1', ...extra })
    return { store, runner, create }
  }
  // 运行级状态：运行一结束就该清空，不能等到删除任务或关停
  const RUN_LEVEL = ['runScopes.scopes', 'writeScopes.reservations', 'writeScopes.leaderScopes', 'dispatchRecovery.state.newSpanIntentRuns', 'dispatchRecovery.state.previews', 'dispatchRecovery.state.handoffs', 'claimWaiters.waiters']
  const runLevel = (runner, id) => residue(runner, id).filter((where) => RUN_LEVEL.some((name) => where.startsWith(name)))
  const checkRunReleased = (runner, id, label) => {
    const left = runLevel(runner, id)
    check(left.length === 0, `${label}${left.length ? `：残留 ${left.join('、')}` : ''}`)
  }
  // 场景走不到的状态直接写入，否则「删除后无残留」对它们是空过
  const SEEDED = ['runScopes.scopes', 'taskScopes.scopes', 'writeScopes.reservations', 'writeScopes.leaderScopes', 'permissionBroker.taskVersions',
    ...['tickets', 'taints', 'observeOnlySpans', 'newSpanIntentRuns', 'previews', 'handoffs'].map((name) => `dispatchRecovery.state.${name}`)]
  const seed = (runner, id) => {
    const runId = `run_${id}_seed`
    const recovery = runner.dispatchRecovery.state
    recovery.tickets.set(id, { taskId: id, fromRunId: runId, trigger: 'failure', createdAt: 1, state: 'available' })
    recovery.taint(id, 'dsp_seed', '测试')
    recovery.observeOnlySpans.set(id, new Map([['span', new Set(['dsp_seed'])]]))
    recovery.newSpanIntentRuns.set(runId, id)
    recovery.recordPreview(id, runId, [{ dispatchId: 'dsp_seed' }])
    recovery.handoffs.set(id, { runId })
    runner.writeScopes.reservations.set(id, new Map([['key', { runId }]]))
    runner.writeScopes.leaderScopes.set('batch_seed', { taskId: id, runId, scope: [] })
    runner.runScopes.scopes.set(runId, { taskId: id, runId })
    runner.taskScopes.of(id).degradedSpans.add('span')
    runner.permissionBroker.setWorkVersion(id, 'v')
    const present = residue(runner, id)
    const missing = SEEDED.filter((name) => !present.some((where) => where.startsWith(name)))
    check(missing.length === 0, `前置：各类状态都能被残留检测看到${missing.length ? `，缺 ${missing.join('、')}` : ''}`)
  }
  const ended = (store, id) => waitFor(() => ['done', 'failed', 'cancelled'].includes(store.get(id)?.status) && store.get(id), `${id} 结束`)

  console.log('删除已完成的领队与子单：')
  {
    let n = 0
    let during = []
    const { store, runner, create } = fixture(async ({ taskId, mcpEndpoint, events, turn }) => {
      if (++n === 1) await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '改 src/a.ts', writeScope: ['src/a.ts'], leaderWriteScope: ['src/b.ts'] })
      during = runLevel(runner, taskId)
      finish(events, turn, '完成')
      return session('sl', { async send(_content, next) { finish(events, next, '已验收') } })
    })
    const leader = create()
    runner.enqueue(leader)
    await ended(store, leader.id)
    const child = store.list().find((task) => task.parentTaskId === leader.id)
    check(child?.status === 'done', '前置：领队派出的子单已完成')
    check(during.includes('runScopes.scopes') && during.includes('writeScopes.leaderScopes'), `前置：运行期间确有运行级状态（${during.join('、')}）`)
    await waitFor(() => !runner.activeRuns.has(leader.id), '首次运行收尾')
    checkRunReleased(runner, leader.id, '首次运行结束即释放运行级状态')
    const followed = await runner.followUp(leader.id, '再看一眼', { origin: 'user' })
    check(followed.ok, `前置：续聊成功（${followed.error ?? 'ok'}）`)
    checkRunReleased(runner, leader.id, '续聊结束即释放运行级状态')
    seed(runner, leader.id)
    // 子单 id 留在领队的去重台账里属正常，两单都删完再查
    for (const id of [child.id, leader.id]) {
      store.delete(id)
      await runner.forget(id)
    }
    for (const id of [child.id, leader.id]) {
      const left = residue(runner, id)
      check(left.length === 0, `删除后无残留${left.length ? `：${left.join('、')}` : ''}`)
    }
    await runner.shutdown()
  }

  console.log('删除排队等待自动重试的任务：')
  {
    // 失败瞬间放出更早创建的任务占住唯一名额，让重试停在排队态
    const env = fixture(async ({ taskId, events, turn }) => {
      if (taskId === blocker.id) return session('sb')
      env.store.update(blocker.id, { parked: false })
      failTurn(events, turn, '429 Too Many Requests')
      return session('s1')
    }, { maxRetryAttempts: 2, concurrency: 1 })
    const { store, runner, create } = env
    const blocker = create({ title: '占位', parked: true })
    await wait(5)
    const task = create()
    runner.enqueue(task)
    await waitFor(() => store.get(task.id)?.attempt === 1 && store.get(task.id).status === 'queued' && store.get(blocker.id).status === 'running', '重新排队')
    await wait(30)
    check(runner.taskScopes.peek(task.id)?.autoRetryFromRunId?.startsWith(`run_${task.id}_`), '重试来源在排队期间保留')
    checkRunReleased(runner, task.id, '失败的运行已释放运行级状态')
    store.delete(task.id)
    await runner.forget(task.id)
    const left = residue(runner, task.id)
    check(left.length === 0, `删除后重试前驱已释放${left.length ? `：${left.join('、')}` : ''}`)
    await runner.shutdown()
  }

  console.log('重试前驱、恢复票据跨运行保留：')
  {
    let n = 0
    let release
    const held = new Promise((resolve) => { release = resolve })
    const { store, runner, create } = fixture(async ({ mcpEndpoint, events, turn }) => {
      if (++n === 1) {
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '长任务' })
        failTurn(events, turn, '429 Too Many Requests')
        return session('s1')
      }
      setTimeout(release, 30)
      finish(events, turn, '等待接手的子单')
      return session('s2', { async send(_content, next) { finish(events, next, '验收完成') } })
    }, { maxRetryAttempts: 2, worker: async ({ events, turn }) => { void held.then(() => finish(events, turn, '子单结果')); return session('sw') } })
    const leader = create()
    runner.enqueue(leader)
    await waitFor(() => n === 2 && store.get(leader.id)?.status === 'done', '重试完成')
    const record = store.get(leader.id).dispatchLedger?.records?.[0]
    check(store.list().filter((task) => task.parentTaskId === leader.id).length === 1 && record?.adoptions?.length === 1, '自动重试接手了上一次运行派出的子单')
    check(runner.peekRecoveryTicket(leader.id) === undefined, '运行正常结束后恢复票据已清')
    await waitFor(() => !runner.activeRuns.has(leader.id), '重试运行收尾')
    checkRunReleased(runner, leader.id, '接手旧单的运行结束后收编结果已清')
    await runner.shutdown()
  }

  console.log('续聊中途换会话不丢开发规则：')
  {
    const sharedDir = fs.mkdtempSync(path.join(temp, 'shared-'))
    const workdir = fs.mkdtempSync(path.join(temp, 'work-'))
    await upsertWorkspaceRule(sharedDir, '', { scope: 'global', id: 'keep-me', title: '保留规则', content: '换会话后仍须出现的规则。', target: 'all' })
    const prompts = []
    let contextRules
    let createsAfterReconnect
    const { store, runner, create } = fixture(async ({ taskId, systemPrompt, mcpEndpoint, events, turn }) => {
      prompts.push(systemPrompt ?? '')
      createsAfterReconnect = runner.runScopes.of(taskId, store.get(taskId).runId).memoryCreates
      contextRules = (await mcpCall(mcpEndpoint, 'agentdeck_context'))?.userRules
      finish(events, turn, '完成')
      return session(`s${prompts.length}`, {
        async send() {
          runner.runScopes.of(taskId, store.get(taskId).runId).memoryCreates = 2
          throw Object.assign(new Error('write EPIPE'), { delivery: 'not_sent' })
        }
      })
    })
    runner.attachSharedDir(() => sharedDir)
    const task = create({ workdir })
    runner.enqueue(task)
    await ended(store, task.id)
    check(prompts[0].includes('换会话后仍须出现的规则'), '前置：首次运行带上规则')
    const followed = await runner.followUp(task.id, '继续', { origin: 'user' })
    check(followed.ok && prompts.length === 2, `前置：连接断开后重建会话（${followed.error ?? 'ok'}）`)
    check(prompts[1]?.includes('换会话后仍须出现的规则'), '重建会话的系统提示仍带规则')
    check(contextRules?.length === 1, '重建会话后 agentdeck_context 仍返回规则')
    check(createsAfterReconnect === 2, '同一次运行内换会话不重置记忆新建额度')
    await runner.closeSession(task.id)
    store.delete(task.id)
    await runner.forget(task.id)
    check(residue(runner, task.id).length === 0, `会话关闭并删除后无残留${residue(runner, task.id).join('、')}`)
    await runner.shutdown()
  }

  console.log('启动出错时排空事件又触发派单：')
  {
    // 正文派单的领队：标签还在事件批里没落盘，后端启动就失败，收尾排空时才嗅到派单
    let sniffed = false
    const { store, runner, create } = fixture(async ({ events, turn }) => {
      events.onEvent({ ts: Date.now(), kind: 'text', text: '<delegate to="Alpha">改 src/a.ts</delegate>' }, turn)
      throw new Error('启动失败')
    }, { transport: 'prompt' })
    const sniff = runner.delegateLedger.sniffDelegates.bind(runner.delegateLedger)
    runner.delegateLedger.sniffDelegates = (...args) => { sniffed = true; return sniff(...args) }
    const leader = create()
    runner.enqueue(leader)
    const failed = await ended(store, leader.id)
    await waitFor(() => !runner.activeRuns.has(leader.id), '失败运行收尾')
    await wait(50)
    check(failed.status === 'failed' && sniffed, '前置：启动失败，且排空时确实嗅到派单')
    checkRunReleased(runner, leader.id, '排空期间重新登记的运行级状态也已释放')
    await runner.shutdown()
  }

  console.log('收尾落盘失败、排空期间的迟到工具调用：')
  {
    let endpoint
    let duringDrain
    let duringRun
    const { store, runner, create } = fixture(async ({ mcpEndpoint, events, turn }) => {
      endpoint = mcpEndpoint
      duringRun = runner.runScopes.scopes.size
      events.onEvent({ ts: Date.now(), kind: 'text', text: '半截输出' }, turn)
      throw new Error('启动失败')
    })
    const close = runner.eventPump.close.bind(runner.eventPump)
    runner.eventPump.close = async (...args) => {
      duringDrain ??= await mcpCall(endpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '迟到的派单' }).catch((error) => ({ ok: false, error: String(error) }))
      return close(...args)
    }
    const flush = store.flushEvents.bind(store)
    let flushFailed = false
    store.flushEvents = (id) => {
      if (!flushFailed) { flushFailed = true; throw new Error('ENOSPC') }
      return flush(id)
    }
    const leader = create()
    runner.enqueue(leader)
    await waitFor(() => duringRun !== undefined && !runner.activeRuns.has(leader.id), '失败运行收尾')
    check(flushFailed && duringRun === 1, '前置：运行期间有运行级状态，且收尾落盘确实失败')
    check(store.get(leader.id).status === 'failed', `落盘失败不挡住失败终态（${store.get(leader.id).status}）`)
    checkRunReleased(runner, leader.id, '落盘失败也释放运行级状态')
    check(duringDrain !== undefined && duringDrain?.ok !== true && !store.list().some((task) => task.parentTaskId === leader.id), '排空期间的迟到派单被拒绝')
    await runner.shutdown()
  }

  console.log('续聊重建会话沿用成员的思考协议：')
  {
    const starts = []
    const { store, runner, create } = fixture(async ({ thinkingProtocol, events, turn }) => {
      starts.push(thinkingProtocol)
      finish(events, turn, '完成')
      return session(`s${starts.length}`)
    }, { team: TEAM.map((agent) => ({ ...agent, thinking: 'high', thinkingProtocol: 'low,high' })) })
    const task = create()
    runner.enqueue(task)
    await ended(store, task.id)
    await waitFor(() => !runner.activeRuns.has(task.id), '首次运行收尾')
    await runner.closeSession(task.id)
    const followed = await runner.followUp(task.id, '继续', { origin: 'user' })
    check(followed.ok && starts.length === 2, `前置：会话关闭后续聊重建会话（${followed.error ?? 'ok'}）`)
    check(starts[0] === 'low,high' && starts[1] === 'low,high', `首跑与重建会话都带思考协议（${starts.map(String).join(' / ')}）`)
    await runner.shutdown()
  }

  console.log('取消与关停：')
  {
    let starts = 0
    const { store, runner, create } = fixture(async () => { starts++; return session(`s${starts}`) })
    const first = create()
    const second = create({ title: '第二个' })
    runner.enqueue(first)
    runner.enqueue(second)
    await waitFor(() => starts === 2, '两个任务已启动')
    check((await runner.cancel(first.id)).ok, '前置：运行中任务可取消')
    await waitFor(() => !runner.activeRuns.has(first.id), '被取消的运行收尾')
    checkRunReleased(runner, first.id, '取消后即释放运行级状态')
    store.delete(first.id)
    await runner.forget(first.id)
    const left = residue(runner, first.id)
    check(left.length === 0, `取消并删除后无残留${left.length ? `：${left.join('、')}` : ''}`)
    seed(runner, second.id)
    await runner.shutdown()
    // 假后端永不结束，流程、管线与调度的在途账随之保留；这里只查应由关停清空的状态
    const inFlight = new Set(['flowEngine.active', 'pipeline.ledger', 'scheduler.activeSlots'])
    const after = residue(runner, second.id).filter((where) => !inFlight.has(where))
    check(after.length === 0, `关停后无残留${after.length ? `：${after.join('、')}` : ''}`)
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过')
process.exit(failed ? 1 : 0)

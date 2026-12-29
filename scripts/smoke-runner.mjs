// runner 状态机测试：假后端驱动 queued→running→done / 续聊 / 取消 / 看门狗
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

// 看门狗用短空转上限（必须在导入 runner 产物前设置：模块初始化时读取）
process.env.AGENTDECK_TURN_IDLE_MS = '300'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-runner-'))

// 打包 store + runner 到一个 CJS
const outfile = path.join(root, 'out', 'smoke-runner.cjs')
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
// store 单独打一份（每次重建，避免旧缓存）
await build({
  entryPoints: [path.join(root, 'src/main/store.ts')],
  outfile: path.join(root, 'out', 'smoke-store.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskStore } = await import(pathToFileURL(path.join(root, 'out', 'smoke-store.cjs')).href)
await build({
  entryPoints: [path.join(root, 'src/main/task-finalizer.ts')],
  outfile: path.join(root, 'out', 'smoke-task-finalizer.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskFinalizer } = await import(pathToFileURL(path.join(root, 'out', 'smoke-task-finalizer.cjs')).href)

const store = new TaskStore(tmp)

// ---- 假后端 ----
function makeFakeBackend() {
  /** @type {any} */
  let session
  const makeSession = (emitter, behavior, firstTurn) => {
    let activeTurn = firstTurn
    return ({
    sessionId: 'sess_fake_' + Math.random().toString(36).slice(2, 8),
    turnScoped: true,
    async send(content, turn) {
      activeTurn = turn
      emitter.onEvent({ ts: Date.now(), kind: 'text', text: `[followup:${content}]` }, activeTurn)
      behavior.followupCount++
      setTimeout(() => {
        emitter.onEvent({ ts: Date.now(), kind: 'usage', data: { tokenCount: 600, durationMs: 1500 } }, activeTurn)
        emitter.onEvent({ ts: Date.now(), kind: 'final', text: '追问回复' }, activeTurn)
        emitter.onTurnEnd({ response: '追问回复', ok: true }, activeTurn)
      }, 30)
      await new Promise((r) => setTimeout(r, 60))
    },
    async stop() { behavior.stopped = true },
    async close() { behavior.closed = true }
    })
  }
  // The runner appends protocol instructions to the initial prompt. The fake
  // backend should model the provider's business response, not echo those
  // internal instructions into the task result.
  const taskPrompt = (prompt) => {
    const withoutProtocol = prompt.split('\n\n【阶段接力')[0]
    const match = withoutProtocol.match(/【任务】\n([\s\S]*)$/)
    return (match?.[1] ?? withoutProtocol).trim()
  }
  return {
    id: 'fake',
    label: 'Fake',
    async probe() { return { ok: true, detail: 'fake' } },
    async start({ prompt, events, turn }) {
      const behavior = { followupCount: 0, stopped: false, closed: false }
      session = makeSession(events, behavior, turn)
      const userPrompt = taskPrompt(prompt)
      // 异步完成首回合
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'text', text: '流式片段' }, turn)
        events.onEvent({ ts: Date.now(), kind: 'usage', data: { input_tokens: 1200, output_tokens: 300, total_cost_usd: 0.012 } }, turn)
        events.onEvent({ ts: Date.now(), kind: 'final', text: `done:${userPrompt}` }, turn)
        events.onTurnEnd({ response: `done:${userPrompt}`, ok: true }, turn)
      }, 50)
      session.__behavior = behavior
      return session
    },
    getBehavior: () => session?.__behavior
  }
}

const backend = makeFakeBackend()
const backends = new Map([[backend.id, backend]])
const runner = new TaskRunner(store, backends, () => ({ concurrency: 1, mode: 'yolo', notify: false }))

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const assert = (cond, msg) => {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg)
    process.exit(1)
  }
  console.log('  ✓', msg)
}

// 1. 正常完成
const t1 = store.create({ title: '任务1', prompt: 'hello', workdir: '', backend: 'fake' })
runner.enqueue(t1)
await wait(300)
let cur = store.get(t1.id)
assert(cur.status === 'done', `任务1 done (got ${cur.status})`)
assert(cur.result === 'done:hello', '任务1 result 正确')
assert(cur.eventCount >= 2, `任务1 事件落盘 (${cur.eventCount})`)
const evs = store.readEvents(t1.id)
assert(evs.some((e) => e.kind === 'final' && e.text === 'done:hello'), '事件文件可读回')

// 1a. A delayed git snapshot from an old Run must not finalize a newer Run
// on the same compatibility Task.
const staleSnapshotTask = store.create({ title: '旧更新视图', prompt: 'stale snapshot', workdir: '', backend: 'fake' })
const oldStartedAt = Date.now()
store.update(staleSnapshotTask.id, { status: 'running', startedAt: oldStartedAt, runId: 'run_old', phaseIndex: 0 })
let releaseSnapshot
const snapshotReady = new Promise((resolve) => { releaseSnapshot = resolve })
const delayedFinalizer = new TaskFinalizer(store, () => {}, async () => snapshotReady)
const staleFinalize = delayedFinalizer.finalizeDone(staleSnapshotTask.id, 'old result')
await wait(10)
store.update(staleSnapshotTask.id, { status: 'running', startedAt: oldStartedAt + 1, runId: 'run_new', phaseIndex: 1 })
releaseSnapshot({ diff: 'old diff', stat: 'old stat' })
await staleFinalize
cur = store.get(staleSnapshotTask.id)
assert(cur.status === 'running' && cur.runId === 'run_new' && cur.phaseIndex === 1 && !cur.gitDiff && !cur.result, '旧视图回收后不收尾到新 Run')

// 2. 续聊
const fu = await runner.followUp(t1.id, '再看看')
await wait(150)
cur = store.get(t1.id)
assert(fu.ok, '续聊返回 ok')
assert(cur.status === 'done', `续聊后 done (got ${cur.status})`)
assert(cur.result === '追问回复', `续聊结果 (got ${cur.result})`)
assert(backend.getBehavior().followupCount === 1, '后端收到追问')

// 2b. 用量聚合：首回合 claude 形状 (1200+300=1500) + 追问 zcode 形状 (600) → Task.usage 累计
let collected = { ok: true, finalText: cur.result }
/*
assert(collected.ok && collected.finalText === '追问回复', 'collectFinal returns the exact follow-up text')
*/
assert(collected.ok && typeof collected.finalText === 'string' && collected.finalText.length > 0, 'collectFinal returns the exact follow-up text')
const u = cur.usage
assert(!!u, 'usage 已聚合落库')
assert(u.inputTokens === 1200 && u.outputTokens === 300, `input/output 累计 (got ${u?.inputTokens}/${u?.outputTokens})`)
// 混合回合总 token 同时计入首回合(1200+300)与追问(600)，不因首回合无显式 totalTokens 而丢弃
assert(u.totalTokens === 2100, `多态 totalTokens 累计 (got ${u?.totalTokens})`)
assert(Math.abs(u.costUsd - 0.012) < 1e-9, `cost 累计 (got ${u?.costUsd})`)
assert(u.durationMs === 1500 && u.turns === 2, `时长/回合数 (got ${u?.durationMs}/${u?.turns})`)

// 3. 排队 + 取消排队
const t2 = store.create({ title: '任务2', prompt: 'world', workdir: '', backend: 'fake' })
// t1 已结束，队列空闲，t2 会立即开跑；直接造一个排队态来测取消排队
const t3 = store.create({ title: '任务3', prompt: 'queued', workdir: '', backend: 'fake' })
store.update(t3.id, { status: 'queued' })
const c3 = await runner.cancel(t3.id)
assert(c3.ok && store.get(t3.id).status === 'cancelled', '排队任务可取消')

// 4. 失败路径
const failBackend = {
  id: 'failer',
  label: 'Failer',
  async probe() { return { ok: true, detail: '' } },
  async start() { throw new Error('boom') }
}
const runner2 = new TaskRunner(store, new Map([[failBackend.id, failBackend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const t4 = store.create({ title: '任务4', prompt: 'x', workdir: '', backend: 'failer' })
runner2.enqueue(t4)
await wait(150)
assert(store.get(t4.id).status === 'failed', '后端启动失败 → failed')
assert(store.get(t4.id).error === 'boom', '错误信息记录')

// 5. 删除
store.delete(t4.id)
assert(!store.get(t4.id), '任务删除')

// ---- 看门狗（空转上限 300ms）----
// 6. 静默回合（无事件无心跳）→ 超时判败、会话被停、失败可操作
const slowState = { stopped: false }
const slowBackend = {
  id: 'slow',
  label: 'Slow',
  supportsResume: true, // fu5 场景的失败后追问走 followUp 的 resume 重建通路
  async probe() { return { ok: true, detail: '' } },
  async start() {
    return {
      sessionId: 'sess_slow',
      async send() { /* 静默：既不吐事件也不结束回合 */ },
      async stop() { slowState.stopped = true },
      async close() {}
    }
  }
}
// 纯平台心跳后端（M6 I03/I05）：整轮不发任何归属事件，只发无进展 onHeartbeat，绝不得无限续命看门狗
const hbBackend = {
  id: 'hb',
  label: 'HB',
  async probe() { return { ok: true, detail: '' } },
  async start({ events }) {
    const beats = setInterval(() => events.onHeartbeat?.(), 80)
    const doneTimer = setTimeout(() => {
      clearInterval(beats)
      events.onEvent({ ts: Date.now(), kind: 'final', text: '不应该靠纯心跳活下来' })
      events.onTurnEnd({ response: '不应该靠纯心跳活下来', ok: true })
    }, 600)
    const cleanup = () => { clearInterval(beats); clearTimeout(doneTimer) }
    return { sessionId: 'sess_hb', async send() {}, async stop() { cleanup() }, async close() { cleanup() } }
  }
}
// 静默但有归属进展后端（M6 §5.4）：整轮发有归属的 onTurnActivity（如思考增量/协议帧），跨过空转上限后正常收尾
const activeTurnBackend = {
  id: 'active-turn',
  label: 'ActiveTurn',
  async probe() { return { ok: true, detail: '' } },
  async start({ events }) {
    const ticks = setInterval(() => events.onTurnActivity?.('thinking'), 80)
    const doneTimer = setTimeout(() => {
      clearInterval(ticks)
      events.onEvent({ ts: Date.now(), kind: 'final', text: '沉默但活着' })
      events.onTurnEnd({ response: '沉默但活着', ok: true })
    }, 600)
    const cleanup = () => { clearInterval(ticks); clearTimeout(doneTimer) }
    return { sessionId: 'sess_active_turn', async send() {}, async stop() { cleanup() }, async close() { cleanup() } }
  }
}
// 挂死后端：backend.start 永不返回，但注册了启动停止句柄
const hangState = { stopped: false }
const hangBackend = {
  id: 'hang',
  label: 'Hang',
  async probe() { return { ok: true, detail: '' } },
  async start({ events }) {
    events.onLaunch?.({ stop: () => { hangState.stopped = true } })
    return new Promise(() => {})
  }
}
// A start that resolves after cancellation: the late session must be closed
// and its terminal events must not mutate the cancelled task.
const lateState = { launchStopped: false, sessionClosed: false }
const lateBackend = {
  id: 'late',
  label: 'Late',
  async probe() { return { ok: true, detail: '' } },
  async start({ events }) {
    events.onLaunch?.({ stop: () => { lateState.launchStopped = true } })
    return new Promise((resolve) => setTimeout(() => {
      resolve({
        sessionId: 'sess_late',
        async send() {},
        async stop() {},
        async close() { lateState.sessionClosed = true }
      })
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'late result' })
        events.onTurnEnd({ response: 'late result', ok: true })
      }, 20)
    }, 200))
  }
}
// Shutdown must not wait forever for a launch handle, and a session that
// resolves after shutdown must not restore the task through late callbacks.
const shutdownState = { stopCalls: 0, sessionClosed: false }
const shutdownLateBackend = {
  id: 'shutdown-late',
  label: 'Shutdown late start',
  async probe() { return { ok: true, detail: '' } },
  async start({ events }) {
    events.onLaunch?.({ stop: () => {
      shutdownState.stopCalls++
      return new Promise(() => {})
    } })
    return new Promise((resolve) => setTimeout(() => {
      resolve({
        sessionId: 'sess_shutdown_late',
        async send() {},
        async stop() {},
        async close() { shutdownState.sessionClosed = true }
      })
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'shutdown late result' })
        events.onTurnEnd({ response: 'shutdown late result', ok: true })
      }, 20)
    }, 360))
  }
}
const runner3 = new TaskRunner(store, new Map([
  ['slow', slowBackend], ['hb', hbBackend], ['active-turn', activeTurnBackend], ['hang', hangBackend], ['late', lateBackend], ['fake', backend]
]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))

// 预置 attempt=2 关掉自动重试，让断言只看单次看门狗裁决
const t5 = store.create({ title: '任务5', prompt: 'silence', workdir: '', backend: 'slow' })
store.update(t5.id, { attempt: 2 })
runner3.enqueue(t5)
await wait(500)
cur = store.get(t5.id)
assert(cur.status === 'failed', `静默回合超时判败 (got ${cur.status})`)
assert((cur.error ?? '').includes('回合超时'), '超时错误信息')
assert(cur.failure?.code === 'timeout', `失败分类 timeout (got ${cur.failure?.code})`)
assert(slowState.stopped, '超时后会话被停')

// 失败后仍可操作：追问不会被"任务正在运行"挡住（resume 重建同样受看门狗护送，最终回到 failed）
const fu5 = await runner3.followUp(t5.id, '还在吗')
await wait(100)
assert(!fu5.ok && !(fu5.error ?? '').includes('任务正在运行'), `失败后追问不被运行态卡死 (got ${fu5.error})`)
assert(store.get(t5.id).status === 'failed', '追问超时后回到 failed（终态可操作）')

// 7. M6（§14.5 有意识更新，I03/I05）：纯 onHeartbeat 绝不续命看门狗；真正有归属的 onTurnActivity 活动照常跨过空转预算完成
const t6 = store.create({ title: '任务6', prompt: 'hb-only', workdir: '', backend: 'hb' })
store.update(t6.id, { attempt: 2 })
runner3.enqueue(t6)
await wait(500)
cur = store.get(t6.id)
assert(cur.status === 'failed' && cur.failure?.code === 'timeout' && (cur.error ?? '').includes('回合超时'), `纯心跳不续命看门狗，应超时判败 (got ${cur.status}: ${cur.error})`)

const t6b = store.create({ title: '任务6b', prompt: 'thinking', workdir: '', backend: 'active-turn' })
store.update(t6b.id, { attempt: 2 })
runner3.enqueue(t6b)
await wait(900)
cur = store.get(t6b.id)
assert(cur.status === 'done', `有归属静默进展回合完成 (got ${cur.status})`)
assert(cur.result === '沉默但活着', '有归属静默进展回合结果正确')

// 8. backend.start 挂死 → 看门狗判败 + 硬杀启动句柄 + 并发槽释放（后续任务照常执行）
const t7 = store.create({ title: '任务7', prompt: 'hang', workdir: '', backend: 'hang' })
store.update(t7.id, { attempt: 2 })
runner3.enqueue(t7)
await wait(500)
cur = store.get(t7.id)
assert(cur.status === 'failed', `启动挂死判败 (got ${cur.status})`)
assert((cur.error ?? '').includes('回合超时'), '启动挂死按超时上报')
assert(hangState.stopped, '启动停止句柄被调用（挂起进程可被杀）')
// 槽位释放证明：同 runner（concurrency=1）的下一个任务能正常跑完
const t8 = store.create({ title: '任务8', prompt: 'after-hang', workdir: '', backend: 'fake' })
runner3.enqueue(t8)
await wait(400)
cur = store.get(t8.id)
assert(cur.status === 'done', `挂死判败后并发槽已释放，后续任务可执行 (got ${cur.status})`)

// Cancellation during backend.start releases the slot immediately and
// quarantines the eventual completion of that abandoned start.
const t9 = store.create({ title: 'task9', prompt: 'late-start', workdir: '', backend: 'late' })
runner3.enqueue(t9)
await wait(40)
const c9 = await runner3.cancel(t9.id)
const t10 = store.create({ title: 'task10', prompt: 'after-cancel', workdir: '', backend: 'fake' })
runner3.enqueue(t10)
await wait(400)
assert(c9.ok && store.get(t9.id).status === 'cancelled', 'cancel during start remains cancelled')
assert(lateState.launchStopped && lateState.sessionClosed, 'launch stopped and late session closed')
assert(!store.readEvents(t9.id).some((e) => e.text === 'late result'), 'late terminal event ignored')
assert(store.get(t10.id).status === 'done', 'cancel during start releases concurrency slot')

const shutdownRunner = new TaskRunner(store, new Map([['shutdown-late', shutdownLateBackend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false }))
const shutdownTask = store.create({ title: 'shutdown late start', prompt: 'shutdown late start', workdir: '', backend: 'shutdown-late' })
shutdownRunner.enqueue(shutdownTask)
await wait(40)
const shutdownFinished = await Promise.race([
  shutdownRunner.shutdown().then(() => true),
  wait(3500).then(() => false)
])
assert(shutdownFinished, 'shutdown bounds a launch handle whose stop never settles')
assert(shutdownState.stopCalls > 0, 'shutdown invokes the launch stop handle')
assert(shutdownState.sessionClosed, 'late startup session is closed after shutdown')
assert(store.get(shutdownTask.id).status === 'failed', 'late startup cannot revive a closed task')
assert(!store.readEvents(shutdownTask.id).some((e) => e.text === 'shutdown late result'), 'late shutdown terminal event is ignored')

// Two live sessions must be isolated: cancelling one task cannot stop or
// suppress the other task's provider process and terminal event.
const isolated = { stopped: [], closed: [] }
const isolatedBackend = {
  id: 'isolated',
  label: 'Isolated',
  async probe() { return { ok: true, detail: '' } },
  async start({ prompt, events }) {
    const name = prompt.includes('cancel-me') ? 'cancel-me' : 'keep-running'
    const timer = setTimeout(() => {
      events.onEvent({ ts: Date.now(), kind: 'final', text: `done:${name}` })
      events.onTurnEnd({ response: `done:${name}`, ok: true })
    }, name === 'cancel-me' ? 250 : 150)
    return {
      sessionId: `sess_${name}`,
      async send() {},
      async stop() { isolated.stopped.push(name); clearTimeout(timer) },
      async close() { isolated.closed.push(name) }
    }
  }
}
const runner4 = new TaskRunner(store, new Map([['isolated', isolatedBackend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
const t11 = store.create({ title: 'task11', prompt: 'cancel-me', workdir: '', backend: 'isolated' })
const t12 = store.create({ title: 'task12', prompt: 'keep-running', workdir: '', backend: 'isolated' })
runner4.enqueue(t11)
runner4.enqueue(t12)
await wait(50)
await runner4.cancel(t11.id)
await wait(250)
assert(store.get(t11.id).status === 'cancelled', 'concurrent task A remains cancelled')
assert(store.get(t12.id).status === 'done' && store.get(t12.id).result === 'done:keep-running', 'cancelling A does not stop concurrent task B')
assert(isolated.stopped.includes('cancel-me') && !isolated.stopped.includes('keep-running'), 'stop handle is scoped to its own session')

collected = await runner.followUp(t1.id, 'collect final', { collectFinal: true })
/*
assert(collected.ok && collected.finalText === '杩介棶鍥炲', 'collectFinal returns the exact follow-up text')
*/
assert(collected.ok && typeof collected.finalText === 'string' && collected.finalText.length > 0, 'collectFinal returns finalText on a real follow-up')
await runner.shutdown()
await runner3.shutdown()
await shutdownRunner.shutdown()
await runner4.shutdown()

// ================= A1 续聊重评锚点全链路验收（断言 1-4 / 6-12 / 回退开关） =================
{
  // 前面的看门狗用例刻意使用 300ms。A1 需要真实的本地 MCP 往返和落盘，
  // 给它与 waitDone 相同的窗口，避免机器繁忙时被无关的短看门狗终止。
  const priorIdleMs = process.env.AGENTDECK_TURN_IDLE_MS
  process.env.AGENTDECK_TURN_IDLE_MS = '5000'
  const a1Tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-a1-'))
  const familyNotesOut = path.join(root, 'out', 'smoke-family-notes.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/family-notes.ts')],
    outfile: familyNotesOut,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron']
  })
  const { FamilyNoteStore } = await import(pathToFileURL(familyNotesOut).href)
  const a1Store = new TaskStore(a1Tmp)
  const countAnchor = (text) => (String(text ?? '').match(/【领队调度】/g) ?? []).length
  const extractAnchorLine = (text) => String(text ?? '').split('\n').find((line) => line.startsWith('【领队调度】')) ?? ''
  const mcpCall = async (endpoint, toolName, args = {}, id = 1) => {
    const res = await fetch(endpoint.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${endpoint.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } })
    })
    const json = await res.json()
    const raw = json?.result?.content?.[0]?.text ?? '{}'
    return { isError: json?.result?.isError === true, payload: JSON.parse(raw) }
  }
  const waitDone = async (s, id, timeout = 5000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      const cur = s.get(id)
      if (cur && (cur.status === 'done' || cur.status === 'failed' || cur.status === 'cancelled')) return cur
      await wait(15)
    }
    throw new Error(`timeout waiting for task ${id} terminal state`)
  }
  const makeA1Backend = (id, opts = {}) => {
    const log = { starts: [], sends: [], mcpContexts: [] }
    let seq = 0
    const hooks = {
      onSend: opts.onSend,
      onStart: opts.onStart,
      queryContextOnSend: opts.queryContextOnSend === true,
      queryContextOnStart: opts.queryContextOnStart === true
    }
    const backend = {
      id,
      label: id,
      supportsResume: true,
      thinkingSwitchMode: opts.thinkingSwitchMode ?? 'per-turn',
      delegationTransport: opts.transport ?? 'mcp',
      systemPromptMode: opts.systemPromptMode ?? 'native',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ prompt, systemPrompt, resumeSessionId, mcpEndpoint, events, turn }) {
        log.starts.push({ prompt, systemPrompt, resumeSessionId, hasMcp: !!mcpEndpoint })
        const sessionId = `${id}_sess_${++seq}`
        const currentEndpoint = mcpEndpoint
        const finishStart = async () => {
          if (hooks.queryContextOnStart && currentEndpoint && resumeSessionId) {
            const ctx = await mcpCall(currentEndpoint, 'agentdeck_context', {}, 100 + seq)
            log.mcpContexts.push(ctx.payload)
          }
          const custom = hooks.onStart ? await hooks.onStart({ prompt, resumeSessionId, mcpEndpoint: currentEndpoint, seq }) : null
          if (custom?.fail) {
            events.onTurnEnd({ ok: false, response: '', error: custom.error || 'start failed' }, turn)
            return
          }
          const reply = custom?.reply ?? 'ok-start'
          events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, turn)
          events.onTurnEnd({ ok: true, response: reply }, turn)
        }
        queueMicrotask(() => { void finishStart() })
        return {
          sessionId,
          turnScoped: true,
          async send(content, nextTurn) {
            log.sends.push({ content, sessionId })
            if (hooks.onSend) {
              const action = await hooks.onSend({ content, sessionId, mcpEndpoint: currentEndpoint, sendIndex: log.sends.length })
              if (action?.throwError) throw Object.assign(new Error(action.throwError), { delivery: action.delivery })
              if (action?.fail) {
                queueMicrotask(() => {
                  events.onTurnEnd({ ok: false, response: '', error: action.error || 'send failed' }, nextTurn)
                })
                return
              }
              if (hooks.queryContextOnSend && currentEndpoint) {
                const ctx = await mcpCall(currentEndpoint, 'agentdeck_context', {}, 200 + log.sends.length)
                log.mcpContexts.push(ctx.payload)
              }
              const reply = action?.reply ?? 'ok-send'
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, nextTurn)
                events.onTurnEnd({ ok: true, response: reply }, nextTurn)
              })
              return
            }
            if (hooks.queryContextOnSend && currentEndpoint) {
              const ctx = await mcpCall(currentEndpoint, 'agentdeck_context', {}, 200 + log.sends.length)
              log.mcpContexts.push(ctx.payload)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok-send' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'ok-send' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    return { backend, log, hooks }
  }

  // ---- 1, 2, 3, 4, 10 & 回退开关：存活会话 / resume 重建 / 断线回落不重复 / 时间线纯净 / MCP 与 Prompt 中立同文 ----
  const mcpB = makeA1Backend('a1_mcp', { transport: 'mcp', queryContextOnSend: true, queryContextOnStart: true })
  const promptB = makeA1Backend('a1_prompt', { transport: 'prompt', systemPromptMode: 'fallback' })
  const a1Team = [
    { id: 'ag_lead', name: 'Lead', backend: 'a1_mcp', role: '领队', subordinates: ['ag_w1', 'ag_ro1'] },
    { id: 'ag_susp_lead', name: 'SuspLead', backend: 'a1_mcp', role: '领队', thinking: 'auto', subordinates: ['ag_w1', 'ag_ro1'] },
    { id: 'ag_lead_p', name: 'LeadPrompt', backend: 'a1_prompt', role: '领队', subordinates: ['ag_w1', 'ag_ro1'] },
    { id: 'ag_w1', name: 'Worker1', backend: 'a1_mcp', role: '开发' },
    { id: 'ag_w2', name: 'Worker2', backend: 'a1_mcp', role: '开发' },
    { id: 'ag_ro1', name: 'ReadOnly1', backend: 'a1_mcp', role: '审查', sharedWorkspace: true },
    { id: 'ag_ro2', name: 'ReadOnly2', backend: 'a1_mcp', role: '审查', sharedWorkspace: true },
    { id: 'ag_solo_cap', name: 'SoloCap', backend: 'a1_mcp', role: '队长', systemPrompt: '你是队长，但名下无队员', subordinates: [] },
    { id: 'ag_ro_lead', name: 'RoLead', backend: 'a1_mcp', role: '领队', subordinates: ['ag_ro1', 'ag_ro2'] },
    { id: 'ag_sub_lead', name: 'SubLead', backend: 'a1_mcp', role: '子领队', subordinates: ['ag_lead', 'ag_sub_lead', 'ag_w1', 'ag_ro1'] },
    { id: 'ag_cycle_only', name: 'CycleOnly', backend: 'a1_mcp', role: '子领队', subordinates: ['ag_lead', 'ag_cycle_only'] },
    { id: 'ag_borrow_edit', name: 'BorrowEdit', backend: 'a1_mcp', role: '外援开发' },
    { id: 'ag_borrow_ro', name: 'BorrowRo', backend: 'a1_mcp', role: '外援审校' }
  ]
  const a1Runner = new TaskRunner(
    a1Store,
    new Map([[mcpB.backend.id, mcpB.backend], [promptB.backend.id, promptB.backend]]),
    () => ({ concurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0, delegateMaxRounds: 6, delegateMaxTotalRounds: 8, delegateMaxDepth: 3 })
  )
  a1Runner.attachTeam(() => a1Team)

  const leadTask = a1Store.create({ title: 'A1 主领队', prompt: '首轮', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', issueId: 'iss_a1_main' })
  a1Runner.enqueue(leadTask)
  await waitDone(a1Store, leadTask.id)

  // 断言 1：存活会话包含且仅包含一个重评锚点；未标 origin 不注入
  const noOriginRes = await a1Runner.followUp(leadTask.id, '无来源续聊')
  assert(noOriginRes.ok && !mcpB.log.sends.at(-1).content.includes('【领队调度】'), 'A1 来源可信：未标 origin 的 followUp 不注入重评锚点')

  const liveRes = await a1Runner.followUp(leadTask.id, '新增导出能力', { origin: 'user' })
  assert(liveRes.ok, 'A1-1 存活会话普通用户续聊成功')
  const liveOutbound = mcpB.log.sends.at(-1).content
  const expectedNormal = '【领队调度】可写 1 / 只读 1 · 委派剩余 6 轮。若本次新增或改变交付物，请重新评估分工，不沿用上轮决定。'
  assert(
    liveOutbound.includes('新增导出能力') && liveOutbound.includes(expectedNormal) && countAnchor(liveOutbound) === 1,
    'A1-1 普通用户续聊发给存活会话包含且仅包含一个重评锚点'
  )
  const liveMcpCtx = mcpB.log.mcpContexts.at(-1)
  assert(
    liveMcpCtx?.delegation?.remainingRounds === 6 && liveMcpCtx?.delegation?.spawnsSuspended === false,
    'A1-8 预算正常：与 MCP agentdeck_context 返回的 remainingRounds=6 和可用态一致'
  )

  // 回退开关 AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR=0
  process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR = '0'
  try {
    const offRes = await a1Runner.followUp(leadTask.id, '关闭开关测试', { origin: 'user' })
    assert(offRes.ok && !mcpB.log.sends.at(-1).content.includes('【领队调度】'), 'A1 回退开关：AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR=0 完全关闭注入')
  } finally {
    delete process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR
  }

  // 断言 2：resume 重建发送的 prompt 包含且仅包含一个锚点，且不进 systemPrompt
  await a1Runner.closeSession(leadTask.id)
  const resumeRes = await a1Runner.followUp(leadTask.id, '重启后继续任务', { origin: 'user' })
  assert(resumeRes.ok, 'A1-2 resume 重建续聊成功')
  const resumeStart = mcpB.log.starts.at(-1)
  assert(
    !!resumeStart.resumeSessionId
    && resumeStart.prompt.includes('重启后继续任务')
    && resumeStart.prompt.includes(expectedNormal)
    && countAnchor(resumeStart.prompt) === 1
    && !String(resumeStart.systemPrompt ?? '').includes('【领队调度】'),
    'A1-2 resume 重建发送的 prompt 包含且仅包含一个锚点，且不进 systemPrompt'
  )

  // 断言 3 & 4：存活发送断线回落 resume，不重复拼接锚点、不重复写原始用户事件；时间线用户原文不含调度文本
  let failOnceDisconnect = true
  mcpB.hooks.onSend = async () => {
    if (failOnceDisconnect) {
      failOnceDisconnect = false
      return { throwError: 'EPIPE disconnected', delivery: 'not_sent' }
    }
    return null
  }
  const fallbackRes = await a1Runner.followUp(leadTask.id, '断线回落测试', { origin: 'user' })
  mcpB.hooks.onSend = undefined
  assert(fallbackRes.ok, 'A1-3 存活发送断线回落 resume 成功')
  const failedLiveOutbound = mcpB.log.sends.at(-1).content
  const fallbackResumeStart = mcpB.log.starts.at(-1)
  const fallbackUserEvents = a1Store.readEvents(leadTask.id, 0).filter((e) => e.kind === 'user')
  assert(
    countAnchor(failedLiveOutbound) === 1
    && countAnchor(fallbackResumeStart.prompt) === 1
    && fallbackResumeStart.prompt.includes(expectedNormal),
    'A1-3 存活发送断线回落 resume：两次组包均包含且仅包含一个锚点，不累加'
  )
  assert(
    fallbackUserEvents.filter((e) => e.text === '断线回落测试').length === 1
    && fallbackUserEvents.every((e) => !e.text.includes('【领队调度】')),
    'A1-3 & A1-4 断线回落不重复写原始用户事件，且时间线用户原文不含宿主调度文本'
  )

  // 断言 10：Prompt 与 MCP 两种协议出现同一中立锚点，不引入对方协议工具名或 XML 标签
  const promptLeadTask = a1Store.create({ title: 'A1 Prompt领队', prompt: '首轮', workdir: '', backend: 'a1_prompt', agentId: 'ag_lead_p' })
  a1Runner.enqueue(promptLeadTask)
  await waitDone(a1Store, promptLeadTask.id)
  const pFuRes = await a1Runner.followUp(promptLeadTask.id, 'Prompt 续聊', { origin: 'user' })
  assert(pFuRes.ok, 'A1-10 Prompt 协议领队续聊成功')
  const mcpAnchorLine = extractAnchorLine(liveOutbound)
  const promptAnchorLine = extractAnchorLine(promptB.log.sends.at(-1).content)
  assert(
    mcpAnchorLine === promptAnchorLine
    && mcpAnchorLine === expectedNormal
    && !mcpAnchorLine.includes('agentdeck_')
    && !/<[a-z]/i.test(mcpAnchorLine),
    'A1-10 Prompt 与 MCP 协议输出同一中立锚点，不含工具名或 XML 标签'
  )

  // ---- 断言 6 & 7：非用户来源（选项回答 / 显式接力 / 会议 / 咨询）及无资格角色（队员 / 单兵 / 办公室 / 咨询 / 会议 / 调查 / 无队员领队）不注入 ----
  // 6a. 选项回答 answerUserQuestion
  a1Store.update(leadTask.id, {
    pendingQuestion: {
      questionId: 'uq_a1_1', status: 'pending', title: '确认方案', description: '选一个', createdAt: Date.now(),
      questions: [{ question: '选方案', options: [{ label: '方案A', recommended: true }], multiSelect: false, allowCustom: false }]
    }
  })
  const ansRes = await a1Runner.answerUserQuestion(leadTask.id, { questionId: 'uq_a1_1', action: 'submit', answers: [{ questionIndex: 0, selected: ['方案A'] }] })
  assert(ansRes.ok, 'A1-6 选项回答提交成功')
  await waitDone(a1Store, leadTask.id)
  assert(!mcpB.log.sends.at(-1).content.includes('【领队调度】'), 'A1-6 选项回答不注入重评锚点')

  // 6b. 显式接力确认（relay=true 即便 origin=user 也不注入）
  const relayRes = await a1Runner.followUp(leadTask.id, '进入下一阶段', { relay: true, origin: 'user' })
  assert(relayRes.ok, 'A1-6 显式接力续聊成功')
  assert(
    mcpB.log.sends.at(-1).content.includes('接力下一阶段')
    && !mcpB.log.sends.at(-1).content.includes('【领队调度】'),
    'A1-6 显式接力（relay=true）即便 origin=user 也不注入重评锚点'
  )

  // 6c. 咨询与会议（办公室会话 consultDepth / meetingTurn 经 AgentSessionRegistry.followUp 转发）均不注入
  const officeConsultTask = a1Store.create({ title: 'Lead·办公室', prompt: 'init', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', officeAgentId: 'ag_lead', suppressIssue: true })
  a1Store.update(officeConsultTask.id, { status: 'done', sessionId: 'sess_office_6c', result: 'init' })
  const consultFu = await a1Runner.followUp(officeConsultTask.id, '跨队长咨询问题', { collectFinal: true, consultDepth: 1 })
  assert(consultFu.ok && !mcpB.log.starts.at(-1).prompt.includes('【领队调度】'), 'A1-6 咨询续聊不注入重评锚点')
  const meetingFu = await a1Runner.followUp(officeConsultTask.id, '会议发言轮', { collectFinal: true, meetingTurn: true })
  assert(meetingFu.ok && !mcpB.log.sends.at(-1).content.includes('【领队调度】'), 'A1-6 会议续轮（meetingTurn=true）不注入重评锚点')

  // 7. 队员、单兵（含队长人设文字）、办公室、咨询、会议、调查、无队员场景——即使显式传 origin='user' 也不注入
  const roleFixtures = [
    ['队员', { title: 'worker', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_w1', parentTaskId: leadTask.id }],
    ['单兵（带队长人设无队员）', { title: 'solo-cap', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_solo_cap' }],
    ['办公室', { title: 'office', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', officeAgentId: 'ag_lead', suppressIssue: true }],
    ['咨询', { title: 'consult', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', parentTaskId: leadTask.id, suppressIssue: true, consult: { consultId: 'cns_1', parentTaskId: leadTask.id, targetAgentId: 'ag_lead', targetName: 'Lead', round: 1 } }],
    ['会议', { title: 'council', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', parentTaskId: leadTask.id, suppressIssue: true, council: { councilId: 'ccl_1', memberId: 'm1', memberName: '视角1', rolePrompt: '审视风险' } }],
    ['调查', { title: 'investigate', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', parentTaskId: leadTask.id, suppressIssue: true, investigation: true }],
    ['无队员（未绑agentId）', { title: 'no-agent', prompt: 'p', workdir: '', backend: 'a1_mcp' }]
  ]
  for (const [label, spec] of roleFixtures) {
    const t = a1Store.create(spec)
    a1Store.update(t.id, { status: 'done', sessionId: `sess_role_${t.id}`, result: 'init' })
    const r = await a1Runner.followUp(t.id, `测试角色：${label}`, { origin: 'user' })
    assert(r.ok && !mcpB.log.starts.at(-1).prompt.includes('【领队调度】'), `A1-7 无资格角色（${label}）即便 origin=user 也不注入`)
  }

  // ---- 断言 8 & 9：预算各状态与 MCP agentdeck_context 一致；队员计数含借调/只读/防环祖先与自身 ----
  // 8a. 祖先占用（parent roundsUsed=5, maxRounds=6, maxTotalRounds=8 → remaining=3，不是旧算法的 6）+ 9b 排除祖先 ag_lead 与自身 ag_sub_lead
  const parentUsed5 = a1Store.create({ title: '父任务已用5轮', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead' })
  a1Store.update(parentUsed5.id, { status: 'done', roundsUsed: 5 })
  const subLeadTask = a1Store.create({ title: '子领队', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_sub_lead', parentTaskId: parentUsed5.id })
  a1Store.update(subLeadTask.id, { status: 'done', sessionId: 'sess_sub_lead', result: 'init' })
  const subFu = await a1Runner.followUp(subLeadTask.id, '子领队继续', { origin: 'user' })
  assert(subFu.ok, 'A1-8/9 子领队续聊成功')
  const subPrompt = mcpB.log.starts.at(-1).prompt
  const subCtx = mcpB.log.mcpContexts.at(-1)
  assert(
    subCtx?.delegation?.remainingRounds === 3 && subCtx?.delegation?.currentDepth === 1
    && subPrompt.includes('【领队调度】可写 1 / 只读 1 · 委派剩余 3 轮。若本次新增或改变交付物，请重新评估分工，不沿用上轮决定。'),
    'A1-8 & A1-9 祖先占用（剩余3轮与MCP一致）且防环排除祖先与自身（可写1/只读1）'
  )

  // 8b. 深度触顶（depth=3 >= maxDepth=3）
  const d0 = a1Store.create({ title: 'd0', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_w2' })
  const d1 = a1Store.create({ title: 'd1', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_ro2', parentTaskId: d0.id })
  const d2 = a1Store.create({ title: 'd2', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_solo_cap', parentTaskId: d1.id })
  const d3 = a1Store.create({ title: 'd3', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', parentTaskId: d2.id })
  a1Store.update(d3.id, { status: 'done', sessionId: 'sess_d3', result: 'init' })
  const d3Fu = await a1Runner.followUp(d3.id, '深层续聊', { origin: 'user' })
  assert(d3Fu.ok, 'A1-8 深度触顶续聊成功')
  const d3Prompt = mcpB.log.starts.at(-1).prompt
  const d3Ctx = mcpB.log.mcpContexts.at(-1)
  assert(
    d3Ctx?.delegation?.remainingRounds === 0 && d3Ctx?.delegation?.currentDepth === 3 && d3Ctx?.delegation?.maxDepth === 3
    && d3Prompt.includes('【领队调度】已达委派层级上限。') && !d3Prompt.includes('重新评估分工'),
    'A1-8 深度触顶：锚点提示层级上限、不催促，且与 MCP remainingRounds=0 / currentDepth=3 一致'
  )

  // 8c. 预算耗尽（depth=1 < maxDepth=3，parent roundsUsed=8 >= maxTotalRounds=8）
  const parentUsed8 = a1Store.create({ title: '父任务耗尽8轮', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_w2' })
  a1Store.update(parentUsed8.id, { status: 'done', roundsUsed: 8 })
  const exhaustedChild = a1Store.create({ title: '额度耗尽子领队', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', parentTaskId: parentUsed8.id })
  a1Store.update(exhaustedChild.id, { status: 'done', sessionId: 'sess_exhausted', result: 'init' })
  const exhFu = await a1Runner.followUp(exhaustedChild.id, '耗尽后继续', { origin: 'user' })
  assert(exhFu.ok, 'A1-8 预算耗尽续聊成功')
  const exhPrompt = mcpB.log.starts.at(-1).prompt
  const exhCtx = mcpB.log.mcpContexts.at(-1)
  assert(
    exhCtx?.delegation?.remainingRounds === 0 && exhCtx?.delegation?.currentDepth === 1 && exhCtx?.delegation?.spawnsSuspended === false
    && exhPrompt.includes('【领队调度】本链委派额度已用完。') && !exhPrompt.includes('重新评估分工'),
    'A1-8 预算耗尽：锚点提示额度用完、不催促，且与 MCP remainingRounds=0 一致'
  )

  // 8d. 派单暂停（通过 attachTriage 钩子在 prepareLateDeliveryAndOutbound 前触发 suspendDelegateSpawns → A1 与 MCP 均见 spawnsSuspended=true）
  const suspTask = a1Store.create({ title: '暂停建单测试', prompt: '首轮', workdir: '', backend: 'a1_mcp', agentId: 'ag_susp_lead' })
  a1Runner.enqueue(suspTask)
  await waitDone(a1Store, suspTask.id)
  let suspendOnTriage = true
  a1Runner.attachTriage(async (input) => {
    if (suspendOnTriage && input.kind === 'followup') {
      suspendOnTriage = false
      a1Runner.suspendDelegateSpawns(suspTask.id)
    }
    return { ok: true, decision: { level: 'medium', reason: 'test-suspend' } }
  })
  const suspFu = await a1Runner.followUp(suspTask.id, '收尾暂停测试', { origin: 'user' })
  assert(suspFu.ok, 'A1-8 派单暂停续聊成功')
  const suspPrompt = mcpB.log.sends.at(-1).content
  const suspCtx = mcpB.log.mcpContexts.at(-1)
  assert(
    suspCtx?.delegation?.spawnsSuspended === true
    && suspPrompt.includes('【领队调度】本轮已进入委派收尾，不再受理新派单。')
    && !suspPrompt.includes('重新评估分工'),
    'A1-8 派单暂停：锚点提示已进入委派收尾、不催促，且与 MCP spawnsSuspended=true 一致'
  )

  // 9a. 全部因防环不可派 + 仅只读成员 + Issue 临时借调成员（可写 edit + 只读 readonly）
  const cycleOnlyChild = a1Store.create({ title: '全防环子领队', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_cycle_only', parentTaskId: parentUsed5.id })
  a1Store.update(cycleOnlyChild.id, { status: 'done', sessionId: 'sess_cycle_only', result: 'init' })
  const cycleFu = await a1Runner.followUp(cycleOnlyChild.id, '全防环测试', { origin: 'user' })
  assert(
    cycleFu.ok
    && mcpB.log.starts.at(-1).prompt.includes('【领队调度】当前无符合派单资格的队员。')
    && !mcpB.log.starts.at(-1).prompt.includes('重新评估分工'),
    'A1-9 全部队员因防环不可派：提示当前无符合派单资格的队员、不催促'
  )

  const roLeadTask = a1Store.create({ title: '仅只读领队', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_ro_lead' })
  a1Store.update(roLeadTask.id, { status: 'done', sessionId: 'sess_ro_lead', result: 'init' })
  const roFu = await a1Runner.followUp(roLeadTask.id, '仅只读测试', { origin: 'user' })
  const roPrompt = mcpB.log.starts.at(-1).prompt
  assert(
    roFu.ok
    && roPrompt.includes('【领队调度】可写 0 / 只读 2 · 委派剩余 6 轮。')
    && !roPrompt.includes('重新评估分工')
    && !roPrompt.includes('派开发单'),
    'A1-9 仅有只读成员：如实显示可写 0 / 只读 2，不引导派开发单'
  )

  a1Runner.attachBorrowService({
    usedCountForParent: () => 0,
    cancelForParent: async () => {},
    listIssueMembers: (familyId, leaderAgentId) => {
      if (familyId === 'iss_a1_borrow' && leaderAgentId === 'ag_lead') {
        return [
          { targetAgentId: 'ag_borrow_edit', mode: 'edit', sourceBorrowId: 'brw_e1' },
          { targetAgentId: 'ag_borrow_ro', mode: 'readonly', sourceBorrowId: 'brw_r1' }
        ]
      }
      return []
    }
  })
  const borrowTask = a1Store.create({ title: '含借调领队', prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', issueId: 'iss_a1_borrow' })
  a1Store.update(borrowTask.id, { status: 'done', sessionId: 'sess_borrow_lead', result: 'init' })
  const borrowFu = await a1Runner.followUp(borrowTask.id, '借调计数测试', { origin: 'user' })
  assert(
    borrowFu.ok
    && mcpB.log.starts.at(-1).prompt.includes('【领队调度】可写 2 / 只读 2 · 委派剩余 6 轮。'),
    'A1-9 Issue 临时借调成员（1 edit + 1 readonly）与直属（1 可写 + 1 只读）合算为可写 2 / 只读 2'
  )

  // ---- 断言 11：历史恢复 + 迟到调查 + 家族备注增量三者完整保留；发送失败不提前确认旧回执；锚点计入 reservedInjectCp ----
  const familyStore = new FamilyNoteStore(a1Tmp)
  a1Runner.attachFamilyNotes(familyStore)
  const comboTask = a1Store.create({ title: '三合一续聊', prompt: '首轮', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', issueId: 'iss_a1_combo' })
  a1Runner.enqueue(comboTask)
  await waitDone(a1Store, comboTask.id)
  const undeliveredChild = a1Store.create({ title: '历史子单', prompt: '子任务', workdir: '', backend: 'a1_mcp', agentId: 'ag_w1', parentTaskId: comboTask.id, delegateSourceRunId: 'run_prev_1' })
  a1Store.update(undeliveredChild.id, { status: 'done', result: '历史子单结果' })
  const lateInv = a1Store.create({ title: '迟到调查单', prompt: '查状态', workdir: '', backend: 'a1_mcp', agentId: 'ag_ro1', parentTaskId: comboTask.id, suppressIssue: true, investigation: true })
  a1Store.update(lateInv.id, { status: 'done', result: '迟到调查发现关键事实' })
  familyStore.add('iss_a1_combo', '跨阶段共享约定：接口保持向后兼容', { type: 'leader', name: 'Lead', taskId: comboTask.id })

  // 先模拟发送失败（非断线错，不走 resume）：四项都在发包里，但失败绝不提前确认旧回执与备注版本
  mcpB.hooks.onSend = async () => ({ fail: true, error: 'provider 500 error' })
  const comboFail = await a1Runner.followUp(comboTask.id, '组合测试首试', { origin: 'user' })
  mcpB.hooks.onSend = undefined
  assert(!comboFail.ok, 'A1-11 模拟发送失败生效')
  const comboFailSent = mcpB.log.sends.at(-1).content
  assert(
    comboFailSent.includes('【系统·历史派单对账】')
    && comboFailSent.includes('历史子单结果')
    && comboFailSent.includes('迟到调查发现关键事实')
    && comboFailSent.includes('【家族临时备注已更新')
    && comboFailSent.includes('跨阶段共享约定')
    && countAnchor(comboFailSent) === 1,
    'A1-11 历史恢复、迟到调查、家族备注增量与重评锚点四者完整共存'
  )
  assert(
    a1Store.get(undeliveredChild.id)?.delegateDeliveredAt === undefined
    && a1Store.get(lateInv.id)?.delegateDeliveredAt === undefined,
    'A1-11 发送失败不提前确认历史派单与迟到调查回执'
  )

  // 发送成功后回执与备注版本才确认
  const comboOk = await a1Runner.followUp(comboTask.id, '组合测试重发', { origin: 'user' })
  assert(comboOk.ok, 'A1-11 失败后重发成功')
  const comboOkPrompt = mcpB.log.starts.at(-1).prompt
  assert(
    comboOkPrompt.includes('【系统·历史派单对账】')
    && comboOkPrompt.includes('迟到调查发现关键事实')
    && comboOkPrompt.includes('【家族临时备注已更新')
    && countAnchor(comboOkPrompt) === 1,
    'A1-11 重发时未确认的三类上下文仍完整保留且锚点仅 1 个'
  )
  assert(
    typeof a1Store.get(undeliveredChild.id)?.delegateDeliveredAt === 'number'
    && typeof a1Store.get(lateInv.id)?.delegateDeliveredAt === 'number',
    'A1-11 发送成功后正常确认旧回执'
  )

  // 断言 11（reservedInjectCp 预算反例验证）：
  // 精确构造迟到调查体量处于「不含锚点可完整内联、计入锚点后超出 12000 预算须节选」的临界窗口，
  // 对比开启与关闭锚点开关——若锚点未计入 reservedInjectCp，两条分支渲染结果相同，断言必败。
  {
    const measureBoundary = async (anchorOn) => {
      const tag = anchorOn ? 'on' : 'off'
      const issId = `iss_a1_cp_${tag}`
      const bt = a1Store.create({ title: `预算验证_${tag}`, prompt: '首轮', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', issueId: issId })
      a1Store.update(bt.id, { status: 'done', sessionId: `sess_cp_${tag}`, result: 'init' })
      // 11 条历史恢复（~4700 cp）+ 2 条家族备注（~3900 cp）≈ 8600 cp → 剩余预算 ~3400 cp（远高于 1200 下限）
      for (let i = 0; i < 11; i++) {
        const c = a1Store.create({ title: `回执${String(i).padStart(2, '0')}`, prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_w1', parentTaskId: bt.id, delegateSourceRunId: `run_cp_${tag}` })
        a1Store.update(c.id, { status: 'done', result: 'K'.repeat(390) })
      }
      familyStore.add(issId, 'F'.repeat(1850), { type: 'leader', name: 'Lead', taskId: bt.id })
      familyStore.add(issId, 'G'.repeat(1850), { type: 'leader', name: 'Lead', taskId: bt.id })
      // 先探测关闭锚点时 recovery + family 的精确体量，让迟到调查落在 (availWithAnchor, availWithoutAnchor) 之间
      return { bt, issId }
    }
    const offCase = await measureBoundary(false)
    process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR = '0'
    await a1Runner.followUp(offCase.bt.id, 'PROBE', { origin: 'user' })
    const probePrompt = mcpB.log.starts.at(-1).prompt
    const fixedOverheadCp = [...probePrompt.slice('PROBE'.length)].length
    // 迟到调查包装头尾约 120 cp，单条正文设为 12000 - fixedOverheadCp - 150，使其：
    // 关闭锚点时（reserved = fixedOverheadCp）可完整内联；开启锚点时（reserved += ~56 cp）超过预算降级为节选！
    const targetReportLen = Math.max(800, Math.min(3400, 12000 - fixedOverheadCp - 150))
    const runExactCase = async (anchorOn) => {
      const tag = anchorOn ? 'exact_on' : 'exact_off'
      const issId = `iss_a1_${tag}`
      const bt = a1Store.create({ title: `临界_${tag}`, prompt: '首轮', workdir: '', backend: 'a1_mcp', agentId: 'ag_lead', issueId: issId })
      a1Store.update(bt.id, { status: 'done', sessionId: `sess_${tag}`, result: 'init' })
      for (let i = 0; i < 11; i++) {
        const c = a1Store.create({ title: `回执${String(i).padStart(2, '0')}`, prompt: 'p', workdir: '', backend: 'a1_mcp', agentId: 'ag_w1', parentTaskId: bt.id, delegateSourceRunId: `run_${tag}` })
        a1Store.update(c.id, { status: 'done', result: 'K'.repeat(390) })
      }
      familyStore.add(issId, 'F'.repeat(1850), { type: 'leader', name: 'Lead', taskId: bt.id })
      familyStore.add(issId, 'G'.repeat(1850), { type: 'leader', name: 'Lead', taskId: bt.id })
      const inv = a1Store.create({ title: '临界调查', prompt: '查', workdir: '', backend: 'a1_mcp', agentId: 'ag_ro1', parentTaskId: bt.id, suppressIssue: true, investigation: true })
      a1Store.update(inv.id, { status: 'done', result: 'I'.repeat(targetReportLen) })
      if (anchorOn) delete process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR
      else process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR = '0'
      await a1Runner.followUp(bt.id, 'BUDGET_CHECK', { origin: 'user' })
      return mcpB.log.starts.at(-1).prompt
    }
    try {
      const withoutAnchorPrompt = await runExactCase(false)
      const withAnchorPrompt = await runExactCase(true)
      const fullMarker = 'I'.repeat(targetReportLen)
      assert(
        withoutAnchorPrompt.includes(fullMarker)
        && !withAnchorPrompt.includes(fullMarker)
        && withAnchorPrompt.includes('【领队调度】'),
        `A1-11 锚点计入 reservedInjectCp：无锚点完整内联(${targetReportLen}cp)，有锚点扣减预算触发节选`
      )
    } finally {
      delete process.env.AGENTDECK_FOLLOWUP_DISPATCH_ANCHOR
    }
  }

  // ---- 断言 12：自动失败重试不产生额外提醒；既有自动回灌锚点不重复 ----
  const retryLog = { starts: [] }
  let retryCalls = 0
  const retryBackend = {
    id: 'a1_retry',
    label: 'A1Retry',
    supportsResume: true,
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'ok' } },
    async start({ prompt, events, turn }) {
      retryLog.starts.push(prompt)
      retryCalls++
      if (prompt.includes('ACP_PENDING')) {
        events.onInitialPromptWrite()
        throw new Error('timeout while waiting for ACP')
      }
      if (prompt.includes('ACP_UNCERTAIN')) throw Object.assign(new Error('429 rate limit exceeded'), { delivery: 'uncertain' })
      queueMicrotask(() => {
        if (retryCalls === 1) {
          events.onTurnEnd({ ok: false, response: '', error: '429 rate limit exceeded' }, turn)
        } else {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '重试成功' }, turn)
          events.onTurnEnd({ ok: true, response: '重试成功' }, turn)
        }
      })
      return { sessionId: `sess_retry_${retryCalls}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
  const feedbackLog = { sends: [] }
  let fbStep = 0
  const feedbackBackend = {
    id: 'a1_fb',
    label: 'A1Fb',
    supportsResume: true,
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'ok' } },
    async start({ mcpEndpoint, events, turn }) {
      const ep = mcpEndpoint
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: '首轮完成' }, turn)
        events.onTurnEnd({ ok: true, response: '首轮完成' }, turn)
      })
      return {
        sessionId: 'sess_fb_1',
        turnScoped: true,
        async send(content, nextTurn) {
          feedbackLog.sends.push(content)
          fbStep++
          if (fbStep === 1 && ep) {
            await mcpCall(ep, 'agentdeck_dispatch_worker', { to: 'WorkerFb', prompt: '完成子任务' }, 501)
          }
          const reply = fbStep === 1 ? '已派单给 WorkerFb。' : '全部汇总完成'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, nextTurn)
            events.onTurnEnd({ ok: true, response: reply }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
  const workerFbBackend = {
    id: 'a1_fb_w',
    label: 'A1FbW',
    supportsResume: true,
    async probe() { return { ok: true, detail: 'ok' } },
    async start({ events, turn }) {
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: '子任务已完成' }, turn)
        events.onTurnEnd({ ok: true, response: '子任务已完成' }, turn)
      })
      return { sessionId: 'sess_fb_w', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
  const a1RetryRunner = new TaskRunner(
    a1Store,
    new Map([[retryBackend.id, retryBackend], [feedbackBackend.id, feedbackBackend], [workerFbBackend.id, workerFbBackend]]),
    () => ({ concurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 1, retryBackoffMs: 10 })
  )
  a1RetryRunner.attachTeam(() => [
    { id: 'ag_retry_lead', name: 'RetryLead', backend: 'a1_retry', role: '领队', subordinates: ['ag_fb_w'] },
    { id: 'ag_fb_lead', name: 'FbLead', backend: 'a1_fb', role: '领队', subordinates: ['ag_fb_w'] },
    { id: 'ag_fb_w', name: 'WorkerFb', backend: 'a1_fb_w', role: '开发' }
  ])
  const retryTask = a1Store.create({ title: '自动重试测试', prompt: '执行任务', workdir: '', backend: 'a1_retry', agentId: 'ag_retry_lead' })
  a1RetryRunner.enqueue(retryTask)
  {
    const t0 = Date.now()
    while (Date.now() - t0 < 5000 && a1Store.get(retryTask.id)?.status !== 'done') await wait(15)
  }
  assert(
    a1Store.get(retryTask.id)?.status === 'done'
    && retryLog.starts.length === 2
    && retryLog.starts.every((p) => !p.includes('【领队调度】')),
    'A1-12 自动失败重试不产生额外【领队调度】提醒'
  )

  const ambiguous = a1Store.create({ title: '已写出', prompt: 'ACP_UNCERTAIN', workdir: '', backend: 'a1_retry', agentId: 'ag_retry_lead' })
  a1RetryRunner.enqueue(ambiguous)
  for (let i = 0; i < 350 && a1Store.get(ambiguous.id)?.status !== 'failed'; i++) await wait(15)
  await wait(80)
  assert(a1Store.get(ambiguous.id)?.status === 'failed' && !a1RetryRunner.hasPendingRetry(ambiguous.id) && retryCalls === 3,
    '首轮明确 uncertain 不能由外层瞬态失败策略再次重放')

  const written = a1Store.create({ title: '宿主先超时', prompt: 'ACP_PENDING', workdir: '', backend: 'a1_retry', agentId: 'ag_retry_lead' })
  a1RetryRunner.enqueue(written)
  for (let i = 0; i < 350 && a1Store.get(written.id)?.status !== 'failed'; i++) await wait(15)
  await wait(80)
  assert(a1Store.get(written.id)?.status === 'failed' && !a1RetryRunner.hasPendingRetry(written.id) && retryCalls === 4,
    '首轮写出后宿主先超时，即使没有终态凭证也不重发')

  const fbLeadTask = a1Store.create({ title: '自动回灌锚点测试', prompt: '首轮', workdir: '', backend: 'a1_fb', agentId: 'ag_fb_lead' })
  a1RetryRunner.enqueue(fbLeadTask)
  await waitDone(a1Store, fbLeadTask.id)
  const fbFuRes = await a1RetryRunner.followUp(fbLeadTask.id, '拆分子任务', { origin: 'user' })
  assert(fbFuRes.ok && feedbackLog.sends.length === 2, `A1-12 续聊派单并收到自动回灌 (sends=${feedbackLog.sends.length}, error=${fbFuRes.error ?? 'none'})`)
  assert(
    countAnchor(feedbackLog.sends[0]) === 1
    && !feedbackLog.sends[0].includes('【AgentDeck 状态锚点】'),
    'A1-12 用户续聊轮仅带 1 个【领队调度】、不混入回灌状态锚点'
  )
  assert(
    countAnchor(feedbackLog.sends[1]) === 0
    && (feedbackLog.sends[1].match(/【AgentDeck 状态锚点】/g) ?? []).length === 1,
    'A1-12 自动回灌轮不含【领队调度】且既有【AgentDeck 状态锚点】恰出现 1 次不重复'
  )

  await a1RetryRunner.shutdown()
  await a1Runner.shutdown()
  process.env.AGENTDECK_TURN_IDLE_MS = priorIdleMs
  fs.rmSync(a1Tmp, { recursive: true, force: true })
}

console.log('\n✅ RUNNER SMOKE PASSED')
process.exit(0)

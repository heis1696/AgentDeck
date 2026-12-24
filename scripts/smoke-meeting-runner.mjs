// 团队会议 v3 真实执行层可靠性冒烟（真实 TaskRunner + AgentSessionRegistry + TaskStore + 假后端）
// 覆盖真实竞态与故障注入场景（P0-1 / P0-2 / P1-1 / P1-4）以及「不等了」经真实执行层的迟到发言，全部使用短超时与注入控制。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-runner-'))
const bundle = async (source, name) => {
  const outfile = path.join(tmpRoot, `${name}.cjs`)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [{ TaskRunner }, { TaskStore }, { TaskService }, { MeetingController }, { MeetingStore }, { AgentSessionRegistry }, { isSessionInvalidError }] = await Promise.all([
  bundle('src/main/runner.ts', 'runner'),
  bundle('src/main/store.ts', 'store'),
  bundle('src/main/task-service.ts', 'task-service'),
  bundle('src/main/meeting-controller.ts', 'meeting-controller'),
  bundle('src/main/meeting-store.ts', 'meeting-store'),
  bundle('src/main/agent-sessions.ts', 'agent-sessions'),
  bundle('src/main/session-errors.ts', 'session-errors')
])

let total = 0
const failures = []
const unhandledRejections = []
process.on('unhandledRejection', (reason) => {
  unhandledRejections.push(String(reason))
})

const check = (condition, label) => {
  total++
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) {
    process.exitCode = 1
    failures.push(label)
  }
}
const section = (title) => console.log(`\n${title}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`)
    await sleep(5)
  }
}
const bounded = async (promise, ms, label) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`bounded timeout (${ms}ms): ${label}`)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
const defer = () => {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const speech = (text, data = { ops: [] }) => `${text}\n<meeting-data>${JSON.stringify(data)}</meeting-data>`
const detectPhase = (content) => {
  const title = /【系统·会议·(?:点子会|评审会)·(.+?)】/.exec(content ?? '')?.[1]
  if (!title) return 'bootstrap'
  if (title === '先问你') return 'questions'
  if (title === '第一轮') return 'first'
  if (title.startsWith('第 ')) return 'lap'
  return 'final'
}
const threeMembers = [{ agentId: 'alpha' }, { agentId: 'beta' }, { agentId: 'gamma' }]

/**
 * 构造真实 TaskRunner + AgentSessionRegistry + TaskStore + MeetingController 夹具。
 * 假后端支持：
 * - 模拟服务端远端会话表（liveRemoteSessions），支持 detach（保留远端会话）与 close（销毁远端会话）；
 * - 模拟单成员 bootstrap 挂起（bootstrapHang[agent]）、send 永不返回（neverReturnSend[agent]）；
 * - 模拟远端会话被销毁导致 resume 报 HTTP 404 session not found；
 * - 记录全部 prompt、sessionId、detach/close/stop/terminate 调用。
 */
function makeRealHarness(name, opts = {}) {
  const dir = path.join(tmpRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  const store = new TaskStore(dir)
  const service = new TaskService({ store })
  const liveRemoteSessions = new Set()
  const log = {
    starts: [],
    sends: [],
    stops: [],
    detaches: [],
    closes: [],
    comments: [],
    terminateCalls: [],
    releaseCalls: []
  }
  let seq = 0
  const cfg = {
    supportsDetach: opts.supportsDetach ?? true,
    bootstrapGates: opts.bootstrapGates ?? {},
    sendGates: opts.sendGates ?? {},
    neverReturnSend: new Set(opts.neverReturnSend ?? []),
    respond: opts.respond,
    closeFailsFor: new Set(opts.closeFailsFor ?? []),
    detachBehavior: opts.detachBehavior,
    closeBehavior: opts.closeBehavior,
    // 任务1：resume 阶段失败注入队列（每项为 string 或 ({agent, resumeSessionId}) => string，按次消费）
    resumeFailures: opts.resumeFailures ?? [],
    // 任务1：模拟非 detach 后端（claude/codex 等 CLI）本地句柄关闭后远端会话仍可按 ID 恢复
    remoteSurvivesClose: opts.remoteSurvivesClose ?? false
  }

  const defaultRespond = (agent, phase) => speech(`${agent} 在${phase}的发言`, phase === 'questions' ? { question: `${agent} 想问什么` } : { ops: [] })
  const agentFromPrompt = (prompt, taskId) => {
    const t = taskId ? store.get(taskId) : null
    if (t?.agentId) return t.agentId
    if (prompt.includes('Beta')) return 'beta'
    if (prompt.includes('Gamma')) return 'gamma'
    if (prompt.includes('Alpha')) return 'alpha'
    return 'unknown'
  }

  const backend = {
    id: 'fake-meeting-srv',
    label: 'Fake Meeting Server',
    supportsResume: true,
    ...(opts.delegationTransport ? { delegationTransport: opts.delegationTransport } : {}),
    async probe() { return { ok: true, detail: 'ok' } },
    async start({ prompt, events, turn, resumeSessionId, taskId }) {
      const agent = agentFromPrompt(prompt, taskId)
      const isResume = Boolean(resumeSessionId)
      if (isResume) {
        // 任务1失败注入：恢复会话时按队列逐个抛出注入错误（临时错误不得销毁会话，真失效才重建一次）
        const injected = cfg.resumeFailures.shift()
        if (injected) {
          const message = typeof injected === 'function' ? injected({ agent, resumeSessionId }) : injected
          log.starts.push({ agent, taskId, resumeSessionId, isResume: true, injected: message })
          throw new Error(message)
        }
        if (!liveRemoteSessions.has(resumeSessionId)) {
          log.starts.push({ agent, taskId, resumeSessionId, isResume: true, failed: '404' })
          throw new Error(`OpenCode HTTP 404: session not found (${resumeSessionId})`)
        }
      }
      const sessionId = isResume ? resumeSessionId : `srv_sess_${agent}_${++seq}`
      liveRemoteSessions.add(sessionId)
      log.starts.push({ agent, taskId, sessionId, isResume, phase: detectPhase(prompt), prompt })

      let launchStopped = false
      const launchStopGate = defer()
      events.onLaunch?.({
        stop: async () => {
          launchStopped = true
          launchStopGate.resolve()
        }
      })

      if (!isResume && cfg.bootstrapGates[agent]) {
        await Promise.race([cfg.bootstrapGates[agent].promise, launchStopGate.promise])
        if (launchStopped) {
          liveRemoteSessions.delete(sessionId)
          throw new Error('launch stopped during bootstrap')
        }
      }

      const emitTurn = async (content, stamp, isFirst) => {
        const phase = isFirst ? (isResume ? detectPhase(prompt) : 'bootstrap') : detectPhase(content)
        const payload = isFirst ? prompt : content
        if (!isFirst || isResume) {
          log.sends.push({ agent, taskId, sessionId, phase, content: payload, isResume })
        }
        if (phase !== 'bootstrap' && cfg.neverReturnSend.has(agent)) {
          // 刻意永不 resolve、也不触发 onTurnEnd（模拟后端 send 卡死）
          await new Promise(() => {})
          return
        }
        if (phase !== 'bootstrap' && cfg.sendGates[agent]) {
          await cfg.sendGates[agent].promise
        }
        let text
        if (phase === 'bootstrap') {
          text = '已就绪'
        } else if (cfg.respond) {
          const out = await cfg.respond({ agent, phase, content: payload, sessionId, taskId, isResume })
          if (out && typeof out === 'object' && out.ok === false) {
            events.onTurnEnd({ ok: false, response: '', error: out.error || 'forced error' }, stamp)
            return
          }
          text = out ?? defaultRespond(agent, phase)
        } else {
          text = defaultRespond(agent, phase)
        }
        events.onEvent({ ts: Date.now(), kind: 'final', text }, stamp)
        events.onTurnEnd({ ok: true, response: text }, stamp)
      }

      setTimeout(() => { void emitTurn(undefined, turn, true).catch(() => {}) }, 2)

      let detachAttempts = 0
      let closeAttempts = 0
      const session = {
        sessionId,
        turnScoped: true,
        async send(content, stamp) {
          await emitTurn(content, stamp, false)
        },
        async stop() {
          log.stops.push({ agent, sessionId })
        },
        ...(cfg.supportsDetach ? {
          async detach() {
            const attempt = ++detachAttempts
            log.detaches.push({ agent, sessionId, attempt })
            if (cfg.detachBehavior) {
              await cfg.detachBehavior({ agent, sessionId, attempt })
            }
          }
        } : {}),
        async close() {
          const attempt = ++closeAttempts
          log.closes.push({ agent, sessionId, attempt })
          if (cfg.closeBehavior) {
            await cfg.closeBehavior({ agent, sessionId, attempt })
          }
          if (cfg.closeFailsFor.has(agent)) throw new Error(`close failed for ${agent}`)
          if (!cfg.remoteSurvivesClose) liveRemoteSessions.delete(sessionId)
        }
      }
      return session
    }
  }

  const agents = [
    { id: 'alpha', name: 'Alpha', backend: backend.id, role: '队长' },
    { id: 'beta', name: 'Beta', backend: backend.id, role: '队长' },
    { id: 'gamma', name: 'Gamma', backend: backend.id, role: '队长' }
  ]
  const runner = new TaskRunner(
    store,
    new Map([[backend.id, backend]]),
    () => ({
      concurrency: 6,
      workerConcurrency: 6,
      mode: 'yolo',
      notify: false,
      terminationTimeoutMs: opts.terminationTimeoutMs ?? 500,
      turnTimeoutMinutes: 60
    }),
    opts.getSharedDir
  )
  runner.attachTeam(() => agents)
  const offices = new AgentSessionRegistry({
    store,
    taskService: service,
    runner,
    getAgents: () => agents,
    waitPollMs: 5,
    waitTimeoutMs: opts.waitTimeoutMs ?? 15_000
  })

  const meetingStore = opts.meetingStoreFactory ? opts.meetingStoreFactory(dir) : new MeetingStore(dir)
  const controller = new MeetingController({
    store: meetingStore,
    offices,
    getAgents: () => agents,
    taskStore: store,
    issueExists: () => true,
    addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
      log.comments.push({ issueId, content, authorId, meetingId, sourceTurnId })
    },
    cancelTask: async (taskId) => {
      log.terminateCalls.push(taskId)
      return runner.terminateTask(taskId)
    },
    ...(typeof runner.detachTaskSession === 'function' ? {
      releaseSession: async (taskId) => {
        log.releaseCalls.push(taskId)
        return runner.detachTaskSession(taskId)
      }
    } : {}),
    deleteTaskData: async (meeting, tasks) => {
      const ok = await service.deleteTerminalCascade(
        tasks.map((t) => t.id),
        (tid) => runner.forget(tid),
        (current) => current.every((t) => t.meetingId === meeting.id)
      )
      return ok ? { ok: true } : { ok: false, error: 'delete cascade failed' }
    },
    deleteMeetingComments: () => {},
    deleteIssue: () => {},
    stopTimeoutMs: opts.stopTimeoutMs ?? 600,
    ...(opts.releaseRecheckTimeoutMs !== undefined ? { releaseRecheckTimeoutMs: opts.releaseRecheckTimeoutMs } : {}),
    ...(opts.releaseRecheckIntervalMs !== undefined ? { releaseRecheckIntervalMs: opts.releaseRecheckIntervalMs } : {})
  })
  runner.attachMeetingGuard((task) => controller.canRunTask(task))

  const create = (issueId, topic) => controller.createRoom({ issueId, kind: 'idea', topic, participants: threeMembers })
  const status = (id) => controller.get(id)
  const seat = (id, agentId) => controller.get(id).room.seats.find((item) => item.agentId === agentId)
  const speeches = (id) => meetingStore.turns(id).filter((turn) => turn.purpose === 'speech')
  const settle = (id, label) => waitFor(() => controller.get(id)?.status !== 'active' && !controller.running.has(id), `${label} settle`)
  const step = async (id, action, label) => {
    const result = await controller.act(id, action)
    if (!result.ok) throw new Error(`${label}: ${result.error}`)
    await settle(id, label)
    return controller.get(id)
  }
  /** 提问 → 跳过 → 第一轮，停在 talk */
  const toTalk = async (id, label) => {
    await bounded(controller.start(id), 4_000, `${label} questions`)
    return step(id, { type: 'skip_questions' }, label)
  }

  const assertCleanIdle = (label, meetingId) => {
    const runningMeetingTasks = store.list().filter((t) => (!meetingId || t.meetingId === meetingId) && t.status === 'running')
    check(runningMeetingTasks.length === 0, `${label}: 无 running 会议任务（实际 ${runningMeetingTasks.length}）`)
    check(runner.isIdle() === true, `${label}: runner.isIdle() 为真（busy=${JSON.stringify(runner.describeBusyReasons())}）`)
  }

  return {
    dir, store, service, runner, offices, meetingStore, controller, agents, cfg, log, liveRemoteSessions, assertCleanIdle,
    create, status, seat, speeches, settle, step, toTalk
  }
}

try {
  // ========== [1] 三人同时说，其中一人 send 永不返回：停止 / 删除 / 暂停后不等了 ==========
  section('[1] 三人同时说，其中一人 send 永不返回：停止 / 删除 / 暂停后不等了')
  {
    const h = makeRealHarness('s1-cancel', { neverReturnSend: ['gamma'] })
    const m = await h.create('iss_1a', '永不返回-停止')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'questions'), '1a gamma entered send')
    await waitFor(() => h.speeches(m.id).filter((t) => t.status === 'done').length === 2, '1a alpha/beta done')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '1a cancel')
    await bounded(runP, 2_500, '1a start settle')
    check(stopped.ok && h.status(m.id)?.status === 'cancelled', '1a: 一人 send 永不返回时 cancel 在有界时间内收口')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, `1a: 会话数归零（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1a', m.id)
    await h.runner.shutdown()
  }
  {
    const h = makeRealHarness('s1-delete', { neverReturnSend: ['gamma'] })
    const m = await h.create('iss_1c', '永不返回-删除')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'questions'), '1c gamma entered send')
    const deleted = await bounded(h.controller.delete(m.id), 2_500, '1c delete')
    await bounded(runP, 2_500, '1c start settle')
    check(deleted.ok && h.status(m.id) === null, '1c: 一人 send 永不返回时 delete 在有界时间内彻底删除')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, `1c: 会话数归零（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1c', m.id)
    await h.runner.shutdown()
  }
  {
    const h = makeRealHarness('s1-pause-skip', { neverReturnSend: ['gamma'] })
    const m = await h.create('iss_1d', '永不返回-暂停后不等了')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'questions'), '1d gamma entered send')
    await waitFor(() => h.speeches(m.id).filter((t) => t.status === 'done').length === 2, '1d alpha/beta done')
    check(h.controller.pause(m.id).ok && h.status(m.id)?.pauseRequested === true, '1d: pause 立即生效')
    check((await h.controller.act(m.id, { type: 'skip_waiting', agentId: 'gamma' })).ok, '1d: 暂停等在途时可以不等了')
    const res = await bounded(runP, 2_500, '1d settle')
    check(res.ok && h.status(m.id)?.status === 'waiting_user' && h.status(m.id)?.room.waiting === 'paused', `1d: 停 paused（实际 ${h.status(m.id)?.room.waiting}）`)
    const gammaTask = h.offices.get('gamma', m.id)
    check(gammaTask?.status === 'running' && h.liveRemoteSessions.has(gammaTask.sessionId), '1d: 不等了的成员仍在执行，会话未被终止')
    check(h.liveRemoteSessions.size === 3 && h.runner.sessionCount() === 1, `1d: 已返回的 alpha/beta 释放本地连接保留远端会话（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    const cleanup = await bounded(h.controller.cancel(m.id), 2_500, '1d cleanup cancel')
    check(cleanup.ok && h.liveRemoteSessions.size === 0 && h.runner.sessionCount() === 0, '1d: 停止时迟到执行一并终止，保留的远端会话全部关闭')
    h.assertCleanIdle('1d-cancelled', m.id)
    await h.runner.shutdown()
  }

  // ========== [2] 一人卡在首次建会话；一人卡在发送前准备阶段；各做一次停止 ==========
  section('[2] 卡在首次建会话 / 卡在发送前准备阶段：各做一次停止')
  {
    const bootGate = defer()
    const h = makeRealHarness('s2-bootstrap-hang', { bootstrapGates: { gamma: bootGate } })
    const m = await h.create('iss_2a', '首次建会话卡死')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.starts.some((s) => s.agent === 'gamma' && !s.isResume), '2a gamma entered bootstrap')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '2a cancel during bootstrap')
    bootGate.resolve()
    await bounded(runP, 2_500, '2a start settle')
    check(stopped.ok && h.status(m.id)?.status === 'cancelled', '2a: 卡在首次建会话时 cancel 在有界时间内成功收口')
    check(h.runner.sessionCount() === 0, `2a: 活跃会话归零（实际 ${h.runner.sessionCount()}）`)
    h.assertCleanIdle('2a', m.id)
    await h.runner.shutdown()
  }
  {
    // followUpInternal -> prepareMcpEndpoint 永不返回
    const prepEntered = defer()
    const prepHang = defer()
    const h = makeRealHarness('s2-prep-hang', { delegationTransport: 'mcp' })
    const origPrepare = h.runner.prepareMcpEndpoint.bind(h.runner)
    h.runner.prepareMcpEndpoint = async (taskId, claim, backend, mode) => {
      const task = h.store.get(taskId)
      if (task?.agentId === 'gamma' && mode === 'rebind') {
        prepEntered.resolve()
        await prepHang.promise
      }
      return origPrepare(taskId, claim, backend, mode)
    }
    const m = await h.create('iss_2b', '发送前准备阶段卡死')
    const runP = h.controller.start(m.id)
    await bounded(prepEntered.promise, 2_500, '2b gamma entered prep phase')
    const gammaSendsBefore = h.log.sends.filter((s) => s.agent === 'gamma').length
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '2b cancel during prep phase')
    await bounded(runP, 2_500, '2b start settle')
    prepHang.resolve()
    await sleep(30)
    check(stopped.ok && h.status(m.id)?.status === 'cancelled', '2b: 卡在发送前准备阶段时 cancel 在有界时间内收口')
    check(h.log.sends.filter((s) => s.agent === 'gamma').length === gammaSendsBefore, '2b: 准备阶段被终止后不会继续调用后端 send')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '2b: 会话与远端会话均归零')
    h.assertCleanIdle('2b', m.id)
    await h.runner.shutdown()
  }

  // ========== [3] 发言途中插话：正常继续 / 停止 ==========
  section('[3] 发言途中插话：正常继续 / 停止')
  {
    const gate = defer()
    const h = makeRealHarness('s3-interject-continue', { sendGates: { beta: gate } })
    const m = await h.create('iss_3a', '插话后继续')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'questions'), '3a beta in flight')
    check(h.controller.interject(m.id, '补充约束：必须可灰度回滚').ok, '3a: 发言途中插话成功')
    gate.resolve()
    await bounded(runP, 4_000, '3a questions')
    const after = await h.step(m.id, { type: 'skip_questions' }, '3a first')
    check(after.room.waiting === 'talk' && h.log.sends.filter((s) => s.phase === 'first').every((s) => s.content.includes('补充约束：必须可灰度回滚')), '3a: 下一段的每个人先回应这句插话')
    await h.step(m.id, { type: 'end' }, '3a end')
    await waitFor(() => h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0 && h.runner.isIdle(), '3a sessions closed')
    check(h.status(m.id).status === 'concluded', '3a: 结束关闭全部会话')
    h.assertCleanIdle('3a', m.id)
    await h.runner.shutdown()
  }
  {
    const gate = defer()
    const h = makeRealHarness('s3-interject-cancel', { sendGates: { beta: gate } })
    const m = await h.create('iss_3b', '插话后停止')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'questions'), '3b beta in flight')
    check(h.controller.interject(m.id, '先别继续，准备停会').ok, '3b: 插话成功')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '3b cancel')
    gate.resolve()
    await bounded(runP, 2_500, '3b start settle')
    check(stopped.ok && h.status(m.id)?.status === 'cancelled', '3b: 插话后停止干净收口')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '3b: 会话归零')
    h.assertCleanIdle('3b', m.id)
    await h.runner.shutdown()
  }

  // ========== [4] 停下后继续：复用会话+增量；会话失效后重建+全量 ==========
  section('[4] 停下后继续：保留并复用会话（增量） + 会话失效后重建（全量） + 重新打开')
  {
    const h = makeRealHarness('s4-session-preserve-and-rebuild')
    const m = await h.create('iss_4', '会话保留与重建')
    const r1 = await h.toTalk(m.id, '4a')
    check(r1.status === 'waiting_user' && r1.room.waiting === 'talk', '4a: 第一轮后自然停下')
    const alphaSessionBefore = h.offices.get('alpha', m.id)?.sessionId
    check(!!alphaSessionBefore && h.liveRemoteSessions.has(alphaSessionBefore), '4a: 停下时保留远端平台会话（未销毁）')
    check(h.log.detaches.length >= 3 && h.log.closes.length === 0, `4a: 停下走 detach 而非 close（detach=${h.log.detaches.length}, close=${h.log.closes.length}）`)
    await waitFor(() => h.runner.sessionCount() === 0, '4a local released')
    h.assertCleanIdle('4a-waiting-with-parked-sessions', m.id)

    check(h.controller.interject(m.id, '第一次补充：压测指标怎么定').ok, '4b: 停下时插话成功')
    const sendsBefore1 = h.log.sends.length
    const r2 = await h.step(m.id, { type: 'continue', laps: 1 }, '4b')
    const alphaSend1 = h.log.sends.slice(sendsBefore1).find((s) => s.agent === 'alpha')
    check(r2.room.waiting === 'talk', '4b: 插话后继续聊完一圈')
    check(alphaSend1?.sessionId === alphaSessionBefore && alphaSend1?.isResume === true, `4b: 复用了同一远端会话（before=${alphaSessionBefore}, resumed=${alphaSend1?.sessionId}）`)
    check(alphaSend1?.content?.includes('【上次之后的新发言】'), '4b: 同会话继续只投递增量上下文')

    h.liveRemoteSessions.delete(alphaSessionBefore)
    check(h.controller.interject(m.id, '第二次补充：远端重启后如何兜底').ok, '4c: 再次插话成功')
    const startsBeforeRebuild = h.log.starts.length
    const sendsBeforeRebuild = h.log.sends.length
    const r3 = await h.step(m.id, { type: 'continue', laps: 1 }, '4c')
    const alphaStartsAfter = h.log.starts.slice(startsBeforeRebuild).filter((s) => s.agent === 'alpha')
    const alphaSendAfter = h.log.sends.slice(sendsBeforeRebuild).filter((s) => s.agent === 'alpha').at(-1)
    const alphaSessionAfter = h.offices.get('alpha', m.id)?.sessionId
    check(r3.room.waiting === 'talk' && h.seat(m.id, 'alpha').state === 'done', '4c: 远端会话销毁后自动重建并说完')
    check(!!alphaSessionAfter && alphaSessionAfter !== alphaSessionBefore, `4c: 重建了新会话（old=${alphaSessionBefore}, new=${alphaSessionAfter}）`)
    check(alphaStartsAfter.filter((s) => !s.isResume).length === 1, `4c: 只重建引导一次（bootstrap 次数=${alphaStartsAfter.filter((s) => !s.isResume).length}）`)
    check(!!alphaSendAfter && alphaSendAfter.content.includes('【此前的发言】') && !alphaSendAfter.content.includes('【上次之后的新发言】'), '4c: 重建会话后投递全量上下文而非增量')

    await h.step(m.id, { type: 'end' }, '4d end')
    await waitFor(() => h.liveRemoteSessions.size === 0 && h.runner.isIdle(), '4d parked sessions closed')
    check(h.runner.sessionCount() === 0, '4d: 结束回收全部保留的远端会话')
    h.assertCleanIdle('4d-concluded', m.id)
    const sendsBeforeReopen = h.log.sends.length
    await h.step(m.id, { type: 'reopen' }, '4e reopen')
    const r5 = await h.step(m.id, { type: 'continue', laps: 1 }, '4e continue')
    check(r5.room.waiting === 'talk' && h.log.sends.length === sendsBeforeReopen + 3 && ['alpha', 'beta', 'gamma'].every((id) => h.seat(m.id, id).state === 'done'), '4e: 结束后重新打开，经真实执行层继续聊完一圈')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '4e cancel')
    check(stopped.ok && h.liveRemoteSessions.size === 0 && h.runner.sessionCount() === 0, '4e: 停止后无泄漏')
    h.assertCleanIdle('4e-stopped', m.id)
    await h.runner.shutdown()
  }

  // ========== [5] 落盘抛 EIO：成员仍被终止，会议可重试收口 ==========
  section('[5] 落盘抛 EIO：成员仍被真实终止，绝不报成功，可重试收口')
  {
    let eioRemaining = 0
    class FlakyMeetingStore extends MeetingStore {
      update(id, patch) {
        if (eioRemaining > 0 && (patch.stopState !== undefined || patch.status === 'cancelled' || patch.stopIntent !== undefined)) {
          eioRemaining--
          const err = new Error('EIO: disk write failed (authoritative)')
          err.code = 'EIO'
          throw err
        }
        return super.update(id, patch)
      }
    }
    const h = makeRealHarness('s5a-eio-auth', { neverReturnSend: ['gamma'], meetingStoreFactory: (dir) => new FlakyMeetingStore(dir) })
    const m = await h.create('iss_5a', '权威写入EIO')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'questions'), '5a gamma in flight')
    eioRemaining = 2
    const firstCancel = await bounded(h.controller.cancel(m.id), 2_500, '5a first cancel under EIO')
    await bounded(runP, 2_500, '5a run settle')
    check(firstCancel.ok === false, '5a: 权威状态持续 EIO 时绝不报成功（ok=false）')
    check(h.log.terminateCalls.length >= 3, `5a: 即使落盘抛 EIO 仍调用了全部成员的 terminateTask（calls=${h.log.terminateCalls.length}）`)
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '5a: 成员会话已被真实终止并关闭')
    const sampleMember = h.offices.get('gamma', m.id)
    check(!!sampleMember && h.controller.canRunTask(sampleMember) === false, '5a: 落盘失败后内存准入闸保持关闭，阻止新执行')
    const retryCancel = await bounded(h.controller.cancel(m.id), 2_500, '5a retry cancel')
    check(retryCancel.ok === true && h.status(m.id)?.status === 'cancelled' && !h.status(m.id)?.stopState, '5a: 再次点击停止成功收口落盘')
    h.assertCleanIdle('5a', m.id)
    await h.runner.shutdown()
  }
  {
    let failPendingExits = false
    class PendingExitsFlakyStore extends MeetingStore {
      update(id, patch) {
        const keys = Object.keys(patch)
        if (failPendingExits && keys.length === 1 && keys[0] === 'pendingExits') {
          const err = new Error('EIO: disk write failed (pendingExits)')
          err.code = 'EIO'
          throw err
        }
        return super.update(id, patch)
      }
    }
    const h = makeRealHarness('s5b-eio-pending', { neverReturnSend: ['gamma'], meetingStoreFactory: (dir) => new PendingExitsFlakyStore(dir) })
    const m = await h.create('iss_5b', 'pendingExits写入EIO')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'questions'), '5b gamma in flight')
    failPendingExits = true
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '5b cancel with pendingExits EIO')
    await bounded(runP, 2_500, '5b run settle')
    check(stopped.ok === true && h.status(m.id)?.status === 'cancelled', '5b: pendingExits 展示字段写 EIO 只记日志，不挡住停止收口')
    check(h.log.terminateCalls.length >= 3 && h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '5b: 全部成员仍被真实终止')
    h.assertCleanIdle('5b', m.id)
    await h.runner.shutdown()
  }

  // ========== [6] 停止后晚到的发言不产生 turn、评论或状态变化 ==========
  section('[6] 停止后晚到的发言结果被彻底丢弃')
  {
    const lateGate = defer()
    const h = makeRealHarness('s6-late-speech', { sendGates: { beta: lateGate, gamma: lateGate } })
    const m = await h.create('iss_6', '晚到结果丢弃')
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.filter((s) => s.phase === 'questions').length === 3, '6 all 3 entered')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '6 cancel')
    await bounded(runP, 2_500, '6 run settle')
    await sleep(30)
    const snapshot = () => JSON.stringify(h.meetingStore.turns(m.id).map((t) => ({ id: t.id, status: t.status, agentId: t.agentId })))
    const turnsAtStop = snapshot()
    const commentsAtStop = h.log.comments.length
    lateGate.resolve()
    await sleep(60)
    check(stopped.ok && h.status(m.id)?.status === 'cancelled', '6: 停止成功且状态保持 cancelled')
    check(snapshot() === turnsAtStop, '6: 晚到发言不新增也不改写任何 turn 状态')
    check(h.log.comments.length === commentsAtStop, '6: 晚到发言不产生 Issue 评论镜像')
    h.assertCleanIdle('6', m.id)
    await h.runner.shutdown()
  }

  // ========== [9] 不等了：执行不杀，迟到发言经真实执行层送达 ==========
  section('[9] 不等了：停下时迟到成员继续执行，返回后发布并释放会话')
  {
    let lateGate = null
    const h = makeRealHarness('s9-skip-late', {
      respond: async ({ agent, phase }) => {
        if (agent === 'beta' && phase === 'lap' && lateGate) await lateGate.promise
        return undefined
      }
    })
    const m = await h.create('iss_9', '迟到送达')
    await h.toTalk(m.id, '9')
    lateGate = defer()
    check((await h.controller.act(m.id, { type: 'continue', laps: 1 })).ok, '9: 开一圈')
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'lap'), '9 beta in flight')
    await h.step(m.id, { type: 'skip_waiting', agentId: 'beta' }, '9 skip')
    const task = h.offices.get('beta', m.id)
    check(h.status(m.id).room.waiting === 'talk' && task.status === 'running' && h.runner.sessionCount() === 1, '9: 其余人说完停下，迟到成员仍在跑')
    const gate = lateGate
    lateGate = null
    gate.resolve()
    await waitFor(() => h.speeches(m.id).filter((t) => t.agentId === 'beta' && t.phase === 'lap' && t.status === 'done').length === 1, '9 late published')
    const late = h.speeches(m.id).find((t) => t.agentId === 'beta' && t.phase === 'lap')
    check(late.room.late === true && late.room.section.n === 3, '9: 迟到发言发布在下一圈')
    await waitFor(() => h.runner.sessionCount() === 0, '9 late session released')
    check(h.liveRemoteSessions.has(h.offices.get('beta', m.id).sessionId), '9: 返回后只释放本地连接、保留远端会话')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '9 cancel')
    check(stopped.ok && h.liveRemoteSessions.size === 0, '9: 停止回收全部会话')
    h.assertCleanIdle('9', m.id)
    await h.runner.shutdown()
  }

  // ========== [7] 任务1：恢复会话遇到临时错误不得销毁会话（纯函数表驱动 + 真实 resume 场景） ==========
  section('[7a] isSessionInvalidError 纯函数：7 后端真实「会话不存在」文案全命中，临时/非会话错误零误判')
  {
    const invalidCases = [
      ['claude', 'No conversation found with session ID: 8f7a2b90-1c3d-4e5f-a6b7-c8d9e0f1a2b3'],
      ['codex', 'Error: thread/resume: thread/resume failed: no rollout found for thread id 6a1b09ce-5f2e-4d33-9c47-88aa01f3be21 (code -32600)'],
      ['codex 兼容', 'Error: thread/resume: thread/resume failed: thread not found'],
      ['opencode prompt_async', 'OpenCode POST /session/sess_oc_1/prompt_async failed: HTTP 404'],
      ['opencode prompt', 'OpenCode POST /session/sess_oc_2/prompt failed: HTTP 404'],
      ['opencode storage', 'Resource not found: .../storage/session/sess_oc_3/message/msg_9'],
      ['opencode storage win', 'Resource not found: C:\\Users\\admin\\.local\\share\\opencode\\storage\\session\\sess_oc_4.json'],
      ['opencode/zcode/workbuddy', 'Session not found'],
      ['session id quoted', 'session "sess_x_1" not found'],
      ['zcode 谱系', 'project.session-lineage-invalid'],
      ['zcode', 'Session not found: sess_z_9'],
      ['zcode v4', 'v4 command session not found: sess_z_10'],
      ['zcode 子会话', 'Persisted child session not found: sess_child_1'],
      ['agy', 'conversation "8f7a2b90-1111-2222-3333-444455556666" not found'],
      ['pi', "No session found matching 'sess_pi_1'"],
      ['pi 文件', 'Session file is not a valid pi session: C:\\tmp\\sessions\\sess_pi_1.json'],
      ['workbuddy 格式', 'Invalid session ID format: "not-an-id"'],
      ['宿主', '无会话可恢复'],
      ['宿主', '会话不存在'],
      ['宿主', '会话已失效'],
      ['宿主', '会话已过期'],
      ['宿主', '会话已销毁'],
      ['宿主', '会话已删除']
    ]
    for (const [backend, text] of invalidCases) {
      check(isSessionInvalidError(text) === true, `7a: 会话不存在文案命中（${backend}）→ ${text.slice(0, 56)}`)
    }
    const temporaryCases = [
      ['503 无可用账号', '503 {"error":{"message":"No available accounts"}}'],
      ['429 限流', 'HTTP 429 Too Many Requests'],
      ['模型不存在404', 'model not found 404'],
      ['opencode 模型404', 'OpenCode session error: model not found 404'],
      ['opencode 路径+模型404', 'OpenCode POST /session/sess_oc_5/prompt_async failed: HTTP 404 model_not_found'],
      ['裸404', '404 Not Found'],
      ['非会话404', 'POST /v1/models/g-5: 404 model not found'],
      ['provider 404', 'provider not found (404)'],
      ['endpoint 404', 'endpoint not found: 404'],
      ['route 404', 'route not found (HTTP 404)'],
      ['tool 404', 'tool not found: bash (404)'],
      ['mcp 404', 'mcp tool not found: search (404)'],
      ['account 404', 'account not found (404)'],
      ['file 404', 'file not found: /tmp/a.txt (404)'],
      ['command 404', 'command not found: codex (404)'],
      ['401', 'HTTP 401 Unauthorized'],
      ['403', '403 Forbidden'],
      ['配额不足', 'quota exceeded: usage limit reached'],
      ['ECONNRESET', 'read ECONNRESET'],
      ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:4096'],
      ['ETIMEDOUT', 'connect ETIMEDOUT 10.0.0.2:443'],
      ['回合超时', '回合超时'],
      ['request timeout', 'request timeout after 30000ms'],
      ['timed out', 'operation timed out'],
      ['spawn ENOENT', 'spawn claude ENOENT'],
      ['PATH 找不到', 'command not found: claude'],
      ['取消', 'Task execution was cancelled'],
      ['会议终止', '会议执行已终止'],
      ['opencode 关闭', 'OpenCode session is closed'],
      ['opencode 断开', 'OpenCode session disconnected'],
      ['opencode 打断', 'OpenCode session interrupted'],
      ['pi 关闭', 'Pi 会话已关闭']
    ]
    for (const [kind, text] of temporaryCases) {
      check(isSessionInvalidError(text) === false, `7a: 临时/非会话错误不误判（${kind}）→ ${text.slice(0, 56)}`)
    }
    check(isSessionInvalidError(undefined) === false, '7a: undefined 判假')
    check(isSessionInvalidError(null) === false, '7a: null 判假')
    check(isSessionInvalidError('') === false, '7a: 空串判假')
  }

  section('[7b] 不支持 detach 的后端：继续时临时错误保会话增量重试，真失效只重建一次')
  {
    const resumeQueue = []
    const h = makeRealHarness('s7-resume-transient', { supportsDetach: false, remoteSurvivesClose: true, resumeFailures: resumeQueue })
    const m = await h.create('iss_7b', '临时错误不销毁会话')
    await h.toTalk(m.id, '7b')
    const alphaSession0 = h.offices.get('alpha', m.id)?.sessionId
    await waitFor(() => h.runner.sessionCount() === 0, '7b local released')
    check(!!alphaSession0, `7b-0: 停下后本地连接已释放且保留 sessionId（${alphaSession0}）`)

    const run = async (label, make) => {
      check(h.controller.interject(m.id, `插话（${label}）：补充一条约束`).ok, `7b [${label}]: 插话成功`)
      resumeQueue.length = 0
      resumeQueue.push(make)
      const startsMark = h.log.starts.length
      const sendsMark = h.log.sends.length
      const sessionBefore = h.offices.get('alpha', m.id)?.sessionId
      const res = await h.step(m.id, { type: 'continue', laps: 1 }, `7b ${label}`)
      return {
        res, sessionBefore, sessionAfter: h.offices.get('alpha', m.id)?.sessionId,
        starts: h.log.starts.slice(startsMark).filter((s) => s.agent === 'alpha'),
        send: h.log.sends.slice(sendsMark).filter((s) => s.agent === 'alpha' && s.phase === 'lap').at(-1)
      }
    }
    for (const [label, make] of [
      ['503 无可用账号', () => '503 {"error":{"message":"No available accounts"}}'],
      ['429 限流', () => 'HTTP 429 Too Many Requests'],
      ['模型不存在404', () => 'model not found 404'],
      ['回合超时', () => '回合超时（request timeout）']
    ]) {
      const out = await run(label, make)
      check(out.res.room.waiting === 'talk' && h.seat(m.id, 'alpha').state === 'done', `7b 临时[${label}]: 自动重试一次并说完`)
      check(out.sessionAfter === out.sessionBefore, `7b 临时[${label}]: 原 sessionId 未变`)
      check(out.starts.filter((s) => !s.isResume).length === 0 && out.starts.filter((s) => s.injected).length === 1, `7b 临时[${label}]: 未重新引导，错误恰好落在恢复会话上`)
      check(!!out.send && out.send.content.includes('【上次之后的新发言】'), `7b 临时[${label}]: 重试仍为增量上下文`)
    }
    for (const [label, make] of [
      ['opencode 404', (ctx) => `OpenCode POST /session/${ctx.resumeSessionId}/prompt_async failed: HTTP 404`],
      ['agy', (ctx) => `conversation "${ctx.resumeSessionId}" not found`],
      ['codex rollout', (ctx) => `Error: thread/resume: thread/resume failed: no rollout found for thread id ${ctx.resumeSessionId} (code -32600)`],
      ['zcode 谱系', () => 'project.session-lineage-invalid']
    ]) {
      const out = await run(label, make)
      check(out.res.room.waiting === 'talk' && h.seat(m.id, 'alpha').state === 'done', `7b 真失效[${label}]: 重建后说完`)
      check(!!out.sessionAfter && out.sessionAfter !== out.sessionBefore, `7b 真失效[${label}]: 已重建新 sessionId`)
      check(out.starts.filter((s) => !s.isResume).length === 1, `7b 真失效[${label}]: 只重建引导一次`)
      check(!!out.send && out.send.content.includes('【此前的发言】') && !out.send.content.includes('【上次之后的新发言】'), `7b 真失效[${label}]: 投递全量上下文`)
    }
    const finalStop = await bounded(h.controller.cancel(m.id), 2_500, '7b final cancel')
    check(finalStop.ok && h.status(m.id)?.status === 'cancelled' && h.runner.sessionCount() === 0, '7b 收尾: 停止收口且 runner 空闲')
    h.assertCleanIdle('7b', m.id)
    await h.runner.shutdown()
  }

  // ========== [8] 停下时全部发言已返回，detach 首次超时不立刻判停止受阻，后台有界复查 ==========
  section('[8] 停下时 detach 超时：后台有界复查、始终不退出终判受阻、复查期继续/结束/停止')
  {
    let gammaExited = false
    let gammaDetachOk = false
    const h = makeRealHarness('s8a-detach-recover', {
      terminationTimeoutMs: 120, releaseRecheckTimeoutMs: 800, releaseRecheckIntervalMs: 30,
      detachBehavior: async ({ agent }) => {
        if (agent !== 'gamma') return
        if (!gammaExited) throw new Error('process kill timed out')
        gammaDetachOk = true
      }
    })
    const m = await h.create('iss_8a', 'detach首次超时随后退出')
    const r = await bounded(h.controller.start(m.id), 3_000, '8a start')
    check(r.ok && h.status(m.id)?.room.waiting === 'answers', '8a: 全部发言返回后停下')
    check(h.status(m.id)?.stopState === undefined && h.status(m.id)?.pendingExits === undefined, '8a: 首次 detach 超时不立刻判停止受阻')
    check(h.controller.interject(m.id, '复查期间的插话').ok === true, '8a: 复查期间会议可正常插话')
    await sleep(60)
    gammaExited = true
    await waitFor(() => gammaDetachOk, '8a background recheck confirmed gamma detach', 2_000)
    await sleep(120)
    check(h.status(m.id)?.stopState === undefined && h.status(m.id)?.pendingExits === undefined, '8a: 后台复查确认退出后清理干净')
    const clean = await bounded(h.controller.cancel(m.id), 2_500, '8a cleanup cancel')
    check(clean.ok && h.liveRemoteSessions.size === 0, '8a: 最终停止回收全部远端会话')
    await h.runner.shutdown()

    const slowDetach = defer()
    const h2 = makeRealHarness('s8a2-detach-slow-hang', {
      terminationTimeoutMs: 60, releaseRecheckTimeoutMs: 800, releaseRecheckIntervalMs: 30,
      detachBehavior: async ({ agent }) => { if (agent === 'gamma') await slowDetach.promise }
    })
    const m2 = await h2.create('iss_8a2', 'detach慢退后台复查接续')
    const r2 = await bounded(h2.controller.start(m2.id), 3_000, '8a2 start')
    check(r2.ok && h2.status(m2.id)?.stopState === undefined, '8a2: detach 首次挂起超时不立刻判受阻')
    await sleep(50)
    slowDetach.resolve()
    await sleep(140)
    check(h2.status(m2.id)?.stopState === undefined && h2.log.detaches.filter((d) => d.agent === 'gamma').length === 1, '8a2: 后台复查复用在途释放且不重复调用 detach')
    const clean2 = await bounded(h2.controller.cancel(m2.id), 2_500, '8a2 cleanup cancel')
    check(clean2.ok && h2.liveRemoteSessions.size === 0, '8a2: 清理远端会话完成')
    await h2.runner.shutdown()

    let allowExit = false
    const h3 = makeRealHarness('s8b-detach-always-stuck', {
      terminationTimeoutMs: 80, releaseRecheckTimeoutMs: 300, releaseRecheckIntervalMs: 30,
      detachBehavior: async ({ agent }) => { if (agent === 'gamma' && !allowExit) throw new Error('process kill timed out') }
    })
    const m3 = await h3.create('iss_8b', 'detach始终不退出')
    await bounded(h3.controller.start(m3.id), 3_000, '8b start')
    check(h3.status(m3.id)?.stopState === undefined, '8b: 停下时先不立刻显示受阻')
    await waitFor(() => h3.status(m3.id)?.stopState === 'failed', '8b eventually marks stopState=failed', 2_500)
    check(h3.status(m3.id)?.status === 'waiting_user' && h3.status(m3.id)?.pendingExits?.includes('gamma'), '8b: 复查结束后标 stopState=failed 与 pendingExits')
    allowExit = true
    const clean3 = await bounded(h3.controller.cancel(m3.id), 2_500, '8b cleanup cancel')
    check(clean3.ok && h3.liveRemoteSessions.size === 0, '8b: 允许退出后停止清理干净')
    await h3.runner.shutdown()

    let gammaStuck = true
    const firstGate = defer()
    const h4 = makeRealHarness('s8c-recheck-continue', {
      terminationTimeoutMs: 80, releaseRecheckTimeoutMs: 260, releaseRecheckIntervalMs: 30,
      respond: async ({ phase }) => { if (phase === 'first') await firstGate.promise; return undefined },
      detachBehavior: async ({ agent }) => { if (agent === 'gamma' && gammaStuck) throw new Error('process kill timed out') }
    })
    const m4 = await h4.create('iss_8c', '复查期间继续')
    await bounded(h4.controller.start(m4.id), 3_000, '8c start')
    check((await h4.controller.act(m4.id, { type: 'skip_questions' })).ok, '8c: 复查期间继续开下一段')
    await waitFor(() => h4.log.sends.some((s) => s.phase === 'first'), '8c into first')
    await sleep(360)
    check(h4.status(m4.id)?.status === 'active' && h4.status(m4.id)?.stopState === undefined, '8c: 超过原复查超时后进行中的会议未被旧复查覆盖')
    gammaStuck = false
    firstGate.resolve()
    await h4.settle(m4.id, '8c')
    check(h4.status(m4.id).room.waiting === 'talk' && h4.status(m4.id).stopState === undefined, '8c: 正常停下且无残留停止受阻')
    await bounded(h4.controller.cancel(m4.id), 2_500, '8c cleanup')
    h4.assertCleanIdle('8c', m4.id)
    await h4.runner.shutdown()

    for (const [name, label] of [['s8d-recheck-end', '结束'], ['s8e-recheck-cancel', '停止']]) {
      let stuck = false
      const h5 = makeRealHarness(name, {
        terminationTimeoutMs: 100, releaseRecheckTimeoutMs: 500, releaseRecheckIntervalMs: 30,
        detachBehavior: async ({ agent }) => { if (agent === 'gamma' && stuck) throw new Error('process kill timed out') },
        closeBehavior: async ({ agent }) => { if (agent === 'gamma' && stuck) throw new Error('gamma still alive') }
      })
      const m5 = await h5.create(`iss_${name}`, `复查期间点${label}`)
      await bounded(h5.controller.start(m5.id), 3_000, `${name} questions`)
      stuck = true
      await h5.step(m5.id, { type: 'skip_questions' }, name)
      check(h5.status(m5.id)?.stopState === undefined, `${name}: 停下后进入复查期`)
      if (label === '结束') {
        check((await h5.controller.act(m5.id, { type: 'end' })).ok, `${name}: 复查期间结束受理`)
        await waitFor(() => h5.status(m5.id)?.stopState === 'failed', `${name} exit unconfirmed`)
        check(h5.status(m5.id).status === 'concluded' && h5.status(m5.id).pendingExits?.includes('gamma'), `${name}: 结束后仍严格确认退出，未退出明说`)
        stuck = false
        const retried = await bounded(h5.controller.cancel(m5.id), 2_500, `${name} retry`)
        await sleep(560)
        check(retried.ok && h5.status(m5.id).status === 'concluded' && h5.status(m5.id).stopState === undefined, `${name}: 重试停止收口且保持已结束`)
      } else {
        const bad = await bounded(h5.controller.cancel(m5.id), 2_500, `${name} strict cancel`)
        check(!bad.ok && h5.status(m5.id)?.stopState === 'failed' && h5.status(m5.id)?.pendingExits?.includes('gamma'), `${name}: 复查期间停止仍严格确认退出，未退出必报受阻`)
        stuck = false
        const okay = await bounded(h5.controller.cancel(m5.id), 2_500, `${name} retry cancel`)
        await sleep(560)
        check(okay.ok && h5.status(m5.id)?.status === 'cancelled' && h5.status(m5.id)?.stopState === undefined, `${name}: 退出确认后取消干净且旧复查不覆写`)
      }
      h5.assertCleanIdle(name, m5.id)
      await h5.runner.shutdown()
    }
  }

  check(unhandledRejections.length === 0, `全局零 unhandledRejection（实际 ${unhandledRejections.length}：${unhandledRejections.join('; ')}）`)

  if (process.exitCode) {
    console.log(`\n❌ MEETING RUNNER SMOKE FAILED: ${failures.length}/${total} checks failed`)
    for (const f of failures) console.log(`  - ${f}`)
    process.exit(1)
  }
  console.log(`\n✅ MEETING RUNNER SMOKE PASSED: ${total} checks across scenarios 1-9`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

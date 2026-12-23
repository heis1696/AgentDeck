// 团队会议 v2 真实执行层可靠性冒烟（真实 TaskRunner + AgentSessionRegistry + TaskStore + 假后端）
// 覆盖 7 大类真实竞态与故障注入场景（P0-1 / P0-2 / P1-1 / P1-4），全部使用短超时与注入控制，绝不真实等几十分钟。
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

const json = (obj) => '```json\n' + JSON.stringify(obj) + '\n```'
const opening = (position, blocking = [], suggestions = []) => `立场：${position}\n${json({ position, blocking, suggestions })}`
const triage = (overrides = {}) => `归纳：\n${json({
  headline: '达成一致',
  consensus: [{ text: '采纳方案', covers: [] }],
  disputes: [],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})}`
const rebuttal = (responses) => `回应：\n${json({ responses })}`
const verdict = (overrides = {}) => `定稿：\n${json({
  headline: '最终结论',
  consensus: ['采纳方案'],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})}`

const chairSectionOf = (content) => {
  const start = content.indexOf('【主席要求】')
  if (start < 0) return ''
  const nextData = content.indexOf('【系统·版本化公共上下文', start)
  return nextData > start ? content.slice(start, nextData) : content.slice(start)
}
const chairIdsInPrompt = (content) => [...chairSectionOf(content).matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1])
const detectPhase = (content) => {
  if (!content) return 'bootstrap'
  if (content.includes('主持人归纳重发')) return 'triage-retry'
  if (content.includes('最终定稿重发')) return 'verdict-retry'
  if (content.includes('独立发言（opening）')) return 'opening'
  if (content.includes('主持人归纳（triage）')) return 'triage'
  if (content.includes('分歧回应（rebuttal）')) return 'rebuttal'
  if (content.includes('最终定稿（verdict）')) return 'verdict'
  return 'other'
}

const threeMembers = [
  { agentId: 'alpha', role: 'host' },
  { agentId: 'beta', role: 'member' },
  { agentId: 'gamma', role: 'member' }
]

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

  const defaultRespond = (agent, phase, content) => {
    if (phase === 'opening') return opening(`${agent} 同意方案`)
    if (phase === 'triage') {
      const chairIds = chairIdsInPrompt(content)
      return triage({
        headline: '一致通过',
        consensus: [{ text: '执行主方案', covers: [] }],
        chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已采纳' }))
      })
    }
    if (phase === 'rebuttal') return rebuttal([])
    if (phase === 'verdict') {
      const chairIds = chairIdsInPrompt(content)
      return verdict({
        headline: '最终结论',
        consensus: ['执行主方案'],
        chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已采纳' }))
      })
    }
    return opening(`${agent} 默认发言`)
  }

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
          text = typeof out === 'string' ? out : out.finalText
        } else {
          text = defaultRespond(agent, phase, payload)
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
    taskService: service,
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

  const assertCleanIdle = (label, meetingId) => {
    const runningMeetingTasks = store.list().filter((t) => (!meetingId || t.meetingId === meetingId) && t.status === 'running')
    check(runningMeetingTasks.length === 0, `${label}: 无 running 会议任务（实际 ${runningMeetingTasks.length}）`)
    check(runner.isIdle() === true, `${label}: runner.isIdle() 为真（busy=${JSON.stringify(runner.describeBusyReasons())}）`)
  }

  return {
    dir, store, service, runner, offices, meetingStore, controller, agents, cfg, log, liveRemoteSessions, assertCleanIdle
  }
}

try {
  // ========== [1] 三人并行，一人 send 永不返回：cancel / adopt / delete / pause+timeout ==========
  section('[1] 三人并行，其中一人 send 永不返回：停止 / 散会 / 删除 / 暂停后到时')
  {
    // 1a: cancel
    const h = makeRealHarness('s1-cancel', { neverReturnSend: ['gamma'] })
    const m = h.controller.create({ issueId: 'iss_1a', topic: '永不返回-停止', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '1a gamma entered send')
    await waitFor(() => h.meetingStore.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 2, '1a alpha/beta done')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '1a cancel')
    await bounded(runP, 2_500, '1a start settle')
    check(stopped.ok && h.controller.get(m.id)?.status === 'cancelled', '1a: 一人 send 永不返回时 cancel 在有界时间内收口')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, `1a: 会话数归零（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1a', m.id)
    await h.runner.shutdown()
  }
  {
    // 1b: adopt
    const h = makeRealHarness('s1-adopt', { neverReturnSend: ['gamma'] })
    const m = h.controller.create({ issueId: 'iss_1b', topic: '永不返回-散会', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '1b gamma entered send')
    await waitFor(() => h.meetingStore.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 2, '1b alpha/beta done')
    const adopted = await bounded(h.controller.adopt(m.id), 2_500, '1b adopt')
    await bounded(runP, 2_500, '1b start settle')
    check(adopted.ok && h.controller.get(m.id)?.status === 'concluded', '1b: 一人 send 永不返回时 adopt 在有界时间内散会结案')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, `1b: 会话数归零（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1b', m.id)
    await h.runner.shutdown()
  }
  {
    // 1c: delete
    const h = makeRealHarness('s1-delete', { neverReturnSend: ['gamma'] })
    const m = h.controller.create({ issueId: 'iss_1c', topic: '永不返回-删除', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '1c gamma entered send')
    const deleted = await bounded(h.controller.delete(m.id), 2_500, '1c delete')
    await bounded(runP, 2_500, '1c start settle')
    check(deleted.ok && h.controller.get(m.id) === null, '1c: 一人 send 永不返回时 delete 在有界时间内彻底删除')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, `1c: 会话数归零（live=${h.runner.sessionCount()}, remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1c', m.id)
    await h.runner.shutdown()
  }
  {
    // 1d: pause 后到时（短 maxDurationMs）
    const h = makeRealHarness('s1-pause-timeout', { neverReturnSend: ['gamma'] })
    const m = h.controller.create({ issueId: 'iss_1d', topic: '永不返回-暂停后到时', participants: threeMembers, maxDurationMs: 500 })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '1d gamma entered send')
    await waitFor(() => h.meetingStore.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 2, '1d alpha/beta done')
    const paused = h.controller.pause(m.id)
    check(paused.ok && h.controller.get(m.id)?.pauseRequested === true, '1d: pause 立即生效')
    const res = await bounded(runP, 2_500, '1d duration timeout settle')
    const after = h.controller.get(m.id)
    const doneOpenings = h.meetingStore.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done')
    check(res.ok && after?.status === 'waiting_user' && after?.stopReason === 'budget', `1d: 暂停等在途发言仍受时长定时器约束，到期按 budget 进 waiting_user（实际 status=${after?.status}, stopReason=${after?.stopReason}）`)
    check(doneOpenings.length === 2, `1d: 保留已完成发言（${doneOpenings.length}/2）`)
    check(h.runner.sessionCount() === 0, `1d: 内存活跃会话数归零（实际 ${h.runner.sessionCount()}）`)
    // 未返回者 gamma 的远端会话已关闭，alpha/beta 远端会话保留
    const gammaTask = h.offices.get('gamma', m.id)
    check(gammaTask?.status === 'cancelled' && !h.liveRemoteSessions.has(gammaTask?.sessionId), '1d: 未返回的 gamma 走严格终止，远端会话关闭')
    check(h.liveRemoteSessions.size === 2, `1d: 已返回的 alpha/beta 保留远端会话（实际 ${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('1d-waiting', m.id)
    // 最后停止清理保留的远端会话
    const cleanup = await bounded(h.controller.cancel(m.id), 2_500, '1d cleanup cancel')
    check(cleanup.ok && h.liveRemoteSessions.size === 0 && h.runner.sessionCount() === 0, '1d: 最终停止关闭之前保留的全部远端会话')
    h.assertCleanIdle('1d-cancelled', m.id)
    await h.runner.shutdown()
  }

  // ========== [2] 一人卡在首次建会话；一人卡在发送前准备阶段；各做一次停止 ==========
  section('[2] 卡在首次建会话 / 卡在发送前准备阶段：各做一次停止')
  {
    // 2a: 卡在首次建会话（bootstrap start 挂起）
    const bootGate = defer()
    const h = makeRealHarness('s2-bootstrap-hang', { bootstrapGates: { gamma: bootGate } })
    const m = h.controller.create({ issueId: 'iss_2a', topic: '首次建会话卡死', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.starts.some((s) => s.agent === 'gamma' && !s.isResume), '2a gamma entered bootstrap')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '2a cancel during bootstrap')
    bootGate.resolve()
    await bounded(runP, 2_500, '2a start settle')
    check(stopped.ok && h.controller.get(m.id)?.status === 'cancelled', '2a: 卡在首次建会话时 cancel 在有界时间内成功收口')
    check(h.runner.sessionCount() === 0, `2a: 活跃会话归零（实际 ${h.runner.sessionCount()}）`)
    h.assertCleanIdle('2a', m.id)
    await h.runner.shutdown()
  }
  {
    // 2b: 卡在 followUpInternal 发送前准备阶段（prepareMcpEndpoint / refreshTaskWorkspaceContext 永不返回）
    const prepEntered = defer()
    const prepHang = defer()
    const h = makeRealHarness('s2-prep-hang', { delegationTransport: 'mcp' })
    // 拦截 prepareMcpEndpoint 让 gamma 在发送前准备阶段卡住（真实调用链：followUpInternal -> prepareMcpEndpoint）
    const origPrepare = h.runner.prepareMcpEndpoint.bind(h.runner)
    h.runner.prepareMcpEndpoint = async (taskId, claim, backend, mode) => {
      const task = h.store.get(taskId)
      if (task?.agentId === 'gamma' && mode === 'rebind') {
        prepEntered.resolve()
        await prepHang.promise
      }
      return origPrepare(taskId, claim, backend, mode)
    }
    const m = h.controller.create({ issueId: 'iss_2b', topic: '发送前准备阶段卡死', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await bounded(prepEntered.promise, 2_500, '2b gamma entered prep phase')
    const gammaSendsBefore = h.log.sends.filter((s) => s.agent === 'gamma').length
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '2b cancel during prep phase')
    await bounded(runP, 2_500, '2b start settle')
    prepHang.resolve()
    await sleep(30)
    const gammaSendsAfter = h.log.sends.filter((s) => s.agent === 'gamma').length
    check(stopped.ok && h.controller.get(m.id)?.status === 'cancelled', '2b: 卡在发送前准备阶段时 cancel 在有界时间内收口')
    check(gammaSendsAfter === gammaSendsBefore, '2b: 准备阶段被终止后不会继续调用后端 send')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '2b: 会话与远端会话均归零')
    h.assertCleanIdle('2b', m.id)
    await h.runner.shutdown()
  }

  // ========== [3] 发言途中插话：分别正常继续、停止、散会 ==========
  section('[3] 发言途中插话：正常继续 / 停止 / 散会')
  {
    // 3a: 发言途中插话 → 正常继续至结案
    const gate = defer()
    const h = makeRealHarness('s3-interject-continue', { sendGates: { beta: gate } })
    const m = h.controller.create({ issueId: 'iss_3a', topic: '插话后继续', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'opening'), '3a beta in flight')
    const inj = h.controller.interject(m.id, '补充约束：必须可灰度回滚')
    check(inj.ok, '3a: 发言途中插话成功')
    gate.resolve()
    const res = await bounded(runP, 4_000, '3a run conclude')
    const chairId = h.meetingStore.turns(m.id).find((t) => t.purpose === 'chair')?.id
    const answered = res.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === chairId && r.verdict === 'adopted')
    check(res.ok && res.meeting?.status === 'concluded' && answered, '3a: 发言途中插话后正常完成并回应插话')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '3a: 自然结案关闭全部会话')
    h.assertCleanIdle('3a', m.id)
    await h.runner.shutdown()
  }
  {
    // 3b: 发言途中插话 → 停止
    const gate = defer()
    const h = makeRealHarness('s3-interject-cancel', { sendGates: { beta: gate } })
    const m = h.controller.create({ issueId: 'iss_3b', topic: '插话后停止', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'opening'), '3b beta in flight')
    check(h.controller.interject(m.id, '先别继续，准备停会').ok, '3b: 插话成功')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '3b cancel')
    gate.resolve()
    await bounded(runP, 2_500, '3b start settle')
    check(stopped.ok && h.controller.get(m.id)?.status === 'cancelled', '3b: 插话后停止干净收口')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '3b: 会话归零')
    h.assertCleanIdle('3b', m.id)
    await h.runner.shutdown()
  }
  {
    // 3c: 发言途中插话 → 散会
    const gate = defer()
    const h = makeRealHarness('s3-interject-adopt', { sendGates: { beta: gate } })
    const m = h.controller.create({ issueId: 'iss_3c', topic: '插话后散会', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'beta' && s.phase === 'opening'), '3c beta in flight')
    await waitFor(() => h.meetingStore.turns(m.id).some((t) => t.agentId === 'alpha' && t.status === 'done'), '3c alpha done')
    check(h.controller.interject(m.id, '记录散会备注').ok, '3c: 插话成功')
    const adopted = await bounded(h.controller.adopt(m.id), 2_500, '3c adopt')
    gate.resolve()
    await bounded(runP, 2_500, '3c start settle')
    check(adopted.ok && h.controller.get(m.id)?.status === 'concluded', '3c: 插话后散会成功结案')
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '3c: 散会关闭全部会话')
    h.assertCleanIdle('3c', m.id)
    await h.runner.shutdown()
  }

  // ========== [4] 等待后继续：复用会话+增量；会话失效后重建+全量 ==========
  section('[4] 暂停/等待后继续：保留并复用会话（增量） + 会话失效后重建（全量）')
  {
    const h = makeRealHarness('s4-session-preserve-and-rebuild', {
      respond: ({ agent, phase, content }) => {
        if (phase === 'opening') return opening(`${agent} 看法`, agent === 'beta' ? ['需要确认缓存策略'] : [])
        if (phase === 'triage') {
          return triage({
            headline: '存在缓存分歧',
            consensus: [],
            disputes: [{
              question: '是否引入本地缓存',
              covers: ['B1'],
              positions: [{ agentId: 'alpha', stance: '引入' }, { agentId: 'beta', stance: '不引入' }],
              recommendation: '先小范围灰度'
            }]
          })
        }
        if (phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '仍有顾虑' }])
        const chairIds = chairIdsInPrompt(content)
        return verdict({
          headline: `定稿(${chairIds.length})`,
          consensus: ['保留现状'],
          chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已收悉' }))
        })
      }
    })
    const m = h.controller.create({ issueId: 'iss_4', topic: '会话保留与重建', participants: threeMembers })
    const r1 = await bounded(h.controller.start(m.id), 4_000, '4a reach waiting_user')
    check(r1.ok && r1.meeting?.status === 'waiting_user', '4a: 有分歧自然进入 waiting_user')
    const alphaSessionBefore = h.offices.get('alpha', m.id)?.sessionId
    check(!!alphaSessionBefore && h.liveRemoteSessions.has(alphaSessionBefore), '4a: waiting_user 保留远端平台会话（未销毁）')
    check(h.log.detaches.length >= 3 && h.log.closes.length === 0, `4a: 自然 waiting_user 走 detach 而非 close（detach=${h.log.detaches.length}, close=${h.log.closes.length}）`)
    check(h.runner.sessionCount() === 0, '4a: 本地连接已释放')
    h.assertCleanIdle('4a-waiting-with-parked-sessions', m.id)

    // 4b: 插话 → 继续 → 复用同一会话且只投递增量
    check(h.controller.interject(m.id, '第一次补充：压测指标怎么定').ok, '4b: waiting_user 插话成功')
    const sendsBeforeResume1 = h.log.sends.length
    const r2 = await bounded(h.controller.resume(m.id), 4_000, '4b resume with preserved session')
    const alphaSend1 = h.log.sends.slice(sendsBeforeResume1).find((s) => s.agent === 'alpha')
    check(r2.ok && r2.meeting?.status === 'waiting_user', '4b: 插话后继续完成补定稿')
    check(alphaSend1?.sessionId === alphaSessionBefore && alphaSend1?.isResume === true, `4b: 复用了同一远端会话（before=${alphaSessionBefore}, resumed=${alphaSend1?.sessionId}）`)
    check(alphaSend1?.content?.includes('"deliveryMode":"incremental"'), '4b: 同会话继续只投递增量上下文')
    h.assertCleanIdle('4b-waiting', m.id)

    // 4c: 模拟远端会话被销毁 → 插话 → 继续 → 清除失效 sessionId、重建一次新会话并投递全量上下文
    h.liveRemoteSessions.delete(alphaSessionBefore)
    check(h.controller.interject(m.id, '第二次补充：远端重启后如何兜底').ok, '4c: 再次插话成功')
    const startsBeforeRebuild = h.log.starts.length
    const sendsBeforeRebuild = h.log.sends.length
    const r3 = await bounded(h.controller.resume(m.id), 4_000, '4c resume after remote session destroyed')
    const alphaStartsAfter = h.log.starts.slice(startsBeforeRebuild).filter((s) => s.agent === 'alpha')
    const alphaSendAfter = h.log.sends.slice(sendsBeforeRebuild).filter((s) => s.agent === 'alpha').at(-1)
    const alphaSessionAfter = h.offices.get('alpha', m.id)?.sessionId
    check(r3.ok && r3.meeting?.status === 'waiting_user', '4c: 远端会话销毁后自动重建并成功完成定稿')
    check(!!alphaSessionAfter && alphaSessionAfter !== alphaSessionBefore, `4c: 重建了新会话（old=${alphaSessionBefore}, new=${alphaSessionAfter}）`)
    check(alphaStartsAfter.filter((s) => !s.isResume).length === 1, `4c: 只重建引导一次（bootstrap 次数=${alphaStartsAfter.filter((s) => !s.isResume).length}）`)
    check(!!alphaSendAfter && !alphaSendAfter.content.includes('"deliveryMode":"incremental"'), '4c: 重建会话后投递全量上下文而非增量')
    h.assertCleanIdle('4c-waiting', m.id)

    // 4d: 最后停止，所有之前保留的远端会话必须全部关闭
    const finalStop = await bounded(h.controller.cancel(m.id), 2_500, '4d final cancel closes parked sessions')
    check(finalStop.ok && h.liveRemoteSessions.size === 0 && h.runner.sessionCount() === 0, `4d: 停止后所有保留的远端会话全部关闭无泄漏（remote=${h.liveRemoteSessions.size}）`)
    h.assertCleanIdle('4d-stopped', m.id)
    await h.runner.shutdown()
  }
  {
    // 4e: waiting_user 保留远端会话后经最终 rule 结案，同样必须回收全部保留会话
    const h = makeRealHarness('s4e-rule-closes-parked', {
      respond: ({ agent, phase }) => {
        if (phase === 'opening') return opening(`${agent} 看法`, agent === 'beta' ? ['需要确认接口'] : [])
        if (phase === 'triage') {
          return triage({
            headline: '接口分歧',
            consensus: [],
            disputes: [{ question: '接口风格', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'REST' }, { agentId: 'beta', stance: 'RPC' }], recommendation: 'REST' }]
          })
        }
        if (phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定', consensus: [] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_4e', topic: '裁定结案回收保留会话', participants: threeMembers })
    await bounded(h.controller.start(m.id), 4_000, '4e waiting_user')
    check(h.liveRemoteSessions.size === 3, `4e: waiting_user 保留全部 3 个远端会话（实际 ${h.liveRemoteSessions.size}）`)
    const ruled = h.controller.rule(m.id, 'D1', { choice: 'recommendation' })
    check(ruled.ok && ruled.meeting?.status === 'concluded', '4e: 裁定最后一条分歧后自动结案')
    await waitFor(() => h.liveRemoteSessions.size === 0, '4e parked sessions closed after rule')
    check(h.liveRemoteSessions.size === 0 && h.runner.sessionCount() === 0, '4e: rule 结案回收了 waiting_user 保留的全部远端会话')
    h.assertCleanIdle('4e-ruled', m.id)
    await h.runner.shutdown()
  }

  // ========== [5] 两次写入分别抛 EIO：成员仍被终止，会议可重试收口 ==========
  section('[5] 落盘抛 EIO：成员仍被真实终止，绝不报成功，可重试收口')
  {
    // 5a: 停止时初始 save(stopState) 与收口落盘两次分别抛 EIO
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
    const h = makeRealHarness('s5a-eio-auth', {
      neverReturnSend: ['gamma'],
      meetingStoreFactory: (dir) => new FlakyMeetingStore(dir)
    })
    const m = h.controller.create({ issueId: 'iss_5a', topic: '权威写入EIO', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '5a gamma in flight')
    // 连续两次权威写入（停止前写 + 终止后重试写）都抛 EIO
    eioRemaining = 2
    const firstCancel = await bounded(h.controller.cancel(m.id), 2_500, '5a first cancel under EIO')
    await bounded(runP, 2_500, '5a run settle')
    check(firstCancel.ok === false, '5a: 权威状态持续 EIO 时绝不报成功（ok=false）')
    check(h.log.terminateCalls.length >= 3, `5a: 即使落盘抛 EIO 仍调用了全部成员的 terminateTask（calls=${h.log.terminateCalls.length}）`)
    check(h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '5a: 成员会话已被真实终止并关闭')
    const sampleMember = h.offices.get('gamma', m.id)
    check(!!sampleMember && h.controller.canRunTask(sampleMember) === false, '5a: 落盘失败后内存准入闸保持关闭，阻止新执行')
    // 磁盘恢复后再次点击停止，成功收口
    const retryCancel = await bounded(h.controller.cancel(m.id), 2_500, '5a retry cancel')
    check(retryCancel.ok === true && h.controller.get(m.id)?.status === 'cancelled' && !h.controller.get(m.id)?.stopState, '5a: 再次点击停止成功收口落盘')
    h.assertCleanIdle('5a', m.id)
    await h.runner.shutdown()
  }
  {
    // 5b: pendingExits 写入抛 EIO 不挡住真实终止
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
    const h = makeRealHarness('s5b-eio-pending', {
      neverReturnSend: ['gamma'],
      meetingStoreFactory: (dir) => new PendingExitsFlakyStore(dir)
    })
    const m = h.controller.create({ issueId: 'iss_5b', topic: 'pendingExits写入EIO', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.some((s) => s.agent === 'gamma' && s.phase === 'opening'), '5b gamma in flight')
    failPendingExits = true
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '5b cancel with pendingExits EIO')
    await bounded(runP, 2_500, '5b run settle')
    check(stopped.ok === true && h.controller.get(m.id)?.status === 'cancelled', '5b: pendingExits 展示字段写 EIO 只记日志，不挡住停止收口')
    check(h.log.terminateCalls.length >= 3 && h.runner.sessionCount() === 0 && h.liveRemoteSessions.size === 0, '5b: 全部成员仍被真实终止')
    h.assertCleanIdle('5b', m.id)
    await h.runner.shutdown()
  }

  // ========== [6] 停止后晚到的发言不产生 turn、评论或状态变化 ==========
  section('[6] 停止后晚到的发言结果被彻底丢弃（无 done turn、无评论、无状态变化、无未处理 rejection）')
  {
    const lateGate = defer()
    const h = makeRealHarness('s6-late-speech', { sendGates: { beta: lateGate, gamma: lateGate } })
    const m = h.controller.create({ issueId: 'iss_6', topic: '晚到结果丢弃', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.log.sends.filter((s) => s.phase === 'opening').length === 3, '6 all 3 entered opening')
    const stopped = await bounded(h.controller.cancel(m.id), 2_500, '6 cancel')
    await bounded(runP, 2_500, '6 run settle')
    const turnsAtStop = h.meetingStore.turns(m.id).map((t) => ({ id: t.id, status: t.status, agentId: t.agentId }))
    const commentsAtStop = h.log.comments.length
    // 停止完成后才放行晚到的后端回复
    lateGate.resolve()
    await sleep(60)
    const turnsAfterLate = h.meetingStore.turns(m.id).map((t) => ({ id: t.id, status: t.status, agentId: t.agentId }))
    check(stopped.ok && h.controller.get(m.id)?.status === 'cancelled', '6: 停止成功且状态保持 cancelled')
    check(JSON.stringify(turnsAfterLate) === JSON.stringify(turnsAtStop), '6: 晚到发言不新增也不改写任何 turn 状态')
    check(h.log.comments.length === commentsAtStop, '6: 晚到发言不产生 Issue 评论镜像')
    h.assertCleanIdle('6', m.id)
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

  section('[7b] 不支持 detach 的后端：waiting_user 后插话恢复——临时错误保会话增量重试，真失效只重建一次')
  {
    const resumeQueue = []
    const h = makeRealHarness('s7-resume-transient', {
      supportsDetach: false,
      remoteSurvivesClose: true,
      resumeFailures: resumeQueue,
      respond: ({ agent, phase, content }) => {
        if (phase === 'opening') return opening(`${agent} 看法`, agent === 'beta' ? ['需要确认回滚方案'] : [])
        if (phase === 'triage') {
          return triage({
            headline: '存在回滚分歧',
            consensus: [],
            disputes: [{
              question: '回滚方案是否保留',
              covers: ['B1'],
              positions: [{ agentId: 'alpha', stance: '灰度保留' }, { agentId: 'beta', stance: '直接废弃' }],
              recommendation: '小范围灰度保留'
            }]
          })
        }
        if (phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '仍有顾虑' }])
        const chairIds = chairIdsInPrompt(content)
        return verdict({
          headline: '待裁定',
          consensus: ['灰度保留'],
          chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已收悉' }))
        })
      }
    })
    const m = h.controller.create({ issueId: 'iss_7b', topic: '临时错误不销毁会话', participants: threeMembers })
    const r1 = await bounded(h.controller.start(m.id), 4_000, '7b reach waiting_user')
    check(r1.ok && r1.meeting?.status === 'waiting_user', '7b-0: 有分歧自然进入 waiting_user')
    const alphaSession0 = h.offices.get('alpha', m.id)?.sessionId
    check(!!alphaSession0 && h.runner.sessionCount() === 0, `7b-0: waiting_user 后本地连接已释放且保留 sessionId（${alphaSession0}）`)

    // 临时错误：恢复会话 backend.start 抛出 → 绝不销毁会话，重试仍走同一 sessionId + 增量上下文
    const transientInjections = [
      ['503 无可用账号', () => '503 {"error":{"message":"No available accounts"}}'],
      ['429 限流', () => 'HTTP 429 Too Many Requests'],
      ['模型不存在404', () => 'model not found 404'],
      ['回合超时', () => '回合超时（request timeout）']
    ]
    for (const [label, make] of transientInjections) {
      check(h.controller.interject(m.id, `插话（${label}）：补充一条约束`).ok, `7b 临时[${label}]: waiting_user 插话成功`)
      resumeQueue.length = 0
      resumeQueue.push(make)
      const startsMark = h.log.starts.length
      const sendsMark = h.log.sends.length
      const sessionBefore = h.offices.get('alpha', m.id)?.sessionId
      const res = await bounded(h.controller.resume(m.id), 6_000, `7b 临时[${label}] resume`)
      const alphaStarts = h.log.starts.slice(startsMark).filter((s) => s.agent === 'alpha')
      const alphaSends = h.log.sends.slice(sendsMark).filter((s) => s.agent === 'alpha')
      check(res.ok && res.meeting?.status === 'waiting_user', `7b 临时[${label}]: 注入后自动重试并成功完成定稿`)
      check(h.offices.get('alpha', m.id)?.sessionId === sessionBefore, `7b 临时[${label}]: 原 sessionId 未变（before=${sessionBefore}, after=${h.offices.get('alpha', m.id)?.sessionId}）`)
      check(alphaStarts.filter((s) => !s.isResume).length === 0, `7b 临时[${label}]: 未触发重新 bootstrap 引导（非 resume start=${alphaStarts.filter((s) => !s.isResume).length}）`)
      check(alphaStarts.filter((s) => s.injected).length === 1, `7b 临时[${label}]: 注入错误恰好落在恢复会话（resume start）上（injected=${alphaStarts.filter((s) => s.injected).length}）`)
      // 恢复路径下失败首发在 backend.start 即抛出、不产生 send 日志，成功重试即唯一（也是最后一条）verdict send
      const retrySend = alphaSends.filter((s) => s.phase === 'verdict').at(-1)
      check(!!retrySend && retrySend.content.includes('"deliveryMode":"incremental"'), `7b 临时[${label}]: 重试仍为增量上下文（verdict send 数=${alphaSends.filter((s) => s.phase === 'verdict').length}）`)
    }

    // 真会话不存在：清失效 sessionId、重新引导一次、投递全量上下文
    const invalidInjections = [
      ['opencode 404', (ctx) => `OpenCode POST /session/${ctx.resumeSessionId}/prompt_async failed: HTTP 404`],
      ['agy', (ctx) => `conversation "${ctx.resumeSessionId}" not found`],
      ['codex rollout', (ctx) => `Error: thread/resume: thread/resume failed: no rollout found for thread id ${ctx.resumeSessionId} (code -32600)`],
      ['zcode 谱系', () => 'project.session-lineage-invalid']
    ]
    for (const [label, make] of invalidInjections) {
      check(h.controller.interject(m.id, `插话（真失效 ${label}）：再补充一条约束`).ok, `7b 真失效[${label}]: waiting_user 插话成功`)
      resumeQueue.length = 0
      resumeQueue.push(make)
      const startsMark = h.log.starts.length
      const sendsMark = h.log.sends.length
      const sessionBefore = h.offices.get('alpha', m.id)?.sessionId
      const res = await bounded(h.controller.resume(m.id), 6_000, `7b 真失效[${label}] resume`)
      const alphaStarts = h.log.starts.slice(startsMark).filter((s) => s.agent === 'alpha')
      const alphaSends = h.log.sends.slice(sendsMark).filter((s) => s.agent === 'alpha')
      const sessionAfter = h.offices.get('alpha', m.id)?.sessionId
      check(res.ok && res.meeting?.status === 'waiting_user', `7b 真失效[${label}]: 重建后成功完成定稿`)
      check(!!sessionAfter && sessionAfter !== sessionBefore, `7b 真失效[${label}]: 已重建新 sessionId（before=${sessionBefore}, after=${sessionAfter}）`)
      check(alphaStarts.filter((s) => !s.isResume).length === 1, `7b 真失效[${label}]: 只重建引导一次（bootstrap=${alphaStarts.filter((s) => !s.isResume).length}）`)
      const lastSend = alphaSends.filter((s) => s.phase === 'verdict').at(-1)
      check(!!lastSend && !lastSend.content.includes('"deliveryMode":"incremental"'), `7b 真失效[${label}]: 重建会话后投递全量上下文而非增量`)
    }

    // 收尾：全部保留的本地执行已退出，runner 空闲
    const finalStop = await bounded(h.controller.cancel(m.id), 2_500, '7b final cancel')
    check(finalStop.ok && h.controller.get(m.id)?.status === 'cancelled' && h.runner.sessionCount() === 0, '7b 收尾: 停止收口且 runner 空闲')
    h.assertCleanIdle('7b', m.id)
    await h.runner.shutdown()
  }

  // ========== [8] 真实试开问题 #4：自然等待时全部发言已返回，detach 首次超时不立刻判停止受阻，后台有界复查 ==========
  section('[8] 自然进入等待时全部发言已返回：detach 首次超时后台有界复查、始终不退出终判受阻、复查期继续/散会/停止')
  {
    // 8a: 首次 detach 超时（process kill timed out），稍后进程已退出 → 不显示受阻，期间可正常查看和插话
    let gammaExited = false
    let gammaDetachOk = false
    let pauseSent8a = false
    let h8a
    h8a = makeRealHarness('s8a-detach-recover', {
      terminationTimeoutMs: 120,
      releaseRecheckTimeoutMs: 800,
      releaseRecheckIntervalMs: 30,
      respond: ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8a) {
          pauseSent8a = true
          h8a.controller.pause(m8a.id)
        }
        return phase === 'opening' ? opening(`${agent} 独立意见`) : triage({ headline: '一致通过' })
      },
      detachBehavior: async ({ agent }) => {
        if (agent !== 'gamma') return
        if (!gammaExited) throw new Error('process kill timed out')
        gammaDetachOk = true
      }
    })
    const m8a = h8a.controller.create({ issueId: 'iss_8a', topic: '暂停后detach首次超时随后退出', participants: threeMembers })
    const r8a = await bounded(h8a.controller.start(m8a.id), 3_000, '8a start pause')
    const during8a = h8a.controller.get(m8a.id)
    check(r8a.ok && during8a?.status === 'waiting_user' && during8a?.stopReason === 'user_pause',
      `8a: 全部发言返回后暂停自然进入 waiting_user（ok=${r8a.ok}, status=${during8a?.status}）`)
    check(during8a?.stopState === undefined && during8a?.pendingExits === undefined,
      `8a: 首次 detach 超时不立刻判停止受阻（stopState=${during8a?.stopState}, pendingExits=${JSON.stringify(during8a?.pendingExits)}）`)
    check(h8a.controller.interject(m8a.id, '复查期间的插话').ok === true, '8a: 复查期间会议可正常插话')
    // 稍后模拟进程已退出
    await sleep(60)
    gammaExited = true
    await waitFor(() => gammaDetachOk, '8a background recheck confirmed gamma detach', 2_000)
    await sleep(120)
    const after8a = h8a.controller.get(m8a.id)
    check(after8a?.status === 'waiting_user' && after8a?.stopState === undefined && after8a?.pendingExits === undefined,
      `8a: 后台复查确认退出后清理干净、始终不显示受阻（stopState=${after8a?.stopState}）`)
    h8a.assertCleanIdle('8a-waiting', m8a.id)
    const clean8a = await bounded(h8a.controller.cancel(m8a.id), 2_500, '8a cleanup cancel')
    check(clean8a.ok && h8a.liveRemoteSessions.size === 0, '8a: 最终停止回收全部远端会话')
    await h8a.runner.shutdown()

    // 8a2: 首次 detach 挂起超过 detachTaskSession 上限，随后该挂起 promise 正常完成 → 复查接续等待在途 release 并清理干净
    const slowDetachGate = defer()
    let pauseSent8a2 = false
    let h8a2
    h8a2 = makeRealHarness('s8a2-detach-slow-hang', {
      terminationTimeoutMs: 60,
      releaseRecheckTimeoutMs: 800,
      releaseRecheckIntervalMs: 30,
      respond: ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8a2) {
          pauseSent8a2 = true
          h8a2.controller.pause(m8a2.id)
        }
        return opening(`${agent} 独立意见`)
      },
      detachBehavior: async ({ agent }) => {
        if (agent !== 'gamma') return
        await slowDetachGate.promise
      }
    })
    const m8a2 = h8a2.controller.create({ issueId: 'iss_8a2', topic: 'detach慢退后台复查接续', participants: threeMembers })
    const r8a2 = await bounded(h8a2.controller.start(m8a2.id), 3_000, '8a2 start pause')
    check(r8a2.ok && h8a2.controller.get(m8a2.id)?.status === 'waiting_user' && h8a2.controller.get(m8a2.id)?.stopState === undefined,
      '8a2: detach 首次挂起超时不立刻判受阻')
    await sleep(50)
    slowDetachGate.resolve()
    await sleep(140)
    check(h8a2.controller.get(m8a2.id)?.stopState === undefined && h8a2.log.detaches.filter((d) => d.agent === 'gamma').length === 1,
      '8a2: 后台复查复用在途释放 promise 确认退出且不重复调用 detach')
    const clean8a2 = await bounded(h8a2.controller.cancel(m8a2.id), 2_500, '8a2 cleanup cancel')
    check(clean8a2.ok && h8a2.liveRemoteSessions.size === 0, '8a2: 清理远端会话完成')
    await h8a2.runner.shutdown()

    // 8b: 假后端 detach 始终不退出（包含持续报 timeout 与挂起两种情况）→ 复查有界超时后最终显示 stopState='failed'
    let allowExit8b = false
    let pauseSent8b = false
    let h8b
    h8b = makeRealHarness('s8b-detach-always-stuck', {
      terminationTimeoutMs: 80,
      releaseRecheckTimeoutMs: 300,
      releaseRecheckIntervalMs: 30,
      respond: ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8b) {
          pauseSent8b = true
          h8b.controller.pause(m8b.id)
        }
        return phase === 'opening' ? opening(`${agent} 独立意见`) : triage({ headline: '一致通过' })
      },
      detachBehavior: async ({ agent }) => {
        if (agent !== 'gamma') return
        if (!allowExit8b) throw new Error('process kill timed out')
      }
    })
    const m8b = h8b.controller.create({ issueId: 'iss_8b', topic: 'detach始终不退出', participants: threeMembers })
    const r8b = await bounded(h8b.controller.start(m8b.id), 3_000, '8b start pause')
    check(r8b.ok && h8b.controller.get(m8b.id)?.stopState === undefined, '8b: 进入等待时先不立刻显示受阻')
    check(h8b.controller.interject(m8b.id, '复查超时前的插话').ok === true, '8b: 复查期间仍可正常插话')
    await waitFor(() => h8b.controller.get(m8b.id)?.stopState === 'failed', '8b eventually marks stopState=failed', 2_500)
    const failed8b = h8b.controller.get(m8b.id)
    check(failed8b?.status === 'waiting_user' && failed8b?.stopState === 'failed' && failed8b?.pendingExits?.includes('gamma'),
      `8b: 始终不退出在有界复查结束后最终标 stopState=failed 与 pendingExits（${JSON.stringify(failed8b?.pendingExits)}）`)
    allowExit8b = true
    const clean8b = await bounded(h8b.controller.cancel(m8b.id), 2_500, '8b cleanup cancel')
    check(clean8b.ok && h8b.liveRemoteSessions.size === 0, '8b: 允许退出后停止清理干净')
    await h8b.runner.shutdown()

    // 8c: 复查期间点「继续」→ 代次作废旧复查，绝不与继续互相覆盖
    let gammaStuck8c = true
    let pauseSent8c = false
    const triageGate8c = defer()
    let h8c
    h8c = makeRealHarness('s8c-recheck-resume', {
      terminationTimeoutMs: 80,
      releaseRecheckTimeoutMs: 260,
      releaseRecheckIntervalMs: 30,
      respond: async ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8c) {
          pauseSent8c = true
          h8c.controller.pause(m8c.id)
        }
        if (phase === 'triage') {
          await triageGate8c.promise
          return triage({ headline: '继续后一致结案' })
        }
        return opening(`${agent} 独立意见`)
      },
      detachBehavior: async ({ agent }) => {
        if (agent === 'gamma' && gammaStuck8c) throw new Error('process kill timed out')
      }
    })
    const m8c = h8c.controller.create({ issueId: 'iss_8c', topic: '复查期间点继续', participants: threeMembers })
    const r8c1 = await bounded(h8c.controller.start(m8c.id), 3_000, '8c pause')
    check(r8c1.ok && h8c.controller.get(m8c.id)?.stopState === undefined, '8c: 暂停后进入复查期且未标受阻')
    const resumeP8c = h8c.controller.resume(m8c.id)
    await waitFor(() => h8c.log.sends.some((s) => s.phase === 'triage'), '8c resumed into triage')
    // 等待超过原复查超时时长，确认旧复查已被代次作废，不会把运行中的会议覆写成 stopState=failed
    await sleep(360)
    const live8c = h8c.controller.get(m8c.id)
    check(live8c?.status === 'active' && live8c?.stopState === undefined,
      `8c: 超过原复查超时后继续中的会议未被旧复查覆盖（status=${live8c?.status}, stopState=${live8c?.stopState}）`)
    gammaStuck8c = false
    triageGate8c.resolve()
    const r8c2 = await bounded(resumeP8c, 3_000, '8c resume conclude')
    check(r8c2.ok && h8c.controller.get(m8c.id)?.status === 'concluded' && h8c.controller.get(m8c.id)?.stopState === undefined,
      '8c: 继续后正常结案且无残留停止受阻')
    h8c.assertCleanIdle('8c', m8c.id)
    await h8c.runner.shutdown()

    // 8d: 复查期间点「散会」→ 严格确认退出（仍未退出必拒，退出后结案且不被旧复查覆盖）
    let gammaStuck8d = true
    let pauseSent8d = false
    let h8d
    h8d = makeRealHarness('s8d-recheck-adopt', {
      terminationTimeoutMs: 100,
      releaseRecheckTimeoutMs: 500,
      releaseRecheckIntervalMs: 30,
      respond: ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8d) {
          pauseSent8d = true
          h8d.controller.pause(m8d.id)
        }
        return opening(`${agent} 独立意见`)
      },
      detachBehavior: async ({ agent }) => {
        if (agent === 'gamma' && gammaStuck8d) throw new Error('process kill timed out')
      },
      closeBehavior: async ({ agent }) => {
        if (agent === 'gamma' && gammaStuck8d) throw new Error('gamma still alive on adopt')
      }
    })
    const m8d = h8d.controller.create({ issueId: 'iss_8d', topic: '复查期间点散会', participants: threeMembers })
    const r8d = await bounded(h8d.controller.start(m8d.id), 3_000, '8d pause')
    check(r8d.ok && h8d.controller.get(m8d.id)?.stopState === undefined, '8d: 暂停后进入复查期')
    const badAdopt8d = await bounded(h8d.controller.adopt(m8d.id), 2_500, '8d strict adopt fail')
    check(!badAdopt8d.ok && h8d.controller.get(m8d.id)?.status !== 'concluded' && h8d.controller.get(m8d.id)?.stopState === 'failed' && h8d.controller.get(m8d.id)?.stopIntent === 'adopt',
      '8d: 复查期间点散会仍严格确认退出，未退出绝不结案')
    gammaStuck8d = false
    const okAdopt8d = await bounded(h8d.controller.adopt(m8d.id), 2_500, '8d retry adopt ok')
    await sleep(560)
    check(okAdopt8d.ok && h8d.controller.get(m8d.id)?.status === 'concluded' && h8d.controller.get(m8d.id)?.stopState === undefined,
      '8d: 退出确认后散会结案且原复查绝不覆写结案状态')
    h8d.assertCleanIdle('8d', m8d.id)
    await h8d.runner.shutdown()

    // 8e: 复查期间点「停止」→ 严格确认退出（仍未退出必拒，退出后取消且不被旧复查覆盖）
    let gammaStuck8e = true
    let pauseSent8e = false
    let h8e
    h8e = makeRealHarness('s8e-recheck-cancel', {
      terminationTimeoutMs: 100,
      releaseRecheckTimeoutMs: 500,
      releaseRecheckIntervalMs: 30,
      respond: ({ agent, phase }) => {
        if (phase === 'opening' && agent === 'alpha' && !pauseSent8e) {
          pauseSent8e = true
          h8e.controller.pause(m8e.id)
        }
        return opening(`${agent} 独立意见`)
      },
      detachBehavior: async ({ agent }) => {
        if (agent === 'gamma' && gammaStuck8e) throw new Error('process kill timed out')
      },
      closeBehavior: async ({ agent }) => {
        if (agent === 'gamma' && gammaStuck8e) throw new Error('gamma still alive on cancel')
      }
    })
    const m8e = h8e.controller.create({ issueId: 'iss_8e', topic: '复查期间点停止', participants: threeMembers })
    const r8e = await bounded(h8e.controller.start(m8e.id), 3_000, '8e pause')
    check(r8e.ok && h8e.controller.get(m8e.id)?.stopState === undefined, '8e: 暂停后进入复查期')
    const badCancel8e = await bounded(h8e.controller.cancel(m8e.id), 2_500, '8e strict cancel fail')
    check(!badCancel8e.ok && h8e.controller.get(m8e.id)?.stopState === 'failed' && h8e.controller.get(m8e.id)?.pendingExits?.includes('gamma'),
      '8e: 复查期间点停止仍严格确认退出，未退出必报受阻')
    gammaStuck8e = false
    const okCancel8e = await bounded(h8e.controller.cancel(m8e.id), 2_500, '8e retry cancel ok')
    await sleep(560)
    check(okCancel8e.ok && h8e.controller.get(m8e.id)?.status === 'cancelled' && h8e.controller.get(m8e.id)?.stopState === undefined,
      '8e: 退出确认后取消干净且原复查绝不覆写状态')
    h8e.assertCleanIdle('8e', m8e.id)
    await h8e.runner.shutdown()
  }

  check(unhandledRejections.length === 0, `全局零 unhandledRejection（实际 ${unhandledRejections.length}：${unhandledRejections.join('; ')}）`)

  if (process.exitCode) {
    console.log(`\n❌ MEETING RUNNER SMOKE FAILED: ${failures.length}/${total} checks failed`)
    for (const f of failures) console.log(`  - ${f}`)
    process.exit(1)
  }
  console.log(`\n✅ MEETING RUNNER SMOKE PASSED: ${total} checks across scenarios 1-8`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

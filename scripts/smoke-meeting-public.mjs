// 公开发言事实源专项（v3）：同时说的快照版本/来源一致性、具名占位与 Run/执行回合链接、
// 在途插话立即落盘（不污染在途快照）、完整无限额公共上下文、Issue 镜像去重、取消交错防复活、
// stopState 续跑闸门、断线重连双尝试审计、同会话增量投递与会话重建自动回退全量、长报告只投要点。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-public-'))
const bundle = async (source, name) => {
  const outfile = path.join(temporary, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
const [{ MeetingController }, { MeetingStore }, { assembleRoomHistory }, { TaskStore }, { TaskService }, { IssueStore }, { TaskRunner }, { AgentSessionRegistry }] = await Promise.all([
  bundle('src/main/meeting-controller.ts', 'controller'), bundle('src/main/meeting-store.ts', 'meetings'),
  bundle('src/main/meeting-context.ts', 'context'), bundle('src/main/store.ts', 'tasks'),
  bundle('src/main/task-service.ts', 'service'), bundle('src/main/issue-store.ts', 'issues'),
  bundle('src/main/runner.ts', 'runner'), bundle('src/main/agent-sessions.ts', 'registry')
])

let total = 0
const failures = []
const check = (condition, label) => {
  total++
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) { process.exitCode = 1; failures.push(label) }
}
const scenario = (label) => console.log(`\n[${label}]`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`fixture deadline exceeded: ${label}`)
    await sleep(5)
  }
}
const defer = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const speech = (text, data = { ops: [] }) => `${text}\n<meeting-data>${JSON.stringify(data)}</meeting-data>`
const phaseOfPrompt = (content) => {
  const title = /【系统·会议·(?:点子会|评审会)·(.+?)】/.exec(content)?.[1] ?? ''
  return title === '先问你' ? 'questions' : title === '第一轮' ? 'first' : title.startsWith('第 ') ? 'lap' : 'final'
}
const turnDetails = (store, meetingId) => store.readTurns(meetingId, { limit: 500 }).turns
const latestAgentTurn = (store, meetingId, agentId) =>
  store.turns(meetingId).filter((t) => t.agentId === agentId).reduce((best, turn) => ((turn.sequence ?? 0) > (best?.sequence ?? -1) ? turn : best), null)

async function makeFixture(label, { respond, gates = {}, cancelTask, addIssueComment, issueExists, issueId, sessionIds, releaseSession } = {}) {
  const directory = path.join(temporary, label)
  fs.mkdirSync(directory, { recursive: true })
  const store = new MeetingStore(directory)
  const agents = [
    { id: 'alpha', name: '阿尔法·Codex', backend: 'codex-fake', role: '工程师' },
    { id: 'beta', name: '贝塔·Claude', backend: 'claude-fake', role: '工程师' },
    { id: 'gamma', name: '伽马·Gemini', backend: 'gemini-fake', role: '工程师' }
  ]
  const sends = []
  const identityChecks = []
  const cancelCalls = []
  const offices = {
    get: (agentId, meetingId) => ({ id: `office_${meetingId}_${agentId}`, meetingId, meetingTaskRole: 'member', ...(sessionIds ? { sessionId: sessionIds.get(agentId) } : {}) }),
    followUp: async (agentId, content, opts) => {
      const call = { agentId, phase: phaseOfPrompt(content), content }
      const meetingId = opts.meetingId
      const placeholder = latestAgentTurn(store, meetingId, agentId)
      call.placeholderId = placeholder?.id
      call.placeholderStatus = placeholder?.status
      call.placeholderSpeaker = placeholder?.speaker?.name ?? ''
      sends.push(call)
      const identity = { taskId: `office_${meetingId}_${agentId}`, runId: `run_${sends.length}`, turnId: `exec_${sends.length}` }
      opts.onExecution?.(identity)
      const during = store.getTurn(meetingId, placeholder.id)
      identityChecks.push(!!during && during.status === 'speaking' && during.sessionTaskId === identity.taskId
        && during.runId === identity.runId && during.executionTurnId === identity.turnId && during.deliveryState === 'dispatched')
      const gate = gates[`${agentId}:${call.phase}`]
      if (gate) await gate.promise
      const text = respond(call)
      if (text === null) return { ok: false, error: 'backend crashed' }
      return { ok: true, finalText: text }
    }
  }
  const controller = new MeetingController({
    store, offices, getAgents: () => agents,
    issueExists: issueExists ?? (() => true),
    addIssueComment: addIssueComment ?? (() => {}),
    releaseSession: releaseSession ?? (async () => ({ ok: true })),
    cancelTask: cancelTask ?? (async (taskId) => { cancelCalls.push(taskId); return { ok: true } }),
    stopTimeoutMs: 200
  })
  const meeting = await controller.createRoom({
    issueId: issueId ?? `iss_${label}`,
    kind: 'idea',
    topic: `公开发言事实源·${label}`,
    participants: [{ agentId: 'alpha' }, { agentId: 'beta' }, { agentId: 'gamma' }]
  })
  const step = async (action) => {
    const result = await controller.act(meeting.id, action)
    if (!result.ok) throw new Error(result.error)
    await waitFor(() => controller.get(meeting.id).status !== 'active', 'step settle')
    await sleep(5)
    return controller.get(meeting.id)
  }
  return { label, directory, store, controller, meeting, agents, sends, identityChecks, cancelCalls, gates, step }
}

try {
  // ---------- 场景 A：同时说的几位拿到同一公共快照；具名占位与 Run/执行回合链接；超长正文尾部可读 ----------
  scenario('parallel snapshot identity, named placeholders, execution links, long body tail')
  const longSpeech = '发言头部。' + '公开讨论细节保持完整可读。'.repeat(330) + 'TAIL_尾部完整可读'
  const plain = (call) => speech(call.phase === 'first' && call.agentId === 'alpha' ? longSpeech : `${call.agentId} 的${call.phase}发言`, call.phase === 'questions' ? { question: `${call.agentId}?` } : { ops: [] })
  const a = await makeFixture('a-cross-backend', { respond: plain })
  await a.controller.start(a.meeting.id)
  await a.step({ type: 'skip_questions' })
  check(a.controller.get(a.meeting.id).room.waiting === 'talk', 'three different backends finish the first round on the shared public snapshot')
  check(a.identityChecks.length === 6 && a.identityChecks.every(Boolean), 'every speech dispatch calls onExecution once and the turn records exact identity')
  const alphaSendA = a.sends.find((s) => s.agentId === 'alpha' && s.phase === 'first')
  check(alphaSendA.placeholderStatus === 'pending' && alphaSendA.placeholderSpeaker === '阿尔法·Codex', 'a named pending placeholder exists before the provider is invoked')
  const longTurn = a.store.getTurn(a.meeting.id, alphaSendA.placeholderId)
  check(!!longTurn && longTurn.status === 'done' && longTurn.body.length > 4000 && longTurn.body.includes('TAIL_尾部完整可读'), 'speech body longer than legacy limits stays fully readable including its tail')
  check(!!longTurn && longTurn.summary.length <= 500 && !longTurn.summary.includes('TAIL_尾部完整可读'), 'index summary stays within 500 chars and never passes for the full body')
  const firstTurns = turnDetails(a.store, a.meeting.id).filter((turn) => turn.phase === 'first')
  check(firstTurns.length === 3 && firstTurns.every((t) => JSON.stringify(t.delivery?.sourceTurnIds) === JSON.stringify(firstTurns[0].delivery?.sourceTurnIds) && t.delivery.sourceTurnIds.length === 3), 'all three parallel first-round turns share the exact same sourceTurnIds snapshot')
  check(firstTurns.every((t) => t.contextVersion === t.delivery.publicVersion), 'every turn records the matching context version')
  const nameOf = (id) => id
  const snap1 = assembleRoomHistory(a.store, a.meeting.id, { kind: 'idea', nameOf })
  const snap2 = assembleRoomHistory(a.store, a.meeting.id, { kind: 'idea', nameOf })
  check(snap1.text === snap2.text && snap1.delivery.publicVersion === snap2.delivery.publicVersion && snap1.delivery.sourceTurnIds.join() === snap2.delivery.sourceTurnIds.join(), 'assembling the same public snapshot twice yields byte-identical text, version and sources')

  // ---------- 场景 F：在途插话立即落盘，旧请求不被标记为已接收 ----------
  scenario('interjection during an in-flight speech persists immediately without rewriting old snapshot')
  const f = await makeFixture('f-interject-flight', { gates: { 'alpha:lap': defer() }, respond: plain })
  await f.controller.start(f.meeting.id)
  await f.step({ type: 'skip_questions' })
  await f.controller.act(f.meeting.id, { type: 'continue', laps: 1 })
  await waitFor(() => f.sends.some((s) => s.agentId === 'alpha' && s.phase === 'lap'), 'alpha lap in flight')
  const chairNoteF = '用户插话：先补齐风险清单再谈结论'
  check(f.controller.interject(f.meeting.id, chairNoteF).ok, 'interjection is accepted while a speech is in flight')
  const chairF = f.store.turns(f.meeting.id).find((turn) => turn.purpose === 'chair')
  const chairDetailF = f.store.getTurn(f.meeting.id, chairF.id)
  check(chairDetailF.status === 'done' && chairDetailF.body === chairNoteF && (f.controller.get(f.meeting.id).publicVersion ?? 0) >= 1, 'the user note is durably persisted with full body and bumps publicVersion immediately')
  const inFlightF = f.store.getTurn(f.meeting.id, f.sends.find((s) => s.agentId === 'alpha' && s.phase === 'lap').placeholderId)
  check(inFlightF.deliveryState === 'dispatched' && !inFlightF.delivery.chairTurnIds.includes(chairF.id), 'the in-flight speech keeps its pre-interjection snapshot and never falsely claims it saw the note')
  f.gates['alpha:lap'].resolve()
  await waitFor(() => f.controller.get(f.meeting.id).status === 'waiting_user', 'lap done')
  const betaLap = f.sends.find((s) => s.agentId === 'beta' && s.phase === 'lap')
  check(!!betaLap && betaLap.content.includes(`【用户刚说的话（先回应）】\n- ${chairNoteF}`) && !betaLap.content.includes(chairF.id), 'the next speaker gets the note up front without any raw turn id')
  const betaTurn = f.store.getTurn(f.meeting.id, betaLap.placeholderId)
  check(betaTurn.delivery.chairTurnIds.includes(chairF.id), 'the next delivery audit honestly records receipt of the user turn')

  // ---------- 场景 H：真实 IssueStore 镜像：失败重试按 sourceTurnId 去重 ----------
  scenario('mirror to a real IssueStore dedupes retries by sourceTurnId')
  const hDir = path.join(temporary, 'h-mirror')
  const tasksH = new TaskStore(hDir)
  const issuesH = new IssueStore(hDir)
  const serviceH = new TaskService({ store: tasksH, issueStore: issuesH })
  const containerH = serviceH.createTask({ title: 'meeting container', prompt: 'discuss', workdir: hDir, startNow: false })
  issuesH.sync(tasksH.list())
  const issueH = issuesH.get(containerH.issueId)
  let mirrorFailures = 0
  const h = await makeFixture('h-mirror', {
    issueId: issueH.id,
    issueExists: (id) => !!issuesH.get(id),
    addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
      if (mirrorFailures === 0) { mirrorFailures++; throw new Error('mirror transport down') }
      return issuesH.addComment(issueId, content, { type: 'agent', id: authorId }, { meetingId, sourceTurnId })
    },
    respond: plain
  })
  await h.controller.start(h.meeting.id)
  await h.step({ type: 'skip_questions' })
  await h.step({ type: 'end' })
  check(h.controller.get(h.meeting.id).status === 'concluded', 'mirror failure does not derail the meeting')
  const failedMirrorTurnH = turnDetails(h.store, h.meeting.id).find((t) => t.mirror?.state === 'failed')
  check(mirrorFailures === 1 && !!failedMirrorTurnH && failedMirrorTurnH.mirror.attempts === 1 && /mirror transport/.test(failedMirrorTurnH.mirror.lastError ?? ''), 'the first mirror failure is recorded on the turn with its error')
  check(!!failedMirrorTurnH.body && failedMirrorTurnH.body.length > 0, 'the authoritative body stays readable while its mirror is failed')
  check(h.controller.retryMirrors(h.meeting.id).ok && h.store.getTurn(h.meeting.id, failedMirrorTurnH.id).mirror?.state === 'published' && h.store.getTurn(h.meeting.id, failedMirrorTurnH.id).mirror?.attempts === 2, 'retryMirrors publishes the failed mirror with an incremented attempt count')
  const meetingComments = () => issuesH.comments(issueH.id).filter((comment) => comment.meetingId === h.meeting.id)
  check(meetingComments().filter((comment) => comment.sourceTurnId === failedMirrorTurnH.id).length === 1, 'the retried mirror leaves exactly one comment for the source turn')
  const commentCountAfterRetry = meetingComments().length
  h.controller.retryMirrors(h.meeting.id)
  check(meetingComments().length === commentCountAfterRetry, 'retrying again never duplicates already published mirrors')
  const duplicated = issuesH.addComment(issueH.id, 'different text same source', { type: 'user', id: 'user' }, { meetingId: h.meeting.id, sourceTurnId: failedMirrorTurnH.id })
  check(duplicated && duplicated.sourceTurnId === failedMirrorTurnH.id && meetingComments().length === commentCountAfterRetry, 'the IssueStore itself dedupes by meetingId+sourceTurnId')
  const publishedTurns = h.store.turns(h.meeting.id).filter((turn) => turn.status === 'done' && turn.mirror?.state === 'published')
  const grouped = new Map()
  for (const comment of meetingComments()) grouped.set(comment.sourceTurnId, (grouped.get(comment.sourceTurnId) ?? 0) + 1)
  check(meetingComments().length === publishedTurns.length + 1 && [...grouped.values()].every((count) => count === 1), 'every published turn mirrors exactly once (speeches plus the meeting record)')
  check(meetingComments().some((comment) => comment.content.includes('【会议·第一轮】') && comment.author?.id === 'alpha'), 'mirror comments keep the section label and speaker author')
  tasksH.flush()
  issuesH.close()

  // ---------- 场景 I：发言返回与取消交错不复活 ----------
  scenario('late speech cannot revive a cancelled meeting')
  const i = await makeFixture('i-cancel-interleave', { gates: { 'alpha:first': defer() }, respond: plain })
  await i.controller.start(i.meeting.id)
  await i.controller.act(i.meeting.id, { type: 'skip_questions' })
  await waitFor(() => i.sends.filter((send) => send.phase === 'first').length === 3, 'first in flight')
  await sleep(10)
  const cancelResultI = await i.controller.cancel(i.meeting.id)
  check(cancelResultI.ok === true && i.controller.get(i.meeting.id).status === 'cancelled' && i.controller.get(i.meeting.id).stopState === undefined, 'cancelling while a provider promise is parked exits the scheduler once member exits are confirmed')
  i.gates['alpha:first'].resolve()
  await sleep(20)
  check(i.controller.get(i.meeting.id).status === 'cancelled', 'the late return leaves the meeting cancelled (no revival)')
  const cancelledTurns = i.store.turns(i.meeting.id).filter((turn) => turn.status === 'cancelled')
  check(cancelledTurns.length === 1 && cancelledTurns[0].mirror?.state === 'skipped' && i.store.turns(i.meeting.id).filter((turn) => turn.status === 'done').length === 5, 'the interrupted turn is marked cancelled and skipped, done speeches untouched')

  // ---------- 场景 J：stopState 未解除时 resume 不得先改 active ----------
  scenario('resume refuses while stopState cannot settle and never flips status first')
  const j = await makeFixture('j-resume-guard', {
    cancelTask: async () => ({ ok: false, error: 'exit unconfirmed' }),
    releaseSession: async () => ({ ok: false, error: 'exit unconfirmed' }),
    respond: plain
  })
  j.store.update(j.meeting.id, { status: 'waiting_user', stopState: 'failed', blockedReason: 'exit unconfirmed', room: { ...j.meeting.room, waiting: 'paused' } })
  const resumeJ = await j.controller.resume(j.meeting.id)
  check(!resumeJ.ok && j.controller.get(j.meeting.id).status === 'waiting_user' && j.controller.get(j.meeting.id).stopState === 'failed', 'resume is refused while the stop cannot settle and status was never flipped to active')
  check(j.sends.length === 0, 'no member execution was started by the refused resume')

  // ---------- 场景 M：公共历史与超长用户要求完整投递；长报告只投要点 ----------
  scenario('complete public history and user instruction without host limits; reports by gist')
  const huge = '必须完整保留的用户指示'.repeat(1800)
  const reportBody = '报告第一段。' + '细节'.repeat(400) + 'REPORT_TAIL'
  const m2 = await makeFixture('m-unbounded', {
    respond: (call) => call.agentId === 'alpha' && call.phase === 'first'
      ? speech(`结论先说。\n<meeting-report title="调研">${reportBody}</meeting-report>`)
      : plain(call)
  })
  await m2.controller.start(m2.meeting.id)
  await m2.step({ type: 'skip_questions' })
  m2.controller.interject(m2.meeting.id, huge)
  await m2.step({ type: 'continue', laps: 1 })
  const lapSends = m2.sends.filter((call) => call.phase === 'lap')
  check(lapSends.length === 3 && lapSends.every((call) => call.content.includes(huge)), 'every provider receives the entire long user instruction')
  const peer = lapSends.find((call) => call.agentId === 'beta').content
  check(peer.includes('结论先说。') && peer.includes('附长报告《调研》') && !peer.includes('REPORT_TAIL'), 'a long report is passed on as title and gist')
  const reportFile = /需要原文请读 (.+?\.md)/.exec(peer)?.[1]
  check(!!reportFile && fs.readFileSync(reportFile, 'utf8').includes('REPORT_TAIL'), 'the full report is readable at the path given to members')

  // ---------- 场景 O：断线重连保留两次尝试审计并覆盖伪造执行戳 ----------
  scenario('failed send followed by successful resume records every attempt and the successful final turn')
  const reconnectDir = path.join(temporary, 'o-reconnect')
  const reconnectTasks = new TaskStore(reconnectDir)
  const reconnectService = new TaskService({ store: reconnectTasks })
  let failNextSend = true
  const backendTurns = []
  const reconnectBackend = {
    id: 'reconnect-fake', label: 'Reconnect fixture', supportsResume: true,
    async start({ prompt, events, turn, resumeSessionId }) {
      backendTurns.push({ turnId: turn.id, resume: !!resumeSessionId })
      const respond = (content, stamp) => {
        const text = speech('resumed', { question: 'resumed?', ops: [] })
        setTimeout(() => {
          events.onEvent({ kind: 'text', text: 'HOST_EXECUTION_AUDIT', execution: { runId: 'forged-run', turnId: 'forged-turn' } }, stamp)
          events.onTurnEnd({ ok: true, response: text }, stamp)
        }, 2)
      }
      respond(prompt, turn)
      return {
        sessionId: 'reconnect-provider-session', turnScoped: true,
        async send(content, stamp) {
          backendTurns.push({ turnId: stamp.id, resume: false })
          if (failNextSend) { failNextSend = false; throw Object.assign(new Error('EPIPE: broken pipe'), { delivery: 'not_sent' }) }
          respond(content, stamp)
        }, async stop() {}, async close() {}
      }
    }
  }
  const reconnectAgents = [{ id: 'alpha', name: 'Alpha', backend: reconnectBackend.id, role: '工程师' }, { id: 'gamma', name: 'Gamma', backend: reconnectBackend.id, role: '工程师' }]
  const reconnectRunner = new TaskRunner(reconnectTasks, new Map([[reconnectBackend.id, reconnectBackend]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
  reconnectRunner.attachTeam(() => reconnectAgents)
  const reconnectOffices = new AgentSessionRegistry({ store: reconnectTasks, taskService: reconnectService, runner: reconnectRunner, getAgents: () => reconnectAgents, waitPollMs: 2 })
  const reconnectStore = new MeetingStore(reconnectDir)
  const reconnectController = new MeetingController({ store: reconnectStore, offices: reconnectOffices, getAgents: () => reconnectAgents, taskStore: reconnectTasks, issueExists: () => true, releaseSession: (taskId) => reconnectRunner.detachTaskSession(taskId), cancelTask: (taskId) => reconnectRunner.terminateTask(taskId) })
  reconnectRunner.attachMeetingGuard((task) => reconnectController.canRunTask(task))
  const reconnectMeeting = await reconnectController.createRoom({ issueId: 'iss_reconnect', kind: 'idea', topic: 'reconnect', participants: [{ agentId: 'alpha' }, { agentId: 'gamma' }] })
  try {
    const reconnectResult = await reconnectController.start(reconnectMeeting.id)
    const resumedSpeech = turnDetails(reconnectStore, reconnectMeeting.id).find((turn) => (turn.delivery?.attempts?.length ?? 0) === 2)
    const attempts = resumedSpeech?.delivery?.attempts ?? []
    check(reconnectResult.meeting?.room.waiting === 'answers' && resumedSpeech?.status === 'done', 'a dead provider connection can reconnect and still complete the same named speech')
    check(attempts.length === 2 && attempts[0].turnId !== attempts[1].turnId && attempts[0].runId === attempts[1].runId, 'delivery audit preserves both failed send and successful resume attempts under the same Run')
    check(resumedSpeech.executionTurnId === attempts.at(-1)?.turnId && backendTurns.some((entry) => entry.resume && entry.turnId === resumedSpeech.executionTurnId), 'formal body links the successful resumed execution turn, never just the failed first attempt')
    check(attempts.every((attempt) => attempt.taskId === resumedSpeech.sessionTaskId && Number.isFinite(attempt.dispatchedAt)), 'every dispatch attempt carries exact member-task and timestamp provenance')
    const executionEvents = reconnectTasks.readEvents(resumedSpeech.sessionTaskId).filter((event) => event.text === 'HOST_EXECUTION_AUDIT')
    check(executionEvents.length > 1 && executionEvents.every((event) => event.execution?.runId && event.execution.runId !== 'forged-run' && backendTurns.some((turn) => turn.turnId === event.execution?.turnId)), 'runner overwrites forged backend execution stamps with immutable host Run/Turn identities')
    const speechEvents = executionEvents.filter((event) => event.execution?.turnId === resumedSpeech.executionTurnId)
    check(speechEvents.length === 1 && speechEvents[0].execution.runId === resumedSpeech.runId && executionEvents.some((event) => event.execution.turnId !== resumedSpeech.executionTurnId), 'reconnected speech logs remain precisely scoped apart from warmup and other turns')
  } finally {
    reconnectOffices.dispose()
    await reconnectRunner.shutdown()
  }

  // ---------- 场景 P：同会话增量历史投递与会话重建自动回退全量 ----------
  scenario('session-aware incremental history and full fallback on rebuild')
  {
    const sessions = new Map([['alpha', 'sess_alpha_1'], ['beta', 'sess_beta_1'], ['gamma', 'sess_gamma_1']])
    const q = await makeFixture('p-incremental', {
      sessionIds: sessions,
      respond: (call) => speech(`${call.agentId.toUpperCase()}_${call.phase}_BODY`, call.phase === 'questions' ? { question: '?' } : { ops: [] })
    })
    await q.controller.start(q.meeting.id)
    await q.step({ type: 'skip_questions' })
    await q.step({ type: 'continue', laps: 1 })
    const alphaLap = q.sends.filter((c) => c.agentId === 'alpha' && c.phase === 'lap').at(-1)
    check(alphaLap.content.includes('【上次之后的新发言】') && !alphaLap.content.includes('ALPHA_first_BODY') && alphaLap.content.includes('BETA_first_BODY'), 'same session only receives what it has not seen')
    check(q.store.turns(q.meeting.id).filter((t) => t.agentId === 'alpha' && t.status === 'done').every((t) => q.store.getTurn(q.meeting.id, t.id)?.delivery?.providerSessionId === 'sess_alpha_1'), 'completed turns record the exact providerSessionId')
    sessions.set('alpha', 'sess_alpha_2')
    await q.step({ type: 'continue', laps: 1 })
    const rebuilt = q.sends.filter((c) => c.agentId === 'alpha' && c.phase === 'lap').at(-1)
    check(rebuilt.content.includes('【此前的发言】') && rebuilt.content.includes('ALPHA_first_BODY'), 'when providerSessionId changes the controller falls back to full public history')
  }

  if (process.exitCode) {
    console.log(`\nFAILED meeting public smoke: ${failures.length}/${total} checks failed`)
    for (const failure of failures) console.log(`  - ${failure}`)
    process.exit(1)
  }
  console.log(`\n✅ MEETING PUBLIC SMOKE PASSED: ${total} checks`)
} finally {
  const cleanupPath = path.resolve(temporary)
  if (path.dirname(cleanupPath) !== path.resolve(os.tmpdir()) || !path.basename(cleanupPath).startsWith('agentdeck-meeting-public-')) throw new Error('unsafe temporary cleanup path')
  fs.rmSync(cleanupPath, { recursive: true, force: true })
}

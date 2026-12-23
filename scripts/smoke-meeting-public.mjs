// 公开发言事实源专项（v2 适配）：会议公开快照的版本/来源一致性、具名占位与 Run/执行回合链接、
// 在途插话立即落盘（不污染在途快照）、完整无限额公共上下文、Issue 镜像去重、取消交错防复活、
// stopState 续跑闸门、断线重连双尝试审计、同会话增量投递与会话重建自动回退全量。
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
const [{ MeetingController }, { MeetingStore }, { assembleMeetingContext }, { TaskStore }, { TaskService }, { IssueStore }, { TaskRunner }, { AgentSessionRegistry }] = await Promise.all([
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
const jsonBlock = (obj) => '```json\n' + JSON.stringify(obj) + '\n```'
const openingJson = (position = 'agree', blocking = [], suggestions = []) => jsonBlock({ position, blocking, suggestions })
const triageJson = (overrides = {}) => jsonBlock({
  headline: 'consensus reached',
  consensus: [{ text: 'ship', covers: [] }],
  disputes: [],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})
const rebuttalJson = (responses = []) => jsonBlock({ responses })
const verdictJson = (overrides = {}) => jsonBlock({
  headline: 'final verdict',
  consensus: ['ship'],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})
const classify = (content) => {
  const round = Number(content.match(/【系统·会议·第 (\d+) 轮\//)?.[1] ?? content.match(/"round":(\d+)/)?.[1] ?? 0)
  if (content.includes('主持人归纳重发')) return { round, phase: 'triage-retry' }
  if (content.includes('最终定稿重发')) return { round, phase: 'verdict-retry' }
  if (content.includes('独立发言（opening）')) return { round, phase: 'opening' }
  if (content.includes('主持人归纳（triage）')) return { round, phase: 'triage' }
  if (content.includes('分歧回应（rebuttal）')) return { round, phase: 'rebuttal' }
  if (content.includes('最终定稿（verdict）')) return { round, phase: 'verdict' }
  return { round, phase: 'unknown' }
}
const speechDone = (store, meetingId) => store.turns(meetingId).filter((turn) => turn.status === 'done' && turn.purpose !== 'minutes')
const turnDetails = (store, meetingId) => store.readTurns(meetingId, { limit: 500 }).turns
const latestAgentTurn = (store, meetingId, agentId) =>
  store.turns(meetingId).filter((t) => t.agentId === agentId).reduce((best, turn) => ((turn.sequence ?? 0) > (best?.sequence ?? -1) ? turn : best), null)
const extractChairIds = (content) => [...content.matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1])

function makeFixture(label, { respond, gates = {}, cancelTask, addIssueComment, issueExists, issueId, maxSpeeches } = {}) {
  const directory = path.join(temporary, label)
  fs.mkdirSync(directory, { recursive: true })
  const store = new MeetingStore(directory)
  const agents = [
    { id: 'alpha', name: '阿尔法·Codex', backend: 'codex-fake', role: '工程师' },
    { id: 'beta', name: '贝塔·Claude', backend: 'claude-fake', role: '工程师' },
    { id: 'gamma', name: '伽马·Gemini', backend: 'gemini-fake', role: '工程师' }
  ]
  const calls = []
  const sends = []
  const identityChecks = []
  const cancelCalls = []
  const offices = {
    get: (agentId, meetingId) => ({ id: `office_${meetingId}_${agentId}`, meetingId, meetingTaskRole: 'member' }),
    followUp: async (agentId, content, opts) => {
      const call = { agentId, ...classify(content), content }
      const meetingId = opts.meetingId
      const placeholder = latestAgentTurn(store, meetingId, agentId)
      call.placeholderId = placeholder?.id
      call.placeholderStatus = placeholder?.status
      call.placeholderSpeaker = placeholder?.speaker?.name ?? ''
      sends.push(call)
      const identity = { taskId: `member_${meetingId}_${agentId}`, runId: `run_${sends.length}`, turnId: `exec_${sends.length}` }
      opts.onExecution?.(identity)
      const during = store.getTurn(meetingId, placeholder.id)
      identityChecks.push(!!during && during.status === 'speaking' && during.sessionTaskId === identity.taskId
        && during.runId === identity.runId && during.executionTurnId === identity.turnId && during.deliveryState === 'dispatched')
      const gate = gates[`${agentId}:${call.phase}:${call.round}`] ?? gates[`${agentId}:${call.phase}`]
      if (gate) await gate.promise
      calls.push(call)
      const text = respond(call)
      call.response = text
      if (text === null) return { ok: false, error: 'backend crashed' }
      return { ok: true, finalText: text }
    }
  }
  const controller = new MeetingController({
    store, offices, getAgents: () => agents,
    issueExists: issueExists ?? (() => true),
    addIssueComment: addIssueComment ?? (() => {}),
    cancelTask: cancelTask ?? (async (taskId) => { cancelCalls.push(taskId); return { ok: true } }),
    stopTimeoutMs: 200
  })
  const meeting = controller.create({
    issueId: issueId ?? `iss_${label}`,
    topic: `公开发言事实源·${label}`,
    ...(maxSpeeches ? { maxSpeeches } : {}),
    participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'beta', role: 'member' }, { agentId: 'gamma', role: 'member' }]
  })
  return { label, directory, store, controller, meeting, agents, calls, sends, identityChecks, cancelCalls, gates }
}

try {
  // ---------- 场景 A：不同后端同一公共快照；具名占位与 Run/执行回合链接；超长正文尾部可读 ----------
  scenario('cross-backend snapshot identity, named placeholders, execution links, long body tail')
  const longOpening = '独立发言头部。' + '公开讨论细节保持完整可读。'.repeat(330) + 'OPENING_TAIL_尾部完整可读'
  const converged = (call) => {
    if (call.phase === 'opening') return `${call.agentId === 'alpha' ? longOpening : `${call.agentId} 独立意见`}\n${openingJson('支持方案A')}`
    if (call.phase === 'triage') {
      const chairIds = extractChairIds(call.content)
      return triageJson({ headline: 'ship A', consensus: [{ text: 'ship A', covers: [] }], chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已纳入' })) })
    }
    if (call.phase === 'verdict') {
      const chairIds = extractChairIds(call.content)
      return verdictJson({ headline: 'ship A', consensus: ['ship A'], chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已纳入' })) })
    }
    return rebuttalJson([])
  }
  const a = makeFixture('a-cross-backend', { respond: converged })
  const resultA = await a.controller.start(a.meeting.id)
  check(resultA.ok && resultA.meeting?.status === 'concluded', 'three different backends converge on the shared public snapshot')
  check(a.identityChecks.length === 4 && a.identityChecks.every(Boolean), 'every speech dispatch calls onExecution once and the turn records exact identity (sessionTaskId/runId/executionTurnId/dispatched)')
  const alphaSendA = a.sends.find((s) => s.agentId === 'alpha' && s.phase === 'opening')
  check(alphaSendA.placeholderStatus === 'pending' && alphaSendA.placeholderSpeaker === '阿尔法·Codex', 'a named pending placeholder exists before the provider is invoked')
  const openingTurnA = a.store.getTurn(a.meeting.id, alphaSendA.placeholderId)
  check(!!openingTurnA && openingTurnA.status === 'done' && openingTurnA.body.length > 4000 && openingTurnA.body.includes('OPENING_TAIL_尾部完整可读'), 'speech body longer than legacy 1000/4000 limits stays fully readable including its tail')
  check(!!openingTurnA && openingTurnA.summary.length <= 500 && !openingTurnA.summary.includes('OPENING_TAIL_尾部完整可读'), 'index summary stays within 500 chars and never passes for the full body')
  const speechA = turnDetails(a.store, a.meeting.id).filter((turn) => turn.status === 'done' && turn.purpose !== 'minutes')
  const openingDetailsA = speechA.filter((t) => t.phase === 'opening')
  const triageDetailA = speechA.find((t) => t.phase === 'triage')
  check(openingDetailsA.length === 3 && openingDetailsA.every((t) => JSON.stringify(t.delivery?.sourceTurnIds) === JSON.stringify(openingDetailsA[0].delivery?.sourceTurnIds)), 'all three parallel opening turns share the exact same sourceTurnIds snapshot')
  check(!!triageDetailA && triageDetailA.delivery?.sourceTurnIds?.length === 3 && triageDetailA.contextVersion === triageDetailA.delivery?.publicVersion, 'triage turn sees all three completed openings and records matching contextVersion')
  const snap1 = assembleMeetingContext(a.store, a.controller.get(a.meeting.id), [])
  const snap2 = assembleMeetingContext(a.store, a.controller.get(a.meeting.id), [])
  check(snap1.text === snap2.text && snap1.delivery.publicVersion === snap2.delivery.publicVersion && snap1.delivery.sourceTurnIds.join() === snap2.delivery.sourceTurnIds.join(), 'assembling the same public snapshot twice yields byte-identical text, version and sources')

  // ---------- 场景 B：分歧稳定 ID（D1）与宿主裁决边界 ----------
  scenario('stable dispute id and conservative rebuttal parsing')
  const b = makeFixture('b-dispute-conservative', {
    respond: (call) => {
      if (call.phase === 'opening') return openingJson('观点', call.agentId === 'beta' ? ['需要压测证明'] : [])
      if (call.phase === 'triage') {
        return triageJson({
          headline: '是否先压测存在分歧',
          consensus: [],
          disputes: [{ question: '是否先压测', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '直接上线' }, { agentId: 'beta', stance: '先压测' }], recommendation: '灰度压测' }]
        })
      }
      if (call.phase === 'rebuttal') {
        if (call.agentId === 'beta') return '讨论方向认可\n```json\n{"responses":[{"id":"D1","verdict":"accept"' // 截断 JSON
        return rebuttalJson([{ id: 'D1', verdict: 'accept', reason: '同意灰度' }])
      }
      return verdictJson({ headline: '等待决定', consensus: [] })
    }
  })
  const resultB = await b.controller.start(b.meeting.id)
  check(resultB.ok && resultB.meeting?.status === 'waiting_user' && resultB.meeting?.stopReason === 'needs_decision', 'truncated rebuttal JSON conservatively holds the dispute open')
  const d1 = resultB.meeting?.disputes?.[0]
  check(d1?.id === 'D1' && d1.status === 'open' && d1.responses?.find((r) => r.agentId === 'beta')?.verdict === 'hold', 'host keeps D1 open and records beta truncated rebuttal as hold')
  const ruledB = b.controller.rule(b.meeting.id, 'D1', { choice: 'position', agentId: 'beta' })
  check(ruledB.ok && ruledB.meeting?.status === 'concluded' && ruledB.meeting?.disputes?.[0]?.id === 'D1' && ruledB.meeting?.disputes?.[0]?.status === 'ruled', 'user ruling closes stable D1 and concludes meeting')

  // ---------- 场景 C：多份竞争 JSON 块歧义不采纳，自动重发后才采纳 ----------
  scenario('ambiguous multiple JSON blocks in triage rejected conservatively and retried')
  let triageRetryCount = 0
  const c = makeFixture('c-ambiguous-json', {
    respond: (call) => {
      if (call.phase === 'opening') return openingJson('一致')
      if (call.phase === 'triage') return `${triageJson({ headline: 'A稿' })}\n${triageJson({ headline: 'B稿' })}`
      if (call.phase === 'triage-retry') { triageRetryCount++; return triageJson({ headline: '唯一正稿', consensus: [{ text: 'ship C', covers: [] }] }) }
      return verdictJson()
    }
  })
  const resultC = await c.controller.start(c.meeting.id)
  check(triageRetryCount === 1 && resultC.ok && resultC.meeting?.status === 'concluded' && resultC.meeting?.minutes[0]?.headline === '唯一正稿', 'ambiguous double triage JSON is rejected and recovered via single same-session retry')

  // ---------- 场景 F：在途插话立即落盘，旧请求不被标记为已接收，下一阶段【主席要求】带 turnId ----------
  scenario('interjection during an in-flight opening persists immediately without rewriting old snapshot')
  const f = makeFixture('f-interject-flight', { gates: { 'alpha:opening:1': defer() }, respond: converged })
  const startedF = f.controller.start(f.meeting.id)
  await waitFor(() => f.sends.some((s) => s.agentId === 'alpha' && s.phase === 'opening'), 'alpha opening in flight')
  const chairNoteF = '用户插话：先补齐风险清单再谈结论'
  const interjectedF = f.controller.interject(f.meeting.id, chairNoteF)
  check(interjectedF.ok, 'interjection is accepted while opening speeches are in flight')
  const chairF = f.store.turns(f.meeting.id).find((turn) => turn.purpose === 'chair')
  const chairDetailF = f.store.getTurn(f.meeting.id, chairF.id)
  check(chairDetailF.status === 'done' && chairDetailF.body === chairNoteF && (f.controller.get(f.meeting.id).publicVersion ?? 0) >= 1, 'the chair note is durably persisted with full body and bumps publicVersion immediately')
  const alphaInFlightF = f.store.getTurn(f.meeting.id, f.sends.find((s) => s.agentId === 'alpha').placeholderId)
  check(alphaInFlightF.deliveryState === 'dispatched' && !alphaInFlightF.delivery.chairTurnIds.includes(chairF.id), 'the in-flight opening keeps its pre-interjection snapshot and never falsely claims it saw the note')
  f.gates['alpha:opening:1'].resolve()
  const resultF = await startedF
  check(resultF.ok && resultF.meeting?.status === 'concluded', 'the meeting still converges after triage answers the interjection')
  const triageCallF = f.calls.find((call) => call.phase === 'triage')
  check(!!triageCallF && triageCallF.content.includes(`- [插话1] ${chairNoteF}`) && !triageCallF.content.includes(chairF.id), 'triage prompt places chair note with short label in the chair requirements section without raw turnId')
  const triageTurnF = turnDetails(f.store, f.meeting.id).find((t) => t.phase === 'triage' && t.status === 'done')
  check(!!triageTurnF && triageTurnF.delivery.chairTurnIds.includes(chairF.id), 'triage delivery audit honestly records receipt of the chair turn')
  check(resultF.meeting?.minutes[0]?.chairResponses?.some((r) => r.turnId === chairF.id && r.verdict === 'adopted'), 'final minutes carry explicit response to the chair note')

  // ---------- 场景 G：verdict 期间插话不改写旧快照、不自动再跑，进 waiting_user 后 resume 只多 1 次发言 ----------
  scenario('interjection during verdict enters waiting_user and resume runs one verdict')
  const g = makeFixture('g-interject-verdict', {
    gates: { 'alpha:verdict:1': defer() },
    respond: (call) => {
      if (call.phase === 'opening') return openingJson('看法', call.agentId === 'beta' ? ['写明交付日期'] : [])
      if (call.phase === 'triage') {
        return triageJson({
          headline: '待确认日期',
          consensus: [],
          disputes: [{ question: '交付日期', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '周五' }, { agentId: 'beta', stance: '下周一' }], recommendation: '周五' }]
        })
      }
      if (call.phase === 'rebuttal') return rebuttalJson([{ id: 'D1', verdict: 'accept', reason: '同意' }])
      const chairIds = extractChairIds(call.content)
      return verdictJson({ headline: `定稿轮 ${call.round}`, consensus: ['周五交付'], chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已写明' })) })
    }
  })
  const startedG = g.controller.start(g.meeting.id)
  await waitFor(() => g.sends.some((s) => s.phase === 'verdict' && s.round === 1), 'verdict 1 in flight')
  const chairNoteG = '用户插话：纪要里写明交付日期与责任人'
  check(g.controller.interject(g.meeting.id, chairNoteG).ok, 'interjection during verdict is accepted')
  const chairG = g.store.turns(g.meeting.id).find((turn) => turn.purpose === 'chair')
  const verdictInFlight = g.store.getTurn(g.meeting.id, g.sends.at(-1).placeholderId)
  check(verdictInFlight.deliveryState === 'dispatched' && !verdictInFlight.delivery.chairTurnIds.includes(chairG.id), 'in-flight verdict keeps pre-note snapshot')
  g.gates['alpha:verdict:1'].resolve()
  const midG = await startedG
  check(midG.ok && midG.meeting?.status === 'waiting_user' && midG.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === chairG.id && r.verdict === 'unanswered'), 'interjection arriving during verdict does not auto-loop and marks it unanswered in waiting_user')
  const sendsBeforeResumeG = g.sends.length
  const resumedG = await g.controller.resume(g.meeting.id)
  check(resumedG.ok && resumedG.meeting?.status === 'concluded' && g.sends.length === sendsBeforeResumeG + 1, 'resume after verdict interjection runs exactly 1 verdict and concludes')
  check(resumedG.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === chairG.id && r.verdict === 'adopted'), 'the resumed verdict explicitly answers the chair note')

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
  const h = makeFixture('h-mirror', {
    issueId: issueH.id,
    issueExists: (id) => !!issuesH.get(id),
    addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
      if (mirrorFailures === 0) { mirrorFailures++; throw new Error('mirror transport down') }
      return issuesH.addComment(issueId, content, { type: 'agent', id: authorId }, { meetingId, sourceTurnId })
    },
    respond: converged
  })
  const resultH = await h.controller.start(h.meeting.id)
  check(resultH.ok && resultH.meeting?.status === 'concluded', 'mirror failure does not derail the meeting')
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
  const publishedTurns = h.store.turns(h.meeting.id).filter((turn) => turn.status === 'done' && turn.purpose !== 'minutes' && turn.mirror?.state === 'published')
  const grouped = new Map()
  for (const comment of meetingComments()) grouped.set(comment.sourceTurnId, (grouped.get(comment.sourceTurnId) ?? 0) + 1)
  check(meetingComments().length === publishedTurns.length + 1 && [...grouped.values()].every((count) => count === 1), 'every published turn mirrors exactly once (speeches plus the minutes record)')
  check(meetingComments().some((comment) => comment.content.includes('【会议·第 1 轮/独立发言】') && comment.author?.id === 'alpha'), 'mirror comments keep the v2 phase label and speaker author')
  tasksH.flush()
  issuesH.close()

  // ---------- 场景 I：triage 返回与取消交错不复活 ----------
  scenario('late triage result cannot revive a cancelled meeting')
  const i = makeFixture('i-cancel-interleave', {
    gates: { 'alpha:triage:1': defer() },
    respond: converged
  })
  const startedI = i.controller.start(i.meeting.id)
  await waitFor(() => i.sends.some((send) => send.phase === 'triage'), 'triage in flight')
  const cancelResultI = await i.controller.cancel(i.meeting.id)
  check(cancelResultI.ok === true && i.controller.get(i.meeting.id).status === 'cancelled' && i.controller.get(i.meeting.id).stopState === undefined, 'cancelling while provider promise is parked exits scheduler immediately once member exits are confirmed')
  check(i.cancelCalls.length === 3, 'stop swept every member execution')
  i.gates['alpha:triage:1'].resolve()
  await sleep(20)
  const resultI = await startedI
  const finalI = i.controller.get(i.meeting.id)
  check(resultI.meeting?.status === 'cancelled' && finalI.status === 'cancelled', 'the late triage return leaves the meeting cancelled (no revival)')
  check(finalI.minutes.length === 0, 'no minutes were appended after cancellation')
  check(i.store.turns(i.meeting.id).every((turn) => turn.purpose !== 'minutes'), 'no minutes record is published after cancellation')
  const cancelledTurns = i.store.turns(i.meeting.id).filter((turn) => turn.status === 'cancelled')
  check(cancelledTurns.length === 1 && cancelledTurns[0].mirror?.state === 'skipped' && speechDone(i.store, i.meeting.id).length === 3, 'the interrupted triage turn is marked cancelled and skipped, done openings untouched')

  // ---------- 场景 J：stopState 未解除时 resume 不得先改 active ----------
  scenario('resume refuses while stopState is set and never flips status first')
  const j = makeFixture('j-resume-guard', {
    maxSpeeches: 2,
    cancelTask: async () => ({ ok: false, error: 'exit unconfirmed' }),
    respond: converged
  })
  const resultJ = await j.controller.start(j.meeting.id)
  check(!resultJ.ok && /exit unconfirmed/.test(resultJ.error ?? ''), 'an unconfirmed member exit fails the start sweep visibly')
  const midJ = j.controller.get(j.meeting.id)
  check(midJ.status === 'waiting_user' && midJ.stopState === 'failed', 'the meeting stays waiting_user with a durable failed stop state')
  const sendsBeforeJ = j.sends.length
  const resumeJ = await j.controller.resume(j.meeting.id)
  check(!resumeJ.ok && j.controller.get(j.meeting.id).status === 'waiting_user' && j.controller.get(j.meeting.id).stopState === 'failed', 'resume is refused while stopState is set and status was never flipped to active')
  check(j.sends.length === sendsBeforeJ, 'no member execution was started by the refused resume')

  // ---------- 场景 M1：所有公共历史保持完整，不设宿主字符限额或自动摘录 ----------
  scenario('complete public history without host limits, excerpts or omissions')
  const storeM1 = new MeetingStore(path.join(temporary, 'm1-context'))
  const meetingM1 = storeM1.create({ issueId: 'iss_m1', topic: '压缩账本', participants: [{ agentId: 'alpha', role: 'host' }] })
  const phasesM1 = ['opening', 'opening', 'triage', 'rebuttal', 'verdict', 'opening', 'triage', 'rebuttal', 'verdict', 'opening', 'opening', 'triage', 'rebuttal', 'verdict']
  const bodiesM1 = []
  for (let index = 0; index < 14; index++) {
    const id = `turn_m1_${String(index).padStart(2, '0')}`
    const body = `M1第${index}段。` + '需要完整保留的讨论内容'.repeat(180)
    bodiesM1.push(body)
    storeM1.appendTurn({ id, meetingId: meetingM1.id, round: 1, phase: phasesM1[index], purpose: index === 10 ? 'chair' : 'speech', agentId: index === 10 ? 'user' : (index % 2 ? 'beta' : 'alpha'), officeTaskId: '', status: 'pending', speaker: { name: `成员${index}`, role: 'member', platform: `backend-${index % 3}` }, executionEpoch: 1 })
    storeM1.updateTurn(meetingM1.id, id, { status: 'done', publicVersion: index + 1, summary: body.slice(0, 100) }, body)
  }
  const assembleM1 = () => assembleMeetingContext(storeM1, meetingM1, [])
  const packed1 = assembleM1()
  const packed2 = assembleM1()
  check(packed1.text === packed2.text && packed1.delivery.publicVersion === packed2.delivery.publicVersion, 'full assembly is deterministic for the same snapshot')
  check(packed1.delivery.compressions.length === 0 && packed1.delivery.omittedTurnIds.length === 0, 'host neither compresses nor omits any public history')
  check(bodiesM1.every((body) => packed1.text.includes(body)) && !packed1.text.includes('[宿主摘录'), 'every old and new public body is sent in full')
  check(storeM1.getTurn(meetingM1.id, 'turn_m1_05').body === bodiesM1[5], 'assembly never rewrites the authoritative stored body')
  check(packed1.delivery.sourceTurnIds.length === bodiesM1.length, 'source audit accounts for every complete public body')

  // ---------- 场景 M2：超长主席插话完整投递，不设宿主字符限额 ----------
  scenario('controller dispatches full long chair requirement without host cap')
  const m2 = makeFixture('m2-unbounded', { respond: converged })
  const hugeInstruction = '必须完整保留的用户指示'.repeat(7000)
  m2.store.appendTurn({ id: 'turn_chair_big', meetingId: m2.meeting.id, round: 1, phase: 'opening', purpose: 'chair', agentId: 'user', officeTaskId: '', status: 'pending', speaker: { name: '用户', role: '主席', platform: 'user' }, executionEpoch: 1 })
  m2.store.updateTurn(m2.meeting.id, 'turn_chair_big', { status: 'done', publicVersion: 1, summary: '超长用户要求' }, '用户要求正文。' + hugeInstruction)
  const resultM2 = await m2.controller.start(m2.meeting.id)
  check(resultM2.ok && resultM2.meeting?.status === 'concluded', 'oversized public context does not terminate a meeting that providers can complete')
  check(!resultM2.meeting?.blockedReason, 'no host character-limit error is invented')
  check(m2.sends.length === 4 && m2.sends.every((call) => call.content.includes(hugeInstruction)), 'every provider receives the entire long user instruction')
  const deliveredTurnM2 = m2.store.turns(m2.meeting.id).find((turn) => turn.agentId === 'alpha' && turn.phase === 'opening')
  check(deliveredTurnM2?.status === 'done' && deliveredTurnM2.deliveryState === 'accepted', 'the oversized speech records real successful dispatch and acceptance')
  const deliveredContextM2 = m2.store.getTurn(m2.meeting.id, deliveredTurnM2.id)?.delivery
  check(deliveredContextM2?.publicVersion === 1 && deliveredContextM2.sourceTurnIds.includes('turn_chair_big'), 'oversized dispatch keeps its actual public version and source range')
  check(deliveredContextM2?.protectedTurnIds.includes('turn_chair_big') && deliveredContextM2.compression.originalLength === deliveredContextM2.compression.keptLength && deliveredContextM2.compression.keptLength > 32000, 'delivery audit proves the long context was delivered without cap or compression')
  check(deliveredContextM2?.attempts?.length === 1 && deliveredTurnM2.deliveredAt, 'oversized input records actual execution identity and dispatch time')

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
        const text = content.includes('主持人归纳（triage）') ? triageJson({ headline: 'resumed consensus', consensus: [{ text: 'resumed consensus', covers: [] }] }) : openingJson('resumed')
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
          if (failNextSend) { failNextSend = false; throw new Error('EPIPE: broken pipe') }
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
  const reconnectController = new MeetingController({ store: reconnectStore, offices: reconnectOffices, getAgents: () => reconnectAgents, taskStore: reconnectTasks, issueExists: () => true, cancelTask: (taskId) => reconnectRunner.terminateTask(taskId) })
  reconnectRunner.attachMeetingGuard((task) => reconnectController.canRunTask(task))
  const reconnectMeeting = reconnectController.create({ issueId: 'iss_reconnect', topic: 'reconnect', participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'gamma', role: 'member' }] })
  try {
    const reconnectResult = await reconnectController.start(reconnectMeeting.id)
    const resumedSpeech = turnDetails(reconnectStore, reconnectMeeting.id).find((turn) => (turn.delivery?.attempts?.length ?? 0) === 2)
    const attempts = resumedSpeech?.delivery?.attempts ?? []
    check(reconnectResult.meeting?.status === 'concluded' && resumedSpeech?.status === 'done', 'a dead provider connection can reconnect and still complete the same named speech')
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
  scenario('session-aware incremental history avoids O(T^3) duplication and falls back on rebuild')
  {
    const incDir = path.join(temporary, 'p-incremental')
    fs.mkdirSync(incDir, { recursive: true })
    const incStore = new MeetingStore(incDir)
    const incAgents = [
      { id: 'alpha', name: 'Alpha', backend: 'fake', role: '工程师' },
      { id: 'beta', name: 'Beta', backend: 'fake', role: '工程师' },
      { id: 'gamma', name: 'Gamma', backend: 'fake', role: '工程师' }
    ]
    const sessionIds = new Map([['alpha', 'sess_alpha_1'], ['beta', 'sess_beta_1'], ['gamma', 'sess_gamma_1']])
    const incDelivered = []
    let interjected = false
    const incController = new MeetingController({
      store: incStore,
      getAgents: () => incAgents,
      issueExists: () => true,
      cancelTask: async () => ({ ok: true }),
      offices: {
        get: (agentId, meetingId) => ({ id: `office_${meetingId}_${agentId}`, sessionId: sessionIds.get(agentId), meetingId, meetingTaskRole: 'member' }),
        followUp: async (agentId, content, opts) => {
          const parsed = classify(content)
          incDelivered.push({ agentId, ...parsed, content })
          opts.onExecution?.({ taskId: `office_${opts.meetingId}_${agentId}`, runId: `run_${incDelivered.length}`, turnId: `turn_${incDelivered.length}` })
          if (parsed.phase === 'opening' && agentId === 'alpha') {
            if (!interjected) {
              interjected = true
              incController.interject(opts.meetingId, 'IN_FLIGHT_CHAIR_NOTE_UNIQUE')
            }
            return { ok: true, finalText: `${'LONG_ALPHA_OPENING_BODY_'.repeat(120)}\n${openingJson('支持方案')}` }
          }
          if (parsed.phase === 'opening') return { ok: true, finalText: `${'LONG_PEER_OPENING_'.repeat(40)}\n${openingJson('支持方案')}` }
          const chairIds = extractChairIds(content)
          return { ok: true, finalText: triageJson({ headline: 'ship P', consensus: [{ text: 'ship P', covers: [] }], chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已采纳' })) }) }
        }
      }
    })
    const incMeeting = incController.create({
      issueId: 'iss_inc', topic: 'incremental delivery',
      participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'beta', role: 'member' }, { agentId: 'gamma', role: 'member' }]
    })
    const incRes = await incController.start(incMeeting.id)
    check(incRes.ok && incRes.meeting?.status === 'concluded', 'incremental delivery converges cleanly to concluded')
    const alphaCalls = incDelivered.filter((c) => c.agentId === 'alpha')
    check(alphaCalls.length === 2 && !alphaCalls[0].content.includes('previouslyDeliveredTurnCount'), 'alpha opening receives standard full snapshot')
    check(
      alphaCalls[1].content.includes('"deliveryMode":"incremental"')
      && !alphaCalls[1].content.includes('LONG_ALPHA_OPENING_BODY_')
      && alphaCalls[1].content.includes('LONG_PEER_OPENING_')
      && alphaCalls[1].content.includes('IN_FLIGHT_CHAIR_NOTE_UNIQUE'),
      'alpha triage on same sessionId omits its own prior body, delivers peer openings delta, and includes in-flight chair note in chair requirements'
    )
    const doneAlphaTurns = incStore.turns(incMeeting.id).filter((t) => t.agentId === 'alpha' && t.status === 'done')
    check(doneAlphaTurns.every((t) => incStore.getTurn(incMeeting.id, t.id)?.delivery?.providerSessionId === 'sess_alpha_1'), 'completed turns record exact providerSessionId')

    // providerSessionId 变化后自动回退全量公开历史
    const rebSessions = new Map([['alpha', 'sess_reb_a1'], ['beta', 'sess_reb_b1'], ['gamma', 'sess_reb_g1']])
    const rebDelivered = []
    let rebAlphaDone = false
    const rebController = new MeetingController({
      store: incStore,
      getAgents: () => incAgents,
      issueExists: () => true,
      cancelTask: async () => ({ ok: true }),
      offices: {
        get: (agentId, meetingId) => {
          // opening 全部落盘后再模拟 alpha 会话重建换新 sessionId（避免并行 opening 期间抢在 alpha 记账前改写）
          if (agentId === 'alpha' && !rebAlphaDone) {
            const doneOpenings = incStore.turns(meetingId).filter((t) => t.phase === 'opening' && t.status === 'done')
            if (doneOpenings.length === 3) {
              rebAlphaDone = true
              rebSessions.set('alpha', 'sess_reb_a2')
            }
          }
          return { id: `office_${meetingId}_${agentId}`, sessionId: rebSessions.get(agentId), meetingId, meetingTaskRole: 'member' }
        },
        followUp: async (agentId, content, opts) => {
          const parsed = classify(content)
          rebDelivered.push({ agentId, ...parsed, content })
          opts.onExecution?.({ taskId: `office_${opts.meetingId}_${agentId}`, runId: `reb_run_${rebDelivered.length}`, turnId: `reb_turn_${rebDelivered.length}` })
          if (parsed.phase === 'opening' && agentId === 'alpha') {
            return { ok: true, finalText: `OPENING_UNIQUE_BODY_TEXT\n${openingJson('需要重建验证')}` }
          }
          if (parsed.phase === 'opening') return { ok: true, finalText: openingJson('同意') }
          return { ok: true, finalText: triageJson({ headline: 'ship rebuild', consensus: [{ text: 'ship rebuild', covers: [] }] }) }
        }
      }
    })
    const rebMeeting = rebController.create({
      issueId: 'iss_reb', topic: 'rebuild fallback',
      participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'beta', role: 'member' }, { agentId: 'gamma', role: 'member' }]
    })
    const rebRes = await rebController.start(rebMeeting.id)
    const alphaTriage = rebDelivered.find((c) => c.agentId === 'alpha' && c.phase === 'triage')
    check(
      rebRes.ok && rebRes.meeting?.status === 'concluded'
      && !!alphaTriage
      && alphaTriage.content.includes('OPENING_UNIQUE_BODY_TEXT')
      && !alphaTriage.content.includes('"deliveryMode":"incremental"'),
      'when providerSessionId changes across turns, MeetingController automatically falls back to full public history'
    )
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

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-bundles-'))
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'] })
  return import(pathToFileURL(outfile).href)
}
const [{ MeetingController, stripMeetingTags }, { MeetingStore }, { AgentSessionRegistry }, { TaskStore }, { TaskService }, { TaskRunner }] = await Promise.all([
  bundle('src/main/meeting-controller.ts', 'meeting-controller.cjs'),
  bundle('src/main/meeting-store.ts', 'meeting-store.cjs'),
  bundle('src/main/agent-sessions.ts', 'agent-sessions.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/task-service.ts', 'task-service.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs')
])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
}

const jsonBlock = (obj) => '```json\n' + JSON.stringify(obj) + '\n```'
const openingReply = (position, blocking = [], suggestions = []) =>
  `观点说明：${position}\n${jsonBlock({ position, blocking, suggestions })}`
const triageReply = (overrides = {}) =>
  `主持归纳：\n${jsonBlock({
    headline: '确认上线方案',
    consensus: [{ text: 'ship', covers: [] }],
    disputes: [],
    suggestions: [],
    actionItems: [{ title: 'run release checks', owner: 'Alpha', acceptance: ['checks pass'] }],
    openQuestions: [],
    chairResponses: [],
    ...overrides
  })}`
const rebuttalReply = (responses) => `回应：\n${jsonBlock({ responses })}`
const verdictReply = (overrides = {}) =>
  `定稿：\n${jsonBlock({
    headline: '最终结论',
    consensus: ['ship'],
    suggestions: [],
    actionItems: [],
    openQuestions: [],
    chairResponses: [],
    ...overrides
  })}`

let phaseCalls = []
let mode = 'converged'
const backend = {
  id: 'fake-meeting',
  label: 'Fake meeting',
  supportsResume: true,
  async probe() { return { ok: true, detail: 'fake' } },
  async start({ prompt, events, turn, resumeSessionId }) {
    let activeTurn = turn
    const agent = resumeSessionId?.startsWith('beta') ? 'beta'
      : resumeSessionId?.startsWith('gamma') ? 'gamma'
        : resumeSessionId?.startsWith('alpha') ? 'alpha'
          : prompt.includes('Beta') ? 'beta' : prompt.includes('Gamma') ? 'gamma' : 'alpha'
    const sessionId = `${agent}-session`
    phaseCalls.push({ agent, prompt })
    const emit = (content) => {
      let response
      if (content.includes('独立发言（opening）')) {
        if (mode === 'hard-error' && agent !== 'alpha') response = null
        else response = openingReply(`${agent} 支持发布`)
      } else if (content.includes('主持人归纳（triage）')) {
        response = triageReply()
      } else if (content.includes('最终定稿（verdict）')) {
        response = verdictReply()
      } else {
        response = rebuttalReply([])
      }
      if (response === null) return events.onTurnEnd({ ok: false, response: '', error: 'provider hard error' }, activeTurn)
      events.onEvent({ ts: Date.now(), kind: 'final', text: response }, activeTurn)
      events.onTurnEnd({ ok: true, response }, activeTurn)
    }
    const isSpeechPrompt = prompt.includes('独立发言（opening）') || prompt.includes('主持人归纳（triage）') || prompt.includes('分歧回应（rebuttal）') || prompt.includes('最终定稿（verdict）')
    setTimeout(() => {
      if (isSpeechPrompt) return emit(prompt)
      events.onEvent({ ts: Date.now(), kind: 'final', text: '已就绪' }, activeTurn)
      events.onTurnEnd({ ok: true, response: '已就绪' }, activeTurn)
    }, 3)
    return {
      sessionId,
      turnScoped: true,
      async send(content, nextTurn) { activeTurn = nextTurn; phaseCalls.push({ agent, prompt: content }); await sleep(3); emit(content) },
      async stop() {},
      async close() {}
    }
  }
}

async function makeFixture() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-data-'))
  const taskStore = new TaskStore(data)
  const taskService = new TaskService({ store: taskStore })
  const runner = new TaskRunner(taskStore, new Map([[backend.id, backend]]), () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
  const agents = [
    { id: 'alpha', name: 'Alpha', backend: backend.id, role: '队长' },
    { id: 'beta', name: 'Beta', backend: backend.id, role: '工程师', subordinates: ['gamma'] },
    { id: 'gamma', name: 'Gamma', backend: backend.id, role: '工程师' }
  ]
  runner.attachTeam(() => agents)
  const offices = new AgentSessionRegistry({ store: taskStore, taskService, runner, getAgents: () => agents, waitPollMs: 5, waitTimeoutMs: 2_000 })
  const meetingStore = new MeetingStore(data)
  const mirrored = []
  const controller = new MeetingController({
    store: meetingStore,
    offices,
    getAgents: () => agents,
    taskService,
    startTask: (taskId) => { const task = taskStore.get(taskId); if (task?.status === 'queued') taskStore.update(taskId, { parked: undefined }) },
    issueExists: () => true,
    cancelTask: (taskId) => runner.terminateTask(taskId),
    addIssueComment: (issueId, content, authorId) => { mirrored.push({ issueId, content, authorId }) },
    now: Date.now
  })
  runner.attachMeetingGuard((task) => controller.canRunTask(task))
  return { data, taskStore, taskService, runner, offices, controller, meetingStore, agents, mirrored }
}

const fixture = await makeFixture()
// 兼容旧角色映射（reporter -> host，其余 -> member）并支持非队长成员参会
const meeting = fixture.controller.create({
  issueId: 'iss_1',
  topic: 'release decision',
  brief: 'release decision\n完整检查项与约束说明',
  participants: [
    { agentId: 'alpha', role: 'reporter' },
    { agentId: 'beta', role: 'critic' },
    { agentId: 'gamma', role: 'designer' }
  ]
})
check(meeting.flow === 2 && meeting.participants[0].role === 'host' && meeting.participants[1].role === 'member' && meeting.participants[2].role === 'member', 'v2 create maps legacy roles and accepts non-captain members')
const result = await fixture.controller.start(meeting.id)
check(result.ok && result.meeting?.status === 'concluded', 'opening + triage without disputes concludes meeting')
check(result.meeting?.stopReason === 'converged', 'concluded meeting records converged stopReason')
check(result.meeting?.speechCount === 4, '3-person consensus takes exactly 4 speeches')
check(result.meeting?.minutes.length === 1 && result.meeting?.minutes[0].outcome === 'consensus', 'concluded meeting persists consensus minutes')
check(fixture.meetingStore.turns(meeting.id).filter((turn) => turn.agentId !== 'meeting').length === 4, 'meeting persists 3 opening + 1 triage turns')

const action = result.meeting?.minutes.at(-1)?.actionItems[0]
check(action && action.taskId === undefined, 'unapproved action items never materialize tasks')
check(!fixture.taskStore.list().some((task) => task.prompt.includes('run release checks')), 'no action task exists before approval')
const approved = fixture.controller.approveAction(meeting.id, 0, 'approved')
const approvedTaskId = fixture.controller.get(meeting.id)?.minutes.at(-1)?.actionItems[0]?.taskId
const approvedTask = approvedTaskId ? fixture.taskStore.get(approvedTaskId) : undefined
check(approved.ok && !!approvedTask && approvedTask.status === 'queued' && approvedTask.parked !== true, 'approval creates and releases the independent action task')
check(!!approvedTask && approvedTask.issueId !== 'iss_1' && approvedTask.trigger === 'meeting', 'approved action task owns an independent issue with meeting provenance')

const memberTasks = fixture.taskStore.list().filter((task) => task.meetingId === meeting.id)
check(memberTasks.length === 3 && memberTasks.every((task) => task.status === 'done' && !!task.result), 'member session results survive the natural-end terminateTask sweep')
check(fixture.runner.sessionCount() === 0, 'natural conclusion closes idle member sessions through terminateTask')

const meetingComments = fixture.mirrored.filter((row) => row.issueId === 'iss_1')
check(meetingComments.length >= 4, 'every speech mirrors to the issue timeline')
check(['alpha', 'beta', 'gamma'].every((id) => meetingComments.some((row) => row.authorId === id)), 'mirrored comments carry speaker author ids')
check(meetingComments.some((row) => row.content.includes('轮/独立发言')) && meetingComments.some((row) => row.content.includes('轮/主持人归纳')), 'mirrored comments label meeting, round and v2 phase')

// 预算上限（发言数上限）→ waiting_user + budget
const budgetMeeting = fixture.controller.create({
  issueId: 'iss_2',
  topic: 'budget cap',
  participants: [
    { agentId: 'alpha', role: 'host' },
    { agentId: 'beta', role: 'member' },
    { agentId: 'gamma', role: 'member' }
  ],
  maxSpeeches: 2
})
const budgetResult = await fixture.controller.start(budgetMeeting.id)
check(budgetResult.ok && budgetResult.meeting?.status === 'waiting_user', 'speech budget exhaustion transitions to waiting_user')
check(budgetResult.meeting?.stopReason === 'budget' && budgetResult.meeting?.speechCount === 2, 'budget stopReason is distinct from converged and respects maxSpeeches')

// 两人失败（有效发言不足 2 份）→ waiting_user + insufficient_speeches（不整场 failed）
mode = 'hard-error'
const insufficientMeeting = fixture.controller.create({
  issueId: 'iss_3',
  topic: 'insufficient speeches',
  participants: [
    { agentId: 'alpha', role: 'host' },
    { agentId: 'beta', role: 'member' },
    { agentId: 'gamma', role: 'member' }
  ]
})
const insufficientResult = await fixture.controller.start(insufficientMeeting.id)
check(insufficientResult.ok && insufficientResult.meeting?.status === 'waiting_user' && insufficientResult.meeting?.stopReason === 'insufficient_speeches', 'two opening failures enter waiting_user (insufficient_speeches) instead of failing the whole meeting')

// 重启恢复：active -> waiting_user 且保留 stage、清空 currentTurns 与 pauseRequested
const recoverStore = new MeetingStore(fixture.data)
const recoverController = new MeetingController({ store: recoverStore, offices: fixture.offices, getAgents: () => fixture.agents })
recoverStore.update(meeting.id, { status: 'active', stage: 'rebuttal', pauseRequested: true, currentTurns: [{ agentId: 'alpha', role: 'host', phase: 'rebuttal', startedAt: Date.now() }] })
const recovered = recoverController.recover()
const rec = recovered.find((item) => item.id === meeting.id)
check(!!rec && rec.status === 'waiting_user' && rec.stage === 'rebuttal' && !rec.currentTurns && !rec.pauseRequested, 'active meeting recovers to waiting_user preserving stage and clearing currentTurns/pauseRequested')

// 提示词通道与隔离检查
check(phaseCalls.some((call) => call.agent === 'alpha' && call.prompt.includes('独立发言（opening）') && !call.prompt.includes('<investigate')), 'opening prompt does not teach <investigate> to a member without subordinates')
check(phaseCalls.some((call) => call.agent === 'beta' && call.prompt.includes('独立发言（opening）') && call.prompt.includes('<investigate') && call.prompt.includes('可调查的队员：Gamma')), 'opening prompt teaches <investigate> with the member\'s own investigators')
check(phaseCalls.some((call) => call.prompt.includes('会议优先')), 'meeting prompts assert protocol precedence over delegation protocol')
check(phaseCalls.some((call) => call.prompt.includes('【主席要求】') && call.prompt.includes('完整检查项与约束说明')), 'chair requirements carry full brief outside meetingData')

// 历史标签剥离仍保留（用于旧发言展示与兼容镜像）
const visibleObjection = stripMeetingTags('<objection ref="proposal:1" priority="high">needs independent evidence</objection>\n<stance verdict="disagree" grounds="still blocked"/>')
check(visibleObjection.includes('needs independent evidence') && visibleObjection.includes('proposal:1') && !visibleObjection.includes('<objection') && !visibleObjection.includes('<stance'), 'tag stripping removes legacy protocol syntax without deleting the criticism')

// 轻量控制器讨论：有分歧 → rebuttal → verdict → 宿主锁状态与主席裁定
const runDiscussion = async (respond, options = {}) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-discussion-data-'))
  const store = new MeetingStore(data)
  const agents = ['alpha', 'beta', 'gamma', 'delta'].map((id) => ({ id, name: id.toUpperCase(), backend: 'fake-dialogue', role: '工程师' }))
  const calls = []
  const comments = []
  const controller = new MeetingController({
    store,
    getAgents: () => agents,
    offices: {
      get: (agentId) => ({ id: `office_${agentId}` }),
      followUp: async (agentId, prompt, opts) => {
        const phase = prompt.includes('独立发言（opening）') ? 'opening'
          : prompt.includes('主持人归纳（triage）') ? 'triage'
            : prompt.includes('分歧回应（rebuttal）') ? 'rebuttal'
              : prompt.includes('最终定稿（verdict）') ? 'verdict'
                : 'retry'
        const call = { agentId, prompt, opts, phase }
        calls.push(call)
        return { ok: true, finalText: await respond(call, calls) }
      }
    },
    addIssueComment: (issueId, content, authorId) => comments.push({ issueId, content, authorId })
  })
  const m = controller.create({
    issueId: 'dialogue',
    topic: 'v2 discussion',
    participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'beta', role: 'member' }, { agentId: 'gamma', role: 'member' }],
    ...options
  })
  const res = await controller.start(m.id)
  return { controller, store, meeting: controller.get(m.id), result: res, calls, comments }
}

const held = await runDiscussion((call) => {
  if (call.phase === 'opening') return openingReply(`${call.agentId} 立场`, call.agentId === 'beta' ? ['并行会限流'] : [])
  if (call.phase === 'triage') {
    return triageReply({
      headline: '并行与串行存在分歧',
      consensus: [],
      disputes: [{
        question: '首轮是否并行',
        covers: ['B1'],
        positions: [{ agentId: 'alpha', stance: '并行' }, { agentId: 'beta', stance: '串行' }],
        recommendation: '并行且失败后串行重试',
        consequence: '不决定则不进入行动项'
      }],
      actionItems: []
    })
  }
  if (call.phase === 'rebuttal') {
    return rebuttalReply([{ id: 'D1', verdict: call.agentId === 'alpha' ? 'accept' : 'hold', reason: call.agentId === 'alpha' ? '同意' : '仍担心限流' }])
  }
  // 故意在 verdict 里塞 disputes: [] 企图关闭分歧，验证宿主绝不放行
  return '```json\n' + JSON.stringify({ headline: '假装已达成一致', consensus: ['并行'], disputes: [], suggestions: [], actionItems: [], openQuestions: [], chairResponses: [] }) + '\n```'
})
check(held.result.meeting?.status === 'waiting_user' && held.result.meeting?.stopReason === 'needs_decision', 'open dispute with one hold keeps meeting in waiting_user regardless of verdict output')
check(held.calls.filter((c) => c.phase === 'rebuttal').length === 2 && !held.calls.some((c) => c.phase === 'rebuttal' && c.agentId === 'gamma'), 'rebuttal only dispatches to dispute-involved members')
check(held.result.meeting?.disputes?.[0]?.status === 'open', 'host keeps dispute open when any party holds')
const ruled = held.controller.rule(held.meeting.id, 'D1', { choice: 'recommendation' })
check(ruled.ok && ruled.meeting?.status === 'concluded' && ruled.meeting?.stopReason === 'user_ruling' && ruled.meeting?.minutes.at(-1)?.outcome === 'user_ruling', 'ruling the last open dispute concludes the meeting as user_ruling')
check(ruled.meeting?.disputes?.[0]?.responses?.some((r) => r.agentId === 'beta' && r.verdict === 'hold'), 'minority hold opinion is preserved verbatim after user ruling')

const twoParticipants = await runDiscussion((call) => {
  if (call.phase === 'opening') return openingReply('同意')
  return triageReply({ actionItems: [] })
}, { participants: [{ agentId: 'alpha', role: 'host' }, { agentId: 'gamma', role: 'member' }] })
check(twoParticipants.result.meeting?.status === 'concluded' && twoParticipants.result.meeting?.speechCount === 3, '2-participant meeting concludes in 3 speeches (2 opening + 1 triage)')

await fixture.runner.shutdown()
if (process.exitCode) process.exit(1)
console.log('\n✅ MEETING SMOKE PASSED')

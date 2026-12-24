// 团队会议基础冒烟：真实 TaskRunner + AgentSessionRegistry + 假后端，覆盖会话与结果保全、Issue 镜像、
// 任务/评论入口适配、停止失败可重试、记录补发与并发点击。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-bundles-'))
const handlers = new Map()
globalThis.meetingSmokeHandlers = handlers
const bundle = async (source, name, fakeElectron = false) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', logLevel: 'silent',
    external: fakeElectron ? [] : ['electron'],
    plugins: fakeElectron ? [{ name: 'fixture-electron', setup(plugin) {
      plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture-electron' }))
      plugin.onLoad({ filter: /.*/, namespace: 'fixture-electron' }, () => ({
        contents: 'export const ipcMain = { handle: (channel, handler) => globalThis.meetingSmokeHandlers.set(channel, handler) }; export const app = {}; export const shell = {}; export const dialog = {}; export const BrowserWindow = {}; export const clipboard = {}; export const nativeImage = {}; export const net = {}; export const safeStorage = {}',
        loader: 'js'
      }))
    } }] : []
  })
  return import(pathToFileURL(outfile).href)
}
const [{ MeetingController, stripMeetingTags }, { MeetingStore }, { AgentSessionRegistry }, { TaskStore }, { TaskService }, { TaskRunner }, { IssueStore }, { registerIssueIpc }, { registerTaskIpc }] = await Promise.all([
  bundle('src/main/meeting-controller.ts', 'meeting-controller.cjs'),
  bundle('src/main/meeting-store.ts', 'meeting-store.cjs'),
  bundle('src/main/agent-sessions.ts', 'agent-sessions.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/task-service.ts', 'task-service.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/issue-store.ts', 'issue-store.cjs'),
  bundle('src/main/ipc/issues.ts', 'ipc-issues.cjs', true),
  bundle('src/main/ipc/tasks.ts', 'ipc-tasks.cjs', true)
])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
}
const waitFor = async (predicate, label, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`)
    await sleep(5)
  }
}
const defer = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

const prompts = []
let gate = null
const backend = {
  id: 'fake-meeting',
  label: 'Fake meeting',
  supportsResume: true,
  async probe() { return { ok: true, detail: 'fake' } },
  async start({ prompt, events, turn }) {
    const emit = async (content, stamp) => {
      const speaking = content.includes('【系统·会议·')
      if (speaking) prompts.push(content)
      if (speaking && gate) await gate.promise
      const text = speaking ? `发言 ${prompts.length}\n<meeting-data>{"question":"问题 ${prompts.length}","ops":[]}</meeting-data>` : '已就绪'
      events.onEvent({ ts: Date.now(), kind: 'final', text }, stamp)
      events.onTurnEnd({ ok: true, response: text }, stamp)
    }
    // 续接会话时提示直接随 start 下发
    setTimeout(() => { void emit(prompt, turn) }, 3)
    return { sessionId: `session-${Math.random()}`, turnScoped: true, async send(content, stamp) { await emit(content, stamp) }, async stop() {}, async close() {} }
  }
}

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-data-'))
const taskStore = new TaskStore(data)
const issueStore = new IssueStore(data)
const taskService = new TaskService({ store: taskStore, issueStore })
const runner = new TaskRunner(taskStore, new Map([[backend.id, backend]]), () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
const agents = [
  { id: 'alpha', name: 'Alpha', backend: backend.id, role: '队长' },
  { id: 'beta', name: 'Beta', backend: backend.id, role: '工程师', subordinates: ['gamma'] },
  { id: 'gamma', name: 'Gamma', backend: backend.id, role: '工程师' }
]
runner.attachTeam(() => agents)
const offices = new AgentSessionRegistry({ store: taskStore, taskService, runner, getAgents: () => agents, waitPollMs: 5, waitTimeoutMs: 2_000 })
const meetingStore = new MeetingStore(data)
let commentsDown = false
let cancelFails = new Set()
const controller = new MeetingController({
  store: meetingStore,
  offices,
  getAgents: () => agents,
  issueExists: (id) => !!issueStore.get(id),
  taskStore,
  getIssueTask: (id) => { const issue = issueStore.get(id); return issue ? taskStore.get(issue.taskId) : undefined },
  cancelTask: (taskId) => cancelFails.has(taskStore.get(taskId)?.officeAgentId) ? Promise.resolve({ ok: false, error: 'exit unconfirmed' }) : runner.terminateTask(taskId),
  releaseSession: (taskId) => runner.detachTaskSession(taskId),
  addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
    if (commentsDown) throw new Error('issue store down')
    if (!issueStore.addComment(issueId, content, { type: authorId === 'user' ? 'user' : 'agent', id: authorId ?? 'meeting' }, { meetingId, sourceTurnId })) throw new Error('comment failed')
  }
})
runner.attachMeetingGuard((task) => controller.canRunTask(task))
registerIssueIpc({
  getWindow: () => null, issueStore, store: taskStore, meetingController: controller, agents, runner, publishIssueUpdate: () => {},
  createTask: () => { throw new Error('a meeting comment must never create a task') }
})
registerTaskIpc({ getWindow: () => null, issueStore, store: taskStore, meetingController: controller, runner, createTask: () => { throw new Error('no task creation') } })

const newIssue = (title, prompt) => {
  const container = taskService.createTask({ title, prompt, workdir: data, startNow: false })
  issueStore.sync(taskStore.list())
  return { container, issue: issueStore.get(container.issueId) }
}
const trio = [{ agentId: 'alpha' }, { agentId: 'beta' }, { agentId: 'gamma' }]
const comments = (issueId) => issueStore.comments(issueId)
const stopped = (id) => controller.get(id).status !== 'active'

console.log('--- full meeting with non-captain members ---')
const one = newIssue('release decision', '完整检查项与约束说明')
const meeting = await controller.createRoom({ issueId: one.issue.id, kind: 'idea', topic: 'release decision', participants: trio })
check(meeting.flow === 3 && meeting.brief === '完整检查项与约束说明' && meeting.workdir === data && !meeting.room.scratchDir, 'brief comes from the container prompt and the workspace is used')
await controller.start(meeting.id)
await controller.act(meeting.id, { type: 'skip_questions' })
await waitFor(() => stopped(meeting.id), 'first round')
check(controller.get(meeting.id).room.waiting === 'talk' && prompts.length === 6, 'questions and first round take exactly one speech per member each')
check(prompts.every((prompt) => prompt.includes('会议优先') && prompt.includes('完整检查项与约束说明')), 'every prompt asserts protocol precedence and carries the full brief')
check(prompts.some((prompt) => prompt.includes('<investigate') && prompt.includes('可调查的队员：Gamma')) && prompts.filter((prompt) => prompt.includes('<investigate')).length === 2, 'only the member with subordinates is taught to investigate')

console.log('--- comments and task entry points ---')
const addComment = handlers.get('issues:add-comment')
const followup = handlers.get('tasks:followup')
let before = comments(one.issue.id).length
addComment(null, one.issue.id, '等待态评论：请补充回滚方案')
check(comments(one.issue.id).length === before + 1 && meetingStore.turns(meeting.id).filter((turn) => turn.purpose === 'chair').length === 1, 'a comment on a stopped meeting is a say and is not mirrored twice')
gate = defer()
await controller.act(meeting.id, { type: 'continue', laps: 1 })
before = comments(one.issue.id).length
addComment(null, one.issue.id, '进行中评论')
controller.retryMirrors(meeting.id)
check(comments(one.issue.id).filter((comment) => comment.content === '进行中评论').length === 1 && meetingStore.turns(meeting.id).filter((turn) => turn.purpose === 'chair').length === 2, 'a comment on an active meeting is a say and stays single after mirror retry')
gate.resolve()
gate = null
await waitFor(() => stopped(meeting.id), 'lap')
const startWaiting = await handlers.get('tasks:start')(null, one.container.id)
check(!startWaiting.ok && /在会议里继续/.test(startWaiting.error), 'starting the container of a meeting that waits for the user explains itself')
meetingStore.update(meeting.id, { room: { ...controller.get(meeting.id).room, waiting: 'paused' } })
check((await handlers.get('tasks:retry')(null, one.container.id)).ok && controller.get(meeting.id).room.waiting === 'talk', 'tasks:retry on a paused meeting resumes it')

console.log('--- concurrent clicks ---')
before = prompts.length
const double = await Promise.all([controller.act(meeting.id, { type: 'continue', laps: 1 }), controller.act(meeting.id, { type: 'continue', laps: 1 })])
await waitFor(() => stopped(meeting.id) && !controller.running.has(meeting.id), 'double click')
check(double.filter((result) => result.ok).length === 1 && prompts.length === before + 3, 'a double click dispatches only one lap')

console.log('--- conclusion keeps results and publishes one record ---')
commentsDown = true
check((await controller.act(meeting.id, { type: 'end' })).ok, 'end accepted')
await waitFor(() => runner.sessionCount() === 0, 'sessions closed')
check(controller.get(meeting.id).status === 'concluded' && controller.get(meeting.id).pendingMinutesPublish, 'a failed record publication never rolls the conclusion back')
commentsDown = false
controller.recover()
controller.recover()
check(!controller.get(meeting.id).pendingMinutesPublish && comments(one.issue.id).filter((comment) => comment.content.startsWith('【会议记录】')).length === 1, 'recovery republishes the record exactly once')
const members = taskStore.list().filter((task) => task.meetingId === meeting.id)
check(members.length === 3 && members.every((task) => task.status === 'done' && !!task.result && task.meetingTaskRole === 'member'), 'member session results survive the end-of-meeting sweep and no other task exists')
check(['alpha', 'beta', 'gamma'].every((id) => comments(one.issue.id).some((comment) => comment.author?.id === id)), 'mirrored comments carry speaker author ids')
check(comments(one.issue.id).some((comment) => comment.content.startsWith('【会议·第一轮】')) && comments(one.issue.id).some((comment) => comment.content.startsWith('【会议·第 2 圈】')), 'mirrored comments label the section')
before = comments(one.issue.id).length
// 「结束后只留评论」是会议自己的 Issue 的行为；挂在普通 Issue 上的会结束后恢复普通任务（smoke-meeting-lifecycle）
meetingStore.update(meeting.id, { ownsIssue: true })
addComment(null, one.issue.id, '结束后的评论')
const late = await followup(null, one.container.id, '结束后的追问')
check(late.ok && /没有派发/.test(late.warning ?? '') && comments(one.issue.id).length === before + 2 && meetingStore.turns(meeting.id).every((turn) => !(turn.summary ?? '').includes('结束后')), 'comments and follow-ups after the end are kept as comments, and the follow-up says nothing was dispatched')
meetingStore.update(meeting.id, { ownsIssue: false })

console.log('--- stop with one unconfirmed member stays visible and retryable ---')
const two = newIssue('stop retry', '停止')
const stopping = await controller.createRoom({ issueId: two.issue.id, kind: 'idea', topic: 'stop retry', participants: trio })
gate = defer()
const running = controller.start(stopping.id)
await waitFor(() => taskStore.list().filter((task) => task.meetingId === stopping.id && task.status === 'running').length === 3, 'members in flight')
cancelFails = new Set(['beta'])
const failed = await controller.cancel(stopping.id)
check(!failed.ok && controller.get(stopping.id).stopState === 'failed' && controller.get(stopping.id).pendingExits?.join() === 'beta', 'the unconfirmed member is named and the stop is not reported as done')
cancelFails = new Set()
check((await controller.cancel(stopping.id)).ok && !controller.get(stopping.id).stopState && !controller.get(stopping.id).pendingExits, 'retrying the stop clears the ledger')
gate.resolve()
gate = null
await running

console.log('--- legacy tag stripping ---')
const visible = stripMeetingTags('<objection ref="proposal:1" priority="high">needs independent evidence</objection>\n<stance verdict="disagree" grounds="still blocked"/>')
check(visible.includes('needs independent evidence') && visible.includes('proposal:1') && !visible.includes('<objection') && !visible.includes('<stance'), 'tag stripping removes legacy protocol syntax without deleting the criticism')

await runner.shutdown()
issueStore.close()
taskStore.flush()
if (process.exitCode) process.exit(1)
console.log('\n✅ MEETING SMOKE PASSED')
process.exit(0)

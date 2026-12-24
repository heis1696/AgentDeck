import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-lifecycle-'))
const bundle = async (source, name) => {
  const outfile = path.join(temporary, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
const handlers = new Map()
globalThis.lifecycleHandlers = handlers
/** 真实 IPC 处理器，只把 electron 换掉 */
const bundleIpc = async (source, name) => {
  const outfile = path.join(temporary, `${name}.cjs`)
  await build({
    entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
    plugins: [{ name: 'fixture-electron', setup(plugin) {
      plugin.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'fixture-electron' }))
      plugin.onLoad({ filter: /.*/, namespace: 'fixture-electron' }, () => ({ contents: 'export const ipcMain = { handle: (channel, handler) => globalThis.lifecycleHandlers.set(channel, handler) }; export const app = {}; export const shell = {}; export const dialog = {}; export const BrowserWindow = { getAllWindows: () => [] }; export const clipboard = {}; export const nativeImage = {}; export const net = {}; export const safeStorage = {}', loader: 'js' }))
    } }]
  })
  return import(pathToFileURL(outfile).href)
}
const [{ MeetingController }, { MeetingStore }, { TaskStore }, { TaskService }, { IssueStore }, { registerTaskIpc }, { registerIssueIpc }, { sweepExpiredIssues }] = await Promise.all([
  bundle('src/main/meeting-controller.ts', 'controller'), bundle('src/main/meeting-store.ts', 'meetings'),
  bundle('src/main/store.ts', 'tasks'), bundle('src/main/task-service.ts', 'service'), bundle('src/main/issue-store.ts', 'issues'),
  bundleIpc('src/main/ipc/tasks.ts', 'ipc-tasks'), bundleIpc('src/main/ipc/issues.ts', 'ipc-issues'), bundle('src/main/retention.ts', 'retention')
])
const deferred = () => {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) process.exitCode = 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('fixture deadline exceeded')
}
const fixtures = []

async function fixture(ownsIssue = true, workdir) {
  const directory = fs.mkdtempSync(path.join(temporary, 'data-'))
  const tasks = new TaskStore(directory)
  const issues = new IssueStore(directory)
  const service = new TaskService({ store: tasks, issueStore: issues })
  const container = service.createTask({ title: 'meeting', prompt: 'discuss', workdir: workdir ?? directory, startNow: false })
  issues.sync(tasks.list())
  const issue = issues.get(container.issueId)
  const state = { directory, tasks, issues, service, container, issue, sends: [], stopped: [], deleted: [], failStop: false, stopGate: null, failAfterTasks: false, pending: new Map() }
  const agents = ['alpha', 'beta', 'gamma'].map((id) => ({ id, name: id, backend: 'fake', role: '队长' }))
  const offices = {
    get(agentId, meetingId) { return tasks.list().find((task) => task.officeAgentId === agentId && task.meetingId === meetingId) ?? null },
    async followUp(agentId, content, options) {
      const member = offices.get(agentId, options.meetingId) ?? service.createTask({
        title: `${agentId} member`, prompt: 'office', workdir: options.workdir,
        agentId, officeAgentId: agentId, suppressIssue: true, meetingId: options.meetingId, meetingTaskRole: 'member'
      })
      tasks.update(member.id, { status: 'running' })
      const pending = deferred()
      state.pending.set(member.id, pending)
      state.sends.push({ agentId, content, options, taskId: member.id })
      return pending.promise
    }
  }
  const options = {
    offices, getAgents: () => agents, taskStore: tasks, stopTimeoutMs: 100,
    issueExists: (id) => !!issues.get(id), getIssueTask: () => tasks.get(container.id), isFreshIssue: () => ownsIssue,
    addIssueComment: (id, content, authorId, meetingId) => issues.addComment(id, content, { type: 'agent', id: authorId }, { meetingId }),
    async cancelTask(taskId) {
      state.stopped.push(taskId)
      if (state.failStop) return { ok: false, error: 'provider exit unconfirmed' }
      if (state.stopGate) await state.stopGate.promise
      const task = tasks.get(taskId)
      if (task && ['queued', 'running'].includes(task.status)) tasks.update(taskId, { status: 'cancelled' })
      state.pending.get(taskId)?.resolve({ ok: true, finalText: 'late public response\n<meeting-data>{"question":"old"}</meeting-data>', taskId })
      return { ok: true }
    },
    async deleteTaskData(meeting, owned) {
      const deleted = await service.deleteTerminalCascade(owned.map((task) => task.id), () => {}, (current) => current.every((task) => task.meetingId === meeting.id))
      if (!deleted) return { ok: false, error: 'ownership changed' }
      state.deleted.push(...deleted)
      if (state.failAfterTasks) { state.failAfterTasks = false; throw new Error('crash after task deletion') }
      return { ok: true }
    },
    deleteMeetingComments: (meetingId) => issues.deleteMeetingComments(meetingId),
    deleteIssue: (id) => issues.deleteIssue(id)
  }
  state.store = new MeetingStore(directory)
  state.controller = new MeetingController({ ...options, store: state.store })
  state.recover = () => {
    state.store = new MeetingStore(directory)
    state.controller = new MeetingController({ ...options, store: state.store })
    state.controller.recover()
  }
  state.meeting = await state.controller.createRoom({ issueId: issue.id, kind: 'idea', topic: 'lifecycle', participants: [
    { agentId: 'alpha' }, { agentId: 'beta' }, { agentId: 'gamma' }
  ] })
  fixtures.push(state)
  return state
}

try {
  const stopped = await fixture()
  const ordinary = stopped.service.createTask({ title: 'ordinary assignment', prompt: 'work', issueId: stopped.issue.id })
  check(stopped.tasks.get(stopped.container.id).meetingTaskRole === 'container', 'fresh issue is a meeting-owned container')
  check(!stopped.controller.canRunTask(ordinary) && !stopped.controller.canRunTask(stopped.tasks.get(stopped.container.id)), 'ordinary assignment and container cannot execute on the meeting issue')
  const running = stopped.controller.start(stopped.meeting.id)
  await waitFor(() => stopped.sends.length === 3)
  const duplicate = await stopped.controller.start(stopped.meeting.id)
  check(duplicate.ok && stopped.sends.length === 3, 'duplicate start does not send twice')
  const member = stopped.tasks.get(stopped.sends[0].taskId)
  const child = stopped.service.createChildTask({ parentTaskId: member.id, title: 'investigation', prompt: 'read', backend: 'fake' })
  check(child.meetingId === stopped.meeting.id && child.meetingTaskRole === 'investigation' && child.suppressIssue, 'investigation inherits trusted meeting ownership and remains internal')
  check(!member.parentTaskId && stopped.sends[0].options.workdir === stopped.directory, 'member parentage stays independent and workdir comes from the meeting')
  stopped.stopGate = deferred()
  const stopping = stopped.controller.cancel(stopped.meeting.id)
  check(stopped.controller.get(stopped.meeting.id).stopState === 'stopping', 'stop intent is persisted synchronously before provider awaits')
  check(!stopped.controller.canRunTask(member) && !stopped.controller.canRunTask(child), 'stop intent immediately fences new member and investigation execution')
  stopped.stopGate.resolve()
  const outcome = await stopping
  await running
  check(outcome.ok && stopped.sends.length === 3, 'stop drains the run without scheduling the next stage')
  check(stopped.issues.comments(stopped.issue.id).length === 0, 'late public response cannot publish a comment')
  check(stopped.controller.get(stopped.meeting.id).room.seats.every((seat) => seat.state === 'waiting'), 'stopped meeting clears its active speakers')
  check((await stopped.controller.cancel(stopped.meeting.id)).ok, 'repeated stop is idempotent')

  const failed = await fixture()
  const pendingRun = failed.controller.start(failed.meeting.id)
  await waitFor(() => failed.sends.length === 3)
  failed.failStop = true
  const failedDeletion = await failed.controller.delete(failed.meeting.id)
  check(!failedDeletion.ok && failed.controller.get(failed.meeting.id).stopState === 'failed', 'unconfirmed provider exit is a visible stop failure')
  check(failed.tasks.get(failed.container.id) && failed.tasks.get(failed.sends[0].taskId) && failed.issues.get(failed.issue.id), 'failed termination retains task and issue evidence')
  check(failed.deleted.length === 0, 'deletion never runs before confirmed termination')
  failed.failStop = false
  check((await failed.controller.delete(failed.meeting.id)).ok, 'failed deletion can retry after provider exit is confirmed')
  await pendingRun
  check(!failed.issues.get(failed.issue.id) && !failed.tasks.get(failed.container.id) && !failed.controller.get(failed.meeting.id), 'successful delete removes owned issue, container and meeting')
  check((await failed.controller.delete(failed.meeting.id)).ok, 'repeated deletion is idempotent')
  failed.issues.sync(failed.tasks.list())
  check(!failed.issues.get(failed.issue.id), 'issue tombstone prevents projection resurrection')

  const isolated = await fixture(false)
  const consultation = isolated.service.createTask({ title: 'consult', prompt: 'office', officeAgentId: 'alpha', suppressIssue: true })
  isolated.tasks.update(consultation.id, { status: 'done', result: 'consultation history' })
  const foreign = isolated.service.createTask({ title: 'another meeting', prompt: 'office', meetingId: 'other', meetingTaskRole: 'member', suppressIssue: true })
  isolated.tasks.update(foreign.id, { status: 'done', result: 'other history' })
  isolated.issues.addComment(isolated.issue.id, 'unrelated existing history')
  isolated.issues.addComment(isolated.issue.id, 'meeting mirror', { type: 'agent', id: 'alpha' }, { meetingId: isolated.meeting.id })
  const isolatedRun = isolated.controller.start(isolated.meeting.id)
  await waitFor(() => isolated.sends.length === 3)
  check((await isolated.controller.delete(isolated.meeting.id)).ok, 'attached meeting deletes its own internal records')
  await isolatedRun
  check(isolated.issues.get(isolated.issue.id) && isolated.tasks.get(isolated.container.id), 'attached issue and ordinary task history are retained')
  check(isolated.issues.comments(isolated.issue.id).map((comment) => comment.content).join() === 'unrelated existing history', 'only comments with trusted meeting provenance are removed')
  check(isolated.tasks.get(consultation.id).result === 'consultation history' && !isolated.stopped.includes(consultation.id), 'consultation office is neither stopped nor deleted')
  check(isolated.tasks.get(foreign.id).result === 'other history' && !isolated.stopped.includes(foreign.id), 'another meeting remains untouched')

  const interrupted = await fixture()
  const interruptedRun = interrupted.controller.start(interrupted.meeting.id)
  await waitFor(() => interrupted.sends.length === 3)
  interrupted.failAfterTasks = true
  const interruptedDelete = await interrupted.controller.delete(interrupted.meeting.id)
  await interruptedRun
  check(!interruptedDelete.ok && interrupted.controller.get(interrupted.meeting.id).deleting, 'partial deletion retains a durable recovery marker')
  check(!interrupted.tasks.get(interrupted.container.id) && interrupted.issues.get(interrupted.issue.id), 'partial deletion fixture reproduces the missing-container issue')
  interrupted.recover()
  await waitFor(() => !interrupted.controller.get(interrupted.meeting.id))
  check(!interrupted.issues.get(interrupted.issue.id), 'restart continues deletion without restoring a container task')
  check(interrupted.sends.length === 3, 'deletion recovery never starts a replacement execution')

  /* ---- 普通 Issue 上开过会之后，它自己的任务恢复普通行为 ---- */
  const ipc = (state) => {
    const ran = { followUp: [], enqueue: [], created: [], sent: [] }
    const runner = {
      followUp: async (taskId, text) => { ran.followUp.push([taskId, text]); return { ok: true } },
      enqueue: (task) => ran.enqueue.push(task.id),
      cancel: async () => ({ ok: true }), closeSession: async () => {}, forget: () => {}, releaseWorktreeSessions: async () => true,
      pushTask: () => {}, sealInvestigationTask: () => {}
    }
    const getWindow = () => ({ webContents: { send: (channel, payload) => ran.sent.push([channel, payload]) } })
    handlers.clear()
    registerTaskIpc({ getWindow, issueStore: state.issues, store: state.tasks, meetingController: state.controller, runner, publishIssueUpdate: () => {}, createTask: () => { throw new Error('no task creation') } })
    registerIssueIpc({
      getWindow, issueStore: state.issues, store: state.tasks, meetingController: state.controller, runner, publishIssueUpdate: () => {},
      agents: [{ id: 'alpha', name: 'alpha', backend: 'fake' }],
      createTask: (input) => { ran.created.push(input.issueId); return state.service.createTask({ ...input, startNow: false }) }
    })
    return { ran, call: (channel, ...args) => handlers.get(channel)(null, ...args) }
  }
  const patchMeeting = (state, patch) => state.store.update(state.meeting.id, patch)
  const conclude = (state) => patchMeeting(state, { status: 'concluded', concludedAt: Date.now(), room: { ...state.controller.get(state.meeting.id).room, step: 'done' } })
  const original = async (ownsIssue, workdir) => {
    const state = await fixture(ownsIssue, workdir)
    state.tasks.update(state.container.id, { status: 'done', result: 'done before the meeting' })
    state.issues.sync(state.tasks.list())
    return state
  }

  const plain = await original(false)
  const container = () => plain.tasks.get(plain.container.id)
  let api = ipc(plain)
  check(plain.controller.forTask(plain.container.id)?.id === plain.meeting.id && !plain.controller.canRunTask(container()), '[乙 P1-1] 会没完时原任务仍由会议管着')
  conclude(plain)
  check(plain.controller.forTask(plain.container.id) === null && plain.controller.canRunTask(container()), '[乙 P1-1] 会结束后原任务放行')
  const followed = await api.call('tasks:followup', plain.container.id, '接着做', {})
  check(followed.ok && !followed.warning && api.ran.followUp.length === 1, '[乙 P1-1] 追问真的派给原任务')
  check((await api.call('tasks:retry', plain.container.id)).ok && api.ran.enqueue.join() === plain.container.id, '[乙 P1-1] 重跑走普通任务路径')
  plain.tasks.update(plain.container.id, { status: 'done' })
  const meetingComments = () => plain.issues.comments(plain.issue.id).filter((comment) => comment.meetingId === plain.meeting.id).length
  api.call('issues:add-comment', plain.issue.id, '@alpha 看一下')
  check(api.ran.created.join() === plain.issue.id && meetingComments() === 0, '[乙 P1-1] 评论里点名照常派单，评论不挂在会议名下')
  const mentioned = plain.tasks.list().find((task) => task.id !== plain.container.id && task.issueId === plain.issue.id && !task.meetingId)
  plain.tasks.update(mentioned.id, { status: 'running' })
  const refused = await plain.controller.act(plain.meeting.id, { type: 'reopen' })
  check(!refused.ok && /原任务正在运行/.test(refused.error) && plain.controller.get(plain.meeting.id).status === 'concluded', '[乙 P1-1] 原任务在跑时不能重新打开，并说明')
  plain.tasks.update(mentioned.id, { status: 'done' })
  check((await plain.controller.act(plain.meeting.id, { type: 'reopen' })).ok && !plain.controller.canRunTask(container()), '[乙 P1-1] 停下后能重新打开，重新由会议管着')
  patchMeeting(plain, { status: 'cancelled' })
  check(plain.controller.forTask(plain.container.id) === null && plain.controller.canRunTask(container()), '[乙 P1-1] 取消的会同样放行')

  const owned = await original(true)
  api = ipc(owned)
  conclude(owned)
  const kept = await api.call('tasks:followup', owned.container.id, '结束后的话', {})
  check(kept.ok && /没有派发/.test(kept.warning ?? '') && /重新打开/.test(kept.warning ?? '') && api.ran.followUp.length === 0 && owned.issues.comments(owned.issue.id).some((comment) => comment.content === '结束后的话'), '[乙 P1-1] 会议自己的 Issue 只留评论，并说明没有派发')
  check(!owned.controller.canRunTask(owned.tasks.get(owned.container.id)), '[乙 P1-1] 会议自己的 Issue 不放行')

  const removed = await original(false, '')
  api = ipc(removed)
  const run = removed.controller.start(removed.meeting.id)
  await waitFor(() => removed.sends.length === 3)
  await removed.controller.cancel(removed.meeting.id)
  await run
  const second = removed.service.createTask({ title: 'stage two', prompt: 'work', issueId: removed.issue.id, startNow: false })
  const other = removed.service.createTask({ title: 'unrelated', prompt: 'work', startNow: false })
  const scratch = removed.controller.get(removed.meeting.id).room.scratchDir
  const docFile = path.join(removed.directory, 'meetings/docs', `${removed.meeting.id}.json`)
  check(!!scratch && fs.existsSync(scratch) && fs.existsSync(docFile), 'fixture: 没有工作区的会有临时目录和文档')
  check((await api.call('tasks:delete', second.id)).ok && !!removed.controller.get(removed.meeting.id), '[乙 P1-1] Issue 还有原任务时，删其中一个不动会议')
  const members = removed.tasks.list().filter((task) => task.meetingId === removed.meeting.id).map((task) => task.id)
  const deleted = await api.call('tasks:delete', removed.container.id)
  check(deleted.ok && !removed.tasks.get(removed.container.id), '[乙 P1-1] 原任务删掉')
  check(!removed.controller.get(removed.meeting.id) && !fs.existsSync(docFile) && !fs.existsSync(scratch) && members.length === 3 && members.every((id) => !removed.tasks.get(id)), '[乙 P1-1] 会议、文档、临时目录、成员会话一起删，没有孤儿')
  check(api.ran.sent.some(([channel, id]) => channel === 'meetings:deleted' && id === removed.meeting.id), '[乙 P1-1] 界面收到会议删除通知')
  check(!!removed.tasks.get(other.id) && !!removed.issues.get(removed.issue.id) && fs.existsSync(removed.directory), '[乙 P1-1] 别的任务、Issue 记录与工作目录不受影响')

  /* ---- 保留期：有共用文档的会不清 ---- */
  const age = 40 * 86_400_000
  const sweep = (state) => sweepExpiredIssues({
    store: state.tasks, issueStore: state.issues, taskService: state.service, forget: () => {}, eventLog: { append: () => {} },
    activeGoalIssueIds: () => new Set(), activeMeetingIssueIds: () => state.controller.retainedIssueIds(), now: () => Date.now() + age
  })
  for (const status of ['concluded', 'cancelled']) {
    const state = await original(false)
    patchMeeting(state, { status })
    const doc = state.store.getDoc(state.meeting.id)
    state.store.saveDoc({ ...doc, revision: doc.revision + 1, entries: [{ id: 'E1', area: 'doc', title: '结论', text: '只存在会议里', version: 1, stances: {}, history: [] }] })
    await sweep(state)
    check(!!state.issues.get(state.issue.id) && !!state.tasks.get(state.container.id), `[B8] ${status} 且有共用文档：30 天后仍保留`)
  }
  const blank = await original(false)
  patchMeeting(blank, { status: 'cancelled' })
  await sweep(blank)
  check(!blank.issues.get(blank.issue.id), '[B8] 一条文档都没有的会不挡清理')
  check(fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8').includes('activeMeetingIssueIds: () => meetingController.retainedIssueIds()'), '[B8] 主进程的保留期清理接的是这一份名单')

  if (process.exitCode) throw new Error('meeting lifecycle regression failed')
  console.log('PASS meeting lifecycle: ownership, early fencing, late results, isolation, failure retry and deletion recovery')
} finally {
  for (const state of fixtures) { state.issues.close(); state.tasks.flush() }
  const cleanupPath = path.resolve(temporary)
  if (path.dirname(cleanupPath) !== path.resolve(os.tmpdir()) || !path.basename(cleanupPath).startsWith('agentdeck-meeting-lifecycle-')) throw new Error('unsafe temporary cleanup path')
  fs.rmSync(cleanupPath, { recursive: true, force: true })
}

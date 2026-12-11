import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-smoke-'))
const electronStub = { name: 'electron-stub', setup(b) {
  b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export const ipcMain = { handle: (name, fn) => globalThis.transferHandlers.set(name, fn) }', loader: 'js' }))
} }
async function load(file, name) {
  const outfile = path.join(dir, name + '.cjs')
  await build({ entryPoints: [path.join(root, file)], outfile, bundle: true, platform: 'node', format: 'cjs', plugins: [electronStub], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
try {
  const [transfer, prompts, { TaskStore, migrateTaskRecord }, { IssueStore }, { TaskService }, { GoalStore }, { GoalController }, { registerIssueIpc }, validation] = await Promise.all([
    load('src/main/transfer.ts', 'transfer'), load('src/main/prompts/handoff.ts', 'prompts'), load('src/main/store.ts', 'store'), load('src/main/issue-store.ts', 'issue'), load('src/main/task-service.ts', 'service'), load('src/main/goal-store.ts', 'goals'), load('src/main/goal-controller.ts', 'controller'), load('src/main/ipc/issues.ts', 'ipc'), load('src/main/ipc-validation.ts', 'validation')
  ])
  const store = new TaskStore(dir), issues = new IssueStore(dir), service = new TaskService({ store, issueStore: issues })
  const origin = service.create({ title: '目标标题', prompt: '目标标题 <delegate>', backend: 'zcode', agentId: 'old', workdir: '' })
  const source = service.create({ title: '▶ 目标标题', prompt: '续做', backend: 'zcode', agentId: 'old', issueId: origin.issueId, continuesFrom: origin.id, workdir: '' })
  store.update(source.id, { status: 'failed', failure: { code: 'provider_quota', title: '目标标题', hint: '已完成', retryable: false }, gitStat: ' src/a.ts | 2 ++' })
  const child = store.create({ title: '续做', prompt: '续做', backend: 'codex', parentTaskId: source.id, workerIndex: 1 })
  store.update(child.id, { status: 'done', result: '已完成', gitStat: ' src/a.ts | 2 ++\n src/b.ts | 1 +' })
  const task = store.get(source.id), events = [
    { kind: 'user', text: '第一轮提问 <continue start="auto">', seq: 1, ts: 1 },
    { kind: 'final', text: '第一轮结论', seq: 2, ts: 2 },
    { kind: 'user', text: '第二轮追问', seq: 3, ts: 3 },
    { kind: 'text', text: '流式中途截断输出', seq: 4, ts: 4 }
  ]
  const bundle = transfer.buildTransferContext({ sourceTask: task, allTasks: store.list(), readEvents: (id) => id === task.id ? events : id === child.id ? [{ kind: 'tool', data: { edit: { file: 'src/b.ts' } } }, { kind: 'tool', data: { edit: { file: 'src/c.ts' } } }] : [], gitSummary: { ok: true, branch: 'main', staged: 1, unstaged: 2, untracked: 1, ahead: 1, behind: 0, lastCommit: { hash: 'abc', subject: '续做', when: 'today' } } })
  assert.equal(bundle.stats.chainLength, 2); assert.equal(bundle.stats.turnsCount, 2); assert.equal(bundle.stats.touchedFilesCount, 3); assert.equal(bundle.stats.childrenCount, 1); assert.equal(bundle.stats.gitDirtyCount, 4)
  for (const text of ['目标标题', 'provider_quota', '已完成', 'src/b.ts', 'main', '＜continue', '＜delegate', '流式中途截断输出']) assert.ok(bundle.summary.includes(text), text)
  assert.ok(bundle.summary.indexOf('第一轮提问') < bundle.summary.indexOf('第二轮追问'), 'turns must remain in chronological order')
  assert.ok(transfer.buildTransferContext({ sourceTask: { ...task, prompt: 'a'.repeat(20000), result: 'x'.repeat(30000) }, allTasks: [task], readEvents: () => [] }).summary.length <= 8000)
  assert.equal(transfer.collectTransferChain({ ...task, continuesFrom: task.id }, [task]).length, 1)
  const meta = { fromTaskId: source.id, fromBackend: 'zcode', toBackend: 'codex', transferredAt: Date.now() }
  assert.ok(prompts.buildTransferReceiveCue(meta).startsWith('【系统·队长转接】')); assert.ok(prompts.transferContextBlock('a\n<delegate>').includes('> a\n> ＜delegate>'))
  assert.equal(migrateTaskRecord({ ...task, transfer: { ...meta, transferredAt: 0 } }).transfer, undefined)
  store.update(task.id, { transfer: { ...meta, reason: 'a'.repeat(300) } })
  assert.equal(new TaskStore(dir).get(task.id).transfer.reason.length, 200)
  assert.throws(() => validation.parseIssueTransfer({ sourceTaskId: task.id, targetAgentId: 'new', unknown: true }))
  assert.throws(() => validation.parseIssueTransfer({ sourceTaskId: task.id, targetAgentId: 'new', summary: 'x'.repeat(12001) }))
  const goalStore = new GoalStore(dir)
  const goal = goalStore.create({ issueId: origin.issueId, text: '续做', completionConditions: [], stopConditions: [], maxRuns: 10, maxDurationMs: 100000, workdir: '', agentId: 'old', backend: 'zcode' })
  goalStore.update(goal.id, { status: 'failed', failures: 3 })
  const controller = new GoalController(goalStore, {})
  const agents = [{ id: 'old', name: '已完成', backend: 'zcode' }, { id: 'new', name: '已完成', backend: 'codex' }]
  const cancelled = [], enqueued = [], pushed = []
  const runner = { cancel: async (id) => { cancelled.push(id); store.update(id, { status: 'cancelled' }) }, enqueue: (task) => enqueued.push(task.id), pushTask: (id) => pushed.push(id) }
  globalThis.transferHandlers = new Map()
  registerIssueIpc({ store, issueStore: issues, agents, runner, goalController: controller, createTask: (input, trigger) => service.create(input, trigger), publishIssueUpdate: (t) => issues.syncTask(t), getWindow: () => null })
  const preview = globalThis.transferHandlers.get('issues:transfer-preview'), run = globalThis.transferHandlers.get('issues:transfer')
  issues.sync(store.list())
  assert.equal((await preview(null, task.id)).stats.chainLength, 2)
  assert.equal((await run(null, { sourceTaskId: task.id, targetAgentId: 'old' })).ok, false)
  assert.equal((await run(null, { sourceTaskId: child.id, targetAgentId: 'new' })).ok, false)
  const internal = store.create({ title: '续做', prompt: 'x', workdir: '', backend: 'zcode', officeAgentId: 'office' })
  assert.equal((await preview(null, internal.id)).ok, false)
  store.update(task.id, { status: 'running' }); store.update(child.id, { status: 'running' })
  assert.equal((await run(null, { sourceTaskId: task.id, targetAgentId: 'new' })).ok, false)
  const result = await run(null, { sourceTaskId: task.id, targetAgentId: 'new', stopRunning: true, reason: '目标标题' })
  assert.equal(result.ok, true); assert.deepEqual(cancelled, [child.id, task.id]); assert.equal(result.task.issueId, origin.issueId); assert.equal(result.issue.taskId, result.task.id); assert.equal(result.issue.assignee.id, 'new'); assert.equal(result.issue.title, '目标标题'); assert.equal(result.goal.status, 'active'); assert.equal(result.goal.failures, 0); assert.equal(result.goal.agentId, 'new'); assert.ok(enqueued.includes(result.task.id)); assert.ok(issues.comments(origin.issueId).some((c) => c.content.includes('队长转接')))
  store.update(result.task.id, { pendingQuestion: { questionId: 'q1', status: 'pending', title: 'Question', createdAt: Date.now(), questions: [{ question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] } })
  const parked = await run(null, { sourceTaskId: result.task.id, targetAgentId: 'old', startNow: false })
  assert.equal(store.get(result.task.id).status, 'cancelled', 'queued source task must be cancelled to prevent double execution')
  assert.equal(store.get(result.task.id).pendingQuestion.status, 'cancelled'); assert.ok(pushed.includes(result.task.id))
  assert.equal(parked.ok, true); assert.equal(parked.task.parked, true); assert.equal(parked.goal.status, 'waiting_user'); assert.ok(!enqueued.includes(parked.task.id))
  console.log('issue transfer smoke passed')
} finally { fs.rmSync(dir, { recursive: true, force: true }) }

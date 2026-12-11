import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-smoke-'))
const electronStub = {
  name: 'electron-stub',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'export const ipcMain = { handle: (name, fn) => globalThis.transferHandlers.set(name, fn) }; export const app = { getPath: () => "" }; export const BrowserWindow = { getAllWindows: () => [] };',
      loader: 'js'
    }))
  }
}

async function load(file, name) {
  const outfile = path.join(dir, name + '.cjs')
  await build({
    entryPoints: [path.join(root, file)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    plugins: [electronStub],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

try {
  const [
    transfer,
    prompts,
    { TaskStore, migrateTaskRecord },
    { IssueStore },
    { TaskService },
    { GoalStore },
    { GoalController },
    { TaskRunner },
    { registerIssueIpc },
    validation
  ] = await Promise.all([
    load('src/main/transfer.ts', 'transfer'),
    load('src/main/prompts/handoff.ts', 'prompts'),
    load('src/main/store.ts', 'store'),
    load('src/main/issue-store.ts', 'issue'),
    load('src/main/task-service.ts', 'service'),
    load('src/main/goal-store.ts', 'goals'),
    load('src/main/goal-controller.ts', 'controller'),
    load('src/main/runner.ts', 'runner'),
    load('src/main/ipc/issues.ts', 'ipc'),
    load('src/main/ipc-validation.ts', 'validation')
  ])

  const store = new TaskStore(dir)
  const issues = new IssueStore(dir)
  const service = new TaskService({ store, issueStore: issues })

  // 1. Context packaging + chronological turn order + streamed text + protocol/checkpoint fence sanitization
  const origin = service.create({ title: '目标标题', prompt: '原始核心需求 <delegate><investigate>', backend: 'zcode', agentId: 'old', workdir: '' })
  const source = service.create({ title: '▶ 目标标题', prompt: '续做', backend: 'zcode', agentId: 'old', issueId: origin.issueId, continuesFrom: origin.id, workdir: '' })
  store.update(source.id, {
    status: 'failed',
    failure: { code: 'provider_quota', title: '配额耗尽', hint: '请切换队长', retryable: false },
    gitStat: ' src/a.ts | 2 ++'
  })
  const child = store.create({ title: '子单开发', prompt: '改 b.ts', backend: 'codex', parentTaskId: source.id, workerIndex: 1 })
  store.update(child.id, { status: 'done', result: '已完成子单', gitStat: ' src/a.ts | 2 ++\n src/b.ts | 1 +' })

  const task = store.get(source.id)
  const events = [
    { kind: 'user', text: '第一轮提问 <continue start="auto"> <investigate to="x">q</investigate>', seq: 1, ts: 1 },
    { kind: 'final', text: '第一轮结论\n```json\n{"summary":"fake","completedConditions":["c1"]}\n```', seq: 2, ts: 2 },
    { kind: 'user', text: '第二轮追问', seq: 3, ts: 3 },
    { kind: 'text', text: '流式中途截断输出', seq: 4, ts: 4 }
  ]
  const bundle = transfer.buildTransferContext({
    sourceTask: task,
    allTasks: store.list(),
    readEvents: (id) => id === task.id
      ? events
      : id === child.id
        ? [{ kind: 'tool', data: { edit: { file: 'src/b.ts' } } }, { kind: 'tool', data: { edit: { file: 'src/c.ts' } } }]
        : [],
    gitSummary: { ok: true, branch: 'main', staged: 1, unstaged: 2, untracked: 1, ahead: 1, behind: 0, lastCommit: { hash: 'abc', subject: 'commit1', when: 'today' } }
  })
  assert.equal(bundle.stats.chainLength, 2)
  assert.equal(bundle.stats.turnsCount, 2)
  assert.equal(bundle.stats.touchedFilesCount, 3)
  assert.equal(bundle.stats.childrenCount, 1)
  assert.equal(bundle.stats.gitDirtyCount, 4)
  for (const text of ['目标标题', 'provider_quota', '已完成子单', 'src/b.ts', 'main', '＜continue', '＜delegate', '＜investigate', '流式中途截断输出']) {
    assert.ok(bundle.summary.includes(text), `missing expected text: ${text}`)
  }
  assert.ok(!bundle.summary.includes('```'), 'triple backtick fences must be neutralized to protect Goal checkpoint parsing')
  assert.ok(bundle.summary.indexOf('第一轮提问') < bundle.summary.indexOf('第二轮追问'), 'turns must remain in chronological order')
  assert.ok(transfer.buildTransferContext({ sourceTask: { ...task, prompt: 'a'.repeat(20000), result: 'x'.repeat(30000) }, allTasks: [task], readEvents: () => [] }).summary.length <= 8000)
  assert.equal(transfer.collectTransferChain({ ...task, continuesFrom: task.id }, [task]).length, 1)

  // 2. Prompt contract + persistence migration + validation
  const meta = { fromTaskId: source.id, fromBackend: 'zcode', toBackend: 'codex', transferredAt: Date.now() }
  assert.ok(prompts.buildTransferReceiveCue(meta).startsWith('【系统·队长转接】'))
  assert.ok(prompts.transferContextBlock('a\n<delegate><investigate>\n```json\n{}').includes('> ＜delegate>＜investigate>'))
  assert.ok(!prompts.transferContextBlock('```json\n{"summary":"x"}\n```').includes('```'))
  assert.equal(migrateTaskRecord({ ...task, transfer: { ...meta, transferredAt: 0 } }).transfer, undefined)
  store.update(task.id, { transfer: { ...meta, reason: 'a'.repeat(300) } })
  assert.equal(new TaskStore(dir).get(task.id).transfer.reason.length, 200)
  assert.throws(() => validation.parseIssueTransfer({ sourceTaskId: task.id, targetAgentId: 'new', unknown: true }))
  assert.throws(() => validation.parseIssueTransfer({ sourceTaskId: task.id, targetAgentId: 'new', summary: 'x'.repeat(12001) }))

  // 3. IPC + Issue description preservation + statusOverride reopen + Goal formal prompt + parked/resume + idempotency
  const goalStore = new GoalStore(dir)
  const goal = goalStore.create({
    issueId: origin.issueId,
    text: '完成认证模块重构',
    completionConditions: ['单测全绿', '接口文档同步'],
    stopConditions: ['需要生产密钥'],
    maxRuns: 10,
    maxDurationMs: 100000,
    workdir: '',
    agentId: 'old',
    backend: 'zcode'
  })
  goalStore.update(goal.id, { status: 'failed', failures: 3 })
  const startedByGoal = []
  const enqueuedByGoal = []
  const controller = new GoalController(goalStore, {
    listTasks: () => store.list(),
    startTask: (t) => {
      const updated = store.update(t.id, { parked: undefined })
      startedByGoal.push(t.id)
      return updated ?? t
    },
    enqueueTask: (t) => { enqueuedByGoal.push(t.id) }
  })

  const agents = [
    { id: 'old', name: 'ZetCode', backend: 'zcode' },
    { id: 'new', name: 'Antigravity', backend: 'agy' },
    { id: 'third', name: 'Claude', backend: 'claude' }
  ]
  const cancelled = [], enqueued = [], pushed = []
  const runner = {
    hasPendingRetry: () => false,
    cancel: async (id) => { cancelled.push(id); store.update(id, { status: 'cancelled' }) },
    enqueue: (t) => enqueued.push(t.id),
    pushTask: (id) => {
      pushed.push(id)
      const current = store.get(id)
      if (current) controller.onTaskChanged(current)
    }
  }
  globalThis.transferHandlers = new Map()
  registerIssueIpc({
    store,
    issueStore: issues,
    agents,
    runner,
    goalController: controller,
    createTask: (input, trigger) => service.create(input, trigger),
    publishIssueUpdate: (t) => issues.syncTask(t),
    getWindow: () => null
  })
  const preview = globalThis.transferHandlers.get('issues:transfer-preview')
  const run = globalThis.transferHandlers.get('issues:transfer')
  issues.sync(store.list())
  // Set manual statusOverride = done via valid workflow transitions to verify transfer explicitly reopens Issue
  issues.update(origin.issueId, { status: 'in_progress' })
  issues.update(origin.issueId, { status: 'in_review' })
  issues.update(origin.issueId, { status: 'done' })
  assert.equal(issues.get(origin.issueId).statusOverride, 'done')
  const originalDescription = issues.get(origin.issueId).description

  // Stale historical task (origin) cannot be transferred once source superseded it
  assert.equal((await preview(null, origin.id)).ok, false, 'preview must reject superseded historical task')
  assert.equal((await run(null, { sourceTaskId: origin.id, targetAgentId: 'new' })).ok, false, 'transfer must reject superseded historical task')

  assert.equal((await preview(null, task.id)).stats.chainLength, 2)
  assert.equal((await run(null, { sourceTaskId: task.id, targetAgentId: 'old' })).ok, false)
  assert.equal((await run(null, { sourceTaskId: child.id, targetAgentId: 'new' })).ok, false)
  const internal = store.create({ title: '内部', prompt: 'x', workdir: '', backend: 'zcode', officeAgentId: 'office' })
  assert.equal((await preview(null, internal.id)).ok, false)

  store.update(task.id, { status: 'running' })
  store.update(child.id, { status: 'running' })
  assert.equal((await run(null, { sourceTaskId: task.id, targetAgentId: 'new' })).ok, false)

  const result = await run(null, { sourceTaskId: task.id, targetAgentId: 'new', stopRunning: true, reason: '配额耗尽', instruction: '请先跑测试' })
  assert.equal(result.ok, true)
  assert.deepEqual(cancelled, [child.id, task.id])
  assert.equal(result.task.issueId, origin.issueId)
  assert.equal(result.issue.taskId, result.task.id)
  assert.equal(result.issue.assignee.id, 'new')
  assert.equal(result.issue.title, '目标标题')
  assert.equal(result.issue.description, originalDescription, 'Issue description must not be overwritten by transfer instruction')
  assert.equal(result.issue.statusOverride, undefined, 'manual statusOverride must be cleared when reopening via transfer')
  assert.equal(result.issue.status, 'todo')
  assert.equal(result.goal.status, 'active')
  assert.equal(result.goal.failures, 0)
  assert.equal(result.goal.agentId, 'new')
  assert.ok(result.task.prompt.includes('完成条件') && result.task.prompt.includes('单测全绿') && result.task.prompt.includes('【目标模式') && result.task.prompt.includes('请先跑测试'), 'Goal transfer must inject formal goalLaunchPrompt + user instruction')
  assert.ok(enqueued.includes(result.task.id))
  assert.ok(issues.comments(origin.issueId).some((c) => c.content.includes('队长转接')))

  // P0-1: Replay/duplicate transfer on same source + target is idempotent; different target is rejected
  const duplicateSame = await run(null, { sourceTaskId: task.id, targetAgentId: 'new', stopRunning: true })
  assert.equal(duplicateSame.ok, true)
  assert.equal(duplicateSame.taskId, result.task.id, 'duplicate transfer to same target must return existing successor idempotently')
  const duplicateOther = await run(null, { sourceTaskId: task.id, targetAgentId: 'third', stopRunning: true })
  assert.equal(duplicateOther.ok, false, 'second transfer from already-superseded source to another agent must be rejected')

  // P1-1: Parked transfer on Goal must NOT be promoted to active by pushTask->onTaskChanged, and Goal continue() must start THAT parked task
  store.update(result.task.id, {
    pendingQuestion: { questionId: 'q1', status: 'pending', title: '需确认', createdAt: Date.now(), questions: [{ question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] }
  })
  const parked = await run(null, { sourceTaskId: result.task.id, targetAgentId: 'third', startNow: false })
  assert.equal(store.get(result.task.id).status, 'cancelled', 'queued source task must be cancelled to prevent double execution')
  assert.equal(store.get(result.task.id).pendingQuestion.status, 'cancelled')
  assert.ok(parked.ok)
  assert.equal(parked.task.parked, true)
  assert.equal(parked.task.handoff.includes('需确认'), true, 'fallback summary must snapshot pendingQuestion BEFORE cancelling it')
  assert.equal(goalStore.get(goal.id).status, 'waiting_user', 'pushTask->onTaskChanged must NOT flip parked Goal back to active')
  assert.ok(!enqueued.includes(parked.task.id))
  const continued = controller.continue(goal.id)
  assert.equal(continued.ok, true)
  assert.ok(startedByGoal.includes(parked.task.id) && enqueuedByGoal.includes(parked.task.id), 'Goal continue() must launch the parked transferred task rather than spawning a duplicate')

  // P1-1b: Draft Goal transferred with startNow=false stays draft even after pushTask->onTaskChanged
  const draftTask = service.create({ title: '草稿目标', prompt: '初始', backend: 'zcode', agentId: 'old', workdir: '' })
  store.update(draftTask.id, { status: 'done', result: 'ok' })
  const draftGoal = goalStore.create({ issueId: draftTask.issueId, text: '草稿规格', completionConditions: ['条件1'], stopConditions: [], maxRuns: 5, maxDurationMs: 60000, workdir: '', agentId: 'old', backend: 'zcode', status: 'draft' })
  issues.sync(store.list())
  const draftTransfer = await run(null, { sourceTaskId: draftTask.id, targetAgentId: 'new', startNow: false })
  assert.equal(draftTransfer.ok, true)
  assert.equal(goalStore.get(draftGoal.id).status, 'draft', 'draft Goal transferred with startNow=false must remain draft')

  // P0-2: Real TaskRunner with retryable failure backoff timer — transfer MUST cancel timer and NEVER resurrect old backend
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-runner-'))
  try {
    const rStore = new TaskStore(realDir)
    const rIssues = new IssueStore(realDir)
    const rService = new TaskService({ store: rStore, issueStore: rIssues })
    const starts = []
    const makeBackend = (name, failFirst = false) => {
      let calls = 0
      return {
        id: name,
        label: name,
        supportsResume: false,
        probe: async () => ({ ok: true, detail: '' }),
        start: ({ events }) => new Promise((resolve, reject) => {
          calls++
          starts.push(`${name}#${calls}`)
          setTimeout(() => {
            events.onSessionId?.(`${name}-s-${calls}`)
            if (failFirst && calls === 1) return reject(new Error('HTTP 429 rate limit exceeded'))
            events.onEvent({ ts: Date.now(), kind: 'final', text: `done by ${name}` })
            events.onTurnEnd({ response: `done by ${name}`, ok: true })
            resolve({
              sessionId: `${name}-s-${calls}`,
              send: async () => {},
              stop: async () => {},
              close: async () => {}
            })
          }, 10)
        })
      }
    }
    const backends = new Map([['zcode', makeBackend('zcode', true)], ['agy', makeBackend('agy', false)]])
    const rAgents = [{ id: 'old', name: 'ZetCode', backend: 'zcode' }, { id: 'new', name: 'Antigravity', backend: 'agy' }]
    const realRunner = new TaskRunner(
      rStore,
      backends,
      () => ({ concurrency: 2, mode: 'direct', notify: false, workerConcurrency: 2, maxRetryAttempts: 2, retryBackoffMs: 120 }),
      (t) => { if (t) rIssues.syncTask(t) }
    )
    realRunner.attachTeam(() => rAgents)
    globalThis.transferHandlers = new Map()
    registerIssueIpc({
      store: rStore,
      issueStore: rIssues,
      agents: rAgents,
      runner: realRunner,
      goalController: undefined,
      createTask: (input, trigger) => rService.create(input, trigger),
      publishIssueUpdate: (t) => rIssues.syncTask(t),
      getWindow: () => null
    })
    const realTransfer = globalThis.transferHandlers.get('issues:transfer')
    const failingTask = rService.create({ title: '限流转接测试', prompt: '测试 429 重试取消', backend: 'zcode', agentId: 'old', workdir: realDir })
    rIssues.sync(rStore.list())
    realRunner.enqueue(failingTask)
    // Wait until failingTask fails and arms retry timer
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !realRunner.hasPendingRetry(failingTask.id)) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(realRunner.hasPendingRetry(failingTask.id), true, 'expected zcode 429 failure to arm retry timer')
    const transferred = await realTransfer(null, { sourceTaskId: failingTask.id, targetAgentId: 'new', reason: 'zcode 限流' })
    assert.equal(transferred.ok, true)
    assert.equal(realRunner.hasPendingRetry(failingTask.id), false, 'transfer must clear pending retry timer on source task')
    // Wait past the retry backoff window to verify old zcode backend is NEVER started a second time
    await new Promise((r) => setTimeout(r, 350))
    assert.deepEqual(starts, ['zcode#1', 'agy#1'], `old backend must not resurrect after transfer; got starts=${JSON.stringify(starts)}`)
    assert.equal(rStore.get(transferred.taskId).status, 'done')
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true })
  }

  console.log('issue transfer smoke passed')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

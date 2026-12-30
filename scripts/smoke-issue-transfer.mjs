import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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
    validation,
    gitMod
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
    load('src/main/ipc-validation.ts', 'validation'),
    load('src/main/git.ts', 'git')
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
  const commitTransfer = globalThis.transferHandlers.get('issues:transfer')
  const run = async (event, data) => {
    const { previewRevision } = await preview(event, data.sourceTaskId)
    return commitTransfer(event, { ...data, previewRevision })
  }
  issues.sync(store.list())
  // Preview is tied to a run even when the source task id stays the same.
  const race = service.create({ title: 'transfer-race', prompt: 'work', workdir: '', agentId: 'old', continuousRelay: true })
  const ask = { status: 'pending', questionId: 'race-q', title: '继续吗', createdAt: Date.now(), questions: [{ question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }] }
  store.update(race.id, { status: 'running', runId: 'first' })
  const initial = await preview(null, race.id)
  store.update(race.id, { runId: 'second' })
  const request = { sourceTaskId: race.id, targetAgentId: 'new', stopRunning: true, summary: '手写交接' }
  assert.equal((await commitTransfer(null, { ...request, previewRevision: initial.previewRevision })).ok, false, 'old preview cannot stop replacement Run')
  assert.equal(store.get(race.id).status, 'running')
  assert.equal(cancelled.length, 0)
  store.update(race.id, { status: 'done', pendingQuestion: ask, pendingFollowUps: [{ id: 'm1', content: '保留指令', createdAt: Date.now() }] })
  const beforeReject = await preview(null, race.id)
  const originalTransaction = store.transaction.bind(store)
  let injected = false
  store.transaction = (fn) => originalTransaction(tx => {
    if (!injected) {
      injected = true
      tx.create({ title: 'replacement', prompt: 'other', backend: 'zcode', workdir: '', issueId: race.issueId, continuesFrom: race.id })
    }
    return fn(tx)
  })
  try {
    assert.equal((await commitTransfer(null, { ...request, previewRevision: beforeReject.previewRevision })).ok, false)
    assert.ok(injected)
    assert.equal(store.get(race.id).pendingQuestion.status, 'pending', 'rejected transfer preserves question')
  } finally { store.transaction = originalTransaction }
  const newer = store.list().find(t => t.continuesFrom === race.id)
  store.update(newer.id, { status: 'cancelled' })
  const moved = await run(null, { ...request, startNow: false })
  assert.ok(moved.ok, moved.error)
  assert.equal(store.get(race.id).pendingQuestion.status, 'cancelled')
  assert.equal(store.get(race.id).pendingFollowUps?.length ?? 0, 0)
  assert.deepEqual(moved.task.pendingQuestion.questions, ask.questions)
  assert.equal(moved.task.pendingFollowUps[0].id, 'm1')
  assert.equal(moved.task.continuousRelay, true)
  assert.equal(moved.task.parked, true)
  assert.equal((await preview(null, race.id)).latestTaskId, moved.task.id)

  const { createExecutionOwner } = await load('src/main/persistence.ts', 'transfer-owner')
  const reader = new TaskStore(dir, { recoverRunning: false })
  assert.equal(reader.get(moved.task.id).pendingQuestion.status, 'pending', 'transferred question survives reopening the store')
  store.update(moved.task.id, { parked: undefined })
  assert.equal(reader.claimRun(moved.task.id, { status: 'queued' }, 'early', createExecutionOwner()), undefined,
    'unanswered transferred work cannot start from a parallel scheduler')
  store.update(moved.task.id, { parked: true })
  const answerRunner = new TaskRunner(store, new Map(), () => ({ concurrency: 1, mode: 'direct', notify: false }), () => {})
  try {
    const answer = { action: 'submit', questionId: ask.questionId, answers: [{ selected: ['B'] }] }
    assert.equal((await answerRunner.answerUserQuestion(race.id, answer)).ok, false)
    assert.equal((await answerRunner.answerUserQuestion(moved.task.id, answer)).ok, true)
    assert.equal((await answerRunner.answerUserQuestion(moved.task.id, answer)).ok, false)
    const answered = store.get(moved.task.id)
    assert.equal(answered.pendingQuestion.status, 'answered')
    assert.equal(answered.parked, true, 'answers cannot silently start parked work')
    assert.ok(answered.prompt.includes('Choose') && answered.prompt.includes('B'))
  } finally { await answerRunner.shutdown() }
  const old = service.create({ title: 'historical', prompt: 'origin', workdir: '', agentId: 'old' })
  let tip = old
  for (let i = 2; i <= 4; i++) {
    store.update(tip.id, { status: 'done' })
    tip = service.createHandoffTask({ sourceTaskId: tip.id, issueId: old.issueId, brief: '阶段 ' + i + ' 工作安排', start: 'auto' })
  }
  store.update(tip.id, { status: 'failed' })
  assert.equal((await preview(null, old.id)).latestTaskId, tip.id, 'historical entry can locate current execution in one hop')
  const originalGet = issues.get.bind(issues)
  issues.get = id => id === old.issueId ? { ...originalGet(id), taskId: old.id } : originalGet(id)
  try { assert.equal((await preview(null, tip.id)).ok, true, 'stale projection cannot block the current execution') }
  finally { issues.get = originalGet }
  const originalPreview = await preview(null, tip.id)
  const waiting = service.create({ title: 'waiting', prompt: 'child', workdir: '', parentTaskId: tip.id })
  const waitingRequest = { sourceTaskId: tip.id, targetAgentId: 'new', startNow: false }
  assert.equal((await commitTransfer(null, { ...waitingRequest, previewRevision: originalPreview.previewRevision })).ok, false,
    'a new child invalidates the preview')
  const ownership = await run(null, waitingRequest)
  assert.ok(ownership.ok, ownership.error)
  assert.equal(store.get(waiting.id).parked, true)

  store.update(waiting.id, { parked: undefined })
  assert.equal(reader.claimRun(waiting.id, { status: 'queued' }, 'late', createExecutionOwner()), undefined,
    'an old worker cannot be claimed after transfer even if a stale queue writer unparked it')
  store.update(waiting.id, { parked: true })
  const qSource = service.create({ title: 'autostart after answer', prompt: 'go', workdir: '', agentId: 'old' })
  store.update(qSource.id, { status: 'done', pendingQuestion: ask })
  const qTarget = await run(null, { sourceTaskId: qSource.id, targetAgentId: 'new', startNow: true })
  assert.ok(qTarget.ok, qTarget.error)
  assert.ok(!enqueued.includes(qTarget.taskId), 'unanswered transfer is not sent to backend')
  const launched = []
  const responder = new TaskRunner(store, new Map(), () => ({ concurrency: 1, mode: 'direct', notify: false }), () => {})
  responder.enqueue = t => launched.push(t.id)
  try {
    const reply = { action: 'submit', questionId: ask.questionId, answers: [{ selected: ['A'] }] }
    assert.ok((await responder.answerUserQuestion(qTarget.taskId, reply)).ok)
    assert.equal((await responder.answerUserQuestion(qTarget.taskId, reply)).ok, false)
    assert.deepEqual(launched, [qTarget.taskId], 'auto transfer queues exactly once after the answer')
  } finally { await responder.shutdown() }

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
    // Give the preview and transfer time to finish under parallel Git load.
    // A retry that fires first invalidates the preview, which is a different case.
    const retryBackoffMs = 1500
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
      () => ({ concurrency: 2, mode: 'direct', notify: false, workerConcurrency: 2, maxRetryAttempts: 2, retryBackoffMs }),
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
    const realPreview = await globalThis.transferHandlers.get('issues:transfer-preview')(null, failingTask.id)
    const transferred = await realTransfer(null, { previewRevision: realPreview.previewRevision, sourceTaskId: failingTask.id, targetAgentId: 'new', reason: 'zcode 限流' })
    assert.equal(transferred.ok, true, transferred.error)
    assert.equal(realRunner.hasPendingRetry(failingTask.id), false, 'transfer must clear pending retry timer on source task')
    // Wait past the retry backoff window to verify old zcode backend is NEVER started a second time
    await new Promise((r) => setTimeout(r, retryBackoffMs + 250))
    assert.deepEqual(starts, ['zcode#1', 'agy#1'], `old backend must not resurrect after transfer; got starts=${JSON.stringify(starts)}`)
    assert.equal(rStore.get(transferred.taskId).status, 'done')
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true })
  }

  // 5. Integration & managed worktree inheritance invariants across handoff and transfer
  {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-integ-repo-'))
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-integ-store-'))
    try {
      const runGit = (args, cwd = repoDir) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
      runGit(['init', '-q', '-b', 'main'])
      runGit(['config', 'user.email', 'smoke@agentdeck.local'])
      runGit(['config', 'user.name', 'Smoke'])
      fs.writeFileSync(path.join(repoDir, 'a.txt'), 'init\n')
      runGit(['add', '-A'])
      runGit(['commit', '-qm', 'init'])

      const iStore = new TaskStore(storeDir)
      const iIssues = new IssueStore(storeDir)
      const iService = new TaskService({ store: iStore, issueStore: iIssues })

      // 5a. merged_to_base: summary/stats do NOT label main as integrationBranch; handoff & transfer do NOT inherit integration
      const mergedSrc = iService.create({ title: '直合源任务', prompt: '直合任务', workdir: repoDir, backend: 'zcode', agentId: 'old' })
      iStore.update(mergedSrc.id, {
        status: 'done',
        runId: 'run_merged_src',
        endedAt: Date.now(),
        integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', runId: 'run_merged_src', note: '改动已应用到 main 工作区，未提交' }
      })
      const ctxMerged = transfer.buildTransferContext({
        sourceTask: iStore.get(mergedSrc.id),
        allTasks: iStore.list(),
        readEvents: () => [],
        agents: [{ id: 'old', name: 'Old', backend: 'zcode' }],
        gitSummary: { ok: true, branch: 'main', ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 }
      })
      assert.equal(ctxMerged.stats.integrationBranch, undefined, '5a merged_to_base must not expose main as stats.integrationBranch')
      assert.equal(ctxMerged.summary.includes('集成分支：main'), false, '5a merged_to_base summary must not label main as 集成分支')
      const mergedHandoff = iService.createHandoffTask({ sourceTaskId: mergedSrc.id, issueId: mergedSrc.issueId, brief: '阶段2：直合后继', start: 'parked' })
      assert.ok(mergedHandoff)
      assert.equal(mergedHandoff.integration, undefined, '5a handoff must not inherit merged_to_base integration')
      assert.equal(mergedHandoff.worktree, undefined, '5a handoff has no worktree')

      const mergedSrc2 = iService.create({ title: '直合转接源', prompt: '直合转接', workdir: repoDir, backend: 'zcode', agentId: 'old' })
      iStore.update(mergedSrc2.id, {
        status: 'done',
        runId: 'run_merged_src2',
        endedAt: Date.now(),
        integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', runId: 'run_merged_src2', note: '已应用' }
      })
      const mergedXfer = transfer.resolveTransferTask(iStore, {
        sourceTaskId: mergedSrc2.id,
        issueId: mergedSrc2.issueId,
        expectedRunId: 'run_merged_src2',
        expectedExecutionOwner: undefined,
        title: '转接后继',
        prompt: '继续',
        workdir: repoDir,
        agentId: 'new',
        backend: 'agy',
        handoff: 'ctx',
        transfer: { fromTaskId: mergedSrc2.id, fromBackend: 'zcode', toAgentId: 'new', toBackend: 'agy', transferredAt: Date.now() }
      })
      assert.equal(mergedXfer.ok, true)
      assert.equal(mergedXfer.task.integration, undefined, '5a transfer must not inherit merged_to_base integration')

      // 5a-ii. branch='main' with valid pendingBranches=['agentdeck/task-pending-only'] prefers pendingBranches over main
      const pendingOnlySrc = iService.create({ title: '待应用优先源', prompt: '待应用优先', workdir: repoDir, backend: 'zcode', agentId: 'old' })
      iStore.update(pendingOnlySrc.id, {
        status: 'done',
        runId: 'run_pending_only',
        endedAt: Date.now(),
        integration: { branch: 'main', targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: ['agentdeck/task-pending-only'], note: '待应用' }
      })
      const ctxPendingOnly = transfer.buildTransferContext({
        sourceTask: iStore.get(pendingOnlySrc.id),
        allTasks: iStore.list(),
        readEvents: () => [],
        agents: [{ id: 'old', name: 'Old', backend: 'zcode' }],
        gitSummary: { ok: true, branch: 'main', ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 }
      })
      assert.equal(ctxPendingOnly.stats.integrationBranch, 'agentdeck/task-pending-only', '5a-ii transfer stats must prefer pendingBranches over branch=main')
      assert.equal(ctxPendingOnly.summary.includes('agentdeck/task-pending-only'), true, '5a-ii transfer summary must reference pendingBranches entry')

      // 5b. Isolated integration worktree where manual merge FAILED (fallback_dirty):
      //     successor does NOT copy integration/pendingBranches, DOES inherit live worktree, TTL + inspectWorktrees honor successor;
      //     once the managed worktree is repooled, a subsequent transfer from the successor must NOT inherit stale/pooled directory.
      const fbBranch = 'agentdeck/task-fb-managed'
      runGit(['branch', fbBranch, 'main'])
      const fbWt = await gitMod.createWorktreeAtBranch(repoDir, 'task-fb-managed-integrated', fbBranch, 'fb_owner_seed')
      assert.ok(fbWt)
      const oldTime = Date.now() - 48 * 60 * 60 * 1000
      const recentTime = Date.now() - 60 * 1000
      const fbSrc = iService.create({ title: '隔离合回失败源', prompt: '隔离开发', workdir: fbWt.path, backend: 'zcode', agentId: 'old' })
      const fbMeta = { ...fbWt.metadata, ownerTaskId: fbSrc.id }
      const fbMetaPath = path.join(repoDir, '.agentdeck-worktrees', '.metadata', 'task-fb-managed-integrated.json')
      fs.writeFileSync(fbMetaPath, JSON.stringify(fbMeta))
      iStore.update(fbSrc.id, {
        status: 'done',
        runId: 'run_fb_src',
        createdAt: oldTime - 10_000,
        endedAt: oldTime,
        workdir: fbWt.path,
        worktree: fbMeta,
        integration: {
          branch: fbBranch,
          targetBranch: 'main',
          mode: 'fallback_dirty',
          pendingBranches: [fbBranch],
          runId: 'run_fb_src',
          note: '手动合并失败：主工作区脏'
        }
      })
      const fbHandoff = iService.createHandoffTask({ sourceTaskId: fbSrc.id, issueId: fbSrc.issueId, brief: '阶段2：托管树降级后继', start: 'parked' })
      assert.ok(fbHandoff)
      assert.equal(fbHandoff.integration, undefined, '5b fallback_dirty handoff must NOT duplicate integration/pendingBranches onto successor')
      assert.equal(fbHandoff.workdir, fbWt.path, '5b fallback_dirty handoff keeps live managed worktree workdir')
      assert.equal(fbHandoff.worktree?.ownerTaskId, fbSrc.id, '5b fallback_dirty handoff inherits shared worktree metadata with original ownerTaskId')
      assert.equal(fbHandoff.worktree?.generationId, fbMeta.generationId, '5b fallback_dirty handoff preserves generationId')
      // Update successor to done with recent endedAt; source ended 48h ago, TTL=24h → MUST still be kept because successor recently used it!
      iStore.update(fbHandoff.id, { status: 'done', runId: 'run_fb_handoff', createdAt: recentTime - 10_000, endedAt: recentTime })
      const keepBySuccessorTtl = gitMod.shouldKeepTaskWorktree(iStore.list(), repoDir, fbSrc.id, fbMeta, { maxIntegratedIdleMs: 24 * 60 * 60 * 1000 })
      assert.equal(keepBySuccessorTtl, true, '5b shared managed worktree TTL must honor continuesFrom successor endedAt even without duplicated integration')
      const inspectedFb = await gitMod.inspectWorktrees(repoDir, iStore.list(), { maxIntegratedIdleMs: 24 * 60 * 60 * 1000 })
      const fbEntry = inspectedFb.find((item) => item.name === 'task-fb-managed-integrated')
      assert.ok(fbEntry && fbEntry.kind === 'integrated' && fbEntry.reclaimable === false, `5b inspectWorktrees must classify shared fallback worktree as protected integrated (got ${JSON.stringify(fbEntry)})`)
      // Now repool fbWt (simulating source retry-merge succeeding and repooling the shared dir), then transfer from fbHandoff → MUST recover to repoDir & drop stale worktree!
      const repooledFb = await gitMod.reclaimWorktree(fbWt.path, { repool: true, expectedOwnerTaskId: fbSrc.id, expectedGenerationId: fbMeta.generationId })
      assert.equal(repooledFb.status, 'pooled', '5b repool shared worktree succeeded')
      const staleXfer = transfer.resolveTransferTask(iStore, {
        sourceTaskId: fbHandoff.id,
        issueId: fbHandoff.issueId,
        expectedRunId: 'run_fb_handoff',
        expectedExecutionOwner: undefined,
        title: '归池后转接后继',
        prompt: '继续',
        workdir: fbHandoff.workdir,
        agentId: 'new',
        backend: 'agy',
        handoff: 'ctx',
        transfer: { fromTaskId: fbHandoff.id, fromBackend: 'zcode', toAgentId: 'new', toBackend: 'agy', transferredAt: Date.now() }
      })
      assert.equal(staleXfer.ok, true)
      assert.equal(staleXfer.task.workdir, repoDir, '5b transfer after managed worktree repool must fall back workdir to repoDir')
      assert.equal(staleXfer.task.worktree, undefined, '5b transfer after managed worktree repool must drop stale worktree metadata')

      // 5c. Active integration_branch preserves mode & targetBranch without runId; reclaimed managed dir recovers workdir to repoDir,
      //     AND real TaskRunner launch materializes activeBranch (never starts backend on main) — and fails closed when activeBranch is occupied!
      const activeBranch = 'agentdeck/task-reclaimed-wt'
      runGit(['branch', activeBranch, 'main'])
      const ghostPath = path.join(repoDir, '.agentdeck-worktrees', 'task-reclaimed-wt-integrated')
      const reclaimedSrc = iService.create({ title: '已回收目录集成源', prompt: '集成任务', workdir: ghostPath, backend: 'zcode', agentId: 'old' })
      iStore.update(reclaimedSrc.id, {
        status: 'done',
        runId: 'run_reclaimed_src',
        endedAt: Date.now(),
        workdir: ghostPath,
        worktree: {
          ownerTaskId: reclaimedSrc.id,
          generationId: 'gen-ghost',
          repoDir,
          path: ghostPath,
          branch: activeBranch,
          baseSha: runGit(['rev-parse', 'HEAD']),
          createdAt: Date.now(),
          cleanupStatus: 'active'
        },
        integration: { branch: activeBranch, targetBranch: 'main', mode: 'integration_branch', runId: 'run_reclaimed_src' }
      })
      const recoveredHandoff = iService.createHandoffTask({ sourceTaskId: reclaimedSrc.id, issueId: reclaimedSrc.issueId, brief: '阶段2：目录已回收恢复', start: 'parked' })
      assert.ok(recoveredHandoff)
      assert.equal(recoveredHandoff.workdir, repoDir, '5c reclaimed managed worktree dir must fall back workdir to repoDir')
      assert.equal(recoveredHandoff.worktree, undefined, '5c reclaimed managed worktree dir must not inherit stale worktree metadata')
      assert.equal(recoveredHandoff.integration?.branch, activeBranch, '5c active integration_branch still inherited')
      assert.equal(recoveredHandoff.integration?.mode, 'integration_branch', '5c inherited integration preserves mode')
      assert.equal(recoveredHandoff.integration?.targetBranch, 'main', '5c inherited integration preserves targetBranch')
      assert.equal(recoveredHandoff.integration?.runId, undefined, '5c inherited integration does not copy old runId')

      // Real TaskRunner launch on recoveredHandoff: must materialize a real worktree on activeBranch before backend.start
      const launchWorkdirs = []
      const fakeBackend = {
        id: 'zcode',
        label: 'FakeZcode',
        supportsResume: true,
        async probe() { return { ok: true } },
        async start(opts) {
          launchWorkdirs.push(opts.workdir)
          queueMicrotask(() => {
            opts.events.onEvent({ kind: 'final', text: 'launched ok' }, opts.turn)
            opts.events.onTurnEnd({ ok: true, response: 'launched ok' }, opts.turn)
          })
          return {
            sessionId: `sid_${Date.now()}`,
            async send() {},
            async close() {}
          }
        }
      }
      const runner = new TaskRunner(
        iStore,
        new Map([['zcode', fakeBackend]]),
        () => ({
          mode: 'direct',
          concurrency: 2,
          notify: false,
          autoMergeToBase: false,
          agents: [{ id: 'old', name: 'Old', backend: 'zcode', role: 'leader' }]
        }),
        () => {}
      )
      runner.attachTeam(() => [{ id: 'old', name: 'Old', backend: 'zcode' }])
      iStore.update(recoveredHandoff.id, { parked: undefined })
      runner.enqueue(iStore.get(recoveredHandoff.id))
      for (let i = 0; i < 200; i++) {
        const cur = iStore.get(recoveredHandoff.id)
        if (cur && (cur.status === 'done' || cur.status === 'failed')) break
        await new Promise((r) => setTimeout(r, 25))
      }
      const launchedTask = iStore.get(recoveredHandoff.id)
      assert.equal(launchedTask?.status, 'done', `5c recoveredHandoff finished cleanly (status=${launchedTask?.status}, error=${launchedTask?.error ?? ''})`)
      assert.equal(launchWorkdirs.length, 1, '5c backend.start invoked once')
      assert.notEqual(path.resolve(launchWorkdirs[0]), path.resolve(repoDir), '5c backend.start must NOT run on main repoDir')
      assert.equal(runGit(['branch', '--show-current'], launchWorkdirs[0]), activeBranch, '5c backend.start workdir is checked out on activeBranch')

      // 5c-ii. If activeBranch is ALREADY occupied by another worktree, launching another handoff on activeBranch must fail closed (never start on main)
      const otherSource = iService.create({ title: '独立集成任务', prompt: '占用检查', workdir: repoDir, backend: 'zcode', agentId: 'old' })
      iStore.update(otherSource.id, { status: 'done', integration: { branch: activeBranch, targetBranch: 'main', mode: 'integration_branch' } })
      const occHandoff = iService.createHandoffTask({ sourceTaskId: otherSource.id, issueId: otherSource.issueId, brief: '阶段3：占用 fail-closed', start: 'parked' })
      assert.ok(occHandoff)
      const beforeOccCount = launchWorkdirs.length
      iStore.update(occHandoff.id, { parked: undefined })
      runner.enqueue(iStore.get(occHandoff.id))
      for (let i = 0; i < 200; i++) {
        const cur = iStore.get(occHandoff.id)
        if (cur && (cur.status === 'done' || cur.status === 'failed')) break
        await new Promise((r) => setTimeout(r, 25))
      }
      const occTask = iStore.get(occHandoff.id)
      assert.equal(occTask?.status, 'failed', `5c-ii occupied activeBranch handoff must fail closed (status=${occTask?.status})`)
      assert.equal(launchWorkdirs.length, beforeOccCount, '5c-ii backend.start must NEVER be invoked when activeBranch is occupied')
      await runner.shutdown()
    } finally {
      gitMod.clearWorktreePool()
      fs.rmSync(repoDir, { recursive: true, force: true })
      fs.rmSync(storeDir, { recursive: true, force: true })
    }
  }

  // 6. P-1 断言 29：跨队长转接（resolveTransferTask）创建期继承来源 requestSpanId 与派生自身 segmentId；办公室/会议来源不盖戳
  {
    const { deriveSegmentId } = await load('src/shared/dispatch-identity.ts', 'dispatch-identity')
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transfer-p1-29-'))
    try {
      const tStore = new TaskStore(tDir)
      const stampedSource = tStore.create({
        title: '带跨度源任务',
        prompt: '源任务',
        workdir: '',
        backend: 'zcode',
        agentId: 'old',
        issueId: 'iss_p1_29_a',
        requestSpanId: 'rsp_p1_29_origin',
        segmentId: 'seg_source_orig'
      })
      tStore.update(stampedSource.id, { status: 'done', runId: 'run_p1_29', endedAt: Date.now() })
      const transferred = transfer.resolveTransferTask(tStore, {
        sourceTaskId: stampedSource.id,
        issueId: 'iss_p1_29_a',
        expectedRunId: 'run_p1_29',
        title: '转接后继',
        prompt: '承接任务',
        workdir: '',
        agentId: 'new',
        backend: 'agy',
        handoff: '交接摘要',
        transfer: { fromTaskId: stampedSource.id, fromAgentId: 'old', toAgentId: 'new', fromBackend: 'zcode', toBackend: 'agy', transferredAt: Date.now() }
      })
      assert.equal(transferred.ok, true, 'P1-29 resolveTransferTask succeeded')
      assert.equal(transferred.task.requestSpanId, 'rsp_p1_29_origin', 'P1-29 转接后继继承来源任务当时的 requestSpanId')
      assert.equal(transferred.task.segmentId, deriveSegmentId(transferred.task.id), 'P1-29 转接后继 segmentId 为自身派生 seg_<id>')
      assert.notEqual(transferred.task.segmentId, stampedSource.segmentId, 'P1-29 转接后继 segmentId 与源任务不同')

      // 办公室/会议来源转接不盖戳
      const officeSource = tStore.create({
        title: '办公室源',
        prompt: 'office',
        workdir: '',
        backend: 'zcode',
        agentId: 'old',
        issueId: 'iss_p1_29_office',
        officeAgentId: 'old',
        requestSpanId: 'rsp_should_not_inherit'
      })
      tStore.update(officeSource.id, { status: 'done', runId: 'run_p1_29_off', endedAt: Date.now() })
      const officeTransfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: officeSource.id,
        issueId: 'iss_p1_29_office',
        expectedRunId: 'run_p1_29_off',
        title: '办公室转接',
        prompt: 'office next',
        workdir: '',
        agentId: 'new',
        backend: 'agy',
        handoff: '摘要',
        transfer: { fromTaskId: officeSource.id, fromAgentId: 'old', toAgentId: 'new', fromBackend: 'zcode', toBackend: 'agy', transferredAt: Date.now() }
      })
      assert.equal(officeTransfer.ok, true)
      assert.equal(officeTransfer.task.requestSpanId, undefined, 'P1-29 办公室来源转接不继承 requestSpanId')
      assert.equal(officeTransfer.task.segmentId, undefined, 'P1-29 办公室来源转接不生成 segmentId')

      const meetingSource = tStore.create({
        title: '会议源',
        prompt: 'meeting',
        workdir: '',
        backend: 'zcode',
        agentId: 'old',
        issueId: 'iss_p1_29_meeting',
        meetingId: 'mtg_1',
        requestSpanId: 'rsp_meeting_not_inherit'
      })
      tStore.update(meetingSource.id, { status: 'done', runId: 'run_p1_29_mtg', endedAt: Date.now() })
      const meetingTransfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: meetingSource.id,
        issueId: 'iss_p1_29_meeting',
        expectedRunId: 'run_p1_29_mtg',
        title: '会议转接',
        prompt: 'meeting next',
        workdir: '',
        agentId: 'new',
        backend: 'agy',
        handoff: '摘要',
        transfer: { fromTaskId: meetingSource.id, fromAgentId: 'old', toAgentId: 'new', fromBackend: 'zcode', toBackend: 'agy', transferredAt: Date.now() }
      })
      assert.equal(meetingTransfer.ok, true)
      assert.equal(meetingTransfer.task.requestSpanId, undefined, 'P1-29 会议来源转接不继承 requestSpanId')
      assert.equal(meetingTransfer.task.segmentId, undefined, 'P1-29 会议来源转接不生成 segmentId')
    } finally {
      fs.rmSync(tDir, { recursive: true, force: true })
    }
  }

  // A8: real TaskStore + TaskRunner + MCP, including a second transfer and restart.
  {
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-takeover-'))
    let runner
    try {
      const tStore = new TaskStore(tDir)
      const service = new TaskService({ store: tStore })
      const source = tStore.create({ title: 'old leader', prompt: 'work', workdir: 'C:/legacy-repo', backend: 'old', agentId: 'old', issueId: 'iss_delivery_a8' })
      tStore.update(source.id, { status: 'done', runId: 'old-run', endedAt: Date.now() })
      const createChild = (name, extra = {}) => {
        const c = tStore.create({ title: name, prompt: 'implement same dispatch', workdir: '', backend: 'worker', agentId: 'W', parentTaskId: source.id, delegateSourceRunId: 'old-run' })
        tStore.update(c.id, { status: 'done', runId: `child-${name}`, result: `full report ${name}`, endedAt: Date.now(), ...extra })
        return c
      }
      const pending = createChild('pending')
      const legacy = createChild('legacy')
      tStore.update(legacy.id, { prompt: '【子任务指令】\n修复 src/a.ts' })
      const ambiguous = createChild('ambiguous')
      tStore.update(ambiguous.id, { workdir: 'C:/unknown-delivery' })
      const lateBefore = createChild('late-before')
      const lateAfter = createChild('late-after')
      const rejected = createChild('rejected', { deliveryReview: { verdict: 'fail', childRunId: 'child-rejected', reviewerRunId: 'old-run', at: Date.now() } })
      const merged = createChild('merged', { worktree: { repoDir: tDir, path: path.join(tDir, 'missing-tree'), branch: 'agentdeck/merged', baseSha: 'abc', createdAt: Date.now(), cleanupStatus: 'retained', mergedIntoBranch: 'main', mergedAt: Date.now() } })
      const queued = tStore.create({ title: 'queued', prompt: 'queued work', workdir: '', backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-run' })
      const transferTo = (from, agentId, expectedRevision) => transfer.resolveTransferTask(tStore, {
        sourceTaskId: from.id, issueId: 'iss_delivery_a8', expectedRunId: from.runId, expectedExecutionOwner: from.executionOwner,
        ...(expectedRevision ? { expectedRevision } : {}),
        title: 'successor', prompt: 'continue', workdir: '', agentId, backend: 'mcpfake', handoff: '',
        transfer: { fromTaskId: from.id, fromBackend: from.backend, toBackend: 'mcpfake', toAgentId: agentId, transferredAt: Date.now() }
      })
      const transferState = await load('src/main/transfer-state.ts', 'delivery-transfer-state')
      const revision = transferState.transferRevision(tStore.get(source.id), transferState.transferTeam(tStore.list(), source.id))
      tStore.update(pending.id, { gitStat: 'late preview evidence' })
      assert.equal(transferTo(tStore.get(source.id), 'L1', revision).ok, false, 'late evidence invalidates transfer preview')
      assert.equal(tStore.list().filter(t => t.continuesFrom === source.id).length, 0)
      tStore.update(pending.id, { gitStat: undefined })
      const first = transferTo(tStore.get(source.id), 'L1')
      assert.equal(first.ok, true)
      assert.equal(transferTo(tStore.get(source.id), 'L1').task.id, first.task.id, 'repeated transfer reuses successor')
      assert.equal(tStore.get(source.id).deliveryTransferToTaskId, first.task.id)
      assert.equal(tStore.get(pending.id).deliveryHandoff.state, 'pending_review')
      assert.equal(tStore.get(rejected.id).deliveryHandoff.state, 'rejected')
      assert.equal(tStore.get(merged.id).deliveryHandoff.state, 'merged')
      assert.equal(tStore.get(queued.id).deliveryHandoff.state, 'quarantined')
      assert.equal(tStore.get(queued.id).parked, true)
      assert.equal(tStore.get(pending.id).parentTaskId, source.id)
      assert.equal(tStore.get(pending.id).delegateSourceRunId, 'old-run')
      const corrupt = migrateTaskRecord({ ...tStore.get(pending.id), deliveryHandoff: { ...tStore.get(pending.id).deliveryHandoff, childVersion: 'broken' } }, 1)
      assert.equal(corrupt.deliveryHandoff.state, 'quarantined')
      assert.match(corrupt.delegateOwnerRunId, /^transfer:/, 'corrupt disposition cannot recover an old owner')
      tStore.update(lateBefore.id, { result: 'late result before claim' })

      const calls = []
      const team = [
        { id: 'L1', name: 'Leader1', role: '领队', backend: 'mcpfake', subordinates: ['W'] },
        { id: 'L2', name: 'Leader2', role: '领队', backend: 'mcpfake', subordinates: [] },
        { id: 'W', name: 'Worker', role: '工程师', backend: 'worker' }
      ]
      async function call(endpoint, name, args = {}) {
        const response = await fetch(endpoint.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
        const body = await response.json()
        return { isError: body.result?.isError === true, payload: JSON.parse(body.result.content[0].text) }
      }
      const backend = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ taskId, mcpEndpoint, events, turn }) {
          assert.ok(mcpEndpoint.toolNames.includes('agentdeck_read_report'))
          assert.ok(mcpEndpoint.toolNames.includes('agentdeck_submit_review'))
          const ctx = await call(mcpEndpoint, 'agentdeck_context')
          const item = ctx.payload.activeReports.find(r => r.childTaskId === pending.id)
          assert.ok(item?.reviewable, 'transferred report is available at startup')
          const full = await call(mcpEndpoint, 'agentdeck_read_report', { seq: item.seq })
          assert.match(full.payload.content, /full report pending/)
          if (tStore.get(taskId).agentId === 'L1') {
            const staleItem = ctx.payload.activeReports.find(r => r.childTaskId === lateAfter.id)
            assert.ok(staleItem)
            tStore.update(lateAfter.id, { result: 'late result after report' })
            const staleContext = await call(mcpEndpoint, 'agentdeck_context')
            assert.equal(staleContext.payload.activeReports.find(r => r.childTaskId === lateAfter.id)?.reviewable, false, 'late result immediately removes active review eligibility')
            const staleRead = await call(mcpEndpoint, 'agentdeck_read_report', { seq: staleItem.seq })
            const staleReview = await call(mcpEndpoint, 'agentdeck_submit_review', { seq: staleItem.seq, verdict: 'pass' })
            const duplicate = await call(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker', prompt: 'implement same dispatch' })
            const legacyDuplicate = await call(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker', prompt: '修复 C:/legacy-repo/src/a.ts' })
            calls.push({ ctx: ctx.payload, duplicate, legacyDuplicate, staleRead, staleReview })
          } else {
            const reviewed = await call(mcpEndpoint, 'agentdeck_submit_review', { seq: item.seq, verdict: 'pass' })
            const ambiguousItem = ctx.payload.activeReports.find(r => r.childTaskId === ambiguous.id)
            const ambiguousReviewed = await call(mcpEndpoint, 'agentdeck_submit_review', { seq: ambiguousItem.seq, verdict: 'pass' })
            const after = await call(mcpEndpoint, 'agentdeck_context')
            const repeated = await call(mcpEndpoint, 'agentdeck_submit_review', { seq: item.seq, verdict: 'pass' })
            calls.push({ ctx: ctx.payload, reviewed, ambiguousReviewed, repeated, after: after.payload })
          }
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'continue' }, turn); events.onTurnEnd({ ok: true, response: 'continue' }, turn) })
          return { sessionId: `s-${taskId}`, turnScoped: true,
            async send(_content, nextTurn) { queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'continue' }, nextTurn); events.onTurnEnd({ ok: true, response: 'continue' }, nextTurn) }) },
            async stop() {}, async close() {} }
        }
      }
      const runTask = async (task) => {
        runner = new TaskRunner(tStore, new Map([['mcpfake', backend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
        runner.attachTeam(() => team)
        runner.attachTaskCreator(service)
        runner.attachIssueOps({ reviewStatus: () => {} })
        runner.enqueue(task)
        const until = Date.now() + 15_000
        while (Date.now() < until && !['done', 'failed', 'cancelled'].includes(tStore.get(task.id)?.status)) await new Promise(r => setTimeout(r, 25))
        assert.equal(tStore.get(task.id)?.status, 'done', tStore.get(task.id)?.error)
        await runner.shutdown()
        runner = undefined
      }
      await runTask(first.task)
      assert.equal(calls[0].duplicate.isError, true, 'duplicate dispatch is blocked')
      assert.equal(calls[0].legacyDuplicate.isError, true, 'legacy sanitized dispatch is blocked')
      assert.equal(calls[0].staleRead.isError, true, 'late result invalidates report')
      assert.equal(calls[0].staleReview.isError, true, 'late result cannot receive prior review')
      assert.equal(tStore.get(lateBefore.id).deliveryHandoff.state, 'quarantined')
      assert.equal(tStore.get(pending.id).deliveryHandoff.state, 'pending_review')
      const firstRun = tStore.get(first.task.id).runId
      const second = transferTo(tStore.get(first.task.id), 'L2')
      assert.equal(second.ok, true, JSON.stringify(second))
      assert.equal(tStore.get(pending.id).deliveryHandoff.ownerTaskId, second.task.id)
      assert.equal(tStore.get(lateAfter.id).deliveryHandoff.state, 'quarantined')
      assert.notEqual(tStore.get(pending.id).delegateOwnerRunId, firstRun)
      assert.equal(new TaskStore(tDir, { recoverRunning: false }).get(pending.id).deliveryHandoff.ownerTaskId, second.task.id, 'handoff persists across reopen')
      await runTask(second.task)
      assert.equal(calls[1].reviewed.isError, false, JSON.stringify(calls[1].reviewed.payload))
      assert.equal(calls[1].ambiguousReviewed.isError, false)
      assert.equal(tStore.get(ambiguous.id).deliveryHandoff.state, 'approved', 'unknown workspace remains unresolved')
      assert.equal(calls[1].repeated.isError, true, 'a delivery cannot be reviewed twice')
      assert.equal(calls[1].after.activeReports.find(r => r.childTaskId === pending.id)?.reviewable, false, 'reviewed delivery leaves the MCP review window')
      const child = tStore.get(pending.id)
      assert.equal(child.deliveryHandoff.state, 'accepted')
      assert.equal(child.deliveryHandoff.ownerRunId, tStore.get(second.task.id).runId)
      assert.equal(child.deliveryReview.verdict, 'pass')
      assert.equal(child.parentTaskId, source.id)
      assert.equal(child.runId, 'child-pending')
      assert.equal(tStore.list().filter(t => t.parentTaskId === second.task.id).length, 0, 'old worker is not restarted or duplicated')
      const third = transferTo(tStore.get(second.task.id), 'L3')
      assert.equal(third.ok, true)
      assert.equal(tStore.get(pending.id).deliveryHandoff.state, 'accepted', 'accepted no-Git report is not replayed')
      const deliveryHelpers = await load('src/main/delivery-handoff.ts', 'delivery-helpers')
      assert.equal(deliveryHelpers.isUnresolvedTransferredDelivery(tStore.get(pending.id)), false)
      tStore.update(pending.id, { gitDiff: 'late file evidence' })
      assert.equal(deliveryHelpers.isUnresolvedTransferredDelivery(tStore.get(pending.id)), true, 'late evidence protects an accepted report')
    } finally {
      if (runner) await runner.shutdown()
      fs.rmSync(tDir, { recursive: true, force: true })
    }
  }

  // Prompt transport uses the same delivered-version review gate.
  {
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-prompt-'))
    let runner
    try {
      const tStore = new TaskStore(tDir)
      const service = new TaskService({ store: tStore })
      const source = tStore.create({ title: 'source', prompt: 'work', workdir: '', backend: 'old', agentId: 'old', issueId: 'iss_prompt_delivery' })
      tStore.update(source.id, { status: 'done', runId: 'old-prompt-run', endedAt: Date.now() })
      const child = tStore.create({ title: 'old child', prompt: 'work item', workdir: '', backend: 'worker', agentId: 'W', parentTaskId: source.id, delegateSourceRunId: 'old-prompt-run' })
      tStore.update(child.id, { status: 'done', runId: 'old-child-run', result: 'prompt transport full report', endedAt: Date.now() })
      const next = transfer.resolveTransferTask(tStore, {
        sourceTaskId: source.id, issueId: 'iss_prompt_delivery', expectedRunId: 'old-prompt-run', title: 'new', prompt: 'continue', workdir: '',
        agentId: 'L', backend: 'promptfake', handoff: '',
        transfer: { fromTaskId: source.id, fromBackend: 'old', toBackend: 'promptfake', toAgentId: 'L', transferredAt: Date.now() }
      })
      assert.equal(next.ok, true)
      let feedback = ''
      const backend = { id: 'promptfake', label: 'Prompt', supportsResume: true, delegationTransport: 'prompt',
        async probe() { return { ok: true } },
        async start({ events, turn }) {
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'continue' }, turn); events.onTurnEnd({ ok: true, response: 'continue' }, turn) })
          return { sessionId: 'prompt-session', turnScoped: true,
            async send(content, nextTurn) {
              feedback = content
              const response = '<review of="#2" verdict="pass" note="checked"/>'
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: response }, nextTurn); events.onTurnEnd({ ok: true, response }, nextTurn) })
            }, async stop() {}, async close() {} }
        }
      }
      runner = new TaskRunner(tStore, new Map([['promptfake', backend]]), () => ({ concurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 0 }))
      runner.attachTeam(() => [{ id: 'L', name: 'Leader', role: '领队', backend: 'promptfake', subordinates: ['W'] }, { id: 'W', name: 'Worker', role: '工程师', backend: 'worker' }])
      runner.attachTaskCreator(service)
      runner.attachIssueOps({ reviewStatus: () => {} })
      runner.enqueue(next.task)
      const until = Date.now() + 15_000
      while (Date.now() < until && !['done', 'failed', 'cancelled'].includes(tStore.get(next.task.id)?.status)) await new Promise(r => setTimeout(r, 25))
      assert.equal(tStore.get(next.task.id)?.status, 'done', tStore.get(next.task.id)?.error)
      assert.match(feedback, /prompt transport full report/)
      assert.equal(tStore.get(child.id).deliveryHandoff.state, 'accepted')
      assert.equal(tStore.get(child.id).deliveryReview.verdict, 'pass')
    } finally {
      if (runner) await runner.shutdown()
      fs.rmSync(tDir, { recursive: true, force: true })
    }
  }

  // Real Git integration: pending delivery is gated, pass applies exactly once.
  {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-git-'))
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-git-store-'))
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-child-tree-'))
    const tree2 = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-partial-tree-'))
    const tree3 = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-drift-tree-'))
    const tree4 = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-manual-tree-'))
    const tree5 = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-dirty-tree-'))
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...process.env,
      GIT_AUTHOR_EMAIL: 'smoke@example.invalid', GIT_COMMITTER_EMAIL: 'smoke@example.invalid', GIT_AUTHOR_NAME: 'Smoke', GIT_COMMITTER_NAME: 'Smoke' } }).trim()
    try {
      const [auto, { createExecutionOwner }, { decideChildReview }, { applyDelivery }] = await Promise.all([
        load('src/main/auto-merge.ts', 'delivery-auto-merge'), load('src/main/persistence.ts', 'delivery-persistence'), load('src/main/child-review.ts', 'delivery-child-review'), load('src/main/git-ui/delivery-apply.ts', 'delivery-apply')
      ])
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'user.email', 'smoke@example.invalid')
      git(repo, 'config', 'user.name', 'Smoke')
      fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
      git(repo, 'add', 'base.txt')
      git(repo, 'commit', '-qm', 'base')
      const base = git(repo, 'rev-parse', 'HEAD')
      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/delivery-test', tree)
      fs.writeFileSync(path.join(tree, 'delivery.txt'), 'once\n')
      git(tree, 'add', 'delivery.txt')
      git(tree, 'commit', '-qm', 'delivery')
      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/delivery-partial', tree2)
      fs.writeFileSync(path.join(tree2, 'partial.txt'), 'partial\n')
      git(tree2, 'add', 'partial.txt')
      git(tree2, 'commit', '-qm', 'partial')
      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/delivery-drift', tree3)
      fs.writeFileSync(path.join(tree3, 'drift.txt'), 'original\n')
      git(tree3, 'add', 'drift.txt')
      git(tree3, 'commit', '-qm', 'original')
      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/delivery-manual', tree4)
      fs.writeFileSync(path.join(tree4, 'manual-a.txt'), 'manual a\n')
      fs.writeFileSync(path.join(tree4, 'manual-b.txt'), 'manual b\n')
      git(tree4, 'add', 'manual-a.txt', 'manual-b.txt')
      git(tree4, 'commit', '-qm', 'manual')
      const manualHead = git(tree4, 'rev-parse', 'HEAD')
      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/delivery-dirty', tree5)
      fs.writeFileSync(path.join(tree5, 'dirty-source.txt'), 'committed\n')
      git(tree5, 'add', 'dirty-source.txt')
      git(tree5, 'commit', '-qm', 'dirty source')
      const tStore = new TaskStore(dataDir)
      const source = tStore.create({ title: 'source', prompt: 'work', workdir: repo, backend: 'old', issueId: 'iss_git_delivery' })
      tStore.update(source.id, { status: 'done', runId: 'old-git-run', endedAt: Date.now(),
        integration: { mode: 'fallback_conflict', branch: 'agentdeck/task-old', targetBranch: 'main', pendingBranches: ['agentdeck/unresolved'], retryHeads: { 'agentdeck/unresolved': base } } })
      const child = tStore.create({ title: 'git child', prompt: 'git work', workdir: tree, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-git-run' })
      tStore.update(child.id, { status: 'done', runId: 'child-git-run', result: 'git delivery', endedAt: Date.now(),
        worktree: { ownerTaskId: child.id, repoDir: repo, path: tree, branch: 'agentdeck/delivery-test', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' } })
      const partial = tStore.create({ title: 'partial child', prompt: 'partial work', workdir: tree2, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-git-run' })
      tStore.update(partial.id, { status: 'done', runId: 'child-partial-run', result: 'partial delivery', endedAt: Date.now(),
        integration: { mode: 'fallback_dirty', pendingBranches: ['agentdeck/missing-nested'] },
        worktree: { ownerTaskId: partial.id, repoDir: repo, path: tree2, branch: 'agentdeck/delivery-partial', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' } })
      const drift = tStore.create({ title: 'drift child', prompt: 'drift work', workdir: tree3, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-git-run' })
      tStore.update(drift.id, { status: 'done', runId: 'child-drift-run', result: 'original report', endedAt: Date.now(),
        worktree: { ownerTaskId: drift.id, repoDir: repo, path: tree3, branch: 'agentdeck/delivery-drift', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' } })
      const manual = tStore.create({ title: 'manual child', prompt: 'manual work', workdir: tree4, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-git-run' })
      tStore.update(manual.id, { status: 'done', runId: 'child-manual-run', result: 'manual report', endedAt: Date.now(),
        worktree: { ownerTaskId: manual.id, repoDir: repo, path: tree4, branch: 'agentdeck/delivery-manual', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' } })
      const dirty = tStore.create({ title: 'dirty child', prompt: 'dirty work', workdir: tree5, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-git-run' })
      tStore.update(dirty.id, { status: 'done', runId: 'child-dirty-run', result: 'dirty report', endedAt: Date.now(),
        worktree: { ownerTaskId: dirty.id, repoDir: repo, path: tree5, branch: 'agentdeck/delivery-dirty', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' } })
      const xfer = transfer.resolveTransferTask(tStore, { sourceTaskId: source.id, issueId: 'iss_git_delivery', expectedRunId: 'old-git-run',
        title: 'next', prompt: 'continue', workdir: repo, agentId: 'new', backend: 'new', handoff: '',
        transfer: { fromTaskId: source.id, fromBackend: 'old', toBackend: 'new', toAgentId: 'new', transferredAt: Date.now() } })
      assert.equal(xfer.ok, true)
      assert.deepEqual(xfer.task.integration.pendingBranches, ['agentdeck/unresolved'])
      assert.equal(xfer.task.deliveryIntegrationNeedsReview, true)
      const ports = { store: tStore, note() {}, pushTask() {} }
      const staleMerge = await auto.mergeTaskIntegrationToBase(ports, source.id)
      assert.equal(staleMerge.ok, false)
      assert.match(staleMerge.error, /已转接/)
      const autoRetry = await auto.mergeTaskIntegrationToBase(ports, xfer.task.id, { auto: { branches: ['agentdeck/unresolved'] } })
      assert.equal(autoRetry.ok, false)
      assert.match(autoRetry.error, /重新核对/)
      const owner = createExecutionOwner()
      const claimed = tStore.claimRun(xfer.task.id, { status: 'queued' }, 'new-git-run', owner)
      assert.ok(claimed)
      assert.equal(tStore.get(drift.id).deliveryHandoff.sourceHead, git(tree3, 'rev-parse', 'HEAD'))
      fs.writeFileSync(path.join(tree3, 'drift.txt'), 'changed after transfer\n')
      git(tree3, 'add', 'drift.txt')
      git(tree3, 'commit', '-qm', 'late change')
      const staleSourceReview = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: drift.id, seq: 3, verdict: 'pass', expected: { status: 'done', runId: 'child-drift-run', delegateOwnerRunId: 'new-git-run' } })
      assert.equal(staleSourceReview.ok, false, 'changed source commit cannot be reviewed')
      const manualReview = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: manual.id, seq: 4, verdict: 'pass', expected: { status: 'done', runId: 'child-manual-run', delegateOwnerRunId: 'new-git-run' } })
      assert.equal(manualReview.ok, true)
      const manualPorts = { store: tStore, issueStore: { get() {} }, runner: {}, output: { record() {}, async backup(_root, _kind, patch) { const file = path.join(dataDir, 'backup.patch'); fs.writeFileSync(file, patch); return file } } }
      const manualCtx = { repoDir: repo, gitDir: path.join(repo, '.git') }
      const applyFile = file => applyDelivery(manualPorts, manualCtx, { taskId: manual.id, dir: repo, branch: 'agentdeck/delivery-manual', mode: 'merge', files: [file], expectedBaseSha: base, expectedSnapshotSha: manualHead })
      const activeManual = await applyFile('manual-a.txt')
      assert.equal(activeManual.ok, false, 'manual apply waits for the owner run to stop')
      const leaderExpected = { status: 'running', runId: 'new-git-run', executionOwner: claimed.executionOwner }
      const childExpected = { status: 'done', runId: 'child-git-run', delegateOwnerRunId: 'new-git-run' }
      const tracker = new auto.RunBaseMergeTracker(xfer.task.id, 'new-git-run')
      const input = { leaderTaskId: xfer.task.id, childId: child.id, seq: 1, expectedLeader: leaderExpected, expectedChild: childExpected, isActive: () => tStore.matches(xfer.task.id, leaderExpected) }
      fs.writeFileSync(path.join(tree5, 'late-untracked.txt'), 'preserve\n')
      const dirtyReview = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: dirty.id, seq: 5, verdict: 'pass', expected: { status: 'done', runId: 'child-dirty-run', delegateOwnerRunId: 'new-git-run' } })
      assert.equal(dirtyReview.ok, true)
      const dirtyMerge = await auto.mergeChildToBase(ports, tracker, { ...input, childId: dirty.id, seq: 5, expectedChild: dirtyReview.expected })
      assert.equal(dirtyMerge.status, 'failed', 'uncommitted source work is not silently ignored')
      assert.equal(tStore.get(dirty.id).deliveryHandoff.state, 'quarantined')
      assert.equal(fs.readFileSync(path.join(tree5, 'late-untracked.txt'), 'utf8'), 'preserve\n')
      assert.equal(fs.existsSync(path.join(repo, 'dirty-source.txt')), false)
      const blocked = await auto.mergeChildToBase(ports, tracker, input)
      assert.equal(blocked.status, 'failed')
      assert.equal(fs.existsSync(path.join(repo, 'delivery.txt')), false)
      const review = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: child.id, seq: 1, verdict: 'pass', expected: childExpected })
      assert.equal(review.ok, true)
      input.expectedChild = review.expected
      assert.equal(tStore.get(child.id).deliveryHandoff.targetHead, base)
      const reviewedTarget = git(repo, 'branch', '--show-current')
      git(repo, 'switch', '-qc', 'different-target')
      const staleTarget = await auto.mergeChildToBase(ports, new auto.RunBaseMergeTracker(xfer.task.id, 'new-git-run'), input)
      assert.equal(staleTarget.status, 'failed')
      assert.match(staleTarget.message, /基线/)
      assert.equal(fs.existsSync(path.join(repo, 'delivery.txt')), false, 'changed review target refuses writes')
      git(repo, 'switch', '-q', reviewedTarget)
      const applied = await auto.mergeChildToBase(ports, tracker, input)
      assert.equal(applied.status, 'merged', JSON.stringify(applied))
      assert.equal(fs.readFileSync(path.join(repo, 'delivery.txt'), 'utf8'), 'once\n')
      assert.equal(tStore.get(child.id).deliveryHandoff.state, 'merged')
      const replay = await auto.mergeChildToBase(ports, tracker, input)
      assert.equal(replay.status, 'failed')
      assert.equal(fs.readFileSync(path.join(repo, 'delivery.txt'), 'utf8'), 'once\n')
      const partialExpected = { status: 'done', runId: 'child-partial-run', delegateOwnerRunId: 'new-git-run' }
      const partialReview = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: partial.id, seq: 2, verdict: 'pass', expected: partialExpected })
      assert.equal(partialReview.ok, true)
      const partialInput = { ...input, childId: partial.id, seq: 2, expectedChild: partialReview.expected }
      const partialResult = await auto.mergeChildToBase(ports, tracker, partialInput)
      assert.equal(partialResult.status, 'failed')
      assert.equal(fs.readFileSync(path.join(repo, 'partial.txt'), 'utf8'), 'partial\n')
      assert.equal(tStore.get(partial.id).deliveryHandoff.state, 'quarantined')
      assert.equal((await auto.mergeChildToBase(ports, tracker, partialInput)).status, 'failed', 'partial application cannot be replayed')
      assert.equal(tStore.get(xfer.task.id).deliveryIntegrationNeedsReview, true)
      tStore.update(xfer.task.id, { status: 'done', endedAt: Date.now() })
      const racingPorts = { ...manualPorts, output: { ...manualPorts.output, async backup(root, kind, patch) {
        tStore.update(manual.id, { result: 'late result during apply' })
        return manualPorts.output.backup(root, kind, patch)
      } } }
      const racedApply = await applyDelivery(racingPorts, manualCtx, { taskId: manual.id, dir: repo, branch: 'agentdeck/delivery-manual', mode: 'merge', files: ['manual-a.txt'], expectedBaseSha: base, expectedSnapshotSha: manualHead })
      assert.equal(racedApply.ok, false, 'late delivery version blocks file application')
      assert.equal(fs.existsSync(path.join(repo, 'manual-a.txt')), false)
      tStore.update(manual.id, { result: 'manual report' })
      const firstFile = await applyFile('manual-a.txt')
      assert.equal(firstFile.ok, true, JSON.stringify(firstFile))
      assert.equal(fs.readFileSync(path.join(repo, 'manual-a.txt'), 'utf8'), 'manual a\n')
      assert.equal(tStore.get(manual.id).deliveryHandoff.state, 'quarantined')
      const ended = tStore.get(xfer.task.id)
      const again = transfer.resolveTransferTask(tStore, { sourceTaskId: ended.id, issueId: 'iss_git_delivery', expectedRunId: ended.runId, expectedExecutionOwner: ended.executionOwner,
        title: 'next again', prompt: 'continue', workdir: repo, agentId: 'third', backend: 'new', handoff: '',
        transfer: { fromTaskId: ended.id, fromBackend: 'new', toBackend: 'new', toAgentId: 'third', transferredAt: Date.now() } })
      assert.equal(again.ok, true, JSON.stringify(again))
      tStore.update(again.task.id, { status: 'done', runId: 'third-run', endedAt: Date.now() })
      const secondFile = await applyFile('manual-b.txt')
      assert.equal(secondFile.ok, true, JSON.stringify(secondFile))
      assert.equal(fs.readFileSync(path.join(repo, 'manual-b.txt'), 'utf8'), 'manual b\n')
      const beforeReplay = fs.statSync(path.join(repo, 'manual-a.txt'), { bigint: true }).mtimeNs
      const againFirst = await applyFile('manual-a.txt')
      assert.equal(againFirst.ok, true, JSON.stringify(againFirst))
      assert.equal(fs.statSync(path.join(repo, 'manual-a.txt'), { bigint: true }).mtimeNs, beforeReplay, 'manual replay does not rewrite an applied file')
      assert.equal(tStore.get(child.id).deliveryHandoff.state, 'merged')
      assert.equal(tStore.get(partial.id).deliveryHandoff.state, 'quarantined')
      const late = decideChildReview({ store: tStore, leaderTaskId: xfer.task.id, runId: 'new-git-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: partial.id, seq: 2, verdict: 'pass', expected: partialExpected })
      assert.equal(late.ok, false, 'late prior leader review is refused')
    } finally {
      fs.rmSync(tree5, { recursive: true, force: true })
      fs.rmSync(tree4, { recursive: true, force: true })
      fs.rmSync(tree3, { recursive: true, force: true })
      fs.rmSync(tree2, { recursive: true, force: true })
      fs.rmSync(tree, { recursive: true, force: true })
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  }

  // 1. Transferred delivery approved in leader's first MCP turn merges at finalize (even with no subordinates).
  {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-first-turn-repo-'))
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-first-turn-store-'))
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-first-turn-child-'))
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
        GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
        GIT_AUTHOR_NAME: 'Smoke',
        GIT_COMMITTER_NAME: 'Smoke'
      }
    }).trim()
    let runner
    try {
      const [auto, deliveryHelpers] = await Promise.all([
        load('src/main/auto-merge.ts', 'delivery-s1-auto-merge'),
        load('src/main/delivery-handoff.ts', 'delivery-s1-handoff')
      ])
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'user.email', 'smoke@example.invalid')
      git(repo, 'config', 'user.name', 'Smoke')
      git(repo, 'config', 'core.autocrlf', 'false')
      fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
      git(repo, 'add', 'base.txt')
      git(repo, 'commit', '-qm', 'base')
      const base = git(repo, 'rev-parse', 'HEAD')

      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/xfer-first-turn', tree)
      fs.writeFileSync(path.join(tree, 'base.txt'), 'base\nchild-once\n')
      fs.writeFileSync(path.join(tree, 'once.txt'), 'once\n')
      git(tree, 'add', 'base.txt', 'once.txt')
      git(tree, 'commit', '-qm', 'child delivery once')

      const tStore = new TaskStore(dataDir)
      const service = new TaskService({ store: tStore })
      const source = tStore.create({ title: 'old leader', prompt: 'work', workdir: repo, backend: 'old', agentId: 'old', issueId: 'iss_delivery_s1' })
      tStore.update(source.id, { status: 'done', runId: 'old-s1-run', endedAt: Date.now() })
      const child = tStore.create({ title: 'worker delivery', prompt: 'deliver once', workdir: tree, backend: 'worker', agentId: 'W', parentTaskId: source.id, delegateSourceRunId: 'old-s1-run' })
      tStore.update(child.id, {
        status: 'done',
        runId: 'child-s1-run',
        result: 'added once.txt and updated base.txt',
        endedAt: Date.now(),
        worktree: { ownerTaskId: child.id, repoDir: repo, path: tree, branch: 'agentdeck/xfer-first-turn', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' }
      })

      const xfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: source.id,
        issueId: 'iss_delivery_s1',
        expectedRunId: 'old-s1-run',
        title: 'successor no subs',
        prompt: 'review and finish',
        workdir: repo,
        agentId: 'L_solo',
        backend: 'mcpfake',
        handoff: '',
        transfer: { fromTaskId: source.id, fromBackend: 'old', toBackend: 'mcpfake', toAgentId: 'L_solo', transferredAt: Date.now() }
      })
      assert.equal(xfer.ok, true, JSON.stringify(xfer))

      async function callMcp(endpoint, name, args = {}) {
        const response = await fetch(endpoint.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
        })
        const body = await response.json()
        return { isError: body.result?.isError === true, payload: JSON.parse(body.result.content[0].text) }
      }

      let reviewedRes
      const backend = {
        id: 'mcpfake',
        label: 'McpFake',
        supportsResume: true,
        systemPromptMode: 'native',
        delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ taskId, mcpEndpoint, events, turn }) {
          assert.ok(mcpEndpoint.toolNames.includes('agentdeck_submit_review'), 'leader without subordinates still exposes agentdeck_submit_review')
          assert.equal(mcpEndpoint.toolNames.includes('agentdeck_dispatch_worker'), false, 'leader without subordinates has no dispatch tool')
          const ctx = await callMcp(mcpEndpoint, 'agentdeck_context')
          const item = ctx.payload.activeReports.find((r) => r.childTaskId === child.id)
          assert.ok(item?.reviewable, 'transferred delivery is reviewable on first turn')
          reviewedRes = await callMcp(mcpEndpoint, 'agentdeck_submit_review', { seq: item.seq, verdict: 'pass', note: 'first turn approved' })
          assert.equal(reviewedRes.isError, false, JSON.stringify(reviewedRes.payload))
          assert.equal(fs.existsSync(path.join(repo, 'once.txt')), false, 'submit_review only records verdict before finalize')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'approved in first turn' }, turn)
            events.onTurnEnd({ ok: true, response: 'approved in first turn' }, turn)
          })
          return {
            sessionId: `s-${taskId}`,
            turnScoped: true,
            async send(_content, nextTurn) {
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'done' }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
      }

      // Leader has no subordinates (subordinates: []).
      const team = [{ id: 'L_solo', name: 'SoloLeader', role: '领队', backend: 'mcpfake', subordinates: [] }]
      runner = new TaskRunner(tStore, new Map([['mcpfake', backend]]), () => ({
        concurrency: 1,
        mode: 'yolo',
        notify: false,
        maxRetryAttempts: 0,
        autoMergeToBase: true
      }))
      runner.attachTeam(() => team)
      runner.attachTaskCreator(service)
      runner.attachIssueOps({ reviewStatus: () => {} })
      runner.enqueue(xfer.task)

      const until = Date.now() + 15_000
      while (Date.now() < until && !['done', 'failed', 'cancelled'].includes(tStore.get(xfer.task.id)?.status)) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const doneLeader = tStore.get(xfer.task.id)
      assert.equal(doneLeader?.status, 'done', doneLeader?.error)
      assert.equal(reviewedRes?.payload?.pendingMerge, true)
      assert.equal(fs.readFileSync(path.join(repo, 'once.txt'), 'utf8'), 'once\n', 'transferred delivery applied to main workspace')
      assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'base\nchild-once\n', 'modified file content applied once')
      const mergedChild = tStore.get(child.id)
      assert.equal(mergedChild.deliveryHandoff.state, 'merged', 'child deliveryHandoff.state must be merged')
      assert.equal(mergedChild.worktree?.mergedIntoBranch, 'main')
      assert.equal(doneLeader.integration?.mode, 'merged_to_base')
      assert.equal(doneLeader.integration?.pendingBranches, undefined)
      assert.equal(deliveryHelpers.isUnresolvedTransferredDelivery(mergedChild), false)

      // Content is applied only once (subsequent mergeTaskIntegrationToBase / transfer cannot reapply).
      const replayOnce = await auto.mergeTaskIntegrationToBase({ store: tStore, note() {}, pushTask() {} }, xfer.task.id)
      assert.equal(replayOnce.ok, false)
      assert.equal(fs.readFileSync(path.join(repo, 'base.txt'), 'utf8'), 'base\nchild-once\n')
      const secondXfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: doneLeader.id,
        issueId: 'iss_delivery_s1',
        expectedRunId: doneLeader.runId,
        expectedExecutionOwner: doneLeader.executionOwner,
        title: 'after merged',
        prompt: 'check',
        workdir: repo,
        agentId: 'L_solo',
        backend: 'mcpfake',
        handoff: '',
        transfer: { fromTaskId: doneLeader.id, fromBackend: 'mcpfake', toBackend: 'mcpfake', toAgentId: 'L_solo', transferredAt: Date.now() }
      })
      assert.equal(secondXfer.ok, true)
      assert.equal(tStore.get(child.id).deliveryHandoff.state, 'merged', 'merged transfer stays merged on subsequent transfer')
    } finally {
      if (runner) await runner.shutdown()
      fs.rmSync(tree, { recursive: true, force: true })
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  }

  // 2. Managed integration worktree consecutive merges with same RunBaseMergeTracker + external commit rejection.
  {
    const [auto, deliveryMerge, { createExecutionOwner }, { decideChildReview }] = await Promise.all([
      load('src/main/auto-merge.ts', 'delivery-s2-auto-merge'),
      load('src/main/delivery-merge.ts', 'delivery-s2-delivery-merge'),
      load('src/main/persistence.ts', 'delivery-s2-persistence'),
      load('src/main/child-review.ts', 'delivery-s2-child-review')
    ])
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
        GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
        GIT_AUTHOR_NAME: 'Smoke',
        GIT_COMMITTER_NAME: 'Smoke'
      }
    }).trim()

    const setupManagedFixture = async (suffix) => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), `delivery-managed-repo-${suffix}-`))
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `delivery-managed-store-${suffix}-`))
      const tree1 = fs.mkdtempSync(path.join(os.tmpdir(), `delivery-managed-c1-${suffix}-`))
      const tree2 = fs.mkdtempSync(path.join(os.tmpdir(), `delivery-managed-c2-${suffix}-`))
      const tree3 = fs.mkdtempSync(path.join(os.tmpdir(), `delivery-managed-c3-${suffix}-`))
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'user.email', 'smoke@example.invalid')
      git(repo, 'config', 'user.name', 'Smoke')
      git(repo, 'config', 'core.autocrlf', 'false')
      fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n')
      git(repo, 'add', 'base.txt')
      git(repo, 'commit', '-qm', 'base')
      const base = git(repo, 'rev-parse', 'HEAD')

      const tStore = new TaskStore(dataDir)
      const source = tStore.create({ title: `source-${suffix}`, prompt: 'work', workdir: repo, backend: 'old', issueId: `iss_managed_${suffix}` })
      const integBranch = `agentdeck/task-${source.id}`
      git(repo, 'branch', integBranch, 'main')
      const integWt = await gitMod.createWorktreeAtBranch(repo, `task-${source.id}-integrated`, integBranch, source.id)
      assert.ok(integWt, 'managed integration worktree created')
      const repoDir = integWt.metadata.repoDir
      tStore.update(source.id, {
        status: 'done',
        runId: `old-run-${suffix}`,
        endedAt: Date.now(),
        workdir: integWt.path,
        worktree: integWt.metadata,
        integration: { branch: integBranch, targetBranch: 'main', mode: 'integration_branch', runId: `old-run-${suffix}` }
      })

      const makeChild = (idx, wtDir, file, content) => {
        const br = `agentdeck/managed-${suffix}-${idx}`
        git(repo, 'worktree', 'add', '-q', '-b', br, wtDir, base)
        fs.writeFileSync(path.join(wtDir, file), content)
        git(wtDir, 'add', file)
        git(wtDir, 'commit', '-qm', `commit ${file}`)
        const c = tStore.create({ title: `child-${idx}`, prompt: `work ${idx}`, workdir: wtDir, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: `old-run-${suffix}` })
        return tStore.update(c.id, {
          status: 'done',
          runId: `child-run-${suffix}-${idx}`,
          result: `done ${file}`,
          endedAt: Date.now(),
          worktree: { ownerTaskId: c.id, repoDir, path: wtDir, branch: br, baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' }
        })
      }
      const c1 = makeChild(1, tree1, 'part1.txt', 'part1\n')
      const c2 = makeChild(2, tree2, 'part2.txt', 'part2\n')
      const c3 = makeChild(3, tree3, 'part3.txt', 'part3\n')

      const xfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: source.id,
        issueId: `iss_managed_${suffix}`,
        expectedRunId: `old-run-${suffix}`,
        title: `next-${suffix}`,
        prompt: 'continue',
        workdir: integWt.path,
        agentId: 'new',
        backend: 'new',
        handoff: '',
        transfer: { fromTaskId: source.id, fromBackend: 'old', toBackend: 'new', toAgentId: 'new', transferredAt: Date.now() }
      })
      assert.equal(xfer.ok, true, JSON.stringify(xfer))
      assert.equal(xfer.task.worktree?.branch, integBranch)
      assert.equal(xfer.task.worktree?.ownerTaskId, source.id)
      assert.equal(xfer.task.worktree?.generationId, integWt.metadata.generationId)

      const owner = createExecutionOwner()
      const claimed = tStore.claimRun(xfer.task.id, { status: 'queued' }, `new-run-${suffix}`, owner)
      assert.ok(claimed)
      const leaderExpected = { status: 'running', runId: `new-run-${suffix}`, executionOwner: claimed.executionOwner }
      const isActive = () => tStore.matches(xfer.task.id, leaderExpected)
      const reviewChild = (child, seq) => {
        const res = decideChildReview(
          { store: tStore, leaderTaskId: xfer.task.id, runId: `new-run-${suffix}`, mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
          { childId: child.id, seq, verdict: 'pass', expected: { status: 'done', runId: child.runId, delegateOwnerRunId: `new-run-${suffix}` } }
        )
        assert.equal(res.ok, true, JSON.stringify(res))
        return res
      }
      const r1 = reviewChild(c1, 1)
      const r2 = reviewChild(c2, 2)
      assert.equal(tStore.get(c1.id).deliveryHandoff.targetBranch, integBranch)
      assert.equal(tStore.get(c1.id).deliveryHandoff.targetHead, base)
      assert.equal(tStore.get(c2.id).deliveryHandoff.targetHead, base)

      const tracker = new auto.RunBaseMergeTracker(xfer.task.id, `new-run-${suffix}`)
      const ports = { store: tStore, note() {}, pushTask() {} }
      return {
        repo, dataDir, tree1, tree2, integWt, integBranch, base, tStore, c1, c2, c3, r1, r2, reviewChild, xfer, leaderExpected, isActive, tracker, ports,
        cleanup() {
          fs.rmSync(tree3, { recursive: true, force: true })
          fs.rmSync(tree2, { recursive: true, force: true })
          fs.rmSync(tree1, { recursive: true, force: true })
          fs.rmSync(repo, { recursive: true, force: true })
          fs.rmSync(dataDir, { recursive: true, force: true })
        }
      }
    }

    // 2a. Positive: two deliveries reviewed at the same targetHead merge sequentially via one RunBaseMergeTracker.
    const pos = await setupManagedFixture('pos')
    try {
      const results = await deliveryMerge.mergeDeliveries(pos.ports, pos.tracker, {
        leaderTaskId: pos.xfer.task.id,
        expectedLeader: pos.leaderExpected,
        isActive: pos.isActive,
        items: [
          { childId: pos.c1.id, seq: 1, expectedChild: pos.r1.expected },
          { childId: pos.c2.id, seq: 2, expectedChild: pos.r2.expected }
        ]
      })
      assert.equal(results.length, 2)
      assert.equal(results[0].outcome.status, 'merged', JSON.stringify(results[0]))
      assert.equal(results[1].outcome.status, 'merged', JSON.stringify(results[1]))
      assert.equal(pos.tracker.ownTargets.has(pos.base), true, 'tracker records prior target head in ownTargets')
      assert.equal(pos.tracker.targetHead, git(pos.integWt.path, 'rev-parse', 'HEAD'), 'tracker targetHead tracks latest managed head')
      assert.notEqual(git(pos.integWt.path, 'rev-parse', 'HEAD'), pos.base)
      assert.equal(fs.readFileSync(path.join(pos.integWt.path, 'part1.txt'), 'utf8'), 'part1\n')
      assert.equal(fs.readFileSync(path.join(pos.integWt.path, 'part2.txt'), 'utf8'), 'part2\n')
      assert.equal(git(pos.integWt.path, 'show', 'HEAD:part1.txt'), 'part1')
      assert.equal(git(pos.integWt.path, 'show', 'HEAD:part2.txt'), 'part2')
      assert.equal(pos.tStore.get(pos.c1.id).deliveryHandoff.state, 'merged')
      assert.equal(pos.tStore.get(pos.c2.id).deliveryHandoff.state, 'merged')
    } finally {
      gitMod.clearWorktreePool()
      pos.cleanup()
    }

    // 2b. Counter-example: an external commit on the target branch between the two merges rejects the second delivery.
    const neg = await setupManagedFixture('neg')
    try {
      const first = await deliveryMerge.mergeDeliveries(neg.ports, neg.tracker, {
        leaderTaskId: neg.xfer.task.id,
        expectedLeader: neg.leaderExpected,
        isActive: neg.isActive,
        items: [{ childId: neg.c1.id, seq: 1, expectedChild: neg.r1.expected }]
      })
      assert.equal(first[0].outcome.status, 'merged', JSON.stringify(first[0]))
      fs.writeFileSync(path.join(neg.integWt.path, 'external.txt'), 'external\n')
      git(neg.integWt.path, 'add', 'external.txt')
      git(neg.integWt.path, 'commit', '-qm', 'external commit')

      const second = await deliveryMerge.mergeDeliveries(neg.ports, neg.tracker, {
        leaderTaskId: neg.xfer.task.id,
        expectedLeader: neg.leaderExpected,
        isActive: neg.isActive,
        items: [{ childId: neg.c2.id, seq: 2, expectedChild: neg.r2.expected }]
      })
      assert.equal(second[0].outcome.status, 'failed', JSON.stringify(second[0]))
      assert.match(second[0].outcome.message, /基线/, 'external target advance must report changed baseline')
      assert.equal(fs.existsSync(path.join(neg.integWt.path, 'part2.txt')), false, 'rejected delivery must not write to worktree')
      assert.equal(fs.readFileSync(path.join(neg.integWt.path, 'external.txt'), 'utf8'), 'external\n')
      assert.equal(neg.tStore.get(neg.c2.id).deliveryHandoff.state, 'approved')
    } finally {
      gitMod.clearWorktreePool()
      neg.cleanup()
    }

    // 2c. An own merge after an external commit must not vouch for baselines reviewed before that commit.
    const mixed = await setupManagedFixture('mixed')
    const mergeOne = (child, seq, expectedChild) => deliveryMerge.mergeDeliveries(mixed.ports, mixed.tracker, {
      leaderTaskId: mixed.xfer.task.id, expectedLeader: mixed.leaderExpected, isActive: mixed.isActive, items: [{ childId: child.id, seq, expectedChild }]
    })
    const gitAt = (...args) => execFileSync('git', ['-C', mixed.integWt.path, '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args], { encoding: 'utf8' }).trim()
    try {
      assert.equal((await mergeOne(mixed.c1, 1, mixed.r1.expected))[0].outcome.status, 'merged')
      fs.writeFileSync(path.join(mixed.integWt.path, 'external.txt'), 'external\n')
      gitAt('add', 'external.txt')
      gitAt('commit', '-qm', 'external commit')
      const third = await mergeOne(mixed.c3, 3, mixed.reviewChild(mixed.c3, 3).expected)
      assert.equal(third[0].outcome.status, 'merged', JSON.stringify(third[0]))
      const second = await mergeOne(mixed.c2, 2, mixed.r2.expected)
      assert.equal(second[0].outcome.status, 'failed', 'a baseline from before the external commit stays rejected')
      assert.match(second[0].outcome.message, /基线/)
      assert.equal(fs.existsSync(path.join(mixed.integWt.path, 'part2.txt')), false)
    } finally {
      gitMod.clearWorktreePool()
      mixed.cleanup()
    }
  }

  // 3. Fallback-dirty transferred delivery stops auto-retry across mergeDeliveries(items: []) and MergeQueue.run().
  {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-fallback-stop-repo-'))
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-fallback-stop-store-'))
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-fallback-stop-child-'))
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
        GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
        GIT_AUTHOR_NAME: 'Smoke',
        GIT_COMMITTER_NAME: 'Smoke'
      }
    }).trim()
    try {
      const [auto, deliveryMerge, { MergeQueue }, { createExecutionOwner }, { decideChildReview }] = await Promise.all([
        load('src/main/auto-merge.ts', 'delivery-s3-auto-merge'),
        load('src/main/delivery-merge.ts', 'delivery-s3-delivery-merge'),
        load('src/main/merge-queue.ts', 'delivery-s3-merge-queue'),
        load('src/main/persistence.ts', 'delivery-s3-persistence'),
        load('src/main/child-review.ts', 'delivery-s3-child-review')
      ])
      git(repo, 'init', '-q', '-b', 'main')
      git(repo, 'config', 'user.email', 'smoke@example.invalid')
      git(repo, 'config', 'user.name', 'Smoke')
      git(repo, 'config', 'core.autocrlf', 'false')
      fs.writeFileSync(path.join(repo, 'shared.txt'), 'base\n')
      git(repo, 'add', 'shared.txt')
      git(repo, 'commit', '-qm', 'base')
      const base = git(repo, 'rev-parse', 'HEAD')

      git(repo, 'worktree', 'add', '-q', '-b', 'agentdeck/xfer-dirty', tree)
      fs.writeFileSync(path.join(tree, 'shared.txt'), 'delivered\n')
      git(tree, 'add', 'shared.txt')
      git(tree, 'commit', '-qm', 'child change')

      const tStore = new TaskStore(dataDir)
      const source = tStore.create({ title: 'source', prompt: 'work', workdir: repo, backend: 'old', issueId: 'iss_delivery_s3' })
      tStore.update(source.id, { status: 'done', runId: 'old-s3-run', endedAt: Date.now() })
      const child = tStore.create({ title: 'dirty child', prompt: 'edit shared', workdir: tree, backend: 'worker', parentTaskId: source.id, delegateSourceRunId: 'old-s3-run' })
      tStore.update(child.id, {
        status: 'done',
        runId: 'child-s3-run',
        result: 'updated shared.txt',
        endedAt: Date.now(),
        worktree: { ownerTaskId: child.id, repoDir: repo, path: tree, branch: 'agentdeck/xfer-dirty', baseSha: base, createdAt: Date.now(), cleanupStatus: 'retained' }
      })

      const xfer = transfer.resolveTransferTask(tStore, {
        sourceTaskId: source.id,
        issueId: 'iss_delivery_s3',
        expectedRunId: 'old-s3-run',
        title: 'next',
        prompt: 'continue',
        workdir: repo,
        agentId: 'new',
        backend: 'new',
        handoff: '',
        transfer: { fromTaskId: source.id, fromBackend: 'old', toBackend: 'new', toAgentId: 'new', transferredAt: Date.now() }
      })
      assert.equal(xfer.ok, true, JSON.stringify(xfer))

      const owner = createExecutionOwner()
      const claimed = tStore.claimRun(xfer.task.id, { status: 'queued' }, 'new-s3-run', owner)
      assert.ok(claimed)
      const leaderExpected = { status: 'running', runId: 'new-s3-run', executionOwner: claimed.executionOwner }
      const isActive = () => tStore.matches(xfer.task.id, leaderExpected)

      const review = decideChildReview(
        { store: tStore, leaderTaskId: xfer.task.id, runId: 'new-s3-run', mergedBranch: () => undefined, recordBarrier() {}, applyReview() {}, emitAction() {} },
        { childId: child.id, seq: 1, verdict: 'pass', expected: { status: 'done', runId: 'child-s3-run', delegateOwnerRunId: 'new-s3-run' } }
      )
      assert.equal(review.ok, true, JSON.stringify(review))

      fs.writeFileSync(path.join(repo, 'shared.txt'), 'user uncommitted\n')
      const tracker = new auto.RunBaseMergeTracker(xfer.task.id, 'new-s3-run')
      const ports = { store: tStore, note() {}, pushTask() {} }
      const firstMerge = await deliveryMerge.mergeDeliveries(ports, tracker, {
        leaderTaskId: xfer.task.id,
        expectedLeader: leaderExpected,
        isActive,
        items: [{ childId: child.id, seq: 1, expectedChild: review.expected }]
      })
      assert.equal(firstMerge[0].outcome.status, 'fallback_dirty', JSON.stringify(firstMerge[0]))
      const integBranch = `agentdeck/task-${xfer.task.id}`
      const afterFallback = tStore.get(xfer.task.id)
      assert.equal(afterFallback.deliveryIntegrationNeedsReview, true, 'fallback on transferred delivery sets deliveryIntegrationNeedsReview')
      assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'user uncommitted\n', 'user uncommitted content preserved')
      assert.equal(afterFallback.integration?.mode, 'fallback_dirty')
      assert.equal(afterFallback.integration?.pendingBranches?.includes(integBranch), true)

      // Clean main workspace, then call mergeDeliveries(items: []) and run MergeQueue after leader finishes.
      git(repo, 'restore', 'shared.txt')
      assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'base\n')

      await deliveryMerge.mergeDeliveries(ports, tracker, {
        leaderTaskId: xfer.task.id,
        expectedLeader: leaderExpected,
        isActive,
        items: []
      })
      assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'base\n', 'mergeDeliveries(items: []) must not auto-retry fallback integration branch')
      assert.equal(tStore.get(xfer.task.id).integration?.pendingBranches?.includes(integBranch), true)
      assert.equal(tStore.get(xfer.task.id).deliveryIntegrationNeedsReview, true)

      tStore.update(xfer.task.id, { status: 'done', endedAt: Date.now() })
      const mergeCalls = []
      const queue = new MergeQueue({
        store: tStore,
        enabled: () => true,
        merge: (id, options) => {
          mergeCalls.push({ id, options })
          return auto.mergeTaskIntegrationToBase(ports, id, options)
        }
      })
      await queue.run()
      assert.equal(mergeCalls.length, 0, 'MergeQueue must skip leader with deliveryIntegrationNeedsReview=true')
      assert.equal(fs.readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'base\n', 'MergeQueue must not auto-merge after cleanup')
      assert.equal(tStore.get(xfer.task.id).deliveryIntegrationNeedsReview, true)
      assert.equal(tStore.get(xfer.task.id).integration?.pendingBranches?.includes(integBranch), true, 'source remains recorded in integration')
      assert.equal(tStore.get(child.id).deliveryHandoff.state, 'quarantined')
      assert.notEqual(git(repo, 'branch', '--list', integBranch), '', 'fallback integration branch remains present')
    } finally {
      fs.rmSync(tree, { recursive: true, force: true })
      fs.rmSync(repo, { recursive: true, force: true })
      fs.rmSync(dataDir, { recursive: true, force: true })
    }
  }

  console.log('issue transfer smoke passed')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

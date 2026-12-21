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

  console.log('issue transfer smoke passed')
} finally {
  fs.rmSync(dir, { recursive: true, force: true })
}

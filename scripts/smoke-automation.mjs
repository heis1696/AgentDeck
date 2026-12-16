import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-automation-store.cjs')
await build({ entryPoints: [path.join(root, 'src/main/automation-store.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { AutomationStore } = await import(pathToFileURL(outfile).href)
const store = new AutomationStore(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-auto-')))
const item = store.create({ name: 'Daily check', prompt: 'inspect', workdir: '', scheduleMinutes: 30, output: 'issue' })
const ok = (condition, label) => { console.log(`  ${condition ? '✓' : '✗'} ${label}`); if (!condition) process.exitCode = 1 }
ok(store.list().length === 1 && item.enabled, 'automation persists enabled')
store.markRun(item.id, 1000)
ok(store.get(item.id).lastRunAt === 1000 && store.get(item.id).nextRunAt === 1_801_000, 'run advances the next schedule')
store.update(item.id, { enabled: false })
ok(!store.get(item.id).enabled, 'automation can be paused')
store.remove(item.id)
ok(store.list().length === 0, 'automation can be deleted')

// ---------------------------------------------------------------------------
// v2 engine bundle
// ---------------------------------------------------------------------------
const engineOut = path.join(root, 'out', 'smoke-automation-engine.cjs')
await build({ entryPoints: [path.join(root, 'src/main/automation-engine.ts')], outfile: engineOut, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const engineModule = await import(pathToFileURL(engineOut).href)
const {
  AutomationEngine,
  computeNextRunAt,
  interpolatePlaybookPrompt,
  computeGitFingerprint,
  checkQuotaGuard,
  parsePatrolVerdict,
  appendPatrolVerdictInstruction
} = engineModule

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))
const tempDirWithFile = () => {
  const dir = tmp('agentdeck-auto-dir-')
  fs.writeFileSync(path.join(dir, 'note.txt'), 'hello')
  return dir
}

// ---- 旧数据迁移 + 更新重算 nextRunAt ----
{
  const dataDir = tmp('agentdeck-auto-migrate-')
  const autoDir = path.join(dataDir, 'automations')
  fs.mkdirSync(autoDir, { recursive: true })
  const legacy = [
    { id: 'auto_legacy_run_only', name: 'Legacy run only', prompt: 'p', workdir: '', scheduleMinutes: 15, output: 'run_only', enabled: true, createdAt: 1000, nextRunAt: 2000 },
    { id: 'auto_legacy_issue', name: 'Legacy issue', prompt: 'p', workdir: '', scheduleMinutes: 20, output: 'issue', enabled: true, createdAt: 900, nextRunAt: 2000 }
  ]
  fs.writeFileSync(path.join(autoDir, 'index.json'), JSON.stringify(legacy, null, 2))
  const migStore = new AutomationStore(dataDir)
  const runOnly = migStore.get('auto_legacy_run_only')
  const issue = migStore.get('auto_legacy_issue')
  ok(runOnly?.kind === 'patrol' && runOnly?.outputMode === 'log_only', 'legacy automation migrates kind=patrol outputMode=log_only')
  ok(issue?.kind === 'patrol' && issue?.outputMode === 'always_issue', 'legacy automation migrates outputMode=always_issue')
  const reloaded = new AutomationStore(dataDir)
  ok(reloaded.get('auto_legacy_run_only')?.outputMode === 'log_only', 'migration is persisted to index.json')

  const before = migStore.get('auto_legacy_issue')
  const beforeNext = before.nextRunAt
  migStore.update(before.id, { scheduleMinutes: 90 })
  const after = migStore.get(before.id)
  ok(typeof after.updatedAt === 'number' && after.nextRunAt !== beforeNext, 'update scheduleMinutes recomputes nextRunAt and updatedAt')
  ok(after.nextRunAt > Date.now() + 89 * 60_000, 'scheduleMinutes update advances next schedule')
  migStore.update(before.id, { schedule: { mode: 'daily', hour: 9, minute: 30 } })
  const dailyNext = new Date(migStore.get(before.id).nextRunAt)
  ok(dailyNext.getHours() === 9 && dailyNext.getMinutes() === 30 && dailyNext.getTime() > Date.now(), 'update schedule daily recomputes aligned nextRunAt')
  migStore.update(before.id, { enabled: false, nextRunAt: 1000 })
  const pausedNext = migStore.get(before.id).nextRunAt
  migStore.update(before.id, { enabled: true })
  ok(migStore.get(before.id).nextRunAt > Date.now() && migStore.get(before.id).nextRunAt !== pausedNext, 're-enable recomputes nextRunAt')
}

// ---- daily / weekdays / interval 计算 ----
{
  const monday = new Date(2026, 0, 5, 10, 0, 0).getTime()
  ok(computeNextRunAt({ mode: 'interval', minutes: 30 }, 30, 1000) === 1_801_000, 'interval nextRunAt uses minutes')
  ok(computeNextRunAt({ mode: 'daily', hour: 9, minute: 30 }, 60, monday) === new Date(2026, 0, 6, 9, 30, 0).getTime(), 'daily past time rolls to next day')
  ok(computeNextRunAt({ mode: 'daily', hour: 18, minute: 15 }, 60, monday) === new Date(2026, 0, 5, 18, 15, 0).getTime(), 'daily future time stays today')
  const friday = new Date(2026, 0, 9, 10, 0, 0).getTime()
  const weekendNext = computeNextRunAt({ mode: 'weekdays', hour: 9, minute: 0 }, 60, friday)
  ok(weekendNext === new Date(2026, 0, 12, 9, 0, 0).getTime(), 'weekdays skips Saturday/Sunday to Monday')
  const saturday = new Date(2026, 0, 10, 8, 0, 0).getTime()
  const fromSat = computeNextRunAt({ mode: 'weekdays', hour: 9, minute: 0 }, 60, saturday)
  const day = new Date(fromSat).getDay()
  ok(fromSat === new Date(2026, 0, 12, 9, 0, 0).getTime() && day !== 0 && day !== 6, 'weekdays from weekend lands on a workday')
}

// ---- runs jsonl 滚动保留 / 聚合 / 清理 ----
{
  const dataDir = tmp('agentdeck-auto-runs-')
  const runStore = new AutomationStore(dataDir)
  const a = runStore.create({ name: 'Runs A', prompt: 'p', workdir: '', scheduleMinutes: 30, output: 'issue' })
  const b = runStore.create({ name: 'Runs B', prompt: 'p', workdir: '', scheduleMinutes: 30, output: 'issue' })
  for (let i = 0; i < 60; i++) {
    runStore.appendRun({
      id: `run_${String(i).padStart(2, '0')}`,
      automationId: a.id,
      startedAt: 1000 + i * 10,
      status: 'ok',
      trigger: 'schedule',
      workdir: '',
      summary: `run ${i}`
    })
  }
  const runsA = runStore.listRuns(a.id, 100)
  ok(runsA.length === 50, 'runs jsonl keeps latest 50 records')
  ok(runsA[0].id === 'run_59' && runsA[runsA.length - 1].id === 'run_10', 'runs jsonl drops oldest records')
  const fileA = path.join(dataDir, 'automations', 'runs', `${a.id}.jsonl`)
  ok(fs.readFileSync(fileA, 'utf8').trim().split('\n').length === 50, 'runs jsonl file itself contains 50 lines')
  runStore.updateRun(a.id, 'run_59', { status: 'alert', summary: 'updated', finishedAt: 9999 })
  const updated = runStore.listRuns(a.id, 1)[0]
  ok(updated.status === 'alert' && updated.summary === 'updated' && updated.finishedAt === 9999, 'updateRun patches persisted record')
  runStore.appendRun({ id: 'run_b', automationId: b.id, startedAt: 5000, status: 'ok', trigger: 'manual', workdir: '', summary: 'b' })
  const all = runStore.listRuns(undefined, 100)
  ok(all.length === 51 && all[0].startedAt >= all[1].startedAt, 'listRuns aggregates all automations sorted by startedAt desc')
  runStore.appendRun({ id: 'run_c', automationId: b.id, startedAt: 20000, status: 'ok', trigger: 'manual', workdir: '', summary: 'c' })
  ok(runStore.listRuns(undefined, 2)[0].id === 'run_c' && runStore.listRuns(undefined, 2).length === 2, 'listRuns honours limit across aggregations')
  ok(runStore.remove(a.id) && !fs.existsSync(fileA), 'remove also cleans runs jsonl')
}

// ---- Git 变动门控 ----
let repoDir = tempDirWithFile()
let gitAvailable = false
{
  const runGit = (args, cwd) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true })
  runGit(['init', '-q'], repoDir)
  runGit(['config', 'user.email', 'smoke@example.com'], repoDir)
  runGit(['config', 'user.name', 'Smoke'], repoDir)
  runGit(['add', '-A'], repoDir)
  const commit = runGit(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'], repoDir)
  gitAvailable = commit.status === 0
  ok(gitAvailable, 'temp git repo initialised for change gate')
  const fp1 = computeGitFingerprint(repoDir, 'git_new_commit')
  ok(typeof fp1.fingerprint === 'string' && fp1.fingerprint.length >= 7 && fp1.note.includes('HEAD'), 'git_new_commit computes HEAD fingerprint')
  const fp2 = computeGitFingerprint(repoDir, 'git_dirty_or_commit')
  ok(typeof fp2.fingerprint === 'string' && fp2.fingerprint !== fp1.fingerprint && fp2.note.includes('干净'), 'git_dirty_or_commit hashes HEAD + status')
  fs.writeFileSync(path.join(repoDir, 'note.txt'), 'hello changed')
  const fp3 = computeGitFingerprint(repoDir, 'git_dirty_or_commit')
  ok(fp3.fingerprint !== fp2.fingerprint && fp3.note.includes('未提交'), 'git_dirty_or_commit changes when workdir becomes dirty')
  const nonRepo = computeGitFingerprint(tmp('agentdeck-auto-nongit-'), 'git_new_commit')
  ok(!nonRepo.fingerprint && /Git|HEAD/.test(nonRepo.note), 'non-git directory degrades safely with clear note')
}

// ---- 引擎测试工具 ----
function makeHarness(autoStore, extra = {}) {
  const tasks = new Map()
  const enqueued = []
  const notifications = []
  const changed = []
  const created = []
  let seq = 0
  const createTask = (input, trigger) => {
    const id = `task_${++seq}`
    const task = {
      id,
      title: input.title || 'task',
      prompt: input.prompt || '',
      workdir: input.workdir || '',
      backend: input.backend || 'fake',
      ...(input.agentId ? { agentId: input.agentId } : {}),
      status: 'queued',
      createdAt: Date.now(),
      trigger,
      ...(input.suppressIssue ? { suppressIssue: true } : { issueId: `iss_${id}` }),
      ...(input.parked ? { parked: true } : {})
    }
    tasks.set(id, task)
    const snapshot = { ...task }
    created.push(snapshot)
    return snapshot
  }
  const taskStore = {
    get: (id) => { const t = tasks.get(id); return t ? { ...t } : undefined },
    list: () => [...tasks.values()].map((t) => ({ ...t })),
    update: (id, patch) => { const t = tasks.get(id); if (!t) return undefined; Object.assign(t, patch); return { ...t } }
  }
  const runner = { enqueue: (task) => { enqueued.push(task); tasks.set(task.id, { ...task }) } }
  const issueStore = {
    get: () => undefined,
    issueForTask: (task) => ({ id: task.issueId || `iss_${task.id}`, identifier: 'AUTO-1' }),
    addComment: () => ({ id: 'com_1' })
  }
  const engine = new AutomationEngine({
    automationStore: autoStore,
    store: taskStore,
    issueStore,
    runner,
    createTask,
    getSubscriptionAccounts: () => [],
    getAlertTiers: () => undefined,
    notify: (n) => notifications.push(n),
    notifyTaskChanged: (t) => changed.push(t),
    ...extra
  })
  return { engine, tasks, taskStore, enqueued, notifications, changed, created }
}

// ---- Git 门控跳过与放行 ----
if (gitAvailable) {
  const autoStore = new AutomationStore(tmp('agentdeck-auto-gate-'))
  const fp = computeGitFingerprint(repoDir, 'git_new_commit')
  const automation = autoStore.create({
    name: 'Gate patrol',
    prompt: 'inspect repo',
    workdir: repoDir,
    scheduleMinutes: 60,
    output: 'issue',
    kind: 'patrol',
    changeGate: 'git_new_commit',
    outputMode: 'always_issue'
  })
  autoStore.update(automation.id, { lastGitFingerprint: fp.fingerprint })
  const h = makeHarness(autoStore)
  const skipped = h.engine.runPatrol(automation.id, 'schedule')
  ok(skipped.ok && skipped.run?.status === 'skipped_no_change' && h.created.length === 0, 'git gate skips unchanged schedule run with zero task creation')
  ok(!skipped.task && typeof autoStore.get(automation.id).nextRunAt === 'number' && autoStore.get(automation.id).nextRunAt > Date.now(), 'git gate skip advances nextRunAt')
  ok(skipped.run?.gitFingerprint === fp.fingerprint && typeof skipped.run?.gitNote === 'string', 'git gate skip records fingerprint and note')
  const manual = h.engine.runPatrol(automation.id, 'manual')
  ok(manual.ok && manual.run?.status === 'running' && h.created.length === 1 && manual.task?.id, 'manual trigger bypasses unchanged git gate')
  ok(h.created[0].suppressIssue !== true, 'always_issue creates task with issue projection')

  // 新 commit/变化指纹放行（旧指纹不同）
  const passAuto = autoStore.create({
    name: 'Gate pass',
    prompt: 'inspect repo',
    workdir: repoDir,
    scheduleMinutes: 60,
    output: 'issue',
    kind: 'patrol',
    changeGate: 'git_new_commit',
    outputMode: 'always_issue'
  })
  autoStore.update(passAuto.id, { lastGitFingerprint: 'deadbeef_old' })
  const h2 = makeHarness(autoStore)
  const passed = h2.engine.runPatrol(passAuto.id, 'schedule')
  ok(passed.ok && passed.run?.status === 'running' && h2.created.length === 1, 'git gate passes when fingerprint changes')
}

// ---- 配额熔断 ----
{
  const lowAccount = {
    id: 'acc_claude',
    provider: 'claude',
    source: 'oauth',
    label: 'Claude Main',
    status: 'ok',
    quota: { checkedAt: 1, windows: [{ id: '5h', label: '5h 窗口', usedPercent: 90, remainingPercent: 10 }] }
  }
  const abnormal = { id: 'acc_bad', provider: 'claude', source: 'oauth', label: 'Bad', status: 'error', error: 'token expired' }
  ok(checkQuotaGuard('claude', 'off', [lowAccount], undefined).blocked === false, 'quota guard off never blocks')
  ok(checkQuotaGuard('opencode', 'tier3', [lowAccount], undefined).blocked === false, 'unknown backend has no provider account and passes')
  ok(checkQuotaGuard('claude', 'tier2', [lowAccount], undefined).blocked === true, 'quota tier2 blocks at 10% remaining')
  ok(checkQuotaGuard('claude', 'tier3', [lowAccount], undefined).blocked === false, 'quota tier3 passes at 10% remaining')
  const tier3Acc = { ...lowAccount, id: 'acc_low3', quota: { checkedAt: 1, windows: [{ id: '5h', label: '5h', usedPercent: 97, remainingPercent: 3 }] } }
  ok(checkQuotaGuard('claude', 'tier3', [tier3Acc], undefined).blocked === true, 'quota tier3 blocks at 3% remaining')
  ok(checkQuotaGuard('claude', 'tier3', [abnormal], undefined).blocked === true, 'quota guard blocks abnormal account status')

  const autoStore = new AutomationStore(tmp('agentdeck-auto-quota-'))
  const dir = tempDirWithFile()
  const automation = autoStore.create({
    name: 'Quota patrol',
    prompt: 'inspect',
    workdir: dir,
    scheduleMinutes: 60,
    output: 'issue',
    kind: 'patrol',
    changeGate: 'always',
    quotaGuard: 'tier2',
    agentId: 'agent_claude',
    outputMode: 'always_issue'
  })
  const h = makeHarness(autoStore, {
    getAgent: (id) => id === 'agent_claude' ? { id: 'agent_claude', name: 'Claude 队员', backend: 'claude' } : undefined,
    getSubscriptionAccounts: () => [lowAccount]
  })
  const res = h.engine.runPatrol(automation.id, 'schedule')
  ok(res.ok && res.run?.status === 'skipped_quota_low' && h.created.length === 0, 'quota guard skips run with zero task creation')
  ok(typeof res.run?.quotaNote === 'string' && res.run.quotaNote.includes('熔断'), 'quota skip records clear quotaNote')
  ok(autoStore.get(automation.id).nextRunAt > Date.now(), 'quota skip advances nextRunAt')
}

// ---- 工作目录校验 ----
{
  const autoStore = new AutomationStore(tmp('agentdeck-auto-workdir-'))
  const emptyDir = tmp('agentdeck-auto-empty-')
  const missingDir = path.join(tmp('agentdeck-auto-missing-'), 'nope')
  const a1 = autoStore.create({ name: 'No workdir', prompt: 'p', workdir: '', scheduleMinutes: 30, output: 'issue', kind: 'patrol', outputMode: 'always_issue' })
  const a2 = autoStore.create({ name: 'Empty dir', prompt: 'p', workdir: emptyDir, scheduleMinutes: 30, output: 'issue', kind: 'patrol', outputMode: 'always_issue' })
  const a3 = autoStore.create({ name: 'Missing dir', prompt: 'p', workdir: missingDir, scheduleMinutes: 30, output: 'issue', kind: 'patrol', outputMode: 'always_issue' })
  const h = makeHarness(autoStore)
  const r1 = h.engine.runPatrol(a1.id, 'schedule')
  const r2 = h.engine.runPatrol(a2.id, 'schedule')
  const r3 = h.engine.runPatrol(a3.id, 'schedule')
  ok(r1.run?.status === 'failed' && /工作目录/.test(r1.error || ''), 'patrol fails fast on empty workdir')
  ok(r2.run?.status === 'failed' && /空目录/.test(r2.run?.summary || ''), 'patrol fails fast on empty directory')
  ok(r3.run?.status === 'failed' && /不存在/.test(r3.run?.summary || ''), 'patrol fails fast on missing directory')
  ok(h.created.length === 0, 'workdir validation never creates tasks')
  ok(autoStore.get(a1.id).lastStatus === 'failed' && autoStore.get(a1.id).nextRunAt > Date.now(), 'workdir failure writes status and advances nextRunAt')
}

// ---- Dry-Run ----
{
  const autoStore = new AutomationStore(tmp('agentdeck-auto-dry-'))
  const dir = tempDirWithFile()
  const lowAccount = { id: 'acc_claude', provider: 'claude', source: 'oauth', label: 'Claude Main', status: 'ok', quota: { checkedAt: 1, windows: [{ id: '5h', label: '5h', usedPercent: 90, remainingPercent: 10 }] } }
  const good = autoStore.create({ name: 'Good dry', prompt: 'inspect', workdir: dir, scheduleMinutes: 30, output: 'issue', kind: 'patrol', changeGate: 'always', quotaGuard: 'off', outputMode: 'always_issue' })
  const quotaBlocked = autoStore.create({ name: 'Quota dry', prompt: 'inspect', workdir: dir, scheduleMinutes: 30, output: 'issue', kind: 'patrol', changeGate: 'always', quotaGuard: 'tier2', agentId: 'agent_claude', outputMode: 'always_issue' })
  const badWorkdir = autoStore.create({ name: 'Bad dir dry', prompt: 'inspect', workdir: '', scheduleMinutes: 30, output: 'issue', kind: 'patrol', outputMode: 'always_issue' })
  const gitGate = autoStore.create({ name: 'Git gate dry', prompt: 'inspect', workdir: repoDir, scheduleMinutes: 30, output: 'issue', kind: 'patrol', changeGate: 'git_new_commit', outputMode: 'issue_on_alert' })
  if (gitAvailable) autoStore.update(gitGate.id, { lastGitFingerprint: computeGitFingerprint(repoDir, 'git_new_commit').fingerprint })
  const h = makeHarness(autoStore, {
    getAgent: (id) => id === 'agent_claude' ? { id: 'agent_claude', name: 'Claude 队员', backend: 'claude' } : undefined,
    getSubscriptionAccounts: () => [lowAccount]
  })
  const dGood = h.engine.dryRun(good.id)
  ok(dGood.ok && dGood.wouldRun && dGood.stopAt === 'none' && dGood.expectedOutput === 'always_issue', 'dry-run passes for ready automation')
  ok(typeof dGood.gitNote === 'string' && typeof dGood.quotaNote === 'string' && typeof dGood.agentNote === 'string', 'dry-run returns structured notes')
  const dQuota = h.engine.dryRun(quotaBlocked.id)
  ok(!dQuota.ok && !dQuota.wouldRun && dQuota.stopAt === 'quota_guard' && dQuota.quotaNote.includes('熔断'), 'dry-run reports quota stop')
  const dDir = h.engine.dryRun(badWorkdir.id)
  ok(!dDir.wouldRun && dDir.stopAt === 'workdir', 'dry-run reports workdir stop')
  if (gitAvailable) {
    const dGit = h.engine.dryRun(gitGate.id)
    ok(!dGit.wouldRun && dGit.stopAt === 'git_gate' && dGit.expectedOutput === 'issue_on_alert', 'dry-run reports git gate stop')
  }
  autoStore.update(good.id, { enabled: false })
  const dDisabled = h.engine.dryRun(good.id)
  ok(!dDisabled.wouldRun && dDisabled.stopAt === 'disabled', 'dry-run reports disabled stop')
  const dMissing = h.engine.dryRun('auto_missing')
  ok(!dMissing.ok && !dMissing.wouldRun && dMissing.stopAt === 'disabled', 'dry-run handles missing automation safely')
  ok(h.created.length === 0, 'dry-run consumes zero tokens / creates no task')
}

// ---- PATROL_VERDICT OK vs ALERT ----
{
  ok(parsePatrolVerdict('done\n[PATROL_VERDICT: OK | 一切正常]').verdict === 'OK', 'parsePatrolVerdict parses OK')
  const alertVerdict = parsePatrolVerdict('found issue\n[PATROL_VERDICT: ALERT | 发现异常]')
  ok(alertVerdict.verdict === 'ALERT' && alertVerdict.summary === '发现异常', 'parsePatrolVerdict parses ALERT with summary')
  ok(parsePatrolVerdict('no marker here').verdict === 'UNKNOWN', 'parsePatrolVerdict returns UNKNOWN when marker missing')
  ok(appendPatrolVerdictInstruction('check now').includes('[PATROL_VERDICT:'), 'verdict instruction appended to prompt')

  const autoStore = new AutomationStore(tmp('agentdeck-auto-verdict-'))
  const dir = tempDirWithFile()
  const mk = (name, outputMode) => autoStore.create({
    name, prompt: '巡检项目', workdir: dir, scheduleMinutes: 60, output: 'issue',
    kind: 'patrol', changeGate: 'always', quotaGuard: 'off', outputMode
  })

  // OK: 不污染看板、不建 Issue、不桌面通知
  const okAuto = mk('Verdict OK', 'issue_on_alert')
  const hOk = makeHarness(autoStore)
  const startOk = hOk.engine.runPatrol(okAuto.id, 'manual')
  ok(startOk.ok && startOk.task?.suppressIssue === true && startOk.task?.prompt.includes('[PATROL_VERDICT:'), 'issue_on_alert runs with suppressIssue and verdict instruction')
  const okTask = hOk.taskStore.get(startOk.task.id)
  hOk.engine.onTaskChanged({ ...okTask, status: 'done', result: '巡检完成\n[PATROL_VERDICT: OK | 一切正常]' })
  const okRun = autoStore.listRuns(okAuto.id, 1)[0]
  ok(okRun.status === 'ok' && okRun.summary === '一切正常' && !okRun.issueId && !okRun.error, 'OK verdict records status=ok without issue')
  ok(hOk.created.length === 1 && hOk.notifications.length === 0, 'OK verdict does not escalate issue or notify')
  ok(autoStore.get(okAuto.id).lastStatus === 'ok' && autoStore.get(okAuto.id).lastSummary === '一切正常', 'OK verdict writes automation last status/summary')

  // ALERT: 升格建 Issue + 桌面通知
  const alertAuto = mk('Verdict ALERT', 'issue_on_alert')
  const hAlert = makeHarness(autoStore)
  const startAlert = hAlert.engine.runPatrol(alertAuto.id, 'manual')
  const alertTask = hAlert.taskStore.get(startAlert.task.id)
  hAlert.engine.onTaskChanged({ ...alertTask, status: 'done', result: '发现大量报错\n[PATROL_VERDICT: ALERT | 构建已失败]' })
  const alertRun = autoStore.listRuns(alertAuto.id, 1)[0]
  ok(alertRun.status === 'alert' && alertRun.summary === '构建已失败' && !!alertRun.issueId, 'ALERT verdict records status=alert with escalated issue')
  ok(alertRun.issueIdentifier === 'AUTO-1' && hAlert.created.length === 2, 'ALERT verdict escalates a parked issue task')
  ok(hAlert.created[1].parked === true && hAlert.created[1].title.includes('值班告警'), 'escalated issue task is parked and labelled')
  ok(hAlert.notifications.length === 1 && hAlert.changed.length === 1, 'ALERT verdict triggers desktop notification and issue broadcast')
  ok(autoStore.get(alertAuto.id).lastStatus === 'alert', 'ALERT verdict writes automation last status')

  // 未返回明确 OK -> alert 升格
  const unknownAuto = mk('Verdict Unknown', 'issue_on_alert')
  const hUnknown = makeHarness(autoStore)
  const startUnknown = hUnknown.engine.runPatrol(unknownAuto.id, 'manual')
  const unknownTask = hUnknown.taskStore.get(startUnknown.task.id)
  hUnknown.engine.onTaskChanged({ ...unknownTask, status: 'done', result: '我只说了结论没有标记' })
  const unknownRun = autoStore.listRuns(unknownAuto.id, 1)[0]
  ok(unknownRun.status === 'alert' && !!unknownRun.issueId && hUnknown.notifications.length === 1, 'missing verdict escalates as alert')

  // failed -> failed + 升格
  const failAuto = mk('Verdict Failed', 'issue_on_alert')
  const hFail = makeHarness(autoStore)
  const startFail = hFail.engine.runPatrol(failAuto.id, 'manual')
  const failTask = hFail.taskStore.get(startFail.task.id)
  hFail.engine.onTaskChanged({ ...failTask, status: 'failed', error: '后端超时' })
  const failRun = autoStore.listRuns(failAuto.id, 1)[0]
  ok(failRun.status === 'failed' && !!failRun.issueId && hFail.notifications.length === 1, 'failed task records status=failed and escalates issue')
}

// ---- Playbook 变量插值与必填校验 ----
{
  const variables = [
    { key: 'target', label: '目标文件', required: true },
    { key: 'mode', label: '模式', defaultValue: 'review' },
    { key: 'note', label: '备注' }
  ]
  const full = interpolatePlaybookPrompt('请对 {{target}} 做 {{mode}}，备注：{{note}}', variables, { target: 'src/a.ts', note: '重点看边界' })
  ok(full.ok && full.prompt === '请对 src/a.ts 做 review，备注：重点看边界', 'interpolatePlaybookPrompt substitutes values and defaults')
  const override = interpolatePlaybookPrompt('{{mode}} {{mode}}', variables, { target: 'x', mode: 'fix' })
  ok(override.ok && override.prompt === 'fix fix', 'interpolatePlaybookPrompt replaces every occurrence')
  const missing = interpolatePlaybookPrompt('请处理 {{target}}', variables, {})
  ok(!missing.ok && missing.missing.includes('target') && /目标文件/.test(missing.error || ''), 'interpolatePlaybookPrompt errors on missing required variable')

  const autoStore = new AutomationStore(tmp('agentdeck-auto-playbook-'))
  const dir = tempDirWithFile()
  const playbook = autoStore.create({
    name: 'Fix playbook',
    kind: 'playbook',
    prompt: '修复 {{file}} 中的问题并按 {{mode}} 处理',
    workdir: dir,
    scheduleMinutes: 60,
    output: 'issue',
    variables: [
      { key: 'file', label: '文件', required: true },
      { key: 'mode', label: '模式', defaultValue: '保守' }
    ]
  })
  const h = makeHarness(autoStore)
  const ran = h.engine.runPlaybook(playbook.id, { variables: { file: 'src/app.ts' } })
  ok(ran.ok && ran.task && ran.task.prompt === '修复 src/app.ts 中的问题并按 保守 处理', 'runPlaybook interpolates variables into task prompt')
  ok(ran.run?.trigger === 'playbook' && ran.task?.automationId === playbook.id && ran.task?.automationRunId === ran.run?.id, 'runPlaybook links task to automation run')
  ok(h.enqueued.length === 1 && autoStore.get(playbook.id).nextRunAt === undefined, 'runPlaybook enqueues task without scheduling patrol')
  h.taskStore.update(ran.task.id, { status: 'done', result: '已修复' })
  h.engine.onTaskChanged(h.taskStore.get(ran.task.id))
  const beforeCreated = h.created.length
  const rejected = h.engine.runPlaybook(playbook.id, { variables: {} })
  ok(!rejected.ok && /必填变量/.test(rejected.error || '') && h.created.length === beforeCreated, 'runPlaybook rejects missing required variable without creating task')
  ok(rejected.run?.status === 'failed' && autoStore.get(playbook.id).lastStatus === 'failed', 'runPlaybook variable failure recorded in run history')
}

if (!process.exitCode) console.log('\n✓ AUTOMATION STORE SMOKE PASSED')

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { moduleGroup } from './lib/source-mutation.mjs'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-board-retention-'))
const now = Date.now()
const DAY = 86_400_000
let store
let a5Store
try {
  for (const [source, name] of [['src/main/store.ts', 'store'], ['src/main/issue-store.ts', 'issues'], ['src/main/task-service.ts', 'service'], ['src/main/retention.ts', 'retention'], ['src/main/event-log.ts', 'log'], ['src/shared/task-visibility.ts', 'visibility'], ['src/renderer/src/components/BoardView.tsx', 'board']]) {
    await build({ entryPoints: [path.join(root, source)], outfile: path.join(temp, `${name}.cjs`), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], logLevel: 'silent' })
  }
  globalThis.window = { agentdeck: {} }
  const load = (name) => import(pathToFileURL(path.join(temp, `${name}.cjs`)).href)
  const [{ TaskStore }, { IssueStore }, { TaskService }, { sweepExpiredIssues }, { EventLog }, visibility, board] = await Promise.all(['store', 'issues', 'service', 'retention', 'log', 'visibility', 'board'].map(load))
  const appSource = fs.readFileSync(path.join(root, 'src/renderer/src/App.tsx'), 'utf8')
  const issuesViewSource = fs.readFileSync(path.join(root, 'src/renderer/src/components/IssuesView.tsx'), 'utf8')
  assert.match(appSource, /\.\.\.publicTasksOf\(navigationEntries\)\.map/, 'command palette searches only public navigation entries')
  assert.match(appSource, /meetingNavigationEntries\(tasks, meetings, issues\)/, 'public navigation entries derive from the complete task and meeting catalog')
  // 喂的仍是统一目录 catalog；4b53eca 起附带目录提交戳（source/version，拒收旧快照写回）
  assert.match(appSource, /ui\.setTasks\(catalog,\s*\{\s*source:\s*tasksSource,\s*version:\s*tasksVersion\s*\}\)/, 'interaction center uses the unified catalog (with commit stamp), retaining raw execution tasks for scoped sidebars')
  const meetingNavigationSource = fs.readFileSync(path.join(root, 'src/renderer/src/components/meeting/meetingViewState.ts'), 'utf8')
  assert.match(meetingNavigationSource, /meetingNavigationTasks\(tasks, meetings, issues\)\.map/, 'unified catalog keeps the complete raw task directory plus meeting roots')
  assert.match(issuesViewSource, /publicTasksOf\(tasks\)/, 'Issue opened and recent task entries share public visibility')
  // 失败/取消的看板卡片必须有就地重跑入口（zcode 输出超限实战：只能点进详情才能重跑）；
  // 会议卡片是「从失败处继续」（保留轮次/发言/成员会话续跑）——与普通任务的清会话重跑
  // 语义不同，命名不得歧义（用户实战误以为会议重启=从头开始而不敢点）
  const boardSource = moduleGroup('components/BoardView.tsx', root).map((file) => fs.readFileSync(file, 'utf8')).join('\n')
  assert.match(boardSource, /!navigationOnly && \(task\.status === 'failed' \|\| task\.status === 'cancelled'\)[\s\S]{0,500}retryTask\(task\.id\)/, 'failed and cancelled board cards expose an in-place rerun wired to tasks:retry')
  assert.match(boardSource, /meeting\.status === 'failed'[\s\S]{0,400}continueMeeting\(meeting\.id, task\.id\)/, 'failed meeting cards expose continue-from-failure wired to meetings:start')
  assert.match(boardSource, /meeting \? '从失败处继续' : '重新运行'/, 'meeting cards label the action continue-from-failure, not ambiguous restart (icon rendered separately as RotateCw)')
  assert.match(boardSource, /node\.task\.status === 'failed' \|\| node\.task\.status === 'cancelled'[\s\S]{0,300}retryTask\(node\.task\.id\)/, 'failed and cancelled delegate child rows expose an in-place rerun too')
  const data = path.join(temp, 'data')
  store = new TaskStore(data)
  const fixtureIssues = new IssueStore(data)
  const fresh = new Set()
  const make = (title, status = 'done', options = {}) => {
    const { age = 40, ...fields } = options
    const task = store.create({ title, prompt: title, backend: 'fake', workdir: '', ...fields })
    store.update(task.id, { status, createdAt: now - age * DAY, startedAt: now - age * DAY, endedAt: status === 'done' || status === 'failed' || status === 'cancelled' ? now - age * DAY + 1000 : undefined })
    if (age < 30) fresh.add(fields.issueId ?? `iss_${task.id}`)
    store.appendEvent(task.id, { ts: now - age * DAY, kind: 'status', text: title })
    return store.get(task.id)
  }
  const expired = make('expired done')
  const failed = make('expired failed', 'failed')
  const cancelled = make('expired cancelled', 'cancelled')
  const running = make('old running', 'running')
  const parked = make('old parked', 'queued', { parked: true })
  const queued = make('old queued', 'queued')
  const recent = make('recent done', 'done', { age: 2 })
  const orphan = make('run-only orphan', 'done', { suppressIssue: true, parentTaskId: 'missing-parent' })
  const freshOrphan = make('fresh orphan worker', 'done', { age: 1, parentTaskId: 'missing-parent' })
  const activeGoal = make('protected goal')
  const activeMeeting = make('protected meeting')
  const leader = make('expired leader')
  const child = make('expired child', 'done', { parentTaskId: leader.id })
  const grandchild = make('expired grandchild', 'failed', { parentTaskId: child.id })
  const blockedLeader = make('leader with running child')
  const busyChild = make('running child', 'running', { parentTaskId: blockedLeader.id })
  const freshLeader = make('leader with fresh child')
  const freshChild = make('fresh child', 'done', { parentTaskId: freshLeader.id, age: 2 })
  const protectedLeader = make('leader with protected child')
  const protectedChild = make('goal child', 'done', { parentTaskId: protectedLeader.id })
  const sharedDone = make('shared old done', 'done', { issueId: 'iss_shared' })
  const sharedParked = make('shared parked', 'queued', { issueId: 'iss_shared', parked: true })
  const race = make('changes during forget')
  // Run-only descendants (suppressIssue: automation output / investigation
  // workers) never get an Issue projection, so ownership plus the parentTaskId
  // cascade is the only paper trail retention can follow.
  const runOnlyLeader = make('expired run-only leader')
  const runOnlyWorker = make('expired run-only worker', 'done', { suppressIssue: true, parentTaskId: runOnlyLeader.id })
  const runOnlyHelper = make('expired run-only helper', 'failed', { suppressIssue: true, parentTaskId: runOnlyWorker.id })
  const freshRunOnlyLeader = make('leader with fresh run-only child')
  const freshRunOnlyChild = make('fresh run-only child', 'done', { age: 2, suppressIssue: true, parentTaskId: freshRunOnlyLeader.id })
  const busyRunOnlyLeader = make('leader with running run-only child')
  const busyRunOnlyChild = make('running run-only child', 'running', { suppressIssue: true, parentTaskId: busyRunOnlyLeader.id })
  const goalRunOnlyLeader = make('leader with goal-protected run-only child')
  const goalRunOnlyChild = make('goal-protected run-only child', 'done', { suppressIssue: true, parentTaskId: goalRunOnlyLeader.id })
  const meetingRunOnlyLeader = make('leader with meeting-protected run-only child')
  const meetingRunOnlyChild = make('meeting-protected run-only child', 'failed', { suppressIssue: true, parentTaskId: meetingRunOnlyLeader.id })
  const runOnlyRoot = make('run-only automation root', 'done', { suppressIssue: true })
  fixtureIssues.sync(store.list())
  fixtureIssues.addComment(`iss_${expired.id}`, 'old comment')
  store.flush()
  const issueFile = path.join(data, 'issues', 'index.json')
  const persisted = JSON.parse(fs.readFileSync(issueFile, 'utf8'))
  for (const issue of persisted.issues) issue.updatedAt = now - (fresh.has(issue.id) ? 2 : 40) * DAY
  fs.writeFileSync(issueFile, JSON.stringify(persisted))
  const issues = new IssueStore(data)
  const service = new TaskService({ store, issueStore: issues })
  const expand = service.taskCascade.bind(service)
  let raceInjected = false
  service.taskCascade = (ids) => {
    const snapshot = expand(ids)
    if (!raceInjected && ids.includes(race.id)) {
      raceInjected = true
      store.update(race.id, { status: 'running' })
    }
    return snapshot
  }
  const forgotten = []
  const published = []
  const logFile = path.join(data, 'issues', 'retention.jsonl')
  const deps = {
    store, issueStore: issues, taskService: service, now: () => now,
    activeGoalIssueIds: () => new Set([`iss_${activeGoal.id}`, `iss_${protectedChild.id}`, `iss_${goalRunOnlyLeader.id}`]),
    activeMeetingIssueIds: () => new Set([`iss_${activeMeeting.id}`, `iss_${meetingRunOnlyLeader.id}`]),
    forget: async (id) => {
      assert.equal(store.get(id), undefined, 'canonical deletion precedes cleanup')
      forgotten.push(id)
    },
    onTaskDeleted: (id) => published.push(id), eventLog: new EventLog(logFile)
  }
  const report = await sweepExpiredIssues(deps)
  assert.ok(raceInjected && !forgotten.includes(race.id), 'a replaced execution is never cleaned up')
  for (const task of [expired, failed, cancelled, leader, child, grandchild]) {
    assert.equal(store.get(task.id), undefined, `${task.title} deleted`)
    assert.equal(issues.get(`iss_${task.id}`), undefined, 'projection removed')
    assert.equal(fs.existsSync(path.join(data, 'tasks', task.id)), false, 'task directory and events removed')
    assert.ok(forgotten.includes(task.id) && published.includes(task.id), 'runner cleanup and deletion notification')
  }
  // 无 Issue 的 run-only 子孙本身没有保留时钟：只有「明确挂在父任务下 + 自身也过期 + 终态」
  // 才随父级联一起清理；清理它们要连目录、runner 状态、删除通知与 Issue 一起收口。
  for (const task of [runOnlyLeader, runOnlyWorker, runOnlyHelper]) {
    assert.equal(store.get(task.id), undefined, `${task.title} deleted with its parent cascade`)
    assert.equal(fs.existsSync(path.join(data, 'tasks', task.id)), false, 'run-only task directory and events removed')
    assert.ok(forgotten.includes(task.id) && published.includes(task.id), 'run-only runner cleanup and deletion notification')
  }
  assert.equal(issues.get(`iss_${runOnlyLeader.id}`), undefined, 'cascade owner Issue removed with its run-only descendants')
  assert.equal(issues.get(`iss_${runOnlyWorker.id}`), undefined, 'run-only descendants project no Issue')
  for (const task of [running, parked, queued, recent, orphan, freshOrphan, activeGoal, activeMeeting, blockedLeader, busyChild, freshLeader, freshChild, protectedLeader, protectedChild, sharedDone, sharedParked, race, freshRunOnlyLeader, freshRunOnlyChild, busyRunOnlyLeader, busyRunOnlyChild, goalRunOnlyLeader, goalRunOnlyChild, meetingRunOnlyLeader, meetingRunOnlyChild, runOnlyRoot]) assert.ok(store.get(task.id), `${task.title} preserved`)
  assert.equal(report.deletedTasks, 9, 'six Issue cards plus three run-only descendants')
  assert.equal(report.deletedIssues, 7, 'run-only descendants contribute no Issue')
  assert.ok(report.deletedComments > 0 && report.deletedRuns > 0)
  assert.deepEqual(issues.comments(`iss_${expired.id}`), [])
  assert.deepEqual(issues.runs(`iss_${expired.id}`), [])
  issues.sync(store.list())
  assert.equal(issues.get(`iss_${expired.id}`), undefined, 'sync does not resurrect Issue')
  assert.equal(new IssueStore(data).get(`iss_${expired.id}`), undefined, 'deletion is durable')
  assert.equal(new IssueStore(data).get(`iss_${runOnlyLeader.id}`), undefined, 'run-only cascade deletion is durable')
  assert.equal(JSON.parse(fs.readFileSync(logFile, 'utf8').trim()).data.deletedTasks, 9, 'event-log audit')
  assert.equal((await sweepExpiredIssues(deps)).deletedTasks, 0, 'second sweep idempotent')
  assert.equal(store.get(runOnlyWorker.id), undefined, 'run-only descendants stay deleted')
  await assert.rejects(() => sweepExpiredIssues(deps, 0), /positive/)
  // 近期子孙只是拖住级联，不是永久豁免：等它自己也过期后，父任务连同子孙必须一起被清理。
  const aged = { ...deps, now: () => now + 60 * DAY }
  const agedReport = await sweepExpiredIssues(aged)
  for (const task of [freshRunOnlyLeader, freshRunOnlyChild, recent, freshLeader, freshChild, freshOrphan]) assert.equal(store.get(task.id), undefined, `${task.title} swept once it expired itself`)
  assert.equal(agedReport.deletedTasks, 6, 'aged sweep: recent + issue-bearing fresh cards + the fresh run-only cascade')
  assert.equal(agedReport.deletedIssues, 5)
  for (const task of [orphan, runOnlyRoot, activeGoal, activeMeeting, protectedLeader, protectedChild, goalRunOnlyLeader, goalRunOnlyChild, meetingRunOnlyLeader, meetingRunOnlyChild, blockedLeader, busyChild, busyRunOnlyLeader, busyRunOnlyChild, sharedDone, sharedParked, race]) assert.ok(store.get(task.id), `${task.title} never swept while unreachable, running or protected`)
  console.log('PASS retention: terminal/age/cascade/logs/protection/orphans/run-only descendants/race/restart/idempotence')

  // A5：第 31 天保留清扫安全边界（待答、待发、暂停/受阻、未决交付、级联后代、删除前新增待办，
  // 以及已答/已取消、有效后继完结、已完成持续任务、普通 failed/cancelled 与正常过期对照组）
  {
    const a5Data = path.join(temp, 'data-a5')
    a5Store = new TaskStore(a5Data)
    const a5FixtureIssues = new IssueStore(a5Data)
    const day0 = now - 31 * DAY
    const day31 = now
    const makeQuestion = (questionId, status) => ({
      questionId,
      status,
      title: '确认方案',
      questions: [{ question: '是否按方案 A 继续？', options: [{ label: '按方案 A' }, { label: '调整方案' }] }],
      createdAt: day0,
      ...(status !== 'pending' ? { answeredAt: day0 + 500 } : {})
    })
    const makeFollowUp = (id, content = '补充验收条件') => ({ id, content, createdAt: day0 })
    const makeConclusion = (status, summary) => ({ status, summary, declaredAt: day0 + 900, source: 'mcp' })
    const makeA5 = (title, status = 'done', createFields = {}, patchFields = {}) => {
      const created = a5Store.create({ title, prompt: title, backend: 'fake', workdir: '', ...createFields })
      const endedAt = status === 'done' || status === 'failed' || status === 'cancelled' ? day0 + 1000 : undefined
      a5Store.update(created.id, { status, createdAt: day0, startedAt: day0, endedAt, ...patchFields })
      return a5Store.get(created.id)
    }

    // ---- 应受保护组（第 31 天全组终态、未置顶、无活跃 Goal/会议） ----
    const unfinished = makeA5('a7 unfinished', 'done', { continuousRelay: true, issueId: 'iss_unfinished' })
    const interrupted = makeA5('a7 interrupted', 'failed', { continuousRelay: true, issueId: 'iss_interrupted' })
    const pendingIntegrationReview = makeA5('a8 check branch', 'done', { issueId: 'iss_review' }, { deliveryIntegrationNeedsReview: true })
    const pendingQ = makeA5('a5 day31 pending question', 'done', {}, {
      pendingQuestion: makeQuestion('q_a5_pending', 'pending')
    })
    const pendingFu = makeA5('a5 day31 pending follow-up', 'done', {}, {
      pendingFollowUps: [makeFollowUp('pfu_a5_1')]
    })
    const pausedRelay = makeA5('a5 day31 paused relay', 'done', { continuousRelay: true }, {
      relayConclusion: makeConclusion('paused', '等待用户确认下一阶段')
    })
    const blockedRelay = makeA5('a5 day31 blocked relay', 'done', { continuousRelay: true }, {
      relayConclusion: makeConclusion('blocked', '缺少外部凭证无法继续')
    })
    const pausedWithCancelledNext = makeA5('a5 paused with cancelled successor', 'done', {
      issueId: 'iss_a5_paused_cancelled', continuousRelay: true
    }, {
      relayConclusion: makeConclusion('paused', '暂停等待恢复')
    })
    const cancelledSuccessor = makeA5('a5 cancelled successor', 'cancelled', {
      issueId: 'iss_a5_paused_cancelled', continuesFrom: pausedWithCancelledNext.id, trigger: 'handoff', continuousRelay: true
    })
    const pendingDeliveryConflict = makeA5('a5 pending delivery conflict', 'done', {}, {
      integration: {
        branch: 'agentdeck/a5_conflict_c1',
        targetBranch: 'main',
        mode: 'fallback_conflict',
        pendingBranches: ['agentdeck/a5_conflict_c1'],
        note: '存在未解决冲突'
      }
    })
    const pendingIntegrationBranch = makeA5('a5 unapplied integration branch', 'done', {}, {
      integration: {
        branch: 'agentdeck/task-a5-unmerged',
        targetBranch: 'main',
        mode: 'integration_branch',
        note: '改动已合入集成分支，待应用'
      }
    })
    const undeliveredLeader = makeA5('a5 leader with undelivered worker', 'failed')
    const undeliveredWorker = makeA5('a5 undelivered done worker', 'done', {
      parentTaskId: undeliveredLeader.id,
      delegateSourceRunId: 'run_a5_undelivered'
    })
    const afterTransfer = makeA5('a5 successor cannot acknowledge undelivered work', 'done', {
      issueId: 'iss_' + undeliveredLeader.id, continuesFrom: undeliveredLeader.id, trigger: 'handoff'
    })
    const undeliveredInvLeader = makeA5('a5 leader with undelivered investigation', 'done')
    const undeliveredInvChild = makeA5('a5 undelivered investigation', 'done', {
      parentTaskId: undeliveredInvLeader.id,
      suppressIssue: true,
      investigation: true
    })
    // 级联后代携带待答/待发 → 整组保护；反之父单携带待答/未决交付时，其拥有独立 Issue 的干净子单也不可被拆删
    const cascadeQLeader = makeA5('a5 leader with pending-question child', 'done')
    const cascadeQChild = makeA5('a5 child with pending question', 'done', {
      parentTaskId: cascadeQLeader.id
    }, {
      pendingQuestion: makeQuestion('q_a5_child', 'pending')
    })
    const cascadeFuLeader = makeA5('a5 leader with run-only pending-followup child', 'done')
    const cascadeFuChild = makeA5('a5 run-only child with pending follow-up', 'done', {
      parentTaskId: cascadeFuLeader.id,
      suppressIssue: true
    }, {
      pendingFollowUps: [makeFollowUp('pfu_a5_child', '补查回归')]
    })
    const parentProtectedLeader = makeA5('a5 protected leader with clean issue child', 'done', {}, {
      pendingQuestion: makeQuestion('q_a5_parent_keeps_child', 'pending')
    })
    const parentProtectedChild = makeA5('a5 clean issue child under protected leader', 'done', {
      parentTaskId: parentProtectedLeader.id,
      delegateSourceRunId: 'run_a5_parent_protected'
    }, {
      delegateDeliveredAt: day0 + 1200
    })
    // 删除前竞态新增待办（计划通过后，进入 deleteTerminalCascade 复核前注入待答 / 待发；以及事务内复核前注入待发）
    const racePendingQ = makeA5('a5 race adds pending question before delete', 'done')
    const racePendingFu = makeA5('a5 race adds pending follow-up before delete', 'done')
    const racePendingTx = makeA5('a5 race adds pending follow-up inside delete tx', 'done')

    // ---- 应正常清理对照组（第 31 天无未决事项） ----
    const answeredQ = makeA5('a5 answered question control', 'done', {}, {
      pendingQuestion: makeQuestion('q_a5_answered', 'answered')
    })
    const cancelledQ = makeA5('a5 cancelled question control', 'done', {}, {
      pendingQuestion: makeQuestion('q_a5_cancelled', 'cancelled'),
      pendingFollowUps: []
    })
    const historicalPaused = makeA5('a5 historical paused phase 1', 'done', {
      issueId: 'iss_a5_resolved_pause', continuousRelay: true
    }, {
      relayConclusion: makeConclusion('paused', '第一阶段暂停')
    })
    const resolvedSuccessor = makeA5('a5 resolved successor phase 2', 'done', {
      issueId: 'iss_a5_resolved_pause', continuesFrom: historicalPaused.id, trigger: 'handoff', continuousRelay: true
    }, {
      relayConclusion: makeConclusion('all_done', '全部阶段完成')
    })
    const completedContinuous = makeA5('a5 completed continuous without pause', 'done', {
      continuousRelay: true
    })
    const settledMerged = makeA5('a5 merged integration control', 'done', {}, {
      integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', note: '已应用' }
    })
    const settledDismissed = makeA5('a5 dismissed integration control', 'done', {}, {
      integration: { branch: 'agentdeck/task-a5-dismissed', targetBranch: 'main', mode: 'dismissed', dismissedAt: day0 + 2000, note: '已人工同步' }
    })
    const historicalIntegP1 = makeA5('a5 inherited integration phase 1', 'done', {
      issueId: 'iss_a5_settled_integ'
    }, {
      integration: { branch: 'agentdeck/task-a5-chain', targetBranch: 'main', mode: 'integration_branch' }
    })
    const historicalIntegP2 = makeA5('a5 settled integration phase 2', 'done', {
      issueId: 'iss_a5_settled_integ', continuesFrom: historicalIntegP1.id, trigger: 'handoff'
    }, {
      relayConclusion: makeConclusion('all_done', '施工及集成均已交付'),
      integration: { branch: 'main', targetBranch: 'main', mode: 'merged_to_base', note: '已合入主分支' }
    })
    const deliveredLeader = makeA5('a5 leader with delivered worker', 'done')
    const deliveredWorker = makeA5('a5 delivered done worker', 'done', {
      parentTaskId: deliveredLeader.id,
      delegateSourceRunId: 'run_a5_delivered'
    }, {
      delegateDeliveredAt: day0 + 1500
    })
    const failedChildLeader = makeA5('a5 leader with failed undelivered worker', 'failed')
    const failedChild = makeA5('a5 failed undelivered worker', 'failed', {
      parentTaskId: failedChildLeader.id,
      delegateSourceRunId: 'run_a5_failed_child'
    })
    const normalExpiredDone = makeA5('a5 unrelated expired done', 'done')
    const normalExpiredFailed = makeA5('a5 unrelated expired failed', 'failed')
    const normalExpiredCancelled = makeA5('a5 unrelated expired cancelled', 'cancelled')

    a5FixtureIssues.sync(a5Store.list())
    a5Store.flush()
    const a5IssueFile = path.join(a5Data, 'issues', 'index.json')
    const a5Persisted = JSON.parse(fs.readFileSync(a5IssueFile, 'utf8'))
    for (const item of a5Persisted.issues) item.updatedAt = day0
    fs.writeFileSync(a5IssueFile, JSON.stringify(a5Persisted))

    const a5Issues = new IssueStore(a5Data)
    const a5Service = new TaskService({ store: a5Store, issueStore: a5Issues })
    const a5DeleteCascade = a5Service.deleteTerminalCascade.bind(a5Service)
    const deleteAttemptedIds = new Set()
    let raceQInjected = false
    let raceFuInjected = false
    let raceTxInjected = false
    a5Service.deleteTerminalCascade = async (ids, forgetFn, validateFn) => {
      for (const id of ids) deleteAttemptedIds.add(id)
      if (!raceQInjected && ids.includes(racePendingQ.id)) {
        raceQInjected = true
        a5Store.update(racePendingQ.id, { pendingQuestion: makeQuestion('q_a5_race', 'pending') })
      }
      if (!raceFuInjected && ids.includes(racePendingFu.id)) {
        raceFuInjected = true
        a5Store.update(racePendingFu.id, { pendingFollowUps: [makeFollowUp('pfu_a5_race', '删除前刚追加的待办')] })
      }
      if (!raceTxInjected && ids.includes(racePendingTx.id)) {
        let calls = 0
        return a5DeleteCascade(ids, forgetFn, (tasks) => {
          calls++
          if (calls === 1) {
            const firstOk = validateFn(tasks)
            raceTxInjected = true
            a5Store.update(racePendingTx.id, { pendingFollowUps: [makeFollowUp('pfu_a5_race_tx', '事务提交前刚追加的待办')] })
            return firstOk
          }
          return validateFn(tasks)
        })
      }
      return a5DeleteCascade(ids, forgetFn, validateFn)
    }
    const a5Forgotten = []
    const a5Deps = {
      store: a5Store,
      issueStore: a5Issues,
      taskService: a5Service,
      now: () => day31,
      activeGoalIssueIds: () => new Set(),
      activeMeetingIssueIds: () => new Set(),
      forget: (id) => { a5Forgotten.push(id) },
      eventLog: new EventLog(path.join(a5Data, 'issues', 'retention.jsonl'))
    }

    const a5Report = await sweepExpiredIssues(a5Deps)
    assert.ok(raceQInjected && raceFuInjected && raceTxInjected, 'pre-delete and in-tx pending-todo races were injected after planFor')
    assert.ok(
      deleteAttemptedIds.has(racePendingQ.id) && deleteAttemptedIds.has(racePendingFu.id) && deleteAttemptedIds.has(racePendingTx.id),
      'pre-delete races passed planFor and were blocked by deleteTerminalCascade validation'
    )

    const mustKeep = [
      unfinished, interrupted, pendingIntegrationReview,
      pendingQ, pendingFu, pausedRelay, blockedRelay,
      pausedWithCancelledNext, cancelledSuccessor,
      pendingDeliveryConflict, pendingIntegrationBranch,
      undeliveredLeader, undeliveredWorker, afterTransfer,
      undeliveredInvLeader, undeliveredInvChild,
      cascadeQLeader, cascadeQChild,
      cascadeFuLeader, cascadeFuChild,
      parentProtectedLeader, parentProtectedChild,
      racePendingQ, racePendingFu, racePendingTx
    ]
    for (const item of mustKeep) {
      assert.ok(a5Store.get(item.id), `day-31 protected task kept: ${item.title}`)
      assert.ok(!a5Forgotten.includes(item.id), `day-31 protected task not forgotten: ${item.title}`)
    }
    for (const issueId of [
      `iss_${pendingQ.id}`, `iss_${pendingFu.id}`, `iss_${pausedRelay.id}`, `iss_${blockedRelay.id}`,
      'iss_a5_paused_cancelled', `iss_${pendingDeliveryConflict.id}`, `iss_${pendingIntegrationBranch.id}`,
      `iss_${undeliveredLeader.id}`, `iss_${undeliveredInvLeader.id}`,
      `iss_${cascadeQLeader.id}`, `iss_${cascadeFuLeader.id}`,
      `iss_${parentProtectedLeader.id}`, `iss_${parentProtectedChild.id}`,
      `iss_${racePendingQ.id}`, `iss_${racePendingFu.id}`, `iss_${racePendingTx.id}`
    ]) {
      assert.ok(a5Issues.get(issueId), `day-31 protected issue kept: ${issueId}`)
    }

    const mustDelete = [
      answeredQ, cancelledQ,
      historicalPaused, resolvedSuccessor,
      completedContinuous,
      settledMerged, settledDismissed,
      historicalIntegP1, historicalIntegP2,
      deliveredLeader, deliveredWorker,
      failedChildLeader, failedChild,
      normalExpiredDone, normalExpiredFailed, normalExpiredCancelled
    ]
    for (const item of mustDelete) {
      assert.equal(a5Store.get(item.id), undefined, `day-31 expired control deleted: ${item.title}`)
      assert.ok(a5Forgotten.includes(item.id), `day-31 expired control forgotten: ${item.title}`)
    }
    for (const issueId of [
      `iss_${answeredQ.id}`, `iss_${cancelledQ.id}`, 'iss_a5_resolved_pause', `iss_${completedContinuous.id}`,
      `iss_${settledMerged.id}`, `iss_${settledDismissed.id}`, 'iss_a5_settled_integ',
      `iss_${deliveredLeader.id}`, `iss_${failedChildLeader.id}`,
      `iss_${normalExpiredDone.id}`, `iss_${normalExpiredFailed.id}`, `iss_${normalExpiredCancelled.id}`
    ]) {
      assert.equal(a5Issues.get(issueId), undefined, `day-31 expired control issue deleted: ${issueId}`)
    }
    assert.equal(a5Report.deletedTasks, mustDelete.length, 'day-31 sweep deletes exact control task count')

    // 解除待办后再次清扫：之前受保护的任务恢复可清理（不是永久豁免）
    a5Store.update(pendingQ.id, { pendingQuestion: makeQuestion('q_a5_pending', 'answered') })
    a5Store.update(pendingFu.id, { pendingFollowUps: undefined })
    a5Store.update(pendingDeliveryConflict.id, {
      integration: { branch: 'agentdeck/a5_conflict_c1', targetBranch: 'main', mode: 'dismissed', dismissedAt: day0 + 3000 }
    })
    const pauseResolved = makeA5('a5 paused resolved later', 'done', {
      issueId: `iss_${pausedRelay.id}`, continuesFrom: pausedRelay.id, trigger: 'handoff', continuousRelay: true
    }, {
      relayConclusion: makeConclusion('all_done', '后续接力完结')
    })
    a5Issues.sync(a5Store.list())
    const a5AfterResolve = JSON.parse(fs.readFileSync(a5IssueFile, 'utf8'))
    for (const item of a5AfterResolve.issues) item.updatedAt = day0
    fs.writeFileSync(a5IssueFile, JSON.stringify(a5AfterResolve))
    const a5Report2 = await sweepExpiredIssues(a5Deps)
    for (const item of [pendingQ, pendingFu, pendingDeliveryConflict, pausedRelay, pauseResolved]) {
      assert.equal(a5Store.get(item.id), undefined, `resolved item swept on re-run: ${item.title}`)
    }
    assert.equal(a5Report2.deletedTasks, 5, 'resolved items cleaned on subsequent sweep')
    assert.ok(a5Store.get(blockedRelay.id), 'still-blocked item remains protected')
    console.log('PASS retention-a5: day-31 pendingQuestion/pendingFollowUps/paused/blocked/deliveries/cascade/pre-delete-race/controls')
  }

  const task = (id, extra = {}) => ({ id, title: id, prompt: id, backend: 'fake', status: 'done', createdAt: now, eventCount: 0, workdir: '', ...extra })
  const issue = (id, taskId) => ({ id, taskId, identifier: id, status: 'done', updatedAt: now, createdBy: 'user' })
  const visibilityCases = [
    task('suppressed', { suppressIssue: true }),
    task('office', { officeAgentId: 'agent-a' }),
    task('member', { meetingId: 'meeting-a', meetingTaskRole: 'member' }),
    task('investigation', { meetingId: 'meeting-a', meetingTaskRole: 'investigation' }),
    task('container', { meetingId: 'meeting-a', meetingTaskRole: 'container' }),
    task('delegate', { parentTaskId: 'leader' }),
    task('public-investigation', { parentTaskId: 'leader', investigation: true })
  ]
  assert.deepEqual(visibility.publicTasksOf(visibilityCases).map((item) => item.id), ['container', 'delegate', 'public-investigation'], 'public visibility hides internal markers and preserves meeting containers, ordinary delegates, and public leader investigations')
  const tree = board.buildBoardTree([task('old', { issueId: 'iss_leader' }), task('latest', { issueId: 'iss_leader', trigger: 'handoff' }), task('worker', { parentTaskId: 'old' }), task('orphan', { parentTaskId: 'deleted' })], [issue('iss_leader', 'latest'), issue('iss_worker', 'worker'), issue('iss_orphan', 'orphan')])
  assert.equal(tree.roots.length, 1)
  assert.equal(tree.roots[0].task.id, 'latest')
  assert.equal(tree.roots[0].children[0].task.id, 'worker', 'historical leader aliases latest Issue card')
  assert.equal(tree.orphans[0].task.id, 'orphan')
  const internalRoot = task('meeting-container', { meetingId: 'meeting-a', meetingTaskRole: 'container' })
  const hiddenParent = task('hidden-parent', { suppressIssue: true, parentTaskId: internalRoot.id })
  const visibilityTree = board.buildBoardTree([
    internalRoot,
    task('meeting-member', { meetingId: 'meeting-a', meetingTaskRole: 'member', parentTaskId: internalRoot.id }),
    task('legacy-investigation', { suppressIssue: true, parentTaskId: internalRoot.id }),
    hiddenParent,
    task('hidden-investigation', { meetingId: 'meeting-a', meetingTaskRole: 'investigation', parentTaskId: hiddenParent.id }),
    task('ordinary-under-hidden-parent', { parentTaskId: hiddenParent.id }),
    task('ordinary-delegate', { parentTaskId: 'deleted-leader' })
  ], [issue('iss_meeting-container', internalRoot.id), issue('iss_ordinary-under-hidden-parent', 'ordinary-under-hidden-parent'), issue('iss_ordinary-delegate', 'ordinary-delegate')])
  assert.deepEqual(visibilityTree.roots.map((node) => node.task.id), ['meeting-container'], 'meeting container remains a public root')
  assert.deepEqual(visibilityTree.roots[0].children.map((node) => node.task.id), ['ordinary-under-hidden-parent'], 'internal children stay hidden and ordinary delegate climbs to the nearest visible ancestor')
  assert.deepEqual(visibilityTree.orphans.map((node) => node.task.id), ['ordinary-delegate'], 'ordinary delegate retains its prior orphan visibility')
  const cycle = board.buildBoardTree([task('a', { parentTaskId: 'b' }), task('b', { parentTaskId: 'a' })], [])
  assert.equal(cycle.orphans.length, 2, 'cycles cannot recurse')
  const empty = new Set()
  assert.equal(board.boardCardKind(task('n'), undefined, empty, empty), 'normal')
  assert.equal(board.boardCardKind(task('d', { parentTaskId: 'p' }), undefined, empty, empty), 'delegate')
  assert.equal(board.boardCardKind(task('h', { trigger: 'handoff' }), undefined, empty, empty), 'handoff')
  assert.equal(board.boardCardKind(task('g', { goalId: 'g' }), undefined, empty, empty), 'goal')
  assert.equal(board.boardCardKind(task('m'), issue('m', 'm'), empty, new Set(['m'])), 'meeting')
  // 单日视图：跨天归属按本地时区 0 点切（23:59 归当天，次日 00:01 归明天）
  const todayFloor = board.boardDayFloor(now)
  const lateTonight = new Date(todayFloor).setHours(23, 59, 0, 0)
  const nextMorning = new Date(todayFloor).setHours(24, 1, 0, 0)
  assert.equal(board.boardDayFloor(lateTonight), todayFloor)
  assert.notEqual(board.boardDayFloor(nextMorning), todayFloor, '次日 00:01 归明天')
  assert.ok(board.onBoardDay(lateTonight, todayFloor) && !board.onBoardDay(nextMorning, todayFloor), '跨天归属唯一')
  assert.equal(board.formatBoardDay(todayFloor, todayFloor), `今天·${new Date(now).getMonth() + 1}月${new Date(now).getDate()}日`)
  assert.ok(board.formatBoardDay(new Date(todayFloor).setFullYear(new Date(todayFloor).getFullYear() - 1), todayFloor).startsWith('20'), '跨年补年份')
  // 日期下拉：只列有卡片的日期（空日期不列），去重降序；超龄受保护日期保留
  const stamps = [lateTonight, nextMorning, now - 40 * DAY]
  const options = board.boardDayOptions(stamps)
  assert.equal(options.length, 3, '三个时间戳分属三天')
  assert.deepEqual(options, [...options].sort((a, b) => b - a), '下拉按日期降序')
  assert.ok(options.every((floor) => stamps.some((ts) => board.onBoardDay(ts, floor))), '下拉只列有卡片的日期')
  assert.equal(board.boardDayOptions([lateTonight, lateTonight + 1]).length, 1, '同日时间戳去重')
  assert.ok(options.includes(board.boardDayFloor(now - 40 * DAY)), '超龄受保护日期仍在下拉')
  // 导航：› 钳在今天不越界，‹ 向旧不受限
  assert.equal(board.shiftBoardDay(todayFloor, 1, todayFloor), todayFloor, '› 在今天停住')
  assert.equal(board.shiftBoardDay(todayFloor - 3 * DAY, 1, todayFloor), todayFloor - 2 * DAY, '› 单步前进')
  assert.equal(board.shiftBoardDay(todayFloor, -1, todayFloor), todayFloor - DAY, '‹ 向旧不受限')
  // 超龄受保护卡：按 updatedAt 归入对应日期、选中即可见；该日节头出现唯一的「将自动清理」角标
  const overAgeFloor = board.boardDayFloor(now - 40 * DAY)
  assert.ok(board.onBoardDay(now - 40 * DAY, overAgeFloor), '超龄卡归属其 updatedAt 当日')
  assert.ok(board.isOverAgeDay(overAgeFloor, todayFloor), '越过 30 天保留窗的日期出现角标')
  assert.ok(!board.isOverAgeDay(todayFloor, todayFloor) && !board.isOverAgeDay(todayFloor - 5 * DAY, todayFloor), '窗内日期无角标')
  // 改动徽标：有 gitStat 才有数据，无则次行跳过
  assert.deepEqual(board.boardDiffStat('a.ts | 2 +-\nb.ts | 3 +\n2 files changed, 4 insertions(+), 1 deletion(-)'), { files: 2, plus: 4, minus: 1 })
  assert.equal(board.boardDiffStat(undefined), undefined)
  assert.equal(board.boardDiffStat(''), undefined)
  console.log('PASS board: visibility, hidden-parent ancestry, container/member/investigation/delegate cases, date-nav, retention and card grouping')
} finally {
  store?.flush()
  a5Store?.flush()
  delete globalThis.window
  fs.rmSync(temp, { recursive: true, force: true })
}

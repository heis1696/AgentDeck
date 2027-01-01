// Stage 2 smoke: exercise the application creation boundary independently
// from Electron. The same service is used by user, delegate, Goal and handoff
// paths; the checks below focus on metadata, projection and replay behavior.
import fs from 'node:fs'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-task-service-bundles-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sources = [
  ['src/main/task-service.ts', 'service.cjs'],
  ['src/main/store.ts', 'store.cjs'],
  ['src/main/issue-store.ts', 'issues.cjs'],
  ['src/main/runner.ts', 'runner.cjs'],
  ['src/main/goal-controller.ts', 'goal-controller.cjs'],
  ['src/main/goal-store.ts', 'goal-store.cjs']
]

try {
  for (const [source, output] of sources) {
    await build({
      entryPoints: [path.join(root, source)],
      outfile: path.join(bundleDir, output),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron']
    })
  }
  const load = (name) => import(pathToFileURL(path.join(bundleDir, name)).href)
  const [{ TaskService }, { TaskStore }, { IssueStore }, { TaskRunner }, { GoalController }, { GoalStore }] = await Promise.all([
    load('service.cjs'), load('store.cjs'), load('issues.cjs'), load('runner.cjs'), load('goal-controller.cjs'), load('goal-store.cjs')
  ])

  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-task-service-data-'))
  let failed = 0
  const check = (condition, label) => {
    console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
    if (!condition) failed++
  }

  try {
    const store = new TaskStore(data)
    const issueStore = new IssueStore(data)
    const service = new TaskService({ store, issueStore })

    const user = service.create({ title: ' user ', prompt: ' work ', workdir: '' })
    assert.throws(() => service.create({ title: 'predict', prompt: 'work', workdir: '', agentId: ' ag_prediction ' }), /系统内置 Agent/)
    check(user.issueId === `iss_${user.id}`, 'user creation assigns a stable Issue id')
    check(issueStore.get(user.issueId)?.taskId === user.id, 'user creation immediately projects an Issue')
    const runOnly = service.create({ title: 'run only', prompt: 'background', workdir: '', suppressIssue: true })
    const cwd = store.backendCwd(user, true)
    check(cwd !== store.backendCwd(runOnly) && cwd !== process.cwd() && fs.statSync(cwd).isDirectory(), 'unbound tasks have private directories')
    const reopened = new TaskStore(data)
    check(reopened.backendCwd({ ...reopened.get(user.id), sessionId: 'resume' }, true) === cwd, 'unbound resume and compact retain the directory after restart')
    check(store.backendCwd({ ...user, privateCwd: undefined, sessionId: 'old' }, true) === process.cwd(), 'legacy cwd-bound sessions keep their original launch convention')
    check(!runOnly.issueId && !issueStore.get(`iss_${runOnly.id}`), 'suppressIssue stays out of the Issue projection')

    const team = [
      { id: 'lead', name: 'Lead', backend: 'fake', subordinates: ['worker', 'ag_prediction'] },
      { id: 'worker', name: 'Worker', backend: 'fake' },
      { id: 'ag_prediction', name: '预测师', backend: 'fake' }
    ]
    const runner = new TaskRunner(store, new Map(), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }), () => {}, { send: () => {} })
    runner.attachTeam(() => team)
    runner.attachTaskService((input) => service.create(input, 'assignment'))
    const leader = service.create({ title: 'leader', prompt: 'delegate', workdir: '', backend: 'fake', agentId: 'lead' })
    check(await runner.spawnDelegateChild(leader.id, { to: '预测师', prompt: 'inspect file' }) === null,
      'the prediction agent cannot be dispatched even when a stale subordinate list references it')
    const child = await runner.spawnDelegateChild(leader.id, { to: 'Worker', prompt: 'inspect file', reason: 'parallel' })
    check(!!child?.issueId && issueStore.get(child.issueId)?.createdBy === 'agent', 'delegate child uses the service and receives an Issue projection')
    await runner.shutdown()

    const goals = new GoalStore(data)
    let controller
    const controllerTasks = () => store.list()
    controller = new GoalController(goals, {
      createTask: (input) => service.create(input, input.trigger),
      enqueueTask: () => {},
      startTask: (task) => { store.update(task.id, { parked: undefined }); return store.get(task.id) },
      listTasks: controllerTasks,
      cancelTask: () => ({ ok: true }),
      continueTask: () => ({ ok: true }),
      finalizeIssue: () => {}
    })
    const goal = controller.create({
      text: 'two phase', issueId: 'iss_goal_service', completionConditions: ['done'], stopConditions: [],
      maxRuns: 3, maxDurationMs: 60_000, workdir: '', startNow: false
    })
    const phase0 = store.list().find((task) => task.goalId === goal.id)
    check(phase0?.goalId === goal.id && phase0.phaseIndex === 0, 'Goal launchNext uses the unified service with phase metadata')
    store.update(phase0.id, { status: 'running', runId: `run_${phase0.id}`, startedAt: Date.now() })
    controller.onTaskChanged(store.get(phase0.id))
    const handoff = service.createHandoffTask({ sourceTaskId: phase0.id, issueId: goal.issueId, brief: 'phase two', start: 'parked' })
    check(handoff?.goalId === goal.id && handoff.phaseIndex === 1 && handoff.trigger === 'handoff', 'handoff inherits Goal and increments phaseIndex')
    controller.onTaskChanged(handoff)
    store.update(phase0.id, { status: 'done', endedAt: Date.now(), result: 'not done yet' })
    controller.onTaskChanged(store.get(phase0.id))
    check(goals.runs(goal.id).some((run) => run.taskId === phase0.id), 'source phase enters GoalRun projection')
    store.update(handoff.id, { status: 'running', runId: `run_${handoff.id}`, startedAt: Date.now() })
    controller.onTaskChanged(store.get(handoff.id))
    store.update(handoff.id, { status: 'done', endedAt: Date.now(), result: JSON.stringify({ summary: 'done', completedConditions: ['done'], incompleteConditions: [], nextPlan: '', blockers: [] }) })
    controller.onTaskChanged(store.get(handoff.id))
    check(goals.runs(goal.id).some((run) => run.taskId === handoff.id && run.phaseIndex === 1), 'handoff enters GoalRun projection')
    check(controller.get(goal.id)?.status === 'completed', 'linked handoff can complete the Goal')

    const repeated = service.createHandoffTask({ sourceTaskId: phase0.id, issueId: goal.issueId, brief: 'phase two with extra notes', start: 'auto' })
    check(repeated.id === handoff.id && repeated.status === 'done', 'changed wording reuses the completed successor without restarting it')
    const nextPhase = service.createHandoffTask({ sourceTaskId: handoff.id, issueId: goal.issueId, brief: 'phase three', start: 'parked' })
    check(nextPhase.continuesFrom === handoff.id, 'a successor can hand off to the next phase')
    check(service.createHandoffTask({ sourceTaskId: nextPhase.id, issueId: goal.issueId, brief: ' phase   three ', start: 'auto' }) === null, 'identical unnumbered phase cannot hand itself off again')
    store.update(nextPhase.id, { status: 'cancelled' })
    const replacement = service.createHandoffTask({ sourceTaskId: handoff.id, issueId: goal.issueId, brief: 'phase three revised', start: 'parked' })
    check(replacement.id !== nextPhase.id && replacement.status === 'queued' && replacement.parked, 'cancelled successor is an abandoned attempt and may be replaced')
    const numbered = service.createHandoffTask({ sourceTaskId: replacement.id, issueId: goal.issueId, brief: '阶段4：实施', start: 'parked' })
    check(service.createHandoffTask({ sourceTaskId: numbered.id, issueId: goal.issueId, brief: '阶段4待用户确认：补充检查记录', start: 'parked' }) === null, 'same numbered phase is rejected even when the brief grows')
    check(service.createHandoffTask({ sourceTaskId: numbered.id, issueId: goal.issueId, brief: '阶段4.1：下一子阶段', start: 'parked' }) !== null, 'distinct numbered subphase remains a valid handoff')

    const key = `goal_${goal.id}:phase_replay`
    const first = service.create({ title: 'replay', prompt: 'replay', workdir: '', issueId: goal.issueId, goalId: goal.id, phaseIndex: 2, dedupeKey: key })
    const issueCount = issueStore.list().length
    const second = service.create({ title: 'replay', prompt: 'replay', workdir: '', issueId: goal.issueId, goalId: goal.id, phaseIndex: 2, dedupeKey: key })
    check(first.id === second.id && service.deduped(key)?.id === first.id, 'replayed dedupeKey returns the original Task')
    check(issueStore.list().length === issueCount, 'dedupe replay adds no Issue projection')

    // Public request/idempotency aliases map to one durable key. The second
    // request deliberately changes the payload to prove the first Task wins.
    const requestKey = `request_${goal.id}:create`
    const requestTask = service.create({ title: 'request replay', prompt: 'request replay', workdir: '', issueId: goal.issueId, requestId: requestKey })
    const aliasTask = service.create({ title: 'request replay changed', prompt: 'request replay changed', workdir: '', issueId: goal.issueId, idempotencyKey: requestKey })
    check(requestTask.id === aliasTask.id, 'requestId and idempotencyKey aliases dedupe to one Task')
    const parkedRequest = service.create({ title: 'parked request', prompt: 'wait', requestId: 'parked-request', startNow: false })
    const parkedReplay = service.create({ title: 'replayed start', prompt: 'start', idempotencyKey: 'parked-request', startNow: true })
    check(parkedReplay.id === parkedRequest.id && parkedReplay.parked === true && !parkedReplay.manualStartConfirmedAt, 'ordinary idempotent create replay preserves parking and does not fabricate manual confirmation')
    let conflictRejected = false
    try {
      service.create({ title: 'conflict', prompt: 'conflict', workdir: '', requestId: 'request-a', idempotencyKey: 'request-b' })
    } catch {
      conflictRejected = true
    }
    check(conflictRejected, 'conflicting idempotency aliases fail closed')

    // A fresh service/store instance must reconstruct the key from tasks.json;
    // process-local caches alone are insufficient for replay after restart.
    store.flush()
    const reloadedStore = new TaskStore(data)
    const reloadedIssues = new IssueStore(data)
    const reloadedService = new TaskService({ store: reloadedStore, issueStore: reloadedIssues })
    const taskCountAfterRestart = reloadedStore.list().length
    const issueCountAfterRestart = reloadedIssues.list().length
    const replayedAfterRestart = reloadedService.create({ title: 'replay changed', prompt: 'replay changed', workdir: '', issueId: goal.issueId, goalId: goal.id, phaseIndex: 2, dedupeKey: key })
    check(replayedAfterRestart.id === first.id, 'replayed dedupeKey survives a service/store restart')
    const requestReplay = reloadedService.create({ title: 'request restart replay', prompt: 'request restart replay', workdir: '', issueId: goal.issueId, requestId: requestKey })
    check(requestReplay.id === requestTask.id, 'requestId survives a TaskService restart')
    check(reloadedStore.list().length === taskCountAfterRestart && reloadedIssues.list().length === issueCountAfterRestart, 'restart replay adds no Task or Issue projection')

    const reloaded = new TaskStore(data).get(handoff.id)
    check(reloaded?.goalId === goal.id && reloaded.phaseIndex === 1 && reloaded.continuesFrom === phase0.id, 'tasks.json reload preserves handoff metadata')

    // P-1/P-2 防伪与创建期身份解析：外部伪造字段无效；子单/停放接力/Goal 兜底按可信来源冻结；办公室与会议不盖戳
    const forged = service.create({
      title: 'forged', prompt: 'forged', workdir: '',
      dispatchId: 'dsp_fake', requestSpanId: 'rsp_fake', segmentId: 'seg_fake', dispatchLedger: { v: 1, spans: [], records: [] },
      delegateOwnerRunId: 'run_fake_owner'
    })
    check(!forged.dispatchId && !forged.requestSpanId && !forged.segmentId && !forged.dispatchLedger && !forged.delegateOwnerRunId, 'ordinary create ignores forged P-1/P-2 identity fields (including delegateOwnerRunId)')
    const p1Leader = service.create({ title: 'p1 leader', prompt: 'work', workdir: '' })
    store.update(p1Leader.id, { requestSpanId: 'rsp_ts_1', segmentId: `seg_${p1Leader.id}` })
    const p1DevChild = service.createChildTask({
      parentTaskId: p1Leader.id, title: 'p1 child', prompt: 'sub', backend: 'zcode',
      dispatchId: 'dsp_ts_1', requestSpanId: 'rsp_ts_1', segmentId: `seg_${p1Leader.id}`
    })
    check(p1DevChild.dispatchId === 'dsp_ts_1' && p1DevChild.requestSpanId === 'rsp_ts_1' && p1DevChild.segmentId === `seg_${p1Leader.id}`, 'createChildTask persists trusted dispatch identity')
    const p1InvChild = service.createChildTask({ parentTaskId: p1Leader.id, title: 'p1 inv', prompt: 'read', backend: 'zcode', investigation: true, suppressIssue: true })
    check(p1InvChild.requestSpanId === 'rsp_ts_1' && p1InvChild.segmentId === `seg_${p1Leader.id}` && !p1InvChild.dispatchId, 'investigation child inherits parent span and segment')
    const p1ParkedHandoff = service.createHandoffTask({ sourceTaskId: p1Leader.id, issueId: p1Leader.issueId, brief: 'p1 next stage', start: 'parked' })
    store.update(p1Leader.id, { requestSpanId: 'rsp_ts_2' })
    check(store.get(p1ParkedHandoff.id)?.requestSpanId === 'rsp_ts_1' && store.get(p1ParkedHandoff.id)?.segmentId === `seg_${p1ParkedHandoff.id}`, 'parked handoff keeps creation-time span even after source opens a new span')
    const p1Goal0 = service.create({ title: 'p1 g0', prompt: 'g0', workdir: '', goalId: 'goal_p1_id', phaseIndex: 0 })
    check(!p1Goal0.requestSpanId, 'Goal phase 0 is not stamped at creation')
    store.update(p1Goal0.id, { requestSpanId: 'rsp_g_1', segmentId: `seg_${p1Goal0.id}` })
    const p1Goal1 = service.create({ title: 'p1 g1', prompt: 'g1', workdir: '', goalId: 'goal_p1_id', phaseIndex: 1 })
    check(p1Goal1.requestSpanId === 'rsp_g_1' && p1Goal1.segmentId === `seg_${p1Goal1.id}`, 'Goal fallback phase inherits latest stamped span under same goalId')
    const p1Office = service.create({ title: 'L·办公室', prompt: 'o', workdir: '', suppressIssue: true, officeAgentId: 'lead' })
    const p1Meeting = service.create({ title: 'M', prompt: 'm', workdir: '', meetingId: 'mtg_p1', meetingTaskRole: 'container', goalId: 'goal_p1_id' })
    check(!p1Office.requestSpanId && !p1Office.segmentId && !p1Meeting.requestSpanId && !p1Meeting.segmentId, 'office and meeting tasks are never stamped')

    // 按需读取 tx.list()：普通建单不触发全量列表；同时带 dedupeKey 与 goalId 时事务内只取一次并复用
    let txListCalls = 0
    const countedStore = new Proxy(store, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (fn) => target.transaction((tx) => fn(new Proxy(tx, {
            get(txTarget, txProp) {
              if (txProp === 'list') {
                return () => {
                  txListCalls += 1
                  return txTarget.list()
                }
              }
              const txVal = txTarget[txProp]
              return typeof txVal === 'function' ? txVal.bind(txTarget) : txVal
            }
          })))
        }
        const val = target[prop]
        return typeof val === 'function' ? val.bind(target) : val
      }
    })
    const countedService = new TaskService({ store: countedStore, issueStore })
    txListCalls = 0
    countedService.create({ title: 'plain no-list', prompt: 'work', workdir: '' })
    check(txListCalls === 0, 'ordinary create without dedupeKey or goalId does not call tx.list()')
    txListCalls = 0
    const goalWithDedupe = countedService.create({
      title: 'goal with dedupe', prompt: 'g2', workdir: '',
      goalId: 'goal_p1_id', phaseIndex: 2, dedupeKey: 'goal_p1_id:phase2_once'
    })
    check(txListCalls === 1 && goalWithDedupe.requestSpanId === 'rsp_g_1', 'create with both dedupeKey and goalId reuses one tx.list() call inside the transaction')
    txListCalls = 0
    const goalNoDedupe = countedService.create({
      title: 'goal no dedupe', prompt: 'g3', workdir: '',
      goalId: 'goal_p1_id', phaseIndex: 3
    })
    check(txListCalls === 1 && goalNoDedupe.requestSpanId === 'rsp_g_1', 'Goal fallback create without dedupeKey calls tx.list() once')

    // Continuous construction uses the existing same-Issue phase transition.
    const relayRoot = service.create({ title: 'phases', prompt: 'Implement phase 1 and 2', continuousRelay: true })
    const next = { sourceTaskId: relayRoot.id, issueId: relayRoot.issueId, brief: '阶段 2/2 完成验证并交付', start: 'auto' }
    const phase = service.resolveHandoffTask(next)
    check(relayRoot.continuousRelay && !relayRoot.goalId && phase?.created && phase.task.continuousRelay
      && phase.task.issueId === relayRoot.issueId && phase.task.continuesFrom === relayRoot.id && !phase.task.parked,
      'continuous relay reaches a fresh phase of the same Issue without a Goal')
    check(service.resolveHandoffTask(next)?.created === false, 'continuous relay replays cannot enqueue a second phase')
    // A4：先到的待答/待发输入优先于新接力——无有效后继时阻断建后继，清空后放行；已有后继重放幂等
    const a4Source = service.create({ title: 'a4 source', prompt: 'phase work', workdir: '' })
    store.update(a4Source.id, { pendingFollowUps: [{ id: 'pfu_a4', content: '先到的追问', createdAt: Date.now() }] })
    const a4Input = { sourceTaskId: a4Source.id, issueId: a4Source.issueId, brief: '阶段2：A4 阻断验证', start: 'parked' }
    check(service.resolveHandoffTask(a4Input) === null, 'queued follow-ups block creating a new handoff successor')
    check((store.get(a4Source.id)?.pendingFollowUps?.length ?? 0) === 1, 'blocked handoff leaves the pending queue untouched')
    store.update(a4Source.id, {
      pendingQuestion: {
        questionId: 'q_a4', status: 'pending', title: '选择', description: '请选择', createdAt: Date.now(),
        questions: [{ question: '选择', options: [{ label: 'A', recommended: true }], multiSelect: false, allowCustom: true }]
      }
    })
    check(service.resolveHandoffTask(a4Input) === null, 'a pending question blocks creating a new handoff successor')
    store.update(a4Source.id, { pendingQuestion: { ...store.get(a4Source.id)?.pendingQuestion, status: 'answered' }, pendingFollowUps: undefined })
    const a4Successor = service.createHandoffTask(a4Input)
    check(!!a4Successor && a4Successor.continuesFrom === a4Source.id, 'cleared pending input allows the handoff again')
    store.update(a4Source.id, { pendingFollowUps: [{ id: 'pfu_a4_replay', content: '后继已存在后的新消息', createdAt: Date.now() }] })
    const a4Replay = service.resolveHandoffTask(a4Input)
    check(a4Replay?.created === false && a4Replay.task.id === a4Successor?.id, 'existing successor replay stays idempotent even with pending input')
    const isolated = service.create({ title: 'child', prompt: 'work', parentTaskId: relayRoot.id, continuousRelay: true })
    const goalOnly = service.create({ title: 'goal', prompt: 'work', goalId: 'separate_goal', continuousRelay: true })
    check(!isolated.continuousRelay && !goalOnly.continuousRelay && !user.continuousRelay, 'other tasks keep their own execution policy')
    store.flush()
    const restored = new TaskStore(data, { recoverRunning: false })
    check(phase && restored.get(phase.task.id)?.continuousRelay === true, 'phase policy survives reopening the store')

    // 内存额度数据模型：普通根任务显式 memoryBudget（parseMemoryBudget 严校验）、派生血缘
    // （子单/接力/fork/Goal 阶段）不继承也不收显式注入、幂等重放不覆盖原值；内部审批凭据
    // memoryBudgetRequest 仅 store 内部事务与恢复可写、建单面不收注入，重载按
    // isMemoryBudgetRequest 清洗脏结构，清空后的重载保持已清空。
    const budgetRoot = service.create({ title: 'budget root', prompt: 'work', workdir: '', memoryBudget: { processGiB: 2, treeGiB: 8 } })
    check(budgetRoot.memoryBudget?.processGiB === 2 && budgetRoot.memoryBudget?.treeGiB === 8, 'ordinary root task persists an explicit memoryBudget')
    const invalidBudgets = [
      { processGiB: -1, treeGiB: 8 },
      { processGiB: 10, treeGiB: 8 },
      { processGiB: 1, treeGiB: 2 ** 23 + 1 },
      { processGiB: 1, treeGiB: 8, forged: true },
      { processGiB: '2', treeGiB: 8 },
      '8 GiB'
    ]
    for (const bad of invalidBudgets) {
      let rejected = false
      try { service.create({ title: 'bad budget', prompt: 'work', workdir: '', memoryBudget: bad }) } catch { rejected = true }
      check(rejected, `invalid memoryBudget fails closed: ${JSON.stringify(bad)}`)
    }
    check(!service.create({ title: 'null budget', prompt: 'work', workdir: '', memoryBudget: null }).memoryBudget, 'null memoryBudget is treated as absent')

    const budgetChild = service.createChildTask({ parentTaskId: budgetRoot.id, title: 'budget child', prompt: 'sub', backend: 'zcode' })
    check(!budgetChild.memoryBudget, 'delegate child does not inherit the root memoryBudget')
    const budgetHandoff = service.createHandoffTask({ sourceTaskId: budgetRoot.id, issueId: budgetRoot.issueId, brief: 'budget next phase', start: 'parked' })
    check(!!budgetHandoff && !budgetHandoff.memoryBudget, 'relay successor does not inherit the source memoryBudget')
    const budgetFork = service.create({ title: 'budget fork', prompt: 'fork', workdir: '', forkedFromTaskId: budgetRoot.id })
    check(!budgetFork.memoryBudget, 'fork does not inherit the source memoryBudget')
    const goalPhase = service.create({ title: 'budget goal phase', prompt: 'g', workdir: '', goalId: 'goal_budget_chain', phaseIndex: 1, memoryBudget: { processGiB: 4, treeGiB: 16 } })
    check(!goalPhase.memoryBudget, 'explicit memoryBudget on derived lineage (fork/goal phase) is not applied')

    const budgetKey = 'budget_dedupe_once'
    const budgetFirst = service.create({ title: 'budget dedupe', prompt: 'work', workdir: '', memoryBudget: { processGiB: 2, treeGiB: 8 }, dedupeKey: budgetKey })
    const budgetReplay = service.create({ title: 'budget dedupe', prompt: 'work', workdir: '', memoryBudget: { processGiB: 3, treeGiB: 6 }, dedupeKey: budgetKey })
    check(budgetReplay.id === budgetFirst.id && budgetReplay.memoryBudget?.processGiB === 2 && budgetReplay.memoryBudget?.treeGiB === 8, 'idempotent replay does not overwrite the original memoryBudget')

    const approval = {
      requestId: 'req_budget_1', scopeVersion: 'a'.repeat(64), runId: 'run_budget_child_1', parentTaskId: budgetRoot.id,
      parentRunId: 'run_budget_root_1', budget: { processGiB: 3, treeGiB: 6 }, reason: '子单编译需要更大内存', expiresAt: Date.now() + 60_000
    }
    check(!service.create({ title: 'injected credential', prompt: 'work', workdir: '', memoryBudgetRequest: approval }).memoryBudgetRequest, 'TaskService create cannot inject the approval credential')
    check(!store.create({ title: 'raw injected', prompt: 'work', workdir: '', backend: 'zcode', memoryBudgetRequest: approval }).memoryBudgetRequest, 'TaskStore.create whitelist drops the injected approval credential')
    const savedRequest = store.update(budgetRoot.id, { memoryBudgetRequest: approval })
    check(savedRequest?.memoryBudgetRequest?.requestId === 'req_budget_1', 'store transaction update persists the internal approval credential')
    store.flush()
    const withCredential = new TaskStore(data).get(budgetRoot.id)
    check(withCredential?.memoryBudget?.processGiB === 2 && withCredential?.memoryBudgetRequest?.requestId === 'req_budget_1', 'memoryBudget and approval credential survive tasks.json reload')
    const clearedRequest = store.update(budgetRoot.id, { memoryBudgetRequest: undefined })
    check(!clearedRequest?.memoryBudgetRequest, 'store transaction update can clear the internal approval credential')
    store.update(budgetFirst.id, { memoryBudget: { processGiB: 5, treeGiB: 5 } })
    const clearable = service.create({ title: 'clearable budget', prompt: 'work', workdir: '', memoryBudget: { processGiB: 1, treeGiB: 4 } })
    store.update(clearable.id, { memoryBudget: undefined })
    store.flush()
    const budgetReloaded = new TaskStore(data)
    check(budgetReloaded.get(budgetRoot.id)?.memoryBudget?.processGiB === 2, 'memoryBudget survives tasks.json reload')
    check(budgetReloaded.get(budgetFirst.id)?.memoryBudget?.processGiB === 5, 'updated memoryBudget survives tasks.json reload')
    check(!budgetReloaded.get(budgetRoot.id)?.memoryBudgetRequest, 'cleared approval credential stays cleared after reload')
    check(!budgetReloaded.get(clearable.id)?.memoryBudget, 'cleared memoryBudget stays cleared after reload')
    check(!budgetReloaded.get(budgetChild.id)?.memoryBudget, 'derived tasks stay budget-free after reload')

    const indexPath = path.join(data, 'tasks', 'tasks.json')
    const indexRaw = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
    const dirtyRoot = indexRaw.tasks.find((entry) => entry.id === budgetRoot.id)
    dirtyRoot.memoryBudget = { processGiB: 1, treeGiB: 8, forged: 'extra-key' }
    dirtyRoot.memoryBudgetRequest = { requestId: '', runId: '', forged: true }
    fs.writeFileSync(indexPath, JSON.stringify(indexRaw))
    const dirtyReload = new TaskStore(data)
    check(!dirtyReload.get(budgetRoot.id)?.memoryBudget && !dirtyReload.get(budgetRoot.id)?.memoryBudgetRequest, 'dirty memoryBudget and credential structures are dropped on reload')
    check(dirtyReload.get(budgetFirst.id)?.memoryBudget?.processGiB === 5, 'valid memoryBudget on sibling tasks survives the same dirty reload')

    // Runner notes append asynchronously flushed snapshots; drain them before
    // removing the temporary directory so no timer can write after cleanup.
    store.flush()
    await sleep(40)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
  if (failed) process.exitCode = 1
  else console.log('\nTASK SERVICE SMOKE PASSED')
} finally {
  fs.rmSync(bundleDir, { recursive: true, force: true })
}

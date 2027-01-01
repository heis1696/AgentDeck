// Execution-ownership repair smoke: the cases the review called out after the
// first ownership pass.
//
//   1. two stores: A's initial backend.start resolves only after B replaced the
//      run -> the session is closed, never installed, and A's scheduler slot is
//      released without waiting for the turn timeout
//   2. the same race on the resume path (no live session, task.sessionId set)
//   3. delegation through the real flow (TaskRunner.enqueue -> first-run ->
//      completeTurn -> TurnCoordinator -> createDelegationSession): a run
//      replaced before its response is processed spawns no child, pushes no
//      host event, writes no round count and no delegation event; a replaced
//      leader waiting on a child never refills its session;
//      createDelegationSession itself refuses a replaced expected
//   4. a doom-loop permission answered after a replacement must not clear the
//      replacement run's guard window
//   5. sidecar events.append authorizes the caller-captured run/owner, not the
//      latest record
//   6. startup reconciliation does not use a log tail captured before the run
//      was replaced
//   7. desktop task notices format the runner output and focus the current window
//
// Everything runs against temporary data directories with fake backends. The
// only real child process is the provably dead execution owner.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

// Read at module init by the runner bundle: keep the idle sentinel far away so
// every release below is the runner's own doing, not a timeout verdict.
process.env.AGENTDECK_TURN_IDLE_MS = '60000'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ownership-repair-'))
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ownership-repair-data-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK  ' : 'FAIL'} ${label}`)
  if (!condition) failed++
}
const section = (label) => console.log(`\n${label}`)

async function until(predicate, timeoutMs = 15000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() > deadline) return false
    await sleep(stepMs)
  }
}

async function loadBundles() {
  const files = [
    ['src/main/store.ts', 'store.cjs'],
    ['src/main/runner.ts', 'runner.cjs'],
    ['src/main/persistence.ts', 'persistence.cjs'],
    ['src/main/delegate.ts', 'delegate.cjs'],
    ['src/main/handoff.ts', 'handoff.cjs'],
    ['src/main/sidecar-server.ts', 'sidecar-server.cjs']
  ]
  for (const [source, output] of files) {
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
  const [store, runner, persistence, delegate, handoff, sidecar] = await Promise.all([
    load('store.cjs'), load('runner.cjs'), load('persistence.cjs'), load('delegate.cjs'), load('handoff.cjs'), load('sidecar-server.cjs')
  ])
  return {
    TaskStore: store.TaskStore,
    TaskRunner: runner.TaskRunner,
    persistence,
    createDelegationSession: delegate.createDelegationSession,
    reconcileStartupTasks: handoff.reconcileStartupTasks,
    startSidecarServer: sidecar.startSidecarServer
  }
}

function makeDir(name) {
  const dir = path.join(dataRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Replace the observed running run with a fresh one owned by another store. */
function replaceRun(store, taskId, runId, owner) {
  const current = store.get(taskId)
  const observed = { status: 'running', runId: current.runId, executionOwner: current.executionOwner }
  store.updateIf(taskId, observed, { status: 'cancelled', endedAt: Date.now() })
  store.updateIf(taskId, { status: 'cancelled', runId: current.runId, executionOwner: current.executionOwner }, { status: 'queued', runId: undefined, executionOwner: undefined, sessionId: undefined })
  return store.claimRun(taskId, { status: 'queued' }, runId, owner)
}

/** End the observed run and requeue the task, leaving the next claim to the runner. */
function releaseRun(store, taskId) {
  const current = store.get(taskId)
  store.updateIf(taskId, { status: 'running', runId: current.runId, executionOwner: current.executionOwner }, { status: 'cancelled', endedAt: Date.now() })
  return store.updateIf(taskId, { status: 'cancelled', runId: current.runId, executionOwner: current.executionOwner }, { status: 'queued', runId: undefined, executionOwner: undefined, sessionId: undefined })
}

/** A real, provably dead execution identity: observe a live child, then stop it. */
async function deadExecutionOwner(persistence) {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true })
  let observed
  for (let i = 0; i < 200; i++) {
    observed = persistence.probeProcess(child.pid)
    if (observed.state === 'alive' && observed.instance) break
    await sleep(50)
  }
  if (observed?.state !== 'alive' || !observed.instance) {
    child.kill()
    throw new Error(`cannot observe a strong child process identity on ${process.platform}`)
  }
  child.kill()
  await new Promise((resolve) => child.on('exit', resolve))
  const owner = { pid: child.pid, instance: observed.instance, token: 'dead-repair-owner', leaseExpiresAt: Date.now() - 60_000 }
  if (persistence.processOwnerState(owner) !== 'dead') throw new Error('the stopped child is not proven dead; refusing to build the fixture')
  return owner
}

async function loadNotifications() {
  // Exercise the real notification click path without a desktop or permission dialog.
  const electronStub = path.join(bundleDir, 'notification-stub.mjs')
  fs.writeFileSync(electronStub, `
    import { EventEmitter } from 'node:events'
    export class Notification extends EventEmitter {
      static isSupported() { return true }
      constructor(options) { super(); this.options = options }
      show() { Notification.shown.push(this) }
      static shown = []
    }
  `)
  const notifierFile = path.join(bundleDir, 'notifier.cjs')
  await build({
    stdin: {
      contents: `
        export { createRunnerTaskNotifier, createAutomationNotifier } from './src/main/index/system-notifications'
        export { taskNoticeSummary } from './src/shared/task-notice'
        export { Notification } from 'electron'
      `,
      resolveDir: root
    },
    alias: { electron: electronStub }, outfile: notifierFile, bundle: true, platform: 'node', format: 'cjs'
  })
  return import(pathToFileURL(notifierFile).href)
}

async function main() {
  const { TaskStore, TaskRunner, persistence, createDelegationSession, reconcileStartupTasks, startSidecarServer } = await loadBundles()
  const { createRunnerTaskNotifier, createAutomationNotifier, taskNoticeSummary, Notification } = await loadNotifications()
  const opts = (extra = {}) => () => ({ concurrency: 1, mode: 'yolo', notify: false, workerConcurrency: 1, ...extra })

  // ------------------------------------------------ 1. delayed initial start
  section('[1] a delayed initial start that lost its run is closed, not installed')
  {
    const dir = makeDir('delayed-start')
    const storeA = new TaskStore(dir, { recoverRunning: false })
    const storeB = new TaskStore(dir, { recoverRunning: false })
    let releaseStart
    const startGate = new Promise((resolve) => { releaseStart = resolve })
    const closed = []
    const delayed = {
      id: 'delayed',
      label: 'delayed',
      async probe() { return { ok: true, detail: 'delayed' } },
      async start() {
        await startGate
        return { sessionId: 'sess_delayed', async send() {}, async stop() { closed.push('stop') }, async close() { closed.push('close') } }
      }
    }
    // concurrency 1: the second queued task can only start once the abandoned
    // run's scheduler slot is actually released.
    const runnerA = new TaskRunner(storeA, new Map([[delayed.id, delayed]]), opts())
    const first = storeA.create({ title: 'delayed first', prompt: 'go', workdir: '', backend: delayed.id })
    runnerA.enqueue(first)
    check(await until(() => { const t = storeB.get(first.id); return !!t?.executionOwner && !!t.runId }), 'the first run committed its claim before start resolved')
    const owner2 = persistence.createExecutionOwner()
    check(!!replaceRun(storeB, first.id, 'run_replacement_start', owner2), 'another instance replaces the run while the start is pending')

    releaseStart()
    check(await until(() => closed.includes('close')), 'the late session is closed as-is')
    check(runnerA.sessionCount() === 0, 'the late session is never installed in memory')
    const replaced = storeB.get(first.id)
    check(replaced.status === 'running' && replaced.runId === 'run_replacement_start', 'the replacement run keeps ownership')
    check(replaced.sessionId === undefined, 'the abandoned start did not bind its session id to the replacement run')
    // concurrency 1: the abandoned run held the only slot until it returned, so
    // a queued task can only start once that slot was actually released.
    const second = storeB.create({ title: 'delayed second', prompt: 'go', workdir: '', backend: delayed.id })
    runnerA.enqueue(storeB.get(second.id))
    check(await until(() => { const s = storeB.get(second.id)?.status; return s === 'running' || s === 'done' }), 'the scheduler slot was released without waiting for the turn timeout')
    await runnerA.shutdown()
  }

  // ------------------------------------------------------- 2. delayed resume
  section('[2] a delayed resume start that lost its run is closed, not installed')
  {
    const dir = makeDir('delayed-resume')
    const storeA = new TaskStore(dir, { recoverRunning: false })
    const storeB = new TaskStore(dir, { recoverRunning: false })
    let releaseResume
    const resumeGate = new Promise((resolve) => { releaseResume = resolve })
    let resumePending = false
    const closed = []
    const resumeBackend = {
      id: 'resume',
      label: 'resume',
      supportsResume: true, // followUp 走 resume 重建通路
      async probe() { return { ok: true, detail: 'resume' } },
      async start({ resumeSessionId }) {
        if (resumeSessionId) {
          resumePending = true
          await resumeGate
        }
        return { sessionId: 'sess_resumed', async send() {}, async stop() { closed.push('stop') }, async close() { closed.push('close') } }
      }
    }
    const runnerA = new TaskRunner(storeA, new Map([[resumeBackend.id, resumeBackend]]), opts())
    const task = storeA.create({ title: 'resume', prompt: 'go', workdir: '', backend: resumeBackend.id })
    storeA.update(task.id, { status: 'done', endedAt: Date.now(), result: 'first pass', sessionId: 'sess_previous', runId: 'run_previous' })
    const pending = runnerA.followUp(task.id, 'continue please')
    check(await until(() => resumePending), 'the resume start is pending')
    const owner2 = persistence.createExecutionOwner()
    check(!!replaceRun(storeB, task.id, 'run_replacement_resume', owner2), 'another instance replaces the run while the resume is pending')
    releaseResume()
    const outcome = await pending
    check(outcome.ok === false, `the abandoned resume reports failure (got ${JSON.stringify(outcome)})`)
    check(await until(() => runnerA.sessionCount() === 0), 'the resumed session is never installed in memory')
    check(closed.includes('close'), 'the late resume session is closed')
    const replaced = storeB.get(task.id)
    check(replaced.runId === 'run_replacement_resume', 'the replacement run keeps ownership after the delayed resume')
    check(replaced.sessionId === undefined, 'the abandoned resume did not rebind the session id')
    await runnerA.shutdown()
  }

  // ---------------------------------------- 3. delegation through the real flow
  // 正式流程：TaskRunner.enqueue → runner/first-run/run.ts → completeTurn →
  // TurnCoordinator → createDelegationSession。三种情形各保护一条归属防线：
  // a. 首回合进行中被替换：迟到回复不建子单、不推宿主事件、不写轮次/派单事件；
  // b. 等待子单期间被替换：子单终局后旧运行不向会话回灌，也不写事件/轮次；
  // c. createDelegationSession 直连拒绝已替换的 expected。
  section('[3] a replaced run drives no delegation through the real flow')
  {
    const team = [
      { id: 'ag_lead', name: 'Lead', backend: 'fake', role: '领队', subordinates: ['ag_worker'] },
      { id: 'ag_worker', name: 'Worker', backend: 'fake' }
    ]
    // parseDelegates 以标记体为派单指令（prompt= 属性不参与解析），台账登记键必须同源
    const leaderReply = '<delegate to="Worker" reason="split">do the work</delegate>'
    const makeLeaderBackend = (sessionId, gate, sent, closed) => ({
      id: 'fake',
      label: 'fake',
      async probe() { return { ok: true, detail: 'fake' } },
      async start({ events }) {
        await gate
        events.onEvent({ ts: Date.now(), kind: 'final', text: leaderReply })
        events.onTurnEnd({ ok: true, response: '已派单，等待队员汇报。', delegationText: leaderReply })
        return { sessionId, async send(content) { sent.push(content) }, async stop() {}, async close() { closed.push('close') } }
      }
    })
    const trackHostEvents = () => {
      const pushed = []
      return { pushed, ports: { send: (channel, payload) => { if (channel === 'task:event') pushed.push(payload) } } }
    }
    const waitClaimed = (storeB, taskId) => until(() => { const t = storeB.get(taskId); return t?.status === 'running' && !!t.runId && !!t.executionOwner })

    // ------------------------------------------- a. replaced mid first turn
    {
      const dir = makeDir('delegate-replaced-first-turn')
      const storeA = new TaskStore(dir, { recoverRunning: false })
      const storeB = new TaskStore(dir, { recoverRunning: false })
      const closed = []
      const sent = []
      let releaseTurn
      const turnGate = new Promise((resolve) => { releaseTurn = resolve })
      const { pushed, ports } = trackHostEvents()
      const runnerA = new TaskRunner(storeA, new Map([['fake', makeLeaderBackend('sess_leader_a', turnGate, sent, closed)]]), opts(), undefined, ports)
      runnerA.attachTeam(() => team)
      const leader = storeA.create({ title: 'leader', prompt: 'plan', workdir: '', backend: 'fake', agentId: 'ag_lead' })
      runnerA.enqueue(leader)
      check(await waitClaimed(storeB, leader.id), 'the leader run is claimed')
      const owner2 = persistence.createExecutionOwner()
      check(!!replaceRun(storeB, leader.id, 'run_leader_2', owner2), 'the run is replaced before its response is processed')
      const pushedAtReplace = pushed.length
      releaseTurn()
      check(await until(() => !runnerA.activeRuns.has(leader.id)), 'the stale first turn flow ends without waiting for the turn timeout')
      check(closed.includes('close'), 'the abandoned launch closes the unbound late session instead of installing it')
      check(runnerA.sessionCount() === 0, 'the abandoned session is never installed in memory')
      const after = storeB.get(leader.id)
      const events = storeA.readEvents(leader.id)
      check(storeB.list().filter((task) => task.parentTaskId === leader.id).length === 0, 'a stale first turn dispatches nothing from the replaced run (no child spawned)')
      check(pushed.length === pushedAtReplace, 'a stale first turn emits no host-side events after the replacement')
      check(after.status === 'running' && after.runId === 'run_leader_2', 'the replacement run keeps ownership')
      check(after.roundsUsed === undefined, 'no round count is written to the replacement run')
      check(!events.some((event) => (event.text ?? '').includes('第 1 轮')), 'no delegation event is written to the replacement run')
      check(sent.length === 0, 'the stale first turn never speaks through the leader session again')
      await runnerA.shutdown()
    }

    // -------------------------------------- b. replaced while waiting on a child
    {
      const dir = makeDir('delegate-replaced-waiting')
      const storeA = new TaskStore(dir, { recoverRunning: false })
      const storeB = new TaskStore(dir, { recoverRunning: false })
      const closed = []
      const sent = []
      let releaseTurn
      const turnGate = new Promise((resolve) => { releaseTurn = resolve })
      const { pushed, ports } = trackHostEvents()
      const runnerA = new TaskRunner(storeA, new Map([['fake', makeLeaderBackend('sess_leader_b', turnGate, sent, closed)]]), opts(), undefined, ports)
      runnerA.attachTeam(() => team)
      const leader = storeA.create({ title: 'leader', prompt: 'plan', workdir: '', backend: 'fake', agentId: 'ag_lead' })
      runnerA.enqueue(leader)
      check(await waitClaimed(storeB, leader.id), 'the leader run is claimed (waiting case)')
      // 首回合结束前登记一张预建子单（外部结构化通道同款入口）：首回合结束时由委派会话
      // 收编进 pendingChildren 并进入等待；dispatchHold 保证调度器绝不见到这张手工子单。
      const child = storeA.create({
        title: 'Worker: do the work', prompt: 'do the work', workdir: '', backend: 'fake', agentId: 'ag_worker',
        parentTaskId: leader.id, delegateSourceRunId: storeA.get(leader.id)?.runId, dispatchHold: true
      })
      check(runnerA.delegateLedger.recordExternalSpawn(leader.id, { to: 'Worker', prompt: 'do the work' }, child.id) === false, 'a pre-built child is registered before the first turn ends')
      releaseTurn()
      // Task.suspended 只在写入方实例的内存态可见（持久层 canonical 字段表不含该字段），等待观测走 storeA
      check(await until(() => storeA.get(leader.id)?.suspended?.reason === 'delegating'), 'the leader enters the delegation wait on the pre-built child')
      const owner2 = persistence.createExecutionOwner()
      check(!!replaceRun(storeB, leader.id, 'run_leader_2', owner2), 'the run is replaced while the leader waits on the child')
      const pushedAtReplace = pushed.length
      const eventsAtReplace = storeA.readEvents(leader.id).length
      storeB.update(child.id, { status: 'done', result: 'worker finished', endedAt: Date.now(), runId: 'run_child_b', executionOwner: owner2 })
      check(await until(() => !runnerA.activeRuns.has(leader.id)), 'the settled child wakes the abandoned wait and the flow ends')
      const after = storeB.get(leader.id)
      const events = storeA.readEvents(leader.id)
      check(after.status === 'running' && after.runId === 'run_leader_2', 'the replacement run keeps ownership after the child settled')
      check(sent.length === 0, 'the stale wait never refills the leader session (sends ' + sent.length + ')')
      check(events.length === eventsAtReplace, 'the stale wait writes no event after the replacement')
      check(after.roundsUsed === undefined, 'the stale wait writes no round count to the replacement run')
      check(pushed.length === pushedAtReplace, 'the stale wait emits no host-side events after the replacement')
      await runnerA.shutdown()
    }

    // ------------------------------- c. session creation refuses a replaced expected
    {
      const dir = makeDir('delegate-replaced-session-refusal')
      const storeA = new TaskStore(dir, { recoverRunning: false })
      const storeB = new TaskStore(dir, { recoverRunning: false })
      const leader = storeA.create({ title: 'leader', prompt: 'plan', workdir: '', backend: 'fake', agentId: 'ag_lead' })
      const owner1 = persistence.createExecutionOwner()
      check(!!storeA.claimRun(leader.id, { status: 'queued' }, 'run_leader_1', owner1), 'the leader run is claimed (session case)')
      const expected = { status: 'running', runId: 'run_leader_1', executionOwner: owner1 }
      const owner2 = persistence.createExecutionOwner()
      check(!!replaceRun(storeB, leader.id, 'run_leader_2', owner2), 'the run is replaced before the delegation session is created')
      const pushed = []
      const tasksBefore = storeB.list().length
      const eventsBefore = storeA.readEvents(leader.id).length
      const session = await createDelegationSession(leader.id, { sessionId: 'sess_refused', async send() {}, async stop() {}, async close() {} }, expected, {
        store: storeA,
        runner: { peekDelegateRejections: () => [], hasPendingRetry: () => false },
        getTeam: () => team,
        opts: () => ({ mode: 'yolo', notify: false, maxParallel: 1, maxRounds: 2 }),
        pushTask: () => {},
        pushEvent: (_taskId, event) => pushed.push(event)
      })
      check(session === null, 'createDelegationSession refuses a replaced expected with null')
      check(storeB.list().length === tasksBefore, 'the refused session creates no child task')
      check(pushed.length === 0, 'the refused session emits no host-side events')
      check(storeA.readEvents(leader.id).length === eventsBefore, 'the refused session writes no event')
    }
  }

  // ------------------------------------ 4. permission answered after a swap
  section('[4] a stale doom-loop approval cannot clear the replacement guard')
  {
    const dir = makeDir('permission-swap')
    const storeA = new TaskStore(dir, { recoverRunning: false })
    const storeB = new TaskStore(dir, { recoverRunning: false })
    const prompts = []
    const focused = []
    const notify = createRunnerTaskNotifier({
      getAgentName: () => undefined,
      getMainWindow: () => ({
        show: () => focused.push('show'), focus: () => focused.push('focus'),
        webContents: { send: (channel, id) => focused.push(channel, id) }
      })
    })
    let starts = 0
    let latestEvents = null
    const signature = { text: 'Bash', args: '{"cmd":"ls"}' }
    const toolEvent = () => ({ ts: Date.now(), kind: 'tool', text: signature.text, data: { phase: 'started', args: signature.args } })
    const backend = {
      id: 'perm',
      label: 'perm',
      async probe() { return { ok: true, detail: 'perm' } },
      async start({ events }) {
        starts++
        latestEvents = events
        // Run 1 trips the guard immediately; run 2 needs the stale answer to
        // arrive between its second and third identical call.
        const count = starts === 1 ? 3 : 2
        for (let i = 0; i < count; i++) events.onEvent(toolEvent())
        return { sessionId: `sess_perm_${starts}`, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runnerA = new TaskRunner(
      storeA,
      new Map([[backend.id, backend]]),
      opts({ concurrency: 2, doomLoopThreshold: 3, notify: true }),
      undefined,
      // Only fresh requests matter; the broker republishes settled ones with a
      // resolution through the same channel.
      { notify, send: (channel, payload) => { if (channel === 'task:permission' && !payload.request?.resolution) prompts.push(payload.request) } }
    )
    const task = storeA.create({ title: 'perm', prompt: 'go', workdir: '', backend: backend.id, goalId: 'goal_perm' })
    runnerA.enqueue(task)
    check(await until(() => prompts.length === 1), 'run 1 trips the doom-loop guard')
    const reminders = () => Notification.shown.filter(n => n.options.title.includes('等待权限审批'))
    check(reminders().length === 1 && !JSON.stringify(reminders()[0].options).includes('cmd'), 'pending approval shows a single reminder without tool input')
    reminders()[0].emit('click')
    check(focused.join(',') === ['show', 'focus', 'task:focus', task.id].join(','), 'clicking the reminder opens the requesting task')
    // End the observed run and let the same runner claim the replacement, so the
    // stale answer and the replacement guard window live in one runner instance.
    check(!!releaseRun(storeB, task.id), 'the run is replaced while the approval is pending')
    runnerA.enqueue(storeB.get(task.id))
    check(await until(() => starts === 2), 'the replacement run starts in the same runner')

    const approve = ({ brokerId, requestToken }) => runnerA.resolvePermission({
      brokerId, requestToken, decision: { decision: 'allow', optionId: 'allow' }
    })
    const stale = prompts[0]
    const resolved = approve(stale)
    check(resolved.ok === false, `the stale approval is rejected (got ${JSON.stringify(resolved)})`)
    await sleep(150)
    latestEvents.onEvent(toolEvent())
    check(await until(() => prompts.length === 2), `the replacement run still trips the guard (prompts ${prompts.length})`)
    check(!storeA.readEvents(task.id).some((event) => (event.text ?? '').includes('人工审批通过')), 'the stale approval wrote no event into the replacement run')
    const fresh = prompts[1]
    const freshResult = approve(fresh)
    check(freshResult.ok === true, `the current run approval remains answerable (got ${JSON.stringify(freshResult)})`)
    await Promise.resolve()
    check(reminders().length === 2, 'a new run can notify again and settlement does not notify')
    const child = storeA.create({ title: 'read-only', prompt: 'inspect', workdir: '', backend: backend.id, parentTaskId: task.id, investigation: true })
    const permission = (requestId, toolName) => ({ requestId, toolName, reason: 'test', riskLevel: 'low', input: { path: 'a' }, options: [{ optionId: 'allow', name: 'allow', response: { decision: 'allow' } }] })
    check((await runnerA.askPermission(child.id, permission('write-denied', 'Write'))).decision === 'deny', 'readonly worker refuses write approval')
    const reading = runnerA.askPermission(child.id, permission('read-allowed', 'Read'))
    const readPending = runnerA.pendingPermissions(child.id)[0]
    check(!!readPending && approve(readPending).ok, 'readonly worker can approve a known read tool')
    check((await reading).decision === 'allow', 'readonly read reaches the provider')
    const beforePause = runnerA.askPermission(child.id, permission('parent-pause', 'Read'))
    const oldPending = runnerA.pendingPermissions(child.id)[0]
    storeA.update(task.id, { relayControl: 'pause' })
    runnerA.pushTask(task.id)
    check((await beforePause).decision === 'deny', 'parent push invalidates a child pending approval')
    check(!approve(oldPending).ok, 'child token cannot be replayed after parent pause')

    await runnerA.shutdown()
  }

  // -------------------------------------------------- 5. sidecar event append
  section('[5] events.append authorizes the captured run, not the latest record')
  {
    const dir = makeDir('sidecar-append')
    const store = new TaskStore(dir, { recoverRunning: false })
    const task = store.create({ title: 'rpc', prompt: 'go', workdir: '', backend: 'none' })
    const owner1 = persistence.createExecutionOwner()
    check(!!store.claimRun(task.id, { status: 'queued' }, 'run_rpc_1', owner1), 'the first rpc run is claimed')
    const server = startSidecarServer({ port: 0, token: 'repair-token', userDataDir: dir, instanceId: 'repair-in-process' })
    const port = await server.ready
    const rpc = async (method, params) => {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agentdeck-token': 'repair-token' },
        body: JSON.stringify({ version: 1, method, params })
      })
      return response.json()
    }
    try {
      const current = await rpc('events.append', { taskId: task.id, event: { kind: 'status', text: 'captured run event' }, expected: { runId: 'run_rpc_1', executionOwner: owner1 } })
      check(current.ok === true, `an append with the captured current identity succeeds (${JSON.stringify(current.error ?? '')})`)

      const owner2 = persistence.createExecutionOwner()
      check(!!replaceRun(store, task.id, 'run_rpc_2', owner2), 'the rpc run is replaced')

      const stale = await rpc('events.append', { taskId: task.id, event: { kind: 'status', text: 'stale rpc event' }, expected: { runId: 'run_rpc_1', executionOwner: owner1 } })
      check(stale.ok !== true, 'an append carrying the old run identity is refused')
      const anonymous = await rpc('events.append', { taskId: task.id, event: { kind: 'status', text: 'anonymous rpc event' } })
      check(anonymous.ok !== true, 'an append without a captured identity is not authorized by the latest run')
      const fresh = await rpc('events.append', { taskId: task.id, event: { kind: 'status', text: 'fresh rpc event' }, expected: { runId: 'run_rpc_2', executionOwner: owner2 } })
      check(fresh.ok === true, 'an append with the captured replacement identity succeeds')

      const texts = store.readEvents(task.id).map((event) => event.text ?? '')
      check(texts.includes('captured run event') && texts.includes('fresh rpc event'), 'only authorized appends reached the log')
      check(!texts.includes('stale rpc event') && !texts.includes('anonymous rpc event'), 'refused appends left no event in the log')
    } finally {
      await server.close()
    }
  }

  section('[5b] a session binding write failure closes the uninstalled provider')
  for (const resume of [false, true]) {
    const store = new TaskStore(makeDir('binding-write-' + resume))
    let stops = 0
    let closes = 0
    let starts = 0
    const backend = {
      id: 'binding-write', label: 'binding-write',
      supportsResume: true, // resume 变体的 followUp 走 resume 重建通路
      async probe() { return { ok: true, detail: 'fake' } },
      async start({ events }) {
        const first = ++starts === 1
        if (!first) setTimeout(() => events.onTurnEnd({ ok: true, response: 'next completed' }), 20)
        return { sessionId: first ? 'binding-fault' : 'binding-next', async send() {}, async stop() { if (first) stops++ }, async close() { if (first) closes++ } }
      }
    }
    const runner = new TaskRunner(store, new Map([[backend.id, backend]]), opts())
    try {
      const item = store.create({ title: 'binding fault', prompt: 'go', workdir: '', backend: backend.id })
      if (resume) store.update(item.id, { status: 'done', sessionId: 'previous-session', runId: 'previous-run' })
      const update = store.updateIf.bind(store)
      let injected = false
      store.updateIf = (id, expected, patch) => {
        if (!injected && patch.sessionId === 'binding-fault') { injected = true; throw new Error('injected binding write failure') }
        return update(id, expected, patch)
      }
      if (resume) await runner.followUp(item.id, 'resume')
      else runner.enqueue(item)
      check(await until(() => store.get(item.id)?.status === 'failed'), 'binding fault reaches failed: ' + resume)
      check(injected && stops === 1 && closes === 1 && runner.sessionCount() === 0, 'failed binding closes the exact uninstalled session: ' + resume)
      const next = store.create({ title: 'next', prompt: 'go', workdir: '', backend: backend.id })
      runner.enqueue(next)
      check(await until(() => store.get(next.id)?.status === 'done'), 'binding fault releases the queue: ' + resume)
    } finally { await runner.shutdown(); store.flush() }
  }

  // ------------------------------------------------ 6. startup reconciliation
  section('[6] startup reconciliation ignores a tail from before the run swap')
  {
    const dir = makeDir('startup-reconcile')
    const store = new TaskStore(dir, { recoverRunning: false })
    const deadOwner = await deadExecutionOwner(persistence)

    // A run that was replaced before recovery: the cached tail (and its final)
    // belongs to the run that no longer owns the record.
    const replaced = store.create({ title: 'replaced', prompt: 'go', workdir: '', backend: 'none' })
    store.update(replaced.id, { status: 'running', startedAt: Date.now() - 1000, runId: 'run_before_replacement', executionOwner: deadOwner })
    store.appendEvent(replaced.id, { ts: Date.now(), kind: 'final', text: '上一次运行的结果' })

    // A run that is not replaced keeps the existing salvage behavior.
    const kept = store.create({ title: 'kept', prompt: 'go', workdir: '', backend: 'none' })
    store.update(kept.id, { status: 'running', startedAt: Date.now() - 1000, runId: 'run_kept', executionOwner: deadOwner })
    store.appendEvent(kept.id, { ts: Date.now(), kind: 'final', text: '输出其实完成了' })

    const advanced = store.create({ title: 'advanced', prompt: 'go', workdir: '', backend: 'none' })
    store.update(advanced.id, { status: 'running', runId: 'run_advanced', executionOwner: deadOwner })
    store.appendEvent(advanced.id, { ts: Date.now(), kind: 'final', text: 'intermediate output' })

    const queuedNormal = store.create({ title: 'queued normal', prompt: 'go', workdir: '', backend: 'none' })
    const queuedGoal = store.create({ title: 'queued goal', prompt: 'go', workdir: '', backend: 'none', goalId: 'goal_reconcile' })

    // The replacement happens between the pre-recovery snapshot and recovery.
    const realRecover = store.recoverDeadRuns.bind(store)
    let swapped = false
    store.recoverDeadRuns = (status, ids) => {
      if (!swapped) {
        swapped = true
        store.update(replaced.id, { status: 'running', startedAt: Date.now() - 500, runId: 'run_after_replacement', executionOwner: deadOwner })
        store.appendEvent(advanced.id, { ts: Date.now(), kind: 'user', text: 'another turn before recovery' })
      }
      return realRecover(status, ids)
    }

    const enqueued = []
    const result = await reconcileStartupTasks({
      store,
      pushEvent: () => {},
      enqueue: (task) => enqueued.push(task.id),
      notifyTaskChanged: () => {}
    })

    const replacedAfter = store.get(replaced.id)
    const keptAfter = store.get(kept.id)
    const replacedEvents = store.readEvents(replaced.id).map((event) => event.text ?? '')
    check(swapped, 'the run swap happened before recovery')
    check(result.recovered.length === 3, `all dead runs were recovered (got ${result.recovered.length})`)
    check(store.get(advanced.id).status === 'failed' && !store.get(advanced.id).result, 'a log that advanced during recovery cannot be completed from its earlier final')
    check(replacedAfter.status === 'failed' && replacedAfter.result === undefined, 'the replaced run is not marked done from the earlier run log')
    check(!replacedEvents.includes('启动对账：检测到本任务在上次退出前已完成输出，自动标记为完成'), 'no completion note was written from the pre-swap tail')
    check(replacedEvents.includes('启动对账：应用重启导致执行中断，自动标记为失败（可「重新运行」或继续追问）'), 'the interrupted run keeps its failure note')
    check(keptAfter.status === 'done' && keptAfter.result === '输出其实完成了', 'a run that was not replaced still salvages its final event')
    check(enqueued.includes(queuedNormal.id), 'a legacy queued task is enqueued for recovery')
    check(store.get(queuedGoal.id).parked === true, 'a goal-bound queued task is parked instead')
  }

  section('[7] native task notification copy and click routing')
  {
    const notices = Notification.shown
    const actions = []
    const windowFor = (name) => ({
      show: () => actions.push([name, 'show']),
      focus: () => actions.push([name, 'focus']),
      webContents: { send: (...args) => actions.push([name, ...args]) }
    })
    let mainWindow = windowFor('old')
    const getMainWindow = () => mainWindow
    const notify = createRunnerTaskNotifier({ getMainWindow, getAgentName: (id) => id === 'worker' ? '疾风码手' : undefined })
    const task = { id: 'task-notice', title: '核对通知', agentId: 'worker', backend: 'codex' }
    const report = '### **验证通过**\r\n> - [x] 已更新 [`说明`](https://example.invalid)\r\n```sh\r\nignored\r\n```\r\n---'
    const checkNotice = (title, body) => {
      const options = notices.at(-1)?.options
      check(options?.title === title && options.body === body, `shown notice ${JSON.stringify(options)}`)
    }
    notify(task, '完成', report)
    checkNotice('任务完成汇报：核对通知', '疾风码手：验证通过 已更新 说明')
    mainWindow = windowFor('current')
    notices.at(-1)?.emit('click')
    check(JSON.stringify(actions) === JSON.stringify([
      ['current', 'show'], ['current', 'focus'], ['current', 'task:focus', task.id]
    ]), 'completion click shows, focuses and opens the task in the replacement window')

    notify({ ...task, agentId: 'removed-worker' }, '完成', '  ')
    checkNotice('任务完成汇报：核对通知', 'codex：任务已完成，请打开查看详情。')
    const pendingQuestion = { status: 'pending', title: '确认范围', questions: [{ question: '**是否补跑 Windows 冒烟？**' }] }
    notify({ ...task, pendingQuestion }, '等待你的选择', pendingQuestion.title)
    checkNotice('任务等待你的选择: 核对通知', '是否补跑 Windows 冒烟？')
    notify({ ...task, pendingQuestion }, '等待权限审批', 'private tool input')
    checkNotice('任务等待权限审批: 核对通知', '请打开任务查看请求并选择允许或拒绝。')
    notify(task, '失败', '原始错误'.repeat(48))
    checkNotice('任务失败: 核对通知', '原始错误'.repeat(45))

    const notifyAutomation = createAutomationNotifier({ getMainWindow })
    notifyAutomation({ title: '自动运行', body: '**原始文案**', taskId: task.id })
    checkNotice('自动运行', '**原始文案**')
    actions.length = 0
    notices.at(-1)?.emit('click')
    check(JSON.stringify(actions) === JSON.stringify([
      ['current', 'show'], ['current', 'focus'], ['current', 'task:focus', task.id]
    ]), 'automation click still opens the triggering task')

    check(taskNoticeSummary('```text\nonly code\n```\n---\n ') === '', 'Markdown-only input produces an empty summary')
    check(taskNoticeSummary('~~~text\nignored\n~~~~\n结论\n```\nunclosed') === '结论', 'summary skips fenced code and keeps surrounding prose')
    check(taskNoticeSummary('甲'.repeat(178) + '😀乙') === '甲'.repeat(178) + '…', 'summary omits an entire surrogate pair at the length boundary')
    check(taskNoticeSummary('甲'.repeat(178) + '😀') === '甲'.repeat(178) + '😀', 'summary keeps an intact surrogate pair that fits')
  }

  if (failed) {
    console.error(`\n❌ RUN OWNERSHIP REPAIR SMOKE FAILED: ${failed} check(s)`)
    return 1
  }
  console.log('\n✅ RUN OWNERSHIP REPAIR SMOKE PASSED: delayed start/resume, stale delegation/permission, sidecar append identity, startup tail binding, native task notices')
  return 0
}

let exitCode = 1
try {
  exitCode = await main()
} catch (error) {
  console.error('❌ RUN OWNERSHIP REPAIR SMOKE ERROR:', error instanceof Error ? error.stack : error)
  exitCode = 1
} finally {
  const relative = path.relative(os.tmpdir(), dataRoot)
  if (relative.startsWith('agentdeck-ownership-repair-data-') && !relative.includes(path.sep)) {
    fs.rmSync(dataRoot, { recursive: true, force: true })
    fs.rmSync(bundleDir, { recursive: true, force: true })
  }
}
// esbuild keeps a service child alive; exit explicitly once cleanup is done.
process.exit(exitCode)

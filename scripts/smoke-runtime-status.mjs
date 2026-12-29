// 运行期实时状态追踪与深度诊断冒烟测试：
// 1. RuntimeStatusTracker 阶段迁移、history 环形 10 步、tool 配对防残留、clear/dispose 零定时器泄漏；
// 2. TaskRunner 首跑+回复后全阶段（preparing → starting → thinking → tool → streaming → backend_settling → finalizing_snapshot → 终态清空）；
// 3. 磁盘 tasks/index.json 零 runtimeStatus 写入污染；
// 4. I05 红线：onRuntimeHint 绝不刷新看门狗 lastActivity；
// 5. getRuntimeDiagnostics 返回 flowNode / pipelineOps / watchdog / activeChildren 与 IPC handler 注册就位。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-runtime-status-'))
const cleanupDirs = [tmp]

const buildCjs = async (entryRel, outName) => {
  const outfile = path.join(root, 'out', outName)
  await build({
    entryPoints: [path.join(root, entryRel)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron']
  })
  return import(pathToFileURL(outfile).href)
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

try {
  const { RuntimeStatusTracker, hydrateTaskWithRuntimeStatus } = await buildCjs('src/main/execution/runtime-status.ts', 'smoke-runtime-status-tracker.cjs')
  const { TaskStore } = await buildCjs('src/main/store.ts', 'smoke-runtime-status-store.cjs')
  const { TaskRunner } = await buildCjs('src/main/runner.ts', 'smoke-runtime-status-runner.cjs')

  // ---- 1. RuntimeStatusTracker 单测 ----
  {
    let clock = 1_000
    const pushes = []
    const tracker = new RuntimeStatusTracker({
      throttleMs: 120,
      now: () => clock,
      onChanged: (taskId) => pushes.push({ taskId, snap: tracker.get(taskId) })
    })

    // 阶段轨迹 + 重复去重 + 环形 10 步 + 换 runId 重置
    tracker.setPhase('t1', 'preparing', { runId: 'r1', detail: 'step0' })
    clock += 10
    tracker.setPhase('t1', 'preparing', { runId: 'r1', detail: 'step0' }) // 重复不刷 history
    assert.equal(tracker.get('t1')?.history?.length, 1)
    assert.equal(tracker.get('t1')?.since, 1_000)

    const seqPhases = ['triage', 'starting', 'thinking', 'streaming', 'backend_settling', 'adopting_delegates', 'waiting_workers', 'collecting_reports', 'summarizing_worker', 'delivering_feedback', 'integrating_git', 'finalizing_snapshot']
    for (const p of seqPhases) {
      clock += 20
      tracker.setPhase('t1', p, { runId: 'r1', detail: `at_${p}` })
    }
    const r1Status = tracker.get('t1')
    assert.equal(r1Status?.history?.length, 10, 'history ring buffer caps at 10 entries')
    assert.equal(r1Status?.history?.[0]?.phase, 'thinking', 'oldest entry evicted cleanly')
    assert.ok(r1Status?.history?.[0]?.endedAt, 'prior step gets endedAt on switch')
    assert.equal(r1Status?.history?.[9]?.phase, 'finalizing_snapshot')
    assert.equal(r1Status?.history?.[9]?.endedAt, undefined)

    // 换 runId 重置轨迹
    clock += 50
    tracker.setPhase('t1', 'preparing', { runId: 'r2', detail: 'new_run' })
    assert.equal(tracker.get('t1')?.runId, 'r2')
    assert.equal(tracker.get('t1')?.history?.length, 1)
    assert.equal(tracker.get('t1')?.replyEmittedAt, undefined)

    // 工具开合配对与零残留
    tracker.setPhase('t1', 'thinking', { runId: 'r2' })
    clock += 10
    tracker.noteToolStart('t1', { toolId: 'call_1', name: 'bash', detail: 'npm test', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'tool')
    assert.ok(tracker.get('t1')?.detail?.includes('bash'))
    clock += 10
    tracker.noteToolStart('t1', { toolId: 'call_2', name: 'read_file', detail: 'a.ts', runId: 'r2' })
    clock += 10
    tracker.noteToolEnd('t1', { toolId: 'call_1', name: 'bash', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'tool', 'stays in tool while call_2 remains open')
    assert.ok(tracker.get('t1')?.detail?.includes('read_file'))
    clock += 10
    tracker.noteToolEnd('t1', { toolId: 'call_2', name: 'read_file', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'thinking', 'reverts cleanly to thinking when all tools close')
    assert.equal(tracker.get('t1')?.detail, undefined, 'clears finished tool detail so no old tool leaks')

    // waiting_permission / background_wait / backend_settling 不被 tool result 覆盖
    tracker.noteToolStart('t1', { toolId: 'call_3', name: 'write', runId: 'r2' })
    tracker.beginPermission('t1', { detail: '审批 write', runId: 'r2', token: { req: 1 } })
    assert.equal(tracker.get('t1')?.phase, 'waiting_permission')
    tracker.noteToolEnd('t1', { toolId: 'call_3', name: 'write', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'waiting_permission', 'permission phase preserved when tool closes')
    tracker.endPermission('t1', { runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'thinking', 'permission end restores thinking when tools already ended')

    tracker.noteToolStart('t1', { toolId: 'call_4', name: 'bash', runId: 'r2' })
    tracker.noteBackendHint('t1', { phase: 'backend_settling', detail: 'wait exit', afterReply: true, replyEmittedAt: clock }, 'r2')
    assert.equal(tracker.get('t1')?.phase, 'backend_settling')
    tracker.noteToolEnd('t1', { toolId: 'call_4', name: 'bash', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'backend_settling', 'backend_settling not overwritten by tool end')

    tracker.noteBackendHint('t1', { phase: 'background_wait', detail: 'bg job', afterReply: true }, 'r2')
    tracker.noteToolEnd('t1', { name: 'bg', runId: 'r2' })
    assert.equal(tracker.get('t1')?.phase, 'background_wait', 'background_wait not overwritten by tool end')

    // hydrateTask 对 queued / terminal 的推导与剥离
    const baseTask = { id: 'q1', title: 'q', prompt: 'p', workdir: tmp, backend: 'fake', status: 'queued', createdAt: 100, eventCount: 0 }
    assert.equal(hydrateTaskWithRuntimeStatus({ ...baseTask, parked: true }, tracker, { hasPendingRetry: () => false }).runtimeStatus?.phase, 'queued_parked')
    assert.equal(hydrateTaskWithRuntimeStatus({ ...baseTask, dispatchHold: true }, tracker, { hasPendingRetry: () => false }).runtimeStatus?.phase, 'queued_hold')
    assert.equal(hydrateTaskWithRuntimeStatus(baseTask, tracker, { hasPendingRetry: () => true }).runtimeStatus?.phase, 'retrying')
    assert.equal(hydrateTaskWithRuntimeStatus(baseTask, tracker, { hasPendingRetry: () => false }).runtimeStatus?.phase, 'queued_slot')
    assert.equal(hydrateTaskWithRuntimeStatus({ ...baseTask, status: 'done', runtimeStatus: r1Status }, tracker, { hasPendingRetry: () => false }).runtimeStatus, undefined)

    // clear + dispose 清理所有节流定时器
    tracker.setPhase('t2', 'streaming', { runId: 'r3' })
    const t2PushesBefore = pushes.filter((p) => p.taskId === 't2').length
    clock += 10
    tracker.noteActivity('t2', { runId: 'r3', phase: 'streaming' })
    tracker.clear('t2')
    await delay(160)
    assert.equal(pushes.filter((p) => p.taskId === 't2').length, t2PushesBefore, 'cleared task timer never fires after clear()')
    tracker.setPhase('t3', 'streaming', { runId: 'r4' })
    const t3PushesBefore = pushes.filter((p) => p.taskId === 't3').length
    clock += 10
    tracker.noteActivity('t3', { runId: 'r4', phase: 'streaming' })
    tracker.dispose()
    await delay(160)
    assert.equal(pushes.filter((p) => p.taskId === 't3').length, t3PushesBefore, 'dispose clears all pending throttle timers')
    assert.equal(tracker.get('t1'), undefined)
  }

  // ---- 2, 3, 4, 5. TaskRunner 全链路阶段 + 磁盘零污染 + I05 守护 + 深度诊断 ----
  {
    const runTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-rt-runner-'))
    cleanupDirs.push(runTmp)
    const store = new TaskStore(runTmp)
    const observed = []
    let capturedEvents = null
    let capturedTurn = null

    const backends = new Map()
    backends.set('fake', {
      id: 'fake',
      label: 'Fake',
      supportsResume: true,
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ events, turn }) {
        capturedEvents = events
        capturedTurn = turn
        await delay(30)
        return {
          sessionId: 'sess_rt_1',
          turnScoped: true,
          async send() {},
          async stop() {},
          async close() {}
        }
      }
    })

    const runner = new TaskRunner(store, backends, () => ({ concurrency: 2, mode: 'prompt', notify: false }), undefined, {
      send: (ch, payload) => {
        if (ch === 'task:runtime-status') {
          assert.deepEqual(Object.keys(payload).sort(), ['runtimeStatus', 'status', 'taskId'])
          assert.ok(payload.runtimeStatus.revision > 0)
          observed.push({ id: payload.taskId, status: payload.status, phase: payload.runtimeStatus.phase, narrow: true })
        }
        if (ch === 'task:updated' && payload) {
          observed.push({ id: payload.id, status: payload.status, phase: payload.runtimeStatus?.phase, detail: payload.runtimeStatus?.detail, replyEmittedAt: payload.runtimeStatus?.replyEmittedAt })
        }
      }
    })

    // 额外挂一个同父子单，测 activeChildren 诊断
    const parent = store.create({ title: 'Parent Task', prompt: 'run stages', workdir: runTmp, backend: 'fake' })
    store.create({ title: 'Queued Child', prompt: 'sub', workdir: runTmp, backend: 'fake', parentTaskId: parent.id, parked: true })

    // 触发运行并在会话建立后逐步发出工具、流式、hint、终态事件
    const runPromise = runner.run(parent.id)
    // 等待 bindSession 完成并进入 thinking
    const deadline = Date.now() + 3_000
    while (Date.now() < deadline) {
      if (capturedEvents && runner.hydrateTask(store.get(parent.id)).runtimeStatus?.phase === 'thinking') break
      await delay(15)
    }
    assert.ok(capturedEvents, 'session started and capturedEvents ready')
    assert.equal(runner.hydrateTask(store.get(parent.id)).runtimeStatus?.phase, 'thinking')

    // tool started -> tool result -> streaming
    capturedEvents.onEvent({ ts: Date.now(), kind: 'tool', text: 'read_file', data: { phase: 'started', toolId: 't_1', args: 'README.md' } }, capturedTurn)
    await delay(20)
    assert.equal(runner.hydrateTask(store.get(parent.id)).runtimeStatus?.phase, 'tool')
    const diagMidTool = runner.getRuntimeDiagnostics(parent.id)
    assert.ok(diagMidTool, 'getRuntimeDiagnostics available while running')
    assert.equal(diagMidTool.flowNode, 'running')
    assert.ok(diagMidTool.pipelineOps.some((op) => op.startsWith(`${parent.id}:`)))
    assert.equal(diagMidTool.sessionConnected, true)
    assert.ok(diagMidTool.watchdog, 'watchdog diagnostics exposed')
    assert.equal(diagMidTool.activeChildren.length, 1)
    assert.equal(diagMidTool.activeChildren[0]?.phaseLabel, '等你手动启动')

    capturedEvents.onEvent({ ts: Date.now(), kind: 'tool', text: 'read_file', data: { phase: 'result', toolId: 't_1', ok: true } }, capturedTurn)
    await delay(20)
    assert.equal(runner.hydrateTask(store.get(parent.id)).runtimeStatus?.phase, 'thinking')

    capturedEvents.onEvent({ ts: Date.now(), kind: 'text', text: '回复正文...' }, capturedTurn)
    // 等待 BoundedEventBatcher 把 text 事件落盘并完成其正常的 touchWatchdog，排除异步批刷干扰
    const textDeadline = Date.now() + 2_000
    while (Date.now() < textDeadline) {
      if (store.readEvents(parent.id).some((e) => e.kind === 'text')) break
      await delay(15)
    }
    await delay(30)
    assert.equal(runner.hydrateTask(store.get(parent.id)).runtimeStatus?.phase, 'streaming')

    // I05 守护：记录 onRuntimeHint 前的 watchdog.lastActivityAt，等待 65ms 后发 onRuntimeHint，断言 lastActivityAt 纹丝不动
    const beforeHintActivity = runner.getRuntimeDiagnostics(parent.id)?.watchdog?.lastActivityAt
    assert.equal(typeof beforeHintActivity, 'number')
    await delay(65)
    capturedEvents.onRuntimeHint?.({
      phase: 'backend_settling',
      detail: 'fake 回复已输出，等待进程退出',
      afterReply: true,
      replyEmittedAt: Date.now()
    }, capturedTurn)
    await delay(80)
    const duringSettling = runner.hydrateTask(store.get(parent.id)).runtimeStatus
    assert.equal(duringSettling?.phase, 'backend_settling')
    assert.equal(duringSettling?.afterReply, true)
    const afterHintActivity = runner.getRuntimeDiagnostics(parent.id)?.watchdog?.lastActivityAt
    assert.equal(afterHintActivity, beforeHintActivity, 'I05: onRuntimeHint MUST NOT refresh watchdog lastActivityAt')

    // 发送 final 与 onTurnEnd，跑完 finalizing_snapshot 与 done 清空
    capturedEvents.onEvent({ ts: Date.now(), kind: 'final', text: '完成结果' }, capturedTurn)
    capturedEvents.onTurnEnd({ response: '完成结果', ok: true }, capturedTurn)
    await runPromise

    const doneTask = store.get(parent.id)
    assert.equal(doneTask?.status, 'done')
    assert.equal(doneTask?.runtimeStatus, undefined, 'raw stored task has no runtimeStatus')
    assert.equal(runner.hydrateTask(doneTask).runtimeStatus, undefined, 'done task hydrated has no runtimeStatus')

    // 检查阶段出现完整链条
    assert.ok(observed.some(o => o.id === parent.id && o.phase === 'tool' && o.narrow), 'tool activity uses the runtime channel')
    const parentPhases = observed.filter((o) => o.id === parent.id).map((o) => o.phase).filter(Boolean)
    for (const expectedPhase of ['preparing', 'starting', 'thinking', 'tool', 'streaming', 'backend_settling', 'flushing_events', 'finalizing_snapshot']) {
      assert.ok(parentPhases.includes(expectedPhase), `expected phase "${expectedPhase}" in observed transitions: ${JSON.stringify(parentPhases)}`)
    }
    const lastDonePush = observed.filter((o) => o.id === parent.id && o.status === 'done').pop()
    assert.equal(lastDonePush?.phase, undefined, 'terminal push strips runtimeStatus')

    // 刷盘后检查磁盘 tasks/tasks.json 与 task.json 绝不包含 runtimeStatus
    store.flush()
    const indexPath = path.join(runTmp, 'tasks', 'tasks.json')
    const rawDisk = fs.readFileSync(indexPath, 'utf8')
    assert.equal(rawDisk.includes('runtimeStatus'), false, 'tasks/tasks.json must never persist runtimeStatus')
    const diskDoc = JSON.parse(rawDisk)
    const diskTasks = Array.isArray(diskDoc) ? diskDoc : (diskDoc.tasks ?? [])
    assert.ok(diskTasks.length >= 2, 'tasks persisted on disk')
    for (const item of diskTasks) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'runtimeStatus'), false)
    }
    const taskSnapshotPath = path.join(runTmp, 'tasks', parent.id, 'task.json')
    if (fs.existsSync(taskSnapshotPath)) {
      assert.equal(fs.readFileSync(taskSnapshotPath, 'utf8').includes('runtimeStatus'), false, 'task.json must never persist runtimeStatus')
    }

    await runner.shutdown()
  }

  // ---- 3. 审查回归用例（P1-1 ~ P1-4） ----
  {
    const { evaluateRuntimeSilence } = await buildCjs('src/shared/runtime-status.ts', 'smoke-runtime-status-shared.cjs')
    let clock = 50_000
    let activeRun = 'run_1'
    const tracker = new RuntimeStatusTracker({
      now: () => clock,
      isRunActive: (id, runId) => id === 't_reg' && runId === activeRun
    })

    // P1-1：显式认领新 Run 后，旧 Run 迟到写入被拦截，取消后也不得复活
    tracker.beginRun('t_reg', 'run_1', 'preparing', { detail: 'r1' })
    assert.equal(tracker.get('t_reg')?.runId, 'run_1')
    activeRun = 'run_2'
    tracker.beginRun('t_reg', 'run_2', 'starting', { detail: 'r2' })
    tracker.setPhase('t_reg', 'backend_settling', { runId: 'run_1', detail: 'stale_r1' })
    assert.equal(tracker.get('t_reg')?.runId, 'run_2', 'P1-1: stale runId must not overwrite active run')
    assert.equal(tracker.get('t_reg')?.phase, 'starting')
    activeRun = ''
    tracker.clear('t_reg')
    tracker.setPhase('t_reg', 'starting', { runId: 'run_2', detail: 'after_cancel' })
    assert.equal(tracker.get('t_reg'), undefined, 'P1-1: cancelled run must not resurrect tracker state')

    // hydrateTaskWithRuntimeStatus 外发二次校验 runId
    activeRun = 'run_3'
    tracker.beginRun('t_reg', 'run_3', 'tool', { detail: 'r3_tool' })
    const mismatched = hydrateTaskWithRuntimeStatus(
      { id: 't_reg', title: 'x', prompt: 'p', workdir: '', backend: 'agy', status: 'running', runId: 'run_4', createdAt: 1, eventCount: 0 },
      tracker,
      { hasPendingRetry: () => false, now: () => clock }
    )
    assert.equal(mismatched.runtimeStatus?.phase, 'preparing', 'P1-1: mismatched runId is ignored at hydration')

    // P1-2：backend_settling 后收到新文本或新工具应退出收口并清旧回复时间戳，静默按真实最近活动计算
    clock += 1_000
    tracker.noteBackendHint('t_reg', { phase: 'backend_settling', detail: '等待退出', afterReply: true, replyEmittedAt: clock }, 'run_3')
    assert.equal(tracker.get('t_reg')?.phase, 'backend_settling')
    assert.equal(tracker.get('t_reg')?.replyEmittedAt, clock)
    clock += 15_000
    assert.equal(evaluateRuntimeSilence(tracker.get('t_reg'), clock).state, 'quiet')
    tracker.noteActivity('t_reg', { runId: 'run_3', phase: 'streaming', at: clock })
    assert.equal(tracker.get('t_reg')?.phase, 'streaming', 'P1-2: new text exits backend_settling')
    assert.equal(tracker.get('t_reg')?.replyEmittedAt, undefined, 'P1-2: exiting backend_settling clears stale replyEmittedAt')
    assert.equal(evaluateRuntimeSilence(tracker.get('t_reg'), clock + 2_000).state, 'normal')

    // 新工具也退出 backend_settling 并清旧 replyEmittedAt
    clock += 5_000
    tracker.noteReplyEmitted('t_reg', { runId: 'run_3', at: clock })
    assert.equal(tracker.get('t_reg')?.phase, 'backend_settling')
    clock += 2_000
    tracker.noteToolStart('t_reg', { name: 'Read', detail: 'a.ts', runId: 'run_3', at: clock })
    assert.equal(tracker.get('t_reg')?.phase, 'tool')
    assert.equal(tracker.get('t_reg')?.replyEmittedAt, undefined)

    // P1-4：匿名工具空名结果闭合、重复匿名 started 去重与同 Run 清工具
    tracker.noteToolStart('t_reg', { name: 'Read', detail: 'a.ts', runId: 'run_3', at: clock + 10 })
    assert.equal(tracker.openToolsSnapshot('t_reg').anonymousTools, 1, 'P1-4: duplicate anonymous started deduplicates')
    tracker.noteToolEnd('t_reg', { runId: 'run_3', at: clock + 20 })
    assert.equal(tracker.openToolsSnapshot('t_reg').anonymousTools, 0, 'P1-4: anonymous empty-name result closes tool')
    assert.equal(tracker.get('t_reg')?.phase, 'thinking')
    tracker.noteToolStart('t_reg', { toolId: 'hung_1', name: 'bash', runId: 'run_3', at: clock + 30 })
    tracker.clearTurnTools('t_reg', 'run_3', clock + 40)
    assert.equal(tracker.openToolsSnapshot('t_reg').openTools.length, 0, 'P1-4: clearTurnTools clears leaked open tools')
    assert.equal(tracker.get('t_reg')?.phase, 'thinking')

    // P1-3：权限审批与后台等待正反交叠
    const bgSnap = { since: clock, lastActivityAt: clock, canCompleteNow: true, phase: 'post-turn', tasks: [{ taskId: 'bg1', label: 'npm dev', startedAt: clock, lastActivityAt: clock }] }
    const permTok1 = { id: 1 }
    tracker.syncBackgroundWait('t_reg', bgSnap, 'run_3')
    assert.equal(tracker.get('t_reg')?.phase, 'background_wait')
    tracker.beginPermission('t_reg', { runId: 'run_3', detail: '审批 bash', token: permTok1 })
    assert.equal(tracker.get('t_reg')?.phase, 'waiting_permission')
    tracker.syncBackgroundWait('t_reg', null, 'run_3')
    assert.equal(tracker.get('t_reg')?.phase, 'waiting_permission', 'P1-3: clearing bgWait preserves active permission')
    tracker.endPermission('t_reg', { runId: 'run_3', token: permTok1 })
    assert.equal(tracker.get('t_reg')?.phase, 'thinking', 'P1-3: ending permission does NOT resurrect cleared background_wait')

    // 反向交叠：先审批再出现后台等待，审批不被覆盖；审批结束后呈现仍活跃的后台等待
    const permTok2 = { id: 2 }
    tracker.beginPermission('t_reg', { runId: 'run_3', detail: '审批 edit', token: permTok2 })
    tracker.syncBackgroundWait('t_reg', bgSnap, 'run_3')
    assert.equal(tracker.get('t_reg')?.phase, 'waiting_permission', 'P1-3: bgWait does NOT overwrite active permission')
    tracker.endPermission('t_reg', { runId: 'run_3', token: permTok2 })
    assert.equal(tracker.get('t_reg')?.phase, 'background_wait', 'P1-3: ending permission reveals active background_wait')
    tracker.dispose()
  }

  // 验证 src/main/ipc/tasks.ts 包含 tasks:runtime-diagnostics 注册及 hydrate 调用
  const ipcTasksSrc = fs.readFileSync(path.join(root, 'src/main/ipc/tasks.ts'), 'utf8')
  assert.ok(ipcTasksSrc.includes("'tasks:runtime-diagnostics'"), 'ipc/tasks.ts registers tasks:runtime-diagnostics')
  assert.ok(ipcTasksSrc.includes('hydrateTask'), 'ipc/tasks.ts hydrates tasks')

  console.log('smoke-runtime-status: ALL PASSED')
} finally {
  for (const d of cleanupDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch {}
  }
}

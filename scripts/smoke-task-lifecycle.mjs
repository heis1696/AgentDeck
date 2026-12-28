// 任务生命周期入口统一：删除级联、重新运行、移回排队走真实 IPC 处理器 + 真实 TaskStore。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-task-lifecycle-'))
const handlers = new Map()
const stores = []
globalThis.__lifecycleHandlers = handlers
let failed = 0
const check = (condition, label) => {
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) failed++
}
const electronStub = {
  name: 'electron-stub',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      contents: 'module.exports = { ipcMain: { handle: (name, fn) => globalThis.__lifecycleHandlers.set(name, fn), on() {} }, BrowserWindow: { getAllWindows: () => [] }, app: { getPath: () => "" } }',
      loader: 'js'
    }))
  }
}

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: {
      contents: "export { TaskStore } from './src/main/store'\nexport { registerTaskIpc } from './src/main/ipc/tasks'\nexport { Scheduler } from './src/main/scheduler'\nexport { sweepExpiredIssues } from './src/main/retention'\nexport { registerMeetingIpc } from './src/main/ipc/meetings'\nexport { deleteMeetingTasks } from './src/main/meeting-task-delete'\nexport { TaskService } from './src/main/task-service'\nexport { createWorktree } from './src/main/git'\nexport { hasPendingRelayInput, transferredWorkerIds } from './src/main/relay-safety'",
      resolveDir: root,
      loader: 'ts'
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', plugins: [electronStub], logLevel: 'silent'
  })
  const { TaskStore, registerTaskIpc, Scheduler, sweepExpiredIssues, registerMeetingIpc, deleteMeetingTasks, TaskService, createWorktree,
    hasPendingRelayInput, transferredWorkerIds } = createRequire(import.meta.url)(outfile)

  check(hasPendingRelayInput({ pendingQuestion: { status: 'pending' } })
    && hasPendingRelayInput({ pendingFollowUps: [{ id: 'queued' }] })
    && !hasPendingRelayInput({ pendingQuestion: { status: 'answered' }, pendingFollowUps: [] }),
    '待答或待发输入受保护，已答且队列为空时解除保护')
  const team = [
    { id: 'grandchild', parentTaskId: 'worker' },
    { id: 'worker', parentTaskId: 'leader' },
    { id: 'leader' },
    { id: 'next', continuesFrom: 'leader' },
    { id: 'newWorker', parentTaskId: 'next' }
  ]
  check(transferredWorkerIds(team).size === 0, '普通接力不作队长转接处理')
  for (const status of ['queued', 'running', 'failed', 'cancelled']) {
    const snapshot = team.map(t => t.id === 'next' ? { ...t, status, transfer: { fromTaskId: 'leader' } } : t)
    const retired = transferredWorkerIds(snapshot)
    check(retired.size === 2 && retired.has('worker') && retired.has('grandchild'),
      `换队长后仅旧团队的子孙失去执行权，后继状态 ${status}`)
  }

  const fixture = (hooks = {}) => {
    handlers.clear()
    const store = new TaskStore(fs.mkdtempSync(path.join(temp, 'data-')))
    stores.push(store)
    const calls = { enqueued: [], closed: [], sealed: [], forgotten: [], sent: [] }
    registerTaskIpc({
      store,
      getWindow: () => ({ webContents: { send: (channel, payload) => calls.sent.push([channel, payload]) } }),
      issueStore: { syncEventually() {}, sync() {}, list: () => [] },
      publishIssueUpdate() {},
      meetingController: { forTask: () => undefined, ...(hooks.meetingController?.(store) ?? {}) },
      runner: {
        forget: (id) => { calls.forgotten.push(id) },
        releaseWorktreeSessions: async () => true,
        closeSession: async (id, expected) => { calls.closed.push([id, expected]) },
        sealInvestigationTask: (id) => { calls.sealed.push(id) },
        enqueue: (task) => { calls.enqueued.push(task.id) },
        pushTask() {}
      },
      agents: []
    })
    const create = (title, parentTaskId, extra = {}) => store.create({ title, prompt: title, workdir: '', backend: 'fake', ...(parentTaskId ? { parentTaskId } : {}), ...extra })
    const call = async (channel, ...args) => handlers.get(channel)(null, ...args)
    // 调度器真实可见性：queued 但 parked 的任务永远不会被发射
    const launchable = () => {
      const launched = []
      new Scheduler(() => store.list(), () => ({ concurrency: 9, workerConcurrency: 9 }), (id) => {
        launched.push(id)
        // 保持在途：任务仍是 queued，立即返回会被无限重发，饿死后面的真实 I/O
        return new Promise(() => {})
      }).enqueue()
      return launched
    }
    return { store, calls, create, call, launchable }
  }

  console.log('[1] 删除任务级联到全部后代')
  {
    const f = fixture()
    const leader = f.create('leader')
    const child = f.create('child', leader.id)
    const grandchild = f.create('grandchild', child.id)
    const bystander = f.create('bystander')
    for (const task of [leader, child, grandchild, bystander]) f.store.update(task.id, { status: 'done', endedAt: Date.now() })
    const result = await f.call('tasks:delete', leader.id)
    check(result.ok && f.store.list().map((task) => task.id).join() === bystander.id, '三层任务一起删除，无关任务保留')
    check([leader, child, grandchild].every((task) => f.calls.forgotten.includes(task.id)), '每个后代的内存会话都清理')
    check([leader, child, grandchild].every((task) => f.calls.sent.some(([channel, id]) => channel === 'task:deleted' && id === task.id)), '每个后代都通知界面')
  }
  {
    const f = fixture()
    const leader = f.create('leader')
    const child = f.create('child', leader.id)
    const grandchild = f.create('grandchild', child.id)
    for (const task of [leader, child]) f.store.update(task.id, { status: 'done', endedAt: Date.now() })
    f.store.update(grandchild.id, { status: 'running' })
    const result = await f.call('tasks:delete', leader.id)
    check(!result.ok && f.store.list().length === 3 && !f.calls.forgotten.length, '孙单运行中时拒绝删除，且没有任何副作用')
  }
  {
    // 删除途中（清理会议的 await 间隙）冒出新的后代：整笔放弃，绝不留孤儿
    let late
    const f = fixture({ meetingController: (store) => ({
      strandedByDeleting: () => [{ id: 'meeting' }],
      delete: async () => { late(); return { ok: true } },
      store
    }) })
    const leader = f.create('leader')
    f.store.update(leader.id, { status: 'done', endedAt: Date.now() })
    late = () => f.create('late child', leader.id)
    const result = await f.call('tasks:delete', leader.id)
    check(!result.ok && f.store.list().length === 2, '删除途中新增后代时整笔放弃')
  }

  console.log('[2] 重新运行与移回排队使用同一套清理')
  const settled = { status: 'failed', endedAt: 2, startedAt: 1, error: 'boom', result: 'old', sessionId: 'S1', attempt: 2, runId: 'run_old', executionOwner: { pid: 1, instance: 'x', token: 't' } }
  const cleared = ['endedAt', 'startedAt', 'error', 'failure', 'result', 'sessionId', 'attempt', 'runId', 'executionOwner', 'relayConclusion', 'backgroundWait', 'suspended', 'contextUsage']
  for (const [channel, args, parked] of [['tasks:retry', [], undefined], ['tasks:move', ['queued'], true]]) {
    const f = fixture()
    const task = f.create('settled', undefined, { investigation: true })
    f.store.update(task.id, settled)
    const result = await f.call(channel, task.id, ...args)
    const saved = f.store.get(task.id)
    check(result.ok && saved.status === 'queued' && cleared.every((key) => saved[key] === undefined), `${channel} 清掉上一次运行的全部状态（残留：${cleared.filter((key) => saved[key] !== undefined).join('、') || '无'}）`)
    check(saved.parked === parked, `${channel} 之后 parked=${String(parked)}`)
    check(f.calls.closed.length === 1 && f.calls.closed[0][1]?.runId === 'run_old', `${channel} 只关闭被取代的那次会话`)
    check(f.calls.sealed.join() === task.id, `${channel} 封口旧调查监测`)
    check(f.calls.enqueued.length === (parked ? 0 : 1), `${channel} ${parked ? '停放，等用户启动' : '立即入队'}`)
  }

  console.log('[3] 停放任务取消后重新运行')
  {
    const f = fixture()
    const source = f.create('source')
    f.store.update(source.id, { status: 'done', endedAt: 1 })
    const task = f.create('parked handoff', undefined, { parked: true, continuesFrom: source.id })
    f.store.update(task.id, { status: 'cancelled', endedAt: 1 })
    const result = await f.call('tasks:retry', task.id)
    check(result.ok && f.launchable().includes(task.id), '重新运行后调度器能真正发射（不再停在 queued+parked）')
    check(f.store.get(task.id).manualStartConfirmedAt > 0, '停放的接力棒重新运行视为用户已确认启动')
  }

  console.log('[4] 拒绝路径')
  {
    const f = fixture()
    const running = f.create('running')
    f.store.update(running.id, { status: 'running' })
    const queued = f.create('queued')
    check(!(await f.call('tasks:retry', running.id)).ok && !(await f.call('tasks:retry', queued.id)).ok, '运行中与排队中不能重新运行')
    check(!(await f.call('tasks:move', running.id, 'queued')).ok && f.store.get(running.id).status === 'running', '运行中不能移回排队')
    const held = f.create('held', undefined, { dispatchHold: true })
    f.store.update(held.id, { status: 'cancelled', endedAt: 1 })
    const retry = await f.call('tasks:retry', held.id)
    const move = await f.call('tasks:move', held.id, 'queued')
    check(!retry.ok && !move.ok && /重新委派/.test(retry.error) && /重新委派/.test(move.error) && f.store.get(held.id).status === 'cancelled', '建单未完成的子单两个入口都拒绝并说明处置')
    check(!f.calls.closed.length && !f.calls.enqueued.length, '被拒绝的操作没有副作用')
  }

  console.log('[5] 手动删除、保留期清扫、会议删除清掉同一批附属数据')
  {
    const setup = (name) => {
      const dir = fs.mkdtempSync(path.join(temp, `${name}-`))
      const store = new TaskStore(path.join(dir, 'data'))
      stores.push(store)
      const reports = path.join(dir, 'reports')
      fs.mkdirSync(reports)
      const task = store.create({ title: name, prompt: name, workdir: '', backend: 'fake', issueId: 'iss_x', familyId: 'fam_x' })
      store.update(task.id, { status: 'done', endedAt: 1 })
      fs.writeFileSync(path.join(reports, `${task.id}.md`), 'report')
      const cleared = { council: [], consult: [], borrow: [], families: [] }
      const record = (key) => ({ deleteForTasks: (ids) => { cleared[key].push(...ids); return [] } })
      const issues = [{ id: 'iss_x', taskId: task.id, familyId: 'fam_x', updatedAt: 1 }]
      const deps = {
        store,
        issueStore: {
          list: () => issues.filter(() => !!store.get(task.id)), get: () => issues[0], runs: () => [], comments: () => [],
          sync() {}, syncEventually() {}, deleteIssue: () => true
        },
        runner: { forget() {}, releaseWorktreeSessions: async () => true },
        meetingController: { list: () => [], forTask: () => undefined },
        innerCouncil: record('council'), consultService: record('consult'), borrowService: record('borrow'),
        familyNoteStore: { deleteFamily: (id) => { cleared.families.push(id); return true } },
        fallbackReportsDir: reports, getWindow: () => null
      }
      return { store, task, deps, cleared, reports }
    }
    const verify = (f, label) => {
      const { council, consult, borrow, families } = f.cleared
      check(!f.store.get(f.task.id) && [council, consult, borrow].every((ids) => ids.join() === f.task.id), `${label}：咨询、脑内会议、借调记录都清理`)
      check(!fs.readdirSync(f.reports).length, `${label}：报告副本清理`)
      check(families.join() === 'fam_x', `${label}：清空的家族备注清理`)
    }
    const manual = setup('manual')
    registerTaskIpc(manual.deps)
    const deleted = await handlers.get('tasks:delete')(null, manual.task.id)
    check(deleted.ok, '手动删除成功')
    verify(manual, '手动删除')

    const expired = setup('expired')
    await sweepExpiredIssues({
      store: expired.store, issueStore: expired.deps.issueStore,
      taskService: {
        taskCascade: (ids) => expired.store.list().filter((task) => ids.includes(task.id)),
        deleteTerminalCascade: async (ids) => { for (const id of ids) expired.store.delete(id); return ids }
      },
      activeGoalIssueIds: () => new Set(), activeMeetingIssueIds: () => new Set(), forget() {}, eventLog: { append() {} }, cleanup: expired.deps
    })
    verify(expired, '保留期清扫')

    const failing = setup('failing')
    failing.deps.innerCouncil = { deleteForTasks: () => { throw new Error('disk full') } }
    registerTaskIpc(failing.deps)
    const survived = await handlers.get('tasks:delete')(null, failing.task.id)
    check(survived.ok && failing.cleared.consult.length === 1 && !fs.readdirSync(failing.reports).length, '某一类记录清理失败时，其余清理照常完成')

    // 会议任务：工作树没安全回收就整笔保留，回收后清掉同一批附属数据
    const owned = setup('owned')
    const repo = path.join(temp, 'meeting-repo')
    fs.mkdirSync(repo)
    execSync('git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init', { cwd: repo })
    const tree = await createWorktree(repo, 'meeting-tree', 'main', owned.task.id)
    owned.store.update(owned.task.id, { meetingId: 'm1', workdir: tree.path, worktree: tree.metadata })
    const deleteDeps = { ...owned.deps, taskService: new TaskService({ store: owned.store, issueStore: owned.deps.issueStore }) }
    const removeMeetingTasks = () => deleteMeetingTasks(deleteDeps, { id: 'm1', issueId: 'iss_x', ownsIssue: true }, [owned.store.get(owned.task.id)])
    const draft = path.join(tree.path, 'draft.txt')
    fs.writeFileSync(draft, 'draft')
    const refused = await removeMeetingTasks()
    check(!refused.ok && !!owned.store.get(owned.task.id) && fs.existsSync(draft) && !owned.cleared.council.length, '会议删除：工作树有未提交改动时整笔保留')
    fs.rmSync(draft)
    const removed = await removeMeetingTasks()
    check(removed.ok && !fs.existsSync(tree.path) && [owned.cleared.council, owned.cleared.consult, owned.cleared.borrow].every((ids) => ids.join() === owned.task.id) && !fs.readdirSync(owned.reports).length, '会议删除：工作树、协作记录、报告副本都清理')

    // 会议页的删除以前不回收家族备注
    const room = setup('room')
    const meeting = { id: 'm1', issueId: 'iss_x', ownsIssue: true }
    registerMeetingIpc({ ...room.deps, meetingController: { ...room.deps.meetingController, get: () => meeting, delete: async () => { room.store.delete(room.task.id); return { ok: true } } } })
    await handlers.get('meetings:delete')(null, 'm1')
    check(room.cleared.families.includes('fam_x'), '会议页删除：清空的家族备注清理')
  }

  if (failed) { console.error(`\nTASK LIFECYCLE SMOKE FAILED (${failed})`); process.exitCode = 1 }
  else console.log('\nTASK LIFECYCLE SMOKE PASSED')
} finally {
  // 先落盘并清掉定时器再删目录，否则写失败会无限重试，进程不退出
  for (const store of stores) store.flush()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

// 联合攻坚建单 IPC 冒烟：真实注册 issues:create / tasks:create handler + TaskService + TaskStore + 真实 IssueStore + 临时 Git 仓库。
// 覆盖手动/协商请求、投影可见、parked/立即执行、错误不入队、非法 trigger/continuousRelay 组合、
// 无效 Git/名单、计划非法同步拒绝、重复提交幂等与冲突、普通请求同步兼容（同步返回与同步抛错）。
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-collab-ipc-'))
const repo = path.join(temp, 'repo')
const plainDir = path.join(temp, 'plain')
fs.mkdirSync(plainDir, { recursive: true })

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()

// electron stub：ipcMain.handle 收集到全局 Map，浏览器窗口恒为无（广播退化为 no-op）
const electronStub = {
  name: 'team-collab-ipc-electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'team-collab-ipc-electron' }))
    builder.onLoad({ filter: /.*/, namespace: 'team-collab-ipc-electron' }, () => ({
      loader: 'js',
      contents: `
        export const ipcMain = { handle: (channel, handler) => globalThis.__teamCollabIpcHandlers.set(channel, handler) }
        export const BrowserWindow = { getAllWindows: () => [] }
        export const app = { getPath: () => globalThis.__teamCollabIpcDir }
      `
    }))
  }
}

const outfile = path.join(temp, 'bundle.cjs')
await build({
  stdin: {
    resolveDir: root,
    contents: `
      export { registerIssueIpc } from './src/main/ipc/issues'
      export { registerTaskIpc } from './src/main/ipc/tasks'
      export { TaskService } from './src/main/task-service'
      export { TaskStore } from './src/main/store'
      export { IssueStore } from './src/main/issue-store'
    `
  },
  outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStub], logLevel: 'silent'
})

let passed = 0
const ok = (message) => { passed++; console.log(`  ✓ ${message}`) }

try {
  globalThis.__teamCollabIpcHandlers = new Map()
  globalThis.__teamCollabIpcDir = path.join(temp, 'userData')
  const { registerIssueIpc, registerTaskIpc, TaskService, TaskStore, IssueStore } = await import(pathToFileURL(outfile).href)

  // 临时 Git 仓库：初始提交 + 已检出分支（联合攻坚准入的前置条件）
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'smoke@example.invalid')
  git(repo, 'config', 'user.name', 'AgentDeck Smoke')
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '-qm', 'init')

  const agents = [
    { id: 'coord', name: 'Coord', backend: 'claude', isLeader: true, subordinates: ['helper'] },
    { id: 'capA', name: 'CapA', backend: 'claude', isLeader: true, subordinates: ['workerA'] },
    { id: 'capB', name: 'CapB', backend: 'claude', isLeader: true, subordinates: ['workerB'] },
    { id: 'helper', name: 'Helper', backend: 'claude' },
    { id: 'workerA', name: 'WorkerA', backend: 'claude' },
    { id: 'workerB', name: 'WorkerB', backend: 'claude' },
    // 名单拒绝样例：停用 / 只读共享 / 后端不可 MCP / 与总协调重名
    { id: 'capOff', name: 'CapOff', backend: 'claude', isLeader: true, disabled: true },
    { id: 'capShared', name: 'CapShared', backend: 'claude', isLeader: true, sharedWorkspace: true },
    { id: 'capPi', name: 'CapPi', backend: 'pi', isLeader: true },
    { id: 'capDup', name: 'Coord', backend: 'claude', isLeader: true }
  ]

  const store = new TaskStore(path.join(temp, 'data'))
  const issueStore = new IssueStore(globalThis.__teamCollabIpcDir)
  const taskService = new TaskService({ store, issueStore, getAgent: (id) => agents.find((agent) => agent.id === id) })
  const enqueued = []
  const published = []
  const context = {
    agents,
    backends: new Map(),
    store,
    issueStore,
    createTask: (input, trigger) => taskService.createTask(input, trigger),
    // 对齐 index.ts 的注入：底层 TaskService.createTeamCollabTask + 实时名单 + runner.teamCollabCanUseMcp
    //（此处以「claude 注册且可 MCP、pi 不可」模拟 supportsResume + mcp 通道判定）
    createTeamCollabTask: (input) => taskService.createTeamCollabTask(input, {
      getTeam: () => agents,
      canUseMcp: (backendId) => backendId === 'claude'
    }),
    runner: { enqueue: (task) => enqueued.push(task.id) },
    publishIssueUpdate: (task) => published.push(task.id),
    getWindow: () => null
  }
  registerIssueIpc(context)
  registerTaskIpc(context)
  const handlers = globalThis.__teamCollabIpcHandlers
  const createIssue = handlers.get('issues:create')
  const createTask = handlers.get('tasks:create')

  const group = (captainId, writeScope, dependsOn = []) => ({
    captainId, responsibility: `模块 ${captainId}`, acceptance: ['测试通过'], dependsOn, writeScope
  })
  const manualRequest = {
    mode: 'manual', captainIds: ['capA', 'capB'],
    plan: { groups: [group('capA', ['a/']), group('capB', ['b/'], ['capA'])], coordinatorScope: ['docs/'], sharedFiles: [] }
  }
  const negotiatedRequest = { mode: 'negotiated', captainIds: ['capA', 'capB'] }
  const taskCount = () => store.list().length

  // 1. 手动请求：tasks:create 立即执行 —— teamCollab 落根任务、thinking/memoryBudget/trigger 不遗漏
  const manualTask = await createTask(null, {
    title: '联合攻坚·手动分工', prompt: 'work', workdir: repo, agentId: 'coord',
    thinking: 'high', memoryBudget: { processGiB: 2, treeGiB: 4 },
    teamCollab: manualRequest, requestId: 'tc-manual'
  })
  assert.equal(taskCount(), 1)
  assert.equal(manualTask.agentId, 'coord')
  assert.equal(manualTask.trigger, 'assignment')
  assert.equal(manualTask.thinking, 'high')
  assert.deepEqual(manualTask.memoryBudget, { processGiB: 2, treeGiB: 4 })
  assert.equal(manualTask.teamCollab.version, 1)
  assert.equal(manualTask.teamCollab.mode, 'manual')
  assert.equal(manualTask.teamCollab.planVersion, 1)
  assert.equal(manualTask.teamCollab.status, 'active')
  assert.equal(manualTask.teamCollab.captainIds.join(','), 'capA,capB')
  assert.deepEqual(manualTask.teamCollab.plan.groups.map((g) => g.captainId), ['capA', 'capB'])
  assert.deepEqual(manualTask.teamCollab.plan.groups[1].writeScope, ['b/'])
  assert.equal(manualTask.parked, undefined)
  assert.deepEqual(enqueued, [manualTask.id], '立即执行请求入队')
  ok('手动请求经 tasks:create 落 teamCollab 根任务，thinking/内存额度随单保留，立即入队')

  // 2. 协商请求：issues:create + startNow:false —— parked、计划版本 0、投影立即可见
  const beforeParked = { enq: enqueued.length, pub: published.length }
  const issue = await createIssue(null, {
    title: '联合攻坚·协商分工', description: 'work', workdir: repo, agentId: 'coord',
    startNow: false, teamCollab: negotiatedRequest
  })
  const negotiatedTask = store.get(issue.taskId)
  assert.equal(taskCount(), 2)
  assert.equal(negotiatedTask.teamCollab.mode, 'negotiated')
  assert.equal(negotiatedTask.teamCollab.planVersion, 0)
  assert.equal(negotiatedTask.teamCollab.plan, undefined)
  assert.equal(negotiatedTask.teamCollab.status, 'planning')
  assert.equal(negotiatedTask.parked, true, 'startNow:false 创建即停放')
  assert.equal(enqueued.length, beforeParked.enq, 'parked 任务不入队')
  assert.equal(published.length, beforeParked.pub + 1, '停放任务也发布投影')
  assert.equal(issueStore.get(negotiatedTask.issueId)?.taskId, negotiatedTask.id, '投影可见')
  assert.equal(issue.id, negotiatedTask.issueId, 'issues:create 返回 Issue 契约')
  ok('协商请求经 issues:create 停放创建（planVersion 0 / planning），不入队但投影立即可见')

  // 3. 非法 trigger / continuousRelay 组合：准入拒绝，错误不入队不留单
  const beforeReject = { count: taskCount(), enq: enqueued.length, pub: published.length }
  await assert.rejects(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord', trigger: 'handoff', teamCollab: negotiatedRequest }),
    /联合攻坚仅支持独立新任务/
  )
  await assert.rejects(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord', continuousRelay: true, teamCollab: negotiatedRequest }),
    /联合攻坚仅支持独立新任务/
  )
  await assert.rejects(
    () => createIssue(null, { title: 'x', description: 'p', workdir: repo, agentId: 'coord', trigger: 'manual', teamCollab: negotiatedRequest }),
    /联合攻坚仅支持独立新任务/
  )
  assert.equal(taskCount(), beforeReject.count, '非法组合不留单')
  assert.equal(enqueued.length, beforeReject.enq, '非法组合不入队')
  assert.equal(published.length, beforeReject.pub, '非法组合不发布投影')
  ok('非法 trigger 与 continuousRelay 组合被准入拒绝，无入队/投影/落单副作用')

  // 4. 无效 Git 与无效名单：错误不入队不留单
  await assert.rejects(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: plainDir, agentId: 'coord', teamCollab: negotiatedRequest }),
    /Git 工作区/, '非 Git 目录拒单'
  )
  git(repo, 'checkout', '-q', '--detach')
  await assert.rejects(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord', teamCollab: negotiatedRequest }),
    /Git 工作区/, '分离 HEAD 拒单'
  )
  git(repo, 'checkout', '-q', 'main')
  const rosterReject = (captainIds, pattern, label) => assert.rejects(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord', teamCollab: { mode: 'negotiated', captainIds } }),
    pattern, label
  )
  await rosterReject(['ghost'], /协作队长不存在/, '不存在的队长拒单')
  await rosterReject(['capOff'], /已被停用/, '停用队长拒单')
  await rosterReject(['capShared'], /只读共享工作区/, '只读共享队长拒单')
  await rosterReject(['capPi'], /无法通过 MCP 通道委派/, '后端不可 MCP 拒单')
  await rosterReject(['capDup'], /重名/, '与总协调重名拒单')
  assert.throws(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord', teamCollab: { mode: 'negotiated', captainIds: ['coord'] } }),
    /总协调不能同时担任协作队长/, '总协调兼任队长同步拒绝'
  )
  assert.throws(
    () => createTask(null, { title: 'x', prompt: 'p', workdir: repo, agentId: 'ag_git', teamCollab: negotiatedRequest }),
    /系统内置 Agent/, '系统 Agent 总协调同步拒绝'
  )
  assert.equal(taskCount(), beforeReject.count, 'Git/名单拒绝全部不留单')
  assert.equal(enqueued.length, beforeReject.enq, 'Git/名单拒绝全部不入队')
  ok('无效 Git（非仓库/分离 HEAD）与无效名单（不存在/停用/只读共享/不可 MCP/重名/兼任/系统 Agent）全部拒单')

  // 5. 计划非法：parse 层同步拒绝（总协调兼任、缺组、循环、重叠、越界、坏形状、未知键）
  const manualBase = { title: 'x', prompt: 'p', workdir: repo, agentId: 'coord' }
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA'] } }), /手动模式必须提供计划/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { ...negotiatedRequest, plan: manualRequest.plan } }), /协商模式创建时不能提供计划/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA', 'capB'], plan: { groups: [group('capA', ['a/'])], coordinatorScope: [], sharedFiles: [] } } }), /缺少受邀队长/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA', 'capB'], plan: { groups: [group('capA', ['a/']), group('capB', ['b/'], ['capA']), group('capA2', ['c/'])], coordinatorScope: [], sharedFiles: [] } } }), /未受邀/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA', 'capB'], plan: { groups: [group('capA', ['a/'], ['capB']), group('capB', ['b/'], ['capA'])], coordinatorScope: [], sharedFiles: [] } } }), /依赖存在循环/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA'], plan: { groups: [group('capA', ['a/'])], coordinatorScope: ['a/'], sharedFiles: [] } } }), /重叠/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'manual', captainIds: ['capA'], plan: { groups: [group('capA', ['a/'])], coordinatorScope: [], sharedFiles: ['x.txt'] } } }), /越界/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollab: { mode: 'bogus', captainIds: ['capA'] } }), /联合攻坚模式必须为/)
  assert.throws(() => createTask(null, { ...manualBase, teamCollabRef: { role: 'captain' } }), /任务参数/, 'teamCollabRef 不是公开建单键')
  assert.equal(taskCount(), beforeReject.count, '计划非法全部不留单')
  ok('计划非法（缺计划/带计划/缺组/未受邀/循环/重叠/越界/坏模式/伪造 ref）在 parse 层同步拒绝')

  // 6. 重复提交：幂等返回同一单；同键不同请求冲突拒绝
  const dupeFirst = await createTask(null, {
    title: '联合攻坚·幂等', prompt: 'work', workdir: repo, agentId: 'coord', startNow: false,
    teamCollab: manualRequest, requestId: 'tc-dupe'
  })
  const dupeCount = taskCount()
  const dupeEnq = enqueued.length
  const dupeSecond = await createTask(null, {
    title: '联合攻坚·幂等', prompt: 'work', workdir: repo, agentId: 'coord', startNow: false,
    teamCollab: manualRequest, requestId: 'tc-dupe'
  })
  assert.equal(dupeSecond.id, dupeFirst.id, '幂等重放返回已有任务')
  assert.equal(taskCount(), dupeCount, '重放不建新单')
  assert.equal(enqueued.length, dupeEnq, '重放不重复入队')
  await assert.rejects(
    () => createTask(null, {
      title: '联合攻坚·幂等', prompt: 'work', workdir: repo, agentId: 'coord', startNow: false,
      teamCollab: { mode: 'manual', captainIds: ['capA'], plan: { groups: [group('capA', ['a/'])], coordinatorScope: ['docs/'], sharedFiles: [] } },
      requestId: 'tc-dupe'
    }),
    /Conflicting team collaboration request/, '同键不同计划冲突拒绝'
  )
  assert.equal(taskCount(), dupeCount, '冲突拒绝不留单')
  ok('重复提交幂等返回同一任务，同键不同队长/计划冲突拒绝')

  // 7. 普通请求同步兼容：同步返回（非 Promise）、同步抛错、排队与投影语义不变
  const plainTask = createTask(null, { title: '普通任务', prompt: 'p', workdir: '', agentId: 'coord' })
  assert.equal(typeof plainTask.then, 'undefined', '普通 tasks:create 保持同步返回')
  assert.deepEqual(enqueued.at(-1), plainTask.id)
  const plainIssue = createIssue(null, { title: '普通 Issue', description: 'p', workdir: '', agentId: 'coord' })
  assert.equal(typeof plainIssue.then, 'undefined', '普通 issues:create 保持同步返回')
  assert.equal(plainIssue.taskId, store.get(plainIssue.taskId).id)
  assert.deepEqual(enqueued.at(-1), plainIssue.taskId)
  assert.throws(() => createTask(null, { title: '', prompt: 'p', workdir: '' }), /title 不能为空/, '普通路径同步抛错保留')
  assert.throws(() => createIssue(null, { title: 'x', description: 'p', workdir: '', titleAuto: 'yes' }), /titleAuto 必须是布尔值/, 'titleAuto 类型校验保留')
  assert.throws(() => createTask(null, { title: 'x', prompt: 'p', workdir: '', agentId: 'ag_git' }), /系统内置 Agent/, '普通路径系统 Agent 同步拒绝')
  assert.equal(store.get(plainTask.id).trigger, 'assignment')
  ok('普通请求保持同步返回与同步抛错，排队/投影/系统 Agent 门禁零变化')

  console.log(`smoke-team-collab-ipc: ${passed} 组通过`)
} finally {
  delete globalThis.__teamCollabIpcHandlers
  delete globalThis.__teamCollabIpcDir
  try { store.flush(); issueStore.close() } catch {}
  try { fs.rmSync(temp, { recursive: true, force: true }) } catch {}
}

console.log('✅ TEAM COLLAB IPC SMOKE PASSED')
process.exit(0)

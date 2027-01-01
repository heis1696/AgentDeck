// 联合攻坚（阶段 1/4）开发派单末端硬校验与身份落盘冒烟：
// 覆盖身份落盘（TaskService.createChildTask 与 standalone 双路径 + 防伪）、
// 依赖未集成 / 重复组 / 跨队长互派 / worker 末级再派 / 借调目标 / 只读目标、
// 非 Git / 空工作区 / 隔离失败不降级共享、写入范围越界与缺省继承与无范围拒绝、
// 旧版本 / 非 active 计划 / 建树中与绑定中版本漂移复核与失败回收，以及非协同任务回归。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-collab-dispatch-'))
const bundleDir = path.join(tempRoot, 'bundles')
fs.mkdirSync(bundleDir, { recursive: true })

const gitSource = path.join(root, 'src/main/git.ts')
const gitHookPlugin = {
  name: 'team-collab-git-hook',
  setup(builder) {
    builder.onResolve({ filter: /^\.\.?\/git$/ }, (args) => (
      /[\\/]execution[\\/]child-spawner\.ts$/.test(args.importer)
        ? { path: 'git-hook', namespace: 'git-hook' }
        : undefined
    ))
    builder.onResolve({ filter: /.*/, namespace: 'git-hook' }, () => ({ path: gitSource, namespace: 'file' }))
    builder.onLoad({ filter: /.*/, namespace: 'git-hook' }, () => ({
      loader: 'js',
      contents: `
        import * as real from ${JSON.stringify(gitSource)};
        export * from ${JSON.stringify(gitSource)};
        export async function createWorktree(...args) {
          const res = await real.createWorktree(...args);
          await globalThis.__teamCollabGitHook?.('afterCreateWorktree', { args, res });
          return res;
        }
        export async function setWorktreeOwner(...args) {
          await globalThis.__teamCollabGitHook?.('beforeSetWorktreeOwner', { args });
          const res = await real.setWorktreeOwner(...args);
          await globalThis.__teamCollabGitHook?.('afterSetWorktreeOwner', { args, res });
          return res;
        }
      `
    }))
  }
}

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

function runGit(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}

function initRepo(dir, { commit = true } = {}) {
  fs.mkdirSync(dir, { recursive: true })
  runGit(dir, 'init', '-q', '-b', 'main')
  runGit(dir, 'config', 'user.email', 'smoke@example.invalid')
  runGit(dir, 'config', 'user.name', 'AgentDeck Smoke')
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'init\n')
    runGit(dir, 'add', 'README.md')
    runGit(dir, 'commit', '-qm', 'init')
  }
}

function makeTeamCollab({
  status = 'active',
  planVersion = 1,
  captainIds = ['capA', 'capB'],
  groups = [
    {
      captainId: 'capA',
      responsibility: '模块 A',
      acceptance: ['通过测试 A'],
      dependsOn: [],
      writeScope: ['src/group-a/']
    },
    {
      captainId: 'capB',
      responsibility: '模块 B',
      acceptance: ['通过测试 B'],
      dependsOn: ['capA'],
      writeScope: ['src/group-b/', 'src/shared-b.ts']
    }
  ],
  coordinatorScope = ['src/coord/'],
  progress = [
    { groupId: 'capA', status: 'pending' },
    { groupId: 'capB', status: 'pending' }
  ]
} = {}) {
  return {
    version: 1,
    mode: 'manual',
    captainIds,
    planVersion,
    plan: {
      groups,
      coordinatorScope,
      sharedFiles: []
    },
    groups: progress,
    reviews: [],
    status,
    intents: []
  }
}

try {
  const buildTarget = async (src, out, plugins = []) => {
    const outfile = path.join(bundleDir, out)
    await build({
      entryPoints: [path.join(root, src)],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      plugins,
      external: ['electron'],
      logLevel: 'silent'
    })
    return import(pathToFileURL(outfile).href)
  }

  const [
    dispatchMod,
    storeMod,
    issueStoreMod,
    taskServiceMod,
    runnerMod,
    persistenceMod
  ] = await Promise.all([
    buildTarget('src/main/team-collab/dispatch.ts', 'dispatch.cjs'),
    buildTarget('src/main/store.ts', 'store.cjs'),
    buildTarget('src/main/issue-store.ts', 'issue-store.cjs'),
    buildTarget('src/main/task-service.ts', 'task-service.cjs'),
    buildTarget('src/main/runner.ts', 'runner.cjs', [gitHookPlugin]),
    buildTarget('src/main/persistence.ts', 'persistence.cjs')
  ])

  const {
    validateTeamCollabInitiator,
    validateTeamCollabDispatch
  } = dispatchMod
  const { TaskStore } = storeMod
  const { IssueStore } = issueStoreMod
  const { TaskService } = taskServiceMod
  const { TaskRunner } = runnerMod
  const { createExecutionOwner } = persistenceMod

  const makeRunner = (store, team, { attachService = null, borrowMembers = [] } = {}) => {
    const fakeBackend = {
      id: 'fake',
      label: 'Fake',
      supportsResume: true,
      async probe() { return { ok: true, detail: '' } },
      async start() {
        return { sessionId: 'sess_fake', async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner = new TaskRunner(
      store,
      new Map([['fake', fakeBackend], ['zcode', fakeBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }),
      () => {},
      { send: () => {} }
    )
    runner.attachTeam(() => team)
    if (attachService) runner.attachTaskService(attachService)
    if (borrowMembers.length > 0) {
      runner.attachBorrowService({
        listIssueMembers: () => borrowMembers,
        get: () => undefined
      })
    }
    return runner
  }

  // =========================================================================
  // 1. 身份落盘与防伪（TaskService + standalone 双路径）
  // =========================================================================
  console.log('1. 身份落盘与防伪：')
  {
    const repo = path.join(tempRoot, 'repo-1')
    const data = path.join(tempRoot, 'data-1')
    initRepo(repo)

    const team = [
      // 受邀队长不在总协调的编制中，必须通过本次任务授权解析。
      { id: 'coord', name: 'Coord', backend: 'fake', isLeader: true, role: '总协调队长', subordinates: ['uninvitedCap', 'coordWorker', 'roWorker', 'borrowedWorker'] },
      { id: 'capA', name: 'CapA', backend: 'fake', isLeader: true, role: '协作队长', subordinates: ['workerA', 'capB', 'roWorker'] },
      { id: 'capB', name: 'CapB', backend: 'fake', isLeader: true, role: '协作队长', subordinates: ['workerB'] },
      { id: 'uninvitedCap', name: 'UninvitedCap', backend: 'fake', isLeader: true, role: '其他队长', subordinates: ['workerB'] },
      { id: 'coordWorker', name: 'CoordWorker', backend: 'fake', role: '普通开发' },
      { id: 'workerA', name: 'WorkerA', backend: 'fake', role: '普通开发' },
      { id: 'workerB', name: 'WorkerB', backend: 'fake', role: '普通开发' },
      { id: 'publicWorker', name: 'PublicWorker', backend: 'fake', role: '公共普通开发', isPublic: true },
      { id: 'roWorker', name: 'ReadOnlyWorker', backend: 'fake', role: '只读审码', sharedWorkspace: true },
      { id: 'borrowedWorker', name: 'BorrowedWorker', backend: 'fake', role: '借调', temporaryForIssue: true }
    ]

    const store = new TaskStore(data)
    const issueStore = new IssueStore(data, {
      taskDocument: () => store.documentForProjection(),
      noteTaskIndexWritten: () => store.noteIndexWrittenExternally()
    })
    const service = new TaskService({ store, issueStore, getAgent: (id) => team.find((a) => a.id === id) })
    const runner = makeRunner(store, team, { attachService: service })

    // 1a. 公开建单入口绝不允许伪造 teamCollab / teamCollabRef
    const forgedPublic = service.create({
      title: 'forged public',
      prompt: 'work',
      workdir: repo,
      agentId: 'coord',
      teamCollab: makeTeamCollab(),
      teamCollabRef: { rootTaskId: 't_fake', groupId: 'capA', planVersion: 1, role: 'captain' }
    })
    ok(forgedPublic.teamCollab === undefined && forgedPublic.teamCollabRef === undefined, 'TaskService.create 忽略外部伪造的 teamCollab / teamCollabRef')

    // 1b. 普通父任务下 createChildTask 伪造 teamCollabRef 必拒
    assert.throws(
      () => service.createChildTask({
        parentTaskId: forgedPublic.id,
        title: 'forged child',
        prompt: 'work',
        backend: 'fake',
        agentId: 'workerA',
        teamCollabRef: { rootTaskId: forgedPublic.id, groupId: 'capA', planVersion: 1, role: 'worker' }
      }),
      /普通父任务|不能绑定|无效/
    )
    ok(true, 'TaskService.createChildTask 拒绝在非协同父任务上伪造 teamCollabRef')

    const beforeTeam = structuredClone(team)
    const admission = { getTeam: () => team, canUseMcp: id => id === 'fake' }
    const input = {
      title: '联合攻坚根', prompt: 'coord', workdir: repo, agentId: 'coord', requestId: 'joint-1',
      teamCollab: { mode: 'manual', captainIds: ['capA', 'capB'], plan: makeTeamCollab().plan }
    }
    await assert.rejects(service.createTeamCollabTask({ ...input, workdir: data }, admission), /Git/)
    await assert.rejects(service.createTeamCollabTask({ ...input, continuousRelay: true }, admission), /接力/)
    await assert.rejects(service.createTeamCollabTask(input, { ...admission, canUseMcp: () => false }), /MCP/)
    assert.equal(store.list().length, 1)
    const rootTask = await service.createTeamCollabTask(input, admission)
    assert.equal((await service.createTeamCollabTask(input, admission)).id, rootTask.id)
    assert.deepEqual(rootTask.teamCollab, makeTeamCollab())
    assert.deepEqual(team, beforeTeam)
    assert.throws(() => service.create(input), /Conflicting/)
    const fork = service.create({ title: 'fork', prompt: 'fork', agentId: 'coord', workdir: repo, forkedFromTaskId: rootTask.id })
    const next = service.create({ title: 'relay', prompt: 'relay', agentId: 'coord', workdir: repo, continuesFrom: rootTask.id })
    for (const derived of [fork, next]) {
      assert.equal(derived.teamCollab, undefined)
      assert.equal(derived.teamCollabRef, undefined)
    }
    ok(true, '主进程专用建单校验 Git、MCP、幂等与编制，分叉和接力不继承授权')

    // 1c. createChildTask 校验：调查单 / 借调单 / 跨队长 / 错误版本 / 错误 groupId 均拒
    assert.throws(
      () => service.createChildTask({
        parentTaskId: rootTask.id, title: 'inv', prompt: 'read', backend: 'fake', agentId: 'workerA',
        investigation: true, teamCollabRef: { rootTaskId: rootTask.id, groupId: 'coord', planVersion: 1, role: 'worker' }
      }),
      /不能绑定/
    )
    assert.throws(
      () => service.createChildTask({
        parentTaskId: rootTask.id, title: 'stale', prompt: 'work', backend: 'fake', agentId: 'capA',
        teamCollabRef: { rootTaskId: rootTask.id, groupId: 'capA', planVersion: 99, role: 'captain' }
      }),
      /版本|不一致/
    )
    assert.throws(
      () => service.createChildTask({
        parentTaskId: rootTask.id, title: 'wrong group', prompt: 'work', backend: 'fake', agentId: 'coordWorker',
        teamCollabRef: { rootTaskId: rootTask.id, groupId: 'capA', planVersion: 1, role: 'worker' }
      }),
      /无效|groupId/
    )
    ok(true, 'TaskService.createChildTask 拒绝调查/错误版本/错误 groupId 的伪造 teamCollabRef')

    // 1d. 通过 Runner + TaskService.createChildTask 路径验证：根->队长、根->直属队员、队长->队员（直属 + 公共跨组复用）
    // （直接测试 spawnDelegateChild 时使用已落盘运行态或排队态；另在第 5 节再测真实 runner.enqueue 持有 RunClaim 路径）
    store.update(rootTask.id, { runId: 'run_root_1', status: 'done', endedAt: Date.now() })

    const capChild = await runner.spawnDelegateChild(rootTask.id, {
      to: 'CapA',
      prompt: '开发模块 A',
      writeScope: ['src/group-a/entry.ts']
    }, 'run_root_1')
    ok(
      capChild !== null
      && capChild.teamCollabRef?.rootTaskId === rootTask.id
      && capChild.teamCollabRef.groupId === 'capA'
      && capChild.teamCollabRef.planVersion === 1
      && capChild.teamCollabRef.role === 'captain'
      && Boolean(capChild.worktree)
      && capChild.workdir === capChild.worktree?.path
      && !capChild.unavailableReason,
      'TaskService.createChildTask 路径：总协调派队长正确落盘 teamCollabRef(role=captain, groupId=capA) 与隔离 worktree'
    )

    const reloaded = new TaskStore(data)
    assert.deepEqual(reloaded.get(rootTask.id)?.teamCollab, store.get(rootTask.id)?.teamCollab, '重载保留根计划')
    assert.deepEqual(reloaded.get(capChild.id)?.teamCollabRef, capChild.teamCollabRef, '重载保留协作队长身份')
    assert.deepEqual(reloaded.get(capChild.id)?.teamCollabRef?.writeScope, ['src/group-a/entry.ts'])
    const corrupt = storeMod.migrateTaskRecord({ ...rootTask, teamCollab: { ...rootTask.teamCollab, groups: [] } })
    assert.equal(corrupt.status, 'failed')
    assert.equal(corrupt.teamCollab.status, 'needs_check')
    assert.deepEqual(corrupt.teamCollab.captainIds, [])
    assert.deepEqual(storeMod.migrateTaskRecord(corrupt), corrupt)
    ok(true, '重载保留当前计划和组归属，损坏的计划隔离且不再授权')
    const rootWorkerChild = await runner.spawnDelegateChild(rootTask.id, {
      to: 'CoordWorker',
      prompt: '修改总协调边界文件'
    }, 'run_root_1')
    ok(
      rootWorkerChild !== null
      && rootWorkerChild.teamCollabRef?.rootTaskId === rootTask.id
      && rootWorkerChild.teamCollabRef.groupId === 'coord'
      && rootWorkerChild.teamCollabRef.planVersion === 1
      && rootWorkerChild.teamCollabRef.role === 'worker'
      && Boolean(rootWorkerChild.worktree),
      'TaskService.createChildTask 路径：根派直属普通队员落盘 groupId=根 agentId, role=worker，且缺省继承 coordinatorScope'
    )

    // 队长 A 派发自己的直属队员 & 公共队员
    store.update(capChild.id, { runId: 'run_capA_1', status: 'done', endedAt: Date.now() })
    const capWorkerChild = await runner.spawnDelegateChild(capChild.id, {
      to: 'WorkerA',
      prompt: '实现 A 子模块',
      writeScope: ['src/group-a/sub/']
    }, 'run_capA_1')
    const capPublicChild = await runner.spawnDelegateChild(capChild.id, {
      to: 'PublicWorker',
      prompt: '公共队员参与 A 组'
    }, 'run_capA_1')
    assert.deepEqual(new TaskStore(data).get(capWorkerChild.id)?.teamCollabRef?.writeScope, ['src/group-a/sub/'])
    ok(
      capWorkerChild !== null
      && capWorkerChild.teamCollabRef?.rootTaskId === rootTask.id
      && capWorkerChild.teamCollabRef.groupId === 'capA'
      && capWorkerChild.teamCollabRef.planVersion === 1
      && capWorkerChild.teamCollabRef.role === 'worker'
      && Boolean(capWorkerChild.worktree),
      '队长派直属普通队员正确落盘 teamCollabRef(groupId=capA, role=worker) 与隔离 worktree'
    )
    ok(
      capPublicChild !== null
      && capPublicChild.teamCollabRef?.groupId === 'capA'
      && capPublicChild.teamCollabRef.role === 'worker',
      '队长派公共普通队员（isPublic）正确落盘 teamCollabRef'
    )

    // 校验 tasks.json 磁盘持久化确实写入了 teamCollabRef
    store.flush()
    const rawTasks = JSON.parse(fs.readFileSync(path.join(data, 'tasks', 'tasks.json'), 'utf8')).tasks
    const persistedCap = rawTasks.find((t) => t.id === capChild.id)
    const persistedWorker = rawTasks.find((t) => t.id === capWorkerChild.id)
    ok(
      persistedCap?.teamCollabRef?.groupId === 'capA'
      && persistedCap?.teamCollabRef?.role === 'captain'
      && persistedWorker?.teamCollabRef?.groupId === 'capA'
      && persistedWorker?.teamCollabRef?.role === 'worker',
      'tasks.json 磁盘记录包含精确 teamCollabRef 身份'
    )

    // 1e. standalone 路径（不挂 taskCreator，直走 store.create + updateIf）
    const standaloneData = path.join(tempRoot, 'data-standalone')
    const standaloneStore = new TaskStore(standaloneData)
    const standaloneRunner = makeRunner(standaloneStore, team)
    const standaloneRoot = standaloneStore.create({ title: 'standalone root', prompt: 'coord', workdir: repo, backend: 'fake', agentId: 'coord' })
    standaloneStore.update(standaloneRoot.id, { teamCollab: makeTeamCollab(), runId: 'run_sa_root', status: 'done', endedAt: Date.now() })
    const saCap = await standaloneRunner.spawnDelegateChild(standaloneRoot.id, { to: 'CapA', prompt: 'standalone cap' }, 'run_sa_root')
    const saWorker = await standaloneRunner.spawnDelegateChild(standaloneRoot.id, { to: 'CoordWorker', prompt: 'standalone root worker' }, 'run_sa_root')
    standaloneStore.flush()
    const rawStandalone = JSON.parse(fs.readFileSync(path.join(standaloneData, 'tasks', 'tasks.json'), 'utf8')).tasks
    ok(
      saCap?.teamCollabRef?.role === 'captain' && saCap.teamCollabRef.groupId === 'capA' && Boolean(saCap.worktree)
      && saWorker?.teamCollabRef?.role === 'worker' && saWorker.teamCollabRef.groupId === 'coord' && Boolean(saWorker.worktree)
      && rawStandalone.find((t) => t.id === saCap.id)?.teamCollabRef?.groupId === 'capA',
      'standalone 路径（无 taskCreator）同样正确落盘 teamCollabRef 并建立隔离 worktree'
    )

    await runner.shutdown()
    await standaloneRunner.shutdown()
    issueStore.close()
  }

  // =========================================================================
  // 2. 依赖未集成、重复组、跨队长互派、worker 末级再派、借调与只读目标、越界、缺省继承
  // =========================================================================
  console.log('2. 依赖、重复组、末级、只读、借调、跨队长、越界与缺省继承：')
  {
    const repo = path.join(tempRoot, 'repo-2')
    const data = path.join(tempRoot, 'data-2')
    initRepo(repo)

    const team = [
      { id: 'coord', name: 'Coord', backend: 'fake', isLeader: true, role: '总协调队长', subordinates: ['capA', 'capB', 'uninvitedCap', 'roWorker', 'coordWorker'] },
      { id: 'capA', name: 'CapA', backend: 'fake', isLeader: true, role: '协作队长', subordinates: ['workerA', 'capB', 'roWorker', 'borrowedWorker'] },
      { id: 'capB', name: 'CapB', backend: 'fake', isLeader: true, role: '协作队长', subordinates: ['workerB'] },
      { id: 'uninvitedCap', name: 'UninvitedCap', backend: 'fake', isLeader: true, role: '未受邀队长', subordinates: [] },
      { id: 'coordWorker', name: 'CoordWorker', backend: 'fake', role: '普通开发' },
      { id: 'workerA', name: 'WorkerA', backend: 'fake', role: '普通开发' },
      { id: 'workerB', name: 'WorkerB', backend: 'fake', role: '普通开发' },
      { id: 'publicWorker', name: 'PublicWorker', backend: 'fake', role: '公共普通开发', isPublic: true },
      { id: 'roWorker', name: 'ReadOnlyWorker', backend: 'fake', role: '只读审码', sharedWorkspace: true },
      { id: 'borrowedWorker', name: 'BorrowedWorker', backend: 'fake', role: '临时借调', temporaryForIssue: true }
    ]

    const store = new TaskStore(data)
    const issueStore = new IssueStore(data, {
      taskDocument: () => store.documentForProjection(),
      noteTaskIndexWritten: () => store.noteIndexWrittenExternally()
    })
    const service = new TaskService({ store, issueStore, getAgent: (id) => team.find((a) => a.id === id) })
    const runner = makeRunner(store, team, {
      attachService: service,
      borrowMembers: [{ targetAgentId: 'borrowedWorker', mode: 'edit', borrowId: 'brw_1' }]
    })

    const rootTask = service.create({ title: '联合攻坚2', prompt: 'coord', workdir: repo, backend: 'fake', agentId: 'coord' })
    store.update(rootTask.id, { teamCollab: makeTeamCollab(), runId: 'run_r2', status: 'done', endedAt: Date.now() })

    const worktreeDirsCount = () => {
      const wtRoot = path.join(repo, '.agentdeck-worktrees')
      return fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot).filter((name) => name !== '.metadata').length : 0
    }

    // 2a. 依赖未 integrated 拒绝（不得建 worktree）
    const depReject = await runner.spawnDelegateChild(rootTask.id, { to: 'CapB', prompt: '依赖未就绪' }, 'run_r2')
    ok(depReject === null && worktreeDirsCount() === 0, '依赖组未 integrated 时在建树前拒绝派发 CapB（零 worktree 创建）')

    // 2b. 只读目标（sharedWorkspace: true）拒绝
    const roReject = await runner.spawnDelegateChild(rootTask.id, { to: 'ReadOnlyWorker', prompt: '只读目标' }, 'run_r2')
    ok(roReject === null && worktreeDirsCount() === 0, '总协调派给 sharedWorkspace 只读目标在建树前拒绝')

    // 2c. 未受邀队长作为普通队员拒绝
    const uninvitedReject = await runner.spawnDelegateChild(rootTask.id, { to: 'UninvitedCap', prompt: '未受邀' }, 'run_r2')
    ok(uninvitedReject === null && worktreeDirsCount() === 0, '未受邀队长不能被总协调当作普通队员派发')

    // 2d. 越界声明（超出 coordinatorScope）拒绝 + 非法路径拒绝 + 空 writeScope 拒绝
    const oosCoord = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '越界', writeScope: ['src/group-a/x.ts'] }, 'run_r2')
    const emptyScopeCoord = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '空范围', writeScope: [] }, 'run_r2')
    const badPathCoord = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '非法', writeScope: ['../escape.ts'] }, 'run_r2')
    ok(oosCoord === null && emptyScopeCoord === null && badPathCoord === null && worktreeDirsCount() === 0, '越界/空数组/非法路径 writeScope 均在建树前拒绝')

    // 2e. 派发 CapA 成功 + 重复派发 CapA 拒绝
    const capA = await runner.spawnDelegateChild(rootTask.id, { to: 'CapA', prompt: '开发组 A' }, 'run_r2')
    ok(capA !== null && worktreeDirsCount() === 1, 'CapA 首次派单成功并建树 1 棵')
    const dupCapA = await runner.spawnDelegateChild(rootTask.id, { to: 'CapA', prompt: '再次派发组 A' }, 'run_r2')
    ok(dupCapA === null && worktreeDirsCount() === 1, '拒绝已派重复组 CapA（不新建第 2 棵 worktree）')

    // 2f. 队长 A 跨队长互派 CapB 拒绝；队长派只读目标拒绝；队长派借调目标拒绝；队长越界范围拒绝；
    store.update(capA.id, { runId: 'run_capA2', status: 'done', endedAt: Date.now() })
    const crossCapReject = await runner.spawnDelegateChild(capA.id, { to: 'CapB', prompt: '跨队长派单' }, 'run_capA2')
    const capRoReject = await runner.spawnDelegateChild(capA.id, { to: 'ReadOnlyWorker', prompt: '只读' }, 'run_capA2')
    const capBorrowDirect = await runner.spawnDelegateChild(capA.id, { to: 'BorrowedWorker', prompt: '借调' }, 'run_capA2')
    const capBorrowOpt = await runner.childSpawner.spawnDelegateChild(capA.id, { to: 'WorkerA', prompt: '带 borrow opt' }, 'run_capA2', {
      allowBorrowedTarget: true,
      borrow: { borrowId: 'brw_x', parentTaskId: capA.id, mode: 'edit', targetAgentId: 'workerA', targetName: 'WorkerA', grant: 'once' }
    })
    const capPrefixTrap = await runner.spawnDelegateChild(capA.id, { to: 'WorkerA', prompt: '前缀越界', writeScope: ['src/group-ab/hack.ts'] }, 'run_capA2')
    const capParentDir = await runner.spawnDelegateChild(capA.id, { to: 'WorkerA', prompt: '父目录越界', writeScope: ['src/'] }, 'run_capA2')
    ok(
      crossCapReject === null
      && capRoReject === null
      && capBorrowDirect === null
      && capBorrowOpt === null
      && capPrefixTrap === null
      && capParentDir === null,
      '队长侧拒绝跨队长互派、只读目标、借调队员、目录前缀陷阱与越界范围'
    )

    // 2g. 队长派 WorkerA（声明合法子集）成功；WorkerA 末级再派拒绝！
    const workerA = await runner.spawnDelegateChild(capA.id, { to: 'WorkerA', prompt: '改子文件', writeScope: ['src/group-a/mod.ts'] }, 'run_capA2')
    ok(workerA !== null && workerA.teamCollabRef?.role === 'worker', '队长派发合法范围内普通队员成功')
    store.update(workerA.id, { runId: 'run_workerA2', status: 'done', endedAt: Date.now() })
    const workerRedispatch = await runner.spawnDelegateChild(workerA.id, { to: 'WorkerB', prompt: '末级再派' }, 'run_workerA2')
    ok(workerRedispatch === null, '普通队员（worker）为末级，禁止再次派单')

    // 2h. 只读调查子单 / 普通未绑定协同子单 试图再派也被拒绝
    const invChild = service.createChildTask({
      parentTaskId: capA.id, title: '只读调查', prompt: 'read', backend: 'fake', agentId: 'workerA', investigation: true
    })
    store.update(invChild.id, { runId: 'run_inv', status: 'done', endedAt: Date.now() })
    const invDispatch = await runner.spawnDelegateChild(invChild.id, { to: 'WorkerA', prompt: '借调查权开发' }, 'run_inv')
    ok(invDispatch === null, '只读调查子单不能发起协同开发派单')

    // 2i. 依赖组 capA 标记 integrated 后，CapB 可派发，且 PublicWorker 可跨组复用！
    store.update(rootTask.id, {
      teamCollab: makeTeamCollab({
        progress: [
          { groupId: 'capA', status: 'integrated', taskId: capA.id },
          { groupId: 'capB', status: 'pending' }
        ]
      })
    })
    const capB = await runner.spawnDelegateChild(rootTask.id, { to: 'CapB', prompt: '开发组 B' }, 'run_r2')
    ok(capB !== null && capB.teamCollabRef?.groupId === 'capB' && capB.teamCollabRef.role === 'captain', '前置依赖组 integrated 后成功派发 CapB')
    store.update(capB.id, { runId: 'run_capB2', status: 'done', endedAt: Date.now() })
    const pubInB = await runner.spawnDelegateChild(capB.id, { to: 'PublicWorker', prompt: '跨组复用公共队员', writeScope: ['src/shared-b.ts'] }, 'run_capB2')
    ok(pubInB !== null && pubInB.teamCollabRef?.groupId === 'capB' && pubInB.teamCollabRef.role === 'worker', '公共普通队员可跨组复用且 groupId 归属当前组 capB')

    // 验证目录比精确文件宽越界（CapB 范围含 src/shared-b.ts 文件，不可声明目录 src/）
    const widenFileToDir = await runner.spawnDelegateChild(capB.id, { to: 'WorkerB', prompt: '目录覆盖单文件越界', writeScope: ['src/shared-b.ts/'] }, 'run_capB2')
    ok(widenFileToDir === null, '范围声明不允许将精确文件扩写为目录前缀')

    // 2j. 禁止无范围开发（组 writeScope 或 coordinatorScope 为空）
    const emptyScopeRoot = service.create({ title: '无范围', prompt: 'coord', workdir: repo, backend: 'fake', agentId: 'coord' })
    store.update(emptyScopeRoot.id, {
      teamCollab: makeTeamCollab({
        coordinatorScope: [],
        groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: [] }],
        captainIds: ['capA'],
        progress: [{ groupId: 'capA', status: 'pending' }]
      }),
      runId: 'run_es', status: 'done', endedAt: Date.now()
    })
    const noCoordScope = await runner.spawnDelegateChild(emptyScopeRoot.id, { to: 'CoordWorker', prompt: '无范围直属' }, 'run_es')
    const noCapScope = await runner.spawnDelegateChild(emptyScopeRoot.id, { to: 'CapA', prompt: '无范围队长' }, 'run_es')
    ok(noCoordScope === null && noCapScope === null, 'coordinatorScope 或组 writeScope 为空时禁止无范围开发')

    // 2k. 验证与 child-delivery 解耦时，team-collab/dispatch.ts 直接校验不依赖 coordinator.subordinates 即可放行受邀队长
    const isolatedCoord = { id: 'coord', name: 'Coord', backend: 'fake', isLeader: true, subordinates: [] }
    const isolatedTeam = [isolatedCoord, ...team.slice(1)]
    const directInit = validateTeamCollabInitiator({ task: store.get(rootTask.id), team: isolatedTeam, getTask: (id) => store.get(id) })
    ok(directInit.kind === 'ready', 'validateTeamCollabInitiator 在无 subordinates 配置下也识别根协调者')
    if (directInit.kind === 'ready') {
      const capBNewPlan = makeTeamCollab({
        captainIds: ['capA', 'capB'],
        progress: [{ groupId: 'capA', status: 'integrated' }, { groupId: 'capB', status: 'pending' }]
      })
      const directRes = validateTeamCollabDispatch({
        initiator: { ...directInit, collab: capBNewPlan },
        task: store.get(rootTask.id),
        team: isolatedTeam,
        target: isolatedTeam.find((a) => a.id === 'capB'),
        call: {},
        allTasks: [],
        checkDuplicateGroup: true
      })
      ok(directRes.ok && directRes.teamCollabRef.role === 'captain' && directRes.teamCollabRef.groupId === 'capB', 'dispatch.ts 不依赖 coordinator.subordinates 即可校验受邀队长并缺省继承组范围')
    }

    await runner.shutdown()
    issueStore.close()
  }

  // =========================================================================
  // 3. 非 Git / 空目录 / 无提交仓库 / 建树失败（不降级共享）
  // =========================================================================
  console.log('3. 非 Git / 空目录 / 建树失败不降级共享：')
  {
    const nonGitDir = path.join(tempRoot, 'plain-dir')
    fs.mkdirSync(nonGitDir, { recursive: true })
    fs.writeFileSync(path.join(nonGitDir, 'a.txt'), 'hello\n')

    const unbornRepo = path.join(tempRoot, 'unborn-repo')
    initRepo(unbornRepo, { commit: false })

    const team = [
      { id: 'coord', name: 'Coord', backend: 'fake', isLeader: true, subordinates: ['capA', 'coordWorker'] },
      { id: 'capA', name: 'CapA', backend: 'fake', isLeader: true, subordinates: ['workerA'] },
      { id: 'coordWorker', name: 'CoordWorker', backend: 'fake' },
      { id: 'workerA', name: 'WorkerA', backend: 'fake' }
    ]
    const data = path.join(tempRoot, 'data-3')
    const store = new TaskStore(data)
    const service = new TaskService({ store })
    const runner = makeRunner(store, team, { attachService: service })

    const nonGitRoot = service.create({ title: 'non-git', prompt: 'p', workdir: nonGitDir, backend: 'fake', agentId: 'coord' })
    store.update(nonGitRoot.id, { teamCollab: makeTeamCollab({ captainIds: ['capA'], groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: ['src/a/'] }], progress: [{ groupId: 'capA', status: 'pending' }] }), runId: 'run_ng', status: 'done', endedAt: Date.now() })
    const ngChild = await runner.spawnDelegateChild(nonGitRoot.id, { to: 'CapA', prompt: '非 Git 派单' }, 'run_ng')
    ok(ngChild === null && store.list().filter((t) => t.parentTaskId === nonGitRoot.id).length === 0, '非 Git 目录协同派单拒绝且不降级共享工作区')

    const emptyWdRoot = service.create({ title: 'empty-wd', prompt: 'p', workdir: '', backend: 'fake', agentId: 'coord' })
    store.update(emptyWdRoot.id, { teamCollab: makeTeamCollab({ captainIds: ['capA'], groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: ['src/a/'] }], progress: [{ groupId: 'capA', status: 'pending' }] }), runId: 'run_ew', status: 'done', endedAt: Date.now() })
    const ewChild = await runner.spawnDelegateChild(emptyWdRoot.id, { to: 'CoordWorker', prompt: '无目录派单' }, 'run_ew')
    ok(ewChild === null, '无 workdir 协同派单拒绝且不降级共享')

    const unbornRoot = service.create({ title: 'unborn', prompt: 'p', workdir: unbornRepo, backend: 'fake', agentId: 'coord' })
    store.update(unbornRoot.id, { teamCollab: makeTeamCollab({ captainIds: ['capA'], groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: ['src/a/'] }], progress: [{ groupId: 'capA', status: 'pending' }] }), runId: 'run_ub', status: 'done', endedAt: Date.now() })
    const ubChild = await runner.spawnDelegateChild(unbornRoot.id, { to: 'CapA', prompt: '无提交 HEAD 仓库' }, 'run_ub')
    ok(ubChild === null && store.list().filter((t) => t.parentTaskId === unbornRoot.id).length === 0, '无基线 HEAD 的 Git 仓库建树失败拒单且不降级共享')

    await runner.shutdown()
  }

  // =========================================================================
  // 4. 旧版拒绝、非 active 状态拒绝，以及建单前/绑定后版本漂移回收
  // =========================================================================
  console.log('4. 旧版拒绝、非 active 拒绝与建单前/绑定后漂移失败回收：')
  {
    const repo = path.join(tempRoot, 'repo-4')
    const data = path.join(tempRoot, 'data-4')
    initRepo(repo)

    const team = [
      { id: 'coord', name: 'Coord', backend: 'fake', isLeader: true, subordinates: ['capA', 'coordWorker'] },
      { id: 'capA', name: 'CapA', backend: 'fake', isLeader: true, subordinates: ['workerA'] },
      { id: 'coordWorker', name: 'CoordWorker', backend: 'fake' },
      { id: 'workerA', name: 'WorkerA', backend: 'fake' }
    ]
    const store = new TaskStore(data)
    const service = new TaskService({ store })
    const runner = makeRunner(store, team, { attachService: service })

    const rootTask = service.create({ title: 'version-root', prompt: 'p', workdir: repo, backend: 'fake', agentId: 'coord' })
    const baseCollab = makeTeamCollab({
      captainIds: ['capA'],
      groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: ['src/a/'] }],
      progress: [{ groupId: 'capA', status: 'pending' }]
    })
    store.update(rootTask.id, { teamCollab: { ...baseCollab, status: 'planning' }, runId: 'run_v_root', status: 'done', endedAt: Date.now() })

    // 4a. 非 active 计划状态拒绝
    const planningReject = await runner.spawnDelegateChild(rootTask.id, { to: 'CapA', prompt: 'planning 期派单' }, 'run_v_root')
    ok(planningReject === null, '根计划非 active（planning）时拒绝派单')

    // 4b. 恢复 active 并派发 CapA，再将根计划升到 v2 → 旧版本 CapA 派单被拒
    store.update(rootTask.id, { teamCollab: { ...baseCollab, status: 'active', planVersion: 1 } })
    const capV1 = await runner.spawnDelegateChild(rootTask.id, { to: 'CapA', prompt: 'v1 队长' }, 'run_v_root')
    ok(capV1 !== null && capV1.teamCollabRef?.planVersion === 1, 'v1 队长建单成功')
    store.update(capV1.id, { runId: 'run_cap_v1', status: 'done', endedAt: Date.now() })
    store.update(rootTask.id, { teamCollab: { ...baseCollab, status: 'active', planVersion: 2 } })
    const oldCapDispatch = await runner.spawnDelegateChild(capV1.id, { to: 'WorkerA', prompt: '旧版队长派单' }, 'run_cap_v1')
    ok(oldCapDispatch === null, '根计划升级到 v2 后，持有 v1 的队长派单被拒绝')

    // 4c. 建树后、建单前（afterCreateWorktree）版本漂移 → 拒单并回收刚刚建出的 worktree 与分支
    const wtDir = path.join(repo, '.agentdeck-worktrees')
    const countWt = () => (fs.existsSync(wtDir) ? fs.readdirSync(wtDir).filter((name) => name !== '.metadata').length : 0)
    const beforeDriftCount = countWt()
    const branchesBeforeDrift = runGit(repo, 'branch', '--list', 'agentdeck/*')
    globalThis.__teamCollabGitHook = async (phase) => {
      if (phase === 'afterCreateWorktree') {
        globalThis.__teamCollabGitHook = undefined
        store.update(rootTask.id, { teamCollab: { ...baseCollab, status: 'active', planVersion: 3 } })
      }
    }
    const driftBeforeCreate = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '建树期间升版' }, 'run_v_root')
    const branchesAfterPreDrift = runGit(repo, 'branch', '--list', 'agentdeck/*')
    ok(
      driftBeforeCreate === null
      && countWt() === beforeDriftCount
      && branchesAfterPreDrift === branchesBeforeDrift,
      '建树后建单前版本漂移触发拒单并通过已有失败回收清理 worktree（无残留目录与分支）'
    )

    // 4d. 建单后、setWorktreeOwner 前（beforeSetWorktreeOwner）版本漂移 → closeSpawnedChild 撤销 holding 子单并回收 worktree
    globalThis.__teamCollabGitHook = async (phase) => {
      if (phase === 'beforeSetWorktreeOwner') {
        globalThis.__teamCollabGitHook = undefined
        store.update(rootTask.id, { teamCollab: { ...baseCollab, status: 'active', planVersion: 4 } })
      }
    }
    const driftAfterCreate = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '绑定前升版' }, 'run_v_root')
    const nonCancelledRootKids = store.list().filter((t) => t.parentTaskId === rootTask.id && t.id !== capV1.id && t.status !== 'cancelled')
    const branchesAfterPostDrift = runGit(repo, 'branch', '--list', 'agentdeck/*')
    ok(
      driftAfterCreate === null
      && nonCancelledRootKids.length === 0
      && countWt() === beforeDriftCount
      && branchesAfterPostDrift === branchesBeforeDrift,
      '建单后归属绑定阶段版本漂移走 closeSpawnedChild 撤销 holding 子单并回收 worktree'
    )

    // 4e. 建树期间父运行变化（runId 漂移）→ 回收 worktree 且不建单
    globalThis.__teamCollabGitHook = async (phase) => {
      if (phase === 'afterCreateWorktree') {
        globalThis.__teamCollabGitHook = undefined
        store.update(rootTask.id, { runId: 'run_v_root_replaced' })
      }
    }
    const parentRunDrift = await runner.spawnDelegateChild(rootTask.id, { to: 'CoordWorker', prompt: '建树期间父运行换代' }, 'run_v_root')
    ok(
      parentRunDrift === null
      && countWt() === beforeDriftCount
      && runGit(repo, 'branch', '--list', 'agentdeck/*') === branchesBeforeDrift,
      '建树期间父运行换代触发拒单并回收 worktree'
    )

    await runner.shutdown()
  }

  // =========================================================================
  // 5. 非协同普通任务回归不变
  // =========================================================================
  console.log('5. 非协同普通任务回归不变：')
  {
    const plainDir = path.join(tempRoot, 'plain-normal')
    fs.mkdirSync(plainDir, { recursive: true })
    const data = path.join(tempRoot, 'data-5')
    const team = [
      { id: 'lead', name: 'Lead', backend: 'fake', isLeader: true, subordinates: ['worker', 'ro'] },
      { id: 'worker', name: 'Worker', backend: 'fake' },
      { id: 'ro', name: 'RO', backend: 'fake', sharedWorkspace: true }
    ]
    const store = new TaskStore(data)
    const service = new TaskService({ store })
    const runner = makeRunner(store, team, { attachService: service })
    const normalLeader = service.create({ title: 'normal', prompt: 'work', workdir: plainDir, backend: 'fake', agentId: 'lead' })
    store.update(normalLeader.id, { runId: 'run_norm', status: 'done', endedAt: Date.now() })
    const normalChild = await runner.spawnDelegateChild(normalLeader.id, { to: 'Worker', prompt: 'normal non-git' }, 'run_norm')
    const normalRo = await runner.spawnDelegateChild(normalLeader.id, { to: 'RO', prompt: 'normal shared' }, 'run_norm')
    ok(
      normalChild !== null && normalChild.teamCollabRef === undefined && Boolean(normalChild.unavailableReason)
      && normalRo !== null && normalRo.teamCollabRef === undefined && Boolean(normalRo.unavailableReason),
      '非协同任务在非 Git 目录与 sharedWorkspace 目标下保持原有降级共享行为不变'
    )
    await runner.shutdown()
  }

  // =========================================================================
  // 6. 真实 RunClaim + MCP 持久派单账缺省继承 writeScope 与跨版本 deliveryId 重放拒绝
  // =========================================================================
  console.log('6. 真实 RunClaim + MCP 持久账继承 writeScope 与跨版本 deliveryId 重放拒绝：')
  {
    const repo = path.join(tempRoot, 'repo-6')
    const data = path.join(tempRoot, 'data-6')
    initRepo(repo)
    const team = [
      { id: 'coord', name: 'Coord', backend: 'mcpfake', isLeader: true, subordinates: ['capA', 'coordWorker'] },
      { id: 'capA', name: 'CapA', backend: 'fake', isLeader: true, subordinates: ['workerA'] },
      { id: 'coordWorker', name: 'CoordWorker', backend: 'fake' },
      { id: 'workerA', name: 'WorkerA', backend: 'fake' }
    ]
    const store = new TaskStore(data)
    const service = new TaskService({ store })
    const collab = makeTeamCollab({
      captainIds: ['capA'],
      groups: [{ captainId: 'capA', responsibility: 'A', acceptance: ['ok'], dependsOn: [], writeScope: ['src/group-a/'] }],
      progress: [{ groupId: 'capA', status: 'pending' }]
    })

    let liveResults = null
    let runnerRef = null
    const mcpBackend = {
      id: 'mcpfake',
      label: 'McpFake',
      delegationTransport: 'mcp',
      supportsResume: true,
      async probe() { return { ok: true, detail: '' } },
      async start({ taskId, events, turn }) {
        await Promise.resolve()
        const runId = store.get(taskId)?.runId
        const inheritedChild = await runnerRef.spawnDelegateChild(taskId, {
          to: 'CoordWorker',
          prompt: '继承 coordinatorScope',
          deliveryId: 'dlv_inherit_coord'
        }, runId)
        const capV1 = await runnerRef.spawnDelegateChild(taskId, {
          to: 'CapA',
          prompt: 'v1 组派单',
          deliveryId: 'dlv_cap_v1'
        }, runId)
        const sameVerReplay = await runnerRef.spawnDelegateChild(taskId, {
          to: 'CapA',
          prompt: 'v1 组派单',
          deliveryId: 'dlv_cap_v1'
        }, runId)
        store.update(taskId, { teamCollab: { ...collab, planVersion: 2 } })
        const crossVerReplay = await runnerRef.spawnDelegateChild(taskId, {
          to: 'CapA',
          prompt: 'v1 组派单',
          deliveryId: 'dlv_cap_v1'
        }, runId)
        liveResults = { inheritedChild, capV1, sameVerReplay, crossVerReplay }
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, turn)
        events.onTurnEnd({ ok: true, response: 'done' }, turn)
        return { sessionId: 'sess_mcp_6', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const workerFake = {
      id: 'fake',
      label: 'Fake',
      supportsResume: true,
      async probe() { return { ok: true, detail: '' } },
      async start({ events, turn }) {
        setTimeout(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'worker done' }, turn)
          events.onTurnEnd({ ok: true, response: 'worker done' }, turn)
        }, 20)
        return { sessionId: 'sess_w6', async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', mcpBackend], ['fake', workerFake]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }),
      () => {},
      { send: () => {} }
    )
    runnerRef = runner
    runner.attachTeam(() => team)
    runner.attachTaskService(service)

    const mcpRoot = service.create({ title: 'mcp-root', prompt: 'coord', workdir: repo, backend: 'mcpfake', agentId: 'coord' })
    store.update(mcpRoot.id, { teamCollab: collab })
    runner.enqueue(store.get(mcpRoot.id))

    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && !liveResults) {
      await new Promise((r) => setTimeout(r, 50))
    }
    while (Date.now() < deadline && !['done', 'failed', 'cancelled'].includes(store.get(mcpRoot.id)?.status)) {
      await new Promise((r) => setTimeout(r, 50))
    }

    const records = store.get(mcpRoot.id)?.dispatchLedger?.records ?? []
    const recCoord = records.find((r) => r.deliveryId === 'dlv_inherit_coord')
    const recCap = records.find((r) => r.deliveryId === 'dlv_cap_v1')
    ok(
      Boolean(liveResults?.inheritedChild)
      && JSON.stringify(recCoord?.writeScope) === JSON.stringify(['src/coord/'])
      && Boolean(liveResults?.capV1)
      && JSON.stringify(recCap?.writeScope) === JSON.stringify(['src/group-a/']),
      '真实 RunClaim + MCP 通道省略 writeScope 时缺省继承 coordinatorScope / 组 writeScope 并落入 dispatchLedger.writeScope'
    )
    ok(Boolean(liveResults?.capV1?.id) && liveResults?.sameVerReplay?.id === liveResults?.capV1?.id, '同版本 deliveryId 重放复用原协同子单')
    ok(liveResults?.crossVerReplay === null, '计划升至 v2 后，同一 deliveryId 重放拒绝复用旧版 v1 子单')

    await runner.shutdown()
  }

  if (failed > 0) {
    console.error(`\n❌ TEAM COLLAB DISPATCH SMOKE FAILED (${failed})`)
    process.exitCode = 1
  } else {
    console.log('\n✅ TEAM COLLAB DISPATCH SMOKE PASSED')
  }
} finally {
  globalThis.__teamCollabGitHook = undefined
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

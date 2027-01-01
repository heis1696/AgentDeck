// 联合攻坚 MCP 工具面冒烟：真实 McpDelegationServer(HTTP) + createMcpRunBinding + HostContext + TaskStore + 临时 Git 仓库。
// 覆盖角色可见性与提示、计划提交/改版、本组阻塞、最终验证、非法 writeScope、并发改动与普通任务兼容。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-collab-mcp-'))
const repo = path.join(temp, 'repo')

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
  fs.writeFileSync(path.join(dir, file), text)
}
const commit = (dir, file, text) => {
  write(dir, file, text)
  git(dir, 'add', file)
  git(dir, 'commit', '-qm', file)
  return git(dir, 'rev-parse', 'HEAD')
}

let passed = 0
const ok = (message) => { passed++; console.log(`  ✓ ${message}`) }
let server

try {
  const outfile = path.join(temp, 'bundle.cjs')
  await build({
    stdin: {
      resolveDir: root,
      contents: `
        export { McpDelegationServer } from './src/main/mcp-delegation-server'
        export { createMcpRunBinding } from './src/main/runner/mcp-binding'
        export { HostContext } from './src/main/runner/host-context'
        export { TaskStore } from './src/main/store'
        export { createRunFeedbackState } from './src/main/execution/feedback-store'
        export { createExecutionOwner } from './src/main/persistence'
        export { createWorktree } from './src/main/git'
        export { buildFallbackMcpBrief, buildHostFraming } from './src/main/prompts'
        export { createTeamCollab, parseTeamCollabRequest } from './src/shared/team-collab-plan'
      `
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent'
  })
  const mod = await import(pathToFileURL(outfile).href)

  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'smoke@example.invalid')
  git(repo, 'config', 'user.name', 'AgentDeck Smoke')
  const baseSha = commit(repo, 'README.md', 'init\n')

  const team = [
    { id: 'coord', name: 'Coord', backend: 'claude', isLeader: true, role: '总协调队长', subordinates: ['helper'] },
    { id: 'capA', name: 'CapA', backend: 'claude', isLeader: true, role: '协作队长', subordinates: ['workerA'] },
    { id: 'capB', name: 'CapB', backend: 'claude', isLeader: true, role: '协作队长', subordinates: ['workerB'] },
    { id: 'helper', name: 'Helper', backend: 'claude' },
    { id: 'workerA', name: 'WorkerA', backend: 'claude' },
    { id: 'workerB', name: 'WorkerB', backend: 'claude' }
  ]
  const group = (captainId, writeScope, dependsOn = []) => ({
    captainId, responsibility: `模块 ${captainId}`, acceptance: ['测试通过'], dependsOn, writeScope
  })
  const plan = { groups: [group('capA', ['a/']), group('capB', ['b/'], ['capA'])], coordinatorScope: ['docs/'], sharedFiles: [] }

  const store = new mod.TaskStore(path.join(temp, 'data'))
  const owner = mod.createExecutionOwner()
  const pushed = []
  const notes = []
  const dispatched = []
  let pendingSpawns = false
  const backend = { id: 'claude', label: 'Claude', supportsResume: true }

  const hostContext = new mod.HostContext({
    store,
    opts: () => ({ autoMergeToBase: false }),
    peekTaskScope: () => undefined,
    team: () => team,
    backendOf: () => backend,
    backendIds: () => ['claude'],
    borrowService: () => null,
    hasConsultService: () => false,
    hasInnerCouncil: () => false,
    hasTeamEvolution: () => false,
    hasFamilyNotesPort: () => false,
    hasSharedDir: () => false,
    sharedDir: () => undefined,
    meetings: () => undefined,
    hasConsultHandler: () => false,
    hasInvestigateHandler: () => false,
    resolveDelegationTransport: () => 'mcp',
    resolveSystemPromptMode: () => 'fallback',
    resolveSessionCollabProtocol: () => 'legacy',
    currentDelegateRounds: () => 0,
    note: () => {}
  })

  const newTask = (input, runId) => {
    const task = store.create({ title: input.agentId, prompt: 'work', backend: 'claude', workdir: repo, ...input })
    const claimed = store.claimRun(task.id, { status: 'queued' }, runId, owner)
    assert.ok(claimed, `claim ${runId}`)
    return claimed
  }

  server = new mod.McpDelegationServer()
  const connect = async (task) => {
    const claim = { taskId: task.id, runId: task.runId, owner }
    const isCurrentRun = () => store.get(task.id)?.runId === claim.runId && store.get(task.id)?.status === 'running'
    const nothing = { familyNotesPort: null, getSharedDir: null, teamEvolution: null, consultService: null, borrowService: null, innerCouncil: null }
    const binding = mod.createMcpRunBinding({ taskId: task.id, claim, backend }, {
      liveness: {
        resolveSessionCollabProtocol: () => 'legacy',
        ensureRunFeedbackState: () => mod.createRunFeedbackState(task.id, claim.runId),
        isCurrentRun, touchWatchdog: () => {},
        dispatchRecovery: { ensureRecoveryAdoptedForRun: () => {} },
        delegateLedger: { hasPendingSpawns: () => pendingSpawns }
      },
      liveContext: {
        store,
        resolveHostContext: (t, b) => hostContext.resolveHostContext(t, b),
        resolveTaskFamilyMeta: (t) => hostContext.resolveTaskFamilyMeta(t)
      },
      askUser: { pushTask: () => {} },
      contextSnapshot: {
        ...nothing, store, opts: () => ({}),
        dispatchRecovery: { ensureRecoveryAdoptedForRun: () => {} },
        taskScopes: { peek: () => undefined }, runScopes: { peek: () => undefined },
        resolveDelegationBudget: () => ({ depth: 0, remainingRounds: 6, maxDepth: 3, spawnsSuspended: false }),
        childFollowUpGate: () => ({ ok: false }),
        readableParentTasks: (t) => hostContext.readableParentTasks(t),
        resolveTaskFamilyMeta: (t) => hostContext.resolveTaskFamilyMeta(t)
      },
      dispatch: {}, followUp: {}, relay: { store }, familyNotes: nothing, memory: nothing,
      teamEvolution: nothing, councilBorrow: nothing,
      review: {
        opts: () => ({}),
        autoMergePorts: () => ({ store, pushTask: (id) => pushed.push(id), note: (id, text) => notes.push({ id, text }) })
      }
    })
    // 派单末端另有 smoke:team-collab-dispatch；这里只观察 MCP 层放行了什么。
    binding.dispatchWorker = async (call) => {
      dispatched.push(call)
      return { ok: true, childId: 'stub', worker: call.to, status: 'queued', isolatedWorktree: true }
    }
    const endpoint = await server.registerRun(binding)
    const rpc = async (method, params) => {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      })
      return (await res.json()).result
    }
    return {
      binding,
      tools: async () => (await rpc('tools/list')).tools,
      instructions: async () => (await rpc('initialize', {})).instructions,
      call: async (name, args = {}) => {
        const result = await rpc('tools/call', { name, arguments: args })
        return { isError: result.isError, ...JSON.parse(result.content[0].text) }
      }
    }
  }
  const names = async (client) => (await client.tools()).map(tool => tool.name)
  const teamNames = (list) => list.filter(name => name.startsWith('agentdeck_team_'))
  const refused = async (client, tool, args, pattern) => {
    const result = await client.call(tool, args)
    assert.equal(result.isError, true, `${tool} 应拒绝：${JSON.stringify(result)}`)
    assert.match(result.error, pattern)
  }

  console.log('1. 可见性、角色提示与普通任务兼容：')
  const state = mod.createTeamCollab(mod.parseTeamCollabRequest({ mode: 'negotiated', captainIds: ['capA', 'capB'] }, 'coord', process.platform))
  let rootTask = newTask({ agentId: 'coord', teamCollab: state }, 'run_root')
  const ref = (agentId, role = 'captain', groupId = agentId) => ({ rootTaskId: rootTask.id, groupId, planVersion: 1, role })
  const coord = await connect(rootTask)
  assert.deepEqual(teamNames(await names(coord)), ['agentdeck_team_plan', 'agentdeck_team_verify'])
  assert.match(await coord.instructions(), /【联合攻坚·总协调】[\s\S]*agentdeck_merge_reviewed/)
  assert.match((await coord.tools()).find(t => t.name === 'agentdeck_merge_reviewed').description, /不论全局自动合入开关/)
  assert.equal((await coord.call('agentdeck_context')).teamCollab.status, 'planning')

  const plain = newTask({ agentId: 'coord' }, 'run_plain')
  const ordinary = await connect(plain)
  assert.deepEqual(teamNames(await names(ordinary)), [])
  assert.doesNotMatch(await ordinary.instructions(), /联合攻坚/)
  assert.equal((await ordinary.call('agentdeck_context')).teamCollab, undefined)
  assert.match((await ordinary.tools()).find(t => t.name === 'agentdeck_merge_reviewed').description, /收尾时自动合入/)
  assert.match((await ordinary.tools()).find(t => t.name === 'agentdeck_dispatch_worker').inputSchema.properties.writeScope.description, /仅预警/)
  for (const [tool, args] of [['agentdeck_team_plan', { expectedVersion: 0, plan }], ['agentdeck_team_block', { planVersion: 1, blocker: 'x' }], ['agentdeck_team_verify', { planVersion: 1, sha: baseSha, evidence: 'x' }]]) {
    await refused(ordinary, tool, args, /仅联合攻坚/)
  }
  const framing = { roleKind: 'leader', workspaceKind: 'isolated-worktree', transport: 'mcp', autoMergeToBase: true }
  assert.doesNotMatch(mod.buildHostFraming(framing) + mod.buildFallbackMcpBrief(framing), /联合攻坚/)
  assert.match(mod.buildFallbackMcpBrief({ ...framing, teamCollabRole: 'captain' }), /联合攻坚·协作队长/)
  ok('总协调可见 plan/verify 与实时状态；普通任务工具、说明、提示不变且直呼被拒')

  console.log('2. 计划提交与改版：')
  await refused(coord, 'agentdeck_team_plan', { expectedVersion: 3, plan }, /版本已过期/)
  await refused(coord, 'agentdeck_team_plan', { expectedVersion: 0, plan: { ...plan, groups: [plan.groups[0]] } }, /缺少受邀队长/)
  pendingSpawns = true
  await refused(coord, 'agentdeck_team_plan', { expectedVersion: 0, plan }, /在途/)
  pendingSpawns = false
  const submitted = await coord.call('agentdeck_team_plan', { expectedVersion: 0, plan })
  assert.deepEqual([submitted.isError, submitted.planVersion, submitted.status], [false, 1, 'active'])
  assert.equal(store.get(rootTask.id).teamCollab.planVersion, 1)
  assert.ok(pushed.includes(rootTask.id))
  const raced = await Promise.all([1, 2].map(() => coord.call('agentdeck_team_plan', { expectedVersion: 1, plan })))
  assert.deepEqual(raced.map(r => r.isError).sort(), [false, true], '同一版本并发改版只能成功一次')
  assert.equal(store.get(rootTask.id).teamCollab.planVersion, 2)
  store.update(rootTask.id, { teamCollab: { ...store.get(rootTask.id).teamCollab, planVersion: 1 } })
  const view = (await coord.call('agentdeck_context')).teamCollab
  assert.deepEqual(view.dependencies[1], { groupId: 'capB', dependsOn: ['capA'], waitingFor: ['capA'] })
  ok('版本、计划结构、在途与并发改版受控；context 返回实时计划与依赖')

  console.log('3. 本组阻塞与越权：')
  const childInput = (agentId) => ({ agentId, parentTaskId: rootTask.id, delegateSourceRunId: 'run_root', teamCollabRef: ref(agentId) })
  const capA = newTask(childInput('capA'), 'run_a')
  const capB = newTask(childInput('capB'), 'run_b')
  const a = await connect(capA)
  const b = await connect(capB)
  assert.deepEqual(teamNames(await names(a)), ['agentdeck_team_block'])
  assert.match(await a.instructions(), /联合攻坚·协作队长/)
  await refused(a, 'agentdeck_team_plan', { expectedVersion: 1, plan }, /仅联合攻坚总协调/)
  await refused(a, 'agentdeck_team_verify', { planVersion: 1, sha: baseSha, evidence: 'x' }, /仅联合攻坚总协调/)
  await refused(coord, 'agentdeck_team_block', { planVersion: 1, blocker: 'x' }, /仅联合攻坚协作队长/)
  await refused(a, 'agentdeck_team_block', { planVersion: 2, blocker: 'x' }, /版本已过期/)
  await refused(a, 'agentdeck_team_block', { planVersion: 1, blocker: '  ' }, /非空/)
  await refused(coord, 'agentdeck_team_plan', { expectedVersion: 1, plan }, /在途/)
  const worker = newTask({ agentId: 'workerA', parentTaskId: capA.id, delegateSourceRunId: 'run_a', teamCollabRef: ref('workerA', 'worker', 'capA') }, 'run_wa')
  const w = await connect(worker)
  assert.deepEqual(teamNames(await names(w)), [])
  await refused(w, 'agentdeck_team_block', { planVersion: 1, blocker: 'x' }, /仅联合攻坚协作队长/)
  pushed.length = 0
  const both = await Promise.all([a.call('agentdeck_team_block', { planVersion: 1, blocker: '缺接口' }), b.call('agentdeck_team_block', { planVersion: 1, blocker: '缺数据' })])
  assert.deepEqual(both.map(r => r.isError), [false, false])
  const afterBlock = store.get(rootTask.id).teamCollab
  assert.equal(afterBlock.status, 'active')
  assert.deepEqual(afterBlock.groups.map(g => [g.groupId, g.status, g.blocker, g.taskId]), [['capA', 'blocked', '缺接口', capA.id], ['capB', 'blocked', '缺数据', capB.id]])
  assert.deepEqual(pushed, [rootTask.id, rootTask.id])
  assert.equal((await w.call('agentdeck_context')).teamCollab.progress[0].blocker, '缺接口')
  ok('仅当前协作队长标本组；两组并发写入互不覆盖，根保持 active 且立即推送')

  console.log('4. 协作 writeScope 严格拒绝：')
  const bad = [[], 'a/x.ts', null, ['../x'], ['a/x.ts', '/abs'], ['a/x.ts', 7], [`a/${'x'.repeat(600)}`], Array.from({ length: 33 }, (_, i) => `a/${i}.ts`)]
  for (const writeScope of bad) {
    await refused(a, 'agentdeck_dispatch_worker', { to: 'WorkerA', prompt: 'work', writeScope }, /writeScope/)
  }
  assert.equal(dispatched.length, 0)
  assert.equal((await a.call('agentdeck_dispatch_worker', { to: 'WorkerA', prompt: 'work' })).isError, false)
  assert.equal(dispatched.at(-1).writeScope, undefined)
  assert.equal((await ordinary.call('agentdeck_dispatch_worker', { to: 'Helper', prompt: 'work', writeScope: ['ok.ts', '../x'] })).isError, false)
  assert.deepEqual(dispatched.at(-1).writeScope, ['ok.ts'])
  ok('空、非数组、非法、混合、超长、超限整单拒绝；省略仍继承；普通任务仍过滤预警')

  console.log('5. 最终验证：')
  const tree = await mod.createWorktree(repo, `task-${rootTask.id}`, undefined, rootTask.id)
  assert.ok(tree)
  const dir = tree.path
  const worktree = tree.metadata
  assert.equal(worktree.branch, `agentdeck/task-${rootTask.id}`)
  const sources = { capA: commit(dir, 'a/a.ts', 'a\n'), capB: commit(dir, 'b/b.ts', 'b\n') }
  const head = git(dir, 'rev-parse', 'HEAD')
  for (const child of [worker, capA, capB]) store.update(child.id, { status: 'done' })
  const review = (child, parent, extra) => ({
    parentTaskId: parent.id, parentRunId: parent.runId, childTaskId: child.id, childRunId: child.runId,
    planVersion: 1, baseSha, verdict: 'pass', ...extra
  })
  rootTask = store.update(rootTask.id, {
    workdir: dir, worktree,
    teamCollab: {
      ...store.get(rootTask.id).teamCollab,
      baseline: { repoDir: worktree.repoDir, targetBranch: 'main', targetSha: baseSha, replayBaseSha: baseSha },
      groups: [capA, capB].map(c => ({ groupId: c.agentId, status: 'integrated', taskId: c.id, runId: c.runId })),
      reviews: [
        review(capA, rootTask, { sourceSha: sources.capA, integratedSha: sources.capA }),
        review(capB, rootTask, { sourceSha: sources.capB, integratedSha: sources.capB }),
        review(worker, capA, { sourceSha: sources.capA, integratedSha: sources.capA })
      ]
    }
  })
  const verify = (extra = {}) => ({ planVersion: 1, sha: head, evidence: 'node test.mjs 退出码 0', ...extra })
  await refused(coord, 'agentdeck_team_verify', verify({ evidence: ' ' }), /非空/)
  await refused(coord, 'agentdeck_team_verify', verify({ planVersion: 2 }), /版本已过期/)
  await refused(coord, 'agentdeck_team_verify', verify({ sha: sources.capA }), /HEAD/)
  write(dir, 'docs/dirty.md', 'dirty\n')
  await refused(coord, 'agentdeck_team_verify', verify(), /未提交改动/)
  fs.rmSync(path.join(dir, 'docs'), { recursive: true })
  pendingSpawns = true
  await refused(coord, 'agentdeck_team_verify', verify(), /在途/)
  pendingSpawns = false
  store.update(worker.id, { status: 'queued' })
  await refused(coord, 'agentdeck_team_verify', verify(), /在途/)
  store.update(worker.id, { status: 'done' })
  const ready = store.get(rootTask.id).teamCollab
  store.update(rootTask.id, { teamCollab: { ...ready, reviews: ready.reviews.slice(0, 2) } })
  await refused(coord, 'agentdeck_team_verify', verify(), /合入凭证|尚未就绪/)
  store.update(rootTask.id, { teamCollab: ready })
  assert.equal(store.get(rootTask.id).teamCollab.verification, undefined)
  ok('空证据、旧版本、过期或脏 HEAD、在途子单、未审交付均拒绝且不写记录')

  // 异步核验期间写入根状态：本次结论作废，且并发改动保留。
  const racing = coord.binding.teamCollab.verify(verify())
  store.update(rootTask.id, { teamCollab: { ...ready, detail: '并发改动' } })
  const lost = await racing
  assert.equal(lost.ok, false)
  assert.match(lost.error, /已变化/)
  assert.equal(store.get(rootTask.id).teamCollab.detail, '并发改动')
  assert.equal(store.get(rootTask.id).teamCollab.verification, undefined)
  const verified = await coord.call('agentdeck_team_verify', verify())
  assert.equal(verified.isError, false, JSON.stringify(verified))
  assert.deepEqual(store.get(rootTask.id).teamCollab.verification, { planVersion: 1, runId: 'run_root', sha: head, evidence: 'node test.mjs 退出码 0' })
  assert.equal(store.get(rootTask.id).teamCollab.status, 'ready')
  await refused(coord, 'agentdeck_team_plan', { expectedVersion: 1, plan }, /已集成/)
  ok('并发改动不被覆盖；通过后写入 verification 与 ready；已集成后禁止改版')

  const stale = coord.binding.teamCollab
  store.update(rootTask.id, { status: 'done' })
  assert.equal((await stale.verify(verify())).ok, false)
  await refused(coord, 'agentdeck_team_verify', verify(), /运行已结束/)
  ok('旧运行拒绝')

  console.log(`smoke-team-collab-mcp: ${passed} 组通过`)
} finally {
  await server?.close()
  try { fs.rmSync(temp, { recursive: true, force: true }) } catch {}
}
process.exit(0)

// 联合攻坚（阶段 2/4）根隔离与基线冒烟：真实临时 Git 仓库直连 ensureTaskIntegrationBaseline
// 与 team-collab/baseline 守卫。覆盖：有脏/无脏物化、B0 只回放一次、根目录隔离且主区字节与
// index 不变、切错分支/代际/归属/B0 祖先或失败拒绝、子单属主树守卫不另建根、通道硬闸、
// 普通任务兼容、stale Run 越权落库防护。
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'out', 'smoke-team-collab-baseline')
fs.mkdirSync(outDir, { recursive: true })
for (const [entry, outfile] of [
  ['src/main/runner/integration-baseline.ts', 'integration-baseline.cjs'],
  ['src/main/team-collab/baseline.ts', 'baseline.cjs'],
  ['src/main/git.ts', 'git-facade.cjs']
]) {
  await build({ absWorkingDir: root, entryPoints: [entry], outfile: path.join(outDir, outfile), bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
}
const { ensureTaskIntegrationBaseline } = await import(pathToFileURL(path.join(outDir, 'integration-baseline.cjs')).href)
const baselineModule = await import(pathToFileURL(path.join(outDir, 'baseline.cjs')).href)
const { createWorktree } = await import(pathToFileURL(path.join(outDir, 'git-facade.cjs')).href)

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

function runGit(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
}

function tryGit(dir, ...args) {
  try { return { ok: true, out: runGit(dir, ...args) } } catch (error) { return { ok: false, out: String(error?.stderr || error?.message || error) } }
}

function initRepo(dir) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  runGit(dir, 'init', '-q', '-b', 'main')
  runGit(dir, 'config', 'user.email', 'smoke@example.invalid')
  runGit(dir, 'config', 'user.name', 'AgentDeck Smoke')
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n')
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const app = 1\n')
  runGit(dir, 'add', '.')
  runGit(dir, 'commit', '-qm', 'init')
  return runGit(dir, 'rev-parse', 'HEAD')
}

/** 主区字节与 index 的完整快照：status 文本 + index 条目 + 逐文件字节（跳过平台托管目录）。 */
function workspaceFingerprint(dir) {
  const status = runGit(dir, 'status', '--porcelain', '-uall')
  const index = runGit(dir, 'ls-files', '-s')
  const files = {}
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.agentdeck-worktrees') continue
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files[path.relative(dir, full).replace(/\\/g, '/')] = fs.readFileSync(full).toString('hex')
    }
  }
  walk(dir)
  return JSON.stringify({ status, index, files })
}

function makeCollabState(overrides = {}) {
  return {
    version: 1,
    mode: 'manual',
    captainIds: ['capA'],
    planVersion: 1,
    plan: { groups: [{ captainId: 'capA', responsibility: '模块 A', acceptance: ['过测'], dependsOn: [], writeScope: ['src/'] }], coordinatorScope: ['docs/'], sharedFiles: [] },
    groups: [],
    reviews: [],
    status: 'active',
    intents: [],
    ...overrides
  }
}

const SMOKE_OWNER = { pid: process.pid, instance: 'smoke', token: 'tok' }

function makeTask(id, workdir, overrides = {}) {
  return {
    id,
    title: `task ${id}`,
    prompt: 'p',
    workdir,
    backend: 'zcode',
    status: 'running',
    runId: 'run-1',
    executionOwner: SMOKE_OWNER,
    createdAt: Date.now(),
    ...overrides
  }
}

const claimFor = (taskId, runId = 'run-1') => ({ taskId, runId, owner: SMOKE_OWNER })

/** 最小 TaskStore 桩：按回合条件 CAS 合并 patch，实时反映最新任务记录。 */
function makeStore(tasks) {
  return {
    get(id) { const t = tasks.get(id); return t ? { ...t } : undefined },
    updateIf(id, expected, patch) {
      const t = tasks.get(id)
      if (!t) return undefined
      if (t.status !== expected.status || t.runId !== expected.runId) return undefined
      if ((expected.executionOwner?.token ?? undefined) !== (t.executionOwner?.token ?? undefined)) return undefined
      const next = { ...t, ...patch }
      tasks.set(id, next)
      return { ...next }
    }
  }
}

function makePorts(tasks, hooks = {}) {
  const notes = []
  const pushed = []
  let currentRunAlive = hooks.alive !== false
  const ports = {
    store: makeStore(tasks),
    monitorManager: undefined,
    isCurrentRun: (claim) => currentRunAlive,
    pushTask: (id) => pushed.push(id),
    note: (id, text) => notes.push(text),
    emitHostMonitorEvent: () => {}
  }
  return { ports, notes, pushed, killRun: () => { currentRunAlive = false } }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-team-collab-baseline-'))
const branchOf = (taskId) => `agentdeck/task-${taskId}`
const managedTreeDir = (repoDir, taskId) => path.join(repoDir, '.agentdeck-worktrees', `task-${taskId}`)

async function materializeRoot(mainDir, taskId, overrides = {}) {
  const tasks = new Map([[taskId, makeTask(taskId, mainDir, { teamCollab: makeCollabState(overrides) })]])
  const { ports, notes } = makePorts(tasks)
  const claim = claimFor(taskId)
  const result = await ensureTaskIntegrationBaseline(ports, taskId, tasks.get(taskId), claim)
  if (!result.ok) console.log(`  [materializeRoot ${taskId}] 失败：${result.error}`)
  return { result, tasks, notes, task: tasks.get(taskId), ports }
}

async function cleanupTree(task) {
  if (!task?.worktree?.path || !fs.existsSync(task.worktree.path)) return
  tryGit(task.worktree.repoDir, 'worktree', 'remove', '--force', task.worktree.path)
  tryGit(task.worktree.repoDir, 'branch', '-D', task.worktree.branch)
}

const branchList = (repoDir) => runGit(repoDir, 'for-each-ref', 'refs/heads', '--format=%(refname:short)').split('\n').sort().join('\n')

try {
  // ---------- A. 有脏主区：物化一次，B0=回放提交，主区字节与 index 不变 ----------
  console.log('A. 有脏主区物化（B0=回放提交）')
  const mainA = path.join(tempRoot, 'mainA')
  const targetShaA = initRepo(mainA)
  fs.writeFileSync(path.join(mainA, 'src', 'app.ts'), 'export const app = 2 // dirty tracked\n')
  fs.writeFileSync(path.join(mainA, 'src', 'notes.md'), 'untracked\n')
  const beforeA = workspaceFingerprint(mainA)

  const a = await materializeRoot(mainA, 't_rootA')
  ok(a.result.ok && a.result.materialized === true, 'A1 首跑物化成功（materialized=true）')
  const taskA = a.task
  const baselineA = taskA?.teamCollab?.baseline
  ok(!!baselineA, 'A2 根任务持久化 teamCollab.baseline')
  const branchA = branchOf('t_rootA')
  const b0A = baselineA?.replayBaseSha ?? ''
  ok(baselineA?.repoDir && path.resolve(baselineA.repoDir) === path.resolve(mainA), 'A3 baseline.repoDir 固定为原主区仓库根')
  ok(baselineA?.targetBranch === 'main' && baselineA?.targetSha === targetShaA, 'A4 baseline.targetBranch/targetSha 固定为主区当前分支与 HEAD')
  ok(b0A && b0A !== targetShaA, 'A5 有脏改动时 B0 是新的回放提交（≠targetSha）')
  ok(tryGit(mainA, 'rev-parse', `${b0A}^`).out === targetShaA, 'A6 B0 的父提交即固定 targetSha')
  ok(runGit(mainA, 'show', `${b0A}:src/notes.md`) === 'untracked', 'A7 B0 包含未跟踪文件内容')
  ok(runGit(mainA, 'show', `${b0A}:src/app.ts`).includes('dirty tracked'), 'A8 B0 包含已跟踪改动内容')
  ok(runGit(mainA, 'rev-parse', branchA) === b0A, 'A9 托管分支 tip=B0')
  ok(taskA?.worktree?.ownerTaskId === 't_rootA' && taskA?.worktree?.branch === branchA && taskA?.worktree?.baseSha === b0A, 'A10 task.worktree 登记归属/分支/baseSha=B0')
  ok((taskA?.worktree?.replay?.files ?? 0) >= 2, 'A11 worktree.replay 记录回放文件数')
  ok(taskA?.workdir === taskA?.worktree?.path, 'A12 根 workdir 已切换到隔离 worktree')
  ok(taskA?.integration?.branch === branchA && taskA?.integration?.targetBranch === 'main' && taskA?.integration?.mode === 'integration_branch', 'A13 integration.branch/targetBranch/mode=integration_branch')
  ok(workspaceFingerprint(mainA) === beforeA, 'A14 主区字节与 index 完全不变')
  ok(!runGit(taskA.worktree.path, 'status', '--porcelain', '-uall'), 'A15 隔离树内工作区干净（回放已提交）')
  ok(tryGit(taskA.worktree.path, 'show', 'HEAD:src/notes.md').out === 'untracked', 'A16 隔离树文件内容与回放一致')

  const notesBeforeA = a.notes.length
  const a2 = await ensureTaskIntegrationBaseline(a.ports, 't_rootA', taskA, claimFor('t_rootA'))
  ok(a2.ok && a2.materialized === false, 'A17 重进只复验不重复物化（materialized=false）')
  ok(runGit(mainA, 'rev-parse', branchA) === b0A, 'A18 重进后分支 tip 未变（无二次回放提交）')
  ok(Number(runGit(mainA, 'rev-list', '--count', `${targetShaA}..${branchA}`)) === 1, 'A19 重进未新增提交（仅 B0 一个）')
  ok(a.notes.length === notesBeforeA, 'A20 重进未再输出建基线注记')

  // ---------- B. 无脏主区：B0=targetSha 零开销 ----------
  console.log('B. 无脏主区物化（B0=targetSha）')
  const mainB = path.join(tempRoot, 'mainB')
  const targetShaB = initRepo(mainB)
  const b = await materializeRoot(mainB, 't_rootB')
  ok(b.result.ok && b.task?.teamCollab?.baseline?.replayBaseSha === targetShaB, 'B1 无脏改动 B0=targetSha')
  ok(b.task?.worktree?.replay === undefined, 'B2 无回放提交时 worktree.replay 不落')
  ok(runGit(mainB, 'rev-parse', branchOf('t_rootB')) === targetShaB, 'B3 托管分支 tip=targetSha')
  await cleanupTree(b.task)

  // ---------- C. 失败与环境拒绝 ----------
  console.log('C. 失败与环境拒绝')
  const nonGit = path.join(tempRoot, 'nongit')
  fs.mkdirSync(nonGit, { recursive: true })
  const c1 = await materializeRoot(nonGit, 't_rootC1')
  ok(!c1.result.ok && !c1.task?.teamCollab?.baseline && !c1.task?.worktree, 'C1 非 Git 工作区拒绝且零落库')
  const mainC = path.join(tempRoot, 'mainC')
  initRepo(mainC)
  const c2 = await materializeRoot(mainC, 't_rootC2', { status: 'needs_check' })
  ok(!c2.result.ok && !tryGit(mainC, 'show-ref', '--verify', '--quiet', `refs/heads/${branchOf('t_rootC2')}`).ok, 'C2 needs_check 禁止重建且未建分支')
  const c3 = await materializeRoot(mainC, 't_rootC3', { status: 'delivered' })
  ok(!c3.result.ok && !tryGit(mainC, 'show-ref', '--verify', '--quiet', `refs/heads/${branchOf('t_rootC3')}`).ok, 'C3 delivered 禁止重建且未建分支')
  const c4 = await materializeRoot(mainC, 't_rootC4', { intents: [{ kind: 'integrate', planVersion: 1, ownerTaskId: 'x', ownerRunId: 'r', sourceTaskId: 's', sourceSha: targetShaB, targetSha: targetShaB, baseSha: targetShaB }] })
  ok(!c4.result.ok && c4.result.error.includes('意图'), 'C4 未决意图禁止重建')
  const mainC5 = path.join(tempRoot, 'mainC5')
  const preSha = initRepo(mainC5)
  runGit(mainC5, 'branch', branchOf('t_rootC5'), 'HEAD')
  const c5 = await materializeRoot(mainC5, 't_rootC5')
  ok(!c5.result.ok && c5.result.error.includes('禁止覆盖已有分支'), 'C5 托管分支已存在时拒绝覆盖')
  ok(runGit(mainC5, 'rev-parse', branchOf('t_rootC5')) === preSha, 'C6 已有分支 tip 未被改动')
  const mainC7 = path.join(tempRoot, 'mainC7')
  initRepo(mainC7)
  const tasksC7 = new Map([['t_rootC7', makeTask('t_rootC7', mainC7, { teamCollab: makeCollabState() })]])
  const portsC7 = makePorts(tasksC7)
  portsC7.killRun()
  const c7 = await ensureTaskIntegrationBaseline(portsC7.ports, 't_rootC7', tasksC7.get('t_rootC7'), claimFor('t_rootC7', 'stale-run'))
  ok(!c7.ok && c7.staleRun === true && !tryGit(mainC7, 'show-ref', '--verify', '--quiet', `refs/heads/${branchOf('t_rootC7')}`).ok, 'C7 失效 Run 即刻拒绝且零建树')
  const mainC8 = path.join(tempRoot, 'mainC8')
  initRepo(mainC8)
  const tasksC8 = new Map([['t_rootC8', makeTask('t_rootC8', mainC8, { teamCollab: makeCollabState() })]])
  const portsC8 = makePorts(tasksC8)
  const brokenStore = { get: (id) => ({ ...tasksC8.get(id) }), updateIf: () => undefined }
  const c8 = await ensureTaskIntegrationBaseline({ ...portsC8.ports, store: brokenStore }, 't_rootC8', tasksC8.get('t_rootC8'), claimFor('t_rootC8'))
  ok(!c8.ok, 'C8 落盘失败时拒绝')
  ok(!fs.existsSync(managedTreeDir(mainC8, 't_rootC8')), 'C9 落盘失败后隔离树目录已回收')
  ok(!tryGit(mainC8, 'show-ref', '--verify', '--quiet', `refs/heads/${branchOf('t_rootC8')}`).ok, 'C10 落盘失败后托管分支已按 CAS 删除')
  ok(tasksC8.get('t_rootC8').teamCollab?.baseline === undefined && tasksC8.get('t_rootC8').workdir === mainC8, 'C11 任务记录未被失效写入污染')

  // ---------- D. 重进完整性违规拒绝 ----------
  console.log('D. 重进完整性违规拒绝')
  const mainD = path.join(tempRoot, 'mainD')
  initRepo(mainD)
  fs.writeFileSync(path.join(mainD, 'dirtyD.txt'), 'd\n')
  const d = await materializeRoot(mainD, 't_rootD')
  ok(d.result.ok, 'D0 场景物化成功')
  const taskD0 = d.task
  const wtD = taskD0.worktree.path
  const branchD = branchOf('t_rootD')
  const b0D = taskD0.teamCollab.baseline.replayBaseSha
  runGit(wtD, 'checkout', '-q', '-b', 'wrong-branch')
  const d1 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', taskD0, claimFor('t_rootD'))
  ok(!d1.ok && d1.error.includes('已变化'), 'D1 树内检出分支被切走时拒绝')
  runGit(wtD, 'checkout', '-q', branchD)
  runGit(mainD, 'branch', '-D', 'wrong-branch')
  const d2Task = { ...taskD0, worktree: { ...taskD0.worktree, ownerTaskId: 'someoneElse' } }
  const d2 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', d2Task, claimFor('t_rootD'))
  ok(!d2.ok && d2.error.includes('归属异常'), 'D2 worktree 归属非本人时拒绝')
  const d3Task = { ...taskD0, workdir: mainD }
  const d3 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', d3Task, claimFor('t_rootD'))
  ok(!d3.ok && d3.error.includes('退回主区'), 'D3 workdir 被改回主区时拒绝')
  const d4Task = { ...taskD0, worktree: { ...taskD0.worktree, generationId: 'gen-forged' } }
  const d4 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', d4Task, claimFor('t_rootD'))
  ok(!d4.ok && d4.error.includes('已变化'), 'D4 代际凭据不匹配时拒绝')
  // 正向：根在隔离树内正常推进提交（含 B0 祖先）→ 重进放行
  fs.writeFileSync(path.join(wtD, 'progressD.txt'), 'root progress\n')
  runGit(wtD, 'add', '.')
  runGit(wtD, 'commit', '-qm', 'root progress')
  const progressTip = runGit(wtD, 'rev-parse', 'HEAD')
  const d5 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', d.tasks.get('t_rootD'), claimFor('t_rootD'))
  ok(d5.ok && d5.materialized === false, 'D5 树内正常推进提交后重进仍放行')
  // 负向：托管分支被并发改写到不含 B0 的兄弟提交（tip=HEAD 但祖先违规）
  const siblingShaD = runGit(mainD, 'commit-tree', runGit(wtD, 'rev-parse', 'HEAD^{tree}'), '-p', taskD0.teamCollab.baseline.targetSha, '-m', 'sibling-of-B0')
  runGit(mainD, 'update-ref', `refs/heads/${branchD}`, siblingShaD, progressTip)
  const d6 = await ensureTaskIntegrationBaseline(d.ports, 't_rootD', d.tasks.get('t_rootD'), claimFor('t_rootD'))
  ok(!d6.ok && d6.error.includes('B0'), 'D6 托管分支不含 B0 祖先时拒绝')
  ok(d.tasks.get('t_rootD').workdir === taskD0.workdir && d.tasks.get('t_rootD').teamCollab?.baseline === taskD0.teamCollab?.baseline, 'D7 复验失败不写任何任务字段')
  await cleanupTree(taskD0)

  // ---------- E. B0 祖先兜底（树 HEAD 与分支一致地指向非后裔提交）----------
  console.log('E. B0 祖先兜底')
  const mainE = path.join(tempRoot, 'mainE')
  const targetShaE = initRepo(mainE)
  fs.writeFileSync(path.join(mainE, 'dirtyE.txt'), 'e\n')
  const e = await materializeRoot(mainE, 't_rootE')
  const taskE = e.task
  const branchE = branchOf('t_rootE')
  const b0E = taskE.teamCollab.baseline.replayBaseSha
  // 直接把分支指针改写到 targetSha 的直接子提交（不含 B0），树 HEAD 随符号引用同步
  const eTipSha = runGit(taskE.worktree.path, 'rev-parse', 'HEAD')
  const siblingShaE = runGit(mainE, 'commit-tree', runGit(taskE.worktree.path, 'rev-parse', 'HEAD^{tree}'), '-p', targetShaE, '-m', 'sibling-of-B0-E')
  runGit(mainE, 'update-ref', `refs/heads/${branchE}`, siblingShaE, eTipSha)
  const e1 = await ensureTaskIntegrationBaseline(e.ports, 't_rootE', taskE, claimFor('t_rootE'))
  ok(!e1.ok && e1.error.includes('B0'), 'E1 分支整体改写到非 B0 后裔时拒绝（tip==HEAD 也拦住）')
  await cleanupTree(taskE)

  // ---------- F. 子单守卫（属主树 + 不另建根）----------
  console.log('F. 子单运行环境守卫')
  const mainF = path.join(tempRoot, 'mainF')
  const targetShaF = initRepo(mainF)
  fs.writeFileSync(path.join(mainF, 'dirtyF.txt'), 'f\n')
  const f = await materializeRoot(mainF, 't_rootF')
  const rootF = f.task
  const b0F = rootF.teamCollab.baseline.replayBaseSha
  const repoF = path.resolve(rootF.teamCollab.baseline.repoDir)
  const childWt = await createWorktree(repoF, 'task_t_childF1', b0F, 't_childF1')
  ok(!!childWt, 'F1 子单隔离树建立成功（fixture，与派单路径同渠道）')
  const branchesBeforeF = branchList(mainF)
  const childRef = { rootTaskId: 't_rootF', groupId: 'capA', planVersion: 1, role: 'captain' }
  const tasksF = new Map([
    ['t_rootF', rootF],
    ['t_childF1', makeTask('t_childF1', childWt.path, { parentTaskId: 't_rootF', agentId: 'capA', teamCollabRef: childRef, worktree: childWt.metadata })]
  ])
  const portsF = makePorts(tasksF)
  const f1 = await ensureTaskIntegrationBaseline(portsF.ports, 't_childF1', tasksF.get('t_childF1'), claimFor('t_childF1'))
  ok(f1.ok && f1.materialized === false, 'F2 属主与代际匹配的隔离树放行（子单不物化）')
  ok(branchList(mainF) === branchesBeforeF, 'F3 子单守卫不另建根（分支集合不变）')
  const tasksF4 = new Map([
    ['t_rootF', rootF],
    ['t_childF4', makeTask('t_childF4', mainF, { parentTaskId: 't_rootF', teamCollabRef: { ...childRef, role: 'worker' } })]
  ])
  const f4 = await ensureTaskIntegrationBaseline(makePorts(tasksF4).ports, 't_childF4', tasksF4.get('t_childF4'), claimFor('t_childF4'))
  ok(!f4.ok && f4.error.includes('隔离 worktree'), 'F4 子单被派回主区时拒绝')
  const childWt2 = await createWorktree(repoF, 'task_t_childF5', targetShaF, 't_childF5')
  const tasksF5 = new Map([
    ['t_rootF', rootF],
    ['t_childF5', makeTask('t_childF5', childWt2.path, { parentTaskId: 't_rootF', teamCollabRef: { ...childRef, role: 'worker' }, worktree: childWt2.metadata })]
  ])
  const f5 = await ensureTaskIntegrationBaseline(makePorts(tasksF5).ports, 't_childF5', tasksF5.get('t_childF5'), claimFor('t_childF5'))
  ok(!f5.ok && f5.error.includes('B0'), 'F5 子树不含 B0 祖先时拒绝')
  const rootFNoBase = { ...rootF, teamCollab: { ...rootF.teamCollab, baseline: undefined } }
  const tasksF6a = new Map([
    ['t_rootF', rootFNoBase],
    ['t_childF6', makeTask('t_childF6', childWt.path, { parentTaskId: 't_rootF', teamCollabRef: { ...childRef, role: 'worker' }, worktree: childWt.metadata })]
  ])
  const f6a = await ensureTaskIntegrationBaseline(makePorts(tasksF6a).ports, 't_childF6', tasksF6a.get('t_childF6'), claimFor('t_childF6'))
  ok(!f6a.ok && f6a.error.includes('尚未建立隔离基线'), 'F6 根无基线时子单拒绝')
  await cleanupTree(rootF)
  tryGit(mainF, 'worktree', 'remove', '--force', childWt.path)
  tryGit(mainF, 'branch', '-D', childWt.branch)
  tryGit(mainF, 'worktree', 'remove', '--force', childWt2.path)
  tryGit(mainF, 'branch', '-D', childWt2.branch)

  // ---------- G. 通道硬闸（root/captain 必须 MCP+可续聊）----------
  console.log('G. 启动通道硬闸')
  const backendOk = { id: 'zcode', supportsResume: true }
  const backendNoResume = { id: 'cli-x', supportsResume: false }
  ok(baselineModule.teamCollabLaunchChannelRejection('root', backendOk, 'prompt')?.includes('MCP'), 'G1 root transport=prompt 被拒')
  ok(baselineModule.teamCollabLaunchChannelRejection('captain', backendOk, 'prompt')?.includes('MCP'), 'G2 captain transport=prompt 被拒')
  ok(baselineModule.teamCollabLaunchChannelRejection('root', backendNoResume, 'mcp')?.includes('续聊'), 'G3 root 后端不可续聊被拒')
  ok(baselineModule.teamCollabLaunchChannelRejection('root', backendOk, 'mcp') === undefined, 'G4 root mcp+可续聊放行')
  ok(baselineModule.teamCollabLaunchChannelRejection('captain', backendOk, 'mcp') === undefined, 'G5 captain mcp+可续聊放行')
  ok(baselineModule.teamCollabLaunchChannelRejection(undefined, backendNoResume, 'prompt') === undefined, 'G6 普通任务/worker 不适用通道闸')

  // ---------- H. 普通任务兼容 ----------
  console.log('H. 普通任务兼容')
  const mainH = path.join(tempRoot, 'mainH')
  initRepo(mainH)
  const branchesH = branchList(mainH)
  const tasksH = new Map([['t_plain', makeTask('t_plain', mainH)]])
  const portsH = makePorts(tasksH)
  const h1 = await ensureTaskIntegrationBaseline(portsH.ports, 't_plain', tasksH.get('t_plain'), claimFor('t_plain'))
  ok(h1.ok && h1.materialized === false, 'H1 普通任务直接放行')
  ok(branchList(mainH) === branchesH, 'H2 普通任务零 Git 写入')
  ok(tasksH.get('t_plain').workdir === mainH && !tasksH.get('t_plain').worktree, 'H3 普通任务字段未被触碰')
} catch (error) {
  failed++
  console.error('✗ smoke 运行异常：', error)
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch {}
}

process.exit(failed ? 1 : 0)

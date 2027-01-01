import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-collab-review-'))
const repo = path.join(temp, 'repo')
const data = path.join(temp, 'data')
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true }).trim()
const head = (task) => git(task.workdir, 'rev-parse', 'HEAD')
const put = (dir, file, value) => {
  const destination = path.join(dir, file)
  fs.mkdirSync(path.dirname(destination), { recursive: true })
  fs.writeFileSync(destination, `${value}\n`)
}
const commit = (task, file, value) => {
  put(task.workdir, file, value)
  git(task.workdir, 'add', '--', file)
  git(task.workdir, 'commit', '-qm', value)
  return head(task)
}
const banner = message => console.log(`✓ ${message}`)

let server
let store
try {
  const bundle = path.join(temp, 'smoke.mjs')
  await build({
    bundle: true, platform: 'node', format: 'esm', outfile: bundle, external: ['electron'],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    stdin: {
      resolveDir: path.resolve(import.meta.dirname, '..'),
      contents: `
        export { TaskStore } from './src/main/store.ts';
        export { createWorktree } from './src/main/git.ts';
        export { createReviewHandlers } from './src/main/runner/mcp-binding/review.ts';
        export { decideChildReview } from './src/main/child-review.ts';
        export { finalizeDelegationSession } from './src/main/delegate/finalize.ts';
        export { McpDelegationServer } from './src/main/mcp-delegation-server.ts';
        export { RunBaseMergeTracker } from './src/main/merge-tracker.ts';
      `
    }
  })
  const { TaskStore, createWorktree, createReviewHandlers, decideChildReview, finalizeDelegationSession,
    McpDelegationServer, RunBaseMergeTracker } = await import(pathToFileURL(bundle).href)
  fs.mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Team Collab Smoke')
  git(repo, 'config', 'user.email', 'smoke@example.invalid')
  git(repo, 'config', 'core.autocrlf', 'false')
  const baseSha = commit({ workdir: repo }, 'b/conflict.txt', 'base')
  store = new TaskStore(data)
  server = new McpDelegationServer()
  let auto = false
  let beforeGit = () => {}
  let activeGate = () => true
  let requestId = 0
  const barriers = []
  const pushed = []
  const actions = []
  const trackers = new Map()
  const getTracker = (id, runId) => {
    if (!trackers.has(runId)) trackers.set(runId, new RunBaseMergeTracker(id, runId))
    return trackers.get(runId)
  }
  const childReviewPorts = (id, runId) => ({
    store, leaderTaskId: id, runId, mergedBranch: () => undefined,
    recordBarrier: child => barriers.push(['review', child.id]), applyReview() {},
    emitAction: action => actions.push(action)
  })
  const ports = {
    store, dispatchRecovery: { ensureRecoveryAdoptedForRun() {} },
    isCurrentRun: claim => store.matches(claim.taskId, { status: 'running', runId: claim.runId }) && activeGate(claim),
    opts: () => ({ autoMergeToBase: auto }), teamEvolution: null, childReviewPorts,
    autoMergePorts: () => ({ store, pushTask: id => pushed.push(id), note() {}, recordIntegrationBarrier: beforeGit }),
    getOrCreateMergeTracker: getTracker
  }
  const definition = captainId => ({ captainId, responsibility: captainId, acceptance: ['verified'], dependsOn: [], writeScope: [`${captainId}/`] })
  const plan = { groups: [definition('a'), definition('b')], coordinatorScope: ['coord/'], sharedFiles: [] }
  const collab = {
    version: 1, mode: 'manual', planVersion: 1, captainIds: ['a', 'b'], plan,
    status: 'active', groups: ['a', 'b'].map(groupId => ({ groupId, status: 'running' })), reviews: [], intents: [],
    baseline: { repoDir: repo, targetBranch: 'main', targetSha: baseSha, replayBaseSha: baseSha }
  }
  const makeTask = async ({ agentId, parent, groupId, role, scope, branch, teamCollab, workerIndex, status = 'done', planVersion = 1 }) => {
    const task = store.create({
      title: agentId, prompt: 'smoke', workdir: repo, backend: 'claude', agentId, workerIndex,
      ...(teamCollab ? { teamCollab } : {}),
      ...(parent ? { parentTaskId: parent.id, delegateSourceRunId: parent.runId } : {}),
      ...(role ? { teamCollabRef: { rootTaskId: parent.teamCollabRef?.rootTaskId ?? parent.id,
        groupId, role, planVersion, writeScope: scope } } : {})
    })
    const tree = await createWorktree(repo, branch ?? `task-${task.id}`, parent?.worktree?.branch ?? 'main', task.id,
      message => { throw new Error(message) }, { allowPoolReuse: false })
    assert.ok(tree)
    return store.update(task.id, { status, runId: `run-${task.id}`, workdir: tree.path, worktree: tree.metadata })
  }
  const root = await makeTask({ agentId: 'coordinator', teamCollab: collab, status: 'running' })
  const captain = (groupId, workerIndex) => makeTask({ agentId: groupId, groupId, role: 'captain', parent: root,
    scope: [`${groupId}/`], workerIndex, status: 'running' })
  const a = await captain('a', 1)
  const b = await captain('b', 2)
  const worker = (parent, agentId, scope, extra = {}) => makeTask({ parent, agentId,
    groupId: parent.agentId, role: 'worker', scope, branch: `worker-${agentId}`, ...extra })
  const rootState = () => store.get(root.id).teamCollab
  const patchRoot = (reduce) => store.transaction(tx => tx.update(root.id, { teamCollab: reduce(tx.get(root.id).teamCollab) }))
  const reviewOf = child => rootState().reviews.find(item => item.childTaskId === child.id)
  const bound = async (task) => {
    const handlers = createReviewHandlers({ taskId: task.id, claim: { taskId: task.id, runId: task.runId },
      expected: { runId: task.runId, status: 'running' }, getLiveContext: () => null }, ports)
    const endpoint = await server.registerRun({ ...handlers, taskId: task.id, runId: task.runId, isActive: () => true,
      getContextSnapshot: () => ({ roleKind: 'leader', subordinates: [{ id: 'worker', name: 'Worker', backend: 'claude' }] }) })
    assert.ok(endpoint.toolNames.includes('agentdeck_submit_review'))
    assert.ok(endpoint.toolNames.includes('agentdeck_merge_reviewed'))
    return {
      handlers,
      reports: entries => server.setActiveReports(task.id, task.runId, entries.map(([seq, child]) => ({
        seq, childId: child.id, worker: child.agentId, title: child.title, status: 'done', fullText: child.title,
        reviewable: true, expected: { runId: child.runId, status: 'done' }
      }))),
      async call(name, args) {
        const response = await fetch(endpoint.url, {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++requestId, method: 'tools/call', params: { name, arguments: args } })
        })
        assert.equal(response.status, 200)
        const { result } = await response.json()
        return JSON.parse(result.content[0].text)
      }
    }
  }
  const submit = (binding, seq, verdict = 'pass') => binding.call('agentdeck_submit_review', { seq, verdict })
  const merge = binding => binding.call('agentdeck_merge_reviewed', {})
  const okay = result => assert.equal(result.ok, true, JSON.stringify(result))
  const rejected = (result, reason) => {
    assert.equal(result.ok, false, JSON.stringify(result))
    if (reason) assert.match(result.error, reason)
  }
  const rootBinding = await bound(root)
  const aBinding = await bound(a)
  const bBinding = await bound(b)
  const aw = await worker(a, 'aw', ['a/'], { workerIndex: 1 })
  const awSha = commit(aw, 'a/accepted.txt', 'worker A')
  const bad = await worker(a, 'bad', ['a/narrow/'])
  commit(bad, 'a/wide.txt', 'outside frozen child scope')
  const outside = await worker(a, 'outside', ['a/', 'b/'])
  commit(outside, 'b/foreign.txt', 'outside group scope')
  const old = await worker(a, 'old', ['a/'], { planVersion: 2 })
  const failed = await worker(a, 'failed', ['a/'], { status: 'failed' })
  const cancelled = await worker(a, 'cancelled', ['a/'], { status: 'cancelled' })
  const bw = await worker(b, 'bw', ['b/'])
  const bwSha = commit(bw, 'b/conflict.txt', 'worker B conflict')
  aBinding.reports([[11, aw], [12, bad], [13, outside], [14, old], [15, failed], [16, cancelled], [17, bw]])
  rootBinding.reports([[11, aw]])
  rejected(await submit(rootBinding, 11), /直属/)
  rejected(await submit(aBinding, 17), /直属/)
  rejected(await submit(aBinding, 14), /计划版本/)
  rejected(await submit(aBinding, 15))
  rejected(await submit(aBinding, 16))
  rejected(await submit(aBinding, 12), /子单写入范围/)
  rejected(await submit(aBinding, 13), /交付越界/)
  assert.deepEqual((await merge(aBinding)).results, [])
  rejected(decideChildReview(childReviewPorts(a.id, a.runId), { childId: aw.id, seq: 11, verdict: 'pass', fromText: true }), /agentdeck_submit_review/)
  assert.equal(store.get(aw.id).deliveryReview, undefined)
  assert.deepEqual(rootState().reviews, [])
  banner('跨组、跨层、非 done、非当前计划和双层路径越界均被拒，正文审核无法授予合入权')

  for (const seq of [12, 13]) okay(await submit(aBinding, seq, 'fail'))
  const an = await worker(a, 'owner', ['a/'])
  aBinding.reports([[11, aw], [41, an]])
  store.update(an.id, { delegateOwnerRunId: 'other-run' })
  rejected(await submit(aBinding, 41), /归属/)
  store.update(an.id, { delegateOwnerRunId: a.runId, runId: 'new-run' })
  rejected(await submit(aBinding, 41), /旧版报告/)
  store.update(an.id, { runId: an.runId, worktree: { ...an.worktree, ownerTaskId: b.id } })
  rejected(await submit(aBinding, 41), /归属/)
  store.update(an.id, { runId: an.runId, worktree: { ...an.worktree, generationId: 'reused-generation' } })
  rejected(await submit(aBinding, 41), /代际/)
  store.update(an.id, { worktree: an.worktree, status: 'cancelled' })
  const beforeA = head(a)
  const contested = await Promise.all(['pass', 'fail'].map(verdict => aBinding.handlers.submitReview({
    childId: aw.id, seq: 11, verdict, expected: { runId: aw.runId, status: 'done' }
  })))
  assert.equal(contested.filter(result => result.ok).length, 1)
  assert.equal(rootState().reviews.filter(item => item.childTaskId === aw.id).length, 1)
  assert.equal(reviewOf(aw).verdict, store.get(aw.id).deliveryReview.verdict)
  const approved = await submit(aBinding, 11)
  okay(approved)
  assert.equal(approved.pendingMerge, true)
  assert.equal(reviewOf(aw).sourceSha, awSha)
  assert.equal(reviewOf(aw).baseSha, aw.worktree.baseSha)
  assert.equal(store.get(aw.id).deliveryReview.verdict, 'pass')
  assert.equal(store.get(aw.id).deliveryReview.sources, undefined)
  assert.equal(head(a), beforeA)
  const repeated = store.get(aw.id).deliveryReview.at
  okay(await submit(aBinding, 11))
  assert.equal(store.get(aw.id).deliveryReview.at, repeated)
  assert.equal(rootState().reviews.filter(item => item.childTaskId === aw.id).length, 1)
  okay(await submit(aBinding, 11, 'fail'))
  assert.deepEqual((await merge(aBinding)).results, [])
  assert.equal(head(a), beforeA)
  okay(await submit(aBinding, 11))
  banner('审核只写根账本与子单投影，重复审核幂等，退回和并发改判保持两者一致')

  const finalize = async autoMergeToBase => {
    const result = await finalizeDelegationSession({
      taskId: a.id, expected: { runId: a.runId, status: 'running' }, ctx: { store, pushTask() {} },
      runId: a.runId, task: a, isMcp: true, hasRepo: true, baseBranch: a.worktree.branch,
      autoMergeToBase, mergeTracker: getTracker(a.id, a.runId), state: { allChildren: [aw.id], rounds: 1 }, active: () => true,
      syncMcpRoundReviews() {}, pendingRejections: () => []
    }, 'done', [])
    assert.equal(result.finalText, 'done')
    assert.equal(head(a), beforeA)
    assert.equal(store.get(a.id).integration, undefined)
  }
  await finalize(false)
  await finalize(true)

  const movedSha = commit(aw, 'a/drift.txt', 'new source after review')
  const drift = await merge(aBinding)
  assert.equal(drift.results[0].status, 'failed')
  assert.match(drift.results[0].message, /SHA/)
  assert.equal(head(a), beforeA)
  assert.deepEqual(rootState().intents, [])
  okay(await submit(aBinding, 11))
  bBinding.reports([[21, bw]])
  okay(await submit(bBinding, 21))
  commit(b, 'b/conflict.txt', 'captain B conflict')
  const conflict = await merge(bBinding)
  assert.equal(conflict.results[0].status, 'failed')
  assert.equal(head(bw), bwSha)
  assert.match(fs.readFileSync(path.join(b.workdir, 'b/conflict.txt'), 'utf8'), /<<<<<<< /)
  assert.equal(rootState().status, 'active')
  assert.equal(rootState().groups.find(group => group.groupId === 'b').status, 'blocked')
  assert.deepEqual(rootState().intents, [])
  rejected(await submit(bBinding, 21), /阻塞/)
  okay(await submit(bBinding, 21, 'fail'))
  banner('两个收尾分支均无隐式合入，来源漂移被拒，冲突现场留在 B 队长树且仅 B 组阻塞')

  beforeGit = ({ child }) => {
    assert.equal(rootState().intents.some(intent => intent.sourceTaskId === child.id), true)
    patchRoot(state => ({ ...state, groups: state.groups.map(group => group.groupId === 'b' ? { ...group, blocker: 'concurrent B update' } : group) }))
  }
  const applyCalls = await Promise.all([merge(aBinding), merge(aBinding)])
  applyCalls.forEach(okay)
  assert.equal(applyCalls.flatMap(call => call.results).length, 1)
  const applied = applyCalls.find(call => call.results.length)
  assert.equal(applied.results[0].seq, 11)
  assert.equal(applied.results[0].status, 'merged', JSON.stringify(applied))
  const aApplied = head(a)
  assert.equal(reviewOf(aw).integratedSha, aApplied)
  assert.equal(git(a.workdir, 'rev-parse', 'HEAD^2'), movedSha)
  assert.equal(git(a.workdir, 'show', 'HEAD:a/accepted.txt'), 'worker A')
  assert.equal(git(a.workdir, 'status', '--porcelain'), '')
  assert.equal(rootState().groups.find(group => group.groupId === 'b').blocker, 'concurrent B update')
  assert.equal(applied.remaining, 0)
  rejected(await submit(aBinding, 11, 'fail'), /已合入/)
  assert.deepEqual((await merge(aBinding)).results, [])
  assert.deepEqual(rootState().intents, [])
  assert.equal(head(root), baseSha)
  assert.equal(git(repo, 'rev-parse', 'main'), baseSha)
  banner('自动开关关闭时 A 组仍应用已审队员提交，应用凭证、合入前意图和 B 组并发变更如实落盘')

  auto = true
  const unresolved = await worker(a, 'pending', ['a/'])
  commit(unresolved, 'a/pending.txt', 'unresolved delivery')
  store.update(a.id, { status: 'done' })
  rootBinding.reports([[31, a]])
  rejected(await submit(rootBinding, 31), /未解决/)
  okay(await submit(rootBinding, 31, 'fail'))
  assert.deepEqual((await merge(rootBinding)).results, [])
  store.update(unresolved.id, { status: 'cancelled' })
  const capSha = commit(a, 'a/captain.txt', 'captain A')
  okay(await submit(rootBinding, 31))
  const beforeRoot = head(root)
  patchRoot(state => ({ ...state, verification: { planVersion: 1, runId: root.runId, sha: beforeRoot, evidence: 'old' } }))
  const integrated = await merge(rootBinding)
  okay(integrated)
  assert.equal(integrated.results[0].seq, 31)
  assert.equal(integrated.results[0].status, 'merged', JSON.stringify(integrated))
  assert.equal(git(root.workdir, 'rev-parse', 'HEAD^1'), beforeRoot)
  assert.equal(git(root.workdir, 'rev-parse', 'HEAD^2'), capSha)
  assert.equal(git(root.workdir, 'show', 'HEAD:a/captain.txt'), 'captain A')
  assert.equal(git(root.workdir, 'show', 'HEAD:a/accepted.txt'), 'worker A')
  assert.equal(reviewOf(a).integratedSha, head(root))
  assert.deepEqual(rootState().groups.find(group => group.groupId === 'a'), {
    groupId: 'a', status: 'integrated', taskId: a.id, runId: a.runId
  })
  assert.equal(rootState().verification, undefined)
  assert.deepEqual(rootState().intents, [])
  assert.equal(git(repo, 'rev-parse', 'main'), baseSha)
  assert.deepEqual(new TaskStore(data).get(root.id).teamCollab, JSON.parse(JSON.stringify(rootState())))
  assert.ok(pushed.includes(root.id))
  assert.ok(barriers.some(([, id]) => id === a.id))
  assert.ok(actions.some(action => action.childId === a.id && action.verdict === 'pass'))
  assert.deepEqual([...trackers.keys()], [a.runId]) // Only the explicit finalize fixture created a generic tracker.
  banner('根合入实际生成双父提交，未解决队员阻止通过但允许退回，验收凭证失效，main 未推进')

  const foreign = await worker(root, 'foreign-base', ['coord/'])
  const foreignBase = commit(foreign, 'untouched.txt', 'unreviewed replay baseline')
  store.update(foreign.id, { worktree: { ...foreign.worktree, baseSha: foreignBase } })
  commit(foreign, 'coord/safe.txt', 'only this commit was reviewed')
  rootBinding.reports([[42, foreign]])
  okay(await submit(rootBinding, 42))
  const beforeForeign = head(root)
  const foreignMerge = await merge(rootBinding)
  assert.equal(foreignMerge.results[0].status, 'failed')
  assert.match(foreignMerge.results[0].message, /未经审核的基线/)
  assert.equal(head(root), beforeForeign)
  assert.deepEqual(rootState().intents, [])
  okay(await submit(rootBinding, 42, 'fail'))
  const rootConflict = await worker(root, 'root-conflict', ['coord/'])
  const conflictingSource = commit(rootConflict, 'coord/conflict.txt', 'worker root conflict')
  const conflictingTarget = commit(root, 'coord/conflict.txt', 'coordinator root conflict')
  rootBinding.reports([[43, rootConflict]])
  okay(await submit(rootBinding, 43))
  const rootConflictMerge = await merge(rootBinding)
  assert.equal(rootConflictMerge.results[0].status, 'failed')
  assert.match(rootConflictMerge.results[0].message, /merge conflict/)
  assert.equal(head(root), conflictingTarget)
  assert.equal(head(rootConflict), conflictingSource)
  assert.equal(git(root.workdir, 'status', '--porcelain'), '')
  assert.equal(rootState().status, 'active')
  assert.deepEqual(rootState().intents, [])
  okay(await submit(rootBinding, 43, 'fail'))
  commit(root, 'coord/moved.txt', 'original contents')
  const renamed = await worker(root, 'renamed-path', ['coord/'])
  commit(renamed, 'coord/moved.txt', 'worker edits old path')
  fs.mkdirSync(path.join(root.workdir, 'b'), { recursive: true })
  git(root.workdir, 'mv', '--', 'coord/moved.txt', 'b/moved.txt')
  git(root.workdir, 'commit', '-qm', 'coordinator moved the file')
  const beforeRename = head(root)
  rootBinding.reports([[44, renamed]])
  okay(await submit(rootBinding, 44))
  const renameMerge = await merge(rootBinding)
  assert.equal(renameMerge.results[0].status, 'failed')
  assert.match(renameMerge.results[0].message, /合入结果越界.*b\/moved.txt/)
  assert.equal(head(root), beforeRename)
  assert.equal(git(root.workdir, 'show', 'HEAD:b/moved.txt'), 'original contents')
  assert.deepEqual(rootState().intents, [])
  okay(await submit(rootBinding, 44, 'fail'))
  banner('根拒绝外来回放基线和 Git 重命名造成的实际越界，冲突中止并保留来源与目标提交')

  const direct = await worker(root, 'direct', ['coord/'])
  const directSha = commit(direct, 'coord/direct.txt', 'root worker')
  rootBinding.reports([[51, direct]])
  okay(await submit(rootBinding, 51))
  const rootBeforeUncertain = head(root)
  activeGate = claim => claim.taskId !== root.id || head(root) === rootBeforeUncertain
  rejected(await merge(rootBinding), /运行已失效/)
  activeGate = () => true
  assert.equal(git(root.workdir, 'rev-parse', 'HEAD^2'), directSha)
  assert.equal(reviewOf(direct).integratedSha, undefined)
  assert.equal(rootState().status, 'needs_check')
  assert.equal(rootState().intents[0].sourceSha, directSha)
  assert.equal(rootState().intents[0].targetSha, rootBeforeUncertain)
  const uncertainHead = head(root)
  rejected(await merge(rootBinding), /核对/)
  assert.equal(head(root), uncertainHead)
  banner('Git 推进后运行失活时保留意图和实际提交，转为 needs_check 并拒绝重放')

  auto = false
  const ordinary = store.create({ title: 'ordinary', prompt: 'ordinary', backend: 'claude', workdir: repo })
  const ordinaryLeader = store.update(ordinary.id, { status: 'running', runId: 'ordinary-run' })
  const ordinaryChild = await makeTask({ agentId: 'ordinary-worker', parent: ordinaryLeader })
  const ordinaryBinding = await bound(ordinaryLeader)
  ordinaryBinding.reports([[61, ordinaryChild]])
  const ordinaryReview = await submit(ordinaryBinding, 61)
  okay(ordinaryReview)
  assert.equal(ordinaryReview.pendingMerge, undefined)
  assert.equal(store.get(ordinaryChild.id).deliveryReview.verdict, 'pass')
  rejected(await merge(ordinaryBinding), /关闭自动合入/)
  const ordinarySha = commit(ordinaryChild, 'ordinary.txt', 'ordinary auto')
  auto = true
  assert.equal((await submit(ordinaryBinding, 61)).pendingMerge, true)
  const ordinaryMerge = await merge(ordinaryBinding)
  okay(ordinaryMerge)
  assert.equal(ordinaryMerge.results[0].status, 'merged', JSON.stringify(ordinaryMerge))
  assert.equal(fs.readFileSync(path.join(repo, 'ordinary.txt'), 'utf8').trim(), 'ordinary auto')
  assert.equal(head(ordinaryChild), ordinarySha)
  assert.equal(git(repo, 'rev-parse', 'main'), baseSha)
  banner('普通单沿用旧审核，自动关闭时拒绝主动合入，打开时按旧语义写工作区')
} finally {
  await server?.close()
  store?.flush()
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

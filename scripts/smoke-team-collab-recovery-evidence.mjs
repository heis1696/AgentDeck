import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-collab-recovery-'))
const repo = path.join(temp, 'repo')
const git = (dir, ...args) => execFileSync('git', ['--no-optional-locks', '-C', dir, ...args],
  { encoding: 'utf8', windowsHide: true }).trim()
const head = dir => git(dir, 'rev-parse', 'HEAD')
const put = (dir, name, text) => {
  const file = path.join(dir, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const commit = (dir, note) => {
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', note)
  return head(dir)
}
const commitTree = (dir, tree, ...parents) => git(dir, 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]),
  '-m', 'fixture receipt')
const reviewFor = (owner, child, sourceSha) => ({
  parentTaskId: owner.id, parentRunId: owner.runId, childTaskId: child.id, childRunId: child.runId,
  planVersion: 1, baseSha: child.worktree.baseSha, sourceSha, verdict: 'pass'
})
const intentFor = (review, targetSha) => ({
  kind: 'integrate', planVersion: review.planVersion, ownerTaskId: review.parentTaskId, ownerRunId: review.parentRunId,
  sourceTaskId: review.childTaskId, sourceSha: review.sourceSha, targetSha, baseSha: review.baseSha
})
const projection = review => ({
  at: 1, verdict: review.verdict, childRunId: review.childRunId, reviewerRunId: review.parentRunId
})

try {
  const bundle = path.join(temp, 'smoke.mjs')
  await build({
    bundle: true, platform: 'node', format: 'esm', outfile: bundle, external: ['electron'],
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
    stdin: {
      resolveDir: path.resolve(import.meta.dirname, '..'),
      contents: `
        export { createWorktree, mergeIntoManagedWorktree } from './src/main/git.ts';
        export { deliveryRef, matchesWorkspaceDelivery, mergeBranchIntoWorkdir } from './src/main/git/apply-delivery.ts';
        export { TeamCollabRecoveryEvidenceError, proveTeamCollabIntent } from './src/main/team-collab/recovery-evidence.ts';
      `
    }
  })
  const { createWorktree, mergeIntoManagedWorktree, mergeBranchIntoWorkdir, deliveryRef, matchesWorkspaceDelivery,
    proveTeamCollabIntent, TeamCollabRecoveryEvidenceError } = await import(pathToFileURL(bundle).href)

  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Team Collab Recovery Smoke')
  git(repo, 'config', 'user.email', 'smoke@example.invalid')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'config', 'commit.gpgsign', 'false')
  put(repo, 'baseline.txt', 'original baseline\n')
  put(repo, 'group/edit.txt', 'before edit\n')
  put(repo, 'group/delete.txt', 'before deletion\n')
  const targetSha = commit(repo, 'main baseline')

  const makeTask = async (id, agentId, parent, role) => {
    const created = await createWorktree(repo, `task-${id}`, parent?.worktree.branch ?? 'main', id,
      message => { throw new Error(message) }, { allowPoolReuse: false })
    assert.ok(created, `managed worktree for ${id}`)
    return {
      id, agentId, status: 'done', runId: `run-${id}`, workdir: created.path, worktree: created.metadata,
      ...(parent && {
        parentTaskId: parent.id, delegateSourceRunId: parent.runId,
        teamCollabRef: { rootTaskId: 'root', groupId: 'captain-agent', role, planVersion: 1, writeScope: ['group/'] }
      })
    }
  }
  const root = await makeTask('root', 'coordinator')
  put(repo, 'baseline.txt', 'dirty B0 content\n')
  put(root.workdir, 'baseline.txt', 'dirty B0 content\n')
  const b0 = commit(root.workdir, 'agentdeck: baseline')
  const captain = await makeTask('captain', 'captain-agent', root, 'captain')
  const worker = await makeTask('worker', 'worker-agent', captain, 'worker')
  put(worker.workdir, 'group/edit.txt', 'accepted worker edit\n')
  fs.unlinkSync(path.join(worker.workdir, 'group/delete.txt'))
  const workerSha = commit(worker.workdir, 'worker delivery')
  put(captain.workdir, 'group/own.txt', 'captain work\n')
  const captainBefore = commit(captain.workdir, 'captain own change')
  const workerReview = reviewFor(captain, worker, workerSha)
  const workerIntent = intentFor(workerReview, captainBefore)
  worker.deliveryReview = projection(workerReview)
  captain.status = 'failed'
  root.status = 'failed'
  const group = { groupId: captain.agentId, status: 'running', taskId: captain.id, runId: captain.runId }
  root.teamCollab = {
    version: 1, mode: 'manual', planVersion: 1, captainIds: [captain.agentId], status: 'needs_check',
    plan: { coordinatorScope: ['coord/'], sharedFiles: [], groups: [{
      captainId: captain.agentId, responsibility: 'group', acceptance: ['verified'], writeScope: ['group/'], dependsOn: []
    }] },
    baseline: { repoDir: repo, targetBranch: 'main', targetSha, replayBaseSha: b0 },
    groups: [group], reviews: [workerReview], intents: [workerIntent]
  }
  const tasks = [root, captain, worker]
  const check = (intent, current = root, entries = tasks) => proveTeamCollabIntent(current, entries, intent)
  const rejected = (intent, message, current, entries) => assert.rejects(() => check(intent, current, entries),
    error => error instanceof TeamCollabRecoveryEvidenceError && message.test(error.message))
  const scene = () => ({
    refs: git(repo, 'show-ref'), objects: git(repo, 'count-objects', '-v'),
    tasks: structuredClone(tasks),
    worktrees: [repo, ...tasks.map(task => task.workdir)].map(dir => ({
      branch: git(dir, 'symbolic-ref', 'HEAD'), head: head(dir), status: git(dir, 'status', '--porcelain=v1', '-uall'),
      index: fs.readFileSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'index')),
      files: git(dir, 'ls-files', '--cached', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)
        .map(name => [name, fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name)) : null])
    }))
  })
  const moveFixtureHead = (dir, next) => {
    const old = head(dir)
    git(dir, 'read-tree', '-m', '-u', old, next)
    git(dir, 'update-ref', git(dir, 'symbolic-ref', 'HEAD'), next, old)
  }

  await rejected(workerIntent, /祖先关系/)
  const merged = await mergeBranchIntoWorkdir(captain.workdir, worker.worktree.branch, {
    managedTarget: captain.worktree, expectedBranch: captain.worktree.branch, expectedSourceSha: workerSha,
    expectedTargetSha: captainBefore, taskId: captain.id, replayBaseSha: b0, keepConflict: true
  })
  assert.equal(merged.ok, true, JSON.stringify(merged))
  const captainSha = head(captain.workdir)
  assert.equal(captainSha, merged.deliverySha)
  assert.equal(git(captain.workdir, 'show', '-s', '--format=%P', captainSha), `${captainBefore} ${workerSha}`)
  const captainScene = scene()
  assert.deepEqual(await check(workerIntent), { kind: 'integrate', integratedSha: captainSha })
  await rejected({ ...workerIntent, ownerRunId: 'other-run' }, /未持久化/)
  await rejected(workerIntent, /原 run/, root, [root, { ...captain, runId: 'other-run' }, worker])
  await rejected(workerIntent, /审核投影/, root, [root, captain, { ...worker, deliveryReview: undefined }])
  await rejected(workerIntent, /审核投影/, root, [root, captain, { ...worker, parentTaskId: root.id }])
  await rejected(workerIntent, /代际/, root, [root, captain, { ...worker, worktree: { ...worker.worktree, generationId: 'other' } }])
  assert.deepEqual(scene(), captainScene)
  console.log(`PASS captain replay receipt ${captainSha} for failed owner; pending Git, stale owner, review, parent and generation rejected`)

  captain.status = 'done'
  put(root.workdir, 'coord/own.txt', 'coordinator content\n')
  const rootBefore = commit(root.workdir, 'coordinator own change')
  const captainReview = reviewFor(root, captain, captainSha)
  const captainIntent = intentFor(captainReview, rootBefore)
  captain.deliveryReview = projection(captainReview)
  root.teamCollab = { ...root.teamCollab, status: 'active', groups: [{ ...group, status: 'review' }],
    reviews: [{ ...workerReview, integratedSha: captainSha }, captainReview], intents: [captainIntent] }
  const rootMerge = await mergeIntoManagedWorktree(root.workdir, captainSha, root.id)
  assert.equal(rootMerge.ok, true, JSON.stringify(rootMerge))
  const rootSha = head(root.workdir)
  assert.equal(git(root.workdir, 'show', '-s', '--format=%P', rootSha), `${rootBefore} ${captainSha}`)
  root.status = 'done'
  const rootScene = scene()
  assert.deepEqual(await check(captainIntent), { kind: 'integrate', integratedSha: rootSha })
  assert.deepEqual(scene(), rootScene)
  const noopIntent = { ...captainIntent, targetSha: rootSha }
  const noopRoot = { ...root, teamCollab: { ...root.teamCollab, intents: [noopIntent] } }
  assert.deepEqual(await check(noopIntent, noopRoot), { kind: 'integrate', integratedSha: rootSha })
  const wrongTree = commitTree(root.workdir, `${rootBefore}^{tree}`, rootBefore, captainSha)
  moveFixtureHead(root.workdir, wrongTree)
  const wrongTreeScene = scene()
  await rejected(captainIntent, /实际合入树/)
  assert.deepEqual(scene(), wrongTreeScene)
  moveFixtureHead(root.workdir, rootSha)
  const octopus = commitTree(root.workdir, `${rootSha}^{tree}`, rootBefore, captainSha, workerSha)
  moveFixtureHead(root.workdir, octopus)
  await rejected(captainIntent, /双父/)
  const successor = commitTree(root.workdir, `${rootSha}^{tree}`, rootSha)
  moveFixtureHead(root.workdir, successor)
  await rejected(captainIntent, /双父/)
  moveFixtureHead(root.workdir, rootBefore)
  put(root.workdir, 'group/edit.txt', 'conflicting target edit\n')
  const conflictingTarget = commit(root.workdir, 'conflicting fixture target')
  const forgedMerge = commitTree(root.workdir, `${rootSha}^{tree}`, conflictingTarget, captainSha)
  moveFixtureHead(root.workdir, forgedMerge)
  const conflictingIntent = { ...captainIntent, targetSha: conflictingTarget }
  const conflictingRoot = { ...root, teamCollab: { ...root.teamCollab, intents: [conflictingIntent] } }
  const conflictingScene = scene()
  await rejected(conflictingIntent, /无冲突的合并树/, conflictingRoot)
  assert.deepEqual(scene(), conflictingScene)
  moveFixtureHead(root.workdir, rootSha)
  const drift = commitTree(captain.workdir, `${captainSha}^{tree}`, captainSha)
  moveFixtureHead(captain.workdir, drift)
  await rejected(captainIntent, /来源 HEAD/)
  moveFixtureHead(captain.workdir, captainSha)
  console.log(`PASS root merge ${rootSha} for done owner; ancestor no-op accepted; wrong tree, conflict, octopus, same-tree successor and source drift rejected`)

  const delivery = {
    kind: 'deliver', planVersion: 1, ownerTaskId: root.id, ownerRunId: root.runId, sourceTaskId: root.id,
    sourceSha: rootSha, targetSha, baseSha: b0
  }
  root.integration = { mode: 'integration_branch', branch: root.worktree.branch, targetBranch: 'main', runId: root.runId }
  root.teamCollab = { ...root.teamCollab, status: 'ready', groups: [{ ...group, status: 'integrated' }],
    reviews: [root.teamCollab.reviews[0], { ...captainReview, integratedSha: rootSha }],
    verification: { planVersion: 1, runId: root.runId, sha: rootSha, evidence: 'verified fixture' }, intents: [delivery] }
  put(repo, 'local/staged.txt', 'preserved staged\n')
  git(repo, 'add', '--', 'local/staged.txt')
  put(repo, 'local/unstaged.txt', 'preserved untracked\n')
  await rejected(delivery, /缺少准确/)
  const applied = await mergeBranchIntoWorkdir(repo, root.worktree.branch, {
    expectedBranch: 'main', expectedTargetSha: targetSha, expectedSourceSha: rootSha, taskId: root.id, replayBaseSha: b0
  })
  assert.equal(applied.ok, true, JSON.stringify(applied))
  const canonicalRepo = git(repo, 'rev-parse', '--show-toplevel')
  const ref = deliveryRef(canonicalRepo, 'main', targetSha, root.id)
  const deliverySha = git(repo, 'rev-parse', ref)
  assert.equal(deliverySha, applied.deliverySha)
  assert.equal(git(repo, 'show', '-s', '--format=%P', deliverySha), `${targetSha} ${rootSha}`)
  assert.equal(git(repo, 'diff-tree', '--name-status', '-r', targetSha, deliverySha),
    'A\tcoord/own.txt\nD\tgroup/delete.txt\nM\tgroup/edit.txt\nA\tgroup/own.txt')
  assert.equal(git(repo, 'show', `${deliverySha}:baseline.txt`), 'original baseline')
  assert.equal(fs.readFileSync(path.join(repo, 'baseline.txt'), 'utf8'), 'dirty B0 content\n')
  assert.equal(fs.readFileSync(path.join(repo, 'local/unstaged.txt'), 'utf8'), 'preserved untracked\n')
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'local/staged.txt')
  assert.equal(head(repo), targetSha)
  const deliveryScene = scene()
  assert.deepEqual(await check(delivery), { kind: 'deliver', deliverySha })
  assert.deepEqual(scene(), deliveryScene)
  const failedRoot = { ...root, status: 'failed', teamCollab: { ...root.teamCollab, status: 'needs_check' } }
  assert.deepEqual(await check(delivery, failedRoot), { kind: 'deliver', deliverySha })
  const staleVerification = { ...root, teamCollab: { ...root.teamCollab, verification: {
    ...root.teamCollab.verification, sha: rootBefore
  } } }
  await rejected(delivery, /验收记录/, staleVerification)
  const stalePlan = { ...root, teamCollab: { ...root.teamCollab, planVersion: 2 } }
  await rejected(delivery, /当前计划/, stalePlan)
  const wrongBaseIntent = { ...delivery, baseSha: rootBefore }
  const wrongBaseRoot = { ...root, teamCollab: { ...root.teamCollab, intents: [wrongBaseIntent],
    baseline: { ...root.teamCollab.baseline, replayBaseSha: rootBefore } } }
  await rejected(wrongBaseIntent, /B0 不是/, wrongBaseRoot)

  const wrongSourceReceipt = commitTree(repo, `${deliverySha}^{tree}`, targetSha, captainSha)
  git(repo, 'update-ref', ref, wrongSourceReceipt)
  assert.equal(await matchesWorkspaceDelivery(repo, 'main', targetSha, root.id), true)
  await rejected(delivery, /来源或目标父链/)
  const wrongDeliveryTree = commitTree(repo, `${targetSha}^{tree}`, targetSha, rootSha)
  git(repo, 'update-ref', ref, wrongDeliveryTree)
  await rejected(delivery, /净差异树/)
  git(repo, 'tag', '-a', '-m', 'tagged receipt', 'staging-object-test', deliverySha)
  git(repo, 'update-ref', ref, git(repo, 'rev-parse', 'refs/tags/staging-object-test'))
  await rejected(delivery, /凭证对象不是 Git 提交/)
  git(repo, 'update-ref', '-d', ref)
  await rejected(delivery, /缺少准确/)
  git(repo, 'update-ref', ref, deliverySha)
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/wrong-target')
  git(repo, 'update-ref', 'refs/heads/wrong-target', targetSha)
  await rejected(delivery, /目标分支或 HEAD/)
  git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main')
  const tampered = 'group/edit.txt'
  put(repo, tampered, 'wrong worktree content\n')
  const tamperedScene = scene()
  await rejected(delivery, /交付文件/)
  assert.deepEqual(scene(), tamperedScene)
  put(repo, tampered, 'wrong staged content\n')
  git(repo, 'add', '--', tampered)
  put(repo, tampered, 'accepted worker edit\n')
  await rejected(delivery, /暂存区/)
  console.log(`PASS staging receipt ${deliverySha}; B0 dirt, staged and untracked files preserved; missing, wrong source/tree/object, stale target/verifier/B0 and drift rejected`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

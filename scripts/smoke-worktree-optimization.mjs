// Worktree 优化全链路回归校验：
// ① 对象库零检出合并（mergeBranchInto / mergeIntoManagedWorktreeDetached）：干净前进无临时目录、冲突失败不损分支、零提交祖先分支跳过、托管副本对齐
// ② 常见构建生成物排除（__pycache__ / *.pyc / node_modules / dist / build）：不误阻 reclaim(repool) 与就地合并，真实未跟踪源码仍 fail-closed 拦截
// ③ locked=initializing 崩溃残尸清理：宽限期内保留、租约拒绝保留、活任务 owner 保留、有效租约强解锁回收且不删分支
// ④ 已完成集成工作树目录按空闲 TTL 回收 + 保留集成分支 + 按需 allowPoolReuse 秒级重建
// ⑤ 大仓工程化：gitOpTimeoutFor 规模档位、inspectLargeRepoHint 主要目录聚合、稀疏 misses 保留全量池树、evictIdlePoolEntries TTL 逐出、inspectWorktrees 盘点分类
// ⑥ 保留清扫联动：retention.sweepExpiredIssues 级联删单后真实回收工作树；回收被拒时给出结构化原因码
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-worktree-opt-'))
const bundleGit = path.join(temp, 'git.mjs')
const bundleRetention = path.join(temp, 'retention.mjs')

await build({
  entryPoints: [path.join(root, 'src/main/git.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: bundleGit,
  external: ['electron']
})

await build({
  entryPoints: [path.join(root, 'src/main/retention.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: bundleRetention,
  external: ['electron']
})

const gitMod = await import(pathToFileURL(bundleGit).href)
const retentionMod = await import(pathToFileURL(bundleRetention).href)

const {
  createWorktree,
  createWorktreeAtBranch,
  reclaimWorktree,
  pruneWorktrees,
  inspectWorktrees,
  mergeBranchInto,
  mergeIntoManagedWorktree,
  mergeIntoManagedWorktreeDetached,
  shouldKeepTaskWorktree,
  branchExists,
  branchHead,
  evictIdlePoolEntries,
  clearWorktreePool,
  clearWorktreeFileCountCache,
  gitOpTimeoutFor,
  inspectLargeRepoHint,
  isLargeRepo,
  isBranchAncestor,
  worktreePoolEntriesForTest
} = gitMod

function runGit(cwd, args, input) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    ...(input !== undefined ? { input } : {})
  }).trim()
}

function initRepo(name, baseFiles = { 'README.md': 'init\n' }) {
  const repo = path.join(temp, name)
  fs.mkdirSync(repo, { recursive: true })
  runGit(repo, ['init', '-b', 'main'])
  runGit(repo, ['config', 'user.email', 'smoke@agentdeck.local'])
  runGit(repo, ['config', 'user.name', 'Smoke'])
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = path.join(repo, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }
  runGit(repo, ['add', '-A'])
  runGit(repo, ['commit', '-m', 'init'])
  return repo
}

function countMergeDirs(repo) {
  const wtRoot = path.join(repo, '.agentdeck-worktrees')
  if (!fs.existsSync(wtRoot)) return 0
  return fs.readdirSync(wtRoot).filter((n) => n.startsWith('.agentdeck-merge-')).length
}

try {
  // ① 对象库零检出合并 + 冲突 + 祖先分支跳过 + detached 对象库合并对齐
  {
    const repo = initRepo('repo-objdb', { 'src/app.ts': 'export const v = 1\n' })
    const integBranch = 'agentdeck/task-opt1'
    runGit(repo, ['branch', integBranch, 'main'])

    const childA = await createWorktree(repo, 'opt1-a', 'main', 'child-a')
    assert.ok(childA, '① childA worktree created')
    fs.writeFileSync(path.join(childA.path, 'src/a.ts'), 'export const a = 1\n')
    runGit(childA.path, ['add', '-A'])
    runGit(childA.path, ['-c', 'user.email=a@x', '-c', 'user.name=A', 'commit', '-m', 'add a'])
    assert.equal(await isBranchAncestor(repo, childA.branch, integBranch), false, '① childA ahead of integration')

    await reclaimWorktree(childA.path, { deleteBranch: false, expectedOwnerTaskId: 'child-a', expectedGenerationId: childA.metadata.generationId })
    const m1 = await mergeBranchInto(repo, integBranch, childA.branch)
    assert.equal(m1.ok, true, `① mergeBranchInto succeeds without checkout: ${m1.message}`)
    assert.equal(m1.conflict, false)
    assert.equal(countMergeDirs(repo), 0, '① object-DB merge created zero temp worktrees')
    assert.equal(runGit(repo, ['show', `${integBranch}:src/a.ts`]).trim(), 'export const a = 1', '① merged file exists on integration branch')

    // Zero-commit / already-ancestor branch does not advance HEAD
    const headBeforeSame = await branchHead(repo, integBranch)
    const mNoop = await mergeBranchInto(repo, integBranch, childA.branch)
    assert.equal(mNoop.ok, true, '① ancestor branch merge succeeds cleanly')
    assert.equal(await branchHead(repo, integBranch), headBeforeSame, '① already-merged branch skips redundant merge commit')

    // Conflict via object-DB merge
    const childB = await createWorktree(repo, 'opt1-b', 'main', 'child-b')
    fs.writeFileSync(path.join(childB.path, 'src/a.ts'), 'export const a = 999\n')
    runGit(childB.path, ['add', '-A'])
    runGit(childB.path, ['-c', 'user.email=b@x', '-c', 'user.name=B', 'commit', '-m', 'conflict a'])
    await reclaimWorktree(childB.path, { deleteBranch: false, expectedOwnerTaskId: 'child-b', expectedGenerationId: childB.metadata.generationId })
    const mConflict = await mergeBranchInto(repo, integBranch, childB.branch)
    assert.equal(mConflict.ok, false)
    assert.equal(mConflict.conflict, true, '① conflict detected cleanly via merge-tree')
    assert.equal(countMergeDirs(repo), 0, '① conflict also created zero temp worktrees')
    assert.equal(await branchHead(repo, integBranch), headBeforeSame, '① target branch unchanged on conflict')

    // mergeIntoManagedWorktreeDetached via object-DB + realignCleanWorktreeToHead
    const integrated = await createWorktreeAtBranch(repo, 'task-opt1-integrated', integBranch, 'leader-opt1')
    assert.ok(integrated, '① managed integrated worktree created')
    const childC = await createWorktree(repo, 'opt1-c', 'main', 'child-c')
    fs.writeFileSync(path.join(childC.path, 'src/c.ts'), 'export const c = 3\n')
    runGit(childC.path, ['add', '-A'])
    runGit(childC.path, ['-c', 'user.email=c@x', '-c', 'user.name=C', 'commit', '-m', 'add c'])
    await reclaimWorktree(childC.path, { deleteBranch: false, expectedOwnerTaskId: 'child-c', expectedGenerationId: childC.metadata.generationId })
    const mDetached = await mergeIntoManagedWorktreeDetached(integrated.path, childC.branch, 'leader-opt1')
    assert.equal(mDetached.ok, true, `① mergeIntoManagedWorktreeDetached succeeds via object-DB: ${mDetached.message}`)
    assert.equal(countMergeDirs(repo), 0, '① detached object-DB merge created zero temp worktrees')
    assert.equal(fs.readFileSync(path.join(integrated.path, 'src/c.ts'), 'utf8').trim(), 'export const c = 3', '① managed copy realigned to new HEAD')
    await clearWorktreePool()
    console.log('PASS ① object-DB merge & detached realignment')
  }

  // ② 常见生成物忽略（reclaim repool / in-place merge），真实未跟踪文件仍 fail-closed 拦截
  {
    const repo = initRepo('repo-artifacts')
    const wt = await createWorktree(repo, 'art-1', 'main', 'task-art-1')
    assert.ok(wt)
    fs.mkdirSync(path.join(wt.path, 'pkg/__pycache__'), { recursive: true })
    fs.writeFileSync(path.join(wt.path, 'pkg/__pycache__/mod.cpython-311.pyc'), 'bytecode')
    fs.mkdirSync(path.join(wt.path, 'node_modules/foo'), { recursive: true })
    fs.writeFileSync(path.join(wt.path, 'node_modules/foo/index.js'), 'x')
    fs.mkdirSync(path.join(wt.path, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(wt.path, 'dist/bundle.js'), 'y')
    fs.mkdirSync(path.join(wt.path, 'build'), { recursive: true })
    fs.writeFileSync(path.join(wt.path, 'build/app.exe'), 'z')

    const repooled = await reclaimWorktree(wt.path, {
      repool: true,
      expectedOwnerTaskId: 'task-art-1',
      expectedGenerationId: wt.metadata.generationId
    })
    assert.equal(repooled.ok, true, `② artifacts do not block repool: ${repooled.reason}`)
    assert.equal(repooled.status, 'pooled')

    // Real untracked source file still blocks fail-closed
    const wt2 = await createWorktree(repo, 'art-2', 'main', 'task-art-2')
    assert.ok(wt2)
    fs.mkdirSync(path.join(wt2.path, 'dist'), { recursive: true })
    fs.writeFileSync(path.join(wt2.path, 'dist/out.js'), 'ok')
    // Also check mergeIntoManagedWorktree passes when only artifacts exist
    const childSrc = await createWorktree(repo, 'art-src', 'main', 'task-art-src')
    fs.writeFileSync(path.join(childSrc.path, 'feature.txt'), 'feat\n')
    runGit(childSrc.path, ['add', '-A'])
    runGit(childSrc.path, ['-c', 'user.email=s@x', '-c', 'user.name=S', 'commit', '-m', 'feat'])
    const inPlaceOk = await mergeIntoManagedWorktree(wt2.path, childSrc.branch, 'task-art-2')
    assert.equal(inPlaceOk.ok, true, `② artifacts do not block mergeIntoManagedWorktree: ${inPlaceOk.message}`)

    fs.writeFileSync(path.join(wt2.path, 'notes.txt'), 'uncommitted user/worker file\n')
    const retained = await reclaimWorktree(wt2.path, {
      repool: true,
      expectedOwnerTaskId: 'task-art-2',
      expectedGenerationId: wt2.metadata.generationId
    })
    assert.equal(retained.ok, false)
    assert.equal(retained.status, 'retained', '② real untracked file still retained fail-closed')
    const inPlaceRefused = await mergeIntoManagedWorktree(wt2.path, childSrc.branch, 'task-art-2')
    assert.equal(inPlaceRefused.ok, false, '② real untracked file still blocks mergeIntoManagedWorktree')

    await clearWorktreePool()
    console.log('PASS ② build artifacts ignored without weakening real dirty protection')
  }

  // ③ locked=initializing 崩溃残尸回收（宽限期 / 租约 / keepTask 守卫 + 强解锁 + 保分支）
  {
    const repo = initRepo('repo-init-corpse')
    const corpseBranch = 'agentdeck/corpse-keep-branch'
    runGit(repo, ['branch', corpseBranch, 'main'])
    const corpseName = 't-initcorpse-1'
    const corpsePath = path.join(repo, '.agentdeck-worktrees', corpseName)
    fs.mkdirSync(path.dirname(corpsePath), { recursive: true })
    runGit(repo, ['worktree', 'add', corpsePath, corpseBranch])
    // Transform into locked=initializing corpse without sidecar or generation marker
    const gitCommon = path.resolve(repo, runGit(repo, ['rev-parse', '--git-common-dir']))
    const regDir = path.join(gitCommon, 'worktrees', corpseName)
    const lockedFile = path.join(regDir, 'locked')
    fs.writeFileSync(lockedFile, 'initializing\n', 'utf8')
    const genFile = path.join(regDir, 'agentdeck-generation')
    if (fs.existsSync(genFile)) fs.rmSync(genFile, { force: true })

    // 1. Within grace window -> retained
    const recentSweep = await pruneWorktrees(repo, () => false, {
      maxAgeMs: 0,
      initializingCorpseMinAgeMs: 60_000,
      now: Date.now(),
      claimWorktree: () => ({ release() {} })
    })
    assert.ok(recentSweep.retained.some((r) => r.name === corpseName && /grace window/i.test(r.reason)), '③ recent initializing corpse retained within grace window')
    assert.ok(fs.existsSync(corpsePath))

    // Backdate locked file mtime
    const oldTime = new Date(Date.now() - 10 * 60_000)
    fs.utimesSync(lockedFile, oldTime, oldTime)

    // 2. Lease denied -> retained
    const noLeaseSweep = await pruneWorktrees(repo, () => false, {
      maxAgeMs: 0,
      initializingCorpseMinAgeMs: 5 * 60_000,
      now: Date.now(),
      claimWorktree: () => undefined
    })
    assert.ok(noLeaseSweep.retained.some((r) => r.name === corpseName && /ownership/i.test(r.reason)), '③ lease denied retains corpse')

    // 3. Active task -> retained
    const keptSweep = await pruneWorktrees(repo, (id) => id === corpseName, {
      maxAgeMs: 0,
      initializingCorpseMinAgeMs: 5 * 60_000,
      now: Date.now(),
      claimWorktree: () => ({ release() {} })
    })
    assert.ok(keptSweep.retained.some((r) => r.name === corpseName && /active task/i.test(r.reason)), '③ active task check retains corpse')

    // 4. Inspect classifies aged corpse as 'corpse' & reclaimable: true
    const inspected = await inspectWorktrees(repo, [], { maxAgeMs: 0, initializingCorpseMinAgeMs: 5 * 60_000 })
    const item = inspected.find((i) => i.name === corpseName)
    assert.ok(item && item.kind === 'corpse' && item.reclaimable === true, '③ inspectWorktrees marks aged locked=initializing as reclaimable corpse')

    // 5. Valid lease -> unlocked & removed, branch preserved!
    const cleanSweep = await pruneWorktrees(repo, () => false, {
      maxAgeMs: 0,
      initializingCorpseMinAgeMs: 5 * 60_000,
      now: Date.now(),
      claimWorktree: (_owner, merge) => {
        assert.equal(merge, true, '③ corpse cleanup requests repo-wide merge lease')
        return { release() {} }
      }
    })
    assert.ok(cleanSweep.removed.includes(corpseName), `③ aged corpse removed cleanly: ${JSON.stringify(cleanSweep)}`)
    assert.equal(fs.existsSync(corpsePath), false, '③ corpse directory removed from disk')
    assert.equal(fs.existsSync(regDir), false, '③ git worktree registration cleaned')
    assert.equal(await branchExists(repo, corpseBranch), true, '③ corpse cleanup NEVER deletes branch')
    console.log('PASS ③ locked=initializing corpse reclamation with 6 safety guards')
  }

  // ④ 空闲集成目录按 TTL 回收 + 保留分支 + follow-up 按需 allowPoolReuse 重建
  {
    const repo = initRepo('repo-integrated-ttl')
    const integBranch = 'agentdeck/task-leader1'
    runGit(repo, ['branch', integBranch, 'main'])
    const integTree = await createWorktreeAtBranch(repo, 'task-leader1-integrated', integBranch, 'leader1')
    assert.ok(integTree)
    const idleTime = Date.now() - 48 * 60 * 60 * 1000
    const leaderTask = {
      id: 'leader1',
      status: 'done',
      workdir: integTree.path,
      endedAt: idleTime,
      createdAt: idleTime - 60_000,
      integration: { branch: integBranch },
      worktree: integTree.metadata
    }

    assert.equal(shouldKeepTaskWorktree([leaderTask], repo, 'leader1', integTree.metadata), true, '④ default call preserves done leader integration dir')
    assert.equal(shouldKeepTaskWorktree([leaderTask], repo, 'leader1', integTree.metadata, { maxIntegratedIdleMs: 24 * 60 * 60 * 1000 }), false, '④ expired integrated dir is reclaimable when maxIntegratedIdleMs exceeded')

    const swept = await pruneWorktrees(
      repo,
      (owner, wt) => shouldKeepTaskWorktree([leaderTask], repo, owner, wt, { maxIntegratedIdleMs: 24 * 60 * 60 * 1000 }),
      { maxAgeMs: 0, claimWorktree: () => ({ release() {} }) }
    )
    assert.ok(swept.removed.includes('task-leader1-integrated'), '④ idle integrated dir reclaimed')
    assert.equal(await branchExists(repo, integBranch), true, '④ integration branch preserved after directory sweep')

    // Put a clean worker tree into pool, then rebuild integrated dir with allowPoolReuse
    const warmChild = await createWorktree(repo, 'warm-for-integ', 'main', 'child-warm')
    assert.ok(warmChild)
    const repooled = await reclaimWorktree(warmChild.path, { repool: true, expectedOwnerTaskId: 'child-warm', expectedGenerationId: warmChild.metadata.generationId })
    assert.equal(repooled.status, 'pooled')

    const rebuilt = await createWorktreeAtBranch(repo, 'task-leader1-integrated', integBranch, 'leader1', { allowPoolReuse: true })
    assert.ok(rebuilt, '④ follow-up rebuild succeeds')
    assert.equal(rebuilt.pooled, true, '④ createWorktreeAtBranch(allowPoolReuse: true) reuses warm pool tree')
    assert.equal(rebuilt.branch, integBranch)
    await clearWorktreePool()
    console.log('PASS ④ idle integrated dir sweep + on-demand pool-reused rebuild')
  }

  // ⑤ 大仓超时档位 / hint / 稀疏保池 / pool idle TTL
  {
    assert.equal(gitOpTimeoutFor(0, 'remove'), 60_000)
    assert.ok(gitOpTimeoutFor(80_000, 'remove') >= 420_000, '⑤ large-repo remove timeout scales with repo size')
    assert.ok(gitOpTimeoutFor(500, 'remove', 80 * 1024 ** 3) >= 860_000, '⑤ large byte-size repo remove timeout scales with GiB')
    assert.ok(gitOpTimeoutFor(500, 'merge', 80 * 1024 ** 3) >= 460_000, '⑤ large byte-size repo merge timeout scales with GiB')
    assert.ok(gitOpTimeoutFor(80_000, 'status') > 30_000)

    const bigRepo = initRepo('repo-large-hint')
    clearWorktreeFileCountCache()
    const emptyBlob = runGit(bigRepo, ['hash-object', '-w', '--stdin'], '')
    let indexInput = ''
    for (let i = 0; i < 10_050; i++) {
      const dir = i < 7000 ? 'client/Assets/Art' : 'server/src'
      indexInput += `100644 ${emptyBlob}\t${dir}/f_${i}.txt\n`
    }
    runGit(bigRepo, ['update-index', '--index-info'], indexInput)
    assert.equal(await isLargeRepo(bigRepo), true, '⑤ >=10k tracked files triggers isLargeRepo')
    const hint = await inspectLargeRepoHint(bigRepo)
    assert.ok(hint && hint.fileCount >= 10_050 && hint.topDirs.length > 0, `⑤ inspectLargeRepoHint reports fileCount and topDirs: ${JSON.stringify(hint)}`)
    assert.ok(typeof hint.totalBytes === 'number' && hint.totalBytes > 0, `⑤ inspectLargeRepoHint captures HEAD totalBytes: ${JSON.stringify(hint)}`)

    // Sparse miss preserves warm full tree in pool; TTL evicts expired pool entry
    const smallRepo = initRepo('repo-pool-ttl', { 'src/a.ts': '1\n', 'docs/b.md': '2\n' })
    const fullWarm = await createWorktree(smallRepo, 'full-warm', 'main', 'w-full')
    assert.ok(fullWarm)
    const repooled = await reclaimWorktree(fullWarm.path, { repool: true, expectedOwnerTaskId: 'w-full', expectedGenerationId: fullWarm.metadata.generationId })
    assert.equal(repooled.status, 'pooled')

    const sparseChild = await createWorktree(smallRepo, 'sparse-miss', 'main', 'w-sparse', undefined, { sparseDirs: ['src'] })
    assert.ok(sparseChild && !sparseChild.pooled)
    assert.equal(worktreePoolEntriesForTest(smallRepo).length, 1, '⑤ sparse fallback leaves warm full tree preserved in pool!')

    const notYetEvicted = await evictIdlePoolEntries(60 * 60 * 1000, 60 * 60 * 1000, Date.now() + 10_000)
    assert.equal(notYetEvicted.evicted.length, 0, '⑤ pool entry kept before TTL')
    const evicted = await evictIdlePoolEntries(60 * 60 * 1000, 60 * 60 * 1000, Date.now() + 2 * 60 * 60 * 1000)
    assert.equal(evicted.evicted.length, 1, '⑤ expired pool entry evicted by TTL')
    assert.equal(worktreePoolEntriesForTest(smallRepo).length, 0)
    console.log('PASS ⑤ large-repo thresholds, topDirs hint, sparse pool preservation, and pool idle TTL')
  }

  // ⑥ 回收原因码 + 保留清扫真实回收工作树
  {
    const oldTs = Date.now() - 40 * 86_400_000
    const repo = initRepo('repo-retention')
    const tree = await gitMod.createWorktree(repo, 't-ret-1', 'main', 't-ret-1')
    const reclaim = (options) => gitMod.reclaimWorktree(tree.path, { repool: true, ...options })
    assert.equal((await reclaim({ expectedOwnerTaskId: 'other' })).code, 'owner-changed', '⑥ 归属已转移')
    assert.equal((await reclaim({ expectedOwnerTaskId: 't-ret-1', expectedGenerationId: 'stale' })).code, 'identity-mismatch', '⑥ 世代不符')
    fs.writeFileSync(path.join(tree.path, 'draft.txt'), 'draft')
    const dirty = await reclaim({ expectedOwnerTaskId: 't-ret-1' })
    assert.ok(!dirty.ok && dirty.code === undefined, '⑥ 有未提交改动不是归属问题')
    fs.rmSync(path.join(tree.path, 'draft.txt'))
    const marker = path.join(runGit(tree.path, ['rev-parse', '--absolute-git-dir']), 'agentdeck-generation')
    const generation = fs.readFileSync(marker, 'utf8')
    fs.writeFileSync(marker, 'replaced')
    assert.equal((await reclaim({ expectedOwnerTaskId: 't-ret-1' })).code, 'identity-mismatch', '⑥ 磁盘上的世代标记已被替换')
    fs.writeFileSync(marker, generation)
    const drifting = await gitMod.createWorktree(repo, 't-ret-drift', 'main', 't-ret-drift')
    const drifted = await gitMod.reclaimWorktree(drifting.path, { deleteBranch: true, expectedOwnerTaskId: 't-ret-drift', expectedBranchTipSha: '1'.repeat(40) })
    assert.equal(drifted.code, 'branch-drifted', '⑥ 分支偏离预期基线')
    const expiredTask = {
      id: 't-ret-1',
      issueId: 'iss_ret_1',
      status: 'done',
      workdir: tree.path,
      createdAt: oldTs,
      endedAt: oldTs,
      worktree: tree.metadata
    }
    const expiredIssue = { id: 'iss_ret_1', taskId: 't-ret-1', updatedAt: oldTs }
    const releasedSessions = []
    let taskDeleted = false
    const deps = {
      store: { list: () => (taskDeleted ? [] : [expiredTask]) },
      issueStore: {
        sync: () => {},
        list: () => (taskDeleted ? [] : [expiredIssue]),
        get: (id) => (!taskDeleted && id === expiredIssue.id ? expiredIssue : undefined),
        runs: () => [],
        comments: () => [],
        deleteIssue: () => { taskDeleted = true; return true }
      },
      taskService: {
        taskCascade: (ids) => (ids.includes(expiredTask.id) && !taskDeleted ? [expiredTask] : []),
        deleteTerminalCascade: async (ids) => ids
      },
      activeGoalIssueIds: () => new Set(),
      activeMeetingIssueIds: () => new Set(),
      forget: () => {},
      eventLog: { append: () => {} }
    }
    deps.cleanup = { store: deps.store, issueStore: deps.issueStore, runner: { releaseWorktreeSessions: async (workdir) => { releasedSessions.push(workdir); return true } } }
    const rep = await retentionMod.sweepExpiredIssues(deps, 30)
    assert.equal(rep.deletedTasks, 1)
    assert.deepEqual(releasedSessions, [tree.path], '⑥ 回收前先释放会话，且只回收一次')
    assert.ok(!fs.existsSync(tree.path) && !(await gitMod.branchExists(repo, tree.branch)), '⑥ 过期任务的工作树与分支都已清掉')
    console.log('PASS ⑥ retention sweep triggers worktree reclaim')
  }
  // ⑦ 陈旧孤立 .metadata/*.json 忽略/回收 + 残留注册安全不变量 + dismissed 集成不钉树
  {
    const repo = initRepo('repo-stale-metadata')
    const mainSha = runGit(repo, ['rev-parse', 'main'])
    const wtRoot = path.join(repo, '.agentdeck-worktrees')
    const metaRoot = path.join(wtRoot, '.metadata')
    fs.mkdirSync(metaRoot, { recursive: true })

    const staleCases = [
      { name: 'stale_active_c1', branch: 'agentdeck/stale_active_c1', cleanupStatus: 'active' },
      { name: 'stale_retained_c1', branch: 'agentdeck/stale_retained_c1', cleanupStatus: 'retained' }
    ]
    for (const item of staleCases) {
      runGit(repo, ['branch', item.branch, 'main'])
      fs.writeFileSync(path.join(metaRoot, `${item.name}.json`), JSON.stringify({
        ownerTaskId: `${item.name}_owner`,
        generationId: `gen-${item.name}`,
        repoDir: repo,
        path: path.join(wtRoot, item.name),
        branch: item.branch,
        baseSha: mainSha,
        createdAt: Date.now(),
        cleanupStatus: item.cleanupStatus
      }))
    }
    const corruptName = 'stale_corrupt_c1'
    const corruptBranch = 'agentdeck/stale_corrupt_c1'
    runGit(repo, ['branch', corruptBranch, 'main'])
    const corruptFile = path.join(metaRoot, `${corruptName}.json`)
    fs.writeFileSync(corruptFile, '{ this is not valid json')
    const allStaleNames = [...staleCases.map((item) => item.name), corruptName]

    // 只读巡检（默认 recycleStaleMetadata=false）：目录与注册都不存在的侧车一律忽略，不产出幽灵条目
    const ignored = await inspectWorktrees(repo, [])
    for (const name of allStaleNames) {
      assert.equal(ignored.some((item) => item.name === name), false, `⑦ stale isolated metadata ${name} is ignored by read-only inspect`)
    }
    for (const name of allStaleNames) {
      assert.equal(fs.existsSync(path.join(metaRoot, `${name}.json`)), true, `⑦ read-only inspect keeps stale sidecar ${name}.json`)
    }

    // 打开 recycleStaleMetadata：物理回收侧车文件本身，且绝不删除同名本地分支（I16）
    const recycled = await inspectWorktrees(repo, [], { maxAgeMs: 0, recycleStaleMetadata: true })
    for (const name of allStaleNames) {
      assert.equal(recycled.some((item) => item.name === name), false, `⑦ recycled stale metadata ${name} stays hidden from inspect items`)
      assert.equal(fs.existsSync(path.join(metaRoot, `${name}.json`)), false, `⑦ recycleStaleMetadata removes stale sidecar ${name}.json`)
    }
    for (const branch of [...staleCases.map((item) => item.branch), corruptBranch]) {
      assert.equal(await branchExists(repo, branch), true, `⑦ recycling stale metadata never deletes local branch ${branch}`)
    }

    // 活跃任务持有者的孤立侧车绝不回收（running / queued / gitOperation）
    const activeName = 'stale_owner_running_c1'
    const activeBranch = 'agentdeck/stale_owner_running_c1'
    runGit(repo, ['branch', activeBranch, 'main'])
    fs.writeFileSync(path.join(metaRoot, `${activeName}.json`), JSON.stringify({
      ownerTaskId: 'task_running_owner',
      generationId: 'gen-active-owner',
      repoDir: repo,
      path: path.join(wtRoot, activeName),
      branch: activeBranch,
      baseSha: mainSha,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    }))
    await inspectWorktrees(repo, [{ id: 'task_running_owner', status: 'running' }], { maxAgeMs: 0, recycleStaleMetadata: true })
    assert.equal(fs.existsSync(path.join(metaRoot, `${activeName}.json`)), true, '⑦ stale sidecar owned by a running task is protected from recycling')

    // 目录消失但 .git/worktrees 注册残留：绝不忽略/回收，仍上报 failed + reclaimable:false（无论分支是否还在）
    const residual = await createWorktree(repo, 'stale_reg_residual_c1', 'main', 'residual_owner')
    assert.ok(residual, '⑦ residual registration fixture worktree created')
    const residualMetaFile = path.join(metaRoot, 'stale_reg_residual_c1.json')
    fs.rmSync(residual.path, { recursive: true, force: true })
    const residualWithBranch = await inspectWorktrees(repo, [], { maxAgeMs: 0, recycleStaleMetadata: true })
    const residualItem = residualWithBranch.find((item) => item.name === 'stale_reg_residual_c1')
    assert.ok(residualItem, '⑦ residual Git registration is never ignored')
    assert.equal(residualItem.kind, 'failed', '⑦ residual Git registration reports kind failed')
    assert.equal(residualItem.reclaimable, false, '⑦ residual Git registration is not reclaimable')
    assert.equal(fs.existsSync(residualMetaFile), true, '⑦ residual registration sidecar is not recycled')
    runGit(repo, ['update-ref', '-d', `refs/heads/${residual.branch}`])
    const residualNoBranch = await inspectWorktrees(repo, [], { maxAgeMs: 0, recycleStaleMetadata: true })
    const residualItemNoBranch = residualNoBranch.find((item) => item.name === 'stale_reg_residual_c1')
    assert.ok(residualItemNoBranch && residualItemNoBranch.kind === 'failed' && residualItemNoBranch.reclaimable === false,
      '⑦ residual Git registration still reports failed without branch')

    // shouldKeepTaskWorktree 对 integration.mode === 'dismissed' 的终态任务不再钉住集成 worktree
    const integBranch = 'agentdeck/task-dismissed'
    runGit(repo, ['branch', integBranch, 'main'])
    const dismissedWt = {
      ownerTaskId: 'task_dismissed',
      generationId: 'gen-dismissed',
      repoDir: repo,
      path: path.join(wtRoot, 'task-dismissed-integrated'),
      branch: integBranch,
      baseSha: mainSha,
      createdAt: Date.now(),
      cleanupStatus: 'active'
    }
    const now = Date.now()
    const dismissedTask = {
      id: 'task_dismissed',
      status: 'done',
      workdir: dismissedWt.path,
      createdAt: now - 1000,
      endedAt: now - 1000,
      integration: { branch: integBranch, mode: 'dismissed' },
      worktree: dismissedWt
    }
    assert.equal(shouldKeepTaskWorktree([dismissedTask], repo, 'task_dismissed', dismissedWt), false,
      '⑦ shouldKeepTaskWorktree releases a dismissed terminal integration worktree')
    const keptTask = { ...dismissedTask, integration: { branch: integBranch, mode: 'integration_branch' } }
    assert.equal(shouldKeepTaskWorktree([keptTask], repo, 'task_dismissed', dismissedWt), true,
      '⑦ non-dismissed integration still keeps its worktree by default')
    console.log('PASS ⑦ stale isolated metadata ignore/recycle, residual registration invariant, dismissed integration release')
  }

  // ⑧ 复用池分支占用防御：preflight 零消耗 + 并发抢占最多损失当前一棵热树且跳过注定失败的冷建
  {
    const repo = initRepo('repo-pool-occupied-defense')
    clearWorktreePool()
    const warm1 = await createWorktree(repo, 'warm-occ-1', 'main', 'child-occ-1')
    const warm2 = await createWorktree(repo, 'warm-occ-2', 'main', 'child-occ-2')
    assert.ok(warm1 && warm2)
    assert.equal((await reclaimWorktree(warm1.path, { repool: true, expectedOwnerTaskId: 'child-occ-1', expectedGenerationId: warm1.metadata.generationId })).status, 'pooled')
    assert.equal((await reclaimWorktree(warm2.path, { repool: true, expectedOwnerTaskId: 'child-occ-2', expectedGenerationId: warm2.metadata.generationId })).status, 'pooled')
    const poolBefore = [...worktreePoolEntriesForTest(repo)].sort()
    assert.equal(poolBefore.length, 2, '⑧a two warm pool entries prepared')

    // ⑧a. preflight 拦下已被主仓库检出的 main：两棵热树路径与磁盘目录均完好，监测以 failed（非 aborted）收口
    const monitorEventsA = []
    const occMain = await createWorktreeAtBranch(repo, 'task-occ-main-integrated', 'main', 'leader-occ-main', {
      allowPoolReuse: true,
      monitor: {
        targetId: 'task-occ-main-integrated',
        targetLabel: '按需集成工作树 main',
        onMonitorEvent: (ev) => monitorEventsA.push(ev)
      }
    })
    assert.equal(occMain, null, '⑧a already-checked-out branch returns null')
    assert.deepEqual([...worktreePoolEntriesForTest(repo)].sort(), poolBefore, '⑧a preflight preserves all warm pool entries')
    assert.equal(fs.existsSync(warm1.path) && fs.existsSync(warm2.path), true, '⑧a preflight leaves both warm pool dirs intact on disk')
    const endedA = monitorEventsA.filter((e) => e.data?.phase === 'ended')
    assert.equal(endedA.length, 1, '⑧a emits single terminal monitor event')
    assert.equal(endedA[0].data?.targetOutcome, 'failed', '⑧a reports branch occupancy as failed (never aborted)')

    // ⑧b. 模拟并发抢占（preflight 后、git switch 前被外部 worktree 抢先检出）：最多逐出当前一棵，其余池条目不动，且跳过冷建 worktree add
    const raceBranch = 'agentdeck/task-race-occ'
    runGit(repo, ['branch', raceBranch, 'main'])
    const racerPath = path.join(temp, 'racer-checkout')
    let racedOnce = false
    let coldAddAttempted = false
    const raceBundle = path.join(temp, 'git-race.mjs')
    await build({
      entryPoints: [path.join(root, 'src/main/git.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile: raceBundle,
      external: ['electron', 'node:child_process'],
      plugins: [{
        name: 'race-cp-shim',
        setup(b) {
          b.onResolve({ filter: /^(node:)?child_process$/ }, (args) => {
            if (args.namespace === 'shim') return { path: 'node:child_process', external: true }
            return { path: 'race-cp-shim', namespace: 'shim' }
          })
          b.onLoad({ filter: /.*/, namespace: 'shim' }, () => ({
            contents: `
              import * as real from 'node:child_process';
              export const execFileSync = real.execFileSync;
              export const spawnSync = real.spawnSync;
              export function execFile(cmd, args, opts, cb) {
                const hook = globalThis.__agentdeckPoolRaceHook;
                const res = hook ? hook(cmd, args, opts) : undefined;
                const wrappedCb = (typeof cb === 'function' && res && typeof res.after === 'function')
                  ? (err, stdout, stderr) => { res.after(err, stdout, stderr); cb(err, stdout, stderr); }
                  : cb;
                if (res && Array.isArray(res.args)) {
                  return real.execFile(res.cmd ?? cmd, res.args, res.opts ?? opts, wrappedCb);
                }
                return real.execFile(cmd, args, opts, wrappedCb);
              }
              export function spawn(cmd, args, opts) {
                const hook = globalThis.__agentdeckPoolRaceHook;
                if (hook) {
                  const override = hook(cmd, args, opts);
                  if (override && Array.isArray(override.args)) {
                    return real.spawn(override.cmd ?? cmd, override.args, override.opts ?? opts);
                  }
                }
                return real.spawn(cmd, args, opts);
              }
            `,
            loader: 'js'
          }))
        }
      }]
    })
    const raceGit = await import(pathToFileURL(raceBundle).href)
    const rWarm1 = await raceGit.createWorktree(repo, 'race-warm-1', 'main', 'race-c1')
    const rWarm2 = await raceGit.createWorktree(repo, 'race-warm-2', 'main', 'race-c2')
    assert.ok(rWarm1 && rWarm2)
    assert.equal((await raceGit.reclaimWorktree(rWarm1.path, { repool: true, expectedOwnerTaskId: 'race-c1', expectedGenerationId: rWarm1.metadata.generationId })).status, 'pooled')
    assert.equal((await raceGit.reclaimWorktree(rWarm2.path, { repool: true, expectedOwnerTaskId: 'race-c2', expectedGenerationId: rWarm2.metadata.generationId })).status, 'pooled')
    assert.equal(raceGit.worktreePoolEntriesForTest(repo).length, 2, '⑧b race repo has 2 warm pool entries')

    const monitorEventsB = []
    const stagesB = []
    globalThis.__agentdeckPoolRaceHook = (cmd, args) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      if (!racedOnce && args.includes('switch') && args.includes(raceBranch)) {
        racedOnce = true
        runGit(repo, ['worktree', 'add', racerPath, raceBranch])
      }
      if (args.includes('worktree') && args.includes('add') && args.includes(raceBranch)) {
        coldAddAttempted = true
      }
    }
    try {
      const raced = await raceGit.createWorktreeAtBranch(repo, 'task-race-occ-integrated', raceBranch, 'leader-race', {
        allowPoolReuse: true,
        monitor: {
          targetId: 'task-race-occ-integrated',
          targetLabel: `按需集成工作树 ${raceBranch}`,
          onMonitorEvent: (ev, meta) => monitorEventsB.push({ ...ev, meta }),
          onStage: (u) => stagesB.push(u)
        }
      })
      assert.equal(raced, null, '⑧b raced checkout returns null')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(racedOnce, true, '⑧b race hook fired before git switch')
    assert.equal(coldAddAttempted, false, '⑧b skips doomed cold git worktree add after occupied detection')
    const remainingPool = raceGit.worktreePoolEntriesForTest(repo)
    assert.equal(remainingPool.length, 1, `⑧b at most 1 warm entry evicted on race (remaining=${remainingPool.length})`)
    assert.equal(fs.existsSync(remainingPool[0]), true, '⑧b surviving warm pool tree directory stays intact on disk')
    const endedB = monitorEventsB.filter((e) => e.data?.phase === 'ended')
    assert.equal(endedB.length, 1 && endedB[0]?.data?.targetOutcome === 'failed' ? 1 : 0, '⑧b race ends with failed (never aborted)')
    const stage4B = stagesB.find((u) => u.stage === 'cleanup-verification')
    assert.ok(
      stage4B && stage4B.cleanup?.cleaned === true && stage4B.cleanup?.ownership === 'owned' && Array.isArray(stage4B.cleanup?.residue) && stage4B.cleanup.residue.length === 0,
      `⑧b stage-4 cleanup-verification reports owned clean zero-residue (got ${JSON.stringify(stage4B?.cleanup)})`
    )

    // ⑧c. detached rebase 占用（无视非英文 locale）：isBranchCheckedOut 识别 rebase-merge/head-name，零损耗保护复用池
    const rebaseBranch = 'agentdeck/task-rebase-occ'
    runGit(repo, ['branch', rebaseBranch, 'main'])
    const detachedWtPath = path.join(temp, 'detached-rebase-wt')
    runGit(repo, ['worktree', 'add', '--detach', detachedWtPath, 'main'])
    const dotGitRaw = fs.readFileSync(path.join(detachedWtPath, '.git'), 'utf8')
    const detachedGitDir = path.resolve(detachedWtPath, /^gitdir:\s*(.+)$/m.exec(dotGitRaw)[1].trim())
    fs.mkdirSync(path.join(detachedGitDir, 'rebase-merge'), { recursive: true })
    fs.writeFileSync(path.join(detachedGitDir, 'rebase-merge', 'head-name'), `refs/heads/${rebaseBranch}\n`)
    const poolBeforeRebase = [...raceGit.worktreePoolEntriesForTest(repo)].sort()
    const rebaseOcc = await raceGit.createWorktreeAtBranch(repo, 'task-rebase-occ-integrated', rebaseBranch, 'leader-rebase', { allowPoolReuse: true })
    assert.equal(rebaseOcc, null, '⑧c detached rebase branch occupancy returns null')
    assert.deepEqual([...raceGit.worktreePoolEntriesForTest(repo)].sort(), poolBeforeRebase, '⑧c detached rebase occupancy leaves warm pool untouched')

    // ⑧d. reopenWorktreeForBranch Path 1 在最后一次 probeCurrentBranch（HEAD 探测）期间原地 G1 -> detached G2 换代：
    //     零 await 同步磁盘终检必须在 git clean 前截断，禁止清理 G2 未跟踪文件且不覆写 G2 侧车
    const reopenBranch = 'agentdeck/child-reopen-toctou'
    const reopenWt = await raceGit.createWorktree(repo, 'reopen-toctou-wt', 'main', 'child-toctou')
    assert.ok(reopenWt)
    assert.equal((await raceGit.reclaimWorktree(reopenWt.path, { repool: true, expectedOwnerTaskId: 'child-toctou', expectedGenerationId: reopenWt.metadata.generationId })).status, 'pooled')
    runGit(repo, ['branch', reopenBranch, 'main'])
    let cleanSpawnedOnG2 = false
    let swappedToG2 = false
    let sparseSeen = false
    const g2MarkerFile = path.join(reopenWt.path, 'g2-untracked.txt')
    const reopenDotGit = fs.readFileSync(path.join(reopenWt.path, '.git'), 'utf8')
    const reopenGitDir = path.resolve(reopenWt.path, /^gitdir:\s*(.+)$/m.exec(reopenDotGit)[1].trim())
    const targetCwdOf = (args, opts) => opts?.cwd || (Array.isArray(args) && args[0] === '-C' ? args[1] : undefined)
    globalThis.__agentdeckPoolRaceHook = (cmd, args, opts) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      const cwd = targetCwdOf(args, opts)
      if (args.includes('config') && args.includes('core.sparseCheckout')) {
        sparseSeen = true
      }
      // 在稀疏检查之后、最后一次 verifyPoolEntryForAcquisition 内部 probeCurrentBranch（rev-parse --abbrev-ref HEAD）
      // 成功读到 detached HEAD 之后、结果返回调用方之前注入 G1 -> detached G2 换代，确保只有零 await 同步终检能拦截
      if (sparseSeen && !swappedToG2 && args.includes('rev-parse') && args.includes('--abbrev-ref') && cwd && path.resolve(cwd) === path.resolve(reopenWt.path)) {
        return {
          after: (err, stdout) => {
            assert.equal(!err && String(stdout).trim() === 'HEAD', true, '⑧d async probeCurrentBranch must observe detached HEAD before late swap')
            swappedToG2 = true
            fs.writeFileSync(path.join(reopenGitDir, 'agentdeck-generation'), 'gen-external-g2\n')
            fs.writeFileSync(g2MarkerFile, 'external untracked data\n')
          }
        }
      }
      if (args.includes('clean') && cwd && path.resolve(cwd) === path.resolve(reopenWt.path)) {
        cleanSpawnedOnG2 = true
      }
    }
    let reopenedD
    try {
      reopenedD = await raceGit.reopenWorktreeForBranch(repo, reopenWt.path, reopenBranch, runGit(repo, ['rev-parse', 'HEAD']), 'child-toctou')
      assert.equal(reopenedD.ok, false, '⑧d Path 1 late probeCurrentBranch G1->detached G2 swap fails closed')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(swappedToG2, true, '⑧d generation swap fired after final probeCurrentBranch succeeded')
    assert.equal(String(reopenedD?.reason ?? '').includes('磁盘代际已变更'), true, `⑧d must be caught by sync disk check (got ${reopenedD?.reason})`)
    assert.equal(cleanSpawnedOnG2, false, '⑧d Path 1 MUST NOT run git clean after late generation swap G1->detached G2')
    assert.equal(fs.readFileSync(g2MarkerFile, 'utf8'), 'external untracked data\n', '⑧d external G2 untracked file preserved')

    // ⑧d2. 同步终检严格校验 commondir 实盘存在与 detached HEAD 合法 OID 格式：
    //      在异步 probeCurrentBranch 成功读到 HEAD 返回调用方之前注入损坏（异步检验已放行），确保仅同步终检阻断 git clean
    for (const variant of ['missing-commondir', 'malformed-head']) {
      const vBranch = `agentdeck/child-reopen-${variant}`
      const vWt = await raceGit.createWorktree(repo, `reopen-${variant}-wt`, 'main', `child-${variant}`)
      assert.ok(vWt)
      assert.equal((await raceGit.reclaimWorktree(vWt.path, { repool: true, expectedOwnerTaskId: `child-${variant}`, expectedGenerationId: vWt.metadata.generationId })).status, 'pooled')
      runGit(repo, ['branch', vBranch, 'main'])
      const vDotGit = fs.readFileSync(path.join(vWt.path, '.git'), 'utf8')
      const vGitDir = path.resolve(vWt.path, /^gitdir:\s*(.+)$/m.exec(vDotGit)[1].trim())
      const vMarker = path.join(vWt.path, `${variant}-keep.txt`)
      let vSparseSeen = false
      let vCorrupted = false
      let vCleanSpawned = false
      globalThis.__agentdeckPoolRaceHook = (cmd, args, opts) => {
        if (cmd !== 'git' || !Array.isArray(args)) return
        const cwd = targetCwdOf(args, opts)
        if (args.includes('config') && args.includes('core.sparseCheckout')) vSparseSeen = true
        if (vSparseSeen && !vCorrupted && args.includes('rev-parse') && args.includes('--abbrev-ref') && cwd && path.resolve(cwd) === path.resolve(vWt.path)) {
          return {
            after: (err, stdout) => {
              assert.equal(!err && String(stdout).trim() === 'HEAD', true, `⑧d2 ${variant} async probeCurrentBranch succeeded on detached HEAD`)
              vCorrupted = true
              fs.writeFileSync(vMarker, `preserve-${variant}\n`)
              if (variant === 'missing-commondir') {
                fs.rmSync(path.join(vGitDir, 'commondir'), { force: true })
              } else {
                fs.writeFileSync(path.join(vGitDir, 'HEAD'), 'corrupted-not-a-sha-oid\n')
              }
            }
          }
        }
        if (args.includes('clean') && cwd && path.resolve(cwd) === path.resolve(vWt.path)) {
          vCleanSpawned = true
        }
      }
      let vRes
      try {
        vRes = await raceGit.reopenWorktreeForBranch(repo, vWt.path, vBranch, runGit(repo, ['rev-parse', 'HEAD']), `child-${variant}`)
        assert.equal(vRes.ok, false, `⑧d2 ${variant} fails closed`)
      } finally {
        delete globalThis.__agentdeckPoolRaceHook
      }
      assert.equal(vCorrupted, true, `⑧d2 ${variant} corruption injected after async probeCurrentBranch succeeded`)
      const expectedToken = variant === 'missing-commondir' ? 'commondir' : 'OID'
      assert.equal(String(vRes?.reason ?? '').includes(expectedToken), true, `⑧d2 ${variant} must be caught specifically by verifyPoolEntryDiskSync (${expectedToken}, got ${vRes?.reason})`)
      assert.equal(vCleanSpawned, false, `⑧d2 ${variant} MUST NOT spawn git clean`)
      assert.equal(fs.readFileSync(vMarker, 'utf8'), `preserve-${variant}\n`, `⑧d2 ${variant} untracked file preserved`)
    }

    // ⑧e. switch 失败（非英文 stderr）且随后 isBranchCheckedOut 复查失败（!rechecked.ok）：立即停止消耗剩余热树
    raceGit.clearWorktreePool()
    const uWarm1 = await raceGit.createWorktree(repo, 'unk-warm-1', 'main', 'unk-c1')
    const uWarm2 = await raceGit.createWorktree(repo, 'unk-warm-2', 'main', 'unk-c2')
    assert.ok(uWarm1 && uWarm2)
    assert.equal((await raceGit.reclaimWorktree(uWarm1.path, { repool: true, expectedOwnerTaskId: 'unk-c1', expectedGenerationId: uWarm1.metadata.generationId })).status, 'pooled')
    assert.equal((await raceGit.reclaimWorktree(uWarm2.path, { repool: true, expectedOwnerTaskId: 'unk-c2', expectedGenerationId: uWarm2.metadata.generationId })).status, 'pooled')
    const unkBranch = 'agentdeck/task-unk-recheck'
    runGit(repo, ['branch', unkBranch, 'main'])
    let switchFailedOnce = false
    let recheckListForcedFail = false
    globalThis.__agentdeckPoolRaceHook = (cmd, args) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      if (!switchFailedOnce && args.includes('switch') && args.includes(unkBranch)) {
        switchFailedOnce = true
        // 模拟非英文 Git 错误（不含英文 already used by worktree）
        return { cmd: process.execPath, args: ['-e', 'process.stderr.write("fatal: branch besetzt durch anderen Arbeitsbaum\\n"); process.exit(128)'] }
      }
      if (switchFailedOnce && args.includes('worktree') && args.includes('list') && args.includes('-z')) {
        recheckListForcedFail = true
        // 模拟 switch 失败后的 isBranchCheckedOut 复查命令本身失败（!rechecked.ok）
        return { cmd: process.execPath, args: ['-e', 'process.stderr.write("fatal: worktree list unavailable\\n"); process.exit(128)'] }
      }
      if (switchFailedOnce && args.includes('worktree') && args.includes('add')) {
        // 阻止冷建把测试跑偏（本用例只验证复用池扫描在 !rechecked.ok 后立刻止损）
        return { cmd: process.execPath, args: ['-e', 'process.exit(128)'] }
      }
    }
    try {
      const unkRes = await raceGit.createWorktreeAtBranch(repo, 'task-unk-integrated', unkBranch, 'leader-unk', { allowPoolReuse: true })
      assert.equal(unkRes, null, '⑧e returns null')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(switchFailedOnce && recheckListForcedFail, true, '⑧e simulated non-English switch error + failed recheck')
    assert.equal(raceGit.worktreePoolEntriesForTest(repo).length, 1, '⑧e stops draining remaining pool entries on !rechecked.ok')

    // ⑧f. reopenWorktreeForBranch Path 1 并发抢占：输出阶段 4 cleanup-verification，返回失败且不落入 Path 2 冷建
    const p1RaceBranch = 'agentdeck/child-p1-race'
    const p1Wt = await raceGit.createWorktree(repo, 'p1-race-wt', 'main', 'child-p1-race')
    assert.ok(p1Wt)
    assert.equal((await raceGit.reclaimWorktree(p1Wt.path, { repool: true, expectedOwnerTaskId: 'child-p1-race', expectedGenerationId: p1Wt.metadata.generationId })).status, 'pooled')
    runGit(repo, ['branch', p1RaceBranch, 'main'])
    let p1Raced = false
    let p1ColdAddAttempted = false
    const p1Events = []
    const p1Stages = []
    const p1RacerDir = path.join(temp, 'p1-racer-checkout')
    globalThis.__agentdeckPoolRaceHook = (cmd, args) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      if (!p1Raced && args.includes('switch') && args.includes(p1RaceBranch)) {
        p1Raced = true
        runGit(repo, ['worktree', 'add', p1RacerDir, p1RaceBranch])
      }
      if (args.includes('worktree') && args.includes('add') && args.includes(p1RaceBranch)) {
        p1ColdAddAttempted = true
      }
    }
    try {
      const p1Res = await raceGit.reopenWorktreeForBranch(repo, p1Wt.path, p1RaceBranch, runGit(repo, ['rev-parse', 'HEAD']), 'child-p1-race', {
        monitor: {
          targetId: 'p1-race-wt',
          targetLabel: `重开工作树 ${p1RaceBranch}`,
          onMonitorEvent: (ev, meta) => p1Events.push({ ...ev, meta }),
          onStage: (u) => p1Stages.push(u)
        }
      })
      assert.equal(p1Res.ok, false, '⑧f Path 1 concurrent race returns ok:false')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(p1Raced, true, '⑧f Path 1 race fired before switch')
    assert.equal(p1ColdAddAttempted, false, '⑧f Path 1 occupied branch MUST NOT fall through to Path 2 cold worktree add')
    const p1Stage4 = p1Stages.find((u) => u.stage === 'cleanup-verification')
    assert.ok(
      p1Stage4 && p1Stage4.cleanup?.cleaned === true && p1Stage4.cleanup?.ownership === 'owned' && Array.isArray(p1Stage4.cleanup?.residue) && p1Stage4.cleanup.residue.length === 0,
      `⑧f Path 1 stage-4 cleanup-verification reports owned clean zero-residue (got ${JSON.stringify(p1Stage4?.cleanup)})`
    )
    const p1Ended = p1Events.filter((e) => e.data?.phase === 'ended')
    assert.equal(p1Ended.length === 1 && p1Ended[0].data?.targetOutcome === 'failed', true, '⑧f Path 1 ends with failed')

    // ⑧g. reopenWorktreeForBranch Path 1 在复查阶段调用方失活/取消：立即按 aborted 收口，不进入 Path 2
    const p1AbortBranch = 'agentdeck/child-p1-abort'
    const p1AbortWt = await raceGit.createWorktree(repo, 'p1-abort-wt', 'main', 'child-p1-abort')
    assert.ok(p1AbortWt)
    assert.equal((await raceGit.reclaimWorktree(p1AbortWt.path, { repool: true, expectedOwnerTaskId: 'child-p1-abort', expectedGenerationId: p1AbortWt.metadata.generationId })).status, 'pooled')
    runGit(repo, ['branch', p1AbortBranch, 'main'])
    let callerActive = true
    let p1AbortColdAdd = false
    let p1AbortSwitched = false
    const p1AbortEvents = []
    const p1AbortStages = []
    globalThis.__agentdeckPoolRaceHook = (cmd, args) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      if (!p1AbortSwitched && args.includes('switch') && args.includes(p1AbortBranch)) {
        p1AbortSwitched = true
        return { cmd: process.execPath, args: ['-e', 'process.stderr.write("fatal: non-english switch failure\\n"); process.exit(128)'] }
      }
      if (p1AbortSwitched && args.includes('worktree') && args.includes('list') && args.includes('-z')) {
        // 在复查期间模拟调用方被取消/失活
        callerActive = false
      }
      if (p1AbortSwitched && args.includes('worktree') && args.includes('add')) {
        p1AbortColdAdd = true
      }
    }
    try {
      const p1AbortRes = await raceGit.reopenWorktreeForBranch(repo, p1AbortWt.path, p1AbortBranch, runGit(repo, ['rev-parse', 'HEAD']), 'child-p1-abort', {
        monitor: {
          targetId: 'p1-abort-wt',
          targetLabel: `重开工作树 ${p1AbortBranch}`,
          isCallerActive: () => callerActive,
          onMonitorEvent: (ev, meta) => p1AbortEvents.push({ ...ev, meta }),
          onStage: (u) => p1AbortStages.push(u)
        }
      })
      assert.equal(p1AbortRes.ok, false, '⑧g Path 1 abort during recheck returns ok:false')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(p1AbortColdAdd, false, '⑧g Path 1 abort during recheck does NOT fall through to Path 2')
    const p1AbortStage4 = p1AbortStages.find((u) => u.stage === 'cleanup-verification')
    assert.ok(
      p1AbortStage4 && p1AbortStage4.cleanup?.cleaned === true && p1AbortStage4.cleanup?.ownership === 'owned' && Array.isArray(p1AbortStage4.cleanup?.residue) && p1AbortStage4.cleanup.residue.length === 0,
      `⑧g Path 1 abort stage-4 cleanup-verification reports owned clean zero-residue (got ${JSON.stringify(p1AbortStage4?.cleanup)})`
    )
    const p1AbortEnded = p1AbortEvents.filter((e) => e.data?.phase === 'ended')
    assert.equal(p1AbortEnded.length === 1 && p1AbortEnded[0].data?.exit === 'inactive' && p1AbortEnded[0].data?.reasonCode === 'caller-inactive', true, `⑧g Path 1 abort ends with inactive/caller-inactive (got ${JSON.stringify(p1AbortEnded[0]?.data)})`)

    // ⑧h. 交接前最终 verifyWorktreeGeneration 期间调用方取消：禁止写入新 owner 侧车并返回中止，绝不返回 reused
    raceGit.clearWorktreePool()
    const hWarm = await raceGit.createWorktree(repo, 'handover-cancel-wt', 'main', 'hc-c1')
    assert.ok(hWarm)
    assert.equal((await raceGit.reclaimWorktree(hWarm.path, { repool: true, expectedOwnerTaskId: 'hc-c1', expectedGenerationId: hWarm.metadata.generationId })).status, 'pooled')
    const hcBranch = 'agentdeck/task-handover-cancel'
    runGit(repo, ['branch', hcBranch, 'main'])
    let hcActive = true
    let hcStatusDone = false
    let hcRevokedDuringFinalGen = false
    const hcEvents = []
    globalThis.__agentdeckPoolRaceHook = (cmd, args, opts) => {
      if (cmd !== 'git' || !Array.isArray(args)) return
      const cwd = targetCwdOf(args, opts)
      if (args.includes('status') && args.includes('--porcelain') && cwd && path.resolve(cwd) === path.resolve(hWarm.path)) {
        hcStatusDone = true
      }
      if (hcStatusDone && !hcRevokedDuringFinalGen && args.includes('rev-parse') && args.includes('--git-common-dir')) {
        hcRevokedDuringFinalGen = true
        hcActive = false
      }
    }
    try {
      const hcRes = await raceGit.createWorktreeAtBranch(repo, 'task-hc-integrated', hcBranch, 'leader-hc', {
        allowPoolReuse: true,
        monitor: {
          targetId: 'task-hc-integrated',
          targetLabel: `按需集成工作树 ${hcBranch}`,
          isCallerActive: () => hcActive,
          onMonitorEvent: (ev, meta) => hcEvents.push({ ...ev, meta })
        }
      })
      assert.equal(hcRes, null, '⑧h cancel during final verifyWorktreeGeneration must NOT return reused')
    } finally {
      delete globalThis.__agentdeckPoolRaceHook
    }
    assert.equal(hcRevokedDuringFinalGen, true, '⑧h revocation injected during final verifyWorktreeGeneration')
    const hcEnded = hcEvents.filter((e) => e.data?.phase === 'ended')
    assert.equal(hcEnded.length === 1 && hcEnded[0].data?.exit === 'inactive' && hcEnded[0].data?.reasonCode === 'caller-inactive', true, `⑧h ends with inactive/caller-inactive (got ${JSON.stringify(hcEnded[0]?.data)})`)
    const hcSidecar = path.join(repo, '.agentdeck-worktrees', '.metadata', 'handover-cancel-wt.json')
    if (fs.existsSync(hcSidecar)) {
      const parsed = JSON.parse(fs.readFileSync(hcSidecar, 'utf8'))
      assert.notEqual(parsed.ownerTaskId, 'leader-hc', '⑧h must NOT write active ownerTaskId sidecar after cancellation during final generation check')
    }

    raceGit.clearWorktreePool()
    clearWorktreePool()
    console.log('PASS ⑧ pool branch-occupied defense (preflight + race + stage-4 + detached rebase + Path 1 late-TOCTOU/race/abort + !rechecked.ok + handover-cancel)')
  }
} finally {
  try { clearWorktreePool() } catch {}
  fs.rmSync(temp, { recursive: true, force: true })
}

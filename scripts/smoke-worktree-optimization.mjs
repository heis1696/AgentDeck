// Worktree 优化全链路回归校验：
// ① 对象库零检出合并（mergeBranchInto / mergeIntoManagedWorktreeDetached）：干净前进无临时目录、冲突失败不损分支、零提交祖先分支跳过、托管副本对齐
// ② 常见构建生成物排除（__pycache__ / *.pyc / node_modules / dist / build）：不误阻 reclaim(repool) 与就地合并，真实未跟踪源码仍 fail-closed 拦截
// ③ locked=initializing 崩溃残尸清理：宽限期内保留、租约拒绝保留、活任务 owner 保留、有效租约强解锁回收且不删分支
// ④ 已完成集成工作树目录按空闲 TTL 回收 + 保留集成分支 + 按需 allowPoolReuse 秒级重建
// ⑤ 大仓工程化：gitOpTimeoutFor 规模档位、inspectLargeRepoHint 主要目录聚合、稀疏 misses 保留全量池树、evictIdlePoolEntries TTL 逐出、inspectWorktrees 盘点分类
// ⑥ 保留清扫联动：retention.sweepExpiredIssues 在级联删单后触发 reclaimWorktrees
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

  // ⑥ 保留清扫联动 reclaimWorktrees
  {
    const oldTs = Date.now() - 40 * 86_400_000
    const expiredTask = {
      id: 't-ret-1',
      issueId: 'iss_ret_1',
      status: 'done',
      workdir: path.join(temp, 'ret-wt'),
      createdAt: oldTs,
      endedAt: oldTs,
      worktree: {
        ownerTaskId: 't-ret-1',
        generationId: 'g1',
        repoDir: temp,
        path: path.join(temp, 'ret-wt'),
        branch: 'agentdeck/t-ret-1',
        baseSha: 'abc',
        createdAt: oldTs,
        cleanupStatus: 'active'
      }
    }
    const expiredIssue = { id: 'iss_ret_1', taskId: 't-ret-1', updatedAt: oldTs }
    const reclaimedCalls = []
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
      eventLog: { append: () => {} },
      reclaimWorktrees: async (tasks) => { reclaimedCalls.push(...tasks.map((t) => t.id)) }
    }
    const rep = await retentionMod.sweepExpiredIssues(deps, 30)
    assert.equal(rep.deletedTasks, 1)
    assert.deepEqual(reclaimedCalls, ['t-ret-1'], '⑥ retention.sweepExpiredIssues invokes reclaimWorktrees for expired deleted tasks')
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
} finally {
  try { clearWorktreePool() } catch {}
  fs.rmSync(temp, { recursive: true, force: true })
}

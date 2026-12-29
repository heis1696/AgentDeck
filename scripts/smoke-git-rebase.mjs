// 交互式变基 smoke：rebasePlan 捕获即中止（fixup! 自动排序 / 无痕迹断言 / blocked 分支 / movableBranches /
// mergeCount / updateRefsSupported）、commitOp fixup、commitOp rebase-interactive（reword / squash / fixup /
// drop / 重排 / stale-ref / 越界 / 全丢弃）、冲突现场的 conflictProgress、--update-refs 分支跟随。
// 真实临时仓库 + esbuild 直连打包 + electron stub，做法同 smoke-git-write-binding.mjs。
// 所有仓库与运行时临时目录都建在名字含空格的目录里，覆盖 sequence.editor / exec 指令的空格路径。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-rebase-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-rebase-'))

try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome, { recursive: true })
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name]
  Object.assign(process.env, {
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(temp, 'global'),
    GIT_TERMINAL_PROMPT: '0'
  })

  // 含空格的根目录：仓库与运行时 mkdtemp 都落在里面
  const spacedRoot = path.join(temp, 'dir with space')
  fs.mkdirSync(spacedRoot, { recursive: true })
  process.env.TEMP = spacedRoot
  process.env.TMP = spacedRoot
  process.env.TMPDIR = spacedRoot

  const outfile = path.join(temp, 'git-rebase.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/index'`,
        `export * from './src/main/git-ui/guard'`,
        `export * from './src/main/git-ui/log'`,
        `export * from './src/main/git-ui/refs'`,
        `export * from './src/shared/git-ui'`
      ].join('\n'),
      resolveDir: root
    },
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }`
        }))
      }
    }],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile
  })

  const { GitWorkbenchService } = createRequire(import.meta.url)(outfile)

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  const data = (result) => { assert.equal(result.ok, true, result.error); return result.data }
  const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
  const put = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text)
  const commitFile = (cwd, name, text, message) => { put(cwd, name, text); g(cwd, 'add', name); g(cwd, 'commit', '-qm', message) }
  const noRebaseState = (cwd) => {
    assert.ok(!fs.existsSync(path.join(cwd, '.git', 'rebase-merge')), '不得残留 rebase-merge 现场')
    assert.ok(!fs.existsSync(path.join(cwd, '.git', 'rebase-apply')), '不得残留 rebase-apply 现场')
  }
  const subjects = (cwd) => g(cwd, 'log', '--format=%s').split('\n')

  const initRepo = (name) => {
    const repo = path.join(spacedRoot, name)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    return repo
  }
  const allDirs = []
  const svc = new GitWorkbenchService({
    userData: temp,
    recentDirs: () => allDirs,
    openPath: async () => '',
    trashItem: async (file) => { fs.unlinkSync(file) },
    showItemInFolder: () => {},
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [], createTask: (input) => input, enqueueTask: async () => {} }
  })
  const addRepo = (repo) => { allDirs.push(repo); return repo }
  const versionMatch = /git version (\d+)\.(\d+)/i.exec(g(spacedRoot, '--version'))
  const updateRefsSupported = Number(versionMatch[1]) > 2 || (Number(versionMatch[1]) === 2 && Number(versionMatch[2]) >= 38)

  // =========================================================================
  // (1) rebasePlan：fixup! 自动排序、捕获无痕迹、blocked 分支、movableBranches、mergeCount
  // =========================================================================
  {
    const repo = addRepo(initRepo('plan'))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    const baseSha = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'm1.txt', 'm1\n', 'm1')
    const m1Sha = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'checkout', '-q', '-b', 'feat', baseSha)
    commitFile(repo, 'f1.txt', 'f1\n', 'f1')
    commitFile(repo, 'f1b.txt', 'f1b\n', 'fixup! f1')
    commitFile(repo, 'f2.txt', 'f2\n', 'f2')
    const f1 = g(repo, 'rev-parse', 'HEAD~2')
    const fix = g(repo, 'rev-parse', 'HEAD~1')
    const f2 = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'branch', 'at-fixup', fix)
    g(repo, 'branch', 'at-head', f2)

    const headBefore = g(repo, 'rev-parse', 'HEAD')
    const indexBefore = fs.readFileSync(path.join(repo, '.git', 'index'))
    const plan = data(await svc.rebasePlan({ dir: repo, onto: baseSha }))
    assert.equal(plan.onto, baseSha)
    assert.equal(plan.headSha, headBefore)
    assert.equal(plan.branch, 'feat')
    assert.equal(plan.blocked, undefined)
    // git 的 autosquash 把 fixup! 排到目标之后，fixupTarget 正确
    assert.deepEqual(plan.commits.map(item => item.sha), [f1, fix, f2])
    assert.equal(plan.commits[0].fixupTarget, undefined)
    assert.equal(plan.commits[1].fixupTarget, f1)
    assert.equal(plan.commits[2].fixupTarget, undefined)
    assert.equal(plan.commits[0].subject, 'f1')
    assert.equal(plan.commits[1].subject, 'fixup! f1')
    assert.equal(plan.commits[0].shortHash, g(repo, 'rev-parse', '--short', f1))
    assert.equal(plan.commits[0].parents[0], baseSha)
    assert.equal(plan.commits[0].author, 'T')
    assert.ok(plan.commits[0].authorDate, 'authorDate 应有值')
    assert.equal(plan.mergeCount, 0)
    assert.deepEqual([...plan.movableBranches].sort(), ['at-fixup', 'at-head'], `movableBranches 应含范围内非当前分支：${JSON.stringify(plan.movableBranches)}`)
    assert.equal(plan.updateRefsSupported, updateRefsSupported, 'updateRefsSupported 应与 git --version 一致')
    // 捕获后 HEAD / 索引字节 / 工作区 / 变基现场都不变
    assert.equal(g(repo, 'rev-parse', 'HEAD'), headBefore, 'HEAD 不得变化')
    assert.ok(indexBefore.equals(fs.readFileSync(path.join(repo, '.git', 'index'))), '索引字节不得变化')
    assert.equal(g(repo, 'status', '--porcelain', '--untracked-files=no'), '', '工作区不得变化')
    noRebaseState(repo)

    // onto 不是祖先 → bad-request
    code(await svc.rebasePlan({ dir: repo, onto: m1Sha }), 'bad-request')
    // 工作区有改动 → blocked 且 commits 为空
    put(repo, 'f2.txt', 'dirty\n')
    const dirtyPlan = data(await svc.rebasePlan({ dir: repo, onto: baseSha }))
    assert.ok(dirtyPlan.blocked, '脏工作区应返回 blocked')
    assert.equal(dirtyPlan.commits.length, 0)
    g(repo, 'checkout', '-q', '--', 'f2.txt')
    // 合并提交计数：合并本身被展平，不进 todo，但它带来的主线提交会以普通 pick 出现
    g(repo, 'merge', '-q', '--no-ff', '-m', 'merge main', 'main')
    const mergedPlan = data(await svc.rebasePlan({ dir: repo, onto: baseSha }))
    assert.equal(mergedPlan.mergeCount, 1)
    assert.ok(mergedPlan.commits.every(item => item.parents.length <= 1), '合并提交不得进入待重排清单')
    assert.ok(mergedPlan.commits.some(item => item.subject === 'm1'), '合并带来的主线提交应被展平进清单')
    noRebaseState(repo)
    console.log('✓ (1) rebasePlan（autosquash 排序/fixupTarget/无痕迹断言/blocked/bad-request/movableBranches/mergeCount）通过')
  }

  // =========================================================================
  // (2) commitOp fixup：生成 fixup! 提交；暂存为空 / 目标非祖先 / 合并提交 → bad-request
  // =========================================================================
  {
    const repo = addRepo(initRepo('fixup'))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    const baseSha = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'a.txt', 'a\n', 'first')
    const first = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'checkout', '-q', '-b', 'other', baseSha)
    commitFile(repo, 'o.txt', 'o\n', 'other')
    const other1 = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'checkout', '-q', 'main')
    commitFile(repo, 'b.txt', 'b\n', 'second')
    commitFile(repo, 'c.txt', 'c\n', 'third')
    const head = g(repo, 'rev-parse', 'HEAD')

    // 目标不是祖先
    code(await svc.commitOp({ dir: repo, op: 'fixup', commitSha: other1 }), 'bad-request')
    // 暂存区为空
    code(await svc.commitOp({ dir: repo, op: 'fixup', commitSha: first }), 'bad-request')
    // 暂存后正常生成 fixup! 提交
    put(repo, 'a.txt', 'a-updated\n')
    g(repo, 'add', 'a.txt')
    const fixup = data(await svc.commitOp({ dir: repo, op: 'fixup', commitSha: first, expectedHeadSha: head, expectedBranch: 'main' }))
    assert.equal(g(repo, 'log', '--format=%s', '-1'), 'fixup! first', '应生成 fixup! <subject> 提交')
    assert.equal(g(repo, 'rev-parse', 'HEAD~1'), head, '修补提交应落在原 HEAD 之上')
    assert.equal(g(repo, 'show', 'HEAD:a.txt'), 'a-updated', '修补内容应并入')
    assert.equal(fixup.headSha, g(repo, 'rev-parse', 'HEAD'))
    // expectedHeadSha 复核
    put(repo, 'a.txt', 'a-again\n')
    g(repo, 'add', 'a.txt')
    code(await svc.commitOp({ dir: repo, op: 'fixup', commitSha: first, expectedHeadSha: first }), 'stale-ref')
    // 还原 stale-ref 测试留下的暂存改动，再验证合并提交不能记为修补提交
    g(repo, 'restore', '-q', '--staged', '--worktree', '--', 'a.txt')
    g(repo, 'merge', '-q', '--no-ff', '-m', 'merge other', 'other')
    const mergeSha = g(repo, 'rev-parse', 'HEAD')
    code(await svc.commitOp({ dir: repo, op: 'fixup', commitSha: mergeSha }), 'bad-request')
    console.log('✓ (2) commitOp fixup（fixup! 提交/暂存为空/非祖先/stale-ref/合并提交拒绝）通过')
  }

  // =========================================================================
  // (3) rebase-interactive：reword / squash / fixup 并入 / drop / 重排
  // =========================================================================
  const setupLinear = (name) => {
    const repo = addRepo(initRepo(name))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    commitFile(repo, 'p1.txt', 'p1\n', '第一条')
    commitFile(repo, 'p2.txt', 'p2\n', '第二条')
    commitFile(repo, 'p3.txt', 'p3\n', '第三条')
    return {
      repo,
      baseSha: g(repo, 'rev-parse', 'HEAD~3'),
      s1: g(repo, 'rev-parse', 'HEAD~2'),
      s2: g(repo, 'rev-parse', 'HEAD~1'),
      s3: g(repo, 'rev-parse', 'HEAD')
    }
  }
  const steps = (ctx, defs) => defs.map(([sha, action, message]) => ({ sha, action, ...(message !== undefined ? { message } : {}) }))
  {
    // reword：两条不同说明，均不弹编辑器且说明正确
    const ctx = setupLinear('reword-a')
    const head0 = g(ctx.repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({
      dir: ctx.repo, op: 'rebase-interactive', onto: ctx.baseSha, expectedHeadSha: head0, expectedBranch: 'main',
      steps: steps(ctx, [[ctx.s1, 'pick'], [ctx.s2, 'reword', '改写的第二条'], [ctx.s3, 'pick']])
    }))
    assert.deepEqual(subjects(ctx.repo), ['第三条', '改写的第二条', '第一条', 'base'], `reword 后说明应为新说明：${subjects(ctx.repo)}`)
    assert.equal(g(ctx.repo, 'show', 'HEAD~1:p2.txt'), 'p2', 'reword 不得改动内容')
    noRebaseState(ctx.repo)

    const ctxB = setupLinear('reword-b')
    data(await svc.commitOp({
      dir: ctxB.repo, op: 'rebase-interactive', onto: ctxB.baseSha, expectedHeadSha: g(ctxB.repo, 'rev-parse', 'HEAD'), expectedBranch: 'main',
      steps: steps(ctxB, [[ctxB.s1, 'reword', '重写的第一条'], [ctxB.s2, 'pick'], [ctxB.s3, 'reword', '重写的第三条']])
    }))
    assert.deepEqual(subjects(ctxB.repo), ['重写的第三条', '第二条', '重写的第一条', 'base'])
    console.log('✓ (3a) rebase-interactive reword（不弹编辑器、新说明正确）通过')
  }
  {
    // squash：说明为原说明从旧到新拼接
    const ctx = setupLinear('squash')
    data(await svc.commitOp({
      dir: ctx.repo, op: 'rebase-interactive', onto: ctx.baseSha, expectedHeadSha: g(ctx.repo, 'rev-parse', 'HEAD'), expectedBranch: 'main',
      steps: steps(ctx, [[ctx.s1, 'pick'], [ctx.s2, 'squash'], [ctx.s3, 'pick']])
    }))
    // 各段说明以空行分隔（与原生 squash 一致）：subject 只取首行，完整说明用 %B 校验
    assert.deepEqual(subjects(ctx.repo), ['第三条', '第一条', 'base'], `squash 后应剩 3 个提交：${subjects(ctx.repo)}`)
    assert.equal(g(ctx.repo, 'log', '--format=%B', '-1', 'HEAD~1'), '第一条\n\n第二条', 'squash 说明应为原说明以空行拼接')
    noRebaseState(ctx.repo)
    console.log('✓ (3b) rebase-interactive squash（说明拼接）通过')
  }
  {
    // fixup 并入：被并入提交的改动保留、说明保持目标不变
    const ctx = setupLinear('fixup-fold')
    data(await svc.commitOp({
      dir: ctx.repo, op: 'rebase-interactive', onto: ctx.baseSha, expectedHeadSha: g(ctx.repo, 'rev-parse', 'HEAD'), expectedBranch: 'main',
      steps: steps(ctx, [[ctx.s1, 'pick'], [ctx.s2, 'fixup'], [ctx.s3, 'pick']])
    }))
    assert.deepEqual(subjects(ctx.repo), ['第三条', '第一条', 'base'])
    assert.equal(g(ctx.repo, 'show', 'HEAD~1:p2.txt'), 'p2', 'fixup 的改动应并入目标提交')
    noRebaseState(ctx.repo)
    console.log('✓ (3c) rebase-interactive fixup 并入通过')
  }
  {
    // drop 被移除；调整顺序
    const ctx = setupLinear('drop')
    data(await svc.commitOp({
      dir: ctx.repo, op: 'rebase-interactive', onto: ctx.baseSha, expectedHeadSha: g(ctx.repo, 'rev-parse', 'HEAD'), expectedBranch: 'main',
      steps: steps(ctx, [[ctx.s1, 'drop'], [ctx.s2, 'pick'], [ctx.s3, 'pick']])
    }))
    assert.deepEqual(subjects(ctx.repo), ['第三条', '第二条', 'base'])
    assert.ok(!fs.existsSync(path.join(ctx.repo, 'p1.txt')), '被 drop 的提交内容应消失')
    assert.equal(g(ctx.repo, 'show', 'HEAD:p3.txt'), 'p3')
    noRebaseState(ctx.repo)

    const ctxB = setupLinear('reorder')
    data(await svc.commitOp({
      dir: ctxB.repo, op: 'rebase-interactive', onto: ctxB.baseSha, expectedHeadSha: g(ctxB.repo, 'rev-parse', 'HEAD'), expectedBranch: 'main',
      steps: steps(ctxB, [[ctxB.s2, 'pick'], [ctxB.s1, 'pick'], [ctxB.s3, 'pick']])
    }))
    assert.deepEqual(subjects(ctxB.repo), ['第三条', '第一条', '第二条', 'base'], `重排后顺序错误：${subjects(ctxB.repo)}`)
    for (const name of ['p1.txt', 'p2.txt', 'p3.txt']) {
      assert.equal(g(ctxB.repo, 'show', `HEAD:${name}`), fs.readFileSync(path.join(ctxB.repo, name), 'utf8').trimEnd(), `${name} 内容应保留`)
    }
    noRebaseState(ctxB.repo)
    console.log('✓ (3d) rebase-interactive drop / 重排通过')
  }
  {
    // 各类拒绝：HEAD 漂移 / sha 越界 / 合并提交 / 重复 / 全部 drop / 修补项失去目标
    const repo = addRepo(initRepo('rebase-errors'))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    commitFile(repo, 'p1.txt', 'p1\n', '第一条')
    const p1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'p2.txt', 'p2\n', '第二条')
    commitFile(repo, 'p3.txt', 'p3\n', '第三条')
    const baseSha = g(repo, 'rev-parse', 'HEAD~3')
    g(repo, 'checkout', '-q', '-b', 'side', p1)
    commitFile(repo, 's.txt', 's\n', 'side-x')
    const sx = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'checkout', '-q', 'main')
    g(repo, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side')
    const mergeSha = g(repo, 'rev-parse', 'HEAD')

    const stale = await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: p1, expectedBranch: 'main',
      steps: [{ sha: p1, action: 'pick' }]
    })
    code(stale, 'stale-ref')
    assert.match(stale.error, /HEAD 已变化/)
    const out = await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: mergeSha,
      steps: [{ sha: baseSha, action: 'pick' }]
    })
    code(out, 'bad-request')
    assert.match(out.error, /不在变基范围内/)
    code(await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: mergeSha,
      steps: [{ sha: mergeSha, action: 'pick' }]
    }), 'bad-request')
    code(await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: mergeSha,
      steps: [{ sha: sx, action: 'pick' }, { sha: sx, action: 'pick' }]
    }), 'bad-request')
    const allDrop = await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: mergeSha,
      steps: [{ sha: sx, action: 'drop' }]
    })
    code(allDrop, 'bad-request')
    assert.equal(allDrop.error, '所有提交都被丢弃')
    code(await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto: baseSha, expectedHeadSha: mergeSha,
      steps: [{ sha: sx, action: 'drop' }, { sha: mergeSha, action: 'squash' }]
    }), 'bad-request')
    assert.equal(g(repo, 'rev-parse', 'HEAD'), mergeSha, '被拒绝的计划不得改动仓库')
    noRebaseState(repo)
    console.log('✓ (3e) rebase-interactive 拒绝路径（stale-ref/越界/合并/重复/全丢弃/失目标）通过')
  }

  // =========================================================================
  // (4) 冲突：conflict + conflictKind rebase + conflictProgress 与 msgnum/end 一致；abort 后消失
  // =========================================================================
  {
    // 计划在第 2 个执行步骤冲突：c1 干净、重排后 c3（A→B）先于 c2（zero→A）被重放 → 上下文不匹配
    const repo = addRepo(initRepo('conflict'))
    commitFile(repo, 'f.txt', 'zero\n', 'base')
    const onto = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'g.txt', 'g\n', 'c1 clean')
    const c1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'f.txt', 'A\n', 'c2 to-A')
    const c2 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'f.txt', 'B\n', 'c3 to-B')
    const c3 = g(repo, 'rev-parse', 'HEAD')
    const headSha = c3

    const conflict = await svc.commitOp({
      dir: repo, op: 'rebase-interactive', onto, expectedHeadSha: headSha, expectedBranch: 'main',
      steps: [{ sha: c1, action: 'pick' }, { sha: c3, action: 'pick' }, { sha: c2, action: 'pick' }]
    })
    assert.equal(conflict.ok, false, JSON.stringify(conflict))
    assert.equal(conflict.code, 'conflict', JSON.stringify(conflict))
    assert.equal(conflict.conflictKind, 'rebase')
    assert.ok(conflict.conflictFiles.includes('f.txt'), `conflictFiles 应含 f.txt：${JSON.stringify(conflict.conflictFiles)}`)
    const mergeDir = path.join(repo, '.git', 'rebase-merge')
    assert.ok(fs.existsSync(mergeDir), '冲突后应保留 rebase-merge 现场')
    const msgnumFile = Number(fs.readFileSync(path.join(mergeDir, 'msgnum'), 'utf8').trim())
    const endFile = Number(fs.readFileSync(path.join(mergeDir, 'end'), 'utf8').trim())
    const status = data(await svc.status(repo))
    assert.equal(status.conflictKind, 'rebase')
    assert.deepEqual(status.conflictProgress, { step: msgnumFile, total: endFile }, `conflictProgress 应与 msgnum/end 一致：${JSON.stringify(status.conflictProgress)} vs ${msgnumFile}/${endFile}`)
    // 冲突发生在第 2 个执行步骤，计划共 3 个提交 → step=2/total=3
    assert.equal(status.conflictProgress.step, 2)
    assert.equal(status.conflictProgress.total, 3)
    // 中止后进度消失
    data(await svc.conflictAbort({ dir: repo, kind: 'rebase' }))
    const after = data(await svc.status(repo))
    assert.equal(after.conflictKind, undefined)
    assert.equal(after.conflictProgress, undefined)
    noRebaseState(repo)
    assert.equal(g(repo, 'rev-parse', 'HEAD'), headSha, '中止后 HEAD 应回到原位')
    console.log('✓ (4) 冲突（conflict/rebase/conflictProgress 与 msgnum-end 一致/中止后消失）通过')
  }

  // =========================================================================
  // (5) --update-refs：开启时范围内下游本地分支跟随，关闭时不动
  // =========================================================================
  if (updateRefsSupported) {
    const setupUpdate = (name) => {
      const repo = addRepo(initRepo(name))
      commitFile(repo, 'base.txt', 'base\n', 'base')
      const baseSha = g(repo, 'rev-parse', 'HEAD')
      commitFile(repo, 'u1.txt', 'u1\n', 'u1')
      const u1 = g(repo, 'rev-parse', 'HEAD')
      commitFile(repo, 'u2.txt', 'u2\n', 'u2')
      const u2 = g(repo, 'rev-parse', 'HEAD')
      g(repo, 'branch', 'follower', u2)
      return { repo, baseSha, u1, u2 }
    }
    // 步骤带 reword 保证提交确实被改写（纯 pick 同序重放会原样复现，git 走 fast-forward 不产生新提交）
    const on = setupUpdate('update-refs-on')
    data(await svc.commitOp({
      dir: on.repo, op: 'rebase-interactive', onto: on.baseSha, expectedHeadSha: on.u2, expectedBranch: 'main', updateRefs: true,
      steps: [{ sha: on.u1, action: 'pick' }, { sha: on.u2, action: 'reword', message: 'u2 改写' }]
    }))
    assert.notEqual(g(on.repo, 'rev-parse', 'HEAD'), on.u2, '开启 updateRefs 后 HEAD 应被改写')
    assert.equal(g(on.repo, 'rev-parse', 'follower'), g(on.repo, 'rev-parse', 'HEAD'), '开启 updateRefs 后 follower 应跟随移动')
    assert.deepEqual(subjects(on.repo), ['u2 改写', 'u1', 'base'])

    const off = setupUpdate('update-refs-off')
    data(await svc.commitOp({
      dir: off.repo, op: 'rebase-interactive', onto: off.baseSha, expectedHeadSha: off.u2, expectedBranch: 'main', updateRefs: false,
      steps: [{ sha: off.u1, action: 'pick' }, { sha: off.u2, action: 'reword', message: 'u2 改写' }]
    }))
    assert.notEqual(g(off.repo, 'rev-parse', 'HEAD'), off.u2, '关闭 updateRefs 时 HEAD 仍应被改写')
    assert.equal(g(off.repo, 'rev-parse', 'follower'), off.u2, '关闭 updateRefs 时 follower 不得移动')
    assert.notEqual(g(off.repo, 'rev-parse', 'follower'), g(off.repo, 'rev-parse', 'HEAD'))
    noRebaseState(on.repo)
    noRebaseState(off.repo)
    console.log('✓ (5) --update-refs（开启跟随/关闭不动）通过')
  } else {
    console.log('⚠ (5) 跳过：当前 git < 2.38 不支持 --update-refs')
  }

  // =========================================================================
  // (6) 命令日志不得出现裸 --force 参数
  // =========================================================================
  for (const repo of allDirs) {
    const entries = data(await svc.outputList(repo))
    const offender = entries.map(entry => entry.cmd).find(cmd => /(^|\s)--force(\s|$)/.test(cmd))
    assert.equal(offender, undefined, `命令日志不得出现裸 --force：${offender}`)
  }
  console.log('✓ (6) 命令日志无裸 --force 参数通过')

  await svc.dispose(0)
  console.log('✅ GIT REBASE SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

// Restack / 分支体检 smoke：detectBaseBranch 五种来源（remote-head / remote-default / guess / init-default /
// none）、getRefs 体检字段（mergedInto / behindBase / upstreamGone / baseBranch）、planRestack（commits 顺序 /
// from=merge-base / upToDate / blocked / bad-request）、restack（重放计数 / 分支栈 --onto / 冲突现场 / stale-ref /
// updateRefs / replayed+skipped）。
// 真实临时仓库 + esbuild 直连打包，做法同 smoke-git-rebase.mjs / smoke-git-merge-preview.mjs。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-restack-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-restack-'))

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
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C'
  })

  const outfile = path.join(temp, 'git-restack.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/restack'`,
        `export * from './src/main/git-ui/branch-health'`,
        `export * from './src/main/git-ui/refs'`,
        `export * from './src/main/git-ui/guard'`,
        `export * from './src/main/git-ui/exec'`,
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
  const mod = createRequire(import.meta.url)(outfile)
  const { detectBaseBranch, applyBranchHealth, getRefs, planRestack, restack, guardDirectory, detectConflict, runGitStream } = mod

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  const data = (result) => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data }
  const rev = (cwd, ref) => g(cwd, 'rev-parse', ref)
  const put = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text)
  const commitFile = (cwd, name, text, message) => { put(cwd, name, text); g(cwd, 'add', name); g(cwd, 'commit', '-qm', message) }

  const initRepo = (name, initial = 'main') => {
    const repo = path.join(temp, name)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', initial)
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    g(repo, 'config', 'core.autocrlf', 'false')
    return repo
  }
  const readGit = (repo) => (args, opts) => runGitStream(repo, args, opts)
  const makeCtx = async (repo) => {
    const deps = { store: { list: () => [] }, issueStore: { get: () => undefined } }
    const ctx = await guardDirectory(deps, repo)
    assert.equal(ctx.ownership, 'writable-main', `ctx 应为 writable-main：${ctx.ownership}`)
    return ctx
  }
  const makeWrite = (repo) => {
    const gitDir = path.join(repo, '.git')
    return {
      gitDir,
      git: (args, opts) => runGitStream(repo, args, opts),
      trashFile: async (file) => { fs.rmSync(file, { force: true }) },
      conflictKind: () => detectConflict(gitDir)
    }
  }
  let passed = 0
  const ok = (name) => { passed++; console.log(`[ok] ${name}`) }

  // =========================================================================
  // ① detectBaseBranch：五种来源优先级
  // =========================================================================
  {
    const repo = initRepo('base-remote-head')
    commitFile(repo, 'a.txt', 'a\n', 'a')
    const mainTip = rev(repo, 'main')
    // 远端引用手工建模：origin/main + origin/HEAD 符号引用
    g(repo, 'update-ref', 'refs/remotes/origin/main', mainTip)
    g(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
    const base = await detectBaseBranch(readGit(repo))
    assert.equal(base.source, 'remote-head')
    assert.equal(base.name, 'main')
    assert.equal(base.sha, mainTip)
    assert.equal(base.upstreamRef, 'refs/remotes/origin/main')
    assert.equal(base.upstreamSha, mainTip)
    ok('①a detectBaseBranch origin/HEAD → remote-head')

    // 删掉 origin/HEAD（symbolic-ref -d 只删符号引用本身，update-ref -d 会解引用误删目标），仅剩 origin/main → remote-default
    g(repo, 'symbolic-ref', '-d', 'refs/remotes/origin/HEAD')
    const base2 = await detectBaseBranch(readGit(repo))
    assert.equal(base2.source, 'remote-default')
    assert.equal(base2.name, 'main')
    assert.equal(base2.upstreamRef, 'refs/remotes/origin/main')
    assert.equal(base2.upstreamSha, mainTip)
    ok('①b detectBaseBranch 无 origin/HEAD → remote-default')

    // 远端引用全部删除，仅本地 main → guess
    g(repo, 'update-ref', '-d', 'refs/remotes/origin/main')
    const base3 = await detectBaseBranch(readGit(repo))
    assert.equal(base3.source, 'guess')
    assert.equal(base3.name, 'main')
    assert.equal(base3.sha, mainTip)
    assert.equal(base3.upstreamRef, undefined)
    ok('①c detectBaseBranch 仅本地 main → guess')

    // init.defaultBranch=dev 且本地存在 dev → init-default（main 也在，确保走配置而非猜测）
    g(repo, 'branch', 'dev', mainTip)
    g(repo, 'config', 'init.defaultBranch', 'dev')
    const base4 = await detectBaseBranch(readGit(repo))
    assert.equal(base4.source, 'init-default')
    assert.equal(base4.name, 'dev')
    assert.equal(base4.sha, mainTip)
    ok('①d detectBaseBranch init.defaultBranch=dev → init-default')

    // 空仓 → none
    const empty = initRepo('base-empty')
    const base5 = await detectBaseBranch(readGit(empty))
    assert.deepEqual({ name: base5.name, source: base5.source }, { name: '', source: 'none' })
    ok('①e detectBaseBranch 空仓 → none')
  }

  // =========================================================================
  // ② getRefs 体检字段：mergedInto / behindBase / upstreamGone / baseBranch
  // =========================================================================
  {
    const repo = initRepo('health')
    commitFile(repo, 'a.txt', 'a\n', 'a')
    const c1 = rev(repo, 'HEAD')
    g(repo, 'branch', 'merged-branch')
    g(repo, 'branch', 'behind')
    g(repo, 'branch', 'orphan')
    // behind 带一个自己的提交（避免因 tip 是 main 祖先而被判「已并入」），main 再前进 2 个提交
    g(repo, 'checkout', '-q', 'behind')
    commitFile(repo, 'bh.txt', 'bh\n', 'behind own')
    g(repo, 'checkout', '-q', 'main')
    commitFile(repo, 'b.txt', 'b\n', 'b')
    commitFile(repo, 'c.txt', 'c\n', 'c')
    const mainTip = rev(repo, 'HEAD')
    // orphan 上游指向不存在的远端引用（fetch --prune 删除远端分支后的状态）→ upstreamGone；
    // %(upstream:track) 解析需要 remote.<name>.fetch 映射，先配齐 remote.origin 再挂 upstream
    g(repo, 'config', 'remote.origin.url', 'https://example.invalid/health.git')
    g(repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*')
    g(repo, 'config', 'branch.orphan.remote', 'origin')
    g(repo, 'config', 'branch.orphan.merge', 'refs/heads/gone')

    const refs = data(await getRefs(await makeCtx(repo)))
    const byName = new Map(refs.localBranches.map(branch => [branch.name, branch]))
    assert.equal(refs.baseBranch?.source, 'guess')
    assert.equal(refs.baseBranch?.name, 'main')
    assert.equal(refs.baseBranch?.sha, mainTip)
    const merged = byName.get('merged-branch')
    assert.equal(merged?.mergedInto, 'main', `已并入分支应带 mergedInto：${JSON.stringify(merged)}`)
    assert.equal(merged?.behindBase, undefined, '已并入分支不应有 behindBase')
    const behind = byName.get('behind')
    assert.equal(behind?.mergedInto, undefined)
    assert.equal(behind?.behindBase, 2, `落后分支 behindBase 应为 2：${JSON.stringify(behind)}`)
    const orphan = byName.get('orphan')
    assert.equal(orphan?.upstreamGone, true, `上游被删分支应带 upstreamGone：${JSON.stringify(orphan)}`)
    const mainBranch = byName.get('main')
    assert.equal(mainBranch?.mergedInto, undefined, '基础分支自身不标 mergedInto')
    ok('② getRefs 体检字段（mergedInto/behindBase=2/upstreamGone/baseBranch）')

    // 无远端无惯例名的仓库 → baseBranch 省略，mergedInto/behindBase 也不标
    const repo2 = initRepo('health-nobase', 'trunky')
    commitFile(repo2, 'a.txt', 'a\n', 'a')
    const refs2 = data(await getRefs(await makeCtx(repo2)))
    assert.equal(refs2.baseBranch, undefined)
    assert.ok(refs2.localBranches.every(branch => branch.mergedInto === undefined && branch.behindBase === undefined))
    ok('②b 探测不到基础分支时 baseBranch 与基础分支相关字段省略')
  }

  // =========================================================================
  // ③ planRestack：commits / from / upToDate / blocked / bad-request / preview
  // =========================================================================
  let featureRepo, mainTip3, baseSha3, f1Sha, f2Sha
  {
    const repo = initRepo('plan-restack')
    commitFile(repo, 'a.txt', 'a\n', 'base')
    const baseSha = rev(repo, 'HEAD')
    commitFile(repo, 'm1.txt', 'm1\n', 'm1')
    commitFile(repo, 'm2.txt', 'm2\n', 'm2')
    const mainTip = rev(repo, 'HEAD')
    g(repo, 'checkout', '-q', '-b', 'feature', baseSha)
    commitFile(repo, 'f1.txt', 'f1\n', 'f1')
    commitFile(repo, 'f2.txt', 'f2\n', 'f2')
    const f1 = rev(repo, 'HEAD~1')
    const f2 = rev(repo, 'HEAD')
    const ctx = await makeCtx(repo)
    const headSha = rev(repo, 'HEAD')

    const plan = data(await planRestack(ctx, { dir: repo, onto: mainTip }))
    assert.equal(plan.branch, 'feature')
    assert.equal(plan.headSha, headSha)
    assert.equal(plan.onto, mainTip)
    assert.equal(plan.from, baseSha, 'from 应为 merge-base(onto, HEAD)')
    assert.equal(plan.upToDate, false)
    assert.equal(plan.mergeCount, 0)
    assert.equal(plan.blocked, undefined)
    assert.equal(plan.commits.length, 2)
    assert.deepEqual(plan.commits.map(item => item.sha), [f1, f2], 'commits 应从旧到新')
    assert.equal(plan.commits[0].subject, 'f1')
    assert.equal(plan.commits[1].subject, 'f2')
    assert.equal(plan.commits[0].parents[0], baseSha)
    assert.equal(plan.preview, 'clean')
    assert.deepEqual(plan.conflictFiles, [])
    assert.equal(typeof plan.updateRefsSupported, 'boolean')
    assert.deepEqual(plan.movableBranches, [])
    ok('③a planRestack feature 落后 main 2 个提交（commits 顺序/from/upToDate=false/preview=clean）')

    // 已 up-to-date：onto 为 HEAD 本身
    const up = data(await planRestack(ctx, { dir: repo, onto: headSha }))
    assert.equal(up.upToDate, true)
    assert.equal(up.from, headSha)
    assert.equal(up.commits.length, 0)
    assert.equal(up.preview, 'clean')
    ok('③b planRestack 已 up-to-date')

    // 脏工作区 → blocked
    put(repo, 'f1.txt', 'dirty\n')
    const dirtyPlan = data(await planRestack(ctx, { dir: repo, onto: mainTip }))
    assert.match(dirtyPlan.blocked, /工作区有未提交的改动/)
    assert.equal(dirtyPlan.commits.length, 0)
    assert.equal(dirtyPlan.headSha, headSha)
    assert.equal(dirtyPlan.onto, mainTip)
    g(repo, 'checkout', '-q', '--', 'f1.txt')

    // 游离 HEAD → blocked
    g(repo, 'checkout', '-q', '--detach', headSha)
    const detachedPlan = data(await planRestack(ctx, { dir: repo, onto: mainTip }))
    assert.match(detachedPlan.blocked, /游离 HEAD/)
    assert.equal(detachedPlan.branch, '')
    g(repo, 'checkout', '-q', 'feature')

    // onto 不存在（格式合法但仓库中无此提交）→ bad-request
    const missing = 'a'.repeat(40)
    const missingPlan = await planRestack(ctx, { dir: repo, onto: missing })
    assert.equal(missingPlan.ok, false)
    assert.equal(missingPlan.code, 'bad-request', JSON.stringify(missingPlan))
    // onto 格式非法 → bad-request
    const shortPlan = await planRestack(ctx, { dir: repo, onto: headSha.slice(0, 8) })
    assert.equal(shortPlan.ok, false)
    assert.equal(shortPlan.code, 'bad-request')
    ok('③c planRestack blocked（脏工作区/游离）与 bad-request（onto 不存在/格式非法）')

    // 冲突预检 preview=conflict：main 与 feature 修改同一文件同一行
    const cRepo = initRepo('plan-conflict')
    commitFile(cRepo, 'shared.txt', 'zero\n', 'base')
    const cBase = rev(cRepo, 'HEAD')
    commitFile(cRepo, 'shared.txt', 'main\n', 'main change')
    const cMainTip = rev(cRepo, 'HEAD')
    g(cRepo, 'checkout', '-q', '-b', 'conf-feature', cBase)
    commitFile(cRepo, 'shared.txt', 'feature\n', 'feature change')
    const cPlan = data(await planRestack(await makeCtx(cRepo), { dir: cRepo, onto: cMainTip }))
    assert.equal(cPlan.preview, 'conflict', `预检应为 conflict：${JSON.stringify(cPlan)}`)
    assert.ok(cPlan.conflictFiles.includes('shared.txt'))
    ok('③d planRestack 冲突预检 preview=conflict + conflictFiles')

    featureRepo = repo; mainTip3 = mainTip; baseSha3 = baseSha; f1Sha = f1; f2Sha = f2
  }

  // =========================================================================
  // ④ restack：成功 / replayed / 分支栈 / 冲突 / stale-ref / updateRefs / skipped
  // =========================================================================
  {
    // ④a 成功：feature 变基到 main tip
    const repo = featureRepo
    const oldHead = rev(repo, 'HEAD')
    const write = makeWrite(repo)
    const result = data(await restack(write, {
      dir: repo, onto: mainTip3, expectedHeadSha: oldHead, expectedBranch: 'feature'
    }))
    const newHead = rev(repo, 'HEAD')
    assert.notEqual(newHead, oldHead, '变基后 HEAD 应变化')
    assert.equal(result.oldHeadSha, oldHead)
    assert.equal(result.newHeadSha, newHead)
    assert.equal(result.branch, 'feature')
    assert.equal(result.onto, mainTip3)
    assert.equal(result.from, baseSha3)
    const replayCount = Number(g(repo, 'rev-list', '--count', '--no-merges', `${mainTip3}..${newHead}`))
    assert.equal(result.replayed, replayCount)
    assert.equal(replayCount, 2, `应重放 2 个提交：${replayCount}`)
    // 旧 HEAD 不是新 HEAD 祖先（分叉了）：merge-base --is-ancestor 退出码 1
    assert.throws(() => execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', oldHead, newHead], { stdio: 'pipe' }), '旧 HEAD 不应是新 HEAD 祖先')
    assert.deepEqual(g(repo, 'log', '--format=%s', `${mainTip3}..HEAD`).split('\n'), ['f2', 'f1'], '重放后提交说明从新到旧为 f2/f1')
    assert.ok(!fs.existsSync(path.join(repo, '.git', 'rebase-merge')), '成功后不得残留变基现场')
    assert.ok(/变基/.test(result.summary), `summary 应为中文：${result.summary}`)
    ok('④a restack 成功（重放数=2/新 SHA/旧 HEAD 非祖先/无现场残留）')

    // ④b up-to-date：onto 即 HEAD（无待重放提交）→ 不动仓库，replayed=0、newHeadSha=oldHeadSha
    const currentHead = rev(repo, 'HEAD')
    const again = data(await restack(write, { dir: repo, onto: currentHead, expectedHeadSha: currentHead, expectedBranch: 'feature' }))
    assert.equal(again.replayed, 0)
    assert.equal(again.newHeadSha, again.oldHeadSha)
    assert.equal(rev(repo, 'HEAD'), currentHead, 'up-to-date 不得移动 HEAD')
    ok('④b restack up-to-date（replayed=0）')

    // ④c 分支栈：A 变基后 B --onto 接到新 A，B 不重复 A 的旧提交
    const stackRepo = initRepo('stack')
    commitFile(stackRepo, 'a.txt', 'a\n', 'base')
    commitFile(stackRepo, 'm1.txt', 'm1\n', 'm1')
    const stackMainTip = rev(stackRepo, 'HEAD')
    g(stackRepo, 'checkout', '-q', '-b', 'branch-a', rev(stackRepo, 'HEAD~1'))
    commitFile(stackRepo, 'a1.txt', 'a1\n', 'a1')
    const oldATip = rev(stackRepo, 'HEAD')
    g(stackRepo, 'checkout', '-q', '-b', 'branch-b', oldATip)
    commitFile(stackRepo, 'b1.txt', 'b1\n', 'b1')
    const oldBTip = rev(stackRepo, 'HEAD')
    const stackWrite = makeWrite(stackRepo)
    // Restack 作用于当前分支：先在 branch-a 上把 A 变基到 main tip
    g(stackRepo, 'checkout', '-q', 'branch-a')
    const restackA = data(await restack(stackWrite, { dir: stackRepo, onto: stackMainTip, expectedHeadSha: oldATip, expectedBranch: 'branch-a' }))
    const newATip = restackA.newHeadSha
    assert.equal(restackA.replayed, 1)
    // 再切回 branch-b：B 接到新 A（from = 旧 A tip，即 B 原本的基底）
    g(stackRepo, 'checkout', '-q', 'branch-b')
    const restackB = data(await restack(stackWrite, {
      dir: stackRepo, onto: newATip, from: oldATip, expectedHeadSha: oldBTip, expectedBranch: 'branch-b'
    }))
    const newBTip = restackB.newHeadSha
    assert.equal(restackB.replayed, 1, `B 只应重放 b1 一个提交：${restackB.replayed}`)
    const bHistory = g(stackRepo, 'rev-list', newBTip)
    assert.ok(!bHistory.includes(oldATip), `B 的历史不得包含旧 A tip ${oldATip}`)
    assert.ok(bHistory.includes(newATip), 'B 的历史应包含新 A tip')
    assert.equal(Number(g(stackRepo, 'rev-list', '--count', `${newATip}..${newBTip}`)), 1, '新 A..B 只应有 b1')
    assert.deepEqual(g(stackRepo, 'log', '--format=%s', `${stackMainTip}..${newBTip}`).split('\n'), ['b1', 'a1'], '栈上说明顺序应正确')
    ok('④c 分支栈 --onto（B 接到新 A，历史不重复旧 A）')

    // ④d 冲突：返回 conflict + conflictKind rebase + conflictFiles，现场保留，abort 后回到原 HEAD
    const conflictRepo = initRepo('conflict')
    commitFile(conflictRepo, 'shared.txt', 'zero\n', 'base')
    commitFile(conflictRepo, 'shared.txt', 'main\n', 'main change')
    const conflictMainTip = rev(conflictRepo, 'HEAD')
    g(conflictRepo, 'checkout', '-q', '-b', 'conf-feature', rev(conflictRepo, 'HEAD~1'))
    commitFile(conflictRepo, 'shared.txt', 'feature\n', 'feature change')
    const conflictHead = rev(conflictRepo, 'HEAD')
    const conflictResult = await restack(makeWrite(conflictRepo), {
      dir: conflictRepo, onto: conflictMainTip, expectedHeadSha: conflictHead, expectedBranch: 'conf-feature'
    })
    assert.equal(conflictResult.ok, false)
    assert.equal(conflictResult.code, 'conflict', JSON.stringify(conflictResult))
    assert.equal(conflictResult.conflictKind, 'rebase')
    assert.ok(conflictResult.conflictFiles.includes('shared.txt'), `conflictFiles 应含 shared.txt：${JSON.stringify(conflictResult.conflictFiles)}`)
    const rebaseMergeDir = path.join(conflictRepo, '.git', 'rebase-merge')
    assert.ok(fs.existsSync(rebaseMergeDir), '冲突后应保留 rebase-merge 现场')
    g(conflictRepo, 'rebase', '--abort')
    assert.equal(rev(conflictRepo, 'HEAD'), conflictHead, 'abort 后 HEAD 应回到原位')
    assert.ok(!fs.existsSync(rebaseMergeDir), 'abort 后现场应清理')
    ok('④d 冲突现场（code=conflict/kind=rebase/conflictFiles/保留现场可 abort）')

    // ④e expectedHeadSha 不符 → stale-ref 且仓库无变化
    const staleRepo = initRepo('stale')
    commitFile(staleRepo, 'a.txt', 'a\n', 'base')
    commitFile(staleRepo, 'm1.txt', 'm1\n', 'm1')
    const staleMainTip = rev(staleRepo, 'HEAD')
    g(staleRepo, 'checkout', '-q', '-b', 'feat', rev(staleRepo, 'HEAD~1'))
    commitFile(staleRepo, 'f.txt', 'f\n', 'f')
    const staleHead = rev(staleRepo, 'HEAD')
    const staleResult = await restack(makeWrite(staleRepo), {
      dir: staleRepo, onto: staleMainTip, expectedHeadSha: staleMainTip, expectedBranch: 'feat'
    })
    assert.equal(staleResult.ok, false)
    assert.equal(staleResult.code, 'stale-ref', JSON.stringify(staleResult))
    assert.equal(rev(staleRepo, 'HEAD'), staleHead, 'stale-ref 后 HEAD 不得变化')
    assert.ok(!fs.existsSync(path.join(staleRepo, '.git', 'rebase-merge')), 'stale-ref 不得产生变基现场')
    // 脏工作区 → bad-request
    put(staleRepo, 'f.txt', 'dirty\n')
    const dirtyResult = await restack(makeWrite(staleRepo), {
      dir: staleRepo, onto: staleMainTip, expectedHeadSha: staleHead, expectedBranch: 'feat'
    })
    assert.equal(dirtyResult.ok, false)
    assert.equal(dirtyResult.code, 'bad-request')
    assert.match(dirtyResult.error, /工作区有未提交的改动/)
    g(staleRepo, 'checkout', '-q', '--', 'f.txt')
    ok('④e stale-ref（仓库无变化）与脏工作区 bad-request')

    // ④f updateRefs：范围内 follower 分支同步移动
    const versionMatch = /git version (\d+)\.(\d+)/i.exec(g(temp, '--version'))
    const updateRefsSupported = Number(versionMatch[1]) > 2 || (Number(versionMatch[1]) === 2 && Number(versionMatch[2]) >= 38)
    if (updateRefsSupported) {
      const upRepo = initRepo('update-refs')
      commitFile(upRepo, 'a.txt', 'a\n', 'base')
      commitFile(upRepo, 'm1.txt', 'm1\n', 'm1')
      const upMainTip = rev(upRepo, 'HEAD')
      g(upRepo, 'checkout', '-q', '-b', 'stack', rev(upRepo, 'HEAD~1'))
      commitFile(upRepo, 's1.txt', 's1\n', 's1')
      commitFile(upRepo, 's2.txt', 's2\n', 's2')
      const stackHead = rev(upRepo, 'HEAD')
      g(upRepo, 'branch', 'follower', stackHead)
      const upPlan = data(await planRestack(await makeCtx(upRepo), { dir: upRepo, onto: upMainTip }))
      assert.deepEqual([...upPlan.movableBranches].sort(), ['follower'], `movableBranches 应含 follower：${JSON.stringify(upPlan.movableBranches)}`)
      const upResult = data(await restack(makeWrite(upRepo), {
        dir: upRepo, onto: upMainTip, updateRefs: true, expectedHeadSha: stackHead, expectedBranch: 'stack'
      }))
      assert.equal(rev(upRepo, 'follower'), upResult.newHeadSha, '开启 updateRefs 后 follower 应跟随移动到新 HEAD')
      assert.notEqual(upResult.newHeadSha, stackHead)
      ok('④f updateRefs 同步移动范围内分支')
    } else {
      console.log('[skip] ④f 当前 git < 2.38 不支持 --update-refs')
    }

    // ④g skipped：与上游相同的补丁被跳过（git 2.49 在 stderr 打 skipped previously applied commit）
    const skipRepo = initRepo('skip')
    commitFile(skipRepo, 'f.txt', 'x\n', 'base')
    commitFile(skipRepo, 'f.txt', 'y\n', 'main y')
    const skipMainTip = rev(skipRepo, 'HEAD')
    g(skipRepo, 'checkout', '-q', '-b', 'feat', rev(skipRepo, 'HEAD~1'))
    commitFile(skipRepo, 'f.txt', 'y\n', 'feat y same patch')
    commitFile(skipRepo, 'g.txt', 'g\n', 'feat g')
    const skipHead = rev(skipRepo, 'HEAD')
    const skipResult = data(await restack(makeWrite(skipRepo), {
      dir: skipRepo, onto: skipMainTip, expectedHeadSha: skipHead, expectedBranch: 'feat'
    }))
    assert.equal(skipResult.skipped, 1, `应跳过 1 个已是上游内容的提交：${JSON.stringify(skipResult)}`)
    assert.equal(skipResult.replayed, 1, `实际重放应为 1 个提交：${JSON.stringify(skipResult)}`)
    assert.equal(g(skipRepo, 'show', 'HEAD:g.txt'), 'g', '重放的提交内容应保留')
    assert.match(skipResult.summary, /跳过 1 个/)
    ok('④g skipped 统计（same-patch 提交被跳过）')
  }

  console.log(`\n✅ GIT RESTACK SMOKE PASSED：${passed} 组全部通过`)
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

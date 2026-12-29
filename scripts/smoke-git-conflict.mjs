import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-conflict-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-conflict-'))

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

  const outfile = path.join(temp, 'conflict.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/conflict'`,
        `export * from './src/main/git-ui/commit'`,
        `export * from './src/main/git-ui/status'`,
        `export * from './src/main/git-ui/sync'`,
        `export * from './src/main/git-ui/log'`,
        `export * from './src/main/git-ui/guard'`,
        `export * from './src/main/git-ui/output'`,
        `export * from './src/main/git-ui/exec'`,
        `export * from './src/main/git-ui/index'`,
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

  const {
    detectConflictMarkers,
    scanWorktreeMarkers,
    conflictResolveSide,
    commitChanges,
    conflictContinue,
    conflictAbort,
    computeStagedToken,
    sync,
    GitWorkbenchService,
    GitOutput,
    runGitStream,
    detectConflict
  } = createRequire(import.meta.url)(outfile)

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  const data = (result) => { assert.equal(result.ok, true, result.error); return result.data }
  const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
  const put = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text)

  const initRepo = (name) => {
    const repo = path.join(temp, name)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    return repo
  }
  const makeService = (dirs) => new GitWorkbenchService({
    userData: temp,
    recentDirs: () => dirs,
    openPath: async () => '',
    trashItem: async (file) => { fs.unlinkSync(file) },
    showItemInFolder: () => {},
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: {},
    ai: { agents: [], presets: [], createTask: (input) => input, enqueueTask: async () => {} }
  })
  const makeWriteCtx = (repo, gitDir, output) => ({
    gitDir,
    git: (args, opts) => runGitStream(repo, args, { ...opts, repoDir: repo, ...(output ? { output } : {}) }),
    trashFile: async (file) => { fs.unlinkSync(file) },
    conflictKind: () => detectConflict(gitDir),
    ...(output ? { output } : {})
  })

  // =========================================================================
  // 1. detectConflictMarkers 纯函数：依次出现才算，乱序 / 缺失不算
  // =========================================================================
  {
    assert.equal(detectConflictMarkers(''), undefined)
    assert.equal(detectConflictMarkers('plain\ntext\n'), undefined)
    assert.equal(detectConflictMarkers('<<<<<<< HEAD\n=======\n>>>>>>> theirs\n').line, 1)
    assert.equal(detectConflictMarkers('x\n<<<<<<< HEAD\n=======\n>>>>>>> theirs\ny\n').line, 2)
    assert.equal(detectConflictMarkers('>>>>>>> theirs\n<<<<<<< HEAD\n=======\n'), undefined)
    assert.equal(detectConflictMarkers('<<<<<<< HEAD\n=======\n'), undefined)
    assert.equal(detectConflictMarkers('=======\n<<<<<<< HEAD\n>>>>>>> theirs\n'), undefined)
    console.log('✓ 1. 冲突标记纯函数（依次出现/乱序/缺失）通过')
  }

  // =========================================================================
  // 2. getConflictVersions：merge / rebase 标签、缺失一方
  // =========================================================================
  {
    const repo = initRepo('versions-repo')
    put(repo, 'f.txt', 'base\n')
    g(repo, 'add', 'f.txt'); g(repo, 'commit', '-qm', 'base')
    const svc = makeService([repo])

    // merge 冲突：ours = 当前分支，theirs = 被合并分支
    g(repo, 'switch', '-q', '-c', 'other')
    put(repo, 'f.txt', 'theirs\n'); g(repo, 'commit', '-qam', 'theirs change')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'f.txt', 'ours\n'); g(repo, 'commit', '-qam', 'ours change')
    assert.throws(() => g(repo, 'merge', '--no-edit', 'other'))
    const mv = data(await svc.conflictVersions({ dir: repo, file: 'f.txt' }))
    assert.equal(mv.base.text, 'base\n')
    assert.equal(mv.ours.text, 'ours\n')
    assert.equal(mv.theirs.text, 'theirs\n')
    assert.equal(mv.oursLabel, 'main')
    assert.equal(mv.theirsLabel, 'other')
    data(await svc.conflictAbort({ dir: repo, kind: 'merge' }))

    // rebase 冲突：ours 是目标分支，theirs 是正在重放的提交
    g(repo, 'switch', '-q', '-c', 'feature')
    put(repo, 'f.txt', 'feature\n'); g(repo, 'commit', '-qam', 'feature change')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'f.txt', 'main2\n'); g(repo, 'commit', '-qam', 'main change 2')
    g(repo, 'switch', '-q', 'feature')
    assert.throws(() => g(repo, 'rebase', 'main'))
    const rv = data(await svc.conflictVersions({ dir: repo, file: 'f.txt' }))
    assert.equal(rv.oursLabel, 'main')
    assert.match(rv.theirsLabel, /feature change/)
    assert.equal(rv.ours.text, 'main2\n')
    assert.equal(rv.theirs.text, 'feature\n')
    data(await svc.conflictAbort({ dir: repo, kind: 'rebase' }))
    await svc.dispose(0)
    console.log('✓ 2. getConflictVersions（merge/rebase 标签与三方内容）通过')

    // modify/delete：缺失的一方 exists=false
    const repo2 = initRepo('versions-delete-repo')
    put(repo2, 'd.txt', 'base\n'); g(repo2, 'add', 'd.txt'); g(repo2, 'commit', '-qm', 'base')
    g(repo2, 'switch', '-q', '-c', 'side')
    fs.unlinkSync(path.join(repo2, 'd.txt')); g(repo2, 'commit', '-qam', 'side delete')
    g(repo2, 'switch', '-q', 'main')
    put(repo2, 'd.txt', 'main change\n'); g(repo2, 'commit', '-qam', 'main change')
    assert.throws(() => g(repo2, 'merge', 'side'))
    const svc2 = makeService([repo2])
    const dv = data(await svc2.conflictVersions({ dir: repo2, file: 'd.txt' }))
    assert.equal(dv.ours.exists, true)
    assert.equal(dv.theirs.exists, false, '删除的一方应返回 exists=false')
    await svc2.dispose(0)
    console.log('✓ 2b. getConflictVersions（缺失一方）通过')
  }

  // =========================================================================
  // 3. status.markerFiles + stage(resolving) / commit 写入前冲突标记拦截
  // =========================================================================
  {
    const repo = initRepo('markers-repo')
    put(repo, 'a.txt', 'base\n'); g(repo, 'add', 'a.txt'); g(repo, 'commit', '-qm', 'base')
    const svc = makeService([repo])
    put(repo, 'a.txt', '<<<<<<< HEAD\n=======\n>>>>>>> theirs\n')
    const st = data(await svc.status(repo))
    assert.deepEqual(st.markerFiles, ['a.txt'])

    const r1 = await svc.stage({ dir: repo, files: ['a.txt'], resolving: true })
    code(r1, 'conflict')
    assert.deepEqual(r1.markerFiles, [{ path: 'a.txt', line: 1 }])
    data(await svc.stage({ dir: repo, files: ['a.txt'], resolving: true, allowConflictMarkers: true }))

    const r2 = await svc.commit({ dir: repo, message: 'has markers' })
    code(r2, 'conflict')
    assert.deepEqual(r2.markerFiles, [{ path: 'a.txt', line: 1 }])
    data(await svc.commit({ dir: repo, message: 'has markers', allowConflictMarkers: true }))
    assert.equal(g(repo, 'log', '-1', '--format=%s'), 'has markers')
    await svc.dispose(0)
    console.log('✓ 3. status.markerFiles + stage/commit 冲突标记拦截通过')
  }

  // =========================================================================
  // 4. conflictResolveSide：内容冲突、modify/delete 删除一方、stash pop、备份
  // =========================================================================
  {
    const repo = initRepo('resolve-repo')
    put(repo, 'f.txt', 'base\n'); g(repo, 'add', 'f.txt'); g(repo, 'commit', '-qm', 'base')
    const gitDir = g(repo, 'rev-parse', '--absolute-git-dir')
    const svc = makeService([repo])

    // modify/delete：选中删除的一方 → 执行删除并标记已解决
    g(repo, 'switch', '-q', '-c', 'side')
    fs.unlinkSync(path.join(repo, 'f.txt')); g(repo, 'commit', '-qam', 'side delete')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'f.txt', 'main change\n'); g(repo, 'commit', '-qam', 'main change')
    assert.throws(() => g(repo, 'merge', 'side'))
    const del = data(await svc.conflictResolveSide({ dir: repo, file: 'f.txt', side: 'theirs', markResolved: true }))
    assert.equal(del.staged, true)
    assert.equal(fs.existsSync(path.join(repo, 'f.txt')), false, '选中删除的一方应删除文件')
    assert.equal(g(repo, 'ls-files', '--unmerged'), '', '删除后应无未合并条目')
    data(await svc.conflictAbort({ dir: repo, kind: 'merge' }))

    // stash pop（无操作标志，仅索引未合并）也能选边
    put(repo, 's.txt', 'base\n'); g(repo, 'add', 's.txt'); g(repo, 'commit', '-qm', 'add s')
    put(repo, 's.txt', 'local\n'); g(repo, 'stash', 'push', '-qm', 'local')
    put(repo, 's.txt', 'committed\n'); g(repo, 'commit', '-qam', 'committed')
    assert.throws(() => g(repo, 'stash', 'pop'))
    assert.equal(data(await svc.status(repo)).conflictKind, undefined, 'stash pop 冲突不应有操作标志')
    assert.deepEqual(data(await svc.status(repo)).conflictFiles, ['s.txt'])
    data(await svc.conflictResolveSide({ dir: repo, file: 's.txt', side: 'ours', markResolved: true }))
    assert.equal(fs.readFileSync(path.join(repo, 's.txt'), 'utf8'), 'committed\n')

    // 覆盖前若工作区文件含手工修改 → output.backup 备份（直接调用，验证 WriteContext.output 接线）
    g(repo, 'switch', '-q', '-c', 'topic')
    put(repo, 'b.txt', 'topic\n'); g(repo, 'add', 'b.txt'); g(repo, 'commit', '-qm', 'topic b')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'b.txt', 'main\n'); g(repo, 'add', 'b.txt'); g(repo, 'commit', '-qm', 'main b')
    assert.throws(() => g(repo, 'merge', 'topic'))
    put(repo, 'b.txt', '<<<<<<< HEAD\nmain\n=======\ntopic\n>>>>>>> topic\n') // 手工改动的冲突现场
    const output = new GitOutput(temp)
    const ctx = makeWriteCtx(repo, gitDir, output)
    const backed = data(await conflictResolveSide(ctx, { dir: repo, file: 'b.txt', side: 'ours', markResolved: true }))
    assert.ok(backed.backupPath, '覆盖手工改动前应返回 backupPath')
    assert.match(fs.readFileSync(backed.backupPath, 'utf8'), /^<<<<<<< HEAD\nmain\n=======\ntopic/, '备份应是覆盖前的原内容')
    output.dispose()
    data(await svc.conflictAbort({ dir: repo, kind: 'merge' }))
    await svc.dispose(0)
    console.log('✓ 4. conflictResolveSide（删除一方 / stash pop / 覆盖备份）通过')
  }

  // =========================================================================
  // 5. stagedToken：status 返回稳定 token，commit 前重算，不一致 stale-ref
  // =========================================================================
  {
    const repo = initRepo('token-repo')
    put(repo, 'a.txt', 'base\n'); g(repo, 'add', 'a.txt'); g(repo, 'commit', '-qm', 'base')
    const svc = makeService([repo])
    put(repo, 'a.txt', 'changed\n'); g(repo, 'add', 'a.txt')
    const st = data(await svc.status(repo))
    assert.match(st.stagedToken, /^[0-9a-f]{64}$/)
    // 稳定：同一暂存内容两次 token 一致
    assert.equal(st.stagedToken, await computeStagedToken((args, opts) => runGitStream(repo, args, { ...opts, repoDir: repo })))
    data(await svc.commit({ dir: repo, message: 'c1', expectedStagedToken: st.stagedToken }))

    // 暂存内容变化后，用旧 token 提交 → stale-ref
    put(repo, 'a.txt', 'changed-again\n'); g(repo, 'add', 'a.txt')
    code(await svc.commit({ dir: repo, message: 'c2', expectedStagedToken: st.stagedToken }), 'stale-ref')
    const st2 = data(await svc.status(repo))
    data(await svc.commit({ dir: repo, message: 'c2', expectedStagedToken: st2.stagedToken }))
    await svc.dispose(0)
    console.log('✓ 5. stagedToken（稳定哈希 / 提交前重算 / stale-ref）通过')
  }

  // =========================================================================
  // 6. rebase 继续：不再自动 --skip（emptyStep / skipEmpty）、未暂存改动拦截
  // =========================================================================
  {
    const repo = initRepo('rebase-repo')
    put(repo, 'a.txt', 'v1\n'); g(repo, 'add', 'a.txt'); g(repo, 'commit', '-qm', 'base')
    const gitDir = g(repo, 'rev-parse', '--absolute-git-dir')

    // 6a. 真实变基：解决后与目标相同。新版 Git 的 --continue 会静默丢弃，必须先询问
    for (const kind of ['rebase', 'cherry-pick']) {
      const er = initRepo('empty-' + kind)
      put(er, 'e.txt', 'base\n'); g(er, 'add', 'e.txt'); g(er, 'commit', '-qm', 'base')
      g(er, 'switch', '-q', '-c', 'feat'); put(er, 'e.txt', 'feat\n'); g(er, 'commit', '-qam', 'feat subject')
      const featSha = g(er, 'rev-parse', 'HEAD')
      g(er, 'switch', '-q', 'main'); put(er, 'e.txt', 'main\n'); g(er, 'commit', '-qam', 'main')
      if (kind === 'rebase') { g(er, 'switch', '-q', 'feat'); assert.throws(() => g(er, 'rebase', 'main')) }
      else assert.throws(() => g(er, 'cherry-pick', 'feat'))
      const es = makeService([er])
      data(await es.conflictResolveSide({ dir: er, file: 'e.txt', side: 'ours', markResolved: true }))
      const asked = await es.conflictContinue({ dir: er, kind })
      code(asked, 'conflict')
      assert.deepEqual(asked.emptyStep, { sha: featSha, subject: 'feat subject' })
      assert.equal(data(await es.status(er)).conflictKind, kind, '询问时不得推进')
      data(await es.conflictContinue({ dir: er, kind, skipEmpty: true }))
      assert.equal(data(await es.status(er)).conflictKind, undefined)
      await es.dispose(0)
    }

    // 6b. 未暂存的已跟踪改动 → conflict 并列出文件
    g(repo, 'switch', '-q', '-c', 'feature')
    put(repo, 'a.txt', 'v3\n'); g(repo, 'commit', '-qam', 'feat v3')
    g(repo, 'switch', '-q', 'main')
    put(repo, 'a.txt', 'v2\n'); g(repo, 'commit', '-qam', 'main v2')
    g(repo, 'switch', '-q', 'feature')
    assert.throws(() => g(repo, 'rebase', 'main'))
    const svc = makeService([repo])
    data(await svc.conflictResolveSide({ dir: repo, file: 'a.txt', side: 'ours', markResolved: true }))
    put(repo, 'a.txt', 'v2-extra\n') // 解决后又产生未暂存改动
    const dirtyRes = await svc.conflictContinue({ dir: repo, kind: 'rebase' })
    code(dirtyRes, 'conflict')
    assert.deepEqual(dirtyRes.conflictFiles, ['a.txt'])
    data(await svc.conflictAbort({ dir: repo, kind: 'rebase' }))
    await svc.dispose(0)
    console.log('✓ 6. rebase 继续（emptyStep / skipEmpty / 未暂存改动拦截）通过')
  }

  // =========================================================================
  // 7. 拉取来源核验 + 自动贮藏恢复冲突 + 推送未合并拒绝
  // =========================================================================
  {
    const bare = path.join(temp, 'sync-remote.git')
    fs.mkdirSync(bare)
    g(bare, 'init', '-q', '--bare', '-b', 'main')
    const peer = path.join(temp, 'sync-peer')
    execFileSync('git', ['clone', '-q', bare, peer], { stdio: 'pipe' })
    g(peer, 'config', 'user.name', 'P'); g(peer, 'config', 'user.email', 'p@example.invalid')
    put(peer, 'f.txt', 'base\n'); g(peer, 'add', 'f.txt'); g(peer, 'commit', '-qm', 'base'); g(peer, 'push', '-q', '-u', 'origin', 'main')

    const repo = path.join(temp, 'sync-local')
    execFileSync('git', ['clone', '-q', bare, repo], { stdio: 'pipe' })
    g(repo, 'config', 'user.name', 'L'); g(repo, 'config', 'user.email', 'l@example.invalid')
    const gitDir = g(repo, 'rev-parse', '--absolute-git-dir')
    const makeCtx = () => makeWriteCtx(repo, gitDir)

    // 7a. 自动贮藏恢复冲突：本地脏改动与远端冲突 → 返回 conflict + conflictFiles，且贮藏保留
    put(peer, 'f.txt', 'remote change\n'); g(peer, 'commit', '-qam', 'remote'); g(peer, 'push', '-q', 'origin', 'main')
    g(repo, 'fetch', '-q', 'origin')
    put(repo, 'f.txt', 'local dirty\n')
    const autostash = await sync(makeCtx(), { dir: repo, op: 'pull', pullMode: 'merge' })
    assert.equal(autostash.ok, false, JSON.stringify(autostash))
    assert.equal(autostash.code, 'conflict')
    assert.deepEqual(autostash.conflictFiles, ['f.txt'])
    assert.match(autostash.error, /贮藏已保留/)
    assert.notEqual(g(repo, 'stash', 'list').trim(), '', '原贮藏应保留')
    // 清理冲突现场
    g(repo, 'checkout', '--theirs', '--', 'f.txt'); g(repo, 'add', 'f.txt'); g(repo, 'stash', 'drop', '-q')

    // 7b-1. 上游 topic 被删但 main 仍在：不得改用 main
    g(repo, 'reset', '-q', '--hard', 'HEAD')
    g(peer, 'push', '-q', 'origin', 'main:refs/heads/topic')
    g(repo, 'fetch', '-q', 'origin'); g(repo, 'switch', '-q', '-c', 'topic', '--track', 'origin/topic')
    g(bare, 'branch', '-D', 'topic')
    put(peer, 'only-main.txt', 'x\n'); g(peer, 'add', '.'); g(peer, 'commit', '-qm', 'only main'); g(peer, 'push', '-q', 'origin', 'main')
    const topicHead = g(repo, 'rev-parse', 'HEAD')
    for (const prune of ['false', 'true']) {
      g(repo, 'config', 'fetch.prune', prune)
      const gone = await sync(makeCtx(), { dir: repo, op: 'pull', pullMode: 'merge' })
      assert.equal(gone.ok, false); assert.match(gone.error, /topic 已删除/)
      assert.equal(g(repo, 'rev-parse', 'HEAD'), topicHead)
    }
    g(repo, 'switch', '-q', 'main')

    // 7b. 远端分支删除：拉取应停止并提示重新设置上游
    g(repo, 'reset', '-q', '--hard', 'HEAD')
    g(bare, 'branch', '-D', 'main')
    const deleted = await sync(makeCtx(), { dir: repo, op: 'pull', pullMode: 'ff-only' })
    assert.equal(deleted.ok, false)
    assert.match(deleted.error, /重新设置上游/)

    // 7c. 没有 fetch 映射：外部 fetch 覆写 FETCH_HEAD 后仍合入本轮私有引用
    const repo2 = path.join(temp, 'sync-norefs')
    execFileSync('git', ['clone', '-q', bare, repo2], { stdio: 'pipe' })
    g(repo2, 'config', 'user.name', 'L'); g(repo2, 'config', 'user.email', 'l@example.invalid')
    // 远端 main 已被删，重建
    // 重建远端 main：从 repo2 推一个提交
    g(repo2, 'config', '--unset-all', 'remote.origin.fetch')
    g(repo2, 'config', 'branch.main.remote', 'origin')
    g(repo2, 'config', 'branch.main.merge', 'refs/heads/main')
    put(repo2, 'g.txt', 'new\n'); g(repo2, 'add', 'g.txt'); g(repo2, 'commit', '-qm', 'new')
    g(repo2, 'push', '-q', 'origin', 'main')
    const distractor = g(repo2, 'rev-parse', 'HEAD')
    g(peer, 'fetch', '-q', 'origin', 'main'); g(peer, 'reset', '-q', '--hard', 'FETCH_HEAD')
    g(peer, 'commit', '--allow-empty', '-qm', 'private fetch target')
    const fetchedSha = g(peer, 'rev-parse', 'HEAD')
    g(peer, 'push', '-q', 'origin', 'main')
    g(peer, 'reset', '-q', '--hard', distractor)
    const gitDir2 = g(repo2, 'rev-parse', '--absolute-git-dir')
    const fetchArgs = []
    const spyCtx = {
      gitDir: gitDir2,
      conflictKind: () => detectConflict(gitDir2),
      git: async (args, opts) => {
        const result = await runGitStream(repo2, args, { ...opts, repoDir: repo2 })
        if (args.includes('fetch')) {
          fetchArgs.push([...args])
          g(repo2, 'fetch', '-q', '--', peer, 'refs/heads/main')
          assert.equal(g(repo2, 'rev-parse', 'FETCH_HEAD'), distractor)
        }
        return result
      }
    }
    const okPull = await sync(spyCtx, { dir: repo2, op: 'pull', pullMode: 'ff-only' })
    assert.equal(okPull.ok, true, okPull.error)
    const fetchCmd = fetchArgs.find((args) => args.includes('fetch'))
    assert.ok(fetchCmd, '应执行 fetch')
    assert.ok(fetchCmd.includes('--no-write-fetch-head') && fetchCmd.includes('--no-tags'))
    const fetchHash = createHash('sha256').update(gitDir2 + 'origin' + 'refs/heads/main').digest('hex').slice(0, 16)
    assert.equal(fetchCmd.at(-1), `refs/heads/main:refs/agentdeck/fetch/${fetchHash}`)
    assert.equal(g(repo2, 'rev-parse', 'HEAD'), fetchedSha)
    assert.equal(g(repo2, 'rev-parse', 'FETCH_HEAD'), distractor)
    assert.equal(g(repo2, 'for-each-ref', 'refs/agentdeck/fetch'), '', '拉取后必须清理私有引用')
    const failedPull = await sync({
      ...spyCtx,
      git: (args, opts) => args[0] === 'rev-parse' && args.at(-1).startsWith('refs/agentdeck/fetch/')
        ? Promise.resolve({ ok: false, code: 128, stdout: '', stderr: 'cannot resolve test ref' })
        : spyCtx.git(args, opts)
    }, { dir: repo2, op: 'pull', pullMode: 'ff-only' })
    assert.equal(failedPull.ok, false)
    assert.equal(g(repo2, 'for-each-ref', 'refs/agentdeck/fetch'), '', '解析失败也必须清理私有引用')
    console.log('✓ 7. 拉取来源核验 + 自动贮藏恢复冲突 + 推送未合并拒绝（拉取部分）通过')

    // 7d. 推送入口遇到未合并索引一律拒绝
    const repo3 = initRepo('sync-push-unmerged')
    put(repo3, 'x.txt', 'base\n'); g(repo3, 'add', 'x.txt'); g(repo3, 'commit', '-qm', 'base')
    g(repo3, 'switch', '-q', '-c', 'side')
    put(repo3, 'x.txt', 'side\n'); g(repo3, 'commit', '-qam', 'side')
    g(repo3, 'switch', '-q', 'main')
    put(repo3, 'x.txt', 'main\n'); g(repo3, 'commit', '-qam', 'main')
    assert.throws(() => g(repo3, 'merge', 'side'))
    const gitDir3 = g(repo3, 'rev-parse', '--absolute-git-dir')
    g(repo3, 'remote', 'add', 'origin', bare)
    const pushCtx = makeWriteCtx(repo3, gitDir3)
    const pushRes = await sync(pushCtx, { dir: repo3, op: 'push', previewPush: true })
    assert.equal(pushRes.ok, false)
    assert.equal(pushRes.code, 'conflict')
    assert.deepEqual(pushRes.conflictFiles, ['x.txt'])
    console.log('✓ 7d. 推送入口未合并索引拒绝通过')
  }

  // =========================================================================
  // 8. 硬重置：执行前找出会被覆盖的未跟踪文件（含忽略、目录/文件遮挡）
  // =========================================================================
  {
    const repo = initRepo('reset-repo')
    put(repo, 'foo.txt', 'tracked\n'); g(repo, 'add', 'foo.txt'); g(repo, 'commit', '-qm', 'base')
    put(repo, 'bar.txt', 'tracked-bar\n'); g(repo, 'add', 'bar.txt'); g(repo, 'commit', '-qm', 'two')
    const svc = makeService([repo])

    // 直接覆盖：目标跟踪的路径上存在未跟踪（且被忽略）文件
    g(repo, 'rm', '-q', '--cached', 'foo.txt')
    put(repo, 'foo.txt', 'my-precious\n')
    put(repo, '.gitignore', 'foo.txt\n')
    const denied = await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard' })
    code(denied, 'git-failed')
    assert.ok(denied.overwriteFiles.includes('foo.txt'), `应列出 foo.txt：${JSON.stringify(denied.overwriteFiles)}`)
    assert.ok(/^[0-9a-f]{64}$/.test(denied.overwriteToken), `首次返回应附 sha256 清单标识：${denied.overwriteToken}`)
    assert.equal(fs.readFileSync(path.join(repo, 'foo.txt'), 'utf8'), 'my-precious\n', '拒绝时不得覆盖')
    // 确认期间目标树另一个跟踪路径也变成未跟踪：旧 token 重试必须被拒，返回含新文件的清单与新标识
    g(repo, 'rm', '-q', '--cached', 'bar.txt')
    const changed = await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: denied.overwriteToken })
    code(changed, 'git-failed')
    assert.equal(changed.error, '待覆盖文件清单已变化，请重新确认')
    assert.ok(changed.overwriteFiles.includes('bar.txt'), `新清单应含确认期间新增的文件：${JSON.stringify(changed.overwriteFiles)}`)
    assert.notEqual(changed.overwriteToken, denied.overwriteToken, '清单变化后标识必须变化')
    assert.equal(fs.readFileSync(path.join(repo, 'foo.txt'), 'utf8'), 'my-precious\n', '清单变化时不得覆盖')
    // 重试回传最新返回的标识且清单未变则放行
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: changed.overwriteToken }))
    assert.equal(fs.readFileSync(path.join(repo, 'foo.txt'), 'utf8'), 'tracked\n')

    // 普通未跟踪文件（未被忽略）同样要拦截，无关的未跟踪文件不拦
    put(repo, 'plain.txt', 'v\n'); g(repo, 'add', 'plain.txt'); g(repo, 'commit', '-qm', 'plain')
    const plainSha = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'reset', '-q', '--hard', 'HEAD~1')
    put(repo, 'plain.txt', 'mine\n'); put(repo, 'unrelated.txt', 'keep\n')
    const plain = await svc.commitOp({ dir: repo, op: 'reset', commitSha: plainSha, resetMode: 'hard' })
    assert.deepEqual(plain.overwriteFiles, ['plain.txt'])
    assert.ok(/^[0-9a-f]{64}$/.test(plain.overwriteToken), '拦截时必须返回清单标识')
    fs.unlinkSync(path.join(repo, 'plain.txt'))
    // 清单复扫为空则直接放行（无需 token）
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: plainSha, resetMode: 'hard' }))
    assert.equal(fs.readFileSync(path.join(repo, 'unrelated.txt'), 'utf8'), 'keep\n')

    // 目录遮挡文件：目标 foo2.txt 是文件，工作区却有未跟踪目录 foo2.txt/
    put(repo, 'foo2.txt', 'tracked2\n'); g(repo, 'add', 'foo2.txt'); g(repo, 'commit', '-qm', 'add foo2')
    g(repo, 'rm', '-q', '--cached', 'foo2.txt')
    fs.unlinkSync(path.join(repo, 'foo2.txt'))
    fs.mkdirSync(path.join(repo, 'foo2.txt'))
    put(repo, 'foo2.txt/bar.txt', 'inside\n')
    const obstructed = await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard' })
    code(obstructed, 'git-failed')
    assert.ok(obstructed.overwriteFiles.some((f) => f === 'foo2.txt/bar.txt'), `应列出被遮挡的文件：${JSON.stringify(obstructed.overwriteFiles)}`)
    // 重试不带标识不得放行（防止确认期间清单被换）
    const noToken = await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard', allowOverwriteUntracked: true })
    code(noToken, 'git-failed')
    assert.equal(noToken.error, '待覆盖文件清单已变化，请重新确认')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: g(repo, 'rev-parse', 'HEAD'), resetMode: 'hard', allowOverwriteUntracked: true, overwriteToken: obstructed.overwriteToken }))
    assert.equal(fs.existsSync(path.join(repo, 'foo2.txt/bar.txt')), false)
    await svc.dispose(0)
    console.log('✓ 8. 硬重置覆盖未跟踪文件（忽略 / 目录遮挡）通过')
  }

  console.log('✅ GIT CONFLICT / COMMIT / SYNC SAFETY SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

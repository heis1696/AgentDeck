// Git 工作台操作日志与撤销 smoke：write() 漏斗快照差分、破坏性操作快照引用、opUndo 预检与事务恢复、
// 游离 HEAD / 分支切换、stale-ref 拒绝、脏工作区只恢复引用、持久化与 200 条上限、摘要与命令日志脱敏、
// update-ref --stdin 事务原子性、SHA-256 仓库、撤销普通提交保留改动（含首个提交）、未跟踪碰撞不 reset、
// 盘上条目被篡改时拒绝、撤销自身的快照引用与重做。
// 真实临时仓库 + esbuild 直连打包 src/main/git-ui/index.ts + electron stub，做法同 smoke-git-rebase.mjs。
// 所有仓库与运行时临时目录都建在名字含空格的目录里；隔离 HOME/GIT_CONFIG。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-oplog-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-oplog-'))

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

  const outfile = path.join(temp, 'git-oplog.cjs')
  await build({
    stdin: {
      contents: [
        `export * from './src/main/git-ui/index'`,
        `export * from './src/main/git-ui/op-log'`,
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

  const { GitWorkbenchService, GitOpLog, applyRefTransaction, runGitStream } = createRequire(import.meta.url)(outfile)

  const g = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
  // 预期失败的 git 调用（如撤销后引用不存在）：失败返回空串
  const gOpt = (cwd, ...args) => { try { return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd() } catch { return '' } }
  const data = (result) => { assert.equal(result.ok, true, result.error); return result.data }
  const code = (result, value) => { assert.equal(result.ok, false); assert.equal(result.code, value, JSON.stringify(result)) }
  const put = (cwd, name, text) => fs.writeFileSync(path.join(cwd, name), text)
  const commitFile = (cwd, name, text, message) => { put(cwd, name, text); g(cwd, 'add', name); g(cwd, 'commit', '-qm', message) }
  const content = (cwd, name) => fs.readFileSync(path.join(cwd, name), 'utf8')
  const fakeSha = (seed) => createHash('sha256').update(`oplog-smoke-${seed}`).digest('hex')
  const initRepo = (name) => {
    const repo = path.join(spacedRoot, name)
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    return repo
  }
  const allDirs = []
  const addRepo = (repo) => { allDirs.push(repo); return repo }
  const makeDeps = () => ({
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
  let svc = new GitWorkbenchService(makeDeps())
  // 最新一条匹配 reason 的条目
  const latest = async (repo, reason) => {
    const entries = data(await svc.opLog(repo)).entries
    return entries.find(entry => entry.reason === reason)
  }

  // =========================================================================
  // (1) commit 条目：reason/ok/refs/head/undoable/summary + stage 条目不可撤销 + 最新在前
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-commit'))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    const before = g(repo, 'rev-parse', 'HEAD')
    put(repo, 'a.txt', 'a\n')
    data(await svc.stage({ dir: repo, files: ['a.txt'] }))
    data(await svc.commit({ dir: repo, message: 'op1' }))
    const after = g(repo, 'rev-parse', 'HEAD')
    const entries = data(await svc.opLog(repo)).entries
    assert.ok(entries.length >= 2, `应有 stage + commit 两条：${entries.length}`)
    assert.ok(entries[0].ts >= entries[entries.length - 1].ts, '日志应最新在前')
    const commitEntry = entries.find(entry => entry.reason === 'commit')
    assert.ok(commitEntry, '应记录 commit 条目')
    assert.equal(commitEntry.ok, true)
    assert.equal(commitEntry.undoable, true, 'commit 应可撤销')
    assert.equal(commitEntry.undoBlocked, undefined)
    assert.ok(commitEntry.summary.includes('提交'), `summary 应含「提交」：${commitEntry.summary}`)
    assert.equal(commitEntry.branch, 'main')
    assert.equal(commitEntry.headRefBefore, 'refs/heads/main')
    assert.equal(commitEntry.headRefAfter, 'refs/heads/main')
    assert.equal(commitEntry.headBefore, before)
    assert.equal(commitEntry.headAfter, after)
    const mainRef = commitEntry.refs.find(ref => ref.ref === 'refs/heads/main')
    assert.ok(mainRef, `refs 应含 refs/heads/main：${JSON.stringify(commitEntry.refs)}`)
    assert.equal(mainRef.before, before)
    assert.equal(mainRef.after, after)
    const stageEntry = entries.find(entry => entry.reason === 'stage')
    assert.ok(stageEntry, '应记录 stage 条目')
    assert.equal(stageEntry.undoable, false)
    assert.equal(stageEntry.undoBlocked, '没有引用变化')
    assert.ok(commitEntry.ts >= stageEntry.ts)
    console.log('✓ (1) commit 条目（reason/ok/refs/head/undoable/summary/最新在前 + stage 不可撤销）通过')
  }

  // =========================================================================
  // (2) 删除分支：快照引用 + 撤销恢复 + undone/undoes + 重做（撤销撤销条目）
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-delbranch'))
    commitFile(repo, 'b.txt', 'b\n', 'base')
    g(repo, 'checkout', '-qb', 'feat')
    commitFile(repo, 'f.txt', 'f\n', 'feat-work')
    const featSha = g(repo, 'rev-parse', 'refs/heads/feat')
    g(repo, 'checkout', '-q', 'main')
    data(await svc.branchOp({ dir: repo, op: 'delete', name: 'feat', force: true }))
    assert.equal(gOpt(repo, 'rev-parse', '--verify', '-q', 'refs/heads/feat'), '', '分支应已删除')
    const delEntry = await latest(repo, 'branch-op')
    assert.ok(delEntry, '应记录 branch-op 条目')
    assert.ok(delEntry.summary.includes('删除分支') && delEntry.summary.includes('feat'), `summary：${delEntry.summary}`)
    const delRef = delEntry.refs.find(ref => ref.ref === 'refs/heads/feat')
    assert.ok(delRef && delRef.before === featSha && delRef.after === '', `被删引用差分：${JSON.stringify(delEntry.refs)}`)
    assert.equal(delEntry.snapshotRef, `refs/agentdeck/oplog/${delEntry.id}`, '破坏性删除应建快照引用')
    assert.equal(g(repo, 'rev-parse', delEntry.snapshotRef), delEntry.headBefore, '快照引用应指向操作前 HEAD')
    // refs() 与 log() 不泄漏 agentdeck/oplog
    assert.ok(!JSON.stringify(data(await svc.refs(repo))).includes('agentdeck/oplog'), 'refs() 不得包含 agentdeck/oplog')
    assert.ok(!JSON.stringify(data(await svc.log({ dir: repo }))).includes('agentdeck/oplog'), 'log() 不得包含 agentdeck/oplog')

    // 撤销：分支恢复、原条目 undone、撤销条目 undoes、HEAD 未动文件未同步
    const undoRes = data(await svc.opUndo({ dir: repo, id: delEntry.id }))
    assert.ok(undoRes.restored.includes('refs/heads/feat'), `restored：${JSON.stringify(undoRes.restored)}`)
    assert.equal(g(repo, 'rev-parse', 'refs/heads/feat'), featSha, '撤销后分支应恢复')
    assert.equal(undoRes.filesSynced, false, 'HEAD 未变化不得同步文件')
    assert.ok(undoRes.note, 'filesSynced=false 应有说明')
    const entries = data(await svc.opLog(repo)).entries
    const origEntry = entries.find(entry => entry.id === delEntry.id)
    assert.ok(origEntry.undone > 0, '原条目应标记 undone')
    const undoEntry = entries[0]
    assert.equal(undoEntry.reason, 'op-undo')
    assert.equal(undoEntry.undoes, delEntry.id, '撤销条目 undoes 应指向原条目')
    assert.ok(undoEntry.summary.includes('撤销操作') && undoEntry.summary.includes('删除分支'), `撤销摘要：${undoEntry.summary}`)
    assert.ok(undoEntry.refs.some(ref => ref.ref === 'refs/heads/feat' && ref.before === '' && ref.after === featSha), `撤销差分：${JSON.stringify(undoEntry.refs)}`)
    assert.equal(undoEntry.headBefore, undoEntry.headAfter, '撤销删除分支不得移动 HEAD')
    assert.equal(undoEntry.undoable, true, '撤销条目应可再撤销（重做）')

    // 重做 = 撤销撤销条目：分支再次删除
    const redoRes = data(await svc.opUndo({ dir: repo, id: undoEntry.id }))
    assert.equal(gOpt(repo, 'rev-parse', '--verify', '-q', 'refs/heads/feat'), '', '重做后分支应再次删除')
    assert.ok(!redoRes.restored.includes('refs/heads/feat'), `重做是删除而非恢复：${JSON.stringify(redoRes.restored)}`)
    console.log('✓ (2) 删除分支（快照引用/撤销恢复/undone-undoes/refs-log 不泄漏/重做）通过')
  }

  // =========================================================================
  // (3) reset --hard 后撤销（工作区干净）：文件内容回到 reset 前，filesSynced=true
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-reset'))
    commitFile(repo, 'r.txt', 'v1\n', 'r1')
    const r1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'r.txt', 'v2\n', 'r2')
    const r2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'hard' }))
    assert.equal(content(repo, 'r.txt'), 'v1\n', 'reset --hard 应回退文件')
    const resetEntry = await latest(repo, 'commit-op')
    assert.ok(resetEntry.summary.includes('重置分支') && resetEntry.summary.includes(r1.slice(0, 7)), `summary：${resetEntry.summary}`)
    assert.equal(resetEntry.headBefore, r2)
    assert.equal(resetEntry.headAfter, r1)
    assert.ok(resetEntry.snapshotRef, 'reset --hard 应建快照引用')
    const mainRef = resetEntry.refs.find(ref => ref.ref === 'refs/heads/main')
    assert.ok(mainRef && mainRef.before === r2 && mainRef.after === r1, `引用差分：${JSON.stringify(resetEntry.refs)}`)
    const undoRes = data(await svc.opUndo({ dir: repo, id: resetEntry.id }))
    assert.equal(undoRes.filesSynced, true, '干净工作区应同步文件')
    assert.ok(undoRes.restored.includes('refs/heads/main'))
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), r2, '撤销后分支应回到 reset 前')
    assert.equal(content(repo, 'r.txt'), 'v2\n', '撤销后文件内容应回到 reset 前')
    console.log('✓ (3) reset --hard 撤销（干净工作区文件回滚 filesSynced=true）通过')
  }

  // =========================================================================
  // (4) 变基（branchOp rebase）后撤销：heads/main 前后值正确，撤销后恢复
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-rebase'))
    commitFile(repo, 'base.txt', 'base\n', 'base')
    g(repo, 'checkout', '-qb', 'src')
    commitFile(repo, 's.txt', 's\n', 's1')
    g(repo, 'checkout', '-q', 'main')
    commitFile(repo, 'm.txt', 'm\n', 'm1')
    const m1 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.branchOp({ dir: repo, op: 'rebase', name: 'src' }))
    const rebased = g(repo, 'rev-parse', 'HEAD')
    assert.notEqual(rebased, m1, '变基应移动 main')
    const rebaseEntry = await latest(repo, 'branch-op')
    assert.ok(rebaseEntry.summary.includes('变基分支'), `summary：${rebaseEntry.summary}`)
    assert.ok(rebaseEntry.snapshotRef, '变基应建快照引用')
    const mainRef = rebaseEntry.refs.find(ref => ref.ref === 'refs/heads/main')
    assert.ok(mainRef && mainRef.before === m1 && mainRef.after === rebased, `引用差分：${JSON.stringify(rebaseEntry.refs)}`)
    const undoRes = data(await svc.opUndo({ dir: repo, id: rebaseEntry.id }))
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), m1, '撤销后 main 应回到变基前')
    assert.equal(undoRes.filesSynced, true)
    assert.ok(!fs.existsSync(path.join(repo, 's.txt')), '撤销后变基带来的文件应消失')
    assert.ok(fs.existsSync(path.join(repo, 'm.txt')))
    console.log('✓ (4) 变基撤销（main 前后值/文件同步）通过')
  }

  // =========================================================================
  // (5) 撤销被拒：外部 git commit 移动分支 → stale-ref + undoConflicts，分支保持外部提交
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-stale'))
    commitFile(repo, 'x.txt', 'v1\n', 'x1')
    const x1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'x.txt', 'v2\n', 'x2')
    const x2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: x1, resetMode: 'hard' }))
    const resetEntry = await latest(repo, 'commit-op')
    put(repo, 'e.txt', 'external\n')
    g(repo, 'add', 'e.txt')
    g(repo, 'commit', '-qm', 'external')
    const external = g(repo, 'rev-parse', 'HEAD')
    const rejected = await svc.opUndo({ dir: repo, id: resetEntry.id })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'stale-ref')
    assert.ok(rejected.undoConflicts?.length, `应有 undoConflicts：${JSON.stringify(rejected)}`)
    assert.equal(rejected.undoConflicts[0].ref, 'refs/heads/main')
    assert.equal(rejected.undoConflicts[0].expected, x1, 'expected 应为日志记录的操作后值')
    assert.equal(rejected.undoConflicts[0].actual, external)
    assert.equal(g(repo, 'rev-parse', 'HEAD'), external, '分支应保持外部提交')
    const entries = data(await svc.opLog(repo)).entries
    const failedUndo = entries[0]
    assert.equal(failedUndo.reason, 'op-undo')
    assert.equal(failedUndo.ok, false, '失败的撤销也应留痕')
    assert.equal(failedUndo.undoes, resetEntry.id)
    assert.equal(failedUndo.refs.length, 0, '被拒撤销不得有任何引用变化')
    assert.equal(failedUndo.undoable, false)
    const origEntry = entries.find(entry => entry.id === resetEntry.id)
    assert.equal(origEntry.undone, undefined, '被拒撤销不得标记原条目')
    console.log('✓ (5) 撤销被拒（stale-ref/undoConflicts/留痕不标记）通过')
  }

  // =========================================================================
  // (6) 撤销被拒 2：reset 后脏工作区 → filesSynced=false、引用已恢复、文件未被改动
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-dirty'))
    commitFile(repo, 'd.txt', 'v1\n', 'd1')
    const d1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'd.txt', 'v2\n', 'd2')
    const d2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: d1, resetMode: 'hard' }))
    const resetEntry = await latest(repo, 'commit-op')
    put(repo, 'd.txt', 'dirty\n')
    const undoRes = data(await svc.opUndo({ dir: repo, id: resetEntry.id }))
    assert.equal(undoRes.filesSynced, false, '脏工作区不得触碰文件')
    assert.ok(undoRes.note?.includes('未提交改动'), `note：${undoRes.note}`)
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), d2, '引用应已恢复')
    assert.equal(content(repo, 'd.txt'), 'dirty\n', '文件内容不得被改动')

    // (7a) 已撤销条目再次 opUndo → bad-request
    const again = await svc.opUndo({ dir: repo, id: resetEntry.id })
    assert.equal(again.ok, false)
    assert.equal(again.code, 'bad-request')
    assert.ok(again.error.includes('已撤销'), `重复撤销报错：${again.error}`)
    console.log('✓ (6)(7a) 脏工作区仅恢复引用 + 重复撤销拒绝通过')
  }

  // =========================================================================
  // (7b) 不存在的 id → not-found；(7c) 不可撤销条目 → bad-request
  // =========================================================================
  {
    const repo = allDirs[0]
    code(await svc.opUndo({ dir: repo, id: 'no-such-entry' }), 'not-found')
    const stageEntry = data(await svc.opLog(repo)).entries.find(entry => entry.reason === 'stage')
    const blocked = await svc.opUndo({ dir: repo, id: stageEntry.id })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.code, 'bad-request')
    assert.equal(blocked.error, stageEntry.undoBlocked)
    console.log('✓ (7b)(7c) not-found / 不可撤销条目拒绝通过')
  }

  // =========================================================================
  // (8) 持久化：同 userData 新建第二个服务能读到；205 条裁剪到 200；日志文件无凭据
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-persist'))
    commitFile(repo, 'p.txt', 'p\n', 'p1')
    put(repo, 'q.txt', 'q\n')
    data(await svc.stage({ dir: repo, files: ['q.txt'] }))
    const entriesBefore = data(await svc.opLog(repo)).entries
    assert.ok(entriesBefore.length >= 1)
    await svc.dispose(0)
    svc = new GitWorkbenchService(makeDeps())
    const entriesAfter = data(await svc.opLog(repo)).entries
    assert.deepEqual(entriesAfter.map(entry => entry.id), entriesBefore.map(entry => entry.id), '重启后应从盘上读到相同条目')

    // 205 条 → 200 条（直接驱动 GitOpLog，合成快照不查 git）
    const capRoot = path.join(temp, 'oplog-cap')
    const capLog = new GitOpLog(capRoot)
    const capRepo = path.join(spacedRoot, 'cap-repo')
    for (let i = 0; i < 205; i++) {
      await capLog.record({
        id: `cap-${String(i).padStart(3, '0')}`,
        repoDir: capRepo,
        reason: 'commit',
        ok: true,
        before: { headSha: i === 0 ? '' : fakeSha(i - 1), headRef: 'refs/heads/main', refs: new Map(i === 0 ? [] : [['refs/heads/main', fakeSha(i - 1)]]) },
        after: { headSha: fakeSha(i), headRef: 'refs/heads/main', refs: new Map([['refs/heads/main', fakeSha(i)]]) }
      })
    }
    const capList = await capLog.list(capRepo)
    assert.equal(capList.length, 200, `超出上限应裁剪到 200：${capList.length}`)
    assert.equal(capList[0].id, 'cap-204')
    assert.equal(capList[199].id, 'cap-005')
    assert.deepEqual(capList[0].refs[0], { ref: 'refs/heads/main', before: fakeSha(203), after: fakeSha(204) }, '条目差分应完整')
    capList[0].refs[0].ref = 'mutated-copy-check'
    const againList = await capLog.list(capRepo)
    assert.equal(againList[0].refs[0].ref, 'refs/heads/main', 'list 应返回副本，外部改动不得影响内部状态')
    await capLog.dispose()
    const capFiles = fs.readdirSync(path.join(capRoot, 'git-oplog')).filter(name => name.endsWith('.json'))
    assert.equal(capFiles.length, 1, `应恰好一个日志文件：${JSON.stringify(capFiles)}`)
    const capJson = JSON.parse(fs.readFileSync(path.join(capRoot, 'git-oplog', capFiles[0]), 'utf8'))
    assert.equal(capJson.length, 200)

    // 注入带凭据的远端后 fetch 失败：日志文件不得包含凭据形态
    const repo8 = addRepo(initRepo('entry-secret'))
    commitFile(repo8, 's.txt', 's\n', 's1')
    g(repo8, 'remote', 'add', 'origin', 'https://token:password@127.0.0.1:1/repo.git')
    const fetchRes = await svc.sync({ dir: repo8, op: 'fetch' })
    assert.equal(fetchRes.ok, false, '到 127.0.0.1:1 的 fetch 应失败')
    const fetchEntry = await latest(repo8, 'fetch')
    assert.ok(fetchEntry, 'fetch 失败也应留痕')
    assert.equal(fetchEntry.ok, false)
    assert.equal(fetchEntry.undoable, false)
    const oplogDir = path.join(temp, 'git-oplog')
    for (const name of fs.readdirSync(oplogDir)) {
      const text = fs.readFileSync(path.join(oplogDir, name), 'utf8')
      assert.ok(!text.includes('token'), `${name} 不得包含 token 字样`)
      assert.ok(!text.includes('password'), `${name} 不得包含 password 字样`)
      assert.ok(!text.includes('https://'), `${name} 不得包含 URL`)
      assert.ok(!text.includes('127.0.0.1'), `${name} 不得包含主机地址`)
    }
    console.log('✓ (8) 持久化 / 200 条上限 / 日志无凭据通过')
  }

  // =========================================================================
  // (9) 游离 HEAD：commitOp checkout 后 headRefAfter=''，撤销后回到原分支
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-detach'))
    commitFile(repo, 'c1.txt', 'c1\n', 'c1')
    const c1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'c2.txt', 'c2\n', 'c2')
    const c2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'checkout', commitSha: c1 }))
    assert.equal(gOpt(repo, 'symbolic-ref', '-q', 'HEAD'), '', '应处于游离 HEAD')
    const checkoutEntry = await latest(repo, 'commit-op')
    assert.ok(checkoutEntry.summary.includes('检出提交'), `summary：${checkoutEntry.summary}`)
    assert.equal(checkoutEntry.headRefAfter, '')
    assert.equal(checkoutEntry.headAfter, c1)
    assert.equal(checkoutEntry.headRefBefore, 'refs/heads/main')
    assert.equal(checkoutEntry.headBefore, c2)
    assert.equal(checkoutEntry.undoable, true)
    const undoRes = data(await svc.opUndo({ dir: repo, id: checkoutEntry.id }))
    assert.equal(g(repo, 'symbolic-ref', '--short', 'HEAD'), 'main', '撤销后应回到原分支')
    assert.equal(g(repo, 'rev-parse', 'HEAD'), c2)
    assert.ok(undoRes.restored.includes('HEAD'))
    assert.equal(undoRes.filesSynced, true)
    assert.ok(fs.existsSync(path.join(repo, 'c2.txt')) && fs.existsSync(path.join(repo, 'c1.txt')))
    console.log('✓ (9) 游离 HEAD（headRefAfter 为空 / 撤销回原分支）通过')
  }

  // =========================================================================
  // (10) 同提交新建并切换分支：headBefore===headAfter 但符号目标变化，撤销后回到原分支
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-switch'))
    commitFile(repo, 't.txt', 't\n', 't1')
    const t1 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.branchOp({ dir: repo, op: 'create', name: 'feat2', checkout: true, startPoint: t1 }))
    const switchEntry = await latest(repo, 'branch-op')
    assert.ok(switchEntry.summary.includes('新建分支'), `summary：${switchEntry.summary}`)
    assert.equal(switchEntry.headBefore, t1)
    assert.equal(switchEntry.headAfter, t1)
    assert.equal(switchEntry.headRefBefore, 'refs/heads/main')
    assert.equal(switchEntry.headRefAfter, 'refs/heads/feat2')
    assert.ok(switchEntry.refs.some(ref => ref.ref === 'refs/heads/feat2' && ref.before === '' && ref.after === t1))
    assert.equal(switchEntry.undoable, true)
    const undoRes = data(await svc.opUndo({ dir: repo, id: switchEntry.id }))
    assert.equal(g(repo, 'symbolic-ref', '--short', 'HEAD'), 'main', '撤销后应回到原分支')
    assert.equal(gOpt(repo, 'rev-parse', '--verify', '-q', 'refs/heads/feat2'), '', '撤销后新分支应删除')
    assert.ok(undoRes.restored.includes('HEAD') && !undoRes.restored.includes('refs/heads/feat2'), `restored：${JSON.stringify(undoRes.restored)}`)
    assert.equal(undoRes.filesSynced, true)
    console.log('✓ (10) 同提交新建并切换分支（head 不动目标动 / 撤销回原分支）通过')
  }

  // =========================================================================
  // (11) 快照引用不泄漏进 refs()/log()（(2) 已断言）+ (12) 命令日志无裸 --force
  // =========================================================================
  {
    for (const repo of allDirs) {
      const entries = data(await svc.outputList(repo)).map(entry => entry.cmd)
      const offender = entries.find(cmd => /(^|\s)--force(\s|$)/.test(cmd))
      assert.equal(offender, undefined, `命令日志不得出现裸 --force：${offender}`)
    }
    console.log('✓ (12) 命令日志无裸 --force 通过')
  }

  // =========================================================================
  // (13) update-ref --stdin 事务原子性：中途失败时所有引用保持原状
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-tx'))
    commitFile(repo, 'tx.txt', '1\n', 't1')
    const t1 = g(repo, 'rev-parse', 'HEAD')
    g(repo, 'branch', 'b1')
    g(repo, 'branch', 'b2')
    const git13 = (args, opts) => runGitStream(repo, args, { ...opts, repoDir: repo })
    const okTx = await applyRefTransaction(git13, [`update refs/heads/b1 ${t1} ${t1}`])
    assert.equal(okTx.ok, true, `合法事务应成功：${okTx.stderr}`)
    commitFile(repo, 'tx.txt', '2\n', 't2')
    const t2 = g(repo, 'rev-parse', 'HEAD')
    const failTx = await applyRefTransaction(git13, [
      `update refs/heads/b1 ${t2} ${t1}`,
      `update refs/heads/b2 ${t2} ${t2}`
    ])
    assert.equal(failTx.ok, false, '第二条旧值校验失败应整体失败')
    assert.equal(g(repo, 'rev-parse', 'refs/heads/b1'), t1, '第一条命令不得生效（全有或全无）')
    assert.equal(g(repo, 'rev-parse', 'refs/heads/b2'), t1)
    console.log('✓ (13) update-ref --stdin 事务原子性通过')
  }

  // =========================================================================
  // (14) SHA-256 仓库（git 支持时）：条目 SHA 为 64 位，撤销可用
  // =========================================================================
  let sha256Supported = false
  try {
    const probe = path.join(temp, 'sha256-probe')
    execFileSync('git', ['init', '-q', '--bare', '--object-format=sha256', probe], { stdio: 'pipe' })
    sha256Supported = true
  } catch { sha256Supported = false }
  if (sha256Supported) {
    const repo = path.join(spacedRoot, 'entry-sha256')
    fs.mkdirSync(repo, { recursive: true })
    g(repo, 'init', '-q', '-b', 'main', '--object-format=sha256')
    g(repo, 'config', 'user.name', 'T')
    g(repo, 'config', 'user.email', 't@example.invalid')
    addRepo(repo)
    commitFile(repo, 'h1.txt', 'h1\n', 'h1')
    const h1 = g(repo, 'rev-parse', 'HEAD')
    assert.equal(h1.length, 64, 'SHA-256 仓库的 OID 应为 64 位')
    put(repo, 'h2.txt', 'h2\n')
    data(await svc.stage({ dir: repo, files: ['h2.txt'] }))
    data(await svc.commit({ dir: repo, message: 'h2' }))
    const h2 = g(repo, 'rev-parse', 'HEAD')
    const commitEntry = await latest(repo, 'commit')
    const mainRef = commitEntry.refs.find(ref => ref.ref === 'refs/heads/main')
    assert.equal(mainRef.before.length, 64)
    assert.equal(mainRef.after.length, 64)
    const undoRes = data(await svc.opUndo({ dir: repo, id: commitEntry.id }))
    assert.equal(g(repo, 'rev-parse', 'HEAD'), h1, 'SHA-256 仓库撤销应恢复 HEAD')
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), h1)
    // 撤销普通提交只重置索引：新增文件保留为未跟踪，不从磁盘消失
    assert.ok(fs.existsSync(path.join(repo, 'h2.txt')), '撤销普通提交应保留新增文件（SHA-256）')
    assert.match(g(repo, 'status', '--porcelain'), /^\?\? h2\.txt$/m)
    assert.equal(undoRes.filesSynced, true)
    console.log('✓ (14) SHA-256 仓库（64 位 OID / 撤销可用）通过')
  } else {
    console.log('⚠ (14) 跳过：当前 git 不支持 --object-format=sha256')
  }

  // =========================================================================
  // (15) 撤销普通提交 = 取消提交、保留改动：修改回到未暂存、新增文件回到未跟踪；首个提交被撤销也不丢文件
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-uncommit'))
    put(repo, 'm.txt', 'v1\n')
    data(await svc.stage({ dir: repo, files: ['m.txt'] }))
    data(await svc.commit({ dir: repo, message: 'c1' }))
    const c1 = g(repo, 'rev-parse', 'HEAD')
    put(repo, 'm.txt', 'v2\n')
    put(repo, 'new.txt', 'new\n')
    data(await svc.stage({ dir: repo, files: ['m.txt', 'new.txt'] }))
    data(await svc.commit({ dir: repo, message: 'c2' }))
    const c2Entry = data(await svc.opLog(repo)).entries.find(entry => entry.reason === 'commit')
    const undoRes = data(await svc.opUndo({ dir: repo, id: c2Entry.id }))
    assert.equal(undoRes.filesSynced, true)
    assert.ok(undoRes.note?.includes('保留'), `note：${undoRes.note}`)
    assert.equal(g(repo, 'rev-parse', 'HEAD'), c1, '引用应回到提交前')
    assert.match(g(repo, 'status', '--porcelain'), /^ M m\.txt$/m, 'm.txt 应回到未暂存修改')
    assert.match(g(repo, 'status', '--porcelain'), /^\?\? new\.txt$/m, 'new.txt 应回到未跟踪')
    assert.equal(content(repo, 'm.txt'), 'v2\n', '工作树内容不得改动')
    assert.equal(content(repo, 'new.txt'), 'new\n', '提交新增的文件必须保留')

    // 撤销首个提交（恢复目标为空）：分支删除回到未出生 HEAD，文件原样保留为未跟踪
    const first = addRepo(initRepo('entry-uncommit-first'))
    put(first, 'f1.txt', 'f1\n')
    data(await svc.stage({ dir: first, files: ['f1.txt'] }))
    data(await svc.commit({ dir: first, message: 'first' }))
    const firstEntry = data(await svc.opLog(first)).entries.find(entry => entry.reason === 'commit')
    assert.equal(firstEntry.headBefore, '', '首个提交前 HEAD 为空')
    const firstUndo = data(await svc.opUndo({ dir: first, id: firstEntry.id }))
    assert.equal(firstUndo.filesSynced, true)
    assert.equal(gOpt(first, 'rev-parse', '--verify', '-q', 'HEAD'), '', '撤销首个提交后 HEAD 应未出生')
    assert.equal(g(first, 'symbolic-ref', '--short', 'HEAD'), 'main')
    assert.equal(g(first, 'status', '--porcelain'), '?? f1.txt')
    assert.equal(content(first, 'f1.txt'), 'f1\n', '首个提交被撤销不得丢失文件')
    console.log('✓ (15) 撤销普通提交保留改动（修改未暂存 / 新增未跟踪 / 首个提交不丢文件）通过')
  }

  // =========================================================================
  // (16) 未跟踪碰撞：恢复目标里已跟踪的路径上已有未跟踪文件 → 只恢复引用、不得 reset，文件原样
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-collision'))
    commitFile(repo, 'a.txt', 'a1\n', 'a1')
    const r1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'b.txt', 'b\n', 'a2')
    const r2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: r1, resetMode: 'hard' }))
    assert.ok(!fs.existsSync(path.join(repo, 'b.txt')), 'reset --hard 后 b.txt 应消失')
    const resetEntry = await latest(repo, 'commit-op')
    put(repo, 'b.txt', 'USER-CONTENT\n')
    const undoRes = data(await svc.opUndo({ dir: repo, id: resetEntry.id }))
    assert.equal(undoRes.filesSynced, false, '有未跟踪碰撞时不得同步文件')
    assert.ok(undoRes.note?.includes('同名') && undoRes.note.includes('b.txt'), `note：${undoRes.note}`)
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), r2, '引用仍应恢复')
    assert.equal(content(repo, 'b.txt'), 'USER-CONTENT\n', '未跟踪文件不得被覆盖')
    assert.match(g(repo, 'status', '--porcelain'), /^\?\? b\.txt$/m)
    console.log('✓ (16) 未跟踪碰撞（filesSynced=false / 不 reset / 文件原样）通过')
  }

  // =========================================================================
  // (17) 盘上条目被篡改（before 里塞换行注入 --stdin 命令）→ bad-request，引用不动
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-tamper'))
    commitFile(repo, 't.txt', 'v1\n', 't1')
    const t1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 't.txt', 'v2\n', 't2')
    const t2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: t1, resetMode: 'hard' }))
    const resetEntry = await latest(repo, 'commit-op')
    await svc.dispose(0)
    const oplogDir17 = path.join(temp, 'git-oplog')
    let tampered = 0
    for (const name of fs.readdirSync(oplogDir17)) {
      if (!name.endsWith('.json')) continue
      const file = path.join(oplogDir17, name)
      const list = JSON.parse(fs.readFileSync(file, 'utf8'))
      const target = Array.isArray(list) ? list.find(entry => entry && entry.id === resetEntry.id) : undefined
      if (!target) continue
      target.refs[0].before = `${t2}\ncreate refs/heads/evil ${t2}`
      fs.writeFileSync(file, JSON.stringify(list))
      tampered++
    }
    assert.equal(tampered, 1, '应恰好篡改一个条目')
    svc = new GitWorkbenchService(makeDeps())
    const rejected = await svc.opUndo({ dir: repo, id: resetEntry.id })
    assert.equal(rejected.ok, false, JSON.stringify(rejected))
    assert.equal(rejected.code, 'bad-request')
    assert.ok(rejected.error.includes('格式无效'), rejected.error)
    assert.equal(gOpt(repo, 'rev-parse', '--verify', '-q', 'refs/heads/evil'), '', '不得执行注入的引用命令')
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), t1, '引用不得被改动')
    console.log('✓ (17) 篡改条目拒绝（bad-request / 无注入 / 引用不动）通过')
  }

  // =========================================================================
  // (18) 撤销自身建快照引用（指向被丢弃的 after 值，保证 GC 后仍可重做），重做可用且同步文件
  // =========================================================================
  {
    const repo = addRepo(initRepo('entry-redo'))
    commitFile(repo, 'k.txt', 'v1\n', 'k1')
    const k1 = g(repo, 'rev-parse', 'HEAD')
    commitFile(repo, 'k.txt', 'v2\n', 'k2')
    const k2 = g(repo, 'rev-parse', 'HEAD')
    data(await svc.commitOp({ dir: repo, op: 'reset', commitSha: k1, resetMode: 'hard' }))
    const resetEntry = await latest(repo, 'commit-op')
    data(await svc.opUndo({ dir: repo, id: resetEntry.id }))
    assert.equal(content(repo, 'k.txt'), 'v2\n')
    const undoEntry = data(await svc.opLog(repo)).entries[0]
    assert.equal(undoEntry.reason, 'op-undo')
    assert.equal(undoEntry.snapshotRef, `refs/agentdeck/oplog/${undoEntry.id}`, '撤销自身应建快照引用')
    assert.equal(g(repo, 'rev-parse', undoEntry.snapshotRef), k1, '撤销的快照应指向被丢弃的 after 值')
    const redo = data(await svc.opUndo({ dir: repo, id: undoEntry.id }))
    assert.equal(redo.filesSynced, true)
    assert.equal(g(repo, 'rev-parse', 'refs/heads/main'), k1, '重做应回到 reset 后')
    assert.equal(content(repo, 'k.txt'), 'v1\n', '重做应同步文件')
    console.log('✓ (18) 撤销自身快照引用与重做通过')
  }

  // =========================================================================
  // 收尾：落盘后快照引用只存在于 refs/agentdeck，oplog 目录文件数有限且无残留
  // =========================================================================
  await svc.dispose(0)
  {
    for (const repo of allDirs) {
      const internalRefs = g(repo, 'for-each-ref', '--format=%(refname)', 'refs/agentdeck/')
      for (const line of internalRefs.split(/\r?\n/).filter(Boolean)) {
        assert.ok(line.startsWith('refs/agentdeck/oplog/') || line.startsWith('refs/agentdeck/trash/') || line.startsWith('refs/agentdeck/fetch/'),
          `内部引用只能是已知命名空间：${line}`)
      }
    }
    const oplogFiles = fs.readdirSync(path.join(temp, 'git-oplog'))
    assert.ok(oplogFiles.filter(name => name.endsWith('.json')).length <= allDirs.length + 1, `日志文件数应与仓库数对应：${JSON.stringify(oplogFiles)}`)
    assert.ok(!oplogFiles.some(name => name.endsWith('.tmp')), '不得残留 .tmp 文件')
  }
  console.log('✅ GIT OP LOG SMOKE PASSED')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-delivery-test-')))
const root = path.join(temp, '交付 repo')
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trimEnd()
const g = (...args) => git(root, ...args)
const put = (dir, name, contents) => fs.writeFileSync(path.join(dir, name), contents)
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result.data }
const fail = (result, code) => { assert.equal(result.ok, false); assert.equal(result.code, code, JSON.stringify(result)) }

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })
  const outfile = path.join(temp, 'delivery.cjs')
  const repoRoot = path.resolve(import.meta.dirname, '..')
  const deliveryHookPlugin = {
    name: 'delivery-hook',
    setup(builder) {
      const target = path.join(repoRoot, 'src/main/git-ui/delivery.ts')
      builder.onResolve({ filter: /^\.\/delivery$/ }, args =>
        /[\\/]leader-delivery\.ts$/.test(args.importer) ? { path: 'delivery-hook', namespace: 'delivery-hook' } : undefined
      )
      builder.onResolve({ filter: /.*/, namespace: 'delivery-hook' }, () => ({ path: target }))
      builder.onLoad({ filter: /.*/, namespace: 'delivery-hook' }, () => ({
        loader: 'js',
        contents: `
          import * as real from ${JSON.stringify(target)}
          export * from ${JSON.stringify(target)}
          export async function inspectDeliveryDetailed(input, status) {
            const res = await real.inspectDeliveryDetailed(input, status)
            if (typeof globalThis.__afterInspectHook === 'function') await globalThis.__afterInspectHook(res)
            return res
          }
        `
      }))
    }
  }
  await build({
    stdin: { resolveDir: repoRoot, contents: [
      ...['delivery', 'delivery-apply', 'integration', 'guard', 'output', 'log', 'refs'].map(name => `export * from './src/main/git-ui/${name}'`),
      "export { createWorktree } from './src/main/git'",
      "export { TaskStore } from './src/main/store'",
      "export { MergeQueue } from './src/main/merge-queue'",
      "export { mergeTaskIntegrationToBase } from './src/main/auto-merge'",
      "export { visibleIntegration, pendingDeliveryBranches } from './src/shared/workspace-delivery'"
    ].join('\n') },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], plugins: [deliveryHookPlugin], outfile
  })
  const { inspectDelivery, inspectLeaderDelivery, reconcileIntegrationRecords, applyDelivery, getIntegrations, countPendingIntegrations,
    dismissIntegration, createWorktree, guardDirectory, getLog, getRefs, GitOutput, TaskStore, MergeQueue,
    mergeTaskIntegrationToBase, visibleIntegration, pendingDeliveryBranches } = createRequire(import.meta.url)(outfile)
  fs.mkdirSync(root)
  g('init', '-b', 'main')
  g('config', 'user.name', 'Test')
  g('config', 'user.email', 'test@example.com')
  g('config', 'core.autocrlf', 'true')
  put(root, '.gitignore', '.agentdeck-worktrees/\n')
  put(root, '.gitattributes', '*.txt merge=custom diff=custom\n')
  for (const key of ['merge.custom.driver', 'diff.custom.textconv', 'diff.external']) g('config', key, 'echo unsafe > driver-ran')
  const initial = 'first line\nsecond line\nmiddle line\nfourth line\nlast line\n'
  put(root, 'clean.txt', initial)
  for (const name of ['conflict.txt', 'modified.txt', 'delete.txt', 'removed.txt', 'pure.txt']) put(root, name, 'original value\n')
  put(root, 'binary', Buffer.from([0, 1]))
  g('add', '.')
  g('commit', '-m', 'initial')
  const main = g('rev-parse', 'HEAD')
  const wt = await createWorktree(root, 't_xxx_c1', 'main', 'worker')
  assert.ok(wt)
  const dir = wt.path, branch = wt.branch
  assert.equal(branch, 'agentdeck/t_xxx_c1')
  const w = (...args) => git(dir, ...args)
  const work = (file, contents) => put(dir, file, contents)
  work('leader', 'leader only\n')
  w('add', 'leader')
  w('commit', '-m', 'agentdeck: 领队未提交基线回放 worker')
  const baseSha = w('rev-parse', 'HEAD')
  work('clean.txt', initial.replace('first', 'worker'))
  work('conflict.txt', 'worker version\n')
  work('modified.txt', 'new value\n')
  work('pure.txt', '')
  work('identical.txt', 'same content\n')
  work('history.txt', 'older version\n')
  work('contained.txt', '  alpha value  \n short value \nxy\n')
  work('partial.txt', 'repeated line\nrepeated line\n')
  work('binary', Buffer.from([0, 2]))
  work('untracked.txt', 'worker only\n')
  fs.unlinkSync(path.join(dir, 'delete.txt'))
  fs.unlinkSync(path.join(dir, 'removed.txt'))
  w('add', '-A')
  w('commit', '-m', 'worker changes')
  const sourceSha = w('rev-parse', 'HEAD')
  work('待提交.txt', 'staged\n')
  w('add', '待提交.txt')
  work('待提交.txt', 'worktree version\n')
  work('new file.txt', 'untracked work\n')
  fs.mkdirSync(path.join(dir, 'linked'))
  work('linked/child.txt', 'must never escape\n')
  fs.mkdirSync(path.join(dir, 'dist'))
  work('dist/ignored', 'generated\n')
  const index = w('rev-parse', '--path-format=absolute', '--git-path', 'index')
  const originalIndex = fs.readFileSync(index)

  put(root, 'identical.txt', 'same content\n')
  put(root, 'history.txt', 'older version\n')
  fs.unlinkSync(path.join(root, 'removed.txt'))
  g('add', '-A')
  g('commit', '-m', 'delivered')
  put(root, 'history.txt', 'later edit\n')
  put(root, 'removed.txt', 'restored later\n')
  put(root, 'contained.txt', 'alpha value\nshort value\ncurrent line\n')
  put(root, 'partial.txt', 'repeated line\n')
  put(root, 'modified.txt', 'original value\nnew value\n')
  put(root, 'pure.txt', 'different line\n')
  put(root, 'binary', Buffer.from([0, 3]))
  g('add', '-A')
  g('commit', '-m', 'current')
  const targetSha = g('rev-parse', 'HEAD')
  const inspect = { root, baseSha, sourceSha, worktreePath: dir, targetSha }
  const report = await inspectDelivery(inspect)
  assert.equal(report.verdict, 'partial', JSON.stringify(report))
  assert.equal(report.includesUncommitted, true)
  const byName = Object.fromEntries(report.files.map(f => [f.path, f]))
  assert.ok(!byName.leader && !byName['dist/ignored'])
  for (const [name, state] of Object.entries({
    'identical.txt': 'identical', 'history.txt': 'superseded', 'removed.txt': 'superseded',
    'contained.txt': 'contained', 'partial.txt': 'partial', 'modified.txt': 'partial', 'clean.txt': 'missing',
    'pure.txt': 'contained', 'new file.txt': 'missing', '待提交.txt': 'missing', binary: 'missing'
  })) assert.equal(byName[name]?.state, state, name)
  assert.equal(byName.binary.binary, true)
  assert.equal(byName['new file.txt'].matchedLines, 0)
  assert.equal(byName['new file.txt'].totalLines, 1)
  assert.equal(byName['partial.txt'].matchedLines, 1)
  assert.equal(byName['partial.txt'].totalLines, 2)
  assert.equal(byName['contained.txt'].totalLines, 2)
  assert.equal(byName['partial.txt'].missingLines?.length, 1, '列出目标分支里没找到的新增行')
  const snapshot = report.snapshotSha
  assert.equal(g('show', `${snapshot}:待提交.txt`), 'worktree version')
  assert.equal(g('show', '-s', '--format=%ct', snapshot), g('show', '-s', '--format=%ct', sourceSha))
  const brief = await inspectDelivery({ ...inspect, summary: true })
  assert.equal(brief.snapshotSha, snapshot)
  assert.deepEqual(brief.files, [])
  assert.deepEqual(fs.readFileSync(index), originalIndex)
  assert.equal(w('rev-parse', 'HEAD'), sourceSha)
  assert.equal((await inspectDelivery({ ...inspect, baseSha: targetSha })).verdict, 'unknown')
  assert.equal((await inspectDelivery({ ...inspect, baseSha: '' })).verdict, 'unknown')
  const committedReport = await inspectDelivery({ ...inspect, targetSha: snapshot })
  assert.equal(committedReport.verdict, 'landed')
  assert.equal(committedReport.workspaceApplied, undefined)
  const emptyReport = await inspectDelivery({ root, sourceSha: main, baseSha: main, targetSha })
  assert.equal(emptyReport.verdict, 'empty')
  assert.equal(emptyReport.workspaceApplied, undefined)

  // 只在临时仓库手工兑现交付，逐次读取工作区并验证摘要、详情及两个索引。
  {
    const leader = path.join(temp, 'workspace-proof')
    const worker = path.join(temp, 'proof-source')
    fs.mkdirSync(leader)
    const t = (...args) => git(leader, ...args)
    const s = (...args) => git(worker, ...args)
    t('init', '-q', '-b', 'main')
    t('config', 'user.name', 'Test')
    t('config', 'user.email', 'test@example.com')
    t('config', 'core.autocrlf', 'false')
    const baseText = 'old value\nkeep one\nkeep two\nkeep three\nold footer\n'
    const landedText = baseText.replace('old value', 'new value')
    const baseFiles = { 'overlap.txt': baseText, 'delete.txt': 'remove me\n', 'mode.txt': 'permissions\n',
      'history.txt': 'original\n', 'identical.txt': 'original\n', 'binary': Buffer.from([0, 1]),
      '.gitattributes': 'opaque.txt -diff\n', 'opaque.txt': baseText }
    for (const [name, bytes] of Object.entries(baseFiles)) put(leader, name, bytes)
    t('add', '-A')
    t('commit', '-qm', 'initial')
    t('worktree', 'add', '-qb', 'source', worker)
    put(worker, 'leader-only.txt', 'replayed baseline\n')
    s('add', '-A')
    s('commit', '-qm', 'replay')
    const proofBase = s('rev-parse', 'HEAD')
    const delivered = { 'overlap.txt': landedText, 'history.txt': 'delivery\n', 'identical.txt': 'delivery\n',
      '[scope]/new.txt': 'exact addition\n', 'binary': Buffer.from([0, 2]), 'opaque.txt': landedText }
    fs.mkdirSync(path.join(worker, '[scope]'))
    for (const [name, bytes] of Object.entries(delivered)) put(worker, name, bytes)
    fs.unlinkSync(path.join(worker, 'delete.txt'))
    s('add', '-A')
    s('update-index', '--chmod=+x', 'mode.txt')
    if (process.platform !== 'win32') fs.chmodSync(path.join(worker, 'mode.txt'), 0o755)
    s('commit', '-qm', 'delivery')
    const proofSource = s('rev-parse', 'HEAD')
    put(worker, 'dirty.txt', 'dirty source snapshot\n')

    put(leader, 'history.txt', delivered['history.txt'])
    put(leader, 'identical.txt', delivered['identical.txt'])
    t('add', '-A')
    t('commit', '-qm', 'part of delivery')
    put(leader, 'history.txt', 'later replacement\n')
    t('add', '-A')
    t('commit', '-qm', 'later replacement')
    const proofTarget = t('rev-parse', 'HEAD')
    const leaderIndex = t('rev-parse', '--path-format=absolute', '--git-path', 'index')
    const workerIndex = s('rev-parse', '--path-format=absolute', '--git-path', 'index')
    const originalWorkerIndex = fs.readFileSync(workerIndex)
    const check = async (label, applied) => {
      const originalLeaderIndex = fs.readFileSync(leaderIndex)
      const input = { root: leader, baseSha: proofBase, sourceSha: proofSource, worktreePath: worker, targetSha: proofTarget }
      const details = await inspectDelivery(input)
      const summary = await inspectDelivery({ ...input, summary: true })
      assert.equal(details.verdict, 'partial', label)
      assert.equal(details.workspaceApplied, applied, label)
      assert.deepEqual(summary, { ...details, files: [] }, label)
      assert.equal(details.includesUncommitted, true)
      assert.ok(!details.files.some(file => file.path === 'leader-only.txt'))
      assert.deepEqual(fs.readFileSync(leaderIndex), originalLeaderIndex, label)
      assert.deepEqual(fs.readFileSync(workerIndex), originalWorkerIndex, label)
    }
    await check('未落地', undefined)
    fs.mkdirSync(path.join(leader, '[scope]'))
    for (const [name, bytes] of Object.entries(delivered)) put(leader, name, bytes)
    put(leader, 'dirty.txt', 'dirty source snapshot\n')
    await check('删除未兑现', undefined)
    fs.unlinkSync(path.join(leader, 'delete.txt'))
    await check('执行位未兑现', undefined)
    if (process.platform === 'win32') t('update-index', '--chmod=+x', 'mode.txt')
    else fs.chmodSync(path.join(leader, 'mode.txt'), 0o755)
    await check('全部兑现但未提交', true)
    const extra = landedText.replace('old footer', 'leader extra')
    put(leader, 'overlap.txt', extra)
    put(leader, 'mode.txt', 'permissions plus local edit\n')
    await check('同文件不同段有额外改动', true)
    put(leader, 'overlap.txt', extra.replace('new value', 'old value\nnew value'))
    await check('新增行齐全但旧行仍在', undefined)
    put(leader, 'overlap.txt', extra + '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')
    await check('已存在的冲突标记', undefined)
    put(leader, 'overlap.txt', extra)
    put(leader, 'binary', Buffer.from([0, 2, 3]))
    await check('二进制必须精确匹配', undefined)
    put(leader, 'binary', delivered.binary)
    put(leader, 'opaque.txt', extra)
    await check('Git 标记为二进制时必须精确匹配', undefined)
    put(leader, 'opaque.txt', landedText)
    t('update-index', '--skip-worktree', 'overlap.txt')
    await check('索引跳过路径时无法举证', undefined)
    t('update-index', '--no-skip-worktree', 'overlap.txt')
    put(leader, '[scope]/new.txt', 'exact addition\nextra\n')
    await check('新增文件必须精确匹配', undefined)
    put(leader, '[scope]/new.txt', delivered['[scope]/new.txt'])
    put(leader, 'identical.txt', 'reverted in worktree\n')
    await check('工作区撤销目标提交中的交付', undefined)
    put(leader, 'identical.txt', delivered['identical.txt'])
    put(leader, 'history.txt', 'later replacement\n')
    await check('历史同版已撤销', undefined)
    put(leader, 'history.txt', delivered['history.txt'])
    fs.unlinkSync(path.join(leader, 'dirty.txt'))
    await check('撤销源树未提交的新文件', undefined)
    put(leader, 'dirty.txt', 'dirty source snapshot\n')
    t('update-index', '--add', '--cacheinfo', `160000,${proofTarget},[scope]`)
    await check('索引中的子模块祖先阻止举证', undefined)
    t('update-index', '--force-remove', '--', '[scope]')
    await check('移除子模块索引项后重新举证', true)
    assert.equal(t('rev-parse', 'HEAD'), proofTarget)
    assert.equal(s('rev-parse', 'HEAD'), proofSource)
  }

  const tasks = []
  const deps = {
    store: { list: () => tasks, get: id => tasks.find(t => t.id === id), update: (id, patch) => Object.assign(deps.store.get(id), patch) },
    issueStore: { get: () => undefined }, output: new GitOutput(temp), runner: {}
  }
  const list = async mode => ok(await getIntegrations(deps, root, mode)).items
  const checkCount = async () => {
    const rows = await list()
    const summary = await list('summary')
    assert.deepEqual(summary.map(i => i.delivery.verdict), rows.map(i => i.delivery.verdict))
    assert.ok(summary.every(i => !i.delivery.files.length && !i.changedFiles.length))
    assert.equal(await countPendingIntegrations(root, path.join(root, '.git'), tasks), rows.filter(i => i.needsMerge).length)
    return rows
  }
  const [orphan] = await checkCount()
  assert.equal(orphan.delivery.baseSha, baseSha)
  const task = { id: 'worker', createdAt: 1, status: 'cancelled', workdir: dir,
    worktree: { ...wt.metadata, baseSha: main, replay: { commitSha: baseSha } } }
  tasks.push(task, { ...task, id: 'later', createdAt: 2, worktree: { ...wt.metadata, baseSha: sourceSha } })
  const rows = await checkCount()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].delivery.baseSha, baseSha)
  assert.ok(!rows[0].changedFiles.some(f => f.path === 'leader'))
  assert.ok(rows[0].needsMerge)
  const outside = path.join(temp, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  put(root, 'untracked.txt', 'private work\n')
  put(root, 'clean.txt', initial.replace('last', 'user').replaceAll('\n', '\r\n'))
  put(root, 'conflict.txt', 'user version\r\n')
  put(root, 'staged.txt', 'already staged\n')
  g('add', 'staged.txt')
  const staged = g('write-tree')
  const ctx = await guardDirectory(deps, root, tasks, false)
  const input = { taskId: task.id, dir: root, branch, worktreePath: dir, files: ['clean.txt'], mode: 'merge',
    expectedBaseSha: baseSha, expectedSnapshotSha: snapshot }
  const apply = (patch = {}, ports = deps) => applyDelivery(ports, ctx, { ...input, ...patch })
  for (const status of ['running', 'queued']) {
    task.status = status
    fail(await apply(), 'locked-by-task')
    assert.equal((await list('summary'))[0].delivery.verdict, 'unknown')
  }
  task.status = 'done'
  task.gitOperation = { token: 'test' }
  fail(await apply(), 'locked-by-task')
  delete task.gitOperation
  fail(await apply({ expectedBaseSha: main }), 'stale-ref')
  const mergeHead = path.join(ctx.gitDir, 'MERGE_HEAD')
  fs.writeFileSync(mergeHead, sourceSha + '\n')
  fail(await apply(), 'conflict')
  fs.unlinkSync(mergeHead)
  assert.equal(ok(await apply({ files: ['linked/child.txt'], mode: 'theirs' })).skipped.length, 1)
  assert.ok(!fs.existsSync(path.join(outside, 'child.txt')))
  work('new file.txt', 'changed\n')
  fail(await apply(), 'stale-ref')
  work('new file.txt', 'untracked work\n')
  fail(await apply({ files: ['leader'] }), 'bad-request')
  const before = read('clean.txt')
  fail(await apply({}, { ...deps, output: { record() {}, async backup() { throw new Error('backup failed') } } }), 'git-failed')
  assert.equal(read('clean.txt'), before)
  const preview = (await inspectDelivery(inspect)).files.find(f => f.path === 'conflict.txt')
  assert.equal(preview.workspaceDirty, true)
  assert.equal(preview.merge, 'conflict')
  const result = ok(await apply({ files: ['clean.txt', 'conflict.txt', 'untracked.txt', 'binary', 'delete.txt', 'new file.txt'] }))
  assert.equal(result.skipped.length, 2, JSON.stringify(result))
  assert.equal(read('untracked.txt'), 'private work\n')
  assert.deepEqual(result.conflictFiles, ['conflict.txt'])
  assert.equal(read('clean.txt'), before.replace('first', 'worker'))
  assert.match(read('conflict.txt'), /^<<<<<<< .*\r\nuser version\r\n=======\r\nworker version\r\n>>>>>>> /)
  assert.equal(read('new file.txt').trim(), 'untracked work')
  assert.ok(!fs.existsSync(path.join(root, 'delete.txt')))
  assert.equal((await inspectDelivery(inspect)).files.find(f => f.path === 'clean.txt').merge, 'applied')
  assert.ok(fs.existsSync(result.backupPath))
  g('-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', result.backupPath)
  assert.equal(read('conflict.txt'), 'user version\r\n')
  assert.equal(read('clean.txt'), before)
  assert.ok(!fs.existsSync(path.join(root, 'new file.txt')))
  assert.equal(read('delete.txt'), 'original value\n')
  const theirs = ok(await apply({ mode: 'theirs', files: ['conflict.txt', 'binary'] }))
  assert.equal(theirs.applied.length, 2)
  assert.equal(read('conflict.txt'), 'worker version\r\n')
  assert.deepEqual(fs.readFileSync(path.join(root, 'binary')), Buffer.from([0, 2]))
  const raced = ok(await apply({}, { ...deps, output: { record() {}, async backup(...args) {
    put(root, 'clean.txt', 'concurrent edit\n')
    return deps.output.backup(...args)
  } } }))
  assert.equal(raced.skipped.length, 1)
  assert.equal(read('clean.txt'), 'concurrent edit\n')
  assert.equal(g('write-tree'), staged)
  assert.equal(g('rev-parse', 'HEAD'), targetSha)
  assert.deepEqual(fs.readFileSync(index), originalIndex)
  assert.ok(!fs.existsSync(path.join(root, 'driver-ran')))
  assert.ok(!fs.existsSync(path.join(dir, 'driver-ran')))
  assert.ok(deps.output.list(root).some(e => e.cmd.includes('apply-delivery') && e.backupPath))

  // 未合并索引不能被 add -A 顺手解决，也不能授权删除。
  const stagedEntry = w('rev-parse', 'HEAD:conflict.txt')
  execFileSync('git', ['-C', dir, 'update-index', '--index-info'], {
    input: `0 ${'0'.repeat(40)}\tconflict.txt\n100644 ${stagedEntry} 2\tconflict.txt\n`
  })
  const unresolved = fs.readFileSync(index)
  assert.equal((await inspectDelivery(inspect)).verdict, 'unknown')
  assert.deepEqual(fs.readFileSync(index), unresolved)
  const refused = ok(await dismissIntegration(deps, root, { dir: root, taskId: task.id, worktreePath: dir, branch, cleanup: true }))
  assert.ok(!refused.removedWorktree && !refused.deletedBranch)
  assert.ok(fs.existsSync(dir))
  assert.equal(g('rev-parse', branch), sourceSha)
  w('reset', 'HEAD', '--', 'conflict.txt')
  w('switch', '--detach')
  const detached = await checkCount()
  assert.ok(detached.some(i => i.worktreePath === dir && !i.branch && i.delivery.snapshotSha === snapshot))
  w('switch', branch)
  const cleaned = ok(await dismissIntegration(deps, root, { dir: root, taskId: task.id, worktreePath: dir, branch, cleanup: true }))
  assert.ok(cleaned.removedWorktree && cleaned.deletedBranch, JSON.stringify(cleaned))
  assert.equal(cleaned.updatedTaskIds.length, 2)
  assert.ok(cleaned.message.includes(snapshot.slice(0, 12)))
  assert.ok(!fs.existsSync(dir))
  const trash = g('for-each-ref', '--format=%(refname)', 'refs/agentdeck/trash/')
  assert.equal(g('rev-parse', trash), snapshot)
  assert.equal(g('show', `${trash}:new file.txt`), 'untracked work')
  assert.equal(g('show', `${trash}:待提交.txt`), 'worktree version')
  assert.ok(!JSON.stringify(ok(await getLog(ctx, { dir: root, scope: 'all' }))).includes(snapshot))
  assert.ok(!JSON.stringify(ok(await getRefs(ctx))).includes(snapshot))
  assert.deepEqual(await checkCount(), [])
  const old = Array.from({ length: 50 }, (_, i) => `create refs/agentdeck/trash/000${String(i).padStart(2, '0')} ${main}\n`)
  execFileSync('git', ['-C', root, 'update-ref', '--stdin'], { input: old.join('') })
  g('branch', 'agentdeck/no-task', main)
  const [merged] = await checkCount()
  assert.equal(merged.archiveReason, 'merged')
  const purged = ok(await dismissIntegration(deps, root, { dir: root, branch: 'agentdeck/no-task', cleanup: true }))
  assert.equal(purged.deletedBranch, true)
  const recent = g('for-each-ref', '--format=%(refname)', 'refs/agentdeck/trash/').split('\n')
  assert.equal(recent.length, 50)
  assert.ok(recent.includes(trash))
  assert.ok(!recent.includes('refs/agentdeck/trash/00000'))
  // 合入后又被继续修改：命中足够多才归入「待你确认」，绝不算已合入；命中少或证据太短仍是未合入
  {
    const evolved = path.join(temp, 'evolved')
    fs.mkdirSync(evolved)
    const e = (...args) => git(evolved, ...args)
    e('init', '-q', '-b', 'main')
    e('config', 'user.name', 'Test')
    e('config', 'user.email', 'test@example.com')
    e('config', 'core.autocrlf', 'false')
    e('commit', '-q', '--allow-empty', '-m', 'initial')
    const first = e('rev-parse', 'HEAD')
    const line = i => `delivered content line ${i}\n`
    const deliver = async (name, count, kept) => {
      e('checkout', '-q', '-b', `${name}-base`, first)
      put(evolved, `${name}.txt`, 'start\n')
      e('add', '-A'); e('commit', '-qm', `${name} base`)
      const base = e('rev-parse', 'HEAD')
      put(evolved, `${name}.txt`, 'start\n' + Array.from({ length: count }, (_, i) => line(i)).join(''))
      e('add', '-A'); e('commit', '-qm', `${name} delivery`)
      const source = e('rev-parse', 'HEAD')
      e('checkout', '-q', '-b', `${name}-target`, base)
      put(evolved, `${name}.txt`, 'start\n' + Array.from({ length: count }, (_, i) => i < kept ? line(i) : `rewritten ${i}\n`).join(''))
      e('add', '-A'); e('commit', '-qm', `${name} target`)
      return inspectDelivery({ root: evolved, baseSha: base, sourceSha: source, targetSha: e('rev-parse', 'HEAD') })
    }
    const most = await deliver('most', 30, 27)
    assert.equal(most.verdict, 'likely-landed', '30 行命中 27 行归入待确认')
    assert.equal(most.files[0].state, 'partial', '文件状态仍如实标为部分合入')
    assert.equal(most.files[0].missingLines.length, 3)
    assert.equal((await deliver('half', 30, 15)).verdict, 'partial', '只命中一半仍是未合入')
    assert.equal((await deliver('tiny', 5, 4)).verdict, 'partial', '改动太短不凭重合行放行')
    // 目标里只是行尾不同，内容已落地；只改行尾的交付仍如实算缺失
    const eol = async (name, before, delivered, landed) => {
      e('checkout', '-q', '-b', `${name}-base`, first)
      put(evolved, `${name}.txt`, before)
      e('add', '-A'); e('commit', '-qm', `${name} base`)
      const base = e('rev-parse', 'HEAD')
      put(evolved, `${name}.txt`, delivered)
      e('add', '-A'); e('commit', '-qm', `${name} delivery`)
      const source = e('rev-parse', 'HEAD')
      e('checkout', '-q', '-b', `${name}-target`, base)
      put(evolved, `${name}.txt`, landed)
      e('add', '-A'); e('commit', '-q', '--allow-empty', '-m', `${name} target`)
      return (await inspectDelivery({ root: evolved, baseSha: base, sourceSha: source, targetSha: e('rev-parse', 'HEAD') })).verdict
    }
    assert.equal(await eol('eol', 'old\n', 'new\r\nline\r\n', 'new\nline\n'), 'landed')
    assert.notEqual(await eol('eolonly', 'same\nline\n', 'same\r\nline\r\n', 'same\nline\n'), 'landed')
  }
  // 稀疏检出外的交付也必须可见。核对只使用临时索引，不扩展 cone。
  g('branch', 'sparse-base', main)
  const sparse = await createWorktree(root, 't_sparse_c2', 'sparse-base', 'sparse-owner')
  assert.ok(sparse)
  const sg = (...args) => git(sparse.path, ...args)
  sg('sparse-checkout', 'init', '--cone')
  sg('sparse-checkout', 'set', 'inside')
  put(sparse.path, 'identical.txt', 'same content\n')
  const [landed] = await checkCount()
  assert.equal(landed.delivery.verdict, 'landed')
  assert.equal(landed.worktreeDirty, true)
  assert.equal(landed.archiveReason, 'equivalent')
  assert.ok(!landed.needsMerge)
  put(sparse.path, 'contained.txt', 'alpha value\nshort value\n')
  const [likely] = await checkCount()
  assert.equal(likely.delivery.verdict, 'likely-landed')
  assert.ok(!likely.needsMerge && !likely.archived)
  fs.mkdirSync(path.join(sparse.path, 'outside'))
  put(sparse.path, 'outside/worker.txt', 'outside cone\n')
  const sparseIndex = sg('rev-parse', '--path-format=absolute', '--git-path', 'index')
  const sparseOriginal = fs.readFileSync(sparseIndex)
  const [outOfCone] = await checkCount()
  assert.ok(outOfCone.changedFiles.some(f => f.path === 'outside/worker.txt'))
  assert.equal(sg('sparse-checkout', 'list'), 'inside')
  assert.deepEqual(fs.readFileSync(sparseIndex), sparseOriginal)
  // 分支已不存在、停在分离 HEAD 的残留树也要能清理，未提交内容进恢复快照
  const stray = await createWorktree(root, 't_stray_c3', 'main', 'stray-owner')
  git(stray.path, 'switch', '--detach')
  g('branch', '-D', stray.branch)
  put(stray.path, 'stray.txt', 'stray work\n')
  const strayItem = (await checkCount()).find(i => i.worktreePath === stray.path)
  assert.equal(strayItem.branch, '')
  const strayCleaned = ok(await dismissIntegration(deps, root, { dir: root, taskId: strayItem.taskId, worktreePath: stray.path, cleanup: true }))
  assert.equal(strayCleaned.removedWorktree, true, JSON.stringify(strayCleaned))
  assert.equal(strayCleaned.warnings, undefined)
  assert.ok(!fs.existsSync(stray.path))
  assert.equal(g('show', `${strayItem.delivery.snapshotSha}:stray.txt`), 'stray work')

  // 运行中领队专用只读证据入口 inspectLeaderDelivery + WorkspaceDelivery.decision 复核与撤证
  {
    const lRoot = path.join(temp, 'leader-probe-repo')
    fs.mkdirSync(lRoot)
    const lg = (...args) => git(lRoot, ...args)
    lg('init', '-q', '-b', 'main')
    lg('config', 'user.name', 'Test')
    lg('config', 'user.email', 'test@example.com')
    lg('config', 'core.autocrlf', 'false')
    put(lRoot, '.gitignore', '.agentdeck-worktrees/\n')
    put(lRoot, 'a.txt', 'base a\nline 2\nline 3\n')
    put(lRoot, 'b.txt', 'base b\n')
    put(lRoot, 'mode.sh', '#!/bin/sh\necho base\n')
    put(lRoot, 'unrelated.txt', 'unrelated base\n')
    lg('add', '-A')
    lg('commit', '-qm', 'init')
    const baseMain = lg('rev-parse', 'HEAD')

    const wt1 = await createWorktree(lRoot, 't_lead_c1', 'main', 'c1')
    assert.ok(wt1)
    const w1 = (...args) => git(wt1.path, ...args)
    put(wt1.path, 'replay-only.txt', 'leader uncommitted baseline\n')
    w1('add', 'replay-only.txt')
    w1('commit', '-qm', 'agentdeck: 领队未提交基线回放 c1')
    const replay1 = w1('rev-parse', 'HEAD')
    put(wt1.path, 'a.txt', 'worker a\nline 2\nline 3\n')
    put(wt1.path, 'b.txt', 'worker b\n')
    put(wt1.path, 'c.txt', 'new worker c\n')
    w1('add', '-A')
    w1('update-index', '--chmod=+x', 'mode.sh')
    if (process.platform !== 'win32') fs.chmodSync(path.join(wt1.path, 'mode.sh'), 0o755)
    w1('commit', '-qm', 'child1 delivery')
    const sha1 = w1('rev-parse', 'HEAD')

    const wt2 = await createWorktree(lRoot, 't_lead_c2', 'main', 'c2')
    assert.ok(wt2)
    put(wt2.path, 'sibling.txt', 'running sibling\n')
    git(wt2.path, 'add', '-A')
    git(wt2.path, 'commit', '-qm', 'child2 work')

    const leaderTask = {
      id: 't_lead', title: 'leader', prompt: 'p', workdir: lRoot, backend: 'x',
      status: 'running', runId: 'lead-run-1', createdAt: 1,
      integration: {
        branch: wt1.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [wt1.branch], retryHeads: { [wt1.branch]: sha1 }
      }
    }
    const child1 = {
      id: 'c1', title: 'child1', prompt: 'p', workdir: wt1.path, backend: 'x',
      parentTaskId: leaderTask.id, delegateOwnerRunId: 'lead-run-1',
      status: 'done', runId: 'c1-run-1', createdAt: 2,
      worktree: { ...wt1.metadata, baseSha: baseMain, replay: { commitSha: replay1, files: 1, at: 1 } }
    }
    const child2Running = {
      id: 'c2', title: 'child2', prompt: 'p', workdir: wt2.path, backend: 'x',
      parentTaskId: leaderTask.id, delegateOwnerRunId: 'lead-run-1',
      status: 'running', runId: 'c2-run-1', createdAt: 3,
      worktree: { ...wt2.metadata, baseSha: baseMain }
    }
    const baseProbe = {
      root: lRoot,
      tasks: [leaderTask, child1, child2Running],
      leaderTaskId: leaderTask.id,
      leaderRunId: 'lead-run-1',
      childTaskId: child1.id,
      branch: wt1.branch,
      sourceSha: sha1,
      targetBranch: 'main'
    }

    // 1. 普通 done（未显式 pass）可被本人运行中领队核对，同时常规 listDeliveries / countPendingIntegrations / reconcile 仍守住全局 busy 守卫
    const lDeps = { store: { list: () => baseProbe.tasks, get: id => baseProbe.tasks.find(t => t.id === id) }, issueStore: { get: () => undefined }, runner: {}, output: new GitOutput(temp) }
    const busyList = ok(await getIntegrations(lDeps, lRoot))
    const busyItem = busyList.items.find(i => i.branch === wt1.branch)
    assert.equal(busyItem.delivery.verdict, 'unknown', '常规列表不得放宽全局 busy 守卫')
    const rStore = new TaskStore(path.join(temp, 'reconcile-busy-store'))
    const rLead = rStore.create({ title: 'lead', prompt: 'p', workdir: lRoot, backend: 'x' })
    rStore.update(rLead.id, { status: 'running', runId: 'lr', integration: { branch: wt1.branch, targetBranch: 'main', mode: 'fallback_conflict', pendingBranches: [wt1.branch], retryHeads: { [wt1.branch]: sha1 } } })
    const busyUncertain = await reconcileIntegrationRecords({ store: rStore }, lRoot, [rLead.id])
    assert.equal(busyUncertain.has(wt1.branch), true, 'reconcile 仍跳过 busy 任务')

    const pendingInit = await inspectLeaderDelivery(baseProbe)
    assert.equal(pendingInit.status, 'pending', '普通 done 无显式 pass 允许核对返回 pending')
    assert.equal(pendingInit.proof.baseSha, replay1)
    assert.equal(pendingInit.proof.sourceSha, sha1)
    assert.equal(pendingInit.proof.snapshotSha, sha1)
    assert.equal(pendingInit.proof.targetBranch, 'main')
    assert.equal(pendingInit.proof.targetSha, baseMain)
    assert.equal(pendingInit.proof.decision, undefined)
    assert.deepEqual(pendingInit.paths, ['a.txt', 'b.txt', 'c.txt', 'mode.sh'])
    assert.match(pendingInit.workspaceDigest, /^[0-9a-f]{64}$/)

    // 主区无关文件改写/含冲突标记不影响核对与摘要
    put(lRoot, 'unrelated.txt', '<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n')
    const pendingWithUnrelated = await inspectLeaderDelivery(baseProbe)
    assert.equal(pendingWithUnrelated.workspaceDigest, pendingInit.workspaceDigest, '不扫描主区无关文件')
    put(lRoot, 'unrelated.txt', 'unrelated base\n')

    // 2. 部分应用 + 手工改写（无法三方合并的预演冲突）与存在性/模式摘要变化
    put(lRoot, 'a.txt', 'worker a\nline 2\nline 3\n')
    put(lRoot, 'b.txt', 'manual custom b rewrite\n')
    const partialRewrite = await inspectLeaderDelivery(baseProbe)
    assert.equal(partialRewrite.status, 'pending', '手工改写预演冲突区别于真实冲突，返回 pending')
    assert.deepEqual(partialRewrite.paths, ['b.txt', 'c.txt', 'mode.sh'], '已应用文件 a.txt 不在剩余路径中')
    assert.notEqual(partialRewrite.workspaceDigest, pendingInit.workspaceDigest)
    const digestBeforeTouchedApplied = partialRewrite.workspaceDigest
    put(lRoot, 'a.txt', 'base a\nline 2\nline 3\n')
    const afterRevertApplied = await inspectLeaderDelivery(baseProbe)
    assert.notEqual(afterRevertApplied.workspaceDigest, digestBeforeTouchedApplied, 'workspaceDigest 绑定所有交付相关路径含已应用文件')
    put(lRoot, 'a.txt', 'worker a\nline 2\nline 3\n')
    const modeChangedBefore = (await inspectLeaderDelivery(baseProbe)).workspaceDigest
    assert.equal(modeChangedBefore, digestBeforeTouchedApplied, '相同现场摘要稳定')
    if (process.platform === 'win32') lg('update-index', '--chmod=+x', 'mode.sh')
    else fs.chmodSync(path.join(lRoot, 'mode.sh'), 0o755)
    const afterModeChanged = (await inspectLeaderDelivery(baseProbe)).workspaceDigest
    assert.notEqual(afterModeChanged, modeChangedBefore, 'mode 变化更新摘要')
    put(lRoot, 'c.txt', 'new worker c\n')
    assert.notEqual((await inspectLeaderDelivery(baseProbe)).workspaceDigest, afterModeChanged, '存在性变化更新摘要')
    fs.unlinkSync(path.join(lRoot, 'c.txt'))
    if (process.platform === 'win32') lg('update-index', '--chmod=-x', 'mode.sh')
    else fs.chmodSync(path.join(lRoot, 'mode.sh'), 0o644)

    // 3. 真实未解冲突标记 / MERGE_HEAD / 不安全路径必须拒绝
    put(lRoot, 'b.txt', '<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n')
    await assert.rejects(() => inspectLeaderDelivery(baseProbe), /冲突标记/)
    put(lRoot, 'b.txt', 'manual custom b rewrite\n')
    const lGitDir = lg('rev-parse', '--path-format=absolute', '--absolute-git-dir')
    fs.writeFileSync(path.join(lGitDir, 'MERGE_HEAD'), sha1 + '\n')
    await assert.rejects(() => inspectLeaderDelivery(baseProbe), /MERGE_HEAD|冲突/)
    fs.unlinkSync(path.join(lGitDir, 'MERGE_HEAD'))
    lg('update-index', '--skip-worktree', 'a.txt')
    await assert.rejects(() => inspectLeaderDelivery(baseProbe), /不安全|稀疏|无法/)
    lg('update-index', '--no-skip-worktree', 'a.txt')

    // 4. 权限、占用、退回、转接、归属、版本守卫
    const rejectCase = async (label, patch) => {
      await assert.rejects(() => inspectLeaderDelivery({ ...baseProbe, ...patch }), /./, label)
    }
    await rejectCase('非运行中领队拒绝', { tasks: [{ ...leaderTask, status: 'done' }, child1] })
    await rejectCase('leaderRunId 不匹配拒绝', { leaderRunId: 'other-run' })
    await rejectCase('领队持 gitOperation 拒绝', { tasks: [{ ...leaderTask, gitOperation: { token: 't', owner: { pid: 1, instance: 'i', token: 't' }, createdAt: 1 } }, child1] })
    await rejectCase('其他活跃任务占用主工作区拒绝', { tasks: [leaderTask, child1, { id: 'other-main', title: 'o', prompt: 'p', workdir: lRoot, backend: 'x', status: 'running', runId: 'or', createdAt: 4 }] })
    await rejectCase('同仓库其他 gitOperation 拒绝', { tasks: [leaderTask, child1, { ...child2Running, status: 'done', gitOperation: { token: 'g', owner: { pid: 1, instance: 'i', token: 'g' }, createdAt: 1 } }] })
    await rejectCase('来源关联其他活跃持有者拒绝', { tasks: [leaderTask, child1, { id: 'hold-branch', title: 'h', prompt: 'p', workdir: wt1.path, backend: 'x', status: 'queued', createdAt: 5, worktree: wt1.metadata }] })
    await rejectCase('child fail 退回拒绝', { tasks: [leaderTask, { ...child1, deliveryReview: { verdict: 'fail', childRunId: 'c1-run-1', reviewerRunId: 'lead-run-1', at: 1 } }] })
    await rejectCase('heldBranches 退回拒绝', { tasks: [{ ...leaderTask, integration: { ...leaderTask.integration, heldBranches: [{ branch: wt1.branch, reason: 'rejected', taskId: child1.id }] } }, child1] })
    await rejectCase('转接 deliveryHandoff 拒绝', { tasks: [leaderTask, { ...child1, deliveryHandoff: { ownerTaskId: leaderTask.id, fromTaskId: 'old', childRunId: 'c1-run-1', childVersion: 'a'.repeat(64), transferredAt: 1, state: 'approved', ownerRunId: 'lead-run-1', sourceHead: sha1, targetBranch: 'main', targetHead: baseMain } }] })
    await rejectCase('leader deliveryTransferToTaskId 拒绝', { tasks: [{ ...leaderTask, deliveryTransferToTaskId: 't_next' }, child1] })
    await rejectCase('wrong childTaskId 拒绝', { childTaskId: child2Running.id })
    await rejectCase('wrong sourceSha 拒绝', { sourceSha: baseMain })
    await rejectCase('wrong targetBranch 拒绝', { targetBranch: 'release' })

    // 显式 pass 正常放行
    const withPass = await inspectLeaderDelivery({
      ...baseProbe,
      tasks: [leaderTask, { ...child1, deliveryReview: { verdict: 'pass', childRunId: 'c1-run-1', reviewerRunId: 'lead-run-1', at: 1 } }]
    })
    assert.equal(withPass.status, 'pending')

    // 5. 异步前后稳定性守卫
    globalThis.__afterInspectHook = async () => { put(lRoot, 'b.txt', 'changed during probe\n') }
    await assert.rejects(() => inspectLeaderDelivery(baseProbe), /已变化/)
    delete globalThis.__afterInspectHook
    put(lRoot, 'b.txt', 'manual custom b rewrite\n')

    // 6. 实测不采信旧 decision：已全量真实应用时必须返回 applied（不含旧 decision）
    const staleDecision = {
      kind: 'resolved', reason: 'old', at: 100, leaderTaskId: leaderTask.id, leaderRunId: 'lead-run-1',
      childTaskId: child1.id, childRunId: 'c1-run-1', version: 'v0', workspaceDigest: '0'.repeat(64)
    }
    const leaderWithStale = {
      ...leaderTask,
      integration: {
        ...leaderTask.integration,
        workspaceApplied: { [wt1.branch]: { sourceSha: sha1, snapshotSha: sha1, baseSha: replay1, targetBranch: 'main', targetSha: baseMain, decision: staleDecision } }
      }
    }
    put(lRoot, 'b.txt', 'worker b\n')
    put(lRoot, 'c.txt', 'new worker c\n')
    if (process.platform === 'win32') lg('update-index', '--chmod=+x', 'mode.sh')
    else fs.chmodSync(path.join(lRoot, 'mode.sh'), 0o755)
    const appliedRes = await inspectLeaderDelivery({ ...baseProbe, tasks: [leaderWithStale, child1] })
    assert.equal(appliedRes.status, 'applied', '全部真实应用返回 applied')
    assert.equal(appliedRes.proof.decision, undefined, '实测不采信旧 decision')

    // 7. 剩余路径有界（> 64 路径时截断为 64，同时 workspaceDigest 绑定第 70 个路径）
    const wtMany = await createWorktree(lRoot, 't_lead_c3', 'main', 'c3')
    assert.ok(wtMany)
    for (let i = 1; i <= 70; i++) {
      put(wtMany.path, `many-${String(i).padStart(3, '0')}.txt`, `many content ${i}\n`)
    }
    git(wtMany.path, 'add', '-A')
    git(wtMany.path, 'commit', '-qm', 'many files')
    const manySha = git(wtMany.path, 'rev-parse', 'HEAD')
    const childMany = {
      id: 'c3', title: 'child3', prompt: 'p', workdir: wtMany.path, backend: 'x',
      parentTaskId: leaderTask.id, delegateOwnerRunId: 'lead-run-1',
      status: 'done', runId: 'c3-run-1', createdAt: 4,
      worktree: { ...wtMany.metadata, baseSha: baseMain }
    }
    const manyProbe = { ...baseProbe, tasks: [leaderTask, childMany], childTaskId: 'c3', branch: wtMany.branch, sourceSha: manySha }
    const manyRes = await inspectLeaderDelivery(manyProbe)
    assert.equal(manyRes.status, 'pending')
    assert.equal(manyRes.paths.length, 64, '剩余路径有界')
    assert.equal(manyRes.paths[63], 'many-064.txt')
    put(lRoot, 'many-070.txt', 'touched tail file\n')
    const manyTailChanged = await inspectLeaderDelivery(manyProbe)
    assert.notEqual(manyTailChanged.workspaceDigest, manyRes.workspaceDigest, 'workspaceDigest 仍绑定截断边界之外的第 70 个交付路径')
    fs.unlinkSync(path.join(lRoot, 'many-070.txt'))
    const manyCleanupDeps = { store: { list: () => [childMany], get: id => id === 'c3' ? childMany : undefined, update() {} }, issueStore: { get: () => undefined }, runner: {}, output: new GitOutput(temp) }
    ok(await dismissIntegration(manyCleanupDeps, lRoot, { dir: lRoot, taskId: 'c3', branch: wtMany.branch, worktreePath: wtMany.path, cleanup: true }))

    // 8. landed（已提交证明）
    lg('add', 'a.txt', 'b.txt', 'c.txt', 'mode.sh')
    lg('commit', '-qm', 'land c1 files')
    const landedSha = lg('rev-parse', 'HEAD')
    const landedRes = await inspectLeaderDelivery(baseProbe)
    assert.equal(landedRes.status, 'landed', '已提交证明返回 landed')
    assert.equal(landedRes.proof.targetSha, landedSha)

    // 9. 常规 listDeliveries / reconcileIntegrationRecords / MergeQueue 复核有效 WorkspaceDelivery.decision 与失效应撤证+防重放
    const dRoot = path.join(temp, 'decision-repo')
    fs.mkdirSync(dRoot)
    const dg = (...args) => git(dRoot, ...args)
    dg('init', '-q', '-b', 'main')
    dg('config', 'user.name', 'Test')
    dg('config', 'user.email', 'test@example.com')
    dg('config', 'core.autocrlf', 'false')
    put(dRoot, '.gitignore', '.agentdeck-worktrees/\n.agentdeck-store/\n')
    put(dRoot, 'fileA.txt', 'base A\n')
    put(dRoot, 'fileB.txt', 'base B\n')
    dg('add', '-A')
    dg('commit', '-qm', 'init')
    const dMain = dg('rev-parse', 'HEAD')

    const dStore = new TaskStore(path.join(temp, 'decision-store'))
    const dLead = dStore.create({ title: 'decision lead', prompt: 'p', workdir: dRoot, backend: 'x' })
    dStore.update(dLead.id, { status: 'running', runId: 'd-lead-run' })
    const dChild = dStore.create({ title: 'decision child', prompt: 'p', workdir: dRoot, backend: 'x', parentTaskId: dLead.id })
    const dWt = await createWorktree(dRoot, 't_dec_c1', 'main', dChild.id)
    assert.ok(dWt)
    put(dWt.path, 'fileA.txt', 'worker A\n')
    put(dWt.path, 'fileB.txt', 'worker B\n')
    git(dWt.path, 'add', '-A')
    git(dWt.path, 'commit', '-qm', 'worker rewrite target')
    const dSha = git(dWt.path, 'rev-parse', 'HEAD')
    dStore.update(dChild.id, {
      status: 'done', runId: 'd-child-run-1', delegateOwnerRunId: 'd-lead-run',
      workdir: dWt.path, worktree: { ...dWt.metadata, baseSha: dMain }
    })

    // 主区手工改写 fileB 使三方合入必冲突（预演冲突），同时 fileA 真实应用
    put(dRoot, 'fileA.txt', 'worker A\n')
    put(dRoot, 'fileB.txt', 'leader manual rewrite B\n')

    const measured = await inspectLeaderDelivery({
      root: dRoot, tasks: dStore.list(), leaderTaskId: dLead.id, leaderRunId: 'd-lead-run',
      childTaskId: dChild.id, branch: dWt.branch, sourceSha: dSha, targetBranch: 'main'
    })
    assert.equal(measured.status, 'pending')
    assert.deepEqual(measured.paths, ['fileB.txt'])

    const decision = {
      kind: 'resolved', reason: '已手工整合 fileB 改动', at: Date.now(),
      leaderTaskId: dLead.id, leaderRunId: 'd-lead-run',
      childTaskId: dChild.id, childRunId: 'd-child-run-1',
      version: '1'.repeat(64), workspaceDigest: measured.workspaceDigest
    }
    dStore.update(dLead.id, {
      status: 'done', endedAt: Date.now(),
      integration: {
        branch: dWt.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [dWt.branch], retryHeads: { [dWt.branch]: dSha },
        workspaceApplied: { [dWt.branch]: { ...measured.proof, decision } }
      }
    })

    const dCalls = []
    const dPorts = { store: dStore, pushTask() {}, note() {} }
    const dQueue = new MergeQueue({
      store: dStore, enabled: () => true,
      merge: (id, options) => { dCalls.push(id); return mergeTaskIntegrationToBase(dPorts, id, options) }
    })
    const dDeps = { store: dStore, issueStore: { get: () => undefined }, runner: {}, output: new GitOutput(temp) }

    const verifyValidDecision = async (label) => {
      assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 0, `${label}: 排除出待合入统计`)
      const fullItem = ok(await getIntegrations(dDeps, dRoot)).items.find(i => i.branch === dWt.branch)
      const sumItem = ok(await getIntegrations(dDeps, dRoot, 'summary')).items.find(i => i.branch === dWt.branch)
      assert.equal(fullItem.delivery.workspaceApplied, true, label)
      assert.deepEqual(fullItem.delivery.decision, decision, label)
      assert.equal(fullItem.delivery.verdict, 'pending', `${label}: 不冒充提交历史`)
      assert.equal(fullItem.needsMerge, false, label)
      assert.equal(fullItem.archived, false, `${label}: 不允许据此归档清理`)
      assert.equal(sumItem.delivery.workspaceApplied, true, `${label}: summary 一致`)
      assert.deepEqual(sumItem.delivery.decision, decision, `${label}: summary decision 一致`)
    }

    await verifyValidDecision('初始有效人工决定')
    await dQueue.run()
    assert.deepEqual(dCalls, [], '有效人工决定不触发自动合并')
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied?.[dWt.branch]?.decision?.version, decision.version, 'reconcile 保留有效 decision')
    assert.deepEqual(dStore.get(dLead.id).integration?.pendingBranches, [dWt.branch], '保留原始恢复来源')

    const originalRecord = dStore.get(dLead.id).integration
    const replaceDecision = next => dStore.update(dLead.id, { integration: {
      ...originalRecord, workspaceApplied: { [dWt.branch]: { ...measured.proof, decision: next } }
    } })
    replaceDecision({ ...decision, version: 'ver-1' })
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '无效版本不得掩盖待合入来源')
    const peer = dStore.create({ title: 'participant', prompt: 'p', workdir: dRoot, backend: 'x', parentTaskId: dLead.id })
    dStore.update(peer.id, { status: 'done', runId: 'peer-1', delegateOwnerRunId: 'd-lead-run' })
    replaceDecision({ ...decision, participants: { [peer.id]: 'peer-1', [dChild.id]: dChild.runId || decision.childRunId } })
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 0, '所有参与者同代，决定有效')
    dStore.update(peer.id, { runId: 'peer-2' })
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '另一名参与者换代使旧决定失效')
    replaceDecision(decision)

    // 提交手工改写后的 fileB（HEAD 前进但摘要未变且非 worker 原始字节）仍保留有效 decision
    dg('add', 'fileB.txt')
    dg('commit', '-qm', 'user committed manual rewrite')
    await dQueue.run()
    await verifyValidDecision('提交手工改写后摘要仍匹配')

    // 9a. 摘要失效（改写 fileA — 连已应用路径也受摘要绑定）→ 撤证 + 清 retryHeads + 禁止自动重放
    put(dRoot, 'fileA.txt', 'reverted A\n')
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '摘要变化恢复待合入')
    const afterEditItem = ok(await getIntegrations(dDeps, dRoot)).items.find(i => i.branch === dWt.branch)
    assert.equal(afterEditItem.delivery.workspaceApplied, undefined)
    assert.equal(afterEditItem.delivery.decision, undefined)
    assert.equal(afterEditItem.needsMerge, true)
    await dQueue.run()
    assert.deepEqual(dCalls, [], '失效应撤证并清 retryHeads，禁止自动重放')
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '已撤证')
    assert.equal(dStore.get(dLead.id).integration?.retryHeads, undefined, '已清 retryHeads 防重放')
    put(dRoot, 'fileA.txt', 'worker A\n')
    await dQueue.run()
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '撤证后不会自动复活旧 decision')
    assert.deepEqual(dCalls, [], '恢复后仍不自动重放')

    // 9b. 子单代次变化（child.runId 改变）→ 撤证 + 清 retryHeads
    dStore.update(dLead.id, {
      integration: {
        branch: dWt.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [dWt.branch], retryHeads: { [dWt.branch]: dSha },
        workspaceApplied: { [dWt.branch]: { ...measured.proof, targetSha: dg('rev-parse', 'HEAD'), decision } }
      }
    })
    dStore.update(dChild.id, { runId: 'd-child-run-2' })
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '子单代次变化后失效')
    await dQueue.run()
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '子单代次不符撤证')
    assert.equal(dStore.get(dLead.id).integration?.retryHeads, undefined, '子单代次不符清 retryHeads 防重放')
    assert.deepEqual(dCalls, [], '子单代次变化后不自动重放')

    // 9c. 换分支后剔除证据并保留 retryHeads，不合错分支
    dStore.update(dChild.id, { runId: 'd-child-run-1' })
    dStore.update(dLead.id, {
      integration: {
        branch: dWt.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [dWt.branch], retryHeads: { [dWt.branch]: dSha },
        workspaceApplied: { [dWt.branch]: { ...measured.proof, targetSha: dg('rev-parse', 'HEAD'), decision } }
      }
    })
    const beforeReleaseHead = dg('rev-parse', 'HEAD')
    dg('checkout', '-qb', 'release')
    await dQueue.run()
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '换分支撤证')
    assert.equal(dStore.get(dLead.id).integration?.retryHeads?.[dWt.branch], dSha, '换分支保留原目标 retryHeads')
    assert.equal(dg('rev-parse', 'HEAD'), beforeReleaseHead, '换分支不推进目标提交')
    assert.equal(fs.readFileSync(path.join(dRoot, 'fileB.txt'), 'utf8'), 'leader manual rewrite B\n', '换分支不把来源合入非目标分支')
    dCalls.length = 0
    dg('checkout', '-q', 'main')

    // 9d. superseded 决定在来源工作树产生未提交快照变化时撤证并防重放
    const supDecision = { ...decision, kind: 'superseded', reason: '已采纳主区新版实现' }
    dStore.update(dLead.id, {
      integration: {
        branch: dWt.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [dWt.branch], retryHeads: { [dWt.branch]: dSha },
        workspaceApplied: { [dWt.branch]: { ...measured.proof, targetSha: dg('rev-parse', 'HEAD'), decision: supDecision } }
      }
    })
    assert.equal(ok(await getIntegrations(dDeps, dRoot)).items.find(i => i.branch === dWt.branch).delivery.decision.kind, 'superseded')
    put(dWt.path, 'extra-uncommitted.txt', 'new dirty snapshot\n')
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '来源快照变化后 superseded 决定失效')
    await dQueue.run()
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '来源快照变化撤证')
    assert.equal(dStore.get(dLead.id).integration?.retryHeads, undefined, '来源快照变化清 retryHeads 防重放')
    assert.deepEqual(dCalls, [], '来源快照变化后不自动重放')
    fs.unlinkSync(path.join(dWt.path, 'extra-uncommitted.txt'))

    // 9e. 来源出现新提交（sourceSha 变化）时撤证且新提交不自动合入
    dStore.update(dLead.id, {
      integration: {
        branch: dWt.branch, targetBranch: 'main', mode: 'fallback_conflict',
        pendingBranches: [dWt.branch], retryHeads: { [dWt.branch]: dSha },
        workspaceApplied: { [dWt.branch]: { ...measured.proof, targetSha: dg('rev-parse', 'HEAD'), decision: supDecision } }
      }
    })
    const beforeV2Head = dg('rev-parse', 'HEAD')
    put(dWt.path, 'fileB.txt', 'worker B v2\n')
    git(dWt.path, 'add', '-A')
    git(dWt.path, 'commit', '-qm', 'worker v2')
    assert.equal(await countPendingIntegrations(dRoot, '', dStore.list()), 1, '来源新提交后 decision 失效')
    await dQueue.run()
    assert.equal(dStore.get(dLead.id).integration?.workspaceApplied, undefined, '来源新提交撤证')
    assert.equal(dStore.get(dLead.id).integration?.retryHeads?.[dWt.branch], dSha, '保留旧 retryHeads 阻断新提交自动合入')
    assert.equal(dg('rev-parse', 'HEAD'), beforeV2Head, '来源新提交后主分支不前进')
    assert.equal(fs.readFileSync(path.join(dRoot, 'fileB.txt'), 'utf8'), 'leader manual rewrite B\n', '来源新提交不自动合入覆盖主区')

    await dQueue.dispose()
  }
  console.log('Git delivery smoke passed')
} finally {
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}

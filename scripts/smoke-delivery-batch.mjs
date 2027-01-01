import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-delivery-batch-test-')))
assert.equal(path.dirname(temp), parent)
const inside = (...parts) => {
  const absolute = path.resolve(temp, ...parts)
  const relative = path.relative(temp, absolute)
  assert(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  return absolute
}
const root = inside('主区 repo')
const sourcePath = inside('脏来源')
const sourceTwo = inside('并行来源')
const sparsePath = inside('稀疏来源')
const largePath = inside('干净大仓来源')
const fixture = inside('branch fixture')
const bundle = inside('batch.cjs')
const repoRoot = path.resolve(import.meta.dirname, '..')
const git = (cwd, ...args) => {
  inside(cwd)
  return execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trimEnd()
}
const put = (cwd, name, content) => {
  const file = inside(cwd, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}
const commit = (cwd, message) => {
  git(cwd, 'add', '-A')
  git(cwd, 'commit', '-m', message)
  return git(cwd, 'rev-parse', 'HEAD')
}
const captureDisk = top => {
  const hash = createHash('sha256')
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = inside(dir, name)
      const relative = `${prefix}${name}`
      const stat = fs.lstatSync(file)
      hash.update(JSON.stringify([relative, stat.mode]))
      if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(file))
      else if (stat.isDirectory()) walk(file, `${relative}/`)
      else hash.update(fs.readFileSync(file))
    }
  }
  walk(inside(top), '')
  return hash.digest('hex')
}
const file = (batch, name) => {
  const found = batch.files.find(row => row.info.path === name)
  assert(found, `missing batch file ${name}`)
  return found
}
const show = (batch, name) => file(batch, name).plan.next.bytes?.toString()
const line = (first, last) => `${first}\nfixed 1\nfixed 2\nfixed 3\n${last}\n`
const link = inside(root, 'link-parent')

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: inside('global.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    TEMP: temp, TMP: temp, TMPDIR: temp
  })
  await build({
    stdin: { resolveDir: repoRoot, contents: `
      export { prepareBatch } from './src/main/git-ui/delivery-batch'
      export { pinDelivery } from './src/main/git-ui/delivery-archive'
    ` },
    bundle: true, format: 'cjs', platform: 'node', external: ['electron'], outfile: bundle
  })
  const { prepareBatch, pinDelivery } = createRequire(import.meta.url)(bundle)

  fs.mkdirSync(root)
  git(root, 'init', '-b', 'main')
  git(root, 'config', 'user.name', 'Batch Test')
  git(root, 'config', 'user.email', 'batch-test@example.com')
  git(root, 'config', 'core.autocrlf', 'false')
  git(root, 'config', 'commit.gpgSign', 'false')
  put(root, 'same.txt', line('one', 'last'))
  put(root, 'overlap.txt', line('one', 'last'))
  put(root, 'mixed.txt', 'one\r\nfixed 1\nfixed 2\r\nfixed 3\nlast\r\n')
  put(root, 'binary.dat', Buffer.from([0, 1]))
  put(root, 'gone.txt', 'old\n')
  put(root, 'index.txt', 'old\n')
  put(root, 'history.txt', 'old\n')
  put(root, 'replay.txt', 'old\n')
  put(root, 'cone/tracked.txt', 'inside cone\n')
  put(root, 'omitted/large.txt', Buffer.alloc(2 * 1024 * 1024, 97))
  const base = commit(root, 'base')
  git(root, 'worktree', 'add', '--detach', fixture, base)
  const branch = (name, start, edit) => {
    git(fixture, 'switch', '-c', name, start)
    edit(fixture)
    const sha = commit(fixture, name)
    git(fixture, 'switch', '--detach', base)
    return sha
  }
  const asSource = (seq, branch, sourceSha, options = {}) => ({ root, targetSha: base, seq, branch, baseSha: base, sourceSha, ...options })

  const a = asSource(1, 'a', branch('a', base, dir => {
    put(dir, 'same.txt', line('A', 'last'))
    put(dir, 'overlap.txt', line('A', 'last'))
    put(dir, 'mixed.txt', 'A\r\nfixed 1\nfixed 2\r\nfixed 3\nlast\r\n')
    put(dir, 'new.txt', 'first task\n')
    put(dir, 'index.txt', 'worker\n')
    put(dir, 'binary.dat', Buffer.from([0, 2]))
    fs.unlinkSync(inside(dir, 'gone.txt'))
  }))
  const b = asSource(2, 'b', branch('b', base, dir => {
    put(dir, 'same.txt', line('one', 'B'))
    put(dir, 'overlap.txt', line('B', 'last'))
    put(dir, 'mixed.txt', 'one\r\nfixed 1\nfixed 2\r\nfixed 3\nB\r\n')
    put(dir, 'binary.dat', Buffer.from([0, 3]))
    put(dir, 'b-only.txt', 'second task\n')
  }))
  git(root, 'branch', 'empty', base)
  const empty = asSource(3, 'empty', base)
  const before = captureDisk(root)
  const ordered = await prepareBatch([a, b, empty])
  assert.deepEqual(ordered.sources.map(source => [source.seq, source.snapshotSha]), [[1, a.sourceSha], [2, b.sourceSha], [3, base]])
  assert.equal(new Set(ordered.files.map(row => row.info.path)).size, ordered.files.length)
  assert.equal(show(ordered, 'same.txt'), line('A', 'B'))
  assert.equal(file(ordered, 'same.txt').info.action, 'merge')
  assert.deepEqual(file(ordered, 'same.txt').info.seqs, [1, 2])
  assert.deepEqual(file(ordered, 'same.txt').contributions.map(item => [item.seq, item.base.bytes.toString(), item.source.bytes.toString()]),
    [[1, line('one', 'last'), line('A', 'last')], [2, line('one', 'last'), line('one', 'B')]])
  assert.equal(show(ordered, 'mixed.txt'), 'A\r\nfixed 1\nfixed 2\r\nfixed 3\nB\r\n')
  const overlap = file(ordered, 'overlap.txt')
  assert.equal(overlap.info.action, 'conflict')
  assert(overlap.plan.skip)
  assert.deepEqual(overlap.info.conflicts, [{ start: 1, end: 5 }])
  assert.equal(overlap.plan.original.bytes.toString(), line('one', 'last'))
  assert.match(overlap.plan.next.bytes.toString(), /^<<<<<<< 工作区\nA\n=======\nB\n>>>>>>> 任务交付\n/)
  assert.equal(file(ordered, 'binary.dat').info.action, 'conflict')
  assert.equal(file(ordered, 'binary.dat').info.binary, true)
  assert.equal(file(ordered, 'gone.txt').info.status, 'delete')
  assert.equal(file(ordered, 'gone.txt').plan.next.bytes, undefined)
  assert.equal(show(ordered, 'new.txt'), 'first task\n')
  assert.equal(show(ordered, 'b-only.txt'), 'second task\n')
  assert.notEqual((await prepareBatch([b, a, empty])).digest, ordered.digest)
  assert.equal((await prepareBatch([empty])).files.length, 0)
  assert.equal(captureDisk(root), before)
  const tempInside = inside(root, 'unsafe-temp')
  fs.mkdirSync(tempInside)
  Object.assign(process.env, { TEMP: tempInside, TMP: tempInside, TMPDIR: tempInside })
  try {
    await assert.rejects(prepareBatch([a, b]), /临时目录位于真实仓库外/)
    assert.deepEqual(fs.readdirSync(tempInside), [])
  } finally {
    Object.assign(process.env, { TEMP: temp, TMP: temp, TMPDIR: temp })
    fs.rmdirSync(tempInside)
  }
  git(root, 'update-ref', 'refs/heads/empty', a.sourceSha, base)
  await assert.rejects(prepareBatch([empty]), /来源分支已变化/)
  git(root, 'update-ref', 'refs/heads/empty', base, a.sourceSha)
  console.log('PASS ordered disjoint and mixed-EOL merges, whole-path conflict with lines 1–5, binary, add, delete, empty, zero writes')

  put(root, 'same.txt', line('one', 'user'))
  put(root, 'new.txt', 'untracked occupant\n')
  put(root, 'index.txt', 'staged 1\n')
  git(root, 'add', 'index.txt')
  put(root, 'index.txt', 'local unstaged\n')
  const dirtyBefore = captureDisk(root)
  const dirty = await prepareBatch([a])
  assert.equal(show(dirty, 'same.txt'), line('A', 'user'))
  assert.equal(file(dirty, 'new.txt').info.action, 'conflict')
  assert.match(file(dirty, 'new.txt').info.reason, /未跟踪/)
  assert.equal(file(dirty, 'index.txt').info.action, 'blocked')
  assert.equal(captureDisk(root), dirtyBefore)
  assert.equal((await prepareBatch([a])).digest, dirty.digest)
  put(root, 'same.txt', line('one', 'user changed'))
  const drift = await prepareBatch([a])
  assert.notEqual(drift.digest, dirty.digest)
  assert.equal(show(drift, 'same.txt'), line('A', 'user changed'))
  put(root, 'index.txt', 'staged 2\n')
  git(root, 'add', 'index.txt')
  put(root, 'index.txt', 'local unstaged\n')
  assert.notEqual((await prepareBatch([a])).digest, drift.digest)
  if (process.platform !== 'win32') {
    const priorMode = await prepareBatch([a])
    fs.chmodSync(inside(root, 'same.txt'), 0o755)
    const changedMode = await prepareBatch([a])
    assert.notEqual(changedMode.digest, priorMode.digest)
    assert.equal(file(changedMode, 'same.txt').plan.next.mode, 0o755)
    fs.chmodSync(inside(root, 'same.txt'), 0o644)
  } else {
    const priorMode = await prepareBatch([a])
    git(root, 'update-index', '--chmod=+x', 'index.txt')
    assert.notEqual((await prepareBatch([a])).digest, priorMode.digest)
  }
  git(root, 'restore', '--source=HEAD', '--staged', '--worktree', 'same.txt', 'index.txt')
  fs.unlinkSync(inside(root, 'new.txt'))
  put(root, 'new.txt', '')
  git(root, 'add', '-N', 'new.txt')
  const intent = await prepareBatch([a])
  assert.equal(file(intent, 'new.txt').info.action, 'blocked')
  git(root, 'add', 'new.txt')
  assert.notEqual((await prepareBatch([a])).digest, intent.digest)
  git(root, 'restore', '--staged', '--', 'new.txt')
  fs.unlinkSync(inside(root, 'new.txt'))
  console.log('PASS dirty target merge, untracked collision, divergent staged/unstaged protection, and byte/index/mode version drift')

  const aliasedA = asSource(4, 'aliased-a', branch('aliased-a', base, dir => put(dir, 'Folder/a.txt', 'A\n')))
  const aliasedB = asSource(5, 'aliased-b', branch('aliased-b', base, dir => put(dir, 'folder/b.txt', 'B\n')))
  const parentFile = asSource(6, 'parent-file', branch('parent-file', base, dir => put(dir, 'container', 'parent\n')))
  const childFile = asSource(7, 'child-file', branch('child-file', base, dir => put(dir, 'container/child', 'child\n')))
  const linkFile = asSource(8, 'link-file', branch('link-file', base, dir => put(dir, 'link-parent/child', 'unsafe\n')))
  const linkDest = inside('link-target')
  fs.mkdirSync(linkDest)
  fs.symlinkSync(linkDest, link, process.platform === 'win32' ? 'junction' : 'dir')
  const obstructed = await prepareBatch([aliasedA, aliasedB, parentFile, childFile, linkFile])
  assert.equal(obstructed.files.length, 5)
  for (const row of obstructed.files) {
    assert.equal(row.info.action, 'blocked')
    assert(row.info.reason)
    assert(row.plan.skip)
  }
  fs.unlinkSync(link)
  fs.mkdirSync(link)
  git(link, 'init', '-b', 'main')
  const nested = file(await prepareBatch([linkFile]), 'link-parent/child')
  assert.equal(nested.info.action, 'blocked')
  assert.match(nested.info.reason, /嵌套 Git/)
  fs.rmSync(inside(link), { recursive: true })
  put(root, 'folder/existing.txt', 'A lowercase real directory\n')
  assert.equal(file(await prepareBatch([aliasedA]), 'Folder/a.txt').info.action, 'blocked')
  console.log('PASS whole-path protection for alias and parent/child collisions and disk junctions or links')

  const replay = branch('replay', base, dir => put(dir, 'replay.txt', 'leader edit\n'))
  const afterReplay = branch('after-replay', replay, dir => put(dir, 'after-replay.txt', 'worker after replay\n'))
  const replayResult = await prepareBatch([asSource(9, 'after-replay', afterReplay, { baseSha: replay })])
  assert.deepEqual(replayResult.files.map(row => row.info.path), ['after-replay.txt'])
  git(root, 'worktree', 'add', '-b', 'sparse-live', sparsePath, base)
  git(sparsePath, 'sparse-checkout', 'set', '--cone', '--sparse-index', 'cone')
  put(sparsePath, 'cone/tracked.txt', 'clean sparse delivery\n')
  const sparseHead = commit(sparsePath, 'sparse live')
  assert(!fs.existsSync(inside(sparsePath, 'omitted', 'large.txt')))
  const sparse = asSource(10, 'sparse-live', sparseHead, { worktreePath: sparsePath })
  const cleanSparse = await prepareBatch([sparse])
  assert.deepEqual(cleanSparse.files.map(row => row.info.path), ['cone/tracked.txt'])
  assert.equal(show(cleanSparse, 'cone/tracked.txt'), 'clean sparse delivery\n')
  put(sparsePath, 'cone/tracked.txt', 'dirty sparse delivery\n')
  const sparseBefore = captureDisk(root)
  await assert.rejects(prepareBatch([sparse]), /不支持稀疏/)
  assert.equal(captureDisk(root), sparseBefore)

  git(root, 'worktree', 'add', '-b', 'large-live', largePath, base)
  put(largePath, 'unrelated-large.dat', Buffer.alloc(33 * 1024 * 1024, 97))
  const largeBase = commit(largePath, 'large unrelated baseline')
  put(largePath, 'delivery.txt', 'small delivery\n')
  const largeHead = commit(largePath, 'small delivery in large working tree')
  const largeBefore = [root, largePath].map(captureDisk)
  const large = await prepareBatch([asSource(14, 'large-live', largeHead, { baseSha: largeBase, worktreePath: largePath })])
  assert.deepEqual(large.files.map(row => row.info.path), ['delivery.txt'])
  assert.equal(show(large, 'delivery.txt'), 'small delivery\n')
  await assert.rejects(prepareBatch([asSource(14, 'large-live', largeHead, { worktreePath: largePath })]), /超.*上限/)
  assert.deepEqual([root, largePath].map(captureDisk), largeBefore)
  console.log('PASS replay baseline, clean sparse commit, clean worktree with an unrelated 33 MiB file, and explicit rejection of dirty sparse capture')

  git(root, 'worktree', 'add', '-b', 'dirty-live', sourcePath, base)
  git(root, 'worktree', 'add', '-b', 'dirty-other', sourceTwo, base)
  const live = asSource(11, 'dirty-live', base, { worktreePath: sourcePath })
  const other = asSource(12, 'dirty-other', base, { worktreePath: sourceTwo })
  const raw = 'dirty one\r\nstill LF\nlast\r\n'
  put(sourcePath, 'raw-new.txt', 'staged prior\n')
  git(sourcePath, 'add', 'raw-new.txt')
  put(sourcePath, 'raw-new.txt', raw)
  put(sourcePath, 'untracked-live.txt', 'never staged\n')
  fs.unlinkSync(inside(sourcePath, 'gone.txt'))
  put(sourceTwo, 'parallel.txt', 'other worktree\n')
  const liveBefore = [root, sourcePath, sourceTwo].map(captureDisk)
  const [captured, concurrently] = await Promise.all([prepareBatch([live]), prepareBatch([other])])
  assert.deepEqual([root, sourcePath, sourceTwo].map(captureDisk), liveBefore)
  assert.notEqual(captured.sources[0].snapshotSha, base)
  assert.notEqual(concurrently.sources[0].snapshotSha, captured.sources[0].snapshotSha)
  assert.deepEqual(captured.files.map(row => row.info.path), ['gone.txt', 'raw-new.txt', 'untracked-live.txt'])
  assert.equal(file(captured, 'gone.txt').plan.next.bytes, undefined)
  assert.equal(show(captured, 'raw-new.txt'), raw)
  assert.equal(file(captured, 'raw-new.txt').contributions[0].source.bytes.toString(), raw)
  assert.equal(show(concurrently, 'parallel.txt'), 'other worktree\n')
  assert.throws(() => git(root, 'cat-file', '-t', captured.sources[0].snapshotSha))
  put(sourcePath, 'raw-new.txt', raw.replace('dirty one', 'dirty two'))
  assert.notEqual((await prepareBatch([live])).digest, captured.digest)
  put(sourcePath, 'raw-new.txt', raw)

  const archive = await pinDelivery(live)
  git(root, 'worktree', 'remove', '--force', sourcePath)
  const archived = asSource(11, 'dirty-live', base, { archivedSnapshotSha: archive.snapshotSha })
  const archiveBefore = captureDisk(root)
  const archivedResult = await prepareBatch([archived])
  assert.equal(archivedResult.sources[0].snapshotSha, archive.snapshotSha)
  assert.equal(show(archivedResult, 'raw-new.txt'), raw)
  assert.equal(show(archivedResult, 'untracked-live.txt'), 'never staged\n')
  assert.equal(captureDisk(root), archiveBefore)
  console.log('PASS parallel isolated captures of real dirty worktrees, staged/unstaged bytes, unstaged deletion, untracked addition, and archived snapshot')

  const history = asSource(13, 'history', branch('history', base, dir => put(dir, 'history.txt', 'worker version\n')))
  git(root, 'cherry-pick', history.sourceSha)
  const landed = git(root, 'rev-parse', 'HEAD')
  assert.equal(file(await prepareBatch([{ ...history, targetSha: landed }]), 'history.txt').info.action, 'applied')
  put(root, 'history.txt', 'old\n')
  const edited = file(await prepareBatch([{ ...history, targetSha: landed }]), 'history.txt')
  assert.equal(edited.info.action, 'blocked')
  assert.equal(edited.plan.next.bytes.toString(), 'old\n')
  put(root, 'history.txt', 'new committed version\n')
  const superseded = commit(root, 'later user history')
  const later = file(await prepareBatch([{ ...history, targetSha: superseded }]), 'history.txt')
  assert.equal(later.info.action, 'applied')
  assert.equal(later.plan.next.bytes.toString(), 'new committed version\n')
  await assert.rejects(prepareBatch([history]), /目标 HEAD 已变化/)
  console.log('PASS committed delivery retains later disk and historical revisions, and stale target rejects')
} finally {
  if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link)
  assert.equal(path.dirname(fs.realpathSync(temp)), parent)
  fs.rmSync(temp, { recursive: true, force: true })
}

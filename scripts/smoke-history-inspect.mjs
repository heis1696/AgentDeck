import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const parent = fs.realpathSync(os.tmpdir())
const prefix = 'agentdeck-history-inspect-test-'
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, prefix)))
assert.equal(path.dirname(temp), parent)
assert(path.basename(temp).startsWith(prefix))
const root = path.join(temp, 'target repo')
const sourcePath = path.join(temp, 'source worktree')
const parallelPath = path.join(temp, 'parallel worktree')
const ordinaryPath = path.join(temp, 'ordinary repo')
const scratch = path.join(temp, 'scratch')
const bundle = path.join(temp, 'history.cjs')
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
const text = (cwd, ...args) => git(cwd, ...args).toString().trimEnd()
const put = (cwd, file, data) => fs.writeFileSync(path.join(cwd, file), data)
const read = (cwd, file) => fs.readFileSync(path.join(cwd, file))
const rm = (cwd, file) => fs.unlinkSync(path.join(cwd, file))
const oid = cwd => text(cwd, 'rev-parse', 'HEAD')

function snapshot(directory) {
  const found = {}
  const visit = (absolute, name) => {
    const stat = fs.lstatSync(absolute, { bigint: true })
    // atime is controlled by the filesystem, including on an ordinary read.
    const entry = { mode: stat.mode, mtime: stat.mtimeNs, ctime: stat.ctimeNs }
    if (stat.isDirectory()) {
      found[name] = entry
      for (const child of fs.readdirSync(absolute).sort()) visit(path.join(absolute, child), `${name}/${child}`)
    } else {
      assert(stat.isFile(), absolute)
      found[name] = { ...entry, bytes: fs.readFileSync(absolute) }
    }
  }
  visit(directory, path.basename(directory))
  return found
}

function fixtureSnapshot() {
  return { root: snapshot(root), source: snapshot(sourcePath), parallel: snapshot(parallelPath) }
}

function init(directory, ...args) {
  fs.mkdirSync(directory)
  git(directory, 'init', '-b', 'main', ...args)
  git(directory, 'config', 'user.name', 'History Test')
  git(directory, 'config', 'user.email', 'history-test@example.com')
  git(directory, 'config', 'core.autocrlf', 'true')
  git(directory, 'config', 'core.safecrlf', 'false')
}

try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  fs.mkdirSync(scratch)
  Object.assign(process.env, {
    HOME: temp, USERPROFILE: temp, XDG_CONFIG_HOME: temp, GIT_CONFIG_NOSYSTEM: '1',
    TEMP: scratch, TMP: scratch, TMPDIR: scratch
  })
  await build({
    stdin: { resolveDir: path.resolve(import.meta.dirname, '..'), contents: `
      export { inspectHistorySource } from './src/main/git-ui/history-inspect'
      export { deliverySnapshot, git as ordinaryGit } from './src/main/git-ui/delivery'
    ` },
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: bundle
  })
  const { inspectHistorySource, deliverySnapshot, ordinaryGit } = createRequire(import.meta.url)(bundle)
  const unchanged = async action => {
    const before = fixtureSnapshot()
    const scratchBefore = fs.readdirSync(scratch)
    const envBefore = { ...process.env }
    try {
      return await action()
    } finally {
      assert.deepEqual(fixtureSnapshot(), before, 'preview changed repository metadata, objects, index, worktree, or sidecar')
      assert.deepEqual(fs.readdirSync(scratch), scratchBefore, 'preview leaked a temporary directory')
      assert.deepEqual({ ...process.env }, envBefore, 'preview changed the process environment')
    }
  }

  init(root)
  const attrs = '*.txt text\n'
  put(root, '.gitattributes', attrs)
  put(root, '.gitignore', 'private.secret\n.agentdeck-reports/\n.agentdeck-worktrees/\n')
  put(root, 'layer.txt', 'initial layer\n')
  fs.mkdirSync(path.join(root, 'build'))
  put(root, 'build/tracked.txt', 'tracked generated path\n')
  git(root, 'add', '.')
  git(root, 'commit', '-m', 'target baseline')
  const targetBase = oid(root)

  git(root, 'worktree', 'add', '-b', 'agentdeck/source', sourcePath, targetBase)
  put(sourcePath, 'replayed.txt', 'leader work in progress\n')
  git(sourcePath, 'add', 'replayed.txt')
  git(sourcePath, 'commit', '-m', 'agentdeck: baseline')
  const baseSha = oid(sourcePath)
  put(sourcePath, 'first.txt', 'first delivered change\n')
  put(sourcePath, 'second.txt', 'second delivered change\n')
  git(sourcePath, 'add', 'first.txt', 'second.txt')
  git(sourcePath, 'commit', '-m', 'source delivery')
  const sourceSha = oid(sourcePath)
  const source = { root, branch: 'agentdeck/source', baseSha, sourceSha, worktreePath: sourcePath }
  git(root, 'branch', 'agentdeck/branch-only', sourceSha)
  const branchOnly = { ...source, branch: 'agentdeck/branch-only', worktreePath: undefined }
  git(root, 'worktree', 'add', '-b', 'agentdeck/parallel', parallelPath, sourceSha)
  const parallel = { ...source, branch: 'agentdeck/parallel', worktreePath: parallelPath }
  git(root, 'config', 'filter.lfs.clean', 'unexpected-lfs-command')
  for (const dir of [root, sourcePath, parallelPath]) {
    fs.mkdirSync(path.join(dir, '.agentdeck-reports'))
    put(dir, '.agentdeck-reports/report.md', 'kept private\n')
  }
  fs.mkdirSync(path.join(root, '.agentdeck-worktrees'))
  put(root, '.agentdeck-worktrees/leases.json', 'preserve lease fixture\n')
  put(root, '.git/agentdeck-pool.json', 'preserve pool metadata fixture\n')

  const clean = await unchanged(() => inspectHistorySource(source, targetBase))
  assert.equal(clean.report.baseSha, baseSha)
  assert.equal(clean.report.snapshotSha, sourceSha)
  assert.equal(clean.report.verdict, 'pending')
  assert.deepEqual(clean.report.files.map(file => file.path), ['first.txt', 'second.txt'])
  assert.equal(clean.indexTreeSha, text(root, 'rev-parse', `${sourceSha}^{tree}`))
  assert.notEqual(clean.rawTreeSha, clean.indexTreeSha, 'CRLF checkout is accounted for without declaring it dirty')
  assert.equal(clean.dirty, false)
  assert.match(clean.workspaceDigest, /^[a-f0-9]{64}$/)
  const withoutWorktree = await unchanged(() => inspectHistorySource(branchOnly, targetBase))
  assert.equal(withoutWorktree.rawTreeSha, undefined)
  assert.deepEqual(withoutWorktree.report, clean.report)
  const empty = await unchanged(() => inspectHistorySource({ ...branchOnly, baseSha: sourceSha }, targetBase))
  assert.equal(empty.report.verdict, 'empty')
  console.log('PASS replay baseline excludes leader changes, clean CRLF checkout, branch-only and empty evidence')

  put(root, 'first.txt', read(sourcePath, 'first.txt'))
  git(root, 'add', 'first.txt')
  git(root, 'commit', '-m', 'manually applied one file')
  const partialSha = oid(root)
  const partial = await unchanged(() => inspectHistorySource(source, partialSha))
  assert.equal(partial.report.verdict, 'partial')
  assert.equal(partial.report.workspaceApplied, undefined)
  put(root, 'second.txt', read(sourcePath, 'second.txt'))
  const applied = await unchanged(() => inspectHistorySource(source, partialSha))
  assert.equal(applied.report.verdict, 'partial')
  assert.equal(applied.report.workspaceApplied, true)
  assert.notEqual(applied.workspaceDigest, partial.workspaceDigest)
  git(root, 'add', 'second.txt')
  git(root, 'commit', '-m', 'manually applied other file')
  const landedSha = oid(root)
  const landed = await unchanged(() => inspectHistorySource(source, landedSha))
  assert.equal(landed.report.verdict, 'landed')
  assert(landed.report.files.every(file => file.state === 'identical'))
  console.log('PASS partial target, workspace-applied target, and manually landed target')

  const originalLayer = read(sourcePath, 'layer.txt')
  put(sourcePath, 'layer.txt', 'staged content\r\n')
  git(sourcePath, 'add', 'layer.txt')
  put(sourcePath, 'layer.txt', originalLayer)
  const stagedOnly = await unchanged(() => inspectHistorySource(source, landedSha))
  assert.equal(stagedOnly.dirty, true)
  assert.equal(stagedOnly.report.snapshotSha, sourceSha)
  assert.equal(stagedOnly.report.includesUncommitted, false)
  assert.notEqual(stagedOnly.indexTreeSha, clean.indexTreeSha)
  assert.equal(stagedOnly.rawTreeSha, clean.rawTreeSha)

  // Existing objects duplicated by a dirty checkout must retain metadata too.
  const reused = text(sourcePath, 'rev-parse', ':layer.txt')
  const loose = path.join(root, '.git', 'objects', reused.slice(0, 2), reused.slice(2))
  const old = new Date(2000, 0, 1)
  fs.utimesSync(loose, old, old)
  put(sourcePath, 'layer.txt', 'different working copy\r\nmixed EOL\n')
  put(sourcePath, 'staged-blob-copy.txt', 'staged content\r\n')
  put(sourcePath, 'untracked.bin', Buffer.from([0, 13, 10, 255]))
  const dirty = await unchanged(() => inspectHistorySource(source, landedSha))
  assert.equal(dirty.dirty, true)
  assert.equal(dirty.report.includesUncommitted, true)
  assert.equal(dirty.indexTreeSha, stagedOnly.indexTreeSha)
  assert.notEqual(dirty.rawTreeSha, stagedOnly.rawTreeSha)
  assert.deepEqual(dirty.report.files.filter(file => file.state !== 'identical').map(file => file.path),
    ['layer.txt', 'staged-blob-copy.txt', 'untracked.bin'])
  assert.equal(dirty.report.files.find(file => file.path === 'untracked.bin').binary, true)
  assert.throws(() => text(root, 'cat-file', '-t', dirty.report.snapshotSha))
  assert.equal(await deliverySnapshot(sourceSha, sourcePath), dirty.report.snapshotSha)
  console.log('PASS diverging index and disk, untracked binary, loose object metadata, and ordinary snapshot SHA compatibility')

  git(root, 'gc')
  const packs = fs.readdirSync(path.join(root, '.git', 'objects', 'pack')).filter(file => file.endsWith('.pack'))
  assert(packs.length)
  for (const pack of packs) fs.utimesSync(path.join(root, '.git', 'objects', 'pack', pack), old, old)
  put(parallelPath, 'other.txt', 'isolated concurrent data\n')
  init(ordinaryPath)
  put(ordinaryPath, 'initial.txt', 'ordinary repository\n')
  git(ordinaryPath, 'add', '.')
  git(ordinaryPath, 'commit', '-m', 'ordinary baseline')
  put(ordinaryPath, 'initial.txt', 'ordinary repository update\n')
  const ordinaryBase = oid(ordinaryPath)
  const [first, other, , ordinary] = await unchanged(() => Promise.all([
    inspectHistorySource(source, landedSha),
    inspectHistorySource(parallel, landedSha),
    assert.rejects(inspectHistorySource({ ...parallel, expectedSnapshotSha: sourceSha }, landedSha), /预期快照/),
    deliverySnapshot(ordinaryBase, ordinaryPath)
  ]))
  assert.deepEqual(first, dirty)
  assert.notEqual(other.report.snapshotSha, dirty.report.snapshotSha)
  assert(other.report.files.some(file => file.path === 'other.txt'))
  assert(!other.report.files.some(file => file.path === 'untracked.bin'))
  assert.equal(text(ordinaryPath, 'cat-file', '-t', ordinary), 'commit')
  assert.equal((await ordinaryGit(ordinaryPath, ['rev-parse', '--git-path', 'objects'], {
    env: { GIT_OBJECT_DIRECTORY: path.join(scratch, 'untrusted') }
  })).stdout.trim(), '.git/objects')
  console.log('PASS packed objects and concurrent previews, late rejection cleanup, and independent ordinary Git')

  const failsWithoutWrites = (input, target, reason) =>
    unchanged(() => assert.rejects(inspectHistorySource(input, target), reason))
  for (const dir of [sourcePath, root]) {
    git(dir, 'update-index', '--split-index')
    const gitDir = text(dir, 'rev-parse', '--absolute-git-dir')
    const shared = fs.readdirSync(gitDir).filter(file => file.startsWith('sharedindex.'))
    assert(shared.length)
    for (const file of shared) fs.utimesSync(path.join(gitDir, file), old, old)
    await failsWithoutWrites(source, landedSha, /拆分索引/)
    git(dir, 'update-index', '--no-split-index')
  }
  await failsWithoutWrites({ ...source, worktreePath: undefined }, landedSha, /仍有工作树/)
  await failsWithoutWrites({ ...source, worktreePath: parallelPath }, landedSha, /仓库、分支或 HEAD/)
  await failsWithoutWrites({ ...source, baseSha: 'invalid' }, landedSha, /有效的 Git/)
  await failsWithoutWrites(source, '0'.repeat(landedSha.length), /对象|fatal/)
  put(sourcePath, 'private.secret', 'unknown ignored bytes\n')
  await failsWithoutWrites(source, landedSha, /未知忽略文件/)
  rm(sourcePath, 'private.secret')
  const generatedBefore = read(sourcePath, 'build/tracked.txt')
  put(sourcePath, 'build/tracked.txt', 'excluded change\n')
  await failsWithoutWrites(source, landedSha, /生成物规则/)
  put(sourcePath, 'build/tracked.txt', generatedBefore)
  const attributesBefore = read(sourcePath, '.gitattributes')
  put(sourcePath, '.gitattributes', '*.txt filter=lfs\n')
  await failsWithoutWrites(source, landedSha, /内容转换属性/)
  put(sourcePath, '.gitattributes', attributesBefore)
  git(root, 'config', 'remote.origin.promisor', 'true')
  await failsWithoutWrites(source, landedSha, /按需获取/)
  git(root, 'config', '--unset', 'remote.origin.promisor')
  git(root, 'config', 'i18n.commitEncoding', 'ISO-8859-1')
  await failsWithoutWrites(source, landedSha, /快照提交编码/)
  git(root, 'config', '--unset', 'i18n.commitEncoding')

  for (const dir of [root, sourcePath]) git(dir, 'update-index', '--index-version', '4')
  process.env.GIT_TRACE = path.join(root, '.git/preview-trace')
  process.env.GIT_TRACE2_EVENT = path.join(sourcePath, '.agentdeck-reports/preview-trace')
  try {
    assert.deepEqual(await unchanged(() => inspectHistorySource(source, landedSha)), dirty)
  } finally {
    delete process.env.GIT_TRACE
    delete process.env.GIT_TRACE2_EVENT
  }

  const tempEnv = [process.env.TEMP, process.env.TMP, process.env.TMPDIR]
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(sourcePath, '.agentdeck-reports')
  try {
    await failsWithoutWrites(source, landedSha, /临时目录位于仓库的工作树内/)
  } finally {
    [process.env.TEMP, process.env.TMP, process.env.TMPDIR] = tempEnv
  }
  console.log('PASS split and v4 indexes, missing or stale identity and objects, ignored/excluded content, LFS, lazy fetch, tracing and unsafe temporary path')

  const wideRoot = path.join(temp, 'sha256 repo')
  init(wideRoot, '--object-format=sha256')
  put(wideRoot, 'versioned.txt', 'previous\n')
  git(wideRoot, 'add', 'versioned.txt')
  git(wideRoot, 'commit', '-m', 'base')
  const wideHead = oid(wideRoot)
  const widePath = path.join(temp, 'sha256 worktree')
  git(wideRoot, 'worktree', 'add', '-b', 'agentdeck/sha256', widePath, wideHead)
  put(widePath, 'versioned.txt', 'dirty worktree\n')
  const wideSource = {
    root: wideRoot, branch: 'agentdeck/sha256', baseSha: wideHead, sourceSha: wideHead, worktreePath: widePath
  }
  const wideBefore = [snapshot(wideRoot), snapshot(widePath)]
  const wide = await unchanged(() => inspectHistorySource(wideSource, wideHead))
  assert.deepEqual([snapshot(wideRoot), snapshot(widePath)], wideBefore)
  assert.equal(wide.dirty, true)
  assert.equal(wide.report.verdict, 'pending')
  assert.match(wide.report.snapshotSha, /^[a-f0-9]{64}$/)
  const wideBlob = text(wideRoot, 'rev-parse', `${wideHead}:versioned.txt`)
  rm(wideRoot, `.git/objects/${wideBlob.slice(0, 2)}/${wideBlob.slice(2)}`)
  const damagedBefore = [snapshot(wideRoot), snapshot(widePath)]
  await unchanged(() => assert.rejects(inspectHistorySource(wideSource, wideHead), /对象缺失/))
  assert.deepEqual([snapshot(wideRoot), snapshot(widePath)], damagedBefore)
  console.log('PASS SHA-256 snapshots and fail-closed evidence for a missing blob behind an otherwise empty delivery')
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

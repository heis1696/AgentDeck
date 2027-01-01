import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const tempRoot = fs.realpathSync.native(os.tmpdir())
const scratch = fs.mkdtempSync(path.join(tempRoot, 'agentdeck-delivery-write-smoke-'))
assert.equal(path.dirname(scratch), tempRoot)
assert.match(path.basename(scratch), /^agentdeck-delivery-write-smoke-[a-zA-Z0-9]+$/)
const repoRoot = path.resolve(import.meta.dirname, '..')
assert.notEqual(fs.realpathSync.native(scratch), fs.realpathSync.native(repoRoot))
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
Object.assign(gitEnv, { GIT_CONFIG_GLOBAL: path.join(scratch, 'absent-config'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' })

function fixture(name, files = { a: 'original a\n', b: 'original b\n' }) {
  const root = path.join(scratch, name)
  assert.equal(path.dirname(root), scratch)
  fs.mkdirSync(root)
  const git = (args, input) => execFileSync('git', ['-C', root, ...args], { env: gitEnv, input, windowsHide: true, stdio: 'pipe' }).toString().trimEnd()
  const file = name => path.join(root, name)
  const put = (name, value) => fs.writeFileSync(file(name), value)
  const read = name => fs.readFileSync(file(name))
  const mode = name => fs.statSync(file(name)).mode & 0o777
  const has = name => fs.existsSync(file(name))
  const remove = name => fs.unlinkSync(file(name))
  git(['init', '-b', 'main'])
  assert.equal(fs.realpathSync.native(git(['rev-parse', '--show-toplevel'])), fs.realpathSync.native(root))
  for (const [key, value] of Object.entries({
    'user.name': 'Delivery smoke', 'user.email': 'delivery-smoke@example.test',
    'core.autocrlf': 'false', 'core.fsmonitor': 'false', 'core.splitIndex': 'false',
    'commit.gpgSign': 'false', 'core.hooksPath': path.join(scratch, 'no-hooks')
  })) git(['config', key, value])
  for (const [fileName, contents] of Object.entries(files)) put(fileName, contents)
  git(['add', '--', '.'])
  git(['commit', '-m', 'fixture'])
  const indexPath = git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])
  assert.equal(fs.realpathSync.native(path.dirname(indexPath)), fs.realpathSync.native(file('.git')))
  const index = () => fs.readFileSync(indexPath)
  const refs = () => git(['show-ref', '--head'])
  const plan = (name, next, permissions) => {
    const original = has(name) ? { bytes: read(name), mode: mode(name) } : {}
    const after = next === undefined ? {} : { bytes: Buffer.from(next), mode: permissions ?? original.mode ?? 0o644 }
    return { file: { path: name, merge: 'clean', state: 'missing', status: next === undefined ? 'D' : original.bytes ? 'M' : 'A' }, original, next: after }
  }
  const noTemps = () => {
    const search = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        assert.doesNotMatch(entry.name, /^\.agentdeck-.*\.tmp$/)
        if (entry.isDirectory() && entry.name !== '.git') search(path.join(dir, entry.name))
      }
    }
    search(root)
    assert.equal(has('.git/index.lock'), false)
  }
  return { root, git, put, read, mode, has, file, remove, index, refs, plan, noTemps }
}

const accept = async () => {}
const failed = result => assert.equal(result.ok, false, JSON.stringify(result))
const successful = result => assert.equal(result.ok, true, JSON.stringify(result))
const text = value => Buffer.from(value)

function backup(repo, result, plans) {
  assert.ok(result.backupPath)
  const canonical = fs.realpathSync.native(result.backupPath)
  const gitDir = fs.realpathSync.native(repo.file('.git'))
  assert.equal(path.dirname(path.dirname(canonical)), gitDir)
  const manifest = path.join(path.dirname(canonical), 'restore.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), {
    version: 1,
    files: plans.map(({ file, original }) => ({
      path: file.path,
      original: original.bytes ? { mode: original.mode, base64: original.bytes.toString('base64') } : null
    }))
  })
}

try {
  const outfile = path.join(scratch, 'writer.cjs')
  await build({
    entryPoints: [path.join(repoRoot, 'src/main/git-ui/delivery-write.ts')], outfile,
    bundle: true, platform: 'node', format: 'cjs', external: ['electron']
  })
  const { writeDeliveryBatch } = createRequire(import.meta.url)(outfile)

  {
    const repo = fixture('receipt failure')
    const plans = [repo.plan('a', 'new'), repo.plan('created', 'new')]
    const index = repo.index()
    const result = await writeDeliveryBatch(repo.root, plans, async () => {}, () => {
      assert.equal(repo.has('created'), true)
      throw new Error('pending record changed')
    })
    assert.equal(result.ok, false, '待办保存失败必须回滚批次')
    assert.match(result.error, /pending record changed/)
    assert.deepEqual(repo.read('a'), plans[0].original.bytes)
    assert.equal(repo.has('created'), false)
    assert.deepEqual(repo.index(), index)
    console.log('PASS receipt failure rolls back batch without changing index')
  }

  {
    const repo = fixture('staged and unstaged', {
      'text.txt': 'base\r\n', 'remove.txt': 'remove\r\n', binary: Buffer.from([0, 1, 0, 0xff])
    })
    repo.put('text.txt', 'staged\r\n')
    repo.git(['add', '--', 'text.txt'])
    repo.put('text.txt', 'staged\r\nlocal\r\n')
    repo.put('local.txt', 'untracked\r\n')
    const staged = repo.git(['diff', '--cached', '--binary']), index = repo.index(), refs = repo.refs()
    const plans = [
      repo.plan('text.txt', 'staged\r\nlocal\r\ndelivery\r\n', process.platform === 'win32' ? undefined : 0o751),
      repo.plan('binary', Buffer.from([0, 0xff, 0, 2])), repo.plan('remove.txt'),
      repo.plan('新增/nested/empty.txt', Buffer.alloc(0))
    ]
    const calls = []
    const result = await writeDeliveryBatch(repo.root, plans, async written => {
      calls.push([...written])
      assert.deepEqual(repo.index(), index)
    })
    successful(result)
    const names = plans.map(plan => plan.file.path)
    assert.deepEqual(result.applied, names)
    assert.deepEqual(calls, [[], ...names.map((_, i) => names.slice(0, i)), names])
    for (const { file, next } of plans) {
      if (!next.bytes) assert.equal(repo.has(file.path), false)
      else {
        assert.deepEqual(repo.read(file.path), next.bytes)
        if (process.platform !== 'win32') assert.equal(repo.mode(file.path), next.mode)
      }
    }
    assert.deepEqual(repo.read('local.txt'), text('untracked\r\n'))
    assert.equal(repo.git(['diff', '--cached', '--binary']), staged)
    assert.equal(repo.refs(), refs)
    assert.deepEqual(repo.index(), index)
    backup(repo, result, plans)
    repo.git(['apply', '--check', result.backupPath])
    repo.git(['apply', result.backupPath])
    for (const { file, original } of plans) {
      if (original.bytes) assert.deepEqual(repo.read(file.path), original.bytes)
      else assert.equal(repo.has(file.path), false)
    }
    assert.deepEqual(repo.index(), index)
    repo.noTemps()
    console.log('PASS add/delete/modify, CRLF and binary bytes, staged + unstaged coexistence, untracked file, reverse patch and exact backup, refs/index unchanged')
  }

  {
    const repo = fixture('preflight')
    const index = repo.index(), refs = repo.refs()
    const a = repo.plan('a', 'delivery')
    const junction = process.platform === 'win32' ? 'junction' : 'dir'
    fs.mkdirSync(repo.file('target'))
    repo.put('target/untouched', 'target only')
    fs.symlinkSync(repo.file('target'), repo.file('linked'), junction)
    fs.linkSync(repo.file('a'), repo.file('hardlink'))
    failed(await writeDeliveryBatch(repo.root, [a], accept))
    repo.remove('hardlink')
    for (const plans of [
      [a, a], [repo.plan('folder', 'delivery'), repo.plan('folder/file', 'delivery')],
      [{ ...a, skip: 'blocked' }], [{ ...a, file: { ...a.file, merge: 'conflict' } }],
      [repo.plan('a', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> delivery\n')],
      [{ ...a, next: { bytes: 'invalid', mode: 0o644 } }],
      [repo.plan('../outside', 'blocked')], [repo.plan('.Git/control', 'blocked')],
      [repo.plan('linked/untouched', 'blocked')],
      ...(process.platform === 'win32' ? [[a, repo.plan('A', 'alias')], [repo.plan('a:stream', 'blocked')]] : [])
    ]) {
      const result = await writeDeliveryBatch(repo.root, plans, accept)
      failed(result)
      assert.equal(result.backupPath, undefined)
    }
    repo.remove('linked')
    repo.put('a', 'late before start')
    failed(await writeDeliveryBatch(repo.root, [a], accept))
    assert.deepEqual(repo.read('a'), text('late before start'))
    repo.put('a', '<<<<<<< HEAD\nleft\n=======\nright\n>>>>>>> delivery\n')
    failed(await writeDeliveryBatch(repo.root, [repo.plan('a', 'resolved')], accept))
    assert.match(repo.read('a').toString(), /^<<<<<<</)
    assert.deepEqual(repo.read('target/untouched'), text('target only'))
    assert.equal(repo.has('.git/control'), false)
    assert.equal(repo.refs(), refs)
    assert.deepEqual(repo.index(), index)
    repo.noTemps()
    console.log('PASS preflight rejects conflicting data, stale original, duplicate and parent-child paths, traversal, git metadata, junction/symlink and hard links')
  }

  {
    const repo = fixture('rollback')
    const index = repo.index(), refs = repo.refs()
    const plans = [repo.plan('new/deep/added', 'addition'), repo.plan('a'), repo.plan('b', 'replace')]
    const result = await writeDeliveryBatch(repo.root, plans, async written => {
      if (written.length === plans.length) {
        assert.deepEqual(repo.read('new/deep/added'), text('addition'))
        assert.equal(repo.has('a'), false)
        assert.deepEqual(repo.read('b'), text('replace'))
        throw new Error('lease expired at the last validation')
      }
    })
    failed(result)
    assert.match(result.error, /lease expired/)
    assert.equal(result.stale, true)
    assert.equal(result.residual, undefined)
    assert.equal(repo.has('new'), false)
    assert.deepEqual(repo.read('a'), text('original a\n'))
    assert.deepEqual(repo.read('b'), text('original b\n'))
    assert.equal(repo.refs(), refs)
    assert.deepEqual(repo.index(), index)
    backup(repo, result, plans)
    repo.noTemps()
    console.log('PASS final lease invalidation rolls back add/delete/modify, removes created directories and retains recovery backup')
  }

  {
    const repo = fixture('late writes', { a: 'original a', b: 'original b', c: 'original c' })
    const index = repo.index()
    const plans = [repo.plan('a', 'delivery a'), repo.plan('b'), repo.plan('c', 'delivery c'), repo.plan('d', 'never written')]
    const result = await writeDeliveryBatch(repo.root, plans, async written => {
      if (written.length === 3) {
        repo.put('a', 'late write')
        repo.put('b', 'user recreated deleted path')
      }
    })
    failed(result)
    assert.equal(result.stale, true)
    assert.deepEqual(result.residual, ['b', 'a'])
    assert.deepEqual(repo.read('a'), text('late write'))
    assert.deepEqual(repo.read('b'), text('user recreated deleted path'))
    assert.deepEqual(repo.read('c'), text('original c'))
    assert.equal(repo.has('d'), false)
    assert.deepEqual(repo.index(), index)
    backup(repo, result, plans)
    repo.noTemps()
    console.log('PASS mid-batch file drift rolls back owned writes and preserves both later edit and recreated deletion as residual')
  }

  {
    const repo = fixture('index drift')
    const originalIndex = repo.index()
    let laterIndex
    const plans = [repo.plan('a', 'delivery a'), repo.plan('b', 'delivery b')]
    const result = await writeDeliveryBatch(repo.root, plans, async written => {
      if (written.length === 1 && !laterIndex) {
        repo.put('staged-by-user', 'staged mid-batch')
        repo.git(['add', '--', 'staged-by-user'])
        laterIndex = repo.index()
      }
    })
    failed(result)
    assert.equal(result.stale, true)
    assert.equal(result.residual, undefined)
    assert.ok(laterIndex)
    assert.notDeepEqual(laterIndex, originalIndex)
    assert.deepEqual(repo.index(), laterIndex)
    assert.deepEqual(repo.read('a'), text('original a\n'))
    assert.deepEqual(repo.read('b'), text('original b\n'))
    assert.equal(repo.git(['show', ':staged-by-user']), 'staged mid-batch')
    backup(repo, result, plans)
    const sha = repo.git(['rev-parse', 'HEAD:a'])
    repo.git(['update-index', '--index-info'], `100644 ${sha} 1\tconflict\n100644 ${sha} 2\tconflict\n`)
    const unmergedIndex = repo.index()
    const conflict = await writeDeliveryBatch(repo.root, plans, accept)
    failed(conflict)
    assert.match(conflict.error, /冲突/)
    assert.deepEqual(repo.index(), unmergedIndex)
    repo.noTemps()
    console.log('PASS real Git index drift aborts and preserves newly staged bytes; unmerged index fails even on unrelated paths')
  }

  {
    const repo = fixture('split index')
    repo.git(['config', 'core.splitIndex', 'true'])
    repo.git(['update-index', '--split-index'])
    const rawShared = repo.git(['rev-parse', '--path-format=absolute', '--shared-index-path'])
    assert.match(rawShared, /sharedindex\.[a-f0-9]+$/)
    const shared = path.resolve(repo.root, rawShared)
    assert.equal(fs.realpathSync.native(path.dirname(shared)), fs.realpathSync.native(repo.file('.git')))
    const index = repo.index(), sharedBytes = fs.readFileSync(shared)
    const sharedNames = fs.readdirSync(repo.file('.git')).filter(name => name.startsWith('sharedindex.'))
    const result = await writeDeliveryBatch(repo.root, [repo.plan('a', 'delivery')], accept)
    successful(result)
    assert.deepEqual(repo.index(), index)
    assert.deepEqual(fs.readFileSync(shared), sharedBytes)
    assert.deepEqual(fs.readdirSync(repo.file('.git')).filter(name => name.startsWith('sharedindex.')), sharedNames)
    repo.noTemps()
    console.log('PASS real split index and backing shared index bytes unchanged')
  }

  {
    const repo = fixture('no replace')
    const originalLink = fs.linkSync
    let raced = false
    fs.linkSync = (source, dest) => {
      if (dest === repo.file('new')) {
        repo.put('new', 'created immediately before link')
        raced = true
      }
      return originalLink(source, dest)
    }
    try {
      const index = repo.index()
      const plans = [repo.plan('a', 'must roll back'), repo.plan('new', 'must not overwrite')]
      const result = await writeDeliveryBatch(repo.root, plans, accept)
      failed(result)
      assert.ok(raced)
      assert.equal(result.residual, undefined)
      assert.deepEqual(repo.read('new'), text('created immediately before link'))
      assert.deepEqual(repo.read('a'), text('original a\n'))
      assert.deepEqual(repo.index(), index)
      backup(repo, result, plans)
      repo.noTemps()
    } finally {
      fs.linkSync = originalLink
    }
    console.log('PASS real exclusive link sees EEXIST at publication, preserves racing file and leaves no temporary files')
  }
} finally {
  assert.equal(fs.realpathSync.native(scratch), scratch)
  assert.equal(path.dirname(scratch), tempRoot)
  fs.rmSync(scratch, { recursive: true, force: true })
}

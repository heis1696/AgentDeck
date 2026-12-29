import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-merge-preview-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-merge-preview-'))

try {
  const emptyHome = path.join(temp, 'empty-home')
  fs.mkdirSync(emptyHome)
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
  const outfile = path.join(temp, 'git-workbench.cjs')
  await build({
    entryPoints: [path.join(root, 'src/main/git-ui/index.ts')],
    plugins: [{
      name: 'electron-stub',
      setup(builder) {
        builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const ipcMain = { handle: () => {} }; export const safeStorage = { isEncryptionAvailable: () => false }'
        }))
      }
    }],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile
  })
  const { GitWorkbenchService } = createRequire(import.meta.url)(outfile)
  const dir = path.join(temp, 'preview repo')
  fs.mkdirSync(dir)
  function gitBytes(...args) {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000, maxBuffer: 1024 * 1024
    })
  }
  const git = (...args) => gitBytes(...args).toString('utf8').trim()
  const write = (file, contents) => fs.writeFileSync(path.join(dir, file), contents)
  function commit(message) {
    git('add', '--all')
    git('commit', '-m', message)
    return git('rev-parse', 'HEAD')
  }

  const conflictFile = 'shared 冲突.txt'
  git('init', '--initial-branch=main')
  git('config', 'user.name', 'Merge Preview')
  git('config', 'user.email', 'merge-preview@example.invalid')
  git('config', 'core.autocrlf', 'false')
  write(conflictFile, 'root\n')
  const base = commit('base')
  git('branch', 'already-merged')

  git('switch', '-c', 'clean')
  write('clean.txt', 'clean branch\n')
  const cleanSha = commit('clean change')
  git('switch', '-c', 'conflict', base)
  write(conflictFile, 'source\n')
  const conflictSha = commit('source change')
  git('switch', '-c', 'with-attributes')
  fs.mkdirSync(path.join(dir, 'nested'))
  write('nested/.gitattributes', '*.txt merge=ours\n')
  commit('tree attributes')

  git('switch', 'main')
  write(conflictFile, 'main\n')
  const head = commit('main change')
  git('switch', '-c', 'fast-forward')
  write('forward.txt', 'further change\n')
  const fastForwardSha = commit('forward change')
  git('switch', 'main')
  git('fetch', '--no-tags', '.', 'refs/heads/clean:refs/remotes/origin/clean')
  git('update-ref', 'refs/remotes/origin/remote-only', cleanSha)
  git('branch', 'origin/clean', conflictSha)
  git('tag', 'tag-only', cleanSha)
  const tree = git('rev-parse', `${head}^{tree}`)
  const crissCrossHead = git('commit-tree', tree, '-p', head, '-p', conflictSha, '-m', 'two bases A')
  const crissCrossSource = git('commit-tree', tree, '-p', conflictSha, '-p', head, '-m', 'two bases B')

  write('staged.txt', 'staged\n')
  git('add', 'staged.txt')
  write('staged.txt', 'unstaged\n')
  write(conflictFile, 'dirty working tree\n')
  write('untracked.txt', 'untracked\n')
  const snapshot = () => ({
    index: fs.readFileSync(path.join(dir, '.git', 'index')),
    status: gitBytes('status', '--porcelain'),
    fetchHead: fs.readFileSync(path.join(dir, '.git', 'FETCH_HEAD')),
    refs: gitBytes('show-ref'),
    objects: gitBytes('count-objects', '-v'),
    files: [conflictFile, 'staged.txt', 'untracked.txt'].map(file => fs.readFileSync(path.join(dir, file)))
  })

  const service = new GitWorkbenchService({
    store: { list: () => [], get: () => undefined },
    issueStore: { get: () => undefined },
    runner: { createAndStart: () => { throw new Error('unused') } },
    userData: path.join(temp, 'userdata'),
    recentDirs: () => [dir],
    trashItem: async () => {},
    showItemInFolder: () => {},
    openPath: async () => '',
    ai: { getAgents: () => [], getConfig: () => ({}), runReadOnlyPrompt: async () => { throw new Error('unused') } }
  })
  try {
    const request = (source, options = {}) => service.mergePreview({ dir, source, ...options })
    async function expectPreview(source, outcome, options = {}) {
      const result = await request(source, options)
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.data.outcome, outcome, JSON.stringify(result))
      assert.equal(result.data.headSha, head)
      if (outcome !== 'conflict') assert.deepEqual(result.data.conflictFiles, [])
      return result.data
    }

    const before = snapshot()
    const clean = await expectPreview('clean', 'clean', { refKind: 'local' })
    assert.equal(clean.sourceSha, cleanSha)
    assert.equal(clean.mergeBaseSha, base)
    const conflict = await expectPreview('conflict', 'conflict', { refKind: 'local' })
    assert.equal(conflict.sourceSha, conflictSha)
    assert.equal(conflict.mergeBaseSha, base)
    assert.deepEqual(conflict.conflictFiles, [conflictFile])
    const fastForward = await expectPreview('fast-forward', 'clean')
    assert.equal(fastForward.sourceSha, fastForwardSha)
    assert.equal(fastForward.mergeBaseSha, head)
    assert.equal(fastForward.reason, '可以快进')
    assert.equal((await expectPreview('already-merged', 'merged')).mergeBaseSha, base)
    console.log('✓ 合并预检覆盖干净、冲突、快进和已合入')

    assert.equal((await expectPreview('already-merged', 'up-to-date', { mode: 'rebase' })).mergeBaseSha, base)
    const rebase = await expectPreview('conflict', 'conflict', { mode: 'rebase' })
    assert.equal(rebase.mergeBaseSha, base)
    assert.deepEqual(rebase.conflictFiles, [conflictFile])
    assert.match(rebase.reason, /按分支净变更近似/)
    assert.equal((await expectPreview('fast-forward', 'clean', { mode: 'rebase' })).mergeBaseSha, head)
    console.log('✓ 变基预检覆盖无需变基、净变更冲突和已有向前提交')

    const attributes = await expectPreview('with-attributes', 'unknown')
    assert.equal(attributes.mergeBaseSha, base)
    assert.match(attributes.reason, /合并属性/)
    git('config', 'merge.demo.driver', 'does-not-run')
    try {
      assert.match((await expectPreview('clean', 'unknown')).reason, /合并配置/)
    } finally {
      git('config', '--unset', 'merge.demo.driver')
    }
    assert.equal((await expectPreview('origin/clean', 'conflict')).sourceSha, conflictSha)
    assert.equal((await expectPreview('origin/clean', 'clean', { refKind: 'remote' })).sourceSha, cleanSha)
    assert.equal((await expectPreview('origin/remote-only', 'clean')).sourceSha, cleanSha)
    assert.equal((await expectPreview(cleanSha, 'clean')).sourceSha, cleanSha)
    for (const [source, options] of [['missing'], ['clean', { refKind: 'remote' }], ['tag-only'], [cleanSha.slice(0, 12)]]) {
      assert.equal((await request(source, options)).code, 'not-found')
    }
    console.log('✓ 属性与合并配置返回未知，来源只解析精确分支或完整提交 SHA')
    assert.deepEqual(snapshot(), before)

    git('switch', '--detach', head)
    const detached = snapshot()
    const rejected = await request('clean')
    assert.equal(rejected.code, 'bad-request')
    assert.equal(rejected.error, '请先切换到本地分支')
    await expectPreview('already-merged', 'up-to-date', { mode: 'rebase' })
    assert.deepEqual(snapshot(), detached)
    console.log('✓ 游离 HEAD 仅允许变基预检，索引、状态、FETCH_HEAD、引用、对象库与文件内容保持一致')

    git('switch', '--detach', crissCrossHead)
    const multipleBases = await request(crissCrossSource, { mode: 'rebase' })
    assert.equal(multipleBases.data?.outcome, 'unknown', JSON.stringify(multipleBases))
    assert.equal(multipleBases.data.mergeBaseSha, undefined)
    assert.match(multipleBases.data.reason, /多个合并基点/)
    console.log('✓ 交叉合并历史存在多个基点时返回未知')
  } finally {
    await service.dispose()
  }
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

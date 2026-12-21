import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = await mkdtemp(path.join(os.tmpdir(), 'git-ui-patch-'))
try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global') })
  const bundle = path.join(root, 'bundle.cjs')
  await build({ stdin: { contents: `export * from './src/main/git-ui/patch'; export * from './src/main/git-ui/exec'; export * from './src/main/git-ui/commit'; export * from './src/main/git-ui/diff'`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', outfile: bundle })
  const { runGitStream, applyHunk, applyLines, parseRawDiffPatch, buildSingleHunkPatch, buildLineSubsetPatch, discardFiles, unstageFiles, getDiff } = await import(pathToFileURL(bundle).href)
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  const file = '中文 file.txt'
  const original = Array.from({ length: 30 }, (_, index) => `line ${index}\n`).join('')
  await writeFile(path.join(repo, file), original)
  git('add', '--', file)
  git('commit', '-qm', 'initial')
  const initial = git('rev-parse', 'HEAD').trim()
  const changed = original.replace('line 1\n', 'first\n').replace('line 15\n', 'middle\n').replace('line 28\n', 'last\n')
  await writeFile(path.join(repo, file), changed)
  const ctx = { git: (args, opts) => runGitStream(repo, args, opts), conflictKind: async () => undefined }
  const readCtx = { ...ctx, dir: repo, repoDir: repo, ownership: 'writable-main', activeTasks: [], pendingIntegrationCount: 0 }
  const hashOf = async (scope, hunkIndex) => {
    const res = await getDiff(readCtx, { dir: repo, file, scope })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.ok(res.data.hunkHashes?.[hunkIndex], `missing hunkHash for ${scope}[${hunkIndex}]`)
    return res.data.hunkHashes[hunkIndex]
  }
  git('config', 'diff.context', '12')
  const displayed = await getDiff(readCtx, { dir: repo, file, scope: 'unstaged' })
  assert.equal(displayed.ok, true, JSON.stringify(displayed))
  assert.equal(displayed.data.hunkHashes.length, 3)
  await writeFile(path.join(repo, file), changed.replace('middle', 'changed'))
  const changedDiff = await getDiff(readCtx, { dir: repo, file, scope: 'unstaged' })
  assert.equal(changedDiff.ok, true, JSON.stringify(changedDiff))
  assert.equal(changedDiff.data.diff.match(/^@@.*$/gm)[1], displayed.data.diff.match(/^@@.*$/gm)[1])
  assert.notEqual(changedDiff.data.hunkHashes[1], displayed.data.hunkHashes[1])
  const staleHash = await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex: 1, expectedHunkHash: displayed.data.hunkHashes[1] })
  assert.equal(staleHash.code, 'stale-ref')
  assert.match(await readFile(path.join(repo, file), 'utf8'), /changed/)
  await writeFile(path.join(repo, file), changed)
  git('config', '--unset', 'diff.context')
  const diff = await ctx.git(['diff', '--', file], { captureBuffer: true })
  assert.equal(parseRawDiffPatch(diff.stdoutBuffer).hunks.length, 3)
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 1 })).code, 'bad-request')
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 1, expectedHunkHeader: 'wrong', expectedHunkHash: displayed.data.hunkHashes[1] })).code, 'stale-ref')
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 1, expectedHunkHash: displayed.data.hunkHashes[1].toUpperCase() })).ok, true)
  assert.match(git('diff', '--cached', '--', file), /middle/)
  const stagedDiff = await getDiff(readCtx, { dir: repo, file, scope: 'staged' })
  assert.equal(stagedDiff.data.hunkHashes.length, 1)
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'staged', action: 'unstage', hunkIndex: 0, expectedHunkHash: stagedDiff.data.hunkHashes[0] })).ok, true)
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex: 2, expectedHunkHash: await hashOf('unstaged', 2) })).ok, true)
  assert.doesNotMatch(await readFile(path.join(repo, file), 'utf8'), /last/)
  const discard = await discardFiles(ctx, { dir: repo, files: [file] })
  assert.equal(discard.ok, true)
  assert.equal(discard.data.restoredCount, 1)
  assert.equal(await readFile(path.join(repo, file), 'utf8'), original)
  for (const autocrlf of ['false', 'true']) {
    git('reset', '--hard', '-q', 'HEAD')
    git('config', 'core.autocrlf', autocrlf)
    const content = original.replaceAll('\n', '\r\n')
    const crlfPath = path.join(repo, file)
    await writeFile(crlfPath, content)
    git('add', '--', file)
    const indexEol = autocrlf === 'true' ? original : content
    assert.equal(git('show', `:${file}`), indexEol)
    if (autocrlf === 'false') git('commit', '-qm', 'CRLF baseline')
    await writeFile(crlfPath, changed.replaceAll('\n', '\r\n'))
    const selection = { dir: repo, file, scope: 'unstaged', hunkIndex: 1 }
    const raw = await ctx.git(['diff', '--', file], { captureBuffer: true })
    assert.equal(parseRawDiffPatch(raw.stdoutBuffer).hunks.length, 3)
    assert.equal(buildSingleHunkPatch(raw.stdoutBuffer, 1).includes(Buffer.from('+middle\r\n')), autocrlf === 'false')
    const staged = await applyHunk(ctx, { ...selection, action: 'stage', expectedHunkHash: await hashOf('unstaged', 1) })
    assert.equal(staged.ok, true, JSON.stringify(staged))
    assert.equal(git('show', `:${file}`), indexEol.replace('line 15', 'middle'))
    git('add', '--', file)
    const unstaged = await applyHunk(ctx, { ...selection, scope: 'staged', action: 'unstage', expectedHunkHash: await hashOf('staged', 1) })
    assert.equal(unstaged.ok, true, JSON.stringify(unstaged))
    const remaining = changed.replace('middle', 'line 15')
    assert.equal(git('show', `:${file}`), autocrlf === 'true' ? remaining : remaining.replaceAll('\n', '\r\n'))
    const operation = await applyHunk(ctx, { ...selection, hunkIndex: 0, action: 'discard', expectedHunkHash: await hashOf('unstaged', 0) })
    assert.equal(operation.ok, true, JSON.stringify(operation))
    assert.equal(await readFile(crlfPath, 'utf8'), changed.replace('middle', 'line 15').replaceAll('\n', '\r\n'))
    git('reset', '--hard', '-q', initial)
  }
  git('reset', '--hard', '-q', 'HEAD')
  await writeFile(path.join(repo, file), 'modified')
  const added = 'added.txt'
  await writeFile(path.join(repo, added), 'new')
  git('add', '--', file, added)
  const stagedDiscard = await discardFiles(ctx, { dir: repo, files: [file, added], includeStaged: true })
  assert.equal(stagedDiscard.ok, true, JSON.stringify(stagedDiscard))
  assert.equal(stagedDiscard.data.restoredCount, 2)
  await assert.rejects(readFile(path.join(repo, added)))
  const untracked = 'untracked.txt'
  await writeFile(path.join(repo, untracked), 'untracked')
  let trashCalled = false
  const trashed = await discardFiles({ ...ctx, trashFile: async () => { trashCalled = true; throw new Error('trash unavailable') } }, { dir: repo, files: [untracked], includeUntracked: true })
  assert.equal(trashed.ok, true)
  assert.equal(trashed.data.trashedCount, 1)
  assert.equal(trashCalled, true)
  await assert.rejects(readFile(path.join(repo, untracked)))
  git('reset', '--hard', '-q', 'HEAD')
  await writeFile(path.join(repo, file), Buffer.alloc(3 * 1024 * 1024, 97))
  const large = await discardFiles(ctx, { dir: repo, files: [file] })
  assert.equal(large.ok, true, JSON.stringify(large))
  await writeFile(path.join(repo, file), Buffer.from([0, 1, 2, 3]))
  const binary = await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, expectedHunkHash: 'a'.repeat(64) })
  assert.equal(binary.code, 'unsupported')
  git('reset', '--hard', '-q', 'HEAD')
  git('config', 'core.autocrlf', 'false')
  await writeFile(path.join(repo, file), 'without newline')
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, expectedHunkHash: await hashOf('unstaged', 0) })).ok, true)
  assert.equal(git('show', `:${file}`), 'without newline')
  git('reset', '--hard', '-q', 'HEAD')
  const deleted = path.join(repo, file)
  await rm(deleted)
  git('add', '-u')
  const restored = await discardFiles(ctx, { dir: repo, files: [file], includeStaged: true })
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(await readFile(deleted, 'utf8'), original)
  const emptyRepo = path.join(root, 'unborn')
  await mkdir(emptyRepo)
  execFileSync('git', ['-C', emptyRepo, 'init', '-q'])
  await writeFile(path.join(emptyRepo, added), 'new')
  execFileSync('git', ['-C', emptyRepo, 'add', '--', added])
  const emptyCtx = { ...ctx, git: (args, opts) => runGitStream(emptyRepo, args, opts) }
  const unborn = await discardFiles(emptyCtx, { dir: emptyRepo, files: [added], includeStaged: true })
  assert.equal(unborn.ok, true, JSON.stringify(unborn))
  assert.equal(unborn.data.trashedCount, 1)
  git('config', 'core.autocrlf', 'true')
  await writeFile(path.join(repo, file), original.replaceAll('\n', '\r\n'))
  const crlfOnly = await discardFiles(ctx, { dir: repo, files: [file] })
  assert.equal(crlfOnly.ok, true)
  assert.equal(crlfOnly.data.restoredCount, 1)
  assert.equal(await readFile(path.join(repo, file), 'utf8'), original.replaceAll('\n', '\r\n'))
  await writeFile(path.join(repo, untracked), 'trash')
  const successTrash = await discardFiles({ ...ctx, trashFile: async (target) => { await rm(target) } }, { dir: repo, files: [untracked], includeUntracked: true })
  assert.equal(successTrash.ok, true)
  assert.equal(successTrash.data.trashedCount, 1)
  assert.equal((await discardFiles(ctx, { dir: repo, files: ['../outside'], includeUntracked: true })).code, 'bad-request')
  const raceFile = 'race.txt'
  await writeFile(path.join(repo, raceFile), 'preserve me')
  let stagedConcurrently = false
  const raceCtx = { ...ctx, git: async (args, opts) => {
    const result = await ctx.git(args, opts)
    if (!stagedConcurrently && args.includes('--others')) { git('add', '--', raceFile); stagedConcurrently = true }
    return result
  } }
  assert.equal((await discardFiles(raceCtx, { dir: repo, files: [raceFile], includeUntracked: true })).code, 'stale-ref')
  assert.equal(await readFile(path.join(repo, raceFile), 'utf8'), 'preserve me')
  git('reset', '-q', 'HEAD', '--', raceFile)
  let trashTarget
  const isolated = await discardFiles({ ...ctx, gitDir: path.join(repo, '.git'), trashFile: async (target) => { trashTarget = target; await rm(target) } }, { dir: repo, files: [raceFile], includeUntracked: true })
  assert.equal(isolated.ok, true, JSON.stringify(isolated))
  assert.equal(path.basename(trashTarget), raceFile)
  assert.equal(path.dirname(path.dirname(trashTarget)), path.join(repo, '.git', 'agentdeck-trash'))
  git('config', 'core.autocrlf', 'false')
  const oldName = 'rename-old.txt'
  const newName = 'rename-new.txt'
  await writeFile(path.join(repo, oldName), 'rename content\n')
  git('add', '--', oldName)
  git('commit', '-qm', 'rename baseline')
  git('mv', oldName, newName)
  const unstageRename = await unstageFiles(ctx, { dir: repo, files: [newName] })
  assert.equal(unstageRename.ok, true, JSON.stringify(unstageRename))
  assert.equal(git('diff', '--cached', '--name-status').trim(), '')
  git('reset', '--hard', '-q', 'HEAD')
  await rm(path.join(repo, newName), { force: true })
  git('mv', oldName, newName)
  const discardRename = await discardFiles(ctx, { dir: repo, files: [newName], includeStaged: true })
  assert.equal(discardRename.ok, true, JSON.stringify(discardRename))
  assert.equal(git('diff', '--cached', '--name-status').trim(), '')
  assert.equal(await readFile(path.join(repo, oldName), 'utf8'), 'rename content\n')
  await assert.rejects(readFile(path.join(repo, newName)))
  git('config', 'core.autocrlf', 'false')
  for (const hunkIndex of [0, 1, 2]) {
    git('reset', '--hard', '-q', 'HEAD')
    await writeFile(path.join(repo, file), changed)
    const staged = await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex, expectedHunkHash: await hashOf('unstaged', hunkIndex) })
    assert.equal(staged.ok, true, JSON.stringify(staged))
    const unstaged = await applyHunk(ctx, { dir: repo, file, scope: 'staged', action: 'unstage', hunkIndex: 0, expectedHunkHash: await hashOf('staged', 0) })
    assert.equal(unstaged.ok, true, JSON.stringify(unstaged))
    const partialDiscard = await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex, expectedHunkHash: await hashOf('unstaged', hunkIndex) })
    assert.equal(partialDiscard.ok, true, JSON.stringify(partialDiscard))
    const contents = await readFile(path.join(repo, file), 'utf8')
    assert.equal(contents.includes(['first', 'middle', 'last'][hunkIndex]), false)
  }
  const blankEmptyRaw = Buffer.from('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n\n-old\n+new\n\n')
  assert.equal(parseRawDiffPatch(blankEmptyRaw).hunks.length, 1)
  git('reset', '--hard', '-q', 'HEAD')
  git('config', 'diff.suppressBlankEmpty', 'true')
  await writeFile(path.join(repo, file), 'top\n\nmid\n\nbot\n')
  git('add', '--', file)
  git('commit', '-qm', 'blank lines baseline')
  await writeFile(path.join(repo, file), 'top\n\nmid-changed\n\nbot\n')
  const blankDiff = await getDiff(readCtx, { dir: repo, file, scope: 'unstaged' })
  assert.equal(blankDiff.ok, true, JSON.stringify(blankDiff))
  assert.equal(blankDiff.data.hunkHashes?.length, 1)
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, expectedHunkHash: blankDiff.data.hunkHashes[0] })).ok, true)
  const blankStaged = await getDiff(readCtx, { dir: repo, file, scope: 'staged' })
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'staged', action: 'unstage', hunkIndex: 0, expectedHunkHash: blankStaged.data.hunkHashes[0] })).ok, true)
  assert.equal((await applyHunk(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex: 0, expectedHunkHash: blankDiff.data.hunkHashes[0] })).ok, true)
  git('config', '--unset', 'diff.suppressBlankEmpty')
  const occupied = 'occupied.txt'
  const bystander = 'bystander-index-bump.txt'
  await writeFile(path.join(repo, occupied), 'original payload')
  await writeFile(path.join(repo, bystander), 'b1')
  // Simulate rollback collision: quarantine succeeds, then concurrent writer recreates original path AND stages it
  // (G6 skips redundant ls-files when .git/index is untouched, so bystander updates model real concurrent index activity)
  let stageHits = 0
  const collisionCtx = { ...ctx, gitDir: path.join(repo, '.git'), git: async (args, opts) => {
    if (args.includes('--stage') && args.some(arg => arg.includes(occupied))) {
      stageHits++
      if (stageHits === 1) {
        git('add', '--', bystander)
      } else if (stageHits === 2) {
        await writeFile(path.join(repo, bystander), 'b2')
        git('add', '--', bystander)
      } else if (stageHits === 3) {
        await writeFile(path.join(repo, occupied), 'concurrent replacement')
        git('add', '--', occupied)
      }
    }
    return ctx.git(args, opts)
  } }
  const collision = await discardFiles(collisionCtx, { dir: repo, files: [occupied], includeUntracked: true })
  assert.equal(collision.ok, false)
  assert.equal(collision.code, 'stale-ref')
  assert.match(collision.error, /原文件已安全保留在隔离目录：/)
  const preservedPath = collision.error.match(/原文件已安全保留在隔离目录：([^）]+)/)?.[1]
  assert.ok(preservedPath)
  assert.equal(await readFile(preservedPath, 'utf8'), 'original payload')
  assert.equal(await readFile(path.join(repo, occupied), 'utf8'), 'concurrent replacement')
  git('reset', '-q', 'HEAD', '--', occupied, bystander)
  await rm(path.join(repo, occupied), { force: true })
  await rm(path.join(repo, bystander), { force: true })
  await rm(path.dirname(preservedPath), { recursive: true, force: true })
  const modePatch = Buffer.from('diff --git a/a b/a\nold mode 100644\nnew mode 100755\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n')
  assert.doesNotMatch(buildSingleHunkPatch(modePatch, 0).toString(), /(?:old|new) mode/)
  git('reset', '--hard', '-q', 'HEAD')
  git('checkout', '-qb', 'other')
  await writeFile(path.join(repo, file), 'other\n')
  git('commit', '-qam', 'other')
  git('checkout', '-q', '-')
  await writeFile(path.join(repo, file), 'ours\n')
  git('commit', '-qam', 'ours')
  try { git('merge', 'other') } catch {}
  const conflict = await applyHunk({ ...ctx, conflictKind: async () => 'merge' }, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, expectedHunkHash: 'a'.repeat(64) })
  assert.equal(conflict.code, 'conflict')
  assert.equal(conflict.conflictKind, 'merge')
  git('merge', '--abort')

  // ===== 阶段 3：行级暂存 / 取消暂存 / 丢弃回归（含混合增删、CRLF/LF、中文路径、无尾行换行、新建/删除文件局部勾选与漂移拦截） =====
  git('reset', '--hard', '-q', initial)
  git('config', 'core.autocrlf', 'false')
  // 1) 混合增删块部分行暂存、取消暂存与丢弃（中文路径）
  const lineBase = ['row0', 'row1', 'row2', 'row3', 'row4', 'row5'].join('\n') + '\n'
  await writeFile(path.join(repo, file), lineBase)
  git('add', '--', file)
  git('commit', '-qm', 'line-level baseline')
  const lineBaseSha = git('rev-parse', 'HEAD').trim()
  const lineModified = ['row0', 'row1-new', 'row2-new', 'row2-extra', 'row3', 'row4', 'row5'].join('\n') + '\n'
  await writeFile(path.join(repo, file), lineModified)
  // Hunk 体内行分布：0:' row0', 1:'-row1', 2:'-row2', 3:'+row1-new', 4:'+row2-new', 5:'+row2-extra', 6:' row3', 7:' row4', 8:' row5'
  const lineHash = await hashOf('unstaged', 0)
  // 校验非法入参：选中上下文行 / 越界行 / 空数组 / 漂移 hash
  assert.equal((await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [0], expectedHunkHash: lineHash })).code, 'bad-request')
  assert.equal((await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [999], expectedHunkHash: lineHash })).code, 'bad-request')
  assert.equal((await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [], expectedHunkHash: lineHash })).code, 'bad-request')
  assert.equal((await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [1], expectedHunkHash: 'f'.repeat(64) })).code, 'stale-ref')
  // 仅暂存 -row1 (idx=1) 和 +row1-new (idx=3)：按标准 unified diff 语义，未选 -row2 转为上下文位于 +row1-new 之前
  const stagedSubset = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [1, 3], expectedHunkHash: lineHash })
  assert.equal(stagedSubset.ok, true, JSON.stringify(stagedSubset))
  assert.equal(stagedSubset.data.appliedLines, 2)
  assert.equal(git('show', `:${file}`), ['row0', 'row2', 'row1-new', 'row3', 'row4', 'row5'].join('\n') + '\n')
  assert.equal(await readFile(path.join(repo, file), 'utf8'), lineModified)
  // 仅取消暂存 staged 中的 +row1-new（此时 staged hunk 为：0:' row0', 1:'-row1', 2:' row2', 3:'+row1-new', 4:' row3'...）
  const stagedSubHash = await hashOf('staged', 0)
  const unstagedSubset = await applyLines(ctx, { dir: repo, file, scope: 'staged', action: 'unstage', hunkIndex: 0, lineIndices: [3], expectedHunkHash: stagedSubHash })
  assert.equal(unstagedSubset.ok, true, JSON.stringify(unstagedSubset))
  assert.equal(git('show', `:${file}`), ['row0', 'row2', 'row3', 'row4', 'row5'].join('\n') + '\n')
  // 同 Hunk 内上下隔行修改：仅暂存前半段修改，精准保持原行顺序
  git('reset', '--hard', '-q', lineBaseSha)
  const splitInHunk = ['row0', 'row1-v2', 'row2', 'row3-v2', 'row4', 'row5'].join('\n') + '\n'
  await writeFile(path.join(repo, file), splitInHunk)
  // Hunk: 0:' row0', 1:'-row1', 2:'+row1-v2', 3:' row2', 4:'-row3', 5:'+row3-v2', 6:' row4', 7:' row5'
  const stageFirstHalf = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [1, 2], expectedHunkHash: await hashOf('unstaged', 0) })
  assert.equal(stageFirstHalf.ok, true, JSON.stringify(stageFirstHalf))
  assert.equal(git('show', `:${file}`), ['row0', 'row1-v2', 'row2', 'row3', 'row4', 'row5'].join('\n') + '\n')
  // 恢复整文件后测试行级 discard：仅丢弃 +row2-extra (idx=5)，保留其余修改
  git('reset', '--hard', '-q', lineBaseSha)
  await writeFile(path.join(repo, file), lineModified)
  const discardLine = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex: 0, lineIndices: [5], expectedHunkHash: await hashOf('unstaged', 0) })
  assert.equal(discardLine.ok, true, JSON.stringify(discardLine))
  assert.equal(await readFile(path.join(repo, file), 'utf8'), ['row0', 'row1-new', 'row2-new', 'row3', 'row4', 'row5'].join('\n') + '\n')

  // 2) Windows CRLF 精确保留（autocrlf=false 与 true，同 Hunk 隔行修改精确暂存与丢弃）
  for (const autocrlf of ['false', 'true']) {
    git('reset', '--hard', '-q', lineBaseSha)
    git('config', 'core.autocrlf', autocrlf)
    const crlfBase = ['alpha', 'beta', 'keep', 'gamma', 'delta'].join('\r\n') + '\r\n'
    const crlfEdited = ['alpha', 'beta-1', 'keep', 'gamma-1', 'delta'].join('\r\n') + '\r\n'
    await writeFile(path.join(repo, file), crlfBase)
    git('add', '--', file)
    if (autocrlf === 'false') git('commit', '-qm', 'crlf line baseline')
    await writeFile(path.join(repo, file), crlfEdited)
    const rawCrlf = await ctx.git(['diff', '--', file], { captureBuffer: true })
    // Hunk: 0:' alpha', 1:'-beta', 2:'+beta-1', 3:' keep', 4:'-gamma', 5:'+gamma-1', 6:' delta'
    const builtCrlf = buildLineSubsetPatch(rawCrlf.stdoutBuffer, 0, [1, 2], 'stage')
    assert.equal(builtCrlf.patch.includes(Buffer.from('+beta-1\r\n')), autocrlf === 'false')
    const stagedCrlf = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [1, 2], expectedHunkHash: await hashOf('unstaged', 0) })
    assert.equal(stagedCrlf.ok, true, JSON.stringify(stagedCrlf))
    const eol = autocrlf === 'false' ? '\r\n' : '\n'
    assert.equal(git('show', `:${file}`), ['alpha', 'beta-1', 'keep', 'gamma', 'delta'].join(eol) + eol)
    // 剩余未暂存 hunk: 0:' alpha', 1:' beta-1', 2:' keep', 3:'-gamma', 4:'+gamma-1', 5:' delta'
    const discardedCrlf = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'discard', hunkIndex: 0, lineIndices: [3, 4], expectedHunkHash: await hashOf('unstaged', 0) })
    assert.equal(discardedCrlf.ok, true, JSON.stringify(discardedCrlf))
    assert.equal(await readFile(path.join(repo, file), 'utf8'), ['alpha', 'beta-1', 'keep', 'gamma', 'delta'].join('\r\n') + '\r\n')
  }

  // 3) 无尾行换行（\ No newline at end of file）：在无换行末尾追加行，仅勾选新增行暂存
  git('reset', '--hard', '-q', lineBaseSha)
  git('config', 'core.autocrlf', 'false')
  await writeFile(path.join(repo, file), 'tail-no-nl')
  git('add', '--', file)
  git('commit', '-qm', 'no-eof-nl baseline')
  await writeFile(path.join(repo, file), 'tail-no-nl\nappended-line\n')
  // Hunk: 0:'-tail-no-nl' (noNewline), 1:'+tail-no-nl', 2:'+appended-line'
  const stageOnlyAppend = await applyLines(ctx, { dir: repo, file, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [2], expectedHunkHash: await hashOf('unstaged', 0) })
  assert.equal(stageOnlyAppend.ok, true, JSON.stringify(stageOnlyAppend))
  assert.equal(git('show', `:${file}`), 'tail-no-nl\nappended-line\n')

  // 4) 新建已暂存文件局部取消暂存（--- /dev/null 改写校验）+ 已删除文件局部暂存（+++ /dev/null 改写校验）
  const brandNew = '新建 行级.txt'
  await writeFile(path.join(repo, brandNew), 'n1\nn2\nn3\n')
  git('add', '--', brandNew)
  const newFileDiff = await getDiff(readCtx, { dir: repo, file: brandNew, scope: 'staged' })
  assert.equal(newFileDiff.ok, true)
  const unstageNewLine = await applyLines(ctx, { dir: repo, file: brandNew, scope: 'staged', action: 'unstage', hunkIndex: 0, lineIndices: [1], expectedHunkHash: newFileDiff.data.hunkHashes[0] })
  assert.equal(unstageNewLine.ok, true, JSON.stringify(unstageNewLine))
  assert.equal(git('show', `:${brandNew}`), 'n1\nn3\n')
  git('commit', '-qm', 'commit brandNew subset')
  await rm(path.join(repo, brandNew))
  const delFileDiff = await getDiff(readCtx, { dir: repo, file: brandNew, scope: 'unstaged' })
  assert.equal(delFileDiff.ok, true)
  const stageDelLine = await applyLines(ctx, { dir: repo, file: brandNew, scope: 'unstaged', action: 'stage', hunkIndex: 0, lineIndices: [0], expectedHunkHash: delFileDiff.data.hunkHashes[0] })
  assert.equal(stageDelLine.ok, true, JSON.stringify(stageDelLine))
  assert.equal(git('show', `:${brandNew}`), 'n3\n')

  console.log('git-ui patch smoke passed')
} finally {
  await rm(root, { recursive: true, force: true })
}

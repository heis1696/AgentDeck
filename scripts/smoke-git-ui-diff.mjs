import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

// 差异查看器升级冒烟：词级差异纯函数、并排相似度配对（编号不变）、
// 主进程 contextLines / ignoreWhitespace / detectRenames 选项与 hunkHashes 抑制。
const root = await mkdtemp(path.join(os.tmpdir(), 'git-ui-diff-'))
try {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key]
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(root, 'global') })
  const bundle = path.join(root, 'bundle.cjs')
  await build({
    stdin: {
      contents: `export { getDiff } from './src/main/git-ui/diff'
export { runGitStream } from './src/main/git-ui/exec'
export { computeWordDiff, computeUnifiedWordDiff, buildSideBySideDiff } from './src/shared/git-ui'`,
      resolveDir: process.cwd(), loader: 'ts'
    },
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle
  })
  const { getDiff, runGitStream, computeWordDiff, computeUnifiedWordDiff, buildSideBySideDiff } = await import(pathToFileURL(bundle).href)

  // ===== 1. 词级差异纯函数 =====
  // 验收例一：120_000 → 180_000 只标出数字段（吸附到 token 边界：120 / 180，而非整行或整段染色）
  const timeout = computeWordDiff('const timeout = 120_000', 'const timeout = 180_000')
  assert.deepEqual(timeout, {
    old: [{ start: 'const timeout = '.length, end: 'const timeout = 120'.length }],
    new: [{ start: 'const timeout = '.length, end: 'const timeout = 180'.length }]
  })
  assert.equal('const timeout = 120_000'.slice(timeout.old[0].start, timeout.old[0].end), '120')
  assert.equal('120_000'.slice(...Object.values(computeWordDiff('120_000', '180_000').old[0])), '120')
  // 验收例二：{ timeoutMs }) → { timeoutMs, signal }) 只标出新侧的 , signal
  const signal = computeWordDiff('{ timeoutMs })', '{ timeoutMs, signal })')
  assert.deepEqual(signal, { old: [], new: [{ start: '{ timeoutMs'.length, end: '{ timeoutMs, signal'.length }] })
  // 吸附到词边界后整词标注：bar → baz 标出 bar / baz
  const partial = computeWordDiff('keep bar end', 'keep baz end')
  assert.deepEqual(partial, { old: [{ start: 'keep '.length, end: 'keep bar'.length }], new: [{ start: 'keep '.length, end: 'keep baz'.length }] })
  // 中段里完全相同的词不会被误标：one alpha two → ONE alpha TWO 只标首尾两词
  assert.deepEqual(computeWordDiff('one alpha two', 'ONE alpha TWO'), {
    old: [{ start: 0, end: 3 }, { start: 10, end: 13 }],
    new: [{ start: 0, end: 3 }, { start: 10, end: 13 }]
  })
  // 完全相同 → 无片段
  assert.deepEqual(computeWordDiff('same line', 'same line'), { old: [], new: [] })
  // 中段超长 → 退化为只标前后缀（中段整体一段；用带空白分词的文本，避免整行连成一个 token）
  const longOld = 'same '.repeat(100) + 'old '.repeat(600) + 'same '.repeat(100)
  const longNew = 'same '.repeat(100) + 'new '.repeat(700) + 'same '.repeat(100)
  const longDiff = computeWordDiff(longOld, longNew)
  assert.deepEqual(longDiff, { old: [{ start: 500, end: 2899 }], new: [{ start: 500, end: 3299 }] })
  // 词级切分不越界：片段拼接后应精确还原变化部分
  const marked = timeout.old[0]
  assert.equal('const timeout = 120_000'.slice(marked.start, marked.end), '120')

  // ===== 2. 并排相似度配对 =====
  // 相似的对放同一行并附带词级片段；编号（oldLineIndex/newLineIndex）仍是 hunk 内 0-based 变更行序号
  const paired = buildSideBySideDiff([
    'diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,2 +1,2 @@',
    '-const timeout = 120_000', '-fnCall(a, b)', '+const timeout = 180_000', '+fnCall(a, bb)', ''
  ].join('\n'))
  const pairRows = paired.filter(row => row.kind === 'pair')
  assert.deepEqual(pairRows.map(row => [row.oldKind, row.newKind]), [['del', 'add'], ['del', 'add']])
  assert.deepEqual([pairRows[0].oldLineIndex, pairRows[0].newLineIndex], [0, 2])
  assert.deepEqual([pairRows[1].oldLineIndex, pairRows[1].newLineIndex], [1, 3])
  assert.deepEqual(pairRows[0].oldWords, [{ start: 'const timeout = '.length, end: 'const timeout = 120'.length }])
  assert.deepEqual(pairRows[0].newWords, [{ start: 'const timeout = '.length, end: 'const timeout = 180'.length }])
  // 第二行是纯插入：只标新侧的 bb
  assert.equal(pairRows[1].oldWords, undefined)
  assert.deepEqual(pairRows[1].newWords, [{ start: 'fnCall(a, '.length, end: 'fnCall(a, bb'.length }])
  // 相似度全部低于阈值 → 退回按索引成对（与历史行为一致），不附带词级片段
  const fallback = buildSideBySideDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3,3 +3,2 @@\n-old\n-removed\n+new\n same\n')
  assert.deepEqual(fallback.map(row => [row.oldKind, row.newKind]), [
    ['empty', 'empty'], ['del', 'add'], ['del', 'empty'], ['ctx', 'ctx']
  ])
  assert.equal(fallback.find(row => row.kind === 'pair' && row.oldText === 'old')?.oldWords, undefined)
  // 单侧为空：多出来的一侧独占一行，另一侧留 empty
  const onesided = buildSideBySideDiff('@@ -1,1 +1,2 @@\n-old\n+one\n+two\n')
  assert.deepEqual(onesided.map(row => [row.oldKind, row.newKind]), [['empty', 'empty'], ['del', 'add'], ['empty', 'add']])
  // 配对不改变编号：跨 hunk 的 lineHunkIndex / 行索引序列与旧实现一致
  const numbering = buildSideBySideDiff([
    '@@ -1,4 +1,4 @@', ' ctx0', '-old content here', '+brand new line A', '+brand new line B', ' ctx4',
    '@@ -10,2 +12,2 @@', '-old content there', ' ctx11', ''
  ].join('\n'))
  assert.deepEqual(numbering.map(row => [row.kind, row.lineHunkIndex, row.oldLineIndex ?? null, row.newLineIndex ?? null]), [
    ['hunk', undefined, null, null],
    ['pair', 0, null, null],            // ctx0
    ['pair', 0, 1, 2],                  // -old content here | +brand new line A（相似度低于阈值 → 按序配对）
    ['pair', 0, null, 3],               // empty | +brand new line B
    ['pair', 0, null, null],            // ctx4
    ['hunk', undefined, null, null],
    ['pair', 1, 0, null],               // -old content there
    ['pair', 1, null, null]             // ctx11
  ])

  // ===== 3. 统一（内联）视图词级高亮 =====
  const unifiedDiff = ['diff --git a/f b/f', '@@ -1,2 +1,2 @@', ' ctx', '-const value = 120_000', '+const value = 180_000', ''].join('\n')
  const unifiedWords = computeUnifiedWordDiff(unifiedDiff)
  const unifiedLines = unifiedDiff.split('\n')
  assert.ok(!unifiedLines[unifiedLines.length - 1])
  unifiedLines.pop()
  assert.deepEqual([...unifiedWords.keys()].sort(), [3, 4])
  assert.deepEqual(unifiedWords.get(3), [{ start: 'const value = '.length, end: 'const value = 120'.length }])
  assert.deepEqual(unifiedWords.get(4), [{ start: 'const value = '.length, end: 'const value = 180'.length }])
  assert.equal(computeUnifiedWordDiff('').size, 0)

  // ===== 4. 主进程选项（真实临时仓库） =====
  const repo = path.join(root, 'repo')
  await mkdir(repo)
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('config', 'commit.gpgsign', 'false')
  git('config', 'core.autocrlf', 'false')
  const file = 'sample.txt'
  const original = Array.from({ length: 40 }, (_, index) => `line ${index + 1}\n`).join('')
  await writeFile(path.join(repo, file), original)
  git('add', '--', file)
  git('commit', '-qm', 'initial')
  const ctx = { git: (args, opts) => runGitStream(repo, args, opts), conflictKind: async () => undefined }
  const readCtx = { ...ctx, dir: repo, repoDir: repo, ownership: 'writable-main', activeTasks: [], pendingIntegrationCount: 0 }
  const diffOf = request => getDiff(readCtx, { dir: repo, file, scope: 'unstaged', ...request })
  const changed = original.replace('line 20\n', 'line 20 changed\n')
  await writeFile(path.join(repo, file), changed)

  // 默认选项：行为与现在一致（产出 hunkHashes，contextLines 回显 3）
  const baseline = await diffOf({})
  assert.equal(baseline.ok, true, JSON.stringify(baseline))
  assert.equal(baseline.data.contextLines, 3)
  assert.equal(baseline.data.hunkHashes?.length, 1)
  assert.equal(baseline.data.renamedFrom, undefined)
  assert.match(baseline.data.diff, /^@@ -17,7 \+17,7 @@/m)

  // contextLines=10：上下文行数生效，hunkHashes 被抑制
  const wide = await diffOf({ contextLines: 10 })
  assert.equal(wide.ok, true, JSON.stringify(wide))
  assert.equal(wide.data.contextLines, 10)
  assert.equal(wide.data.hunkHashes, undefined)
  assert.match(wide.data.diff, /^@@ -10,21 \+10,21 @@/m)
  assert.doesNotMatch(wide.data.diff, /^@@ -17/m)
  // contextLines=0
  const tight = await diffOf({ contextLines: 0 })
  assert.equal(tight.ok, true, JSON.stringify(tight))
  assert.match(tight.data.diff, /^@@ -20(?:,1)? \+20(?:,1)? @@/m)
  assert.equal(tight.data.hunkHashes, undefined)
  // 全文（100000）：单个 hunk 覆盖整文件
  const full = await diffOf({ contextLines: 100000 })
  assert.equal(full.ok, true, JSON.stringify(full))
  assert.match(full.data.diff, /^@@ -1,40 \+1,40 @@/m)
  assert.equal(full.data.hunkHashes, undefined)

  // ignoreWhitespace：只有空白差异的文件不再显示为改动行
  await writeFile(path.join(repo, file), original.replace('line 5\n', 'line 5   \n'))
  const whitespaceOnly = await diffOf({ ignoreWhitespace: true })
  assert.equal(whitespaceOnly.ok, true, JSON.stringify(whitespaceOnly))
  assert.equal(whitespaceOnly.data.empty, true, '纯空白差异应按空差异返回')
  assert.equal(whitespaceOnly.data.diff, '')
  assert.equal(whitespaceOnly.data.hunkHashes, undefined)
  // 混合场景：真实改动保留，空白改动行不再显示为 +/-；计数只含真实改动
  await writeFile(path.join(repo, file), changed.replace('line 19\n', 'line 19  \n'))
  const realChange = await diffOf({ ignoreWhitespace: true })
  assert.equal(realChange.ok, true, JSON.stringify(realChange))
  assert.equal(realChange.data.additions, 1)
  assert.equal(realChange.data.deletions, 1)
  assert.match(realChange.data.diff, /^-line 20$/m)
  assert.doesNotMatch(realChange.data.diff, /^-line 19 *$/m)
  assert.match(realChange.data.diff, /^ line 19 {2}$/m)
  assert.equal(realChange.data.hunkHashes, undefined)
  // 默认选项下空白差异照常显示
  const showWhitespace = await diffOf({})
  assert.match(showWhitespace.data.diff, /^-line 19$/m)
  await writeFile(path.join(repo, file), changed)

  // detectRenames（unstaged）：真实修改不带重命名，renamedFrom 不出现且 hunkHashes 抑制
  const detectPlain = await diffOf({ detectRenames: true })
  assert.equal(detectPlain.ok, true, JSON.stringify(detectPlain))
  assert.equal(detectPlain.data.renamedFrom, undefined)
  assert.equal(detectPlain.data.hunkHashes, undefined)
  await writeFile(path.join(repo, file), original)
  git('checkout', '-q', '--', file)

  // detectRenames（staged）：git mv 后识别重命名并回填 renamedFrom
  const oldName = 'rename-old.txt'
  const newName = 'rename-new.txt'
  await writeFile(path.join(repo, oldName), 'rename payload\n')
  git('add', '--', oldName)
  git('commit', '-qm', 'rename baseline')
  git('mv', oldName, newName)
  const stagedRename = await getDiff(readCtx, { dir: repo, file: newName, scope: 'staged', detectRenames: true })
  assert.equal(stagedRename.ok, true, JSON.stringify(stagedRename))
  assert.equal(stagedRename.data.renamedFrom, oldName)
  assert.equal(stagedRename.data.hunkHashes, undefined)
  // 不带 detectRenames：按新增文件展示，无 renamedFrom
  const stagedNoDetect = await getDiff(readCtx, { dir: repo, file: newName, scope: 'staged' })
  assert.equal(stagedNoDetect.ok, true, JSON.stringify(stagedNoDetect))
  assert.equal(stagedNoDetect.data.renamedFrom, undefined)
  assert.equal(stagedNoDetect.data.hunkHashes?.length, 1)

  // detectRenames（commit）：重命名提交按同一文件展示
  git('commit', '-qm', 'rename commit')
  const renameSha = git('rev-parse', 'HEAD').trim()
  const commitRename = await getDiff(readCtx, { dir: repo, file: newName, scope: 'commit', baseRef: renameSha, detectRenames: true })
  assert.equal(commitRename.ok, true, JSON.stringify(commitRename))
  assert.equal(commitRename.data.renamedFrom, oldName)
  const commitNoDetect = await getDiff(readCtx, { dir: repo, file: newName, scope: 'commit', baseRef: renameSha })
  assert.equal(commitNoDetect.ok, true, JSON.stringify(commitNoDetect))
  assert.equal(commitNoDetect.data.renamedFrom, undefined)
  assert.equal(commitNoDetect.data.additions, 1)

  // 中文重命名路径（-z numstat 原始字节 + patch 引用路径都要正确）
  const zhOld = '旧 名.txt'
  const zhNew = '新 名.txt'
  await writeFile(path.join(repo, zhOld), 'zh rename\n')
  git('add', '--', zhOld)
  git('commit', '-qm', 'zh baseline')
  git('mv', zhOld, zhNew)
  git('commit', '-qm', 'zh rename')
  const zhSha = git('rev-parse', 'HEAD').trim()
  const zhRename = await getDiff(readCtx, { dir: repo, file: zhNew, scope: 'commit', baseRef: zhSha, detectRenames: true })
  assert.equal(zhRename.ok, true, JSON.stringify(zhRename))
  assert.equal(zhRename.data.renamedFrom, zhOld)

  // untracked / unstyled 路径不受影响：untracked 文件仍返回全文
  const untracked = 'untracked.txt'
  await writeFile(path.join(repo, untracked), 'fresh lines\n')
  const untrackedDiff = await getDiff(readCtx, { dir: repo, file: untracked, scope: 'untracked' })
  assert.equal(untrackedDiff.ok, true, JSON.stringify(untrackedDiff))
  assert.match(untrackedDiff.data.diff, /\+fresh lines/)

  console.log('git-ui diff smoke passed')
} finally {
  await rm(root, { recursive: true, force: true })
}

// P-2 单 2A 冒烟：覆盖 §5.5.9 第 4 条（write-scope 归一与重叠表驱动）与第 6 条（B1 开关解析，零 electron 依赖）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-write-scope-bundles-'))

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

try {
  // 故意不把 electron 加入 external：验证 shared/write-scope.ts 与 main/collab-protocol.ts 均零 electron 依赖，可被 esbuild 直连
  await build({
    entryPoints: [path.join(root, 'src/shared/write-scope.ts')],
    outfile: path.join(bundleDir, 'write-scope.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18'
  })
  await build({
    entryPoints: [path.join(root, 'src/main/collab-protocol.ts')],
    outfile: path.join(bundleDir, 'collab-protocol.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18'
  })

  const writeScope = await import(pathToFileURL(path.join(bundleDir, 'write-scope.cjs')).href)
  const collabProto = await import(pathToFileURL(path.join(bundleDir, 'collab-protocol.cjs')).href)

  const {
    WRITE_SCOPE_MAX_ITEMS,
    isWriteScopeCaseFolded,
    isWriteScopeDir,
    writeScopeCompareKey,
    normalizeWriteScopeEntry,
    normalizeWriteScope,
    writeScopeEntriesOverlap,
    findWriteScopeOverlaps,
    writeScopesOverlap,
    isPathWithinWriteScope,
    findOutOfScopePaths,
    areWriteScopesEqual
  } = writeScope

  const {
    B1_READONLY_COLLAB_ENV,
    resolveB1ReadonlyCollab,
    resolveCollabProtocol
  } = collabProto

  // =========================================================================
  // 1. 范围归一表驱动（§5.5.9 第 4 条）
  // =========================================================================
  console.log('1. write-scope 归一表驱动：')
  ok(WRITE_SCOPE_MAX_ITEMS === 32, 'WRITE_SCOPE_MAX_ITEMS === 32')
  ok(isWriteScopeCaseFolded('win32') === true && isWriteScopeCaseFolded('linux') === false && isWriteScopeCaseFolded('darwin') === false, '仅 win32 折叠大小写')

  const validCases = [
    ['src/a.ts', 'linux', 'src/a.ts', 'file', 'src/a.ts'],
    ['src\\main\\runner.ts', 'win32', 'src/main/runner.ts', 'file', 'src/main/runner.ts'],
    ['./src/a.ts', 'linux', 'src/a.ts', 'file', 'src/a.ts'],
    ['./src//a///b.ts', 'linux', 'src/a/b.ts', 'file', 'src/a/b.ts'],
    ['src/./nested/./file.ts', 'linux', 'src/nested/file.ts', 'file', 'src/nested/file.ts'],
    ['src/a/', 'linux', 'src/a/', 'dir', 'src/a/'],
    ['src\\a\\', 'win32', 'src/a/', 'dir', 'src/a/'],
    ['./src//a///', 'linux', 'src/a/', 'dir', 'src/a/'],
    ['src/a/.', 'linux', 'src/a/', 'dir', 'src/a/'],
    ['Src/Main/Store.ts', 'win32', 'Src/Main/Store.ts', 'file', 'src/main/store.ts'],
    ['Src/Main/Store.ts', 'linux', 'Src/Main/Store.ts', 'file', 'Src/Main/Store.ts'],
    ['src/a..b.ts', 'linux', 'src/a..b.ts', 'file', 'src/a..b.ts'],
    ['src/..hidden/file.ts', 'linux', 'src/..hidden/file.ts', 'file', 'src/..hidden/file.ts'],
    ['  src/trimmed.ts  ', 'linux', 'src/trimmed.ts', 'file', 'src/trimmed.ts']
  ]
  for (const [raw, platform, expectedPath, expectedKind, expectedKey] of validCases) {
    const res = normalizeWriteScopeEntry(raw, platform)
    ok(
      res.ok === true
      && res.entry.path === expectedPath
      && res.entry.kind === expectedKind
      && res.entry.compareKey === expectedKey
      && isWriteScopeDir(res.entry.path) === (expectedKind === 'dir')
      && writeScopeCompareKey(res.entry.path, platform) === expectedKey,
      `合法路径归一：${JSON.stringify(raw)} (${platform}) -> ${expectedPath} [${expectedKind}]`
    )
  }

  const invalidCases = [
    ['', 'empty'],
    ['   ', 'empty'],
    ['.', 'empty'],
    ['./', 'empty'],
    ['./.', 'empty'],
    ['/etc/passwd', 'absolute_path'],
    ['\\Windows\\System32', 'absolute_path'],
    ['\\\\server\\share\\file.ts', 'absolute_path'],
    ['C:/Projects/a.ts', 'drive_letter'],
    ['c:\\Projects\\a.ts', 'drive_letter'],
    ['D:relative.ts', 'drive_letter'],
    ['../secret.ts', 'parent_traversal'],
    ['src/../secret.ts', 'parent_traversal'],
    ['src/a/..', 'parent_traversal'],
    ['src/a\\..\\b.ts', 'parent_traversal'],
    ['src/*.ts', 'wildcard'],
    ['src/**/*.ts', 'wildcard'],
    ['src/file?.ts', 'wildcard'],
    ['src/file[0-9].ts', 'wildcard'],
    ['src/file].ts', 'wildcard'],
    ['src/bad\nline.ts', 'invalid_chars'],
    ['src/bad\0null.ts', 'invalid_chars'],
    [123, 'not_string'],
    [null, 'not_string']
  ]
  for (const [raw, expectedReason] of invalidCases) {
    const res = normalizeWriteScopeEntry(raw, 'win32')
    ok(res.ok === false && res.rejected.reason === expectedReason, `非法路径拒收：${JSON.stringify(raw)} -> ${expectedReason}`)
  }

  // 批量归一：按平台去重、混合非法项进入 rejected、超 32 项截断
  const winBatch = normalizeWriteScope(
    ['Src\\A.ts', './src/a.ts', 'src/b/', '../bad.ts', 'C:/abs.ts', 'src/*.ts', ''],
    'win32'
  )
  ok(
    JSON.stringify(winBatch.entries) === JSON.stringify(['Src/A.ts', 'src/b/'])
    && winBatch.rejected.length === 4
    && winBatch.truncated === 0,
    'win32 批量归一：大小写折叠去重保留首次写法，非法项进 rejected'
  )
  const linuxBatch = normalizeWriteScope(['Src/A.ts', 'src/a.ts'], 'linux')
  ok(
    JSON.stringify(linuxBatch.entries) === JSON.stringify(['Src/A.ts', 'src/a.ts'])
    && linuxBatch.rejected.length === 0,
    'linux 批量归一：大小写敏感保留两条不同文件'
  )
  const overCapInput = Array.from({ length: 40 }, (_, i) => `src/file-${i}.ts`)
  const cappedBatch = normalizeWriteScope(overCapInput, 'linux')
  ok(
    cappedBatch.entries.length === WRITE_SCOPE_MAX_ITEMS && cappedBatch.truncated === 8,
    '超过 32 项按上限截断并统计 truncated=8'
  )

  // =========================================================================
  // 2. 重叠判定三种关系各正反一例 + 目录边界 + 平台大小写（§5.5.9 第 4 条）
  // =========================================================================
  console.log('2. write-scope 重叠判定与越界检查：')
  // 关系 A：文件 vs 文件
  ok(writeScopeEntriesOverlap('src/a.ts', './src\\a.ts', 'linux') === true, '文件=文件（正例）')
  ok(writeScopeEntriesOverlap('src/a.ts', 'src/b.ts', 'linux') === false, '文件=文件（反例）')
  ok(writeScopeEntriesOverlap('src/A.ts', 'src/a.ts', 'win32') === true, '文件=文件（win32 折叠正例）')
  ok(writeScopeEntriesOverlap('src/A.ts', 'src/a.ts', 'linux') === false, '文件=文件（linux 大小写敏感反例）')

  // 关系 B：目录前缀 vs 文件（含目录边界 src/a/ vs src/ab）
  ok(writeScopeEntriesOverlap('src/a/', 'src/a/index.ts', 'linux') === true, '目录前缀含文件（正例：目录在前）')
  ok(writeScopeEntriesOverlap('src/a/deep/file.ts', 'src/a/', 'linux') === true, '目录前缀含文件（正例：文件在前）')
  ok(writeScopeEntriesOverlap('src/a/', 'src/ab', 'linux') === false, '目录边界反例：src/a/ 不含 src/ab')
  ok(writeScopeEntriesOverlap('src/a/', 'src/ab/index.ts', 'linux') === false, '目录边界反例：src/a/ 不含 src/ab/index.ts')
  ok(writeScopeEntriesOverlap('src/a/', 'src/a', 'linux') === false, '目录前缀 src/a/ 不含同名文件 src/a')
  ok(writeScopeEntriesOverlap('Src/A/', 'src/a/File.ts', 'win32') === true, '目录前缀含文件（win32 折叠正例）')
  ok(writeScopeEntriesOverlap('Src/A/', 'src/a/File.ts', 'linux') === false, '目录前缀含文件（linux 大小写敏感反例）')

  // 关系 C：目录前缀 vs 目录前缀
  ok(writeScopeEntriesOverlap('src/a/', 'src/a/sub/', 'linux') === true, '两目录互为前缀（正例：父含子）')
  ok(writeScopeEntriesOverlap('src/a/sub/', 'src/a/', 'linux') === true, '两目录互为前缀（正例：子被父含）')
  ok(writeScopeEntriesOverlap('src/a/', 'src\\a\\', 'linux') === true, '两目录互为前缀（正例：相等）')
  ok(writeScopeEntriesOverlap('src/a/', 'src/ab/', 'linux') === false, '两目录互为前缀（反例：src/a/ 与 src/ab/）')
  ok(writeScopeEntriesOverlap('src/a/', 'src/b/', 'linux') === false, '两目录互为前缀（反例：平级目录）')
  ok(writeScopeEntriesOverlap('../bad', 'src/a.ts', 'linux') === false, '含非法路径时重叠返回 false 不抛错')

  // 组级重叠、越界检查与集合等价
  const overlaps = findWriteScopeOverlaps(['src/shared/', 'src/x.ts'], ['src/shared/types.ts', 'src/other.ts'], 'linux')
  ok(
    overlaps.length === 1
    && overlaps[0].left === 'src/shared/'
    && overlaps[0].right === 'src/shared/types.ts'
    && writeScopesOverlap(['src/shared/'], ['src/shared/types.ts'], 'linux') === true
    && writeScopesOverlap(['src/a/'], ['src/ab/foo.ts'], 'linux') === false,
    'findWriteScopeOverlaps / writeScopesOverlap 准确返回重叠对'
  )
  ok(
    isPathWithinWriteScope('src/a/sub.ts', ['src/a/', 'src/root.ts'], 'linux') === true
    && isPathWithinWriteScope('src/ab/sub.ts', ['src/a/', 'src/root.ts'], 'linux') === false
    && isPathWithinWriteScope('SRC/A/Sub.ts', ['src/a/'], 'win32') === true,
    'isPathWithinWriteScope 准确判定文件落点与边界'
  )
  const outOfScope = findOutOfScopePaths(
    ['src/a/ok.ts', 'src/ab/escape.ts', 'docs/readme.md', 'src/ab/escape.ts'],
    ['src/a/'],
    'linux'
  )
  assert.deepStrictEqual(outOfScope, ['src/ab/escape.ts', 'docs/readme.md'])
  ok(true, 'findOutOfScopePaths 准确列出去重后的越界路径')
  ok(
    areWriteScopesEqual(['src/a.ts', 'src/b/'], ['src\\b\\', './src/A.ts'], 'win32') === true
    && areWriteScopesEqual(['src/a.ts', 'src/b/'], ['src/b/', 'src/A.ts'], 'linux') === false
    && areWriteScopesEqual(['src/a.ts'], ['src/a.ts', 'src/b.ts'], 'win32') === false,
    'areWriteScopesEqual 无序按平台语义比较'
  )

  // =========================================================================
  // 3. B1 开关解析（§5.5.9 第 6 条）
  // =========================================================================
  console.log('3. collab-protocol B1 开关解析：')
  ok(B1_READONLY_COLLAB_ENV === 'AGENTDECK_B1_READONLY_COLLAB', '环境变量名常量正确')

  const enabledEnvCases = [
    ['未设置', {}],
    ['显式 undefined', { AGENTDECK_B1_READONLY_COLLAB: undefined }],
    ['空串', { AGENTDECK_B1_READONLY_COLLAB: '' }],
    ['纯空白', { AGENTDECK_B1_READONLY_COLLAB: '   ' }],
    ['1', { AGENTDECK_B1_READONLY_COLLAB: '1' }],
    ['true', { AGENTDECK_B1_READONLY_COLLAB: 'true' }],
    ['TRUE', { AGENTDECK_B1_READONLY_COLLAB: 'TRUE' }],
    ['on', { AGENTDECK_B1_READONLY_COLLAB: 'on' }],
    ['其他任意非关闭值', { AGENTDECK_B1_READONLY_COLLAB: 'yes' }]
  ]
  for (const [label, env] of enabledEnvCases) {
    ok(
      resolveB1ReadonlyCollab(env) === true && resolveCollabProtocol(env) === 'b1',
      `B1 开关开启：${label}`
    )
  }

  const disabledEnvCases = [
    ['0', { AGENTDECK_B1_READONLY_COLLAB: '0' }],
    [' 0 ', { AGENTDECK_B1_READONLY_COLLAB: '  0  ' }],
    ['false', { AGENTDECK_B1_READONLY_COLLAB: 'false' }],
    ['FALSE', { AGENTDECK_B1_READONLY_COLLAB: 'FALSE' }],
    ['False', { AGENTDECK_B1_READONLY_COLLAB: 'False' }],
    ['off', { AGENTDECK_B1_READONLY_COLLAB: 'off' }],
    ['OFF', { AGENTDECK_B1_READONLY_COLLAB: 'OFF' }],
    [' Off ', { AGENTDECK_B1_READONLY_COLLAB: '  Off  ' }]
  ]
  for (const [label, env] of disabledEnvCases) {
    ok(
      resolveB1ReadonlyCollab(env) === false && resolveCollabProtocol(env) === 'legacy',
      `B1 开关关闭：${label}`
    )
  }

  if (failed) {
    console.error(`\n❌ WRITE SCOPE & COLLAB PROTOCOL SMOKE FAILED (${failed})`)
    process.exitCode = 1
  } else {
    console.log('\n✅ WRITE SCOPE & COLLAB PROTOCOL SMOKE PASSED')
  }
} finally {
  fs.rmSync(bundleDir, { recursive: true, force: true })
}

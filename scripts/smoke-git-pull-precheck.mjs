import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const parent = fs.realpathSync(os.tmpdir())
const temp = fs.realpathSync(fs.mkdtempSync(path.join(parent, 'agentdeck-git-pull-precheck-')))
assert.equal(path.dirname(temp), parent)
assert.ok(path.basename(temp).startsWith('agentdeck-git-pull-precheck-'))

const FOOTER = '预检基于本地已获取的远端记录，拉取时仍会先获取最新更新。'
const TITLE_DEFAULT = '拉取远端改动？'
const TITLE_CONFLICT = '拉取会产生冲突？'
const LABEL_DEFAULT = '拉取'
const LABEL_FORCE = '仍然拉取'
const FF_ONLY_WARNING = '本地与远端已分叉，「仅快进」会被 Git 拒绝，可改用合并或变基策略。'

try {
  const outfile = path.join(temp, 'pull-precheck.cjs')
  const built = await build({
    entryPoints: [path.join(root, 'src/renderer/src/components/git/GitWorkbenchView/pullPrecheck.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    metafile: true,
    outfile
  })
  const entryMeta = built.metafile.inputs['src/renderer/src/components/git/GitWorkbenchView/pullPrecheck.ts']
  assert.ok(entryMeta, 'metafile 应包含 pullPrecheck.ts')
  assert.deepEqual(entryMeta.imports.map(item => item.path), ['src/renderer/src/components/git/gitFileActions.ts'])
  assert.equal(typeof globalThis.window, 'undefined')
  assert.equal(typeof globalThis.document, 'undefined')

  const { runPullPrecheck, describePullPrecheck } = createRequire(import.meta.url)(outfile)
  assert.equal(typeof runPullPrecheck, 'function')
  assert.equal(typeof describePullPrecheck, 'function')
  console.log('✓ 纯模块可经 esbuild 独立打包到 Node 并导出函数')

  const requests = []
  let nextResponse = async () => ({
    ok: true,
    data: { outcome: 'clean', sourceSha: 's1', headSha: 'h1', mergeBaseSha: 'h1', conflictFiles: [] }
  })
  const api = {
    mergePreview: async request => {
      requests.push(request)
      return nextResponse(request)
    }
  }

  // 1. skipped 场景与不发请求断言
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', pullMode: 'merge', behind: 3 }), { kind: 'skipped', reason: 'no-upstream' })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: '', pullMode: 'merge', behind: 3 }), { kind: 'skipped', reason: 'no-upstream' })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: '   ', pullMode: 'merge', behind: 3 }), { kind: 'skipped', reason: 'no-upstream' })
  assert.deepEqual(await runPullPrecheck({}, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 3 }), { kind: 'skipped', reason: 'unavailable' })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 0 }), { kind: 'skipped', reason: 'no-incoming' })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge' }), { kind: 'skipped', reason: 'no-incoming' })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: -2 }), { kind: 'skipped', reason: 'no-incoming' })
  assert.equal(requests.length, 0, 'skipped 条件（含 behind=0）不得调用 mergePreview')

  for (const reason of ['no-upstream', 'no-incoming', 'unavailable']) {
    for (const pullMode of ['merge', 'manual-merge', 'rebase', 'ff-only']) {
      assert.deepEqual(describePullPrecheck({ kind: 'skipped', reason }, { pullMode, ahead: 1, behind: 0 }), {
        lines: [],
        confirmLabel: LABEL_DEFAULT,
        title: TITLE_DEFAULT
      })
    }
  }
  console.log('✓ 无 upstream / 无 api / behind<=0 返回 skipped 且不调用 api，lines 为空')

  // 2. 请求参数断言：dir / source=upstream / refKind='remote' / mode 随 pullMode 变化
  const modeExpectations = [
    ['merge', 'merge'],
    ['manual-merge', 'merge'],
    ['ff-only', 'merge'],
    ['rebase', 'rebase']
  ]
  for (const [pullMode, expectedMode] of modeExpectations) {
    requests.length = 0
    const verdict = await runPullPrecheck(api, {
      dir: '/work/repo',
      upstream: 'upstream/release',
      pullMode,
      expectedHeadSha: 'h1',
      ahead: 0,
      behind: 2
    })
    assert.deepEqual(verdict, { kind: 'clean', fastForward: true })
    assert.deepEqual(requests, [{
      dir: '/work/repo',
      source: 'upstream/release',
      refKind: 'remote',
      mode: expectedMode
    }])
  }
  console.log('✓ mergePreview 请求参数随 pullMode 正确映射')

  // 3. clean（快进 / 非快进 / rebase 近似）与 ahead=0 / ahead>0 首行
  nextResponse = async () => ({
    ok: true,
    data: { outcome: 'clean', sourceSha: 's2', headSha: 'h1', mergeBaseSha: 'h1', conflictFiles: [] }
  })
  const cleanFfVerdict = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'merge',
    expectedHeadSha: 'h1',
    ahead: 0,
    behind: 3
  })
  assert.deepEqual(cleanFfVerdict, { kind: 'clean', fastForward: true })
  assert.deepEqual(describePullPrecheck(cleanFfVerdict, { pullMode: 'merge', ahead: 0, behind: 3 }), {
    lines: [
      '远端有 3 个新提交。',
      '预检：可以快进，预计新增 3 个提交',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })

  nextResponse = async () => ({
    ok: true,
    data: { outcome: 'clean', sourceSha: 's2', headSha: 'h1', mergeBaseSha: 'b0', conflictFiles: [] }
  })
  const cleanMergeVerdict = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'merge',
    expectedHeadSha: 'h1',
    ahead: 2,
    behind: 3
  })
  assert.deepEqual(cleanMergeVerdict, { kind: 'clean', fastForward: false })
  assert.deepEqual(describePullPrecheck(cleanMergeVerdict, { pullMode: 'merge', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：可以干净合并，预计新增 3 个提交',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })
  assert.deepEqual(describePullPrecheck(cleanMergeVerdict, { pullMode: 'manual-merge', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：可以干净合并，预计新增 3 个提交',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })

  const cleanRebaseVerdict = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'rebase',
    expectedHeadSha: 'h1',
    ahead: 2,
    behind: 3
  })
  assert.deepEqual(cleanRebaseVerdict, { kind: 'clean', fastForward: false })
  assert.deepEqual(describePullPrecheck(cleanRebaseVerdict, { pullMode: 'rebase', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：按分支净变更近似，未发现冲突',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })
  assert.deepEqual(describePullPrecheck({ kind: 'clean', fastForward: true }, { pullMode: 'rebase', ahead: 0, behind: 4 }), {
    lines: [
      '远端有 4 个新提交。',
      '预检：可以快进，预计新增 4 个提交',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })
  console.log('✓ clean 快进 / 干净合并 / 变基近似文案与分叉首行准确')

  // 4. conflict（merge 与 rebase 近似，含文件列表截断、按钮文案与标题）
  nextResponse = async () => ({
    ok: true,
    data: {
      outcome: 'conflict',
      sourceSha: 's3',
      headSha: 'h1',
      mergeBaseSha: 'b0',
      conflictFiles: ['src/main/git-ui/sync.ts', 'src/shared/git-ui.ts']
    }
  })
  const mergeConflict = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'merge',
    ahead: 2,
    behind: 3
  })
  assert.deepEqual(mergeConflict, {
    kind: 'conflict',
    files: ['src/main/git-ui/sync.ts', 'src/shared/git-ui.ts'],
    approximate: false
  })
  assert.deepEqual(describePullPrecheck(mergeConflict, { pullMode: 'merge', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：拉取会在 2 个文件产生冲突\n• src/main/git-ui/sync.ts\n• src/shared/git-ui.ts',
      '仍要拉取的话，冲突可以手工解决，也可以在冲突区派 Agent 处理。',
      FOOTER
    ],
    confirmLabel: LABEL_FORCE,
    title: TITLE_CONFLICT
  })

  const manyFiles = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts']
  const truncatedDesc = describePullPrecheck(
    { kind: 'conflict', files: manyFiles, approximate: false },
    { pullMode: 'merge', ahead: 0, behind: 1 }
  )
  assert.equal(truncatedDesc.lines[0], '远端有 1 个新提交。')
  assert.equal(
    truncatedDesc.lines[1],
    '预检：拉取会在 7 个文件产生冲突\n• a.ts\n• b.ts\n• c.ts\n• d.ts\n• e.ts\n… 以及另外 2 个文件（共 7 个）'
  )

  const rebaseConflict = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'rebase',
    ahead: 1,
    behind: 2
  })
  assert.deepEqual(rebaseConflict, {
    kind: 'conflict',
    files: ['src/main/git-ui/sync.ts', 'src/shared/git-ui.ts'],
    approximate: true
  })
  assert.deepEqual(describePullPrecheck(rebaseConflict, { pullMode: 'rebase', ahead: 1, behind: 2 }), {
    lines: [
      '本地与远端分叉：本地领先 1、落后 2。',
      '预检：按分支净变更近似，拉取（变基）可能在 2 个文件产生冲突\n• src/main/git-ui/sync.ts\n• src/shared/git-ui.ts',
      '仍要拉取的话，冲突可以手工解决，也可以在冲突区派 Agent 处理。',
      '逐个提交重放时才会知道确切位置。',
      FOOTER
    ],
    confirmLabel: LABEL_FORCE,
    title: TITLE_CONFLICT
  })
  console.log('✓ conflict 文件清单、截断、标题与仍然拉取按钮文案准确')

  // 5. ff-only 分叉提醒（非快进 clean 与 conflict 触发；快进 clean 不触发）
  assert.deepEqual(describePullPrecheck({ kind: 'clean', fastForward: false }, { pullMode: 'ff-only', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：可以干净合并，预计新增 3 个提交',
      FF_ONLY_WARNING,
      FOOTER
    ],
    confirmLabel: LABEL_FORCE,
    title: TITLE_DEFAULT
  })
  assert.deepEqual(describePullPrecheck(mergeConflict, { pullMode: 'ff-only', ahead: 2, behind: 3 }), {
    lines: [
      '本地与远端分叉：本地领先 2、落后 3。',
      '预检：拉取会在 2 个文件产生冲突\n• src/main/git-ui/sync.ts\n• src/shared/git-ui.ts',
      '仍要拉取的话，冲突可以手工解决，也可以在冲突区派 Agent 处理。',
      FF_ONLY_WARNING,
      FOOTER
    ],
    confirmLabel: LABEL_FORCE,
    title: TITLE_CONFLICT
  })
  assert.deepEqual(describePullPrecheck({ kind: 'clean', fastForward: true }, { pullMode: 'ff-only', ahead: 0, behind: 3 }), {
    lines: [
      '远端有 3 个新提交。',
      '预检：可以快进，预计新增 3 个提交',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })
  console.log('✓ ff-only 非快进 clean 与 conflict 分叉提醒及按钮文案准确')

  // 6. nothing 与四种 unknown 来源（抛错 / ok:false / HEAD 漂移 / outcome=unknown）
  for (const outcome of ['merged', 'up-to-date']) {
    nextResponse = async () => ({
      ok: true,
      data: { outcome, sourceSha: 's4', headSha: 'h1', conflictFiles: [] }
    })
    const nothingVerdict = await runPullPrecheck(api, {
      dir: '/repo',
      upstream: 'origin/main',
      pullMode: 'ff-only',
      expectedHeadSha: 'h1',
      ahead: 1,
      behind: 1
    })
    assert.deepEqual(nothingVerdict, { kind: 'nothing' })
    assert.deepEqual(describePullPrecheck(nothingVerdict, { pullMode: 'ff-only', ahead: 1, behind: 1 }), {
      lines: [
        '本地与远端分叉：本地领先 1、落后 1。',
        '预检：按本地记录，远端提交已全部包含在当前分支。',
        FOOTER
      ],
      confirmLabel: LABEL_DEFAULT,
      title: TITLE_DEFAULT
    })
  }

  // unknown 1: api 抛错
  nextResponse = async () => { throw new Error('ipc disconnected') }
  const thrownUnknown = await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 2 })
  assert.deepEqual(thrownUnknown, { kind: 'unknown', reason: '无法获取预检结果' })

  // unknown 2: ok:false
  nextResponse = async () => ({ ok: false, code: 'git-failed', error: '仓库状态异常' })
  const failedUnknown = await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 2 })
  assert.deepEqual(failedUnknown, { kind: 'unknown', reason: '仓库状态异常' })

  // unknown 3: HEAD 漂移
  nextResponse = async () => ({
    ok: true,
    data: { outcome: 'clean', sourceSha: 's5', headSha: 'h-changed', mergeBaseSha: 'h-changed', conflictFiles: [] }
  })
  const driftedUnknown = await runPullPrecheck(api, {
    dir: '/repo',
    upstream: 'origin/main',
    pullMode: 'merge',
    expectedHeadSha: 'h1',
    behind: 2
  })
  assert.deepEqual(driftedUnknown, { kind: 'unknown', reason: '提交已变化，无法确认预检结果' })

  // unknown 4: outcome=unknown（含默认 reason）
  nextResponse = async () => ({
    ok: true,
    data: { outcome: 'unknown', sourceSha: 's6', headSha: 'h1', conflictFiles: [], reason: '仓库包含合并属性 .gitattributes' }
  })
  const outcomeUnknown = await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 2 })
  assert.deepEqual(outcomeUnknown, { kind: 'unknown', reason: '仓库包含合并属性 .gitattributes' })
  assert.deepEqual(describePullPrecheck(outcomeUnknown, { pullMode: 'merge', ahead: 0, behind: 2 }), {
    lines: [
      '远端有 2 个新提交。',
      '预检：仓库包含合并属性 .gitattributes。将直接执行拉取，出现冲突时再处理。',
      FOOTER
    ],
    confirmLabel: LABEL_DEFAULT,
    title: TITLE_DEFAULT
  })

  nextResponse = async () => ({
    ok: true,
    data: { outcome: 'unknown', sourceSha: 's7', headSha: 'h1', conflictFiles: [] }
  })
  assert.deepEqual(await runPullPrecheck(api, { dir: '/repo', upstream: 'origin/main', pullMode: 'merge', behind: 2 }), {
    kind: 'unknown',
    reason: '无法可靠模拟'
  })
  console.log('✓ nothing 与 unknown（抛错 / ok:false / HEAD 漂移 / outcome=unknown）覆盖通过')

  console.log('✅ PULL PRECHECK SMOKE PASSED')
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.stack || error.message : String(error)}`)
  process.exitCode = 1
} finally {
  fs.rmSync(temp, { recursive: true, force: true })
}

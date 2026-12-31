// 上次打开的 Issue 列表持久化 + IPC 入参校验 + registerIssueIpc 端到端冒烟
// 直连 src 导出（esbuild entryPoints），不启 Electron——electron 模块由本脚本 stub。
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tempDirs = []
const tempDir = (prefix = 'agentdeck-last-open-issue-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const bundleDir = tempDir('agentdeck-last-open-bundles-')
const electronStubPlugin = {
  name: 'last-open-issue-electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'last-open-electron' }))
    builder.onLoad({ filter: /.*/, namespace: 'last-open-electron' }, () => ({
      loader: 'js',
      contents: `
        export const ipcMain = { handle: (channel, handler) => globalThis.__lastOpenIpcHandlers.set(channel, handler) }
        export const app = { getPath: (name) => { globalThis.__lastOpenGetPathCalls.push(name); return globalThis.__lastOpenFallbackDir } }
      `
    }))
  }
}
// 读盘故障注入：只把 last-open-issue.ts 看到的 node:fs 默认导出换成可注入 readFileSync 失败的包装，
// persistence.ts 等其余模块仍用真实 fs——这样「真实历史 + 读失败 + 目录可写」时才能证明写入确实没发生。
// globalThis.__lastOpenFailRead：错误码字符串 → 抛带该码的读错误；true → 抛无错误码的读错误；空 → 放行。
const fsFaultPlugin = {
  name: 'last-open-issue-fs-fault',
  setup(builder) {
    builder.onResolve({ filter: /^node:fs$/ }, (args) => (
      args.importer.replace(/\\/g, '/').endsWith('/src/main/last-open-issue.ts')
        ? { path: 'node:fs', namespace: 'last-open-fs-fault' }
        : undefined
    ))
    builder.onLoad({ filter: /.*/, namespace: 'last-open-fs-fault' }, () => ({
      loader: 'js',
      contents: `
        import realFs from 'node:fs'
        export default {
          ...realFs,
          readFileSync(file, ...rest) {
            const injected = globalThis.__lastOpenFailRead
            if (injected) {
              const error = new Error('injected read failure')
              if (typeof injected === 'string') error.code = injected
              throw error
            }
            return realFs.readFileSync(file, ...rest)
          }
        }
      `
    }))
  }
}

const bundleMod = async (source, name, withElectronStub = false, withFsFault = false) => {
  const outfile = path.join(bundleDir, `${name}.cjs`)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: withElectronStub ? [] : ['electron'],
    plugins: [...(withElectronStub ? [electronStubPlugin] : []), ...(withFsFault ? [fsFaultPlugin] : [])],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

try {
  const [persistence, validation, shared, issuesIpc] = await Promise.all([
    bundleMod('src/main/last-open-issue.ts', 'last-open-issue', false, true),
    bundleMod('src/main/ipc-validation.ts', 'ipc-validation'),
    bundleMod('src/shared/last-open-issue.ts', 'shared-last-open-issue'),
    bundleMod('src/main/ipc/issues.ts', 'ipc-issues', true)
  ])

  const { lastOpenIssueFile, loadLastOpenIssue, saveLastOpenIssue, removeLastOpenIssue, clearLastOpenIssue } = persistence
  const { parseLastOpenIssueInput } = validation
  const {
    LAST_OPEN_ISSUE_MAX_ID_CHARS,
    LAST_OPEN_ISSUE_MAX_TITLE_CHARS,
    LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS,
    LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS,
    LAST_OPEN_ISSUE_MAX_RECORDS
  } = shared

  console.log('[1] last-open-issue.ts：空目录 / 读写幂等 / upsert 去重降序截断 / 同毫秒新快照获胜 / 删除 / 惰性迁移 / 原子写 / BOM / 坏数据 / 版本守卫 / 读盘失败不覆盖历史 / 写失败保字节 / 清理 / 不可写兜底')
  const emptyDir = tempDir()
  assert.equal(lastOpenIssueFile(emptyDir), path.join(emptyDir, 'last-open-issue.json'))
  assert.equal(loadLastOpenIssue(emptyDir), null, '空目录返回 null')
  assert.equal(fs.existsSync(lastOpenIssueFile(emptyDir)), false, '空目录读操作不建文件')

  const taskDir = tempDir()
  const savedTask = saveLastOpenIssue(taskDir, {
    targetId: '  t_root_1  ',
    kind: 'task',
    taskId: 't_root_1',
    issueId: 'iss_1',
    issueIdentifier: 'ISS-42',
    title: '  修复重启后恢复上次打开的 Issue  ',
    workdir: 'D:/repo/app',
    openedAt: 1700000000123.9
  })
  assert.deepEqual(savedTask, [{
    targetId: 't_root_1',
    kind: 'task',
    taskId: 't_root_1',
    issueId: 'iss_1',
    issueIdentifier: 'ISS-42',
    title: '修复重启后恢复上次打开的 Issue',
    workdir: 'D:/repo/app',
    openedAt: 1700000000123
  }])
  assert.deepEqual(fs.readdirSync(taskDir), ['last-open-issue.json'], '原子写后无 .tmp 残留')
  assert.deepEqual(loadLastOpenIssue(taskDir), savedTask, 'task 记录写入与读回幂等')
  // v2 列表落盘格式
  const taskOnDisk = JSON.parse(fs.readFileSync(lastOpenIssueFile(taskDir), 'utf8'))
  assert.equal(taskOnDisk.version, 2, '落盘格式带 version:2')
  assert.deepEqual(taskOnDisk.records, savedTask, 'records 与返回列表一致')

  // upsert：同 targetId 覆盖不新增、列表 openedAt 降序
  const upsertDir = tempDir()
  saveLastOpenIssue(upsertDir, { targetId: 't_a', kind: 'task', title: 'A', openedAt: 100 })
  const second = saveLastOpenIssue(upsertDir, { targetId: 't_b', kind: 'task', title: 'B', openedAt: 200 })
  assert.deepEqual(second.map((item) => item.targetId), ['t_b', 't_a'], '列表按 openedAt 降序')
  const again = saveLastOpenIssue(upsertDir, { targetId: 't_a', kind: 'task', title: 'A2', openedAt: 300 })
  assert.equal(again.length, 2, '同 targetId upsert 不新增条目')
  assert.deepEqual(again[0], { targetId: 't_a', kind: 'task', title: 'A2', openedAt: 300 }, 'upsert 覆盖最新标题与时间')
  assert.deepEqual(again[1].title, 'B', '其余条目不受影响')

  // 同毫秒 upsert：新记录在合并序列首位，openedAt 相等时新快照获胜（改名后的标题不丢）
  const tieDir = tempDir()
  saveLastOpenIssue(tieDir, { targetId: 't_tie', kind: 'task', title: '旧标题', openedAt: 1700000003000 })
  const tieSaved = saveLastOpenIssue(tieDir, { targetId: 't_tie', kind: 'task', title: '新标题', openedAt: 1700000003000 })
  assert.deepEqual(tieSaved, [{ targetId: 't_tie', kind: 'task', title: '新标题', openedAt: 1700000003000 }], '同毫秒 upsert 新快照覆盖旧快照')
  assert.deepEqual(loadLastOpenIssue(tieDir), tieSaved, '同毫秒覆盖后读回一致')
  // 同毫秒第 6 条新目标进入最近 5 条：排首位，最末位（最早入列）被截掉
  const tieCapDir = tempDir()
  let tieCapped = null
  for (let i = 1; i <= LAST_OPEN_ISSUE_MAX_RECORDS; i++) {
    tieCapped = saveLastOpenIssue(tieCapDir, { targetId: `t_tie_${i}`, kind: 'task', title: `Tie${i}`, openedAt: 1700000004000 })
  }
  assert.equal(tieCapped.length, LAST_OPEN_ISSUE_MAX_RECORDS, '同毫秒前 5 条全保留')
  const tieSixth = saveLastOpenIssue(tieCapDir, { targetId: 't_tie_6', kind: 'task', title: 'Tie6', openedAt: 1700000004000 })
  assert.deepEqual(tieSixth.map((item) => item.targetId), ['t_tie_6', 't_tie_5', 't_tie_4', 't_tie_3', 't_tie_2'], '同毫秒第 6 条进首位、最早入列的 t_tie_1 被截掉')
  assert.deepEqual(loadLastOpenIssue(tieCapDir), tieSixth, '同毫秒截断后读回一致')
  // 盘上已有更新快照时旧写入不覆盖、不重排：五条同毫秒 [B,D,E,F,A]，写入更旧的 A@100 后列表与文件字节都不变，
  // 随后 G@200 仍淘汰最先入列的 A（修复前 A 会借同毫秒平局顶到最前，改由 F 被淘汰）
  const staleDir = tempDir()
  const staleIds = ['B', 'D', 'E', 'F', 'A']
  fs.writeFileSync(
    lastOpenIssueFile(staleDir),
    JSON.stringify({ version: 2, records: staleIds.map((id) => ({ targetId: `t_${id}`, kind: 'task', title: id, openedAt: 200 })) }),
    'utf8'
  )
  const beforeStale = loadLastOpenIssue(staleDir)
  assert.deepEqual(beforeStale.map((item) => item.targetId), staleIds.map((id) => `t_${id}`), '预置五条同毫秒记录按入列顺序读回')
  const staleBytes = fs.readFileSync(lastOpenIssueFile(staleDir), 'utf8')
  const staleSaved = saveLastOpenIssue(staleDir, { targetId: 't_A', kind: 'task', title: 'A-stale', openedAt: 100 })
  assert.deepEqual(staleSaved, beforeStale, '更旧的同 ID 写入返回盘上现有列表，不覆盖新快照')
  assert.equal(fs.readFileSync(lastOpenIssueFile(staleDir), 'utf8'), staleBytes, '更旧的写入不落盘')
  const afterStale = saveLastOpenIssue(staleDir, { targetId: 't_G', kind: 'task', title: 'G', openedAt: 200 })
  assert.deepEqual(afterStale.map((item) => item.targetId), ['t_G', 't_B', 't_D', 't_E', 't_F'], '下次同毫秒写入仍淘汰最先入列的 A')

  // 上限截断：超过 LAST_OPEN_ISSUE_MAX_RECORDS 条时最旧的被截掉
  const capDir = tempDir()
  let capped = null
  for (let i = 1; i <= LAST_OPEN_ISSUE_MAX_RECORDS + 2; i++) {
    capped = saveLastOpenIssue(capDir, { targetId: `t_cap_${i}`, kind: 'task', title: `T${i}`, openedAt: 1000 + i })
  }
  assert.equal(capped.length, LAST_OPEN_ISSUE_MAX_RECORDS, `列表截断至上限 ${LAST_OPEN_ISSUE_MAX_RECORDS} 条`)
  assert.equal(capped[0].targetId, `t_cap_${LAST_OPEN_ISSUE_MAX_RECORDS + 2}`, '最新条目在最前')
  assert.equal(capped.some((item) => item.targetId === 't_cap_1'), false, '最旧条目被截掉')
  assert.deepEqual(loadLastOpenIssue(capDir), capped, '截断后读回一致')

  // 删除单条：摘除后列表更新；删空后物理删除文件返回 null；删不存在目标幂等
  const removeDir = tempDir()
  saveLastOpenIssue(removeDir, { targetId: 't_r1', kind: 'task', title: 'R1', openedAt: 100 })
  saveLastOpenIssue(removeDir, { targetId: 't_r2', kind: 'task', title: 'R2', openedAt: 200 })
  const afterRemove = removeLastOpenIssue(removeDir, 't_r1')
  assert.deepEqual(afterRemove, [{ targetId: 't_r2', kind: 'task', title: 'R2', openedAt: 200 }], '摘除单条后返回剩余列表')
  assert.deepEqual(loadLastOpenIssue(removeDir), afterRemove, '摘除后读回一致')
  assert.deepEqual(removeLastOpenIssue(removeDir, 't_nonexistent'), afterRemove, '删除不存在目标幂等返回当前列表')
  const afterLastRemove = removeLastOpenIssue(removeDir, 't_r2')
  assert.equal(afterLastRemove, null, '删空后返回 null')
  assert.equal(fs.existsSync(lastOpenIssueFile(removeDir)), false, '删空后物理删除文件')
  assert.equal(removeLastOpenIssue(tempDir(), 't_x'), null, '空目录删除幂等返回 null')

  const meetingDir = tempDir()
  const fixedNow = 1700000009999
  const savedMeeting = saveLastOpenIssue(meetingDir, {
    targetId: 'meeting:mtg_1',
    kind: 'meeting',
    taskId: 't_container',
    meetingId: 'mtg_1',
    title: '架构对齐会',
    workdir: '   '
  }, fixedNow)
  assert.deepEqual(savedMeeting, [{
    targetId: 'meeting:mtg_1',
    kind: 'meeting',
    taskId: 't_container',
    meetingId: 'mtg_1',
    title: '架构对齐会',
    openedAt: fixedNow
  }])
  assert.deepEqual(loadLastOpenIssue(meetingDir), savedMeeting, 'meeting 记录写入与读回幂等')

  // 旧版单条格式兼容读取（迁移是惰性的：读取零写盘，下次写入才改写为 v2）
  const legacyDir = tempDir()
  const legacyRecord = { targetId: 't_legacy', kind: 'task', title: '旧格式记录', openedAt: 1699999999000 }
  const legacyRaw = JSON.stringify(legacyRecord)
  fs.writeFileSync(lastOpenIssueFile(legacyDir), legacyRaw, 'utf8')
  assert.deepEqual(loadLastOpenIssue(legacyDir), [legacyRecord], '旧版单条记录按单元素列表读取')
  assert.equal(fs.readFileSync(lastOpenIssueFile(legacyDir), 'utf8'), legacyRaw, '读取不做物理迁移：文件字节仍是旧格式')
  const legacySaved = saveLastOpenIssue(legacyDir, { targetId: 't_legacy_2', kind: 'task', title: '触发改写', openedAt: 1699999999500 })
  const legacyOnDisk = JSON.parse(fs.readFileSync(lastOpenIssueFile(legacyDir), 'utf8'))
  assert.equal(legacyOnDisk.version, 2, '下次写入后文件改写为 v2 列表格式')
  assert.deepEqual(legacyOnDisk.records, legacySaved, 'v2 records 与写入返回列表一致')
  assert.deepEqual(legacyOnDisk.records.map((item) => item.targetId), ['t_legacy_2', 't_legacy'], '改写后旧记录仍在列表中，新记录按时间戳排首位')

  // BOM 兼容
  const bomDir = tempDir()
  const bomRecord = { targetId: 't_bom', kind: 'task', title: 'BOM 记录', openedAt: 1700000001000 }
  fs.writeFileSync(lastOpenIssueFile(bomDir), `\uFEFF${JSON.stringify(bomRecord)}`, 'utf8')
  assert.deepEqual(loadLastOpenIssue(bomDir), [bomRecord], 'UTF-8 BOM 文件可正常读取')

  // 坏 JSON / 非法字段读回 null
  const corruptDir = tempDir()
  for (const payload of [
    '{ broken json',
    JSON.stringify({ targetId: 't_1', kind: 'goal', title: '非法 kind', openedAt: 100 }),
    JSON.stringify({ targetId: 'meeting:m1', kind: 'meeting', title: '缺 meetingId', openedAt: 100 }),
    JSON.stringify({ targetId: 't_1', kind: 'task', title: '缺 openedAt' }),
    JSON.stringify({ targetId: '', kind: 'task', title: '空 targetId', openedAt: 100 })
  ]) {
    fs.writeFileSync(lastOpenIssueFile(corruptDir), payload, 'utf8')
    assert.equal(loadLastOpenIssue(corruptDir), null, `非法落盘内容应读回 null: ${payload}`)
  }

  // v2 列表格式：合法条目保留、非法条目丢弃
  const mixedDir = tempDir()
  const mixedRecord = { targetId: 't_ok', kind: 'task', title: '合法条目', openedAt: 1700000002000 }
  fs.writeFileSync(lastOpenIssueFile(mixedDir), JSON.stringify({ version: 2, records: [mixedRecord, { targetId: '', kind: 'task', title: '非法' }, 'garbage'] }), 'utf8')
  assert.deepEqual(loadLastOpenIssue(mixedDir), [mixedRecord], 'v2 列表内非法条目丢弃、合法条目保留')

  // 未知版本对象不得回退旧单条解析：带 version/records 容器字段但非合法 v2 一律 null
  const versionGuardDir = tempDir()
  const versionGuardRecord = { targetId: 't_v3', kind: 'task', title: '合法记录', openedAt: 1700000002500 }
  const versionGuardPayloads = [
    ['version:3 容器', JSON.stringify({ version: 3, records: [versionGuardRecord] })],
    ['records 非数组', JSON.stringify({ version: 2, records: false })],
    ['合法单条字段混入 version+records', JSON.stringify({ ...versionGuardRecord, version: 3, records: [versionGuardRecord] })],
    ['合法单条字段只带 version', JSON.stringify({ ...versionGuardRecord, version: 1 })],
    ['合法单条字段只带 records', JSON.stringify({ ...versionGuardRecord, records: [] })]
  ]
  for (const [label, payload] of versionGuardPayloads) {
    fs.writeFileSync(lastOpenIssueFile(versionGuardDir), payload, 'utf8')
    assert.equal(loadLastOpenIssue(versionGuardDir), null, `未知版本容器应读回 null: ${label}`)
  }
  fs.writeFileSync(lastOpenIssueFile(versionGuardDir), JSON.stringify(versionGuardRecord), 'utf8')
  assert.deepEqual(loadLastOpenIssue(versionGuardDir), [versionGuardRecord], '不带容器字段的纯旧单条对象仍读回 [record]')

  // 非法输入调用 saveLastOpenIssue 不写盘
  const invalidSaveDir = tempDir()
  assert.equal(saveLastOpenIssue(invalidSaveDir, { targetId: 'meeting:m1', kind: 'meeting', title: '缺 meetingId' }, 100), null)
  assert.equal(saveLastOpenIssue(invalidSaveDir, { targetId: 't1', kind: 'task', title: '   ' }, 100), null)
  assert.equal(saveLastOpenIssue(invalidSaveDir, { targetId: 't1', kind: 'task', title: 'ok' }, 0), null)
  assert.equal(fs.existsSync(lastOpenIssueFile(invalidSaveDir)), false, '非法输入不得写盘')

  // clearLastOpenIssue 正常删除与 ENOENT 幂等
  assert.equal(clearLastOpenIssue(taskDir), true, '删除已存在记录返回 true')
  assert.equal(fs.existsSync(lastOpenIssueFile(taskDir)), false, '记录文件已被物理删除')
  assert.equal(loadLastOpenIssue(taskDir), null, '删除后读回 null')
  assert.equal(clearLastOpenIssue(emptyDir), true, '不存在文件清理幂等返回 true')

  // 读盘失败注入（跨平台）：目标路径建为目录 → readFileSync 抛 EISDIR；
  // save 必须中止写入（不落盘、不把读不到的历史当空列表覆盖），remove 返回 null，load 返回 null
  const eisdirDir = tempDir()
  fs.mkdirSync(lastOpenIssueFile(eisdirDir))
  assert.equal(saveLastOpenIssue(eisdirDir, { targetId: 't_eisdir', kind: 'task', title: '不应落盘', openedAt: 100 }), null, '读盘失败时 save 返回 null')
  assert.equal(fs.statSync(lastOpenIssueFile(eisdirDir)).isDirectory(), true, 'save 未破坏注入的目录（未写盘）')
  assert.equal(removeLastOpenIssue(eisdirDir, 't_eisdir'), null, '读盘失败时 remove 返回 null')
  assert.equal(fs.statSync(lastOpenIssueFile(eisdirDir)).isDirectory(), true, 'remove 未破坏注入的目录')
  assert.equal(loadLastOpenIssue(eisdirDir), null, '读盘失败时 load 返回 null')

  // 读盘失败注入（真实历史 + 目录可写）：EISDIR 用例里目标本身是目录、替换注定失败，证明不了「写入被跳过」；
  // 这里预置真实历史后让预读抛错，写入条件完全可用——save/remove 必须中止，原字节一字不变。
  // 无错误码的读异常同样按读盘失败处理，不能落进 corrupt 后把历史当空列表覆盖。
  const faultDir = tempDir()
  saveLastOpenIssue(faultDir, { targetId: 't_keep_1', kind: 'task', title: '历史一', openedAt: 1700000010000 })
  saveLastOpenIssue(faultDir, { targetId: 't_keep_2', kind: 'task', title: '历史二', openedAt: 1700000010100 })
  const historyBytes = fs.readFileSync(lastOpenIssueFile(faultDir), 'utf8')
  for (const [label, injected] of [['EACCES', 'EACCES'], ['EBUSY', 'EBUSY'], ['无错误码', true]]) {
    globalThis.__lastOpenFailRead = injected
    try {
      assert.equal(loadLastOpenIssue(faultDir), null, `${label}：load 静默返回 null`)
      assert.equal(saveLastOpenIssue(faultDir, { targetId: 't_new', kind: 'task', title: '不该写入', openedAt: 1700000010200 }), null, `${label}：save 中止并返回 null`)
      assert.equal(removeLastOpenIssue(faultDir, 't_keep_1'), null, `${label}：remove 中止并返回 null`)
    } finally {
      globalThis.__lastOpenFailRead = undefined
    }
    assert.equal(fs.readFileSync(lastOpenIssueFile(faultDir), 'utf8'), historyBytes, `${label}：注入期间零写入，原文件字节一字不变`)
  }
  assert.deepEqual(loadLastOpenIssue(faultDir).map((item) => item.targetId), ['t_keep_2', 't_keep_1'], '解除注入后历史完整可读')

  // 不可写父目录 / 不可删除目标：静默返回 null / false，绝不抛异常
  const parentBase = tempDir()
  const blockedParent = path.join(parentBase, 'blocked')
  if (process.platform === 'win32') {
    fs.writeFileSync(blockedParent, 'occupied-by-file', 'utf8')
  } else {
    fs.mkdirSync(blockedParent)
    fs.chmodSync(blockedParent, 0o500)
  }
  try {
    assert.doesNotThrow(() => {
      assert.equal(saveLastOpenIssue(blockedParent, { targetId: 't1', kind: 'task', title: 'blocked' }, 100), null)
      assert.equal(loadLastOpenIssue(blockedParent), null)
    })
  } finally {
    if (process.platform !== 'win32') {
      try { fs.chmodSync(blockedParent, 0o700) } catch { /* ignore */ }
    }
  }

  // 写失败注入（仅 POSIX）：目录只读 → 原子写 / unlink 必失败；save 与 remove 必须保住原文件字节
  if (process.platform !== 'win32') {
    const roTwoDir = tempDir()
    const roOneDir = tempDir()
    const roRecord1 = { targetId: 't_ro_1', kind: 'task', title: '只读一', openedAt: 1700000005000 }
    const roRecord2 = { targetId: 't_ro_2', kind: 'task', title: '只读二', openedAt: 1700000005100 }
    fs.writeFileSync(lastOpenIssueFile(roTwoDir), JSON.stringify({ version: 2, records: [roRecord2, roRecord1] }), 'utf8')
    fs.writeFileSync(lastOpenIssueFile(roOneDir), JSON.stringify({ version: 2, records: [roRecord1] }), 'utf8')
    const roTwoBytes = fs.readFileSync(lastOpenIssueFile(roTwoDir), 'utf8')
    fs.chmodSync(roTwoDir, 0o500)
    fs.chmodSync(roOneDir, 0o500)
    try {
      assert.equal(saveLastOpenIssue(roTwoDir, { targetId: 't_ro_new', kind: 'task', title: '不应写入', openedAt: 1700000005200 }), null, '只读目录 save 返回 null')
      assert.equal(fs.readFileSync(lastOpenIssueFile(roTwoDir), 'utf8'), roTwoBytes, 'save 写失败后原文件字节不变')
      assert.deepEqual(removeLastOpenIssue(roTwoDir, 't_ro_1'), [roRecord2, roRecord1], '写失败时 remove 返回删除前的现有列表（列表未变）')
      assert.equal(fs.readFileSync(lastOpenIssueFile(roTwoDir), 'utf8'), roTwoBytes, 'remove 写失败后原文件字节不变')
      assert.deepEqual(removeLastOpenIssue(roOneDir, 't_ro_1'), [roRecord1], '只剩一条时删除：unlink 失败返回删除前的单条列表')
      assert.equal(fs.existsSync(lastOpenIssueFile(roOneDir)), true, 'unlink 失败后文件仍在')
    } finally {
      for (const dir of [roTwoDir, roOneDir]) {
        try { fs.chmodSync(dir, 0o700) } catch { /* ignore */ }
      }
    }
  }

  const clearFailDir = tempDir()
  if (process.platform === 'win32') {
    // Win32 下将目标路径建为目录，unlinkSync 必报 EPERM（非 ENOENT）
    fs.mkdirSync(lastOpenIssueFile(clearFailDir))
  } else {
    fs.writeFileSync(lastOpenIssueFile(clearFailDir), JSON.stringify(bomRecord), 'utf8')
    fs.chmodSync(clearFailDir, 0o500)
  }
  try {
    assert.doesNotThrow(() => {
      assert.equal(clearLastOpenIssue(clearFailDir), false, '非 ENOENT 删除失败返回 false 且不抛异常')
      // load 读回的是新数组，POSIX 下不能用引用相等比较
      if (process.platform === 'win32') {
        assert.equal(loadLastOpenIssue(clearFailDir), null, '读盘失败（EISDIR）load 返回 null')
      } else {
        assert.deepEqual(loadLastOpenIssue(clearFailDir), [bomRecord], '目录只读不影响读文件：load 读回原记录')
      }
    })
  } finally {
    if (process.platform !== 'win32') {
      try { fs.chmodSync(clearFailDir, 0o700) } catch { /* ignore */ }
    }
  }

  console.log('[2] parseLastOpenIssueInput：白名单 / 边界值 / 非法入参拒收')
  const parsedTask = parseLastOpenIssueInput({
    targetId: '  t_1  ',
    kind: 'task',
    taskId: '   ',
    issueId: '  iss_1  ',
    issueIdentifier: '',
    meetingId: '   ',
    title: '  标题  ',
    workdir: '   ',
    openedAt: 1700000000555.9
  })
  assert.deepEqual(parsedTask, {
    targetId: 't_1',
    kind: 'task',
    issueId: 'iss_1',
    title: '标题',
    openedAt: 1700000000555
  })
  assert.equal('taskId' in parsedTask, false, '空白 taskId 应归一为 undefined（不留键）')
  assert.equal('workdir' in parsedTask, false, '空工作区应允许通过并归一为 undefined')

  const parsedMeeting = parseLastOpenIssueInput({
    targetId: 'meeting:m_2',
    kind: 'meeting',
    meetingId: '  m_2 ',
    title: '团队会议',
    workdir: ''
  })
  assert.deepEqual(parsedMeeting, {
    targetId: 'meeting:m_2',
    kind: 'meeting',
    meetingId: 'm_2',
    title: '团队会议'
  })

  // 恰好等于长度上限应通过
  const atLimit = parseLastOpenIssueInput({
    targetId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS),
    kind: 'task',
    taskId: 'b'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS),
    issueId: 'c'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS),
    issueIdentifier: 'd'.repeat(LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS),
    title: 'e'.repeat(LAST_OPEN_ISSUE_MAX_TITLE_CHARS),
    workdir: 'f'.repeat(LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)
  })
  assert.equal(atLimit.targetId.length, LAST_OPEN_ISSUE_MAX_ID_CHARS)
  assert.equal(atLimit.workdir.length, LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)

  // removeTargetId 删除分支：只允许单字段、trim 后非空
  const parsedRemove = parseLastOpenIssueInput({ removeTargetId: '  t_remove ' })
  assert.deepEqual(parsedRemove, { removeTargetId: 't_remove' }, 'removeTargetId 分支 trim 后返回')

  const invalidInputs = [
    ['null', null],
    ['array', []],
    ['string', 'task'],
    ['未知字段', { targetId: 't1', kind: 'task', title: 'ok', extra: true }],
    ['removeTargetId 混入记录字段', { removeTargetId: 't1', targetId: 't1', kind: 'task', title: 'ok' }],
    ['removeTargetId 纯空白', { removeTargetId: '   ' }],
    ['removeTargetId 非字符串', { removeTargetId: 123 }],
    ['removeTargetId 超长', { removeTargetId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1) }],
    ['非法 kind', { targetId: 't1', kind: 'goal', title: 'ok' }],
    ['缺失 kind', { targetId: 't1', title: 'ok' }],
    ['meeting 缺 meetingId', { targetId: 'meeting:m1', kind: 'meeting', title: 'ok' }],
    ['meeting 空 meetingId', { targetId: 'meeting:m1', kind: 'meeting', meetingId: '   ', title: 'ok' }],
    ['meeting targetId 与 meetingId 不一致', { targetId: 'meeting:other', kind: 'meeting', meetingId: 'm1', title: 'ok' }],
    ['task 使用 meeting: 前缀', { targetId: 'meeting:m1', kind: 'task', title: 'ok' }],
    ['空 targetId', { targetId: '', kind: 'task', title: 'ok' }],
    ['纯空白 targetId', { targetId: '   ', kind: 'task', title: 'ok' }],
    ['空 title', { targetId: 't1', kind: 'task', title: '' }],
    ['纯空白 title', { targetId: 't1', kind: 'task', title: '  \t ' }],
    ['targetId 超长', { targetId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1), kind: 'task', title: 'ok' }],
    ['title 超长', { targetId: 't1', kind: 'task', title: 'a'.repeat(LAST_OPEN_ISSUE_MAX_TITLE_CHARS + 1) }],
    ['taskId 超长', { targetId: 't1', kind: 'task', taskId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1), title: 'ok' }],
    ['issueId 超长', { targetId: 't1', kind: 'task', issueId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1), title: 'ok' }],
    ['meetingId 超长', { targetId: 't1', kind: 'meeting', meetingId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1), title: 'ok' }],
    ['issueIdentifier 超长', { targetId: 't1', kind: 'task', issueIdentifier: 'a'.repeat(LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS + 1), title: 'ok' }],
    ['workdir 超长', { targetId: 't1', kind: 'task', workdir: 'a'.repeat(LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS + 1), title: 'ok' }],
    ['非字符串 workdir', { targetId: 't1', kind: 'task', title: 'ok', workdir: 123 }],
    ['非字符串 taskId', { targetId: 't1', kind: 'task', title: 'ok', taskId: null }],
    ['openedAt = 0', { targetId: 't1', kind: 'task', title: 'ok', openedAt: 0 }],
    ['openedAt = -1', { targetId: 't1', kind: 'task', title: 'ok', openedAt: -1 }],
    ['openedAt = 0.5 (trunc 后 <= 0)', { targetId: 't1', kind: 'task', title: 'ok', openedAt: 0.5 }],
    ['openedAt = NaN', { targetId: 't1', kind: 'task', title: 'ok', openedAt: Number.NaN }],
    ['openedAt = Infinity', { targetId: 't1', kind: 'task', title: 'ok', openedAt: Number.POSITIVE_INFINITY }],
    ['openedAt = 字符串', { targetId: 't1', kind: 'task', title: 'ok', openedAt: '1700000000000' }]
  ]
  for (const [label, payload] of invalidInputs) {
    assert.throws(() => parseLastOpenIssueInput(payload), `${label} 应被拒收`)
  }

  console.log('[3] 端到端模拟 registerIssueIpc：set -> get -> 多条 upsert -> removeTargetId 删除 -> 重启读回 -> 非法拒收保底 -> clear -> get')
  const ipcHandlers = new Map()
  const fallbackDir = tempDir('agentdeck-last-open-fallback-')
  const injectedDir = tempDir('agentdeck-last-open-injected-')
  globalThis.__lastOpenIpcHandlers = ipcHandlers
  globalThis.__lastOpenGetPathCalls = []
  globalThis.__lastOpenFallbackDir = fallbackDir

  const fakeCtx = {
    userDataDir: injectedDir,
    getWindow: () => null,
    issueStore: { list: () => [], get: () => undefined },
    store: { get: () => undefined, list: () => [] }
  }
  issuesIpc.registerIssueIpc(fakeCtx)

  const getLastOpen = ipcHandlers.get('issues:last-open-get')
  const setLastOpen = ipcHandlers.get('issues:last-open-set')
  const clearLastOpen = ipcHandlers.get('issues:last-open-clear')
  assert.equal(typeof getLastOpen, 'function', '已注册 issues:last-open-get')
  assert.equal(typeof setLastOpen, 'function', '已注册 issues:last-open-set')
  assert.equal(typeof clearLastOpen, 'function', '已注册 issues:last-open-clear')

  assert.equal(getLastOpen(null), null, '初始 get 返回 null')
  const setResult = setLastOpen(null, {
    targetId: 't_e2e_1',
    kind: 'task',
    taskId: 't_e2e_1',
    issueId: 'iss_e2e_1',
    issueIdentifier: 'ISS-99',
    title: '端到端 Issue',
    workdir: 'D:/workspace/proj'
  })
  assert.ok(Array.isArray(setResult) && setResult.length === 1 && setResult[0].targetId === 't_e2e_1' && typeof setResult[0].openedAt === 'number' && setResult[0].openedAt > 0, 'set 返回单元素列表')
  assert.deepEqual(getLastOpen(null), setResult, 'set 后立即 get 读回一致')

  // 多条 upsert：第二条更新 → 列表降序；removeTargetId 删除单条与幂等
  const setResult2 = setLastOpen(null, { targetId: 't_e2e_2', kind: 'task', title: '端到端 Issue 2', openedAt: setResult[0].openedAt + 1000 })
  assert.deepEqual(setResult2.map((item) => item.targetId), ['t_e2e_2', 't_e2e_1'], '多条列表按 openedAt 降序')
  assert.deepEqual(getLastOpen(null), setResult2, '多条 upsert 后 get 读回一致')
  const afterE2ERemove = setLastOpen(null, { removeTargetId: 't_e2e_1' })
  assert.deepEqual(afterE2ERemove, [{ targetId: 't_e2e_2', kind: 'task', title: '端到端 Issue 2', openedAt: setResult[0].openedAt + 1000 }], 'removeTargetId 摘除单条')
  assert.deepEqual(getLastOpen(null), afterE2ERemove, '删除后 get 读回一致')
  assert.deepEqual(setLastOpen(null, { removeTargetId: 't_nonexistent' }), afterE2ERemove, '删除不存在目标幂等')
  // 非法 removeTargetId 抛错且不动列表
  assert.throws(() => setLastOpen(null, { removeTargetId: '   ' }))
  assert.deepEqual(getLastOpen(null), afterE2ERemove, '非法 removeTargetId 拒收后不污染列表')

  // 模拟进程重启后重新注册 IPC 并从磁盘读取
  const restartHandlers = new Map()
  globalThis.__lastOpenIpcHandlers = restartHandlers
  issuesIpc.registerIssueIpc({ ...fakeCtx })
  assert.deepEqual(restartHandlers.get('issues:last-open-get')(null), afterE2ERemove, '重启后 get 仍可可靠读回')

  // 非法 set 抛错且不破坏已持久化记录
  assert.throws(() => restartHandlers.get('issues:last-open-set')(null, { targetId: 't', kind: 'meeting', title: '缺 id' }))
  assert.deepEqual(restartHandlers.get('issues:last-open-get')(null), afterE2ERemove, '非法入参拒收后不污染原记录')

  // 清理闭环
  assert.deepEqual(restartHandlers.get('issues:last-open-clear')(null), { ok: true })
  assert.equal(restartHandlers.get('issues:last-open-get')(null), null, 'clear 后 get 返回 null')
  assert.deepEqual(restartHandlers.get('issues:last-open-clear')(null), { ok: true }, '重复 clear 幂等')
  assert.equal(globalThis.__lastOpenGetPathCalls.length, 0, '注入 ctx.userDataDir 时不调用 app.getPath')

  // 验证未注入 userDataDir 时回退 app.getPath('userData')
  const fallbackHandlers = new Map()
  globalThis.__lastOpenIpcHandlers = fallbackHandlers
  issuesIpc.registerIssueIpc({
    getWindow: () => null,
    issueStore: { list: () => [], get: () => undefined },
    store: { get: () => undefined, list: () => [] }
  })
  const fallbackRecord = fallbackHandlers.get('issues:last-open-set')(null, {
    targetId: 'meeting:m_fb',
    kind: 'meeting',
    meetingId: 'm_fb',
    title: 'Fallback 目录测试',
    workdir: ''
  })
  assert.equal(globalThis.__lastOpenGetPathCalls.includes('userData'), true, '缺省 userDataDir 时回退 app.getPath(userData)')
  assert.deepEqual(loadLastOpenIssue(fallbackDir), fallbackRecord)
  assert.deepEqual(fallbackHandlers.get('issues:last-open-clear')(null), { ok: true })
  assert.equal(fallbackHandlers.get('issues:last-open-get')(null), null)

  // 共享归一化与主进程读写严格一致：拒绝超长 ID、openedAt=0.5 与 kind/targetId 错配
  assert.equal(saveLastOpenIssue(injectedDir, { targetId: 'a'.repeat(LAST_OPEN_ISSUE_MAX_ID_CHARS + 1), kind: 'task', title: 'ok' }), null, '超长 targetId 拒写不截断')
  assert.equal(saveLastOpenIssue(injectedDir, { targetId: 't1', kind: 'task', title: 'ok', openedAt: 0.5 }), null, 'openedAt=0.5 截断后为 0 拒写')
  assert.equal(saveLastOpenIssue(injectedDir, { targetId: 'meeting:other', kind: 'meeting', meetingId: 'm1', title: 'ok' }), null, 'meeting targetId 错配拒写')
  assert.equal(saveLastOpenIssue(injectedDir, { targetId: 'meeting:m1', kind: 'task', title: 'ok' }), null, 'task 使用 meeting 前缀拒写')

  console.log('\nLAST OPEN ISSUE SMOKE PASSED')
} finally {
  delete globalThis.__lastOpenIpcHandlers
  delete globalThis.__lastOpenGetPathCalls
  delete globalThis.__lastOpenFallbackDir
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}

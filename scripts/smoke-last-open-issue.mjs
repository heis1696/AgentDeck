// 上次打开的 Issue 持久化 + IPC 入参校验 + registerIssueIpc 端到端冒烟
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

const bundleMod = async (source, name, withElectronStub = false) => {
  const outfile = path.join(bundleDir, `${name}.cjs`)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: withElectronStub ? [] : ['electron'],
    plugins: withElectronStub ? [electronStubPlugin] : [],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

try {
  const [persistence, validation, shared, issuesIpc] = await Promise.all([
    bundleMod('src/main/last-open-issue.ts', 'last-open-issue'),
    bundleMod('src/main/ipc-validation.ts', 'ipc-validation'),
    bundleMod('src/shared/last-open-issue.ts', 'shared-last-open-issue'),
    bundleMod('src/main/ipc/issues.ts', 'ipc-issues', true)
  ])

  const { lastOpenIssueFile, loadLastOpenIssue, saveLastOpenIssue, clearLastOpenIssue } = persistence
  const { parseLastOpenIssueInput } = validation
  const {
    LAST_OPEN_ISSUE_MAX_ID_CHARS,
    LAST_OPEN_ISSUE_MAX_TITLE_CHARS,
    LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS,
    LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS
  } = shared

  console.log('[1] last-open-issue.ts：空目录 / 读写幂等 / 原子写 / BOM / 坏数据 / 清理 / 不可写兜底')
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
  assert.deepEqual(savedTask, {
    targetId: 't_root_1',
    kind: 'task',
    taskId: 't_root_1',
    issueId: 'iss_1',
    issueIdentifier: 'ISS-42',
    title: '修复重启后恢复上次打开的 Issue',
    workdir: 'D:/repo/app',
    openedAt: 1700000000123
  })
  assert.deepEqual(fs.readdirSync(taskDir), ['last-open-issue.json'], '原子写后无 .tmp 残留')
  assert.deepEqual(loadLastOpenIssue(taskDir), savedTask, 'task 记录写入与读回幂等')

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
  assert.deepEqual(savedMeeting, {
    targetId: 'meeting:mtg_1',
    kind: 'meeting',
    taskId: 't_container',
    meetingId: 'mtg_1',
    title: '架构对齐会',
    openedAt: fixedNow
  })
  assert.deepEqual(loadLastOpenIssue(meetingDir), savedMeeting, 'meeting 记录写入与读回幂等')

  // BOM 兼容
  const bomDir = tempDir()
  const bomRecord = { targetId: 't_bom', kind: 'task', title: 'BOM 记录', openedAt: 1700000001000 }
  fs.writeFileSync(lastOpenIssueFile(bomDir), `\uFEFF${JSON.stringify(bomRecord)}`, 'utf8')
  assert.deepEqual(loadLastOpenIssue(bomDir), bomRecord, 'UTF-8 BOM 文件可正常读取')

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
      assert.equal(loadLastOpenIssue(clearFailDir), process.platform === 'win32' ? null : bomRecord)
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

  const invalidInputs = [
    ['null', null],
    ['array', []],
    ['string', 'task'],
    ['未知字段', { targetId: 't1', kind: 'task', title: 'ok', extra: true }],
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

  console.log('[3] 端到端模拟 registerIssueIpc：set -> get -> 重启读回 -> 非法拒收保底 -> clear -> get')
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
  assert.ok(setResult && setResult.targetId === 't_e2e_1' && typeof setResult.openedAt === 'number' && setResult.openedAt > 0)
  assert.deepEqual(getLastOpen(null), setResult, 'set 后立即 get 读回一致')

  // 模拟进程重启后重新注册 IPC 并从磁盘读取
  const restartHandlers = new Map()
  globalThis.__lastOpenIpcHandlers = restartHandlers
  issuesIpc.registerIssueIpc({ ...fakeCtx })
  assert.deepEqual(restartHandlers.get('issues:last-open-get')(null), setResult, '重启后 get 仍可可靠读回')

  // 非法 set 抛错且不破坏已持久化记录
  assert.throws(() => restartHandlers.get('issues:last-open-set')(null, { targetId: 't', kind: 'meeting', title: '缺 id' }))
  assert.deepEqual(restartHandlers.get('issues:last-open-get')(null), setResult, '非法入参拒收后不污染原记录')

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

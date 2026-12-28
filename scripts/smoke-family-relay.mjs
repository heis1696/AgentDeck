// 家族接力专项冒烟（纯本地、不调外部模型 API）：阶段 1 子单 B + 主进程粘合的验收面。
// 覆盖四大块：
//   1. familyId 统一推导与继承（接力/转接/委派子单/脑内会议/Fork 分叉）；
//   2. FamilyNoteStore 全权限矩阵（用户锁、队长改删、队员只读、30 条上限、Fork 拷贝隔离、孤儿回收、
//      跨进程双实例一致性、深层后代/会议家族回收保护）；
//   3. 接力显式收官（MCP 工具动态裁剪+二次强校验、Prompt <relay-conclusion> 解析/防复述/剥离、
//      接力优先忽略收官、followUp 保留 all_done / 清非完工态 / 接力清除、retry 清旧收官、原始总任务坐标注入）；
//   4. 家族备注注入与运行中版本热更新（首条全量注入、只读角色无写工具、followUp/sendTurn 增量、自写不回灌）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-family-relay')
fs.mkdirSync(bundleDir, { recursive: true })
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [family, { FamilyNoteStore, pruneOrphanFamilyNotes }, rc, p, mcpMod, { TaskStore }, { TaskRunner }] = await Promise.all([
  bundle('src/shared/family.ts', 'family.cjs'),
  bundle('src/main/family-notes.ts', 'family-notes.cjs'),
  bundle('src/main/relay-conclusion.ts', 'relay-conclusion.cjs'),
  bundle('src/main/prompts/index.ts', 'prompts.cjs'),
  bundle('src/main/mcp-delegation-server.ts', 'mcp-server.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// 共享备注作者（§6 Runner e2e 复用）
const user = { type: 'user', name: '用户' }

async function waitForStatus(store, taskId, statuses, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(30)
  }
  throw new Error(`timeout waiting for ${taskId} to reach ${statuses.join('/')}, current=${store.get(taskId)?.status}`)
}

async function mcpPost(endpoint, body, tokenOverride) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tokenOverride === null ? {} : { Authorization: `Bearer ${tokenOverride ?? endpoint.token}` }) },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
}

async function mcpListDefs(endpoint, id = 1) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/list' })
  return res.json?.result?.tools ?? []
}

async function mcpList(endpoint, id = 1) {
  return (await mcpListDefs(endpoint, id)).map((t) => t.name)
}

async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

// 基础快照（满足 buildToolDefinitions / executeToolCall 的全部读取点）
const baseSnapshot = (overrides = {}) => ({
  taskId: 't', title: 'T', roleKind: 'leader', workspaceKind: 'main-workspace', workdir: '',
  subordinates: [], consultPeers: [], remainingRounds: 3, currentDepth: 0, maxDepth: 3,
  spawnsSuspended: false, canConsult: false, canInvestigate: false, canHandoff: true,
  ...overrides
})
const minimalBinding = (taskId, snapshotOverrides, extra = {}) => ({
  taskId,
  runId: 'run_' + taskId,
  isActive: () => true,
  getInstructions: () => '',
  getContextSnapshot: () => baseSnapshot({ taskId, ...snapshotOverrides }),
  ...extra
})

// ================= 1. familyId 统一推导与继承 =================
console.log('1. familyId 统一推导与继承：')
{
  const first = { id: 't1', issueId: 'iss_F' }
  const relay2 = { id: 't2', continuesFrom: 't1' }
  const relay3 = { id: 't3', continuesFrom: 't2' }
  const transferred = { id: 't4', continuesFrom: 't3', transfer: { fromAgentName: 'A', toAgentName: 'B', fromBackend: 'claude', toBackend: 'codex', reason: '换队长' } }
  const child = { id: 'c1', parentTaskId: 't4' }
  const grand = { id: 'g1', parentTaskId: 'c1' }
  const councilMember = { id: 'm1', meetingId: 'mt_9' }
  const fork = { id: 'fk1', issueId: 'iss_FORK' }
  const orphan = { id: 'bare' }
  const pinned = { id: 'p1', familyId: 'iss_Z', issueId: 'iss_F' }
  const byId = family.buildTaskLookup([first, relay2, relay3, transferred, child, grand, councilMember, fork, orphan, pinned])
  const meetings = new Map([['mt_9', { id: 'mt_9', issueId: 'iss_F' }]])
  check(family.resolveFamilyId(first, byId, meetings) === 'iss_F', '首棒：familyId = 根 Issue')
  check(family.resolveFamilyId(relay2, byId, meetings) === 'iss_F', '接力第 2 棒：沿 continuesFrom 继承')
  check(family.resolveFamilyId(relay3, byId, meetings) === 'iss_F', '接力第 3 棒：跨多棒回溯同族')
  check(family.resolveFamilyId(transferred, byId, meetings) === 'iss_F', '跨队长转接：同 Issue 同族')
  check(family.resolveFamilyId(child, byId, meetings) === 'iss_F', '委派子单：沿 parentTaskId 继承')
  check(family.resolveFamilyId(grand, byId, meetings) === 'iss_F', '二层委派子单：逐级回溯同族')
  check(family.resolveFamilyId(councilMember, byId, meetings) === 'iss_F', '脑内会议成员：经 meetingId 归族到关联 Issue')
  check(family.resolveFamilyId(fork, byId, meetings) === 'iss_FORK', 'Fork：独立新 Issue = 新家族')
  check(family.resolveFamilyId(orphan, byId, meetings) === 'iss_bare', '无 Issue 兜底：iss_<taskId>')
  check(family.resolveFamilyId(pinned, byId, meetings) === 'iss_Z', '显式 familyId 短路优先')
  const ids = family.collectFamilyTaskIds(relay3, [first, relay2, relay3, transferred, child, grand, councilMember, fork], meetings)
  check(['t1', 't2', 't3', 't4', 'c1', 'g1', 'm1'].every((id) => ids.includes(id)) && !ids.includes('fk1'),
    'collectFamilyTaskIds：接力/转接/子单/会议全收，Fork 不入族')
}

// ================= 2. FamilyNoteStore 全权限矩阵 =================
console.log('2. FamilyNoteStore 全权限矩阵：')
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-notes-'))
  const notes = new FamilyNoteStore(dir)
  const user = { type: 'user', name: '用户' }
  const leader = { type: 'leader', name: 'Boss', taskId: 'tL', issueId: 'iss_F', stageLabel: '第 2 棒' }
  const worker = { type: 'worker', name: 'W1', taskId: 'tW' }

  const n1 = notes.add('fam_1', '用户契约：API 只走 v2', user)
  check(n1.ok && n1.note?.locked === true && n1.snapshot?.version === 1, '用户新增：默认锁定 + 版本递增')
  const n2 = notes.add('fam_1', '接口发现：/v2/enroll 需带租户头', leader)
  check(n2.ok && n2.note?.locked === undefined && n2.note?.authorType === 'leader' && n2.note?.stageLabel === '第 2 棒', '队长新增：不锁定且作者元信息齐')
  check(notes.snapshot('fam_1').version === 2 && notes.snapshot('fam_1').notes.length === 2, '快照版本与条数一致')

  const updLocked = notes.update('fam_1', n1.note.id, '队长想改用户契约', leader)
  check(!updLocked.ok && updLocked.code === 'locked', '队长改用户锁定条目：拒绝（locked）')
  const delLocked = notes.remove('fam_1', n1.note.id, leader)
  check(!delLocked.ok && delLocked.code === 'locked', '队长删用户锁定条目：拒绝（locked）')
  const updOwn = notes.update('fam_1', n2.note.id, '接口发现：/v2/enroll 需带租户头（已复核）', leader)
  check(updOwn.ok && updOwn.note?.content.includes('已复核') && updOwn.note?.updatedBy === 'Boss', '队长改自己非锁条目：成功 + updatedBy 留痕')
  const delOwn = notes.remove('fam_1', n2.note.id, leader)
  check(delOwn.ok && notes.snapshot('fam_1').notes.length === 1, '队长删自己非锁条目：成功')

  const wAdd = notes.add('fam_1', '子单发现：构建脚本必须用 pnpm', worker)
  check(!wAdd.ok && wAdd.code === 'forbidden', '队员追加：拒绝（forbidden）')
  const wUpd = notes.update('fam_1', n1.note.id, '队员想改', worker)
  check(!wUpd.ok && wUpd.code === 'forbidden', '队员修改：拒绝（forbidden）')
  const wDel = notes.remove('fam_1', n1.note.id, worker)
  check(!wDel.ok && wDel.code === 'forbidden', '队员删除：拒绝（forbidden）')

  const unlock = notes.toggleLock('fam_1', n1.note.id, false, user)
  check(unlock.ok && unlock.note?.locked === undefined, '用户解锁：成功')
  const updAfterUnlock = notes.update('fam_1', n1.note.id, '用户契约：API 只走 v2（用户允许修订）', leader)
  check(updAfterUnlock.ok, '解锁后队长可修改')
  const lockAgain = notes.toggleLock('fam_1', n1.note.id, true, leader)
  check(!lockAgain.ok && lockAgain.code === 'forbidden', '锁定/解锁仅用户可调（队长 forbidden）')

  // 单条字数上限与超长硬拒写（绝不静默截断）
  check(family.FAMILY_NOTE_MAX_CHARS === 2000 && family.FAMILY_NOTES_INJECT_MAX_CHARS === 8000, '共享契约：单条 2000 字 / 注入预算 8000 字')
  const exactPlan = '计'.repeat(family.FAMILY_NOTE_MAX_CHARS)
  const addExact = notes.add('fam_len', exactPlan, leader)
  check(addExact.ok && addExact.note?.content.length === family.FAMILY_NOTE_MAX_CHARS, '单条边界：恰为 2000 字完整写入不截断')
  const crlfExact = `${'a'.repeat(family.FAMILY_NOTE_MAX_CHARS - 2)}\r\nb\r\n`
  const addCrlf = notes.add('fam_len', crlfExact, leader)
  check(addCrlf.ok && addCrlf.note?.content.length === family.FAMILY_NOTE_MAX_CHARS, '换行归一：\\r\\n 归一后恰 2000 字正常写入')
  const overPlan = '计'.repeat(family.FAMILY_NOTE_MAX_CHARS + 1)
  const addOver = notes.add('fam_len', overPlan, leader)
  check(!addOver.ok && addOver.code === 'invalid-input' && addOver.actualLength === family.FAMILY_NOTE_MAX_CHARS + 1 && addOver.maxLength === family.FAMILY_NOTE_MAX_CHARS && addOver.error?.includes('静默截断'),
    '超长拒写（add）：2001 字返回 invalid-input 与字数提示，绝不静默截断')
  check(notes.snapshot('fam_len').notes.length === 2, '超长拒写（add）：不产生脏数据落盘')
  const updOver = notes.update('fam_len', addExact.note.id, overPlan, leader)
  check(!updOver.ok && updOver.code === 'invalid-input' && updOver.actualLength === family.FAMILY_NOTE_MAX_CHARS + 1 && updOver.maxLength === family.FAMILY_NOTE_MAX_CHARS,
    '超长拒写（update）：2001 字返回 invalid-input')
  check(notes.snapshot('fam_len').notes.find((n) => n.id === addExact.note.id)?.content === exactPlan, '超长拒写（update）：原备注正文保持完整不变')
  const updExact = notes.update('fam_len', addExact.note.id, '改'.repeat(family.FAMILY_NOTE_MAX_CHARS), leader)
  check(updExact.ok && updExact.note?.content.length === family.FAMILY_NOTE_MAX_CHARS, '更新边界：恰 2000 字完整更新不截断')

  // 30 条上限（fam_limit 从零开始灌满）
  for (let i = 0; i < 30; i++) {
    const r = notes.add('fam_limit', `条目 ${i}`, leader)
    if (!r.ok) { check(false, `灌装第 ${i + 1} 条失败`); break }
  }
  const over = notes.add('fam_limit', '第 31 条', leader)
  check(!over.ok && over.code === 'limit-reached', `30 条上限：第 31 条拒绝（limit-reached）`)

  // Fork copyFamily 隔离拷贝
  const copied = notes.copyFamily('fam_1', 'fam_fork')
  check(!!copied && copied.notes.length === notes.snapshot('fam_1').notes.length, 'Fork 拷贝：条数一致')
  check(copied.notes.every((n) => n.familyId === 'fam_fork') && copied.notes.some((n, i) => n.id !== notes.snapshot('fam_1').notes[i].id), 'Fork 拷贝：familyId 改写 + 新 noteId')
  notes.add('fam_1', '拷贝后原家族新增', leader)
  check(notes.snapshot('fam_fork').notes.length === copied.notes.length, '两家族独立演进互不污染')
  check(notes.copyFamily('fam_empty_never_written', 'fam_x') === null, '原家族无备注：copyFamily 返回 null')

  // 物理回收：家族有存活 Task/Issue 时不回收；全空时物理销毁
  notes.add('iss_p', '待回收家族的备注', user)
  const liveTask = { id: 'pt', issueId: 'iss_p' }
  const liveIssue = { id: 'iss_p' }
  check(pruneOrphanFamilyNotes(['iss_p'], [liveTask], [liveIssue], notes).length === 0, '家族仍有存活记录：不回收')
  check(pruneOrphanFamilyNotes(['iss_p'], [], [], notes, () => {}).includes('iss_p'), '家族全空：物理回收')
  check(notes.snapshot('iss_p').notes.length === 0, '回收后快照为空（文件已销毁）')

  // 空家族 snapshot 不落盘、坏 familyId 安全
  check(notes.snapshot('fam_1').familyId === 'fam_1', 'snapshot 正常返回')
  check(pruneOrphanFamilyNotes(['../escape'], [], [], notes).length === 0, '路径穿越 familyId：安全忽略')

  // 跨进程双实例一致性（P1-3 回归）：主进程 × sidecar 各持一份 FamilyNoteStore（同一 userDataDir），
  // 缓存按磁盘身份失效 + 写路径文件锁串行 → 互相可见、后写不覆盖先写、删族即时可见
  const dualDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-dual-'))
  const storeA = new FamilyNoteStore(dualDir)
  const storeB = new FamilyNoteStore(dualDir)
  const fid = 'fam_dual'
  check(storeA.snapshot(fid).notes.length === 0, '双实例：A 预热空缓存')
  check(storeB.add(fid, 'B 实例写入的备注', user).ok, '双实例：B 写入成功')
  const seenB = storeA.snapshot(fid)
  check(seenB.notes.length === 1 && seenB.notes[0].content === 'B 实例写入的备注', '双实例：A 立即看到 B 的备注（磁盘身份失效缓存）')
  check(storeA.add(fid, 'A 实例补写的备注', user).ok, '双实例：A 再写入成功')
  check(storeB.snapshot(fid).notes.length === 2, '双实例：B 视角两条备注共存（锁内重读盘，未覆盖丢失）')
  check(new FamilyNoteStore(dualDir).snapshot(fid).notes.length === 2, '双实例：冷实例读盘确认两条备注均已落盘')
  check(storeB.deleteFamily(fid) && storeA.snapshot(fid).notes.length === 0, '双实例：B 删族后 A 立即看到空快照（missing 身份失效）')

  // 深层后代存活保护（P2-1 回归）：父单被删后，带 familyId 的存活孙单保住家族备注文件
  notes.add('iss_deep', '深层家族的施工契约', user)
  const deepGrand = { id: 'deep_grand', parentTaskId: 'deep_mid', familyId: 'iss_deep' }
  check(pruneOrphanFamilyNotes(['iss_deep'], [deepGrand], [], notes).length === 0, '深层后代：父单已删、孙单带 familyId 存活 → 不误删')
  check(notes.snapshot('iss_deep').notes.length === 1, '深层后代：家族备注文件仍在')

  // 会议家族保护（P2-1 回归）：meetingsById 可选参数让 council 成员经 meetingId 归族到会议 Issue
  notes.add('iss_meet', '会议家族的待办约定', user)
  const councilMember = { id: 'deep_council', meetingId: 'mt_live' }
  const liveMeetings = new Map([['mt_live', { id: 'mt_live', issueId: 'iss_meet' }]])
  check(pruneOrphanFamilyNotes(['iss_meet'], [councilMember], [], notes, undefined, liveMeetings).length === 0, '会议家族：council 成员经 meetingsById 归族保护')
  check(notes.snapshot('iss_meet').notes.length === 1, '会议家族：备注文件仍在')
}

// ================= 3. relay-conclusion 解析器 =================
console.log('3. relay-conclusion 解析器：')
{
  const basic = '阶段 2/4 完成。\n<relay-conclusion STATUS="All_Done" completed="阶段1;阶段2；阶段1" remaining="阶段3|阶段4">四个阶段全部交付，验收全绿</relay-conclusion>'
  const c1 = rc.parseRelayConclusion(basic)
  check(!!c1 && c1.status === 'all_done' && c1.summary.includes('验收全绿'), '解析：属性任意序 + 大小写宽容')
  check(c1?.completedPhases?.join(',') === '阶段1,阶段2' && c1?.remainingPhases?.join(',') === '阶段3,阶段4', '阶段清单：;/；/| 分隔去重修剪')
  const single = rc.parseRelayConclusion("<relay-conclusion status='paused'>等待用户确认方案</relay-conclusion>")
  check(single?.status === 'paused' && single?.summary === '等待用户确认方案', '单引号属性 + 无可选阶段')
  check(rc.parseRelayConclusion('<relay-conclusion status="stopped">非法状态</relay-conclusion>') === null, '非法 status：拒绝')
  check(rc.parseRelayConclusion('<relay-conclusion status="all_done"></relay-conclusion>') === null, '空 summary：拒绝')
  check(rc.parseRelayConclusion('我想输出 <relay-conclusion status="paused">但忘了闭合') === null, '未闭合：拒绝')
  // 围栏跳过
  const fenced = '汇报：\n```\n<relay-conclusion status="all_done">围栏里的示例不是收官</relay-conclusion>\n```\n以上。'
  check(rc.parseRelayConclusion(fenced) === null, '围栏代码块内标签：跳过')
  const fencedPlusReal = '```\n<relay-conclusion status="paused">围栏示例</relay-conclusion>\n```\n真正收官：<relay-conclusion status="blocked">缺凭据受阻</relay-conclusion>'
  check(rc.parseRelayConclusion(fencedPlusReal)?.status === 'blocked', '围栏外真实标签：仍可命中')
  // 防复述：示例原样 + 整条 CHECK_CUE 都不触发
  check(rc.parseRelayConclusion(`结论：${p.RELAY_CONCLUSION_EXAMPLE}`) === null, '示例指纹：逐字复述不触发收官')
  check(rc.parseRelayConclusion(p.RELAY_CHECK_REMAINING_CUE) === null, 'CHECK_CUE 全文（内嵌示例）：不触发收官')
  // 多源合并
  check(rc.parseRelayConclusionMerged('', '第一源无标记', basic)?.summary.includes('验收全绿'), 'merged：多源取第一个命中')
  check(rc.parseRelayConclusionMerged('', '') === null, 'merged：全空返回 null')
  // 同源剥离
  const stripped = rc.stripRelayConclusion(basic)
  check(!stripped.includes('<relay-conclusion') && stripped.includes('阶段 2/4 完成。'), 'strip：标签剥离、正文保留、不留残渣')
  check(rc.stripRelayConclusion(`a\n${p.RELAY_CONCLUSION_EXAMPLE}\nb`).includes('a') && rc.stripRelayConclusion(`a\n${p.RELAY_CONCLUSION_EXAMPLE}\nb`).includes('b'), 'strip：示例回显同样剥离')
  check(rc.stripRelayConclusion(fenced) === fenced.trimEnd() || rc.stripRelayConclusion(fenced).includes('```'), 'strip：围栏内容不误删')
  // 时间线文案
  check(rc.relayConclusionTimelineText({ status: 'all_done', summary: '全绿' }).startsWith('✅ 阶段接力收官：全部施工完成'), '时间线文案：all_done')
  check(rc.relayConclusionTimelineText({ status: 'paused', summary: '等确认' }).startsWith('⏸ 阶段接力暂止'), '时间线文案：paused')
  check(rc.relayConclusionTimelineText({ status: 'blocked', summary: '缺凭据' }).startsWith('⚠ 阶段接力受阻'), '时间线文案：blocked')
  // normalize 兜底校验（runner 落盘前最后一道闸）
  check(family.normalizeRelayConclusion({ status: 'all_done', summary: 'x', source: 'prompt' })?.source === 'prompt', 'normalize：prompt 源标记')
  check(family.normalizeRelayConclusion({ status: 'bogus', summary: 'x' }) === null, 'normalize：非法输入拒绝')
}

// ================= 4. 提示词契约（handoff/host 增强） =================
console.log('4. 提示词契约：')
{
  check(p.CONTINUE_BLOCK.includes('全局阶段进度') && p.CONTINUE_BLOCK.includes('剩余阶段概览'), 'CONTINUE_BLOCK：新增全局阶段进度要求')
  check(p.CONTINUE_BLOCK.split('<continue').length - 1 === 1 && p.CONTINUE_BLOCK.includes('commit 09a47a4'), 'CONTINUE_BLOCK 既有红线：示例指纹 + 单一开标记不变')
  check(p.HANDOFF_RECEIVE_CUE.startsWith('【系统·接力接收】'), 'HANDOFF_RECEIVE_CUE：标题前缀保持')
  check(p.HANDOFF_RECEIVE_CUE.includes('agentdeck_conclude_relay') && p.HANDOFF_RECEIVE_CUE.includes('relay-conclusion') && p.HANDOFF_RECEIVE_CUE.includes('跨阶段总交付摘要'), 'HANDOFF_RECEIVE_CUE：收官申报要求（双模式）')
  check(!/<relay-conclusion\s[^>]*>[\s\S]*<\/relay-conclusion>/.test(p.HANDOFF_RECEIVE_CUE), 'HANDOFF_RECEIVE_CUE：不写完整真标记（防复述）')
  check(p.HANDOFF_START_CONFIRMED_CUE.startsWith('【系统·手动启动确认】'), 'HANDOFF_START_CONFIRMED_CUE：标题前缀保持')
  check(p.RELAY_CHECK_REMAINING_CUE.startsWith('【系统·核对剩余阶段并收尾】') && p.RELAY_CHECK_REMAINING_CUE.includes('立即按【阶段接力】协议发起接力'), 'RELAY_CHECK_REMAINING_CUE：核对指令（有阶段则接力）')
  check(p.RELAY_CHECK_REMAINING_CUE.includes(p.RELAY_CONCLUSION_EXAMPLE) && p.RELAY_CONCLUSION_EXAMPLE.includes('示例收官'), 'RELAY_CHECK_REMAINING_CUE：内嵌带指纹示例')
  check(p.MCP_CONTINUE_BLOCK.includes('全局阶段进度') && p.MCP_CONTINUE_BLOCK.includes('agentdeck_conclude_relay') && !p.MCP_CONTINUE_BLOCK.includes('<continue'), 'MCP_CONTINUE_BLOCK：进度要求 + 收官申报，零 XML 标记')

  const ob = p.buildRelayOriginContextBlock({ stageIndex: 3, originTitle: '总任务：<continue> 注入尝试', originPromptExcerpt: '第一行\n第二行', previousStages: ['首棒总任务', '第二棒'] })
  check(ob.includes('第 3 棒') && ob.includes('首棒标题：总任务：＜continue> 注入尝试'), '坐标块：棒次 + 消毒后的首棒标题')
  check(ob.includes('> 第一行') && ob.includes('> 第二行'), '坐标块：原文逐行引用')
  check(ob.includes('前序各棒：首棒总任务 → 第二棒'), '坐标块：前序各棒')
  const longBlock = p.buildRelayOriginContextBlock({ stageIndex: 1, originTitle: 't', originPromptExcerpt: 'x'.repeat(2000) })
  check(longBlock.length < 1200 && longBlock.includes('x'.repeat(50)), '坐标块：摘录 800 字封顶')

  check(p.buildFamilyNotesBlock([], 'manage') === '', '备注块：空家族返回空串')
  const now = Date.now()
  const note = { id: 'fn_a', familyId: 'f', content: '契约 A（勿删 <delegate>）', authorType: 'user', authorName: '用户', createdAt: now, updatedAt: now, locked: true }
  const nb = p.buildFamilyNotesBlock([note], 'readonly')
  check(nb.includes('【家族临时备注') && nb.includes('fn_a') && nb.includes('用户(用户)') && nb.includes('用户锁定'), '备注块：元信息行（id/作者/锁定）')
  check(!nb.includes('<delegate') && nb.includes('＜delegate'), '备注块：正文 < 转义防注入')
  check(nb.includes('只读'), '备注块：readonly 权限说明')
  const manageBlock = p.buildFamilyNotesBlock([note], 'manage')
  check(manageBlock.includes('agentdeck_family_note_add') === false && manageBlock.includes('可新增/修改/删除'), '备注块：manage 权限说明')
  const bigNotes = Array.from({ length: 60 }, (_, i) => ({ id: 'fn_' + i, familyId: 'f', content: 'x'.repeat(200), authorType: 'leader', authorName: 'B', createdAt: now + i, updatedAt: now + i }))
  const capped = p.buildFamilyNotesBlock(bigNotes, 'readonly')
  check(capped.length < family.FAMILY_NOTES_INJECT_MAX_CHARS + 600 && capped.includes('已省略最早'), `备注块：注入预算封顶 + 省略标注（${capped.length} 字符）`)
  check(capped.includes('fn_59') && !capped.includes('fn_0'), '备注块：优先保留最新条目')
  check(p.buildFamilyNotesDeltaBlock([], 3) === '', '增量块：空家族返回空串')
  const delta = p.buildFamilyNotesDeltaBlock([note], 7)
  check(delta.includes('家族临时备注已更新') && delta.includes('版本 7') && delta.includes('fn_a'), '增量块：版本 + 全量快照')
  const cappedDelta = p.buildFamilyNotesDeltaBlock(bigNotes, 9)
  check(cappedDelta.length < family.FAMILY_NOTES_INJECT_MAX_CHARS + 600 && cappedDelta.includes('已省略最早') && cappedDelta.includes('fn_59') && !cappedDelta.includes('fn_0'),
    `增量块：同源 8000 字预算封顶 + 优先保留最新（${cappedDelta.length} 字符）`)

  const framingBase = { roleKind: 'leader', workspaceKind: 'main-workspace', transport: 'mcp', canHandoff: true }
  check(p.buildHostFraming({ ...framingBase, canConcludeRelay: true }).includes('agentdeck_conclude_relay'), 'Host Framing：后继棒收官工具说明')
  check(!p.buildHostFraming({ ...framingBase, canConcludeRelay: false }).includes('agentdeck_conclude_relay'), 'Host Framing：首棒不出现收官工具')
  check(p.buildHostFraming({ ...framingBase, familyNotePermission: 'manage' }).includes('agentdeck_family_note_update'), 'Host Framing：manage 三写工具说明')
  check(!p.buildHostFraming({ ...framingBase, familyNotePermission: 'readonly' }).includes('agentdeck_family_note_add') && p.buildHostFraming({ ...framingBase, familyNotePermission: 'readonly' }).includes('只读'), 'Host Framing：readonly 无写工具说明')
  check(!p.buildHostFraming({ ...framingBase, familyNotePermission: 'none' }).includes('家族临时备注'), 'Host Framing：none 不注入备注段')
}

// ================= 5. MCP 工具动态注册 + 执行分支二次强校验 =================
console.log('5. MCP 工具动态注册与二次强校验：')
{
  const server = new mcpMod.McpDelegationServer()
  const notes = new FamilyNoteStore(fs.mkdtempSync(path.join(os.tmpdir(), 'fr-mcp-')))
  const wiredNotes = {
    add: (content) => notes.add('fam_mcp', content, { type: 'leader', name: 'Boss' }),
    update: (noteId, content) => notes.update('fam_mcp', noteId, content, { type: 'leader', name: 'Boss' }),
    remove: (noteId) => notes.remove('fam_mcp', noteId, { type: 'leader', name: 'Boss' })
  }
  const epFirst = await server.registerRun(minimalBinding('first_bat', { canConcludeRelay: false, familyNotePermission: 'manage', familyId: 'fam_mcp', stageLabel: undefined }, { familyNotes: wiredNotes }))
  const epSucc = await server.registerRun(minimalBinding('succ', { canConcludeRelay: true, familyNotePermission: 'manage', familyId: 'fam_mcp', stageLabel: '第 2 棒' }, { familyNotes: wiredNotes }))
  const epReadonly = await server.registerRun(minimalBinding('council', { canConcludeRelay: false, familyNotePermission: 'readonly', familyId: 'fam_mcp' }, { familyNotes: wiredNotes }))
  const epNoPort = await server.registerRun(minimalBinding('noport', { canConcludeRelay: true, familyNotePermission: 'manage', familyId: 'fam_mcp' }))

  const namesFirst = await mcpList(epFirst)
  const namesSucc = await mcpList(epSucc)
  const namesRo = await mcpList(epReadonly)
  const namesNoPort = await mcpList(epNoPort)
  check(!namesFirst.includes('agentdeck_conclude_relay'), '首棒（canConcludeRelay=false）：不注册 conclude_relay')
  check(namesFirst.includes('agentdeck_family_note_add') && namesFirst.includes('agentdeck_family_note_update') && namesFirst.includes('agentdeck_family_note_delete'), 'manage 权限 + 端口：注册全部写工具')
  check(namesSucc.includes('agentdeck_conclude_relay'), '后继棒：注册 conclude_relay')
  check(namesSucc.includes('agentdeck_family_note_add') && namesSucc.includes('agentdeck_family_note_update') && namesSucc.includes('agentdeck_family_note_delete'), '后继棒管理权限：注册全部写工具')
  check(!namesRo.includes('agentdeck_family_note_add') && !namesRo.includes('agentdeck_family_note_update') && !namesRo.includes('agentdeck_family_note_delete'), 'readonly（脑内会议/办公室）：不注册任何写工具')
  check(!namesNoPort.includes('agentdeck_family_note_add'), '未挂 familyNotes 端口：不注册家族工具')

  const rejectedFirst = await mcpCall(epFirst, 'agentdeck_conclude_relay', { status: 'all_done', summary: '首棒冒充收官' }, 20)
  check(rejectedFirst.isError && rejectedFirst.payload.ok === false && rejectedFirst.payload.accepted === false, '二次强校验：首棒调 conclude_relay 被拒（统一回执 ok:false + accepted:false）')
  const badStatus = await mcpCall(epSucc, 'agentdeck_conclude_relay', { status: 'done', summary: 'x' }, 21)
  check(badStatus.isError && badStatus.payload.ok === false && badStatus.payload.accepted === false, '二次强校验：非法 status 被拒')
  const emptySummary = await mcpCall(epSucc, 'agentdeck_conclude_relay', { status: 'all_done', summary: '   ' }, 22)
  check(emptySummary.isError && emptySummary.payload.ok === false && emptySummary.payload.accepted === false, '二次强校验：空 summary 被拒')
  const roAdd = await mcpCall(epReadonly, 'agentdeck_family_note_add', { content: '只读会话想写入' }, 23)
  check(roAdd.isError, '二次强校验：readonly 调家族写工具被拒')
  const roUpdate = await mcpCall(epReadonly, 'agentdeck_family_note_update', { noteId: 'fn_x', content: 'y' }, 24)
  check(roUpdate.isError && roUpdate.payload.code === 'forbidden', 'readonly 权限调 update：拒绝')

  const defsSucc = await mcpListDefs(epSucc)
  const addDef = defsSucc.find((t) => t.name === 'agentdeck_family_note_add')
  const updDef = defsSucc.find((t) => t.name === 'agentdeck_family_note_update')
  check(addDef?.inputSchema?.properties?.content?.maxLength === family.FAMILY_NOTE_MAX_CHARS && addDef?.description?.includes(`${family.FAMILY_NOTE_MAX_CHARS}`) && addDef?.description?.includes('拒写'),
    'MCP schema（add）：声明 maxLength=2000 且描述同源提示拒写不截断')
  check(updDef?.inputSchema?.properties?.content?.maxLength === family.FAMILY_NOTE_MAX_CHARS && updDef?.description?.includes(`${family.FAMILY_NOTE_MAX_CHARS}`) && updDef?.description?.includes('拒写'),
    'MCP schema（update）：声明 maxLength=2000 且描述同源提示拒写不截断')

  const okAdd = await mcpCall(epSucc, 'agentdeck_family_note_add', { content: '后继棒追加的接口发现' }, 25)
  check(!okAdd.isError && okAdd.payload.ok === true && notes.snapshot('fam_mcp').notes.some((n) => n.content.includes('接口发现')), 'add 工具：写入成功落到 FamilyNoteStore')
  const mcpCountBeforeOver = notes.snapshot('fam_mcp').notes.length
  const overMcpAdd = await mcpCall(epSucc, 'agentdeck_family_note_add', { content: '计'.repeat(family.FAMILY_NOTE_MAX_CHARS + 5) }, 251)
  check(overMcpAdd.isError && overMcpAdd.payload.code === 'invalid-input' && overMcpAdd.payload.actualLength === family.FAMILY_NOTE_MAX_CHARS + 5 && overMcpAdd.payload.maxLength === family.FAMILY_NOTE_MAX_CHARS && notes.snapshot('fam_mcp').notes.length === mcpCountBeforeOver,
    'MCP add 超长硬拒写：返回 isError + invalid-input + 精确字数且不落盘')
  const overMcpUpd = await mcpCall(epSucc, 'agentdeck_family_note_update', { noteId: okAdd.payload.noteId, content: '改'.repeat(family.FAMILY_NOTE_MAX_CHARS + 3) }, 252)
  check(overMcpUpd.isError && overMcpUpd.payload.code === 'invalid-input' && overMcpUpd.payload.actualLength === family.FAMILY_NOTE_MAX_CHARS + 3 && overMcpUpd.payload.maxLength === family.FAMILY_NOTE_MAX_CHARS && notes.snapshot('fam_mcp').notes.find((n) => n.id === okAdd.payload.noteId)?.content === '后继棒追加的接口发现',
    'MCP update 超长硬拒写：返回 isError + invalid-input + 精确字数且原条未损')
  const okConclude = await mcpCall(epSucc, 'agentdeck_conclude_relay', { status: 'all_done', summary: 'MCP 收官：三阶段全绿', completedPhases: ['阶段1', '阶段2'], remainingPhases: [] }, 26)
  check(!okConclude.isError && okConclude.payload.ok === true && okConclude.payload.accepted === true && typeof okConclude.payload.note === 'string' && okConclude.payload.nextStep === okConclude.payload.note, '后继棒收官申报：受理且统一回执 ok+accepted+nextStep 与 note 同文')
  const drained = server.drainRelayConclusion('succ')
  check(drained?.status === 'all_done' && drained?.summary.includes('三阶段全绿') && drained?.completedPhases?.length === 2, 'drainRelayConclusion：取回收官申报')
  check(server.drainRelayConclusion('succ') === null, 'drain 后清空（不重复消费）')
  const again = await mcpCall(epSucc, 'agentdeck_conclude_relay', { status: 'paused', summary: '第二次申报' }, 27)
  check(!again.isError && server.drainRelayConclusion('succ')?.status === 'paused', '同回合可覆盖申报（后写为准）')
  server.drainTurnActions('succ')
  check(server.drainRelayConclusion('succ') === null, 'drainTurnActions 同步重置收官台账')
  await server.close()
}

// ================= 6. Runner 端到端（Prompt 模式收官 / 接力优先 / 清旧 / 坐标块 / 备注注入与热同步） =================
console.log('6. Runner 端到端（Prompt 模式）：')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fr-runner-'))
const store = new TaskStore(path.join(tmpRoot, 'store'))
const notes = new FamilyNoteStore(path.join(tmpRoot, 'notes'))

/** 脚本化假后端：start 记首条 prompt，send 记追问 content，回复按任务队列弹出。
 *  接力后继由调度器自动拉起（taskId 不可预知）：promptRules 按 prompt 子串命中脚本。 */
function makeScriptedBackend(queues, firstPrompts, sends, promptRules) {
  const resolveQueue = (taskId, prompt) => {
    if (queues.has(taskId)) return queues.get(taskId)
    for (const [needle, q] of promptRules ?? []) {
      if (prompt.includes(needle)) return q
    }
    return ['完成。']
  }
  return {
    id: 'fake', label: 'Fake', supportsResume: true,
    async probe() { return { ok: true, detail: 'fake' } },
    async start({ prompt, events, turn, taskId }) {
      firstPrompts.set(taskId, prompt)
      const q = resolveQueue(taskId, prompt)
      const text = q.length > 1 ? q.shift() : q[0]
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        events.onTurnEnd({ response: text, ok: true }, turn)
      }, 20)
      return {
        sessionId: 's_' + taskId, turnScoped: true,
        async send(content, nextTurn) {
          if (!sends.has(taskId)) sends.set(taskId, [])
          sends.get(taskId).push(content)
          const activeQ = queues.get(taskId) ?? q
          const t = activeQ.length > 1 ? activeQ.shift() : activeQ[0]
          setTimeout(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: t }, nextTurn)
            events.onTurnEnd({ response: t, ok: true }, nextTurn)
          }, 20)
        },
        async stop() {}, async close() {}
      }
    }
  }
}

const queues = new Map()
const promptRules = new Map()
const firstPrompts = new Map()
const sends = new Map()
const team = [{ id: 'L', name: 'Boss', backend: 'fake', role: '领队', systemPrompt: '', subordinates: [] }]
const meetingsLookup = new Map([['mt_9', { id: 'mt_9', issueId: 'iss_M' }]])
const runner = new TaskRunner(store, new Map([['fake', makeScriptedBackend(queues, firstPrompts, sends, promptRules)]]), () => ({ concurrency: 2, mode: 'yolo', notify: false, workerConcurrency: 2 }), () => {})
runner.attachTeam(() => team)
runner.attachFamilyNotes(notes)
runner.attachMeetingsLookup(() => meetingsLookup)
runner.attachContinue(({ sourceTaskId, issueId, brief, start }) => {
  const source = store.get(sourceTaskId)
  if (!source) return null
  const t = store.create({ title: '▶ ' + brief.slice(0, 24), prompt: brief, workdir: source.workdir, backend: 'fake', agentId: 'L', issueId, trigger: 'handoff', continuesFrom: sourceTaskId, ...(start === 'parked' ? { parked: true } : {}) })
  // 后继保持 queued：由冒烟显式配好回复脚本后再 enqueue，避免脚本竞态
  return store.get(t.id)
})

{
  // 6a. 首棒正常收尾（无收官语义）
  const origin = store.create({ title: '总任务：三阶段施工', prompt: '阶段1：地基；阶段2：主体；阶段3：验收。全部完成才算整单完工。', workdir: '', backend: 'fake', agentId: 'L' })
  store.update(origin.id, { issueId: 'iss_R' })
  queues.set(origin.id, ['阶段1完成。'])
  runner.enqueue(store.get(origin.id))
  await waitForStatus(store, origin.id, ['done'])
  check(!store.get(origin.id).relayConclusion, '首棒：无收官落盘')
  check(!firstPrompts.get(origin.id).includes('原始总任务坐标'), '首棒：不注入原始总任务坐标块')

  // 6b. 后继棒（第 2 棒）坐标块注入 + 首条家族备注注入
  notes.add('iss_R', '家族契约：施工期间不重命名公共导出', user)
  const succ1 = store.create({ title: '▶ 阶段2：主体', prompt: '阶段 2/3：主体施工；阶段1 已完成（commit abc）。', workdir: '', backend: 'fake', agentId: 'L', issueId: 'iss_R', trigger: 'handoff', continuesFrom: origin.id })
  queues.set(succ1.id, ['主体完工，等你确认装修方案。<relay-conclusion status="paused" completed="阶段1;阶段2" remaining="阶段3">主体结构完工，暂止等待用户确认装修方案</relay-conclusion>'])
  runner.enqueue(store.get(succ1.id))
  await waitForStatus(store, succ1.id, ['done'])

  const succ1Prompt = firstPrompts.get(succ1.id)
  check(succ1Prompt.includes('【原始总任务坐标'), '后继首条消息：注入原始总任务坐标块')
  check(succ1Prompt.includes('第 2 棒') && succ1Prompt.includes('首棒标题：总任务：三阶段施工'), '坐标块：棒次与首棒标题')
  check(succ1Prompt.includes('> 阶段1：地基'), '坐标块：首棒原文逐行引用')
  check(succ1Prompt.includes('【家族临时备注') && succ1Prompt.includes('施工期间不重命名公共导出'), '首条消息：家族备注全量注入')

  // 6a'. 后继棒收官落盘（Prompt 模式）
  const done1 = store.get(succ1.id)
  check(done1.relayConclusion?.status === 'paused' && done1.relayConclusion.source === 'prompt', '后继棒：paused 收官落盘（Prompt 源）')
  check(done1.relayConclusion?.summary.includes('暂止等待用户确认'), '收官摘要落盘')
  check(done1.relayConclusion?.completedPhases?.join(',') === '阶段1,阶段2' && done1.relayConclusion?.remainingPhases?.join(',') === '阶段3', '收官阶段清单落盘')
  check(!done1.result.includes('<relay-conclusion'), '结果文本：收官标签同源剥离不外漏')
  const succ1Events = store.readEvents(succ1.id)
  check(succ1Events.some((e) => e.text?.startsWith('⏸ 阶段接力暂止')), '时间线：⏸ 暂止状态事件')
  check(succ1Events.some((e) => e.type === 'agentdeck.action' && e.data?.action?.kind === 'conclude_relay' && e.data.action.status === 'paused'), '协议动作：Prompt 路径补发 conclude_relay 卡片')

  // 6c. 接力优先：同回合 <continue> + 收官 → 以接力为准忽略收官
  // （简报指向新发现的阶段4，避开 repeatsHandoffPhase 的同阶段拦截——护栏本身已在 smoke:continue 覆盖）
  // 接力后继由调度器自动拉起：先按 prompt 子串配好第 4 棒脚本（防建单竞态）
  promptRules.set('阶段4：回归验收新增收尾项', [
    '阶段4 回归验收完成。<relay-conclusion status="all_done" completed="阶段1;阶段2;阶段3;阶段4">四阶段全部交付，整单完工</relay-conclusion>',
    '复核完成，验收清单无遗留问题。'
  ])
  const succ2 = store.create({ title: '▶ 阶段3：验收', prompt: '阶段 3/3（最终阶段）：验收施工。', workdir: '', backend: 'fake', agentId: 'L', issueId: 'iss_R', trigger: 'handoff', continuesFrom: succ1.id })
  store.appendEvent(succ2.id, { ts: Date.now(), kind: 'tool', text: 'Bash', data: {
    toolId: 'phase3-acceptance', phase: 'result', args: { command: 'npm test' }, ok: false, preview: 'failed: missing regression case'
  } })
  queues.set(succ2.id, ['验收中发现新增收尾项。<continue start="auto">阶段4：回归验收新增收尾项（阶段1~3 已完成，commit def）</continue>\n<relay-conclusion status="all_done">同回合冲突收官</relay-conclusion>'])
  runner.enqueue(store.get(succ2.id))
  await waitForStatus(store, succ2.id, ['done'])
  const done2 = store.get(succ2.id)
  const successorOf2 = store.list().find((t) => t.continuesFrom === succ2.id)
  check(!!successorOf2 && successorOf2.trigger === 'handoff', '同回合双信号：接力照常创建后继')
  check(!done2.relayConclusion, '接力优先：收官申报不落盘')
  check(store.readEvents(succ2.id).some((e) => e.text?.includes('收官申报以接力为准忽略')), '时间线：接力优先忽略收官留痕')
  check(!done2.result.includes('<relay-conclusion') && !done2.result.includes('<continue'), '冲突标签双双剥离不外漏')

  // 后继的后继（第 4 棒）自动拉起并正常收官
  await waitForStatus(store, successorOf2.id, ['done'])
  const done3 = store.get(successorOf2.id)
  check(done3.relayConclusion?.status === 'all_done' && done3.relayConclusion.completedPhases?.length === 4, '第 4 棒：all_done 收官落盘')
  check(store.readEvents(successorOf2.id).some((e) => e.text?.startsWith('✅ 阶段接力收官：全部施工完成')), '时间线：✅ 全部施工完成事件')
  check(firstPrompts.get(successorOf2.id).includes('第 4 棒') && firstPrompts.get(successorOf2.id).includes('前序各棒：▶ 阶段2：主体'), '坐标块：第 4 棒前序各棒链')

  // 6d. followUp 保留已完工收官（all_done）+ 运行中备注热同步（增量块）+ 新收官覆盖 / 接力清除 / 非完工态清旧
  notes.add('iss_R', '新约定：验收报告统一落 docs/acceptance.md', user)
  const fu = await runner.followUp(successorOf2.id, '再复核一下验收清单', { collectFinal: true })
  check(fu.ok && fu.finalText?.includes('复核完成'), 'followUp：成功返回')
  const afterFu = store.get(successorOf2.id).relayConclusion
  check(
    afterFu?.status === 'all_done'
      && afterFu.summary === done3.relayConclusion?.summary
      && afterFu.completedPhases?.length === 4
      && afterFu.declaredAt === done3.relayConclusion?.declaredAt,
    'followUp 新运行：已完工（all_done）追问完成后保留原收官报告'
  )
  const fuSend = (sends.get(successorOf2.id) ?? []).at(-1) ?? ''
  check(fuSend.includes('【家族临时备注已更新') && fuSend.includes('验收报告统一落 docs/acceptance.md'), '热同步：followUp 消息附带备注增量块')
  const fu2 = await runner.followUp(successorOf2.id, '继续', { collectFinal: true })
  const fu2Send = (sends.get(successorOf2.id) ?? []).at(-1) ?? ''
  check(fu2.ok && !fu2Send.includes('家族临时备注已更新'), '版本未变：不再重复附带增量块')
  check(store.get(successorOf2.id).relayConclusion?.status === 'all_done', '多次追问后仍保持 all_done 收官态')

  // 6d'. all_done 追问显式覆盖为 blocked → 再追问排障无收官时清旧（防残留旧受阻）
  queues.set(successorOf2.id, [
    '发现遗漏项，需排查。<relay-conclusion status="blocked" remaining="补测">发现回归阻塞，需先修复</relay-conclusion>',
    '已修复完毕。'
  ])
  const fuBlock = await runner.followUp(successorOf2.id, '检查边界情况', { collectFinal: true })
  check(fuBlock.ok && store.get(successorOf2.id).relayConclusion?.status === 'blocked', 'all_done 追问显式新收官：覆盖为 blocked')
  const fuUnblock = await runner.followUp(successorOf2.id, '已补凭据请继续', { collectFinal: true })
  check(fuUnblock.ok && store.get(successorOf2.id).relayConclusion === undefined, '非完工态（blocked）追问：清除旧受阻收官')

  // 6d''. 非完工态（paused）追问清旧
  queues.set(succ1.id, ['收到确认。'])
  const fuPaused = await runner.followUp(succ1.id, '确认方案 A', { collectFinal: true })
  check(fuPaused.ok && store.get(succ1.id).relayConclusion === undefined, '非完工态（paused）追问：清除旧暂止收官')

  // 6d'''. all_done 后追问重新发起阶段接力 → 接力优先同步清除本棒旧 all_done 收官
  promptRules.delete('阶段4：回归验收新增收尾项')
  promptRules.set('阶段5：追问追加的扩展阶段', ['阶段5 全部完成。<relay-conclusion status="all_done" completed="阶段1;阶段2;阶段3;阶段4;阶段5">五阶段全部完工</relay-conclusion>'])
  queues.set(successorOf2.id, [
    '补齐验收。<relay-conclusion status="all_done" completed="阶段1;阶段2;阶段3;阶段4">四阶段重新收官</relay-conclusion>',
    '需要扩出新阶段。<continue start="auto">阶段5：追问追加的扩展阶段（阶段1~4 已完成）</continue>'
  ])
  const fuReDone = await runner.followUp(successorOf2.id, '确认收官', { collectFinal: true })
  check(fuReDone.ok && store.get(successorOf2.id).relayConclusion?.status === 'all_done', '前置：重新落盘 all_done')
  const fuHandoff = await runner.followUp(successorOf2.id, '再加一个阶段 5 并接力', { collectFinal: true })
  const stage5 = store.list().find((t) => t.continuesFrom === successorOf2.id)
  check(fuHandoff.ok && !!stage5 && store.get(successorOf2.id).relayConclusion === undefined, 'all_done 追问重新接力：同步清除本棒旧 all_done 收官')
  await waitForStatus(store, stage5.id, ['done'])
  check(store.get(stage5.id).relayConclusion?.status === 'all_done', '新接力棒（阶段5）正常独立收官')

  // 6e. 启动清旧收官（重跑路径：带旧收官声明的任务重新入队，含 all_done 亦须清除）
  const stale = store.create({ title: '重跑清旧', prompt: '重跑验收', workdir: '', backend: 'fake', agentId: 'L', issueId: 'iss_R', continuesFrom: stage5.id, trigger: 'handoff', relayConclusion: { status: 'all_done', summary: '旧完工收官', declaredAt: Date.now(), source: 'prompt' } })
  queues.set(stale.id, ['重跑完成。'])
  runner.enqueue(store.get(stale.id))
  await waitForStatus(store, stale.id, ['done'])
  check(store.get(stale.id).relayConclusion === undefined, 'launch 新运行（重跑）：清掉带入的旧 all_done 收官')

  // 6f. 会议查表归族（attachMeetingsLookup → resolveTaskFamilyMeta）
  const council = store.create({ title: '会诊成员：红队', prompt: '只读研判', workdir: '', backend: 'fake', agentId: 'L', suppressIssue: true, meetingId: 'mt_9', council: { councilId: 'c_1', memberId: 'mem1', memberName: '红队', rolePrompt: '挑刺' } })
  const meta = runner['resolveTaskFamilyMeta'](council)
  check(meta.familyId === 'iss_M', '会议查表：council 成员经 meetingId 归族（attachMeetingsLookup 生效）')
  check(runner['resolveTaskFamilyMeta'](store.get(succ1.id)).stageIndex === 2, '接力链棒次：第 2 棒')
  check(runner['resolveTaskFamilyMeta'](store.get(successorOf2.id)).stageIndex === 4 && runner['resolveTaskFamilyMeta'](store.get(successorOf2.id)).originTask.id === origin.id, '链头与前序：第 4 棒 origin 指向首棒')
}

// 6e. 持续施工：首阶段可收官；既没接力也没收官时最多核对一次
{
  const DONE = '全部完成。<relay-conclusion status="all_done">单阶段完工</relay-conclusion>'
  const NEXT = '继续下一阶段。<continue start="auto">核对后续阶段：实施并验证接口</continue>'
  promptRules.set('核对后续阶段：实施并验证接口', [DONE])
  const cases = [
    ['自主登记后收官', ['<relay-plan reason="拆分工作">核对接口和测试</relay-plan>' + DONE], { off: true, status: 'all_done', checks: 0 }],
    ['自主登记后核对', ['<relay-plan reason="补充验收">核对接口和测试</relay-plan>', DONE], { off: true, status: 'all_done', checks: 1 }],
    ['直接收官', [DONE], { status: 'all_done', checks: 0 }],
    ['直接接力', [NEXT], { checks: 0, successor: true }],
    ['核对后收官', ['阶段汇报正文。', '等你确认。<relay-conclusion status="paused">等待确认</relay-conclusion>'], { status: 'paused', checks: 1, keeps: '阶段汇报正文' }],
    ['核对后接力', ['阶段汇报正文。', NEXT], { checks: 1, successor: true, keeps: '阶段汇报正文' }],
    ['核对后仍无声明', ['阶段汇报正文。', '没有补充。'], { checks: 1, note: '核对后仍没有接力或收官申报', keeps: '阶段汇报正文' }],
    ['普通任务不核对', ['阶段汇报正文。'], { checks: 0, off: true }],
    ['目标任务不核对', ['阶段汇报正文。'], { checks: 0, extra: { goalId: 'goal_x' }, off: true, flag: true }]
  ]
  for (const [name, replies, want] of cases) {
    const task = store.create({ title: name, prompt: '分阶段施工', workdir: '', backend: 'fake', agentId: 'L', issueId: `iss_cont_${name}`, ...(want.off && !want.flag ? {} : { continuousRelay: true }), ...want.extra })
    queues.set(task.id, [...replies])
    runner.enqueue(store.get(task.id))
    await waitForStatus(store, task.id, ['done', 'failed'])
    const done = store.get(task.id)
    const sent = (sends.get(task.id) ?? []).filter((text) => text.includes('【系统·阶段状态核对】'))
    check(done.status === 'done' && firstPrompts.get(task.id).includes('【持续施工】') === !want.off, `持续施工·${name}：首条提示符合开关`)
    check(done.relayConclusion?.status === want.status, `持续施工·${name}：收官状态（${done.relayConclusion?.status}）`)
    check(sent.length === want.checks, `持续施工·${name}：核对 ${want.checks} 次（${sent.length}）`)
    check(store.list().some((t) => t.continuesFrom === task.id) === !!want.successor, `持续施工·${name}：后继${want.successor ? '已创建' : '未创建'}`)
    if (want.keeps) check(done.result.includes(want.keeps) && !/<(continue|relay-conclusion)/.test(done.result), `持续施工·${name}：阶段汇报没有被核对回复覆盖，标记不外漏`)
    if (name === '核对后仍无声明') {
      queues.set(task.id, ['继续处理。'])
      check((await runner.followUp(task.id, '继续处理。', { collectFinal: true })).ok, '同阶段后续运行仍可手动追问')
      check(store.get(task.id).relayRechecked && sends.get(task.id).filter(s => s.includes('【系统·阶段状态核对】')).length === 1, '同一阶段后续运行不再重复补核')
    }
    if (want.note) check(store.readEvents(task.id).some((e) => e.text?.includes(want.note)), `持续施工·${name}：时间线说明已停止自动推进`)
  }
}

await runner.shutdown()

// ================= 7. Runner 端到端（MCP 模式：动态工具 + 自写不回灌 + stageLabel 元信息） =================
console.log('7. Runner 端到端（MCP 模式）：')
{
  const mcpStore = new TaskStore(path.join(tmpRoot, 'store-mcp'))
  const mcpNotes = new FamilyNoteStore(path.join(tmpRoot, 'notes-mcp'))
  const captured = { endpoints: new Map(), prompts: new Map(), sends: new Map() }
  const plan = new Map()

  const mcpBackend = {
    id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'mcpfake' } },
    async start({ prompt, systemPrompt, mcpEndpoint, events, turn, taskId }) {
      captured.endpoints.set(taskId, mcpEndpoint)
      captured.prompts.set(taskId, { prompt, systemPrompt: systemPrompt ?? '' })
      const cfg = plan.get(taskId) ?? {}
      const names = await mcpList(mcpEndpoint, 1)
      await cfg.check?.(names, mcpEndpoint)
      for (const call of cfg.calls ?? []) await mcpCall(mcpEndpoint, call.name, call.args, call.id)
      const q = queues.get(taskId) ?? ['完成。']
      const text = q.length > 1 ? q.shift() : q[0]
      setTimeout(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        events.onTurnEnd({ response: text, ok: true }, turn)
      }, 20)
      return {
        sessionId: 's_' + taskId, turnScoped: true,
        async send(content, nextTurn) {
          if (!captured.sends.has(taskId)) captured.sends.set(taskId, [])
          captured.sends.get(taskId).push(content)
          const cfgNow = plan.get(taskId) ?? {}
          if (cfgNow.failSend) {
            setTimeout(() => events.onTurnEnd({ response: '', ok: false, error: cfgNow.failSend }, nextTurn), 20)
            return
          }
          captured.sendResults ??= new Map()
          for (const call of cfgNow.sendCalls ?? []) captured.sendResults.set(call.id, await mcpCall(mcpEndpoint, call.name, call.args, call.id))
          const t = q.length > 1 ? q.shift() : q[0]
          setTimeout(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: t }, nextTurn)
            events.onTurnEnd({ response: t, ok: true }, nextTurn)
          }, 20)
        },
        async stop() {}, async close() {}
      }
    }
  }
  const mcpTeam = [{ id: 'ML', name: 'McpBoss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: [] }]
  const mcpRunner = new TaskRunner(mcpStore, new Map([['mcpfake', mcpBackend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false, workerConcurrency: 2 }), () => {})
  mcpRunner.attachTeam(() => mcpTeam)
  mcpRunner.attachFamilyNotes(mcpNotes)
  mcpRunner.attachContinue(({ sourceTaskId, issueId, brief, start }) => {
    const source = mcpStore.get(sourceTaskId)
    const t = mcpStore.create({ title: '▶ ' + brief.slice(0, 24), prompt: brief, workdir: source.workdir, backend: 'mcpfake', agentId: 'ML', issueId, trigger: 'handoff', continuesFrom: sourceTaskId, ...(start === 'parked' ? { parked: true } : {}) })
    return mcpStore.get(t.id)
  })

  // 首棒：工具动态裁剪（无 conclude_relay）
  const mOrigin = mcpStore.create({ title: 'MCP 总任务', prompt: '阶段1；阶段2', workdir: '', backend: 'mcpfake', agentId: 'ML' })
  mcpStore.update(mOrigin.id, { issueId: 'iss_MR' })
  let firstBatHasNoConclude = null
  plan.set(mOrigin.id, { check: (names) => { firstBatHasNoConclude = !names.includes('agentdeck_conclude_relay') } })
  queues.set(mOrigin.id, ['阶段1完成。'])
  mcpRunner.enqueue(mcpStore.get(mOrigin.id))
  await waitForStatus(mcpStore, mOrigin.id, ['done'])
  check(firstBatHasNoConclude === true, 'MCP e2e：首棒 tools/list 无 conclude_relay')

  // 持续施工（MCP）：首阶段有收官工具；核对回合只受理接力、收官和提问
  {
    const start = async (title, cfg, replies, prepare) => {
      const task = mcpStore.create({ title, prompt: '实施并验证', workdir: '', backend: 'mcpfake', agentId: 'ML', issueId: `iss_MC_${title}`, continuousRelay: true })
      let names = []
      plan.set(task.id, { ...cfg, check: (list) => { names = list; prepare?.(task) } })
      queues.set(task.id, replies)
      mcpRunner.enqueue(mcpStore.get(task.id))
      await waitForStatus(mcpStore, task.id, ['done', 'failed'])
      const checks = (captured.sends.get(task.id) ?? []).filter((text) => text.includes('【系统·阶段状态核对】')).length
      return { task: mcpStore.get(task.id), names, checks, notes: mcpStore.readEvents(task.id).map((e) => e.text ?? '') }
    }
    const conclude = await start('核对收官', { sendCalls: [
      { name: 'agentdeck_investigate', args: { to: 'McpBoss', prompt: '查证' }, id: 60 },
      { name: 'agentdeck_conclude_relay', args: { status: 'blocked', summary: '等待外部信息' }, id: 61 }
    ] }, ['阶段汇报正文。', '受阻。'])
    check(conclude.names.includes('agentdeck_conclude_relay') && conclude.task.relayConclusion?.status === 'blocked' && conclude.checks === 1, 'MCP 持续施工：首阶段核对回合可收官，只核对一次')
    check(conclude.task.result.includes('阶段汇报正文') && conclude.task.result.includes('受阻'), 'MCP 持续施工：阶段汇报与核对回复都保留')

    const handoff = await start('核对接力', { sendCalls: [{ name: 'agentdeck_handoff_phase', args: { start: 'parked', brief: '下一阶段：实施并验证接口' }, id: 62 }] }, ['阶段汇报正文。', '进入下一阶段。'])
    check(mcpStore.list().some((t) => t.continuesFrom === handoff.task.id) && handoff.checks === 1, 'MCP 持续施工：核对回合可接力')

    const ask = { name: 'agentdeck_ask_user', args: { title: '请选择', questions: [{ question: '选择方案', options: [{ label: '方案一' }, { label: '方案二' }] }] }, id: 63 }
    const waiting = await start('等待选择', { calls: [ask] }, ['等待用户选择。'])
    check(waiting.task.pendingQuestion?.status === 'pending' && waiting.checks === 0, 'MCP 持续施工：等待用户选择时不核对')

    const queued = await start('已有追问', {}, ['阶段汇报正文。'], (task) => mcpStore.update(task.id, { pendingFollowUps: [{ id: 'pf_1', content: '用户补充', createdAt: Date.now() }] }))
    check(queued.checks === 0 || (captured.sends.get(queued.task.id) ?? [])[0].includes('用户补充'), 'MCP 持续施工：已排队的用户追问优先于核对')

    const failed = await start('核对失败', { failSend: '模型服务暂时不可用' }, ['阶段汇报正文。'])
    check(failed.task.status === 'done' && failed.task.result.includes('阶段汇报正文') && failed.notes.some((text) => text.includes('阶段状态核对失败')), 'MCP 持续施工：核对回合失败不推翻已完成的阶段')
  }

  // 后继棒：有 conclude_relay + 全量家族工具；经 MCP 自写备注与收官
  mcpNotes.add('iss_MR', 'MCP 家族既有备注：禁止直推 main', user)
  const mSucc = mcpStore.create({ title: '▶ MCP 阶段2', prompt: '阶段 2/2（最终阶段）：收尾施工。', workdir: '', backend: 'mcpfake', agentId: 'ML', issueId: 'iss_MR', trigger: 'handoff', continuesFrom: mOrigin.id })
  let succToolShape = null
  plan.set(mSucc.id, {
    check: (names) => { succToolShape = names.includes('agentdeck_conclude_relay') && names.includes('agentdeck_family_note_add') && names.includes('agentdeck_family_note_update') && names.includes('agentdeck_family_note_delete') },
    calls: [
      { name: 'agentdeck_family_note_add', args: { content: '后继棒经 MCP 写入的临时约定' }, id: 31 },
      { name: 'agentdeck_conclude_relay', args: { status: 'all_done', summary: 'MCP 收官：整链完工', completedPhases: ['阶段1', '阶段2'] }, id: 32 }
    ]
  })
  queues.set(mSucc.id, ['MCP 后继完成。'])
  mcpRunner.enqueue(mcpStore.get(mSucc.id))
  await waitForStatus(mcpStore, mSucc.id, ['done'])

  check(succToolShape === true, 'MCP e2e：后继棒 tools/list 齐 conclude_relay + 家族三写工具')
  const mDone = mcpStore.get(mSucc.id)
  check(mDone.relayConclusion?.status === 'all_done' && mDone.relayConclusion.source === 'mcp', 'MCP 收官：工具申报条件落盘（mcp 源）')
  check(mcpStore.readEvents(mSucc.id).some((e) => e.type === 'agentdeck.action' && e.data?.action?.kind === 'conclude_relay'), 'MCP 收官：onConcludeRelay 即时协议动作')
  const selfNote = mcpNotes.snapshot('iss_MR').notes.find((n) => n.content.includes('后继棒经 MCP 写入的临时约定'))
  check(!!selfNote && selfNote.authorType === 'leader' && selfNote.authorName === 'McpBoss' && selfNote.stageLabel === '第 2 棒' && selfNote.sourceTaskId === mSucc.id, 'MCP 备注写入：作者/棒次/来源任务元信息齐')
  check(mcpStore.readEvents(mSucc.id).some((e) => e.type === 'agentdeck.action' && e.data?.action?.kind === 'family_note' && e.data.action.op === 'add'), 'MCP 备注写入：family_note 协议动作留痕')

  // 自写不回灌：followUp 的消息不得给自己回灌刚写入的备注；外部新增才触发增量；all_done 收官跨越追问保留
  const fuM = await mcpRunner.followUp(mSucc.id, 'MCP 追问一句', { collectFinal: true })
  const fuMSend = (captured.sends.get(mSucc.id) ?? []).at(-1) ?? ''
  check(fuM.ok && !fuMSend.includes('后继棒经 MCP 写入的临时约定'), '自写不回灌：MCP 刚写入的备注不进下轮增量')
  check(mcpStore.get(mSucc.id).relayConclusion?.status === 'all_done' && mcpStore.get(mSucc.id).relayConclusion.source === 'mcp', 'MCP followUp：已完工（all_done）追问后仍保留收官报告')
  mcpNotes.add('iss_MR', '用户随后外部追加的备注', user)
  const fuM2 = await mcpRunner.followUp(mSucc.id, 'MCP 再问一句', { collectFinal: true })
  const fuM2Send = (captured.sends.get(mSucc.id) ?? []).at(-1) ?? ''
  check(fuM2.ok && fuM2Send.includes('用户随后外部追加的备注') && fuM2Send.includes('家族临时备注已更新'), '外部新增：下轮 followUp 附带增量块')
  check(mcpStore.get(mSucc.id).relayConclusion?.status === 'all_done', 'MCP 再次 followUp：仍保留 all_done 收官报告')
  check(captured.prompts.get(mSucc.id)?.prompt.includes('MCP 家族既有备注：禁止直推 main'), 'MCP 首条消息：家族备注全量注入')

  // 委派子单：只读（角色权限矩阵在 runner 侧的真实计算）
  const mChild = mcpStore.create({ title: '子单', prompt: '队员任务', workdir: '', backend: 'mcpfake', agentId: 'ML', parentTaskId: mOrigin.id, issueId: 'iss_MR' })
  let childToolShape = null
  plan.set(mChild.id, { check: async (names, endpoint) => {
    childToolShape = !names.some((name) => name.startsWith('agentdeck_family_note_')) && !names.includes('agentdeck_conclude_relay')
    const denied = await mcpCall(endpoint, 'agentdeck_family_note_add', { content: '子单强制写入' }, 41)
    check(denied.isError && denied.payload.code === 'forbidden', '委派子单：强行追加返回 forbidden')
  } })
  queues.set(mChild.id, ['子单完成。'])
  mcpRunner.enqueue(mcpStore.get(mChild.id))
  await waitForStatus(mcpStore, mChild.id, ['done'])
  check(childToolShape === true, '委派子单：不注册家族写工具与收官工具')
  const childPrompt = captured.prompts.get(mChild.id)
  check(childPrompt.prompt.includes('禁止直推 main') && childPrompt.prompt.includes('只读参考') && childPrompt.systemPrompt.includes('写进交付报告'), '委派子单：仍注入备注与只读说明')
  const childDone = mcpStore.get(mChild.id)
  const childFamily = mcpRunner['resolveTaskFamilyMeta'](childDone)
  check(childFamily.familyId === 'iss_MR' && childFamily.stageIndex === 1, '委派子单：沿 parentTaskId 继承家族（无接力链棒次）')

  await mcpRunner.shutdown()
}

console.log(`\n${failures ? '❌' : '✅'} FAMILY-RELAY SMOKE ${failures ? `FAILED（${failures} 项）` : 'PASSED'}`)
process.exit(failures ? 1 : 0)

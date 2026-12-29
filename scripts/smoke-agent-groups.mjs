// Agent 自定义分组专项冒烟：
// 覆盖 agent-groups 存储（normalize 排序/色值兜底/重名消解/去重 id/上限截断/落盘回读）、
// IPC 白名单校验（parseAgentGroups 拒绝面 + parseAgents 的 groupId 透传与拒绝）、
// Agent 模型兼容（normalizeAgents 剥离系统 Agent groupId）、loadAgents 预置补缺（仅系统 Agent）与预置库影子存档 /
// 整队重置 IPC，以及 registerCatalogIpc
// 端到端「删组自动清空成员归属 + 广播」。纯本地、零外部模型 API 调用。
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-agent-groups')
fs.mkdirSync(bundleDir, { recursive: true })

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const expectReject = (fn, label) => {
  try { fn() } catch { return true }
  console.log(`  FAIL ${label} was accepted`)
  failures++
  return false
}

const electronStub = {
  name: 'agent-groups-electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'agent-groups-electron' }))
    builder.onLoad({ filter: /.*/, namespace: 'agent-groups-electron' }, () => ({
      loader: 'js',
      contents: `
        module.exports = {
          ipcMain: { handle: (channel, handler) => globalThis.__agentGroupsIpcHandlers.set(channel, handler) },
          dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: undefined }) },
          BrowserWindow: { getAllWindows: () => [] },
          app: { getPath: () => globalThis.__agentGroupsDir, getVersion: () => '0.0.0', isPackaged: false }
        }
      `
    }))
  }
}
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStub], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agent-groups-'))
globalThis.__agentGroupsIpcHandlers = new Map()
globalThis.__agentGroupsDir = fixtureDir

try {
  const [{ MAX_AGENT_GROUPS, DEFAULT_AGENT_GROUP_COLOR, normalizeAgentGroups, normalizeAgentGroup, loadAgentGroups, saveAgentGroups, newAgentGroupId }, validation, agentsMod, { registerCatalogIpc }] = await Promise.all([
    bundle('src/main/agent-groups.ts', 'agent-groups.cjs'),
    bundle('src/main/ipc-validation.ts', 'ipc-validation.cjs'),
    bundle('src/main/agents.ts', 'agents.cjs'),
    bundle('src/main/ipc/catalog.ts', 'catalog-ipc.cjs')
  ])

  // ---- 1. normalizeAgentGroups：排序归一化 + 连续 order 重排 ----
  console.log('[1] normalizeAgentGroups 存储规范化')
  const sorted = normalizeAgentGroups([
    { id: 'grp_c', name: '丙组', color: '#112233', order: 5, createdAt: 3 },
    { id: 'grp_a', name: '甲组', color: '#445566', order: 1, createdAt: 1 },
    { id: 'grp_b', name: '乙组', color: '#778899', order: 3, createdAt: 2 }
  ])
  check(JSON.stringify(sorted.map((g) => [g.id, g.order])) === JSON.stringify([['grp_a', 0], ['grp_b', 1], ['grp_c', 2]]), '按 order 升序稳定排序并重排连续 order（0,1,2）')
  const stable = normalizeAgentGroups([
    { id: 'grp_x', name: 'X组', color: '#101010', order: 2, createdAt: 1 },
    { id: 'grp_y', name: 'Y组', color: '#202020', order: 2, createdAt: 2 }
  ])
  check(stable[0].id === 'grp_x' && stable[1].id === 'grp_y' && stable[0].order === 0 && stable[1].order === 1, '同 order 保持输入顺序（稳定排序）并重排')

  // ---- 2. 非法色值兜底 / 字段截断 / 非法 order 与 createdAt ----
  const badColor = normalizeAgentGroup({ id: 'grp_bad', name: '坏色', color: 'red', order: -3, createdAt: 'x' })
  check(badColor.color === DEFAULT_AGENT_GROUP_COLOR && badColor.order === 0 && typeof badColor.createdAt === 'number', '非法色值回退默认色、非法 order 归 0、非法 createdAt 归 now')
  const fallbackColor = normalizeAgentGroup({ id: 'grp_fb', name: '兜底', color: 'nope' }, { id: 'grp_fb', name: '兜底', color: '#abcdef', order: 0, createdAt: 1 })
  check(fallbackColor.color === '#abcdef', '非法色值优先回退 fallback.color')
  const truncated = normalizeAgentGroup({ id: 'grp_t', name: `长名字${'名'.repeat(40)}`, color: '#123456', description: `  描述${'述'.repeat(200)}  `, order: 2, createdAt: 9 })
  check(truncated.name.length === 32 && truncated.description.length === 120 && !/\s$/.test(truncated.description), 'name 截 32、description trim 后截 120')
  check(!('description' in normalizeAgentGroup({ id: 'grp_e', name: '空描述', color: '#123456', description: '   ', order: 0, createdAt: 1 })), '空串 description 不落盘')
  check(normalizeAgentGroup({ name: '缺 id', color: '#123456' }) === null && normalizeAgentGroup(null) === null, '缺 id / 非对象返回 null')

  // ---- 3. 重名消解 + 去重 id + 上限截断 ----
  const deduped = normalizeAgentGroups([
    { id: 'grp_1', name: 'Frontend', color: '#111111', order: 0, createdAt: 1 },
    { id: 'grp_2', name: 'FRONTEND', color: '#222222', order: 1, createdAt: 2 },
    { id: 'grp_3', name: '前端组', color: '#333333', order: 2, createdAt: 3 },
    { id: 'grp_4', name: '前端组', color: '#444444', order: 3, createdAt: 4 }
  ])
  check(deduped.length === 4 && deduped[1].name === 'FRONTEND 2' && deduped[3].name === '前端组 2', '不区分大小写重名自动追加 " 2" 后缀')
  const idDeduped = normalizeAgentGroups([
    { id: 'grp_dup', name: '首个', color: '#111111', order: 0, createdAt: 1 },
    { id: 'grp_dup', name: '后个', color: '#222222', order: 1, createdAt: 2 }
  ])
  check(idDeduped.length === 1 && idDeduped[0].name === '首个', '重复 id 去重（保留首个）')
  const capped = normalizeAgentGroups(Array.from({ length: MAX_AGENT_GROUPS + 10 }, (_, i) => ({ id: `grp_${i}`, name: `组${i}`, color: '#111111', order: i, createdAt: i })))
  check(capped.length === MAX_AGENT_GROUPS && capped[capped.length - 1].order === MAX_AGENT_GROUPS - 1, `截断至 MAX_AGENT_GROUPS=${MAX_AGENT_GROUPS} 并重排 order`)
  check(normalizeAgentGroups('nope').length === 0, '非数组输入返回空列表')

  // ---- 4. loadAgentGroups / saveAgentGroups 落盘回读 ----
  console.log('[2] loadAgentGroups / saveAgentGroups 持久化')
  const saved = saveAgentGroups([
    { id: 'grp_disk', name: '落盘组', color: '#aabbcc', description: '持久化验证', order: 4, createdAt: 42 }
  ])
  check(saved.length === 1 && saved[0].order === 0, '保存时规范化（order 重排）')
  const reloaded = loadAgentGroups()
  check(reloaded.length === 1 && reloaded[0].id === 'grp_disk' && reloaded[0].description === '持久化验证' && reloaded[0].order === 0, '保存后读盘一致')
  fs.writeFileSync(path.join(fixtureDir, 'agent-groups.json'), '{corrupt')
  check(loadAgentGroups().length === 0, '坏 JSON 读盘失败返回空列表')
  fs.writeFileSync(path.join(fixtureDir, 'agent-groups.json'), JSON.stringify([{ id: 'grp_ok', name: '恢复组', color: '#ccbbaa', order: 0, createdAt: 1 }]))
  check(loadAgentGroups()[0].id === 'grp_ok', '合法文件读盘恢复')
  check(/^grp_[0-9a-z]+/.test(newAgentGroupId()), 'newAgentGroupId 返回 grp_ 前缀 id')

  // ---- 5. parseAgentGroups IPC 白名单校验 ----
  console.log('[3] parseAgentGroups 白名单校验')
  const valid = [
    { id: 'grp_1', name: '研发组', color: '#5c72f5', description: '核心交付', order: 0, createdAt: 1 },
    { id: 'grp_2', name: '杂务组', color: '#ABCDEF', order: 1, createdAt: 2 }
  ]
  const parsedValid = validation.parseAgentGroups(valid)
  check(parsedValid.length === 2 && parsedValid[0].description === '核心交付' && !('description' in parsedValid[1]), '合法分组通过（description 可选）')
  check(JSON.stringify(validation.parseAgentGroups(parsedValid)) === JSON.stringify(parsedValid), 'parseAgentGroups 幂等（往返一致）')
  expectReject(() => validation.parseAgentGroups('nope'), '非数组输入')
  expectReject(() => validation.parseAgentGroups(Array.from({ length: 51 }, (_, i) => ({ id: `g${i}`, name: `组${i}`, color: '#111111', order: i, createdAt: i }))), '超过 50 项')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], unknown: 1 }]), '未知字段')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], id: '  ' }]), '空 id')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], name: '' }]), '空名称')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], id: 'grp_new' }, { ...valid[1], id: 'grp_new' }]), '重复 id')
  expectReject(() => validation.parseAgentGroups([valid[0], { ...valid[1], name: valid[0].name }]), '重名（精确）')
  expectReject(() => validation.parseAgentGroups([
    { id: 'grp_c1', name: 'ABC组', color: '#111111', order: 0, createdAt: 1 },
    { id: 'grp_c2', name: 'abc组', color: '#222222', order: 1, createdAt: 2 }
  ]), '重名（不区分大小写）')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], color: 'blue' }]), '非法色值')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], color: '#5c72f' }]), '色值长度不足')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], name: `超长${'名'.repeat(32)}` }]), '名称超 32 字符')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], description: `超长${'述'.repeat(120)}` }]), '描述超 120 字符')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], order: -1 }]), '负数 order')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], order: 1.5 }]), '非整数 order')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], order: '0' }]), '非数字 order')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], createdAt: Number.POSITIVE_INFINITY }]), '非有限 createdAt')
  expectReject(() => validation.parseAgentGroups([{ ...valid[0], createdAt: undefined }]), '缺失 createdAt')

  // ---- 6. parseAgents 的 groupId 透传与拒绝 ----
  console.log('[4] parseAgents groupId 校验')
  const withGroup = validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff', groupId: ' grp_space ' }])[0]
  check(withGroup.groupId === 'grp_space', 'groupId trim 后透传')
  check(!('groupId' in validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff', groupId: '   ' }])[0]), '空白 groupId 省略')
  check(!('groupId' in validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff' }])[0]), '未提供 groupId 省略')
  expectReject(() => validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff', groupId: 42 }]), '非字符串 groupId')
  expectReject(() => validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff', groupId: 'g'.repeat(65) }]), 'groupId 超过 64 字符')
  check(validation.parseAgents([{ id: 'ag_1', name: '队员', backend: 'zcode', color: '#fff', groupId: 'g'.repeat(64) }])[0].groupId.length === 64, '恰好 64 字符放行')

  // ---- 7. normalizeAgents：普通 Agent 保留、系统 Agent 剥离 ----
  console.log('[5] normalizeAgents groupId 兼容')
  const normalized = agentsMod.normalizeAgents([
    { id: 'ag_w1', name: '甲队员', backend: 'zcode', color: '#112233', groupId: '  grp_long  ' },
    { id: 'ag_forge', name: '锻造师', backend: 'zcode', color: '#f59e0b', groupId: 'grp_a' },
    { id: 'ag_triage', name: '分诊师', backend: 'zcode', color: '#06b6d4', groupId: 'grp_b' },
    { id: 'ag_git', name: 'Git 助手', backend: 'zcode', color: '#10b981', groupId: 'grp_c' },
    { id: 'ag_prediction', name: '预测师', backend: 'zcode', color: '#8b5cf6', groupId: 'grp_c' }
  ])
  check(normalized.find((a) => a.id === 'ag_w1')?.groupId === 'grp_long', '普通执行 Agent 保留 trim 后的 groupId')
  check(normalized.filter((a) => a.id !== 'ag_w1').every((a) => !('groupId' in a)), '系统 Agent 强制剥离 groupId')

  // ---- 8. registerCatalogIpc 端到端：删组级联清理 + 广播 ----
  console.log('[6] registerCatalogIpc 端到端（删组级联）')
  const groupA = { id: 'grp_a', name: '前端组', color: '#5c72f5', order: 0, createdAt: 1 }
  const groupB = { id: 'grp_b', name: '后端组', color: '#22c55e', order: 1, createdAt: 2 }
  const workerA = { id: 'ag_wa', name: '甲队员', backend: 'zcode', color: '#112233', groupId: 'grp_a' }
  const workerB = { id: 'ag_wb', name: '乙队员', backend: 'zcode', color: '#334455', groupId: 'grp_b' }
  const workerFree = { id: 'ag_wf', name: '丙队员', backend: 'zcode', color: '#667788' }
  const groupsBroadcasts = []
  const agentsBroadcasts = []
  const ctx = {
    agentGroups: [groupA, groupB],
    agents: [workerA, workerB, workerFree],
    presets: [],
    backends: new Map([['zcode', {}]]),
    broadcastAgents: (list) => agentsBroadcasts.push(list),
    broadcastAgentGroups: (groups) => groupsBroadcasts.push(groups)
  }
  registerCatalogIpc(ctx)
  const handlers = globalThis.__agentGroupsIpcHandlers
  check(JSON.stringify(handlers.get('agents:groups-list')()) === JSON.stringify([groupA, groupB]), 'groups-list 返回当前分组')
  check(handlers.get('agents:groups-new-id')().startsWith('grp_'), 'groups-new-id 返回 grp_ 前缀 id')

  // 删除 grp_a：只保存 grp_b（order 归一为 0）
  const afterDelete = handlers.get('agents:groups-save')(null, [{ ...groupB, order: 7 }])
  check(afterDelete.length === 1 && afterDelete[0].id === 'grp_b' && afterDelete[0].order === 0, 'groups-save 返回规范化后的分组（删除项消失、order 重排）')
  check(ctx.agentGroups === afterDelete && ctx.agentGroups[0].id === 'grp_b', 'ctx.agentGroups 更新为保存结果')
  const waAfter = ctx.agents.find((a) => a.id === 'ag_wa')
  const wbAfter = ctx.agents.find((a) => a.id === 'ag_wb')
  check(!!waAfter && !('groupId' in waAfter), '被删分组成员保留但 groupId 自动清空（归入「未分组」）')
  check(wbAfter?.groupId === 'grp_b', '其他分组成员不受影响')
  check(ctx.agents.find((a) => a.id === 'ag_wf') && ctx.agents.length === 3, '未分组与成员总数不受影响')
  check(groupsBroadcasts.length === 1 && groupsBroadcasts[0] === afterDelete, '正确触发 groups-updated 广播')
  check(agentsBroadcasts.length === 1 && agentsBroadcasts[0].some((a) => a.id === 'ag_wa' && !('groupId' in a)), '级联清理后正确触发 agents:updated 广播')

  // 删组不触发级联时（无失效引用）不广播 agents
  agentsBroadcasts.length = 0
  groupsBroadcasts.length = 0
  const unchanged = handlers.get('agents:groups-save')(null, [{ ...groupB, name: '后端组改名', color: '#22c55e', order: 0, createdAt: 2 }])
  check(unchanged[0].name === '后端组改名' && agentsBroadcasts.length === 0 && groupsBroadcasts.length === 1, '无失效引用时仅广播分组、不广播 agents')

  // 非法保存输入拒绝且不落盘
  const before = JSON.stringify(ctx.agentGroups)
  expectReject(() => handlers.get('agents:groups-save')(null, [{ id: 'grp_bad', name: '', color: '#111111', order: 0, createdAt: 1 }]), 'groups-save 空名称拒绝')
  check(JSON.stringify(ctx.agentGroups) === before && groupsBroadcasts.length === 1, '校验失败不更新状态、不广播')

  // agents:save 清理指向已删分组的 groupId（引用一致性；且不广播分组）
  agentsBroadcasts.length = 0
  const savedAgents = handlers.get('agents:save')(null, [
    { id: 'ag_wb', name: '乙队员', backend: 'zcode', color: '#334455', groupId: 'grp_ghost' },
    { id: 'ag_wa', name: '甲队员', backend: 'zcode', color: '#112233', groupId: 'grp_b' }
  ])
  check(savedAgents.find((a) => a.id === 'ag_wb') && !('groupId' in savedAgents.find((a) => a.id === 'ag_wb')), 'agents:save 清除指向不存在分组的 groupId')
  check(savedAgents.find((a) => a.id === 'ag_wa')?.groupId === 'grp_b', '有效 groupId 原样保留')
  check(loadAgentGroups()[0].id === 'grp_b', 'agents:save 不影响分组落盘数据')

  // ---- 9. loadAgents：预置队员不再自动补缺（删除即真实消失，默认配置经 agents:defaults 影子存档按需取用）----
  console.log('[7] loadAgents 预置补缺（仅系统 Agent）')
  agentsMod.saveAgents([
    { id: 'ag_zcode', name: '领队', backend: 'zcode', color: '#4f8cff' },
    { id: 'ag_claude', name: '大D老师', backend: 'dsh', color: '#d97757' },
    { id: 'ag_mine', name: '我的Codex', backend: 'codex', color: '#8b95a5' }
  ])
  const loaded = agentsMod.loadAgents()
  const loadedIds = loaded.map((a) => a.id)
  check(new Set(loadedIds).size === loadedIds.length, '加载结果 id 唯一（无同 id 重复条目）')
  const claudeSlot = loaded.filter((a) => a.id === 'ag_claude')
  check(claudeSlot.length === 1 && claudeSlot[0].backend === 'dsh' && claudeSlot[0].name === '大D老师', '预置队员改过平台后保留用户改动，不按原平台补回默认 Claude')
  check(!loaded.some((a) => a.backend === 'claude'), '原平台（claude）不被重新补入')
  check(['ag_codex', 'ag_opencode', 'ag_dsh', 'ag_workbuddy'].every((id) => !loadedIds.includes(id)), '不在名单中的平台预置队员一律不自动补入（删除即真实消失）')
  check(['ag_forge', 'ag_triage', 'ag_git', 'ag_prediction'].every((id) => loadedIds.includes(id)), '系统 Agent 仍按 id 补缺（功能引擎始终存在）')
  check(loaded.length === 7, '仅补回 4 个系统 Agent，保留 3 个旧成员')

  // ---- 10. 预置库影子存档 + 整队重置：只读默认队伍；重置前自动备份（独占创建防同秒覆盖），
  // 名单快照校验，备份失败则名单不动，收尾动作抛错不影响结果 ----
  console.log('[8] agents:defaults / agents:reset-defaults 端到端')
  const defaultsList = handlers.get('agents:defaults')()
  check(defaultsList.length === agentsMod.defaultAgents().length && defaultsList.some((a) => a.id === 'ag_claude' && a.backend === 'claude'), 'agents:defaults 返回代码内置默认队伍（含原平台 Claude）')
  defaultsList[0].name = '被篡改'
  check(handlers.get('agents:defaults')()[0].name !== '被篡改', '默认队伍每次返回新对象，调用方改动不影响影子存档')
  const backupDir = path.join(fixtureDir, 'agent-backups')
  const backupIds = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).agents.map((a) => a.id).sort()
  const defaultIds = defaultsList.map((a) => a.id).sort()
  const idsOf = (list) => list.map((a) => a.id).sort()
  const reset = (expectedIds) => handlers.get('agents:reset-defaults')(null, expectedIds)

  agentsBroadcasts.length = 0
  const resetResult = reset()
  check(resetResult.ok === true && JSON.stringify(resetResult.agents?.map((a) => a.id).sort()) === JSON.stringify(defaultIds), '整队重置成功并返回默认队伍')
  check(ctx.agents === resetResult.agents && !ctx.agents.some((a) => a.id === 'ag_wa' || a.id === 'ag_wb'), 'ctx.agents 整体换回默认队伍，原队员移除')
  check(agentsBroadcasts.length === 1 && agentsBroadcasts[0] === ctx.agents, '重置后触发 agents:updated 广播')
  const backupPath = resetResult.backupPath
  const backupWritten = typeof backupPath === 'string' && path.basename(backupPath).startsWith('before-reset-') && fs.existsSync(backupPath)
  check(backupWritten, '重置前自动写备份文件 agent-backups/before-reset-*.json')
  check(backupWritten && ['ag_wa', 'ag_wb'].every((id) => backupIds(backupPath).includes(id)), '备份内容为重置前的名单（可用「导入」找回）')
  check(agentsMod.loadAgents().length === defaultsList.length, '重置结果落盘，重新加载不增不减')

  // 同一秒内连续两次重置：第二份备份换名另存，绝不覆盖第一份（那可能是原名单唯一的副本）
  ctx.agents = [{ id: 'ag_round2', name: '第二轮', backend: 'zcode', color: '#445566' }]
  const resetAgain = reset()
  check(resetAgain.ok === true && resetAgain.backupPath !== backupPath, '同秒内第二次重置的备份换名另存，不与第一份同名')
  check(['ag_wa', 'ag_wb'].every((id) => backupIds(backupPath).includes(id)) && backupIds(resetAgain.backupPath).join() === 'ag_round2', '两份备份各自保留各自重置前的名单')

  // expectedIds：确认框展示影响范围时的名单快照；确认期间名单有变化则拒绝执行
  ctx.agents = [{ id: 'ag_now', name: '现名单', backend: 'zcode', color: '#667788' }, { id: 'ag_now2', name: '现名单二', backend: 'zcode', color: '#778899' }]
  agentsBroadcasts.length = 0
  const backupsBefore = fs.readdirSync(backupDir).length
  const refused = reset(['ag_stale'])
  check(refused.ok === false && String(refused.error).includes('发生了变化'), '名单快照与当前名单不一致时拒绝重置并提示重新确认')
  check(idsOf(ctx.agents).join() === 'ag_now,ag_now2' && agentsBroadcasts.length === 0 && fs.readdirSync(backupDir).length === backupsBefore, '拒绝时不改名单、不写备份、不广播')
  const invalidArg = reset('not-an-array')
  check(invalidArg.ok === false && String(invalidArg.error).includes('参数无效') && idsOf(ctx.agents).join() === 'ag_now,ag_now2', '名单快照参数非数组时拒绝执行')
  const matched = reset(['ag_now2', 'ag_now', 'ag_now'])
  check(matched.ok === true && backupIds(matched.backupPath).join() === 'ag_now,ag_now2', '名单快照一致（顺序与重复无关）时正常执行并备份当前名单')

  // 备份失败路径 1：备份目录建不出来（位置被普通文件占住）——内存与磁盘上的自定义名单都原样保留
  const customRoster = [{ id: 'ag_keep', name: '保留', backend: 'zcode', color: '#112233' }, { id: 'ag_keep2', name: '保留二', backend: 'codex', color: '#223344' }]
  agentsMod.saveAgents(customRoster)
  ctx.agents = customRoster.map((a) => ({ ...a }))
  const diskBefore = idsOf(agentsMod.loadAgents()).join()
  fs.rmSync(backupDir, { recursive: true, force: true })
  fs.writeFileSync(backupDir, 'not a dir')
  agentsBroadcasts.length = 0
  const failedDir = reset()
  check(failedDir.ok === false && typeof failedDir.error === 'string', '备份目录不可用时重置返回失败')
  check(idsOf(ctx.agents).join() === 'ag_keep,ag_keep2', '备份目录不可用：内存名单保持不变')
  check(idsOf(agentsMod.loadAgents()).join() === diskBefore, '备份目录不可用：磁盘名单保持不变')
  check(agentsBroadcasts.length === 0, '备份目录不可用：不广播')

  // 备份失败路径 2：目录可用但备份文件写不进去（模拟 EACCES）
  fs.rmSync(backupDir, { recursive: true, force: true })
  const realWrite = fs.writeFileSync
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).includes('before-reset-')) throw Object.assign(new Error('EACCES 模拟'), { code: 'EACCES' })
    return realWrite.call(fs, file, ...rest)
  }
  let failedWrite
  try { failedWrite = reset() } finally { fs.writeFileSync = realWrite }
  check(failedWrite.ok === false && String(failedWrite.error).includes('EACCES'), '备份文件写入失败时重置返回失败并带原因')
  check(idsOf(ctx.agents).join() === 'ag_keep,ag_keep2', '备份写入失败：内存名单保持不变')
  check(idsOf(agentsMod.loadAgents()).join() === diskBefore, '备份写入失败：磁盘名单保持不变')
  check(agentsBroadcasts.length === 0 && fs.existsSync(backupDir) && fs.readdirSync(backupDir).length === 0, '备份写入失败：不广播、不留下备份文件')

  // 名单已落盘后的收尾动作抛错：各自兜底，不能把已完成的重置报告成失败，也不能跳过广播
  const realBroadcast = ctx.broadcastAgents
  const realError = console.error
  console.error = () => {}
  let broadcastsAttempted = 0
  ctx.runner = { pumpScheduler: () => { throw new Error('调度泵炸了') } }
  ctx.broadcastAgents = () => { broadcastsAttempted++ }
  let pumpFailed
  try { pumpFailed = reset() } finally { delete ctx.runner; ctx.broadcastAgents = realBroadcast }
  check(pumpFailed.ok === true && typeof pumpFailed.backupPath === 'string' && JSON.stringify(idsOf(pumpFailed.agents)) === JSON.stringify(defaultIds), '调度泵抛错不影响重置结果：仍返回成功、实际名单与备份路径')
  check(broadcastsAttempted === 1, '调度泵抛错后仍执行名单广播')
  ctx.agents = customRoster.map((a) => ({ ...a }))
  ctx.broadcastAgents = () => { throw new Error('广播炸了') }
  let broadcastFailed
  try { broadcastFailed = reset() } finally { ctx.broadcastAgents = realBroadcast; console.error = realError }
  check(broadcastFailed.ok === true && ctx.agents.length === defaultsList.length, '广播抛错不影响重置结果：名单已换回默认队伍并返回成功')

  // ---- 11. 合法空名单：用户删光了就是删光了，重启只恢复系统引擎，不补回平台预置队员 ----
  console.log('[9] loadAgents 空名单与损坏存档')
  agentsMod.saveAgents([])
  check(idsOf(agentsMod.loadAgents()).join() === 'ag_forge,ag_git,ag_prediction,ag_triage', '空数组合法存档：只补回 4 个系统引擎')
  fs.writeFileSync(path.join(fixtureDir, 'agents.json'), JSON.stringify([{ id: 'x', name: '坏条目', backend: 'no-such-backend' }]))
  const corruptLoaded = agentsMod.loadAgents()
  check(corruptLoaded.length === agentsMod.defaultAgents().length && corruptLoaded.some((a) => a.id === 'ag_claude'), '条目全部无效的存档按损坏处理，回退完整默认队伍')
  const copies = () => fs.readdirSync(fixtureDir).filter((name) => name.startsWith('agents.json.corrupt-'))
  fs.writeFileSync(path.join(fixtureDir, 'agents.json'), '[{"id":"half')
  const copiesBefore = copies().length
  agentsMod.loadAgents()
  agentsMod.loadAgents()
  check(copies().length === copiesBefore + 1, '写了一半的存档只留一份副本，重复启动不增加')
  agentsMod.saveAgents(agentsMod.defaultAgents())
  check(copies().some((name) => fs.readFileSync(path.join(fixtureDir, name), 'utf8') === '[{"id":"half'), '回退默认队伍并再次保存后，原内容仍可找回')
  check(!fs.readdirSync(fixtureDir).some((name) => name.endsWith('.tmp')), '保存不残留临时文件')

  if (failures > 0) {
    console.log(`\n${failures} 项断言失败`)
    process.exit(1)
  }
  console.log('\n✅ AGENT GROUPS SMOKE PASSED')
} finally {
  delete globalThis.__agentGroupsIpcHandlers
  delete globalThis.__agentGroupsDir
  fs.rmSync(fixtureDir, { recursive: true, force: true })
}

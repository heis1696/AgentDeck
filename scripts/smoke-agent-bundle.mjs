// Agent 全量配置包专项冒烟：导出无损且不泄露 API Key、换机恢复、合并规则、
// 预设与分组重新关联、坏文件拒绝，以及 registerCatalogIpc 端到端（取消 / 预览不写盘 / 备份 / token 失效）。
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const outDir = path.join(root, 'out', 'smoke-agent-bundle')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agent-bundle-'))
const env = { handlers: new Map(), dir, savePath: undefined, openPath: undefined }
globalThis.__agentBundle = env

const electronStub = {
  name: 'electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `const env = globalThis.__agentBundle
        module.exports = {
          ipcMain: { handle: (channel, handler) => env.handlers.set(channel, handler) },
          dialog: {
            showOpenDialog: async () => ({ canceled: !env.openPath, filePaths: env.openPath ? [env.openPath] : [] }),
            showSaveDialog: async () => ({ canceled: !env.savePath, filePath: env.savePath })
          },
          BrowserWindow: { getAllWindows: () => [] },
          app: { getPath: () => env.dir, getVersion: () => '9.9.9', isPackaged: false }
        }`
    }))
  }
}
const load = async (source, name) => {
  const outfile = path.join(outDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStub], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
const ok = (cond, label) => {
  assert.ok(cond, label)
  console.log(`  OK ${label}`)
}

try {
  const { serializeAgentBundle, parseAgentBundle, mergeAgentBundle } = await load('src/main/agent-bundle.ts', 'bundle.cjs')
  const { registerCatalogIpc } = await load('src/main/ipc/catalog.ts', 'catalog.cjs')
  const { loadAgents, defaultAgents, normalizeAgent, normalizeAgents } = await load('src/main/agents.ts', 'agents.cjs')

  const groups = [{ id: 'grp_a', name: '前端组', color: '#112233', description: '界面', order: 0, createdAt: 1 }]
  const presets = [
    { id: 'pre_1', name: '主力网关', baseURL: 'https://secret-host.example', apiKey: 'sk-SECRET-1', createdAt: 1 },
    { id: 'pre_2', name: '没人用', baseURL: 'https://other.example', apiKey: 'sk-SECRET-2', createdAt: 1 }
  ]
  const agents = [
    { id: 'ag_lead', name: '领队', backend: 'zcode', role: '领队', systemPrompt: '第一行\n第二行 <delegate>', subordinates: ['ag_dev', 'ag_dev2'], consultants: ['ag_dev'], mutedPrototypes: ['ag_dev'], color: '#aabbcc', isLeader: true },
    { id: 'ag_dev', name: '开发', backend: 'codex', model: 'gpt-x', presetId: 'pre_1', thinking: 'high', thinkingProtocol: 'custom:low,high', sharedWorkspace: true, note: '备注', color: '#ddeeff', attachedMcpServers: ['fs'], groupId: 'grp_a' },
    { id: 'ag_dev2', name: '专职开发', backend: 'codex', color: '#ddeeff', derivedFrom: 'ag_dev', ownerLeaderId: 'ag_lead', locked: true }
  ]

  console.log('[1] 导出')
  const text = serializeAgentBundle(agents, groups, presets, '1.0.0', 42)
  ok(!/SECRET|secret-host|apiKey|baseURL/.test(text), '不含 API Key 与接口地址')
  ok(JSON.parse(text).agents.find((agent) => agent.id === 'ag_lead')?.isLeader === true, '导出保留显式队长标记')
  const parsed = parseAgentBundle(text)
  assert.ok(parsed.ok)
  ok(parsed.bundle.agents.find((agent) => agent.id === 'ag_lead')?.isLeader === true, '解析保留显式队长标记')
  assert.deepEqual(parsed.bundle.presetNames, { pre_1: '主力网关' })
  ok(parsed.bundle.exportedAt === 42, '只带被引用预设的名称')

  console.log('[2] 换机恢复与合并')
  const restored = mergeAgentBundle(parsed.bundle, { agents: [], groups: [], presets })
  assert.ok(restored.ok)
  assert.deepEqual(restored.merge.agents, agents)
  ok(restored.merge.agents.find((agent) => agent.id === 'ag_lead')?.isLeader === true, '合并保留显式队长标记')
  assert.deepEqual(restored.merge.groups, groups)
  ok(restored.merge.preview.added.length === 3, '空机恢复后全字段一致')

  const again = mergeAgentBundle(parsed.bundle, { agents, groups, presets })
  ok(again.ok && again.merge.preview.unchanged === 3 && !again.merge.preview.updated.length && !again.merge.preview.groupsUpdated, '重复导入识别为无变化')

  const local = {
    agents: [{ id: 'ag_dev', name: '旧开发', backend: 'codex', color: '#000000' }, { id: 'ag_own', name: '本机独有', backend: 'pi', color: '#000000' }],
    groups: [{ id: 'grp_local', name: '前端组', color: '#445566', order: 0, createdAt: 9 }],
    presets: [{ id: 'pre_new', name: '主力网关' }]
  }
  const mixed = mergeAgentBundle(parsed.bundle, local)
  assert.ok(mixed.ok)
  const dev = mixed.merge.agents.find((agent) => agent.id === 'ag_dev')
  ok(mixed.merge.agents.some((agent) => agent.id === 'ag_own') && mixed.merge.preview.kept === 1, '本机独有 Agent 保留')
  ok(dev.name === '开发' && mixed.merge.preview.updated.length === 1 && mixed.merge.preview.added.length === 2, '同 ID 覆盖、新 ID 追加')
  ok(dev.presetId === 'pre_new', '预设 ID 不同但唯一同名时重新关联')
  ok(dev.groupId === 'grp_local' && mixed.merge.groups.length === 1, '同名分组并入本机分组')

  const noPreset = mergeAgentBundle(parsed.bundle, { ...local, presets: [{ id: 'x', name: '主力网关' }, { id: 'y', name: '主力网关' }] })
  assert.ok(noPreset.ok)
  assert.deepEqual(noPreset.merge.preview.presetMissing, ['开发'])
  ok(!noPreset.merge.agents.find((agent) => agent.id === 'ag_dev').presetId, '预设缺失或同名有歧义时清空并列出')

  const limited = mergeAgentBundle(parsed.bundle, { agents: [], groups: [], presets }, (backend) => backend !== 'codex')
  ok(limited.ok && limited.merge.agents.length === 1 && limited.merge.preview.skipped === 2, '不支持的后端跳过并计数')
  const crowd = Array.from({ length: 99 }, (_, i) => ({ id: `ag_${i}`, name: `n${i}`, backend: 'pi', color: '#000000' }))
  ok(!mergeAgentBundle(parsed.bundle, { agents: crowd, groups: [], presets }).ok, '合并后超过 100 个时拒绝')

  console.log('[3] 坏文件')
  for (const [raw, label] of [
    ['{bad', '坏 JSON'],
    ['null', 'null'],
    ['[]', '数组'],
    [JSON.stringify({ kind: 'other', version: 1, agents }), '其他类型文件'],
    [JSON.stringify({ kind: 'agentdeck-agents', version: 99, agents }), '更高版本'],
    [JSON.stringify({ kind: 'agentdeck-agents', version: 1, agents: [{}] }), '无有效 Agent']
  ]) ok(!parseAgentBundle(raw).ok, `拒绝${label}`)
  ok(parseAgentBundle('\uFEFF' + text).ok, '兼容 BOM')

  console.log('[4] IPC 端到端')
  const events = []
  const revisions = []
  const ctx = {
    agents, agentGroups: groups, presets, settings: {},
    backends: new Map(['zcode', 'codex', 'pi'].map((id) => [id, {}])),
    broadcastAgents: () => events.push('agents'),
    broadcastAgentGroups: () => events.push('groups'),
    agentRevisionStore: { record: (prev) => revisions.push(prev.id), list: () => [] }
  }
  registerCatalogIpc(ctx)
  const call = (channel, ...args) => env.handlers.get(channel)(null, ...args)
  ok((await call('agents:export-all')).cancelled === true, '取消导出')
  env.savePath = path.join(dir, 'export.json')
  const exported = await call('agents:export-all')
  ok(exported.ok && exported.agentCount === 3 && !fs.readFileSync(env.savePath, 'utf8').includes('SECRET'), '导出写盘且无 Key')
  ok((await call('agents:import-all-preview')).cancelled === true, '取消导入')

  ctx.agents = local.agents
  ctx.agentGroups = local.groups
  env.openPath = env.savePath
  const preview = await call('agents:import-all-preview')
  ok(preview.ok && ctx.agents === local.agents && !fs.existsSync(path.join(dir, 'agents.json')) && !events.length, '预览不写盘、不广播')
  ok(!call('agents:import-all-apply', 'wrong').ok && ctx.agents === local.agents, '错误 token 拒绝')
  const applied = call('agents:import-all-apply', preview.token)
  assert.ok(applied.ok, applied.error)
  const backup = parseAgentBundle(fs.readFileSync(applied.backupPath, 'utf8'))
  ok(backup.ok && backup.bundle.agents.some((agent) => agent.name === '旧开发'), '导入前自动备份旧配置')
  ok(JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')).length === 4 && ctx.agents.length === 4, '合并结果落盘')
  assert.deepEqual(events, ['groups', 'agents'])
  assert.deepEqual(revisions, ['ag_dev'])
  ok(!call('agents:import-all-apply', preview.token).ok, 'token 只能用一次')

  console.log('[5] 预测师独立配置与旧名册迁移')
  const predictionId = 'ag_prediction'
  const predictionFrom = (list) => list.find((agent) => agent.id === predictionId)
  const defaultPrediction = predictionFrom(defaultAgents())
  const triage = { id: 'ag_triage', name: '分诊师', backend: 'codex', model: 'triage', presetId: 'pre_1', color: '#06b6d4' }
  const legacyRoster = [...defaultAgents().filter((agent) => agent.id === 'ag_forge' || agent.id === 'ag_git'), triage,
    ...Array.from({ length: 97 }, (_, i) => ({ id: `ag_legacy_${i}`, name: i ? `旧队员 ${i}` : '预测师', backend: 'codex', color: '#001122' }))]
  const legacyText = JSON.stringify(legacyRoster)
  const rosterFile = path.join(dir, 'agents.json')
  fs.writeFileSync(rosterFile, legacyText, 'utf8')
  ctx.agents = loadAgents()
  assert.deepEqual(ctx.agents.slice(0, -1), legacyRoster)
  assert.equal(fs.readFileSync(rosterFile, 'utf8'), legacyText)
  assert.deepEqual(predictionFrom(ctx.agents), defaultPrediction)
  assert(!defaultPrediction.presetId && !defaultPrediction.model && !defaultPrediction.systemPrompt)
  assert.throws(() => call('agents:save', [...legacyRoster, { ...legacyRoster.at(-1), id: 'ag_over_limit' }]), /最多 100 项/)

  const workerId = legacyRoster.at(-1).id
  const style = '保留中英文混排'
  const updatedPrediction = { ...defaultPrediction, backend: 'pi', presetId: 'pre_2', model: 'example-fast', thinking: 'low', systemPrompt: style }
  const saved = call('agents:save', ctx.agents.map((agent) => {
    if (agent.id === predictionId) return { ...updatedPrediction, derivedFrom: workerId, groupId: 'grp_a', subordinates: [workerId], attachedMcpServers: ['fs'] }
    if (agent.id === workerId) return { ...agent, derivedFrom: predictionId, subordinates: [predictionId], consultants: [predictionId] }
    return agent
  }))
  assert.deepEqual(predictionFrom(saved), updatedPrediction)
  assert.deepEqual(saved.find((agent) => agent.id === workerId), legacyRoster.at(-1))
  assert.deepEqual(saved.find((agent) => agent.id === triage.id), triage)
  assert.deepEqual(predictionFrom(loadAgents()), updatedPrediction)
  assert.deepEqual(predictionFrom(call('agents:save', saved.filter((agent) => agent.id !== predictionId))), updatedPrediction)
  const invalidThinking = call('agents:save', ctx.agents.map((agent) => agent.id === predictionId ? { ...agent, thinking: 'auto' } : agent))
  assert.equal(predictionFrom(invalidThinking).thinking, 'off')

  assert.equal((await call('agents:export-md', predictionId)).ok, false)
  const rosterExport = await call('agents:export-all')
  assert.equal(rosterExport.agentCount, 100)
  const rosterExportText = fs.readFileSync(env.savePath, 'utf8')
  assert(!rosterExportText.includes(predictionId) && !rosterExportText.includes(style) && !rosterExportText.includes('pre_2'))
  const injection = parseAgentBundle(JSON.stringify({ ...JSON.parse(rosterExportText), agents: [updatedPrediction, triage] }))
  assert.ok(injection.ok)
  assert.deepEqual(injection.bundle.agents, [triage])
  const reset = call('agents:reset-defaults', ctx.agents.map((agent) => agent.id))
  assert.ok(reset.ok)
  assert.deepEqual(predictionFrom(reset.agents), { ...updatedPrediction, thinking: 'off' })
  ok(true, '满额旧名册无损补齐，预测师可独立保存，按 ID 隔离团队关系与导出')

  console.log('[6] 公共队员与显式队长')
  const publicWorker = { id: 'ag_public', name: '公共队员', backend: 'codex', color: '#112233', isPublic: true }
  ok(normalizeAgent(publicWorker)?.isPublic === true, 'normalizeAgent 保留 isPublic: true')
  for (const isPublic of [false, 'yes', 1]) {
    ok(!Object.hasOwn(normalizeAgent({ ...publicWorker, isPublic }), 'isPublic'), `normalizeAgent 省略 isPublic: ${JSON.stringify(isPublic)}`)
  }
  const markedLeader = { id: 'ag_marked_leader', name: '显式队长', backend: 'codex', role: '工程师', color: '#112233', isLeader: true }
  ok(normalizeAgent(markedLeader)?.isLeader === true, 'normalizeAgent 保留 isLeader: true')
  for (const isLeader of [false, 'yes', 1, null]) {
    ok(!Object.hasOwn(normalizeAgent({ ...markedLeader, isLeader }), 'isLeader'), `normalizeAgent 省略 isLeader: ${JSON.stringify(isLeader)}`)
  }
  const systemIds = ['ag_forge', 'ag_triage', 'ag_git', 'ag_prediction']
  const normalizedRoster = normalizeAgents([
    ...defaultAgents().filter((agent) => systemIds.includes(agent.id)).map((agent) => ({ ...agent, isPublic: true, isLeader: true })),
    publicWorker
  ])
  for (const id of systemIds) {
    const system = normalizedRoster.find((agent) => agent.id === id)
    ok(system && !Object.hasOwn(system, 'isPublic'), `normalizeAgents 剥离 ${id} 的公共标记`)
    ok(system && !Object.hasOwn(system, 'isLeader'), `normalizeAgents 剥离 ${id} 的显式队长标记`)
  }
  ok(normalizedRoster.find((agent) => agent.id === publicWorker.id)?.isPublic === true, 'normalizeAgents 保留普通队员的公共标记')

  const savedPublicRoster = call('agents:save', [publicWorker])
  ok(savedPublicRoster.find((agent) => agent.id === publicWorker.id)?.isPublic === true, 'agents:save 经 parseAgents 透传 isPublic: true')
  assert.throws(() => call('agents:save', [{ ...publicWorker, isPublic: 'x' }]), /isPublic 必须是布尔值/)
  ok(true, 'agents:save 经 parseAgents 拒绝字符串 isPublic')

  const savedLeaderRoster = call('agents:save', [publicWorker, markedLeader])
  ok(savedLeaderRoster.find((agent) => agent.id === markedLeader.id)?.isLeader === true, 'agents:save 透传 isLeader: true')
  ok(loadAgents().find((agent) => agent.id === markedLeader.id)?.isLeader === true, '持久化名册保留显式队长标记')
  const clearedLeader = call('agents:save', [publicWorker, { ...markedLeader, isLeader: false }]).find((agent) => agent.id === markedLeader.id)
  ok(clearedLeader && !Object.hasOwn(clearedLeader, 'isLeader'), 'agents:save 接受 isLeader: false 并清除标记')
  assert.throws(() => call('agents:save', [{ ...markedLeader, isLeader: 'x' }]), /agent\[0\]\.isLeader 必须是布尔值/)
  ok(true, 'agents:save 拒绝字符串 isLeader')

  console.log('\nAGENT BUNDLE SMOKE PASSED')
} finally {
  delete globalThis.__agentBundle
  fs.rmSync(dir, { recursive: true, force: true })
}

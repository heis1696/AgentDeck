import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-ipc-validation.cjs')
await build({ entryPoints: [path.join(root, 'src/main/ipc-validation.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const validation = await import(pathToFileURL(outfile).href)
const expectReject = (fn, label) => {
  try { fn() } catch { return }
  throw new Error(`${label} was accepted`)
}

const legacyIssue = validation.parseIssueCreate({ title: 'Keep', description: 'work', workdir: '', titleAuto: true })
if (legacyIssue.title !== 'Keep' || 'titleAuto' in legacyIssue) throw new Error('legacy title flag reached task creation')
const task = validation.parseTaskCreate({ title: 'x', prompt: 'p', workdir: '' })
if (task.title !== 'x' || task.prompt !== 'p') throw new Error('valid task was rejected')
for (const [parse, input] of [[validation.parseTaskCreate, { title: 't', prompt: 'p' }], [validation.parseIssueCreate, { title: 'i', description: 'p' }]]) {
  const memoryBudget = { processGiB: 2.5, treeGiB: 4 }
  assert.deepEqual(parse({ ...input, memoryBudget }).memoryBudget, memoryBudget)
  assert.equal(Object.hasOwn(parse(input), 'memoryBudget'), false)
  for (const invalid of [null, {}, { ...memoryBudget, treeGiB: 1 }, { ...memoryBudget, approve: true }]) {
    assert.throws(() => parse({ ...input, memoryBudget: invalid }))
  }
  assert.throws(() => parse({ ...input, memoryBudgetRequest: { approve: true } }))
}
assert.equal(task.continuousRelay, undefined)
for (const [parse, text] of [[validation.parseTaskCreate, { prompt: 'p' }], [validation.parseIssueCreate, { description: 'p' }]]) {
  const teamCollab = { mode: 'negotiated', captainIds: ['peer'] }
  const request = { title: 'joint', agentId: 'coord', ...text, teamCollab }
  const opts = { teamCollabPlatform: 'win32' }
  assert.throws(() => parse(request), /teamCollab/)
  assert.deepEqual(parse(request, opts).teamCollab, teamCollab)
  assert.throws(() => parse({ ...request, agentId: 'peer' }, opts))
  assert.throws(() => parse({ ...request, teamCollabRef: { role: 'captain' } }, opts))
  assert.deepEqual(parse({ ...request, teamCollab: { ...teamCollab, status: 'delivered', reviews: [{}] } }, opts).teamCollab, teamCollab)
}
assert.equal(validation.parseTaskCreate({ title: 'phase', prompt: 'p', continuousRelay: true }).continuousRelay, true)
assert.equal(validation.parseIssueCreate({ title: 'phase', description: 'p', continuousRelay: true }).continuousRelay, true)
assert.equal(validation.parseIssueCreate({ title: 'ordinary', description: 'p', continuousRelay: false }).continuousRelay, undefined)
for (const invalid of ['true', 1, null]) assert.throws(() => validation.parseIssueCreate({ title: 'bad', description: 'p', continuousRelay: invalid }))
const replayable = validation.parseTaskCreate({ title: 'x', prompt: 'p', workdir: '', requestId: ' req-1 ', idempotencyKey: 'idem-1' })
if (replayable.requestId !== 'req-1' || replayable.idempotencyKey !== 'idem-1') throw new Error('request idempotency keys were not normalized')
expectReject(() => validation.parseTaskCreate({ title: '', prompt: 'p', workdir: '' }), 'empty title')
expectReject(() => validation.parseTaskCreate({ title: 'x', prompt: 'p', workdir: '', unknown: true }), 'unknown task field')
expectReject(() => validation.parseTaskCreate({ title: 'x', prompt: 'p', workdir: '', requestId: 1 }), 'non-string request id')
expectReject(() => validation.parseIssuePatch({ status: 'running' }), 'invalid issue status')
expectReject(() => validation.parseSettingsPatch({ concurrency: 0 }), 'invalid concurrency')
expectReject(() => validation.parseSettingsPatch({ unknown: true }), 'unknown setting')
const policies = {
  zcode: { mode: 'on', threshold: 80 }, pi: { mode: 'off' }, claude: { mode: 'off' },
  opencode: { mode: 'on', threshold: 20000 }, codex: { mode: 'on', threshold: 75, tokenLimit: 120000 },
  dsh: { mode: 'on', threshold: 17 }, agy: { mode: 'on', threshold: 100 }, workbuddy: { mode: 'on', threshold: 90 }
}
assert.deepEqual(validation.parseSettingsPatch({ autoCompact: policies }), { autoCompact: policies })
for (const autoCompact of [null, [], { unknown: {} }, { agy: { mode: 'off' } }, { dsh: { mode: 'on', threshold: 16 } },
  { codex: { mode: 'on', threshold: 70, tokenLimit: 0 } }, { pi: { mode: 'on', threshold: 101 } },
  { opencode: { mode: 'on', threshold: 1.5 } }, { claude: { mode: 'off', threshold: 70 } }]) {
  expectReject(() => validation.parseSettingsPatch({ autoCompact }), 'invalid compression strategy')
}
const progress = { version: 1, status: 'skipped', completedSteps: ['welcome'], preferredLeaderId: 'ag_claude', checklistDismissed: false }
assert.deepEqual(validation.parseSettingsPatch({ onboarding: progress }), { onboarding: progress })
for (const invalid of [null, undefined, [], {}, { ...progress, version: 2 }, { ...progress, status: 'done' },
  { ...progress, completedSteps: ['engines', 'engines'] }, { ...progress, completedSteps: ['other'] },
  { ...progress, completedAt: -1 }, { ...progress, preferredLeaderId: ' ' }, { ...progress, checklistDismissed: 1 },
  { ...progress, extra: true }]) {
  expectReject(() => validation.parseSettingsPatch({ onboarding: invalid }), 'invalid onboarding state')
}
for (const address of ['https://updates.example.com/agentdeck', 'http://127.0.0.1:8080/feed', '']) {
  const parsed = validation.parseSettingsPatch({ updateFeedUrl: `  ${address}  ` })
  if (parsed.updateFeedUrl !== address) throw new Error('update feed address was not preserved and trimmed')
}
if (validation.parseSettingsPatch({ updateFeedUrl: '' }).updateFeedUrl !== '') throw new Error('empty update feed must restore the default')
for (const value of [null, 42, true, {}, []]) {
  expectReject(() => validation.parseSettingsPatch({ updateFeedUrl: value }), 'non-string update feed')
}
// 聊天渲染配色：4 个合法值原样回传（设置页 4 卡片选择器与命令面板循环切换共用此校验），非法值拒收
for (const palette of ['prism', 'neon', 'pastel', 'minimal']) {
  if (validation.parseSettingsPatch({ chatPalette: palette }).chatPalette !== palette) throw new Error(`valid chat palette ${palette} was rejected`)
}
for (const value of ['rainbow', 123, null, true, {}, []]) {
  expectReject(() => validation.parseSettingsPatch({ chatPalette: value }), `invalid chat palette ${JSON.stringify(value)}`)
}
// 界面主题与减少视效：白名单与布尔校验
for (const skin of ['obsidian', 'deck', 'aurora', 'ink', 'ember']) {
  if (validation.parseSettingsPatch({ skin }).skin !== skin) throw new Error(`valid skin ${skin} was rejected`)
}
for (const value of ['rainbow', 1, null, true, {}, []]) expectReject(() => validation.parseSettingsPatch({ skin: value }), `invalid skin ${JSON.stringify(value)}`)
if (validation.parseSettingsPatch({ calmEffects: true }).calmEffects !== true) throw new Error('calmEffects was rejected')
for (const value of ['true', 1, null]) expectReject(() => validation.parseSettingsPatch({ calmEffects: value }), 'non-boolean calmEffects')
// 调优参数：合法值放行、越界值拒绝（区间与 ipc-validation 的 settingsIntRanges 对齐）
const tuning = validation.parseSettingsPatch({
  turnIdleTimeoutMs: 300_000, permissionTimeoutMs: 60_000, maxRetryAttempts: 0, retryBackoffMs: 0,
  delegateMaxRounds: 2, delegateMaxTotalRounds: 3, delegateMaxDepth: 1,
  doomLoopThreshold: 5, worktreeMaxAgeDays: 7, rulesInjectMaxChars: 12_000
})
if (tuning.turnIdleTimeoutMs !== 300_000 || tuning.maxRetryAttempts !== 0 || tuning.doomLoopThreshold !== 5) throw new Error('valid tuning settings were rejected')
if (tuning.rulesInjectMaxChars !== 12_000) throw new Error('valid rulesInjectMaxChars was rejected')
expectReject(() => validation.parseSettingsPatch({ rulesInjectMaxChars: 999 }), 'rulesInjectMaxChars below 1000')
expectReject(() => validation.parseSettingsPatch({ rulesInjectMaxChars: 200_001 }), 'rulesInjectMaxChars above ceiling')
expectReject(() => validation.parseSettingsPatch({ turnIdleTimeoutMs: 500 }), 'turnIdle below 1s')
expectReject(() => validation.parseSettingsPatch({ turnIdleTimeoutMs: 1.5 }), 'turnIdle non-integer')
expectReject(() => validation.parseSettingsPatch({ permissionTimeoutMs: 1000 }), 'permissionTimeout below 5s')
expectReject(() => validation.parseSettingsPatch({ maxRetryAttempts: 11 }), 'retry attempts above 10')
expectReject(() => validation.parseSettingsPatch({ retryBackoffMs: -1 }), 'negative retry backoff')
expectReject(() => validation.parseSettingsPatch({ maxHandoffChain: 8 }), 'retired handoff setting')
expectReject(() => validation.parseSettingsPatch({ delegateMaxRounds: 51 }), 'delegate rounds above 50')
expectReject(() => validation.parseSettingsPatch({ delegateMaxTotalRounds: 201 }), 'delegate total rounds above 200')
expectReject(() => validation.parseSettingsPatch({ delegateMaxDepth: 11 }), 'delegate depth above 10')
expectReject(() => validation.parseSettingsPatch({ doomLoopThreshold: 1 }), 'doom threshold below 2')
expectReject(() => validation.parseSettingsPatch({ worktreeMaxAgeDays: 366 }), 'worktree age above 365')
// Windows 内存额度：合法对象放行并归一化，null = 清空回自动，坏值拒收
assert.deepEqual(validation.parseSettingsPatch({ memoryBudget: { processGiB: 4, treeGiB: 8 } }).memoryBudget, { processGiB: 4, treeGiB: 8 })
assert.deepEqual(validation.parseSettingsPatch({ memoryBudget: { processGiB: 1.5, treeGiB: 16 } }).memoryBudget, { processGiB: 1.5, treeGiB: 16 })
assert.equal(validation.parseSettingsPatch({ memoryBudget: null }).memoryBudget, null)
for (const bad of [4, '8', true, [], { processGiB: 8, treeGiB: 4 }, { processGiB: 0, treeGiB: 8 }, { processGiB: 4 }, { treeGiB: 8 }, { processGiB: 4, treeGiB: 8, note: 'x' }, { processGiB: 2, treeGiB: 2 ** 61 }]) {
  expectReject(() => validation.parseSettingsPatch({ memoryBudget: bad }), `invalid memory budget ${JSON.stringify(bad)}`)
}
expectReject(() => validation.parseContent(''), 'empty content')
const automation = validation.parseAutomationCreate({ name: 'daily', prompt: 'check', workdir: '', scheduleMinutes: 15, output: 'issue', enabled: true })
if (automation.scheduleMinutes !== 15 || automation.output !== 'issue') throw new Error('valid automation was rejected')
expectReject(() => validation.parseAutomationCreate({ name: 'x', prompt: 'p', workdir: '', scheduleMinutes: 0, output: 'issue' }), 'invalid automation schedule')
expectReject(() => validation.parseAutomationUpdate({ createdAt: 1 }), 'immutable automation field')
const agents = validation.parseAgents([
  { id: 'ag_1', name: 'One', backend: 'codex', color: '#fff' },
  { id: 'ag_agy', name: 'Antigravity', backend: 'agy', color: '#34a853' },
  { id: 'ag_pi', name: 'Pi', backend: 'pi', color: '#14b8a6' },
  { id: 'ag_wb', name: 'WorkBuddy', backend: 'workbuddy', color: '#2563eb' }
])
if (agents.length !== 4 || agents[0].backend !== 'codex' || agents[1].backend !== 'agy' || agents[2].backend !== 'pi' || agents[3].backend !== 'workbuddy') throw new Error('valid agents were rejected')
expectReject(() => validation.parseAgents([{ id: 'ag_1', name: 'One', backend: 'unknown', color: '#fff' }]), 'invalid agent backend')
expectReject(() => validation.parseAgents([{ id: 'same', name: 'One', backend: 'codex', color: '#fff' }, { id: 'same', name: 'Two', backend: 'claude', color: '#000' }]), 'duplicate agent id')
// 思考强度档位：白名单内原样回传，非法档拒收
if (validation.parseAgents([{ id: 'ag_2', name: 'Two', backend: 'zcode', color: '#fff', thinking: 'max' }])[0].thinking !== 'max') throw new Error('agent thinking was dropped')
expectReject(() => validation.parseAgents([{ id: 'ag_2', name: 'Two', backend: 'zcode', color: '#fff', thinking: 'ultra' }]), 'invalid agent thinking')
for (const value of [1, 32]) {
  assert.equal(validation.parseAgents([{ id: 'ag_limit', name: 'Limited', backend: 'codex', color: '#fff', maxConcurrentTasks: value }])[0].maxConcurrentTasks, value)
}
for (const value of [0, 33, -1, 1.5, null, '1', true]) {
  expectReject(() => validation.parseAgents([{ id: 'ag_limit', name: 'Limited', backend: 'codex', color: '#fff', maxConcurrentTasks: value }]), 'invalid agent concurrency')
}
assert.equal(validation.parseAgents([{ id: 'ag_limit', name: 'Limited', backend: 'codex', color: '#fff' }])[0].maxConcurrentTasks, undefined)
const presets = validation.parsePresets([{ id: 'pst_1', name: 'Gateway', baseURL: 'https://example.invalid', apiKey: 'secret', createdAt: 1 }])
if (presets.length !== 1 || presets[0].name !== 'Gateway') throw new Error('valid presets were rejected')
expectReject(() => validation.parsePresets([{ id: 'pst_1', name: 'Gateway', baseURL: '', apiKey: 'secret', createdAt: 1 }]), 'empty preset URL')
// 预设不绑定平台：遗留 backend 字段按未知字段拒收（旧客户端回传须先丢弃该字段）
expectReject(() => validation.parsePresets([{ id: 'pst_1', name: 'Gateway', backend: 'claude', baseURL: 'https://example.invalid', apiKey: 'secret', createdAt: 1 }]), 'legacy preset backend field')
// API 预设线协议：白名单内放行并原样回传（保存后不得退回 baseURL 推断），undefined 保持缺省，其余拒收
const protocolPresets = validation.parsePresets([
  { id: 'pst_openai', name: 'OpenAI 网关', baseURL: 'https://openrouter.ai/api/v1', apiKey: 'secret', protocol: 'openai', note: 'chat/completions', createdAt: 1 },
  { id: 'pst_anthropic', name: '原生网关', baseURL: 'https://api.anthropic.com', apiKey: 'secret', protocol: 'anthropic', createdAt: 2 },
  { id: 'pst_default', name: '缺省推断', baseURL: 'https://example.invalid', apiKey: 'secret', createdAt: 3 }
])
if (protocolPresets[0].protocol !== 'openai' || protocolPresets[1].protocol !== 'anthropic') throw new Error('preset protocol was not preserved')
if (protocolPresets[2].protocol !== undefined || 'protocol' in protocolPresets[2]) throw new Error('absent preset protocol must stay undefined')
const automaticProtocol = validation.parsePresets([{ ...protocolPresets[0], protocol: undefined }])[0]
if ('protocol' in automaticProtocol) throw new Error('selecting automatic protocol must clear the explicit override')
if (protocolPresets[0].baseURL !== 'https://openrouter.ai/api/v1' || protocolPresets[0].note !== 'chat/completions' || protocolPresets[0].createdAt !== 1) throw new Error('preset protocol support dropped sibling fields')
const reparsed = validation.parsePresets(protocolPresets)
if (JSON.stringify(reparsed) !== JSON.stringify(protocolPresets)) throw new Error('preset protocol round-trip is not idempotent')
for (const value of ['OpenAI', 'openai-chat', 'messages', '', ' openai ', 1, null, true, {}]) {
  expectReject(() => validation.parsePresets([{ id: 'pst_1', name: 'Gateway', baseURL: 'https://example.invalid', apiKey: 'secret', protocol: value, createdAt: 1 }]), `illegal preset protocol ${JSON.stringify(value)}`)
}
expectReject(() => validation.parseFollowUpOptions({ relay: 'yes' }), 'invalid relay flag')
const followUpOptions = validation.parseFollowUpOptions({ relay: true, collectFinal: true })
if (followUpOptions.relay !== true || followUpOptions.collectFinal !== true) throw new Error('collectFinal follow-up option was rejected')
expectReject(() => validation.parseFollowUpOptions({ collectFinal: 'yes' }), 'invalid collectFinal flag')
expectReject(() => validation.parseFollowUpOptions({ unknown: true }), 'unknown follow-up option')
expectReject(() => validation.parsePermissionDecision('later'), 'invalid permission decision')
const permissionIdentity = { brokerId: 'broker', requestToken: 'token' }
const decisions = [
  { decision: 'allow', optionId: 'once' },
  { decision: 'deny' },
  { decision: 'deny', optionId: 'reject', reason: 'declined' },
  { decision: 'always', optionId: 'remember', scope: 'project' },
  { decision: 'answer', optionId: 'ask', answers: { q1: 'yes', q2: 'free text' } },
  { decision: 'approve_plan', optionId: 'plan', digest: 'hash', version: 'v1' },
  { decision: 'leave', optionId: 'native' }
]
for (const decision of decisions) {
  const reply = { ...permissionIdentity, decision }
  assert.deepEqual(validation.parsePermissionReply(reply), reply)
  assert.deepEqual(validation.parsePermissionDecision(decision), decision)
  assert.throws(() => validation.parsePermissionReply({ ...reply, requestId: 'raw' }))
  assert.throws(() => validation.parsePermissionDecision({ ...decision, extra: true }))
}
for (const value of [
  null, [], 'allow', { decision: 'allow' }, { decision: 'allow', optionId: '' },
  { decision: 'allow', optionId: 1 }, { decision: 'deny', reason: ' '.repeat(3) },
  { decision: 'deny', reason: 'x'.repeat(2049) }, { decision: 'deny', optionId: undefined },
  { decision: 'always', optionId: 'a' }, { decision: 'always', optionId: 'a', scope: 7 },
  { decision: 'approve_plan', optionId: 'p', digest: 'd' },
  { decision: 'approve_plan', optionId: 'p', digest: 'd', version: 1 },
  { decision: 'leave', optionId: 'a', handler: 'native' }, { decision: 'leave' },
  { decision: 'allow', optionId: 'x'.repeat(513) }, { decision: 'other', optionId: 'o' },
  Object.create(decisions[0]), { ...decisions[0], [Symbol('extra')]: 1 },
  Object.defineProperty({ decision: 'allow' }, 'optionId', { get: () => 'x', enumerable: true })
]) assert.throws(() => validation.parsePermissionDecision(value))
for (const answers of [
  {}, [], { q: 1 }, { q: '  ' }, { q: 'x'.repeat(16385) }, { constructor: 'x' },
  JSON.parse('{"__proto__":"x"}'), Object.create({ q: 'yes' }),
  Object.fromEntries(Array.from({ length: 65 }, (_, i) => [i, 'yes']))
]) assert.throws(() => validation.parsePermissionDecision({ decision: 'answer', optionId: 'ask', answers }))
const validReply = { ...permissionIdentity, decision: decisions[0] }
for (const value of [
  { ...validReply, brokerId: 1 }, { ...validReply, requestToken: '' }, { ...validReply, brokerId: 'x'.repeat(129) },
  { decision: decisions[0], brokerId: 'broker' }, Object.create(validReply), { ...validReply, decision: 'allow' }
]) assert.throws(() => validation.parsePermissionReply(value))
expectReject(() => validation.parseAnalyticsRange({ since: 20, until: 10 }), 'reversed analytics range')
expectReject(() => validation.parseNotification({ title: '', body: 'x' }), 'empty notification title')

const tempRoot = path.resolve(os.tmpdir())
const fixtureDir = fs.mkdtempSync(path.join(tempRoot, 'agentdeck-ipc-validation-'))
const electronStub = {
  name: 'ipc-validation-electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'ipc-validation-electron' }))
    builder.onLoad({ filter: /.*/, namespace: 'ipc-validation-electron' }, () => ({
      loader: 'js',
      contents: `
        export const ipcMain = { handle: (channel, handler) => globalThis.__ipcValidationHandlers.set(channel, handler) }
        export const BrowserWindow = { getAllWindows: () => [] }
        export const app = { getPath: () => globalThis.__ipcValidationDir }
      `
    }))
  }
}
const loadFixture = async (source, name) => {
  const bundle = path.join(fixtureDir, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, source)], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', target: 'node18', plugins: [electronStub] })
  return import(pathToFileURL(bundle).href)
}

try {
  globalThis.__ipcValidationHandlers = new Map()
  globalThis.__ipcValidationDir = fixtureDir
  const [{ registerTaskIpc }, { registerIssueIpc }, { TaskService }, { TaskStore }, { draftAgent }, { assessTaskThinking }, { startSidecarServer }, { loadSettings, saveSettings }, { readGlobalMemoryBudget }, { startProcessGuard, effectiveMemoryBudget }] = await Promise.all([
    loadFixture('src/main/ipc/tasks.ts', 'tasks-ipc'),
    loadFixture('src/main/ipc/issues.ts', 'issues-ipc'),
    loadFixture('src/main/task-service.ts', 'task-service'),
    loadFixture('src/main/store.ts', 'task-store'),
    loadFixture('src/main/agent-forge.ts', 'agent-forge'),
    loadFixture('src/main/thinking-triage.ts', 'thinking-triage'),
    loadFixture('src/main/sidecar-server.ts', 'sidecar-server'),
    loadFixture('src/main/settings.ts', 'settings'),
    loadFixture('src/main/sidecar-runtime.ts', 'sidecar-runtime'),
    loadFixture('src/main/platform/process-guard.ts', 'process-guard')
  ])
  const systemAgentIds = ['ag_git', 'ag_forge', 'ag_triage']
  const rejection = '系统内置 Agent 仅用于平台专用能力，不能作为普通任务执行人'
  const agents = [...systemAgentIds, 'ag_normal'].map((id) => ({ id, name: id, backend: 'zcode' }))
  const source = { id: 'task_source', issueId: 'iss_source', title: 'source', prompt: 'original', workdir: '', backend: 'zcode', agentId: 'ag_normal', status: 'done' }
  const sourceIssue = { id: 'iss_source', taskId: source.id, title: source.title }
  const created = []
  const enqueued = []
  const published = []
  const pinned = []
  const context = {
    agents,
    backends: new Map(),
    store: { get: (id) => id === source.id ? source : undefined, list: () => [source] },
    issueStore: {
      get: (id) => id === sourceIssue.id ? sourceIssue : undefined,
      list: () => [sourceIssue],
      issueForTask: (task) => ({ id: task.issueId, taskId: task.id }),
      update: (...args) => { pinned.push(args); return sourceIssue }
    },
    createTask: (input, trigger) => {
      const task = { ...input, id: `task_created_${created.length}`, issueId: `iss_created_${created.length}`, trigger }
      created.push(task)
      return task
    },
    runner: { enqueue: (task) => enqueued.push(task) },
    publishIssueUpdate: (task) => published.push(task),
    getWindow: () => null
  }
  registerTaskIpc(context)
  registerIssueIpc(context)
  const handlers = globalThis.__ipcValidationHandlers
  const createTask = handlers.get('tasks:create')
  const createIssue = handlers.get('issues:create')
  const forkIssue = handlers.get('issues:fork')
  const transferIssue = handlers.get('issues:transfer')
  const isExpectedError = (error) => error instanceof Error && error.message === rejection

  for (const agentId of systemAgentIds) {
    assert.throws(() => createTask(null, { title: 'task', prompt: 'work', workdir: '', agentId: ` ${agentId} ` }), isExpectedError, `tasks:create ${agentId}`)
    assert.throws(() => createIssue(null, { title: 'issue', description: 'work', workdir: '', agentId }), isExpectedError, `issues:create ${agentId}`)
    assert.deepEqual(forkIssue(null, { sourceTaskId: source.id, prompt: 'fork', agentId, pinSource: true }), { ok: false, error: rejection }, `issues:fork ${agentId}`)
    assert.deepEqual(await transferIssue(null, { sourceTaskId: source.id, targetAgentId: agentId }), { ok: false, error: rejection }, `issues:transfer ${agentId}`)
  }
  assert.deepEqual([created.length, enqueued.length, published.length, pinned.length], [0, 0, 0, 0], 'rejected IPC requests have no creation or projection side effects')
  assert.equal(createTask(null, { title: 'task', prompt: 'work', workdir: '', agentId: 'ag_normal' }).agentId, 'ag_normal')
  assert.equal(createIssue(null, { title: 'issue', description: 'work', workdir: '', agentId: 'ag_normal' }).taskId, created[1].id)
  assert.equal(created[1].agentId, 'ag_normal')
  assert.equal(forkIssue(null, { sourceTaskId: source.id, prompt: 'fork', agentId: 'ag_normal' }).ok, true)
  assert.equal(created[2].agentId, 'ag_normal')
  assert.equal(createTask(null, { title: 'unassigned', prompt: 'work', workdir: '' }).agentId, undefined)
  assert.equal(enqueued.length, 4)

  const store = new TaskStore(path.join(fixtureDir, 'data'))
  const projections = []
  const service = new TaskService({ store, issueStore: { syncEventually: (tasks) => projections.push(tasks.length) }, getAgent: (id) => agents.find((agent) => agent.id === id) })
  const normal = service.createTask({ title: 'normal', prompt: 'work', workdir: '', agentId: 'ag_normal', requestId: 'existing' })
  assert.equal(normal.agentId, 'ag_normal')
  const serviceWithoutResolver = new TaskService({ store })
  const serviceWithMissingAgents = new TaskService({ store, getAgent: () => undefined })
  const serviceWithAlias = new TaskService({ store, getAgent: () => ({ id: 'ag_git', backend: 'zcode' }) })
  for (const agentId of systemAgentIds) {
    const input = { title: 'blocked', prompt: 'work', workdir: '', agentId, requestId: 'existing' }
    assert.throws(() => service.createTask(input), isExpectedError, `service.createTask ${agentId}`)
    assert.throws(() => service.create(input), isExpectedError, `service.create ${agentId}`)
    assert.throws(() => serviceWithoutResolver.createTask({ ...input, agentId: ` ${agentId} ` }), isExpectedError, `service without resolver ${agentId}`)
    assert.throws(() => serviceWithMissingAgents.createTask(input), isExpectedError, `service with missing agent ${agentId}`)
    assert.throws(() => service.createChildTask({ parentTaskId: normal.id, title: 'child', prompt: 'work', agentId }), isExpectedError, `service.createChildTask ${agentId}`)
  }
  assert.throws(() => serviceWithAlias.createTask({ title: 'alias', prompt: 'work', agentId: 'alias' }), isExpectedError, 'resolved system agent')
  assert.equal(store.list().length, 1, 'service rejection must not persist another task')
  assert.deepEqual(projections, [1], 'service rejection must not project an issue')
  for (const agentId of systemAgentIds) {
    const requestId = `legacy_${agentId}`
    store.create({ title: 'legacy', prompt: 'work', workdir: '', backend: 'zcode', agentId, dedupeKey: requestId })
    const taskCount = store.list().length
    assert.throws(() => service.createTask({ title: 'replay', prompt: 'work', agentId: 'ag_normal', requestId }), isExpectedError, `legacy replay ${agentId}`)
    assert.throws(() => serviceWithoutResolver.createTask({ title: 'replay', prompt: 'work', requestId }), isExpectedError, `unassigned legacy replay ${agentId}`)
    assert.equal(store.list().length, taskCount, 'rejected legacy replay must not persist another task')
  }
  assert.deepEqual(projections, [1], 'rejected legacy replay must not project an issue')
  store.flush()

  const sidecarDir = path.join(fixtureDir, 'sidecar')
  fs.mkdirSync(sidecarDir, { recursive: true })
  fs.writeFileSync(path.join(sidecarDir, 'agents.json'), JSON.stringify([...agents, { id: 'ag_codex', name: 'Codex', backend: 'codex' }]))
  const sidecar = startSidecarServer({ port: 0, token: 'ipc-validation', userDataDir: sidecarDir })
  try {
    const port = await sidecar.ready
    const rpc = async (method, input) => {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agentdeck-token': 'ipc-validation' },
        body: JSON.stringify({ method, params: input === undefined ? {} : { input } })
      })
      return { status: response.status, body: await response.json() }
    }
    for (const method of ['tasks.create', 'issues.create']) {
      for (const agentId of systemAgentIds) {
        const result = await rpc(method, { title: 'blocked', prompt: 'work', description: 'work', workdir: '', agentId, startNow: false })
        assert.equal(result.status, 400, `sidecar ${method} ${agentId}`)
        assert.equal(result.body.error.message, rejection)
      }
    }
    assert.equal((await rpc('tasks.list')).body.result.length, 0, 'rejected sidecar requests have no task side effects')
    const taskResult = await rpc('tasks.create', { title: 'task', prompt: 'work', workdir: '', agentId: 'ag_codex', startNow: false })
    const issueResult = await rpc('issues.create', { title: 'issue', description: 'work', workdir: '', agentId: 'ag_codex', startNow: false })
    assert.equal(taskResult.status, 200)
    assert.equal(taskResult.body.result.agentId, 'ag_codex')
    assert.equal(issueResult.status, 200)
    const sidecarTasks = (await rpc('tasks.list')).body.result
    assert.equal(sidecarTasks.length, 2)
    assert.equal(sidecarTasks.find((task) => task.id === issueResult.body.result.taskId)?.agentId, 'ag_codex')
  } finally {
    await sidecar.close()
  }

  // Electron 读取侧：合法值保留；旧档无字段保持缺省（undefined=自动）；坏数据归 null（自动）而不是抛错
  const settingsFile = path.join(fixtureDir, 'settings.json')
  saveSettings({ ...loadSettings(), ...validation.parseSettingsPatch({ autoCompact: policies }) })
  assert.deepEqual(loadSettings().autoCompact, policies)
  console.log('✓ automatic compaction settings saved and reloaded for 8 backends')
  fs.writeFileSync(settingsFile, JSON.stringify({ autoCompact: { ...policies, invalid: {}, pi: { mode: 'on', threshold: -1 } } }))
  const restored = loadSettings().autoCompact
  assert.deepEqual(restored, Object.fromEntries(Object.entries(policies).filter(([id]) => id !== 'pi')))
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark', memoryBudget: { processGiB: 2, treeGiB: 8 } }))
  assert.deepEqual(loadSettings().memoryBudget, { processGiB: 2, treeGiB: 8 })
  fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }))
  assert.equal(loadSettings().memoryBudget, undefined)
  fs.writeFileSync(settingsFile, JSON.stringify({ memoryBudget: { processGiB: 8, treeGiB: 4 } }))
  assert.equal(loadSettings().memoryBudget, null)
  fs.writeFileSync(settingsFile, JSON.stringify({ memoryBudget: 'auto' }))
  assert.equal(loadSettings().memoryBudget, null)
  fs.writeFileSync(settingsFile, '{broken json')
  assert.equal(loadSettings().memoryBudget, undefined)
  fs.rmSync(settingsFile, { force: true })

  // sidecar 独立进程：按 mtime 缓存读全局额度——主进程保存设置后无需重启即可见，坏数据回退自动
  const budgetDir = path.join(fixtureDir, 'budget-settings')
  fs.mkdirSync(budgetDir, { recursive: true })
  const budgetFile = path.join(budgetDir, 'settings.json')
  // 连续写入的 mtime 可能落在同一精度窗口，显式错开保证缓存失效
  const bump = (seconds) => { const t = new Date(Date.now() + seconds * 1000); fs.utimesSync(budgetFile, t, t) }
  let budgetSnapshot = readGlobalMemoryBudget(budgetDir)
  assert.equal(budgetSnapshot.value, null, 'missing settings.json falls back to auto')
  fs.writeFileSync(budgetFile, JSON.stringify({ memoryBudget: { processGiB: 3, treeGiB: 12 } }))
  bump(1)
  budgetSnapshot = readGlobalMemoryBudget(budgetDir, budgetSnapshot)
  assert.deepEqual(budgetSnapshot.value, { processGiB: 3, treeGiB: 12 }, 'sidecar must see the saved global budget')
  assert.deepEqual(readGlobalMemoryBudget(budgetDir, budgetSnapshot).value, { processGiB: 3, treeGiB: 12 })
  fs.writeFileSync(budgetFile, JSON.stringify({ memoryBudget: { processGiB: 12, treeGiB: 3 } }))
  bump(2)
  assert.equal(readGlobalMemoryBudget(budgetDir, budgetSnapshot).value, null, 'bad global budget data falls back to auto')
  fs.writeFileSync(budgetFile, JSON.stringify({ memoryBudget: null }))
  bump(3)
  assert.equal(readGlobalMemoryBudget(budgetDir, budgetSnapshot).value, null, 'explicit null stays auto')
  fs.unlinkSync(budgetFile)
  assert.equal(readGlobalMemoryBudget(budgetDir, budgetSnapshot).value, null, 'deleted settings must invalidate cached budget')

  if (process.platform === 'win32') {
    // 宿主 budgets 数据源的取值语义：任务覆盖 > 全局 > 自动；坏覆盖回退全局（守护侧 isMemoryBudget 兜底）
    const autoLimits = effectiveMemoryBudget()
    assert.ok(autoLimits.processGiB >= 6, 'without budgets source the guard falls back to auto limits')
    startProcessGuard({}, {
      lazy: true,
      budgets: {
        global: () => ({ processGiB: 2, treeGiB: 8 }),
        task: (taskId) => taskId === 'task_override' ? { processGiB: 1, treeGiB: 3 } : taskId === 'task_bad' ? { processGiB: 9, treeGiB: 4 } : undefined
      }
    })
    assert.deepEqual(effectiveMemoryBudget(), { processGiB: 2, treeGiB: 8 }, 'global budget source must reach new CLIs')
    assert.deepEqual(effectiveMemoryBudget('task_override'), { processGiB: 1, treeGiB: 3 }, 'task override must win over global')
    assert.deepEqual(effectiveMemoryBudget('task_bad'), { processGiB: 2, treeGiB: 8 }, 'invalid task override must fall back to global')
    assert.deepEqual(effectiveMemoryBudget('task_unset'), { processGiB: 2, treeGiB: 8 }, 'unset task override must use global')
  }

  const forgeBackend = {
    async start({ events }) {
      setImmediate(() => events.onTurnEnd({ ok: true, response: '{"name":"Draft","systemPrompt":"Work carefully"}' }))
      return { async close() {}, async stop() {} }
    }
  }
  const forgeResult = await draftAgent({
    agents: [{ id: 'ag_forge', name: 'forge', backend: 'zcode' }],
    backends: new Map([['zcode', forgeBackend]]), presets: [], settings: { mode: 'yolo' }, sharedDir: fixtureDir,
    createTask: () => { throw new Error('forge must not create a normal task') }
  }, 'create a helper')
  assert.equal(forgeResult.ok, true, 'agent-forge still runs its dedicated backend')
  assert.equal(forgeResult.draft.name, 'Draft')

  const triageResult = await assessTaskThinking({
    agents: [{ id: 'ag_triage', name: 'triage', backend: 'zcode', presetId: 'preset', model: 'fast' }],
    presets: [{ id: 'preset', name: 'preset', baseURL: 'https://example.invalid', apiKey: 'test' }],
    backends: new Map(), mode: 'yolo', sharedDir: fixtureDir,
    chatCompletion: async () => '{"level":"high","reason":"test"}'
  }, { prompt: 'assess the task', kind: 'task' })
  assert.equal(triageResult.ok, true, 'thinking-triage still runs its dedicated backend')
  assert.equal(triageResult.decision.level, 'high')
  console.log('✓ system agents rejected at creation boundaries; dedicated forge and triage still work')
} finally {
  delete globalThis.__ipcValidationHandlers
  delete globalThis.__ipcValidationDir
  const relativeFixture = path.relative(tempRoot, path.resolve(fixtureDir))
  if (!relativeFixture.startsWith('agentdeck-ipc-validation-') || relativeFixture.includes(path.sep)) throw new Error('invalid IPC validation fixture directory')
  fs.rmSync(fixtureDir, { recursive: true, force: true })
}

console.log('✓ valid DTOs accepted and invalid DTOs rejected')
console.log('✅ IPC VALIDATION SMOKE PASSED')

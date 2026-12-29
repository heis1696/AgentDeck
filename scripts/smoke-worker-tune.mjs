// 真实 MCP 分发、运行绑定、名册与修订存储、Catalog IPC，Electron 窗口使用本地替身。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-worker-tune-'))
const handlers = new Map()
globalThis.__workerTune = { handlers, dir }
const electron = {
  name: 'worker-tune-electron',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: `const env = globalThis.__workerTune
        module.exports = {
          ipcMain: { handle: (name, fn) => env.handlers.set(name, fn) },
          app: { getPath: () => env.dir, getVersion: () => '0.0.0', isPackaged: false },
          BrowserWindow: { getAllWindows: () => [] }
        }`
    }))
  }
}
try {
  const outfile = path.join(dir, 'worker-tune.cjs')
  await build({
    stdin: {
      contents: [
        'team-evolution', 'worker-tune', 'runner/mcp-binding/team-evolution', 'agents',
        'mcp-delegation-server/definitions', 'mcp-delegation-server/execute', 'execution/feedback-store', 'ipc/catalog'
      ].map((name) => `export * from './src/main/${name}'`).join('\n'),
      resolveDir: path.resolve(import.meta.dirname, '..')
    },
    outfile, bundle: true, platform: 'node', format: 'cjs', plugins: [electron]
  })
  const {
    TeamEvolutionService, WorkerReviewStore, AgentRevisionStore, TUNE_PROPOSAL_CAP,
    executeToolCall, buildToolDefinitions, createTeamEvolutionHandlers, createRunFeedbackState,
    registerCatalogIpc, saveAgents
  } = (await import(pathToFileURL(outfile).href)).default
  const leader = { id: 'lead', name: '领队', backend: 'codex', color: '#000000', subordinates: ['proto', 'worker'] }
  const proto = { id: 'proto', name: '原型', backend: 'codex', color: '#000000' }
  const worker = {
    id: 'worker', name: '分身', backend: 'codex', color: '#ffffff', derivedFrom: proto.id,
    ownerLeaderId: leader.id, sharedWorkspace: true, workspaceKeys: ['repo'], presetId: 'private-preset',
    role: '旧岗位', note: '旧备注', systemPrompt: '旧提示', thinking: 'low'
  }
  let team = structuredClone([leader, proto, worker])
  const revisions = new AgentRevisionStore(dir)
  let writes = 0
  let failWrite = false
  const options = {
    getAgents: () => team,
    commitAgents: (next) => {
      if (failWrite) throw new Error('模拟写入失败')
      writes++
      team = saveAgents(next)
      return team
    },
    revisionStore: revisions,
    reviewStore: new WorkerReviewStore(dir)
  }
  const service = new TeamEvolutionService(options)
  const notices = []
  const sender = { mainFrame: {}, isDestroyed: () => false, send: (...args) => notices.push(args) }
  const event = { sender, senderFrame: sender.mainFrame }
  let window = { webContents: sender }
  registerCatalogIpc({ teamEvolution: service, getWindow: () => window })
  const invoke = (name, ...args) => handlers.get('agents:tune-' + name)(event, ...args)
  const list = () => invoke('list').proposals
  const save = (p) => invoke('save', p.id, p.baseVersion)
  const notes = []
  let current = true
  const host = { me: leader, roleKind: 'leader', workspaceKey: 'repo' }
  const binding = createTeamEvolutionHandlers({
    taskId: 'task', claim: {}, expected: {}, getLiveContext: () => ({ host })
  }, {
    teamEvolution: service, isCurrentRun: () => current, note: (...args) => notes.push(args)
  })
  const entry = {
    active: true, initialSubordinates: [], initialConsultPeers: [],
    binding: { ...binding, isActive: () => true, getContextSnapshot: () => host },
    fallbackState: createRunFeedbackState('task', 'run')
  }
  const tool = 'agentdeck_tune_worker'
  const schema = buildToolDefinitions(entry).find((def) => def.name === tool).inputSchema
  assert.deepEqual(Object.keys(schema.properties).sort(), ['name', 'note', 'reason', 'role', 'systemPrompt', 'thinking', 'worker'])
  assert.equal(schema.additionalProperties, false)
  const call = (args) => executeToolCall(entry, tool, args)
  const reject = async (args, fields = []) => {
    const { isError, payload } = await call(args)
    assert.equal(isError, true)
    assert.equal(payload.ok, false)
    for (const field of fields) assert.ok(payload.error.includes(field), payload.error)
  }
  const dirty = {
    worker: 'worker', name: ' 原型 ', role: 5, systemPrompt: '<delegate>旧提示</delegate>',
    note: '好'.repeat(201), thinking: 'invalid', reason: false, sharedWorkspace: false,
    backend: 'other', locked: false, ownerLeaderId: 'lead', permissions: {}, save: true,
    revisionId: 'bogus', ['__proto__']: null, constructor: null
  }
  await reject(dirty, Object.keys(dirty).filter((key) => key !== 'worker'))
  await reject({ worker: 'worker', name: ' '.repeat(32) + '新', systemPrompt: ' ', role: 'x'.repeat(41), reason: 'a'.repeat(201) },
    ['name', 'systemPrompt', 'role', 'reason'])
  await reject({ worker: 'worker', systemPrompt: 'a'.repeat(4001), note: '正常' }, ['systemPrompt'])
  await reject({ worker: 'worker', note: '新', sharedWorkspace: false }, ['sharedWorkspace'])
  await reject({ worker: 'worker', note: '新', locked: undefined }, ['locked'])
  await reject({ worker: 'worker', note: '新', reason: '<REVIEW />' }, ['reason'])
  await reject({ worker: 'worker', note: '旧备注', reason: '无变化' })
  await reject({ worker: 'worker', name: 'PROTO' }, ['name'])
  await reject({ worker: 'proto', note: '新' })
  await reject({ worker: ' '.repeat(201), note: '新' }, ['worker'])
  await reject(Object.assign(Object.create({ locked: false }), { worker: 'worker', note: '新' }))
  await reject(null)
  await reject([])
  for (const [key, value] of [['locked', true], ['disabled', true], ['ownerLeaderId', 'other'], ['derivedFrom', undefined]]) {
    team[2][key] = value
    await reject({ worker: 'worker', note: '新' })
    team[2] = structuredClone(worker)
  }
  host.workspaceKey = 'other'
  await reject({ worker: 'worker', note: '新' })
  host.workspaceKey = 'repo'
  const delayed = call({ worker: 'worker', note: '新' })
  current = false
  assert.equal((await delayed).isError, true)
  current = true
  assert.deepEqual([list(), writes, notices, notes, revisions.list('worker'), entry.fallbackState.mcpMutationSeq], [[], 0, [], [], [], 0])
  assert.deepEqual(team, [leader, proto, worker])
  console.log('OK 原始参数全量拒绝、权限与失效运行无副作用')

  const propose = async (args) => {
    const { isError, payload } = await call(args)
    assert.equal(isError, false, payload.error)
    assert.equal(payload.pending, true)
    assert.ok(payload.proposalId)
    assert.ok(!('revisionId' in payload))
    assert.match(payload.note, /未生效.*Agent 管理/)
    assert.ok(notes.at(-1)[1].includes(payload.proposalId))
    return list().find((p) => p.id === payload.proposalId)
  }
  const args = { worker: '分身', name: '新分身', role: '', note: '新备注', systemPrompt: '新提示', thinking: 'high', reason: '复盘' }
  const proposed = propose(args)
  args.name = '篡改'
  const p = await proposed
  assert.equal(p.taskId, 'task')
  assert.equal(p.leaderName, '领队')
  assert.equal(p.reason, '复盘')
  assert.deepEqual(p.changes.map(({ field, after }) => [field, after]), [
    ['name', '新分身'], ['role', ''], ['systemPrompt', '新提示'], ['note', '新备注'], ['thinking', 'high']
  ])
  assert.doesNotMatch(JSON.stringify(p), /private-preset|sharedWorkspace|workspaceKeys|backend/)
  assert.deepEqual(notices, [['agents:tune-changed']])
  assert.equal(writes, 0)
  assert.deepEqual(revisions.list('worker'), [])
  assert.deepEqual(new TeamEvolutionService(options).listTuneProposals().proposals, [])
  assert.deepEqual(fs.readdirSync(dir), ['worker-tune.cjs'])
  p.changes[0].after = '篡改'
  assert.equal(list()[0].changes[0].after, '新分身')
  for (const invalid of [{ sender: {}, senderFrame: sender.mainFrame }, { sender, senderFrame: {} }, { sender }, { sender, senderFrame: null }]) {
    for (const [channel, ...params] of [['list'], ['save', p.id, p.baseVersion], ['discard', p.id]]) {
      assert.equal((await handlers.get('agents:tune-' + channel)(invalid, ...params)).ok, false)
    }
  }
  window = null
  assert.equal(invoke('list').ok, false)
  window = { webContents: sender }
  assert.equal((await invoke('save', p.id, p.baseVersion, { locked: false })).ok, false)
  assert.equal((await invoke('save', p.id, 'wrong')).stale, true)
  assert.equal((await invoke('save', 'missing', p.baseVersion)).stale, true)
  assert.equal(notices.length, 1)
  assert.equal(writes, 0)
  console.log('OK 内存提案隔离、最小投影、主窗主框架与基准校验')

  const discarded = await propose({ worker: 'worker', note: '放弃' })
  assert.deepEqual(await invoke('discard', discarded.id), { ok: true })
  assert.equal((await save(discarded)).stale, true)
  assert.equal((await invoke('discard', discarded.id)).ok, false)
  const stale = await propose({ worker: 'worker', note: '旧版本' })
  for (const [target, update] of [[team[2], { presetId: 'changed' }], [team[2], { locked: true }],
    [team[2], { ownerLeaderId: 'other' }], [team[0], { subordinates: [] }], [team[1], { name: '新分身' }]]) {
    const original = { ...target }
    Object.assign(target, update)
    assert.equal((await save(p)).stale, true)
    for (const key of Object.keys(update)) delete target[key]
    Object.assign(target, original)
  }
  assert.equal(writes, 0)
  assert.equal(notices.length, 4)
  failWrite = true
  await assert.rejects(service.saveTuneProposal(p.id, p.baseVersion), /模拟写入失败/)
  failWrite = false
  assert.deepEqual(revisions.list('worker'), [])
  assert.deepEqual(new AgentRevisionStore(dir).list('worker'), [])
  assert.equal(list().length, 2)
  assert.equal(notices.length, 4)
  const results = await Promise.all([save(p), save(p), save(stale)])
  assert.equal(results[0].ok, true)
  assert.equal(results[1].stale, true)
  assert.equal(results[2].stale, true)
  assert.equal(writes, 1)
  assert.equal(notices.length, 5)
  assert.deepEqual(list(), [stale])
  const saved = team.find((a) => a.id === worker.id)
  assert.equal(saved.name, '新分身')
  assert.equal(saved.role, undefined)
  assert.equal(saved.systemPrompt, '新提示')
  assert.equal(saved.note, '新备注')
  assert.equal(saved.thinking, 'high')
  assert.equal(saved.sharedWorkspace, true)
  assert.equal(saved.presetId, 'private-preset')
  assert.equal(revisions.list('worker').length, 1)
  assert.equal(revisions.list('worker')[0].actor.kind, 'user')
  assert.equal((await handlers.get('agents:rollback')(event, worker.id, results[0].revisionId)).ok, true)
  assert.deepEqual(team.find((a) => a.id === worker.id), worker)
  console.log('OK 放弃、版本与权限漂移、写入失败重试、并发单次保存、修订回滚')

  for (let i = 1; i < TUNE_PROPOSAL_CAP; i++) await propose({ worker: 'worker', note: String(i) })
  await reject({ worker: 'worker', note: '超额' })
  assert.equal(list().length, TUNE_PROPOSAL_CAP)
  assert.equal(writes, 2)
  assert.ok(notices.every((args) => args.length === 1 && args[0] === 'agents:tune-changed'))
  console.log('OK 内存提案容量有界')
} finally {
  delete globalThis.__workerTune
  fs.rmSync(dir, { recursive: true, force: true })
}

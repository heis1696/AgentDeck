import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const tempRoot = fs.realpathSync(os.tmpdir())
const fixture = fs.mkdtempSync(path.join(tempRoot, 'agentdeck-mcp-delivery-'))
assert.equal(path.dirname(fs.realpathSync(fixture)), tempRoot)
const repo = path.join(fixture, 'repo')
const version = 'b'.repeat(64)
const staleVersion = 'c'.repeat(64)
const inspectTool = 'agentdeck_inspect_delivery'
const applyTool = 'agentdeck_apply_delivery'
const mergeTool = 'agentdeck_merge_reviewed'
const reviewTool = 'agentdeck_submit_review'
const toolNames = new Set([inspectTool, applyTool])
const worker = { id: 'worker', name: '队员', backend: 'codex' }
const reports = Array.from({ length: 20 }, (_, index) => {
  const seq = index + 1
  return { seq, childId: 'child-' + seq, worker: worker.name, title: '交付 ' + seq, status: 'done',
    fullText: '报告', reviewable: true, expected: { runId: 'child-run-' + seq, status: 'done' } }
})
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8' })
const approved = new Set()
const reads = []
const writes = []
const writeFile = path.join(repo, 'note.txt')
const sources = seqs => seqs.map(seq => ({
  seq, branch: 'agentdeck/child-' + seq, baseSha: '1'.repeat(40), sourceSha: '2'.repeat(40), snapshotSha: '3'.repeat(40)
}))
const files = [
  { path: 'note.txt', seqs: [2], status: 'add', action: 'direct' },
  { path: 'conflict.txt', seqs: [1], status: 'modify', action: 'conflict', conflicts: [{ start: 7, end: 11 }] }
]
const mergeResults = [
  { seq: 2, status: 'fallback_dirty', message: '保留来源' },
  { seq: 1, status: 'fallback_conflict', message: '冲突', conflictFiles: ['conflict.txt'] },
  { seq: 3, status: 'waiting', message: '待处理' }
]

let server
try {
  fs.mkdirSync(repo)
  assert.equal(path.dirname(fs.realpathSync(repo)), fixture)
  git('init', '-q')
  assert.equal(fs.realpathSync(git('rev-parse', '--show-toplevel').trim()), fs.realpathSync(repo))
  const load = async (source, name) => {
    const outfile = path.join(fixture, name + '.cjs')
    await build({ entryPoints: [source], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
    return import(pathToFileURL(outfile).href)
  }
  const [{ McpDelegationServer }, { createRunFeedbackState }] = await Promise.all([
    load('src/main/mcp-delegation-server.ts', 'mcp'),
    load('src/main/execution/feedback-store.ts', 'feedback')
  ])
  server = new McpDelegationServer()

  const basePorts = {
    dispatchWorker: async () => ({ ok: false, error: 'stub' }),
    submitReview: ({ seq, verdict }) => {
      if (verdict === 'pass') approved.add(seq)
      else approved.delete(seq)
      return { ok: true }
    },
    mergeReviewed: async () => ({ ok: true, remaining: 3, results: mergeResults }),
    matchesChildVersion: (id, expected) => id !== 'stale-child' && expected.runId === 'child-run-' + id.slice('child-'.length)
  }
  let inspectOverride
  let applyOverride
  const inspectPort = async request => {
    reads.push(request)
    if (inspectOverride) return inspectOverride(request)
    const seqs = request.selections.map(selection => selection.seq)
    if (request.version && request.version !== version) return { ok: false, stale: true, error: '版本已变化，请重新检查。' }
    return {
      ok: true, version, targetBranch: 'main', targetSha: '4'.repeat(40), sources: sources(seqs), files,
      total: 2, nextOffset: request.limit === 1 ? 1 : undefined,
      ...(request.view !== 'summary' ? { content: [{ seq: seqs[0], branch: 'agentdeck/child-' + seqs[0],
        path: request.files[0], view: request.view, text: '示例文件' }] } : {}),
      ...(seqs.every(seq => approved.has(seq)) ? { apply: { seqs, version, mode: 'partial' } } : {})
    }
  }
  const applyPort = async request => {
    writes.push(request)
    if (applyOverride) return applyOverride(request)
    assert.equal(request.version, version)
    assert.ok(request.selections.every(({ seq }) => approved.has(seq)))
    assert.equal(fs.realpathSync(path.dirname(writeFile)), fs.realpathSync(repo))
    fs.writeFileSync(writeFile, 'applied ' + request.mode + '\n')
    return { ok: true, applied: ['note.txt'], skipped: [], confirmations: [] }
  }

  async function rpc(endpoint, method, params = {}) {
    const response = await fetch(endpoint.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + endpoint.token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    })
    assert.equal(response.status, 200)
    const json = await response.json()
    assert.ok(json.result, JSON.stringify(json.error))
    return json.result
  }
  async function call(endpoint, name, args) {
    const result = await rpc(endpoint, 'tools/call', { name, arguments: args })
    return { isError: result.isError, payload: JSON.parse(result.content[0].text) }
  }
  async function success(endpoint, name, args) {
    const result = await call(endpoint, name, args)
    assert.equal(result.isError, false, JSON.stringify(result.payload))
    assert.equal(result.payload.ok, true)
    return result.payload
  }
  async function rejected(endpoint, name, args, error) {
    const result = await call(endpoint, name, args)
    assert.equal(result.isError, true, name + ' ' + JSON.stringify(args))
    assert.equal(result.payload.ok, false)
    if (error) assert.match(result.payload.error, error)
    return result.payload
  }

  async function register(taskId, { snapshot = {}, ports = {}, availableReports = reports } = {}) {
    const runId = taskId + '-run'
    const feedbackState = createRunFeedbackState(taskId, runId)
    feedbackState.registry.registerDelegateBatch(availableReports.map(report => ({ ownerRunId: runId, ...report })))
    const snap = {
      taskId, title: taskId, roleKind: 'leader', workspaceKind: 'main-workspace', workdir: repo, subordinates: [worker],
      consultPeers: [], remainingRounds: 1, currentDepth: 0, maxDepth: 2, spawnsSuspended: false,
      canConsult: false, canInvestigate: false, canHandoff: false, ...snapshot
    }
    const binding = {
      taskId, runId, feedbackState, isActive: () => true, getInstructions: () => '', getContextSnapshot: () => snap,
      ...basePorts, inspectDelivery: inspectPort, applyDelivery: applyPort, ...ports
    }
    const endpoint = await server.registerRun(binding)
    const { tools } = await rpc(endpoint, 'tools/list')
    return { binding, endpoint, feedbackState, tools, snap }
  }

  const ordinary = await register('ordinary', { availableReports: [
    ...reports,
    { ...reports[0], seq: 21, childId: 'other-owner', ownerRunId: 'old-run' },
    { ...reports[0], seq: 22, childId: 'observed-child', recoveryMode: 'observe' },
    { ...reports[0], seq: 23, childId: 'transferred', expected: { deliveryVersion: version } },
    { ...reports[0], seq: 24, childId: 'stale-child' },
    { ...reports[0], seq: 25, childId: 'closed-window', reviewable: false },
    { ...reports[0], seq: 26, childId: 'child-26', ownerRunId: undefined,
      expected: { runId: 'child-run-26', status: 'done', delegateOwnerRunId: 'old-run' } }
  ] })
  const { endpoint, feedbackState } = ordinary
  const deliveryTools = ordinary.tools.filter(tool => toolNames.has(tool.name))
  assert.deepEqual(deliveryTools.map(tool => tool.name), [inspectTool, applyTool])
  assert.ok(endpoint.toolNames.includes(inspectTool) && endpoint.toolNames.includes(applyTool))
  for (const tool of deliveryTools) {
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.deepEqual(tool.inputSchema.oneOf, [{ required: ['seq'] }, { required: ['seqs'] }])
    assert.equal(tool.inputSchema.properties.seqs.uniqueItems, true)
    console.log('schema ' + tool.name + ' json=' + (Buffer.byteLength(JSON.stringify(tool)) + 1)
      + ' schema=' + Buffer.byteLength(JSON.stringify(tool.inputSchema)) + ' desc=' + Buffer.byteLength(tool.description))
  }
  const { tools: oldTools, endpoint: oldEndpoint } = await register('old', {
    ports: { inspectDelivery: undefined, applyDelivery: undefined }
  })
  assert.deepEqual(oldTools, ordinary.tools.filter(tool => !toolNames.has(tool.name)))
  const readOnly = await register('inspect-only', { ports: { applyDelivery: undefined } })
  assert.deepEqual(readOnly.tools.filter(tool => toolNames.has(tool.name)).map(tool => tool.name), [inspectTool])
  const applyOnly = await register('apply-only', { ports: { inspectDelivery: undefined } })
  assert.deepEqual(applyOnly.tools.filter(tool => toolNames.has(tool.name)).map(tool => tool.name), [applyTool])

  for (const [name, opts] of [
    ['worker', { snapshot: { roleKind: 'worker' } }],
    ['solo', { snapshot: { roleKind: 'solo' } }],
    ['no-team', { snapshot: { subordinates: [] } }],
    ['readonly', { snapshot: { readOnlyWorkspace: true } }],
    ['team-snapshot', { snapshot: { teamCollab: { role: 'captain' } } }],
    ['team-port', { ports: { teamCollab: { role: 'captain' } } }]
  ]) {
    const session = await register(name, opts)
    assert.ok(session.tools.every(tool => !toolNames.has(tool.name)), name)
    await rejected(session.endpoint, inspectTool, { seq: 1 }, /无权/)
    await rejected(session.endpoint, applyTool, { seq: 1, version }, /无权/)
  }
  await rejected(oldEndpoint, inspectTool, { seq: 1 }, /无权/)
  await rejected(oldEndpoint, applyTool, { seq: 1, version }, /无权/)
  await rejected(readOnly.endpoint, applyTool, { seq: 1, version }, /无权/)
  await rejected(applyOnly.endpoint, applyTool, { seq: 1, version }, /审核通过/)
  assert.equal(reads.length, 0)
  assert.equal(writes.length, 0)
  console.log('权限与工具暴露通过。旧端、联合攻坚、队员和无派单权限均未触发端口。')

  const invalidCommon = [
    null, [], '1', {}, { seq: 1, seqs: [1] }, { seq: null, seqs: [1] }, { seq: '1' }, { seq: 0 },
    { seq: -1 }, { seq: 1.5 }, { seq: Number.MAX_SAFE_INTEGER + 1 }, { seqs: [] }, { seqs: [2, 2] },
    { seqs: Array.from({ length: 21 }, (_, i) => i + 1) }, { seqs: [1, null] }, { seq: 1, childId: 'child-1' },
    { seq: 1, branch: 'agentdeck/child-1' }, { seq: 1, root: repo }, { seq: 1, __extra: true },
    JSON.parse('{"seq":1,"__proto__":{}}')
  ]
  for (const args of invalidCommon) {
    await rejected(endpoint, inspectTool, args)
    if (args && !Array.isArray(args) && typeof args === 'object') await rejected(endpoint, applyTool, { ...args, version })
  }
  const unsafePaths = ['../note.txt', '/note.txt', './note.txt', 'src//note.txt', 'src/./note.txt', 'src/../note.txt',
    'src/.GIT/config', 'C:note.txt', 'src\\note.txt', 'note.txt:ads', 'src/a\nb', 'src/', '\\\\srv\\note.txt']
  if (process.platform === 'win32') unsafePaths.push('src/CON.txt', 'src/dir. /note.txt', 'src/*')
  for (const invalidFiles of [[], ['note.txt', 'note.txt'], Array.from({ length: 101 }, (_, i) => 'file-' + i),
    ...unsafePaths.map(file => [file]), [1], null]) {
    await rejected(endpoint, inspectTool, { seq: 1, files: invalidFiles }, /files/)
    await rejected(endpoint, applyTool, { seq: 1, version, mode: 'files', files: invalidFiles }, /files/)
  }
  for (const args of [
    { view: 'unknown' }, { view: 'base' }, { view: null }, { limit: 0 }, { limit: 101 }, { limit: 1.1 },
    { limit: 32001, view: 'diff', files: ['note.txt'] }, { offset: -1 }, { offset: '1' }, { offset: 1 },
    { offset: Number.MAX_SAFE_INTEGER + 1, version }, { version: 'B'.repeat(64) }, { version: version + '\n' }
  ]) await rejected(endpoint, inspectTool, { seq: 1, ...args })
  for (const args of [
    {}, { version: null }, { version: 'B'.repeat(64) }, { version, mode: 'other' }, { version, mode: 'files' },
    { version, mode: 'safe', files: ['note.txt'] }, { version, mode: 'partial', files: ['note.txt'] }, { version, offset: 0 }
  ]) await rejected(endpoint, applyTool, { seq: 1, ...args })
  for (const seq of [21, 22, 25, 90]) await rejected(endpoint, inspectTool, { seqs: [1, seq] }, /审核窗口/)
  await rejected(endpoint, inspectTool, { seq: 23 }, /转接/)
  await rejected(endpoint, applyTool, { seq: 23, version }, /转接/)
  await rejected(endpoint, inspectTool, { seq: 24 }, /报告版本/)
  await rejected(endpoint, inspectTool, { seqs: [1, 26] }, /交付归属/)
  await rejected(endpoint, applyTool, { seq: 26, version }, /交付归属/)
  const missingMatcher = await register('no-version-matcher', { ports: { matchesChildVersion: undefined } })
  await rejected(missingMatcher.endpoint, inspectTool, { seq: 1 }, /无法核验/)
  assert.equal(reads.length, 0)
  assert.equal(writes.length, 0)
  console.log('严格参数和单号归属通过。越权批次、转接、observe、换代和额外字段均未触发端口。')

  const preview = await success(endpoint, inspectTool, { seqs: [2, 1], limit: 1 })
  assert.equal(preview.version, version)
  assert.equal(preview.nextOffset, 1)
  assert.equal(preview.apply, undefined)
  assert.deepEqual(reads.at(-1), {
    selections: [reports[1], reports[0]].map(({ seq, childId, expected }) => ({ seq, childId, expected })),
    view: 'summary', limit: 1
  })
  const page = await success(endpoint, inspectTool, { seq: 2, offset: 1, version, view: 'merged', files: ['note.txt'], limit: 32000 })
  assert.equal(page.content[0].text, '示例文件')
  const maxFiles = Array.from({ length: 100 }, (_, i) => 'file-' + i)
  await success(endpoint, inspectTool, { seqs: reports.map(report => report.seq).reverse(), limit: 100, files: maxFiles })
  assert.equal(reads.at(-1).selections.length, 20)
  assert.equal(reads.at(-1).selections[0].seq, 20)
  assert.deepEqual(reads.at(-1).files, maxFiles)
  console.log('单单、20 单有序批量、100 文件过滤及带版本正文分页通过。')

  await rejected(endpoint, applyTool, { seqs: [2, 1], version }, /审核通过/)
  await success(endpoint, reviewTool, { seq: 2, verdict: 'pass' })
  await rejected(endpoint, applyTool, { seqs: [2, 1], version }, /审核通过/)
  await success(endpoint, reviewTool, { seq: 1, verdict: 'pass' })
  server.drainRoundFeedbackActions(ordinary.binding.taskId, ordinary.binding.runId)
  assert.equal(feedbackState.actions.reviews.length, 0)
  const applyArgs = (await success(endpoint, inspectTool, { seqs: [2, 1] })).apply
  assert.deepEqual(applyArgs, { seqs: [2, 1], version, mode: 'partial' })
  assert.equal((await success(readOnly.endpoint, inspectTool, { seq: 1 })).apply, undefined)
  assert.equal((await rejected(endpoint, inspectTool, { seq: 1, offset: 1, version: staleVersion }, /重新检查/)).stale, true)
  assert.equal((await rejected(endpoint, applyTool, { seqs: [2, 1], version: staleVersion }, /重新检查/)).stale, true)
  feedbackState.deliveryCheckActive = true
  assert.equal((await success(endpoint, inspectTool, { seq: 2 })).apply, undefined)
  await rejected(endpoint, applyTool, { seq: 2, version }, /交付核对回合/)
  await rejected(endpoint, mergeTool, {}, /交付核对回合/)
  feedbackState.deliveryCheckActive = false
  feedbackState.awaitingUserQuestion = true
  await rejected(endpoint, applyTool, { seq: 2, version }, /只允许检查/)
  feedbackState.awaitingUserQuestion = false
  const beforeWrite = git('status', '--porcelain')
  assert.equal(beforeWrite, '')
  assert.equal(writes.length, 0)
  await success(endpoint, applyTool, { seq: 2, version })
  assert.equal(writes.at(-1).mode, 'safe')
  assert.equal(fs.readFileSync(writeFile, 'utf8'), 'applied safe\n')
  await success(endpoint, applyTool, applyArgs)
  assert.deepEqual(writes.at(-1).selections.map(item => item.seq), [2, 1])
  await success(endpoint, applyTool, { seqs: [2, 1], version, mode: 'files', files: ['note.txt'] })
  assert.equal(fs.readFileSync(writeFile, 'utf8'), 'applied files\n')
  assert.deepEqual(writes.at(-1).files, ['note.txt'])
  assert.match(git('status', '--porcelain'), /^\?\? note\.txt/m)
  console.log('审核前写闸、审核跨回合、过期版本、核对和待答写闸通过。授权桩实际在临时 Git 仓库写入 note.txt。')

  const stableWrites = writes.length
  inspectOverride = async () => { throw new Error('private detail\n at hidden-stack') }
  const inspectError = await rejected(endpoint, inspectTool, { seq: 1 }, /检查未完成/)
  assert.doesNotMatch(JSON.stringify(inspectError), /private|hidden-stack/)
  const mergeFailure = await success(endpoint, mergeTool, {})
  assert.deepEqual(mergeFailure.results, mergeResults)
  assert.deepEqual(mergeFailure.deliveryCheck.inspect, { seqs: [2, 1] })
  assert.equal(mergeFailure.deliveryCheck.ok, false)
  inspectOverride = async () => new Promise(() => {})
  const timeout = await success(endpoint, mergeTool, {})
  assert.deepEqual(timeout.results, mergeResults)
  assert.match(timeout.deliveryCheck.hint, /等待/)
  inspectOverride = undefined
  const merge = await success(endpoint, mergeTool, {})
  assert.deepEqual(merge.results, mergeResults)
  assert.equal(merge.remaining, 3)
  assert.deepEqual(merge.deliveryCheck.sources, sources([2, 1]))
  assert.deepEqual(merge.deliveryCheck.files.map(file => file.action), ['direct', 'conflict'])
  assert.deepEqual(merge.deliveryCheck.files[1].conflicts, [{ start: 7, end: 11 }])
  assert.deepEqual(merge.deliveryCheck.inspect, { seqs: [2, 1], version })
  assert.deepEqual(merge.deliveryCheck.apply, applyArgs)
  assert.equal(reads.at(-1).limit, 100)
  inspectOverride = async ({ selections }) => ({
    ok: true, version, targetBranch: 'main', targetSha: '4'.repeat(40),
    sources: sources(selections.map(item => item.seq)),
    files: [{ ...files[0], path: '长'.repeat(5000) },
      ...Array.from({ length: 19 }, (_, i) => ({ ...files[0], path: 'safe-' + i })), files[1]], total: 21
  })
  const capped = (await success(endpoint, mergeTool, {})).deliveryCheck
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(capped)) <= 6000)
  assert.ok(capped.files.length <= 12)
  assert.deepEqual(capped.files.find(file => file.path === 'conflict.txt').conflicts, [{ start: 7, end: 11 }])
  const oldMerge = await success(oldEndpoint, mergeTool, {})
  assert.deepEqual(oldMerge.results, mergeResults)
  assert.equal(oldMerge.deliveryCheck, undefined)
  assert.equal(writes.length, stableWrites)
  console.log('审核合入回退返回基线、快照、安全项、冲突行区间和可复制参数。异常和等待均保留原结果，回退未调用写端口。')

  inspectOverride = async request => {
    feedbackState.deliveryCheckActive = true
    const seqs = request.selections.map(item => item.seq)
    return { ok: true, version, files, total: 2, sources: sources(seqs),
      apply: { seqs, version, mode: 'partial' } }
  }
  await rejected(endpoint, applyTool, { seq: 2, version }, /回合只允许检查/)
  assert.equal(writes.length, stableWrites)
  feedbackState.deliveryCheckActive = false
  inspectOverride = undefined
  applyOverride = async () => ({ ok: false, error: '锁定失败\n at hidden-stack', backupPath: '.agentdeck/backup', residual: ['note.txt'] })
  const handled = await rejected(endpoint, applyTool, { seq: 2, version }, /^锁定失败$/)
  assert.deepEqual(handled.residual, ['note.txt'])
  assert.equal(handled.backupPath, '.agentdeck/backup')
  applyOverride = async () => { throw new Error('private detail\n at hidden-stack') }
  const applyError = await rejected(endpoint, applyTool, { seq: 2, version }, /先检查交付/)
  assert.doesNotMatch(JSON.stringify(applyError), /private|hidden-stack/)
  applyOverride = undefined
  const newRunId = 'ordinary-rebound'
  const rebound = await server.rebindOrRegisterRun({
    ...ordinary.binding, runId: newRunId, feedbackState: createRunFeedbackState(ordinary.binding.taskId, newRunId)
  })
  assert.equal(rebound.token, endpoint.token)
  await rejected(rebound, inspectTool, { seq: 2 }, /审核窗口/)
  await rejected(rebound, applyTool, { seq: 2, version }, /审核窗口/)
  console.log('运行重绑、预检期间回合切换、业务失败恢复字段及抛错去堆栈通过。')
} finally {
  await server?.close()
  assert.equal(path.dirname(fs.realpathSync(fixture)), tempRoot)
  fs.rmSync(fixture, { recursive: true, force: true })
}

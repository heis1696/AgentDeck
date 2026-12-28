import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const dir = await mkdtemp(join(tmpdir(), 'relay-mail-'))
try {
  await build({ entryPoints: ['src/main/relay-mail.ts', 'src/main/mcp-delegation-server/execute.ts', 'src/main/mcp-delegation-server/definitions.ts', 'src/main/runner/mcp-binding/index.ts'], external: ['electron'], outdir: dir, bundle: true, platform: 'node', format: 'esm', outExtension: { '.js': '.mjs' }, logLevel: 'silent' })
  const { readRelayMail, reportRelayProgress } = await import(pathToFileURL(join(dir, 'relay-mail.mjs')))
  const { executeToolCall } = await import(pathToFileURL(join(dir, 'mcp-delegation-server/execute.mjs')))
  const { buildToolDefinitions } = await import(pathToFileURL(join(dir, 'mcp-delegation-server/definitions.mjs')))
  const { createMcpRunBinding } = await import(pathToFileURL(join(dir, 'runner/mcp-binding/index.mjs')))
  const root = { id: 'root', status: 'running', runId: 'r1', requestSpanId: 'rs', relayProgress: { requirementVersion: 1 }, relayMessages: [] }
  const child = { id: 'child', parentTaskId: 'root', status: 'running', runId: 'c1', requestSpanId: 'cs', delegateSourceRunId: 'r1' }
  const tasks = new Map([[root.id, root], [child.id, child]])
  const store = { get: id => tasks.get(id), list: () => [...tasks.values()], transaction: fn => fn({ get: id => tasks.get(id), update: (id, patch) => Object.assign(tasks.get(id), patch) }) }
  const claim = task => ({ taskId: task.id, runId: task.runId })
  const pushed = []
  const makeEntry = (task, roleKind) => {
    const liveness = { resolveSessionCollabProtocol: () => 'legacy', ensureRunFeedbackState: () => ({ phase: 'active' }), isCurrentRun: () => true, dispatchRecovery: {}, delegateLedger: {} }
    const groups = { liveness, liveContext: { store }, askUser: { pushTask: id => pushed.push(id) }, relay: { store }, contextSnapshot: {}, dispatch: {}, followUp: {}, review: {}, familyNotes: {}, memory: {}, teamEvolution: {}, councilBorrow: {} }
    const binding = createMcpRunBinding({ taskId: task.id, claim: claim(task), backend: {} }, groups)
    binding.onActivity = undefined
    binding.getContextSnapshot = () => ({ roleKind })
    return { active: true, initialSubordinates: [], initialConsultPeers: [], binding }
  }
  const worker = makeEntry(child, 'worker'), leader = makeEntry(root, 'leader')
  const names = buildToolDefinitions(worker).map(t => t.name)
  assert(names.includes('agentdeck_read_guidance') && names.includes('agentdeck_report_progress'))
  const call = (entry, name, args) => executeToolCall(entry, name, args)
  const report = { id: 'p1', action: 'blocker', content: 'blocked', requirementVersion: 1 }
  assert.equal((await call(worker, 'agentdeck_report_progress', report)).payload.ok, true)
  assert.deepEqual(pushed, ['root'])
  assert.equal((await call(worker, 'agentdeck_report_progress', report)).payload.deduped, true)
  assert.equal((await call(leader, 'agentdeck_read_guidance', {})).payload.messages.length, 1)
  await call(leader, 'agentdeck_read_guidance', { ackIds: ['p1'] })
  assert.equal(root.relayMessages[0].receipts[0].state, 'delivered')
  const guide = id => ({ id, taskId: 'root', runId: 'r1', requestSpanId: 'rs', requirementVersion: 1, action: 'guide', content: id, at: 1, receipts: [{ taskId: 'child', runId: 'c1', requestSpanId: 'cs', state: 'queued', at: 1 }] })
  root.relayMessages.push(guide('g1'), guide('g2'))
  assert.equal((await call(worker, 'agentdeck_read_guidance', {})).payload.messages.length, 2)
  await call(worker, 'agentdeck_read_guidance', { ackIds: ['g1'] })
  assert.equal(root.relayMessages.find(m => m.id === 'g2').receipts[0].state, 'queued')
  root.relayProgress.requirementVersion = 2
  await call(worker, 'agentdeck_read_guidance', { ackIds: ['g2'] })
  assert.equal(root.relayMessages.find(m => m.id === 'g2').receipts[0].state, 'queued')
  assert.equal((await call(worker, 'agentdeck_report_progress', { ...report, id: 'stale' })).payload.ok, false)
  root.relayMessages.push({ ...guide('forged'), taskId: 'child', requirementVersion: 2 })
  assert.equal((await call(worker, 'agentdeck_read_guidance', {})).payload.messages.length, 0)
  child.delegateOwnerRunId = 'old'
  assert.equal((await call(worker, 'agentdeck_read_guidance', {})).payload.ok, false)
  assert.equal((await call(worker, 'agentdeck_report_progress', { ...report, id: 'p2' })).payload.ok, false)
  assert.equal((await call(leader, 'agentdeck_report_progress', report)).payload.ok, false)
  console.log('relay mail MCP simulation passed')
} finally { await rm(dir, { recursive: true, force: true }) }


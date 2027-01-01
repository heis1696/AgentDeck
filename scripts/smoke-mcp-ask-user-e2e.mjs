import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-ask-user-e2e')
fs.mkdirSync(bundleDir, { recursive: true })
async function bundle(src, name) {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, src)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}
const [{ TaskStore }, { TaskRunner }, { requeueForFreshRun }] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/task-lifecycle.ts', 'task-lifecycle.cjs')
])
const store = new TaskStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ask-user-e2e-')))
const questions = [
  { question: '选择颜色', options: [{ label: '红色' }, { label: '蓝色', recommended: true }] },
  { question: '选择功能', options: [{ label: '搜索' }, { label: '导出' }], multiSelect: true, allowCustom: true }
]
let answerId, feedback, handoffs = 0
async function rpc(endpoint, method, params = {}) {
  const r = await fetch(endpoint.url, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${endpoint.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
  return (await r.json()).result
}
const backend = {
  id: 'askfake', label: 'Ask fake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
  async probe() { return { ok: true } },
  async start({ prompt, events, turn, mcpEndpoint }) {
    const list = await rpc(mcpEndpoint, 'tools/list')
    const hasTool = list.tools.some(t => t.name === 'agentdeck_ask_user')
    if (prompt.includes('role-probe')) {
      assert.equal(hasTool, false)
      const denied = await rpc(mcpEndpoint, 'tools/call', { name: 'agentdeck_ask_user', arguments: { questions } })
      assert.equal(denied.isError, true)
      const deniedPayload = JSON.parse(denied.content[0].text)
      assert.equal(deniedPayload.ok, false)
      assert.equal(deniedPayload.accepted, false)
      assert.equal(typeof deniedPayload.error, 'string')
      queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, turn); events.onTurnEnd({ ok: true, response: 'done' }, turn) })
      return { sessionId: 'role-probe', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
    assert(hasTool)
    if (prompt.includes('fresh-run-without-question')) {
      const text = 'fresh reply'
      queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text }, turn); events.onTurnEnd({ ok: true, response: text }, turn) })
      return { sessionId: 'fresh-session', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
    let r = await rpc(mcpEndpoint, 'tools/call', { name: 'agentdeck_ask_user', arguments: { questions: [{ question: 'bad', options: [] }] } })
    assert.equal(r.isError, true)
    const badPayload = JSON.parse(r.content[0].text)
    assert.equal(badPayload.ok, false)
    assert.equal(badPayload.accepted, false)
    r = await rpc(mcpEndpoint, 'tools/call', { name: 'agentdeck_ask_user', arguments: { title: '请选择', questions } })
    const payload = JSON.parse(r.content[0].text)
    assert.equal(payload.ok, true)
    assert.equal(payload.accepted, true)
    assert.equal(typeof payload.nextStep, 'string')
    assert.equal(payload.status, 'waiting_user')
    answerId = payload.questionId
    queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: '等待选择' }, turn); events.onTurnEnd({ ok: true, response: '等待选择' }, turn) })
    return { sessionId: 'ask-session', turnScoped: true, async send(content, nextTurn) {
      feedback = content
      queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: '完成' }, nextTurn); events.onTurnEnd({ ok: true, response: '完成' }, nextTurn) })
    }, async stop() {}, async close() {} }
  }
}
const runner = new TaskRunner(store, new Map([['askfake', backend]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
runner.attachContinue(() => { handoffs++; return { id: 'next' } })
runner.attachTeam(() => [{ id: 'leader', name: 'Leader', backend: 'askfake', subordinates: ['worker'] }, { id: 'worker', name: 'Worker', backend: 'askfake' }])
async function waitDone(id) {
  for (let n = 0; n < 500; n++) { const t = store.get(id); if (t?.status === 'done' || t?.status === 'failed') return t; await new Promise(r => setTimeout(r, 20)) }
  throw Error('timeout')
}
const task = store.create({ title: 'ask', prompt: 'ask', workdir: '', backend: 'askfake' })
runner.enqueue(task)
let finished = await waitDone(task.id)
assert.equal(finished.status, 'done')
assert.equal(finished.pendingQuestion.status, 'pending')
assert.equal(handoffs, 0)
assert(store.readEvents(task.id).some(e => e.type === 'agentdeck.action' && e.data?.action?.kind === 'ask_user'))
let result = await runner.answerUserQuestion(task.id, { questionId: answerId, action: 'submit', answers: [{ selected: ['蓝色'] }, { selected: ['搜索'], custom: '其他' }] })
assert.equal(result.ok, true, result.error)
finished = await waitDone(task.id)
assert.equal(finished.pendingQuestion.status, 'answered')
assert(feedback.includes('蓝色') && feedback.includes('搜索') && feedback.includes('其他'))
// A rejected follow-up must restore the card for retry.
const task2 = store.create({ title: 'rollback', prompt: 'ask', workdir: '', backend: 'askfake' })
runner.enqueue(task2)
await waitDone(task2.id)
const savedFollowUp = runner.followUp
runner.followUp = async () => ({ ok: false, error: 'injected' })
result = await runner.answerUserQuestion(task2.id, { questionId: answerId, action: 'submit', answers: [{ selected: ['蓝色'] }, { selected: ['搜索'] }] })
assert.equal(result.ok, false)
assert.equal(store.get(task2.id).pendingQuestion.status, 'pending')
runner.followUp = savedFollowUp
result = await runner.followUp(task2.id, '普通追问', { wait: false })
assert.equal(result.ok, true, result.error)
assert.equal(store.get(task2.id).pendingQuestion.status, 'cancelled')
await waitDone(task2.id)
const task3 = store.create({ title: 'cancel', prompt: 'ask', workdir: '', backend: 'askfake' })
runner.enqueue(task3)
await waitDone(task3.id)
await runner.cancel(task3.id)
assert.equal(store.get(task3.id).pendingQuestion.status, 'cancelled')
const leader = store.create({ title: 'leader', prompt: 'ask', workdir: '', backend: 'askfake', agentId: 'leader' })
runner.enqueue(leader)
const leaderDone = await waitDone(leader.id)
assert.equal(leaderDone.status, 'done', leaderDone.error)
assert.equal(leaderDone.pendingQuestion.status, 'pending')
const skipped = await runner.answerUserQuestion(leader.id, { questionId: answerId, action: 'cancel' })
assert.equal(skipped.ok, true)
assert.equal(store.get(leader.id).pendingQuestion.status, 'cancelled')
for (const props of [
  { officeAgentId: 'office' },
  { parentTaskId: task.id },
  { council: { councilId: 'c', memberId: 'm', memberName: 'member', rolePrompt: 'review' } }
]) {
  const probe = store.create({ title: 'role probe', prompt: 'role-probe', workdir: '', backend: 'askfake', ...props })
  runner.enqueue(probe)
  const completed = await waitDone(probe.id)
  assert.equal(completed.status, 'done', completed.error)
}
const rerun = store.create({ title: 'fresh requeue', prompt: 'ask', workdir: '', backend: 'askfake' })
runner.enqueue(rerun)
const beforeRerun = await waitDone(rerun.id)
assert.equal(beforeRerun.status, 'done', beforeRerun.error)
assert.equal(beforeRerun.pendingQuestion?.status, 'pending')
const waitingForAnswer = event => event.kind === 'status' && event.text?.includes('等待选择提交后继续')
const oldEvents = store.readEvents(rerun.id)
assert(oldEvents.some(waitingForAnswer))
store.update(rerun.id, { prompt: 'fresh-run-without-question' })
const requeued = await requeueForFreshRun({ store, runner }, rerun.id, 'start')
assert.equal(requeued.ok, true, requeued.error)
runner.enqueue(requeued.task)
const fresh = await waitDone(rerun.id)
assert.equal(fresh.status, 'done', fresh.error)
const freshEvents = store.readEvents(rerun.id, oldEvents.at(-1).seq)
assert(freshEvents.some(event => event.kind === 'final' && event.text === 'fresh reply'))
assert.equal(freshEvents.some(waitingForAnswer), false, 'fresh reply must not announce a wait for the old question')
assert.equal(fresh.pendingQuestion, undefined)

await runner.shutdown()
console.log('✅ MCP ASK USER E2E PASSED')

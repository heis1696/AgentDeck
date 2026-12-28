import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const temp = mkdtempSync(join(tmpdir(), 'agentdeck-relay-discussion-'))
try {
  const bundle = join(temp, 'discussion.cjs')
  await build({
    stdin: {
      contents: ['relay-discussion', 'relay-archive'].map(name => `export * from './src/main/${name}'`).join('\n'),
      resolveDir: process.cwd(), loader: 'ts'
    },
    bundle: true, platform: 'node', outfile: bundle
  })
  const { RelayDiscussion, buildRelayArchive } = createRequire(import.meta.url)(bundle)
  const workspace = process.platform === 'win32' ? 'c:\\work\\review' : '/work/review'
  const key = ['fixture', 'credential'].join('-')
  const task = (id, prompt, extra) => ({
    id, prompt, title: id, status: 'done', issueId: 'issue', workdir: workspace, createdAt: 1,
    backend: 'codex', agentId: 'lead', ...extra
  })
  const root = task('root', 'Original requirement')
  const middle = task('middle', 'Different stage brief', { continuesFrom: root.id })
  const stage = task('stage', 'Selected stage acceptance', {
    continuesFrom: middle.id,
    relayPlans: [{ runId: 'old', at: 3, plan: 'Selected stage plan', reason: 'scope' }]
  })
  const head = task('head', 'GENERATED_TRANSFER_HIDDEN', {
    continuesFrom: stage.id, status: 'running', runId: 'run', workVersion: 'work', requestSpanId: 'request',
    executionOwner: { token: 'PRIVATE_OWNER', pid: 123, instance: 'instance' },
    transfer: { fromTaskId: stage.id, fromBackend: 'claude', toBackend: 'codex', transferredAt: 4, userInstruction: 'Explicit transfer supplement' }
  })
  const child = task('child', 'CHILD_PROMPT_HIDDEN', { parentTaskId: head.id })
  const chain = [root, middle, stage, head]
  const events = new Map([
    [middle.id, [
      { seq: 1, ts: 1, kind: 'text', text: 'OTHER_STAGE_LOG_HIDDEN' },
      { seq: 2, ts: 2, kind: 'user', text: 'phase 2 OTHER_STAGE_REVISION_HIDDEN', data: { relayOrigin: 'user' } }
    ]],
    [head.id, [
      { seq: 1, ts: 1, kind: 'user', text: 'AUTO_FEEDBACK_HIDDEN', data: { relayOrigin: 'system' } },
      { seq: 2, ts: 2, kind: 'user', text: `Latest requirement. ${key} OPENAI_API_KEY=ASSIGNMENT_HIDDEN`, data: { relayOrigin: 'user' } },
      { seq: 3, ts: 3, kind: 'text', text: 'RAW_ASSISTANT_HIDDEN' },
      { seq: 4, ts: 4, kind: 'tool', text: 'RAW_TOOL_HIDDEN', data: { args: 'RAW_TOOL_ARGS_HIDDEN' } }
    ]]
  ])
  const archive = () => buildRelayArchive({ chain }, new Map([...chain, child].map(item => [item.id, item])),
    (id, after, limit) => (events.get(id) ?? []).filter(event => event.seq > after).slice(0, limit))
  const agent = (id, extra) => ({ id, name: id, backend: 'codex', color: 'blue', model: 'model', presetId: 'api', ...extra })
  const lead = agent('lead', {
    systemPrompt: 'AGENT_PERSONA_HIDDEN', attachedMcpServers: ['MCP_HIDDEN'],
    consultants: ['scoped', 'foreign', 'disabled', 'unconfigured', 'wrong-workspace', 'other', 'insecure', 'userinfo', 'query', 'local']
  })
  const scoped = agent('scoped', { derivedFrom: 'prototype', ownerLeaderId: 'lead', workspaceKeys: [workspace] })
  const other = agent('other', { model: 'different-model', presetId: 'messages' })
  const agents = [
    lead, scoped, other, agent('prototype'), agent('another-lead'),
    agent('foreign', { derivedFrom: 'prototype', ownerLeaderId: 'another-lead' }),
    agent('disabled', { disabled: true }), agent('unconfigured', { presetId: undefined }),
    agent('wrong-workspace', { workspaceKeys: ['/work/other'] }),
    ...['insecure', 'userinfo', 'query', 'local'].map(id => agent(id, { presetId: id }))
  ]
  const preset = (id, baseURL, protocol) => ({ id, name: id, baseURL, apiKey: key, protocol, createdAt: 1 })
  const api = preset('api', 'https://example.invalid/v1')
  const presets = [
    api, preset('messages', 'https://messages.example.invalid', 'anthropic'),
    preset('insecure', 'http://example.invalid'), preset('userinfo', 'https://user:pass@example.invalid'),
    preset('query', 'https://example.invalid/v1?auth=value'), preset('local', 'http://localhost:4321/custom')
  ]
  let outbound = false
  let policyRevision = 'policy-1'
  const calls = []
  const promotions = []
  const deferred = () => {
    let resolve
    const promise = new Promise(done => { resolve = done })
    return { promise, resolve }
  }
  const openai = (text = 'Plain response') => Response.json({ choices: [{ message: { content: text } }] })
  let reply = () => openai()
  let promoteReply = async () => ({ ok: true })
  const ports = {
    resolve: () => ({ archive: archive(), agents, presets, outbound, policyRevision }),
    async promote(...args) {
      promotions.push(args)
      return promoteReply()
    }
  }
  const transport = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    return reply()
  }
  const service = new RelayDiscussion(ports, { fetch: transport, timeoutMs: 500 })
  const input = (overrides = {}, instance = service) => {
    const agentId = overrides.agentId ?? 'lead'
    return { taskId: head.id, stageTaskId: stage.id, agentId,
      revision: instance.models(head.id).find(model => model.agentId === agentId)?.revision,
      question: 'Review the decision in `C:\\Private Folder\\private.txt` and /work/review/private.ts', ...overrides }
  }
  const good = result => {
    assert.equal(result.ok, true, result.error)
    return result.value
  }
  const bad = result => {
    assert.equal(result.ok, false)
    assert.equal(typeof result.error, 'string')
  }
  const preview = async (overrides, instance = service) => good(await instance.preview(input(overrides, instance)))
  const ask = (id, instance = service) => instance.ask({ id, confirmed: true })
  const promote = (id, instruction = 'Apply the chosen change') => service.promote({ id, instruction, confirmed: true })

  assert.deepEqual(service.models(head.id).map(model => model.agentId), ['lead', 'scoped', 'other', 'local'])
  assert.equal(service.models(head.id).at(-1).origin, 'http://127.0.0.1:4321')
  assert.deepEqual(service.models(root.id), [])
  scoped.ownerLeaderId = 'another-lead'
  assert.ok(!service.models(head.id).some(model => model.agentId === scoped.id))
  scoped.ownerLeaderId = 'lead'
  bad(await service.preview(input({ stageTaskId: head.id })))
  bad(await service.preview(input({ taskId: root.id })))
  bad(await service.preview(input({ question: 'x'.repeat(4001) })))
  const blocked = await preview()
  bad(await ask(blocked.id))
  assert.equal(calls.length, 0)

  outbound = true
  policyRevision = 'policy-2'
  const first = await preview()
  const exact = structuredClone(first.messages)
  const text = JSON.stringify(exact)
  for (const visible of ['Original requirement', 'Selected stage acceptance', 'Selected stage plan', 'Explicit transfer supplement', 'Latest requirement']) {
    assert.match(text, new RegExp(visible))
  }
  for (const hidden of ['_HIDDEN', key, 'private.ts', 'Private Folder', 'private.txt', 'Different stage brief', 'PRIVATE_OWNER', workspace]) {
    assert.ok(!text.includes(hidden), hidden)
  }
  assert.deepEqual(first.scope, { taskId: head.id, stageTaskId: stage.id, runId: 'run', requestSpanId: 'request',
    workVersion: 'work', requirementVersion: 4, planVersion: 3 })
  bad(await service.ask({ id: first.id, confirmed: 'true' }))
  bad(await promote(first.id))
  first.messages[1].content = 'CHANGED_OUTSIDE_SERVICE'
  const [answer, duplicate] = await Promise.all([ask(first.id), ask(first.id)])
  assert.deepEqual(good(answer), { answer: 'Plain response' })
  bad(duplicate)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].body, { model: 'model', messages: exact })
  assert.equal(calls[0].url, 'https://example.invalid/v1/chat/completions')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer ' + key)
  assert.equal(promotions.length, 0)

  const otherWindow = new RelayDiscussion(ports, { fetch: transport })
  bad(await ask(first.id, otherWindow))
  bad(await otherWindow.preview(input({ previousId: first.id }, otherWindow)))
  bad(await service.preview(input({ previousId: first.id, agentId: other.id })))
  bad(await service.preview(input({ previousId: first.id, stageTaskId: root.id })))
  const cancelledPreview = await preview({ previousId: first.id })
  good(await service.close(cancelledPreview.id))
  const next = await preview({ previousId: first.id, question: 'Follow-up one' })
  const parallel = await preview({ previousId: first.id, question: 'Duplicate continuation' })
  assert.deepEqual(next.messages.slice(-2), [
    { role: 'assistant', content: 'Plain response' }, { role: 'user', content: 'Follow-up one' }
  ])
  good(await ask(next.id))
  bad(await ask(parallel.id))
  const third = await preview({ previousId: next.id })
  good(await ask(third.id))
  const fourth = await preview({ previousId: third.id })
  good(await ask(fourth.id))
  bad(await service.preview(input({ previousId: fourth.id })))

  const promotion = deferred()
  promoteReply = () => promotion.promise
  bad(await service.promote({ id: first.id, instruction: 'Bad confirmation', confirmed: false }))
  const originalInstruction = '  Apply only the approved edits  '
  const sending = promote(first.id, originalInstruction)
  bad(await promote(first.id))
  assert.deepEqual(promotions[0], [first.id, first.scope, originalInstruction])
  promotion.resolve({ ok: true, warning: 'Queued' })
  assert.deepEqual(await sending, { ok: true, value: undefined, warning: 'Queued' })
  good(await service.close(fourth.id))
  bad(await promote(next.id))

  for (const [target, field, value] of [
    [head, 'runId', 'new-run'], [head, 'workVersion', 'new-work'], [head, 'requestSpanId', 'new-span'],
    [head, 'workdir', '/work/moved'], [head.executionOwner, 'token', 'new-owner'],
    [api, 'apiKey', ['new', key].join('-')], [api, 'baseURL', 'https://moved.example.invalid/v1'],
    [lead, 'model', 'new-model'], [lead, 'disabled', true], [lead, 'consultants', []],
    [stage.relayPlans[0], 'plan', 'Changed plan content']
  ]) {
    const draft = await preview({ agentId: field === 'consultants' ? scoped.id : lead.id })
    const before = calls.length
    const old = target[field]
    target[field] = value
    bad(await ask(draft.id))
    assert.equal(calls.length, before, field)
    target[field] = old
  }
  const revision = await preview()
  policyRevision = 'policy-3'
  bad(await ask(revision.id))
  const requirement = await preview()
  events.get(head.id).push({ seq: 5, ts: 5, kind: 'user', text: 'Another explicit change', data: { relayOrigin: 'user' } })
  bad(await ask(requirement.id))
  const earlierHead = await preview()
  const successor = task('successor', 'Next stage', { continuesFrom: head.id })
  chain.push(successor)
  bad(await ask(earlierHead.id))
  assert.deepEqual(service.models(head.id), [])
  chain.pop()
  const staleCompletion = await preview()
  good(await ask(staleCompletion.id))
  head.workVersion = 'stale'
  bad(await promote(staleCompletion.id))
  assert.equal(promotions.length, 1)
  head.workVersion = 'work'

  // Only text parts survive. Neither endpoint retries nor provider errors can
  // reveal credentials or send a second request.
  reply = () => Response.json({ content: [{ type: 'tool_use', text: 'TOOL_HIDDEN' }, { type: 'text', text: 'Text part' }] })
  const anthropic = await preview({ agentId: other.id })
  assert.equal(good(await ask(anthropic.id)).answer, 'Text part')
  assert.deepEqual(calls.at(-1).body.messages, anthropic.messages.slice(1))
  assert.equal(calls.at(-1).body.system, anthropic.messages[0].content)
  reply = () => openai('Local only')
  const local = await preview({ agentId: 'local' })
  good(await ask(local.id))
  assert.equal(calls.at(-1).url, 'http://127.0.0.1:4321/custom/chat/completions')
  for (const invalidReply of [
    () => Response.redirect('https://redirect.example.invalid/'),
    () => openai('x'.repeat(70_000)),
    () => Response.json({ choices: [{ message: { tool_calls: [{ id: 'ignored' }] } }] }),
    () => { throw new Error(key) }
  ]) {
    reply = invalidReply
    const draft = await preview()
    const before = calls.length
    const result = await ask(draft.id)
    bad(result)
    assert.equal(calls.length, before + 1)
    assert.ok(!result.error.includes(key))
  }

  for (const operation of ['close', 'dispose', 'timeout', 'revocation', 'late-run']) {
    const pending = deferred()
    reply = () => pending.promise
    const instance = operation === 'timeout' ? new RelayDiscussion(ports, { fetch: transport, timeoutMs: 12 }) : service
    const draft = await preview(undefined, instance)
    const waiting = ask(draft.id, instance)
    const { signal } = calls.at(-1).init
    if (operation === 'close') good(await service.close(draft.id))
    if (operation === 'dispose') service.dispose()
    if (operation === 'revocation') outbound = false
    if (operation === 'late-run') head.runId = 'replacement'
    if (operation === 'revocation' || operation === 'late-run') pending.resolve(openai('LATE_ANSWER'))
    bad(await waiting)
    if (['close', 'dispose', 'timeout'].includes(operation)) assert.equal(signal.aborted, true)
    pending.resolve(openai('LATE_ANSWER'))
    bad(await ask(draft.id, instance))
    bad(await instance.promote({ id: draft.id, instruction: 'Ignored', confirmed: true }))
    instance.dispose()
    outbound = true
    head.runId = 'run'
  }
  for (let i = 0; i < 16; i++) await preview()
  bad(await service.preview(input()))
  service.dispose()
  root.prompt = 'r'.repeat(1400)
  stage.prompt = 's'.repeat(1200)
  stage.relayPlans[0].plan = 'p'.repeat(1400)
  for (let seq = 6; seq < 12; seq++) {
    events.get(head.id).push({ seq, ts: seq, kind: 'user', text: 'u'.repeat(800), data: { relayOrigin: 'user' } })
  }
  reply = () => openai('a'.repeat(4500))
  let long = await preview({ question: 'q'.repeat(2000) })
  for (let round = 1; round <= 3; round++) {
    if (round > 1) long = await preview({ question: 'q'.repeat(2000), previousId: long.id })
    assert.equal(good(await ask(long.id)).answer.length, 4000)
  }
  bad(await service.preview(input({ question: 'q'.repeat(2000), previousId: long.id })))
  service.dispose()
  otherWindow.dispose()
  console.log('smoke-relay-discussion passed (simulated transport only)')
} finally {
  rmSync(temp, { recursive: true, force: true })
}

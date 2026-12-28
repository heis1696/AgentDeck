// Relay event index smoke: schema validation, real backend shapes, provenance,
// post-edit verification, EventLog anomalies, and 1/10/1000 scale read/timing checks.
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import assert from 'node:assert/strict'

const root = path.resolve(import.meta.dirname, '..')
const indexOutfile = path.join(root, 'out', 'smoke-relay-event-index.cjs')
const storeOutfile = path.join(root, 'out', 'smoke-relay-event-index-store.cjs')
const toolsOutfile = path.join(root, 'out', 'smoke-relay-event-index-tools.cjs')

await Promise.all([
  build({
    entryPoints: [path.join(root, 'src/main/relay-event-index.ts')],
    outfile: indexOutfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18'
  }),
  build({
    entryPoints: [path.join(root, 'src/main/store.ts')],
    outfile: storeOutfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron']
  }),
  build({
    entryPoints: [path.join(root, 'src/main/backends/cli-common.ts')],
    outfile: toolsOutfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18'
  })
])

const { indexRelayEvents, isRelayEventIndex } = await import(pathToFileURL(indexOutfile).href)
const { TaskStore } = await import(pathToFileURL(storeOutfile).href)
const { toolEvent } = await import(pathToFileURL(toolsOutfile).href)

const editMetaOutfile = path.join(root, 'out', 'smoke-relay-event-index-edit-meta.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/backends/edit-meta.ts')],
  outfile: editMetaOutfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})
const { parseEditMeta } = await import(pathToFileURL(editMetaOutfile).href)

function makeTask(overrides = {}) {
  return {
    id: 'task_1',
    title: '实现功能',
    prompt: '实现核心索引模块',
    workdir: '/repo',
    backend: 'codex',
    status: 'done',
    createdAt: 1000,
    eventCount: 0,
    ...overrides
  }
}

function makeMemoryReader(map) {
  let calls = 0
  const log = []
  const readEvents = (id, afterSeq, limit) => {
    calls++
    log.push({ id, afterSeq, limit })
    const all = map.get(id) ?? []
    const filtered = all.filter((e) => e.seq > afterSeq)
    return filtered.slice(0, limit)
  }
  return {
    readEvents,
    get calls() { return calls },
    reset() { calls = 0; log.length = 0 },
    log
  }
}

// ============================================================================
// 1. Strict snapshot validation: isRelayEventIndex
// ============================================================================
{
  const minimalEmpty = { taskId: 't1', count: 0, lastSeq: 0, facts: [], files: [], recent: [] }
  assert.equal(isRelayEventIndex(minimalEmpty), true, 'minimal empty original interface is valid')

  const minimalPopulated = {
    taskId: 't1',
    count: 3,
    lastSeq: 5,
    facts: [
      { seq: 2, ts: 100, text: '修改需求', kind: 'revision' },
      { seq: 5, ts: 200, text: 'Edit a.ts', kind: 'edit', file: 'a.ts', outcome: 'passed' }
    ],
    files: ['a.ts'],
    recent: [{ user: 'hi', assistant: 'ok' }],
    gap: 'missing seq 3-4'
  }
  assert.equal(isRelayEventIndex(minimalPopulated), true, 'minimal populated original interface is valid')

  const withOptionals = {
    taskId: 't1',
    count: 4,
    lastSeq: 4,
    facts: [
      { seq: 2, ts: 100, runId: 'r1', text: '取消导出', kind: 'revision', source: 'user', revocation: true, eventId: 'e2' },
      { seq: 3, ts: 110, runId: 'r1', text: 'Edit a.ts', kind: 'edit', file: 'a.ts', outcome: 'passed', source: 'tool', toolName: 'Edit', toolId: 'tu1', startedSeq: 2 },
      { seq: 4, ts: 120, runId: 'r1', text: 'Bash npm test', kind: 'tool', outcome: 'passed', source: 'tool', toolName: 'Bash', verifiesEdit: true }
    ],
    files: ['a.ts'],
    recent: [{ user: 'hi' }, { assistant: 'done' }],
    lastEditSeq: 3,
    lastVerificationSeq: 4,
    postEditVerification: 'passed',
    recentOpen: false,
    pendingTools: [{ toolId: 'p1', seq: 4, ts: 120, name: 'Bash', args: 'npm test', verifiesEdit: true }]
  }
  assert.equal(isRelayEventIndex(withOptionals), true, 'snapshot with valid optional fields is valid')

  const invalidCases = [
    null,
    undefined,
    42,
    'str',
    [],
    new Date(),
    new Map(),
    { ...minimalEmpty, taskId: '' },
    { ...minimalEmpty, taskId: '   ' },
    { ...minimalEmpty, count: -1 },
    { ...minimalEmpty, count: 1.5 },
    { ...minimalEmpty, count: Number.NaN },
    { ...minimalEmpty, lastSeq: -1 },
    { ...minimalEmpty, lastSeq: Number.POSITIVE_INFINITY },
    { ...minimalEmpty, count: 2, lastSeq: 0 },
    { ...minimalEmpty, count: 0, lastSeq: 2 }, // invalid without gap
    { ...minimalEmpty, count: 5, lastSeq: 3 }, // invalid without gap
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 3, ts: 1, text: 'x', kind: 'tool' }] }, // fact.seq > lastSeq without gap
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 0, ts: 1, text: 'x', kind: 'tool' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: -1, text: 'x', kind: 'tool' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: 'x', kind: 'bogus' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: '   ', kind: 'revision' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: 'x', kind: 'review', verdict: 'maybe' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: 'x', kind: 'tool', outcome: 'ok' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: 'x', kind: 'tool', source: 'alien' }] },
    { ...minimalEmpty, count: 2, lastSeq: 2, facts: [{ seq: 1, ts: 1, text: 'x', kind: 'tool', startedSeq: 2 }] },
    { ...minimalEmpty, files: [''] },
    { ...minimalEmpty, files: [123] },
    { ...minimalEmpty, recent: [{}] },
    { ...minimalEmpty, recent: [{ user: 123 }] },
    { ...minimalEmpty, gap: '' },
    { ...minimalEmpty, readError: 'oops' }, // readError requires gap
    { ...minimalEmpty, count: 2, lastSeq: 2, postEditVerification: 'done' },
    { ...minimalEmpty, count: 2, lastSeq: 2, lastEditSeq: 5 }, // exceeds lastSeq without gap
    { ...minimalEmpty, count: 2, lastSeq: 2, pendingTools: [{ toolId: '', seq: 1, ts: 1, name: 'x' }] }
  ]
  for (let i = 0; i < invalidCases.length; i++) {
    assert.equal(isRelayEventIndex(invalidCases[i]), false, `invalid snapshot case #${i} must be rejected`)
  }

  // Preserved post-truncation snapshot (fact.seq > lastSeq with gap) MUST be accepted.
  const preservedTruncated = {
    taskId: 't1',
    count: 2,
    lastSeq: 2,
    facts: [{ seq: 8, ts: 500, text: '旧修订', kind: 'revision', source: 'user' }],
    files: ['src/old.ts'],
    recent: [],
    gap: '事件日志已截断',
    lastEditSeq: 9
  }
  assert.equal(isRelayEventIndex(preservedTruncated), true, 'truncated snapshot preserving higher-seq facts with gap is valid')
  console.log('✓ strict isRelayEventIndex validation passed')
}

// ============================================================================
// 2. Real backend tool shapes, provenance, explicit relayOrigin & legacy heuristics
// ============================================================================
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-idx-'))
  try {
    const store = new TaskStore(tmp)
    const initialPrompt = '实现支付回调接口并补齐测试'
    const transferInstruction = '请接手上一任进度继续验证'
    const task = store.create({
      title: '支付回调',
      prompt: initialPrompt,
      workdir: tmp,
      backend: 'claude',
      transfer: {
        fromTaskId: 'prev_task',
        fromAgentId: 'a1',
        fromBackend: 'codex',
        toAgentId: 'a2',
        toBackend: 'claude',
        transferredAt: 900,
        userInstruction: transferInstruction
      }
    })

    const longRevisionText = '取消第 3 项的 PDF 导出功能，不要再改动 pdf.ts；改为只输出 CSV 并在失败时保留错误码。' + '详细背景说明：'.repeat(80)
    const editArgs = JSON.stringify({ file_path: 'src/pay/callback.ts', old_string: 'return 0', new_string: 'return 1\nreturn 2' })
    const editMeta = parseEditMeta('Edit', editArgs)
    const patchCommand = 'apply_patch <<\'EOF\'\n*** Begin Patch\n*** Update File: src/pay/validator.ts\n@@\n-const ok = false\n+const ok = true\n*** End Patch\nEOF'
    const patchEditMeta = parseEditMeta('Bash', patchCommand)

    const append = (ev) => store.appendEvent(task.id, { ts: Date.now(), ...ev })

    // seq 1: explicit initial prompt -> MUST NOT become revision
    append({ kind: 'user', text: initialPrompt, execution: { runId: 'run_1' }, data: { relayOrigin: 'initial', requestSpan: { id: 'rsp_1', opened: true } } })
    // seq 2: explicit system auto-feedback -> MUST NOT become revision or uncertain
    append({ kind: 'user', text: '【系统】队员执行结果汇报：\n### 队员 大D老师 的结果（done，单号 #1）\n已完成', execution: { runId: 'run_1' }, data: { relayOrigin: 'system' } })
    // seq 3: legacy system feedback without relayOrigin -> MUST NOT become revision or uncertain
    append({ kind: 'user', text: '【系统·阶段状态核对】本阶段结束时没有接力，也没有收官申报。', execution: { runId: 'run_1' } })
    // seq 4: legacy child prompt without relayOrigin -> MUST NOT become revision or uncertain
    append({ kind: 'user', text: '【子任务指令】\n实现某个子模块', execution: { runId: 'run_1' } })
    // seq 5: legacy leader child follow-up without relayOrigin -> MUST NOT become revision or uncertain
    append({ kind: 'user', text: '【领队追问（同一子单的后续轮次）】补充单测', execution: { runId: 'run_1' } })
    // seq 6: transfer.userInstruction echoed in legacy log -> MUST NOT duplicate revision
    append({ kind: 'user', text: transferInstruction, execution: { runId: 'run_1' } })
    // seq 7: explicit real user revision (with revocation + >600 chars full text)
    const revSeq1 = append({ kind: 'user', text: longRevisionText, execution: { runId: 'run_2' }, data: { relayOrigin: 'user', requestSpan: { id: 'rsp_2', opened: true } } }).seq
    // seq 8: legacy real user revision identified conservatively via requestSpan.opened: true
    const revSeq2 = append({ kind: 'user', text: '同时保留旧版 webhook 兼容头', execution: { runId: 'run_3' }, data: { requestSpan: { id: 'rsp_3', opened: true, leaderCapable: true } } }).seq
    // seq 9: ambiguous legacy user event (no relayOrigin, no requestSpan.opened) -> uncertain!
    const uncertainSeq = append({ kind: 'user', text: '顺便把超时改到 15 秒', execution: { runId: 'run_3' } }).seq
    // seq 10: user answered options bar in legacy log -> decision (source: 'user')
    const answerSeq = append({ kind: 'user', text: '用户已回答选项栏「存储方案」：\n1. 使用哪种格式？\nJSONL', execution: { runId: 'run_3' } }).seq

    // seq 11-12: Claude-style Edit tool (result has EMPTY text: ''!) paired by toolId
    append({ ...toolEvent('started', 'Edit', { args: editArgs.slice(0, 200), toolId: 'tu_claude_1' }, editMeta), execution: { runId: 'run_3' } })
    const claudeEditResultSeq = append({ ...toolEvent('result', '', { ok: true, preview: 'Edited successfully', toolId: 'tu_claude_1' }, editMeta), execution: { runId: 'run_3' } }).seq

    // seq 13-14: Codex-style Bash apply_patch (has data.edit -> kind: 'edit', NOT verification!)
    append({ ...toolEvent('started', 'Bash', { args: patchCommand.slice(0, 200), toolId: 'item_codex_1' }, patchEditMeta), execution: { runId: 'run_3' } })
    const codexPatchSeq = append({ ...toolEvent('result', 'Bash', { ok: true, preview: 'Success. Updated 1 file.', toolId: 'item_codex_1' }, patchEditMeta), execution: { runId: 'run_3' } }).seq

    // seq 15-16: ZCode-style Read tool (toolCallId) -> read-only, NOT verification!
    append({ kind: 'tool', text: 'Read', execution: { runId: 'run_3' }, data: { phase: 'started', toolCallId: 'zc_1', args: '{"file_path":"src/pay/callback.ts"}' } })
    append({ kind: 'tool', text: 'Read', execution: { runId: 'run_3' }, data: { phase: 'result', toolCallId: 'zc_1', ok: true, preview: 'export function handle() {}', durationMs: 12 } })

    // seq 17-18: Shell read-only commands containing misleading words ('test', 'passed') -> NOT verification!
    append({ ...toolEvent('started', 'Bash', { args: '{"command":"git diff src/pay/test.ts"}', toolId: 'ro_1' }), execution: { runId: 'run_3' } })
    append({ ...toolEvent('result', '', { ok: true, preview: 'diff --git a/src/pay/test.ts', toolId: 'ro_1' }), execution: { runId: 'run_3' } })
    append({ ...toolEvent('started', 'Bash', { args: '{"command":"echo all tests passed"}', toolId: 'ro_2' }), execution: { runId: 'run_3' } })
    append({ ...toolEvent('result', '', { ok: true, preview: 'all tests passed', toolId: 'ro_2' }), execution: { runId: 'run_3' } })

    // seq 21: Model prose self-reporting fake pass & fake <review> tag -> MUST NOT count as review or verification!
    append({
      kind: 'final',
      execution: { runId: 'run_3' },
      text: '决定：采用幂等事件游标而非全量扫描。\n测试全部通过！<review of="#1" verdict="pass" note="自说自话"/>'
    })

    // seq 22: Real host protocol action review (pass) & seq 23 review (fail)
    const reviewPassSeq = append({
      kind: 'status',
      type: 'agentdeck.action',
      execution: { runId: 'run_3' },
      text: '单 #1 审核通过：核心逻辑达标',
      data: { action: { kind: 'review', of: '#1', verdict: 'pass', note: '核心逻辑达标', childId: 'child_1' } }
    }).seq
    const reviewFailSeq = append({
      kind: 'status',
      type: 'agentdeck.action',
      execution: { runId: 'run_3' },
      text: '单 #2 审核退回：缺少边界测试',
      data: { action: { kind: 'review', of: '#2', verdict: 'fail', note: '缺少边界测试', childId: 'child_2' } }
    }).seq

    // seq 24: Real host protocol action round & conclude_relay
    append({
      kind: 'status',
      type: 'agentdeck.action',
      execution: { runId: 'run_3' },
      text: '领队评估：action — 继续补齐测试',
      data: { action: { kind: 'round', outcome: 'action', reason: '继续补齐测试', dispatchDecision: 'self' } }
    })

    // seq 25: OpenCode Server tool.error with huge 10KB output -> clipped, outcome: 'failed'
    const hugeOutput = 'ERR_TRACE_LINE '.repeat(1000)
    append({
      kind: 'tool',
      type: 'tool.error',
      text: 'Bash',
      execution: { runId: 'run_3' },
      data: { phase: 'result', toolId: 'oc_1', ok: false, args: { command: 'npm run smoke:changed' }, output: hugeOutput }
    })

    // seq 26: Real kind:'error' event (quota exhausted)
    const errorSeq = append({
      kind: 'error',
      execution: { runId: 'run_3' },
      text: '429 insufficient quota balance'
    }).seq

    // seq 27: Host failure status warning
    append({
      kind: 'status',
      execution: { runId: 'run_3' },
      text: '⚠ 阶段接力已阻止：本阶段仍有待答问题或待发送消息'
    })

    // seq 28: Started-only verification tool (no result yet!) -> outcome:'unknown', NOT passed!
    const startedVerifySeq = append({
      ...toolEvent('started', 'Bash', { args: '{"command":"npm test"}', toolId: 'tu_verify_cross_batch' }),
      execution: { runId: 'run_3' }
    }).seq

    let storeReads = 0
    const trackedRead = (id, afterSeq, limit) => {
      storeReads++
      return store.readEvents(id, afterSeq, limit)
    }

    const latestTask1 = store.get(task.id)
    const idx1 = indexRelayEvents(latestTask1, trackedRead)
    assert.equal(isRelayEventIndex(idx1), true, 'idx1 must pass strict schema check')
    assert.equal(storeReads, 1, 'initial index reads store once')
    assert.equal(idx1.count, latestTask1.eventCount)
    assert.equal(idx1.lastSeq, startedVerifySeq)
    assert.equal(idx1.gap, undefined, 'healthy log must have no gap')

    // Revisions: ONLY seq 7 and seq 8! Full original text preserved!
    const revisions = idx1.facts.filter((f) => f.kind === 'revision')
    assert.equal(revisions.length, 2, `expected 2 real revisions, got ${revisions.length}`)
    assert.equal(revisions[0].seq, revSeq1)
    assert.equal(revisions[0].text, longRevisionText, 'user revision must keep full original text untruncated')
    assert.equal(revisions[0].revocation, true, 'cancellation revision should flag revocation')
    assert.equal(revisions[0].source, 'user')
    assert.equal(revisions[1].seq, revSeq2)
    assert.equal(revisions[1].text, '同时保留旧版 webhook 兼容头')
    assert.equal(revisions[1].source, 'user')

    // Uncertain: ONLY seq 9 (system/child/initial prompts excluded!)
    const uncertains = idx1.facts.filter((f) => f.kind === 'uncertain')
    assert.equal(uncertains.length, 1)
    assert.equal(uncertains[0].seq, uncertainSeq)
    assert.equal(uncertains[0].source, 'unknown')
    assert.ok(!idx1.facts.some((f) => f.text.includes('队员执行结果汇报') || f.text.includes('子任务指令') || f.text.includes('领队追问')),
      'system auto-feedback and child prompts must never enter facts')

    // User options-bar answer recorded as user decision
    const userDecision = idx1.facts.find((f) => f.seq === answerSeq)
    assert.equal(userDecision?.kind, 'decision')
    assert.equal(userDecision?.source, 'user')

    // Reviews: ONLY real host protocol actions, NEVER model self-reported <review>
    const reviews = idx1.facts.filter((f) => f.kind === 'review')
    assert.equal(reviews.length, 2)
    assert.equal(reviews[0].seq, reviewPassSeq)
    assert.equal(reviews[0].verdict, 'pass')
    assert.equal(reviews[0].childId, 'child_1')
    assert.equal(reviews[0].source, 'leader')
    assert.equal(reviews[1].seq, reviewFailSeq)
    assert.equal(reviews[1].verdict, 'fail')
    assert.equal(reviews[1].childId, 'child_2')

    // Model decision clue tagged source:'model', never passed/verdict
    const modelClue = idx1.facts.find((f) => f.kind === 'decision' && f.source === 'model')
    assert.ok(modelClue, 'model decision clue indexed')
    assert.equal(modelClue.outcome, undefined)
    assert.equal(modelClue.verdict, undefined)

    // Files & edits (Claude + Codex apply_patch)
    assert.deepEqual(idx1.files, ['src/pay/callback.ts', 'src/pay/validator.ts'])
    const claudeEdit = idx1.facts.find((f) => f.seq === claudeEditResultSeq)
    assert.equal(claudeEdit?.kind, 'edit')
    assert.equal(claudeEdit?.toolName, 'Edit', 'Claude empty result text resolved from started toolId')
    assert.equal(claudeEdit?.outcome, 'passed')
    assert.equal(claudeEdit?.file, 'src/pay/callback.ts')

    // Huge OpenCode error clipped
    const ocErr = idx1.facts.find((f) => f.toolId === 'oc_1')
    assert.equal(ocErr?.outcome, 'failed')
    assert.ok(ocErr.text.length <= 320, 'tool result text must be clipped')

    // Failure events
    assert.ok(idx1.facts.some((f) => f.kind === 'failure' && f.seq === errorSeq && f.outcome === 'failed'))
    assert.ok(idx1.facts.some((f) => f.kind === 'failure' && f.text.includes('阶段接力已阻止')))

    // Post-edit verification: lastEditSeq is codexPatchSeq; started-only npm test is 'unknown', NOT 'passed'!
    assert.equal(idx1.lastEditSeq, codexPatchSeq)
    assert.equal(idx1.postEditVerification, 'unknown', 'started-only npm test must not mark edit as passed')
    const startedVerifyFact = idx1.facts.find((f) => f.seq === startedVerifySeq)
    assert.equal(startedVerifyFact?.outcome, 'unknown')
    assert.equal(startedVerifyFact?.verifiesEdit, true)

    // Zero-read fast path on unchanged task (including after JSON persistence round-trip!)
    const persistedIdx1 = JSON.parse(JSON.stringify(idx1))
    assert.equal(isRelayEventIndex(persistedIdx1), true)
    const idx1Again = indexRelayEvents(store.get(task.id), trackedRead, persistedIdx1)
    assert.equal(storeReads, 1, 'unchanged eventCount must trigger ZERO readEvents calls')
    assert.equal(idx1Again, persistedIdx1)

    // Cross-batch incremental completion: Claude-style EMPTY-text result for tu_verify_cross_batch arrives!
    const verifyResultSeq = append({
      ...toolEvent('result', '', { ok: true, preview: '12 tests passed', toolId: 'tu_verify_cross_batch' }),
      execution: { runId: 'run_3' }
    }).seq
    const prevSnapshotCopy = JSON.stringify(persistedIdx1)
    const idx2 = indexRelayEvents(store.get(task.id), trackedRead, persistedIdx1)
    assert.equal(storeReads, 2, 'incremental update reads only once')
    assert.equal(JSON.stringify(persistedIdx1), prevSnapshotCopy, 'previous snapshot must not be mutated')
    assert.equal(isRelayEventIndex(idx2), true)
    assert.equal(idx2.lastSeq, verifyResultSeq)
    assert.equal(idx2.lastEditSeq, codexPatchSeq)
    assert.equal(idx2.lastVerificationSeq, verifyResultSeq)
    assert.equal(idx2.postEditVerification, 'passed', 'cross-batch Claude result resolves toolName+verifiesEdit via pendingTools')
    const resolvedVerify = idx2.facts.find((f) => f.seq === verifyResultSeq)
    assert.equal(resolvedVerify?.toolName, 'Bash')
    assert.equal(resolvedVerify?.startedSeq, startedVerifySeq)
    assert.equal(resolvedVerify?.outcome, 'passed')

    // Subsequent edit resets postEditVerification back to 'none'!
    const edit2Args = JSON.stringify({ file_path: 'src/pay/new.ts', content: 'export const x = 1\n' })
    const edit2Meta = parseEditMeta('Write', edit2Args)
    append({ ...toolEvent('started', 'Write', { args: edit2Args, toolId: 'tu_w2' }, edit2Meta), execution: { runId: 'run_3' } })
    const edit2Seq = append({ ...toolEvent('result', 'Write', { ok: true, preview: 'written', toolId: 'tu_w2' }, edit2Meta), execution: { runId: 'run_3' } }).seq
    const idx3 = indexRelayEvents(store.get(task.id), trackedRead, idx2)
    assert.equal(idx3.lastEditSeq, edit2Seq)
    assert.equal(idx3.postEditVerification, 'none', 'new edit after passing test must reset verification status')
    assert.ok(idx3.lastVerificationSeq < idx3.lastEditSeq)

    // Failed edit across incremental batches must NOT pollute files or overwrite lastEditSeq!
    const badEditArgs = JSON.stringify({ file_path: 'src/pay/nonexistent.ts', old_string: 'a', new_string: 'b' })
    const badEditMeta = parseEditMeta('Edit', badEditArgs)
    append({ ...toolEvent('started', 'Edit', { args: badEditArgs, toolId: 'tu_bad' }, badEditMeta), execution: { runId: 'run_3' } })
    const idx3Pending = indexRelayEvents(store.get(task.id), trackedRead, idx3)
    assert.ok(idx3Pending.files.includes('src/pay/nonexistent.ts'), 'started-only edit provisionally records touched file')
    append({ ...toolEvent('result', 'Edit', { ok: false, preview: 'old_string not found', toolId: 'tu_bad' }, badEditMeta), execution: { runId: 'run_3' } })
    const idx4 = indexRelayEvents(store.get(task.id), trackedRead, idx3Pending)
    assert.ok(!idx4.files.includes('src/pay/nonexistent.ts'), 'cross-batch failed edit must remove provisional file')
    assert.equal(idx4.lastEditSeq, edit2Seq, 'failed edit must preserve prior lastEditSeq')
    assert.equal(idx4.postEditVerification, 'none')

    // Child task: legacy user follow-up without relayOrigin must NOT become revision or uncertain!
    const childTask = store.create({ title: '子单', prompt: '子任务', workdir: tmp, backend: 'codex', parentTaskId: task.id })
    store.appendEvent(childTask.id, { ts: 100, kind: 'user', text: '子任务' })
    store.appendEvent(childTask.id, { ts: 200, kind: 'user', text: '补充一段日志', data: { requestSpan: { id: 'rsp_c', opened: true } } })
    const childIdx = indexRelayEvents(store.get(childTask.id), (id, after, limit) => store.readEvents(id, after, limit))
    assert.equal(childIdx.facts.filter((f) => f.kind === 'revision' || f.kind === 'uncertain').length, 0,
      'child task legacy user prompts must not become user revisions')

    store.flush()
    console.log('✓ real backend tool shapes, provenance, relayOrigin, legacy heuristics & post-edit verification passed')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// ============================================================================
// 3. Mid-stream open turns across incremental calls & restart
// ============================================================================
{
  const eventsByTask = new Map()
  const task = makeTask({ id: 'task_stream', prompt: '初始任务', eventCount: 2 })
  eventsByTask.set(task.id, [
    { seq: 1, ts: 10, kind: 'user', text: '初始任务', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 20, kind: 'text', text: '正在修改文件 A...' }
  ])
  const reader = makeMemoryReader(eventsByTask)
  const idx1 = indexRelayEvents(task, reader.readEvents)
  assert.equal(idx1.recent.length, 1)
  assert.equal(idx1.recent[0].user, '初始任务')
  assert.equal(idx1.recent[0].assistant, '正在修改文件 A...')
  assert.equal(idx1.recentOpen, true)

  // Simulate process restart (JSON round-trip) + remaining stream & final
  const revived = JSON.parse(JSON.stringify(idx1))
  assert.equal(isRelayEventIndex(revived), true)
  eventsByTask.get(task.id).push(
    { seq: 3, ts: 30, kind: 'text', text: '已完成修改。' },
    { seq: 4, ts: 40, kind: 'final', text: '已完成文件 A 修改，待验证。' }
  )
  task.eventCount = 4
  const idx2 = indexRelayEvents(task, reader.readEvents, revived)
  assert.equal(idx2.recent.length, 1, 'incremental final must merge into open turn without duplicating')
  assert.equal(idx2.recent[0].user, '初始任务')
  assert.equal(idx2.recent[0].assistant, '已完成文件 A 修改，待验证。')
  assert.equal(idx2.recentOpen, undefined)
  console.log('✓ mid-stream incremental turn merging & restart round-trip passed')
}

// ============================================================================
// 4. EventLog anomalies: holes, non-1 start, duplicates, live events,
//    truncation, replacement, corrupt snapshot, missing log, read errors
// ============================================================================
{
  // 4a. Seq holes + zero-read preservation + incremental continuation
  const map = new Map()
  const holeTask = makeTask({ id: 'task_hole', prompt: 'p', eventCount: 4 })
  map.set(holeTask.id, [
    { seq: 1, ts: 10, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 20, kind: 'user', text: '第一条修订', data: { relayOrigin: 'user' } },
    // seq 3-4 missing!
    { seq: 5, ts: 50, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'a.ts', additions: 1, deletions: 0 } } },
    { seq: 6, ts: 60, kind: 'final', text: 'ok' }
  ])
  const reader = makeMemoryReader(map)
  const h1 = indexRelayEvents(holeTask, reader.readEvents)
  assert.equal(isRelayEventIndex(h1), true)
  assert.equal(h1.count, 4)
  assert.equal(h1.lastSeq, 6)
  assert.ok(h1.gap && h1.gap.includes('3–4'), `expected hole 3-4 in gap, got: ${h1.gap}`)
  assert.equal(reader.calls, 1)

  // Unchanged call does 0 reads and preserves permanent hole gap
  const h1Again = indexRelayEvents(holeTask, reader.readEvents, h1)
  assert.equal(reader.calls, 1, 'holed snapshot with matching count must still take zero-read path')
  assert.ok(h1Again.gap.includes('3–4'))

  // Append seq 7 (contiguous after 6)
  map.get(holeTask.id).push({ seq: 7, ts: 70, kind: 'user', text: '第二条修订', data: { relayOrigin: 'user' } })
  holeTask.eventCount = 5
  const h2 = indexRelayEvents(holeTask, reader.readEvents, h1)
  assert.equal(reader.calls, 2)
  assert.equal(reader.log[1].afterSeq, 6)
  assert.equal(h2.count, 5)
  assert.equal(h2.lastSeq, 7)
  assert.ok(h2.gap.includes('3–4'), 'historical hole gap stays preserved')
  assert.equal(h2.facts.filter((f) => f.kind === 'revision').length, 2)

  // 4b. Non-1 starting seq
  const nonOneTask = makeTask({ id: 'task_non1', prompt: 'p', eventCount: 2 })
  map.set(nonOneTask.id, [
    { seq: 10, ts: 10, kind: 'user', text: '修订A', data: { relayOrigin: 'user' } },
    { seq: 11, ts: 11, kind: 'final', text: 'done' }
  ])
  const n1 = indexRelayEvents(nonOneTask, reader.readEvents)
  assert.equal(isRelayEventIndex(n1), true)
  assert.equal(n1.count, 2)
  assert.equal(n1.lastSeq, 11)
  assert.ok(n1.gap && n1.gap.includes('1–9'))

  // 4c. Duplicate events (identical seq, colliding seq with data-only diff, duplicate eventId, fractional live seq, out-of-order)
  const dupTask = makeTask({ id: 'task_dup', prompt: 'p', eventCount: 6 })
  const dupEvents = [
    { seq: 3, ts: 30, kind: 'user', text: '修订一', eventId: 'ev_rev1', data: { relayOrigin: 'user' } },
    { seq: 1, ts: 10, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 20, kind: 'status', text: '⚠ 警告A' },
    { seq: 2, ts: 20, kind: 'status', text: '⚠ 警告A' }, // exact duplicate seq -> dedupe silently
    { seq: 2, ts: 25, kind: 'error', text: '碰撞错误B' }, // colliding different content at seq 2 -> preserve + gap
    { seq: 5, ts: 50, kind: 'tool', text: 'Bash', data: { phase: 'result', ok: true, preview: 'ok' } },
    { seq: 5, ts: 50, kind: 'tool', text: 'Bash', data: { phase: 'result', ok: false, preview: 'fail' } }, // data-only collision at seq 5!
    { seq: 3.000001, ts: 31, kind: 'text', type: 'text.delta', durability: 'live', durable: false, text: 'live-delta' },
    { seq: 4, ts: 40, kind: 'user', text: '修订一', eventId: 'ev_rev1', data: { relayOrigin: 'user' } } // duplicate eventId at new seq
  ]
  const d1 = indexRelayEvents(dupTask, () => dupEvents)
  assert.equal(isRelayEventIndex(d1), true)
  assert.equal(d1.lastSeq, 5)
  assert.ok(d1.gap && d1.gap.includes('2, 5'), `expected collisions at seq 2 and 5, got: ${d1.gap}`)
  assert.equal(d1.facts.filter((f) => f.kind === 'revision').length, 1, 'duplicate eventId must not duplicate revision fact')
  assert.ok(d1.facts.some((f) => f.text.includes('警告A')) && d1.facts.some((f) => f.text.includes('碰撞错误B')),
    'conflicting seq events must both keep evidence')
  assert.equal(d1.facts.filter((f) => f.seq === 5).length, 2, 'data-only seq collision must keep both tool outcomes')

  // 4d. Truncation (with real TaskStore.truncateEvents) preserves old evidence + catches new appends!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-relay-trunc-'))
  try {
    const store = new TaskStore(tmp)
    const t = store.create({ title: 'trunc', prompt: '首需求', workdir: tmp, backend: 'codex' })
    store.appendEvent(t.id, { ts: 1, kind: 'user', text: '首需求', data: { relayOrigin: 'initial' } })
    store.appendEvent(t.id, { ts: 2, kind: 'tool', text: 'Bash', data: { phase: 'result', ok: true, args: '{"command":"npm test"}', preview: 'ok' } })
    store.appendEvent(t.id, { ts: 3, kind: 'user', text: '旧修订：不要改配置', data: { relayOrigin: 'user' } })
    store.appendEvent(t.id, { ts: 4, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'src/old.ts', additions: 3, deletions: 1 } } })
    const beforeTrunc = indexRelayEvents(store.get(t.id), (id, after, limit) => store.readEvents(id, after, limit))
    assert.equal(beforeTrunc.count, 4)
    assert.equal(beforeTrunc.lastSeq, 4)
    assert.equal(beforeTrunc.lastEditSeq, 4)
    assert.equal(beforeTrunc.postEditVerification, 'none', 'test at seq 2 preceded edit at seq 4')

    // Truncate to seq 2!
    assert.equal(store.truncateEvents(t.id, 2), true)
    let truncReads = 0
    const afterTrunc = indexRelayEvents(store.get(t.id), (id, after, limit) => {
      truncReads++
      return store.readEvents(id, after, limit)
    }, beforeTrunc)
    assert.equal(isRelayEventIndex(afterTrunc), true)
    assert.equal(afterTrunc.count, 2)
    assert.equal(afterTrunc.lastSeq, 2)
    assert.ok(afterTrunc.gap && afterTrunc.gap.includes('截断'), `expected truncation gap, got: ${afterTrunc.gap}`)
    assert.ok(afterTrunc.facts.some((f) => f.kind === 'revision' && f.text === '旧修订：不要改配置'), 'old revision must survive truncation')
    assert.ok(afterTrunc.files.includes('src/old.ts'), 'old edited file must survive truncation')
    assert.equal(afterTrunc.postEditVerification, 'none', 'seq 2 pre-edit test must NOT falsely mark preserved seq 4 edit as verified!')

    // Unchanged after truncation -> 0 reads
    const afterTruncAgain = indexRelayEvents(store.get(t.id), (id, after, limit) => {
      truncReads++
      return store.readEvents(id, after, limit)
    }, afterTrunc)
    assert.equal(truncReads, 1, 'unchanged truncated snapshot must take zero-read path')
    assert.equal(afterTruncAgain, afterTrunc)

    // New event appended after truncation gets seq 3! Incremental read MUST pick it up!
    store.appendEvent(t.id, { ts: 50, kind: 'user', text: '新修订：加上日志', data: { relayOrigin: 'user' } })
    const afterAppend = indexRelayEvents(store.get(t.id), (id, after, limit) => store.readEvents(id, after, limit), afterTrunc)
    assert.equal(isRelayEventIndex(afterAppend), true)
    assert.equal(afterAppend.count, 3)
    assert.equal(afterAppend.lastSeq, 3)
    const revTexts = afterAppend.facts.filter((f) => f.kind === 'revision').map((f) => f.text)
    assert.ok(revTexts.includes('旧修订：不要改配置') && revTexts.includes('新修订：加上日志'),
      `both preserved and new revisions must coexist, got: ${JSON.stringify(revTexts)}`)
    store.flush()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  // 4e. Log replacement with lower maxSeq (holed count:4/lastSeq:10 -> fresh contiguous seq 1..6)
  const replMap = new Map()
  const replTask = makeTask({ id: 'task_repl', prompt: 'p', eventCount: 4 })
  replMap.set(replTask.id, [
    { seq: 1, ts: 1, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 5, ts: 5, kind: 'user', text: '老证据修订', data: { relayOrigin: 'user' } },
    { seq: 9, ts: 9, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'legacy.ts', additions: 1, deletions: 0 } } },
    { seq: 10, ts: 10, kind: 'final', text: 'old' }
  ])
  const replReader = makeMemoryReader(replMap)
  const r1 = indexRelayEvents(replTask, replReader.readEvents)
  assert.equal(r1.count, 4)
  assert.equal(r1.lastSeq, 10)
  replMap.set(replTask.id, [
    { seq: 1, ts: 100, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 102, kind: 'user', text: '重建后新修订', data: { relayOrigin: 'user' } },
    { seq: 3, ts: 103, kind: 'status', text: 'ok' },
    { seq: 4, ts: 104, kind: 'status', text: 'ok' },
    { seq: 5, ts: 105, kind: 'status', text: 'ok' },
    { seq: 6, ts: 106, kind: 'final', text: 'new' }
  ])
  replTask.eventCount = 6
  const r2 = indexRelayEvents(replTask, replReader.readEvents, r1)
  assert.equal(isRelayEventIndex(r2), true)
  assert.equal(r2.count, 6)
  assert.equal(r2.lastSeq, 6)
  assert.ok(r2.gap && r2.gap.includes('重置或替换'))
  assert.ok(r2.facts.some((f) => f.text === '老证据修订') && r2.facts.some((f) => f.text === '重建后新修订'))
  assert.ok(r2.files.includes('legacy.ts'))

  // 4f. Stale task.eventCount behind disk -> NO false truncation alarm!
  const staleTask = makeTask({ id: 'task_stale', prompt: 'p', eventCount: 2 })
  const staleEvents = [
    { seq: 1, ts: 1, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 2, kind: 'user', text: 'rev1', data: { relayOrigin: 'user' } },
    { seq: 3, ts: 3, kind: 'final', text: 'ok' }
  ]
  const s1 = indexRelayEvents(staleTask, (_id, after) => staleEvents.filter((e) => e.seq > after))
  assert.equal(s1.count, 3)
  assert.equal(s1.gap, undefined)
  // Still stale task.eventCount = 2 < s1.count (3), but disk actually has all 3 events!
  const s2 = indexRelayEvents(staleTask, (_id, after) => staleEvents.filter((e) => e.seq > after), s1)
  assert.equal(s2.count, 3)
  assert.equal(s2.gap, undefined, 'stale task.eventCount behind disk must not create false truncation gap')

  // 4g. Corrupt previous snapshot -> rebuild cleanly from 0 with no gap on healthy log
  const corruptTask = makeTask({ id: 'task_corrupt', prompt: 'p', eventCount: 2 })
  const healthyEvents = [
    { seq: 1, ts: 1, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 2, kind: 'user', text: '已恢复修订', data: { relayOrigin: 'user' } }
  ]
  const corruptPrev = { taskId: 'task_corrupt', count: 'broken', lastSeq: -5, facts: null, files: [], recent: [] }
  const rebuilt = indexRelayEvents(corruptTask, (_id, after) => healthyEvents.filter((e) => e.seq > after), corruptPrev)
  assert.equal(isRelayEventIndex(rebuilt), true)
  assert.equal(rebuilt.count, 2)
  assert.equal(rebuilt.lastSeq, 2)
  assert.equal(rebuilt.gap, undefined)
  assert.equal(rebuilt.facts.filter((f) => f.kind === 'revision')[0]?.text, '已恢复修订')

  // Wrong taskId snapshot also triggers clean rebuild
  const wrongIdRebuilt = indexRelayEvents(
    corruptTask,
    (_id, after) => healthyEvents.filter((e) => e.seq > after),
    { taskId: 'other_task', count: 2, lastSeq: 2, facts: [], files: [], recent: [] }
  )
  assert.equal(wrongIdRebuilt.taskId, 'task_corrupt')
  assert.equal(wrongIdRebuilt.facts.length, 1)

  // 4h. Missing log & readEvents throwing + subsequent recovery (preserving permanent gaps!)
  const errTask = makeTask({ id: 'task_err', prompt: 'p', eventCount: 3 })
  const missingInitial = indexRelayEvents(errTask, () => [])
  assert.equal(isRelayEventIndex(missingInitial), true)
  assert.equal(missingInitial.count, 0)
  assert.ok(missingInitial.gap && missingInitial.gap.includes('缺失'))
  assert.ok(missingInitial.readError)

  // Log appears with seq 1, 3 (permanent hole seq 2!) + count 2 while eventCount is 2
  errTask.eventCount = 2
  const recoveredWithHole = indexRelayEvents(errTask, (_id, after) => [
    { seq: 1, ts: 1, kind: 'user', text: '重要修订', data: { relayOrigin: 'user' } },
    { seq: 3, ts: 3, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'keep.ts', additions: 1, deletions: 0 } } }
  ].filter((e) => e.seq > after), missingInitial)
  assert.equal(recoveredWithHole.count, 2)
  assert.equal(recoveredWithHole.lastSeq, 3)
  assert.equal(recoveredWithHole.readError, undefined, 'transient missing-log error clears on recovery')
  assert.ok(recoveredWithHole.gap && recoveredWithHole.gap.includes('空洞') && !recoveredWithHole.gap.includes('日志缺失'))

  // Incremental read throws EIO -> preserves old evidence, sets gap + readError, does NOT throw!
  errTask.eventCount = 3
  const afterThrow = indexRelayEvents(errTask, () => { throw new Error('EIO disk busy') }, recoveredWithHole)
  assert.equal(isRelayEventIndex(afterThrow), true)
  assert.equal(afterThrow.count, 2, 'failed read must not advance count')
  assert.equal(afterThrow.lastSeq, 3, 'failed read must not advance lastSeq')
  assert.ok(afterThrow.gap.includes('空洞') && afterThrow.gap.includes('EIO disk busy'))
  assert.ok(afterThrow.readError?.includes('EIO disk busy'))
  assert.ok(afterThrow.facts.some((f) => f.text === '重要修订'))
  assert.ok(afterThrow.files.includes('keep.ts'))

  // Next call succeeds -> clears EIO readError, keeps permanent hole gap, indexes seq 4!
  const afterRecover = indexRelayEvents(
    errTask,
    (_id, after) => [{ seq: 4, ts: 4, kind: 'final', text: '恢复完成' }].filter((e) => e.seq > after),
    afterThrow
  )
  assert.equal(isRelayEventIndex(afterRecover), true)
  assert.equal(afterRecover.count, 3)
  assert.equal(afterRecover.lastSeq, 4)
  assert.equal(afterRecover.readError, undefined)
  assert.ok(afterRecover.gap && afterRecover.gap.includes('空洞') && !afterRecover.gap.includes('EIO'))

  // 4i. Pagination + cap pruning preserves revisions, latest edit, and post-edit verification
  const bigTask = makeTask({ id: 'task_big', prompt: 'p', eventCount: 305 })
  const bigEvents = [
    { seq: 1, ts: 1, kind: 'user', text: 'p', data: { relayOrigin: 'initial' } },
    { seq: 2, ts: 2, kind: 'user', text: '必须保留的用户修订', data: { relayOrigin: 'user' } },
    { seq: 3, ts: 3, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'core.ts', additions: 5, deletions: 1 } } },
    { seq: 4, ts: 4, kind: 'tool', text: 'Bash', data: { phase: 'result', ok: true, args: '{"command":"npm test"}', preview: 'passed' } }
  ]
  for (let s = 5; s <= 305; s++) {
    bigEvents.push({ seq: s, ts: s, kind: 'tool', text: 'Read', data: { phase: 'result', ok: true, preview: `line ${s}` } })
  }
  let pageCalls = 0
  const bigIdx = indexRelayEvents(bigTask, (_id, after, limit) => {
    pageCalls++
    const capped = Math.min(limit, 75) // simulate smaller page cap
    return bigEvents.filter((e) => e.seq > after).slice(0, capped)
  })
  assert.equal(isRelayEventIndex(bigIdx), true)
  assert.equal(bigIdx.count, 305)
  assert.equal(bigIdx.lastSeq, 305)
  assert.equal(pageCalls, 5, 'pagination should fetch 305 events in 5 pages of 75')
  assert.ok(bigIdx.facts.length <= 200, `facts must stay bounded (<=200), got ${bigIdx.facts.length}`)
  assert.ok(bigIdx.facts.some((f) => f.kind === 'revision' && f.text === '必须保留的用户修订'), 'revision pinned during pruning')
  assert.ok(bigIdx.facts.some((f) => f.kind === 'edit' && f.file === 'core.ts'), 'latest edit pinned during pruning')
  assert.ok(bigIdx.facts.some((f) => f.kind === 'tool' && f.verifiesEdit && f.outcome === 'passed'), 'verification pinned during pruning')
  assert.equal(bigIdx.lastEditSeq, 3)
  assert.equal(bigIdx.lastVerificationSeq, 4)
  assert.equal(bigIdx.postEditVerification, 'passed')

  // 4j. Structural purity check: module has zero runtime/fs/child_process/electron imports and executes zero commands
  const moduleSource = fs.readFileSync(path.join(root, 'src/main/relay-event-index.ts'), 'utf8')
  assert.ok(!/\b(?:node:child_process|child_process|node:fs|fs|electron)\b/.test(moduleSource),
    'relay-event-index.ts must remain a pure module with zero fs/child_process/electron imports')
  const dangerousTask = makeTask({ id: 'task_pure', prompt: 'p', eventCount: 2 })
  const dangerousIdx = indexRelayEvents(dangerousTask, () => [
    { seq: 1, ts: 1, kind: 'tool', text: 'Bash', data: { phase: 'started', toolId: 'x', args: '{"command":"rm -rf / && $(whoami)"}' } },
    { seq: 2, ts: 2, kind: 'tool', text: 'Bash', data: { phase: 'result', toolId: 'x', ok: false, preview: 'blocked' } }
  ])
  assert.equal(dangerousIdx.facts[0]?.outcome, 'failed')

  console.log('✓ holes, non-1 seq, duplicates, truncation, replacement, stale count, corrupt rebuild, errors, pruning & purity passed')
}

// ============================================================================
// 5. Scale & Performance benchmark: 1 / 10 / 1000 executions (A7)
// ============================================================================
{
  const scaleResults = []
  for (const n of [1, 10, 1000]) {
    const map = new Map()
    const tasks = []
    for (let i = 0; i < n; i++) {
      const id = `scale_${n}_${i}`
      const events = [
        { seq: 1, ts: 1000 + i, kind: 'user', text: `阶段 ${i} 目标`, data: { relayOrigin: 'initial' } },
        { seq: 2, ts: 1001 + i, kind: 'user', text: `修订 ${i}：保留兼容`, data: { relayOrigin: 'user' } },
        { seq: 3, ts: 1002 + i, kind: 'tool', text: 'Edit', data: { phase: 'started', toolId: 'e1', edit: { file: `src/m${i}.ts`, additions: 4, deletions: 1 } } },
        { seq: 4, ts: 1003 + i, kind: 'tool', text: '', data: { phase: 'result', toolId: 'e1', ok: true, preview: 'ok', edit: { file: `src/m${i}.ts`, additions: 4, deletions: 1 } } },
        { seq: 5, ts: 1004 + i, kind: 'tool', text: 'Bash', data: { phase: 'started', toolId: 'b1', args: '{"command":"npm run smoke:changed"}' } },
        { seq: 6, ts: 1005 + i, kind: 'tool', text: 'Bash', data: { phase: 'result', toolId: 'b1', ok: true, preview: 'PASS' } },
        { seq: 7, ts: 1006 + i, kind: 'status', type: 'agentdeck.action', text: '单 #1 审核通过', data: { action: { kind: 'review', of: '#1', verdict: 'pass', childId: `c_${i}` } } },
        { seq: 8, ts: 1007 + i, kind: 'final', text: `阶段 ${i} 完成` }
      ]
      map.set(id, events)
      tasks.push(makeTask({ id, prompt: `阶段 ${i} 目标`, eventCount: events.length }))
    }

    const reader = makeMemoryReader(map)

    // Initial pass
    const t0 = performance.now()
    const snapshots = tasks.map((t) => indexRelayEvents(t, reader.readEvents))
    const initialMs = performance.now() - t0
    const initialReads = reader.calls
    assert.equal(initialReads, n, `N=${n}: initial indexing must issue exactly ${n} reads`)
    for (let i = 0; i < n; i++) {
      assert.equal(snapshots[i].count, 8)
      assert.equal(snapshots[i].lastSeq, 8)
      assert.equal(snapshots[i].postEditVerification, 'passed')
      assert.equal(snapshots[i].facts.filter((f) => f.kind === 'revision').length, 1)
    }

    // No-change pass (daily preview!) -> MUST be 0 reads!
    reader.reset()
    const t1 = performance.now()
    const unchanged = tasks.map((t, i) => indexRelayEvents(t, reader.readEvents, snapshots[i]))
    const noChangeMs = performance.now() - t1
    const noChangeReads = reader.calls
    assert.equal(noChangeReads, 0, `N=${n}: unchanged preview must issue ZERO reads`)
    assert.equal(unchanged[n - 1], snapshots[n - 1])

    // Incremental pass: mutate ONLY the latest execution with 2 new events
    const lastIdx = n - 1
    const lastTask = tasks[lastIdx]
    map.get(lastTask.id).push(
      { seq: 9, ts: 2001, kind: 'user', text: '增量取消旧接口', data: { relayOrigin: 'user' } },
      { seq: 10, ts: 2002, kind: 'tool', text: 'Edit', data: { phase: 'result', ok: true, edit: { file: 'src/latest.ts', additions: 2, deletions: 2 } } }
    )
    lastTask.eventCount = 10

    reader.reset()
    const t2 = performance.now()
    const updated = tasks.map((t, i) => indexRelayEvents(t, reader.readEvents, snapshots[i]))
    const incrementalMs = performance.now() - t2
    const incrementalReads = reader.calls
    assert.equal(incrementalReads, 1, `N=${n}: single-task incremental update must issue exactly 1 read`)
    assert.equal(reader.log[0].id, lastTask.id)
    assert.equal(reader.log[0].afterSeq, 8, `N=${n}: incremental read must start after lastSeq=8`)
    assert.equal(updated[lastIdx].count, 10)
    assert.equal(updated[lastIdx].lastSeq, 10)
    assert.equal(updated[lastIdx].postEditVerification, 'none')
    assert.equal(updated[lastIdx].facts.filter((f) => f.kind === 'revision').length, 2)
    assert.equal(isRelayEventIndex(updated[lastIdx]), true)

    scaleResults.push({
      n,
      initialReads,
      initialMs: Number(initialMs.toFixed(2)),
      noChangeReads,
      noChangeMs: Number(noChangeMs.toFixed(2)),
      incrementalReads,
      incrementalMs: Number(incrementalMs.toFixed(2))
    })
  }

  for (const r of scaleResults) {
    console.log(
      `✓ scale N=${r.n}: initial=${r.initialReads} reads (${r.initialMs}ms), ` +
      `unchanged=${r.noChangeReads} reads (${r.noChangeMs}ms), ` +
      `incremental(+2 on 1 task)=${r.incrementalReads} read (${r.incrementalMs}ms)`
    )
  }
}

console.log('✅ RELAY EVENT INDEX SMOKE PASSED')

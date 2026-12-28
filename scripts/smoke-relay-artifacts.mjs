import assert from 'node:assert/strict'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/main/relay-artifacts'",
      "export { buildRelayArchive, relayChain } from './src/main/relay-archive'",
      "export { indexRelayEvents } from './src/main/relay-event-index'",
      "export { deliveryVersion } from './src/main/delivery-handoff'",
      "export { PROTOCOL_ACTION_EVENT_TYPE } from './src/shared/types'"
    ].join('\n'),
    resolveDir: process.cwd()
  },
  platform: 'node', format: 'esm', bundle: true, write: false
})
const { buildRelayArchive, relayChain, indexRelayEvents, deliveryVersion, PROTOCOL_ACTION_EVENT_TYPE,
  reviewStages, reviewArtifacts, reviewArtifactDetail } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const draft = '  第一阶段\n原始最终报告  '
const testOutput = '  PASS\nstdout  '
const changeInput = '第1阶段不做旧按钮'
const screenshot = 'shots/review image.png'
const oldDiff = 'diff --git a/a b/a\n-old\n+new\n'
const plan = (version, at, runId, text) => ({ version, at, runId, plan: text, reason: '登记计划' })
const task = (id, fields = {}) => ({
  id, title: id, prompt: id + ' prompt', status: 'done', issueId: 'issue', createdAt: 1,
  runId: id + '-run', workdir: '', eventCount: 0, ...fields
})
const event = (seq, ts, kind, text, data, runId = 'first-run', type) => ({
  seq, ts, kind, text, data, execution: { runId }, eventId: runId + ':' + seq, type
})
const testCommand = event(1, 10, 'tool', 'Bash', { phase: 'started', toolId: 't1', args: '{"command":"npm run smoke"}' })
const testResult = event(2, 11, 'tool', 'Bash', { phase: 'result', toolId: 't1', ok: true, output: testOutput })
const approval = event(3, 12, 'status', '审核通过', {
  action: { kind: 'review', childId: 'child', of: '#1', verdict: 'pass', note: '检查了改动' }
}, 'first-run', PROTOCOL_ACTION_EVENT_TYPE)
const logs = new Map([
  ['first', [testCommand, testResult, approval,
    event(4, 13, 'tool', 'Edit', { phase: 'result', ok: true, edit: { file: 'source.ts', additions: 2 } }),
    event(5, 14, 'final', draft),
    event(6, 15, 'tool', 'browser screenshot', { phase: 'result', imagePath: screenshot }),
    event(7, 16, 'final', 'Decision: use fixtures\n![remote](https://outside.example/file.png)')]],
  ['context', [event(1, 31, 'user', changeInput, { relayOrigin: 'user' }, 'context-run'),
    event(2, 33, 'tool', 'Bash', { phase: 'result', args: { command: 'npm test' }, ok: true, preview: 'PASS' }, 'context-run')]],
  ['later', [event(1, 50, 'final', 'SECOND STAGE PRIVATE TEXT', undefined, 'later-run')]],
  ['foreign', [event(1, 10, 'final', 'UNRELATED', undefined, 'foreign-run')]]
])
const first = task('first', { eventCount: 7, relayPlans: [plan(1, 2, 'first-run', 'plan v1')], endedAt: 20 })
const context = task('context', { eventCount: 2, continuesFrom: first.id, relayMode: 'context', createdAt: 30,
  relayPlans: [plan(1, 30, 'context-run', 'plan v2'), plan(2, 32, 'context-run', 'plan v3')], handoff: '换会话交接' })
const transfer = task('transfer', { continuesFrom: context.id, createdAt: 40,
  transfer: { fromTaskId: context.id, fromBackend: 'fixture-a', toBackend: 'fixture-b', transferredAt: 40, userInstruction: '补充说明' } })
const later = task('later', { eventCount: 1, continuesFrom: transfer.id, createdAt: 45, handoff: '阶段二任务' })
const child = task('child', { parentTaskId: first.id, issueId: 'own-child-issue', result: '队员报告',
  endedAt: 8, gitDiff: oldDiff, gitSnapshot: { state: 'available', scope: 'workspace', capturedAt: 8, runId: 'child-run', truncated: true },
  deliveryReview: { verdict: 'pass', childRunId: 'child-run', reviewerRunId: 'first-run', at: 12 } })
child.deliveryHandoff = { fromTaskId: first.id, ownerTaskId: transfer.id, ownerRunId: transfer.runId,
  childRunId: child.runId, childVersion: deliveryVersion(child), transferredAt: 40, state: 'pending_review' }
const nested = task('nested', { parentTaskId: child.id, result: '嵌套报告\n![shot](<shots/nested.png>)', endedAt: 7 })
const consult = task('consult', { parentTaskId: first.id, consult: {}, result: 'CONSULTATION PRIVATE TEXT' })
const foreign = task('foreign', { eventCount: 1, result: 'UNRELATED PRIVATE TEXT' })
const tasks = new Map([first, context, transfer, later, child, nested, consult, foreign].map(t => [t.id, t]))
const read = (id, after, limit) => (logs.get(id) ?? []).filter(e => e.seq > after).slice(0, limit)
const archiveFor = (head = later) => buildRelayArchive(relayChain(head, tasks), tasks, read)
const archive = archiveFor()
assert.deepEqual(reviewStages(archive).map(({ stageTaskId, stage, sessions }) => [stageTaskId, stage, sessions]), [
  ['first', 1, [1, 2, 3]], ['later', 2, [4]]
])
const projected = reviewArtifacts(archive, first.id)
const by = (kind, taskId, condition = () => true) => {
  const item = projected.items.find(i => i.kind === kind && i.sourceTaskId === taskId && condition(i))
  assert.ok(item, `Missing ${kind}/${taskId}`)
  return item
}
const ref = item => ({ taskId: later.id, stageTaskId: first.id, artifactId: item.artifactId, version: item.version })
const requests = []
const detail = (item, snapshot = archive) => reviewArtifactDetail(snapshot, ref(item), (...args) => {
  requests.push(args)
  return read(...args)
})
const command = by('test', first.id, i => i.seq === 1)
const output = by('test', first.id, i => i.seq === 2)
assert.deepEqual(detail(command), { text: 'npm run smoke' })
assert.deepEqual(detail(output), { text: testOutput })
assert.deepEqual(requests.splice(0), [[first.id, 0, 2], [first.id, 1, 2]])
assert.equal(output.review, 'recheck')
assert.equal(output.outcome, 'passed')
assert.equal(output.planVersion, 1)
assert.equal(output.requirementVersion, 1)
assert.equal(output.runId, 'first-run')
const newOutput = by('test', context.id, i => i.title === '验证输出')
assert.equal(newOutput.planVersion, 3)
assert.equal(newOutput.requirementVersion, 2)
assert.match(detail(newOutput).gap, /预览/)
const revision = by('plan', context.id, i => i.seq === 1)
assert.equal(revision.planVersion, 2)
assert.equal(revision.requirementVersion, 2)
assert.deepEqual(detail(revision), { text: changeInput })
assert.ok(by('plan', transfer.id, i => i.requirementVersion === 3))
assert.ok(by('decision', context.id, i => i.sessionIndex === 2))
assert.ok(by('decision', transfer.id, i => i.sessionIndex === 3))
assert.ok(by('decision', first.id, i => i.provenance === '模型自述'))
assert.match(detail(by('change', first.id)).text, /source.ts/)
assert.deepEqual(detail(by('report', first.id, i => i.seq === 5)), { text: draft })
assert.equal(detail(by('report', nested.id)).text, nested.result)
assert.equal(by('report', nested.id).sessionIndex, 1)
assert.equal(detail(by('diff', child.id)).text, oldDiff)
assert.match(detail(by('diff', child.id)).gap, /已裁剪/)
const shot = by('screenshot', first.id)
assert.equal(shot.imagePath, screenshot)
assert.deepEqual(detail(shot), { text: screenshot })
assert.deepEqual(detail(by('screenshot', nested.id)), { text: 'shots/nested.png' })
assert.equal(projected.items.filter(i => i.kind === 'screenshot').length, 2)
assert.equal(by('delivery', child.id, i => i.title.includes('移交')).sessionIndex, 3)
assert.equal(by('review', child.id).sessionIndex, 1)
assert.equal(by('review', child.id).review, 'recheck')
assert.equal(by('review', first.id).review, 'recheck')
assert.match(detail(by('review', first.id)).text, /检查了改动/)
assert.ok(projected.items.every(i => ![later.id, foreign.id, consult.id].includes(i.sourceTaskId)))
assert.ok(reviewArtifacts(archive, context.id).gaps.length)
assert.ok(reviewArtifacts(archive, consult.id).gaps.length)

const mustNotRead = () => assert.fail('invalid reference performed a read')
for (const altered of [{ taskId: first.id }, { taskId: child.id }, { stageTaskId: later.id }, { version: 'stale' }, { artifactId: 'foreign' }]) {
  const result = reviewArtifactDetail(archive, { ...ref(output), ...altered }, mustNotRead)
  assert.equal(result.text, '')
  assert.ok(result.gap)
}
assert.ok(reviewArtifactDetail(archive, ref(output), () => []).gap)
assert.ok(reviewArtifactDetail(archive, ref(output), () => { throw Error('fixture') }).gap)
assert.ok(reviewArtifactDetail(archive, ref(output), () => [testResult, testResult]).gap)
for (const replacement of [{ ...testResult, execution: { runId: 'new' } },
  { ...testResult, ts: 12 }, { ...testResult, data: { ...testResult.data, output: 'borrowed' } },
  { ...testResult, durability: 'live' }]) {
  const detail = reviewArtifactDetail(archive, ref(output), () => [replacement])
  assert.equal(detail.text, '')
  assert.ok(detail.gap)
}
const legacy = structuredClone(archive)
const oldIndex = legacy.snapshot.indexes.find(i => i.taskId === first.id)
delete oldIndex.artifacts
for (const fact of oldIndex.facts) {
  delete fact.digest
  delete fact.startedDigest
}
const legacyProjection = reviewArtifacts(legacy, first.id)
assert.match(legacyProjection.gaps.join('\n'), /索引不完整/)
const legacyOutput = legacyProjection.items.find(i => i.kind === 'test' && i.sourceTaskId === first.id && i.seq === 2)
assert.match(reviewArtifactDetail(legacy, ref(legacyOutput), mustNotRead).gap, /缺少.*身份/)

const oldPlan = by('plan', first.id, i => i.title === '施工计划 v1')
const oldReport = by('report', child.id)
const hugeReport = 'x'.repeat(65535) + '😀' + 'tail'
tasks.set(child.id, { ...child, result: hugeReport, runId: 'child-new-run', gitDiff: '+updated' })
logs.set(first.id, [...logs.get(first.id).slice(0, 1), { ...testResult, data: { ...testResult.data, output: testOutput + 'new' } }, ...logs.get(first.id).slice(2)])
const changed = archiveFor()
const changedList = reviewArtifacts(changed, first.id).items
const newVersion = item => changedList.find(i => i.artifactId === item.artifactId)
assert.equal(newVersion(oldPlan).version, oldPlan.version)
assert.equal(newVersion(command).version, command.version)
assert.notEqual(newVersion(output).version, output.version)
assert.notEqual(newVersion(oldReport).version, oldReport.version)
assert.ok(reviewArtifactDetail(changed, ref(oldReport), mustNotRead).gap)
assert.deepEqual(detail(by('report', first.id, i => i.seq === 5), changed), { text: draft })
const truncated = detail(newVersion(oldReport), changed)
assert.equal(truncated.text.length, 65535)
assert.match(truncated.gap, /已裁剪/)

const one = indexRelayEvents({ ...first, eventCount: 1 }, (_id, after) => after ? [] : [testCommand])
const two = indexRelayEvents({ ...first, eventCount: 2 }, (_id, after) => after === 1 ? [testResult] : [], one)
assert.equal(two.facts[0].startedDigest, one.facts[0].digest)
const crossRun = indexRelayEvents({ ...first, eventCount: 2 }, (_id, after) => after === 1
  ? [event(2, 11, 'tool', 'Bash', { phase: 'result', toolId: 't1', ok: true }, 'first-next-run')] : [], one)
assert.equal(crossRun.facts.find(f => f.seq === 2).startedSeq, undefined)

console.log('relay artifacts smoke passed')

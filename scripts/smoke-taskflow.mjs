import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-taskflow.cjs')
await build({ entryPoints: [path.join(root, 'src/shared/taskflow.ts')], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18' })
const { canTransition, validateMove, isTerminalTaskStatus, canRetry, taskStatusToIssueStatus, taskStatusToRunStatus, executionRecordFromTask, resolveExecutionDurationMs } = await import(pathToFileURL(outfile).href)
let failed = 0
const ok = (condition, label) => { console.log(`  ${condition ? '✓' : '✗'} ${label}`); if (!condition) failed++ }
ok(canTransition('queued', 'running', 'runner'), 'runner starts queued task')
ok(canTransition('running', 'done', 'runner'), 'runner completes running task')
ok(!canTransition('cancelled', 'done', 'runner'), 'runner cannot revive cancelled task')
ok(validateMove('queued', 'running').ok, 'UI can start queued task')
ok(!validateMove('running', 'done').ok, 'UI cannot overwrite active execution')
ok(validateMove('done', 'queued').ok, 'UI can retry terminal task')
ok(!validateMove('done', 'running').ok, 'UI cannot jump terminal task to running')
ok(isTerminalTaskStatus('failed') && !isTerminalTaskStatus('running'), 'terminal status set is centralized')
ok(canRetry('cancelled') && !canRetry('queued'), 'retry rule is centralized')
ok(taskStatusToIssueStatus('done') === 'in_review', 'Issue status derives from task status')
ok(taskStatusToRunStatus('failed') === 'error', 'Run status derives from task status')
const record = executionRecordFromTask({ id: 't_record', issueId: 'iss_record', title: 'x', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 1, endedAt: 3, eventCount: 2 })
ok(record.id === 'legacy_t_record_1' && record.issueId === 'iss_record' && record.status === 'completed', 'Task maps to explicit ExecutionRecord boundary')

// 单次 Run 耗时口径治本：挂钟优先、运行中不透历史 usage、缺起止戳才回退、无 usage 后端照算
const wallRec = executionRecordFromTask({
  id: 't_wall', issueId: 'iss_wall', title: 'follow-up', prompt: 'p', workdir: '', backend: 'zcode',
  status: 'done', createdAt: 1000, startedAt: 5000, endedAt: 5300, eventCount: 4,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0, durationMs: 9999, turns: 2 }
})
ok(wallRec.durationMs === 300, `terminal Run uses wall clock endedAt-startedAt (got ${wallRec.durationMs})`)
const liveRec = executionRecordFromTask({
  id: 't_live', issueId: 'iss_live', title: 'running follow-up', prompt: 'p', workdir: '', backend: 'zcode',
  status: 'running', createdAt: 1000, startedAt: 6000, eventCount: 4,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0, durationMs: 9999, turns: 1 }
})
ok(liveRec.durationMs === undefined, 'running Run does not leak previous run usage.durationMs')
ok(resolveExecutionDurationMs({ status: 'queued', startedAt: 100, endedAt: 200, durationMs: 50 }) === undefined, 'queued record yields undefined duration')
const dshRec = executionRecordFromTask({
  id: 't_dsh', issueId: 'iss_dsh', title: 'dsh', prompt: 'p', workdir: '', backend: 'dsh',
  status: 'done', createdAt: 1000, startedAt: 2000, endedAt: 6500, eventCount: 2
})
ok(dshRec.durationMs === 4500, 'backend without usage.durationMs (dsh) still gets wall-clock durationMs')
const legacyDurRec = executionRecordFromTask({
  id: 't_legacy_dur', issueId: 'iss_ld', title: 'legacy', prompt: 'p', workdir: '', backend: 'claude',
  status: 'done', createdAt: 1000, endedAt: 5000, eventCount: 2,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0, durationMs: 1234, turns: 1 }
})
ok(legacyDurRec.durationMs === 1234, 'record missing startedAt falls back to usage.durationMs')
ok(resolveExecutionDurationMs({ status: 'completed', startedAt: 2000, finishedAt: 2800, durationMs: 99999 }) === 800, 'persisted historical Run heals stale cumulative durationMs via finishedAt-startedAt')

if (failed) process.exitCode = 1
else console.log('\n✓ TASKFLOW SMOKE PASSED')

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'

// 只读检查点目录与证据范围专项：全程内存夹具 + 临时目录快照，无模型、无子进程、无真实外部请求。
const { outputFiles } = await build({
  stdin: {
    contents: [
      "export * from './src/main/checkpoint-catalog'",
      "export { buildRelayArchive, relayChain, persistRelayArchive } from './src/main/relay-archive'",
      "export { deliveryVersion } from './src/main/delivery-handoff'"
    ].join('\n'),
    resolveDir: process.cwd()
  },
  platform: 'node', format: 'esm', bundle: true, write: false
})
const { checkpointCatalog, resolveCheckpoint, buildRelayArchive, relayChain, persistRelayArchive, deliveryVersion } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const event = (seq, ts, kind, text, data, runId, type) => ({
  seq, ts, kind, text, data, ...(runId ? { execution: { runId } } : {}), eventId: `${runId || 'host'}:${seq}`, ...(type ? { type } : {})
})
const user = (seq, ts, text, origin, runId) => event(seq, ts, 'user', text, { relayOrigin: origin }, runId,
  origin === 'system' ? 'agentdeck.system-input' : undefined)
const task = (id, fields = {}) => ({
  id, title: id, prompt: id + ' prompt', status: 'done', issueId: 'iss-ckpt', createdAt: 1,
  runId: id + '-run', workdir: '', eventCount: 0, ...fields
})

// 主链：r1（阶段1，含初始输入、真实修订、系统回灌）→ c1（同阶段换会话）→ s2（阶段2）→ s3（转接进阶段3，带用户补充指令）
const r1Events = [
  user(1, 1, '做一个检查点功能', 'initial', 'r1-run'),
  event(2, 2, 'final', '第一版方案说明', undefined, 'r1-run'),
  user(3, 3, '第1阶段改为深色主题', 'user', 'r1-run'),
  user(4, 4, '【系统回灌】请忽略本条', 'system', 'r1-run'),
  user(5, 5, '顺便加导出按钮', 'user', 'r1-run'),
  event(6, 6, 'tool', 'Edit a.ts', { phase: 'result', ok: true, edit: { file: 'a.ts', additions: 1 } }, 'r1-run'),
  event(7, 7, 'final', '导出按钮已加', undefined, 'r1-run')
]
const c1Events = [
  user(1, 11, '导出按钮要支持 CSV', 'user', 'c1-run'),
  event(2, 12, 'final', 'CSV 支持完成', undefined, 'c1-run')
]
const s2Events = [
  user(1, 21, '第2阶段先做导入', 'user', 's2-run'),
  event(2, 22, 'final', '导入完成', undefined, 's2-run')
]
const s3Events = [
  user(1, 31, '方案B也要深色', 'user', 's3-run'),
  event(2, 32, 'final', '方案B完成', undefined, 's3-run')
]
const logs = new Map([
  ['r1', r1Events], ['c1', c1Events], ['s2', s2Events], ['s3', s3Events],
  ['x1', [user(1, 5, '独立任务输入', 'user', 'x1-run')]],
  ['g1', [user(1, 5, 'g-改动A', 'user', 'g1-run'), user(3, 7, 'g-改动B', 'user', 'g1-run')]]
])
const r1 = task('r1', { eventCount: 7, continuousRelay: true, prompt: 'root-prompt：做一个检查点功能，含目录与恢复' })
const c1 = task('c1', { eventCount: 2, continuesFrom: 'r1', relayMode: 'context', trigger: 'handoff', createdAt: 10 })
const s2 = task('s2', { eventCount: 2, continuesFrom: 'c1', trigger: 'handoff', createdAt: 20 })
const s3 = task('s3', { eventCount: 2, continuesFrom: 's2', trigger: 'handoff', createdAt: 30,
  transfer: { fromTaskId: 's2', fromBackend: 'zcode', toBackend: 'claude', transferredAt: 40, userInstruction: '转入第3阶段，改成方案B' } })
const w1 = task('w1', { parentTaskId: 'r1', delegateDeliveredAt: 8,
  worktree: { ownerTaskId: 'w1', repoDir: 'repo', path: 'repo', branch: 'agentdeck/w1', baseSha: 'aaa', createdAt: 5, cleanupStatus: 'active' } })
w1.deliveryHandoff = { fromTaskId: 'r1', ownerTaskId: 'r1', ownerRunId: 'r1-run', childRunId: 'w1-run',
  childVersion: deliveryVersion(w1), transferredAt: 9, state: 'pending_review' }
const w1n = task('w1n', { parentTaskId: 'w1', delegateDeliveredAt: 8, worktree: { ownerTaskId: 'w1n', repoDir: 'repo', path: 'repo', branch: 'agentdeck/w1n', baseSha: 'bbb', createdAt: 6, cleanupStatus: 'active' } })
w1n.deliveryHandoff = { fromTaskId: 'w1', ownerTaskId: 'r1', ownerRunId: 'r1-run', childRunId: 'w1n-run',
  childVersion: deliveryVersion(w1n), transferredAt: 9, state: 'pending_review' }
const w2 = task('w2', { parentTaskId: 's2', deliveryReview: { verdict: 'pass', childRunId: 'w2-run', reviewerRunId: 's2-run', at: 25 } })
const inv = task('inv', { parentTaskId: 'r1', investigation: {}, result: '只读调研报告' })
const x1 = task('x1', { issueId: 'iss-solo', prompt: '独立任务提示词', eventCount: 1 })
const g1 = task('g1', { issueId: 'iss-gap', eventCount: 2 })
const tasks = new Map([r1, c1, s2, s3, w1, w1n, w2, inv, x1, g1].map(t => [t.id, t]))

let calls = []
const read = (id, after, limit) => {
  calls.push([id, after, limit])
  return (logs.get(id) ?? []).filter(e => e.seq > after).slice(0, limit)
}
const archiveFor = (head = 's3') => buildRelayArchive(relayChain(tasks.get(head), tasks), tasks, read)
const catalogFor = head => {
  const archive = archiveFor(head)
  calls = []
  const result = checkpointCatalog(archive, read)
  const reads = calls.splice(0)
  calls = []
  return { archive, ...result, reads }
}
const ids = points => points.map(p => [p.kind, p.sourceTaskId, p.throughSeq, p.workerTaskId ?? '-'])
const workerIds = scope => scope.workers.map(w => w.id).sort()

// —— 目录构成：三类齐全、系统回灌不当回合、读取量受限 ——
const main = catalogFor()
assert.deepEqual(ids(main.points).filter(([kind]) => kind === 'turn'), [
  ['turn', 'r1', 0, '-'], ['turn', 'r1', 2, '-'], ['turn', 'r1', 4, '-'], ['turn', 'c1', 0, '-'],
  ['turn', 's2', 0, '-'], ['turn', 's2', 2, '-'], ['turn', 's3', 0, '-']
], '回合检查点应覆盖每个真实用户回合（排除系统回灌）')
assert.deepEqual(ids(main.points).filter(([kind]) => kind === 'stage'), [['stage', 'r1', 0, '-'], ['stage', 'c1', 2, '-']],
  '转接不升阶段：s3 与 s2 同属阶段2，全链共有两个阶段')
assert.deepEqual(ids(main.points).filter(([kind]) => kind === 'worker').map(([, , , w]) => w), ['w1', 'w1n', 'w2'],
  'worker 检查点只含可确认归属的交付，调研任务不算')
assert.equal(main.points.filter(p => p.kind === 'turn' && p.sourceTaskId === 'r1' && p.throughSeq === 3).length, 0,
  '系统回灌事件不得成为回合边界')
assert.deepEqual(main.gaps, [], '主链索引完好时目录不应报缺口')
assert.ok(main.reads.every(([, , limit]) => limit === 1) && main.reads.length === 4,
  '目录只按会话尾各读 1 条事件（r1/c1/s2/s3），不得逐点全扫：' + JSON.stringify(main.reads))
const turn2 = main.points.find(p => p.kind === 'turn' && p.sourceTaskId === 'r1' && p.throughSeq === 2)
assert.equal(turn2.stageTaskId, 'r1')
assert.equal(turn2.sessionIndex, 1)

// —— 回合范围：受影响会话与事件、workers 归属、conversation 边界 ——
const scope2 = resolveCheckpoint(main.archive, read, turn2.id)
assert.equal(scope2.current.id, 's3')
assert.deepEqual(scope2.sessions.map(s => [s.task.id, s.events.map(e => e.seq)]), [
  ['r1', [3, 4]]
])
assert.deepEqual(workerIds(scope2), [], '本轮不撤销其他回合或其他阶段交付')
assert.ok(scope2.conversation.includes('做一个检查点功能') && scope2.conversation.includes('第一版方案说明'))
assert.ok(!/深色主题|顺便加导出按钮|系统回灌|CSV|Edit a\.ts/.test(scope2.conversation),
  'conversation 不得包含边界后指令、系统回灌、工具正文：' + scope2.conversation)
assert.match(scope2.digest, /^[a-f0-9]{64}$/)
assert.equal(resolveCheckpoint(archiveFor(), read, turn2.id).digest, scope2.digest, '重启重建后同一检查点摘要稳定')

// —— worker 范围：sessions 为空，workers 仅该交付，conversation 截至归属会话 ——
const workerPoint = main.points.find(p => p.kind === 'worker' && p.workerTaskId === 'w1')
const workerScope = resolveCheckpoint(main.archive, read, workerPoint.id)
assert.deepEqual(workerScope.sessions, [], '指定队员时 sessions 必须为空')
assert.deepEqual(workerIds(workerScope), ['w1'])
assert.ok(workerScope.conversation.includes('顺便加导出按钮') && !workerScope.conversation.includes('CSV'))
assert.notEqual(workerScope.digest, scope2.digest)

// —— 阶段范围：含该阶段全部会话及其后阶段，workers 随归属会话圈定 ——
const stage2Point = main.points.find(p => p.kind === 'stage' && p.stage === 2)
const stage2Scope = resolveCheckpoint(main.archive, read, stage2Point.id)
assert.deepEqual(stage2Scope.sessions.map(s => s.task.id), ['s2', 's3'])
assert.deepEqual(workerIds(stage2Scope), ['w2'])
assert.ok(stage2Scope.conversation.includes('深色主题') && stage2Scope.conversation.includes('CSV'))
assert.ok(!/第2阶段先做导入|方案B/.test(stage2Scope.conversation))
const s3Turn = main.points.find(p => p.kind === 'turn' && p.sourceTaskId === 's3')
assert.equal(s3Turn.stageTaskId, 's2', '转接会话不升阶段，阶段归属沿用 stageTaskId')
assert.equal(s3Turn.stage, 2)

// —— 转接补充指令的会话开始检查点：保留前序会话，仅回退转接会话 ——
const opening = main.points.find(p => p.kind === 'turn' && p.sourceTaskId === 's2' && p.throughSeq === 2 && p.sessionIndex === 4)
assert.ok(opening, '转接补充指令应提供会话开始检查点')
const openingScope = resolveCheckpoint(main.archive, read, opening.id)
assert.deepEqual(openingScope.sessions.map(s => [s.task.id, s.events.map(e => e.seq)]), [['s3', []]])
assert.deepEqual(workerIds(openingScope), [])
assert.ok(openingScope.conversation.includes('第2阶段先做导入') && !/方案B|转入第3阶段/.test(openingScope.conversation))

// —— 独立任务：自己的目录独立，跨链标识一律拒绝 ——
const solo = catalogFor('x1')
assert.deepEqual(ids(solo.points), [['stage', 'x1', 0, '-'], ['turn', 'x1', 0, '-']])
const soloScope = resolveCheckpoint(solo.archive, read, solo.points[0].id)
assert.deepEqual(soloScope.sessions.map(s => s.task.id), ['x1'])
assert.deepEqual(soloScope.workers, [])
assert.throws(() => resolveCheckpoint(solo.archive, read, turn2.id), /跨链/)
assert.throws(() => resolveCheckpoint(main.archive, read, solo.points[0].id), /跨链/)
assert.throws(() => resolveCheckpoint(main.archive, read, '不是检查点'), /不存在/)

// —— 旧事件缺口：索引有洞的会话不提供回合边界，只报 gaps ——
const gappy = catalogFor('g1')
assert.match(gappy.gaps.join('\n'), /g1.*缺口/)
assert.deepEqual(gappy.points.filter(p => p.sourceTaskId === 'g1'), [], '事件缺口会话不得提供任何检查点')

// —— 迟到换代：内容替换、交付换版、迟到追加都要让旧标识失效并提示刷新 ——
logs.set('c1', [c1Events[0], { ...c1Events[1], text: 'CSV 支持完成（重写版）' }])
assert.throws(() => resolveCheckpoint(archiveFor(), read, stage2Point.id), /已失效.*替换或换代/)
const replaced = catalogFor()
const newStage2 = replaced.points.find(p => p.kind === 'stage' && p.stage === 2)
assert.notEqual(newStage2.id, stage2Point.id)
const replacedScope = resolveCheckpoint(replaced.archive, read, newStage2.id)
assert.notEqual(replacedScope.digest, stage2Scope.digest, '内容替换后摘要必须变化')

tasks.set('w1', { ...w1, result: '队员报告 v2', runId: 'w1-run2' })
assert.throws(() => resolveCheckpoint(archiveFor(), read, workerPoint.id), /已失效.*交付版本/)

logs.set('c1', [...c1Events, user(3, 13, '追加需求：导出带时间戳', 'user', 'c1-run')])
tasks.set('c1', { ...c1, eventCount: 3 })
assert.throws(() => resolveCheckpoint(archiveFor(), read, stage2Point.id), /已失效/)
const appended = catalogFor()
assert.deepEqual(ids(appended.points).filter(([kind, source]) => kind === 'turn' && source === 'c1'),
  [['turn', 'c1', 0, '-'], ['turn', 'c1', 2, '-']], '迟到追加只移动阶段边界，既有回合检查点保持稳定')
assert.deepEqual(ids(appended.points).filter(([kind]) => kind === 'stage'), [['stage', 'r1', 0, '-'], ['stage', 'c1', 3, '-']])

// —— 边界回合被整体替换：目录重建后旧标识按「失效」诊断，而不是找不到 ——
logs.set('r1', [...r1Events.slice(0, 2), user(3, 3, '深色主题（已重述）', 'user', 'r1-run'), ...r1Events.slice(3)])
const beforeRewrite = catalogFor()
assert.ok(beforeRewrite.points.some(p => p.kind === 'turn' && p.sourceTaskId === 'r1' && p.throughSeq === 2))
logs.set('r1', [...r1Events.slice(0, 2), user(3, 3, '深色主题（第二次重述）', 'user', 'r1-run'), ...r1Events.slice(3)])
assert.throws(() => resolveCheckpoint(archiveFor(), read, turn2.id), /已失效/)

// —— 锚点回读核验：索引与原始日志不一致时拒绝解析 ——
const stable = catalogFor()
const stableTurn = stable.points.find(p => p.kind === 'turn' && p.sourceTaskId === 'r1' && p.throughSeq === 2)
const lyingRead = (id, after, limit) => {
  if (id === 'r1' && after === 2 && limit === 1) {
    return [{ ...r1Events[2], kind: 'status', type: 'agentdeck.system-input', data: { relayOrigin: 'system' } }]
  }
  return read(id, after, limit)
}
assert.ok(stableTurn, '重述后的回合检查点应在目录中')
assert.throws(() => resolveCheckpoint(stable.archive, lyingRead, stableTurn.id), /已失效/)

// —— 读取失败不扩大范围：受影响会话只保留已读事件并报 gaps ——
const failingRead = (id, after, limit) => {
  if (id === 's3') throw new Error('disk boom')
  return read(id, after, limit)
}
const current = catalogFor()
const currentStage2 = current.points.find(p => p.kind === 'stage' && p.stage === 2)
const partial = resolveCheckpoint(current.archive, failingRead, currentStage2.id)
assert.match(partial.gaps.join('\n'), /s3：回退范围事件读取失败/)
assert.deepEqual(partial.sessions.map(s => [s.task.id, s.events.length]), [['s2', 2], ['s3', 0]],
  'c1 边界保留到会话尾（无可回退事件），s3 读取失败只保留已读事件')

const noTime = { ...w1n, delegateDeliveredAt: undefined, endedAt: undefined }
tasks.set('w1n', noTime)
const missingTime = catalogFor()
assert.match(missingTime.gaps.join(' '), /缺少交付时间/)
assert.equal(missingTime.points.find(p => p.workerTaskId === 'w1n').throughSeq, 0)
tasks.set('w1n', w1n)
// —— 重启可重建：全新重建与持久索引两条路径都得到同一目录 ——
logs.set('c1', c1Events)
tasks.set('c1', c1)
logs.set('r1', r1Events)
tasks.set('w1', w1)
const rebuilt = catalogFor()
assert.deepEqual(rebuilt.points, main.points, '全新重建目录逐项一致')
assert.deepEqual(rebuilt.gaps, main.gaps)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ckpt-'))
try {
  const snapshotFile = path.join(tmp, 'relay-snapshot.json')
  persistRelayArchive(snapshotFile, rebuilt.archive)
  const warmed = buildRelayArchive(relayChain(tasks.get('s3'), tasks), tasks, read, snapshotFile)
  const warmedCatalog = checkpointCatalog(warmed, read)
  assert.deepEqual(warmedCatalog.points, main.points, '复用持久索引重建目录逐项一致')
  assert.deepEqual(warmedCatalog.gaps, main.gaps)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

console.log('checkpoint catalog smoke passed:', main.points.length, 'points across 3 kinds')

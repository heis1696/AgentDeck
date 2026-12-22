// P0 迁移验证：0.3.x 旧格式 tasks.json → 0.4 新 schema（去 mode/squad → integration；悬挂 running 标失败）
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out', 'smoke-store.cjs')
await build({
  entryPoints: [path.join(root, 'src/main/store.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})
const { TaskStore, TASK_INDEX_SCHEMA_VERSION } = await import(pathToFileURL(outfile).href)

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-mig-'))
const tasksDir = path.join(tmp, 'tasks')
fs.mkdirSync(tasksDir, { recursive: true })
fs.writeFileSync(
  path.join(tasksDir, 'tasks.json'),
  JSON.stringify([
    {
      id: 't_old_leader', title: '旧领队', prompt: 'p', workdir: '', backend: 'zcode', mode: 'squad', status: 'running',
      squad: { phase: 'executing', maxWorkers: 3, integrationBranch: 'agentdeck/task-x', integrationNote: '改动已合入集成分支 agentdeck/task-x' },
      createdAt: 1, eventCount: 2
    },
    {
      id: 't_old_done', title: '旧完成领队', prompt: 'p', workdir: '', backend: 'zcode', mode: 'squad', status: 'done', result: 'r',
      squad: { phase: 'done', maxWorkers: 2, integrationBranch: 'agentdeck/task-y', integrationNote: '集成完成' },
      createdAt: 2, eventCount: 1
    },
    { id: 't_running', title: '普通运行中', prompt: 'p', workdir: '', backend: 'zcode', mode: 'single', status: 'running', createdAt: 3, eventCount: 0 },
    { id: 't_ok', title: '普通完成', prompt: 'p', workdir: '', backend: 'zcode', mode: 'single', status: 'done', result: 'r', createdAt: 4, eventCount: 1 }
  ])
)

const store = new TaskStore(tmp)
const list = store.list()
const by = (id) => list.find((t) => t.id === id)

console.log('旧 squad 任务迁移：')
ok(by('t_old_leader').status === 'running', '无归属证明的旧 running 保持原状态')
ok(!by('t_old_leader').error, '没有死亡证据不写入中断错误')
ok(by('t_old_leader').integration?.branch === 'agentdeck/task-x', 'integrationBranch → integration.branch')
ok(by('t_old_leader').integration?.note?.includes('agentdeck/task-x') === true, 'integrationNote → integration.note')
ok(!('mode' in by('t_old_leader')) && !('squad' in by('t_old_leader')), 'mode/squad 字段已剥离')

console.log('已完成旧 squad 任务迁移：')
ok(by('t_old_done').status === 'done', 'done 状态保持')
ok(by('t_old_done').integration?.branch === 'agentdeck/task-y', '集成信息保留（历史可看）')

console.log('普通任务：')
ok(by('t_running').status === 'running' && !by('t_running').error, '启动读取不擅自结束其他实例或身份未知的运行')
ok(by('t_ok').status === 'done' && by('t_ok').result === 'r', 'done 任务原样保留')

console.log('落盘：')
ok(Array.isArray(JSON.parse(fs.readFileSync(path.join(tasksDir, 'tasks.json'), 'utf8'))), '只读加载不自动迁移磁盘数据')
store.update('t_ok', { title: '显式更新' })
const saved = JSON.parse(fs.readFileSync(path.join(tasksDir, 'tasks.json'), 'utf8'))
ok(saved.schemaVersion === TASK_INDEX_SCHEMA_VERSION, 'tasks.json 写入显式 schema version')
ok(Array.isArray(saved.tasks) && saved.tasks.every((t) => !('mode' in t) && !('squad' in t)), 'tasks.json 已重写为新 schema')
const stable = JSON.stringify(saved)
const second = new TaskStore(tmp)
const savedAgain = JSON.parse(fs.readFileSync(path.join(tasksDir, 'tasks.json'), 'utf8'))
ok(second.get('t_old_leader')?.endedAt === saved.tasks.find((t) => t.id === 't_old_leader')?.endedAt, '重复加载不重新生成迁移时间戳')
ok(JSON.stringify(savedAgain) === stable, '重复迁移保持索引稳定')

console.log('显式版本边界：')
const { migrateTaskIndex } = await import(pathToFileURL(outfile).href)
const versionZero = migrateTaskIndex({ schemaVersion: 0, tasks: [{ id: 't_v0', title: 'v0', prompt: 'p', status: 'done', squad: 'malformed', futureField: 'drop-me' }] }, 123)
ok(versionZero.schemaVersion === TASK_INDEX_SCHEMA_VERSION, 'schemaVersion 0 通过显式迁移升级')
ok(versionZero.tasks[0]?.status === 'done' && !('squad' in versionZero.tasks[0]) && !('futureField' in versionZero.tasks[0]), '版本 0 不保留隐式 legacy 字段')
ok(migrateTaskIndex([null, {}, { id: 't_valid', title: 'valid', prompt: 'p' }]).tasks.length === 1, '无效索引条目被安全过滤')
let futureRejected = false
try {
  migrateTaskIndex({ schemaVersion: TASK_INDEX_SCHEMA_VERSION + 1, tasks: [] })
} catch {
  futureRejected = true
}
ok(futureRejected, '未来 schema version 明确拒绝而不降级')

console.log('P-1 派单身份与派单账迁移清洗：')
const p1Migrated = migrateTaskIndex({
  schemaVersion: TASK_INDEX_SCHEMA_VERSION,
  tasks: [
    {
      id: 't_p1_clean', title: 'clean', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 10, eventCount: 0,
      requestSpanId: 'rsp_1', segmentId: 'seg_t_p1_clean', dispatchId: 'dsp_1',
      dispatchLedger: {
        v: 1,
        spans: [{ id: 'rsp_1', segmentId: 'seg_t_p1_clean', origin: 'create', openedAt: 10, leaderCapable: true }],
        records: []
      },
      unknownP1Extra: 'drop-me'
    },
    {
      id: 't_p1_partial', title: 'partial', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 11, eventCount: 0,
      requestSpanId: '   ', segmentId: 999,
      dispatchLedger: {
        v: 1,
        spans: [{ id: 'rsp_ok', segmentId: 'seg_ok', origin: 'create', openedAt: 11 }, { id: '', origin: 'bad' }],
        records: [{ dispatchId: 'bad_rec' }]
      }
    },
    {
      id: 't_p1_bad_ver', title: 'badver', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 12, eventCount: 0,
      dispatchLedger: { v: 2, spans: [], records: [] }
    }
  ]
}, 500)
const p1Clean = p1Migrated.tasks.find((t) => t.id === 't_p1_clean')
const p1Partial = p1Migrated.tasks.find((t) => t.id === 't_p1_partial')
const p1BadVer = p1Migrated.tasks.find((t) => t.id === 't_p1_bad_ver')
ok(p1Clean?.requestSpanId === 'rsp_1' && p1Clean.segmentId === 'seg_t_p1_clean' && p1Clean.dispatchId === 'dsp_1' && p1Clean.dispatchLedger?.v === 1 && !('unknownP1Extra' in p1Clean), '合法 P-1 字段完整保留并剔除未知键')
ok(p1Partial && !('requestSpanId' in p1Partial) && !('segmentId' in p1Partial) && p1Partial.dispatchLedger?.spans.length === 1 && p1Partial.dispatchLedger?.records.length === 0 && p1Partial.dispatchLedger?.spans[0]?.degraded === true && !('sanitized' in p1Partial.dispatchLedger), '非法身份字符串被删、部分损坏派单账对应跨度标 degraded 且账上无 sanitized 键')
ok(p1BadVer && !('dispatchLedger' in p1BadVer), '未知版本派单账仅删账字段不丢弃任务')

console.log('P-2 归属字段与派单账新字段迁移清洗：')
const p2Migrated = migrateTaskIndex({
  schemaVersion: TASK_INDEX_SCHEMA_VERSION,
  tasks: [
    {
      id: 't_p2_valid', title: 'p2 valid', prompt: 'p', workdir: '', backend: 'zcode', status: 'running', createdAt: 20, eventCount: 0,
      delegateSourceRunId: 'run_1', delegateOwnerRunId: '  run_2  ',
      dispatchLedger: {
        v: 1,
        spans: [{ id: 'rsp_p2_1', segmentId: 'seg_p2', origin: 'create', openedAt: 20, collabProtocol: 'b1' }],
        records: [{
          dispatchId: 'dsp_p2_1', requestSpanId: 'rsp_p2_1', batchId: 'bat_1', originRunId: 'run_1', ownerRunId: 'run_2',
          protectable: true,
          adoptions: [{ fromRunId: 'run_1', toRunId: 'run_2', at: 25, trigger: 'failure', mode: 'full' }],
          barrier: { childRunId: 'crun_1', kind: 'review_started', at: 28 },
          isolated: { reason: '人工核对', at: 30 },
          writeScope: ['src/a.ts', 'src/b/'],
          requestKey: 'rk_1', requestKeyVersion: 1, channel: 'mcp', to: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'ok',
          acceptedAt: 21, state: 'linked', childTaskId: 't_c1', linkedAt: 22
        }]
      }
    },
    {
      id: 't_p2_bad_fields', title: 'p2 bad', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 21, eventCount: 0,
      delegateSourceRunId: 'run_1', delegateOwnerRunId: '   ',
      dispatchLedger: {
        v: 1,
        spans: [{ id: 'rsp_p2_bad', segmentId: 'seg_p2', origin: 'create', openedAt: 21, collabProtocol: 'invalid' }],
        records: [{
          dispatchId: 'dsp_p2_bad', requestSpanId: 'rsp_p2_bad', batchId: 'bat_1', originRunId: 'run_1', ownerRunId: 123,
          protectable: 'true', adoptions: 'bad', barrier: { childRunId: '', kind: 'bad', at: -1 },
          isolated: { reason: '', at: 1 }, writeScope: ['../bad.ts', 'src/keep.ts'],
          requestKey: 'rk_2', requestKeyVersion: 1, channel: 'mcp', to: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'keep',
          acceptedAt: 22, state: 'accepted'
        }]
      }
    }
  ]
}, 600)
const p2Valid = p2Migrated.tasks.find((t) => t.id === 't_p2_valid')
const p2Bad = p2Migrated.tasks.find((t) => t.id === 't_p2_bad_fields')
ok(
  p2Valid?.delegateOwnerRunId === 'run_2'
  && p2Valid.dispatchLedger?.spans[0]?.collabProtocol === 'b1'
  && p2Valid.dispatchLedger?.records[0]?.ownerRunId === 'run_2'
  && p2Valid.dispatchLedger?.records[0]?.protectable === true
  && p2Valid.dispatchLedger?.records[0]?.adoptions?.length === 1
  && p2Valid.dispatchLedger?.records[0]?.adoptions?.[0]?.mode === 'full'
  && p2Valid.dispatchLedger?.records[0]?.barrier?.kind === 'review_started'
  && p2Valid.dispatchLedger?.records[0]?.isolated?.reason === '人工核对'
  && JSON.stringify(p2Valid.dispatchLedger?.records[0]?.writeScope) === JSON.stringify(['src/a.ts', 'src/b/']),
  '合法 P-2 delegateOwnerRunId 与派单账新字段完整保留'
)
ok(
  p2Bad !== undefined
  && !('delegateOwnerRunId' in p2Bad)
  && p2Bad.dispatchLedger?.spans[0]?.collabProtocol === undefined
  && p2Bad.dispatchLedger?.spans[0]?.degraded === true
  && p2Bad.dispatchLedger?.records.length === 1
  && p2Bad.dispatchLedger?.records[0]?.ownerRunId === undefined
  && p2Bad.dispatchLedger?.records[0]?.protectable === undefined
  && p2Bad.dispatchLedger?.records[0]?.adoptions === undefined
  && p2Bad.dispatchLedger?.records[0]?.barrier === undefined
  && p2Bad.dispatchLedger?.records[0]?.isolated?.reason === '恢复字段损坏'
  && JSON.stringify(p2Bad.dispatchLedger?.records[0]?.writeScope) === JSON.stringify(['src/keep.ts']),
  '非法 P-2 恢复字段清洗时标为 isolated（恢复字段损坏）并清除 protectable，不丢整条记录与任务'
)

if (failed) {
  console.error(`\n❌ MIGRATION SMOKE FAILED (${failed})`)
  process.exit(1)
}
console.log('\n✅ MIGRATION SMOKE PASSED')

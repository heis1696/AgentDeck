// P-1 单 1A 契约与持久化层冒烟：
// 覆盖 shared/dispatch-identity.ts、main/dispatch-ledger.ts、TaskStore 迁移/事务/投影隔离、
// TaskService 创建期身份解析与防伪、IPC/sidecar/普通建单入口防线，以及 A3 聚合纯函数。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dispatch-id-bundles-'))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dispatch-id-data-'))

let failed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (!cond) failed++
}

const sources = [
  ['src/shared/dispatch-identity.ts', 'dispatch-identity.cjs'],
  ['src/shared/types.ts', 'types.cjs'],
  ['src/main/dispatch-ledger.ts', 'dispatch-ledger.cjs'],
  ['src/main/store.ts', 'store.cjs'],
  ['src/main/issue-store.ts', 'issue-store.cjs'],
  ['src/main/task-service.ts', 'task-service.cjs'],
  ['src/main/ipc-validation.ts', 'ipc-validation.cjs'],
  ['src/main/sidecar-server.ts', 'sidecar-server.cjs']
]

try {
  for (const [src, out] of sources) {
    await build({
      entryPoints: [path.join(root, src)],
      outfile: path.join(bundleDir, out),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron']
    })
  }

  const load = (name) => import(pathToFileURL(path.join(bundleDir, name)).href)
  const [
    identity,
    sharedTypes,
    ledgerCrypto,
    storeMod,
    issueStoreMod,
    taskServiceMod,
    ipcValMod,
    sidecarMod
  ] = await Promise.all(sources.map(([, out]) => load(out)))

  const {
    DISPATCH_LEDGER_VERSION,
    DISPATCH_LEDGER_MAX_SPANS,
    DISPATCH_LEDGER_MAX_RECORDS,
    DISPATCH_LEDGER_MAX_BYTES,
    DISPATCH_ATTEMPT_RECENT_CAP,
    DISPATCH_DECISIONS,
    DISPATCH_TASK_TYPES,
    DISPATCH_REJECT_CODES,
    DISPATCH_REJECT_CODE_LABELS,
    DISPATCH_SUMMARY_VARIANTS,
    REQUEST_SPAN_ID_PREFIX,
    DISPATCH_BATCH_ID_PREFIX,
    DISPATCH_ID_PREFIX,
    SEGMENT_ID_PREFIX,
    isDispatchDecision,
    isDispatchTaskType,
    isDispatchRejectCode,
    isDispatchAttemptKind,
    extractRequestSpanStamp,
    generateDispatchIdentityId,
    createRequestSpanId,
    createDispatchBatchId,
    createDispatchId,
    deriveSegmentId,
    createEmptyDispatchLedger,
    pruneDispatchLedger,
    normalizeDispatchLedger,
    openRequestSpan,
    closeRequestSpan,
    recordDispatchAccepted,
    recordDispatchLinked,
    recordDispatchBuildFailed,
    recordDispatchAbandoned,
    recordDispatchRejection,
    recordDispatchInvestigation,
    recordDispatchDecision,
    recordDispatchAttempt,
    recordDispatchDedupHit,
    markSpanDegraded,
    summarizeDispatchSpan,
    utf8ByteLength
  } = identity

  const { extractProtocolAction, PROTOCOL_ACTION_EVENT_TYPE } = sharedTypes
  const { computeDispatchRequestKey, computePromptDigest } = ledgerCrypto
  const { TaskStore, migrateTaskRecord, migrateTaskIndex, TASK_INDEX_SCHEMA_VERSION } = storeMod
  const { IssueStore } = issueStoreMod
  const { TaskService } = taskServiceMod
  const { parseTaskCreate, parseIssueCreate } = ipcValMod
  const { startSidecarServer } = sidecarMod

  // =========================================================================
  // 0. 常量、守卫、标识生成、sha256、事件戳与协议动作解析
  // =========================================================================
  console.log('0. 常量、守卫、标识与事件解析：')
  ok(DISPATCH_LEDGER_VERSION === 1 && DISPATCH_LEDGER_MAX_SPANS === 40 && DISPATCH_LEDGER_MAX_RECORDS === 80 && DISPATCH_LEDGER_MAX_BYTES === 65536, '版本与裁剪上限常量正确')
  ok(DISPATCH_DECISIONS.every((v) => isDispatchDecision(v)) && !isDispatchDecision('unknown'), 'DispatchDecision 常量与守卫')
  ok(DISPATCH_TASK_TYPES.every((v) => isDispatchTaskType(v)) && !isDispatchTaskType('invalid'), 'DispatchTaskType 常量与守卫')
  ok(DISPATCH_REJECT_CODES.every((v) => isDispatchRejectCode(v) && typeof DISPATCH_REJECT_CODE_LABELS[v] === 'string' && DISPATCH_REJECT_CODE_LABELS[v].length > 0), 'DispatchRejectCode 常量、守卫与文案表完整')
  ok(isDispatchAttemptKind('initial') && isDispatchAttemptKind('user_followup') && !isDispatchAttemptKind('other'), 'DispatchAttemptKind 守卫')

  const fixedBytes = (len) => new Uint8Array(len).fill(0xab)
  ok(createRequestSpanId({ now: 1000, randomBytes: fixedBytes }).startsWith(REQUEST_SPAN_ID_PREFIX), 'createRequestSpanId 前缀与确定性随机源')
  ok(createDispatchBatchId({ now: 1000, randomBytes: fixedBytes }).startsWith(DISPATCH_BATCH_ID_PREFIX), 'createDispatchBatchId 前缀')
  ok(createDispatchId({ now: 1000, randomBytes: fixedBytes }).startsWith(DISPATCH_ID_PREFIX), 'createDispatchId 前缀')
  ok(generateDispatchIdentityId('rsp_') !== generateDispatchIdentityId('rsp_'), '默认 crypto 随机源生成唯一标识')
  ok(deriveSegmentId('t_stage_1') === `${SEGMENT_ID_PREFIX}t_stage_1`, 'deriveSegmentId 确定性派生')

  const rk1 = computeDispatchRequestKey({ leaderTaskId: 't_lead', requestSpanId: 'rsp_1', segmentId: 'seg_t_lead', agentId: 'ag_w1', prompt: '实现功能' })
  const rk2 = computeDispatchRequestKey({ leaderTaskId: 't_lead', requestSpanId: 'rsp_1', segmentId: 'seg_t_lead', agentId: 'ag_w1', prompt: '实现功能' })
  const rk3 = computeDispatchRequestKey({ leaderTaskId: 't_lead', requestSpanId: 'rsp_2', segmentId: 'seg_t_lead', agentId: 'ag_w1', prompt: '实现功能' })
  ok(rk1 === rk2 && rk1 !== rk3 && /^[a-f0-9]{64}$/.test(rk1), 'computeDispatchRequestKey 确定性且随跨度区分')
  const digest = computePromptDigest('实现功能')
  ok(/^[a-f0-9]{16}$/.test(digest), 'computePromptDigest 为 16 位 hex')

  ok(
    JSON.stringify(extractRequestSpanStamp({ kind: 'user', data: { requestSpan: { id: 'rsp_1', opened: true, leaderCapable: true } } }))
      === JSON.stringify({ id: 'rsp_1', opened: true, leaderCapable: true }),
    'extractRequestSpanStamp 提取合法 user 事件戳'
  )
  ok(extractRequestSpanStamp({ kind: 'text', data: { requestSpan: { id: 'rsp_1' } } }) === null, '非 user 事件返回 null')
  ok(extractRequestSpanStamp({ kind: 'user', data: { requestSpan: { id: '   ' } } }) === null, '空 id 戳返回 null')
  ok(extractRequestSpanStamp({ kind: 'user', data: { requestSpan: { id: 'rsp_1', opened: 'yes' } } }) === null, '非法 opened 类型返回 null')

  const legacyRound = extractProtocolAction({ type: PROTOCOL_ACTION_EVENT_TYPE, data: { action: { kind: 'round', outcome: 'no_action', reason: 'done' } } })
  ok(JSON.stringify(legacyRound) === JSON.stringify({ kind: 'round', outcome: 'no_action', reason: 'done' }), '不带新字段的旧 round 事件解析结果逐字段不变')
  const fullRound = extractProtocolAction({ type: PROTOCOL_ACTION_EVENT_TYPE, data: { action: { kind: 'round', outcome: 'no_action', reason: 'done', dispatchDecision: 'self', dispatchReason: '只改冷却参数' } } })
  ok(fullRound?.dispatchDecision === 'self' && fullRound?.dispatchReason === '只改冷却参数', '带合法 dispatchDecision/dispatchReason 的 round 事件放行')
  const badFieldRound = extractProtocolAction({ type: PROTOCOL_ACTION_EVENT_TYPE, data: { action: { kind: 'round', outcome: 'action', reason: 'ok', dispatchDecision: 'bogus', dispatchReason: 42 } } })
  ok(badFieldRound?.kind === 'round' && badFieldRound.outcome === 'action' && !('dispatchDecision' in badFieldRound) && !('dispatchReason' in badFieldRound), '非法 dispatchDecision/dispatchReason 仅丢弃该字段而不使整条事件返回 null')

  // =========================================================================
  // 1. 迁移与清洗
  // =========================================================================
  console.log('1. 迁移与清洗：')
  const legacyTask = migrateTaskRecord({ id: 't_legacy', title: 'old', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 100, eventCount: 1, extraUnknownKey: 'drop' }, TASK_INDEX_SCHEMA_VERSION)
  ok(legacyTask !== null && legacyTask.id === 't_legacy' && !('extraUnknownKey' in legacyTask) && !('dispatchLedger' in legacyTask), '旧任务无新字段迁移后原样可用且剔除白名单外键')

  const validLedger = recordDispatchAccepted(
    openRequestSpan(undefined, { id: 'rsp_m1', segmentId: 'seg_t1', origin: 'create', openedAt: 10, leaderCapable: true }),
    { dispatchId: 'dsp_m1', requestSpanId: 'rsp_m1', batchId: 'bat_1', originRunId: 'run_1', requestKey: 'rk_m1', channel: 'mcp', to: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: '任务一', acceptedAt: 20 }
  )
  const partialCorrupt = {
    v: 1,
    spans: [validLedger.spans[0], { id: '', origin: 'create' }, null],
    records: [validLedger.records[0], { dispatchId: 'dsp_bad', state: 'bogus' }]
  }
  const migratedPartial = migrateTaskRecord({
    id: 't_partial', title: 'p', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 100, eventCount: 0,
    requestSpanId: '  rsp_m1  ', segmentId: '   ', dispatchId: 123, dispatchLedger: partialCorrupt
  }, TASK_INDEX_SCHEMA_VERSION)
  ok(migratedPartial !== null && migratedPartial.requestSpanId === 'rsp_m1' && !('segmentId' in migratedPartial) && !('dispatchId' in migratedPartial), '身份字符串合法保留 trim，空串/非字符串删除')
  ok(
    migratedPartial.dispatchLedger?.spans.length === 1
    && migratedPartial.dispatchLedger?.records.length === 1
    && migratedPartial.dispatchLedger?.spans[0]?.degraded === true
    && !('sanitized' in migratedPartial.dispatchLedger),
    '部分损坏派单账剔除非法条目、保留合法条目、按跨度标 degraded 且不含 sanitized 键'
  )

  // 清洗作用域细化：仅单个跨度记录损坏时只降级该跨度，其他跨度照常聚合
  let twoSpanLedger = openRequestSpan(undefined, { id: 'rsp_scope_1', segmentId: 'seg_s', origin: 'create', openedAt: 100, leaderCapable: true })
  twoSpanLedger = recordDispatchAccepted(twoSpanLedger, { dispatchId: 'dsp_sc1', requestSpanId: 'rsp_scope_1', batchId: 'bat_s', originRunId: 'run_s', requestKey: 'rk_sc1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '跨度一', acceptedAt: 101 })
  twoSpanLedger = recordDispatchLinked(twoSpanLedger, { dispatchId: 'dsp_sc1', childTaskId: 't_sc1', linkedAt: 102 })
  twoSpanLedger = openRequestSpan(twoSpanLedger, { id: 'rsp_scope_2', segmentId: 'seg_s', origin: 'followup', openedAt: 200, leaderCapable: true })
  twoSpanLedger = recordDispatchAccepted(twoSpanLedger, { dispatchId: 'dsp_sc2', requestSpanId: 'rsp_scope_2', batchId: 'bat_s2', originRunId: 'run_s2', requestKey: 'rk_sc2', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: '跨度二', acceptedAt: 201 })
  twoSpanLedger = recordDispatchLinked(twoSpanLedger, { dispatchId: 'dsp_sc2', childTaskId: 't_sc2', linkedAt: 202 })

  const oneBadRecRaw = {
    ...twoSpanLedger,
    records: [
      ...twoSpanLedger.records,
      { dispatchId: 'dsp_bad_only_span1', requestSpanId: 'rsp_scope_1', state: 'bogus' }
    ]
  }
  const oneBadRecClean = normalizeDispatchLedger(oneBadRecRaw)
  ok(
    oneBadRecClean?.spans.find((s) => s.id === 'rsp_scope_1')?.degraded === true
    && oneBadRecClean?.spans.find((s) => s.id === 'rsp_scope_2')?.degraded === undefined
    && !('sanitized' in oneBadRecClean)
    && summarizeDispatchSpan(oneBadRecClean, 'rsp_scope_1', { leaderCapable: true, isActive: false })?.variant === 'unavailable'
    && summarizeDispatchSpan(oneBadRecClean, 'rsp_scope_2', { leaderCapable: true, isActive: false })?.variant === 'created',
    '单条带可读 requestSpanId 的非法记录仅把所属跨度标 degraded，其他跨度照常聚合'
  )

  // 可修复字段损坏的记录同样只把所属跨度标 degraded
  const oneRepairedRecRaw = {
    ...twoSpanLedger,
    records: [
      { ...twoSpanLedger.records[0], taskType: 'not_a_type' },
      twoSpanLedger.records[1]
    ]
  }
  const oneRepairedRecClean = normalizeDispatchLedger(oneRepairedRecRaw)
  ok(
    oneRepairedRecClean?.spans.find((s) => s.id === 'rsp_scope_1')?.degraded === true
    && oneRepairedRecClean?.spans.find((s) => s.id === 'rsp_scope_2')?.degraded === undefined
    && summarizeDispatchSpan(oneRepairedRecClean, 'rsp_scope_2', { leaderCapable: true, isActive: false })?.variant === 'created',
    '带可读 requestSpanId 的记录可选字段被修复时仅降级所属跨度'
  )

  // 不可解析记录 / 跨度缺失归属 / 重复 id / pruned 损坏：全部在账跨度标 degraded
  const unparseableRecClean = normalizeDispatchLedger({ ...twoSpanLedger, records: [...twoSpanLedger.records, 'not-a-record'] })
  const dupIdClean = normalizeDispatchLedger({ ...twoSpanLedger, records: [...twoSpanLedger.records, twoSpanLedger.records[0]] })
  const badPrunedClean = normalizeDispatchLedger({ ...twoSpanLedger, pruned: { spans: -1, records: 0 } })
  const orphanBadRecClean = normalizeDispatchLedger({
    ...twoSpanLedger,
    records: [...twoSpanLedger.records, { dispatchId: 'dsp_bad_orphan', requestSpanId: 'rsp_not_in_ledger', state: 'bogus' }]
  })
  ok(
    unparseableRecClean?.spans.every((s) => s.degraded === true)
    && dupIdClean?.spans.every((s) => s.degraded === true)
    && badPrunedClean?.spans.every((s) => s.degraded === true)
    && orphanBadRecClean?.spans.every((s) => s.degraded === true)
    && !('sanitized' in unparseableRecClean),
    '不可解析记录、重复 id、pruned 损坏或未知归属记录均使在账全部跨度标 degraded'
  )

  // 清洗后新开跨度并受理一单，新跨度照常聚合不受旧清洗影响
  let afterCleanNewSpan = openRequestSpan(unparseableRecClean, { id: 'rsp_scope_new', segmentId: 'seg_s', origin: 'followup', openedAt: 300, leaderCapable: true })
  afterCleanNewSpan = recordDispatchAccepted(afterCleanNewSpan, {
    dispatchId: 'dsp_sc_new', requestSpanId: 'rsp_scope_new', batchId: 'bat_s3', originRunId: 'run_s3',
    requestKey: 'rk_sc_new', channel: 'mcp', to: 'W3', promptDigest: digest, promptExcerpt: '清洗后新跨度', acceptedAt: 301
  })
  const sAfterCleanNew = summarizeDispatchSpan(afterCleanNewSpan, 'rsp_scope_new', { leaderCapable: true, isActive: true })
  ok(
    afterCleanNewSpan.spans.find((s) => s.id === 'rsp_scope_new')?.degraded === undefined
    && sAfterCleanNew?.variant === 'preparing' && sAfterCleanNew.headline === '已受理 1' && sAfterCleanNew.sub === '建单中'
    && summarizeDispatchSpan(afterCleanNewSpan, 'rsp_scope_1', { leaderCapable: true, isActive: false })?.variant === 'unavailable',
    '清洗后新开跨度并受理一单不受历史清洗影响，正常聚合为 preparing'
  )

  // normalize 对已清洗结果重复执行幂等（深比较相等且 JSON 逐字节稳定）
  const reNormalizedOne = normalizeDispatchLedger(oneBadRecClean)
  const reNormalizedAll = normalizeDispatchLedger(unparseableRecClean)
  let normalizeIdempotent = true
  try {
    assert.deepStrictEqual(reNormalizedOne, oneBadRecClean)
    assert.deepStrictEqual(reNormalizedAll, unparseableRecClean)
    assert.strictEqual(JSON.stringify(reNormalizedOne), JSON.stringify(oneBadRecClean))
    assert.strictEqual(JSON.stringify(reNormalizedAll), JSON.stringify(unparseableRecClean))
  } catch {
    normalizeIdempotent = false
  }
  ok(normalizeIdempotent, '对清洗结果再次 normalizeDispatchLedger 深比较相等且无新变化')

  // 旧数据带 sanitized: true 时全部在账跨度标 degraded 且输出不含 sanitized 键
  const legacySanitizedClean = normalizeDispatchLedger({ ...twoSpanLedger, sanitized: true })
  ok(
    legacySanitizedClean !== undefined
    && legacySanitizedClean.spans.length === 2
    && legacySanitizedClean.spans.every((s) => s.degraded === true)
    && !('sanitized' in legacySanitizedClean)
    && summarizeDispatchSpan(legacySanitizedClean, 'rsp_scope_1', { leaderCapable: true, isActive: false })?.detail.unavailableReason === 'degraded'
    && summarizeDispatchSpan(legacySanitizedClean, 'rsp_scope_2', { leaderCapable: true, isActive: false })?.detail.unavailableReason === 'degraded',
    '旧数据带 sanitized: true 时在账跨度全部标 degraded 且输出不含 sanitized 键'
  )

  const migratedWholeCorrupt = migrateTaskRecord({
    id: 't_corrupt_ledger', title: 'c', prompt: 'p', workdir: '', backend: 'zcode', status: 'done', createdAt: 100, eventCount: 0,
    dispatchLedger: { v: 99, spans: [], records: [] }
  }, TASK_INDEX_SCHEMA_VERSION)
  ok(migratedWholeCorrupt !== null && !('dispatchLedger' in migratedWholeCorrupt), '未知版本派单账清洗后删字段而非整条任务丢弃')
  ok(normalizeDispatchLedger('not-an-object') === undefined && normalizeDispatchLedger(null) === undefined && normalizeDispatchLedger({ v: 1, spans: 'bad', records: [] }) === undefined, '整体非法或顶层形状损坏返回 undefined')
  const stableJson1 = JSON.stringify(migrateTaskIndex({ schemaVersion: TASK_INDEX_SCHEMA_VERSION, tasks: [migratedPartial] }, 1000))
  const stableJson2 = JSON.stringify(migrateTaskIndex(JSON.parse(stableJson1), 2000))
  ok(stableJson1 === stableJson2, '含派单账的重复迁移输出逐字节稳定')

  // =========================================================================
  // 2. 纯归约函数全覆盖（含不可变性与无变化返回同一引用）
  // =========================================================================
  console.log('2. 纯归约函数：')
  let l0 = createEmptyDispatchLedger()
  let l1 = openRequestSpan(l0, { id: 'rsp_1', segmentId: 'seg_lead', origin: 'create', trigger: 'manual', openedAt: 100, openedRunId: 'run_1', leaderCapable: true })
  ok(l1 !== l0 && l0.spans.length === 0 && l1.spans.length === 1 && l1.spans[0].leaderCapable === true, 'openRequestSpan 新建跨度且不原地修改入参')
  ok(openRequestSpan(l1, { id: 'rsp_1', segmentId: 'seg_lead', origin: 'create', openedAt: 200 }) === l1, 'openRequestSpan 重复 id 幂等返回同一引用')

  // 受理 + shadowOf 观测 + 文本钳制
  const longPrompt = '第一行\n第二行   ' + '字'.repeat(60)
  let l2 = recordDispatchAccepted(l1, {
    dispatchId: 'dsp_1', requestSpanId: 'rsp_1', batchId: 'bat_1', originRunId: 'run_1', originTurnId: 'turn_1',
    requestKey: rk1, channel: 'mcp', to: 'ZCode', agentId: 'ag_z', promptDigest: digest, promptExcerpt: longPrompt, taskType: 'feature', acceptedAt: 110
  })
  ok(l2.records.length === 1 && !l2.records[0].promptExcerpt.includes('\n') && Array.from(l2.records[0].promptExcerpt).length <= 40 && l2.records[0].state === 'accepted', 'recordDispatchAccepted 单行 40 字摘录与初始 accepted 状态')
  ok(recordDispatchAccepted(l2, { dispatchId: 'dsp_bad_span', requestSpanId: 'rsp_missing', batchId: 'bat_1', originRunId: 'run_1', requestKey: 'rk_x', channel: 'mcp', to: 'Z', promptDigest: digest, promptExcerpt: 'x', acceptedAt: 115 }) === l2, '找不到 requestSpanId 时返回原账不抛错')

  // 同 requestKey 第二条受理记录自动带 shadowOf / shadowStateAtAccept
  let l3 = recordDispatchAccepted(l2, {
    dispatchId: 'dsp_2', requestSpanId: 'rsp_1', batchId: 'bat_1', originRunId: 'run_2', retryOfRunId: 'run_1',
    requestKey: rk1, channel: 'mcp', to: 'ZCode', agentId: 'ag_z', promptDigest: digest, promptExcerpt: '重试同键', acceptedAt: 120
  })
  ok(l3.records[1].shadowOf === 'dsp_1' && l3.records[1].shadowStateAtAccept === 'accepted' && l3.records[1].retryOfRunId === 'run_1', '同 requestKey 新受理自动记录 shadowOf 与 shadowStateAtAccept')

  // 关联、重复关联幂等、重复指向同一子单防冲突
  let l4 = recordDispatchLinked(l3, { dispatchId: 'dsp_1', childTaskId: 't_child_1', linkedAt: 130 })
  ok(l4.records[0].state === 'linked' && l4.records[0].childTaskId === 't_child_1' && l4.records[0].linkedAt === 130, 'recordDispatchLinked 转为 linked')
  ok(recordDispatchLinked(l4, { dispatchId: 'dsp_1', childTaskId: 't_child_1', linkedAt: 140 }) === l4, 'recordDispatchLinked 重复调用返回原引用')
  ok(recordDispatchLinked(l4, { dispatchId: 'dsp_2', childTaskId: 't_child_1', linkedAt: 140 }) === l4, '不允许两条 linked 指向同一 childTaskId')
  ok(recordDispatchLinked(l4, { dispatchId: 'dsp_missing', childTaskId: 't_x', linkedAt: 140 }) === l4, '未知 dispatchId 返回原引用不抛错')

  // 建单失败与中止
  let l5 = recordDispatchBuildFailed(l4, { dispatchId: 'dsp_2', failReason: '建树失败：' + '错'.repeat(150) })
  ok(l5.records[1].state === 'build_failed' && Array.from(l5.records[1].failReason).length <= 120, 'recordDispatchBuildFailed 钳制 120 字')
  let l6 = recordDispatchAccepted(l5, { dispatchId: 'dsp_3', requestSpanId: 'rsp_1', batchId: 'bat_1', originRunId: 'run_1', requestKey: 'rk_3', channel: 'borrow', borrowId: 'brw_1', to: 'H基米', promptDigest: digest, promptExcerpt: '借调单', acceptedAt: 150 })
  l6 = recordDispatchAbandoned(l6, { dispatchId: 'dsp_3' })
  ok(l6.records[2].state === 'abandoned', 'recordDispatchAbandoned 转为 abandoned')
  ok(recordDispatchAbandoned(l6, { dispatchId: 'dsp_1' }) === l6, '已 linked 记录不被 abandoned 覆写')

  // 受理前拒绝、调查、调度说明（后写覆盖）、落盘查重命中、标记 degraded
  let l7 = recordDispatchRejection(l6, { requestSpanId: 'rsp_1', code: 'budget', reason: '额度不足', at: 160 })
  l7 = recordDispatchRejection(l7, { requestSpanId: 'rsp_1', code: 'guard', reason: '护栏拒因：' + '长'.repeat(120), at: 170 })
  l7 = recordDispatchRejection(l7, { requestSpanId: 'rsp_1', code: 'budget', at: 180 })
  ok(l7.spans[0].rejections?.count === 3 && l7.spans[0].rejections.byCode.budget === 2 && l7.spans[0].rejections.byCode.guard === 1 && l7.spans[0].rejections.last?.code === 'budget' && l7.spans[0].rejections.last?.at === 180, 'recordDispatchRejection 按 code 计数并记录 last')
  const l7Guard = recordDispatchRejection(l6, { requestSpanId: 'rsp_1', code: 'guard', reason: 'a'.repeat(120), at: 170 })
  ok(Array.from(l7Guard.spans[0].rejections.last.reason).length <= 80, '拒绝 reason 钳制 80 字')

  let l8 = recordDispatchInvestigation(l7, { requestSpanId: 'rsp_1' })
  l8 = recordDispatchInvestigation(l8, { requestSpanId: 'rsp_1', delta: 2 })
  ok(l8.spans[0].investigations === 3, 'recordDispatchInvestigation 累加计数')

  let l9 = recordDispatchDecision(l8, { requestSpanId: 'rsp_1', value: 'defer', reason: '先看看', at: 190, runId: 'run_1' })
  l9 = recordDispatchDecision(l9, { requestSpanId: 'rsp_1', value: 'self', reason: '只改冷却参数', at: 200, runId: 'run_1' })
  ok(l9.spans[0].decision?.value === 'self' && l9.spans[0].decision?.reason === '只改冷却参数' && l9.spans[0].decision?.at === 200, 'recordDispatchDecision 后写覆盖')
  ok(recordDispatchDecision(l9, { requestSpanId: 'rsp_1', value: 'self', reason: '只改冷却参数', at: 200, runId: 'run_1' }) === l9, 'recordDispatchDecision 相同值幂等返回原引用')

  let l10 = recordDispatchDedupHit(l9, { dispatchId: 'dsp_1' })
  l10 = recordDispatchDedupHit(l10, { childTaskId: 't_child_1' })
  ok(l10.records[0].dedupHits === 2, 'recordDispatchDedupHit 支持 dispatchId 与 childTaskId 定位累加')

  let l11 = markSpanDegraded(l10, 'rsp_1')
  ok(l11.spans[0].degraded === true && markSpanDegraded(l11, 'rsp_1') === l11, 'markSpanDegraded 标脏且幂等')

  // 四种 closeState 与 hasOutstanding
  let lClose = createEmptyDispatchLedger()
  const closeStates = [
    ['rsp_c1', 'settled', false],
    ['rsp_c2', 'superseded', true],
    ['rsp_c3', 'cancelled', true],
    ['rsp_c4', 'incomplete', true]
  ]
  for (let i = 0; i < closeStates.length; i++) {
    const [sid, state, out] = closeStates[i]
    lClose = openRequestSpan(lClose, { id: sid, segmentId: 'seg_c', origin: 'followup', openedAt: 100 + i * 10 })
    lClose = closeRequestSpan(lClose, { requestSpanId: sid, closedAt: 105 + i * 10, closeState: state, hasOutstanding: out })
  }
  ok(
    lClose.spans[0].closeState === 'settled' && !lClose.spans[0].hasOutstanding
    && lClose.spans[1].closeState === 'superseded' && lClose.spans[1].hasOutstanding === true
    && lClose.spans[2].closeState === 'cancelled' && lClose.spans[2].hasOutstanding === true
    && lClose.spans[3].closeState === 'incomplete' && lClose.spans[3].hasOutstanding === true,
    'closeRequestSpan 四种 closeState 与 hasOutstanding 正确'
  )
  ok(closeRequestSpan(lClose, { requestSpanId: 'rsp_c1', closedAt: 999, closeState: 'cancelled' }) === lClose, '已关闭跨度不重复覆盖终态')

  // =========================================================================
  // 3. 执行尝试：自动补关联、按 (childTaskId, childRunId) 幂等、recent 封顶 4 与 counts/first 保留
  // =========================================================================
  console.log('3. 执行尝试幂等与上限：')
  let lAtt = openRequestSpan(undefined, { id: 'rsp_a', segmentId: 'seg_a', origin: 'create', openedAt: 100 })
  lAtt = recordDispatchAccepted(lAtt, { dispatchId: 'dsp_a', requestSpanId: 'rsp_a', batchId: 'bat_a', originRunId: 'run_p', requestKey: 'rk_a', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '尝试测试', acceptedAt: 101 })
  // 父记录尚未 linked 时顺带补关联
  lAtt = recordDispatchAttempt(lAtt, { dispatchId: 'dsp_a', childTaskId: 't_c_a', childRunId: 'crun_1', kind: 'initial', startedAt: 105 })
  ok(lAtt.records[0].state === 'linked' && lAtt.records[0].childTaskId === 't_c_a' && lAtt.records[0].linkedAt === 105, '父记录尚未 linked 时 recordDispatchAttempt 顺带补关联')
  // 同一 (childTaskId, childRunId) 重复上报幂等
  ok(recordDispatchAttempt(lAtt, { dispatchId: 'dsp_a', childTaskId: 't_c_a', childRunId: 'crun_1', kind: 'initial', startedAt: 106 }) === lAtt, '同一 (childTaskId, childRunId) 重复上报只记一次')
  // 超过 recent 上限（4）后再上报多轮，验证 counts 不丢、first 保留、对 first 重复上报仍幂等
  const extraAttempts = [
    ['crun_2', 'auto_retry', 110],
    ['crun_3', 'followup', 120],
    ['crun_4', 'followup', 130],
    ['crun_5', 'user_followup', 140],
    ['crun_6', 'rerun', 150]
  ]
  for (const [runId, kind, ts] of extraAttempts) {
    lAtt = recordDispatchAttempt(lAtt, { dispatchId: 'dsp_a', childTaskId: 't_c_a', childRunId: runId, kind, startedAt: ts })
  }
  const att = lAtt.records[0].attempts
  ok(
    att.first?.childRunId === 'crun_1'
    && att.recent.length === DISPATCH_ATTEMPT_RECENT_CAP
    && att.recent.map((x) => x.childRunId).join(',') === 'crun_3,crun_4,crun_5,crun_6'
    && att.counts.initial === 1
    && att.counts.auto_retry === 1
    && att.counts.followup === 2
    && att.counts.user_followup === 1
    && att.counts.rerun === 1,
    '超过 recent 上限 4 后 first 保留、recent 保持最新 4 条、各 kind 累计数完整'
  )
  ok(recordDispatchAttempt(lAtt, { dispatchId: 'dsp_a', childTaskId: 't_c_a', childRunId: 'crun_1', kind: 'initial', startedAt: 199 }) === lAtt, 'first 已滑出 recent 后重复上报仍按 first 幂等')
  ok(recordDispatchAttempt(lAtt, { dispatchId: 'dsp_a', childTaskId: 't_c_a', childRunId: 'crun_6', kind: 'rerun', startedAt: 199 }) === lAtt, 'recent 中已存在尝试重复上报幂等')

  // =========================================================================
  // 4. 裁剪三种情形 + 64 KiB 字节上限
  // =========================================================================
  console.log('4. 派单账裁剪：')
  // 4a. 单一跨度超过 80 单（已结算）
  let lSingle = openRequestSpan(undefined, { id: 'rsp_big', segmentId: 'seg_big', origin: 'create', openedAt: 100, leaderCapable: true })
  for (let i = 0; i < 95; i++) {
    lSingle = recordDispatchAccepted(lSingle, {
      dispatchId: `dsp_big_${i}`, requestSpanId: 'rsp_big', batchId: 'bat_big', originRunId: 'run_big',
      requestKey: `rk_big_${i}`, channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: `单 ${i}`, acceptedAt: 200 + i
    })
    lSingle = recordDispatchLinked(lSingle, { dispatchId: `dsp_big_${i}`, childTaskId: `t_big_${i}`, linkedAt: 300 + i })
  }
  ok(
    lSingle.records.length === DISPATCH_LEDGER_MAX_RECORDS
    && lSingle.spans.length === 1
    && lSingle.spans[0].recordsPruned === 15
    && lSingle.pruned?.records === 15
    && lSingle.pruned?.spans === 0
    && utf8ByteLength(JSON.stringify(lSingle)) <= DISPATCH_LEDGER_MAX_BYTES,
    '单一跨度超过 80 已结算单：裁至 80、pruned/recordsPruned=15、整账 ≤ 64 KiB'
  )

  // 4b. 超过 40 个已关闭跨度
  let lManySpans = createEmptyDispatchLedger()
  for (let i = 0; i < 48; i++) {
    const sid = `rsp_many_${i}`
    lManySpans = openRequestSpan(lManySpans, { id: sid, segmentId: 'seg_many', origin: i === 0 ? 'create' : 'followup', openedAt: 1000 + i * 10, leaderCapable: true })
    lManySpans = recordDispatchAccepted(lManySpans, {
      dispatchId: `dsp_many_${i}`, requestSpanId: sid, batchId: `bat_${i}`, originRunId: `run_${i}`,
      requestKey: `rk_many_${i}`, channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: `跨度 ${i}`, acceptedAt: 1001 + i * 10
    })
    lManySpans = recordDispatchLinked(lManySpans, { dispatchId: `dsp_many_${i}`, childTaskId: `t_many_${i}`, linkedAt: 1002 + i * 10 })
    lManySpans = closeRequestSpan(lManySpans, { requestSpanId: sid, closedAt: 1005 + i * 10, closeState: 'settled' })
  }
  ok(
    lManySpans.spans.length === DISPATCH_LEDGER_MAX_SPANS
    && lManySpans.spans[0].id === 'rsp_many_8'
    && lManySpans.pruned?.spans === 8
    && lManySpans.pruned?.records === 8
    && utf8ByteLength(JSON.stringify(lManySpans)) <= DISPATCH_LEDGER_MAX_BYTES,
    '超过 40 个已关闭跨度：裁掉最早 8 个跨度及其记录，整账 ≤ 64 KiB'
  )

  // 4c. 含未结算记录（accepted）与未关闭跨度：在途身份绝不被裁，允许软超
  let lInflight = openRequestSpan(undefined, { id: 'rsp_open', segmentId: 'seg_open', origin: 'create', openedAt: 100, leaderCapable: true })
  for (let i = 0; i < 90; i++) {
    lInflight = recordDispatchAccepted(lInflight, {
      dispatchId: `dsp_inf_${i}`, requestSpanId: 'rsp_open', batchId: 'bat_inf', originRunId: 'run_inf',
      requestKey: `rk_inf_${i}`, channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: `在途 ${i}`, acceptedAt: 100 + i
    })
  }
  ok(lInflight.records.length === 90 && lInflight.pruned === undefined, '90 条 accepted 在途记录均不被裁（允许软超）')
  // 45 个已关闭跨度中，最早 1 个挂有 accepted 记录 -> 该跨度不得被裁，改裁次早跨度
  let lProtectedClosed = createEmptyDispatchLedger()
  for (let i = 0; i < 45; i++) {
    const sid = `rsp_prot_${i}`
    lProtectedClosed = openRequestSpan(lProtectedClosed, { id: sid, segmentId: 'seg_p', origin: 'followup', openedAt: 100 + i * 10 })
    if (i === 0) {
      lProtectedClosed = recordDispatchAccepted(lProtectedClosed, {
        dispatchId: 'dsp_prot_0', requestSpanId: sid, batchId: 'bat_p', originRunId: 'run_p',
        requestKey: 'rk_p0', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '未结算', acceptedAt: 101
      })
    }
    lProtectedClosed = closeRequestSpan(lProtectedClosed, { requestSpanId: sid, closedAt: 105 + i * 10, closeState: i === 0 ? 'superseded' : 'settled', hasOutstanding: i === 0 })
  }
  ok(lProtectedClosed.spans.length === 40 && lProtectedClosed.spans.some((s) => s.id === 'rsp_prot_0') && lProtectedClosed.records.some((r) => r.dispatchId === 'dsp_prot_0'), '挂有 accepted 记录的已关闭跨度不被裁')

  // 4d. 字节上限硬门控（即使记录数与跨度数都在 80/40 以内，超字节时仍按序裁到 <= 64 KiB）
  let lHeavy = createEmptyDispatchLedger()
  for (let i = 0; i < 30; i++) {
    const sid = `rsp_heavy_${i}`
    lHeavy = openRequestSpan(lHeavy, { id: sid, segmentId: 'seg_h', origin: 'followup', openedAt: 100 + i })
    for (let j = 0; j < 2; j++) {
      const did = `dsp_h_${i}_${j}`
      lHeavy = recordDispatchAccepted(lHeavy, {
        dispatchId: did, requestSpanId: sid, batchId: 'bat_h', originRunId: 'run_h',
        requestKey: 'k'.repeat(64) + `_${i}_${j}`, channel: 'mcp', to: 'WorkerName', agentId: 'ag_worker',
        promptDigest: digest, promptExcerpt: '中文摘要'.repeat(10), acceptedAt: 100 + i * 10 + j
      })
      lHeavy = recordDispatchBuildFailed(lHeavy, { dispatchId: did, failReason: '建单失败详情说明'.repeat(15) })
    }
    lHeavy = closeRequestSpan(lHeavy, { requestSpanId: sid, closedAt: 200 + i, closeState: 'settled' })
  }
  const tightPruned = pruneDispatchLedger(lHeavy, { maxBytes: 8 * 1024 })
  ok(utf8ByteLength(JSON.stringify(tightPruned)) <= 8 * 1024 && (tightPruned.pruned?.records ?? 0) > 0, '按 UTF-8 字节上限裁剪后整账不超过上限')
  ok(utf8ByteLength(JSON.stringify(lHeavy)) <= DISPATCH_LEDGER_MAX_BYTES, '真实重负载账默认 ≤ 64 KiB')

  // =========================================================================
  // 5. 两个 TaskStore 实例交错写入不丢更新 + 无变化不写盘 + 不抛错包装
  // =========================================================================
  console.log('5. 双实例并发事务写入与容错：')
  const storeA = new TaskStore(dataDir)
  const storeB = new TaskStore(dataDir)
  const leader = storeA.create({ title: '双实例领队', prompt: 'p', workdir: '', backend: 'zcode' })
  storeA.mutateDispatchLedger(leader.id, (cur) => openRequestSpan(cur, { id: 'rsp_dual', segmentId: deriveSegmentId(leader.id), origin: 'create', openedAt: 1000, leaderCapable: true }))

  // 交错通过 storeA 和 storeB 追加不同受理、尝试、拒因
  storeB.mutateDispatchLedger(leader.id, (cur) => recordDispatchAccepted(cur, {
    dispatchId: 'dsp_dual_1', requestSpanId: 'rsp_dual', batchId: 'bat_d', originRunId: 'run_d',
    requestKey: 'rk_d1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '任务A', acceptedAt: 1010
  }))
  storeA.mutateDispatchLedger(leader.id, (cur) => recordDispatchRejection(cur, { requestSpanId: 'rsp_dual', code: 'budget', reason: '额度不足', at: 1020 }))
  storeB.mutateDispatchLedger(leader.id, (cur) => recordDispatchAttempt(cur, { dispatchId: 'dsp_dual_1', childTaskId: 't_dual_c1', childRunId: 'crun_d1', kind: 'initial', startedAt: 1030 }))
  storeA.mutateDispatchLedger(leader.id, (cur) => recordDispatchAccepted(cur, {
    dispatchId: 'dsp_dual_2', requestSpanId: 'rsp_dual', batchId: 'bat_d', originRunId: 'run_d',
    requestKey: 'rk_d2', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: '任务B', acceptedAt: 1040
  }))
  const finalLedger = new TaskStore(dataDir).get(leader.id)?.dispatchLedger
  ok(
    finalLedger?.records.length === 2
    && finalLedger.records.find((r) => r.dispatchId === 'dsp_dual_1')?.attempts?.first?.childRunId === 'crun_d1'
    && finalLedger.records.some((r) => r.dispatchId === 'dsp_dual_2')
    && finalLedger.spans[0]?.rejections?.count === 1,
    '两个 TaskStore 实例交错写入受理、尝试、拒因无丢失'
  )

  // 无变化不写盘
  const idxPath = path.join(dataDir, 'tasks', 'tasks.json')
  const statBefore = fs.statSync(idxPath, { bigint: true })
  const noopRes = storeA.mutateDispatchLedger(leader.id, (cur) => openRequestSpan(cur, { id: 'rsp_dual', segmentId: deriveSegmentId(leader.id), origin: 'create', openedAt: 9999 }))
  const statAfter = fs.statSync(idxPath, { bigint: true })
  ok(noopRes.changed === false && statBefore.ino === statAfter.ino && statBefore.mtimeMs === statAfter.mtimeMs, '无变化归约返回 changed=false 且不写盘')

  // 不抛错包装捕获异常
  const errRes = storeA.tryMutateDispatchLedger(leader.id, () => { throw new Error('injected ledger boom') })
  ok(errRes.ok === false && errRes.changed === false && errRes.error.includes('injected ledger boom'), 'tryMutateDispatchLedger 捕获异常不抛出')

  // =========================================================================
  // 6. 终态任务纯 dispatchLedger 更新不重复产生 Issue 投影或评论
  // =========================================================================
  console.log('6. 终态纯账更新不重复投影 Issue：')
  const issueStore = new IssueStore(dataDir)
  const termTask = storeA.create({ title: '终态领队', prompt: '执行', workdir: '', backend: 'zcode', issueId: 'iss_term_1' })
  storeA.update(termTask.id, { status: 'done', runId: 'run_term_1', startedAt: 1000, endedAt: 2000, result: '交付完成' })
  issueStore.sync(storeA.list())
  const commentsBefore = issueStore.comments('iss_term_1').length
  const runsBefore = issueStore.runs('iss_term_1').length
  const rawAfterSync = JSON.parse(fs.readFileSync(idxPath, 'utf8'))
  ok(!rawAfterSync.pendingIssueProjections?.length, '首次同步后 pendingIssueProjections 已清空')

  storeA.mutateDispatchLedger(termTask.id, (cur) => openRequestSpan(cur, { id: 'rsp_term', segmentId: deriveSegmentId(termTask.id), origin: 'create', openedAt: 1000, leaderCapable: true }))
  storeA.mutateDispatchLedger(termTask.id, (cur) => recordDispatchRejection(cur, { requestSpanId: 'rsp_term', code: 'guard', reason: '迟到拒因', at: 2100 }))
  const rawAfterLedgerMut = JSON.parse(fs.readFileSync(idxPath, 'utf8'))
  ok(!rawAfterLedgerMut.pendingIssueProjections?.length, '终态任务纯 dispatchLedger 更新不登记 pendingIssueProjections')
  issueStore.sync(storeA.list())
  ok(issueStore.comments('iss_term_1').length === commentsBefore && issueStore.runs('iss_term_1').length === runsBefore, '终态纯账更新后再同步不产生重复 Issue 评论或 Run')

  // =========================================================================
  // 7. 父单已删除、目标记录已被裁时写入静默落空不抛错
  // =========================================================================
  console.log('7. 缺目标静默落空：')
  const deletedParent = storeA.create({ title: '待删父单', prompt: 'p', workdir: '', backend: 'zcode' })
  storeA.delete(deletedParent.id)
  const delRes1 = storeA.mutateDispatchLedger(deletedParent.id, (cur) => recordDispatchRejection(cur, { requestSpanId: 'rsp_x', code: 'guard', at: 1 }))
  const delRes2 = storeA.tryMutateDispatchLedger(deletedParent.id, (cur) => recordDispatchAttempt(cur, { dispatchId: 'dsp_x', childTaskId: 't_c', childRunId: 'r_1', kind: 'initial', startedAt: 1 }))
  const prunedTargetRes = storeA.tryMutateDispatchLedger(leader.id, (cur) => recordDispatchAttempt(cur, { dispatchId: 'dsp_pruned_gone', childTaskId: 't_c', childRunId: 'r_1', kind: 'initial', startedAt: 1 }))
  ok(delRes1.changed === false && delRes2.ok === true && delRes2.changed === false && prunedTargetRes.ok === true && prunedTargetRes.changed === false, '父单已删与记录已裁写入均静默落空不抛错')

  // =========================================================================
  // 8. IPC 校验、sidecar、普通建单三条入口伪造四个身份字段
  // =========================================================================
  console.log('8. 三条建单入口防伪：')
  const forgedPayload = {
    dispatchId: 'dsp_forged',
    requestSpanId: 'rsp_forged',
    segmentId: 'seg_forged',
    dispatchLedger: { v: 1, spans: [], records: [] }
  }
  for (const field of Object.keys(forgedPayload)) {
    let taskRejected = false
    try { parseTaskCreate({ title: 'x', prompt: 'p', workdir: '', [field]: forgedPayload[field] }) } catch { taskRejected = true }
    let issueRejected = false
    try { parseIssueCreate({ title: 'x', description: 'p', workdir: '', [field]: forgedPayload[field] }) } catch { issueRejected = true }
    ok(taskRejected && issueRejected, `IPC parseTaskCreate / parseIssueCreate 拒收伪造 ${field}`)
  }

  const service = new TaskService({ store: storeA, issueStore })
  const plainCreated = service.create({
    title: '普通建单防伪', prompt: 'p', workdir: '', backend: 'zcode',
    ...forgedPayload
  })
  ok(
    plainCreated.dispatchId === undefined
    && plainCreated.requestSpanId === undefined
    && plainCreated.segmentId === undefined
    && plainCreated.dispatchLedger === undefined,
    '普通 TaskService.create 忽略全部四个伪造身份字段'
  )

  // Sidecar 入口验证（启动临时进程内 sidecar server）
  const scDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-dispatch-id-sc-'))
  const scServer = startSidecarServer({ port: 0, token: 'tok_dispatch_id', userDataDir: scDir, instanceId: 'sc-dispatch-id' })
  try {
    const port = await scServer.ready
    for (const method of ['tasks.create', 'issues.create']) {
      for (const field of Object.keys(forgedPayload)) {
        const resp = await fetch(`http://127.0.0.1:${port}/rpc`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-agentdeck-token': 'tok_dispatch_id' },
          body: JSON.stringify({
            version: 1,
            method,
            params: { input: { title: 'forge', prompt: 'p', description: 'p', workdir: '', backend: 'zcode', [field]: forgedPayload[field] } }
          })
        })
        const json = await resp.json()
        ok(resp.status === 400 && json.ok === false, `sidecar ${method} 拒收伪造 ${field}`)
      }
    }
  } finally {
    await scServer.close()
    fs.rmSync(scDir, { recursive: true, force: true })
  }

  // =========================================================================
  // 9. 创建期身份解析（a–f + 停放接力后继跨度冻结）
  // =========================================================================
  console.log('9. 创建期身份解析：')
  // f. 普通顶层任务与分叉任务：创建时不写
  const topTask = service.create({ title: '顶层任务', prompt: 'start', workdir: '', backend: 'zcode' })
  ok(!topTask.requestSpanId && !topTask.segmentId && !topTask.dispatchId, 'f. 普通顶层任务创建时不写身份字段')
  const forkedTask = service.create({ title: '分叉任务', prompt: 'fork', workdir: '', backend: 'zcode', forkedFromTaskId: topTask.id })
  ok(!forkedTask.requestSpanId && !forkedTask.segmentId, 'f. 分叉任务创建时不继承来源跨度')

  // 模拟首跑已给顶层任务盖上跨度与阶段
  storeA.update(topTask.id, { requestSpanId: 'rsp_top_1', segmentId: deriveSegmentId(topTask.id) })

  // a. 开发子单（内部通道传入）
  const devChild = service.createChildTask({
    parentTaskId: topTask.id, title: '开发子单', prompt: 'code', backend: 'zcode',
    dispatchId: 'dsp_dev_1', requestSpanId: 'rsp_top_1', segmentId: deriveSegmentId(topTask.id)
  })
  ok(devChild.dispatchId === 'dsp_dev_1' && devChild.requestSpanId === 'rsp_top_1' && devChild.segmentId === deriveSegmentId(topTask.id), 'a. createChildTask 随创建落盘开发子单身份')

  // b. 其他带 parentTaskId 子任务（调查、咨询、脑内会议成员）继承父单当时的 requestSpanId & segmentId
  const invChild = service.createChildTask({ parentTaskId: topTask.id, title: '只读调查', prompt: 'check', backend: 'zcode', investigation: true, suppressIssue: true })
  const consultChild = service.create({ parentTaskId: topTask.id, title: '专项咨询', prompt: 'ask', backend: 'zcode', suppressIssue: true })
  ok(invChild.requestSpanId === 'rsp_top_1' && invChild.segmentId === deriveSegmentId(topTask.id) && invChild.dispatchId === undefined, 'b. 调查子单继承父单 requestSpanId 与 segmentId')
  ok(consultChild.requestSpanId === 'rsp_top_1' && consultChild.segmentId === deriveSegmentId(topTask.id), 'b. 其他带 parentTaskId 子单继承父单身份')
  const unstampedParent = service.create({ title: '无戳父单', prompt: 'p', workdir: '', backend: 'zcode' })
  const unstampedChild = service.createChildTask({ parentTaskId: unstampedParent.id, title: '子单', prompt: 'p', backend: 'zcode' })
  ok(!unstampedChild.requestSpanId && !unstampedChild.segmentId, 'b. 父单无身份时子单不写')

  // c. 接力后继（停放）+ 来源任务另开新跨度后仍保留原跨度 + 经 TaskService 建单的转接后继
  const parkedHandoff = service.createHandoffTask({ sourceTaskId: topTask.id, issueId: topTask.issueId, brief: '阶段二接力', start: 'parked' })
  ok(parkedHandoff?.requestSpanId === 'rsp_top_1' && parkedHandoff?.segmentId === deriveSegmentId(parkedHandoff.id), 'c. 接力后继继承来源 requestSpanId 且 segmentId 取自身')
  // 模拟来源任务收到新用户输入并另开跨度
  storeA.update(topTask.id, { requestSpanId: 'rsp_top_2' })
  ok(storeA.get(parkedHandoff.id)?.requestSpanId === 'rsp_top_1', 'c. 停放的接力后继在来源任务另开跨度后仍保留创建时的原跨度')
  const transferViaService = service.create({
    title: '转接后继', prompt: '继续', workdir: '', backend: 'zcode',
    continuesFrom: topTask.id,
    transfer: { fromTaskId: topTask.id, fromBackend: 'zcode', toBackend: 'zcode', transferredAt: 500 }
  })
  ok(transferViaService.requestSpanId === 'rsp_top_2' && transferViaService.segmentId === deriveSegmentId(transferViaService.id), 'c. 经 TaskService 创建的转接后继继承来源最新 requestSpanId 且 segmentId 取自身')

  // d. Goal 首阶段与兜底新建阶段
  const goalPhase0 = service.create({ title: 'Goal P0', prompt: 'p0', workdir: '', backend: 'zcode', goalId: 'goal_1', phaseIndex: 0 })
  ok(!goalPhase0.requestSpanId, 'f/d. Goal 首阶段创建时不写 requestSpanId')
  storeA.update(goalPhase0.id, { requestSpanId: 'rsp_goal_1', segmentId: deriveSegmentId(goalPhase0.id) })
  const goalPhase1 = service.create({ title: 'Goal P1', prompt: 'p1', workdir: '', backend: 'zcode', goalId: 'goal_1', phaseIndex: 1 })
  ok(goalPhase1.requestSpanId === 'rsp_goal_1' && goalPhase1.segmentId === deriveSegmentId(goalPhase1.id), 'd. Goal 兜底新建阶段继承同 goalId 最近带跨度任务的 requestSpanId')
  // 同一 goalId 有更新的跨度时取最近一个
  storeA.update(goalPhase1.id, { requestSpanId: 'rsp_goal_2' })
  const goalPhase2 = service.create({ title: 'Goal P2', prompt: 'p2', workdir: '', backend: 'zcode', goalId: 'goal_1', phaseIndex: 2 })
  ok(goalPhase2.requestSpanId === 'rsp_goal_2', 'd. Goal 兜底新建阶段优先继承最近阶段的新跨度')

  // e. 办公室会话、会议容器与会议专属会话（及会议调查子单）不盖戳
  const officeTask = service.create({ title: '队长·办公室', prompt: 'boot', workdir: '', backend: 'zcode', suppressIssue: true, officeAgentId: 'ag_lead' })
  const meetingContainer = service.create({ title: '会议主单', prompt: 'topic', workdir: '', backend: 'zcode', meetingId: 'mtg_1', meetingTaskRole: 'container', goalId: 'goal_1' })
  const meetingMember = service.create({ title: '成员会话', prompt: 'm', workdir: '', backend: 'zcode', suppressIssue: true, officeAgentId: 'ag_lead', meetingId: 'mtg_1', meetingTaskRole: 'member' })
  const meetingInvChild = service.createChildTask({ parentTaskId: meetingMember.id, title: '会议调查', prompt: 'read', backend: 'zcode', investigation: true })
  ok(
    !officeTask.requestSpanId && !officeTask.segmentId
    && !meetingContainer.requestSpanId && !meetingContainer.segmentId
    && !meetingMember.requestSpanId && !meetingMember.segmentId
    && !meetingInvChild.requestSpanId && !meetingInvChild.segmentId,
    'e. 办公室、会议容器、会议成员与会议调查子单均不盖戳'
  )

  // =========================================================================
  // 10. 聚合纯函数 summarizeDispatchSpan（十一个变体 + 全部边界情形）
  // =========================================================================
  console.log('10. A3 聚合纯函数 summarizeDispatchSpan：')
  ok(
    DISPATCH_SUMMARY_VARIANTS.length === 11
    && DISPATCH_SUMMARY_VARIANTS.indexOf('aborted') === DISPATCH_SUMMARY_VARIANTS.indexOf('preparing') + 1
    && DISPATCH_SUMMARY_VARIANTS.indexOf('rejected') === DISPATCH_SUMMARY_VARIANTS.indexOf('aborted') + 1,
    'DISPATCH_SUMMARY_VARIANTS 共 11 个变体，aborted 位于 preparing 之后、rejected 之前'
  )
  const seenVariants = new Set()
  const trackSummary = (summary) => {
    if (summary) seenVariants.add(summary.variant)
    return summary
  }
  const makeBase = (id, leaderCapable = true) =>
    openRequestSpan(undefined, { id, segmentId: 'seg_sum', origin: 'create', openedAt: 1000, leaderCapable })

  // 变体 1: unavailable（账缺失、跨度 degraded、内存 degraded、旧 sanitized 清洗降级、全部记录被裁、身份冲突）
  const sMissing = trackSummary(summarizeDispatchSpan(undefined, 'rsp_missing', { leaderCapable: true, isActive: false }))
  ok(sMissing?.variant === 'unavailable' && sMissing.headline === '调度记录暂不可查' && sMissing.tone === 'unknown' && sMissing.detail.unavailableReason === 'missing_span', '变体1 unavailable：账缺失（leaderCapable=true）')
  ok(summarizeDispatchSpan(undefined, 'rsp_missing', { leaderCapable: false, isActive: false }) === null, '非 leader 且账缺失返回 null')

  const lDeg = markSpanDegraded(makeBase('rsp_deg'), 'rsp_deg')
  ok(summarizeDispatchSpan(lDeg, 'rsp_deg', { leaderCapable: true, isActive: false })?.variant === 'unavailable', '变体1 unavailable：span degraded')
  ok(summarizeDispatchSpan(makeBase('rsp_deg_mem'), 'rsp_deg_mem', { leaderCapable: true, isActive: false, degraded: true })?.detail.unavailableReason === 'degraded', '变体1 unavailable：ctx.degraded')

  const lLegacySan = normalizeDispatchLedger({ ...makeBase('rsp_san'), sanitized: true })
  ok(summarizeDispatchSpan(lLegacySan, 'rsp_san', { leaderCapable: true, isActive: false })?.detail.unavailableReason === 'degraded', '变体1 unavailable：旧数据 sanitized 经清洗按跨度 degraded 降级')

  const lAllPruned = { v: 1, spans: [{ ...makeBase('rsp_ap').spans[0], recordsPruned: 5 }], records: [] }
  ok(summarizeDispatchSpan(lAllPruned, 'rsp_ap', { leaderCapable: true, isActive: false })?.detail.unavailableReason === 'all_records_pruned', '变体1 unavailable：跨度记录全被裁掉不出未派单')

  let lConflict = makeBase('rsp_cf')
  lConflict = recordDispatchAccepted(lConflict, { dispatchId: 'dsp_cf1', requestSpanId: 'rsp_cf', batchId: 'bat_1', originRunId: 'run_1', requestKey: 'rk_cf', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: 'x', acceptedAt: 1001 })
  lConflict = recordDispatchLinked(lConflict, { dispatchId: 'dsp_cf1', childTaskId: 't_cf_child', linkedAt: 1002 })
  const sChildNewSpan = summarizeDispatchSpan(lConflict, 'rsp_cf', {
    leaderCapable: true,
    isActive: false,
    getChildTask: () => ({ status: 'done', dispatchId: 'dsp_cf1', requestSpanId: 'rsp_child_user_followup' })
  })
  ok(sChildNewSpan?.variant === 'created' && sChildNewSpan.headline === '已建单 1', '子单 requestSpanId 与记录不同（用户追问子单另开跨度）照常输出 created，不误判身份冲突')
  const sConflict = summarizeDispatchSpan(lConflict, 'rsp_cf', { leaderCapable: true, isActive: false, getChildTask: () => ({ status: 'done', dispatchId: 'dsp_OTHER', requestSpanId: 'rsp_cf' }) })
  ok(sConflict?.variant === 'unavailable' && sConflict.detail.unavailableReason === 'identity_conflict', '变体1 unavailable：子单回指 dispatchId 不符判为身份冲突')
  const lDupLinked = {
    ...lConflict,
    records: [
      lConflict.records[0],
      { ...lConflict.records[0], dispatchId: 'dsp_cf2', requestKey: 'rk_cf2' }
    ]
  }
  const sDupLinked = summarizeDispatchSpan(lDupLinked, 'rsp_cf', { leaderCapable: true, isActive: false })
  ok(sDupLinked?.variant === 'unavailable' && sDupLinked.detail.unavailableReason === 'identity_conflict', '变体1 unavailable：两条 linked 记录指向同一子单判为身份冲突')

  // 变体 2: mixed（含同时有拒绝）
  let lMixed = makeBase('rsp_mix')
  for (let i = 1; i <= 3; i++) {
    lMixed = recordDispatchAccepted(lMixed, { dispatchId: `dsp_m${i}`, requestSpanId: 'rsp_mix', batchId: 'bat_m', originRunId: 'run_m', requestKey: `rk_m${i}`, channel: 'mcp', to: `W${i}`, promptDigest: digest, promptExcerpt: `单${i}`, acceptedAt: 1000 + i })
    lMixed = recordDispatchLinked(lMixed, { dispatchId: `dsp_m${i}`, childTaskId: `t_m${i}`, linkedAt: 1010 + i })
  }
  lMixed = recordDispatchAccepted(lMixed, { dispatchId: 'dsp_mf', requestSpanId: 'rsp_mix', batchId: 'bat_m', originRunId: 'run_m', requestKey: 'rk_mf', channel: 'mcp', to: 'W4', promptDigest: digest, promptExcerpt: '失败单', acceptedAt: 1005 })
  lMixed = recordDispatchBuildFailed(lMixed, { dispatchId: 'dsp_mf', failReason: 'worktree 失败' })
  lMixed = recordDispatchRejection(lMixed, { requestSpanId: 'rsp_mix', code: 'guard', reason: '不在名单', at: 1020 })
  const sMixed = trackSummary(summarizeDispatchSpan(lMixed, 'rsp_mix', { leaderCapable: true, isActive: false, getChildTask: (id) => ({ status: id === 't_m1' ? 'running' : 'done' }) }))
  ok(sMixed?.variant === 'mixed' && sMixed.headline === '已建单 3 · 建单失败 1' && sMixed.sub === '未受理 1' && sMixed.tone === 'warn', '变体2 mixed：已建单 3 · 建单失败 1 + 未受理 1')
  let lMixedAb = recordDispatchAccepted(lMixed, { dispatchId: 'dsp_mab1', requestSpanId: 'rsp_mix', batchId: 'bat_m', originRunId: 'run_m', requestKey: 'rk_mab1', channel: 'mcp', to: 'W5', promptDigest: digest, promptExcerpt: '中止1', acceptedAt: 1006 })
  lMixedAb = recordDispatchAbandoned(lMixedAb, { dispatchId: 'dsp_mab1' })
  lMixedAb = recordDispatchAccepted(lMixedAb, { dispatchId: 'dsp_mab2', requestSpanId: 'rsp_mix', batchId: 'bat_m', originRunId: 'run_m', requestKey: 'rk_mab2', channel: 'mcp', to: 'W6', promptDigest: digest, promptExcerpt: '中止2', acceptedAt: 1007 })
  lMixedAb = recordDispatchAbandoned(lMixedAb, { dispatchId: 'dsp_mab2' })
  const lMixedAbPruned = { ...lMixedAb, spans: [{ ...lMixedAb.spans[0], recordsPruned: 2 }] }
  const sMixedAb = summarizeDispatchSpan(lMixedAbPruned, 'rsp_mix', { leaderCapable: true, isActive: false })
  ok(sMixedAb?.variant === 'mixed' && sMixedAb.sub === '未受理 1 · 已中止 2 · 部分记录已归档', 'mixed 同时含拒绝/已中止/归档时副句次序正确')

  // 变体 3: created（普通、加拒绝、部分裁剪、加已中止、非 leader 也显示）
  let lCreated = makeBase('rsp_cr', false)
  for (let i = 1; i <= 3; i++) {
    lCreated = recordDispatchAccepted(lCreated, { dispatchId: `dsp_cr${i}`, requestSpanId: 'rsp_cr', batchId: 'bat_c', originRunId: 'run_c', requestKey: `rk_c${i}`, channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: `c${i}`, acceptedAt: 1000 + i })
    lCreated = recordDispatchLinked(lCreated, { dispatchId: `dsp_cr${i}`, childTaskId: `t_cr${i}`, linkedAt: 1010 + i })
  }
  const sCreated = trackSummary(summarizeDispatchSpan(lCreated, 'rsp_cr', { leaderCapable: false, isActive: true }))
  ok(sCreated?.variant === 'created' && sCreated.headline === '已建单 3' && sCreated.sub === undefined && sCreated.tone === 'ok', '变体3 created：已建单 3（非 leader 活跃时照常显示）')
  const lCreatedRej = recordDispatchRejection(lCreated, { requestSpanId: 'rsp_cr', code: 'budget', at: 1050 })
  const sCreatedRej = summarizeDispatchSpan(lCreatedRej, 'rsp_cr', { leaderCapable: true, isActive: false })
  ok(sCreatedRej?.variant === 'created' && sCreatedRej.headline === '已建单 3' && sCreatedRej.sub === '未受理 1', '已建加拒绝：标题追加未受理 1')
  const lPartialPruned = { ...lCreated, spans: [{ ...lCreated.spans[0], recordsPruned: 4 }] }
  const sPartial = summarizeDispatchSpan(lPartialPruned, 'rsp_cr', { leaderCapable: true, isActive: false })
  ok(sPartial?.variant === 'created' && sPartial.headline === '已建单 3' && sPartial.sub === '部分记录已归档', '部分裁剪：照常显示并追加部分记录已归档')
  let lCreatedAb = recordDispatchAccepted(lCreatedRej, { dispatchId: 'dsp_crab', requestSpanId: 'rsp_cr', batchId: 'bat_c', originRunId: 'run_c', requestKey: 'rk_crab', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: '中止', acceptedAt: 1060 })
  lCreatedAb = recordDispatchAbandoned(lCreatedAb, { dispatchId: 'dsp_crab' })
  const lCreatedAbPruned = { ...lCreatedAb, spans: [{ ...lCreatedAb.spans[0], recordsPruned: 1 }] }
  const sCreatedAb = summarizeDispatchSpan(lCreatedAbPruned, 'rsp_cr', { leaderCapable: true, isActive: false })
  ok(sCreatedAb?.variant === 'created' && sCreatedAb.sub === '未受理 1 · 已中止 1 · 部分记录已归档', 'created 同时含拒绝/已中止/归档时副句次序正确')

  // 变体 4: build_failed
  let lFail = makeBase('rsp_bf')
  lFail = recordDispatchAccepted(lFail, { dispatchId: 'dsp_bf', requestSpanId: 'rsp_bf', batchId: 'bat_bf', originRunId: 'run_bf', requestKey: 'rk_bf', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: 'f', acceptedAt: 1001 })
  lFail = recordDispatchBuildFailed(lFail, { dispatchId: 'dsp_bf', failReason: 'boom' })
  const sFail = trackSummary(summarizeDispatchSpan(lFail, 'rsp_bf', { leaderCapable: true, isActive: false }))
  ok(sFail?.variant === 'build_failed' && sFail.headline === '已受理，建单失败' && sFail.sub === '查看原因' && sFail.tone === 'fail', '变体4 build_failed：已受理，建单失败 · 查看原因')
  let lFailAb = recordDispatchRejection(lFail, { requestSpanId: 'rsp_bf', code: 'guard', at: 1005 })
  lFailAb = recordDispatchAccepted(lFailAb, { dispatchId: 'dsp_bfab', requestSpanId: 'rsp_bf', batchId: 'bat_bf', originRunId: 'run_bf', requestKey: 'rk_bfab', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: '中止', acceptedAt: 1006 })
  lFailAb = recordDispatchAbandoned(lFailAb, { dispatchId: 'dsp_bfab' })
  const lFailAbPruned = { ...lFailAb, spans: [{ ...lFailAb.spans[0], recordsPruned: 2 }] }
  const sFailAb = summarizeDispatchSpan(lFailAbPruned, 'rsp_bf', { leaderCapable: true, isActive: false })
  ok(sFailAb?.variant === 'build_failed' && sFailAb.sub === '查看原因 · 未受理 1 · 已中止 1 · 部分记录已归档', 'build_failed 同时含拒绝/已中止/归档时副句次序正确')

  // 变体 5: preparing（仅 accepted + accepted 加拒绝/已中止/归档）
  let lPrep = makeBase('rsp_pr')
  lPrep = recordDispatchAccepted(lPrep, { dispatchId: 'dsp_p1', requestSpanId: 'rsp_pr', batchId: 'bat_p', originRunId: 'run_p', requestKey: 'rk_p1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: 'p1', acceptedAt: 1001 })
  lPrep = recordDispatchAccepted(lPrep, { dispatchId: 'dsp_p2', requestSpanId: 'rsp_pr', batchId: 'bat_p', originRunId: 'run_p', requestKey: 'rk_p2', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: 'p2', acceptedAt: 1002 })
  const sPrep = trackSummary(summarizeDispatchSpan(lPrep, 'rsp_pr', { leaderCapable: true, isActive: true }))
  ok(sPrep?.variant === 'preparing' && sPrep.headline === '已受理 2' && sPrep.sub === '建单中' && sPrep.tone === 'progress', '变体5 preparing（仅 accepted）：已受理 2 · 建单中')
  const lPrepRej = recordDispatchRejection(lPrep, { requestSpanId: 'rsp_pr', code: 'no_roster', at: 1005 })
  const sPrepRej = summarizeDispatchSpan(lPrepRej, 'rsp_pr', { leaderCapable: true, isActive: true })
  ok(sPrepRej?.variant === 'preparing' && sPrepRej.headline === '已受理 2' && sPrepRej.sub === '建单中 · 未受理 1', 'accepted 加拒绝：仍为 preparing 且追加未受理 1')
  let lPrepAb = recordDispatchAccepted(lPrepRej, { dispatchId: 'dsp_pab', requestSpanId: 'rsp_pr', batchId: 'bat_p', originRunId: 'run_p', requestKey: 'rk_pab', channel: 'mcp', to: 'W3', promptDigest: digest, promptExcerpt: '中止', acceptedAt: 1006 })
  lPrepAb = recordDispatchAbandoned(lPrepAb, { dispatchId: 'dsp_pab' })
  const lPrepAbPruned = { ...lPrepAb, spans: [{ ...lPrepAb.spans[0], recordsPruned: 1 }] }
  const sPrepAb = summarizeDispatchSpan(lPrepAbPruned, 'rsp_pr', { leaderCapable: true, isActive: true })
  ok(sPrepAb?.variant === 'preparing' && sPrepAb.sub === '建单中 · 未受理 1 · 已中止 1 · 部分记录已归档', 'preparing 同时含拒绝/已中止/归档时副句次序正确')

  // 变体 6: aborted（仅有 abandoned 记录，不受 leaderCapable 与活跃状态限制，含拒绝与部分裁剪）
  let lAbOnly = makeBase('rsp_ab', false)
  lAbOnly = recordDispatchAccepted(lAbOnly, { dispatchId: 'dsp_ab1', requestSpanId: 'rsp_ab', batchId: 'bat_ab', originRunId: 'run_ab', requestKey: 'rk_ab1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '中止单1', acceptedAt: 1001 })
  lAbOnly = recordDispatchAbandoned(lAbOnly, { dispatchId: 'dsp_ab1' })
  const sAb = trackSummary(summarizeDispatchSpan(lAbOnly, 'rsp_ab', { leaderCapable: true, isActive: false }))
  ok(
    sAb?.variant === 'aborted' && sAb.headline === '已受理 1' && sAb.sub === '已中止' && sAb.tone === 'neutral'
    && sAb.counts.abandoned === 1 && sAb.detail.records[0]?.statusLabel === '已中止',
    '变体6 aborted：仅有 abandoned 时输出已受理 1 · 已中止（tone=neutral，明细标已中止）'
  )
  const sAbNonLeader = summarizeDispatchSpan(lAbOnly, 'rsp_ab', { leaderCapable: false, isActive: false })
  const sAbActive = summarizeDispatchSpan(lAbOnly, 'rsp_ab', { leaderCapable: false, isActive: true })
  ok(
    sAbNonLeader?.variant === 'aborted' && sAbNonLeader.headline === '已受理 1'
    && sAbActive?.variant === 'aborted' && sAbActive.headline === '已受理 1',
    'aborted 不受 leaderCapable=false 与 isActive=true 限制'
  )
  let lAbRej = recordDispatchAccepted(lAbOnly, { dispatchId: 'dsp_ab2', requestSpanId: 'rsp_ab', batchId: 'bat_ab', originRunId: 'run_ab', requestKey: 'rk_ab2', channel: 'mcp', to: 'W2', promptDigest: digest, promptExcerpt: '中止单2', acceptedAt: 1002 })
  lAbRej = recordDispatchAbandoned(lAbRej, { dispatchId: 'dsp_ab2' })
  lAbRej = recordDispatchRejection(lAbRej, { requestSpanId: 'rsp_ab', code: 'budget', at: 1005 })
  const sAbRej = summarizeDispatchSpan(lAbRej, 'rsp_ab', { leaderCapable: false, isActive: false })
  ok(sAbRej?.variant === 'aborted' && sAbRej.headline === '已受理 2' && sAbRej.sub === '已中止 · 未受理 1' && sAbRej.tone === 'neutral', 'aborted 带受理前拒绝时副句追加未受理 M')
  const lAbPruned = { ...lAbRej, spans: [{ ...lAbRej.spans[0], recordsPruned: 3 }] }
  const sAbPruned = summarizeDispatchSpan(lAbPruned, 'rsp_ab', { leaderCapable: true, isActive: false })
  ok(sAbPruned?.variant === 'aborted' && sAbPruned.headline === '已受理 2' && sAbPruned.sub === '已中止 · 未受理 1 · 部分记录已归档', 'recordsPruned>0 但仍有 abandoned 时视为仍有剩余事实，不判 all_records_pruned')

  // 变体 7: rejected
  const lRej = recordDispatchRejection(makeBase('rsp_rej'), { requestSpanId: 'rsp_rej', code: 'budget', at: 1005 })
  const sRej = trackSummary(summarizeDispatchSpan(lRej, 'rsp_rej', { leaderCapable: false, isActive: true }))
  ok(sRej?.variant === 'rejected' && sRej.headline === '派单未受理' && sRej.sub === '额度不足' && sRej.tone === 'warn', '变体7 rejected：派单未受理 · 额度不足')

  // 变体 8: investigate_only（活跃 vs 不再活跃）
  const lInv = recordDispatchInvestigation(makeBase('rsp_inv', false), { requestSpanId: 'rsp_inv' })
  const sInvActive = trackSummary(summarizeDispatchSpan(lInv, 'rsp_inv', { leaderCapable: false, isActive: true }))
  const sInvDone = summarizeDispatchSpan(lInv, 'rsp_inv', { leaderCapable: false, isActive: false })
  ok(sInvActive?.variant === 'investigate_only' && sInvActive.headline === '已发起只读调查 1 单' && sInvActive.sub === undefined, '变体8 investigate_only（活跃）：已发起只读调查 1 单')
  ok(sInvDone?.variant === 'investigate_only' && sInvDone.headline === '只读调查 1 单' && sInvDone.sub === '未派开发单', '变体8 investigate_only（非活跃）：只读调查 1 单 · 未派开发单')

  // 变体 9: explained（self / defer / delegate；活跃或非 leader 时返回 null）
  const lExpSelf = recordDispatchDecision(makeBase('rsp_e1'), { requestSpanId: 'rsp_e1', value: 'self', reason: '只改一个冷却参数', at: 1010 })
  const lExpDefer = recordDispatchDecision(makeBase('rsp_e2'), { requestSpanId: 'rsp_e2', value: 'defer', reason: '等确认', at: 1010 })
  const lExpDel = recordDispatchDecision(makeBase('rsp_e3'), { requestSpanId: 'rsp_e3', value: 'delegate', at: 1010 })
  ok(summarizeDispatchSpan(lExpSelf, 'rsp_e1', { leaderCapable: true, isActive: true }) === null, '未派单类 explained 在跨度活跃时返回 null')
  ok(summarizeDispatchSpan(lExpSelf, 'rsp_e1', { leaderCapable: false, isActive: false })?.variant === 'explained', 'span 自带 leaderCapable 时生效')
  const lExpNonLeader = recordDispatchDecision(makeBase('rsp_e4', false), { requestSpanId: 'rsp_e4', value: 'self', reason: '单兵', at: 1010 })
  ok(summarizeDispatchSpan(lExpNonLeader, 'rsp_e4', { leaderCapable: false, isActive: false }) === null, '未派单类在 leaderCapable=false 时返回 null')
  const sSelf = trackSummary(summarizeDispatchSpan(lExpSelf, 'rsp_e1', { leaderCapable: true, isActive: false }))
  const sDefer = summarizeDispatchSpan(lExpDefer, 'rsp_e2', { leaderCapable: true, isActive: false })
  const sDel = summarizeDispatchSpan(lExpDel, 'rsp_e3', { leaderCapable: true, isActive: false })
  ok(sSelf?.variant === 'explained' && sSelf.headline === '自行处理' && sSelf.sub === '只改一个冷却参数', '变体9 explained(self)：自行处理 · 只改一个冷却参数')
  ok(sDefer?.variant === 'explained' && sDefer.headline === '暂缓派单' && sDefer.sub === '等确认', '变体9 explained(defer)：暂缓派单 · 等确认')
  ok(sDel?.variant === 'explained' && sDel.headline === '计划派单' && sDel.sub === '尚无受理记录', '变体9 explained(delegate)：计划派单 · 尚无受理记录')

  // 变体 10: history vs 历史只有失败单（不得出 history）
  let lHist = makeBase('rsp_h1')
  lHist = recordDispatchAccepted(lHist, { dispatchId: 'dsp_h1', requestSpanId: 'rsp_h1', batchId: 'bat_h1', originRunId: 'run_h1', requestKey: 'rk_h1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '历史单', acceptedAt: 1001 })
  lHist = recordDispatchLinked(lHist, { dispatchId: 'dsp_h1', childTaskId: 't_h1', linkedAt: 1002 })
  lHist = closeRequestSpan(lHist, { requestSpanId: 'rsp_h1', closedAt: 1010, closeState: 'settled' })
  lHist = openRequestSpan(lHist, { id: 'rsp_h2', segmentId: 'seg_sum', origin: 'followup', openedAt: 2000, leaderCapable: true })
  const sHist = trackSummary(summarizeDispatchSpan(lHist, 'rsp_h2', { leaderCapable: true, isActive: false }))
  ok(sHist?.variant === 'history' && sHist.headline === '本次未派' && sHist.sub === '查看历史交付' && sHist.counts.historyCreated === 1 && sHist.detail.history?.latestSpanId === 'rsp_h1', '变体10 history：本次未派 · 查看历史交付')
  ok(summarizeDispatchSpan(lHist, 'rsp_h2', { leaderCapable: true, isActive: true }) === null, 'history 在当前跨度活跃时返回 null')
  // 旧跨度已关闭而当前新跨度在运行：旧跨度结论（isActive=false）照常输出
  const sOldWhileNewActive = summarizeDispatchSpan(lHist, 'rsp_h1', { leaderCapable: true, isActive: false })
  ok(sOldWhileNewActive?.variant === 'created' && sOldWhileNewActive.headline === '已建单 1', '旧跨度已关闭而当前跨度在运行时旧跨度结论照常输出')

  // 历史只有失败单（build_failed）：不得出 history，应落到 none
  let lHistFailOnly = makeBase('rsp_hf1')
  lHistFailOnly = recordDispatchAccepted(lHistFailOnly, { dispatchId: 'dsp_hf1', requestSpanId: 'rsp_hf1', batchId: 'bat_hf1', originRunId: 'run_hf1', requestKey: 'rk_hf1', channel: 'mcp', to: 'W1', promptDigest: digest, promptExcerpt: '失败', acceptedAt: 1001 })
  lHistFailOnly = recordDispatchBuildFailed(lHistFailOnly, { dispatchId: 'dsp_hf1', failReason: 'err' })
  lHistFailOnly = closeRequestSpan(lHistFailOnly, { requestSpanId: 'rsp_hf1', closedAt: 1010, closeState: 'settled' })
  lHistFailOnly = openRequestSpan(lHistFailOnly, { id: 'rsp_hf2', segmentId: 'seg_sum', origin: 'followup', openedAt: 2000, leaderCapable: true })
  const sNone = trackSummary(summarizeDispatchSpan(lHistFailOnly, 'rsp_hf2', { leaderCapable: true, isActive: false }))
  ok(sNone?.variant === 'none' && sNone.headline === '本次未发起开发派单' && sNone.sub === '未记录原因' && sNone.counts.historyCreated === 0, '变体11 none 且历史只有失败单时不得出 history')
  ok(DISPATCH_SUMMARY_VARIANTS.every((v) => seenVariants.has(v)) && seenVariants.size === 11, '十一个变体各至少覆盖一例')

  storeA.flush()
  issueStore.close()

  if (failed) {
    console.error(`\n❌ DISPATCH IDENTITY SMOKE FAILED (${failed})`)
    process.exitCode = 1
  } else {
    console.log('\n✅ DISPATCH IDENTITY SMOKE PASSED')
  }
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true })
  fs.rmSync(bundleDir, { recursive: true, force: true })
}

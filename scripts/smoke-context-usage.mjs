#!/usr/bin/env node
// 核心链路冒烟：会话上下文窗口监测共享模型（shared/context-usage.ts）+
// ExecutionKernel / turn-events 实时 onContextUsage 落盘推送 + TaskRunner.compactSession（活会话 / 离线回退 / 并发防重入 / isIdle 不泄漏）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const outfile = path.join(root, 'out/smoke-context-usage.cjs')

await build({
  stdin: {
    contents: [
      "export * from './src/shared/context-usage'",
      "export { TaskStore } from './src/main/store'",
      "export { TaskRunner } from './src/main/runner'"
    ].join('\n'),
    resolveDir: root,
    loader: 'ts'
  },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['electron'],
  logLevel: 'silent'
})

const {
  inferModelContextWindow,
  computeContextRatio,
  contextAlertTier,
  computeCacheHitRate,
  formatContextPercent,
  mergeContextUsage,
  sameContextUsage,
  backendSupportsNativeCompact,
  TaskStore,
  TaskRunner
} = await import(pathToFileURL(outfile).href)

// 1) 模型窗口推断表（覆盖全部 6 个后端主流模型 + 显式 [1m] 后缀 + 思考档位剥离）
assert.equal(inferModelContextWindow('claude-opus-4-6')?.maxTokens, 200_000)
assert.equal(inferModelContextWindow('claude-opus-4-6[1m]')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('claude-fable-5-2')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('gs/claude-opus-5-6')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('gemini-4-neon-xhigh')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('Gemini 4 Neon (High)')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('gpt-6.1-terra')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('gpt-5.3-codex')?.maxTokens, 400_000)
assert.equal(inferModelContextWindow('zhipu/GLM-5.3')?.maxTokens, 500_000)
assert.equal(inferModelContextWindow('glm-5.3-flash')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('glm-5.1')?.maxTokens, 200_000)
assert.equal(inferModelContextWindow('deepseek-v4-pro')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('deepseek-reasoner')?.maxTokens, 128_000)
assert.equal(inferModelContextWindow('MiniMax-M3.1-Flash')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('MiniMax-M4')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('qwen3.8-max')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('strata/qwen4-35b-a3b-ud-q4_k_xl-1m')?.maxTokens, 1_000_000)
assert.equal(inferModelContextWindow('qwen4-unknown'), null, '未知 qwen4 规格不误按 128k 估算')
assert.equal(backendSupportsNativeCompact('zcode'), true)
assert.equal(backendSupportsNativeCompact('opencode'), true)
assert.equal(backendSupportsNativeCompact('claude'), true)
assert.equal(backendSupportsNativeCompact('codex'), true)
assert.equal(backendSupportsNativeCompact('dsh'), false)
assert.equal(backendSupportsNativeCompact('agy'), false)

// 2) mergeContextUsage：来源优先级（provider > catalog > inferred）与模型切换重置
const s1 = mergeContextUsage(undefined, { usedTokens: 40_000, model: 'claude-opus-4-6', inputTokens: 39_000, cacheReadTokens: 31_200, outputTokens: 1_000, updatedAt: 1000 }, { backend: 'claude' })
assert.equal(s1.maxTokens, 200_000)
assert.equal(s1.maxTokensSource, 'inferred')
assert.equal(computeCacheHitRate(s1), 0.8)
assert.equal(contextAlertTier(s1), 'normal')
assert.equal(formatContextPercent(computeContextRatio(s1)), '20%')

const s2 = mergeContextUsage(s1, { maxTokens: 1_000_000, maxTokensSource: 'provider', updatedAt: 2000 }, { backend: 'claude' })
assert.equal(s2.maxTokens, 1_000_000)
assert.equal(s2.maxTokensSource, 'provider')
assert.equal(s2.usedTokens, 40_000, '仅更新 maxTokens 时保留已有 usedTokens')

const s3 = mergeContextUsage(s2, { usedTokens: 50_000, maxTokens: 200_000, maxTokensSource: 'inferred', updatedAt: 3000 }, { backend: 'claude' })
assert.equal(s3.maxTokens, 1_000_000, '同模型下低优先级 inferred 不覆盖 provider 实测上限')

// 3) 压缩检测：显式 compactEvent 5s 内去重 + 隐式断崖回落检测 + 三档预警
const high = mergeContextUsage(undefined, { usedTokens: 172_000, maxTokens: 200_000, maxTokensSource: 'provider', updatedAt: 10_000 })
assert.equal(contextAlertTier(high), 'critical')
const warn = mergeContextUsage(undefined, { usedTokens: 140_000, maxTokens: 200_000, maxTokensSource: 'provider', updatedAt: 10_000 })
assert.equal(contextAlertTier(warn), 'warn')
const nearAuto = mergeContextUsage(undefined, { usedTokens: 78_000, maxTokens: 200_000, autoCompactThresholdTokens: 80_000, updatedAt: 10_000 })
assert.equal(contextAlertTier(nearAuto), 'critical', '逼近 autoCompactThresholdTokens 95% 提前进 critical')

const afterDrop = mergeContextUsage(high, { usedTokens: 32_000, updatedAt: 30_000 })
assert.equal(afterDrop.compactions, 1, '上下文从 172k 断崖降至 32k 自动记一次压缩')
const afterFallbackDrop = mergeContextUsage(high, { usedTokens: 32_000, aggregateFallback: true, updatedAt: 30_000 })
assert.equal(afterFallbackDrop.compactions, undefined, 'aggregateFallback 回落不触发隐式压缩')
const afterModelSwitchDrop = mergeContextUsage(
  mergeContextUsage(undefined, { usedTokens: 172_000, model: 'model-a', maxTokens: 200_000, updatedAt: 10_000 }),
  { usedTokens: 32_000, model: 'model-b', updatedAt: 30_000 }
)
assert.equal(afterModelSwitchDrop.compactions, undefined, '模型切换导致的用量回落不触发隐式压缩')
const afterZcodeDrop = mergeContextUsage(high, { usedTokens: 32_000, updatedAt: 30_000 }, { backend: 'zcode' })
assert.equal(afterZcodeDrop.compactions, undefined, '具备显式压缩事件的后端（zcode）不因用量回落误计隐式压缩')
const afterZcodeExplicit = mergeContextUsage(afterZcodeDrop, { compactEvent: true, usedTokens: 18_000, updatedAt: 60_000 }, { backend: 'zcode' })
assert.equal(afterZcodeExplicit.compactions, 1, '具备显式压缩事件的后端收到 compactEvent 正常记压缩')
const afterExplicit = mergeContextUsage(afterDrop, { compactEvent: true, updatedAt: 32_000 })
assert.equal(computeContextRatio(afterExplicit), null)
assert.equal(afterExplicit.pendingMeasurement, true)
assert.equal(contextAlertTier(afterExplicit), 'normal')
assert.equal(mergeContextUsage(nearAuto, { clearAutoCompactThreshold: true }).autoCompactThresholdTokens, undefined)
const oldModel = mergeContextUsage(undefined, { model: 'provider-a/custom', usedTokens: 828000, maxTokens: 1000000,
  inputTokens: 820000, breakdown: [{ source: 'messages', tokens: 800000 }] })
for (const model of ['another-model', 'provider-b/custom']) {
  const changed = mergeContextUsage(oldModel, { model, maxTokens: 200000 })
  assert.equal(computeContextRatio(changed), null, 'do not show 414% from different models')
  assert.equal(changed.inputTokens, undefined)
  assert.equal(changed.breakdown, undefined)
  assert.equal(computeContextRatio(mergeContextUsage(changed, { usedTokens: 20000 })), 0.1)
}
assert.equal(computeContextRatio(mergeContextUsage(undefined, { model: 'unknown', usedTokens: 250000 }, { backend: 'claude' })), null)
assert.equal(mergeContextUsage(high, { usedTokens: 12000, updatedAt: 40000 }, { backend: 'agy' }).compactions, undefined)
assert.equal(afterExplicit.compactions, 1, '5 秒内重复压缩信号去重不双计')
const afterSecondCompact = mergeContextUsage(afterExplicit, { compactEvent: true, usedTokens: 18_000, updatedAt: 60_000 })
assert.equal(afterSecondCompact.compactions, 2)
assert.equal(sameContextUsage(afterSecondCompact, { ...afterSecondCompact, updatedAt: 99_999 }), true)

// 同时携带 compactEvent 与权威 compactions 计数（如 DSH profile 磁盘同步）不双计
const authFirst = mergeContextUsage(undefined, { compactEvent: true, compactions: 1, updatedAt: 100_000 })
assert.equal(authFirst.compactions, 1, 'compactEvent + compactions:1 不叠加成 2')
assert.equal(authFirst.lastCompactedAt, 100_000)
const authSame = mergeContextUsage(authFirst, { compactEvent: true, compactions: 1, updatedAt: 120_000 })
assert.equal(authSame.compactions, 1, '重复相同权威 compactions 即使超 5s 也不虚增')
const authSecond = mergeContextUsage(authSame, { compactEvent: true, compactions: 2, updatedAt: 140_000 })
assert.equal(authSecond.compactions, 2, '权威 compactions 递增到 2 时精确对齐 2')

// 4) 端到端 Runner：执行中实时 onContextUsage 落盘推送 + compactSession（活会话 & 离线回退）+ isIdle 洁净
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ctx-smoke-'))
const store = new TaskStore(tmpDir)
let compactCalls = 0
let offlineCompactCalls = 0
let failLiveCompact = false
let noPostSample = false
let rejectCompact = false
const autoCompact = {}
const order = []
const pushed = []

const fakeBackend = {
  id: 'zcode',
  label: 'FakeZCode',
  supportsResume: true,
  supportsCompact: true,
  probe: async () => ({ ok: true, detail: 'ok' }),
  async start({ events, turn, autoCompact: rule }) {
    assert.deepEqual(rule, autoCompact.zcode)
    const sid = 'ses_ctx_1'
    events.onSessionId?.(sid, turn)
    events.onContextUsage?.({
      usedTokens: 64_000,
      maxTokens: 200_000,
      maxTokensSource: 'provider',
      model: 'GLM-5.3',
      inputTokens: 62_000,
      cacheReadTokens: 49_600,
      outputTokens: 2_000,
      breakdown: [
        { source: 'system_prompt', chars: 12_000 },
        { source: 'messages', chars: 180_000 }
      ]
    }, turn)
    events.onContextUsage?.({
      usedTokens: 168_000,
      maxTokens: 200_000,
      maxTokensSource: 'provider',
      model: 'GLM-5.3',
      inputTokens: 165_000,
      cacheReadTokens: 140_000,
      outputTokens: 3_000
    }, turn)
    events.onEvent({ kind: 'final', text: 'done', ts: Date.now() }, turn)
    events.onTurnEnd({ ok: true, response: 'done' }, turn)
    return {
      sessionId: sid,
      turnScoped: true,
      async send(_message, stamp) {
        order.push('send')
        events.onEvent({ kind: 'final', text: 'continued', ts: Date.now() }, stamp)
        events.onTurnEnd({ ok: true, response: 'continued' }, stamp)
      },
      async stop() {},
      async compact(instructions) {
        compactCalls++
        order.push('compact')
        if (rejectCompact) return { ok: false, error: 'fixture rejected compact' }
        if (noPostSample) return { ok: true }
        if (failLiveCompact) throw new Error('session disconnected')
        return {
          ok: true,
          contextUsage: {
            usedTokens: 28_000,
            maxTokens: 200_000,
            maxTokensSource: 'provider',
            model: 'GLM-5.3',
            compactEvent: true,
            ...(instructions ? {} : {})
          }
        }
      },
      async close() {}
    }
  },
  async compactSession({ sessionId, onContextUsage }) {
    offlineCompactCalls++
    assert.equal(sessionId, 'ses_ctx_1')
    const patch = { usedTokens: 19_000, maxTokens: 200_000, maxTokensSource: 'provider', compactEvent: true }
    onContextUsage?.(patch)
    return { ok: true, contextUsage: patch }
  }
}

const runner = new TaskRunner(
  store,
  new Map([['zcode', fakeBackend]]),
  () => ({ concurrency: 2, mode: 'yolo', notify: false, autoCompact }),
  (t) => pushed.push({ id: t.id, status: t.status, used: t.contextUsage?.usedTokens, compactions: t.contextUsage?.compactions }),
  { send: () => {}, notify: () => {} }
)

const task = store.create({ title: 'ctx-smoke', prompt: 'hello', workdir: tmpDir, backend: 'zcode' })
runner.enqueue(task)
for (let i = 0; i < 80; i++) {
  if (store.get(task.id)?.status === 'done') break
  await new Promise((r) => setTimeout(r, 25))
}
const doneTask = store.get(task.id)
assert.equal(doneTask?.status, 'done')
assert.equal(doneTask?.contextUsage?.usedTokens, 168_000, '实时上下文快照已落盘到 Task.contextUsage')
assert.equal(doneTask?.contextUsage?.maxTokens, 200_000)
assert.equal(doneTask?.contextUsage?.maxTokensSource, 'provider')
assert.equal(doneTask?.contextUsage?.breakdown?.length, 2, '分项 breakdown 在后续稀疏更新中保留')
assert.ok(pushed.some((p) => p.used === 64_000) && pushed.some((p) => p.used === 168_000), '两次实时上下文更新均推送至 UI')
assert.equal(runner.isIdle(), true)

// 活会话原生压缩
const c1 = await runner.compactSession(task.id, '保留核心改动')
assert.equal(c1.ok, true)
assert.equal(compactCalls, 1)
assert.equal(c1.beforeTokens, 168_000)
assert.equal(c1.afterTokens, 28_000)
assert.equal(store.get(task.id)?.contextUsage?.usedTokens, 28_000)
assert.equal(store.get(task.id)?.contextUsage?.compactions, 1)
assert.equal(runner.isIdle(), true, '压缩完成后 isIdle 恢复 true（管线账本无泄漏）')

// 活连接失败时自动回退 backend.compactSession
failLiveCompact = true
const c2 = await runner.compactSession(task.id)
assert.equal(c2.ok, true)
assert.equal(offlineCompactCalls, 1, '活连接失败后自动回退离线 compactSession')
assert.equal(store.get(task.id)?.contextUsage?.usedTokens, 19_000)
assert.equal(runner.isIdle(), true)

failLiveCompact = false
noPostSample = true
const follow = async (usage, expected) => {
  if (usage) store.update(task.id, { contextUsage: usage })
  order.length = 0
  const res = await runner.followUp(task.id, 'continue')
  assert.equal(res.ok, true, res.error)
  assert.deepEqual(order, expected)
}
autoCompact.zcode = { mode: 'on', threshold: 84 }
await follow({ ...high, usedTokens: 167999 }, ['send'])
await follow({ ...high, aggregateFallback: true }, ['send'])
await follow({ ...high, usedTokens: 168000 }, ['compact', 'send'])
assert.equal(store.get(task.id).contextUsage.pendingMeasurement, true)
await follow(undefined, ['send'])
rejectCompact = true
await follow(high, ['compact', 'send'])
autoCompact.zcode = { mode: 'off' }
await follow(high, ['send'])
rejectCompact = false
const waiting = await runner.compactSession(task.id)
assert.equal(waiting.ok, true)
assert.equal(waiting.afterTokens, undefined, 'no fake post-compaction reading')
assert.equal(runner.isIdle(), true)
console.log('✓ follow-up at 84% compacted before send, missing samples and off skipped, failure still sent')
await runner.shutdown()
fs.rmSync(tmpDir, { recursive: true, force: true })
console.log('✓ smoke-context-usage passed (shared math + live turn contextUsage + compactSession + isIdle)')

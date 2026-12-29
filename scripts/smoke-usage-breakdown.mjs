// 五类互斥 Token 投影冒烟：厂商口径（codex/dsh/claude/opencode/未知回退）、历史/原生 TaskUsage 回推、
// 异常数值、Claude 模型分项差分、零费用与未知、缓存命中率分母缺省、合计与实际 buildAnalytics 对账。
import assert from 'node:assert/strict'
import { buildSync } from 'esbuild'
import { createRequire } from 'node:module'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-usage-breakdown-'))
const require = createRequire(import.meta.url)
try {
  buildSync({ entryPoints: ['usage', 'usage-breakdown', 'analytics'].map(name => `src/main/${name}.ts`), entryNames: '[name]', outdir: dir, format: 'cjs', platform: 'node', bundle: true })
  const { aggregateUsage } = require(path.join(dir, 'usage.js'))
  const { projectUsageSample, backfillUsageBreakdown, mergeModelUsageRow } = require(path.join(dir, 'usage-breakdown.js'))
  const { buildAnalytics } = require(path.join(dir, 'analytics.js'))
  const usage = data => ({ kind: 'usage', data })
  const sum5 = u => (u.freshInput ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.visibleOutput ?? 0) + (u.reasoning ?? 0)

  console.log('[1] codex：input 已含缓存读、output 含 reasoning → 扣减差分，五类合计=totalTokens...')
  {
    const codex = aggregateUsage([
      usage({ usageScope: 'session', usageSessionId: 't1', input_tokens: 100, cached_input_tokens: 30, output_tokens: 12, reasoning_output_tokens: 7 }),
      usage({ usageScope: 'session', usageSessionId: 't1', input_tokens: 250, cached_input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 9 })
    ], 'codex')
    assert.deepEqual([codex.inputTokens, codex.outputTokens, codex.totalTokens, codex.cacheReadTokens], [250, 20, 270, 100])
    assert.deepEqual([codex.freshInput, codex.cacheRead, codex.cacheWrite, codex.visibleOutput, codex.reasoning], [150, 100, undefined, 11, 9])
    assert.equal(codex.cacheInputTokens, 250, '分母=明确报告缓存读样本的总输入（=原始 input）')
    assert.equal(sum5(codex), codex.totalTokens, '五类互斥合计与标准化 totalTokens 对账')
    assert.ok(codex.cacheRead <= codex.cacheInputTokens, '分子不超分母')
  }

  console.log('[2] dsh：inputTokens 不含 cacheReadTokens → fresh=input 不扣减；output 含 reasoning → 扣...')
  {
    const dshSample = projectUsageSample({ input: 20, output: 30, cacheRead: 50, reasoning: 10 }, 'dsh')
    assert.deepEqual([dshSample.freshInput, dshSample.visibleOutput, dshSample.cacheInput], [20, 20, 70], 'dsh fresh 不扣缓存读、visible 扣推理')
    const dsh = aggregateUsage([
      usage({ inputTokens: 20, cacheReadTokens: 50, outputTokens: 30, reasoningTokens: 10 }),
      usage({ inputTokens: 40, cacheReadTokens: 80, outputTokens: 50, reasoningTokens: 15 })
    ], 'dsh')
    assert.deepEqual([dsh.inputTokens, dsh.cacheReadTokens, dsh.outputTokens], [190, 130, 80])
    assert.equal(dsh.freshInput, 60, 'DSH 严禁把缓存读从 input 里扣掉（input 本就不含）')
    assert.deepEqual([dsh.visibleOutput, dsh.reasoning], [55, 25])
    assert.equal(dsh.cacheInputTokens, 190, '分母=输入+缓存读（总输入）')
    assert.equal(sum5(dsh), dsh.totalTokens, '五类合计=契约总输入+输出')
  }

  console.log('[3] claude：独占输入 + 会话累计 modelUsage 按模型差分，实报 0 与费用保留...')
  {
    const claude = aggregateUsage([
      usage({ usageScope: 'session', usageSessionId: 'cs1', claudeVersion: '2.3.1', costUsd: 0.5, modelUsage: {
        'claude-sonnet': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 200, cacheCreationInputTokens: 10, costUSD: 0.4 },
        'claude-haiku': { inputTokens: 20, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } } }),
      usage({ usageScope: 'session', usageSessionId: 'cs1', claudeVersion: '2.3.1', costUsd: 0.9, modelUsage: {
        'claude-sonnet': { inputTokens: 300, outputTokens: 90, cacheReadInputTokens: 400, cacheCreationInputTokens: 30, costUSD: 0.8 },
        'claude-haiku': { inputTokens: 20, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } } }),
      // 第三个模型中途切入：只对新增量记账，不与既有模型合并错
      usage({ usageScope: 'session', usageSessionId: 'cs1', claudeVersion: '2.3.1', costUsd: 1.1, modelUsage: {
        'claude-sonnet': { inputTokens: 300, outputTokens: 90, cacheReadInputTokens: 400, cacheCreationInputTokens: 30, costUSD: 0.8 },
        'claude-haiku': { inputTokens: 20, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 },
        'claude-opus': { inputTokens: 50, outputTokens: 25, cacheReadInputTokens: 10, cacheCreationInputTokens: 0, costUSD: 0.2 } } })
    ], 'claude')
    assert.deepEqual([claude.inputTokens, claude.outputTokens, claude.totalTokens, claude.cacheReadTokens, claude.cacheWriteTokens], [810, 123, 933, 410, 30], '顶层同步吃进 opus 切入的增量')
    assert.deepEqual([claude.freshInput, claude.cacheRead, claude.cacheWrite, claude.visibleOutput], [370, 410, 30, 123])
    assert.equal(claude.reasoning, undefined, 'claude 事件不单报 reasoning，不伪造')
    assert.equal(claude.costUsd, 1.1)
    assert.equal(sum5(claude), claude.totalTokens)
    const rows = claude.modelUsage
    assert.equal(rows.length, 3, '模型分项保留为 ModelUsageRow[]')
    assert.deepEqual(rows.map(r => r.model), ['claude-sonnet', 'claude-opus', 'claude-haiku'], '按 totalTokens 降序')
    const sonnet = rows[0], opus = rows[1], haiku = rows[2]
    assert.deepEqual([sonnet.freshInput, sonnet.cacheRead, sonnet.cacheWrite, sonnet.visibleOutput, sonnet.totalTokens, sonnet.costUsd], [300, 400, 30, 90, 820, 0.8])
    assert.deepEqual([opus.freshInput, opus.cacheRead, opus.visibleOutput, opus.totalTokens, opus.costUsd], [50, 10, 25, 85, 0.2], '切入模型只记增量')
    assert.deepEqual([haiku.cacheRead, haiku.costUsd, haiku.totalTokens, haiku.reasoning], [0, 0.1, 28, 0], '实报 0 保留（不是未知），行结构完整')

    // 模型重复上报不双算、切换模型不合并错；旧版 call 口径每次调用直接累加
    const dup = aggregateUsage([
      usage({ usageScope: 'session', usageSessionId: 's1', claudeVersion: '2.3.1', modelUsage: { m1: { inputTokens: 100, outputTokens: 10 } } }),
      usage({ usageScope: 'session', usageSessionId: 's1', claudeVersion: '2.3.1', modelUsage: { m1: { inputTokens: 100, outputTokens: 10 } } }),
      usage({ usageScope: 'session', usageSessionId: 's1', claudeVersion: '2.3.1', modelUsage: { m1: { inputTokens: 150, outputTokens: 15 }, m2: { inputTokens: 70, outputTokens: 7, costUSD: 0 } } })
    ], 'claude')
    assert.deepEqual(dup.modelUsage.map(r => [r.model, r.freshInput, r.totalTokens]), [['m1', 150, 165], ['m2', 70, 77]], '重复上报差分 0、新模型独立成行')
    assert.equal(dup.modelUsage[1].costUsd, 0, '模型费用实报 0 保留')
    assert.equal(dup.cacheInputTokens, undefined, '缺少缓存上报不制造分母')
    const switched = aggregateUsage(['a','b','a'].map(model => usage({ claudeVersion: '2.3.1', modelUsage: {
      [model]: { inputTokens: 9, outputTokens: 5, thinkingTokens: 2, ...(model === 'b' ? { cacheReadInputTokens: 1 } : {}) }
    } })), 'claude')
    assert.deepEqual([switched.totalTokens, switched.visibleOutput, switched.reasoning, switched.cacheInputTokens, sum5(switched)], [29, 6, 4, 10, 29])
    const calls = aggregateUsage([
      usage({ claudeVersion: '2.1.100', input_tokens: 10, output_tokens: 4, costUsd: 0.01, modelUsage: { m1: { inputTokens: 10, outputTokens: 4, costUSD: 0.01 } } }),
      usage({ claudeVersion: '2.1.100', input_tokens: 10, output_tokens: 4, costUsd: 0.01, modelUsage: { m1: { inputTokens: 10, outputTokens: 4, costUSD: 0.01 } } })
    ], 'claude')
    assert.deepEqual([calls.inputTokens, calls.totalTokens, calls.costUsd, calls.modelUsage[0].freshInput, calls.modelUsage[0].costUsd], [20, 28, 0.02, 20, 0.02], 'call 口径逐次累加不差分')
  }

  console.log('[4] opencode：归一化 input 已含缓存、reasoning 独立单报 → 输出不扣...')
  {
    const ocSample = projectUsageSample({ input: 15, output: 3, cacheRead: 10, cacheWrite: 1, reasoning: 2 }, 'opencode')
    assert.deepEqual([ocSample.freshInput, ocSample.cacheRead, ocSample.cacheWrite, ocSample.visibleOutput, ocSample.reasoning, ocSample.cacheInput], [4, 10, 1, 3, 2, 15], 'input 扣缓存读写，output 不扣独立 reasoning')
    const oc = aggregateUsage([usage({ inputTokens: 15, outputTokens: 3, reasoningTokens: 2, cacheReadTokens: 10, cacheWriteTokens: 1, totalTokens: 20, costUsd: 0.25 })], 'opencode')
    assert.deepEqual([oc.inputTokens, oc.totalTokens, oc.freshInput, oc.cacheRead, oc.cacheWrite], [15, 20, 4, 10, 1])
    assert.deepEqual([oc.visibleOutput, oc.reasoning], [3, 2], 'reasoning 独立：visibleOutput 不从 output 里扣')
    assert.equal(oc.cacheInputTokens, 15)
    assert.equal(sum5(oc), oc.totalTokens)
  }

  console.log('[5] 未知厂商回退：保守扣减只少算不多算；纯总量不伪造五类...')
  {
    const generic = aggregateUsage([usage({ inputTokens: 100, cached_input_tokens: 40, outputTokens: 50, reasoningTokens: 8 })])
    assert.deepEqual([generic.freshInput, generic.cacheRead, generic.visibleOutput, generic.reasoning], [60, 40, 42, 8], '未知厂商按「已含」口径扣减')
    assert.equal(sum5(generic), generic.inputTokens + generic.outputTokens)
    const exclusiveKeys = aggregateUsage([usage({ input_tokens: 100, cache_read_input_tokens: 40, output_tokens: 50 })])
    assert.deepEqual([exclusiveKeys.freshInput, exclusiveKeys.cacheRead, exclusiveKeys.visibleOutput], [100, 40, 50], '独占键：input 直接作 fresh')
    const pure = aggregateUsage([usage({ tokenCount: 600, durationMs: 1200 })])
    assert.equal(pure.totalTokens, 600)
    assert.equal(pure.freshInput, undefined)
    assert.equal(pure.visibleOutput, undefined)
    assert.equal(pure.cacheInputTokens, undefined, '无缓存读报告：无分母，不拿总输入凑')
    const zeroOnly = aggregateUsage([usage({ tokenCount: 0 })])
    assert.equal(zeroOnly.freshInput, undefined, '全零总量同样不造分量')
    assert.equal(aggregateUsage([usage({})]), undefined, '无可报数据不产 usage')
  }

  console.log('[6] 异常数值：负数/NaN/Infinity 拒收、会话累计回落钳 0、__proto__ 模型键安全...')
  {
    const negative = aggregateUsage([usage({ inputTokens: -5, outputTokens: 10, cacheReadTokens: -1 })])
    assert.equal(negative.inputTokens, 0)
    assert.equal(negative.freshInput, undefined, '输入侧无有效数据就不造 fresh')
    assert.deepEqual([negative.visibleOutput, negative.cacheReadTokens], [10, undefined])
    assert.equal(aggregateUsage([usage({ inputTokens: Number.NaN, outputTokens: Number.POSITIVE_INFINITY })]), undefined, '全无效事件不产 usage')
    const decline = aggregateUsage([
      usage({ usageScope: 'session', usageSessionId: 't', inputTokens: 500 }),
      usage({ usageScope: 'session', usageSessionId: 't', inputTokens: 300 })
    ])
    assert.deepEqual([decline.inputTokens, decline.freshInput], [500, 500], '累计值回落差分钳 0，字段非负')
    const malformed = aggregateUsage([usage({ outputTokens: 5, reasoningTokens: 8 })], 'codex')
    assert.deepEqual([malformed.visibleOutput, malformed.reasoning], [0, 8], '推理>输出畸形值不产生负数')
    const weird = aggregateUsage([usage({ modelUsage: JSON.parse('{"__proto__":{"inputTokens":5,"outputTokens":6},"safe":{"inputTokens":1,"outputTokens":2}}') })], 'claude', '2.3.1')
    assert.deepEqual(weird.modelUsage.map(r => r.model), ['__proto__', 'safe'], 'JSON 自有 __proto__ 键按普通模型名安全入 Map')
    assert.equal(({}).inputTokens, undefined, '原型未被污染')
  }

  console.log('[7] 零费用/未知：costReported 区分实报 0 与未知...')
  {
    const zero = aggregateUsage([usage({ costUsd: 0, inputTokens: 5 })])
    assert.deepEqual([zero.costUsd, zero.costReported], [0, true])
    const unknown = aggregateUsage([usage({ inputTokens: 5 })])
    assert.deepEqual([unknown.costUsd, unknown.costReported], [0, false])
  }

  console.log('[8] 历史/原生 TaskUsage 回推：按规范化字段 + backend 口径，纯总量不伪造...')
  {
    assert.deepEqual(backfillUsageBreakdown({ inputTokens: 780, cacheReadTokens: 400, cacheWriteTokens: 30, outputTokens: 98, totalTokens: 878 }, 'claude'),
      { freshInput: 350, cacheRead: 400, cacheWrite: 30, visibleOutput: 98, cacheInputTokens: 780 }, '历史 claude input 已含缓存读写')
    assert.deepEqual(backfillUsageBreakdown({ inputTokens: 250, cacheReadTokens: 100, outputTokens: 20, totalTokens: 270 }, 'codex'),
      { freshInput: 150, cacheRead: 100, visibleOutput: 20, cacheInputTokens: 250 })
    assert.deepEqual(backfillUsageBreakdown({ inputTokens: 4, cacheReadTokens: 20, outputTokens: 8, reasoningTokens: 6, totalTokens: 32 }, 'dsh'),
      { freshInput: 4, cacheRead: 20, visibleOutput: 2, reasoning: 6, cacheInputTokens: 24 }, 'dsh 原生 input 不含缓存读，回推不扣；五类合计=32=totalTokens')
    assert.deepEqual(backfillUsageBreakdown({ inputTokens: 15, cacheReadTokens: 10, cacheWriteTokens: 1, outputTokens: 3, reasoningTokens: 2, totalTokens: 20 }, 'opencode'),
      { freshInput: 4, cacheRead: 10, cacheWrite: 1, visibleOutput: 3, reasoning: 2, cacheInputTokens: 15 })
    assert.deepEqual(backfillUsageBreakdown({ source: 'native', inputTokens: 24, cacheReadTokens: 20, outputTokens: 8, reasoningTokens: 6, totalTokens: 32 }, 'dsh'),
      { freshInput: 4, cacheRead: 20, visibleOutput: 2, reasoning: 6, cacheInputTokens: 24 })
    const pure = backfillUsageBreakdown({ inputTokens: 0, outputTokens: 0, totalTokens: 500, costUsd: 0, durationMs: 0, turns: 1, tokensReported: true })
    assert.deepEqual(pure, {}, '纯总量旧数据：五类与分母全部缺省，不伪造')
    const five = { freshInput: 10, cacheRead: 5, cacheWrite: 1, visibleOutput: 7, reasoning: 2, cacheInputTokens: 16 }
    assert.deepEqual(backfillUsageBreakdown({ ...five, inputTokens: 16, outputTokens: 9, totalTokens: 25 }), five, '新格式逐字段直取不回推')
    const merge = new Map()
    mergeModelUsageRow(merge, { model: 'm', freshInput: 1, cacheRead: 2, cacheWrite: 3, visibleOutput: 4, reasoning: 5, totalTokens: 15, costUsd: 0.5 })
    mergeModelUsageRow(merge, { model: 'm', totalTokens: 7 })
    mergeModelUsageRow(merge, { model: 42 })
    mergeModelUsageRow(merge, { model: '' })
    mergeModelUsageRow(merge, null)
    mergeModelUsageRow(merge, { model: 'x', costUsd: Number.NaN })
    const m = merge.get('m'), x = merge.get('x')
    assert.equal(m.totalTokens, 22, '合并累加')
    assert.equal(m.costUsd, 0.5, '已知 costUsd 保留')
    assert.deepEqual([m.freshInput, m.cacheRead, m.cacheWrite, m.visibleOutput, m.reasoning], [1, 2, 3, 4, 5])
    assert.equal(x.costUsd, undefined, '非有限 cost 不入库（未知 ≠ 0）')
    assert.equal(x.totalTokens, 0, '缺字段补 0')
    assert.equal(merge.size, 2, '非法模型行不入表')
  }

  console.log('[9] 合计与实际 buildAnalytics 对账：五类入桶、模型列表只挂 totals...')
  {
    const tasks = [
      { id: 'codex', title: 'c', prompt: 'x', workdir: '', backend: 'codex', status: 'done', createdAt: 1000, endedAt: 2000, eventCount: 2, usage: aggregateUsage([
        usage({ usageScope: 'session', usageSessionId: 't1', input_tokens: 100, cached_input_tokens: 30, output_tokens: 12, reasoning_output_tokens: 7 }),
        usage({ usageScope: 'session', usageSessionId: 't1', input_tokens: 250, cached_input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 9 })
      ], 'codex') },
      { id: 'dsh', title: 'd', prompt: 'x', workdir: '', backend: 'dsh', status: 'done', createdAt: 1100, endedAt: 2100, eventCount: 2, usage: aggregateUsage([usage({ inputTokens: 20, cacheReadTokens: 50, outputTokens: 30, reasoningTokens: 10 }), usage({ inputTokens: 40, cacheReadTokens: 80, outputTokens: 50, reasoningTokens: 15 })], 'dsh') },
      { id: 'claude', title: 'cl', prompt: 'x', workdir: '', backend: 'claude', status: 'done', createdAt: 1200, endedAt: 2200, eventCount: 2, usage: aggregateUsage([
        usage({ usageScope: 'session', usageSessionId: 'cs1', claudeVersion: '2.3.1', costUsd: 0.5, modelUsage: {
          'claude-sonnet': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 200, cacheCreationInputTokens: 10, costUSD: 0.4 },
          'claude-haiku': { inputTokens: 20, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } } }),
        usage({ usageScope: 'session', usageSessionId: 'cs1', claudeVersion: '2.3.1', costUsd: 0.9, modelUsage: {
          'claude-sonnet': { inputTokens: 300, outputTokens: 90, cacheReadInputTokens: 400, cacheCreationInputTokens: 30, costUSD: 0.8 },
          'claude-haiku': { inputTokens: 20, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.1 } } })
      ], 'claude') },
      { id: 'opencode', title: 'o', prompt: 'x', workdir: '', backend: 'opencode', status: 'done', createdAt: 1300, endedAt: 2300, eventCount: 1, usage: aggregateUsage([usage({ inputTokens: 15, outputTokens: 3, reasoningTokens: 2, cacheReadTokens: 10, cacheWriteTokens: 1, totalTokens: 20 })], 'opencode') },
      { id: 'legacy-claude', title: 'lc', prompt: 'x', workdir: '', backend: 'claude', status: 'done', createdAt: 1400, endedAt: 2400, eventCount: 1, usage: { inputTokens: 780, cacheReadTokens: 400, cacheWriteTokens: 30, outputTokens: 98, totalTokens: 878, costUsd: 0.9, durationMs: 10, turns: 2, tokensReported: true, costReported: true } },
      { id: 'native-dsh', title: 'nd', prompt: 'x', workdir: '', backend: 'dsh', status: 'done', createdAt: 1500, endedAt: 2500, eventCount: 2, usage: { inputTokens: 4, cacheReadTokens: 20, outputTokens: 8, reasoningTokens: 6, totalTokens: 32, costUsd: 0, durationMs: 5, turns: 2, source: 'native' } },
      { id: 'pure-total', title: 'p', prompt: 'x', workdir: '', backend: 'zcode', status: 'done', createdAt: 1600, endedAt: 2600, eventCount: 1, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 500, costUsd: 0, durationMs: 0, turns: 1, tokensReported: true } }
    ]
    const summary = buildAnalytics(tasks, [], undefined, 10_000)
    const expect = key => tasks.reduce((n, t) => n + (backfillUsageBreakdown(t.usage, t.backend)[key] ?? 0), 0)
    assert.equal(summary.totals.freshInput, expect('freshInput'))
    assert.equal(summary.totals.cacheRead, expect('cacheRead'))
    assert.equal(summary.totals.cacheWrite, expect('cacheWrite'))
    assert.equal(summary.totals.visibleOutput, expect('visibleOutput'))
    assert.equal(summary.totals.reasoning, expect('reasoning'))
    assert.equal(summary.totals.cacheInputTokens, expect('cacheInputTokens'))
    assert.equal(summary.totals.freshInput, 150 + 60 + 320 + 4 + 350 + 4, '七任务五类合计（纯总量任务贡献 0；claude 事件级=sonnet300+haiku20=320）')
    assert.ok(summary.totals.cacheInputTokens >= summary.totals.cacheRead, '分母 ≥ 分子')
    assert.equal(summary.byDay[0].freshInput, summary.totals.freshInput, '同日桶与 totals 一致')
    assert.equal(summary.byHour[0].visibleOutput, summary.totals.visibleOutput, '同时段桶与 totals 一致')
    for (const bucket of [summary.byDay[0], summary.byHour[0], summary.byBackend[0], summary.byAgent[0]]) {
      assert.equal(bucket.modelUsage, undefined, '模型列表不给时段/维度桶传冗余')
    }
    assert.equal(summary.totals.modelUsage.length, 2, '模型列表只在 totals 聚合一次')
    assert.deepEqual(summary.totals.modelUsage.map(r => r.model), ['claude-sonnet', 'claude-haiku'])
    assert.equal(summary.totals.modelUsage[0].freshInput, 300, '事件级模型行原样并入 totals')
    const legacyOnly = buildAnalytics([tasks[4]], [], undefined, 10_000)
    assert.deepEqual([legacyOnly.totals.freshInput, legacyOnly.totals.visibleOutput, legacyOnly.totals.cacheInputTokens], [350, 98, 780], '历史任务经 buildAnalytics 回推对账')
    const nativeOnly = buildAnalytics([tasks[5]], [], undefined, 10_000)
    assert.deepEqual([nativeOnly.totals.freshInput, nativeOnly.totals.reasoning, nativeOnly.totals.cacheInputTokens], [4, 6, 24], '原生 dsh 回推不扣缓存读')
    const pureOnly = buildAnalytics([tasks[6]], [], undefined, 10_000)
    assert.equal(pureOnly.totals.freshInput, undefined, '纯总量任务不给汇总造分量')
    assert.equal(pureOnly.totals.totalTokens, 500)
    assert.equal(pureOnly.totals.tasksWithTokens, 1)
  }

  console.log('Usage breakdown smoke passed: vendor semantics (codex/dsh/claude/opencode/generic), legacy & native backfill, abnormal values, per-model increments, zero vs unknown cost, missing cache denominator, totals reconciliation with buildAnalytics.')
} finally { fs.rmSync(dir, { recursive: true, force: true }) }

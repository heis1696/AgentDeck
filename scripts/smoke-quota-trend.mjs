#!/usr/bin/env node
/**
 * scripts/smoke-quota-trend.mjs — 配额窗口时长补全与后端采样趋势预测离线冒烟
 *
 * 覆盖：
 *   1. 各提供商已知窗口时长（Claude / Codex / Codex native / Antigravity / GLM / Kimi / DeepSeek）与未知不猜；
 *   2. 真实 SubscriptionManager 路径：单点预算、多点近期速率与 exhaustionAt、validUntil 上界、过期与过去耗尽抑制；
 *   3. 无误报护栏：高频短间隔、零消耗、晚于重置、缺时长、缺重置、超周期、未来观测；
 *   4. 失败/限流/空响应/残缺响应/重入并发/退序迟到/遗留窗口不污染；
 *   5. 隔离维度：同厂商多账号、托管换号/删号重加、同路径外部换号、OAuth 轮换保留、换套餐、跨重置周期、剩余回升；
 *   6. 仅投影到对外 SubscriptionAccountView、底层缓存与持久化隔离、零凭据泄露、有界裁剪、重启续读与旧状态兼容。
 *
 * 运行：node scripts/smoke-quota-trend.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS

const root = path.resolve(import.meta.dirname, '..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-trend-'))
const managers = []
const start = 1_800_000_000_000

const encrypt = (value) => `mock:${Buffer.from(value).toString('base64')}`
const decrypt = (value) => Buffer.from(value.slice(5), 'base64').toString()
const view = (accounts, id) => accounts.find((account) => account.id === id)
const win = (account, id) => account?.quota?.windows?.find((w) => w.id === id)

let SubscriptionManager
let parseClaudeQuota
let parseCodexQuota
let parseAntigravityQuota
let parseGlmQuota
let parseKimiQuota
let parseDeepSeekBalance
let readNativeCodexQuota

function makeEnv(name, fetchFn, initialNow = start) {
  const storageDir = path.join(work, name, 'data')
  const homedir = path.join(work, name, 'home')
  const proxyDir = path.join(homedir, '.cli-proxy-api')
  fs.mkdirSync(storageDir, { recursive: true })
  fs.mkdirSync(proxyDir, { recursive: true })
  const storeFile = path.join(storageDir, 'subscription-accounts.json')
  const clock = { now: initialNow }
  const open = (overrideFetch = fetchFn) => {
    const manager = new SubscriptionManager({
      storageDir,
      homedir,
      fetchFn: overrideFetch,
      now: () => clock.now,
      encrypt,
      decrypt
    })
    managers.push(manager)
    return manager
  }
  const readStoreRaw = () => fs.readFileSync(storeFile, 'utf8')
  const readStore = () => JSON.parse(readStoreRaw())
  return { storageDir, homedir, proxyDir, storeFile, clock, open, readStore, readStoreRaw }
}

const claudePayload = (fiveUsed, fiveResetAt, weekUsed, weekResetAt, planType = 'claude_max_5x') => Response.json({
  plan_type: planType,
  five_hour: { utilization: fiveUsed, resets_at: new Date(fiveResetAt).toISOString() },
  seven_day: { utilization: weekUsed, resets_at: new Date(weekResetAt).toISOString() }
})

const codexPayload = (used, resetAt, { sec = 18_000, plan = 'plus', useResetAfter = false, now = start } = {}) => Response.json({
  plan_type: plan,
  rate_limit: {
    primary_window: {
      used_percent: used,
      ...(sec != null ? { limit_window_seconds: sec } : {}),
      ...(resetAt !== undefined ? (useResetAfter ? { reset_after_seconds: Math.round((resetAt - now) / 1000) } : { reset_at: resetAt }) : {})
    }
  }
})

async function testProviderDurations() {
  const now = start
  const reset5h = new Date(now + 4 * HOUR_MS).toISOString()
  const reset7d = new Date(now + 6 * DAY_MS).toISOString()

  const claude = parseClaudeQuota({
    five_hour: { utilization: 20, resets_at: reset5h },
    seven_day: { utilization: 30, resets_at: reset7d },
    seven_day_sonnet: { utilization: 10, resets_at: reset7d },
    seven_day_opus: { utilization: 5, resets_at: reset7d },
    seven_day_cowork: { utilization: 1, resets_at: reset7d },
    seven_day_oauth_apps: { utilization: 2, resets_at: reset7d },
    iguana_necktie: { utilization: 0, resets_at: reset7d }
  }, undefined, now)
  assert.deepEqual(
    claude.windows.map((w) => [w.id, w.durationMs]),
    [
      ['five-hour', 5 * HOUR_MS],
      ['seven-day', WEEK_MS],
      ['seven-day-sonnet', WEEK_MS],
      ['seven-day-opus', WEEK_MS],
      ['seven-day-cowork', WEEK_MS],
      ['seven-day-oauth-apps', WEEK_MS],
      ['seven-day-fable', WEEK_MS]
    ],
    'Claude 确定窗口补全 5h / 7d 时长'
  )

  const codex = parseCodexQuota({
    rate_limit: {
      primary_window: { used_percent: 15, limit_window_seconds: 18_000, reset_after_seconds: 3600 },
      secondary_window: { used_percent: 40, limitWindowSeconds: 604_800, reset_at: now + WEEK_MS }
    },
    additional_rate_limits: [
      { limit_name: 'Burst', rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 3600 } } },
      { limit_name: 'Unknown', rate_limit: { primary_window: { used_percent: 20 } } },
      { limit_name: 'Invalid', rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 0 } } }
    ]
  }, now)
  assert.deepEqual(
    codex.windows.map((w) => [w.id, w.durationMs]),
    [
      ['codex-5h', 5 * HOUR_MS],
      ['codex-weekly', WEEK_MS],
      ['extra-0-primary', HOUR_MS],
      ['extra-1-primary', undefined],
      ['extra-2-primary', undefined]
    ],
    'Codex 仅由正 limit_window_seconds 补全 durationMs，缺失或零值不猜'
  )

  const agy = parseAntigravityQuota({
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', remainingFraction: 0.7, resetTime: reset5h },
          { bucketId: 'gemini-weekly', remainingFraction: 0.8, resetTime: reset7d },
          { bucketId: 'gemini-carbon-weekly', window: '5h', remainingFraction: 0.5 },
          { bucketId: '3p-weekly', window: 'daily', remainingFraction: 0.4 },
          { bucketId: 'weekly-preview', remainingFraction: 0.9 },
          { bucketId: 'extra-custom', remainingFraction: 0.6 }
        ]
      }
    ]
  }, undefined, now)
  assert.deepEqual(
    agy.windows.map((w) => [w.id, w.durationMs]),
    [
      ['gemini-5h', 5 * HOUR_MS],
      ['gemini-weekly', WEEK_MS],
      ['gemini-carbon-weekly', 5 * HOUR_MS],
      ['3p-weekly', undefined],
      ['weekly-preview', undefined],
      ['extra-custom', undefined]
    ],
    'Antigravity 仅认明确的 5h/weekly window 标记或完整后缀，未知标签不猜'
  )

  const glm = parseGlmQuota({
    data: {
      level: 'pro',
      limits: [
        { type: 'TOKENS_LIMIT', percentage: 25, nextResetTime: now + 3 * HOUR_MS },
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 10 },
        { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 15 },
        { type: 'TOKENS_LIMIT', unit: 99, number: 2, percentage: 5 },
        { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 20, currentValue: 10, usage: 100 },
        { type: 'TIME_LIMIT', percentage: 30, currentValue: 30, usage: 100 }
      ]
    }
  }, now)
  assert.deepEqual(
    glm.windows.map((w) => [w.id, w.durationMs]),
    [
      ['glm-TOKENS_LIMIT', 5 * HOUR_MS],
      ['glm-TOKENS_LIMIT-1', 5 * HOUR_MS],
      ['glm-TOKENS_LIMIT-2', WEEK_MS],
      ['glm-TOKENS_LIMIT-3', undefined],
      ['glm-TIME_LIMIT', undefined],
      ['glm-TIME_LIMIT-1', undefined]
    ],
    'GLM TOKENS_LIMIT 已知周期与 unit/number 补全时长，月度 TIME_LIMIT 与未知 unit 不猜'
  )

  const kimiLimits = parseKimiQuota({
    limits: [
      { window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: 100, used: 10 } },
      { window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, used: 20 } },
      { window: { duration: 7, timeUnit: 'TIME_UNIT_DAY' }, detail: { limit: 100, used: 30 } },
      { window: { duration: 1, timeUnit: 'TIME_UNIT_WEEK' }, detail: { limit: 100, used: 40 } },
      { window: { duration: 1, timeUnit: 'TIME_UNIT_MONTH' }, detail: { limit: 100, used: 50 } },
      { detail: { limit: 100, used: 60 } }
    ],
    usage: { limit: 100, used: 15 }
  }, now)
  assert.deepEqual(
    kimiLimits.windows.map((w) => [w.id, w.durationMs]),
    [
      ['kimi-limit-0', 5 * HOUR_MS],
      ['kimi-limit-1', 5 * HOUR_MS],
      ['kimi-limit-2', WEEK_MS],
      ['kimi-limit-3', WEEK_MS],
      ['kimi-limit-4', undefined],
      ['kimi-limit-5', undefined],
      ['kimi-weekly', WEEK_MS]
    ],
    'Kimi 仅对已知分/时/日/周补全时长，月度/缺失单位不猜'
  )

  const kimiMixed = parseKimiQuota({
    usage: { limit: 100, used: 15 },
    usages: { limit_month_total: { used_ratio: 0.25, reset_time: reset7d } }
  }, now)
  assert.deepEqual(
    kimiMixed.windows.map((w) => [w.id, w.durationMs]),
    [['kimi-weekly', undefined], ['kimi-monthly', undefined]],
    'Kimi 存在新 usages 结构时遗留 usage 与月度总额不盲猜时长'
  )

  assert.equal(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] }, now).windows.length, 0)

  // Codex native RPC 路径补全 durationMs（离线假 CLI）
  const nativeScratch = path.join(work, 'codex-native-duration')
  const nativeHome = path.join(nativeScratch, '.codex')
  fs.mkdirSync(nativeHome, { recursive: true })
  const authPath = path.join(nativeHome, 'auth.json')
  const idPayload = Buffer.from(JSON.stringify({ email: 'local@example.test' })).toString('base64url')
  fs.writeFileSync(authPath, JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: 'ws-native', access_token: 'native-tok', id_token: `h.${idPayload}.s` }
  }))
  const codexBin = path.join(nativeScratch, 'codex.mjs')
  fs.copyFileSync(path.join(root, 'scripts/fixtures/codex-rpc.mjs'), codexBin)
  if (process.platform !== 'win32') {
    fs.chmodSync(codexBin, 0o700)
    fs.symlinkSync(codexBin, path.join(nativeScratch, 'codex'))
  }
  const savedEnv = {
    PATH: process.env.PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    AGENTDECK_FAKE_CODEX_MODE: process.env.AGENTDECK_FAKE_CODEX_MODE,
    AGENTDECK_FAKE_CODEX_TRACE: process.env.AGENTDECK_FAKE_CODEX_TRACE
  }
  try {
    process.env.PATH = [nativeScratch, path.dirname(process.execPath), process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32')]
      .filter(Boolean).join(path.delimiter)
    process.env.CODEX_HOME = nativeHome
    process.env.AGENTDECK_FAKE_CODEX_MODE = 'quota-native'
    process.env.AGENTDECK_FAKE_CODEX_TRACE = path.join(nativeScratch, 'trace.jsonl')
    const nativeQuota = await readNativeCodexQuota({
      id: 'sub_native',
      provider: 'codex',
      source: 'local-cli',
      sourcePath: authPath,
      label: 'Native',
      email: 'local@example.test',
      accountId: 'ws-native',
      accessToken: 'native-tok'
    }, now)
    assert.ok(nativeQuota, 'Codex native RPC 离线返回成功')
    assert.deepEqual(
      nativeQuota.windows.map((w) => [w.id, w.durationMs]),
      [
        ['codex-5h', 5 * HOUR_MS],
        ['codex-weekly', WEEK_MS],
        ['codex-native-reserve-codex-5h', 5 * HOUR_MS]
      ],
      'Codex native windowDurationMins 正确换算为 durationMs'
    )
  } finally {
    process.env.PATH = savedEnv.PATH
    if (savedEnv.CODEX_HOME === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedEnv.CODEX_HOME
    if (savedEnv.AGENTDECK_FAKE_CODEX_MODE === undefined) delete process.env.AGENTDECK_FAKE_CODEX_MODE
    else process.env.AGENTDECK_FAKE_CODEX_MODE = savedEnv.AGENTDECK_FAKE_CODEX_MODE
    if (savedEnv.AGENTDECK_FAKE_CODEX_TRACE === undefined) delete process.env.AGENTDECK_FAKE_CODEX_TRACE
    else process.env.AGENTDECK_FAKE_CODEX_TRACE = savedEnv.AGENTDECK_FAKE_CODEX_TRACE
  }
  console.log('  ✓ provider durationMs & unknown-don\'t-guess passed')
}

async function testSinglePointMultiSampleAndExpiry() {
  const reset5h = start + 5 * HOUR_MS
  const reset7d = start + 7 * DAY_MS
  let fiveUsed = 20
  let weekUsed = 10
  let shortReset = reset5h
  const env = makeEnv('trend-core', async () => claudePayload(fiveUsed, shortReset, weekUsed, reset7d))
  const mgr = env.open()
  const pushes = []
  mgr.setObserver((_alerts, accounts) => { if (accounts) pushes.push(accounts) })
  const secretToken = 'secret-claude-trend-tok'
  const accId = mgr.addManualToken({ provider: 'claude', label: 'Claude Trend', token: secretToken }).account.id

  // 1) 单点观测：有 budgetPerHour / validUntil / observedAt / sampleCount=1，绝不推 exhaustionAt
  const v1 = view(await mgr.refreshQuota(accId), accId)
  const w1 = win(v1, 'five-hour')
  assert.equal(w1.durationMs, 5 * HOUR_MS)
  assert.equal(w1.trend.observedAt, start)
  assert.equal(w1.trend.validUntil, start + HOUR_MS)
  assert.equal(w1.trend.sampleCount, 1)
  assert.equal(w1.trend.budgetPerHour, 16)
  assert.equal(w1.trend.exhaustionAt, undefined)
  assert.equal('exhaustionAt' in w1.trend, false)

  // 投影隔离：外部修改返回的 view 不污染底层缓存与下次 list()；磁盘无 trend 字段与明文凭据
  w1.trend.budgetPerHour = 999
  w1.trend.sampleCount = 999
  const listed1 = view(mgr.list(), accId)
  assert.equal(win(listed1, 'five-hour').trend.budgetPerHour, 16)
  assert.equal(win(listed1, 'five-hour').trend.sampleCount, 1)
  const rawDisk = env.readStoreRaw()
  assert.equal(rawDisk.includes('"trend"'), false, '持久化文件不得写入展示态 trend 字段')
  assert.equal(rawDisk.includes(secretToken), false, '持久化文件不得泄露凭据原文')
  assert.equal(JSON.stringify(pushes.at(-1)).includes('quotaSamples'), false, '推送视图不得泄露内部采样历史')

  // 2) 高频短间隔（5 分钟 < 15 分钟最小跨度）：sampleCount=2，不误报 exhaustionAt
  env.clock.now = start + 5 * 60_000
  fiveUsed = 25 // 剩余 75%（短时间看起来很快，但跨度不足 15 分钟）
  const vShort = view(await mgr.refreshQuota(accId), accId)
  const wShort = win(vShort, 'five-hour')
  assert.equal(wShort.trend.sampleCount, 2)
  assert.equal(wShort.trend.exhaustionAt, undefined, '短间隔噪声不推耗尽')

  // 3) 足够近期同周期下降样本（30 分钟 >= 15 分钟）：80% -> 50%（60%/h），剩余 50% 预计 50 分钟后耗尽（< resetAt）
  env.clock.now = start + 30 * 60_000
  fiveUsed = 50
  const v2 = view(await mgr.refreshQuota(accId), accId)
  const w2 = win(v2, 'five-hour')
  assert.equal(w2.trend.observedAt, start + 30 * 60_000)
  assert.equal(w2.trend.validUntil, start + 90 * 60_000)
  assert.equal(w2.trend.sampleCount, 3)
  assert.ok(Math.abs(w2.trend.budgetPerHour - 50 / 4.5) < 1e-6)
  assert.equal(w2.trend.exhaustionAt, start + 80 * 60_000, '30m 剩余 50%、速率 60%/h → 80m 耗尽')

  // 7 天窗口：仅 30 分钟跨度 (< 1 小时最小跨度) 时不推耗尽
  assert.equal(win(v2, 'seven-day').trend.exhaustionAt, undefined, '7 天窗口跨度 < 1 小时不推耗尽')

  // 4) 推进时钟到 exhaustionAt 之后、validUntil 之前：不再给过去耗尽时刻，但仍保留预算
  env.clock.now = start + 85 * 60_000
  const vPastExhaust = view(mgr.list(), accId)
  assert.equal(win(vPastExhaust, 'five-hour').trend.exhaustionAt, undefined, '已过预测耗尽时刻不显示过去时间')
  assert.ok(Math.abs(win(vPastExhaust, 'five-hour').trend.budgetPerHour - 50 / 4.5) < 1e-6)

  // 5) 推进时钟超过 observedAt + 1 小时：趋势过期返回 undefined
  env.clock.now = start + 90 * 60_000
  assert.equal(win(view(mgr.list(), accId), 'five-hour').trend, undefined, '达到 validUntil 后不再预测')

  // 6) 早期突发后进入平稳慢速：近期窗口（1h）内 50% -> 46% 耗时 65m（3.69%/h），不会沿用早期 60%/h 误报
  env.clock.now = start + 95 * 60_000
  fiveUsed = 54 // 剩余 46%（相对 30m 时的 50% 仅降 4% over 65m，预计还需 ~12.5h > 3.4h 才耗尽）
  const vSlow = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(vSlow, 'five-hour').trend.exhaustionAt, undefined, '近期降速使耗尽晚于重置时不给 exhaustionAt')

  // 7) 7 天窗口满 1 小时以上稳态下降，且早于 7 天重置
  env.clock.now = start + 120 * 60_000
  weekUsed = 30 // 0m:90% -> 120m:70%，速率 10%/h，剩余 70% 约 7h 后耗尽（早于 7 天）
  const vWeek = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(vWeek, 'seven-day').trend.exhaustionAt, start + 120 * 60_000 + 7 * HOUR_MS)

  // 8) validUntil 不晚于 resetAt（距离重置仅剩 20 分钟）
  env.clock.now = reset5h - 20 * 60_000
  fiveUsed = 90 // 剩余 10%
  const vNearReset = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(vNearReset, 'five-hour').trend.validUntil, reset5h, 'validUntil 受 resetAt 截断')
  assert.equal(win(vNearReset, 'five-hour').trend.budgetPerHour, 30)

  // 9) 剩余 0%：可显示 budgetPerHour=0，不推未来 exhaustionAt
  env.clock.now = reset5h - 10 * 60_000
  fiveUsed = 100
  const vZero = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(vZero, 'five-hour').trend.budgetPerHour, 0)
  assert.equal(win(vZero, 'five-hour').trend.exhaustionAt, undefined)

  // 10) 到达 resetAt：过期不再预测
  env.clock.now = reset5h
  assert.equal(win(view(mgr.list(), accId), 'five-hour').trend, undefined, '到达 resetAt 后过期不预测')
  console.log('  ✓ single-point, multi-sample, recent pace, expiry & view isolation passed')
}

async function testFalsePositivesAndEdgeGuards() {
  const env = makeEnv('false-positives')
  let used = 20
  let resetAt = start + 5 * HOUR_MS
  let sec = 18_000
  let useResetAfter = false
  const mgr = env.open(async () => codexPayload(used, resetAt, { sec, useResetAfter, now: env.clock.now }))
  const accId = mgr.addManualToken({ provider: 'codex', label: 'Codex Guard', token: 'guard-tok' }).account.id

  // 零消耗（平线 80% -> 80% -> 80%）：不误报耗尽
  await mgr.refreshQuota(accId)
  env.clock.now += 20 * 60_000
  await mgr.refreshQuota(accId)
  env.clock.now += 20 * 60_000
  const flatView = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(flatView, 'codex-5h').trend.sampleCount, 3)
  assert.equal(win(flatView, 'codex-5h').trend.exhaustionAt, undefined, '零消耗平线绝不推耗尽')

  // reset_after_seconds 轻微抖动（±5s）保持同周期不断链
  useResetAfter = true
  env.clock.now += 20 * 60_000
  used = 40
  resetAt = start + 5 * HOUR_MS + 3_000 // +3s 抖动
  const jitterView = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(jitterView, 'codex-5h').trend.sampleCount, 4, 'reset_after_seconds 轻微抖动保持同周期')
  useResetAfter = false

  // 同时间戳重复刷新不重复计数
  const countBeforeSameTs = win(jitterView, 'codex-5h').trend.sampleCount
  const sameTsView = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(sameTsView, 'codex-5h').trend.sampleCount, countBeforeSameTs, '相同 observedAt 不重复采样')

  // resetAt 超出 durationMs 周期（例如 5h 窗口却给 24h 后重置）：不预测
  env.clock.now += 10 * 60_000
  resetAt = env.clock.now + 24 * HOUR_MS
  const outOfCycle = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(outOfCycle, 'codex-5h').trend, undefined, 'resetAt 超出窗口时长周期不预测')

  // 缺时长（limit_window_seconds 缺失）：不预测
  env.clock.now += 10 * 60_000
  sec = null
  resetAt = env.clock.now + 4 * HOUR_MS
  const noDur = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(noDur, 'codex-primary').trend, undefined, '缺时长不预测')

  // 缺 resetAt：不预测
  sec = 18_000
  resetAt = undefined
  env.clock.now += 10 * 60_000
  const noReset = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(noReset, 'codex-5h').trend, undefined, '缺 resetAt 不预测')

  // 未来观测（时钟倒退使 observedAt > now）：不预测且不污染
  resetAt = env.clock.now + 4 * HOUR_MS
  env.clock.now += 10 * 60_000
  await mgr.refreshQuota(accId) // observedAt = env.clock.now
  env.clock.now -= 5 * 60_000 // 回退时钟，使 latest.observedAt > clock.now
  assert.equal(win(view(mgr.list(), accId), 'codex-5h').trend, undefined, '未来观测不预测')
  console.log('  ✓ false positive guards & edge cases passed')
}

async function testFailurePartialReentryAndOutOfOrder() {
  const reset5h = start + 5 * HOUR_MS
  const reset7d = start + 7 * DAY_MS
  let mode = 'ok'
  let fiveUsed = 10
  let weekUsed = 10
  let heldGate = null
  const env = makeEnv('failures', async () => {
    if (heldGate) {
      await heldGate.promise
    }
    if (mode === 'error') return new Response('boom', { status: 500 })
    if (mode === 'expired') return new Response('', { status: 401 })
    if (mode === '429') return new Response('', { status: 429, headers: { 'Retry-After': '30' } })
    if (mode === 'empty') return Response.json({ five_hour: {}, seven_day: {} })
    if (mode === 'partial') {
      return Response.json({
        plan_type: 'claude_max_5x',
        five_hour: { utilization: fiveUsed, resets_at: new Date(reset5h).toISOString() },
        seven_day: { resets_at: new Date(reset7d).toISOString() }
      })
    }
    if (mode === 'dropped-week') {
      return Response.json({
        plan_type: 'claude_max_5x',
        five_hour: { utilization: fiveUsed, resets_at: new Date(reset5h).toISOString() }
      })
    }
    return claudePayload(fiveUsed, reset5h, weekUsed, reset7d)
  })
  const mgr = env.open()
  const accId = mgr.addManualToken({ provider: 'claude', label: 'Claude Fault', token: 'fault-tok' }).account.id

  // 采样 1
  await mgr.refreshQuota(accId)

  // 失败/过期/限流/空 200：不可采样，失败态期间不投影 trend
  for (const bad of ['error', 'expired', '429', 'empty']) {
    mode = bad
    env.clock.now += 60_000
    const badView = view(await mgr.refreshQuota(accId), accId)
    assert.equal(win(badView, 'five-hour').trend, undefined, `${bad} 态下不投影 trend`)
    if (bad === '429') env.clock.now += 30_000
  }

  // 恢复成功：无污染接续采样 1 -> 2（30 分钟）
  mode = 'ok'
  env.clock.now = start + 30 * 60_000
  fiveUsed = 40 // 90% -> 60%（60%/h），40m 后预计 90m 耗尽
  const recovered = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(recovered, 'five-hour').trend.sampleCount, 2, '失败不污染样本序列')
  assert.equal(win(recovered, 'five-hour').trend.exhaustionAt, start + 90 * 60_000)

  // 重入并发 single-flight：同时发起两次只记 1 个样本
  env.clock.now = start + 45 * 60_000
  fiveUsed = 55
  heldGate = Promise.withResolvers()
  const p1 = mgr.refreshQuota(accId)
  const p2 = mgr.refreshQuota(accId)
  await tick()
  heldGate.resolve()
  heldGate = null
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(win(view(r1, accId), 'five-hour').trend.sampleCount, 3)
  assert.equal(win(view(r2, accId), 'five-hour').trend.sampleCount, 3)

  // 残缺响应（partial）：fresh 窗口采样并预测，沿用旧窗口（staleReason='partial'）不采样且不投影 trend
  mode = 'partial'
  env.clock.now = start + 60 * 60_000
  fiveUsed = 65
  const partialView = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(partialView, 'five-hour').trend.sampleCount, 4)
  assert.equal(win(partialView, 'seven-day').staleReason, 'partial')
  assert.equal(win(partialView, 'seven-day').trend, undefined, 'partial 遗留窗口不投影 trend')

  // 完整响应下架遗留窗口（dropped-week），之后重新恢复该窗口时从 1 重新采样
  mode = 'dropped-week'
  env.clock.now = start + 70 * 60_000
  fiveUsed = 70
  await mgr.refreshQuota(accId)
  mode = 'ok'
  env.clock.now = start + 80 * 60_000
  weekUsed = 25
  const reappeared = view(await mgr.refreshQuota(accId), accId)
  assert.equal(win(reappeared, 'seven-day').trend.sampleCount, 1, '下架后的遗留窗口重新出现时不串旧历史')

  // 退序响应（请求挂起期间发生换号 + 更新的刷新）：旧请求迟到不可污染新代际采样
  env.clock.now = start + 90 * 60_000
  heldGate = Promise.withResolvers()
  const staleGate = heldGate
  const staleReq = mgr.refreshQuota(accId)
  await tick()
  mgr.addManualToken({ provider: 'claude', label: 'Claude Replacement', token: 'fault-tok' })
  heldGate = null
  env.clock.now += 1000
  fiveUsed = 12
  await mgr.refreshQuota(accId)
  fiveUsed = 99
  staleGate.resolve()
  await staleReq
  const current = view(mgr.list(), accId)
  assert.equal(win(current, 'five-hour').usedPercent, 12)
  assert.equal(win(current, 'five-hour').trend.sampleCount, 1, '退序/旧代际迟到响应不污染新代际')

  // 请求在途期间时钟倒退（attempt.at > commitNow）：不把未来时间戳记入采样
  env.clock.now = start + 100 * 60_000
  heldGate = Promise.withResolvers()
  const rollbackGate = heldGate
  const rollbackReq = mgr.refreshQuota(accId)
  await tick()
  env.clock.now -= 2 * 60_000
  heldGate = null
  rollbackGate.resolve()
  await rollbackReq
  assert.equal(win(view(mgr.list(), accId), 'five-hour').trend, undefined, '在途时钟倒退产生的未来观测不预测')
  env.clock.now += 3 * 60_000
  assert.equal(win(view(mgr.list(), accId), 'five-hour').trend, undefined, '在途时钟倒退产生的未来观测未写入采样')
  console.log('  ✓ failure, partial, reentry, legacy window & out-of-order guards passed')
}

async function testIsolationAndRestartAndBounds() {
  const reset5h = start + 5 * HOUR_MS
  const reset7d = start + 7 * DAY_MS
  const nextReset5h = start + 10 * HOUR_MS

  // 1) 多账号隔离 + 换套餐 + 剩余回升 + 重置周期隔离 + 重启无网续读 + OAuth 轮换保留
  let planType = 'claude_pro'
  let currentReset5h = reset5h
  const usedByToken = {
    'tok-a-prefix-1111111111': 20,
    'tok-b-prefix-2222222222': 80
  }
  const env = makeEnv('isolation', async (url, options) => {
    const auth = String(options?.headers?.Authorization ?? '').replace(/^Bearer\s+/i, '')
    if (String(url).includes('/profile')) return Response.json({ account: { email: `${auth}@example.test` } })
    const u = usedByToken[auth] ?? 20
    return claudePayload(u, currentReset5h, 10, reset7d, planType)
  })
  let mgr = env.open()
  const accA = mgr.addManualToken({ provider: 'claude', label: 'A', token: 'tok-a-prefix-1111111111' }).account.id
  const accB = mgr.addManualToken({ provider: 'claude', label: 'B', token: 'tok-b-prefix-2222222222' }).account.id

  await mgr.refreshQuota()
  env.clock.now += 20 * 60_000
  usedByToken['tok-a-prefix-1111111111'] = 40 // A: 80% -> 60% (60%/h)
  usedByToken['tok-b-prefix-2222222222'] = 80 // B: 20% -> 20% (flat)
  const both = await mgr.refreshQuota()
  assert.ok(win(view(both, accA), 'five-hour').trend.exhaustionAt !== undefined)
  assert.equal(win(view(both, accB), 'five-hour').trend.exhaustionAt, undefined, '同厂商不同账号互不串台')

  // 删号重加相同凭据：清零采样
  mgr.remove(accB)
  const accBReadded = mgr.addManualToken({ provider: 'claude', label: 'B2', token: 'tok-b-prefix-2222222222' }).account.id
  assert.equal(accBReadded, accB)
  env.clock.now += 5 * 60_000
  const afterRemove = view(await mgr.refreshQuota(accBReadded), accBReadded)
  assert.equal(win(afterRemove, 'five-hour').trend.sampleCount, 1, '删号后重加清空历史采样')

  // 换套餐（Pro -> Max 5x）：重置序列
  env.clock.now += 20 * 60_000
  planType = 'claude_max_5x'
  usedByToken['tok-a-prefix-1111111111'] = 50
  const planChanged = view(await mgr.refreshQuota(accA), accA)
  assert.equal(win(planChanged, 'five-hour').trend.sampleCount, 1, '套餐变更重置采样历史')
  assert.equal(win(planChanged, 'five-hour').trend.exhaustionAt, undefined)

  // 同套餐继续下降 -> 积累 2 点可预测耗尽
  env.clock.now += 20 * 60_000
  usedByToken['tok-a-prefix-1111111111'] = 70 // 50% -> 30%（60%/h），30m 后耗尽
  const preRecovery = view(await mgr.refreshQuota(accA), accA)
  assert.equal(win(preRecovery, 'five-hour').trend.sampleCount, 2)
  assert.ok(win(preRecovery, 'five-hour').trend.exhaustionAt !== undefined)

  // 同周期剩余回升（30% -> 80%）：截断旧下降斜率，单点不推耗尽
  env.clock.now += 15 * 60_000
  usedByToken['tok-a-prefix-1111111111'] = 20 // 剩余回升到 80%
  const recovered = view(await mgr.refreshQuota(accA), accA)
  assert.equal(win(recovered, 'five-hour').trend.sampleCount, 1, '剩余回升隔离旧下降段')
  assert.equal(win(recovered, 'five-hour').trend.exhaustionAt, undefined)

  // 回升后再次下降：按回升后新斜率计算
  env.clock.now += 20 * 60_000
  usedByToken['tok-a-prefix-1111111111'] = 50 // 80% -> 50% in 20m = 90%/h → 50% / 90%/h = 33.3m
  const postRecovery = view(await mgr.refreshQuota(accA), accA)
  assert.equal(win(postRecovery, 'five-hour').trend.sampleCount, 2)
  const expectedPostExhaust = Math.round(env.clock.now + (50 * 20 * 60_000) / 30)
  assert.equal(win(postRecovery, 'five-hour').trend.exhaustionAt, expectedPostExhaust)

  // 重启恢复：无网络桩下直接 list() 续读相同预测，且无额外网络或写入
  const savedObserved = win(postRecovery, 'five-hour').trend.observedAt
  mgr.dispose()
  let networkDuringRestart = 0
  mgr = env.open(async () => {
    networkDuringRestart++
    throw new Error('restart list must not hit network')
  })
  const restarted = view(mgr.list(), accA)
  assert.equal(networkDuringRestart, 0, '重启后 list() 零网络请求')
  assert.equal(win(restarted, 'five-hour').trend.observedAt, savedObserved)
  assert.equal(win(restarted, 'five-hour').trend.sampleCount, 2)
  assert.equal(win(restarted, 'five-hour').trend.exhaustionAt, expectedPostExhaust)

  // 重置周期切换（resetAt 推进到下个 5 小时周期）：自动隔离上一周期样本
  mgr.dispose()
  mgr = env.open()
  env.clock.now = reset5h
  currentReset5h = nextReset5h
  usedByToken['tok-a-prefix-1111111111'] = 10
  const nextCycle = view(await mgr.refreshQuota(accA), accA)
  assert.equal(win(nextCycle, 'five-hour').trend.sampleCount, 1, '新重置周期清空上周期采样')
  assert.equal(win(nextCycle, 'five-hour').trend.exhaustionAt, undefined)

  // 有界持久化（> 60 次刷新仍封顶 <= 48 个点）
  for (let i = 1; i <= 55; i++) {
    env.clock.now += 2 * 60_000
    usedByToken['tok-a-prefix-1111111111'] = Math.min(95, 10 + i)
    await mgr.refreshQuota(accA)
  }
  const boundedView = view(mgr.list(), accA)
  assert.ok(win(boundedView, 'five-hour').trend.sampleCount <= 48, '单窗口采样点数量受有界上限约束')
  const storedWindow = env.readStore().quotaSamples[accA]['five-hour']
  assert.ok(storedWindow.points.length <= 48)
  assert.equal(storedWindow.points[0].at, reset5h, '有界裁剪保留首样本维持跨度')

  // OAuth token 轮换保留同代际采样历史
  const extEnv2 = makeEnv('oauth-preserve', async (url, options) => {
    const u = String(url)
    if (u.endsWith('/token')) {
      return Response.json({ access_token: 'oauth-access-2', refresh_token: 'oauth-grant-2', expires_in: 3600 })
    }
    const auth = String(options?.headers?.Authorization ?? '')
    if (auth.includes('oauth-access-1')) return codexPayload(20, reset5h)
    if (auth.includes('oauth-access-2')) return codexPayload(50, reset5h)
    return codexPayload(10, reset5h)
  })
  const oauthMgr = extEnv2.open()
  const oauthId = oauthMgr.importFromText(JSON.stringify({
    type: 'codex', account_id: 'oauth-user', access_token: 'oauth-access-1', refresh_token: 'oauth-grant-1', expires_at: start + 25 * 60_000
  })).account.id
  await oauthMgr.refreshQuota(oauthId) // observedAt=0, rem=80%
  extEnv2.clock.now = start + 24 * 60_000 + 30_000 // <= expiresAt + 60s → 触发 OAuth 刷新轮换
  const rotatedView = view(await oauthMgr.refreshQuota(oauthId), oauthId)
  assert.equal(win(rotatedView, 'codex-5h').trend.sampleCount, 2, 'OAuth 令牌轮换不清空同代际采样历史')
  assert.ok(win(rotatedView, 'codex-5h').trend.exhaustionAt !== undefined)
  // scanLocal 与 accountsForAutomation 也投影相同 trend 且不破坏状态
  assert.equal(win(view(oauthMgr.scanLocal().accounts, oauthId), 'codex-5h').trend.sampleCount, 2)
  assert.equal(win(view(oauthMgr.accountsForAutomation({ model: 'gpt', presetId: 'p' }, [{ id: 'p', apiKey: 'oauth-access-2' }]), oauthId), 'codex-5h').trend.sampleCount, 2)

  // 外部同路径替换不同身份 + 重启恢复测试
  const extEnv3 = makeEnv('external-swap', async (_url, options) => {
    const auth = String(options?.headers?.Authorization ?? '')
    if (auth.includes('tok-user-1')) return codexPayload(extUsed, reset5h)
    return codexPayload(15, reset5h)
  })
  let extUsed = 20
  let rev = 0
  const extPath3 = path.join(extEnv3.proxyDir, 'codex.json')
  const writeExt3 = (accId, tok) => {
    fs.writeFileSync(extPath3, JSON.stringify({ type: 'codex', account_id: accId, access_token: tok }))
    const secStamp = (start + (++rev) * 1000) / 1000
    fs.utimesSync(extPath3, secStamp, secStamp)
  }
  writeExt3('ext-1', 'tok-user-1')
  let em = extEnv3.open()
  const eid = em.list()[0].id
  await em.refreshQuota(eid)
  extEnv3.clock.now += 20 * 60_000
  extUsed = 50
  const extV2 = view(await em.refreshQuota(eid), eid)
  assert.equal(win(extV2, 'codex-5h').trend.sampleCount, 2)
  const extFp = extEnv3.readStore().externalSnapshots[eid].fingerprint
  assert.equal(JSON.stringify(extEnv3.readStore().quotaSamples).includes(extFp), false, '持久化采样不存 fingerprint 原文')
  assert.equal(JSON.stringify(extV2).includes(extFp), false, '视图不泄露 fingerprint')

  // 重启外部账号续读
  em.dispose()
  em = extEnv3.open(async () => { throw new Error('must not fetch on external restart list') })
  const extRestored = view(em.list(), eid)
  assert.equal(win(extRestored, 'codex-5h').trend.sampleCount, 2, '外部账号重启后无需拉取即可续读 trend')

  // 同路径写入新身份：旧采样立即作废；切回原身份也不复活
  writeExt3('ext-2', 'tok-user-2')
  assert.equal(em.list()[0].quota, undefined, '同路径新身份作废旧快照与旧采样')
  assert.equal(extEnv3.readStore().quotaSamples[eid], undefined)
  writeExt3('ext-1', 'tok-user-1')
  em.dispose()
  em = extEnv3.open()
  extEnv3.clock.now += 10 * 60_000
  const afterSwapBack = view(await em.refreshQuota(eid), eid)
  assert.equal(win(afterSwapBack, 'codex-5h').trend.sampleCount, 1, '同路径切回原身份不复活旧采样')

  // 3) 旧版持久化文件兼容（无 quotaSamples / 无 durationMs / 损坏数据 / 遗留无 quality 结构）
  const legacyEnv = makeEnv('legacy-compat', async () => claudePayload(30, reset5h, 10, reset7d))
  fs.writeFileSync(legacyEnv.storeFile, JSON.stringify({
    accounts: [
      {
        id: 'sub_legacy_1',
        provider: 'claude',
        source: 'manual',
        label: 'Legacy Claude',
        accessToken: encrypt('legacy-secret-tok'),
        status: 'ok',
        lastCheckedAt: start,
        quota: {
          checkedAt: start,
          windows: [
            { id: 'five-hour', label: '5 小时限额', usedPercent: 20, remainingPercent: 80, resetAt: reset5h },
            { id: 'five-hour-poison', label: 'Poison', durationMs: 5 * HOUR_MS, usedPercent: 20, remainingPercent: 80, resetAt: reset5h,
              trend: { observedAt: start, validUntil: reset5h, sampleCount: 99, budgetPerHour: 123, exhaustionAt: start + 1000 } }
          ]
        }
      }
    ],
    quotaThreshold: 80,
    alertedWindows: {},
    dismissedExternalIds: [],
    externalSnapshots: {},
    quotaSamples: {
      sub_legacy_1: { bogus: { identityHash: '', durationMs: -1, points: 'bad' } },
      orphan_deleted: { 'five-hour': { identityHash: 'x', durationMs: 18_000_000, resetAt: reset5h, updatedAt: start, points: [{ at: start, rem: 80 }] } }
    }
  }))
  const legacyMgr = legacyEnv.open()
  const legacyView = view(legacyMgr.list(), 'sub_legacy_1')
  assert.equal(legacyView.quota.windows[0].trend, undefined, '无 durationMs 与无有效采样的旧快照不投影 trend')
  assert.equal(legacyView.quota.windows[1].trend, undefined, '持久化文件内污染的 trend 字段被剥离')
  legacyMgr.setQuotaThreshold(80)
  assert.equal(legacyEnv.readStore().quotaSamples.orphan_deleted, undefined, '孤立/损坏采样条目在加载清洗时被移除')
  const refreshedLegacy = view(await legacyMgr.refreshQuota('sub_legacy_1'), 'sub_legacy_1')
  assert.equal(win(refreshedLegacy, 'five-hour').trend.sampleCount, 1, '旧状态兼容升级后首次有效拉取正常采样')
  console.log('  ✓ isolation, OAuth rotation, restart, boundedness & legacy compatibility passed')
}

try {
  const bundle = path.join(work, 'quota-trend-bundle.cjs')
  await build({
    stdin: {
      resolveDir: root,
      contents: [
        "export { SubscriptionManager } from './src/main/subscriptions/manager'",
        "export { parseClaudeQuota, parseCodexQuota, parseAntigravityQuota, parseGlmQuota, parseKimiQuota, parseDeepSeekBalance } from './src/main/subscriptions/quota-parsers'",
        "export { readNativeCodexQuota } from './src/main/subscriptions/codex-native'"
      ].join('\n')
    },
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron']
  })
  ;({
    SubscriptionManager,
    parseClaudeQuota,
    parseCodexQuota,
    parseAntigravityQuota,
    parseGlmQuota,
    parseKimiQuota,
    parseDeepSeekBalance,
    readNativeCodexQuota
  } = await import(pathToFileURL(bundle).href))

  await testProviderDurations()
  await testSinglePointMultiSampleAndExpiry()
  await testFalsePositivesAndEdgeGuards()
  await testFailurePartialReentryAndOutOfOrder()
  await testIsolationAndRestartAndBounds()
  console.log('✓ quota trend smoke passed')
} finally {
  for (const manager of managers) manager.dispose()
  fs.rmSync(work, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)

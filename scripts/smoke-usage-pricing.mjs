import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { buildSync } from 'esbuild'

const require = createRequire(import.meta.url)
function loadModules() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-usage-pricing-'))
  try {
    buildSync({
      entryPoints: ['usage-pricing', 'usage', 'analytics', 'billing'].map(name => `src/main/${name}.ts`),
      entryNames: '[name]', outdir: dir, format: 'cjs', platform: 'node', bundle: true
    })
    return {
      ...require(path.join(dir, 'usage-pricing.js')), ...require(path.join(dir, 'usage.js')),
      ...require(path.join(dir, 'analytics.js')), ...require(path.join(dir, 'billing.js'))
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
const { aggregateUsage, buildAnalytics, createBillingReconciler, usdToPico } = loadModules()
const event = data => ({ kind: 'usage', data, ts: 15 })
const task = (id, usage, extra = {}) => ({
  id, backend: 'test', status: 'done', createdAt: 10, startedAt: 11, endedAt: 19, usage, ...extra
})
const roundTrip = value => JSON.parse(JSON.stringify(value))
const costs = (...values) => aggregateUsage(values.map(costUsd => event({ costUsd })))
const amount = (pico, covered, total) => ({ currency: 'USD', pico, coverage: { covered, total } })

console.log('[1] 十进制金额、科学记数和逐 pico 累加')
const large = costs('9007.199254740992', 1e-12, '2e-12')
assert.equal(large.reportedCostPicoUsd, '9007199254740995')
assert.equal(roundTrip(large).reportedCostPicoUsd, large.reportedCostPicoUsd)
assert.equal(costs(0.1, 0.2).reportedCostPicoUsd, '300000000000')
assert.equal(costs(0.1, 0.2).costUsd, 0.1 + 0.2)
assert.equal(usdToPico('1.2300E-10'), 123n)
assert.equal(usdToPico('1e+4'), 10000000000000000n)
assert.equal(usdToPico('0.0000000000010'), 1n)
for (const value of [-1, NaN, Infinity, null, false, {}, '', ' 1', '-0', '0xff', '1e999', '1e-999',
  '1e+99999999', '9'.repeat(100000), '0.0000000000001', '1.2.3', '1\n']) {
  assert.equal(usdToPico(value), undefined)
  assert.equal(costs(value), undefined)
}
assert.equal(costs(1e-13).costReported, true)
assert.equal(costs(1e-13).reportedCostPicoUsd, undefined)
assert.equal(costs(1, 1e-13).reportedCostPicoUsd, undefined)
assert.equal(aggregateUsage([event({ costUsd: -1, cost_usd: '1e-12' }), event({ costUSD: 2e-12 }),
  event({ total_cost_usd: '3e-12' })]).reportedCostPicoUsd, '6')

console.log('[2] Claude 会话高水位、版本切换、重复和回退')
const snapshots = [
  ['a', '9007.199254740992'], ['a', '9007.199254740992'], ['a', '9007.199254740993'],
  ['a', 1], ['a', '9007.199254740994'], ['b', '3e-12'], ['b', '3e-12']
].map(([usageSessionId, costUsd]) => event({ usageSessionId, costUsd, usageScope: 'session' }))
assert.equal(aggregateUsage(snapshots, 'claude', '2.1.277').reportedCostPicoUsd, '9007199254740997')
assert.equal(aggregateUsage(snapshots, 'claude').costReported, false)
const repeated = [event({ costUsd: 2 }), event({ costUsd: 5 }), event({ costUsd: 5 })]
assert.equal(aggregateUsage(repeated, 'claude', '2.1.276').reportedCostPicoUsd, '12000000000000')
assert.equal(aggregateUsage(repeated, 'claude', '2.1.277').reportedCostPicoUsd, '5000000000000')
assert.equal(aggregateUsage(repeated, 'codex').reportedCostPicoUsd, '12000000000000')
const model = event({ claudeVersion: '2.3.1', costUsd: 1, modelUsage: {
  one: { inputTokens: 3, outputTokens: 2, costUSD: 1 }
} })
assert.equal(aggregateUsage([model, model], 'claude').reportedCostPicoUsd, '1000000000000')

console.log('[3] 筛选后单次汇总、旧快照、未知、实报零、部分覆盖和 JSON')
const zero = costs(0)
const unknown = aggregateUsage([event({ totalTokens: 10 })])
assert.equal(buildAnalytics([task('unknown', unknown)]).pricing, undefined)
assert.equal(buildAnalytics([task('old', { costUsd: 0 })]).pricing, undefined)
assert.equal(buildAnalytics([task('zero', zero)]).pricing.reportedCost.pico, '0')
const summary = roundTrip(buildAnalytics([
  task('large', roundTrip(large)), task('zero', zero), task('unknown', unknown),
  task('legacy', { costUsd: 0.25 }), task('legacy-zero', { costUsd: 0, costReported: true }),
  task('missing'), task('excluded', large, { endedAt: 21 }), task('early', large, { endedAt: 9 }),
  task('container', large, { meetingTaskRole: 'container' })
], [], 10, 20))
assert.deepEqual(summary.pricing, { reportedCost: amount('9007449254740995', 4, 6) })
assert.equal(summary.totals.runs, 6)
for (const row of [summary.totals, ...summary.byAgent, ...summary.byBackend, ...summary.byDay, ...summary.byHour]) {
  assert.equal(row.pricing, undefined)
}
for (const reportedCostPicoUsd of ['-1', '1.0', '1e4', '1'.repeat(1000), 42, null]) {
  assert.equal(buildAnalytics([task('bad', { ...large, reportedCostPicoUsd })]).pricing, undefined)
}
assert.equal(buildAnalytics([task('bad', { ...large, costReported: false })]).pricing, undefined)

console.log('[4] 假账本覆盖、原生单独费用、原生零和无费用回退')
async function reconcile(native) {
  const current = task('native', large, { sessionId: 'fake', eventCount: 1 })
  const store = {
    list: () => [current], readEvents: () => [],
    transaction: operation => operation({
      get: () => current, update: (id, patch) => Object.assign(current, patch)
    })
  }
  await createBillingReconciler(store, async () => ({ native }))()
  return current.usage
}
for (const tokens of [{}, { inputTokens: 1, outputTokens: 2 }]) {
  const native = await reconcile({ ...tokens, costUsd: 0.25, reportedCostPicoUsd: large.reportedCostPicoUsd })
  assert.equal(native.costUsd, 0.25)
  assert.equal(native.reportedCostPicoUsd, '250000000000')
  assert.equal((await reconcile({ ...tokens, costUsd: 0 })).reportedCostPicoUsd, '0')
  assert.equal((await reconcile({ ...tokens, costUsd: 1e-13 })).reportedCostPicoUsd, undefined)
  assert.equal((await reconcile(tokens)).reportedCostPicoUsd, large.reportedCostPicoUsd)
}

console.log('[5] 可信目录、完整五类、分模型和覆盖数')
const counts = { freshInput: 1, cacheRead: 2, cacheWrite: 3, visibleOutput: 4, reasoning: 5 }
const rates = { freshInput: '1', cacheRead: '2', cacheWrite: '3', visibleOutput: '4', reasoning: '5' }
const usage = { ...counts, inputTokens: 6, outputTokens: 9, totalTokens: 15, tokensReported: true }
const period = { accountId: 'fake-a', since: 10, until: 20 }
const binding = { backend: 'test', models: ['m1'], pricingVersion: 'v1', period }
const plan = { ...period, currency: 'USD', pricePico: '3' }
const catalog = {
  currency: 'USD', pricingVersion: 'v1',
  rates: new Map([['test', new Map([['m1', rates], ['m2', { ...rates, freshInput: '10' }]])]])
}
const options = { catalog, plan, attributions: new Map([['a', binding], ['b', binding]]) }
const estimate = (rows, overrides = {}, since = 10, until = 20) =>
  roundTrip(buildAnalytics(rows, [], since, until, { ...options, ...overrides })).pricing
const a = task('a', usage)
assert.equal(buildAnalytics([task('a', { ...usage, estimatedApiEquivalent: '999', price: 100 })]).pricing, undefined)
assert.deepEqual(estimate([a]), {
  estimatedApiEquivalent: { ...amount('55', 1, 1), pricingVersion: 'v1' }, boardReturnHundredths: '1833'
})
assert.equal(estimate([a], { plan: undefined }).boardReturnHundredths, undefined)
assert.equal(estimate([a], { catalog: { ...catalog, currency: 'EUR' } }), undefined)
assert.equal(estimate([a], { catalog: { ...catalog, pricingVersion: 'v2' } }), undefined)
assert.equal(estimate([a], { catalog: { ...catalog, pricingVersion: '' } }), undefined)
assert.equal(estimate([a], { attributions: new Map() }), undefined)
assert.equal(estimate([a], { catalog: { ...catalog, rates: new Map() } }), undefined)
for (const key of Object.keys(counts)) {
  for (const invalid of [undefined, -1, 0.5, NaN, Infinity, '1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(estimate([task('a', { ...usage, [key]: invalid })]), undefined)
  }
  const missingRate = new Map([['test', new Map([['m1', { ...rates, [key]: undefined }]])]])
  assert.equal(estimate([a], { catalog: { ...catalog, rates: missingRate } }), undefined)
}
assert.equal(estimate([task('a', { ...usage, totalTokens: 16 })]), undefined)
assert.equal(estimate([task('a', { ...usage, tokensReported: false })]), undefined)
assert.equal(estimate([task('a', usage, { backend: 'another' })]), undefined)
const multi = task('a', { totalTokens: 30, modelUsage: [
  { ...usage, model: 'm1' }, { ...usage, model: 'm2' }
] })
const models = names => ({ attributions: new Map([['a', { ...binding, models: names }]]) })
assert.equal(estimate([multi], models(['m1', 'm2'])).estimatedApiEquivalent.pico, '119')
assert.equal(estimate([task('a', { ...multi.usage, freshInput: 3 })], models(['m1', 'm2'])), undefined)
assert.equal(estimate([task('a', { ...multi.usage, totalTokens: 31 })], models(['m1', 'm2'])), undefined)
assert.equal(estimate([multi], models(['m1', 'm1'])), undefined)
assert.equal(estimate([a], models(['M1'])), undefined)
assert.equal(estimate([a], models(['missing'])), undefined)
assert.equal(estimate([multi]), undefined)
const partial = estimate([a, task('b', unknown)])
assert.deepEqual(partial.estimatedApiEquivalent, { ...amount('55', 1, 2), pricingVersion: 'v1' })
assert.equal(partial.boardReturnHundredths, undefined, 'incomplete pricing cannot support a plan comparison')
const free = task('a', { ...usage, freshInput: 0, cacheRead: 0, cacheWrite: 0, visibleOutput: 0,
  reasoning: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 })
assert.equal(estimate([free]).boardReturnHundredths, '0')
const expensive = new Map([['test', new Map([['m1', { ...rates, freshInput: '9007199254740993' }]])]])
const combined = estimate([task('a', { ...usage, ...large, tokensReported: true, totalTokens: 15 })], {
  catalog: { ...catalog, rates: expensive }, plan: { ...plan, pricePico: '1' }
})
assert.equal(combined.reportedCost.pico, '9007199254740995')
assert.equal(combined.estimatedApiEquivalent.pico, '9007199254741047')
assert.equal(combined.boardReturnHundredths, '900719925474104700')

console.log('[6] 账期、币种、账号、归属和向下取整')
for (const pricePico of ['0', '-1', '0.1', '1e2', 'x', '1'.repeat(1000)]) {
  assert.equal(estimate([a], { plan: { ...plan, pricePico } }).boardReturnHundredths, undefined)
}
assert.equal(estimate([a], { plan: { ...plan, currency: 'EUR' } }).boardReturnHundredths, undefined)
assert.equal(estimate([a], { plan: { ...plan, pricePico: '5501' } }).boardReturnHundredths, '0')
assert.equal(estimate([a], { plan: { ...plan, pricePico: '5500' } }).boardReturnHundredths, '1')
assert.equal(estimate([a], {}, 11, 20).boardReturnHundredths, undefined)
assert.equal(estimate([a], {}, 10, 19).boardReturnHundredths, undefined)
for (const mismatch of [undefined, { ...period, accountId: 'fake-b' }, { ...period, since: 9 }, { ...period, until: 21 }]) {
  const attributions = new Map([['a', binding], ['b', { ...binding, period: mismatch }]])
  assert.equal(estimate([a, task('b', usage)], { attributions }).boardReturnHundredths, undefined)
}
for (const extra of [{ startedAt: 9 }, { startedAt: undefined }, { status: 'running' }, { endedAt: undefined }]) {
  assert.equal(estimate([task('a', usage, extra)]).boardReturnHundredths, undefined)
}
assert.equal(estimate([a, task('unbound', usage)]).boardReturnHundredths, undefined)
assert.equal(estimate([a, task('unbound', usage, { endedAt: 21 })]).boardReturnHundredths, '1833')
console.log('Usage pricing smoke passed.')

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(import.meta.dirname, '..')
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-quota-coordination-'))
const managers = []
const start = 1_800_000_000_000
const fixture = (name) => `fixture-${name}`
const codex = (used, plan_type) => Response.json({
  plan_type, rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18_000 } }
})
const glm = (...limits) => Response.json({ data: { limits } })
const limit = (percentage, type = 'TOKENS_LIMIT') => ({ type, percentage })
const balance = (total_balance) => Response.json({ balance_infos: [{ currency: 'CNY', total_balance }] })
const throttle = (header) => new Response(null, { status: 429, headers: header === undefined ? {} : { 'Retry-After': header } })
const unauthenticated = () => new Response(null, { status: 401 })
const view = (accounts, id) => accounts.find(account => account.id === id)
const encrypt = value => `mock:${Buffer.from(value).toString('base64')}`
const decrypt = value => Buffer.from(value.slice(5), 'base64').toString()

let SubscriptionManager
function environment(name, fetchFn) {
  const storageDir = path.join(work, name, 'data')
  const homedir = path.join(work, name, 'home')
  const proxy = path.join(homedir, '.cli-proxy-api')
  fs.mkdirSync(storageDir, { recursive: true })
  fs.mkdirSync(proxy, { recursive: true })
  const storeFile = path.join(storageDir, 'subscription-accounts.json')
  const clock = { now: start }
  const open = () => {
    const manager = new SubscriptionManager({ storageDir, homedir, fetchFn, now: () => clock.now, encrypt, decrypt })
    managers.push(manager)
    return manager
  }
  return { open, storeFile, proxy, clock, readStore: () => JSON.parse(fs.readFileSync(storeFile, 'utf8')) }
}

function token(manager, provider, value) {
  const result = manager.addManualToken({ provider, label: provider, token: value })
  assert.equal(result.ok, true)
  return result.account.id
}

function importOAuth(manager, identity, access_token, refresh_token, expires_at) {
  const result = manager.importFromText(JSON.stringify({ tokens: { account_id: identity, access_token, refresh_token, expires_at } }))
  assert.equal(result.ok, true)
  return result.account.id
}

function observe(manager) {
  const calls = []
  manager.setObserver((alerts, accounts) => calls.push({ alerts, accounts }))
  return calls
}

async function batches() {
  let glmGate = Promise.withResolvers()
  let balanceGate = Promise.withResolvers()
  let glmReads = 0
  let balanceReads = 0
  const env = environment('batches', async (url) => {
    if (String(url).includes('/quota/limit')) {
      glmReads++
      await glmGate.promise
      return glm(limit(97))
    }
    balanceReads++
    await balanceGate.promise
    return balance('0.00')
  })
  const manager = env.open()
  const a = token(manager, 'glm', fixture('a'))
  const b = token(manager, 'deepseek', fixture('b'))
  const pushes = observe(manager)
  const readdir = fs.readdirSync
  let scans = 0
  fs.readdirSync = (name, ...args) => {
    if (name === env.proxy) scans++
    return readdir(name, ...args)
  }
  try {
    const timer = manager.refreshQuota()
    const manual = manager.refreshQuota(a)
    const repeat = manager.refreshQuota()
    await tick()
    assert.deepEqual([glmReads, balanceReads], [1, 1], '不同厂商并行，同代只采一次')
    glmGate.resolve()
    await tick()
    assert.equal(pushes.length, 0, '较快的账户不提前发布')
    balanceGate.resolve()
    const snapshot = await timer
    assert.strictEqual(await manual, snapshot)
    assert.strictEqual(await repeat, snapshot)
    assert.strictEqual(pushes[0].accounts, snapshot)
    assert.deepEqual(pushes.map(push => push.alerts.map(alert => alert.level)), [['tier3']])
    assert.equal(scans, 4, '三次调用各发现一次，只有实际采集批次复核一次')
    assert.equal(view(snapshot, b).quota.quality, 'valid')
    assert.equal(view(snapshot, b).quota.credits.remaining, '¥0.00')

    glmGate = Promise.withResolvers()
    balanceGate = Promise.withResolvers()
    const earlier = manager.refreshQuota(a)
    const mixed = manager.refreshQuota()
    await tick()
    assert.deepEqual([glmReads, balanceReads], [2, 2], '只为重叠批次的新账户补发请求')
    glmGate.resolve()
    const earlierSnapshot = await earlier
    assert.equal(pushes.length, 2)
    assert.strictEqual(pushes[1].accounts, earlierSnapshot)
    balanceGate.resolve()
    const mixedSnapshot = await mixed
    assert.equal(pushes.length, 3)
    assert.equal(pushes[2].alerts.length, 0, '重叠批次沿用告警记账')
    assert.strictEqual(pushes[2].accounts, mixedSnapshot)
  } finally { fs.readdirSync = readdir }
}

async function managedGenerations() {
  const prefix = fixture('same-manual-prefix')
  let held
  let utilization = 96
  const env = environment('managed', async (_url, options) => {
    if (held && options.headers.Authorization.startsWith('Bearer ' + prefix)) return held.promise
    return codex(utilization, 'plus')
  })
  const manager = env.open()
  const id = token(manager, 'codex', prefix + '-a')
  const pushes = observe(manager)
  await manager.refreshQuota(id)
  assert.equal(pushes[0].alerts.length, 1)

  const oldResponse = held = Promise.withResolvers()
  ++env.clock.now
  const old = manager.refreshQuota(id)
  await tick()
  assert.equal(token(manager, 'codex', prefix + '-b'), id, '模拟同 ID 的托管替换')
  assert.equal(view(manager.list(), id).quota, undefined)
  assert.equal(view(manager.list(), id).plan, undefined)
  held = undefined
  ++env.clock.now
  await manager.refreshQuota(id)
  assert.equal(pushes.at(-1).alerts.length, 1, '替换账号重新计算告警')
  const countAfterReplace = pushes.length
  oldResponse.resolve(codex(2, 'old-plan'))
  assert.equal(view(await old, id).plan, 'Plus')
  assert.equal(pushes.length, countAfterReplace)

  const deletedResponse = held = Promise.withResolvers()
  const deleted = manager.refreshQuota(id)
  await tick()
  manager.remove(id)
  assert.equal(view(manager.list(), id), undefined)
  assert.equal(token(manager, 'codex', prefix + '-b'), id, '删除后以完全相同的凭据重加')
  held = undefined
  ++env.clock.now
  await manager.refreshQuota(id)
  const countAfterReAdd = pushes.length
  deletedResponse.reject(new Error('late network failure ' + prefix + '-b'))
  assert.equal(view(await deleted, id).status, 'ok')
  assert.equal(view(manager.list(), id).error, undefined)
  assert.equal(pushes.length, countAfterReAdd)

  utilization = 10
  await manager.refreshQuota(id)
  const tiersResponse = held = Promise.withResolvers()
  const pending = manager.refreshQuota(id)
  await tick()
  manager.setAlertTiers({ tier1: { enabled: true, remainingPercent: 7 }, tier2: { enabled: false, remainingPercent: 4 }, tier3: { enabled: false, remainingPercent: 2 } })
  tiersResponse.resolve(codex(95))
  await pending
  assert.deepEqual(pushes.at(-1).alerts.map(alert => [alert.level, alert.thresholdRemainingPercent]), [['tier1', 7]])
}

async function externalGenerations() {
  let held
  const secrets = [fixture('local-a'), fixture('local-b')]
  const env = environment('external', async (_url, options) => {
    if (held && options.headers.Authorization.endsWith(secrets[0])) return held.promise
    return codex(98, options.headers.Authorization.endsWith(secrets[0]) ? 'plus' : 'free')
  })
  const file = path.join(env.proxy, 'codex.json')
  let revision = 0
  const write = (index) => {
    fs.writeFileSync(file, JSON.stringify({ type: 'codex', account_id: String(index), access_token: secrets[index] }))
    const stamp = (start + (++revision) * 1000) / 1000
    fs.utimesSync(file, stamp, stamp)
  }
  write(0)
  let manager = env.open()
  const id = manager.list()[0].id
  fs.writeFileSync(env.storeFile, JSON.stringify({
    externalSnapshots: { [id]: { status: 'ok', quota: { checkedAt: start, plan: 'old', windows: [] } } },
    alertedTiers: { [id]: { 'codex-5h': ['tier1', 'tier2', 'tier3'] } }
  }))
  manager.dispose()
  manager = env.open()
  const pushes = observe(manager)
  assert.equal(view(manager.list(), id).quota, undefined, '无指纹的旧快照作废')
  const a = view(await manager.refreshQuota(id), id)
  assert.equal(a.source, 'cliproxy')
  assert.equal(a.quota.windows[0].source, 'cliproxy')
  assert.equal(pushes.at(-1).alerts.length, 1, '同路径旧档位一并作废')
  const stored = env.readStore().externalSnapshots[id]
  assert.equal(typeof stored.fingerprint, 'string')
  assert.ok(!JSON.stringify(pushes).includes(stored.fingerprint))
  assert.ok(!secrets.some(secret => fs.readFileSync(env.storeFile, 'utf8').includes(secret)))
  manager.dispose()
  manager = env.open()
  assert.equal(view(manager.list(), id).observedAt, a.observedAt, '未替换的外部凭据可恢复自己的快照')

  const oldResponse = held = Promise.withResolvers()
  const old = manager.refreshQuota(id)
  await tick()
  write(1)
  ++env.clock.now
  assert.equal(view(manager.list(), id).quota, undefined)
  const b = view(await manager.refreshQuota(id), id)
  assert.equal(b.plan, 'free')
  oldResponse.resolve(throttle('3600'))
  const afterLate = view(await old, id)
  assert.equal(afterLate.status, 'ok')
  assert.equal(afterLate.retryAt, undefined)
  assert.equal(afterLate.observedAt, b.observedAt)

  write(0)
  assert.equal(view(manager.list(), id).quota, undefined, '切回原账号也不复活旧快照')
  held = undefined
  await manager.refreshQuota(id)
  const transient = held = Promise.withResolvers()
  const duringRewrite = manager.refreshQuota(id)
  await tick()
  write(1)
  write(0)
  transient.resolve(codex(98, 'superseded'))
  assert.equal(view(await duringRewrite, id).quota, undefined, '未中途列出账户的切回也结束旧代际')

  const dismissedResponse = held = Promise.withResolvers()
  const dismissed = manager.refreshQuota(id)
  await tick()
  manager.remove(id)
  assert.equal(manager.list().length, 0)
  assert.equal(manager.scanLocal().discoveredCount, 1)
  dismissedResponse.resolve(codex(98))
  assert.equal(view(await dismissed, id).quota, undefined, '重扫恢复条目时隔离隐藏前的采集')
}

async function oauthRotation() {
  const access = [fixture('oauth-a'), fixture('oauth-b'), fixture('oauth-c'), fixture('oauth-d')]
  const rotated = fixture('oauth-current')
  const externalNew = fixture('oauth-external-new')
  const initialGrant = fixture('oauth-grant-a')
  const nextGrant = fixture('oauth-grant-b')
  const grantGate = Promise.withResolvers()
  const lateUnauthorized = Promise.withResolvers()
  const usageGate = Promise.withResolvers()
  let grantReads = 0
  let oldBReads = 0
  const env = environment('oauth', async (url, options) => {
    if (String(url).endsWith('/token')) {
      grantReads++
      assert.ok(new URLSearchParams(options.body).get('refresh_token') === initialGrant)
      await grantGate.promise
      return Response.json({ access_token: rotated, refresh_token: nextGrant, expires_in: 3600 })
    }
    if (options.headers.Authorization === `Bearer ${access[1]}`) {
      oldBReads++
      await lateUnauthorized.promise
      return unauthenticated()
    }
    if (options.headers.Authorization === `Bearer ${externalNew}`) return codex(30, 'free')
    assert.ok(options.headers.Authorization === `Bearer ${rotated}`)
    await usageGate.promise
    return codex(10, `${rotated} ${nextGrant}`)
  })
  const manager = env.open()
  const a = importOAuth(manager, 'a', access[0], initialGrant, start + 1000)
  const b = importOAuth(manager, 'b', access[1], initialGrant)
  const spare = importOAuth(manager, 'd', access[3], initialGrant)
  const externalFile = path.join(env.proxy, 'codex-c.json')
  const externalBody = JSON.stringify({ type: 'codex', account_id: 'c', access_token: access[2], refresh_token: initialGrant, expires_at: start + 1000 })
  fs.writeFileSync(externalFile, externalBody)
  const c = manager.list().find(account => account.source === 'cliproxy').id
  const pushes = observe(manager)
  const tasks = [manager.refreshQuota(a), manager.refreshQuota(b), manager.refreshQuota(c)]
  await tick()
  assert.deepEqual([grantReads, oldBReads], [1, 1], '共享凭据串行，其他请求可同时进行')
  grantGate.resolve()
  await tick()
  const spareOnDisk = env.readStore().accounts.find(account => account.id === spare)
  assert.ok(decrypt(spareOnDisk.accessToken) === rotated && decrypt(spareOnDisk.refreshToken) === nextGrant,
    '未参与采集的同凭据托管引用也在读取额度前保存轮换')
  lateUnauthorized.resolve()
  usageGate.resolve()
  await Promise.all(tasks)
  assert.ok([a, b, c].every(id => view(manager.list(), id).status === 'ok'))
  assert.equal(grantReads, 1, '迟到 401 使用已轮换令牌')
  assert.equal(fs.readFileSync(externalFile, 'utf8'), externalBody, '外部凭据文件只读')
  for (const secret of [...access, rotated, initialGrant, nextGrant]) {
    assert.ok(!JSON.stringify(pushes).includes(secret), '反馈与视图不得回显凭据')
    assert.ok(!fs.readFileSync(env.storeFile, 'utf8').includes(secret), '持久化不得写入外部凭据或明文令牌')
  }
  assert.equal(view(await manager.refreshQuota(c), c).status, 'ok')
  assert.equal(grantReads, 1, '未经更新的外部文件继续使用内存中的轮换结果')
  fs.writeFileSync(externalFile, JSON.stringify({ type: 'codex', account_id: 'other', access_token: externalNew, refresh_token: initialGrant }))
  assert.equal(view(await manager.refreshQuota(c), c).quota.windows[0].usedPercent, 30, '同路径新代际先使用自己的访问凭据')
}

async function oauthRateLimitAndReplacement() {
  const grant = fixture('agy-grant')
  let oauthReads = 0
  let quotaReads = 0
  const env = environment('oauth-429', async (url) => {
    const address = String(url)
    if (address.endsWith('/token')) { oauthReads++; return throttle('12') }
    if (address.includes('loadCodeAssist')) return Response.json({})
    quotaReads++
    return unauthenticated()
  })
  const manager = env.open()
  const agy = (email, expires_at) => manager.importFromText(JSON.stringify({
    type: 'antigravity', email, expires_at, access_token: fixture(email), refresh_token: grant
  })).account.id
  const early = agy('early@example.test', start + 1000)
  const reactive = agy('reactive@example.test')
  const accounts = await manager.refreshQuota()
  assert.deepEqual([oauthReads, quotaReads], [1, 1], 'OAuth 429 从预刷新和 401 刷新路径都传播')
  assert.ok([early, reactive].every(id => view(accounts, id).retryAt === start + 12_000 && view(accounts, id).staleReason === 'rate-limited'))
  await manager.refreshQuota(early)
  await manager.refreshQuota(reactive)
  assert.deepEqual([oauthReads, quotaReads], [1, 1])

  const grantGate = Promise.withResolvers()
  let pending = false
  const other = environment('oauth-replaced', async (url, options) => {
    if (String(url).endsWith('/token')) {
      pending = true
      await grantGate.promise
      return Response.json({ access_token: fixture('abandoned-access'), refresh_token: fixture('abandoned-grant') })
    }
    assert.ok(options.headers.Authorization === `Bearer ${fixture('replacement-access')}`)
    return codex(8, 'free')
  })
  const replacing = other.open()
  const id = importOAuth(replacing, 'same', fixture('prior-access'), fixture('prior-grant'), start + 1000)
  const old = replacing.refreshQuota(id)
  await tick()
  assert.equal(pending, true)
  assert.equal(importOAuth(replacing, 'same', fixture('replacement-access'), undefined), id)
  const result = view(await replacing.refreshQuota(id), id)
  grantGate.resolve()
  assert.equal(view(await old, id).quota.observedAt, result.quota.observedAt)
  const saved = other.readStore().accounts[0]
  assert.ok(decrypt(saved.accessToken) === fixture('replacement-access'))
  assert.equal(saved.refreshToken, undefined, '托管替换不继承旧 refresh token')
}

async function endpointCooldowns() {
  const cases = [
    ['seconds', '13', 13_000], ['date', new Date(start + 37_000).toUTCString(), 37_000],
    ['invalid', '-2', 60_000], ['cap', '9999999', 3_600_000]
  ]
  for (const [name, header, delay] of cases) {
    let limited = true
    const hosts = []
    const env = environment(name, async (url) => {
      const host = new URL(url).hostname
      hosts.push(host)
      if (host === 'api.kimi.com') return Response.json({})
      if (host === 'api.kimi.ai') return limited ? throttle(header) : Response.json({ usage: { limit: 50, used: 1 } })
      return glm(limit(10))
    })
    let manager = env.open()
    const id = token(manager, 'kimi', fixture(name))
    token(manager, 'glm', fixture('uncapped'))
    const first = view(await manager.refreshQuota(id), id)
    assert.equal(first.retryAt, start + delay)
    assert.equal(first.quota.retryAt, start + delay)
    assert.equal(first.lastAttemptAt, start)
    assert.equal(first.observedAt, undefined)
    assert.deepEqual(hosts, ['api.kimi.com', 'api.kimi.ai'])

    env.clock.now += delay - 1
    manager.dispose()
    manager = env.open()
    const pushes = observe(manager)
    await manager.refreshQuota(id)
    assert.equal(hosts.length, 2, '冷却期间连备用遍历的首个端点也不调用')
    assert.equal(pushes.length, 0)
    await manager.refreshQuota()
    assert.equal(hosts.length, 3, '其他账户照常刷新')
    limited = false
    ++env.clock.now
    const recovered = view(await manager.refreshQuota(id), id)
    assert.deepEqual(hosts.slice(-2), ['api.kimi.com', 'api.kimi.ai'])
    assert.equal(recovered.status, 'ok')
    assert.equal(recovered.retryAt, undefined)
    assert.equal(recovered.quota.windows[0].observedAt, env.clock.now)
  }

  const calls = []
  const env = environment('agy-tier-429', async (url) => {
    calls.push(String(url))
    return throttle()
  })
  const manager = env.open()
  const id = token(manager, 'antigravity', fixture('agy'))
  const account = view(await manager.refreshQuota(id), id)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('loadCodeAssist'), '套餐端点限流后不遍历模型端点')
  assert.equal(account.retryAt, start + 60_000)
}

async function freshness() {
  const secret = fixture('freshness/secret+=')
  let mode = 'healthy'
  let reads = 0
  const env = environment('freshness', async (url) => {
    if (String(url).includes('/user/balance')) return Response.json({ balance_infos: [], is_available: false })
    reads++
    if (mode === 'error') throw new Error(`request refused ${secret} ${encodeURIComponent(secret)}`)
    if (mode === 'empty') return glm(limit('%'))
    return glm(limit(mode === 'healthy' ? 97 : 0), limit(mode === 'healthy' ? 96 : null, 'TIME_LIMIT'))
  })
  const manager = env.open()
  const id = token(manager, 'glm', secret)
  const balanceId = token(manager, 'deepseek', fixture('no-balance'))
  const pushes = observe(manager)
  const initial = await manager.refreshQuota()
  assert.equal(pushes[0].alerts.length, 2)
  assert.equal(view(initial, balanceId).quota.quality, 'empty', '只有可用性标志没有余额值')

  mode = 'partial'
  env.clock.now += 1000
  const partial = view(await manager.refreshQuota(id), id)
  assert.deepEqual([partial.observedAt, partial.lastAttemptAt, partial.quota.quality], [env.clock.now, env.clock.now, 'partial'])
  assert.deepEqual(partial.quota.windows.map(window => [window.usedPercent, window.observedAt, window.staleReason]), [
    [0, env.clock.now, undefined], [96, start, 'partial']
  ])
  assert.equal(pushes.at(-1).alerts.length, 0)
  assert.equal(partial.quota.windows[1].lastAttemptAt, env.clock.now)

  mode = 'empty'
  env.clock.now += 1000
  const empty = view(await manager.refreshQuota(id), id)
  assert.deepEqual([empty.status, empty.staleReason, empty.observedAt, empty.quota.checkedAt], ['error', 'empty', start + 1000, start + 1000])
  assert.equal(empty.quota.windows[0].usedPercent, 0)
  assert.equal(empty.quota.windows[1].observedAt, start)

  mode = 'error'
  env.clock.now += 1000
  const error = view(await manager.refreshQuota(id), id)
  assert.equal(error.quota.quality, 'unavailable')
  assert.equal(error.quota.windows[0].observedAt, start + 1000)
  assert.equal(error.quota.windows[0].lastAttemptAt, env.clock.now)
  assert.ok(!JSON.stringify(error).includes(secret) && !JSON.stringify(error).includes(encodeURIComponent(secret)))
  assert.ok(!fs.readFileSync(env.storeFile, 'utf8').includes(secret))
  mode = 'healthy'
  env.clock.now -= 2000
  const priorReads = reads
  const rolledBack = view(await manager.refreshQuota(id), id)
  assert.deepEqual(rolledBack, error, '时钟倒退不替换观测或改写失败信息')
  assert.equal(reads, priorReads)
}

try {
  const bundle = path.join(work, 'subscriptions.cjs')
  await build({ entryPoints: [path.join(root, 'src/main/subscriptions.ts')], outfile: bundle, bundle: true, platform: 'node', format: 'cjs', external: ['electron'] })
  ;({ SubscriptionManager } = await import(pathToFileURL(bundle).href))
  await batches()
  await managedGenerations()
  await externalGenerations()
  await oauthRotation()
  await oauthRateLimitAndReplacement()
  await endpointCooldowns()
  await freshness()
  console.log('✓ quota coordination smoke passed')
} finally {
  for (const manager of managers) manager.dispose()
  fs.rmSync(work, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)

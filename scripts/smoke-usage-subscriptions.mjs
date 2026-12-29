// 冒烟：用量修复 + 订阅 OAuth/配额解析器（含 Antigravity 丢窗回归）/三档剩余预警状态机与本地凭证发现端到端回归
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const outdir = path.join(root, 'out', 'smoke-usage-subscriptions')

await build({
  entryPoints: [
    path.join(root, 'src/main/usage.ts'),
    path.join(root, 'src/main/analytics.ts'),
    path.join(root, 'src/main/subscriptions.ts'),
    path.join(root, 'src/main/net-fetch.ts'),
    path.join(root, 'src/main/llm-client.ts'),
    path.join(root, 'src/main/hot/feed.ts'),
    path.join(root, 'src/main/backends/zcode.ts'),
    path.join(root, 'src/main/execution/turn-events.ts'),
    path.join(root, 'src/main/turn-lifecycle.ts'),
    path.join(root, 'src/main/execution/session-turn-router.ts'),
    path.join(root, 'src/main/store.ts')
  ],
  outdir,
  entryNames: 'smoke-[name]',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})

await build({ entryPoints: [path.join(root, 'src/shared/subscriptions.ts')], outfile: path.join(outdir, 'shared.js'), bundle: true, platform: 'node', format: 'cjs' })
const { dangerousQuotaWindows, isValidQuotaThreshold, quotaWindowIsDangerous } = await import(pathToFileURL(path.join(outdir, 'shared.js')).href)
const load = (name) => import(pathToFileURL(path.join(outdir, `smoke-${name}.js`)).href)
const { aggregateUsage } = await load('usage')
const { buildAnalytics } = await load('analytics')
const {
  SubscriptionManager,
  parseClaudeQuota,
  parseCodexQuota,
  parseAntigravityQuota,
  parseKimiQuota,
  parseGlmQuota,
  parseDeepSeekBalance,
  discoverLocalCredentials
} = await load('subscriptions')
const { registerElectronNetFetch, systemFetch } = await load('net-fetch')
const { chatCompletion } = await load('llm-client')
const { fetchManifest } = await load('feed')
const { createZcodeBackend } = await load('zcode')
const { createTurnEvents } = await load('turn-events')
const { TurnLifecycle } = await load('turn-lifecycle')
const { SessionTurnRouter } = await load('session-turn-router')
const { TaskStore } = await load('store')

try {
  console.log('[1] aggregateUsage：Claude 缓存 token 折算 + zcode tokenCount + 混合多回合总计...')
  {
    const claudeEvents = [
      {
        seq: 1, ts: 100, kind: 'usage',
        data: { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400, output_tokens: 300, costUsd: 0.015, durationMs: 0 }
      }
    ]
    const cu = aggregateUsage(claudeEvents)
    assert.equal(cu.inputTokens, 2500)
    assert.equal(cu.outputTokens, 300)
    assert.equal(cu.totalTokens, 2800)

    const zcodeEvents = [{ seq: 1, ts: 200, kind: 'usage', data: { tokenCount: 600, durationMs: 1200 } }]
    const zu = aggregateUsage(zcodeEvents)
    assert.equal(zu.totalTokens, 600)
    assert.equal(zu.inputTokens, 0)

    const mixed = aggregateUsage([...claudeEvents, ...zcodeEvents])
    assert.equal(mixed.totalTokens, 3400)
    console.log('  ✓ aggregateUsage passed')
  }

  console.log('[2] buildAnalytics：Claude/Codex 时长兜底 + 过滤会议容器任务 + __unassigned 中文兜底...')
  {
    const tasks = [
      {
        id: 't1', title: 'Claude task', prompt: 'x', workdir: '', backend: 'claude', status: 'done',
        createdAt: 100, startedAt: 100, endedAt: 5100, eventCount: 1,
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 0, costUsd: 0.004, durationMs: 0, turns: 1 }
      },
      {
        id: 't_container', title: 'Meeting shell', prompt: 'x', workdir: '', backend: 'zcode', status: 'queued',
        meetingId: 'm1', meetingTaskRole: 'container', createdAt: 200, eventCount: 0
      }
    ]
    const summary = buildAnalytics(tasks, [], 50, 10_000)
    assert.equal(summary.totals.runs, 1, '会议容器壳不计入运行次数')
    assert.equal(summary.totals.durationMs, 5000, 'usage.durationMs 为 0 时回退 endedAt - startedAt')
    assert.equal(summary.totals.totalTokens, 150, '旧任务 totalTokens=0 时回退 input+output')
    assert.equal(summary.byAgent[0]?.label, '未指派')
    console.log('  ✓ buildAnalytics passed')
  }

  console.log('[3] zcode + createTurnEvents + BoundedEventBatcher：终态前发 usage 不再被关门丢弃...')
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-usage-zcode-'))
    const store = new TaskStore(tmpDir)
    const task = store.create({ title: 'zcode usage', prompt: 'hi', workdir: tmpDir, backend: 'zcode' })
    const claim = { taskId: task.id, runId: 'run_1', owner: { pid: process.pid, instance: 'test', token: 'tok' } }
    store.update(task.id, { status: 'running', runId: claim.runId, executionOwner: claim.owner, startedAt: Date.now() })

    const life = new TurnLifecycle({ taskId: task.id, initialStatus: 'running' })
    const token = life.begin()
    const router = new SessionTurnRouter()
    const stamp = { id: 'turn_1', taskId: task.id, runId: claim.runId, seq: router.nextSeq() }
    const noop = () => {}
    const makeEvents = createTurnEvents({
      stagePendingEvents: (id, turnId, runId, events, expected, openedAt) => store.stagePendingEvents(id, turnId, runId, events, expected, openedAt),
      appendEvents: (id, events, expected) => store.appendEvents(id, events, expected),
      clearPendingEvents: (id, turnId) => store.clearPendingEvents(id, turnId),
      taskOf: (id) => store.get(id),
      updateIf: (id, expected, patch) => store.updateIf(id, expected, patch),
      lifecycle: () => life,
      isCurrentRun: () => true,
      claimOf: () => claim,
      touchWatchdog: noop,
      sniffDelegates: noop,
      observeToolCall: noop,
      pushEvent: noop,
      pushTask: noop,
      askPermission: async () => ({ decision: 'allow' }),
      isCancelling: () => false,
      isShuttingDown: () => false,
      register: noop,
      revoke: noop,
      forget: noop
    })

    let turnSettled = false
    let settleResolve
    const turnDone = new Promise((resolve) => { settleResolve = resolve })
    const eventsBridge = makeEvents({
      taskId: task.id, router, claim, token, stamp,
      onTurnEnd: () => { turnSettled = true; settleResolve() }
    })
    router.openTurn({
      taskId: task.id,
      seq: stamp.seq,
      stamp,
      generation: token.generation,
      claim,
      token,
      events: eventsBridge
    })

    const origUserProfile = process.env.USERPROFILE
    fs.mkdirSync(path.join(tmpDir, '.zcode', 'cli'), { recursive: true })
    fs.writeFileSync(path.join(tmpDir, '.zcode', 'cli', 'config.json'), JSON.stringify({ model: { main: 'zai/glm-5.3' } }))
    process.env.USERPROFILE = tmpDir
    process.env.FAKE_SCENARIO = 'terminal-new-shape'
    try {
      const zcodeBackend = createZcodeBackend(() => ({
        nodePath: process.execPath,
        zcodePath: path.join(root, 'scripts', 'fixtures', 'fake-zcode-app-server.mjs')
      }))
      const session = await zcodeBackend.start({ prompt: 'hi', workdir: tmpDir, mode: 'yolo', events: eventsBridge, turn: stamp })
      await Promise.race([turnDone, new Promise((_, reject) => setTimeout(() => reject(new Error('zcode turn timeout')), 5000))])
      assert.equal(turnSettled, true)
      await session.close().catch(() => {})
    } finally {
      if (origUserProfile === undefined) delete process.env.USERPROFILE
      else process.env.USERPROFILE = origUserProfile
    }

    const persisted = store.readEvents(task.id)
    store.flush()
    const usageEvents = persisted.filter((e) => e.kind === 'usage')
    assert.ok(usageEvents.length >= 1, `usage 事件必须真正落盘（实际 ${usageEvents.length} 条）`)
    const agg = aggregateUsage(persisted)
    assert.equal(agg?.totalTokens, 42)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    console.log('  ✓ zcode real TurnEvents persistence passed')
  }

  console.log('[4] 订阅配额解析器（Claude / Codex / Antigravity / Kimi）与本地凭证发现脱敏...')
  {
    const now = 1_800_000_000_000
    const cq = parseClaudeQuota({
      five_hour: { utilization: 25, resets_at: new Date(now + 3_600_000).toISOString() },
      seven_day: { utilization: 60, resets_at: new Date(now + 172_800_000).toISOString() },
      extra_usage: { is_enabled: true, monthly_limit: 2000, used_credits: 500, currency: 'USD' }
    }, { account: { email: 'c@example.com' }, organization: { organization_type: 'claude_max_5x' } }, now)
    assert.equal(cq.plan, 'Max 5x')
    assert.equal(cq.windows.length, 2)
    assert.equal(cq.windows[0].usedPercent, 25)
    assert.equal(cq.windows[0].remainingPercent, 75)
    assert.equal(cq.credits?.remaining, '$15.00')

    const xq = parseCodexQuota({
      plan_type: 'plus',
      rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 7200 },
        secondary_window: { used_percent: 45, limit_window_seconds: 604800, reset_after_seconds: 86400 }
      },
      credits: { has_credits: true, unlimited: false, balance: 9.5 }
    }, now)
    assert.equal(xq.plan, 'Plus')
    assert.equal(xq.windows.length, 2)
    assert.equal(xq.windows[0].label, '5 小时限额')
    assert.equal(xq.credits?.remaining, '$9.50')

    const aq = parseAntigravityQuota({
      groups: [{ displayName: 'Claude / Gemini', buckets: [{ bucketId: 'b1', window: '5h', remainingFraction: 0.72, resetTime: new Date(now + 1800_000).toISOString() }] }]
    }, { paidTier: { id: 'g1-ultra-tier', name: 'Ultra' } }, now)
    assert.equal(aq.plan, 'AI Ultra')
    assert.equal(aq.windows[0].remainingPercent, 72)
    assert.equal(aq.windows[0].usedPercent, 28)

    const kq = parseKimiQuota({
      limits: [{ window: { duration: 5, timeUnit: 'TIME_UNIT_HOUR' }, detail: { limit: 100, used: 30, reset_in: 3600 } }]
    }, now)
    assert.equal(kq.windows[0].usedPercent, 30)
    assert.equal(kq.windows[0].used, 30)
    assert.equal(kq.windows[0].limit, 100)

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-sub-home-'))
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-sub-store-'))
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true })
    fs.mkdirSync(path.join(home, '.cli-proxy-api'), { recursive: true })
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'secret-claude-tok', refreshToken: 'secret-ref', expiresAt: now + 3_600_000, subscriptionType: 'max' }
    }))
    fs.writeFileSync(path.join(home, '.cli-proxy-api', 'kimi-user.json'), JSON.stringify({
      type: 'kimi', email: 'k@example.com', access_token: 'secret-kimi-tok'
    }))

    const found = discoverLocalCredentials(home)
    assert.equal(found.length, 2)
    const mgr = new SubscriptionManager({
      storageDir: storeDir,
      homedir: home,
      now: () => now,
      fetchFn: async (url) => {
        const u = String(url)
        if (u.includes('anthropic.com/api/oauth/usage')) {
          return new Response(JSON.stringify({ five_hour: { utilization: 10, resets_at: new Date(now + 3_600_000).toISOString() } }), { status: 200 })
        }
        return new Response(JSON.stringify({ limits: [{ detail: { limit: 50, used: 5 } }] }), { status: 200 })
      }
    })
    const views = await mgr.refreshQuota()
    assert.equal(views.length, 2)
    const serialized = JSON.stringify(views)
    assert.ok(!serialized.includes('secret-claude-tok'), '视图不得泄露 accessToken 原文')
    assert.ok(!serialized.includes('secret-kimi-tok'), '视图不得泄露 CLIProxyAPI token 原文')
    assert.ok(views.every((v) => v.status === 'ok' && v.quota?.windows.length === 1))

    mgr.dispose()
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(storeDir, { recursive: true, force: true })
    console.log('  ✓ quota parsers & local discovery passed')
  }

  console.log('[5] GLM 区域、三档剩余预警状态机、危险线持久化与 OAuth Google 注入验证...')
  {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-glm-home-'))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-glm-store-'))
    const key = 'test-glm-key-never-output'
    let used = 80
    let rejectQuotaOnce = false
    let failGlm = false
    // GLM 鉴权失败不走 HTTP 状态码：200 + success:false（code 1001），msg 可能回显所呈现的 Key
    let denyGlm = false
    const calls = []
    const fetchFn = async (url, options = {}) => {
      const u = String(url); calls.push({ url: u, options })
      if (u.includes('/quota/limit') && failGlm) return new Response('', { status: 403 })
      if (u.includes('/quota/limit') && denyGlm) return Response.json({ code: 1001, msg: `invalid token ${options.headers.Authorization}`, success: false })
      // 响应体照 Z.ai 官方 usage 插件 / cc-switch 脚本的真实结构（个人版：5 小时 Token 额度 + 每月 MCP 调用）
      if (u.includes('/quota/limit')) return Response.json({ code: 200, msg: '', success: true, data: { level: 'pro', limits: [
        { type: 'TOKENS_LIMIT', percentage: used, nextResetTime: 1800000000000 },
        { type: 'TIME_LIMIT', percentage: 20, nextResetTime: 1800000000000, currentValue: 123, usage: 1000, usageDetails: [{ name: 'web_search', usage: 5678 }] }
      ] } })
      if (u.includes('oauth2.googleapis.com/token')) return Response.json({ access_token: 'test-oauth-access', refresh_token: 'test-oauth-refresh', expires_in: 3600 })
      if (u.includes('oauth2/v2/userinfo')) return Response.json({ email: 'test@example.com' })
      if (u.includes('loadCodeAssist')) return Response.json({ cloudaicompanionProject: 'project-123', paidTier: { id: 'g1-pro-tier' } })
      if (u.includes('retrieveUserQuotaSummary')) { if (rejectQuotaOnce) { rejectQuotaOnce = false; return new Response('', { status: 401 }) } return Response.json({ groups: [] }) }
      throw new Error('unexpected URL')
    }
    try {
      const quota = parseGlmQuota({ data: { level: 'pro', limits: [ { type: 'TOKENS_LIMIT', percentage: 80, nextResetTime: 1800000000000 }, { type: 'CREDIT_LIMIT', percentage: 100 }, { type: 'TEAM_LIMIT' } ] } })
      assert.equal(quota.windows.length, 1); assert.equal(quota.windows[0].usedPercent, 80); assert.equal(quota.plan, 'pro')
      assert.equal(quota.windows[0].id, 'glm-TOKENS_LIMIT'); assert.equal(quota.windows[0].resetAt, 1800000000000)
      assert.equal(parseGlmQuota(null).windows.length, 0)
      // TIME_LIMIT = 每月 MCP 调用：currentValue 已用、usage 总量；usageDetails 是工具明细，不当模型用量展示
      const mcp = parseGlmQuota({ data: { limits: [{ type: 'TIME_LIMIT', percentage: 50, currentValue: 100, usage: 200, usageDetails: [{ name: 'web_search', usage: 4 }] }] } })
      assert.deepEqual([mcp.windows[0].label, mcp.windows[0].used, mcp.windows[0].limit, mcp.windows[0].usedPercent], ['MCP 调用 · 每月', 100, 200, 50])
      assert.equal('modelUsage' in mcp, false)
      // 同类型多条时 id 以序号区分，且跨次刷新稳定（危险线去重按 id 记账）
      const twice = parseGlmQuota({ data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 10 }, { type: 'TOKENS_LIMIT', percentage: 20 }, { type: 'TIME_LIMIT', percentage: 10 }] } }).windows
      assert.deepEqual(twice.map((w) => w.id), ['glm-TOKENS_LIMIT', 'glm-TOKENS_LIMIT-1', 'glm-TIME_LIMIT'])
      assert.equal(isValidQuotaThreshold(50), true); assert.equal(isValidQuotaThreshold(100), true)
      assert.equal(isValidQuotaThreshold(49), false); assert.equal(isValidQuotaThreshold(80.5), false)
      assert.equal(quotaWindowIsDangerous(quota.windows[0], 80), true)
      assert.equal(dangerousQuotaWindows(quota, 81).length, 0)
      const mgr = new SubscriptionManager({ storageDir: dir, homedir: home, fetchFn, encrypt: (v) => `encrypted:${Buffer.from(v).toString('base64')}`, decrypt: (v) => Buffer.from(v.slice(10), 'base64').toString() })
      const events = []; mgr.setObserver((alerts) => events.push(...alerts))
      // 三档预警默认配置（50/25/5 全开）+ 非法配置校验（非递增 / 越界 0、100 / 非整数）+ getAlertTiers 深拷贝
      assert.deepEqual(mgr.getAlertTiers(), { tier1: { enabled: true, remainingPercent: 50 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 5 } })
      assert.throws(() => mgr.setAlertTiers({ tier1: { enabled: true, remainingPercent: 25 }, tier2: { enabled: true, remainingPercent: 50 }, tier3: { enabled: true, remainingPercent: 5 } }), /预警档位必须为 1–99 的严格递减整数/)
      assert.throws(() => mgr.setAlertTiers({ tier1: { enabled: true, remainingPercent: 100 }, tier2: { enabled: true, remainingPercent: 50 }, tier3: { enabled: true, remainingPercent: 5 } }))
      assert.throws(() => mgr.setAlertTiers({ tier1: { enabled: true, remainingPercent: 50 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 0 } }))
      assert.throws(() => mgr.setAlertTiers({ tier1: { enabled: true, remainingPercent: 50.5 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 5 } }))
      const tiersSnapshot = mgr.getAlertTiers()
      tiersSnapshot.tier2.remainingPercent = 1
      assert.equal(mgr.getAlertTiers().tier2.remainingPercent, 25, 'getAlertTiers 返回深拷贝，外部改写不回灌')
      mgr.setQuotaThreshold(80); assert.throws(() => mgr.setQuotaThreshold(49)); assert.throws(() => mgr.setQuotaThreshold(101))
      const cn = mgr.addManualToken({ provider: 'glm', label: '国内', token: key, region: 'cn' }).account
      const intl = mgr.addManualToken({ provider: 'glm', label: '国际', token: key + '-intl', region: 'intl' }).account
      await mgr.refreshQuota(cn.id); await mgr.refreshQuota(cn.id)
      assert.equal(events.length, 1); assert.equal(events[0].window.usedPercent, 80)
      // 三档状态机：剩余 20% 同时跨越 tier1+tier2 → 只发 1 条最严重的 tier2
      assert.equal(events[0].level, 'tier2'); assert.equal(events[0].thresholdRemainingPercent, 25)
      await mgr.refreshQuota(intl.id)
      assert.ok(calls.some((c) => c.url.startsWith('https://open.bigmodel.cn/')))
      assert.ok(calls.some((c) => c.url.startsWith('https://api.z.ai/')))
      assert.ok(calls.filter((c) => c.url.includes('/quota/limit')).every((c) => c.url.endsWith('/api/monitor/usage/quota/limit')))
      // 该接口的 Key 是裸串直接放 Authorization（不带 Bearer）——与官方 usage 插件、cc-switch 脚本同写法
      const quotaCalls = calls.filter((c) => c.url.includes('/quota/limit'))
      assert.deepEqual(quotaCalls.map((c) => c.options.headers.Authorization), [key, key, key + '-intl'])
      assert.ok(quotaCalls.every((c) => c.options.headers['Accept-Language'] === 'en-US,en'))
      assert.equal(JSON.stringify(mgr.list()).includes(key), false)
      failGlm = true; const denied = await mgr.refreshQuota(cn.id); failGlm = false
      assert.match(denied.find((account) => account.id === cn.id).error, /Key 无效或没有 Coding Plan 权限/)
      assert.equal(JSON.stringify(denied).includes(key), false)
      denyGlm = true; const softDenied = await mgr.refreshQuota(intl.id); denyGlm = false
      const softDeniedAccount = softDenied.find((account) => account.id === intl.id)
      assert.match(softDeniedAccount.error, /Key 无效或没有 Coding Plan 权限：invalid token/)
      assert.equal(softDeniedAccount.status, 'error')
      assert.equal(JSON.stringify(softDenied).includes(key), false)
      const disk = fs.readFileSync(path.join(dir, 'subscription-accounts.json'), 'utf8')
      assert.equal(disk.includes(key), false)
      mgr.setQuotaThreshold(86)
      mgr.dispose()
      const restored = new SubscriptionManager({ storageDir: dir, homedir: home, fetchFn, encrypt: (v) => `encrypted:${Buffer.from(v).toString('base64')}`, decrypt: (v) => Buffer.from(v.slice(10), 'base64').toString() })
      assert.equal(restored.getQuotaThreshold(), 86)
      restored.setQuotaThreshold(80)
      const next = []; restored.setObserver((alerts) => next.push(...alerts)); await restored.refreshQuota(cn.id)
      assert.equal(next.length, 0)
      // 去重态跨重启保留：tier1/tier2 已记账不补发，跌到剩余 4% 才再发最严重的 tier3
      used = 96; await restored.refreshQuota(cn.id)
      assert.equal(next.length, 1); assert.equal(next[0].level, 'tier3'); assert.equal(next[0].thresholdRemainingPercent, 5)
      const session = await restored.startOAuth('antigravity')
      const auth = new URL(session.authUrl)
      assert.equal(auth.hostname, 'accounts.google.com'); assert.equal(auth.searchParams.get('code_challenge_method'), 'S256')
      assert.ok(auth.searchParams.get('scope').includes('https://www.googleapis.com/auth/aicode'))
      assert.equal(auth.searchParams.get('access_type'), 'offline')
      assert.equal(new URL(auth.searchParams.get('redirect_uri')).port, '51121'); assert.equal(new URL(auth.searchParams.get('redirect_uri')).pathname, '/oauth-callback')
      const state = auth.searchParams.get('state')
      const invalid = await restored.submitOAuthCallback(session.sessionId, 'http://localhost:51121/auth/callback?code=x&state=wrong')
      assert.equal(invalid.ok, false)
      let result
      if (session.mode === 'loopback') {
        const rejected = await fetch('http://127.0.0.1:51121/oauth-callback?code=x&state=wrong')
        assert.equal(rejected.status, 400)
        const rejectedError = await fetch('http://127.0.0.1:51121/oauth-callback?error=denied&state=wrong')
        assert.equal(rejectedError.status, 400); assert.equal(restored.oauthStatus(session.sessionId).status, 'pending')
        const accepted = await fetch(`http://127.0.0.1:51121/oauth-callback?code=test-code&state=${state}`)
        assert.equal(accepted.status, 200)
        for (let i = 0; i < 100 && restored.oauthStatus(session.sessionId).status === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 10))
        const status = restored.oauthStatus(session.sessionId)
        assert.equal(status.status, 'completed'); result = { ok: true, account: status.account }
      } else result = await restored.submitOAuthCallback(session.sessionId, `http://localhost:51121/oauth-callback?code=test-code&state=${state}`)
      assert.equal(result.ok, true); assert.equal(result.account.email, 'test@example.com')
      const tokenCall = calls.find((c) => c.url.includes('oauth2.googleapis.com/token'))
      const form = new URLSearchParams(tokenCall.options.body)
      assert.equal(form.get('grant_type'), 'authorization_code'); assert.ok(form.get('code_verifier'))
      assert.ok(calls.some((c) => c.url.includes('retrieveUserQuotaSummary') && JSON.parse(c.options.body).project === 'project-123'))
      assert.equal(JSON.stringify(result).includes('test-oauth-access'), false)
      rejectQuotaOnce = true; await restored.refreshQuota(result.account.id)
      assert.ok(calls.some((c) => c.url.includes('oauth2.googleapis.com/token') && new URLSearchParams(c.options.body).get('grant_type') === 'refresh_token'))
      if (session.mode === 'loopback') {
        const occupied = http.createServer()
        await new Promise((resolve, reject) => occupied.once('error', reject).listen(51121, '127.0.0.1', resolve))
        try {
          const fallback = await restored.startOAuth('antigravity')
          assert.equal(fallback.mode, 'manual-code')
          const fallbackState = new URL(fallback.authUrl).searchParams.get('state')
          assert.equal((await restored.submitOAuthCallback(fallback.sessionId, `http://localhost:51121/oauth-callback?code=another&state=${fallbackState}`)).ok, true)
          assert.equal(restored.list().filter((account) => account.provider === 'antigravity').length, 1)
        } finally { await new Promise((resolve) => occupied.close(resolve)) }
      }
      restored.dispose()
    } finally { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }) }
    console.log('  ✓ GLM regions, alert persistence and Google OAuth passed')

    console.log('  ---- 三档剩余预警状态机（阶梯触发 / 跨档合并 / re-arm / 单档开关 / 持久化） ----')
    {
      const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-tier-home-'))
      const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-tier-store-'))
      let utilization = 40 // five_hour 剩余 = 100 - utilization
      const tierFetch = async (url) => {
        const u = String(url)
        if (u.includes('anthropic.com/api/oauth/usage')) {
          return new Response(JSON.stringify({ five_hour: { utilization, resets_at: new Date(1_800_000_000_000 + 3_600_000).toISOString() } }), { status: 200 })
        }
        if (u.includes('api/oauth/profile')) return new Response(JSON.stringify({ account: { email: 'tier@example.com' } }), { status: 200 })
        throw new Error(`unexpected URL ${u}`)
      }
      const persistPath = path.join(dir2, 'subscription-accounts.json')
      try {
        const mgr = new SubscriptionManager({ storageDir: dir2, homedir: home2, now: () => 1_800_000_000_000, fetchFn: tierFetch })
        const acc = mgr.addManualToken({ provider: 'claude', label: 'Claude 预警', token: 'tier-state-machine-token' }).account
        const fired = []
        mgr.setObserver((alerts) => fired.push(...alerts))

        // 阶梯触发：剩余 60 不报 → 45 触发 tier1(50) → 40 去重不报 → 20 触发 tier2(25) → 4 触发 tier3(5)
        utilization = 40 // 剩余 60 > 50：不报
        await mgr.refreshQuota(acc.id); assert.equal(fired.length, 0)
        utilization = 55 // 剩余 45 ≤ 50：触发 tier1
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 1); assert.equal(fired[0].level, 'tier1'); assert.equal(fired[0].thresholdRemainingPercent, 50)
        utilization = 60 // 剩余 40 仍在 50 以内：去重不报
        await mgr.refreshQuota(acc.id); assert.equal(fired.length, 1)
        utilization = 80 // 剩余 20 ≤ 25：触发 tier2
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 2); assert.equal(fired[1].level, 'tier2'); assert.equal(fired[1].thresholdRemainingPercent, 25)
        utilization = 96 // 剩余 4 ≤ 5：触发 tier3
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 3); assert.equal(fired[2].level, 'tier3'); assert.equal(fired[2].thresholdRemainingPercent, 5)

        // 跨档合并：新账号一次从剩余 80 直跌 15，只发 1 条 tier2（不连发 tier1+tier2），再刷 12 不补发 tier1
        const acc2 = mgr.addManualToken({ provider: 'claude', label: 'Claude 合并', token: 'tier-merge-token' }).account
        utilization = 20 // 剩余 80：不报
        await mgr.refreshQuota(acc2.id); assert.equal(fired.length, 3)
        utilization = 85 // 剩余 15：同时跨越 tier1+tier2 → 只发最严重的 tier2
        await mgr.refreshQuota(acc2.id)
        assert.equal(fired.length, 4); assert.equal(fired[3].level, 'tier2'); assert.equal(fired[3].thresholdRemainingPercent, 25)
        utilization = 88 // 剩余 12：tier1 已随 tier2 一并记账 → 不补发
        await mgr.refreshQuota(acc2.id); assert.equal(fired.length, 4)

        // 配额重置重新武装（re-arm）：恢复 100% 释放全部档位，再跌 45% 重新触发 tier1
        utilization = 0 // 剩余 100
        await mgr.refreshQuota(acc.id)
        utilization = 55 // 剩余 45
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 5); assert.equal(fired[4].level, 'tier1'); assert.equal(fired[4].thresholdRemainingPercent, 50)

        // 单档开关：tier1.enabled=false 时剩余 45% 不发通知
        utilization = 0
        await mgr.refreshQuota(acc.id)
        const disabled = mgr.getAlertTiers()
        disabled.tier1.enabled = false
        const applied = mgr.setAlertTiers(disabled)
        assert.equal(applied.tier1.enabled, false, 'setAlertTiers 返回最新配置')
        utilization = 55 // 剩余 45：tier1 已停用 → 不发
        await mgr.refreshQuota(acc.id); assert.equal(fired.length, 5)

        // setAlertTiers 的 re-arm：阈值收紧到当前剩余量(10%)之上全部失效 → 旧档位记账清空
        utilization = 90 // 剩余 10：tier1 停用不命中，tier2 命中 → 发 tier2
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 6); assert.equal(fired[5].level, 'tier2')
        mgr.setAlertTiers({ tier1: { enabled: true, remainingPercent: 8 }, tier2: { enabled: true, remainingPercent: 5 }, tier3: { enabled: true, remainingPercent: 3 } })
        const raisedTiers = { tier1: { enabled: true, remainingPercent: 8 }, tier2: { enabled: true, remainingPercent: 5 }, tier3: { enabled: true, remainingPercent: 3 } }
        const diskState = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
        assert.deepEqual(diskState.alertTiers, raisedTiers, 'alertTiers 持久化')
        assert.equal(diskState.alertedTiers[acc.id], undefined, 're-arm：剩余量高于全部新阈值 → 旧档位记账清空')
        utilization = 93 // 剩余 7 ≤ 8：按新阈值重新触发 tier1
        await mgr.refreshQuota(acc.id)
        assert.equal(fired.length, 7); assert.equal(fired[6].level, 'tier1'); assert.equal(fired[6].thresholdRemainingPercent, 8)

        // 持久化：重启 SubscriptionManager 后 alertTiers 与 alertedTiers 去重态完整保留
        mgr.dispose()
        const revived = new SubscriptionManager({ storageDir: dir2, homedir: home2, now: () => 1_800_000_000_000, fetchFn: tierFetch })
        assert.deepEqual(revived.getAlertTiers(), raisedTiers)
        const revivedFired = []
        revived.setObserver((alerts) => revivedFired.push(...alerts))
        await revived.refreshQuota(acc.id) // 剩余 7：tier1 已记账 → 不重发
        assert.equal(revivedFired.length, 0)
        utilization = 97 // 剩余 3：tier2/tier3 新跨越 → 只发最严重的 tier3
        await revived.refreshQuota(acc.id)
        assert.equal(revivedFired.length, 1); assert.equal(revivedFired[0].level, 'tier3'); assert.equal(revivedFired[0].thresholdRemainingPercent, 3)
        // remove 同步清理：移除账号后持久化文件里的 alertedTiers[acc.id] 一并清空（同 ID 重新添加后能正常触发）
        const beforeRemove = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
        assert.ok(beforeRemove.alertedTiers[acc.id], '移除前 alertedTiers[acc.id] 已有记账')
        revived.remove(acc.id)
        const afterRemove = JSON.parse(fs.readFileSync(persistPath, 'utf8'))
        assert.equal(afterRemove.alertedTiers[acc.id], undefined, 'remove 同步清理预警去重记账')
        revived.dispose()

        // 旧文件兜底：缺 alertTiers/alertedTiers 字段 → 默认三档 + 空记账；加载时清洗非法档位值
        const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-tier-legacy-'))
        try {
          fs.writeFileSync(path.join(legacyDir, 'subscription-accounts.json'), JSON.stringify({
            accounts: [], quotaThreshold: 80, alertedWindows: {}, dismissedExternalIds: [], externalSnapshots: {},
            alertTiers: { tier1: { enabled: true, remainingPercent: 50 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 5 } },
            alertedTiers: { sub_legacy: { 'win-a': ['tier1', 'tier9', 'bogus'], 'win-b': ['nope'] } }
          }))
          const legacy = new SubscriptionManager({ storageDir: legacyDir, homedir: home2, now: () => 1_800_000_000_000, fetchFn: tierFetch })
          assert.deepEqual(legacy.getAlertTiers(), { tier1: { enabled: true, remainingPercent: 50 }, tier2: { enabled: true, remainingPercent: 25 }, tier3: { enabled: true, remainingPercent: 5 } })
          legacy.setQuotaThreshold(legacy.getQuotaThreshold()) // 触发一次 saveState → 落盘清洗后的记账
          const legacyDisk = JSON.parse(fs.readFileSync(path.join(legacyDir, 'subscription-accounts.json'), 'utf8'))
          assert.deepEqual(legacyDisk.alertedTiers, { sub_legacy: { 'win-a': ['tier1'] } }, '非法档位值与空数组在加载时被清洗')
          legacy.dispose()
        } finally { fs.rmSync(legacyDir, { recursive: true, force: true }) }
      } finally {
        fs.rmSync(home2, { recursive: true, force: true })
        fs.rmSync(dir2, { recursive: true, force: true })
      }
    }
  }

  console.log('[6] DeepSeek 余额：解析、Bearer 查询、预设探测与错误脱敏...')
  {
    const now = 1_800_000_000_000
    const cny = parseDeepSeekBalance({ is_available: true, balance_infos: [
      { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }
    ] }, now)
    assert.equal(cny.plan, '按量付费')
    assert.equal(cny.windows.length, 0)
    assert.equal(cny.credits?.label, '账户余额')
    assert.equal(cny.credits?.remaining, '¥110.00')
    assert.equal(cny.credits?.detail, '充值 ¥100.00 · 赠金 ¥10.00')
    const usd = parseDeepSeekBalance({ is_available: true, balance_infos: [
      { currency: 'USD', total_balance: '5', granted_balance: '0', topped_up_balance: '5' }
    ] }, now)
    assert.equal(usd.credits?.remaining, '$5.00')
    assert.equal(usd.credits?.detail, '充值 $5.00 · 赠金 $0.00')
    const low = parseDeepSeekBalance({ is_available: false, balance_infos: [
      { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }
    ] }, now)
    assert.match(low.credits?.detail, /余额不足，API 调用将被拒绝/)
    assert.equal(parseDeepSeekBalance(null).credits, undefined)

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ds-home-'))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ds-store-'))
    const key = 'sk-test-deepseek-never-output'
    const calls = []
    let mode = 'ok'
    const fetchFn = async (url, options = {}) => {
      const u = String(url); calls.push({ url: u, options })
      if (u === 'https://api.deepseek.com/user/balance') {
        if (mode === 'bad') return new Response('', { status: 401 })
        if (mode === 'garbage') return Response.json({ foo: 1 })
        if (mode === 'low') return Response.json({ is_available: false, balance_infos: [
          { currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }
        ] })
        return Response.json({ is_available: true, balance_infos: [
          { currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }
        ] })
      }
      if (u === 'https://api.deepseek.com/v1/models') return Response.json({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] })
      throw new Error(`unexpected URL ${u}`)
    }
    const encrypt = (v) => `encrypted:${Buffer.from(v).toString('base64')}`
    const decrypt = (v) => Buffer.from(v.slice(10), 'base64').toString()
    try {
      const mgr = new SubscriptionManager({ storageDir: dir, homedir: home, now: () => now, fetchFn, encrypt, decrypt })
      const added = mgr.addManualToken({ provider: 'deepseek', label: 'DeepSeek 余额', token: key })
      assert.equal(added.ok, true)
      assert.equal(added.account.provider, 'deepseek')
      let views = await mgr.refreshQuota(added.account.id)
      assert.equal(views[0].status, 'ok')
      assert.equal(views[0].quota?.credits?.remaining, '¥110.00')
      const balanceCall = calls.find((c) => c.url === 'https://api.deepseek.com/user/balance')
      assert.equal(balanceCall.options.headers.Authorization, `Bearer ${key}`)
      assert.equal(JSON.stringify(views).includes(key), false)

      // 预设探测：DeepSeek 官方端点额外返回余额（与 OpenRouter 同一展示位）
      const probe = await mgr.probePreset({ id: 'pst_ds', name: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', apiKey: key, createdAt: now })
      assert.equal(probe.ok, true)
      assert.equal(probe.modelCount, 2)
      assert.equal(probe.balance, '余额 ¥110.00（充值 ¥100.00 · 赠金 ¥10.00）')

      mode = 'bad'; views = await mgr.refreshQuota(added.account.id); mode = 'ok'
      assert.equal(views[0].status, 'expired')
      assert.match(views[0].error, /API Key 无效或已失效/)
      assert.equal(JSON.stringify(views).includes(key), false)

      mode = 'garbage'; views = await mgr.refreshQuota(added.account.id); mode = 'ok'
      assert.match(views[0].error, /余额响应无效/)

      mode = 'low'; views = await mgr.refreshQuota(added.account.id); mode = 'ok'
      assert.equal(views[0].status, 'ok')
      assert.match(views[0].quota?.credits?.detail, /余额不足/)

      assert.equal(fs.readFileSync(path.join(dir, 'subscription-accounts.json'), 'utf8').includes(key), false)
      mgr.dispose()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
    console.log('  ✓ DeepSeek balance parsing, fetch and preset probe passed')
  }

  console.log('[7] systemFetch 系统代理路由 + OAuth loopback 真实成败回调与单飞保护...')
  {
    const netCalls = []
    const fakeNetFetch = async (input, init = {}) => {
      netCalls.push({ input, init })
      const u = String(input)
      if (u === 'https://example.test/ping') return Response.json({ ok: true })
      if (u === 'https://api.deepseek.com/user/balance') {
        return Response.json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] })
      }
      if (u.endsWith('/chat/completions')) {
        return Response.json({ choices: [{ message: { content: 'pong' } }] })
      }
      if (u.endsWith('/hot/manifest.json')) {
        return Response.json({ payload: { version: '0.36.0' }, signature: 'sig' })
      }
      throw new Error(`unexpected net.fetch URL: ${u}`)
    }
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-netfetch-home-'))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-netfetch-store-'))
    registerElectronNetFetch(fakeNetFetch)
    try {
      // 1. URL 实例会被归一化为字符串并附带 bypassCustomProtocolHandlers: true
      const pingRes = await systemFetch(new URL('https://example.test/ping'))
      assert.equal(pingRes.ok, true)
      assert.equal(typeof netCalls[0].input, 'string')
      assert.equal(netCalls[0].input, 'https://example.test/ping')
      assert.equal(netCalls[0].init.bypassCustomProtocolHandlers, true)

      // 2. SubscriptionManager 缺省 fetchFn 自动走 systemFetch → Electron net.fetch
      const mgr = new SubscriptionManager({ storageDir: dir, homedir: home })
      const added = mgr.addManualToken({ provider: 'deepseek', label: 'DS', token: 'sk-netfetch-test' })
      const views = await mgr.refreshQuota(added.account.id)
      assert.equal(views[0].status, 'ok')
      assert.equal(views[0].quota?.credits?.remaining, '¥88.00')
      mgr.dispose()

      // 3. llm-client.chatCompletion 走 systemFetch → Electron net.fetch
      const reply = await chatCompletion(
        { id: 'p1', name: 'Test', baseURL: 'https://api.example.test/v1', apiKey: 'k', protocol: 'openai', createdAt: 0 },
        [{ role: 'user', content: 'hi' }]
      )
      assert.equal(reply, 'pong')

      // 4. hot/feed.fetchManifest 走 systemFetch → Electron net.fetch
      const manifest = await fetchManifest('https://feed.example.test', 'hot')
      assert.equal(manifest.payload.version, '0.36.0')
      assert.equal(netCalls.length, 4, '4 个主进程外网调用点全部命中注册的 Electron net.fetch')
      assert.ok(netCalls.every((c) => c.init.bypassCustomProtocolHandlers === true))

      // 5. 注销后回退到动态 globalThis.fetch（兼容 smoke mock）
      registerElectronNetFetch(null)
      const origGlobalFetch = globalThis.fetch
      let fallbackHit = false
      globalThis.fetch = async (u) => {
        fallbackHit = String(u) === 'https://fallback.test/'
        return Response.json({ fallback: true })
      }
      try {
        const fbRes = await systemFetch('https://fallback.test/')
        assert.equal(fbRes.ok, true)
        assert.equal(fallbackHit, true, '注销 Electron 后端后动态回退到 globalThis.fetch')
      } finally {
        globalThis.fetch = origGlobalFetch
      }

      // 6. OAuth loopback 换取失败时回调页返回 502 + 转义后错误（不假报「授权成功」、不泄露 code）
      const failDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-oauth-fail-'))
      try {
        const secretCode = 'secret-oauth-code-999'
        const failMgr = new SubscriptionManager({
          storageDir: failDir,
          homedir: home,
          fetchFn: async (u) => {
            if (String(u).includes('oauth2.googleapis.com/token')) {
              return Response.json({ error: 'invalid_grant', error_description: `<script>alert(1)</script> bad ${secretCode}` }, { status: 400 })
            }
            throw new Error(`unexpected ${u}`)
          }
        })
        const s = await failMgr.startOAuth('antigravity')
        if (s.mode === 'loopback') {
          const st = new URL(s.authUrl).searchParams.get('state')
          const cbRes = await fetch(`http://127.0.0.1:51121/oauth-callback?code=${secretCode}&state=${st}`)
          const html = await cbRes.text()
          assert.equal(cbRes.status, 502, '换取凭证失败时回调页应返回 502 而非假 200')
          assert.ok(html.includes('授权未完成'), '回调页应明确提示授权未完成')
          assert.ok(!html.includes('授权成功'), '换取失败不得显示授权成功')
          assert.ok(!html.includes('<script>'), '错误文本必须 HTML 转义')
          assert.ok(html.includes('&lt;script&gt;'), '转义后的错误说明可见')
          assert.ok(!html.includes(secretCode), '回调页不得泄露 authorization_code 原文')
          const status = failMgr.oauthStatus(s.sessionId)
          assert.equal(status.status, 'failed')
          assert.ok(!String(status.error).includes(secretCode), 'session.error 不得泄露 code 原文')
        }
        failMgr.dispose()
      } finally {
        fs.rmSync(failDir, { recursive: true, force: true })
      }

      // 7. OAuth loopback 并发重复回调单飞保护：token 端点只发一次，且返回 200 时状态已 completed
      const dedupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-oauth-dedup-'))
      try {
        let tokenExchangeCount = 0
        const dedupMgr = new SubscriptionManager({
          storageDir: dedupDir,
          homedir: home,
          fetchFn: async (u) => {
            const url = String(u)
            if (url.includes('oauth2.googleapis.com/token')) {
              tokenExchangeCount++
              await new Promise((resolve) => setTimeout(resolve, 60))
              return Response.json({ access_token: 'dedup-access', refresh_token: 'dedup-refresh', expires_in: 3600 })
            }
            if (url.includes('oauth2/v2/userinfo')) return Response.json({ email: 'dedup@example.com' })
            if (url.includes('loadCodeAssist')) return Response.json({ cloudaicompanionProject: 'proj-dedup' })
            if (url.includes('retrieveUserQuotaSummary')) return Response.json({ groups: [] })
            throw new Error(`unexpected ${url}`)
          }
        })
        const s = await dedupMgr.startOAuth('antigravity')
        if (s.mode === 'loopback') {
          const st = new URL(s.authUrl).searchParams.get('state')
          const cbUrl = `http://127.0.0.1:51121/oauth-callback?code=once-code&state=${st}`
          const [r1, r2] = await Promise.all([fetch(cbUrl), fetch(cbUrl)])
          assert.equal(r1.status, 200)
          assert.equal(r2.status, 200)
          assert.equal(tokenExchangeCount, 1, '并发重复回调只换取一次 token（单飞保护）')
          assert.equal(dedupMgr.oauthStatus(s.sessionId).status, 'completed', '200 返回时会话已同步进入 completed')
        }
        dedupMgr.dispose()
      } finally {
        fs.rmSync(dedupDir, { recursive: true, force: true })
      }
    } finally {
      registerElectronNetFetch(null)
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
    console.log('  ✓ systemFetch routing, OAuth callback accuracy & singleflight passed')
  }

  console.log('[8] Antigravity 丢窗回归：缺比例桶保留 + 空 200 端点找回 + 旧配额保留 + 单次 OAuth 刷新（脱敏离线 mock）...')
  {
    const now = 1_800_000_000_000
    const resetAt = new Date(now + 3 * 3_600_000).toISOString()
    const weekResetAt = new Date(now + 5 * 86_400_000).toISOString()

    // 8.1 解析器：Pro 形态四桶全量（数字、字符串数字、百分号都算数；零值窗口不得丢）
    const agyFull = {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', remainingFraction: 0.62, resetTime: resetAt },
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: '0.4', resetTime: weekResetAt }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', remainingFraction: 0, resetTime: resetAt },
            { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: '85%', resetTime: weekResetAt }
          ]
        }
      ]
    }
    const pro = parseAntigravityQuota(agyFull, { paidTier: { id: 'g1-pro-tier', name: 'Pro' } }, now)
    assert.equal(pro.plan, 'AI Pro')
    assert.deepEqual(pro.windows.map((w) => w.id), ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'])
    assert.deepEqual(pro.windows.map((w) => w.remainingPercent), [62, 40, 0, 85])
    assert.deepEqual(pro.windows.map((w) => w.usedPercent), [38, 60, 100, 15])
    assert.equal(pro.windows[0].label, 'Gemini Models · Five Hour Limit Remaining')
    assert.equal(pro.windows[2].label, 'Claude and GPT models · Five Hour Limit Remaining')
    assert.ok(pro.windows[0].resetLabel)

    // 8.2 解析器：缺比例/null 比例桶保留 ID/标签/重置时间（比例记 null，绝不猜额度），额外模型原样保留
    const partial = parseAntigravityQuota({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', resetTime: resetAt },
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: null, resetTime: weekResetAt }
          ]
        },
        { displayName: 'Claude and GPT models', buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining' }] },
        { displayName: 'Extra Model', buckets: [{ bucketId: 'extra-x', displayName: 'X Limit', remainingFraction: 0.9 }] }
      ]
    }, undefined, now)
    assert.equal(partial.windows.length, 4, '缺比例的桶也必须保留窗口身份')
    const byId = new Map(partial.windows.map((w) => [w.id, w]))
    assert.equal(byId.get('gemini-5h')?.remainingPercent, null)
    assert.equal(byId.get('gemini-5h')?.usedPercent, null)
    assert.equal(byId.get('gemini-5h')?.resetLabel, '3h 后重置')
    assert.equal(byId.get('gemini-weekly')?.remainingPercent, null)
    assert.equal(byId.get('3p-weekly')?.remainingPercent, null)
    assert.ok(byId.get('3p-weekly')?.label.includes('Claude and GPT models'))
    assert.equal(byId.get('extra-x')?.remainingPercent, 90, '额外模型窗口原样保留')
    assert.ok(!('plan' in partial), 'tier 缺失时不得编造 plan')

    // 8.3 拉取回归：全离线 fetch mock，覆盖健康单请求 / 空 200 找回 / 残缺保留 / 旧配额保留 / 跨账号不合并 / 单次 OAuth 刷新
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-home-'))
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-agy-store-'))
    const quotaCalls = []
    let agyMode = 'healthy'
    let clock = now
    const agyIdentityOnly = {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', resetTime: resetAt },
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', resetTime: weekResetAt }
          ]
        }
      ]
    }
    const agyMixed = {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', remainingFraction: 0.3, resetTime: resetAt },
            { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', resetTime: weekResetAt }
          ]
        }
      ]
    }
    const agyWeeklyOnly = { groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', remainingFraction: 0.1 }] }] }
    const quotaResponseFor = (hostIdx, auth) => {
      if (auth.endsWith('mock-agy-token-b')) return Response.json(agyWeeklyOnly)
      if (agyMode === 'healthy') return hostIdx === 0 ? Response.json(agyFull) : Response.json({ groups: [] })
      if (agyMode === 'first-empty') return hostIdx <= 1 ? Response.json({ groups: [] }) : Response.json(agyFull)
      if (agyMode === 'weekly-first') return Response.json(hostIdx === 0 ? agyWeeklyOnly : agyFull)
      if (agyMode === 'throttled') return new Response('', { status: 429 })
      if (agyMode === 'all-empty') return Response.json({ groups: [] })
      if (agyMode === 'no-fraction') return hostIdx === 1 ? Response.json({ groups: [] }) : Response.json(agyIdentityOnly)
      if (agyMode === 'mixed') return hostIdx === 0 ? Response.json(agyMixed) : Response.json({ groups: [] })
      if (agyMode === 'unauthorized') return hostIdx === 0 ? new Response('', { status: 401 }) : Response.json({ groups: [] })
      throw new Error(`unexpected agyMode ${agyMode}`)
    }
    let refreshGrantCount = 0
    const agyFetch = async (url, options = {}) => {
      const u = String(url)
      if (u.includes('loadCodeAssist')) return Response.json({ cloudaicompanionProject: 'proj-agy-mock', currentTier: { id: 'free-tier', name: 'Free' } })
      if (u.includes('retrieveUserQuotaSummary')) {
        const hostIdx = u.includes('.sandbox.') ? 1 : u.startsWith('https://cloudcode-pa') ? 2 : 0
        quotaCalls.push({ url: u, body: options.body })
        return quotaResponseFor(hostIdx, String(options.headers?.Authorization ?? ''))
      }
      if (u.includes('oauth2.googleapis.com/token')) {
        const form = new URLSearchParams(options.body)
        if (form.get('grant_type') === 'refresh_token') {
          refreshGrantCount++
          return Response.json({ access_token: 'mock-agy-refreshed-access', expires_in: 3600 })
        }
        return Response.json({ access_token: 'mock-agy-code-access', refresh_token: 'mock-agy-refresh', expires_in: 3600 })
      }
      if (u.includes('oauth2/v2/userinfo')) return Response.json({ email: 'agy-mock@example.com' })
      throw new Error(`unexpected URL ${u}`)
    }
    try {
      const mgr = new SubscriptionManager({ storageDir: dir, homedir: home, now: () => clock, fetchFn: agyFetch })
      const accA = mgr.addManualToken({ provider: 'antigravity', label: 'AGY A', token: 'mock-agy-token-a' }).account
      const accB = mgr.addManualToken({ provider: 'antigravity', label: 'AGY B', token: 'mock-agy-token-b' }).account

      // 健康首选端点：单请求、project 透传、四窗口齐全、零值窗口保留
      let viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'ok')
      assert.equal(quotaCalls.length, 1, '健康账号单请求，不引入 3 倍请求')
      assert.deepEqual(JSON.parse(quotaCalls[0].body), { project: 'proj-agy-mock' })
      assert.deepEqual(viewA.quota.windows.map((w) => [w.id, w.remainingPercent]), [
        ['gemini-5h', 62], ['gemini-weekly', 40], ['3p-5h', 0], ['3p-weekly', 85]
      ])

      // 跨账号不合并：B 只有 weekly，A 再次刷新后仍是自己的四窗口
      const viewB = (await mgr.refreshQuota(accB.id)).find((a) => a.id === accB.id)
      assert.deepEqual(viewB.quota.windows.map((w) => w.id), ['gemini-weekly'])
      assert.equal(viewB.quota.windows[0].remainingPercent, 10)
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.quota.windows.length, 4, '不跨账号合并窗口')

      // 首选端点 200 空响应：不短路，从后续端点找回完整源
      agyMode = 'first-empty'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'ok')
      assert.equal(viewA.quota.windows.length, 4)
      assert.equal(quotaCalls.length, 3, '空 200 不短路，走完全部端点从最后一个找回')

      // 套餐到期后只返回周额度，不从其他端点补入并不存在的权益。
      agyMode = 'weekly-first'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'ok')
      assert.equal(quotaCalls.length, 1)
      assert.deepEqual(viewA.quota.windows.map(w => [w.id, w.remainingPercent]), [['gemini-weekly', 10]])
      agyMode = 'throttled'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(quotaCalls.length, 1, '限流不重试')
      assert.equal(viewA.status, 'error')
      assert.equal(viewA.staleReason, 'rate-limited')
      assert.equal(viewA.retryAt, now + 60_000)
      clock = viewA.retryAt

      agyMode = 'mixed'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'ok')
      assert.equal(viewA.quota.quality, 'partial')
      assert.equal(quotaCalls.length, 1, '有实际窗口时不额外补查')
      const mixedById = new Map(viewA.quota.windows.map((w) => [w.id, w]))
      assert.equal(mixedById.get('gemini-5h')?.remainingPercent, 30)
      assert.equal(mixedById.get('gemini-weekly')?.remainingPercent, 10)
      assert.equal(mixedById.get('gemini-weekly')?.staleReason, 'partial')
      assert.equal(mixedById.get('gemini-weekly')?.observedAt, now)

      // 全部桶缺比例时继续找可用端点，保留上次读数及其观测时间。
      agyMode = 'no-fraction'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'error')
      assert.equal(viewA.quota.quality, 'empty')
      assert.deepEqual(viewA.quota.windows.map((w) => [w.id, w.remainingPercent]), [['gemini-5h', 30], ['gemini-weekly', 10]])
      assert.equal(quotaCalls.length, 3)

      // 全端点 200 空响应：报错并保留旧有效配额（不清空监控、也不静默把旧值当最新 ok）
      const beforeError = viewA.quota
      agyMode = 'all-empty'; quotaCalls.length = 0
      clock += 1000
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'error')
      assert.match(viewA.error, /空数据/)
      assert.equal(viewA.quota.observedAt, beforeError.observedAt, '错误时保留旧观测时间')
      assert.equal(viewA.lastCheckedAt, clock, 'lastCheckedAt 已更新为本次检查时间')
      assert.ok(viewA.quota.windows.every(window => window.lastAttemptAt === clock && window.staleReason === 'empty'))

      // 恢复健康源后自愈
      agyMode = 'healthy'; quotaCalls.length = 0
      viewA = (await mgr.refreshQuota(accA.id)).find((a) => a.id === accA.id)
      assert.equal(viewA.status, 'ok')
      assert.equal(viewA.quota.windows.length, 4)
      assert.equal(quotaCalls.length, 1)

      // 401 单次 OAuth 刷新：整个刷新周期 refresh_token 至多一次，不重复 OAuth
      agyMode = 'unauthorized'
      const session = await mgr.startOAuth('antigravity')
      let oauthResult
      const oauthState = new URL(session.authUrl).searchParams.get('state')
      if (session.mode === 'loopback') {
        const accepted = await fetch(`http://127.0.0.1:51121/oauth-callback?code=mock-code&state=${oauthState}`)
        assert.equal(accepted.status, 200)
        for (let i = 0; i < 100 && mgr.oauthStatus(session.sessionId).status === 'pending'; i++) await new Promise((resolve) => setTimeout(resolve, 10))
        const status = mgr.oauthStatus(session.sessionId)
        assert.equal(status.status, 'completed')
        oauthResult = { ok: true, account: status.account }
      } else {
        oauthResult = await mgr.submitOAuthCallback(session.sessionId, `http://localhost:51121/oauth-callback?code=mock-code&state=${oauthState}`)
      }
      assert.equal(oauthResult.ok, true)
      const agyAccId = oauthResult.account.id
      // OAuth 完成后的首次 refreshOne：401 → refresh_token 一次 → 重试仍 401 → 账号报错（不重复刷 OAuth）
      assert.equal(refreshGrantCount, 1, '一个刷新周期至多一次 OAuth 刷新')
      // 恢复健康源再刷：token 已续期，不再触发第二次刷新
      agyMode = 'healthy'
      const oauthView = (await mgr.refreshQuota(agyAccId)).find((a) => a.id === agyAccId)
      assert.equal(oauthView.status, 'ok')
      assert.equal(oauthView.quota.windows.length, 4)
      assert.equal(refreshGrantCount, 1, '恢复后不重复 OAuth')
      assert.equal(JSON.stringify(oauthView).includes('mock-agy-refresh'), false, '视图不泄露 refresh token')
      assert.equal(JSON.stringify(oauthView).includes('mock-agy-refreshed-access'), false, '视图不泄露 access token')

      mgr.dispose()
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
      fs.rmSync(dir, { recursive: true, force: true })
    }
    console.log('  ✓ Antigravity window-loss regression passed')
  }

  console.log('\n✅ USAGE & SUBSCRIPTIONS SMOKE PASSED')
} finally {
  fs.rmSync(outdir, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)

// 冒烟：用量修复 + 订阅 OAuth/配额解析器与本地凭证发现端到端回归
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import fs from 'node:fs'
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

const load = (name) => import(pathToFileURL(path.join(outdir, `smoke-${name}.js`)).href)
const { aggregateUsage } = await load('usage')
const { buildAnalytics } = await load('analytics')
const {
  SubscriptionManager,
  parseClaudeQuota,
  parseCodexQuota,
  parseAntigravityQuota,
  parseKimiQuota,
  discoverLocalCredentials
} = await load('subscriptions')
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
      lastTerminalResponse: () => undefined,
      rememberTerminalResponse: noop,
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

  console.log('\n✅ USAGE & SUBSCRIPTIONS SMOKE PASSED')
} finally {
  fs.rmSync(outdir, { recursive: true, force: true })
}
process.exit(process.exitCode ?? 0)

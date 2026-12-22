// P-2 跨单真实联调冒烟（2B 所有权运行时 + 2C B1/MCP 工具面 + 真实 TaskRunner + 真实 MCP HTTP Server）。
// 覆盖 docs/plan/collab-visibility-and-safe-parallel.md §5.5.9 第 22、33、37 条，
// 以及「领队 MCP 派单 → 后端故障自动重试 → 新 Run 收编在跑子单 → 真实 MCP submit_review 审核」全链路。
// 运行：node scripts/smoke-p2-integration.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-p2-int-bundles-'))
const tempDirs = []

let failed = 0
let passed = 0
const ok = (cond, msg) => {
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`)
  if (cond) passed++
  else failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mkTempDir = (prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function waitFor(predicate, timeoutMs = 20_000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await sleep(intervalMs)
  }
  return undefined
}

async function waitTerminal(store, taskId, timeoutMs = 20_000) {
  return waitFor(() => {
    const t = store.get(taskId)
    return t && (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') ? t : undefined
  }, timeoutMs)
}

async function mcpPost(endpoint, body) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

async function mcpCall(endpoint, name, args = {}, id = 1) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { httpStatus: res.status, isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

function makeGitRepo(prefix = 'p2-int-repo-') {
  const repo = mkTempDir(prefix)
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_EMAIL: 'smoke@example.invalid',
    GIT_COMMITTER_EMAIL: 'smoke@example.invalid',
    GIT_AUTHOR_NAME: 'Smoke',
    GIT_COMMITTER_NAME: 'Smoke'
  }
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'core.fscache=false', ...a], {
    encoding: 'utf8',
    env: gitEnv
  }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'core.autocrlf', 'false')
  git('config', 'user.email', 'smoke@example.invalid')
  git('config', 'user.name', 'Smoke')
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v0\n')
  git('add', 'base.txt')
  git('commit', '-qm', 'init')
  return { repo, git }
}

const gitWorktreeHookPlugin = {
  name: 'p2-int-git-hook',
  setup(b) {
    b.onLoad({ filter: /src[\\/]main[\\/]git\.ts$/ }, async (args) => {
      const src = await fs.promises.readFile(args.path, 'utf8')
      const marker = 'export async function createWorktree('
      if (!src.includes(marker)) throw new Error('createWorktree anchor not found')
      const patched = src.replace(
        marker,
        'export async function createWorktree(...__wtArgs) {\n  if (typeof globalThis.__p2IntCreateWorktreeHook === "function") {\n    const r = await globalThis.__p2IntCreateWorktreeHook(__wtArgs)\n    if (r && r.override) return r.value\n  }\n  return __origCreateWorktree(...__wtArgs)\n}\nasync function __origCreateWorktree('
      )
      return { contents: patched, loader: 'ts' }
    })
  }
}

async function bundleMod(relSrc, outName, extraPlugins = []) {
  const outfile = path.join(bundleDir, outName)
  await build({
    entryPoints: [path.join(root, relSrc)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    ...(extraPlugins.length ? { plugins: extraPlugins } : {}),
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [
  { TaskStore },
  { TaskService },
  runnerMod,
  promptsHostMod,
  promptsDelegationMod
] = await Promise.all([
  bundleMod('src/main/store.ts', 'store.cjs'),
  bundleMod('src/main/task-service.ts', 'task-service.cjs'),
  bundleMod('src/main/runner.ts', 'runner.cjs', [gitWorktreeHookPlugin]),
  bundleMod('src/main/prompts/host.ts', 'prompts-host.cjs'),
  bundleMod('src/main/prompts/delegation.ts', 'prompts-delegation.cjs')
])

const { TaskRunner, setDispatchAckWindowForTest } = runnerMod
const { buildMcpReportFeedback, buildMcpEarlyFailureFeedback, buildMcpRejectionFeedbackPrompt } = promptsHostMod
const { childReportEntry, fullTextPointerLines } = promptsDelegationMod

const TEAM = [
  { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1', 'W2'] },
  { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'W2', name: 'Beta', backend: 'worker', role: '工程师', systemPrompt: '' }
]

function makeWorkerBackend(onStart) {
  let seq = 0
  return {
    id: 'worker',
    label: 'worker',
    supportsResume: true,
    async probe() { return { ok: true, detail: 'ok' } },
    async start(ctx) {
      const n = ++seq
      if (onStart) return onStart(ctx, n)
      const { events, turn } = ctx
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: `worker-ok-${n}` }, turn)
        events.onTurnEnd({ ok: true, response: `worker-ok-${n}` }, turn)
      })
      return { sessionId: `sw_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
}

const prevB1Env = process.env.AGENTDECK_B1_READONLY_COLLAB

try {
  // =========================================================================
  // 联调 1（第 22 条 + 补一条）：
  // - 同键并发双 pending 的两份真实 MCP 回执带同一 dispatchId；
  // - 账写失败时 pending 真实 MCP 回执省略 dispatchId；
  // - 领队后端故障自动重试 → 新 Run 收编在跑子单 → 同键重发真实 MCP 回执带 deduplicated+adopted；
  // - 收编完成后走真实 MCP context / read_report / submit_review 完成审核！
  // =========================================================================
  console.log('1. 第 22 条 + 端到端收编审核：双 pending 同 dispatchId、重试收编重发 deduplicated+adopted、真实 MCP submit_review：')
  {
    process.env.AGENTDECK_B1_READONLY_COLLAB = '1'
    const { repo } = makeGitRepo('p2-int-22-')
    const dir = mkTempDir('p2-int-22-store-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    setDispatchAckWindowForTest(35)

    let releaseWt = null
    const wtGate = new Promise((r) => { releaseWt = r })
    globalThis.__p2IntCreateWorktreeHook = async () => {
      await wtGate
      return null
    }

    let workerStartedResolve = null
    const workerStartedP = new Promise((r) => { workerStartedResolve = r })
    let releaseWorker = null
    const longWorkerBody = '【跨单联调完整报告】' + '详细交付验收条目。'.repeat(80) // > 640 字，证实整篇回灌而非 400 字截断
    const workerBackend = makeWorkerBackend(({ events, turn, workdir }) => {
      workerStartedResolve?.()
      new Promise((r) => { releaseWorker = r }).then(() => {
        if (workdir) fs.writeFileSync(path.join(workdir, 'delivered.txt'), 'from adopted worker\n')
        events.onEvent({ ts: Date.now(), kind: 'final', text: longWorkerBody }, turn)
        events.onTurnEnd({ ok: true, response: longWorkerBody }, turn)
      })
      return { sessionId: 'sw22', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    })

    let leadRunNo = 0
    let pend1 = null
    let pend2 = null
    let run2Dup = null
    let run2ContextRes = null
    let run2ReadReportRes = null
    let run2ReviewRes = null
    let run2Feedback = ''
    let reviewApplied = null

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRunNo++
        if (leadRunNo === 1) {
          ;[pend1, pend2] = await Promise.all([
            mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '真实MCP并发建单与收编' }, 221),
            mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '真实MCP并发建单与收编' }, 222)
          ])
          releaseWt()
          await workerStartedP
          // 领队后端故障（429 可重试）
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sl22_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2（自动重试，已收编 Alpha）：原样重发同一请求 → 真实 MCP 回执带 deduplicated + adopted
        run2Dup = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '真实MCP并发建单与收编' }, 223)
        // 放行在跑子单完成
        setTimeout(() => releaseWorker?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run2 首回合完成，等待收编子单结果' }, turn)
          events.onTurnEnd({ ok: true, response: 'Run2 首回合完成，等待收编子单结果' }, turn)
        })
        return {
          sessionId: 'sl22_2', turnScoped: true,
          async send(content, nextTurn) {
            run2Feedback = content
            run2ContextRes = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 224)
            run2ReadReportRes = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 225)
            run2ReviewRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', {
              seq: 1, verdict: 'pass', note: '跨单联调审核通过'
            }, 226)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '全部审核完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '全部审核完成' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mcpfake', leadBackend], ['worker', workerBackend]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, autoMergeToBase: false,
      maxRetryAttempts: 2, retryBackoffMs: 0
    }))
    runner.attachTeam(() => TEAM)
    runner.attachTaskCreator(service)
    runner.attachIssueOps({
      reviewStatus: (childTaskId, verdict, note, meta) => { reviewApplied = { childTaskId, verdict, note, meta } }
    })

    const t22 = service.create({ title: '22+审核 跨单联调', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(t22)
    const fin22 = await waitFor(() => {
      const cur = store.get(t22.id)
      return leadRunNo >= 2 && cur && (cur.status === 'done' || (cur.status === 'failed' && !runner.hasPendingRetry(t22.id)))
        ? cur
        : undefined
    }, 30_000)
    globalThis.__p2IntCreateWorktreeHook = undefined
    setDispatchAckWindowForTest(8_000)

    const children22 = store.list().filter((c) => c.parentTaskId === t22.id)
    ok(fin22?.status === 'done' && children22.length === 1, `22/收编 领队重试后正常完成且全过程仅 1 个子单（实建 ${children22.length}）`)
    ok(
      !pend1.isError && !pend2.isError
      && pend1.payload.ok === true && pend1.payload.accepted === true && pend1.payload.pending === true
      && pend2.payload.ok === true && pend2.payload.accepted === true && pend2.payload.pending === true
      && typeof pend1.payload.dispatchId === 'string' && pend1.payload.dispatchId.startsWith('dsp_')
      && pend1.payload.dispatchId === pend2.payload.dispatchId,
      `22a 同键并发双 pending 的两份真实 MCP 回执带同一 dispatchId（${pend1.payload.dispatchId}）`
    )
    ok(
      !run2Dup.isError
      && run2Dup.payload.ok === true && run2Dup.payload.accepted === true
      && run2Dup.payload.deduplicated === true && run2Dup.payload.adopted === true
      && run2Dup.payload.dispatchId === pend1.payload.dispatchId
      && run2Dup.payload.childTaskId === children22[0].id,
      '22b 自动重试收编后原样重发的真实 MCP 回执带 deduplicated=true、adopted=true 与同一 dispatchId'
    )
    ok(
      run2Feedback.includes('单号 #1') && run2Feedback.includes('【跨单联调完整报告】'),
      '22c 收编子单整篇回灌进入 Run2 审核回合'
    )
    const activeReport1 = run2ContextRes?.payload?.activeReports?.find((r) => r.seq === 1)
    ok(
      !run2ContextRes?.isError && activeReport1?.reviewable === true && activeReport1?.childTaskId === children22[0].id,
      '收编端到端：真实 MCP agentdeck_context 暴露收编子单为 reviewable=true'
    )
    ok(
      !run2ReadReportRes?.isError && String(run2ReadReportRes?.payload?.content ?? '').includes(longWorkerBody),
      '收编端到端：真实 MCP agentdeck_read_report 读到收编子单完整正文'
    )
    ok(
      !run2ReviewRes?.isError && run2ReviewRes?.payload?.ok === true && run2ReviewRes?.payload?.verdict === 'pass'
      && reviewApplied?.verdict === 'pass' && reviewApplied?.childTaskId === children22[0].id,
      '收编端到端：真实 MCP agentdeck_submit_review 对收编子单审核 pass 成功并触发战绩记录'
    )
    await runner.shutdown()

    // 22d: 账写失败时 pending 真实 MCP 回执不带 dispatchId
    const dirNoId = mkTempDir('p2-int-22-noid-')
    const storeNoId = new TaskStore(dirNoId)
    const serviceNoId = new TaskService({ store: storeNoId })
    setDispatchAckWindowForTest(25)
    let relNoId = null
    const noIdGate = new Promise((r) => { relNoId = r })
    globalThis.__p2IntCreateWorktreeHook = async () => {
      await noIdGate
      return null
    }
    const origMut = storeNoId.tryMutateDispatchLedger.bind(storeNoId)
    let blockAccept = false
    storeNoId.tryMutateDispatchLedger = (tid, red, exp) => {
      if (blockAccept) return { ok: false, changed: false, error: new Error('injected fail') }
      return origMut(tid, red, exp)
    }
    let pendNoId = null
    const leadNoId = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        blockAccept = true
        pendNoId = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '账写失败pending' }, 229)
        blockAccept = false
        relNoId?.()
        queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn); events.onTurnEnd({ ok: true, response: 'ok' }, turn) })
        return {
          sessionId: 'sl22nid', turnScoped: true,
          async send(_c, nt) { queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, nt); events.onTurnEnd({ ok: true, response: 'done' }, nt) }) },
          async stop() {}, async close() {}
        }
      }
    }
    const runnerNoId = new TaskRunner(storeNoId, new Map([['mcpfake', leadNoId], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
    runnerNoId.attachTeam(() => TEAM)
    runnerNoId.attachTaskCreator(serviceNoId)
    const tNoId = serviceNoId.create({ title: '22d 账写失败无dispatchId', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runnerNoId.enqueue(tNoId)
    await waitTerminal(storeNoId, tNoId.id, 20_000)
    globalThis.__p2IntCreateWorktreeHook = undefined
    setDispatchAckWindowForTest(8_000)
    ok(
      !pendNoId?.isError && pendNoId?.payload?.pending === true && !('dispatchId' in (pendNoId?.payload ?? {})),
      '22d 受理账写失败时 pending 真实 MCP 回执省略 dispatchId'
    )
    await runnerNoId.shutdown()
  }

  // =========================================================================
  // 联调 2（第 33 条）：
  // B1 开（AGENTDECK_B1_READONLY_COLLAB=1）与 B1 关（AGENTDECK_B1_READONLY_COLLAB=0，新会话）
  // 真实跑通全部四条回灌路径：常规回灌、提前失败回灌、拒单回灌（带在途单）、预算收尾回灌。
  // =========================================================================
  console.log('2. 第 33 条：B1 开/关两态四条回灌路径（常规、提前失败、拒单、预算收尾）真实文案比对：')
  async function runFourFeedbackPaths(envVal) {
    process.env.AGENTDECK_B1_READONLY_COLLAB = envVal
    const { repo } = makeGitRepo(`p2-int-33-${envVal}-`)
    const dir = mkTempDir(`p2-int-33-store-${envVal}-`)
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    // --- 子场景 A：常规回灌（normal） ---
    let normalReceipt = null
    let normalFeedback = ''
    let normalChildId = ''
    {
      const wNorm = makeWorkerBackend(({ events, turn, taskId }) => {
        normalChildId = taskId
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'normal-delivery-body' }, turn)
          events.onTurnEnd({ ok: true, response: 'normal-delivery-body' }, turn)
        })
        return { sessionId: 'swn', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      })
      const lNorm = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          normalReceipt = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '常规回灌测试' }, 331)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'go' }, turn); events.onTurnEnd({ ok: true, response: 'go' }, turn) })
          return {
            sessionId: 'sln', turnScoped: true,
            async send(c, nt) {
              normalFeedback = c
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, nt); events.onTurnEnd({ ok: true, response: 'done' }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rNorm = new TaskRunner(store, new Map([['mcpfake', lNorm], ['worker', wNorm]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
      rNorm.attachTeam(() => TEAM)
      rNorm.attachTaskCreator(service)
      const tn = service.create({ title: `33-normal-${envVal}`, prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      rNorm.enqueue(tn)
      await waitTerminal(store, tn.id)
      await rNorm.shutdown()
    }

    // --- 子场景 B + C：提前失败回灌（early failure） + 拒单回灌（rejection with pending） ---
    let earlyFailFeedback = ''
    let rejectFeedback = ''
    let releaseSlowBeta = null
    const slowBetaGate = new Promise((r) => { releaseSlowBeta = r })
    {
      setDispatchAckWindowForTest(30)
      let failNextCreateWorktree = 0
      globalThis.__p2IntCreateWorktreeHook = async () => {
        if (failNextCreateWorktree > 0) {
          failNextCreateWorktree--
          await sleep(120)
          return { override: true, value: null }
        }
        return null
      }
      const wEF = makeWorkerBackend(({ events, turn, prompt }) => {
        if (prompt.includes('EF_FAIL')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'error', text: 'fatal unit failure' }, turn)
            events.onTurnEnd({ ok: false, response: '', error: 'fatal unit failure' }, turn)
          })
          return { sessionId: 'swef1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        slowBetaGate.then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'beta-finished' }, turn)
          events.onTurnEnd({ ok: true, response: 'beta-finished' }, turn)
        })
        return { sessionId: 'swef2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      })
      let efTurn = 0
      const lEF = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'EF_FAIL' }, 332)
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: 'EF_HOLD' }, 333)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'ef-start' }, turn); events.onTurnEnd({ ok: true, response: 'ef-start' }, turn) })
          return {
            sessionId: 'slef', turnScoped: true,
            async send(c, nt) {
              efTurn++
              if (efTurn === 1) {
                earlyFailFeedback = c
                // 在 Beta 仍在途时发一单慢建树后异步失败 → 触发带 pendingSummaries 的拒单回灌
                // createWorktree 重试 3 次，每次都拦截返回 null 使其走异步建树失败拒单路径
                failNextCreateWorktree = 3
                await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'EF_ASYNC_REJECT' }, 334)
              } else if (efTurn === 2) {
                rejectFeedback = c
                setTimeout(() => releaseSlowBeta?.(), 30)
              }
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: `ef-r${efTurn}` }, nt); events.onTurnEnd({ ok: true, response: `ef-r${efTurn}` }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rEF = new TaskRunner(store, new Map([['mcpfake', lEF], ['worker', wEF]]), () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, autoMergeToBase: false, delegateMaxTotalRounds: 4 }))
      rEF.attachTeam(() => TEAM)
      rEF.attachTaskCreator(service)
      const tef = service.create({ title: `33-ef-rej-${envVal}`, prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
      rEF.enqueue(tef)
      await waitTerminal(store, tef.id, 30_000)
      globalThis.__p2IntCreateWorktreeHook = undefined
      setDispatchAckWindowForTest(8_000)
      await rEF.shutdown()
    }

    // --- 子场景 D：预算收尾回灌（budget tail，含预算耗尽提前失败回灌） ---
    let budgetExhaustedEarlyFeedback = ''
    let budgetTailFeedback = ''
    let releaseTail = null
    const tailGate = new Promise((r) => { releaseTail = r })
    {
      const wBT = makeWorkerBackend(({ events, turn, prompt }) => {
        if (prompt.includes('BT_FAIL')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'error', text: 'fatal bt fail' }, turn)
            events.onTurnEnd({ ok: false, response: '', error: 'fatal bt fail' }, turn)
          })
          return { sessionId: 'swbt1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        tailGate.then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'bt-beta-body' }, turn)
          events.onTurnEnd({ ok: true, response: 'bt-beta-body' }, turn)
        })
        return { sessionId: 'swbt2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      })
      let btTurn = 0
      const lBT = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'BT_FAIL' }, 335)
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: 'BT_HOLD' }, 336)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'bt-start' }, turn); events.onTurnEnd({ ok: true, response: 'bt-start' }, turn) })
          return {
            sessionId: 'slbt', turnScoped: true,
            async send(c, nt) {
              btTurn++
              if (btTurn === 1) {
                budgetExhaustedEarlyFeedback = c
                setTimeout(() => releaseTail?.(), 30)
              } else {
                budgetTailFeedback = c
              }
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: `bt-r${btTurn}` }, nt); events.onTurnEnd({ ok: true, response: `bt-r${btTurn}` }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rBT = new TaskRunner(store, new Map([['mcpfake', lBT], ['worker', wBT]]), () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, delegateMaxTotalRounds: 1 }))
      rBT.attachTeam(() => TEAM)
      rBT.attachTaskCreator(service)
      const tbt = service.create({ title: `33-bt-${envVal}`, prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      rBT.enqueue(tbt)
      await waitTerminal(store, tbt.id, 30_000)
      await rBT.shutdown()
    }

    return {
      normalReceipt,
      normalChildId,
      normalFeedback,
      earlyFailFeedback,
      rejectFeedback,
      budgetExhaustedEarlyFeedback,
      budgetTailFeedback
    }
  }

  const b1Four = await runFourFeedbackPaths('1')
  const legacyFour = await runFourFeedbackPaths('0')

  const strictMixedClause = '本批若还发起了追问、调查、借调、咨询或会议，按它们的要求直接结束回复'
  ok(
    String(b1Four.normalReceipt?.payload?.nextStep).includes('做不产生写入的只读工作')
    && String(legacyFour.normalReceipt?.payload?.nextStep).includes('本批全部派完后请直接结束当前回复')
    && !String(legacyFour.normalReceipt?.payload?.nextStep).includes('只读工作'),
    '33a 真实 MCP dispatch_worker 回执 nextStep 按 B1 开关正确切换'
  )

  // 路径 1：常规回灌
  const ANCHOR_MARK = '【AgentDeck 状态锚点】'
  const stripNextStepBlock = (full) => {
    const start = full.indexOf('【下一步】')
    if (start < 0) return ''
    const tail = full.slice(start)
    const anchorIdx = tail.indexOf(`\n\n${ANCHOR_MARK}`)
    return anchorIdx >= 0 ? tail.slice(0, anchorIdx) : tail
  }
  ok(
    b1Four.normalFeedback.includes('派完后可继续做不产生写入的只读工作，做完结束回复即汇合')
    && b1Four.normalFeedback.includes(strictMixedClause),
    '33b[B1] 常规回灌正文为 B1 文案'
  )
  const expectedLegacyNormalBody = `normal-delivery-body\n\n${fullTextPointerLines('', false, 1).join('\n')}`
  const expectedLegacyNormal = buildMcpReportFeedback(
    childReportEntry('Alpha', 'done', 1, expectedLegacyNormalBody, { childId: legacyFour.normalChildId, canFollowUp: true }),
    '',
    { mode: 'normal', anchor: legacyFour.normalFeedback.slice(legacyFour.normalFeedback.lastIndexOf(ANCHOR_MARK)), collabProtocol: 'legacy' }
  )
  ok(
    legacyFour.normalFeedback === expectedLegacyNormal && !legacyFour.normalFeedback.includes('只读工作'),
    '33b[legacy] 常规回灌正文与旧文案逐字节一致'
  )

  // 路径 2：提前失败回灌（普通 + 预算耗尽）
  ok(
    b1Four.earlyFailFeedback.includes('改派或处理完毕（或决定暂不补派继续等待）后可继续做不产生写入的只读工作，做完结束本回合')
    && b1Four.earlyFailFeedback.includes(strictMixedClause)
    && b1Four.budgetExhaustedEarlyFeedback.includes('处理完毕后可继续做不产生写入的只读工作，做完结束本回合'),
    '33c[B1] 提前失败回灌（常规与预算耗尽两档）正文均为 B1 文案'
  )
  const expectedLegacyEfNext = stripNextStepBlock(
    buildMcpEarlyFailureFeedback('stub', [{ worker: 'Beta', title: 't', status: 'running' }], '', { collabProtocol: 'legacy' })
  )
  const expectedLegacyEfExhaustedNext = stripNextStepBlock(
    buildMcpEarlyFailureFeedback('stub', [{ worker: 'Beta', title: 't', status: 'running' }], '', { budgetExhausted: true, collabProtocol: 'legacy' })
  )
  ok(
    stripNextStepBlock(legacyFour.earlyFailFeedback) === expectedLegacyEfNext
    && stripNextStepBlock(legacyFour.budgetExhaustedEarlyFeedback) === expectedLegacyEfExhaustedNext
    && !legacyFour.earlyFailFeedback.includes('只读工作')
    && !legacyFour.budgetExhaustedEarlyFeedback.includes('只读工作'),
    '33c[legacy] 提前失败回灌（常规与预算耗尽两档）正文与旧文案逐字节一致'
  )

  // 路径 3：拒单回灌（带在途单）
  ok(
    b1Four.rejectFeedback.includes('处理完毕后可继续做不产生写入的只读工作，做完结束本回合')
    && b1Four.rejectFeedback.includes(strictMixedClause),
    '33d[B1] 拒单回灌（带在途单）正文为 B1 文案'
  )
  const expectedLegacyRejNext = stripNextStepBlock(
    buildMcpRejectionFeedbackPrompt(['r'], 'roster', undefined, [{ worker: 'Beta', title: 't', status: 'running' }], { collabProtocol: 'legacy' })
  )
  ok(
    stripNextStepBlock(legacyFour.rejectFeedback) === expectedLegacyRejNext && !legacyFour.rejectFeedback.includes('只读工作'),
    '33d[legacy] 拒单回灌（带在途单）正文与旧文案逐字节一致'
  )

  // 路径 4：预算收尾回灌
  const expectedB1TailNext = stripNextStepBlock(
    buildMcpReportFeedback('stub', '', { mode: 'final', collabProtocol: 'b1' })
  )
  const expectedLegacyTailNext = stripNextStepBlock(
    buildMcpReportFeedback('stub', '', { mode: 'final', collabProtocol: 'legacy' })
  )
  ok(
    b1Four.budgetTailFeedback.includes('【预算收尾】') && stripNextStepBlock(b1Four.budgetTailFeedback) === expectedB1TailNext
    && legacyFour.budgetTailFeedback.includes('【预算收尾】') && stripNextStepBlock(legacyFour.budgetTailFeedback) === expectedLegacyTailNext,
    '33e 预算收尾回灌两态均收到冻结快照并逐字节匹配对应协议模板'
  )

  // =========================================================================
  // 联调 3（第 37 条）：
  // B1 开的 MCP 领队派单后在同一回合继续调用真实 MCP 只读工具（agentdeck_context、
  // agentdeck_read_report），期间子单完成；领队回合不被打断，回合结束后结果只回灌一次。
  // =========================================================================
  console.log('3. 第 37 条：B1 MCP 领队派单后同回合继续调用真实 MCP 只读工具，期间子单完成不被打断且结果仅回灌一次：')
  {
    process.env.AGENTDECK_B1_READONLY_COLLAB = '1'
    const dir37 = mkTempDir('p2-int-37-')
    const store37 = new TaskStore(dir37)
    const service37 = new TaskService({ store: store37 })

    let child2Id = ''
    const w37 = makeWorkerBackend(({ events, turn, prompt, taskId }) => {
      const body = prompt.includes('第二轮并行单') ? 'second-child-finished-during-leader-turn' : 'first-child-reference-report'
      if (prompt.includes('第二轮并行单')) child2Id = taskId
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: body }, turn)
        events.onTurnEnd({ ok: true, response: body }, turn)
      })
      return { sessionId: `sw37_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    })

    let turn2Interrupted = false
    let ctxInTurn2 = null
    let readRepInTurn2 = null
    let child2DoneBeforeTurn2Ended = false
    let child2Feedbacks = []
    let leadTurnNo = 0

    const lead37 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadTurnNo = 1
        // 先完成一单，让可读报告表里有 seq=1，方便在第二回合调用 agentdeck_read_report({ seq: 1 })
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '首轮参考单' }, 371)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '首轮派完' }, turn)
          events.onTurnEnd({ ok: true, response: '首轮派完' }, turn)
        })
        return {
          sessionId: 'sl37', turnScoped: true,
          async send(content, nextTurn) {
            leadTurnNo++
            if (leadTurnNo === 2) {
              // 回合 2：在 B1 模式下派单 Beta，然后继续留在本回合做只读工具调用！
              const d2 = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: '第二轮并行单' }, 372)
              if (d2.payload?.childTaskId) child2Id = d2.payload.childTaskId
              // 等待子单在领队本回合尚未结束时就彻底完成！
              const doneChild = await waitFor(() => {
                const c = child2Id ? store37.get(child2Id) : undefined
                return c?.status === 'done' ? c : undefined
              }, 10_000)
              child2DoneBeforeTurn2Ended = doneChild?.status === 'done'
              // 等一小段时间确保宿主没有抢占打断本回合或提前调用 send()
              await sleep(60)
              if (leadTurnNo !== 2 || child2Feedbacks.length > 0) turn2Interrupted = true
              // 继续在本回合调用真实 MCP 只读工具 agentdeck_context 与 agentdeck_read_report
              ctxInTurn2 = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 373)
              readRepInTurn2 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 374)
              // 此时才正常结束回合 2
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '回合2只读核查完毕，结束回合汇合' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '回合2只读核查完毕，结束回合汇合' }, nextTurn)
              })
              return
            }
            if (content.includes('second-child-finished-during-leader-turn')) {
              child2Feedbacks.push(content)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '最终总结完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '最终总结完成' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const r37 = new TaskRunner(store37, new Map([['mcpfake', lead37], ['worker', w37]]), () => ({ concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false }))
    r37.attachTeam(() => TEAM)
    r37.attachTaskCreator(service37)
    const t37 = service37.create({ title: '37 B1 同回合只读工具联调', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    r37.enqueue(t37)
    const fin37 = await waitTerminal(store37, t37.id, 20_000)

    ok(fin37?.status === 'done', `37 任务正常完成（status=${fin37?.status}）`)
    ok(child2DoneBeforeTurn2Ended === true && turn2Interrupted === false, '37a 子单在领队当前回合内完成，领队回合未被抢占打断')
    ok(
      !ctxInTurn2?.isError && ctxInTurn2?.payload?.platform === 'AgentDeck'
      && !readRepInTurn2?.isError && String(readRepInTurn2?.payload?.content ?? '').includes('first-child-reference-report'),
      '37b 领队在子单完成后仍可在同一回合正常调用 agentdeck_context 与 agentdeck_read_report'
    )
    ok(child2Feedbacks.length === 1, `37c 回合结束后子单结果恰好回灌一次（实回灌 ${child2Feedbacks.length} 次）`)
    await r37.shutdown()
  }
} finally {
  if (prevB1Env === undefined) delete process.env.AGENTDECK_B1_READONLY_COLLAB
  else process.env.AGENTDECK_B1_READONLY_COLLAB = prevB1Env
  globalThis.__p2IntCreateWorktreeHook = undefined
  setDispatchAckWindowForTest(8_000)
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  fs.rmSync(bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

if (failed > 0) {
  console.error(`\n❌ P-2 INTEGRATION SMOKE FAILED (${failed} failures, ${passed} passed)`)
  process.exit(1)
}
console.log(`\n✅ P-2 INTEGRATION SMOKE PASSED (${passed} assertions)`)
process.exit(0)

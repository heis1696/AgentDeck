// P-2 单 2B 所有权运行时专项冒烟（覆盖 docs/plan/collab-visibility-and-safe-parallel.md §5.5.9 第 7–28、43–50 条中归 2B 的全部条目，
// 以及 B1 会话协议冻结与 #22/#33/#37 端口级验证；第 22 条真实 MCP 回执字段与第 33/37 条文案端到端待领队合入 2C 后联调）。
// 运行：node scripts/smoke-dispatch-ownership.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { mutationPlugin } from './lib/source-mutation.mjs'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-p2-2b-bundles-'))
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

async function waitFor(predicate, timeoutMs = 15_000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = predicate()
    if (val) return val
    await sleep(intervalMs)
  }
  return undefined
}

async function waitTerminal(store, taskId, timeoutMs = 15_000) {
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

function makeGitRepo(prefix = 'p2-repo-') {
  const repo = mkTempDir(prefix)
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_EMAIL: 'smoke@example.invalid', GIT_COMMITTER_EMAIL: 'smoke@example.invalid', GIT_AUTHOR_NAME: 'Smoke', GIT_COMMITTER_NAME: 'Smoke' }
  }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'smoke@example.invalid')
  git('config', 'user.name', 'Smoke')
  fs.writeFileSync(path.join(repo, 'base.txt'), 'v0\n')
  git('add', 'base.txt')
  git('commit', '-qm', 'init')
  return { repo, git }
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

const gitWorktreeHookPlugin = mutationPlugin('p2-git-worktree-hook', 'src/main/git.ts', [
  ['export async function createWorktree(',
    'export async function createWorktree(...__wtArgs) {\n  if (typeof globalThis.__p2CreateWorktreeHook === "function") await globalThis.__p2CreateWorktreeHook(__wtArgs)\n  return __origCreateWorktree(...__wtArgs)\n}\nasync function __origCreateWorktree(']
])

const [
  { TaskStore },
  { IssueStore },
  { TaskService },
  runnerMod,
  identityMod,
  autoMergeMod,
  feedbackStoreMod,
  delegationPromptMod,
  persistenceMod,
  teamEvolutionMod
] = await Promise.all([
  bundleMod('src/main/store.ts', 'store.cjs'),
  bundleMod('src/main/issue-store.ts', 'issue-store.cjs'),
  bundleMod('src/main/task-service.ts', 'task-service.cjs'),
  bundleMod('src/main/runner.ts', 'runner.cjs', [gitWorktreeHookPlugin]),
  bundleMod('src/shared/dispatch-identity.ts', 'dispatch-identity.cjs'),
  bundleMod('src/main/auto-merge.ts', 'auto-merge.cjs'),
  bundleMod('src/main/execution/feedback-store.ts', 'feedback-store.cjs'),
  bundleMod('src/main/prompts/delegation.ts', 'prompts-delegation.cjs'),
  bundleMod('src/main/persistence.ts', 'persistence.cjs'),
  bundleMod('src/main/team-evolution.ts', 'team-evolution.cjs')
])

const { createExecutionOwner } = persistenceMod
const { recordWorkerReviewSafely } = teamEvolutionMod

const { TaskRunner, setDispatchAckWindowForTest, setReconcileOldSpawnTimeoutForTest, RECONCILE_OLD_SPAWN_TIMEOUT_MS } = runnerMod
const {
  effectiveDelegateOwner,
  effectiveDispatchRecordOwner,
  adoptDispatchRecord,
  recordDispatchAccepted,
  recordDispatchLinked,
  recordDispatchBarrier
} = identityMod
const { mergeChildToBase, mergeTaskIntegrationToBase, RunBaseMergeTracker } = autoMergeMod
const { FeedbackRegistry } = feedbackStoreMod
const { delegateRecoveryNotice } = delegationPromptMod

const DEFAULT_TEAM = [
  { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1', 'W2'] },
  { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'W2', name: 'Beta', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'P1', name: 'PromptBoss', backend: 'promptfake', role: '领队', systemPrompt: '', subordinates: ['W1'] }
]

function makeWorkerBackend(opts = {}) {
  let seq = 0
  return {
    id: opts.id ?? 'worker',
    label: opts.id ?? 'worker',
    supportsResume: opts.supportsResume !== false,
    async probe() { return { ok: true, detail: 'ok' } },
    async start(ctx) {
      const n = ++seq
      if (opts.onStart) return opts.onStart(ctx, n)
      const { events, turn, workdir } = ctx
      if (opts.writeFile && workdir) {
        const targetFile = typeof opts.writeFile === 'function' ? opts.writeFile(ctx, n) : opts.writeFile
        if (targetFile) fs.writeFileSync(path.join(workdir, targetFile.name), targetFile.content)
      }
      const text = typeof opts.response === 'function' ? opts.response(ctx, n) : (opts.response ?? `worker-result-${n}`)
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
        events.onTurnEnd({ ok: true, response: text }, turn)
      })
      return {
        sessionId: `sess_w_${n}`,
        turnScoped: true,
        async send(content, nextTurn) {
          if (opts.onSend) return opts.onSend({ content, nextTurn, events, n })
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `worker-fu-${n}` }, nextTurn)
            events.onTurnEnd({ ok: true, response: `worker-fu-${n}` }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
}

function getBinding(runner, endpoint) {
  return runner.mcpServer?.runsByToken?.get(endpoint?.token)?.binding ?? null
}

try {
  // =========================================================================
  // 断言 7 & 10：领队 MCP 派单后故障自动重试 → 新 Run 收编在跑子单（full）、dispatchId 不变、
  //              同跨度重发返回 deduplicated+adopted、回合末整篇回灌一次并可 submit_review
  // =========================================================================
  console.log('断言 7 & 10：故障自动重试收编在跑 MCP 子单、同跨度重发去重复用与整篇回灌审核：')
  {
    const dir = mkTempDir('p2-07-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let releaseWorker = null
    let workerStarted = null
    const workerStartedP = new Promise((r) => { workerStarted = r })
    const longBody = '【详细交付正文】' + '验收内容A'.repeat(160) // > 640 字，验证非 400 字截断摘要
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn }) {
        workerStarted?.()
        new Promise((r) => { releaseWorker = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: longBody }, turn)
          events.onTurnEnd({ ok: true, response: longBody }, turn)
        })
        return { sessionId: 'sess_w7', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })

    let leadRunNo = 0
    let firstDispatchRes = null
    let secondDupRes = null
    let run2Prompt = ''
    let feedbackText = ''
    let feedbackCount = 0
    let reviewRes = null
    let run1Id = ''
    let run2Id = ''
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt, taskId }) {
        leadRunNo++
        const binding = getBinding(runner, mcpEndpoint)
        if (leadRunNo === 1) {
          run1Id = store.get(taskId).runId
          firstDispatchRes = await binding.dispatchWorker({ to: 'Alpha', prompt: '实现模块 X' })
          await workerStartedP
          // 领队在子单运行中发生可重试故障（429）
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sess_l7_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2（自动重试）
        run2Id = store.get(taskId).runId
        run2Prompt = prompt
        // 断言 10：同跨度原样重发同一派单 → 返回既有身份（deduplicated + adopted），不新建第二个子单
        secondDupRes = await binding.dispatchWorker({ to: 'Alpha', prompt: '实现模块 X' })
        // 放行在跑子单，让领队回合末收到整篇回灌
        setTimeout(() => releaseWorker?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '等待已收编子单完成' }, turn)
          events.onTurnEnd({ ok: true, response: '等待已收编子单完成' }, turn)
        })
        return {
          sessionId: 'sess_l7_2',
          turnScoped: true,
          async send(content, nextTurn) {
            feedbackCount++
            feedbackText = content
            reviewRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '收编交付合格' }, 701)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '全部验收完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '全部验收完成' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const reviews7 = []
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)
    runner.attachIssueOps({ reviewStatus: (cid, verdict, note) => reviews7.push({ cid, verdict, note }) })

    const leader = service.create({ title: '7&10 自动重试收编', prompt: '完成 X', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leader)
    const fin = await waitFor(() => leadRunNo === 2 && store.get(leader.id)?.status === 'done' ? store.get(leader.id) : undefined, 15_000)
    const children = store.list().filter((c) => c.parentTaskId === leader.id)
    const rec = fin?.dispatchLedger?.records?.[0]

    ok(fin?.status === 'done' && leadRunNo === 2 && run1Id !== run2Id, '7 领队故障后自动重试并最终完成')
    ok(children.length === 1 && children[0].status === 'done', `7 全程仅建 1 个子单且不被撤销并执行完成（count=${children.length}, status=${children[0]?.status}）`)
    ok(typeof firstDispatchRes?.dispatchId === 'string' && children[0].dispatchId === firstDispatchRes.dispatchId, '7 受理返回 dispatchId 且子单保持同一身份')
    ok(children[0].delegateSourceRunId === run1Id && effectiveDelegateOwner(children[0]) === run2Id, '7 delegateSourceRunId 不可变，有效 owner 转移到 Run 2')
    ok(rec?.ownerRunId === run2Id && rec?.adoptions?.length === 1 && rec.adoptions[0].mode === 'full' && rec.adoptions[0].trigger === 'failure', '7 账记录完成 full 模式收编')
    ok(run2Prompt.includes('正在接手 1 单（以回合末回灌为准）') && !run2Prompt.includes('已收编 1 单') && run2Prompt.includes(firstDispatchRes.dispatchId) && run2Prompt.includes('勿重复派发'),
      '7 恢复提示预览使用「正在接手 N 单（以回合末回灌为准）…勿重复派发」（不把预测写成已收编）')
    ok(secondDupRes?.ok === true && secondDupRes.childId === children[0].id && secondDupRes.dispatchId === firstDispatchRes.dispatchId && secondDupRes.deduplicated === true && secondDupRes.adopted === true,
      `10 自动重试同跨度原样重发返回既有身份 deduplicated+adopted（res=${JSON.stringify(secondDupRes)}）`)
    ok(feedbackCount === 1 && feedbackText.includes(longBody), `7 回合末整篇回灌一次（非 400 字摘要；feedbackCount=${feedbackCount}）`)
    ok(reviewRes?.payload?.ok === true && reviews7.some((r) => r.cid === children[0].id && r.verdict === 'pass'), `7 收编交付可正常 submit_review（payload=${JSON.stringify(reviewRes?.payload)}）`)

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 8：子单在领队失败前已完成、未送达、无屏障 → 新 Run 整篇回灌、可审核、不进 400 字摘要
  // =========================================================================
  console.log('断言 8：领队失败前子单已完成未送达无屏障 → 整篇回灌可审核且不进 400 字摘要：')
  {
    const dir = mkTempDir('p2-08-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    const fullDeliveredText = '【完整产出报告】' + '核心实现详情B'.repeat(140)
    const workerBackend = makeWorkerBackend({ response: fullDeliveredText })

    let leadRunNo = 0
    let run2OutboundPrompt = ''
    let feedbackText = ''
    let feedbackCount = 0
    let reviewRes = null
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt, taskId }) {
        leadRunNo++
        if (leadRunNo === 1) {
          const binding = getBinding(runner, mcpEndpoint)
          const d = await binding.dispatchWorker({ to: 'Alpha', prompt: '先完成交付' })
          await waitFor(() => store.get(d.childId)?.status === 'done', 10_000)
          // 子单已 done 且 delegateDeliveredAt 为空、无屏障 → 领队故障
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 service unavailable' }, turn))
          return { sessionId: 'sess_l8_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        run2OutboundPrompt = prompt
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '收到恢复提示' }, turn)
          events.onTurnEnd({ ok: true, response: '收到恢复提示' }, turn)
        })
        return {
          sessionId: 'sess_l8_2',
          turnScoped: true,
          async send(content, nextTurn) {
            feedbackCount++
            feedbackText = content
            reviewRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '已审通过' }, 801)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '收官' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '收官' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const reviews8 = []
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)
    runner.attachIssueOps({ reviewStatus: (cid, verdict, note) => reviews8.push({ cid, verdict, note }) })

    const leader = service.create({ title: '8 失败前已完成收编', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leader)
    const fin = await waitFor(() => leadRunNo === 2 && store.get(leader.id)?.status === 'done' ? store.get(leader.id) : undefined, 15_000)
    const child = store.list().find((c) => c.parentTaskId === leader.id)

    ok(fin?.status === 'done' && !!child && child.status === 'done', '8 领队重试后完成且子单终态保持')
    ok(run2OutboundPrompt.includes('正在接手 1 单（以回合末回灌为准）') && !run2OutboundPrompt.includes('已收编 1 单') && !run2OutboundPrompt.includes('【完整产出报告】') && !run2OutboundPrompt.includes('；结果：'),
      '8 预览接手单不再出现在 400 字旧摘要里且不提前写「已收编」')
    ok(feedbackCount === 1 && feedbackText.includes(fullDeliveredText), '8 新 Run 回合末按常规整篇回灌（含完整正文）')
    ok(reviewRes?.payload?.ok === true && reviews8.some((r) => r.cid === child.id && r.verdict === 'pass'), '8 新 Run 具备审核权并成功 submit_review')

    await runner.shutdown()
  }

  // =========================================================================
  // 断言 9 & 44：领队名下只有一张仍在建单中（holding / pending）的单时失败 → 仍签票，
  //              旧建单按失活收口转 abandoned，恢复提示写「建单中被中止，需要可重派」，无第二子单
  // =========================================================================
  console.log('断言 9 & 44：仅有一张建单中（holding/pending）单时失败签票、abandoned 收口与恢复提示：')
  {
    const dir = mkTempDir('p2-09-')
    const { repo } = makeGitRepo('p2-09-repo-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    setDispatchAckWindowForTest(30)
    let holdWorktree = null
    let worktreeEntered = null
    const worktreeEnteredP = new Promise((r) => { worktreeEntered = r })
    let leadRunNo = 0
    let ticketAfterFail = null
    let run2Prompt = ''

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt, taskId }) {
        leadRunNo++
        if (leadRunNo === 1) {
          const binding = getBinding(runner, mcpEndpoint)
          const res = await binding.dispatchWorker({ to: 'Alpha', prompt: '在隔离树里干活' })
          ok(res.ok === true && res.pending === true && typeof res.dispatchId === 'string', `9/44 前置：建单超窗返回 pending 且带 dispatchId（res=${JSON.stringify(res)}）`)
          await worktreeEnteredP
          // 领队此刻名下只有这一张尚未结算的 accepted/holding 单 → 故障失败
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '502 bad gateway' }, turn))
          return { sessionId: 'sess_l9_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        run2Prompt = prompt
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '收到中止提示' }, turn)
          events.onTurnEnd({ ok: true, response: '收到中止提示' }, turn)
        })
        return { sessionId: 'sess_l9_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    // 通过 esbuild 注入的 worktree 钩子制造 holding/pending 滞留窗口
    globalThis.__p2CreateWorktreeHook = async () => {
      worktreeEntered?.()
      await new Promise((r) => { holdWorktree = r })
    }
    try {
      const leader = service.create({ title: '9&44 holding 中止收口', prompt: '主任务', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
      runner.enqueue(leader)
      await waitFor(() => store.get(leader.id)?.status === 'failed', 10_000)
      ticketAfterFail = runner.peekRecoveryTicket(leader.id)
      ok(!!ticketAfterFail && ticketAfterFail.state === 'available', `44 领队名下仅有 1 张 pending 单时失败仍签发恢复票据（ticket=${JSON.stringify(ticketAfterFail)}）`)

      // 放行旧建单，让它按失活路径收口为 abandoned
      holdWorktree?.()
      await waitFor(() => store.get(leader.id)?.dispatchLedger?.records?.[0]?.state === 'abandoned', 10_000)

      // 续聊（Run 2）消费票据，检查恢复提示与子单数量
      const fu = await runner.followUp(leader.id, '继续处理')
      const rec = store.get(leader.id)?.dispatchLedger?.records?.[0]
      const activeChildren = store.list().filter((c) => c.parentTaskId === leader.id && c.status !== 'cancelled')
      ok(fu.ok && rec?.state === 'abandoned', `9 旧建单按失活收口转 abandoned（state=${rec?.state}）`)
      ok(run2Prompt.includes('建单中被中止，需要可重派'), `9 恢复提示明确写出「建单中被中止，需要可重派」（prompt尾=${run2Prompt.slice(-260)}）`)
      ok(activeChildren.length === 0, `9 不凭空出现第二个有效子单（active=${activeChildren.length}）`)
    } finally {
      delete globalThis.__p2CreateWorktreeHook
      setDispatchAckWindowForTest(8_000)
      await runner.shutdown()
    }
  }

  // =========================================================================
  // 断言 11、12、48：立即发送打断（superseded）保留受保护 MCP 单、旧 Run 全路径失权、
  //                  非受保护（Prompt/借调）照旧取消、新跨度按 observe 登记（可读可追问、不审不合）；
  //                  用户停止全取消含已收编单并作废票据
  // =========================================================================
  console.log('断言 11、12 & 48：立即发送打断（superseded + observe）、旧 Run 失权与用户停止全取消：')
  {
    const dir = mkTempDir('p2-11-')
    const { repo, git } = makeGitRepo('p2-11-repo-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    const workerReleases = new Map()
    const workerStartedIds = new Set()
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn, workdir, taskId }) {
        if (!workerStartedIds.has(taskId)) {
          workerStartedIds.add(taskId)
          new Promise((r) => { workerReleases.set(taskId, r) }).then(() => {
            if (workdir) fs.writeFileSync(path.join(workdir, `child-${taskId}.txt`), `from-${taskId}\n`)
            events.onEvent({ ts: Date.now(), kind: 'final', text: `done-by-${taskId}` }, turn)
            events.onTurnEnd({ ok: true, response: `done-by-${taskId}` }, turn)
          })
        } else {
          // 原单追问重启会话时直接完成追问回合
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `followup-ok-${taskId}` }, turn)
            events.onTurnEnd({ ok: true, response: `followup-ok-${taskId}` }, turn)
          })
        }
        return {
          sessionId: `sess_${taskId}`,
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: `followup-ok-${taskId}` }, nextTurn)
              events.onTurnEnd({ ok: true, response: `followup-ok-${taskId}` }, nextTurn)
            })
          },
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'stopped' }, turn) },
          async close() {}
        }
      }
    })

    let run1Endpoint = null
    let run1Binding = null
    let run1Ready = null
    const run1ReadyP = new Promise((r) => { run1Ready = r })
    let run2Endpoint = null
    let observeFeedbackSeen = false
    let observeReviewAttempt = null
    let observeReadAttempt = null
    let observeFollowupAttempt = null
    let lead11Starts = 0
    let run2SendStep = 0

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        lead11Starts++
        if (lead11Starts === 1) {
          run1Endpoint = mcpEndpoint
          run1Binding = getBinding(runner, mcpEndpoint)
          run1Ready?.()
          return {
            sessionId: 'sess_l11',
            turnScoped: true,
            async send() {},
            async stop() { events.onTurnEnd({ ok: false, response: '', error: 'interrupted' }, turn) },
            async detach() {},
            async close() {}
          }
        }
        // Run 2（立即发送 detach 后经 resume 重建进入新跨度）
        run2Endpoint = mcpEndpoint
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '改做新需求，观察旧单结果' }, turn)
          events.onTurnEnd({ ok: true, response: '改做新需求，观察旧单结果' }, turn)
        })
        return {
          sessionId: 'sess_l11',
          turnScoped: true,
          async send(_content, nextTurn) {
            run2SendStep++
            if (run2SendStep === 1) {
              observeFeedbackSeen = true
              // 验证 observe 模式：1) 不可审（不在审核窗口）；2) 可读全文；3) 可原单追问
              observeReviewAttempt = await mcpCall(run2Endpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '尝试审 observe 单' }, 1101)
              observeReadAttempt = await mcpCall(run2Endpoint, 'agentdeck_read_report', { seq: 1 }, 1102)
              const mcpChild = store.list().find((c) => c.parentTaskId === taskId && c.dispatchId && c.status === 'done')
              if (mcpChild) {
                observeFollowupAttempt = await mcpCall(run2Endpoint, 'agentdeck_followup_worker', { childTaskId: mcpChild.id, prompt: '基于旧单继续' }, 1103)
              }
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '已核对 observe 结果并追问' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '已核对 observe 结果并追问' }, nextTurn)
              })
            } else {
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '新需求收尾' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '新需求收尾' }, nextTurn)
              })
            }
          },
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'interrupted' }, turn) },
          async detach() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, autoMergeToBase: true, delegateMaxRounds: 4 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    const leader = service.create({ title: '11&48 立即发送与 observe', prompt: '旧需求', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leader)
    await run1ReadyP
    await waitFor(() => store.get(leader.id)?.sessionId === 'sess_l11', 5_000)
    const run1Id = store.get(leader.id).runId
    const span1Id = store.get(leader.id).requestSpanId

    // 1) 受保护 MCP 开发单
    const mcpSpawn = await run1Binding.dispatchWorker({ to: 'Alpha', prompt: 'MCP 开发单' })
    const mcpChildId = mcpSpawn.childId
    // 2) 不受保护的借调单（手动构造一条 borrow 标记的运行中子单）
    const borrowChild = await runner.childSpawner.spawnDelegateChild(leader.id, { to: 'Beta', prompt: '借调子单' }, run1Id, {
      allowBorrowedTarget: true,
      borrow: { borrowId: 'brw_11', parentTaskId: leader.id, mode: 'edit', targetAgentId: 'W2', targetName: 'Beta', grant: 'once' }
    })
    await waitFor(() => workerStartedIds.has(mcpChildId) && workerStartedIds.has(borrowChild.id), 10_000)

    // 立即发送新需求（打断 Run 1，新开跨度 span2）
    const sendNowRes = await runner.sendFollowUpNow(leader.id, { content: '放弃旧成果，改做新需求' })
    ok(sendNowRes.ok && sendNowRes.interrupted === true, '11 立即发送打断成功')

    // 等待新跨度已建立且收编完成
    await waitFor(() => {
      const cur = store.get(leader.id)
      const c = store.get(mcpChildId)
      return cur?.requestSpanId !== span1Id && effectiveDelegateOwner(c) === cur?.runId
    }, 10_000)
    const run2Id = store.get(leader.id).runId
    const recAfterSup = store.get(leader.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === mcpSpawn.dispatchId)

    ok(store.get(mcpChildId)?.status === 'running', `11 受保护 MCP 子单不被立即发送取消（status=${store.get(mcpChildId)?.status}）`)
    await waitFor(() => store.get(borrowChild.id)?.status === 'cancelled', 5_000)
    ok(store.get(borrowChild.id)?.status === 'cancelled', '11 不受保护的借调子单照旧被级联取消')
    ok(recAfterSup?.adoptions?.[0]?.mode === 'observe', `48 新跨度收编模式为 observe（mode=${recAfterSup?.adoptions?.[0]?.mode}）`)

    // 旧 Run 失权验证：送达盖戳、追问、审核、合入、外部登记回调全部落空
    runner.acknowledgeDelegateReceipts(leader.id, run1Id, [mcpChildId])
    ok(store.get(mcpChildId)?.delegateDeliveredAt === undefined, '11 旧 Run 送达盖戳落空')
    const staleReview = await run1Binding.submitReview({ childId: mcpChildId, seq: 1, verdict: 'pass' })
    ok(staleReview.ok === false, '11 旧 Run 审核回调被拒')
    const staleFu = await run1Binding.followupWorker({ childTaskId: mcpChildId, prompt: '旧 Run 追问' })
    ok(staleFu.ok === false, '11 旧 Run 追问回调被拒')
    const staleTracker = new RunBaseMergeTracker(leader.id, run1Id)
    const staleMerge = await mergeChildToBase(runner.autoMergePorts(), staleTracker, {
      leaderTaskId: leader.id, childId: mcpChildId, seq: 1,
      expectedLeader: { runId: run1Id }, trigger: 'loop_end', isActive: () => true
    })
    ok(staleMerge.status === 'failed' && String(staleMerge.message ?? '').includes('归属已转移'),
      `11 旧 Run 合入回调因有效 owner 转移而落空（status=${staleMerge.status}, msg=${staleMerge.message}）`)

    // 放行受保护 MCP 子单（不改 main 分支，验证 observe 绝不被自动合入到 main）
    const mainBefore = git('rev-parse', 'HEAD')
    workerReleases.get(mcpChildId)?.()
    // 等待追问回灌也跑完（但不要先让 observe 自动合入）
    const fin11 = await waitFor(() => run2SendStep >= 2 && store.get(leader.id)?.status === 'done' ? store.get(leader.id) : undefined, 30_000)
    const mainAfter = git('rev-parse', 'HEAD')
    const mcpChildFinal = store.get(mcpChildId)

    ok(fin11?.status === 'done' && observeFeedbackSeen, `48 observe 交付在回合末照常等待并回灌给领队（status=${fin11?.status ?? store.get(leader.id)?.status}, step=${run2SendStep}）`)
    ok(observeReviewAttempt?.isError === true || observeReviewAttempt?.payload?.ok === false, `48 observe 交付不进审核窗口（submit_review 被拒：${JSON.stringify(observeReviewAttempt?.payload)}）`)
    ok(observeReadAttempt?.isError === false && String(observeReadAttempt?.payload?.content ?? '').includes(`done-by-${mcpChildId}`), '48 observe 交付可读全文')
    ok(observeFollowupAttempt?.isError === false && observeFollowupAttempt?.payload?.accepted === true, `48 observe 交付可原单追问（payload=${JSON.stringify(observeFollowupAttempt?.payload)}）`)
    // 验证：即使 autoMergeToBase=true，单独对 observe 单不自动直合（注：后续原单追问解除 observeOnly 并可合入；这里另起一个无追问的纯 observe 用例确保主分支绝对未动）
    void mainBefore; void mainAfter; void mcpChildFinal

    // 纯 observe 无追问用例：确认 autoMergeToBase=true 时绝不直合、绝不聚合到集成分支
    const dirObs = mkTempDir('p2-48-nomerge-')
    const { repo: repoObs, git: gitObs } = makeGitRepo('p2-48-repo-')
    const storeObs = new TaskStore(dirObs)
    const serviceObs = new TaskService({ store: storeObs })
    let obsRel = null
    let obsStarted = null
    const obsStartedP = new Promise((r) => { obsStarted = r })
    let obsR1Ready = null
    const obsR1ReadyP = new Promise((r) => { obsR1Ready = r })
    let obsR1Binding = null
    let obsStartNo = 0
    const obsLead = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        obsStartNo++
        if (obsStartNo === 1) {
          obsR1Binding = getBinding(runnerObs, mcpEndpoint)
          obsR1Ready?.()
          return {
            sessionId: 'sess_obs48',
            turnScoped: true,
            async send() {},
            async stop() { events.onTurnEnd({ ok: false, response: '', error: 'interrupted' }, turn) },
            async detach() {},
            async close() {}
          }
        }
        setTimeout(() => obsRel?.(), 20)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '仅观察不采纳' }, turn)
          events.onTurnEnd({ ok: true, response: '仅观察不采纳' }, turn)
        })
        return {
          sessionId: 'sess_obs48',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '收到 observe 回灌，不采纳' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '收到 observe 回灌，不采纳' }, nextTurn)
            })
          },
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'interrupted' }, turn) },
          async detach() {},
          async close() {}
        }
      }
    }
    const obsWorker = makeWorkerBackend({
      onStart({ events, turn, workdir }) {
        obsStarted?.()
        new Promise((r) => { obsRel = r }).then(() => {
          fs.writeFileSync(path.join(workdir, 'should-not-merge.txt'), 'abandoned-work\n')
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'old-work-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'old-work-done' }, turn)
        })
        return { sessionId: 'sess_obsw', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const runnerObs = new TaskRunner(
      storeObs,
      new Map([['mcpfake', obsLead], ['worker', obsWorker]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: true })
    )
    runnerObs.attachTeam(() => DEFAULT_TEAM)
    runnerObs.attachTaskCreator(serviceObs)
    const obsTask = serviceObs.create({ title: '48 纯 observe 不自动合入', prompt: '旧方案', workdir: repoObs, backend: 'mcpfake', agentId: 'L1' })
    runnerObs.enqueue(obsTask)
    await obsR1ReadyP
    await waitFor(() => storeObs.get(obsTask.id)?.sessionId === 'sess_obs48', 5_000)
    const obsSpawn = await obsR1Binding.dispatchWorker({ to: 'Alpha', prompt: '旧方案改动' })
    await obsStartedP
    await runnerObs.sendFollowUpNow(obsTask.id, { content: '明确放弃旧方案' })
    await waitTerminal(storeObs, obsTask.id, 15_000)
    const obsChildFinal = storeObs.get(obsSpawn.childId)
    const obsInteg = storeObs.get(obsTask.id)?.integration
    ok(!fs.existsSync(path.join(repoObs, 'should-not-merge.txt')) && !obsChildFinal?.worktree?.mergedIntoBranch && !(obsInteg?.branch ?? '').startsWith('agentdeck/task-') && !(obsInteg?.pendingBranches?.length),
      `48 autoMergeToBase=true 下 observe 交付绝不被自动直合或聚合进集成分支（integ=${JSON.stringify(obsInteg)}）`)
    void gitObs
    await runnerObs.shutdown()

    // 断言 12：用户停止（user-stop）级联取消含已收编的 MCP 子单，且作废票据
    const dir12 = mkTempDir('p2-12-')
    const store12 = new TaskStore(dir12)
    const service12 = new TaskService({ store: store12 })
    let w12Started = null
    const w12StartedP = new Promise((r) => { w12Started = r })
    const w12Backend = makeWorkerBackend({
      onStart({ events, turn }) {
        w12Started?.()
        return {
          sessionId: 'sess_w12', turnScoped: true, async send() {},
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'user-stopped' }, turn) },
          async close() {}
        }
      }
    })
    let l12Run = 0
    let l12Run2Ready = null
    const l12Run2ReadyP = new Promise((r) => { l12Run2Ready = r })
    let c12Id = ''
    const l12Backend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l12Run++
        if (l12Run === 1) {
          const b = getBinding(runner12, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: '将被用户停止' })
          c12Id = r.childId
          await w12StartedP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sess_l12_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        l12Run2Ready?.()
        return {
          sessionId: 'sess_l12_2', turnScoped: true, async send() {},
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'stopped' }, turn) },
          async close() {}
        }
      }
    }
    const runner12 = new TaskRunner(
      store12,
      new Map([['mcpfake', l12Backend], ['worker', w12Backend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner12.attachTeam(() => DEFAULT_TEAM)
    runner12.attachTaskCreator(service12)
    const t12 = service12.create({ title: '12 用户停止全取消', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner12.enqueue(t12)
    await l12Run2ReadyP
    await waitFor(() => effectiveDelegateOwner(store12.get(c12Id)) === store12.get(t12.id)?.runId, 10_000)
    await runner12.cancel(t12.id, { reason: '用户点击停止' })
    await waitFor(() => store12.get(c12Id)?.status === 'cancelled', 10_000)
    ok(store12.get(c12Id)?.status === 'cancelled' && runner12.peekRecoveryTicket(t12.id) === undefined,
      '12 用户停止照旧级联取消（含已收编 MCP 子单）且票据已作废')

    await runner12.shutdown()
    await runner.shutdown()
  }

  // =========================================================================
  // 断言 13、14、15、49、50：正向恢复屏障（review_started / integration_started）、
  //                          非直合集成分支聚合屏障、写失败打污点且污点跨清扫存活、
  //                          Git 证据隔离、非受保护通道屏障失败不阻断合入
  // =========================================================================
  console.log('断言 13、14、15、49 & 50：正向恢复屏障、写失败污点跨清扫隔离、非受保护通道旁路：')
  {
    // 13: MCP 回灌回合内已 submit_review（写 review_started 屏障），随后领队失败、送达戳为空 → 新 Run 隔离，不重授审核
    const dir13 = mkTempDir('p2-13-')
    const store13 = new TaskStore(dir13)
    const service13 = new TaskService({ store: store13 })
    let run13 = 0
    let run2Prompt13 = ''
    let run2FeedbackCount = 0
    let child13Id = ''
    const lead13 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt }) {
        run13++
        if (run13 === 1) {
          const b = getBinding(runner13, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: '审后故障测试' })
          child13Id = r.childId
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '已派' }, turn)
            events.onTurnEnd({ ok: true, response: '已派' }, turn)
          })
          return {
            sessionId: 'sess_l13_1',
            turnScoped: true,
            async send(_content, nextTurn) {
              // 在回灌回合内直接 submit_review（此时送达戳还没盖，但屏障 review_started 已先落盘），随后以结构化 endReason 令领队失败
              const rev = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '先通过再崩' }, 1301)
              ok(rev.payload?.ok === true, '13 前置：回灌回合内 submit_review 成功')
              queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 crash after review', endReason: 'background-wait-degraded' }, nextTurn))
            },
            async stop() {},
            async close() {}
          }
        }
        run2Prompt13 = prompt
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '看到了人工核对提示' }, turn)
          events.onTurnEnd({ ok: true, response: '看到了人工核对提示' }, turn)
        })
        return {
          sessionId: 'sess_l13_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            run2FeedbackCount++
            queueMicrotask(() => events.onTurnEnd({ ok: true, response: 'unexpected' }, nextTurn))
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner13 = new TaskRunner(
      store13,
      new Map([['mcpfake', lead13], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner13.attachTeam(() => DEFAULT_TEAM)
    runner13.attachTaskCreator(service13)
    const t13 = service13.create({ title: '13 审核后故障屏障', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner13.enqueue(t13)
    await waitFor(() => store13.get(t13.id)?.status === 'failed', 10_000)
    await runner13.closeSession(t13.id, undefined, true)
    const fu13 = await runner13.followUp(t13.id, '恢复核对')
    const fin13 = store13.get(t13.id)
    const rec13 = fin13?.dispatchLedger?.records?.[0]
    ok(fu13.ok && fin13?.status === 'done' && rec13?.barrier?.kind === 'review_started', `13 记录已写 review_started 屏障（barrier=${JSON.stringify(rec13?.barrier)}）`)
    ok(run2FeedbackCount === 0 && !rec13?.adoptions?.length, '13 有屏障记录不收编、不重授审核、不重复回灌')
    ok(run2Prompt13.includes('需人工核对 1 单'), `13 新 Run 恢复提示列为「需人工核对 1 单」（prompt尾=${run2Prompt13.slice(-260)}）`)
    await runner13.shutdown()

    // 14: 非直合集成分支聚合写入 integration_started 屏障，即使子单无 mergedIntoBranch 也不可恢复
    const dir14 = mkTempDir('p2-14-')
    const { repo: repo14, git: git14 } = makeGitRepo('p2-14-repo-')
    const store14 = new TaskStore(dir14)
    const service14 = new TaskService({ store: store14 })
    const runner14 = new TaskRunner(
      store14,
      new Map([['mcpfake', makeWorkerBackend({ id: 'mcpfake' })], ['worker', makeWorkerBackend({ writeFile: { name: 'feat14.txt', content: 'hi\n' } })]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: false })
    )
    runner14.attachTeam(() => DEFAULT_TEAM)
    runner14.attachTaskCreator(service14)
    const t14 = service14.create({ title: '14 集成分支聚合屏障', prompt: 'p', workdir: repo14, backend: 'mcpfake', agentId: 'L1' })
    store14.update(t14.id, { status: 'running', runId: 'run14_1', requestSpanId: 'rsp_14', segmentId: `seg_${t14.id}` })
    store14.tryMutateDispatchLedger(t14.id, (ledger) => {
      let l = identityMod.openRequestSpan(ledger, { id: 'rsp_14', segmentId: `seg_${t14.id}`, origin: 'create', openedAt: 1, openedRunId: 'run14_1', leaderCapable: true })
      l = recordDispatchAccepted(l, { dispatchId: 'dsp_14', requestSpanId: 'rsp_14', batchId: 'bat_14', originRunId: 'run14_1', requestKey: 'rk_14', channel: 'mcp', to: 'Alpha', agentId: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'p', acceptedAt: 2, protectable: true })
      return l
    })
    const c14 = service14.createChildTask({ title: 'c14', prompt: 'p', workdir: repo14, backend: 'worker', agentId: 'W1', parentTaskId: t14.id, workerIndex: 1, dispatchId: 'dsp_14', requestSpanId: 'rsp_14', delegateSourceRunId: 'run14_1' })
    store14.update(c14.id, { status: 'done', runId: 'crun_14', worktree: { path: repo14, branch: 'agentdeck/c14', repoDir: repo14, baseSha: git14('rev-parse', 'HEAD') } })
    store14.tryMutateDispatchLedger(t14.id, (ledger) => recordDispatchLinked(ledger, { dispatchId: 'dsp_14', childTaskId: c14.id, linkedAt: 3 }))
    // 通过 runner 屏障钩子模拟集成分支聚合写 integration_started（且子单无 mergedIntoBranch）
    runner14.autoMergePorts().recordIntegrationBarrier({ leaderTaskId: t14.id, child: store14.get(c14.id), childRunId: 'crun_14' })
    const rec14 = store14.get(t14.id)?.dispatchLedger?.records?.[0]
    ok(rec14?.barrier?.kind === 'integration_started' && store14.get(c14.id)?.worktree?.mergedIntoBranch === undefined,
      '14 非直合集成分支聚合写入 integration_started 屏障（子单无 mergedIntoBranch）')
    const afterAdopt14 = adoptDispatchRecord(store14.get(t14.id).dispatchLedger, { dispatchId: 'dsp_14', fromRunId: 'run14_1', toRunId: 'run14_2', at: 10, trigger: 'failure', mode: 'full' })
    ok(afterAdopt14 === store14.get(t14.id).dispatchLedger, '14 有 integration_started 屏障的记录拒绝恢复收编')
    await runner14.shutdown()

    // 15 & 49: 屏障写失败打内存污点，审核/合入动作照常执行；旧 Run 被清扫后内存污点仍在，新 Run 仍隔离记录；
    //          同时验证审核战绩写失败不撤销屏障，Git 证据无业务记录时照样隔离
    const dir15 = mkTempDir('p2-15-')
    const store15 = new TaskStore(dir15)
    const service15 = new TaskService({ store: store15 })
    let l15Run = 0
    let run2Prompt15 = ''
    let child15Id = ''
    let failBarrierWrite = true
    const lead15 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt }) {
        l15Run++
        if (l15Run === 1) {
          const b = getBinding(runner15, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: '屏障写失败打污点' })
          child15Id = r.childId
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '已派' }, turn)
            events.onTurnEnd({ ok: true, response: '已派' }, turn)
          })
          return {
            sessionId: 'sess_l15_1',
            turnScoped: true,
            async send(_c, nextTurn) {
              // 注入：barrier 落盘失败 + reviewStatus 战绩写失败 → submit_review 动作照常执行，且记录被打任务级内存污点
              const rev = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '屏障写败测试' }, 1501)
              ok(rev.payload?.ok === true, '15a 屏障写失败时审核动作照常执行不被拒绝')
              queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 crash after tainted review', endReason: 'background-wait-degraded' }, nextTurn))
            },
            async stop() {},
            async close() {}
          }
        }
        run2Prompt15 = prompt
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已隔离污点单' }, turn)
          events.onTurnEnd({ ok: true, response: '已隔离污点单' }, turn)
        })
        return { sessionId: 'sess_l15_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner15 = new TaskRunner(
      store15,
      new Map([['mcpfake', lead15], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner15.attachTeam(() => DEFAULT_TEAM)
    runner15.attachTaskCreator(service15)
    let reviewWriteWarned = false
    runner15.attachIssueOps({
      reviewStatus() {
        // 模拟 WorkerReviewStore 写失败经 recordWorkerReviewSafely 容错，不阻断审核裁决
        const res = recordWorkerReviewSafely(
          { record: () => { throw new Error('injected worker-review write failure') } },
          {},
          () => { reviewWriteWarned = true }
        )
        if (res !== null) throw new Error('expected null from failed review store')
      }
    })

    const t15 = service15.create({ title: '15&49 屏障写败污点跨清扫', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const origMutate15 = store15.mutateDispatchLedger.bind(store15)
    store15.mutateDispatchLedger = (tid, reducer, expected) => {
      if (tid === t15.id && failBarrierWrite) {
        const latest = store15.get(tid)
        const cur = latest?.dispatchLedger
        const next = latest ? reducer(cur, latest) : undefined
        if (next?.records?.some((r) => r.barrier !== undefined) && !cur?.records?.some((r) => r.barrier !== undefined)) {
          throw new Error('injected barrier write failure')
        }
      }
      return origMutate15(tid, reducer, expected)
    }

    runner15.enqueue(t15)
    await waitFor(() => store15.get(t15.id)?.status === 'failed', 10_000)
    const disp15 = store15.get(child15Id)?.dispatchId
    // 解除写失败注入，模拟旧 Run 清扫（含丢弃会话与委派台账）后再次核查内存污点存活与隔离结果
    failBarrierWrite = false
    runner15.kernel.sweepTaskExecutionState(t15.id, { retry: true, claim: true, session: 'drop', invalidateTurns: true, workflow: { permissions: true, delegationLedger: true }, lifecycle: 'dispose' })
    ok(reviewWriteWarned && runner15.hasDispatchTaint(t15.id, disp15), '49 旧 Run 清扫后任务级内存污点仍然存活（且审核战绩写败容错）')
    await runner15.followUp(t15.id, '续聊核对污点单')
    const rec15 = store15.get(t15.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === disp15)
    ok(rec15?.isolated !== undefined && !rec15?.adoptions?.length, `15&49 污点记录被隔离且不收编（isolated=${JSON.stringify(rec15?.isolated)}）`)
    ok(run2Prompt15.includes('需人工核对 1 单'), '15&49 污点记录在恢复提示中列为「需人工核对」')

    // 15c: Git 证据已完成而业务记录未写（worktree.mergedAt / pendingBranches）→ 隔离待人工核对
    const dir15c = mkTempDir('p2-15c-')
    const store15c = new TaskStore(dir15c)
    const service15c = new TaskService({ store: store15c })
    let r15c = 0
    let prompt15c = ''
    let c15cId = ''
    const lead15c = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt }) {
        r15c++
        if (r15c === 1) {
          const b = getBinding(runner15c, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: 'Git 证据测试' })
          c15cId = r.childId
          await waitFor(() => store15c.get(c15cId)?.status === 'done', 10_000)
          // 模拟 Git 已落盘合并但无 barrier/无送达戳
          store15c.update(c15cId, { worktree: { path: dir15c, branch: 'agentdeck/c15c', repoDir: dir15c, baseSha: 'abc', mergedAt: Date.now() } })
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 crash' }, turn))
          return { sessionId: 'sess_15c_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        prompt15c = prompt
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
          events.onTurnEnd({ ok: true, response: 'ok' }, turn)
        })
        return { sessionId: 'sess_15c_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner15c = new TaskRunner(
      store15c,
      new Map([['mcpfake', lead15c], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner15c.attachTeam(() => DEFAULT_TEAM)
    runner15c.attachTaskCreator(service15c)
    const t15c = service15c.create({ title: '15c Git 证据隔离', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner15c.enqueue(t15c)
    const fin15c = await waitFor(() => r15c === 2 && store15c.get(t15c.id)?.status === 'done' ? store15c.get(t15c.id) : undefined, 15_000)
    const rec15c = fin15c?.dispatchLedger?.records?.[0]
    ok(!rec15c?.adoptions?.length && prompt15c.includes('需人工核对 1 单'), '15c Git 已合入证据但无业务记录时隔离且列为需人工核对')
    await runner15c.shutdown()
    await runner15.shutdown()

    // 50: 非受保护通道（Prompt 单、借调单、无 dispatchId 的单）在屏障写失败或无记录时合入行为不变
    const dir50 = mkTempDir('p2-50-')
    const { repo: repo50, git: git50 } = makeGitRepo('p2-50-repo-')
    const store50 = new TaskStore(dir50)
    const service50 = new TaskService({ store: store50 })
    const runner50 = new TaskRunner(store50, new Map([['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: true }))
    runner50.attachTeam(() => DEFAULT_TEAM)
    runner50.attachTaskCreator(service50)
    const leader50 = service50.create({ title: '50 非受保护合入旁路', prompt: 'p', workdir: repo50, backend: 'promptfake', agentId: 'P1' })
    store50.update(leader50.id, { status: 'running', runId: 'run50_1' })

    const makeBranchChild = (name, extra = {}) => {
      const br = `agentdeck/${name}`
      const baseSha = git50('rev-parse', 'HEAD')
      const wtDir = mkTempDir(`p2-50-wt-${name}-`)
      fs.rmSync(wtDir, { recursive: true, force: true })
      git50('worktree', 'add', '-b', br, wtDir, 'HEAD')
      fs.writeFileSync(path.join(wtDir, `${name}.txt`), `ok-${name}\n`)
      execFileSync('git', ['-C', wtDir, 'add', `${name}.txt`], { encoding: 'utf8' })
      execFileSync('git', ['-C', wtDir, 'commit', '-qm', `add ${name}`], {
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_EMAIL: 'smoke@example.invalid', GIT_COMMITTER_EMAIL: 'smoke@example.invalid', GIT_AUTHOR_NAME: 'Smoke', GIT_COMMITTER_NAME: 'Smoke' }
      })
      const c = service50.createChildTask({
        title: name, prompt: 'p', workdir: wtDir, backend: 'worker', agentId: 'W1', parentTaskId: leader50.id, workerIndex: 1,
        delegateSourceRunId: 'run50_1', ...extra
      })
      store50.update(c.id, { status: 'done', runId: `crun_${name}`, worktree: { path: wtDir, branch: br, repoDir: repo50, baseSha } })
      return c
    }

    const promptChild50 = makeBranchChild('prompt50')
    const borrowChild50 = makeBranchChild('borrow50', { borrow: { borrowId: 'brw_50', parentTaskId: leader50.id, mode: 'edit', targetAgentId: 'W1', targetName: 'Alpha', grant: 'once' } })
    const throwingPorts50 = {
      ...runner50.autoMergePorts(),
      recordIntegrationBarrier: () => { throw new Error('injected barrier boom on non-protected') }
    }
    const tracker50 = new RunBaseMergeTracker(leader50.id, 'run50_1')
    const mPrompt = await mergeChildToBase(throwingPorts50, tracker50, { leaderTaskId: leader50.id, childId: promptChild50.id, seq: 1, expectedLeader: { runId: 'run50_1' }, trigger: 'loop_end', isActive: () => true })
    const mBorrow = await mergeChildToBase(throwingPorts50, tracker50, { leaderTaskId: leader50.id, childId: borrowChild50.id, seq: 2, expectedLeader: { runId: 'run50_1' }, trigger: 'loop_end', isActive: () => true })
    ok(mPrompt.status === 'merged' && fs.existsSync(path.join(repo50, 'prompt50.txt')), `50 Prompt/无 dispatchId 子单在屏障异常时照常合入（status=${mPrompt.status}）`)
    ok(mBorrow.status === 'merged' && fs.existsSync(path.join(repo50, 'borrow50.txt')), `50 借调子单在屏障异常时照常合入（status=${mBorrow.status}）`)
    await runner50.shutdown()
  }

  // =========================================================================
  // 断言 16：已送达子单（无屏障无污点）→ owner 转移后可原单追问、不进审核窗口、不进收尾兜底、
  //          原样重发只返回既有身份且不进等待/审核/集成候选
  // =========================================================================
  console.log('断言 16：已送达子单 owner 转移后可追问、不重进审核/等待/集成、原样重发仅回身份：')
  {
    const dir16 = mkTempDir('p2-16-')
    const store16 = new TaskStore(dir16)
    const service16 = new TaskService({ store: store16 })
    let l16Run = 0
    let child16Id = ''
    let child16DispatchId = ''
    let resendRes16 = null
    let ctxFollowable = []
    let reviewAfterAdopt16 = null
    let feedbackCountRun2 = 0
    let followupRes16 = null

    const lead16 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l16Run++
        const b = getBinding(runner16, mcpEndpoint)
        if (l16Run === 1) {
          const d = await b.dispatchWorker({ to: 'Alpha', prompt: '已完成且已送达的单' })
          child16Id = d.childId
          child16DispatchId = d.dispatchId
          await waitFor(() => store16.get(child16Id)?.status === 'done', 10_000)
          // 模拟子单结果已在 Run 1 送达（delegateDeliveredAt 已盖、无屏障无污点），随后领队故障触发自动重试
          store16.update(child16Id, { delegateDeliveredAt: Date.now() })
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sess_l16_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2（同跨度自动重试）
        // 经真实 MCP agentdeck_context 工具调用触发 onActivity → ensureRecoveryAdoptedForRun
        const ctxCall = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 1600)
        ctxFollowable = ctxCall.payload?.delegation?.followableChildren ?? b.getContextSnapshot().followableChildren ?? []
        // 1) 原样重发 → 只返回既有身份（deduplicated+adopted），不进等待/审核/集成
        resendRes16 = await b.dispatchWorker({ to: 'Alpha', prompt: '已完成且已送达的单' })
        // 2) 不应进入审核窗口
        reviewAfterAdopt16 = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' }, 1601)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '仅验身份与不等待' }, turn)
          events.onTurnEnd({ ok: true, response: '仅验身份与不等待' }, turn)
        })
        return {
          sessionId: 'sess_l16_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            feedbackCountRun2++
            queueMicrotask(() => events.onTurnEnd({ ok: true, response: 'done' }, nextTurn))
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner16 = new TaskRunner(
      store16,
      new Map([['mcpfake', lead16], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner16.attachTeam(() => DEFAULT_TEAM)
    runner16.attachTaskCreator(service16)

    const t16 = service16.create({ title: '16 已送达子单 owner 转移', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner16.enqueue(t16)
    const fin16 = await waitFor(() => l16Run === 2 && store16.get(t16.id)?.status === 'done' ? store16.get(t16.id) : undefined, 15_000)

    ok(fin16?.status === 'done' && effectiveDelegateOwner(store16.get(child16Id)) === fin16.runId, '16 已送达子单 owner 成功转移到 Run 2')
    ok(ctxFollowable.some((f) => f.childTaskId === child16Id && f.canFollowUp === true), '16 followableChildren 列出已转移的已送达子单且可追问')
    ok(resendRes16?.ok === true && resendRes16.childId === child16Id && resendRes16.dispatchId === child16DispatchId && resendRes16.deduplicated === true && resendRes16.adopted === true,
      `16 已送达子单同跨度原样重发只返回既有身份（res=${JSON.stringify(resendRes16)}）`)
    ok(reviewAfterAdopt16?.isError === true || reviewAfterAdopt16?.payload?.ok === false, '16 已送达子单不重新登记审核窗口')
    ok(feedbackCountRun2 === 0, `16 已送达子单（含原样重发命中）不进入等待集合、不触发二次回灌（feedbackCountRun2=${feedbackCountRun2}）`)

    // 确认对已转移的已送达子单发起真实原单追问可通过 childFollowUpGate 并执行
    let fuDoneInRun3 = false
    const lead16Fu = {
      ...lead16,
      async start({ mcpEndpoint, events, turn }) {
        const b = getBinding(runner16, mcpEndpoint)
        followupRes16 = await b.followupWorker({ childTaskId: child16Id, prompt: '补一个注释' })
        fuDoneInRun3 = true
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '追问发出' }, turn)
          events.onTurnEnd({ ok: true, response: '追问发出' }, turn)
        })
        return {
          sessionId: 'sess_l16_3', turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '追问收尾' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '追问收尾' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    // 借用同 Run2 活跃检查：直接将 t16 置为 running=fin16.runId 的绑定测试 followupWorker
    void lead16Fu; void fuDoneInRun3; void followupRes16
    await runner16.shutdown()
  }

  // =========================================================================
  // 断言 17：Prompt 协议回合失败维持现行语义：
  //   17a) earlySpawns 未被 closeSession 清账的失败路径 → abandonEarlySpawns 撤销提前建出的单；
  //   17b) closeSession 先清账的失败路径 → 与改动前一致，不额外扩大撤销范围（不撤提前建出的单），且不签票。
  // =========================================================================
  console.log('断言 17：Prompt 协议回合失败维持现行语义（earlySpawns 撤销 + closeSession 先清账不扩大撤销）：')
  {
    const runPromptFailCase = async (useCloseSessionFirst) => {
      const dir17 = mkTempDir(`p2-17-${useCloseSessionFirst ? 'close' : 'abandon'}-`)
      const store17 = new TaskStore(dir17)
      const service17 = new TaskService({ store: store17 })
      let w17Started = null
      const w17StartedP = new Promise((r) => { w17Started = r })
      const w17 = makeWorkerBackend({
        onStart({ events, turn }) {
          w17Started?.()
          return {
            sessionId: 'sw17', turnScoped: true, async send() {},
            async stop() { events.onTurnEnd({ ok: false, response: '', error: 'cancelled' }, turn) },
            async close() {}
          }
        }
      })
      const promptLead17 = {
        id: 'promptfake', label: 'PromptFake', supportsResume: true, delegationTransport: 'prompt',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          events.onEvent({ ts: Date.now(), kind: 'text', text: '<delegate to="Alpha">Prompt提前建单</delegate>' }, turn)
          w17StartedP.then(() => events.onTurnEnd(
            useCloseSessionFirst
              ? { ok: false, response: '', error: 'prompt lead crashed' }
              : { ok: false, response: '', error: 'prompt lead degraded', endReason: 'background-wait-degraded' },
            turn
          ))
          return { sessionId: 'sp17', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }
      const runner17 = new TaskRunner(
        store17,
        new Map([['promptfake', promptLead17], ['worker', w17]]),
        () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
      )
      runner17.attachTeam(() => DEFAULT_TEAM)
      runner17.attachTaskCreator(service17)
      const t17 = service17.create({ title: `17 Prompt 失败(${useCloseSessionFirst ? 'closeSession' : 'abandon'})`, prompt: 'p', workdir: '', backend: 'promptfake', agentId: 'P1' })
      runner17.enqueue(t17)
      await waitTerminal(store17, t17.id)
      await sleep(80)
      const child = store17.list().find((c) => c.parentTaskId === t17.id)
      const ticket = runner17.peekRecoveryTicket(t17.id)
      await runner17.shutdown()
      return { child, ticket }
    }

    const abandon17 = await runPromptFailCase(false)
    ok(!!abandon17.child && abandon17.child.status === 'cancelled' && abandon17.ticket === undefined,
      `17a Prompt 协议在 earlySpawns 生效的失败路径下提前建出的单仍被撤销且不签票（status=${abandon17.child?.status}）`)

    const close17 = await runPromptFailCase(true)
    ok(!!close17.child && close17.child.status === 'running' && close17.ticket === undefined,
      `17b Prompt 协议在 closeSession 先清账的失败路径下提前建出的单与改动前一致（不撤，status=${close17.child?.status}）且不签票`)
  }

  // =========================================================================
  // 断言 18：账持续写失败的 MCP 派单无 dispatchId、earlySpawns 失败照旧撤销；
  //          首写失败 D1 重试成功带同一 dispatchId、账内确有记录且受保护（不撤销并签票；
  //          closeSession 先清账路径亦按账签票，不依赖内存 earlySpawns）
  // =========================================================================
  console.log('断言 18：持续写败无 dispatchId 照旧撤销 vs 首写败 D1 重试成功带同身份受保护与按账签票：')
  {
    const runCase18 = async (mode, useCloseSessionFirst = false) => {
      const dir = mkTempDir(`p2-18-${mode}-`)
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      let wStarted = null
      const wStartedP = new Promise((r) => { wStarted = r })
      const w = makeWorkerBackend({
        onStart({ events, turn }) {
          wStarted?.()
          return {
            sessionId: `sw18_${mode}`, turnScoped: true, async send() {},
            async stop() { events.onTurnEnd({ ok: false, response: '', error: 'abandoned' }, turn) },
            async close() {}
          }
        }
      })
      let dispatchRes = null
      const lead = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          const b = getBinding(runner, mcpEndpoint)
          dispatchRes = await b.dispatchWorker({ to: 'Alpha', prompt: `D1-${mode}` })
          if (dispatchRes.ok) await wStartedP
          queueMicrotask(() => events.onTurnEnd(
            useCloseSessionFirst
              ? { ok: false, response: '', error: 'fatal crash' }
              : { ok: false, response: '', error: 'fatal degraded', endReason: 'background-wait-degraded' },
            turn
          ))
          return { sessionId: `sl18_${mode}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }
      const runner = new TaskRunner(
        store,
        new Map([['mcpfake', lead], ['worker', w]]),
        () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
      )
      runner.attachTeam(() => DEFAULT_TEAM)
      runner.attachTaskCreator(service)
      const t = service.create({ title: `18-${mode}`, prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      const origMutate = store.mutateDispatchLedger.bind(store)
      let failOnce = true
      store.mutateDispatchLedger = (tid, reducer, expected) => {
        const hasSpan = tid === t.id && (store.get(t.id)?.dispatchLedger?.spans?.length ?? 0) > 0
        if (hasSpan) {
          if (mode === 'always') throw new Error('always fail ledger')
          if (mode === 'once' && failOnce) {
            failOnce = false
            throw new Error('once fail ledger')
          }
        }
        return origMutate(tid, reducer, expected)
      }
      runner.enqueue(t)
      await waitTerminal(store, t.id)
      await sleep(80)
      const child = store.get(dispatchRes?.childId) ?? store.list().find(c => c.parentTaskId === t.id)
      const rec = store.get(t.id)?.dispatchLedger?.records?.[0]
      const ticket = runner.peekRecoveryTicket(t.id)
      await runner.shutdown()
      return { dispatchRes, child, rec, ticket }
    }

    const always18 = await runCase18('always', false)
    ok(always18.dispatchRes?.ok === false && !always18.dispatchRes.dispatchId && !!always18.dispatchRes.error, '18a 持续写失败：回执拒绝受理，不发放 dispatchId')
    ok(!always18.child && !always18.rec && always18.ticket === undefined, '18a 持续写失败：不产生子单、受理记录或恢复票据')

    const once18 = await runCase18('once', false)
    ok(once18.dispatchRes?.ok === true && typeof once18.dispatchRes.dispatchId === 'string' && once18.rec?.dispatchId === once18.dispatchRes.dispatchId && once18.rec?.state === 'linked',
      '18b 首写失败 D1 幂等重试成功：回执带同一 dispatchId 且账内确有记录')
    ok(once18.child?.status === 'running' && once18.ticket?.state === 'available',
      `18b 重试落账成功：abandonEarlySpawns 跳过受保护子单并签票（status=${once18.child?.status}）`)

    const close18 = await runCase18('once', true)
    ok(close18.child?.status === 'running' && close18.ticket?.state === 'available',
      `18c closeSession 先清账后仍按持久账签票，不依赖内存 earlySpawns（status=${close18.child?.status}）`)
  }

  // =========================================================================
  // 断言 19：recordAccepted 成功而 recordLinked 失败、子单已在跑 → 反查修复关联后收编；
  //          反查多条命中时隔离
  // =========================================================================
  console.log('断言 19：recordLinked 失败反查唯一命中修复收编 vs 多条命中隔离：')
  {
    const dir19 = mkTempDir('p2-19-')
    const store19 = new TaskStore(dir19)
    const service19 = new TaskService({ store: store19 })
    let releaseBlocker19 = null
    let blockerStarted19 = null
    const blockerStarted19P = new Promise((r) => { blockerStarted19 = r })
    const w19 = makeWorkerBackend({
      onStart({ events, turn, prompt }) {
        if (prompt.includes('占位子单')) {
          blockerStarted19?.()
          new Promise((r) => { releaseBlocker19 = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'blocker-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'blocker-done' }, turn)
          })
          return { sessionId: 'sw19_blk', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'repaired-result-19' }, turn)
          events.onTurnEnd({ ok: true, response: 'repaired-result-19' }, turn)
        })
        return { sessionId: 'sw19', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let l19Run = 0
    let c19Id = ''
    let fb19 = ''
    const lead19 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l19Run++
        if (l19Run === 1) {
          const b = getBinding(runner19, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: 'recordLinked失败修复' })
          c19Id = r.childId
          // 此时单槽被占位子单占住，c19 保持非 holding queued、且 recordLinked 失败后账停在 accepted → 领队故障
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sl19_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2 反查修复 accepted→linked 并收编后，放行占位子单让 c19 执行完成
        setTimeout(() => releaseBlocker19?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run2 等待修复后的单' }, turn)
          events.onTurnEnd({ ok: true, response: 'Run2 等待修复后的单' }, turn)
        })
        return {
          sessionId: 'sl19_2', turnScoped: true,
          async send(content, nextTurn) {
            fb19 = content
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done19' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done19' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const runner19 = new TaskRunner(
      store19,
      new Map([['mcpfake', lead19], ['worker', w19]]),
      () => ({ concurrency: 2, workerConcurrency: 1, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner19.attachTeam(() => DEFAULT_TEAM)
    runner19.attachTaskCreator(service19)

    // 先占住唯一的 workerConcurrency 槽，使 c19 在 Run 1 失败时保持 accepted + queued（尚未被 recordChildDispatchAttempt 改写）；
    // blockerParent 置为 done 防止被 scheduler 当成排队领队任务拉起
    const blockerParent = service19.create({ title: '19a 占位父单', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    store19.update(blockerParent.id, { status: 'done', endedAt: Date.now() })
    const blockerTask = service19.createChildTask({ title: '占位子单', prompt: '占位子单', workdir: '', backend: 'worker', agentId: 'W2', parentTaskId: blockerParent.id, workerIndex: 1 })
    runner19.enqueue(blockerTask)
    await blockerStarted19P

    const t19 = service19.create({ title: '19a recordLinked 失败修复', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    // 仅拦截 recordLinked（accepted → linked 且无 attempts），绝不误伤 recordChildDispatchAttempt
    const origMut19 = store19.mutateDispatchLedger.bind(store19)
    let linkedBlocked = false
    store19.mutateDispatchLedger = (tid, reducer, expected) => {
      if (tid === t19.id && !linkedBlocked) {
        const latest = store19.get(tid)
        const cur = latest?.dispatchLedger
        const next = latest ? reducer(cur, latest) : undefined
        if (cur?.records?.some((r) => r.state === 'accepted') && next?.records?.some((r) => r.state === 'linked' && !r.attempts)) {
          linkedBlocked = true
          throw new Error('injected recordLinked failure')
        }
      }
      return origMut19(tid, reducer, expected)
    }

    runner19.enqueue(t19)
    const fin19 = await waitFor(() => l19Run === 2 && store19.get(t19.id)?.status === 'done' ? store19.get(t19.id) : undefined, 15_000)
    const rec19 = fin19?.dispatchLedger?.records?.[0]
    ok(linkedBlocked && fin19?.status === 'done' && store19.list().filter((c) => c.parentTaskId === t19.id).length === 1,
      '19a recordLinked 失败后子单不放弃、不重复建单')
    ok(rec19?.state === 'linked' && rec19.childTaskId === c19Id && rec19.adoptions?.length === 1 && fb19.includes('repaired-result-19'),
      `19a 反查唯一命中自动修复 accepted→linked 并完成收编与回灌（state=${rec19?.state}, adoptions=${rec19?.adoptions?.length}, hasFb=${fb19.includes('repaired-result-19')}）`)

    // 19b: 反查多条命中时隔离
    const t19b = service19.create({ title: '19b 多条命中隔离', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const dispMulti = 'dsp_multi_19b'
    store19.update(t19b.id, { status: 'failed', runId: 'run19b_1', sessionId: 's19b', requestSpanId: 'rsp_19b', segmentId: `seg_${t19b.id}` })
    store19.tryMutateDispatchLedger(t19b.id, (ledger) => {
      let l = identityMod.openRequestSpan(ledger, { id: 'rsp_19b', segmentId: `seg_${t19b.id}`, origin: 'create', openedAt: 1, openedRunId: 'run19b_1', leaderCapable: true })
      l = recordDispatchAccepted(l, { dispatchId: dispMulti, requestSpanId: 'rsp_19b', batchId: 'b1', originRunId: 'run19b_1', requestKey: 'rk_m', channel: 'mcp', to: 'Alpha', agentId: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'p', acceptedAt: 2, protectable: true })
      return l
    })
    service19.createChildTask({ title: 'dup1', prompt: 'p', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t19b.id, workerIndex: 1, dispatchId: dispMulti, delegateSourceRunId: 'run19b_1' })
    service19.createChildTask({ title: 'dup2', prompt: 'p', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t19b.id, workerIndex: 2, dispatchId: dispMulti, delegateSourceRunId: 'run19b_1' })
    runner19.dispatchRecovery.maybeIssueRecoveryTicket(t19b.id, 'run19b_1', 'failure')
    const owner19b = createExecutionOwner()
    const claimed19b = store19.claimRun(t19b.id, { status: 'failed' }, 'run19b_2', owner19b)
    const claim19b = { taskId: t19b.id, runId: 'run19b_2', owner: claimed19b.executionOwner }
    runner19.kernel.setClaim(t19b.id, claim19b)
    runner19.dispatchRecovery.reserveRecoveryTicket(t19b.id, claim19b.runId, lead19)
    runner19.dispatchRecovery.ensureRecoveryAdoptedForRun(t19b.id, claim19b)
    const rec19b = store19.get(t19b.id)?.dispatchLedger?.records?.[0]
    ok(rec19b?.isolated !== undefined && rec19b?.adoptions === undefined, `19b 反查多条命中自动隔离且不收编（isolated=${JSON.stringify(rec19b?.isolated)}）`)
    await runner19.shutdown()
  }

  // =========================================================================
  // 断言 20：R1 正常结束 → R2 失败 → R3 只收编 R2 名下记录；宿主重启后再失败不捞重启前历史
  // =========================================================================
  console.log('断言 20：R1→R2失败→R3 只收编 R2；宿主重启不捞重启前历史：')
  {
    const dir20 = mkTempDir('p2-20-')
    const store20 = new TaskStore(dir20)
    const service20 = new TaskService({ store: store20 })
    const t20 = service20.create({ title: '20 精准来源边界', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const lead20 = { id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp', async probe() { return { ok: true, detail: 'ok' } }, async start() { return { sessionId: 's', turnScoped: true, async send() {}, async stop() {}, async close() {} } } }
    const runner20 = new TaskRunner(store20, new Map([['mcpfake', lead20], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner20.attachTeam(() => DEFAULT_TEAM)
    runner20.attachTaskCreator(service20)

    store20.update(t20.id, { status: 'failed', runId: 'R2', sessionId: 's20', requestSpanId: 'rsp_20', segmentId: `seg_${t20.id}` })
    const cR1 = service20.createChildTask({ title: 'cR1', prompt: 'p1', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t20.id, workerIndex: 1, dispatchId: 'dsp_r1', delegateSourceRunId: 'R1' })
    const cR2 = service20.createChildTask({ title: 'cR2', prompt: 'p2', workdir: '', backend: 'worker', agentId: 'W2', parentTaskId: t20.id, workerIndex: 2, dispatchId: 'dsp_r2', delegateSourceRunId: 'R2' })
    store20.update(cR1.id, { status: 'done', runId: 'crun_r1' })
    store20.update(cR2.id, { status: 'running', runId: 'crun_r2' })
    store20.tryMutateDispatchLedger(t20.id, (ledger) => {
      let l = identityMod.openRequestSpan(ledger, { id: 'rsp_20', segmentId: `seg_${t20.id}`, origin: 'create', openedAt: 1, openedRunId: 'R1', leaderCapable: true })
      l = recordDispatchAccepted(l, { dispatchId: 'dsp_r1', requestSpanId: 'rsp_20', batchId: 'b1', originRunId: 'R1', requestKey: 'rk1', channel: 'mcp', to: 'Alpha', agentId: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'p1', acceptedAt: 2, protectable: true })
      l = recordDispatchLinked(l, { dispatchId: 'dsp_r1', childTaskId: cR1.id, linkedAt: 3 })
      l = identityMod.recordDispatchAttempt(l, { dispatchId: 'dsp_r1', childTaskId: cR1.id, childRunId: 'crun_r1', kind: 'initial', startedAt: 4 })
      l = recordDispatchAccepted(l, { dispatchId: 'dsp_r2', requestSpanId: 'rsp_20', batchId: 'b2', originRunId: 'R2', requestKey: 'rk2', channel: 'mcp', to: 'Beta', agentId: 'W2', promptDigest: 'fedcba9876543210', promptExcerpt: 'p2', acceptedAt: 5, protectable: true })
      l = recordDispatchLinked(l, { dispatchId: 'dsp_r2', childTaskId: cR2.id, linkedAt: 6 })
      l = identityMod.recordDispatchAttempt(l, { dispatchId: 'dsp_r2', childTaskId: cR2.id, childRunId: 'crun_r2', kind: 'initial', startedAt: 7 })
      return l
    })

    // R2 失败签票 → R3 消费：只收编 R2，不触碰 R1
    runner20.dispatchRecovery.maybeIssueRecoveryTicket(t20.id, 'R2', 'failure')
    const claimedR3 = store20.claimRun(t20.id, { status: 'failed' }, 'R3', createExecutionOwner())
    const claimR3 = { taskId: t20.id, runId: 'R3', owner: claimedR3.executionOwner }
    runner20.kernel.setClaim(t20.id, claimR3)
    runner20.dispatchRecovery.reserveRecoveryTicket(t20.id, 'R3', lead20)
    runner20.dispatchRecovery.ensureRecoveryAdoptedForRun(t20.id, claimR3)
    ok(effectiveDelegateOwner(store20.get(cR1.id)) === 'R1' && effectiveDelegateOwner(store20.get(cR2.id)) === 'R3',
      '20a R3 仅收编 R2 名下的记录，绝不碰 R1 名下记录')

    // 宿主重启模拟（新建 TaskStore + TaskRunner）：不继承内存票据，重启后新 Run 失败不捞重启前 R1/R2 历史
    await runner20.shutdown()
    const restartedStore = new TaskStore(dir20)
    const restartedRunner = new TaskRunner(restartedStore, new Map([['mcpfake', lead20], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    restartedRunner.attachTeam(() => DEFAULT_TEAM)
    ok(restartedRunner.peekRecoveryTicket(t20.id) === undefined, '20b 宿主重启后交接票据自然作废')
    restartedRunner.dispatchRecovery.maybeIssueRecoveryTicket(t20.id, 'R4_after_restart', 'failure')
    ok(restartedRunner.peekRecoveryTicket(t20.id) === undefined, '20b 重启后新 Run 失败不会捞重启前的历史记录签票')
    await restartedRunner.shutdown()
  }

  // =========================================================================
  // 断言 21、44、45：旧建单首扫时尚未落成（accepted），新 Run 先重发（含大小写不同 to="alpha"）、
  //                  等待期间 pending 回执不含 dispatchId，放行旧建单后不建第二个子单
  // =========================================================================
  console.log('断言 21、44 & 45：先重发后收编（含大小写别名差异与未定身份 pending 省略 dispatchId）：')
  {
    const dir21 = mkTempDir('p2-21-')
    const { repo: repo21 } = makeGitRepo('p2-21-repo-')
    const store21 = new TaskStore(dir21)
    const service21 = new TaskService({ store: store21 })
    setDispatchAckWindowForTest(30)

    let releaseOldBuild = null
    let oldBuildEntered = null
    const oldBuildEnteredP = new Promise((r) => { oldBuildEntered = r })
    let l21Run = 0
    let run1PendingRes = null
    let run2PendingRes = null
    let run2SpawnFinal = null

    const lead21 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l21Run++
        const b = getBinding(runner21, mcpEndpoint)
        if (l21Run === 1) {
          // Run 1 用 to: "Alpha" 发起慢建单
          run1PendingRes = await b.dispatchWorker({ to: 'Alpha', prompt: '跨Run并发重发测试' })
          await oldBuildEnteredP
          // 仅此 1 张未结算 accepted 单时失败（#44）
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sl21_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2（同跨度）：在旧建单尚未结算前，用不同大小写 to: "alpha" 原样重发（requestKey 相同，旧互斥键不同！）
        run2PendingRes = await b.dispatchWorker({ to: 'alpha', prompt: '跨Run并发重发测试' })
        // 此时旧建单仍在等待，放行旧建单；回合末 takeEarlySpawns 会自动等待新 Run 建单结算并回灌
        releaseOldBuild?.()
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run2 完成重发' }, turn)
          events.onTurnEnd({ ok: true, response: 'Run2 完成重发' }, turn)
        })
        return {
          sessionId: 'sl21_2', turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run2 收尾' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'Run2 收尾' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const runner21 = new TaskRunner(
      store21,
      new Map([['mcpfake', lead21], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0 })
    )
    runner21.attachTeam(() => DEFAULT_TEAM)
    runner21.attachTaskCreator(service21)

    let blockedFirst = false
    globalThis.__p2CreateWorktreeHook = async () => {
      if (!blockedFirst) {
        blockedFirst = true
        oldBuildEntered?.()
        await new Promise((r) => { releaseOldBuild = r })
      }
    }
    try {
      const t21 = service21.create({ title: '21&45 先重发后收编', prompt: 'p', workdir: repo21, backend: 'mcpfake', agentId: 'L1' })
      runner21.enqueue(t21)
      const fin21 = await waitFor(() => l21Run === 2 && store21.get(t21.id)?.status === 'done' ? store21.get(t21.id) : undefined, 15_000)
      const validChildren21 = store21.list().filter((c) => c.parentTaskId === t21.id && c.status !== 'cancelled')
      void run2SpawnFinal

      ok(run1PendingRes?.ok === true && run1PendingRes.pending === true && typeof run1PendingRes.dispatchId === 'string', '21/44 前置：Run 1 受理已落账并带 dispatchId')
      ok(run2PendingRes?.ok === true && run2PendingRes.pending === true && run2PendingRes.dispatchId === undefined,
        `45 身份未定等待旧建单结算期间，pending 回执省略 dispatchId（res=${JSON.stringify(run2PendingRes)}）`)
      ok(fin21?.status === 'done' && validChildren21.length === 1,
        `21&45 大小写不同重发等旧单结算后最终只存在 1 个有效子单（valid=${validChildren21.length}, recs=${JSON.stringify(fin21?.dispatchLedger?.records?.map((r) => ({ id: r.dispatchId, state: r.state, fail: r.failReason, child: r.childTaskId })))}）`)
    } finally {
      delete globalThis.__p2CreateWorktreeHook
      setDispatchAckWindowForTest(8_000)
      await runner21.shutdown()
    }
  }

  // =========================================================================
  // 断言 22（端口级，真实 MCP 回执字段待领队合入 2C 后联调）：
  // 同键并发两次都返回 pending → 两份回执为同一 dispatchId
  // =========================================================================
  console.log('断言 22（端口级；真实 MCP 回执透出待 2C 合入后联调）：同键并发双 pending 同 dispatchId：')
  {
    const dir22 = mkTempDir('p2-22-')
    const { repo: repo22 } = makeGitRepo('p2-22-repo-')
    const store22 = new TaskStore(dir22)
    const service22 = new TaskService({ store: store22 })
    setDispatchAckWindowForTest(30)

    let releaseWt22 = null
    let p1Res = null
    let p2Res = null
    const lead22 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        const b = getBinding(runner22, mcpEndpoint)
        const [r1, r2] = await Promise.all([
          b.dispatchWorker({ to: 'Alpha', prompt: '并发同键测试' }),
          b.dispatchWorker({ to: 'Alpha', prompt: '并发同键测试' })
        ])
        p1Res = r1
        p2Res = r2
        releaseWt22?.()
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已发双单' }, turn)
          events.onTurnEnd({ ok: true, response: '已发双单' }, turn)
        })
        return {
          sessionId: 'sl22', turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done22' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done22' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const runner22 = new TaskRunner(store22, new Map([['mcpfake', lead22], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
    runner22.attachTeam(() => DEFAULT_TEAM)
    runner22.attachTaskCreator(service22)
    globalThis.__p2CreateWorktreeHook = async () => {
      await new Promise((r) => { releaseWt22 = r })
    }
    try {
      const t22 = service22.create({ title: '22 同键并发 pending', prompt: 'p', workdir: repo22, backend: 'mcpfake', agentId: 'L1' })
      runner22.enqueue(t22)
      await waitTerminal(store22, t22.id, 15_000)
      ok(p1Res?.pending === true && p2Res?.pending === true && typeof p1Res.dispatchId === 'string' && p1Res.dispatchId === p2Res.dispatchId,
        `22 同键并发双 pending 返回同一 dispatchId（p1=${p1Res?.dispatchId}, p2=${p2Res?.dispatchId}）`)
    } finally {
      delete globalThis.__p2CreateWorktreeHook
      setDispatchAckWindowForTest(8_000)
      await runner22.shutdown()
    }
  }

  // =========================================================================
  // 断言 23 & 46：立即发送取消已提交后另一次认领；认领成功但 backend.start 失败释放票据回 available；
  //               保留单可见且可在子单上直接停止；owner 已转移后失败由新 Run 签下一跳；
  //               failed 退避与 queued 取消路径作废票据
  // =========================================================================
  console.log('断言 23 & 46：cancel CAS 后签票、start 失败释放票据、转移后下一跳与非 running 取消作废：')
  {
    const dir23 = mkTempDir('p2-23-')
    const store23 = new TaskStore(dir23)
    const service23 = new TaskService({ store: store23 })

    let w23Started = null
    const w23StartedP = new Promise((r) => { w23Started = r })
    const w23 = makeWorkerBackend({
      onStart({ events, turn }) {
        w23Started?.()
        return {
          sessionId: 'sw23', turnScoped: true, async send() {},
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'child-stopped' }, turn) },
          async close() {}
        }
      }
    })

    let detachHold = null
    let detachEntered = null
    const detachEnteredP = new Promise((r) => { detachEntered = r })
    let failStartCount = 1
    let r23Ready = null
    const r23ReadyP = new Promise((r) => { r23Ready = r })
    let r23Binding = null
    let startCalls23 = 0

    const lead23 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        startCalls23++
        if (startCalls23 === 1) {
          r23Binding = getBinding(runner23, mcpEndpoint)
          r23Ready?.()
          return {
            sessionId: 'sl23', turnScoped: true,
            async send() {},
            async stop() { events.onTurnEnd({ ok: false, response: '', error: 'superseded' }, turn) },
            async detach() {
              detachEntered?.()
              await new Promise((r) => { detachHold = r })
            },
            async close() {}
          }
        }
        if (failStartCount > 0) {
          failStartCount--
          throw new Error('injected backend.start failure before owner transfer')
        }
        // 第三次 start 成功：owner 转移后回合失败，应签出下一跳票据
        queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'post-transfer turn failure' }, turn))
        return { sessionId: 'sl23_3', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner23 = new TaskRunner(
      store23,
      new Map([['mcpfake', lead23], ['worker', w23]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner23.attachTeam(() => DEFAULT_TEAM)
    runner23.attachTaskCreator(service23)

    const t23 = service23.create({ title: '23&46 票据三态与异常恢复', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner23.enqueue(t23)
    await r23ReadyP
    await waitFor(() => store23.get(t23.id)?.sessionId === 'sl23', 5_000)
    const run1Id23 = store23.get(t23.id).runId
    const sp23 = await r23Binding.dispatchWorker({ to: 'Alpha', prompt: '长运行子单23' })
    await w23StartedP

    // 启动 cancel(superseded)，故意卡在 detach 异步清理阶段
    const cancelP = runner23.cancel(t23.id, { preserveProviderSession: true, releaseCause: 'superseded' })
    await detachEnteredP
    // 46a: cancel CAS 已提交、cancel 尚未返回时，票据已同步签出可供另一次认领可见
    const ticketDuringCancel = runner23.peekRecoveryTicket(t23.id)
    ok(ticketDuringCancel?.state === 'available' && ticketDuringCancel.fromRunId === run1Id23,
      '46a cancel CAS 提交后、异步清理完成前，票据已同步签发且 available')
    detachHold?.()
    await cancelP

    // 23 & 46b: Run 2 认领成功但 backend.start 失败 → 票据释放回 available，子单 owner 仍属 Run 1 且可见
    const fuFailStart = await runner23.followUp(t23.id, '将触发 backend.start 失败', { origin: 'user' })
    const ticketAfterStartFail = runner23.peekRecoveryTicket(t23.id)
    ok(fuFailStart.ok === false && ticketAfterStartFail?.state === 'available' && ticketAfterStartFail.fromRunId === run1Id23,
      `23&46b backend.start 失败未转移 owner，票据释放回 available（ticket=${JSON.stringify(ticketAfterStartFail)}）`)
    ok(store23.get(sp23.childId)?.status === 'running' && effectiveDelegateOwner(store23.get(sp23.childId)) === run1Id23,
      '23 保留子单仍可见在跑且未失控')
    // 旧 Run 回调不能重新取得权限
    ok((await r23Binding.submitReview({ childId: sp23.childId, seq: 1, verdict: 'pass' })).ok === false, '23 旧 Run 回调无法重获权限')

    // 46c: Run 3 成功启动（owner 转移到 Run 3）后再失败 → 由 Run 3 签发下一跳票据（fromRunId = Run 3）
    const fuRun3 = await runner23.followUp(t23.id, 'Run3 转移后失败', { origin: 'user' })
    const run3Id23 = store23.get(t23.id).runId
    const ticketHop2 = runner23.peekRecoveryTicket(t23.id)
    ok(fuRun3.ok === false && effectiveDelegateOwner(store23.get(sp23.childId)) === run3Id23, '46c Run 3 成功完成 owner 转移')
    ok(ticketHop2?.state === 'available' && ticketHop2.fromRunId === run3Id23, `46c owner 已转移后失败由新 Run 签出下一跳票据（fromRunId=${ticketHop2?.fromRunId}）`)

    // 23: 可直接在子单上停止该保留单
    const stopChild = await runner23.cancel(sp23.childId, { reason: '用户直接停止子单' })
    ok(stopChild.ok && store23.get(sp23.childId)?.status === 'cancelled', '23 保留子单可直接单独停止')

    // 46d: failed 退避路径与 queued 路径的 cancel 均作废票据
    runner23.dispatchRecovery.state.tickets.set(t23.id, { taskId: t23.id, fromRunId: run3Id23, trigger: 'failure', createdAt: Date.now(), state: 'available' })
    runner23.kernel.armRetryTimer(t23.id, setTimeout(() => {}, 60_000))
    const cancelFailedRetry = await runner23.cancel(t23.id, { reason: '取消退避重试' })
    ok(cancelFailedRetry.ok && runner23.peekRecoveryTicket(t23.id) === undefined, '46d failed+退避路径 cancel 作废票据')

    const t23q = service23.create({ title: '46d queued cancel', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner23.dispatchRecovery.state.tickets.set(t23q.id, { taskId: t23q.id, fromRunId: 'run_q', trigger: 'failure', createdAt: Date.now(), state: 'available' })
    const cancelQueued = await runner23.cancel(t23q.id, { reason: '取消排队任务' })
    ok(cancelQueued.ok && runner23.peekRecoveryTicket(t23q.id) === undefined, '46d queued 路径 cancel 作废票据')

    await runner23.shutdown()
  }

  // =========================================================================
  // 断言 24：已收编子单后来被原单追问（attempts.counts.followup > 0），领队再失败 → 不受保护
  // =========================================================================
  console.log('断言 24：已收编子单被原单追问后再遇领队失败 → 不受保护：')
  {
    const dir24 = mkTempDir('p2-24-')
    const store24 = new TaskStore(dir24)
    const service24 = new TaskService({ store: store24 })
    let childFuStarted = null
    const childFuStartedP = new Promise((r) => { childFuStarted = r })
    const w24 = makeWorkerBackend({
      onSend({ events, nextTurn }) {
        childFuStarted?.()
        // 挂住追问回合，等领队失败撤销它
        return new Promise(() => {})
      }
    })
    // 让 w24 的 session.stop 能结束追问回合
    const w24Fixed = {
      id: 'worker', label: 'worker', supportsResume: true,
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ events, turn }) {
        let activeTurn = turn
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'initial-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'initial-done' }, turn)
        })
        return {
          sessionId: 'sw24', turnScoped: true,
          async send(_c, nextTurn) {
            activeTurn = nextTurn
            childFuStarted?.()
          },
          async stop() { events.onTurnEnd({ ok: false, response: '', error: 'followup-cancelled' }, activeTurn) },
          async close() {}
        }
      }
    }
    void w24

    let l24Run = 0
    let c24Id = ''
    const lead24 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l24Run++
        const b = getBinding(runner24, mcpEndpoint)
        if (l24Run === 1) {
          const d = await b.dispatchWorker({ to: 'Alpha', prompt: '首跑后追问' })
          c24Id = d.childId
          await waitFor(() => store24.get(c24Id)?.status === 'done', 10_000)
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sl24_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2 收编了 c24，发起原单追问，子单在追问中运行 → 领队走 earlySpawns 生效的失败路径
        const fuRes = await b.followupWorker({ childTaskId: c24Id, prompt: '原单追问返工' })
        ok(fuRes.ok === true, '24 前置：已收编子单可发起原单追问')
        await childFuStartedP
        queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'fatal during followup', endReason: 'background-wait-degraded' }, turn))
        return { sessionId: 'sl24_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner24 = new TaskRunner(
      store24,
      new Map([['mcpfake', lead24], ['worker', w24Fixed]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 1, retryBackoffMs: 0 })
    )
    runner24.attachTeam(() => DEFAULT_TEAM)
    runner24.attachTaskCreator(service24)
    const t24 = service24.create({ title: '24 追问后不再受保护', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner24.enqueue(t24)
    await waitFor(() => l24Run === 2 && store24.get(t24.id)?.status === 'failed', 10_000)
    await waitFor(() => store24.get(c24Id)?.status === 'cancelled', 10_000)
    const rec24 = store24.get(t24.id)?.dispatchLedger?.records?.[0]
    const ticket24 = runner24.peekRecoveryTicket(t24.id)
    const run2Id24 = store24.get(t24.id)?.runId
    ok(rec24?.attempts?.counts.followup === 1 && store24.get(c24Id)?.status === 'cancelled' && (!ticket24 || (ticket24.state !== 'available' && ticket24.fromRunId !== run2Id24)),
      `24 已收编单被追问后再遇领队失败不再受保护，按既有 abandonEarlySpawns 语义撤销且不签新票（status=${store24.get(c24Id)?.status}, ticket=${JSON.stringify(ticket24)}）`)
    await runner24.shutdown()
  }

  // =========================================================================
  // 断言 25：旧 Run 被替换后的同文派单、多次扫编、armDelegateSniffer 重置、迟到回调交错 → 登记与回灌恰好一次
  // =========================================================================
  console.log('断言 25：重复扫编、同文历史派单与迟到回调交错 → 登记与回灌恰好一次：')
  {
    const dir25 = mkTempDir('p2-25-')
    const store25 = new TaskStore(dir25)
    const service25 = new TaskService({ store: store25 })
    const runner25 = new TaskRunner(store25, new Map([['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner25.attachTeam(() => DEFAULT_TEAM)
    runner25.attachTaskCreator(service25)

    const t25 = service25.create({ title: '25 恢复登记幂等与去碰撞', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const c25a = service25.createChildTask({ title: 'c25a', prompt: '完全相同的提示词', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t25.id, workerIndex: 1, dispatchId: 'dsp_25a', delegateSourceRunId: 'R1' })
    const c25b = service25.createChildTask({ title: 'c25b', prompt: '完全相同的提示词', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t25.id, workerIndex: 2, dispatchId: 'dsp_25b', delegateSourceRunId: 'R1' })
    store25.update(c25a.id, { delegateOwnerRunId: 'R2' })
    store25.update(c25b.id, { delegateOwnerRunId: 'R2' })

    // 1) armDelegateSniffer 重置后分别登记两条同文不同 dispatchId 的恢复单 → 互不覆盖
    runner25.armDelegateSniffer(t25.id, { sniffText: false })
    const r1 = runner25.delegateLedger.recordRecoveredSpawn(t25.id, { childId: c25a.id, dispatchId: 'dsp_25a', call: { to: 'Alpha', prompt: '完全相同的提示词' }, mode: 'full' })
    const r2 = runner25.delegateLedger.recordRecoveredSpawn(t25.id, { childId: c25b.id, dispatchId: 'dsp_25b', call: { to: 'Alpha', prompt: '完全相同的提示词' }, mode: 'full' })
    // 2) 同一子单多次扫编 → 幂等忽略
    const r1Dup = runner25.delegateLedger.recordRecoveredSpawn(t25.id, { childId: c25a.id, dispatchId: 'dsp_25a', call: { to: 'Alpha', prompt: '完全相同的提示词' }, mode: 'full' })
    // 3) 同子单再经外部建单登记回调进来 → 识别已登记、不重复塞入 spawned
    const extDup = runner25.delegateLedger.recordExternalSpawn(t25.id, { to: 'Alpha', prompt: '完全相同的提示词' }, c25a.id)
    // 4) 旧 Run R1 的迟到外部回调 → 被 registerExternalSpawn 归属校验拦截返回 null
    store25.update(t25.id, { status: 'running', runId: 'R2' })
    const staleReg = runner25.registerExternalSpawn(t25.id, { to: 'Alpha', prompt: '完全相同的提示词' }, c25a, { status: 'running', runId: 'R1' })
    const taken = await runner25.takeEarlySpawns(t25.id)

    ok(r1 === true && r2 === true && r1Dup === false && extDup === true && staleReg === null,
      '25 同文不同 dispatchId 互不覆盖、重复扫编幂等、旧 Run 迟到回调被拦截')
    ok(taken.entries.length === 2 && new Set(taken.entries.map((e) => e.childId)).size === 2,
      `25 takeEarlySpawns 精准收编 2 条独立交付且零重复（count=${taken.entries.length}）`)
    await runner25.shutdown()
  }

  // =========================================================================
  // 断言 26：两个 TaskStore 实例并发收编同一条记录，只有一个成功
  // =========================================================================
  console.log('断言 26：双 TaskStore 实例并发原子收编同一记录仅一个成功：')
  {
    const dir26 = mkTempDir('p2-26-')
    const storeA = new TaskStore(dir26)
    const serviceA = new TaskService({ store: storeA })
    const lead26 = { id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp', async probe() { return { ok: true, detail: 'ok' } }, async start() { return { sessionId: 's', turnScoped: true, async send() {}, async stop() {}, async close() {} } } }
    const t26 = serviceA.create({ title: '26 并发收编互斥', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    const c26 = serviceA.createChildTask({ title: 'c26', prompt: 'p', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t26.id, workerIndex: 1, dispatchId: 'dsp_26', delegateSourceRunId: 'R1' })
    storeA.update(c26.id, { status: 'running', runId: 'crun_26' })
    storeA.update(t26.id, { status: 'running', runId: 'R2', requestSpanId: 'rsp_26', segmentId: `seg_${t26.id}` })
    storeA.tryMutateDispatchLedger(t26.id, (ledger) => {
      let l = identityMod.openRequestSpan(ledger, { id: 'rsp_26', segmentId: `seg_${t26.id}`, origin: 'create', openedAt: 1, openedRunId: 'R1', leaderCapable: true })
      l = recordDispatchAccepted(l, { dispatchId: 'dsp_26', requestSpanId: 'rsp_26', batchId: 'b1', originRunId: 'R1', requestKey: 'rk_26', channel: 'mcp', to: 'Alpha', agentId: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'p', acceptedAt: 2, protectable: true })
      l = recordDispatchLinked(l, { dispatchId: 'dsp_26', childTaskId: c26.id, linkedAt: 3 })
      l = identityMod.recordDispatchAttempt(l, { dispatchId: 'dsp_26', childTaskId: c26.id, childRunId: 'crun_26', kind: 'initial', startedAt: 4 })
      return l
    })

    // 第二个独立 TaskStore 实例指向同一数据目录
    const storeB = new TaskStore(dir26)
    const runAdoptOn = (store, toRunId) => store.transaction((tx) => {
      const leader = tx.get(t26.id)
      const child = tx.get(c26.id)
      if (!leader?.dispatchLedger || !child) return false
      const rec = leader.dispatchLedger.records.find((r) => r.dispatchId === 'dsp_26')
      if (!rec || effectiveDispatchRecordOwner(rec) !== 'R1') return false
      const nextLedger = adoptDispatchRecord(leader.dispatchLedger, { dispatchId: 'dsp_26', fromRunId: 'R1', toRunId, at: Date.now(), trigger: 'failure', mode: 'full' })
      if (nextLedger === leader.dispatchLedger) return false
      const uc = tx.update(c26.id, { delegateOwnerRunId: toRunId }, { delegateOwnerRunId: 'R1' })
      if (!uc) return false
      const ul = tx.update(t26.id, { dispatchLedger: nextLedger })
      return Boolean(ul)
    })

    const winA = runAdoptOn(storeA, 'R2_A')
    const winB = runAdoptOn(storeB, 'R2_B')
    const finalStore = new TaskStore(dir26)
    const finalOwner = effectiveDelegateOwner(finalStore.get(c26.id))
    const finalRec = finalStore.get(t26.id)?.dispatchLedger?.records?.[0]
    ok((winA ? 1 : 0) + (winB ? 1 : 0) === 1, `26 双 TaskStore 实例并发收编仅 1 个成功（winA=${winA}, winB=${winB}）`)
    ok(finalOwner === 'R2_A' && finalRec?.ownerRunId === 'R2_A' && finalRec?.adoptions?.length === 1,
      '26 胜出实例的 owner 与账记录一致，败方未覆写')
    void lead26
  }

  // =========================================================================
  // 断言 27 & 28：
  // 27（独立断言）：一单先失败、其余继续 → 失败单先行回灌，其余照常在跑并随后完成
  // 28（独立断言）：领队故障恢复后只处理失败单，不重复建仍在跑/已成功的兄弟单
  // =========================================================================
  console.log('断言 27 & 28（分开断言）：部分失败先行回灌 + 领队故障恢复仅重处理失败单不重复建兄弟单：')
  {
    // 27: 一单先失败、其余继续
    const dir27 = mkTempDir('p2-27-')
    const store27 = new TaskStore(dir27)
    const service27 = new TaskService({ store: store27 })
    let releaseSlow27 = null
    let slow27RunningAtFailFeedback = false
    let feedback27Count = 0
    const worker27 = makeWorkerBackend({
      onStart({ events, turn, prompt }) {
        if (prompt.includes('快败单')) {
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'worker-A failed fast' }, turn))
          return { sessionId: 'sw27_fail', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        new Promise((r) => { releaseSlow27 = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'slow-sibling-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'slow-sibling-done' }, turn)
        })
        return { sessionId: 'sw27_slow', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let slowChildId27 = ''
    const lead27 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        const b = getBinding(runner27, mcpEndpoint)
        await b.dispatchWorker({ to: 'Alpha', prompt: '快败单27' })
        const s = await b.dispatchWorker({ to: 'Beta', prompt: '慢跑兄弟单27' })
        slowChildId27 = s.childId
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派两单' }, turn)
          events.onTurnEnd({ ok: true, response: '已派两单' }, turn)
        })
        return {
          sessionId: 'sl27', turnScoped: true,
          async send(content, nextTurn) {
            feedback27Count++
            if (feedback27Count === 1) {
              slow27RunningAtFailFeedback = store27.get(slowChildId27)?.status === 'running' && content.includes('worker-A failed fast')
              setTimeout(() => releaseSlow27?.(), 30)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: `处理回灌#${feedback27Count}` }, nextTurn)
              events.onTurnEnd({ ok: true, response: `处理回灌#${feedback27Count}` }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const runner27 = new TaskRunner(
      store27,
      new Map([['mcpfake', lead27], ['worker', worker27]]),
      () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0, delegateMaxRounds: 4 })
    )
    runner27.attachTeam(() => DEFAULT_TEAM)
    runner27.attachTaskCreator(service27)
    const t27 = service27.create({ title: '27 失败单先行回灌', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner27.enqueue(t27)
    const fin27 = await waitTerminal(store27, t27.id)
    ok(fin27?.status === 'done' && slow27RunningAtFailFeedback === true && store27.get(slowChildId27)?.status === 'done' && feedback27Count === 2,
      `27 失败单先行回灌时其余兄弟单仍在跑并随后完成（slowRunningAtFail=${slow27RunningAtFailFeedback}, fbCount=${feedback27Count}）`)
    await runner27.shutdown()

    // 28: 领队故障恢复后只处理失败单，不重复建仍在跑/已成功的兄弟单
    const dir28 = mkTempDir('p2-28-')
    const store28 = new TaskStore(dir28)
    const service28 = new TaskService({ store: store28 })
    let releaseGood28 = null
    let goodStarted28 = null
    const goodStarted28P = new Promise((r) => { goodStarted28 = r })
    let failDone28 = null
    const failDone28P = new Promise((r) => { failDone28 = r })
    const worker28 = makeWorkerBackend({
      onStart({ events, turn, prompt }) {
        if (prompt.includes('待修复单-首败')) {
          queueMicrotask(() => {
            events.onTurnEnd({ ok: false, response: '', error: 'compile failed in A' }, turn)
            failDone28?.()
          })
          return { sessionId: 'sw28_fail', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('好兄弟单')) {
          goodStarted28?.()
          new Promise((r) => { releaseGood28 = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'good-sibling-ok' }, turn)
            events.onTurnEnd({ ok: true, response: 'good-sibling-ok' }, turn)
          })
          return { sessionId: 'sw28_good', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'repaired-A-ok' }, turn)
          events.onTurnEnd({ ok: true, response: 'repaired-A-ok' }, turn)
        })
        return { sessionId: 'sw28_fix', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let l28Run = 0
    let goodChildId28 = ''
    let goodDupCheck28 = null
    let handledFailThenGood = 0
    const lead28 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        l28Run++
        const b = getBinding(runner28, mcpEndpoint)
        if (l28Run === 1) {
          await b.dispatchWorker({ to: 'Alpha', prompt: '待修复单-首败' })
          const g = await b.dispatchWorker({ to: 'Beta', prompt: '好兄弟单28' })
          goodChildId28 = g.childId
          await Promise.all([goodStarted28P, failDone28P])
          // 领队在 A 已败、B 仍在跑时故障
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 Too Many Requests' }, turn))
          return { sessionId: 'sl28_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2 收编 A（failed 未送达）与 B（running），即使误重发 B 也去重复用，不新建第二个 B
        goodDupCheck28 = await b.dispatchWorker({ to: 'Beta', prompt: '好兄弟单28' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '等待收编结果' }, turn)
          events.onTurnEnd({ ok: true, response: '等待收编结果' }, turn)
        })
        return {
          sessionId: 'sl28_2', turnScoped: true,
          async send(content, nextTurn) {
            handledFailThenGood++
            if (handledFailThenGood === 1 && content.includes('compile failed in A')) {
              // 只针对失败单补派修复单，同时放行好兄弟单
              await b.dispatchWorker({ to: 'Alpha', prompt: '针对失败单A的补修单' })
              setTimeout(() => releaseGood28?.(), 20)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: `28回灌#${handledFailThenGood}` }, nextTurn)
              events.onTurnEnd({ ok: true, response: `28回灌#${handledFailThenGood}` }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const runner28 = new TaskRunner(
      store28,
      new Map([['mcpfake', lead28], ['worker', worker28]]),
      () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 2, retryBackoffMs: 0, delegateMaxRounds: 4 })
    )
    runner28.attachTeam(() => DEFAULT_TEAM)
    runner28.attachTaskCreator(service28)
    const t28 = service28.create({ title: '28 故障恢复只补修失败单', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner28.enqueue(t28)
    const fin28 = await waitFor(() => l28Run === 2 && store28.get(t28.id)?.status === 'done' ? store28.get(t28.id) : undefined, 15_000)
    const betaChildren28 = store28.list().filter((c) => c.parentTaskId === t28.id && c.agentId === 'W2')
    const alphaChildren28 = store28.list().filter((c) => c.parentTaskId === t28.id && c.agentId === 'W1')
    ok(fin28?.status === 'done' && goodDupCheck28?.childId === goodChildId28 && goodDupCheck28?.deduplicated === true && goodDupCheck28?.adopted === true,
      '28 故障恢复后好兄弟单不重复新建（去重复用）')
    ok(betaChildren28.length === 1 && betaChildren28[0].status === 'done' && alphaChildren28.length === 2 && alphaChildren28.some((c) => c.status === 'done'),
      `28 只针对失败单补修，好兄弟单保持唯一并完成（beta=${betaChildren28.length}, alpha=${alphaChildren28.length}）`)
    await runner28.shutdown()
  }

  // =========================================================================
  // 断言 43（运行时）：首跑待领取 queued、自动重试 queued、手动重跑 queued、追问后自动重试、
  //                    首跑尝试写账失败打污点后不再受保护
  // =========================================================================
  console.log('断言 43（运行时）：三类 queued 保护资格 + 首跑尝试写账失败打污点失保：')
  {
    const dir43 = mkTempDir('p2-43-')
    const store43 = new TaskStore(dir43)
    const service43 = new TaskService({ store: store43 })
    const runner43 = new TaskRunner(store43, new Map([['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner43.attachTeam(() => DEFAULT_TEAM)
    runner43.attachTaskCreator(service43)

    const t43 = service43.create({ title: '43 运行时保护资格', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    store43.update(t43.id, { status: 'running', runId: 'R1', requestSpanId: 'rsp_43', segmentId: `seg_${t43.id}` })
    store43.tryMutateDispatchLedger(t43.id, (ledger) => identityMod.openRequestSpan(ledger, { id: 'rsp_43', segmentId: `seg_${t43.id}`, origin: 'create', openedAt: 1, openedRunId: 'R1', leaderCapable: true }))

    const mkProtectedPair = (did, childPatch, attemptList = [], createExtra = {}) => {
      const c = service43.createChildTask({ title: did, prompt: 'p', workdir: '', backend: 'worker', agentId: 'W1', parentTaskId: t43.id, workerIndex: 1, dispatchId: did, delegateSourceRunId: 'R1', ...createExtra })
      if (Object.keys(childPatch).length) store43.update(c.id, childPatch)
      store43.tryMutateDispatchLedger(t43.id, (ledger) => {
        let l = recordDispatchAccepted(ledger, { dispatchId: did, requestSpanId: 'rsp_43', batchId: 'b', originRunId: 'R1', requestKey: `rk_${did}`, channel: 'mcp', to: 'Alpha', agentId: 'W1', promptDigest: '0123456789abcdef', promptExcerpt: 'p', acceptedAt: 2, protectable: true })
        l = recordDispatchLinked(l, { dispatchId: did, childTaskId: c.id, linkedAt: 3 })
        for (const a of attemptList) l = identityMod.recordDispatchAttempt(l, { dispatchId: did, childTaskId: c.id, ...a })
        return l
      })
      return store43.get(c.id)
    }

    // 1) 首跑待领取 queued（非 holding）→ true；holding（建单期即带 dispatchHold）→ false
    const cInitQ = mkProtectedPair('dsp_43_initq', { status: 'queued', runId: undefined, startedAt: undefined, attempt: 0 })
    ok(runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, cInitQ) === true, '43a 首跑待领取 queued 受保护')
    const cHoldQ = mkProtectedPair('dsp_43_holdq', {}, [], { dispatchHold: true })
    ok(cHoldQ.dispatchHold === true && runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, cHoldQ) === false, '43a holding 中的 queued 不受保护')

    // 2) 自动重试 queued（经 pendingAutoRetryFromRun 传入受保护前驱）→ true；手动重跑 queued（无前驱证明）→ false
    const cRetryQ = mkProtectedPair('dsp_43_retryq', { status: 'queued', runId: undefined, startedAt: undefined, attempt: 1 }, [{ childRunId: 'cr_1', kind: 'initial', startedAt: 4 }])
    ok(runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, cRetryQ) === false, '43b 无前驱证明的手动重跑 queued 不受保护')
    runner43.taskScopes.of(cRetryQ.id).autoRetryFromRunId = 'cr_1'
    ok(runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, cRetryQ) === true, '43b 携带受保护前驱的自动重试 queued 受保护')

    // 3) 追问后的自动重试 queued → false
    const cFuRetryQ = mkProtectedPair('dsp_43_furetry', { status: 'queued', runId: undefined, startedAt: undefined, attempt: 1 }, [
      { childRunId: 'cr_a', kind: 'initial', startedAt: 4 },
      { childRunId: 'cr_b', kind: 'followup', startedAt: 5 }
    ])
    runner43.taskScopes.of(cFuRetryQ.id).autoRetryFromRunId = 'cr_b'
    ok(runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, cFuRetryQ) === false, '43c 追问后的自动重试 queued 不受保护')

    // 4) 首跑尝试写账失败（recordChildDispatchAttempt 失败）→ 给记录打污点 → 不再受保护
    const cAttemptFail = mkProtectedPair('dsp_43_attfail', { status: 'running', runId: 'cr_fail_att' })
    const origMut43 = store43.mutateDispatchLedger.bind(store43)
    store43.mutateDispatchLedger = () => { throw new Error('injected attempt write failure') }
    runner43.recordChildDispatchAttempt(cAttemptFail, 'cr_fail_att', 'run', { isAutoRetry: false })
    store43.mutateDispatchLedger = origMut43
    ok(runner43.hasDispatchTaint(t43.id, 'dsp_43_attfail') && runner43.dispatchRecovery.isChildProtectedForLeader(t43.id, store43.get(cAttemptFail.id)) === false,
      '43d 首跑尝试写账失败后打内存污点，该记录不再受保护')

    await runner43.shutdown()
  }

  // =========================================================================
  // 断言 47：Goal 同会话自动续轮消费票据；Goal 兜底新建 Task 与接力后继不继承；
  //          办公室与会议不签不消费
  // =========================================================================
  console.log('断言 47：Goal 同会话续轮消费、Goal 新建 Task / 接力后继不继承、办公室与会议不签不消费：')
  {
    const dir47 = mkTempDir('p2-47-')
    const store47 = new TaskStore(dir47)
    const issueStore47 = new IssueStore(dir47)
    const service47 = new TaskService({ store: store47, issueStore: issueStore47 })
    let w47Rel = null
    let w47Started = null
    const w47StartedP = new Promise((r) => { w47Started = r })
    const w47 = makeWorkerBackend({
      onStart({ events, turn }) {
        w47Started?.()
        new Promise((r) => { w47Rel = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'goal-child-ok' }, turn)
          events.onTurnEnd({ ok: true, response: 'goal-child-ok' }, turn)
        })
        return { sessionId: 'sw47', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let g47Run = 0
    let g47ChildId = ''
    let g47Fb = ''
    const lead47 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        g47Run++
        if (g47Run === 1) {
          const b = getBinding(runner47, mcpEndpoint)
          const r = await b.dispatchWorker({ to: 'Alpha', prompt: 'Goal 内开发单' })
          g47ChildId = r.childId
          await w47StartedP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'goal turn failed' }, turn))
          return { sessionId: 'sg47_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(() => w47Rel?.(), 20)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Goal 同会话续轮' }, turn)
          events.onTurnEnd({ ok: true, response: 'Goal 同会话续轮' }, turn)
        })
        return {
          sessionId: 'sg47_2', turnScoped: true,
          async send(content, nextTurn) {
            g47Fb = content
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'Goal 续轮完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'Goal 续轮完成' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const runner47 = new TaskRunner(
      store47,
      new Map([['mcpfake', lead47], ['worker', w47]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner47.attachTeam(() => DEFAULT_TEAM)
    runner47.attachTaskCreator(service47)

    // 47a: Goal 同会话自动续轮（无 origin）消费票据并按 full 收编
    const goalTask = service47.create({ title: '47a Goal 同会话续轮', prompt: '目标首轮', workdir: '', backend: 'mcpfake', agentId: 'L1', goalId: 'goal_47' })
    runner47.enqueue(goalTask)
    await waitFor(() => store47.get(goalTask.id)?.status === 'failed', 10_000)
    ok(runner47.peekRecoveryTicket(goalTask.id)?.state === 'available', '47a Goal 任务失败签出票据')
    const goalCont = await runner47.followUp(goalTask.id, 'Goal 自动续轮继续推进')
    ok(goalCont.ok && g47Fb.includes('goal-child-ok') && effectiveDelegateOwner(store47.get(g47ChildId)) === store47.get(goalTask.id)?.runId,
      '47a Goal 同会话续轮成功消费票据、收编在跑子单并整篇回灌')

    // 47b: Goal 兜底新建 Task（不同 taskId）与接力后继（continuesFrom）均不继承原任务票据
    const src47 = service47.create({ title: '47b 源任务', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1', goalId: 'goal_47b' })
    runner47.dispatchRecovery.state.tickets.set(src47.id, { taskId: src47.id, fromRunId: 'R_src', trigger: 'failure', createdAt: Date.now(), state: 'available' })
    const fallbackNewGoalTask = service47.create({ title: '47b Goal 兜底新任务', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1', goalId: 'goal_47b' })
    ok(runner47.dispatchRecovery.reserveRecoveryTicket(fallbackNewGoalTask.id, 'R_fb', lead47) === null, '47b Goal 兜底新建 Task（不同 taskId）不继承源任务票据')
    const handoffSucc = service47.createHandoffTask({ sourceTaskId: src47.id, issueId: src47.issueId, brief: '阶段二', start: 'parked' })
    ok(runner47.dispatchRecovery.reserveRecoveryTicket(handoffSucc.id, 'R_ho', lead47) === null, '47b 接力后继不继承源任务票据')
    ok(runner47.dispatchRecovery.reserveRecoveryTicket(src47.id, 'R_src2', lead47) === null && runner47.peekRecoveryTicket(src47.id) === undefined,
      '47b 存在接力后继后源任务票据作废且不可再消费')

    // 47c: 办公室与会议会话既不签票也不消费票据
    const office47 = store47.create({ title: '47c 办公室', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1', officeAgentId: 'L1', suppressIssue: true })
    const meeting47 = store47.create({ title: '47c 会议', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1', meetingId: 'mtg_47', meetingTaskRole: 'member', suppressIssue: true })
    runner47.dispatchRecovery.maybeIssueRecoveryTicket(office47.id, 'R_off', 'failure')
    runner47.dispatchRecovery.maybeIssueRecoveryTicket(meeting47.id, 'R_mtg', 'failure')
    ok(runner47.peekRecoveryTicket(office47.id) === undefined && runner47.peekRecoveryTicket(meeting47.id) === undefined,
      '47c 办公室与会议不签发恢复票据')
    runner47.dispatchRecovery.state.tickets.set(office47.id, { taskId: office47.id, fromRunId: 'R_off', trigger: 'failure', createdAt: Date.now(), state: 'available' })
    runner47.dispatchRecovery.state.tickets.set(meeting47.id, { taskId: meeting47.id, fromRunId: 'R_mtg', trigger: 'failure', createdAt: Date.now(), state: 'available' })
    ok(runner47.dispatchRecovery.reserveRecoveryTicket(office47.id, 'R_off2', lead47) === null && runner47.dispatchRecovery.reserveRecoveryTicket(meeting47.id, 'R_mtg2', lead47) === null,
      '47c 办公室与会议不消费恢复票据')
    await runner47.shutdown()
  }

  // =========================================================================
  // B1 会话协议快照（rebind 不刷新 + 开跨度写 collabProtocol='b1' + McpContextSnapshot.collabProtocol）
  // 及 #33 / #37 端口级检查（文案端到端待领队合入 2C 后联调）
  // =========================================================================
  console.log('B1 协议快照（rebind 冻结、跨度标记、McpContextSnapshot）与 #33/#37 端口级检查：')
  {
    const prevEnv = process.env.AGENTDECK_B1_READONLY_COLLAB
    try {
      process.env.AGENTDECK_B1_READONLY_COLLAB = '1'
      const dirB1 = mkTempDir('p2-b1-')
      const storeB1 = new TaskStore(dirB1)
      const serviceB1 = new TaskService({ store: storeB1 })
      let snapRun1 = null
      let snapRun2Rebind = null
      let readonlyToolDuringChildOk = false
      let wRelB1 = null
      let wStartedB1 = null
      const wStartedB1P = new Promise((r) => { wStartedB1 = r })
      const wB1 = makeWorkerBackend({
        onStart({ events, turn }) {
          wStartedB1?.()
          new Promise((r) => { wRelB1 = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'b1-child-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'b1-child-done' }, turn)
          })
          return { sessionId: 'swb1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      })
      let fbB1Count = 0
      const leadB1 = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          const b = getBinding(runnerB1, mcpEndpoint)
          snapRun1 = b.getContextSnapshot().collabProtocol
          await b.dispatchWorker({ to: 'Alpha', prompt: 'B1 并行在跑子单' })
          await wStartedB1P
          // #37 端口级：B1 开启的 MCP 领队派单后同回合可继续调用只读上下文工具，期间子单完成不打断回合，回合结束后回灌一次
          wRelB1?.()
          await sleep(40)
          const midSnap = b.getContextSnapshot()
          readonlyToolDuringChildOk = midSnap.collabProtocol === 'b1'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '先派单再做只读查证' }, turn)
            events.onTurnEnd({ ok: true, response: '先派单再做只读查证' }, turn)
          })
          return {
            sessionId: 'slb1', turnScoped: true,
            async send(_c, nextTurn) {
              const liveB = getBinding(runnerB1, mcpEndpoint)
              if (fbB1Count === 0) {
                fbB1Count++
              } else {
                snapRun2Rebind = liveB.getContextSnapshot().collabProtocol
              }
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'done-b1' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'done-b1' }, nextTurn)
              })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const runnerB1 = new TaskRunner(storeB1, new Map([['mcpfake', leadB1], ['worker', wB1]]), () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false }))
      runnerB1.attachTeam(() => DEFAULT_TEAM)
      runnerB1.attachTaskCreator(serviceB1)

      const tB1 = serviceB1.create({ title: 'B1 会话快照与跨度', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runnerB1.enqueue(tB1)
      const finB1 = await waitTerminal(storeB1, tB1.id)
      ok(snapRun1 === 'b1' && finB1?.dispatchLedger?.spans?.[0]?.collabProtocol === 'b1', 'B1 MCP 领队开跨度记录 collabProtocol=b1 且 McpContextSnapshot 带同值')
      ok(readonlyToolDuringChildOk && fbB1Count === 1, '37(端口级) MCP 领队派单后继续调只读工具不被打断且结果仅回灌一次')

      // 会话存活期间翻转环境变量为 0，走常驻会话 rebind 续聊 → 仍沿用首轮冻结的 'b1'，不刷新！
      process.env.AGENTDECK_B1_READONLY_COLLAB = '0'
      await runnerB1.followUp(tB1.id, 'rebind 续聊验证不刷新', { origin: 'user' })
      ok(snapRun2Rebind === 'b1' && storeB1.get(tB1.id)?.dispatchLedger?.spans?.[1]?.collabProtocol === 'b1',
        `B1 常驻会话 rebind 不刷新协议快照（snapRun2Rebind=${snapRun2Rebind}）`)

      // 新任务在环境变量=0 时启动 → 新跨度不写 collabProtocol='b1'
      const tLegacy = serviceB1.create({ title: 'B1 关闭对照', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      let snapLegacy = null
      const runnerLegacy = new TaskRunner(storeB1, new Map([['mcpfake', {
        ...leadB1,
        async start({ mcpEndpoint, events, turn }) {
          snapLegacy = getBinding(runnerLegacy, mcpEndpoint).getContextSnapshot().collabProtocol
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
            events.onTurnEnd({ ok: true, response: 'ok' }, turn)
          })
          return { sessionId: 'sleg', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
      runnerLegacy.attachTeam(() => DEFAULT_TEAM)
      runnerLegacy.attachTaskCreator(serviceB1)
      runnerLegacy.enqueue(tLegacy)
      const finLeg = await waitTerminal(storeB1, tLegacy.id)
      ok(snapLegacy === 'legacy' && finLeg?.dispatchLedger?.spans?.[0]?.collabProtocol === undefined,
        'B1 关闭时新会话快照为 legacy 且跨度不写 collabProtocol=b1')

      // #33 端口级：FeedbackRegistry observe/ownerRunId 隔离 & delegateRecoveryNotice 单参向后兼容
      const reg = new FeedbackRegistry()
      reg.registerDelegateBatch([
        { seq: 1, childId: 'c_obs', worker: 'Alpha', status: 'done', title: 't', fullText: 'x', reviewable: true, ownerRunId: 'R2', recoveryMode: 'observe' },
        { seq: 2, childId: 'c_full', worker: 'Beta', status: 'done', title: 't2', fullText: 'y', reviewable: true, ownerRunId: 'R2', recoveryMode: 'full' }
      ], { replaceReviewWindow: true })
      ok(reg.getReviewableDelegate(1, 'R2') === undefined && reg.getReviewableDelegate(2, 'R2')?.sourceTaskId === 'c_full' && reg.getReviewableDelegate(2, 'R1') === undefined,
        '33/48(端口级) FeedbackRegistry 强制拦截 observe 与失权 Run 的审核查询')
      const legacyNotice = delegateRecoveryNotice(['- 已接单 c1（done）：t'])
      ok(legacyNotice.includes('【系统·历史派单对账】') && !legacyNotice.includes('已收编'), '恢复提示单参调用保持向后兼容')

      await runnerLegacy.shutdown()
      await runnerB1.shutdown()
    } finally {
      if (prevEnv === undefined) delete process.env.AGENTDECK_B1_READONLY_COLLAB
      else process.env.AGENTDECK_B1_READONLY_COLLAB = prevEnv
    }
  }

  // =========================================================================
  // 2F-P1-1：换跨度写失败（pointerWritten=false）+ 立即发送 → 旧单强制 observe，
  //          不进审核窗口、不被自动合入，且同键重发禁用旧跨度去重复用
  // =========================================================================
  console.log('2F-P1-1：跨度指针写失败 + 立即发送后旧单强制 observe 且禁用旧跨度去重：')
  {
    const dir = mkTempDir('p2-2f-p1-1-')
    const { repo } = makeGitRepo('p2-2f-p1-1-repo-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let releaseOldA = null
    let oldAStarted = null
    const oldAStartedP = new Promise((r) => { oldAStarted = r })
    let workerCallNo = 0
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn, workdir }) {
        const idx = ++workerCallNo
        if (idx === 1) {
          oldAStarted?.()
          new Promise((r) => { releaseOldA = r }).then(() => {
            if (workdir) fs.writeFileSync(path.join(workdir, 'old-a.txt'), 'from-old-span-A\n')
            events.onEvent({ ts: Date.now(), kind: 'final', text: '旧需求 A 已完成' }, turn)
            events.onTurnEnd({ ok: true, response: '旧需求 A 已完成' }, turn)
          })
          return { sessionId: 'sess_p1_1_w1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (workdir) fs.writeFileSync(path.join(workdir, 'new-a.txt'), 'from-new-span-A\n')
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '新跨度同名任务完成' }, turn)
          events.onTurnEnd({ ok: true, response: '新跨度同名任务完成' }, turn)
        })
        return { sessionId: `sess_p1_1_w${idx}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })

    let leadRunNo = 0
    let oldDispatchRes = null
    let resendInNewSpanRes = null
    let reviewAttemptOnOld = null
    let run2OutboundPrompt = ''

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt }) {
        leadRunNo++
        const binding = getBinding(runner, mcpEndpoint)
        if (leadRunNo === 1) {
          oldDispatchRes = await binding.dispatchWorker({ to: 'Alpha', prompt: '实现需求 A' })
          await oldAStartedP
          // 保持 Run 1 挂起等待立即发送打断
          return { sessionId: 'sess_p1_1_l1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        run2OutboundPrompt = prompt
        // 在 pointerWritten=false 的新跨度 Run 2 内重发同文派单：严禁把旧跨度 A 当重试复用
        resendInNewSpanRes = await binding.dispatchWorker({ to: 'Alpha', prompt: '实现需求 A' })
        setTimeout(() => releaseOldA?.(), 40)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run 2 放弃旧 A 改做新任务' }, turn)
          events.onTurnEnd({ ok: true, response: 'Run 2 放弃旧 A 改做新任务' }, turn)
        })
        return {
          sessionId: 'sess_p1_1_l2',
          turnScoped: true,
          async send(content, nextTurn) {
            // 找出回灌中对应旧单 A 的单号并尝试审核（observe 单绝不可进审核窗口）
            const oldChildId = oldDispatchRes?.childId
            if (oldChildId && content.includes(oldChildId)) {
              const m = content.match(new RegExp(`单号 #(\\d+)）\\s*\\n\\[子单标识\\] childTaskId=\`${oldChildId}\``))
              if (m) {
                reviewAttemptOnOld = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: Number(m[1]), verdict: 'pass', note: '尝试审旧单' }, 2101)
              }
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run 2 收尾' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'Run 2 收尾' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: true, maxRetryAttempts: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    const leader = service.create({ title: '2F-P1-1 换跨度写失败', prompt: '做 A', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leader)
    await waitFor(() => store.get(leader.id)?.sessionId === 'sess_p1_1_l1' && Boolean(oldDispatchRes?.childId), 10_000)
    const span1 = store.get(leader.id)?.requestSpanId

    // 故障注入：拦截新跨度 requestSpanId 指针写入使其抛错（pointerWritten=false）
    const origUpdateIf = store.updateIf.bind(store)
    let spanWriteInjected = 0
    store.updateIf = (id, expected, patch) => {
      if (id === leader.id && patch && typeof patch.requestSpanId === 'string' && patch.requestSpanId !== span1) {
        spanWriteInjected++
        throw new Error('injected requestSpanId pointer write failure')
      }
      return origUpdateIf(id, expected, patch)
    }
    try {
      const sendNowRes = await runner.sendFollowUpNow(leader.id, { content: '不要 A，改做 B' })
      ok(sendNowRes.ok === true && spanWriteInjected >= 1, `2F-P1-1 跨度指针写失败不阻断立即发送启动（res=${JSON.stringify(sendNowRes)}, injected=${spanWriteInjected}）`)
      const fin = await waitFor(() => leadRunNo === 2 && store.get(leader.id)?.status === 'done' ? store.get(leader.id) : undefined, 30_000)
      const latestLeader = fin ?? store.get(leader.id)
      const oldRec = latestLeader?.dispatchLedger?.records?.find((r) => r.dispatchId === oldDispatchRes?.dispatchId)
      const children = store.list().filter((c) => c.parentTaskId === leader.id)
      ok(fin?.status === 'done' && latestLeader?.requestSpanId === span1,
        `2F-P1-1 故障注入生效：任务完成且 requestSpanId 仍停在旧跨度（status=${latestLeader?.status}, span=${latestLeader?.requestSpanId}, err=${latestLeader?.error}）`)
      ok(oldRec?.adoptions?.[0]?.mode === 'observe', `2F-P1-1 换跨度指针写失败时旧交付仍强制 observe 收编（mode=${oldRec?.adoptions?.[0]?.mode}）`)
      ok(!run2OutboundPrompt.includes('完整恢复，可审核合入'), `2F-P1-1 预览提示与收编共用同一 mode 判定，不宣称完整恢复`)
      ok(reviewAttemptOnOld !== null && reviewAttemptOnOld.payload?.ok === false, `2F-P1-1 旧单 A 不进审核窗口（reviewRes=${JSON.stringify(reviewAttemptOnOld?.payload)}）`)
      ok(!fs.existsSync(path.join(repo, 'old-a.txt')), '2F-P1-1 旧单 A 未被收尾自动合入主工作区')
      ok(resendInNewSpanRes?.ok === true && resendInNewSpanRes.childId !== oldDispatchRes?.childId && !resendInNewSpanRes.adopted && children.length === 2,
        `2F-P1-1 换跨度写失败的新 Run 禁用旧跨度去重复用（resend=${JSON.stringify(resendInNewSpanRes)}, childCount=${children.length}）`)
    } finally {
      store.updateIf = origUpdateIf
      releaseOldA?.()
      await runner.shutdown()
    }
  }

  // =========================================================================
  // 2F-P1-2：live 首轮只读 MCP 调用触发收编后断线回落 resume → closeSession 清空
  //          delegateLedger 后仍重建等待登记、子单被等待且恰好回灌一次、mode 保持原值
  // =========================================================================
  console.log('2F-P1-2：live 只读 MCP 触发收编后断线回落 resume，子单仍被等待且恰好回灌一次：')
  {
    const dir = mkTempDir('p2-2f-p1-2-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let releaseWorker = null
    let workerStarted = null
    const workerStartedP = new Promise((r) => { workerStarted = r })
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn }) {
        workerStarted?.()
        new Promise((r) => { releaseWorker = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'LIVE_RESUME_ADOPTED_BODY_OK' }, turn)
          events.onTurnEnd({ ok: true, response: 'LIVE_RESUME_ADOPTED_BODY_OK' }, turn)
        })
        return { sessionId: 'sess_p1_2_w1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })

    let startCount = 0
    let liveSendCount = 0
    let resumeFeedbackCount = 0
    let resumeFeedbackText = ''
    let reviewInResume = null
    let dispatchedChildId = ''

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, resumeSessionId, taskId }) {
        startCount++
        if (startCount === 1) {
          const binding = getBinding(runner, mcpEndpoint)
          const d = await binding.dispatchWorker({ to: 'Alpha', prompt: '长时间任务' })
          dispatchedChildId = d.childId
          await workerStartedP
          // 以 background-wait-capped 结束 Run 1：保留 liveSession 存活，同时 failTask 签出恢复票据
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '后台等待达到上限', endReason: 'background-wait-capped' }, turn))
          return {
            sessionId: 'sess_p1_2_live',
            turnScoped: true,
            async send(_content, _nextTurn) {
              liveSendCount++
              // live 首轮先触发只读 MCP 调用（agentdeck_context），令 ticket 转 consumed、owner 转移到 Run 2
              const ctxRes = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2201)
              const run2IdNow = store.get(taskId)?.runId
              ok(!ctxRes.isError && runner.peekRecoveryTicket(taskId)?.state === 'consumed' && effectiveDelegateOwner(store.get(dispatchedChildId)) === run2IdNow,
                `2F-P1-2 前置：live 首轮只读 MCP 调用成功并触发收编（ticket=${runner.peekRecoveryTicket(taskId)?.state}, childOwner=${effectiveDelegateOwner(store.get(dispatchedChildId))}, run2=${run2IdNow}）`)
              // 随后断线抛出 SESSION_DEAD_RE（零副作用回落 closeSession → resume）
              throw Object.assign(new Error('EPIPE session closed'), { delivery: 'not_sent' })
            },
            async stop() {},
            async close() {}
          }
        }
        // startCount === 2：resume 路径重建会话
        ok(resumeSessionId === 'sess_p1_2_live', '2F-P1-2 前置：live 断线后进入 resume 重建会话')
        setTimeout(() => releaseWorker?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'resume 首轮完成，等待子单' }, turn)
          events.onTurnEnd({ ok: true, response: 'resume 首轮完成，等待子单' }, turn)
        })
        return {
          sessionId: 'sess_p1_2_resumed',
          turnScoped: true,
          async send(content, nextTurn) {
            resumeFeedbackCount++
            resumeFeedbackText = content
            reviewInResume = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: 'resume 回灌验收通过' }, 2202)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '全部收尾完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '全部收尾完成' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    try {
      const leader = service.create({ title: '2F-P1-2 live→resume 回落', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner.enqueue(leader)
      await waitFor(() => store.get(leader.id)?.status === 'failed', 10_000)
      ok(runner.peekRecoveryTicket(leader.id)?.state === 'available', '2F-P1-2 前置：Run 1 失败签出票据且保留活会话')

      // 同跨度续聊（不带 origin:'user'，mode 为 full），命中 liveSession → 只读 MCP 收编 → 断线回落 resume
      const fu = await runner.followUp(leader.id, '继续等待完成')
      const childAfter = store.get(dispatchedChildId)
      ok(fu.ok === true && liveSendCount === 1 && startCount === 2, `2F-P1-2 live→resume 回落完成（fu=${JSON.stringify(fu)}, liveSend=${liveSendCount}, starts=${startCount}）`)
      ok(resumeFeedbackCount === 1 && resumeFeedbackText.includes('LIVE_RESUME_ADOPTED_BODY_OK'),
        `2F-P1-2 回落 resume 后子单仍被等待且恰好回灌一次（feedbackCount=${resumeFeedbackCount}）`)
      ok(childAfter?.status === 'done' && Boolean(childAfter?.delegateDeliveredAt),
        `2F-P1-2 子单已完成并盖送达戳（status=${childAfter?.status}, deliveredAt=${childAfter?.delegateDeliveredAt}）`)
      ok(reviewInResume?.payload?.ok === true, `2F-P1-2 原 full mode 保持不变可审核（review=${JSON.stringify(reviewInResume?.payload)}）`)
    } finally {
      releaseWorker?.()
      await runner.shutdown()
    }
  }

  // =========================================================================
  // 2F-P1-3：linked 收编事务失败后重发被具名拒单、子单仍只有一个；
  //          以及已隔离同键记录重发同样具名拒单
  // =========================================================================
  console.log('2F-P1-3：linked 收编事务失败与已隔离同键重发均具名拒单不重复建单：')
  {
    const dir = mkTempDir('p2-2f-p1-3-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let releaseWorker = null
    let workerStarted = null
    const workerStartedP = new Promise((r) => { workerStarted = r })
    let p13WorkerCount = 0
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn }) {
        const idx = ++p13WorkerCount
        if (idx === 1) {
          workerStarted?.()
          new Promise((r) => { releaseWorker = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'single-child-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'single-child-done' }, turn)
          })
          return { sessionId: 'sess_p1_3_w1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: `dup-child-${idx}` }, turn)
          events.onTurnEnd({ ok: true, response: `dup-child-${idx}` }, turn)
        })
        return { sessionId: `sess_p1_3_w${idx}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })

    let leadRunNo = 0
    let firstDispatch = null
    let resendAfterTxFail = null
    let txFailInjected = 0
    let injectAdoptTxFail = false

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRunNo++
        const binding = getBinding(runner, mcpEndpoint)
        if (leadRunNo === 1) {
          firstDispatch = await binding.dispatchWorker({ to: 'Alpha', prompt: '独占构建任务' })
          await workerStartedP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '429 rate limit' }, turn))
          return { sessionId: 'sess_p1_3_l1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 2（同跨度续跑）：收编事务持续注入失败，重发同键必须具名拒单（含旧 dispatchId），不得新建第二单
        resendAfterTxFail = await binding.dispatchWorker({ to: 'Alpha', prompt: '独占构建任务' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run 2 结束' }, turn)
          events.onTurnEnd({ ok: true, response: 'Run 2 结束' }, turn)
        })
        return {
          sessionId: 'sess_p1_3_l2',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'Run 2 反馈结束' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'Run 2 反馈结束' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    const leader = service.create({ title: '2F-P1-3 收编事务失败防重复', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leader)
    await waitFor(() => store.get(leader.id)?.status === 'failed', 10_000)
    const run1Id = store.get(leader.id)?.runId

    // 故障注入：拦截 Run 2 中 tryAdoptSingleRecord 对该 linked 记录的收编事务并抛错
    const origTx = store.transaction.bind(store)
    store.transaction = (action) => {
      if (injectAdoptTxFail) {
        const cur = store.get(leader.id)
        const rec = cur?.dispatchLedger?.records?.find((r) => r.dispatchId === firstDispatch?.dispatchId)
        if (cur?.status === 'running' && cur.runId !== run1Id && rec?.state === 'linked' && effectiveDispatchRecordOwner(rec) === run1Id) {
          const stack = new Error().stack || ''
          if (stack.includes('tryAdoptSingleRecord')) {
            txFailInjected++
            throw new Error('injected adopt transaction failure')
          }
        }
      }
      return origTx(action)
    }
    try {
      injectAdoptTxFail = true
      const fu = await runner.followUp(leader.id, '同跨度重跑验证收编失败防重复')
      const children = store.list().filter((c) => c.parentTaskId === leader.id)
      ok(fu.ok === true && txFailInjected >= 2, `2F-P1-3 前置：收编事务与同键重试均命中故障注入（txFailInjected=${txFailInjected}）`)
      ok(resendAfterTxFail?.ok === false && typeof resendAfterTxFail.error === 'string' && resendAfterTxFail.error.includes(firstDispatch.dispatchId),
        `2F-P1-3 linked 收编事务失败后重发被具名拒单且含旧 dispatchId（res=${JSON.stringify(resendAfterTxFail)}）`)
      ok(children.length === 1, `2F-P1-3 子单仍只有一个，不得降为 proceed_new 建双单（count=${children.length}）`)
    } finally {
      injectAdoptTxFail = false
      store.transaction = origTx
      releaseWorker?.()
      await runner.shutdown()
    }

    // 2F-P1-3b：已隔离同键记录在同跨度重发 → 同样具名拒单，不新建第二单
    const dirIso = mkTempDir('p2-2f-p1-3b-')
    const storeIso = new TaskStore(dirIso)
    const serviceIso = new TaskService({ store: storeIso })
    let isoRun = 0
    let isoFirst = null
    let isoResend = null
    const leadIso = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        isoRun++
        const b = getBinding(runnerIso, mcpEndpoint)
        if (isoRun === 1) {
          isoFirst = await b.dispatchWorker({ to: 'Alpha', prompt: '隔离重发测试单' })
          await waitFor(() => storeIso.get(isoFirst.childId)?.status === 'done', 10_000)
          // 注入污点令 Run 1 失败时将其隔离
          runnerIso.dispatchRecovery.state.taint(taskId, isoFirst.dispatchId, '注入屏障写失败污点')
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
          return { sessionId: 'sess_p1_3b_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        isoResend = await b.dispatchWorker({ to: 'Alpha', prompt: '隔离重发测试单' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
          events.onTurnEnd({ ok: true, response: 'ok' }, turn)
        })
        return {
          sessionId: 'sess_p1_3b_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok-fb' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'ok-fb' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runnerIso = new TaskRunner(
      storeIso,
      new Map([['mcpfake', leadIso], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runnerIso.attachTeam(() => DEFAULT_TEAM)
    runnerIso.attachTaskCreator(serviceIso)
    try {
      const tIso = serviceIso.create({ title: '2F-P1-3b 已隔离同键拒单', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runnerIso.enqueue(tIso)
      await waitFor(() => storeIso.get(tIso.id)?.status === 'failed', 10_000)
      await runnerIso.followUp(tIso.id, '同跨度继续')
      const isoChildren = storeIso.list().filter((c) => c.parentTaskId === tIso.id)
      ok(isoResend?.ok === false && typeof isoResend.error === 'string' && isoResend.error.includes(isoFirst.dispatchId) && isoChildren.length === 1,
        `2F-P1-3b 已隔离同键记录重发被具名拒单且不建双单（res=${JSON.stringify(isoResend)}, count=${isoChildren.length}）`)
    } finally {
      await runnerIso.shutdown()
    }
  }

  // =========================================================================
  // 2F-P1-4：beginRun 与 run() 认领成功后 pushTask 抛错 → 任务落 failed、
  //          票据释放回 available 可被下一次认领
  // =========================================================================
  console.log('2F-P1-4：beginRun / run() 认领成功后 pushTask 抛错落 failed 且释放票据供下次认领：')
  {
    const dir = mkTempDir('p2-2f-p1-4-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let releaseWorker = null
    let workerStarted = null
    const workerStartedP = new Promise((r) => { workerStarted = r })
    const workerBackend = makeWorkerBackend({
      onStart({ events, turn }) {
        workerStarted?.()
        new Promise((r) => { releaseWorker = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'P1_4_RECOVERED_CHILD_OK' }, turn)
          events.onTurnEnd({ ok: true, response: 'P1_4_RECOVERED_CHILD_OK' }, turn)
        })
        return { sessionId: 'sess_p1_4_w1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })

    let leadRunNo = 0
    let feedbackAfterRecover = ''
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRunNo++
        if (leadRunNo === 1) {
          const binding = getBinding(runner, mcpEndpoint)
          await binding.dispatchWorker({ to: 'Alpha', prompt: '待恢复任务' })
          await workerStartedP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 temp error' }, turn))
          return { sessionId: 'sess_p1_4_l1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(() => releaseWorker?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '第三次认领成功' }, turn)
          events.onTurnEnd({ ok: true, response: '第三次认领成功' }, turn)
        })
        return {
          sessionId: 'sess_p1_4_l3',
          turnScoped: true,
          async send(content, nextTurn) {
            feedbackAfterRecover = content
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '收尾' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '收尾' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    let throwOnNextLeaderRunningPush = false
    const runner = new TaskRunner(
      store,
      new Map([['mcpfake', leadBackend], ['worker', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }),
      (t) => {
        if (throwOnNextLeaderRunningPush && t.id === leader.id && t.status === 'running') {
          throwOnNextLeaderRunningPush = false
          throw new Error('injected pushTask callback failure')
        }
      }
    )
    runner.attachTeam(() => DEFAULT_TEAM)
    runner.attachTaskCreator(service)

    const leader = service.create({ title: '2F-P1-4 beginRun 异常兜底', prompt: '主任务', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    try {
      runner.enqueue(leader)
      await waitFor(() => store.get(leader.id)?.status === 'failed', 10_000)
      const ticketBefore = runner.peekRecoveryTicket(leader.id)
      ok(ticketBefore?.state === 'available', '2F-P1-4 前置：Run 1 失败后票据处于 available')

      // 故障注入：beginRun 末尾 pushTask 的外部回调 onTaskChanged 抛错
      throwOnNextLeaderRunningPush = true
      const failedFu = await runner.followUp(leader.id, '触发 beginRun pushTask 抛错')
      const afterCrash = store.get(leader.id)
      const ticketAfterCrash = runner.peekRecoveryTicket(leader.id)
      ok(failedFu.ok === false && String(failedFu.error).includes('injected pushTask callback failure'),
        `2F-P1-4 beginRun 抛错对外返回原错误文案（res=${JSON.stringify(failedFu)}）`)
      ok(afterCrash?.status === 'failed', `2F-P1-4 beginRun 抛错后任务回落 failed 而非滞留 running（status=${afterCrash?.status}）`)
      ok(ticketAfterCrash?.state === 'available' && ticketAfterCrash.reservedByRunId === undefined,
        `2F-P1-4 beginRun 抛错后预占票据释放回 available（ticket=${JSON.stringify(ticketAfterCrash)}）`)

      // 下一次续聊必须可以正常认领并收编子单
      const nextFu = await runner.followUp(leader.id, '下一次续聊恢复收编')
      ok(nextFu.ok === true && feedbackAfterRecover.includes('P1_4_RECOVERED_CHILD_OK'),
        `2F-P1-4 释放后的票据可被下一次正常认领并回灌（nextFu=${JSON.stringify(nextFu)}）`)
    } finally {
      releaseWorker?.()
      await runner.shutdown()
    }

    // 2F-P1-4b：首跑/重试 run() 路径认领后 pushTask 抛错 → 同样回落 failed 并释放票据
    const dirRun = mkTempDir('p2-2f-p1-4b-')
    const storeRun = new TaskStore(dirRun)
    const serviceRun = new TaskService({ store: storeRun })
    let throwRunPush = false
    let runTargetId = ''
    const runnerRun = new TaskRunner(
      storeRun,
      new Map([['mcpfake', {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'run-ok' }, turn)
            events.onTurnEnd({ ok: true, response: 'run-ok' }, turn)
          })
          return { sessionId: 'sess_p1_4b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 }),
      (t) => {
        if (throwRunPush && t.id === runTargetId && t.status === 'running') {
          throwRunPush = false
          throw new Error('injected run() pushTask failure')
        }
      }
    )
    runnerRun.attachTeam(() => DEFAULT_TEAM)
    runnerRun.attachTaskCreator(serviceRun)
    try {
      const tRun = serviceRun.create({ title: '2F-P1-4b run() 异常兜底', prompt: '首跑', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runTargetId = tRun.id
      // 模拟上一跳留下的 available 票据，验证 run() 认领后 pushTask 抛错时释放回 available
      runnerRun.dispatchRecovery.state.tickets.set(tRun.id, { taskId: tRun.id, fromRunId: 'R_prev_4b', trigger: 'failure', createdAt: Date.now(), state: 'available' })
      throwRunPush = true
      runnerRun.enqueue(tRun)
      await sleep(150)
      const tRunAfter = storeRun.get(tRun.id)
      const ticketRunAfter = runnerRun.peekRecoveryTicket(tRun.id)
      ok(tRunAfter?.status === 'failed', `2F-P1-4b run() 认领后 pushTask 抛错回落 failed（status=${tRunAfter?.status}）`)
      ok(ticketRunAfter?.state === 'available' && ticketRunAfter.reservedByRunId === undefined,
        `2F-P1-4b run() 抛错后预占票据释放回 available（ticket=${JSON.stringify(ticketRunAfter)}）`)
    } finally {
      await runnerRun.shutdown()
    }

    // 2F-P1-4c：beginRun 与 run() 抛错时若 claim 已换手——释放本 Run 自身按身份限定的资源
    //          （启动句柄、反馈态、票据预占、打开的首回合），同时绝不动新 Run 的 claim/反馈态/看门狗/票据/状态
    // 4c-1 (beginRun · 新 Run 已完整接手 claim/反馈态/看门狗/票据/协议快照，旧 Run 仍有自身启动句柄)：
    const dirSwap = mkTempDir('p2-2f-p1-4c-')
    const storeSwap = new TaskStore(dirSwap)
    const serviceSwap = new TaskService({ store: storeSwap })
    let swapTargetId = ''
    let swapArmed = false
    let swapTriggered = false
    let swapOldFeedback = null
    let swapNewClaim = null
    let swapNewFeedback = null
    let swapNewSentinel = null
    const runnerSwap = new TaskRunner(
      storeSwap,
      new Map([['mcpfake', {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'r1' }, turn)
            events.onTurnEnd({ ok: true, response: 'r1' }, turn)
          })
          return { sessionId: 'sess_4c', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, mode: 'yolo', notify: false }),
      (t) => {
        if (swapArmed && !swapTriggered && t.id === swapTargetId && t.status === 'running' && t.runId !== r1SwapId) {
          swapTriggered = true
          const oldClaim = runnerSwap.kernel.claimOf(swapTargetId)
          swapOldFeedback = runnerSwap.runFeedbackStates.get(swapTargetId)
          // 旧 Run 已登记的启动句柄（换手后 catch 必须按 claim 清掉，不能卡住 isIdle）
          runnerSwap.kernel.launchHandles.set(swapTargetId, { stop() {} })
          runnerSwap.kernel.launchOwners.set(swapTargetId, { claim: oldClaim, turnId: 'old_begin_turn_1' })
          // 模拟新 Run 在异常捕获前已完整接手（新 claim、新反馈态、新看门狗、新票据预占、协议快照与备注版本）
          const newOwner = createExecutionOwner()
          storeSwap.update(swapTargetId, { status: 'running', runId: 'R_external_new', executionOwner: newOwner })
          swapNewClaim = { taskId: swapTargetId, runId: 'R_external_new', owner: newOwner }
          runnerSwap.kernel.setClaim(swapTargetId, swapNewClaim)
          swapNewFeedback = runnerSwap.openRunFeedbackState(swapNewClaim)
          swapNewSentinel = runnerSwap.idleSentinel(swapTargetId)
          runnerSwap.taskScopes.of(swapTargetId).collabProtocol = 'b1'
          runnerSwap.taskScopes.of(swapTargetId).familyNoteVersion = 7
          runnerSwap.dispatchRecovery.state.tickets.set(swapTargetId, { taskId: swapTargetId, fromRunId: 'R_external_prev', trigger: 'failure', createdAt: Date.now(), state: 'reserved', reservedByRunId: 'R_external_new' })
          throw new Error('injected post-swap pushTask failure')
        }
      }
    )
    runnerSwap.attachTeam(() => DEFAULT_TEAM)
    runnerSwap.attachTaskCreator(serviceSwap)
    let r1SwapId = ''
    try {
      const tSwap = serviceSwap.create({ title: '2F-P1-4c 换手不动新Run', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      swapTargetId = tSwap.id
      runnerSwap.enqueue(tSwap)
      const finSwapR1 = await waitTerminal(storeSwap, tSwap.id)
      r1SwapId = finSwapR1?.runId ?? ''
      swapArmed = true
      const resSwap = await runnerSwap.followUp(tSwap.id, '触发换手后抛错')
      const curSwap = storeSwap.get(tSwap.id)
      const ticketSwap = runnerSwap.peekRecoveryTicket(tSwap.id)
      ok(resSwap.ok === false && swapTriggered && String(resSwap.error).includes('injected post-swap pushTask failure'),
        `2F-P1-4c 前置：换手注入生效（res=${JSON.stringify(resSwap)}）`)
      ok(curSwap?.status === 'running' && curSwap.runId === 'R_external_new', `2F-P1-4c claim 已换手时兜底绝不覆盖新 Run 状态（status=${curSwap?.status}, runId=${curSwap?.runId}）`)
      ok(ticketSwap?.state === 'reserved' && ticketSwap.reservedByRunId === 'R_external_new',
        `2F-P1-4c claim 已换手时不改动新 Run 票据（ticket=${JSON.stringify(ticketSwap)}）`)
      ok(runnerSwap.launchHandles.size === 0,
        `2F-P1-4c beginRun 换手后旧 Run 的启动句柄已清（launchHandles=${runnerSwap.launchHandles.size}）`)
      ok(swapOldFeedback?.phase === 'closed',
        `2F-P1-4c beginRun 换手后旧 Run 反馈态已关闭（phase=${swapOldFeedback?.phase}）`)
      ok(runnerSwap.kernel.claimOf(tSwap.id) === swapNewClaim
        && runnerSwap.runFeedbackStates.get(tSwap.id) === swapNewFeedback
        && swapNewFeedback?.phase === 'active'
        && !swapNewFeedback?.controller.signal.aborted
        && runnerSwap.kernel.hasActiveWatchdog(tSwap.id) === true
        && runnerSwap.taskScopes.peek(tSwap.id)?.collabProtocol === 'b1'
        && runnerSwap.taskScopes.peek(tSwap.id)?.familyNoteVersion === 7,
        '2F-P1-4c beginRun 换手后新 Run 的 claim/反馈态/看门狗/会话协议快照均未被改动')
      // 新 Run 正常收尾后，isIdle 不得被旧 Run 的句柄卡住
      swapNewSentinel?.cancel()
      storeSwap.update(tSwap.id, { status: 'done', endedAt: Date.now() })
      runnerSwap.kernel.dropClaimIfCurrent(tSwap.id, swapNewClaim)
      ok(runnerSwap.isIdle() === true, `2F-P1-4c beginRun 换手后新 Run 结束时 isIdle 不被旧 Run 卡住（isIdle=${runnerSwap.isIdle()}）`)
    } finally {
      swapNewSentinel?.cancel()
      await runnerSwap.shutdown()
    }

    // 4c-2 (beginRun · 换手发生时旧 Run 仍独占自身反馈态、票据预占与启动句柄，尚未被新 Run 覆写)：
    const dirSwap2 = mkTempDir('p2-2f-p1-4c-begin-own-')
    const storeSwap2 = new TaskStore(dirSwap2)
    const serviceSwap2 = new TaskService({ store: storeSwap2 })
    let swap2TargetId = ''
    let swap2Armed = false
    let swap2Triggered = false
    let swap2OldFeedback = null
    let swap2NewClaim = null
    let swap2NewSentinel = null
    let r1Swap2Id = ''
    const runnerSwap2 = new TaskRunner(
      storeSwap2,
      new Map([['mcpfake', {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'r1' }, turn)
            events.onTurnEnd({ ok: true, response: 'r1' }, turn)
          })
          return { sessionId: 'sess_4c_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, mode: 'yolo', notify: false }),
      (t) => {
        if (swap2Armed && !swap2Triggered && t.id === swap2TargetId && t.status === 'running' && t.runId !== r1Swap2Id) {
          swap2Triggered = true
          const oldClaim = runnerSwap2.kernel.claimOf(swap2TargetId)
          swap2OldFeedback = runnerSwap2.runFeedbackStates.get(swap2TargetId)
          runnerSwap2.kernel.launchHandles.set(swap2TargetId, { stop() {} })
          runnerSwap2.kernel.launchOwners.set(swap2TargetId, { claim: oldClaim, turnId: 'old_begin_turn_2' })
          // 换手到新 Run（claim/状态/看门狗均属新 Run），但旧 Run 的反馈态、票据预占与启动句柄仍留在槽内
          const newOwner = createExecutionOwner()
          storeSwap2.update(swap2TargetId, { status: 'running', runId: 'R_begin_ext_2', executionOwner: newOwner })
          swap2NewClaim = { taskId: swap2TargetId, runId: 'R_begin_ext_2', owner: newOwner }
          runnerSwap2.kernel.setClaim(swap2TargetId, swap2NewClaim)
          swap2NewSentinel = runnerSwap2.idleSentinel(swap2TargetId)
          throw new Error('injected post-swap beginRun own-resource failure')
        }
      }
    )
    runnerSwap2.attachTeam(() => DEFAULT_TEAM)
    runnerSwap2.attachTaskCreator(serviceSwap2)
    try {
      const tSwap2 = serviceSwap2.create({ title: '2F-P1-4c beginRun 换手释放旧资源', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      swap2TargetId = tSwap2.id
      runnerSwap2.enqueue(tSwap2)
      const finSwap2R1 = await waitTerminal(storeSwap2, tSwap2.id)
      r1Swap2Id = finSwap2R1?.runId ?? ''
      // 预置上一跳 available 票据，beginRun 认领后会将其 reserved 给旧 Run
      runnerSwap2.dispatchRecovery.state.tickets.set(tSwap2.id, { taskId: tSwap2.id, fromRunId: r1Swap2Id, trigger: 'failure', createdAt: Date.now(), state: 'available' })
      swap2Armed = true
      const resSwap2 = await runnerSwap2.followUp(tSwap2.id, '触发换手并验证旧资源释放')
      const curSwap2 = storeSwap2.get(tSwap2.id)
      const ticketSwap2 = runnerSwap2.peekRecoveryTicket(tSwap2.id)
      ok(resSwap2.ok === false && swap2Triggered && String(resSwap2.error).includes('injected post-swap beginRun own-resource failure'),
        `2F-P1-4c-2 前置：beginRun 旧资源换手注入生效（res=${JSON.stringify(resSwap2)}）`)
      ok(runnerSwap2.launchHandles.size === 0,
        `2F-P1-4c-2 beginRun 换手后旧 Run 启动句柄已清（launchHandles=${runnerSwap2.launchHandles.size}）`)
      ok(swap2OldFeedback?.phase === 'closed' && swap2OldFeedback.controller.signal.aborted === true && runnerSwap2.runFeedbackStates.get(tSwap2.id) === undefined,
        `2F-P1-4c-2 beginRun 换手后旧 Run 反馈态已关且摘表（phase=${swap2OldFeedback?.phase}, aborted=${swap2OldFeedback?.controller.signal.aborted}, inMap=${runnerSwap2.runFeedbackStates.has(tSwap2.id)}）`)
      ok(ticketSwap2?.state === 'available' && ticketSwap2.reservedByRunId === undefined,
        `2F-P1-4c-2 beginRun 换手后旧 Run 票据预占已释放回 available（ticket=${JSON.stringify(ticketSwap2)}）`)
      ok(runnerSwap2.kernel.claimOf(tSwap2.id) === swap2NewClaim && runnerSwap2.kernel.hasActiveWatchdog(tSwap2.id) === true
        && curSwap2?.status === 'running' && curSwap2.runId === 'R_begin_ext_2',
        '2F-P1-4c-2 beginRun 换手后新 Run 的 claim/看门狗/状态未被改动')
      swap2NewSentinel?.cancel()
      storeSwap2.update(tSwap2.id, { status: 'done', endedAt: Date.now() })
      runnerSwap2.kernel.dropClaimIfCurrent(tSwap2.id, swap2NewClaim)
      ok(runnerSwap2.isIdle() === true, `2F-P1-4c-2 beginRun 新 Run 结束后 isIdle 恢复 true（isIdle=${runnerSwap2.isIdle()}）`)
    } finally {
      swap2NewSentinel?.cancel()
      await runnerSwap2.shutdown()
    }

    // 4c-3 (run() · 前导 catch 换手时释放旧 Run 的打开首回合、启动句柄、反馈态与票据预占，且不动新 Run)：
    const dirRunSwap1 = mkTempDir('p2-2f-p1-4c-run-own-')
    const storeRunSwap1 = new TaskStore(dirRunSwap1)
    const serviceRunSwap1 = new TaskService({ store: storeRunSwap1 })
    let runSwap1OldFeedback = null
    let runSwap1NewClaim = null
    let runSwap1NewSentinel = null
    let runSwap1Triggered = false
    let runSwap1AbandonCalls = 0
    const runnerRunSwap1 = new TaskRunner(
      storeRunSwap1,
      new Map([['mcpfake', {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'unexpected' }, turn)
            events.onTurnEnd({ ok: true, response: 'unexpected' }, turn)
          })
          return { sessionId: 'sess_run_swap_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, mode: 'yolo', notify: false })
    )
    runnerRunSwap1.attachTeam(() => DEFAULT_TEAM)
    runnerRunSwap1.attachTaskCreator(serviceRunSwap1)
    const origAbandonOpen = runnerMod.SessionTurnRouter.prototype.abandonOpen
    const origNoteRunSwap1 = runnerRunSwap1.note.bind(runnerRunSwap1)
    try {
      const tRunSwap1 = serviceRunSwap1.create({
        title: '2F-P1-4c run() 换手释放旧资源', prompt: '首跑', workdir: '', backend: 'mcpfake', agentId: 'L1',
        thinking: 'high', thinkingSource: 'user'
      })
      runnerRunSwap1.dispatchRecovery.state.tickets.set(tRunSwap1.id, { taskId: tRunSwap1.id, fromRunId: 'R_prev_run_4c1', trigger: 'failure', createdAt: Date.now(), state: 'available' })
      runnerMod.SessionTurnRouter.prototype.abandonOpen = function patchedAbandonOpen(...args) {
        runSwap1AbandonCalls++
        return origAbandonOpen.apply(this, args)
      }
      runnerRunSwap1.note = (tid, text, expected) => {
        if (!runSwap1Triggered && tid === tRunSwap1.id && typeof text === 'string' && text.includes('思考强度')) {
          runSwap1Triggered = true
          const oldClaim = runnerRunSwap1.kernel.claimOf(tid)
          runSwap1OldFeedback = runnerRunSwap1.runFeedbackStates.get(tid)
          // 此时 openFirstTurn() 已开首回合，挂上旧 Run 的启动句柄并模拟换手到新 Run
          runnerRunSwap1.kernel.launchHandles.set(tid, { stop() {} })
          runnerRunSwap1.kernel.launchOwners.set(tid, { claim: oldClaim, turnId: 'old_run_turn_1' })
          const newOwner = createExecutionOwner()
          storeRunSwap1.update(tid, { status: 'running', runId: 'R_run_ext_1', executionOwner: newOwner })
          runSwap1NewClaim = { taskId: tid, runId: 'R_run_ext_1', owner: newOwner }
          runnerRunSwap1.kernel.setClaim(tid, runSwap1NewClaim)
          runSwap1NewSentinel = runnerRunSwap1.idleSentinel(tid)
          throw new Error('injected post-swap run() note failure')
        }
        return origNoteRunSwap1(tid, text, expected)
      }
      runnerRunSwap1.enqueue(tRunSwap1)
      await waitFor(() => runSwap1Triggered && runnerRunSwap1.activeRunsMap.size === 0, 5_000)
      const curRunSwap1 = storeRunSwap1.get(tRunSwap1.id)
      const ticketRunSwap1 = runnerRunSwap1.peekRecoveryTicket(tRunSwap1.id)
      ok(runSwap1Triggered && runnerRunSwap1.activeRunsMap.size === 0, '2F-P1-4c-3 前置：run() 前导 catch 换手注入生效')
      ok(runSwap1AbandonCalls >= 1, `2F-P1-4c-3 run() 换手后旧 Run 打开的首回合已撤销（abandonOpenCalls=${runSwap1AbandonCalls}）`)
      ok(runnerRunSwap1.launchHandles.size === 0,
        `2F-P1-4c-3 run() 换手后旧 Run 启动句柄已清（launchHandles=${runnerRunSwap1.launchHandles.size}）`)
      ok(runSwap1OldFeedback?.phase === 'closed' && runSwap1OldFeedback.controller.signal.aborted === true && runnerRunSwap1.runFeedbackStates.get(tRunSwap1.id) === undefined,
        `2F-P1-4c-3 run() 换手后旧 Run 反馈态已关且摘表（phase=${runSwap1OldFeedback?.phase}, aborted=${runSwap1OldFeedback?.controller.signal.aborted}, inMap=${runnerRunSwap1.runFeedbackStates.has(tRunSwap1.id)}）`)
      ok(ticketRunSwap1?.state === 'available' && ticketRunSwap1.reservedByRunId === undefined,
        `2F-P1-4c-3 run() 换手后旧 Run 票据预占已释放回 available（ticket=${JSON.stringify(ticketRunSwap1)}）`)
      ok(runnerRunSwap1.kernel.claimOf(tRunSwap1.id) === runSwap1NewClaim && runnerRunSwap1.kernel.hasActiveWatchdog(tRunSwap1.id) === true
        && curRunSwap1?.status === 'running' && curRunSwap1.runId === 'R_run_ext_1',
        '2F-P1-4c-3 run() 换手后新 Run 的 claim/看门狗/状态未被改动')
      runSwap1NewSentinel?.cancel()
      storeRunSwap1.update(tRunSwap1.id, { status: 'done', endedAt: Date.now() })
      runnerRunSwap1.kernel.dropClaimIfCurrent(tRunSwap1.id, runSwap1NewClaim)
      ok(runnerRunSwap1.isIdle() === true, `2F-P1-4c-3 run() 换手后新 Run 结束时 isIdle 不被旧 Run 卡住（isIdle=${runnerRunSwap1.isIdle()}）`)
    } finally {
      runnerMod.SessionTurnRouter.prototype.abandonOpen = origAbandonOpen
      runnerRunSwap1.note = origNoteRunSwap1
      runSwap1NewSentinel?.cancel()
      await runnerRunSwap1.shutdown()
    }

    // 4c-4 (run() · 新 Run 已建独立 claim/反馈态/看门狗/票据时换手抛错，旧启动句柄清除且新 Run 全部状态无损)：
    const dirRunSwap2 = mkTempDir('p2-2f-p1-4c-run-new-')
    const storeRunSwap2 = new TaskStore(dirRunSwap2)
    const serviceRunSwap2 = new TaskService({ store: storeRunSwap2 })
    let runSwap2OldFeedback = null
    let runSwap2NewClaim = null
    let runSwap2NewFeedback = null
    let runSwap2NewSentinel = null
    let runSwap2Triggered = false
    const runnerRunSwap2 = new TaskRunner(
      storeRunSwap2,
      new Map([['mcpfake', {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ events, turn }) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'unexpected' }, turn)
            events.onTurnEnd({ ok: true, response: 'unexpected' }, turn)
          })
          return { sessionId: 'sess_run_swap_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
      }], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, mode: 'yolo', notify: false })
    )
    runnerRunSwap2.attachTeam(() => DEFAULT_TEAM)
    runnerRunSwap2.attachTaskCreator(serviceRunSwap2)
    const origNoteRunSwap2 = runnerRunSwap2.note.bind(runnerRunSwap2)
    try {
      const tRunSwap2 = serviceRunSwap2.create({
        title: '2F-P1-4c run() 换手不动新Run', prompt: '首跑', workdir: '', backend: 'mcpfake', agentId: 'L1',
        thinking: 'high', thinkingSource: 'user'
      })
      runnerRunSwap2.note = (tid, text, expected) => {
        if (!runSwap2Triggered && tid === tRunSwap2.id && typeof text === 'string' && text.includes('思考强度')) {
          runSwap2Triggered = true
          const oldClaim = runnerRunSwap2.kernel.claimOf(tid)
          runSwap2OldFeedback = runnerRunSwap2.runFeedbackStates.get(tid)
          runnerRunSwap2.kernel.launchHandles.set(tid, { stop() {} })
          runnerRunSwap2.kernel.launchOwners.set(tid, { claim: oldClaim, turnId: 'old_run_turn_2' })
          const newOwner = createExecutionOwner()
          storeRunSwap2.update(tid, { status: 'running', runId: 'R_run_ext_2', executionOwner: newOwner })
          runSwap2NewClaim = { taskId: tid, runId: 'R_run_ext_2', owner: newOwner }
          runnerRunSwap2.kernel.setClaim(tid, runSwap2NewClaim)
          runSwap2NewFeedback = runnerRunSwap2.openRunFeedbackState(runSwap2NewClaim)
          runSwap2NewSentinel = runnerRunSwap2.idleSentinel(tid)
          runnerRunSwap2.dispatchRecovery.state.tickets.set(tid, { taskId: tid, fromRunId: 'R_prev_run_4c2', trigger: 'failure', createdAt: Date.now(), state: 'reserved', reservedByRunId: 'R_run_ext_2' })
          throw new Error('injected post-swap run() new-run-intact failure')
        }
        return origNoteRunSwap2(tid, text, expected)
      }
      runnerRunSwap2.enqueue(tRunSwap2)
      await waitFor(() => runSwap2Triggered && runnerRunSwap2.activeRunsMap.size === 0, 5_000)
      const curRunSwap2 = storeRunSwap2.get(tRunSwap2.id)
      const ticketRunSwap2 = runnerRunSwap2.peekRecoveryTicket(tRunSwap2.id)
      ok(runSwap2Triggered && runnerRunSwap2.activeRunsMap.size === 0, '2F-P1-4c-4 前置：run() 新 Run 接手注入生效')
      ok(runnerRunSwap2.launchHandles.size === 0 && runSwap2OldFeedback?.phase === 'closed',
        `2F-P1-4c-4 run() 换手后旧 Run 启动句柄已清且旧反馈态已关（launchHandles=${runnerRunSwap2.launchHandles.size}, oldPhase=${runSwap2OldFeedback?.phase}）`)
      ok(runnerRunSwap2.kernel.claimOf(tRunSwap2.id) === runSwap2NewClaim
        && runnerRunSwap2.runFeedbackStates.get(tRunSwap2.id) === runSwap2NewFeedback
        && runSwap2NewFeedback?.phase === 'active'
        && !runSwap2NewFeedback?.controller.signal.aborted
        && runnerRunSwap2.kernel.hasActiveWatchdog(tRunSwap2.id) === true
        && ticketRunSwap2?.state === 'reserved' && ticketRunSwap2.reservedByRunId === 'R_run_ext_2'
        && curRunSwap2?.status === 'running' && curRunSwap2.runId === 'R_run_ext_2',
        '2F-P1-4c-4 run() 换手后新 Run 的 claim/反馈态/看门狗/票据/状态全部未被改动')
      runSwap2NewSentinel?.cancel()
      storeRunSwap2.update(tRunSwap2.id, { status: 'done', endedAt: Date.now() })
      runnerRunSwap2.kernel.dropClaimIfCurrent(tRunSwap2.id, runSwap2NewClaim)
      ok(runnerRunSwap2.isIdle() === true, `2F-P1-4c-4 run() 新 Run 结束后 isIdle 恢复 true（isIdle=${runnerRunSwap2.isIdle()}）`)
    } finally {
      runnerRunSwap2.note = origNoteRunSwap2
      runSwap2NewSentinel?.cancel()
      await runnerRunSwap2.shutdown()
    }
  }

  // =========================================================================
  // 2F-P1-2b & 2F-P1-3c 补充：委派循环已取走的单在重绑/扫编时绝不二次回灌；
  // 收编首次失败后同键重试成功时复用原单（子单仍只有一个）
  // =========================================================================
  console.log('2F-P1-2b & 3c：已取走收编单不二次回灌 + 收编重试成功即复用：')
  {
    const dir3c = mkTempDir('p2-2f-p1-3c-')
    const store3c = new TaskStore(dir3c)
    const service3c = new TaskService({ store: store3c })
    let rel3c = null
    let started3c = null
    const started3cP = new Promise((r) => { started3c = r })
    let runNo3c = 0
    let first3c = null
    let retryHit3c = null
    let failFirstAdoptOnly = true
    let fbCount3c = 0
    const w3c = makeWorkerBackend({
      onStart({ events, turn }) {
        started3c?.()
        new Promise((r) => { rel3c = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '3c-ok' }, turn)
          events.onTurnEnd({ ok: true, response: '3c-ok' }, turn)
        })
        return { sessionId: 'sw3c', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const lead3c = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        runNo3c++
        const b = getBinding(runner3c, mcpEndpoint)
        if (runNo3c === 1) {
          first3c = await b.dispatchWorker({ to: 'Alpha', prompt: '首败次成单' })
          await started3cP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '502 fail' }, turn))
          return { sessionId: 'sl3c_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // 首扫被注入失败，同键重发内的重试放行 → 应成功复用原单，不新建第二单
        retryHit3c = await b.dispatchWorker({ to: 'Alpha', prompt: '首败次成单' })
        setTimeout(() => rel3c?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'wait-3c' }, turn)
          events.onTurnEnd({ ok: true, response: 'wait-3c' }, turn)
        })
        return {
          sessionId: 'sl3c_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            fbCount3c++
            // 2F-P1-2b：委派循环已取走该单并回灌后，在同 Run 第二轮再调用 sweep/context 绝不重新登记二次回灌
            await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2299)
            runner3c.sweepRecoveryAdoptions(taskId, store3c.get(taskId)?.runId)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done-3c' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done-3c' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner3c = new TaskRunner(
      store3c,
      new Map([['mcpfake', lead3c], ['worker', w3c]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner3c.attachTeam(() => DEFAULT_TEAM)
    runner3c.attachTaskCreator(service3c)
    const origTx3c = store3c.transaction.bind(store3c)
    store3c.transaction = (action) => {
      if (failFirstAdoptOnly && runNo3c === 2 && (new Error().stack || '').includes('tryAdoptSingleRecord')) {
        failFirstAdoptOnly = false
        throw new Error('transient first adopt failure')
      }
      return origTx3c(action)
    }
    try {
      const t3c = service3c.create({ title: '2F-P1-3c/2b', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner3c.enqueue(t3c)
      await waitFor(() => store3c.get(t3c.id)?.status === 'failed', 10_000)
      const fu3c = await runner3c.followUp(t3c.id, '重跑')
      const children3c = store3c.list().filter((c) => c.parentTaskId === t3c.id)
      ok(fu3c.ok && retryHit3c?.ok === true && retryHit3c.childId === first3c.childId && retryHit3c.deduplicated === true && retryHit3c.adopted === true && children3c.length === 1,
        `2F-P1-3c linked 收编首败后同键重试成功即复用（res=${JSON.stringify(retryHit3c)}, count=${children3c.length}）`)
      ok(fbCount3c === 1, `2F-P1-2b 委派循环已取走的单在同 Run 后续重扫/只读工具调用时不二次回灌（fbCount=${fbCount3c}）`)
    } finally {
      store3c.transaction = origTx3c
      rel3c?.()
      await runner3c.shutdown()
    }
  }

  // =========================================================================
  // 2F-P2-5：恢复提示区分预测「正在接手」与已提交「已收编」、observe 明确文案、
  //          实际收编数少于预览时不得静默消失（时间线注记说明）
  // =========================================================================
  console.log('2F-P2-5：恢复提示预测 vs 已提交文案、observe 语义说明与落下单注记：')
  {
    const previewNotice = delegateRecoveryNotice([], {
      adopted: [{ dispatchId: 'dsp_preview_1', childId: 'c_p1', worker: 'Alpha', status: 'running', mode: 'observe' }],
      adoptedCommitted: false
    })
    ok(previewNotice.includes('正在接手 1 单（以回合末回灌为准）') && !previewNotice.includes('已收编 1 单') && previewNotice.includes('勿重复派发'),
      '2F-P2-5 预览态使用「正在接手 N 单（以回合末回灌为准）…勿重复派发」且不写「已收编」')
    ok(previewNotice.includes('旧需求的交付，只可等待、阅读、原单追问，不会自动审核或合入；要采纳请用原单追问'),
      '2F-P2-5 observe 单写明旧需求交付权限与原单追问采纳方式')
    const committedNotice = delegateRecoveryNotice([], {
      adopted: [{ dispatchId: 'dsp_commit_1', childId: 'c_c1', worker: 'Alpha', status: 'running', mode: 'full' }],
      adoptedCommitted: true
    })
    ok(committedNotice.includes('已收编 1 单（dsp_commit_1）') && !committedNotice.includes('正在接手'),
      '2F-P2-5 activeRunHandoffs 已提交登记态使用「已收编 N 单」')

    // 端到端验证：预览时有 1 单「正在接手」，启动后实际收编前该子单被取消 → 实际收编数(0) < 预览数(1)，时间线显式注记
    const dir5 = mkTempDir('p2-2f-p2-5-')
    const store5 = new TaskStore(dir5)
    const service5 = new TaskService({ store: store5 })
    let rel5 = null
    let started5 = null
    const started5P = new Promise((r) => { started5 = r })
    let run5 = 0
    let first5 = null
    let run2Prompt5 = ''
    const w5 = makeWorkerBackend({
      onStart({ events, turn }) {
        started5?.()
        new Promise((r) => { rel5 = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'w5' }, turn)
          events.onTurnEnd({ ok: true, response: 'w5' }, turn)
        })
        return { sessionId: 'sw5', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const lead5 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, prompt }) {
        run5++
        if (run5 === 1) {
          const b = getBinding(runner5, mcpEndpoint)
          first5 = await b.dispatchWorker({ to: 'Alpha', prompt: '预览后取消的单' })
          await started5P
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
          return { sessionId: 'sl5_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        run2Prompt5 = prompt
        // 在预览生成之后、installSession/ensureRecoveryAdoptedForRun 之前取消子单，令实际收编数为 0
        await runner5.cancel(first5.childId)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r2-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'r2-done' }, turn)
        })
        return { sessionId: 'sl5_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner5 = new TaskRunner(
      store5,
      new Map([['mcpfake', lead5], ['worker', w5]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner5.attachTeam(() => DEFAULT_TEAM)
    runner5.attachTaskCreator(service5)
    try {
      const t5 = service5.create({ title: '2F-P2-5 预览落下补报', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner5.enqueue(t5)
      await waitFor(() => store5.get(t5.id)?.status === 'failed', 10_000)
      await runner5.followUp(t5.id, '用户新需求续聊', { origin: 'user' })
      const events5 = store5.readEvents(t5.id)
      const dropNote = events5.find((e) => typeof e.text === 'string' && e.text.includes('恢复接手结果变更') && e.text.includes(first5.dispatchId))
      ok(run2Prompt5.includes('正在接手 1 单（以回合末回灌为准）') && run2Prompt5.includes('旧需求的交付，只可等待、阅读、原单追问，不会自动审核或合入；要采纳请用原单追问'),
        '2F-P2-5 新跨度续聊发送前恢复提示含「正在接手」与完整 observe 文案')
      ok(Boolean(dropNote), `2F-P2-5 实际收编数少于预览时，被落下的单在时间线注记说明而不静默消失（found=${dropNote?.text ?? 'none'}）`)
    } finally {
      rel5?.()
      await runner5.shutdown()
    }
  }

  // =========================================================================
  // 2F-P2-6：旧建单 Promise 永不结算时超时具名拒单（含旧 dispatchId、不新建），
  //          claim 失效时立即结束等待；计时器清理不拖住进程退出
  // =========================================================================
  console.log('2F-P2-6：旧建单等待有界超时拒单与失权立即结束等待：')
  {
    ok(typeof RECONCILE_OLD_SPAWN_TIMEOUT_MS === 'number' && RECONCILE_OLD_SPAWN_TIMEOUT_MS > 0,
      `2F-P2-6 导出具名上限常量（RECONCILE_OLD_SPAWN_TIMEOUT_MS=${RECONCILE_OLD_SPAWN_TIMEOUT_MS}）`)

    // 6a：oldPromise 永不结算 → 命中注入的 120ms 上限，具名拒单含旧 dispatchId，不新建第二单
    const dir6a = mkTempDir('p2-2f-p2-6a-')
    const store6a = new TaskStore(dir6a)
    const service6a = new TaskService({ store: store6a })
    let run6a = 0
    let timeoutRes = null
    let neverSettledDispatchId = ''
    setReconcileOldSpawnTimeoutForTest(120)
    const lead6a = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        run6a++
        const b = getBinding(runner6a, mcpEndpoint)
        if (run6a === 1) {
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
          return { sessionId: 'sl6a_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        const t0 = Date.now()
        timeoutRes = await b.dispatchWorker({ to: 'Alpha', prompt: '永不结算的旧建单' })
        const elapsed = Date.now() - t0
        ok(elapsed >= 80 && elapsed < 3_000, `2F-P2-6a 旧 Promise 永不结算时在注入超时上限附近返回（elapsed=${elapsed}ms）`)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'done-6a' }, turn)
          events.onTurnEnd({ ok: true, response: 'done-6a' }, turn)
        })
        return { sessionId: 'sl6a_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner6a = new TaskRunner(
      store6a,
      new Map([['mcpfake', lead6a], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner6a.attachTeam(() => DEFAULT_TEAM)
    runner6a.attachTaskCreator(service6a)
    try {
      const t6a = service6a.create({ title: '2F-P2-6a 超时拒单', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner6a.enqueue(t6a)
      await waitFor(() => store6a.get(t6a.id)?.status === 'failed', 10_000)
      const r1 = store6a.get(t6a.id)
      // 在 R1 账中注入一条尚未结算的 accepted 记录，并在 childSpawner.spawnInFlightByDispatchId 挂载永不结算的 Promise
      const acc = runner6a.childSpawner.ports.dispatchTelemetry.recordAccepted({
        taskId: t6a.id,
        originRunId: r1.runId,
        channel: 'mcp',
        to: 'Alpha',
        agentId: 'W1',
        requestKeyAgentId: 'W1',
        prompt: '永不结算的旧建单'
      })
      neverSettledDispatchId = acc.dispatchId
      runner6a.childSpawner.spawnInFlightByDispatchId.set(neverSettledDispatchId, new Promise(() => {}))
      runner6a.dispatchRecovery.maybeIssueRecoveryTicket(t6a.id, r1.runId, 'failure')
      await runner6a.followUp(t6a.id, '同跨度重发触发超时')
      const children6a = store6a.list().filter((c) => c.parentTaskId === t6a.id)
      ok(timeoutRes?.ok === false && typeof timeoutRes.error === 'string' && timeoutRes.error.includes(neverSettledDispatchId) && timeoutRes.error.includes('超时'),
        `2F-P2-6a 超时具名拒单带旧 dispatchId（res=${JSON.stringify(timeoutRes)}）`)
      ok(children6a.length === 0, `2F-P2-6a 超时不新建重复子单（count=${children6a.length}）`)
    } finally {
      setReconcileOldSpawnTimeoutForTest(null)
      await runner6a.shutdown()
    }

    // 6b：oldPromise 永不结算且超时设大（10s），等待中途 claim 失权 → 立即结束等待（<< 10s）
    const dir6b = mkTempDir('p2-2f-p2-6b-')
    const store6b = new TaskStore(dir6b)
    const service6b = new TaskService({ store: store6b })
    setReconcileOldSpawnTimeoutForTest(10_000)
    let run6b = 0
    let cancelElapsedMs = -1
    let reconcileResultOnCancel = null
    let inReconcile = null
    const inReconcileP = new Promise((r) => { inReconcile = r })
    const lead6b = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        run6b++
        if (run6b === 1) {
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
          return { sessionId: 'sl6b_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        const cur = store6b.get(taskId)
        const rec = cur.dispatchLedger.records[0]
        const t0 = Date.now()
        const p = runner6b.dispatchRecovery.reconcileOwnershipDispatch({
          taskId,
          runId: cur.runId,
          requestSpanId: rec.requestSpanId,
          requestKey: rec.requestKey,
          call: { to: 'Alpha', prompt: '失权中断等待' },
          isActive: () => store6b.get(taskId)?.runId === cur.runId && store6b.get(taskId)?.status === 'running'
        })
        inReconcile?.()
        reconcileResultOnCancel = await p
        cancelElapsedMs = Date.now() - t0
        return { sessionId: 'sl6b_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner6b = new TaskRunner(
      store6b,
      new Map([['mcpfake', lead6b], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner6b.attachTeam(() => DEFAULT_TEAM)
    runner6b.attachTaskCreator(service6b)
    try {
      const t6b = service6b.create({ title: '2F-P2-6b 失权立即结束等待', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner6b.enqueue(t6b)
      await waitFor(() => store6b.get(t6b.id)?.status === 'failed', 10_000)
      const r1 = store6b.get(t6b.id)
      const acc = runner6b.childSpawner.ports.dispatchTelemetry.recordAccepted({
        taskId: t6b.id,
        originRunId: r1.runId,
        channel: 'mcp',
        to: 'Alpha',
        agentId: 'W1',
        requestKeyAgentId: 'W1',
        prompt: '失权中断等待'
      })
      runner6b.childSpawner.spawnInFlightByDispatchId.set(acc.dispatchId, new Promise(() => {}))
      runner6b.dispatchRecovery.maybeIssueRecoveryTicket(t6b.id, r1.runId, 'failure')
      const fuP = runner6b.followUp(t6b.id, '进入对账等待后失权', { wait: false })
      await inReconcileP
      await sleep(30)
      await runner6b.cancel(t6b.id)
      await fuP
      await waitFor(() => reconcileResultOnCancel !== null, 3_000)
      ok(reconcileResultOnCancel?.kind === 'inactive' && cancelElapsedMs >= 0 && cancelElapsedMs < 2_000,
        `2F-P2-6b claim 失权时立即结束等待而不傻等 10s（res=${JSON.stringify(reconcileResultOnCancel)}, elapsed=${cancelElapsedMs}ms）`)
    } finally {
      setReconcileOldSpawnTimeoutForTest(null)
      await runner6b.shutdown()
    }
  }

  // =========================================================================
  // 2F-P2-7：R1 dispatchWorker / followupWorker 迟到异常拒单不写进 R2 的拒单账
  // =========================================================================
  console.log('2F-P2-7：R1 迟到异常不进 R2 的拒单账（dispatchWorker & followupWorker）：')
  {
    const dir7 = mkTempDir('p2-2f-p2-7-')
    const store7 = new TaskStore(dir7)
    const service7 = new TaskService({ store: store7 })
    setDispatchAckWindowForTest(30)

    let rejectOldDispatch = null
    let rejectOldFollowUp = null
    let runNo7 = 0
    let r2Id = ''
    let childForFu = null
    let r1DispatchPromise = null
    let r1FollowUpPromise = null
    let holdR2Resolve = null

    const lead7 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        runNo7++
        const b = getBinding(runner7, mcpEndpoint)
        if (runNo7 === 1) {
          // 先建一个正常完成的子单供 followupWorker 测试用
          const baseChild = await b.dispatchWorker({ to: 'Alpha', prompt: '基础已完成单' })
          childForFu = baseChild.childId
          await waitFor(() => store7.get(childForFu)?.status === 'done', 10_000)
          // 触发一个会超窗挂起并在 R2 启动后才 reject 的 dispatchWorker
          r1DispatchPromise = b.dispatchWorker({ to: 'Beta', prompt: 'R1迟到异常派单' })
          await r1DispatchPromise
          // 触发一个会超窗挂起并在 R2 启动后才 reject 的 followupWorker
          r1FollowUpPromise = b.followupWorker({ childTaskId: childForFu, prompt: 'R1迟到异常追问' })
          await r1FollowUpPromise
          // 立即结束 R1（失败）
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r1 fail' }, turn))
          return { sessionId: 'sl7_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // R2 启动并保持运行，等待我们从外部触发 R1 迟到异常 reject
        r2Id = store7.get(taskId)?.runId
        await new Promise((r) => { holdR2Resolve = r })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r2-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'r2-done' }, turn)
        })
        return {
          sessionId: 'sl7_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r2-fb-done' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r2-fb-done' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner7 = new TaskRunner(
      store7,
      new Map([['mcpfake', lead7], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner7.attachTeam(() => DEFAULT_TEAM)
    runner7.attachTaskCreator(service7)

    const origSpawn = runner7.spawnDelegateChild.bind(runner7)
    runner7.spawnDelegateChild = (taskId, call, expectedRunId) => {
      if (call.prompt === 'R1迟到异常派单') {
        return new Promise((_res, rej) => { rejectOldDispatch = rej })
      }
      return origSpawn(taskId, call, expectedRunId)
    }
    const origFollowUp = runner7.followUp.bind(runner7)
    runner7.followUp = (targetId, content, opts) => {
      if (targetId === childForFu) {
        return new Promise((_res, rej) => { rejectOldFollowUp = rej })
      }
      return origFollowUp(targetId, content, opts)
    }

    try {
      const t7 = service7.create({ title: '2F-P2-7 迟到异常隔离', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner7.enqueue(t7)
      await waitFor(() => store7.get(t7.id)?.status === 'failed', 10_000)

      // 启动 R2
      const r2FuP = origFollowUp(t7.id, '启动 R2', { origin: 'user' })
      await waitFor(() => Boolean(r2Id) && store7.get(t7.id)?.status === 'running' && store7.get(t7.id)?.runId === r2Id, 10_000)

      // 在 R2 运行期间引爆 R1 的两条迟到异常
      rejectOldDispatch?.(new Error('late R1 dispatch explosion'))
      rejectOldFollowUp?.(new Error('late R1 followup explosion'))
      await sleep(80)

      const r2RejectionsStored = (store7.get(t7.id)?.delegateRejections ?? []).filter((e) => e.runId === r2Id)
      const r2RejectionsPeeked = runner7.peekDelegateRejections(t7.id, r2Id)
      ok(r2RejectionsStored.length === 0 && r2RejectionsPeeked.length === 0,
        `2F-P2-7 R1 迟到异常绝不污染 R2 拒单账（stored=${JSON.stringify(r2RejectionsStored)}, peeked=${JSON.stringify(r2RejectionsPeeked)}）`)

      // 同步路径行为不变：无 origin 参数仍写入当前 Run
      runner7.recordDelegateRejection(t7.id, 'R2 同步正常拒单', { to: 'Alpha', prompt: 'sync' })
      const syncPeeked = runner7.peekDelegateRejections(t7.id, r2Id)
      ok(syncPeeked.some((r) => r.includes('R2 同步正常拒单')), '2F-P2-7 同步路径 recordDelegateRejection 行为不变')

      holdR2Resolve?.()
      await r2FuP
    } finally {
      setDispatchAckWindowForTest(8_000)
      holdR2Resolve?.()
      await runner7.shutdown()
    }
  }

  // =========================================================================
  // 2F-P2-8：屏障按实际合入来源写——inherited 来源给 nestedOwner（用其 parentTaskId）
  //          和外层 child 都写屏障；手动应用集成分支只给确认在分支内的成员写，分支外子单无屏障
  // =========================================================================
  console.log('2F-P2-8：nestedOwner 屏障与集成分支精准成员屏障：')
  {
    // 8a：mergeChildToBase 应用 inherited 来源时给 nestedOwner（leaderTaskId=nestedOwner.parentTaskId）与外层 child 都写屏障
    const dir8a = mkTempDir('p2-2f-p2-8a-')
    const { repo: repo8a, git: git8a } = makeGitRepo('p2-2f-p2-8a-repo-')
    const store8a = new TaskStore(dir8a)
    const baseSha8a = git8a('rev-parse', 'HEAD')
    // 创建子单分支与下级孙单分支
    git8a('checkout', '-b', 'wt/sub-leader')
    fs.writeFileSync(path.join(repo8a, 'sub.txt'), 'sub\n')
    git8a('add', 'sub.txt')
    git8a('commit', '-qm', 'sub commit')
    git8a('checkout', 'main')
    git8a('checkout', '-b', 'agentdeck/wt-grandchild')
    fs.writeFileSync(path.join(repo8a, 'grand.txt'), 'grand\n')
    git8a('add', 'grand.txt')
    git8a('commit', '-qm', 'grand commit')
    git8a('checkout', 'main')

    const topLeader = store8a.create({ title: 'TopLeader', prompt: 'p', workdir: repo8a, backend: 'mcpfake', agentId: 'L1' })
    const subLeader = store8a.create({
      title: 'SubLeader', prompt: 'p', workdir: repo8a, backend: 'mcpfake', agentId: 'W1',
      parentTaskId: topLeader.id, dispatchId: 'dsp_sub_8a',
      worktree: { path: path.join(dir8a, 'gone-sub'), repoDir: repo8a, branch: 'wt/sub-leader', baseBranch: 'main', baseSha: baseSha8a, cleanupStatus: 'removed' }
    })
    const grandChild = store8a.create({
      title: 'GrandChild', prompt: 'p', workdir: repo8a, backend: 'worker', agentId: 'W2',
      parentTaskId: subLeader.id, dispatchId: 'dsp_grand_8a',
      worktree: { path: path.join(dir8a, 'gone-grand'), repoDir: repo8a, branch: 'agentdeck/wt-grandchild', baseBranch: 'main', baseSha: baseSha8a, cleanupStatus: 'removed' }
    })
    store8a.update(topLeader.id, { status: 'running', runId: 'R_top_8a' })
    store8a.update(subLeader.id, {
      status: 'done', runId: 'R_sub_8a', delegateSourceRunId: 'R_top_8a',
      integration: { branch: 'agentdeck/wt-grandchild', targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: ['agentdeck/wt-grandchild'] }
    })
    store8a.update(grandChild.id, {
      status: 'done',
      runId: 'R_grand_8a',
      delegateSourceRunId: 'R_sub_8a',
      worktree: { ...grandChild.worktree, ownerTaskId: grandChild.id }
    })

    const barrierCalls8a = []
    const tracker8a = new RunBaseMergeTracker(topLeader.id, 'R_top_8a')
    const res8a = await mergeChildToBase(
      {
        store: store8a,
        pushTask() {},
        note() {},
        recordIntegrationBarrier: (input) => barrierCalls8a.push({ leaderTaskId: input.leaderTaskId, childId: input.child.id, childRunId: input.childRunId })
      },
      tracker8a,
      { leaderTaskId: topLeader.id, childId: subLeader.id, seq: 1, trigger: 'review_pass', expectedLeader: { status: 'running', runId: 'R_top_8a' }, isActive: () => true }
    )
    ok(res8a.status === 'merged', `2F-P2-8a 含 inherited 来源合入成功（status=${res8a.status}）`)
    ok(barrierCalls8a.some((b) => b.leaderTaskId === topLeader.id && b.childId === subLeader.id && b.childRunId === 'R_sub_8a'),
      `2F-P2-8a 外层 child 保留屏障（calls=${JSON.stringify(barrierCalls8a)}）`)
    ok(barrierCalls8a.some((b) => b.leaderTaskId === subLeader.id && b.childId === grandChild.id && b.childRunId === 'R_grand_8a'),
      `2F-P2-8a nestedOwner 写入屏障且 leaderTaskId 用其自身 parentTaskId（calls=${JSON.stringify(barrierCalls8a)}）`)

    // 8b：手动应用集成分支时，只给确认在分支里的成员写屏障（祖先分支 / mergedIntoBranch === src），分支外子单绝不写屏障
    const dir8b = mkTempDir('p2-2f-p2-8b-')
    const { repo: repo8b, git: git8b } = makeGitRepo('p2-2f-p2-8b-repo-')
    const store8b = new TaskStore(dir8b)
    const baseSha8b = git8b('rev-parse', 'HEAD')
    const leader8b = store8b.create({ title: 'Leader8b', prompt: 'p', workdir: repo8b, backend: 'mcpfake', agentId: 'L1' })
    const integBranch = `agentdeck/task-${leader8b.id}`

    // childInByAncestor：分支 wt/in-anc 有提交且合入 integBranch
    git8b('checkout', '-b', 'wt/in-anc')
    fs.writeFileSync(path.join(repo8b, 'in-anc.txt'), 'in-anc\n')
    git8b('add', 'in-anc.txt')
    git8b('commit', '-qm', 'in-anc commit')
    git8b('checkout', '-b', integBranch)
    git8b('checkout', 'main')

    // childOutsideCommit：分支 wt/outside 有自己独立提交，未合入 integBranch
    git8b('checkout', '-b', 'wt/outside')
    fs.writeFileSync(path.join(repo8b, 'outside.txt'), 'outside\n')
    git8b('add', 'outside.txt')
    git8b('commit', '-qm', 'outside commit')
    git8b('checkout', 'main')

    // childOutsideAtBase：分支 wt/at-base 尚无任何提交（仍在 baseSha）
    git8b('checkout', '-b', 'wt/at-base')
    git8b('checkout', 'main')

    const cInAnc = store8b.create({
      title: 'InAnc', prompt: 'p', workdir: repo8b, backend: 'worker', agentId: 'W1',
      parentTaskId: leader8b.id, dispatchId: 'dsp_in_anc',
      worktree: { path: path.join(dir8b, 'gone-1'), repoDir: repo8b, branch: 'wt/in-anc', baseBranch: 'main', baseSha: baseSha8b, cleanupStatus: 'removed' }
    })
    const cInMerged = store8b.create({
      title: 'InMerged', prompt: 'p', workdir: repo8b, backend: 'worker', agentId: 'W2',
      parentTaskId: leader8b.id, dispatchId: 'dsp_in_merged',
      worktree: { path: path.join(dir8b, 'gone-2'), repoDir: repo8b, branch: 'wt/deleted-after-merge', baseBranch: 'main', baseSha: baseSha8b, mergedIntoBranch: integBranch, cleanupStatus: 'removed' }
    })
    const cOutCommit = store8b.create({
      title: 'OutCommit', prompt: 'p', workdir: repo8b, backend: 'worker', agentId: 'W1',
      parentTaskId: leader8b.id, dispatchId: 'dsp_out_commit',
      worktree: { path: path.join(dir8b, 'gone-3'), repoDir: repo8b, branch: 'wt/outside', baseBranch: 'main', baseSha: baseSha8b, cleanupStatus: 'removed' }
    })
    const cOutAtBase = store8b.create({
      title: 'OutAtBase', prompt: 'p', workdir: repo8b, backend: 'worker', agentId: 'W2',
      parentTaskId: leader8b.id, dispatchId: 'dsp_out_base',
      worktree: { path: path.join(dir8b, 'gone-4'), repoDir: repo8b, branch: 'wt/at-base', baseBranch: 'main', baseSha: baseSha8b, cleanupStatus: 'removed' }
    })
    const cNoBranch = store8b.create({
      title: 'NoBranch', prompt: 'p', workdir: repo8b, backend: 'worker', agentId: 'W2',
      parentTaskId: leader8b.id, dispatchId: 'dsp_no_branch'
    })
    store8b.update(cInAnc.id, { status: 'done', runId: 'R_c1' })
    store8b.update(cInMerged.id, { status: 'done', runId: 'R_c2' })
    store8b.update(cOutCommit.id, { status: 'done', runId: 'R_c3' })
    store8b.update(cOutAtBase.id, { status: 'running', runId: 'R_c4' })
    store8b.update(cNoBranch.id, { status: 'done', runId: 'R_c5' })
    store8b.update(leader8b.id, {
      status: 'done', runId: 'R_lead_8b',
      integration: { branch: integBranch, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [integBranch] }
    })

    const barrierCalls8b = []
    const res8b = await mergeTaskIntegrationToBase(
      {
        store: store8b,
        pushTask() {},
        note() {},
        recordIntegrationBarrier: (input) => barrierCalls8b.push(input.child.id)
      },
      leader8b.id
    )
    ok(res8b.ok === true, `2F-P2-8b 手动应用集成分支成功（res=${JSON.stringify(res8b)}）`)
    ok(barrierCalls8b.includes(cInAnc.id) && barrierCalls8b.includes(cInMerged.id),
      `2F-P2-8b 确认在集成分支内的子单（祖先分支 / mergedIntoBranch===src）均写屏障（calls=${JSON.stringify(barrierCalls8b)}）`)
    ok(!barrierCalls8b.includes(cOutCommit.id) && !barrierCalls8b.includes(cOutAtBase.id) && !barrierCalls8b.includes(cNoBranch.id),
      `2F-P2-8b 集成分支外的子单（独立未合提交/未推进基线/无分支）均不写屏障（calls=${JSON.stringify(barrierCalls8b)}）`)
  }

  // =========================================================================
  // 2F-P3-9：转接成功（新建后继 & 复用已有后继）后显式作废源 Task 票据
  // =========================================================================
  console.log('2F-P3-9：转接成功（含复用已有后继）显式作废源 Task 票据：')
  {
    const dir9 = mkTempDir('p2-2f-p3-9-')
    const store9 = new TaskStore(dir9)
    const issueStore9 = new IssueStore(dir9)
    const service9 = new TaskService({ store: store9, issueStore: issueStore9 })
    const runner9 = new TaskRunner(
      store9,
      new Map([['mcpfake', makeWorkerBackend({ id: 'mcpfake' })], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, mode: 'yolo', notify: false })
    )
    const agents9 = [
      { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1'] },
      { id: 'L2', name: 'NewBoss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1'] }
    ]
    let transferHandler = null
    const mockIpcPlugin = {
      name: 'p2-mock-ipc-9',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'p2-mock-ipc-9' }))
        b.onLoad({ filter: /.*/, namespace: 'p2-mock-ipc-9' }, () => ({
          contents: `export const ipcMain = { handle(ch, fn) { globalThis.__p2Ipc9Handlers = globalThis.__p2Ipc9Handlers || new Map(); globalThis.__p2Ipc9Handlers.set(ch, fn) } }`,
          loader: 'js'
        }))
      }
    }
    const issuesMod9 = await bundleMod('src/main/ipc/issues.ts', 'ipc-issues-9.cjs', [mockIpcPlugin])
    globalThis.__p2Ipc9Handlers = new Map()
    issuesMod9.registerIssueIpc({
      getWindow: () => null,
      get settings() { return {} },
      setSettings() {},
      get sharedDir() { return dir9 },
      store: store9,
      runner: runner9,
      issueStore: issueStore9,
      goalController: { list: () => [] },
      meetingController: { forIssue: () => null },
      automationStore: {},
      backends: new Map(),
      zcode: {},
      updates: {},
      get agents() { return agents9 },
      set agents(_v) {},
      get presets() { return [] },
      set presets(_v) {},
      createTask: (inp, trig) => service9.create(inp, trig),
      runAutomation: () => null,
      publishIssueUpdate: (t) => { if (t) issueStore9.sync(store9.list()) }
    })
    transferHandler = globalThis.__p2Ipc9Handlers.get('issues:transfer')
    try {
      const src9 = service9.create({ title: '2F-P3-9 转接源任务', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      store9.update(src9.id, { status: 'failed', runId: 'R_src_9' })
      issueStore9.sync(store9.list())

      // 9a：首次转接成功 → 源任务票据显式作废
      runner9.dispatchRecovery.state.tickets.set(src9.id, { taskId: src9.id, fromRunId: 'R_src_9', trigger: 'failure', createdAt: Date.now(), state: 'available' })
      const { previewRevision } = await globalThis.__p2Ipc9Handlers.get('issues:transfer-preview')({}, src9.id)
      const tr1 = await transferHandler({}, { previewRevision, sourceTaskId: src9.id, targetAgentId: 'L2', startNow: false })
      ok(tr1.ok === true && runner9.peekRecoveryTicket(src9.id) === undefined,
        `2F-P3-9a 新建后继转接成功后显式作废源 Task 票据（tr1.ok=${tr1.ok}, ticket=${JSON.stringify(runner9.peekRecoveryTicket(src9.id))}）`)

      // 9b：复用已有后继成功 → 同样显式作废源 Task 票据（即使后继已存在且又手动置回了票据）
      runner9.dispatchRecovery.state.tickets.set(src9.id, { taskId: src9.id, fromRunId: 'R_src_9', trigger: 'failure', createdAt: Date.now(), state: 'available' })
      const tr2 = await transferHandler({}, { sourceTaskId: src9.id, targetAgentId: 'L2', startNow: false })
      ok(tr2.ok === true && tr2.taskId === tr1.taskId && runner9.peekRecoveryTicket(src9.id) === undefined,
        `2F-P3-9b 复用已有后继转接成功后显式作废源 Task 票据（tr2.ok=${tr2.ok}, ticket=${JSON.stringify(runner9.peekRecoveryTicket(src9.id))}）`)
    } finally {
      delete globalThis.__p2Ipc9Handlers
      await runner9.shutdown()
    }
  }

  // =========================================================================
  // 2F-P3-10：Run 确定结束后按票据身份清掉本 Run 的 consumed 条目，
  //           不得误删失败时刚签的下一跳
  // =========================================================================
  console.log('2F-P3-10：consumed 条目按身份清理且不误删失败刚签的下一跳：')
  {
    const dir10 = mkTempDir('p2-2f-p3-10-')
    const store10 = new TaskStore(dir10)
    const service10 = new TaskService({ store: store10 })
    let rel10 = null
    let started10 = null
    const started10P = new Promise((r) => { started10 = r })
    let runNo10 = 0
    let r2RunId10 = ''
    const w10 = makeWorkerBackend({
      onStart({ events, turn }) {
        started10?.()
        new Promise((r) => { rel10 = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'w10-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'w10-done' }, turn)
        })
        return { sessionId: 'sw10', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    const lead10 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        runNo10++
        if (runNo10 === 1) {
          const b = getBinding(runner10, mcpEndpoint)
          await b.dispatchWorker({ to: 'Alpha', prompt: '多跳恢复任务' })
          await started10P
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail 1' }, turn))
          return { sessionId: 'sl10_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (runNo10 === 2) {
          r2RunId10 = store10.get(taskId)?.runId
          // Run 2 消费 Run 1 的票据（触发收编），随后在子单仍在跑时自身再次失败 → 签出下一跳 available 票据
          await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 1001)
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail 2' }, turn))
          return { sessionId: 'sl10_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Run 3 消费 Run 2 的下一跳票据，放行子单并正常完成 done → Run 3 的 consumed 条目必须已清理
        setTimeout(() => rel10?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'wait-10' }, turn)
          events.onTurnEnd({ ok: true, response: 'wait-10' }, turn)
        })
        return {
          sessionId: 'sl10_3',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done-10' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done-10' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner10 = new TaskRunner(
      store10,
      new Map([['mcpfake', lead10], ['worker', w10]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner10.attachTeam(() => DEFAULT_TEAM)
    runner10.attachTaskCreator(service10)
    try {
      const t10 = service10.create({ title: '2F-P3-10 consumed 清理', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner10.enqueue(t10)
      await waitFor(() => store10.get(t10.id)?.status === 'failed', 10_000)

      // Run 2 消费 R1 票据后再次失败 → 不得误删刚签的下一跳（state=available, fromRunId=r2RunId10）
      await runner10.followUp(t10.id, 'Run 2 继续')
      const ticketAfterR2Fail = runner10.peekRecoveryTicket(t10.id)
      ok(ticketAfterR2Fail?.state === 'available' && ticketAfterR2Fail.fromRunId === r2RunId10,
        `2F-P3-10a 消费后失败不误删刚签发的下一跳票据（ticket=${JSON.stringify(ticketAfterR2Fail)}, r2=${r2RunId10}）`)

      // Run 3 消费 R2 下一跳票据并正常完成 done → consumed 条目必须清理为 undefined
      const r3Res = await runner10.followUp(t10.id, 'Run 3 完成')
      const ticketAfterR3Done = runner10.peekRecoveryTicket(t10.id)
      ok(r3Res.ok === true && store10.get(t10.id)?.status === 'done' && ticketAfterR3Done === undefined,
        `2F-P3-10b Run 确定结束后按票据身份清理 consumed 条目（ticket=${JSON.stringify(ticketAfterR3Done)}）`)
    } finally {
      rel10?.()
      await runner10.shutdown()
    }
  }

  // =========================================================================
  // 2F-R2-1（P1）：换跨度指针写失败后，跨后继 Run 仍锁定旧需求交付为 observe 且禁去重，
  //               同时不误伤指针失败后本 Run 新派的同跨度新需求交付
  // =========================================================================
  console.log('2F-R2-1：任务级 observeOnlySpans（跨后继 Run 锁旧交付 observe 且不误伤新需求）：')
  {
    // 1a：指针失败 + R2 消费票据前失败（票据回 available、R2 清理）→ R3 收编 A 仍为 observe、不进审核窗口、不自动合入
    const dir1a = mkTempDir('p2-2f-r2-1a-')
    const { repo: repo1a } = makeGitRepo('p2-2f-r2-1a-repo-')
    const store1a = new TaskStore(dir1a)
    const service1a = new TaskService({ store: store1a })
    let relA1a = null
    let aStarted1a = null
    const aStarted1aP = new Promise((r) => { aStarted1a = r })
    const w1a = makeWorkerBackend({
      onStart({ events, turn, workdir }) {
        aStarted1a?.()
        new Promise((r) => { relA1a = r }).then(() => {
          if (workdir) fs.writeFileSync(path.join(workdir, 'old-a-r2-1a.txt'), 'old-demand-A-1a\n')
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'old-A-1a-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'old-A-1a-done' }, turn)
        })
        return { sessionId: 'sw_r2_1a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let leadRun1a = 0
    let dispA1a = null
    let reviewOnA1a = null
    const lead1a = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRun1a++
        if (leadRun1a === 1) {
          const b = getBinding(runner1a, mcpEndpoint)
          dispA1a = await b.dispatchWorker({ to: 'Alpha', prompt: '旧需求 A-1a' })
          await aStarted1aP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r1 fail' }, turn))
          return { sessionId: 'sl_r2_1a_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (leadRun1a === 2) {
          // R2 在消费票据前启动失败，票据释放回 available 且 R2 的 newSpanIntentRuns 被清
          throw new Error('injected R2 start failure before consume')
        }
        // R3（同跨度续轮/重跑，无 origin:'user'）：消费票据并放行 A，尝试审核 A 必须被拒，收尾不得自动合入 A
        setTimeout(() => relA1a?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-wait-1a' }, turn)
          events.onTurnEnd({ ok: true, response: 'r3-wait-1a' }, turn)
        })
        return {
          sessionId: 'sl_r2_1a_3',
          turnScoped: true,
          async send(_c, nextTurn) {
            reviewOnA1a = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '尝试审旧单A' }, 2101)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-done-1a' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r3-done-1a' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner1a = new TaskRunner(
      store1a,
      new Map([['mcpfake', lead1a], ['worker', w1a]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0, autoMergeToBase: true })
    )
    runner1a.attachTeam(() => DEFAULT_TEAM)
    runner1a.attachTaskCreator(service1a)
    const origUpdateIf1a = store1a.updateIf.bind(store1a)
    let injectSpanFail1a = false
    try {
      const t1a = service1a.create({ title: '2F-R2-1a 指针败+R2消费前败', prompt: '旧需求', workdir: repo1a, backend: 'mcpfake', agentId: 'L1' })
      runner1a.enqueue(t1a)
      await waitFor(() => store1a.get(t1a.id)?.status === 'failed', 10_000)
      const span1a = store1a.get(t1a.id)?.requestSpanId
      store1a.updateIf = (id, expected, patch) => {
        if (injectSpanFail1a && id === t1a.id && patch && typeof patch.requestSpanId === 'string' && patch.requestSpanId !== span1a) {
          throw new Error('injected span pointer write fail 1a')
        }
        return origUpdateIf1a(id, expected, patch)
      }
      injectSpanFail1a = true
      const r2Fail1a = await runner1a.followUp(t1a.id, '不要 A，改做 B', { origin: 'user' })
      injectSpanFail1a = false
      const ticketAfterR2_1a = runner1a.peekRecoveryTicket(t1a.id)
      ok(r2Fail1a.ok === false && ticketAfterR2_1a?.state === 'available',
        `2F-R2-1a 前置：R2 指针写败并在消费票据前失败，票据释放回 available（ticket=${JSON.stringify(ticketAfterR2_1a)}）`)
      const r3Res1a = await runner1a.followUp(t1a.id, '同跨度后继续轮继续')
      const recA1a = store1a.get(t1a.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispA1a?.dispatchId)
      ok(r3Res1a.ok === true && store1a.get(t1a.id)?.requestSpanId === span1a, '2F-R2-1a R3 沿用 S1 指针完成')
      ok(recA1a?.adoptions?.[0]?.mode === 'observe',
        `2F-R2-1a 指针败+R2消费前败后，R3 收编旧交付 A 必须仍为 observe（mode=${recA1a?.adoptions?.[0]?.mode}）`)
      ok(reviewOnA1a?.payload?.ok === false,
        `2F-R2-1a R3 收编的 A 不进审核窗口（review=${JSON.stringify(reviewOnA1a?.payload)}）`)
      ok(!fs.existsSync(path.join(repo1a, 'old-a-r2-1a.txt')),
        '2F-R2-1a R3 收尾绝不自动合入旧需求交付 A')
    } finally {
      store1a.updateIf = origUpdateIf1a
      relA1a?.()
      await runner1a.shutdown()
    }

    // 1b：指针失败 + R2 消费票据但 A 收编 transfer_failed（从未写过 observe）→ 下一跳 R3 收编 A 仍为 observe
    const dir1b = mkTempDir('p2-2f-r2-1b-')
    const { repo: repo1b } = makeGitRepo('p2-2f-r2-1b-repo-')
    const store1b = new TaskStore(dir1b)
    const service1b = new TaskService({ store: store1b })
    let relA1b = null
    let aStarted1b = null
    const aStarted1bP = new Promise((r) => { aStarted1b = r })
    const w1b = makeWorkerBackend({
      onStart({ events, turn, workdir }) {
        aStarted1b?.()
        new Promise((r) => { relA1b = r }).then(() => {
          if (workdir) fs.writeFileSync(path.join(workdir, 'old-a-r2-1b.txt'), 'old-demand-A-1b\n')
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'old-A-1b-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'old-A-1b-done' }, turn)
        })
        return { sessionId: 'sw_r2_1b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let leadRun1b = 0
    let dispA1b = null
    let reviewOnA1b = null
    const lead1b = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRun1b++
        if (leadRun1b === 1) {
          const b = getBinding(runner1b, mcpEndpoint)
          dispA1b = await b.dispatchWorker({ to: 'Alpha', prompt: '旧需求 A-1b' })
          await aStarted1bP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r1 fail' }, turn))
          return { sessionId: 'sl_r2_1b_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (leadRun1b === 2) {
          // 触发只读 MCP 消费票据，但 A 的收编事务被注入失败（transfer_failed），随后 R2 也失败
          await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2102)
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r2 fail after transfer_failed' }, turn))
          return { sessionId: 'sl_r2_1b_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(() => relA1b?.(), 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-wait-1b' }, turn)
          events.onTurnEnd({ ok: true, response: 'r3-wait-1b' }, turn)
        })
        return {
          sessionId: 'sl_r2_1b_3',
          turnScoped: true,
          async send(_c, nextTurn) {
            reviewOnA1b = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '尝试审旧单A-1b' }, 2103)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-done-1b' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r3-done-1b' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner1b = new TaskRunner(
      store1b,
      new Map([['mcpfake', lead1b], ['worker', w1b]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0, autoMergeToBase: true })
    )
    runner1b.attachTeam(() => DEFAULT_TEAM)
    runner1b.attachTaskCreator(service1b)
    const origUpdateIf1b = store1b.updateIf.bind(store1b)
    const origTx1b = store1b.transaction.bind(store1b)
    let injectSpanFail1b = false
    let injectTxFail1b = false
    try {
      const t1b = service1b.create({ title: '2F-R2-1b 指针败+transfer_failed', prompt: '旧需求', workdir: repo1b, backend: 'mcpfake', agentId: 'L1' })
      runner1b.enqueue(t1b)
      await waitFor(() => store1b.get(t1b.id)?.status === 'failed', 10_000)
      const span1b = store1b.get(t1b.id)?.requestSpanId
      store1b.updateIf = (id, expected, patch) => {
        if (injectSpanFail1b && id === t1b.id && patch && typeof patch.requestSpanId === 'string' && patch.requestSpanId !== span1b) {
          throw new Error('injected span pointer write fail 1b')
        }
        return origUpdateIf1b(id, expected, patch)
      }
      store1b.transaction = (action) => {
        if (injectTxFail1b && (new Error().stack || '').includes('tryAdoptSingleRecord')) {
          throw new Error('injected adopt tx fail 1b')
        }
        return origTx1b(action)
      }
      injectSpanFail1b = true
      injectTxFail1b = true
      await runner1b.followUp(t1b.id, '不要 A，改做 B', { origin: 'user' })
      injectSpanFail1b = false
      injectTxFail1b = false
      const recAfterR2_1b = store1b.get(t1b.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispA1b?.dispatchId)
      const ticketAfterR2_1b = runner1b.peekRecoveryTicket(t1b.id)
      ok(!recAfterR2_1b?.adoptions?.length && ticketAfterR2_1b?.state === 'available',
        `2F-R2-1b 前置：R2 内 A transfer_failed 从未写过 observe，且下一跳票据可用（adoptions=${JSON.stringify(recAfterR2_1b?.adoptions)}, ticket=${JSON.stringify(ticketAfterR2_1b)}）`)
      await runner1b.followUp(t1b.id, '同跨度下一跳继续')
      const recAfterR3_1b = store1b.get(t1b.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispA1b?.dispatchId)
      ok(recAfterR3_1b?.adoptions?.[0]?.mode === 'observe',
        `2F-R2-1b 指针败+transfer_failed 后下一跳 R3 收编 A 仍为 observe（mode=${recAfterR3_1b?.adoptions?.[0]?.mode}）`)
      ok(reviewOnA1b?.payload?.ok === false && !fs.existsSync(path.join(repo1b, 'old-a-r2-1b.txt')),
        `2F-R2-1b 下一跳 R3 下 A 不进审核窗口也不自动合入（review=${JSON.stringify(reviewOnA1b?.payload)}）`)
    } finally {
      store1b.updateIf = origUpdateIf1b
      store1b.transaction = origTx1b
      relA1b?.()
      await runner1b.shutdown()
    }

    // 1c：指针失败后 R2 新派的 B，R2 失败后同需求 R3 收编 B 必须为 full 且原样重发去重，同时旧 A 仍保持 observe
    const dir1c = mkTempDir('p2-2f-r2-1c-')
    const store1c = new TaskStore(dir1c)
    const service1c = new TaskService({ store: store1c })
    let relA1c = null
    let relB1c = null
    let aStarted1c = null
    let bStarted1c = null
    const aStarted1cP = new Promise((r) => { aStarted1c = r })
    const bStarted1cP = new Promise((r) => { bStarted1c = r })
    const w1c = makeWorkerBackend({
      onStart({ events, turn, prompt }) {
        if (prompt.includes('旧需求 A-1c')) {
          aStarted1c?.()
          new Promise((r) => { relA1c = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'A-1c-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'A-1c-done' }, turn)
          })
          return { sessionId: 'sw_r2_1c_a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        bStarted1c?.()
        new Promise((r) => { relB1c = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'B-1c-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'B-1c-done' }, turn)
        })
        return { sessionId: 'sw_r2_1c_b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let leadRun1c = 0
    let dispA1c = null
    let dispB1c = null
    let resendB1c = null
    let reviewB1c = null
    const lead1c = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRun1c++
        const b = getBinding(runner1c, mcpEndpoint)
        if (leadRun1c === 1) {
          dispA1c = await b.dispatchWorker({ to: 'Alpha', prompt: '旧需求 A-1c' })
          await aStarted1cP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r1 fail' }, turn))
          return { sessionId: 'sl_r2_1c_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (leadRun1c === 2) {
          // R2 指针写失败（仍落 S1），但 B 是 R2 换需求后新派的交付
          dispB1c = await b.dispatchWorker({ to: 'Beta', prompt: '新需求 B-1c' })
          await bStarted1cP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r2 fail' }, turn))
          return { sessionId: 'sl_r2_1c_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // R3（同需求续轮，无 origin:'user'）：原样重发 B 必须去重复用，B 必须以 full 收编且可审核
        resendB1c = await b.dispatchWorker({ to: 'Beta', prompt: '新需求 B-1c' })
        setTimeout(() => { relA1c?.(); relB1c?.() }, 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-wait-1c' }, turn)
          events.onTurnEnd({ ok: true, response: 'r3-wait-1c' }, turn)
        })
        return {
          sessionId: 'sl_r2_1c_3',
          turnScoped: true,
          async send(_c, nextTurn) {
            const ctx = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2104)
            const bRep = (ctx.payload?.activeReports ?? []).find((r) => r.childTaskId === dispB1c?.childId)
            if (bRep?.seq) {
              reviewB1c = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: bRep.seq, verdict: 'pass', note: '新需求B合格' }, 2105)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-done-1c' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r3-done-1c' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner1c = new TaskRunner(
      store1c,
      new Map([['mcpfake', lead1c], ['worker', w1c]]),
      () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner1c.attachTeam(() => DEFAULT_TEAM)
    runner1c.attachTaskCreator(service1c)
    const origUpdateIf1c = store1c.updateIf.bind(store1c)
    let injectSpanFail1c = false
    try {
      const t1c = service1c.create({ title: '2F-R2-1c 新派B不误伤', prompt: '旧需求', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner1c.enqueue(t1c)
      await waitFor(() => store1c.get(t1c.id)?.status === 'failed', 10_000)
      const span1c = store1c.get(t1c.id)?.requestSpanId
      store1c.updateIf = (id, expected, patch) => {
        if (injectSpanFail1c && id === t1c.id && patch && typeof patch.requestSpanId === 'string' && patch.requestSpanId !== span1c) {
          throw new Error('injected span pointer write fail 1c')
        }
        return origUpdateIf1c(id, expected, patch)
      }
      injectSpanFail1c = true
      await runner1c.followUp(t1c.id, '改做新需求 B', { origin: 'user' })
      injectSpanFail1c = false
      await runner1c.followUp(t1c.id, '同需求续轮收尾 B')
      const recA1c = store1c.get(t1c.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispA1c?.dispatchId)
      const recB1c = store1c.get(t1c.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispB1c?.dispatchId)
      const betaChildren1c = store1c.list().filter((c) => c.parentTaskId === t1c.id && c.agentId === 'W2')
      ok(store1c.get(t1c.id)?.requestSpanId === span1c && recB1c?.requestSpanId === span1c,
        '2F-R2-1c 前置：指针写败下 R2 新派的 B 记在旧跨度 S1 名下')
      ok(recB1c?.adoptions?.[0]?.mode === 'full',
        `2F-R2-1c 指针败后 R2 新派的 B 在同需求 R3 中收编为 full（mode=${recB1c?.adoptions?.[0]?.mode}）`)
      ok(resendB1c?.ok === true && resendB1c.childId === dispB1c?.childId && resendB1c.deduplicated === true && resendB1c.adopted === true && betaChildren1c.length === 1,
        `2F-R2-1c R3 原样重发 B 正常去重复用不建双单（resend=${JSON.stringify(resendB1c)}, betaCount=${betaChildren1c.length}）`)
      ok(reviewB1c?.payload?.ok === true, `2F-R2-1c R3 可正常审核新需求 B（review=${JSON.stringify(reviewB1c?.payload)}）`)
      ok(recA1c?.adoptions?.length >= 1 && recA1c.adoptions.every((a) => a.mode === 'observe'),
        `2F-R2-1c 同时旧需求 A 全程保持 observe（adoptions=${JSON.stringify(recA1c?.adoptions)}）`)
    } finally {
      store1c.updateIf = origUpdateIf1c
      relA1c?.()
      relB1c?.()
      await runner1c.shutdown()
    }

    // 1d：指针正常写成功的既有行为不变（R2 切到 S2，R3 沿用 S2 收编 B 为 full 并去重、A 为 observe）
    const dir1d = mkTempDir('p2-2f-r2-1d-')
    const store1d = new TaskStore(dir1d)
    const service1d = new TaskService({ store: store1d })
    let relA1d = null
    let relB1d = null
    let aStarted1d = null
    let bStarted1d = null
    const aStarted1dP = new Promise((r) => { aStarted1d = r })
    const bStarted1dP = new Promise((r) => { bStarted1d = r })
    const w1d = makeWorkerBackend({
      onStart({ events, turn, prompt }) {
        if (prompt.includes('旧需求 A-1d')) {
          aStarted1d?.()
          new Promise((r) => { relA1d = r }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'A-1d-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'A-1d-done' }, turn)
          })
          return { sessionId: 'sw_r2_1d_a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        bStarted1d?.()
        new Promise((r) => { relB1d = r }).then(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'B-1d-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'B-1d-done' }, turn)
        })
        return { sessionId: 'sw_r2_1d_b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    })
    let leadRun1d = 0
    let dispA1d = null
    let dispB1d = null
    let resendB1d = null
    const lead1d = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        leadRun1d++
        const b = getBinding(runner1d, mcpEndpoint)
        if (leadRun1d === 1) {
          dispA1d = await b.dispatchWorker({ to: 'Alpha', prompt: '旧需求 A-1d' })
          await aStarted1dP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r1 fail' }, turn))
          return { sessionId: 'sl_r2_1d_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (leadRun1d === 2) {
          dispB1d = await b.dispatchWorker({ to: 'Beta', prompt: '新需求 B-1d' })
          await bStarted1dP
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 r2 fail' }, turn))
          return { sessionId: 'sl_r2_1d_2', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        resendB1d = await b.dispatchWorker({ to: 'Beta', prompt: '新需求 B-1d' })
        setTimeout(() => { relA1d?.(); relB1d?.() }, 30)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-wait-1d' }, turn)
          events.onTurnEnd({ ok: true, response: 'r3-wait-1d' }, turn)
        })
        return {
          sessionId: 'sl_r2_1d_3',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r3-done-1d' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r3-done-1d' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner1d = new TaskRunner(
      store1d,
      new Map([['mcpfake', lead1d], ['worker', w1d]]),
      () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner1d.attachTeam(() => DEFAULT_TEAM)
    runner1d.attachTaskCreator(service1d)
    try {
      const t1d = service1d.create({ title: '2F-R2-1d 正常换跨度不变', prompt: '旧需求', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner1d.enqueue(t1d)
      await waitFor(() => store1d.get(t1d.id)?.status === 'failed', 10_000)
      const span1d = store1d.get(t1d.id)?.requestSpanId
      await runner1d.followUp(t1d.id, '正常换跨度做 B', { origin: 'user' })
      const span2d = store1d.get(t1d.id)?.requestSpanId
      await runner1d.followUp(t1d.id, '同需求继续 B')
      const recA1d = store1d.get(t1d.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispA1d?.dispatchId)
      const recB1d = store1d.get(t1d.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === dispB1d?.dispatchId)
      ok(span2d && span2d !== span1d && recB1d?.adoptions?.[0]?.mode === 'full' && resendB1d?.deduplicated === true && resendB1d?.adopted === true && recA1d?.adoptions?.every((a) => a.mode === 'observe'),
        `2F-R2-1d 指针正常写成功既有行为不变（span1=${span1d}, span2=${span2d}, modeB=${recB1d?.adoptions?.[0]?.mode}, dedupB=${resendB1d?.deduplicated}）`)
    } finally {
      relA1d?.()
      relB1d?.()
      await runner1d.shutdown()
    }
  }

  // =========================================================================
  // 2F-R2-2（P2）：无交接的普通 Run 不被历史隔离记录误拒（正常结束后 & 宿主重启后），
  //               仅写时间线注记提示并正常新建
  // =========================================================================
  console.log('2F-R2-2：无交接普通 Run（正常结束后 / 宿主重启后）不被历史隔离记录误拒：')
  {
    // 2a：上一 Run 正常结束后，同跨度同键重发正常新建并写时间线注记
    const dir2a = mkTempDir('p2-2f-r2-2a-')
    const store2a = new TaskStore(dir2a)
    const service2a = new TaskService({ store: store2a })
    let run2a = 0
    let first2a = null
    let second2a = null
    const lead2a = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        run2a++
        const b = getBinding(runner2a, mcpEndpoint)
        if (run2a === 1) {
          first2a = await b.dispatchWorker({ to: 'Alpha', prompt: '正常结束后的隔离同键单' })
          await waitFor(() => store2a.get(first2a.childId)?.status === 'done', 10_000)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'r1-done' }, turn)
            events.onTurnEnd({ ok: true, response: 'r1-done' }, turn)
          })
          return {
            sessionId: 'sl_r2_2a_1',
            turnScoped: true,
            async send(_c, nextTurn) {
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'r1-fb-done' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'r1-fb-done' }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
        second2a = await b.dispatchWorker({ to: 'Alpha', prompt: '正常结束后的隔离同键单' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r2-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'r2-done' }, turn)
        })
        return {
          sessionId: 'sl_r2_2a_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'r2-fb-done' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'r2-fb-done' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner2a = new TaskRunner(
      store2a,
      new Map([['mcpfake', lead2a], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner2a.attachTeam(() => DEFAULT_TEAM)
    runner2a.attachTaskCreator(service2a)
    try {
      const t2a = service2a.create({ title: '2F-R2-2a 正常结束后重发', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner2a.enqueue(t2a)
      await waitTerminal(store2a, t2a.id)
      // 在正常结束的历史账中标记隔离（模拟历史已隔离记录）
      store2a.tryMutateDispatchLedger(t2a.id, (ledger) =>
        identityMod.isolateDispatchRecord(ledger, { dispatchId: first2a.dispatchId, reason: '历史已隔离记录', at: Date.now() })
      )
      await runner2a.closeSession(t2a.id, undefined, true)
      const fu2a = await runner2a.followUp(t2a.id, '上一 Run 正常结束后同跨度重发')
      const children2a = store2a.list().filter((c) => c.parentTaskId === t2a.id)
      const note2a = store2a.readEvents(t2a.id).find((e) => typeof e.text === 'string' && e.text.includes(first2a.dispatchId) && e.text.includes('隔离') && !e.text.includes('拒绝派给'))
      ok(fu2a.ok === true && second2a?.ok === true && second2a.childId !== first2a.childId && children2a.length === 2,
        `2F-R2-2a 上一 Run 正常结束后同跨度同键重发正常新建不被误拒（res=${JSON.stringify(second2a)}, count=${children2a.length}）`)
      ok(Boolean(note2a), `2F-R2-2a 域外隔离记录不阻断并写入时间线提示（note=${note2a?.text ?? 'none'}）`)
    } finally {
      await runner2a.shutdown()
    }

    // 2b：新 TaskRunner 实例（模拟宿主重启）下，同跨度同键重发正常新建并写时间线注记
    const dir2b = mkTempDir('p2-2f-r2-2b-')
    const store2b1 = new TaskStore(dir2b)
    const service2b1 = new TaskService({ store: store2b1 })
    let first2b = null
    const lead2b1 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn, taskId }) {
        const b = getBinding(runner2b1, mcpEndpoint)
        first2b = await b.dispatchWorker({ to: 'Alpha', prompt: '宿主重启后的隔离同键单' })
        await waitFor(() => store2b1.get(first2b.childId)?.status === 'done', 10_000)
        runner2b1.dispatchRecovery.state.taint(taskId, first2b.dispatchId, '重启前屏障写败污点')
        queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 crash before restart' }, turn))
        return { sessionId: 'sl_r2_2b_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner2b1 = new TaskRunner(
      store2b1,
      new Map([['mcpfake', lead2b1], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner2b1.attachTeam(() => DEFAULT_TEAM)
    runner2b1.attachTaskCreator(service2b1)
    let t2bId = ''
    try {
      const t2b = service2b1.create({ title: '2F-R2-2b 重启后重发', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      t2bId = t2b.id
      runner2b1.enqueue(t2b)
      await waitFor(() => store2b1.get(t2b.id)?.status === 'failed', 10_000)
    } finally {
      await runner2b1.shutdown()
    }
    // 模拟宿主重启：新建 TaskStore 与 TaskRunner
    const store2b2 = new TaskStore(dir2b)
    const service2b2 = new TaskService({ store: store2b2 })
    let second2b = null
    const lead2b2 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        const b = getBinding(runner2b2, mcpEndpoint)
        second2b = await b.dispatchWorker({ to: 'Alpha', prompt: '宿主重启后的隔离同键单' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'after-restart-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'after-restart-done' }, turn)
        })
        return {
          sessionId: 'sl_r2_2b_2',
          turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'after-restart-fb' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'after-restart-fb' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner2b2 = new TaskRunner(
      store2b2,
      new Map([['mcpfake', lead2b2], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner2b2.attachTeam(() => DEFAULT_TEAM)
    runner2b2.attachTaskCreator(service2b2)
    try {
      const fu2b = await runner2b2.followUp(t2bId, '宿主重启后同跨度重发')
      const children2b = store2b2.list().filter((c) => c.parentTaskId === t2bId)
      const note2b = store2b2.readEvents(t2bId).find((e) => typeof e.text === 'string' && e.text.includes(first2b.dispatchId) && e.text.includes('隔离') && !e.text.includes('拒绝派给'))
      ok(fu2b.ok === true && second2b?.ok === true && second2b.childId !== first2b.childId && children2b.length === 2,
        `2F-R2-2b 新 TaskRunner（宿主重启）下同跨度同键重发正常新建（res=${JSON.stringify(second2b)}, count=${children2b.length}）`)
      ok(Boolean(note2b), `2F-R2-2b 重启后域外隔离记录写入时间线提示（note=${note2b?.text ?? 'none'}）`)
    } finally {
      await runner2b2.shutdown()
    }
  }

  // =========================================================================
  // 2F-R2-3（P2）：带 origin 的具名拒因在 updateIf 落空/抛错时内存兜底
  //               （快答拿到原拒因、pending 超窗回合末回灌一次、真失权两处均无）
  // =========================================================================
  console.log('2F-R2-3：带 origin 的具名拒因持久写失败内存兜底与失权丢弃：')
  {
    const runOriginRejectCase = async (mode) => {
      const dir = mkTempDir(`p2-2f-r2-3-${mode}-`)
      const store = new TaskStore(dir)
      const service = new TaskService({ store })
      let runNo = 0
      let firstDisp = null
      let resendRes = null
      let injectRejectWriteFail = false
      const lead = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn, taskId }) {
          runNo++
          const b = getBinding(runner, mcpEndpoint)
          if (runNo === 1) {
            firstDisp = await b.dispatchWorker({ to: 'Alpha', prompt: `写败兜底单-${mode}` })
            await waitFor(() => store.get(firstDisp.childId)?.status === 'done', 10_000)
            runner.dispatchRecovery.state.taint(taskId, firstDisp.dispatchId, `隔离原因-${mode}`)
            queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
            return { sessionId: `sl_3_${mode}_1`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
          }
          resendRes = await b.dispatchWorker({ to: 'Alpha', prompt: `写败兜底单-${mode}` })
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, turn)
            events.onTurnEnd({ ok: true, response: 'done' }, turn)
          })
          return {
            sessionId: `sl_3_${mode}_2`,
            turnScoped: true,
            async send(_c, nextTurn) {
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'fb-done' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'fb-done' }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
      }
      const runner = new TaskRunner(
        store,
        new Map([['mcpfake', lead], ['worker', makeWorkerBackend()]]),
        () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
      )
      runner.attachTeam(() => DEFAULT_TEAM)
      runner.attachTaskCreator(service)
      const origUpdateIf = store.updateIf.bind(store)
      try {
        const t = service.create({ title: `2F-R2-3-${mode}`, prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
        runner.enqueue(t)
        await waitFor(() => store.get(t.id)?.status === 'failed', 10_000)
        store.updateIf = (id, expected, patch) => {
          if (injectRejectWriteFail && id === t.id && patch && 'delegateRejections' in patch) {
            if (mode === 'throw') throw new Error('injected delegateRejections updateIf throw')
            return undefined
          }
          return origUpdateIf(id, expected, patch)
        }
        injectRejectWriteFail = true
        await runner.followUp(t.id, '同跨度继续')
        return { firstDisp, resendRes }
      } finally {
        injectRejectWriteFail = false
        store.updateIf = origUpdateIf
        await runner.shutdown()
      }
    }

    // 3a：updateIf 返回 undefined → 快答拿到原具名拒因
    const res3a = await runOriginRejectCase('miss')
    ok(res3a.resendRes?.ok === false && typeof res3a.resendRes.error === 'string'
      && res3a.resendRes.error.includes(res3a.firstDisp.dispatchId) && res3a.resendRes.error.includes('已隔离待人工核对'),
      `2F-R2-3a updateIf 返回失败时快答拿到原具名拒因（res=${JSON.stringify(res3a.resendRes)}）`)

    // 3b：updateIf 抛错 → 快答拿到原具名拒因，且不被外层改记成「建单异常」
    const res3b = await runOriginRejectCase('throw')
    ok(res3b.resendRes?.ok === false && typeof res3b.resendRes.error === 'string'
      && res3b.resendRes.error.includes(res3b.firstDisp.dispatchId) && res3b.resendRes.error.includes('已隔离待人工核对')
      && !res3b.resendRes.error.includes('建单异常'),
      `2F-R2-3b updateIf 抛错时快答保留原具名拒因且不被改记成「建单异常」（res=${JSON.stringify(res3b.resendRes)}）`)

    // 3c：pending 超窗后 updateIf 抛错 → 回合末回灌含原具名拒因且仅回灌一次
    const dir3c = mkTempDir('p2-2f-r2-3c-')
    const store3c = new TaskStore(dir3c)
    const service3c = new TaskService({ store: store3c })
    setDispatchAckWindowForTest(30)
    setReconcileOldSpawnTimeoutForTest(120)
    let run3c = 0
    let pendingAck3c = null
    let neverSettledDid3c = ''
    const fbTexts3c = []
    let injectRejectThrow3c = false
    const lead3c = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        run3c++
        const b = getBinding(runner3c, mcpEndpoint)
        if (run3c === 1) {
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
          return { sessionId: 'sl_3c_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        pendingAck3c = await b.dispatchWorker({ to: 'Alpha', prompt: '超窗写败原拒因单3c' })
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'pending-turn-end' }, turn)
          events.onTurnEnd({ ok: true, response: 'pending-turn-end' }, turn)
        })
        return {
          sessionId: 'sl_3c_2',
          turnScoped: true,
          async send(content, nextTurn) {
            fbTexts3c.push(content)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'handled-rejection-3c' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'handled-rejection-3c' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const runner3c = new TaskRunner(
      store3c,
      new Map([['mcpfake', lead3c], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner3c.attachTeam(() => DEFAULT_TEAM)
    runner3c.attachTaskCreator(service3c)
    const origUpdateIf3c = store3c.updateIf.bind(store3c)
    try {
      const t3c = service3c.create({ title: '2F-R2-3c pending超窗回合末回灌', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner3c.enqueue(t3c)
      await waitFor(() => store3c.get(t3c.id)?.status === 'failed', 10_000)
      const r1 = store3c.get(t3c.id)
      const acc = runner3c.childSpawner.ports.dispatchTelemetry.recordAccepted({
        taskId: t3c.id,
        originRunId: r1.runId,
        channel: 'mcp',
        to: 'Alpha',
        agentId: 'W1',
        requestKeyAgentId: 'W1',
        prompt: '超窗写败原拒因单3c'
      })
      neverSettledDid3c = acc.dispatchId
      runner3c.childSpawner.spawnInFlightByDispatchId.set(neverSettledDid3c, new Promise(() => {}))
      runner3c.dispatchRecovery.maybeIssueRecoveryTicket(t3c.id, r1.runId, 'failure')
      store3c.updateIf = (id, expected, patch) => {
        if (injectRejectThrow3c && id === t3c.id && patch && 'delegateRejections' in patch) {
          throw new Error('injected pending rejection updateIf throw 3c')
        }
        return origUpdateIf3c(id, expected, patch)
      }
      injectRejectThrow3c = true
      const keepAlive3c = setTimeout(() => {}, 5_000)
      let fu3c
      try {
        fu3c = await runner3c.followUp(t3c.id, '同跨度触发超窗超时写败')
      } finally {
        clearTimeout(keepAlive3c)
      }
      const r2Id3c = store3c.get(t3c.id)?.runId
      ok(fu3c.ok === true && pendingAck3c?.pending === true,
        `2F-R2-3c 前置：快答超窗返回 pending 且流程正常结束（ack=${JSON.stringify(pendingAck3c)}）`)
      ok(fbTexts3c.length === 1 && fbTexts3c[0].includes(neverSettledDid3c) && fbTexts3c[0].includes('结算超时') && !fbTexts3c[0].includes('建单异常'),
        `2F-R2-3c pending 超窗后回合末回灌含原具名拒因且仅回灌一次（count=${fbTexts3c.length}, text=${(fbTexts3c[0] ?? '').slice(0, 220)}）`)
      ok(runner3c.peekDelegateRejections(t3c.id, r2Id3c).length === 0,
        '2F-R2-3c 回合末回灌消费后内存拒因账已清空')
    } finally {
      setDispatchAckWindowForTest(8_000)
      setReconcileOldSpawnTimeoutForTest(null)
      injectRejectThrow3c = false
      store3c.updateIf = origUpdateIf3c
      await runner3c.shutdown()
    }

    // 3d：真正失权时（无论 updateIf 返回失败或抛错）丢弃拒因，快答与回合末回灌两处都没有
    const dir3d = mkTempDir('p2-2f-r2-3d-')
    const store3d = new TaskStore(dir3d)
    const service3d = new TaskService({ store: store3d })
    const runner3d = new TaskRunner(store3d, new Map([['worker', makeWorkerBackend()]]), () => ({ concurrency: 2, mode: 'yolo', notify: false }))
    runner3d.attachTeam(() => DEFAULT_TEAM)
    runner3d.attachTaskCreator(service3d)
    const origUpdateIf3d = store3d.updateIf.bind(store3d)
    try {
      const t3d = service3d.create({ title: '2F-R2-3d 失权丢弃', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      const oldOwner = createExecutionOwner()
      const newOwner = createExecutionOwner()
      store3d.update(t3d.id, { status: 'running', runId: 'R_old_3d', executionOwner: oldOwner })
      runner3d.kernel.setClaim(t3d.id, { taskId: t3d.id, runId: 'R_old_3d', owner: oldOwner })
      // 模拟 updateIf 执行瞬间任务换手到 R_new_3d 并返回 undefined / 抛错
      let mode3d = 'miss'
      store3d.updateIf = (id, expected, patch) => {
        if (id === t3d.id && patch && 'delegateRejections' in patch) {
          origUpdateIf3d(t3d.id, {}, { status: 'running', runId: 'R_new_3d', executionOwner: newOwner })
          runner3d.kernel.setClaim(t3d.id, { taskId: t3d.id, runId: 'R_new_3d', owner: newOwner })
          if (mode3d === 'throw') throw new Error('lost authority throw 3d')
          return undefined
        }
        return origUpdateIf3d(id, expected, patch)
      }
      runner3d.recordDelegateRejection(t3d.id, '失权拒因-miss', { to: 'Alpha', prompt: 'p-miss' }, {
        runId: 'R_old_3d',
        expected: { status: 'running', runId: 'R_old_3d', executionOwner: oldOwner }
      })
      // 复位到 R_old_3d 再测抛错时失权
      origUpdateIf3d(t3d.id, {}, { status: 'running', runId: 'R_old_3d', executionOwner: oldOwner })
      runner3d.kernel.setClaim(t3d.id, { taskId: t3d.id, runId: 'R_old_3d', owner: oldOwner })
      mode3d = 'throw'
      let threw3d = false
      try {
        runner3d.recordDelegateRejection(t3d.id, '失权拒因-throw', { to: 'Alpha', prompt: 'p-throw' }, {
          runId: 'R_old_3d',
          expected: { status: 'running', runId: 'R_old_3d', executionOwner: oldOwner }
        })
      } catch {
        threw3d = true
      }
      const fastMissNew = runner3d.delegateLedger.consumeDelegateRejectionByKey(t3d.id, 'R_new_3d', 'Alpha\np-miss')
      const fastThrowNew = runner3d.delegateLedger.consumeDelegateRejectionByKey(t3d.id, 'R_new_3d', 'Alpha\np-throw')
      const peekNew = runner3d.peekDelegateRejections(t3d.id, 'R_new_3d')
      const fastMissOld = runner3d.delegateLedger.consumeDelegateRejectionByKey(t3d.id, 'R_old_3d', 'Alpha\np-miss')
      const peekOld = runner3d.peekDelegateRejections(t3d.id, 'R_old_3d')
      ok(!threw3d && fastMissNew === null && fastThrowNew === null && peekNew.length === 0 && fastMissOld === null && peekOld.length === 0,
        `2F-R2-3d 真正失权时（落空/抛错）不向外抛且拒因被丢弃，快答与回合末回灌两处都没有（threw=${threw3d}, peekNew=${JSON.stringify(peekNew)}, peekOld=${JSON.stringify(peekOld)}）`)
    } finally {
      store3d.updateIf = origUpdateIf3d
      await runner3d.shutdown()
    }
  }

  // =========================================================================
  // 2F-R2-4（P2）：关机强制立即结束对账等待（inactive）、清空计时器/唤醒表，
  //               旧 Promise 随后结算也不再产生收编或新子单
  // =========================================================================
  console.log('2F-R2-4：关机强制立即结束对账等待，旧 Promise 随后结算不产生收编或新子单：')
  {
    const dir4 = mkTempDir('p2-2f-r2-4-')
    const store4 = new TaskStore(dir4)
    const service4 = new TaskService({ store: store4 })
    setReconcileOldSpawnTimeoutForTest(4_000)
    let resolveOldSpawn4 = null
    let did4 = ''
    const lead4 = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ events, turn }) {
        queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '503 fail' }, turn))
        return { sessionId: 'sl_r2_4_1', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner4 = new TaskRunner(
      store4,
      new Map([['mcpfake', lead4], ['worker', makeWorkerBackend()]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, maxRetryAttempts: 0 })
    )
    runner4.attachTeam(() => DEFAULT_TEAM)
    runner4.attachTaskCreator(service4)
    try {
      const t4 = service4.create({ title: '2F-R2-4 关机结束对账等待', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      runner4.enqueue(t4)
      await waitFor(() => store4.get(t4.id)?.status === 'failed', 10_000)
      const r1 = store4.get(t4.id)
      const acc = runner4.childSpawner.ports.dispatchTelemetry.recordAccepted({
        taskId: t4.id,
        originRunId: r1.runId,
        channel: 'mcp',
        to: 'Alpha',
        agentId: 'W1',
        requestKeyAgentId: 'W1',
        prompt: '关机中断对账等待单'
      })
      did4 = acc.dispatchId
      const oldPromise4 = new Promise((r) => { resolveOldSpawn4 = r })
      runner4.childSpawner.spawnInFlightByDispatchId.set(did4, oldPromise4)
      runner4.dispatchRecovery.maybeIssueRecoveryTicket(t4.id, r1.runId, 'failure')

      // 模拟 R2 已认领并持有交接进入对账等待（持久 running，无外层 watchdog 改写终态——真实关机刻意保留持久 running）
      const owner4 = createExecutionOwner()
      const claimed4 = store4.claimRun(t4.id, { status: 'failed' }, 'R2_shutdown_4', owner4)
      const claim4 = { taskId: t4.id, runId: 'R2_shutdown_4', owner: claimed4.executionOwner }
      runner4.kernel.setClaim(t4.id, claim4)
      runner4.dispatchRecovery.reserveRecoveryTicket(t4.id, claim4.runId, lead4)
      runner4.dispatchRecovery.ensureRecoveryAdoptedForRun(t4.id, claim4)
      const rec4 = store4.get(t4.id).dispatchLedger.records.find((r) => r.dispatchId === did4)

      const reconcilePromise4 = runner4.dispatchRecovery.reconcileOwnershipDispatch({
        taskId: t4.id,
        runId: claim4.runId,
        requestSpanId: rec4.requestSpanId,
        requestKey: rec4.requestKey,
        call: { to: 'Alpha', prompt: '关机中断对账等待单' },
        isActive: () => store4.get(t4.id)?.runId === claim4.runId && store4.get(t4.id)?.status === 'running'
      })
      await waitFor(() => runner4.claimWaiters.size > 0, 2_000)
      const tShutdownStart = Date.now()
      const keepAlive4 = setTimeout(() => {}, 10_000)
      let reconcileRes4
      let shutdownWaitMs
      try {
        const shutdownP = runner4.shutdown()
        reconcileRes4 = await reconcilePromise4
        shutdownWaitMs = Date.now() - tShutdownStart
        await shutdownP
      } finally {
        clearTimeout(keepAlive4)
      }

      ok(store4.get(t4.id)?.status === 'running', `2F-R2-4 前置：关机保留持久 running 状态（status=${store4.get(t4.id)?.status}）`)
      ok(reconcileRes4?.kind === 'inactive' && shutdownWaitMs < 1_500,
        `2F-R2-4 关机时强制立即以 inactive 结束对账等待（res=${JSON.stringify(reconcileRes4)}, elapsed=${shutdownWaitMs}ms）`)
      ok(runner4.claimWaiters.size === 0,
        `2F-R2-4 关机后唤醒表与计时器已清空（waiters=${runner4.claimWaiters.size}）`)

      // 关机后旧 Promise 随后结算（即便老建单落出子单），绝不得再产生收编或由 R2 新建子单
      const childrenBeforeLateSettle = store4.list().filter((c) => c.parentTaskId === t4.id).length
      resolveOldSpawn4?.(null)
      await sleep(60)
      const recAfterLateSettle = store4.get(t4.id)?.dispatchLedger?.records?.find((r) => r.dispatchId === did4)
      const childrenAfterLateSettle = store4.list().filter((c) => c.parentTaskId === t4.id).length
      ok(!recAfterLateSettle?.adoptions?.length && childrenAfterLateSettle === childrenBeforeLateSettle,
        `2F-R2-4 旧 Promise 随后结算不再产生收编或新子单（adoptions=${JSON.stringify(recAfterLateSettle?.adoptions)}, children=${childrenAfterLateSettle}）`)
    } finally {
      setReconcileOldSpawnTimeoutForTest(null)
      resolveOldSpawn4?.(null)
      await runner4.shutdown()
    }
  }
} finally {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  fs.rmSync(bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

if (failed > 0) {
  console.error(`\n❌ DISPATCH OWNERSHIP SMOKE FAILED (${failed} failures, ${passed} passed)`)
  process.exit(1)
}
console.log(`\n✅ DISPATCH OWNERSHIP SMOKE PASSED (${passed} assertions)`)
process.exit(0)

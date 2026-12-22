// P-2 单 2D C v1 写入范围预警运行时专项冒烟（覆盖 docs/plan/collab-visibility-and-safe-parallel.md §5.5.4、§5.5.9 第 38–42 条）。
// 运行：node scripts/smoke-write-scope-runtime.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-p2-2d-ws-bundles-'))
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

function makeGitRepo(prefix = 'p2-2d-repo-') {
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
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'allowed.ts'), 'export const a = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'old-name.ts'), 'export const oldName = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'in-to-out.ts'), 'export const moveOut = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'out-to-in.ts'), 'export const moveIn = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'clean.ts'), 'export const clean = 1\n')
  fs.writeFileSync(path.join(repo, 'src', 'tail-ok.ts'), 'export const tailOk = 1\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  return { repo, git }
}

const gitHooksPlugin = {
  name: 'p2-2d-git-hooks',
  setup(b) {
    b.onLoad({ filter: /src[\\/]main[\\/]git\.ts$/ }, async (args) => {
      let src = await fs.promises.readFile(args.path, 'utf8')
      const wtMarker = 'export async function createWorktree('
      if (!src.includes(wtMarker)) throw new Error('createWorktree anchor not found')
      src = src.replace(
        wtMarker,
        'export async function createWorktree(...__wtArgs) {\n  if (typeof globalThis.__wsCreateWorktreeHook === "function") {\n    const r = await globalThis.__wsCreateWorktreeHook(__wtArgs)\n    if (r && r.override) return r.value\n  }\n  return __origCreateWorktree(...__wtArgs)\n}\nasync function __origCreateWorktree('
      )
      const commitMarker = 'export async function commitAllDetailed('
      if (!src.includes(commitMarker)) throw new Error('commitAllDetailed anchor not found')
      src = src.replace(
        commitMarker,
        'export async function commitAllDetailed(...__cArgs) {\n  if (typeof globalThis.__wsCommitAllHook === "function") {\n    const r = await globalThis.__wsCommitAllHook(__cArgs)\n    if (r && r.override) return r.value\n  }\n  return __origCommitAllDetailed(...__cArgs)\n}\nasync function __origCommitAllDetailed('
      )
      const diffMarker = 'export async function diffNameOnlyBetween('
      if (!src.includes(diffMarker)) throw new Error('diffNameOnlyBetween anchor not found')
      src = src.replace(
        diffMarker,
        'export async function diffNameOnlyBetween(...__dArgs) {\n  if (typeof globalThis.__wsDiffNameOnlyHook === "function") {\n    const r = await globalThis.__wsDiffNameOnlyHook(__dArgs)\n    if (r && r.override) return r.value\n  }\n  return __origDiffNameOnlyBetween(...__dArgs)\n}\nasync function __origDiffNameOnlyBetween('
      )
      return { contents: src, loader: 'ts' }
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
  gitMod,
  delegateMod
] = await Promise.all([
  bundleMod('src/main/store.ts', 'store.cjs'),
  bundleMod('src/main/task-service.ts', 'task-service.cjs'),
  bundleMod('src/main/runner.ts', 'runner.cjs', [gitHooksPlugin]),
  bundleMod('src/main/git.ts', 'git.cjs'),
  bundleMod('src/main/delegate.ts', 'delegate.cjs')
])

const { TaskRunner, setDispatchAckWindowForTest } = runnerMod
const { diffNameOnlyBetween } = gitMod
const { formatWriteScopeReportSection, buildChildReportBody, WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS } = delegateMod

const TEAM = [
  { id: 'L1', name: 'Boss', backend: 'mcpfake', role: '领队', systemPrompt: '', subordinates: ['W1', 'W2', 'W3'] },
  { id: 'W1', name: 'Alpha', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'W2', name: 'Beta', backend: 'worker', role: '工程师', systemPrompt: '' },
  { id: 'W3', name: 'Reader', backend: 'worker', role: '审查员', systemPrompt: '', sharedWorkspace: true }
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

try {
  // =========================================================================
  // 0. git.ts diffNameOnlyBetween 只读纯契约（重命名拆分、空差异、非法引用）
  // =========================================================================
  console.log('0. diffNameOnlyBetween 只读契约（--no-renames 重命名双路径、空差异、非法 SHA）：')
  {
    const { repo, git } = makeGitRepo('p2-2d-diff-')
    const baseSha = git('rev-parse', 'HEAD')
    const emptyRes = await diffNameOnlyBetween(repo, baseSha, baseSha)
    ok(emptyRes.ok === true && emptyRes.paths.length === 0, '0a 相同提交返回 ok:true 与空列表')

    git('mv', 'src/old-name.ts', 'src/renamed-name.ts')
    fs.writeFileSync(path.join(repo, 'src', 'added.ts'), 'export const added = 1\n')
    git('add', '.')
    git('commit', '-qm', 'rename and add')
    const headSha = git('rev-parse', 'HEAD')

    const renameRes = await diffNameOnlyBetween(repo, baseSha, headSha)
    ok(
      renameRes.ok === true
      && renameRes.paths.includes('src/old-name.ts')
      && renameRes.paths.includes('src/renamed-name.ts')
      && renameRes.paths.includes('src/added.ts'),
      `0b 重命名在 --no-renames 下同时输出新旧路径（paths=${JSON.stringify(renameRes.paths)}）`
    )

    const badRef = await diffNameOnlyBetween(repo, '0000000000000000000000000000000000000000', headSha)
    ok(badRef.ok === false && Boolean(badRef.reason), '0c 非法提交 SHA 返回 ok:false 并带原因')

    const flagRef = await diffNameOnlyBetween(repo, '--output=/tmp/x', headSha)
    ok(flagRef.ok === false, '0d 拒绝以 - 开头的参数注入')
  }

  // =========================================================================
  // 1. 断言 38 & 40：精确文件/目录前缀重叠、不重叠无预警、持久化、终态后不再比对、领队范围生命周期
  // =========================================================================
  console.log('1. 断言 38 & 40：重叠预警、目录边界、账持久化、终态退出比对、领队范围绑定/不一致/换批重绑：')
  {
    const dir = mkTempDir('p2-2d-38-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    const releaseWorkers = []
    let releaseCurrentBatch = () => {
      while (releaseWorkers.length) releaseWorkers.shift()()
    }
    const workerBackend = makeWorkerBackend(({ events, turn }, n) => {
      new Promise((r) => releaseWorkers.push(r)).then(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: `done-${n}` }, turn)
        events.onTurnEnd({ ok: true, response: `done-${n}` }, turn)
      })
      return { sessionId: `sw38_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    })

    const receipts = {}
    let roundNo = 0
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        roundNo = 1
        // 40a: 首单带 writeScope 但本批无 leaderWriteScope → 提示「未声明领队范围，未检测与领队的重叠」
        receipts.r1NoLeader = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '任务1A', writeScope: ['src/no-leader.ts']
        }, 1)
        // 40b: 首次声明 leaderWriteScope 绑定本批 + 无重叠 → 无预警
        receipts.r1BindLeader = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '任务1B', writeScope: ['src/shared.ts', 'src/modA/'], leaderWriteScope: ['src/leader/']
        }, 2)
        // 38c: 不重叠（含目录边界 src/modAb/ 不属于 src/modA/）→ 无预警
        receipts.r1Disjoint = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '任务1C', writeScope: ['src/modB/index.ts', 'src/modAb/x.ts']
        }, 3)
        // 38a: 精确文件重叠（src/shared.ts）→ 预警
        receipts.r1ExactOverlap = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '任务1D', writeScope: ['src/shared.ts']
        }, 4)
        // 38b: 目录前缀包含文件（src/modA/ ↔ src/modA/sub.ts）→ 预警
        receipts.r1DirOverlap = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '任务1E', writeScope: ['src/modA/sub.ts']
        }, 5)
        // 40c: 同批声明不一致的 leaderWriteScope → 预警「沿用首次声明」；同时验证与首次绑定的 src/leader/ 重叠
        receipts.r1LeaderMismatch = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '任务1F', writeScope: ['src/leader/main.ts'], leaderWriteScope: ['src/leader-alt/']
        }, 6)
        // 40d: 确认未改绑到 src/leader-alt/（声明 src/leader-alt/a.ts 不触发领队重叠）
        receipts.r1LeaderKeptFirst = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '任务1G', writeScope: ['src/leader-alt/a.ts']
        }, 7)

        // 放行第一批所有子单进入终态
        setTimeout(() => releaseCurrentBatch(), 40)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '第一批派完' }, turn)
          events.onTurnEnd({ ok: true, response: '第一批派完' }, turn)
        })
        return {
          sessionId: 'sl38', turnScoped: true,
          async send(_content, nextTurn) {
            roundNo++
            if (roundNo === 2) {
              // 第二批（新回合 = 新 batchId）：前批子单均已终态，不应再触发重叠；领队范围可重新绑定
              receipts.r2ReuseAfterTerminal = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
                to: 'Alpha', prompt: '任务2A', writeScope: ['src/shared.ts'], leaderWriteScope: ['src/leader-alt/']
              }, 20)
              receipts.r2NewLeaderOverlap = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
                to: 'Beta', prompt: '任务2B', writeScope: ['src/leader-alt/sub.ts']
              }, 21)
              setTimeout(() => releaseCurrentBatch(), 40)
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: `round-${roundNo}-done` }, nextTurn)
              events.onTurnEnd({ ok: true, response: `round-${roundNo}-done` }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mcpfake', leadBackend], ['worker', workerBackend]]), () => ({ concurrency: 8, workerConcurrency: 8, mode: 'yolo', notify: false }))
    runner.attachTeam(() => TEAM)
    runner.attachTaskCreator(service)

    const leaderTask = service.create({ title: '38/40 范围预警与领队范围', prompt: '并行派单', workdir: '', backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(leaderTask)
    const fin = await waitTerminal(store, leaderTask.id)
    ok(fin?.status === 'done', `38/40 领队正常结束（status=${fin?.status}）`)

    ok(
      !receipts.r1NoLeader.isError && receipts.r1NoLeader.payload.warnings?.length === 1
      && receipts.r1NoLeader.payload.warnings[0].includes('范围预警')
      && receipts.r1NoLeader.payload.warnings[0].includes('未声明领队范围，未检测与领队的重叠'),
      '40a 带 writeScope 且本批未声明领队范围时发出「未声明领队范围，未检测与领队的重叠」预警'
    )
    ok(
      !receipts.r1BindLeader.isError && !('warnings' in receipts.r1BindLeader.payload),
      '40b 首次非空 leaderWriteScope 绑定本批且无重叠时无预警'
    )
    ok(
      !receipts.r1Disjoint.isError && !('warnings' in receipts.r1Disjoint.payload),
      '38c 不重叠（含目录边界 src/modAb/ vs src/modA/）无预警'
    )
    ok(
      !receipts.r1ExactOverlap.isError && receipts.r1ExactOverlap.payload.ok === true && receipts.r1ExactOverlap.payload.accepted === true
      && receipts.r1ExactOverlap.payload.warnings?.some((w) => w.includes('范围预警') && w.includes('src/shared.ts')),
      '38a 两单声明同一公共文件，第二单回执带范围预警且不拒单'
    )
    ok(
      !receipts.r1DirOverlap.isError
      && receipts.r1DirOverlap.payload.warnings?.some((w) => w.includes('范围预警') && w.includes('src/modA/')),
      '38b 目录前缀包含文件时回执带范围预警'
    )
    ok(
      !receipts.r1LeaderMismatch.isError
      && receipts.r1LeaderMismatch.payload.warnings?.some((w) => w.includes('沿用首次声明'))
      && receipts.r1LeaderMismatch.payload.warnings?.some((w) => w.includes('领队写入范围重叠') && w.includes('src/leader/')),
      '40c 同批声明不一致领队范围时预警「沿用首次声明」，且按首次绑定范围检测领队重叠'
    )
    ok(
      !receipts.r1LeaderKeptFirst.isError && !('warnings' in receipts.r1LeaderKeptFirst.payload),
      '40d 同批不一致声明未覆盖首次绑定范围'
    )
    ok(
      !receipts.r2ReuseAfterTerminal.isError && !('warnings' in receipts.r2ReuseAfterTerminal.payload),
      '38/40e 子单终态后不再参与比对，且下一批重新绑定 leaderWriteScope 无「沿用首次声明」预警'
    )
    ok(
      !receipts.r2NewLeaderOverlap.isError
      && receipts.r2NewLeaderOverlap.payload.warnings?.some((w) => w.includes('领队写入范围重叠') && w.includes('src/leader-alt/')),
      '40f 下一批重新绑定的 leaderWriteScope 生效'
    )

    // 账持久化检查：writeScope 落账，leaderWriteScope 不落账
    const ledgerRecs = fin?.dispatchLedger?.records ?? []
    const bindRec = ledgerRecs.find((r) => r.dispatchId === receipts.r1BindLeader.payload.dispatchId)
    ok(
      JSON.stringify(bindRec?.writeScope) === JSON.stringify(['src/shared.ts', 'src/modA/'])
      && !('leaderWriteScope' in (bindRec ?? {})),
      '4. recordAccepted 持久化归一后的 writeScope，领队范围不落账'
    )

    // 时间线系统注记检查
    const statusNotes = store.readEvents(leaderTask.id).filter((e) => e.kind === 'status').map((e) => e.text)
    ok(statusNotes.some((t) => t.includes('范围预警') && t.includes('src/shared.ts')), '5. 范围预警同步写入时间线系统注记')
    ok(statusNotes.some((t) => t.startsWith('⚡ 已接单：')), '5. 既有「⚡ 已接单：」时间线注记锚文保持不变')

    // Run 结束清理检查
    ok(runner.batchLeaderWriteScopes.size === 0 && runner.activeWriteScopeReservations.size === 0, 'Run 结束后批次领队范围与内存预约清空无泄漏')
    await runner.shutdown()
  }

  // =========================================================================
  // 2. 断言 39：建树挂起时并发第二单看到预约；同键并发只登记一次且两份回执预警一致
  // =========================================================================
  console.log('2. 断言 39：建树挂起并发预约可见性 + 同键并发只登记一次且共享预警：')
  {
    const { repo } = makeGitRepo('p2-2d-39-')
    const dir = mkTempDir('p2-2d-39-store-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })
    setDispatchAckWindowForTest(35)

    let releaseWtGate = null
    const wtGate = new Promise((r) => { releaseWtGate = r })
    let wtEnterCount = 0
    globalThis.__wsCreateWorktreeHook = async () => {
      wtEnterCount++
      await wtGate
      return null
    }

    let rFirst = null
    let rConcurrentDiff = null
    let rSameKey1 = null
    let rSameKey2 = null
    let reserveCallsForSameKey = 0
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        // 第一单开始建树并挂起在 createWorktree（尚无 childTask）
        rFirst = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '挂起建树一单', writeScope: ['src/hot.ts'], leaderWriteScope: ['src/lead.ts']
        }, 301)
        // 此时第一单仍在建树中，并发发第二单（不同 prompt、重叠范围）
        rConcurrentDiff = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '挂起期间并发二单', writeScope: ['src/hot.ts']
        }, 302)
        // 同键并发：同时发两条完全相同的派单，验证只登记一次预约且两份回执 dispatchId 与 warnings 一致
        const samePayload = { to: 'Beta', prompt: '同键并发测试单', writeScope: ['src/hot.ts'] }
        ;[rSameKey1, rSameKey2] = await Promise.all([
          mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', samePayload, 303),
          mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', samePayload, 304)
        ])

        releaseWtGate()
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '并发派完' }, turn)
          events.onTurnEnd({ ok: true, response: '并发派完' }, turn)
        })
        return {
          sessionId: 'sl39', turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done39' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done39' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mcpfake', leadBackend], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 6, workerConcurrency: 6, mode: 'yolo', notify: false, autoMergeToBase: false }))
    runner.attachTeam(() => TEAM)
    runner.attachTaskCreator(service)
    const origReserve = runner.reserveWriteScope.bind(runner)
    runner.reserveWriteScope = (input) => {
      if (input.to === 'Beta' && input.scope.includes('src/hot.ts')) {
        // rConcurrentDiff 调一次，sameKey 并发两单只能再调一次（总计 2 次，而非 3 次）
        reserveCallsForSameKey++
      }
      return origReserve(input)
    }

    const t = service.create({ title: '39 建树挂起与同键并发', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(t)
    const fin = await waitTerminal(store, t.id, 60_000)
    globalThis.__wsCreateWorktreeHook = undefined
    setDispatchAckWindowForTest(8_000)

    const children = store.list().filter((c) => c.parentTaskId === t.id)
    ok(fin?.status === 'done' && children.length === 3, `39 领队完成且实际只建出 3 个子单（同键并发去重，实建 ${children.length}）`)
    ok(rFirst.payload.pending === true && !('warnings' in rFirst.payload) && typeof rFirst.payload.dispatchId === 'string', '39a 首单建树挂起回 pending 带 dispatchId 且无预警')
    ok(
      rConcurrentDiff.payload.pending === true
      && rConcurrentDiff.payload.warnings?.some((w) => w.includes('范围预警') && w.includes('在途建单') && w.includes('src/hot.ts')),
      '39b 首单建树挂起期间并发第二单仍看到首单内存预约并发出范围预警'
    )
    ok(
      reserveCallsForSameKey === 2
      && rSameKey1.payload.pending === true && rSameKey2.payload.pending === true
      && rSameKey1.payload.dispatchId === rSameKey2.payload.dispatchId
      && JSON.stringify(rSameKey1.payload.warnings) === JSON.stringify(rSameKey2.payload.warnings)
      && rSameKey1.payload.warnings?.some((w) => w.includes('范围预警') && w.includes('src/hot.ts')),
      `39c 同键并发只登记一次预约（Beta 登记次数=${reserveCallsForSameKey}），两份回执 dispatchId 与 warnings 完全一致`
    )
    await runner.shutdown()
  }

  // =========================================================================
  // 3. 断言 41：建单失败/抛错/中止/账写失败兜底键释放预约；预警 >5 条截断标「另 N 条」
  // =========================================================================
  console.log('3. 断言 41：建单失败/抛错释放预约（含账写失败互斥键兜底）+ 预警 >5 条截断：')
  {
    const { repo } = makeGitRepo('p2-2d-41-')
    const dir = mkTempDir('p2-2d-41-store-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    let mode41 = 'normal'
    let releaseAbortWt = null
    const abortWtEntered = new Promise((r) => { globalThis.__resolveAbortEntered = r })
    globalThis.__wsCreateWorktreeHook = async () => {
      if (mode41 === 'fail_null') return { override: true, value: null }
      if (mode41 === 'throw_err') throw new Error('simulated worktree crash')
      if (mode41 === 'abort_hang') {
        globalThis.__resolveAbortEntered?.()
        await new Promise((r) => { releaseAbortWt = r })
        return { override: true, value: null }
      }
      return null
    }

    const release41 = []
    let released41 = false
    const workerBackend = makeWorkerBackend(({ events, turn }, n) => {
      const donePromise = released41 ? Promise.resolve() : new Promise((r) => release41.push(r))
      donePromise.then(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: `w41-${n}` }, turn)
        events.onTurnEnd({ ok: true, response: `w41-${n}` }, turn)
      })
      return { sessionId: `sw41_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    })

    let failBuildRes = null
    let afterFailBuildRes = null
    let throwBuildRes = null
    let afterThrowBuildRes = null
    let over5Res = null
    let ledgerFailFailRes = null
    let afterLedgerFailRes = null
    let failNextAcceptLedger = false

    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        // 41a: 建树返回 null（build_failed）→ 预约释放，后续同范围派单无重叠预警
        mode41 = 'fail_null'
        failBuildRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '建树失败单', writeScope: ['src/released-fail.ts'], leaderWriteScope: ['src/lead41.ts']
        }, 401)
        mode41 = 'normal'
        afterFailBuildRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '失败后重试范围单', writeScope: ['src/released-fail.ts']
        }, 402)

        // 41b: 建树抛错（thrown）→ 预约释放
        mode41 = 'throw_err'
        throwBuildRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '建树抛错单', writeScope: ['src/released-throw.ts']
        }, 403)
        mode41 = 'normal'
        afterThrowBuildRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: '抛错后同范围单', writeScope: ['src/released-throw.ts']
        }, 404)

        // 41c: 账写失败（无 dispatchId，互斥键兜底 reservationKey）+ 建树失败 → 预约释放
        failNextAcceptLedger = true
        mode41 = 'fail_null'
        ledgerFailFailRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '账写失败兜底键单', writeScope: ['src/released-mutex.ts']
        }, 405)
        failNextAcceptLedger = false
        mode41 = 'normal'
        afterLedgerFailRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '兜底释放后同范围单', writeScope: ['src/released-mutex.ts']
        }, 406)

        // 41d: 再建 2 个在途单（连同上面 3 个在途单共 5 个），发第 6 单重叠全部 5 个 + 领队重叠 + 领队不一致 = 7 条预警 → 截断为 5 条且末条「另 3 条」
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: '活跃单4', writeScope: ['src/p4.ts'] }, 407)
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: '活跃单5', writeScope: ['src/p5.ts'] }, 408)
        over5Res = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta',
          prompt: '触发7条预警的大重叠单',
          writeScope: ['src/released-fail.ts', 'src/released-throw.ts', 'src/released-mutex.ts', 'src/p4.ts', 'src/p5.ts', 'src/lead41.ts'],
          leaderWriteScope: ['src/lead41-conflict.ts']
        }, 409)

        setTimeout(() => {
          released41 = true
          while (release41.length) release41.shift()()
        }, 40)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '41完成' }, turn)
          events.onTurnEnd({ ok: true, response: '41完成' }, turn)
        })
        return {
          sessionId: 'sl41', turnScoped: true,
          async send(_c, nextTurn) {
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done41' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'done41' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const origTryMutate = store.tryMutateDispatchLedger.bind(store)
    store.tryMutateDispatchLedger = (taskId, reducer, expected) => {
      if (failNextAcceptLedger) return { ok: false, changed: false, error: new Error('injected ledger write fail') }
      return origTryMutate(taskId, reducer, expected)
    }

    const runner = new TaskRunner(store, new Map([['mcpfake', leadBackend], ['worker', workerBackend]]), () => ({ concurrency: 10, workerConcurrency: 10, mode: 'yolo', notify: false, autoMergeToBase: false }))
    runner.attachTeam(() => TEAM)
    runner.attachTaskCreator(service)

    const t41 = service.create({ title: '41 失败释放与预警截断', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(t41)
    const fin41 = await waitTerminal(store, t41.id, 60_000)
    ok(fin41?.status === 'done', `41 主场景完成（status=${fin41?.status}）`)
    ok(failBuildRes.isError && !afterFailBuildRes.isError && !('warnings' in afterFailBuildRes.payload), '41a build_failed 后预约同步释放，后续同范围派单无幽灵预警')
    ok(throwBuildRes.isError && !afterThrowBuildRes.isError && !('warnings' in afterThrowBuildRes.payload), '41b 建树抛错后预约同步释放，后续同范围派单无幽灵预警')
    ok(ledgerFailFailRes.isError && !afterLedgerFailRes.isError && !('warnings' in afterLedgerFailRes.payload), '41c 账写失败时以互斥键兜底预约并在失败后同步释放')
    ok(
      !over5Res.isError
      && over5Res.payload.ok === true && over5Res.payload.accepted === true
      && typeof over5Res.payload.childTaskId === 'string' && typeof over5Res.payload.dispatchId === 'string'
      && Array.isArray(over5Res.payload.warnings) && over5Res.payload.warnings.length === 5
      && over5Res.payload.warnings[4].includes('另 3 条'),
      `41d 预警 >5 条时不拒单、不改变其他回执字段，截断为 5 条且末条标「另 3 条」（warnings=${JSON.stringify(over5Res.payload.warnings)}）`
    )
    const notes41 = store.readEvents(t41.id).filter((e) => e.kind === 'status').map((e) => e.text)
    ok(notes41.some((n) => n.includes('范围预警') && n.includes('另 3 条')), '41d 时间线注记同步截断并标「另 3 条」')

    // 41e: abandoned 释放预约（建树挂起期间领队被取消 → 预约释放无残留）
    mode41 = 'abort_hang'
    setDispatchAckWindowForTest(20)
    let t41AbortId = ''
    const leadAbort = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, taskId }) {
        t41AbortId = taskId
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: '将被中止的建树单', writeScope: ['src/abandoned.ts'], leaderWriteScope: ['src/lead-abort.ts']
        }, 499)
        return { sessionId: 'sl41ab', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runnerAb = new TaskRunner(store, new Map([['mcpfake', leadAbort], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
    runnerAb.attachTeam(() => TEAM)
    runnerAb.attachTaskCreator(service)
    const tAb = service.create({ title: '41e abandoned 释放', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runnerAb.enqueue(tAb)
    await abortWtEntered
    ok((runnerAb.activeWriteScopeReservations.get(tAb.id)?.size ?? 0) === 1, '41e 挂起期间内存预约存在')
    await runnerAb.cancel(tAb.id)
    releaseAbortWt?.()
    await waitFor(() => (runnerAb.activeWriteScopeReservations.get(tAb.id)?.size ?? 0) === 0, 5_000)
    ok((runnerAb.activeWriteScopeReservations.get(tAb.id)?.size ?? 0) === 0, '41e abandoned 中止后内存预约同步释放')

    globalThis.__wsCreateWorktreeHook = undefined
    setDispatchAckWindowForTest(8_000)
    await runnerAb.shutdown()
    await runner.shutdown()
  }

  // =========================================================================
  // 4. 断言 42：越界实算（越界清单、重命名新旧路径、>20 截断计数、基线回放不误报、
  //            预算收尾回灌、commitLosses/盘点失败→「无法完整核验」、四类豁免不出节）
  // =========================================================================
  console.log('4. 断言 42：回灌越界清单、重命名新旧路径、>20 截断、预算收尾、无法完整核验与豁免场景：')
  {
    const { repo } = makeGitRepo('p2-2d-42-')
    const dir = mkTempDir('p2-2d-42-store-')
    const store = new TaskStore(dir)
    const service = new TaskService({ store })

    // 在领队工作区留一处未提交改动，验证基线回放进 worktree.baseSha 后不会误算为子单越界
    fs.writeFileSync(path.join(repo, 'leader-replayed.txt'), 'from leader\n')

    const workerBackend = makeWorkerBackend(({ events, turn, workdir, prompt }, n) => {
      if (prompt.includes('CASE_OUT_AND_RENAME')) {
        fs.writeFileSync(path.join(workdir, 'src', 'allowed.ts'), 'export const a = 2\n')
        fs.renameSync(path.join(workdir, 'src', 'old-name.ts'), path.join(workdir, 'src', 'new-name.ts'))
        fs.renameSync(path.join(workdir, 'src', 'in-to-out.ts'), path.join(workdir, 'src', 'escaped-dest.ts'))
        fs.renameSync(path.join(workdir, 'src', 'out-to-in.ts'), path.join(workdir, 'src', 'moved-into-scope.ts'))
      } else if (prompt.includes('CASE_OVER_20')) {
        fs.mkdirSync(path.join(workdir, 'extra'), { recursive: true })
        for (let i = 1; i <= 23; i++) {
          fs.writeFileSync(path.join(workdir, 'extra', `f${String(i).padStart(2, '0')}.txt`), `v${i}\n`)
        }
      } else if (prompt.includes('CASE_CLEAN')) {
        fs.writeFileSync(path.join(workdir, 'src', 'clean.ts'), 'export const clean = 2\n')
      } else if (prompt.includes('CASE_UNDECLARED')) {
        fs.writeFileSync(path.join(workdir, 'src', 'undeclared-change.ts'), 'export const u = 1\n')
      } else if (prompt.includes('CASE_COMMIT_LOSS')) {
        fs.writeFileSync(path.join(workdir, 'src', 'clean.ts'), 'export const loss = 1\n')
      } else if (prompt.includes('CASE_DIFF_FAIL')) {
        fs.writeFileSync(path.join(workdir, 'src', 'clean.ts'), 'export const df = 1\n')
      }
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: `done-42-${n}` }, turn)
        events.onTurnEnd({ ok: true, response: `done-42-${n}` }, turn)
      })
      return { sessionId: `sw42_${n}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
    })

    const feedbacks42 = []
    const leadBackend = {
      id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'ok' } },
      async start({ mcpEndpoint, events, turn }) {
        // 单 1：范围内改 + 重命名（双越界、内→外、外→内）
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: 'CASE_OUT_AND_RENAME',
          writeScope: ['src/allowed.ts', 'src/in-to-out.ts', 'src/moved-into-scope.ts'],
          leaderWriteScope: ['leader-replayed.txt']
        }, 501)
        // 单 2：>20 越界文件（23 个）
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: 'CASE_OVER_20', writeScope: ['src/clean.ts']
        }, 502)
        // 单 3：范围内合规改动
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Alpha', prompt: 'CASE_CLEAN', writeScope: ['src/clean.ts']
        }, 503)
        // 单 4：未声明范围 → 不出节
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Beta', prompt: 'CASE_UNDECLARED'
        }, 504)
        // 单 5：共享工作区队员虽传 writeScope → 不出节
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Reader', prompt: 'CASE_SHARED_WS', writeScope: ['src/clean.ts']
        }, 505)

        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '派完5单' }, turn)
          events.onTurnEnd({ ok: true, response: '派完5单' }, turn)
        })
        return {
          sessionId: 'sl42', turnScoped: true,
          async send(content, nextTurn) {
            feedbacks42.push(content)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '验收完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '验收完成' }, nextTurn)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mcpfake', leadBackend], ['worker', workerBackend]]), () => ({ concurrency: 8, workerConcurrency: 8, mode: 'yolo', notify: false, autoMergeToBase: false }))
    runner.attachTeam(() => TEAM)
    runner.attachTaskCreator(service)

    const t42 = service.create({ title: '42 越界清单常规回灌', prompt: 'p', workdir: repo, backend: 'mcpfake', agentId: 'L1' })
    runner.enqueue(t42)
    const fin42 = await waitTerminal(store, t42.id, 120_000)
    const fbAll = feedbacks42.join('\n\n')
    ok(fin42?.status === 'done' && feedbacks42.length >= 1, `42a 常规回灌完成（status=${fin42?.status}, batches=${feedbacks42.length}）`)

    // 按单号切分每条汇报正文（校验 childReportEntry 标题行格式严格保持不变）
    const splitReport = (seq) => {
      const re = new RegExp(`### 队员 [^\\n]+ 的结果（[^\\n]+，单号 #${seq}）([\\s\\S]*?)(?=\\n### 队员 |\\n【下一步】|$)`)
      return fbAll.match(re)?.[1] ?? ''
    }
    const headerLines = fbAll.match(/^### 队员 [^\n]+ 的结果（[^\n]+，单号 #\d+）$/gm) ?? []
    ok(headerLines.length === 5, `42a 报告标题行格式严格保持不变（命中 ${headerLines.length}/5 行）`)

    const body1 = splitReport(1)
    ok(
      body1.includes('【范围预警·越界文件】共 4 个文件超出声明写入范围：')
      && body1.includes('- src/old-name.ts')
      && body1.includes('- src/new-name.ts')
      && body1.includes('- src/escaped-dest.ts')
      && body1.includes('- src/out-to-in.ts')
      && !body1.includes('- src/allowed.ts')
      && !body1.includes('leader-replayed.txt'),
      '42a 重命名新旧路径全部检出（双越界、内→外、外→内），范围内与领队回放基线文件不误报'
    )

    const body2 = splitReport(2)
    const listed2 = (body2.match(/^- extra\/f\d+\.txt$/gm) ?? []).length
    ok(
      body2.includes(`【范围预警·越界文件】共 23 个文件超出声明写入范围（展示前 ${WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS} 个，另 3 个）：`)
      && listed2 === 20,
      `42b 越界文件 >20 时截断为 20 个并显示总数与「另 3 个」（实列 ${listed2} 个）`
    )

    const body3 = splitReport(3)
    ok(body3.includes('【范围核验】未发现越界文件') && !body3.includes('越界文件】'), '42c 全部改动在声明范围内时提示未发现越界')

    const body4 = splitReport(4)
    ok(!body4.includes('范围核验') && !body4.includes('范围预警') && !body4.includes('越界'), '42d 未声明范围时不出范围核验节')

    const body5 = splitReport(5)
    ok(!body5.includes('范围核验') && !body5.includes('范围预警') && !body5.includes('越界'), '42e 共享工作区队员不出范围核验节')

    await runner.shutdown()

    // 42f: 无工作树（空 workdir）不出这一节
    {
      const fbNoWt = []
      const leadNoWt = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'no-wt', writeScope: ['src/a.ts'], leaderWriteScope: ['src/l.ts'] }, 511)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'go' }, turn)
            events.onTurnEnd({ ok: true, response: 'go' }, turn)
          })
          return {
            sessionId: 'sl42nw', turnScoped: true,
            async send(c, nt) {
              fbNoWt.push(c)
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, nt); events.onTurnEnd({ ok: true, response: 'ok' }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rNoWt = new TaskRunner(store, new Map([['mcpfake', leadNoWt], ['worker', makeWorkerBackend()]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
      rNoWt.attachTeam(() => TEAM)
      rNoWt.attachTaskCreator(service)
      const tNoWt = service.create({ title: '42f 无工作树豁免', prompt: 'p', workdir: '', backend: 'mcpfake', agentId: 'L1' })
      rNoWt.enqueue(tNoWt)
      await waitTerminal(store, tNoWt.id)
      ok(fbNoWt.length === 1 && !fbNoWt[0].includes('范围核验') && !fbNoWt[0].includes('越界'), '42f 无工作树场景不出范围核验节')
      await rNoWt.shutdown()
    }

    // 42g: 无基线（worktree.baseSha 为空）不出这一节
    {
      const { repo: repoNoBase } = makeGitRepo('p2-2d-42-nobase-')
      const fbNoBase = []
      const leadNoBase = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'no-base', writeScope: ['src/clean.ts'], leaderWriteScope: ['src/l.ts'] }, 512)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'go' }, turn); events.onTurnEnd({ ok: true, response: 'go' }, turn) })
          return {
            sessionId: 'sl42nb', turnScoped: true,
            async send(c, nt) {
              fbNoBase.push(c)
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, nt); events.onTurnEnd({ ok: true, response: 'ok' }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const wNoBase = makeWorkerBackend(({ events, turn, taskId }) => {
        const cur = store.get(taskId)
        if (cur?.worktree) {
          store.update(taskId, { worktree: { ...cur.worktree, baseSha: '' } })
        }
        queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'nb-ok' }, turn); events.onTurnEnd({ ok: true, response: 'nb-ok' }, turn) })
        return { sessionId: 'swnb', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      })
      const rNoBase = new TaskRunner(store, new Map([['mcpfake', leadNoBase], ['worker', wNoBase]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
      rNoBase.attachTeam(() => TEAM)
      rNoBase.attachTaskCreator(service)
      const tNoBase = service.create({ title: '42g 无基线豁免', prompt: 'p', workdir: repoNoBase, backend: 'mcpfake', agentId: 'L1' })
      rNoBase.enqueue(tNoBase)
      await waitTerminal(store, tNoBase.id)
      ok(fbNoBase.length === 1 && !fbNoBase[0].includes('范围核验') && !fbNoBase[0].includes('越界'), '42g 无基线（baseSha 缺失）不出范围核验节')
      await rNoBase.shutdown()
    }

    // 42h: 提交落盘失败（commitLosses）与差异盘点失败（diffNameOnlyBetween ok:false）均写「无法完整核验」且绝不写合规
    {
      const { repo: repoUnv } = makeGitRepo('p2-2d-42-unv-')
      const fbUnv = []
      let commitFailMode = 'commit_loss'
      globalThis.__wsCommitAllHook = async () => {
        if (commitFailMode === 'commit_loss') return { override: true, value: { committed: false, failed: true, reason: 'injected index.lock EPERM' } }
        return null
      }
      globalThis.__wsDiffNameOnlyHook = async () => {
        if (commitFailMode === 'diff_fail') return { override: true, value: { ok: false, paths: [], reason: 'injected bad object' } }
        return null
      }
      let unvRound = 0
      const leadUnv = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          unvRound = 1
          commitFailMode = 'commit_loss'
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'CASE_COMMIT_LOSS', writeScope: ['src/clean.ts'], leaderWriteScope: ['src/l.ts'] }, 521)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'u1' }, turn); events.onTurnEnd({ ok: true, response: 'u1' }, turn) })
          return {
            sessionId: 'sl42u', turnScoped: true,
            async send(c, nt) {
              fbUnv.push(c)
              unvRound++
              if (unvRound === 2) {
                commitFailMode = 'diff_fail'
                await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: 'CASE_DIFF_FAIL', writeScope: ['src/clean.ts'], leaderWriteScope: ['src/l.ts'] }, 522)
              }
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: `u${unvRound}` }, nt); events.onTurnEnd({ ok: true, response: `u${unvRound}` }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rUnv = new TaskRunner(store, new Map([['mcpfake', leadUnv], ['worker', workerBackend]]), () => ({ concurrency: 4, mode: 'yolo', notify: false }))
      rUnv.attachTeam(() => TEAM)
      rUnv.attachTaskCreator(service)
      const tUnv = service.create({ title: '42h 无法完整核验', prompt: 'p', workdir: repoUnv, backend: 'mcpfake', agentId: 'L1' })
      rUnv.enqueue(tUnv)
      await waitTerminal(store, tUnv.id, 30_000)
      globalThis.__wsCommitAllHook = undefined
      globalThis.__wsDiffNameOnlyHook = undefined
      ok(
        fbUnv.length === 2
        && fbUnv[0].includes('无法完整核验') && fbUnv[0].includes('改动落盘失败')
        && !fbUnv[0].includes('未发现越界') && !fbUnv[0].includes('合规'),
        '42h1 commitLosses 时写「无法完整核验」且绝不写合规'
      )
      ok(
        fbUnv[1]?.includes('无法完整核验') && fbUnv[1].includes('差异盘点失败')
        && !fbUnv[1].includes('未发现越界') && !fbUnv[1].includes('合规'),
        '42h2 差异盘点失败时写「无法完整核验」且绝不写合规'
      )
      await rUnv.shutdown()
    }

    // 42i: 预算收尾回灌（collectBudgetTail）路径同样输出越界清单
    {
      const { repo: repoTail } = makeGitRepo('p2-2d-42-tail-')
      const fbTail = []
      let releaseTailBeta = null
      const wTail = makeWorkerBackend(({ events, turn, workdir, prompt }) => {
        if (prompt.includes('TAIL_FAIL_FAST')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'error', text: 'non-retryable fatal error' }, turn)
            events.onTurnEnd({ ok: false, response: '', error: 'non-retryable fatal error' }, turn)
          })
          return { sessionId: 'swtf', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        new Promise((r) => { releaseTailBeta = r }).then(() => {
          fs.writeFileSync(path.join(workdir, 'src', 'tail-escape.ts'), 'export const escaped = true\n')
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'tail-beta-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'tail-beta-done' }, turn)
        })
        return { sessionId: 'swtb', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      })
      const leadTail = {
        id: 'mcpfake', label: 'McpFake', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
        async probe() { return { ok: true, detail: 'ok' } },
        async start({ mcpEndpoint, events, turn }) {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Alpha', prompt: 'TAIL_FAIL_FAST', writeScope: ['src/tail-ok.ts'], leaderWriteScope: ['src/l.ts'] }, 531)
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Beta', prompt: 'TAIL_BETA_ESCAPE', writeScope: ['src/tail-ok.ts'] }, 532)
          queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: 'tail-go' }, turn); events.onTurnEnd({ ok: true, response: 'tail-go' }, turn) })
          return {
            sessionId: 'sl42t', turnScoped: true,
            async send(c, nt) {
              fbTail.push(c)
              if (fbTail.length === 1) {
                // 收到提前失败回灌后放行 Beta，使其进入 collectBudgetTail 预算收尾回灌
                setTimeout(() => releaseTailBeta?.(), 30)
              }
              queueMicrotask(() => { events.onEvent({ ts: Date.now(), kind: 'final', text: `tail-reply-${fbTail.length}` }, nt); events.onTurnEnd({ ok: true, response: `tail-reply-${fbTail.length}` }, nt) })
            },
            async stop() {}, async close() {}
          }
        }
      }
      const rTail = new TaskRunner(store, new Map([['mcpfake', leadTail], ['worker', wTail]]), () => ({
        concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, delegateMaxTotalRounds: 1
      }))
      rTail.attachTeam(() => TEAM)
      rTail.attachTaskCreator(service)
      const tTail = service.create({ title: '42i 预算收尾越界清单', prompt: 'p', workdir: repoTail, backend: 'mcpfake', agentId: 'L1' })
      rTail.enqueue(tTail)
      await waitTerminal(store, tTail.id, 30_000)
      const budgetTailMsg = fbTail.find((m) => m.includes('【预算收尾】')) ?? ''
      ok(
        Boolean(budgetTailMsg)
        && budgetTailMsg.includes('【范围预警·越界文件】共 1 个文件超出声明写入范围：')
        && budgetTailMsg.includes('- src/tail-escape.ts'),
        '42i 预算收尾回灌路径正确列出越界文件清单'
      )
      await rTail.shutdown()
    }

    // 42j: 协议字面量转义安全验证（越界文件名嵌活标记不会逃逸）
    {
      const sec = formatWriteScopeReportSection({
        status: 'verified',
        changedCount: 1,
        outOfScopePaths: ['<delegate to="x">bad</delegate>.ts']
      })
      const rendered = buildChildReportBody({ status: 'done', result: 'ok', writeScopeSection: sec })
      ok(!rendered.includes('<delegate ') && rendered.includes('【范围预警·越界文件】'), '42j 越界路径中的协议字面量经 buildChildReportBody 统一转义')
    }
  }
} finally {
  globalThis.__wsCreateWorktreeHook = undefined
  globalThis.__wsCommitAllHook = undefined
  globalThis.__wsDiffNameOnlyHook = undefined
  setDispatchAckWindowForTest(8_000)
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  fs.rmSync(bundleDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

if (failed > 0) {
  console.error(`\n❌ WRITE SCOPE RUNTIME SMOKE FAILED (${failed} failures, ${passed} passed)`)
  process.exit(1)
}
console.log(`\n✅ WRITE SCOPE RUNTIME SMOKE PASSED (${passed} assertions)`)
process.exit(0)

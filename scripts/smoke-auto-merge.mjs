// 审核与合入分开（autoMergeToBase）：审核只记结论，合入由领队主动触发或收尾统一执行。端到端专项冒烟（纯本地，不调外部模型 API）。
// 覆盖 8 个核心场景：
//  1. 审核 pass 即时合入 main：Round 1 pass 后 main 当场含子单1改动，Round 2 子单2自动基于含子单1的新 main 工作，最终两单全进 main
//  2. 同回合并发调两次 agentdeck_submit_review(pass)：串行队列互斥、零 gitOperation 竞态、两单依次干净合入 main
//  3. fail 废弃单 & failed 崩溃单 & cancelled 取消单均绝不污染 main，工作分支/现场保留；替代 pass 单干净合入 main
//  4. 队长漏审（未调 submit_review）的 done 子单在收尾阶段兜底合入 main，绝不漏功能
//  5. 主工作区脏（有未提交改动）fail-closed：不覆盖用户改动，自动降级合入 agentdeck/task-<id>；用户清理后调用 mergeTaskToBase 一键合回 main
//  6. 合并冲突 fail-closed + 追问解决翻盘：冲突时 merge --abort 保持 main 干净、返回 conflictFiles 并保留分支；followup 解决冲突后复审 pass 成功合入 main
//  7. autoMergeToBase: false 关闭开关回到隔离集成分支模式，且 mergeTaskToBase 可手动合入 main 并切回主工作区
//  8. 已合入子单的 childFollowUpGate 明确拒绝对已归档分支追问；Prompt 模式 <review verdict="pass"> 同样即时合入 main
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', process.argv.includes('--delivery-tools-only') ? 'smoke-delivery-tools' : 'smoke-auto-merge')
fs.mkdirSync(bundleDir, { recursive: true })
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [{ TaskStore }, { TaskRunner }, gitMod, sharedTypes, ipcVal, councilMod, autoMergeMod, deliveryMergeMod, wsDeliveryMod, { MergeQueue }, confirmationMod, archiveMod] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/git.ts', 'git.cjs'),
  bundle('src/shared/types.ts', 'types.cjs'),
  bundle('src/main/ipc-validation.ts', 'ipc-validation.cjs'),
  bundle('src/main/inner-council.ts', 'inner-council.cjs'),
  bundle('src/main/auto-merge.ts', 'auto-merge.cjs'),
  bundle('src/main/delivery-merge.ts', 'delivery-merge.cjs'),
  bundle('src/shared/workspace-delivery.ts', 'workspace-delivery.cjs'),
  bundle('src/main/merge-queue.ts', 'merge-queue.cjs'),
  bundle('src/main/confirm-delivery.ts', 'confirm-delivery.cjs'),
  bundle('src/main/git-ui/delivery-archive.ts', 'delivery-archive.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const gitRun = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const gitShowOrNull = (cwd, ref, file) => {
  try { return execFileSync('git', ['show', `${ref}:${file}`], { cwd, encoding: 'utf8' }) } catch { return null }
}

async function waitForStore(store, taskId, predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const task = store.get(taskId)
    if (task && predicate(task)) return task
    if (Date.now() > deadline) throw new Error(`timeout: ${label}（task=${taskId} status=${task?.status}）`)
    await wait(50)
  }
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
async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

function makeMcpLeaderBackend(captured, scripts) {
  return {
    id: 'mcpfake',
    label: 'McpFake',
    supportsResume: true,
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'mcpfake' } },
    async start({ taskId, systemPrompt, mcpEndpoint, events, turn }) {
      const task = captured.env?.store?.get(taskId)
      if (task?.council) {
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '红队结论：建议否决该子单。' }, turn)
          events.onTurnEnd({ ok: true, response: '红队结论：建议否决该子单。' }, turn)
        })
        return { sessionId: `sess_c_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
      captured.endpoint = mcpEndpoint
      captured.systemPrompt = systemPrompt ?? ''
      captured.nextId = 100
      captured.activeTurn = turn
      const runScript = async (script, content) => (script ? await script(captured, content) : '任务完成。')
      const text1 = await runScript(scripts.shift())
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: text1 }, captured.activeTurn)
        events.onTurnEnd({ ok: true, response: text1 }, captured.activeTurn)
      })
      return {
        sessionId: 'sess_lead',
        turnScoped: true,
        async send(content, nextTurn) {
          captured.sentTurns = (captured.sentTurns ?? 0) + 1
          captured.activeTurn = nextTurn
          const text = await runScript(scripts.shift(), content)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
            events.onTurnEnd({ ok: true, response: text }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
}

function makeWorkerBackend(cfg) {
  let count = 0
  const runTurn = async (content, workdir, resumeSessionId, sink) => {
    try {
      const out = cfg.onWork ? await cfg.onWork({ prompt: content, workdir, resumeSessionId }) : { ok: true, response: '完成' }
      if (out && typeof out === 'object' && 'ok' in out) {
        if (out.ok) {
          sink.event({ ts: Date.now(), kind: 'final', text: out.response ?? '完成' })
          sink.end({ ok: true, response: out.response ?? '完成' })
        } else {
          sink.end({ ok: false, response: out.response ?? '', error: out.error ?? 'worker failed' })
        }
      } else {
        const text = String(out ?? '完成')
        sink.event({ ts: Date.now(), kind: 'final', text })
        sink.end({ ok: true, response: text })
      }
    } catch (e) {
      sink.end({ ok: false, response: '', error: e.message })
    }
  }
  return {
    id: cfg.id,
    label: cfg.id,
    supportsResume: cfg.supportsResume ?? true,
    async probe() { return { ok: true, detail: cfg.id } },
    async start({ prompt, workdir, resumeSessionId, events, turn }) {
      count++
      const sessionId = `sess_${cfg.id}_${count}`
      let activeTurn = turn
      queueMicrotask(() => runTurn(prompt, workdir, resumeSessionId, {
        event: (e) => events.onEvent(e, activeTurn),
        end: (r) => events.onTurnEnd(r, activeTurn)
      }))
      return {
        sessionId,
        turnScoped: true,
        async send(content, nextTurn) {
          activeTurn = nextTurn
          await runTurn(content, workdir, undefined, {
            event: (e) => events.onEvent(e, nextTurn),
            end: (r) => events.onTurnEnd(r, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
}

function parseReportChildren(reportText) {
  const items = []
  const re = /### 队员 .*? 的结果（(\w+)，单号 #(\d+)）\r?\n\[子单标识\] childTaskId=`([^`]+)`/g
  let m
  while ((m = re.exec(reportText))) items.push({ status: m[1], seq: Number(m[2]), childTaskId: m[3] })
  return items
}

function makeEnv({ workers, leaderScripts, autoMergeToBase = true, initFiles = {}, leaderBackendOverride = null, maxFeedbackTurns }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-automerge-'))
  const repo = path.join(tmpRoot, 'repo')
  const dataDir = path.join(tmpRoot, 'data')
  fs.mkdirSync(repo, { recursive: true })
  gitRun(['init', '-q', '-b', 'main'], repo)
  gitRun(['config', 'user.email', 'smoke@agentdeck.local'], repo)
  gitRun(['config', 'user.name', 'AgentDeck Smoke'], repo)
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n')
  for (const [rel, body] of Object.entries(initFiles)) {
    const abs = path.join(repo, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, body)
  }
  gitRun(['add', '-A'], repo)
  gitRun(['commit', '-qm', 'initial commit'], repo)

  const captured = { repo }
  const backends = new Map()
  const leaderBackend = leaderBackendOverride ? leaderBackendOverride(captured) : makeMcpLeaderBackend(captured, [...leaderScripts])
  backends.set(leaderBackend.id, leaderBackend)
  const team = [{
    id: 'ag_leader', name: 'Leader', backend: leaderBackend.id, role: '领队', systemPrompt: '',
    subordinates: workers.map((w) => w.agentId)
  }]
  for (const w of workers) {
    backends.set(w.id, makeWorkerBackend(w))
    team.push({ id: w.agentId, name: w.name, backend: w.id, role: '工程师', systemPrompt: '', ...(w.sharedWorkspace ? { sharedWorkspace: true } : {}) })
  }
  const store = new TaskStore(dataDir)
  const runner = new TaskRunner(
    store,
    backends,
    () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, delegateMaxRounds: 6, autoMergeToBase, maxCouncilsPerTask: 3, maxFeedbackTurns })
  )
  runner.attachTeam(() => team)
  const councilStore = new councilMod.InnerCouncilStore(dataDir)
  const innerCouncil = new councilMod.InnerCouncilService({
    store: councilStore,
    taskStore: store,
    getAgents: () => team,
    listBackends: () => [...backends.keys()],
    createCouncilMemberTask: (input) => store.create({
      title: input.title,
      prompt: input.prompt,
      workdir: input.workdir,
      backend: input.backend,
      thinking: input.thinking,
      thinkingSource: input.thinkingSource,
      thinkingReason: input.thinkingReason,
      parentTaskId: input.parentTaskId,
      suppressIssue: input.suppressIssue,
      trigger: input.trigger,
      unavailableReason: input.unavailableReason,
      council: input.council
    }),
    enqueueTask: (t) => runner.enqueue(t),
    followUpTask: (id, content, opts) => runner.followUp(id, content, opts),
    cancelTask: (id) => runner.cancel(id),
    supportsResume: () => true,
    hasPendingRetry: (id) => runner.hasPendingRetry(id),
    pollIntervalMs: 20
  })
  runner.attachInnerCouncil(innerCouncil)
  const env = { tmpRoot, repo, store, runner, captured, leaderBackendId: leaderBackend.id }
  captured.env = env
  return env
}

const callTool = (cap, name, args) => mcpCall(cap.endpoint, name, args, ++cap.nextId)
/** 审核只记结论：返回里没有合入结果，有改动时标明待合入 */
const recordedOnly = (rev) => !rev.isError && rev.payload.ok === true && !('merge' in rev.payload) && rev.payload.pendingMerge === true
/** 主动合入，按单号取结果 */
async function mergeNow(cap) {
  const res = await callTool(cap, 'agentdeck_merge_reviewed', {})
  return { ...res, of: (seq) => res.payload.results?.find((item) => item.seq === seq) }
}

/** 跑一遍任务结束后的待合入队列 */
const runQueue = (env) => new MergeQueue({ store: env.store, enabled: () => true, merge: (id, options) => env.runner.mergeTaskToBase(id, options) }).run()

async function runLeader(env, title = '测试自动合入') {
  const leader = env.store.create({ title, prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
  env.runner.enqueue(leader)
  return waitForStore(env.store, leader.id, (t) => t.status === 'done' || t.status === 'failed', title)
}

const cleanupDirs = []

async function smokeConfirmDelivery() {
  console.log('\n场景 17：领队交付确认授权、版本、审计与重复收尾：')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-confirm-delivery-'))
  cleanupDirs.push(tmp)
  const repo = path.join(tmp, 'repo')
  fs.mkdirSync(repo)
  const git = (...args) => gitRun(args, repo)
  const write = (file, text) => fs.writeFileSync(path.join(repo, file), text)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'smoke@agentdeck.local')
  git('config', 'user.name', 'AgentDeck Smoke')
  write('conflict.txt', 'base\n')
  git('add', '-A')
  git('commit', '-qm', 'initial')
  const base = git('rev-parse', 'HEAD')
  const store = new TaskStore(path.join(tmp, 'data'))
  const makeTask = (title, extra = {}) => store.create({ title, prompt: title, workdir: repo, backend: 'smoke', ...extra })
  const leader = makeTask('confirmation leader')
  const leaderRun = 'leader-confirm-run'
  const expectedLeader = { status: 'running', runId: leaderRun }
  store.update(leader.id, expectedLeader)
  const tracker = new autoMergeMod.RunBaseMergeTracker(leader.id, leaderRun)
  tracker.baseBranch = 'main'
  const makeRef = (branch, file, body) => {
    git('checkout', '-qb', branch, base)
    write(file, body)
    git('add', '--', file)
    git('commit', '-qm', branch)
    const sha = git('rev-parse', 'HEAD')
    git('checkout', '-q', 'main')
    return sha
  }
  const makeDelivery = (label, file, contents, seq) => {
    const branch = `agentdeck/confirm-${label}`
    const sourceSha = makeRef(branch, file, contents)
    const child = makeTask(label, { parentTaskId: leader.id, delegateSourceRunId: leaderRun })
    const runId = `confirm-child-${label}`
    const expected = { status: 'done', runId }
    const review = { verdict: 'pass', childRunId: runId, reviewerRunId: leaderRun, at: seq,
      sources: { [branch]: sourceSha }, targetBranch: 'main' }
    store.update(child.id, { ...expected, delegateDeliveredAt: Date.now(), deliveryReview: review, worktree: {
      branch, baseSha: base, generationId: `tree-${label}`, ownerTaskId: child.id,
      repoDir: repo, path: path.join(tmp, label), cleanupStatus: 'retained', createdAt: 1
    } })
    tracker.approved.set(child.id, { seq, expected })
    tracker.deferredHeads.set(branch, sourceSha)
    return { branch, sourceSha, child, expected, review }
  }
  const applied = makeDelivery('applied', 'applied.txt', 'applied content\n', 1)
  const manual = makeDelivery('manual', 'conflict.txt', 'worker edit\n', 2)
  const mixed = `agentdeck/task-${manual.child.id}`
  const mixedHead = makeRef(mixed, 'mixed.txt', 'mixed source content\n')
  git('worktree', 'add', '-q', path.join(tmp, 'kept-mixed-worktree'), mixed)
  const historical = makeRef('agentdeck/historical', 'history.txt', 'unrelated history\n')
  const aggregateBranch = `agentdeck/task-${leader.id}`
  const aggregateHead = makeRef(aggregateBranch, 'aggregate.txt', 'aggregate retry content\n')
  const mixedReview = { ...manual.review, sources: { ...manual.review.sources, [mixed]: mixedHead } }
  store.update(manual.child.id, { deliveryReview: mixedReview })
  tracker.deferredHeads.set(mixed, mixedHead)
  write('conflict.txt', 'leader edit\n')
  git('add', '-A')
  git('commit', '-qm', 'diverged target')
  const targetHead = git('rev-parse', 'HEAD')
  const notes = []
  const probes = []
  const ports = { store, pushTask: () => {}, note: (id, message, expected) => {
    notes.push(message)
    store.appendEvent(id, { ts: Date.now(), kind: 'status', text: message }, expected)
  } }
  const isActive = () => store.matches(leader.id, expectedLeader)
  const merge = (items) => deliveryMergeMod.mergeDeliveries(ports, tracker, { leaderTaskId: leader.id, expectedLeader, isActive, items })
  const item = (source, seq) => ({ childId: source.child.id, seq, expectedChild: source.expected })
  const [conflict] = await merge([item(manual, 2)])
  check(conflict.outcome.status === 'fallback_conflict' && tracker.pendingBranches.has(manual.branch),
    '17 真正触发冲突并登记本 Run 待确认来源')
  const record = () => store.get(leader.id).integration
  const historyBranch = 'agentdeck/historical'
  store.update(leader.id, { integration: { ...record(), pendingBranches: [...record().pendingBranches, historyBranch],
    retryHeads: { ...record().retryHeads, [historyBranch]: historical } } })
  tracker.pendingBranches.add(historyBranch)
  tracker.retryHeads.set(historyBranch, historical)
  write('applied.txt', 'applied content\n')
  write('conflict.txt', 'leader manual rewrite\n')
  let workspaceDigest = 'partial-v1'
  let duringInspect
  const ctx = { ports, tracker, expectedLeader, isActive, inspect: async (probe) => {
    probes.push(probe.branch)
    await duringInspect?.(probe)
    const proof = { sourceSha: probe.sourceSha, snapshotSha: probe.sourceSha, baseSha: base,
      targetBranch: probe.targetBranch, targetSha: git('rev-parse', 'HEAD') }
    if (probe.branch === applied.branch) return { status: 'applied', proof }
    return { status: 'pending', proof, workspaceDigest, paths: [probe.branch === mixed ? 'mixed.txt' : 'conflict.txt'] }
  } }
  const explicit = (branch, extra = {}) => confirmationMod.confirmDelivery(ctx, { branch, disposition: 'applied', ...extra })
  const beforeReject = probes.length
  check(!(await explicit(historyBranch)).ok, '17 历史 pending 与 retryHeads 无法授予确认权')
  store.update(applied.child.id, { runId: 'newer-child-run' })
  check(!(await explicit(applied.branch)).ok, '17 拒绝旧审核对应的新一代子单')
  store.update(applied.child.id, { runId: applied.expected.runId, delegateDeliveredAt: undefined })
  check(!(await explicit(applied.branch)).ok, '17 拒绝仅有审核登记但没有送达证据的来源')
  store.update(applied.child.id, { delegateDeliveredAt: Date.now(), deliveryReview: { ...applied.review, verdict: 'fail' } })
  check(!(await explicit(applied.branch)).ok, '17 拒绝已退回交付')
  store.update(applied.child.id, { deliveryReview: applied.review, deliveryTransferToTaskId: 'different-leader' })
  check(!(await explicit(applied.branch)).ok, '17 拒绝已转接交付')
  store.update(applied.child.id, { deliveryTransferToTaskId: undefined })
  const lease = store.claimGitOperation([{ id: applied.child.id, expected: applied.expected }])
  check(lease && !(await explicit(applied.branch)).ok && probes.length === beforeReject, '17 拒绝持租约来源，拒绝路径不进入探测')
  if (lease) store.releaseGitOperation(lease)
  duringInspect = async () => { store.update(applied.child.id, { runId: 'raced-child' }) }
  check(!(await explicit(applied.branch)).ok && !record().workspaceApplied?.[applied.branch], '17 探测期间换代后不写回')
  store.update(applied.child.id, { runId: applied.expected.runId })
  duringInspect = undefined
  git('checkout', '-qb', 'different-target')
  check(!(await explicit(applied.branch)).ok, '17 拒绝切到未授权的目标分支')
  git('checkout', '-q', 'main')
  const baselineNoteCount = notes.length
  const batch = await confirmationMod.reconcileLeaderDeliveries(ctx)
  const pending = batch.find(result => result.branch === manual.branch)
  check(batch.length === 3 && batch.find(result => result.branch === applied.branch)?.status === 'applied'
    && pending?.status === 'pending' && /^[0-9a-f]{64}$/.test(pending.version)
    && JSON.stringify(pending.paths) === JSON.stringify(['conflict.txt']) && notes.length === baselineNoteCount,
    '17 批量只核对本 Run 授权来源，部分应用返回路径和版本，未自动合入或发提醒')
  check(!fs.existsSync(path.join(repo, 'mixed.txt')) && !record().workspaceApplied?.[manual.branch], '17 部分应用不写落地证明')
  const manualInput = { disposition: 'resolved', version: pending?.version ?? '', reason: '   ' }
  const beforeEmpty = probes.length
  check(!(await explicit(manual.branch, manualInput)).ok && probes.length === beforeEmpty, '17 空理由在二次探测前拒绝')
  check(!(await explicit(manual.branch, { ...manualInput, reason: 'x'.repeat(1001) })).ok, '17 拒绝超长理由')
  git('commit', '--allow-empty', '-qm', 'move the target HEAD')
  check(!(await explicit(manual.branch, { ...manualInput, reason: 'target advanced' })).ok, '17 目标 HEAD 变化后旧人工版本过期')
  git('update-ref', 'refs/heads/main', targetHead)
  workspaceDigest = 'partial-v2'
  check(!(await explicit(manual.branch, { ...manualInput, reason: 'workspace changed' })).ok, '17 工作区摘要变化后旧版本过期')
  const refreshed = await explicit(manual.branch)
  const decisionInput = { disposition: 'resolved', version: refreshed.version, reason: '  保留领队改写  ' }
  const resolved = await explicit(manual.branch, decisionInput)
  const saved = record().workspaceApplied?.[manual.branch]?.decision
  check(resolved.ok && resolved.status === 'resolved' && saved?.kind === 'resolved' && saved.reason === '保留领队改写'
    && saved.version === refreshed.version && saved.workspaceDigest === workspaceDigest && saved.leaderTaskId === leader.id
    && saved.leaderRunId === leaderRun && saved.childTaskId === manual.child.id && saved.childRunId === manual.expected.runId
    && saved.at > 0 && notes.slice(baselineNoteCount).length === 1
    && notes.at(-1).includes(saved.version) && store.readEvents(leader.id).some(event => event.text?.includes(saved.version)),
    '17 人工解决写入完整版本审计及一条持久时间线')
  const again = await explicit(manual.branch, decisionInput)
  check(again.ok && again.status === 'resolved' && record().workspaceApplied?.[manual.branch]?.decision.at === saved?.at
    && notes.slice(baselineNoteCount).length === 1 && !(await explicit(manual.branch, { ...decisionInput, reason: '改写旧决定' })).ok,
    '17 重复人工确认保持幂等且不能覆盖同版审计')
  const secondBatch = await confirmationMod.reconcileLeaderDeliveries(ctx)
  check(secondBatch.length === 1 && secondBatch[0].branch === mixed && secondBatch[0].status === 'pending',
    '17 批量再次核对只检查剩余的未决来源')

  const fullItems = [item(applied, 1), item(manual, 2)]
  const firstFinish = await merge(fullItems)
  const secondFinish = await merge(fullItems)
  const carried = autoMergeMod.carryPendingIntegration(record(), autoMergeMod.buildAutoMergeIntegrationInfo(tracker), tracker)
  check(firstFinish[0].outcome.status === 'no_changes' && firstFinish[1].outcome.status === 'merged'
    && fs.readFileSync(path.join(repo, 'mixed.txt'), 'utf8') === 'mixed source content\n'
    && fs.readFileSync(path.join(repo, 'conflict.txt'), 'utf8') === 'leader manual rewrite\n'
    && fs.readFileSync(path.join(repo, 'applied.txt'), 'utf8') === 'applied content\n'
    && git('rev-parse', 'HEAD') === targetHead && git('rev-parse', manual.branch) === manual.sourceSha
    && git('rev-parse', mixed) === mixedHead && secondFinish.every(result => result.outcome.status === 'no_changes')
    && git('rev-parse', applied.branch) === applied.sourceSha && !tracker.mergedChildIds.has(manual.child.id)
    && !store.get(manual.child.id).worktree.mergedIntoBranch,
    '17 混合来源只新合入未决来源，重复收尾不重放已确认改动、不提交、不删除恢复来源')
  check(carried.workspaceApplied?.[manual.branch]?.decision.version === saved?.version
    && carried.workspaceApplied?.[applied.branch]?.sourceSha === applied.sourceSha
    && carried.pendingBranches.includes(manual.branch) && carried.pendingBranches.includes(applied.branch)
    && !carried.pendingBranches.includes(mixed) && !carried.retryHeads?.[manual.branch] && !carried.retryHeads?.[applied.branch]
    && deliveryMergeMod.countUnmergedApprovals(store, tracker) === 0,
    '17 收尾重建保留同目标混合确认的证明及恢复分支，并撤下自动重试')

  tracker.pendingBranches.add(aggregateBranch)
  tracker.retryHeads.set(aggregateBranch, aggregateHead)
  tracker.aggregatedChildIds.add(manual.child.id)
  tracker.fallbackDirtyChildIds.add(manual.child.id)
  await merge([])
  await merge(fullItems)
  check(fs.readFileSync(path.join(repo, 'aggregate.txt'), 'utf8') === 'aggregate retry content\n'
    && !tracker.aggregatedChildIds.has(manual.child.id) && !tracker.mergedChildIds.has(manual.child.id)
    && record().workspaceApplied?.[manual.branch]?.decision.version === saved?.version
    && git('rev-parse', manual.branch) === manual.sourceSha,
    '17 降级集成分支收尾重试成功后，人工确认和恢复分支仍有效')

  store.update(manual.child.id, { deliveryReview: { ...manual.review, verdict: 'fail' } })
  deliveryMergeMod.trackReview(store, tracker, { leaderTaskId: leader.id, childId: manual.child.id, seq: 2, verdict: 'fail' })
  store.update(applied.child.id, { runId: 'after-confirmation-new-run' })
  await merge([])
  check(!record().workspaceApplied?.[manual.branch] && !record().workspaceApplied?.[applied.branch]
    && record().pendingBranches.includes(manual.branch) && record().pendingBranches.includes(applied.branch)
    && !record().retryHeads?.[manual.branch] && !record().retryHeads?.[applied.branch],
    '17 撤回和换代失效证明及重试资格，保留恢复来源')
}

async function smokeExistingAutoMerge() {
  // 0. 设置默认值与 IPC 校验契约
  console.log('场景 0：默认设置与 IPC 参数校验：')
  check(sharedTypes.DEFAULT_SETTINGS.autoMergeToBase === true, 'DEFAULT_SETTINGS.autoMergeToBase 默认为 true')
  check(ipcVal.parseSettingsPatch({ autoMergeToBase: false }).autoMergeToBase === false, 'parseSettingsPatch 接受 autoMergeToBase=false')
  check(ipcVal.parseSettingsPatch({ autoMergeToBase: true }).autoMergeToBase === true, 'parseSettingsPatch 接受 autoMergeToBase=true')
  let badThrew = false
  try { ipcVal.parseSettingsPatch({ autoMergeToBase: 'yes' }) } catch { badThrew = true }
  check(badThrew, 'parseSettingsPatch 拒绝非布尔 autoMergeToBase')

  // 1. 审核 pass 即时合入 main + Round 2 自动看到 Round 1 改动
  console.log('\n场景 1：审核只记结论，主动合入后当场可见，第 2 轮队员基于新 main 开工，末轮由收尾合入：')
  {
    let worker2SawFeatureA = false
    const env = makeEnv({
      workers: [
        {
          id: 'w1', agentId: 'ag_w1', name: 'WorkerA',
          onWork: async ({ workdir }) => {
            fs.writeFileSync(path.join(workdir, 'feature-a.txt'), 'Feature A v1\n')
            return '已完成 feature-a.txt'
          }
        },
        {
          id: 'w2', agentId: 'ag_w2', name: 'WorkerB',
          onWork: async ({ workdir }) => {
            const aPath = path.join(workdir, 'feature-a.txt')
            worker2SawFeatureA = fs.existsSync(aPath) && fs.readFileSync(aPath, 'utf8').includes('Feature A v1')
            fs.writeFileSync(path.join(workdir, 'feature-b.txt'), `Built on A=${worker2SawFeatureA}\n`)
            return '已完成 feature-b.txt'
          }
        }
      ],
      leaderScripts: [
        async (cap) => {
          const r = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'WorkerA', prompt: '实现 feature-a.txt' })
          cap.childA = r.payload.childTaskId
          return '已派发 WorkerA。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          check(kids.length === 1, 'R1 收到 WorkerA 报告')
          check(!fs.existsSync(path.join(cap.repo, 'feature-a.txt')), '审核 pass 前 main 尚未包含 feature-a.txt')
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass', note: '功能 A 合格' })
          check(recordedOnly(rev), `submit_review(pass) 只记结论（${JSON.stringify(rev.payload)}）`)
          check(!fs.existsSync(path.join(cap.repo, 'feature-a.txt')), '审核返回时主工作区尚未改动')
          const merged = await mergeNow(cap)
          check(!merged.isError && merged.of(kids[0].seq)?.status === 'merged' && merged.of(kids[0].seq)?.targetBranch === 'main' && merged.payload.remaining === 0, `merge_reviewed 逐份返回结果（${JSON.stringify(merged.payload)}）`)
          check(fs.existsSync(path.join(cap.repo, 'feature-a.txt')) && fs.readFileSync(path.join(cap.repo, 'feature-a.txt'), 'utf8').includes('Feature A v1'), '主动合入返回后，主工作区已包含 feature-a.txt')
          const again = await mergeNow(cap)
          check(!again.isError && again.payload.results.length === 0, '重复调用不重跑已合入的交付')
          // 验证已合入子单不再允许对已归档分支追问（场景 8 部分）
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childA, prompt: '补点东西' })
          check(fu.isError && String(fu.payload.error ?? '').includes('已合入'), `已合入子单拒绝原分支追问（${fu.payload.error ?? ''}）`)
          const r2 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'WorkerB', prompt: '基于 feature-a.txt 实现 feature-b.txt' })
          cap.childB = r2.payload.childTaskId
          return '已验收并合入 A，派发 WorkerB 继续。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass', note: '功能 B 合格' })
          check(recordedOnly(rev), 'R2 只审核不主动合入，留给收尾')
          return '全部完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const original = gitRun(['rev-parse', 'HEAD'], env.repo)
    const leader = await runLeader(env, '即时合入与接力基线')
    check(gitRun(['rev-parse', 'HEAD'], env.repo) === original, '两次审核和收尾后业务分支 HEAD 均未移动')
    check(!gitRun(['diff', '--cached', '--name-only'], env.repo), '用户暂存区未写入交付内容')
    check(!gitRun(['branch', '--list', 'agentdeck/*'], env.repo), '已应用工作分支不再暴露给 push --all')
    const commits = gitRun(['log', '--all', '--format=%an %s', `^${original}`], env.repo)
    check(commits.includes('AgentDeck Smoke agentdeck: snapshot') && !/WorkerA|WorkerB|AgentDeck Worker|实现 feature/.test(commits), '内部快照使用仓库身份且不含队员和提示词')
    check(leader.status === 'done', `领队 done（status=${leader.status}）`)
    check(worker2SawFeatureA, '第 2 轮 WorkerB 建树自动基于最新 main，直接看到第 1 轮已合入的 feature-a.txt')
    check(fs.readFileSync(path.join(env.repo, 'feature-b.txt'), 'utf8').includes('Built on A=true'), 'main 含 feature-b.txt')
    check(leader.workdir === env.repo, '直合模式领队 workdir 留在原仓库，不切走')
    check(leader.integration?.mode === 'merged_to_base' && leader.integration?.branch === 'main', `integration 元数据标注 merged_to_base（mode=${leader.integration?.mode}, branch=${leader.integration?.branch}）`)
    check(Boolean(leader.gitDiff && leader.gitDiff.includes('Feature A v1') && leader.gitDiff.includes('Built on A=true')), 'TaskFinalizer 保留本轮合入 main 的完整 gitDiff 证据')
    const remote = path.join(env.tmpRoot, 'remote.git')
    gitRun(['init', '--bare', '-q', remote], env.repo)
    gitRun(['add', 'feature-a.txt', 'feature-b.txt'], env.repo)
    gitRun(['commit', '-qm', 'feat: user delivery'], env.repo)
    gitRun(['push', '--all', remote], env.repo)
    check(gitRun(['log', '--all', '--format=%s', `^${original}`], remote) === 'feat: user delivery', '模拟用户统一提交并 push --all，远端仅新增用户提交')
    await env.runner.shutdown()
  }

  // 2. 同回合并发调两次 submit_review(pass)：串行队列无竞态
  console.log('\n场景 2：同回合并发两次 submit_review(pass) 都立即返回，收尾一次合入：')
  {
    const env = makeEnv({
      workers: [
        {
          id: 'p1', agentId: 'ag_p1', name: 'P1',
          onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'p1.txt'), 'P1\n'); return 'P1 ok' }
        },
        {
          id: 'p2', agentId: 'ag_p2', name: 'P2',
          onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'p2.txt'), 'P2\n'); return 'P2 ok' }
        }
      ],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'P1', prompt: '写 p1.txt' })
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'P2', prompt: '写 p2.txt' })
          return '并行派发 P1 与 P2。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          check(kids.length === 2, '收到 P1/P2 两份报告')
          const [rev1, rev2] = await Promise.all([
            callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass' }),
            callTool(cap, 'agentdeck_submit_review', { seq: kids[1].seq, verdict: 'pass' })
          ])
          check(recordedOnly(rev1) && recordedOnly(rev2), '两次并发审核都只记结论')
          check(!fs.existsSync(path.join(cap.repo, 'p1.txt')) && !fs.existsSync(path.join(cap.repo, 'p2.txt')), '收尾前主工作区未改动')
          return '两单均已并行验收并合入。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '并发连审')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'p1.txt')) && fs.existsSync(path.join(env.repo, 'p2.txt')), 'main 同时包含 p1.txt 与 p2.txt')
    const applied = env.store.readEvents(leader.id, 0, 1e6).filter((e) => /已应用到 main 工作区/.test(e.text ?? ''))
    check(applied.length === 2, `时间线每份交付只记一次合入（${applied.length}）`)
    check(leader.integration?.mode === 'merged_to_base' && !leader.integration?.pendingBranches && !leader.integration?.retryHeads, `合入后待合入清单清空（${JSON.stringify(leader.integration)}）`)
    await env.runner.shutdown()
  }

  // 3. fail 废弃单 & failed 崩溃单均不污染 main；替代 pass 单合入 main
  console.log('\n场景 3：fail 废弃单与 failed 失败单绝不污染 main，分支保留待查：')
  {
    const env = makeEnv({
      workers: [
        {
          id: 'bad', agentId: 'ag_bad', name: 'BadCoder',
          onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'bad.txt'), 'bad impl\n'); return 'done bad' }
        },
        {
          id: 'good', agentId: 'ag_good', name: 'GoodCoder',
          onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'good.txt'), 'good impl\n'); return 'done good' }
        },
        {
          id: 'crash', agentId: 'ag_crash', name: 'CrashCoder',
          onWork: async ({ workdir }) => {
            fs.writeFileSync(path.join(workdir, 'crashed.txt'), 'half baked\n')
            return { ok: false, error: 'process crashed mid-way' }
          }
        }
      ],
      leaderScripts: [
        async (cap) => {
          const r1 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'BadCoder', prompt: '写 bad.txt' })
          const r2 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'GoodCoder', prompt: '写 good.txt' })
          const r3 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'CrashCoder', prompt: '写 crashed.txt' })
          cap.badId = r1.payload.childTaskId
          cap.goodId = r2.payload.childTaskId
          cap.crashId = r3.payload.childTaskId
          return '已派发三单。'
        },
        async (cap, content) => {
          // 提前失败返回（CrashCoder）或全量汇总：统一检查
          const kids = parseReportChildren(content)
          for (const k of kids) {
            if (k.childTaskId === cap.badId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'fail', note: '废弃' })
              check(!r.isError && !r.payload.pendingMerge, 'fail 审核不列入待合入')
            } else if (k.childTaskId === cap.goodId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'pass', note: '通过' })
              check(recordedOnly(r), 'pass 单只记结论')
            }
          }
          return '处理完毕。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          for (const k of kids) {
            if (k.childTaskId === cap.badId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'fail', note: '废弃' })
              check(!r.isError && !r.payload.pendingMerge, 'fail 审核不列入待合入')
            } else if (k.childTaskId === cap.goodId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'pass', note: '通过' })
              check(recordedOnly(r), 'pass 单只记结论')
            }
          }
          return '全部收尾。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '排除 fail 与 failed')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'good.txt')), 'main 含 pass 单 good.txt')
    check(!fs.existsSync(path.join(env.repo, 'bad.txt')), 'main 不含 fail 废弃单 bad.txt')
    check(!fs.existsSync(path.join(env.repo, 'crashed.txt')), 'main 不含 failed 崩溃单 crashed.txt')
    const badBr = env.store.get(env.captured.badId)?.worktree?.branch
    const crashBr = env.store.get(env.captured.crashId)?.worktree?.branch
    check(Boolean(badBr && gitRun(['branch', '--list', badBr], env.repo)), 'fail 废弃单分支保留待查')
    check(Boolean(crashBr && gitRun(['branch', '--list', crashBr], env.repo)), 'failed 崩溃单分支保留待查')
    await env.runner.shutdown()
  }

  // 4. 未显式审核的 done 子单在收尾兜底合入 main
  console.log('\n场景 4：队长漏调 submit_review 时，收尾兜底自动把 done 单合入 main：')
  {
    const env = makeEnv({
      workers: [{
        id: 'u1', agentId: 'ag_u1', name: 'UnreviewedCoder',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'unreviewed.txt'), 'fallback landed\n'); return 'done' }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'UnreviewedCoder', prompt: '写 unreviewed.txt' })
          return '派发完成。'
        },
        async () => {
          // 故意不调 agentdeck_submit_review，直接收尾
          return '已查看汇报，直接完成任务。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '漏审收尾兜底')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'unreviewed.txt')) && fs.readFileSync(path.join(env.repo, 'unreviewed.txt'), 'utf8').includes('fallback landed'), '收尾兜底成功将未标 fail 的 done 单合入 main')
    check(leader.integration?.mode === 'merged_to_base', `integration.mode=merged_to_base（实际 ${leader.integration?.mode}）`)
    await env.runner.shutdown()
  }

  // 5. 主工作区脏 fail-closed 降级到集成分支 + mergeTaskToBase 一键重试合入 main
  console.log('\n场景 5：主工作区脏 fail-closed 降级留集成分支 + 一键重试合回 main：')
  {
    const env = makeEnv({
      workers: [{
        id: 'd1', agentId: 'ag_d1', name: 'DirtyCaseCoder',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'from-worker.txt'), 'worker feature\n'); return 'done' }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'DirtyCaseCoder', prompt: '写 from-worker.txt' })
          return '已派发。'
        },
        async (cap, content) => {
          // 用户在主工作区留下未提交修改：user-wip.txt 不相关，from-worker.txt 与交付重叠
          fs.writeFileSync(path.join(cap.repo, 'user-wip.txt'), 'do not touch\n')
          fs.writeFileSync(path.join(cap.repo, 'from-worker.txt'), 'user draft\n')
          const kids = parseReportChildren(content)
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass' })
          check(recordedOnly(rev), '工作区有重叠改动时审核照常返回')
          const merged = await mergeNow(cap)
          const item = merged.of(kids[0].seq)
          check(item?.status === 'fallback_dirty', `主工作区脏时降级 fallback_dirty（实际 ${item?.status}）`)
          check(Boolean(item?.fallbackBranch?.startsWith('agentdeck/task-')), `降级到集成分支（${item?.fallbackBranch}）`)
          check(merged.payload.remaining === 1, '未合入的份数如实返回')
          const flip = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'fail', note: '反悔' })
          check(flip.isError === true && /集成分支/.test(flip.payload?.error ?? ''), `已存入集成分支的交付拒绝改判退回（${flip.payload?.error ?? ''}）`)
          return '已审过，等待用户清理主工作区后合入。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '脏工作区降级与重试')
    check(leader.status === 'done', '领队 done')
    check(fs.readFileSync(path.join(env.repo, 'user-wip.txt'), 'utf8') === 'do not touch\n', '用户未提交改动原封不动')
    check(fs.readFileSync(path.join(env.repo, 'from-worker.txt'), 'utf8') === 'user draft\n', '重叠文件保留用户内容，未强行修改 main 工作区')
    check(Boolean(leader.integration?.retryHeads?.[leader.integration.pendingBranches?.[0]]), '暂缓来源登记了可自动重试的提交')
    check(leader.integration?.mode === 'fallback_dirty' && leader.integration?.pendingBranches?.length === 1, `integration 记录 fallback_dirty 与 pendingBranches（mode=${leader.integration?.mode}）`)
    const integBr = leader.integration.pendingBranches[0]
    check((gitShowOrNull(env.repo, integBr, 'from-worker.txt') ?? '').includes('worker feature'), '降级集成分支完整保存队员成果')
    const dirtyChild = env.store.list().find((t) => t.parentTaskId === leader.id)
    check(!dirtyChild?.worktree?.mergedIntoBranch, '降级未入主线前，子单不误标 mergedIntoBranch')

    // 仍在脏状态下点一键合并 → 依然 fail-closed 拒绝
    const stillDirty = await env.runner.mergeTaskToBase(leader.id)
    check(!stillDirty.ok && stillDirty.dirty === true, '主工作区仍脏时 mergeTaskToBase 拒绝并返回 dirty=true')

    // 重叠文件移走后重试 → 成功；不相关的 user-wip.txt 仍未提交也不阻挡
    fs.rmSync(path.join(env.repo, 'from-worker.txt'))
    const retried = await env.runner.mergeTaskToBase(leader.id)
    check(retried.ok && retried.targetBranch === 'main', `重叠解除后 mergeTaskToBase 成功合入 main（error=${retried.error ?? ''}）`)
    check(fs.existsSync(path.join(env.repo, 'from-worker.txt')), 'main 工作区已出现 from-worker.txt')
    check(gitRun(['branch', '--list', integBr], env.repo) === '', '合并完成后自动清理降级集成分支')
    const afterRetry = env.store.get(leader.id)
    check(afterRetry.integration?.mode === 'merged_to_base' && !afterRetry.integration?.pendingBranches, '任务 integration 状态转为 merged_to_base')
    await env.runner.shutdown()
  }

  // 6. 合并冲突 fail-closed + 追问解决冲突后复审 pass 翻盘合入 main
  console.log('\n场景 6：合并冲突 fail-closed 保持 main 干净 + 追问解决后翻盘合入 main：')
  {
    const env = makeEnv({
      initFiles: { 'shared.txt': 'line1=base\n' },
      workers: [
        {
          id: 'c1', agentId: 'ag_c1', name: 'Coder1',
          onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'shared.txt'), 'line1=from-coder1\n'); return 'Coder1 ok' }
        },
        {
          id: 'c2', agentId: 'ag_c2', name: 'Coder2',
          onWork: async ({ prompt, workdir }) => {
            if (prompt.includes('解决冲突')) {
              const snapshot = gitRun(['for-each-ref', '--format=%(objectname)', 'refs/agentdeck/staging'], workdir)
              try { gitRun(['merge', snapshot], workdir) } catch {}
              fs.writeFileSync(path.join(workdir, 'shared.txt'), 'line1=from-coder1+coder2\n')
              gitRun(['add', 'shared.txt'], workdir)
              gitRun(['commit', '-qm', 'resolve conflict with main'], workdir)
              return '已基于最新 main 解决 shared.txt 冲突'
            }
            fs.writeFileSync(path.join(workdir, 'shared.txt'), 'line1=from-coder2\n')
            return 'Coder2 ok'
          }
        }
      ],
      leaderScripts: [
        async (cap) => {
          const r1 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Coder1', prompt: '改 shared.txt 为 coder1' })
          const r2 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Coder2', prompt: '改 shared.txt 为 coder2' })
          cap.c1 = r1.payload.childTaskId
          cap.c2 = r2.payload.childTaskId
          return '并行派发冲突改动。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const k1 = kids.find((k) => k.childTaskId === cap.c1)
          const k2 = kids.find((k) => k.childTaskId === cap.c2)
          const rev1 = await callTool(cap, 'agentdeck_submit_review', { seq: k1.seq, verdict: 'pass' })
          check(recordedOnly(rev1), 'Coder1 审核通过')
          const rev2 = await callTool(cap, 'agentdeck_submit_review', { seq: k2.seq, verdict: 'pass' })
          check(recordedOnly(rev2), 'Coder2 审核通过')
          const merged = await mergeNow(cap)
          check(merged.of(k1.seq)?.status === 'merged', 'Coder1 先审先合入 main')
          const clash = merged.of(k2.seq)
          check(clash?.status === 'fallback_conflict', `Coder2 冲突触发 fallback_conflict（实际 ${clash?.status}）`)
          check(Array.isArray(clash?.conflictFiles) && clash.conflictFiles.includes('shared.txt'), `返回冲突文件清单含 shared.txt（${JSON.stringify(clash?.conflictFiles)}）`)
          check(fs.readFileSync(path.join(cap.repo, 'shared.txt'), 'utf8').trim() === 'line1=from-coder1' && !gitRun(['diff', '--cached', '--name-only'], cap.repo), '冲突不改变先前交付与暂存区')
          // 追问 Coder2 解决冲突
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c2, prompt: '与 main 发生冲突，请解决冲突保留两方改动' })
          check(!fu.isError && fu.payload.accepted === true, '冲突子单分支未删，可正常 followup_worker 追问解决冲突')
          return '已让 Coder2 解决冲突。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const rev2 = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass', note: '冲突已解决' })
          check(recordedOnly(rev2), '返工后可重新审核')
          const merged = await mergeNow(cap)
          check(merged.of(kids[0].seq)?.status === 'merged', `追问解冲突后二次 pass 成功合入 main（${JSON.stringify(merged.payload)}）`)
          return '冲突已融合并全部合入 main。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '冲突追问翻盘')
    check(leader.status === 'done', '领队 done')
    check(fs.readFileSync(path.join(env.repo, 'shared.txt'), 'utf8').includes('from-coder1+coder2'), 'main 含最终融合后的 shared.txt')
    check(leader.integration?.mode === 'merged_to_base' && !leader.integration?.pendingBranches?.length, '冲突解除后 integration 清空 pendingBranches 并转为 merged_to_base')
    await env.runner.shutdown()
  }

  // 7. 关闭开关（autoMergeToBase: false）走隔离集成分支，再通过 mergeTaskToBase 手动合入 main
  console.log('\n场景 7：关闭 autoMergeToBase 走隔离集成分支 + 手动 mergeTaskToBase 合入 main：')
  {
    const env = makeEnv({
      autoMergeToBase: false,
      workers: [{
        id: 'iso1', agentId: 'ag_iso1', name: 'IsoCoder',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'iso.txt'), 'isolated feature\n'); return 'done iso' }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'IsoCoder', prompt: '写 iso.txt' })
          return '派发隔离任务。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass' })
          check(!rev.isError && !rev.payload.pendingMerge, '关闭开关时审核不列入待合入')
          const merged = await mergeNow(cap)
          check(merged.isError === true && /已关闭自动合入/.test(merged.payload?.error ?? ''), '关闭开关时主动合入明确拒绝')
          return '已完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '关闭开关隔离模式')
    check(leader.status === 'done', '领队 done')
    check(!fs.existsSync(path.join(env.repo, 'iso.txt')), '关闭开关时 main 不被修改')
    check(leader.integration?.mode === 'integration_branch' && leader.integration?.branch === `agentdeck/task-${leader.id}`, `改动保存在集成分支（${leader.integration?.branch}）`)
    const merged = await env.runner.mergeTaskToBase(leader.id)
    check(merged.ok && merged.targetBranch === 'main', `隔离模式下也可调用 mergeTaskToBase 一键合回 main（error=${merged.error ?? ''}）`)
    check(fs.existsSync(path.join(env.repo, 'iso.txt')), '手动合入后 main 含 iso.txt')
    const after = env.store.get(leader.id)
    check(after.integration?.mode === 'merged_to_base' && after.workdir === env.repo, '手动合入后 workdir 切回主仓库根且状态为 merged_to_base')
    check(gitRun(['branch', '--list', `agentdeck/task-${leader.id}`], env.repo) === '', '集成分支已清理')
    await env.runner.shutdown()
  }

  // 8. Prompt 模式 <review verdict="pass"> 同样即时合入 main
  console.log('\n场景 8：Prompt 文本协议 <review verdict="pass"> 即时合入 main：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'pm1', agentId: 'ag_pm1', name: 'PromptCoder',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'prompt-mode.txt'), 'via prompt review\n'); return 'done' }
      }],
      leaderBackendOverride: () => ({
        id: 'zcode',
        label: 'PromptLeader',
        supportsResume: true,
        async probe() { return { ok: true, detail: '' } },
        async start({ events, turn }) {
          let activeTurn = turn
          const emit = (text) => {
            events.onEvent({ ts: Date.now(), kind: 'final', text }, activeTurn)
            events.onTurnEnd({ ok: true, response: text, delegationText: text }, activeTurn)
          }
          queueMicrotask(() => emit('<delegate to="PromptCoder">写 prompt-mode.txt</delegate>'))
          return {
            sessionId: 'sess_prompt_lead',
            turnScoped: true,
            async send(_content, nextTurn) {
              activeTurn = nextTurn
              queueMicrotask(() => emit('<review of="#1" verdict="pass">合格</review>\n任务全部完成。'))
            },
            async stop() {},
            async close() {}
          }
        }
      }),
      leaderScripts: []
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, 'Prompt 协议审核即时合入')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'prompt-mode.txt')) && fs.readFileSync(path.join(env.repo, 'prompt-mode.txt'), 'utf8').includes('via prompt review'), 'Prompt 模式审核 pass 合入 main')
    check(leader.integration?.mode === 'merged_to_base', `Prompt 模式 integration.mode=merged_to_base（实际 ${leader.integration?.mode}）`)
    await env.runner.shutdown()
  }

  // 9. 脑内会议回灌回合提交 submit_review(fail) 同步到 reviewVerdicts，收尾绝不误合入 main
  console.log('\n场景 9：脑内会议回灌回合提交 submit_review(fail) 生效，阻止收尾误合并：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'cr1', agentId: 'ag_cr1', name: 'CouncilReviewedWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'rejected-after-council.txt'), 'must not merge\n')
          return '已完成改动'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'CouncilReviewedWorker', prompt: '写 rejected-after-council.txt' })
          return '已派发。'
        },
        async (cap) => {
          const conv = await callTool(cap, 'agentdeck_convene_council', {
            topic: '是否允许合并该子单改动',
            rounds: 1,
            members: [{ name: '红队', prompt: '给出否决建议。' }]
          })
          check(!conv.isError && conv.payload?.accepted === true, '领队在子单报告回合召集脑内会议')
          return '先开脑内会议评审再决定审核结论。'
        },
        async (cap, content) => {
          check(content.includes('红队结论'), '脑内会议纪要已回灌领队')
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '红队评审否决' })
          check(!rev.isError && rev.payload?.verdict === 'fail', '脑内会议回灌回合成功提交 submit_review(fail)')
          return '已根据红队结论否决 #1，不合入 main。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '会议回灌回合提交 fail')
    check(leader.status === 'done', '领队 done')
    check(!fs.existsSync(path.join(env.repo, 'rejected-after-council.txt')), '会议回合 fail 同步生效，被否决改动绝不误合并进 main')
    await env.runner.shutdown()
  }

  // 10. 已合入的 pass 子单禁止再提交矛盾 verdict=fail
  console.log('\n场景 10：已合入的 pass 子单拒绝后续 verdict=fail：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'mf1', agentId: 'ag_mf1', name: 'MergedWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'merged-locked.txt'), 'already merged\n')
          return '已完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'MergedWorker', prompt: '写 merged-locked.txt' })
          return '已派发。'
        },
        async (cap) => {
          const passRes = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          check(recordedOnly(passRes) && (await mergeNow(cap)).of(1)?.status === 'merged', 'pass 后主动合入 main')
          const failRes = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '反悔' })
          check(failRes.isError === true && String(failRes.payload?.error ?? '').includes('已合入'), `已合入子单再提交 fail 被拒绝（error=${failRes.payload?.error ?? ''}）`)
          return '完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '已合入防矛盾 fail')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'merged-locked.txt')), '已合入文件保持在 main 中')
    await env.runner.shutdown()
  }

  // 10b. 合入前改判退回：不合入，来源列为审核退回
  console.log('\n场景 10b：合入前改判退回，改动不进 main 且分支保留：')
  {
    const env = makeEnv({
      workers: [{ id: 'fl1', agentId: 'ag_fl1', name: 'FlipWorker',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'flip.txt'), 'flip\n'); return '已完成' } }],
      leaderScripts: [
        async (cap) => {
          cap.child = (await callTool(cap, 'agentdeck_dispatch_worker', { to: 'FlipWorker', prompt: '写 flip.txt' })).payload.childTaskId
          return '已派发。'
        },
        async (cap) => {
          check(recordedOnly(await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })), '先审核通过')
          const flip = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '复查不合格' })
          check(!flip.isError, '合入前可以改判退回')
          const merged = await mergeNow(cap)
          check(!merged.isError && merged.payload.results.length === 0, '退回后没有待合入的交付')
          return '完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '合入前改判')
    const branch = env.store.get(env.captured.child)?.worktree?.branch
    check(leader.status === 'done' && !fs.existsSync(path.join(env.repo, 'flip.txt')), '改判退回的改动没有进入 main')
    check(!leader.integration?.pendingBranches?.length && !leader.integration?.retryHeads, '退回的来源不留在自动重试清单')
    check(leader.integration?.heldBranches?.some((item) => item.branch === branch && item.reason === 'rejected'), `退回的来源可查且注明原因（${JSON.stringify(leader.integration)}）`)
    check(gitRun(['branch', '--list', branch], env.repo) !== '', '退回的分支保留')
    await env.runner.shutdown()
  }

  // 10c. 合入队列被占用：审核不等合入；领队在合入前中断，已通过的来源由待合入队列接着合入
  console.log('\n场景 10c：合入队列被占用时审核立即返回，合入前中断不丢已通过的交付：')
  {
    const env = makeEnv({
      workers: [{ id: 'in1', agentId: 'ag_in1', name: 'InterruptWorker',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'interrupted.txt'), 'kept\n'); return '已完成' } }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'InterruptWorker', prompt: '写 interrupted.txt' })
          return '已派发。'
        },
        async (cap) => {
          let release
          const held = new Promise((resolve) => { release = resolve })
          const blocker = cap.env.runner.getOrCreateMergeTracker(cap.leaderId, cap.env.store.get(cap.leaderId).runId).enqueue(() => held)
          const rev = await Promise.race([
            callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' }),
            wait(10_000).then(() => null)
          ])
          check(rev && recordedOnly(rev), '合入队列被占用时审核仍立即返回')
          release()
          await blocker
          const child = cap.env.store.list().find((t) => t.parentTaskId === cap.leaderId)
          check(Object.keys(child.deliveryReview?.sources ?? {}).length === 1 && child.deliveryReview.targetBranch === 'main', `审核结论里记下来源提交与目标（${JSON.stringify(child.deliveryReview)}）`)
          check(!cap.env.store.get(cap.leaderId).integration?.pendingBranches, '运行中不提前写待合入清单')
          void cap.env.runner.cancel(cap.leaderId)
          await waitForStore(cap.env.store, cap.leaderId, (t) => t.status === 'cancelled', '取消领队')
          return '不会送达。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = env.store.create({ title: '合入前中断', prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
    env.captured.leaderId = leader.id
    env.runner.enqueue(leader)
    await waitForStore(env.store, leader.id, (t) => t.status === 'cancelled', '合入前中断')
    await wait(500)
    check(!fs.existsSync(path.join(env.repo, 'interrupted.txt')), '中断时没有合入')
    await runQueue(env)
    check(fs.existsSync(path.join(env.repo, 'interrupted.txt')) && fs.readFileSync(path.join(env.repo, 'interrupted.txt'), 'utf8') === 'kept\n', `待合入队列接着合入（${JSON.stringify(env.store.get(leader.id).integration)}）`)
    check(env.store.get(leader.id).integration?.mode === 'merged_to_base', '合入后清单转为已合入')
    check(!env.store.list().find((t) => t.parentTaskId === leader.id).deliveryReview.sources, '接手后清掉中断标记')
    await env.runner.shutdown()
  }

  // 10d. 通过后又要求返工，返工期间中断：旧改动不得被后台合入
  console.log('\n场景 10d：通过后追问返工，期间中断，旧改动不被后台合入：')
  {
    let turns = 0
    let releaseWork
    const working = new Promise((resolve) => { releaseWork = resolve })
    const env = makeEnv({
      workers: [{ id: 'rw1', agentId: 'ag_rw1', name: 'ReworkWorker',
        onWork: async ({ workdir }) => {
          if (++turns > 1) { await working; return '返工中断' }
          fs.writeFileSync(path.join(workdir, 'old.txt'), 'old\n'); return '已完成'
        } }],
      leaderScripts: [
        async (cap) => {
          cap.child = (await callTool(cap, 'agentdeck_dispatch_worker', { to: 'ReworkWorker', prompt: '写 old.txt' })).payload.childTaskId
          return '已派发。'
        },
        async (cap) => {
          check(recordedOnly(await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })), '先审核通过')
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child, prompt: '重做' })
          check(!fu.isError, `追问已受理（${JSON.stringify(fu.payload)}）`)
          check(!cap.env.store.get(cap.child).deliveryReview?.sources, '追问受理即撤回旧的待合入来源')
          void cap.env.runner.cancel(cap.leaderId)
          await waitForStore(cap.env.store, cap.leaderId, (t) => t.status === 'cancelled', '取消领队')
          return '不会送达。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = env.store.create({ title: '返工中断', prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
    env.captured.leaderId = leader.id
    env.runner.enqueue(leader)
    await waitForStore(env.store, leader.id, (t) => t.status === 'cancelled', '返工中断')
    releaseWork()
    await wait(500)
    await runQueue(env)
    check(!fs.existsSync(path.join(env.repo, 'old.txt')), '返工前的旧改动没有被后台合入')
    await env.runner.shutdown()
  }

  // 10e. 合入排队期间退回：轮到它时不合入，且不进待合入清单
  console.log('\n场景 10e：主动合入排队期间改判退回，不得越过退回：')
  {
    const env = makeEnv({
      workers: [{ id: 'rc1', agentId: 'ag_rc1', name: 'RaceWorker',
        onWork: async ({ workdir }) => { fs.writeFileSync(path.join(workdir, 'race.txt'), 'race\n'); return '已完成' } }],
      leaderScripts: [
        async (cap) => { await callTool(cap, 'agentdeck_dispatch_worker', { to: 'RaceWorker', prompt: '写 race.txt' }); return '已派发。' },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          const leader = cap.env.store.list().find((t) => !t.parentTaskId)
          let release
          const held = new Promise((resolve) => { release = resolve })
          void cap.env.runner.getOrCreateMergeTracker(leader.id, leader.runId).enqueue(() => held)
          const merging = mergeNow(cap)
          await wait(200)
          const flip = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '撤回' })
          check(!flip.isError, '排队期间可以退回')
          release()
          const merged = await merging
          check(merged.of(1)?.status === 'no_changes', `轮到时发现已退回，不合入（${JSON.stringify(merged.payload)}）`)
          return '完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '排队期间退回')
    check(!fs.existsSync(path.join(env.repo, 'race.txt')), '退回的改动没有进入 main')
    check(!leader.integration?.pendingBranches?.length && leader.integration?.heldBranches?.[0]?.reason === 'rejected', `列为审核退回（${JSON.stringify(leader.integration)}）`)
    await env.runner.shutdown()
  }

  // 10f. 合入冲突后追问返工，返工没有新提交，领队在复审前中断：冲突解除后也不得按旧结论自动合入
  console.log('\n场景 10f：冲突后追问返工但没有新提交，复审前中断，旧改动不被后台合入：')
  {
    let turns = 0
    const env = makeEnv({
      initFiles: { 'shared.txt': 'base\n' },
      workers: [{ id: 'rk1', agentId: 'ag_rk1', name: 'NoChangeWorker',
        onWork: async ({ workdir }) => {
          if (++turns === 1) fs.writeFileSync(path.join(workdir, 'shared.txt'), 'worker\n')
          return turns === 1 ? '已完成' : '只做了说明，没有新改动'
        } }],
      leaderScripts: [
        async (cap) => {
          cap.child = (await callTool(cap, 'agentdeck_dispatch_worker', { to: 'NoChangeWorker', prompt: '改 shared.txt' })).payload.childTaskId
          return '已派发。'
        },
        async (cap) => {
          fs.writeFileSync(path.join(cap.repo, 'shared.txt'), 'main\n')
          gitRun(['commit', '-qam', 'main diverges'], cap.repo)
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          const merged = await mergeNow(cap)
          check(merged.of(1)?.status === 'fallback_conflict', `提前合入遇到冲突（${JSON.stringify(merged.payload)}）`)
          check(Object.keys(cap.env.store.get(cap.leaderId).integration?.retryHeads ?? {}).length === 1, '冲突来源已登记自动重试')
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child, prompt: '说明冲突原因' })
          check(!fu.isError, `追问已受理（${JSON.stringify(fu.payload)}）`)
          const record = cap.env.store.get(cap.leaderId).integration
          check(!Object.keys(record?.retryHeads ?? {}).length && record?.pendingBranches?.length === 1, `追问后不再自动重试，来源仍在清单（${JSON.stringify(record)}）`)
          return '等待返工。'
        },
        async (cap) => {
          void cap.env.runner.cancel(cap.leaderId)
          await waitForStore(cap.env.store, cap.leaderId, (t) => t.status === 'cancelled', '取消领队')
          return '不会送达。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = env.store.create({ title: '返工无改动', prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
    env.captured.leaderId = leader.id
    env.runner.enqueue(leader)
    await waitForStore(env.store, leader.id, (t) => t.status === 'cancelled', '返工无改动')
    await wait(500)
    check(env.store.get(env.captured.child).status === 'done', '返工子单已完成')
    gitRun(['revert', '--no-edit', 'HEAD'], env.repo)
    await runQueue(env)
    check(fs.readFileSync(path.join(env.repo, 'shared.txt'), 'utf8') === 'base\n', '冲突解除后，未复审的旧改动没有被自动合入')
    check(env.store.get(leader.id).integration?.pendingBranches?.length === 1, '来源仍能在待合入清单里找到')
    await env.runner.shutdown()
  }

  // 11. 脑内会议回灌 sendTurn 抛错时，delegate.ts 安全收口并仍完成既有 done 子单 Git 集成
  console.log('\n场景 11：会议回灌异常中断时仍安全完成既有 done 子单 Git 收尾：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'ef1', agentId: 'ag_ef1', name: 'SurvivingWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'surviving-feature.txt'), 'must still integrate\n')
          return '已完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'SurvivingWorker', prompt: '写 surviving-feature.txt' })
          return '已派发。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_convene_council', {
            topic: '回灌故障恢复测试',
            rounds: 1,
            members: [{ name: '顾问', prompt: '回复一句。' }]
          })
          return '召集会议。'
        },
        async () => {
          throw new Error('simulated council feedback send failure')
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '会议回灌故障收口')
    check(leader.status === 'done', `会议回灌异常后领队仍正常收口 done（实际 ${leader.status}）`)
    check(fs.existsSync(path.join(env.repo, 'surviving-feature.txt')), '既有 done 子单成果未因会议回灌抛错而丢失，仍成功合入 main')
    await env.runner.shutdown()
  }

  const listPooledDirsOnDisk = (repoDir) => {
    const metaDir = path.join(repoDir, '.agentdeck-worktrees', '.metadata')
    if (!fs.existsSync(metaDir)) return []
    return fs.readdirSync(metaDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(metaDir, f), 'utf8')) } catch { return null }
      })
      .filter((m) => m && m.cleanupStatus === 'pooled' && m.path && fs.existsSync(m.path))
      .map((m) => path.resolve(m.path))
      .sort()
  }
  const countWorktreeBuildEvents = (store, taskId) =>
    store.readEvents(taskId).filter((e) => e.kind === 'monitor' && e.data?.monitorKind === 'worktree-build').length
  const runFollowUp = async (env, taskId, msg, label) => {
    const res = await env.runner.followUp(taskId, msg)
    check(res?.ok === true, `${label} followUp 受理成功（error=${res?.error ?? ''}）`)
    return waitForStore(env.store, taskId, (t) => t.status === 'done' || t.status === 'failed', label)
  }

  // 12. 直合成功 / 无改动 / 手动合回后连续追问两次：零按需建树监测、复用池路径与目录保持不变、mergeTaskToBase 拒绝 merged_to_base
  console.log('\n场景 12：merged_to_base（直合/无改动/手动合回）连续追问两次不触发按需建树且不清空复用池：')
  {
    // 12a. 直合成功
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'fu1', agentId: 'ag_fu1', name: 'DirectFollowWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'direct-fu.txt'), 'direct follow\n')
          return '已完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'DirectFollowWorker', prompt: '写 direct-fu.txt' })
          return '已派发。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '首轮完成。'
        },
        async () => '追问 1 完成。',
        async () => '追问 2 完成。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '直合后连续追问')
    check(leader.status === 'done' && leader.integration?.mode === 'merged_to_base', '12a 直合首轮完成且 mode=merged_to_base')
    const poolBefore = listPooledDirsOnDisk(env.repo)
    check(poolBefore.length >= 1, `12a 首轮后复用池含热树（${poolBefore.length}）`)
    const wtEventsBefore = countWorktreeBuildEvents(env.store, leader.id)
    const afterFu1 = await runFollowUp(env, leader.id, '第一次追问', '12a-追问1')
    const afterFu2 = await runFollowUp(env, leader.id, '第二次追问', '12a-追问2')
    const wtEventsAfter = countWorktreeBuildEvents(env.store, leader.id)
    const poolAfter = listPooledDirsOnDisk(env.repo)
    check(wtEventsAfter === wtEventsBefore, `12a 连续两次追问零新增 worktree-build 监测（before=${wtEventsBefore}, after=${wtEventsAfter}）`)
    check(JSON.stringify(poolAfter) === JSON.stringify(poolBefore), `12a 复用池路径与目录完整保留（before=${poolBefore.length}, after=${poolAfter.length}）`)
    check(afterFu1.workdir === env.repo && afterFu2.workdir === env.repo && !afterFu2.worktree, '12a 领队始终保持在主工作区')
    const retryMerged = await env.runner.mergeTaskToBase(leader.id)
    check(!retryMerged.ok && String(retryMerged.error ?? '').includes('已应用'), `12a mergeTaskToBase 明确拒绝 merged_to_base（error=${retryMerged.error ?? ''}）`)
    await env.runner.shutdown()
  }
  {
    // 12b. 无改动直合
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'fu2', agentId: 'ag_fu2', name: 'NoopWorker',
        onWork: async () => '只检查了代码，无需修改'
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'NoopWorker', prompt: '只读核查' })
          return '已派发。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '无改动完成。'
        },
        async () => '无改动追问 1。',
        async () => '无改动追问 2。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '无改动后连续追问')
    check(leader.status === 'done' && leader.integration?.mode === 'merged_to_base', '12b 无改动收尾 mode=merged_to_base')
    const poolBefore = listPooledDirsOnDisk(env.repo)
    check(poolBefore.length >= 1, `12b 首轮后复用池非空（${poolBefore.length}）`)
    const wtEventsBefore = countWorktreeBuildEvents(env.store, leader.id)
    await runFollowUp(env, leader.id, '无改动追问 1', '12b-追问1')
    const afterFu2 = await runFollowUp(env, leader.id, '无改动追问 2', '12b-追问2')
    check(countWorktreeBuildEvents(env.store, leader.id) === wtEventsBefore, '12b 无改动连续两次追问零新增 worktree-build 监测')
    check(JSON.stringify(listPooledDirsOnDisk(env.repo)) === JSON.stringify(poolBefore), '12b 无改动追问不消耗复用池')
    check(afterFu2.workdir === env.repo && !afterFu2.worktree, '12b 领队保持在主工作区')
    await env.runner.shutdown()
  }
  {
    // 12c. 隔离模式手动合回 main 后连续追问两次
    const env = makeEnv({
      autoMergeToBase: false,
      workers: [{
        id: 'fu3', agentId: 'ag_fu3', name: 'IsoThenMergeWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'iso-merged-fu.txt'), 'iso then merge\n')
          return '完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'IsoThenMergeWorker', prompt: '写 iso-merged-fu.txt' })
          return '已派发。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '隔离集成完成。'
        },
        async () => '合回后追问 1。',
        async () => '合回后追问 2。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '隔离合回后追问')
    const merged = await env.runner.mergeTaskToBase(leader.id)
    check(merged.ok === true, `12c 手动合回 main 成功（error=${merged.error ?? ''}）`)
    const poolBefore = listPooledDirsOnDisk(env.repo)
    check(poolBefore.length >= 1, `12c 手动合回后复用池非空（${poolBefore.length}）`)
    const wtEventsBefore = countWorktreeBuildEvents(env.store, leader.id)
    await runFollowUp(env, leader.id, '合回后追问 1', '12c-追问1')
    const afterFu2 = await runFollowUp(env, leader.id, '合回后追问 2', '12c-追问2')
    check(countWorktreeBuildEvents(env.store, leader.id) === wtEventsBefore, '12c 手动合回后连续两次追问零新增 worktree-build 监测')
    check(JSON.stringify(listPooledDirsOnDisk(env.repo)) === JSON.stringify(poolBefore), '12c 手动合回后追问不消耗复用池')
    check(afterFu2.workdir === env.repo && !afterFu2.worktree, '12c 领队保持在主工作区')
    await env.runner.shutdown()
  }

  // 13. fallback_dirty / fallback_conflict 追问保持原工作区，且原任务仍可重试合入
  console.log('\n场景 13：fallback_dirty / fallback_conflict 追问不切树且保留重试合入能力：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      initFiles: { 'shared.txt': 'line1\n' },
      workers: [{
        id: 'fb1', agentId: 'ag_fb1', name: 'DirtyFallbackWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'fb-dirty-feature.txt'), 'fallback dirty ok\n')
          return '完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'DirtyFallbackWorker', prompt: '写 fb-dirty-feature.txt' })
          return '已派发。'
        },
        async (cap) => {
          // 制造主工作区脏状态（与交付重叠的本地文件），迫使收尾严格走 fallback_dirty
          fs.writeFileSync(path.join(cap.repo, 'fb-dirty-feature.txt'), 'user local edit\n')
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '已触发降级。'
        },
        async () => '降级状态追问回复。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, 'fallback_dirty 追问测试')
    check(leader.integration?.mode === 'fallback_dirty', `13a 首轮严格落入 fallback_dirty（mode=${leader.integration?.mode}）`)
    const wtEventsBefore = countWorktreeBuildEvents(env.store, leader.id)
    const afterFu = await runFollowUp(env, leader.id, '帮我看看主工作区改动', '13a-降级追问')
    check(countWorktreeBuildEvents(env.store, leader.id) === wtEventsBefore, '13a fallback_dirty 追问零新增 worktree-build 监测')
    check(afterFu.workdir === env.repo && !afterFu.worktree, '13a fallback_dirty 追问保持主仓库工作区不切树')
    fs.rmSync(path.join(env.repo, 'fb-dirty-feature.txt'))
    const retried = await env.runner.mergeTaskToBase(leader.id)
    const appliedBody = fs.existsSync(path.join(env.repo, 'fb-dirty-feature.txt'))
      ? fs.readFileSync(path.join(env.repo, 'fb-dirty-feature.txt'), 'utf8')
      : ''
    check(retried.ok === true && appliedBody === 'fallback dirty ok\n', `13a 清理主工作区后原任务重试成功且内容正确（error=${retried.error ?? ''}, body=${JSON.stringify(appliedBody)}）`)
    await env.runner.shutdown()
  }
  {
    const env = makeEnv({
      autoMergeToBase: true,
      initFiles: { 'conflict-fu.txt': 'base\n' },
      workers: [{
        id: 'fb2', agentId: 'ag_fb2', name: 'ConflictFallbackWorker',
        onWork: async ({ workdir }) => {
          fs.writeFileSync(path.join(workdir, 'conflict-fu.txt'), 'worker-side\n')
          return '完成'
        }
      }],
      leaderScripts: [
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'ConflictFallbackWorker', prompt: '改 conflict-fu.txt' })
          return '已派发。'
        },
        async (cap) => {
          fs.writeFileSync(path.join(cap.repo, 'conflict-fu.txt'), 'main-side\n')
          gitRun(['add', 'conflict-fu.txt'], cap.repo)
          gitRun(['commit', '-qm', 'main diverge'], cap.repo)
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '已保留冲突分支。'
        },
        async () => '冲突降级追问回复。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, 'fallback_conflict 追问测试')
    check(leader.integration?.mode === 'fallback_conflict' && (leader.integration?.pendingBranches?.length ?? 0) > 0, `13b 首轮落入 fallback_conflict（mode=${leader.integration?.mode}）`)
    const wtEventsBefore = countWorktreeBuildEvents(env.store, leader.id)
    const afterFu = await runFollowUp(env, leader.id, '分析一下冲突文件', '13b-冲突追问')
    check(countWorktreeBuildEvents(env.store, leader.id) === wtEventsBefore, '13b fallback_conflict 追问零新增 worktree-build 监测')
    check(afterFu.workdir === env.repo && !afterFu.worktree, '13b fallback_conflict 追问保持主工作区')
    check((afterFu.integration?.pendingBranches?.length ?? 0) > 0, '13b 原任务 pendingBranches 完好保留')
    // 解除冲突（回到分叉前基线）后验证原任务确实可成功重试应用
    gitRun(['reset', '--hard', 'HEAD~1'], env.repo)
    const retriedConflict = await env.runner.mergeTaskToBase(leader.id)
    const resolvedBody = fs.readFileSync(path.join(env.repo, 'conflict-fu.txt'), 'utf8')
    check(retriedConflict.ok === true && resolvedBody === 'worker-side\n', `13b 解除冲突后原任务重试应用成功（error=${retriedConflict.error ?? ''}, body=${JSON.stringify(resolvedBody)}）`)
    await env.runner.shutdown()
  }

  // 14. 历史缺省/误标 mode 兼容 + 集成分支无改动保留 pendingBranches + 集成分支被占用时追问 fail-closed
  console.log('\n场景 14：历史缺省/误标 mode 边界兼容、pendingBranches 保留与占用 fail-closed：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      workers: [{
        id: 'lg1', agentId: 'ag_lg1', name: 'LegacyWorker',
        onWork: async () => '无改动核查完成'
      }],
      leaderScripts: [
        async () => '首轮完成。',
        async () => '历史 main 追问完成。',
        async () => '历史合法集成分支追问完成。',
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'LegacyWorker', prompt: '无改动检查' })
          return '已派发。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '集成分支无改动完成。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'LegacyWorker', prompt: '再做一次无改动核查' })
          return '已派发第二次无改动。'
        },
        async (cap) => {
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          return '第二次无改动完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '历史兼容测试')
    // 14a. 历史无 mode 的 main 记录 → 拦截，不建树、零监测
    env.store.update(leader.id, { integration: { branch: 'main', note: 'legacy main' }, worktree: undefined, workdir: env.repo })
    const wtBeforeMain = countWorktreeBuildEvents(env.store, leader.id)
    const afterLegacyMain = await runFollowUp(env, leader.id, '追问历史 main', '14a-历史main')
    check(countWorktreeBuildEvents(env.store, leader.id) === wtBeforeMain, '14a 历史缺省 mode 的 main 被拦截，零 worktree-build 监测')
    check(afterLegacyMain.workdir === env.repo && !afterLegacyMain.worktree, '14a 历史 main 保持主目录')

    // 14b. 历史无 mode 的合法集成分支 → 仍按需物化集成工作树
    const legacyInteg = `agentdeck/task-${leader.id}`
    gitRun(['branch', legacyInteg, 'main'], env.repo)
    env.store.update(leader.id, { integration: { branch: legacyInteg, note: 'legacy integ' }, worktree: undefined, workdir: env.repo })
    const afterLegacyInteg = await runFollowUp(env, leader.id, '追问历史集成分支', '14b-历史集成分支')
    check(afterLegacyInteg.worktree?.branch === legacyInteg && afterLegacyInteg.workdir === afterLegacyInteg.worktree?.path, `14b 历史缺省 mode 的合法集成分支成功按需物化（workdir=${afterLegacyInteg.workdir}）`)

    // 14c. 领队已在集成分支上、autoMergeToBase=true 且子单无改动 → 保留 integration_branch，不覆盖为 merged_to_base
    const afterNoopOnInteg = await runFollowUp(env, leader.id, '在集成分支上派无改动子单', '14c-集成分支无改动')
    check(afterNoopOnInteg.integration?.mode === 'integration_branch' && afterNoopOnInteg.integration?.branch === legacyInteg, `14c 集成分支无改动保持 mode=integration_branch（实际 mode=${afterNoopOnInteg.integration?.mode}, branch=${afterNoopOnInteg.integration?.branch}）`)

    // 14d. 集成分支上有未处置 pendingBranches=[extraPending, legacyInteg] 时派无改动子单 → 严禁清空旧 pendingBranches
    const extraPending = `agentdeck/task-${leader.id}-extra`
    gitRun(['branch', extraPending, 'main'], env.repo)
    env.store.update(leader.id, {
      integration: {
        branch: extraPending,
        targetBranch: 'main',
        mode: 'fallback_dirty',
        pendingBranches: [extraPending, legacyInteg],
        note: '原有待应用来源'
      }
    })
    const afterNoopPreservePending = await runFollowUp(env, leader.id, '再核查但不修改代码', '14d-保留pendingBranches')
    check(
      afterNoopPreservePending.integration?.mode === 'fallback_dirty'
      && Array.isArray(afterNoopPreservePending.integration?.pendingBranches)
      && afterNoopPreservePending.integration.pendingBranches.includes(extraPending)
      && afterNoopPreservePending.integration.pendingBranches.includes(legacyInteg),
      `14d 集成分支无改动轮保留既有 pendingBranches（实际=${JSON.stringify(afterNoopPreservePending.integration)}）`
    )

    // 14e. 历史误标 { mode: 'merged_to_base', branch: 'agentdeck/task-*' } 仍允许受控应用到主分支（不被误拒）
    const mislabeledBranch = `agentdeck/task-${leader.id}-mislabeled`
    const mislabeledWt = path.join(env.tmpRoot, 'mislabeled-seed')
    gitRun(['worktree', 'add', '-b', mislabeledBranch, mislabeledWt, 'main'], env.repo)
    fs.writeFileSync(path.join(mislabeledWt, 'mislabeled-ok.txt'), 'mislabeled rescued\n')
    gitRun(['add', 'mislabeled-ok.txt'], mislabeledWt)
    gitRun(['commit', '-qm', 'mislabeled commit'], mislabeledWt)
    gitRun(['worktree', 'remove', '--force', mislabeledWt], env.repo)
    env.store.update(leader.id, {
      workdir: env.repo,
      worktree: undefined,
      integration: { branch: mislabeledBranch, targetBranch: mislabeledBranch, mode: 'merged_to_base', note: 'legacy mislabeled' }
    })
    const mergedMislabeled = await env.runner.mergeTaskToBase(leader.id)
    check(
      mergedMislabeled.ok === true && fs.readFileSync(path.join(env.repo, 'mislabeled-ok.txt'), 'utf8') === 'mislabeled rescued\n',
      `14e 历史误标 merged_to_base 的合法集成分支仍可受控应用（error=${mergedMislabeled.error ?? ''}）`
    )
    fs.rmSync(path.join(env.repo, 'mislabeled-ok.txt'), { force: true })

    // 14f. 活跃集成分支被外部工作树占用且领队绑在 main → 追问 fail-closed 报错落败，绝不在 main 上静默执行
    const occBranch = `agentdeck/task-${leader.id}-occupied`
    const occHolder = path.join(env.tmpRoot, 'occ-external-wt')
    gitRun(['worktree', 'add', '-b', occBranch, occHolder, 'main'], env.repo)
    env.store.update(leader.id, {
      status: 'done',
      workdir: env.repo,
      worktree: undefined,
      integration: { branch: occBranch, targetBranch: 'main', mode: 'integration_branch', note: 'active integ' }
    })
    const occFu = await env.runner.followUp(leader.id, '占用分支时追问', { wait: true })
    const afterOccTask = env.store.get(leader.id)
    check(occFu.ok === false && String(occFu.error ?? '').includes('占用'), `14f 集成分支被占用时追问 fail-closed 阻止在 main 执行（res=${JSON.stringify(occFu)}）`)
    check(afterOccTask?.status === 'failed' && afterOccTask?.workdir === env.repo, `14f 阻塞后任务明确进入 failed 且未滞留 running（status=${afterOccTask?.status}）`)
    gitRun(['worktree', 'remove', '--force', occHolder], env.repo)

    // 14g. probeBranchExists 严格区分 exit 1 与 exit 128；且仓库 .git 丢失（not-repo）时，带可恢复集成分支的任务在追问/启动门必须 fail-closed 报错
    const badRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-bad-repo-'))
    cleanupDirs.push(badRepo)
    const missingProbe = await gitMod.probeBranchExists(env.repo, 'agentdeck/task-definitely-absent')
    const corruptProbe = await gitMod.probeBranchExists(badRepo, 'agentdeck/task-corrupt-check')
    check(missingProbe.ok === true && missingProbe.exists === false, `14g 正常仓库不存在分支返回 ok:true,exists:false（got=${JSON.stringify(missingProbe)}）`)
    check(corruptProbe.ok === false, `14g 非仓库/exit 128 必须返回 ok:false 而非折叠为 false（got=${JSON.stringify(corruptProbe)}）`)
    env.store.update(leader.id, {
      status: 'done',
      workdir: badRepo,
      worktree: undefined,
      integration: { branch: `agentdeck/task-${leader.id}-lost-repo`, targetBranch: 'main', mode: 'integration_branch', note: 'repo lost' }
    })
    const lostRepoFu = await env.runner.followUp(leader.id, '仓库丢失后追问', { wait: true })
    const afterLostRepo = env.store.get(leader.id)
    check(lostRepoFu.ok === false && String(lostRepoFu.error ?? '').includes('无法定位'), `14g 仓库 .git 丢失时追问启动门必须 fail-closed 拒跑（res=${JSON.stringify(lostRepoFu)}）`)
    check(afterLostRepo?.status === 'failed', `14g 仓库丢失阻断后任务进入 failed（status=${afterLostRepo?.status}）`)
    env.store.update(leader.id, { status: 'done', workdir: env.repo })

    // 14h. 多来源应用时：前一个来源 A 已归池、后续来源 B 失败 → A 对应的任务与共享持有者仍必须重置 workdir/worktree
    const partialA = `agentdeck/task-${leader.id}-partial-a`
    const partialB = `agentdeck/task-${leader.id}-partial-b`
    const seedA = path.join(env.tmpRoot, 'seed-partial-a')
    gitRun(['worktree', 'add', '-b', partialA, seedA, 'main'], env.repo)
    fs.writeFileSync(path.join(seedA, 'partial-a.txt'), 'a ok\n')
    gitRun(['add', 'partial-a.txt'], seedA)
    gitRun(['commit', '-qm', 'partial a'], seedA)
    gitRun(['worktree', 'remove', '--force', seedA], env.repo)
    const wtPartialA = await gitMod.createWorktreeAtBranch(env.repo, `task-${leader.id}-partial-a`, partialA, leader.id)
    check(!!wtPartialA, '14h 创建 A 托管集成树成功')
    const childB = env.store.create({ title: '子单B', prompt: 'p', workdir: env.repo, backend: 'mock', agentId: 'w1', parentTaskId: leader.id })
    const wtPartialB = await gitMod.createWorktree(env.repo, `child-${leader.id}-partial-b`, 'main', childB.id)
    check(!!wtPartialB, '14h 创建 B 子单工作树成功')
    fs.writeFileSync(path.join(wtPartialB.path, 'partial-b.txt'), 'b committed\n')
    gitRun(['add', 'partial-b.txt'], wtPartialB.path)
    gitRun(['commit', '-qm', 'partial b'], wtPartialB.path)
    // 在 B 的工作树留未提交文件，且 B 标为 cancelled（cancelled 现场不自动落盘），
    // 迫使 A 归池后 B 预检报脏并触发部分失败退出路径；若 B 是 done 所有者会走兜底落盘后照常合入
    fs.writeFileSync(path.join(wtPartialB.path, 'partial-b-dirty.txt'), 'dirty uncommitted\n')
    const peerHolder = env.store.create({ title: '共享持有者', prompt: 'p', workdir: wtPartialA.path, backend: 'mock', agentId: 'lead', continuesFrom: leader.id })
    env.store.update(peerHolder.id, { status: 'done', workdir: wtPartialA.path, worktree: { ...wtPartialA.metadata } })
    env.store.update(childB.id, { status: 'cancelled', workdir: wtPartialB.path, worktree: { ...wtPartialB.metadata, branch: wtPartialB.branch } })
    env.store.update(leader.id, {
      status: 'done',
      workdir: wtPartialA.path,
      worktree: wtPartialA.metadata,
      integration: { branch: partialA, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [partialA, wtPartialB.branch], note: 'partial test' }
    })
    const partialRes = await env.runner.mergeTaskToBase(leader.id)
    const leaderAfterPartial = env.store.get(leader.id)
    const peerAfterPartial = env.store.get(peerHolder.id)
    check(partialRes.ok === false && partialRes.dirty === true, `14h A 归池后 B 报脏返回 ok:false,dirty:true（got=${JSON.stringify(partialRes)}）`)
    check(leaderAfterPartial?.workdir === env.repo && !leaderAfterPartial?.worktree, `14h 部分失败路径仍重置源任务已归池的 workdir/worktree（workdir=${leaderAfterPartial?.workdir}）`)
    check(peerAfterPartial?.workdir === env.repo && !peerAfterPartial?.worktree, `14h 部分失败路径仍重置共享持有者已归池的 workdir/worktree（workdir=${peerAfterPartial?.workdir}）`)
    fs.rmSync(path.join(env.repo, 'partial-a.txt'), { force: true })
    fs.rmSync(path.join(wtPartialB.path, 'partial-b-dirty.txt'), { force: true })

    // 14i. 干净预检通过后、回收阶段真实 Promise 拒绝或失败（自有树 & 子单树双路径）：
    //      均须由外层 .catch 结构化收口为 ok:false + fallback_dirty 并保留待处理来源，绝不抛未捕获异常或误标 merged_to_base
    const reclaimThrowBundle = path.join(bundleDir, 'auto-merge-reclaim-throw.cjs')
    await build({
      entryPoints: [path.join(root, 'src/main/auto-merge.ts')],
      outfile: reclaimThrowBundle,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node18',
      external: ['electron'],
      logLevel: 'silent',
      plugins: [{
        name: 'reclaim-reject-shim',
        setup(b) {
          b.onResolve({ filter: /^\.\/delivery-cleanup$/ }, (args) => {
            if (args.namespace === 'reclaim-shim') return { path: path.join(root, 'src/main/delivery-cleanup.ts') }
            if (args.importer.endsWith('auto-merge.ts')) return { path: 'release-delivery-shim', namespace: 'reclaim-shim' }
            return null
          })
          b.onLoad({ filter: /.*/, namespace: 'reclaim-shim' }, () => ({
            contents: `
              export * from './delivery-cleanup';
              import { releaseDeliveryTree as realReleaseDeliveryTree } from './delivery-cleanup';
              export async function releaseDeliveryTree(ctx, sourceSha) {
                if (globalThis.__agentdeckRejectReclaimOnce) {
                  globalThis.__agentdeckRejectReclaimOnce = false;
                  throw new Error('injected releaseDeliveryTree outer rejection');
                }
                return realReleaseDeliveryTree(ctx, sourceSha);
              }
            `,
            loader: 'js',
            resolveDir: path.join(root, 'src/main')
          }))
        }
      }]
    })
    const autoMergeRejectMod = await import(pathToFileURL(reclaimThrowBundle).href)

    const recOwnBranch = `agentdeck/task-${leader.id}-reclaim-throw`
    const seedOwn = path.join(env.tmpRoot, 'seed-reclaim-own')
    gitRun(['worktree', 'add', '-b', recOwnBranch, seedOwn, 'main'], env.repo)
    fs.writeFileSync(path.join(seedOwn, 'reclaim-own.txt'), 'own ok\n')
    gitRun(['add', 'reclaim-own.txt'], seedOwn)
    gitRun(['commit', '-qm', 'reclaim own'], seedOwn)
    gitRun(['worktree', 'remove', '--force', seedOwn], env.repo)
    const wtOwn = await gitMod.createWorktreeAtBranch(env.repo, `task-${leader.id}-reclaim-own`, recOwnBranch, leader.id)
    check(!!wtOwn, '14i-own 创建自有托管集成树成功')
    env.store.update(leader.id, {
      status: 'done',
      workdir: wtOwn.path,
      worktree: wtOwn.metadata,
      integration: { branch: recOwnBranch, targetBranch: 'main', mode: 'integration_branch', pendingBranches: [recOwnBranch], note: 'own reclaim throw test' }
    })
    globalThis.__agentdeckRejectReclaimOnce = true
    let ownThrowRes
    try {
      ownThrowRes = await autoMergeRejectMod.mergeTaskIntegrationToBase(
        {
          store: env.store,
          pushTask: () => {},
          note: () => {}
        },
        leader.id
      )
    } finally {
      globalThis.__agentdeckRejectReclaimOnce = false
    }
    const afterOwnThrow = env.store.get(leader.id)
    check(
      ownThrowRes?.ok === false
      && ownThrowRes?.dirty === true
      && String(ownThrowRes?.error ?? '').includes('injected releaseDeliveryTree outer rejection')
      && afterOwnThrow?.gitOperation === undefined
      && afterOwnThrow?.integration?.mode === 'fallback_dirty'
      && afterOwnThrow?.integration?.pendingBranches?.includes(recOwnBranch),
      `14i-own 自有树干净预检后 releaseDeliveryTree 直接拒绝必须转为结构化 fallback_dirty 且释放锁保留来源（res=${JSON.stringify(ownThrowRes)}, integ=${JSON.stringify(afterOwnThrow?.integration)}）`
    )
    fs.rmSync(path.join(env.repo, 'reclaim-own.txt'), { force: true })

    // 14i-child：子单树预检时干净，释放会话回调期间产生未提交改动导致回收失败 → 必须返回 ok:false + fallback_dirty 保留分支
    const recChild = env.store.create({ title: '子单回收失败', prompt: 'p', workdir: env.repo, backend: 'mock', agentId: 'w1', parentTaskId: leader.id })
    const wtRecChild = await gitMod.createWorktree(env.repo, `child-${leader.id}-reclaim-dirty`, 'main', recChild.id)
    check(!!wtRecChild, '14i-child 创建子单树成功')
    fs.writeFileSync(path.join(wtRecChild.path, 'reclaim-child.txt'), 'child committed\n')
    gitRun(['add', 'reclaim-child.txt'], wtRecChild.path)
    gitRun(['commit', '-qm', 'reclaim child'], wtRecChild.path)
    env.store.update(recChild.id, { status: 'done', workdir: wtRecChild.path, worktree: { ...wtRecChild.metadata, branch: wtRecChild.branch } })
    env.store.update(leader.id, {
      status: 'done',
      workdir: env.repo,
      worktree: undefined,
      integration: { branch: wtRecChild.branch, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [wtRecChild.branch], note: 'child reclaim dirty test' }
    })
    const childLateDirtyRes = await autoMergeMod.mergeTaskIntegrationToBase(
      {
        store: env.store,
        pushTask: () => {},
        note: () => {},
        releaseWorktreeSessions: async (wd) => {
          fs.writeFileSync(path.join(wd, 'late-uncommitted.txt'), 'dirty after preflight\n')
          return true
        }
      },
      leader.id
    )
    const afterChildLateDirty = env.store.get(leader.id)
    check(
      childLateDirtyRes.ok === false && childLateDirtyRes.dirty === true && afterChildLateDirty?.integration?.mode === 'fallback_dirty' && afterChildLateDirty?.integration?.pendingBranches?.includes(wtRecChild.branch),
      `14i-child 子单树干净预检后回收变脏返回 fallback_dirty 且保留来源（res=${JSON.stringify(childLateDirtyRes)}, integ=${JSON.stringify(afterChildLateDirty?.integration)}）`
    )
    fs.rmSync(path.join(env.repo, 'reclaim-child.txt'), { force: true })
    fs.rmSync(path.join(wtRecChild.path, 'late-uncommitted.txt'), { force: true })

    await env.runner.shutdown()
  }

  // 15. 手动合入兜底落盘与多分支软失败继续：
  //  a) done 所有者的来源树带未保存改动 → 先自动落盘到来源分支再合入，成果不再永久卡「未保存改动」
  //  b) cancelled 所有者的未保存现场 → 不自动落盘、现场原样保留、来源分支不动
  //  c) 审查合入（expectedSourceSha）遇未保存改动 → 保持拒绝，提示到 Git 工作台「任务交付」处理
  //  d) 多分支：cancelled 脏分支与冲突分支软失败后，互不依赖的干净分支继续合入，pendingBranches 只留未完成
  console.log('\n场景 15：手动合入兜底落盘、cancelled 保留现场、审查合入不落盘、多分支软失败继续：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      initFiles: { 'shared.txt': 'base\n' },
      workers: [{ id: 'n15', agentId: 'ag_n15', name: 'Noop15', onWork: async () => '完成' }],
      leaderScripts: [async () => '首轮完成。']
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '手动合入兜底落盘')
    check(leader.status === 'done', '15 前置领队完成')
    const ports = { store: env.store, pushTask: () => {}, note: () => {} }
    const makeChildFixture = async (tag, ownerStatus) => {
      const child = env.store.create({ title: `子单${tag}`, prompt: 'p', workdir: env.repo, backend: 'mock', agentId: 'w1', parentTaskId: leader.id })
      const wt = await gitMod.createWorktree(env.repo, `child-${leader.id}-${tag}`, 'main', child.id)
      check(!!wt, `15 创建托管来源树 ${tag} 成功`)
      fs.writeFileSync(path.join(wt.path, `committed-${tag}.txt`), `committed ${tag}\n`)
      gitRun(['add', `committed-${tag}.txt`], wt.path)
      gitRun(['commit', '-qm', `child ${tag} committed work`], wt.path)
      fs.writeFileSync(path.join(wt.path, `unsaved-${tag}.txt`), `unsaved ${tag} scene\n`)
      env.store.update(child.id, { status: ownerStatus, workdir: wt.path, worktree: { ...wt.metadata } })
      return { child, wt }
    }
    const setIntegration = (branch, pendingBranches) => env.store.update(leader.id, {
      status: 'done',
      workdir: env.repo,
      worktree: undefined,
      integration: { branch, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches, note: '15 手动合入' }
    })

    // 15a. done 所有者 + 未保存改动 → 自动落盘后合入成功
    {
      const { child, wt } = await makeChildFixture('auto-a', 'done')
      setIntegration(wt.branch, [wt.branch])
      const resA = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
      check(resA.ok === true, `15a done 所有者未保存现场自动落盘后合入成功（res=${JSON.stringify(resA)}）`)
      check(fs.readFileSync(path.join(env.repo, 'committed-auto-a.txt'), 'utf8') === 'committed auto-a\n', '15a 已提交成果进入 main 工作区')
      check(fs.readFileSync(path.join(env.repo, 'unsaved-auto-a.txt'), 'utf8') === 'unsaved auto-a scene\n', '15a 未保存改动经兜底落盘后也进入 main 工作区，不再反复卡「未保存改动」')
      const afterA = env.store.get(leader.id)
      check(afterA.integration?.mode === 'merged_to_base', `15a integration 转为 merged_to_base（mode=${afterA.integration?.mode}）`)
      check(gitRun(['branch', '--list', wt.branch], env.repo) === '', '15a 合入完成后来源分支清理')
      const archived = env.store.get(child.id).deliveryCleanup?.findLast(row => row.branch === wt.branch)
      check(archived?.status === 'archived' && archived.archive?.dirty === false, '15a 来源子单独立落账为干净归档')
      if (archived?.archive) {
        const restored = await archiveMod.restoreDelivery(env.repo, archived.archive)
        cleanupDirs.push(restored.path)
        check(gitRun(['rev-parse', 'HEAD'], restored.path) === archived.archive.sourceSha
          && fs.readFileSync(path.join(restored.path, 'unsaved-auto-a.txt'), 'utf8') === 'unsaved auto-a scene\n',
        '15a 删除来源分支后能从持久归档恢复提交与兜底落盘的文件')
      }
      fs.rmSync(path.join(env.repo, 'committed-auto-a.txt'), { force: true })
      fs.rmSync(path.join(env.repo, 'unsaved-auto-a.txt'), { force: true })
    }

    // 15b. cancelled 所有者 + 未保存改动 → 不自动落盘，保持拒绝、现场原样
    {
      const { wt } = await makeChildFixture('cancel-b', 'cancelled')
      const beforeB = gitRun(['rev-parse', wt.branch], env.repo)
      setIntegration(wt.branch, [wt.branch])
      const resB = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
      check(resB.ok === false && resB.dirty === true, `15b cancelled 所有者现场不自动落盘，合入被拒（res=${JSON.stringify(resB)}）`)
      check(String(resB.error ?? '').includes('未保存'), `15b 错误提示保留现场（error=${resB.error ?? ''}）`)
      check(gitRun(['rev-parse', wt.branch], env.repo) === beforeB, '15b 来源分支头未移动（cancelled 现场不落盘）')
      check(!fs.existsSync(path.join(env.repo, 'committed-cancel-b.txt')), '15b main 未被污染')
      check(gitRun(['status', '--porcelain'], wt.path).includes('unsaved-cancel-b.txt'), '15b 工作树现场原样保留')
      check((env.store.get(leader.id).integration?.pendingBranches ?? []).includes(wt.branch), '15b pendingBranches 保留来源分支')
    }

    // 15c. 审查合入（expectedSourceSha）+ 未保存改动 → 不自动落盘，提示到 Git 工作台「任务交付」
    {
      const { wt } = await makeChildFixture('review-c', 'done')
      const reviewedShaC = gitRun(['rev-parse', wt.branch], env.repo)
      setIntegration(wt.branch, [wt.branch])
      const resC = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { expectedSourceSha: reviewedShaC })
      check(resC.ok === false && resC.dirty === true && !resC.stale, `15c 审查合入遇未保存改动保持拒绝（res=${JSON.stringify(resC)}）`)
      check(String(resC.error ?? '').includes('任务交付') && String(resC.error ?? '').includes('Git 工作台'), `15c 错误提示指到 Git 工作台「任务交付」（error=${resC.error ?? ''}）`)
      check(gitRun(['rev-parse', wt.branch], env.repo) === reviewedShaC, '15c 来源分支未被自动落盘推进')
      check(!fs.existsSync(path.join(env.repo, 'committed-review-c.txt')), '15c 未合入任何内容到 main')
    }

    // 15d. 多分支：cancelled 脏分支 + 冲突分支软失败后，干净分支继续合入
    {
      const { wt: wtD } = await makeChildFixture('dirty-d', 'cancelled')
      const beforeD = gitRun(['rev-parse', wtD.branch], env.repo)
      const conflictBranch = `agentdeck/task-${leader.id}-conflict`
      gitRun(['checkout', '-b', conflictBranch], env.repo)
      fs.writeFileSync(path.join(env.repo, 'shared.txt'), 'branch conflict side\n')
      gitRun(['add', 'shared.txt'], env.repo)
      gitRun(['commit', '-qm', 'branch side'], env.repo)
      gitRun(['checkout', 'main'], env.repo)
      fs.writeFileSync(path.join(env.repo, 'shared.txt'), 'main side\n')
      gitRun(['add', 'shared.txt'], env.repo)
      gitRun(['commit', '-qm', 'main side'], env.repo)
      const { wt: wtE } = await makeChildFixture('clean-e', 'done')
      setIntegration(wtD.branch, [wtD.branch, conflictBranch, wtE.branch])
      const resD = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
      check(resD.ok === false && resD.conflict === true && resD.dirty === true, `15d 干净分支合入、脏/冲突分支软失败保留（res=${JSON.stringify(resD)}）`)
      check((resD.sourceBranches ?? []).includes(wtE.branch), '15d 结果记录干净分支已合入')
      check(fs.readFileSync(path.join(env.repo, 'committed-clean-e.txt'), 'utf8') === 'committed clean-e\n', '15d 互不依赖的干净分支在前面分支失败后仍继续合入')
      check(fs.readFileSync(path.join(env.repo, 'shared.txt'), 'utf8') === 'main side\n', '15d 冲突分支未污染 main 工作区')
      check(gitRun(['rev-parse', wtD.branch], env.repo) === beforeD, '15d cancelled 脏分支现场未落盘、分支头未动')
      check(!fs.existsSync(path.join(env.repo, 'committed-dirty-d.txt')), '15d 脏分支成果未进入 main')
      const pendingD = env.store.get(leader.id).integration?.pendingBranches ?? []
      check(pendingD.includes(wtD.branch) && pendingD.includes(conflictBranch) && !pendingD.includes(wtE.branch), `15d pendingBranches 只留未完成分支（${JSON.stringify(pendingD)}）`)
      check(String(resD.error ?? '').includes('未保存') && String(resD.error ?? '').includes('应用冲突'), `15d 错误信息包含两个分支的失败原因（error=${resD.error ?? ''}）`)
      check(String(env.store.get(leader.id).integration?.note ?? '').includes(conflictBranch), '15d 失败原因保留在 integration note')
      fs.rmSync(path.join(env.repo, 'committed-clean-e.txt'), { force: true })
    }

    // 15e. 已验证的提交已应用。释放会话失败只入清理账，保留来源且不会再自动应用。
    {
      const { child, wt } = await makeChildFixture('release-failed', 'done')
      fs.rmSync(path.join(wt.path, 'unsaved-release-failed.txt'))
      const sha = gitRun(['rev-parse', wt.branch], env.repo)
      setIntegration(wt.branch, [wt.branch])
      env.store.update(leader.id, { integration: { ...env.store.get(leader.id).integration, retryHeads: { [wt.branch]: sha } } })
      let releases = 0
      const cleanupPorts = { ...ports, releaseWorktreeSessions: async () => { releases++; return false } }
      const applied = await autoMergeMod.mergeTaskIntegrationToBase(cleanupPorts, leader.id)
      const row = env.store.get(child.id).deliveryCleanup?.findLast(item => item.branch === wt.branch)
      check(applied.ok && releases === 1 && row?.status === 'failed' && row.reason?.includes('session')
        && fs.readFileSync(path.join(env.repo, 'committed-release-failed.txt'), 'utf8') === 'committed release-failed\n',
      `15e 纯释放失败只写独立清理失败，已应用内容仍在（${JSON.stringify(row)}）`)
      fs.rmSync(path.join(env.repo, 'committed-release-failed.txt'), { force: true })
      const retried = await autoMergeMod.mergeTaskIntegrationToBase(cleanupPorts, leader.id, { auto: { branches: [wt.branch] } })
      check(!retried.ok && releases === 1 && gitRun(['rev-parse', wt.branch], env.repo) === sha
        && !fs.existsSync(path.join(env.repo, 'committed-release-failed.txt'))
        && env.store.get(leader.id).integration?.mode === 'merged_to_base', '15e 来源分支仍在，后台重试不会再次应用已交付内容')
    }

    // 15f. 真实 ref 锁阻止条件删除。固定的恢复引用和来源都留存，清理失败不恢复重试资格。
    {
      const branch = `agentdeck/task-${leader.id}-archive-lock`
      const seed = path.join(env.tmpRoot, 'archive-lock')
      gitRun(['worktree', 'add', '-b', branch, seed, 'main'], env.repo)
      fs.writeFileSync(path.join(seed, 'archive-lock.txt'), 'archived despite ref lock\n')
      gitRun(['add', 'archive-lock.txt'], seed)
      gitRun(['commit', '-qm', 'archive lock fixture'], seed)
      const sha = gitRun(['rev-parse', 'HEAD'], seed)
      gitRun(['worktree', 'remove', seed], env.repo)
      setIntegration(branch, [branch])
      env.store.update(leader.id, { integration: { ...env.store.get(leader.id).integration, retryHeads: { [branch]: sha } } })
      const refLock = path.join(env.repo, '.git', 'refs', 'heads', `${branch}.lock`)
      fs.writeFileSync(refLock, '')
      let applied
      try {
        applied = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
      } finally {
        fs.rmSync(refLock)
      }
      const row = env.store.get(leader.id).deliveryCleanup?.findLast(item => item.branch === branch)
      check(applied.ok && row?.status === 'failed' && row.archive && gitRun(['rev-parse', row.archive.ref], env.repo) === sha
        && gitRun(['rev-parse', branch], env.repo) === sha && fs.existsSync(path.join(env.repo, 'archive-lock.txt')),
      `15f Git 拒绝删枝后保留可恢复引用及来源，交付仍成功（${JSON.stringify(row)}）`)
      fs.rmSync(path.join(env.repo, 'archive-lock.txt'), { force: true })
      const retry = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { auto: { branches: [branch] } })
      check(!retry.ok && !fs.existsSync(path.join(env.repo, 'archive-lock.txt')), '15f 解锁后自动重试不会重放来源')
    }

    // 15g. 同 owner、路径、分支和 Git 注册只有池租约变化。旧任务既不能兜底提交也不能解绑该目录。
    {
      const { child, wt } = await makeChildFixture('stale-lease', 'done')
      const metaPath = path.join(env.repo, '.agentdeck-worktrees', '.metadata', `${path.basename(wt.path)}.json`)
      const oldTree = { ...wt.metadata, poolLeaseId: 'old-lease' }
      const newTree = { ...oldTree, poolLeaseId: 'new-lease', cleanupStatus: 'retained', cleanupReason: 'new lease scene' }
      fs.writeFileSync(metaPath, JSON.stringify(newTree))
      const sha = gitRun(['rev-parse', wt.branch], env.repo)
      const gitRegistration = fs.readFileSync(path.join(wt.path, '.git'), 'utf8')
      env.store.update(child.id, { worktree: oldTree })
      setIntegration(wt.branch, [wt.branch])
      let releases = 0
      const cleanupPorts = { ...ports, releaseWorktreeSessions: async () => { releases++; return true } }
      const res = await autoMergeMod.mergeTaskIntegrationToBase(cleanupPorts, leader.id)
      check(!res.ok && releases === 0 && gitRun(['rev-parse', wt.branch], env.repo) === sha
        && gitRun(['status', '--porcelain'], wt.path).includes('?? unsaved-stale-lease.txt')
        && !fs.existsSync(path.join(env.repo, 'committed-stale-lease.txt')), '15g 同注册的异租约现场不被自动落盘或合入')

      env.store.update(child.id, { integration: { branch: wt.branch, targetBranch: 'main', mode: 'fallback_dirty', pendingBranches: [wt.branch] } })
      const reviewed = await autoMergeMod.mergeTaskIntegrationToBase(cleanupPorts, child.id, { expectedSourceSha: sha })
      check(reviewed.ok && releases === 0 && env.store.get(child.id).workdir === wt.path
        && env.store.get(child.id).worktree?.poolLeaseId === oldTree.poolLeaseId
        && fs.readFileSync(path.join(wt.path, '.git'), 'utf8') === gitRegistration
        && fs.readFileSync(metaPath, 'utf8') === JSON.stringify(newTree)
        && gitRun(['rev-parse', wt.branch], env.repo) === sha,
      '15g 审查指定的提交可独立应用，新租约的目录、分支和清理状态保持原样')
      fs.rmSync(path.join(env.repo, 'committed-stale-lease.txt'), { force: true })
    }

    // 15h. 脏归档含分支提交之外的内容。即使分支头恰好匹配重试凭据也不能整支重放。
    {
      const { child, wt } = await makeChildFixture('dirty-archive', 'done')
      const sha = gitRun(['rev-parse', wt.branch], env.repo)
      const archive = await archiveMod.pinDelivery({ root: env.repo, branch: wt.branch, sourceSha: sha, baseSha: wt.metadata.baseSha, worktreePath: wt.path })
      gitRun(['worktree', 'remove', '--force', wt.path], env.repo)
      const current = env.store.get(child.id)
      env.store.update(child.id, { worktree: { ...wt.metadata, cleanupStatus: 'removed' }, deliveryCleanup: [{
        branch: wt.branch, repoDir: env.repo, runId: current.runId, generationId: wt.metadata.generationId,
        poolLeaseId: wt.metadata.poolLeaseId, status: 'removed', updatedAt: Date.now(), archive
      }] })
      setIntegration(wt.branch, [wt.branch])
      env.store.update(leader.id, { integration: { ...env.store.get(leader.id).integration, retryHeads: { [wt.branch]: sha } } })
      const retry = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { auto: { branches: [wt.branch] } })
      const manual = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { expectedSourceSha: sha })
      check(archive.dirty && !retry.ok && !manual.ok && manual.error?.includes('恢复归档快照')
        && !fs.existsSync(path.join(env.repo, 'committed-dirty-archive.txt'))
        && gitRun(['rev-parse', wt.branch], env.repo) === sha
        && env.store.get(leader.id).integration?.pendingBranches?.includes(wt.branch), '15h 自动与审查合入均保留脏归档来源，未应用分支顶端')
    }

    await env.runner.shutdown()
  }

  // 16. workspaceApplied 保护与生命周期（临时仓库端到端断言）：
  //  a) mergeTaskIntegrationToBase 在锁内不重复应用有效 workspaceApplied（单项手动/自动重试/审查单分支 & 混合批次成功/冲突失败保留），不删分支或工作树，不改标 merged_to_base/dismissed，守住转接与锁保护
  //  b) 失效证据（分支/目标提交移动、跨目标）不误跳过、不跨目标继承
  //  c) carryPendingIntegration 与 adoptInterruptedApprovals 保留同版本同目标剩余证据，排除已销账/退回/返工/换代/跨目标
  //  d) MCP followupWorker 返工撤回同步清理目标子单来源的 retryHeads 与 workspaceApplied（含无 retryHeads 仅剩 workspaceApplied 场景），保留 pendingBranches 与剩余来源证据
  console.log('\n场景 16：workspaceApplied 锁内合入保护、混合批次、跨目标/中断接手与返工撤回：')
  {
    const env = makeEnv({
      autoMergeToBase: true,
      initFiles: { 'conflict-a.txt': 'base\n', 'conflict-b.txt': 'base\n' },
      workers: [{ id: 'n16', agentId: 'ag_n16', name: 'Noop16', onWork: async () => '完成' }],
      leaderScripts: [async () => '首轮完成。']
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, 'workspaceApplied 合入保护')
    const ports = { store: env.store, pushTask: () => {}, note: () => {} }
    const makeAppliedFixture = async (tag, files, wtStatus = 'done') => {
      const child = env.store.create({ title: `子单-${tag}`, prompt: 'p', workdir: env.repo, backend: 'mock', agentId: 'w1', parentTaskId: leader.id })
      const wt = await gitMod.createWorktree(env.repo, `child-${leader.id}-${tag}`, 'main', child.id)
      check(!!wt, `16 创建隔离工作树 ${tag}`)
      for (const [rel, body] of Object.entries(files)) {
        fs.writeFileSync(path.join(wt.path, rel), body)
        gitRun(['add', rel], wt.path)
      }
      gitRun(['commit', '-qm', `work ${tag}`], wt.path)
      const sha = gitRun(['rev-parse', wt.branch], env.repo)
      env.store.update(child.id, { status: wtStatus, workdir: wt.path, worktree: { ...wt.metadata, branch: wt.branch } })
      return { child, wt, sha }
    }
    const proofOf = (sha, targetBranch = 'main', targetSha = gitRun(['rev-parse', targetBranch], env.repo)) => ({
      sourceSha: sha, snapshotSha: sha, baseSha: targetSha, targetBranch, targetSha
    })

    // 16a-1. 单项已应用（auto / 手动整单 / expectedSourceSha）：均不重应用、不删分支或工作树、不改标 merged_to_base
    const f1 = await makeAppliedFixture('applied1', { 'applied-1.txt': 'applied v1\n' })
    const mainSha0 = gitRun(['rev-parse', 'main'], env.repo)
    fs.writeFileSync(path.join(env.repo, 'applied-1.txt'), 'applied v1\n')
    const proof1 = proofOf(f1.sha, 'main', mainSha0)
    env.store.update(leader.id, {
      status: 'done',
      workdir: env.repo,
      worktree: undefined,
      integration: {
        branch: f1.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [f1.wt.branch], retryHeads: { [f1.wt.branch]: f1.sha },
        workspaceApplied: { [f1.wt.branch]: proof1 }, note: '待人工提交'
      }
    })
    check(wsDeliveryMod.workspaceDelivery(env.store.get(leader.id).integration, f1.wt.branch)?.sourceSha === f1.sha, '16a shared workspaceDelivery 识别有效证据')

    const autoOnlyApplied = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { auto: { branches: [f1.wt.branch] } })
    check(!autoOnlyApplied.ok, `16a-auto 仅剩有效 workspaceApplied 时后台重试跳过（error=${autoOnlyApplied.error}）`)
    const manualOnlyApplied = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
    check(manualOnlyApplied.ok && manualOnlyApplied.mergedCount === 0 && manualOnlyApplied.sourceBranches?.length === 0, `16a-manual 单项有效 workspaceApplied 不重复应用（res=${JSON.stringify(manualOnlyApplied)}）`)
    const reviewOnlyApplied = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { expectedSourceSha: f1.sha, expectedTargetSha: mainSha0 })
    check(reviewOnlyApplied.ok && reviewOnlyApplied.mergedCount === 0, `16a-review 单分支审查命中有效 workspaceApplied 不重复应用（res=${JSON.stringify(reviewOnlyApplied)}）`)
    const afterSingle = env.store.get(leader.id).integration
    check(
      afterSingle?.mode === 'fallback_dirty'
      && JSON.stringify(afterSingle?.pendingBranches) === JSON.stringify([f1.wt.branch])
      && afterSingle?.workspaceApplied?.[f1.wt.branch]?.sourceSha === f1.sha
      && gitRun(['branch', '--list', f1.wt.branch], env.repo) !== ''
      && fs.existsSync(f1.wt.path),
      '16a 单项跳过后保留 pendingBranches、workspaceApplied、原分支与工作树，未改为 merged_to_base/dismissed'
    )
    // beforeMerge 推进目标后即使存在 workspaceApplied 也拒绝 stale 审查合入
    const staleByCallback = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, {
      expectedSourceSha: f1.sha, expectedTargetSha: mainSha0,
      beforeMerge: async () => { gitRun(['commit', '--allow-empty', '-qm', 'move main'], env.repo) }
    })
    check(!staleByCallback.ok && staleByCallback.stale === true, '16a beforeMerge 推进目标基线时返回 stale，锁内保护不被绕过')
    gitRun(['reset', '--hard', mainSha0], env.repo)
    fs.writeFileSync(path.join(env.repo, 'applied-1.txt'), 'applied v1\n')

    // 转接保护与重试锁：deliveryIntegrationNeedsReview / deliveryTransferToTaskId / gitOperation 仍拦截
    env.store.update(leader.id, { deliveryIntegrationNeedsReview: true })
    check(!(await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)).ok, '16a deliveryIntegrationNeedsReview 整单合并仍被阻断')
    env.store.update(leader.id, { deliveryIntegrationNeedsReview: undefined, deliveryTransferToTaskId: 'other-leader' })
    check(!(await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)).ok, '16a 已转接任务合并仍被阻断')
    env.store.update(leader.id, { deliveryTransferToTaskId: undefined })
    const lockOp = env.store.claimGitOperation([{ id: leader.id, expected: {} }])
    check(Boolean(lockOp) && !(await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)).ok, '16a 持有 gitOperation 锁时仍被阻断')
    if (lockOp) env.store.releaseGitOperation(lockOp)

    // 16a-2. 混合批次手动整单 [b1(已应用), b2(待合入)] -> b2 合入并删分支，b1 不重复应用且保留证明和分支
    const f2 = await makeAppliedFixture('fresh2', { 'fresh-2.txt': 'fresh v2\n' })
    env.store.update(leader.id, {
      integration: {
        branch: f1.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [f1.wt.branch, f2.wt.branch],
        retryHeads: { [f1.wt.branch]: f1.sha, [f2.wt.branch]: f2.sha },
        workspaceApplied: { [f1.wt.branch]: proof1 }, note: '混合批次'
      }
    })
    const mixedManual = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
    const afterMixedManual = env.store.get(leader.id).integration
    check(
      mixedManual.ok === true && mixedManual.mergedCount === 1
      && JSON.stringify(mixedManual.sourceBranches) === JSON.stringify([f2.wt.branch])
      && fs.readFileSync(path.join(env.repo, 'fresh-2.txt'), 'utf8') === 'fresh v2\n'
      && gitRun(['branch', '--list', f2.wt.branch], env.repo) === '',
      `16a-2 混合批次手动整单只合入未应用项 b2 并清理 b2（res=${JSON.stringify(mixedManual)}）`
    )
    check(
      afterMixedManual?.mode === 'fallback_dirty'
      && JSON.stringify(afterMixedManual?.pendingBranches) === JSON.stringify([f1.wt.branch])
      && afterMixedManual?.workspaceApplied?.[f1.wt.branch]?.sourceSha === f1.sha
      && gitRun(['branch', '--list', f1.wt.branch], env.repo) !== ''
      && fs.existsSync(f1.wt.path),
      `16a-2 混合批次完成后仍保留已应用项 b1 及证明/分支/工作树（integ=${JSON.stringify(afterMixedManual)}）`
    )
    fs.rmSync(path.join(env.repo, 'fresh-2.txt'), { force: true })

    // 16a-3. 混合批次 auto 重试 [b1(已应用), b3(可重试)] -> 只合入 b3，保留 b1 及证明
    const f3 = await makeAppliedFixture('auto3', { 'auto-3.txt': 'auto v3\n' })
    env.store.update(leader.id, {
      integration: {
        branch: f1.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [f1.wt.branch, f3.wt.branch],
        retryHeads: { [f1.wt.branch]: f1.sha, [f3.wt.branch]: f3.sha },
        workspaceApplied: { [f1.wt.branch]: proof1 }, note: '混合自动重试'
      }
    })
    const mixedAuto = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, { auto: { branches: [f1.wt.branch, f3.wt.branch] } })
    const afterMixedAuto = env.store.get(leader.id).integration
    check(
      mixedAuto.ok === true && JSON.stringify(mixedAuto.sourceBranches) === JSON.stringify([f3.wt.branch])
      && fs.readFileSync(path.join(env.repo, 'auto-3.txt'), 'utf8') === 'auto v3\n'
      && JSON.stringify(afterMixedAuto?.pendingBranches) === JSON.stringify([f1.wt.branch])
      && afterMixedAuto?.workspaceApplied?.[f1.wt.branch]?.sourceSha === f1.sha
      && afterMixedAuto?.mode === 'fallback_dirty',
      `16a-3 混合批次 auto 重试跳过 b1 只合入 b3 且保留 b1 证明（integ=${JSON.stringify(afterMixedAuto)}）`
    )
    fs.rmSync(path.join(env.repo, 'auto-3.txt'), { force: true })

    // 16a-4. 混合批次部分冲突/失败（b_conflict 在前、b1 在后，以及 auto 下 b4_ok + b_conflict + b1）-> 不丢失 b1 及证明
    const mainBeforeDiv = gitRun(['rev-parse', 'main'], env.repo)
    const fConf = await makeAppliedFixture('conf4', { 'conflict-a.txt': 'child side\n' })
    const fOkAuto = await makeAppliedFixture('ok4', { 'ok-4.txt': 'ok 4\n' })
    fs.writeFileSync(path.join(env.repo, 'conflict-a.txt'), 'main side\n')
    gitRun(['add', 'conflict-a.txt'], env.repo)
    gitRun(['commit', '-qm', 'main conflict diverge'], env.repo)
    const mainAfterDiv = gitRun(['rev-parse', 'main'], env.repo)
    const proof1Div = proofOf(f1.sha, 'main', mainAfterDiv)
    // 先测手动整单顺序 [fConf, f1]（b1 在冲突来源之后）
    env.store.update(leader.id, {
      integration: {
        branch: fConf.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [fConf.wt.branch, f1.wt.branch],
        retryHeads: { [fConf.wt.branch]: fConf.sha, [f1.wt.branch]: f1.sha },
        workspaceApplied: { [f1.wt.branch]: proof1Div }, note: '冲突在前的混合批次'
      }
    })
    const mixedConf = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
    const afterMixedConf = env.store.get(leader.id).integration
    check(
      !mixedConf.ok && mixedConf.conflict === true
      && afterMixedConf?.pendingBranches?.includes(fConf.wt.branch)
      && afterMixedConf?.pendingBranches?.includes(f1.wt.branch)
      && afterMixedConf?.workspaceApplied?.[f1.wt.branch]?.sourceSha === f1.sha,
      `16a-4 冲突来源在前、已应用来源在后时，失败写回仍完整保留 b1 及其 workspaceApplied（integ=${JSON.stringify(afterMixedConf)}）`
    )
    // 再测 auto 下 [fOkAuto, fConf, f1] 部分成功+部分冲突写回不丢 b1 证明
    env.store.update(leader.id, {
      integration: {
        branch: fOkAuto.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [fOkAuto.wt.branch, fConf.wt.branch, f1.wt.branch],
        retryHeads: { [fOkAuto.wt.branch]: fOkAuto.sha, [fConf.wt.branch]: fConf.sha, [f1.wt.branch]: f1.sha },
        workspaceApplied: { [f1.wt.branch]: proof1Div }, note: 'auto 部分成功部分冲突'
      }
    })
    const mixedAutoPartial = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, {
      auto: { branches: [fOkAuto.wt.branch, fConf.wt.branch, f1.wt.branch] }
    })
    const afterAutoPartial = env.store.get(leader.id).integration
    check(
      !mixedAutoPartial.ok && mixedAutoPartial.conflict === true
      && JSON.stringify(mixedAutoPartial.sourceBranches) === JSON.stringify([fOkAuto.wt.branch])
      && afterAutoPartial?.pendingBranches?.includes(fConf.wt.branch)
      && afterAutoPartial?.pendingBranches?.includes(f1.wt.branch)
      && afterAutoPartial?.workspaceApplied?.[f1.wt.branch]?.sourceSha === f1.sha,
      `16a-4 auto 部分成功+部分冲突写回仍保留 b1 及其 workspaceApplied（integ=${JSON.stringify(afterAutoPartial)}）`
    )
    fs.rmSync(path.join(env.repo, 'ok-4.txt'), { force: true })
    gitRun(['reset', '--hard', mainBeforeDiv], env.repo)
    fs.writeFileSync(path.join(env.repo, 'applied-1.txt'), 'applied v1\n')

    // 16b. 跨目标与失效证明不误跳过、不误继承（切到 release 分支合入 f5，f1 的 main 证明不得随迁到 release）
    const releaseHead = gitRun(['rev-parse', 'HEAD'], env.repo)
    gitRun(['checkout', '-qb', 'release'], env.repo)
    fs.writeFileSync(path.join(env.repo, 'applied-1.txt'), 'applied v1\n')
    const f5 = await makeAppliedFixture('rel5', { 'rel-5.txt': 'rel v5\n' })
    const fStale = await makeAppliedFixture('stale5', { 'stale-5.txt': 'stale v1\n' })
    const staleOldSha = fStale.sha
    fs.writeFileSync(path.join(fStale.wt.path, 'stale-5.txt'), 'stale v2\n')
    gitRun(['add', 'stale-5.txt'], fStale.wt.path)
    gitRun(['commit', '-qm', 'stale v2'], fStale.wt.path)
    env.store.update(leader.id, {
      integration: {
        branch: f1.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [f1.wt.branch, f5.wt.branch, fStale.wt.branch],
        retryHeads: { [f1.wt.branch]: f1.sha, [f5.wt.branch]: f5.sha },
        workspaceApplied: { [f1.wt.branch]: proof1, [fStale.wt.branch]: proofOf(staleOldSha, 'main', mainSha0) },
        note: '跨目标测试'
      }
    })
    // 仅合入 f5 到当前 release 分支，deferredSources 含 f1 与 fStale
    const crossReview = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id, {
      expectedSourceSha: f5.sha, expectedSourceBranch: f5.wt.branch,
      expectedTargetBranch: 'release', expectedTargetSha: releaseHead
    })
    const afterCross = env.store.get(leader.id).integration
    check(
      crossReview.ok === true && afterCross?.targetBranch === 'release'
      && !afterCross?.workspaceApplied && !afterCross?.retryHeads,
      `16b 跨目标合入写回时不随迁原目标 main 的 workspaceApplied 与 retryHeads（integ=${JSON.stringify(afterCross)}）`
    )
    fs.rmSync(path.join(env.repo, 'rel-5.txt'), { force: true })
    // 切回 main，验证来源分支提交已推进的 staleOldSha 不会被当作有效 workspaceApplied 跳过
    gitRun(['checkout', '-q', 'main'], env.repo)
    fs.rmSync(path.join(env.repo, 'applied-1.txt'), { force: true })
    const mainNow = gitRun(['rev-parse', 'main'], env.repo)
    env.store.update(leader.id, {
      integration: {
        branch: fStale.wt.branch, targetBranch: 'main', mode: 'fallback_dirty',
        pendingBranches: [fStale.wt.branch],
        workspaceApplied: { [fStale.wt.branch]: proofOf(staleOldSha, 'main', mainNow) },
        note: '分支头已前进'
      }
    })
    const staleMovedRes = await autoMergeMod.mergeTaskIntegrationToBase(ports, leader.id)
    check(
      staleMovedRes.ok === true && staleMovedRes.mergedCount === 1
      && fs.readFileSync(path.join(env.repo, 'stale-5.txt'), 'utf8') === 'stale v2\n',
      `16b 来源分支提交已前进时旧 workspaceApplied 不再阻挡真实合入（res=${JSON.stringify(staleMovedRes)}）`
    )
    fs.rmSync(path.join(env.repo, 'stale-5.txt'), { force: true })

    // 16c. carryPendingIntegration & adoptInterruptedApprovals 证据生命周期
    {
      const tr = new autoMergeMod.RunBaseMergeTracker('t-life', 'r-life')
      tr.baseBranch = 'main'
      tr.settledBranches.add('agentdeck/settled')
      const keepProof = proofOf('sha-keep', 'main', 'base-main')
      const staleShaProof = proofOf('sha-old', 'main', 'base-main')
      const carried = autoMergeMod.carryPendingIntegration(
        {
          mode: 'fallback_dirty', targetBranch: 'main', branch: 'agentdeck/keep',
          pendingBranches: ['agentdeck/keep', 'agentdeck/settled', 'agentdeck/rej', 'agentdeck/rework', 'agentdeck/ver'],
          retryHeads: { 'agentdeck/keep': 'sha-keep', 'agentdeck/ver': 'sha-old' },
          workspaceApplied: {
            'agentdeck/keep': keepProof,
            'agentdeck/settled': proofOf('sha-set', 'main', 'base-main'),
            'agentdeck/rej': proofOf('sha-rej', 'main', 'base-main'),
            'agentdeck/rework': proofOf('sha-rw', 'main', 'base-main'),
            'agentdeck/ver': staleShaProof
          }
        },
        {
          mode: 'fallback_conflict', targetBranch: 'main', branch: 'agentdeck/rework',
          pendingBranches: ['agentdeck/rework'],
          retryHeads: { 'agentdeck/ver': 'sha-new' },
          heldBranches: [{ branch: 'agentdeck/rej', reason: 'rejected', taskId: 'c-rej' }],
          note: '本轮结果'
        },
        tr
      )
      check(
        JSON.stringify(carried?.pendingBranches) === JSON.stringify(['agentdeck/rework', 'agentdeck/keep', 'agentdeck/ver'])
        && carried?.workspaceApplied?.['agentdeck/keep']?.sourceSha === 'sha-keep'
        && !carried?.workspaceApplied?.['agentdeck/settled']
        && !carried?.workspaceApplied?.['agentdeck/rej']
        && !carried?.workspaceApplied?.['agentdeck/rework']
        && !carried?.workspaceApplied?.['agentdeck/ver'],
        `16c carryPendingIntegration 保留同目标同版本剩余证据，排除已销账/退回/返工/换代（got=${JSON.stringify(carried)}）`
      )
      // 跨目标 carryPendingIntegration 不混入另一目标的 workspaceApplied
      const crossCarry = autoMergeMod.carryPendingIntegration(
        {
          mode: 'failed', targetBranch: 'release', branch: 'agentdeck/rel',
          pendingBranches: ['agentdeck/rel'], workspaceApplied: { 'agentdeck/rel': proofOf('sha-rel', 'release', 'base-rel') }
        },
        {
          mode: 'failed', targetBranch: 'main', branch: 'agentdeck/main',
          pendingBranches: ['agentdeck/main'], workspaceApplied: { 'agentdeck/main': proofOf('sha-main', 'main', 'base-main') }
        },
        new autoMergeMod.RunBaseMergeTracker('t-cross', 'r-cross')
      )
      check(
        crossCarry?.targetBranch === 'release'
        && crossCarry?.workspaceApplied?.['agentdeck/rel']?.targetBranch === 'release'
        && !crossCarry?.workspaceApplied?.['agentdeck/main'],
        `16c carryPendingIntegration 跨目标不误继承另一目标证据（got=${JSON.stringify(crossCarry)}）`
      )
      // dismissed & 全销账 (!next) 不留旧 workspaceApplied
      const dismissedCarry = autoMergeMod.carryPendingIntegration(
        { mode: 'dismissed', targetBranch: 'main', branch: 'agentdeck/d', pendingBranches: ['agentdeck/d'], workspaceApplied: { 'agentdeck/d': keepProof } },
        undefined,
        new autoMergeMod.RunBaseMergeTracker('t-dis', 'r-dis')
      )
      check(!dismissedCarry?.workspaceApplied, '16c carryPendingIntegration 弃用态不保留 workspaceApplied')
      const trAllSettled = new autoMergeMod.RunBaseMergeTracker('t-allset', 'r-allset')
      trAllSettled.baseBranch = 'main'
      trAllSettled.settledBranches.add('agentdeck/done-prev')
      const allSettledCarry = autoMergeMod.carryPendingIntegration(
        { mode: 'fallback_dirty', targetBranch: 'main', branch: 'agentdeck/done-prev', pendingBranches: ['agentdeck/done-prev'], workspaceApplied: { 'agentdeck/done-prev': keepProof } },
        undefined,
        trAllSettled
      )
      check(!allSettledCarry?.pendingBranches && !allSettledCarry?.workspaceApplied && allSettledCarry?.mode === 'merged_to_base', `16c carryPendingIntegration 全销账且 next 为空时清空残留（got=${JSON.stringify(allSettledCarry)}）`)

      // adoptInterruptedApprovals：保留同版本同目标证据、隔离跨目标、覆盖新版本时清旧证据
      const adoptData = path.join(env.tmpRoot, 'adopt-data')
      const aStore = new TaskStore(adoptData)
      const aLeader = aStore.create({ title: '中断领队', prompt: 'p', workdir: env.repo, backend: 'x' })
      aStore.update(aLeader.id, {
        status: 'cancelled', runId: 'run-a-lead',
        integration: {
          mode: 'fallback_dirty', targetBranch: 'main', branch: 'agentdeck/kept-a',
          pendingBranches: ['agentdeck/kept-a'], retryHeads: { 'agentdeck/kept-a': 'sha-ka' },
          workspaceApplied: { 'agentdeck/kept-a': proofOf('sha-ka', 'main', 'base-main') },
          heldBranches: [{ branch: 'agentdeck/held-a', reason: 'rejected', taskId: 'c-h' }]
        }
      })
      const aChild = aStore.create({ title: '中断已审子单', prompt: 'p', workdir: env.repo, backend: 'x', parentTaskId: aLeader.id })
      aStore.update(aChild.id, {
        status: 'done', runId: 'run-ac1', delegateOwnerRunId: 'run-a-lead',
        deliveryReview: { verdict: 'pass', childRunId: 'run-ac1', reviewerRunId: 'run-a-lead', at: 1, sources: { 'agentdeck/fresh-a': 'sha-fa' }, targetBranch: 'main' }
      })
      const aCrossChild = aStore.create({ title: '跨目标子单', prompt: 'p', workdir: env.repo, backend: 'x', parentTaskId: aLeader.id })
      aStore.update(aCrossChild.id, {
        status: 'done', runId: 'run-ac2', delegateOwnerRunId: 'run-a-lead',
        deliveryReview: { verdict: 'pass', childRunId: 'run-ac2', reviewerRunId: 'run-a-lead', at: 2, sources: { 'agentdeck/cross-a': 'sha-ca' }, targetBranch: 'release' }
      })
      deliveryMergeMod.adoptInterruptedApprovals(aStore)
      const adoptedInteg = aStore.get(aLeader.id)?.integration
      check(
        adoptedInteg?.targetBranch === 'main'
        && adoptedInteg?.pendingBranches?.length === 3
        && ['agentdeck/kept-a', 'agentdeck/fresh-a', 'agentdeck/cross-a'].every((b) => adoptedInteg?.pendingBranches?.includes(b))
        && adoptedInteg?.workspaceApplied?.['agentdeck/kept-a']?.sourceSha === 'sha-ka'
        && adoptedInteg?.retryHeads?.['agentdeck/fresh-a'] === 'sha-fa'
        && !adoptedInteg?.retryHeads?.['agentdeck/cross-a'],
        `16c adoptInterruptedApprovals 保留剩余同版本同目标证据并隔离跨目标新来源（got=${JSON.stringify(adoptedInteg)}）`
      )
      // 同分支新版本审核覆盖旧证据时（fresh 为空），清掉旧 workspaceApplied
      const aNewChild = aStore.create({ title: '同分支新版', prompt: 'p', workdir: env.repo, backend: 'x', parentTaskId: aLeader.id })
      aStore.update(aNewChild.id, {
        status: 'done', runId: 'run-ac3', delegateOwnerRunId: 'run-a-lead',
        deliveryReview: { verdict: 'pass', childRunId: 'run-ac3', reviewerRunId: 'run-a-lead', at: 3, sources: { 'agentdeck/kept-a': 'sha-ka-v2' }, targetBranch: 'main' }
      })
      deliveryMergeMod.adoptInterruptedApprovals(aStore)
      check(
        !aStore.get(aLeader.id)?.integration?.workspaceApplied?.['agentdeck/kept-a']
        && !aStore.get(aNewChild.id)?.deliveryReview?.sources,
        `16c adoptInterruptedApprovals 检测到同分支新版审核时剔除过期 workspaceApplied（got=${JSON.stringify(aStore.get(aLeader.id)?.integration)}）`
      )
    }

    await env.runner.shutdown()
  }

  // 16d. MCP followupWorker 返工撤回：清目标子单来源的 retryHeads 与 workspaceApplied，保留 pendingBranches 与剩余来源证据
  console.log('\n场景 16d：MCP followupWorker 返工撤回仅清除目标来源证据并保留其余来源与 pendingBranches：')
  {
    let w1Turn = 0
    const env = makeEnv({
      autoMergeToBase: true,
      initFiles: { 'fw1.txt': 'base\n', 'fw2.txt': 'base\n' },
      workers: [
        {
          id: 'fw1', agentId: 'ag_fw1', name: 'FollowW1',
          onWork: async ({ workdir }) => {
            fs.writeFileSync(path.join(workdir, 'fw1.txt'), `w1 turn ${++w1Turn}\n`)
            return `w1 ${w1Turn}`
          }
        },
        {
          id: 'fw2', agentId: 'ag_fw2', name: 'FollowW2',
          onWork: async ({ workdir }) => {
            fs.writeFileSync(path.join(workdir, 'fw2.txt'), 'w2 v1\n')
            return 'w2 v1'
          }
        }
      ],
      leaderScripts: [
        async (cap) => {
          cap.c1 = (await callTool(cap, 'agentdeck_dispatch_worker', { to: 'FollowW1', prompt: '改 fw1.txt' })).payload.childTaskId
          cap.c2 = (await callTool(cap, 'agentdeck_dispatch_worker', { to: 'FollowW2', prompt: '改 fw2.txt' })).payload.childTaskId
          return '已派发两单。'
        },
        async (cap) => {
          // 在 main 制造双文件冲突使两单同时进入 fallback_conflict（pendingBranches + retryHeads 都有两项）
          fs.writeFileSync(path.join(cap.repo, 'fw1.txt'), 'main 1\n')
          fs.writeFileSync(path.join(cap.repo, 'fw2.txt'), 'main 2\n')
          gitRun(['commit', '-qam', 'diverge both'], cap.repo)
          await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
          await callTool(cap, 'agentdeck_submit_review', { seq: 2, verdict: 'pass' })
          const merged = await mergeNow(cap)
          check(merged.of(1)?.status === 'fallback_conflict' && merged.of(2)?.status === 'fallback_conflict', '16d 两单进入冲突待合入')

          const b1 = cap.env.store.get(cap.c1).worktree.branch
          const b2 = cap.env.store.get(cap.c2).worktree.branch
          const cur = cap.env.store.get(cap.leaderId).integration
          const mainSha = gitRun(['rev-parse', 'main'], cap.repo)
          // 复现旧记录同时保留 retryHeads 和证据的状态。未返工的 b2 在工作区必须真实存在。
          const b2Base = gitRun(['merge-base', mainSha, cur.retryHeads[b2]], cap.repo)
          cap.b2Bytes = execFileSync('git', ['show', cur.retryHeads[b2] + ':fw2.txt'], { cwd: cap.repo })
          fs.writeFileSync(path.join(cap.repo, 'fw2.txt'), cap.b2Bytes)
          cap.b1 = b1
          cap.b2 = b2
          cap.env.store.update(cap.leaderId, {
            integration: {
              ...cur,
              workspaceApplied: {
                [b1]: { sourceSha: cur.retryHeads[b1], snapshotSha: cur.retryHeads[b1], baseSha: mainSha, targetBranch: 'main', targetSha: mainSha },
                [b2]: { sourceSha: cur.retryHeads[b2], snapshotSha: cur.retryHeads[b2], baseSha: b2Base, targetBranch: 'main', targetSha: mainSha }
              }
            }
          })
          const fu1 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c1, prompt: '按新要求返工' })
          check(!fu1.isError && fu1.payload?.ok === true, `16d 追问 W1 受理（${JSON.stringify(fu1.payload)}）`)
          const afterFu1 = cap.env.store.get(cap.leaderId).integration
          check(
            afterFu1?.pendingBranches?.includes(b1) && afterFu1?.pendingBranches?.includes(b2)
            && !afterFu1?.retryHeads?.[b1] && Boolean(afterFu1?.retryHeads?.[b2])
            && !afterFu1?.workspaceApplied?.[b1] && Boolean(afterFu1?.workspaceApplied?.[b2]),
            `16d 追问撤回同时清掉 b1 的 retryHeads 与 workspaceApplied，并保留 pendingBranches 及 b2 证据（got=${JSON.stringify(afterFu1)}）`
          )
          return '等待 W1 返工。'
        },
        async (cap) => {
          // 无 retryHeads 仅剩 workspaceApplied[b1] 时再次追问撤回，也必须同步清掉 workspaceApplied[b1]
          const cur = cap.env.store.get(cap.leaderId).integration
          const b1Head = gitRun(['rev-parse', cap.b1], cap.repo)
          const mainSha = gitRun(['rev-parse', 'main'], cap.repo)
          cap.env.store.update(cap.leaderId, {
            integration: {
              ...cur,
              workspaceApplied: {
                ...(cur.workspaceApplied ?? {}),
                [cap.b1]: { sourceSha: b1Head, snapshotSha: b1Head, baseSha: mainSha, targetBranch: 'main', targetSha: mainSha }
              }
            }
          })
          const fu2 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c1, prompt: '再次返工' })
          check(!fu2.isError, '16d 无 retryHeads 时追问 W1 仍受理')
          const afterFu2 = cap.env.store.get(cap.leaderId).integration
          check(
            afterFu2?.pendingBranches?.includes(cap.b1)
            && !afterFu2?.workspaceApplied?.[cap.b1]
            && Boolean(afterFu2?.workspaceApplied?.[cap.b2]),
            `16d 无 retryHeads 仅剩 workspaceApplied 时返工撤回仍清掉 b1 并保留 b2（got=${JSON.stringify(afterFu2)}）`
          )
          return '等待第二次返工。'
        },
        async () => '全部收尾。'
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = env.store.create({ title: '返工撤回 workspaceApplied', prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
    env.captured.leaderId = leader.id
    env.runner.enqueue(leader)
    const doneLeader = await waitForStore(env.store, leader.id, (t) => t.status === 'done' || t.status === 'failed', '返工撤回 workspaceApplied')
    check(doneLeader.status === 'done', '16d 领队正常收尾')
    check(fs.readFileSync(path.join(env.repo, 'fw2.txt')).equals(env.captured.b2Bytes)
      && !doneLeader.integration?.retryHeads?.[env.captured.b2], '16d 真实落地的 b2 保持原样，收尾撤下其自动重试资格')
    check(
      doneLeader.integration?.pendingBranches?.includes(env.captured.b2)
      && Boolean(doneLeader.integration?.workspaceApplied?.[env.captured.b2]),
      `16d 收尾后仍保留未返工 b2 的 pendingBranches 与 workspaceApplied（got=${JSON.stringify(doneLeader.integration)}）`
    )
    await env.runner.shutdown()
  }

}

async function smokeMixedClosingDelivery() {
  const files = ['left.txt', 'right.txt']
  const env = makeEnv({
    initFiles: Object.fromEntries(files.map(name => [name, 'base\n'])),
    workers: files.map((name, i) => ({
      id: 'mix' + i, agentId: 'ag_mix' + i, name: 'Mix' + i,
      onWork: async ({ workdir }) => {
        fs.writeFileSync(path.join(workdir, name), 'worker\n')
        return name
      }
    })),
    leaderScripts: [
      async cap => {
        for (const [i, name] of files.entries()) await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Mix' + i, prompt: name })
        return '并行处理'
      },
      async (cap, content) => {
        const reports = parseReportChildren(content)
        for (const name of files) fs.writeFileSync(path.join(cap.repo, name), 'target\n')
        gitRun(['commit', '-qam', 'divergent target'], cap.repo)
        for (const { seq, childTaskId } of reports) {
          const child = env.store.get(childTaskId)
          cap[child.agentId] = child.worktree.branch
          await callTool(cap, 'agentdeck_submit_review', { seq, verdict: 'pass' })
        }
        const merged = await mergeNow(cap)
        check(merged.payload.results.filter(item => item.status === 'fallback_conflict').length === 2, '19 两个独立来源均产生真实冲突')
        const brief = merged.payload.deliveryCheck
        check(brief?.inspect?.seqs?.length === 2 && (!brief.ok || (brief.sources.length === 2
          && brief.files.every(f => f.action === 'conflict') && brief.apply?.mode === 'partial')),
        '19 自动合入失败附可复制的检查参数与预演结果 ' + JSON.stringify(brief).slice(0, 200))
        fs.writeFileSync(path.join(cap.repo, 'left.txt'), 'worker\n')
        return '只处理左侧，未调用核对工具'
      },
      async (cap, content) => {
        check(content.includes(cap.ag_mix1) && content.includes('right.txt') && !content.includes(cap.ag_mix0)
          && !content.includes('left.txt'), '19 只回灌右侧剩余差异')
        fs.writeFileSync(path.join(cap.repo, 'right.txt'), 'manual resolution\n')
        const probe = await callTool(cap, 'agentdeck_confirm_delivery', { branch: cap.ag_mix1, disposition: 'applied' })
        const decision = await callTool(cap, 'agentdeck_confirm_delivery', {
          branch: cap.ag_mix1, disposition: 'resolved', reason: '两种实现已合并', version: probe.payload.version
        })
        check(decision.payload.status === 'resolved', '19 首次收尾落库后仍能凭原审核版本核对 ' + JSON.stringify(decision.payload))
        return '核对完成'
      }
    ]
  })
  cleanupDirs.push(env.tmpRoot)
  const leader = await runLeader(env, '混合交付收尾')
  const record = leader.integration
  const { ag_mix0: left, ag_mix1: right, sentTurns } = env.captured
  check(sentTurns === 2 && record?.workspaceApplied?.[left] && !record.workspaceApplied[left].decision
    && record.workspaceApplied[right]?.decision?.kind === 'resolved' && record.pendingBranches?.length === 2
    && !wsDeliveryMod.pendingDeliveryBranches(record).length && !record.retryHeads,
  '19 保留两个来源，分别记录自动证据和人工决定，提醒恰好一次 ' + JSON.stringify(record))
  await env.runner.shutdown()
}

async function smokeClosingDeliveries() {
  for (const mode of ['aggregate', 'omitted', 'manual', 'undone', 'unreviewed', 'unresolved', 'limited']) {
    const manual = mode === 'manual'
    const aggregate = mode === 'aggregate'
    const undone = mode === 'undone'
    const early = mode === 'omitted' || manual || aggregate || undone
    const expectCue = (!early && mode !== 'limited') || undone
    const env = makeEnv({
      initFiles: { 'shared.txt': 'base\n' },
      maxFeedbackTurns: mode === 'limited' ? 1 : undefined,
      workers: [{ id: 'delivery', agentId: 'ag_delivery', name: 'DeliveryWorker', onWork: async ({ workdir }) => {
        fs.writeFileSync(path.join(workdir, 'shared.txt'), 'worker\n')
        return '修改 shared.txt'
      } }],
      leaderScripts: [
        async cap => {
          await callTool(cap, 'agentdeck_dispatch_worker', { to: 'DeliveryWorker', prompt: '修改 shared.txt' })
          return '已派单'
        },
        async (cap, content) => {
          const [report] = parseReportChildren(content)
          const child = env.store.get(report.childTaskId)
          cap.branch = child.worktree.branch
          cap.child = child.id
          fs.writeFileSync(path.join(cap.repo, 'shared.txt'), 'target\n')
          if (!aggregate) gitRun(['commit', '-qam', 'divergent target'], cap.repo)
          cap.head = gitRun(['rev-parse', 'HEAD'], cap.repo)
          cap.source = gitRun(['rev-parse', cap.branch], cap.repo)
          if (mode !== 'unreviewed') {
            const review = await callTool(cap, 'agentdeck_submit_review', { seq: report.seq, verdict: 'pass' })
            check(recordedOnly(review), '18 ' + mode + ' 审核未合入')
          }
          if (early) {
            const result = (await mergeNow(cap)).of(report.seq)
            check(result?.status === (aggregate ? 'fallback_dirty' : 'fallback_conflict'), '18 ' + mode + ' 主动合入保留来源')
            if (aggregate) {
              cap.branch = result.fallbackBranch
              cap.source = gitRun(['rev-parse', cap.branch], cap.repo)
            }
            fs.writeFileSync(path.join(cap.repo, 'shared.txt'), manual ? 'rewrite\n' : 'worker\n')
            if (undone) {
              const confirmed = await callTool(cap, 'agentdeck_confirm_delivery', { branch: cap.branch, disposition: 'applied' })
              check(confirmed.payload.status === 'applied', '18 还原前已取得真实工作区证据')
              fs.writeFileSync(path.join(cap.repo, 'shared.txt'), 'target\n')
            }
            if (aggregate) {
              const confirmed = await callTool(cap, 'agentdeck_confirm_delivery', { branch: cap.branch, disposition: 'applied' })
              check(confirmed.payload.status === 'applied', '18 本轮聚合分支逐路径核对 ' + JSON.stringify(confirmed.payload))
            }
          }
          if (manual) {
            const input = { branch: cap.branch, disposition: 'applied' }
            const probe = await callTool(cap, 'agentdeck_confirm_delivery', input)
            check(probe.payload.status === 'pending' && probe.payload.paths?.includes('shared.txt'), '18 实测改写有差异 ' + JSON.stringify(probe.payload))
            check((await callTool(cap, 'agentdeck_confirm_delivery', { ...input, version: '0'.repeat(64) })).isError,
              '18 applied 拒绝从未发放的版本')
            const decision = { ...input, disposition: 'superseded', reason: '已按目标实现替代', version: probe.payload.version }
            fs.writeFileSync(path.join(cap.repo, 'shared.txt'), 'final rewrite\n')
            check((await callTool(cap, 'agentdeck_confirm_delivery', decision)).isError, '18 拒绝旧工作区版本')
            const latest = await callTool(cap, 'agentdeck_confirm_delivery', { ...input, version: probe.payload.version })
            const accepted = await callTool(cap, 'agentdeck_confirm_delivery', { ...decision, version: latest.payload.version })
            check(accepted.payload.status === 'superseded', '18 真实 MCP 记录替代决定 ' + JSON.stringify(accepted.payload))
          }
          return '原始报告'
        },
        async (cap, content) => {
          check(expectCue && content.includes('【交付核对】') && content.includes(cap.branch) && content.includes('shared.txt'), '18 ' + mode + ' 首次收尾冲突仅补充未决来源')
          check((await callTool(cap, 'agentdeck_merge_reviewed', {})).isError, '18 核对回合拒绝二次合入')
          if (mode === 'unreviewed') fs.writeFileSync(path.join(cap.repo, 'shared.txt'), 'worker\n')
          return '补充报告，已完成'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '核对 ' + mode)
    const cap = env.captured
    const record = leader.integration
    const proof = record?.workspaceApplied?.[cap.branch]
    const applied = (early && !undone) || mode === 'unreviewed'
    if (undone) check(!record?.retryHeads?.[cap.branch], '18 手工还原后不恢复自动重试资格')
    check(leader.status === 'done' && cap.sentTurns === (expectCue ? 2 : 1)
      && leader.result?.includes('原始报告') && leader.result.includes('补充报告') === expectCue,
    '18 ' + mode + ' 回灌次数和原报告 ' + JSON.stringify([cap.sentTurns, leader.result, leader.error]))
    check(!!proof === applied && record?.pendingBranches?.includes(cap.branch)
      && wsDeliveryMod.pendingDeliveryBranches(record).length === (applied ? 0 : 1)
      && (!manual || proof.decision?.kind === 'superseded'), '18 ' + mode + ' 核对结果 ' + JSON.stringify(record))
    if (mode === 'unreviewed') check(!env.store.get(cap.child).deliveryReview, '18 普通送达兜底不伪造 pass')
    if (cap.branch) check(gitRun(['rev-parse', 'HEAD'], cap.repo) === cap.head && !gitRun(['diff', '--cached', '--name-only'], cap.repo)
      && gitRun(['rev-parse', cap.branch], cap.repo) === cap.source
      && fs.readFileSync(path.join(cap.repo, 'shared.txt'), 'utf8').trim() === (manual ? 'final rewrite' : applied ? 'worker' : 'target'),
    '18 ' + mode + ' 保留来源与手工内容，不动 HEAD 和暂存区')
    await env.runner.shutdown()
  }
}

async function smokeSafeDelivery() {
  const env = makeEnv({
    initFiles: { 'old.txt': 'to remove\n' },
    workers: [{ id: 'safe', agentId: 'ag_safe', name: 'Safe', onWork: async ({ workdir }) => {
      fs.unlinkSync(path.join(workdir, 'old.txt'))
      fs.writeFileSync(path.join(workdir, 'new.txt'), 'worker\n')
      return 'replace'
    } }],
    leaderScripts: [
      async cap => {
        fs.writeFileSync(path.join(cap.repo, 'draft.txt'), 'leader baseline\n')
        await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Safe', prompt: '更新文件' })
        return '等待交付'
      },
      async cap => {
        const review = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
        check(recordedOnly(review), '21 单单先审核')
        const { payload: preview } = await callTool(cap, 'agentdeck_inspect_delivery', { seq: 1, limit: 1 })
        check(preview.apply?.mode === 'safe' && preview.total === 2 && preview.nextOffset === 1, '21 回放基线不算队员增量')
        const page = await callTool(cap, 'agentdeck_inspect_delivery', { seq: 1, offset: 1, version: preview.version })
        check(page.payload.files?.length === 1 && page.payload.files[0].path !== preview.files[0].path, '21 版本绑定翻页')
        fs.writeFileSync(path.join(cap.repo, 'draft.txt'), 'leader after dispatch\n')
        const applied = await callTool(cap, 'agentdeck_apply_delivery', { seq: 1, version: preview.version })
        check(applied.payload.applied?.length === 2 && applied.payload.confirmations[0].result.status === 'applied'
          && fs.existsSync(applied.payload.backupPath), '21 safe 新增删除并核验 ' + JSON.stringify(applied.payload))
        cap.branch = preview.sources[0].branch
        return '已安全应用'
      }
    ]
  })
  cleanupDirs.push(env.tmpRoot)
  const leader = await runLeader(env, '安全应用')
  check(leader.status === 'done' && leader.integration?.workspaceApplied?.[env.captured.branch]
    && !wsDeliveryMod.pendingDeliveryBranches(leader.integration).length
    && !fs.existsSync(path.join(env.repo, 'old.txt')) && fs.existsSync(path.join(env.repo, 'new.txt'))
    && fs.readFileSync(path.join(env.repo, 'draft.txt'), 'utf8') === 'leader after dispatch\n',
  '21 收尾无重复待办，保留派单后领队修改 ' + JSON.stringify([leader.error, leader.integration]))
  await env.runner.shutdown()
}

async function smokeSelectedFiles() {
  const env = makeEnv({
    workers: [{ id: 'single', agentId: 'ag_single', name: 'Single', onWork: async ({ workdir }) => {
      for (const name of ['chosen', 'omitted']) fs.writeFileSync(path.join(workdir, name), name)
      return 'two files'
    } }],
    leaderScripts: [
      async cap => {
        await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Single', prompt: '新增两个文件' })
        return '等待'
      },
      async cap => {
        const inspect = () => callTool(cap, 'agentdeck_inspect_delivery', { seq: 1 })
        const review = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' })
        check(recordedOnly(review), '20 单单审核不写文件')
        const old = (await inspect()).payload
        const write = body => fs.writeFileSync(path.join(cap.repo, 'omitted'), body)
        write('user')
        const dirty = (await inspect()).payload
        write('user changed')
        const refused = await callTool(cap, 'agentdeck_apply_delivery', dirty.apply)
        check(old.apply?.mode === 'safe' && dirty.apply?.mode === 'partial' && refused.isError
          && !fs.existsSync(path.join(cap.repo, 'chosen')), '20 同状态磁盘漂移拒绝旧版本')
        fs.unlinkSync(path.join(cap.repo, 'omitted'))
        const fresh = (await inspect()).payload
        const selected = await callTool(cap, 'agentdeck_apply_delivery', { seq: 1, version: fresh.version, mode: 'files', files: ['chosen'] })
        check(selected.payload.applied?.join() === 'chosen' && !fs.existsSync(path.join(cap.repo, 'omitted'))
          && selected.payload.confirmations[0].result.paths.join() === 'omitted', '20 只写选定文件 ' + JSON.stringify(selected.payload))
        return '保留未选择的文件'
      }
    ]
  })
  cleanupDirs.push(env.tmpRoot)
  const leader = await runLeader(env, '按文件交付')
  check(leader.status === 'done' && leader.integration?.pendingBranches?.length === 1 && !leader.integration.retryHeads
    && fs.existsSync(path.join(env.repo, 'chosen')) && !fs.existsSync(path.join(env.repo, 'omitted')),
  '20 未选路径在收尾后仍未写入，保留待办且不自动重试 ' + JSON.stringify(leader.integration))
  await env.runner.shutdown()
}

async function smokeDeliveryTools() {
  const env = makeEnv({
    initFiles: { 'shared.txt': 'first\n2\n3\n4\n5\nlast\n', 'conflict.txt': 'base\n' },
    workers: [0, 1].map(i => ({
      id: 'batch' + i, agentId: 'ag_batch' + i, name: 'Batch' + i,
      onWork: async ({ workdir }) => {
        fs.writeFileSync(path.join(workdir, 'shared.txt'), i ? 'first\n2\n3\n4\n5\nRIGHT\n' : 'LEFT\n2\n3\n4\n5\nlast\n')
        fs.writeFileSync(path.join(workdir, 'new-' + i), 'source ' + i + '\n')
        if (i) fs.writeFileSync(path.join(workdir, 'conflict.txt'), 'worker\n')
        return 'batch ' + i
      }
    })),
    leaderScripts: [
      async cap => {
        for (const i of [0, 1]) await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Batch' + i, prompt: '改第 ' + i + ' 段' })
        return '检查两份交付'
      },
      async (cap, content) => {
        const reports = parseReportChildren(content)
        const inspect = args => callTool(cap, 'agentdeck_inspect_delivery', args)
        const apply = args => callTool(cap, 'agentdeck_apply_delivery', args)
        const one = await inspect({ seq: 1, view: 'diff', files: ['shared.txt'] })
        check(!one.isError && !one.payload.apply && one.payload.content[0].text.includes('@@'), '20 未审核时只能读取本单补丁 ' + JSON.stringify(one.payload).slice(0, 320))
        check((await apply({ seq: 1, version: one.payload.version })).isError, '20 审核前拒绝写入')
        for (const { seq, childTaskId } of reports) {
          const child = env.store.get(childTaskId)
          cap[child.agentId] = child.worktree.branch
          check(recordedOnly(await callTool(cap, 'agentdeck_submit_review', { seq, verdict: 'pass' })), '20 审核只记录')
        }
        const write = (file, bytes) => fs.writeFileSync(path.join(cap.repo, file), bytes)
        const exists = file => fs.existsSync(path.join(cap.repo, file))
        write('conflict.txt', 'user\n')
        const seqs = [1, 2]
        const preview = (await inspect({ seqs })).payload
        check(preview.apply?.mode === 'partial' && preview.files.some(f => f.path === 'conflict.txt' && f.conflicts?.length), '20 预演定位冲突 ' + JSON.stringify(preview).slice(0, 1300))
        if (!preview.apply) return '预演失败'
        const version = preview.version
        check((await apply({ seqs, version })).isError && !exists('new-0') && !exists('new-1'), '20 safe 有冲突整批零写入')
        check((await apply({ seqs: [2, 1], version, mode: 'partial' })).isError, '20 不能重排已预演的批次')
        write('conflict.txt', 'user changed\n')
        check((await apply(preview.apply)).isError && !exists('new-0'), '20 同状态磁盘漂移拒绝旧版本')
        const latest = (await inspect({ seqs })).payload
        const applied = await apply(latest.apply)
        const results = applied.payload.confirmations ?? []
        check(applied.payload.applied?.length === 3 && results.some(c => c.result.status === 'applied')
          && results.some(c => c.result.status === 'pending' && c.result.paths.includes('conflict.txt')),
        '20 部分应用按来源对账 ' + JSON.stringify(applied.payload).slice(0, 850))
        cap.complete = true
        return '保留冲突'
      },
      async cap => {
        const request = await callTool(cap, 'agentdeck_apply_delivery', { seq: 2, version: 'a'.repeat(64) })
        check(request.isError, '20 收尾核对回合禁止写入')
        return '等待处理'
      }
    ]
  })
  cleanupDirs.push(env.tmpRoot)
  const head = gitRun(['rev-parse', 'HEAD'], env.repo)
  const index = fs.readFileSync(path.join(env.repo, '.git', 'index'))
  const leader = await runLeader(env, '快捷交付工具')
  const { complete, ag_batch0, ag_batch1 } = env.captured
  const record = leader.integration
  const read = name => fs.readFileSync(path.join(env.repo, name), 'utf8').replaceAll('\r\n', '\n')
  check(complete && leader.status === 'done' && record?.workspaceApplied?.[ag_batch0]
    && !record.workspaceApplied?.[ag_batch1] && record.pendingBranches.includes(ag_batch1) && !record.retryHeads?.[ag_batch1],
  '20 收尾保留未完成来源并阻止重试 ' + JSON.stringify([leader.error, record]).slice(0, 820))
  check(complete && read('shared.txt') === 'LEFT\n2\n3\n4\n5\nRIGHT\n' && read('conflict.txt') === 'user changed\n'
    && read('new-0') === 'source 0\n' && read('new-1') === 'source 1\n', '20 同文件跨单三方合并，冲突原样保留')
  check(gitRun(['rev-parse', 'HEAD'], env.repo) === head && index.equals(fs.readFileSync(path.join(env.repo, '.git', 'index')))
    && !env.store.list().some(t => t.gitOperation), '20 真实 HEAD、索引字节不变，租约释放')
  await env.runner.shutdown()
}

try {
  if (!process.argv.includes('--delivery-tools-only')) {
    if (!process.argv.includes('--confirm-delivery-only')) await smokeExistingAutoMerge()
    await smokeConfirmDelivery()
    await smokeClosingDeliveries()
    await smokeMixedClosingDelivery()
  }
  await smokeSelectedFiles()
  await smokeDeliveryTools()
  await smokeSafeDelivery()
  console.log(`\n${failures === 0 ? 'AUTO-MERGE SMOKE PASSED' : `AUTO-MERGE SMOKE FAILED (${failures} failures)`}`)
  if (failures > 0) process.exitCode = 1
} finally {
  gitMod.clearWorktreePool()
  for (const d of cleanupDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
  }
}

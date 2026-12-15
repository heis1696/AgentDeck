// 审核 pass 即时合入当前分支（autoMergeToBase）端到端专项冒烟（纯本地，不调外部模型 API）。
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
const bundleDir = path.join(root, 'out', 'smoke-auto-merge')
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

const [{ TaskStore }, { TaskRunner }, gitMod, sharedTypes, ipcVal, councilMod] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/git.ts', 'git.cjs'),
  bundle('src/shared/types.ts', 'types.cjs'),
  bundle('src/main/ipc-validation.ts', 'ipc-validation.cjs'),
  bundle('src/main/inner-council.ts', 'inner-council.cjs')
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

function makeEnv({ workers, leaderScripts, autoMergeToBase = true, initFiles = {}, leaderBackendOverride = null }) {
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
    () => ({ concurrency: 2, workerConcurrency: 4, mode: 'yolo', notify: false, delegateMaxRounds: 6, autoMergeToBase, maxCouncilsPerTask: 3 })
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

async function runLeader(env, title = '测试自动合入') {
  const leader = env.store.create({ title, prompt: '完成任务并审核交付', workdir: env.repo, backend: env.leaderBackendId, agentId: 'ag_leader' })
  env.runner.enqueue(leader)
  return waitForStore(env.store, leader.id, (t) => t.status === 'done' || t.status === 'failed', title)
}

const cleanupDirs = []

try {
  // 0. 设置默认值与 IPC 校验契约
  console.log('场景 0：默认设置与 IPC 参数校验：')
  check(sharedTypes.DEFAULT_SETTINGS.autoMergeToBase === true, 'DEFAULT_SETTINGS.autoMergeToBase 默认为 true')
  check(ipcVal.parseSettingsPatch({ autoMergeToBase: false }).autoMergeToBase === false, 'parseSettingsPatch 接受 autoMergeToBase=false')
  check(ipcVal.parseSettingsPatch({ autoMergeToBase: true }).autoMergeToBase === true, 'parseSettingsPatch 接受 autoMergeToBase=true')
  let badThrew = false
  try { ipcVal.parseSettingsPatch({ autoMergeToBase: 'yes' }) } catch { badThrew = true }
  check(badThrew, 'parseSettingsPatch 拒绝非布尔 autoMergeToBase')

  // 1. 审核 pass 即时合入 main + Round 2 自动看到 Round 1 改动
  console.log('\n场景 1：审核 pass 即时合入 main，队长当场可见且第 2 轮队员自动基于新 main 开工：')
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
          check(!rev.isError && rev.payload.merge?.status === 'merged' && rev.payload.merge?.targetBranch === 'main', `submit_review(pass) 即时合入 main（status=${rev.payload.merge?.status}）`)
          check(fs.existsSync(path.join(cap.repo, 'feature-a.txt')) && fs.readFileSync(path.join(cap.repo, 'feature-a.txt'), 'utf8').includes('Feature A v1'), '审核 pass 返回瞬间，主工作区 main 已直接包含 feature-a.txt')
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
          check(!rev.isError && rev.payload.merge?.status === 'merged', 'R2 submit_review(pass) 即时合入 feature-b.txt')
          return '全部完成。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '即时合入与接力基线')
    check(leader.status === 'done', `领队 done（status=${leader.status}）`)
    check(worker2SawFeatureA, '第 2 轮 WorkerB 建树自动基于最新 main，直接看到第 1 轮已合入的 feature-a.txt')
    check(fs.readFileSync(path.join(env.repo, 'feature-b.txt'), 'utf8').includes('Built on A=true'), 'main 含 feature-b.txt')
    check(leader.workdir === env.repo, '直合模式领队 workdir 留在原仓库，不切走')
    check(leader.integration?.mode === 'merged_to_base' && leader.integration?.branch === 'main', `integration 元数据标注 merged_to_base（mode=${leader.integration?.mode}, branch=${leader.integration?.branch}）`)
    check(Boolean(leader.gitDiff && leader.gitDiff.includes('Feature A v1') && leader.gitDiff.includes('Built on A=true')), 'TaskFinalizer 保留本轮合入 main 的完整 gitDiff 证据')
    await env.runner.shutdown()
  }

  // 2. 同回合并发调两次 submit_review(pass)：串行队列无竞态
  console.log('\n场景 2：同回合并发两次 submit_review(pass) 串行互斥零竞态：')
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
          check(!rev1.isError && rev1.payload.merge?.status === 'merged', `并发 submit_review #1 干净合入（${rev1.payload.merge?.status}）`)
          check(!rev2.isError && rev2.payload.merge?.status === 'merged', `并发 submit_review #2 干净合入（${rev2.payload.merge?.status}）`)
          return '两单均已并行验收并合入。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '并发连审')
    check(leader.status === 'done', '领队 done')
    check(fs.existsSync(path.join(env.repo, 'p1.txt')) && fs.existsSync(path.join(env.repo, 'p2.txt')), 'main 同时包含 p1.txt 与 p2.txt')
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
              check(!r.isError && !r.payload.merge, 'fail 审核不触发合并')
            } else if (k.childTaskId === cap.goodId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'pass', note: '通过' })
              check(!r.isError && r.payload.merge?.status === 'merged', 'pass 单即时合入 main')
            }
          }
          return '处理完毕。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          for (const k of kids) {
            if (k.childTaskId === cap.badId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'fail', note: '废弃' })
              check(!r.isError && !r.payload.merge, 'fail 审核不触发合并')
            } else if (k.childTaskId === cap.goodId && k.status === 'done') {
              const r = await callTool(cap, 'agentdeck_submit_review', { seq: k.seq, verdict: 'pass', note: '通过' })
              check(!r.isError && r.payload.merge?.status === 'merged', 'pass 单即时合入 main')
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
          // 模拟用户在主工作区留下未提交本地修改
          fs.writeFileSync(path.join(cap.repo, 'user-wip.txt'), 'do not touch\n')
          return '已派发。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass' })
          check(!rev.isError && rev.payload.merge?.status === 'fallback_dirty', `主工作区脏时降级 fallback_dirty（实际 ${rev.payload.merge?.status}）`)
          check(Boolean(rev.payload.merge?.fallbackBranch?.startsWith('agentdeck/task-')), `降级到集成分支（${rev.payload.merge?.fallbackBranch}）`)
          return '已审过，等待用户清理主工作区后合入。'
        }
      ]
    })
    cleanupDirs.push(env.tmpRoot)
    const leader = await runLeader(env, '脏工作区降级与重试')
    check(leader.status === 'done', '领队 done')
    check(fs.readFileSync(path.join(env.repo, 'user-wip.txt'), 'utf8') === 'do not touch\n', '用户未提交改动原封不动')
    check(!fs.existsSync(path.join(env.repo, 'from-worker.txt')), '脏状态下未强行修改 main 工作区')
    check(leader.integration?.mode === 'fallback_dirty' && leader.integration?.pendingBranches?.length === 1, `integration 记录 fallback_dirty 与 pendingBranches（mode=${leader.integration?.mode}）`)
    const integBr = leader.integration.pendingBranches[0]
    check((gitShowOrNull(env.repo, integBr, 'from-worker.txt') ?? '').includes('worker feature'), '降级集成分支完整保存队员成果')
    const dirtyChild = env.store.list().find((t) => t.parentTaskId === leader.id)
    check(!dirtyChild?.worktree?.mergedIntoBranch, '降级未入主线前，子单不误标 mergedIntoBranch')

    // 仍在脏状态下点一键合并 → 依然 fail-closed 拒绝
    const stillDirty = await env.runner.mergeTaskToBase(leader.id)
    check(!stillDirty.ok && stillDirty.dirty === true, '主工作区仍脏时 mergeTaskToBase 拒绝并返回 dirty=true')

    // 用户清理/提交后点一键重试合并 → 成功合入 main 并清理集成分支
    gitRun(['add', 'user-wip.txt'], env.repo)
    gitRun(['commit', '-qm', 'user commits wip'], env.repo)
    const retried = await env.runner.mergeTaskToBase(leader.id)
    check(retried.ok && retried.targetBranch === 'main', `主工作区干净后 mergeTaskToBase 成功合入 main（error=${retried.error ?? ''}）`)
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
              // 模拟队员拉最新 main 并手工融合两方改动
              try { gitRun(['merge', 'main'], workdir) } catch {}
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
          check(!rev1.isError && rev1.payload.merge?.status === 'merged', 'Coder1 先审先合入 main')
          const rev2 = await callTool(cap, 'agentdeck_submit_review', { seq: k2.seq, verdict: 'pass' })
          check(!rev2.isError && rev2.payload.merge?.status === 'fallback_conflict', `Coder2 冲突触发 fallback_conflict（实际 ${rev2.payload.merge?.status}）`)
          check(Array.isArray(rev2.payload.merge?.conflictFiles) && rev2.payload.merge.conflictFiles.includes('shared.txt'), `返回冲突文件清单含 shared.txt（${JSON.stringify(rev2.payload.merge?.conflictFiles)}）`)
          check(gitRun(['status', '--porcelain'], cap.repo) === '', '冲突后已 merge --abort，main 保持完全干净')
          // 追问 Coder2 解决冲突
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c2, prompt: '与 main 发生冲突，请解决冲突保留两方改动' })
          check(!fu.isError && fu.payload.accepted === true, '冲突子单分支未删，可正常 followup_worker 追问解决冲突')
          return '已让 Coder2 解决冲突。'
        },
        async (cap, content) => {
          const kids = parseReportChildren(content)
          const rev2 = await callTool(cap, 'agentdeck_submit_review', { seq: kids[0].seq, verdict: 'pass', note: '冲突已解决' })
          check(!rev2.isError && rev2.payload.merge?.status === 'merged', `追问解冲突后二次 pass 成功合入 main（status=${rev2.payload.merge?.status}）`)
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
          check(!rev.isError && !rev.payload.merge, '关闭开关时 submit_review 不自动合并到 main')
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

  // 10. 已即时合入的 pass 子单禁止再提交矛盾 verdict=fail
  console.log('\n场景 10：已即时合入的 pass 子单拒绝后续 verdict=fail：')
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
          check(!passRes.isError && passRes.payload?.merge?.status === 'merged', '首次 pass 即时合入 main')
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

  console.log(`\n${failures === 0 ? 'AUTO-MERGE SMOKE PASSED' : `AUTO-MERGE SMOKE FAILED (${failures} failures)`}`)
  if (failures > 0) process.exitCode = 1
} finally {
  gitMod.clearWorktreePool()
  for (const d of cleanupDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }) } catch {}
  }
}

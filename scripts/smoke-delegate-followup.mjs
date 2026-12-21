// 追问既有子单（agentdeck_followup_worker）端到端专项冒烟（纯本地、不调外部模型 API）。
// 覆盖 9 个核心场景：
//  1. 写代码子单全链路追问：fail → 追问（复用池秒级检回原路径）→ 追问轮增量 stat + 累计 diff → pass → 集成含 A+B、工作分支清理
//  2. 只读共享工作区队员追问：零 worktree 开销、复用同一 sessionId
//  3. 同回合幂等去重（相同 prompt → deduplicated）+ 同单并发互斥（不同 prompt → isError 拒绝）
//  4. 不支持续聊后端：回灌标注不可追问 + 追问同步返回可行动拒因
//  5. 原路径被他单占用的两类后端分流：resumeRequiresSameCwd=true 诚实拒单 / false 另开备用树成功追问并集成
//  6. fail 废弃单不入集成（无冲突替代）：仅合入 pass 单，fail 单分支保留待查
//  7. 报告副本轮次版本化（<id>.md 与 <id>__t2.md）与 deleteReportCopies / sweepReportCopies GC
//  8. WorkerReviewStore 同 childTaskId 追问翻盘：total 保持 1、passed=1、failed=0
//  9. 预算闸（remainingRounds=0 拒追问）+ followup 协议动作事件可被 extractProtocolAction 解析
// 10. 全 fail 子单集成说明（mergedCount===0 && skippedFailCount>0 不误写「子任务无独立分支改动」）
// 11. 追问快答超窗（pending）后异步失败 → 拒单回合末回灌不静默丢失 + 窗口内同步失败立即消费不重复回灌
// 12. DelegateLedger.releaseFollowUpReservation 不误清已提交追问的同回合互斥锁
// 13. 领队运行在追问启动后失效：先 cancel 停掉刚启动的子单再归池回滚工作树（分支保留）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, execSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-delegate-followup')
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

const [{ TaskStore }, runnerMod, promptsMod, gitMod, { WorkerReviewStore }, sharedTypes, { DelegateLedger }] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/prompts/index.ts', 'prompts.cjs'),
  bundle('src/main/git.ts', 'git.cjs'),
  bundle('src/main/team-evolution.ts', 'evolution.cjs'),
  bundle('src/shared/types.ts', 'types.cjs'),
  bundle('src/main/execution/delegate-ledger.ts', 'ledger.cjs')
])
const { TaskRunner, setDispatchAckWindowForTest } = runnerMod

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

// ---- MCP HTTP helpers（对齐 smoke-mcp-delegation） ----
async function mcpPost(endpoint, body, tokenOverride) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tokenOverride === null ? {} : { Authorization: `Bearer ${tokenOverride ?? endpoint.token}` }) },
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

// ---- 假后端 ----
// 领队（MCP 原生 systemPrompt）：脚本化回合——每个回合消费一个 script(captured, content) => 回复文本
function makeLeaderBackend(captured, scripts) {
  return {
    id: 'mcpfake',
    label: 'McpFake',
    supportsResume: true,
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'mcpfake' } },
    async start({ systemPrompt, mcpEndpoint, events, turn }) {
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

// 队员：首轮 start；追问走存活会话 send（turnScoped）；workdir 变化时 runner 走 resume 重建（resumeSessionId 进 start）
function makeWorkerBackend(cfg) {
  const calls = []
  const sends = []
  const runTurn = async (content, workdir, resumeSessionId, sink) => {
    let response = '完成'
    try { response = cfg.onWork ? await cfg.onWork({ prompt: content, workdir, resumeSessionId }) : '完成' } catch (e) { response = `失败：${e.message}` }
    sink.event({ ts: Date.now(), kind: 'final', text: response })
    sink.end({ ok: true, response })
  }
  const backend = {
    id: cfg.id,
    label: cfg.id,
    supportsResume: cfg.supportsResume ?? true,
    ...(cfg.resumeRequiresSameCwd !== undefined ? { resumeRequiresSameCwd: cfg.resumeRequiresSameCwd } : {}),
    async probe() { return { ok: true, detail: cfg.id } },
    async start({ prompt, workdir, resumeSessionId, events, turn }) {
      calls.push({ prompt, workdir, resumeSessionId })
      const sessionId = `sess_${cfg.id}_${calls.length}`
      if (resumeSessionId) {
        // resume 重建：本次 start 的 prompt 即追问轮正文
        queueMicrotask(() => runTurn(prompt, workdir, resumeSessionId, {
          event: (e) => events.onEvent(e, turn),
          end: (r) => events.onTurnEnd(r, turn)
        }))
        return { sessionId, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
      let activeTurn = turn
      queueMicrotask(() => runTurn(prompt, workdir, undefined, {
        event: (e) => events.onEvent(e, activeTurn),
        end: (r) => events.onTurnEnd(r, activeTurn)
      }))
      return {
        sessionId,
        turnScoped: true,
        async send(content, nextTurn) {
          activeTurn = nextTurn
          sends.push(content)
          await runTurn(content, workdir, undefined, {
            event: (e) => events.onEvent(e, activeTurn),
            end: (r) => events.onTurnEnd(r, activeTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
  backend.calls = calls
  backend.sends = sends
  return backend
}

// ---- 场景环境工厂 ----
const tmpDirs = []
const tempDir = (prefix) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(d)
  return d
}
function makeRepo(extraFiles = {}) {
  const repo = tempDir('fu-repo-')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a v1\n')
  fs.writeFileSync(path.join(repo, 'shared.txt'), 'shared v1\n')
  for (const [name, content] of Object.entries(extraFiles)) fs.writeFileSync(path.join(repo, name), content)
  execSync('git init -q -b main && git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd: repo })
  return repo
}
function makeEnv({ workers = [], leaderScripts, delegateMaxRounds }) {
  const repo = makeRepo()
  const store = new TaskStore(tempDir('fu-store-'))
  const captured = { env: null }
  const leaderBackend = makeLeaderBackend(captured, leaderScripts)
  const backends = new Map([['mcpfake', leaderBackend]])
  const lead = { id: 'ag_lead', name: 'Lead', backend: 'mcpfake', role: '领队', systemPrompt: '你是领队。', subordinates: [] }
  const team = [lead]
  for (const w of workers) {
    const backend = makeWorkerBackend(w)
    backends.set(w.id, backend)
    captured[`backend_${w.id}`] = backend
    team.push({ id: w.agentId, name: w.name, backend: w.id, role: w.role ?? '工程师', systemPrompt: '', ...(w.sharedWorkspace ? { sharedWorkspace: true } : {}) })
    lead.subordinates.push(w.agentId)
  }
  const runner = new TaskRunner(store, backends, () => ({ concurrency: 2, mode: 'yolo', notify: false, workerConcurrency: 4, ...(delegateMaxRounds ? { delegateMaxRounds } : {}) }))
  runner.attachTeam(() => team)
  const env = { repo, store, runner, team, captured }
  captured.env = env
  return env
}
const callTool = (captured, name, args) => mcpCall(captured.endpoint, name, args, captured.nextId++)
async function runLeader(env, prompt = '完成委派任务') {
  const leaderTask = env.store.create({ title: '领队追问闭环', prompt, workdir: env.repo, backend: 'mcpfake', agentId: 'ag_lead' })
  env.runner.enqueue(leaderTask)
  return waitForStore(env.store, leaderTask.id, (t) => t.status === 'done' || t.status === 'failed', '领队终态', 120_000)
}
/** 从回灌报告解析 [子单标识] 行：seq → childTaskId */
function parseReportChildren(report) {
  const out = []
  const re = /单号 #(\d+)）\n\[子单标识\] childTaskId=`([^`]+)`/g
  let m
  while ((m = re.exec(report))) out.push({ seq: Number(m[1]), childTaskId: m[2] })
  return out
}

// ================= 0. 提示词纯函数单测 =================
console.log('0. 提示词纯函数（buildChildFollowUpPrompt / childReportEntry / MCP 文案）：')
{
  const lead = { id: 'l', name: 'Lead', backend: 'claude', role: '领队', subordinates: ['w1'] }
  const w = { id: 'w1', name: 'W1', backend: 'codex' }
  const peer = { id: 'p', name: 'PeerCap', backend: 'claude', role: '队长', subordinates: [] }
  const team = [lead, w, peer]
  const fuPrompt = promptsMod.buildChildFollowUpPrompt('补文件B')
  check(!fuPrompt.includes('【背景') && fuPrompt.includes('补文件B') && fuPrompt.includes('仓库相对路径') && fuPrompt.includes('当前工作区'), '追问提示词：不附背景块，明确当前工作区/相对路径纪律')
  const fuShared = promptsMod.buildChildFollowUpPrompt('复核', { sharedWorkspace: true })
  check(fuShared.includes('只读协作约定') && fuShared.includes('不要修改、创建或删除文件'), '追问提示词：sharedWorkspace 重申只读红线')
  check(promptsMod.childReportEntry('W1', 'done', 1, 'body') === '### 队员 W1 的结果（done，单号 #1）\nbody', '报告条目：无 meta 时与旧格式逐字一致')
  const entry = promptsMod.childReportEntry('W1', 'done', 1, 'body', { childId: 'c1', canFollowUp: true })
  check(entry.startsWith('### 队员 W1 的结果（done，单号 #1）\n[子单标识] childTaskId=`c1`｜可追问'), '报告条目：标题行逐字保留 + 下一行子单标识（可追问）')
  const entryFail = promptsMod.childReportEntry('W1', 'done', 2, 'body', { childId: 'c1', canFollowUp: false, followUpUnavailableReason: '后端不支持续聊' })
  check(entryFail.includes('｜不可追问（后端不支持续聊）'), '报告条目：不可追问带拒因')
  const entryTurn = promptsMod.childReportEntry('W1', 'done', 3, 'body', { childId: 'c1', canFollowUp: true, followUpTurn: 2 })
  check(entryTurn.includes('｜追问第 2 轮｜可追问'), '报告条目：追问轮次标注')
  const block = promptsMod.buildMcpDelegationBlock(lead, team)
  check(block.includes('agentdeck_followup_worker') && block.includes('执行中无法中途打断补话') && !block.includes('已派出无法中途补话'), 'MCP 派发块：单向通信描述更新为追问口径')
  check(['何时派单', '多模块/多文件', '优先调用', '并行派发', '身份设定', 'agentdeck_dispatch_worker', 'agentdeck_consult_captain'].every((k) => block.includes(k)) && !block.includes('<delegate'), 'MCP 派发块：保留既有关键字且零 XML 标签')
  const fb = promptsMod.buildMcpReportFeedback('report', '')
  check(fb.includes('agentdeck_followup_worker({ childTaskId, prompt })') && fb.includes('agentdeck_dispatch_worker') && fb.includes('自动跳过'), 'MCP 回灌 normal 档：fail 引导优先追问原单、废弃改派新单')
  const fbFinal = promptsMod.buildMcpReportFeedback('report', '', { mode: 'final' })
  check(fbFinal.includes('agentdeck_followup_worker') === false || !fbFinal.split('3.').pop().includes('agentdeck_followup_worker'), 'MCP 回灌 final 档：不再引导追问')
  const framing = promptsMod.buildHostFraming({ agent: lead, team, roleKind: 'leader', workspaceKind: 'main-workspace', transport: 'mcp' })
  check(framing.includes('agentdeck_followup_worker') && framing.includes('agentdeck_dispatch_worker') && framing.includes('集成时会自动跳过合入'), 'Host Framing：追问定位边界与 fail 跳过集成说明')
}

// ================= 场景 1 + 7：写代码子单全链路追问 + 报告副本轮次版本化与 GC =================
console.log('场景 1+7：写代码子单 fail→追问→pass 全链路（池秒级检回 + 增量 stat + 副本轮次化 + GC）：')
{
  const env = makeEnv({
    workers: [{
      id: 'wf1', agentId: 'ag_w1', name: 'Coder', resumeRequiresSameCwd: true,
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
        if (prompt.includes('文件B')) {
          check(!prompt.includes('【领队调度】'), 'A1-6 领队原单追问（agentdeck_followup_worker）不向子单注入领队续聊重评锚点')
          fs.writeFileSync(path.join(workdir, 'b.txt'), 'b B 版\n'); return '追问轮已完成文件B'
        }
        return '无操作'
      }
    }],
    leaderScripts: [
      async (cap) => {
        check(cap.systemPrompt.includes('agentdeck_followup_worker'), '原生 systemPrompt（Host Framing）含追问工具定位边界')
        const list = await mcpPost(cap.endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        const names = list.json.result.tools.map((t) => t.name)
        check(names.includes('agentdeck_followup_worker'), 'tools/list 静态注册 agentdeck_followup_worker')
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Coder', prompt: '实现文件A：把 a.txt 升级' })
        check(!res.isError && !!res.payload.childTaskId, 'R1 派单受理')
        cap.childA = res.payload.childTaskId
        return '已派发文件A。'
      },
      async (cap, content) => {
        cap.report1 = content
        check(content.includes('### 队员 Coder 的结果（done，单号 #1）'), 'R1 报告标题行格式不变（整行正则兼容）')
        check(content.includes(`[子单标识] childTaskId=\`${cap.childA}\``) && content.includes('｜可追问'), 'R1 报告带可追问子单标识')
        check(!content.includes('追问第'), 'R1 非追问轮不标追问轮次')
        const ctxRes = await callTool(cap, 'agentdeck_context', {})
        const fc = ctxRes.payload.delegation?.followableChildren ?? []
        check(fc[0]?.childTaskId === cap.childA && fc[0]?.canFollowUp === true && fc[0]?.sharedWorkspace === false, 'agentdeck_context 暴露 followableChildren 且标注可追问')
        const copy1 = path.join(cap.env.repo, '.agentdeck-reports', `${cap.childA}.md`)
        check(fs.existsSync(copy1), 'R1 报告副本 <childId>.md 已落盘')
        cap.copy1Before = fs.readFileSync(copy1, 'utf8')
        const rev = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '缺文件B' })
        check(!rev.isError && rev.payload.verdict === 'fail', 'R2 审核 fail 实时落看板')
        const child = cap.env.store.get(cap.childA)
        cap.pathBefore = child.worktree.path
        cap.branchBefore = child.worktree.branch
        check(child.worktree.cleanupStatus === 'pooled', 'R2 时点子单工作树已提前归池（可秒级检回）')
        const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childA, prompt: '追问：继续完成文件B', reason: '补齐文件B' })
        check(!fu.isError && fu.payload.accepted === true && fu.payload.childTaskId === cap.childA, '追问受理并返回 childTaskId')
        check(fu.payload.reusedSamePath === true, '原路径从复用池秒级检回（reusedSamePath=true）')
        check(fu.payload.isolatedWorktree === true, '追问保持隔离 worktree 语义')
        const childAfter = cap.env.store.get(cap.childA)
        check(childAfter.workdir === cap.pathBefore && childAfter.worktree.branch === cap.branchBefore, '追问后子单仍在原路径原分支')
        return '已退回并追问队员补文件B。'
      },
      async (cap, content) => {
        cap.report2 = content
        check(content.includes(`[子单标识] childTaskId=\`${cap.childA}\``) && content.includes('追问第 2 轮'), 'R2 报告标注追问第 2 轮')
        check(content.includes('【追问增量】本轮追问新增文件改动') && content.includes('b.txt'), 'R2 报告含本轮追问增量 stat（b.txt）')
        check(content.includes('【git 改动摘录】') && content.includes('a.txt') && content.includes('b.txt'), 'R2 累计 git 小节含 A+B 全部改动')
        const kids2 = parseReportChildren(content)
        check(kids2.length === 1 && kids2[0].childTaskId === cap.childA && kids2[0].seq === 2, `R2 单号单调顺延为 #2（实际 ${kids2[0]?.seq ?? '无'}）`)
        const rev = await callTool(cap, 'agentdeck_submit_review', { seq: kids2[0]?.seq ?? 2, verdict: 'pass', note: 'A+B 齐备' })
        check(!rev.isError && rev.payload.verdict === 'pass', 'R3 审核 pass')
        return '文件A与文件B均已交付，任务完成。'
      }
    ]
  })
  const leader = await runLeader(env)
  const cap = env.captured
  check(leader.status === 'done', `场景1：领队正常完成（status=${leader.status}, error=${leader.error ?? ''}）`)
  check(env.store.list().filter((t) => t.parentTaskId === leader.id).length === 1, '场景1：追问未重复建子任务（仍只有 1 个子单）')
  const integrationBranch = leader.integration?.branch
  check(!!integrationBranch, '场景1：集成分支已产出')
  check((gitShowOrNull(env.repo, integrationBranch, 'a.txt') ?? '').includes('A 版'), '场景1：集成分支含文件A改动')
  check((gitShowOrNull(env.repo, integrationBranch, 'b.txt') ?? '').includes('B 版'), '场景1：集成分支含追问新增的文件B（线性追加）')
  check(gitRun(['branch', '--list', cap.branchBefore], env.repo) === '', '场景1：追问子单工作分支已清理')
  const copy1 = path.join(env.repo, '.agentdeck-reports', `${cap.childA}.md`)
  const copy2 = path.join(env.repo, '.agentdeck-reports', `${cap.childA}__t2.md`)
  check(fs.existsSync(copy2), '场景7：追问轮副本 <childId>__t2.md 已落盘')
  check(fs.readFileSync(copy1, 'utf8') === cap.copy1Before && cap.copy1Before.includes('已完成文件A'), '场景7：首轮副本未被追问轮覆盖（轮次版本化）')
  check(fs.readFileSync(copy2, 'utf8').includes('追问轮已完成文件B'), '场景7：追问副本承载第二轮全文')
  const events = env.store.readEvents(leader.id)
  const followupAction = events.map((e) => sharedTypes.extractProtocolAction(e)).find((a) => a?.kind === 'followup')
  check(!!followupAction && followupAction.childId === cap.childA && followupAction.to === 'Coder' && followupAction.prompt.includes('文件B') && followupAction.isolatedWorktree === true, '场景9：成功追问落盘 followup 协议动作且 extractProtocolAction 可解析')
  // 场景 7 收尾：GC 语义
  await gitMod.writeReportCopy(env.repo, 'ghosttask', '# ghost\n')
  const delGhost = gitMod.deleteReportCopies([env.repo], ['ghosttask'])
  check(delGhost.length === 1 && path.basename(delGhost[0]) === 'ghosttask.md', '场景7：deleteReportCopies 按任务 id 清理指定副本')
  const sweepKeep = await gitMod.sweepReportCopies(env.repo, (id) => id === cap.childA)
  check(sweepKeep.kept === 2 && sweepKeep.removed.length === 0, '场景7：sweep 保留在册任务的 2 份轮次副本（__t 后缀感知）')
  const delAll = gitMod.deleteReportCopies([env.repo], [cap.childA])
  check(delAll.length === 2, '场景7：deleteReportCopies 一次清掉首轮与追问轮两份副本')
  const sweepEmpty = await gitMod.sweepReportCopies(env.repo, () => true)
  check(sweepEmpty.kept === 0 && sweepEmpty.removed.length === 0, '场景7：清空后 sweep 幂等')
  await env.runner.shutdown()
}

// ================= 场景 2：只读共享工作区队员追问 =================
console.log('场景 2：只读共享工作区队员追问（零 worktree 开销 + 复用同一 sessionId）：')
{
  const env = makeEnv({
    workers: [{
      id: 'wf2', agentId: 'ag_w2', name: 'Reviewer', sharedWorkspace: true,
      onWork: async ({ prompt }) => {
        if (prompt.includes('审阅')) return '审阅完成：a.txt 结构清晰，无阻塞问题'
        if (prompt.includes('补充')) return '补充复核：确认无风险点'
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Reviewer', prompt: '审阅 a.txt 并汇报' })
        check(!res.isError && res.payload.isolatedWorktree === false, 'R1 派只读协作队员：无隔离 worktree')
        cap.childB = res.payload.childTaskId
        return '已派发审阅任务。'
      },
      async (cap) => {
        const child = cap.env.store.get(cap.childB)
        check(child.worktree === undefined, '共享工作区子单零 worktree 元数据')
        cap.sessionBefore = child.sessionId
        const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childB, prompt: '追问：补充说明 a.txt 的风险点' })
        check(!fu.isError && fu.payload.accepted === true && fu.payload.isolatedWorktree === false, '追问受理且 isolatedWorktree=false（零建树开销）')
        return '已追问审阅队员补充风险说明。'
      },
      async (cap, content) => {
        check(content.includes('追问第 2 轮') && content.includes('｜可追问'), 'R2 报告标注追问第 2 轮且可追问')
        const child = cap.env.store.get(cap.childB)
        check(child.sessionId === cap.sessionBefore, '追问复用同一 sessionId（存活会话 send，未重建）')
        const backend = cap.backend_wf2
        check(backend.calls.length === 1 && backend.sends.length === 1 && backend.sends[0].includes('补充说明'), '追问走原会话 send（未新起后端进程）')
        return '审阅与补充复核均已完成，任务收尾。'
      }
    ]
  })
  const leader = await runLeader(env)
  check(leader.status === 'done', `场景2：领队完成（status=${leader.status}）`)
  check(gitRun(['branch', '--list', 'agentdeck/*'], env.repo) === '', '场景2：只读队员未产生任何工作分支')
  await env.runner.shutdown()
}

// ================= 场景 3：同回合幂等去重 + 同单并发互斥 =================
console.log('场景 3：同回合幂等去重与同单并发互斥：')
{
  const env = makeEnv({
    workers: [{
      id: 'wf3', agentId: 'ag_w3', name: 'Tester',
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
        if (prompt.includes('单测')) return '单测通过 12/12'
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Tester', prompt: '实现文件A' })
        cap.childC = res.payload.childTaskId
        return '已派发。'
      },
      async (cap) => {
        const fu1 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childC, prompt: '追问：再跑一次单测' })
        check(!fu1.isError && fu1.payload.accepted === true, '第一条追问受理')
        const fu2 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childC, prompt: '追问：再跑一次单测' })
        check(!fu2.isError && fu2.payload.deduplicated === true && fu2.payload.childTaskId === cap.childC, '同回合相同追问幂等去重（deduplicated=true，未重复建轮）')
        const fu3 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childC, prompt: '追问：换个角度做代码走查' })
        check(fu3.isError && /另一条追问|并发互斥/.test(fu3.payload.error ?? ''), '同回合同单不同追问被并发互斥拒绝（isError + 可行动拒因）')
        return '追问已合并提交。'
      },
      async (cap, content) => {
        check(content.includes('追问第 2 轮'), '追问轮报告正常回灌')
        return '单测结果已确认，任务完成。'
      }
    ]
  })
  const leader = await runLeader(env)
  check(leader.status === 'done', `场景3：领队完成（status=${leader.status}）`)
  await env.runner.shutdown()
}

// ================= 场景 4：不支持续聊的后端 =================
console.log('场景 4：不支持续聊后端（回灌标注不可追问 + 同步可行动拒因）：')
{
  const env = makeEnv({
    workers: [{
      id: 'wfdsh', agentId: 'ag_w4', name: 'NoResume', supportsResume: false,
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'NoResume', prompt: '实现文件A' })
        cap.childD = res.payload.childTaskId
        return '已派发。'
      },
      async (cap, content) => {
        check(content.includes('｜不可追问（') && content.includes('不支持续聊'), '回灌报告标注不可追问并附原因')
        const ctxRes = await callTool(cap, 'agentdeck_context', {})
        const report = (ctxRes.payload.activeReports ?? [])[0]
        check(report?.canFollowUp === false && (report?.followUpUnavailableReason ?? '').includes('不支持续聊'), 'agentdeck_context 暴露 canFollowUp=false 与拒因')
        const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childD, prompt: '追问：补一轮' })
        check(fu.isError && (fu.payload.error ?? '').includes('不支持续聊'), '追问同步返回可行动拒因（后端不支持续聊）')
        check(Array.isArray(fu.payload.followableChildren) && fu.payload.followableChildren[0]?.canFollowUp === false, '拒因附 followableChildren 供当场纠偏')
        return '该单无法追问，直接收尾总结。'
      }
    ]
  })
  const leader = await runLeader(env)
  check(leader.status === 'done', `场景4：领队完成（status=${leader.status}）`)
  await env.runner.shutdown()
}

// ================= 场景 5：原路径被他单占用时的两类后端分流 =================
async function scenario5(variant) {
  const sameCwd = variant === 'a'
  console.log(`场景 5${variant}：原路径被同轮新派单占用（resumeRequiresSameCwd=${sameCwd}）：`)
  const env = makeEnv({
    workers: [{
      id: `wf5${variant}`, agentId: `ag_w5${variant}`, name: 'Worker5', resumeRequiresSameCwd: sameCwd,
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
        if (prompt.includes('文件B')) { fs.writeFileSync(path.join(workdir, 'b.txt'), 'b B 版\n'); return '追问轮已完成文件B' }
        if (prompt.includes('文件C')) { fs.writeFileSync(path.join(workdir, 'c.txt'), 'c C 版\n'); return '已完成文件C' }
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Worker5', prompt: '实现文件A' })
        cap.child1 = res.payload.childTaskId
        return '已派发文件A。'
      },
      async (cap) => {
        const child1 = cap.env.store.get(cap.child1)
        cap.path1 = child1.worktree.path
        cap.branch1 = child1.worktree.branch
        // 同轮新派单复用归池树（原路径被占走）
        const res2 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Worker5', prompt: '实现文件C' })
        check(!res2.isError && !!res2.payload.childTaskId, '同轮新派文件C单受理')
        cap.child2 = res2.payload.childTaskId
        const child2 = cap.env.store.get(cap.child2)
        check(child2.worktree?.path === cap.path1, '新派单复用原路径工作树（原路径被占走）')
        const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child1, prompt: '追问：继续完成文件B' })
        if (sameCwd) {
          check(fu.isError && (fu.payload.error ?? '').includes('被同轮其他派单占用'), '5a：cwd 强绑定后端被诚实拒单（不换目录假恢复）')
          check(Array.isArray(fu.payload.followableChildren) && fu.payload.followableChildren.some((c) => c.childTaskId === cap.child1), '5a：拒因附 followableChildren')
          const child1After = cap.env.store.get(cap.child1)
          check(child1After.workdir === cap.path1 && child1After.worktree.branch === cap.branch1, '5a：拒绝后子单归属与元数据未被破坏')
          return '文件B追问被拒，本回合先处理文件C。'
        }
        check(!fu.isError && fu.payload.accepted === true, '5b：非 cwd 强绑定后端自动另开备用工作树成功追问')
        check(fu.payload.reusedSamePath === undefined || fu.payload.reusedSamePath === false, '5b：备用树路径（非原路径复用）')
        const child1After = cap.env.store.get(cap.child1)
        check(child1After.workdir !== cap.path1 && child1After.worktree.branch === cap.branch1, '5b：子单切到备用工作树且仍在原分支')
        return '文件B追问已在备用工作树受理，文件C同轮并行。'
      },
      async (cap, content) => {
        const kids = parseReportChildren(content)
        for (const { seq, childTaskId } of kids) {
          const child = cap.env.store.get(childTaskId)
          const verdict = child.worktree?.branch === cap.branch1 ? 'pass' : 'pass'
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq, verdict, note: '验收通过' })
          check(!rev.isError, `审核单 #${seq} pass`)
        }
        return sameCwd ? '文件C已验收，任务收尾。' : '文件B与文件C均已验收，任务收尾。'
      }
    ]
  })
  const leader = await runLeader(env)
  const cap = env.captured
  check(leader.status === 'done', `场景5${variant}：领队完成（status=${leader.status}）`)
  const integrationBranch = leader.integration?.branch
  check(!!integrationBranch, `场景5${variant}：集成分支已产出`)
  check((gitShowOrNull(env.repo, integrationBranch, 'a.txt') ?? '').includes('A 版'), `场景5${variant}：集成含文件A（子单1 首轮交付）`)
  check((gitShowOrNull(env.repo, integrationBranch, 'c.txt') ?? '').includes('C 版'), `场景5${variant}：集成含文件C（占用路径的新派单）`)
  if (!sameCwd) {
    check((gitShowOrNull(env.repo, integrationBranch, 'b.txt') ?? '').includes('B 版'), '场景5b：备用工作树的追问成果照常合入集成')
  }
  await env.runner.shutdown()
}
await scenario5('a')
await scenario5('b')

// ================= 场景 6：fail 废弃单不入集成（无冲突替代） =================
console.log('场景 6：fail 废弃单不入集成（pass 替代单零冲突合入）：')
{
  const env = makeEnv({
    workers: [
      {
        id: 'wf6x', agentId: 'ag_w6x', name: 'CoderX',
        onWork: async ({ prompt, workdir }) => {
          if (prompt.includes('版本X')) { fs.writeFileSync(path.join(workdir, 'shared.txt'), 'shared X 版\n'); return '已实现版本X' }
          return 'ok'
        }
      },
      {
        id: 'wf6y', agentId: 'ag_w6y', name: 'CoderY',
        onWork: async ({ prompt, workdir }) => {
          if (prompt.includes('版本Y')) { fs.writeFileSync(path.join(workdir, 'shared.txt'), 'shared Y 版\n'); return '已实现版本Y' }
          return 'ok'
        }
      }
    ],
    leaderScripts: [
      async (cap) => {
        const r1 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'CoderX', prompt: '实现 shared.txt 版本X' })
        const r2 = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'CoderY', prompt: '实现 shared.txt 版本Y' })
        cap.childX = r1.payload.childTaskId
        cap.childY = r2.payload.childTaskId
        return '并行派发两个替代实现。'
      },
      async (cap, content) => {
        const kids = parseReportChildren(content)
        check(kids.length === 2, '两单报告齐备（带子单标识）')
        for (const { seq, childTaskId } of kids) {
          const child = cap.env.store.get(childTaskId)
          const verdict = childTaskId === cap.childX ? 'fail' : 'pass'
          const rev = await callTool(cap, 'agentdeck_submit_review', { seq, verdict, note: childTaskId === cap.childX ? '实现不合格，废弃' : '实现合格' })
          check(!rev.isError && rev.payload.verdict === verdict, `单 #${seq} 审核 ${verdict}`)
        }
        return '版本X废弃不追问，版本Y验收通过，任务收尾。'
      }
    ]
  })
  const leader = await runLeader(env)
  const cap = env.captured
  check(leader.status === 'done', `场景6：领队完成（status=${leader.status}）`)
  const integrationBranch = leader.integration?.branch
  check(!!integrationBranch, '场景6：集成分支已产出')
  const shared = gitShowOrNull(env.repo, integrationBranch, 'shared.txt') ?? ''
  check(shared.includes('Y 版') && !shared.includes('X 版'), '场景6：集成分支仅含 pass 替代单内容（零冲突）')
  check(leader.integration?.note?.includes('1 个 fail 废弃单未合入'), '场景6：集成说明注明 fail 废弃单未合入')
  const events = env.store.readEvents(leader.id)
  const skippedNote = events.some((e) => e.kind === 'status' && (e.text ?? '').includes('审核为 fail（废弃单）不并入集成分支'))
  check(skippedNote, '场景6：时间线留痕废弃单跳过合入（工作分支保留待查）')
  const xBranch = env.store.get(cap.childX)?.worktree?.branch
  check(!!xBranch && gitRun(['branch', '--list', xBranch], env.repo) !== '', '场景6：fail 废弃单工作分支保留待查')
  const yBranch = env.store.get(cap.childY)?.worktree?.branch
  check(!!yBranch && gitRun(['branch', '--list', yBranch], env.repo) === '', '场景6：pass 单工作分支已清理')
  await env.runner.shutdown()
}

// ================= 场景 8：WorkerReviewStore 追问翻盘口径 =================
console.log('场景 8：WorkerReviewStore 同 childTaskId 追问翻盘（total 保持 1）：')
{
  const dir = tempDir('fu-reviews-')
  const store = new WorkerReviewStore(dir)
  store.record({ leaderId: 'ag_lead', workerId: 'ag_w1', workerName: 'Coder', childTaskId: 'child_1', childTitle: '实现A', verdict: 'fail', note: '缺文件B' })
  const afterFail = store.summarizeWorker('ag_w1')
  check(afterFail.total === 1 && afterFail.failed === 1 && afterFail.passed === 0, '追问前：fail 计入（total=1 failed=1）')
  store.record({ leaderId: 'ag_lead', workerId: 'ag_w1', workerName: 'Coder', childTaskId: 'child_1', childTitle: '实现A', verdict: 'pass', note: '追问修好翻盘' })
  const afterPass = store.summarizeWorker('ag_w1')
  check(afterPass.total === 1 && afterPass.passed === 1 && afterPass.failed === 0, '追问翻盘后：total 保持 1、passed=1、failed=0')
  const recent = store.listRecent('ag_w1')
  check(recent.length === 1 && recent[0].verdict === 'pass' && recent[0].note === '追问修好翻盘', '翻盘记录就地替换为最终裁决')
}

// ================= 场景 9：预算闸 =================
console.log('场景 9：委派轮数耗尽时追问被拒：')
{
  const env = makeEnv({
    delegateMaxRounds: 1,
    workers: [{
      id: 'wf9', agentId: 'ag_w9', name: 'Worker9',
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Worker9', prompt: '实现文件A' })
        cap.childE = res.payload.childTaskId
        return '已派发。'
      },
      async (cap) => {
        const ctxRes = await callTool(cap, 'agentdeck_context', {})
        check(ctxRes.payload.delegation?.remainingRounds === 0, '回灌回合 context 显示剩余轮数 0')
        const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.childE, prompt: '追问：再改一次' })
        check(fu.isError && /预算|收尾/.test(fu.payload.error ?? ''), '预算耗尽时追问被拒（isError + 可行动拒因）')
        return '预算已尽，直接总结收尾。'
      }
    ]
  })
  const leader = await runLeader(env)
  check(leader.status === 'done', `场景9：领队完成（status=${leader.status}）`)
  const child = env.store.get(env.captured.childE)
  check((child.result ?? '').includes('已完成文件A') && !(child.result ?? '').includes('再改一次'), '被拒追问未触达子单会话')
  await env.runner.shutdown()
}

// ================= 场景 10（P1-B）：全 fail 子单集成说明 =================
console.log('场景 10（P1-B）：全部有改动子单均审核 fail 时 integrationNote 准确提示：')
{
  const env = makeEnv({
    workers: [{
      id: 'wf10', agentId: 'ag_w10', name: 'CoderFailOnly',
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('实现方案')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a fail 版\n'); return '已实现方案' }
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'CoderFailOnly', prompt: '实现方案' })
        cap.childF = res.payload.childTaskId
        return '已派发。'
      },
      async (cap) => {
        const rev = await callTool(cap, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '不符合要求，整体废弃' })
        check(!rev.isError && rev.payload.verdict === 'fail', '全 fail 单审核退回落看板')
        return '全部子任务未通过审核，本轮不合入，结束收尾。'
      }
    ]
  })
  const leader = await runLeader(env)
  check(leader.status === 'done', `场景10：领队完成（status=${leader.status}）`)
  const note = leader.integration?.note ?? ''
  check(note.includes('1 个子任务审核退回（fail）均未合入集成分支（工作分支保留待查）'), `场景10：integrationNote 明确说明 fail 子任务未合入（实际：${note}）`)
  check(!note.includes('子任务无独立分支改动'), '场景10：integrationNote 不再误写「子任务无独立分支改动」')
  const failBranch = env.store.get(env.captured.childF)?.worktree?.branch
  check(!!failBranch && gitRun(['branch', '--list', failBranch], env.repo) !== '', '场景10：fail 子单工作分支保留待查')
  await env.runner.shutdown()
}

// ================= 场景 11（P2-C）：追问 pending 超窗后异步失败回灌 + 窗内同步失败不二次回灌 =================
console.log('场景 11（P2-C）：追问快答超窗后异步失败回灌（不静默丢失）与窗内同步失败消费（不重复回灌）：')
{
  // 11a：超窗 pending 后异步失败 → 回合末由 feedbackRejections() 自动回灌给领队
  try {
    const env = makeEnv({
      workers: [{
        id: 'wf11a', agentId: 'ag_w11a', name: 'SlowFailWorker',
        onWork: async ({ prompt, workdir }) => {
          if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
          return 'ok'
        }
      }],
      leaderScripts: [
        async (cap) => {
          const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'SlowFailWorker', prompt: '实现文件A' })
          check(!res.isError && !!res.payload.childTaskId, '11a：R1 派单受理并拿到 childTaskId')
          cap.child11a = res.payload.childTaskId
          return '已派发文件A。'
        },
        async (cap) => {
          const realFollowUp = cap.env.runner.followUp.bind(cap.env.runner)
          cap.env.runner.followUp = async (id, content, opts) => {
            if (id === cap.child11a) {
              await wait(350)
              return { ok: false, error: '模拟重开后追问启动失败' }
            }
            return realFollowUp(id, content, opts)
          }
          setDispatchAckWindowForTest(120)
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child11a, prompt: '追问：补写单测' })
          setDispatchAckWindowForTest(8_000)
          check(!fu.isError && fu.payload.accepted === true && fu.payload.pending === true, '11a：慢追问超窗先返回 pending=true')
          return '追问已受理，等待结果。'
        },
        async (cap, content) => {
          cap.rejectFeedback = content ?? ''
          return '收到追问失败回灌，直接总结收尾。'
        }
      ]
    })
    const leader = await runLeader(env)
    check(leader.status === 'done', `11a：领队完成（status=${leader.status}）`)
    const fb = env.captured.rejectFeedback ?? ''
    check(fb.includes(`追问子单 ${env.captured.child11a}（SlowFailWorker）未执行`) && fb.includes('模拟重开后追问启动失败'), '11a：超窗后异步失败的追问拒单在回合末自动回灌给领队（不静默丢单）')
    await env.runner.shutdown()
  } finally {
    setDispatchAckWindowForTest(8_000)
  }

  // 11b：快答窗口内同步失败 → 立即消费拒单，回合末不再二次回灌
  {
    const extraTurns = []
    const env = makeEnv({
      workers: [{
        id: 'wf11b', agentId: 'ag_w11b', name: 'FastFailWorker',
        onWork: async ({ prompt, workdir }) => {
          if (prompt.includes('文件A')) { fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n'); return '已完成文件A' }
          return 'ok'
        }
      }],
      leaderScripts: [
        async (cap) => {
          const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'FastFailWorker', prompt: '实现文件A' })
          cap.child11b = res.payload.childTaskId
          return '已派发文件A。'
        },
        async (cap) => {
          const realFollowUp = cap.env.runner.followUp.bind(cap.env.runner)
          cap.env.runner.followUp = async (id, content, opts) => {
            if (id === cap.child11b) return { ok: false, error: '同步窗口内追问启动失败' }
            return realFollowUp(id, content, opts)
          }
          const fu = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child11b, prompt: '追问：快速失败路径' })
          check(fu.isError && (fu.payload.error ?? '').includes('同步窗口内追问启动失败'), '11b：快答窗口内同步失败直接返回 isError')
          return '同步得知追问失败，直接收尾。'
        },
        async (_cap, content) => {
          extraTurns.push(content ?? '')
          return '不应触发此回合。'
        }
      ]
    })
    const leader = await runLeader(env)
    check(leader.status === 'done', `11b：领队完成（status=${leader.status}）`)
    check(extraTurns.length === 0, `11b：同步已报错的追问拒单已被立即消费，未在回合末二次回灌（实触发 ${extraTurns.length} 次）`)
    await env.runner.shutdown()
  }
}

// ================= 场景 12（P2-D）：releaseFollowUpReservation 不误清已提交锁 =================
console.log('场景 12（P2-D）：DelegateLedger.releaseFollowUpReservation 不误清已提交追问的互斥锁：')
{
  const ledger = new DelegateLedger({
    taskOf: () => undefined,
    updateIf: () => undefined,
    claimOf: () => ({ runId: 'run_12' }),
    note() {},
    cancelTask() {},
    pushTask() {},
    spawnDelegateChild: async () => null,
    listChildTasks: () => []
  })
  const r1 = ledger.tryReserveFollowUp('t12', 'c12', '首条占位')
  check(r1.status === 'reserved', '未提交占位成功')
  ledger.releaseFollowUpReservation('t12', 'c12', r1.key)
  const r2 = ledger.tryReserveFollowUp('t12', 'c12', '正式追问')
  check(r2.status === 'reserved', '释放未提交占位后，同子单可重新预约')
  ledger.recordExternalFollowUp('t12', { to: 'Coder', prompt: '正式追问', followUpChildId: 'c12' }, 'c12', r2.key)
  // 异常重复调用或错键调用 releaseFollowUpReservation：绝不能误清已提交的 spawned 与 followUpChildIds 锁
  ledger.releaseFollowUpReservation('t12', 'c12', r2.key)
  ledger.releaseFollowUpReservation('t12', 'c12', 'followup:c12\n不存在的键')
  check(ledger.tryReserveFollowUp('t12', 'c12', '并发第二条').status === 'conflict', '已提交后误调 releaseFollowUpReservation 不清互斥锁（同单新追问仍 conflict）')
  check(ledger.tryReserveFollowUp('t12', 'c12', '正式追问').status === 'deduplicated', '已提交后误调 releaseFollowUpReservation 不删已提交占位（同指令仍 deduplicated）')
  const taken = await ledger.takeEarlySpawns('t12', 'run_12')
  check(taken.entries.length === 1 && taken.entries[0].childId === 'c12', '收编仍完整取得已提交追问')
  check(ledger.tryReserveFollowUp('t12', 'c12', '下回合追问').status === 'reserved', '收编清零互斥锁后，下回合允许再追问同一子单')
}

// ================= 场景 13（P1-A）：追问启动后领队运行失效 → 先 cancel 子单再归池工作树 =================
console.log('场景 13（P1-A）：追问启动后领队失效先 cancel 刚启动的子单再归池回滚工作树：')
{
  let releaseWorker = () => {}
  const env = makeEnv({
    workers: [{
      id: 'wf13', agentId: 'ag_w13', name: 'Coder13',
      onWork: async ({ prompt, workdir, resumeSessionId }) => {
        if (!resumeSessionId && prompt.includes('文件A')) {
          fs.writeFileSync(path.join(workdir, 'a.txt'), 'a A 版\n')
          return '已完成文件A'
        }
        // 追问轮挂起，验证必须先被 cancel 停掉再归池
        await new Promise((r) => { releaseWorker = r })
        return 'late'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Coder13', prompt: '实现文件A' })
        cap.child13 = res.payload.childTaskId
        return '已派发文件A。'
      },
      async (cap) => {
        const child = cap.env.store.get(cap.child13)
        cap.path13 = child.worktree.path
        cap.branch13 = child.worktree.branch
        const cancelCalls = []
        cap.cancelCalls = cancelCalls
        const realCancel = cap.env.runner.cancel.bind(cap.env.runner)
        cap.env.runner.cancel = async (id, note) => {
          cancelCalls.push(id)
          return realCancel(id, note)
        }
        const realFollowUp = cap.env.runner.followUp.bind(cap.env.runner)
        cap.env.runner.followUp = async (id, content, opts) => {
          const res = await realFollowUp(id, content, opts)
          if (id === cap.child13 && res.ok) {
            // 模拟 followUp 返回 ok 后领队运行已失效
            await realCancel(cap.leaderId)
          }
          return res
        }
        cap.fuRes = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.child13, prompt: '追问：补文件B' })
        return '已失效。'
      }
    ]
  })
  const leaderTask = env.store.create({ title: '领队失效回滚测试', prompt: '完成委派任务', workdir: env.repo, backend: 'mcpfake', agentId: 'ag_lead' })
  env.captured.leaderId = leaderTask.id
  env.runner.enqueue(leaderTask)
  const leader = await waitForStore(env.store, leaderTask.id, (t) => t.status === 'done' || t.status === 'failed' || t.status === 'cancelled', '场景13领队终态', 60_000)
  // 等 mcpCall 与归池回滚收口
  const fuWaitDeadline = Date.now() + 10_000
  while (!env.captured.fuRes && Date.now() < fuWaitDeadline) await wait(50)
  releaseWorker()
  check(leader.status === 'cancelled', `场景13：领队已取消（status=${leader.status}）`)
  check(env.captured.fuRes?.isError === true && (env.captured.fuRes?.payload?.error ?? '').includes('当前运行已失效'), '场景13：追问检测到领队失效返回错误')
  check((env.captured.cancelCalls ?? []).includes(env.captured.child13), '场景13：回滚前显式 cancel 刚启动的子单')
  check(env.store.get(env.captured.child13)?.status === 'cancelled', `场景13：子单已停掉（status=${env.store.get(env.captured.child13)?.status}）`)
  const metaFile13 = path.join(env.repo, '.agentdeck-worktrees', '.metadata', `${path.basename(env.captured.path13)}.json`)
  const meta13 = fs.existsSync(metaFile13) ? JSON.parse(fs.readFileSync(metaFile13, 'utf8')) : null
  check(meta13?.cleanupStatus === 'pooled', `场景13：停掉子单后重开的工作树已归池回滚（cleanupStatus=${meta13?.cleanupStatus}）`)
  check(gitRun(['branch', '--list', env.captured.branch13], env.repo) !== '', '场景13：子单工作分支保留不被删除')
  await env.runner.shutdown()
}

// ================= 场景 14（合并回归）：三轮连续追问单号单调不撞号 + __t2/__t3 副本 + fail 返工未复审仍清旧 fail 合入 =================
console.log('场景 14（合并回归）：三轮追问单号 #1→#2→#3 严格单调 + 轮次副本 __t2/__t3 + 追问清旧 fail 结论：')
{
  const env = makeEnv({
    workers: [{
      id: 'wf14', agentId: 'ag_w14', name: 'Coder14',
      onWork: async ({ prompt, workdir }) => {
        if (prompt.includes('阶段一')) { fs.writeFileSync(path.join(workdir, 'p1.txt'), 'p1\n'); return '阶段一完成' }
        if (prompt.includes('阶段二')) { fs.writeFileSync(path.join(workdir, 'p2.txt'), 'p2\n'); return '阶段二完成' }
        if (prompt.includes('阶段三')) { fs.writeFileSync(path.join(workdir, 'p3.txt'), 'p3\n'); return '阶段三完成' }
        return 'ok'
      }
    }],
    leaderScripts: [
      async (cap) => {
        const res = await callTool(cap, 'agentdeck_dispatch_worker', { to: 'Coder14', prompt: '执行阶段一' })
        cap.c14 = res.payload.childTaskId
        return '已派阶段一。'
      },
      async (cap, content) => {
        const k1 = parseReportChildren(content)
        check(k1.length === 1 && k1[0].seq === 1, `场景14 R1 单号为 #1（实际 ${k1[0]?.seq}）`)
        const rev1 = await callTool(cap, 'agentdeck_submit_review', { seq: k1[0].seq, verdict: 'fail', note: '需补阶段二' })
        check(!rev1.isError && rev1.payload.verdict === 'fail', '场景14 R1 审核 fail')
        const fu2 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c14, prompt: '补做阶段二' })
        check(!fu2.isError && fu2.payload.accepted === true, '场景14 第 2 轮追问受理')
        return '追问补阶段二。'
      },
      async (cap, content) => {
        const k2 = parseReportChildren(content)
        check(k2.length === 1 && k2[0].seq === 2, `场景14 R2 单号顺延为 #2（实际 ${k2[0]?.seq}）`)
        const rev2 = await callTool(cap, 'agentdeck_submit_review', { seq: k2[0].seq, verdict: 'fail', note: '再补阶段三' })
        check(!rev2.isError && rev2.payload.verdict === 'fail', '场景14 R2 审核 fail')
        const fu3 = await callTool(cap, 'agentdeck_followup_worker', { childTaskId: cap.c14, prompt: '补做阶段三' })
        check(!fu3.isError && fu3.payload.accepted === true, '场景14 第 3 轮追问受理')
        return '追问补阶段三。'
      },
      async (cap, content) => {
        const k3 = parseReportChildren(content)
        // 若用 reportedChildren.size（去重 Map.size===1），第 3 轮会撞回 #2；单调计数器必须产出 #3
        check(k3.length === 1 && k3[0].seq === 3, `场景14 R3 单号继续单调为 #3 不撞号（实际 ${k3[0]?.seq}）`)
        check(content.includes('追问第 3 轮'), '场景14 R3 标注追问第 3 轮')
        // 故意不显式再调 submit_review：验证追问收编已清除 R2 的旧 fail 结论，不再把返工成果误跳过集成
        return '三阶段齐备，结束交付。'
      }
    ]
  })
  const leader = await runLeader(env)
  const cap = env.captured
  check(leader.status === 'done', `场景14：领队正常完成（status=${leader.status}, error=${leader.error ?? ''}）`)
  const ib14 = leader.integration?.branch
  check(!!ib14, '场景14：旧 fail 已随追问清除，集成分支成功合入（未误跳过）')
  check((gitShowOrNull(env.repo, ib14, 'p1.txt') ?? '').includes('p1'), '场景14：集成分支含 p1.txt')
  check((gitShowOrNull(env.repo, ib14, 'p2.txt') ?? '').includes('p2'), '场景14：集成分支含 p2.txt')
  check((gitShowOrNull(env.repo, ib14, 'p3.txt') ?? '').includes('p3'), '场景14：集成分支含 p3.txt（allChildren 去重未重复合入报错）')
  const r1 = path.join(env.repo, '.agentdeck-reports', `${cap.c14}.md`)
  const r2 = path.join(env.repo, '.agentdeck-reports', `${cap.c14}__t2.md`)
  const r3 = path.join(env.repo, '.agentdeck-reports', `${cap.c14}__t3.md`)
  check(fs.existsSync(r1) && fs.readFileSync(r1, 'utf8').includes('阶段一完成'), '场景14：首轮副本保留阶段一全文')
  check(fs.existsSync(r2) && fs.readFileSync(r2, 'utf8').includes('阶段二完成'), '场景14：__t2.md 保留阶段二全文')
  check(fs.existsSync(r3) && fs.readFileSync(r3, 'utf8').includes('阶段三完成'), '场景14：__t3.md 保留阶段三全文')
  await env.runner.shutdown()
}

for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })

if (failures > 0) {
  console.log(`\n❌ DELEGATE FOLLOWUP SMOKE FAILED（${failures} 项）`)
  process.exit(1)
}
console.log('\n✅ DELEGATE FOLLOWUP SMOKE PASSED')

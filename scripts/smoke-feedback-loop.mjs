// Batch 3 统一回灌管线全链路闭环回归（纯本地、零外部模型 API）：
// 覆盖 docs/plan/unified-feedback-pipeline.md §5 全部闭环场景：
// 1. 跨通道连续闭环（先调查 → 再咨询 → 再派单 → 再脑内会议 → 跨会议回合 submit_review(fail) + 再派单 → pass）
//    零孤儿单、单写 roundsUsed 不互相覆盖、全通道 reportId 同 Run 持续可读 + Solo 跨通道（consult → council → consult）；
// 2. 混合 fail + pass 审核跨咨询回合同步（autoMergeToBase 即时合入跳过 fail、合入 pass、拒绝已合入翻盘为 fail）；
// 3. ask_user 受理期双向互斥（已有在途协作拒 ask_user；已 ask_user 拒 dispatch/investigate/consult/council/handoff）；
// 4. sendTurn 断链单次安全自动恢复（无副作用断链走 startIsolatedTurn 同 Run 保留 RunFeedbackState、不重发边界事件、
//    不误重跑 followUp 原始追问；有工具/输出副作用时禁止重试；单次恢复再败不死循环）；
// 5. 跨 Run 隔离 + 迟到调查补送去重（Run 1 触顶 pending → Run 2 显式导入 inv_1 且隔绝 Run 1 报告 → Run 3 零重复补送）；
// 6. 预算压测（feedbackTurns 全局保险上限防死循环 + 15 条超长报告自动拆批且每批严格 ≤8k 正文 / ≤12k 总注入）；
// 7. 取消防复活（取消父任务联动中止 2 轮脑内会议禁启 R2 + 删单防复活）与异常退出兜底 Git 集成收尾。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-feedback-loop')
fs.mkdirSync(bundleDir, { recursive: true })

const electronStubPlugin = {
  name: 'electron-stub',
  setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'electron-stub' }))
    b.onLoad({ filter: /.*/, namespace: 'electron-stub' }, () => ({
      contents: 'module.exports = { app: { getPath: () => process.cwd() } }',
      loader: 'js'
    }))
  }
}

const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    plugins: [electronStubPlugin],
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const [
  { TaskStore },
  { TaskService },
  { TaskRunner },
  consultMod,
  councilMod,
  budgetMod,
  fbStoreMod,
  sharedTypes
] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/task-service.ts', 'task-service.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/consult-service.ts', 'consult-service.cjs'),
  bundle('src/main/inner-council.ts', 'inner-council.cjs'),
  bundle('src/main/execution/feedback-budget.ts', 'feedback-budget.cjs'),
  bundle('src/main/execution/feedback-store.ts', 'feedback-store.cjs'),
  bundle('src/shared/types.ts', 'shared-types.cjs')
])

let failures = 0
const check = (cond, label, detail) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}${!cond && detail ? ` — ${detail}` : ''}`)
  if (!cond) failures++
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForStatus(store, taskId, statuses, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(25)
  }
  throw new Error(`timeout waiting for ${taskId}, status=${store.get(taskId)?.status}, error=${store.get(taskId)?.error}`)
}

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n')
  fs.writeFileSync(path.join(repoDir, 'feature.ts'), 'export const VERSION = "v0"\n')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir })
}

function makeConsultService({ dataDir, store, taskService, runner, team }) {
  const consultStore = new consultMod.ConsultStore(dataDir)
  return new consultMod.ConsultService({
    store: consultStore,
    taskStore: store,
    getAgents: () => team,
    createConsultTask: (input) => taskService.createTask({ ...input, suppressIssue: true }, 'meeting'),
    enqueueTask: (t) => runner.enqueue(t),
    followUpTask: (id, msg, o) => runner.followUp(id, msg, o),
    cancelTask: (id) => runner.cancel(id),
    hasPendingRetry: (id) => runner.hasPendingRetry(id),
    supportsResume: () => true,
    hasUiClient: () => false,
    persistReportCopy: (input) => runner.persistFeedbackCopy({
      sourceTaskId: input.sourceTaskId,
      workdir: input.workdir,
      turnSuffix: fbStoreMod.formatReportTurnSuffix(input.round),
      markdown: fbStoreMod.buildFeedbackCopyMarkdown({
        kind: 'consult',
        sourceTaskId: input.sourceTaskId,
        title: input.title,
        worker: input.worker,
        status: input.status,
        runId: input.runId,
        groupId: input.consultId,
        round: input.round,
        finishedAt: input.finishedAt,
        body: input.body
      })
    }),
    pollIntervalMs: 15
  })
}

function makeCouncilService({ dataDir, store, runner, team, backends }) {
  const councilStore = new councilMod.InnerCouncilStore(dataDir)
  return new councilMod.InnerCouncilService({
    store: councilStore,
    taskStore: store,
    getAgents: () => team,
    listBackends: () => backends,
    createCouncilMemberTask: (input) => store.create(input),
    enqueueTask: (t) => runner.enqueue(t),
    followUpTask: (id, msg, o) => runner.followUp(id, msg, o),
    cancelTask: (id) => runner.cancel(id),
    hasPendingRetry: (id) => runner.hasPendingRetry(id),
    supportsResume: () => true,
    persistReportCopy: (input) => runner.persistFeedbackCopy({
      sourceTaskId: input.sourceTaskId,
      workdir: input.workdir,
      turnSuffix: fbStoreMod.formatReportTurnSuffix(input.round),
      markdown: fbStoreMod.buildFeedbackCopyMarkdown({
        kind: 'council',
        sourceTaskId: input.sourceTaskId,
        title: input.title,
        worker: input.worker,
        status: input.status,
        runId: input.runId,
        groupId: input.councilId,
        round: input.round,
        finishedAt: input.finishedAt,
        body: input.body
      })
    }),
    pollIntervalMs: 15
  })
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
  const res = await mcpPost(endpoint, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  const rawText = res.json?.result?.content?.[0]?.text
  return {
    httpStatus: res.status,
    isError: res.json?.result?.isError === true,
    payload: rawText ? JSON.parse(rawText) : res.json
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-fb-loop-'))

try {
  // =========================================================================
  // 场景 1：跨通道连续闭环（先调查 → 再咨询 → 再派单 → 再脑内会议 → 跨会议 fail + 再派单 → pass）
  //        + 单写 roundsUsed（调查 + 派单不互相覆盖）+ Solo 跨通道（consult → council → consult）
  // =========================================================================
  console.log('1. 跨通道连续闭环（investigate → consult → delegate → council → fail+re-delegate → pass）与单写 roundsUsed：')
  {
    const dataDir = path.join(tmpDir, 's1-data')
    const repoDir = path.join(tmpDir, 's1-repo')
    fs.mkdirSync(dataDir, { recursive: true })
    initGitRepo(repoDir)

    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'N基米', backend: 'mock', role: '领队', canDelegate: true, subordinates: ['worker'], consultants: ['astra'] },
      { id: 'worker', name: 'DeepSeek', backend: 'mock', role: '队员' },
      { id: 'astra', name: 'Astra大人', backend: 'mock', role: '领队', isCaptain: true, canDelegate: true, subordinates: [] },
      { id: 'solo', name: '独行侠', backend: 'mock', role: '独立工程师', subordinates: [], consultants: ['astra'] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock', getAgent: (id) => team.find((a) => a.id === id) })

    const obs = {
      leaderSteps: [],
      readInvOk: false,
      readCnsOk: false,
      readDlg1Ok: false,
      readCclOk: false,
      failReviewOk: false,
      passReviewOk: false,
      soloSteps: []
    }

    const mockBackend = {
      id: 'mock',
      label: 'MockLoop',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ prompt, workdir, events, turn, mcpEndpoint }) {
        // 调查子任务
        if (prompt.includes('只读调查') || prompt.includes('检查仓库现状')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'INV_FINDING: 当前 feature.ts 为 v0' }, turn)
            events.onTurnEnd({ ok: true, response: 'INV_FINDING: 当前 feature.ts 为 v0' }, turn)
          })
          return { sessionId: `inv_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // 咨询子任务
        if (prompt.includes('确认架构方案') || prompt.includes('SOLO_CONSULT_R1')) {
          const reply = prompt.includes('SOLO_CONSULT_R1') ? 'SOLO_ASTRA_R1: 建议先开脑内会议' : 'ASTRA_ADVICE: 请先出 v1 再评估'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, turn)
            events.onTurnEnd({ ok: true, response: reply }, turn)
          })
          return {
            sessionId: `cns_${Math.random().toString(36).slice(2, 6)}`,
            turnScoped: true,
            async send(_content, nextTurn) {
              const r2 = 'SOLO_ASTRA_R2: 会后最终确认通过'
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: r2 }, nextTurn)
                events.onTurnEnd({ ok: true, response: r2 }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
        // 脑内会议成员
        if (prompt.includes('审查 #1 改动') || prompt.includes('Solo 方案评审')) {
          const text = prompt.includes('审查 #1 改动') ? 'COUNCIL_REDTEAM: v1 缺少校验，建议退回重做 v2' : 'SOLO_COUNCIL_OK: 方案可行，回咨询确认细节'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
            events.onTurnEnd({ ok: true, response: text }, turn)
          })
          return { sessionId: `ccl_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // 委派执行队员
        if (prompt.includes('实现 feature v1')) {
          fs.writeFileSync(path.join(workdir, 'feature.ts'), 'export const VERSION = "v1-broken"\n')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'WORKER_V1_DONE' }, turn)
            events.onTurnEnd({ ok: true, response: 'WORKER_V1_DONE' }, turn)
          })
          return { sessionId: `w1_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('实现 feature v2')) {
          fs.writeFileSync(path.join(workdir, 'feature.ts'), 'export const VERSION = "v2-clean"\n')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'WORKER_V2_DONE' }, turn)
            events.onTurnEnd({ ok: true, response: 'WORKER_V2_DONE' }, turn)
          })
          return { sessionId: `w2_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // Solo 跨通道任务
        if (prompt.includes('SOLO_CROSS_CHANNEL')) {
          let soloConsultId = ''
          setTimeout(async () => {
            obs.soloSteps.push('t1:consult')
            await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra大人', prompt: 'SOLO_CONSULT_R1' }, 10)
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'solo 已咨询' }, turn)
            events.onTurnEnd({ ok: true, response: 'solo 已咨询' }, turn)
          }, 5)
          return {
            sessionId: 'solo_sess',
            turnScoped: true,
            async send(content, nextTurn) {
              if (content.includes('SOLO_ASTRA_R1')) {
                const m = content.match(/consultId:\s*(cns_[a-z0-9_]+)/i)
                if (m) soloConsultId = m[1]
                obs.soloSteps.push('t2:council')
                await mcpCall(mcpEndpoint, 'agentdeck_convene_council', {
                  topic: 'Solo 方案评审',
                  rounds: 1,
                  members: [{ name: '架构审查', prompt: 'Solo 方案评审' }]
                }, 11)
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'solo 已开会' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'solo 已开会' }, nextTurn)
                return
              }
              if (content.includes('SOLO_COUNCIL_OK')) {
                obs.soloSteps.push('t3:consult_r2')
                await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', {
                  to: 'Astra大人',
                  consultId: soloConsultId,
                  prompt: 'SOLO_CONSULT_R2'
                }, 12)
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'solo 追问咨询' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'solo 追问咨询' }, nextTurn)
                return
              }
              obs.soloSteps.push('t4:done')
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'SOLO_ALL_DONE' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'SOLO_ALL_DONE' }, nextTurn)
            },
            async stop() {},
            async close() {}
          }
        }
        // Leader 跨通道任务
        setTimeout(async () => {
          obs.leaderSteps.push('t1:investigate')
          await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'DeepSeek', prompt: '检查仓库现状' }, 1)
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已发起调查' }, turn)
          events.onTurnEnd({ ok: true, response: '已发起调查' }, turn)
        }, 5)
        return {
          sessionId: 'lead_s1',
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('INV_FINDING')) {
              obs.leaderSteps.push('t2:consult')
              await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra大人', prompt: '确认架构方案' }, 2)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已咨询架构师' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已咨询架构师' }, nextTurn)
              return
            }
            if (content.includes('ASTRA_ADVICE')) {
              obs.leaderSteps.push('t3:dispatch_v1')
              await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'DeepSeek', prompt: '实现 feature v1' }, 3)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已派单 v1' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已派单 v1' }, nextTurn)
              return
            }
            if (content.includes('WORKER_V1_DONE')) {
              obs.leaderSteps.push('t4:council')
              await mcpCall(mcpEndpoint, 'agentdeck_convene_council', {
                topic: '审查 #1 改动',
                rounds: 1,
                members: [{ name: '红队', prompt: '审查 #1 改动' }]
              }, 4)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已召集脑内会议' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已召集脑内会议' }, nextTurn)
              return
            }
            if (content.includes('COUNCIL_REDTEAM')) {
              obs.leaderSteps.push('t5:review_fail_and_dispatch_v2')
              const rInv = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'inv_1' }, 50)
              const rCns = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 51)
              const rDlg1 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 52)
              const rCcl = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'ccl_1_m1_r1' }, 53)
              obs.readInvOk = !rInv.isError && rInv.payload?.content?.includes('INV_FINDING')
              obs.readCnsOk = !rCns.isError && rCns.payload?.content?.includes('ASTRA_ADVICE')
              obs.readDlg1Ok = !rDlg1.isError && rDlg1.payload?.content?.includes('WORKER_V1_DONE')
              obs.readCclOk = !rCcl.isError && rCcl.payload?.content?.includes('COUNCIL_REDTEAM')
              const revFail = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: 'v1 弃用' }, 54)
              obs.failReviewOk = !revFail.isError && revFail.payload?.ok === true
              await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'DeepSeek', prompt: '实现 feature v2' }, 55)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已退回 #1 并派单 v2' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已退回 #1 并派单 v2' }, nextTurn)
              return
            }
            if (content.includes('WORKER_V2_DONE')) {
              obs.leaderSteps.push('t6:review_pass_and_done')
              const revPass = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 2, verdict: 'pass', note: 'v2 通过' }, 56)
              obs.passReviewOk = !revPass.isError && revPass.payload?.ok === true
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'LEADER_LOOP_ALL_DONE' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'LEADER_LOOP_ALL_DONE' }, nextTurn)
              return
            }
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'UNEXPECTED' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'UNEXPECTED' }, nextTurn)
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock', mockBackend]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 5, maxCouncilsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 10 }))
    runner.attachConsultService(makeConsultService({ dataDir, store, taskService: service, runner, team }))
    runner.attachInnerCouncil(makeCouncilService({ dataDir, store, runner, team, backends: ['mock'] }))

    const leaderTask = service.create({ title: '跨通道全闭环', prompt: '执行完整跨通道流程', workdir: repoDir, backend: 'mock', agentId: 'lead' })
    runner.enqueue(leaderTask)
    const doneLeader = await waitForStatus(store, leaderTask.id, ['done', 'failed'])

    const children = store.list().filter((t) => t.parentTaskId === leaderTask.id)
    const integBranch = doneLeader.integration?.branch
    const integratedFeature = integBranch
      ? execFileSync('git', ['show', `${integBranch}:feature.ts`], { cwd: repoDir, encoding: 'utf8' })
      : ''
    const fbEvents = store.readEvents(leaderTask.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e))
    const fbChannels = fbEvents.map((e) => e.data?.channel)

    check(doneLeader.status === 'done' && doneLeader.result === 'LEADER_LOOP_ALL_DONE',
      `领队 6 步跨通道闭环完整走完（status=${doneLeader.status}, err=${doneLeader.error ?? ''}, steps=${obs.leaderSteps.join(' -> ')}）`)
    check(obs.leaderSteps.join(',') === 't1:investigate,t2:consult,t3:dispatch_v1,t4:council,t5:review_fail_and_dispatch_v2,t6:review_pass_and_done',
      `执行顺序零孤儿单（${obs.leaderSteps.join(' → ')}）`)
    check(children.length >= 5 && children.every((c) => c.status === 'done'),
      `所有 5 类子任务（调查/咨询/派单#1/脑内会议/派单#2）全部终态 done（count=${children.length}）`)
    check(obs.readInvOk && obs.readCnsOk && obs.readDlg1Ok && obs.readCclOk,
      `同 Run 跨通道全部报告持续可读（inv=${obs.readInvOk}, cns=${obs.readCnsOk}, dlg1=${obs.readDlg1Ok}, ccl=${obs.readCclOk}）`)
    check(obs.failReviewOk && obs.passReviewOk && integratedFeature.includes('v2-clean') && !integratedFeature.includes('v1-broken'),
      `跨脑内会议回合提交的 submit_review(fail) 生效：集成分支仅含 v2-clean、排除 v1-broken（branch=${integBranch}）`)
    check(doneLeader.roundsUsed === 3,
      `预算单写正确：1 次调查 + 2 轮派单 = roundsUsed=3 绝不互相覆盖（实际 ${doneLeader.roundsUsed}）`)
    check(fbChannels.includes('investigate') && fbChannels.includes('consult') && fbChannels.includes('council') && fbChannels.includes('delegate'),
      `四类回灌均发射结构化 agentdeck.feedback 边界事件（${fbChannels.join(', ')}）`)

    // Solo 跨通道（consult → council → consult R2）
    const soloTask = service.create({ title: 'Solo 跨通道', prompt: 'SOLO_CROSS_CHANNEL', workdir: repoDir, backend: 'mock', agentId: 'solo' })
    runner.enqueue(soloTask)
    const doneSolo = await waitForStatus(store, soloTask.id, ['done', 'failed'])
    check(doneSolo.status === 'done' && doneSolo.result === 'SOLO_ALL_DONE'
      && obs.soloSteps.join(',') === 't1:consult,t2:council,t3:consult_r2,t4:done',
      `Solo 根任务跨通道 consult → council → consult R2 零孤儿单完成（status=${doneSolo.status}, steps=${obs.soloSteps.join(' -> ')}）`)

    await runner.shutdown()
  }

  // =========================================================================
  // 场景 2：autoMergeToBase 下跨咨询回合混合 fail + pass 审核同步 + 已合入拒绝改判 fail
  // =========================================================================
  console.log('2. 混合 fail + pass 审核跨咨询回合同步与已合入防翻盘：')
  {
    const dataDir = path.join(tmpDir, 's2-data')
    const repoDir = path.join(tmpDir, 's2-repo')
    fs.mkdirSync(dataDir, { recursive: true })
    initGitRepo(repoDir)

    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'Lead', backend: 'mock2', role: '领队', canDelegate: true, subordinates: ['w1', 'w2'], consultants: ['astra'] },
      { id: 'w1', name: 'WorkerA', backend: 'mock2', role: '队员' },
      { id: 'w2', name: 'WorkerB', backend: 'mock2', role: '队员' },
      { id: 'astra', name: 'Astra', backend: 'mock2', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock2', getAgent: (id) => team.find((a) => a.id === id) })
    let flipRejected = false

    const backend2 = {
      id: 'mock2',
      label: 'MockAutoMerge',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ prompt, workdir, events, turn, mcpEndpoint }) {
        if (prompt.includes('写 bad.txt')) {
          fs.writeFileSync(path.join(workdir, 'bad.txt'), 'BAD_CONTENT\n')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'W1_BAD_DONE' }, turn)
            events.onTurnEnd({ ok: true, response: 'W1_BAD_DONE' }, turn)
          })
          return { sessionId: 'w1s', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('写 good.txt')) {
          fs.writeFileSync(path.join(workdir, 'good.txt'), 'GOOD_CONTENT\n')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'W2_GOOD_DONE' }, turn)
            events.onTurnEnd({ ok: true, response: 'W2_GOOD_DONE' }, turn)
          })
          return { sessionId: 'w2s', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('评判两个单')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ASTRA_VERDICT: 退回 #1 放行 #2' }, turn)
            events.onTurnEnd({ ok: true, response: 'ASTRA_VERDICT: 退回 #1 放行 #2' }, turn)
          })
          return { sessionId: 'as', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'WorkerA', prompt: '写 bad.txt' }, 1)
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'WorkerB', prompt: '写 good.txt' }, 2)
          events.onEvent({ ts: Date.now(), kind: 'final', text: '派了两个单' }, turn)
          events.onTurnEnd({ ok: true, response: '派了两个单' }, turn)
        }, 5)
        return {
          sessionId: 'lead2',
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('W1_BAD_DONE') && content.includes('W2_GOOD_DONE')) {
              await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: '评判两个单' }, 3)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '先问架构师' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '先问架构师' }, nextTurn)
              return
            }
            if (content.includes('ASTRA_VERDICT')) {
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '不要 bad.txt' }, 4)
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 2, verdict: 'pass', note: '合入 good.txt' }, 5)
              const flip = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 2, verdict: 'fail', note: '试图反悔' }, 6)
              flipRejected = flip.isError === true
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'MIXED_REVIEW_DONE' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'MIXED_REVIEW_DONE' }, nextTurn)
              return
            }
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'DONE' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'DONE' }, nextTurn)
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock2', backend2]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      autoMergeToBase: true, consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachConsultService(makeConsultService({ dataDir, store, taskService: service, runner, team }))

    const task = service.create({ title: '混合审核自动合入', prompt: 'run', workdir: repoDir, backend: 'mock2', agentId: 'lead' })
    runner.enqueue(task)
    const done = await waitForStatus(store, task.id, ['done', 'failed'])
    check(done.status === 'done' && done.result === 'MIXED_REVIEW_DONE', `自动合入模式跨咨询回合完成（status=${done.status}, err=${done.error ?? ''}）`)
    check(fs.existsSync(path.join(repoDir, 'good.txt')) && !fs.existsSync(path.join(repoDir, 'bad.txt')),
      `主分支准确合入 pass 单 good.txt、跳过 fail 单 bad.txt`)
    check(flipRejected, '已即时合入主分支的子单拒绝再改判为 fail')
    await runner.shutdown()
  }

  // =========================================================================
  // 场景 3：ask_user 受理期双向互斥裁决
  // =========================================================================
  console.log('3. ask_user 受理期双向互斥裁决：')
  {
    const dataDir = path.join(tmpDir, 's3-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'Lead', backend: 'mock3', role: '领队', canDelegate: true, subordinates: ['w1'], consultants: ['astra'] },
      { id: 'w1', name: 'Worker', backend: 'mock3', role: '队员' },
      { id: 'astra', name: 'Astra', backend: 'mock3', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock3', getAgent: (id) => team.find((a) => a.id === id) })
    const questions = [{ question: '选哪个方案？', options: [{ label: '方案 A', recommended: true }, { label: '方案 B' }] }]
    const mutexObs = {
      askRejectedWhenPending: false,
      askAcceptedWhenIdle: false,
      dispatchBlockedAfterAsk: false,
      investigateBlockedAfterAsk: false,
      consultBlockedAfterAsk: false,
      councilBlockedAfterAsk: false,
      handoffBlockedAfterAsk: false,
      duplicateAskBlocked: false
    }

    const backend3 = {
      id: 'mock3',
      label: 'MockAskMutex',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ prompt, events, turn, mcpEndpoint }) {
        if (prompt.includes('只读调查') || prompt.includes('先查依赖')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'INV_DEPS_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'INV_DEPS_OK' }, turn)
          })
          return { sessionId: 'inv3', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          // 1) 先登记只读调查，再试图同回合 ask_user → 必须拒绝 ask_user！
          const inv = await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'Worker', prompt: '先查依赖' }, 1)
          const askWhilePending = await mcpCall(mcpEndpoint, 'agentdeck_ask_user', { title: '不应通过', questions }, 2)
          mutexObs.askRejectedWhenPending = !inv.isError && askWhilePending.isError === true
          events.onEvent({ ts: Date.now(), kind: 'final', text: '等调查结果' }, turn)
          events.onTurnEnd({ ok: true, response: '等调查结果' }, turn)
        }, 5)
        return {
          sessionId: 'lead3',
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('INV_DEPS_OK')) {
              // 2) 无待执行工作时 ask_user 通过；随后同回合任何异步动作全部必须被拒！
              const askOk = await mcpCall(mcpEndpoint, 'agentdeck_ask_user', { title: '请拍板', questions }, 3)
              mutexObs.askAcceptedWhenIdle = !askOk.isError && askOk.payload?.status === 'waiting_user'
              const dupAsk = await mcpCall(mcpEndpoint, 'agentdeck_ask_user', { title: '重复提问', questions }, 4)
              mutexObs.duplicateAskBlocked = dupAsk.isError === true
              const d = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker', prompt: '偷跑派单' }, 5)
              mutexObs.dispatchBlockedAfterAsk = d.isError === true
              const i = await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'Worker', prompt: '偷跑调查' }, 6)
              mutexObs.investigateBlockedAfterAsk = i.isError === true
              const c = await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: '偷跑咨询' }, 7)
              mutexObs.consultBlockedAfterAsk = c.isError === true
              const cc = await mcpCall(mcpEndpoint, 'agentdeck_convene_council', { topic: '偷跑开会', members: [{ name: 'A', prompt: 'check' }] }, 8)
              mutexObs.councilBlockedAfterAsk = cc.isError === true
              const h = await mcpCall(mcpEndpoint, 'agentdeck_handoff_phase', { start: 'auto', brief: '偷跑接力下一阶段' }, 9)
              mutexObs.handoffBlockedAfterAsk = h.isError === true
              events.onEvent({ ts: Date.now(), kind: 'final', text: '等待用户拍板' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '等待用户拍板' }, nextTurn)
              return
            }
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'DONE' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'DONE' }, nextTurn)
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock3', backend3]]), () => ({
      concurrency: 3, workerConcurrency: 3, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3, maxCouncilsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 10 }))
    runner.attachContinue(() => ({ id: 'should_not_exist' }))
    runner.attachConsultService(makeConsultService({ dataDir, store, taskService: service, runner, team }))
    runner.attachInnerCouncil(makeCouncilService({ dataDir, store, runner, team, backends: ['mock3'] }))

    const task = service.create({ title: 'ask互斥', prompt: 'run', workdir: '', backend: 'mock3', agentId: 'lead' })
    runner.enqueue(task)
    const done = await waitForStatus(store, task.id, ['done', 'failed'])
    const spawnedChildren = store.list().filter((t) => t.parentTaskId === task.id)

    check(mutexObs.askRejectedWhenPending, '已有待执行调查时拒绝同回合 ask_user')
    check(mutexObs.askAcceptedWhenIdle && mutexObs.duplicateAskBlocked, '空闲后受理 ask_user 并拒绝重复提问')
    check(mutexObs.dispatchBlockedAfterAsk && mutexObs.investigateBlockedAfterAsk
      && mutexObs.consultBlockedAfterAsk && mutexObs.councilBlockedAfterAsk && mutexObs.handoffBlockedAfterAsk,
      'ask_user 受理后全面拒绝 dispatch/investigate/consult/council/handoff')
    check(done.status === 'done' && done.pendingQuestion?.status === 'pending' && spawnedChildren.length === 1,
      `任务停靠于 pendingQuestion=pending 且零偷跑孤儿子单（status=${done.status}, children=${spawnedChildren.length}）`)
    await runner.shutdown()
  }

  // =========================================================================
  // 场景 4：sendTurn 断链单次自动恢复（保留 RunFeedbackState、无双发、有副作用不重试、收窄 followUp catch）
  // =========================================================================
  console.log('4. sendTurn 断链单次自动恢复 + 有副作用禁重试 + followUp 不重跑用户追问：')
  {
    const dataDir = path.join(tmpDir, 's4-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const store = new TaskStore(dataDir)
    const team = [
      { id: 'solo', name: 'Solo', backend: 'mock4', role: '工程师', subordinates: [], consultants: ['astra'] },
      { id: 'astra', name: 'Astra', backend: 'mock4', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock4', getAgent: (id) => team.find((a) => a.id === id) })

    const recObs = {
      userFollowUpCalls: 0,
      isolatedRecoveryStarts: 0,
      readCnsAfterRecoveryOk: false,
      sideEffectRecoveryStarts: 0,
      doubleFailStarts: 0
    }

    const backend4 = {
      id: 'mock4',
      label: 'MockDisconnect',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ prompt, events, turn, mcpEndpoint, resumeSessionId }) {
        if (prompt.includes('CONSULT_CLEAN_DISCONNECT') || prompt.includes('CONSULT_SIDE_EFFECT') || prompt.includes('CONSULT_DOUBLE_FAIL')) {
          const text = 'ASTRA_REPLY_FOR_RECOVERY_TEST'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
            events.onTurnEnd({ ok: true, response: text }, turn)
          })
          return { sessionId: `cns4_${Math.random().toString(36).slice(2, 6)}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // A: 断链自动恢复（无副作用）的 startIsolatedTurn 重连
        if (resumeSessionId === 'sess_4a') {
          recObs.isolatedRecoveryStarts++
          setTimeout(async () => {
            // 在恢复后的新连接 + 新 MCP Token 上读取本 Run 的 cns_1_r1，验证 RunFeedbackState 完整保留！
            const rd = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 40)
            recObs.readCnsAfterRecoveryOk = !rd.isError && rd.payload?.content?.includes('ASTRA_REPLY_FOR_RECOVERY_TEST')
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'RECOVERED_CLEAN_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'RECOVERED_CLEAN_OK' }, turn)
          }, 5)
          return { sessionId: 'sess_4a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // B: 有副作用断链绝不应进入 resumeSessionId === 'sess_4b'
        if (resumeSessionId === 'sess_4b') {
          recObs.sideEffectRecoveryStarts++
          queueMicrotask(() => events.onTurnEnd({ ok: true, response: 'SHOULD_NOT_HAPPEN' }, turn))
          return { sessionId: 'sess_4b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // C: 单次恢复仍失败时绝不二次重试，也绝不重跑用户追问
        if (resumeSessionId === 'sess_4c') {
          recObs.doubleFailStarts++
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'EPIPE: 连接已关闭（二次）' }, turn))
          return { sessionId: 'sess_4c', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // 首回合
        const sid = prompt.includes('CASE_4A') ? 'sess_4a' : prompt.includes('CASE_4B') ? 'sess_4b' : 'sess_4c'
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'INIT_DONE' }, turn)
          events.onTurnEnd({ ok: true, response: 'INIT_DONE' }, turn)
        })
        const activeEndpoint = mcpEndpoint
        return {
          sessionId: sid,
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('USER_FOLLOWUP_4A')) {
              recObs.userFollowUpCalls++
              await mcpCall(activeEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: 'CONSULT_CLEAN_DISCONNECT' }, 41)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '4a 发咨询' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '4a 发咨询' }, nextTurn)
              return
            }
            if (content.includes('USER_FOLLOWUP_4B')) {
              await mcpCall(activeEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: 'CONSULT_SIDE_EFFECT' }, 42)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '4b 发咨询' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '4b 发咨询' }, nextTurn)
              return
            }
            if (content.includes('USER_FOLLOWUP_4C')) {
              await mcpCall(activeEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: 'CONSULT_DOUBLE_FAIL' }, 43)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '4c 发咨询' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '4c 发咨询' }, nextTurn)
              return
            }
            if (content.includes('ASTRA_REPLY_FOR_RECOVERY_TEST')) {
              if (sid === 'sess_4a') {
                throw new Error('EPIPE: 连接已关闭')
              }
              if (sid === 'sess_4b') {
                // 先产出工具副作用事件，再断链 → 严禁自动重试！
                events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
                throw new Error('EPIPE: 连接已关闭')
              }
              if (sid === 'sess_4c') {
                throw new Error('EPIPE: 连接已关闭')
              }
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock4', backend4]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachConsultService(makeConsultService({ dataDir, store, taskService: service, runner, team }))

    // 4A: 干净断链单次恢复
    const t4a = service.create({ title: '4A', prompt: 'CASE_4A', workdir: '', backend: 'mock4', agentId: 'solo' })
    runner.enqueue(t4a)
    await waitForStatus(store, t4a.id, ['done'])
    const fu4a = await runner.followUp(t4a.id, 'USER_FOLLOWUP_4A', { collectFinal: true })
    const fb4a = store.readEvents(t4a.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'consult')
    check(fu4a.ok && fu4a.finalText === 'RECOVERED_CLEAN_OK',
      `4A 咨询回灌中途无副作用断链：单次 startIsolatedTurn 自动恢复成功（ok=${fu4a.ok}, text=${fu4a.finalText}, err=${fu4a.error ?? ''}）`)
    check(recObs.userFollowUpCalls === 1 && recObs.isolatedRecoveryStarts === 1,
      `4A 仅重发回灌回合 1 次，绝不误重跑用户原始追问（userCalls=${recObs.userFollowUpCalls}, recoveries=${recObs.isolatedRecoveryStarts}）`)
    check(recObs.readCnsAfterRecoveryOk, '4A 断链恢复后同 Run RunFeedbackState 完整保留，新连接可无损读取 cns_1_r1')
    check(fb4a.length === 1, `4A 断链恢复不重复发射 agentdeck.feedback 边界事件（实际 ${fb4a.length} 条）`)

    // 4B: 已有工具副作用断链绝不自动重试
    const t4b = service.create({ title: '4B', prompt: 'CASE_4B', workdir: '', backend: 'mock4', agentId: 'solo' })
    runner.enqueue(t4b)
    await waitForStatus(store, t4b.id, ['done'])
    const fu4b = await runner.followUp(t4b.id, 'USER_FOLLOWUP_4B')
    check(!fu4b.ok && recObs.sideEffectRecoveryStarts === 0 && store.get(t4b.id)?.status === 'failed',
      `4B 已有工具副作用后断链禁止自动重试，诚实落败（ok=${fu4b.ok}, recoveries=${recObs.sideEffectRecoveryStarts}）`)

    // 4C: 单次恢复再断链不死循环，也不回退重跑用户原始追问
    const t4c = service.create({ title: '4C', prompt: 'CASE_4C', workdir: '', backend: 'mock4', agentId: 'solo' })
    runner.enqueue(t4c)
    await waitForStatus(store, t4c.id, ['done'])
    const fu4c = await runner.followUp(t4c.id, 'USER_FOLLOWUP_4C')
    check(!fu4c.ok && recObs.doubleFailStarts === 1 && store.get(t4c.id)?.status === 'failed',
      `4C 恢复通道再次断链严格最多重试 1 次且不触发外层 followUp 重跑（recoveries=${recObs.doubleFailStarts}）`)

    await runner.shutdown()
  }

  // =========================================================================
  // 场景 5：跨 Run 保留只读档案（cns_1_r1 / inv_1）+ 派单审核窗隔离 + 跨任务不串 + 迟到调查补送去重
  // =========================================================================
  console.log('5. 跨 Run 保留只读档案 + 派单审核窗隔离 + 不串任务 + 迟到调查补送去重：')
  {
    const dataDir = path.join(tmpDir, 's5-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'Lead5', backend: 'mock5', role: '领队', canDelegate: true, subordinates: ['w'], consultants: ['astra'] },
      { id: 'w', name: 'SlowWorker', backend: 'mock5', role: '队员' },
      { id: 'astra', name: 'Astra5', backend: 'mock5', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock5', getAgent: (id) => team.find((a) => a.id === id) })

    let releaseSlowInv = null
    let run2SawLate = false
    let run2OldCnsReadable = false
    let run2ReadLateInvOk = false
    let run2ReviewWindowBlocked = false
    let run2SeqBlocked = false
    let run3SawDuplicateLate = false
    let taskBBlockedAll = false

    const backend5 = {
      id: 'mock5',
      label: 'MockLate',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ taskId, prompt, events, turn, mcpEndpoint }) {
        const taskRec = store.get(taskId)
        if (prompt.includes('只读调查') || prompt.includes('慢速只读核查')) {
          new Promise((resolve) => { releaseSlowInv = resolve }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'LATE_INV_PAYLOAD_XYZ' }, turn)
            events.onTurnEnd({ ok: true, response: 'LATE_INV_PAYLOAD_XYZ' }, turn)
          })
          return { sessionId: 'slow_inv', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('RUN1_CONSULT')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'RUN1_ASTRA_SECRET' }, turn)
            events.onTurnEnd({ ok: true, response: 'RUN1_ASTRA_SECRET' }, turn)
          })
          return { sessionId: 'cns5', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (taskRec?.parentTaskId) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'RUN1_DELEGATE_RESULT' }, turn)
            events.onTurnEnd({ ok: true, response: 'RUN1_DELEGATE_RESULT' }, turn)
          })
          return { sessionId: `dlg5_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('TASK_B_ISOLATION')) {
          const ctxB = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 56)
          const bCns = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 57)
          const bInv = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'inv_1' }, 58)
          const bSeq = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 59)
          const bIds = (ctxB.payload?.readableReports ?? []).map((r) => r.reportId)
          taskBBlockedAll = bCns.isError === true
            && bInv.isError === true
            && bSeq.isError === true
            && !bIds.includes('cns_1_r1')
            && !bIds.includes('inv_1')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'TASK_B_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'TASK_B_OK' }, turn)
          })
          return { sessionId: 'task_b_5', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'SlowWorker', prompt: '慢速只读核查' }, 1)
          await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra5', prompt: 'RUN1_CONSULT' }, 2)
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'SlowWorker', prompt: 'RUN1_DELEGATE_TASK' }, 3)
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'r1 启动慢调查+咨询+派单' }, turn)
          events.onTurnEnd({ ok: true, response: 'r1 启动慢调查+咨询+派单' }, turn)
        }, 5)
        return {
          sessionId: 'lead5',
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('RUN2_FOLLOWUP')) {
              run2SawLate = content.includes('LATE_INV_PAYLOAD_XYZ')
              const oldCns = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 51)
              run2OldCnsReadable = !oldCns.isError && String(oldCns.payload?.content ?? '').includes('RUN1_ASTRA_SECRET')
              const lateRd = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'inv_1' }, 52)
              run2ReadLateInvOk = !lateRd.isError && lateRd.payload?.content?.includes('LATE_INV_PAYLOAD_XYZ')
              const ctx2 = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 53)
              const seqRd = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 54)
              const seqRev = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' }, 55)
              run2SeqBlocked = seqRd.isError === true
              run2ReviewWindowBlocked = seqRev.isError === true && (ctx2.payload?.activeReports?.length ?? 0) === 0
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'RUN2_OK' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'RUN2_OK' }, nextTurn)
              return
            }
            if (content.includes('RUN3_FOLLOWUP')) {
              run3SawDuplicateLate = content.includes('LATE_INV_PAYLOAD_XYZ') || content.includes('迟到回灌')
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'RUN3_OK' }, nextTurn)
              events.onTurnEnd({ ok: true, response: 'RUN3_OK' }, nextTurn)
              return
            }
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'RUN1_DONE' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'RUN1_DONE' }, nextTurn)
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock5', backend5]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachInvestigate(runner.createInvestigateHandler({ pollMs: 10, totalCapMs: 50 }))
    runner.attachConsultService(makeConsultService({ dataDir, store, taskService: service, runner, team }))

    const task = service.create({ title: '跨Run迟到去重', prompt: 'run', workdir: '', backend: 'mock5', agentId: 'lead' })
    runner.enqueue(task)
    await waitForStatus(store, task.id, ['done'])
    const invChild = store.list().find((t) => t.parentTaskId === task.id && t.investigation === true)
    releaseSlowInv?.()
    await waitForStatus(store, invChild.id, ['done'])

    const r2 = await runner.followUp(task.id, 'RUN2_FOLLOWUP', { collectFinal: true })
    const r3 = await runner.followUp(task.id, 'RUN3_FOLLOWUP', { collectFinal: true })
    const taskB = service.create({ title: 'TaskB_跨Run不串任务', prompt: 'TASK_B_ISOLATION', workdir: '', backend: 'mock5', agentId: 'lead' })
    runner.enqueue(taskB)
    await waitForStatus(store, taskB.id, ['done'])

    check(r2.ok && run2SawLate && run2ReadLateInvOk, 'Run 2 准确补送迟到调查并导入 inv_1 无损可读')
    check(run2OldCnsReadable, 'Run 2 可跨 Run 读取同任务 Run 1 的 cns_1_r1 报告全文')
    check(run2SeqBlocked && run2ReviewWindowBlocked, 'Run 1 派单 #seq 与审核窗口严格不泄漏到 Run 2')
    check(taskBBlockedAll, '独立任务 Task B 绝不能读到 Task A 的 cns_1_r1、inv_1 或 #1')
    check(r3.ok && !run3SawDuplicateLate, 'Run 3 对已送达的迟到调查零重复补送')
    await runner.shutdown()
  }

  // =========================================================================
  // 场景 6：预算压测（feedbackTurns 保险上限 + 15 条超长报告自动拆批严守 8k/12k 硬顶）
  // =========================================================================
  console.log('6. 预算压测（feedbackTurns 保险顶 + 15 条超长报告自动拆批严守 8k/12k）：')
  {
    const dataDir = path.join(tmpDir, 's6-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'LoopLead', backend: 'mock6', role: '领队', canDelegate: true, subordinates: ['w'] },
      { id: 'w', name: 'FastInv', backend: 'mock6', role: '队员' }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock6', getAgent: (id) => team.find((a) => a.id === id) })

    let invRoundCounter = 0
    const backend6 = {
      id: 'mock6',
      label: 'MockBudgetCap',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ events, turn, mcpEndpoint }) {
        setTimeout(async () => {
          invRoundCounter++
          await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'FastInv', prompt: `循环调查 #${invRoundCounter}` }, 1)
          events.onEvent({ ts: Date.now(), kind: 'final', text: '发起第 1 次循环调查' }, turn)
          events.onTurnEnd({ ok: true, response: '发起第 1 次循环调查' }, turn)
        }, 5)
        return {
          sessionId: 'lead6',
          turnScoped: true,
          async send(_content, nextTurn) {
            invRoundCounter++
            await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'FastInv', prompt: `循环调查 #${invRoundCounter}` }, invRoundCounter)
            events.onEvent({ ts: Date.now(), kind: 'final', text: `第 ${invRoundCounter} 次试图续查` }, nextTurn)
            events.onTurnEnd({ ok: true, response: `第 ${invRoundCounter} 次试图续查` }, nextTurn)
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock6', backend6]]), () => ({
      concurrency: 3, workerConcurrency: 3, mode: 'yolo', notify: false, maxFeedbackTurns: 3
    }))
    runner.attachTeam(() => team)
    runner.attachInvestigate(async ({ call }) => `快速报告：${call.prompt}`)

    const task = service.create({ title: '预算上限压测', prompt: 'run', workdir: '', backend: 'mock6', agentId: 'lead' })
    runner.enqueue(task)
    const done = await waitForStatus(store, task.id, ['done', 'failed'])
    const eventsText = store.readEvents(task.id).map((e) => e.text ?? '').join('\n')
    const fbCount = store.readEvents(task.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e)).length

    check(done.status === 'done' && fbCount === 3 && eventsText.includes('回灌总次数已达保险上限（3 次）'),
      `feedbackTurns=3 全局保险上限精准熔断死循环（status=${done.status}, fbTurns=${fbCount}）`)
    await runner.shutdown()

    // 6B: 15 条超长报告 + 超长家族备注自动拆批且严格 ≤8k/12k
    const hugeNotes = ['【家族临时备注增量】', ...Array.from({ length: 30 }, (_, i) => `- [fn_${i}] ${'长期架构契约与避坑说明。'.repeat(18)}`)].join('\n')
    const items = Array.from({ length: 15 }, (_, i) => ({
      reportId: `inv_${i + 1}`,
      kind: 'investigate',
      worker: `Worker_${i + 1}`,
      title: `超长调查项 #${i + 1}：${'详尽上下文标题描述'.repeat(12)}`,
      status: 'done',
      rawText: `REPORT_${i + 1} 开头。${'详尽分析正文内容。'.repeat(350)} 结尾。`,
      inlineMaxCp: budgetMod.FEEDBACK_INLINE_MAX_CP.investigate,
      allowPreview: true,
      renderEntry: ({ mode, body, totalCp }) => {
        const head = `### 调查 Worker_${i + 1}（reportId: inv_${i + 1}｜${'元信息补充说明'.repeat(60)}）`
        if (mode === 'full') return `${head}\n${body}`
        if (mode === 'preview') return `${head}\n${budgetMod.formatNonDelegateExcerptBlock({ previewText: body, totalCp, reportId: `inv_${i + 1}`, transport: 'mcp' })}`
        return `${head}\n${budgetMod.formatNonDelegateOmittedBlock({ totalCp, reportId: `inv_${i + 1}`, transport: 'mcp', reason: 'over_batch_budget' })}`
      }
    }))
    const batches = budgetMod.planFeedbackBatches({
      items,
      familyNotesDelta: hugeNotes,
      anchor: '【防压缩状态锚点】角色：领队',
      assemblePrompt: ({ bodyText, batchIndex, batchCount, familyNotesDelta, anchor }) =>
        [`【系统·批量调查结果】（第 ${batchIndex + 1}/${batchCount} 批）`, bodyText, anchor, familyNotesDelta].filter(Boolean).join('\n\n')
    })
    const allIds = batches.flatMap((b) => b.reportIds)
    const allUnderHardCap = batches.every((b) => b.bodyCp <= 8_000 && b.totalCp <= 12_000)
    check(batches.length >= 2 && allIds.length === 15 && allUnderHardCap,
      `15 条超长报告+超长备注自动拆为 ${batches.length} 批，零丢条目且每批严守 8k/12k 硬顶（maxBody=${Math.max(...batches.map((b) => b.bodyCp))}, maxTotal=${Math.max(...batches.map((b) => b.totalCp))}）`)
  }

  // =========================================================================
  // 场景 7：取消防复活（禁启脑内会议 R2 + 删后防复活）与异常退出兜底 Git 收尾
  // =========================================================================
  console.log('7. 取消防复活与异常退出兜底 Git 收尾：')
  {
    const dataDir = path.join(tmpDir, 's7-data')
    const repoDir = path.join(tmpDir, 's7-repo')
    fs.mkdirSync(dataDir, { recursive: true })
    initGitRepo(repoDir)

    const store = new TaskStore(dataDir)
    const team = [
      { id: 'lead', name: 'Lead7', backend: 'mock7', role: '领队', canDelegate: true, subordinates: ['w'], consultants: ['astra'] },
      { id: 'w', name: 'Worker7', backend: 'mock7', role: '队员' },
      { id: 'astra', name: 'Astra7', backend: 'mock7', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock7', getAgent: (id) => team.find((a) => a.id === id) })

    let councilR2Attempted = false
    let releaseMember1 = null
    let releaseMember2 = null
    let r1Started = 0

    const backend7 = {
      id: 'mock7',
      label: 'MockCancelGit',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ prompt, workdir, events, turn, mcpEndpoint }) {
        // 7A: 2 轮脑内会议成员
        if (prompt.includes('CANCEL_COUNCIL_TOPIC')) {
          r1Started++
          const mine = r1Started
          new Promise((resolve) => {
            if (mine === 1) releaseMember1 = resolve
            else releaseMember2 = resolve
          }).then(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: `R1_MEMBER_${mine}` }, turn)
            events.onTurnEnd({ ok: true, response: `R1_MEMBER_${mine}` }, turn)
          })
          return {
            sessionId: `cm_${mine}`,
            turnScoped: true,
            async send(_c, nextTurn) {
              councilR2Attempted = true
              events.onTurnEnd({ ok: true, response: 'SHOULD_NEVER_RUN_R2' }, nextTurn)
            },
            async stop() {},
            async close() {}
          }
        }
        if (prompt.includes('CASE_7A_CANCEL')) {
          setTimeout(async () => {
            await mcpCall(mcpEndpoint, 'agentdeck_convene_council', {
              topic: 'CANCEL_COUNCIL_TOPIC',
              rounds: 2,
              members: [
                { name: '红队', prompt: 'CANCEL_COUNCIL_TOPIC 审查 A' },
                { name: '蓝队', prompt: 'CANCEL_COUNCIL_TOPIC 审查 B' }
              ]
            }, 71)
            events.onEvent({ ts: Date.now(), kind: 'final', text: '等待 2 轮会议' }, turn)
            events.onTurnEnd({ ok: true, response: '等待 2 轮会议' }, turn)
          }, 5)
          return { sessionId: 'lead7a', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        // 7B: 异常退出兜底 Git 收尾
        if (prompt.includes('写 kept.txt')) {
          fs.writeFileSync(path.join(workdir, 'kept.txt'), 'PRESERVED_ON_ABNORMAL_EXIT\n')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'KEPT_WORKER_DONE' }, turn)
            events.onTurnEnd({ ok: true, response: 'KEPT_WORKER_DONE' }, turn)
          })
          return { sessionId: 'w7b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (prompt.includes('TRIGGER_LATER_FAIL')) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ASTRA_7B_REPLY' }, turn)
            events.onTurnEnd({ ok: true, response: 'ASTRA_7B_REPLY' }, turn)
          })
          return { sessionId: 'a7b', turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker7', prompt: '写 kept.txt' }, 72)
          events.onEvent({ ts: Date.now(), kind: 'final', text: '派发 kept 单' }, turn)
          events.onTurnEnd({ ok: true, response: '派发 kept 单' }, turn)
        }, 5)
        return {
          sessionId: 'lead7b',
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('KEPT_WORKER_DONE')) {
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '通过' }, 73)
              await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'Astra7', prompt: 'TRIGGER_LATER_FAIL' }, 74)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '续发咨询' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '续发咨询' }, nextTurn)
              return
            }
            if (content.includes('ASTRA_7B_REPLY')) {
              throw new Error('合成不可恢复业务异常：模型上下文超限')
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock7', backend7]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3, maxCouncilsPerTask: 3
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    const councilService = makeCouncilService({ dataDir, store, runner, team, backends: ['mock7'] })
    const consultService = makeConsultService({ dataDir, store, taskService: service, runner, team })
    runner.attachInnerCouncil(councilService)
    runner.attachConsultService(consultService)

    // 7A: 取消父任务联动中止 2 轮会议并防删后复活
    const t7a = service.create({ title: '7A取消', prompt: 'CASE_7A_CANCEL', workdir: repoDir, backend: 'mock7', agentId: 'lead' })
    runner.enqueue(t7a)
    for (let i = 0; i < 100 && r1Started < 2; i++) await wait(20)
    await runner.cancel(t7a.id)
    const deletedIds = councilService.deleteForTasks([t7a.id])
    releaseMember1?.()
    releaseMember2?.()
    await wait(160)
    const afterDelete = councilService.list(t7a.id)

    check(!councilR2Attempted, '7A 取消父任务后即使 R1 迟到返回也绝不启动第 2 轮脑内会议')
    check(deletedIds.length >= 1 && afterDelete.length === 0,
      `7A 删后迟到返回脑内会议记录零复活（deleted=${deletedIds.length}, remaining=${afterDelete.length}）`)

    // 7B: 后续咨询回灌异常退出仍保底完成前序派单 Git 集成
    const t7b = service.create({ title: '7B异常保底集成', prompt: 'CASE_7B_GIT', workdir: repoDir, backend: 'mock7', agentId: 'lead' })
    runner.enqueue(t7b)
    const done7b = await waitForStatus(store, t7b.id, ['done', 'failed'])
    const ib7b = done7b.integration?.branch
    const keptText = ib7b ? execFileSync('git', ['show', `${ib7b}:kept.txt`], { cwd: repoDir, encoding: 'utf8' }) : ''
    check(Boolean(ib7b) && keptText.includes('PRESERVED_ON_ABNORMAL_EXIT'),
      `7B 后续咨询回灌异常时仍兜底完成唯一一次 Git 集成，保留前序派单成果（branch=${ib7b}）`)

    await runner.shutdown()
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

if (failures > 0) {
  console.error(`\n[smoke-feedback-loop] FAILED (${failures} assertions)`)
  process.exit(1)
}
console.log('\n[smoke-feedback-loop] ALL PASSED')

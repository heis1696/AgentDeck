// Batch 3 统一回灌管线全链路闭环回归（纯本地、零外部模型 API）：
// 覆盖 docs/plan/unified-feedback-pipeline.md §5 全部闭环场景：
// 1. 跨通道连续闭环（先调查 → 再咨询 → 再派单 → 再脑内会议 → 跨会议回合 submit_review(fail) + 再派单 → pass）
//    零孤儿单、单写 roundsUsed 不互相覆盖、全通道 reportId 同 Run 持续可读 + Solo 跨通道（consult → council → consult）；
// 2. 混合 fail + pass 审核跨咨询回合同步（autoMergeToBase 合入跳过 fail、合入 pass、拒绝已合入翻盘为 fail）；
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
  { FamilyNoteStore },
  budgetMod,
  fbStoreMod,
  sharedTypes
] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/task-service.ts', 'task-service.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/consult-service.ts', 'consult-service.cjs'),
  bundle('src/main/inner-council.ts', 'inner-council.cjs'),
  bundle('src/main/family-notes.ts', 'family-notes.cjs'),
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
              await mcpCall(mcpEndpoint, 'agentdeck_merge_reviewed', {}, 7)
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
    check(flipRejected, '已合入主分支的子单拒绝再改判为 fail')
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
      doubleFailStarts: 0,
      sendCounts: { sess_4a: 0, sess_4b: 0, sess_4c: 0 }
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
          queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: 'EPIPE: 连接已关闭（二次）', delivery: 'not_sent' }, turn))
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
              recObs.sendCounts[sid]++
              if (sid === 'sess_4a') {
                throw Object.assign(new Error('EPIPE: 连接已关闭'), { delivery: 'not_sent' })
              }
              if (sid === 'sess_4b') {
                // 先产出工具副作用事件，再断链（即使标 not_sent）→ 严禁自动重试！
                events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
                throw Object.assign(new Error('EPIPE: 连接已关闭'), { delivery: 'not_sent' })
              }
              if (sid === 'sess_4c') {
                throw Object.assign(new Error('EPIPE: 连接已关闭'), { delivery: 'not_sent' })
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
    check(recObs.userFollowUpCalls === 1 && recObs.isolatedRecoveryStarts === 1 && recObs.sendCounts.sess_4a === 1,
      `4A 仅重发回灌回合 1 次，绝不误重跑用户原始追问（userCalls=${recObs.userFollowUpCalls}, liveFbSends=${recObs.sendCounts.sess_4a}, recoveries=${recObs.isolatedRecoveryStarts}）`)
    check(recObs.readCnsAfterRecoveryOk, '4A 断链恢复后同 Run RunFeedbackState 完整保留，新连接可无损读取 cns_1_r1')
    check(fb4a.length === 1, `4A 断链恢复不重复发射 agentdeck.feedback 边界事件（实际 ${fb4a.length} 条）`)

    // 4B: 已有工具副作用断链（即使标 not_sent）绝不自动重试
    const t4b = service.create({ title: '4B', prompt: 'CASE_4B', workdir: '', backend: 'mock4', agentId: 'solo' })
    runner.enqueue(t4b)
    await waitForStatus(store, t4b.id, ['done'])
    const fu4b = await runner.followUp(t4b.id, 'USER_FOLLOWUP_4B')
    const fb4b = store.readEvents(t4b.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'consult')
    check(!fu4b.ok && recObs.sideEffectRecoveryStarts === 0 && recObs.sendCounts.sess_4b === 1 && fb4b.length === 1 && store.get(t4b.id)?.status === 'failed',
      `4B 已有工具副作用后断链（即使标 not_sent）禁止自动重试，诚实落败且无重复边界（ok=${fu4b.ok}, liveFbSends=${recObs.sendCounts.sess_4b}, recoveries=${recObs.sideEffectRecoveryStarts}, fb=${fb4b.length}）`)

    // 4C: 单次恢复再断链不死循环，也不回退重跑用户原始追问
    const t4c = service.create({ title: '4C', prompt: 'CASE_4C', workdir: '', backend: 'mock4', agentId: 'solo' })
    runner.enqueue(t4c)
    await waitForStatus(store, t4c.id, ['done'])
    const fu4c = await runner.followUp(t4c.id, 'USER_FOLLOWUP_4C')
    const fb4c = store.readEvents(t4c.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'consult')
    check(!fu4c.ok && recObs.doubleFailStarts === 1 && recObs.sendCounts.sess_4c === 1 && fb4c.length === 1 && store.get(t4c.id)?.status === 'failed',
      `4C 恢复通道再次断链严格最多重试 1 次且不触发外层 followUp 重跑（liveFbSends=${recObs.sendCounts.sess_4c}, recoveries=${recObs.doubleFailStarts}, fb=${fb4c.length}）`)

    await runner.shutdown()

    // 4D–4H: 单批回灌 delivery 证据矩阵（rejected 重建 + uncertain/缺失证据/accepted/not_sent+tool 禁重发）
    const d4DataDir = path.join(tmpDir, 's4-delivery-data')
    fs.mkdirSync(d4DataDir, { recursive: true })
    const d4Store = new TaskStore(d4DataDir)
    const d4Team = team.map((a) => ({ ...a, backend: 'mock4d' }))
    const d4Service = new TaskService({ store: d4Store, defaultBackend: 'mock4d', getAgent: (id) => d4Team.find((a) => a.id === id) })
    const d4Cases = new Map()
    const d4Stats = new Map()
    const d4StatOf = (taskId) => {
      let s = d4Stats.get(taskId)
      if (!s) {
        s = { starts: 0, userSends: 0, fbSends: 0, recoveryStarts: 0, readCnsOk: false }
        d4Stats.set(taskId, s)
      }
      return s
    }

    const backend4d = {
      id: 'mock4d',
      label: 'MockFeedbackDelivery',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ taskId, prompt, events, turn, mcpEndpoint, resumeSessionId }) {
        const rec = d4Store.get(taskId)
        if (rec?.consult) {
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'ASTRA_4D_CONSULT_REPLY' }, turn)
            events.onTurnEnd({ ok: true, response: 'ASTRA_4D_CONSULT_REPLY' }, turn)
          })
          return { sessionId: `cns4d_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        const st = d4StatOf(taskId)
        st.starts++
        if (resumeSessionId) {
          st.recoveryStarts++
          setTimeout(async () => {
            const rd = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 410)
            st.readCnsOk = !rd.isError && String(rd.payload?.content ?? '').includes('ASTRA_4D_CONSULT_REPLY')
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'FB_4D_RECOVERED' }, turn)
            events.onTurnEnd({ ok: true, response: 'FB_4D_RECOVERED' }, turn)
          }, 5)
          return { sessionId: resumeSessionId, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'INIT_4D' }, turn)
          events.onTurnEnd({ ok: true, response: 'INIT_4D' }, turn)
        })
        const activeEndpoint = mcpEndpoint
        return {
          sessionId: `sess_4d_${taskId}`,
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('TRIGGER_4D_CONSULT')) {
              st.userSends++
              await mcpCall(activeEndpoint, 'agentdeck_consult_captain', { to: 'Astra', prompt: 'CONSULT_4D' }, 411)
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已发起咨询' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已发起咨询' }, nextTurn)
              return
            }
            if (content.includes('ASTRA_4D_CONSULT_REPLY')) {
              st.fbSends++
              const cfg = d4Cases.get(taskId)
              if (cfg?.emitTool) {
                events.onEvent({ ts: Date.now(), kind: 'tool', text: 'edit_file', data: { name: 'edit_file' } }, nextTurn)
              }
              if (cfg?.via === 'throw') {
                const err = new Error(cfg.error)
                if (cfg.delivery !== undefined) err.delivery = cfg.delivery
                throw err
              }
              queueMicrotask(() => {
                events.onTurnEnd({
                  ok: false,
                  response: '',
                  error: cfg.error,
                  ...(cfg.delivery !== undefined ? { delivery: cfg.delivery } : {})
                }, nextTurn)
              })
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const d4Runner = new TaskRunner(d4Store, new Map([['mock4d', backend4d]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 3, maxRetryAttempts: 0
    }))
    d4Runner.attachTeam(() => d4Team)
    d4Runner.attachTaskService(d4Service)
    d4Runner.attachConsultService(makeConsultService({ dataDir: d4DataDir, store: d4Store, taskService: d4Service, runner: d4Runner, team: d4Team }))

    const d4Matrix = [
      {
        id: '4D_rejected_turnEnd',
        label: '4D 单批回灌 rejected + 断链 + 无副作用（BackendTurnResult）允许单次重建',
        cfg: { via: 'turnEnd', delivery: 'rejected', error: 'EPIPE: server rejected feedback', emitTool: false },
        expectRecover: true
      },
      {
        id: '4E_uncertain_written_throw',
        label: '4E 单批回灌已写出无响应（delivery=uncertain，send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: 'uncertain', error: 'EPIPE: written out without response', emitTool: false },
        expectRecover: false
      },
      {
        id: '4F_missing_delivery_throw',
        label: '4F-1 单批回灌缺失证据（无 delivery，send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: undefined, error: 'EPIPE: 连接已关闭（缺失证据）', emitTool: false },
        expectRecover: false
      },
      {
        id: '4F_missing_delivery_turnEnd',
        label: '4F-2 单批回灌缺失证据（无 delivery，BackendTurnResult）禁止重发',
        cfg: { via: 'turnEnd', delivery: undefined, error: 'EPIPE: 连接已关闭（缺失证据）', emitTool: false },
        expectRecover: false
      },
      {
        id: '4G_accepted_turnEnd',
        label: '4G-1 单批回灌 accepted 后断链（BackendTurnResult）禁止重发',
        cfg: { via: 'turnEnd', delivery: 'accepted', error: 'EPIPE: accepted 后连接已关闭', emitTool: false },
        expectRecover: false
      },
      {
        id: '4G_accepted_throw',
        label: '4G-2 单批回灌 accepted 后断链（send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: 'accepted', error: 'EPIPE: accepted 后连接已关闭', emitTool: false },
        expectRecover: false
      },
      {
        id: '4H_not_sent_tool_turnEnd',
        label: '4H 单批回灌即使标 not_sent 有工具（BackendTurnResult）也不重发',
        cfg: { via: 'turnEnd', delivery: 'not_sent', error: 'EPIPE: 连接已关闭', emitTool: true },
        expectRecover: false
      }
    ]

    for (const item of d4Matrix) {
      const t = d4Service.create({ title: item.id, prompt: `INIT_${item.id}`, workdir: '', backend: 'mock4d', agentId: 'solo' })
      d4Cases.set(t.id, item.cfg)
      d4Runner.enqueue(t)
      await waitForStatus(d4Store, t.id, ['done', 'failed'])
      const fu = await d4Runner.followUp(t.id, 'TRIGGER_4D_CONSULT', { collectFinal: true })
      const st = d4StatOf(t.id)
      const finalRec = d4Store.get(t.id)
      const fbEvents = d4Store.readEvents(t.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'consult')
      if (item.expectRecover) {
        check(
          fu.ok === true && fu.finalText === 'FB_4D_RECOVERED' && finalRec?.status === 'done'
            && st.starts === 2 && st.userSends === 1 && st.fbSends === 1 && st.recoveryStarts === 1
            && st.readCnsOk && fbEvents.length === 1,
          `${item.label}（starts=${st.starts}, userSends=${st.userSends}, fbSends=${st.fbSends}, recoveries=${st.recoveryStarts}, fb=${fbEvents.length}）`
        )
      } else {
        check(
          fu.ok === false && finalRec?.status === 'failed'
            && st.starts === 1 && st.userSends === 1 && st.fbSends === 1 && st.recoveryStarts === 0
            && fbEvents.length === 1,
          `${item.label}（ok=${fu.ok}, status=${finalRec?.status}, starts=${st.starts}, fbSends=${st.fbSends}, recoveries=${st.recoveryStarts}, fb=${fbEvents.length}）`
        )
      }
    }
    await d4Runner.shutdown()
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

  // =========================================================================
  // 场景 8：用户首条追问（origin=user）断线防重矩阵
  //         （not_sent/rejected 重建 + uncertain/缺失证据/accepted/not_sent+tool 禁重发 + 家族备注原子提交）
  // =========================================================================
  console.log('8. 用户首条追问（origin=user）断线防重矩阵与执行数/边界断言：')
  {
    const dataDir = path.join(tmpDir, 's8-data')
    fs.mkdirSync(dataDir, { recursive: true })
    const store = new TaskStore(dataDir)
    const familyNoteStore = new FamilyNoteStore(dataDir)
    const team = [
      { id: 'solo8', name: 'Solo8', backend: 'mock8', role: '工程师', subordinates: [] }
    ]
    const service = new TaskService({ store, defaultBackend: 'mock8', getAgent: (id) => team.find((a) => a.id === id) })
    const s8Cases = new Map()
    const s8Stats = new Map()
    const s8StatOf = (taskId) => {
      let s = s8Stats.get(taskId)
      if (!s) {
        s = { starts: 0, liveSends: 0, resumeStarts: 0 }
        s8Stats.set(taskId, s)
      }
      return s
    }

    const backend8 = {
      id: 'mock8',
      label: 'MockUserFollowUpGuard',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ taskId, events, turn, resumeSessionId }) {
        const st = s8StatOf(taskId)
        st.starts++
        if (resumeSessionId) {
          st.resumeStarts++
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'USER_FU_RESUMED_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'USER_FU_RESUMED_OK' }, turn)
          })
          return { sessionId: `sess8_${taskId}_${st.starts}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'USER_INIT_OK' }, turn)
          events.onTurnEnd({ ok: true, response: 'USER_INIT_OK' }, turn)
        })
        return {
          sessionId: `sess8_${taskId}_1`,
          turnScoped: true,
          async send(_content, nextTurn) {
            st.liveSends++
            const cfg = s8Cases.get(taskId)
            if (cfg?.emitTool) {
              events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
            }
            if (cfg?.via === 'throw') {
              const err = new Error(cfg.error)
              if (cfg.delivery !== undefined) err.delivery = cfg.delivery
              throw err
            }
            queueMicrotask(() => {
              events.onTurnEnd({
                ok: false,
                response: '',
                error: cfg.error,
                ...(cfg.delivery !== undefined ? { delivery: cfg.delivery } : {})
              }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner = new TaskRunner(store, new Map([['mock8', backend8]]), () => ({
      concurrency: 4, workerConcurrency: 4, mode: 'yolo', notify: false, maxRetryAttempts: 0
    }))
    runner.attachTeam(() => team)
    runner.attachTaskService(service)
    runner.attachFamilyNotes(familyNoteStore)

    const userCases = [
      {
        id: '8A_not_sent_throw',
        label: '8A 用户首条追问 not_sent + 断链 + 无副作用（send 抛错）允许单次重建',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 连接已关闭', emitTool: false },
        expectRebuild: true
      },
      {
        id: '8B_rejected_turnEnd',
        label: '8B 用户首条追问 rejected + 断链 + 无副作用（BackendTurnResult）允许单次重建',
        cfg: { via: 'turnEnd', delivery: 'rejected', error: 'EPIPE: rejected before run', emitTool: false },
        expectRebuild: true
      },
      {
        id: '8C_uncertain_throw',
        label: '8C-1 用户首条追问已写出无响应（delivery=uncertain，send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: 'uncertain', error: 'EPIPE: 已写出后无响应', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8C_uncertain_turnEnd',
        label: '8C-2 用户首条追问已写出无响应（delivery=uncertain，BackendTurnResult）禁止重发',
        cfg: { via: 'turnEnd', delivery: 'uncertain', error: 'EPIPE: 已写出后无响应', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8D_missing_throw',
        label: '8D-1 用户首条追问缺失证据（无 delivery，send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: undefined, error: 'EPIPE: 连接已关闭', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8D_missing_turnEnd',
        label: '8D-2 用户首条追问缺失证据（无 delivery，BackendTurnResult）禁止重发',
        cfg: { via: 'turnEnd', delivery: undefined, error: 'EPIPE: 连接已关闭', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8E_accepted_throw',
        label: '8E-1 用户首条追问 accepted 后断链（send 抛错）禁止重发',
        cfg: { via: 'throw', delivery: 'accepted', error: 'EPIPE: accepted 后连接断开', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8E_accepted_turnEnd',
        label: '8E-2 用户首条追问 accepted 后断链（BackendTurnResult）禁止重发',
        cfg: { via: 'turnEnd', delivery: 'accepted', error: 'EPIPE: accepted 后连接断开', emitTool: false },
        expectRebuild: false
      },
      {
        id: '8F_not_sent_tool_throw',
        label: '8F 用户首条追问即使标 not_sent 有工具也不重发',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 连接已关闭', emitTool: true },
        expectRebuild: false
      }
    ]

    for (const item of userCases) {
      const famId = `fam_${item.id}`
      const t = service.create({ title: item.id, prompt: `首轮_${item.id}`, workdir: '', backend: 'mock8', agentId: 'solo8', familyId: famId })
      s8Cases.set(t.id, item.cfg)
      runner.enqueue(t)
      await waitForStatus(store, t.id, ['done', 'failed'])
      familyNoteStore.add(famId, `家族约束_${item.id}`, { actor: { type: 'user', name: '用户' } })

      const fu = await runner.followUp(t.id, `用户首条追问_${item.id}`, { origin: 'user', collectFinal: true })
      const st = s8StatOf(t.id)
      const finalRec = store.get(t.id)
      const events = store.readEvents(t.id)
      const userEvents = events.filter((e) => e.kind === 'user')
      const fbEvents = events.filter((e) => sharedTypes.isFeedbackBoundaryEvent(e))

      const famVer = runner.taskScopes.peek(t.id)?.familyNoteVersion
      if (item.expectRebuild) {
        check(
          fu.ok === true && fu.finalText === 'USER_FU_RESUMED_OK' && finalRec?.status === 'done'
            && st.starts === 2 && st.liveSends === 1 && st.resumeStarts === 1
            && userEvents.length === 2 && fbEvents.length === 0
            && famVer === 1,
          `${item.label}（starts=${st.starts}, liveSends=${st.liveSends}, resumes=${st.resumeStarts}, users=${userEvents.length}, fb=${fbEvents.length}, famVer=${famVer}）`
        )
      } else {
        check(
          fu.ok === false && finalRec?.status === 'failed'
            && st.starts === 1 && st.liveSends === 1 && st.resumeStarts === 0
            && userEvents.length === 2 && fbEvents.length === 0
            && famVer === undefined,
          `${item.label}（ok=${fu.ok}, status=${finalRec?.status}, starts=${st.starts}, liveSends=${st.liveSends}, resumes=${st.resumeStarts}, users=${userEvents.length}, fb=${fbEvents.length}, famVer=${famVer}）`
        )
      }
    }
    await runner.shutdown()
  }

  // =========================================================================
  // 场景 9：多批回灌中途断链防重（第 1 批成功 + 第 2 批断链）
  //         覆盖 FeedbackPipeline（9A 2 批咨询 + 家族备注）与 sendBudgetedDelegateFeedback（9B 2 批派单 summary）
  // =========================================================================
  console.log('9. 多批回灌中途断链防重（FeedbackPipeline 2 批咨询 + sendBudgetedDelegateFeedback 2 批派单）：')
  {
    // 9A: FeedbackPipeline 2 批咨询（14 条长名咨询 → 自动拆 2 批：第 1/2 批成功、第 2/2 批断链）
    const dataDir9a = path.join(tmpDir, 's9a-data')
    fs.mkdirSync(dataDir9a, { recursive: true })
    const store9a = new TaskStore(dataDir9a)
    const familyNotes9a = new FamilyNoteStore(dataDir9a)
    const longConsultantName = 'AstraBatch_' + '架构评审'.repeat(115)
    const team9a = [
      { id: 'lead9a', name: 'Lead9A', backend: 'mock9a', role: '领队', canDelegate: true, subordinates: [], consultants: ['astra9a'] },
      { id: 'astra9a', name: longConsultantName, backend: 'mock9a', role: '架构师', isCaptain: true, subordinates: [] }
    ]
    const service9a = new TaskService({ store: store9a, defaultBackend: 'mock9a', getAgent: (id) => team9a.find((a) => a.id === id) })
    const cases9a = new Map()
    const stats9a = new Map()
    const stat9aOf = (taskId) => {
      let s = stats9a.get(taskId)
      if (!s) {
        s = { starts: 0, batch1Sends: 0, batch2Sends: 0, recoveryStarts: 0, recoveryGotBatch2Only: false, recoveryReadOk: false }
        stats9a.set(taskId, s)
      }
      return s
    }

    const backend9a = {
      id: 'mock9a',
      label: 'MockMultiBatchConsult',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ taskId, prompt, events, turn, mcpEndpoint, resumeSessionId }) {
        const rec = store9a.get(taskId)
        if (rec?.consult) {
          const match = /BATCH_Q_(\d+)/.exec(prompt)
          const idx = match ? match[1] : '0'
          const reply = `ASTRA_MB_REPLY_${idx}`
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, turn)
            events.onTurnEnd({ ok: true, response: reply }, turn)
          })
          return { sessionId: `cns9a_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        const st = stat9aOf(taskId)
        st.starts++
        if (resumeSessionId) {
          st.recoveryStarts++
          st.recoveryGotBatch2Only = prompt.includes('第 2/2 批') && !prompt.includes('第 1/2 批')
          setTimeout(async () => {
            const rd1 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_1_r1' }, 901)
            const rd14 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { reportId: 'cns_14_r1' }, 902)
            st.recoveryReadOk = !rd1.isError && !rd14.isError
              && String(rd1.payload?.content ?? '').includes('ASTRA_MB_REPLY_1')
              && String(rd14.payload?.content ?? '').includes('ASTRA_MB_REPLY_14')
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'MB_CONSULT_RECOVERED_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'MB_CONSULT_RECOVERED_OK' }, turn)
          }, 5)
          return { sessionId: resumeSessionId, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          for (let i = 1; i <= 14; i++) {
            await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: longConsultantName, prompt: `BATCH_Q_${i}` }, 910 + i)
          }
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已发起14项咨询' }, turn)
          events.onTurnEnd({ ok: true, response: '已发起14项咨询' }, turn)
        }, 5)
        return {
          sessionId: `sess9a_${taskId}`,
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('第 1/2 批')) {
              st.batch1Sends++
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'MB_BATCH_1_ACK' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'MB_BATCH_1_ACK' }, nextTurn)
              })
              return
            }
            if (content.includes('第 2/2 批')) {
              st.batch2Sends++
              const cfg = cases9a.get(taskId)
              if (cfg?.emitTool) {
                events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
              }
              if (cfg?.via === 'throw') {
                const err = new Error(cfg.error)
                if (cfg.delivery !== undefined) err.delivery = cfg.delivery
                throw err
              }
              queueMicrotask(() => {
                events.onTurnEnd({
                  ok: false,
                  response: '',
                  error: cfg.error,
                  ...(cfg.delivery !== undefined ? { delivery: cfg.delivery } : {})
                }, nextTurn)
              })
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner9a = new TaskRunner(store9a, new Map([['mock9a', backend9a]]), () => ({
      concurrency: 4, workerConcurrency: 16, mode: 'yolo', notify: false,
      consultMode: 'auto', consultConfirmSeconds: 0, maxConsultsPerTask: 20, maxFeedbackTurns: 10, maxRetryAttempts: 0
    }))
    runner9a.attachTeam(() => team9a)
    runner9a.attachTaskService(service9a)
    runner9a.attachFamilyNotes(familyNotes9a)
    runner9a.attachConsultService(makeConsultService({ dataDir: dataDir9a, store: store9a, taskService: service9a, runner: runner9a, team: team9a }))

    const mbCases9a = [
      {
        id: '9A_not_sent_throw',
        label: '9A-1 多批咨询回灌第 2 批 not_sent 断链：第 1 批不重发、第 2 批单次重建、无重复边界',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 第2批发送前断链', emitTool: false },
        expectRecover: true
      },
      {
        id: '9A_rejected_turnEnd',
        label: '9A-2 多批咨询回灌第 2 批 rejected 断链（BackendTurnResult）：第 1 批不重发、第 2 批单次重建',
        cfg: { via: 'turnEnd', delivery: 'rejected', error: 'EPIPE: 第2批对端拒收', emitTool: false },
        expectRecover: true
      },
      {
        id: '9A_uncertain_throw',
        label: '9A-3 多批咨询回灌第 2 批已写出无响应（uncertain）禁止重发且不提交家族备注版本',
        cfg: { via: 'throw', delivery: 'uncertain', error: 'EPIPE: 第2批已写出无响应', emitTool: false },
        expectRecover: false
      },
      {
        id: '9A_missing_turnEnd',
        label: '9A-4 多批咨询回灌第 2 批缺失证据（无 delivery）禁止重发',
        cfg: { via: 'turnEnd', delivery: undefined, error: 'EPIPE: 第2批连接中断', emitTool: false },
        expectRecover: false
      },
      {
        id: '9A_accepted_throw',
        label: '9A-5 多批咨询回灌第 2 批 accepted 后断链禁止重发',
        cfg: { via: 'throw', delivery: 'accepted', error: 'EPIPE: 第2批已受理后断链', emitTool: false },
        expectRecover: false
      },
      {
        id: '9A_not_sent_tool_throw',
        label: '9A-6 多批咨询回灌第 2 批即使标 not_sent 有工具也不重发',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 第2批有工具后断链', emitTool: true },
        expectRecover: false
      }
    ]

    for (const item of mbCases9a) {
      const famId = `fam_${item.id}`
      familyNotes9a.add(famId, `多批家族约束_${item.id}`, { actor: { type: 'user', name: '用户' } })
      const t = service9a.create({ title: item.id, prompt: `RUN_${item.id}`, workdir: '', backend: 'mock9a', agentId: 'lead9a', familyId: famId })
      cases9a.set(t.id, item.cfg)
      runner9a.enqueue(t)
      const done = await waitForStatus(store9a, t.id, ['done', 'failed'])
      const st = stat9aOf(t.id)
      const fbEvents = store9a.readEvents(t.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'consult')
      const noDupBoundary = fbEvents.length === 2
        && (fbEvents[0].text ?? '').includes('第 1/2 批')
        && (fbEvents[1].text ?? '').includes('第 2/2 批')

      const famVer9a = runner9a.taskScopes.peek(t.id)?.familyNoteVersion
      if (item.expectRecover) {
        check(
          done.status === 'done' && done.result === 'MB_CONSULT_RECOVERED_OK'
            && st.starts === 2 && st.batch1Sends === 1 && st.batch2Sends === 1 && st.recoveryStarts === 1
            && st.recoveryGotBatch2Only && st.recoveryReadOk && noDupBoundary
            && famVer9a === 1,
          `${item.label}（starts=${st.starts}, b1=${st.batch1Sends}, b2=${st.batch2Sends}, rec=${st.recoveryStarts}, fb=${fbEvents.length}, famVer=${famVer9a}）`
        )
      } else {
        check(
          done.status === 'failed'
            && st.starts === 1 && st.batch1Sends === 1 && st.batch2Sends === 1 && st.recoveryStarts === 0
            && noDupBoundary
            && famVer9a === undefined,
          `${item.label}（status=${done.status}, starts=${st.starts}, b1=${st.batch1Sends}, b2=${st.batch2Sends}, rec=${st.recoveryStarts}, fb=${fbEvents.length}, famVer=${famVer9a}）`
        )
      }
    }
    await runner9a.shutdown()

    // 9B: sendBudgetedDelegateFeedback 2 批派单（5 个 summary 子单 → 第 1 批 4 单成功 + 第 2 批 1 单中途断链）
    const dataDir9b = path.join(tmpDir, 's9b-data')
    fs.mkdirSync(dataDir9b, { recursive: true })
    const store9b = new TaskStore(dataDir9b)
    const team9b = [
      { id: 'lead9b', name: 'Lead9B', backend: 'mock9b', role: '领队', canDelegate: true, subordinates: ['w9b'] },
      { id: 'w9b', name: 'BatchWorker', backend: 'mock9b', role: '队员' }
    ]
    const service9b = new TaskService({ store: store9b, defaultBackend: 'mock9b', getAgent: (id) => team9b.find((a) => a.id === id) })
    const cases9b = new Map()
    const stats9b = new Map()
    const stat9bOf = (taskId) => {
      let s = stats9b.get(taskId)
      if (!s) {
        s = { starts: 0, batch1Sends: 0, batch2Sends: 0, recoveryStarts: 0, recoveryGotBatch2Only: false }
        stats9b.set(taskId, s)
      }
      return s
    }

    const backend9b = {
      id: 'mock9b',
      label: 'MockMultiBatchDelegate',
      supportsResume: true,
      delegationTransport: 'mcp',
      systemPromptMode: 'native',
      async probe() { return { ok: true } },
      async start({ taskId, prompt, events, turn, mcpEndpoint, resumeSessionId }) {
        const rec = store9b.get(taskId)
        if (rec?.parentTaskId) {
          const match = /MB_DLG_W(\d+)/.exec(prompt)
          const idx = match ? match[1] : '0'
          const fullText = `WORKER_FULL_${idx}_` + '详细实现说明与校验细节。'.repeat(420)
          const summaryText = `WORKER_SUM_${idx}_` + '摘要结论。'.repeat(340)
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: fullText }, turn)
            events.onTurnEnd({ ok: true, response: fullText }, turn)
          })
          return {
            sessionId: `w9b_${taskId}`,
            turnScoped: true,
            async send(_c, nextTurn) {
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: summaryText }, nextTurn)
                events.onTurnEnd({ ok: true, response: summaryText }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }
        const st = stat9bOf(taskId)
        st.starts++
        if (resumeSessionId) {
          st.recoveryStarts++
          st.recoveryGotBatch2Only = prompt.includes('WORKER_SUM_5_') && !prompt.includes('第 1/2 批') && !prompt.includes('WORKER_SUM_1_')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'MB_DLG_RECOVERED_OK' }, turn)
            events.onTurnEnd({ ok: true, response: 'MB_DLG_RECOVERED_OK' }, turn)
          })
          return { sessionId: resumeSessionId, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        setTimeout(async () => {
          for (let i = 1; i <= 5; i++) {
            await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'BatchWorker', prompt: `MB_DLG_W${i}`, summary: true }, 950 + i)
          }
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派发5个summary单' }, turn)
          events.onTurnEnd({ ok: true, response: '已派发5个summary单' }, turn)
        }, 5)
        return {
          sessionId: `sess9b_${taskId}`,
          turnScoped: true,
          async send(content, nextTurn) {
            if (content.includes('第 1/2 批')) {
              st.batch1Sends++
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: 'MB_DLG_B1_ACK' }, nextTurn)
                events.onTurnEnd({ ok: true, response: 'MB_DLG_B1_ACK' }, nextTurn)
              })
              return
            }
            if (content.includes('WORKER_SUM_5_') && !content.includes('第 1/2 批')) {
              st.batch2Sends++
              const cfg = cases9b.get(taskId)
              if (cfg?.emitTool) {
                events.onEvent({ ts: Date.now(), kind: 'tool', text: 'write_file', data: { name: 'write_file' } }, nextTurn)
              }
              if (cfg?.via === 'throw') {
                const err = new Error(cfg.error)
                if (cfg.delivery !== undefined) err.delivery = cfg.delivery
                throw err
              }
              queueMicrotask(() => {
                events.onTurnEnd({
                  ok: false,
                  response: '',
                  error: cfg.error,
                  ...(cfg.delivery !== undefined ? { delivery: cfg.delivery } : {})
                }, nextTurn)
              })
            }
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const runner9b = new TaskRunner(store9b, new Map([['mock9b', backend9b]]), () => ({
      concurrency: 4, workerConcurrency: 6, mode: 'yolo', notify: false, maxFeedbackTurns: 10, maxRetryAttempts: 0
    }))
    runner9b.attachTeam(() => team9b)
    runner9b.attachTaskService(service9b)

    const mbCases9b = [
      {
        id: '9B_not_sent_throw',
        label: '9B-1 多批派单回灌第 2 批 not_sent 断链：第 1 批不重发、第 2 批单次重建、无重复边界',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 派单第2批发送前断链', emitTool: false },
        expectRecover: true
      },
      {
        id: '9B_uncertain_throw',
        label: '9B-2 多批派单回灌第 2 批已写出无响应（uncertain）禁止重发且不标送达戳',
        cfg: { via: 'throw', delivery: 'uncertain', error: 'EPIPE: 派单第2批已写出无响应', emitTool: false },
        expectRecover: false
      },
      {
        id: '9B_missing_throw',
        label: '9B-3 多批派单回灌第 2 批缺失证据（无 delivery）禁止重发',
        cfg: { via: 'throw', delivery: undefined, error: 'EPIPE: 派单第2批连接中断', emitTool: false },
        expectRecover: false
      },
      {
        id: '9B_accepted_turnEnd',
        label: '9B-4 多批派单回灌第 2 批 accepted 后断链禁止重发',
        cfg: { via: 'turnEnd', delivery: 'accepted', error: 'EPIPE: 派单第2批已受理后断链', emitTool: false },
        expectRecover: false
      },
      {
        id: '9B_not_sent_tool_throw',
        label: '9B-5 多批派单回灌第 2 批即使标 not_sent 有工具也不重发',
        cfg: { via: 'throw', delivery: 'not_sent', error: 'EPIPE: 派单第2批有工具后断链', emitTool: true },
        expectRecover: false
      }
    ]

    for (const item of mbCases9b) {
      const t = service9b.create({ title: item.id, prompt: `RUN_${item.id}`, workdir: '', backend: 'mock9b', agentId: 'lead9b' })
      cases9b.set(t.id, item.cfg)
      runner9b.enqueue(t)
      const done = await waitForStatus(store9b, t.id, ['done', 'failed'])
      const st = stat9bOf(t.id)
      const children = store9b.list().filter((c) => c.parentTaskId === t.id)
      const fbEvents = store9b.readEvents(t.id).filter((e) => sharedTypes.isFeedbackBoundaryEvent(e) && e.data?.channel === 'delegate')
      const noDupBoundary = fbEvents.length === 2
        && (fbEvents[0].text ?? '').includes('第 1/2 批')
        && (fbEvents[1].text ?? '').includes('第 2/2 批')

      if (item.expectRecover) {
        check(
          done.status === 'done'
            && st.starts === 2 && st.batch1Sends === 1 && st.batch2Sends === 1 && st.recoveryStarts === 1
            && st.recoveryGotBatch2Only && noDupBoundary
            && children.length === 5 && children.every((c) => Boolean(c.delegateDeliveredAt)),
          `${item.label}（starts=${st.starts}, b1=${st.batch1Sends}, b2=${st.batch2Sends}, rec=${st.recoveryStarts}, fb=${fbEvents.length}, delivered=${children.filter((c) => c.delegateDeliveredAt).length}/5）`
        )
      } else {
        check(
          st.starts === 1 && st.batch1Sends === 1 && st.batch2Sends === 1 && st.recoveryStarts === 0
            && noDupBoundary
            && children.length === 5 && children.every((c) => !c.delegateDeliveredAt),
          `${item.label}（status=${done.status}, starts=${st.starts}, b1=${st.batch1Sends}, b2=${st.batch2Sends}, rec=${st.recoveryStarts}, fb=${fbEvents.length}, delivered=${children.filter((c) => c.delegateDeliveredAt).length}/5）`
        )
      }
    }
    await runner9b.shutdown()
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

if (failures > 0) {
  console.error(`\n[smoke-feedback-loop] FAILED (${failures} assertions)`)
  process.exit(1)
}
console.log('\n[smoke-feedback-loop] ALL PASSED')

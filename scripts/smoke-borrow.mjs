// 编外借调审批（Borrow Worker）主进程与 MCP 端到端冒烟测试：
// 覆盖：
// 1. resolveBorrowableAgents 精准过滤（排除自己/直属队员/系统 Agent/其他工作区专属分身，标注原归属与已顾问状态）
// 2. 无 UI 客户端 fail-closed 拒绝（绝不静默偷跑）+ sharedWorkspace 成员禁 edit 护栏
// 3. 端到端 readonly 借调审批通过 + grant='add_consultant'：零 worktree 共享只读执行、brw_1 报告回灌、动态加入顾问且同会话立即可调用 consult_captain
// 4. 端到端人工拒绝借调：不建子单、领队收到未批准回灌并正常收尾
// 5. 端到端 edit 借调（真实 git 仓库隔离 worktree）+ grant='add_subordinate'：纳入 DelegationSession 审核 pass 自动合入 + 正式加入名下队员
// 6. 父任务取消联动关闭挂起审批、重启 recover() 自动收口、deleteForTasks 级联清理、TaskStore.borrow 迁移守卫与 IPC 校验
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-borrow-'))
const outDir = path.join(tmpDir, 'dist')
fs.mkdirSync(outDir, { recursive: true })

await build({
  entryPoints: [
    path.join(root, 'src/main/store.ts'),
    path.join(root, 'src/main/runner.ts'),
    path.join(root, 'src/main/borrow-service.ts'),
    path.join(root, 'src/main/consult-service.ts'),
    path.join(root, 'src/main/team-evolution.ts'),
    path.join(root, 'src/main/ipc-validation.ts'),
    path.join(root, 'src/shared/borrow.ts')
  ],
  outdir: outDir,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['electron']
})

const { TaskStore } = await import(pathToFileURL(path.join(outDir, 'main/store.js')).href)
const { TaskRunner } = await import(pathToFileURL(path.join(outDir, 'main/runner.js')).href)
const borrowMod = await import(pathToFileURL(path.join(outDir, 'main/borrow-service.js')).href)
const consultMod = await import(pathToFileURL(path.join(outDir, 'main/consult-service.js')).href)
const evolutionMod = await import(pathToFileURL(path.join(outDir, 'main/team-evolution.js')).href)
const validationMod = await import(pathToFileURL(path.join(outDir, 'main/ipc-validation.js')).href)
const sharedBorrow = await import(pathToFileURL(path.join(outDir, 'shared/borrow.js')).href)

let failures = 0
function check(cond, msg) {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failures++
    console.error(`  ✗ ${msg}`)
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForStatus(store, taskId, statuses, timeoutMs = 90_000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const t = store.get(taskId)
    if (t && statuses.includes(t.status)) return t
    await wait(20)
  }
  throw new Error(`timeout waiting ${taskId}: ${store.get(taskId)?.status}`)
}
async function mcpPost(endpoint, body) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.token}` },
    body: JSON.stringify(body)
  })
  return { status: res.status, json: await res.json() }
}
async function mcpCall(endpoint, name, args, id) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const text = res.json?.result?.content?.[0]?.text ?? '{}'
  return { isError: res.json?.result?.isError === true, payload: JSON.parse(text) }
}
function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.fscache=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

try {
  console.log('\n1. resolveBorrowableAgents 编外名单过滤与原归属标注：')
  {
    const team = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', subordinates: ['ag_sub'], consultants: ['ag_astra'] },
      { id: 'ag_sub', name: 'H基米', backend: 'agy' },
      { id: 'ag_other_lead', name: '嘎啦玛', backend: 'zcode', subordinates: ['ag_judge', 'ag_kernel'] },
      { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true },
      { id: 'ag_kernel', name: '内核工程师', backend: 'codex', workspaceKeys: ['ws_a'] },
      { id: 'ag_astra', name: 'Astra大人', backend: 'codex' },
      { id: 'ag_public', name: '公共队员', backend: 'codex', isPublic: true },
      { id: 'ag_forge', name: '锻造师', backend: 'codex', role: '锻造' }
    ]
    const listA = borrowMod.resolveBorrowableAgents(team[0], team, { workspaceKey: 'ws_a', availableBackends: new Set(['agy', 'zcode', 'codex']) })
    const namesA = listA.map((x) => x.agent.name)
    check(!namesA.includes('N基米') && !namesA.includes('H基米') && !namesA.includes('锻造师'), '排除自己、直属队员与系统内置角色')
    check(namesA.includes('审码判官') && namesA.includes('内核工程师') && namesA.includes('Astra大人'), '纳入编外队员与顾问')
    const judgeInfo = listA.find((x) => x.agent.id === 'ag_judge')
    const astraInfo = listA.find((x) => x.agent.id === 'ag_astra')
    check(judgeInfo?.currentOwners?.join(',') === '嘎啦玛', '准确标注编外队员原属领队')
    check(astraInfo?.alreadyConsultant === true, '准确标注目标是否已是可咨询专员')

    const listB = borrowMod.resolveBorrowableAgents(team[0], team, { workspaceKey: 'ws_b', availableBackends: new Set(['agy', 'zcode', 'codex']) })
    check(!listB.some((x) => x.agent.id === 'ag_kernel'), '跨工作区专属分身不会暴露到其他工作区的可借调名单')

    const leader = team[0]
    const engineer = { ...team[1], role: '工程师' }
    check(!borrowMod.resolveBorrowableAgents(leader, team).some((x) => x.agent.id === 'ag_public'), '领队借调名单排除已是活跃直属队员的公共成员')
    check(borrowMod.resolveBorrowableAgents(engineer, team).some((x) => x.agent.id === 'ag_public'), '单兵借调名单包含公共成员')
  }

  console.log('\n2. 无 UI 客户端 fail-closed 拒批 + sharedWorkspace 禁 edit 护栏：')
  {
    const dir = path.join(tmpDir, 'headless-guard')
    fs.mkdirSync(dir, { recursive: true })
    const store = new TaskStore(dir)
    const bStore = new borrowMod.BorrowStore(dir)
    const agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', subordinates: [] },
      { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true }
    ]
    const svc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: () => {},
      cancelTask: async () => {},
      hasUiClient: () => false
    })
    const parent = store.create({ title: '无头测试', prompt: 'p', workdir: dir, backend: 'agy', agentId: 'ag_lead' })
    const out = await svc.executeBatch({
      parentTaskId: parent.id,
      calls: [
        { to: '审码判官', mode: 'edit', prompt: '试图改代码' },
        { to: '审码判官', mode: 'readonly', prompt: '只读审码' }
      ],
      isActive: () => true
    })
    check(out.readonlyResults.length === 0 && out.approvedEdits.length === 0, '无 UI 时绝不静默启动任何借调子单')
    check(out.rejected.some((r) => r.reason.includes('只读共享协作')), 'sharedWorkspace 成员拒绝 edit 模式')
    check(out.rejected.some((r) => r.reason.includes('无交互界面')), '无 UI 时合法 readonly 借调严格 fail-closed 拒绝')
  }

  console.log('\n3. 端到端 readonly 借调批准 + grant=add_consultant + 同会话立即可咨询：')
  {
    const dir = path.join(tmpDir, 'e2e-readonly')
    const workdir = path.join(dir, 'repo')
    fs.mkdirSync(workdir, { recursive: true })
    const store = new TaskStore(dir)
    const bStore = new borrowMod.BorrowStore(dir)
    const cStore = new consultMod.ConsultStore(dir)
    const revStore = new evolutionMod.AgentRevisionStore(dir)
    const wRevStore = new evolutionMod.WorkerReviewStore(dir)
    let agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', role: '领队', subordinates: ['ag_sub'], consultants: ['ag_astra'] },
      { id: 'ag_sub', name: 'H基米', backend: 'agy', role: '编程' },
      { id: 'ag_astra', name: 'Astra大人', backend: 'codex', role: '顾问' },
      { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true, systemPrompt: '我是原版审码判官' }
    ]
    const teamEvolution = new evolutionMod.TeamEvolutionService({
      getAgents: () => agents,
      commitAgents: (next) => { agents = next; return agents },
      reviewStore: wRevStore,
      revisionStore: revStore,
      newId: () => `ag_gen_${Date.now()}`
    })

    const observed = { judgeStarts: [], consultStarts: [], approvalBatches: [], leaderFeedbacks: [] }
    let borrowSvcRef = null

    const agyBackend = {
      id: 'agy',
      label: 'MockAgy',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ mcpEndpoint, turn, events }) {
        let activeTurn = turn
        const sid = 'sess_lead_ro'
        events.onSessionId?.(sid, turn)
        const ctx = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 1)
        check(ctx.payload?.borrow?.enabled === true && ctx.payload.borrow.availableAgents?.some((a) => a.name === '审码判官'), 'agentdeck_context.borrow 暴露编外成员审码判官')
        // 拒绝 edit 借调只读成员
        const badEdit = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '审码判官', mode: 'edit', prompt: '改文件' }, 2)
        check(badEdit.isError && badEdit.payload?.ok === false && badEdit.payload?.accepted === false && String(badEdit.payload?.error ?? '').includes('readonly'), 'MCP 层拦截对只读成员的 edit 借调申请（统一回执 ok:false + accepted:false）')
        // 申请 readonly 借调审码判官
        const req = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', {
          to: '审码判官',
          mode: 'readonly',
          reason: '需要异构模型做独立红队审码',
          prompt: '只读核查 src/main/runner.ts 并给出结论'
        }, 3)
        check(!req.isError && req.payload?.ok === true && req.payload?.accepted === true && typeof req.payload?.nextStep === 'string' && req.payload?.requiresApproval === true, '成功登记 readonly 编外借调申请（统一回执 ok+accepted+nextStep）')
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已申请借调审码判官，等待用户审批。' }, turn)
          events.onTurnEnd({ ok: true, response: '已申请借调审码判官，等待用户审批。' }, turn)
        })
        return {
          sessionId: sid,
          turnScoped: true,
          async send(content, nextTurn) {
            activeTurn = nextTurn
            observed.leaderFeedbacks.push(content)
            if (content.includes('【系统·编外借调结果】')) {
              // 审批已把审码判官加为顾问，测试同会话立即可调用 consult_captain 咨询审码判官！
              const cns = await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', {
                to: '审码判官',
                reason: '补充核对边界',
                prompt: '刚加入顾问，请补充确认一条边界'
              }, 10)
              check(!cns.isError && cns.payload?.ok === true && cns.payload?.accepted === true && typeof cns.payload?.nextStep === 'string', '批准并加为顾问后，同会话立即可直接调用 agentdeck_consult_captain 咨询审码判官（统一回执 ok+accepted+nextStep）')
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '已收到借调结果并继续咨询审码判官。' }, activeTurn)
                events.onTurnEnd({ ok: true, response: '已收到借调结果并继续咨询审码判官。' }, activeTurn)
              })
              return
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '全部审码与咨询闭环完成。' }, activeTurn)
              events.onTurnEnd({ ok: true, response: '全部审码与咨询闭环完成。' }, activeTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const codexBackend = {
      id: 'codex',
      label: 'MockCodex',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ taskId, systemPrompt, prompt, turn, events }) {
        const t = store.get(taskId)
        if (t?.borrow) {
          observed.judgeStarts.push({ taskId, systemPrompt, prompt, worktree: t.worktree, mode: t.borrow.mode })
          const out = '【审码判官结论】发现 1 处状态边界已标注行号，未改动任何文件。'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: out }, turn)
            events.onTurnEnd({ ok: true, response: out }, turn)
          })
          return { sessionId: `s_brw_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        if (t?.consult) {
          observed.consultStarts.push({ taskId, prompt })
          const out = '【顾问复核】确认该边界在异常路径下也安全。'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: out }, turn)
            events.onTurnEnd({ ok: true, response: out }, turn)
          })
          return { sessionId: `s_cns_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
          events.onTurnEnd({ ok: true, response: 'ok' }, turn)
        })
        return { sessionId: `s_other_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(store, new Map([['agy', agyBackend], ['codex', codexBackend]]), () => ({
      concurrency: 2,
      workerConcurrency: 4,
      mode: 'yolo',
      notify: false,
      consultMode: 'auto',
      maxConsultsPerTask: 3,
      borrowEnabled: true,
      maxBorrowsPerTask: 3
    }))
    runner.attachTeam(() => agents)
    runner.attachTeamEvolution(teamEvolution)
    const consultSvc = new consultMod.ConsultService({
      store: cStore,
      taskStore: store,
      getAgents: () => agents,
      createConsultTask: (input) => store.create(input),
      enqueueTask: (t) => runner.enqueue(t),
      followUpTask: (id, c, o) => runner.followUp(id, c, o),
      cancelTask: (id) => runner.cancel(id),
      supportsResume: () => true,
      pollIntervalMs: 20
    })
    runner.attachConsultService(consultSvc)

    const borrowSvc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: (t) => runner.enqueue(t),
      cancelTask: (id) => runner.cancel(id),
      hasUiClient: () => true,
      grantRelation: async ({ leaderId, targetId, relation }) => {
        const res = await teamEvolution.grantRelation(leaderId, targetId, relation)
        return res.ok ? { ok: true } : { ok: false, error: res.error }
      },
      onApprovalRequest: (batch) => {
        observed.approvalBatches.push(batch)
        // 模拟用户人工审批：批准并同时加入可咨询专员
        setTimeout(() => {
          borrowSvcRef.resolveApprovalBatch({
            batchId: batch.batchId,
            decisions: batch.items.map((item) => ({ itemId: item.itemId, approved: true, grant: 'add_consultant' })),
            reason: 'manual'
          })
        }, 30)
      },
      pollIntervalMs: 20
    })
    borrowSvcRef = borrowSvc
    runner.attachBorrowService(borrowSvc)

    const rootTask = store.create({ title: '测试只读借调与动态加顾问', prompt: '借审码判官', workdir, backend: 'agy', agentId: 'ag_lead' })
    runner.enqueue(rootTask)
    const done = await waitForStatus(store, rootTask.id, ['done', 'failed', 'cancelled'])
    check(done.status === 'done', 'readonly 借调 + 后续咨询全流程收尾 done')
    check(observed.approvalBatches.length === 1 && observed.approvalBatches[0].items[0].mode === 'readonly', '主进程发出 1 批 readonly 人工审批请求')
    check(observed.judgeStarts.length === 1 && !observed.judgeStarts[0].worktree && observed.judgeStarts[0].systemPrompt.includes('共享只读协作工作区') && observed.judgeStarts[0].systemPrompt.includes('我是原版审码判官'), '只读借调子单零 worktree、进入共享只读契约且保留目标完整人设')
    check(observed.leaderFeedbacks.some((f) => f.includes('brw_1') && f.includes('审码判官结论') && f.includes('可咨询专员')), '回灌包含 brw_1 报告正文与新增顾问通知')
    check(agents.find((a) => a.id === 'ag_lead')?.consultants?.includes('ag_judge'), '批准后已持久化把审码判官加入 N基米 的 consultants')
    check(observed.consultStarts.length === 1, '同会话后续咨询审码判官真实执行完成')
    const rec = bStore.list(rootTask.id)[0]
    check(rec?.status === 'done' && rec?.grant === 'add_consultant', 'borrows.json 准确记录 done 与 grant=add_consultant')
  }

  console.log('\n4. 端到端人工拒绝借调：不建子单、明确回灌拒因：')
  {
    const dir = path.join(tmpDir, 'e2e-reject')
    fs.mkdirSync(dir, { recursive: true })
    const store = new TaskStore(dir)
    const bStore = new borrowMod.BorrowStore(dir)
    const agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', subordinates: ['ag_sub'] },
      { id: 'ag_sub', name: 'H基米', backend: 'agy' },
      { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true }
    ]
    let spawnedJudge = false
    let rejectFeedback = ''
    let svcRef = null
    const agyBackend = {
      id: 'agy',
      label: 'MockAgy',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ mcpEndpoint, turn, events }) {
        let activeTurn = turn
        events.onSessionId?.('sess_rej', turn)
        await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '审码判官', mode: 'readonly', prompt: '审码' }, 1)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '申请借调中' }, turn)
          events.onTurnEnd({ ok: true, response: '申请借调中' }, turn)
        })
        return {
          sessionId: 'sess_rej',
          turnScoped: true,
          async send(content, t2) {
            activeTurn = t2
            rejectFeedback = content
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '收到拒绝，改由自己完成。' }, activeTurn)
              events.onTurnEnd({ ok: true, response: '收到拒绝，改由自己完成。' }, activeTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const codexBackend = {
      id: 'codex', label: 'MockCodex', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ turn, events }) {
        spawnedJudge = true
        queueMicrotask(() => { events.onTurnEnd({ ok: true, response: 'should not run' }, turn) })
        return { sessionId: 'x', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner = new TaskRunner(store, new Map([['agy', agyBackend], ['codex', codexBackend]]), () => ({
      concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, borrowEnabled: true, maxBorrowsPerTask: 3
    }))
    runner.attachTeam(() => agents)
    const svc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: (t) => runner.enqueue(t),
      cancelTask: (id) => runner.cancel(id),
      hasUiClient: () => true,
      onApprovalRequest: (batch) => {
        setTimeout(() => {
          svcRef.resolveApprovalBatch({
            batchId: batch.batchId,
            decisions: batch.items.map((item) => ({ itemId: item.itemId, approved: false, note: '这次自己审即可' })),
            reason: 'reject_all'
          })
        }, 20)
      },
      pollIntervalMs: 20
    })
    svcRef = svc
    runner.attachBorrowService(svc)
    const rootTask = store.create({ title: '测试拒绝借调', prompt: 'p', workdir: dir, backend: 'agy', agentId: 'ag_lead' })
    runner.enqueue(rootTask)
    const done = await waitForStatus(store, rootTask.id, ['done', 'failed', 'cancelled'])
    check(done.status === 'done' && !spawnedJudge, '用户拒绝后零子单启动且领队正常收尾')
    check(rejectFeedback.includes('编外借调未批准') && rejectFeedback.includes('这次自己审即可'), '回灌清晰告知拒因与备注')
    check(bStore.list(rootTask.id)[0]?.status === 'rejected', 'borrows.json 记录 status=rejected')
  }

  console.log('\n4b. 借调回灌撞上后台等待触顶：保留会话、不自动重试：')
  {
    const dir = path.join(tmpDir, 'e2e-capped')
    fs.mkdirSync(dir, { recursive: true })
    const store = new TaskStore(dir)
    const agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', subordinates: [] },
      { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true }
    ]
    let starts = 0
    let closes = 0
    let svcRef = null
    const agyBackend = {
      id: 'agy', label: 'MockAgy', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ mcpEndpoint, turn, events }) {
        starts++
        events.onSessionId?.('sess_cap', turn)
        await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '审码判官', mode: 'readonly', prompt: '审码' }, 1)
        queueMicrotask(() => events.onTurnEnd({ ok: true, response: '申请借调中' }, turn))
        return {
          sessionId: 'sess_cap', turnScoped: true,
          async send(_content, t2) {
            queueMicrotask(() => events.onTurnEnd({ ok: false, response: '', error: '后台等待达到上限', endReason: 'background-wait-capped' }, t2))
          },
          async stop() {},
          async close() { closes++ }
        }
      }
    }
    const runner = new TaskRunner(store, new Map([['agy', agyBackend], ['codex', { ...agyBackend, id: 'codex' }]]), () => ({
      concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, borrowEnabled: true, maxBorrowsPerTask: 3
    }))
    runner.attachTeam(() => agents)
    const svc = new borrowMod.BorrowService({
      store: new borrowMod.BorrowStore(dir), taskStore: store, getAgents: () => agents, listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input), enqueueTask: (t) => runner.enqueue(t), cancelTask: (id) => runner.cancel(id),
      hasUiClient: () => true,
      onApprovalRequest: (batch) => setTimeout(() => svcRef.resolveApprovalBatch({
        batchId: batch.batchId, decisions: batch.items.map((item) => ({ itemId: item.itemId, approved: false })), reason: 'reject_all'
      }), 20),
      pollIntervalMs: 20
    })
    svcRef = svc
    runner.attachBorrowService(svc)
    const rootTask = store.create({ title: '借调回灌触顶', prompt: 'p', workdir: dir, backend: 'agy', agentId: 'ag_lead' })
    runner.enqueue(rootTask)
    const done = await waitForStatus(store, rootTask.id, ['done', 'failed', 'cancelled'])
    await wait(100)
    check(done.status === 'failed' && String(done.error).includes('后台等待达到上限'), '触顶原因落到任务失败信息')
    check(closes === 0, `后台任务可能仍在跑，会话不得关闭（关闭 ${closes} 次）`)
    check(starts === 1 && !runner.hasPendingRetry(rootTask.id), '触顶不自动重试')
    await runner.shutdown()
  }

  console.log('\n5. 端到端 edit 借调（真实 git 隔离 worktree）+ grant=add_subordinate + 自动审核合入：')
  {
    const dir = path.join(tmpDir, 'e2e-edit')
    const repo = path.join(dir, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.email', 'smoke@agentdeck.local')
    git(repo, 'config', 'user.name', 'AgentDeck Smoke')
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')

    const store = new TaskStore(dir)
    const bStore = new borrowMod.BorrowStore(dir)
    const revStore = new evolutionMod.AgentRevisionStore(dir)
    const wRevStore = new evolutionMod.WorkerReviewStore(dir)
    let agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', role: '领队', subordinates: ['ag_sub'] },
      { id: 'ag_sub', name: 'H基米', backend: 'agy' },
      { id: 'ag_kernel', name: '内核工程师', backend: 'codex', role: '内核' }
    ]
    const teamEvolution = new evolutionMod.TeamEvolutionService({
      getAgents: () => agents,
      commitAgents: (next) => { agents = next; return agents },
      reviewStore: wRevStore,
      revisionStore: revStore,
      newId: () => `ag_gen_${Date.now()}`
    })

    let editChildWorktree = null
    let reviewedPass = false
    let svcRef = null

    const agyBackend = {
      id: 'agy', label: 'MockAgy', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ mcpEndpoint, turn, events }) {
        let activeTurn = turn
        events.onSessionId?.('sess_edit_lead', turn)
        const req = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', {
          to: '内核工程师',
          mode: 'edit',
          reason: '需要修改核心文件',
          prompt: '在仓库新增 borrowed.txt 写入 ok'
        }, 1)
        check(!req.isError && req.payload?.mode === 'edit', '成功登记 edit 模式编外借调')
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '等待审批改代码借调' }, turn)
          events.onTurnEnd({ ok: true, response: '等待审批改代码借调' }, turn)
        })
        return {
          sessionId: 'sess_edit_lead',
          turnScoped: true,
          async send(content, t2) {
            activeTurn = t2
            if (content.includes('【系统】队员执行结果汇报')) {
              const rev = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '借调改代码验收通过' }, 2)
              reviewedPass = !rev.isError && rev.payload?.ok === true && rev.payload?.merge?.status === 'merged'
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '借调代码已审核合入。' }, activeTurn)
                events.onTurnEnd({ ok: true, response: '借调代码已审核合入。' }, activeTurn)
              })
              return
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: 'done' }, activeTurn)
              events.onTurnEnd({ ok: true, response: 'done' }, activeTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const codexBackend = {
      id: 'codex', label: 'MockCodex', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ taskId, workdir: childDir, turn, events }) {
        const t = store.get(taskId)
        editChildWorktree = t?.worktree
        check(t?.borrow?.mode === 'edit' && t?.borrow?.targetAgentId === 'ag_kernel', 'edit 借调子单正确携带 Task.borrow 元数据')
        fs.writeFileSync(path.join(childDir, 'borrowed.txt'), 'ok-from-borrowed-worker\n')
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已新增 borrowed.txt' }, turn)
          events.onTurnEnd({ ok: true, response: '已新增 borrowed.txt' }, turn)
        })
        return { sessionId: `s_ed_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(store, new Map([['agy', agyBackend], ['codex', codexBackend]]), () => ({
      concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, autoMergeToBase: true, borrowEnabled: true, maxBorrowsPerTask: 3
    }))
    runner.attachTeam(() => agents)
    runner.attachTeamEvolution(teamEvolution)
    const svc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: (t) => runner.enqueue(t),
      cancelTask: (id) => runner.cancel(id),
      hasUiClient: () => true,
      grantRelation: async ({ leaderId, targetId, relation }) => {
        const res = await teamEvolution.grantRelation(leaderId, targetId, relation)
        return res.ok ? { ok: true } : { ok: false, error: res.error }
      },
      onApprovalRequest: (batch) => {
        setTimeout(() => {
          svcRef.resolveApprovalBatch({
            batchId: batch.batchId,
            decisions: batch.items.map((item) => ({ itemId: item.itemId, approved: true, grant: 'add_subordinate' })),
            reason: 'manual'
          })
        }, 25)
      },
      pollIntervalMs: 20
    })
    svcRef = svc
    runner.attachBorrowService(svc)

    const rootTask = store.create({ title: '测试改代码借调', prompt: '借内核工程师改代码', workdir: repo, backend: 'agy', agentId: 'ag_lead' })
    runner.enqueue(rootTask)
    const done = await waitForStatus(store, rootTask.id, ['done', 'failed', 'cancelled'])
    check(done.status === 'done', 'edit 借调全流程收尾 done')
    check(Boolean(editChildWorktree?.path) && editChildWorktree.path !== repo, 'edit 借调子单在独立隔离 worktree 中执行')
    check(reviewedPass && fs.existsSync(path.join(repo, 'borrowed.txt')), 'edit 借调纳入 DelegationSession 审核 pass 并自动合入主分支')
    check(agents.find((a) => a.id === 'ag_lead')?.subordinates?.includes('ag_kernel'), '批准并加入名下队员已落盘生效')
    check(bStore.list(rootTask.id)[0]?.status === 'done', 'edit 借调子单完成后 borrows.json 同步落盘为 done')
  }

  console.log('\n6. 取消联动、重启恢复、删单清理与 TaskStore 迁移守卫：')
  {
    const dir = path.join(tmpDir, 'lifecycle')
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true })
    const bStore = new borrowMod.BorrowStore(dir)
    const store = new TaskStore(dir)
    let closedBatchId = null
    const svc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => [
        { id: 'ag_lead', name: 'N基米', backend: 'agy' },
        { id: 'ag_judge', name: '审码判官', backend: 'codex', sharedWorkspace: true }
      ],
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: () => {},
      cancelTask: async () => {},
      hasUiClient: () => true,
      onApprovalClosed: (id) => { closedBatchId = id }
    })
    const parent = store.create({ title: '取消测试', prompt: 'p', workdir: dir, backend: 'agy', agentId: 'ag_lead' })
    const pendingPromise = svc.executeBatch({
      parentTaskId: parent.id,
      calls: [{ to: '审码判官', mode: 'readonly', prompt: '审码' }],
      isActive: () => true
    })
    await wait(20)
    check(svc.listPendingBatches().length === 1, '挂起审批条期间 listPendingBatches 返回 1 批')
    await svc.cancelForParent(parent.id)
    const cancelOutcome = await pendingPromise
    check(Boolean(closedBatchId) && cancelOutcome.abandoned === true && svc.listPendingBatches().length === 0, 'cancelForParent 立即关闭挂起审批并解除等待')

    // 重启恢复残留 pending_approval / running
    bStore.upsert({
      id: 'brw_orphan_1', parentTaskId: parent.id, leaderName: 'N基米', targetAgentId: 'ag_judge',
      targetName: '审码判官', targetBackend: 'codex', workdir: dir, mode: 'readonly', prompt: 'p',
      status: 'pending_approval', createdAt: 1, updatedAt: 1
    })
    const recList = svc.recover()
    check(recList.some((r) => r.id === 'brw_orphan_1' && r.status === 'cancelled'), 'recover() 自动把重启残留 pending_approval 标为 cancelled')
    const deleted = svc.deleteForTasks([parent.id])
    check(deleted.length >= 2 && svc.list(parent.id).length === 0, 'deleteForTasks 级联清空父任务关联借调记录')

    // Task.borrow 磁盘迁移守卫 + parseTaskCreate 禁伪造
    let spoofRejected = false
    try { validationMod.parseTaskCreate({ title: 'x', prompt: 'y', borrow: { borrowId: 'b1', parentTaskId: 'p1', mode: 'readonly', targetAgentId: 'a', targetName: 'n', grant: 'once' } }) } catch { spoofRejected = true }
    check(spoofRejected, 'parseTaskCreate 拒绝外部直接伪造 Task.borrow 字段')

    const migDir = path.join(tmpDir, 'migrate-borrow')
    fs.mkdirSync(path.join(migDir, 'tasks'), { recursive: true })
    fs.writeFileSync(path.join(migDir, 'tasks', 'tasks.json'), JSON.stringify({
      schemaVersion: 1,
      tasks: [
        {
          id: 't_ok', title: 'ok', prompt: 'p', workdir: '', backend: 'codex', status: 'done', createdAt: 1, eventCount: 0,
          borrow: { borrowId: 'brw_1', parentTaskId: 't_p', mode: 'readonly', targetAgentId: 'ag_judge', targetName: '审码判官', grant: 'once' }
        },
        {
          id: 't_bad', title: 'bad', prompt: 'p', workdir: '', backend: 'codex', status: 'done', createdAt: 2, eventCount: 0,
          borrow: { borrowId: 'brw_2', mode: 'invalid_mode' }
        }
      ]
    }))
    const migStore = new TaskStore(migDir)
    check(
      sharedBorrow.isTaskBorrowMeta(migStore.get('t_ok')?.borrow)
      && migStore.get('t_ok')?.borrow?.targetName === '审码判官'
      && migStore.get('t_bad')?.borrow === undefined,
      'TaskStore 迁移保留合法 Task.borrow 元数据并剥除残缺数据'
    )
  }

  console.log('\n7. Issue 级临时队员（一次审批、本 Issue 免再批、跨阶段接力沿用、跨 Issue 隔离、只读防越权与权限升级）：')
  {
    const dir = path.join(tmpDir, 'issue-temp-member')
    const repo = path.join(dir, 'repo')
    fs.mkdirSync(repo, { recursive: true })
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'user.email', 'smoke@agentdeck.local')
    git(repo, 'config', 'user.name', 'AgentDeck Smoke')
    fs.writeFileSync(path.join(repo, 'README.md'), 'init\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')

    const store = new TaskStore(dir)
    const bStore = new borrowMod.BorrowStore(dir)
    const agents = [
      { id: 'ag_lead', name: 'N基米', backend: 'agy', role: '领队', subordinates: ['ag_sub'] },
      { id: 'ag_sub', name: 'H基米', backend: 'agy' },
      { id: 'ag_kernel', name: '内核工程师', backend: 'codex', role: '内核' },
      { id: 'ag_arch', name: '架构师', backend: 'codex', role: '架构' }
    ]

    const obs = {
      approvalBatches: [],
      stage2SystemPrompt: '',
      archDispatchedChildren: [],
      otherIssueDispatchError: '',
      reuseBorrowResp: null,
      ctxAfterEditBorrow: null
    }
    let svcRef = null

    const agyBackend = {
      id: 'agy', label: 'MockAgy', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ taskId, systemPrompt, mcpEndpoint, turn, events }) {
        const cur = store.get(taskId)
        let activeTurn = turn
        events.onSessionId?.(`sess_${taskId}`, turn)

        if (cur?.title === 'Issue1-阶段1') {
          // 1) 申请借调内核工程师（edit），同时申请借调架构师（readonly）
          const r1 = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '内核工程师', mode: 'edit', prompt: '写 file1.txt' }, 1)
          const r2 = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '架构师', mode: 'readonly', prompt: '初次只读核查' }, 2)
          check(!r1.isError && r1.payload?.requiresApproval === true && !r2.isError && r2.payload?.requiresApproval === true, '首次借调内核工程师(edit)与架构师(readonly)均须审批')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '已申请首次借调' }, turn)
            events.onTurnEnd({ ok: true, response: '已申请首次借调' }, turn)
          })
          let step = 0
          return {
            sessionId: `sess_${taskId}`,
            turnScoped: true,
            async send(content, nextTurn) {
              activeTurn = nextTurn
              step++
              if (content.includes('【系统·编外借调结果】') && step === 1) {
                // 收到架构师只读结果 + 内核工程师在途提醒；此时验证 context 已把两人列为本 Issue 临时队员
                const ctx = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 10)
                obs.ctxAfterEditBorrow = ctx.payload
                // 复用架构师只读临时资格再调一次 borrow_worker(readonly) → 应免审批直接执行
                obs.reuseBorrowResp = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '架构师', mode: 'readonly', prompt: '再次只读复核' }, 11)
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: '等待 edit 子单并复用只读临时队员' }, activeTurn)
                  events.onTurnEnd({ ok: true, response: '等待 edit 子单并复用只读临时队员' }, activeTurn)
                })
                return
              }
              if (content.includes('【系统】队员执行结果汇报') && content.includes('file1.txt')) {
                // 审核 pass #1，并直接用 agentdeck_dispatch_worker 派发内核工程师（改代码）和架构师（只读防越权），均应免审批！
                await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: 'file1 ok' }, 20)
                const d1 = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: '内核工程师', prompt: '写 file2.txt' }, 21)
                const d2 = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: '架构师', prompt: '只读核查 file2' }, 22)
                check(!d1.isError && d1.payload?.accepted === true, '同会话无需再次审批即可直接 dispatch_worker 给本 Issue 临时队员（内核工程师）')
                check(!d2.isError && d2.payload?.accepted === true && d2.payload?.isolatedWorktree === false, '只读临时队员直接 dispatch_worker 自动落共享只读（isolatedWorktree=false），绝不静默越权建树')
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: '已直接派发临时队员' }, activeTurn)
                  events.onTurnEnd({ ok: true, response: '已直接派发临时队员' }, activeTurn)
                })
                return
              }
              if (content.includes('【系统】队员执行结果汇报') && content.includes('file2.txt')) {
                await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 2, verdict: 'pass', note: 'file2 ok' }, 30)
                await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 3, verdict: 'pass', note: 'arch ro ok' }, 31)
                // 测试只读临时队员升级为 edit：必须触发一次升级审批（upgradeFromReadonly=true）
                const upg = await mcpCall(mcpEndpoint, 'agentdeck_borrow_worker', { to: '架构师', mode: 'edit', prompt: '升级后写 arch-edit.txt' }, 32)
                check(!upg.isError && upg.payload?.requiresApproval === true && upg.payload?.upgradeFromReadonly === true, '只读临时队员申请升级 edit 须走人工升级审批')
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: '申请架构师升级 edit' }, activeTurn)
                  events.onTurnEnd({ ok: true, response: '申请架构师升级 edit' }, activeTurn)
                })
                return
              }
              if (content.includes('【系统】队员执行结果汇报') && content.includes('arch-edit.txt')) {
                await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 4, verdict: 'pass', note: 'arch edit ok' }, 40)
                queueMicrotask(() => {
                  events.onEvent({ ts: Date.now(), kind: 'final', text: '阶段1全闭环完成' }, activeTurn)
                  events.onTurnEnd({ ok: true, response: '阶段1全闭环完成' }, activeTurn)
                })
                return
              }
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '继续' }, activeTurn)
                events.onTurnEnd({ ok: true, response: '继续' }, activeTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }

        if (cur?.title === 'Issue1-阶段2') {
          obs.stage2SystemPrompt = systemPrompt || ''
          // 同 Issue 阶段2 首回合免审批直接派给内核工程师
          const dStage2 = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: '内核工程师', prompt: '写 stage2.txt' }, 1)
          check(!dStage2.isError && dStage2.payload?.accepted === true, '同 Issue 跨阶段接力首回合即可免审批直接 dispatch_worker 给临时队员')
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '阶段2已派单' }, turn)
            events.onTurnEnd({ ok: true, response: '阶段2已派单' }, turn)
          })
          return {
            sessionId: `sess_${taskId}`,
            turnScoped: true,
            async send(_c, nextTurn) {
              await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: 'stage2 ok' }, 2)
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '阶段2完成' }, nextTurn)
                events.onTurnEnd({ ok: true, response: '阶段2完成' }, nextTurn)
              })
            },
            async stop() {},
            async close() {}
          }
        }

        // 另一个独立 Issue：不应继承 Issue1 的临时队员
        const otherCtx = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 1)
        const hasKernelInSubs = otherCtx.payload?.delegation?.subordinates?.some((s) => s.name === '内核工程师')
        const hasKernelInBorrow = otherCtx.payload?.borrow?.availableAgents?.some((a) => a.name === '内核工程师')
        check(!hasKernelInSubs && hasKernelInBorrow, '跨 Issue 严格隔离：新 Issue 不继承旧 Issue 的临时队员')
        const badDisp = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: '内核工程师', prompt: '跨 issue 偷派' }, 2)
        obs.otherIssueDispatchError = badDisp.isError ? String(badDisp.payload?.error ?? 'rejected') : ''
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '新 Issue 检查完毕' }, turn)
          events.onTurnEnd({ ok: true, response: '新 Issue 检查完毕' }, turn)
        })
        return { sessionId: `sess_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const codexBackend = {
      id: 'codex', label: 'MockCodex', supportsResume: true, systemPromptMode: 'native', delegationTransport: 'mcp',
      probe: async () => ({ ok: true, detail: 'ok' }),
      async start({ taskId, workdir: childDir, systemPrompt, prompt, turn, events }) {
        const t = store.get(taskId)
        if (t?.agentId === 'ag_arch' && prompt.includes('只读核查 file2')) {
          obs.archDispatchedChildren.push({ worktree: t.worktree, systemPrompt: systemPrompt || '', borrowMode: t.borrow?.mode })
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '架构师只读复核完成' }, turn)
            events.onTurnEnd({ ok: true, response: '架构师只读复核完成' }, turn)
          })
          return { sessionId: `s_arch_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        const matchFile = prompt.match(/写\s+([a-z0-9._-]+\.txt)/i)
        if (matchFile && t?.worktree?.path) {
          fs.writeFileSync(path.join(childDir, matchFile[1]), `written-by-${t.agentId}\n`)
          const msg = `已写入 ${matchFile[1]}`
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: msg }, turn)
            events.onTurnEnd({ ok: true, response: msg }, turn)
          })
          return { sessionId: `s_ed_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
        }
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '只读核查完成' }, turn)
          events.onTurnEnd({ ok: true, response: '只读核查完成' }, turn)
        })
        return { sessionId: `s_ro_${taskId}`, turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(store, new Map([['agy', agyBackend], ['codex', codexBackend]]), () => ({
      concurrency: 3, workerConcurrency: 3, mode: 'yolo', notify: false, autoMergeToBase: true, borrowEnabled: true, maxBorrowsPerTask: 3
    }))
    runner.attachTeam(() => agents)
    const svc = new borrowMod.BorrowService({
      store: bStore,
      taskStore: store,
      getAgents: () => agents,
      listBackends: () => ['agy', 'codex'],
      createReadonlyTask: (input) => store.create(input),
      enqueueTask: (t) => runner.enqueue(t),
      cancelTask: (id) => runner.cancel(id),
      hasUiClient: () => true,
      onApprovalRequest: (batch) => {
        obs.approvalBatches.push(batch)
        // 统一仅用 grant='once'（仅本 Issue 临时队员，不改全局编制）
        setTimeout(() => {
          svcRef.resolveApprovalBatch({
            batchId: batch.batchId,
            decisions: batch.items.map((item) => ({ itemId: item.itemId, approved: true, grant: 'once' })),
            reason: 'manual'
          })
        }, 25)
      },
      pollIntervalMs: 20
    })
    svcRef = svc
    runner.attachBorrowService(svc)

    // 跑 Issue 1 阶段 1
    const stage1 = store.create({ title: 'Issue1-阶段1', prompt: '阶段1', workdir: repo, backend: 'agy', agentId: 'ag_lead', issueId: 'iss_temp_1' })
    runner.enqueue(stage1)
    const done1 = await waitForStatus(store, stage1.id, ['done', 'failed', 'cancelled'])
    check(done1.status === 'done', 'Issue1 阶段1（首次批准 + 免批派单 + 只读复核 + 升级审批）全流程 done')
    check(!agents.find((a) => a.id === 'ag_lead')?.subordinates?.includes('ag_kernel'), 'grant=once 不修改全局永久编制')
    check(obs.approvalBatches.length === 2, `全程仅触发 2 次审批（首次借调 1 批 + 架构师升级 edit 1 批，实际 ${obs.approvalBatches.length} 批）`)
    check(obs.approvalBatches[1]?.items?.[0]?.upgradeFromReadonly === true, '第 2 批升级审批条携带 upgradeFromReadonly=true 标识')
    check(obs.reuseBorrowResp && !obs.reuseBorrowResp.isError && obs.reuseBorrowResp.payload?.requiresApproval === false && obs.reuseBorrowResp.payload?.reusedIssueMember === true, '对已获批只读临时队员再调 borrow_worker(readonly) 免审批复用')
    check(
      obs.ctxAfterEditBorrow?.delegation?.subordinates?.some((s) => s.name === '内核工程师' && s.temporaryForIssue === true && s.borrowMode === 'edit')
      && obs.ctxAfterEditBorrow?.borrow?.temporaryMembers?.length === 2
      && !obs.ctxAfterEditBorrow?.borrow?.availableAgents?.some((a) => a.name === '内核工程师')
      && obs.ctxAfterEditBorrow?.borrow?.availableAgents?.some((a) => a.name === '架构师' && a.alreadyBorrowedMode === 'readonly'),
      'agentdeck_context 准确将已批准成员纳入 delegation.subordinates 与 temporaryMembers，且仅留可升级成员在 availableAgents'
    )
    check(
      obs.archDispatchedChildren.length === 1
      && !obs.archDispatchedChildren[0].worktree
      && obs.archDispatchedChildren[0].borrowMode === 'readonly'
      && obs.archDispatchedChildren[0].systemPrompt.includes('共享只读协作工作区'),
      '只读临时队员经 dispatch_worker 派发时强制保持共享只读契约、零 worktree'
    )
    check(
      fs.existsSync(path.join(repo, 'file1.txt'))
      && fs.existsSync(path.join(repo, 'file2.txt'))
      && fs.existsSync(path.join(repo, 'arch-edit.txt')),
      'file1.txt、免审批的 file2.txt 与升级后的 arch-edit.txt 全部合入主分支'
    )

    // 校验 borrows.json 重载后 Issue 临时队员台账持久化完整（且架构师已升级为 edit）
    const reloadedStore = new borrowMod.BorrowStore(dir)
    const reloadedMembers = reloadedStore.listIssueMembers('iss_temp_1', 'ag_lead')
    check(
      reloadedMembers.some((m) => m.targetAgentId === 'ag_kernel' && m.mode === 'edit')
      && reloadedMembers.some((m) => m.targetAgentId === 'ag_arch' && m.mode === 'edit'),
      'borrows.json 重载后完整保留 Issue 临时队员台账且架构师已升级为 edit'
    )

    // 跑同 Issue 阶段 2（continuesFrom stage1）
    const stage2 = store.create({ title: 'Issue1-阶段2', prompt: '阶段2', workdir: repo, backend: 'agy', agentId: 'ag_lead', issueId: 'iss_temp_1', continuesFrom: stage1.id })
    runner.enqueue(stage2)
    const done2 = await waitForStatus(store, stage2.id, ['done', 'failed', 'cancelled'])
    check(done2.status === 'done' && fs.existsSync(path.join(repo, 'stage2.txt')), '同 Issue 阶段 2 免审批派发临时队员并成功合入 stage2.txt')
    check(obs.approvalBatches.length === 2, '阶段 2 全程零新增审批弹窗')
    check(obs.stage2SystemPrompt.includes('内核工程师') && obs.stage2SystemPrompt.includes('本 Issue 临时队员'), '阶段 2 原生 Host Framing 自动列出本 Issue 临时队员')

    // 跑独立新 Issue 2（验证严格隔离）
    const otherIssue = store.create({ title: 'Issue2-独立任务', prompt: '新任务', workdir: repo, backend: 'agy', agentId: 'ag_lead', issueId: 'iss_other_2' })
    runner.enqueue(otherIssue)
    const doneOther = await waitForStatus(store, otherIssue.id, ['done', 'failed', 'cancelled'])
    check(doneOther.status === 'done' && Boolean(obs.otherIssueDispatchError), '新 Issue 直接派单给旧 Issue 临时队员被拒绝（严格按 Issue 隔离）')

    // 删单生命周期：删 stage1 时因 stage2 仍存活不清空 Issue1 临时队员；删完所有 Issue1 任务后清理
    store.delete(stage1.id)
    svc.deleteForTasks([stage1.id])
    check(svc.listIssueMembers('iss_temp_1', 'ag_lead').length === 2, '仅删除同 Issue 旧阶段时保留仍在使用的 Issue 临时队员')
    const allIssue1Ids = store.list().filter((t) => t.issueId === 'iss_temp_1' || t.parentTaskId === stage1.id || t.parentTaskId === stage2.id).map((t) => t.id)
    for (const id of allIssue1Ids) store.delete(id)
    svc.deleteForTasks(allIssue1Ids)
    check(svc.listIssueMembers('iss_temp_1', 'ag_lead').length === 0, '删空整个 Issue 家族后自动清理关联临时队员台账')
  }

  console.log(failures === 0 ? '\n✅ BORROW SMOKE PASSED' : `\n❌ BORROW SMOKE FAILED (${failures} failures)`)
  process.exitCode = failures === 0 ? 0 : 1
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

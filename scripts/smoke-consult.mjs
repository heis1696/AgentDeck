// 新版 1v1 专项咨询（Consult 2.0）专项冒烟：
// 覆盖 Agent.consultants 模型校验、倒计时确认 Broker（零偷跑/悬停暂停/批量单选跳过）、
// 任务下挂只读子单（继承目标人设 + 绑定主任务 workdir）、同任务续聊多轮、单次中止不杀主任务、重启恢复。
// 纯本地、零外部模型 API 调用。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-consult')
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
  sharedConsult,
  agentsMod,
  validationMod,
  consultMod,
  { TaskStore },
  { TaskService },
  { TaskRunner }
] = await Promise.all([
  bundle('src/shared/consult.ts', 'shared-consult.cjs'),
  bundle('src/main/agents.ts', 'agents.cjs'),
  bundle('src/main/ipc-validation.ts', 'ipc-validation.cjs'),
  bundle('src/main/consult-service.ts', 'consult-service.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/task-service.ts', 'task-service.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitForStatus(store, taskId, statuses, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = store.get(taskId)
    if (task && statuses.includes(task.status)) return task
    await wait(20)
  }
  throw new Error(`timeout waiting for ${taskId}, status=${store.get(taskId)?.status}`)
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

async function mcpListTools(endpoint, id = 2) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/list', params: {} })
  return (res.json?.result?.tools ?? []).map((t) => t.name)
}

async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, {
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: args }
  })
  const contentText = res.json?.result?.content?.[0]?.text ?? ''
  return {
    status: res.status,
    isError: res.json?.result?.isError === true,
    payload: contentText ? JSON.parse(contentText) : null
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-smoke-consult-'))

try {
  console.log('[1] 数据模型与校验（Agent.consultants / sharedWorkspace / AppSettings）')
  const normalized = agentsMod.normalizeAgents([
    {
      id: 'ag_lead',
      name: 'Leader',
      backend: 'codex',
      color: '#4f8cff',
      subordinates: ['ag_spec'],
      consultants: ['ag_spec', 'ag_lead', 'ag_forge', 'ag_missing', 'ag_spec', 'ag_sec']
    },
    { id: 'ag_spec', name: 'Spec', backend: 'codex', color: '#0ea5e9', sharedWorkspace: true },
    { id: 'ag_sec', name: 'Sec', backend: 'claude', color: '#10b981', sharedWorkspace: true },
    { id: 'ag_forge', name: '锻造师', backend: 'codex', color: '#8b5cf6' }
  ])
  const lead = normalized.find((a) => a.id === 'ag_lead')
  check(
    Array.isArray(lead?.consultants) && lead.consultants.join(',') === 'ag_spec,ag_sec',
    'normalizeAgents 保留有效 consultants、允许与 subordinates 重叠、剔除自引用/系统角色/不存在项'
  )

  const parsedAgents = validationMod.parseAgents([
    {
      id: 'ag_a',
      name: 'Alpha',
      backend: 'codex',
      color: '#5c72f5',
      consultants: ['ag_b'],
      sharedWorkspace: true,
      thinkingProtocol: 'claude-effort'
    },
    { id: 'ag_b', name: 'Beta', backend: 'claude', color: '#0ea5e9', sharedWorkspace: false }
  ])
  check(
    parsedAgents[0].consultants?.join(',') === 'ag_b'
      && parsedAgents[0].sharedWorkspace === true
      && parsedAgents[0].thinkingProtocol === 'claude-effort'
      && parsedAgents[1].sharedWorkspace === undefined,
    'parseAgents 透传 consultants、sharedWorkspace 与 thinkingProtocol'
  )

  const parsedSettings = validationMod.parseSettingsPatch({
    consultMode: 'confirm',
    consultConfirmSeconds: 5,
    maxConsultsPerTask: 3
  })
  check(
    parsedSettings.consultMode === 'confirm'
      && parsedSettings.consultConfirmSeconds === 5
      && parsedSettings.maxConsultsPerTask === 3,
    'parseSettings 校验 consultMode / consultConfirmSeconds / maxConsultsPerTask'
  )
  check(
    sharedConsult.resolveConsultMode({ consultEnabled: false }) === 'off'
      && sharedConsult.resolveConsultMode({ consultMode: 'confirm', consultEnabled: false }) === 'confirm'
      && sharedConsult.resolveConsultMode({}) === 'confirm',
    'resolveConsultMode 向后兼容旧 consultEnabled 且优先认 consultMode'
  )

  console.log('[2] 端到端：倒计时确认（零偷跑/悬停暂停/批量单选） + 只读子单 + 同任务多轮续聊')
  const workdir = path.join(tmpDir, 'repo')
  fs.mkdirSync(workdir, { recursive: true })
  const store = new TaskStore(path.join(tmpDir, 'data-e2e'))
  const team = [
    {
      id: 'ag_solo',
      name: 'SoloLead',
      backend: 'mock',
      role: '架构师',
      color: '#5c72f5',
      consultants: ['ag_codex', 'ag_sec']
    },
    {
      id: 'ag_noconsult',
      name: 'NoConsultAgent',
      backend: 'mock',
      role: '领队',
      color: '#64748b'
    },
    {
      id: 'ag_codex',
      name: 'CodexSpec',
      backend: 'mock',
      role: '并发专家',
      systemPrompt: 'SPECPERSONA: 专注锁顺序与状态机竞态审视。',
      model: 'gpt-spec-5',
      color: '#0ea5e9',
      sharedWorkspace: true
    },
    {
      id: 'ag_sec',
      name: 'SecSpec',
      backend: 'mock',
      role: '安全顾问',
      systemPrompt: 'SECPERSONA: 专注沙盒边界。',
      color: '#10b981',
      sharedWorkspace: true
    }
  ]

  const observations = {
    soloTools: [],
    noConsultTools: [],
    consultChildSystemPrompt: '',
    consultChildTools: [],
    consultChildWorkdir: '',
    consultChildTurns: 0,
    consultChildSessionIds: new Set(),
    parentReplies: [],
    confirmBatches: [],
    confirmClosed: [],
    updatedRecords: []
  }

  let latestConsultId = ''
  const mockBackend = {
    id: 'mock',
    label: 'Mock',
    delegationTransport: 'mcp',
    systemPromptMode: 'native',
    supportsResume: true,
    async probe() { return { ok: true, detail: 'mock' } },
    async start({ systemPrompt, mcpEndpoint, workdir: cwd, events, turn }) {
      const sid = `sess_${Math.random().toString(36).slice(2, 8)}`
      const isConsultChild = (systemPrompt || '').includes('SPECPERSONA') || (systemPrompt || '').includes('SECPERSONA')
      const isNoConsult = (systemPrompt || '').includes('NoConsultAgent')
      let parentTurn = 1

      if (isConsultChild) {
        observations.consultChildSystemPrompt = systemPrompt || ''
        observations.consultChildWorkdir = cwd || ''
        observations.consultChildTools = mcpEndpoint ? await mcpListTools(mcpEndpoint) : []
        observations.consultChildSessionIds.add(sid)
        observations.consultChildTurns++
        const reply = '第1轮意见：建议前端控制5s倒计时并悬停暂停，主进程保底90s。'
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, turn)
          events.onTurnEnd({ ok: true, response: reply }, turn)
        })
      } else if (isNoConsult) {
        observations.noConsultTools = mcpEndpoint ? await mcpListTools(mcpEndpoint) : []
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'no-consult-done' }, turn)
          events.onTurnEnd({ ok: true, response: 'no-consult-done' }, turn)
        })
      } else {
        observations.soloTools = mcpEndpoint ? await mcpListTools(mcpEndpoint) : []
        const r1 = await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', {
          to: 'CodexSpec',
          reason: '核查并发锁与倒计时时序',
          prompt: '倒计时悬停暂停时怎么避免主进程提前放行？'
        }, 11)
        const r2 = await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', {
          to: 'SecSpec',
          reason: '核查本地文件权限',
          prompt: 'consults.json 需要特殊权限吗？'
        }, 12)
        const text = `requested:${r1.payload?.accepted}/${r2.payload?.accepted}`
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text }, turn)
          events.onTurnEnd({ ok: true, response: text }, turn)
        })
      }

      return {
        sessionId: sid,
        turnScoped: true,
        async send(content, nextTurn) {
          if (isConsultChild) {
            observations.consultChildTurns++
            const reply = '第2轮补充：批量确认应合并单条气泡并支持逐项勾选。'
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, nextTurn)
              events.onTurnEnd({ ok: true, response: reply }, nextTurn)
            })
            return
          }
          parentTurn++
          observations.parentReplies.push(content)
          if (parentTurn === 2) {
            const match = content.match(/consultId:\s*(cns_[a-z0-9_]+)/i)
            latestConsultId = match ? match[1] : ''
            const ctxRes = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 13)
            const activeId = ctxRes.payload?.consult?.activeConsults?.[0]?.consultId || latestConsultId
            const r3 = await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', {
              to: 'CodexSpec',
              consultId: activeId,
              reason: '追问批量合并交互',
              prompt: '同回合2个专员是否应该合并成一张确认条？'
            }, 14)
            const text = `followup:${r3.payload?.accepted}:${activeId}`
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text }, nextTurn)
              events.onTurnEnd({ ok: true, response: text }, nextTurn)
            })
            return
          }
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'all-consult-turns-finished' }, nextTurn)
            events.onTurnEnd({ ok: true, response: 'all-consult-turns-finished' }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }

  let currentConsultMode = 'confirm'
  const runner = new TaskRunner(
    store,
    new Map([['mock', mockBackend]]),
    () => ({
      concurrency: 3,
      workerConcurrency: 3,
      mode: 'yolo',
      notify: false,
      consultMode: currentConsultMode,
      consultConfirmSeconds: 5,
      maxConsultsPerTask: 4
    }),
    () => {},
    { send: () => {} }
  )
  const taskService = new TaskService({ store, defaultBackend: 'mock', getAgent: (id) => team.find((a) => a.id === id) })
  runner.attachTeam(() => team)
  runner.attachTaskService(taskService)

  const consultStore = new consultMod.ConsultStore(path.join(tmpDir, 'data-e2e'))
  const consultService = new consultMod.ConsultService({
    store: consultStore,
    taskStore: store,
    getAgents: () => team,
    createConsultTask: (input) => taskService.createTask({ ...input }, 'meeting'),
    enqueueTask: (t) => runner.enqueue(t),
    followUpTask: (id, content, opts) => runner.followUp(id, content, opts),
    cancelTask: (id) => runner.cancel(id),
    supportsResume: () => true,
    hasUiClient: () => true,
    confirmFallbackMs: 250,
    pollIntervalMs: 20,
    onUpdated: (rec) => observations.updatedRecords.push(rec),
    onConfirmRequest: (batch) => {
      observations.confirmBatches.push(batch)
      if (batch.items.length === 2) {
        // 验证零偷跑：确认前尚未创建任何咨询子单
        const childCountBefore = store.list().filter((t) => t.consult).length
        check(childCountBefore === 0, 'confirm 模式下确认前零偷跑（未创建咨询子单）')
        // 测试悬停暂停：超过 confirmFallbackMs(250ms) 仍不应被兜底误放行
        consultService.setConfirmPaused(batch.batchId, true)
        setTimeout(() => {
          const stillPending = consultService.listPendingBatches().some((b) => b.batchId === batch.batchId)
          check(stillPending, '悬停暂停（setConfirmPaused=true）阻止主进程兜底误放行')
          // 只批准第 1 位（CodexSpec），跳过第 2 位（SecSpec）
          const approved = batch.items.filter((i) => i.targetName === 'CodexSpec').map((i) => i.itemId)
          const rejected = batch.items.filter((i) => i.targetName !== 'CodexSpec').map((i) => i.itemId)
          consultService.resolveConfirmBatch({
            batchId: batch.batchId,
            approvedItemIds: approved,
            rejectedItemIds: rejected,
            reason: 'manual'
          })
        }, 320)
      } else {
        // 第 2 轮续聊确认：立即允许
        setTimeout(() => {
          consultService.resolveConfirmBatch({
            batchId: batch.batchId,
            approvedItemIds: batch.items.map((i) => i.itemId),
            rejectedItemIds: [],
            reason: 'manual'
          })
        }, 30)
      }
    },
    onConfirmClosed: (batchId) => observations.confirmClosed.push(batchId),
    onActionRecorded: (action) => runner.recordConsultAction(action)
  })
  runner.attachConsultService(consultService)

  // 2a: 未配置 consultants 的 Agent 在新版 ConsultService 下绝不暴露 consult 工具
  const noConsultTask = taskService.createTask({ title: 'no-consult', prompt: 'hello', workdir, backend: 'mock', agentId: 'ag_noconsult' })
  runner.enqueue(noConsultTask)
  await waitForStatus(store, noConsultTask.id, ['done', 'failed'])
  check(!observations.noConsultTools.includes('agentdeck_consult_captain'), '未显式配置 consultants 时不暴露咨询工具')

  // 2b: 单兵配置 consultants → 批量确认（1 允许 + 1 跳过）→ 同任务续聊第 2 轮
  const mainTask = taskService.createTask({ title: 'consult-e2e', prompt: 'check lock design', workdir, backend: 'mock', agentId: 'ag_solo' })
  runner.enqueue(mainTask)
  const doneMain = await waitForStatus(store, mainTask.id, ['done', 'failed'])
  check(doneMain.status === 'done' && doneMain.result === 'all-consult-turns-finished', '主任务完成全部咨询与续聊回合')
  check(observations.soloTools.includes('agentdeck_consult_captain'), '单兵 Agent 配置 consultants 后可暴露咨询工具')
  check(observations.confirmBatches.length === 2 && observations.confirmBatches[0].items.length === 2, '同回合 2 位专员合并为 1 条确认批次')
  check(observations.consultChildSystemPrompt.includes('SPECPERSONA'), '只读咨询子单完整继承目标专员人设')
  check(observations.consultChildWorkdir === workdir, '只读咨询子单绑定主任务 workdir')
  check(
    !observations.consultChildTools.includes('agentdeck_dispatch_worker')
      && !observations.consultChildTools.includes('agentdeck_consult_captain')
      && !observations.consultChildTools.includes('agentdeck_memory_upsert'),
    '只读咨询子单不暴露派单/二次咨询/写记忆工具'
  )
  check(
    observations.consultChildTurns === 2 && observations.consultChildSessionIds.size === 1,
    '同任务续聊复用原只读咨询子单会话（同一 sessionId 跑满 2 轮）'
  )

  const persistedList = consultService.list(mainTask.id)
  const codexRec = persistedList.find((c) => c.targetAgentId === 'ag_codex')
  const secRec = persistedList.find((c) => c.targetAgentId === 'ag_sec')
  const consultChildTask = codexRec?.childTaskId ? store.get(codexRec.childTaskId) : undefined
  check(
    consultChildTask?.consult?.consultId === codexRec?.id
      && consultChildTask?.consult?.targetAgentId === 'ag_codex'
      && consultChildTask?.parentTaskId === mainTask.id,
    '咨询子任务完整持久化 Task.consult 元数据与 parentTaskId'
  )
  // 重载磁盘 TaskStore 确认 Task.consult 经 TASK_INDEX_FIELDS 完整保留
  const reloadedStore = new TaskStore(path.join(tmpDir, 'data-e2e'))
  const reloadedChild = codexRec?.childTaskId ? reloadedStore.get(codexRec.childTaskId) : undefined
  check(reloadedChild?.consult?.consultId === codexRec?.id, 'TaskStore 磁盘重载完整保留 Task.consult 元数据')
  check(
    codexRec?.status === 'done'
      && codexRec.rounds.length === 2
      && codexRec.rounds[0].answer?.includes('第1轮意见')
      && codexRec.rounds[1].answer?.includes('第2轮补充'),
    'ConsultRecord 持久化 2 轮清晰 Q&A 答复'
  )
  check(secRec?.status === 'rejected' && observations.parentReplies[0]?.includes('用户跳过了本次咨询'), '被跳过专员标为 rejected 且明确回灌领队')

  console.log('[3] 单次中止咨询不杀主任务 + 重启恢复收口')
  let slowCancelResolve
  const slowBackend = {
    id: 'slow',
    label: 'Slow',
    delegationTransport: 'mcp',
    systemPromptMode: 'native',
    supportsResume: true,
    async probe() { return { ok: true, detail: 'slow' } },
    async start({ systemPrompt, mcpEndpoint, events, turn }) {
      const isChild = (systemPrompt || '').includes('SPECPERSONA')
      if (isChild) {
        // 保持子单挂起等待 cancelConsult 主动终止
        slowCancelResolve = () => {
          events.onTurnEnd({ ok: false, response: '', error: 'cancelled' }, turn)
        }
      } else {
        await mcpCall(mcpEndpoint, 'agentdeck_consult_captain', { to: 'CodexSpec', prompt: 'slow question' }, 21)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: 'asked-slow' }, turn)
          events.onTurnEnd({ ok: true, response: 'asked-slow' }, turn)
        })
      }
      return {
        sessionId: `s_${Math.random().toString(36).slice(2, 8)}`,
        turnScoped: true,
        async send(content, nextTurn) {
          const reply = content.includes('用户中止了本次咨询') ? 'survived-cancel' : 'unexpected'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, nextTurn)
            events.onTurnEnd({ ok: true, response: reply }, nextTurn)
          })
        },
        async stop() { slowCancelResolve?.() },
        async close() { slowCancelResolve?.() }
      }
    }
  }
  const store2 = new TaskStore(path.join(tmpDir, 'data-cancel'))
  const team2 = [
    { id: 'ag_l2', name: 'Lead2', backend: 'slow', color: '#5c72f5', consultants: ['ag_c2'] },
    { id: 'ag_c2', name: 'CodexSpec', backend: 'slow', systemPrompt: 'SPECPERSONA', color: '#0ea5e9', sharedWorkspace: true }
  ]
  const runner2 = new TaskRunner(
    store2,
    new Map([['slow', slowBackend]]),
    () => ({ concurrency: 3, workerConcurrency: 3, mode: 'yolo', notify: false, consultMode: 'auto', maxConsultsPerTask: 3 }),
    () => {},
    { send: () => {} }
  )
  const ts2 = new TaskService({ store: store2, defaultBackend: 'slow', getAgent: (id) => team2.find((a) => a.id === id) })
  runner2.attachTeam(() => team2)
  runner2.attachTaskService(ts2)
  const cs2Store = new consultMod.ConsultStore(path.join(tmpDir, 'data-cancel'))
  let runningConsultId = ''
  const cs2 = new consultMod.ConsultService({
    store: cs2Store,
    taskStore: store2,
    getAgents: () => team2,
    createConsultTask: (input) => ts2.createTask({ ...input }, 'meeting'),
    enqueueTask: (t) => runner2.enqueue(t),
    followUpTask: (id, content, opts) => runner2.followUp(id, content, opts),
    cancelTask: (id) => runner2.cancel(id),
    supportsResume: () => true,
    pollIntervalMs: 20,
    onUpdated: (rec) => {
      if (rec.status === 'running' && rec.childTaskId && !runningConsultId) {
        runningConsultId = rec.id
        setTimeout(() => { void cs2.cancelConsult(rec.id) }, 60)
      }
    }
  })
  runner2.attachConsultService(cs2)
  const tCancel = ts2.createTask({ title: 'cancel-consult-test', prompt: 'run', workdir, backend: 'slow', agentId: 'ag_l2' })
  runner2.enqueue(tCancel)
  const doneCancel = await waitForStatus(store2, tCancel.id, ['done', 'failed'])
  check(doneCancel.status === 'done' && doneCancel.result === 'survived-cancel', '单次中止咨询仅取消子单，主任务照常继续并收尾')
  check(cs2.get(runningConsultId)?.status === 'cancelled', '被中止的咨询记录状态落为 cancelled')

  // 恢复收口测试
  const recoverDir = path.join(tmpDir, 'data-recover')
  const stRec = new consultMod.ConsultStore(recoverDir)
  stRec.upsert({
    id: 'cns_zombie_1',
    parentTaskId: 't_p',
    sourceAgentName: 'Lead',
    targetAgentId: 'ag_c',
    targetAgentName: 'Spec',
    targetBackend: 'codex',
    targetColor: '#0ea5e9',
    status: 'pending_confirm',
    rounds: [{ round: 1, question: 'q', status: 'pending_confirm', startedAt: Date.now() }],
    createdAt: Date.now(),
    updatedAt: Date.now()
  })
  const stRecReloaded = new consultMod.ConsultStore(recoverDir)
  const recovered = stRecReloaded.recoverRunning()
  check(recovered.length === 1 && stRecReloaded.get('cns_zombie_1')?.status === 'cancelled', 'ConsultStore.recoverRunning 重启收口 pending_confirm 为 cancelled')

  // Batch 1：咨询子单 429 自动重试感知 + deleteForTasks 删后防复活
  {
    const b1Dir = path.join(tmpDir, 'data-batch1')
    const b1Store = new TaskStore(b1Dir)
    const b1ConsultStore = new consultMod.ConsultStore(b1Dir)
    const retrying = new Set()
    const b1Agents = [
      { id: 'ag_b1_l', name: 'LeadB1', backend: 'codex', consultants: ['ag_b1_s'] },
      { id: 'ag_b1_s', name: 'SpecB1', backend: 'codex', color: '#0ea5e9', sharedWorkspace: true }
    ]
    let createdChildId = ''
    const b1Svc = new consultMod.ConsultService({
      store: b1ConsultStore,
      taskStore: b1Store,
      getAgents: () => b1Agents,
      createConsultTask: (input) => {
        const t = b1Store.create(input)
        createdChildId = t.id
        return t
      },
      enqueueTask: () => {},
      followUpTask: async () => ({ ok: true, finalText: '' }),
      cancelTask: async (id) => { b1Store.updateIf(id, {}, { status: 'cancelled', endedAt: Date.now() }) },
      hasPendingRetry: (id) => retrying.has(id),
      supportsResume: () => true,
      pollIntervalMs: 20
    })
    const parentB1 = b1Store.create({ title: 'b1-parent', prompt: 'p', workdir, backend: 'codex', agentId: 'ag_b1_l' })
    const batchPromise = b1Svc.executeBatch({
      sourceTaskId: parentB1.id,
      sourceAgentId: 'ag_b1_l',
      calls: [{ to: 'SpecB1', prompt: '检查重试退避' }],
      consultMode: 'auto'
    })
    await wait(30)
    retrying.add(createdChildId)
    b1Store.update(createdChildId, { status: 'failed', error: 'HTTP 429' })
    await wait(70)
    check(b1Svc.list(parentB1.id)[0]?.status === 'running', 'Batch 1：咨询子单 429 重试退避期不被误判失败')
    retrying.delete(createdChildId)
    b1Store.update(createdChildId, { status: 'done', result: '重试后专员意见', error: undefined })
    const b1Ans = await batchPromise
    check(b1Ans.length === 1 && !b1Ans[0].skipped && b1Ans[0].text.includes('重试后专员意见'), 'Batch 1：咨询子单重试成功后正常回灌意见')

    // 删除防复活
    const parentDel = b1Store.create({ title: 'b1-del', prompt: 'p', workdir, backend: 'codex', agentId: 'ag_b1_l' })
    const delPromise = b1Svc.executeBatch({
      sourceTaskId: parentDel.id,
      sourceAgentId: 'ag_b1_l',
      calls: [{ to: 'SpecB1', prompt: '运行中删除' }],
      consultMode: 'auto'
    })
    await wait(30)
    const delChildId = createdChildId
    b1Svc.deleteForTasks([parentDel.id])
    b1Store.update(delChildId, { status: 'done', result: '晚到咨询意见' })
    await delPromise
    check(b1Svc.list(parentDel.id).length === 0, 'Batch 1：deleteForTasks 后异步回调不会将已删咨询记录重新写活')
  }

  await runner.shutdown()
  await runner2.shutdown()
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.error(`\nsmoke-consult FAILED (${failures} failures)`)
  process.exit(1)
}
console.log('\nsmoke-consult PASSED')

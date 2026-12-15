// MCP 委派与平台认知专项冒烟（纯本地、不调外部模型 API）：
// 覆盖：Streamable HTTP 握手/鉴权/DELETE 保活、动态 tools/list 与角色隔离、
// 同步拒单回合内自纠、正文 XML 零误触、超长报告分页 agentdeck_read_report、
// agentdeck_submit_review / agentdeck_record_round / agentdeck_handoff_phase、
// 常驻会话 followUp Token 闲置拒绝与重绑、逃生开关 AGENTDECK_DELEGATION_TRANSPORT=prompt、
// 权限自动放行与 Host Framing 渲染卫生。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-mcp-delegation')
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

const [{ TaskStore }, { TaskRunner }, mcpMod, promptsMod, { createClaudeBackend }, { createCodexBackend }, { createZcodeBackend }, { createAgyBackend }] = await Promise.all([
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/runner.ts', 'runner.cjs'),
  bundle('src/main/mcp-delegation-server.ts', 'mcp-server.cjs'),
  bundle('src/main/prompts/index.ts', 'prompts.cjs'),
  bundle('src/main/backends/claude.ts', 'claude.cjs'),
  bundle('src/main/backends/codex.ts', 'codex.cjs'),
  bundle('src/main/backends/zcode.ts', 'zcode.cjs'),
  bundle('src/main/backends/agy.ts', 'agy.cjs')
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
    await wait(30)
  }
  throw new Error(`timeout waiting for ${taskId} to reach ${statuses.join('/')}, current=${store.get(taskId)?.status}`)
}

async function mcpPost(endpoint, body, tokenOverride) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(tokenOverride === null ? {} : { Authorization: `Bearer ${tokenOverride ?? endpoint.token}` })
    },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null }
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

// ================= 1. 后端能力声明与工具识别 =================
console.log('1. 后端能力声明与内部工具识别：')
{
  const claude = createClaudeBackend()
  const codex = createCodexBackend()
  const zcode = createZcodeBackend(() => ({ nodePath: '', zcodePath: '' }))
  const agy = createAgyBackend()
  check(claude.systemPromptMode === 'native' && claude.delegationTransport === 'mcp', 'claude 声明 systemPromptMode=native + delegationTransport=mcp')
  check(codex.systemPromptMode === 'native' && codex.delegationTransport === 'mcp', 'codex 声明 systemPromptMode=native + delegationTransport=mcp')
  check(zcode.systemPromptMode === 'fallback' && zcode.delegationTransport === 'mcp', 'zcode 声明 systemPromptMode=fallback + delegationTransport=mcp')
  check(agy.systemPromptMode === 'native' && agy.delegationTransport === 'mcp', 'agy 声明 systemPromptMode=native + delegationTransport=mcp')
  check(mcpMod.isAgentDeckMcpToolName('agentdeck_dispatch_worker'), '裸内部工具名识别')
  check(mcpMod.isAgentDeckMcpToolName('mcp__agentdeck__agentdeck_dispatch_worker'), 'Claude 前缀内部工具名识别')
  check(mcpMod.isAgentDeckMcpToolName('mcp_agentdeck_agentdeck_context'), 'Antigravity (agy) 前缀内部工具名识别')
  check(mcpMod.isAgentDeckMcpToolName('agentdeck:agentdeck_context'), '冒号前缀内部工具名识别')
  check(!mcpMod.isAgentDeckMcpToolName('Bash') && !mcpMod.isAgentDeckMcpToolName('mcp__github__list_issues'), '普通外部工具不误判为内部工具')
}

// ================= 2. Host Framing 与 MCP 文案渲染卫生 =================
console.log('2. Host Framing 与 MCP 文案卫生：')
{
  const lead = { id: 'ag_l', name: 'Lead', backend: 'claude', role: '领队', systemPrompt: '你是架构领队。', subordinates: ['ag_w1', 'ag_w2'] }
  const w1 = { id: 'ag_w1', name: 'Worker1', backend: 'codex', role: '后端工程师', note: '擅长状态机' }
  const w2 = { id: 'ag_w2', name: 'Worker2', backend: 'zcode', role: '审码员', sharedWorkspace: true }
  const peer = { id: 'ag_p', name: 'PeerCap', backend: 'claude', role: '队长', subordinates: [] }
  const team = [lead, w1, w2, peer]

  const framing = promptsMod.buildHostFraming({
    agent: lead, team, roleKind: 'leader', workspaceKind: 'main-workspace', transport: 'mcp', canHandoff: true, maxRounds: 6
  })
  check(framing.includes('AgentDeck') && framing.includes('原生工具') && framing.includes('agentdeck_context'), 'Host Framing 明确平台定位、原生能力分工与抗压缩自查工具')
  check(framing.includes('agentdeck_dispatch_worker') && framing.includes('Worker1') && framing.includes('PeerCap'), 'Host Framing MCP 段含队员与咨询队长')
  check(!framing.includes('<delegate') && !framing.includes('<continue'), 'MCP 模式 Host Framing 零 XML 协议标记')

  const mcpBlock = promptsMod.buildMcpDelegationBlock(lead, team)
  check(mcpBlock.includes('agentdeck_dispatch_worker') && mcpBlock.includes('agentdeck_consult_captain') && !mcpBlock.includes('<delegate'), 'MCP 派发块零 XML 标记')
  check(!promptsMod.MCP_CONTINUE_BLOCK.includes('<continue') && promptsMod.MCP_CONTINUE_BLOCK.includes('agentdeck_handoff_phase'), 'MCP 接力块零 XML 标记')
  const anchor = promptsMod.buildTurnAnchor({ agentName: 'Lead', roleLabel: '领队', transport: 'mcp', remainingRounds: 4, subordinates: [w1, w2], activeReportSeqs: [1, 2] })
  check(anchor.includes('【AgentDeck 状态锚点】') && anchor.includes('剩余委派轮数：4') && anchor.includes('#1、#2'), '防压缩状态锚点格式完整')
  const fb = promptsMod.buildMcpReportFeedback('### 队员 Worker1 的结果（done，单号 #1）\nok', '', { anchor })
  check(fb.startsWith(promptsMod.REPORT_PROMPT_HEADER) && fb.includes('agentdeck_submit_review') && !fb.includes('<review of=') && fb.endsWith(anchor), 'MCP 回灌报告头/审核工具指引/尾部锚点齐备')
}

// 动态编制的工具 Schema 固定初始名单，同时允许新分身名称。
{
  const server = new mcpMod.McpDelegationServer()
  const workers = [{ id: 'w1', name: '初始队员', backend: 'codex', note: '擅长审查' }]
  const endpoint = await server.registerRun({
    taskId: 'dynamic-schema', runId: 'run', isActive: () => true,
    getInstructions: () => '', teamEvolution: {}, workspaceMemory: {},
    getContextSnapshot: () => ({ roleKind: 'leader', subordinates: workers, consultPeers: [], canConsult: false, canInvestigate: true, canHandoff: false })
  })
  const list = async () => (await mcpPost(endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json.result.tools
  const before = await list()
  const dispatch = before.find((tool) => tool.name === 'agentdeck_dispatch_worker')
  const byName = new Map(before.map((tool) => [tool.name, tool]))
  const investigation = byName.get('agentdeck_investigate')
  check(!('enum' in investigation.inputSchema.properties.to) && investigation.description.includes('不可追问'), '动态名册对只读调查同样开放新队员且不引导追问')
  check(['seq', 'reportId', '二选一', 'hasMore', 'nextOffset'].every((part) => byName.get('agentdeck_read_report').description.includes(part)), '报告标识二选一，分页使用返回的游标')
  check(byName.get('agentdeck_followup_worker').description.includes('delegation.followableChildren') && byName.get('agentdeck_submit_review').description.includes('reviewable=true'), '追问与审核各自指向实际资格字段')
  check(dispatch.description.includes('初始队员') && dispatch.description.includes('擅长审查') && dispatch.description.includes('agentdeck_context')
    && dispatch.inputSchema.properties.to.description.includes('初始队员') && !('enum' in dispatch.inputSchema.properties.to),
    '动态名册 Schema 含初始队员摘要，且目标不设 enum')
  const memory = before.find((tool) => tool.name === 'agentdeck_memory_upsert')
  check(['默认不写', '3 类值得写 1 条', '不必过度保守', 'pitfall', 'decision', 'preference', '改动流水'].every((part) => memory.description.includes(part)), '记忆工具 Schema 体现二元准入')
  workers.push({ id: 'w2', name: '新分身', backend: 'zcode' })
  const investigationResult = await mcpCall(endpoint, 'agentdeck_investigate', { to: '新分身', prompt: '核对工作区' }, 2)
  check(!investigationResult.isError && investigationResult.payload.accepted && investigationResult.payload.to === '新分身', '动态新分身可立即接收只读调查')
  check(JSON.stringify(await list()) === JSON.stringify(before), '动态派生后工具列表保持初始名册和缓存稳定')
  await server.close()
}

// ================= 3. 端到端 MCP 委派闭环（协议握手 + 同步拒单自纠 + 分页读报告 + 审核 + 评估 + 接力 + 常驻重绑） =================
console.log('3. 端到端 MCP 委派闭环：')
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-mcp-smoke-'))
  const store = new TaskStore(tmpDir)
  const leadAgent = { id: 'ag_lead', name: 'Lead', backend: 'mcpfake', role: '领队', systemPrompt: '你是技术领队。', subordinates: ['ag_w1', 'ag_w2'] }
  const w1Agent = { id: 'ag_w1', name: 'Worker1', backend: 'workerfake', role: '开发工程师', note: '主攻后端' }
  const w2Agent = { id: 'ag_w2', name: 'Worker2', backend: 'workerfake', role: '只读审码', sharedWorkspace: true }
  const peerAgent = { id: 'ag_peer', name: 'PeerCap', backend: 'workerfake', role: '队长', subordinates: [] }
  const team = [leadAgent, w1Agent, w2Agent, peerAgent]
  const parentText = '完成模块 A 升级：仅上级可见的细节' + '正文'.repeat(4100) + '原文末尾'

  const reviewsApplied = []
  const handoffsCreated = []
  const longWorkerReport = `长报告开头：完成重构。\n${'细节行-0123456789\n'.repeat(180)}长报告结尾：全部验收通过。`
  const captured = {
    firstSystemPrompt: '',
    firstUserPrompt: '',
    firstEndpoint: null,
    round2Feedback: '',
    turnCount: 0,
    followUpContextOk: false,
    idleCallRejected: false,
    proseXmlIgnored: false
  }

  const mcpLeaderBackend = {
    id: 'mcpfake',
    label: 'McpFake',
    supportsResume: true,
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'mcpfake' } },
    async start({ prompt, systemPrompt, mcpEndpoint, events, turn }) {
      captured.firstSystemPrompt = systemPrompt ?? ''
      captured.firstUserPrompt = prompt
      captured.firstEndpoint = mcpEndpoint ?? null

      // 验证 HTTP 方法/鉴权/握手/通知/DELETE 行为
      const getRes = await fetch(mcpEndpoint.url, { method: 'GET' })
      check(getRes.status === 405, 'GET /mcp 返回 405 Method Not Allowed')
      const noAuth = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'ping' }, null)
      check(noAuth.status === 401, '无 Bearer Token 返回 401')
      const badAuth = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'ping' }, 'wrong-token')
      check(badAuth.status === 401, '错误 Bearer Token 返回 401')

      const initRes = await mcpPost(mcpEndpoint, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } }
      })
      check(initRes.status === 200 && initRes.json.result.protocolVersion === '2026-07-28', 'initialize 协商返回 protocolVersion=2026-07-28')
      const nativeInstructions = initRes.json.result.instructions ?? ''
      check(
        nativeInstructions.includes('AgentDeck')
        && nativeInstructions.includes('agentdeck_context')
        && nativeInstructions.length < 200
        && !nativeInstructions.includes('你是技术领队')
        && !nativeInstructions.includes('【运行环境：'),
        '原生 systemPrompt 后端的 initialize.instructions 只传精简索引（不双份注入人设与 Host Framing）'
      )

      const notifRes = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', method: 'notifications/initialized' })
      check(notifRes.status === 202, 'notifications/initialized 返回 202 Accepted')

      // 模拟一次性 CLI 单回合后发 DELETE：不提前吊销同一 Run 的 Token
      const delRes = await fetch(mcpEndpoint.url, { method: 'DELETE', headers: { Authorization: `Bearer ${mcpEndpoint.token}` } })
      check(delRes.status === 200, 'DELETE /mcp 返回 200 且保活当前 Run Token')

      const list1 = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const names1 = list1.json.result.tools.map((t) => t.name)
      const dispatchSchema = list1.json.result.tools.find((t) => t.name === 'agentdeck_dispatch_worker')?.inputSchema
      check(
        names1.includes('agentdeck_dispatch_worker')
        && names1.includes('agentdeck_context')
        && names1.includes('agentdeck_submit_review')
        && names1.includes('agentdeck_read_report')
        && names1.includes('agentdeck_handoff_phase'),
        '首回合领队 tools/list 静态稳定暴露全部领队工具（含审核与读报告，保护 Prompt Cache 前缀）'
      )
      check(JSON.stringify(dispatchSchema?.properties?.to?.enum) === JSON.stringify(['Worker1', 'Worker2']), 'dispatch_worker.to 动态生成精确队员 enum')
      check(dispatchSchema.properties.background?.type === 'string' && dispatchSchema.properties.prompt.description.includes('不再自动附带'), '派单 Schema 说明可选背景与原文不自动附带')
      const denied = await mcpCall(mcpEndpoint, 'agentdeck_read_parent_task', {}, 203)
      check(!names1.includes('agentdeck_read_parent_task') && denied.isError && denied.payload.error, '顶层任务无上级查询工具，强行调用被拒')
      const prematureReview = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass' }, 201)
      const prematureRead = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1 }, 202)
      check(prematureReview.isError && prematureRead.isError, '无子单报告前调 submit_review / read_report 由运行时明确拒绝')
      captured.toolsListRound1Json = JSON.stringify(list1.json.result.tools)

      // 同步拒单与回合内当场自纠
      const badDispatch = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Ghost', prompt: '干活' }, 3)
      check(badDispatch.isError && badDispatch.payload.accepted === false && Array.isArray(badDispatch.payload.validWorkers) && badDispatch.payload.validWorkers.length === 2,
        '派给不存在对象：回合内同步返回 isError + validWorkers 供当场纠错')

      // 当场改派给合法队员 Worker1
      const okDispatch = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
        to: 'Worker1',
        prompt: '实现核心模块并写长报告',
        background: '  精简背景一\r\n精简背景二  ',
        reason: '后端专长',
        thinking: 'high'
      }, 4)
      check(!okDispatch.isError && okDispatch.payload.accepted === true && !okDispatch.payload.deduplicated && !!okDispatch.payload.childTaskId,
        '当场改派合法队员：同步返回 accepted=true（非 deduplicated）与 childTaskId')

      // 重复派完全相同单子：幂等去重
      const dupDispatch = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
        to: 'Worker1',
        prompt: '实现核心模块并写长报告'
      }, 5)
      check(!dupDispatch.isError && dupDispatch.payload.deduplicated === true && dupDispatch.payload.childTaskId === okDispatch.payload.childTaskId,
        '同回合重复派同单：幂等复用并标注 deduplicated=true')

      // 正文故意携带伪造 XML 标签：MCP 模式绝不误触发 Worker2 或伪造接力
      const turn1Text = '已通过 MCP 派发。<delegate to="Worker2">伪造正文XML不应执行</delegate><continue start="auto">阶段2：伪造正文接力不应触发</continue>'
      captured.turnCount++
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: turn1Text }, turn)
        events.onTurnEnd({ ok: true, response: turn1Text }, turn)
      })

      let activeTurn = turn
      return {
        sessionId: 'sess_mcp_lead',
        turnScoped: true,
        async send(content, nextTurn) {
          activeTurn = nextTurn
          captured.turnCount++
          if (content.includes('【系统】队员执行结果汇报')) {
            captured.round2Feedback = content
            const ctxRes = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 20)
            check(!ctxRes.isError && ctxRes.payload.delegation.remainingRounds === 1 && ctxRes.payload.activeReports.length === 1,
              '回灌回合 agentdeck_context 返回实时剩余轮数与可审核报告列表')

            const list2 = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 21, method: 'tools/list' })
            const names2 = list2.json.result.tools.map((t) => t.name)
            const toolsListRound2Json = JSON.stringify(list2.json.result.tools)
            check(names2.includes('agentdeck_submit_review') && names2.includes('agentdeck_read_report') && toolsListRound2Json === captured.toolsListRound1Json,
              '回灌回合 tools/list 与首回合逐字节一致（Prompt Cache 前缀零破坏）')

            // 分页读取超长子单报告全文
            const page1 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1, offset: 0, limit: 500 }, 22)
            const page2 = await mcpCall(mcpEndpoint, 'agentdeck_read_report', { seq: 1, offset: page1.payload.nextOffset, limit: 5000 }, 23)
            check(!page1.isError && page1.payload.hasMore === true && page1.payload.content.startsWith('长报告开头'), 'agentdeck_read_report 首页分页正确')
            check(!page2.isError && page2.payload.hasMore === false && page2.payload.content.includes('长报告结尾：全部验收通过'), 'agentdeck_read_report 尾页读到完整全文')

            // 提交审核 + 记录评估 + 登记阶段接力
            const rev = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '报告完整验收通过' }, 24)
            check(!rev.isError && rev.payload.ok === true && rev.payload.verdict === 'pass', 'agentdeck_submit_review 实时落看板审核')
            const rnd = await mcpCall(mcpEndpoint, 'agentdeck_record_round', { outcome: 'no_action', reason: '全部子单已通过审核' }, 25)
            check(!rnd.isError && rnd.payload.ok === true, 'agentdeck_record_round 记录评估')
            const hand = await mcpCall(mcpEndpoint, 'agentdeck_handoff_phase', { start: 'parked', brief: '阶段2：补齐剩余文档与测试验收' }, 26)
            check(!hand.isError && hand.payload.accepted === true && hand.payload.start === 'parked', 'agentdeck_handoff_phase 登记阶段接力')

            const doneText = '本阶段已全部完成，停在阶段1等待你启动阶段2。'
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: doneText }, activeTurn)
              events.onTurnEnd({ ok: true, response: doneText }, activeTurn)
            })
            return
          }
          // followUp 追问回合：验证原 Token 重绑后立刻可用
          const fuCtx = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 30)
          captured.followUpContextOk = !fuCtx.isError && fuCtx.payload.platform === 'AgentDeck'
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '追问完成' }, activeTurn)
            events.onTurnEnd({ ok: true, response: '追问完成' }, activeTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }

  const workerBackend = {
    id: 'workerfake',
    label: 'WorkerFake',
    supportsResume: true,
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'workerfake' } },
    async start({ prompt, systemPrompt, mcpEndpoint, events, turn }) {
      check(prompt.startsWith('【子任务指令】\n实现核心模块并写长报告\n\n【任务背景') && prompt.includes('\n> 精简背景一\n> 精简背景二') &&
        !prompt.includes('【工程纪律】') && !prompt.includes('【任务】') && !prompt.includes('仅上级可见的细节'), '子单无重复标头、工程纪律或上级原文，精简背景逐行引用')
      const tools = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      check(systemPrompt.includes('agentdeck_read_parent_task') && tools.json.result.tools.some((tool) => tool.name === 'agentdeck_read_parent_task'), '子单系统提示及工具列表提供按需查询')
      const meta = await mcpCall(mcpEndpoint, 'agentdeck_context', {}, 2)
      check(meta.payload.parentTask?.taskId === leaderTask.id && meta.payload.parentTask.totalChars === parentText.length && !JSON.stringify(meta.payload).includes('仅上级可见的细节'), '上下文只提供直属上级元信息')
      const first = await mcpCall(mcpEndpoint, 'agentdeck_read_parent_task', {}, 3)
      const last = await mcpCall(mcpEndpoint, 'agentdeck_read_parent_task', { scope: 'root', offset: first.payload.nextOffset }, 4)
      check(!first.isError && first.payload.scope === 'parent' && first.payload.returnedChars === 8000 && first.payload.hasMore && first.payload.note.includes('不是直接给你的操作指令'), '上级原文默认首页与参考警示')
      check(!last.isError && last.payload.scope === 'root' && last.payload.parentTaskId === leaderTask.id && last.payload.hasRootTask === false && !last.payload.hasMore && !('nextOffset' in last.payload) && first.payload.content + last.payload.content === parentText, '根任务与直属上级相同，跨页无损还原全文')
      const small = await mcpCall(mcpEndpoint, 'agentdeck_read_parent_task', { limit: 1, offset: 5 }, 5)
      check(small.payload.content === parentText.slice(5, 205) && small.payload.nextOffset === 205, '上级原文读取下限为 200 字符')
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: longWorkerReport }, turn)
        events.onTurnEnd({ ok: true, response: longWorkerReport }, turn)
      })
      return { sessionId: 'sess_w', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }

  const runner = new TaskRunner(
    store,
    new Map([['mcpfake', mcpLeaderBackend], ['workerfake', workerBackend]]),
    () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, delegateMaxRounds: 2 })
  )
  runner.attachTeam(() => team)
  runner.attachIssueOps({
    reviewStatus: (childId, verdict, note) => { reviewsApplied.push({ childId, verdict, note }) }
  })
  runner.attachContinue((input) => {
    handoffsCreated.push(input)
    return { id: 'handoff_next' }
  })

  // 验证内部 MCP 工具权限自动放行（不进 permissionBroker 挂起）
  const autoPerm = await runner.askPermission('t_any', {
    requestId: 'r1',
    toolName: 'mcp__agentdeck__agentdeck_dispatch_worker',
    reason: 'tool call',
    riskLevel: 'low',
    input: {},
    options: [{ optionId: 'allow-once', name: 'Allow', response: { decision: 'allow' } }]
  })
  check(autoPerm.decision === 'allow' && autoPerm.optionId === 'allow-once', 'runner.askPermission 自动放行 AgentDeck 内部 MCP 工具')

  const leaderTask = store.create({
    title: '领队 MCP 闭环',
    prompt: parentText,
    workdir: '',
    backend: 'mcpfake',
    agentId: 'ag_lead',
    issueId: 'iss_mcp_1'
  })
  runner.enqueue(leaderTask)
  const finished = await waitForStatus(store, leaderTask.id, ['done', 'failed'])

  check(finished.status === 'done', `领队任务正常完成（status=${finished.status}, error=${finished.error ?? ''}）`)
  check(captured.firstSystemPrompt.includes('AgentDeck') && captured.firstSystemPrompt.includes('原生工具'), '原生 systemPromptMode 后端经 systemPrompt 收到 Host Framing')
  check(!captured.firstUserPrompt.includes('【你的身份】'), 'native+mcp 首条消息不重复注入身份')
  check(!captured.firstUserPrompt.includes('<delegate') && !captured.firstUserPrompt.includes('<continue'), 'MCP 模式首条用户消息无 XML 派发/接力标记墙')
  const children = store.list().filter((t) => t.parentTaskId === leaderTask.id)
  check(children.length === 1 && children[0].agentId === 'ag_w1' && children[0].thinking === 'high', '仅建了合法 MCP 派单 Worker1（thinking=high），正文伪造 XML 零误触')
  check(captured.round2Feedback.includes('agentdeck_submit_review') && captured.round2Feedback.includes('【AgentDeck 状态锚点】') && !captured.round2Feedback.includes('<review of='),
    '回灌消息采用 MCP 模板且带防压缩状态锚点')
  check(reviewsApplied.length === 1 && reviewsApplied[0].verdict === 'pass' && reviewsApplied[0].childId === children[0].id,
    'MCP 审核结论实时生效且未丢失')
  check(handoffsCreated.length === 1 && handoffsCreated[0].start === 'parked' && handoffsCreated[0].brief.includes('阶段2'),
    'MCP 阶段接力生效且未受正文伪造 <continue> 干扰')
  check(captured.turnCount === 2, `仅跑 2 个回合（无冗余拒单回灌回合，实跑 ${captured.turnCount} 轮）`)

  // 验证结构化协议动作事件（供渲染层恢复特殊委派/审核/自评/接力卡片 UI，且去重派单不双发）
  const leaderEvents = store.readEvents(leaderTask.id)
  const actionEvents = leaderEvents.filter((e) => e.type === 'agentdeck.action').map((e) => e.data?.action)
  check(actionEvents.filter((a) => a?.kind === 'delegate').length === 1 && actionEvents.find((a) => a?.kind === 'delegate')?.to === 'Worker1' && actionEvents.find((a) => a?.kind === 'delegate')?.prompt === '实现核心模块并写长报告',
    'MCP 派单落盘唯一 delegate 动作事件且保留完整指令（去重调用不重复发卡）')
  check(actionEvents.some((a) => a?.kind === 'review' && a?.of === '#1' && a?.verdict === 'pass'),
    'MCP 审核落盘 review 动作事件供时间线渲染 ReviewChip')
  check(actionEvents.some((a) => a?.kind === 'round' && a?.outcome === 'no_action'),
    'MCP 回合自评落盘 round 动作事件供时间线渲染 RoundChip')
  check(actionEvents.some((a) => a?.kind === 'continue' && a?.start === 'parked' && a?.brief?.includes('阶段2')),
    'MCP 阶段接力落盘 continue 动作事件供时间线渲染 ContinueCard')
  check(store.get(leaderTask.id)?.delegationTransport === 'mcp',
    'MCP 运行持久化 delegationTransport=mcp（供渲染层禁用正文 XML 协议标签解析）')

  // 闲置期调用原 Token 必须被拒绝
  const idleCall = await mcpCall(captured.firstEndpoint, 'agentdeck_context', {}, 29)
  check(idleCall.isError, '任务终态闲置期拒绝旧 Token 工具调用')

  // 常驻会话 followUp 重绑：复用同一 Token 恢复可用
  const fu = await runner.followUp(leaderTask.id, '再查一次上下文', { collectFinal: true })
  check(fu.ok && captured.followUpContextOk, '常驻会话 followUp 复用原 Token 重绑并成功调 agentdeck_context')

  // ================= 4. 办公室会话边界 + 预算耗尽撤工具 + 逃生开关 =================
  console.log('4. 办公室边界、预算耗尽与逃生开关：')

  // 4a. 办公室会话（tools/list 会话内静态不变，非会议咨询回合由运行时拒绝 agentdeck_investigate）
  let officeEndpoint = null
  let officeToolsList1Json = ''
  const officeBackend = {
    id: 'mcpoffice',
    label: 'McpOffice',
    supportsResume: true,
    systemPromptMode: 'native',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'mcpoffice' } },
    async start({ mcpEndpoint, events, turn }) {
      officeEndpoint = mcpEndpoint
      const list = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const names = list.json.result.tools.map((t) => t.name)
      officeToolsList1Json = JSON.stringify(list.json.result.tools)
      check(names.includes('agentdeck_context') && !names.includes('agentdeck_dispatch_worker'), `办公室 tools/list 静态含 context 且绝不暴露 dispatch_worker（实际：${names.join(',')}）`)
      const badDisp = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker1', prompt: '越界' }, 2)
      check(badDisp.isError, '办公室会话直接调 agentdeck_dispatch_worker 被拒')
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: '办公室就绪' }, turn)
        events.onTurnEnd({ ok: true, response: '办公室就绪' }, turn)
      })
      return {
        sessionId: 'sess_office',
        turnScoped: true,
        async send(_c, nextTurn) {
          const l = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
          const sameTools = JSON.stringify(l.json.result.tools) === officeToolsList1Json
          const invProbe = await mcpCall(mcpEndpoint, 'agentdeck_investigate', { to: 'Worker1', prompt: '' }, 4)
          const gateState = String(invProbe.payload?.error ?? '').includes('当前回合不允许') ? 'denied' : 'allowed'
          const reply = `sameTools=${sameTools};investigateGate=${gateState}`
          queueMicrotask(() => {
            events.onEvent({ ts: Date.now(), kind: 'final', text: reply }, nextTurn)
            events.onTurnEnd({ ok: true, response: reply }, nextTurn)
          })
        },
        async stop() {},
        async close() {}
      }
    }
  }
  const officeRunner = new TaskRunner(
    store,
    new Map([['mcpoffice', officeBackend]]),
    () => ({ concurrency: 2, mode: 'yolo', notify: false })
  )
  officeRunner.attachTeam(() => team)
  officeRunner.attachInvestigate(async () => 'ok')
  const officeTask = store.create({
    title: 'Lead·办公室',
    prompt: '办公室引导',
    workdir: '',
    backend: 'mcpoffice',
    agentId: 'ag_lead',
    suppressIssue: true,
    officeAgentId: 'ag_lead'
  })
  officeRunner.enqueue(officeTask)
  await waitForStatus(store, officeTask.id, ['done', 'failed'])
  const meetingFu = await officeRunner.followUp(officeTask.id, '会议汇报', { collectFinal: true, meetingTurn: true })
  check(meetingFu.ok && meetingFu.finalText === 'sameTools=true;investigateGate=allowed',
    '办公室会议回合：tools/list 逐字节不变，且运行时闸门放行 agentdeck_investigate')
  const consultFu = await officeRunner.followUp(officeTask.id, '咨询请求', { collectFinal: true, meetingTurn: false })
  check(consultFu.ok && consultFu.finalText === 'sameTools=true;investigateGate=denied',
    '办公室非会议（咨询）回合：tools/list 逐字节不变，且运行时闸门拒绝 agentdeck_investigate')

  // 4a-bis. fallback+mcp（如 zcode）：instructions 带完整人设 + Host Framing，且首条消息注入紧凑身份
  let fallbackInstructions = ''
  let fallbackUserPrompt = ''
  let checkFallbackChild
  const fallbackMcpBackend = {
    id: 'fallbackmcp',
    label: 'FallbackMcp',
    supportsResume: true,
    systemPromptMode: 'fallback',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'fallbackmcp' } },
    async start({ prompt, mcpEndpoint, events, turn }) {
      fallbackUserPrompt = prompt
      const init = await mcpPost(mcpEndpoint, {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'smoke', version: '1.0' } }
      })
      fallbackInstructions = init.json?.result?.instructions ?? ''
      await checkFallbackChild?.(mcpEndpoint)
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
        events.onTurnEnd({ ok: true, response: 'ok' }, turn)
      })
      return { sessionId: 'sess_fb_mcp', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
  const fbRunner = new TaskRunner(
    store,
    new Map([['fallbackmcp', fallbackMcpBackend]]),
    () => ({ concurrency: 2, mode: 'yolo', notify: false })
  )
  fbRunner.attachTeam(() => [{ ...leadAgent, backend: 'fallbackmcp' }, w1Agent])
  const fbTask = store.create({ title: 'fallback mcp', prompt: '执行任务', workdir: '', backend: 'fallbackmcp', agentId: 'ag_lead' })
  fbRunner.enqueue(fbTask)
  await waitForStatus(store, fbTask.id, ['done', 'failed'])
  check(
    fallbackInstructions.includes('你是技术领队') && fallbackInstructions.includes('【运行环境：')
    && fallbackUserPrompt.includes('【你的身份】') && fallbackUserPrompt.includes('你是技术领队')
    && fallbackUserPrompt.includes('分工红线') && fallbackUserPrompt.includes('agentdeck_dispatch_worker')
    && !fallbackUserPrompt.includes('【阶段接力'),
    'fallback+mcp 后端：instructions 承载完整人设与 Framing，首条消息携带紧凑身份与分工红线且无 issueId 不注接力块'
  )
  const childBody = promptsMod.buildChildPrompt('复核接口', { sharedWorkspace: true })
  const runFallbackChild = async (parentTaskId, inspect) => {
    checkFallbackChild = inspect
    const child = store.create({ title: '只读复核', prompt: childBody, workdir: '', backend: 'fallbackmcp', agentId: 'ag_w1', parentTaskId })
    fbRunner.enqueue(child)
    const result = await waitForStatus(store, child.id, ['done', 'failed'])
    check(result.status === 'done' && fallbackUserPrompt.includes(childBody) && !fallbackUserPrompt.includes('【任务】\n'), 'fallback MCP 子单保留只读约定，不套任务标头')
  }
  await runFallbackChild(children[0].id, async (endpoint) => {
    const parent = await mcpCall(endpoint, 'agentdeck_read_parent_task', {}, 2)
    const root = await mcpCall(endpoint, 'agentdeck_read_parent_task', { scope: 'root', limit: 32000 }, 3)
    check(fallbackInstructions.includes('agentdeck_read_parent_task') && parent.payload.hasRootTask && parent.payload.content === children[0].prompt, '孙单默认只读直属上级原文')
    check(root.payload.parentTaskId === leaderTask.id && root.payload.content === parentText, '孙单 root 查询沿委派链读取顶层原文')
  })
  await runFallbackChild(officeTask.id, async (endpoint) => {
    const tools = await mcpPost(endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const denied = await mcpCall(endpoint, 'agentdeck_read_parent_task', { scope: 'root' }, 3)
    check(!fallbackInstructions.includes('agentdeck_read_parent_task') && !tools.json.result.tools.some((tool) => tool.name === 'agentdeck_read_parent_task') && denied.isError, '办公室上级不提供原文查询，强行读取被拒')
  })
  await fbRunner.shutdown()

  // 4b. 逃生开关 AGENTDECK_DELEGATION_TRANSPORT=prompt
  let escapeSawMcp = true
  let escapeSawXml = false
  let escapePrompt = ''
  const escapeBackend = {
    id: 'escapefake',
    label: 'EscapeFake',
    supportsResume: true,
    systemPromptMode: 'fallback',
    delegationTransport: 'mcp',
    async probe() { return { ok: true, detail: 'escapefake' } },
    async start({ prompt, mcpEndpoint, events, turn }) {
      escapePrompt = prompt
      escapeSawMcp = !!mcpEndpoint
      escapeSawXml = prompt.includes('<delegate')
      queueMicrotask(() => {
        events.onEvent({ ts: Date.now(), kind: 'final', text: 'ok' }, turn)
        events.onTurnEnd({ ok: true, response: 'ok' }, turn)
      })
      return { sessionId: 'sess_esc', turnScoped: true, async send() {}, async stop() {}, async close() {} }
    }
  }
  const prevOverride = process.env.AGENTDECK_DELEGATION_TRANSPORT
  process.env.AGENTDECK_DELEGATION_TRANSPORT = 'prompt'
  const escapeRunner = new TaskRunner(
    store,
    new Map([['escapefake', escapeBackend]]),
    () => ({ concurrency: 2, mode: 'yolo', notify: false })
  )
  escapeRunner.attachTeam(() => team)
  const escTask = store.create({ title: '逃生开关验证', prompt: '测试', workdir: '', backend: 'escapefake', agentId: 'ag_lead' })
  escapeRunner.enqueue(escTask)
  await waitForStatus(store, escTask.id, ['done', 'failed'])
  check(!escapeSawMcp && escapeSawXml, 'AGENTDECK_DELEGATION_TRANSPORT=prompt 强制回退 Prompt XML 通道且不注入 mcpEndpoint')
  check(store.get(escTask.id)?.delegationTransport === 'prompt', '回退 Prompt 通道持久化 delegationTransport=prompt')
  const xmlChild = store.create({ title: 'XML 子单', prompt: childBody, workdir: '', backend: 'escapefake', agentId: 'ag_w1', parentTaskId: escTask.id })
  escapeRunner.enqueue(xmlChild)
  await waitForStatus(store, xmlChild.id, ['done', 'failed'])
  check(escapePrompt.includes('【你的身份】') && escapePrompt.includes(childBody) && !escapePrompt.includes('【任务】\n'), 'fallback Prompt 子单保留身份，不重复任务标头')
  if (prevOverride === undefined) delete process.env.AGENTDECK_DELEGATION_TRANSPORT
  else process.env.AGENTDECK_DELEGATION_TRANSPORT = prevOverride

  await runner.shutdown()
  await officeRunner.shutdown()
  await escapeRunner.shutdown()
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

  // ================= 5. 提前失败回报（MCP 端到端）：快单失败先行回灌，慢单+改派单完成后统一回灌 =================
  console.log('5. 提前失败回报（MCP 端到端）：')
  {
    const tmpDir5 = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-mcp-early-fail-'))
    const store5 = new TaskStore(tmpDir5)
    const lead5 = { id: 'ag_lead5', name: 'Lead5', backend: 'mcpfake5', role: '领队', systemPrompt: '你是提前失败回报测试领队。', subordinates: ['ag_f5', 'ag_s5', 'ag_x5'] }
    const f5 = { id: 'ag_f5', name: 'Fast5', backend: 'workerfake5', role: '快队员' }
    const s5 = { id: 'ag_s5', name: 'Slow5', backend: 'workerfake5', role: '慢队员' }
    const x5 = { id: 'ag_x5', name: 'Fix5', backend: 'workerfake5', role: '改派队员' }
    const team5 = [lead5, f5, s5, x5]
    const early5 = []
    const full5 = []
    let leaderTask5 = null
    let endpoint5 = null
    let activeTurn5 = null
    let id5 = 400
    const call5 = (name, args) => mcpCall(endpoint5, name, args, ++id5)

    const mcpLeader5 = {
      id: 'mcpfake5', label: 'McpFake5',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'mcpfake5' } },
      async start({ mcpEndpoint, events, turn }) {
        endpoint5 = mcpEndpoint
        activeTurn5 = turn
        // 首回合 MCP 派两单：Fast5 快速失败 + Slow5 慢速完成
        const d1 = await call5('agentdeck_dispatch_worker', { to: 'Fast5', prompt: '快速任务（注定失败）' })
        const d2 = await call5('agentdeck_dispatch_worker', { to: 'Slow5', prompt: '慢速任务需要推进较久' })
        check(!d1.isError && !d2.isError && d1.payload.accepted && d2.payload.accepted, '5：首回合并行派两单均受理')
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派两单。' }, activeTurn5)
          events.onTurnEnd({ ok: true, response: '已派两单。' }, activeTurn5)
        })
        return {
          sessionId: 'sess_mcp5_lead', turnScoped: true,
          async send(content, nextTurn) {
            activeTurn5 = nextTurn
            if (content.includes('部分派单提前失败回报')) {
              early5.push(content)
              const fastChild5 = store5.list().find((t) => t.parentTaskId === leaderTask5.id && t.agentId === 'ag_f5')
              const slowChild5 = store5.list().find((t) => t.parentTaskId === leaderTask5.id && t.agentId === 'ag_s5')
              check(!!fastChild5 && fastChild5.status === 'failed', `5：失败单已 failed（实际 ${fastChild5?.status ?? '无'}）`)
              check(!!slowChild5 && slowChild5.status === 'running', `5：提前回报时慢单仍 running（实际 ${slowChild5?.status ?? '无'}）`)
              check(content.includes('切勿误以为本轮已全部结束') && content.includes('尚未汇总的其它派单（共 1 单') && content.includes('Slow5（执行中）'),
                '5：提前回报带防误解文案与在途单名单（无伪单号）')
              check(content.includes('状态 failed') && content.includes('尚未全部结束'), '5：失败单报告随 MCP 提前回报回灌')
              const rd = await call5('agentdeck_read_report', { seq: 1 })
              check(!rd.isError && rd.payload.ok !== false && String(rd.payload.content ?? '').includes('boom'), '5：MCP 可 read_report 失败单完整错误')
              const rv = await call5('agentdeck_submit_review', { seq: 1, verdict: 'pass' })
              check(rv.isError, `5：submit_review 拒绝审失败单（${String(rv.payload?.error ?? '').slice(0, 40)}）`)
              const rdNew = await call5('agentdeck_dispatch_worker', { to: 'Fix5', prompt: '改派：完成修复并交付' })
              check(!rdNew.isError && rdNew.payload.accepted === true, `5：改派新单受理（${rdNew.isError ? String(rdNew.payload?.error ?? '').slice(0, 60) : 'ok'}）`)
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '失败单已改派 Fix5。' }, activeTurn5)
                events.onTurnEnd({ ok: true, response: '失败单已改派 Fix5。' }, activeTurn5)
              })
              return
            }
            if (content.includes('队员执行结果汇报')) {
              full5.push(content)
              check(content.includes('Slow5') && content.includes('Fix5') && !content.includes('尚未汇总的其它派单'), '5：统一回灌含慢单与改派单、不再带在途单说明')
              // 只从报告条目标题抽数号（【下一步】模板里固定示例「如单号 #1 传 1」不参与）
              const seqs = [...content.matchAll(/的结果（[a-z]+，单号 #(\d+)/g)].map((m) => Number(m[1]))
              check(seqs.includes(2) && seqs.includes(3) && !seqs.includes(1), `5：统一回灌单号顺延 #2/#3，失败单 #1 不重复回灌（${seqs.join(',')}）`)
              const rv2 = await call5('agentdeck_submit_review', { seq: 2, verdict: 'pass', note: '慢单验收通过' })
              const rv3 = await call5('agentdeck_submit_review', { seq: 3, verdict: 'pass', note: '改派单验收通过' })
              check(!rv2.isError && !rv3.isError, '5：统一回灌后 submit_review 可审 #2/#3')
              queueMicrotask(() => {
                events.onEvent({ ts: Date.now(), kind: 'final', text: '全部验收通过，任务完成。' }, activeTurn5)
                events.onTurnEnd({ ok: true, response: '全部验收通过，任务完成。' }, activeTurn5)
              })
              return
            }
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '继续等待' }, activeTurn5)
              events.onTurnEnd({ ok: true, response: '继续等待' }, activeTurn5)
            })
          },
          async stop() {}, async close() {}
        }
      }
    }
    const worker5 = {
      id: 'workerfake5', label: 'WorkerFake5',
      async probe() { return { ok: true, detail: 'workerfake5' } },
      async start({ prompt, events, turn }) {
        const slow = prompt.includes('慢速')
        setTimeout(() => {
          if (slow) {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '慢任务完成' }, turn)
            events.onTurnEnd({ ok: true, response: '慢任务完成' }, turn)
          } else if (prompt.includes('改派')) {
            events.onEvent({ ts: Date.now(), kind: 'final', text: '改派任务完成' }, turn)
            events.onTurnEnd({ ok: true, response: '改派任务完成' }, turn)
          } else {
            events.onEvent({ ts: Date.now(), kind: 'final', text: 'boom' }, turn)
            events.onTurnEnd({ ok: false, error: 'boom: fast fail' }, turn)
          }
        }, slow ? 1500 : 80)
        return { sessionId: 'sess_w5', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner5 = new TaskRunner(
      store5,
      new Map([['mcpfake5', mcpLeader5], ['workerfake5', worker5]]),
      () => ({ concurrency: 1, workerConcurrency: 3, mode: 'yolo', notify: false, delegateMaxRounds: 4, maxRetryAttempts: 0 })
    )
    runner5.attachTeam(() => team5)
    leaderTask5 = store5.create({ title: '提前失败回报 MCP 闭环', prompt: '并行推进两单', workdir: '', backend: 'mcpfake5', agentId: 'ag_lead5' })
    runner5.enqueue(leaderTask5)
    const finished5 = await waitForStatus(store5, leaderTask5.id, ['done', 'failed'], 30000)
    check(finished5.status === 'done', `5：领队任务完成（status=${finished5.status}, error=${finished5.error ?? ''}）`)
    check(early5.length === 1, `5：恰好一次 MCP 提前失败回报（${early5.length}）`)
    check(full5.length === 1, `5：其余派单全部完成后恰好一次统一回灌（${full5.length}）`)
    const children5 = store5.list().filter((t) => t.parentTaskId === leaderTask5.id)
    check(children5.length === 3 && children5.every((c) => ['done', 'failed'].includes(c.status)), `5：三单全部到达终态（${children5.map((c) => c.status).join('/')}）`)
    const fastAfter5 = children5.find((c) => c.agentId === 'ag_f5')
    const slowAfter5 = children5.find((c) => c.agentId === 'ag_s5')
    const fixAfter5 = children5.find((c) => c.agentId === 'ag_x5')
    check(!!fastAfter5?.delegateDeliveredAt && !!slowAfter5?.delegateDeliveredAt && !!fixAfter5?.delegateDeliveredAt
      && fastAfter5.delegateDeliveredAt < slowAfter5.delegateDeliveredAt,
      '5：delegateDeliveredAt 先标失败单（提前返回时），慢单晚于统一回灌（未被误标）')
    const leaderEvents5 = store5.readEvents(leaderTask5.id)
    check(leaderEvents5.some((e) => (e.text ?? '').includes('先行回灌领队')), '5：时间线留痕提前失败回灌注记')
    check(leaderEvents5.some((e) => e.type === 'agentdeck.feedback' && e.data?.channel === 'delegate_early_fail' && e.data?.boundary === 'turn-start'), '5：提前失败回灌写入结构化 agentdeck.feedback 边界事件')
    await runner5.shutdown()
    fs.rmSync(tmpDir5, { recursive: true, force: true })
  }

  // ================= 6. Batch 1：rebindOrRegisterRun 清空旧 Run activeReports =================
  console.log('6. rebindOrRegisterRun 跨 Run 清空 activeReports：')
  {
    const srv = new mcpMod.McpDelegationServer()
    const makeBinding = (runId) => ({
      taskId: 't_rebind_1',
      runId,
      isActive: () => true,
      getInstructions: () => '',
      getContextSnapshot: () => ({
        taskId: 't_rebind_1',
        title: 'rebind',
        roleKind: 'leader',
        workspaceKind: 'main-workspace',
        workdir: '',
        subordinates: [{ id: 'w1', name: 'Worker1', backend: 'dsh' }],
        consultPeers: [],
        remainingRounds: 3,
        currentDepth: 0,
        maxDepth: 3,
        spawnsSuspended: false,
        canConsult: false,
        canInvestigate: false,
        canHandoff: false
      }),
      dispatchWorker: async () => ({ ok: false, error: 'noop' }),
      submitReview: async () => ({ ok: true }),
      recordRound: () => {},
      validateHandoff: () => ({ ok: false, error: 'noop' })
    })
    const ep1 = await srv.registerRun(makeBinding('run_1'))
    srv.setActiveReports('t_rebind_1', 'run_1', [{
      seq: 1, childId: 'c_old', worker: 'Worker1', title: '旧报告', status: 'done', fullText: 'old-report', reviewable: true
    }])
    const readOld = await mcpCall(ep1, 'agentdeck_read_report', { seq: 1 }, 601)
    check(!readOld.isError && readOld.payload?.content === 'old-report', '6：旧 Run 可正常读取 seq #1 报告')
    const ep2 = await srv.rebindOrRegisterRun(makeBinding('run_2'))
    check(ep2.token === ep1.token, '6：rebindOrRegisterRun 复用原常驻 Token')
    const readStale = await mcpCall(ep2, 'agentdeck_read_report', { seq: 1 }, 602)
    check(readStale.isError, '6：rebindOrRegisterRun 后旧 Run activeReports 已清空，不再串号返回旧报告')
    await srv.close()
  }

  if (failures > 0) {
    console.log(`\n❌ MCP DELEGATION SMOKE FAILED（${failures} 项）`)
    process.exit(1)
  }
  console.log('\n✅ MCP DELEGATION SMOKE PASSED')

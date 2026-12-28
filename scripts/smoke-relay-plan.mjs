// 施工计划登记专项冒烟（纯本地、不调外部模型 API）：领队自主登记施工计划的验收面。
// 覆盖四大块：
//   1. Prompt 文本协议 <relay-plan> 解析/防复述指纹/围栏掩蔽/末位权威/剥离（与 relay-conclusion 同构红线）；
//   2. TaskStore.transaction 原子落盘 {continuousRelay, relayPlans}：受理即写、重复幂等去重、更新保留历史、
//      拒绝矩阵（过期运行/子单/无 Issue/Goal/会议/脑内会议/专项咨询/办公室/只读调查/待答/待发/停止类意图）与版本上限；
//   3. MCP 通道 agentdeck_register_relay_plan：工具暴露/二次校验/受理即落盘/幂等/失败具名（经 createRelayHandlers 真实绑定）；
//   4. Prompt 通道回合收尾 settle：登记+剥离、MCP 只剥离、受限宿主静默、围栏示例不误报、提示词注入面。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-relay-plan')
fs.mkdirSync(bundleDir, { recursive: true })
const bundle = async (source, name) => {
  const outfile = path.join(bundleDir, name)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node18', external: ['electron'], logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [rp, { TaskStore }, mcpMod, collabBinding, p] = await Promise.all([
  bundle('src/main/relay-plan.ts', 'relay-plan.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
  bundle('src/main/mcp-delegation-server.ts', 'mcp-server.cjs'),
  bundle('src/main/runner/mcp-binding/collab.ts', 'collab-binding.cjs'),
  bundle('src/main/prompts/index.ts', 'prompts.cjs')
])

let failures = 0
const check = (cond, label) => {
  console.log(`  ${cond ? 'OK' : 'FAIL'} ${label}`)
  if (!cond) failures++
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plan-'))
const store = new TaskStore(path.join(tmpRoot, 'store'))

/** 建一个可接力的顶层领队任务并置为运行中（runId 可指定，模拟当前运行） */
function makeLeaderTask(issueId, prompt = '开发一个功能，分阶段推进', overrides = {}) {
  const task = store.create({ title: '领队任务', prompt, workdir: '', backend: 'fake', agentId: 'L' })
  store.update(task.id, { issueId, status: 'running', runId: `run_${task.id}`, ...overrides })
  return store.get(task.id)
}

const eventsOf = (taskId) => store.readEvents(taskId).filter((e) => e.kind === 'status')

// ================= 1. Prompt 文本协议解析 / 防复述 / 剥离 =================
console.log('1. Prompt 文本协议 <relay-plan> 解析：')
{
  const valid = '前置说明\n<relay-plan reason="接单时划分阶段" nextStep="先做阶段1">阶段1：地基（验收：编译通过）；阶段2：主体（验收：测试全绿）</relay-plan>\n收尾'
  const call = rp.parseRelayPlan(valid)
  check(!!call && call.reason === '接单时划分阶段' && call.nextStep === '先做阶段1', '解析：属性与正文齐全（reason/nextStep/plan）')
  check(call?.plan.includes('阶段1：地基') && call?.plan.includes('阶段2：主体'), '解析：正文为阶段任务及验收计划')
  check(rp.parseRelayPlan(valid)?.plan === rp.parseRelayPlanMerged('', valid)?.plan, 'merged：首个非空来源生效')

  check(rp.parseRelayPlan('<relay-plan>没有 reason</relay-plan>') === null, '拒绝：缺 reason 属性')
  check(rp.parseRelayPlan('<relay-plan reason="x"></relay-plan>') === null, '拒绝：正文为空')
  check(rp.parseRelayPlan('<relay-plan reason="x">只有开标签没有闭标签') === null, '拒绝：未闭合')
  check(rp.parseRelayPlan(`<relay-plan reason="x">${rp.RELAY_PLAN_EXAMPLE_FINGERPRINT}——阶段1：…</relay-plan>`) === null,
    '防复述：逐字复述提示词示例（指纹开头）不构成登记')
  check(rp.parseRelayPlan('```text\n<relay-plan reason="x">围栏内示例</relay-plan>\n```') === null, '围栏掩蔽：代码块内标记不解析')

  const two = '<relay-plan reason="第一版">阶段A</relay-plan>\n中间文字\n<relay-plan reason="第二版" >阶段B</relay-plan>'
  check(rp.parseRelayPlan(two)?.reason === '第二版', '末位权威：多张标签取最后一张')
  check(rp.parseRelayPlan(`<relay-plan REASON="大写属性">正文</relay-plan>`)?.reason === '大写属性', '属性大小写宽容')
  check(rp.parseRelayPlan(`<relay-plan reason='单引号' nextStep=裸值>正文</relay-plan>`)?.nextStep === '裸值', '属性单引号/裸值皆收')

  const stripped = rp.stripRelayPlan(`说明一\n<relay-plan reason="r">计划正文</relay-plan>\n\n说明二`)
  check(stripped.includes('说明一') && stripped.includes('说明二') && !stripped.includes('relay-plan'), '剥离：完整标签移除不留残渣')
  const kept = rp.stripRelayPlan('```\n<relay-plan reason="r">围栏内原文保留</relay-plan>\n```')
  check(kept.includes('围栏内原文保留'), '剥离：围栏代码块内容原样保留')
  check(rp.relayPlanTagSeen('看看 <relay-plan 这写法'), '探测：残缺标签也可探测（用于剥离）')
  check(!rp.relayPlanTagSeen('完全没有标记的普通回复'), '探测：普通回复不误报')
}

// ================= 2. 停止类意图判断（可复用守卫） =================
console.log('2. isExplicitStopLikeIntent（用户明确仅讨论/暂停/停止）：')
{
  check(rp.isExplicitStopLikeIntent('先讨论方案，别急着写代码') === true, '命中：先讨论')
  check(rp.isExplicitStopLikeIntent('只需要讨论架构，不要动手实现') === true, '命中：只讨论 + 不要动手')
  check(rp.isExplicitStopLikeIntent('暂停一下，等我确认再继续') === true, '命中：暂停')
  check(rp.isExplicitStopLikeIntent('停止施工，今天到此为止') === true, '命中：停止施工')
  check(rp.isExplicitStopLikeIntent('把这个任务搁置') === true, '命中：搁置')
  check(rp.isExplicitStopLikeIntent('取消接力，改回单次执行') === true, '命中：取消接力')
  check(rp.isExplicitStopLikeIntent('不要停止，继续推进直到完成') === false, '否定豁免：不要停止')
  check(rp.isExplicitStopLikeIntent('不允许暂停，一口气做完') === false, '否定豁免：不允许暂停')
  check(rp.isExplicitStopLikeIntent('实现登录功能：先做表单校验，再做接口联调') === false, '不误报：普通施工指令')
  check(rp.isExplicitStopLikeIntent('阶段性汇报里提到客户暂停了另一个项目') === true, '偏差声明：间接转述里的「暂停」也会保守拦截（拒登有具名留痕、可由用户纠正；误拦好于误放）')
  check(rp.isExplicitStopLikeIntent('  \n') === false, '空输入：false')
}

// ================= 3. TaskStore.transaction 原子落盘：受理即写 / 幂等 / 更新 / 拒绝矩阵 =================
console.log('3. 登记落盘（受理即写、去重、更新、拒绝、上限）：')
{
  const task = makeLeaderTask('iss_plan')
  const call = { plan: '阶段1：地基（验收：编译通过）；阶段2：主体（验收：测试全绿）', reason: '接单时划分阶段', nextStep: '先做阶段1' }
  const r1 = rp.registerRelayPlan(store, { taskId: task.id, runId: task.runId, call })
  check(r1.ok && r1.version === 1 && !r1.deduped, '受理：登记成功（第 1 版）')
  const after = store.get(task.id)
  check(after?.continuousRelay === true, '受理：continuousRelay 已自动开启')
  check(Array.isArray(after?.relayPlans) && after.relayPlans.length === 1
    && after.relayPlans[0].runId === task.runId
    && typeof after.relayPlans[0].at === 'number'
    && after.relayPlans[0].plan === call.plan && after.relayPlans[0].reason === call.reason && after.relayPlans[0].nextStep === call.nextStep,
    '受理：relayPlans=[...{at,runId,plan,reason,nextStep}] 结构完整')
  check(eventsOf(task.id).some((e) => e.text.includes('施工计划已登记（第 1 版）')), '受理：时间线事件已在事务内落盘')

  const r2 = rp.registerRelayPlan(store, { taskId: task.id, runId: task.runId, call })
  check(r2.ok && r2.deduped === true && store.get(task.id)?.relayPlans?.length === 1, '幂等：同 runId 同内容重复调用去重（不追加版本）')
  check(eventsOf(task.id).filter((e) => e.text.includes('施工计划已登记')).length === 1, '幂等：去重不重复记时间线')

  const call2 = { ...call, plan: call.plan + '；阶段3：验收报告', reason: '用户追加阶段3' }
  const r3 = rp.registerRelayPlan(store, { taskId: task.id, runId: task.runId, call: call2 })
  check(r3.ok && r3.version === 2 && !r3.deduped, '更新：内容不同即新版本（第 2 版）')
  const plans = store.get(task.id)?.relayPlans ?? []
  check(plans.length === 2 && plans[0].reason === call.reason && plans[1].reason === call2.reason, '更新：历史版本保留、顺序稳定')
  check(eventsOf(task.id).some((e) => e.text.includes('第 2 版')), '更新：时间线记第 2 版')

  const rejects = [
    ['过期运行', makeLeaderTask('iss_stale'), 'run_其他运行'],
    ['委派子单', makeLeaderTask('iss_child', '正文', { parentTaskId: 't_parent' }), undefined],
    ['无 Issue', makeLeaderTask(undefined), undefined],
    ['Goal', makeLeaderTask('iss_goal', '正文', { goalId: 'goal_1' }), undefined],
    ['会议', makeLeaderTask('iss_meet', '正文', { meetingId: 'mt_1' }), undefined],
    ['脑内会议', makeLeaderTask('iss_council', '正文', { council: { councilId: 'c1', memberId: 'm', memberName: '分身', rolePrompt: 'x' } }), undefined],
    ['专项咨询', makeLeaderTask('iss_consult', '正文', { consult: { consultId: 'cs1', targetAgentId: 'a1', targetName: '顾问' } }), undefined],
    ['办公室', makeLeaderTask('iss_office', '正文', { officeAgentId: 'oa' }), undefined],
    ['只读调查', makeLeaderTask('iss_inv', '正文', { investigation: true }), undefined],
    ['待答问题', makeLeaderTask('iss_pq', '正文', { pendingQuestion: { questionId: 'q1', status: 'pending', questions: [], createdAt: Date.now() } }), undefined],
    ['待发消息', makeLeaderTask('iss_pf', '正文', { pendingFollowUps: [{ id: 'f1', content: 'x', createdAt: Date.now() }] }), undefined],
    ['停止类意图', makeLeaderTask('iss_stop', '先讨论方案，不要动手'), undefined]
  ]
  for (const [label, t, runId] of rejects) {
    const res = rp.registerRelayPlan(store, { taskId: t.id, runId: runId ?? t.runId, call })
    check(!res.ok && typeof res.error === 'string' && res.error.length > 0, `拒绝：${label} → 具名拒因「${res.error?.slice(0, 24)}…」`)
    check((store.get(t.id)?.relayPlans?.length ?? 0) === 0 && store.get(t.id)?.continuousRelay !== true, `拒绝：${label} 零落盘`)
  }

  // 已完结任务（终态）拒登
  const done = makeLeaderTask('iss_done')
  store.update(done.id, { status: 'done' })
  const resDone = rp.registerRelayPlan(store, { taskId: done.id, runId: done.runId, call })
  check(!resDone.ok && resDone.error.includes('过期运行'), '拒绝：终态任务按过期运行拒绝')

  // 版本上限：超过 50 版丢最旧
  const capped = makeLeaderTask('iss_cap')
  for (let i = 1; i <= rp.RELAY_PLANS_MAX_ENTRIES + 1; i++) {
    rp.registerRelayPlan(store, { taskId: capped.id, runId: capped.runId, call: { plan: `计划 v${i}`, reason: `第 ${i} 次更新` } })
  }
  const capPlans = store.get(capped.id)?.relayPlans ?? []
  check(capPlans.length === rp.RELAY_PLANS_MAX_ENTRIES && capPlans.at(-1)?.plan === `计划 v${rp.RELAY_PLANS_MAX_ENTRIES + 1}`,
    `上限：>${rp.RELAY_PLANS_MAX_ENTRIES} 版丢最旧保最新（现 ${capPlans.length} 版）`)
}

// ================= 4. MCP 通道 agentdeck_register_relay_plan（真实绑定） =================
async function mcpPost(endpoint, body, tokenOverride) {
  const res = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tokenOverride === null ? {} : { Authorization: `Bearer ${tokenOverride ?? endpoint.token}` }) },
    body: JSON.stringify(body)
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}
async function mcpList(endpoint, id = 1) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/list' })
  return (res.json?.result?.tools ?? []).map((t) => t.name)
}
async function mcpCall(endpoint, name, args = {}, id = 10) {
  const res = await mcpPost(endpoint, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })
  const rawText = res.json?.result?.content?.[0]?.text
  return { isError: res.json?.result?.isError === true, payload: rawText ? JSON.parse(rawText) : res.json }
}

console.log('4. MCP 通道 agentdeck_register_relay_plan：')
{
  const server = new mcpMod.McpDelegationServer()

  /** 经 createRelayHandlers 的真实绑定（主进程同源接线：relay 组 store 即完整 TaskStore） */
  const makeRelayBinding = (taskId, snapshotOverrides = {}, extra = {}) => {
    const claim = { taskId, runId: `run_${taskId}` }
    const ctx = { taskId, claim, backend: {}, expected: {}, sessionCollabProtocol: 'legacy', getLiveContext: () => null }
    const ports = {
      store,
      dispatchRecovery: { ensureRecoveryAdoptedForRun: () => {} },
      runScopes: { of: () => ({}) },
      isCurrentRun: () => true,
      opts: () => ({}),
      consultService: null,
      emitProtocolAction: () => {}
    }
    return {
      taskId,
      runId: claim.runId,
      isActive: () => true,
      getInstructions: () => '',
      getContextSnapshot: () => ({
        taskId, title: 'T', roleKind: 'leader', workspaceKind: 'main-workspace', workdir: '',
        subordinates: [], consultPeers: [], remainingRounds: 3, currentDepth: 0, maxDepth: 3,
        spawnsSuspended: false, canConsult: false, canInvestigate: false, canHandoff: true,
        ...snapshotOverrides
      }),
      ...collabBinding.createRelayHandlers(ctx, ports),
      ...extra
    }
  }

  const epOn = await server.registerRun(makeRelayBinding('mcp_on'))
  const epOff = await server.registerRun(makeRelayBinding('mcp_off', { canHandoff: false }))
  const epNoPort = await server.registerRun(makeRelayBinding('mcp_noport', {}, { registerRelayPlan: undefined }))

  const namesOn = await mcpList(epOn)
  const namesOff = await mcpList(epOff)
  check(namesOn.includes('agentdeck_register_relay_plan'), '暴露：可接力顶层领队注册 register_relay_plan')
  check(!namesOff.includes('agentdeck_register_relay_plan'), '暴露：不可接力（子单等）不注册')

  const live = makeLeaderTask('iss_live')
  const epLive = await server.registerRun(makeRelayBinding(live.id))
  const okCall = await mcpCall(epLive, 'agentdeck_register_relay_plan', {
    plan: '阶段1：接口（验收：单测过）；阶段2：UI（验收：手测过）', reason: '接单时划分阶段', nextStep: '先做阶段1'
  }, 20)
  check(!okCall.isError && okCall.payload.ok === true && okCall.payload.accepted === true && okCall.payload.version === 1,
    '受理：统一回执 ok+accepted+version，受理即落盘（不等回合收尾）')
  const liveAfter = store.get(live.id)
  check(liveAfter?.continuousRelay === true && liveAfter?.relayPlans?.length === 1, '受理：{continuousRelay, relayPlans} 当场落盘')
  check(eventsOf(live.id).some((e) => e.text.includes('施工计划已登记（第 1 版）')), '受理：时间线事件当场落盘')
  check(typeof okCall.payload.note === 'string' && okCall.payload.nextStep === okCall.payload.note, '受理：note 与 nextStep 同文')

  const dedupCall = await mcpCall(epLive, 'agentdeck_register_relay_plan', {
    plan: '阶段1：接口（验收：单测过）；阶段2：UI（验收：手测过）', reason: '接单时划分阶段', nextStep: '先做阶段1'
  }, 21)
  check(!dedupCall.isError && dedupCall.payload.deduped === true && store.get(live.id)?.relayPlans?.length === 1, '幂等：MCP 重复调用去重（deduped=true）')

  const updCall = await mcpCall(epLive, 'agentdeck_register_relay_plan', {
    plan: '阶段1：接口（验收：单测过）；阶段2：UI（验收：手测过）；阶段3：文档', reason: '用户追加文档阶段'
  }, 22)
  check(!updCall.isError && updCall.payload.version === 2 && store.get(live.id)?.relayPlans?.length === 2, '更新：MCP 更新保留历史（第 2 版）')

  const noReason = await mcpCall(epLive, 'agentdeck_register_relay_plan', { plan: '只有 plan' }, 23)
  check(noReason.isError && noReason.payload.ok === false && noReason.payload.accepted === false && noReason.payload.code === 'invalid-input',
    '校验：缺 reason → isError + accepted:false + invalid-input')
  const tooLong = await mcpCall(epLive, 'agentdeck_register_relay_plan', { plan: '长'.repeat(rp.RELAY_PLAN_MAX_CHARS + 1), reason: 'x' }, 24)
  check(tooLong.isError && tooLong.payload.actualLength === rp.RELAY_PLAN_MAX_CHARS + 1 && tooLong.payload.maxLength === rp.RELAY_PLAN_MAX_CHARS
    && store.get(live.id)?.relayPlans?.length === 2, '校验：plan 超长硬拒（回执带实际/上限字数）且零落盘')

  const offCall = await mcpCall(epOff, 'agentdeck_register_relay_plan', { plan: 'x', reason: 'y' }, 25)
  check(offCall.isError && offCall.payload.ok === false, '二次校验：不可接力任务调用被拒')
  const noPortCall = await mcpCall(epNoPort, 'agentdeck_register_relay_plan', { plan: 'x', reason: 'y' }, 26)
  check(noPortCall.isError && noPortCall.payload.error.includes('未接线'), '失败须明确：端口未挂接 → 具名「未接线」错误')

  const goalTask = makeLeaderTask('iss_goal_mcp', '正文', { goalId: 'goal_x' })
  const epGoal = await server.registerRun(makeRelayBinding(goalTask.id))
  const goalCall = await mcpCall(epGoal, 'agentdeck_register_relay_plan', { plan: 'x', reason: 'y' }, 27)
  check(goalCall.isError && goalCall.payload.error.includes('Goal'), '事务守卫：Goal 任务调用被具名拒绝')

  const stopTask = makeLeaderTask('iss_stop_mcp', '只需要讨论，不要动手')
  const epStop = await server.registerRun(makeRelayBinding(stopTask.id))
  const stopCall = await mcpCall(epStop, 'agentdeck_register_relay_plan', { plan: 'x', reason: 'y' }, 28)
  check(stopCall.isError && stopCall.payload.error.includes('讨论'), '事务守卫：用户明确仅讨论被具名拒绝')

  server.deactivateRun(live.id, live.runId)
  const staleCall = await mcpCall(epLive, 'agentdeck_register_relay_plan', { plan: 'x', reason: 'y' }, 29)
  check(staleCall.isError && staleCall.payload.ok === false, '过期运行：运行结束后工具调用被拒')

  await server.close()
}

// ================= 5. Prompt 通道回合收尾 settle =================
console.log('5. Prompt 通道 settleRelayPlanFromText：')
{
  const notes = []
  const ports = {
    store,
    note: (taskId, text, expected) => notes.push({ taskId, text, expected })
  }
  const claimOf = (task) => ({ runId: task.runId })

  // 5a. 合法标签：登记 + 剥离 + 时间线
  const t1 = makeLeaderTask('iss_settle')
  const text1 = '计划如下：\n<relay-plan reason="接单时划分阶段">阶段1：A；阶段2：B</relay-plan>\n\n以上。'
  const out1 = rp.settleRelayPlanFromText(ports, t1.id, store.get(t1.id), [text1], text1, claimOf(store.get(t1.id)), { isMcp: false })
  check(out1.includes('计划如下') && out1.includes('以上') && !out1.includes('relay-plan'), 'settle：标签剥离、正文保留')
  check(store.get(t1.id)?.continuousRelay === true && store.get(t1.id)?.relayPlans?.length === 1, 'settle：受理即落盘（continuousRelay + relayPlans）')
  check(eventsOf(t1.id).some((e) => e.text.includes('施工计划已登记')), 'settle：时间线事件落盘')
  check(notes.length === 0, 'settle：成功路径零额外留痕（时间线在事务内）')

  // 5b. MCP 模式：只剥离不登记
  const t2 = makeLeaderTask('iss_settle_mcp')
  const text2 = '<relay-plan reason="r">正文</relay-plan>'
  const out2 = rp.settleRelayPlanFromText(ports, t2.id, store.get(t2.id), [text2], text2, claimOf(store.get(t2.id)), { isMcp: true })
  check(!out2.includes('relay-plan'), 'settle·MCP：笔误标签剥离')
  check(store.get(t2.id)?.relayPlans === undefined && store.get(t2.id)?.continuousRelay !== true, 'settle·MCP：不重复登记（工具受理时已落盘）')

  // 5c. 围栏示例：静默剥离零误报
  const t3 = makeLeaderTask('iss_settle_fence')
  const text3 = '写法示范：\n```\n<relay-plan reason="r">围栏内示例</relay-plan>\n```\n完'
  notes.length = 0
  const out3 = rp.settleRelayPlanFromText(ports, t3.id, store.get(t3.id), [text3], text3, claimOf(store.get(t3.id)), { isMcp: false })
  check(out3.includes('围栏内示例'), 'settle·围栏：代码块内容保留')
  check(store.get(t3.id)?.relayPlans === undefined, 'settle·围栏：不登记')
  check(notes.length === 0, 'settle·围栏：零误报（不具名留痕）')

  // 5d. 围栏外残缺标签：具名留痕
  const t4 = makeLeaderTask('iss_settle_broken')
  const text4 = '<relay-plan reason="r">没有闭合标签'
  notes.length = 0
  rp.settleRelayPlanFromText(ports, t4.id, store.get(t4.id), [text4], text4, claimOf(store.get(t4.id)), { isMcp: false })
  check(notes.length === 1 && notes[0].text.includes('未构成有效施工计划'), 'settle·残缺：具名 ⚠ 留痕')

  // 5e. 示例指纹复述：不登记且具名
  const t5 = makeLeaderTask('iss_settle_echo')
  const echo = `<relay-plan reason="接单时划分阶段">${rp.RELAY_PLAN_EXAMPLE_FINGERPRINT}——阶段1：…</relay-plan>`
  notes.length = 0
  rp.settleRelayPlanFromText(ports, t5.id, store.get(t5.id), [echo], echo, claimOf(store.get(t5.id)), { isMcp: false })
  check(store.get(t5.id)?.relayPlans === undefined && notes.some((n) => n.text.includes('未构成有效施工计划')), 'settle·复述示例：不登记且具名')

  // 5f. 受限宿主（脑内会议）：静默剥离不登记不留痕
  const t6 = makeLeaderTask('iss_settle_council', '正文', { council: { councilId: 'c1', memberId: 'm', memberName: '分身', rolePrompt: 'x' } })
  notes.length = 0
  rp.settleRelayPlanFromText(ports, t6.id, store.get(t6.id), [text2], text2, claimOf(store.get(t6.id)), { isMcp: false })
  check(store.get(t6.id)?.relayPlans === undefined && notes.length === 0, 'settle·受限宿主：静默剥离零噪音')

  // 5g. 待答问题：具名拒绝
  const t7 = makeLeaderTask('iss_settle_pq', '正文', { pendingQuestion: { id: 'q', status: 'pending', questions: [] } })
  notes.length = 0
  rp.settleRelayPlanFromText(ports, t7.id, store.get(t7.id), [text2], text2, claimOf(store.get(t7.id)), { isMcp: false })
  check(store.get(t7.id)?.relayPlans === undefined && notes.some((n) => n.text.includes('待答问题')), 'settle·待答：具名拒绝（用户输入优先）')

  // 5h. 无标记普通回复：零开销直通
  const t8 = makeLeaderTask('iss_settle_plain')
  notes.length = 0
  const out8 = rp.settleRelayPlanFromText(ports, t8.id, store.get(t8.id), ['普通回复'], '普通回复', claimOf(store.get(t8.id)), { isMcp: false })
  check(out8 === '普通回复' && notes.length === 0 && store.get(t8.id)?.relayPlans === undefined, 'settle·无标记：零开销直通')
}

// ================= 6. 提示词注入面 =================
console.log('6. 提示词注入面：')
{
  check(p.CONTINUE_BLOCK.includes('施工计划登记') && p.CONTINUE_BLOCK.includes('<relay-plan'), 'CONTINUE_BLOCK：施工计划登记段已注入')
  check(p.CONTINUE_BLOCK.split('<continue').length - 1 === 1, 'CONTINUE_BLOCK 红线保持：单一 <continue 开标记（smoke-prompts 钉住）')
  check(p.CONTINUE_BLOCK.includes(rp.RELAY_PLAN_EXAMPLE_FINGERPRINT), 'CONTINUE_BLOCK：示例正文以防复述指纹开头（单一发射点）')
  check(rp.parseRelayPlan(p.CONTINUE_BLOCK) === null, 'CONTINUE_BLOCK 整块复述不会触发登记（示例带指纹）')
  check(p.CONTINUE_BLOCK.includes('用户明确要求仅讨论、暂停或停止时，不要登记'), 'CONTINUE_BLOCK：停止类意图不登记红线')
  check(p.MCP_CONTINUE_BLOCK.includes('agentdeck_register_relay_plan') && !p.MCP_CONTINUE_BLOCK.includes('<relay-plan'), 'MCP_CONTINUE_BLOCK：工具化登记说明，零 XML 标记')
  check(p.continuousRelayCue('mcp').includes('agentdeck_register_relay_plan'), '持续施工提示（MCP）：先登记施工计划')
  check(p.continuousRelayCue('prompt').includes('relay-plan'), '持续施工提示（Prompt）：先登记施工计划')
  check(p.buildMcpContinueBlock(false, false).includes('agentdeck_register_relay_plan'), 'buildMcpContinueBlock：首棒（canConcludeRelay=false）同样可登记')
  const sanitized = p.sanitizeTransferText('历史：<relay-plan reason="r">旧计划</relay-plan>')
  check(sanitized.includes('＜relay-plan') && !sanitized.includes('<relay-plan'), 'sanitizeTransferText：历史 relay-plan 标签消毒防回灌误触发')
}

console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`)
process.exit(failures === 0 ? 0 : 1)

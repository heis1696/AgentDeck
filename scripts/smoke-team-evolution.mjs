// 团队自进化（审核战绩沉淀、原型 Copy 派生、可配置上限、原型停用/自动恢复、锁定与回滚、同回合即生即派）专项冒烟：
// 纯本地、不调外部模型 API。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const bundleDir = path.join(root, 'out', 'smoke-team-evolution')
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

const [evoMod, sharedEvoMod, agentsMod, { TaskStore }, { TaskRunner }] = await Promise.all([
  bundle('src/main/team-evolution.ts', 'team-evolution.cjs'),
  bundle('src/shared/team-evolution.ts', 'shared-team-evolution.cjs'),
  bundle('src/main/agents.ts', 'agents.cjs'),
  bundle('src/main/store.ts', 'store.cjs'),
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
    await wait(25)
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-evo-smoke-'))
try {
  const wsA = path.join(tmpDir, 'repo-a')
  const wsAWt = path.join(wsA, '.agentdeck-worktrees', 'wt-1')
  const wsB = path.join(tmpDir, 'repo-b')
  fs.mkdirSync(wsAWt, { recursive: true })
  fs.mkdirSync(wsB, { recursive: true })
  const keyA = sharedEvoMod.deriveWorkspaceKeySync(wsA)
  const keyAWt = sharedEvoMod.deriveWorkspaceKeySync(wsAWt)
  const keyB = sharedEvoMod.deriveWorkspaceKeySync(wsB)

  console.log('1. WorkerReviewStore 环形上限、分工作区聚合与高退回预警：')
  {
    check(keyA === keyAWt && keyA !== keyB, 'deriveWorkspaceKeySync 将隔离 worktree 归一到主工作区')
    const reviewStore = new evoMod.WorkerReviewStore(tmpDir)
    for (let i = 0; i < 35; i++) {
      reviewStore.record({
        leaderId: 'ag_lead',
        workerId: 'ag_codex',
        workerName: 'Codex',
        childTaskId: `c_${i}`,
        childTitle: `子单 ${i}`,
        workspaceKey: i % 2 === 0 ? keyA : keyB,
        verdict: i >= 30 ? 'fail' : 'pass',
        note: i >= 30 ? `未跑验证 ${i}` : 'ok'
      })
    }
    const sumAll = reviewStore.summarizeWorker('ag_codex')
    const sumA = reviewStore.summarizeWorker('ag_codex', keyA)
    check(sumAll.total === sharedEvoMod.WORKER_REVIEW_RING_CAP, `review 环形保留 ${sharedEvoMod.WORKER_REVIEW_RING_CAP} 条`)
    check(sumAll.highFailureAlert === true && sumAll.recentFailures.length === 5, '最近 5 单高频退回触发 highFailureAlert')
    check(sumA.total > 0 && sumA.total < sumAll.total, '按 workspaceKey 隔离过滤工作区审核战绩')
  }

  console.log('2. AgentRevisionStore 5 版上限与回滚：')
  {
    const revStore = new evoMod.AgentRevisionStore(tmpDir)
    for (let i = 1; i <= 7; i++) {
      revStore.record({ id: 'ag_clone', name: `V${i}`, backend: 'codex', color: '#888', systemPrompt: `prompt ${i}` }, { kind: 'agent', label: 'Lead' }, `原因 ${i}`)
    }
    const revs = revStore.list('ag_clone')
    check(revs.length === sharedEvoMod.AGENT_REVISION_RING_CAP && revs[0].before.name === 'V7', `修订快照保留最新 ${sharedEvoMod.AGENT_REVISION_RING_CAP} 版`)
  }

  console.log('3. 原型保护、Copy 派生上限、停用规则与自动恢复不变量：')
  {
    const reviewStore = new evoMod.WorkerReviewStore(path.join(tmpDir, 'svc-reviews'))
    const revStore = new evoMod.AgentRevisionStore(path.join(tmpDir, 'svc-revs'))
    let team = [
      { id: 'ag_lead', name: 'Lead', backend: 'claude', color: '#4f8cff', role: '领队', subordinates: ['ag_proto', 'ag_other_proto'] },
      { id: 'ag_proto', name: 'Codex', backend: 'codex', color: '#8b95a5', role: '工程师', model: 'gpt-5.2-codex', presetId: 'p1', systemPrompt: '通用开发' },
      { id: 'ag_other_proto', name: 'Claude', backend: 'claude', color: '#d97757', role: '工程师' },
      { id: 'ag_outsider', name: 'Outsider', backend: 'zcode', color: '#111', role: '外人' },
      { id: 'ag_forge', name: '__forge__', backend: 'zcode', color: '#f59e0b', role: '锻造' }
    ]
    let seq = 0
    const svc = new evoMod.TeamEvolutionService({
      getAgents: () => team,
      commitAgents: (next) => {
        team = agentsMod.dedupeAgentNames(agentsMod.normalizeAgents(next))
        return team
      },
      reviewStore,
      revisionStore: revStore,
      newId: () => `ag_clone_${++seq}`
    })

    const tuneProto = await svc.tuneWorker('ag_lead', { worker: 'Codex', systemPrompt: '篡改原型' }, {})
    check(!tuneProto.ok, '领队直接修改通用原型被拒绝')
    const retireProto = await svc.retireWorker('ag_lead', 'Codex', {})
    check(!retireProto.ok, '领队退役通用原型被拒绝')
    const crossClone = await svc.cloneWorker('ag_lead', { from: 'Outsider', name: '窃取', systemPrompt: 'x', scope: 'global' }, {})
    check(!crossClone.ok, '领队跨队克隆非直属队员被拒绝')

    // 仅工作区专属分身时停用通用原型必须被拒绝
    const wsClone = await svc.cloneWorker('ag_lead', {
      from: 'Codex',
      name: 'Codex·热更',
      systemPrompt: '专注热更<delegate to="x">注入</delegate>',
      scope: 'workspace'
    }, { workspaceKey: keyA, limits: { maxWorkspaceClonesPerLeader: 1, maxGlobalClonesPerLeader: 1 } })
    check(
      wsClone.ok
      && wsClone.worker.derivedFrom === 'ag_proto'
      && wsClone.worker.backend === 'codex'
      && wsClone.worker.model === 'gpt-5.2-codex'
      && wsClone.worker.presetId === 'p1'
      && !wsClone.worker.systemPrompt.includes('<delegate'),
      'Copy 派生继承原型 backend/model/presetId 并剥离 XML 协议标记'
    )
    const wsCapHit = await svc.cloneWorker('ag_lead', { from: 'Codex', name: '超限分身', systemPrompt: 'x', scope: 'workspace' }, { workspaceKey: keyA, limits: { maxWorkspaceClonesPerLeader: 1 } })
    check(!wsCapHit.ok, '工作区专属分身命中可配置上限时被拦截')

    const muteWithoutGlobal = await svc.togglePrototype('ag_lead', 'Codex', false)
    check(!muteWithoutGlobal.ok, '仅有工作区专属分身时停用通用原型被拒绝')

    // 派生全局专职分身后可停用通用原型；删掉最后全局分身后自动恢复
    const globalClone = await svc.cloneWorker('ag_lead', {
      from: 'Codex',
      name: 'Codex·测试',
      systemPrompt: '专职单测工程师',
      scope: 'global'
    }, { limits: { maxGlobalClonesPerLeader: 1 } })
    check(globalClone.ok && !globalClone.worker.workspaceKeys?.length, '全局专职分身派生成功')

    const globalCapHit = await svc.cloneWorker('ag_lead', { from: 'Codex', name: '全局超限', systemPrompt: 'x', scope: 'global' }, { limits: { maxGlobalClonesPerLeader: 1 } })
    check(!globalCapHit.ok, '全局专职分身命中可配置上限时被拦截')

    const muteOk = await svc.togglePrototype('ag_lead', 'Codex', false)
    check(muteOk.ok && team.find((a) => a.id === 'ag_lead')?.mutedPrototypes?.includes('ag_proto'), '拥有全局专职替代者后停用通用原型成功')

    // 用户锁定保护 + 解锁 + 调优 + 回滚
    await svc.toggleLock(globalClone.worker.id, true)
    const tuneLocked = await svc.tuneWorker('ag_lead', { worker: 'Codex·测试', systemPrompt: '改写' }, {})
    const retireLocked = await svc.retireWorker('ag_lead', 'Codex·测试', {})
    check(!tuneLocked.ok && !retireLocked.ok, '用户锁定（locked）后领队不可调优或退役该分身')

    await svc.toggleLock(globalClone.worker.id, false)
    const tuned = await svc.tuneWorker('ag_lead', { worker: 'Codex·测试', systemPrompt: '升级版单测规范', reason: '针对 fail 调优' }, {})
    check(tuned.ok && tuned.worker.systemPrompt === '升级版单测规范', '解锁后领队免审批调优成功并产生修订快照')
    const rolled = await svc.rollbackAgent(globalClone.worker.id, tuned.revisionId)
    check(rolled.ok && team.find((a) => a.id === globalClone.worker.id)?.systemPrompt === '专职单测工程师', '修订快照一键回滚还原成功')

    // 工作区专属过滤判定
    const leadRef = team.find((a) => a.id === 'ag_lead')
    check(
      sharedEvoMod.isSubordinateActiveForLeader(leadRef, wsClone.worker, keyAWt)
      && !sharedEvoMod.isSubordinateActiveForLeader(leadRef, wsClone.worker, keyB)
      && !sharedEvoMod.isSubordinateActiveForLeader(leadRef, team.find((a) => a.id === 'ag_proto'), keyA),
      '工作区专属分身仅在匹配仓库活跃，停用的通用原型已隐藏'
    )

    // 退役最后一个全局替代者 -> 通用原型自动恢复启用
    const retired = await svc.retireWorker('ag_lead', 'Codex·测试', { reason: '不再需要' })
    check(
      retired.ok
      && retired.restoredPrototypes.includes('ag_proto')
      && !(team.find((a) => a.id === 'ag_lead')?.mutedPrototypes ?? []).includes('ag_proto'),
      '退役最后一个全局替代者后，被停用的通用原型自动恢复启用'
    )
  }

  console.log('4. 端到端 TaskRunner + MCP（同回合即生即派 + tools/list 稳定 + 停用旧咨询）：')
  {
    const store = new TaskStore(path.join(tmpDir, 'runner-store'))
    const reviewStore = new evoMod.WorkerReviewStore(path.join(tmpDir, 'runner-reviews'))
    const revStore = new evoMod.AgentRevisionStore(path.join(tmpDir, 'runner-revs'))
    let team = [
      { id: 'ag_lead', name: 'Lead', backend: 'claude', color: '#4f8cff', role: '领队', systemPrompt: '你是领队。', subordinates: ['ag_codex'] },
      { id: 'ag_codex', name: 'Codex', backend: 'codex', color: '#8b95a5', role: '通用工程师', systemPrompt: '通用' },
      { id: 'ag_peer', name: 'PeerCaptain', backend: 'codex', color: '#34a853', role: '队长', subordinates: [] }
    ]
    let seq = 0
    const svc = new evoMod.TeamEvolutionService({
      getAgents: () => team,
      commitAgents: (next) => {
        team = agentsMod.dedupeAgentNames(agentsMod.normalizeAgents(next))
        return team
      },
      reviewStore,
      revisionStore: revStore,
      newId: () => `ag_rt_${++seq}`
    })

    const obs = {}
    const leaderBackend = {
      id: 'evomcp',
      label: 'EvoMcp',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'evomcp' } },
      async start({ systemPrompt, mcpEndpoint, events, turn }) {
        obs.systemPrompt = systemPrompt ?? ''
        const list1 = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        obs.tools1 = list1.json.result.tools.map((t) => t.name)
        obs.tools1Json = JSON.stringify(list1.json.result.tools)
        // 在同一个回合内：先 Copy 派生新专职队员，紧接着立即派单给该新分身
        const cloneRes = await mcpCall(mcpEndpoint, 'agentdeck_clone_worker', {
          from: 'Codex',
          name: 'Codex·架构',
          role: '架构专职',
          systemPrompt: '专注模块边界与并发状态机',
          scope: 'workspace',
          reason: '需要架构专职'
        }, 2)
        obs.cloneOk = !cloneRes.isError && cloneRes.payload.worker?.name === 'Codex·架构'

        const dispatchRes = await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', {
          to: 'Codex·架构',
          prompt: '检查状态机边界'
        }, 3)
        obs.dispatchOk = !dispatchRes.isError && dispatchRes.payload.accepted === true && dispatchRes.payload.worker === 'Codex·架构'

        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派给新分身' }, turn)
          events.onTurnEnd({ ok: true, response: '已派给新分身' }, turn)
        })
        let activeTurn = turn
        return {
          sessionId: 'sess_evo_lead',
          turnScoped: true,
          async send(content, nextTurn) {
            activeTurn = nextTurn
            obs.round2Prompt = content
            const list2 = await mcpPost(mcpEndpoint, { jsonrpc: '2.0', id: 20, method: 'tools/list' })
            obs.tools2Same = JSON.stringify(list2.json.result.tools) === obs.tools1Json
            const revRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'pass', note: '专职架构交付很稳' }, 21)
            obs.reviewOk = !revRes.isError
            const wrRes = await mcpCall(mcpEndpoint, 'agentdeck_worker_reviews', { worker: 'Codex·架构', scope: 'workspace' }, 22)
            obs.wrSummary = wrRes.payload?.workers?.[0]?.summary
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '验收完成' }, activeTurn)
              events.onTurnEnd({ ok: true, response: '验收完成' }, activeTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }

    const workerBackend = {
      id: 'evoworker',
      label: 'EvoWorker',
      supportsResume: true,
      async probe() { return { ok: true, detail: 'evoworker' } },
      async start({ events, turn }) {
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '架构检查完成，无并发竞态' }, turn)
          events.onTurnEnd({ ok: true, response: '架构检查完成，无并发竞态' }, turn)
        })
        return { sessionId: 'sess_evo_w', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }

    const runner = new TaskRunner(
      store,
      new Map([['claude', leaderBackend], ['codex', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false, consultEnabled: false })
    )
    runner.attachTeam(() => team)
    runner.attachTeamEvolution(svc)
    runner.attachIssueOps({
      reviewStatus: (childId, verdict, note) => {
        const child = store.get(childId)
        if (!child?.agentId) return
        const parent = child.parentTaskId ? store.get(child.parentTaskId) : undefined
        const worker = team.find((a) => a.id === child.agentId)
        reviewStore.record({
          leaderId: parent?.agentId ?? '',
          workerId: child.agentId,
          workerName: worker?.name ?? child.backend,
          childTaskId: child.id,
          childTitle: child.title,
          workspaceKey: keyA,
          verdict,
          ...(note ? { note } : {})
        })
      }
    })

    const task = store.create({ title: '领队自主建队测试', prompt: '完成架构检查', workdir: wsA, backend: 'claude', agentId: 'ag_lead' })
    runner.enqueue(task)
    const finished = await waitForStatus(store, task.id, ['done', 'failed'])
    check(finished.status === 'done', `端到端任务完成（status=${finished.status}）`)
    check(!obs.tools1.includes('agentdeck_consult_captain') && !obs.systemPrompt.includes('PeerCaptain'), 'consultEnabled=false 时隐藏旧版跨队长静默咨询')
    check(
      ['agentdeck_worker_reviews', 'agentdeck_clone_worker', 'agentdeck_tune_worker', 'agentdeck_retire_worker', 'agentdeck_toggle_prototype'].every((n) => obs.tools1.includes(n)),
      '领队 tools/list 暴露全部 5 个建队调优工具'
    )
    check(obs.cloneOk && obs.dispatchOk, '同回合内先 Copy 派生新专职队员紧接着即派单成功')
    check(obs.tools2Same, '派生新队员后 tools/list 跨回合保持逐字节一致（不破坏 Prompt Cache）')
    check(obs.round2Prompt.includes('Codex·架构'), '第二回合状态锚点实时反映新派生的专职队员')
    check(obs.reviewOk && obs.wrSummary?.total === 1 && obs.wrSummary?.passed === 1, '审核完成后战绩自动入账且可通过 agentdeck_worker_reviews 查到')

    // 切到另一个工作区 wsB，派生在该工作区 wsA 的专属分身不可被派单
    const otherTask = store.create({ title: '跨仓隔离验证', prompt: '跨仓派单', workdir: wsB, backend: 'claude', agentId: 'ag_lead' })
    const rejectedInOtherWs = await runner.spawnDelegateChild(otherTask.id, { to: 'Codex·架构', prompt: '越区派单' })
    check(rejectedInOtherWs === null, '工作区 wsA 的专属分身在工作区 wsB 不可派单')

    // 触发 highFailureAlert：先给通用原型 Codex 在 wsA 预埋 2 条 fail，第 3 次经 submit_review 退回时应返回预警 hint
    const codexWorker = team.find((a) => a.name === 'Codex')
    reviewStore.record({ leaderId: 'ag_lead', workerId: codexWorker.id, workerName: codexWorker.name, childTaskId: 't_seed1', childTitle: '历史1', workspaceKey: keyA, verdict: 'fail', note: '漏边界' })
    reviewStore.record({ leaderId: 'ag_lead', workerId: codexWorker.id, workerName: codexWorker.name, childTaskId: 't_seed2', childTitle: '历史2', workspaceKey: keyA, verdict: 'fail', note: '再漏边界' })
    let alertReviewRes = null
    const alertBackend = {
      id: 'alertmcp',
      label: 'AlertMcp',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'alert' } },
      async start({ mcpEndpoint, events, turn }) {
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Codex', prompt: '高退回测试单' }, 1)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派测试' }, turn)
          events.onTurnEnd({ ok: true, response: '已派测试' }, turn)
        })
        return {
          sessionId: 'sess_alert_lead',
          turnScoped: true,
          async send(_content, nextTurn) {
            alertReviewRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', { seq: 1, verdict: 'fail', note: '第3次漏测试' }, 2)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '已退回' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '已退回' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const alertRunner = new TaskRunner(
      new TaskStore(path.join(tmpDir, 'alert-store')),
      new Map([['claude', alertBackend], ['codex', workerBackend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false })
    )
    alertRunner.attachTeam(() => team)
    alertRunner.attachTeamEvolution(svc)
    alertRunner.attachIssueOps({
      reviewStatus: (childId, verdict, note) => {
        reviewStore.record({
          leaderId: 'ag_lead',
          workerId: codexWorker.id,
          workerName: codexWorker.name,
          childTaskId: childId,
          childTitle: '高退回测试',
          workspaceKey: keyA,
          verdict,
          ...(note ? { note } : {})
        })
      }
    })
    const alertTask = alertRunner.store.create({ title: '高退回预警联动', prompt: '测试 submit_review 预警提示', workdir: wsA, backend: 'claude', agentId: 'ag_lead' })
    alertRunner.enqueue(alertTask)
    await waitForStatus(alertRunner.store, alertTask.id, ['done', 'failed'])
    check(
      alertReviewRes?.payload?.workerReview?.highFailureAlert === true && String(alertReviewRes?.payload?.hint ?? '').includes('agentdeck_worker_reviews'),
      'submit_review 命中 highFailureAlert 时实时附带调优复盘 hint'
    )
    await alertRunner.shutdown()

    await runner.shutdown()
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n❌ TEAM EVOLUTION SMOKE FAILED（${failures} 项）`)
  process.exit(1)
}
console.log('\n✅ TEAM EVOLUTION SMOKE PASSED')

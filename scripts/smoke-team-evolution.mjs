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
const bundle = async (source, name, plugins = []) => {
  const outfile = path.join(bundleDir, name)
  await build({
    entryPoints: [path.join(root, source)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['electron'],
    plugins,
    logLevel: 'silent'
  })
  return import(pathToFileURL(outfile).href)
}

const agentStorageStub = {
  name: 'agent-storage-electron-stub',
  setup(builder) {
    builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'js',
      contents: 'exports.app = { getPath: () => globalThis.__teamEvolutionUserData }'
    }))
  }
}

const [evoMod, sharedEvoMod, agentsMod, { TaskStore }, { TaskRunner }] = await Promise.all([
  bundle('src/main/team-evolution.ts', 'team-evolution.cjs'),
  bundle('src/shared/team-evolution.ts', 'shared-team-evolution.cjs'),
  bundle('src/main/agents.ts', 'agents.cjs', [agentStorageStub]),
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

  console.log('公共队员')
  {
    const { isLeaderLikeAgent, resolveSubordinateIds, resolveActiveSubordinates } = sharedEvoMod
    const explicit = { id: 'ag_explicit', name: '直属队员', backend: 'codex', role: '工程师' }
    const publicWorker = { id: 'ag_public', name: '公共队员', backend: 'codex', isPublic: true }
    const secondPublic = { id: 'ag_second_public', name: '另一位公共队员', backend: 'codex', isPublic: true }
    const leader = { id: 'ag_public_lead', name: '公共编制领队', backend: 'claude', subordinates: [explicit.id] }
    const roleLeader = { ...leader, role: '领队', subordinates: [] }
    const markedLeader = { ...leader, role: '工程师', subordinates: [], isLeader: true }
    const systemAgent = { id: 'ag_forge', name: '锻造师', backend: 'codex', isPublic: true }
    const team = [publicWorker, explicit, leader]

    check(isLeaderLikeAgent(leader) === true, '有显式队员即认定为队长')
    check(isLeaderLikeAgent({ role: '领队' }) === true, '仅领队定位也认定为队长')
    check(isLeaderLikeAgent({ role: 'captain' }) === true && isLeaderLikeAgent({ role: 'LEADER' }) === true, '英文队长定位匹配不区分大小写')
    check(isLeaderLikeAgent(explicit) === false, '无队员的工程师属于单兵')
    check(isLeaderLikeAgent(markedLeader) === true, '普通定位无队员时可显式标记为队长')
    check(isLeaderLikeAgent({ ...markedLeader, isLeader: false }) === false, 'false 不会把普通单兵认作队长')
    check(isLeaderLikeAgent({ ...roleLeader, isLeader: false }) === true, 'false 不覆盖默认队长判据')
    check(isLeaderLikeAgent(undefined) === false, '缺少 Agent 时队长判据返回 false')

    const checkIds = (agent, roster, expected, label) => {
      check(JSON.stringify(resolveSubordinateIds(agent, roster)) === JSON.stringify(expected), label)
    }
    checkIds(leader, team, [explicit.id, publicWorker.id], '公共队员追加在显式队员之后')
    checkIds({ ...leader, subordinates: [publicWorker.id, explicit.id] }, team, [publicWorker.id, explicit.id], '显式公共队员去重并保留显式位置')
    checkIds(explicit, team, [], '无显式队员的工程师保持空名单')
    checkIds(roleLeader, [publicWorker, explicit, roleLeader], [publicWorker.id], '仅靠角色判定的领队也并入公共队员')
    for (const isPublic of [false, true]) {
      const marked = { ...markedLeader, isPublic }
      const roster = [marked, explicit, publicWorker, secondPublic]
      checkIds(marked, roster, [publicWorker.id, secondPublic.id], `显式队长并入公共队员且排除自身（isPublic=${isPublic}）`)
      check(JSON.stringify(resolveActiveSubordinates(marked, roster).map((agent) => agent.id))
        === JSON.stringify([publicWorker.id, secondPublic.id]), `显式队长的活跃名单包含公共队员且排除自身（isPublic=${isPublic}）`)
    }
    const publicLeader = { ...leader, isPublic: true }
    checkIds(publicLeader, [publicLeader, explicit, publicWorker], [explicit.id, publicWorker.id], '公共领队的名单排除自己')
    checkIds(leader, [...team, systemAgent], [explicit.id, publicWorker.id], '虚拟合并忽略强制标为公共的系统 Agent')
    checkIds(undefined, team, [], '缺少队长时解析为空名单')
    checkIds(leader, [secondPublic, ...team], [explicit.id, secondPublic.id, publicWorker.id], '多个公共队员按名册顺序追加')
    checkIds(leader, [{ ...publicWorker, isPublic: false }, explicit, leader], [explicit.id], '取消公共标记后自动移出有效名单')
    check(leader.subordinates.length === 1 && leader.subordinates[0] === explicit.id, '虚拟合并保持原始显式名单')

    const disabledPublic = { ...publicWorker, disabled: true }
    checkIds(leader, [disabledPublic, explicit, leader], [explicit.id, publicWorker.id], 'ID 名单保留停用的公共队员')
    check(!resolveActiveSubordinates(leader, [disabledPublic, explicit, leader]).some((agent) => agent.id === publicWorker.id), '活跃名单过滤停用的公共队员')
    const mutedLeader = { ...leader, mutedPrototypes: [publicWorker.id] }
    check(!resolveActiveSubordinates(mutedLeader, [publicWorker, explicit, mutedLeader]).some((agent) => agent.id === publicWorker.id), '活跃名单过滤领队停用的公共原型')
    const scopedTeam = [{ ...publicWorker, workspaceKeys: ['ws1'] }, explicit, leader]
    check(resolveActiveSubordinates(leader, scopedTeam, 'ws1').some((agent) => agent.id === publicWorker.id), '活跃名单保留工作区匹配的公共队员')
    check(['ws2', undefined].every((key) => !resolveActiveSubordinates(leader, scopedTeam, key).some((agent) => agent.id === publicWorker.id)), '活跃名单过滤工作区不匹配或未指定时的公共队员')
    const systemLeader = { ...leader, subordinates: [explicit.id, systemAgent.id] }
    const systemTeam = [publicWorker, explicit, systemAgent, systemLeader]
    check(resolveActiveSubordinates(systemLeader, systemTeam).some((agent) => agent.id === systemAgent.id), '活跃名单默认保留显式系统 Agent')
    check(!resolveActiveSubordinates(systemLeader, systemTeam, undefined, { excludeSystemAgents: true }).some((agent) => agent.id === systemAgent.id), '活跃名单按选项剔除显式系统 Agent')

    const service = new evoMod.TeamEvolutionService({
      getAgents: () => team,
      commitAgents: () => team,
      reviewStore: new evoMod.WorkerReviewStore(path.join(tmpDir, 'public-reviews')),
      revisionStore: new evoMod.AgentRevisionStore(path.join(tmpDir, 'public-revisions'))
    })
    const allReviews = service.getReviews(leader.id)
    check(allReviews.ok && allReviews.workers.some((worker) => worker.id === publicWorker.id), 'getReviews 汇总包含公共队员')
    const workerReviews = service.getReviews(leader.id, publicWorker.name)
    check(workerReviews.ok && workerReviews.workers.length === 1 && workerReviews.workers[0].id === publicWorker.id, 'getReviews 按名称命中公共队员')
  }

  {
    const userData = path.join(tmpDir, 'public-agent-storage')
    fs.mkdirSync(userData)
    globalThis.__teamEvolutionUserData = userData
    try {
      const { saveAgents, loadAgents } = agentsMod
      const { resolveActiveSubordinates } = sharedEvoMod
      const rosterFile = path.join(userData, 'agents.json')
      const savedRoster = () => fs.readFileSync(rosterFile, 'utf8')
      const publicLeader = { id: 'ag_public_lead', name: '公共编制领队', backend: 'claude', color: '#4f8cff', role: '领队', subordinates: ['ag_global_replacement'] }
      const otherLeader = { ...publicLeader, id: 'ag_other_lead', name: '另一位领队', subordinates: [] }
      const prototype = { id: 'ag_public_proto', name: '公共原型', backend: 'codex', color: '#8b95a5', isPublic: true }
      const replacement = { ...prototype, id: 'ag_global_replacement', name: '全局替代者', isPublic: false, derivedFrom: prototype.id, ownerLeaderId: publicLeader.id }
      const scopedWorker = {
        ...prototype, id: 'ag_scoped_public', name: '工作区公共分身', derivedFrom: prototype.id,
        ownerLeaderId: otherLeader.id, workspaceKeys: ['ws-a'], model: 'scoped-model', presetId: 'scoped-preset'
      }
      const legacyWorker = { ...prototype, id: 'ag_legacy_public', name: '存量公共分身', derivedFrom: prototype.id }
      const baseTeam = [publicLeader, otherLeader, prototype, replacement, scopedWorker]
      saveAgents(baseTeam)
      const options = {
        getAgents: loadAgents,
        commitAgents: saveAgents,
        reviewStore: new evoMod.WorkerReviewStore(userData),
        revisionStore: new evoMod.AgentRevisionStore(userData)
      }
      const service = new evoMod.TeamEvolutionService(options)
      const hasActivePrototype = (leader, roster) => resolveActiveSubordinates(leader, roster).some((agent) => agent.id === prototype.id)

      const muted = await service.togglePrototype(publicLeader.id, prototype.name, false)
      const mutedRoster = loadAgents()
      const mutedLeader = mutedRoster.find((agent) => agent.id === publicLeader.id)
      check(muted.ok && muted.active === false && mutedLeader?.mutedPrototypes?.includes(prototype.id)
        && !mutedLeader.subordinates.includes(prototype.id) && !hasActivePrototype(mutedLeader, mutedRoster)
        && hasActivePrototype(mutedRoster.find((agent) => agent.id === otherLeader.id), mutedRoster),
      '保存回读：仅虚拟加入的公共原型在本队停用，另一队仍可派')
      const mutedClone = await service.cloneWorker(publicLeader.id, { from: prototype.name, name: '停用来源试克隆', systemPrompt: '执行核查', scope: 'global' }, {})
      check(!mutedClone.ok && mutedClone.error.includes('不能作为克隆来源'), '克隆来源：领队停用的公共原型不可克隆')
      const restored = await service.togglePrototype(publicLeader.id, prototype.name, true)
      const restoredRoster = loadAgents()
      const restoredLeader = restoredRoster.find((agent) => agent.id === publicLeader.id)
      check(restored.ok && restored.active === true && !restoredLeader?.mutedPrototypes?.includes(prototype.id)
        && hasActivePrototype(restoredLeader, restoredRoster), '保存回读：重新启用公共原型后恢复派发')

      const cloneInput = { from: scopedWorker.name, name: '核查分身', systemPrompt: '执行核查', scope: 'workspace' }
      const beforeClone = savedRoster()
      for (const workspaceKey of ['ws-b', undefined]) {
        const cloned = await service.cloneWorker(publicLeader.id, cloneInput, { workspaceKey })
        check(!cloned.ok && cloned.error === `源队员 "${scopedWorker.name}" 在当前工作区不可用，不能作为克隆来源`
          && savedRoster() === beforeClone, `克隆来源：${workspaceKey ?? '缺省工作区'}拒绝且名册不变`)
      }
      const scopedClone = await service.cloneWorker(publicLeader.id, cloneInput, { workspaceKey: 'ws-a' })
      check(scopedClone.ok && scopedClone.worker.workspaceKeys?.includes('ws-a') && scopedClone.worker.model === scopedWorker.model
        && scopedClone.worker.presetId === scopedWorker.presetId && loadAgents().some((agent) => agent.id === scopedClone.worker.id),
      '克隆来源：ws-a 允许克隆并保存继承的 model 与 presetId')

      for (const [explicit, ownerLeaderId, label, allowed, expectedError] of [
        [false, undefined, '仅虚拟且无归属', false, /是公共队员且不属于当前领队派生.*agentdeck_clone_worker/],
        [false, otherLeader.id, '仅虚拟且归属其他领队', false, /是公共队员且不属于当前领队派生/],
        [true, otherLeader.id, '显式加入但归属其他领队', false, /不属于当前领队派生，无权(?:修改|退役)$/],
        [true, undefined, '显式加入且无归属', true],
        [false, publicLeader.id, '仅虚拟且归属当前领队', true]
      ]) {
        const leader = explicit ? { ...publicLeader, subordinates: [...publicLeader.subordinates, legacyWorker.id] } : publicLeader
        saveAgents([leader, ...baseTeam.slice(1), { ...legacyWorker, ownerLeaderId }])
        const before = savedRoster()
        const tuned = await service.tuneWorker(leader.id, { worker: legacyWorker.name, systemPrompt: '更新核查要求' }, {})
        const retired = await service.retireWorker(leader.id, legacyWorker.name, {})
        if (allowed) {
          check(tuned.ok && tuned.worker.systemPrompt === '更新核查要求' && retired.ok && retired.retiredId === legacyWorker.id
            && !loadAgents().some((agent) => agent.id === legacyWorker.id), `调优与退役：${label}均成功`)
        } else {
          check(!tuned.ok && expectedError.test(tuned.error) && !retired.ok && expectedError.test(retired.error)
            && savedRoster() === before, `调优与退役：${label}均被拒绝且名册不变`)
        }
      }

      const normalizeWithoutReplacement = new evoMod.TeamEvolutionService({
        ...options,
        commitAgents: (team) => saveAgents(team.filter((agent) => agent.id !== replacement.id))
      })
      const rejectedMute = await normalizeWithoutReplacement.togglePrototype(publicLeader.id, prototype.name, false)
      check(!rejectedMute.ok && rejectedMute.error.includes('保存后') && rejectedMute.error.includes('启用')
        && hasActivePrototype(loadAgents().find((agent) => agent.id === publicLeader.id), loadAgents()),
      '保存状态校验：提交时失去全局替代者，停用返回失败并报告原型仍启用')
    } finally {
      delete globalThis.__teamEvolutionUserData
    }
  }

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
      { id: 'ag_proto', name: 'Codex', backend: 'codex', color: '#8b95a5', role: '工程师', model: 'gpt-5.2-codex', presetId: 'p1', maxConcurrentTasks: 1, systemPrompt: '通用开发' },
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
      && wsClone.worker.maxConcurrentTasks === 1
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
    check(team.find((a) => a.id === globalClone.worker.id)?.maxConcurrentTasks === 1, '锁定和被拒绝的修改保留并发上限')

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

    // 用户停用开关：disabled 归一化保真，且仍在编制里的停用成员对领队不可见
    const disabledWorker = agentsMod.normalizeAgent({ ...wsClone.worker, disabled: true })
    const enabledAgain = agentsMod.normalizeAgent({ ...disabledWorker, disabled: false })
    check(
      disabledWorker?.disabled === true
      && enabledAgain?.disabled === undefined
      && !sharedEvoMod.isSubordinateActiveForLeader(leadRef, disabledWorker, keyAWt)
      && sharedEvoMod.isSubordinateActiveForLeader(leadRef, enabledAgain, keyAWt),
      'disabled=true 归一化保真，停用成员即使仍在领队名下也不活跃'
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

        obs.dirtyTune = await mcpCall(mcpEndpoint, 'agentdeck_tune_worker', {
          worker: 'Codex·架构', note: '不应生效', sharedWorkspace: false, locked: false
        }, 4)
        obs.tune = await mcpCall(mcpEndpoint, 'agentdeck_tune_worker', {
          worker: 'Codex·架构', note: '待用户确认的备注'
        }, 5)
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
            obs.wrRecentRecords = wrRes.payload?.workers?.[0]?.recentRecords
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
    const tunedWorker = team.find((a) => a.name === 'Codex·架构')
    const pending = svc.listTuneProposals().proposals
    check(
      obs.dirtyTune?.isError && obs.dirtyTune.payload.error.includes('sharedWorkspace') && obs.dirtyTune.payload.error.includes('locked')
      && !obs.tune?.isError && obs.tune?.payload.pending && !('revisionId' in obs.tune.payload)
      && pending.length === 1 && pending[0].id === obs.tune.payload.proposalId && pending[0].taskId === task.id
      && !tunedWorker?.note && revStore.list(tunedWorker.id).length === 0
      && obs.systemPrompt.includes('确认保存'),
      'MCP 调优拒绝混合安全字段，合法调用仅提交待人工确认提案'
    )
    check(obs.cloneOk && obs.dispatchOk, '同回合内先 Copy 派生新专职队员紧接着即派单成功')
    check(obs.tools2Same, '派生新队员后 tools/list 跨回合保持逐字节一致（不破坏 Prompt Cache）')
    check(obs.round2Prompt.includes('Codex·架构'), '第二回合状态锚点实时反映新派生的专职队员')
    check(obs.reviewOk && obs.wrSummary?.total === 1 && obs.wrSummary?.passed === 1, '审核完成后战绩自动入账且可通过 agentdeck_worker_reviews 查到')
    check(
      Array.isArray(obs.wrRecentRecords)
      && obs.wrRecentRecords.length === 1
      && !('reviewActions' in obs.wrRecentRecords[0]),
      'MCP agentdeck_worker_reviews 返回的 recentRecords 不泄露 reviewActions'
    )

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

  console.log('5. 断言 35｜fail → 追问 → pass 动作历史留痕与汇总战绩旧口径一致：')
  {
    const dirMeta = path.join(tmpDir, 'a35-meta')
    const dirCtrl = path.join(tmpDir, 'a35-ctrl')
    const storeMeta = new evoMod.WorkerReviewStore(dirMeta)
    const storeCtrl = new evoMod.WorkerReviewStore(dirCtrl)

    const baseFlip = {
      leaderId: 'ag_lead',
      workerId: 'ag_w35',
      workerName: 'Worker35',
      childTaskId: 'c_flip_1',
      childTitle: '实现审核动作历史',
      workspaceKey: keyA,
      thinking: 'high',
      isolatedWorktree: true
    }

    storeMeta.record({
      ...baseFlip,
      ts: 1000,
      verdict: 'fail',
      note: '缺少边界测试',
      meta: {
        dispatchId: 'dsp_flip_01',
        requestSpanId: 'rsp_01',
        batchId: 'bat_01',
        childRunId: 'run_c1',
        deliveryVersion: 'run:run_c1',
        reviewedHead: '1111aaaa',
        taskType: 'feature',
        followUpCount: 0
      }
    })
    storeCtrl.record({ ...baseFlip, ts: 1000, verdict: 'fail', note: '缺少边界测试' })

    storeMeta.record({
      ...baseFlip,
      ts: 2000,
      verdict: 'pass',
      note: '追问补齐边界测试后通过',
      meta: {
        dispatchId: 'dsp_flip_01',
        requestSpanId: 'rsp_01',
        batchId: 'bat_01',
        childRunId: 'run_c2',
        deliveryVersion: 'run:run_c2',
        reviewedHead: '2222bbbb',
        taskType: 'feature',
        followUpCount: 1
      }
    })
    storeCtrl.record({ ...baseFlip, ts: 2000, verdict: 'pass', note: '追问补齐边界测试后通过' })

    const afterFlip = storeMeta.listRecent('ag_w35', keyA)
    const actions = afterFlip[0]?.reviewActions ?? []
    check(afterFlip.length === 1 && afterFlip[0].verdict === 'pass', '35.1 fail → 追问 → pass 最终战绩保持 1 条且为 pass')
    check(
      actions.length === 2
      && actions[0].verdict === 'fail' && actions[0].ts === 1000 && actions[0].note === '缺少边界测试'
      && actions[1].verdict === 'pass' && actions[1].ts === 2000 && actions[1].note === '追问补齐边界测试后通过',
      '35.2 reviewActions 保留两条且次序为 fail → pass'
    )
    check(
      actions[0].dispatchId === 'dsp_flip_01'
      && actions[1].dispatchId === 'dsp_flip_01'
      && actions[0].childRunId === 'run_c1'
      && actions[1].childRunId === 'run_c2'
      && actions[0].childRunId !== actions[1].childRunId
      && actions[0].deliveryVersion === 'run:run_c1'
      && actions[1].deliveryVersion === 'run:run_c2'
      && actions[0].followUpCount === 0
      && actions[1].followUpCount === 1
      && actions[0].taskType === 'feature'
      && actions[1].reviewedHead === '2222bbbb',
      '35.3 两条动作共享 dispatchId、childRunId 不同、deliveryVersion 为各自的 run:<childRunId>'
    )

    // 持久化落盘与重载一致性（schemaVersion 保持 1）
    const persistedJson = JSON.parse(fs.readFileSync(path.join(dirMeta, 'worker-reviews.json'), 'utf8'))
    const reloaded = new evoMod.WorkerReviewStore(dirMeta)
    const reloadedActions = reloaded.listRecent('ag_w35', keyA)[0]?.reviewActions ?? []
    check(
      persistedJson.schemaVersion === 1
      && JSON.stringify(reloadedActions) === JSON.stringify(actions),
      '35.4 落盘保持 schemaVersion=1 且重新加载后 reviewActions 完整无损'
    )

    // 追加同组多条 pass/fail 对照输入（触发 recentFailures 与 highFailureAlert），校验所有汇总字段逐字节一致
    const extraInputs = [
      { childTaskId: 'c_p2', childTitle: '单2', ts: 3000, verdict: 'pass', note: 'ok', meta: { dispatchId: 'dsp_2', childRunId: 'run_2', deliveryVersion: 'run:run_2', taskType: 'bugfix', followUpCount: 0 } },
      { childTaskId: 'c_f3', childTitle: '单3', ts: 4000, verdict: 'fail', note: '退回3', meta: { dispatchId: 'dsp_3', childRunId: 'run_3', deliveryVersion: 'run:run_3', taskType: 'refactor', followUpCount: 0 } },
      { childTaskId: 'c_f4', childTitle: '单4', ts: 5000, verdict: 'fail', note: '退回4', meta: { dispatchId: 'dsp_4', childRunId: 'run_4', deliveryVersion: 'run:run_4', taskType: 'test', followUpCount: 0 } },
      { childTaskId: 'c_f5', childTitle: '单5', ts: 6000, verdict: 'fail', note: '退回5', meta: { dispatchId: 'dsp_5', childRunId: 'run_5', deliveryVersion: 'run:run_5', taskType: 'docs', followUpCount: 0 } }
    ]
    for (const item of extraInputs) {
      const { meta, ...withoutMeta } = item
      storeMeta.record({ leaderId: 'ag_lead', workerId: 'ag_w35', workerName: 'Worker35', workspaceKey: keyA, ...item })
      storeCtrl.record({ leaderId: 'ag_lead', workerId: 'ag_w35', workerName: 'Worker35', workspaceKey: keyA, ...withoutMeta })
    }
    const sumMeta = storeMeta.summarizeWorker('ag_w35', keyA)
    const sumCtrl = storeCtrl.summarizeWorker('ag_w35', keyA)
    check(
      sumMeta.total === 5
      && sumMeta.passed === 2
      && sumMeta.failed === 3
      && sumMeta.passRate === 2 / 5
      && sumMeta.highFailureAlert === true
      && sumMeta.recentFailures.length === 3
      && JSON.stringify(sumMeta) === JSON.stringify(sumCtrl),
      '35.5 带 meta 与不带 meta 对照组的 total/passed/failed/passRate/recentFailures/highFailureAlert 汇总完全一致'
    )
  }

  console.log('6. 断言 36｜无 meta 审核与升级前旧记录补录第一条动作：')
  {
    const dir36 = path.join(tmpDir, 'a36-legacy')
    fs.mkdirSync(dir36, { recursive: true })
    // 写入升级前的旧文件（无 reviewActions 字段）
    fs.writeFileSync(path.join(dir36, 'worker-reviews.json'), JSON.stringify({
      schemaVersion: 1,
      byWorker: {
        ag_w36: [
          {
            id: 'rev_legacy_1',
            ts: 1100,
            leaderId: 'ag_lead',
            workerId: 'ag_w36',
            workerName: 'Worker36',
            childTaskId: 'c_legacy_note',
            childTitle: '旧单含备注',
            workspaceKey: keyA,
            verdict: 'fail',
            note: '升级前的退回原因'
          },
          {
            id: 'rev_legacy_2',
            ts: 1200,
            leaderId: 'ag_lead',
            workerId: 'ag_w36',
            workerName: 'Worker36',
            childTaskId: 'c_legacy_nonote',
            childTitle: '旧单无备注',
            workspaceKey: keyA,
            verdict: 'fail'
          }
        ]
      }
    }, null, 2))

    const store36 = new evoMod.WorkerReviewStore(dir36)
    const loadedLegacy = store36.listRecent('ag_w36', keyA)
    check(
      loadedLegacy.length === 2
      && loadedLegacy.every((r) => r.reviewActions === undefined),
      '36.1 升级前旧文件（无 reviewActions）照常加载'
    )

    // 不带 meta 的全新审核：写 1 条 reviewActions 且无任何身份字段
    const freshNoMeta = store36.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w36',
      workerName: 'Worker36',
      childTaskId: 'c_fresh_nometa',
      childTitle: '无身份新单',
      workspaceKey: keyA,
      ts: 1500,
      verdict: 'pass',
      note: '直接通过'
    })
    const metaKeys = ['dispatchId', 'requestSpanId', 'batchId', 'childRunId', 'deliveryVersion', 'reviewedHead', 'taskType', 'followUpCount']
    check(
      freshNoMeta.reviewActions?.length === 1
      && freshNoMeta.reviewActions[0].ts === 1500
      && freshNoMeta.reviewActions[0].verdict === 'pass'
      && freshNoMeta.reviewActions[0].note === '直接通过'
      && metaKeys.every((k) => !(k in freshNoMeta.reviewActions[0])),
      '36.2 不带 meta 的首次审核照常写入，reviewActions 为 1 条且无身份字段'
    )

    // 旧记录（含备注与无备注）被再次审核：旧裁决补成第一条动作
    const upgraded1 = store36.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w36',
      workerName: 'Worker36',
      childTaskId: 'c_legacy_note',
      childTitle: '旧单含备注',
      workspaceKey: keyA,
      ts: 2100,
      verdict: 'pass',
      note: '升级后复审通过',
      meta: { dispatchId: 'dsp_upg_1', childRunId: 'run_u2', deliveryVersion: 'run:run_u2' }
    })
    const upgraded2 = store36.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w36',
      workerName: 'Worker36',
      childTaskId: 'c_legacy_nonote',
      childTitle: '旧单无备注',
      workspaceKey: keyA,
      ts: 2200,
      verdict: 'pass'
    })
    check(
      upgraded1.reviewActions?.length === 2
      && upgraded1.reviewActions[0].ts === 1100
      && upgraded1.reviewActions[0].verdict === 'fail'
      && upgraded1.reviewActions[0].note === '升级前的退回原因'
      && metaKeys.every((k) => !(k in upgraded1.reviewActions[0]))
      && upgraded1.reviewActions[1].ts === 2100
      && upgraded1.reviewActions[1].verdict === 'pass'
      && upgraded1.reviewActions[1].dispatchId === 'dsp_upg_1',
      '36.3 旧记录（含 note）再次审核时把旧裁决 { ts, verdict, note } 补成第一条动作'
    )
    check(
      upgraded2.reviewActions?.length === 2
      && upgraded2.reviewActions[0].ts === 1200
      && upgraded2.reviewActions[0].verdict === 'fail'
      && !('note' in upgraded2.reviewActions[0])
      && upgraded2.reviewActions[1].ts === 2200
      && upgraded2.reviewActions[1].verdict === 'pass',
      '36.4 旧记录（无 note）再次审核时把旧裁决 { ts, verdict } 补成第一条动作且不带空 note'
    )
  }

  console.log('7. 断言 37｜8 条封顶、非法 meta 清洗与加载非法 reviewActions 不丢记录：')
  {
    const dir37 = path.join(tmpDir, 'a37-sanitize')
    const store37 = new evoMod.WorkerReviewStore(dir37)

    // 同一 childTaskId 连续审核 11 次 -> 仅保留最近 8 条（ts: 104..111）
    let latestRec = null
    for (let i = 1; i <= 11; i++) {
      latestRec = store37.record({
        leaderId: 'ag_lead',
        workerId: 'ag_w37',
        workerName: 'Worker37',
        childTaskId: 'c_cap_1',
        childTitle: '多次复审单',
        workspaceKey: keyA,
        ts: 100 + i,
        verdict: i === 11 ? 'pass' : 'fail',
        note: `第 ${i} 轮`,
        meta: { dispatchId: 'dsp_cap', childRunId: `run_${i}`, deliveryVersion: `run:run_${i}`, followUpCount: i - 1 }
      })
    }
    check(
      store37.summarizeWorker('ag_w37').total === 1
      && latestRec.reviewActions?.length === 8
      && latestRec.reviewActions[0].ts === 104
      && latestRec.reviewActions[7].ts === 111
      && latestRec.reviewActions[7].verdict === 'pass',
      '37.1 同一子单审核超过 8 次仅保留最近 8 条，战绩仍计 1 条'
    )

    // 非法 meta 字段清洗：超长钳制 160、空白丢弃、错误类型/非法 taskType/非法 followUpCount/未知字段丢弃，不影响写入
    const longId = `  ${'a'.repeat(210)}  `
    const sanitizedRec = store37.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w37',
      workerName: 'Worker37',
      childTaskId: 'c_bad_meta',
      childTitle: '非法 meta 清洗单',
      workspaceKey: keyA,
      ts: 300,
      verdict: 'pass',
      note: '清洗测试',
      meta: {
        dispatchId: longId,
        requestSpanId: '   ',
        batchId: 12345,
        childRunId: '  run_trim_ok  ',
        deliveryVersion: '',
        reviewedHead: null,
        taskType: 'not_a_valid_type',
        followUpCount: -3,
        unexpectedExtra: 'drop-me'
      }
    })
    const act1 = sanitizedRec.reviewActions?.[0] ?? {}
    check(
      act1.dispatchId === 'a'.repeat(160)
      && act1.childRunId === 'run_trim_ok'
      && !('requestSpanId' in act1)
      && !('batchId' in act1)
      && !('deliveryVersion' in act1)
      && !('reviewedHead' in act1)
      && !('taskType' in act1)
      && !('followUpCount' in act1)
      && !('unexpectedExtra' in act1)
      && !('meta' in sanitizedRec),
      '37.2 非法 meta 字段被丢弃、超长标识钳制为 160 字符且不影响写入，meta 本身不泄漏到主记录'
    )

    const floatFollowUpRec = store37.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w37',
      workerName: 'Worker37',
      childTaskId: 'c_bad_meta_2',
      childTitle: '小数 followUpCount 单',
      workspaceKey: keyA,
      ts: 301,
      verdict: 'fail',
      meta: { taskType: 'bugfix', followUpCount: 1.5 }
    })
    const zeroFollowUpRec = store37.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w37',
      workerName: 'Worker37',
      childTaskId: 'c_good_zero',
      childTitle: '零追问单',
      workspaceKey: keyA,
      ts: 302,
      verdict: 'pass',
      meta: { taskType: 'other', followUpCount: 0 }
    })
    check(
      floatFollowUpRec.reviewActions?.[0]?.taskType === 'bugfix'
      && !('followUpCount' in (floatFollowUpRec.reviewActions?.[0] ?? {}))
      && zeroFollowUpRec.reviewActions?.[0]?.taskType === 'other'
      && zeroFollowUpRec.reviewActions?.[0]?.followUpCount === 0,
      '37.3 followUpCount 非整数被丢弃，0 作为合法非负整数被保留，合法 taskType 通过校验'
    )

    // 加载带非法 reviewActions 的旧文件：剔除非法元素/非数组字段，绝不丢整条记录
    const dirCorrupt = path.join(tmpDir, 'a37-corrupt-disk')
    fs.mkdirSync(dirCorrupt, { recursive: true })
    const overCapActions = Array.from({ length: 10 }, (_, idx) => ({
      ts: 500 + idx,
      verdict: idx === 9 ? 'pass' : 'fail',
      dispatchId: `dsp_${idx}`
    }))
    fs.writeFileSync(path.join(dirCorrupt, 'worker-reviews.json'), JSON.stringify({
      schemaVersion: 1,
      byWorker: {
        ag_corrupt: [
          {
            id: 'rev_c1',
            ts: 1000,
            leaderId: 'ag_lead',
            workerId: 'ag_corrupt',
            workerName: 'Corrupt',
            childTaskId: 'c_non_array',
            childTitle: '非数组',
            verdict: 'pass',
            reviewActions: 'not-an-array'
          },
          {
            id: 'rev_c2',
            ts: 2000,
            leaderId: 'ag_lead',
            workerId: 'ag_corrupt',
            workerName: 'Corrupt',
            childTaskId: 'c_mixed_array',
            childTitle: '混杂非法元素',
            verdict: 'pass',
            reviewActions: [
              null,
              42,
              { ts: 'bad', verdict: 'pass' },
              { ts: 10, verdict: 'invalid_verdict' },
              { ts: 20, verdict: 'fail', note: '合法1', dispatchId: '  dsp_ok  ', taskType: 'bogus', followUpCount: -1, extra: 'x' },
              { ts: 30, verdict: 'pass', note: 999, deliveryVersion: 'v'.repeat(180), taskType: 'test', followUpCount: 2 }
            ]
          },
          {
            id: 'rev_c3',
            ts: 3000,
            leaderId: 'ag_lead',
            workerId: 'ag_corrupt',
            workerName: 'Corrupt',
            childTaskId: 'c_over_cap',
            childTitle: '超长数组',
            verdict: 'pass',
            reviewActions: overCapActions
          },
          {
            id: 'rev_c4',
            ts: 4000,
            leaderId: 'ag_lead',
            workerId: 'ag_corrupt',
            workerName: 'Corrupt',
            childTaskId: 'c_all_invalid',
            childTitle: '全非法数组',
            verdict: 'fail',
            reviewActions: [null, { ts: -1, verdict: 'pass' }, { ts: 1, verdict: 'nope' }]
          }
        ]
      }
    }, null, 2))

    const corruptStore = new evoMod.WorkerReviewStore(dirCorrupt)
    const loadedCorrupt = corruptStore.listRecent('ag_corrupt', undefined, 10)
    const byChild = new Map(loadedCorrupt.map((r) => [r.childTaskId, r]))
    const mixed = byChild.get('c_mixed_array')?.reviewActions ?? []
    check(
      loadedCorrupt.length === 4
      && byChild.get('c_non_array')?.reviewActions === undefined
      && byChild.get('c_all_invalid')?.reviewActions === undefined
      && byChild.get('c_over_cap')?.reviewActions?.length === 8
      && byChild.get('c_over_cap')?.reviewActions?.[0]?.ts === 502
      && mixed.length === 2
      && mixed[0].ts === 20 && mixed[0].dispatchId === 'dsp_ok' && !('taskType' in mixed[0]) && !('followUpCount' in mixed[0]) && !('extra' in mixed[0])
      && mixed[1].ts === 30 && !('note' in mixed[1]) && mixed[1].deliveryVersion === 'v'.repeat(160) && mixed[1].taskType === 'test' && mixed[1].followUpCount === 2,
      '37.4 加载带非数组/非法元素/超长 reviewActions 的旧文件不丢记录并完成形状清洗'
    )
  }

  console.log('8. 断言 38｜getReviews 对外投影字段完整快照比对（十二字段白名单、不含 reviewActions）：')
  {
    const dir38 = path.join(tmpDir, 'a38-projection')
    const store38 = new evoMod.WorkerReviewStore(dir38)
    const revStore38 = new evoMod.AgentRevisionStore(path.join(tmpDir, 'a38-revs'))
    const team38 = [
      { id: 'ag_lead', name: 'Lead', backend: 'claude', color: '#4f8cff', role: '领队', subordinates: ['ag_w38'] },
      { id: 'ag_w38', name: 'Worker38', backend: 'codex', color: '#8b95a5', role: '工程师' }
    ]
    const svc38 = new evoMod.TeamEvolutionService({
      getAgents: () => team38,
      commitAgents: () => team38,
      reviewStore: store38,
      revisionStore: revStore38
    })

    // 记录 1：全量 12 字段 + fail → pass 两条 reviewActions
    store38.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w38',
      workerName: 'Worker38',
      childTaskId: 'c_full_12',
      childTitle: '全量十二字段单',
      workspaceKey: keyA,
      ts: 1000,
      verdict: 'fail',
      note: '首审退回',
      thinking: 'high',
      isolatedWorktree: true,
      meta: { dispatchId: 'dsp_38a', childRunId: 'run_1', deliveryVersion: 'run:run_1', followUpCount: 0 }
    })
    const storedFull = store38.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w38',
      workerName: 'Worker38',
      childTaskId: 'c_full_12',
      childTitle: '全量十二字段单',
      workspaceKey: keyA,
      ts: 2000,
      verdict: 'pass',
      note: '复审通过',
      thinking: 'high',
      isolatedWorktree: true,
      meta: { dispatchId: 'dsp_38a', childRunId: 'run_2', deliveryVersion: 'run:run_2', followUpCount: 1 }
    })

    // 记录 2：仅必填 8 字段（不含 workspaceKey/note/thinking/isolatedWorktree）+ 1 条 reviewActions
    const storedMinimal = store38.record({
      leaderId: 'ag_lead',
      workerId: 'ag_w38',
      workerName: 'Worker38',
      childTaskId: 'c_min_8',
      childTitle: '精简八字段单',
      ts: 3000,
      verdict: 'pass',
      meta: { dispatchId: 'dsp_38b', childRunId: 'run_3', deliveryVersion: 'run:run_3' }
    })

    // 确认内部 store 确实持有 reviewActions
    const internalList = store38.listRecent('ag_w38')
    check(
      internalList.find((r) => r.childTaskId === 'c_full_12')?.reviewActions?.length === 2
      && internalList.find((r) => r.childTaskId === 'c_min_8')?.reviewActions?.length === 1,
      '38.1 WorkerReviewStore 内部记录持有完整 reviewActions'
    )

    // 校验 getReviews 对外投影
    const res38 = svc38.getReviews('ag_lead', 'Worker38')
    const projected = res38.workers?.[0]?.recentRecords ?? []
    const projMin = projected[0]
    const projFull = projected[1]

    const expectedFullSnapshot = {
      id: storedFull.id,
      ts: 2000,
      leaderId: 'ag_lead',
      workerId: 'ag_w38',
      workerName: 'Worker38',
      childTaskId: 'c_full_12',
      childTitle: '全量十二字段单',
      workspaceKey: keyA,
      verdict: 'pass',
      note: '复审通过',
      thinking: 'high',
      isolatedWorktree: true
    }
    const expectedMinSnapshot = {
      id: storedMinimal.id,
      ts: 3000,
      leaderId: 'ag_lead',
      workerId: 'ag_w38',
      workerName: 'Worker38',
      childTaskId: 'c_min_8',
      childTitle: '精简八字段单',
      verdict: 'pass'
    }

    const ALL_12_KEYS = [
      'childTaskId', 'childTitle', 'id', 'isolatedWorktree', 'leaderId',
      'note', 'thinking', 'ts', 'verdict', 'workerId', 'workerName', 'workspaceKey'
    ]
    const MIN_8_KEYS = [
      'childTaskId', 'childTitle', 'id', 'leaderId', 'ts', 'verdict', 'workerId', 'workerName'
    ]

    check(
      res38.ok === true
      && projected.length === 2
      && !('reviewActions' in projFull)
      && JSON.stringify(Object.keys(projFull).sort()) === JSON.stringify(ALL_12_KEYS)
      && JSON.stringify(projFull) === JSON.stringify(expectedFullSnapshot),
      '38.2 全量记录经 getReviews 投影后键集合恰为改动前十二字段、值快照完全一致且不含 reviewActions'
    )
    check(
      !('reviewActions' in projMin)
      && JSON.stringify(Object.keys(projMin).sort()) === JSON.stringify(MIN_8_KEYS)
      && JSON.stringify(projMin) === JSON.stringify(expectedMinSnapshot),
      '38.3 精简记录经 getReviews 投影后键集合恰为实际有值的八个旧字段、不补空键且不含 reviewActions'
    )
  }

  console.log('9. 断言 39｜record 持久化抛错时不阻断 reviewStatus 审核裁决与后续逻辑：')
  {
    const dir39 = path.join(tmpDir, 'a39-fail')
    fs.mkdirSync(dir39, { recursive: true })

    // 9a. 注入 writeJson 抛错：store.record 本身抛出且不污染内存；recordWorkerReviewSafely 兜底不抛出并告警
    const failingStore = new evoMod.WorkerReviewStore(dir39, {
      writeJson: () => { throw new Error('ENOSPC: injected persist failure') }
    })
    let rawThrew = false
    try {
      failingStore.record({
        leaderId: 'ag_lead',
        workerId: 'ag_w39',
        workerName: 'Worker39',
        childTaskId: 'c_fail_persist',
        childTitle: '落盘失败单',
        verdict: 'pass'
      })
    } catch (err) {
      rawThrew = String(err).includes('ENOSPC')
    }
    check(rawThrew && failingStore.listRecent('ag_w39').length === 0, '39.1 持久化失败时 record 抛出原错且不在内存中留下未落盘脏记录')

    const warns = []
    const safeResult = evoMod.recordWorkerReviewSafely(failingStore, {
      leaderId: 'ag_lead',
      workerId: 'ag_w39',
      workerName: 'Worker39',
      childTaskId: 'c_fail_persist',
      childTitle: '落盘失败单',
      verdict: 'pass',
      meta: { dispatchId: 'dsp_39' }
    }, (msg, err) => warns.push({ msg, err: String(err) }))
    check(
      safeResult === null && warns.length === 1 && warns[0].err.includes('ENOSPC'),
      '39.2 recordWorkerReviewSafely 吞掉持久化异常、输出告警并返回 null'
    )

    // 9b. 真实文件系统写失败（userDataDir 路径为普通文件）
    const fileAsDir = path.join(tmpDir, 'a39-file-not-dir')
    fs.writeFileSync(fileAsDir, 'occupied')
    const fsFailStore = new evoMod.WorkerReviewStore(fileAsDir)
    const fsWarns = []
    const fsSafeRes = evoMod.recordWorkerReviewSafely(fsFailStore, {
      leaderId: 'ag_lead',
      workerId: 'ag_w39',
      workerName: 'Worker39',
      childTaskId: 'c_fs_fail',
      childTitle: '真实 FS 失败单',
      verdict: 'fail',
      note: '测试容错'
    }, (msg, err) => fsWarns.push({ msg, err: String(err) }))
    check(fsSafeRes === null && fsWarns.length === 1, '39.3 真实文件系统落盘失败时 recordWorkerReviewSafely 同样不抛出并告警')

    // 9c. 端到端 TaskRunner + submit_review：reviewStatus 内使用与 index.ts 相同的 recordWorkerReviewSafely，
    // 持久化抛错后 Issue 收口与评论中继等后续逻辑照常执行、submit_review 返回 ok=true
    const runner39Store = new TaskStore(path.join(tmpDir, 'a39-runner-store'))
    const team39 = [
      { id: 'ag_lead', name: 'Lead', backend: 'claude', color: '#4f8cff', role: '领队', systemPrompt: '你是领队。', subordinates: ['ag_w39'] },
      { id: 'ag_w39', name: 'Worker39', backend: 'codex', color: '#8b95a5', role: '工程师' }
    ]
    const obs39 = { settled: [], commented: [], warns: [], submitRes: null }
    const lead39Backend = {
      id: 'lead39',
      label: 'Lead39',
      supportsResume: true,
      systemPromptMode: 'native',
      delegationTransport: 'mcp',
      async probe() { return { ok: true, detail: 'lead39' } },
      async start({ mcpEndpoint, events, turn }) {
        await mcpCall(mcpEndpoint, 'agentdeck_dispatch_worker', { to: 'Worker39', prompt: '容错测试任务' }, 1)
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '已派单' }, turn)
          events.onTurnEnd({ ok: true, response: '已派单' }, turn)
        })
        return {
          sessionId: 'sess_39_lead',
          turnScoped: true,
          async send(_content, nextTurn) {
            obs39.submitRes = await mcpCall(mcpEndpoint, 'agentdeck_submit_review', {
              seq: 1,
              verdict: 'pass',
              note: '持久化异常时仍应审核通过'
            }, 2)
            queueMicrotask(() => {
              events.onEvent({ ts: Date.now(), kind: 'final', text: '验收完成' }, nextTurn)
              events.onTurnEnd({ ok: true, response: '验收完成' }, nextTurn)
            })
          },
          async stop() {},
          async close() {}
        }
      }
    }
    const worker39Backend = {
      id: 'worker39',
      label: 'Worker39',
      supportsResume: true,
      async probe() { return { ok: true, detail: 'worker39' } },
      async start({ events, turn }) {
        queueMicrotask(() => {
          events.onEvent({ ts: Date.now(), kind: 'final', text: '任务完成' }, turn)
          events.onTurnEnd({ ok: true, response: '任务完成' }, turn)
        })
        return { sessionId: 'sess_39_w', turnScoped: true, async send() {}, async stop() {}, async close() {} }
      }
    }
    const runner39 = new TaskRunner(
      runner39Store,
      new Map([['claude', lead39Backend], ['codex', worker39Backend]]),
      () => ({ concurrency: 2, workerConcurrency: 2, mode: 'yolo', notify: false })
    )
    runner39.attachTeam(() => team39)
    // 与 src/main/index.ts reviewStatus 同构的接线：先走 recordWorkerReviewSafely，再走后续 Issue 收口与评论
    runner39.attachIssueOps({
      reviewStatus: (childId, verdict, note, meta) => {
        const child = runner39Store.get(childId)
        if (!child) return
        if (child.agentId) {
          const parent = child.parentTaskId ? runner39Store.get(child.parentTaskId) : undefined
          const workerAgent = team39.find((a) => a.id === child.agentId)
          evoMod.recordWorkerReviewSafely(failingStore, {
            leaderId: parent?.agentId ?? '',
            workerId: child.agentId,
            workerName: workerAgent?.name ?? child.backend,
            childTaskId: child.id,
            childTitle: child.title,
            workspaceKey: keyA,
            verdict,
            ...(note ? { note } : {}),
            ...(meta ? { meta } : {})
          }, (msg, err) => obs39.warns.push({ msg, err: String(err) }))
        }
        // 后续逻辑：Issue 收口 + 评论中继
        obs39.settled.push({ childId, verdict })
        if (note) obs39.commented.push({ childId, note })
      }
    })
    const task39 = runner39Store.create({ title: '持久化失败容错端到端', prompt: '测试 reviewStatus 容错', workdir: wsA, backend: 'claude', agentId: 'ag_lead' })
    runner39.enqueue(task39)
    const done39 = await waitForStatus(runner39Store, task39.id, ['done', 'failed'])
    check(
      done39.status === 'done'
      && obs39.submitRes && !obs39.submitRes.isError && obs39.submitRes.payload?.ok === true
      && obs39.warns.length === 1 && obs39.warns[0].err.includes('ENOSPC')
      && obs39.settled.length === 1 && obs39.settled[0].verdict === 'pass'
      && obs39.commented.length === 1 && obs39.commented[0].note === '持久化异常时仍应审核通过',
      '39.4 端到端 submit_review 在 record 持久化抛错时不阻断裁决，Issue 收口与评论后续逻辑照常执行'
    )
    await runner39.shutdown()
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

if (failures > 0) {
  console.log(`\n❌ TEAM EVOLUTION SMOKE FAILED（${failures} 项）`)
  process.exit(1)
}
console.log('\n✅ TEAM EVOLUTION SMOKE PASSED')

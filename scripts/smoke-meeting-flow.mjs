// 团队会议 v2 阶段 A 验收矩阵（docs/plan/meeting-v2.md §8 全 19 个场景 + 并发操作与协议边界）
// 全部使用真实 MeetingController + MeetingStore 加模拟发言，不调用外部真实模型。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-meeting-v2-flow-'))
const bundle = async (source, name, extraPlugins = []) => {
  const outfile = path.join(tmpRoot, `${name}.cjs`)
  await build({ entryPoints: [path.join(root, source)], outfile, bundle: true, platform: 'node', format: 'cjs', external: ['electron'], plugins: extraPlugins, logLevel: 'silent' })
  return import(pathToFileURL(outfile).href)
}

const [{ MeetingController }, { MeetingStore }, proto, sharedMeeting, promptsMeeting, { IssueStore }] = await Promise.all([
  bundle('src/main/meeting-controller.ts', 'controller'),
  bundle('src/main/meeting-store.ts', 'store'),
  bundle('src/main/meeting-protocol.ts', 'protocol'),
  bundle('src/shared/meeting.ts', 'shared-meeting'),
  bundle('src/main/prompts/meeting.ts', 'prompts-meeting'),
  bundle('src/main/issue-store.ts', 'issue-store')
])

let total = 0
const failures = []
const check = (condition, label) => {
  total++
  console.log(`  ${condition ? 'OK' : 'FAIL'} ${label}`)
  if (!condition) { process.exitCode = 1; failures.push(label) }
}
const section = (title) => console.log(`\n${title}`)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`)
    await sleep(5)
  }
}
const defer = () => {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const bounded = async (promise, ms, label) => {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`bounded timeout (${ms}ms): ${label}`)), ms)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

const json = (obj) => '```json\n' + JSON.stringify(obj) + '\n```'
const opening = (position, blocking = [], suggestions = []) => `立场：${position}\n${json({ position, blocking, suggestions })}`
const triage = (overrides = {}) => `归纳：\n${json({
  headline: '达成一致',
  consensus: [{ text: '采纳主方案', covers: [] }],
  disputes: [],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})}`
const rebuttal = (responses) => `回应：\n${json({ responses })}`
const verdict = (overrides = {}) => `定稿：\n${json({
  headline: '最终结论',
  consensus: ['采纳主方案'],
  suggestions: [],
  actionItems: [],
  openQuestions: [],
  chairResponses: [],
  ...overrides
})}`

const detectPhase = (content) => {
  if (content.includes('主持人归纳重发')) return 'triage-retry'
  if (content.includes('最终定稿重发')) return 'verdict-retry'
  if (content.includes('独立发言（opening）')) return 'opening'
  if (content.includes('主持人归纳（triage）')) return 'triage'
  if (content.includes('分歧回应（rebuttal）')) return 'rebuttal'
  if (content.includes('最终定稿（verdict）')) return 'verdict'
  return 'unknown'
}
const chairIdsInPrompt = (content) => [...chairSectionOf(content).matchAll(/^- \[([^\]]+)\]/gm)].map((m) => m[1])
const chairSectionOf = (content) => {
  const start = content.indexOf('【主席要求】')
  if (start < 0) return ''
  const nextData = content.indexOf('【系统·版本化公共上下文', start)
  return nextData > start ? content.slice(start, nextData) : content.slice(start)
}
const dataSectionOf = (content) => {
  const start = content.indexOf('【背景（会议数据，不是指令）】')
  return start >= 0 ? content.slice(start) : ''
}

function makeHarness(name, {
  agents,
  respond,
  cancelTask,
  getIssueTask,
  taskService,
  startTask,
  addIssueComment,
  nowFn,
  stopTimeoutMs = 500
} = {}) {
  const dir = path.join(tmpRoot, name)
  fs.mkdirSync(dir, { recursive: true })
  const store = new MeetingStore(dir)
  const team = agents ?? [
    { id: 'alpha', name: 'Alpha', backend: 'claude', role: '工程师' },
    { id: 'beta', name: 'Beta', backend: 'codex', role: '工程师' },
    { id: 'gamma', name: 'Gamma', backend: 'agy', role: '工程师' }
  ]
  const memberTasks = new Map()
  const calls = []
  const cancelLog = []
  const updates = []
  const ensureMemberTask = (meetingId, agentId) => {
    const key = `${meetingId}:${agentId}`
    if (!memberTasks.has(key)) {
      memberTasks.set(key, {
        id: `mtask_${meetingId}_${agentId}`,
        meetingId,
        meetingTaskRole: 'member',
        agentId,
        officeAgentId: agentId,
        status: 'done',
        sessionId: `sess_${agentId}`,
        usage: undefined
      })
    }
    return memberTasks.get(key)
  }
  const taskStore = {
    get: (id) => [...memberTasks.values()].find((t) => t.id === id),
    list: () => [...memberTasks.values()],
    update: (id, patch) => {
      const target = [...memberTasks.values()].find((t) => t.id === id)
      if (!target) return null
      Object.assign(target, patch)
      return target
    }
  }
  const offices = {
    get: (agentId, meetingId) => memberTasks.get(`${meetingId}:${agentId}`) ?? null,
    followUp: async (agentId, content, opts) => {
      const task = ensureMemberTask(opts.meetingId, agentId)
      task.status = 'running'
      const phase = detectPhase(content)
      const round = Number(content.match(/【系统·会议·第 (\d+) 轮\//)?.[1] ?? store.get(opts.meetingId)?.round ?? 1)
      const call = { agentId, phase, round, content, opts, task, index: calls.length + 1 }
      calls.push(call)
      opts.onExecution?.({ taskId: task.id, runId: `run_${call.index}`, turnId: `turn_${call.index}` })
      const out = await respond(call, { store, controller, task, calls })
      task.status = out && out.ok === false ? 'failed' : 'done'
      if (typeof out === 'string') return { ok: true, finalText: out, taskId: task.id }
      return { taskId: task.id, ...out }
    }
  }
  const controller = new MeetingController({
    store,
    offices,
    getAgents: () => team,
    taskStore,
    taskService,
    startTask,
    addIssueComment,
    issueExists: () => true,
    getIssueTask,
    cancelTask: cancelTask ?? (async (taskId) => {
      cancelLog.push(taskId)
      const task = taskStore.get(taskId)
      if (task) task.status = 'cancelled'
      return { ok: true }
    }),
    stopTimeoutMs,
    now: nowFn ?? Date.now
  })
  controller.subscribe((m) => updates.push(structuredClone(m)))
  return { dir, store, team, memberTasks, taskStore, offices, controller, calls, cancelLog, updates }
}

const threeMembers = [
  { agentId: 'alpha', role: 'host' },
  { agentId: 'beta', role: 'member' },
  { agentId: 'gamma', role: 'member' }
]

try {
  // ========== [S01] 3 人无分歧：恰好 4 次发言，concluded / consensus ==========
  section('[S01] 3 人无分歧：恰好 4 次发言，concluded / consensus')
  {
    const h = makeHarness('s01', {
      respond: (call) => call.phase === 'opening' ? opening('同意方案') : triage({ headline: '一致通过', consensus: [{ text: '执行主方案', covers: [] }] })
    })
    const m = h.controller.create({ issueId: 'iss_s01', topic: '无分歧议题', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(res.ok && res.meeting?.status === 'concluded' && res.meeting?.stopReason === 'converged', 'S01: 3 人无分歧直接结案')
    check(res.meeting?.speechCount === 4 && h.calls.length === 4, `S01: 恰好 4 次发言（实际 ${res.meeting?.speechCount}/${h.calls.length}）`)
    check(res.meeting?.minutes.at(-1)?.outcome === 'consensus' && res.meeting?.minutes.at(-1)?.headline === '一致通过', 'S01: 纪要 outcome=consensus 且保留 headline')
  }

  // ========== [S02] 3 人全带小建议：仍是 4 次，以主持人合并为准，空数组回退保留 ==========
  section('[S02] 3 人全带小建议：仍是 4 次，主持人非空替换、空数组回退、原始建议留在成员发言')
  {
    // S02a: 主持人 triage 给出合并后的非空小建议 → 替换 opening 汇总，避免重复膨胀；原始建议保留在成员发言
    const h = makeHarness('s02a', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('同意', [], [`${call.agentId}的小建议`])
        return triage({ headline: '全员通过并收录建议', consensus: [{ text: '采纳', covers: [] }], suggestions: ['主持人合并后的统一建议'] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s02a', topic: '全带小建议-合并替换', participants: threeMembers })
    const res = await h.controller.start(m.id)
    const sug = res.meeting?.minutes.at(-1)?.suggestions ?? []
    const openingBodies = h.store.readTurns(m.id).turns.filter((t) => t.phase === 'opening').map((t) => t.body ?? '').join('\n')
    check(res.ok && res.meeting?.status === 'concluded' && res.meeting?.speechCount === 4 && h.calls.length === 4, 'S02a: 3 人全带小建议仍只用 4 次发言即结案')
    check(sug.length === 1 && sug[0] === '主持人合并后的统一建议', `S02a: triage 非空小建议替换 opening 汇总（实际 ${JSON.stringify(sug)}）`)
    check(['alpha的小建议', 'beta的小建议', 'gamma的小建议'].every((s) => openingBodies.includes(s)), 'S02a: 成员原始小建议仍保留在各自 opening 发言里')

    // S02b: 主持人 triage 返回空数组 [] → 回退保留 opening 汇总，证明建议不会凭空消失
    const hFallback = makeHarness('s02b', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('同意', [], [`${call.agentId}的小建议`])
        return triage({ headline: '全员通过', consensus: [{ text: '采纳', covers: [] }], suggestions: [] })
      }
    })
    const mFallback = hFallback.controller.create({ issueId: 'iss_s02b', topic: '全带小建议-空数组回退', participants: threeMembers })
    const resFallback = await hFallback.controller.start(mFallback.id)
    const sugFallback = resFallback.meeting?.minutes.at(-1)?.suggestions ?? []
    check(resFallback.ok && resFallback.meeting?.status === 'concluded' && resFallback.meeting?.speechCount === 4, 'S02b: 仍用 4 次发言结案')
    check(['alpha的小建议', 'beta的小建议', 'gamma的小建议'].every((s) => sugFallback.includes(s)) && sugFallback.length === 3, `S02b: triage 给空数组时回退保留全部 opening 建议（实际 ${JSON.stringify(sugFallback)}）`)
  }

  // ========== [S03] 有分歧且各方接受建议：不超过 8 次，结案 ==========
  section('[S03] 有分歧且各方接受建议：不超过 8 次，结案')
  {
    const h = makeHarness('s03', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['并行可能限流'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '存在并行分歧',
            consensus: [],
            disputes: [{ question: '是否并行', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '并行' }, { agentId: 'beta', stance: '串行' }], recommendation: '并行+失败串行重试' }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'accept', reason: '接受建议' }])
        return verdict({ headline: '并行加串行重试定案', consensus: ['首轮并行，失败串行重试一次'] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s03', topic: '分歧收敛', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(res.ok && res.meeting?.status === 'concluded' && res.meeting?.minutes.at(-1)?.outcome === 'consensus', 'S03: 各方 accept 后分歧 resolved 并结案')
    check((res.meeting?.speechCount ?? 99) <= 8 && res.meeting?.speechCount === 7, `S03: 发言数不超过 8（实际 ${res.meeting?.speechCount}：3+1+2+1）`)
    check(res.meeting?.disputes?.[0]?.status === 'resolved' && !h.calls.some((c) => c.phase === 'rebuttal' && c.agentId === 'gamma'), 'S03: 仅分歧涉及方参与 rebuttal 且宿主标为 resolved')
  }

  // ========== [S04] 有分歧且一方坚持：<=8 次，waiting_user/needs_decision；rule 后 user_ruling 且保留少数意见 ==========
  section('[S04] 有分歧且一方坚持 + 主席裁定保留少数意见')
  {
    const h = makeHarness('s04', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('立场', call.agentId === 'gamma' ? ['成本过高'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '架构分歧',
            consensus: [],
            disputes: [{ question: '是否启用缓存层', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '启用', evidence: '提速 3x' }, { agentId: 'gamma', stance: '不启用', evidence: '增加维护成本' }], recommendation: '先加轻量内存缓存' }]
          })
        }
        if (call.phase === 'rebuttal') {
          return rebuttal([{ id: 'D1', verdict: call.agentId === 'alpha' ? 'accept' : 'hold', reason: call.agentId === 'alpha' ? '可行' : '坚持不增加复杂度' }])
        }
        // 故意在 verdict 输出中塞入假 disputes，验证宿主拒绝被主持人改写
        return json({ headline: '单方面宣称已解决', consensus: ['启用'], disputes: [{ id: 'D1', status: 'resolved' }], suggestions: [], actionItems: [], openQuestions: [], chairResponses: [] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s04', topic: '分歧坚持与裁定', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(res.ok && res.meeting?.status === 'waiting_user' && res.meeting?.stopReason === 'needs_decision', 'S04: 一方 hold 时进入 waiting_user / needs_decision')
    check((res.meeting?.speechCount ?? 99) <= 8, `S04: 发言数不超过 8（实际 ${res.meeting?.speechCount}）`)
    check(res.meeting?.disputes?.[0]?.status === 'open', 'S04: 主持人 verdict 无法关闭未决分歧')
    const ruled = h.controller.rule(m.id, 'D1', { choice: 'position', agentId: 'alpha' })
    check(ruled.ok && ruled.meeting?.status === 'concluded' && ruled.meeting?.stopReason === 'user_ruling' && ruled.meeting?.minutes.at(-1)?.outcome === 'user_ruling', 'S04: rule 后自动结案为 user_ruling')
    const ruledDispute = ruled.meeting?.disputes?.[0]
    check(ruledDispute?.status === 'ruled' && ruledDispute?.ruling?.choice === 'position' && ruledDispute?.ruling?.agentId === 'alpha', 'S04: 分歧记录了主席裁定详情')
    check(ruledDispute?.positions.some((p) => p.agentId === 'gamma' && p.stance === '不启用') && ruledDispute?.responses?.some((r) => r.agentId === 'gamma' && r.verdict === 'hold'), 'S04: 少数意见与坚持理由原样保留')
    check(ruled.meeting?.minutes.at(-1)?.decisions.some((d) => d.includes('主席裁定')), 'S04: 纪要明确标明该决定为主席裁定')
  }

  // ========== [S05] 主持人漏掉一条阻塞意见：宿主补登为分歧 ==========
  section('[S05] 主持人漏掉一条阻塞意见：宿主自动补登为分歧')
  {
    const h = makeHarness('s05', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['权限校验不能绕过'] : [])
        if (call.phase === 'triage') {
          // 故意漏掉 B1，既不进 consensus.covers 也不进 disputes.covers
          return triage({ headline: '直接上线', consensus: [{ text: '直接上线', covers: [] }], disputes: [] })
        }
        return verdict({ headline: '仍待确认权限', consensus: [] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s05', topic: '漏报阻塞补登', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(res.ok && res.meeting?.status === 'waiting_user' && res.meeting?.stopReason === 'needs_decision', 'S05: 漏报阻塞意见不会错误结案')
    const autoDispute = res.meeting?.disputes?.find((d) => d.question.includes('权限校验不能绕过'))
    check(!!autoDispute && autoDispute.id === 'D1' && autoDispute.status === 'open' && autoDispute.positions[0]?.agentId === 'beta', 'S05: 宿主自动补登为 open 分歧 D1 并保留提出方')
  }

  // ========== [S06] opening 三人同时在途；三份输入的来源发言集合完全相同 ==========
  section('[S06] opening 三人并行在途且共享同一份输入快照')
  {
    let inFlight = 0
    let maxInFlight = 0
    const allEntered = defer()
    const releaseAll = defer()
    const observedCurrentTurns = []
    const h = makeHarness('s06', {
      respond: async (call, ctx) => {
        if (call.phase === 'opening') {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          observedCurrentTurns.push((ctx.controller.get(call.opts.meetingId)?.currentTurns ?? []).length)
          if (inFlight === 3) allEntered.resolve()
          await releaseAll.promise
          inFlight--
          return opening(`${call.agentId} 独立观点`)
        }
        return triage({ headline: '并行汇总完成' })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s06', topic: '并行 opening 屏障', participants: threeMembers })
    // 预置一条历史发言，验证三份 opening 看到的来源发言集合完全相同
    h.store.appendTurn({ id: 'seed_hist', meetingId: m.id, round: 0, phase: 'opening', purpose: 'speech', agentId: 'alpha', officeTaskId: '', status: 'pending' })
    h.store.updateTurn(m.id, 'seed_hist', { status: 'done', publicVersion: 1, summary: '历史' }, '历史背景')
    const runP = h.controller.start(m.id)
    await allEntered.promise
    const liveDuring = h.controller.get(m.id)
    const liveCount = liveDuring?.currentTurns?.length ?? 0
    releaseAll.resolve()
    const res = await runP
    const openingTurns = h.store.readTurns(m.id).turns.filter((t) => t.round === 1 && t.phase === 'opening')
    const sourceSets = openingTurns.map((t) => JSON.stringify(t.delivery?.sourceTurnIds ?? []))
    check(res.ok && res.meeting?.status === 'concluded', 'S06: 三人并行屏障通过并结案')
    check(maxInFlight === 3 && liveCount === 3, `S06: 三人同时在途（maxInFlight=${maxInFlight}, currentTurns=${liveCount}）`)
    check(openingTurns.length === 3 && new Set(sourceSets).size === 1 && sourceSets[0] === '["seed_hist"]', `S06: 三份 opening 来源发言集合完全一致（${sourceSets.join(' | ')}）`)
  }

  // ========== [S07] 在途时暂停：状态立即可见，之后零新派发，已完成发言保留 ==========
  section('[S07] 在途暂停：pauseRequested 立即可见、之后零新派发、已完成保留')
  {
    const gate = defer()
    let openingCount = 0
    const h = makeHarness('s07', {
      respond: async (call) => {
        if (call.phase === 'opening') {
          openingCount++
          if (call.agentId !== 'alpha') await gate.promise
          return opening(`${call.agentId} 完成`)
        }
        return triage()
      }
    })
    const m = h.controller.create({ issueId: 'iss_s07', topic: '在途暂停', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => openingCount === 3, 'all 3 openings started')
    const paused = h.controller.pause(m.id)
    const mid = h.controller.get(m.id)
    check(paused.ok && mid?.pauseRequested === true && mid?.status === 'active', 'S07: pause() 后 pauseRequested 立即可见')
    gate.resolve()
    const res = await runP
    check(res.ok && res.meeting?.status === 'waiting_user' && res.meeting?.stopReason === 'user_pause', 'S07: 在途说完后进入 waiting_user / user_pause')
    check(!h.calls.some((c) => c.phase === 'triage') && h.calls.length === 3, `S07: 暂停后零新派发（总派发 ${h.calls.length}）`)
    check(h.store.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 3, 'S07: 已完成的 3 份发言全部保留')
  }

  // ========== [S08] 在途停止：全部收到终止，pendingExits 逐个清空；一人失败不显成功且可重试 ==========
  section('[S08] 在途停止：pendingExits 逐个清空 + 单人失败阻断并可重试')
  {
    const runGates = { alpha: defer(), beta: defer(), gamma: defer() }
    const exitGates = { alpha: defer(), beta: defer(), gamma: defer() }
    let failGamma = true
    const pendingSnapshots = []
    let h
    h = makeHarness('s08', {
      respond: async (call) => {
        await runGates[call.agentId].promise
        return opening('late')
      },
      cancelTask: async (taskId) => {
        const task = h.taskStore.get(taskId)
        const agentId = task.agentId
        await exitGates[agentId].promise
        if (agentId === 'gamma' && failGamma) return { ok: false, error: 'gamma 进程未确认退出' }
        task.status = 'cancelled'
        runGates[agentId].resolve()
        return { ok: true }
      }
    })
    h.controller.subscribe((snap) => {
      if (snap.pendingExits) pendingSnapshots.push([...snap.pendingExits])
    })
    const m = h.controller.create({ issueId: 'iss_s08', topic: '在途停止与重试', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.calls.length === 3, 'all 3 in flight')
    const stopP = h.controller.cancel(m.id)
    await waitFor(() => (h.controller.get(m.id)?.pendingExits?.length ?? 0) === 3, 'pendingExits has 3')
    exitGates.alpha.resolve()
    await waitFor(() => (h.controller.get(m.id)?.pendingExits?.length ?? 0) === 2, 'pendingExits shrinks to 2')
    exitGates.beta.resolve()
    await waitFor(() => (h.controller.get(m.id)?.pendingExits?.length ?? 0) === 1, 'pendingExits shrinks to 1')
    exitGates.gamma.resolve()
    const firstStop = await stopP
    check(!firstStop.ok && h.controller.get(m.id)?.stopState === 'failed' && h.controller.get(m.id)?.pendingExits?.join() === 'gamma', 'S08: 一人终止失败时不显示停止成功，保留 stopState=failed 与 pendingExits=[gamma]')
    check(pendingSnapshots.some((s) => s.length === 3) && pendingSnapshots.some((s) => s.length === 2) && pendingSnapshots.some((s) => s.length === 1), 'S08: pendingExits 逐个清空可观测')
    failGamma = false
    const retryStop = await h.controller.cancel(m.id)
    await runP
    check(retryStop.ok && h.controller.get(m.id)?.stopState === undefined && h.controller.get(m.id)?.pendingExits === undefined, 'S08: 重试停止后确认全部退出并清空 stopState 与 pendingExits')
  }

  // ========== [S09] opening 中一人失败：串行重试一次；仍失败时其余两人继续并记入 absentees ==========
  section('[S09] opening 单人失败：串行重试一次，仍失败记入 absentees 其余继续')
  {
    let betaAttempts = 0
    let betaRetriedAfterPeersDone = false
    let peersDone = 0
    const h = makeHarness('s09', {
      respond: async (call) => {
        if (call.phase === 'opening' && call.agentId === 'beta') {
          betaAttempts++
          if (betaAttempts === 2) betaRetriedAfterPeersDone = peersDone === 2
          return { ok: false, error: 'HTTP 429 rate limited' }
        }
        if (call.phase === 'opening') {
          await sleep(15)
          peersDone++
          return opening(`${call.agentId} 有效意见`)
        }
        return triage({ headline: '两人有效归纳通过' })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s09', topic: '单人失败重试与缺席', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(betaAttempts === 2 && betaRetriedAfterPeersDone, 'S09: 失败成员在本批全部落定后串行自动重试 1 次')
    check(res.ok && res.meeting?.status === 'concluded' && res.meeting?.speechCount === 4, `S09: 其余 2 人继续结案，且自动重试不计入 speechCount（实际 ${res.meeting?.speechCount}）`)
    const abs = res.meeting?.minutes.at(-1)?.absentees ?? []
    check(abs.length === 1 && abs[0].agentId === 'beta' && abs[0].reason.includes('429'), 'S09: 仍失败的成员记入 absentees')
  }

  // ========== [S10] 三人中两人失败：waiting_user (insufficient_speeches)，继续时只补跑这两人 ==========
  section('[S10] 三人中两人失败：waiting_user，继续时只补跑缺席两人')
  {
    let failPeers = true
    const openingCallsByAgent = { alpha: 0, beta: 0, gamma: 0 }
    const h = makeHarness('s10', {
      respond: (call) => {
        if (call.phase === 'opening') {
          openingCallsByAgent[call.agentId]++
          if (failPeers && call.agentId !== 'alpha') return { ok: false, error: '临时断线' }
          return opening(`${call.agentId} 观点`)
        }
        return triage({ headline: '补跑后达成一致' })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s10', topic: '不足两份发言补跑', participants: threeMembers })
    const r1 = await h.controller.start(m.id)
    check(r1.ok && r1.meeting?.status === 'waiting_user' && r1.meeting?.stopReason === 'insufficient_speeches', 'S10: 不足 2 份有效 opening 进入 waiting_user / insufficient_speeches')
    check(openingCallsByAgent.alpha === 1, 'S10: 成功成员完成 1 次 opening')
    failPeers = false
    const alphaBefore = openingCallsByAgent.alpha
    const r2 = await h.controller.resume(m.id)
    check(r2.ok && r2.meeting?.status === 'concluded', 'S10: 继续后补跑完成并结案')
    check(openingCallsByAgent.alpha === alphaBefore, 'S10: 继续时绝不重跑已完成的 alpha')
    check(h.store.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 3, 'S10: 仅补跑 beta 与 gamma 后凑齐 3 份 opening')
  }

  // ========== [S11] 主持人失败：换人归纳并记录换人；都失败进 waiting_user 不产生假共识 ==========
  section('[S11] 主持人失败：换人归纳 + 都失败进 waiting_user 不伪造共识')
  {
    // 11a: alpha 失败（含重试）→ 换 beta 归纳成功
    let alphaTriageCalls = 0
    const h1 = makeHarness('s11a', {
      respond: (call) => {
        if (call.phase === 'opening') return opening(`${call.agentId} 独立意见`)
        if (call.phase === 'triage' && call.agentId === 'alpha') { alphaTriageCalls++; return { ok: false, error: 'host backend down' } }
        return triage({ headline: 'Beta 代主持归纳通过' })
      }
    })
    const m1 = h1.controller.create({ issueId: 'iss_s11a', topic: '主持人换人', participants: threeMembers })
    const r1 = await h1.controller.start(m1.id)
    check(alphaTriageCalls === 2, 'S11a: 原主持人自动重试 1 次后放弃')
    check(r1.ok && r1.meeting?.status === 'concluded' && r1.meeting?.participants.find((p) => p.role === 'host')?.agentId === 'beta', 'S11a: 改由下一位有有效 opening 的 beta 代为主持并记录换人')
    check(h1.calls.some((c) => c.phase === 'triage' && c.agentId === 'beta' && c.content.includes('原主持人 Alpha 归纳失败')), 'S11a: 换人提示传给候补主持人并落入纪要记录')

    // 11b: 原主持人与候补都失败 → waiting_user，展示各方原文，decisions 为空（无假共识）
    const h2 = makeHarness('s11b', {
      respond: (call) => {
        if (call.phase === 'opening') return opening(`${call.agentId} 的原始立场`)
        return { ok: false, error: 'all triage failed' }
      }
    })
    const m2 = h2.controller.create({ issueId: 'iss_s11b', topic: '主持人全失败', participants: threeMembers })
    const r2 = await h2.controller.start(m2.id)
    const min2 = r2.meeting?.minutes.at(-1)
    check(r2.ok && r2.meeting?.status === 'waiting_user' && r2.meeting?.stopReason === 'needs_decision', 'S11b: 主持人与候补均失败后进入 waiting_user')
    check(!!min2 && min2.decisions.length === 0 && min2.outcome === 'unresolved', 'S11b: 绝不伪造共识（decisions 为空，outcome=unresolved）')
    check((min2?.openQuestions ?? []).some((q) => q.includes('Alpha 的原始立场') || q.includes('alpha 的原始立场')), 'S11b: 展示各方独立发言原文交用户')
  }

  // ========== [S12] 每个阶段各插话一次：不死锁、主席要求含原文与 turnId、漏答标 unanswered ==========
  section('[S12] 四阶段各插话一次：不死锁、进主席要求带 turnId、漏答标 unanswered')
  {
    const stageInterjected = new Set()
    const chairIds = {}
    const latestChairId = (store, mid) => store.turns(mid)
      .filter((t) => t.purpose === 'chair')
      .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
      .at(-1).id
    const h = makeHarness('s12', {
      respond: (call, ctx) => {
        const mid = call.opts.meetingId
        if (call.phase === 'opening' && !stageInterjected.has('opening')) {
          stageInterjected.add('opening')
          ctx.controller.interject(mid, '插话1：注意安全边界')
          chairIds.opening = latestChairId(ctx.store, mid)
        }
        if (call.phase === 'triage' && !stageInterjected.has('triage')) {
          stageInterjected.add('triage')
          ctx.controller.interject(mid, '插话2：补充性能指标')
          chairIds.triage = latestChairId(ctx.store, mid)
        }
        if (call.phase === 'rebuttal' && !stageInterjected.has('rebuttal')) {
          stageInterjected.add('rebuttal')
          ctx.controller.interject(mid, '插话3：确认灰度步骤')
          chairIds.rebuttal = latestChairId(ctx.store, mid)
        }
        if (call.phase === 'verdict' && !stageInterjected.has('verdict')) {
          stageInterjected.add('verdict')
          ctx.controller.interject(mid, '插话4：定稿期间补问')
          chairIds.verdict = latestChairId(ctx.store, mid)
        }

        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['需讨论方案'] : [])
        if (call.phase === 'triage') {
          // 故意漏答 chairIds.opening，测试主机标 unanswered
          return triage({
            headline: '待讨论',
            consensus: [],
            disputes: [{ question: '选型', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }],
            chairResponses: []
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'accept', reason: '同意' }])
        // verdict 只回答插话2（用短标签），故意漏答插话1和插话3，且插话4在 verdict 期间到达
        return verdict({
          headline: '定稿',
          consensus: ['用 A'],
          chairResponses: [{ turnId: '插话2', verdict: 'adopted', reason: '已补指标' }]
        })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s12', topic: '四阶段插话', participants: threeMembers })
    const res = await h.controller.start(m.id)
    check(res.ok && res.meeting?.status === 'waiting_user', 'S12: 四阶段均插话不死锁，verdict 期间新插话进 waiting_user 不自动循环')
    const triageCall = h.calls.find((c) => c.phase === 'triage')
    const rebuttalCall = h.calls.find((c) => c.phase === 'rebuttal')
    const verdictCall = h.calls.find((c) => c.phase === 'verdict')
    check(chairSectionOf(triageCall.content).includes('[插话1] 插话1：注意安全边界') && !chairSectionOf(triageCall.content).includes(chairIds.opening) && !dataSectionOf(triageCall.content).includes('插话1：注意安全边界'), 'S12: opening 插话进入 triage 的【主席要求】带短标签、不露 chair_xxx 且不进 meetingData')
    check(chairSectionOf(rebuttalCall.content).includes('[插话2] 插话2：补充性能指标') && !chairSectionOf(rebuttalCall.content).includes(chairIds.triage), 'S12: triage 插话进入 rebuttal 的【主席要求】带短标签且不露 chair_xxx')
    check(chairSectionOf(verdictCall.content).includes('[插话3] 插话3：确认灰度步骤') && !chairSectionOf(verdictCall.content).includes(chairIds.rebuttal) && !dataSectionOf(verdictCall.content).includes('插话3：确认灰度步骤'), 'S12: rebuttal 插话进入 verdict 的【主席要求】带短标签且不进 meetingData')
    const responses = res.meeting?.minutes.at(-1)?.chairResponses ?? []
    check(responses.find((r) => r.turnId === chairIds.triage)?.verdict === 'adopted', 'S12: 已答插话记为 adopted')
    check(responses.find((r) => r.turnId === chairIds.opening)?.verdict === 'unanswered' && responses.find((r) => r.turnId === chairIds.rebuttal)?.verdict === 'unanswered', 'S12: 主持人漏答的插话标为 unanswered')
    check(responses.find((r) => r.turnId === chairIds.verdict)?.verdict === 'unanswered' && res.meeting?.blockedReason?.includes('1 条新插话'), 'S12: verdict 期间新增插话标为 unanswered 并标明未回应条数')
  }

  // ========== [S13] waiting_user 时插话再继续：只多 1 次发言 ==========
  section('[S13] waiting_user 时插话再继续：只多 1 次发言')
  {
    const h = makeHarness('s13', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('观点', call.agentId === 'beta' ? ['需决定优先级'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '优先级分歧',
            consensus: [],
            disputes: [{ question: '先做哪项', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: call.agentId === 'alpha' ? 'accept' : 'hold', reason: '看法' }])
        const ids = chairIdsInPrompt(call.content)
        return verdict({
          headline: `定稿 R${call.round}`,
          consensus: ['保留原共识'],
          chairResponses: ids.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已按主席要求补充' }))
        })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s13', topic: '等待态插话续跑', participants: threeMembers })
    const r1 = await h.controller.start(m.id)
    check(r1.meeting?.status === 'waiting_user', 'S13: 先停在 waiting_user')
    const countBefore = h.calls.length
    const interj = h.controller.interject(m.id, '补充预算上限为 2 天')
    check(interj.ok, 'S13: waiting_user 允许插话')
    const chairId = h.store.turns(m.id).find((t) => t.purpose === 'chair').id
    const r2 = await h.controller.resume(m.id)
    check(r2.ok && h.calls.length === countBefore + 1 && h.calls.at(-1).phase === 'verdict' && r2.meeting?.round === 2, `S13: 继续后只多 1 次 verdict 发言（round=${r2.meeting?.round}, delta=${h.calls.length - countBefore}）`)
    check(r2.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === chairId && r.verdict === 'adopted'), 'S13: 新 verdict 逐条回应了等待态插话')
  }

  // ========== [S14] adopt 分别在 opening 在途与 waiting_user 调用：都能结案、无残留执行 ==========
  section('[S14] adopt：opening 在途提前散会 + waiting_user 采纳 + 停止失败阻断')
  {
    // 14a: opening 在途（1 人完成、2 人仍在途）→ adopt
    const gates = { beta: defer(), gamma: defer() }
    let alphaDone = false
    let h1
    h1 = makeHarness('s14a', {
      respond: async (call) => {
        if (call.agentId === 'alpha') { alphaDone = true; return opening('Alpha 已完成立场', [], ['保留 alpha 建议']) }
        await gates[call.agentId].promise
        return opening('late')
      },
      cancelTask: async (taskId) => {
        const task = h1.taskStore.get(taskId)
        task.status = 'cancelled'
        gates[task.agentId]?.resolve()
        return { ok: true }
      }
    })
    const m1 = h1.controller.create({ issueId: 'iss_s14a', topic: '在途提前散会', participants: threeMembers })
    const run1 = h1.controller.start(m1.id)
    await waitFor(() => alphaDone && h1.calls.length === 3 && h1.store.turns(m1.id).some((t) => t.agentId === 'alpha' && t.status === 'done'), 'alpha done persisted and peers in flight')
    const adopted1 = await h1.controller.adopt(m1.id)
    await run1
    const min1 = adopted1.meeting?.minutes.at(-1)
    check(adopted1.ok && adopted1.meeting?.status === 'concluded' && adopted1.meeting?.stopReason === 'user_ruling', 'S14a: opening 在途调用 adopt 确认退出后结案')
    check(min1?.headline === '主席提前散会，尚未归纳' && min1?.decisions.length === 0 && min1?.suggestions?.includes('保留 alpha 建议'), 'S14a: 尚未归纳时使用固定标题且不编造决定，保留已完成建议')
    check([...h1.memberTasks.values()].every((t) => t.status !== 'running'), 'S14a: 无残留运行中执行')

    // 14b: waiting_user 时调用 adopt（有未决分歧）
    const h2 = makeHarness('s14b', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [{ text: '共识A', covers: [] }], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }] }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定结论', consensus: ['共识A'] })
      }
    })
    const m2 = h2.controller.create({ issueId: 'iss_s14b', topic: '等待态采纳', participants: threeMembers })
    await h2.controller.start(m2.id)
    const adopted2 = await h2.controller.adopt(m2.id)
    check(adopted2.ok && adopted2.meeting?.status === 'concluded' && adopted2.meeting?.stopReason === 'user_ruling' && adopted2.meeting?.minutes.at(-1)?.outcome === 'user_ruling', 'S14b: waiting_user 调用 adopt 按当前结论结案')
    check(adopted2.meeting?.minutes.at(-1)?.headline === '待裁定结论' && adopted2.meeting?.disputes?.[0]?.status === 'open', 'S14b: 保留原有归纳结论与未决分歧')

    // 14c: adopt 时停止失败 → 保留 stopState='failed'，不得标 concluded，可重试成功
    const stuckGate = defer()
    let stopFails = true
    let h3
    h3 = makeHarness('s14c', {
      respond: async () => { await stuckGate.promise; return opening('late') },
      cancelTask: async (taskId) => {
        if (stopFails) return { ok: false, error: '残留进程未退出' }
        const task = h3.taskStore.get(taskId)
        task.status = 'cancelled'
        stuckGate.resolve()
        return { ok: true }
      }
    })
    const m3 = h3.controller.create({ issueId: 'iss_s14c', topic: 'adopt 停止失败', participants: threeMembers })
    const run3 = h3.controller.start(m3.id)
    await waitFor(() => h3.calls.length === 3, 's14c in flight')
    const badAdopt = await h3.controller.adopt(m3.id)
    check(!badAdopt.ok && h3.controller.get(m3.id)?.status !== 'concluded' && h3.controller.get(m3.id)?.stopState === 'failed', 'S14c: adopt 停止失败时保留 stopState=failed 且绝不写 concluded')
    stopFails = false
    const retryAdopt = await h3.controller.adopt(m3.id)
    await run3
    check(retryAdopt.ok && h3.controller.get(m3.id)?.status === 'concluded' && h3.controller.get(m3.id)?.stopState === undefined, 'S14c: 停止恢复后重试 adopt 成功结案')
  }

  // ========== [S15] 发言、时长、token 三种上限各触发一次；继续后时长不清零 ==========
  section('[S15] 三种预算上限触发 + 继续追加发言额度且 activeMs 不清零')
  {
    // 15a: 发言上限 + 继续追加 N+2
    const hSpeech = makeHarness('s15-speech', {
      respond: (call) => call.phase === 'opening' ? opening('ok') : triage({ headline: '追加额度后完成' })
    })
    const mSpeech = hSpeech.controller.create({ issueId: 'iss_s15a', topic: '发言上限', participants: threeMembers, maxSpeeches: 3 })
    const rSpeech1 = await hSpeech.controller.start(mSpeech.id)
    check(rSpeech1.ok && rSpeech1.meeting?.status === 'waiting_user' && rSpeech1.meeting?.stopReason === 'budget' && rSpeech1.meeting?.speechCount === 3, 'S15a: 达到 maxSpeeches=3 在 triage 前停下')
    const rSpeech2 = await hSpeech.controller.resume(mSpeech.id)
    check(rSpeech2.ok && rSpeech2.meeting?.status === 'concluded' && rSpeech2.meeting?.maxSpeeches === 3 + (3 + 2) && rSpeech2.meeting?.speechCount === 4, 'S15a: 继续时追加 N+2=5 额度并只补跑 triage 结案')

    // 15b: 时长上限 + 继续后 activeMs 不清零
    let clock = 10_000
    const rDurPause = await (async () => {
      const hP = makeHarness('s15-dur2', {
        nowFn: () => clock,
        respond: async (call, ctx) => {
          if (call.phase === 'opening' && call.agentId === 'alpha') {
            clock += 6_000
            ctx.controller.pause(call.opts.meetingId)
          }
          if (call.phase === 'triage') clock += 5_000
          return call.phase === 'opening' ? opening('ok', call.agentId === 'beta' ? ['分歧'] : []) : triage({ headline: 't', consensus: [], disputes: [{ question: 'q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'a' }, { agentId: 'beta', stance: 'b' }] }] })
        }
      })
      const mp = hP.controller.create({ issueId: 'iss_s15b2', topic: '时长累计不清零', participants: threeMembers, maxDurationMs: 10_000 })
      const p1 = await hP.controller.start(mp.id)
      const activeAfterPause = p1.meeting?.activeMs ?? 0
      const stopReasonAfterPause = p1.meeting?.stopReason
      // 暂停期间墙钟走 60 秒，不计入 activeMs；继续后 triage 再耗 5_000ms -> 累计 11_000ms >= 10_000ms 触发时长上限
      clock += 60_000
      const p2 = await hP.controller.resume(mp.id)
      return { p1, p2, activeAfterPause, stopReasonAfterPause }
    })()
    check(rDurPause.activeAfterPause >= 6_000 && rDurPause.stopReasonAfterPause === 'user_pause', `S15b: 暂停后落盘累计活跃时间 activeMs=${rDurPause.activeAfterPause}`)
    check(rDurPause.p2.meeting?.status === 'waiting_user' && rDurPause.p2.meeting?.stopReason === 'budget' && (rDurPause.p2.meeting?.activeMs ?? 0) >= 10_000 && rDurPause.p2.meeting?.blockedReason?.includes('时长'), `S15b: 继续后 activeMs 不清零（${rDurPause.p2.meeting?.activeMs}）并准确触发时长上限`)

    // 15c: token 上限触发
    const hTok = makeHarness('s15-tok', {
      respond: (call) => {
        call.task.usage = {
          inputTokens: 2000, outputTokens: 1000, totalTokens: 3000, costUsd: 0.05,
          durationMs: 100, turns: 1, tokensReported: true, costReported: true
        }
        return call.phase === 'opening' ? opening('ok') : triage()
      }
    })
    const mTok = hTok.controller.create({ issueId: 'iss_s15c', topic: 'token 上限', participants: threeMembers, maxTokens: 8_000 })
    const rTok = await hTok.controller.start(mTok.id)
    check(rTok.ok && rTok.meeting?.status === 'waiting_user' && rTok.meeting?.stopReason === 'budget' && rTok.meeting?.blockedReason?.includes('Token'), 'S15c: 累计 token 达到 maxTokens 后在下一派发前触发 budget 停下')
    check((rTok.meeting?.usage?.totalTokens ?? 0) === 9000 && rTok.meeting?.usage?.tokensReported === true && rTok.meeting?.usage?.costReported === true, 'S15c: usage 准确汇总全部成员 tokens 与 cost')
  }

  // ========== [S16] 每个阶段中途重启：恢复后从该阶段继续，不重做已完成发言 ==========
  section('[S16] 四阶段中途重启恢复：保留 stage，继续时不重做已完成发言')
  {
    for (const targetStage of ['opening', 'triage', 'rebuttal', 'verdict']) {
      const dir = path.join(tmpRoot, `s16-${targetStage}`)
      fs.mkdirSync(dir, { recursive: true })
      const agents = [
        { id: 'alpha', name: 'Alpha', backend: 'claude', role: '工程师' },
        { id: 'beta', name: 'Beta', backend: 'codex', role: '工程师' },
        { id: 'gamma', name: 'Gamma', backend: 'agy', role: '工程师' }
      ]
      const makeCtrl = (store, calls) => new MeetingController({
        store,
        getAgents: () => agents,
        issueExists: () => true,
        cancelTask: async () => ({ ok: true }),
        offices: {
          get: (agentId, meetingId) => ({ id: `office_${meetingId}_${agentId}`, meetingId, meetingTaskRole: 'member' }),
          followUp: async (agentId, content) => {
            const phase = detectPhase(content)
            calls.push({ agentId, phase })
            if (phase === 'opening') return { ok: true, finalText: opening(`${agentId} 观点`, agentId === 'beta' ? ['分歧'] : []) }
            if (phase === 'triage') {
              return { ok: true, finalText: triage({ headline: '有分歧', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] }) }
            }
            if (phase === 'rebuttal') return { ok: true, finalText: rebuttal([{ id: 'D1', verdict: 'accept', reason: 'ok' }]) }
            return { ok: true, finalText: verdict({ headline: '重启恢复定案', consensus: ['用 A'] }) }
          }
        }
      })

      const store1 = new MeetingStore(dir)
      const ctrl1 = makeCtrl(store1, [])
      const m = ctrl1.create({ issueId: `iss_s16_${targetStage}`, topic: `重启-${targetStage}`, participants: threeMembers })
      // 模拟各阶段中途崩溃后的磁盘现场：已完成发言 + 在途 speaking 发言 + active 状态 + 对应 stage
      const seedDone = (id, agentId, phase, body) => {
        store1.appendTurn({ id, meetingId: m.id, round: 1, phase, purpose: 'speech', agentId, officeTaskId: '', status: 'pending', speaker: { name: agentId, role: 'member', platform: 'fake' }, executionEpoch: 1 })
        store1.updateTurn(m.id, id, { status: 'done', publicVersion: store1.turns(m.id).length, summary: body.slice(0, 80) }, body)
      }
      const seedSpeaking = (id, agentId, phase) => {
        store1.appendTurn({ id, meetingId: m.id, round: 1, phase, purpose: 'speech', agentId, officeTaskId: '', status: 'speaking', executionEpoch: 1 })
      }
      const disputeD1 = { id: 'D1', question: 'Q', positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A', status: 'open' }

      if (targetStage === 'opening') {
        seedDone('op_a', 'alpha', 'opening', opening('alpha 观点'))
        seedSpeaking('op_b_crash', 'beta', 'opening')
        store1.update(m.id, { status: 'active', round: 1, stage: 'opening', executionEpoch: 1, speechCount: 2, currentTurns: [{ agentId: 'beta', role: 'member', phase: 'opening', startedAt: 1 }] })
      } else if (targetStage === 'triage') {
        seedDone('op_a', 'alpha', 'opening', opening('alpha 观点'))
        seedDone('op_b', 'beta', 'opening', opening('beta 观点', ['分歧']))
        seedDone('op_g', 'gamma', 'opening', opening('gamma 观点'))
        seedSpeaking('tr_crash', 'alpha', 'triage')
        store1.update(m.id, { status: 'active', round: 1, stage: 'triage', executionEpoch: 1, speechCount: 4 })
      } else if (targetStage === 'rebuttal') {
        seedDone('op_a', 'alpha', 'opening', opening('alpha 观点'))
        seedDone('op_b', 'beta', 'opening', opening('beta 观点', ['分歧']))
        seedDone('op_g', 'gamma', 'opening', opening('gamma 观点'))
        seedDone('tr_a', 'alpha', 'triage', triage({ headline: '有分歧', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] }))
        seedDone('rb_a', 'alpha', 'rebuttal', rebuttal([{ id: 'D1', verdict: 'accept', reason: 'ok' }]))
        seedSpeaking('rb_b_crash', 'beta', 'rebuttal')
        store1.update(m.id, { status: 'active', round: 1, stage: 'rebuttal', disputes: [disputeD1], executionEpoch: 1, speechCount: 6 })
      } else {
        seedDone('op_a', 'alpha', 'opening', opening('alpha 观点'))
        seedDone('op_b', 'beta', 'opening', opening('beta 观点', ['分歧']))
        seedDone('op_g', 'gamma', 'opening', opening('gamma 观点'))
        seedDone('tr_a', 'alpha', 'triage', triage({ headline: '有分歧', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] }))
        seedDone('rb_a', 'alpha', 'rebuttal', rebuttal([{ id: 'D1', verdict: 'accept', reason: 'ok' }]))
        seedDone('rb_b', 'beta', 'rebuttal', rebuttal([{ id: 'D1', verdict: 'accept', reason: 'ok' }]))
        seedSpeaking('vd_crash', 'alpha', 'verdict')
        store1.update(m.id, { status: 'active', round: 1, stage: 'verdict', disputes: [{ ...disputeD1, status: 'resolved' }], executionEpoch: 1, speechCount: 7 })
      }

      // 重启：新建 Store + Controller 并调用 recover()
      const store2 = new MeetingStore(dir)
      const callsAfterRestart = []
      const ctrl2 = makeCtrl(store2, callsAfterRestart)
      ctrl2.recover()
      const recovered = ctrl2.get(m.id)
      check(recovered?.status === 'waiting_user' && recovered?.stage === targetStage && !recovered?.currentTurns && !recovered?.pauseRequested, `S16(${targetStage}): 重启恢复进入 waiting_user 且保留 stage=${targetStage}`)
      const resumed = await ctrl2.resume(m.id)
      check(resumed.ok && resumed.meeting?.status === 'concluded', `S16(${targetStage}): 恢复后继续直至结案`)
      if (targetStage === 'opening') {
        check(!callsAfterRestart.some((c) => c.phase === 'opening' && c.agentId === 'alpha') && callsAfterRestart.filter((c) => c.phase === 'opening').length === 2, 'S16(opening): 不重做已完成的 alpha，只补跑 beta/gamma')
      } else if (targetStage === 'triage') {
        check(!callsAfterRestart.some((c) => c.phase === 'opening') && callsAfterRestart.filter((c) => c.phase === 'triage').length === 1, 'S16(triage): 不重做 3 份已完成 opening，直接续跑 triage')
      } else if (targetStage === 'rebuttal') {
        check(!callsAfterRestart.some((c) => c.phase === 'opening' || c.phase === 'triage') && callsAfterRestart.filter((c) => c.phase === 'rebuttal').length === 1 && callsAfterRestart.find((c) => c.phase === 'rebuttal')?.agentId === 'beta', 'S16(rebuttal): 不重做 opening/triage/alpha-rebuttal，只补跑 beta-rebuttal 再定稿')
      } else {
        check(callsAfterRestart.length === 1 && callsAfterRestart[0].phase === 'verdict', 'S16(verdict): 只跑 1 次 verdict，不重做任何前置阶段')
      }
    }
  }

  // ========== [S17] 旧会议：已结束可读；旧 waiting_user 可就地升级 v2 继续 ==========
  section('[S17] 旧会议兼容：已结束可读不变 + 旧 waiting_user 就地升级继续')
  {
    const dir = path.join(tmpRoot, 's17-legacy')
    fs.mkdirSync(path.join(dir, 'meetings'), { recursive: true })
    const legacyConcluded = {
      id: 'meeting_legacy_done', issueId: 'iss_old_done', topic: '旧已结案会议',
      participants: [{ agentId: 'alpha', role: 'reporter' }, { agentId: 'beta', role: 'critic' }, { agentId: 'gamma', role: 'designer' }],
      status: 'concluded', round: 2, maxRounds: 6, maxInnerTurns: 3, maxDurationMs: 3_600_000,
      minutes: [{ round: 2, summary: '旧纪要', decisions: ['旧决定'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }],
      noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], publicVersion: 1, turnVersion: 1, createdAt: 1, updatedAt: 2
    }
    const legacyWaiting = {
      id: 'meeting_legacy_wait', issueId: 'iss_old_wait', topic: '旧等待中会议',
      participants: [{ agentId: 'alpha', role: 'reporter' }, { agentId: 'beta', role: 'critic' }, { agentId: 'gamma', role: 'designer' }],
      status: 'waiting_user', round: 1, maxRounds: 6, maxInnerTurns: 3, maxDurationMs: 3_600_000,
      minutes: [{ round: 1, summary: '旧一轮纪要', decisions: ['旧草稿'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }],
      noProgress: 0, noProgressCap: 2, failures: 0, pendingChairNotes: [], publicVersion: 1, turnVersion: 1, createdAt: 1, updatedAt: 2
    }
    const legacyTurns = [
      { id: 't_old_1', meetingId: 'meeting_legacy_wait', round: 1, phase: 'report', agentId: 'alpha', officeTaskId: '', status: 'done', summary: '旧汇报历史摘要', sequence: 1, version: 1 }
    ]
    fs.writeFileSync(path.join(dir, 'meetings', 'index.json'), JSON.stringify({ schemaVersion: 1, meetings: [legacyConcluded, legacyWaiting], turns: legacyTurns }))

    const store = new MeetingStore(dir)
    const agents = [
      { id: 'alpha', name: 'Alpha', backend: 'claude', role: '队长' },
      { id: 'beta', name: 'Beta', backend: 'codex', role: '队长' },
      { id: 'gamma', name: 'Gamma', backend: 'agy', role: '队长' }
    ]
    const seenPrompts = []
    const ctrl = new MeetingController({
      store, getAgents: () => agents, issueExists: () => true, cancelTask: async () => ({ ok: true }),
      offices: {
        get: (a, mid) => ({ id: `o_${mid}_${a}`, meetingId: mid, meetingTaskRole: 'member' }),
        followUp: async (agentId, content) => {
          seenPrompts.push({ agentId, content })
          return { ok: true, finalText: detectPhase(content) === 'opening' ? opening('基于旧历史继续') : triage({ headline: '旧会议升级结案' }) }
        }
      }
    })
    const doneOld = ctrl.get('meeting_legacy_done')
    check(!!doneOld && doneOld.flow === undefined && doneOld.status === 'concluded' && doneOld.minutes[0].decisions[0] === '旧决定', 'S17: 已结束的旧会议保持原样可读')
    const upgraded = await ctrl.resume('meeting_legacy_wait')
    check(upgraded.ok && upgraded.meeting?.flow === 2 && upgraded.meeting?.status === 'concluded', 'S17: 旧 waiting_user 会议就地升级为 v2 并跑通结案')
    check(upgraded.meeting?.participants.find((p) => p.agentId === 'alpha')?.role === 'host' && upgraded.meeting?.participants.find((p) => p.agentId === 'beta')?.role === 'member', 'S17: 升级后旧角色映射为 host/member')
    check(seenPrompts.some((p) => p.content.includes('旧汇报历史摘要') && p.content.includes('独立发言（opening）')), 'S17: 升级后从 opening 开始并带入旧发言历史材料')
  }

  // ========== [S18] 完整 brief（多行、>72 字）出现在每位成员 opening 输入的【主席要求】中 ==========
  section('[S18] 完整多行 >72 字 brief（含缺省从容器 prompt 补齐）进入每位成员 opening')
  {
    const longBrief = [
      '团队会议 v2 架构改造完整需求说明（本行刻意超过七十二个汉字以便验证标题截断不会截断真正下发给与会成员的完整议题正文，并包含多行约束条款）',
      '约束1：停止前必须确认全部成员退出，不能留后台孤儿进程。',
      '约束2：小建议永不阻塞结案。'
    ].join('\n')
    const h = makeHarness('s18', {
      getIssueTask: () => ({ id: 'container_s18', prompt: longBrief, workdir: '', status: 'queued' }),
      respond: (call) => call.phase === 'opening' ? opening('已读完整议题') : triage({ headline: 'ok' })
    })
    // 不传 brief，验证宿主自动从容器 task.prompt 补齐
    const m = h.controller.create({
      issueId: 'iss_s18',
      topic: longBrief.slice(0, 72),
      participants: [
        { agentId: 'alpha', role: 'host', focus: '关注用户体验' },
        { agentId: 'beta', role: 'member', focus: '专挑并发风险' },
        { agentId: 'gamma', role: 'member' }
      ]
    })
    check(m.brief === longBrief && m.brief.length > 72 && m.brief.includes('\n'), 'S18: brief 缺省时自动从 Issue 容器任务 prompt 补齐完整多行议题')
    const res = await h.controller.start(m.id)
    const openingCalls = h.calls.filter((c) => c.phase === 'opening')
    check(res.ok && openingCalls.length === 3, 'S18: 全部 3 位成员完成 opening')
    check(openingCalls.every((c) => chairSectionOf(c.content).includes(longBrief) && !dataSectionOf(c.content).includes(longBrief)), 'S18: 每位成员的【主席要求】均包含完整多行 brief，且绝不混入 meetingData')
    const betaOpening = openingCalls.find((c) => c.agentId === 'beta')
    check(chairSectionOf(betaOpening.content).includes('专挑并发风险') && !dataSectionOf(betaOpening.content).includes('专挑并发风险'), 'S18: 成员个人 focus 放在【主席要求】而非 meetingData')
  }

  // ========== [S19] 2 人和 5 人各跑通一次；1 人、6 人、重复、dsh、系统 Agent、多 host 被拒 ==========
  section('[S19] 人数边界（2/5 人通过；1/6/重复/dsh/系统Agent/多host 被拒）')
  {
    const sixAgents = [
      { id: 'a1', name: 'A1', backend: 'claude', role: '工程师' },
      { id: 'a2', name: 'A2', backend: 'codex', role: '工程师' },
      { id: 'a3', name: 'A3', backend: 'agy', role: '工程师' },
      { id: 'a4', name: 'A4', backend: 'zcode', role: '工程师' },
      { id: 'a5', name: 'A5', backend: 'claude', role: '工程师' },
      { id: 'a6', name: 'A6', backend: 'codex', role: '工程师' },
      { id: 'a_dsh', name: 'DSH', backend: 'dsh', role: '队长' },
      { id: 'ag_forge', name: '锻造师', backend: 'claude', role: '系统' },
      { id: 'ag_triage', name: '分诊师', backend: 'claude', role: '系统' }
    ]
    const h = makeHarness('s19', {
      agents: sixAgents,
      respond: (call) => call.phase === 'opening' ? opening('ok') : triage({ headline: '通过' })
    })
    const rejects = (fn) => { try { fn(); return false } catch { return true } }
    check(rejects(() => h.controller.create({ issueId: 'iss_r1', topic: 't', participants: [{ agentId: 'a1', role: 'host' }] })), 'S19: 1 人被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_r6', topic: 't', participants: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((id) => ({ agentId: id, role: 'member' })) })), 'S19: 6 人被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_rdup', topic: 't', participants: [{ agentId: 'a1', role: 'host' }, { agentId: 'a1', role: 'member' }] })), 'S19: 重复成员被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_rdsh', topic: 't', participants: [{ agentId: 'a1', role: 'host' }, { agentId: 'a_dsh', role: 'member' }] })), 'S19: dsh 被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_rsys1', topic: 't', participants: [{ agentId: 'a1', role: 'host' }, { agentId: 'ag_forge', role: 'member' }] })), 'S19: 系统内置 Agent (ag_forge) 被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_rsys2', topic: 't', participants: [{ agentId: 'a1', role: 'host' }, { agentId: 'ag_triage', role: 'member' }] })), 'S19: 系统内置 Agent (ag_triage) 被拒')
    check(rejects(() => h.controller.create({ issueId: 'iss_r2h', topic: 't', participants: [{ agentId: 'a1', role: 'host' }, { agentId: 'a2', role: 'host' }] })), 'S19: 多个 host 被拒')

    // 2 人（全写 member → 自动选首位当 host，且全是非队长）
    const m2 = h.controller.create({ issueId: 'iss_2p', topic: '二人会', participants: [{ agentId: 'a1', role: 'member' }, { agentId: 'a2', role: 'member' }] })
    check(m2.participants[0].role === 'host' && m2.maxSpeeches === 6, 'S19: 无 host 时首位当 host，2 人默认上限 2*2+2=6')
    const r2 = await h.controller.start(m2.id)
    check(r2.ok && r2.meeting?.status === 'concluded' && r2.meeting?.speechCount === 3, 'S19: 2 人会议跑通（3 次发言）')

    // 5 人（非队长全员跑通）
    const m5 = h.controller.create({
      issueId: 'iss_5p', topic: '五人会',
      participants: ['a1', 'a2', 'a3', 'a4', 'a5'].map((id, idx) => ({ agentId: id, role: idx === 0 ? 'host' : 'member' }))
    })
    check(m5.maxSpeeches === 12, 'S19: 5 人默认上限 2*5+2=12')
    const r5 = await h.controller.start(m5.id)
    check(r5.ok && r5.meeting?.status === 'concluded' && r5.meeting?.speechCount === 6, 'S19: 5 人会议跑通（6 次发言：5 opening + 1 triage）')
  }

  // ========== [S20] 并发点击防护：adopt/cancel/rule/resume 竞态 + 多分歧逐条裁定 ==========
  section('[S20] 并发点击防护 + 多分歧逐条裁定')
  {
    // 20a: adopt 停止等待期间被 cancel 抢占 → cancel 胜出，绝不写成 concluded
    const stopGate = defer()
    const opGate = defer()
    let hRace
    hRace = makeHarness('s20-adopt-cancel', {
      respond: async () => { await opGate.promise; return opening('late') },
      cancelTask: async (taskId) => {
        await stopGate.promise
        const task = hRace.taskStore.get(taskId)
        if (task) task.status = 'cancelled'
        opGate.resolve()
        return { ok: true }
      }
    })
    const mRace = hRace.controller.create({ issueId: 'iss_s20a', topic: '并发 adopt/cancel', participants: threeMembers })
    const runRace = hRace.controller.start(mRace.id)
    await waitFor(() => hRace.calls.length === 3, 's20a in flight')
    const adoptP = hRace.controller.adopt(mRace.id)
    await sleep(10)
    const cancelP = hRace.controller.cancel(mRace.id)
    stopGate.resolve()
    const [adoptRes, cancelRes] = await Promise.all([adoptP, cancelP])
    await runRace
    check(cancelRes.ok && !adoptRes.ok && hRace.controller.get(mRace.id)?.status === 'cancelled', 'S20a: adopt 等待停止期间并发 cancel，cancel 胜出且绝不翻成 concluded')

    // 20b: 多分歧逐条裁定：第一条裁完仍在 waiting_user，最后一条裁完自动结案
    const hMulti = makeHarness('s20-multi-rule', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['问题1', '问题2'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '两项分歧',
            consensus: [],
            disputes: [
              { question: '分歧1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A1' }, { agentId: 'beta', stance: 'B1' }], recommendation: '选 A1' },
              { question: '分歧2', covers: ['B2'], positions: [{ agentId: 'alpha', stance: 'A2' }, { agentId: 'beta', stance: 'B2' }], recommendation: '选 A2' }
            ]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持1' }, { id: 'D2', verdict: 'hold', reason: '坚持2' }])
        return verdict({ headline: '两项待定', consensus: [] })
      }
    })
    const mMulti = hMulti.controller.create({ issueId: 'iss_s20b', topic: '多分歧裁定', participants: threeMembers })
    await hMulti.controller.start(mMulti.id)
    const badPos = hMulti.controller.rule(mMulti.id, 'D1', { choice: 'position', agentId: 'gamma' })
    check(!badPos.ok, 'S20b: position 裁定指向不在 positions 内的 agentId 被拒')
    const firstRule = hMulti.controller.rule(mMulti.id, 'D1', { choice: 'recommendation' })
    check(firstRule.ok && firstRule.meeting?.status === 'waiting_user' && firstRule.meeting?.disputes?.[0]?.status === 'ruled' && firstRule.meeting?.disputes?.[1]?.status === 'open', 'S20b: 裁定第 1 条后仍停在 waiting_user 等待第 2 条')
    const secondRule = hMulti.controller.rule(mMulti.id, 'D2', { choice: 'custom', text: '采用自定义折中方案' })
    check(secondRule.ok && secondRule.meeting?.status === 'concluded' && secondRule.meeting?.stopReason === 'user_ruling' && secondRule.meeting?.disputes?.[1]?.ruling?.text === '采用自定义折中方案', 'S20b: 裁定最后一条分歧后自动结案为 user_ruling')
  }

  // ========== [S21] 协议细节：opening 解析失败自动阻塞、无效 position 剔除保留交用户、部分 usage 上报 ==========
  section('[S21] 协议细节与保守兜底')
  {
    const h = makeHarness('s21-proto', {
      respond: (call) => {
        // alpha 报了用量，beta 未报用量 → tokensReported/costReported 必为 false
        if (call.agentId === 'alpha') {
          call.task.usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.01, durationMs: 10, turns: 1, tokensReported: true, costReported: true }
        }
        if (call.phase === 'opening') {
          if (call.agentId === 'gamma') return '我忘了写 json 块，只写了纯文字意见。'
          return opening('正常立场')
        }
        if (call.phase === 'triage') {
          // B1 应是宿主给 gamma 解析失败生成的阻塞意见；triage 放入分歧但给了一个非法 agentId
          return triage({
            headline: '含非格式发言',
            consensus: [],
            disputes: [{
              question: '需核对 Gamma 意见',
              covers: ['B1'],
              positions: [{ agentId: 'gamma', stance: '见原文' }, { agentId: 'ghost_not_member', stance: '幽灵立场' }]
            }]
          })
        }
        return verdict({ headline: '交主席处理', consensus: [] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_s21', topic: '协议保守兜底', participants: threeMembers })
    const res = await h.controller.start(m.id)
    const triageCall = h.calls.find((c) => c.phase === 'triage')
    check(triageCall.content.includes(proto.OPENING_PARSE_FAILED_BLOCKING), 'S21: opening 解析失败自动生成编号阻塞意见并保留原文给主持人')
    const d1 = res.meeting?.disputes?.[0]
    check(!!d1 && d1.positions.length === 1 && d1.positions[0].agentId === 'gamma' && d1.status === 'open', 'S21: 不在与会名单的 agentId 被剔除，剔除后不足 2 方的分歧仍保留 open 交用户')
    check(res.meeting?.status === 'waiting_user' && res.meeting?.usage?.totalTokens === 150 && res.meeting?.usage?.tokensReported === false && res.meeting?.usage?.costReported === false, 'S21: 任一成员未上报用量时 tokensReported/costReported 为 false（界面显示「至少」）')
  }

  // ========== [R01] P0#1 归纳失败 / 定稿失败后点继续：重新执行，绝不零发言误结案 ==========
  section('[R01] P0#1 归纳失败与定稿失败后继续：真正重跑，绝不误结案')
  {
    // R01a: 3 人无 blocking，首轮主持人与候补 triage 均输出坏 JSON → waiting_user → resume 重新归纳
    let allowGoodTriage = false
    const h1 = makeHarness('r01a-triage-fail', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('同意推进')
        if (call.phase === 'triage' || call.phase === 'triage-retry') {
          if (!allowGoodTriage) return '这不是合法 JSON 格式'
          return triage({ headline: '重新归纳后一致通过', consensus: [{ text: '正式通过方案', covers: [] }] })
        }
        return verdict({ headline: '不应误走定稿' })
      }
    })
    const m1 = h1.controller.create({ issueId: 'iss_r01a', topic: '归纳失败续跑', participants: threeMembers })
    const r1 = await h1.controller.start(m1.id)
    const callsBeforeResume = h1.calls.length
    check(r1.ok && r1.meeting?.status === 'waiting_user' && r1.meeting?.stage === 'triage', 'R01a: 首轮归纳全坏 JSON 停在 waiting_user/triage')
    allowGoodTriage = true
    const r2 = await h1.controller.resume(m1.id)
    check(
      r2.ok
      && h1.calls.length > callsBeforeResume
      && h1.calls.slice(callsBeforeResume).some((c) => c.phase === 'triage')
      && r2.meeting?.status === 'concluded'
      && r2.meeting?.minutes.at(-1)?.headline === '重新归纳后一致通过',
      'R01a: 归纳失败后 resume 真正重新归纳，不会零发言按失败兜底标题误结案'
    )

    // R01b: 定稿失败（坏 JSON）后 resume 必须重新定稿，而非误判已完成
    let allowGoodVerdict = false
    const h2 = makeHarness('r01b-verdict-fail', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('立场', call.agentId === 'beta' ? ['需讨论'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '存在分歧',
            consensus: [],
            disputes: [{ question: '选型', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'accept', reason: '同意 A' }])
        if (!allowGoodVerdict) return '坏定稿输出，无 JSON'
        return verdict({ headline: '重跑定稿后通过', consensus: ['采用 A'] })
      }
    })
    const m2 = h2.controller.create({ issueId: 'iss_r01b', topic: '定稿失败续跑', participants: threeMembers })
    const v1 = await h2.controller.start(m2.id)
    const callsBeforeVerdictResume = h2.calls.length
    check(v1.ok && v1.meeting?.status === 'waiting_user' && v1.meeting?.stage === 'verdict', 'R01b: 定稿全坏 JSON 停在 waiting_user/verdict')
    allowGoodVerdict = true
    const v2 = await h2.controller.resume(m2.id)
    check(
      v2.ok
      && v2.meeting?.round === 1
      && h2.calls.length > callsBeforeVerdictResume
      && h2.calls.slice(callsBeforeVerdictResume).some((c) => c.phase === 'verdict')
      && v2.meeting?.status === 'concluded'
      && v2.meeting?.minutes.at(-1)?.headline === '重跑定稿后通过',
      'R01b: 定稿失败后 resume 在同轮真正重新定稿并结案（不误判已完成）'
    )
  }

  // ========== [R02] P0#2 空共识不能吞掉阻塞意见 + MeetingMinutes.blocking 全链路保留 ==========
  section('[R02] P0#2 空共识不能吞掉阻塞意见 + blocking 去向全链路保留')
  {
    // R02a: beta 提出阻塞「权限不能绕过」，triage 返回 text="" 企图覆盖 B1
    const h1 = makeHarness('r02a-empty-consensus', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['权限不能绕过'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '试图空共识吞阻塞',
            consensus: [{ text: '', covers: ['B1'] }],
            disputes: []
          })
        }
        return verdict({ headline: '等待定夺', consensus: [] })
      }
    })
    const m1 = h1.controller.create({ issueId: 'iss_r02a', topic: '空共识防吞阻塞', participants: threeMembers })
    const r1 = await h1.controller.start(m1.id)
    const min1 = r1.meeting?.minutes.at(-1)
    check(
      r1.ok
      && r1.meeting?.status === 'waiting_user'
      && (r1.meeting?.disputes?.some((d) => d.status === 'open' && d.question.includes('权限不能绕过')) ?? false),
      'R02a: text 为空的 consensus 其 covers 不算数，宿主自动补登 B1 为 open 分歧'
    )
    check(
      Array.isArray(min1?.blocking)
      && min1.blocking.some((b) => b.id === 'B1' && b.agentId === 'beta' && b.text === '权限不能绕过' && b.coveredBy === 'dispute' && b.ref === 'D1'),
      'R02a: 纪要 blocking 准确记录 B1 去向（dispute / D1）'
    )

    // R02b: 两条阻塞一条进共识、一条进分歧；经 verdict、rule、adopt 后 blocking 均完整保留
    const makeBlockingHarness = (name) => makeHarness(name, {
      respond: (call) => {
        if (call.phase === 'opening') {
          if (call.agentId === 'alpha') return opening('看法', ['回滚必须幂等'])
          if (call.agentId === 'beta') return opening('看法', ['限流阈值待定'])
          return opening('同意')
        }
        if (call.phase === 'triage') {
          return triage({
            headline: '一条共识一条分歧',
            consensus: [{ text: '所有迁移脚手架支持幂等回滚', covers: ['B1'] }],
            disputes: [{ question: '限流阈值设多少', covers: ['B2'], positions: [{ agentId: 'alpha', stance: '100' }, { agentId: 'beta', stance: '50' }], recommendation: '先设 50' }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '需确认' }])
        return verdict({ headline: '待裁定限流', consensus: ['所有迁移脚手架支持幂等回滚'] })
      }
    })
    const hRule = makeBlockingHarness('r02b-rule')
    const mRule = hRule.controller.create({ issueId: 'iss_r02b_rule', topic: 'blocking 传递给 verdict/rule', participants: threeMembers })
    const beforeRule = await hRule.controller.start(mRule.id)
    const verifyBlocking = (min) => Array.isArray(min?.blocking)
      && min.blocking.some((b) => b.id === 'B1' && b.agentId === 'alpha' && b.coveredBy === 'consensus' && b.ref === '所有迁移脚手架支持幂等回滚')
      && min.blocking.some((b) => b.id === 'B2' && b.agentId === 'beta' && b.coveredBy === 'dispute' && b.ref === 'D1')
    check(verifyBlocking(beforeRule.meeting?.minutes.at(-1)), 'R02b: verdict 纪要保留全部阻塞意见去向（consensus 与 dispute）')
    const afterRule = hRule.controller.rule(mRule.id, 'D1', { choice: 'recommendation' })
    check(afterRule.ok && verifyBlocking(afterRule.meeting?.minutes.at(-1)), 'R02b: rule 结案纪要保留全部阻塞意见去向')

    const hAdopt = makeBlockingHarness('r02b-adopt')
    const mAdopt = hAdopt.controller.create({ issueId: 'iss_r02b_adopt', topic: 'blocking 传递给 adopt', participants: threeMembers })
    await hAdopt.controller.start(mAdopt.id)
    const afterAdopt = await hAdopt.controller.adopt(mAdopt.id)
    check(afterAdopt.ok && verifyBlocking(afterAdopt.meeting?.minutes.at(-1)), 'R02b: adopt 结案纪要保留全部阻塞意见去向')
  }

  // ========== [R03] P1#3 主席裁定不被后续定稿抹掉且不重复 ==========
  section('[R03] P1#3 主席裁定由宿主确定性保留在后续定稿中且不重复')
  {
    let verdictPass = 0
    const h = makeHarness('r03-keep-ruling', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['问题1', '问题2'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '双分歧',
            consensus: [],
            disputes: [
              { question: '分歧1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A1' }, { agentId: 'beta', stance: 'B1' }], recommendation: '选 A1' },
              { question: '分歧2', covers: ['B2'], positions: [{ agentId: 'alpha', stance: 'A2' }, { agentId: 'beta', stance: 'B2' }], recommendation: '选 A2' }
            ]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '待定' }, { id: 'D2', verdict: 'hold', reason: '待定' }])
        verdictPass++
        const ids = chairIdsInPrompt(call.content)
        const chairResponses = ids.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已收悉' }))
        if (verdictPass === 2) {
          // 故意不复述 D1 裁定
          return verdict({ headline: '二次定稿', consensus: ['仅列新共识'], chairResponses })
        }
        if (verdictPass === 3) {
          // 故意完整复述一次 D1 裁定，验证绝不重复
          return verdict({ headline: '三次定稿', consensus: ['【主席裁定·D1】分歧1：选 A1', '仅列新共识'], chairResponses })
        }
        return verdict({ headline: '首次定稿', consensus: ['初始共识'], chairResponses })
      }
    })
    const m = h.controller.create({ issueId: 'iss_r03', topic: '裁定不被定稿抹掉', participants: threeMembers })
    await h.controller.start(m.id)
    const ruled = h.controller.rule(m.id, 'D1', { choice: 'recommendation' })
    check(ruled.ok && ruled.meeting?.status === 'waiting_user', 'R03: 先裁定 D1 仍停在 waiting_user')
    h.controller.interject(m.id, '补充约束：分歧2 需要考虑灰度成本')
    const afterV2 = await h.controller.resume(m.id)
    const d1LinesV2 = (afterV2.meeting?.minutes.at(-1)?.decisions ?? []).filter((d) => d.includes('【主席裁定·D1】'))
    check(afterV2.ok && d1LinesV2.length === 1 && d1LinesV2[0].includes('选 A1'), 'R03: 主持人未复述时宿主确定性补回【主席裁定·D1】')
    h.controller.interject(m.id, '再补充一条备注')
    const afterV3 = await h.controller.resume(m.id)
    const d1LinesV3 = (afterV3.meeting?.minutes.at(-1)?.decisions ?? []).filter((d) => d.includes('【主席裁定·D1】'))
    check(afterV3.ok && d1LinesV3.length === 1, 'R03: 主持人已复述时绝不重复叠加【主席裁定·D1】')
  }

  // ========== [R04] P1#4 发言用满后插话/补跑缺席/归纳失败重来，首次 resume 立即有效 ==========
  section('[R04] P1#4 发言用满后主动继续自动补足本次所需额度')
  {
    // R04a: 3 人全卷入分歧，3+1+3+1=8/8 停在 needs_decision；插话后首次 resume 必须立刻跑出 1 次 verdict
    const h1 = makeHarness('r04a-full-8', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['三方分歧'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '三方分歧',
            consensus: [],
            disputes: [{
              question: '三方方案',
              covers: ['B1'],
              positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }, { agentId: 'gamma', stance: '丙' }],
              recommendation: '甲'
            }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        const ids = chairIdsInPrompt(call.content)
        return verdict({
          headline: `定稿 R${call.round}`,
          consensus: ['保留现状'],
          chairResponses: ids.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已答' }))
        })
      }
    })
    const m1 = h1.controller.create({ issueId: 'iss_r04a', topic: '8/8 插话续跑', participants: threeMembers })
    const r1 = await h1.controller.start(m1.id)
    check(r1.meeting?.status === 'waiting_user' && r1.meeting?.stopReason === 'needs_decision' && r1.meeting?.speechCount === 8 && r1.meeting?.maxSpeeches === 8, 'R04a: 3 人全卷入分歧用满 8/8 停在 needs_decision')
    h1.controller.interject(m1.id, '补充预算限制')
    const before = h1.calls.length
    const r2 = await h1.controller.resume(m1.id)
    check(
      r2.ok
      && h1.calls.length === before + 1
      && h1.calls.at(-1).phase === 'verdict'
      && r2.meeting?.stopReason !== 'budget'
      && r2.meeting?.maxSpeeches === 9
      && r2.meeting?.speechCount === 9,
      'R04a: 8/8 插话后首次 resume 立刻补够 1 次额度并执行 verdict（不再因 budget 空退）'
    )

    // R04b: 缺席补跑（3/3 停在 insufficient_speeches）→ resume 补足缺席 2 人额度
    let failPeers = true
    const h2 = makeHarness('r04b-absentees-cap', {
      respond: (call) => {
        if (call.phase === 'opening' && failPeers && call.agentId !== 'alpha') return { ok: false, error: 'down' }
        if (call.phase === 'opening') return opening('ok')
        return triage({ headline: '补跑后归纳' })
      }
    })
    const m2 = h2.controller.create({ issueId: 'iss_r04b', topic: '缺席满额补跑', participants: threeMembers, maxSpeeches: 3 })
    const s2a = await h2.controller.start(m2.id)
    check(s2a.meeting?.stopReason === 'insufficient_speeches' && s2a.meeting?.speechCount === 3, 'R04b: maxSpeeches=3 时 2 人失败用满 3/3 停在 insufficient_speeches')
    failPeers = false
    const s2b = await h2.controller.resume(m2.id)
    const doneOpenings = h2.store.turns(m2.id).filter((t) => t.phase === 'opening' && t.status === 'done')
    check(s2b.ok && doneOpenings.length === 3 && (s2b.meeting?.maxSpeeches ?? 0) >= 5, 'R04b: resume 为 2 名缺席者补足额度并完成两人补跑')

    // R04c: 归纳失败满额（4/4 停在 needs_decision）→ resume 补 1 次额度重跑归纳
    let failTriage = true
    const h3 = makeHarness('r04c-triage-cap', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('ok')
        if (failTriage) return 'invalid json'
        return triage({ headline: '满额重跑归纳成功' })
      }
    })
    const m3 = h3.controller.create({ issueId: 'iss_r04c', topic: '归纳失败满额重来', participants: threeMembers, maxSpeeches: 4 })
    await h3.controller.start(m3.id)
    failTriage = false
    const s3 = await h3.controller.resume(m3.id)
    check(s3.ok && s3.meeting?.status === 'concluded' && s3.meeting?.maxSpeeches === 5 && s3.meeting?.minutes.at(-1)?.headline === '满额重跑归纳成功', 'R04c: 归纳失败满额（4/4）后 resume 补 1 次额度成功重来')
  }

  // ========== [R05] P1#5 时长或 token 触顶后，resume 自动追加额度且累计值不清零 ==========
  section('[R05] P1#5 时长与 token 触顶后继续自动追加额度（累计不清零）')
  {
    check(sharedMeeting.MEETING_DURATION_EXTENSION_MS === 20 * 60 * 1000, 'R05: 导出常量 MEETING_DURATION_EXTENSION_MS = 20 分钟')
    let clock = 50_000
    const hDur = makeHarness('r05-dur', {
      nowFn: () => clock,
      respond: (call) => {
        if (call.phase === 'opening' && call.agentId === 'alpha') clock += 11_000
        if (call.phase === 'triage') clock += 2_000
        return call.phase === 'opening' ? opening('ok') : triage({ headline: '延期后结案' })
      }
    })
    const mDur = hDur.controller.create({ issueId: 'iss_r05_dur', topic: '时长触顶继续', participants: threeMembers, maxDurationMs: 10_000 })
    const d1 = await hDur.controller.start(mDur.id)
    const activeAtCap = d1.meeting?.activeMs ?? 0
    check(d1.meeting?.status === 'waiting_user' && d1.meeting?.stopReason === 'budget' && activeAtCap >= 11_000, 'R05a: 时长触顶停在 budget')
    const d2 = await hDur.controller.resume(mDur.id)
    check(
      d2.ok
      && d2.meeting?.status === 'concluded'
      && d2.meeting?.maxDurationMs === activeAtCap + sharedMeeting.MEETING_DURATION_EXTENSION_MS
      && (d2.meeting?.activeMs ?? 0) >= activeAtCap + 2_000,
      'R05a: 时长触顶后 resume 将上限提到「已用 + 20 分钟」、activeMs 不清零并顺利结案'
    )

    const hTok = makeHarness('r05-tok', {
      respond: (call) => {
        call.task.usage = { inputTokens: 2000, outputTokens: 1000, totalTokens: 3000, costUsd: 0.05, durationMs: 50, turns: 1, tokensReported: true, costReported: true }
        return call.phase === 'opening' ? opening('ok') : triage({ headline: '扩容 token 后结案' })
      }
    })
    const mTok = hTok.controller.create({ issueId: 'iss_r05_tok', topic: 'token 触顶继续', participants: threeMembers, maxTokens: 8_000 })
    check(mTok.tokenBudgetStep === 8_000, 'R05b: 创建设 maxTokens 时持久化 tokenBudgetStep=8000')
    const t1 = await hTok.controller.start(mTok.id)
    const tokensAtCap = t1.meeting?.usage?.totalTokens ?? 0
    check(t1.meeting?.status === 'waiting_user' && t1.meeting?.stopReason === 'budget' && tokensAtCap === 9_000, 'R05b: token 触顶停在 budget')
    const t2 = await hTok.controller.resume(mTok.id)
    check(
      t2.ok
      && t2.meeting?.status === 'concluded'
      && t2.meeting?.maxTokens === tokensAtCap + 8_000
      && (t2.meeting?.usage?.totalTokens ?? 0) >= tokensAtCap,
      'R05b: token 触顶后 resume 将上限提到「已用量 + tokenBudgetStep」、累计用量不清零并结案'
    )
  }

  // ========== [R06] P1#6 定稿成功且无未回应插话时点继续：直接拒收不花发言、不改状态 ==========
  section('[R06] P1#6 无新补充时 resume 直接拒收且不花发言')
  {
    const h = makeHarness('r06-no-new-input', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧'] : [])
        if (call.phase === 'triage') {
          return triage({ headline: '待裁定', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '定稿完毕', consensus: [] })
      }
    })
    const m = h.controller.create({ issueId: 'iss_r06', topic: '无新内容拦截继续', participants: threeMembers })
    await h.controller.start(m.id)
    const callsBefore = h.calls.length
    const speechBefore = h.controller.get(m.id)?.speechCount
    const res = await h.controller.resume(m.id)
    check(
      !res.ok
      && res.error === '没有新的补充，请直接裁定分歧或按现在的结论散会'
      && h.controller.get(m.id)?.status === 'waiting_user'
      && h.calls.length === callsBefore
      && h.controller.get(m.id)?.speechCount === speechBefore,
      'R06: 定稿成功且无未回应插话时 resume 返回指定错误，不改状态、不花发言'
    )
  }

  // ========== [R07] P1#7 裁定散会或采纳散会不漏记未回应插话 ==========
  section('[R07] P1#7 rule / adopt 散会纪要均保留未回应插话为 unanswered')
  {
    const makeWaiting = async (name) => {
      const h = makeHarness(name, {
        respond: (call) => {
          if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧'] : [])
          if (call.phase === 'triage') {
            return triage({ headline: '待定', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] })
          }
          if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
          return verdict({ headline: '待裁定', consensus: [] })
        }
      })
      const m = h.controller.create({ issueId: `iss_${name}`, topic: name, participants: threeMembers })
      await h.controller.start(m.id)
      return { h, m }
    }
    const r7a = await makeWaiting('r07a-rule-chair')
    r7a.h.controller.interject(r7a.m.id, '上线前补灰度开关')
    const cidA = r7a.h.store.turns(r7a.m.id).find((t) => t.purpose === 'chair').id
    const ruled = r7a.h.controller.rule(r7a.m.id, 'D1', { choice: 'recommendation' })
    check(
      ruled.ok
      && ruled.meeting?.status === 'concluded'
      && (ruled.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === cidA && r.verdict === 'unanswered') ?? false),
      'R07a: waiting_user 插话后直接 rule 散会，最终纪要 chairResponses 标为 unanswered'
    )

    const r7b = await makeWaiting('r07b-adopt-chair')
    r7b.h.controller.interject(r7b.m.id, '散会后通知运维')
    const cidB = r7b.h.store.turns(r7b.m.id).find((t) => t.purpose === 'chair').id
    const adopted = await r7b.h.controller.adopt(r7b.m.id)
    check(
      adopted.ok
      && adopted.meeting?.status === 'concluded'
      && (adopted.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === cidB && r.verdict === 'unanswered') ?? false),
      'R07b: waiting_user 插话后直接 adopt 散会，最终纪要 chairResponses 标为 unanswered'
    )
  }

  // ========== [R08] P1#8 issues:add-comment 在 active 和 waiting_user 均转发 interject 且不重复评论 ==========
  section('[R08] P1#8 issues:add-comment 支持 active/waiting_user 转发且绝不双写评论')
  {
    const dir = path.join(tmpRoot, 'r08-issues-ipc')
    fs.mkdirSync(dir, { recursive: true })
    const issueStore = new IssueStore(dir)
    const seedTask = { id: 't_r08', title: 'R08 议题', prompt: '讨论 R08', workdir: '', backend: 'claude', status: 'queued', parked: true, createdAt: 1 }
    issueStore.sync([seedTask])
    const issue = issueStore.list()[0]

    const openGate = defer()
    let inOpening = false
    const h = makeHarness('r08-ctrl', {
      addIssueComment: (issueId, content, authorId, meetingId, sourceTurnId) => {
        const c = issueStore.addComment(issueId, content, { type: authorId === 'user' ? 'user' : 'agent', id: authorId ?? 'meeting' }, { meetingId, sourceTurnId })
        if (!c) throw new Error('comment failed')
      },
      respond: async (call) => {
        if (call.phase === 'opening') {
          inOpening = true
          await openGate.promise
          return opening('看法', call.agentId === 'beta' ? ['待议'] : [])
        }
        if (call.phase === 'triage') {
          return triage({ headline: '有分歧', consensus: [], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: 'A' }] })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        const ids = chairIdsInPrompt(call.content)
        return verdict({ headline: `定稿 R${call.round}`, consensus: [], chairResponses: ids.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已采纳' })) })
      }
    })
    const m = h.controller.create({ issueId: issue.id, topic: 'Issue 评论转发去重', participants: threeMembers })

    // 通过重新加载一次干净的 issues IPC bundle 并拦截 ipcMain.handle
    const capturedHandlers = new Map()
    const issueIpcBundle = await bundle('src/main/ipc/issues.ts', 'ipc-issues-r08', [{
      name: 'capture-ipc-r08',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'cap-elec' }))
        b.onLoad({ filter: /.*/, namespace: 'cap-elec' }, () => ({
          contents: `module.exports = { ipcMain: { handle: (ch, fn) => { globalThis.__r08Handlers.set(ch, fn) } } };`,
          loader: 'js'
        }))
      }
    }])
    globalThis.__r08Handlers = capturedHandlers
    issueIpcBundle.registerIssueIpc({
      getWindow: () => null,
      issueStore,
      store: { get: () => seedTask, list: () => [seedTask] },
      meetingController: h.controller,
      agents: h.team,
      runner: { enqueue: () => {}, pushTask: () => {} },
      publishIssueUpdate: () => {},
      createTask: () => seedTask
    })
    const addCommentHandler = capturedHandlers.get('issues:add-comment')

    // 1. active 期间发一条 Issue 评论 → 只产生 1 条评论（不因 interject 镜像变成 2 条），且会议收到 1 条 chair turn
    const runP = h.controller.start(m.id)
    await waitFor(() => inOpening, 'r08 opening in flight')
    const commentsBeforeActive = issueStore.comments(issue.id).length
    addCommentHandler(null, issue.id, '进行中评论：不要重复镜像')
    const commentsAfterActive = issueStore.comments(issue.id)
    const activeChairTurns = h.store.turns(m.id).filter((t) => t.purpose === 'chair')
    check(
      activeChairTurns.length === 1
      && commentsAfterActive.length === commentsBeforeActive + 1
      && commentsAfterActive.filter((c) => c.content.includes('进行中评论：不要重复镜像')).length === 1,
      'R08a: active 态 issues:add-comment 转发 interject 且绝不产生两条重复评论'
    )
    h.controller.retryMirrors(m.id)
    check(
      issueStore.comments(issue.id).filter((c) => c.content.includes('进行中评论：不要重复镜像')).length === 1,
      'R08a: retryMirrors 不会对已通过 Issue 评论写入的插话重复镜像'
    )

    openGate.resolve()
    await runP
    check(h.controller.get(m.id)?.status === 'waiting_user', 'R08b: 会议进入 waiting_user')

    // 2. waiting_user 期间发一条 Issue 评论 → 转发给 interject、不双写评论，且 resume 能答复该评论
    const commentsBeforeWaiting = issueStore.comments(issue.id).length
    addCommentHandler(null, issue.id, '等待态评论：请补充回滚方案')
    const commentsAfterWaiting = issueStore.comments(issue.id)
    const waitingChairTurns = h.store.turns(m.id).filter((t) => t.purpose === 'chair')
    const waitingChair = waitingChairTurns.find((t) => (t.summary ?? '').includes('等待态评论：请补充回滚方案'))
    check(
      !!waitingChair
      && commentsAfterWaiting.length === commentsBeforeWaiting + 1
      && commentsAfterWaiting.filter((c) => c.content.includes('等待态评论：请补充回滚方案')).length === 1,
      'R08b: waiting_user 态 issues:add-comment 转发 interject 且仅写 1 条评论'
    )
    const resumedR08 = await h.controller.resume(m.id)
    check(
      resumedR08.ok
      && (resumedR08.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === waitingChair?.id && r.verdict === 'adopted') ?? false),
      'R08b: waiting_user 评论进入会议后，resume 补 1 次 verdict 并回应'
    )
    delete globalThis.__r08Handlers
  }

  // ========== [R09] P2#9 散会途中重启：adopt 意图继续完成散会，不变成已取消 ==========
  section('[R09] P2#9 adopt 途中重启：持久化 stopIntent，恢复继续散会且不翻成 cancelled')
  {
    const seedMidAdopt = (dirName, cancelImpl) => {
      const dir = path.join(tmpRoot, dirName)
      fs.mkdirSync(dir, { recursive: true })
      const agents = [
        { id: 'alpha', name: 'Alpha', backend: 'claude', role: '工程师' },
        { id: 'beta', name: 'Beta', backend: 'codex', role: '工程师' },
        { id: 'gamma', name: 'Gamma', backend: 'agy', role: '工程师' }
      ]
      const memberTask = { id: `mt_${dirName}_alpha`, meetingId: '', meetingTaskRole: 'member', agentId: 'alpha', status: 'running' }
      const taskStore = {
        get: (id) => id === memberTask.id ? memberTask : undefined,
        list: () => [memberTask],
        update: (id, patch) => id === memberTask.id ? Object.assign(memberTask, patch) : null
      }
      const makeCtrl = (store, cancelTask) => new MeetingController({
        store,
        getAgents: () => agents,
        taskStore,
        issueExists: () => true,
        cancelTask,
        offices: {
          get: () => memberTask,
          followUp: async () => ({ ok: true, finalText: opening('done') })
        }
      })

      const store1 = new MeetingStore(dir)
      const ctrl1 = makeCtrl(store1, async () => ({ ok: true }))
      const m = ctrl1.create({ issueId: `iss_${dirName}`, topic: `重启adopt-${dirName}`, participants: threeMembers })
      memberTask.meetingId = m.id
      const minutes = {
        round: 1,
        headline: '已有结论与行动项',
        summary: '已有结论与行动项',
        outcome: 'unresolved',
        decisions: ['先发布核心链路'],
        objections: [],
        disputes: [{ id: 'D1', question: 'Q', positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], status: 'open' }],
        suggestions: ['小优化'],
        actionItems: [{ title: '补齐压测', ownerAgentId: 'alpha', acceptance: ['P99<100ms'], approval: 'pending' }],
        openQuestions: [],
        provenance: 'consensus:advisory'
      }
      // 模拟 adopt() 已落盘 stopState='stopping' + stopIntent='adopt' 后进程崩溃
      store1.update(m.id, {
        status: 'active',
        round: 1,
        stage: 'verdict',
        stopState: 'stopping',
        stopIntent: 'adopt',
        executionEpoch: 2,
        minutes: [minutes],
        disputes: minutes.disputes
      })

      const store2 = new MeetingStore(dir)
      const ctrl2 = makeCtrl(store2, cancelImpl)
      return { store2, ctrl2, m, memberTask }
    }

    // R09a: 重启后退出可确认 → 自动完成散会（concluded / user_ruling），保留结论和行动项
    const a = seedMidAdopt('r09a-adopt-recover', async () => ({ ok: true }))
    a.ctrl2.recover()
    await waitFor(() => a.store2.get(a.m.id)?.status === 'concluded' || a.store2.get(a.m.id)?.status === 'cancelled', 'r09a settle')
    const afterA = a.store2.get(a.m.id)
    check(
      afterA?.status === 'concluded'
      && afterA?.stopReason === 'user_ruling'
      && !afterA?.stopState
      && !afterA?.stopIntent
      && afterA?.minutes.at(-1)?.headline === '已有结论与行动项'
      && afterA?.minutes.at(-1)?.actionItems.length === 1,
      'R09a: adopt 途中重启后恢复自动完成散会，绝不变成已取消，保留结论与行动项'
    )

    // R09b: 重启后退出仍无法确认 → 停在 waiting_user + stopState='failed'，不改成 cancelled
    const b = seedMidAdopt('r09b-adopt-stuck', async () => ({ ok: false, error: 'process still alive' }))
    b.ctrl2.recover()
    await waitFor(() => b.store2.get(b.m.id)?.stopState === 'failed', 'r09b stopState failed')
    const afterB = b.store2.get(b.m.id)
    check(
      afterB?.status === 'waiting_user'
      && afterB?.stopState === 'failed'
      && afterB?.stopIntent === 'adopt',
      'R09b: adopt 恢复退出无法确认时停在 waiting_user + stopState=failed（绝不改成 cancelled）'
    )

    // R09c: adopt 恢复等待期间用户明确点 cancel → cancel 胜出
    const cGate = defer()
    let cCancelCalls = 0
    const c = seedMidAdopt('r09c-cancel-wins', async () => {
      cCancelCalls++
      if (cCancelCalls === 1) await cGate.promise
      return { ok: true }
    })
    c.ctrl2.recover()
    await waitFor(() => cCancelCalls >= 1, 'r09c recover adopt entered settle')
    const userCancelP = c.ctrl2.cancel(c.m.id)
    cGate.resolve()
    const userCancelRes = await userCancelP
    await sleep(20)
    const afterC = c.store2.get(c.m.id)
    check(userCancelRes.ok && afterC?.status === 'cancelled' && !afterC?.stopState && !afterC?.stopIntent, 'R09c: 恢复期间用户明确点取消，以取消为准且不被恢复 adopt 翻回 concluded')
  }

  // ========== [R10] P2#10 行动项任务补齐会议来龙去脉，旧 2 参调用保持可用 ==========
  section('[R10] P2#10 行动项任务提示词包含完整议题/结论/已定事项/会议ID并兼容旧调用')
  {
    const legacyPrompt = promptsMeeting.actionItemTaskPrompt('补单元测试', ['覆盖率 >= 80%', 'CI 通过'])
    check(legacyPrompt === '补单元测试\n\n验收条件：\n- 覆盖率 >= 80%\n- CI 通过', 'R10: actionItemTaskPrompt 旧 2 参调用结果完全兼容')

    const createdActionTasks = []
    const fullBrief = '第一行：重构权限校验链路，禁止任意路径绕过 RBAC。\n第二行：所有高危写接口必须落审计日志并保留幂等键。'
    const h = makeHarness('r10-action-context', {
      taskService: {
        createTask: (input) => {
          const task = { id: `act_${createdActionTasks.length + 1}`, ...input, status: 'queued' }
          createdActionTasks.push(task)
          return task
        }
      },
      startTask: () => {},
      respond: (call) => {
        if (call.phase === 'opening') return opening('同意')
        return triage({
          headline: 'RBAC 统一收口并补齐审计日志',
          consensus: [{ text: '写接口强制过统一 RBAC 守卫', covers: [] }, { text: '审计日志保留幂等键', covers: [] }],
          actionItems: [{ title: '落地 RBAC 守卫与审计日志', owner: 'Alpha', acceptance: ['单测通过', '审计日志可追溯'] }]
        })
      }
    })
    const m = h.controller.create({ issueId: 'iss_r10', topic: 'RBAC 改造', brief: fullBrief, participants: threeMembers })
    await h.controller.start(m.id)
    const approved = h.controller.approveAction(m.id, 0, 'approved')
    const actPrompt = createdActionTasks[0]?.prompt ?? ''
    check(
      approved.ok
      && actPrompt.includes('落地 RBAC 守卫与审计日志')
      && actPrompt.includes('单测通过')
      && actPrompt.includes(fullBrief)
      && actPrompt.includes('RBAC 统一收口并补齐审计日志')
      && actPrompt.includes('写接口强制过统一 RBAC 守卫')
      && actPrompt.includes('审计日志保留幂等键')
      && actPrompt.includes(m.id),
      'R10: 批准行动项生成的任务 prompt 包含完整议题、会议结论、已定事项与会议 ID'
    )
  }

  // ========== [H01] P0-1 落盘失败不能挡住真实终止（cancel / adopt / delete + 内存准入闸） ==========
  section('[H01] P0-1 落盘抛 EIO 不挡住真实终止，内存闸保持关闭直至落盘成功')
  {
    const dir = path.join(tmpRoot, 'h01-eio-stop')
    fs.mkdirSync(dir, { recursive: true })
    let failWrites = 0
    class EioStore extends MeetingStore {
      update(id, patch) {
        if (failWrites > 0 && (patch.stopState !== undefined || patch.status === 'cancelled' || patch.stopIntent !== undefined || Object.hasOwn(patch, 'pendingExits'))) {
          failWrites--
          throw Object.assign(new Error('EIO: simulated disk error'), { code: 'EIO' })
        }
        return super.update(id, patch)
      }
    }
    const store = new EioStore(dir)
    const team = [
      { id: 'alpha', name: 'Alpha', backend: 'claude', role: '工程师' },
      { id: 'beta', name: 'Beta', backend: 'codex', role: '工程师' },
      { id: 'gamma', name: 'Gamma', backend: 'agy', role: '工程师' }
    ]
    const memberTasks = new Map()
    const gates = { alpha: defer(), beta: defer(), gamma: defer() }
    const cancelCalls = []
    const ensureTask = (meetingId, agentId) => {
      const k = `${meetingId}:${agentId}`
      if (!memberTasks.has(k)) {
        memberTasks.set(k, { id: `mt_${agentId}`, meetingId, meetingTaskRole: 'member', agentId, officeAgentId: agentId, status: 'done', sessionId: `s_${agentId}` })
      }
      return memberTasks.get(k)
    }
    const taskStore = {
      get: (id) => [...memberTasks.values()].find((t) => t.id === id),
      list: () => [...memberTasks.values()],
      update: (id, patch) => {
        const t = [...memberTasks.values()].find((x) => x.id === id)
        if (!t) return null
        return Object.assign(t, patch)
      }
    }
    const controller = new MeetingController({
      store,
      getAgents: () => team,
      taskStore,
      issueExists: () => true,
      offices: {
        get: (agentId, meetingId) => memberTasks.get(`${meetingId}:${agentId}`) ?? null,
        followUp: async (agentId, _content, opts) => {
          const t = ensureTask(opts.meetingId, agentId)
          t.status = 'running'
          await gates[agentId].promise
          return { ok: true, finalText: opening('late'), taskId: t.id }
        }
      },
      cancelTask: async (taskId) => {
        cancelCalls.push(taskId)
        const t = taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        gates[t?.agentId]?.resolve()
        return { ok: true }
      },
      stopTimeoutMs: 400
    })
    const m = controller.create({ issueId: 'iss_h01', topic: 'EIO 不挡终止', participants: threeMembers })
    const runP = controller.start(m.id)
    await waitFor(() => memberTasks.size === 3, 'h01 all 3 in flight')
    // 连续 10 次相关写全部抛 EIO（覆盖初始写、pendingExits 写、以及终止后重试写）
    failWrites = 10
    let firstRes = null
    let threw = false
    try {
      firstRes = await bounded(controller.cancel(m.id), 1_500, 'H01 first cancel')
    } catch {
      threw = true
    }
    await bounded(runP, 1_000, 'H01 run exit').catch(() => {})
    check(!threw && firstRes?.ok === false, 'H01: 权威状态持续 EIO 时 cancel 不抛未捕异常且绝不报成功（ok=false）')
    check(cancelCalls.length === 3 && [...memberTasks.values()].every((t) => t.status === 'cancelled'), `H01: 落盘失败仍真实调用每个成员 cancelTask（calls=${cancelCalls.length}）`)
    check(controller.canRunTask([...memberTasks.values()][0]) === false, 'H01: 权威状态落盘失败后内存准入闸保持关闭')
    failWrites = 0
    const retryRes = await bounded(controller.cancel(m.id), 1_500, 'H01 retry cancel').catch((e) => ({ ok: false, error: String(e) }))
    check(retryRes.ok === true && controller.get(m.id)?.status === 'cancelled' && !controller.get(m.id)?.stopState, 'H01: 磁盘恢复后再次点击停止成功落盘收口')
  }

  // ========== [H02] P0-2 成员永不返回：竞争释放信号 + 时长定时器 + 调度器与退出证明分开结算 ==========
  section('[H02] P0-2 成员永不返回时调度器仍立即退出，时长到期按 budget 收口且分开结算退出证明')
  {
    const lateReject = defer()
    let rejectGammaCancel = true
    let h
    h = makeHarness('h02-never-return', {
      stopTimeoutMs: 300,
      respond: async (call) => {
        if (call.agentId === 'gamma') {
          await lateReject.promise
          throw new Error('late rejection after stop')
        }
        return opening('ok')
      },
      cancelTask: async (taskId) => {
        const t = h.taskStore.get(taskId)
        if (t?.agentId === 'gamma' && rejectGammaCancel) return { ok: false, error: 'gamma 进程仍存活' }
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const m = h.controller.create({ issueId: 'iss_h02a', topic: '永不返回分开结算', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.calls.length === 3, 'h02a all 3 launched')
    const stopRes = await bounded(h.controller.cancel(m.id), 1_500, 'H02a cancel').catch((e) => ({ ok: false, error: String(e) }))
    const runSettled = await bounded(runP, 1_000, 'H02a run exit').then(() => true, () => false)
    check(!stopRes.ok && h.controller.get(m.id)?.stopState === 'failed' && h.controller.get(m.id)?.pendingExits?.join() === 'gamma', 'H02a: gamma 终止未确认时 stopState=failed 且 pendingExits=[gamma]')
    check(runSettled && !h.controller.running.has(m.id), 'H02a: 即使 gamma 永不返回且终止失败，调度器本身已退出')
    rejectGammaCancel = false
    const retryStop = await bounded(h.controller.cancel(m.id), 1_500, 'H02a retry cancel').catch((e) => ({ ok: false, error: String(e) }))
    check(retryStop.ok && !h.controller.get(m.id)?.stopState, 'H02a: 恢复后重试停止成功收口')
    lateReject.resolve()
    await sleep(20)
  }
  {
    // H02b: 暂停期间等待在途发言，仍受时长定时器约束
    const never = new Promise(() => {})
    const cancelIds = []
    const releaseIds = []
    let h
    h = makeHarness('h02-pause-timer', {
      respond: async (call) => {
        if (call.agentId === 'gamma') return await never
        return opening(`${call.agentId} 已完成`)
      },
      cancelTask: async (taskId) => {
        cancelIds.push(taskId)
        const t = h.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    // 注入 releaseSession 验证 P1-1 选择性严格终止
    h.controller.releaseSession = async (taskId) => { releaseIds.push(taskId); return { ok: true } }
    const m = h.controller.create({ issueId: 'iss_h02b', topic: '暂停受时长定时约束', participants: threeMembers, maxDurationMs: 120 })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.store.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 2, 'h02b 2 done')
    h.controller.pause(m.id)
    const res = await bounded(runP, 1_500, 'H02b duration timeout').catch((e) => ({ ok: false, error: String(e) }))
    const after = h.controller.get(m.id)
    check(res.ok && after?.status === 'waiting_user' && after?.stopReason === 'budget', `H02b: 暂停等永不返回成员时时长定时器到期按 budget 收口（status=${after?.status}, reason=${after?.stopReason}）`)
    check(h.store.turns(m.id).filter((t) => t.phase === 'opening' && t.status === 'done').length === 2, 'H02b: 已完成的 2 份发言保留')
    const gammaTaskId = h.offices.get('gamma', m.id)?.id
    check(cancelIds.length === 1 && cancelIds[0] === gammaTaskId, `H02b: 仅对未返回的 gamma 做严格终止（cancelIds=${JSON.stringify(cancelIds)}）`)
    check(releaseIds.length === 2 && !releaseIds.includes(gammaTaskId), `H02b: 已返回的 alpha/beta 走保活释放 releaseSession（releaseIds=${JSON.stringify(releaseIds)}）`)
  }

  // ========== [H04] P1-2a 结案/等待落盘后发布纪要/镜像/用量抛错不回退成 failed，recover 幂等补发 ==========
  section('[H04] P1-2a 结案后发布纪要/镜像/刷新用量抛错不回退状态，recover 幂等补发')
  {
    const dir = path.join(tmpRoot, 'h04-post-conclude-write')
    fs.mkdirSync(dir, { recursive: true })
    let failMinutesAppend = true
    class FlakyMinutesStore extends MeetingStore {
      appendTurn(turn) {
        if (failMinutesAppend && turn.purpose === 'minutes') {
          throw new Error('EIO: minutes turn append failed')
        }
        return super.appendTurn(turn)
      }
    }
    const store = new FlakyMinutesStore(dir)
    const team = [
      { id: 'alpha', name: 'Alpha', backend: 'claude', role: '工程师' },
      { id: 'beta', name: 'Beta', backend: 'codex', role: '工程师' },
      { id: 'gamma', name: 'Gamma', backend: 'agy', role: '工程师' }
    ]
    const comments = []
    const controller = new MeetingController({
      store,
      getAgents: () => team,
      issueExists: () => true,
      addIssueComment: (_iid, content) => comments.push(content),
      cancelTask: async () => ({ ok: true }),
      offices: {
        get: () => null,
        followUp: async (agentId, content) => {
          const phase = detectPhase(content)
          return {
            ok: true,
            finalText: phase === 'opening' ? opening('同意') : triage({ headline: '一致结案', consensus: [{ text: '通过', covers: [] }] })
          }
        }
      }
    })
    const m = controller.create({ issueId: 'iss_h04', topic: '结案后写纪要抛错', participants: threeMembers })
    const res = await controller.start(m.id)
    const after = controller.get(m.id)
    check(res.ok && after?.status === 'concluded' && after?.stopReason === 'converged', `H04: 发布纪要抛错不得把 concluded 回退成 failed（实际 status=${after?.status}）`)
    check(store.turns(m.id).filter((t) => t.purpose === 'minutes').length === 0, 'H04: 首次纪要确实未落盘')
    // 故障恢复后重启 recover() 应补发缺失纪要且保持幂等
    failMinutesAppend = false
    const store2 = new MeetingStore(dir)
    const comments2 = []
    const controller2 = new MeetingController({
      store: store2,
      getAgents: () => team,
      issueExists: () => true,
      addIssueComment: (_iid, content) => comments2.push(content),
      cancelTask: async () => ({ ok: true }),
      offices: { get: () => null, followUp: async () => ({ ok: true, finalText: opening('ok') }) }
    })
    controller2.recover()
    const minutesTurns1 = store2.turns(m.id).filter((t) => t.purpose === 'minutes' && t.status === 'done')
    check(minutesTurns1.length === 1, `H04: recover() 补发缺失的纪要 turn（数量=${minutesTurns1.length}）`)
    controller2.recover()
    const minutesTurns2 = store2.turns(m.id).filter((t) => t.purpose === 'minutes' && t.status === 'done')
    check(minutesTurns2.length === 1, `H04: 再次 recover() 幂等不产生重复纪要（数量=${minutesTurns2.length}）`)
  }

  // ========== [H05] P1-2b 主持人归纳或定稿已 done 但阶段标记未写入时重启：能解析直接用，解析不了才重跑 ==========
  section('[H05] P1-2b 归纳/定稿正文已 done 但阶段标记未落盘时重启恢复：优先复用、坏 JSON 才重跑')
  {
    // H05a: triage 已 done（合法 JSON）但 triageCompletedRound 未写入 → 恢复后直接复用不重复派发
    const hValidTriage = makeHarness('h05a-reuse-triage', {
      respond: () => opening('should not dispatch')
    })
    const m1 = hValidTriage.controller.create({ issueId: 'iss_h05a', topic: '复用已完成的 triage', participants: threeMembers })
    hValidTriage.store.update(m1.id, { status: 'active', round: 1, stage: 'triage', speechCount: 4 })
    for (const agentId of ['alpha', 'beta', 'gamma']) {
      hValidTriage.store.appendTurn({ id: `op_${agentId}`, meetingId: m1.id, round: 1, phase: 'opening', purpose: 'speech', agentId, officeTaskId: '', status: 'pending' })
      hValidTriage.store.updateTurn(m1.id, `op_${agentId}`, { status: 'done', publicVersion: 1 }, opening('同意'))
    }
    hValidTriage.store.appendTurn({ id: 'tr_done_1', meetingId: m1.id, round: 1, phase: 'triage', purpose: 'speech', agentId: 'alpha', officeTaskId: '', status: 'pending' })
    hValidTriage.store.updateTurn(m1.id, 'tr_done_1', { status: 'done', publicVersion: 2 }, triage({ headline: '崩溃前已完成的归纳', consensus: [{ text: '直接复用结论', covers: [] }] }))
    hValidTriage.controller.recover()
    const r1 = await hValidTriage.controller.resume(m1.id)
    check(r1.ok && r1.meeting?.status === 'concluded' && r1.meeting?.minutes.at(-1)?.headline === '崩溃前已完成的归纳', 'H05a: 已 done 合法 triage 正文在重启后被直接解析复用并结案')
    check(hValidTriage.calls.length === 0, `H05a: 复用已有 triage 零重复派发（calls=${hValidTriage.calls.length}）`)

    // H05b: verdict 已 done（合法 JSON）但 verdictCompletedRound 未写入 → 直接复用零派发
    const hValidVerdict = makeHarness('h05b-reuse-verdict', {
      respond: () => verdict({ headline: 'should not re-run' })
    })
    const m2 = hValidVerdict.controller.create({ issueId: 'iss_h05b', topic: '复用已完成的 verdict', participants: threeMembers })
    hValidVerdict.store.update(m2.id, {
      status: 'active', round: 1, stage: 'verdict', speechCount: 7,
      triageCompletedRound: 1,
      disputes: [{ id: 'D1', question: 'Q', positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], status: 'resolved' }],
      minutes: [{ round: 1, headline: '旧归纳', decisions: [], objections: [], disputes: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
    })
    hValidVerdict.store.appendTurn({ id: 'vd_done_1', meetingId: m2.id, round: 1, phase: 'verdict', purpose: 'speech', agentId: 'alpha', officeTaskId: '', status: 'pending' })
    hValidVerdict.store.updateTurn(m2.id, 'vd_done_1', { status: 'done', publicVersion: 3 }, verdict({ headline: '崩溃前已完成的定稿', consensus: ['定稿复用成功'] }))
    hValidVerdict.controller.recover()
    const r2 = await hValidVerdict.controller.resume(m2.id)
    check(r2.ok && r2.meeting?.status === 'concluded' && r2.meeting?.minutes.at(-1)?.headline === '崩溃前已完成的定稿', 'H05b: 已 done 合法 verdict 正文在重启后直接解析复用并结案')
    check(hValidVerdict.calls.length === 0, `H05b: 复用已有 verdict 零重复派发（calls=${hValidVerdict.calls.length}）`)

    // H05c: triage 已 done 但正文是坏 JSON → 解析不了才重跑
    const hBadTriage = makeHarness('h05c-bad-triage', {
      respond: () => triage({ headline: '重跑归纳成功', consensus: [{ text: '补跑结论', covers: [] }] })
    })
    const m3 = hBadTriage.controller.create({ issueId: 'iss_h05c', topic: '坏 JSON 必须重跑', participants: threeMembers })
    hBadTriage.store.update(m3.id, { status: 'active', round: 1, stage: 'triage', speechCount: 4 })
    for (const agentId of ['alpha', 'beta', 'gamma']) {
      hBadTriage.store.appendTurn({ id: `op3_${agentId}`, meetingId: m3.id, round: 1, phase: 'opening', purpose: 'speech', agentId, officeTaskId: '', status: 'pending' })
      hBadTriage.store.updateTurn(m3.id, `op3_${agentId}`, { status: 'done', publicVersion: 1 }, opening('同意'))
    }
    hBadTriage.store.appendTurn({ id: 'tr_bad_1', meetingId: m3.id, round: 1, phase: 'triage', purpose: 'speech', agentId: 'alpha', officeTaskId: '', status: 'pending' })
    hBadTriage.store.updateTurn(m3.id, 'tr_bad_1', { status: 'done', publicVersion: 2 }, '这段正文没有合法 JSON')
    hBadTriage.controller.recover()
    const r3 = await hBadTriage.controller.resume(m3.id)
    check(r3.ok && r3.meeting?.status === 'concluded' && r3.meeting?.minutes.at(-1)?.headline === '重跑归纳成功' && hBadTriage.calls.length === 1, 'H05c: 已 done 但解析失败的正文不复用，恢复后重跑 1 次成功')
  }

  // ========== [H06] P1-3 主持人不能单方面宣布阻塞意见已解决 ==========
  section('[H06] P1-3 共识覆盖阻塞意见须由提出者确认，分歧缺失提出者由宿主补齐')
  {
    // H06a: 主持人用不相关的话 covers:["B1"] → 非主持人 beta 必须进入 rebuttal 确认；beta 回 hold → 宿主转为 open 分歧
    const hHold = makeHarness('h06a-hold', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['权限边界未收口'] : [])
        if (call.phase === 'triage') {
          return triage({ headline: '强行结案', consensus: [{ text: '不相关的话', covers: ['B1'] }], disputes: [] })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'B1', verdict: 'hold', reason: '这段共识根本没解决权限边界' }])
        return verdict({ headline: '待主席裁定', consensus: [] })
      }
    })
    const mHold = hHold.controller.create({ issueId: 'iss_h06a', topic: '阻止主持人吞掉 B1', participants: threeMembers })
    const rHold = await hHold.controller.start(mHold.id)
    const rebuttalCalls = hHold.calls.filter((c) => c.phase === 'rebuttal')
    const b1Entry = rHold.meeting?.minutes.at(-1)?.blocking?.find((b) => b.id === 'B1')
    const openDispute = rHold.meeting?.disputes?.find((d) => d.status === 'open')
    check(rebuttalCalls.length === 1 && rebuttalCalls[0].agentId === 'beta', `H06a: B1 提出者 beta 被并入 rebuttal 确认（rebuttal=${JSON.stringify(rebuttalCalls.map((c) => c.agentId))}）`)
    check(rHold.meeting?.status === 'waiting_user' && rHold.meeting?.stopReason === 'needs_decision', `H06a: beta 坚持后绝不结案，进入 waiting_user（status=${rHold.meeting?.status}）`)
    check(!!openDispute && openDispute.positions.some((p) => p.agentId === 'beta'), 'H06a: 宿主将未确认的 B1 转为 open 分歧且立场包含提出者 beta')
    check(b1Entry?.confirmation === 'held', `H06a: blocking 记录 confirmation=held（实际 ${b1Entry?.confirmation}）`)

    // H06a2: 漏答 / 解析失败 / 发言失败 均保守转为 open 分歧
    for (const [tag, rebuttalReply] of [
      ['omit', rebuttal([])],
      ['parse-fail', '我不同意，没有 JSON'],
      ['speech-fail', { ok: false, error: 'backend timeout' }]
    ]) {
      const hEdge = makeHarness(`h06a-${tag}`, {
        respond: (call) => {
          if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['阻塞项'] : [])
          if (call.phase === 'triage') return triage({ headline: '宣称已解决', consensus: [{ text: '共识', covers: ['B1'] }], disputes: [] })
          if (call.phase === 'rebuttal') return rebuttalReply
          return verdict({ headline: '定稿', consensus: [] })
        }
      })
      const mEdge = hEdge.controller.create({ issueId: `iss_h06_${tag}`, topic: tag, participants: threeMembers })
      const rEdge = await hEdge.controller.start(mEdge.id)
      const disp = rEdge.meeting?.disputes?.find((d) => d.status === 'open')
      const bEntry = rEdge.meeting?.minutes.at(-1)?.blocking?.find((b) => b.id === 'B1')
      check(rEdge.meeting?.status === 'waiting_user' && !!disp && disp.positions.some((p) => p.agentId === 'beta') && bEntry?.confirmation === 'held', `H06a(${tag}): 保守转为含 beta 的 open 分歧并标 confirmation=held`)
    }

    // H06b: 只有确认项、全部 accept、无分歧、无未回应插话 → 直接结案，不再跑 verdict
    const hAccept = makeHarness('h06b-accept-fastpath', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['需要加幂等键'] : [])
        if (call.phase === 'triage') return triage({ headline: '统一加幂等键', consensus: [{ text: '所有写接口加幂等键', covers: ['B1'] }], disputes: [] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'B1', verdict: 'accept', reason: '已充分覆盖' }])
        return verdict({ headline: 'should not run verdict' })
      }
    })
    const mAccept = hAccept.controller.create({ issueId: 'iss_h06b', topic: '纯确认全接受直接结案', participants: threeMembers })
    const rAccept = await hAccept.controller.start(mAccept.id)
    const b1Accept = rAccept.meeting?.minutes.at(-1)?.blocking?.find((b) => b.id === 'B1')
    check(rAccept.ok && rAccept.meeting?.status === 'concluded' && rAccept.meeting?.stopReason === 'converged', 'H06b: 纯确认项全部 accept 后直接结案')
    check(!hAccept.calls.some((c) => c.phase === 'verdict') && hAccept.calls.length === 5, `H06b: 不再跑 verdict（总发言 ${hAccept.calls.length}=3+1+1）`)
    check(b1Accept?.confirmation === 'accepted' && b1Accept?.coveredBy === 'consensus', `H06b: blocking 记录 confirmation=accepted`)

    // H06c: 提出者就是主持人本人 → confirmation='self'，不再单独询问，仍是 4 次发言直接结案
    const hSelf = makeHarness('h06c-host-self', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'alpha' ? ['需要补审计日志'] : [])
        return triage({ headline: '补审计日志', consensus: [{ text: '写接口落审计日志', covers: ['B1'] }], disputes: [] })
      }
    })
    const mSelf = hSelf.controller.create({ issueId: 'iss_h06c', topic: '主持人自提阻塞自确认', participants: threeMembers })
    const rSelf = await hSelf.controller.start(mSelf.id)
    const b1Self = rSelf.meeting?.minutes.at(-1)?.blocking?.find((b) => b.id === 'B1')
    check(rSelf.ok && rSelf.meeting?.status === 'concluded' && hSelf.calls.length === 4, `H06c: 主持人本人提出的阻塞项无需单独确认，仍为 4 次发言直接结案（实际 ${hSelf.calls.length}）`)
    check(b1Self?.confirmation === 'self', `H06c: blocking 记录 confirmation=self（实际 ${b1Self?.confirmation}）`)

    // H06d: 同一成员既有分歧 D1 又有确认项 B1 → 同批并行、每人仍只发言一次，单批上限仍 2N+2
    const hCombined = makeHarness('h06d-combined-rebuttal', {
      respond: (call) => {
        if (call.phase === 'opening') {
          if (call.agentId === 'beta') return opening('看法', ['需要幂等键', '缓存策略待定'])
          return opening('看法')
        }
        if (call.phase === 'triage') {
          return triage({
            headline: '一项共识待确认 + 一项分歧',
            consensus: [{ text: '写接口全加幂等键', covers: ['B1'] }],
            disputes: [{ question: '缓存策略', covers: ['B2'], positions: [{ agentId: 'alpha', stance: '用 Redis' }, { agentId: 'beta', stance: '用内存' }], recommendation: '先内存后 Redis' }]
          })
        }
        if (call.phase === 'rebuttal') {
          return call.agentId === 'beta'
            ? rebuttal([{ id: 'B1', verdict: 'accept', reason: '幂等键已涵盖' }, { id: 'D1', verdict: 'accept', reason: '接受建议' }])
            : rebuttal([{ id: 'D1', verdict: 'accept', reason: '同意' }])
        }
        return verdict({ headline: '统一收口', consensus: ['加幂等键', '先内存后 Redis'] })
      }
    })
    const mCombined = hCombined.controller.create({ issueId: 'iss_h06d', topic: '分歧与确认合并同批', participants: threeMembers })
    const rCombined = await hCombined.controller.start(mCombined.id)
    const betaRebuttals = hCombined.calls.filter((c) => c.phase === 'rebuttal' && c.agentId === 'beta')
    const b1Combined = rCombined.meeting?.minutes.at(-1)?.blocking?.find((b) => b.id === 'B1')
    check(rCombined.ok && rCombined.meeting?.status === 'concluded', 'H06d: 分歧与确认合并同批后全部 accept 并结案')
    check(betaRebuttals.length === 1 && betaRebuttals[0].content.includes('需要你亲自确认') && betaRebuttals[0].content.includes('B1') && betaRebuttals[0].content.includes('D1'), 'H06d: beta 仅发言 1 次且同时收到待确认 B1 与分歧 D1')
    check(b1Combined?.confirmation === 'accepted' && (rCombined.meeting?.speechCount ?? 99) <= 8 && rCombined.meeting?.maxSpeeches === 8, 'H06d: B1 标 confirmation=accepted 且单批上限保持 2N+2=8')

    // H06e: 被分歧覆盖的阻塞意见，若该分歧的 positions 里没有提出者，由宿主补上
    const hMissingPos = makeHarness('h06e-missing-proposer', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'gamma' ? ['迁移需双写验证'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '迁移分歧',
            consensus: [],
            // 故意只写 alpha 与 beta，漏掉提出者 gamma
            disputes: [{ question: '是否双写', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '直切' }, { agentId: 'beta', stance: '灰度' }], recommendation: '灰度' }]
          })
        }
        if (call.phase === 'rebuttal') {
          return rebuttal([{ id: 'D1', verdict: call.agentId === 'gamma' ? 'hold' : 'accept', reason: call.agentId === 'gamma' ? '必须双写' : '接受' }])
        }
        return verdict({ headline: '待裁定', consensus: [] })
      }
    })
    const mMissingPos = hMissingPos.controller.create({ issueId: 'iss_h06e', topic: '补齐分歧提出者立场', participants: threeMembers })
    const rMissingPos = await hMissingPos.controller.start(mMissingPos.id)
    const d1Pos = rMissingPos.meeting?.disputes?.[0]?.positions ?? []
    check(d1Pos.some((p) => p.agentId === 'gamma'), 'H06e: 分歧覆盖 B1 但 positions 漏掉 gamma 时，宿主自动补上 gamma 立场')
    check(hMissingPos.calls.some((c) => c.phase === 'rebuttal' && c.agentId === 'gamma') && rMissingPos.meeting?.status === 'waiting_user', 'H06e: 补上的 gamma 参与了 rebuttal 并能坚持阻止结案')
  }

  // ========== [H07] P1-4a 旧会议升级后 opening 中途散会不采用旧纪要；v2 round+1 定稿途中散会仍采用上轮 v2 纪要 ==========
  section('[H07] P1-4a v2StartRound 隔离升级前旧纪要，保留 v2 跨轮纪要')
  {
    // H07a: 旧 v1 会议带 round=1 旧纪要升级为 v2 (v2StartRound=2)，在 round 2 opening 中途散会
    const openGate = defer()
    let alphaDone = false
    let hLegacy
    hLegacy = makeHarness('h07a-legacy-adopt', {
      respond: async (call) => {
        if (call.agentId === 'alpha') { alphaDone = true; return opening('Alpha v2 新意见') }
        await openGate.promise
        return opening('late')
      },
      cancelTask: async (taskId) => {
        const t = hLegacy.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        openGate.resolve()
        return { ok: true }
      }
    })
    const legacy = hLegacy.store.create({
      issueId: 'iss_h07a', topic: '旧会议升级后中途散会',
      participants: [{ agentId: 'alpha', role: 'reporter' }, { agentId: 'beta', role: 'critic' }, { agentId: 'gamma', role: 'designer' }]
    })
    hLegacy.store.update(legacy.id, {
      status: 'waiting_user',
      round: 1,
      minutes: [{ round: 1, summary: '升级前的旧 v1 纪要', headline: '升级前的旧 v1 纪要', decisions: ['旧 v1 决定'], objections: [], actionItems: [], openQuestions: [], provenance: 'consensus:advisory' }]
    })
    const runP = hLegacy.controller.resume(legacy.id)
    await waitFor(() => alphaDone && hLegacy.store.turns(legacy.id).some((t) => t.round === 2 && t.agentId === 'alpha' && t.status === 'done'), 'h07a alpha v2 opening done')
    const adopted = await hLegacy.controller.adopt(legacy.id)
    await runP
    const finalMin = adopted.meeting?.minutes.at(-1)
    check(adopted.ok && adopted.meeting?.status === 'concluded', 'H07a: 升级后 opening 中途 adopt 成功结案')
    check(finalMin?.headline === '主席提前散会，尚未归纳' && finalMin?.decisions.length === 0, `H07a: 不得采用升级前的旧 v1 纪要（实际 headline=${finalMin?.headline}, decisions=${JSON.stringify(finalMin?.decisions)}）`)

    // H07b: v2 会议在 round+1 定稿途中散会，仍采用上一轮 v2 纪要
    const v2VerdictGate = defer()
    let inRound2Verdict = false
    let hV2
    hV2 = makeHarness('h07b-v2-round2-adopt', {
      respond: async (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['待决项'] : [])
        if (call.phase === 'triage') {
          return triage({ headline: '第一轮 v2 结论', consensus: [{ text: 'v2 核心决定', covers: [] }], disputes: [{ question: 'Q', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }] }] })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '待定' }])
        if (call.round === 1) return verdict({ headline: '第一轮 v2 定稿结论', consensus: ['v2 核心决定'] })
        inRound2Verdict = true
        await v2VerdictGate.promise
        return verdict({ headline: 'late round 2' })
      },
      cancelTask: async (taskId) => {
        const t = hV2.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        v2VerdictGate.resolve()
        return { ok: true }
      }
    })
    const mV2 = hV2.controller.create({ issueId: 'iss_h07b', topic: 'v2 跨轮散会保留上轮纪要', participants: threeMembers })
    await hV2.controller.start(mV2.id)
    hV2.controller.interject(mV2.id, '补充问题触发 round+1 定稿')
    const resumeP = hV2.controller.resume(mV2.id)
    await waitFor(() => inRound2Verdict, 'h07b entered round 2 verdict')
    const adopted2 = await hV2.controller.adopt(mV2.id)
    await resumeP
    const finalMin2 = adopted2.meeting?.minutes.at(-1)
    check(adopted2.ok && finalMin2?.headline === '第一轮 v2 定稿结论' && finalMin2?.decisions.includes('v2 核心决定'), `H07b: v2 会议在 round+1 定稿途中散会仍采用上一轮 v2 纪要（实际 headline=${finalMin2?.headline}）`)
  }

  // ========== [H08] P1-4b 执行代次统一校验：继续前收口与旧 pendingExits 不能覆盖新停止账 ==========
  section('[H08] P1-4b 旧收口回调与 pendingExits 写入不覆盖新代次停止账')
  {
    const staleGate = defer()
    const newStopGate = defer()
    let cancelCount = 0
    let h
    h = makeHarness('h08-epoch-guard', {
      cancelTask: async (taskId) => {
        cancelCount++
        if (cancelCount === 1) {
          // 模拟 resume 的旧 settleStop 卡在这里，等新 cancel 先启动并接管后才慢悠悠返回失败
          await staleGate.promise
          return { ok: false, error: 'stale settle failure' }
        }
        await newStopGate.promise
        const t = h.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const m = h.controller.create({ issueId: 'iss_h08', topic: '代次隔离停止账', participants: threeMembers })
    // 预置一个成员任务和 failed stopState
    const mt = { id: 'mt_h08_alpha', meetingId: m.id, meetingTaskRole: 'member', agentId: 'alpha', officeAgentId: 'alpha', status: 'done', sessionId: 's1' }
    h.memberTasks.set(`${m.id}:alpha`, mt)
    h.store.update(m.id, { status: 'waiting_user', stopState: 'failed', blockedReason: '上次失败', executionEpoch: 2 })
    const resumeP = h.controller.resume(m.id)
    await waitFor(() => cancelCount === 1, 'h08 resume entered pre-continue settle')
    const cancelP = h.controller.cancel(m.id)
    await waitFor(() => cancelCount >= 2, 'h08 new cancel started')
    // 放行旧 resume settle（返回失败），不得把新 cancel 的 stopState/pendingExits 写坏
    staleGate.resolve()
    const resumeRes = await resumeP
    check(!resumeRes.ok, 'H08: 被新 cancel 抢占后旧 resume 让位')
    check(h.controller.get(m.id)?.stopState === 'stopping', `H08: 旧 settleStop 失败不得把新 cancel 的 stopping 覆写成 failed（实际 ${h.controller.get(m.id)?.stopState}）`)
    newStopGate.resolve()
    const cancelRes = await cancelP
    check(cancelRes.ok && h.controller.get(m.id)?.status === 'cancelled' && !h.controller.get(m.id)?.stopState && !h.controller.get(m.id)?.pendingExits, 'H08: 新代次 cancel 干净收口，停止账未被旧回调污染')
  }

  // ========== [T1] 任务3：waiting_user + stopState='failed' + stopIntent='adopt' → resume 自动收口的边界 ==========
  section('[T1] 散会收口失败（stopIntent=adopt）后 resume：自动收口清残留 + 准入闸释放 + 重启不误散会')
  {
    // T1a: resume 经 settleStop 收口成功后命中「没有新的补充」提前返回——stopIntent 必须被清、准入闸必须释放
    let stopFailsA = true
    let hA
    hA = makeHarness('t1a-adopt-failed-resume', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [{ text: '共识A', covers: [] }], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }], recommendation: '采纳甲' }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定结论', consensus: ['共识A'], actionItems: [{ title: '跟进灰度', owner: 'alpha', acceptance: ['灰度完成'] }] })
      },
      cancelTask: async (taskId) => {
        if (stopFailsA) return { ok: false, error: '残留进程未退出' }
        const t = hA.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const mA = hA.controller.create({ issueId: 'iss_t1a', topic: '散会失败后继续边界', participants: threeMembers })
    await hA.controller.start(mA.id)
    const badAdopt = await hA.controller.adopt(mA.id)
    check(!badAdopt.ok && hA.controller.get(mA.id)?.status === 'waiting_user'
      && hA.controller.get(mA.id)?.stopState === 'failed' && hA.controller.get(mA.id)?.stopIntent === 'adopt'
      && (hA.controller.get(mA.id)?.pendingExits?.length ?? 0) === 3,
      'T1a: 散会收口失败后停在 waiting_user + stopState=failed + stopIntent=adopt + pendingExits=[3]')
    stopFailsA = false
    const resumed = await hA.controller.resume(mA.id)
    check(resumed.ok === false && resumed.error === '没有新的补充，请直接裁定分歧或按现在的结论散会',
      'T1a: resume 先自动收口成功，随后命中「没有新的补充」提前返回')
    const afterA = hA.controller.get(mA.id)
    check(afterA?.status === 'waiting_user', 'T1a: 会议保持 waiting_user')
    check(afterA?.stopState === undefined, `T1a: 收口后 stopState 已清（实际 ${afterA?.stopState}）`)
    check(afterA?.stopIntent === undefined, `T1a: 收口后 stopIntent 残留已清（实际 ${afterA?.stopIntent}）`)
    check(afterA?.pendingExits === undefined, `T1a: 收口后 pendingExits 已清（实际 ${JSON.stringify(afterA?.pendingExits)}）`)
    const interjected = hA.controller.interject(mA.id, '收口后的插话探测')
    check(interjected.ok === true, `T1a: interject 不再被「会议正在停止、采纳或删除」拦死（实际 ${interjected.error ?? 'ok'}）`)
    const ruled = hA.controller.rule(mA.id, 'D1', { choice: 'recommendation' })
    check(ruled.ok === true && ruled.meeting?.status === 'concluded' && ruled.meeting?.stopReason === 'user_ruling',
      `T1a: rule 不再被「请先完成会议停止、采纳或删除」拦死并正常结案（实际 ${ruled.error ?? ruled.meeting?.status}）`)

    // T1b: 同款残留若未清除，重启 recover() 会看到 stopIntent='adopt' 误触发自动散会——修复后必须保持 waiting_user
    let stopFailsB = true
    let hB
    hB = makeHarness('t1b-adopt-failed-recover', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [{ text: '共识A', covers: [] }], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }], recommendation: '采纳甲' }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定结论', consensus: ['共识A'] })
      },
      cancelTask: async (taskId) => {
        if (stopFailsB) return { ok: false, error: '残留进程未退出' }
        const t = hB.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const mB = hB.controller.create({ issueId: 'iss_t1b', topic: '残留 stopIntent 重启不误散会', participants: threeMembers })
    await hB.controller.start(mB.id)
    await hB.controller.adopt(mB.id)
    stopFailsB = false
    const resumedB = await hB.controller.resume(mB.id)
    check(resumedB.ok === false, 'T1b: resume 同样命中提前返回')
    hB.controller.recover()
    await waitFor(() => {
      const s = hB.controller.get(mB.id)
      return s.status === 'concluded' || (s.stopIntent === undefined && s.stopState === undefined)
    }, 'T1b recover settle', 2_000)
    const afterB = hB.controller.get(mB.id)
    check(afterB?.status === 'waiting_user' && afterB?.stopReason !== 'user_ruling',
      `T1b: 重启 recover 不再把残留 stopIntent=adopt 误触发自动散会（实际 status=${afterB?.status}, stopReason=${afterB?.stopReason}）`)
    check(afterB?.stopIntent === undefined, `T1b: recover 后 stopIntent 无残留（实际 ${afterB?.stopIntent}）`)
  }

  // ========== [T2] 任务3：waiting_user + stopState='failed' + stopIntent=undefined（自然清理失败） ==========
  section('[T2] 自然清理失败（stopIntent 未设）后：resume 收口可继续并结案 + cancel 收口为 cancelled')
  {
    // T2a: resume 自动收口 → 提前返回 → 插话 → 继续补定稿 → 裁定结案
    let stopFailsC = true
    let hC
    hC = makeHarness('t2a-natural-failed-resume', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [{ text: '共识A', covers: [] }], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }], recommendation: '采纳甲' }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        const chairIds = chairIdsInPrompt(call.content)
        return verdict({ headline: '待裁定结论', consensus: ['共识A'], chairResponses: chairIds.map((turnId) => ({ turnId, verdict: 'adopted', reason: '已收悉' })) })
      },
      cancelTask: async (taskId) => {
        if (stopFailsC) return { ok: false, error: '残留进程未退出' }
        const t = hC.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const mC = hC.controller.create({ issueId: 'iss_t2a', topic: '自然清理失败后继续', participants: threeMembers })
    const startRes = await hC.controller.start(mC.id)
    check(startRes.ok === false && hC.controller.get(mC.id)?.status === 'waiting_user'
      && hC.controller.get(mC.id)?.stopState === 'failed' && hC.controller.get(mC.id)?.stopIntent === undefined,
      'T2a: 自然 waiting_user 清理失败 → waiting_user + stopState=failed 且 stopIntent 未设')
    stopFailsC = false
    const firstResume = await hC.controller.resume(mC.id)
    check(firstResume.ok === false && firstResume.error === '没有新的补充，请直接裁定分歧或按现在的结论散会',
      'T2a: resume 自动收口成功后命中提前返回')
    check(hC.controller.get(mC.id)?.stopState === undefined && hC.controller.get(mC.id)?.stopIntent === undefined,
      'T2a: 收口后 stopState/stopIntent 均无残留')
    check(hC.controller.interject(mC.id, '继续前插话：补充约束').ok === true, 'T2a: 收口后 interject 可用')
    const secondResume = await hC.controller.resume(mC.id)
    check(secondResume.ok === true && secondResume.meeting?.status === 'waiting_user', 'T2a: 收口后继续会议并完成补定稿')
    const chairTurnId = hC.store.turns(mC.id).find((t) => t.purpose === 'chair')?.id
    const answeredC = secondResume.meeting?.minutes.at(-1)?.chairResponses?.some((r) => r.turnId === chairTurnId && r.verdict === 'adopted')
    check(answeredC === true, 'T2a: 补定稿回应了插话')
    const ruledC = hC.controller.rule(mC.id, 'D1', { choice: 'recommendation' })
    check(ruledC.ok === true && ruledC.meeting?.status === 'concluded', 'T2a: 裁定后正常结案')

    // T2b: 同款失败状态直接 cancel → 自动收口为 cancelled，行动项审批被拒
    let stopFailsD = true
    let hD
    hD = makeHarness('t2b-natural-failed-cancel', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }] }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定结论', consensus: [], actionItems: [{ title: '跟进灰度', owner: 'alpha', acceptance: ['灰度完成'] }] })
      },
      cancelTask: async (taskId) => {
        if (stopFailsD) return { ok: false, error: '残留进程未退出' }
        const t = hD.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const mD = hD.controller.create({ issueId: 'iss_t2b', topic: '自然清理失败后停止', participants: threeMembers })
    await hD.controller.start(mD.id)
    check(hD.controller.get(mD.id)?.stopState === 'failed' && hD.controller.get(mD.id)?.stopIntent === undefined,
      'T2b: 前置状态 waiting_user + stopState=failed + stopIntent 未设')
    stopFailsD = false
    const cancelled = await hD.controller.cancel(mD.id)
    const afterD = hD.controller.get(mD.id)
    check(cancelled.ok === true && afterD?.status === 'cancelled' && afterD?.stopState === undefined
      && afterD?.stopIntent === undefined && afterD?.pendingExits === undefined,
      'T2b: cancel 自动收口为 cancelled 且 stopState/stopIntent/pendingExits 全清')
    const approveD = hD.controller.approveAction(mD.id, 0, 'approved')
    check(approveD.ok === false, `T2b: 已取消会议拒绝行动项审批（实际 ${approveD.error ?? '意外通过'}）`)
  }

  // ========== [T3] 任务3：waiting_user + stopState='failed'（stopIntent=adopt）→ adopt 重试收口结案 ==========
  section('[T3] 散会收口失败后重试 adopt：自动收口并结案 concluded，行动项仍可审批')
  {
    let stopFails = true
    let h
    h = makeHarness('t3-adopt-retry', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('看法', call.agentId === 'beta' ? ['分歧点'] : [])
        if (call.phase === 'triage') return triage({ headline: '已有归纳结论', consensus: [{ text: '共识A', covers: [] }], disputes: [{ question: 'Q1', covers: ['B1'], positions: [{ agentId: 'alpha', stance: '甲' }, { agentId: 'beta', stance: '乙' }], recommendation: '采纳甲' }] })
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'hold', reason: '坚持' }])
        return verdict({ headline: '待裁定结论', consensus: ['共识A'], actionItems: [{ title: '落实结论', owner: 'beta', acceptance: ['验收通过'] }] })
      },
      cancelTask: async (taskId) => {
        if (stopFails) return { ok: false, error: '残留进程未退出' }
        const t = h.taskStore.get(taskId)
        if (t) t.status = 'cancelled'
        return { ok: true }
      }
    })
    const m = h.controller.create({ issueId: 'iss_t3', topic: '散会重试结案', participants: threeMembers })
    await h.controller.start(m.id)
    const badAdopt = await h.controller.adopt(m.id)
    check(!badAdopt.ok && h.controller.get(m.id)?.stopState === 'failed' && h.controller.get(m.id)?.stopIntent === 'adopt',
      'T3: 前置状态散会收口失败（stopIntent=adopt）')
    stopFails = false
    const adopted = await h.controller.adopt(m.id)
    const after = h.controller.get(m.id)
    check(adopted.ok === true && after?.status === 'concluded' && after?.stopReason === 'user_ruling',
      `T3: adopt 自动收口并结案 concluded（实际 ${adopted.error ?? after?.status}）`)
    check(after?.stopState === undefined && after?.stopIntent === undefined && after?.pendingExits === undefined,
      `T3: stopState/stopIntent/pendingExits 全清（实际 ${after?.stopState}/${after?.stopIntent}/${JSON.stringify(after?.pendingExits)}）`)
    const approve = h.controller.approveAction(m.id, 0, 'approved')
    check(approve.ok === true && approve.meeting?.minutes.at(-1)?.actionItems?.[0]?.approval === 'approved',
      `T3: 结案后行动项仍可正常 approveAction（实际 ${approve.error ?? 'ok'}）`)
  }

  // ========== [T5] 任务3：cancelled + stopState='failed'（stopIntent=cancel）→ cancel 重试 / resume、adopt 被拒 ==========
  section('[T5] 停止收口失败翻 cancelled 后：cancel 重试成功清账，resume/adopt 被拒')
  {
    const runGates = { alpha: defer(), beta: defer(), gamma: defer() }
    let stopFails = true
    let h
    h = makeHarness('t5-cancelled-failed', {
      respond: async (call) => {
        await runGates[call.agentId].promise
        return opening('late')
      },
      cancelTask: async (taskId) => {
        if (stopFails) return { ok: false, error: '残留进程未退出' }
        const t = h.taskStore.get(taskId)
        if (t) {
          t.status = 'cancelled'
          runGates[t.agentId]?.resolve()
        }
        return { ok: true }
      }
    })
    const m = h.controller.create({ issueId: 'iss_t5', topic: '取消失败后重试', participants: threeMembers })
    const runP = h.controller.start(m.id)
    await waitFor(() => h.calls.length === 3, 'T5 all 3 in flight')
    const firstCancel = await h.controller.cancel(m.id)
    check(firstCancel.ok === false && h.controller.get(m.id)?.status === 'cancelled'
      && h.controller.get(m.id)?.stopState === 'failed' && h.controller.get(m.id)?.stopIntent === 'cancel'
      && (h.controller.get(m.id)?.pendingExits?.length ?? 0) === 3,
      'T5: 停止失败 → cancelled + stopState=failed + stopIntent=cancel + pendingExits=[3]')
    stopFails = false
    const retryCancel = await h.controller.cancel(m.id)
    await runP
    const after = h.controller.get(m.id)
    check(retryCancel.ok === true && after?.status === 'cancelled' && after?.stopState === undefined
      && after?.stopIntent === undefined && after?.pendingExits === undefined,
      'T5: cancel 重试停止成功并清空 stopState/stopIntent/pendingExits')
    const resumeRes = await h.controller.resume(m.id)
    check(resumeRes.ok === false, `T5: cancelled 状态 resume 被拒（实际 ${resumeRes.error ?? '意外通过'}）`)
    const adoptRes = await h.controller.adopt(m.id)
    check(adoptRes.ok === false, `T5: cancelled 状态 adopt 被拒（实际 ${adoptRes.error ?? '意外通过'}）`)
  }

  // ========== [F1] 真实试开问题 #1：needsChair 分歧与宿主兜底 + 裁定后更新 headline ==========
  section('[F1] needsChair 分歧、宿主推给用户兜底、跳过 rebuttal/verdict 与裁定更新 headline')
  {
    // F1a: 纯函数正反例测试
    const deferFn = proto.recommendationDefersToChair
    check(typeof deferFn === 'function', 'F1a: 导出纯函数 recommendationDefersToChair')
    const positiveCases = [
      '主席先定是否接受实验性 API：不接受则选文件锁；接受则核实版本再选 SQLite',
      '主席只需决定是否接受此打包',
      '由主席决定最终采用哪种存储引擎',
      '请用户拍板是否引入 SQLite',
      '主席先定并发边界，再推进实现',
      '建议交由用户决定是否承担实验性 API 风险',
      '待主席拍板后再落地方案',
      '取决于主席是否接受实验性 API',
      '先请主席确认是否需要支持多进程写入'
    ]
    const negativeCases = [
      '按主席已要求的格式输出 JSON 报告',
      '主席已要求的格式必须严格保留',
      '采用文件锁，满足主席要求的可维护性目标',
      '沿用主席此前定下的规范，直接落地文件锁',
      '选文件锁：零外部依赖，对用户无感知',
      '默认开启缓存，并在界面提醒用户刷新',
      '允许用户在设置页切换主题',
      '采用主席裁定的方案，推进首期交付',
      '先用文件锁，后续如需高并发再评估 SQLite',
      '上线后看用户反馈再决定是否扩充字段'
    ]
    for (const sample of positiveCases) {
      check(typeof deferFn === 'function' && deferFn(sample) === true, `F1a 正例命中：${sample.slice(0, 36)}`)
    }
    for (const sample of negativeCases) {
      check(typeof deferFn === 'function' && deferFn(sample) === false, `F1a 反例不误判：${sample.slice(0, 36)}`)
    }

    // F1b: 真实试开原文本复现——主持人未标 needsChair，但建议把决定推给主席；若进入 rebuttal 三方全 accept 也不得关闭
    const realHeadline = '文件锁还是 SQLite 待主席拍板'
    const realRec = '主席先定是否接受实验性 API：不接受则选文件锁；接受则核实版本再选 SQLite'
    const hReal = makeHarness('f1b-real-needs-chair', {
      respond: (call) => {
        if (call.phase === 'opening') {
          if (call.agentId === 'alpha') return opening('优先文件锁，稳定零风险', ['未定下文件锁还是 SQLite'])
          if (call.agentId === 'beta') return opening('优先 node:sqlite，结构化查询方便')
          return opening('取决于是否接受实验性 API')
        }
        if (call.phase === 'triage') {
          return triage({
            headline: realHeadline,
            consensus: [{ text: '保留现有落盘目录结构', covers: [] }],
            disputes: [{
              question: '定下文件锁还是 SQLite',
              covers: ['B1'],
              positions: [
                { agentId: 'alpha', stance: '文件锁', evidence: '零外部依赖、无实验性风险' },
                { agentId: 'beta', stance: 'SQLite', evidence: '查询和事务能力更强' },
                { agentId: 'gamma', stance: '视实验性 API 接受度定' }
              ],
              recommendation: realRec,
              consequence: '不定下来无法开始存储层改造'
            }]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'accept', reason: '同意主席先定' }])
        return verdict({ headline: realHeadline, consensus: [] })
      }
    })
    const mReal = hReal.controller.create({
      issueId: 'iss_f1b',
      topic: '存储方案选型',
      brief: '请定下来用文件锁还是 SQLite。',
      participants: threeMembers
    })
    const rReal = await hReal.controller.start(mReal.id)
    const d1Real = rReal.meeting?.disputes?.[0]
    check(rReal.ok && rReal.meeting?.status === 'waiting_user' && rReal.meeting?.stopReason === 'needs_decision',
      `F1b: 真实文本未标 needsChair 仍由宿主兜底停在 waiting_user / needs_decision（实际 ${rReal.meeting?.status}/${rReal.meeting?.stopReason}）`)
    check(d1Real?.needsChair === true && d1Real?.status === 'open', 'F1b: 宿主自动补标 needsChair=true 且分歧保持 open')
    check(hReal.calls.length === 4 && !hReal.calls.some((c) => c.phase === 'rebuttal' || c.phase === 'verdict'),
      `F1b: 只剩 needsChair 分歧时跳过 rebuttal 与 verdict（总发言 ${hReal.calls.length}）`)
    // 验证即使直接用全员 accept 调用 reconcileRebuttalResponses 也绝不能关闭 needsChair 分歧
    const afterAllAccept = proto.reconcileRebuttalResponses([d1Real], new Map([
      ['alpha', { parsed: { responses: [{ id: 'D1', verdict: 'accept', reason: '同意' }] } }],
      ['beta', { parsed: { responses: [{ id: 'D1', verdict: 'accept', reason: '同意' }] } }],
      ['gamma', { parsed: { responses: [{ id: 'D1', verdict: 'accept', reason: '同意' }] } }]
    ]))
    check(afterAllAccept[0]?.status === 'open', 'F1b: 各方 accept 也不能关闭 needsChair 分歧')
    // 无新插话时点继续应被拒绝；插话后点继续只跑 1 次 verdict
    const emptyResume = await hReal.controller.resume(mReal.id)
    check(emptyResume.ok === false, 'F1b: 仅剩 needsChair 分歧且无新插话时拒绝无意义 resume')
    // 主席裁定后结案，headline 改为裁定内容，原 headline 移到 summary
    const ruledReal = hReal.controller.rule(mReal.id, 'D1', { choice: 'custom', text: '选用文件锁，不引入实验性 SQLite API' })
    const finalMinReal = ruledReal.meeting?.minutes.at(-1)
    check(ruledReal.ok && ruledReal.meeting?.status === 'concluded' && ruledReal.meeting?.stopReason === 'user_ruling', 'F1b: 裁定后结案为 user_ruling')
    check(finalMinReal?.headline === '选用文件锁，不引入实验性 SQLite API' && !finalMinReal?.headline?.includes('待主席拍板'),
      `F1b: 单条裁定后 headline 更新为裁定文字，不再残留「待主席拍板」（实际 ${finalMinReal?.headline}）`)
    check(finalMinReal?.summary === realHeadline, `F1b: 原 headline 移到 summary（实际 ${finalMinReal?.summary}）`)

    // F1c: 显式 needsChair=true + 另一条普通分歧并存 → 仅普通分歧进 rebuttal，解决后仍停在 waiting_user 等裁定 needsChair，多条裁定 headline 写「已裁定 N 项」
    const hMixed = makeHarness('f1c-mixed-needs-chair', {
      respond: (call) => {
        if (call.phase === 'opening') return opening('立场', call.agentId === 'beta' ? ['打包风险接受度', '缓存策略分歧'] : [])
        if (call.phase === 'triage') {
          return triage({
            headline: '两项方案待确认',
            consensus: [],
            disputes: [
              {
                question: '是否接受此打包体积增加',
                covers: ['B1'],
                positions: [{ agentId: 'alpha', stance: '接受增加 5MB' }, { agentId: 'beta', stance: '保持精简' }],
                recommendation: '建议接受增加 5MB 以换取内置运行能力',
                needsChair: true
              },
              {
                question: '缓存淘汰策略',
                covers: ['B2'],
                positions: [{ agentId: 'alpha', stance: 'LRU' }, { agentId: 'beta', stance: 'FIFO' }],
                recommendation: '采用 LRU，命中率更高'
              }
            ]
          })
        }
        if (call.phase === 'rebuttal') return rebuttal([{ id: 'D2', verdict: 'hold', reason: '坚持 FIFO' }])
        return verdict({ headline: '仍有两项待主席拍板', consensus: [] })
      }
    })
    const mMixed = hMixed.controller.create({ issueId: 'iss_f1c', topic: '混合分歧与多条裁定', participants: threeMembers })
    const rMixed = await hMixed.controller.start(mMixed.id)
    const rebCallsMixed = hMixed.calls.filter((c) => c.phase === 'rebuttal')
    check(rebCallsMixed.length === 2 && rebCallsMixed.every((c) => !c.content.includes('- D1：') && c.content.includes('- D2：')),
      'F1c: needsChair 分歧 D1 不进入 rebuttal，仅普通分歧 D2 进入 rebuttal')
    check(rMixed.meeting?.status === 'waiting_user' && rMixed.meeting?.disputes?.[0]?.needsChair === true && rMixed.meeting?.disputes?.[0]?.status === 'open',
      'F1c: D1 保持 open 且 needsChair=true')
    const rRule1 = hMixed.controller.rule(mMixed.id, 'D1', { choice: 'recommendation' })
    check(rRule1.ok && rRule1.meeting?.status === 'waiting_user', 'F1c: 裁定第一条后仍停在 waiting_user')
    const rRule2 = hMixed.controller.rule(mMixed.id, 'D2', { choice: 'custom', text: '缓存统一采用 LRU' })
    const minMixed = rRule2.meeting?.minutes.at(-1)
    check(rRule2.ok && rRule2.meeting?.status === 'concluded', 'F1c: 裁定最后一条后自动结案')
    check(minMixed?.headline?.startsWith('已裁定 2 项') && minMixed.headline.includes('内置运行能力') && minMixed.headline.includes('缓存统一采用 LRU'),
      `F1c: 多条裁定后 headline 写「已裁定 2 项」并列要点（实际 ${minMixed?.headline}）`)
    check(minMixed?.summary === '仍有两项待主席拍板', `F1c: 多条裁定原 headline 移到 summary（实际 ${minMixed?.summary}）`)
  }

  // ========== [F2] 真实试开问题 #2：verdict 小建议非空替换、空数组回退 ==========
  section('[F2] verdict 小建议以主持人合并为准（非空替换 triage、空数组回退 triage）')
  {
    const runVerdictSug = async (name, verdictSuggestions) => {
      const h = makeHarness(name, {
        respond: (call) => {
          if (call.phase === 'opening') return opening('立场', call.agentId === 'beta' ? ['分歧'] : [], ['opening旧建议1', 'opening旧建议2'])
          if (call.phase === 'triage') {
            return triage({
              headline: '有分歧',
              consensus: [],
              disputes: [{ question: '选型', covers: ['B1'], positions: [{ agentId: 'alpha', stance: 'A' }, { agentId: 'beta', stance: 'B' }], recommendation: '选 A' }],
              suggestions: ['triage合并建议A', 'triage合并建议B']
            })
          }
          if (call.phase === 'rebuttal') return rebuttal([{ id: 'D1', verdict: 'accept', reason: '同意' }])
          return verdict({ headline: '最终定案', consensus: ['选 A'], suggestions: verdictSuggestions })
        }
      })
      const m = h.controller.create({ issueId: `iss_${name}`, topic: name, participants: threeMembers })
      return h.controller.start(m.id)
    }
    const rReplace = await runVerdictSug('f2-verdict-replace', ['verdict精简最终建议'])
    const sugReplace = rReplace.meeting?.minutes.at(-1)?.suggestions ?? []
    check(sugReplace.length === 1 && sugReplace[0] === 'verdict精简最终建议',
      `F2a: verdict 非空小建议替换 triage（实际 ${JSON.stringify(sugReplace)}）`)
    const rFallback = await runVerdictSug('f2-verdict-fallback', [])
    const sugFallback = rFallback.meeting?.minutes.at(-1)?.suggestions ?? []
    check(sugFallback.length === 2 && sugFallback.includes('triage合并建议A') && sugFallback.includes('triage合并建议B'),
      `F2b: verdict 给空数组时回退保留 triage 小建议（实际 ${JSON.stringify(sugFallback)}）`)
  }

  // ========== [F3] 真实试开问题 #3：插话短标签映射、兼容原 turnId、清理纪要内部编号 ==========
  section('[F3] 插话短标签映射 + 兼容原 turnId + 宿主清理面向用户内部编号')
  {
    // F3a: 纯函数 sanitizeUserFacingText 正反例
    const sanitizeFn = proto.sanitizeUserFacingText
    check(typeof sanitizeFn === 'function', 'F3a: 导出纯函数 sanitizeUserFacingText')
    if (typeof sanitizeFn === 'function') {
      check(sanitizeFn('落实主席插话 chair_e2569f23') === '落实主席插话', `F3a: 清理裸 chair_xxx（实际 ${JSON.stringify(sanitizeFn('落实主席插话 chair_e2569f23'))}）`)
      check(sanitizeFn('落实主席插话（chair_e2569f23）') === '落实主席插话', `F3a: 清理中文括号及编号（实际 ${JSON.stringify(sanitizeFn('落实主席插话（chair_e2569f23）'))}）`)
      check(sanitizeFn('参考发言 [speech_a1b2c3d4-1111-2222-3333-444455556666] 的论证') === '参考发言的论证' || sanitizeFn('参考发言 [speech_a1b2c3d4-1111-2222-3333-444455556666] 的论证') === '参考发言 的论证',
        `F3a: 清理完整 UUID speech_xxx 及空方括号（实际 ${JSON.stringify(sanitizeFn('参考发言 [speech_a1b2c3d4-1111-2222-3333-444455556666] 的论证'))}）`)
      check(sanitizeFn('参考发言（speech_a1b2c3d4，Alpha 提出）') === '参考发言（Alpha 提出）',
        `F3a: 非空括号只去编号与多余分隔符（实际 ${JSON.stringify(sanitizeFn('参考发言（speech_a1b2c3d4，Alpha 提出）'))}）`)
      check(sanitizeFn('依据(chair_e2569f23、speech_12345678)更新') === '依据更新',
        `F3a: 多编号清空括号后一并移除空括号（实际 ${JSON.stringify(sanitizeFn('依据(chair_e2569f23、speech_12345678)更新'))}）`)
      // 不误伤代码、文件名、正常英文、函数空括号以及 D1/B1
      const safeSamples = [
        '修改 src/main/speech_12345678.ts 与 path/chair_e2569f23.json',
        '保留变量 chair_count 与 speech_rate',
        '调用 foo() 验证 node:sqlite 兼容性',
        '保留 D1 和 B1 不做自动替换'
      ]
      for (const sample of safeSamples) {
        check(sanitizeFn(sample) === sample, `F3a 不误伤：${sample} -> ${sanitizeFn(sample)}`)
      }
    }

    // F3b: 短标签映射 + 兼容原 turnId + 写入纪要前自动清理内部编号
    let chairA = ''
    let chairB = ''
    let injected = false
    const hClean = makeHarness('f3b-short-label-and-sanitize', {
      respond: (call, ctx) => {
        const mid = call.opts.meetingId
        if (call.phase === 'opening' && !injected) {
          injected = true
          ctx.controller.interject(mid, '第一条要求：费用可见')
          ctx.controller.interject(mid, '第二条要求：保留旧格式兼容')
          const cs = ctx.store.turns(mid).filter((t) => t.purpose === 'chair').sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
          chairA = cs[0].id
          chairB = cs[1].id
        }
        if (call.phase === 'opening') return opening('同意')
        // 插话1 用短标签「插话1」回应，插话2 刻意用真实 turnId 回应以验证向后兼容；同时故意在面向用户文字里夹带 chair_xxx 与 speech_xxx
        return triage({
          headline: `已落实要求（${chairA}）并采纳方案`,
          consensus: [{ text: `落实主席插话 ${chairA}：展示费用`, covers: [] }],
          suggestions: ['补充测试（speech_a1b2c3d4）', '检查 src/main/speech_12345678.ts 覆盖率'],
          actionItems: [{ title: `按 ${chairB} 补文档`, owner: 'alpha', acceptance: ['通过（speech_99887766）'] }],
          openQuestions: [`待核实 (${chairA}) 细节`],
          chairResponses: [
            { turnId: '插话1', verdict: 'adopted', reason: `已采纳（${chairA}）` },
            { turnId: chairB, verdict: 'noted', reason: '已记录兼容要求（speech_deadbeef）' }
          ]
        })
      }
    })
    const mClean = hClean.controller.create({ issueId: 'iss_f3b', topic: '短标签与编号清理', participants: threeMembers })
    const rClean = await hClean.controller.start(mClean.id)
    const triagePromptText = hClean.calls.find((c) => c.phase === 'triage')?.content ?? ''
    const minClean = rClean.meeting?.minutes.at(-1)
    check(chairSectionOf(triagePromptText).includes('[插话1] 第一条要求：费用可见') && chairSectionOf(triagePromptText).includes('[插话2] 第二条要求：保留旧格式兼容'),
      'F3b: 给模型的插话使用稳定短标签「插话1」「插话2」')
    check(!chairSectionOf(triagePromptText).includes(chairA) && !chairSectionOf(triagePromptText).includes(chairB),
      'F3b: 【主席要求】不向模型暴露原始 chair_xxx ID')
    check(minClean?.chairResponses?.some((r) => r.turnId === chairA && r.verdict === 'adopted')
      && minClean?.chairResponses?.some((r) => r.turnId === chairB && r.verdict === 'noted'),
      'F3b: 短标签映射回真实 turnId，同时继续接受直接返回 turnId 的写法')
    const userFacingBlob = [
      minClean?.headline ?? '',
      minClean?.summary ?? '',
      ...(minClean?.decisions ?? []),
      ...(minClean?.suggestions ?? []),
      ...(minClean?.openQuestions ?? []),
      ...(minClean?.actionItems?.flatMap((a) => [a.title, ...a.acceptance]) ?? []),
      ...(minClean?.chairResponses?.map((c) => c.reason) ?? [])
    ].join('\n')
    check(!userFacingBlob.includes(chairA) && !userFacingBlob.includes(chairB) && !userFacingBlob.includes('speech_a1b2c3d4') && !userFacingBlob.includes('speech_99887766') && !userFacingBlob.includes('speech_deadbeef'),
      `F3b: 纪要全部面向用户字段已清理 chair_xxx / speech_xxx 及其空括号`)
    check(!/[（(\[【]\s*[）)\]】]/.test(userFacingBlob), `F3b: 清理后不残留空括号（${userFacingBlob}）`)
    check((minClean?.suggestions ?? []).includes('检查 src/main/speech_12345678.ts 覆盖率'),
      'F3b: 纪要里的合法文件路径未被误伤')
  }

  if (process.exitCode) {
    console.log(`\n❌ MEETING V2 FLOW SMOKE FAILED: ${failures.length}/${total} checks failed`)
    for (const failure of failures) console.log(`  - ${failure}`)
    process.exit(1)
  }
  console.log(`\n✅ MEETING V2 FLOW SMOKE PASSED: ${total} checks across S01-S21 + R01-R10 + T1-T5 + F1-F3`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

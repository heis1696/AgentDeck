// 新版专项咨询（Consult 2.0）前端确认状态机、Dock 路由与拓扑树冒烟（无 Electron / 无 DOM）：
// 覆盖：倒计时归零自动默许、悬停暂停/恢复与 pauseConfirm 通知、批量单选允许与全部跳过、
//       提问展开切换、多批 FIFO 排队、外部 onConfirmClosed 清理、同 batchId 原位缩减更新、
//       启动 listPending 兜底同步、SideDock kind='consult' 与 MissionTree 咨询节点隔离。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'

const root = path.resolve(import.meta.dirname, '..')
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-ui-consult-'))
const outfile = path.join(tmpDir, 'consult-ui.cjs')

const entry = [
  path.join(root, 'src/renderer/src/ui/consult-confirm-flow.ts'),
  path.join(root, 'src/renderer/src/ui/interaction-center.ts'),
  path.join(root, 'src/renderer/src/ui/interaction-layer.ts'),
  path.join(root, 'src/renderer/src/components/task/missionTreeModel.ts')
].map((file) => `export * from ${JSON.stringify(file)}`).join('\n')

await build({
  stdin: { contents: entry, resolveDir: root, loader: 'js' },
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18'
})

const {
  createConsultConfirmFlow,
  createInteractionCenter,
  createLayerStack,
  buildMissionTree,
  flattenMissionNodes,
  DEFAULT_CONSULT_CONFIRM_MS
} = await import(pathToFileURL(outfile).href)

let failures = 0
const ok = (cond, label) => {
  console.log(`  ${cond ? '✓' : '✗'} ${label}`)
  if (!cond) { failures++; process.exitCode = 1 }
}
const section = (title) => console.log(`\n── ${title}`)

function fakeClock(startMs = 10_000) {
  let current = startMs
  const armed = []
  const cleared = []
  return {
    now: () => current,
    advance(ms) { current += ms },
    timers: {
      set(fn, ms) {
        const handle = { fn, ms, cleared: false }
        armed.push(handle)
        return handle
      },
      clear(handle) {
        if (handle) handle.cleared = true
        cleared.push(handle)
      }
    },
    armed,
    cleared,
    activeCount() {
      return armed.filter((h) => !h.cleared).length
    },
    fireLatest() {
      const h = [...armed].reverse().find((item) => !item.cleared)
      if (!h) throw new Error('No active timer to fire')
      h.cleared = true
      h.fn()
    }
  }
}

function makeBatch(batchId, items, opts = {}) {
  return {
    batchId,
    parentTaskId: opts.parentTaskId ?? 'task_root',
    parentTaskTitle: opts.parentTaskTitle ?? '重构咨询链路',
    sourceAgentName: opts.sourceAgentName ?? 'Antigravity',
    timeoutMs: opts.timeoutMs ?? 5000,
    createdAt: opts.createdAt ?? 10_000,
    items: items.map((item, idx) => ({
      itemId: item.itemId ?? `${batchId}_it_${idx + 1}`,
      consultId: item.consultId ?? `cns_${batchId}_${idx + 1}`,
      targetAgentId: item.targetAgentId ?? `ag_${idx + 1}`,
      targetName: item.targetName ?? `专员${idx + 1}`,
      targetBackend: item.targetBackend ?? 'codex',
      targetModel: item.targetModel ?? 'gpt-5.4',
      targetColor: item.targetColor ?? '#0ea5e9',
      reason: item.reason ?? '核查边界条件',
      prompt: item.prompt ?? '请只读审查 src/main/runner.ts 中的并发收口逻辑',
      ...(item.continueConsultId ? { continueConsultId: item.continueConsultId } : {}),
      round: item.round ?? 1
    }))
  }
}

try {
  section('1. 倒计时归零自动默许放行')
  {
    const clock = fakeClock(10_000)
    const resolved = []
    const pausedCalls = []
    const flow = createConsultConfirmFlow({
      timers: clock.timers,
      now: clock.now,
      ports: {
        resolveConfirm: (r) => { resolved.push(r) },
        pauseConfirm: (id, paused) => { pausedCalls.push({ id, paused }) }
      }
    })
    const batch = makeBatch('b1', [{ itemId: 'it1', targetName: 'Codex' }], { timeoutMs: 5000 })
    flow.enqueueBatch(batch)
    const st = flow.getState()
    ok(st.active?.batch.batchId === 'b1' && st.queuedCount === 0, '单批入队即激活')
    ok(st.active?.durationMs === DEFAULT_CONSULT_CONFIRM_MS && st.active?.deadlineAt === 15_000, '默认 5000ms 倒计时并设定到期戳')
    ok(st.active?.checkedIds.join(',') === 'it1' && !st.active?.hovered, '默认全选且未悬停')

    clock.advance(5000)
    clock.fireLatest()
    ok(resolved.length === 1, '归零提交 1 次确认决议')
    ok(
      resolved[0].batchId === 'b1'
        && resolved[0].approvedItemIds.join(',') === 'it1'
        && resolved[0].rejectedItemIds.length === 0
        && resolved[0].reason === 'timeout',
      '倒计时归零以 reason=timeout 自动默许放行'
    )
    ok(flow.getState().active === null && clock.activeCount() === 0, '放行后回到空态且无残留定时器')
    ok(pausedCalls.length === 0, '未悬停时不发 pauseConfirm')
  }

  section('2. 鼠标悬停暂停 / 移出续计时与 pauseConfirm 同步')
  {
    const clock = fakeClock(20_000)
    const resolved = []
    const pausedCalls = []
    const flow = createConsultConfirmFlow({
      timers: clock.timers,
      now: clock.now,
      ports: {
        resolveConfirm: (r) => { resolved.push(r) },
        pauseConfirm: (id, paused) => { pausedCalls.push({ id, paused }) }
      }
    })
    flow.enqueueBatch(makeBatch('b2', [{ itemId: 'it1', targetName: '审码判官' }], { timeoutMs: 5000 }))

    // 经过 1800ms 后鼠标移入，剩余 3200ms
    clock.advance(1800)
    flow.setHovered(true)
    const pausedState = flow.getState().active
    ok(pausedState?.hovered === true && pausedState?.remainingMs === 3200 && pausedState?.deadlineAt === null, '悬停立即冻结剩余 3200ms 且 deadlineAt=null')
    ok(clock.activeCount() === 0, '悬停期间清空本地定时器（不误放行）')
    ok(pausedCalls.length === 1 && pausedCalls[0].id === 'b2' && pausedCalls[0].paused === true, '悬停时通知主进程 pauseConfirm(b2, true)')

    // 悬停停留 12 秒，移出后仍以 3200ms 续计时
    clock.advance(12_000)
    flow.setHovered(false)
    const resumedState = flow.getState().active
    const latestTimer = clock.armed[clock.armed.length - 1]
    ok(resumedState?.hovered === false && resumedState?.remainingMs === 3200 && resumedState?.deadlineAt === 37_000, '移出后按剩余 3200ms 重算 deadlineAt')
    ok(latestTimer.ms === 3200 && !latestTimer.cleared, '按精确剩余 3200ms 重装定时器')
    ok(pausedCalls.length === 2 && pausedCalls[1].id === 'b2' && pausedCalls[1].paused === false, '移出时通知主进程 pauseConfirm(b2, false)')

    clock.advance(3200)
    clock.fireLatest()
    ok(resolved.length === 1 && resolved[0].reason === 'timeout' && flow.getState().active === null, '续计时到期后自动放行')
  }

  section('3. 批量多专员单选允许、展开提问、全部取消保护与全部跳过')
  {
    const clock = fakeClock(30_000)
    const resolved = []
    const flow = createConsultConfirmFlow({
      timers: clock.timers,
      now: clock.now,
      ports: { resolveConfirm: (r) => { resolved.push(r) } }
    })
    flow.enqueueBatch(makeBatch('b3', [
      { itemId: 'a', targetName: 'Codex' },
      { itemId: 'b', targetName: '安全顾问' }
    ]))

    // 展开/收起完整提问
    flow.toggleExpand('b')
    ok(flow.getState().active?.expandedIds.includes('b'), 'toggleExpand 展开指定项完整提问')
    flow.toggleExpand('b')
    ok(!flow.getState().active?.expandedIds.includes('b'), '再次 toggleExpand 收起提问')

    // 取消勾选 b，仅允许 a
    flow.toggleItem('b')
    ok(flow.getState().active?.checkedIds.join(',') === 'a', '批量模式支持取消勾选单条专员')

    // 取消勾选 a → 全未选时 approveNow 不提交
    flow.toggleItem('a')
    ok(flow.getState().active?.checkedIds.length === 0, '可全部取消勾选')
    flow.approveNow()
    ok(resolved.length === 0 && flow.getState().active?.batch.batchId === 'b3', '未勾选任何项时 approveNow 保持等待不误放行')

    // 重新勾选 a 并立即允许
    flow.toggleItem('a')
    flow.approveNow()
    ok(
      resolved.length === 1
        && resolved[0].batchId === 'b3'
        && resolved[0].approvedItemIds.join(',') === 'a'
        && resolved[0].rejectedItemIds.join(',') === 'b'
        && resolved[0].reason === 'manual',
      '立即允许仅放行已勾选专员 a、跳过未勾选专员 b（reason=manual）'
    )

    // 全部跳过
    flow.enqueueBatch(makeBatch('b4', [
      { itemId: 'x', targetName: 'Codex' },
      { itemId: 'y', targetName: '审码判官' }
    ]))
    flow.rejectAll()
    ok(
      resolved.length === 2
        && resolved[1].batchId === 'b4'
        && resolved[1].approvedItemIds.length === 0
        && resolved[1].rejectedItemIds.join(',') === 'x,y'
        && resolved[1].reason === 'reject_all',
      '点全部跳过提交 approvedItemIds=[] 且 reason=reject_all'
    )
  }

  section('4. 多批 FIFO 排队、原位缩减更新与外部 onConfirmClosed 清理')
  {
    const clock = fakeClock(40_000)
    const resolved = []
    const flow = createConsultConfirmFlow({
      timers: clock.timers,
      now: clock.now,
      ports: { resolveConfirm: (r) => { resolved.push(r) } }
    })
    flow.enqueueBatch(makeBatch('q1', [
      { itemId: 'q1_a', targetName: 'Codex' },
      { itemId: 'q1_b', targetName: '安全顾问' }
    ]))
    flow.enqueueBatch(makeBatch('q2', [{ itemId: 'q2_a', targetName: '架构师' }]))
    flow.enqueueBatch(makeBatch('q3', [{ itemId: 'q3_a', targetName: '性能专家' }]))

    ok(flow.getState().active?.batch.batchId === 'q1' && flow.getState().queuedCount === 2, '多批请求 FIFO 排队，queuedCount=2')

    // 主进程单条取消 q1_b，以同 batchId 重推缩减后的批次
    flow.enqueueBatch(makeBatch('q1', [{ itemId: 'q1_a', targetName: 'Codex' }]))
    ok(
      flow.getState().active?.batch.batchId === 'q1'
        && flow.getState().active?.batch.items.length === 1
        && flow.getState().active?.checkedIds.join(',') === 'q1_a'
        && flow.getState().queuedCount === 2,
      '同 batchId 缩减更新原地保留剩余项与排队长度'
    )

    // 外部关闭排队中的 q2
    flow.closeBatch('q2')
    ok(flow.getState().active?.batch.batchId === 'q1' && flow.getState().queuedCount === 1, '外部关闭队列中批次 q2 不打断当前 q1')

    // 外部关闭当前活跃批次 q1 → 自动切到 q3 且不触发本地 resolveConfirm
    flow.closeBatch('q1')
    ok(flow.getState().active?.batch.batchId === 'q3' && flow.getState().queuedCount === 0, '外部关闭队首 q1 自动接棒 q3')
    ok(resolved.length === 0, '外部 closeBatch 不回发多余 resolveConfirm')

    // 外部关闭最后一个 q3 → 清空且无残留定时器
    flow.closeBatch('q3')
    ok(flow.getState().active === null && clock.activeCount() === 0, '外部关闭最后一批后归零且清计时器')
  }

  section('5. 启动 listPending 兜底同步（去重 + 剩余时间保底）')
  {
    const clock = fakeClock(50_000)
    const flow = createConsultConfirmFlow({
      timers: clock.timers,
      now: clock.now,
      ports: { resolveConfirm: () => {} }
    })
    // 模拟 4.5s 前发起的 5s 确认条在前端重载后通过 listPending 恢复：保底至少 1500ms 供用户看见
    const staleBatch = makeBatch('sync1', [{ itemId: 's1', targetName: 'Codex' }], { timeoutMs: 5000, createdAt: 45_500 })
    flow.syncPending([staleBatch, staleBatch])
    ok(flow.getState().active?.batch.batchId === 'sync1' && flow.getState().queuedCount === 0, 'syncPending 去重并恢复待确认批次')
    ok(flow.getState().active?.remainingMs === 1500, '同步恢复旧批次保底至少 1500ms 倒计时避免闪消失')
    flow.reset()
    ok(flow.getState().active === null && clock.activeCount() === 0, 'reset 清理状态与定时器')
  }

  section('6. SideDock kind=consult 与 MissionTree 咨询节点隔离')
  {
    const center = createInteractionCenter({ layers: createLayerStack() })
    center.setTasks([{ id: 'root1', title: '主任务' }])
    center.dock.open(
      { id: 'consult:cns_1', kind: 'consult', title: '咨询 · Codex', payload: { taskId: 'root1', consultId: 'cns_1' } },
      { rootId: 'root1' }
    )
    const bucket = center.dock.state('root1')
    ok(bucket.items.length === 1 && bucket.items[0].kind === 'consult' && bucket.activeId === 'consult:cns_1', 'SideDock 桶正确承载 kind=consult 项')
    center.setTasks([])
    ok(center.dock.state('root1').items.length === 0, '主任务删除后自动剪枝 consult dock 项')

    const rootTask = { id: 'root1', title: '主任务', prompt: 'p', workdir: '/repo', backend: 'agy', status: 'running', createdAt: 1, eventCount: 0 }
    const consultChildTask = {
      id: 'c_task_1', title: '咨询 · Codex', prompt: 'p', workdir: '/repo', backend: 'codex', status: 'running',
      parentTaskId: 'root1', createdAt: 2, eventCount: 0,
      consult: { consultId: 'cns_1', targetAgentId: 'ag_codex', targetName: 'Codex', reason: '并发锁审查' }
    }
    const consultRec = {
      id: 'cns_1', parentTaskId: 'root1', sourceAgentName: 'Antigravity',
      targetAgentId: 'ag_codex', targetAgentName: 'Codex', targetBackend: 'codex', targetModel: 'gpt-5.4',
      targetColor: '#0ea5e9', reason: '并发锁审查', status: 'running', childTaskId: 'c_task_1',
      rounds: [{ round: 1, question: '锁顺序？', status: 'running', startedAt: 2 }],
      createdAt: 2, updatedAt: 2
    }
    const tree = buildMissionTree(rootTask, [rootTask, consultChildTask], [], [], [consultRec])
    const flat = flattenMissionNodes(tree)
    ok(!flat.some((n) => n.kind === 'round'), '咨询只读子单不混入普通派单轮次（round）')
    ok(flat.some((n) => n.kind === 'consult' && n.consultId === 'cns_1' && n.id === 'consult:cns_1'), '执行拓扑树正确挂载 kind=consult 独立节点')
  }

  console.log(failures === 0 ? '\n✅ UI CONSULT SMOKE PASSED' : `\n❌ UI CONSULT SMOKE FAILED (${failures})`)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
process.exit(failures === 0 ? 0 : 1)

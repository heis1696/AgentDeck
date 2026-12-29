// 首跑：认领、流程节点（分诊→启动→回合→收尾）与流级收尾。
import { canReplayTurn, readTurnEndReason, type BackendSession, type BackendTurnEndReason, type BackendTurnResult } from '../../backends/types'
import { runIdentity } from '../../execution/identity'
import { SessionTurnRouter } from '../../execution/session-turn-router'
import { RouteThinkingNode, StartNode, RunningNode, FinalizeNode, type ExecutionPorts } from '../../pipeline/nodes'
import { buildWorkspaceMemoryIndexBlock } from '../../prompts'
import { getWorkspaceMemoryIndex } from '../../workspace-memory'
import { SESSION_DEAD_RE } from '../session-end'
import { claimFirstRun, openFirstRun } from './claim'
import { startFirstRun } from './launch'
import type { FirstRunPorts } from './ports'
import { prepareFirstPrompt } from './prompt'
import { FirstRunProgress, type FirstRunFrame, type RunState } from './state'
import { planThinking, routeThinking } from './triage'

export async function runFirstTurn(ports: FirstRunPorts, taskId: string): Promise<void> {
  const claimedRun = claimFirstRun(ports.claim, taskId)
  if (!claimedRun) return
  const claimPorts = ports.claim.runtimeStatus ? ports.claim : { ...ports.claim, runtimeStatus: ports.runtimeStatus }
  const triagePorts = ports.triage.runtimeStatus ? ports.triage : { ...ports.triage, runtimeStatus: ports.runtimeStatus }
  const launchPorts = ports.launch.runtimeStatus ? ports.launch : { ...ports.launch, runtimeStatus: ports.runtimeStatus }
  const { task, backend, runId, claim } = claimedRun
  const progress = new FirstRunProgress()
  // 首轮已受理或回灌期间出错时，不能从任务级重试绕回去重跑原始指令。
  let blockRetry = false
  const observeFailure = (value: unknown, message?: string) => {
    const explicit = (value as { delivery?: unknown } | null)?.delivery !== undefined
    if ((explicit || SESSION_DEAD_RE.test(message ?? '')) && !canReplayTurn(value)) blockRetry = true
  }
  const failRun = async (error: string | undefined, endReason: BackendTurnEndReason | undefined) => {
    const { failed, sessionKept } = await ports.failTurn(claim, error || '回合失败', endReason)
    if (!failed) return
    if (!blockRetry) {
      if (!sessionKept) ports.maybeAutoRetry(taskId, claim)
    }
    ports.notifyFailure(taskId, task, error || '')
  }
  // 认领成功起至 flowEngine.run 之前，任一步抛错都走 failLaunch
  try {
  const { sessionCollabProtocol, reservedTicket, retryParentRunId } = openFirstRun(claimPorts, claimedRun, progress)
  const runGen = ports.bumpTurnGen(taskId)
  // 本会话的回合路由器：会话级通道只负责把回调交给它，归属判定集中在路由器里
  const localRouter = new SessionTurnRouter()
  progress.router = localRouter
  const channel = ports.sessionChannel(localRouter)
  // 传输已写出但 start 仍挂起时，宿主超时可能先于后端的 uncertain 终态到达。
  channel.onInitialPromptWrite = () => { blockRetry = true }

  // 首回合完成信号（封装为可重建工厂：原生 Fork 失败自动回退快照时可安全切换为全新回合身份）
  const openFirstTurn = () => {
    let resolveTurn!: (v: BackendTurnResult) => void
    const turnPromise = new Promise<BackendTurnResult>((resolve) => {
      resolveTurn = resolve
    })
    const turnRecord = ports.openTurn(taskId, localRouter, claim, runGen, undefined, (r) => resolveTurn(r))
    return { turnRecord, turnPromise }
  }
  // agent 身份注入与平台认知分层：
  // - systemPromptMode='native'（claude/codex）：Host Framing + 人设走原生系统/开发者提示层，免疫自动压缩；
  // - delegationTransport='mcp'（claude/codex/zcode）：MCP initialize.instructions 携带 Host Framing，
  //   首条消息改用瘦身版 MCP 约定（无 XML 语法墙），且不武装正文 XML 嗅探；
  // - 其余后端走 Prompt 兜底，Host Framing 前置在【任务】之前以兼容既有解析契约。
  for (const refresh of ports.contextRefreshes(task)) await refresh()
  const hostCtx = ports.resolveHostContext(task, backend)
  const { isLeader } = hostCtx
  const nativeSystemPrompt = ports.buildNativeSystemPrompt(task, backend)
  // 统一家族坐标（接力链棒次/链头 + familyId）：首条消息注入原始总任务坐标与家族备注时复用
  const familyMeta = ports.resolveTaskFamilyMeta(task)
  let memoryBlock = ''
  if (ports.getSharedDir && task.workdir.trim()) {
    try {
      const memoryItems = await getWorkspaceMemoryIndex(ports.getSharedDir(), task.workdir)
      memoryBlock = buildWorkspaceMemoryIndexBlock(memoryItems, hostCtx.transport, {
        readOnly: hostCtx.roleKind === 'worker' || hostCtx.roleKind === 'council' || hostCtx.roleKind === 'consult'
      })
    } catch (err) {
      console.warn('[TaskRunner] Failed to load workspace memory index', err)
    }
  }
  const run: FirstRunFrame = {
    ...claimedRun, hostCtx, reservedTicket, retryParentRunId, runGen, router: localRouter, channel, nativeSystemPrompt, openFirstTurn
  }
  const prompts = prepareFirstPrompt(ports.prompt, { taskId, task, backend, claim, hostCtx, familyMeta, memoryBlock, sessionCollabProtocol })
  // 前导准备完成：执行仍归本 claim 才占用首回合身份；已换手就直接让位（不开回合、
  // 不写启动句柄），把持久层状态留给替换执行。
  if (!ports.isCurrentRun(claim)) {
    ports.endRun(taskId, runId)
    ports.dispatchRecovery.finishRun(taskId, runId)
    return
  }
  progress.firstTurnState = openFirstTurn()
  // 领队会话武装台账：Prompt 模式启用流式正文 XML 嗅探，MCP 模式仅初始化台账、不扫正文 XML
  if (isLeader) ports.armDelegateSniffer(taskId, { sniffText: hostCtx.transport !== 'mcp' })

  // 看门狗在 backend.start 之前武装：握手/建会话阶段挂死同样按空转判败并可硬杀，
  // 不再永久卡住 running 状态与并发槽；启动期间的线级心跳照常续命
  progress.sentinel = ports.idleSentinel(taskId)
  // 实际运行走执行流节点（Start→Running→Finalize）：主路径与续聊/隔离回合同构，
  // 节点在途账接管线账本（`${taskId}:node:*`）；原 try/catch/finally 语义逐条映射——
  // 良性早退（绑定换手/回合失效）用协作中断表达，真错误走流错误路径（关会话+落败
  // +自动重试），外层 finally 映射到流级 onFlowEnd 端口。
  progress.state = { firstTurnPromise: progress.firstTurnState.turnPromise }
  const needsTriage = planThinking(triagePorts, run, progress)
  const nodePorts: ExecutionPorts<RunState> = {
    routeThinking: (ctx) => routeThinking(triagePorts, run, progress, ctx),
    start: (ctx) => startFirstRun(launchPorts, run, prompts, progress, ctx),
    runTurn: async (ctx) => {
      // 首回合由同一哨兵继续护送：长时间无任何进展先停回合再判失败，不再无限等待
      try {
        progress.state.result = await Promise.race([progress.state.firstTurnPromise, progress.sentinel.timeout])
      } finally {
        progress.sentinel.cancel()
      }
      if (!ports.isCurrentRun(claim)) {
        progress.state.benign = true
        ctx.interrupted = { reason: '回合已失效' }
      }
    },
    finalize: async () => {
      const session = progress.state.session as BackendSession
      const r = progress.state.result as BackendTurnResult
      if (r.ok) {
        blockRetry = true
        // 领队：进入委派循环（截获 <delegate> 标记 → 并行子任务 → 回灌 → 继续）
        // 0.7.0 起 worker 也可以是子领队（带 subordinates 即生效；delegate 内有防环与层级/预算闸）
        const finalText = await ports.completeTurn(taskId, session, r, claim)
        if (ports.store.matches(taskId, runIdentity(claim, { status: 'done' })) && ports.opts().notify) ports.notify(task, '完成', finalText)
      } else {
        observeFailure(r, r.error)
        await failRun(r.error, r.endReason)
      }
    }
  }
  progress.flowNodes = needsTriage
    ? [new RouteThinkingNode(nodePorts), new StartNode(nodePorts), new RunningNode(nodePorts), new FinalizeNode(nodePorts)]
    : [new StartNode(nodePorts), new RunningNode(nodePorts), new FinalizeNode(nodePorts)]
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    progress.router?.abandonOpen()
    if (await ports.failLaunch(claim, progress.failReasonPrefix ? `${progress.failReasonPrefix}：${msg}` : msg)) {
      // 失败终态可能没写成，仍要把当前状态推给界面
      try { ports.pushTask(taskId) }
      catch (pushErr) { console.error('[TaskRunner] Failed to push launch preparation failure', taskId, pushErr) }
    }
    return
  }
  const flow = await ports.flowEngine.run<RunState>(taskId, progress.flowNodes, progress.state, {
    onFlowEnd: async (_ctx, error) => {
      if (error !== undefined) {
        observeFailure(error, error instanceof Error ? error.message : String(error))
        progress.state.errorEndReason = readTurnEndReason(error)
      }
      progress.sentinel.cancel()
      if (ports.isCurrentRun(claim)) {
        ports.runtimeStatus?.setPhase(taskId, 'flushing_events', { runId, detail: '排空事件日志与结束本轮会话' })
      }
      // 落盘失败不能挡住后面的释放和失败终态
      try { ports.store.flushEvents(taskId) }
      catch (flushErr) { console.error('[TaskRunner] Failed to flush events on flow end', taskId, flushErr) }
      // 先排空再 endRun：排空可能触发正文派单，反过来会重新登记已释放的运行级状态。
      // 工具端点先停用，排空等待期间不再受理迟到的调用
      ports.mcpServer.deactivateRun(taskId, runId)
      await ports.closeFlowTurn(claim, progress.router, progress.firstTurnState.turnRecord.stamp.id)
      ports.endRun(taskId, runId)
      // 出错时留给 failTask：它要先读收编结果再签发下一跳票据
      if (error === undefined || progress.state.benign) ports.dispatchRecovery.finishRun(taskId, runId)
      ports.clearLeftoverSuspension(claim)
      try { ports.pushTask(taskId) }
      catch (pushErr) { console.error('[TaskRunner] Failed to push task on flow end', taskId, pushErr) }
    }
  })
  if (progress.state.benign) return
  if (flow.error !== undefined) {
    // 原 try/catch 的 catch 段：归属不在则静默让位（同时清理本 Run 消费的 consumed 票据，不动新 Run 票据），
    // 否则关会话+落败+自动重试+失败通知（后台触顶/降级保留会话且禁重试）
    if (!ports.isCurrentRun(claim)) {
      ports.dispatchRecovery.finishRun(taskId, runId)
      return
    }
    await failRun(flow.error, progress.state.errorEndReason ?? readTurnEndReason(progress.state.result))
  }
}

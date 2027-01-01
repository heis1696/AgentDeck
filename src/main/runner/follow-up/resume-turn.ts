// 内存会话丢失时按 sessionId 重建并跑完本次追问。
import { isSessionInvalidError } from '../../session-errors'
import { readTurnEndReason, turnErrorWithReason, type BackendMcpEndpoint, type BackendSession, type BackendTurnEndReason, type BackendTurnResult } from '../../backends/types'
import type { Task, ThinkingLevel } from '../../../shared/types'
import { runCondition, runIdentity, RESUME_UNSUPPORTED_MESSAGE } from '../../execution/identity'
import { SessionTurnRouter } from '../../execution/session-turn-router'
import type { FlowState } from '../../pipeline/flow'
import { StartNode, RunningNode, FinalizeNode, type ExecutionPorts } from '../../pipeline/nodes'
import { isBackgroundWaitEnd } from '../session-end'
import type { LateDelivery } from './late-delivery'
import type { ResumeTurnPorts } from './ports'
import type { AbortIfInactive, ClaimedFollowUp, FollowUpTurnResult } from './state'

export async function runResumeTurn(
  ports: ResumeTurnPorts,
  follow: ClaimedFollowUp,
  turnInput: { abortIfInactive: AbortIfInactive; late: LateDelivery; activeTask: Task; thinking: ThinkingLevel | undefined }
): Promise<FollowUpTurnResult> {
  const { taskId, task, opts, backend, hostCtx, wantsHandoff, claim } = follow
  const me = hostCtx.me
  const { abortIfInactive, late, activeTask } = turnInput
  // 2) resume 路径：内存会话丢失（应用重启/连接死亡/归属不可信）时按 sessionId 重建
  const beforeResumeAbort = await abortIfInactive()
  if (beforeResumeAbort) return beforeResumeAbort
  if (!task.sessionId) {
    const msg = '无会话可恢复'
    ports.failTask(taskId, msg, claim)
    ports.pushTask(taskId)
    return { ok: false, error: msg, sessionInvalid: true }
  }
  // 诚实降级：后端不支持跨进程恢复时不得重建（resumeSessionId 只会被静默忽略、
  // 开新会话冒充恢复成功）——按可行动报错落败，任务显式 failed
  if (!backend.supportsResume) {
    ports.failTask(taskId, RESUME_UNSUPPORTED_MESSAGE, claim)
    ports.pushTask(taskId)
    return { ok: false, error: RESUME_UNSUPPORTED_MESSAGE }
  }
  // 续聊沿用 agent 钉死的模型（zcode resume 后用 session/setModel 补设；CLI --model 与 --resume 正交）
  // 看门狗在 backend.start 之前武装：resume 重建阶段挂死同样按空转判败，
  // 不永久挂住 running 状态（此前只能重启应用）
  const sentinel = ports.idleSentinel(taskId)
  let unregisterResume: () => void = () => {}
  // 实际运行走执行流节点（Start→Running→Finalize）：启动竞态/回合执行/终态收尾
  // 各自成节点，节点在途账接管线账本；原 try/catch/finally 语义逐条映射到节点
  // enter 与流级 onFlowEnd 端口。良性早退（「回合已失效」）用协作中断表达：
  // 引擎在节点边界停止、不进错误路径（不 failTask）。
  type ResumeState = FlowState & { errorEndReason?: BackendTurnEndReason; outcome?: { ok: boolean; error?: string; finalText?: string } }
  const state: ResumeState = {}
  const benignExit = (ctx: { interrupted?: { reason: string } }, error: string) => {
    state.outcome = { ok: false, error }
    ctx.interrupted = { reason: error }
  }
  const nodePorts: ExecutionPorts<ResumeState> = {
    start: async (ctx) => {
      const gen = ports.bumpTurnGen(taskId)
      const life = ports.lifecycle(taskId)
      // 重建连接是独立会话：自己的通道、自己的回合身份，不与旧连接共享任何状态
      const router = new SessionTurnRouter()
      const channel = ports.sessionChannel(router)
      const turnRecord = ports.openTurn(taskId, router, claim, gen, undefined)
      const turn = new Promise<BackendTurnResult>((resolve) => {
        unregisterResume = life.registerResume(turnRecord.token, (v) => resolve(v as BackendTurnResult))
      })
      state.router = router
      state.turn = turn
      state.generation = gen
      // 本回合 stamp 记入 state：流级收尾按它精确撤销回合记录（含其事件批）
      state.turnStampId = turnRecord.stamp.id
      ports.runScopes.of(taskId, claim.runId).meetingTurn = opts?.meetingTurn === true
      const resumeSystemPrompt = ports.buildNativeSystemPrompt(activeTask, backend)
      let resumeMcpEndpoint: BackendMcpEndpoint | undefined
      if (hostCtx.transport === 'mcp') {
        ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '重建本地 MCP 委派端点' })
        const mcpRace = await ports.raceFollowUpPrep(claim, ports.prepareMcpEndpoint(taskId, claim, backend, 'new'))
        if (!mcpRace.ok) {
          benignExit(ctx, '回合已失效')
          return
        }
        resumeMcpEndpoint = mcpRace.value
        if (!resumeMcpEndpoint && (activeTask.teamCollab || activeTask.teamCollabRef?.role === 'captain')) throw new Error('联合攻坚续聊未能重建 MCP 端点')
      }
      if (ports.shuttingDown || !ports.isCurrentRun(claim)) {
        benignExit(ctx, '回合已失效')
        return
      }
      if (!ports.meetingGuardAllows(ports.store.get(taskId) ?? task)) {
        throw new Error('会议执行已终止')
      }
      // P-2 #2：live→resume 回落经 closeSession 清空 delegateLedger 后，在 resume 启动前按
      // 收编结果重建尚未取走的等待登记（确保首回合 ask_user 等也可见）
      ports.dispatchRecovery.rehydrateAdoptedSpawnsForRun(taskId, claim)
      const extraMcpServers = ports.resolveSessionExtraMcp(taskId, activeTask, me, backend, runCondition(claim), false)
      // B4：在真正启动 resume 会话前同步复验迟到调查、领取 H2 凭据并组装最终消息
      const resumeOutboundContent = late.prepareLateDeliveryAndOutbound()
      ports.runtimeStatus?.setPhase(taskId, 'starting', { runId: claim.runId, detail: `按会话 ${task.sessionId} 恢复 ${backend.id}` })
      const resumeSession = await ports.launchSession(claim, {
        task, me, backend, extraMcpServers,
        prompt: resumeOutboundContent,
        systemPrompt: resumeSystemPrompt,
        mcpEndpoint: resumeMcpEndpoint,
        cwdTask: activeTask,
        thinking: turnInput.thinking,
        resumeSessionId: task.sessionId,
        turn: turnRecord,
        events: channel,
        timeout: sentinel.timeout
      })
      if (!await ports.bindSession(claim, { session: resumeSession, router, generation: gen, workdir: activeTask.workdir })) {
        if (!ports.isCurrentRun(claim)) {
          benignExit(ctx, '回合已失效')
          return
        }
        throw new Error('会话绑定失败：执行归属已变化')
      }
      // P-2：resume 会话启动成功后提交恢复收编（若启动期间首个 MCP 工具已触发，此处幂等跳过）
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      ports.runtimeStatus?.setPhaseIf(
        taskId,
        (cur) => !cur || cur.group === 'prepare',
        'thinking',
        { runId: claim.runId, clearReply: true }
      )
      state.session = resumeSession
    },
    runTurn: async (ctx) => {
      const r = await Promise.race([state.turn as Promise<BackendTurnResult>, sentinel.timeout])
      state.result = r
      sentinel.cancel()
      if (!ports.isCurrentRun(claim)) {
        benignExit(ctx, '回合已失效')
        return
      }
      if (!r?.ok) throw turnErrorWithReason(r?.error || '续聊回合失败', r?.endReason)
    },
    finalize: async (ctx) => {
      late.acknowledgeRecovery()
      const finalText = await ports.completeTurn(taskId, state.session as BackendSession, state.result as BackendTurnResult, claim, opts?.consultDepth ?? 0, opts?.meetingTurn === true, wantsHandoff)
      if (!ports.store.matches(taskId, runIdentity(claim, { status: 'done' }))) {
        benignExit(ctx, '回合已失效')
        return
      }
      if (ports.opts().notify) ports.notify(task, '完成', finalText)
      state.outcome = opts?.collectFinal ? { ok: true, finalText } : { ok: true }
    }
  }
  const flow = await ports.flowEngine.run<ResumeState>(taskId, [new StartNode(nodePorts), new RunningNode(nodePorts), new FinalizeNode(nodePorts)], state, {
    onFlowEnd: async (ctx, error) => {
      if (error !== undefined) state.errorEndReason = readTurnEndReason(error)
      sentinel.cancel()
      if (ports.isCurrentRun(claim)) {
        ports.runtimeStatus?.setPhase(taskId, 'flushing_events', { runId: claim.runId, detail: '排空事件日志与结束本轮会话' })
      }
      if (error !== undefined) unregisterResume()
      else if (ports.lifecycle(taskId).generation === (state.generation as number)) unregisterResume()
      const router = state.router as SessionTurnRouter | undefined
      await ports.closeFlowTurn(claim, router, state.turnStampId as string | undefined)
      ports.clearLeftoverSuspension(claim)
      // 会话始终没建成时，连接也不可复用
      if (!state.session) router?.retire('closed')
    }
  })
  if (state.outcome) return state.outcome
  const msg = flow.error ?? '续聊回合失败'
  const endReason = state.errorEndReason ?? readTurnEndReason(state.result)
  // 会话没建成就没有可处置的，直接落失败
  if (state.session) await ports.releaseFailedSession(claim, endReason)
  ports.failTask(taskId, msg, claim, endReason ? { endReason } : undefined)
  ports.pushTask(taskId)
  // resume 失败出口：只有错误文本明确表示会话不存在/不可恢复才算失效（backend.start 抛 503/429 等临时错误时
  // state.session 必为空，绝不能据此销毁 sessionId 重建），否则保留原会话按普通失败重试（增量上下文）
  const sessionInvalid = !isBackgroundWaitEnd(endReason) && isSessionInvalidError(msg)
  return { ok: false, error: msg, ...(sessionInvalid ? { sessionInvalid: true } : {}) }
}

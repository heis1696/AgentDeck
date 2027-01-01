// 首跑的启动节点：集成基线、续跑提示、后端启动与原生分叉失败回退、会话绑定。
import { canReplayTurn, type BackendSession, type BackendSessionEvents } from '../../backends/types'
import type { TurnRecord } from '../../execution/identity'
import { runCondition } from '../../execution/identity'
import { getResumableIntegrationBranch, isIntegrationBranch } from '../../git'
import { isOfficeTask } from '../../agent-sessions'
import type { FlowContext } from '../../pipeline/flow'
import { teamCollabLaunchChannelRejection, teamCollabPrincipalKind } from '../../team-collab/baseline'
import { resolveStaticThinking } from '../thinking'
import type { FirstRunLaunchPorts } from './ports'
import type { prepareFirstPrompt } from './prompt'
import type { FirstRunFrame, FirstRunProgress, RunState } from './state'

export async function startFirstRun(
  ports: FirstRunLaunchPorts,
  run: FirstRunFrame,
  prompts: ReturnType<typeof prepareFirstPrompt>,
  progress: FirstRunProgress,
  ctx: FlowContext<RunState>
): Promise<void> {
  const { taskId, task, backend, claim, hostCtx, reservedTicket, retryParentRunId, runGen, channel, nativeSystemPrompt } = run
  const { me } = hostCtx
  const { prompt, sourceLabel, wantNativeFork, buildSnapshotTaskPrompt } = prompts
  let launchTask = ports.store.get(taskId) ?? task
  let effectiveNativeSystemPrompt = nativeSystemPrompt
  // 联合攻坚真实协作主体（root/captain）通道硬闸：必须可续聊后端 + 实际 MCP transport，
  // 端点有效性在下方 prepareMcpEndpoint 后校验；不许静默回退 prompt 协议，普通任务不适用。
  const collabPrincipal = teamCollabPrincipalKind(launchTask)
  const collabChannelRejection = teamCollabLaunchChannelRejection(collabPrincipal, backend, hostCtx.transport)
  if (collabChannelRejection) throw new Error(collabChannelRejection)
  const needsBaselineCheck = Boolean(
    collabPrincipal
    // 联合攻坚子单（含 worker）也要过隔离树归属/代际/B0 祖先守卫，即使没有 integration 记录
    || launchTask.teamCollabRef
    || getResumableIntegrationBranch(launchTask.integration)
    || (launchTask.worktree && isIntegrationBranch(launchTask.worktree.branch))
  )
  if (needsBaselineCheck && !launchTask.council && !isOfficeTask(launchTask)) {
    ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '核验并物化集成工作树基线' })
    const baseline = await ports.ensureTaskIntegrationBaseline(taskId, launchTask, claim)
    if (!baseline.ok) {
      if (baseline.staleRun || !ports.isCurrentRun(claim)) {
        progress.state.benign = true
        ctx.interrupted = { reason: baseline.error }
        return
      }
      throw new Error(baseline.error)
    }
    launchTask = baseline.task
    if (baseline.materialized) {
      if (ports.getSharedDir) await ports.refreshTaskWorkspaceContext(taskId, launchTask.workdir)
      if (!ports.isCurrentRun(claim)) {
        progress.state.benign = true
        ctx.interrupted = { reason: '集成分支就绪后执行已换手' }
        return
      }
      effectiveNativeSystemPrompt = ports.buildNativeSystemPrompt(launchTask, backend)
    }
  }
  const effectiveThinking = progress.state.resolvedThinking ?? resolveStaticThinking(launchTask, me)
  // 非 MCP 后端零额外 microtask 让出，保持 claimRun 后立即同步进入 backend.start
  if (hostCtx.transport === 'mcp') {
    ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '准备本地 MCP 委派端点' })
  }
  const mcpEndpoint = hostCtx.transport === 'mcp'
    ? await ports.prepareMcpEndpoint(taskId, claim, backend, 'new')
    : undefined
  if (!ports.isCurrentRun(claim)) {
    progress.state.benign = true
    ctx.interrupted = { reason: 'MCP 端点就绪后执行已换手' }
    return
  }
  // 联合攻坚真实协作主体要求有效 MCP 端点：准备失败即显式失败，绝不静默无端点启动
  if (collabPrincipal && !mcpEndpoint) {
    throw new Error(`MCP 委派端点准备失败（${backend.id}），联合攻坚${collabPrincipal === 'root' ? '总协调' : '协作队长'}拒绝在无有效端点时启动`)
  }
  const extraMcpServers = ports.resolveSessionExtraMcp(taskId, launchTask, me, backend, runCondition(claim), true)
  // 带 sessionId 的自动重试：仅当上一轮已有真实模型输出/工具进展时才改发精简续跑指令，
  // 若零进展即失败（如首调即 429）仍发完整 prompt 确保任务指令不丢失。
  const isResumingRetry = !!task.sessionId && (task.attempt ?? 0) >= 1 && backend.supportsResume
  const hasPriorProgress = isResumingRetry
    && ports.store.readEvents(taskId).some((e) => e.kind === 'text' || e.kind === 'tool' || e.kind === 'final')
  const runRecoveryNotice = ports.dispatchRecovery.buildNoticePreview(taskId, claim, reservedTicket, retryParentRunId)
  const launchPrompt = (hasPriorProgress
    ? '【系统·自动重试续跑】上一回合因瞬态错误中断，请基于当前会话已有进度继续完成原任务，不要从头重复已完成步骤。'
    : prompt) + runRecoveryNotice
  let nativeProducedOutput = false
  let usedNativeFork = wantNativeFork
  const attemptEvents: BackendSessionEvents = usedNativeFork
    ? {
        ...channel,
        onEvent: (event, turn) => {
          if (event.kind === 'text' || event.kind === 'tool' || (event.kind === 'final' && !!event.text?.trim())) {
            nativeProducedOutput = true
          }
          channel.onEvent(event, turn)
        }
      }
    : channel
  const startSession = (promptText: string, forkSid: string | undefined, turnRecord: TurnRecord, events: BackendSessionEvents) => ports.launchSession(claim, {
    task, me, backend, mcpEndpoint, extraMcpServers, events,
    prompt: promptText,
    systemPrompt: effectiveNativeSystemPrompt,
    cwdTask: launchTask,
    thinking: effectiveThinking,
    // 自动重试第 1 次保留 sessionId 续跑；分叉任务首回合走 forkFromSessionId，两者互斥
    resumeSessionId: task.sessionId || undefined,
    forkFromSessionId: forkSid,
    turn: turnRecord,
    timeout: progress.sentinel.timeout
  })
  let session: BackendSession
  try {
    ports.runtimeStatus?.setPhase(taskId, 'starting', { runId: claim.runId, detail: `启动 ${backend.id} 会话` })
    session = await startSession(launchPrompt, usedNativeFork ? task.forkFromSessionId : undefined, progress.firstTurnState.turnRecord, attemptEvents)
  } catch (err) {
    if (!usedNativeFork || !ports.isCurrentRun(claim)) throw err
    if (nativeProducedOutput || !canReplayTurn(err)) {
      throw Object.assign(new Error(err instanceof Error ? err.message : String(err), { cause: err }), {
        delivery: nativeProducedOutput ? 'accepted' : 'uncertain'
      })
    }
    usedNativeFork = false
    const reason = err instanceof Error ? err.message : String(err)
    ports.note(taskId, `⚠ 原生会话 Fork 失败（${reason.slice(0, 160)}），已自动回退为上下文快照模式启动`, runCondition(claim))
    ports.store.updateIf(taskId, runCondition(claim), { forkMode: 'snapshot', forkFromSessionId: undefined })
    ports.pushTask(taskId)
    progress.firstTurnState = run.openFirstTurn()
    progress.state.firstTurnPromise = progress.firstTurnState.turnPromise
    const fallbackPrompt = buildSnapshotTaskPrompt() + runRecoveryNotice
    session = await startSession(fallbackPrompt, undefined, progress.firstTurnState.turnRecord, channel)
  }
  if (usedNativeFork && session.sessionId) {
    ports.note(taskId, `🔀 已从「${sourceLabel}」原生 Fork 新会话（原会话未受影响）`, runCondition(claim))
  }
  if (!await ports.bindSession(claim, { session, router: run.router, generation: runGen, workdir: launchTask.workdir })) {
    if (!ports.isCurrentRun(claim)) {
      progress.state.benign = true
      ctx.interrupted = { reason: '会话绑定失败：执行已换手' }
      return
    }
    throw new Error('会话绑定失败：执行归属已变化')
  }
  // P-2：会话启动成功后立即提交恢复收编（若启动期间首个 MCP 工具已触发，此处幂等跳过）
  ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
  ports.runtimeStatus?.setPhaseIf(
    taskId,
    (cur) => !cur || cur.group === 'prepare',
    'thinking',
    { runId: claim.runId, clearReply: true }
  )
  progress.state.session = session
}

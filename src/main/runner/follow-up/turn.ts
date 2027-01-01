// 续聊回合：守卫、副本预落盘、思考强度、集成基线与会话取舍，然后走内存会话或重建。
import type { TriageAssessResult } from '../../../shared/triage'
import type { ThinkingLevel } from '../../../shared/types'
import { isOfficeTask } from '../../agent-sessions'
import { buildFeedbackCopyMarkdown } from '../../execution/feedback-store'
import { runCondition, runIdentity } from '../../execution/identity'
import { sameWorktreePath } from '../../git'
import { teamCollabLaunchChannelRejection, teamCollabPrincipalKind } from '../../team-collab/baseline'
import { resolveStaticThinking, THINKING_LABEL } from '../thinking'
import type { LateDelivery } from './late-delivery'
import { runLiveTurn } from './live-turn'
import type { FollowUpPorts, FollowUpTurnPorts } from './ports'
import { runResumeTurn } from './resume-turn'
import type { AbortIfInactive, ClaimedFollowUp, FailFollowUp, FollowUpTurnResult } from './state'

/** 归属与会议守卫 */
function createAbortIfInactive(ports: FollowUpTurnPorts, follow: ClaimedFollowUp): AbortIfInactive {
  const { taskId, task, claim } = follow
  // 归属与会议守卫拆开裁决：归属已换手 = 本次追问失效（不动替换执行）；仍是本 claim
  // 但会议已停止 = 必须显式收口（关会话 + 落失败终态），否则任务永久滞留 running。
  return async () => {
    if (ports.shuttingDown || !ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效' }
    if (!ports.meetingGuardAllows(ports.store.get(taskId) ?? task)) {
      await ports.closeSession(taskId, runIdentity(claim))
      ports.failTask(taskId, '会议执行已终止', claim)
      ports.pushTask(taskId)
      return { ok: false, error: '会议执行已终止' }
    }
    return null
  }
}

export async function runFollowUpTurn(
  allPorts: Pick<FollowUpPorts, 'turn' | 'live' | 'resume' | 'runtimeStatus'>,
  follow: ClaimedFollowUp,
  late: LateDelivery,
  failFollowUp: FailFollowUp
): Promise<FollowUpTurnResult> {
  const ports = allPorts.turn.runtimeStatus ? allPorts.turn : { ...allPorts.turn, runtimeStatus: allPorts.runtimeStatus }
  const livePorts = allPorts.live.runtimeStatus ? allPorts.live : { ...allPorts.live, runtimeStatus: allPorts.runtimeStatus }
  const resumePorts = allPorts.resume.runtimeStatus ? allPorts.resume : { ...allPorts.resume, runtimeStatus: allPorts.runtimeStatus }
  const { taskId, task, message, opts, backend, hostCtx, claim } = follow
  const me = hostCtx.me
  const abortIfInactive = createAbortIfInactive(ports, follow)
  const initialAbort = await abortIfInactive()
  if (initialAbort) return initialAbort
  // 联合攻坚真实协作主体（root/captain）续聊通道硬闸：必须可续聊后端 + 实际 MCP transport，
  // 端点有效性由 live/resume 段的 prepareMcpEndpoint 继续把关；不许静默回退 prompt，普通任务不适用。
  const collabPrincipal = teamCollabPrincipalKind(ports.store.get(taskId) ?? task)
  const collabChannelRejection = teamCollabLaunchChannelRejection(collabPrincipal, backend, hostCtx.transport)
  if (collabChannelRejection) {
    ports.failTask(taskId, collabChannelRejection, claim)
    ports.pushTask(taskId)
    return { ok: false, error: collabChannelRejection }
  }
  // 预落盘候选迟到调查的无损副本（纯幂等，不提前盖戳/领证），供发送前零 await 同步装配使用
  const latestTaskForCopies = ports.store.get(taskId) ?? task
  const candidateLate = ports.undeliveredInvestigations(latestTaskForCopies).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  if (candidateLate.length) {
    const isReadOnlyHost = hostCtx.readOnlyWorkspace
    for (const child of candidateLate) {
      const worker = ports.workerNameOf(child)
      const rawText = ports.lateInvestigationRawText(child)
      const copyRace = await ports.raceFollowUpPrep(claim, ports.persistFeedbackCopy({
        sourceTaskId: child.id,
        workdir: child.workdir || latestTaskForCopies.workdir,
        readOnlyWorkspace: isReadOnlyHost,
        markdown: buildFeedbackCopyMarkdown({
          kind: 'investigate',
          sourceTaskId: child.id,
          title: child.title,
          worker,
          status: child.status,
          runId: child.runId,
          finishedAt: child.endedAt ?? Date.now(),
          body: rawText
        })
      }))
      if (!copyRace.ok) return { ok: false, error: '回合已失效' }
      if (copyRace.value) late.rememberCopy(child.id, copyRace.value)
      const afterCopyAbort = await abortIfInactive()
      if (afterCopyAbort) return afterCopyAbort
    }
  }
  // 追问思考强度解析：显式传入 > doom-loop 待消费升档 > 后台静默分诊（auto + per-turn） > 沿用原档
  let resolvedFollowUpThinking: ThinkingLevel | undefined = opts?.thinking
  if (resolvedFollowUpThinking) {
    ports.taskScopes.of(taskId).doomEscalated = false
    ports.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}${opts?.thinkingReason ? `（${opts.thinkingReason}）` : ''}`, runCondition(claim))
  } else if (ports.takeDoomEscalation(taskId)) {
    resolvedFollowUpThinking = resolveStaticThinking(ports.store.get(taskId) ?? task, me)
  } else if (!opts?.skipTriage && !opts?.meetingTurn && !isOfficeTask(task) && !task.council && !task.consult && me?.thinking === 'auto' && backend.thinkingSwitchMode === 'per-turn' && ports.triageAssessor) {
    const latest = ports.store.get(taskId) ?? task
    let res: TriageAssessResult
    try {
      ports.runtimeStatus?.setPhase(taskId, 'triage', { runId: claim.runId, detail: '评估续聊思考强度' })
      const triageRace = await ports.raceFollowUpPrep(claim, ports.triageAssessor({
        prompt: message,
        agentId: latest.agentId,
        workdir: latest.workdir,
        kind: 'followup',
        currentThinking: latest.thinking
      }))
      if (!triageRace.ok) return { ok: false, error: '回合已失效' }
      res = triageRace.value
    } catch (err) {
      res = { ok: false, error: err instanceof Error ? err.message : String(err), fallback: 'medium' }
    }
    const afterTriageAbort = await abortIfInactive()
    if (afterTriageAbort) return afterTriageAbort
    if (res.ok) {
      resolvedFollowUpThinking = res.decision.level
      ports.store.updateIf(taskId, runCondition(claim), {
        thinking: resolvedFollowUpThinking,
        thinkingSource: 'triage',
        thinkingReason: res.decision.reason
      })
      ports.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}（分诊师：${res.decision.reason}）`, runCondition(claim))
      ports.pushTask(taskId)
    } else {
      resolvedFollowUpThinking = res.fallback
      const reason = res.error.slice(0, 120)
      ports.store.updateIf(taskId, runCondition(claim), {
        thinking: resolvedFollowUpThinking,
        thinkingSource: 'fallback',
        thinkingReason: reason
      })
      ports.note(taskId, `思考强度：${THINKING_LABEL[resolvedFollowUpThinking]}（分诊降级：${reason}）`, runCondition(claim))
      ports.pushTask(taskId)
    }
  } else {
    resolvedFollowUpThinking = resolveStaticThinking(ports.store.get(taskId) ?? task, me)
  }
  // 1) 内存会话健在：直接续聊（核验既有托管集成树并在需要时按需物化独立集成分支，无法物化时 fail-closed 绝不在错误基线上执行）
  ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '核验集成工作树基线并刷新上下文' })
  const baselineRace = await ports.raceFollowUpPrep(claim, ports.ensureTaskIntegrationBaseline(taskId, ports.store.get(taskId) ?? task, claim))
  if (!baselineRace.ok) return { ok: false, error: '回合已失效' }
  const baseline = baselineRace.value
  if (!baseline.ok) {
    if (baseline.staleRun || !ports.isCurrentRun(claim)) return { ok: false, error: '回合已失效' }
    ports.failTask(taskId, baseline.error, claim)
    ports.pushTask(taskId)
    return { ok: false, error: baseline.error }
  }
  const afterBaselineAbort = await abortIfInactive()
  if (afterBaselineAbort) return afterBaselineAbort
  const activeTask = baseline.task
  const materializedIntegrationTree = baseline.materialized
  for (const refresh of ports.contextRefreshes(activeTask)) {
    const race = await ports.raceFollowUpPrep(claim, refresh())
    if (!race.ok) return { ok: false, error: '回合已失效' }
    const afterRefreshAbort = await abortIfInactive()
    if (afterRefreshAbort) return afterRefreshAbort
  }
  let liveSession = ports.kernel.sessionOf(taskId)
  // M2 会话绑定工作目录：内存会话跑在安装时的 cwd 上。集成后续链换基线
  // （task.workdir 指向集成分支的托管 worktree）后，直续会把追问跑回旧目录、
  // 拿旧基线重复劳动——强制丢弃内存会话走 resume 重建（新连接以新 workdir 启动，
  // 会话内容经 sessionId 恢复；detach 保证 provider 会话不被销毁）。
  const liveWorkdir = ports.kernel.workdirOf(taskId)
  // 换基线判定按别名折叠等价（与 git.ts 路径键同源）：同一目录的大小写/盘符别名写法
  // 不是换基线，误判会每次追问都丢弃内存会话走 resume 重建（白丢会话上下文）
  if (liveSession && (materializedIntegrationTree || (activeTask.workdir && liveWorkdir && !sameWorktreePath(liveWorkdir, activeTask.workdir)))) {
    ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '切换工作目录，重建后端会话' })
    await ports.closeSession(taskId, runIdentity(claim), true)
    liveSession = undefined
    const afterRebaseCloseAbort = await abortIfInactive()
    if (afterRebaseCloseAbort) return afterRebaseCloseAbort
  }
  // 连接无法证明新回合的归属（没有回合标识且上一回合归属已不可信）：不复用，
  // 关掉它走下面的 resume 重建——隔离连接 + 恢复，而不是猜回调属于谁。
  if (liveSession && !ports.sessionMayOpenNewTurn(liveSession)) {
    ports.runtimeStatus?.setPhase(taskId, 'preparing', { runId: claim.runId, detail: '重置隔离会话后恢复续聊' })
    await ports.closeSession(taskId, runIdentity(claim), true)
    liveSession = undefined
    const afterIsolationCloseAbort = await abortIfInactive()
    if (afterIsolationCloseAbort) return afterIsolationCloseAbort
  }
  const turn = { abortIfInactive, late, activeTask, thinking: resolvedFollowUpThinking }
  const resume = () => runResumeTurn(resumePorts, follow, turn)
  if (liveSession) return await runLiveTurn(livePorts, follow, { ...turn, failFollowUp }, liveSession, resume)
  return await resume()
}

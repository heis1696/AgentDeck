// 脑内会议：回合末等待本次召集的会议出纪要，并把各成员全文经统一回灌管线送回。
import { turnErrorWithReason, type BackendSession } from '../../backends/types'
import { buildCouncilFeedbackPlan, type CouncilFeedbackSectionSpec } from '../../execution/feedback-pipeline'
import type { FeedbackReport } from '../../execution/feedback-store'
import { runCondition, type RunClaim } from '../../execution/identity'
import type { InnerCouncilService } from '../../inner-council'
import type { CouncilTurnPorts } from './ports'

export class CouncilTurn {
  constructor(private readonly ports: CouncilTurnPorts) {}

  async resolvePendingCouncilsTurn(
    taskId: string,
    session: BackendSession,
    claim: RunClaim
  ): Promise<{ handled: boolean; response?: string; delegationText?: string }> {
    if (!this.ports.innerCouncil() || !this.ports.mcpServer.hasRun(taskId, claim.runId)) {
      return { handled: false }
    }
    const councilIds = this.ports.mcpServer.drainCouncils(taskId, claim.runId)
    if (!councilIds.length) return { handled: false }
    const expected = runCondition(claim)
    this.ports.note(taskId, `🧠 等待 ${councilIds.length} 场脑内会议完成…`, expected)
    const settledCouncils: Array<NonNullable<Awaited<ReturnType<InnerCouncilService['awaitCouncil']>>>> = []
    for (let ci = 0; ci < councilIds.length; ci++) {
      const cid = councilIds[ci]
      const remaining = councilIds.length - ci
      let settled: Awaited<ReturnType<InnerCouncilService['awaitCouncil']>> | undefined
      try {
        this.ports.suspendForWait(taskId, claim, {
          reason: 'council',
          waitingCount: remaining,
          targetId: cid,
          detail: `等待脑内会议（${cid}）纪要（剩余 ${remaining} 场）`
        })
        settled = await this.ports.innerCouncil()!.awaitCouncil(cid, () => this.ports.isCurrentRun(claim))
      } finally {
        await this.ports.resumeFromWait(taskId, claim)
      }
      if (!this.ports.isCurrentRun(claim)) return { handled: false }
      if (settled) {
        settledCouncils.push(settled)
      } else {
        // 活跃父任务绝不静默跳过已召集的脑内会议（等待触顶或异常均须明确告知未确认）
        const nowTs = Date.now()
        const parentTask = this.ports.store.get(taskId)
        settledCouncils.push({
          id: cid,
          parentTaskId: taskId,
          leaderName: this.ports.team().find((a) => a.id === parentTask?.agentId)?.name ?? '',
          workdir: parentTask?.workdir ?? '',
          topic: `脑内会议（${cid}）`,
          context: '',
          plannedRounds: 1,
          currentRound: 1,
          status: 'failed',
          members: [],
          createdAt: nowTs,
          updatedAt: nowTs,
          error: '脑内会议未能产出纪要（可能已达等待总上限或编排异常，仍在运行的参会任务未被取消），请基于现有信息自行判断。'
        })
      }
    }
    if (!settledCouncils.length) return { handled: false }
    const task = this.ports.store.get(taskId)
    const liveBackend = task ? this.ports.backendOf(task.backend) : undefined
    const host = task && liveBackend ? this.ports.resolveHostContext(task, liveBackend) : null
    const canDispatchWorker = host?.roleKind === 'leader' && (host.subs.length > 0)
    const runState = this.ports.ensureRunFeedbackState(claim)
    const transport: 'mcp' | 'prompt' = this.ports.mcpServer.hasRun(taskId, claim.runId) ? 'mcp' : 'prompt'
    const allRegisteredReports: FeedbackReport[] = []
    const councilSpecs: CouncilFeedbackSectionSpec[] = []

    for (const settled of settledCouncils) {
      const rawMembers = this.ports.innerCouncil()!.getRawMemberOutputs(settled.id)
      const memberSpecs: CouncilFeedbackSectionSpec['members'] = []
      for (const m of rawMembers) {
        let round1Report: FeedbackReport | undefined
        let round2Report: FeedbackReport | undefined
        if (m.round1?.fullText?.trim()) {
          round1Report = runState.registry.registerCouncilReport({
            sourceTaskId: m.taskId,
            ...(m.round1.runId ? { sourceRunId: m.round1.runId } : {}),
            councilId: settled.id,
            memberIdx: m.memberIdx,
            round: 1,
            title: `脑内会议(${m.name}) · 第 1 轮：${settled.topic}`,
            worker: m.name,
            status: m.round1.status,
            fullText: m.round1.fullText,
            ...(m.round1.copyPath ? { copyPath: m.round1.copyPath } : {}),
            ...(m.round1.copyAbsPath ? { copyAbsPath: m.round1.copyAbsPath } : {}),
            ...(m.round1.copyLocation ? { copyLocation: m.round1.copyLocation } : {})
          })
          allRegisteredReports.push(round1Report)
        }
        if (m.round2?.fullText?.trim()) {
          round2Report = runState.registry.registerCouncilReport({
            sourceTaskId: m.taskId,
            ...(m.round2.runId ? { sourceRunId: m.round2.runId } : {}),
            councilId: settled.id,
            memberIdx: m.memberIdx,
            round: 2,
            title: `脑内会议(${m.name}) · 第 2 轮：${settled.topic}`,
            worker: m.name,
            status: m.round2.status,
            fullText: m.round2.fullText,
            ...(m.round2.copyPath ? { copyPath: m.round2.copyPath } : {}),
            ...(m.round2.copyAbsPath ? { copyAbsPath: m.round2.copyAbsPath } : {}),
            ...(m.round2.copyLocation ? { copyLocation: m.round2.copyLocation } : {})
          })
          allRegisteredReports.push(round2Report)
        }
        const round2FailedNote = m.round2 && m.round2.status === 'failed'
          ? (m.round2.error || m.error || '第 2 轮交叉质询失败，已保留第 1 轮独立观点')
          : undefined
        memberSpecs.push({
          name: m.name,
          backend: m.backend,
          status: m.status,
          ...(m.error ? { error: m.error } : {}),
          ...(round1Report ? { round1Report } : {}),
          ...(round2Report ? { round2Report } : {}),
          ...(round2FailedNote ? { round2FailedNote } : {})
        })
      }
      councilSpecs.push({
        councilId: settled.id,
        topic: settled.topic,
        plannedRounds: settled.plannedRounds,
        status: settled.status === 'done' || settled.status === 'cancelled' || settled.status === 'failed' ? settled.status : 'done',
        canDispatchWorker,
        members: memberSpecs
      })
    }

    const pipeline = this.ports.createFeedbackPipeline(taskId, session, claim)
    const plan = buildCouncilFeedbackPlan(councilSpecs, transport)
    this.ports.runtimeStatus?.setPhase(taskId, 'delivering_feedback', {
      runId: claim.runId,
      detail: '回灌脑内会议纪要，等待领队继续',
      afterReply: true
    })
    const delivered = await pipeline.deliver({
      channel: 'council',
      boundaryText: host?.roleKind === 'leader' ? '脑内会议纪要已回灌，等待领队继续' : '脑内会议纪要已回灌，等待继续',
      reports: allRegisteredReports,
      ...plan,
      requestKey: councilIds.join('\n'),
      onCommitted: () => { runState.budget.councilCount += settledCouncils.length }
    })
    if (!this.ports.isCurrentRun(claim)) return { handled: false }
    if (!delivered.ok) throw turnErrorWithReason(delivered.error || '脑内会议纪要回灌回合失败', delivered.endReason)
    if (delivered.deduplicated || delivered.recovered) return { handled: false }
    return {
      handled: true,
      response: delivered.response ?? '',
      delegationText: delivered.delegationText ?? ''
    }
  }
}

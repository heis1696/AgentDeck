// 1v1 专项咨询的回合执行与回复回灌。
import type { ConsultMode } from '../../../shared/consult'
import { DEFAULT_CONSULT_CONFIRM_SECONDS, DEFAULT_MAX_CONSULTS_PER_TASK } from '../../../shared/consult'
import { turnErrorWithReason, type BackendSession, type BackendTurnEndReason } from '../../backends/types'
import type { ConsultCall } from '../../collab-types'
import { buildConsultFeedbackPlan, type ConsultFeedbackEntry } from '../../execution/feedback-pipeline'
import type { FeedbackReport } from '../../execution/feedback-store'
import { feedbackDigest } from '../../execution/feedback-journal'
import type { RunClaim } from '../../execution/identity'
import type { ConsultTurnPorts } from './ports'

export class ConsultTurn {
  constructor(private readonly ports: ConsultTurnPorts) {}

  /** 统一咨询回灌投递：在 RunFeedbackState.registry 登记短别名 cns_<n>_r<round>，经 FeedbackPipeline 防爆窗/无损落盘/锚点送达 */
  private async deliverConsultFeedback(
    taskId: string,
    session: BackendSession,
    answers: Array<{
      from: string
      text: string
      fullText?: string
      childTaskId?: string
      sourceRunId?: string
      consultId?: string
      round?: number
      skipped?: boolean
      copyPath?: string
      copyAbsPath?: string
      copyLocation?: 'repo' | 'userdata'
    }>,
    claim: RunClaim,
    requestKey: string
  ): Promise<{ ok: boolean; response: string; delegationText: string; noTurn?: boolean; error?: string; endReason?: BackendTurnEndReason }> {
    const runState = this.ports.ensureRunFeedbackState(claim)
    const transport: 'mcp' | 'prompt' = this.ports.mcpServer.hasRun(taskId, claim.runId) ? 'mcp' : 'prompt'
    const entries: ConsultFeedbackEntry[] = []
    const registeredReports: FeedbackReport[] = []
    for (const answer of answers) {
      if (answer.skipped) {
        entries.push({
          from: answer.from,
          consultId: answer.consultId,
          round: answer.round,
          skipped: true,
          skippedText: answer.text
        })
        continue
      }
      const rawFullText = (answer.fullText ?? answer.text).trim()
      const report = runState.registry.registerConsultReport({
        sourceTaskId: answer.childTaskId ?? '',
        ...(answer.sourceRunId ? { sourceRunId: answer.sourceRunId } : {}),
        ...(answer.consultId ? { consultId: answer.consultId } : {}),
        round: answer.round ?? 1,
        title: `咨询 · ${answer.from}`,
        worker: answer.from,
        status: 'done',
        fullText: rawFullText || '（对方未返回文字意见）',
        ...(answer.copyPath ? { copyPath: answer.copyPath } : {}),
        ...(answer.copyAbsPath ? { copyAbsPath: answer.copyAbsPath } : {}),
        ...(answer.copyLocation ? { copyLocation: answer.copyLocation } : {})
      })
      registeredReports.push(report)
      entries.push({
        from: answer.from,
        consultId: answer.consultId,
        round: answer.round,
        skipped: false,
        report
      })
    }
    const pipeline = this.ports.createFeedbackPipeline(taskId, session, claim)
    const plan = buildConsultFeedbackPlan(entries, transport)
    this.ports.runtimeStatus?.setPhase(taskId, 'delivering_feedback', {
      runId: claim.runId,
      detail: '回灌咨询回复，等待领队继续',
      afterReply: true
    })
    const result = await pipeline.deliver({
      channel: 'consult',
      requestKey,
      boundaryText: '咨询回复已回灌，等待继续',
      reports: registeredReports,
      ...plan,
      onCommitted: () => { runState.budget.consultRounds++ }
    })
    return {
      ok: result.ok,
      response: result.response ?? '',
      delegationText: result.delegationText ?? '',
      noTurn: result.deduplicated || result.recovered,
      ...(result.error ? { error: result.error } : {}),
      ...(result.endReason ? { endReason: result.endReason } : {})
    }
  }

  /** 执行单批 1v1 专项咨询（ConsultService 确认与子单 / 兼容旧 onConsult 钩子）并经统一管线回灌 */
  async executeConsultCalls(
    taskId: string,
    session: BackendSession,
    rawCalls: readonly ConsultCall[],
    consultMode: ConsultMode,
    consultDepth: number,
    claim: RunClaim
  ): Promise<{ handled: boolean; response: string; delegationText: string }> {
    const seen = new Set<string>()
    const calls = rawCalls.filter((call) => {
      const key = `${call.to}\n${call.consultId ?? ''}\n${call.prompt}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!calls.length) return { handled: false, response: '', delegationText: '' }
    let answers: Array<{
      from: string
      text: string
      fullText?: string
      childTaskId?: string
      sourceRunId?: string
      consultId?: string
      round?: number
      skipped?: boolean
      copyPath?: string
      copyAbsPath?: string
      copyLocation?: 'repo' | 'userdata'
    }> = []
    if (this.ports.consultService()) {
      const svc = this.ports.consultService()!
      const task = this.ports.store.get(taskId)
      const syncConsultPhase = () => {
        if (!this.ports.isCurrentRun(claim)) return
        const recs = svc.list(taskId)
        const pendingRecs = recs.filter((r) => r.status === 'pending_confirm')
        const runningRecs = recs.filter((r) => r.status === 'running')
        const pendingBatch = svc.listPendingBatches().find((b) => b.parentTaskId === taskId)
        if (pendingBatch) {
          const firstPendingRec = pendingRecs[0]
          this.ports.runtimeStatus?.setPhase(taskId, 'waiting_consult_confirm', {
            runId: claim.runId,
            detail: `等待确认 ${pendingBatch.items.length} 项专项咨询`,
            blocker: {
              kind: 'consult',
              label: '等待专项咨询确认',
              count: pendingBatch.items.length,
              ...(firstPendingRec ? { targetId: firstPendingRec.id } : {})
            },
            afterReply: true
          })
          return
        }
        if (runningRecs.length > 0) {
          const first = runningRecs[0]
          this.ports.runtimeStatus?.setPhase(taskId, 'waiting_consult', {
            runId: claim.runId,
            detail: `等待专员 ${first.targetAgentName} 回复`,
            blocker: { kind: 'consult', label: `等待专员 ${first.targetAgentName} 回复`, count: runningRecs.length, targetId: first.id },
            afterReply: true
          })
        } else if (pendingRecs.length > 0) {
          const first = pendingRecs[0]
          this.ports.runtimeStatus?.setPhase(taskId, 'waiting_consult_confirm', {
            runId: claim.runId,
            detail: `等待确认咨询 ${first.targetAgentName}`,
            blocker: { kind: 'consult', label: '等待专项咨询确认', count: pendingRecs.length, targetId: first.id },
            afterReply: true
          })
        }
      }
      let syncTimer: ReturnType<typeof setInterval> | undefined
      try {
        this.ports.suspendForWait(taskId, claim, { reason: 'consult', waitingCount: calls.length })
        if (consultMode === 'confirm') {
          this.ports.runtimeStatus?.setPhase(taskId, 'waiting_consult_confirm', {
            runId: claim.runId,
            detail: `等待确认 ${calls.length} 项专项咨询`,
            blocker: { kind: 'consult', label: '等待专项咨询确认', count: calls.length },
            afterReply: true
          })
        }
        syncTimer = setInterval(syncConsultPhase, 200)
        syncTimer.unref?.()
        queueMicrotask(syncConsultPhase)
        answers = await svc.executeBatch({
          sourceTaskId: taskId,
          sourceRunId: claim.runId,
          sourceOwnerToken: claim.owner?.instance,
          sourceAgentId: task?.agentId,
          isCallerActive: () => this.ports.isCurrentRun(claim),
          calls,
          consultMode,
          confirmSeconds: this.ports.opts().consultConfirmSeconds ?? DEFAULT_CONSULT_CONFIRM_SECONDS,
          maxConsultsPerTask: this.ports.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK,
          isStillActive: () => this.ports.isCurrentRun(claim)
        })
      } finally {
        if (syncTimer) clearInterval(syncTimer)
        await this.ports.resumeFromWait(taskId, claim)
      }
      if (!this.ports.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
    } else {
      for (const call of calls) {
        if (!this.ports.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
        const answer = await this.ports.consult({ sourceTaskId: taskId, call, depth: consultDepth })
        if (!this.ports.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
        if (answer?.trim()) answers.push({ from: call.to, text: answer.trim(), fullText: answer.trim() })
      }
    }
    if (!answers.length) return { handled: false, response: '', delegationText: '' }
    const requestKey = feedbackDigest(calls.map(call => [call.to, call.consultId, call.prompt]))
    const delivered = await this.deliverConsultFeedback(taskId, session, answers, claim, requestKey)
    if (!this.ports.isCurrentRun(claim)) return { handled: false, response: '', delegationText: '' }
    if (!delivered.ok) throw turnErrorWithReason(delivered.error || '咨询回灌回合失败', delivered.endReason)
    if (delivered.noTurn) return { handled: false, response: '', delegationText: '' }
    return {
      handled: true,
      response: delivered.response,
      delegationText: delivered.delegationText
    }
  }
}

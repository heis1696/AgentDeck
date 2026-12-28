// 协作类工具的宿主侧：阶段接力校验与留痕、施工计划登记、咨询/调查/借调卡片、脑内会议召集。
import type { ProtocolActionData } from '../../../shared/types'
import type { RelayPlanCall } from '../../../shared/relay-progress'
import type { ConsultService } from '../../consult-service'
import type { RunClaim } from '../../execution/identity'
import { isUnresolvedTransferredDelivery } from '../../delivery-handoff'
import { checkRelayAdvance } from '../../relay-admission'
import { relayHold } from '../../relay-gate'
import { hasPendingRelayInput } from '../../relay-safety'
import { relayEligible } from '../../relay-archive'
import { findHandoffSuccessor, repeatsHandoffPhase } from '../../handoff'
import type { InnerCouncilService } from '../../inner-council'
import type { McpRunBinding } from '../../mcp-delegation-server'
import { registerRelayPlan as registerRelayPlanOnTask } from '../../relay-plan'
import { relayConclusionTimelineText } from '../../relay-conclusion'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { RunScopes } from '../scopes'
import type { McpBindingContext } from './context'

export interface RelayPorts {
  /** 含 transaction：施工计划登记受理即原子落盘（runMcpBinding 与 sidecar 共用同一实现） */
  readonly store: Pick<TaskStore, 'get' | 'list' | 'transaction'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly runScopes: Pick<RunScopes, 'of'>
  relayBusy?(id: string): boolean
  flushRelayEvents?(id: string): boolean
  isCurrentRun(claim: RunClaim): boolean
  readonly consultService: ConsultService | null
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
}

export interface CouncilBorrowPorts {
  readonly innerCouncil: InnerCouncilService | null
  isCurrentRun(claim: RunClaim): boolean
  opts(): { maxCouncilsPerTask?: number; maxCouncilMembers?: number }
  emitProtocolAction(taskId: string, action: ProtocolActionData, text: string, expected?: TaskExpectation): void
}

export function createRelayHandlers(
  ctx: McpBindingContext,
  ports: RelayPorts
): Pick<McpRunBinding, 'validateHandoff' | 'onHandoff' | 'registerRelayPlan' | 'onConsult' | 'onInvestigate' | 'onConcludeRelay'> {
  const { taskId, claim, expected } = ctx
  return {
    registerRelayPlan: (call: RelayPlanCall) => {
      // 受理即事务落盘（不等回合收尾）：原子校验最新状态与运行身份后更新 {continuousRelay, relayPlans}
      const result = registerRelayPlanOnTask(ports.store, { taskId, runId: claim.runId, call })
      return result.ok
        ? { ok: true, ...(result.deduped ? { deduped: true } : {}), version: result.version ?? 0 }
        : { ok: false as const, error: result.error ?? '施工计划未登记。' }
    },
    validateHandoff: (call) => {
      if (!ports.isCurrentRun(claim) || ports.flushRelayEvents?.(taskId) === false) {
        return { ok: false, error: '运行已失效或最新事件尚未保存，未登记接力' }
      }
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const current = ports.store.get(taskId)
      if (!current || current.parentTaskId || !current.issueId) {
        return { ok: false, error: '当前任务不支持阶段接力' }
      }
      const existing = findHandoffSuccessor(ports.store.list(), current)
      if (!existing && (current.relayControl === 'stop' || current.relayControl === 'pause' || current.deliveryTransferToTaskId)) {
        return { ok: false, error: '当前执行已转接或用户已要求暂停、停止，不能接力' }
      }
      const blocked = !existing && checkRelayAdvance(ports.store, current, call.brief, expected, call.mode, ports.relayBusy)
      if (blocked) {
        ports.runScopes.of(taskId, claim.runId).relayRejected = true
        return { ok: false, error: blocked }
      }
      if (!existing && call.mode !== 'context' && repeatsHandoffPhase(current, call.brief)) {
        ports.runScopes.of(taskId, claim.runId).relayRejected = true
        return { ok: false, error: '简报仍指向当前阶段，不能重复交接同一阶段；请在当前会话继续处理或等待用户回复。' }
      }
      if (!existing && relayEligible(current)) {
        return ports.store.transaction(tx => {
          const live = tx.get(taskId)
          if (!live || live.status !== 'running' || live.runId !== claim.runId || live.parked
            || live.requestSpanId !== current.requestSpanId || live.relayProgress?.requirementVersion !== current.relayProgress?.requirementVersion || live.deliveryTransferToTaskId
            || live.relayControl === 'pause' || live.relayControl === 'stop' || hasPendingRelayInput(live)
            || relayHold(tx.list(), taskId) || findHandoffSuccessor(tx.list(), live)) return { ok: false, error: '接力来源已变化，请核对当前任务与用户输入' }
          if (live.deliveryIntegrationNeedsReview || tx.list().some(c => c.deliveryHandoff?.ownerTaskId === taskId && isUnresolvedTransferredDelivery(c))) {
            return { ok: false, error: '请先核实转接交付及集成状态，再发起接力' }
          }
          const relayIntent = { runId: claim.runId, at: Date.now(), brief: call.brief, start: call.start, mode: call.mode, requirementVersion: live.relayProgress?.requirementVersion }
          return tx.update(taskId, { relayIntent }, expected) ? { ok: true } : { ok: false, error: '接力登记失败' }
        })
      }
      return { ok: true }
    },
    onHandoff: (call) => {
      if (!ports.isCurrentRun(claim)) return
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'continue',
          ...(call.mode ? { mode: call.mode } : {}),
          start: call.start,
          brief: call.brief,
          ...(call.thinking ? { thinking: call.thinking } : {})
        },
        `${call.mode === 'context' ? '同阶段续做' : '阶段接力'}（${call.start === 'parked' ? '等你启动' : '自动开始'}）`,
        expected
      )
    },
    onConsult: (call) => {
      if (!ports.isCurrentRun(claim)) return
      // 新版 ConsultService 会在创建/续聊 ConsultRecord 后发射携带 consultId 的协议动作，避免重复卡片
      if (ports.consultService) return
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'consult',
          to: call.to,
          ...(call.reason ? { reason: call.reason } : {}),
          prompt: call.prompt
        },
        `咨询队长 → ${call.to}${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
        expected
      )
    },
    onInvestigate: (call) => {
      if (!ports.isCurrentRun(claim)) return
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'investigate',
          to: call.to,
          ...(call.reason ? { reason: call.reason } : {}),
          prompt: call.prompt,
          ...(call.thinking ? { thinking: call.thinking } : {})
        },
        `只读调查 → ${call.to}${call.reason ? `（${call.reason}）` : ''}：${call.prompt.slice(0, 80).replace(/\n/g, ' ')}`,
        expected
      )
    },
    onConcludeRelay: (conclusion) => {
      if (!ports.isCurrentRun(claim)) return
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'conclude_relay',
          status: conclusion.status,
          summary: conclusion.summary,
          ...(conclusion.completedPhases?.length ? { completedPhases: conclusion.completedPhases } : {}),
          ...(conclusion.remainingPhases?.length ? { remainingPhases: conclusion.remainingPhases } : {})
        },
        relayConclusionTimelineText(conclusion),
        expected
      )
    }
  }
}

export function createCouncilBorrowHandlers(
  ctx: McpBindingContext,
  ports: CouncilBorrowPorts
): Pick<McpRunBinding, 'innerCouncil' | 'onBorrow'> {
  const { taskId, claim, expected } = ctx
  return {
    ...(ports.innerCouncil ? {
      innerCouncil: {
        convene: async (request) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
          const res = ports.innerCouncil!.startCouncil({
            parentTaskId: taskId,
            parentRunId: claim.runId,
            isParentActive: () => ports.isCurrentRun(claim),
            request,
            maxCouncilsPerTask: ports.opts().maxCouncilsPerTask,
            maxMembersPerCouncil: ports.opts().maxCouncilMembers
          })
          if (res.ok) {
            const c = res.council
            ports.emitProtocolAction(
              taskId,
              {
                kind: 'council',
                councilId: c.id,
                topic: c.topic,
                rounds: c.plannedRounds,
                members: c.members.map((m) => ({
                  name: m.name,
                  backend: m.backend,
                  rolePrompt: m.rolePrompt,
                  taskId: m.taskId
                }))
              },
              `🧠 发起脑内会议（${c.plannedRounds} 轮）：${c.topic} — 成员：${c.members.map((m) => m.name).join('、')}`,
              expected
            )
          }
          return res
        }
      }
    } : {}),
    onBorrow: (call, meta) => {
      if (!ports.isCurrentRun(claim)) return
      // 已是本 Issue 临时队员的免审批复用不发「待人工审批」卡（executeBatch 会直接落已批准留痕）
      if (meta?.reusedIssueGrant) return
      const modeLabel = call.mode === 'edit' ? '可改代码' : '只读'
      const reasonPart = call.reason ? `（${call.reason}）` : ''
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'borrow',
          to: call.to,
          mode: call.mode,
          prompt: call.prompt,
          ...(call.reason ? { reason: call.reason } : {}),
          ...(call.sparse ? { sparse: call.sparse } : {}),
          ...(call.thinking ? { thinking: call.thinking } : {}),
          status: 'pending_approval'
        },
        `🛂 申请编外借调 → ${call.to} [${modeLabel}]${reasonPart}（待人工审批）`,
        expected
      )
    }
  }
}

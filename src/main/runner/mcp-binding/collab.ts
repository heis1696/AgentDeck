// 协作类工具的宿主侧：阶段接力校验与留痕、咨询/调查/借调卡片、脑内会议召集。
import type { ProtocolActionData } from '../../../shared/types'
import type { ConsultService } from '../../consult-service'
import type { RunClaim } from '../../execution/identity'
import { findHandoffSuccessor, repeatsHandoffPhase } from '../../handoff'
import type { InnerCouncilService } from '../../inner-council'
import type { McpRunBinding } from '../../mcp-delegation-server'
import { relayConclusionTimelineText } from '../../relay-conclusion'
import type { TaskExpectation, TaskStore } from '../../store'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { RunScopes } from '../scopes'
import type { McpBindingContext } from './context'

export interface RelayPorts {
  readonly store: Pick<TaskStore, 'get' | 'list'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly runScopes: Pick<RunScopes, 'of'>
  /** 未配置 maxHandoffChain 时的默认上限 */
  readonly defaultMaxHandoffChain: number
  isCurrentRun(claim: RunClaim): boolean
  opts(): { maxHandoffChain?: number }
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
): Pick<McpRunBinding, 'validateHandoff' | 'onHandoff' | 'onConsult' | 'onInvestigate' | 'onConcludeRelay'> {
  const { taskId, claim, expected } = ctx
  return {
    validateHandoff: (call) => {
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const current = ports.store.get(taskId)
      if (!current || current.parentTaskId || !current.issueId) {
        return { ok: false, error: '当前任务不支持阶段接力' }
      }
      const existing = findHandoffSuccessor(ports.store.list(), current)
      if (!existing && repeatsHandoffPhase(current, call.brief)) {
        ports.runScopes.of(taskId, claim.runId).relayRejected = true
        return { ok: false, error: '简报仍指向当前阶段，不能重复交接同一阶段；请在当前会话继续处理或等待用户回复。' }
      }
      const chainLimit = ports.opts().maxHandoffChain ?? ports.defaultMaxHandoffChain
      const handoffCount = new Set(ports.store.list().filter((t) =>
        t.issueId === current.issueId && t.trigger === 'handoff' && t.status !== 'cancelled'
      ).map((t) => t.continuesFrom ?? t.id)).size
      if (!existing && handoffCount >= chainLimit) {
        ports.runScopes.of(taskId, claim.runId).relayRejected = true
        return { ok: false, error: `阶段接力已达上限（${chainLimit} 次），不能继续接力；请人工推进后续阶段。` }
      }
      return { ok: true }
    },
    onHandoff: (call) => {
      if (!ports.isCurrentRun(claim)) return
      ports.emitProtocolAction(
        taskId,
        {
          kind: 'continue',
          start: call.start,
          brief: call.brief,
          ...(call.thinking ? { thinking: call.thinking } : {})
        },
        `阶段接力（${call.start === 'parked' ? '等你启动' : '自动开始'}）`,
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

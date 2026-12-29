// 领队自主建队与评价调优端口。
import type { RunClaim } from '../../execution/identity'
import type { McpRunBinding } from '../../mcp-delegation-server'
import type { TaskExpectation } from '../../store'
import type { TeamEvolutionService } from '../../team-evolution'
import type { McpBindingContext } from './context'

export interface TeamEvolutionPorts {
  readonly teamEvolution: TeamEvolutionService | null
  isCurrentRun(claim: RunClaim): boolean
  opts(): { maxGlobalClonesPerLeader?: number; maxWorkspaceClonesPerLeader?: number }
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

export function createTeamEvolutionHandlers(ctx: McpBindingContext, ports: TeamEvolutionPorts): Pick<McpRunBinding, 'teamEvolution'> {
  const { taskId, claim, expected, getLiveContext } = ctx
  return {
    ...(ports.teamEvolution ? {
      teamEvolution: {
        getReviews: (workerQuery, scope) => {
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队，无法查询队员战绩' }
          const wsKey = scope === 'all' ? undefined : (live?.host.workspaceKey || undefined)
          return ports.teamEvolution!.getReviews(leaderId, workerQuery, wsKey)
        },
        cloneWorker: async (input) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
          const res = await ports.teamEvolution!.cloneWorker(leaderId, input, {
            workspaceKey: live?.host.workspaceKey || undefined,
            taskId,
            limits: {
              ...(ports.opts().maxGlobalClonesPerLeader !== undefined ? { maxGlobalClonesPerLeader: ports.opts().maxGlobalClonesPerLeader } : {}),
              ...(ports.opts().maxWorkspaceClonesPerLeader !== undefined ? { maxWorkspaceClonesPerLeader: ports.opts().maxWorkspaceClonesPerLeader } : {})
            }
          })
          if (res.ok) {
            ports.note(taskId, `🧬 Copy 派生专职队员：${res.worker.name}（${input.scope === 'workspace' ? '当前工作区专属' : '全局专职'} · 源自 ${input.from}）`, expected)
          }
          return res
        },
        tuneWorker: async (input) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
          const workspaceKey = live?.host.workspaceKey || undefined
          const res = await ports.teamEvolution!.proposeWorkerTune(leaderId, input, {
            taskId,
            workspaceKey,
            isCurrentRun: () => {
              if (!ports.isCurrentRun(claim)) return false
              const host = getLiveContext()?.host
              return host?.me?.id === leaderId && host.roleKind === 'leader' && (host.workspaceKey || undefined) === workspaceKey
            }
          })
          if (res.ok) {
            ports.note(taskId, `🛠️ 已提交「${res.workerName}」调优提案 ${res.proposalId}，尚未生效，待用户在 Agent 管理中确认保存。`, expected)
          }
          return res
        },
        retireWorker: async (workerQuery, reason) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
          const res = await ports.teamEvolution!.retireWorker(leaderId, workerQuery, { reason, taskId })
          if (res.ok) {
            ports.note(taskId, `👋 退役派生队员：${res.retiredName}${res.restoredPrototypes.length ? '（已自动恢复对应通用原型）' : ''}`, expected)
          }
          return res
        },
        togglePrototype: async (prototypeQuery, active) => {
          if (!ports.isCurrentRun(claim)) return { ok: false, error: '当前运行已失效' }
          const live = getLiveContext()
          const leaderId = live?.host.me?.id
          if (!leaderId) return { ok: false, error: '当前任务未绑定注册领队' }
          const res = await ports.teamEvolution!.togglePrototype(leaderId, prototypeQuery, active)
          if (res.ok) {
            ports.note(taskId, `${active ? '✅ 恢复启用' : '⏸️ 停用'}通用原型：${res.prototypeName}`, expected)
          }
          return res
        }
      }
    } : {})
  }
}

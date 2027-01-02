// MCP 只读上下文：initialize.instructions、agentdeck_context 快照、上级任务原文。
import { effectiveDelegateOwner } from '../../../shared/dispatch-identity'
import type { BrowserAgentController } from '../../../shared/browser/agent'
import { clampMaxCouncilMembers, DEFAULT_MAX_COUNCILS_PER_TASK } from '../../../shared/inner-council'
import { DEFAULT_MAX_BORROWS_PER_TASK } from '../../../shared/borrow'
import { DEFAULT_MAX_CONSULTS_PER_TASK } from '../../../shared/consult'
import type { Task } from '../../../shared/types'
import { isOfficeTask } from '../../agent-sessions'
import type { BorrowService } from '../../borrow-service'
import type { ConsultService } from '../../consult-service'
import { MAX_DEPTH } from '../../delegate'
import { contextAlertTier } from '../../../shared/context-usage'
import { findHandoffSuccessor } from '../../handoff'
import type { InnerCouncilService } from '../../inner-council'
import { readTextPage, type McpRunBinding } from '../../mcp-delegation-server'
import { buildHostFraming } from '../../prompts'
import type { TaskStore } from '../../store'
import type { TeamEvolutionService } from '../../team-evolution'
import { teamCollabRoleOf } from '../../prompts/team-collab'
import { buildTeamCollabView } from '../../team-collab/tools'
import { relayHold } from '../../relay-gate'
import { hasPendingRelayInput } from '../../relay-safety'
import type { DispatchRecovery } from '../dispatch-recovery'
import type { RunScopes, TaskScopes } from '../scopes'
import { stageLabelOf, type McpBindingContext, type McpHostContext, type StageLabelPorts } from './context'

export interface ContextSnapshotPorts extends StageLabelPorts {
  readonly store: Pick<TaskStore, 'get' | 'list'>
  readonly dispatchRecovery: Pick<DispatchRecovery, 'ensureRecoveryAdoptedForRun'>
  readonly taskScopes: Pick<TaskScopes, 'peek'>
  readonly runScopes: Pick<RunScopes, 'peek'>
  opts(): {
    autoMergeToBase?: boolean
    maxCouncilsPerTask?: number
    maxCouncilMembers?: number
    maxBorrowsPerTask?: number
    maxConsultsPerTask?: number
    rulesInjectMaxChars?: number
    browserAgentEnabled?: boolean
    browserAgentAllowUserTabs?: boolean
  }
  resolveDelegationBudget(taskId: string, runId: string, host: McpHostContext, task?: Task): {
    depth: number
    remainingRounds: number
    maxDepth: number
    spawnsSuspended: boolean
  }
  childFollowUpGate(child: Task): { ok: boolean; reason?: string }
  readableParentTasks(task: Task): McpHostContext['parents']
  /** 以下服务由 attach* 挂接，可能晚于构造：宿主以 getter 提供，一律在读取时现取 */
  readonly familyNotesPort: object | null
  readonly getSharedDir: (() => string) | null
  readonly teamEvolution: TeamEvolutionService | null
  readonly consultService: ConsultService | null
  readonly borrowService: BorrowService | null
  readonly innerCouncil: InnerCouncilService | null
  /** 内置可见浏览器控制器（未挂接时快照不返回 browser 字段、工具不暴露） */
  readonly browserController?: BrowserAgentController | null
}

export function createContextSnapshotHandlers(
  ctx: McpBindingContext,
  ports: ContextSnapshotPorts
): Pick<McpRunBinding, 'getInstructions' | 'getContextSnapshot' | 'readParentTask'> {
  const { taskId, claim, backend, sessionCollabProtocol, getLiveContext } = ctx
  return {
    getInstructions: () => {
      const live = getLiveContext()
      if (!live) return ''
      // systemPromptMode='native' 后端已通过原生系统提示拿到完整 Host Framing 与人设，
      // MCP initialize.instructions 只留一句索引指针，避免双份注入浪费首轮输入 token。
      if (live.host.sysMode === 'native') {
        return 'AgentDeck MCP 协作工具通道：完整平台角色、人设与工作区契约已通过原生系统提示注入；上下文压缩后可调用 agentdeck_context 取回实时权威状态。'
      }
      return buildHostFraming({
        agent: live.host.framingAgent,
        team: live.host.team,
        roleKind: live.host.roleKind,
        workspaceKind: live.host.workspaceKind,
        readOnlyWorkspace: live.host.readOnlyWorkspace,
        transport: 'mcp',
        canHandoff: live.host.canHandoff,
        canConcludeRelay: live.host.canConcludeRelay,
        canReadParentTask: !!live.host.parents,
        familyNotePermission: ports.familyNotesPort ? live.host.familyNotePermission : 'none',
        maxRounds: live.host.maxRounds,
        workspaceKey: live.host.workspaceKey,
        consultEnabled: live.host.canConsult,
        hasInvestigation: live.host.hasInvestigation,
        explicitConsultantsOnly: live.host.explicitConsultantsOnly,
        hasWorkspaceMemory: !!ports.getSharedDir && !!live.task.workdir.trim(),
        hasTeamEvolution: !!ports.teamEvolution,
        hasAskUser: live.host.transport === 'mcp' && backend.supportsResume && (live.host.roleKind === 'leader' || live.host.roleKind === 'solo') && !live.task.parentTaskId && !isOfficeTask(live.task) && !live.task.council && !live.task.consult,
        hasInnerCouncil: live.host.canConveneCouncil,
        hasBorrow: live.host.canBorrow,
        ...(ports.browserController && live.host.roleKind !== 'office' ? {
          hasBrowser: ports.opts().browserAgentEnabled !== false,
          browserReadOnly: Boolean(live.host.readOnlyWorkspace || live.host.roleKind === 'consult' || live.host.roleKind === 'council')
        } : {}),
        ...(live.host.extraSubs.length ? { extraSubordinates: live.host.extraSubs } : {}),
        userRules: live.host.activeRules,
        includePersona: true,
        largeRepoHint: ports.taskScopes.peek(taskId)?.largeRepoHint,
        autoMergeToBase: ports.opts().autoMergeToBase === true,
        rulesInjectMaxChars: ports.opts().rulesInjectMaxChars,
        collabProtocol: sessionCollabProtocol,
        teamCollabRole: teamCollabRoleOf(live.task)
      })
    },
    getContextSnapshot: () => {
      const live = getLiveContext()
      if (!live) {
        return {
          taskId,
          title: '',
          roleKind: 'solo',
          workspaceKind: 'no-workspace',
          workdir: '',
          subordinates: [],
          consultPeers: [],
          remainingRounds: 0,
          currentDepth: 0,
          maxDepth: MAX_DEPTH,
          spawnsSuspended: true,
          canConsult: false,
          canInvestigate: false,
          hasInvestigateTool: false,
          canHandoff: false,
          canConcludeRelay: false,
          familyNotePermission: 'none',
          collabProtocol: sessionCollabProtocol
        }
      }
      const { task: current, host, family } = live
      const stageLabel = stageLabelOf(ports, current)
      const teamCollab = buildTeamCollabView(current, id => ports.store.get(id))
      const delegationBudget = ports.resolveDelegationBudget(taskId, claim.runId, host, current)
      const meetingTurn = ports.runScopes.peek(claim.runId)?.meetingTurn === true
      const investigateAllowed = !host.office || meetingTurn
      const councilLimit = Math.max(0, ports.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK)
      const councilMaxMembers = clampMaxCouncilMembers(ports.opts().maxCouncilMembers)
      const borrowLimit = Math.max(0, ports.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK)
      const borrowUsed = ports.borrowService ? ports.borrowService.usedCountForParent(taskId) : 0
      const consultLimit = Math.max(0, ports.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK)
      const consultUsed = ports.consultService ? ports.consultService.usedRoundsForParent(taskId) : 0
      const activeConsults = ports.consultService ? ports.consultService.listActiveForParent(taskId) : undefined
      const councilUsed = (host.roleKind === 'leader' || host.roleKind === 'solo') && ports.innerCouncil
        ? ports.innerCouncil.list(taskId).length
        : 0
      return {
        taskId,
        title: current.title,
        roleKind: host.roleKind,
        ...(teamCollab ? { teamCollab } : {}),
        ...(host.framingAgent ? {
          agent: {
            id: host.framingAgent.id,
            name: host.framingAgent.name,
            backend: host.framingAgent.backend,
            ...(host.framingAgent.role ? { role: host.framingAgent.role } : {}),
            ...(host.framingAgent.systemPrompt ? { systemPrompt: host.framingAgent.systemPrompt } : {})
          }
        } : {}),
        workspaceKind: host.workspaceKind,
        readOnlyWorkspace: host.readOnlyWorkspace,
        ...(ports.browserController && host.roleKind !== 'office' ? {
          browser: {
            enabled: ports.opts().browserAgentEnabled !== false,
            readOnly: Boolean(host.readOnlyWorkspace || host.roleKind === 'consult' || host.roleKind === 'council'),
            allowUserTabs: ports.opts().browserAgentAllowUserTabs === true
          }
        } : {}),
        workdir: current.workdir,
        subordinates: host.subs,
        consultPeers: host.peers,
        remainingRounds: delegationBudget.remainingRounds,
        currentDepth: delegationBudget.depth,
        maxDepth: delegationBudget.maxDepth,
        spawnsSuspended: delegationBudget.spawnsSuspended,
        canConsult: host.canConsult,
        ...(ports.consultService ? {
          activeConsults,
          consultBudget: { used: consultUsed, limit: consultLimit, remaining: Math.max(0, consultLimit - consultUsed) }
        } : {}),
        canInvestigate: host.hasInvestigation && investigateAllowed,
        hasInvestigateTool: host.hasInvestigation,
        canAskUser: host.transport === 'mcp' && backend.supportsResume && (host.roleKind === 'leader' || host.roleKind === 'solo') && !current.parentTaskId && !isOfficeTask(current) && !current.council && !current.consult,
        canHandoff: host.canHandoff,
        ...(current.relayProgress ? { relay: {
          stage: current.relayProgress.stage, stageTaskId: current.relayProgress.stageTaskId,
          sessionIndex: current.relayProgress.sessionIndex, handoffCount: current.relayProgress.handoffCount,
          state: current.relayProgress.state, requirementVersion: current.relayProgress.requirementVersion,
          contextAlert: contextAlertTier(current.contextUsage)
        } } : {}),
        relayBlockedByPendingInput: (hasPendingRelayInput(current) || !!relayHold(ports.store.list(), taskId)) && !findHandoffSuccessor(ports.store.list(), current),
        canConcludeRelay: host.canConcludeRelay,
        canReadParentTask: !!host.parents,
        ...(host.parents ? { parentTask: {
          taskId: host.parents.parent.id,
          title: host.parents.parent.title,
          totalChars: host.parents.parent.prompt.length,
          hasRootTask: host.parents.hasRootTask
        } } : {}),
        familyNotePermission: ports.familyNotesPort ? host.familyNotePermission : 'none',
        familyId: family.familyId,
        ...(stageLabel ? { stageLabel } : {}),
        canConveneCouncil: host.canConveneCouncil,
        collabProtocol: sessionCollabProtocol,
        ...(host.roleKind === 'leader' ? {
          followableChildren: ports.store.list()
            .filter((c) => c.parentTaskId === taskId && effectiveDelegateOwner(c) === claim.runId && !c.suppressIssue && !c.investigation)
            .map((c) => {
              const gate = ports.childFollowUpGate(c)
              const agent = host.team.find((a) => a.id === c.agentId)
              return {
                childTaskId: c.id,
                worker: agent?.name ?? c.agentId ?? c.backend,
                backend: c.backend,
                title: c.title,
                status: c.status,
                sharedWorkspace: agent?.sharedWorkspace === true,
                canFollowUp: gate.ok,
                ...(gate.reason ? { reason: gate.reason } : {})
              }
            })
        } : {}),
        ...(ports.taskScopes.peek(taskId)?.largeRepoHint ? { largeRepoHint: ports.taskScopes.peek(taskId)?.largeRepoHint } : {}),
        ...(host.activeRules.length ? {
          userRules: host.activeRules.map((r) => ({
            id: r.id,
            scope: r.scope,
            title: r.title,
            content: r.content
          }))
        } : {}),
        ...((host.roleKind === 'leader' || host.roleKind === 'solo') && ports.innerCouncil ? {
          innerCouncilBudget: {
            used: councilUsed,
            limit: councilLimit,
            remaining: Math.max(0, councilLimit - councilUsed)
          },
          innerCouncilMaxMembers: councilMaxMembers
        } : {}),
        ...((host.roleKind === 'leader' || host.roleKind === 'solo') && ports.borrowService ? {
          canBorrow: host.canBorrow,
          borrowBudget: {
            used: borrowUsed,
            limit: borrowLimit,
            remaining: Math.max(0, borrowLimit - borrowUsed)
          },
          borrowableAgents: host.borrowable.map((b) => ({
            name: b.agent.name,
            backend: b.agent.backend,
            ...(b.agent.model ? { model: b.agent.model } : {}),
            ...(b.agent.role ? { role: b.agent.role } : {}),
            sharedWorkspace: b.agent.sharedWorkspace === true,
            ...(b.agent.note ? { note: b.agent.note } : {}),
            ...(b.alreadyConsultant ? { alreadyConsultant: true } : {}),
            ...(b.alreadyBorrowedMode ? { alreadyBorrowedMode: b.alreadyBorrowedMode } : {})
          }))
        } : {})
      }
    },
    readParentTask: ({ scope = 'parent', ...page }) => {
      ports.dispatchRecovery.ensureRecoveryAdoptedForRun(taskId, claim)
      const current = ports.store.get(taskId)
      const parents = current && ports.readableParentTasks(current)
      if (!parents) return { ok: false, error: '没有可读取的上级任务原文。' }
      const target = scope === 'root' ? parents.root : parents.parent
      if (!target.prompt.trim()) return { ok: false, error: '所选上级任务原文为空。' }
      return {
        ok: true, scope, parentTaskId: target.id, title: target.title, hasRootTask: parents.hasRootTask,
        ...readTextPage(target.prompt, page)
      }
    }
  }
}

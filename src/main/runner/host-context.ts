// 宿主上下文：任务的平台认知（角色、工作区契约、名单与协议通道）、家族坐标、
// 原生系统提示、回合锚点与会话级外部 MCP。全部同步，调用方依赖启动时序不让出。
import { backendHas } from '../../shared/backend-capabilities'
import { DEFAULT_MAX_BORROWS_PER_TASK } from '../../shared/borrow'
import type { CollabProtocol } from '../../shared/dispatch-identity'
import { DEFAULT_MAX_CONSULTS_PER_TASK, resolveConsultMode, type ConsultMode } from '../../shared/consult'
import { buildTaskLookup, resolveFamilyId, type FamilyMeetingLike } from '../../shared/family'
import { DEFAULT_MAX_COUNCILS_PER_TASK } from '../../shared/inner-council'
import { deriveWorkspaceKeySync, isLeaderLikeAgent, resolveActiveSubordinates } from '../../shared/team-evolution'
import { isSystemAgent } from '../../shared/triage'
import type { Task } from '../../shared/types'
import { ruleMatchesRole } from '../../shared/workspace-rules'
import { isOfficeTask } from '../agent-sessions'
import { resolveAttachedMcpServers } from '../backends/mcp-injection'
import type { AgentBackend, BackendExtraMcpServer, DelegationTransport, SystemPromptMode } from '../backends/types'
import { mergeIssueBorrowedSubordinates, resolveBorrowableAgents, type BorrowService } from '../borrow-service'
import type { AgentLike } from '../collab-types'
import { MAX_DEPTH, MAX_TOTAL_ROUNDS } from '../delegate'
import { isContinuousRelayTask } from '../handoff'
import { teamCollabRoleOf } from '../prompts/team-collab'
import { buildHostFraming, buildTurnAnchor, resolveConsultTargets, type HostRoleKind, type HostWorkspaceKind } from '../prompts'
import { resolveTeamCollabRoster } from '../team-collab/roster'
import type { TaskExpectation, TaskStore } from '../store'
import type { TaskScope } from './scopes'

export interface HostContextOptions {
  consultMode?: ConsultMode
  consultEnabled?: boolean
  maxConsultsPerTask?: number
  delegateMaxRounds?: number
  delegateMaxTotalRounds?: number
  delegateMaxDepth?: number
  maxCouncilsPerTask?: number
  borrowEnabled?: boolean
  maxBorrowsPerTask?: number
  autoMergeToBase?: boolean
  rulesInjectMaxChars?: number
  /** 内置可见浏览器总开关（与设置 browserAgentEnabled 同源；缺省视为开启） */
  browserAgentEnabled?: boolean
}

/** attach* 注入的服务与处理器晚于构造才赋值，一律做成函数，调用时读取 */
export interface HostContextPorts {
  readonly store: Pick<TaskStore, 'get' | 'list'>
  opts(): HostContextOptions
  peekTaskScope(taskId: string): TaskScope | undefined
  team(): AgentLike[]
  backendOf(backendId: Task['backend']): AgentBackend | undefined
  backendIds(): Iterable<Task['backend']>
  borrowService(): Pick<BorrowService, 'listIssueMembers'> | null
  hasConsultService(): boolean
  hasInnerCouncil(): boolean
  hasTeamEvolution(): boolean
  hasFamilyNotesPort(): boolean
  hasSharedDir(): boolean
  sharedDir(): string | undefined
  meetings(): ReadonlyMap<string, FamilyMeetingLike> | undefined
  hasConsultHandler(): boolean
  hasInvestigateHandler(): boolean
  /** 内置可见浏览器服务是否可用（挂接 EmbeddedBrowserController 时提供） */
  hasEmbeddedBrowser?(): boolean
  resolveDelegationTransport(backend: AgentBackend): DelegationTransport
  resolveSystemPromptMode(backend: AgentBackend): SystemPromptMode
  resolveSessionCollabProtocol(taskId: string, mode: 'new' | 'reuse'): CollabProtocol
  currentDelegateRounds(taskId: string): number
  note(taskId: string, text: string, expected: TaskExpectation): void
  /** 联合攻坚：协作队长后端当前能否实际走 MCP 委派通道（运行期名单过滤；缺省按建单准入结果放行） */
  teamCollabCanUseMcp?: (backend: string) => boolean
}

export class HostContext {
  constructor(private readonly ports: HostContextPorts) {}

  readableParentTasks(task: Task) {
    if (!task.parentTaskId || task.parentTaskId === task.id || task.council || task.consult) return undefined
    const parent = this.ports.store.get(task.parentTaskId)
    if (!parent || isOfficeTask(parent) || !parent.prompt.trim()) return undefined
    const visited = new Set([task.id, parent.id])
    let root = parent
    while (root.parentTaskId && !visited.has(root.parentTaskId)) {
      const ancestor = this.ports.store.get(root.parentTaskId)
      if (!ancestor || isOfficeTask(ancestor) || !ancestor.prompt.trim()) break
      visited.add(ancestor.id)
      root = ancestor
    }
    return { parent, root, hasRootTask: root.id !== parent.id }
  }

  familyNotePermission(task: Task): 'manage' | 'readonly' {
    return task.council || task.consult || isOfficeTask(task) || task.parentTaskId ? 'readonly' : 'manage'
  }

  /** 计算任务的 AgentDeck 平台认知上下文（角色、工作区契约、可派名单、咨询对象与协议通道） */
  resolveHostContext(task: Task, backend: AgentBackend) {
    const team = this.ports.team()
    const me = team.find((a) => a.id === task.agentId)
    const isCouncil = !!task.council
    const isConsult = !!task.consult
    const office = !isCouncil && !isConsult && isOfficeTask(task)
    const isWorker = !!task.parentTaskId
    const isBorrowReadonly = task.borrow?.mode === 'readonly'
    const isInvestigation = !isCouncil && !isConsult && (task.investigation === true || (!!task.suppressIssue && !!task.parentTaskId))
    // 领队/会议/借调/脑内会议等协作资格统一按「可跨重启续聊」能力判断，不再硬编码后端名单
    const canResume = backend.supportsResume !== false && backendHas(task.backend, 'resumable')
    const workspaceKey = this.ports.peekTaskScope(task.id)?.workspaceKey ?? deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)
    // 联合攻坚统一名单：授权根 = 自有队员 + 有效受邀队长；子单按 ref 角色收敛；普通任务返回 none 走原逻辑。
    // 协同任务关闭 Issue 借调与临时借调名单（blockBorrow）。
    const collab = resolveTeamCollabRoster({
      task, team, workspaceKey,
      getRootTask: (id) => this.ports.store.get(id),
      canUseMcp: this.ports.teamCollabCanUseMcp
    })
    const baseSubs = collab.subs ?? ((isCouncil || isConsult || isBorrowReadonly)
      ? []
      : resolveActiveSubordinates(me, team, workspaceKey))
    const canUseIssueBorrows = !!this.ports.borrowService() && !isWorker && !office && !isCouncil && !isConsult && !isBorrowReadonly && canResume && !collab.blockBorrow
    const issueMembers = canUseIssueBorrows
      ? this.ports.borrowService()!.listIssueMembers(this.resolveTaskFamilyMeta(task).familyId, me?.id)
      : []
    const subs = issueMembers.length > 0
      ? mergeIssueBorrowedSubordinates(baseSubs, team, issueMembers, { availableBackends: new Set(this.ports.backendIds()) })
      : baseSubs
    const extraSubs = subs.filter((s) => s.temporaryForIssue === true)
    const consultMode = resolveConsultMode({
      consultMode: this.ports.opts().consultMode,
      consultEnabled: this.ports.opts().consultEnabled
    })
    const consultLimit = Math.max(0, this.ports.opts().maxConsultsPerTask ?? DEFAULT_MAX_CONSULTS_PER_TASK)
    const explicitConsultantsOnly = this.ports.hasConsultService()
    const consultEnabled = !isCouncil && !isConsult && consultMode !== 'off' && (!explicitConsultantsOnly || consultLimit > 0)
    const peers = (me && consultEnabled && !office && !isWorker)
      ? resolveConsultTargets(me, team, { subs, explicitOnly: explicitConsultantsOnly })
      : []
    const isLeader = !isCouncil && !isConsult && !isBorrowReadonly && !office && !isInvestigation && canResume
      && (subs.length > 0 || (!!task.agentId && (!me || isLeaderLikeAgent(me))))
    const roleKind: HostRoleKind = isCouncil
      ? 'council'
      : isConsult
        ? 'consult'
        : office
        ? 'office'
        : (subs.length > 0 && !isInvestigation && !isBorrowReadonly && canResume)
          ? 'leader'
          : isWorker
            ? 'worker'
            : 'solo'
    const readOnlyWorkspace = Boolean(isCouncil || isConsult || isBorrowReadonly || me?.sharedWorkspace || isInvestigation)
    const workspaceKind: HostWorkspaceKind = !task.workdir?.trim()
      ? 'no-workspace'
      : readOnlyWorkspace
        ? 'shared-readonly'
        : task.worktree
          ? 'isolated-worktree'
          : task.unavailableReason?.includes('not a Git')
            ? 'non-git'
            : 'main-workspace'
    const framingAgent: AgentLike | undefined = isCouncil
      ? {
          id: task.council!.memberId,
          name: task.council!.memberName,
          backend: task.backend,
          systemPrompt: task.council!.rolePrompt,
          sharedWorkspace: true
        }
      : me
    const transport = this.ports.resolveDelegationTransport(backend)
    const sysMode = this.ports.resolveSystemPromptMode(backend)
    const canHandoff = !task.teamCollab && !isCouncil && !isConsult && !isWorker && !office && !!task.issueId
    // 收官申报只对接力后继和持续施工的首阶段暴露（普通首棒/委派子单/会议零噪音）
    const canConcludeRelay = canHandoff && (!!task.continuesFrom || isContinuousRelayTask(task))
    const familyNotePermission = this.familyNotePermission(task)
    const parents = this.readableParentTasks(task)
    const maxRounds = this.ports.opts().delegateMaxRounds ?? 6
    const maxTotalRounds = this.ports.opts().delegateMaxTotalRounds ?? MAX_TOTAL_ROUNDS
    const maxDepth = this.ports.opts().delegateMaxDepth ?? MAX_DEPTH
    const canConsult = (this.ports.hasConsultService() || this.ports.hasConsultHandler()) && peers.length > 0
    const hasInvestigation = !!this.ports.hasInvestigateHandler() && subs.length > 0 && !isInvestigation
    const canConveneCouncil = this.ports.hasInnerCouncil() && !isWorker && (roleKind === 'leader' || roleKind === 'solo') && canResume && (this.ports.opts().maxCouncilsPerTask ?? DEFAULT_MAX_COUNCILS_PER_TASK) > 0
    const borrowable = (!!this.ports.borrowService() && !isWorker && !office && !isCouncil && !isConsult && (roleKind === 'leader' || roleKind === 'solo') && canResume && !collab.blockBorrow)
      ? resolveBorrowableAgents(me, team, { workspaceKey, availableBackends: new Set(this.ports.backendIds()), issueMembers })
      : []
    const canBorrow = !!this.ports.borrowService() && !isWorker && !office && !isCouncil && !isConsult && (roleKind === 'leader' || roleKind === 'solo') && canResume && !collab.blockBorrow && this.ports.opts().borrowEnabled !== false && (this.ports.opts().maxBorrowsPerTask ?? DEFAULT_MAX_BORROWS_PER_TASK) > 0 && (borrowable.length > 0 || issueMembers.length > 0)
    const isCaptainSession = (!isWorker || collab.role === 'captain') && !isCouncil && !isConsult && !office && !isInvestigation && !isBorrowReadonly && canResume
      && (subs.length > 0 || isLeaderLikeAgent(me))
    const activeRules = (this.ports.peekTaskScope(task.id)?.workspaceRules ?? []).filter((r) =>
      ruleMatchesRole(r.target, roleKind, { isCaptain: isCaptainSession })
    )
    return { me, framingAgent, team, isCouncil, isConsult, office, isWorker, isInvestigation, isLeader, roleKind, workspaceKind, readOnlyWorkspace, workspaceKey, consultEnabled, canConsult, hasInvestigation, explicitConsultantsOnly, canConveneCouncil, borrowable, issueMembers, canBorrow, activeRules, transport, sysMode, subs, extraSubs, peers, canHandoff, canConcludeRelay, familyNotePermission, parents, maxRounds, maxTotalRounds, maxDepth }
  }

  /**
   * 统一家族坐标：familyId（resolveFamilyId：沿 parentTaskId/continuesFrom 回溯 + 会议查表）
   * 与接力链坐标（当前棒次 stageIndex 从 1 计、链头 originTask、前序各棒标题时间正序）。
   */
  resolveTaskFamilyMeta(task: Task): { familyId: string; stageIndex: number; originTask: Task | null; previousStages: string[] } {
    const byId = buildTaskLookup(this.ports.store.list())
    const familyId = resolveFamilyId(task, byId, this.ports.meetings())
    // 沿 continuesFrom 回溯接力链（防环）：chain 从直接前棒到链头
    const seen = new Set<string>([task.id])
    const chain: Task[] = []
    let cursor: Task | undefined = task
    while (cursor?.continuesFrom && !seen.has(cursor.continuesFrom)) {
      const prev = byId.get(cursor.continuesFrom)
      if (!prev) break
      seen.add(prev.id)
      chain.push(prev)
      cursor = prev
    }
    const originTask = chain.length ? chain[chain.length - 1] : null
    return {
      familyId,
      stageIndex: chain.length + 1,
      originTask,
      previousStages: [...chain].reverse().map((t) => t.title)
    }
  }

  /** 构造当前 Run 的防自动压缩状态锚点（供 consult/council/investigate 统一回灌管线复用） */
  buildLiveTurnAnchor(taskId: string, activeReportSeqs?: number[]): string {
    const task = this.ports.store.get(taskId)
    const liveBackend = task ? this.ports.backendOf(task.backend) : undefined
    if (!task || !liveBackend) return ''
    const host = this.resolveHostContext(task, liveBackend)
    if (host.office) return ''
    return buildTurnAnchor({
      agentName: host.me?.name,
      roleLabel: host.me?.role || (host.roleKind === 'leader' ? '领队' : '独立执行者'),
      transport: host.transport,
      ...(host.roleKind === 'leader' ? {
        remainingRounds: Math.max(0, host.maxRounds - this.ports.currentDelegateRounds(taskId)),
        subordinates: host.subs
      } : {}),
      ...(activeReportSeqs?.length ? { activeReportSeqs } : {})
    })
  }

  buildNativeSystemPrompt(task: Task, backend: AgentBackend): string | undefined {
    const ctx = this.resolveHostContext(task, backend)
    if (ctx.sysMode !== 'native') return undefined
    return buildHostFraming({
      agent: ctx.framingAgent,
      team: ctx.team,
      roleKind: ctx.roleKind,
      workspaceKind: ctx.workspaceKind,
      readOnlyWorkspace: ctx.readOnlyWorkspace,
      transport: ctx.transport,
      canHandoff: ctx.canHandoff,
      canConcludeRelay: ctx.canConcludeRelay,
      canReadParentTask: !!ctx.parents,
      familyNotePermission: this.ports.hasFamilyNotesPort() ? ctx.familyNotePermission : 'none',
      maxRounds: ctx.maxRounds,
      workspaceKey: ctx.workspaceKey,
      consultEnabled: ctx.transport === 'mcp' ? ctx.canConsult : ctx.consultEnabled,
      hasInvestigation: ctx.hasInvestigation,
      explicitConsultantsOnly: ctx.explicitConsultantsOnly,
      hasWorkspaceMemory: this.ports.hasSharedDir() && !!task.workdir.trim(),
      hasTeamEvolution: this.ports.hasTeamEvolution(),
      hasAskUser: ctx.transport === 'mcp' && backend.supportsResume && (ctx.roleKind === 'leader' || ctx.roleKind === 'solo') && !task.parentTaskId && !isOfficeTask(task) && !task.council && !task.consult,
      hasInnerCouncil: ctx.canConveneCouncil,
      hasBorrow: ctx.canBorrow,
      hasBrowser: ctx.transport === 'mcp' && ctx.roleKind !== 'office' && this.ports.hasEmbeddedBrowser?.() === true && this.ports.opts().browserAgentEnabled !== false,
      browserReadOnly: Boolean(ctx.readOnlyWorkspace || ctx.roleKind === 'consult' || ctx.roleKind === 'council'),
      ...(ctx.extraSubs.length ? { extraSubordinates: ctx.extraSubs } : {}),
      userRules: ctx.activeRules,
      includePersona: true,
      largeRepoHint: this.ports.peekTaskScope(task.id)?.largeRepoHint,
      autoMergeToBase: this.ports.opts().autoMergeToBase === true,
      rulesInjectMaxChars: this.ports.opts().rulesInjectMaxChars,
      collabProtocol: this.ports.resolveSessionCollabProtocol(task.id, 'reuse'),
      teamCollabRole: teamCollabRoleOf(task)
    })
  }

  /** 同步解析 agent 挂载的会话级外部 MCP 服务器（零 await，保持 claimRun → backend.start 同 tick 启动时序） */
  resolveSessionExtraMcp(
    taskId: string,
    task: Task,
    me: AgentLike | undefined,
    backend: AgentBackend,
    expected: TaskExpectation,
    emitNotes: boolean
  ): BackendExtraMcpServer[] | undefined {
    if (task.council || !me || isSystemAgent(me) || !me.attachedMcpServers?.length) return undefined
    const { servers, missing, reserved } = resolveAttachedMcpServers(this.ports.sharedDir(), me.attachedMcpServers)
    if (emitNotes) {
      if (reserved.length > 0) {
        this.ports.note(taskId, `⚠ 已跳过内置保留 MCP 名称（${reserved.join('、')}）：agentdeck 为平台内置协作端点保留名，不可覆写`, expected)
      }
      if (missing.length > 0) {
        this.ports.note(taskId, `⚠ 已跳过缺失或无效的 MCP 配置：${missing.join('、')}`, expected)
      }
      if (servers.length > 0 && backend.supportsSessionMcp !== true) {
        this.ports.note(taskId, `⚠ 当前后端（${backend.label}）不支持会话级 MCP 注入，已跳过 ${servers.map((s) => s.name).join('、')}；请在「扩展」矩阵改为全局同步`, expected)
        return undefined
      }
      if (servers.length > 0 && backend.supportsSessionMcp === true) {
        this.ports.note(taskId, `🔌 会话级挂载 MCP：${servers.map((s) => s.name).join('、')}`, expected)
        return servers
      }
      return undefined
    }
    return servers.length > 0 && backend.supportsSessionMcp === true ? servers : undefined
  }
}

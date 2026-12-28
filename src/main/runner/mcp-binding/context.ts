// MCP 绑定各处理器共用的少量运行上下文与实时上下文快照。
import type { Task } from '../../../shared/types'
import type { CollabProtocol } from '../../../shared/dispatch-identity'
import type { EffectiveWorkspaceRule } from '../../../shared/workspace-rules'
import type { AgentBackend, DelegationTransport, SystemPromptMode } from '../../backends/types'
import type { BorrowableAgentInfo } from '../../borrow-service'
import type { AgentLike } from '../../collab-types'
import type { RunClaim } from '../../execution/identity'
import type { HostRoleKind, HostWorkspaceKind } from '../../prompts'
import type { TaskExpectation, TaskStore } from '../../store'

/** 宿主认知上下文中绑定用到的字段 */
export interface McpHostContext {
  me?: AgentLike
  framingAgent?: AgentLike
  team: AgentLike[]
  office: boolean
  roleKind: HostRoleKind
  workspaceKind: HostWorkspaceKind
  readOnlyWorkspace: boolean
  workspaceKey?: string
  canConsult: boolean
  hasInvestigation: boolean
  explicitConsultantsOnly: boolean
  canConveneCouncil: boolean
  borrowable: BorrowableAgentInfo[]
  canBorrow: boolean
  activeRules: EffectiveWorkspaceRule[]
  transport: DelegationTransport
  sysMode: SystemPromptMode
  subs: AgentLike[]
  extraSubs: AgentLike[]
  peers: AgentLike[]
  canHandoff: boolean
  canConcludeRelay: boolean
  familyNotePermission: 'manage' | 'readonly'
  parents?: { parent: Task; root: Task; hasRootTask: boolean }
  maxRounds: number
  maxTotalRounds: number
  maxDepth: number
}

export interface McpLiveContext {
  task: Task
  host: McpHostContext
  family: { familyId: string; stageIndex: number }
}

export interface McpBindingContext {
  readonly taskId: string
  readonly claim: RunClaim
  readonly backend: AgentBackend
  readonly expected: TaskExpectation
  /** 建绑定时按会话冻结 */
  readonly sessionCollabProtocol: CollabProtocol
  getLiveContext(): McpLiveContext | null
}

export interface LiveContextPorts {
  readonly store: Pick<TaskStore, 'get'>
  resolveHostContext(task: Task, backend: AgentBackend): McpHostContext
  resolveTaskFamilyMeta(task: Task): McpLiveContext['family']
}

export function createLiveContextReader(ports: LiveContextPorts, taskId: string, backend: AgentBackend): McpBindingContext['getLiveContext'] {
  return () => {
    const current = ports.store.get(taskId)
    if (!current) return null
    return { task: current, host: ports.resolveHostContext(current, backend), family: ports.resolveTaskFamilyMeta(current) }
  }
}

export type StageLabelPorts = Pick<LiveContextPorts, 'resolveTaskFamilyMeta'>

/** 接力链坐标标签（家族备注作者元信息用；首棒无标签） */
export function stageLabelOf(ports: StageLabelPorts, task: Task): string | undefined {
  if (!task.continuesFrom) return undefined
  return `第 ${ports.resolveTaskFamilyMeta(task).stageIndex} 棒`
}

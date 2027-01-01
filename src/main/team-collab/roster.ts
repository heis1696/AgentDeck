// 联合攻坚名单：建单准入校验（assertTeamCollabCaptains）与运行期统一名单解析（resolveTeamCollabRoster）。
// 纯函数、零 IO：执行路径（host-context / delegation-context / delegate/session / child-delivery）
// 统一从这里取协同任务的名单与借调开关；普通任务（role='none'）零改动，调用方走原逻辑。
//
// 权限模型（docs/plan/team-collab.md §1）：
// - root（根任务持 teamCollab）：总协调视角，名单 = 自有活跃队员 + 有效受邀队长；
//   协同任务一律关闭 Issue 借调、临时借调名单与 allowBorrowedTarget 旁路。
// - captain（子单仅持 teamCollabRef.role='captain'）：可派自己的有效普通队员，
//   本项目其他队长（含总协调）不可当队员派。
// - worker（子单仅持 teamCollabRef.role='worker'）：末级队员，名单为空，不可再派。
// - 子单仅持 teamCollabRef：根缺失或根上无 teamCollab 时协同不生效、权限不提升（走原逻辑）。
import { backendHas } from '../../shared/backend-capabilities'
import { isSystemAgent } from '../../shared/triage'
import type { TeamCollab, TeamCollabRef } from '../../shared/team-collab'
import { isLeaderLikeAgent, resolveActiveSubordinates } from '../../shared/team-evolution'
import type { Task } from '../../shared/types'
import type { AgentLike } from '../collab-types'

export type TeamCollabRole = 'none' | 'root' | 'captain' | 'worker'

/** 根任务最小形状（Task 满足）：解析 teamCollabRef 时反查授权与总协调身份 */
export interface TeamCollabRootLike {
  agentId?: string
  teamCollab?: TeamCollab
}

export interface TeamCollabCaptainCheck {
  coordinatorId: string
  team: readonly AgentLike[]
  workspaceKey: string | undefined
  /** 该后端当前能否实际走 MCP 委派通道（建单准入必传；运行期名单过滤缺省放行） */
  canUseMcp: (backend: string) => boolean
}

/**
 * 单个协作队长候选的准入检查：有效队长身份、系统/停用/工作区、只读共享、可续聊与实际 MCP 可用。
 * 返回中文拒绝原因，null = 通过。建单 assert 与运行期名单过滤共用同一套标准。
 */
export function teamCollabCaptainAdmissionError(
  candidateId: string,
  ctx: TeamCollabCaptainCheck,
  opts?: { /** 校验总协调本体时为 true：跳过「不能与总协调兼任」条目 */ selfCoordinator?: boolean }
): string | null {
  if (!opts?.selfCoordinator && candidateId === ctx.coordinatorId) return '总协调不能兼任协作队长'
  const agent = ctx.team.find((a) => a.id === candidateId)
  if (!agent) return `协作队长不存在：${candidateId}`
  if (isSystemAgent(agent)) return `协作队长不能是系统内置 Agent：${agent.name}`
  if (agent.disabled === true) return `协作队长已被停用：${agent.name}`
  if (agent.sharedWorkspace === true) return `协作队长不允许只读共享工作区，协作写单必须使用独立 Git 工作树：${agent.name}`
  if (agent.workspaceKeys?.length && (!ctx.workspaceKey || !agent.workspaceKeys.includes(ctx.workspaceKey))) {
    return `协作队长不属于当前工作区：${agent.name}`
  }
  if (!isLeaderLikeAgent(agent)) return `协作队长须为队长身份（显式队长标记、队长/领队角色或名下有队员）：${agent.name}`
  if (!backendHas(agent.backend, 'resumable')) return `协作队长所在后端不支持跨重启续聊（${agent.backend}）：${agent.name}`
  if (!ctx.canUseMcp(agent.backend)) return `协作队长所在后端当前无法通过 MCP 通道委派（${agent.backend}）：${agent.name}`
  return null
}

/**
 * 建单 IPC 的队长准入：总协调与每位协作队长都须是当前工作区内启用、可续聊且实际可走 MCP 的队长身份；
 * 不重复、不缺席；项目内按名字唯一区分（总协调、其活跃队员与各队长重名即歧义拒绝）。
 * 通过即静默返回；拒绝时抛出中文原因。
 */
export function assertTeamCollabCaptains(
  coordinatorId: string,
  captainIds: readonly string[],
  team: readonly AgentLike[],
  workspaceKey: string | undefined,
  canUseMcp: (backend: string) => boolean
): void {
  if (!captainIds.length) throw new Error('联合攻坚至少需要一位协作队长')
  const seen = new Set<string>()
  for (const id of captainIds) {
    if (seen.has(id)) throw new Error(`协作队长重复：${id}`)
    seen.add(id)
  }
  const ctx: TeamCollabCaptainCheck = { coordinatorId, team, workspaceKey, canUseMcp }
  const coordinatorError = teamCollabCaptainAdmissionError(coordinatorId, ctx, { selfCoordinator: true })
  if (coordinatorError) throw new Error(`总协调无效：${coordinatorError.replace('协作队长', '总协调')}`)
  for (const id of captainIds) {
    const error = teamCollabCaptainAdmissionError(id, ctx)
    if (error) throw new Error(error)
  }
  // 项目内按名字派单：总协调、总协调活跃队员与各队长之间重名即歧义，建单时拒绝
  const nameOwner = new Map<string, string>()
  const claimName = (name: string | undefined, label: string) => {
    const key = (name ?? '').trim().toLowerCase()
    if (!key) return
    const prev = nameOwner.get(key)
    if (prev) throw new Error(`协作队长「${name}」与${prev}重名，项目内按名字派单无法区分，请改名后重试`)
    nameOwner.set(key, label)
  }
  const coordinator = team.find((a) => a.id === coordinatorId)
  claimName(coordinator?.name, '总协调')
  for (const member of resolveActiveSubordinates(coordinator, team, workspaceKey, { excludeSystemAgents: true })) {
    if (seen.has(member.id)) continue
    claimName(member.name, `总协调的队员「${member.name}」`)
  }
  for (const id of captainIds) {
    const captain = team.find((a) => a.id === id)
    claimName(captain?.name, `协作队长「${captain?.name}」`)
  }
}

export interface TeamCollabRosterInput {
  task: Pick<Task, 'id' | 'agentId' | 'teamCollab' | 'teamCollabRef'>
  team: readonly AgentLike[]
  workspaceKey?: string
  /** teamCollabRef 反查根任务（缺省查不到 = 协同不生效） */
  getRootTask?: (taskId: string) => TeamCollabRootLike | undefined
  /** 运行期实际 MCP 可用性；缺省放行（以建单准入为准，避免运行期回调缺席误伤已授权协同） */
  canUseMcp?: (backend: string) => boolean
}

export interface TeamCollabRoster {
  role: TeamCollabRole
  /** 协同任务的统一派单名单；role='none' 时为 undefined，调用方走原逻辑 */
  subs?: AgentLike[]
  /** root 视角：当前仍有效的受邀队长（已按准入标准过滤） */
  captains: AgentLike[]
  /** 项目队长 id：派单解析按名字精确区分、禁走后端兜底，避免同后端误派 */
  captainIdSet: ReadonlySet<string>
  /** 协同任务关闭 Issue 借调与临时借调名单 */
  blockBorrow: boolean
  /** 协同任务关闭 allowBorrowedTarget 旁路 */
  blockBorrowedTarget: boolean
}

const noneRoster = (): TeamCollabRoster => ({
  role: 'none', captains: [], captainIdSet: new Set(), blockBorrow: false, blockBorrowedTarget: false
})

/** root：自有活跃队员（剔除受邀队长，避免同员双通道）之外，只并入当前仍有效的受邀队长 */
function resolveRootRoster(input: TeamCollabRosterInput, collab: TeamCollab): TeamCollabRoster {
  const { team, workspaceKey, task } = input
  const canUseMcp = input.canUseMcp ?? (() => true)
  const ctx: TeamCollabCaptainCheck = { coordinatorId: task.agentId ?? '', team, workspaceKey, canUseMcp }
  const captains: AgentLike[] = []
  const captainIdSet = new Set<string>()
  for (const id of collab.captainIds) {
    if (!id || captainIdSet.has(id) || id === task.agentId) continue
    if (teamCollabCaptainAdmissionError(id, ctx) !== null) continue
    const agent = team.find((a) => a.id === id)
    if (!agent) continue
    captains.push(agent)
    captainIdSet.add(id)
  }
  const me = team.find((a) => a.id === task.agentId)
  const own = resolveActiveSubordinates(me, team, workspaceKey, { excludeSystemAgents: true })
    .filter((a) => !collab.captainIds.includes(a.id))
  return { role: 'root', subs: [...own, ...captains], captains, captainIdSet, blockBorrow: true, blockBorrowedTarget: true }
}

/**
 * 运行期统一名单解析（各执行路径的单一入口）：
 * - 授权根（task.teamCollab）→ root；受邀队长经同一准入标准复检（停用/工作区漂移即出名单）。
 * - 子单 teamCollabRef → captain/worker；根缺失或根上无授权 → role='none'（ref 不授予任何权限）。
 * - 普通任务 → role='none'，subs 为 undefined，调用方保持原逻辑零改动。
 */
export function resolveTeamCollabRoster(input: TeamCollabRosterInput): TeamCollabRoster {
  const { task, team, workspaceKey } = input
  if (task.teamCollab) return resolveRootRoster(input, task.teamCollab)
  const ref: TeamCollabRef | undefined = task.teamCollabRef
  if (!ref) return noneRoster()
  // 子单仅持 ref：根缺失或根上没有 teamCollab 时协同不生效，绝不因 ref 提升权限
  const root = input.getRootTask?.(ref.rootTaskId)
  const collab = root?.teamCollab
  if (!collab) return noneRoster()
  // worker：末级队员不可再派。captain 身份与 ref 组不匹配（脏数据）时同样按零名单处理（最小权限）。
  if (ref.role === 'worker' || (ref.role === 'captain' && task.agentId !== ref.groupId)) {
    return { role: 'worker', subs: [], captains: [], captainIdSet: new Set(), blockBorrow: true, blockBorrowedTarget: true }
  }
  // captain：可派自己的有效普通队员；本项目其他队长（含总协调）不可当队员派。
  const me = team.find((a) => a.id === task.agentId)
  const blocked = new Set<string>([root?.agentId ?? '', ...collab.captainIds])
  const subs = resolveActiveSubordinates(me, team, workspaceKey, { excludeSystemAgents: true })
    .filter((a) => !blocked.has(a.id))
  return { role: 'captain', subs, captains: [], captainIdSet: new Set(), blockBorrow: true, blockBorrowedTarget: true }
}

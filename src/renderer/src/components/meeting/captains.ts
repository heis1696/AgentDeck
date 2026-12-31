import { backendHas } from '../../../../shared/backend-capabilities'
import type { AgentInfo } from '../../../../shared/contracts'
import { isLeaderLikeAgent } from '../../../../shared/team-evolution'

/** 队长资格：平台可续聊，且（显式标记 isLeader、角色匹配 队长/领队/captain/leader 或带队员）。两处会议新建表单共用。 */
export function isCaptain(agent: AgentInfo): boolean {
  if (!backendHas(agent.backend, 'resumable')) return false
  return isLeaderLikeAgent(agent)
}

export function captains(agents: AgentInfo[]): AgentInfo[] {
  return agents.filter(isCaptain)
}

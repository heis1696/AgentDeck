import type { TaskCreateInput } from '../../shared/contracts'
import { createTeamCollab, parseTeamCollabRequest } from '../../shared/team-collab-plan'
import { deriveWorkspaceKeySync } from '../../shared/team-evolution'
import type { AgentLike } from '../collab-types'
import { probeCurrentBranch } from '../git'
import { assertTeamCollabCaptains } from './roster'

export interface TeamCollabAdmission {
  getTeam(): readonly AgentLike[]
  canUseMcp(backend: string): boolean
}

/** 建单 IPC 专用。先完成异步 Git 探测，最后核实此时仍有效的队长名单。 */
export async function admitTeamCollab(input: TaskCreateInput, ports: TeamCollabAdmission) {
  const coordinatorId = input.agentId?.trim()
  if (!coordinatorId) throw new Error('联合攻坚需要指定总协调')
  if (input.continuousRelay || (input.trigger && input.trigger !== 'assignment')) {
    throw new Error('联合攻坚仅支持独立新任务，不能自动接力')
  }
  const request = parseTeamCollabRequest(input.teamCollab, coordinatorId, process.platform)
  const branch = await probeCurrentBranch(input.workdir?.trim())
  if (!branch.ok || !branch.branch || branch.branch === 'HEAD') {
    throw new Error('联合攻坚需要有初始提交且已检出分支的 Git 工作区')
  }
  const team = ports.getTeam()
  assertTeamCollabCaptains(coordinatorId, request.captainIds, team, deriveWorkspaceKeySync(input.workdir), id => ports.canUseMcp(id))
  return createTeamCollab(request)
}

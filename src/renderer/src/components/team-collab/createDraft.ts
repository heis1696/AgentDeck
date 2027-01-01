import { BACKEND_IDS, backendHas } from '../../../../shared/backend-capabilities'
import type { AgentInfo } from '../../../../shared/contracts'
import { deriveWorkspaceKeySync, isLeaderLikeAgent } from '../../../../shared/team-evolution'
import { parseTeamCollabRequest } from '../../../../shared/team-collab-plan'
import type { TeamCollabRequest } from '../../../../shared/team-collab'
import { isSystemAgent } from '../../../../shared/triage'

export interface GroupDraft {
  captainId: string
  responsibility: string
  acceptance: string
  writeScope: string
  dependsOn: string[]
}

export interface PlanDraft {
  mode: TeamCollabRequest['mode']
  groups: GroupDraft[]
  coordinatorScope: string
  sharedFiles: string
}

export interface TeamCollabCreateDraft {
  enabled: boolean
  plans: Readonly<Record<string, PlanDraft>>
}

export const EMPTY_TEAM_COLLAB_DRAFT: TeamCollabCreateDraft = { enabled: false, plans: {} }
export const EMPTY_PLAN_DRAFT: PlanDraft = {
  mode: 'negotiated', groups: [], coordinatorScope: '', sharedFiles: ''
}

export function teamCollabCaptains(agents: readonly AgentInfo[], workdir: string): AgentInfo[] {
  const workspaceKey = deriveWorkspaceKeySync(workdir)
  return agents.filter((agent) => !isSystemAgent(agent) && !agent.disabled && !agent.sharedWorkspace
    && isLeaderLikeAgent(agent) && BACKEND_IDS.some((backend) => backend === agent.backend)
    && backendHas(agent.backend, 'resumable')
    && (!agent.workspaceKeys?.length || agent.workspaceKeys.includes(workspaceKey)))
}

type Validation = { request?: TeamCollabRequest; error?: string }

export function validateTeamCollabDraft(input: {
  plan: PlanDraft
  coordinatorId: string
  eligible: readonly AgentInfo[]
  agents: readonly AgentInfo[]
  workdir: string
  continuousRelay: boolean
  platform: string
}): Validation {
  const { plan, coordinatorId, eligible, agents, workdir, continuousRelay, platform } = input
  if (continuousRelay) return { error: '联合攻坚与持续施工只能开启一项。' }
  if (!workdir.trim()) return { error: '请选择联合攻坚使用的 Git 工作区。' }
  if (!eligible.some(({ id }) => id === coordinatorId)) return { error: '请选择当前工作区内启用、可续聊且使用独立工作树的队长担任总协调。' }
  const captainIds = plan.groups.map(({ captainId }) => captainId)
  if (!captainIds.length) return { error: '请至少选择一位协作队长。' }
  const unavailable = captainIds.find((id) => !eligible.some((agent) => agent.id === id))
  if (unavailable) {
    const name = agents.find(({ id }) => id === unavailable)?.name ?? unavailable
    return { error: `协作队长「${name}」当前不可用，请移除后再提交。` }
  }

  const lines = (text: string) => text.split('\n').map((line) => line.trim()).filter(Boolean)
  const request: TeamCollabRequest = plan.mode === 'negotiated' ? { mode: plan.mode, captainIds } : {
    mode: plan.mode,
    captainIds,
    plan: {
      groups: plan.groups.map((group) => ({
        ...group, acceptance: lines(group.acceptance), writeScope: lines(group.writeScope)
      })),
      coordinatorScope: lines(plan.coordinatorScope),
      sharedFiles: lines(plan.sharedFiles)
    }
  }
  try {
    return { request: parseTeamCollabRequest(request, coordinatorId, platform) }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: message.replace(/协作组「([^」]+)」/g, (label, id) => {
      const captain = agents.find((agent) => agent.id === id)
      return captain ? `协作组「${captain.name}」` : label
    }) }
  }
}

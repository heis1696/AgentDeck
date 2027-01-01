import { BACKEND_IDS, backendHas } from '../../../../shared/backend-capabilities'
import { isSystemAgent } from '../../../../shared/triage'
import type { RuntimeSnapshot } from '../../../../shared/types'
import type { AgentInfo } from '../../api'

export const stepLabels = {
  welcome: '欢迎', atmosphere: '外观', workflow: '协作', engines: '引擎', launchpad: '首个 Issue'
}

export function eligibleLeader(agent: AgentInfo) {
  return !agent.disabled && !isSystemAgent(agent) && !agent.workspaceKeys?.length &&
    BACKEND_IDS.some((id) => id === agent.backend) && backendHas(agent.backend, 'resumable')
}

export function onlineLeaders(agents: AgentInfo[], snapshots: RuntimeSnapshot[]) {
  const online = new Set(snapshots.filter((item) => item.health === 'online').map((item) => item.backend))
  return agents.filter((agent) => eligibleLeader(agent) && online.has(agent.backend))
}

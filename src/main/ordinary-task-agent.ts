import { isSystemAgent } from '../shared/triage'

export function ordinaryTaskAgentError(agentId?: string): string | undefined {
  if (typeof agentId === 'string' && isSystemAgent({ id: agentId.trim() })) {
    return '系统内置 Agent 仅用于平台专用能力，不能作为普通任务执行人'
  }
  return undefined
}

export function assertOrdinaryTaskAgent(agentId?: string): void {
  const error = ordinaryTaskAgentError(agentId)
  if (error) throw new Error(error)
}

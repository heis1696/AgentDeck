import type { AttentionRequest, AttentionState } from '../../shared/attention'
import { permissionAction, type PermissionOption } from '../../shared/permission-protocol'

const riskLevels = new Set(['low', 'medium', 'high', 'critical'])
const scopes = new Set(['always', 'session', 'workspace', 'project', 'global'])

function safeOption(option: PermissionOption): PermissionOption[] {
  if (!/^[a-z0-9_-]{1,80}$/i.test(option.optionId)) return []
  const decision = permissionAction(option)
  if (decision === 'allow' || decision === 'deny') {
    return [{ optionId: option.optionId, name: '', response: { decision } }]
  }
  if (decision === 'always' && option.capability?.decision === 'always' && scopes.has(option.capability.scope)) {
    const { scope } = option.capability
    return [{ optionId: option.optionId, name: '', response: { decision, scope }, capability: { decision, scope } }]
  }
  return []
}

function safeRequest(item: AttentionRequest): AttentionRequest {
  const { key, taskId, createdAt, kind } = item
  const identity = { key, taskId, createdAt }
  if (kind === 'question') {
    const { questionId, status, createdAt } = item.question
    return { ...identity, title: '等待你的选择', kind, detailsInMain: true, disabled: true,
      question: { questionId, status, createdAt, questions: [] } }
  }
  const { brokerId, requestToken, requestedAt, expiresAt, resolution, riskLevel, options } = item.request
  const title = kind === 'plan' ? '计划审批' : kind === 'provider-question' ? '后端提问' : '权限请求'
  const needsDetails = kind !== 'permission'
  const safeOptions = needsDetails ? [] : options.flatMap(safeOption)
  return {
    ...identity, kind, title, detailsInMain: needsDetails || options.some(option =>
      permissionAction(option) && !safeOptions.some(safe => safe.optionId === option.optionId)),
    request: { brokerId, requestToken, requestedAt, expiresAt, resolution, riskLevel: riskLevels.has(riskLevel) ? riskLevel : '',
      toolName: title, reason: '', options: safeOptions }
  }
}

export function hudSnapshot(state: AttentionState, expanded: boolean): AttentionState {
  return {
    running: state.running,
    ...(expanded && state.runningAgents ? { runningAgents: state.runningAgents } : {}),
    ...(state.featuredKey === undefined ? {} : { featuredKey: state.featuredKey }),
    pending: state.pending.map(safeRequest),
    failures: state.failures.map(({ key, taskId, createdAt }) => ({ key, taskId, createdAt, title: '任务失败' }))
  }
}

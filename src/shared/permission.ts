import {
  DENY_PERMISSION_OPTION,
  matchesPermissionDecision,
  permissionAction,
  type PermissionCapability,
  type PermissionDecision,
  type PermissionOption,
  type PermissionReply,
  type PublishedPermission
} from './permission-protocol'

export { DENY_PERMISSION_OPTION, matchesPermissionDecision, permissionAction }
export type { PermissionCapability, PermissionDecision, PermissionOption, PermissionReply, PublishedPermission }

export type PermissionChoice = {
  optionId: string
  decision: PermissionDecision['decision']
  label: string
  description?: string
  capability?: PermissionCapability
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

const DEFAULT_LABELS: Record<PermissionDecision['decision'], string> = {
  allow: '允许一次',
  always: '始终允许',
  answer: '提交回答',
  approve_plan: '批准计划',
  leave: '交还原生客户端',
  deny: '拒绝'
}

export function isValidPublishedPermission(value: unknown): value is PublishedPermission {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<PublishedPermission>
  return nonempty(candidate.brokerId) && nonempty(candidate.requestToken) && Array.isArray(candidate.options)
}

export function permissionKey(permission: Pick<PublishedPermission, 'brokerId' | 'requestToken'>): string {
  if (!nonempty(permission?.brokerId) || !nonempty(permission?.requestToken)) return ''
  return JSON.stringify([permission.brokerId, permission.requestToken])
}

export function samePermissionIdentity(
  left: Pick<PublishedPermission, 'brokerId' | 'requestToken'> | null | undefined,
  right: Pick<PublishedPermission, 'brokerId' | 'requestToken'> | null | undefined
): boolean {
  return !!left && !!right && nonempty(left.brokerId) && nonempty(left.requestToken)
    && left.brokerId === right.brokerId && left.requestToken === right.requestToken
}

export function formatPermissionScope(scope: string): string {
  if (scope === 'always') return '后端持续授权'
  if (scope === 'session') return '当前会话'
  if (scope === 'workspace' || scope === 'project') return '当前工作区'
  if (scope === 'global') return '全局'
  return scope
}

export function permissionChoices(permission: Pick<PublishedPermission, 'options'>): PermissionChoice[] {
  const options = Array.isArray(permission?.options) ? permission.options : []
  const counts = new Map<string, number>()
  for (const option of options) {
    if (nonempty(option?.optionId)) {
      counts.set(option.optionId, (counts.get(option.optionId) ?? 0) + 1)
    }
  }
  const choices: PermissionChoice[] = options.flatMap((option) => {
    const decision = permissionAction(option)
    if (!decision || counts.get(option.optionId) !== 1) return []
    const label = nonempty(option.name) ? option.name : DEFAULT_LABELS[decision]
    return [{
      optionId: option.optionId,
      decision,
      label,
      ...(option.description ? { description: option.description } : {}),
      ...(option.capability ? { capability: option.capability } : {})
    }]
  })
  if (!choices.some((choice) => choice.decision === 'deny')) {
    choices.push({ optionId: DENY_PERMISSION_OPTION, decision: 'deny', label: DEFAULT_LABELS.deny })
  }
  return choices
}

export function sanitizePermissionDecision(value: PermissionDecision): PermissionDecision {
  switch (value.decision) {
    case 'allow':
      return nonempty(value.optionId) ? { decision: 'allow', optionId: value.optionId } : { decision: 'allow' }
    case 'deny': {
      const reason = typeof value.reason === 'string' ? value.reason.trim() : ''
      return {
        decision: 'deny',
        ...(nonempty(value.optionId) ? { optionId: value.optionId } : {}),
        ...(reason ? { reason } : {})
      }
    }
    case 'always':
      return { decision: 'always', optionId: value.optionId, scope: value.scope }
    case 'answer': {
      const answers: Record<string, string> = {}
      if (value.answers && typeof value.answers === 'object' && !Array.isArray(value.answers)) {
        for (const [questionId, answer] of Object.entries(value.answers)) {
          if (typeof answer === 'string') {
            Object.defineProperty(answers, questionId, { value: answer, enumerable: true, configurable: true, writable: true })
          }
        }
      }
      return { decision: 'answer', optionId: value.optionId, answers }
    }
    case 'approve_plan':
      return { decision: 'approve_plan', optionId: value.optionId, digest: value.digest, version: value.version }
    case 'leave':
      return { decision: 'leave', optionId: value.optionId }
  }
}

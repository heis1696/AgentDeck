/** Only adapters with a native implementation can attach these offers.
 * Never copy capability metadata directly from an untrusted provider payload. */
export type PermissionCapability =
  | { decision: 'always'; scope: string }
  | { decision: 'answer'; questions: Array<{ id: string; prompt: string; choices?: string[] }> }
  | { decision: 'approve_plan'; digest: string; version: string; summary: string }
  | { decision: 'leave'; handler: string }

export interface PermissionOption {
  optionId: string
  name: string
  description?: string
  response: { decision: string; scope?: string }
  capability?: PermissionCapability
}

/** The provider callback also receives automatic decisions without a selected option.
 * Explicit approvals from IPC always require an exact option match. */
export type PermissionDecision =
  | { decision: 'allow'; optionId?: string }
  | { decision: 'deny'; optionId?: string; reason?: string }
  | { decision: 'always'; optionId: string; scope: string }
  | { decision: 'answer'; optionId: string; answers: Record<string, string> }
  | { decision: 'approve_plan'; optionId: string; digest: string; version: string }
  | { decision: 'leave'; optionId: string }

export interface PermissionReply {
  brokerId: string
  requestToken: string
  decision: PermissionDecision
}

/** A renderer never needs the provider request ID, connection identity or work version. */
export interface PublishedPermission {
  brokerId: string
  requestToken: string
  requestedAt: number
  expiresAt: number
  resolution?: 'answered' | 'expired' | 'cancelled' | 'invalidated'
  toolName: string
  reason: string
  riskLevel: string
  input?: unknown
  options: PermissionOption[]
}

export const DENY_PERMISSION_OPTION = '__agentdeck_deny__'

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()

/** Common interpretation at the adapter, broker and UI boundaries. An extended
 * decision must be offered explicitly. Unknown scopes never become one-shot grants. */
export function permissionAction(option: PermissionOption): PermissionDecision['decision'] | null {
  if (!nonempty(option?.optionId) || option.optionId === DENY_PERMISSION_OPTION || !option.response) return null
  const { decision, scope } = option.response
  const cap = option.capability
  if (cap?.decision === 'always') {
    return (decision === 'always' || decision === 'allow') && nonempty(cap.scope) && cap.scope !== 'once'
      && (scope === undefined || scope === cap.scope) ? 'always' : null
  }
  if (cap && cap.decision !== decision) return null
  if (cap?.decision === 'approve_plan') return nonempty(cap.digest) && nonempty(cap.version) && nonempty(cap.summary) ? cap.decision : null
  if (cap?.decision === 'leave') return nonempty(cap.handler) ? cap.decision : null
  if (cap?.decision === 'answer') {
    if (!Array.isArray(cap.questions) || !cap.questions.every(q => nonempty(q?.id) && nonempty(q.prompt)
      && (q.choices === undefined || (Array.isArray(q.choices) && q.choices.length && q.choices.every(nonempty))))) return null
    const ids = new Set(cap.questions.map(q => q.id))
    return ids.size > 0 && ids.size === cap.questions.length ? cap.decision : null
  }
  if (cap) return null
  if (decision === 'deny' || decision === 'reject') return 'deny'
  if ((decision === 'allow' || decision === 'once') && (scope === undefined || scope === 'once')) return 'allow'
  return null
}

/** Validate against the original offer, independently of IPC shape validation. */
export function matchesPermissionDecision(options: PermissionOption[], value: PermissionDecision): boolean {
  if (value.decision === 'deny' && (value.optionId === undefined || value.optionId === DENY_PERMISSION_OPTION)) return true
  const matching = options.filter(o => o?.optionId === value.optionId)
  if (matching.length !== 1 || permissionAction(matching[0]) !== value.decision) return false
  const cap = matching[0].capability
  switch (value.decision) {
    case 'always': return cap?.decision === 'always' && value.scope === cap.scope
    case 'approve_plan': return cap?.decision === 'approve_plan' && value.digest === cap.digest && value.version === cap.version
    case 'answer':
      return cap?.decision === 'answer' && !!value.answers && typeof value.answers === 'object' && !Array.isArray(value.answers) &&
        Object.keys(value.answers).length === cap.questions.length &&
        cap.questions.every(({ id, choices }) => Object.prototype.hasOwnProperty.call(value.answers, id) &&
          typeof value.answers[id] === 'string' && !!value.answers[id].trim() && (!choices || choices.includes(value.answers[id])))
    case 'leave': return cap?.decision === 'leave'
    case 'allow':
    case 'deny': return true
    default: return false
  }
}

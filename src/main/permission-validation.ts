import { permissionAction, type PermissionDecision, type PermissionOption, type PermissionReply } from '../shared/permission-protocol'
import type { PermissionRequest } from '../shared/contracts'

function invalid(): never {
  throw new Error('权限响应无效')
}

function record(value: unknown, required: string[] = [], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return invalid()
  if (required.some(key => !Object.hasOwn(value, key))) return invalid()
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || ['__proto__', 'constructor', 'prototype'].includes(key)) return invalid()
    if (required.length && !required.includes(key) && !optional.includes(key)) return invalid()
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor?.enumerable || !('value' in descriptor)) return invalid()
  }
  return value as Record<string, unknown>
}

function string(value: unknown, limit = 512): string {
  if (typeof value !== 'string' || value.length > limit || !value.trim()) return invalid()
  return value
}

function parseAnswers(value: unknown): Record<string, string> {
  const answers = record(value)
  const keys = Object.keys(answers)
  if (!keys.length || keys.length > 64) return invalid()
  return Object.fromEntries(keys.map(key => [string(key), string(answers[key], 16_384)]))
}

export function parsePermissionDecision(value: unknown): PermissionDecision {
  const input = record(value, ['decision'], ['optionId', 'reason', 'scope', 'answers', 'digest', 'version'])
  const decision = input.decision
  if (decision === 'deny') {
    record(value, ['decision'], ['optionId', 'reason'])
    return {
      decision,
      ...(Object.hasOwn(input, 'optionId') ? { optionId: string(input.optionId) } : {}),
      ...(Object.hasOwn(input, 'reason') ? { reason: string(input.reason, 2_048) } : {})
    }
  }
  const optionId = string(input.optionId)
  const fields = ['decision', 'optionId']
  switch (decision) {
    case 'allow':
    case 'leave':
      record(value, fields)
      return { decision, optionId }
    case 'always':
      record(value, [...fields, 'scope'])
      return { decision, optionId, scope: string(input.scope) }
    case 'answer':
      record(value, [...fields, 'answers'])
      return { decision, optionId, answers: parseAnswers(input.answers) }
    case 'approve_plan':
      record(value, [...fields, 'digest', 'version'])
      return { decision, optionId, digest: string(input.digest), version: string(input.version) }
    default: return invalid()
  }
}

export function parsePermissionReply(value: unknown): PermissionReply {
  const input = record(value, ['brokerId', 'requestToken', 'decision'])
  return {
    brokerId: string(input.brokerId, 128),
    requestToken: string(input.requestToken, 128),
    decision: parsePermissionDecision(input.decision)
  }
}

/** Only native offers have capability metadata. Project fields explicitly, including nested questions. */
export function publishOption(option: PermissionOption): PermissionOption | undefined {
  const action = permissionAction(option)
  if (!action || typeof option.name !== 'string' || option.optionId.length > 512) return
  const { optionId, name, description, response, capability } = option
  if (capability === null || (response.scope !== undefined && typeof response.scope !== 'string')) return
  const result: PermissionOption = {
    optionId, name,
    ...(typeof description === 'string' ? { description } : {}),
    response: { decision: response.decision, ...(response.scope !== undefined ? { scope: response.scope } : {}) }
  }
  switch (capability?.decision) {
    case 'always': result.capability = { decision: 'always', scope: capability.scope }; break
    case 'leave': result.capability = { decision: 'leave', handler: capability.handler }; break
    case 'approve_plan':
      result.capability = { decision: 'approve_plan', digest: capability.digest, version: capability.version, summary: capability.summary }
      break
    case 'answer':
      result.capability = {
        decision: 'answer',
        questions: capability.questions.map(({ id, prompt, choices }) => ({ id, prompt, ...(choices ? { choices: [...choices] } : {}) }))
      }
      break
  }
  return result
}

/** AbortSignal has its own lifetime and identity check, independent of the content fingerprint. */
export function permissionFingerprint(request: PermissionRequest): string {
  const snapshot = JSON.stringify(request, function (key, value) {
    return this === request && key === 'connectionSignal' ? undefined : value
  })
  if (typeof snapshot !== 'string') return invalid()
  return snapshot
}

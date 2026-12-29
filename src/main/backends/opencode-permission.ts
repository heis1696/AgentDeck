import type { PermissionRequest } from '../../shared/contracts'
import type { PermissionOption } from '../../shared/permission-protocol'
import { jsonObject } from './cli-common'

type RecordValue = Record<string, unknown>
function stringValue(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback }

/** OpenCode 权限选项的可信映射：只认 response.decision 的确定形态（allow/once → 一次性、
 *  always → 显式建议的持续、deny/reject → 拒绝），无 optionId 或未知形态一律不发布，
 *  绝不伪造兜底选项、绝不从外部照抄。 */
function permissionOptions(payload: RecordValue): PermissionOption[] {
  // 标准 permission.asked 可只携带 patterns，此时仅提供允许一次和拒绝。
  if (payload.options === undefined) return [
    { optionId: 'once', name: '允许一次', response: { decision: 'once' } },
    { optionId: 'reject', name: '拒绝', response: { decision: 'reject' } }
  ]
  const options: PermissionOption[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(payload.options) ? payload.options : []) {
    const option = jsonObject(item)
    const optionId = stringValue(option.optionId ?? option.id)
    if (!optionId.trim()) continue
    if (seen.has(optionId)) return []
    const response = jsonObject(option.response)
    const decision = stringValue(response.decision ?? option.decision)
    const scope = response.scope ?? option.scope
    if (scope !== undefined && scope !== (decision === 'always' ? 'always' : 'once')) continue
    const name = stringValue(option.name ?? option.label, optionId)
    const description = stringValue(option.description)
    const base = { optionId, name, ...(description ? { description } : {}) }
    if (decision === 'allow' || decision === 'once') options.push({ ...base, response: { decision: 'allow' } })
    else if (decision === 'always') options.push({ ...base, response: { decision: 'always', scope: 'always' }, capability: { decision: 'always', scope: 'always' } })
    else if (decision === 'deny' || decision === 'reject') options.push({ ...base, response: { decision: 'deny' } })
    else continue
    seen.add(optionId)
  }
  return options
}
export function permissionRequest(payload: RecordValue): PermissionRequest | null {
  const requestId = payload.id ?? payload.requestID ?? payload.requestId
  if (typeof requestId !== 'string' && typeof requestId !== 'number') return null
  const metadata = jsonObject(payload.metadata)
  const input = payload.input ?? (Array.isArray(payload.patterns) ? { patterns: payload.patterns, metadata } : metadata)
  return {
    requestId, input,
    toolName: stringValue(payload.toolName ?? payload.permission ?? payload.tool ?? metadata.tool, 'opencode'),
    reason: stringValue(payload.reason ?? payload.description ?? metadata.description, 'OpenCode requested permission'),
    riskLevel: stringValue(payload.riskLevel ?? payload.risk ?? payload.permission, 'unknown'),
    options: permissionOptions(payload)
  }
}

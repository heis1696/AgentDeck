// ZCode interaction/requestPermission 的可信选项映射与回包路由。
// 发布选项只按原生 response.decision/scope 的确定形态构建（always 作用域必须显式
// capability 才可选，普通 allow 永远命中不到），回包一律回传选项的原生 response
// 对象（协议原样），安全失败统一回 { decision: 'deny' }。
import type { PermissionDecision, PermissionOption } from '../../../shared/permission-protocol'
import { selectPublishedOption } from '../permission-connection'

/** ZCode 原生权限选项：response 对象按协议原样保留，用于回包逐字回传 */
export interface ZcodePermissionMapping {
  published: PermissionOption[]
  /** optionId → 原生 response 对象（仅含通过可信形态校验的选项） */
  native: Map<string, Record<string, unknown>>
}

/**
 * 把 CLI 送来的原始选项映射为可信发布选项：
 * - response.decision='allow' 且 scope 缺省/'once' → 一次性 allow（发布层归一为无 scope）；
 * - 'allow'+'always'（或 'always'+任意非空 scope）→ always 选项：发布 response 规范为
 *   { decision:'always', scope:<原生 scope> } 并显式挂 capability，普通 allow 选不到；
 * - 'deny'/'reject' → 拒绝选项（原生 scope 只作展示语义，回包仍回原对象）；
 * - 其余形态（未知 decision、未知 scope 的 allow）一律不发布，绝不从外部照抄。
 */
export function mapZcodePermissionOptions(raw: unknown): ZcodePermissionMapping {
  const mapping: ZcodePermissionMapping = { published: [], native: new Map() }
  if (!Array.isArray(raw)) return mapping
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    const optionId = typeof record.optionId === 'string' ? record.optionId : ''
    if (!optionId.trim()) continue
    if (mapping.native.has(optionId)) return { published: [], native: new Map() }
    const response = record.response
    if (!response || typeof response !== 'object' || Array.isArray(response)) continue
    const nativeResponse = response as Record<string, unknown>
    const decision = typeof nativeResponse.decision === 'string' ? nativeResponse.decision : ''
    const scope = nativeResponse.scope
    if (scope !== undefined && (typeof scope !== 'string' || !scope.trim())) continue
    const name = typeof record.name === 'string' && record.name
      ? record.name
      : (typeof record.kind === 'string' && record.kind ? record.kind : optionId)
    const description = typeof record.description === 'string' ? record.description : undefined
    const base = { optionId, name, ...(description ? { description } : {}) }
    if ((decision === 'allow' || decision === 'once') && (scope === undefined || scope === 'once')) {
      mapping.published.push({ ...base, response: { decision: 'allow' } })
    } else if ((decision === 'allow' && scope === 'always') || (decision === 'always' && scope !== undefined && scope !== 'once')) {
      mapping.published.push({ ...base, response: { decision: 'always', scope }, capability: { decision: 'always', scope } })
    } else if (decision === 'deny' || decision === 'reject') {
      mapping.published.push({ ...base, response: { decision: 'deny' } })
    } else {
      continue
    }
    mapping.native.set(optionId, nativeResponse)
  }
  return mapping
}

/**
 * 解析用户决策对应的原生回包。命中可信选项 → 原样回传其原生 response（协议原样，
 * always 也回原生 allow+scope 形态）；未命中（错 ID / 作用域错配 / 普通 allow 指向
 * always 选项 / 扩展决策无原生证据）→ 安全失败 { decision: 'deny' }。
 */
export function resolveZcodePermissionReply(
  mapping: ZcodePermissionMapping,
  decision: PermissionDecision
): { response: Record<string, unknown>; matched: boolean } {
  const chosen = selectPublishedOption(mapping.published, decision)
  if (chosen) {
    const nativeResponse = mapping.native.get(chosen.optionId)
    if (nativeResponse) return { response: nativeResponse, matched: true }
  }
  return { response: { decision: 'deny' }, matched: false }
}

/** 内部协作 MCP 工具 / 无处理器（yolo 语义）的自动放行回包：只落到一次性 allow 选项，绝不升级 always */
export function zcodeAutoAllowResponse(mapping: ZcodePermissionMapping): Record<string, unknown> {
  const onceAllow = mapping.published.find((option) =>
    option.capability === undefined && option.response.decision === 'allow')
  if (onceAllow) {
    const nativeResponse = mapping.native.get(onceAllow.optionId)
    if (nativeResponse) return nativeResponse
  }
  return { decision: 'allow' }
}

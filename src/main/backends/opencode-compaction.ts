// OpenCode 自动压缩策略注入与上下文用量辅助（1.19.6 compaction.auto / compaction.reserved）。
// 只经 OPENCODE_CONFIG_CONTENT 环境变量注入一次性 CLI 与自启 server：绝不写外部配置文件/外部服务。
// 口径：mode on 的 threshold 是保留 token 整数 → compaction.reserved；mode off 只关 auto，不动 reserved；
// 缺省（无规则）不注入任何配置，完全跟随 CLI 自身设置。
// 附：provider 上下文窗口表收集（触发阈值 = 窗口上限 − 保留，依赖此表）也归本模块。
import type { AutoCompactRule } from '../../shared/auto-compact'
import { isJsonObject, jsonObject } from './cli-common'

export const OPENCODE_CONFIG_CONTENT_ENV = 'OPENCODE_CONFIG_CONTENT'

function numberValue(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) ? value : undefined }
function stringValue(value: unknown, fallback = ''): string { return typeof value === 'string' ? value : fallback }

/** 计算好的注入内容与策略身份键（键相同 ⇒ 策略相同，自启 server 可复用） */
export interface OpencodeCompactionInjection {
  content: string
  policyKey: string
}

export interface OpencodeCompactionPlan {
  /** undefined = 无需注入；冲突时保持原 env 原样，绝不覆盖 */
  injection?: OpencodeCompactionInjection
  /** 既有 OPENCODE_CONFIG_CONTENT 无法安全合并时的明确提示文案 */
  conflict?: string
}

/** AutoCompactRule → OpenCode compaction overlay；undefined = 跟随 CLI，不注入 */
export function opencodeCompactionOverlay(rule: AutoCompactRule | undefined): Record<string, unknown> | undefined {
  if (!rule) return undefined
  return rule.mode === 'off'
    ? { compaction: { auto: false } }
    : { compaction: { auto: true, reserved: rule.threshold } }
}

/**
 * 计算注入计划：保留既有 env 配置——合法 JSON 对象则只在 compaction 子键层合并
 * （只覆盖 auto/reserved，其余既有键原样保留）；非 JSON / 非对象无法安全合并
 * → 返回 conflict 明确提示且不注入，绝不静默覆盖用户内容。
 */
export function planOpencodeCompaction(rule: AutoCompactRule | undefined, existingEnv?: string): OpencodeCompactionPlan {
  const overlay = opencodeCompactionOverlay(rule)
  if (!overlay) return {}
  const overlayKey = JSON.stringify(overlay)
  const raw = existingEnv?.trim()
  if (!raw) return { injection: { content: overlayKey, policyKey: overlayKey } }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    return { conflict: `既有 ${OPENCODE_CONFIG_CONTENT_ENV} 不是合法 JSON，无法安全合并自动压缩配置：本次保持原值不注入，请改在 OpenCode 配置里设置 compaction` }
  }
  if (!isJsonObject(parsed)) {
    return { conflict: `既有 ${OPENCODE_CONFIG_CONTENT_ENV} 不是 JSON 对象，无法安全合并自动压缩配置：本次保持原值不注入，请改在 OpenCode 配置里设置 compaction` }
  }
  const overlayCompaction: Record<string, unknown> = overlay.compaction as Record<string, unknown>
  if ('compaction' in parsed && !isJsonObject(parsed.compaction)) {
    return { conflict: 'OpenCode 现有 compaction 配置无法合并，本次保留原配置。' }
  }
  const existingCompaction = isJsonObject(parsed.compaction) ? parsed.compaction : {}
  const merged = { ...parsed, compaction: { ...existingCompaction, ...overlayCompaction } }
  const content = JSON.stringify(merged)
  return { injection: { content, policyKey: overlayKey } }
}

/** mode on 的实际触发阈值 = 上下文窗口上限 − 保留 token；窗口未知或 reserved ≥ 上限时无法表达，返回 undefined */
export function opencodeAutoCompactThresholdTokens(rule: AutoCompactRule | undefined, maxTokens: number | undefined): number | undefined {
  if (!rule || rule.mode !== 'on' || !maxTokens || !Number.isFinite(maxTokens) || maxTokens <= 0) return undefined
  const threshold = maxTokens - rule.threshold
  return threshold > 0 ? threshold : undefined
}

/** provider 上下文窗口表缓存：按 baseUrl 10 分钟，避免每回合打 `/config/providers`；失败不缓存空表 */
export const PROVIDER_LIMITS_TTL_MS = 10 * 60 * 1000
export const PROVIDER_LIMITS_TIMEOUT_MS = 5_000
export const providerLimitsCache = new Map<string, { expiresAt: number; limits: Map<string, number> }>()

/** 解析 `/config/providers`（或回退 `/provider`）里每个 provider 下各 model 的 limit.context，
 *  同时索引 `${providerId}/${modelId}` 与 `${modelId}` 两种小写键，供不同形态的 activeModel 命中 */
export function collectProviderContextLimits(payload: unknown, limits: Map<string, number>): void {
  // OpenCode 1.19.6 的 `/provider` 返回 `{ all: [...], default, connected }`，无 providers 字段：
  // 依次识别 providers / data.providers / all / data.all，最后才按原始容器/数组兜底
  const root = jsonObject(payload),
    source = root.providers ?? jsonObject(root.data).providers ?? root.all ?? jsonObject(root.data).all ?? payload
  const addProvider = (providerId: string, rawModels: unknown) => {
    const pid = providerId.trim().toLowerCase()
    for (const [modelId, rawModel] of Object.entries(jsonObject(rawModels))) {
      const model = jsonObject(rawModel), rawLimit = model.limit, lim = jsonObject(rawLimit)
      const context = numberValue(rawLimit) ?? numberValue(lim.context) ?? numberValue(lim.contextWindow) ?? numberValue(lim.maxTokens) ?? numberValue(model.context) ?? numberValue(model.contextWindow)
      if (context === undefined || !Number.isFinite(context) || context <= 0) continue
      const maxTokens = Math.round(context), mid = modelId.trim().toLowerCase()
      if (!mid) continue
      if (pid) limits.set(`${pid}/${mid}`, maxTokens)
      limits.set(mid, maxTokens)
    }
  }
  if (Array.isArray(source)) {
    for (const entry of source) {
      const p = jsonObject(entry)
      addProvider(stringValue(p.id ?? p.providerID ?? p.providerId ?? p.name), p.models)
    }
    return
  }
  for (const [providerId, entry] of Object.entries(jsonObject(source))) {
    const p = jsonObject(entry)
    addProvider(providerId, p.models ?? p)
  }
}

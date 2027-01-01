// 会话上下文窗口监测共享契约与纯计算工具（主进程与渲染层共用，零 Node/Electron 依赖）。
// 区分两个核心口径：
// - TaskUsage（既有）：全会话跨步/跨轮累计计费 token 总和；
// - TaskContextUsage（本模块）：当前活跃会话最新单步请求占用的上下文窗口（输入+缓存+输出）与模型上限。

import { BACKEND_IDS, backendHas } from './backend-capabilities'

/** 上下文窗口上限的数据来源：provider=CLI 协议/落盘直报；catalog=本地 provider 目录配置；inferred=按模型家族表推断 */
export type ContextWindowSource = 'provider' | 'catalog' | 'inferred'

/** 上下文占用三档预警级别 */
export type ContextAlertTier = 'normal' | 'warn' | 'critical'

/** 上下文组成拆解单项（如 ZCode 上报的 system_prompt / skills / mcp_tool_schemas / messages） */
export interface ContextBreakdownItem {
  source: string
  chars?: number
  tokens?: number
}

/**
 * 活跃会话上下文窗口实时快照（持久化在 Task.contextUsage）。
 * 约定：`inputTokens` 为当步**总输入 token**（含 cacheRead + cacheWrite），与 TaskUsage 口径一致；
 * `usedTokens` 为当步完整上下文占用（provider 直报值，或 totalInput + outputTokens）。
 */
export interface TaskContextUsage {
  usedTokens: number
  /** No measurement since a model switch, initial metadata or compaction. */
  pendingMeasurement?: boolean
  /** A legacy terminal total is only an estimate, never a trigger for compression. */
  aggregateFallback?: boolean
  maxTokens?: number
  maxTokensSource?: ContextWindowSource
  /** 自动压缩触发阈值（token 数，若后端或配置已知，如 ZCode 或 DSH 80%） */
  autoCompactThresholdTokens?: number
  /** 当前活跃模型标识（如 claude-opus-4-6 / gpt-6.1-terra / gemini-4-neon-xhigh / GLM-5.3） */
  model?: string
  /** 最新单步总输入 token（含缓存读/写） */
  inputTokens?: number
  /** 最新单步缓存命中读取 token */
  cacheReadTokens?: number
  /** 最新单步缓存写入/创建 token */
  cacheWriteTokens?: number
  /** 最新单步输出 token */
  outputTokens?: number
  /** 最新单步思考/推理 token */
  reasoningTokens?: number
  /** 缓存命中率（0..1）；优先取后端直报，否则按 cacheReadTokens / inputTokens 计算 */
  cacheHitRate?: number
  /** 本会话累计观测到的上下文压缩次数 */
  compactions?: number
  /** 最近一次上下文压缩时间戳 */
  lastCompactedAt?: number
  /** 上下文分项组成（支持该数据的后端提供，如 ZCode） */
  breakdown?: ContextBreakdownItem[]
  /** 更新时间戳（ms） */
  updatedAt: number
}

/** 后端上报增量快照的输入形（可携带 compactEvent 显式标记一次压缩发生） */
export type ContextUsagePatch = Partial<Omit<TaskContextUsage, 'updatedAt' | 'pendingMeasurement'>> & {
  updatedAt?: number
  /** 显式标记本条上报对应一次上下文压缩事件（触发 compactions + 1 与 lastCompactedAt 更新） */
  compactEvent?: boolean
  /** Stop showing an earlier threshold when the active CLI setting disables it. */
  clearAutoCompactThreshold?: boolean
}

/** 主动触发会话原生压缩的统一回执 */
export interface ContextCompactResult {
  ok: boolean
  error?: string
  beforeTokens?: number
  afterTokens?: number
  contextUsage?: TaskContextUsage
}

/** 原生支持会话内上下文压缩的后端 id 清单 */
export const NATIVE_COMPACT_BACKENDS: readonly string[] = BACKEND_IDS.filter((id) => backendHas(id, 'nativeCompact'))

export function backendSupportsNativeCompact(backend?: string): boolean {
  return backendHas(backend, 'nativeCompact')
}

/** 上下文窗口三档预警阈值（占用比） */
export const CONTEXT_WARN_RATIO = 0.65
export const CONTEXT_CRITICAL_RATIO = 0.85

/** 来源标签中文名 */
export const CONTEXT_WINDOW_SOURCE_LABELS: Record<ContextWindowSource, string> = {
  provider: 'CLI 实测',
  catalog: '目录配置',
  inferred: '模型估算'
}

/** 组成拆解来源中文标签（ZCode LDr 枚举与常见通用来源） */
export const CONTEXT_BREAKDOWN_LABELS: Record<string, string> = {
  system_prompt: '系统提示',
  meta_user_context: '环境与规则',
  skills: '技能指令',
  tool_prompt: '工具说明',
  system_tool_schemas: '内置工具定义',
  mcp_tool_schemas: 'MCP 工具定义',
  messages: '对话历史'
}

export function formatBreakdownLabel(source: string): string {
  return CONTEXT_BREAKDOWN_LABELS[source] ?? source
}

const SOURCE_PRIORITY: Record<ContextWindowSource, number> = {
  inferred: 1,
  catalog: 2,
  provider: 3
}

/** 具备显式压缩事件的后端：绝不按单次用量波动猜测隐式压缩，防止合法步数变化误计假压缩 */
const EXPLICIT_COMPACT_BACKENDS = new Set(['zcode', 'claude', 'codex', 'pi', 'opencode', 'workbuddy', 'agy'])

function contextModelChanged(previous?: string, next?: string): boolean {
  if (!previous || !next?.trim()) return false
  const provider = (model: string) => model.slice(0, Math.max(0, model.lastIndexOf('/'))).trim().toLowerCase()
  return normalizeModelKey(previous) !== normalizeModelKey(next)
    || Boolean(provider(previous) && provider(next) && provider(previous) !== provider(next))
}

/** 归一模型名：去 provider/ 前缀与尾部思考档位后缀（-xhigh / (High) 等）以便查窗口表 */
export function normalizeModelKey(model?: string): string {
  if (!model || typeof model !== 'string') return ''
  let s = model.trim().toLowerCase()
  if (!s) return ''
  const slash = s.lastIndexOf('/')
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1)
  s = s.replace(/\s*\((?:off|minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i, '')
  s = s.replace(/[\s_]+/g, '-')
  s = s.replace(/-(?:off|minimal|low|medium|high|xhigh|max|ultra)$/i, '')
  return s.trim()
}

/**
 * 模型上下文窗口启发式查表（仅在 CLI 未直接上报 maxTokens / model_context_window 且目录未命中时兜底）。
 * 数据基于各家官方规格与本地 CLI 注册表实测（2026-12）。
 */
export function inferModelContextWindow(
  model?: string,
  backend?: string
): { maxTokens: number; source: ContextWindowSource } | null {
  const raw = (model ?? '').trim().toLowerCase()
  const key = normalizeModelKey(model)

  if (key || raw) {
    // 显式上下文窗口后缀（如 claude-opus-4-6[1m]、model-2m）
    if (/(?:\[2m\]|[-_:]2m\b)/.test(raw)) return { maxTokens: 2_000_000, source: 'inferred' }
    if (/(?:\[1m\]|[-_:]1m\b)/.test(raw)) return { maxTokens: 1_000_000, source: 'inferred' }

    // Google Gemini / Antigravity 模型族（2.0 / 2.5 / 3 / 4 / orchestrator 均为 1M 窗口）
    if (/^(?:gemini-|.*gemini-pro-orchestrator|orchestrator)/.test(key)) {
      return { maxTokens: 1_000_000, source: 'inferred' }
    }

    // Anthropic Claude 族（5 代默认 1M，4 代及以下默认 200k；显式 [1m] 已在上方命中）
    if (/^claude-(?:fable|opus|sonnet|mythos)-5(?:$|[.-])/.test(key)) {
      return { maxTokens: 1_000_000, source: 'inferred' }
    }
    if (/^claude-/.test(key)) {
      return { maxTokens: 200_000, source: 'inferred' }
    }

    // OpenAI GPT / o-series
    if (/^gpt-6/.test(key)) return { maxTokens: 1_000_000, source: 'inferred' }
    if (/^gpt-5/.test(key) || /codex/.test(key)) return { maxTokens: 400_000, source: 'inferred' }
    if (/^gpt-4\.1/.test(key)) return { maxTokens: 1_047_576, source: 'inferred' }
    if (/^gpt-4o/.test(key)) return { maxTokens: 128_000, source: 'inferred' }
    if (/^o[134](?:$|-)/.test(key)) return { maxTokens: 200_000, source: 'inferred' }

    // 智谱 GLM 族（对齐 ZCode 内置 zcode-builtin.json 规则）
    if (/^glm-5\.3-flash/.test(key) || /^glm-5\.2/.test(key)) return { maxTokens: 1_000_000, source: 'inferred' }
    if (/^glm-5\.[34]/.test(key)) return { maxTokens: 500_000, source: 'inferred' }
    if (/^glm-(?:5(?:\.1|v|-turbo)?|4\.[67])/.test(key)) return { maxTokens: 200_000, source: 'inferred' }
    if (/^glm-4/.test(key)) return { maxTokens: 128_000, source: 'inferred' }

    // DeepSeek 族（v4/flash/pro 在 dsh 为 1M；v3/r1/chat/reasoner 为 128k）
    if (/^deepseek-(?:v4|flash|pro)/.test(key)) return { maxTokens: 1_000_000, source: 'inferred' }
    if (/^deepseek/.test(key)) return { maxTokens: 128_000, source: 'inferred' }

    // Kimi / Qwen / MiniMax / 腾讯混元常见模型
    if (/^kimi-k[23]/.test(key)) return { maxTokens: 256_000, source: 'inferred' }
    if (/^qwen3\.[5-9]/.test(key)) return { maxTokens: 1_000_000, source: 'inferred' }
    if (/^qwen3/.test(key)) return { maxTokens: 262_144, source: 'inferred' }
    if (/^qwen(?:2|-|$)/.test(key)) return { maxTokens: 128_000, source: 'inferred' }
    if (/^minimax-m[34]/.test(key)) return { maxTokens: 1_000_000, source: 'inferred' }
    if (/^minimax-m2/.test(key)) return { maxTokens: 200_000, source: 'inferred' }
    if (/^hy4/.test(key)) return { maxTokens: 200_000, source: 'inferred' }
    if (/^hy3/.test(key)) return { maxTokens: 192_000, source: 'inferred' }
  }

  // Identified but unknown model families must not inherit a different model's window.
  if (raw) return null
  // 尚无模型名时的保守后端默认兜底（一旦收到真实 model 或 provider maxTokens 立即覆盖）
  if (backend === 'claude') return { maxTokens: 200_000, source: 'inferred' }
  if (backend === 'agy') return { maxTokens: 1_000_000, source: 'inferred' }
  if (backend === 'dsh') return { maxTokens: 1_000_000, source: 'inferred' }
  if (backend === 'workbuddy') return { maxTokens: 200_000, source: 'inferred' }
  return null
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
}

function nonNegInt(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined
}

function unitRate(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined
}

/** 计算上下文占用比（0..1，上限未知时返回 null；超限时保留真实比值方便展示 >100%） */
export function computeContextRatio(usage: TaskContextUsage | undefined | null): number | null {
  if (!usage || usage.pendingMeasurement || !Number.isFinite(usage.usedTokens) || usage.usedTokens < 0) return null
  if (!usage.maxTokens || !Number.isFinite(usage.maxTokens) || usage.maxTokens <= 0) return null
  return usage.usedTokens / usage.maxTokens
}

/** 计算三档预警级别：normal（<65%）/ warn（65%-84%）/ critical（≥85% 或逼近自动压缩线） */
export function contextAlertTier(usage: TaskContextUsage | undefined | null): ContextAlertTier {
  if (!usage || usage.pendingMeasurement || usage.aggregateFallback) return 'normal'
  const ratio = computeContextRatio(usage)
  const threshold = usage.autoCompactThresholdTokens
  if (threshold && threshold > 0 && usage.usedTokens >= threshold * 0.95) return 'critical'
  if (ratio !== null && ratio >= CONTEXT_CRITICAL_RATIO) return 'critical'
  if (threshold && threshold > 0 && usage.usedTokens >= threshold * 0.80) return 'warn'
  if (ratio !== null && ratio >= CONTEXT_WARN_RATIO) return 'warn'
  return 'normal'
}

/** 计算缓存命中率（0..1）：优先使用后端直报值，否则用 cacheReadTokens / inputTokens */
export function computeCacheHitRate(
  usage: Pick<TaskContextUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheHitRate'> | undefined | null
): number | null {
  if (!usage) return null
  if (typeof usage.cacheHitRate === 'number' && Number.isFinite(usage.cacheHitRate) && usage.cacheHitRate >= 0) {
    return Math.min(1, usage.cacheHitRate)
  }
  const input = usage.inputTokens
  const read = usage.cacheReadTokens
  if (typeof input === 'number' && input > 0 && typeof read === 'number' && read >= 0) {
    return Math.min(1, read / input)
  }
  return null
}

/** 格式化上下文占用百分比（如 42% / 99.5% / <1%） */
export function formatContextPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return '--'
  const pct = ratio * 100
  if (pct > 0 && pct < 1) return '<1%'
  if (pct >= 100) return `${Math.round(pct)}%`
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1).replace(/\.0$/, '')}%`
}

/**
 * 合并上下文快照增量：
 * 1. 模型变化时允许刷新推断上限；同模型下严格保留高优先级上限（provider > catalog > inferred）；
 * 2. 自动维护压缩计数：显式 compactEvent，或同会话中上下文出现断崖回落（prev≥30k 且降至 ≤55%，距上次压缩 >10s）；
 * 3. 保留前序分项 breakdown / compactions / lastCompactedAt 不被稀疏补丁抹掉。
 */
export function mergeContextUsage(
  prev: TaskContextUsage | undefined,
  patch: ContextUsagePatch,
  opts?: { backend?: string }
): TaskContextUsage {
  const now = typeof patch.updatedAt === 'number' && Number.isFinite(patch.updatedAt) ? patch.updatedAt : Date.now()
  const model = (typeof patch.model === 'string' && patch.model.trim()) ? patch.model.trim() : prev?.model
  const modelChanged = contextModelChanged(prev?.model, model)
  const measured = nonNegInt(patch.usedTokens)
  const reset = modelChanged || patch.compactEvent === true
  const prior = reset ? undefined : prev
  const pendingMeasurement = measured === undefined && (!prior || prior.pendingMeasurement)
  const aggregateFallback = measured !== undefined ? patch.aggregateFallback : prior?.aggregateFallback
  const nextUsed = measured ?? prior?.usedTokens ?? 0
  const incomingMax = positiveInt(patch.maxTokens)
  const incomingSource: ContextWindowSource | undefined = incomingMax
    ? (patch.maxTokensSource ?? 'provider')
    : undefined

  let maxTokens = modelChanged ? undefined : prev?.maxTokens
  let maxTokensSource: ContextWindowSource | undefined = modelChanged ? undefined : prev?.maxTokensSource

  if (incomingMax && incomingSource) {
    const prevRank = maxTokens && maxTokensSource ? SOURCE_PRIORITY[maxTokensSource] : 0
    const nextRank = SOURCE_PRIORITY[incomingSource]
    if (!maxTokens || nextRank >= prevRank) {
      maxTokens = incomingMax
      maxTokensSource = incomingSource
    }
  }
  if (!maxTokens) {
    const inferred = inferModelContextWindow(model, opts?.backend)
    if (inferred) {
      maxTokens = inferred.maxTokens
      maxTokensSource = inferred.source
    }
  }

  const prevCompactions = prev?.compactions ?? 0
  const reportedCompactions = nonNegInt(patch.compactions)
  let compactions = Math.max(prevCompactions, reportedCompactions ?? 0)
  let lastCompactedAt = patch.lastCompactedAt ?? prev?.lastCompactedAt
  const explicitCompact = patch.compactEvent === true
  if (explicitCompact) {
    // 若补丁已同时给出权威累计压缩次数（如落盘读侧的 compactions），不再叠加 +1，避免双计；
    // 纯事件型上报则在 5 秒防抖窗口外递增一次。
    if (reportedCompactions === undefined && (!lastCompactedAt || now - lastCompactedAt > 5_000)) {
      compactions += 1
    }
    lastCompactedAt = now
  } else if (reportedCompactions !== undefined && reportedCompactions > prevCompactions) {
    lastCompactedAt = patch.lastCompactedAt ?? now
  } else if (
    prev
    && !modelChanged
    && !prev.aggregateFallback
    && patch.aggregateFallback !== true
    && (!opts?.backend || !EXPLICIT_COMPACT_BACKENDS.has(opts.backend))
    && prev.usedTokens >= 30_000
    && patch.usedTokens !== undefined
    && nextUsed > 0
    && nextUsed <= prev.usedTokens * 0.55
    && (!lastCompactedAt || now - lastCompactedAt > 10_000)
  ) {
    // 隐式压缩检测（仅限无显式压缩帧的后端，且排除模型切换与聚合兜底）
    compactions += 1
    lastCompactedAt = now
  }

  const details = measured === undefined ? prior : undefined
  const inputTokens = nonNegInt(patch.inputTokens) ?? details?.inputTokens
  const cacheReadTokens = nonNegInt(patch.cacheReadTokens) ?? details?.cacheReadTokens
  const cacheWriteTokens = nonNegInt(patch.cacheWriteTokens) ?? details?.cacheWriteTokens
  const outputTokens = nonNegInt(patch.outputTokens) ?? details?.outputTokens
  const reasoningTokens = nonNegInt(patch.reasoningTokens) ?? details?.reasoningTokens
  const explicitHitRate = unitRate(patch.cacheHitRate)
  const cacheHitRate = explicitHitRate ?? computeCacheHitRate({ inputTokens, cacheReadTokens }) ?? details?.cacheHitRate

  const autoCompactThresholdTokens = patch.clearAutoCompactThreshold ? undefined :
    positiveInt(patch.autoCompactThresholdTokens) ?? (modelChanged || maxTokens !== prev?.maxTokens ? undefined : prev?.autoCompactThresholdTokens)
  const breakdown = Array.isArray(patch.breakdown) && patch.breakdown.length > 0
    ? patch.breakdown.filter((item) => item && typeof item.source === 'string' && ((item.chars ?? 0) > 0 || (item.tokens ?? 0) > 0))
    : prior?.breakdown

  return {
    usedTokens: nextUsed,
    ...(pendingMeasurement ? { pendingMeasurement: true } : {}),
    ...(aggregateFallback ? { aggregateFallback: true } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(maxTokensSource ? { maxTokensSource } : {}),
    ...(autoCompactThresholdTokens !== undefined ? { autoCompactThresholdTokens } : {}),
    ...(model ? { model } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    ...(compactions > 0 ? { compactions } : {}),
    ...(lastCompactedAt !== undefined ? { lastCompactedAt } : {}),
    ...(breakdown?.length ? { breakdown } : {}),
    updatedAt: now
  }
}

/** 结构等价比较（忽略 updatedAt 抖动），避免重复落库与多余 IPC 广播 */
export function sameContextUsage(a?: TaskContextUsage, b?: TaskContextUsage): boolean {
  if (!a || !b) return a === b
  if (
    a.usedTokens !== b.usedTokens
    || a.pendingMeasurement !== b.pendingMeasurement
    || a.aggregateFallback !== b.aggregateFallback
    || a.maxTokens !== b.maxTokens
    || a.maxTokensSource !== b.maxTokensSource
    || a.autoCompactThresholdTokens !== b.autoCompactThresholdTokens
    || a.model !== b.model
    || a.inputTokens !== b.inputTokens
    || a.cacheReadTokens !== b.cacheReadTokens
    || a.cacheWriteTokens !== b.cacheWriteTokens
    || a.outputTokens !== b.outputTokens
    || a.reasoningTokens !== b.reasoningTokens
    || a.cacheHitRate !== b.cacheHitRate
    || a.compactions !== b.compactions
    || a.lastCompactedAt !== b.lastCompactedAt
  ) return false
  const ba = a.breakdown ?? []
  const bb = b.breakdown ?? []
  if (ba.length !== bb.length) return false
  for (let i = 0; i < ba.length; i++) {
    if (ba[i].source !== bb[i].source || ba[i].chars !== bb[i].chars || ba[i].tokens !== bb[i].tokens) return false
  }
  return true
}

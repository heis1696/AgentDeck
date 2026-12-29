import type { ThinkingLevel } from '../../../shared/types'
import { ladderFor, resolveThinkingLevel } from '../../../shared/thinking'
import { isJsonObject, jsonObject } from '../cli-common'
import { resolveCli, probeCli, type ResolvedCli } from '../cli-locator'
import { CodexRpcConnection } from '../codex-rpc'

/** 思考档位 → Codex 的 model_reasoning_effort 实际下发值（通用换算器换算后）：'off' 不是 codex 的合法
 *  effort 值，老 gpt-5 系用 minimal 表达最接近关闭的档（新 gpt-6 系经梯子最低档落到 low，不会出 off） */
function codexEffortValue(value: string): string {
  return value === 'off' ? 'minimal' : value
}

// ---- reasoning efforts 发现（codex app-server model/list，不耗额度） ----

/** 发现结果内存缓存（按「codex 版本 + 模型」，10 分钟）与并发去重 */
const CODEX_EFFORTS_TTL_MS = 10 * 60 * 1000
const codexEffortsCache = new Map<string, { at: number; efforts: string[] | null }>()
const codexEffortsInflight = new Map<string, Promise<string[] | null>>()
const codexVersionCache = new Map<string, string>()

async function cachedCodexVersion(resolved: ResolvedCli): Promise<string> {
  const hit = codexVersionCache.get(resolved.origin)
  if (hit) return hit
  const probed = await probeCli('codex')
  const version = probed.version ?? ''
  codexVersionCache.set(resolved.origin, version)
  return version
}

/** 从 model/list 响应里取目标模型的档位表：按模型名（大小写不敏感）命中；没给模型名取默认模型；
 *  给了名字但清单里没有 → null（回落模型名推断，不拿默认模型的档位冒充探测结果） */
export function parseCodexModelEfforts(data: unknown, model?: string): string[] | null {
  if (!Array.isArray(data)) return null
  const entries = data.filter(isJsonObject) as Array<Record<string, unknown>>
  const wanted = model?.trim().toLowerCase()
  const nameOf = (e: Record<string, unknown>) => (typeof e.model === 'string' && e.model ? e.model : typeof e.id === 'string' ? e.id : '')
  const entry = wanted
    ? entries.find((e) => nameOf(e).toLowerCase() === wanted)
    : entries.find((e) => e.isDefault === true)
  if (!entry || !Array.isArray(entry.supportedReasoningEfforts)) return null
  const efforts = entry.supportedReasoningEfforts
    .filter(isJsonObject)
    .map((e) => (typeof e.reasoningEffort === 'string' ? e.reasoningEffort : ''))
    .filter(Boolean)
  return efforts.length ? [...new Set(efforts)] : null
}

/** model/list 探测的初始化和所有分页共享 8 秒预算。 */
export async function fetchCodexEfforts(resolved: ResolvedCli, model?: string): Promise<string[] | null> {
  const deadline = performance.now() + 8_000
  const remaining = () => Math.max(1, deadline - performance.now())
  let rpc: CodexRpcConnection | undefined
  try {
    rpc = new CodexRpcConnection(resolved)
    await rpc.initialize(remaining())
    let cursor: string | undefined
    const seen = new Set<string>()
    for (let page = 0; page < 5 && performance.now() < deadline; page++) {
      const result = jsonObject(await rpc.request('model/list', cursor ? { cursor } : {}, { timeoutMs: remaining() }))
      const efforts = parseCodexModelEfforts(result.data, model)
      if (efforts) return efforts
      if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor)) break
      cursor = result.nextCursor
      seen.add(cursor)
    }
    return null
  } catch {
    return null
  } finally {
    void rpc?.close().catch(() => {})
  }
}

/**
 * 发现当前 codex + 模型支持的 reasoning efforts（`codex app-server` 的 model/list，不耗额度）。
 * 结果按「codex 版本 + 模型」内存缓存 10 分钟、并发去重；任何失败（未安装/超时/协议不认）返回
 * null，调用方回落模型名推断，不影响回合。
 */
export async function resolveCodexReasoningEfforts(model?: string): Promise<string[] | null> {
  const resolved = resolveCli('codex')
  if (!resolved) return null
  let version = ''
  try {
    version = await cachedCodexVersion(resolved)
  } catch { version = '' }
  const key = `${version}|${model?.trim().toLowerCase() ?? ''}`
  const hit = codexEffortsCache.get(key)
  if (hit && Date.now() - hit.at < CODEX_EFFORTS_TTL_MS) return hit.efforts
  const inflight = codexEffortsInflight.get(key)
  if (inflight) return inflight
  const task = fetchCodexEfforts(resolved, model)
    .then((efforts) => {
      codexEffortsCache.set(key, { at: Date.now(), efforts })
      return efforts
    })
    .catch(() => null)
    .finally(() => codexEffortsInflight.delete(key))
  codexEffortsInflight.set(key, task)
  return task
}

/** 设了 thinking 时的实际 effort：CLI 发现结果优先（无则模型名推断梯子），经通用换算器换算 */
export async function resolveCodexEffort(thinking: ThinkingLevel, model?: string, thinkingProtocol?: string): Promise<string> {
  const efforts = await resolveCodexReasoningEfforts(model)
  const { ladder } = ladderFor({ backend: 'codex', model, thinkingProtocol }, efforts)
  return codexEffortFor(thinking, ladder)
}

/** 换算纯函数（smoke 固化）：梯子 × 请求档 → model_reasoning_effort 值 */
export function codexEffortFor(thinking: ThinkingLevel, ladder: string[]): string {
  return codexEffortValue(resolveThinkingLevel(ladder, thinking, { canDisable: false }).value)
}

// ZCode 后端适配器：spawn `zcode app-server --stdio`，讲 "ZCode Protocol"。
// 协议要点（逆向自 zcode.cjs 0.16.3，2026-08 实测；3.12.3 复核，2026-09）：
//   - 换行分隔 JSON。请求 {id,method,params}，响应 {id,result|error}，通知 {method,params}
//   - 模型不随 create/resume 传（strict schema，create 带了执行期也带不住 options）：
//     统一在会话建立后走 session/setModel {sessionId, model:{providerId, modelId,
//     options?:{reasoningLevel}}}，reasoning 模型必须带 level（报 "Reasoning level is
//     required"）；旧 runtimeModel 内联块已整体移除，传了报 Unrecognized key。
//     resume 后无条件 setModel（钉选或目录默认）——旧协议会话的历史模型在新注册表
//     里不可解析，缺了这步回合报 "Select a model before continuing"
//   - session/create 会先收到服务端请求 session/requestRuntimePreferences（必须应答扁平对象）
//   - session/subscribe {sessionId, deliveryKind:"desktop-continuous"} 开启事件推送
//   - session/send {sessionId, content} 派发提示词
//   - 事件流：session/event（含 model.streaming 文本增量、回合终态）、
//             state.updated（会话状态机）、v4/telemetry/event（turn.terminal 等）
//   - 内置 provider 目录（3.19.1 复核，2026-11）：裸启动的 CLI 自行推导目录路径会卡在旧版本
//     （新模型不存在，setModel 报 "Provider Registry 中不存在 Model"），必须像桌面端一样经
//     环境变量显式传入（zcodeProviderRuntimeEnv）；模型档位词表无法查询，setModel 被注册表以
//     档位理由拒绝时按回退序列重试（setModelWithLevelFallback）
import fs from 'node:fs'
import type { BackgroundTaskKind, ContextUsagePatch, ContextBreakdownItem, MonitorEventLiveness, MonitorEventProgress, TaskEvent, ThinkingLevel } from '../../shared/types'
import type { AgentBackend, BackendBackgroundObservation, BackendSession, BackendSessionEvents, BackendTurnEndReason, BackendTurnStamp, BackgroundTaskQueryResult, BackgroundWaitController, BackgroundWaitMonitorRequest, TurnMonitorController, TurnMonitorRequest } from './types'
import { bindTurn, turnErrorWithReason } from './types'
import { attachBackgroundWaitMonitor } from './background-tasks'
import { openTurnSettleMonitor } from '../execution/turn-settle-monitor'
import { isJsonObject, resolveBackendCwd, type JsonObject } from './cli-common'
import { ZcodeConnection, type ZcodeWireMessage } from './zcode-transport'
import { compactToolArgs, mergeTurnTexts as mergeTexts, runtimePreferences, sessionEvent, zcodeRecord, zcodeString } from './zcode-protocol'
import { parseEditMeta } from './edit-meta'
import {
  backgroundEntryFromUpdate,
  backgroundTaskLabel,
  bgCallbackGraceMs,
  bgDrainGraceMs,
  bgStaleCapMs,
  bgWaitCapMs,
  createZcodeBackgroundLedger,
  extractBackgroundOutputPathFromToolResult,
  extractBackgroundTaskIdFromToolResult,
  formatBgDuration,
  hasBackgroundStartHints,
  isBackgroundCallbackTurnStart,
  isZcodeBackgroundUpdate,
  toZcodeBackgroundWait,
  zcodeBackgroundHasProgress,
  type ZcodeBackgroundEntry
} from './zcode-background'
import { isAgentDeckMcpToolName } from '../mcp-delegation-server'
import {
  buildModelSelectionFromCliConfig as buildModelSelection,
  ensureZcodeCliConfig as ensureCliConfig,
  ensureZcodeCliProviderConfig as ensureProviderConfig,
  findZcodeBundle as findBundle,
  isReasoningLevelRejection,
  listZcodeModels as listModels,
  modelLevelAdjustment,
  modelLevelFallbacks,
  resolveNodeRuntime as resolveNode,
  resolveZcodeModelContextWindow,
  zcodeDefaultPaths as defaultPaths,
  zcodeProviderRuntimeEnv,
  type ZcodeModelSelection
} from './zcode-config'

/** 模型档位回退与 provider 运行时 env 的纯函数面（smoke 直连固化）：尝试序列 / 拒绝识别 / 生效档位说明 / env */
export { isReasoningLevelRejection, modelLevelAdjustment, modelLevelFallbacks, zcodeProviderRuntimeEnv }


const asString = zcodeString

/** 已收尾回合 turnId 的记录上限：迟到帧只在收尾后一两秒内出现，保留最近若干个即可 */
const CLOSED_TURN_LIMIT = 64

/** 回合裁决上限：send 之后服务端静默此时长仍不给终态的兜底（测试用 AGENTDECK_TURN_CAP_MS 缩短）。
 *  按「静默」计而不是按回合总时长——回合期间每条事件都会重置它（见 settleCapRenewers）。 */
function turnSettleCapMs(): number {
  const env = Number(process.env.AGENTDECK_TURN_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 30 * 60 * 1000
}

export function zcodeDefaultPaths(): string[] {
  return defaultPaths()
}

/**
 * 解析运行 zcode.cjs 的 Node。
 * zcode.cjs 依赖 node:sqlite（Node ≥22.5），而 Electron 内置 Node 是 20.x，
 * 所以必须优先用系统 Node；找不到时退回 process.execPath（大概率会报
 * "No such built-in module: node:sqlite"，错误信息里会带这句提示）。
 */
export function resolveNodeRuntime(preferred?: string): { path: string; source: string } {
  return resolveNode(preferred)
}

export function findZcodeBundle(custom?: string): string | null {
  return findBundle(custom)
}

/**
 * 确保 `~/.zcode/cli/config.json` 存在且带 model 配置（app-server 启动必需）。
 * 优先从 GUI 的 `~/.zcode/v2/config.json` 迁移登录态；已有有效配置则不动。
 */
export function ensureZcodeCliConfig(): { ok: boolean; detail: string } {
  return ensureCliConfig()
}

/** 工具参数 JSON 压缩成一行短预览 */
function compactArgs(args?: string): string {
  return compactToolArgs(args)
}

/**
 * 解析模型引用（{providerId, modelId, options?}，注册表引用）。
 * providerId 取自 v2 provider_config.json 的 providerRules；模型 id 按桌面端目录
 * 归一大小写；reasoning 模型自动带 reasoningLevel（defaultVariant 或 thinking 就近档）。
 * 连接（API 预设）替代旧 runtimeModel 内联凭据：upsert 成 v2 注册表的个人
 * provider 规则后按派生 id 引用（写入发生在 app-server 拉起前，回合内即生效）。
 * bundle 提供时模型目录并入最新内置目录的模型（新上模型否则不在目录里）。
 */
export function buildModelSelectionFromCliConfig(
  modelRef?: string,
  connection?: { name: string; baseURL: string; apiKey: string },
  thinking?: ThinkingLevel,
  bundle?: string | null,
  thinkingProtocol?: string
): ZcodeModelSelection | null {
  return buildModelSelection(modelRef, connection, thinking, bundle, thinkingProtocol)
}

/**
 * 注册表是档位权威：本地目录给的首选被拒（缺档位 / 档位不支持）时按回退序列就近重试；
 * 全部被拒抛首个错误，非档位错误（ModelNotFound 等）原样上抛——那是真实的模型/配置问题。
 * 返回实际生效的 reasoningLevel（不带档位为 undefined）。
 */
async function setModelWithLevelFallback(conn: ZcodeConnection, sessionId: string, selection: ZcodeModelSelection, thinking?: ThinkingLevel): Promise<string | undefined> {
  let firstRejection: unknown
  for (const level of modelLevelFallbacks(selection, thinking)) {
    const model: ZcodeModelSelection = level === undefined
      ? { providerId: selection.providerId, modelId: selection.modelId }
      : { providerId: selection.providerId, modelId: selection.modelId, options: { reasoningLevel: level } }
    try {
      await conn.request('session/setModel', { sessionId, model })
      return level
    } catch (error) {
      if (!(error instanceof Error) || !isReasoningLevelRejection(error.message)) throw error
      firstRejection ??= error
    }
  }
  throw firstRejection
}

/**
 * 委派解析用的回合文本来源合并。
 * 终态全文（服务端完整回复，带消息分隔、可含未流式展示的思考内容）与流式累计
 * （全部中间消息的裸拼接）都可能独占含有 <delegate> 标记，长度不能当完整性代理。
 * 包含判断空白不敏感；互含时取终态全文（保真消息边界）；互不包含时拼接，重复
 * 解析由 parseDelegatesMerged 按 to+prompt 去重。
 */
export function mergeTurnTexts(full: string, streamed: string): string {
  return mergeTexts(full, streamed)
}

/** 非负有限数取整（上下文/缓存 token 计数用） */
function countOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined
}

/** 正有限数取整（窗口上限/阈值用） */
function positiveCountOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/** cache 载荷（两种结构共用）：读/写/总输入/命中率；总输入不超过 usedTokens */
function contextCacheFields(rawCache: unknown, usedTokens: number | undefined): Pick<ContextUsagePatch, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheHitRate'> {
  const cache = zcodeRecord(rawCache)
  if (!Object.keys(cache).length) return {}
  const cacheReadTokens = countOf(cache.cacheReadTokens ?? cache.readTokens ?? cache.read)
  const cacheWriteTokens = countOf(cache.cacheWriteTokens ?? cache.writeTokens ?? cache.cacheCreationTokens ?? cache.write)
  const reportedInput = countOf(cache.inputTokens ?? cache.input ?? cache.totalInputTokens)
  const derivedInput = cacheReadTokens !== undefined || cacheWriteTokens !== undefined
    ? (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    : undefined
  let inputTokens = reportedInput ?? derivedInput
  // 契约：inputTokens 为当步总输入，绝不超过当步完整上下文占用
  if (inputTokens !== undefined && usedTokens !== undefined && inputTokens > usedTokens) inputTokens = usedTokens
  const reportedHit = typeof cache.latestHitRate === 'number' && Number.isFinite(cache.latestHitRate)
    ? cache.latestHitRate
    : typeof cache.hitRate === 'number' && Number.isFinite(cache.hitRate) ? cache.hitRate : undefined
  const cacheHitRate = reportedHit !== undefined && reportedHit >= 0 && reportedHit <= 1 ? reportedHit : undefined
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {})
  }
}

/** breakdown 载荷：只保留有来源且有内容量的分项 */
function contextBreakdown(raw: unknown): ContextBreakdownItem[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const items: ContextBreakdownItem[] = []
  for (const entry of raw) {
    if (!isJsonObject(entry) || typeof entry.source !== 'string' || !entry.source.trim()) continue
    const chars = countOf(entry.chars)
    const tokens = countOf(entry.tokens)
    if (chars !== undefined && chars > 0) items.push({ source: entry.source, chars })
    else if (tokens !== undefined && tokens > 0) items.push({ source: entry.source, tokens })
  }
  return items.length ? items : undefined
}

/**
 * 解析 ZCode 上下文占用（smoke 直连固化）。兼容两种实际结构：
 * a) `state.updated` 的 `patch.contextUsage`：`{ used, size, cache?, breakdown? }`；
 * b) 嵌套形 `{ contextWindow: { usedTokens, maxTokens, autoCompactThresholdTokens?, cache?, breakdown? } }`
 *   （也接受整条 patch 直接传入，内部会取 `contextUsage`）。
 * 映射：usedTokens=used、maxTokens=size、maxTokensSource='provider'；无有效 usedTokens 时返回 null。
 */
export function parseZcodeContextUsage(raw: unknown, model?: string): ContextUsagePatch | null {
  const root = zcodeRecord(raw)
  if (!Object.keys(root).length) return null
  // 允许传整条 patch：取其中的 contextUsage 再解析
  if (isJsonObject(root.contextUsage)) return parseZcodeContextUsage(root.contextUsage, model)
  const nested = zcodeRecord(root.contextWindow)
  const isNested = Object.keys(nested).length > 0
  const usedTokens = isNested ? countOf(nested.usedTokens ?? nested.used) : countOf(root.used ?? root.usedTokens)
  if (usedTokens === undefined) return null
  const maxTokens = isNested ? positiveCountOf(nested.maxTokens ?? nested.size) : positiveCountOf(root.size ?? root.maxTokens)
  const autoCompactThresholdTokens = isNested
    ? positiveCountOf(nested.autoCompactThresholdTokens ?? nested.autoCompactThreshold)
    : positiveCountOf(root.autoCompactThresholdTokens)
  const cache = contextCacheFields(isNested ? nested.cache : root.cache, usedTokens)
  const breakdown = contextBreakdown(isNested ? nested.breakdown : root.breakdown)
  const rawModel = typeof (isNested ? nested.model : root.model) === 'string' ? String((isNested ? nested.model : root.model)).trim() : ''
  const label = rawModel || (model?.trim() ? model.trim().slice(model.trim().lastIndexOf('/') + 1) : '')
  return {
    usedTokens,
    ...(maxTokens !== undefined ? { maxTokens, maxTokensSource: 'provider' as const } : {}),
    ...(autoCompactThresholdTokens !== undefined ? { autoCompactThresholdTokens } : {}),
    ...(label ? { model: label } : {}),
    ...cache,
    ...(breakdown ? { breakdown } : {})
  }
}

/** 回合终态 usage 的宽松取数（ZCode 各版本字段名不一），用于无实时推送时的兜底快照 */
function zcodeUsageAmounts(raw: unknown): Pick<ContextUsagePatch, 'usedTokens' | 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'outputTokens' | 'reasoningTokens'> | null {
  const usage = zcodeRecord(raw)
  if (!Object.keys(usage).length) return null
  const cache = zcodeRecord(usage.cache)
  const input = countOf(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens)
  const cacheReadTokens = countOf(usage.cacheReadTokens ?? usage.cache_read_input_tokens ?? usage.cached_input_tokens ?? cache.cacheReadTokens ?? cache.read)
  const cacheWriteTokens = countOf(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens ?? cache.cacheWriteTokens ?? cache.write)
  const outputTokens = countOf(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens)
  const reasoningTokens = countOf(usage.reasoningTokens ?? usage.reasoning_tokens ?? usage.reasoning_output_tokens)
  const totalInput = input !== undefined ? input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) : undefined
  const reportedTotal = countOf(usage.totalTokens ?? usage.total_tokens)
  // 实测 ZCode 终态 usage 的 inputTokens 不含 cacheRead、totalTokens 只是 input+output 的计费口径；
  // 上下文占用必须把缓存读/写的输入算进去（与共享契约 inputTokens=总输入的语义一致）。
  const contextTotal = totalInput !== undefined || outputTokens !== undefined ? (totalInput ?? 0) + (outputTokens ?? 0) : undefined
  const usedTokens = contextTotal ?? reportedTotal
  if (usedTokens === undefined) return null
  return {
    usedTokens,
    ...(totalInput !== undefined ? { inputTokens: totalInput } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
  }
}

/** 手动压缩终态等待上限 */
const COMPACT_TERMINAL_TIMEOUT_MS = 120_000

/** zcode 模型目录（Agent 管理的模型下拉用）：cli config 各 provider 的模型键并集 + 默认模型 */
export function listZcodeModels(): { models: string[]; defaultModel?: string } {
  return listModels()
}

export function createZcodeBackend(getPaths: () => { nodePath: string; zcodePath: string }): AgentBackend {
  /**
   * 离线压缩（无活会话时 runner 的入口）：拉起临时 ZcodeConnection 恢复既有会话 →
   * setModel → subscribe → session/compact，等压缩终态并透传上下文快照，finally 安全 kill。
   */
  const compactOfflineSession: NonNullable<AgentBackend['compactSession']> = async ({ sessionId, workdir, model, connection, instructions, onContextUsage }) => {
    const { nodePath, zcodePath } = getPaths()
    const bundle = findBundle(zcodePath || undefined)
    if (!bundle) return { ok: false, error: '找不到 zcode.cjs' }
    const provider = ensureProviderConfig(bundle)
    if (!provider.ok) return { ok: false, error: provider.detail }
    const cfgCheck = ensureCliConfig()
    if (!cfgCheck.ok) return { ok: false, error: cfgCheck.detail }
    const cwd = resolveBackendCwd(workdir)
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`工作目录不存在或不是目录：${cwd}`)
    const node = resolveNode(nodePath || undefined)
    const modelSelection = model?.trim()
      ? buildModelSelection(model, connection, undefined, bundle)
      : buildModelSelection(undefined, undefined, undefined, bundle)
    const label = modelSelection?.modelId ?? (model?.trim() ? model.trim().slice(model.trim().lastIndexOf('/') + 1) : undefined)
    const conn = new ZcodeConnection(node.path, bundle, cwd, zcodeProviderRuntimeEnv(bundle))
    let usage: ContextUsagePatch | undefined
    let settled = false
    let resolveTerminal!: (result: { ok: boolean; error?: string }) => void
    const terminal = new Promise<{ ok: boolean; error?: string }>((resolve) => { resolveTerminal = resolve })
    const finish = (result: { ok: boolean; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveTerminal(result)
    }
    const timer = setTimeout(
      () => finish({ ok: false, error: `上下文压缩超时（${Math.round(COMPACT_TERMINAL_TIMEOUT_MS / 1000)}s 未收到压缩终态）` }),
      COMPACT_TERMINAL_TIMEOUT_MS
    )
    timer.unref?.()
    const report = (patch: ContextUsagePatch) => {
      usage = usage ? { ...usage, ...patch } : patch
      onContextUsage?.(patch)
    }
    const off = conn.onMessage((m: ZcodeWireMessage) => {
      if (m.method === 'zcode.exit') {
        const code = zcodeRecord(m.params).code
        finish({ ok: false, error: `zcode app-server 进程退出${code != null ? ` (code ${code})` : ''}` })
        return
      }
      const event = sessionEvent(m)
      if (event) {
        const { type, payload } = event
        if (payload.contextUsage !== undefined) {
          const parsed = parseZcodeContextUsage(payload.contextUsage, label)
          if (parsed) report(parsed)
        }
        if (type === 'timeline' && asString(payload.timelineType) === 'context_compaction') {
          onContextUsage?.({ compactEvent: true })
          finish({ ok: true })
        }
        return
      }
      if (m.method === 'state.updated') {
        const params = zcodeRecord(m.params)
        const patch = zcodeRecord(params.patch)
        const compacted = asString(params.reason) === 'session_compacted'
        if (patch.contextUsage !== undefined) {
          const parsed = parseZcodeContextUsage(patch.contextUsage, label)
          if (parsed) report(compacted ? { ...parsed, compactEvent: true } : parsed)
          else if (compacted) onContextUsage?.({ compactEvent: true })
        } else if (compacted) {
          onContextUsage?.({ compactEvent: true })
        }
        if (compacted) finish({ ok: true })
        return
      }
      if (m.method === 'v4/telemetry/event') {
        const telemetry = zcodeRecord(m.params)
        if (asString(telemetry.kind) !== 'compaction.terminal') return
        const status = asString(telemetry.status)
        if (status === 'completed' || status === 'success') {
          onContextUsage?.({ compactEvent: true })
          finish({ ok: true })
        } else {
          finish({
            ok: false,
            error: asString(telemetry.errorMessage) || asString(telemetry.errorCode) || `上下文压缩失败: ${status || 'unknown'}`
          })
        }
      }
    })
    try {
      await conn.request('session/resume', {
        sessionId,
        workspace: { workspaceKey: cwd, workspacePath: cwd }
      })
      if (modelSelection) await setModelWithLevelFallback(conn, sessionId, modelSelection)
      await conn.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
      await conn.request('session/compact', {
        sessionId,
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {})
      })
      const result = await terminal
      if (!result.ok) return { ok: false, error: result.error }
      return { ok: true, ...(usage ? { contextUsage: usage } : {}) }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(timer)
      off()
      await conn.kill().catch(() => {})
    }
  }

  return {
    id: 'zcode',
    label: 'ZCode (GLM)',
    thinkingSwitchMode: 'per-turn',
    systemPromptMode: 'fallback',
    delegationTransport: 'mcp',
    // resumeSessionId 走 session/resume（startDshAcpSession 同名参数表之外唯一的服务器端
    // 恢复入口）：对全新 app-server 连接请求恢复既有会话，跨进程生效
    supportsResume: true,
    // forkFromSessionId 走 session/resume → session/fork → session/close → session/resume(mcpServers)
    supportsFork: true,
    // 会话内原生上下文压缩：活会话走 BackendSession.compact，无活会话走 compactSession
    supportsCompact: true,
    compactSession: compactOfflineSession,
    async probe() {
      const { zcodePath, nodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) return { ok: false, detail: '找不到 zcode.cjs（可在设置里手动指定路径）' }
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) return { ok: false, detail: `${provider.detail}（ZCode 桌面端刚更新过的话重启一次 agentdeck 再试）` }
      const node = resolveNode(nodePath || undefined)
      const nodeNote =
        node.source === 'fallback-electron'
          ? '⚠ 未找到系统 Node（zcode 需要 Node ≥ 22.5），将退回内置运行时，可能失败'
          : `node: ${node.path}`
      const cfg = ensureCliConfig()
      if (!cfg.ok) return { ok: false, detail: `${cfg.detail} · ${nodeNote}` }
      return { ok: node.source !== 'fallback-electron', detail: `${bundle} · ${provider.detail} · ${cfg.detail} · ${nodeNote}` }
    },
    async start({ prompt, workdir, mode, model, thinking, thinkingProtocol, connection, mcpEndpoint, events: rawEvents, resumeSessionId, forkFromSessionId, turn }) {
      const { nodePath, zcodePath } = getPaths()
      const bundle = findBundle(zcodePath || undefined)
      if (!bundle) throw new Error('找不到 zcode.cjs')
      const provider = ensureProviderConfig(bundle)
      if (!provider.ok) throw new Error(provider.detail)
      const cfgCheck = ensureCliConfig()
      if (!cfgCheck.ok) throw new Error(cfgCheck.detail)

      const cwd = resolveBackendCwd(workdir)
      if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`工作目录不存在或不是目录：${cwd}`)
      const node = resolveNode(nodePath || undefined)
      // 模型解析（预设连接此时 upsert 进 v2 注册表）必须先于 spawn：app-server 启动时
      // 加载注册表快照，拉起后再写文件它看不到（setModel 报 provider-not-found）
      const modelSelection = model?.trim() ? buildModelSelection(model, connection, thinking, bundle, thinkingProtocol) : null
      // 内置 provider 目录显式指向本地最新一份：裸启动的 CLI 自行推导会卡在旧版本，新模型在注册表里不存在
      const conn = new ZcodeConnection(node.path, bundle, cwd, zcodeProviderRuntimeEnv(bundle))
      /**
       * 常驻连接上"在飞回合"的发射通道：每个回合一个不可变通道（bindTurn 固定住身份），
       * 换回合只换指针、绝不改写既有通道。没有回合身份时退回会话级通道（老调用方零变化），
       * 归属由上层按"未标记回调"处理。
       */
      let active: BackendSessionEvents = turn ? bindTurn(rawEvents, turn) : rawEvents
      const channel = () => active
      const setTurn = (stamp?: BackendTurnStamp) => {
        active = stamp ? bindTurn(rawEvents, stamp) : rawEvents
      }
      /** M6 回合静默判停统一监测句柄：send / 后台回调回合均交权给 MonitorManager('turn')，彻底移除手写定时器与双裁决者。
       *  仅接收有归属的协议消息（attributed-message / tool-phase），无关遥测（如 process/resourceSample）仅记心跳绝不续命（I03/I05）。 */
      let sendTurnMonitor: TurnMonitorController | undefined
      let callbackTurnMonitor: TurnMonitorController | undefined
      const startTurnMonitor = (request: TurnMonitorRequest): TurnMonitorController =>
        channel()?.onTurnMonitorStart?.(request) ?? openTurnSettleMonitor(request, { hostInstanceId: 'zcode-turn-local' })
      const noteTurnActivity = (evidenceKind: 'attributed-message' | 'tool-phase' = 'attributed-message', detail?: string) => {
        sendTurnMonitor?.noteActivity(evidenceKind, detail)
        callbackTurnMonitor?.noteActivity(evidenceKind, detail)
      }
      const noteTurnHeartbeat = (detail?: string) => {
        sendTurnMonitor?.noteHeartbeat(detail)
        callbackTurnMonitor?.noteHeartbeat(detail)
      }
      const emit = (e: Omit<TaskEvent, 'seq' | 'ts'>) => {
        channel()?.onEvent({ ...e, ts: Date.now() })
        noteTurnActivity(e.kind === 'tool' ? 'tool-phase' : 'attributed-message')
      }

      let turnResolver: ((v: { response: string; ok: boolean; error?: string; endReason?: BackendTurnEndReason }) => void) | null = null
      /** 在飞回合的静默监测释放函数：新回合起步/会话关闭时撤掉旧回合的监测器 */
      let releaseSendSettleCap: ((outcome?: 'settled' | 'released', reason?: 'superseded' | 'user-stop' | 'shutdown' | 'disposed') => void) | undefined
      /** 回合身份令牌：每次 send 递增；异步回写共享状态前先核对，旧回合的迟到结果不动新回合 */
      let turnToken = 0
      let currentText = ''
      /** 最后一条 assistant 消息：自上一次工具活动以来累计的文本增量 */
      let lastSegment = ''
      let lastTurnEnd: { response: string; ok: boolean; error?: string } | null = null
      /** 回合内最近一条错误事件（payload.error），终态缺 errorMessage 时兜底 */
      let lastTurnError = ''
      /** 本回合是否仍在进行（send 串行化判断用） */
      let turnActive = false
      /**
       * send 串行化期间：正在停掉被放弃的旧回合。它的收尾终态不再外发
       * （final/onTurnEnd 都不发），否则会立刻 resolve 新回合在 runner 侧的
       * 等待、并把旧回合的终段混进新回合的事件流。
       */
      let swallowingStaleTurnEnd = false
      /** 等待旧回合终态的回调（send 串行化时挂起，终态到达即放行） */
      const turnEndWaiters = new Set<() => void>()
      const flushTurnEndWaiters = () => {
        if (!turnEndWaiters.size) return
        const waiters = [...turnEndWaiters]
        turnEndWaiters.clear()
        for (const w of waiters) w()
      }
      // ── 会话上下文窗口监测（ZCode 原生直报）───────────────────────────────
      /** 最近一次上下文快照（session.compact 回执用） */
      let latestContextUsage: ContextUsagePatch | null = null
      /** 本回合是否已收到 CLI 直报的 contextUsage（决定回合终态是否需要目录兜底） */
      let sawProviderContextUsage = false
      /** 回合开口复位监测状态：兜底按"本回合无直报"判断，不跨回合锁死 */
      const resetContextTurnState = () => {
        sawProviderContextUsage = false
      }
      /** 手动压缩终态 waiter（compaction.terminal / state.updated session_compacted 唤醒） */
      let compactWaiter: { resolve: (result: { ok: boolean; error?: string }) => void; timer: NodeJS.Timeout } | null = null
      /** 当前生效模型名（选择成功前退回 start 入参），用于目录窗口查询与快照标注 */
      const currentModelLabel = (): string | undefined => {
        const raw = (selection?.modelId ?? model ?? '').trim()
        return raw ? raw.slice(raw.lastIndexOf('/') + 1) : undefined
      }
      const wakeCompactWaiter = (result: { ok: boolean; error?: string }) => {
        const waiter = compactWaiter
        if (!waiter) return
        compactWaiter = null
        clearTimeout(waiter.timer)
        waiter.resolve(result)
      }
      const waitCompactTerminal = (timeoutMs: number) => new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          compactWaiter = null
          resolve({ ok: false, error: `上下文压缩超时（${Math.round(timeoutMs / 1000)}s 未收到压缩终态）` })
        }, timeoutMs)
        timer.unref?.()
        compactWaiter = { resolve, timer }
      })
      /** 上报一条实时上下文快照（provider=CLI 直报） */
      const reportContextUsage = (patch: ContextUsagePatch, opts?: { provider?: boolean }) => {
        latestContextUsage = patch
        if (opts?.provider !== false && patch.usedTokens !== undefined) sawProviderContextUsage = true
        channel()?.onContextUsage?.(patch)
      }
      /** 显式压缩事件（只标记，不覆盖最近快照） */
      const emitCompactEvent = () => {
        channel()?.onContextUsage?.({ compactEvent: true })
      }
      /** 回合终态兜底：本回合尚无 CLI 直报时，用终态 usage + 本地 provider 目录窗口补快照。
       *  按快照值去重（同一 usage 可能以多个终态帧到达，甚至晚于 onTurnEnd），不按"每回合一次"锁死。 */
      const maybeEmitUsageFallback = (rawUsage: unknown) => {
        if (sawProviderContextUsage) return
        const amounts = zcodeUsageAmounts(rawUsage)
        if (!amounts) return
        if (
          latestContextUsage
          && latestContextUsage.usedTokens === amounts.usedTokens
          && latestContextUsage.inputTokens === amounts.inputTokens
          && latestContextUsage.outputTokens === amounts.outputTokens
        ) return
        const label = currentModelLabel()
        const maxTokens = resolveZcodeModelContextWindow(label, bundle)
        // provider:false：兜底不算 CLI 实时直报，下一回合仍可再次兜底
        reportContextUsage({
          ...amounts,
          ...(maxTokens !== undefined ? { maxTokens, maxTokensSource: 'catalog' as const } : {}),
          ...(label ? { model: label } : {})
        }, { provider: false })
      }
      /** 流式看门狗：模型偶发无限生成循环（实测 10 分钟吐 1.5MB），超限强制停止 */
      let textOverflowed = false
      const TEXT_LIMIT = 300_000
      /** 工具参数流聚合：toolCallId → {name, args} */
      const toolInputs = new Map<string, { name: string; args: string }>()
      /** 会话 id 容器（事件处理器在赋值前注册，经此读取） */
      const sessionIdHolder = { value: '' }
      // ── 后台任务回调回合（子单 B）：CLI 自己挂后台任务（run_in_background / 后台子代理）
      //    后首回合终态不判完成，等 CLI 发起的回调回合（turn.started 带 backgroundSource）
      //    跑完才算。台账纯函数面在 zcode-background.ts，这里只做状态机接线。
      const bgLedger = createZcodeBackgroundLedger()
      /** 服务端上有回合在跑：我们发的 start/send，或服务端自己起的回调回合 */
      let turnInFlight = false
      /** 逻辑回合开口：start/send 到本逻辑回合收尾（final + onTurnEnd）为止；回调回合同属一个逻辑回合 */
      let logicalOpen = false
      /** 等待态：回合段已正常结束、台账里还有后台任务，等 CLI 回调续跑 */
      let waitingBg = false
      /** 委派扫描文本跨回合段累加（原回合 + 各回调回合），逻辑回合收尾时放进 delegationText */
      let delegationScanAccum = ''
      /** 竞态 1：最近一次「回合在飞时后台任务进入终态」的时间戳（回调回合可能已在 CLI 排队） */
      let lastBgTerminalAt = 0
      /** 本次进入后台等待态的时间戳（等待快照 since 锚点） */
      let bgWaitSince = 0
      /** 竞态 1 宽限定时器：回合刚结束、台账已空，短等 CLI 的回调回合开口再收尾 */
      let bgGraceTimer: NodeJS.Timeout | undefined
      let bgGraceEnded: { response: string; ok: boolean; error?: string; delegationText?: string } | null = null
      /** 开窗回合的 turnId（startBgGraceTimer 记）：窗口内迟到的同 turnId 工具结果允许穿过旧帧过滤补登记 */
      let bgGraceTurnId = ''
      /** 「后台启动迹象」判定输入（每回合段经 resetBgStartHints 重置）：最近工具启动时刻 /
       *  启动后是否已有结果 / 是否见过后台启动文案——成功终态先于后台登记时的迟到窗口开关 */
      let bgLastToolStartAt = 0
      let bgGotResultSinceStart = true
      let bgSawStartText = false
      const resetBgStartHints = () => {
        bgLastToolStartAt = 0
        bgGotResultSinceStart = true
        bgSawStartText = false
      }
      /** 竞态 2 排水定时器：等待态中最后一个任务已移除但 CLI 不发回调，到点自动收尾 */
      let bgDrainTimer: NodeJS.Timeout | undefined
      /** M4 唯一后台等待监测句柄（经宿主 MonitorManager 或独立单次实例裁决，绝不保留双定时器） */
      let bgWaitController: BackgroundWaitController | undefined
      let bgWaitProgress: MonitorEventProgress | undefined
      let bgWaitTaskLiveness: Readonly<Record<string, MonitorEventLiveness>> | undefined
      /** 本次逻辑等待周期的单调剩余总预算与排水窗起始锚点（严禁用墙钟 Date.now() 扣预算，§8 暂停冻结口径一致） */
      let bgWaitRemainingBudgetMs: number | undefined
      let bgWaitDrainStartedMono: number | undefined
      let bgWaitDrainClock: (() => number) | undefined

      /** 清掉等待态全部定时器并收口唯一监测句柄（回调段监测、宽限/排水、后台等待监测） */
      const clearBgWaitTimers = (
        outcome: 'settled' | 'manual-complete' | 'released' = 'released',
        releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
      ) => {
        waitingBg = false
        bgGraceEnded = null
        bgGraceTurnId = ''
        bgWaitProgress = undefined
        bgWaitTaskLiveness = undefined
        bgWaitRemainingBudgetMs = undefined
        bgWaitDrainStartedMono = undefined
        bgWaitDrainClock = undefined
        clearCallbackCap(outcome === 'settled' ? 'settled' : 'released', releaseReason)
        if (bgGraceTimer) { clearTimeout(bgGraceTimer); bgGraceTimer = undefined }
        if (bgDrainTimer) { clearTimeout(bgDrainTimer); bgDrainTimer = undefined }
        const ctrl = bgWaitController
        bgWaitController = undefined
        ctrl?.finish(outcome, releaseReason)
      }

      /** 尽最大努力取消残留后台任务（并发发出、1500ms 兜底，失败/超时不阻塞收尾） */
      const cancelResidualBackgroundTasks = (taskIds: readonly string[]) => {
        if (!taskIds.length) return
        const sessionId = sessionIdHolder.value
        try {
          void Promise.race([
            Promise.all(taskIds.map((taskId) =>
              conn.request('session/cancelBackgroundTask', { sessionId, taskId }).catch(() => {})
            )),
            new Promise((resolve) => setTimeout(resolve, 1500))
          ]).catch(() => {})
        } catch {}
      }

      /** 推送当前等待快照（空台账 → null，UI 清空等待栏） */
      const pushBgWaitSnapshot = () => {
        channel()?.onBackgroundWait?.(toZcodeBackgroundWait(bgWaitSince, bgLedger, true, {
          ...(bgWaitProgress ? { progress: bgWaitProgress } : {}),
          ...(bgWaitTaskLiveness ? { taskLiveness: bgWaitTaskLiveness } : {})
        }))
      }

      /** ZCode 同实例主动查询 v4/conversation/backgroundBashOutput（仅 enforce 模式下由监测采样器调用，§5.4 / §19.2） */
      const queryZcodeBackgroundTask = async (taskId: string, signal?: AbortSignal): Promise<BackgroundTaskQueryResult | null> => {
        const entry = bgLedger.get(taskId)
        const sessionId = sessionIdHolder.value
        if (!entry || !sessionId || bgKindOf(entry) !== 'bash') return null
        try {
          const raw = await conn.request<JsonObject>(
            'v4/conversation/backgroundBashOutput',
            { sessionId, workId: taskId },
            { timeoutMs: 3_000, ...(signal ? { signal } : {}) }
          )
          if (!isJsonObject(raw)) return null
          // 严格校验回包 workId 归属与 output 字段：workId 缺失/不匹配或非预期载荷一律丢弃，绝不跨任务误判 running
          const rawWorkId = asString(raw.workId)
          if (!rawWorkId || rawWorkId !== taskId) return null
          const kind = asString(raw.kind)
          if (kind !== 'output' && kind !== 'unavailable' && kind !== 'unsupported' && kind !== 'read_failed') return null
          if (kind !== 'output') return { kind }
          const status = asString(raw.status)
          if (!status || typeof raw.output !== 'string') return null
          const output = raw.output
          const outputPath = asString(raw.outputPath) || undefined
          const outputBytes = Buffer.byteLength(output, 'utf8')
          const outputSignature = `${outputBytes}|${output.slice(-256)}|${status}`
          return {
            kind: 'output',
            status,
            outputBytes,
            outputSignature,
            ...(outputPath ? { outputPath } : {})
          }
        } catch {
          return null
        }
      }

      // ── M3 观测信号（只增发可选 onMonitorSignal，调用方未提供时零开销）：
      //    这里只描述「目标发生了什么」，不改变任何既有静默/上限/取消裁决。
      /** 台账条目 → 观测信号 kind（兜底登记条目无 kind 时按 toolName 归一，与 normalizeBackgroundKind 同映射） */
      const bgKindOf = (entry: ZcodeBackgroundEntry): BackgroundTaskKind =>
        entry.kind
          ?? (entry.toolName === 'Agent' ? 'subagent'
            : entry.toolName === 'Workflow' ? 'workflow'
              : entry.toolName === 'Bash' ? 'bash'
                : entry.toolName === 'Timer' ? 'timer' : 'other')
      /** 终态 status → 观测 outcome：仅对明确终态状态映射（completed/succeeded/ok → succeeded；
       *  lost → lost；显式失败态 → failed）；缺省（如无 status 的 phase:'stopped'）或未识别状态
       *  返回 undefined（保持 unknown，绝不把不确定终态捏造成成功或失败） */
      const ZCODE_SUCCESS_STATUSES = new Set(['completed', 'succeeded', 'ok'])
      const ZCODE_FAILED_STATUSES = new Set([
        'failed', 'error', 'killed', 'cancelled', 'canceled',
        'timed_out', 'timeout', 'expired', 'aborted', 'spawn_error'
      ])
      const bgOutcomeForStatus = (status: string | undefined): 'succeeded' | 'failed' | 'lost' | undefined => {
        const normalized = status?.trim().toLowerCase()
        if (!normalized) return undefined
        if (ZCODE_SUCCESS_STATUSES.has(normalized)) return 'succeeded'
        if (normalized === 'lost') return 'lost'
        if (ZCODE_FAILED_STATUSES.has(normalized)) return 'failed'
        return undefined
      }
      /** 台账条目 → 观测信号正文（缺省键不带） */
      const bgObservation = (
        entry: ZcodeBackgroundEntry,
        event: BackendBackgroundObservation['event'],
        outcome?: BackendBackgroundObservation['outcome']
      ): BackendBackgroundObservation => ({
        event,
        providerTaskId: entry.taskId,
        providerSessionId: sessionIdHolder.value || undefined,
        ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
        kind: bgKindOf(entry),
        label: backgroundTaskLabel(entry),
        ...(entry.command ? { command: entry.command } : {}),
        ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
        ...(entry.outputBytes !== undefined ? { outputBytes: entry.outputBytes } : {}),
        ...(entry.outputSignature !== undefined ? { outputSignature: entry.outputSignature } : {}),
        ...(entry.cancellable !== undefined ? { cancellable: entry.cancellable } : {}),
        startedAt: entry.startedAt ?? Date.now(),
        lastActivityAt: entry.lastActivityAt ?? Date.now(),
        ...(entry.status ? { status: entry.status } : {}),
        ...(outcome ? { outcome } : {}),
        inTurn: !waitingBg
      })
      const emitBgMonitorSignal = (observation: BackendBackgroundObservation) => {
        channel()?.onMonitorSignal?.({ type: 'background-task', observation })
      }

      /** 竞态 2 排水窗：等待态中最后一个后台任务被移除，短等 CLI 回调回合；被取消/通知被抑制
       *  而回调永不到来的任务到点即按已有回复收尾，避免空等数小时 */
      const startBgDrainTimer = () => {
        if (bgDrainTimer) { clearTimeout(bgDrainTimer); bgDrainTimer = undefined }
        bgDrainTimer = setTimeout(() => {
          bgDrainTimer = undefined
          if (!waitingBg || bgLedger.size() > 0 || turnInFlight) return
          emit({ kind: 'status', text: '后台任务已结束（无后续回调），本回合已完成' })
          finalizeLogicalTurn(lastTurnEnd ?? { response: currentText, ok: true }, { waitOutcome: 'settled' })
        }, bgDrainGraceMs())
      }

      /** 竞态 1 宽限窗：回合结束前瞬间有后台任务刚进终态（台账已空），CLI 的回调回合可能
       *  已在排队、几十到几百毫秒内触发 turn.started——短等片刻即可无缝接住。
       *  迟到登记窗口（成功终态先于后台登记、台账仍空但有「后台启动迹象」）共用同一窗：
       *  窗口内台账非空 → 到点转正式等待态，仍空 → 按原结果收尾，不伪造 ok。 */
      const startBgGraceTimer = (ended: { response: string; ok: boolean; error?: string; delegationText?: string }, turnId = '') => {
        // 本回合段已结束：放宽 turnInFlight，迟到的 turn.started 才能被识别为回调回合开口
        // （enterBgWait 路径同样置 false，两条等待路径语义一致）
        turnInFlight = false
        if (bgGraceTimer) { clearTimeout(bgGraceTimer); bgGraceTimer = undefined }
        bgGraceEnded = ended
        bgGraceTurnId = turnId
        bgGraceTimer = setTimeout(() => {
          bgGraceTimer = undefined
          bgGraceTurnId = ''
          const pending = bgGraceEnded
          bgGraceEnded = null
          if (!pending || !logicalOpen || waitingBg || turnInFlight) return
          // 宽限期内又有后台任务登记（回调里新起的任务/迟到推送）：转正式等待态，宁可多等
          if (bgLedger.size() > 0) { enterBgWait(); return }
          finalizeLogicalTurn(pending)
        }, bgCallbackGraceMs())
      }

      /** 逻辑回合唯一收尾出口：发 final + onTurnEnd（正常终态/等待上限/回调超时/进程退出都汇到这里） */
      const finalizeLogicalTurn = (
        ended: { response: string; ok: boolean; error?: string; endReason?: BackendTurnEndReason; delegationText?: string },
        opts?: { suppressFinal?: boolean; waitOutcome?: 'settled' | 'manual-complete' | 'released' }
      ) => {
        clearBgWaitTimers(opts?.waitOutcome ?? (ended.ok ? 'settled' : 'released'))
        logicalOpen = false
        turnInFlight = false
        turnActive = false
        delegationScanAccum = ''
        // 先清 UI 等待栏，再发终态（onTurnEnd）
        channel()?.onBackgroundWait?.(null)
        if (swallowingStaleTurnEnd) return
        if (!opts?.suppressFinal) {
          emit({ kind: 'final', text: ended.response || ended.error || '' })
        }
        channel()?.onTurnEnd(ended)
      }

      /** 释放回调回合静默监测器 */
      const clearCallbackCap = (
        outcome: 'settled' | 'released' = 'released',
        releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
      ) => {
        const mon = callbackTurnMonitor
        callbackTurnMonitor = undefined
        mon?.finish(outcome, releaseReason)
      }
      /** 挂载唯一后台等待监测句柄（首次进入等待或排水窗期间新增后台任务时复用） */
      const attachBgWaitController = () => {
        if (bgWaitController) {
          const oldCtrl = bgWaitController
          bgWaitController = undefined
          if (oldCtrl.remainingTotalMs) bgWaitRemainingBudgetMs = oldCtrl.remainingTotalMs()
          oldCtrl.finish('released', 'superseded')
        }
        // M4 后台静默/总上限裁决交权：绝不保留适配器静默杀进程与总上限定时器（I06/I07）；
        // 同一逻辑等待在排水窗重入时严格按单调时钟与 Monitor 暂停冻结后的剩余总预算扣减（§8，绝不用墙钟 Date.now()）
        let remainingTotalMs = bgWaitRemainingBudgetMs ?? bgWaitCapMs()
        if (bgWaitDrainStartedMono !== undefined) {
          const nowMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
          const drainElapsed = Math.max(0, nowMono - bgWaitDrainStartedMono)
          remainingTotalMs = Math.max(0, remainingTotalMs - drainElapsed)
          bgWaitRemainingBudgetMs = remainingTotalMs
          bgWaitDrainStartedMono = undefined
          bgWaitDrainClock = undefined
        }
        const monitorReq: BackgroundWaitMonitorRequest = {
          since: bgWaitSince,
          totalMs: remainingTotalMs,
          tasks: () => bgLedger.list().map((entry) => ({
            taskId: entry.taskId,
            label: backgroundTaskLabel(entry),
            kind: bgKindOf(entry),
            startedAt: entry.startedAt ?? bgWaitSince,
            lastActivityAt: entry.lastActivityAt ?? bgWaitSince,
            ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
            ...(entry.outputBytes !== undefined ? { outputBytes: entry.outputBytes } : {}),
            ...(entry.outputSignature !== undefined ? { outputSignature: entry.outputSignature } : {})
          })),
          queryTask: queryZcodeBackgroundTask,
          onStateChange: (update) => {
            if (!waitingBg || bgLedger.size() === 0) return
            const prevProgress = bgWaitProgress
            bgWaitProgress = update.progress
            bgWaitTaskLiveness = update.taskLiveness
            pushBgWaitSnapshot()
            if (update.progress === 'stalled' && prevProgress !== 'stalled') {
              const currentNames = bgLedger.list().map(backgroundTaskLabel)
              const aliveHint = update.runningTaskIds.length > 0 ? '经主动查询确认仍在运行' : '存活状态未知'
              emit({ kind: 'status', text: `⏳ 后台任务持续 ${formatBgDuration(bgStaleCapMs())} 无新输出（${aliveHint}，未自动取消：${currentNames.join('、')}），继续等待或手动跳过` })
            }
          },
          onCapped: (decision) => {
            if (!waitingBg) return
            const entries = bgLedger.list()
            const currentNames = entries.map(backgroundTaskLabel)
            const capLabel = formatBgDuration(bgWaitCapMs())
            // §19.2 & I07：总上限到期绝不发 session/cancelBackgroundTask 取消任务，绝不按 ok:true 伪造成功，
            // 并经结构化 endReason 告知运行器不得 closeSession 树杀 app-server 下的在跑后台子进程、不得自动重试
            const capError = decision.targetOutcome === 'running'
              ? `等待后台任务达到总上限（${capLabel}），任务仍在运行、被预算截断，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
              : `等待后台任务达到总上限（${capLabel}），结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
            emit({ kind: 'status', text: `⚠ ${capError}` })
            const prev = lastTurnEnd
            bgLedger.clear()
            finalizeLogicalTurn({
              response: prev?.response ?? currentText,
              ok: false,
              error: capError,
              endReason: 'background-wait-capped',
              delegationText: delegationScanAccum || undefined
            }, { suppressFinal: true, waitOutcome: 'released' })
          },
          onReleased: (reason) => {
            if (!waitingBg) return
            const entries = bgLedger.list()
            const currentNames = entries.map(backgroundTaskLabel)
            const degradedError = reason === 'caller-inactive'
              ? `后台任务等待已随运行失活释放，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
              : `后台任务监测已降级或释放，结果尚未确认（未取消后台任务：${currentNames.join('、')}）`
            emit({ kind: 'status', text: `⚠ ${degradedError}` })
            const prev = lastTurnEnd
            bgLedger.clear()
            finalizeLogicalTurn({
              response: prev?.response ?? currentText,
              ok: false,
              error: degradedError,
              endReason: 'background-wait-degraded',
              delegationText: delegationScanAccum || undefined
            }, { suppressFinal: true, waitOutcome: 'released' })
          }
        }
        const hostStart = channel()?.onBackgroundWaitStart
        const nextCtrl = hostStart ? hostStart(monitorReq) : attachBackgroundWaitMonitor(monitorReq)
        // 若 remainingTotalMs===0 在 open() 内同步触发 capped 并收尾，绝不反写已终结句柄
        if (waitingBg && logicalOpen) bgWaitController = nextCtrl
      }
      /** 统一处理等待态中台账重新登记/推进（session.updated 与 tool.updated/result 兜底共用）：
       *  撤销排水窗、若已交权给排水窗则按剩余总预算重新挂载唯一监测器、并推送进展与快照 */
      const onWaitingBgLedgerPopulated = (taskId: string, fp: string, progressed: boolean) => {
        if (!waitingBg) return
        if (bgDrainTimer) { clearTimeout(bgDrainTimer); bgDrainTimer = undefined }
        if (!bgWaitController) {
          attachBgWaitController()
          if (waitingBg) pushBgWaitSnapshot()
          return
        }
        if (progressed) {
          bgWaitController.noteProgress(fp, 'target-status', taskId)
          if (waitingBg) pushBgWaitSnapshot()
        }
      }
      /** 工具结果宣告后台任务时的兜底登记（正文不回放为普通事件）：返回命中的后台任务 id，
       *  内容不命中返回 null。正常回合的 result 分支与迟到登记窗口的旧帧补登记共用。 */
      const registerBackgroundFromToolResult = (toolCallId: string, toolName: string, content: unknown): string | null => {
        const bgId = typeof content === 'string' ? extractBackgroundTaskIdFromToolResult(content) : null
        if (!bgId || bgLedger.has(bgId)) return bgId
        // M3：顺手提取输出文件路径线索记入台账（文件线索不等于进程存活）
        const bgOutputPath = typeof content === 'string' ? extractBackgroundOutputPathFromToolResult(content) : null
        bgLedger.register({ taskId: bgId, toolCallId, toolName: toolName || 'Bash', ...(bgOutputPath ? { outputPath: bgOutputPath } : {}) })
        const registered = bgLedger.get(bgId)
        if (registered) emitBgMonitorSignal(bgObservation(registered, 'registered'))
        // 若正在 post-turn 排水窗中由工具结果兜底登记了新后台任务，同样立即撤排水窗并重挂唯一监测器（防失控永久占槽）
        onWaitingBgLedgerPopulated(bgId, `${bgId}:tool-result`, true)
        return bgId
      }
      /** 进入后台等待：不发 final、不调 onTurnEnd、不 resolve runner 的等待；唯一裁决权交 MonitorManager（M4）。 */
      const enterBgWait = () => {
        clearCallbackCap()
        waitingBg = true
        turnInFlight = false
        bgWaitSince = Date.now()
        bgWaitRemainingBudgetMs = bgWaitCapMs()
        bgWaitDrainStartedMono = undefined
        bgWaitDrainClock = undefined
        bgWaitProgress = undefined
        bgWaitTaskLiveness = undefined
        const names = bgLedger.list().map(backgroundTaskLabel)
        emit({ kind: 'status', text: `⏳ 后台任务还在跑（${names.length} 个：${names.join('、')}），跑完会自动继续` })
        pushBgWaitSnapshot()
        // M6（I05）：撤除靠 bgKeepaliveTimer 伪造心跳续命看门狗的旧机制——
        // 宿主 BackgroundTaskObserver 在进入 post-turn 后台等待时同步 pauseWatchdog 冻结回合看门狗，
        // 把唯一裁决权交给 MonitorManager('background-task')，回调回合开始时恢复看门狗。
        attachBgWaitController()
      }

      /**
       * 逃生舱：跳过后台任务等待（onLaunch 句柄与 BackendSession 双挂载，runner 一键收口）。
       * 显式人工裁决（reasonCode:'manual-complete', endedBy:'caller'）：按当前已有回复完成本逻辑回合，并尝试取消残留后台任务。
       */
      const completeBackgroundWait = async (): Promise<{ ok: boolean; error?: string }> => {
        if (!waitingBg && !bgGraceTimer) return { ok: false, error: '当前不在后台任务等待中' }
        const names = bgLedger.list().map(backgroundTaskLabel)
        const residual = bgLedger.list().map((entry) => entry.taskId)
        const ended = lastTurnEnd ?? { response: currentText, ok: true }
        clearBgWaitTimers('manual-complete')
        bgLedger.clear()
        channel()?.onBackgroundWait?.(null)
        cancelResidualBackgroundTasks(residual)
        emit({ kind: 'status', text: `✓ 已跳过后台任务等待${names.length ? `（${names.join('、')}）` : ''}，按当前回复完成本回合` })
        finalizeLogicalTurn(ended, { waitOutcome: 'manual-complete' })
        return { ok: true }
      }

      /** CLI 自己发起的回调回合：重置回合段状态、按回合上限单独兜底（回调没有 send promise 可挂） */
      const startCallbackTurn = () => {
        clearBgWaitTimers('settled')
        closeTurn(liveTurnId)
        lastBgTerminalAt = 0
        lastTurnEnd = null
        currentText = ''
        lastSegment = ''
        lastTurnError = ''
        textOverflowed = false
        resetContextTurnState()
        resetBgStartHints()
        turnInFlight = true
        turnActive = true
        channel()?.onBackgroundWait?.(null)
        emit({ kind: 'status', text: '▶ 后台任务跑完了，继续执行' })
        const capMs = turnSettleCapMs()
        // M6：回调回合静默判停交权给统一 MonitorManager('turn')，仅被有归属回合协议消息续命，绝不被资源采样续命
        clearCallbackCap('released', 'superseded')
        let callbackEnded = false
        let nextCallbackMonitor: TurnMonitorController | undefined
        nextCallbackMonitor = startTurnMonitor({
          scope: 'zcode-callback',
          idleMs: capMs,
          onTimeout: () => {
            callbackEnded = true
            if (callbackTurnMonitor === nextCallbackMonitor) callbackTurnMonitor = undefined
            if (!turnInFlight || lastTurnEnd || waitingBg) return
            const budget = capMs >= 120_000 ? `${Math.round(capMs / 60000)} 分钟` : `${Math.round(capMs / 1000)} 秒`
            const failed = {
              response: currentText,
              ok: false,
              error: `后台回调回合超时（${budget}无事件）未结束`,
              delegationText: delegationScanAccum || undefined
            }
            // 记下本段终态：之后迟到的 turn.completed 会被去重挡住，不会再收尾一次
            lastTurnEnd = failed
            finalizeLogicalTurn(failed)
          },
          onReleased: (reason) => {
            if (reason === 'shutdown') return
            callbackEnded = true
            if (callbackTurnMonitor === nextCallbackMonitor) callbackTurnMonitor = undefined
            if (!turnInFlight || lastTurnEnd || waitingBg) return
            const failed = {
              response: currentText,
              ok: false,
              error: '后台回调回合监测已释放',
              delegationText: delegationScanAccum || undefined
            }
            lastTurnEnd = failed
            finalizeLogicalTurn(failed)
          }
        })
        if (!callbackEnded && turnInFlight && !lastTurnEnd && !waitingBg) {
          callbackTurnMonitor = nextCallbackMonitor
        }
      }

      // ── 按 turnId 归属 ─────────────────────────────────────────────────
      // 服务端每回合先后发两个终态帧（telemetry turn.terminal，1～2ms 后 turn.completed 带整段旧正文），
      // 标题生成等旁路请求还会带着旧 turnId 迟到一两秒。上层在首帧回调里就能开下一回合并清掉
      // lastTurnEnd，所以只能按 turnId 认帧。帧里没有 turnId（旧版 CLI）时一律按原行为处理。
      /** 已收尾/放弃的 turnId → 正常收尾时的发射通道（放弃的回合为 null） */
      const closedTurns = new Map<string, BackendSessionEvents | null>()
      /** 最近一个产出过内容、尚可能在服务端跑着的回合：超时/停止等没有终态帧的路径靠它认旧帧 */
      let liveTurnId = ''
      /** resume/fork 后、首次 send 前到达的帧只可能属于历史回合 */
      let openingResumed = !!(resumeSessionId || forkFromSessionId)
      const closeTurn = (turnId: string, owner: BackendSessionEvents | null = null) => {
        if (!turnId || closedTurns.has(turnId)) return
        closedTurns.set(turnId, owner)
        if (closedTurns.size > CLOSED_TURN_LIMIT) closedTurns.delete(closedTurns.keys().next().value!)
      }
      const isClosedTurn = (turnId: string): boolean => {
        if (!turnId) return false
        if (openingResumed) closeTurn(turnId)
        return closedTurns.has(turnId)
      }

      /** 压平空白后比较，容忍服务端拼接消息时的换行差异 */
      const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
      const handleTurnEnd = (r: { response: string; ok: boolean; error?: string }, opts?: { force?: boolean }, turnId = '') => {
        // 协议每回合会发两种终态（完整回合回复 + 最后一条消息），只取首个完整版（每回合段去重）
        if (lastTurnEnd) return
        // 首个终态的 response 是完整回合回复：包含本回合所有中间回复（已随 text 事件
        // 流式展示过）。只保留最后一条 assistant 消息，避免 UI 终段全量回显、
        // result 与委派回灌把中间回复再吃一遍上下文
        const full = r.response
        const lastMsg = squash(lastSegment)
        const response = lastMsg && (full === currentText || squash(full).endsWith(lastMsg)) ? lastSegment : full
        // 委派标记可能只出现在终态全文或流式累计的其中一个里：合并两源（mergeTurnTexts）；
        // 且要跨回合段累加（原回合 + 各回调回合），否则原回合里的 <delegate> 标记会丢
        const scan = mergeTurnTexts(full, currentText)
        delegationScanAccum = delegationScanAccum ? mergeTexts(delegationScanAccum, scan) : scan
        const ended = { ...r, response, delegationText: delegationScanAccum || undefined }
        lastTurnEnd = ended
        turnActive = false
        if (turnResolver) {
          const res = turnResolver
          turnResolver = null
          res(ended)
        }
        flushTurnEndWaiters()
        if (swallowingStaleTurnEnd) return
        // 后台等待：回合段正常结束但台账里还有 CLI 自挂的后台任务 → 不判完成，等回调续跑。
        // 失败/被取消、输出超限强制停止、进程退出（force）一律直接收尾，不挂等待态
        if (!opts?.force && ended.ok && logicalOpen) {
          if (bgLedger.size() > 0) {
            enterBgWait()
            return
          }
          // 竞态 1：回合结束前瞬间有后台任务刚进终态（台账已清空），CLI 的回调回合可能
          // 已在排队——挂短宽限窗接住 turn.started，而不是立刻判完成
          if (lastBgTerminalAt > 0 && Date.now() - lastBgTerminalAt <= bgCallbackGraceMs()) {
            startBgGraceTimer(ended, turnId)
            return
          }
          // 迟到登记窗口：成功终态先于后台登记到达（CLI 事件乱序），此刻台账为空但存在
          // 「后台启动迹象」——立刻收尾会让迟到的登记与回调全被旧帧过滤丢弃。挂同一宽限
          // 窗等补登记：窗口内台账非空 → 到点转正式等待态；仍空 → 按原结果收尾，不伪造 ok。
          // 失败/中止/强制收口（上方守卫）与逻辑回合已关闭（logicalOpen）不开窗
          if (hasBackgroundStartHints(
            { lastToolStartAt: bgLastToolStartAt, gotResultSinceLastStart: bgGotResultSinceStart, sawBackgroundStartText: bgSawStartText },
            Date.now(),
            bgCallbackGraceMs()
          )) {
            startBgGraceTimer(ended, turnId)
            return
          }
        }
        finalizeLogicalTurn(ended)
      }

      conn.onMessage((m) => {
        // 连接层合成的进程退出通知：回合仍在途时以错误收尾（lastTurnEnd 已置则本就无人在等）
        if (m.method === 'zcode.exit') {
          const exitError = `zcode app-server 进程退出${zcodeRecord(m.params).code != null ? ` (code ${zcodeRecord(m.params).code})` : ''}${zcodeRecord(m.params).stderr ? `：${String(zcodeRecord(m.params).stderr).slice(0, 300)}` : ''}`
          // 等待手动压缩终态的调用方不能永远挂着：进程退出即失败收场
          wakeCompactWaiter({ ok: false, error: exitError })
          if (lastTurnEnd && logicalOpen) {
            // 等待态（回合段已结束、还在等后台任务）收到退出：lastTurnEnd 已置、
            // 现有去重会挡住，必须在这里以错误收尾本逻辑回合，不能永远挂在等待里
            clearBgWaitTimers()
            finalizeLogicalTurn({ ...lastTurnEnd, ok: false, error: exitError })
          } else if (!lastTurnEnd) {
            handleTurnEnd({ response: '', ok: false, error: exitError }, { force: true })
          }
          return
        }
        // 服务端 → 客户端 请求（有归属的协议控制帧）
        if (m.method === 'session/requestRuntimePreferences' && m.id !== undefined) {
          noteTurnActivity('attributed-message', m.method)
          channel()?.onTurnActivity?.(m.method)
          conn.respond(m.id, runtimePreferences())
          return
        }
        if (m.method && m.id !== undefined && String(m.id).startsWith('server-')) {
          // 通用未知 server-* 控制请求仅作协议应答，不视为有归属回合进展证据（I03/I05）
          conn.respond(m.id, {})
          return
        }
        const event = sessionEvent(m)
        if (event) {
          const { type, payload, turnId } = event
          const stale = isClosedTurn(turnId)
          // 旧回合的帧整个丢弃。例外：session.updated（后台任务台账跨回合有效）与压缩时间线
          if (stale && type !== 'session.updated' && type !== 'timeline') {
            // 迟到登记窗口开放期间：收尾回合的同 turnId 工具结果可能迟到宣告后台任务
            // （成功终态先于登记的乱序帧序）——允许穿过旧帧过滤，仅用于登记，
            // 正文不当普通事件回放（此刻回合段已结束，回放只会污染已交付的终段）
            if (bgGraceTurnId !== '' && turnId === bgGraceTurnId && type === 'tool.updated' && asString(payload.kind) === 'result') {
              registerBackgroundFromToolResult(asString(payload.toolCallId), asString(payload.toolName), zcodeRecord(payload.result).content)
            }
            // 尚未开下一回合时，第二个终态帧的 usage 仍是本回合的上下文兜底来源
            if (payload.usage !== undefined && lastTurnEnd && closedTurns.get(turnId) === channel()) {
              maybeEmitUsageFallback(payload.usage)
            }
            return
          }
          // 正在停掉的旧回合：新通道已经立起，它停下前吐的内容不能进新回合
          const abandoning = swallowingStaleTurnEnd && !!turnId
          if (type === 'model.streaming' || type === 'tool.updated') {
            liveTurnId = turnId || liveTurnId
            if (abandoning) return
          }
          // §5.4 / I03 / I05：仅真实回合协议消息刷新回合空转证据；标题更新/流恢复噪音、心跳及 process/resourceSample 绝不续命
          const isNoisySessionEvent = type === 'session.titleUpdated' || type === 'streamRecovery.updated' || /heartbeat|ping/i.test(type)
          if (!isNoisySessionEvent && !stale) {
            noteTurnActivity(type === 'tool.updated' ? 'tool-phase' : 'attributed-message', type)
            channel()?.onTurnActivity?.(type)
          }
          // 实时上下文占用：任一 session/event 载荷带 contextUsage 即解析上报
          if (payload.contextUsage !== undefined && !stale) {
            const parsed = parseZcodeContextUsage(payload.contextUsage, currentModelLabel())
            if (parsed) reportContextUsage(parsed)
          }
          // 服务端时间线压缩标记（context_compaction）：显式记一次压缩
          if (type === 'timeline' && asString(payload.timelineType) === 'context_compaction') {
            emitCompactEvent()
            wakeCompactWaiter({ ok: true })
          }
          // 回合级错误（invalid_model_request 等）以 payload.error 单独下发、不带在终态里，
          // 先记住最近一条，终态无 errorMessage 时用它还原真实原因
          const turnError = zcodeRecord(payload.error)
          if ((turnError.message || turnError.code) && !stale && !abandoning) {
            lastTurnError = asString(turnError.message) || asString(turnError.code)
            emit({ kind: 'status', text: `⚠ ${lastTurnError}` })
          }
          if (type === 'model.streaming') {
            const k = asString(payload.kind)
            if (k === 'text_delta') {
              const delta = asString(payload.delta)
              currentText += delta
              lastSegment += delta
              emit({ kind: 'text', text: delta })
              if (!textOverflowed && currentText.length > TEXT_LIMIT) {
                textOverflowed = true
                emit({ kind: 'status', text: `⚠ 输出超过 ${TEXT_LIMIT / 1000}KB，疑似模型生成循环，强制停止本回合` })
                conn.request("session/stop", { sessionId: sessionIdHolder.value }).catch(() => {})
                closeTurn(turnId, channel())
                handleTurnEnd({
                  response: currentText.slice(0, TEXT_LIMIT),
                  ok: true,
                  error: undefined
                }, { force: true }, turnId)
              }
            } else if (k === 'tool_input_start') {
              // 工具活动开始：此后的文本属于新的一条 assistant 消息
              lastSegment = ''
              const toolCallId = asString(payload.toolCallId)
              toolInputs.set(toolCallId, { name: asString(payload.toolName), args: '' })
            } else if (k === 'tool_input_delta') {
              const ti = toolInputs.get(asString(payload.toolCallId))
              if (ti) ti.args += asString(payload.delta)
            }
            // tool_input_end / 其余 streaming 子类静默
          } else if (type === 'tool.updated') {
            const k = asString(payload.kind)
            const toolCallId = asString(payload.toolCallId)
            const ti = toolInputs.get(toolCallId)
            const toolName = asString(payload.toolName, ti?.name ?? '')
            // 编辑元数据必须从 tool_input_delta 累积的**原始未截断**入参算（args 字段给的是
            // compactToolArgs 压过的预览，content/old/new 早就被切掉，渲染层没法查看全文）；
            // 原始串解析失败（增量还没收全/坏 JSON）时为 null，不影响事件本身
            const edit = k === 'started' || k === 'result' ? parseEditMeta(toolName, ti?.args) : null
            if (k === 'started') {
              lastSegment = ''
              // 新工具活动开始：竞态 1 的「刚完成」宽限窗不再适用（CLI 明显在跑新东西）
              lastBgTerminalAt = 0
              // 迟到登记窗口判定输入：在途工具起点（started/scheduled 起算，收到 result 即销项）
              bgLastToolStartAt = Date.now()
              bgGotResultSinceStart = false
              emit({
                kind: 'tool',
                text: toolName,
                data: {
                  phase: 'started',
                  toolCallId,
                  args: compactArgs(ti?.args),
                  ...(edit ? { edit } : {})
                }
              })
            } else if (k === 'result') {
              lastSegment = ''
              // 工具已出结果：在途工具的「后台启动迹象」销项
              bgGotResultSinceStart = true
              const res = zcodeRecord(payload.result)
              const preview =
                typeof res.content === 'string'
                  ? res.content.slice(0, 400)
                  : typeof res.content === 'object' && res.content !== null
                    ? JSON.stringify(res.content).slice(0, 400)
                    : ''
              emit({
                kind: 'tool',
                text: toolName,
                data: {
                  phase: 'result',
                  toolCallId,
                  ok: res.success !== false,
                  durationMs: payload.duration ?? zcodeRecord(res.perf).totalMs,
                  preview,
                  ...(edit ? { edit } : {})
                }
              })
              // 兜底登记：result 内容宣告后台任务而台账里没有（session.updated 登记乱序/丢失）。
              // 不在这里报「已启动」：紧随其后的 session.updated 才带 description/command，状态行由它发
              // 内容命中后台启动文案即记「后台启动迹象」（迟到登记窗口的判定输入，与是否登记成功无关）
              if (registerBackgroundFromToolResult(toolCallId, toolName, res.content)) bgSawStartText = true
            } else if (k === 'scheduled') {
              // 排程同样是在途工具（迟到登记窗口的判定输入），正文照旧静默
              bgLastToolStartAt = Date.now()
              bgGotResultSinceStart = false
            }
            // 其余阶段静默
          } else if (payload.response !== undefined && payload.usage !== undefined) {
            // 回合终态：payload 带 response + usage。
            // usage 必须在 handleTurnEnd（同步触发 batcher.close 关门）之前发射，否则会被 batcher 静默丢弃；
            // telemetry 的 turn.terminal 可能先到并已发过 usage/final，此时跳过，避免每回合双份用量
            const alreadyEnded = lastTurnEnd !== null
            if (payload.usage && !alreadyEnded && !swallowingStaleTurnEnd) {
              emit({ kind: 'usage', data: payload.usage })
            }
            // 尚无实时推送时的兜底上下文快照（目录窗口，maxTokensSource='catalog'）
            if (!abandoning) maybeEmitUsageFallback(payload.usage)
            // 必须先记账再收尾：onTurnEnd 里可能同步开下一回合
            closeTurn(turnId, channel())
            handleTurnEnd({
              response: String(payload.response ?? ''),
              ok: payload.resultType !== 'error',
              error: payload.resultType === 'error' ? String(payload.response ?? '') : undefined
            }, undefined, turnId)
          } else if (type === 'turn.completed' || type === 'turn.failed' || asString(payload.kind) === 'turn.terminal') {
            // 0.16.x 服务端的回合终态事实：kind:"turn.terminal" + status/resultType +
            // tokenCount/durationMs/toolCallCount，payload 里没有 response/usage 字段
            // （旧分支在 0.16.5 实测永不命中，漏认会让回合在 send 侧挂到 30 分钟上限）
            const alreadyEnded = lastTurnEnd !== null
            const status = asString(payload.status)
            const failed = type === 'turn.failed' || status === 'failed'
            const interrupted = status === 'interrupted'
            if (!alreadyEnded && !swallowingStaleTurnEnd && (payload.tokenCount !== undefined || payload.durationMs !== undefined)) {
              emit({ kind: 'usage', data: { tokenCount: payload.tokenCount, durationMs: payload.durationMs, toolCallCount: payload.toolCallCount } })
            }
            if (payload.usage !== undefined && !abandoning) maybeEmitUsageFallback(payload.usage)
            closeTurn(turnId, channel())
            handleTurnEnd({
              response: currentText,
              ok: !failed && !interrupted,
              error: failed
                ? (asString(payload.errorMessage) || asString(payload.errorCode) || lastTurnError || `turn ended: ${type}`)
                : interrupted
                  ? `turn interrupted: ${asString(payload.resultType) || 'user stopped'}`
                  : undefined
            }, undefined, turnId)
          } else if (type === 'checkpoint.created') {
            emit({ kind: 'status', text: 'checkpoint' })
          } else if (type === 'model.request.status') {
            emit({ kind: 'status', text: asString(payload.status) })
          } else if (type === 'session.updated' && isZcodeBackgroundUpdate(payload)) {
            // CLI 自挂后台任务的登记/终态/进展推送（Bash 族 + SubagentSpawned/Stopped +
            // DynamicWorkflowRunProgress 经 default 分支都映射为 session.updated；同 type 的
            // 模型请求追踪等无关载荷不会命中）：在跑 → 登记，终态 → 移除，真实进展 → 续命静默计时
            const update = backgroundEntryFromUpdate(payload)
            if (update) {
              const known = bgLedger.get(update.entry.taskId)
              const progressed = zcodeBackgroundHasProgress(known, update.entry)
              if (update.terminal) {
                const removed = bgLedger.remove(update.entry.taskId)
                if (removed) {
                  const terminalEntry = {
                    ...removed,
                    ...(update.entry.status ? { status: update.entry.status } : {}),
                    ...(update.entry.outputPath ? { outputPath: update.entry.outputPath } : {}),
                    ...(update.entry.outputBytes !== undefined ? { outputBytes: update.entry.outputBytes } : {})
                  }
                  emit({ kind: 'status', text: `后台任务已完成: ${backgroundTaskLabel(removed)}` })
                  // M3 观测：真实终态推送 → terminal（必须以本次终态推送的 update.entry.status 映射 outcome，而非登记时的旧 status；不改既有收尾裁决）
                  emitBgMonitorSignal(bgObservation(terminalEntry, 'terminal', bgOutcomeForStatus(update.entry.status)))
                  // 竞态 1：回合还在飞时任务刚终态 → 记宽限锚点（回合结束前回调回合可能已在排队）
                  if (turnInFlight) lastBgTerminalAt = Date.now()
                  if (waitingBg) {
                    // 竞态 2：最后一个任务已移除 → 原子释放后台等待裁决句柄并交权给回调排水窗（防止 totalMs 抢跑把已完成任务判成 capped）；
                    // 还有任务在跑 → 仅通知集合进展（不带 taskId，绝不把剩余任务的 liveness 传染为 alive）并刷新快照
                    if (bgLedger.size() === 0) {
                      const ctrl = bgWaitController
                      bgWaitController = undefined
                      if (ctrl) {
                        if (ctrl.remainingTotalMs) {
                          bgWaitRemainingBudgetMs = ctrl.remainingTotalMs()
                          bgWaitDrainClock = ctrl.monotonicNow
                          bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
                        } else if (bgWaitRemainingBudgetMs !== undefined && bgWaitDrainStartedMono === undefined) {
                          bgWaitDrainClock = ctrl.monotonicNow
                          bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
                        }
                        ctrl.finish('settled')
                      } else if (bgWaitRemainingBudgetMs !== undefined && bgWaitDrainStartedMono === undefined) {
                        bgWaitDrainStartedMono = bgWaitDrainClock ? bgWaitDrainClock() : performance.now()
                      }
                      bgWaitProgress = undefined
                      bgWaitTaskLiveness = undefined
                      startBgDrainTimer()
                    } else {
                      bgWaitController?.noteProgress(`terminal:${removed.taskId}:${Date.now()}`, 'target-status')
                      pushBgWaitSnapshot()
                    }
                  }
                }
              } else {
                // 首次登记，或先经工具结果兜底登记过（只有 id）、这次补到了任务名 → 报一次「已启动」
                bgLedger.register(update.entry)
                if (!known || !(known.description || known.command)) {
                  emit({ kind: 'status', text: `后台任务已启动: ${backgroundTaskLabel(update.entry)}` })
                }
                // M3 观测：首次登记发 registered；已知条目仅在真实变化（进展指纹/文案/输出路径）
                // 时发 updated——重复无变化快照不发冗余信号
                const merged = bgLedger.get(update.entry.taskId)
                if (merged) {
                  if (!known) {
                    emitBgMonitorSignal(bgObservation(merged, 'registered'))
                  } else {
                    const labelChanged = backgroundTaskLabel(update.entry) !== backgroundTaskLabel(known)
                    const outputPathAdded = !!update.entry.outputPath && update.entry.outputPath !== known.outputPath
                    if (progressed || labelChanged || outputPathAdded) {
                      emitBgMonitorSignal(bgObservation(merged, 'updated'))
                    }
                  }
                }
                if (waitingBg) {
                  const fp = `${update.entry.taskId}:${update.entry.outputSignature ?? (known ? Date.now() : 'added')}`
                  onWaitingBgLedgerPopulated(update.entry.taskId, fp, progressed)
                }
              }
            }
          } else if (type === 'turn.started') {
            if (!isBackgroundCallbackTurnStart(payload)) {
              liveTurnId = turnId || liveTurnId
            } else if (turnInFlight) {
              // 我们自己的回合在跑（服务端不会并行开回调回合），静默
            } else if (logicalOpen) {
              // 后台任务跑完，CLI 自己发起回调回合：续跑本逻辑回合
              startCallbackTurn()
              liveTurnId = turnId
            } else {
              closeTurn(turnId)
              // 没识别到的后台任务迟到的回调：本逻辑回合已收尾，台账由 session.updated 分支
              // 照常维护，不抛错也不把输出混进已结束的回合
              emit({ kind: 'status', text: '⚠ 收到后台任务回调，但本回合已结束' })
            }
          }
          // session.titleUpdated / streamRecovery.updated 等噪音静默
          return
        }
        if (m.method === 'state.updated') {
          const params = zcodeRecord(m.params)
          const patch = zcodeRecord(params.patch)
          const reason = asString(params.reason)
          const compacted = reason === 'session_compacted'
          const status = patch.status
          // 空 state.updated 补丁不算回合进展；仅含真实状态/上下文/压缩变化时才刷新空转证据
          if (compacted || patch.contextUsage !== undefined || Boolean(status)) {
            noteTurnActivity('attributed-message', 'state.updated')
            channel()?.onTurnActivity?.('state.updated')
          }
          // state.updated 的 patch.contextUsage 是实时占用主通道
          if (patch.contextUsage !== undefined) {
            const parsed = parseZcodeContextUsage(patch.contextUsage, currentModelLabel())
            if (parsed) reportContextUsage(compacted ? { ...parsed, compactEvent: true } : parsed)
            else if (compacted) emitCompactEvent()
          } else if (compacted) {
            emitCompactEvent()
          }
          // 压缩成功终态：唤醒等待中的手动压缩（无论有没有上下文快照）
          if (compacted) wakeCompactWaiter({ ok: true })
          if (status) emit({ kind: 'status', text: `session:${status}` })
          return
        }
        if (m.method === 'v4/telemetry/event') {
          const telemetry = zcodeRecord(m.params)
          const kind: string = String(telemetry.kind ?? '')
          if (kind === 'compaction.terminal') {
            // 手动压缩的终态事实：成功发压缩事件并唤醒 waiter，失败/中断把原因回给调用方
            if (telemetry.usage !== undefined) maybeEmitUsageFallback(telemetry.usage)
            const status = asString(telemetry.status)
            if (status === 'completed' || status === 'success') {
              emitCompactEvent()
              wakeCompactWaiter({ ok: true })
            } else {
              wakeCompactWaiter({
                ok: false,
                error: asString(telemetry.errorMessage) || asString(telemetry.errorCode) || `上下文压缩失败: ${status || 'unknown'}`
              })
            }
            return
          }
          if (kind === 'turn.terminal') {
            const turnId = asString(telemetry.turnId)
            if (isClosedTurn(turnId)) return
            const abandoning = swallowingStaleTurnEnd && !!turnId
            closeTurn(turnId, channel())
            // 备用终态信号：若尚未触发 handleTurnEnd。新版 CLI 不少失败（如
            // CONFIGURATION_ERROR "Select a model before continuing"）只走 telemetry
            // 且 errorMessage 只在这里——必须透出，否则只剩 "turn ended: failed"
            if (!lastTurnEnd) {
              // 只有在走备用路径时才补 usage（且须先于 handleTurnEnd 关闭 batcher）
              const u = telemetry
              if (u && !swallowingStaleTurnEnd && (u.tokenCount || u.durationMs)) {
                emit({ kind: 'usage', data: { tokenCount: u.tokenCount, durationMs: u.durationMs, toolCallCount: u.toolCallCount } })
              }
              if (telemetry.usage !== undefined && !abandoning) maybeEmitUsageFallback(telemetry.usage)
              handleTurnEnd({
                response: currentText,
                ok: telemetry.status === 'success',
                error: telemetry.status === 'success' ? undefined : (asString(telemetry.errorMessage) || asString(telemetry.errorCode) || lastTurnError || `turn ended: ${telemetry.status}`)
              }, undefined, turnId)
            }
          }
          // telemetry 的 model.request.status 与 session/event 重复，静默
          return
        }
        if (m.method === 'interaction/requestPermission' && m.id !== undefined) {
          noteTurnActivity('attributed-message', 'interaction/requestPermission')
          channel()?.onTurnActivity?.('interaction/requestPermission')
          const p = zcodeRecord(m.params)
          const options: Array<{ optionId: string; name: string; description?: string; response: { decision: string } }> =
            (isJsonObject(p) && Array.isArray(p.options) ? p.options : []).filter(isJsonObject).map((o) => ({
              optionId: String(o.optionId ?? ''),
              name: String(o.name ?? o.kind ?? ''),
              description: typeof o.description === 'string' ? o.description : undefined,
              response: zcodeRecord(o.response) as { decision: string }
            }))
          const req = {
            requestId: m.id,
            toolName: String(p.toolName ?? ''),
            reason: String(p.reason ?? ''),
            riskLevel: String(p.riskLevel ?? ''),
            input: p.input,
            options
          }
          const reqId = m.id
          if (isAgentDeckMcpToolName(req.toolName)) {
            // AgentDeck 内部协作 MCP 工具自动放行，避免非 yolo 模式下领队派单/审核触发人工权限确认
            conn.respond(m.id, options.find((o) => o.response.decision === 'allow')?.response ?? { decision: 'allow' })
            emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName} (AgentDeck)` })
            return
          }
          if (channel()?.onPermission) {
            emit({
              kind: 'status',
              text: `权限请求: ${req.toolName} (${req.riskLevel})`
            })
            channel()!
              .onPermission!(req)
              .then((choice) => {
                // An option id must never override a denial, including broker timeouts.
                const chosen = options.find((option) => option.response.decision === choice.decision
                  && (choice.optionId === undefined || option.optionId === choice.optionId))
                const response = chosen?.response ?? { decision: 'deny' }
                conn.respond(reqId, response)
                emit({ kind: 'status', text: `权限已${response.decision === 'deny' ? '拒绝' : '放行'}: ${req.toolName}` })
              })
              .catch(() => {
                conn.respond(reqId, { decision: 'deny' })
              })
          } else {
            // 无处理器（yolo 语义）自动放行
            conn.respond(m.id, options.find((o) => o.response.decision === 'allow')?.response ?? { decision: 'allow' })
            emit({ kind: 'status', text: `permission:auto-allowed: ${req.toolName}` })
          }
          return
        }
        // 其余无关遥测通知（如每 60s 的 process/resourceSample，§19.2 实测仅属 app-server transport）：
        // 严格遵守 I03/I05——只记作 heartbeat，绝不刷新 ZCode 回合静默判停或上层看门狗！
        noteTurnHeartbeat(m.method)
        channel()?.onHeartbeat?.()
      })

      // 启动即注册硬停句柄：session/create 等握手请求挂死时（进程半死/连接无响应），
      // 调用方在 start 返回前也有手段杀掉进程，不会永久占住任务与并发槽。
      // completeBackgroundWait 同柄注册：等待态里 UI 可一键跳过后台等待
      // （runner.completeBackgroundWait → kernel.launchHandleOf；BackendSession 上另有同名出口）
      const detachDegraded = (reason?: string) => {
        if (!logicalOpen) return
        const msg = reason || '回合监测已降级释放，后台任务结果尚未确认（未取消后台进程）'
        emit({ kind: 'status', text: `⚠ ${msg}` })
        const prev = lastTurnEnd
        bgLedger.clear()
        releaseSendSettleCap?.('released', 'disposed')
        const ended = {
          response: prev?.response ?? currentText,
          ok: false,
          error: msg,
          endReason: 'background-wait-degraded' as const,
          delegationText: delegationScanAccum || undefined
        }
        finalizeLogicalTurn(ended, { suppressFinal: true, waitOutcome: 'released' })
        if (turnResolver) {
          const resolveSend = turnResolver
          turnResolver = null
          resolveSend(ended)
        }
      }
      rawEvents.onLaunch?.({ stop: () => conn.kill(), detach: detachDegraded, completeBackgroundWait })
      emit({ kind: 'status', text: 'starting app-server' })
      // 会话级隔离 MCP（ZCode 协议原生支持 type:'http' + isolation:'session' + alwaysLoad:true，零污染全局配置）
      const mcpServers = mcpEndpoint
        ? [{
            name: mcpEndpoint.serverName,
            type: 'http' as const,
            url: mcpEndpoint.url,
            headers: [{ name: 'Authorization', value: `Bearer ${mcpEndpoint.token}` }],
            isolation: 'session' as const,
            alwaysLoad: true
          }]
        : undefined
      let sessionId = ''
      let selection: ZcodeModelSelection | null = null
      let appliedThinking: ThinkingLevel | undefined = thinking
      try {
        if (resumeSessionId) {
          const resumed = await conn.request<JsonObject>('session/resume', {
            sessionId: resumeSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(resumed.session).sessionId ?? resumeSessionId)
        } else if (forkFromSessionId) {
          await conn.request<JsonObject>('session/resume', {
            sessionId: forkFromSessionId,
            workspace: { workspaceKey: cwd, workspacePath: cwd }
          })
          const forked = await conn.request<JsonObject>('session/fork', {
            sessionId: forkFromSessionId
          })
          const forkedId = asString(forked.forkedSessionId)
          if (!forkedId || forkedId === forkFromSessionId) {
            throw new Error('zcode session/fork 未返回新会话 ID')
          }
          // zcode.cjs 内部 fork 运行时不继承调用方 mcpServers：先关闭内存句柄，再以本单独立 mcpServers 重新 resume 挂载
          try { await conn.request('session/close', { sessionId: forkFromSessionId }) } catch {}
          try { await conn.request('session/close', { sessionId: forkedId }) } catch {}
          const mounted = await conn.request<JsonObject>('session/resume', {
            sessionId: forkedId,
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(mounted.session).sessionId ?? forkedId)
        } else {
          const created = await conn.request<JsonObject>('session/create', {
            workspace: { workspaceKey: cwd, workspacePath: cwd },
            mode: mode || 'yolo',
            ...(mcpServers ? { mcpServers } : {})
          })
          sessionId = String(zcodeRecord(created.session).sessionId ?? '')
        }
        // 新协议：模型一律经 session/setModel 设置（create 的 model 参数执行期带不住
        // options，reasoning 模型会报 "Reasoning level is required"；setModel 是
        // 官方 schema 里唯一带 options 的入口）。resume 无条件设置（钉选或目录默认）：
        // 旧协议会话的历史模型（内联注册表时代的 zai/*）在新注册表里不可解析，resume
        // 后会话无可用模型，回合在 model_creation 阶段报 CONFIGURATION_ERROR
        // "Select a model before continuing"——等价于旧 runtimeModel 每次 resume 重传。
        // create 不带模型时服务端自选默认（实测可用），仅钉选时设置
        selection = (resumeSessionId || forkFromSessionId) ? (modelSelection ?? buildModelSelection(undefined, undefined, undefined, bundle)) : modelSelection
        if (selection) {
          const level = await setModelWithLevelFallback(conn, sessionId, selection, thinking)
          emit({ kind: 'status', text: `模型已设置: ${selection.providerId}/${selection.modelId}` })
          const adjustment = modelLevelAdjustment(selection, thinking, level)
          if (adjustment) emit({ kind: 'status', text: adjustment })
        }
        if (!sessionId) throw new Error('会话创建/resume 未返回 sessionId')
        sessionIdHolder.value = sessionId
        channel()?.onSessionId?.(sessionId)
        await conn.request('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' })
        currentText = ''
        lastSegment = ''
        lastTurnEnd = null
        lastTurnError = ''
        textOverflowed = false
        resetContextTurnState()
        resetBgStartHints()
        turnActive = true
        turnInFlight = true
        logicalOpen = true
        lastBgTerminalAt = 0
        bgGraceTurnId = ''
        delegationScanAccum = ''
        bgLedger.clear()
        openingResumed = false
        await conn.request('session/send', { sessionId, content: prompt })
      } catch (error) {
        await conn.kill().catch(() => {})
        throw error
      }

      const session: BackendSession = {
        sessionId,
        turnScoped: true,
        // 逃生舱（与 onLaunch 句柄同一实现）：runner.completeBackgroundWait 的会话级出口
        completeBackgroundWait,
        // 空闲态原生压缩：session/compact → 等 compaction.terminal 或 state.updated(session_compacted)
        async compact(instructions?: string) {
          if (turnActive || turnInFlight) return { ok: false, error: '当前回合仍在进行，请待回合结束后再压缩上下文' }
          if (compactWaiter) return { ok: false, error: '正在压缩会话上下文，请稍候' }
          const waiting = waitCompactTerminal(COMPACT_TERMINAL_TIMEOUT_MS)
          try {
            await conn.request('session/compact', {
              sessionId,
              ...(instructions?.trim() ? { instructions: instructions.trim() } : {})
            })
          } catch (error) {
            // 请求被拒（不支持/会话不可压缩）：立刻唤醒 waiter，返回可行动错误
            wakeCompactWaiter({ ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          const result = await waiting
          if (!result.ok) return { ok: false, error: result.error }
          return { ok: true, ...(latestContextUsage ? { contextUsage: latestContextUsage } : {}) }
        },
        async send(content: string, turnStamp?: BackendTurnStamp, opts?: { thinking?: ThinkingLevel; thinkingProtocol?: string }) {
          // 新回合先立新通道：旧通道连同它的身份一起作废，旧回合的迟到消息带不回新回合
          setTurn(turnStamp)
          // 等待态里的追问与原回合同属一个逻辑回合：委派扫描文本要保留原回合的 <delegate> 标记
          const continuingBgWait = waitingBg
          // 旧回合没等到终态帧就被放弃（超时、超限等）：此刻起它的帧一律作废
          if (!turnActive) closeTurn(liveTurnId)
          // 本回合 supersedes 一切未决的回调回合段与竞态定时器：清掉它们的超时，
          // 避免宽限/排水/静默孤儿定时器误杀新回合
          clearCallbackCap('released', 'superseded')
          lastBgTerminalAt = 0
          if (bgGraceTimer) { clearTimeout(bgGraceTimer); bgGraceTimer = undefined }
          bgGraceEnded = null
          bgGraceTurnId = ''
          if (bgDrainTimer) { clearTimeout(bgDrainTimer); bgDrainTimer = undefined }
          // 串行化：上一回合仍在跑（调用方已放弃等待/被中断，含回调回合进行中）时，先停掉它
          // 并等终态，否则两个回合的流式事件与终态会互相错配——旧终态误 resolve 新等待、
          // 新终态又被 lastTurnEnd 去重守卫吞掉。回调回合进行中服务端会把直接 send 当
          // steer 丢弃（实测两次），所以 stop-再发是唯一不被吞的路径
          if (turnActive) {
            swallowingStaleTurnEnd = true
            try {
              // 等待者必须先于 stop 请求注册：被停回合的终态（如回调回合被中断）与 stop 的
              // ack 可能背靠背到达，晚注册会被 flushTurnEndWaiters 空放、白等满 15 秒
              const staleEnded = new Promise<void>((resolve) => {
                const giveUp = setTimeout(resolve, 15000)
                turnEndWaiters.add(() => {
                  clearTimeout(giveUp)
                  resolve()
                })
              })
              try {
                await conn.request('session/stop', { sessionId })
              } catch {}
              await staleEnded
              // stop 后一直没等到终态也要作废，免得它迟到时收掉新回合
              closeTurn(liveTurnId)
              turnActive = false
            } finally {
              swallowingStaleTurnEnd = false
            }
          } else if (waitingBg) {
            // 等待态（后台任务在跑、没有回合在飞）：不用 stop、不等终态，清掉等待监测句柄直接发；
            // UI 等待栏同步清空（后台任务继续在 CLI 里跑，其回调回合若来按迟到回调处理）
            clearBgWaitTimers('released', 'superseded')
            channel()?.onBackgroundWait?.(null)
          }
          // 同会话热切思考强度：仅档位真实变化时发 session/setModel；失败容错沿用原档，不炸回合
          if (opts?.thinking && opts.thinking !== appliedThinking) {
            // 本回合带了协议就用本回合的，否则沿用会话建立时的
            const protocol = opts.thinkingProtocol ?? thinkingProtocol
            try {
              const baseSel = selection ?? buildModelSelection(model, connection, opts.thinking, bundle, protocol) ?? buildModelSelection(undefined, undefined, opts.thinking, bundle, protocol)
              if (baseSel) {
                const nextSel = buildModelSelection(model?.trim() ? model : `${baseSel.providerId}/${baseSel.modelId}`, connection, opts.thinking, bundle, protocol) ?? baseSel
                const level = await setModelWithLevelFallback(conn, sessionId, nextSel, opts.thinking)
                appliedThinking = opts.thinking
                const adjustment = modelLevelAdjustment(nextSel, opts.thinking, level)
                if (adjustment) emit({ kind: 'status', text: adjustment })
              }
            } catch (error) {
              emit({ kind: 'status', text: `⚠ 思考档位热切失败（沿用原档）：${error instanceof Error ? error.message.slice(0, 120) : String(error)}` })
            }
          }
          currentText = ''
          lastSegment = ''
          lastTurnEnd = null
          lastTurnError = ''
          textOverflowed = false
          resetContextTurnState()
          resetBgStartHints()
          if (!continuingBgWait) delegationScanAccum = ''
          turnActive = true
          turnInFlight = true
          logicalOpen = true
          const capMs = turnSettleCapMs()
          let rejectSettle: (error: Error) => void = () => {}
          const myToken = ++turnToken
          // 新回合 supersedes 旧回合：撤掉旧回合的静默监测，它之后触发时会误清本回合的裁决句柄
          releaseSendSettleCap?.('released', 'superseded')
          // M6：按静默判停交权给统一 MonitorManager('turn')，仅被有归属回合协议消息续命（绝不被 process/resourceSample 续命）
          let sendMonitor: TurnMonitorController | undefined
          let sendReleased = false
          const releaseSettleCap = (
            outcome: 'settled' | 'released' = 'released',
            reason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed'
          ) => {
            if (sendReleased) return
            sendReleased = true
            const mon = sendMonitor
            sendMonitor = undefined
            if (sendTurnMonitor === mon) sendTurnMonitor = undefined
            mon?.finish(outcome, reason)
          }
          const onSettleCapIdle = () => {
            sendReleased = true
            if (sendTurnMonitor === sendMonitor) sendTurnMonitor = undefined
            sendMonitor = undefined
            if (turnToken !== myToken) return
            turnResolver = null
            turnActive = false
            flushTurnEndWaiters()
            const budget = capMs >= 120_000 ? `${Math.round(capMs / 60000)} 分钟` : `${Math.round(capMs / 1000)} 秒`
            rejectSettle(new Error(`等待回合结束超时（${budget}无事件）`))
          }
          const p = new Promise<void>((resolve, reject) => {
            rejectSettle = reject
            releaseSendSettleCap = releaseSettleCap
            // 只裁决本回合：stop 后放行的新回合已接管 turnResolver 时，旧回合的终态不再染指共享状态
            turnResolver = (r) => {
              if (turnToken !== myToken) return
              releaseSettleCap(r.ok ? 'settled' : 'released', 'disposed')
              turnActive = false
              flushTurnEndWaiters()
              r.ok ? resolve() : reject(turnErrorWithReason(r.error || '回合失败', r.endReason))
            }
            const openedMonitor = startTurnMonitor({
              scope: 'zcode-send',
              idleMs: capMs,
              onTimeout: onSettleCapIdle,
              onReleased: (reason) => {
                if (reason === 'shutdown') return
                sendReleased = true
                if (sendTurnMonitor === sendMonitor) sendTurnMonitor = undefined
                sendMonitor = undefined
                if (turnToken !== myToken) return
                turnResolver = null
                turnActive = false
                flushTurnEndWaiters()
                rejectSettle(new Error('回合监测已释放'))
              }
            })
            if (!sendReleased) {
              sendMonitor = openedMonitor
              sendTurnMonitor = openedMonitor
            }
          })
          // 调用方可能已放弃等待（runner 超时/连接死亡时 send 提前失败或被中断），
          // 这时 p 的 rejection 无人接——不挂兜底会以 unhandled rejection 打崩主进程
          p.catch(() => {})
          // send 请求的 ack 与回合终态必须赛跑裁决：若 ack 永远不回（进程半死/响应帧
          // 丢失），旧实现卡在 await conn.request、p 的 30 分钟 rejection 被 catch 兜底
          // 吞掉——send 永久悬挂，任务永久卡在 running。现在 p 先裁决就以上抛收场。
          const reqP = conn.request('session/send', { sessionId, content })
          reqP.catch(() => {})
          let reqError: Error | null = null
          const reqSettled = reqP.then(
            () => 'ack' as const,
            (e) => { reqError = e instanceof Error ? e : new Error(String(e)); throw reqError }
          )
          try {
            const winner = await Promise.race([
              p.then(() => 'turn' as const, (e) => { throw e }),
              reqSettled
            ])
            if (winner === 'ack') await p
            // winner === 'turn'：回合已有裁决（正常结束或超时），ack 的迟到结果不再左右
            // 本回合结论——回合终态是权威，send 请求此后的失败留给下一回合暴露
          } catch (e) {
            // send 请求本身失败或回合超时：撤掉本回合的等待句柄与裁决监测——悬挂的监测
            // 之后触发时会误杀新回合的 turnResolver；裁决权已被新回合接走时，本回合的迟到失败不动共享状态
            releaseSettleCap('released', 'disposed')
            if (releaseSendSettleCap === releaseSettleCap) releaseSendSettleCap = undefined
            if (turnToken === myToken) {
              turnResolver = null
              turnActive = false
              flushTurnEndWaiters()
            }
            throw e
          }
        },
        async stop() {
          try {
            await conn.request('session/stop', { sessionId })
          } catch {}
        },
        detachDegradedTurn(reason?: string) {
          detachDegraded(reason)
        },
        async detach() {
          // 等待中被上层收走会话：逻辑回合随会话一起作废（之后的进程退出通知不再收尾）
          if (waitingBg) logicalOpen = false
          releaseSendSettleCap?.('released', 'disposed')
          clearBgWaitTimers()
          bgLedger.clear()
          channel()?.onBackgroundWait?.(null)
          const result = await conn.kill()
          if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
        },
        async close() {
          if (waitingBg) logicalOpen = false
          releaseSendSettleCap?.('released', 'disposed')
          clearBgWaitTimers()
          bgLedger.clear()
          channel()?.onBackgroundWait?.(null)
          try {
            await Promise.race([
              conn.request('session/close', { sessionId }),
              new Promise((r) => setTimeout(r, 1500))
            ])
          } catch {}
          const result = await conn.kill()
          if (!result.ok) throw new Error(result.error || 'zcode process cleanup failed')
        }
      }
      return session
    }
  }
}

// 首条消息的回合等待由 start 的调用方（runner）通过 onTurnEnd 接收
export type { BackendSessionEvents }

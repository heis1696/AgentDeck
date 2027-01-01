import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ThinkingLevel } from '../../shared/types'
import { explicitThinkingLadder, inferThinkingProtocol, normalizeAtom, rankOf, resolveThinkingLevel } from '../../shared/thinking'
import { isJsonObject } from './cli-common'

export function zcodeDefaultPaths(): string[] {
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'D:\\Program Files', path.join(process.env.LOCALAPPDATA ?? '', 'Programs')].filter(Boolean) as string[]
  return roots.flatMap((root) => ['ZCode', 'zcode'].map((directory) => path.join(root, directory, 'resources', 'glm', 'zcode.cjs')))
}

export function resolveNodeRuntime(preferred?: string): { path: string; source: string } {
  if (preferred && fs.existsSync(preferred)) return { path: preferred, source: 'settings' }
  const isWindows = process.platform === 'win32'
  const executable = isWindows ? 'node.exe' : 'node'
  for (const directory of (process.env.PATH ?? '').split(isWindows ? ';' : ':')) {
    if (!directory) continue
    const fullPath = path.join(directory, executable)
    try { if (fs.existsSync(fullPath)) return { path: fullPath, source: 'PATH' } } catch {}
  }
  return { path: process.execPath, source: 'fallback-electron' }
}

export function findZcodeBundle(custom?: string): string | null {
  for (const candidate of custom ? [custom, ...zcodeDefaultPaths()] : zcodeDefaultPaths()) {
    try { if (fs.existsSync(candidate)) return candidate } catch {}
  }
  return null
}

export function ensureZcodeCliConfig(): { ok: boolean; detail: string } {
  const cliConfigPath = path.join(os.homedir(), '.zcode', 'cli', 'config.json')
  try {
    const current = JSON.parse(fs.readFileSync(cliConfigPath, 'utf8')) as unknown
    if (isJsonObject(current) && isJsonObject(current.model) && current.model.main) return { ok: true, detail: 'cli config 已存在' }
  } catch {}
  try {
    const v2Path = path.join(os.homedir(), '.zcode', 'v2', 'config.json')
    if (!fs.existsSync(v2Path)) return { ok: false, detail: '未找到 ~/.zcode/v2/config.json，请先在 ZCode 里登录' }
    const root = JSON.parse(fs.readFileSync(v2Path, 'utf8')) as unknown
    const providers = isJsonObject(root) && isJsonObject(root.provider) ? root.provider : {}
    const ids = Object.keys(providers).sort((a, b) => a === 'builtin:zai' ? -1 : b === 'builtin:zai' ? 1 : 0)
    for (const id of ids) {
      const provider = providers[id]
      if (!isJsonObject(provider)) continue
      const options = isJsonObject(provider.options) ? provider.options : {}
      const apiKey = typeof options.apiKey === 'string' ? options.apiKey : ''
      const baseURL = typeof options.baseURL === 'string' ? options.baseURL : typeof provider.baseURL === 'string' ? provider.baseURL : ''
      if (provider.enabled !== true || !apiKey || !baseURL) continue
      const providerId = id.replace(/^builtin:/, '')
      const modelTable = isJsonObject(provider.models) ? provider.models : {}
      const models = Object.fromEntries(Object.keys(modelTable).map((model) => [model.toLowerCase(), { name: model }]))
      const preferred = Object.keys(models).find((model) => model === 'glm-5.3') ?? Object.keys(models)[0] ?? 'glm-5.3'
      const config = {
        provider: { [providerId]: { kind: typeof provider.kind === 'string' ? provider.kind : 'anthropic', name: typeof provider.name === 'string' ? provider.name : providerId, options: { apiKeyRequired: true, baseURL, apiKey }, models } },
        model: { main: `${providerId}/${preferred}`, lite: `${providerId}/glm-4.7` }
      }
      fs.mkdirSync(path.dirname(cliConfigPath), { recursive: true })
      fs.writeFileSync(cliConfigPath, JSON.stringify(config, null, 2))
      return { ok: true, detail: `已从 ZCode 登录态生成配置（${providerId}/${preferred}）` }
    }
    return { ok: false, detail: 'ZCode 登录态中没有可用的 API key' }
  } catch (error) {
    return { ok: false, detail: `读取 ZCode 配置失败: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 协议 model 字段：注册表引用（providerId/modelId 大小写敏感；reasoning 模型必须带 level）。
 *  ladder 非协议字段：本模块附带的该模型档位表（目录声明/agent 协议/模型名推断），
 *  供 modelLevelFallbacks/modelLevelAdjustment 回退换算用，发 setModel 时不会带出去。 */
export type ZcodeModelSelection = { providerId: string; modelId: string; options?: { reasoningLevel: string }; ladder?: string[] }

/**
 * 解析模型引用为协议 model 字段（{providerId, modelId, options?} 引用）。
 * 新协议（CLI 3.12.3+）只收注册表引用：providerId 必须是 ~/.zcode/v2/provider_config.json
 * providerRules 里的 id（如 bigmodel-api），模型 id 大小写敏感（目录里是 GLM-5.3），
 * reasoning 模型必须带 options.reasoningLevel（取桌面端目录里的 defaultVariant；
 * thinking 档位提供时按目录 variants 就近选档，非 reasoning 模型忽略）。
 * 桌面端目录里没有的新模型不带 options——档位交由 setModel 按注册表校验回退（modelLevelFallbacks）。
 * 连接（API 预设）替代旧 runtimeModel 内联凭据：作为个人 provider 规则 upsert 进
 * v2 provider_config.json（id 由 baseURL 派生，不同预设互不冲突），app-server 由
 * agentdeck 每回合重新拉起、启动前写入即生效。
 * bundle（zcode.cjs 路径）提供时模型目录并入最新内置目录的模型；不提供只读 ~/.zcode 下的运行时槽位。
 */
export function buildModelSelectionFromCliConfig(
  modelRef?: string,
  connection?: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' },
  thinking?: ThinkingLevel,
  bundle?: string | null,
  thinkingProtocol?: string
): ZcodeModelSelection | null {
  const ref = modelRef?.trim()
  if (connection && ref) {
    const slash = ref.indexOf('/')
    const requested = slash > 0 && slash < ref.length - 1 ? ref.slice(slash + 1) : ref
    const catalog = readV2ModelCatalog(bundle)
    const entry = catalog?.models.find((m) => m.modelId === requested) ?? catalog?.models.find((m) => m.modelId.toLowerCase() === requested.toLowerCase())
    // 注册与引用必须同 id：优先目录归一后的，目录外按原引用
    const modelId = entry?.modelId ?? requested
    // 注册表里该模型的 optionSpecs 由本函数显式声明（档位见 presetReasoningSpec），
    // 引用必须带同款 level，否则选择校验报 "Reasoning level is required"
    const reasoning = presetReasoningSpec(connection, thinking, explicitThinkingLadder(thinkingProtocol))
    if (!upsertPresetProvider(connection, modelId, reasoning)) {
      throw new Error(`预设连接「${connection.name}」注册失败：无法写入 ~/.zcode/v2/provider_config.json（ZCode 桌面端可能正占用该文件，稍后重试）`)
    }
    return { providerId: presetProviderId(connection), modelId, options: { reasoningLevel: reasoning.level }, ladder: resolveZcodeLadder(entry, modelId, thinkingProtocol) }
  }
  const catalog = readV2ModelCatalog(bundle)
  if (!catalog) return null
  const slash = ref ? ref.indexOf('/') : -1
  if (slash > 0 && ref) {
    // 显式 provider 前缀：必须在注册表里（不在则 null，保持"provider 不存在"语义）
    const prefix = ref.slice(0, slash)
    if (!catalog.providerIds.includes(prefix)) return null
    const bare = ref.slice(slash + 1)
    const entry = bare ? (catalog.models.find((m) => m.modelId === bare) ?? catalog.models.find((m) => m.modelId.toLowerCase() === bare.toLowerCase())) : undefined
    // 目录外模型同样按模型名推断梯子换算（目录停更后的新模型注册表里真实存在）
    return withReasoning(prefix, entry ?? { modelId: bare }, thinking, thinkingProtocol)
  }
  const providerId = catalog.providerIds[0]
  if (!providerId) return null
  if (ref) {
    const entry = catalog.models.find((m) => m.modelId === ref) ?? catalog.models.find((m) => m.modelId.toLowerCase() === ref.toLowerCase())
    return withReasoning(providerId, entry ?? { modelId: ref }, thinking, thinkingProtocol)
  }
  const first = catalog.models[0]
  return first ? withReasoning(providerId, first, thinking, thinkingProtocol) : null
}

/**
 * 该模型的思考档位表（换算器的梯子来源，优先级：agent 显式协议 > 目录/注册表声明的档位
 * > 模型名推断）。目录条目的 reasoning.variants 是桌面端登记的真实档位；目录没有的
 * （停更后新模型）走 shared/thinking 协议表按模型名推断（zcode 家族 GLM-5.4 系
 * [low,high,max] 等）。
 */
export function resolveZcodeLadder(entry: { modelId: string; reasoning?: { enabled?: boolean; defaultVariant?: string; variants?: string[] } } | undefined, modelId: string, thinkingProtocol?: string): string[] {
  // agent 点了名的协议优先（用户显式设置压过目录推断，与 shared/thinking 的 ladderFor 同序）
  const explicit = explicitThinkingLadder(thinkingProtocol)
  if (explicit?.length) return explicit
  const variants = entry?.reasoning?.enabled ? entry.reasoning.variants?.filter((v) => typeof v === 'string' && v.trim()) : undefined
  if (variants?.length) return [...variants]
  const protocol = inferThinkingProtocol(entry?.modelId ?? modelId, 'zcode')
  return [...protocol.levels]
}

/** setModel 被注册表以档位理由拒绝（缺档位 / 档位不支持）；ModelNotFound 等其余错误不在其列 */
export function isReasoningLevelRejection(message: string): boolean {
  return /^Reasoning level is required for /.test(message) || /^Reasoning effort ".*" is not supported by /.test(message)
}

/** 档位回退的规范兜尾（仅当注册表以档位理由拒绝首选/梯内档时才逐个尝试；'enabled' 是旧目录遗留原子，保留兜 GLM-5.1 一代） */
const CANONICAL_LEVEL_TAIL = ['max', 'xhigh', 'high', 'medium', 'enabled', 'low', 'minimal', 'disabled']

/**
 * setModel 的档位尝试序列（undefined = 不带档位）：首选 → 梯子里比首选低的思考档由高到低
 * → 规范兜尾（本地目录词表过期时的逃生舱，如目录说 enabled、注册表实际只认 disabled/high）
 * → 不带档位（去重保序）。关闭类原子不进「更低档」段——低档被拒不该落到关闭，只能经兜尾
 * 的 disabled（注册表明示接受才命中）。本地目录（桌面端 v2/config.json）不是权威——桌面端
 * 停更后新模型没有条目、档位词表也可能变——注册表才是；协议没有列模型的 RPC，只能首选被
 * 注册表以档位理由拒绝时按序降级重试。
 */
export function modelLevelFallbacks(selection: ZcodeModelSelection, thinking?: ThinkingLevel): (string | undefined)[] {
  const ladder = selection.ladder?.length ? selection.ladder : resolveZcodeLadder(undefined, selection.modelId)
  const primary = selection.options?.reasoningLevel
  const below = primary === undefined
    ? [...ladder].sort((a, b) => rankOf(b, ladder) - rankOf(a, ladder))
    : [...ladder].filter((level) => normalizeAtom(level) !== 'off' && rankOf(level, ladder) < rankOf(primary, ladder)).sort((a, b) => rankOf(b, ladder) - rankOf(a, ladder))
  const candidates: (string | undefined)[] = [primary, ...below, ...CANONICAL_LEVEL_TAIL, undefined]
  return candidates.filter((level, index) => candidates.indexOf(level) === index)
}

/** 实际生效档位与请求不一致时的状态说明；与请求一致（首选被接受，或命中换算器就近档）返回 null */
export function modelLevelAdjustment(selection: ZcodeModelSelection, thinking: ThinkingLevel | undefined, accepted: string | undefined): string | null {
  const primary = selection.options?.reasoningLevel
  if (accepted === primary) return null
  if (accepted === undefined) return primary ? `思考档位已忽略: ${primary}（注册表不支持任何档位）` : null
  if (thinking) {
    const ladder = selection.ladder?.length ? selection.ladder : resolveZcodeLadder(undefined, selection.modelId)
    if (resolveThinkingLevel(ladder, thinking, { canDisable: false }).value === accepted) return null
  }
  return `思考档位就近调整: ${primary ?? thinking ?? '默认'} → ${accepted}`
}

/** 预设连接按协议允许切换的全量 reasoningLevel 档位表（同会话 session/setModel 热切用） */
function presetReasoningValues(connection: { baseURL: string; protocol?: 'anthropic' | 'openai' }): string[] {
  return resolvePresetProtocol(connection) === 'anthropic-messages'
    ? ['disabled', 'low', 'high', 'max']
    : ['disabled', 'low', 'medium', 'high', 'max']
}

/** 预设端点声明档位表里强度 ≤ 档位的最高一档（把换算值钳回端点真实接受的词表） */
function clampPresetLevel(value: string, all: string[]): string {
  if (all.includes(value)) return value
  const target = rankOf(value, all)
  const pool = all.filter((level) => normalizeAtom(level) !== 'off')
  const below = pool.filter((level) => rankOf(level, all) <= target).sort((a, b) => rankOf(b, all) - rankOf(a, all))
  return below[0] ?? [...pool].sort((a, b) => rankOf(a, all) - rankOf(b, all))[0] ?? all[0]
}

/**
 * 预设线的 reasoningLevel 声明与引用档位。未设保持 'high'（历史行为，回归兼容；
 * agent 协议不改变未设档的静默认）；off 用 'disabled' 且不发任何 thinking 参数；
 * low/medium/high/max/xhigh 声明可热切全档、不写 map——与 builtin 目录一致，交给
 * zcode 内置默认映射翻译成 thinking / reasoning_effort 参数（anthropic 协议无 medium
 * 档，上调 'high'）。agent 显式设了思考协议/自定义梯子时：引用档位 = 请求档按它的
 * 梯子换算后钳回端点声明词表（换算只降不升）。
 */
function presetReasoningSpec(connection: { baseURL: string; protocol?: 'anthropic' | 'openai' }, thinking?: ThinkingLevel, ladder?: string[] | null): { level: string; silent: boolean; values: string[] } {
  const all = presetReasoningValues(connection)
  if (!thinking) return { level: 'high', silent: true, values: ['high'] }
  if (thinking === 'off') return { level: 'disabled', silent: true, values: all }
  if (ladder?.length) {
    const resolved = resolveThinkingLevel(ladder, thinking, { canDisable: false }).value
    return { level: clampPresetLevel(resolved, all), silent: false, values: all }
  }
  if (thinking === 'medium' && resolvePresetProtocol(connection) === 'anthropic-messages') return { level: 'high', silent: false, values: all }
  if (!all.includes(thinking)) return { level: clampPresetLevel(thinking, all), silent: false, values: all }
  return { level: thinking, silent: false, values: all }
}

/** 预设注册到 v2 注册表的 providerId：baseURL 派生（fnv1a-32），同预设幂等、异预设不冲突 */
function presetProviderId(connection: { baseURL: string }): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < connection.baseURL.length; i++) {
    hash ^= connection.baseURL.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `agentdeck-${hash.toString(16).padStart(8, '0')}`
}

/** 预设线协议：显式声明优先；缺省按 baseURL 推断——/v1 结尾或 openrouter.ai 是 OpenAI 兼容惯例，其余 anthropic（历史行为） */
function resolvePresetProtocol(connection: { baseURL: string; protocol?: 'anthropic' | 'openai' }): 'anthropic-messages' | 'openai-chat-completions' {
  const explicit = connection.protocol
  const openai = explicit ? explicit === 'openai' : /openrouter\.ai/i.test(connection.baseURL) || /\/v1\/?$/.test(connection.baseURL.replace(/\/+$/, ''))
  return openai ? 'openai-chat-completions' : 'anthropic-messages'
}

/**
 * 把预设连接 upsert 成 v2 注册表的个人 provider：providerRule 声明凭据/端点/模型目录
 * （group 必填 standard-personal，缺了整条规则被静默过滤），providerModelRule 用
 * 完整模型定义（注册表完整性校验必查 properties/optionSpecs；只写 enabled 会被内置
 * 通用规则补成"reasoning 必选"，外部模型没法定义 level 就卡死）。optionSpecs 按
 * presetReasoningSpec 声明 reasoningLevel（silent 档写 map '{}' 即不发 thinking 参数），
 * 引用端始终带同款 level。api.type 按预设协议（openai 网关注册 anthropic-messages
 * 会 404：OpenRouter 等没有 /messages 路由）。只动自己 id 的条目，桌面端规则不受影响。
 */
function upsertPresetProvider(
  connection: { name: string; baseURL: string; apiKey: string; protocol?: 'anthropic' | 'openai' },
  modelId: string,
  reasoning: { level: string; silent: boolean; values: string[] }
): boolean {
  const id = presetProviderId(connection)
  try {
    const configPath = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json')
    let root: unknown
    try { root = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown } catch {
      root = { schemaVersion: 1, config: { providerConfigRules: { providerRules: [] }, modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] } } }
    }
    if (!isJsonObject(root)) return false
    const config = isJsonObject(root.config) ? root.config : (root.config = {})
    if (!isJsonObject(config.providerConfigRules)) config.providerConfigRules = { providerRules: [] }
    if (!isJsonObject(config.modelConfigRules)) config.modelConfigRules = { providerModelRules: [], manualProviderModelRules: [] }
    const providerRules = config.providerConfigRules
    const rules = Array.isArray(providerRules.providerRules) ? providerRules.providerRules.filter((rule) => !(isJsonObject(rule) && rule.providerId === id)) : []
    rules.push({
      providerId: id,
      providerName: connection.name,
      enabled: true,
      config: {
        group: 'standard-personal',
        access: { type: 'api-key', apiKey: connection.apiKey },
        api: { type: resolvePresetProtocol(connection), baseUrl: connection.baseURL },
        personalModelIds: [modelId]
      }
    })
    providerRules.providerRules = rules
    const modelRules = config.modelConfigRules
    const list = Array.isArray(modelRules.providerModelRules) ? modelRules.providerModelRules.filter((rule) => !(isJsonObject(rule) && rule.providerId === id && rule.modelId === modelId)) : []
    list.push({
      providerId: id,
      modelId,
      config: {
        enabled: true,
        properties: {
          requiresMfjsToolSchema: false,
          contextWindow: 200000,
          inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: false
        },
        optionSpecs: {
          // 历史未设档（values 仅单值 'high'）写空 map 保静默兼容；其余带显式档位声明全量可切档位供同会话热切
          reasoningLevel: { values: reasoning.values, ...(reasoning.silent && reasoning.values.length === 1 ? { map: '{}' } : {}) },
          maxOutputTokens: { max: 32000, map: "{'max_tokens': maxOutputTokens}" }
        }
      }
    })
    modelRules.providerModelRules = list
    fs.mkdirSync(path.dirname(configPath), { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify(root, null, 2))
    return true
  } catch { return false }
}

function withReasoning(providerId: string, entry: { modelId: string; reasoning?: { enabled?: boolean; defaultVariant?: string; variants?: string[] } }, thinking?: ThinkingLevel, thinkingProtocol?: string): ZcodeModelSelection {
  const reasoning = entry.reasoning
  // 目录显式声明非 reasoning 模型忽略思考档位；未设 thinking 保持目录 defaultVariant（现状回归）
  if (reasoning && !reasoning.enabled) return { providerId, modelId: entry.modelId }
  if (!thinking) {
    const level = reasoning?.enabled ? (reasoning.defaultVariant ?? reasoning.variants?.[0] ?? 'high') : undefined
    return { providerId, modelId: entry.modelId, ...(level ? { options: { reasoningLevel: level } } : {}), ladder: resolveZcodeLadder(entry, entry.modelId, thinkingProtocol) }
  }
  // 档位经通用换算器：目录声明 variants / agent 显式协议 / 模型名推断（停更后新模型如 GLM-5.4 由此获得正确档位）
  const ladder = resolveZcodeLadder(entry, entry.modelId, thinkingProtocol)
  const level = resolveThinkingLevel(ladder, thinking, { canDisable: false }).value
  return { providerId, modelId: entry.modelId, options: { reasoningLevel: level }, ladder }
}

/** 模型目录条目：reasoning 元数据只有桌面端 v2/config.json 的条目才有，内置目录补进来的新模型没有 */
type CatalogModel = { modelId: string; reasoning?: { enabled?: boolean; defaultVariant?: string; variants?: string[] } }

/**
 * 桌面端 v2 目录：provider id 来自 provider_config.json 的 providerRules，模型表来自 v2/config.json 各 provider 的 models，
 * 并入最新内置目录里个人 provider 所引用模板的模型。bundle（zcode.cjs 路径）提供时内置目录一并看 bundle 侧的新旧两处布局。
 */
function readV2ModelCatalog(bundle?: string | null): { providerIds: string[]; models: CatalogModel[] } | null {
  const v2Dir = path.join(os.homedir(), '.zcode', 'v2')
  try {
    const providerIds: string[] = []
    /** 个人 provider 引用的内置模板：模板的 builtinModelIds 即注册表真实可用的模型 */
    const templateIds = new Set<string>()
    try {
      const rules = JSON.parse(fs.readFileSync(path.join(v2Dir, 'provider_config.json'), 'utf8')) as unknown
      if (isJsonObject(rules) && isJsonObject(rules.config) && isJsonObject(rules.config.providerConfigRules) && Array.isArray(rules.config.providerConfigRules.providerRules)) {
        for (const rule of rules.config.providerConfigRules.providerRules) {
          if (isJsonObject(rule) && typeof rule.providerId === 'string') {
            providerIds.push(rule.providerId)
            if (typeof rule.templateId === 'string') templateIds.add(rule.templateId)
          }
        }
      }
    } catch {}
    const models: CatalogModel[] = []
    const seen = new Set<string>()
    const v2Config = JSON.parse(fs.readFileSync(path.join(v2Dir, 'config.json'), 'utf8')) as unknown
    if (isJsonObject(v2Config) && isJsonObject(v2Config.provider)) {
      for (const provider of Object.values(v2Config.provider)) {
        if (!isJsonObject(provider) || !isJsonObject(provider.models)) continue
        for (const [modelId, meta] of Object.entries(provider.models)) {
          if (seen.has(modelId)) continue
          seen.add(modelId)
          const reasoning = isJsonObject(meta) && isJsonObject(meta.reasoning) ? meta.reasoning : undefined
          models.push({
            modelId,
            ...(reasoning ? { reasoning: { enabled: reasoning.enabled === true, ...(typeof reasoning.defaultVariant === 'string' ? { defaultVariant: reasoning.defaultVariant } : {}), ...(Array.isArray(reasoning.variants) ? { variants: reasoning.variants.filter((v): v is string => typeof v === 'string') } : {}) } } : {})
          })
        }
      }
    }
    // 桌面端 v2/config.json 停更后新上的模型（如 GLM-5.4）只在最新内置目录的模板里：补在既有条目之后
    // （默认模型仍取目录首项，行为不变），不带 reasoning 元数据——档位交由 setModel 按注册表校验回退
    for (const modelId of builtinTemplateModelIds([...templateIds], bundle)) {
      if (!models.some((m) => m.modelId.toLowerCase() === modelId.toLowerCase())) models.push({ modelId })
    }
    if (!providerIds.length && !models.length) return null
    return { providerIds, models }
  } catch { return null }
}

export function listZcodeModels(bundle?: string | null): { models: string[]; defaultModel?: string } {
  // 优先桌面端 v2 目录（注册表真实可用的模型 id，大小写如 GLM-5.3）+ 最新内置目录补进的新模型；
  // 读不到时退回旧 cli config（历史行为）
  const catalog = readV2ModelCatalog(bundle)
  if (catalog?.models.length) return { models: [...new Set(catalog.models.map((m) => m.modelId))] }
  try {
    const root = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.zcode', 'cli', 'config.json'), 'utf8')) as unknown
    if (!isJsonObject(root)) return { models: [] }
    const providers = isJsonObject(root.provider) ? root.provider : {}
    const models = [...new Set(Object.values(providers).flatMap((provider) => isJsonObject(provider) && isJsonObject(provider.models) ? Object.keys(provider.models) : []))]
    const defaultModel = isJsonObject(root.model) ? String(root.model.main ?? '').split('/').pop() : undefined
    return { models, ...(defaultModel ? { defaultModel } : {}) }
  } catch { return { models: [] } }
}

/**
 * 补齐 CLI 内置 Provider 配置（zcode-builtin.json）。
 * app-server 以文件入口运行时只在 <bundle 目录>/provider/ 与其上溯 5 级的
 * config/provider/ 两处找该文件；新版 ZCode 桌面端把它挪到了 resources/config/provider/
 * （resources/glm/ 里的旧位置随更新被清掉），导致 app-server 拉起即退出
 * （code 1，"无法定位 CLI ZCode Built-in Provider Config"）。
 * 启动前检测：两处都不在时，从桌面端新版布局或 v2 运行时缓存复制补齐。
 * 只保证 CLI 找得到文件——旧位置那份的内容会随桌面端更新停更，目录新鲜度由
 * zcodeProviderRuntimeEnv 显式传路径解决（不覆盖任何文件）。
 */
export function ensureZcodeCliProviderConfig(bundle: string): { ok: boolean; detail: string } {
  const bundleDir = path.dirname(path.resolve(bundle))
  const target = path.join(bundleDir, 'provider', 'zcode-builtin.json')
  const driveRootFallback = path.resolve(bundleDir, '..', '..', '..', '..', '..', 'config', 'provider', 'zcode-builtin.json')
  try {
    if (fs.existsSync(target) || fs.existsSync(driveRootFallback)) return { ok: true, detail: 'provider config 就绪' }
  } catch {}
  const sources = [path.join(bundleDir, '..', 'config', 'provider', 'zcode-builtin.json'), ...runtimeProviderConfigSources()]
  for (const source of sources) {
    try {
      if (!fs.existsSync(source)) continue
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(source, target)
      return { ok: true, detail: `已补齐 provider config（复制自 ${source}）` }
    } catch {}
  }
  return { ok: false, detail: '无法定位 zcode-builtin.json，请检查 ZCode 桌面端是否完整安装' }
}

/** 新版桌面端为 CLI 下载的 provider 运行时缓存：~/.zcode/v2/runtime/provider/<平台>/<版本>/endpoint 目录下的 zcode-builtin.json，取最新 */
function runtimeProviderConfigSources(): string[] {
  const runtimeRoot = path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider')
  try {
    const found: { file: string; mtime: number }[] = []
    for (const platform of fs.readdirSync(runtimeRoot)) {
      const platformDir = path.join(runtimeRoot, platform)
      for (const version of fs.readdirSync(platformDir)) {
        for (const endpoint of fs.readdirSync(path.join(platformDir, version))) {
          const file = path.join(platformDir, version, endpoint, 'zcode-builtin.json')
          try { found.push({ file, mtime: fs.statSync(file).mtimeMs }) } catch {}
        }
      }
    }
    return found.sort((a, b) => b.mtime - a.mtime).map((entry) => entry.file)
  } catch { return [] }
}

/** 内置目录的 revision（越高越新）；读不到或解析失败返回 null */
function builtinRevision(file: string): number | null {
  try {
    const root = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    return isJsonObject(root) && typeof root.revision === 'number' && Number.isFinite(root.revision) ? root.revision : null
  } catch { return null }
}

/**
 * 本地最新的内置 provider 目录（provider 模板 + 模型规则，桌面端从 CDN 按版本下载维护）：
 * 桌面端各版本的运行时槽位、新版布局 resources/config/provider/、CLI 自带旧位置 <bundle>/provider/，
 * 按 revision 取最大（zcode selectReleaseCandidate 同口径：高者胜），同 revision 取 mtime 新的。
 * bundleDir 为 null 时只看 ~/.zcode 下的运行时槽位。
 */
function newestBuiltinProviderConfig(bundleDir: string | null): { file: string; revision: number } | null {
  const bundled = bundleDir ? [path.join(bundleDir, 'provider', 'zcode-builtin.json'), path.join(bundleDir, '..', 'config', 'provider', 'zcode-builtin.json')] : []
  let newest: { file: string; revision: number; mtime: number } | null = null
  for (const file of [...bundled, ...runtimeProviderConfigSources()]) {
    const revision = builtinRevision(file)
    if (revision === null) continue
    let mtime = 0
    try { mtime = fs.statSync(file).mtimeMs } catch {}
    if (!newest || revision > newest.revision || (revision === newest.revision && mtime > newest.mtime)) newest = { file, revision, mtime }
  }
  return newest ? { file: newest.file, revision: newest.revision } : null
}

/** 通配匹配器（`.*` 等）：无具体规则命中时才算数 */
function isWildcardModelMatch(pattern: string): boolean {
  const p = pattern.trim()
  return !p || p === '.*' || p === '.' || p === '^.*$' || p === '^.+$'
}

/** 模型匹配正则（大小写不敏感；坏正则当作不匹配，绝不让目录内容炸掉整条链路） */
function matchesModelPattern(pattern: string, modelId: string): boolean {
  if (!pattern) return false
  try { return new RegExp(`^(?:${pattern})$`, 'i').test(modelId) } catch { return false }
}

/** 规则 config.properties.contextWindow（正整数 token 数） */
function ruleContextWindow(rule: unknown): number | undefined {
  if (!isJsonObject(rule)) return undefined
  const config = isJsonObject(rule.config) ? rule.config : {}
  const properties = isJsonObject(config.properties) ? config.properties : {}
  const value = properties.contextWindow
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined
}

/**
 * 从本地最新的内置 provider 目录解析模型上下文窗口（ZCode 模型元数据真相源）。
 * 优先级：providerModelRules 精确 modelId > modelRules / providerSiteRules 的具体正则
 * （后出现的更具体规则覆盖前面的宽规则）> `.*` 通配兜底。目录缺失/模型无规则时返回 undefined。
 * 只读 ~/.zcode 下的运行时槽位与 bundle 侧内置目录，不拉起 CLI、不耗额度。
 */
export function resolveZcodeModelContextWindow(modelId?: string, bundle?: string | null): number | undefined {
  const ref = (modelId ?? '').trim()
  if (!ref) return undefined
  // 允许 providerId/modelId 引用：取最后一段裸模型 id 参与匹配
  const bare = ref.slice(ref.lastIndexOf('/') + 1).trim()
  if (!bare) return undefined
  const newest = newestBuiltinProviderConfig(bundle ? path.dirname(path.resolve(bundle)) : null)
  if (!newest) return undefined
  let modelRules: unknown[] = []
  let providerSiteRules: unknown[] = []
  let providerModelRules: unknown[] = []
  try {
    const root = JSON.parse(fs.readFileSync(newest.file, 'utf8')) as unknown
    if (!isJsonObject(root) || !isJsonObject(root.config)) return undefined
    const rules = isJsonObject(root.config.modelConfigRules) ? root.config.modelConfigRules : {}
    modelRules = Array.isArray(rules.modelRules) ? rules.modelRules : []
    providerSiteRules = Array.isArray(rules.providerSiteRules) ? rules.providerSiteRules : []
    providerModelRules = Array.isArray(rules.providerModelRules) ? rules.providerModelRules : []
    // 内置目录版本把精确 provider 模型规则叫 builtinProviderModelRules
    if (!providerModelRules.length && Array.isArray(rules.builtinProviderModelRules)) providerModelRules = rules.builtinProviderModelRules
  } catch { return undefined }

  // 1. 精确 modelId（provider 规则里的完整模型定义，最具体）
  let exact: number | undefined
  for (const rule of providerModelRules) {
    if (!isJsonObject(rule) || typeof rule.modelId !== 'string') continue
    if (rule.modelId.toLowerCase() !== bare.toLowerCase()) continue
    const value = ruleContextWindow(rule)
    if (value !== undefined) exact = value
  }
  if (exact !== undefined) return exact

  // 2. 具体正则：同表内后出现者更具体（注册表后写覆盖先写），先通用目录、再站点规则
  const specific = (list: unknown[]): number | undefined => {
    let value: number | undefined
    for (const rule of list) {
      if (!isJsonObject(rule) || typeof rule.modelMatch !== 'string') continue
      const pattern = rule.modelMatch
      if (isWildcardModelMatch(pattern) || !matchesModelPattern(pattern, bare)) continue
      const cw = ruleContextWindow(rule)
      if (cw !== undefined) value = cw
    }
    return value
  }
  const fromModelRules = specific(modelRules)
  if (fromModelRules !== undefined) return fromModelRules
  const fromSiteRules = specific(providerSiteRules)
  if (fromSiteRules !== undefined) return fromSiteRules

  // 3. 通配兜底（此时没有更具体的规则命中）
  const wildcard = (list: unknown[]): number | undefined => {
    for (const rule of list) {
      if (!isJsonObject(rule) || typeof rule.modelMatch !== 'string') continue
      const pattern = rule.modelMatch
      if (!isWildcardModelMatch(pattern) || !matchesModelPattern(pattern, bare)) continue
      const cw = ruleContextWindow(rule)
      if (cw !== undefined) return cw
    }
    return undefined
  }
  return wildcard(modelRules) ?? wildcard(providerSiteRules)
}

/** 最新内置目录里这些模板的模型 id（模板 builtinModelIds 顺序，剔除模板模型规则显式停用的） */
function builtinTemplateModelIds(templateIds: string[], bundle?: string | null): string[] {
  const newest = templateIds.length ? newestBuiltinProviderConfig(bundle ? path.dirname(path.resolve(bundle)) : null) : null
  if (!newest) return []
  try {
    const root = JSON.parse(fs.readFileSync(newest.file, 'utf8')) as unknown
    if (!isJsonObject(root) || !isJsonObject(root.config)) return []
    const providerRules = isJsonObject(root.config.providerConfigRules) ? root.config.providerConfigRules : {}
    const modelRules = isJsonObject(root.config.modelConfigRules) ? root.config.modelConfigRules : {}
    const disabled = new Set<string>()
    for (const rule of Array.isArray(modelRules.templateModelRules) ? modelRules.templateModelRules : []) {
      if (isJsonObject(rule) && isJsonObject(rule.config) && rule.config.enabled === false) disabled.add(`${String(rule.templateId)}\u0000${String(rule.modelId)}`)
    }
    const out: string[] = []
    for (const rule of Array.isArray(providerRules.templateRules) ? providerRules.templateRules : []) {
      if (!isJsonObject(rule) || typeof rule.templateId !== 'string' || !templateIds.includes(rule.templateId)) continue
      const config = isJsonObject(rule.config) ? rule.config : {}
      for (const id of Array.isArray(config.builtinModelIds) ? config.builtinModelIds : []) {
        if (typeof id === 'string' && !disabled.has(`${rule.templateId}\u0000${id}`) && !out.includes(id)) out.push(id)
      }
    }
    return out
  } catch { return [] }
}

/**
 * 拉起 app-server 时显式传入 provider 配置路径（桌面端主进程 createNodeProviderRuntimePathEnv 的同一契约）。
 * 不传时 CLI 自行推导，实测会卡在旧目录：版本常量落到 0.0.0-dev，运行时槽位
 * ~/.zcode/v2/runtime/provider/<平台>/0.0.0-dev/ 建后不再更新；bundled 候选又优先取
 * <bundle>/provider/ 的旧位置那份（随桌面端更新停更）——两处都停在 revision 28，而 GLM-5.4
 * 从 47 才有，setModel 报 "Provider Registry 中不存在 Model"。三个变量齐备时 CLI 不再自行推导。
 * 个人配置必须一并传：缺了它 CLI 会把自己的槽位路径写回 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE。
 */
export function zcodeProviderRuntimeEnv(bundle: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  try {
    const newest = newestBuiltinProviderConfig(path.dirname(path.resolve(bundle)))
    const personal = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json')
    if (!newest || !fs.existsSync(personal)) return env
    env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = newest.file
    env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE = newest.file
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal
  } catch {}
  return env
}

// 思考协议表 + 通用档位换算器（纯函数，不 import Node/Electron）。
// 背景：不同模型 / agent CLI 各有自己的一套思考强度词表（glm 只有三档、codex 有 ultra、
// claude 走 effort、dsh 只认 off|high|max……）。过去各适配器各自写死一张换算表，新模型
// 上线就要改代码。这里把「词表（数据）」和「换算（纯函数）」拆出来共享：
//   - THINKING_PROTOCOLS：各模型家族公布的档位表（id 稳定，可被 agent 配置引用）
//   - resolveThinkingLevel：请求档位 × 梯子 → 实际下发值（只降不升，除非梯子里没有更低的）
//   - ladderFor：梯子来源优先级 = agent 显式协议 > CLI/注册表公布的档位 > 模型名推断
// renderer（agent 编辑页）、main（各适配器）与 smoke 都直接消费本文件。
import type { ThinkingLevel } from './types'

/** 全局原子强度序（弱 → 强）。别名同强度：off/none/disabled/false 都是「关闭」。 */
export const THINKING_ATOM_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 0,
  disabled: 0,
  false: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
  ultracode: 8
}

/** 关闭类原子：off 语义（禁用思考），不是一档思考强度 */
function isOffAtom(atom: string): boolean {
  return THINKING_ATOM_RANK[atom] === 0
}

/** 原子归一：别名（none/disabled/false）折算到 off，其余小写去空白 */
export function normalizeAtom(v: string): string {
  const key = (v ?? '').trim().toLowerCase()
  return key === 'none' || key === 'disabled' || key === 'false' ? 'off' : key
}

/** 思考协议：一个模型家族的档位词表。levels 从低到高，元素是**后端真实接受的原始值**
 *  （如 zcode 注册表用 disabled 表关闭、codex 用 none/minimal），关闭语义经 normalizeAtom 匹配。 */
export interface ThinkingProtocol {
  /** 稳定 id：agent 配置、持久化与 UI 下拉都引用它，别随手改 */
  id: string
  label: string
  /** 档位表（从低到高，原始 API 值） */
  levels: string[]
  /** 后端是否有独立的「关思考」开关（如 claude 预算 env =0、dsh thinking=disabled）；没有时关请求落到最低思考档 */
  canDisable?: boolean
  /** 模型名匹配（按推断协议用） */
  match?: RegExp[]
  /** 适合的后端 id（推断兜底；可多个，如 openai-compatible 同时兜 codex/opencode） */
  defaultFor?: string[]
  /** 该后端 CLI 自己的词表，对所声明的后端一律以它为准、不按模型名改推断（如 agy --effort 只收 low…xhigh，
   *  哪怕跑的是 Gemini 模型也不能套 Gemini API 的 minimal 档） */
  transport?: boolean
  note?: string
  source?: string
}

/**
 * 各模型家族的思考档位词表（领队 2026-12 联网核实 + 本机 CLI 实测，来源见 source）。
 * 统一强度序：off < minimal < low < medium < high < xhigh < max < ultra。
 */
export const THINKING_PROTOCOLS: readonly ThinkingProtocol[] = [
  {
    id: 'glm-5.4',
    label: 'GLM 5.4 / 5.3 系',
    levels: ['low', 'high', 'max'],
    match: [/^glm[-_ ]?5[.-][34]/i],
    note: 'GLM-5.4 / GLM-5.3 / GLM-5.3-Flash；app-server 推送的 patch.thoughtLevel.available 为权威',
    source: 'https://zcode.z.ai/en/docs/configuration（2026-12）；本机 app-server 实测'
  },
  {
    id: 'glm-5.2',
    label: 'GLM 5.2',
    levels: ['disabled', 'high', 'max'],
    match: [/^glm[-_ ]?5[.-]2$/i],
    note: 'GLM-5.2；关闭档原始值是注册表的 disabled',
    source: 'https://zcode.z.ai/en/docs/configuration（2026-12）'
  },
  {
    id: 'glm-legacy',
    label: 'GLM 旧版（≤5.1）',
    levels: ['disabled', 'high'],
    match: [/^glm/i],
    note: 'GLM-5.1 及更早只有 disabled/high 两档',
    source: 'scripts/fixtures/fake-zcode-app-server.mjs 注释（本机实测）'
  },
  {
    id: 'openai-gpt6',
    label: 'GPT-6 系',
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
    match: [/^gpt[-_ ]?6/i],
    note: 'GPT-6 系不支持关闭；部分模型（gpt-6-astra 等）另有 ultra 档，经 CLI 发现结果补充',
    source: 'codex app-server model/list 实测（codex-cli 0.172.0）'
  },
  {
    id: 'openai-gpt5',
    label: 'GPT-5 系',
    levels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    match: [/^gpt[-_ ]?5/i],
    note: 'GPT-5.x 顶档到 xhigh；minimal 是最接近关闭的档（GPT-5.6 实际支持 max，以 CLI 发现结果为准）',
    source: 'codex app-server model/list 实测（codex-cli 0.172.0）'
  },
  {
    id: 'claude-effort',
    label: 'Claude（effort）',
    levels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    canDisable: true,
    match: [/^claude/i],
    defaultFor: ['claude'],
    transport: true,
    note: 'CLAUDE_CODE_EFFORT_LEVEL 档位 + 兼容老模型的 MAX_THINKING_TOKENS 预算；对不支持的模型 CLI 自动不发 effort',
    source: 'claude --help（2.1.286）；https://code.claude.com/docs/en/cli-reference'
  },
  {
    id: 'gemini',
    label: 'Gemini',
    levels: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    match: [/^gemini/i],
    note: 'Gemini API 档位；Gemini 4 不能关闭思考',
    source: 'https://antigravity.google/docs/models'
  },
  {
    id: 'agy-effort',
    label: 'Antigravity CLI',
    levels: ['low', 'medium', 'high', 'xhigh'],
    defaultFor: ['agy'],
    transport: true,
    note: 'agy --effort 只收 low|medium|high|xhigh（默认 medium），因模型而异',
    source: 'https://antigravity.google/docs/models'
  },
  {
    id: 'pi-thinking',
    label: 'Pi Agent CLI',
    levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    canDisable: true,
    defaultFor: ['pi'],
    transport: true,
    note: 'pi --thinking 与 RPC set_thinking_level 支持 off/minimal/low/medium/high/xhigh/max，按模型能力自动钳制',
    source: '@earendil-works/pi-coding-agent 1.10.0 docs/rpc-commands.md（2026-12 实测）'
  },
  {
    id: 'workbuddy-effort',
    label: 'WorkBuddy Code',
    levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    canDisable: true,
    defaultFor: ['workbuddy'],
    transport: true,
    note: 'codebuddy --effort 支持 minimal|low|medium|high|xhigh|max，关思考走 --settings alwaysThinkingEnabled=false',
    source: '@tencent-ai/codebuddy-code 2.191.3 --help 与 headless 实测（2026-12）'
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    levels: ['off', 'low', 'high', 'max'],
    canDisable: true,
    match: [/^deepseek/i],
    defaultFor: ['dsh'],
    transport: true,
    note: 'dsh 0.4+ 官方 ACP 的 reasoning_effort 支持 off|low|high|max；旧版 0.1.x 组合模板由 dshThinkingEnv 钳回 off|high|max',
    source: '@deepseek-ai/dsh 0.4.0-rc.2 `--profile acp` 的 session configOptions（本机实测）'
  },
  {
    id: 'kimi',
    label: 'Kimi',
    levels: ['low', 'high', 'max'],
    match: [/^(kimi|moonshot)/i],
    note: 'K3 始终思考，reasoning_effort low/high/max',
    source: 'Moonshot 开放平台文档（2026-12 核实）'
  },
  {
    id: 'openai-compatible',
    label: 'OpenAI 兼容 / OpenRouter',
    levels: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    canDisable: true,
    defaultFor: ['codex', 'opencode'],
    note: 'OpenAI 兼容端点与 OpenRouter reasoning.effort 的常见全集；也是推断不到时的兜底',
    source: 'OpenRouter 文档（2026-12 核实）'
  }
]

const PROTOCOL_BY_ID = new Map(THINKING_PROTOCOLS.map((p) => [p.id, p]))
/** 推断/解析都拿不到时的通用兜底协议 */
const FALLBACK_PROTOCOL: ThinkingProtocol = PROTOCOL_BY_ID.get('openai-compatible')!

export function isThinkingProtocolId(v: unknown): v is string {
  return typeof v === 'string' && PROTOCOL_BY_ID.has(v)
}

export function getThinkingProtocol(id: string): ThinkingProtocol | null {
  return PROTOCOL_BY_ID.get(id) ?? null
}

/** 自定义梯子里允许出现的未知档位名：字母开头的标识符（大小写、数字、_ . -）；纯数字预算之类不算档位 */
const CUSTOM_LADDER_TOKEN = /^[a-z][a-z0-9_.-]*$/i

/**
 * 解析人写的档位列表为规范化梯子（保持原始值，按强度升序去重）。
 * 接受分隔符 , / / | 空白（如 "low, medium, high / xhigh"、"low|medium|high"）与 JSON 数组。
 * 协议表外的档位名也认（见 CUSTOM_LADDER_TOKEN）。无法解析（空、全无效 token）返回 null。
 */
export function parseThinkingLadder(spec: string): string[] | null {
  const trimmed = (spec ?? '').trim()
  if (!trimmed) return null
  let parts: string[] | null = null
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed) && parsed.every((p) => typeof p === 'string' && p.trim())) {
        parts = (parsed as string[]).map((p) => p.trim())
      }
    } catch { /* 不是 JSON 数组，按分隔符继续 */ }
  }
  if (!parts) parts = trimmed.split(/[,/|]+|\s+/).map((p) => p.trim()).filter(Boolean)
  if (!parts.length) return null
  // 按归一原子去重（关闭类别名 disabled/none/off 算同档，保留首个原始写法作下发值）
  const seen = new Map<string, string>()
  for (const part of parts) {
    const token = part.trim()
    if (!token) continue
    const atom = normalizeAtom(token)
    // 已知原子照收；未知 token 只要长得像档位名（字母开头的标识符）也收——自定义协议本来就是给
    // 词表不在协议表里的 CLI / 模型用的（如 lite,standard,heavy），换算时按它在梯子里的位置定强度
    const known = THINKING_ATOM_RANK[atom] !== undefined
    if (!known && !CUSTOM_LADDER_TOKEN.test(token)) continue
    const key = known ? atom : token.toLowerCase()
    if (!seen.has(key)) seen.set(key, token)
  }
  const atoms = [...seen.values()]
  if (!atoms.length) return null
  return sortLadder(atoms)
}

/** 梯子按强度升序稳定排序（同强度保持原顺序） */
function sortLadder(ladder: string[]): string[] {
  return [...ladder]
    .map((value, index) => ({ value, rank: rankOf(value, ladder), index }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.value)
}

/**
 * 档位在梯子里的强度序号：已知原子取全局序；未知原子按它在梯子里的位置
 * 在相邻已知原子之间线性插值（如 [disabled, enabled] 里的 enabled 落在 off 之上半档）。
 * 梯子里没有它且全梯未知时按位置给出递增序。
 */
export function rankOf(level: string, ladder: string[]): number {
  const atom = normalizeAtom(level)
  const known = THINKING_ATOM_RANK[atom]
  if (known !== undefined) return known
  const norms = ladder.map(normalizeAtom)
  const i = norms.indexOf(atom)
  if (i < 0) return THINKING_ATOM_RANK.max + 1 + atom.length // 完全 outsiders：按字典序给个稳定弱序
  // 左右最近的已知原子
  let leftIdx = -1
  for (let j = i - 1; j >= 0; j--) {
    if (THINKING_ATOM_RANK[norms[j]] !== undefined) { leftIdx = j; break }
  }
  let rightIdx = -1
  for (let j = i + 1; j < norms.length; j++) {
    if (THINKING_ATOM_RANK[norms[j]] !== undefined) { rightIdx = j; break }
  }
  const leftRank = leftIdx >= 0 ? THINKING_ATOM_RANK[norms[leftIdx]] : -1
  const rightRank = rightIdx >= 0 ? THINKING_ATOM_RANK[norms[rightIdx]] : leftRank + (rightIdx >= 0 ? 0 : i - Math.max(leftIdx, -1))
  if (rightIdx >= 0) {
    const span = rightIdx - Math.max(leftIdx, -1)
    const step = (rightRank - leftRank) / span
    return leftRank + step * (i - Math.max(leftIdx, -1))
  }
  return leftRank + (i - Math.max(leftIdx, -1))
}

/** ThinkingLevel 请求档在全局原子序里的强度 */
function levelRank(level: ThinkingLevel): number {
  return THINKING_ATOM_RANK[level] ?? THINKING_ATOM_RANK.high
}

/**
 * 通用档位换算：请求档位 × 梯子 → 实际下发值。
 * 规则（照设计稿）：
 *   - 梯子为空 → 原样透传（value = level, exact = true）
 *   - 请求 off：梯子有关闭类原子 → 用它；否则 canDisable → value 'off'（适配器自己关）；
 *     否则取梯子最低思考档（adjusted = true）
 *   - 其余：取梯子里强度 ≤ 请求档的最高一档（关闭类原子不参与非关请求的候选）；
 *     一个都没有就取最低档（adjusted = true）
 *   - 永远只往下就近取，不往上加码（除非梯子里没有更低的）
 */
export function resolveThinkingLevel(
  ladder: string[],
  level: ThinkingLevel,
  opts?: { canDisable?: boolean }
): { value: string; exact: boolean; adjusted: boolean } {
  if (!Array.isArray(ladder) || ladder.length === 0) return { value: level, exact: true, adjusted: false }
  const norms = ladder.map(normalizeAtom)
  const request = levelRank(level)
  if (level === 'off') {
    const offIdx = norms.findIndex(isOffAtom)
    if (offIdx >= 0) return { value: ladder[offIdx], exact: true, adjusted: false }
    if (opts?.canDisable) return { value: 'off', exact: true, adjusted: false }
    return { value: lowestOf(ladder, norms), exact: false, adjusted: true }
  }
  // 非关请求：关闭类原子是禁用机制不是思考强度，不进候选
  const pool = ladder.filter((_, i) => !isOffAtom(norms[i]))
  const poolNorms = norms.filter((a) => !isOffAtom(a))
  if (!pool.length) return { value: lowestOf(ladder, norms), exact: false, adjusted: true }
  let bestIdx = -1
  for (let i = 0; i < pool.length; i++) {
    const r = THINKING_ATOM_RANK[poolNorms[i]] ?? rankOf(pool[i], ladder)
    if (r <= request && (bestIdx < 0 || r >= (THINKING_ATOM_RANK[poolNorms[bestIdx]] ?? rankOf(pool[bestIdx], ladder)))) {
      bestIdx = i
    }
  }
  if (bestIdx < 0) return { value: lowestOf(pool, poolNorms), exact: false, adjusted: true }
  const bestRank = THINKING_ATOM_RANK[poolNorms[bestIdx]] ?? rankOf(pool[bestIdx], ladder)
  return { value: pool[bestIdx], exact: bestRank === request, adjusted: bestRank !== request }
}

/** 池子里强度最低的档（同强度取先出现的） */
function lowestOf(pool: string[], norms: string[]): string {
  let best = 0
  for (let i = 1; i < pool.length; i++) {
    const ri = THINKING_ATOM_RANK[norms[i]] ?? rankOf(pool[i], pool)
    const rb = THINKING_ATOM_RANK[norms[best]] ?? rankOf(pool[best], pool)
    if (ri < rb) best = i
  }
  return pool[best]
}

/** 按模型名 + 后端推断思考协议（inferThinkingProtocol 的查找序见函数体） */
export function inferThinkingProtocol(model: string | undefined, backend: string): ThinkingProtocol {
  const name = (model ?? '').trim()
  // zcode 没给模型名：按 GLM-5.4 系（平台默认家族）
  if (!name && backend === 'zcode') return PROTOCOL_BY_ID.get('glm-5.4')!
  const fitsBackend = (p: ThinkingProtocol) => !!p.defaultFor?.includes(backend)
  const matchesModel = (p: ThinkingProtocol) => !!p.match?.some((re) => re.test(name))
  if (name) {
    for (const p of THINKING_PROTOCOLS) {
      if (fitsBackend(p) && matchesModel(p)) return p
    }
    // 后端 CLI 自带词表的（transport）：该后端一律用它，不拿模型名去套别的传输协议
    // （否则 agy 跑 Gemini 模型会套到 Gemini API 的 minimal 档，--effort 根本不收）
    const transport = THINKING_PROTOCOLS.find((p) => p.transport && fitsBackend(p))
    if (transport) return transport
    for (const p of THINKING_PROTOCOLS) {
      if (matchesModel(p)) return p
    }
  }
  for (const p of THINKING_PROTOCOLS) {
    if (fitsBackend(p)) return p
  }
  return FALLBACK_PROTOCOL
}

/** agent 显式思考协议设置 → 梯子（'auto'/未设 = null；'custom:…' 解析失败也是 null） */
export function explicitThinkingLadder(thinkingProtocol: string | undefined): string[] | null {
  const proto = (thinkingProtocol ?? '').trim()
  if (!proto || proto === 'auto') return null
  if (proto.startsWith('custom:')) return parseThinkingLadder(proto.slice('custom:'.length))
  return PROTOCOL_BY_ID.get(proto)?.levels ?? null
}

/** ladderFor 的梯子来源：cli=CLI/注册表公布；agent=agent 显式设置；inferred=按模型名推断；passthrough=透传（无梯子） */
export type ThinkingLadderSource = 'cli' | 'agent' | 'inferred' | 'passthrough'

export interface ThinkingLadder {
  ladder: string[]
  protocol: ThinkingProtocol
  source: ThinkingLadderSource
}

const CLI_DISCOVERED_PROTOCOL: ThinkingProtocol = {
  id: 'cli',
  label: 'CLI 公布档位',
  levels: [],
  note: '运行时从 CLI/注册表动态发现'
}

/** 自定义梯子的协议描述（UI 与状态说明用） */
const CUSTOM_PROTOCOL: ThinkingProtocol = {
  id: 'custom',
  label: '自定义档位',
  levels: []
}

/**
 * 梯子取值优先级：agent 显式设置的协议（协议表 id 或 custom:…，用户点了名就听用户的）
 * > CLI/注册表公布的档位（discovered）> 按模型名推断。
 */
export function ladderFor(
  agent: { backend?: string; model?: string; thinkingProtocol?: string },
  discovered?: string[] | null
): ThinkingLadder {
  const proto = (agent.thinkingProtocol ?? '').trim()
  if (proto.startsWith('custom:')) {
    const ladder = parseThinkingLadder(proto.slice('custom:'.length))
    if (ladder?.length) return { ladder, protocol: { ...CUSTOM_PROTOCOL, levels: ladder }, source: 'agent' }
  } else if (proto && proto !== 'auto') {
    const protocol = PROTOCOL_BY_ID.get(proto)
    if (protocol) return { ladder: [...protocol.levels], protocol, source: 'agent' }
  }
  if (Array.isArray(discovered) && discovered.length) {
    return { ladder: [...discovered], protocol: { ...CLI_DISCOVERED_PROTOCOL, levels: [...discovered] }, source: 'cli' }
  }
  const protocol = inferThinkingProtocol(agent.model, agent.backend ?? '')
  return { ladder: [...protocol.levels], protocol, source: 'inferred' }
}

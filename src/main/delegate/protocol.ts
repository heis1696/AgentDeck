// 协作标记的解析与剥离：派单、咨询、调查、接力、评估、审核。纯函数，无状态。
import { isThinkingLevel, type ThinkingLevel } from '../../shared/types'
import type { RelayMode } from '../../shared/relay-progress'
import type { DelegateCall, ConsultCall, InvestigateCall, ContinueCall, RoundNote, ReviewCall } from '../collab-types'

/** thinking 属性解析：大小写不敏感匹配档位表（含超高 xhigh）；空/缺省视为未声明；非法值返回 invalid 原文（容错降级不拒单） */
export function parseThinkingAttr(value: string | undefined): { level?: ThinkingLevel; invalid?: string } {
  if (value === undefined) return {}
  const trimmed = value.trim().toLowerCase()
  if (!trimmed) return {}
  if (isThinkingLevel(trimmed)) return { level: trimmed }
  return { invalid: value.trim().slice(0, 40) }
}

/** sparse 属性解析结果（§7.3）：
 *  - undeclared：缺省 / 空值 / 全空白 → 视为未声明，全量检出，行为与今天完全一致
 *  - dirs：合法目录前缀列表（已归一为 `/` 分隔、去重保序）
 *  - invalid：格式非法（含通配符 *?[] 或越界 .. 段）→ 建树侧整单回落全量并注记，绝不拒单 */
export type SparseParseResult =
  | { kind: 'undeclared' }
  | { kind: 'dirs'; dirs: string[] }
  | { kind: 'invalid'; reason: string }

/** sparse 属性值解析：逗号分隔目录前缀；`/` 与 `\` 分隔符都收、统一归一为 `/`；
 *  空段（含全空白值）视为未声明；值里出现通配符 `*?[]` 判格式非法（返回 invalid，
 *  文案供时间线注记）；`..` 段同样按格式非法处理（越界目录在 cone 模式无意义）。
 *  分段归一剥空段/`.` 段/首部 `/`（绝对路径按仓库相对收）与尾 `/` 后去重保序；
 *  归一后为空（如 `sparse="."`，语义即全量）= 未声明。 */
export function parseSparseAttr(value: string | undefined): SparseParseResult {
  if (value === undefined) return { kind: 'undeclared' }
  if (!value.trim()) return { kind: 'undeclared' }
  if (/[*?[\]]/.test(value)) return { kind: 'invalid', reason: `含通配符（${value.trim()}）——稀疏范围只收目录前缀` }
  const dirs: string[] = []
  for (const raw of value.split(',')) {
    const segments = raw.trim().replace(/\\/g, '/').split('/')
    if (segments.includes('..')) return { kind: 'invalid', reason: `含越界路径段（${raw.trim()}）——稀疏范围必须是仓库内目录前缀` }
    const dir = segments.filter((segment) => segment && segment !== '.').join('/')
    if (!dir) continue
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs.length ? { kind: 'dirs', dirs } : { kind: 'undeclared' }
}

/** 属性扫描：name 必须是独立属性名（名称边界——data-summary 不撞 summary），
 *  值支持双/单引号与裸词（裸词值必须有捕获组，否则 to=Worker 一律落空串派不出去、
 *  summary=false 判真）；引号值整体一个 token 消费，值内部出现的其他属性名字样
 *  不会被再认出来（单引号 reason 值内的 summary="true" 不误启）。残缺引号按裸词
 *  吸收，不再向后方扩散。 */
function parseTagAttrs(attrs: string) {
  const out: Array<{ name: string; value: string; quoted: boolean }> = []
  // 组号：1=属性名（带=）；2=双引号值；3=单引号值；4=裸词值；5=独立属性名（裸属性）
  const re = /([a-zA-Z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))|([a-zA-Z_][\w:-]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrs))) {
    out.push({ quoted: m[2] !== undefined || m[3] !== undefined, name: (m[1] ?? m[5]).toLowerCase(), value: (m[2] ?? m[3] ?? m[4] ?? '').trim() })
  }
  return out
}

function tagAttr(attrs: string, name: string): string | undefined {
  const hit = parseTagAttrs(attrs).find((a) => a.name === name.toLowerCase())
  return hit ? hit.value : undefined
}

/** summary 布尔属性：支持裸属性（summary）与显式值（summary="true"/"false"），
 *  值按大小写规范化布尔（"FALSE"/"False" 同样为假）；解析走同一份属性扫描——
 *  名称边界与引号值整体消费由扫描器保证，reason 值内出现 summary 一词不误判。 */
function summaryAttr(attrs: string): boolean {
  const hit = parseTagAttrs(attrs).find((a) => a.name === 'summary')
  return !!hit && hit.value.toLowerCase() !== 'false'
}

/** 从领队回复中提取 delegate 标记（容错：任意属性顺序、md fence 内）。
 *  开标签必须带 to 属性才构成匹配（lookahead）：无 to 的裸标记字样不成为匹配起点，
 *  否则非贪婪体会一路延伸、吞掉后方真实派单的闭合标签（幻影吞单）。
 *  体部哨兵化：正文绝不跨过下一个 <delegate 开标记——残缺标记（漏写闭合/闭合损坏）
 *  的匹配在自己身上失败，吞不了其后真实派单（实测事故：领队引用语法示例
 *  <delegate to="X" reason="…"> 忘写闭合，非贪婪体吃到真实派单的闭合标签，
 *  有效单被并进无效单的 prompt 整体消失，只余对 X 的拒单、有效单零痕迹）。 */
const DELEGATE_RE = /<delegate\b(?=[^>]*\bto\s*=)([^>]*)>((?:(?!<delegate\b)[\s\S])*?)<\/delegate>/

interface DelegateMatch {
  call?: DelegateCall
  start: number
  end: number
}

function matchDelegates(text: string): DelegateMatch[] {
  const out: DelegateMatch[] = []
  const re = new RegExp(DELEGATE_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    // 区间对空 prompt/缺 to 的匹配同样登记：它们结构完整（展示剥离要剥掉），
    // 只是构不成派单；残缺开标记的判定（findUnmatchedDelegateOpens）依赖完整区间
    const entry: DelegateMatch = { start: m.index, end: re.lastIndex }
    const prompt = m[2].trim()
    const to = tagAttr(m[1], 'to')
    const reason = tagAttr(m[1], 'reason')
    const sparse = tagAttr(m[1], 'sparse')
    if (prompt && to) {
      const thinking = parseThinkingAttr(tagAttr(m[1], 'thinking'))
      entry.call = { to, prompt, ...(reason ? { reason } : {}), ...(summaryAttr(m[1]) ? { summary: true } : {}), ...(sparse !== undefined ? { sparse } : {}), ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) }
    }
    out.push(entry)
  }
  return out
}

export function parseDelegates(text: string): DelegateCall[] {
  return matchDelegates(text).flatMap((m) => (m.call ? [m.call] : []))
}

/** 检出残缺的 delegate 开标记：带 to= 却未被任何完整匹配消费 = 没写闭合或闭合损坏。
 *  残缺标记的正文边界不可知、自身不构成派单，但必须被具名回执（走既有拒单通道），
 *  绝不允许领队按协议「只有已接单或具名拒单才能确认结果」等到永远。
 *  embedded=截断致残：该开标记与其后方某个完整匹配之间既没有有效闭合、也没有任何
 *  闭合形态的字样（< /delegate 之类写坏的闭合也算闭合尝试）——它的正文撞上哨兵边界
 *  （下一个 <delegate 开标记）被截断，后方的完整标记按字面独立解析受理。闭合写坏后
 *  接独立有效单的形态（正文在自己写坏的闭合处结束）不属此类，不得误标内嵌。
 *  契约（保守事实性文案）：只陈述「本单未建单 + 其后完整标记按字面独立受理」，不断言
 *  内嵌单已执行——它按字面受理后仍可能被护栏具名拒单，执行与否以各自回执为准。 */
export function findUnmatchedDelegateOpens(text: string): Array<{ to: string; excerpt: string; embedded: boolean }> {
  const out: Array<{ to: string; excerpt: string; embedded: boolean }> = []
  const matched = matchDelegates(text)
  const reOpen = /<delegate\b(?=[^>]*\bto\s*=)([^>]*)>/g
  let m: RegExpExecArray | null
  while ((m = reOpen.exec(text))) {
    if (matched.some((range) => m!.index >= range.start && m!.index < range.end)) continue
    const to = tagAttr(m[1], 'to')
    if (!to) continue
    const bodyStart = m.index + m[0].length
    const embedded = matched.some((range) => range.start > m!.index && !/<\s*\/\s*delegate/i.test(text.slice(m!.index, range.start)))
    out.push({ to, excerpt: text.slice(bodyStart, bodyStart + 80).trim(), embedded })
  }
  return out
}

/** 残缺开标记的具名拒单文案（bail 与循环扫尾共用同一文案源头）：
 *  截断致残用事实性描述——本单未建单 + 其后完整派单标记按字面独立受理（不断言其
 *  已执行，受理后的拒单/回执各自送达）；纯残缺维持缺闭合/闭合损坏的原文案。 */
export function unmatchedDelegateOpenReason(broken: { to: string; excerpt: string; embedded?: boolean }, why?: string): string {
  const base = broken.embedded
    ? `to="${broken.to}"：标记残缺（缺 </delegate> 闭合或被其后完整派单标记截断），本单未建单；其后出现的完整派单标记按字面独立受理`
    : `to="${broken.to}"：标记残缺（缺 </delegate> 闭合或闭合损坏），未建单`
  return why ? `${base}——${why}` : base
}

/** 把 delegate 标记从对外展示文本中剥掉（同解析规则：只剥带 to 的真实派单，不吞裸字样后的正文；
 *  哨兵化同源——残缺标记剥不掉自身、其文本保留展示，绝不越界吞掉后方派单的展示文本） */
export function stripDelegates(text: string): string {
  return text.replace(new RegExp(DELEGATE_RE.source, 'g'), '').trim()
}

// ---- 队长间咨询（阶段 1）：目标是另一位队长的办公室会话 ----

/** 解析 consult 标记（与 delegate 同构：开标签必须带 to 避免裸标记吞掉后方真实咨询；
 *  体部哨兵化——正文绝不跨过下一个 <consult 开标记，残缺标记（漏写闭合/闭合损坏）
 *  的匹配在自己身上失败，吞不了其后真实咨询的闭合标签——案情一同形态：领队引用
 *  咨询示例忘写闭合，非贪婪体吃到真实咨询的闭合标签，有效咨询被并进无效单整体消失）。 */
const CONSULT_RE = /<consult\b(?=[^>]*\bto\s*=)([^>]*)>((?:(?!<consult\b)[\s\S])*?)<\/consult>/

export function parseConsults(text: string): ConsultCall[] {
  const out: ConsultCall[] = []
  const re = new RegExp(CONSULT_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const prompt = m[2].trim()
    const to = tagAttr(m[1], 'to')
    const reason = tagAttr(m[1], 'reason')
    if (prompt && to) out.push({ to, prompt, ...(reason ? { reason } : {}) })
  }
  return out
}

/** 同源剥离（与解析同一份正则）：残缺标记剥不掉自身、其文本保留展示，绝不越界吞掉
 *  后方咨询的展示文本。 */
export function stripConsults(text: string): string {
  return text.replace(new RegExp(CONSULT_RE.source, 'g'), '').trim()
}

export function parseConsultsMerged(...texts: string[]): ConsultCall[] {
  const seen = new Set<string>()
  const out: ConsultCall[] = []
  for (const text of texts) {
    for (const call of parseConsults(text)) {
      const key = `${call.to}\n${call.prompt}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(call)
    }
  }
  return out
}

const INVESTIGATE_RE = /<investigate\b(?=[^>]*\bto\s*=)([^>]*)>((?:(?!<investigate\b)[\s\S])*?)<\/investigate>/

export function parseInvestigates(text: string): InvestigateCall[] {
  const out: InvestigateCall[] = []
  const re = new RegExp(INVESTIGATE_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const prompt = m[2].trim()
    const to = tagAttr(m[1], 'to')
    const reason = tagAttr(m[1], 'reason')
    const thinking = parseThinkingAttr(tagAttr(m[1], 'thinking'))
    if (prompt && to) out.push({ to, prompt, ...(reason ? { reason } : {}), ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) })
  }
  return out
}

/** 同源剥离（与解析同一份正则），语义同 stripConsults。 */
export function stripInvestigates(text: string): string {
  return text.replace(new RegExp(INVESTIGATE_RE.source, 'g'), '').trim()
}

export function parseInvestigatesMerged(...texts: string[]): InvestigateCall[] {
  const seen = new Set<string>()
  const out: InvestigateCall[] = []
  for (const text of texts) for (const call of parseInvestigates(text)) {
    const key = `${call.to}\n${call.prompt}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

// ---- consult/investigate 残缺开标记检出（与 delegate 同构的具名回执机械）----
// 残缺标记解析不出咨询/调查≠可以无痕：必须被具名回执，绝不允许领队按「已应答」
// 契约等到永远。embedded=截断致残（其正文撞哨兵边界被截断，后方完整标记按字面
// 独立受理）；契约（保守事实性文案）：只陈述「本单未应答 + 其后完整标记按字面独立
// 受理」，不断言内嵌单已应答——受理后是否应答以各自回执为准。

function findUnmatchedOpens(text: string, tag: string, blockRe: RegExp): Array<{ to: string; excerpt: string; embedded: boolean }> {
  const out: Array<{ to: string; excerpt: string; embedded: boolean }> = []
  const matched: Array<{ start: number; end: number }> = []
  const reBlocks = new RegExp(blockRe.source, 'g')
  let m: RegExpExecArray | null
  while ((m = reBlocks.exec(text))) matched.push({ start: m.index, end: reBlocks.lastIndex })
  const reOpen = new RegExp(`<${tag}\\b(?=[^>]*\\bto\\s*=)([^>]*)>`, 'g')
  let o: RegExpExecArray | null
  while ((o = reOpen.exec(text))) {
    if (matched.some((range) => o!.index >= range.start && o!.index < range.end)) continue
    const to = tagAttr(o[1], 'to')
    if (!to) continue
    const bodyStart = o.index + o[0].length
    const embedded = matched.some((range) => range.start > o!.index && !new RegExp(`<\\s*/\\s*${tag}`, 'i').test(text.slice(o!.index, range.start)))
    out.push({ to, excerpt: text.slice(bodyStart, bodyStart + 80).trim(), embedded })
  }
  return out
}

export function findUnmatchedConsultOpens(text: string): Array<{ to: string; excerpt: string; embedded: boolean }> {
  return findUnmatchedOpens(text, 'consult', CONSULT_RE)
}

export function findUnmatchedInvestigateOpens(text: string): Array<{ to: string; excerpt: string; embedded: boolean }> {
  return findUnmatchedOpens(text, 'investigate', INVESTIGATE_RE)
}

export function unmatchedConsultOpenReason(broken: { to: string; excerpt: string; embedded?: boolean }, why?: string): string {
  const base = broken.embedded
    ? `to="${broken.to}"：consult 标记残缺（缺 </consult> 闭合或被其后完整咨询标记截断），本单未应答；其后出现的完整咨询标记按字面独立受理`
    : `to="${broken.to}"：consult 标记残缺（缺 </consult> 闭合或闭合损坏），未应答`
  return why ? `${base}——${why}` : base
}

export function unmatchedInvestigateOpenReason(broken: { to: string; excerpt: string; embedded?: boolean }, why?: string): string {
  const base = broken.embedded
    ? `to="${broken.to}"：investigate 标记残缺（缺 </investigate> 闭合或被其后完整调查标记截断），本单未应答；其后出现的完整调查标记按字面独立受理`
    : `to="${broken.to}"：investigate 标记残缺（缺 </investigate> 闭合或闭合损坏），未应答`
  return why ? `${base}——${why}` : base
}

// ---- 阶段接力（<continue>）：多阶段任务在阶段边界硬切新会话，简报为唯一携带物 ----

/** 末尾锚定主通道：标记后只允许空白。起点取末尾闭合标签之前的**最后一个**开标记
 *  （lookahead 断言其后全文不再有开标记字样）——agent 正文先出现开标记（讨论/复述里
 *  引用「我会输出 <continue …> 标记」）、末尾才写真实标记时，简报从真实标记起算，
 *  不再被拼进前文。 */
const CONTINUE_TAIL_RE = /<continue\b(?![\s\S]*<continue\b)([^>]*)>([\s\S]*?)<\/continue>\s*$/

/** 兜底扫描：全文任意位置的完整闭合标记（取最后一个） */
const CONTINUE_ANY_RE = /<continue\b([^>]*)>([\s\S]*?)<\/continue>/g

/** 协议示例简报的指纹前缀（含专属 commit 号）：与它同源的简报视为复述而非真实接力意图 */
const CONTINUE_EXAMPLE_FINGERPRINT = '阶段2：按 docs/plan.md §3 实现模型选择 UI；阶段1 已完成数据管道（commit 09a47a4'

function continueStart(attrs: string): { start: 'auto' | 'parked'; explicitAuto: boolean } {
  const attr = attrs.match(/\bstart\s*=\s*(["'])(auto|parked)\1/i)
  return { start: attr && attr[2].toLowerCase() === 'auto' ? 'auto' : 'parked', explicitAuto: !!attr && attr[2].toLowerCase() === 'auto' }
}

/**
 * mode 属性解析：缺省（未写）不产生 mode 字段 = 阶段接力旧行为；写了就必须是带引号的
 * phase / context（大小写不敏感）。写了但取值非法、裸词漏引号、空值或重复出现（歧义）
 * 一律判 invalid：调用方整条作废——绝不静默降级成阶段接力推进阶段（宁可拒绝，也不能把
 * 同阶段上下文接力误当阶段升级硬切）。属性名计数走 parseTagAttrs（与 start/thinking 同一
 * 扫描器，reason 值里出现 mode= 字样不会误判），取值与引号都来自同一次扫描。
 */
function continueModeAttr(attrs: string): { mode?: RelayMode; invalid: boolean } {
  const hits = parseTagAttrs(attrs).filter((a) => a.name === 'mode')
  if (!hits.length) return { invalid: false }
  if (hits.length > 1) return { invalid: true }
  const mode = hits[0].value.toLowerCase()
  if (!hits[0].quoted || (mode !== 'phase' && mode !== 'context')) return { invalid: true }
  return { mode, invalid: false }
}

/**
 * 解析 <continue start="auto|parked" mode="phase|context">简报</continue>。
 * 主通道末尾锚定：标记后只允许空白——协议即"在回复最后一行输出"，正文/示例/复述
 * 文档里出现标记字样不构成接力意图（防止讨论方案或引用本文档时被误切会话）。
 * 锚定起点取末尾闭合标签之前的最后一个开标记：正文先出现开标记、末尾写真实标记时，
 * 简报从真实标记起算，不把中间正文拼进简报。
 * start 属性解析容忍多属性/大小写；只有显式 "auto" 才立即执行，
 * 缺省/非法/无引号一律按 parked 备好待人工启动，防止复述协议时误切会话。
 * mode 属性可选：缺省不写字段 = 阶段接力旧行为；写了但非法/歧义整条作废，
 * 绝不静默降级成阶段接力推进阶段（continueModeAttr）。
 * 兜底通道：主通道未命中时取全文最后一个完整闭合标记，仅当**显式** start="auto"
 * 才采纳（显式意图优先于位置规范；复述协议示例不会带真实简报文本）。实测模型常在
 * 标记后补一句客套收尾或整体包进代码围栏，末尾锚定全灭——这正是硬切"看起来失效"
 * 的主要形态，兜底把这些显式意图救回来。
 */
export function parseContinue(text: string): ContinueCall[] {
  const out: ContinueCall[] = []
  const tail = text.match(CONTINUE_TAIL_RE)
  if (tail) {
    const brief = tail[2].trim()
    const modeAttr = continueModeAttr(tail[1])
    const thinking = parseThinkingAttr(tagAttr(tail[1], 'thinking'))
    // 防复述：与协议示例同指纹的简报不构成接力意图（agent 逐字引用协议块收尾时）；
    // mode 写了但非法/歧义时同样整条作废，不产生任何接力
    if (brief && !brief.startsWith(CONTINUE_EXAMPLE_FINGERPRINT) && !modeAttr.invalid) out.push({ brief, start: continueStart(tail[1]).start, ...(modeAttr.mode ? { mode: modeAttr.mode } : {}), ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) })
    return out
  }
  let last: RegExpMatchArray | null = null
  for (const m of text.matchAll(CONTINUE_ANY_RE)) last = m
  if (!last) return out
  const brief = last[2].trim()
  if (!brief) return out
  // 防复述：兜底通道不接受与协议示例同指纹的简报（agent 引用协议全文时示例标记带显式 auto），
  // 也不接受分量不足的简报——真简报按协议必须自包含（目标/成果/约束），讨论里的演示标记通常只有片语
  if (brief.startsWith(CONTINUE_EXAMPLE_FINGERPRINT) || brief.length < 20) return out
  const modeAttr = continueModeAttr(last[1])
  // mode 写了但非法/歧义：兜底通道同样整条作废（绝不按显式意图救回后再降级推进阶段）
  if (modeAttr.invalid) return out
  const { start, explicitAuto } = continueStart(last[1])
  const thinking = parseThinkingAttr(tagAttr(last[1], 'thinking'))
  if (explicitAuto) out.push({ brief, start: 'auto', loose: true, ...(modeAttr.mode ? { mode: modeAttr.mode } : {}), ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) })
  return out
}

/** 多源取最后一个 continue（跨来源按序扫描，后者覆盖前者 = 最新意图） */
export function parseContinueMerged(...texts: string[]): ContinueCall | null {
  let found: ContinueCall | null = null
  for (const text of texts) for (const c of parseContinue(text)) found = c
  return found
}

/** 把 continue 标记从对外展示文本中剥掉 */
export function stripContinue(text: string): string {
  return text.replace(/<continue\b[^>]*>[\s\S]*?<\/continue>/g, '').trim()
}

/**
 * 多源解析并按 to+prompt 去重。
 * 标记可能只出现在回合文本的某一个来源里（终态全文/流式累计/最后一条消息互不包含），
 * 任何单一来源都不能当完整代表；各来源重叠部分的重复解析由去重吸收。
 */
export function parseDelegatesMerged(...texts: string[]): DelegateCall[] {
  const seen = new Set<string>()
  const out: DelegateCall[] = []
  for (const text of texts) {
    for (const call of parseDelegates(text)) {
      const key = `${call.to}\n${call.prompt}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(call)
    }
  }
  return out
}

/** 把子任务指令里的主仓库绝对路径改写成相对路径（队员在隔离副本工作，绝对路径会改错地方） */
export function sanitizeChildPrompt(prompt: string, repoDir: string): string {
  if (!repoDir) return prompt
  const variants = [repoDir, repoDir.replace(/\\/g, '/'), repoDir.replace(/\\/g, '\\\\')]
  let out = prompt
  for (const v of variants) {
    if (v && v.length > 3) out = out.split(v + '/').join('').split(v + '\\').join('')
  }
  return out.trim()
}

/** 解析自闭合的 <round outcome="..." reason="..."/> 标记（与 delegate 标记不冲突） */
export function parseRoundNotes(text: string): RoundNote[] {
  const out: RoundNote[] = []
  const re = /<round\b([^>]*?)\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const outcome = tagAttr(m[1], 'outcome')
    if (!outcome) continue
    const reason = tagAttr(m[1], 'reason')
    out.push({ outcome, ...(reason ? { reason } : {}) })
  }
  return out
}

/** 把 round 评估标记从对外展示文本中剥掉 */
export function stripRoundNotes(text: string): string {
  return text.replace(/<round\b[^>]*?\/>/g, '').trim()
}

// ---- 委派单审核（maker/checker，v2）：领队必须对 done 子任务出审核结论 ----

/** 解析自闭合的 <review of="#n" verdict="pass|fail" note="..."/> 标记 */
export function parseReviews(text: string): ReviewCall[] {
  const out: ReviewCall[] = []
  const re = /<review\b([^>]*?)\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    const of = tagAttr(m[1], 'of')
    const verdict = tagAttr(m[1], 'verdict')
    if (!of || !verdict || (verdict !== 'pass' && verdict !== 'fail')) continue
    const note = tagAttr(m[1], 'note')
    out.push({ of, verdict, ...(note ? { note } : {}) })
  }
  return out
}

/** 把 review 标记从对外展示文本中剥掉 */
export function stripReviews(text: string): string {
  return text.replace(/<review\b[^>]*?\/>/g, '').trim()
}

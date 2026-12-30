// 统一回灌预算与防截断纯函数模块（纯 Node，零运行时 npm 依赖，严禁反向 import runner/delegate/service）：
// - 码点口径计数与安全切片（代理对算 1 码点，绝不切碎代理对）；
// - 协议字面量破坏转义（与 delegate.ts 同源，幂等）；
// - 差异化单条 inlineMax（delegate=REPORT_INLINE_MAX，与 prompts/delegation 同源单一来源 / consult 4000 / investigate 3500 / council 2000 / borrow 3500）；
// - 非派单 600 码点前后节选预览（前 400 + 后 200，优先自然段）+「节选，非全文」与 read_report 入口；
// - 派单超界绝不切片原文；
// - 三步整批预算分配（① 预留元信息与协议 → ② 非派单公平分预览 → ③ 剩余额度短优先升级全文）+ 自动拆批 + 组装后 8k/12k 硬顶复核。

// 跨层引用说明：prompts/delegation 是纯字符串/常量模块（无 electron、零运行时 npm 依赖），
// 派单回灌界 REPORT_INLINE_MAX 以它为单一来源，本表只引用不另设数；除此之外本模块仍严禁 import runner/delegate/service。
import { REPORT_INLINE_MAX } from '../prompts/delegation'

export type FeedbackReportKind = 'delegate' | 'consult' | 'council' | 'investigate' | 'borrow'
export type BudgetItemRenderMode = 'full' | 'preview' | 'omitted' | 'summary'

/** 单批报告正文硬顶（码点） */
export const FEEDBACK_BATCH_BODY_MAX_CP = 8_000
/** 单批平台附加注入总量硬顶（含标题、指引、拒单、防压缩锚点、家族备注增量，不含用户原始追问） */
export const FEEDBACK_TOTAL_INJECT_MAX_CP = 12_000
/** 家族备注增量注入硬顶（码点，与 FAMILY_NOTES_INJECT_MAX_CHARS 对齐） */
export const FEEDBACK_FAMILY_NOTES_MAX_CP = 4_000
/** 非派单超界节选默认总预算（前 400 + 后 200 = 600 码点） */
export const FEEDBACK_PREVIEW_MAX_CP = 600
export const FEEDBACK_PREVIEW_HEAD_CP = 400
export const FEEDBACK_PREVIEW_TAIL_CP = 200

/** 四类通道差异化单条全文内联上限（码点） */
export const FEEDBACK_INLINE_MAX_CP: Readonly<Record<FeedbackReportKind, number>> = {
  delegate: REPORT_INLINE_MAX,
  consult: 4_000,
  investigate: 3_500,
  council: 2_000,
  borrow: 3_500
}

/** 协议字面量破坏正则（与 delegate.ts 同源：八类标记开/闭、围栏、系统头、三级标题） */
const PROTOCOL_LITERAL_RE = /<\/?(?:delegate|consult|investigate|review|round|continue|relay-conclusion|relay-plan)\b|```|【系统|###/g

/** 序列内部破坏：命中字面量在末字符前插 `\`；破坏后的形态不再命中，重复处理幂等 */
export function escapeProtocolLiterals(text: string): string {
  return text.replace(PROTOCOL_LITERAL_RE, (m) => `${m.slice(0, -1)}\\${m.slice(-1)}`)
}

/** 码点级计数（O(n) 零分配）：代理对算一个码点 */
export function countCodepoints(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i++, count++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
  }
  return count
}

/** 码点级安全切片（绝不切碎代理对）；支持非负 startCp 与可选 endCp */
export function sliceCodepoints(text: string, startCp: number, endCp?: number): string {
  const from = Math.max(0, Math.floor(startCp))
  const to = endCp === undefined ? Number.POSITIVE_INFINITY : Math.max(from, Math.floor(endCp))
  if (from === to) return ''
  let cp = 0
  let utf16Start = text.length
  let utf16End = text.length
  let foundStart = false
  for (let i = 0; i < text.length; i++, cp++) {
    if (!foundStart && cp === from) {
      utf16Start = i
      foundStart = true
    }
    if (cp === to) {
      utf16End = i
      break
    }
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i++
    }
  }
  if (!foundStart) return ''
  return text.slice(utf16Start, utf16End)
}

/** 对家族备注增量块执行码点硬封顶（保留标题与最新条目，装不下的最早条目省略并注明），保证最终 ≤ maxCp */
export function capFamilyNotesDelta(deltaText: string, maxCp = FEEDBACK_FAMILY_NOTES_MAX_CP): string {
  const trimmed = deltaText.trim()
  if (!trimmed) return ''
  const cap = Math.max(0, Math.floor(maxCp))
  if (cap === 0) return ''
  if (countCodepoints(trimmed) <= cap) return trimmed

  const lines = trimmed.split(/\r?\n/)
  const header = lines[0] ?? ''
  const entries = lines.slice(1).filter((line) => line.length > 0)
  if (!entries.length) {
    return cap <= 1 ? sliceCodepoints(trimmed, 0, cap) : `${sliceCodepoints(trimmed, 0, cap - 1)}…`
  }

  const headerCp = countCodepoints(header)
  if (headerCp + 2 >= cap) {
    return cap <= 1 ? sliceCodepoints(header, 0, cap) : `${sliceCodepoints(header, 0, cap - 1)}…`
  }

  const kept: string[] = []
  let omitted = entries.length
  let usedEntriesCp = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = entries[i]
    const nextOmitted = i
    const omitLine = nextOmitted > 0 ? `…（受 ${cap} 字增量预算上限约束，已省略最早 ${nextOmitted} 条备注）` : ''
    const omitOverhead = omitLine ? countCodepoints(omitLine) + 1 : 0
    const lineCp = countCodepoints(line) + 1
    if (headerCp + omitOverhead + usedEntriesCp + lineCp <= cap) {
      kept.unshift(line)
      usedEntriesCp += lineCp
      omitted = nextOmitted
    } else {
      break
    }
  }

  if (kept.length > 0) {
    const omitLine = omitted > 0 ? `…（受 ${cap} 字增量预算上限约束，已省略最早 ${omitted} 条备注）` : ''
    const assembled = omitLine ? [header, omitLine, ...kept].join('\n') : [header, ...kept].join('\n')
    if (countCodepoints(assembled) <= cap) return assembled
  }

  // 极端情况：单条最新备注本身也超上限——保留标题 + 最新条目截断切片
  const omitAllOlder = entries.length > 1
    ? `…（受 ${cap} 字增量预算上限约束，已省略最早 ${entries.length - 1} 条备注）`
    : ''
  const prefix = omitAllOlder ? `${header}\n${omitAllOlder}\n` : `${header}\n`
  const prefixCp = countCodepoints(prefix)
  const room = cap - prefixCp - 1
  if (room > 0) {
    return `${prefix}${sliceCodepoints(entries[entries.length - 1], 0, room)}…`
  }
  return cap <= 1 ? sliceCodepoints(header, 0, cap) : `${sliceCodepoints(header, 0, cap - 1)}…`
}

export interface ExcerptPreviewOptions {
  maxCp?: number
  headRatio?: number
}

export interface ExcerptPreviewResult {
  text: string
  truncated: boolean
  totalCp: number
  previewCp: number
  omittedCp: number
}

const SENTENCE_END_CHARS = new Set(['。', '！', '？', '!', '?', '；', ';'])

/** 在头部切片后段 [minIdx, len] 寻找最自然的段落/换行/句末收口（UTF-16 索引） */
function snapHeadBoundary(slice: string, minRatio = 0.65): string {
  const minUtf16 = Math.floor(slice.length * minRatio)
  const paraIdx = slice.lastIndexOf('\n\n')
  if (paraIdx >= minUtf16) return slice.slice(0, paraIdx).trimEnd()
  const nlIdx = slice.lastIndexOf('\n')
  if (nlIdx >= minUtf16) return slice.slice(0, nlIdx).trimEnd()
  for (let i = slice.length - 1; i >= minUtf16; i--) {
    const ch = slice[i]
    if (SENTENCE_END_CHARS.has(ch)) return slice.slice(0, i + 1).trimEnd()
    if (ch === '.' && (i + 1 === slice.length || /\s/.test(slice[i + 1]))) {
      return slice.slice(0, i + 1).trimEnd()
    }
  }
  return slice.trimEnd()
}

/** 在尾部切片前段 [0, maxIdx] 寻找最自然的段落/换行/句末起口（UTF-16 索引） */
function snapTailBoundary(slice: string, maxRatio = 0.35): string {
  const maxUtf16 = Math.floor(slice.length * maxRatio)
  const paraIdx = slice.indexOf('\n\n')
  if (paraIdx >= 0 && paraIdx <= maxUtf16) {
    const rest = slice.slice(paraIdx + 2).trimStart()
    if (rest) return rest
  }
  const nlIdx = slice.indexOf('\n')
  if (nlIdx >= 0 && nlIdx <= maxUtf16) {
    const rest = slice.slice(nlIdx + 1).trimStart()
    if (rest) return rest
  }
  for (let i = 0; i <= maxUtf16 && i < slice.length; i++) {
    const ch = slice[i]
    if (SENTENCE_END_CHARS.has(ch)) {
      const rest = slice.slice(i + 1).trimStart()
      if (rest) return rest
    }
    if (ch === '.' && i + 1 < slice.length && /\s/.test(slice[i + 1])) {
      const rest = slice.slice(i + 1).trimStart()
      if (rest) return rest
    }
  }
  return slice.trimStart()
}

/** 非派单前后节选预览（默认前 400 + 后 200 = 600 码点，优先贴近自然段边界） */
export function buildExcerptPreview(text: string, opts?: ExcerptPreviewOptions): ExcerptPreviewResult {
  const trimmed = text.trim()
  const totalCp = countCodepoints(trimmed)
  const maxCp = Math.max(0, Math.floor(opts?.maxCp ?? FEEDBACK_PREVIEW_MAX_CP))
  if (!trimmed || maxCp === 0) {
    return { text: '', truncated: totalCp > 0, totalCp, previewCp: 0, omittedCp: totalCp }
  }
  if (totalCp <= maxCp) {
    return { text: trimmed, truncated: false, totalCp, previewCp: totalCp, omittedCp: 0 }
  }
  if (maxCp < 60) {
    const head = sliceCodepoints(trimmed, 0, Math.max(1, maxCp - 1)).trimEnd()
    const previewCp = countCodepoints(head)
    return {
      text: `${head}…`,
      truncated: true,
      totalCp,
      previewCp,
      omittedCp: Math.max(1, totalCp - previewCp)
    }
  }

  const headRatio = opts?.headRatio ?? (FEEDBACK_PREVIEW_HEAD_CP / FEEDBACK_PREVIEW_MAX_CP)
  const headCap = Math.max(1, Math.min(maxCp - 1, Math.round(maxCp * headRatio)))
  const tailCap = Math.max(1, maxCp - headCap)

  const rawHead = sliceCodepoints(trimmed, 0, headCap)
  const rawTail = sliceCodepoints(trimmed, totalCp - tailCap, totalCp)
  const headPart = snapHeadBoundary(rawHead) || rawHead.trimEnd()
  const tailPart = snapTailBoundary(rawTail) || rawTail.trimStart()
  const headCp = countCodepoints(headPart)
  const tailCp = countCodepoints(tailPart)
  const previewCp = headCp + tailCp
  const omittedCp = Math.max(1, totalCp - previewCp)
  return {
    text: `${headPart}\n\n…（中间省略约 ${omittedCp} 字）…\n\n${tailPart}`,
    truncated: true,
    totalCp,
    previewCp,
    omittedCp
  }
}

export interface NonDelegatePointerOptions {
  totalCp: number
  reportId: string
  transport: 'mcp' | 'prompt'
  copyPath?: string
  copyLocation?: 'repo' | 'userdata'
}

function buildNonDelegatePointerLines(opts: NonDelegatePointerOptions): string {
  const lines: string[] = []
  if (opts.transport === 'mcp') {
    lines.push(`· 无损读取全文：调用 \`agentdeck_read_report({ reportId: "${opts.reportId}" })\` 分页翻阅（原文共 ${opts.totalCp} 字，未截断留存）`)
  }
  if (opts.copyLocation === 'repo' && opts.copyPath) {
    lines.push(`· 报告副本：${escapeProtocolLiterals(opts.copyPath)}（工作区内文件，可直接读取）`)
  } else if (opts.transport !== 'mcp') {
    if (opts.copyPath) {
      lines.push(`· 完整全文已持久化留存（${escapeProtocolLiterals(opts.copyPath)}）`)
    } else {
      lines.push(`· 完整全文已保存在对应子任务详情中（报告编号 ${opts.reportId}，原文共 ${opts.totalCp} 字）`)
    }
  }
  return lines.join('\n')
}

/** 非派单超界节选渲染块：明确标注「节选，非全文」+ 预览正文 + 无损全文入口 */
export function formatNonDelegateExcerptBlock(
  opts: NonDelegatePointerOptions & { previewText: string }
): string {
  const label = `【节选，非全文｜原文共 ${opts.totalCp} 字，已按预算展示前后节选】`
  const pointer = buildNonDelegatePointerLines(opts)
  return `${label}\n${opts.previewText}\n\n${pointer}`
}

/** 非派单省略正文渲染块（批预算紧张退回元信息时）：保留原文体量与无损读取入口 */
export function formatNonDelegateOmittedBlock(
  opts: NonDelegatePointerOptions & { reason: 'over_inline' | 'over_batch_budget' }
): string {
  const why = opts.reason === 'over_inline'
    ? `原文共 ${opts.totalCp} 字，超过单条内联上限，未展开正文`
    : `受本批回灌总预算约束，未展开正文（原文共 ${opts.totalCp} 字）`
  const pointer = buildNonDelegatePointerLines(opts)
  return `（节选未展开，非全文：${why}）\n${pointer}`
}

export interface FeedbackBudgetItemRenderCtx {
  mode: BudgetItemRenderMode
  /** mode 为 'full' | 'preview' | 'summary' 时提供已转义文本；'omitted' 时为空串 */
  body: string
  totalCp: number
  previewCp?: number
  omittedCp?: number
  reason?: 'over_inline' | 'over_batch_budget'
}

export interface FeedbackBudgetItemInput {
  readonly reportId: string
  readonly kind: FeedbackReportKind
  readonly seq?: number
  readonly worker: string
  readonly title: string
  readonly status: string
  /** 未经转义与截断的原始全文 */
  readonly rawText: string
  /** 仅派单 summary 轮已采纳总结（未转义原文） */
  readonly summaryText?: string
  /** 第 3 步升级优先级（如 2 轮脑内会议 R2 为 'primary'，R1 为 'secondary'） */
  readonly priority?: 'primary' | 'secondary'
  /** 可选覆盖该条目的单条内联上限（默认 FEEDBACK_INLINE_MAX_CP[kind]） */
  readonly inlineMaxCp?: number
  /** 是否允许节选预览（默认非派单为 true，派单强制为 false） */
  readonly allowPreview?: boolean
  readonly renderEntry: (ctx: FeedbackBudgetItemRenderCtx) => string
}

export interface PlanFeedbackBatchesInput {
  readonly items: readonly FeedbackBudgetItemInput[]
  readonly assemblePrompt: (ctx: {
    bodyText: string
    batchIndex: number
    batchCount: number
    itemModes: ReadonlyArray<{ reportId: string; mode: BudgetItemRenderMode }>
    familyNotesDelta: string
    anchor: string
  }) => string
  readonly anchor?: string
  readonly familyNotesDelta?: string
  readonly batchBodyMaxCp?: number
  readonly totalInjectMaxCp?: number
  readonly familyNotesMaxCp?: number
  readonly previewMaxCp?: number
  readonly entrySeparator?: string
}

export interface PlannedFeedbackBatch {
  readonly batchIndex: number
  readonly batchCount: number
  readonly reportIds: string[]
  readonly itemModes: Array<{ reportId: string; mode: BudgetItemRenderMode; renderedCp: number; totalCp: number }>
  readonly bodyText: string
  readonly bodyCp: number
  readonly prompt: string
  readonly totalCp: number
}

interface PreparedItem {
  readonly idx: number
  readonly input: FeedbackBudgetItemInput
  readonly escapedRaw: string
  readonly rawCp: number
  readonly inlineMax: number
  readonly escapedSummary: string
  readonly hasValidSummary: boolean
  readonly allowPreview: boolean
  readonly baseMode: 'summary' | 'omitted'
  readonly baseRendered: string
  readonly baseCp: number
  readonly priorityRank: number
}

interface BatchSlotState {
  readonly item: PreparedItem
  mode: BudgetItemRenderMode
  rendered: string
  renderedCp: number
  previewCapUsed?: number
}

function prepareItem(input: FeedbackBudgetItemInput, idx: number): PreparedItem {
  const escapedRaw = escapeProtocolLiterals(input.rawText.trim())
  const rawCp = countCodepoints(escapedRaw)
  const inlineMax = Math.max(0, Math.floor(input.inlineMaxCp ?? FEEDBACK_INLINE_MAX_CP[input.kind]))
  const escapedSummary = input.summaryText ? escapeProtocolLiterals(input.summaryText.trim()) : ''
  const hasValidSummary = input.kind === 'delegate' && escapedSummary.length > 0 && countCodepoints(escapedSummary) <= inlineMax
  // 派单严格禁止切片预览
  const allowPreview = input.kind === 'delegate' ? false : (input.allowPreview !== false)
  const baseMode: 'summary' | 'omitted' = hasValidSummary ? 'summary' : 'omitted'
  const baseRendered = input.renderEntry({
    mode: baseMode,
    body: hasValidSummary ? escapedSummary : '',
    totalCp: rawCp,
    reason: rawCp > inlineMax ? 'over_inline' : 'over_batch_budget'
  })
  return {
    idx,
    input,
    escapedRaw,
    rawCp,
    inlineMax,
    escapedSummary,
    hasValidSummary,
    allowPreview,
    baseMode,
    baseRendered,
    baseCp: countCodepoints(baseRendered),
    priorityRank: input.priority === 'secondary' ? 1 : 0
  }
}

/**
 * 三步整批预算规划 + 自动顺序拆批 + 组装后 8k/12k 硬顶复核：
 * ① 预留全批条目最小元信息/入口/协议与锚点；
 * ② 非派单纯文字报告公平分预览（水填，单条上限 previewMaxCp = 600；派单不切原文）；
 * ③ 剩余额度将符合条件者（≤ inlineMax）升级为全文（primary 优先于 secondary，短增量优先以最大化完整覆盖）；
 * ④ 最终在转义、模板拼装、防压缩锚点与 4k 封顶家族备注注入之后复核 8k/12k 硬顶，超界则确定性降级或拆批。
 */
export function planFeedbackBatches(input: PlanFeedbackBatchesInput): PlannedFeedbackBatch[] {
  const batchBodyMaxCp = Math.max(0, Math.floor(input.batchBodyMaxCp ?? FEEDBACK_BATCH_BODY_MAX_CP))
  const totalInjectMaxCp = Math.max(0, Math.floor(input.totalInjectMaxCp ?? FEEDBACK_TOTAL_INJECT_MAX_CP))
  const familyNotesMaxCp = Math.max(0, Math.floor(input.familyNotesMaxCp ?? FEEDBACK_FAMILY_NOTES_MAX_CP))
  const previewMaxCp = Math.max(0, Math.floor(input.previewMaxCp ?? FEEDBACK_PREVIEW_MAX_CP))
  const sep = input.entrySeparator ?? '\n\n'
  const sepCp = countCodepoints(sep)
  const anchor = (input.anchor ?? '').trim()
  const cappedNotes = input.familyNotesDelta ? capFamilyNotesDelta(input.familyNotesDelta, familyNotesMaxCp) : ''

  const measureWrapperCp = (batchIndex: number, batchCount: number): number => {
    const emptyPrompt = input.assemblePrompt({
      bodyText: '',
      batchIndex,
      batchCount,
      itemModes: [],
      familyNotesDelta: batchIndex === 0 ? cappedNotes : '',
      anchor
    })
    return countCodepoints(emptyPrompt)
  }

  const effectiveBodyCapFor = (batchIndex: number, batchCount: number): number => {
    const wrapperCp = measureWrapperCp(batchIndex, batchCount)
    return Math.min(batchBodyMaxCp, Math.max(0, totalInjectMaxCp - wrapperCp))
  }

  if (input.items.length === 0) {
    const prompt = input.assemblePrompt({
      bodyText: '',
      batchIndex: 0,
      batchCount: 1,
      itemModes: [],
      familyNotesDelta: cappedNotes,
      anchor
    })
    return [{
      batchIndex: 0,
      batchCount: 1,
      reportIds: [],
      itemModes: [],
      bodyText: '',
      bodyCp: 0,
      prompt,
      totalCp: countCodepoints(prompt)
    }]
  }

  const prepared = input.items.map((item, idx) => prepareItem(item, idx))

  // 初次按最小元信息顺序打包成批（元信息都放不下时自动拆批，禁止静默吞条目）
  const packGroups = (items: PreparedItem[]): PreparedItem[][] => {
    const groups: PreparedItem[][] = []
    let current: PreparedItem[] = []
    let currentCp = 0
    for (const item of items) {
      const batchIdx = groups.length
      // 预估拆批与单批的最小可用正文额度（保守取 estimatedCount=2 当已有分批时）
      const cap = effectiveBodyCapFor(batchIdx, batchIdx === 0 && groups.length === 0 ? 1 : batchIdx + 2)
      const addedCp = current.length === 0 ? item.baseCp : sepCp + item.baseCp
      if (current.length > 0 && currentCp + addedCp > cap) {
        groups.push(current)
        current = [item]
        currentCp = item.baseCp
      } else {
        current.push(item)
        currentCp += addedCp
      }
    }
    if (current.length > 0) groups.push(current)
    return groups
  }

  const renderSlotFull = (slot: BatchSlotState): { rendered: string; cp: number } => {
    const rendered = slot.item.input.renderEntry({
      mode: 'full',
      body: slot.item.escapedRaw,
      totalCp: slot.item.rawCp
    })
    return { rendered, cp: countCodepoints(rendered) }
  }

  const renderSlotPreview = (slot: BatchSlotState, maxPreviewContentCp: number): { rendered: string; cp: number; preview: ExcerptPreviewResult } => {
    const preview = buildExcerptPreview(slot.item.escapedRaw, { maxCp: maxPreviewContentCp })
    const rendered = slot.item.input.renderEntry({
      mode: 'preview',
      body: preview.text,
      totalCp: preview.totalCp,
      previewCp: preview.previewCp,
      omittedCp: preview.omittedCp,
      reason: slot.item.rawCp > slot.item.inlineMax ? 'over_inline' : 'over_batch_budget'
    })
    return { rendered, cp: countCodepoints(rendered), preview }
  }

  const renderSlotBase = (slot: BatchSlotState): void => {
    slot.mode = slot.item.baseMode
    slot.rendered = slot.item.baseRendered
    slot.renderedCp = slot.item.baseCp
    slot.previewCapUsed = undefined
  }

  const layoutGroup = (
    group: PreparedItem[],
    batchIndex: number,
    batchCount: number
  ): { ok: boolean; batch: PlannedFeedbackBatch } => {
    // 第 1 步：预留所有条目的最小元信息/入口/协议与锚点
    const slots: BatchSlotState[] = group.map((item) => ({
      item,
      mode: item.baseMode,
      rendered: item.baseRendered,
      renderedCp: item.baseCp
    }))

    const bodyCap = effectiveBodyCapFor(batchIndex, batchCount)
    const sepTotal = slots.length > 1 ? sepCp * (slots.length - 1) : 0
    const sumSlotCp = () => slots.reduce((acc, s) => acc + s.renderedCp, 0) + sepTotal
    let remaining = Math.max(0, bodyCap - sumSlotCp())

    // 第 2 步：非派单纯文字报告公平分预览（水填分配，防先来独占；派单绝不切原文）
    const previewCandidates = slots.filter((s) => s.item.allowPreview && s.item.rawCp > 0)
    if (previewCandidates.length > 0 && remaining > 0 && previewMaxCp > 0) {
      // 计算每条理想预览所需的额外码点增量
      const desiredEntries = previewCandidates.map((slot) => {
        if (slot.item.rawCp <= Math.min(previewMaxCp, slot.item.inlineMax)) {
          const full = renderSlotFull(slot)
          return { slot, isDirectFull: true, targetCap: slot.item.rawCp, desiredDelta: Math.max(0, full.cp - slot.renderedCp), full }
        }
        const prev = renderSlotPreview(slot, previewMaxCp)
        return { slot, isDirectFull: false, targetCap: previewMaxCp, desiredDelta: Math.max(0, prev.cp - slot.renderedCp), prev }
      })

      // 公平水填：先按所需增量升序满足需要较少的条目，剩余平均分给其余条目
      const sorted = [...desiredEntries].sort((a, b) => a.desiredDelta - b.desiredDelta || a.slot.item.idx - b.slot.item.idx)
      let leftCount = sorted.length
      for (const entry of sorted) {
        const fairBudget = Math.floor(remaining / leftCount)
        leftCount--
        if (fairBudget <= 0) continue

        if (entry.isDirectFull && entry.full) {
          if (entry.desiredDelta <= fairBudget && entry.desiredDelta <= remaining) {
            entry.slot.mode = 'full'
            entry.slot.rendered = entry.full.rendered
            entry.slot.renderedCp = entry.full.cp
            remaining -= entry.desiredDelta
            continue
          }
        }

        if (entry.desiredDelta <= fairBudget && entry.desiredDelta <= remaining && entry.prev) {
          entry.slot.mode = 'preview'
          entry.slot.rendered = entry.prev.rendered
          entry.slot.renderedCp = entry.prev.cp
          entry.slot.previewCapUsed = entry.targetCap
          remaining -= entry.desiredDelta
          continue
        }

        // 公平预算不足以给满 600 码点预览时，反推可容纳的内容码点数（按真实渲染增量复核）
        const probe = renderSlotPreview(entry.slot, Math.min(previewMaxCp, Math.max(40, fairBudget)))
        let candidateCap = Math.min(previewMaxCp, Math.max(0, fairBudget - Math.max(0, probe.cp - entry.slot.renderedCp - probe.preview.previewCp)))
        if (candidateCap >= 40) {
          let fitted = renderSlotPreview(entry.slot, candidateCap)
          let delta = Math.max(0, fitted.cp - entry.slot.renderedCp)
          if (delta > fairBudget || delta > remaining) {
            const overshoot = delta - Math.min(fairBudget, remaining)
            candidateCap = Math.max(0, candidateCap - overshoot - 4)
            if (candidateCap >= 40) {
              fitted = renderSlotPreview(entry.slot, candidateCap)
              delta = Math.max(0, fitted.cp - entry.slot.renderedCp)
            }
          }
          if (candidateCap >= 40 && delta <= remaining) {
            entry.slot.mode = 'preview'
            entry.slot.rendered = fitted.rendered
            entry.slot.renderedCp = fitted.cp
            entry.slot.previewCapUsed = candidateCap
            remaining -= delta
          }
        }
      }
    }

    // 第 3 步：剩余额度将符合条件者（≤ inlineMax、非 summary 覆盖）升级为全文
    // 排序：primary 优先于 secondary → 升级增量由短到长（覆盖更多完整回答，防首条大文独占）→ 原顺序
    if (remaining > 0) {
      const upgradeCandidates = slots
        .filter((s) => s.mode !== 'full' && !s.item.hasValidSummary && s.item.rawCp > 0 && s.item.rawCp <= s.item.inlineMax)
        .map((slot) => {
          const full = renderSlotFull(slot)
          return { slot, full, delta: Math.max(0, full.cp - slot.renderedCp) }
        })
        .sort((a, b) => (
          a.slot.item.priorityRank - b.slot.item.priorityRank
          || a.delta - b.delta
          || a.slot.item.idx - b.slot.item.idx
        ))

      for (const cand of upgradeCandidates) {
        if (cand.delta <= remaining) {
          cand.slot.mode = 'full'
          cand.slot.rendered = cand.full.rendered
          cand.slot.renderedCp = cand.full.cp
          cand.slot.previewCapUsed = undefined
          remaining -= cand.delta
        }
      }
    }

    // 组装后最终总长复核（涵盖转义、模板外框、防压缩锚点与 4k 家族备注增量）
    const assemble = () => {
      const bodyText = slots.map((s) => s.rendered).join(sep)
      const bodyCp = countCodepoints(bodyText)
      const itemModes = slots.map((s) => ({
        reportId: s.item.input.reportId,
        mode: s.mode,
        renderedCp: s.renderedCp,
        totalCp: s.item.rawCp
      }))
      const prompt = input.assemblePrompt({
        bodyText,
        batchIndex,
        batchCount,
        itemModes: itemModes.map((m) => ({ reportId: m.reportId, mode: m.mode })),
        familyNotesDelta: batchIndex === 0 ? cappedNotes : '',
        anchor
      })
      const totalCp = countCodepoints(prompt)
      return {
        batchIndex,
        batchCount,
        reportIds: slots.map((s) => s.item.input.reportId),
        itemModes,
        bodyText,
        bodyCp,
        prompt,
        totalCp
      }
    }

    let built = assemble()
    const fits = (b: PlannedFeedbackBatch) => b.bodyCp <= batchBodyMaxCp && b.totalCp <= totalInjectMaxCp

    // 复核若超界：确定性降级（先退回已升级的最大 full，再缩窄非派单 preview）
    while (!fits(built)) {
      // 1) 优先降级 secondary / 最大的 full 条目
      const fullSlots = slots
        .filter((s) => s.mode === 'full')
        .sort((a, b) => (
          b.item.priorityRank - a.item.priorityRank
          || (b.renderedCp - b.item.baseCp) - (a.renderedCp - a.item.baseCp)
          || b.item.idx - a.item.idx
        ))
      if (fullSlots.length > 0) {
        const target = fullSlots[0]
        if (target.item.allowPreview && previewMaxCp > 0) {
          const prev = renderSlotPreview(target, Math.min(previewMaxCp, Math.max(120, Math.floor(target.item.rawCp / 2))))
          if (prev.cp < target.renderedCp) {
            target.mode = 'preview'
            target.rendered = prev.rendered
            target.renderedCp = prev.cp
            target.previewCapUsed = Math.min(previewMaxCp, Math.max(120, Math.floor(target.item.rawCp / 2)))
          } else {
            renderSlotBase(target)
          }
        } else {
          // 派单或不可预览条目：直接退回 base（omitted/summary），绝不切片原文
          renderSlotBase(target)
        }
        built = assemble()
        continue
      }

      // 2) 缩窄最大的非派单 preview，直至退回 omitted
      const previewSlots = slots
        .filter((s) => s.mode === 'preview')
        .sort((a, b) => (b.renderedCp - b.item.baseCp) - (a.renderedCp - a.item.baseCp) || b.item.idx - a.item.idx)
      if (previewSlots.length > 0) {
        const target = previewSlots[0]
        const nextCap = Math.floor((target.previewCapUsed ?? previewMaxCp) / 2)
        if (nextCap >= 80) {
          const prev = renderSlotPreview(target, nextCap)
          if (prev.cp < target.renderedCp) {
            target.rendered = prev.rendered
            target.renderedCp = prev.cp
            target.previewCapUsed = nextCap
          } else {
            renderSlotBase(target)
          }
        } else {
          renderSlotBase(target)
        }
        built = assemble()
        continue
      }

      // 全批均已退至最小元信息仍超界
      return { ok: false, batch: built }
    }

    return { ok: true, batch: built }
  }

  let groups = packGroups(prepared)
  // 若多条最小元信息在真实 batchCount 模板下仍超界，逐批二分拆分直到达标（单条永不丢弃）
  let guard = 0
  let results: PlannedFeedbackBatch[] = []
  while (guard++ < 16) {
    let splitOccurred = false
    const nextGroups: PreparedItem[][] = []
    results = []
    for (let i = 0; i < groups.length; i++) {
      const laid = layoutGroup(groups[i], i, groups.length)
      if (!laid.ok && groups[i].length > 1) {
        const mid = Math.ceil(groups[i].length / 2)
        nextGroups.push(groups[i].slice(0, mid), groups[i].slice(mid))
        splitOccurred = true
      } else {
        nextGroups.push(groups[i])
        results.push(laid.batch)
      }
    }
    if (!splitOccurred) break
    groups = nextGroups
  }

  return results
}

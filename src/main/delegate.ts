// 委派协议：领队 agent 的内置能力。
// 领队系统提示告知队员名单与 <delegate> 标记语法；运行时截获标记 → 并行执行子任务 →
// 结果回灌 → 领队继续。循环直到领队不再派发。任何支持续聊的后端都适用。
// 提示词文案集中在 src/main/prompts/delegation.ts（本文件只保留解析器与循环逻辑）。
import path from 'node:path'
import fs from 'node:fs'
import { FEEDBACK_BOUNDARY_EVENT_TYPE, isThinkingLevel, type AgentThinking, type FeedbackBoundaryChannel, type IntegrationInfo, type Task, type TaskEvent, type ThinkingLevel } from '../shared/types'
import { effectiveDelegateOwner, type CollabProtocol, type DispatchDecision, type DispatchRecoveryMode, type DispatchTaskType } from '../shared/dispatch-identity'
import { findOutOfScopePaths, normalizeWriteScope, WRITE_SCOPE_MAX_ITEMS } from '../shared/write-scope'
import {
  RunBaseMergeTracker,
  buildAutoMergeIntegrationInfo,
  carryPendingIntegration,
  mergeChildToBase,
  retryPendingIntegrationBranchToBase,
  type ReviewMergeOutcome
} from './auto-merge'
import type { TaskExpectation, TaskStore } from './store'
import type { TaskRunner } from './runner'
import { readTurnEndReason, turnErrorWithReason, type BackendSession, type BackendTurnResult } from './backends/types'
import {
  childReportEntry,
  buildEarlyFailureFeedback,
  buildRejectionFeedbackPrompt,
  buildRejectNotice,
  buildReportFeedback,
  formatPendingChildrenNotice,
  budgetTailFeedback,
  policyRejectionPrompt,
  buildMcpReportFeedback,
  buildMcpEarlyFailureFeedback,
  buildMcpRejectionFeedbackPrompt,
  buildMcpPolicyRejectionPrompt,
  sparseScopeFailureNote,
  summaryFallbackNote,
  longResultOmittedNote,
  undeliveredReportComment,
  leftoverRejectsComment,
  workerFullReportComment,
  reportCopyMarkdown,
  fullTextPointerLines,
  CHILD_SUMMARY_BODY_PREFIX,
  childSummaryPrompt,
  DELEGATE_REJECT_EXCERPT_MARK,
  REPORT_INLINE_MAX,
  type PendingChildSummary
} from './prompts'
import {
  branchExists,
  branchDiffSummary,
  branchHead,
  commitAllDetailed,
  createWorktreeAtBranch,
  currentBranch,
  deleteBranch,
  diffNameOnlyBetween,
  gitRangeStat,
  isBranchAncestor,
  isGitRepo,
  isIntegrationBranch,
  isLargeRepo,
  markWorktreeCleanup,
  mergeBranchInto,
  mergeIntoManagedWorktree,
  mergeIntoManagedWorktreeDetached,
  reclaimWorktree,
  reportCopyRelPath,
  sameWorktreePath,
  snapshotGitAfter,
  worktreeChangeDigest,
  worktreeInPool,
  worktreeOwnerTaskId,
  writeReportCopy,
  type WorktreeChangeDigest
} from './git'
import { clampIssueCommentBytes } from './issue-relay'
import { waitForChildTasks } from './execution/child-wait'
import type { MonitorManager } from './execution/monitor'
import { emitWorktreeCleanupVerificationEvent, type WorktreeBuildMonitorEventMeta } from './execution/worktree-build-monitor'
import { waitTotalCapMs } from './execution/wait-policy'
import {
  countCodepoints,
  escapeProtocolLiterals,
  planFeedbackBatches,
  type FeedbackBudgetItemInput
} from './execution/feedback-budget'
import type { PersistedReportCopyInfo } from './execution/feedback-store'
import { newFeedbackId } from './execution/feedback-pipeline'
import { currentGitChanges } from '../shared/git-snapshot'
import { deriveWorkspaceKeySync, isSubordinateActiveForLeader } from '../shared/team-evolution'
import type { McpActiveReportEntry } from './mcp-delegation-server'

// 拒因摘录标记、回灌界与协议字面量转义由提示词/预算纯模块单源定义；此处转出口供 runner/smoke 沿用旧导入路径
export { DELEGATE_REJECT_EXCERPT_MARK, REPORT_INLINE_MAX, escapeProtocolLiterals }

const stripRejectExcerpt = (reason: string): string => {
  const excerptStart = reason.indexOf(DELEGATE_REJECT_EXCERPT_MARK)
  return excerptStart < 0 ? reason : reason.slice(0, excerptStart)
}

/** Issue 评论的最小形状：addComment 成功返回；null = Issue 不存在（调用方必须降级，不静默丢） */
export interface IssueCommentLike {
  id: string
}

export interface DelegateCall {
  to: string
  prompt: string
  background?: string
  /** 派工理由（领队自述，留痕展示用） */
  reason?: string
  /** summary 属性（可选布尔）：领队自评该单回灌需要压缩结论时才加——
   *  结果超回灌界时向子单会话追加一轮总结，用总结（非全文）作回灌体 */
  summary?: boolean
  /** sparse 属性（可选，原文保真）：子任务 worktree 的稀疏检出目录前缀列表（逗号分隔）。
   *  缺省 = 全量检出，行为与无此属性时完全一致；值合法性（通配符/空值）由 parseSparseAttr
   *  统一判定，建树侧据此生效或回落全量（docs/WORKTREE-BIG-REPO-PERF.md §6.1/§7.3） */
  sparse?: string
  /** thinking 属性（可选）：领队为本子单显式指派的思考强度，无条件覆写队员自身配置 */
  thinking?: ThinkingLevel
  /** 非法 thinking 属性原文（仅留痕注记，绝不拒单） */
  invalidThinking?: string
  /** 可选任务类型标注（仅 MCP 通道透传用于统计，不改变派单与运行语义） */
  taskType?: DispatchTaskType
  /** P-2 C v1 可选写入范围声明（精确文件或尾 `/` 目录前缀，最多 32 项；仅预警不拒单） */
  writeScope?: string[]
  /** P-2 C v1 可选领队自有写入范围声明（首次非空声明绑定本批；仅预警不拒单） */
  leaderWriteScope?: string[]
  /** 追问轮标记（MCP agentdeck_followup_worker 专用）：本条 call 是对既有子单的追问而非新派单 */
  followUpChildId?: string
  /** 追问前子单工作分支的 HEAD（隔离 worktree 单）：回灌据此算本轮增量 stat（gitRangeStat） */
  preFollowUpSha?: string
  /** 追问轮次（首轮子单=1，追问从 2 起）：报告副本轮次后缀（__t2）与回灌标识行用 */
  followUpTurn?: number
  /** P-2 跨 Run 收编登记模式（full=同跨度可审可合；observe=新跨度仅等待/可读/可追问） */
  recoveryMode?: DispatchRecoveryMode
  /** P-2 跨 Run 收编对应的原始 dispatchId */
  recoveredDispatchId?: string
}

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
function parseTagAttrs(attrs: string): Array<{ name: string; value: string }> {
  const out: Array<{ name: string; value: string }> = []
  // 组号：1=属性名（带=）；2=双引号值；3=单引号值；4=裸词值；5=独立属性名（裸属性）
  const re = /([a-zA-Z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))|([a-zA-Z_][\w:-]*)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(attrs))) {
    out.push({ name: (m[1] ?? m[5]).toLowerCase(), value: (m[2] ?? m[3] ?? m[4] ?? '').trim() })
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

export interface ConsultCall {
  to: string
  prompt: string
  reason?: string
  /** 可选：同任务内续聊既有咨询 ID（由新版 ConsultService 支持） */
  consultId?: string
  /** 可选：显式覆盖被咨询专员本次思考强度 */
  thinking?: ThinkingLevel
}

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

export interface InvestigateCall {
  to: string
  prompt: string
  reason?: string
  thinking?: ThinkingLevel
  invalidThinking?: string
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

export interface ContinueCall {
  /** 下一阶段简报（自包含：目标/方案文档路径/上阶段成果/关键文件:行号/约束） */
  brief: string
  /** auto = 用户已明确要求继续，立即执行；parked = agent 备好等用户启动 */
  start: 'auto' | 'parked'
  /** 可选：为下一阶段显式指定的思考强度 */
  thinking?: ThinkingLevel
  /** 非法 thinking 属性原文（仅留痕，绝不阻断接力） */
  invalidThinking?: string
  /**
   * 兜底通道命中：标记不在回复末尾（其后仍有正文/围栏），但显式写了 start="auto"。
   * 调用方据此在时间线留痕，让"为什么没走末尾锚定"可观测。
   */
  loose?: boolean
}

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
 * 解析 <continue start="auto|parked">简报</continue>。
 * 主通道末尾锚定：标记后只允许空白——协议即"在回复最后一行输出"，正文/示例/复述
 * 文档里出现标记字样不构成接力意图（防止讨论方案或引用本文档时被误切会话）。
 * 锚定起点取末尾闭合标签之前的最后一个开标记：正文先出现开标记、末尾写真实标记时，
 * 简报从真实标记起算，不把中间正文拼进简报。
 * start 属性解析容忍多属性/大小写；只有显式 "auto" 才立即执行，
 * 缺省/非法/无引号一律按 parked 备好待人工启动，防止复述协议时误切会话。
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
    const thinking = parseThinkingAttr(tagAttr(tail[1], 'thinking'))
    // 防复述：与协议示例同指纹的简报不构成接力意图（agent 逐字引用协议块收尾时）
    if (brief && !brief.startsWith(CONTINUE_EXAMPLE_FINGERPRINT)) out.push({ brief, start: continueStart(tail[1]).start, ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) })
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
  const { start, explicitAuto } = continueStart(last[1])
  const thinking = parseThinkingAttr(tagAttr(last[1], 'thinking'))
  if (explicitAuto) out.push({ brief, start: 'auto', loose: true, ...(thinking.level ? { thinking: thinking.level } : {}), ...(thinking.invalid ? { invalidThinking: thinking.invalid } : {}) })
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

export interface AgentLike {
  maxConcurrentTasks?: number
  id: string
  name: string
  backend: string
  role?: string
  systemPrompt?: string
  subordinates?: string[]
  /** 可咨询的专员（agent id 列表）——1v1 专项讨论、共享只读查码给设计建议 */
  consultants?: string[]
  /** agent 钉死的模型覆盖（Agent.model 透传给 backend.start） */
  model?: string
  /** API 预设 id（连接覆盖，runner 解析为 connection 传入 backend.start） */
  presetId?: string
  /** 思考强度档位（Agent.thinking 透传给 backend.start） */
  thinking?: AgentThinking
  /** 思考协议（Agent.thinkingProtocol 透传给 backend.start，供通用换算器选实际下发值） */
  thinkingProtocol?: string
  /** 只读协作标记：true 时派单直接共享领队工作区、不建隔离 worktree（审码/咨询类零建树开销） */
  sharedWorkspace?: boolean
  /** 可选头像强调色（用于审批条/卡片展示） */
  color?: string
  note?: string
  derivedFrom?: string
  ownerLeaderId?: string
  workspaceKeys?: string[]
  locked?: boolean
  /** 用户停用标记：true 时领队看不到、派不到、借不到，也不可被咨询 */
  disabled?: boolean
  /** 运行期临时叠加：true 表示该成员经人工批准成为当前 Issue 内的临时借调队员（非全局永久编制） */
  temporaryForIssue?: boolean
  /** 运行期临时叠加：本 Issue 获批的临时借调权限上限（readonly / edit） */
  borrowMode?: 'readonly' | 'edit'
  /** 运行期临时叠加：首次批准该临时队员的借调记录 ID */
  sourceBorrowId?: string
  mutedPrototypes?: string[]
  /** 按需会话级挂载的外部 MCP 服务器名称清单 */
  attachedMcpServers?: string[]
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

/** 领队每轮评估标记（对齐 Multica squad activity：每轮回灌后留痕，outcome 三值） */
export interface RoundNote {
  outcome: string
  reason?: string
  /** 可选：本次需求的分工决定（与 outcome 正交） */
  dispatchDecision?: DispatchDecision
  /** 可选：一句业务原因（显示在时间线，限 120 字） */
  dispatchReason?: string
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

export interface ReviewCall {
  /** 单号（#1、#2）或队员名/标题子串（兜底匹配） */
  of: string
  verdict: 'pass' | 'fail'
  note?: string
}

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

export interface DelegationContext {
  canManageFamilyNotes?: boolean
  store: TaskStore
  runner: TaskRunner
  getTeam: () => AgentLike[]
  /** 可选：解析当前任务所属 Issue 家族下已获批的临时借调队员（含只读上限叠加） */
  getExtraSubordinates?: (task: Task, me: AgentLike | undefined, baseSubs: AgentLike[]) => AgentLike[]
  opts: () => {
    mode: string; notify: boolean; maxParallel: number
    /** 委派预算（缺省回落到模块常量）：单领队轮数 / 全链轮数 / 层级上限 */
    maxRounds?: number; maxTotalRounds?: number; maxDepth?: number
    /** 审核 pass 即时合入当前工作分支，收尾兜底未标 fail 的 done 子单 */
    autoMergeToBase?: boolean
  }
  pushTask: (taskId: string) => void
  pushEvent: (taskId: string, e: TaskEvent) => void
  /** 审核子任务（pass → done，fail → blocked；第四参为审核所针对的子单版本期望） */
  applyReview?: (childId: string, verdict: 'pass' | 'fail', note?: string, expectedChild?: TaskExpectation) => void
  /** Issue 评论（队员全文报告与回灌失败兜底的落点）。返回 null = Issue 不存在，未送达——
   *  调用方必须降级到任务证据/事件通道，绝不静默丢弃。 */
  addIssueComment?: (issueId: string, text: string) => IssueCommentLike | null
  /** 总结轮通路（独立实现）：对已终态子单的存活会话追加一轮 prompt→reply。
   *  返回 null = 无存活会话/后端不支持续轮；回合 !ok = 总结轮失败——调用方一律按 C 行为回退。 */
  sendChildSummaryTurn?: (childId: string, content: string) => Promise<BackendTurnResult | null>
  /** 子单追问资格闸（MCP 模式回灌报告的「可追问」标注用；runner 注入，与追问工具同一判定） */
  canFollowUpChild?: (child: Task) => { ok: boolean; reason?: string }
  /** 协议通道：mcp 时使用 MCP 瘦身回灌并跳过正文 XML 解析；缺省为 'prompt'（兼容既有调用方与 smoke） */
  transport?: 'mcp' | 'prompt'
  /** 注册本轮可审核与可查阅全文的子单报告表到 MCP Run 上下文 */
  setMcpActiveReports?: (reports: McpActiveReportEntry[]) => void
  /** 取出本回合经 MCP 工具提交的审核与评估记录 */
  drainMcpRoundActions?: () => { reviews: Array<ReviewCall & { childId: string; seq: number }>; roundNotes: RoundNote[] }
  /** 生成防自动压缩状态锚点（附在回灌消息末尾，不破坏【下一步】之前的队员可控段） */
  buildTurnAnchor?: (input: { remainingRounds: number; activeReportSeqs?: number[] }) => string
  /** 轮次推进回调（供 MCP Run 上下文实时反映剩余委派预算） */
  onRoundChange?: (round: number) => void
  /** 本轮领队未发起新派单但存在脑内会议请求时：等会议完成后回灌纪要并继续下一回合 */
  resolvePendingCouncils?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 本轮领队未发起新派单但存在专项咨询请求时：执行咨询并回灌意见后继续委派循环 */
  resolvePendingConsults?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 本轮领队未发起新派单但存在只读调查请求时：执行调查并回灌报告后继续委派循环 */
  resolvePendingInvestigates?: () => Promise<{ handled: boolean; response?: string; delegationText?: string }>
  /** 自动合入模式：与 MCP submit_review 共享的本轮合并状态追踪器 */
  mergeTracker?: RunBaseMergeTracker
  /** Prompt 模式审核 pass 后的即时合入回调（MCP 模式在 submitReview 工具内即时触发；透传已送达子单版本期望） */
  onReviewPassMerge?: (childId: string, seq: number, expectedChild?: TaskExpectation) => Promise<ReviewMergeOutcome | undefined>
  /** 领队等待委派子单终态开始/刷新：让出调度槽并同步 Task.suspended（纯状态字段，不发时间线事件） */
  onWaitStart?: (info: { reason: 'delegating'; waitingCount: number }) => void
  /** 领队等待结束：唤回调度槽并清除 Task.suspended */
  onWaitEnd?: () => void | Promise<void>
  /** 宿主统一监测器（M2/M7：委派子单等待与集成工作树构建交权，enforce 模式） */
  monitorManager?: MonitorManager
  /** 独立宿主监测事件写入口（I05：严禁经 onEvent，不续命看门狗、不触委派嗅探） */
  emitHostMonitorEvent?: (taskId: string, event: Omit<TaskEvent, 'seq'>, expected?: TaskExpectation) => void
  /** 统一无损报告副本落盘端口（Git 可写仓落 .agentdeck-reports/<taskId>[__tN].md，非 Git/只读兜底 userData） */
  persistReportCopy?: (input: {
    sourceTaskId: string
    workdir?: string
    readOnlyWorkspace?: boolean
    markdown: string
    turnSuffix?: string
  }) => Promise<PersistedReportCopyInfo | null>
  /** 运行中家族备注增量快照（不提前推进版本；由预算模块封顶 4000 字并在 sendTurn 成功后提交） */
  peekFamilyNotesDelta?: () => { version: number; deltaText: string } | null
  /** 仅在回灌 sendTurn 全部批次成功后提交家族备注已见版本 */
  commitFamilyNotesVersion?: (version: number) => void
  /** 预算单写模式：由外层 RunFeedbackState 单点写入 Task.roundsUsed 时置 true，finalize 不再直接覆写 roundsUsed */
  manageRoundsExternally?: boolean
  /** 通知外层本次委派会话完成了 N 次回灌回合（计入全局 RunFeedbackBudget.feedbackTurns 保险上限） */
  onFeedbackTurnSent?: (count: number) => void
  /** 同步仍在途待汇报的子单 ID 集合（供 RunFeedbackState.pendingDelegateChildIds 做 ask_user 受理期互斥） */
  onPendingChildrenChange?: (pendingIds: readonly string[]) => void
  /** P-2 B1 只读协作协议会话级冻结快照（缺省按 'legacy' 处置，回灌与委派循环共用此单源快照） */
  collabProtocol?: CollabProtocol
  /** P-2 正向恢复屏障端口：不可逆集成动作前写入 integration_started；旁路非受保护通道、写失败绝不拒合入 */
  recordIntegrationBarrier?: (child: Task, childRunId?: string, leaderTaskId?: string) => void
}

export interface DelegationOutcome {
  rounds: number
  children: string[]
  finalText: string
  /** 各回合标记解析文本（终态全文/流式累计），供 <continue> 接力解析（delegate 与 continue 同源） */
  scanTexts: string[]
}

/** 单 Run 委派会话跨轮共享状态（由外层 TurnCoordinator 与兼容包装 runDelegationLoop 共同驱动） */
export interface DelegationLoopState {
  readonly taskId: string
  readonly runId?: string
  readonly depth: number
  readonly maxDepth: number
  readonly budget: number
  readonly hasRepo: boolean
  readonly baseBranch: string
  rounds: number
  deliveredReportSeq: number
  rejectedFeedbacks: number
  bailed: boolean
  budgetTailCollected: boolean
  finalized: boolean
  abandoned: boolean
  readonly allChildren: string[]
  readonly reportedChildren: Map<string, Task>
  /** 已实际送出并确认送达的子单版本期望（供循环收尾兜底自动合入端到端同版复验，绝不合入未送达/发中换代的新版本） */
  readonly deliveredChildExpectations: Map<string, TaskExpectation>
  readonly reviewVerdicts: Map<string, { verdict: 'pass' | 'fail'; note?: string }>
  readonly pendingChildren: Map<string, DelegateCall>
  /** P-2 以 observe 模式收编的跨跨度子单 ID 集合（不进审核窗口，不进任何收尾直合或集成分支聚合候选；追问翻新后移除） */
  readonly observeOnlyChildIds: Set<string>
}

export interface DelegationAdoptResult {
  abandoned: boolean
  bailed: boolean
  budgetTailHandled: boolean
  adoptedCount: number
  hadDelegateIntent: boolean
  hasPendingChildren: boolean
  hasRejections: boolean
  turnOutput?: { response: string; delegationText?: string; scanTexts: string[] }
}

export interface DelegationWaitResult {
  handled: boolean
  abandoned?: boolean
  halted?: boolean
  response?: string
  delegationText?: string
  scanTexts?: string[]
}

/** Run 级有状态委派会话：拆出单步收编/拒单回灌/等待回灌/幂等收尾，支持外层统一动作闭环多次重入 */
export interface DelegationSession {
  readonly state: DelegationLoopState
  /** P1：同步本回合产出的 MCP 审核结论与 Prompt 评估注记 */
  syncTurnFeedback(responseText: string): void
  /** P2：收编本回合已受理派单/追问（含首次护栏 bail 与预算收尾） */
  adoptTurn(scanTexts: readonly string[], latestResponse: string): Promise<DelegationAdoptResult>
  /** P4：零新单/全被拒时的拒单回灌（带在途单摘要） */
  deliverRejections(): Promise<DelegationWaitResult>
  /** P5：等待 pendingChildren 并回灌（支持提前失败返回与全部终态汇总） */
  waitAndDeliver(): Promise<DelegationWaitResult>
  /** 本 Run 是否已有建出/收编的子任务 */
  hasChildren(): boolean
  /** 本 Run 是否仍有尚未最终汇报的在途子任务 */
  hasPendingChildren(): boolean
  /** 在途子单里是否已有终局失败的单（供回合协调器让派单等待插队，失败单先行回灌） */
  hasSettledFailure(): boolean
  /** 返回当前在途子单摘要（转义后供拒单/停靠提示复用） */
  peekPendingSummaries(): PendingChildSummary[]
  /** 关闭后续流式/MCP 新建派单 */
  suspendSpawns(): void
  /** 将最终展示文本按当前通道规则剥离派单/审核/评估标记 */
  formatFinalText(rawFinal: string): string
  /** P6：幂等执行唯一一次残余审核同步、遗留拒单落盘与 Git 集成收尾 */
  finalize(finalResponse: string, scanTexts: readonly string[]): Promise<DelegationOutcome>
}

const MAX_ROUNDS = 6
/** 全链共享轮数预算（二层委派：祖先已用轮数计入） */
export const MAX_TOTAL_ROUNDS = 8
/** 委派层级上限（领队 → 子领队 → 队员，共 3 层） */
export const MAX_DEPTH = 3

/** 沿 parentTaskId 上溯，返回祖先已用轮数总和、深度、祖先标识集（防环用） */
export function ancestorBudget(store: DelegationContext['store'], taskId: string): { inherited: number; depth: number; ancestors: Set<string> } {
  let inherited = 0
  let depth = 0
  const ancestors = new Set<string>()
  let pid = store.get(taskId)?.parentTaskId
  while (pid && depth < 10) {
    const t = store.get(pid)
    if (!t) break
    depth++
    inherited += t.roundsUsed ?? 0
    // 防环标识：优先 agentId；无 agentId 的任务用 @backend 兜底
    ancestors.add(t.agentId ?? `@${t.backend}`)
    pid = t.parentTaskId
  }
  return { inherited, depth, ancestors }
}

/**
 * 子任务需要合入的分支：worktree 自己的分支优先；没有 worktree 元数据时，只有该
 * 子任务**本轮执行**留下了 available 快照，才按派生约定推断分支名。旧 gitStat
 * （上一轮/无来源/失败取消残留）不构成证据——照它推断会去合一个不存在的幻影分支。
 */
export function delegateChildBranch(
  child: Pick<Task, 'worktree' | 'runId' | 'phaseIndex' | 'startedAt' | 'gitSnapshot' | 'gitDiff' | 'gitStat'>,
  leaderTaskId: string,
  index: number
): string {
  if (child.worktree?.branch) return child.worktree.branch
  return currentGitChanges(child) ? `agentdeck/${leaderTaskId}_c${index}` : ''
}

// ---- 回灌报告的 git 改动小节（修复「队员改了文件队长拿不到」：领队在反馈里直接看到改动面） ----

/** 体量界：整节 ≤2KB（按 UTF-8 字节计）、文件清单 ≤50 行（且 ≤800 字符），未跟踪文件名 ≤8 个；超限截断留标记 */
export const GIT_REPORT_SECTION_MAX_CHARS = 2048
const GIT_REPORT_STAT_MAX_LINES = 50
const GIT_REPORT_STAT_MAX_CHARS = 800
const GIT_REPORT_UNTRACKED_MAX = 8

const REPORT_FENCE_OPEN = '```text'
const REPORT_FENCE_CLOSE = '```'

/** 把 worktreeChangeDigest 的原始摘录组装成回灌小节；无任何改动时返回 null（不留空小节） */
export function buildGitReportSection(digest: WorktreeChangeDigest): string | null {
  if (!digest.ok) return null
  if (!digest.stat.trim() && !digest.diff.trim() && !digest.untracked.length && !digest.nameStatus.trim()) return null
  const head = `【git 改动摘录】工作分支 \`${digest.branch || '（无元数据）'}\`（基线 ${digest.baseSha.slice(0, 8)}，对基线的全部改动）：`
  let statBlock = ''
  if (digest.stat.trim()) {
    const body = escapeProtocolLiterals(digest.stat.split('\n').map((line) => ` ${line}`).join('\n'))
    statBlock = `文件改动：\n${body}${digest.statTruncated ? '\n…（文件清单截断）' : ''}`
  }
  // B5 二进制可见性：--name-status 逐文件一行（A/M/D/R），diff 摘录被文本改动挤爆时
  // 二进制/删除/重命名仍凭这份清单可见
  let nameStatusBlock = ''
  if (digest.nameStatus.trim()) {
    const body = escapeProtocolLiterals(digest.nameStatus.split('\n').map((line) => ` ${line}`).join('\n'))
    nameStatusBlock = `文件状态（含二进制）：\n${body}${digest.nameStatusTruncated ? '\n…（状态清单截断）' : ''}`
  }
  // 未跟踪文件名逐项独立转义后再拼接：不靠对拼接结果的行级处理兜底（文件名可内嵌换行）
  const untrackedBlock = digest.untracked.length
    ? `未跟踪：${digest.untracked.map((name) => escapeProtocolLiterals(name)).join('、')}${digest.untrackedTruncated ? '…' : ''}`
    : ''
  // m2：「diff 摘要：」标题与 diff 块同生同死——没有可展示的 diff 就不留悬空标题
  const marker = '\n…（diff 截断）'
  const fixedBytes = (withDiffTitle: boolean) => Buffer.byteLength(
    [REPORT_FENCE_OPEN, head, statBlock, nameStatusBlock, untrackedBlock, ...(withDiffTitle ? ['diff 摘要：'] : []), REPORT_FENCE_CLOSE]
      .filter(Boolean).join('\n'), 'utf8')
  let diffBlock = ''
  if (digest.diff.trim()) {
    // m1：体量界按字节计——截断标记等中文字面量的 .length 远小于其实际字节数
    let budget = GIT_REPORT_SECTION_MAX_CHARS - fixedBytes(true) - Buffer.byteLength(marker, 'utf8')
    // 字面量破坏插入的反斜杠余量：命中数未知，统一留 32B，最终还有整节级的字节兜底
    budget -= 32
    if (budget > 0) {
      let text = digest.diff.replace(/\n$/, '')
      let truncated = digest.diffTruncated
      if (Buffer.byteLength(text, 'utf8') > budget) {
        truncated = true
        while (text.length > 0 && Buffer.byteLength(text, 'utf8') > budget) text = text.slice(0, Math.floor(text.length * 0.9))
        const boundary = text.lastIndexOf('\n')
        text = boundary > 0 ? text.slice(0, boundary) : text
      }
      diffBlock = text + (truncated ? marker : '')
    }
  }
  const content = [head, statBlock, nameStatusBlock, untrackedBlock, ...(diffBlock ? ['diff 摘要：', diffBlock] : [])]
    .filter(Boolean).join('\n')
  const fence = (inner: string) => {
    const escaped = escapeProtocolLiterals(inner).split('\n')
    // 首行是我们自己的小节标题（【git 改动摘录】…），不属于队员可控文本，不转义
    const headLine = inner.split('\n')[0]
    if (escaped[0] !== headLine) escaped[0] = headLine
    return `${REPORT_FENCE_OPEN}\n${escaped.join('\n')}\n${REPORT_FENCE_CLOSE}`
  }
  // 终保：极端多字节内容（长中文路径等）+ 破坏插入的字节超出体量界时按字节收缩并留标记
  if (Buffer.byteLength(fence(content), 'utf8') <= GIT_REPORT_SECTION_MAX_CHARS) return fence(content)
  const endMark = '\n…（截断）'
  let inner = content
  while (inner.length > 0 && Buffer.byteLength(fence(inner) + endMark, 'utf8') > GIT_REPORT_SECTION_MAX_CHARS) {
    inner = inner.slice(0, Math.floor(inner.length * 0.9))
  }
  return `${fence(inner)}${endMark}`
}

// ---- 单条回灌正文的结构化组装（C 保底：短文原文整段回灌；长文只回 git 小节 + 全文入口） ----
// 回灌界 REPORT_INLINE_MAX（≤ 此界原文整段进正文；超过则正文不放原文，只回 git 改动小节 + 全文入口指引，
// 领队可选派单时标 summary 走总结轮）定义在 prompts/delegation.ts，派发协议对领队讲的是同一个数。

export interface ChildReportBodyInput {
  status: string
  result?: string
  error?: string
  /** 整批预算降级标志：即使单条 ≤ REPORT_INLINE_MAX 也不内联原文，改放超界注记 + git 摘录 + 全文入口（绝不切原文） */
  omitOriginalBody?: boolean
  /** git 改动小节（buildGitReportSection 产物；自带围栏与转义） */
  gitSection?: string | null
  /** 全文入口指引行（原文；这里统一过转义防护） */
  pointers?: string[]
  /** 已采纳的队员总结（总结轮产出；原文，这里统一过转义防护）——采纳时正文以它为回灌体 */
  summary?: string
  /** 总结轮回退注记（系统文案原样进正文；如「总结轮未产出」「总结仍超长」） */
  summaryFallbackNote?: string
  /** 子单稀疏检出的生效范围（WorktreeInfo.sparseDirs）：failed 单的失败说明据此附
   *  「本单稀疏检出范围」扩圈提示（§7.2，sparseScopeFailureNote 单一发射点）；全量单不传 */
  sparseDirs?: string[]
  /** 终态落盘失败标记（commitLossReportNote 产物）：队员成果没能提交到工作分支的事实
   *  必须随报告可见——领队不能把该单当成「改动已在分支上」。模板是系统文案，但内嵌
   *  失败原因含队员可控的 Git stderr，回灌入口统一过转义后才进正文 */
  commitLossNote?: string
  /** 本单生效的思考强度（failed 单附注给领队，辅助改派时自然加码） */
  thinking?: ThinkingLevel
  /** 追问本轮增量 stat（追问轮：preFollowUpSha..HEAD 的 gitRangeStat 产物）；在 gitSection
   *  之后展示，与 error/pointers 同规过 escapeProtocolLiterals 转义（文件名是队员可控文本） */
  followUpDeltaStat?: string
  /** P-2 C v1 写入范围越界核验小节（formatWriteScopeReportSection 产物；回灌入口统一过转义） */
  writeScopeSection?: string
}

/** C v1 回灌越界清单展示上限（超限截断并附总计与省略计数） */
export const WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS = 20

/** 格式化 C v1 回灌写入范围越界核验小节（供常规/提前失败/预算收尾回灌共用；不动报告标题行） */
export function formatWriteScopeReportSection(input: {
  status: 'verified' | 'unverifiable'
  changedCount?: number
  outOfScopePaths?: readonly string[]
  unverifiableReason?: string
}): string {
  if (input.status === 'unverifiable') {
    const detail = input.unverifiableReason?.trim() ? `（${input.unverifiableReason.trim()}）` : ''
    return `【范围预警·越界核验】无法完整核验${detail}；声明范围未完成自动核对，请人工检查实际改动。`
  }
  const outOfScope = input.outOfScopePaths ?? []
  if (outOfScope.length === 0) {
    const total = input.changedCount ?? 0
    return total > 0
      ? `【范围核验】未发现越界文件（共改动 ${total} 个文件，均在声明写入范围内）。`
      : '【范围核验】未发现越界文件（相对基线无文件改动）。'
  }
  const shown = outOfScope.slice(0, WRITE_SCOPE_OUT_OF_SCOPE_MAX_ITEMS)
  const overflow = outOfScope.length - shown.length
  const head = overflow > 0
    ? `【范围预警·越界文件】共 ${outOfScope.length} 个文件超出声明写入范围（展示前 ${shown.length} 个，另 ${overflow} 个）：`
    : `【范围预警·越界文件】共 ${outOfScope.length} 个文件超出声明写入范围：`
  return `${head}\n${shown.map((p) => `- ${p}`).join('\n')}`
}

/** 终态落盘失败（commitAllDetailed failed）的报告标记文案：时间线注记之外的第二个可见面
 *  ——随回灌正文进领队视野，写明改动未提交、集成不会携带、现场保留。 */
export function commitLossReportNote(reason: string): string {
  return `⚠ 本单 worktree 改动落盘失败（${reason}）：改动未提交到工作分支，集成不会携带这些改动；现场已保留待人工处理`
}

/** 回灌正文：done 单 = 队员总结（已采纳时，前置非全文标注）或原文整段（≤回灌界，码点级）；
 *  原文超界且无可用总结时正文不放原文，只留注记（总结轮回退注记，或未走总结轮时的超界注记——
 *  说明原文为什么不在，领队不会误以为队员没交代）+ git 改动小节 + 全文入口指引。
 *  任何路径不做切片、不留截断标记——全文由双落通道（Issue 评论 + 报告副本）携带。
 *  队员可控文本统一过序列内破坏转义（与 git 小节同源），回灌体里不再有可解析的活标记。 */
export function buildChildReportBody(input: ChildReportBodyInput): string {
  const parts: string[] = []
  if (input.status === 'done') {
    const summary = (input.summary ?? '').trim()
    if (summary) {
      parts.push(`${CHILD_SUMMARY_BODY_PREFIX}\n${escapeProtocolLiterals(summary)}`)
    } else {
      const result = (input.result ?? '').trim()
      const chars = countCodepoints(result)
      if (result && !input.omitOriginalBody && chars <= REPORT_INLINE_MAX) parts.push(escapeProtocolLiterals(result))
      else if (result && !input.summaryFallbackNote) parts.push(longResultOmittedNote(chars))
    }
    if (input.summaryFallbackNote) parts.push(input.summaryFallbackNote)
  } else {
    // failed/error 路径与 result/总结同源转义：队员可控的 error 文本不得携带可解析的活标记
    parts.push(`状态 ${input.status}${input.error ? ': ' + escapeProtocolLiterals(input.error) : ''}`)
    if (input.status === 'failed' && input.thinking) {
      const labels: Record<ThinkingLevel, string> = { off: '关', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极致' }
      parts.push(`本单思考强度：${labels[input.thinking]}（若因推理深度不足导致失败，改派时可显式提高 thinking 属性）`)
    }
    // 稀疏单失败附扩圈提示（§7.2）：仅 failed——cancelled/error 不是「缺文件」可自愈的失败形态
    if (input.status === 'failed' && input.sparseDirs?.length) parts.push(sparseScopeFailureNote(input.sparseDirs))
  }
  if (input.gitSection) parts.push(input.gitSection)
  // 追问增量小节：紧跟累计 git 小节之后，领队一眼区分「本单全部改动」与「本轮追问新增」
  if (input.followUpDeltaStat) parts.push(escapeProtocolLiterals(input.followUpDeltaStat))
  // C v1 写入范围越界核验小节：路径与 Git 错误属队员可控文本，统一过协议字面量转义
  if (input.writeScopeSection) parts.push(escapeProtocolLiterals(input.writeScopeSection))
  // 落盘失败标记：先于全文入口，领队读完状态就能看到。模板是系统文案，但内嵌的失败
  // 原因含 Git stderr（队员可控——文件名/路径/报错摘录都进得来），统一回灌入口对整条
  // 注记过序列内破坏转义（与 error/summary 同规）：失败原因里嵌的活协议标记不可解析
  if (input.commitLossNote) parts.push(escapeProtocolLiterals(input.commitLossNote))
  if (input.pointers?.length) parts.push(input.pointers.map((line) => escapeProtocolLiterals(line)).join('\n'))
  return parts.filter((part) => part !== '').join('\n\n')
}

interface DelegateRenderSpec {
  seq: number
  childId: string
  workerLabel: string
  title: string
  status: string
  bodyInput: ChildReportBodyInput
  overrideBody?: string
  followMeta?: { childId?: string; canFollowUp?: boolean; followUpUnavailableReason?: string; followUpTurn?: number }
}

const childVersionExpectation = (c: Task): TaskExpectation => {
  const owner = effectiveDelegateOwner(c)
  return {
    status: c.status,
    runId: c.runId,
    executionOwner: c.executionOwner,
    attempt: c.attempt,
    endedAt: c.endedAt,
    ...(owner ? { delegateOwnerRunId: owner } : {})
  }
}

const sameChildVersion = (a: TaskExpectation, b: TaskExpectation): boolean =>
  a.status === b.status
  && a.runId === b.runId
  && a.executionOwner === b.executionOwner
  && a.attempt === b.attempt
  && a.endedAt === b.endedAt
  && a.delegateOwnerRunId === b.delegateOwnerRunId

interface DelegationSessionRuntime {
  readonly taskId: string
  readonly session: BackendSession
  readonly expected: TaskExpectation
  readonly ctx: DelegationContext
  readonly runId?: string
  readonly task: Task
  readonly team: AgentLike[]
  readonly subs: AgentLike[]
  readonly isMcp: boolean
  readonly hasRepo: boolean
  readonly baseBranch: string
  readonly autoMergeToBase: boolean
  readonly mergeTracker?: RunBaseMergeTracker
  readonly rosterText: string
  readonly state: DelegationLoopState
  scanTexts: string[]
  finalResponse: string
  turnNotesAlreadyLogged: boolean
  readonly active: () => boolean
  readonly checkActive: (preserveError?: unknown) => boolean
  readonly abandonedOutcome: () => DelegationOutcome
  readonly note: (text: string) => void
  readonly safeNote: (text: string) => void
  readonly safeAddIssueComment: (issueId: string, body: string) => IssueCommentLike | null
  readonly feedbackNote: (channel: FeedbackBoundaryChannel, text: string, feedbackId?: string) => void
  readonly sharesLeaderWorkspace: (child: Task) => boolean
  readonly childOwnsWorktree: (child: Task) => boolean
  readonly isChildSettled: (id: string) => boolean
  readonly isSettledFailure: (id: string) => boolean
  readonly syncMcpRoundReviews: () => ReturnType<NonNullable<DelegationContext['drainMcpRoundActions']>> | undefined
  readonly syncRound: (nextRound: number) => void
  readonly notifyPendingChildren: () => void
  readonly pendingRejections: () => string[]
  readonly acknowledgeRejections: (count: number) => void
  readonly buildPendingSummaries: () => PendingChildSummary[]
  readonly persistChildCopy: (childId: string, markdown: string, turnSuffix: string) => Promise<{ copyAbs: string; copyRel: string; copyLocation?: 'repo' | 'userdata' } | null>
  readonly sendBudgetedDelegateFeedback: (params: {
    channel: FeedbackBoundaryChannel
    boundaryText: string
    specs: readonly DelegateRenderSpec[]
    anchor: string | (() => string)
    revalidateBeforeSend?: () => boolean
    assemble: (bodyText: string, batchIndex: number, batchCount: number, anchorText: string, familyNotesDelta: string) => string
  }) => Promise<BackendTurnResult>
}

function findDeclaredWriteScopeForChild(
  leader: Task | undefined,
  child: Task,
  call?: DelegateCall
): string[] | undefined {
  const records = leader?.dispatchLedger?.records
  if (records?.length) {
    const childDispatchId = child.dispatchId?.trim()
    const rec = (childDispatchId ? records.find((r) => r.dispatchId === childDispatchId) : undefined)
      ?? records.find((r) => r.childTaskId === child.id)
    if (rec?.writeScope?.length) return rec.writeScope
  }
  if (call?.writeScope?.length) {
    const norm = normalizeWriteScope(call.writeScope, { platform: process.platform, maxItems: WRITE_SCOPE_MAX_ITEMS }).entries
    if (norm.length > 0) return norm
  }
  return undefined
}

/** P-2 C v1 回灌越界清单实算：
 *  按 worktree.baseSha（有回放时即回放提交）到 commitAllDetailed 后的 branchHead 实算 diff，
 *  经 findOutOfScopePaths 过滤。提交落盘失败或盘点失败输出「无法完整核验」；
 *  共享工作区、无工作树、无基线、未声明范围时返回 undefined（不出这一节）。 */
async function computeChildWriteScopeSection(
  rt: DelegationSessionRuntime,
  child: Task,
  call: DelegateCall | undefined,
  commitLossReason: string | undefined
): Promise<string | undefined> {
  if (child.status !== 'done' && child.status !== 'failed') return undefined
  const liveLeader = rt.ctx.store.get(rt.taskId) ?? rt.task
  const declaredScope = findDeclaredWriteScopeForChild(liveLeader, child, call)
  if (!declaredScope?.length) return undefined
  const workerAgent = rt.team.find((a) => a.id === child.agentId)
  if (rt.sharesLeaderWorkspace(child) || workerAgent?.sharedWorkspace === true) return undefined
  if (!child.worktree || !child.workdir) return undefined
  const baseSha = child.worktree.baseSha?.trim()
  if (!baseSha) return undefined
  if (commitLossReason) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `改动落盘失败：${commitLossReason}`
    })
  }
  const repoDir = child.worktree.repoDir?.trim() || child.workdir
  const branch = child.worktree.branch?.trim()
  if (!branch) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: '缺少工作分支元数据'
    })
  }
  const headSha = await branchHead(repoDir, `refs/heads/${branch}`)
  if (!rt.active()) return undefined
  if (!headSha) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `无法读取工作分支 ${branch} 的 HEAD`
    })
  }
  const diff = await diffNameOnlyBetween(repoDir, baseSha, headSha)
  if (!rt.active()) return undefined
  if (!diff.ok) {
    return formatWriteScopeReportSection({
      status: 'unverifiable',
      unverifiableReason: `差异盘点失败：${diff.reason || 'git diff 失败'}`
    })
  }
  const outOfScopePaths = findOutOfScopePaths(diff.paths, declaredScope, process.platform)
  return formatWriteScopeReportSection({
    status: 'verified',
    changedCount: diff.paths.length,
    outOfScopePaths
  })
}

async function runDelegationWaitStep(rt: DelegationSessionRuntime): Promise<DelegationWaitResult> {
  const { taskId, session, ctx, runId, task, isMcp, hasRepo, autoMergeToBase, rosterText, state, active, checkActive, note, safeNote, safeAddIssueComment, isChildSettled, isSettledFailure, notifyPendingChildren, pendingRejections, acknowledgeRejections, buildPendingSummaries, persistChildCopy, sendBudgetedDelegateFeedback } = rt
  const { store, runner } = ctx
  const { pendingChildren, reportedChildren, deliveredChildExpectations, reviewVerdicts, allChildren } = state
  if (!active()) {
    state.abandoned = true
    return { handled: false, abandoned: true }
  }
  if (!pendingChildren.size) return { handled: false }
  const round = state.rounds
  const budget = state.budget

    // ---- 等待在途子单（提前失败返回状态机）----
    // 统一子任务等待原语（execution/child-wait）等 pendingChildren（含本批新单与此前尚未汇报的在途单）。
    // 唤醒条件：① 全部终态 → 完整回灌；② 任一单 failed 且仍有在途 → 只把失败单提前回灌；
    // ③ 等待触顶 → 不回灌未终态单，留痕后收场（它们仍带来源运行与未送达标记，领队下次被唤起时进恢复对账）；
    // ④ 运行已不再归属本循环 → abandoned 早退。
    let deliverIds: string[] = []
    let isEarlyFailureReturn = false
    const waitExit = await waitForChildTasks({
      ids: () => [...pendingChildren.keys()],
      get: (id) => store.get(id),
      isSettled: (child) => isChildSettled(child.id),
      wakeIf: (ids) => ids.some(isSettledFailure),
      active,
      onWaiting: (live) => (live > 0 ? ctx.onWaitStart?.({ reason: 'delegating', waitingCount: live }) : ctx.onWaitEnd?.())
    }, ctx.monitorManager ? {
      monitor: {
        manager: ctx.monitorManager,
        identity: { taskId, ...(runId ? { runId } : {}) },
        targetId: `delegate-wait:${taskId}`
      }
    } : undefined)
    if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
    if (waitExit === 'capped') {
      note(`⚠ 等待在途派单已超过上限（${Math.round(waitTotalCapMs() / 60_000)} 分钟）：仍有 ${pendingChildren.size} 个在途派单未汇报，保留未送达标记；领队下次被唤起时会看到它们的状态对账`)
      return { handled: false, halted: true }
    }
    {
      const pendingIds = [...pendingChildren.keys()]
      const allTerminal = pendingIds.every(isChildSettled)
      const failedIds = pendingIds.filter(isSettledFailure)
      // 仍有在途单（含正挂自动重试退避的单）而本批出现真正终局失败：只把失败单先行回灌，
      // 其余单留在 pendingChildren 等全部终局后统一回灌
      isEarlyFailureReturn = !allTerminal && failedIds.length > 0
      deliverIds = isEarlyFailureReturn ? failedIds : pendingIds
    }
    if (!deliverIds.length) return { handled: false }
    const deliverCalls = new Map<string, DelegateCall>()
    for (const id of deliverIds) {
      const call = pendingChildren.get(id)
      if (call) deliverCalls.set(id, call)
      pendingChildren.delete(id)
    }
    notifyPendingChildren()
    // 单号顺延已汇报总次数之后：提前失败返回与同子单多轮追问均单调递增，绝不撞号
    const seqBase = state.deliveredReportSeq
    state.deliveredReportSeq += deliverIds.length

    // multica「nothing silently discarded」：队员终态（含 failed）即把 worktree 改动 commitAll
    // 落盘到其工作分支，不等集成期——此后即便领队被替换/取消（本循环任何一步早退），
    // 队员的实际改动都已留在可发现的分支提交里，而不是悬在随时可能被清扫的未提交状态。
    // 只对带 worktree 元数据的队员执行（workdir 属于隔离 worktree）；cancelled 不在此列，
    // 其现场保持原样交由保留判定与人工处理。
    // 落盘失败绝不静默（P0：稀疏树 add 曾整批拒收+调用方无视返回值=成果全丢）：具名
    // 时间线注记 + 回灌报告标记（commitLosses 随下方报告组装进正文），现场保留。
    const commitLosses = new Map<string, string>()
    for (const id of deliverIds) {
      const c = store.get(id)
      if (!c?.worktree || !c.workdir || (c.status !== 'done' && c.status !== 'failed')) continue
      const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (landed.failed) commitLosses.set(id, landed.reason)
    }
    for (const [id, reason] of commitLosses) {
      note(`⚠ 单 #${seqBase + deliverIds.indexOf(id) + 1} 的 worktree 改动落盘失败：${reason}——改动未提交到工作分支，现场保留；已随报告标记`)
    }

    // H1b：全文双落、总结轮、报告正文、MCP 全文与送达期望必须绑定同一子单运行快照，
    // 任一异步间隙子单换代或重跑均不得拿旧版摘要/全文给新版运行盖 delegateDeliveredAt。
    const initialSnapshots = new Map<string, { child: Task; expected: TaskExpectation }>()
    for (const id of deliverIds) {
      const c = store.get(id)
      if (c && isChildSettled(id)) {
        initialSnapshots.set(id, { child: c, expected: childVersionExpectation(c) })
      }
    }

    // ---- 全文双落（队员终态即执行，不随摘要回灌的成败）：完整 result 同时落到
    // ① 领队主仓库根 .agentdeck-reports/<单号>.md（info/exclude 忽略，零污染；worktree
    // 内写入经 git-common-dir 归位主仓库根）与 ② 领队 Issue 评论（64KB 通道上限：钳制后
    // 持真实副本路径指引回权威层）。副本先行落盘（权威层），评论只是第二通道；
    // 评论未送达（返回 null）必须留痕降级，绝不静默丢弃。
    const fullTextEntries = new Map<string, { seq: number; issueOk: boolean; copyPath: string; copyAbs: string; copyLocation?: 'repo' | 'userdata'; fullBody: string; expected: TaskExpectation }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const snap = initialSnapshots.get(id)
      if (!snap || !store.matches(id, snap.expected)) continue
      const c = snap.child
      if (c.status !== 'done' && c.status !== 'failed' && c.status !== 'cancelled') continue
      const call = deliverCalls.get(id)
      const seq = seqBase + idx + 1
      const fullBody = c.status === 'done'
        ? (c.result ?? '').trim() || '（无最终输出）'
        : `状态 ${c.status}${c.error ? ': ' + c.error : ''}`
      let copyAbs = ''
      let copyRel = ''
      let copyLocation: 'repo' | 'userdata' | undefined
      if (ctx.persistReportCopy || (task.workdir && hasRepo)) {
        // 追问轮副本带轮次后缀（__t2）：首轮 <id>.md 不被覆盖（轮次版本化，GC 按 baseId 清理）
        const turnSuffix = call?.followUpChildId && (call.followUpTurn ?? 2) >= 2 ? `__t${call.followUpTurn ?? 2}` : ''
        const persisted = await persistChildCopy(id, reportCopyMarkdown({
          childId: id, title: c.title, seq, status: c.status, runId: c.runId ?? '', finishedAt: Date.now(), body: fullBody
        }), turnSuffix)
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        if (persisted) {
          copyAbs = persisted.copyAbs
          copyRel = persisted.copyRel
          copyLocation = persisted.copyLocation
        } else if (task.workdir && hasRepo) {
          note(`⚠ 单 #${seq} 的报告副本写入失败（领队工作区不可写），全文仅存 Issue 评论`)
        }
      }
      if (!store.matches(id, snap.expected)) continue
      let issueOk = false
      if (task.issueId) {
        let commentText = workerFullReportComment(c.title, seq, c.status, c.runId ?? '', fullBody)
        const clamped = clampIssueCommentBytes(commentText)
        if (clamped.truncated) {
          commentText = copyRel
            ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文以报告副本为准：${copyRel}）`
            : copyAbs
              ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文已持久化留存于托管报告目录）`
              : `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，且报告副本写入失败，全文未完整留存）`
        }
        const comment = ctx.addIssueComment?.(task.issueId, commentText) ?? null
        issueOk = !!comment
        if (!issueOk) note(`⚠ 单 #${seq} 的全文评论未送达（Issue 不存在或已删除），全文以报告副本与任务时间线为准`)
      }
      fullTextEntries.set(id, { seq, issueOk, copyPath: copyRel, copyAbs, copyLocation, fullBody, expected: snap.expected })
    }

    // ---- summary 层（可选）：派单标了 summary 且结果超回灌界时，在全文双落之后向该
    // 子单会话追加一轮总结请求，产出（≤回灌界才采纳）作为回灌体并前置「非全文」标注。
    // 时序契约：commitAll 与全文双落已在上方完成且行为不变；总结轮不改子单终态；
    // 领队反馈等总结回合完成后才发出（下方回灌组装在此之后）。失败/不支持续轮/
    // 总结仍超长都只按 C 行为回退并注明原因，绝不循环重试。
    const summaryBodies = new Map<string, { expected: TaskExpectation; text: string }>()
    const summaryFallbackNotes = new Map<string, { expected: TaskExpectation; text: string }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const snap = initialSnapshots.get(id)
      const call = deliverCalls.get(id)
      if (!snap || snap.child.status !== 'done' || call?.summary !== true) continue
      if (!store.matches(id, snap.expected)) continue
      const fullResult = (snap.child.result ?? '').trim()
      if (!fullResult || countCodepoints(fullResult) <= REPORT_INLINE_MAX) continue
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      const seq = seqBase + idx + 1
      let turn: BackendTurnResult | null | undefined
      try {
        turn = await ctx.sendChildSummaryTurn?.(id, childSummaryPrompt())
      } catch {
        turn = null
      }
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      // 总结轮期间子单已换代则丢弃陈旧摘要，绝不跨代复用
      if (!store.matches(id, snap.expected)) continue
      const produced = turn?.ok ? (turn.response ?? '').trim() : ''
      if (produced && countCodepoints(produced) <= REPORT_INLINE_MAX) {
        summaryBodies.set(id, { expected: snap.expected, text: produced })
        note(`单 #${seq} 总结轮已产出（${countCodepoints(produced)} 字），作为回灌体`)
      } else {
        const why = produced ? '总结仍超长' : '总结轮未产出'
        summaryFallbackNotes.set(id, { expected: snap.expected, text: summaryFallbackNote(why) })
        note(`单 #${seq} ${why}，回灌按全文入口指引回退`)
      }
    }

    // 汇报回灌（带单号；审核协议追加）。正文按 C 保底组装：短文原文整段回灌；长文只回
    // git 改动小节 + 全文入口指引（标 summary 的单先走总结轮，产出前置非全文标注）。
    // 任何路径不做切片、不留截断标记；全文已双落，正文不承担携带全文的职责。
    // done 单的 git 小节：集成期 commitAll 在循环之后才跑，此刻 worktree 里是未提交
    // 改动——digest 只读计算（对 worktree 基线 sha diff + 未跟踪列名），让领队不依赖
    // 集成就能「验收」改动面。
    const childSeqMap = new Map<string, number>()
    const deliverExpectations = new Map<string, TaskExpectation>()
    const roundRenderSpecs: DelegateRenderSpec[] = []
    const roundMcpReports: McpActiveReportEntry[] = []
    const roundEntryIndex = new Map<string, { entryIdx: number; mcpIdx: number; workerLabel: string; seq: number }>()
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const c = store.get(id)
      const seq = seqBase + idx + 1
      childSeqMap.set(id, seq)
      if (!c) {
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel: 'worker',
          title: 'worker',
          status: 'cancelled',
          bodyInput: { status: 'cancelled', error: 'Task was removed' }
        })
        continue
      }
      const call = deliverCalls.get(id)
      const workerLabel = call?.to ?? c.agentId ?? c.backend
      const snap = initialSnapshots.get(id)
      const versionAligned = !!snap && isChildSettled(id) && store.matches(id, snap.expected)
      if (!versionAligned) {
        // H1b：全文/总结采集之后子单已换代或进入新运行——绝不拿旧版缓存拼正文/MCP 全文，
        // 亦绝不给新运行盖 delegateDeliveredAt，保留未送达以便后续按新版本干净回灌。
        const driftNote = '状态已变化：组装报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
        roundMcpReports.push({
          seq,
          childId: id,
          worker: workerLabel,
          title: c.title,
          status: c.status,
          fullText: driftNote,
          reviewable: false
        })
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel,
          title: c.title,
          status: c.status,
          bodyInput: { status: c.status },
          overrideBody: driftNote
        })
        continue
      }
      const snapChild = snap.child
      let gitSection: string | null = null
      if (snapChild.status === 'done' && snapChild.worktree && snapChild.workdir) {
        const digest = await worktreeChangeDigest(snapChild.workdir, snapChild.worktree, {
          diffChars: 1200, statLines: GIT_REPORT_STAT_MAX_LINES, statChars: GIT_REPORT_STAT_MAX_CHARS, untrackedNames: GIT_REPORT_UNTRACKED_MAX
        })
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        gitSection = buildGitReportSection(digest)
      }
      // 追问轮增量 stat（preFollowUpSha..HEAD）：领队直接看到本轮追问新增了什么
      let followUpDeltaStat: string | undefined
      if (snapChild.status === 'done' && snapChild.worktree && snapChild.workdir && call?.followUpChildId && call.preFollowUpSha) {
        const range = await gitRangeStat(snapChild.workdir, call.preFollowUpSha, 'HEAD')
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        if (range.ok) {
          followUpDeltaStat = range.stat.trim()
            ? `【追问增量】本轮追问新增文件改动：\n${range.stat}${range.truncated ? '\n…（增量清单截断）' : ''}`
            : '【追问增量】本轮追问未产生新增文件改动'
        }
      }
      const writeScopeSection = await computeChildWriteScopeSection(rt, snapChild, call, commitLosses.get(id))
      if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (!isChildSettled(id) || !store.matches(id, snap.expected)) {
        const liveAfterGit = store.get(id)
        const driftNote = '状态已变化：组装报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
        const liveStatus = liveAfterGit?.status ?? snapChild.status
        const liveTitle = liveAfterGit?.title ?? snapChild.title
        roundMcpReports.push({
          seq,
          childId: id,
          worker: workerLabel,
          title: liveTitle,
          status: liveStatus,
          fullText: driftNote,
          reviewable: false
        })
        roundRenderSpecs.push({
          seq,
          childId: id,
          workerLabel,
          title: liveTitle,
          status: liveStatus,
          bodyInput: { status: liveStatus },
          overrideBody: driftNote
        })
        continue
      }
      deliverExpectations.set(id, snap.expected)
      reportedChildren.set(id, snapChild)
      const fullCandidate = fullTextEntries.get(id)
      const full = fullCandidate && sameChildVersion(fullCandidate.expected, snap.expected) ? fullCandidate : undefined
      const summaryCandidate = summaryBodies.get(id)
      const matchedSummary = summaryCandidate && sameChildVersion(summaryCandidate.expected, snap.expected) ? summaryCandidate.text : undefined
      const fallbackCandidate = summaryFallbackNotes.get(id)
      const matchedFallback = fallbackCandidate && sameChildVersion(fallbackCandidate.expected, snap.expected) ? fallbackCandidate.text : undefined
      const bodyInput: ChildReportBodyInput = {
        status: snapChild.status,
        result: snapChild.result,
        error: snapChild.error,
        gitSection,
        followUpDeltaStat,
        ...(writeScopeSection ? { writeScopeSection } : {}),
        pointers: full ? fullTextPointerLines(full.copyPath, full.issueOk, full.seq) : [],
        summary: matchedSummary,
        summaryFallbackNote: matchedFallback,
        sparseDirs: snapChild.worktree?.sparseDirs,
        commitLossNote: commitLosses.has(id) ? commitLossReportNote(commitLosses.get(id)!) : undefined,
        thinking: snapChild.thinking
      }
      // MCP 模式逐单计算「可追问」并随报告/回灌条目暴露（childReportEntry 第 5 参数仅此模式传 meta）
      const followMeta = isMcp && ctx.canFollowUpChild
        ? (() => {
            const gate = ctx.canFollowUpChild!(snapChild)
            return {
              childId: id,
              canFollowUp: gate.ok,
              ...(gate.ok ? {} : (gate.reason ? { followUpUnavailableReason: gate.reason } : { followUpUnavailableReason: '当前状态不可追问' })),
              ...(call?.followUpTurn && call.followUpTurn >= 2 ? { followUpTurn: call.followUpTurn } : {})
            }
          })()
        : undefined
      const isObserveOnly = call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(id) && !call?.followUpChildId)
      const mcpIdx = roundMcpReports.length
      roundMcpReports.push({
        seq,
        childId: id,
        worker: workerLabel,
        title: snapChild.title,
        status: snapChild.status,
        fullText: full?.fullBody ?? (snapChild.status === 'done' ? (snapChild.result ?? '').trim() || '（无最终输出）' : `状态 ${snapChild.status}${snapChild.error ? ': ' + snapChild.error : ''}`),
        ...(full?.copyPath ? { copyPath: full.copyPath } : {}),
        reviewable: !isObserveOnly && snapChild.status === 'done',
        expected: snap.expected,
        ...(followMeta ? { canFollowUp: followMeta.canFollowUp, ...(followMeta.followUpUnavailableReason ? { followUpUnavailableReason: followMeta.followUpUnavailableReason } : {}) } : {})
      })
      const entryIdx = roundRenderSpecs.length
      roundRenderSpecs.push({ seq, childId: id, workerLabel, title: snapChild.title, status: snapChild.status, bodyInput, followMeta })
      roundEntryIndex.set(id, { entryIdx, mcpIdx, workerLabel, seq })
    }
    // ---- 归池时机前移（大仓根因——多轮派单时每单都等到集成段才归还，逐单付全量建树
    // 全款）：子单终态（commitAll 成功 + 全文双落 + 总结与报告采集之后）即尝试归池，同会话下一轮派单
    // 换基线秒级复用。沿用 reclaimWorktree(repool) 既有条件语义零放宽：世代有效、非 force、
    // 托管分支、容量、clean（commitAll 已落盘即 clean；落盘失败的树不干净自然 retained
    // 留现场）；cancelled 不在此列（现场保留契约不变）；集成仍按分支合并——归池只 detach
    // 不删分支，集成分支合并不受影响；崩溃恢复与现状一致（同一 releaseWorktreeToPool
    // 通道，owner=池标记 + poolProcess，启动清扫照旧回收）。归池成败与原因都落时间线。
    for (let idx = 0; idx < deliverIds.length; idx++) {
      const id = deliverIds[idx]
      const c = reportedChildren.get(id)
      if (!c?.worktree || !c.workdir || (c.status !== 'done' && c.status !== 'failed')) continue
      if (c.status === 'failed' && runner.hasPendingRetry?.(id)) continue
      const capturedChild: TaskExpectation = {
        status: c.status, runId: c.runId, executionOwner: c.executionOwner,
        attempt: c.attempt, startedAt: c.startedAt, phaseIndex: c.phaseIndex,
        workdir: c.workdir, workVersion: c.workVersion
      }
      const operation = store.claimGitOperation([{ id, expected: capturedChild }])
      if (!operation) {
        note(`⚠ 单 #${seqBase + idx + 1} 的执行状态已变化，跳过提前归池`)
        continue
      }
      try {
        const reclaimed = await reclaimWorktree(c.workdir, {
          repool: true,
          expectedOwnerTaskId: c.id,
          beforeReclaim: runner.releaseWorktreeSessions ? (workdir) => runner.releaseWorktreeSessions(workdir) : undefined,
          ...(c.worktree?.generationId ? { expectedGenerationId: c.worktree.generationId } : {})
        })
        if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        store.updateIf(id, { ...capturedChild, gitOperationToken: operation.token }, {
          worktree: {
            ...c.worktree,
            cleanupStatus: reclaimed.status,
            ...(reclaimed.reason ? { cleanupReason: reclaimed.reason } : {}),
            ...(reclaimed.ok ? { cleanedAt: Date.now() } : {})
          }
        })
        if (reclaimed.ok && reclaimed.status === 'pooled') {
          note(`单 #${seqBase + idx + 1} worktree 已提前归池（下一轮派单秒级换基线复用；集成仍按分支合并）`)
        } else {
          note(`⚠ 单 #${seqBase + idx + 1} 提前归池未成（${reclaimed.reason ?? reclaimed.status}），现场按既有回收语义处理`)
        }
      } finally {
        store.releaseGitOperation(operation)
      }
      const current = store.get(id)
      if (current && store.matches(id, capturedChild)) reportedChildren.set(id, current)
    }

    // 拒单随报告捎带：只靠「整轮零新单」兜底送达的话，领队每轮都有新单时永远收不到，
    // 会带着「该单在途」的幻觉继续排计划（iss_t_mu5t2em6_ymbllw 实测：混合轮里一单被拒，
    // 领队连着多轮评估「仍在途等回灌」，该工作项无人领）。take 即清空，兜底通道不会重复送。
    const rideAlongRejects = pendingRejections()
    let rejectNotice = ''
    if (rideAlongRejects.length) {
      note(`⚠ ${rideAlongRejects.length} 条派单被拒（未建单），原因随报告回灌给领队改派`)
      rejectNotice = buildRejectNotice(rideAlongRejects, rosterText, isMcp ? 'mcp' : 'prompt')
    }
    const remainingPending = isEarlyFailureReturn ? buildPendingSummaries() : []
    const budgetExhausted = isEarlyFailureReturn && round >= budget
    if (budgetExhausted) runner.suspendDelegateSpawns?.(taskId)
    const resultNote = isEarlyFailureReturn
      ? `⚡ 检测到 ${deliverIds.length} 个派单失败，已先行回灌领队（另有 ${remainingPending.length} 个派单尚未完成，继续等待）`
      : `第 ${round} 轮结果已回灌，等待领队继续`
    const roundNotePrefix = isEarlyFailureReturn ? '领队评估' : `第 ${round} 轮评估`
    // H1b：延迟至 sendTurn / startIsolatedTurn 真正发包前零 await 同步复验并重组正文与 MCP 报告表——
    // 归池或隔离回合异步清理/建连期间子单若已换代，同步替换正文、MCP 全文/路径/追问资格并剔除送达期望，
    // 确保发给领队的正文、MCP readReport/submitReview 与最终 delegateDeliveredAt 严格绑定同一版本。
    const revalidateRoundBeforeSend = (): boolean => {
      const driftNote = '状态已变化：发送报告前该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
      let drifted = false
      for (const [id, expected] of [...deliverExpectations.entries()]) {
        if (!isChildSettled(id) || !store.matches(id, expected)) {
          drifted = true
          deliverExpectations.delete(id)
          const live = store.get(id)
          const idxInfo = roundEntryIndex.get(id)
          if (idxInfo) {
            const liveStatus = live?.status ?? 'cancelled'
            const liveTitle = live?.title ?? roundRenderSpecs[idxInfo.entryIdx]?.title ?? id
            roundRenderSpecs[idxInfo.entryIdx] = {
              seq: idxInfo.seq,
              childId: id,
              workerLabel: idxInfo.workerLabel,
              title: liveTitle,
              status: liveStatus,
              bodyInput: { status: liveStatus },
              overrideBody: driftNote
            }
            const prev = roundMcpReports[idxInfo.mcpIdx]
            roundMcpReports[idxInfo.mcpIdx] = {
              seq: idxInfo.seq,
              childId: id,
              worker: idxInfo.workerLabel,
              title: live?.title ?? prev?.title ?? id,
              status: liveStatus,
              fullText: driftNote,
              reviewable: false
            }
          }
        }
      }
      ctx.setMcpActiveReports?.(roundMcpReports)
      return drifted
    }
    const buildRoundAnchor = () => ctx.buildTurnAnchor?.({
      remainingRounds: Math.max(0, budget - round),
      activeReportSeqs: isEarlyFailureReturn ? [] : roundMcpReports.filter((r) => r.reviewable).map((r) => r.seq)
    }) ?? ''
    try {
      const turn = await sendBudgetedDelegateFeedback({
        channel: isEarlyFailureReturn ? 'delegate_early_fail' : 'delegate',
        boundaryText: resultNote,
        specs: roundRenderSpecs,
        anchor: buildRoundAnchor,
        revalidateBeforeSend: revalidateRoundBeforeSend,
        assemble: (bodyText, batchIndex, batchCount, anchorText, familyNotesDelta) => {
          const isLast = batchIndex === batchCount - 1
          const rejectForBatch = isLast ? rejectNotice : ''
          let base: string
          if (isEarlyFailureReturn) {
            base = isMcp
              ? buildMcpEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, {
                  budgetExhausted,
                  ...(anchorText ? { anchor: anchorText } : {}),
                  ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
                })
              : (anchorText
                ? `${buildEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, { budgetExhausted })}\n\n${anchorText}`
                : buildEarlyFailureFeedback(bodyText, remainingPending, rejectForBatch, { budgetExhausted }))
          } else {
            base = isMcp
              ? buildMcpReportFeedback(bodyText, rejectForBatch, {
                  mode: rejectForBatch ? 'rejects' : 'normal',
                  anchor: anchorText || undefined,
                  canManageFamilyNotes: ctx.canManageFamilyNotes,
                  ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
                })
              : (anchorText ? `${buildReportFeedback(bodyText, rejectForBatch)}\n\n${anchorText}` : buildReportFeedback(bodyText, rejectForBatch))
          }
          const withBatchHint = batchCount > 1 && !isLast
            ? `${base}\n\n（本批为第 ${batchIndex + 1}/${batchCount} 批汇报，后续批次将紧接着送达；请简短确认收到即可。）`
            : base
          return familyNotesDelta ? `${withBatchHint}\n\n${familyNotesDelta}` : withBatchHint
        }
      })
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) { state.abandoned = true; return { handled: false, abandoned: true } }
      if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason)
      acknowledgeRejections(rideAlongRejects.length)
      // 仅确认本批已终局且按组装快照版本核验通过的子单送达，绝不误标仍在途或发送期间换代单的 delegateDeliveredAt
      runner.acknowledgeDelegateReceipts?.(taskId, runId, [...deliverExpectations.keys()], deliverExpectations)
      for (const [cid, exp] of deliverExpectations) {
        if (store.matches(cid, exp)) deliveredChildExpectations.set(cid, exp)
      }
      const mcpActions = isMcp ? ctx.drainMcpRoundActions?.() : undefined
      for (const r of mcpActions?.reviews ?? []) reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
      if (!isMcp) {
        for (const n of parseRoundNotes(turn.response)) {
          note(`${roundNotePrefix}：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
        }
        rt.turnNotesAlreadyLogged = true
      }
      // 处理审核结论（MCP 模式已在 agentdeck_submit_review 调用时实时落看板，此处仅补记未审核条目）
      const mcpReviewedIds = new Set((mcpActions?.reviews ?? []).map((r) => r.childId))
      const reviews = isMcp ? [] : parseReviews(turn.response)
      for (const childId of deliverIds) {
        const call = deliverCalls.get(childId)
        if (call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(childId) && !call?.followUpChildId)) continue
        const sentExpected = deliverExpectations.get(childId)
        // H1b：文本审核与自动合入必须与发出的报告同版本，发中换代的子单绝不落旧版审核结论
        if (!sentExpected || !store.matches(childId, sentExpected)) continue
        const child = store.get(childId)
        if (!child || child.status !== 'done') continue
        if (mcpReviewedIds.has(childId)) continue
        const seq = childSeqMap.get(childId)
        // 匹配：#序号 精确匹配，兜底按队员名/标题子串
        const review = reviews.find((r) => r.of === `#${seq}`)
          ?? reviews.find((r) => r.of === call?.to || (child.title && child.title.includes(r.of)))
        if (!review) {
          note(`单 #${seq} 未出审核结论，保留人工审核`)
          continue
        }
        ctx.applyReview?.(childId, review.verdict, review.note, sentExpected)
        reviewVerdicts.set(childId, { verdict: review.verdict, ...(review.note ? { note: review.note } : {}) })
        note(`单 #${seq} 审核${review.verdict === 'pass' ? '通过' : '退回'}${review.note ? `：${review.note}` : ''}`)
        if (autoMergeToBase && review.verdict === 'pass' && ctx.onReviewPassMerge) {
          if (!store.matches(childId, sentExpected)) continue
          await ctx.onReviewPassMerge(childId, seq ?? 0, sentExpected)
          if (!active()) { state.abandoned = true; return { handled: false, abandoned: true } }
        }
      }
      rt.scanTexts = [turn.delegationText ?? '', turn.response]
      rt.finalResponse = turn.response
      void session
      return { handled: true, response: turn.response, delegationText: turn.delegationText ?? '', scanTexts: [...rt.scanTexts] }
    } catch (e) {
      const endReason = readTurnEndReason(e)
      if (!checkActive(endReason ? e : undefined)) { state.abandoned = true; return { handled: false, abandoned: true } }
      safeNote(`⚠ 回灌失败: ${e instanceof Error ? e.message : String(e)}`)
      // 领队会话已死（如应用重启）时回灌无处可去——把队员报告摘要落到 Issue 评论，
      // 别让成果随领队静默丢失；不自动重启领队，是否续跑留给用户；
      // 摘要构建（含 store.get 磁盘读）与评论写入统一异常隔离，绝不得覆盖结构化 endReason
      const issueId = task.issueId
      if (issueId && allChildren.length) {
        try {
          const excerpts = allChildren.slice(0, 5).map((id) => {
            const child = store.get(id)
            const settled = child ? isChildSettled(id) : false
            const summary = !child
              ? '（任务已不存在）'
              : !settled
                ? `（${child.status === 'failed' ? '自动重试中' : '运行中'}，尚未终局）`
                : child.status === 'done'
                  ? ((child.result ?? '').slice(0, 400) || '（无最终输出）')
                  : child.status === 'failed'
                    ? (child.error ? `错误：${child.error.slice(0, 400)}` : '（执行失败）')
                    : (child.error ? `原因：${child.error.slice(0, 400)}` : '（已取消）')
            return `- **${child?.title ?? id}**（${child?.status ?? '?'}）：${summary}`
          }).join('\n')
          const comment = safeAddIssueComment(issueId, undeliveredReportComment(excerpts))
          if (!comment) safeNote(`⚠ Issue 评论未送达（Issue 不存在），队员报告摘要转投任务时间线：\n${excerpts}`)
        } catch (err) {
          console.error('[Delegate] fallback excerpt build failed', err)
        }
      }
      if (pendingChildren.size) safeNote(`仍有 ${pendingChildren.size} 个在途派单未汇报，保留未送达标记；领队下次被唤起时会看到它们的状态对账`)
      // 后台等待触顶/监测降级必须原样重抛（读写 EIO 绝不得覆盖 endReason），禁止回退旧回复进而 finalizeDone 伪造整单成功
      if (endReason) throw e
      return { handled: false, halted: true }
    }
}

async function finalizeDelegationSession(
  rt: DelegationSessionRuntime,
  latestFinalResponse: string,
  latestScanTexts: readonly string[]
): Promise<DelegationOutcome> {
  const { taskId, expected, ctx, runId, task, isMcp, hasRepo, baseBranch, autoMergeToBase, mergeTracker, state, active, abandonedOutcome, note, childOwnsWorktree, syncMcpRoundReviews, pendingRejections } = rt
  const { store, runner, pushTask } = ctx
  const { allChildren, reportedChildren, deliveredChildExpectations, reviewVerdicts } = state
  const abandoned = abandonedOutcome
  const finalResponse = latestFinalResponse || rt.finalResponse
  const scanTexts = latestScanTexts.length ? [...latestScanTexts] : rt.scanTexts
  const formatFinal = (raw: string) => (isMcp ? raw.trim() : stripReviews(stripRoundNotes(stripDelegates(raw))))

  if (state.finalized) {
    const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
    return { rounds: state.rounds, children: [...allChildren], finalText: formatFinal(rawFinal), scanTexts }
  }
  state.finalized = true
  // 循环结束仍有未送达的拒单（预算耗尽等路径）：留痕 + Issue 评论，不让工作项静默消失
  if (state.abandoned || !active()) return abandoned()
  if (state.bailed && !allChildren.length) {
    const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
    return { rounds: state.rounds, children: [], finalText: isMcp ? rawFinal : stripDelegates(rawFinal), scanTexts }
  }
  // 收尾前再次同步残余 MCP 审核结论，确保集成段一定感知最新 fail 废弃单
  syncMcpRoundReviews()
  const leftoverRejects = pendingRejections()
  if (leftoverRejects.length) {
    note(`⚠ 委派结束仍有 ${leftoverRejects.length} 条派单被拒且未回灌：${leftoverRejects.map((r) => r.slice(0, 80)).join('；')}`)
    if (task.issueId) {
      const comment = ctx.addIssueComment?.(task.issueId, leftoverRejectsComment(leftoverRejects)) ?? null
      if (!comment) note('⚠ Issue 评论未送达（Issue 不存在），被拒派单以任务时间线留痕为准')
    }
  }

  // ---- git 集成（有仓库且产生了子任务时） ----
  let integrationNote = ''
  let integrationBranch = ''
  let integrationRecord: IntegrationInfo | undefined
  let pendingFollow: Awaited<ReturnType<typeof createWorktreeAtBranch>> = null
  let gitDiff = ''
  let gitStat = ''
  let gitSnapshot: Task['gitSnapshot']
  if (autoMergeToBase && mergeTracker && hasRepo && task.workdir && baseBranch && allChildren.length) {
    const autoMergePorts = {
      store,
      pushTask,
      note: (_id: string, text: string) => note(text),
      releaseWorktreeSessions: runner.releaseWorktreeSessions ? (workdir: string) => runner.releaseWorktreeSessions(workdir) : undefined,
      ...(ctx.recordIntegrationBarrier ? {
        recordIntegrationBarrier: ({ leaderTaskId, child, childRunId }: { leaderTaskId: string; child: Task; childRunId?: string }) => {
          ctx.recordIntegrationBarrier?.(child, childRunId, leaderTaskId)
        }
      } : {})
    }
    let idx = 0
    let skippedFailCount = 0
    let skippedFailedCount = 0
    const heldBranches: NonNullable<IntegrationInfo['heldBranches']> = []
    for (const cid of new Set(allChildren)) {
      idx++
      // P-2 R6-5：observe 模式收编的跨跨度交付绝不进入收尾自动直合候选
      if (state.observeOnlyChildIds.has(cid)) continue
      const c = reportedChildren.get(cid) ?? store.get(cid)
      if (!c || !c.workdir) continue
      const childOwner = effectiveDelegateOwner(c)
      if (runId && childOwner && childOwner !== runId) continue
      if (mergeTracker.mergedChildIds.has(cid) || mergeTracker.aggregatedChildIds.has(cid)) continue
      if (c.status === 'cancelled') continue
      const priorVerdict = reviewVerdicts.get(cid)
      if (priorVerdict?.verdict === 'fail') {
        skippedFailCount++
        if (c.worktree?.branch) heldBranches.push({ branch: c.worktree.branch, reason: 'rejected', taskId: cid })
        note(`单 #${idx} 审核为 fail（废弃单）不并入当前分支 ${baseBranch}：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
        continue
      }
      if (c.status !== 'done') {
        skippedFailedCount++
        if (c.worktree?.branch) heldBranches.push({ branch: c.worktree.branch, reason: 'failed', taskId: cid })
        note(`单 #${idx} 状态为 ${c.status}，不自动合入当前分支 ${baseBranch}：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
        continue
      }
      // H1b：收尾兜底自动合入必须与实际送达的子单版本一致，绝不合入未送达或发中换代的新版子单
      const deliveredExpected = deliveredChildExpectations.get(cid)
      if (!deliveredExpected || !store.matches(cid, deliveredExpected)) {
        note(`单 #${idx} 已进入新运行或尚未确认送达，跳过收尾自动合入当前分支 ${baseBranch}`)
        continue
      }
      await mergeChildToBase(autoMergePorts, mergeTracker, {
        leaderTaskId: taskId,
        childId: cid,
        seq: idx,
        expectedLeader: expected,
        expectedChild: deliveredExpected,
        trigger: 'loop_end',
        isActive: active
      })
      if (!active()) return abandoned()
    }
    // 若此前有子单因主工作区脏降级进集成分支，收尾时再检测一次：若主工作区已干净则自动合回
    if (mergeTracker.pendingBranches.has(`agentdeck/task-${taskId}`)) {
      await retryPendingIntegrationBranchToBase(autoMergePorts, mergeTracker, {
        leaderTaskId: taskId,
        expectedLeader: expected,
        isActive: active
      })
      if (!active()) return abandoned()
    }
    const replayedFiles = [...reportedChildren.values()]
      .reduce((total, child) => total + (child.worktree?.replay?.files ?? 0), 0)
    integrationRecord = buildAutoMergeIntegrationInfo(mergeTracker, { skippedFailCount, skippedFailedCount, replayedFiles })
    const fallbackIntegBranch = `agentdeck/task-${taskId}`
    if (mergeTracker.advancedChildIds.size > 0 && mergeTracker.runBaseSha) {
      const sum = await branchDiffSummary(task.workdir, mergeTracker.runBaseSha, mergeTracker.deliverySha || baseBranch)
      if (!active()) return abandoned()
      gitDiff = sum.diff
      gitStat = sum.stat
      gitSnapshot = sum.snapshot
    } else if (mergeTracker.pendingBranches.has(fallbackIntegBranch) && (await branchExists(task.workdir, fallbackIntegBranch))) {
      const sum = await branchDiffSummary(task.workdir, baseBranch, fallbackIntegBranch)
      if (!active()) return abandoned()
      gitDiff = sum.diff
      gitStat = sum.stat
      gitSnapshot = sum.snapshot
    } else {
      const dirty = await snapshotGitAfter(task.workdir)
      if (!active()) return abandoned()
      if (dirty.diff.trim() || dirty.stat.trim()) {
        gitDiff = dirty.diff || ''
        gitStat = dirty.stat || ''
        gitSnapshot = dirty.snapshot
      }
      if (!integrationRecord) {
        const existingPending = (task.integration?.pendingBranches ?? []).filter(Boolean)
        const existingFallbackMode = task.integration?.mode === 'fallback_dirty'
          || task.integration?.mode === 'fallback_conflict'
          || task.integration?.mode === 'failed'
        if (existingPending.length > 0 && existingFallbackMode && task.integration) {
          // 保留既有未处置的降级待合入列表，避免本轮无改动覆盖丢失其他待处理分支
          integrationRecord = { ...task.integration }
        } else {
          const isInteg = isIntegrationBranch(baseBranch)
          const preservedTarget = isInteg && task.integration?.targetBranch && !isIntegrationBranch(task.integration.targetBranch)
            ? task.integration.targetBranch
            : baseBranch
          integrationRecord = {
            branch: baseBranch,
            targetBranch: preservedTarget,
            mode: isInteg ? 'integration_branch' : 'merged_to_base',
            ...(runId ? { runId } : {}),
            note: skippedFailCount || skippedFailedCount ? `无合格子任务改动需合入 ${baseBranch}${skippedFailCount ? `（${skippedFailCount} 个 fail 废弃单未合入）` : ''}${skippedFailedCount ? `（${skippedFailedCount} 个失败子单未合入）` : ''}` : '子任务无独立分支改动；领队若自己改了文件，改动保留在主目录工作区（未提交）'
          }
        }
      }
    }
    // 上一轮仍未处置的来源与本轮退回、失败的单一并留在记录里
    if (integrationRecord && heldBranches.length) integrationRecord = { ...integrationRecord, heldBranches }
    integrationRecord = carryPendingIntegration(store.get(taskId)?.integration, integrationRecord, mergeTracker)
  } else if (hasRepo && task.workdir && baseBranch && allChildren.length) {
    const childIdentity = (child: Task): TaskExpectation => {
      const owner = effectiveDelegateOwner(child)
      return {
        status: child.status, runId: child.runId, executionOwner: child.executionOwner,
        attempt: child.attempt, startedAt: child.startedAt, phaseIndex: child.phaseIndex,
        workdir: child.workdir, workVersion: child.workVersion,
        ...(runId && owner ? { delegateOwnerRunId: runId } : {})
      }
    }
    const candidates = [...reportedChildren.values()].filter((child) => {
      if (!child.workdir) return false
      if (state.observeOnlyChildIds.has(child.id)) return false
      const owner = effectiveDelegateOwner(child)
      if (runId && owner && owner !== runId) return false
      return true
    })
    const terminal = candidates.length > 0 && candidates.every((child) => ['done', 'failed', 'cancelled'].includes(child.status))
    const latestLeader = store.get(taskId)
    const leaderWorkVersion = latestLeader && sameWorktreePath(latestLeader.workdir, task.workdir) ? latestLeader.workVersion : task.workVersion
    const operation = terminal ? store.claimGitOperation([
      { id: taskId, expected: { ...expected, workdir: task.workdir, workVersion: leaderWorkVersion } },
      ...candidates.map((child) => ({ id: child.id, expected: childIdentity(child) }))
    ]) : undefined
    if (!candidates.length) {
      // 全为 observe 模式收编或归属已转移的子单：跳过集成分支聚合
    } else if (!operation) {
      note('Git integration deferred: an execution changed or another Git operation owns the workspace')
    } else {
      try {
        integrationBranch = `agentdeck/task-${taskId}`
        // 续链二次集成：领队 workdir 已是检出集成分支的托管 worktree（上一轮集成切过基线）。
        // 临时 worktree 再检出同一分支会被 git 拒绝——此轮 merge 就地做（mergeIntoManagedWorktree
        // 只接受 .agentdeck-worktrees 托管目录，用户工作副本绝不就地改）；证据 diff 改用本轮
        // 集成起点 sha（此时 base 分支即集成分支自身，base...integration 会得到空证据）。
        // 就地 merge 前置（续链互殴修复）：领队留在托管 worktree 的未提交交付先 commitAll
        // 落盘——否则干净校验直接拒掉整轮集成、任务带着空 note 静默 done。roundBaseSha 取
        // commitAll 之后的 HEAD：领队交付已成集成分支的净新增提交（finalizer headSha 观测
        // 链自洽），本轮 diff 证据以它为基线，不与队员改动混算。
        const leaderOnIntegration = baseBranch === integrationBranch
        let leaderDeliveryNote = ''
        let roundBaseSha = ''
        if (leaderOnIntegration) {
          const headBeforeDelivery = await branchHead(task.workdir, integrationBranch)
          if (!active()) return abandoned()
          const delivery = await commitAllDetailed(task.workdir, task.id, task.worktree)
          if (delivery.failed) throw new Error(`集成工作树落盘失败，已保留现场。${delivery.reason}`)
          const delivered = delivery.committed
          if (!active()) return abandoned()
          roundBaseSha = await branchHead(task.workdir, integrationBranch)
          if (!active()) return abandoned()
          if (delivered && roundBaseSha && roundBaseSha !== headBeforeDelivery) {
            leaderDeliveryNote = '；领队集成 worktree 的未提交交付已先行落盘（计入本轮净新增）'
            note('领队集成 worktree 的未提交交付已先行落盘，本轮集成继续')
          }
        }
        let allOk = true
        const problems: string[] = []
        let idx = 0
        let mergedCount = 0
        let skippedFailCount = 0
        for (const cid of allChildren) {
          idx++
          // P-2 R6-5：observe 模式收编的跨跨度交付绝不进入集成分支聚合候选
          if (state.observeOnlyChildIds.has(cid)) continue
          const c = reportedChildren.get(cid)
          if (!c || !c.workdir) continue
          const childOwner = effectiveDelegateOwner(c)
          if (runId && childOwner && childOwner !== runId) continue
          // cancelled 收编单只留终局回执：用户取消的半成品不进集成分支、现场不清理
          //（恢复「cancelled 现场保持原样交人工」契约——不 merge、不 commitAll、不回收，
          // 半成品改动以未提交状态留在其 worktree，交由保留判定与人工处理）。
          if (c.status === 'cancelled') continue
          // 审核 fail 且未翻盘的废弃单不并入集成分支（工作分支保留待查）：领队已裁决该单
          // 不合格且未走追问返工翻盘（追问收编时会清掉旧 fail 等新鲜审核），强行合并会让
          // 废弃改动顶掉替代实现——按 fail 语义跳过，现场与分支都留给人工排查或后续重派
          const priorVerdict = reviewVerdicts.get(cid)
          if (priorVerdict?.verdict === 'fail') {
            skippedFailCount++
            note(`单 #${idx} 审核为 fail（废弃单）不并入集成分支：工作分支 ${c.worktree?.branch || '（无元数据）'} 保留待查`)
            continue
          }
          // Every child write is bound to the exact child record this pass read:
          // a child that was re-run cannot receive a stale worktree conclusion.
          const capturedChild: TaskExpectation = { ...childIdentity(c), gitOperationToken: operation.token }
          // 该子任务需要合入的分支：自己的工作分支（有改动时）+ 它作为子领队的集成分支（二层委派递归交付）
          const ownBranch = delegateChildBranch(c, taskId, idx)
          const subIntegration = await branchExists(task.workdir, `agentdeck/task-${cid}`) ? `agentdeck/task-${cid}` : ''
          if (!active()) return abandoned()
          // 归池前移接驳（终态已提前归池的子单，集成只剩分支级动作）：
          // ① 树在池（worktreeInPool 以池登记为准，store 的 cleanupStatus 可能带崩溃窗滞后）
          //    ——跳过回收（活跃池条目 reclaim 必被拒）；
          // ② 树已在终态提前回收（目录不在 + store 登记 removed——容量满时归池失败已回落
          //    常规移除）——跳过回收；
          // 两种形态下归池只 detach 不删分支，该合的分支照合，合并成功后照旧删除自己的工作分支。
          const earlyPooled = !!c.workdir && worktreeInPool(task.workdir, c.workdir)
          const terminalReclaimed = !!c.workdir && !fs.existsSync(c.workdir) && c.worktree?.cleanupStatus === 'removed'
          if (!ownBranch && !subIntegration) {
            // 没有任何可集成改动，worktree 里没有值得保留的东西：直接回收（优先归池复用）
            if (!childOwnsWorktree(c)) continue
            if (earlyPooled || terminalReclaimed) continue
            const reclaimed = await reclaimWorktree(c.workdir, {
              repool: true,
              expectedOwnerTaskId: c.id,
              beforeReclaim: runner.releaseWorktreeSessions ? (workdir) => runner.releaseWorktreeSessions(workdir) : undefined,
              ...(c.worktree?.generationId ? { expectedGenerationId: c.worktree.generationId } : {})
            })
            if (!active()) return abandoned()
            // 树已提前归池并被后续派单复用（所有权转移到新子单）：改动都在分支上，回收
            // 已无对象，按已处置放行，不拖垮集成（store 登记不动，新 owner 的记录指向该树）
            if (!reclaimed.ok && reclaimed.status === 'retained' && (reclaimed.reason ?? '').includes('ownership changed')) {
              note(`单 #${idx} 的 worktree 已提前归池并被后续派单复用（所有权转移），集成跳过回收`)
              continue
            }
            if (c.worktree) store.updateIf(cid, capturedChild, {
              worktree: {
                ...c.worktree,
                cleanupStatus: reclaimed.status,
                ...(reclaimed.reason ? { cleanupReason: reclaimed.reason } : {}),
                ...(reclaimed.ok ? { cleanedAt: Date.now() } : {})
              }
            })
            if (!reclaimed.ok) {
              allOk = false
              problems.push(`worktree cleanup: ${reclaimed.reason ?? reclaimed.status}`)
            }
            continue
          }
          // 集成期兜底落盘（终态已 commitAll，此处通常零改动短路）：失败绝不静默合并——
          // 分支上没有的改动合了也是空，硬合会让「丢成果」伪装成「集成成功」。具名问题
          // + 现场保留（retained），本单不合并，后续集成停止（与冲突路径同规）。
          // 树仍归属本单才兜底（worktreeOwnerTaskId 以磁盘 sidecar 为准）：归池前移后
          // 本单的 workdir 可能已指向被后续派单复用的树——那棵树里的「未提交改动」是
          // 新子单的现场，绝不能由本单的落盘提交掉（cancelled 现场保留契约由此被打破）。
          let deliveryLost = false
          const treeStillOurs = !earlyPooled && !terminalReclaimed
            && !!c.workdir && (await worktreeOwnerTaskId(c.workdir)) === c.id
          if (ownBranch && treeStillOurs) {
            const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
            if (!active()) return abandoned()
            if (landed.failed) {
              deliveryLost = true
              allOk = false
              problems.push(`单 #${idx} 的 worktree 改动落盘失败：${landed.reason}（改动未提交，不进集成分支；现场保留）`)
              if (c.worktree) store.updateIf(cid, capturedChild, {
                worktree: { ...c.worktree, cleanupStatus: 'retained', cleanupReason: `集成期落盘失败：${landed.reason}` }
              })
              note(`⚠ 单 #${idx} 集成期落盘失败：${landed.reason}；本单不合并，现场保留`)
            }
          }
          if (!active()) return abandoned()
          let childOk = !deliveryLost
          let childAdvanced = false
          for (const b of deliveryLost ? [] : [ownBranch, subIntegration].filter(Boolean)) {
            const existingIntegrationHead = await branchHead(task.workdir, integrationBranch)
            if (!active()) return abandoned()
            const compareRef = existingIntegrationHead ?? (c.worktree?.baseSha || baseBranch)
            if (compareRef && (await isBranchAncestor(task.workdir, b!, compareRef))) {
              continue
            }
            if (!active()) return abandoned()
            // M3：merge 对 Already-up-to-date 的分支返回成功但不产生新提交——
            // 只有集成分支 HEAD 真实前进才计入 mergedCount，否则空 diff 会清掉既有证据
            const headBefore = await branchHead(task.workdir, integrationBranch)
            if (!active()) return abandoned()
            // P-2 正向恢复屏障：集成分支聚合与 detached 重试前写入 integration_started 屏障
            // （旁路非受保护通道，写失败打内存污点且绝不拒合入）
            try { ctx.recordIntegrationBarrier?.(c, c.runId) } catch {}
            let r = leaderOnIntegration
              ? await mergeIntoManagedWorktree(task.workdir, b!, taskId)
              : await mergeBranchInto(task.workdir, integrationBranch, b!)
            if (!active()) return abandoned()
            // 续链退路：就地合并被拒且非冲突（commitAll 后仍不干净、状态不可判等）→
            // 退回临时 worktree 通道——同分支双检出（--detach）合并后 update-ref 回指，
            // 托管副本按幻影暂存守卫对齐。冲突不走此路（abort 后留待人工/下轮改派）。
            if (!r.ok && !r.conflict && leaderOnIntegration) {
              note(`就地合并 ${b} 被拒（${r.message.slice(0, 120)}），退回临时 worktree 通道重试`)
              const viaDetach = await mergeIntoManagedWorktreeDetached(task.workdir, b!, taskId)
              if (!active()) return abandoned()
              r = viaDetach.ok ? viaDetach : { ...viaDetach, message: `${r.message}；临时 worktree 通道仍失败：${viaDetach.message}` }
            }
            // 临时 merge worktree 的 finally 清理失败不再静默：目录名+原因记上时间线
            if (r.cleanupWarning) note(`合并临时 worktree 清理失败（保留现场，待下轮清扫兜底）：${r.cleanupWarning}`)
            if (!r.ok) {
              childOk = false
              allOk = false
              problems.push(r.message)
              if (c.worktree) store.updateIf(cid, capturedChild, {
                worktree: { ...c.worktree, cleanupStatus: 'retained', cleanupReason: r.message }
              })
              if (r.conflict) break
            } else {
              const headAfter = await branchHead(task.workdir, integrationBranch)
              if (headAfter && headAfter !== headBefore) childAdvanced = true
            }
          }
          if (childAdvanced) mergedCount++
          // 收尾回收：全部合入集成分支后 worktree 即无保留价值（改动都在集成分支上），
          // 顺带删掉已合并的工作分支（优先归池，供下一次派单换基线秒级复用）；
          // 有失败/冲突则保留现场便于排查，留待任务删除时回收。
          // 终态已提前归池/提前回收的子单跳过树回收（earlyPooled/terminalReclaimed，
          // 见上方接驳注释），只剩分支删除；树被后续派单复用的（ownership changed）
          // 同样只跳过树侧动作，分支删除照旧（该分支已无人检出、改动已合并）。
          let treeTransferred = false
          if (childOk && childOwnsWorktree(c)) {
            if (!earlyPooled && !terminalReclaimed) {
              const reclaimed = await reclaimWorktree(c.workdir, {
                repool: true,
                expectedOwnerTaskId: c.id,
                beforeReclaim: runner.releaseWorktreeSessions ? (workdir) => runner.releaseWorktreeSessions(workdir) : undefined,
                ...(c.worktree?.generationId ? { expectedGenerationId: c.worktree.generationId } : {})
              })
              if (!active()) return abandoned()
              treeTransferred = !reclaimed.ok && reclaimed.status === 'retained' && (reclaimed.reason ?? '').includes('ownership changed')
              if (treeTransferred) {
                note(`单 #${idx} 的 worktree 已提前归池并被后续派单复用（所有权转移），集成跳过回收`)
              } else {
                if (c.worktree) store.updateIf(cid, capturedChild, {
                  worktree: {
                    ...c.worktree,
                    cleanupStatus: reclaimed.status,
                    ...(reclaimed.reason ? { cleanupReason: reclaimed.reason } : {}),
                    ...(reclaimed.ok ? { cleanedAt: Date.now() } : {})
                  }
                })
                // 部分成功（目录已回收、分支/注册残留）同样浮出：residue 清单进问题汇总
                //（回合末记上时间线），不再静默 retained——残留分支会在重派时撞 already exists
                if (!reclaimed.ok && (reclaimed.status === 'failed' || reclaimed.residue?.length)) {
                  childOk = false
                  allOk = false
                  problems.push(`worktree cleanup: ${reclaimed.reason ?? 'failed'}${reclaimed.residue?.length ? `（残留：${reclaimed.residue.join('、')}）` : ''}`)
                }
              }
            }
            if (childOk && ownBranch && !(await deleteBranch(task.workdir, ownBranch))) {
              if (!active()) return abandoned()
              childOk = false
              allOk = false
              problems.push(`branch cleanup: ${ownBranch}`)
              // 树侧标记只对仍归属本单的树做：池中/已回收/已转移的树，元数据是池或新 owner 的
              if (!earlyPooled && !terminalReclaimed && !treeTransferred) {
                if (c.worktree) store.updateIf(cid, capturedChild, {
                  worktree: { ...c.worktree, cleanupStatus: 'retained', cleanupReason: `branch ${ownBranch} could not be deleted` }
                })
                await markWorktreeCleanup(c.workdir, 'retained', `branch ${ownBranch} could not be deleted`)
              }
            }
            if (!active()) return abandoned()
          }
          if (!allOk) break
        }
        if (allOk && mergedCount > 0) {
          const sum = await branchDiffSummary(task.workdir, leaderOnIntegration && roundBaseSha ? roundBaseSha : baseBranch, integrationBranch)
          if (!active()) return abandoned()
          gitDiff = sum.diff
          gitStat = sum.stat
          gitSnapshot = sum.snapshot
          // B4 取舍标注：领队未提交基线经回放提交进了集成分支，领队原工作区仍持同一份
          // 未提交改动（跨线合并是人/后续流程的事）——集成证据与 UI 说明必须亮明这一点
          const replayedFiles = [...reportedChildren.values()]
            .reduce((total, child) => total + (child.worktree?.replay?.files ?? 0), 0)
          integrationNote = `改动已合入集成分支 ${integrationBranch}（基线 ${baseBranch}，${mergedCount} 个子任务${skippedFailCount ? `；${skippedFailCount} 个 fail 废弃单未合入（工作分支保留待查）` : ''}${replayedFiles ? `；含领队回放基线 ${replayedFiles} 文件` : ''}${leaderDeliveryNote}），确认后可应用到工作区，由用户自行提交`
          note(`集成完成 → ${integrationBranch}${replayedFiles ? `（含领队回放基线 ${replayedFiles} 文件）` : ''}`)
          // ---- 续链换基线：领队工作目录切到集成分支的托管 worktree ----
          // 只在首次集成成功（本轮基线还不是集成分支）时切换；用户当前分支/仓库根副本绝不改——
          // 只新建 .agentdeck-worktrees 下的 worktree 并把 task.workdir 指过去（owner metadata
          // 登记 + 删任务连带回收 + 启动清扫走既有渠道）。此后 followUp/续聊/二次派单自然以
          // 集成结果为基线（子单 base=集成分支）。早退/无改动/失败路径不切换。
          if (!leaderOnIntegration) {
            // M2 快照口径（切换前收编）：workdir 切走后，领队留在原目录的未提交改动不再属于
            // 任何快照——切换前先摘录进本轮证据，不从 gitDiff/gitStat 静默消失。
            const prior = await snapshotGitAfter(task.workdir)
            if (!active()) return abandoned()
            if (prior.diff.trim() || prior.stat.trim()) {
              const label = `\n\n--- 领队原目录未提交改动（切换前收编自 ${task.workdir}） ---\n`
              gitDiff = (gitDiff + label + prior.diff).slice(0, 200_000)
              gitStat = `${gitStat}\n${prior.stat}`.slice(0, 10_000)
              note(`领队原目录的未提交改动已收编进本轮证据（切换后原目录不再属于快照口径）`)
            }
            const deferredLarge = await isLargeRepo(task.workdir)
            if (!active()) return abandoned()
            if (deferredLarge) note(`大仓按需延迟检出：集成结果已保存在分支 ${integrationBranch}，后续追问时将自动按需检出（并优先复用工作树池）`)
            const terminalExpected: TaskExpectation = (expected.runId !== undefined || 'executionOwner' in expected)
              ? {
                  ...(expected.runId !== undefined ? { runId: expected.runId } : {}),
                  ...('executionOwner' in expected ? { executionOwner: expected.executionOwner } : {})
                }
              : expected
            const emitIntegrationMonitorEvent = (event: Omit<TaskEvent, 'seq'>, meta?: WorktreeBuildMonitorEventMeta) => {
              if (!ctx.emitHostMonitorEvent) return
              const isTerminalOrCleanup = meta?.phase === 'ended' || meta?.stage === 'cleanup-verification'
              ctx.emitHostMonitorEvent(taskId, event, isTerminalOrCleanup ? terminalExpected : expected)
            }
            const wt = deferredLarge ? null : await createWorktreeAtBranch(task.workdir, `task-${taskId}-integrated`, integrationBranch, taskId, {
              ...(ctx.monitorManager || ctx.emitHostMonitorEvent
                ? {
                    monitor: {
                      manager: ctx.monitorManager,
                      identity: { taskId, ...(runId ? { runId } : {}) },
                      targetId: `task-${taskId}-integrated`,
                      targetLabel: `集成工作树 ${integrationBranch}`,
                      isCallerActive: active,
                      ...(ctx.emitHostMonitorEvent ? { onMonitorEvent: emitIntegrationMonitorEvent } : {})
                    }
                  }
                : {})
            })
            if (!deferredLarge && !wt) {
              note(`⚠ 续链基线切换失败：集成分支 ${integrationBranch} 已可用，但领队工作目录保持原位`)
            } else {
              // M1 拆两步：目录建好后只在此挂起，落盘挪到 git operation 释放后的第一条语句
              // （下方）——operation 持有期内 store 禁止 workVersion 变化，而改 workdir 必然
              // 触发自动 bump，落盘只能放在释放之后；从释放到落盘之间零 await、零 active()
              // 早退，窗口同样消除。若落盘仍失败（任务已被替换/取消），回滚目录、分支保留。
              pendingFollow = wt
            }
          }
        } else if (allOk) {
          // 没有任何子任务产生可合并改动（可能都改在了主目录或无改动）。
          // M3：工作副本也干净时整段省略证据键——否则一个 clean workspace 快照会顶掉
          // 既有集成快照，finalizer 随即把上一轮的 gitDiff/gitStat 当无证据清空。
          const dirty = await snapshotGitAfter(task.workdir)
          if (!active()) return abandoned()
          if (dirty.diff.trim() || dirty.stat.trim()) {
            gitDiff = dirty.diff || ''
            gitStat = dirty.stat || ''
            gitSnapshot = dirty.snapshot
          }
          integrationNote = skippedFailCount > 0
            ? `${skippedFailCount} 个子任务审核退回（fail）均未合入集成分支（工作分支保留待查）；领队若自己改了文件，改动保留在主目录工作区（未提交）`
            : '子任务无独立分支改动；领队若自己改了文件，改动保留在主目录工作区（未提交）'
        } else {
          // 绝不静默 done：失败原因既进时间线事件，也写进常驻集成说明（note 曾留空，
          // 任务看着正常完成、集成结果却整个丢失——跨轮重试也无从判断）。
          integrationNote = `集成失败：${problems.join('; ')}（现场已保留，排查后可追问重试集成）`
          note(`集成停止：${problems.join('; ')}`)
        }
      } finally {
        store.releaseGitOperation(operation)
      }
      // M1 拆两步（续）：operation 一释放立刻落盘续链 worktree 的归属——从上面的 finally
      // 到这里零 await、零 active() 早退，窗口消除。落盘成功后任何早退留下的都是已登记的
      // 续链 worktree（清扫按 owner.integration.branch 保留）；落盘失败（任务已被替换/
      // 取消）则回滚刚建的目录：集成分支保留（结果都在分支上），绝不留孤儿 worktree。
      if (pendingFollow) {
        const persisted = store.updateIf(taskId, expected, {
          integration: { branch: integrationBranch, note: integrationNote, ...(baseBranch && baseBranch !== integrationBranch ? { targetBranch: baseBranch } : {}), mode: 'integration_branch', ...(runId ? { runId } : {}) },
          workdir: pendingFollow.path,
          worktree: pendingFollow.metadata
        })
        if (persisted) {
          pushTask(taskId)
          note(`续链基线已切换：领队工作区 → 集成 worktree（检出 ${integrationBranch}），后续追问/续聊/派单以集成结果为基线`)
        } else {
          let cleanupFailure = ''
          let reclaimed: Awaited<ReturnType<typeof reclaimWorktree>> | undefined
          try {
            reclaimed = await reclaimWorktree(pendingFollow.path, {
              expectedOwnerTaskId: taskId,
              expectedGenerationId: pendingFollow.metadata.generationId
            })
            if (!reclaimed.ok) cleanupFailure = `回收结果 ${reclaimed.status}：${reclaimed.reason ?? '未知原因'}`
          } catch (error) {
            cleanupFailure = `回收异常：${error instanceof Error ? error.message : String(error)}`
          }
          const ownership = cleanupFailure && /owner|generation|pointer|not owned|mismatch/i.test(cleanupFailure) ? 'foreign' as const : 'owned' as const
          const residue = reclaimed?.residue?.length ? reclaimed.residue : (cleanupFailure ? [`目录 ${pendingFollow.path}`] : [])
          const terminalExpected: TaskExpectation = (expected.runId !== undefined || 'executionOwner' in expected)
            ? {
                ...(expected.runId !== undefined ? { runId: expected.runId } : {}),
                ...('executionOwner' in expected ? { executionOwner: expected.executionOwner } : {})
              }
            : expected
          emitWorktreeCleanupVerificationEvent({
            manager: ctx.monitorManager,
            onMonitorEvent: ctx.emitHostMonitorEvent
              ? (event) => ctx.emitHostMonitorEvent!(taskId, event, terminalExpected)
              : undefined,
            sourceMonitorId: pendingFollow.monitorId,
            targetId: path.basename(pendingFollow.path),
            targetLabel: `集成工作树 ${integrationBranch}`,
            runId,
            cause: 'persist-failed',
            report: {
              cleaned: !cleanupFailure,
              ownership,
              residue,
              summary: !cleanupFailure
                ? `续链基线切换未落盘，已核验本人归属并回收集成工作树（集成分支 ${integrationBranch} 保留），无残留`
                : `续链基线切换未落盘，集成工作树回收存在残留（${cleanupFailure}），集成分支保留`
            }
          })
          note('⚠ 续链基线切换未落盘（任务归属已变化），集成结果保留在集成分支上')
        }
        pendingFollow = null
      }
    }
  }

  if (!active()) return abandoned()
  // Read the current record for the phase fields and commit conditionally on
  // this Run: a replaced Run keeps whatever the replacement wrote.
  const current = store.get(taskId)
  const resolvedIntegration: IntegrationInfo | undefined = integrationRecord ?? (integrationBranch ? {
    branch: integrationBranch,
    note: integrationNote,
    ...(baseBranch && baseBranch !== integrationBranch ? { targetBranch: baseBranch } : {}),
    mode: integrationNote.startsWith('集成失败') ? 'failed' : 'integration_branch',
    ...(runId ? { runId } : {})
  } : undefined)
  const patch: Partial<Task> = {
    ...(resolvedIntegration ? { integration: resolvedIntegration } : {}),
    // M3：本轮没有产生新证据时不带这些键——store.update 走 Object.assign，连 undefined
    // 也会覆盖；显式省略才能保住上一轮的 gitDiff/gitStat/gitSnapshot（如二轮无净新增）。
    ...(gitDiff ? { gitDiff } : {}),
    ...(gitStat ? { gitStat } : {}),
    ...(gitSnapshot ? { gitSnapshot: { ...gitSnapshot, runId, phaseIndex: current?.phaseIndex, startedAt: current?.startedAt } } : {}),
    ...(ctx.manageRoundsExternally ? {} : { roundsUsed: state.rounds })
  }
  if (Object.keys(patch).length > 0) {
    const updated = store.updateIf(taskId, expected, patch)
    if (updated) pushTask(taskId)
  }

  const rawFinal = finalResponse || scanTexts[0] || scanTexts[1] || ''
  return { rounds: state.rounds, children: [...allChildren], finalText: formatFinal(rawFinal), scanTexts }
}

/**
 * 创建单 Run 级有状态委派会话（Batch 3 拆分）：
 * 将原 runDelegationLoop 内部的跨轮状态（reportedChildren / deliveredReportSeq / reviewVerdicts /
 * pendingChildren / Git 集成收尾态）显式持有于 DelegationSession，供外层 TurnCoordinator
 * 在「调查 → 咨询 → 脑内会议 → 派单」闭环中多次重入并在真正退出时执行唯一一次 Git 集成收尾。
 */
export async function createDelegationSession(
  taskId: string,
  session: BackendSession,
  expected: TaskExpectation,
  ctx: DelegationContext
): Promise<DelegationSession | null> {
  const { store, runner, pushTask, pushEvent } = ctx
  const runId = expected.runId
  const active = () => store.matches(taskId, expected)
  const abandonedOutcome = (): DelegationOutcome => ({ rounds: 0, children: [], finalText: '', scanTexts: [] })
  if (!active()) return null
  const task = store.get(taskId)
  if (!task) return null
  const team = ctx.getTeam()
  // 共享目录/子单树归属按别名折叠判定（与 git.ts 路径键同源）：共享工作区与自有树
  // 的等值判断大小写敏感时，别名写法的 child.workdir 会被误判「独占树」或漏判共享，
  // 回收归属随之出错（共享目录误回收/自有树漏回收）
  const sharesLeaderWorkspace = (child: Task) => {
    const agent = team.find((candidate) => candidate.id === child.agentId)
    return (agent?.sharedWorkspace === true || child.borrow?.mode === 'readonly') && !!task.workdir && !!child.workdir
      && sameWorktreePath(child.workdir, task.workdir)
  }
  const childOwnsWorktree = (child: Task) => !!child.worktree && !!child.workdir
    && !sharesLeaderWorkspace(child)
    && child.worktree.ownerTaskId === child.id
    && sameWorktreePath(child.worktree.path, child.workdir)
  const me = team.find((a) => a.id === task.agentId)
  const subs = (me?.subordinates ?? [])
    .map((id) => team.find((a) => a.id === id))
    .filter((a): a is AgentLike => !!a && isSubordinateActiveForLeader(me, a, deriveWorkspaceKeySync(task.workdir, task.worktree?.repoDir)))
  const extraSubs = ctx.getExtraSubordinates?.(task, me, subs) ?? []
  if (extraSubs.length) subs.push(...extraSubs)

  const note = (text: string) => {
    if (!active()) return
    const e = { ts: Date.now(), kind: 'status' as const, text }
    // A refused conditional append means this loop no longer owns the Run:
    // only an accepted event may reach host-side consumers.
    const full = store.appendEvent(taskId, e, expected)
    if (full) pushEvent(taskId, full)
  }
  // 回灌异常兜底留痕：绝不让次生磁盘读写/评论 EIO 覆盖原始结构化退场原因（如 background-wait-capped/degraded）
  const safeNote = (text: string) => {
    try { note(text) } catch (err) { console.error('[Delegate] fallback note failed', err) }
  }
  const safeAddIssueComment = (issueId: string, body: string) => {
    try { return ctx.addIssueComment?.(issueId, body) ?? null }
    catch (err) { console.error('[Delegate] fallback addIssueComment failed', err); return null }
  }
  /** 验身（可能经 store.matches() 触发磁盘重读）：若已有结构化退场原因且验身遭遇瞬态读 EIO，绝不得用读异常覆盖原 endReason；正常换代返回 false 照旧让位 */
  const checkActive = (preserveError?: unknown): boolean => {
    try {
      return active()
    } catch (err) {
      if (preserveError && readTurnEndReason(preserveError)) {
        console.error('[Delegate] active check read failed while preserving structured endReason', err)
        throw preserveError
      }
      throw err
    }
  }
  const feedbackNote = (channel: FeedbackBoundaryChannel, text: string, feedbackId?: string) => {
    if (!active()) return
    const e = {
      ts: Date.now(),
      kind: 'status' as const,
      type: FEEDBACK_BOUNDARY_EVENT_TYPE,
      text,
      data: { ...(feedbackId ? { feedbackId } : {}), channel, boundary: 'turn-start' as const }
    }
    const full = store.appendEvent(taskId, e, expected)
    if (full) pushEvent(taskId, full)
  }

  const hasRepo = subs.length && task.workdir ? await isGitRepo(task.workdir) : false
  if (!active()) return null
  const baseBranch = hasRepo && task.workdir ? await currentBranch(task.workdir) : ''
  if (!active()) return null
  const autoMergeToBase = ctx.opts().autoMergeToBase === true
  const mergeTracker = autoMergeToBase
    ? (ctx.mergeTracker ?? new RunBaseMergeTracker(taskId, runId ?? ''))
    : undefined
  if (mergeTracker && hasRepo && task.workdir && baseBranch) {
    if (!mergeTracker.baseBranch) mergeTracker.baseBranch = baseBranch
    if (!mergeTracker.runBaseSha) {
      const initialSha = await branchHead(task.workdir, baseBranch)
      if (!active()) return null
      if (initialSha) mergeTracker.runBaseSha = initialSha
    }
  }

  const isMcp = ctx.transport === 'mcp'
  const { inherited, depth } = ancestorBudget(store, taskId)
  const maxDepth = ctx.opts().maxDepth ?? MAX_DEPTH
  const maxRounds = ctx.opts().maxRounds ?? MAX_ROUNDS
  const maxTotalRounds = ctx.opts().maxTotalRounds ?? MAX_TOTAL_ROUNDS
  const budget = Math.min(maxRounds, maxTotalRounds - inherited)

  const state: DelegationLoopState = {
    taskId,
    runId,
    depth,
    maxDepth,
    budget,
    hasRepo,
    baseBranch,
    rounds: 0,
    deliveredReportSeq: 0,
    rejectedFeedbacks: 0,
    bailed: false,
    budgetTailCollected: false,
    finalized: false,
    abandoned: false,
    allChildren: [],
    reportedChildren: new Map<string, Task>(),
    deliveredChildExpectations: new Map<string, TaskExpectation>(),
    reviewVerdicts: new Map<string, { verdict: 'pass' | 'fail'; note?: string }>(),
    pendingChildren: new Map<string, DelegateCall>(),
    observeOnlyChildIds: new Set<string>()
  }

  const persistChildCopy = async (
    childId: string,
    markdown: string,
    turnSuffix: string
  ): Promise<{ copyAbs: string; copyRel: string; copyLocation?: 'repo' | 'userdata' } | null> => {
    if (ctx.persistReportCopy) {
      const persisted = await ctx.persistReportCopy({
        sourceTaskId: childId,
        workdir: task.workdir,
        markdown,
        turnSuffix
      })
      if (!persisted) return null
      return {
        copyAbs: persisted.copyAbsPath,
        copyRel: persisted.copyLocation === 'repo' ? persisted.copyPath : '',
        copyLocation: persisted.copyLocation
      }
    }
    if (!task.workdir || !hasRepo) return null
    const written = await writeReportCopy(task.workdir, childId, markdown, turnSuffix)
    if (!written) return null
    return {
      copyAbs: written,
      copyRel: reportCopyRelPath(task.workdir, written),
      copyLocation: 'repo'
    }
  }
  const sendBudgetedDelegateFeedback = async (params: {
    channel: FeedbackBoundaryChannel
    boundaryText: string
    specs: readonly DelegateRenderSpec[]
    anchor: string | (() => string)
    revalidateBeforeSend?: () => boolean
    assemble: (bodyText: string, batchIndex: number, batchCount: number, anchorText: string, familyNotesDelta: string) => string
  }): Promise<BackendTurnResult> => {
    const feedbackId = newFeedbackId()
    const familyDeltaSnap = ctx.peekFamilyNotesDelta?.() ?? null
    const resolveAnchor = () => (typeof params.anchor === 'function' ? params.anchor() : params.anchor)
    const toBudgetItem = (spec: DelegateRenderSpec): FeedbackBudgetItemInput => ({
      reportId: `dlg_${spec.seq}`,
      kind: 'delegate',
      seq: spec.seq,
      worker: spec.workerLabel,
      title: spec.title,
      status: spec.status,
      rawText: spec.overrideBody !== undefined ? '' : (spec.bodyInput.status === 'done' ? (spec.bodyInput.result ?? '') : ''),
      ...(spec.overrideBody === undefined && spec.bodyInput.summary ? { summaryText: spec.bodyInput.summary } : {}),
      inlineMaxCp: REPORT_INLINE_MAX,
      allowPreview: false,
      renderEntry: ({ mode }) => {
        if (spec.overrideBody !== undefined) {
          return childReportEntry(spec.workerLabel, spec.status, spec.seq, spec.overrideBody)
        }
        const body = buildChildReportBody(
          mode === 'omitted' && spec.bodyInput.status === 'done'
            ? { ...spec.bodyInput, omitOriginalBody: true }
            : spec.bodyInput
        )
        return childReportEntry(spec.workerLabel, spec.status, spec.seq, body, spec.followMeta)
      }
    })
    params.revalidateBeforeSend?.()
    const batches = planFeedbackBatches({
      items: params.specs.map(toBudgetItem),
      anchor: resolveAnchor(),
      familyNotesDelta: familyDeltaSnap?.deltaText ?? '',
      assemblePrompt: ({ bodyText, batchIndex, batchCount, familyNotesDelta, anchor }) =>
        params.assemble(bodyText, batchIndex, batchCount, anchor, familyNotesDelta)
    })
    let lastTurn: BackendTurnResult = { ok: false, response: '', error: '回灌回合失败' }
    const delegationTexts: string[] = []
    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i]
      const line = batches.length > 1 ? `${params.boundaryText}（第 ${i + 1}/${batches.length} 批）` : params.boundaryText
      feedbackNote(params.channel, line, feedbackId)
      const batchIds = new Set(batch.reportIds)
      const promptOrFactory = params.revalidateBeforeSend
        ? (): string => {
            const drifted = params.revalidateBeforeSend!()
            if (!drifted) return batch.prompt
            const subSpecs = params.specs.filter((spec) => batchIds.has(`dlg_${spec.seq}`))
            const freshBatches = planFeedbackBatches({
              items: subSpecs.map(toBudgetItem),
              anchor: resolveAnchor(),
              familyNotesDelta: familyDeltaSnap?.deltaText ?? '',
              assemblePrompt: ({ bodyText, familyNotesDelta, anchor }) =>
                params.assemble(bodyText, batch.batchIndex, batch.batchCount, anchor, familyNotesDelta)
            })
            return freshBatches[0]?.prompt ?? batch.prompt
          }
        : batch.prompt
      const turn = ctx.peekFamilyNotesDelta
        ? await runner.sendTurn(taskId, session, promptOrFactory, runId, { skipFamilyNotesDelta: true })
        : await runner.sendTurn(taskId, session, promptOrFactory, runId)
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) return { ok: false, response: '', error: 'Task execution is no longer active' }
      if (!turn.ok) return turn
      lastTurn = turn
      if (turn.delegationText) delegationTexts.push(turn.delegationText)
    }
    if (familyDeltaSnap !== null) ctx.commitFamilyNotesVersion?.(familyDeltaSnap.version)
    ctx.onFeedbackTurnSent?.(batches.length)
    return {
      ...lastTurn,
      ...(delegationTexts.length > 1 ? { delegationText: delegationTexts.join('\n') } : {})
    }
  }

  const pendingRejections = () => typeof runner.peekDelegateRejections === 'function'
    ? runner.peekDelegateRejections(taskId, runId)
    : runner.takeDelegateRejections(taskId, runId)
  const acknowledgeRejections = (count: number) => {
    if (typeof runner.acknowledgeDelegateRejections === 'function') runner.acknowledgeDelegateRejections(taskId, runId, count)
  }
  const isChildSettled = (id: string): boolean => {
    const s = store.get(id)?.status
    if (s === undefined || s === 'done' || s === 'cancelled') return true
    if (s === 'failed') return !runner.hasPendingRetry?.(id)
    return false
  }
  const isSettledFailure = (id: string): boolean => store.get(id)?.status === 'failed' && !runner.hasPendingRetry?.(id)
  const syncMcpRoundReviews = () => {
    if (!isMcp) return undefined
    const mcpActions = ctx.drainMcpRoundActions?.()
    for (const r of mcpActions?.reviews ?? []) {
      state.reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
    }
    return mcpActions
  }
  const syncRound = (nextRound: number) => {
    state.rounds = nextRound
    ctx.onRoundChange?.(nextRound)
  }
  const notifyPendingChildren = () => {
    ctx.onPendingChildrenChange?.([...state.pendingChildren.keys()])
  }
  const rosterText = subs.map((a) => `${a.name}（${a.backend}）`).join('、') || '当前为空'
  const buildPendingSummaries = (): PendingChildSummary[] => [...state.pendingChildren.entries()].map(([id, call]) => {
    const c = store.get(id)
    const worker = call?.to ?? c?.agentId ?? c?.backend ?? ''
    // worker 与标题都过协议字面量转义（防 M4 注入面），标题折叠换行成单行
    const title = (c?.title ?? call?.prompt ?? '').replace(/\s+/g, ' ').trim()
    return { worker: escapeProtocolLiterals(worker), title: escapeProtocolLiterals(title), status: c?.status ?? 'queued' }
  })

  const rt: DelegationSessionRuntime = {
    taskId,
    session,
    expected,
    ctx,
    runId,
    task,
    team,
    subs,
    isMcp,
    hasRepo,
    baseBranch,
    autoMergeToBase,
    mergeTracker,
    rosterText,
    state,
    scanTexts: [],
    finalResponse: '',
    turnNotesAlreadyLogged: false,
    active,
    checkActive,
    abandonedOutcome,
    note,
    safeNote,
    safeAddIssueComment,
    feedbackNote,
    sharesLeaderWorkspace,
    childOwnsWorktree,
    isChildSettled,
    isSettledFailure,
    syncMcpRoundReviews,
    syncRound,
    notifyPendingChildren,
    pendingRejections,
    acknowledgeRejections,
    buildPendingSummaries,
    persistChildCopy,
    sendBudgetedDelegateFeedback
  }

  const bail = async (why: string, sourceScanTexts: readonly string[], sourceResponse: string): Promise<DelegationAdoptResult> => {
    state.bailed = true
    note(`⚠ ${why}，本任务不再下派`)
    // 护栏早退即关闭流式建单通道：拒单回灌回复里再流式输出新标记不再建单（有效目标的
    // 新标记否则会被嗅探建出孤儿单），全部走下方逐单对账具名拒单。
    runner.suspendDelegateSpawns?.(taskId)
    const early = await runner.takeEarlySpawns(taskId, runId)
    if (!active()) {
      state.abandoned = true
      return { abandoned: true, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
    }
    const acceptedKeys = new Set(early.entries.map((entry) => `${entry.call.to}\n${entry.call.prompt}`))
    if (!isMcp) {
      const calls = parseDelegatesMerged(...sourceScanTexts)
      for (const call of calls) {
        const key = `${call.to}\n${call.prompt}`
        if (acceptedKeys.has(key)) continue
        if (runner.delegateRejectionRecorded?.(taskId, runId, key)) continue
        runner.recordDelegateRejection(taskId, `to="${call.to}"：${why}；不要原样重派`, { to: call.to, prompt: call.prompt })
      }
      const bailBrokenSeen = new Set<string>()
      for (const text of sourceScanTexts) {
        for (const broken of findUnmatchedDelegateOpens(text)) {
          const key = `${broken.to}\n${broken.excerpt}`
          if (bailBrokenSeen.has(key)) continue
          bailBrokenSeen.add(key)
          runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, why), { to: broken.to, prompt: broken.excerpt })
        }
      }
    }
    const rejects = pendingRejections()
    if (rejects.length) {
      try {
        feedbackNote('delegate_policy_reject', `⚠ ${rejects.length} 条派单被护栏拒绝（未建单），原因回灌给领队`)
        const anchor = ctx.buildTurnAnchor?.({ remainingRounds: 0 }) ?? ''
        const promptText = isMcp
          ? buildMcpPolicyRejectionPrompt(rejects, anchor || undefined)
          : (anchor ? `${policyRejectionPrompt(rejects)}\n\n${anchor}` : policyRejectionPrompt(rejects))
        const turn = await runner.sendTurn(taskId, session, promptText, runId)
        const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '拒单回灌失败', turn.endReason) : undefined
        if (!checkActive(structuredTurnErr)) {
          state.abandoned = true
          return { abandoned: true, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
        }
        if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '拒单回灌失败', turn.endReason)
        ctx.onFeedbackTurnSent?.(1)
        acknowledgeRejections(rejects.length)
        if (isMcp) {
          syncMcpRoundReviews()
        } else {
          const bailReconciled = new Set(acceptedKeys)
          const bailRejectsBefore = pendingRejections().length
          for (const call of parseDelegatesMerged(turn.delegationText ?? '', turn.response)) {
            const key = `${call.to}\n${call.prompt}`
            if (bailReconciled.has(key)) continue
            if (runner.delegateRejectionRecorded?.(taskId, runId, key)) { bailReconciled.add(key); continue }
            runner.recordDelegateRejection(taskId, `to="${call.to}"：${why}；不要原样重派`, { to: call.to, prompt: call.prompt })
            bailReconciled.add(key)
          }
          const bailBrokenSeen = new Set<string>()
          for (const text of [turn.delegationText ?? '', turn.response]) {
            for (const broken of findUnmatchedDelegateOpens(text)) {
              const key = `${broken.to}\n${broken.excerpt}`
              if (bailBrokenSeen.has(key)) continue
              bailBrokenSeen.add(key)
              runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, why), { to: broken.to, prompt: broken.excerpt })
            }
          }
          const bailNewRejects = pendingRejections().length - bailRejectsBefore
          if (bailNewRejects > 0) {
            note(`⚠ 拒单回灌回复仍出现 ${bailNewRejects} 条未受理的新派单/残缺标记（护栏已触发不建单），已具名留痕`)
            if (task.issueId) ctx.addIssueComment?.(task.issueId, leftoverRejectsComment(pendingRejections()))
          }
        }
        rt.scanTexts = [turn.delegationText ?? '', turn.response]
        rt.finalResponse = turn.response
        return {
          abandoned: false,
          bailed: true,
          budgetTailHandled: false,
          adoptedCount: 0,
          hadDelegateIntent: false,
          hasPendingChildren: false,
          hasRejections: false,
          turnOutput: { response: turn.response, delegationText: turn.delegationText ?? '', scanTexts: [...rt.scanTexts] }
        }
      } catch (error) {
        const endReason = readTurnEndReason(error)
        safeNote(`⚠ 政策拒单未送达领队：${error instanceof Error ? error.message : String(error)}`)
        if (task.issueId) safeAddIssueComment(task.issueId, leftoverRejectsComment(rejects))
        if (endReason) throw error
      }
    }
    rt.scanTexts = [...sourceScanTexts]
    rt.finalResponse = sourceResponse
    return { abandoned: false, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
  }

  const feedbackRejections = async (pendingSummaries?: PendingChildSummary[]): Promise<boolean> => {
    if (!active()) return false
    const rejects = pendingRejections()
    const policyOnly = rejects.length > 0 && rejects.every((reason) => /防环拒单|委派层级已达上限|全链委派轮数预算已耗尽/.test(stripRejectExcerpt(reason)))
    if (!rejects.length || state.rejectedFeedbacks >= (policyOnly ? 1 : 2)) return false
    state.rejectedFeedbacks++
    feedbackNote('delegate_reject', `⚠ ${rejects.length} 条派单被拒（未建单），原因回灌给领队改派`)
    try {
      const anchor = ctx.buildTurnAnchor?.({ remainingRounds: Math.max(0, budget - state.rounds) }) ?? ''
      const promptText = isMcp
        ? buildMcpRejectionFeedbackPrompt(
            rejects,
            rosterText,
            anchor || undefined,
            pendingSummaries,
            ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : undefined
          )
        : (anchor ? `${buildRejectionFeedbackPrompt(rejects, rosterText, pendingSummaries)}\n\n${anchor}` : buildRejectionFeedbackPrompt(rejects, rosterText, pendingSummaries))
      const turn = await runner.sendTurn(taskId, session, promptText, runId)
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) return false
      if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '回灌回合失败', turn.endReason)
      ctx.onFeedbackTurnSent?.(1)
      acknowledgeRejections(rejects.length)
      if (isMcp) {
        syncMcpRoundReviews()
      } else {
        for (const n of parseRoundNotes(turn.response)) {
          note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
        }
        rt.turnNotesAlreadyLogged = true
      }
      rt.scanTexts = [turn.delegationText ?? '', turn.response]
      rt.finalResponse = turn.response
      return true
    } catch (e) {
      const endReason = readTurnEndReason(e)
      safeNote(`⚠ 拒单回灌失败: ${e instanceof Error ? e.message : String(e)}`)
      if (endReason) throw e
      return false
    }
  }

  // ---- 预算收尾（复核④）：最后预算回合的报告回灌若已流式提前建单，循环退出前必须
  // 收编该单——等待终态、计入集成候选、最后一轮报告回灌；未受理的新标记一律具名拒单。
  const collectBudgetTail = async (): Promise<boolean> => {
    runner.sweepRecoveryAdoptions?.(taskId, runId)
    const tail = await runner.takeEarlySpawns(taskId, runId)
    if (!active()) return false
    const tailChildren = new Map<string, DelegateCall>()
    for (const [id, call] of state.pendingChildren) {
      if (store.get(id)) tailChildren.set(id, call)
    }
    state.pendingChildren.clear()
    notifyPendingChildren()
    for (const entry of tail.entries) {
      if (entry.childId && store.get(entry.childId)) {
        tailChildren.set(entry.childId, entry.call)
        if (entry.call.followUpChildId) {
          state.reviewVerdicts.delete(entry.childId)
          state.observeOnlyChildIds.delete(entry.childId)
        } else if (entry.call.recoveryMode === 'observe') {
          state.observeOnlyChildIds.add(entry.childId)
        }
      }
    }
    const budgetReject = (call: DelegateCall) => {
      const key = `${call.to}\n${call.prompt}`
      if (tail.seenKeys.has(key)) return
      if (runner.delegateRejectionRecorded?.(taskId, runId, key)) return
      runner.recordDelegateRejection(taskId, `to="${call.to}"：委派轮数预算已耗尽，未建单；不要原样重派`, { to: call.to, prompt: call.prompt })
    }
    const budgetBrokenSeen = new Set<string>()
    const budgetRejectBroken = (text: string) => {
      for (const broken of findUnmatchedDelegateOpens(text)) {
        const key = `${broken.to}\n${broken.excerpt}`
        if (budgetBrokenSeen.has(key)) continue
        budgetBrokenSeen.add(key)
        runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken, '委派轮数预算已耗尽'), { to: broken.to, prompt: broken.excerpt })
      }
    }
    if (!isMcp) {
      for (const call of parseDelegatesMerged(...rt.scanTexts)) budgetReject(call)
      for (const text of rt.scanTexts) budgetRejectBroken(text)
    }
    if (!tailChildren.size) return false
    const tailExit = await waitForChildTasks({
      ids: () => [...tailChildren.keys()],
      get: (id) => store.get(id),
      isSettled: (child) => isChildSettled(child.id),
      active,
      onWaiting: (live) => (live > 0 ? ctx.onWaitStart?.({ reason: 'delegating', waitingCount: live }) : ctx.onWaitEnd?.())
    }, {
      pollMs: 1500,
      ...(ctx.monitorManager ? {
        monitor: {
          manager: ctx.monitorManager,
          identity: { taskId, ...(runId ? { runId } : {}) },
          targetId: `delegate-tail:${taskId}`
        }
      } : {})
    })
    if (!active()) return false
    if (tailExit === 'capped') note('⚠ 等待收编单已超过等待上限：仍未终态的子单本轮不回灌，保留未送达标记；领队下次被唤起时按状态对账')
    const tailCommitLosses = new Map<string, string>()
    let tailIdx = 0
    for (const id of tailChildren.keys()) {
      tailIdx++
      const c = store.get(id)
      if (!c?.worktree || !c.workdir || (c.status !== 'done' && c.status !== 'failed')) continue
      const landed = await commitAllDetailed(c.workdir, c.id, c.worktree)
      if (!active()) return false
      if (landed.failed) {
        tailCommitLosses.set(id, landed.reason)
        note(`⚠ 收编单 #${tailIdx} 的 worktree 改动落盘失败：${landed.reason}——改动未提交到工作分支，现场保留；已随报告标记`)
      }
    }
    const tailRenderSpecs: DelegateRenderSpec[] = []
    const tailMcpReports: McpActiveReportEntry[] = []
    const tailEntryIndex = new Map<string, { entryIdx: number; mcpIdx: number; workerLabel: string; seq: number }>()
    const tailSeq = new Map<string, number>()
    const tailExpectations = new Map<string, TaskExpectation>()
    let seq = state.deliveredReportSeq
    for (const [id, call] of tailChildren) {
      const c = store.get(id)
      if (!c || !isChildSettled(id)) continue
      const capturedExpected = childVersionExpectation(c)
      seq++
      tailSeq.set(id, seq)
      state.reportedChildren.set(id, c)
      const fullBody = c.status === 'done' ? (c.result ?? '').trim() || '（无最终输出）' : `状态 ${c.status}${c.error ? ': ' + c.error : ''}`
      let copyRel = ''
      let issueOk = false
      if (c.status !== 'cancelled' && (ctx.persistReportCopy || (task.workdir && hasRepo))) {
        const turnSuffix = call?.followUpChildId && (call.followUpTurn ?? 2) >= 2 ? `__t${call.followUpTurn ?? 2}` : ''
        const persisted = await persistChildCopy(id, reportCopyMarkdown({ childId: id, title: c.title, seq, status: c.status, runId: c.runId ?? '', finishedAt: Date.now(), body: fullBody }), turnSuffix)
        if (!active()) return false
        if (persisted) copyRel = persisted.copyRel
        else if (task.workdir && hasRepo) note(`⚠ 收编单 #${seq} 的报告副本写入失败（领队工作区不可写），全文仅存 Issue 评论`)
      }
      if (c.status !== 'cancelled' && task.issueId && store.matches(id, capturedExpected)) {
        let commentText = workerFullReportComment(c.title, seq, c.status, c.runId ?? '', fullBody)
        const clamped = clampIssueCommentBytes(commentText)
        if (clamped.truncated) {
          commentText = copyRel
            ? `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，完整全文以报告副本为准：${copyRel}）`
            : `${clamped.text}\n\n…（评论超出 64KB 通道上限已截断，且报告副本写入失败，全文未完整留存）`
        }
        issueOk = !!ctx.addIssueComment?.(task.issueId, commentText)
        if (!issueOk) note(`⚠ 收编单 #${seq} 的全文评论未送达（Issue 不存在或已删除），全文以报告副本与任务时间线为准`)
      }
      let gitSection: string | null = null
      if (c.status === 'done' && c.worktree && c.workdir) {
        const digest = await worktreeChangeDigest(c.workdir, c.worktree, {
          diffChars: 1200, statLines: GIT_REPORT_STAT_MAX_LINES, statChars: GIT_REPORT_STAT_MAX_CHARS, untrackedNames: GIT_REPORT_UNTRACKED_MAX
        })
        if (!active()) return false
        gitSection = buildGitReportSection(digest)
      }
      let followUpDeltaStat: string | undefined
      if (c.status === 'done' && c.worktree && c.workdir && call?.followUpChildId && call.preFollowUpSha) {
        const range = await gitRangeStat(c.workdir, call.preFollowUpSha, 'HEAD')
        if (!active()) return false
        if (range.ok) {
          followUpDeltaStat = range.stat.trim()
            ? `【追问增量】本轮追问新增文件改动：\n${range.stat}${range.truncated ? '\n…（增量清单截断）' : ''}`
            : '【追问增量】本轮追问未产生新增文件改动'
        }
      }
      const writeScopeSection = await computeChildWriteScopeSection(rt, c, call, tailCommitLosses.get(id))
      if (!active()) return false
      const stillSame = isChildSettled(id) && store.matches(id, capturedExpected)
      const workerLabel = call?.to ?? c.agentId ?? c.backend
      if (!stillSame) {
        const liveStatus = store.get(id)?.status ?? c.status
        const driftNote = '状态已变化：组装收尾报告期间该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
        tailMcpReports.push({
          seq, childId: id, worker: workerLabel, title: c.title, status: liveStatus, fullText: driftNote,
          reviewable: false
        })
        tailRenderSpecs.push({
          seq, childId: id, workerLabel, title: c.title, status: liveStatus,
          bodyInput: { status: liveStatus },
          overrideBody: driftNote
        })
        if (!state.allChildren.includes(id)) state.allChildren.push(id)
        continue
      }
      tailExpectations.set(id, capturedExpected)
      const bodyInput: ChildReportBodyInput = {
        status: c.status,
        result: c.result,
        error: c.error,
        gitSection,
        followUpDeltaStat,
        ...(writeScopeSection ? { writeScopeSection } : {}),
        pointers: fullTextPointerLines(copyRel, issueOk, seq),
        sparseDirs: c.worktree?.sparseDirs,
        commitLossNote: tailCommitLosses.has(id) ? commitLossReportNote(tailCommitLosses.get(id)!) : undefined,
        thinking: c.thinking
      }
      const followMeta = isMcp && ctx.canFollowUpChild
        ? (() => {
            const gate = ctx.canFollowUpChild!(c)
            return {
              childId: id,
              canFollowUp: gate.ok,
              ...(gate.ok ? {} : (gate.reason ? { followUpUnavailableReason: gate.reason } : { followUpUnavailableReason: '当前状态不可追问' })),
              ...(call?.followUpTurn && call.followUpTurn >= 2 ? { followUpTurn: call.followUpTurn } : {})
            }
          })()
        : undefined
      const isObserveOnly = call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(id) && !call?.followUpChildId)
      const mcpIdx = tailMcpReports.length
      tailMcpReports.push({
        seq, childId: id, worker: workerLabel, title: c.title, status: c.status, fullText: fullBody,
        ...(copyRel ? { copyPath: copyRel } : {}),
        reviewable: !isObserveOnly && c.status === 'done',
        expected: capturedExpected,
        ...(followMeta ? { canFollowUp: followMeta.canFollowUp, ...(followMeta.followUpUnavailableReason ? { followUpUnavailableReason: followMeta.followUpUnavailableReason } : {}) } : {})
      })
      const entryIdx = tailRenderSpecs.length
      tailRenderSpecs.push({ seq, childId: id, workerLabel, title: c.title, status: c.status, bodyInput, followMeta })
      tailEntryIndex.set(id, { entryIdx, mcpIdx, workerLabel, seq })
      if (!state.allChildren.includes(id)) state.allChildren.push(id)
    }
    state.deliveredReportSeq = seq
    if (!tailRenderSpecs.length) return false
    let repoolIdx = 0
    for (const id of tailChildren.keys()) {
      repoolIdx++
      const c = state.reportedChildren.get(id)
      if (!c?.worktree || !c.workdir || (c.status !== 'done' && c.status !== 'failed')) continue
      if (c.status === 'failed' && runner.hasPendingRetry?.(id)) continue
      const capturedChild: TaskExpectation = {
        status: c.status, runId: c.runId, executionOwner: c.executionOwner,
        attempt: c.attempt, startedAt: c.startedAt, phaseIndex: c.phaseIndex,
        workdir: c.workdir, workVersion: c.workVersion
      }
      const operation = store.claimGitOperation([{ id, expected: capturedChild }])
      if (!operation) continue
      try {
        const reclaimed = await reclaimWorktree(c.workdir, {
          repool: true,
          expectedOwnerTaskId: c.id,
          beforeReclaim: runner.releaseWorktreeSessions ? (workdir) => runner.releaseWorktreeSessions(workdir) : undefined,
          ...(c.worktree?.generationId ? { expectedGenerationId: c.worktree.generationId } : {})
        })
        if (!active()) return false
        store.updateIf(id, { ...capturedChild, gitOperationToken: operation.token }, {
          worktree: {
            ...c.worktree,
            cleanupStatus: reclaimed.status,
            ...(reclaimed.reason ? { cleanupReason: reclaimed.reason } : {}),
            ...(reclaimed.ok ? { cleanedAt: Date.now() } : {})
          }
        })
        if (reclaimed.ok && reclaimed.status === 'pooled') {
          note(`收尾单 #${repoolIdx} worktree 已提前归池（下一轮派单可秒级复用）`)
        }
      } finally {
        store.releaseGitOperation(operation)
      }
      const current = store.get(id)
      if (current && store.matches(id, capturedChild)) state.reportedChildren.set(id, current)
    }
    pushTask(taskId)
    const rideAlong = pendingRejections()
    if (rideAlong.length) note(`⚠ ${rideAlong.length} 条派单被拒（未建单），原因随预算收尾报告回灌给领队`)
    runner.suspendDelegateSpawns?.(taskId)
    const tailRejectNotice = rideAlong.length ? buildRejectNotice(rideAlong, rosterText, isMcp ? 'mcp' : 'prompt') : ''
    const revalidateTailBeforeSend = (): boolean => {
      const driftNote = '状态已变化：发送收尾报告前该子单已进入新运行，本次不确认送达，最新结果留待后续对账'
      let drifted = false
      for (const [id, expected] of [...tailExpectations.entries()]) {
        if (!isChildSettled(id) || !store.matches(id, expected)) {
          drifted = true
          tailExpectations.delete(id)
          const live = store.get(id)
          const idxInfo = tailEntryIndex.get(id)
          if (idxInfo) {
            const liveStatus = live?.status ?? 'cancelled'
            const liveTitle = live?.title ?? tailRenderSpecs[idxInfo.entryIdx]?.title ?? id
            tailRenderSpecs[idxInfo.entryIdx] = {
              seq: idxInfo.seq,
              childId: id,
              workerLabel: idxInfo.workerLabel,
              title: liveTitle,
              status: liveStatus,
              bodyInput: { status: liveStatus },
              overrideBody: driftNote
            }
            const prev = tailMcpReports[idxInfo.mcpIdx]
            tailMcpReports[idxInfo.mcpIdx] = {
              seq: idxInfo.seq,
              childId: id,
              worker: idxInfo.workerLabel,
              title: live?.title ?? prev?.title ?? id,
              status: liveStatus,
              fullText: driftNote,
              reviewable: false
            }
          }
        }
      }
      ctx.setMcpActiveReports?.(tailMcpReports)
      return drifted
    }
    const buildTailAnchor = () => ctx.buildTurnAnchor?.({ remainingRounds: 0, activeReportSeqs: tailMcpReports.filter((r) => r.reviewable).map((r) => r.seq) }) ?? ''
    try {
      const turn = await sendBudgetedDelegateFeedback({
        channel: 'delegate_budget_tail',
        boundaryText: `预算收尾：${tailRenderSpecs.length} 个流式提前建单的子任务已收编，回灌最后一轮结果`,
        specs: tailRenderSpecs,
        anchor: buildTailAnchor,
        revalidateBeforeSend: revalidateTailBeforeSend,
        assemble: (bodyText, batchIndex, batchCount, anchorText, familyNotesDelta) => {
          const isLast = batchIndex === batchCount - 1
          const rejectForBatch = isLast ? tailRejectNotice : ''
          const base = isMcp
            ? buildMcpReportFeedback(bodyText, rejectForBatch, {
                mode: 'final',
                anchor: anchorText || undefined,
                canManageFamilyNotes: ctx.canManageFamilyNotes,
                ...(ctx.collabProtocol ? { collabProtocol: ctx.collabProtocol } : {})
              })
            : (anchorText ? `${budgetTailFeedback(bodyText, rejectForBatch)}\n\n${anchorText}` : budgetTailFeedback(bodyText, rejectForBatch))
          const withBatchHint = batchCount > 1 && !isLast
            ? `${base}\n\n（本批为第 ${batchIndex + 1}/${batchCount} 批收尾汇报，后续批次将紧接着送达。）`
            : base
          return familyNotesDelta ? `${withBatchHint}\n\n${familyNotesDelta}` : withBatchHint
        }
      })
      const structuredTurnErr = !turn.ok && turn.endReason ? turnErrorWithReason(turn.error || '预算收尾回灌失败', turn.endReason) : undefined
      if (!checkActive(structuredTurnErr)) return false
      if (!turn.ok) throw structuredTurnErr ?? turnErrorWithReason(turn.error || '预算收尾回灌失败', turn.endReason)
      acknowledgeRejections(rideAlong.length)
      runner.acknowledgeDelegateReceipts?.(taskId, runId, [...tailExpectations.keys()], tailExpectations)
      for (const [cid, exp] of tailExpectations) {
        if (store.matches(cid, exp)) state.deliveredChildExpectations.set(cid, exp)
      }
      const mcpActions = isMcp ? ctx.drainMcpRoundActions?.() : undefined
      for (const r of mcpActions?.reviews ?? []) state.reviewVerdicts.set(r.childId, { verdict: r.verdict, ...(r.note ? { note: r.note } : {}) })
      if (!isMcp) {
        for (const n of parseRoundNotes(turn.response)) {
          note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
        }
        rt.turnNotesAlreadyLogged = true
      }
      const mcpReviewedIds = new Set((mcpActions?.reviews ?? []).map((r) => r.childId))
      const reviews = isMcp ? [] : parseReviews(turn.response)
      for (const [id, seqNo] of tailSeq) {
        const call = tailChildren.get(id)
        if (call?.recoveryMode === 'observe' || (state.observeOnlyChildIds.has(id) && !call?.followUpChildId)) continue
        const sentExpected = tailExpectations.get(id)
        if (!sentExpected || !store.matches(id, sentExpected)) continue
        const child = store.get(id)
        if (!child || child.status !== 'done') continue
        if (mcpReviewedIds.has(id)) continue
        const review = reviews.find((r) => r.of === `#${seqNo}`)
          ?? reviews.find((r) => r.of === call?.to || (child.title && child.title.includes(r.of)))
        if (!review) {
          note(`单 #${seqNo} 未出审核结论，保留人工审核`)
          continue
        }
        ctx.applyReview?.(id, review.verdict, review.note, sentExpected)
        state.reviewVerdicts.set(id, { verdict: review.verdict, ...(review.note ? { note: review.note } : {}) })
        note(`单 #${seqNo} 审核${review.verdict === 'pass' ? '通过' : '退回'}${review.note ? `：${review.note}` : ''}`)
        if (autoMergeToBase && review.verdict === 'pass' && ctx.onReviewPassMerge) {
          if (!store.matches(id, sentExpected)) continue
          await ctx.onReviewPassMerge(id, seqNo, sentExpected)
          if (!active()) return false
        }
      }
      const tailTexts = [turn.delegationText ?? '', turn.response]
      if (!isMcp) {
        for (const call of parseDelegatesMerged(...tailTexts)) budgetReject(call)
        for (const text of tailTexts) budgetRejectBroken(text)
      }
      rt.scanTexts = tailTexts
      rt.finalResponse = turn.response
      return true
    } catch (e) {
      const endReason = readTurnEndReason(e)
      safeNote(`⚠ 预算收尾回灌失败: ${e instanceof Error ? e.message : String(e)}`)
      if (endReason) throw e
      return false
    }
  }

  return {
    state,
    syncTurnFeedback(responseText: string) {
      if (isMcp) {
        syncMcpRoundReviews()
        return
      }
      if (rt.turnNotesAlreadyLogged) {
        rt.turnNotesAlreadyLogged = false
        return
      }
      for (const n of parseRoundNotes(responseText)) {
        note(`领队评估：${n.outcome}${n.reason ? ' — ' + n.reason : ''}`)
      }
    },
    async adoptTurn(currentScanTexts: readonly string[], latestResponse: string): Promise<DelegationAdoptResult> {
      rt.scanTexts = [...currentScanTexts]
      rt.finalResponse = latestResponse
      if (!active()) {
        state.abandoned = true
        return { abandoned: true, bailed: state.bailed, budgetTailHandled: state.budgetTailCollected, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
      }
      if (!state.bailed) {
        if (depth >= maxDepth) return bail(`委派层级已达上限（${maxDepth} 层）`, currentScanTexts, latestResponse)
        if (budget <= 0) return bail('全链委派轮数预算已耗尽', currentScanTexts, latestResponse)
      }
      if (state.bailed) {
        return { abandoned: false, bailed: true, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
      }
      if (state.rounds >= budget) {
        if (!state.budgetTailCollected) {
          state.budgetTailCollected = true
          const sent = await collectBudgetTail()
          if (!active()) {
            state.abandoned = true
            return { abandoned: true, bailed: false, budgetTailHandled: true, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: false, hasRejections: false }
          }
          return {
            abandoned: false,
            bailed: false,
            budgetTailHandled: true,
            adoptedCount: 0,
            hadDelegateIntent: false,
            hasPendingChildren: state.pendingChildren.size > 0,
            hasRejections: false,
            ...(sent ? { turnOutput: { response: rt.finalResponse, delegationText: rt.scanTexts[0] ?? '', scanTexts: [...rt.scanTexts] } } : {})
          }
        }
        return { abandoned: false, bailed: false, budgetTailHandled: true, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
      }

      const calls = isMcp ? [] : parseDelegatesMerged(...rt.scanTexts)
      runner.sweepRecoveryAdoptions?.(taskId, runId)
      const early = await runner.takeEarlySpawns(taskId, runId)
      if (!active()) {
        state.abandoned = true
        return { abandoned: true, bailed: false, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: false, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
      }
      const fresh = calls.filter((c) => !early.seenKeys.has(`${c.to}\n${c.prompt}`))
      if (!isMcp) {
        const brokenReported = new Set<string>()
        for (const text of rt.scanTexts) {
          for (const broken of findUnmatchedDelegateOpens(text)) {
            const key = `${broken.to}\n${broken.excerpt}`
            if (brokenReported.has(key)) continue
            brokenReported.add(key)
            runner.recordDelegateRejection(taskId, unmatchedDelegateOpenReason(broken), { to: broken.to, prompt: broken.excerpt })
          }
        }
      }
      if (!fresh.length && !early.entries.length) {
        return {
          abandoned: false,
          bailed: false,
          budgetTailHandled: false,
          adoptedCount: 0,
          hadDelegateIntent: false,
          hasPendingChildren: state.pendingChildren.size > 0,
          hasRejections: pendingRejections().length > 0
        }
      }

      const nextRound = state.rounds + 1
      const roundChildren = new Map<string, DelegateCall>()
      const acceptedKeys = new Set<string>()
      for (const entry of early.entries) {
        if (entry.childId && store.get(entry.childId)) {
          roundChildren.set(entry.childId, entry.call)
          acceptedKeys.add(`${entry.call.to}\n${entry.call.prompt}`)
        }
      }
      let lostSpawns = 0
      if (fresh.length) {
        note(`第 ${nextRound} 轮派发：${fresh.map((c) => `${c.to}${c.reason ? `（${c.reason}）` : ''}`).join('、')}${early.entries.length ? `（另有 ${early.entries.length} 单已在流式中提前接单）` : ''}`)
        for (const call of fresh) {
          let child: Task | null = null
          try {
            child = await runner.spawnDelegateChild(taskId, call, runId)
          } catch (error) {
            lostSpawns++
            runner.recordDelegateRejection(taskId, `to="${call.to}"：建单异常（${error instanceof Error ? error.message : String(error)}），本单未执行`, { to: call.to, prompt: call.prompt })
            continue
          }
          if (!active()) {
            state.abandoned = true
            return { abandoned: true, bailed: false, budgetTailHandled: false, adoptedCount: 0, hadDelegateIntent: true, hasPendingChildren: state.pendingChildren.size > 0, hasRejections: false }
          }
          if (child) {
            roundChildren.set(child.id, call)
            acceptedKeys.add(`${call.to}\n${call.prompt}`)
          }
        }
      } else {
        note(`第 ${nextRound} 轮：${early.entries.length} 个子任务已在流式中提前接单`)
      }
      for (const call of fresh) {
        const key = `${call.to}\n${call.prompt}`
        if (acceptedKeys.has(key)) continue
        if (runner.delegateRejectionRecorded?.(taskId, runId, key)) continue
        lostSpawns++
        runner.recordDelegateRejection(taskId, `to="${call.to}"：建单未成功且无拒单原因（系统侧异常），本单未执行`, { to: call.to, prompt: call.prompt })
      }
      if (lostSpawns) note(`⚠ ${lostSpawns} 条派单未建成单（原因见拒单回灌），已具名回灌领队`)

      if (!roundChildren.size) {
        if (state.rounds === 0) syncRound(1)
        return {
          abandoned: false,
          bailed: false,
          budgetTailHandled: false,
          adoptedCount: 0,
          hadDelegateIntent: true,
          hasPendingChildren: state.pendingChildren.size > 0,
          hasRejections: pendingRejections().length > 0
        }
      }
      syncRound(nextRound)
      for (const [id, rc] of roundChildren) {
        if (rc.followUpChildId) {
          state.reviewVerdicts.delete(id)
          state.observeOnlyChildIds.delete(id)
        } else if (rc.recoveryMode === 'observe') {
          state.observeOnlyChildIds.add(id)
        }
      }
      const childIds = [...roundChildren.keys()]
      for (const id of childIds) if (!state.allChildren.includes(id)) state.allChildren.push(id)
      for (const id of childIds) state.pendingChildren.set(id, roundChildren.get(id)!)
      notifyPendingChildren()
      pushTask(taskId)
      return {
        abandoned: false,
        bailed: false,
        budgetTailHandled: false,
        adoptedCount: childIds.length,
        hadDelegateIntent: true,
        hasPendingChildren: state.pendingChildren.size > 0,
        hasRejections: pendingRejections().length > 0
      }
    },
    async deliverRejections(): Promise<DelegationWaitResult> {
      if (!active()) {
        state.abandoned = true
        return { handled: false, abandoned: true }
      }
      const handled = await feedbackRejections(state.pendingChildren.size ? buildPendingSummaries() : undefined)
      if (!active()) {
        state.abandoned = true
        return { handled: false, abandoned: true }
      }
      if (!handled) return { handled: false }
      return { handled: true, response: rt.finalResponse, delegationText: rt.scanTexts[0] ?? '', scanTexts: [...rt.scanTexts] }
    },
    waitAndDeliver() {
      return runDelegationWaitStep(rt)
    },
    hasChildren() {
      return state.allChildren.length > 0
    },
    hasPendingChildren() {
      return state.pendingChildren.size > 0
    },
    hasSettledFailure() {
      for (const id of state.pendingChildren.keys()) if (isSettledFailure(id)) return true
      return false
    },
    peekPendingSummaries() {
      return buildPendingSummaries()
    },
    suspendSpawns() {
      runner.suspendDelegateSpawns?.(taskId)
    },
    formatFinalText(rawFinal: string) {
      return isMcp ? rawFinal.trim() : stripReviews(stripRoundNotes(stripDelegates(rawFinal)))
    },
    finalize(finalResponse: string, scanTexts: readonly string[]) {
      return finalizeDelegationSession(rt, finalResponse, scanTexts)
    }
  }
}

/**
 * 委派循环（兼容公开入口，smoke 直连消费签名冻结）：
 * 内部复用 createDelegationSession 状态对象，在 finally 中保证唯一一次 Git 集成收尾。
 */
export function runDelegationLoop(taskId: string, session: BackendSession, first: BackendTurnResult, ctx: DelegationContext): Promise<DelegationOutcome>
export function runDelegationLoop(taskId: string, session: BackendSession, first: BackendTurnResult, expected: TaskExpectation, ctx: DelegationContext): Promise<DelegationOutcome>
export async function runDelegationLoop(
  taskId: string,
  session: BackendSession,
  first: BackendTurnResult,
  expectedOrContext: TaskExpectation | DelegationContext,
  context?: DelegationContext
): Promise<DelegationOutcome> {
  const ctx = context ?? expectedOrContext as DelegationContext
  const { store, pushEvent } = ctx
  const observed = context ? undefined : store.get(taskId)
  const expected: TaskExpectation = context ? expectedOrContext as TaskExpectation
    : { status: 'running', runId: observed?.runId, executionOwner: observed?.executionOwner }
  const active = () => store.matches(taskId, expected)
  const abandoned = (): DelegationOutcome => ({ rounds: 0, children: [], finalText: '', scanTexts: [] })
  const note = (text: string) => {
    if (!active()) return
    const full = store.appendEvent(taskId, { ts: Date.now(), kind: 'status' as const, text }, expected)
    if (full) pushEvent(taskId, full)
  }

  const dlg = await createDelegationSession(taskId, session, expected, ctx)
  if (!dlg) return abandoned()

  let scanTexts: string[] = [first.delegationText ?? '', first.response]
  let finalResponse = first.response
  let loopAbandoned = false

  try {
    for (;;) {
      if (!active()) { loopAbandoned = true; return abandoned() }
      dlg.syncTurnFeedback(finalResponse)
      const adopted = await dlg.adoptTurn(scanTexts, finalResponse)
      if (adopted.abandoned || !active()) { loopAbandoned = true; return abandoned() }
      if (adopted.bailed) {
        if (adopted.turnOutput) {
          finalResponse = adopted.turnOutput.response
          scanTexts = adopted.turnOutput.scanTexts
        }
        break
      }
      if (adopted.budgetTailHandled) {
        if (adopted.turnOutput) {
          finalResponse = adopted.turnOutput.response
          scanTexts = adopted.turnOutput.scanTexts
        }
        break
      }
      if (adopted.adoptedCount === 0) {
        if (adopted.hasRejections) {
          const rej = await dlg.deliverRejections()
          if (rej.abandoned || !active()) { loopAbandoned = true; return abandoned() }
          if (rej.handled) {
            finalResponse = rej.response ?? finalResponse
            scanTexts = rej.scanTexts ?? [rej.delegationText ?? '', finalResponse]
            continue
          }
        }
        if (!adopted.hadDelegateIntent) {
          try {
            const councilTurn = await ctx.resolvePendingCouncils?.()
            if (councilTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(councilTurn.response ?? '')
              scanTexts = [councilTurn.delegationText ?? '', councilTurn.response ?? '']
              finalResponse = councilTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 脑内会议纪要回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
          try {
            const consultTurn = await ctx.resolvePendingConsults?.()
            if (consultTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(consultTurn.response ?? '')
              scanTexts = [consultTurn.delegationText ?? '', consultTurn.response ?? '']
              finalResponse = consultTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 咨询回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
          try {
            const investigateTurn = await ctx.resolvePendingInvestigates?.()
            if (investigateTurn?.handled) {
              if (!active()) { loopAbandoned = true; return abandoned() }
              dlg.syncTurnFeedback(investigateTurn.response ?? '')
              scanTexts = [investigateTurn.delegationText ?? '', investigateTurn.response ?? '']
              finalResponse = investigateTurn.response ?? finalResponse
              continue
            }
          } catch (e) {
            const endReason = readTurnEndReason(e)
            if (!endReason && !active()) { loopAbandoned = true; return abandoned() }
            try { dlg.syncTurnFeedback('') } catch {}
            try { note(`⚠ 调查结果回灌失败: ${e instanceof Error ? e.message : String(e)}`) } catch {}
            if (endReason) throw e
            break
          }
        }
        if (!dlg.hasPendingChildren()) break
      }
      const waitRes = await dlg.waitAndDeliver()
      if (waitRes.abandoned || !active()) { loopAbandoned = true; return abandoned() }
      if (waitRes.halted) break
      if (waitRes.handled) {
        finalResponse = waitRes.response ?? finalResponse
        scanTexts = waitRes.scanTexts ?? [waitRes.delegationText ?? '', finalResponse]
      }
    }
  } finally {
    if (!loopAbandoned && !dlg.state.finalized && active()) {
      await dlg.finalize(finalResponse, scanTexts)
    }
  }
  if (loopAbandoned || dlg.state.abandoned || !active()) return abandoned()
  return dlg.finalize(finalResponse, scanTexts)
}

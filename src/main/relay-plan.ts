// 领队自主登记施工计划（RelayPlan）实现：
// 与 MCP 工具 agentdeck_register_relay_plan 对称的 Prompt 模式解析器——解析领队在回复末尾输出的
// <relay-plan reason="..." nextStep="...">阶段任务及验收计划</relay-plan> 标签，双通道受理均当场经
// TaskStore.transaction 原子校验最新任务状态与运行身份后落盘 Task.relayPlans 并开启 continuousRelay
// （阶段1 领队自主施工：宿主据此自动建档，无须等首次换会话；relayProgress 归领队的档案跟踪，勿在此写）。
// 纯 TypeScript：严禁 import electron / node:*；主进程与 sidecar 共用同一实现（store 由调用方注入）。
// 与 relay-conclusion.ts 同构：围栏代码块整段不参与解析、防复述指纹、parse/strip 同一匹配器防标签残渣。
import type { RelayPlanCall, RelayPlanEntry } from '../shared/relay-progress'
import type { Task } from '../shared/types'
import { relayHold } from './relay-gate'
import { hasPendingRelayInput } from './relay-safety'
import type { TaskExpectation, TaskStore } from './store'

/** plan（阶段任务及验收计划）正文上限：超长硬拒（同源声明在 MCP schema 与提示词），引导拆多次更新或落仓库文档 */
export const RELAY_PLAN_MAX_CHARS = 4000
/** reason（登记/更新原因）上限 */
export const RELAY_PLAN_REASON_MAX_CHARS = 300
/** nextStep（可选下一步）上限 */
export const RELAY_PLAN_NEXT_STEP_MAX_CHARS = 300
/** 单任务保留的施工计划版本数上限：超出后丢弃最旧版本（更新语义，非拒新） */
export const RELAY_PLANS_MAX_ENTRIES = 50

/** 防复述指纹：与 prompts/handoff.ts 的 relay-plan 示例正文逐字联动——agent 逐字复述提示词里的示例时
 *  视为示例回显，不构成真实登记（单一发射点，smoke 固化联动）。 */
export const RELAY_PLAN_EXAMPLE_FINGERPRINT = '示例施工计划：本标记只示范格式，不要照抄内容或在此复述'

interface RawRelayPlanTag {
  call: RelayPlanCall
  start: number
  end: number
}

/** 围栏代码块整段视为示例/代码不参与解析：等长替换为空格，保留偏移供原文切片（与 relay-conclusion 同源） */
function maskFenced(text: string): string {
  return text.replace(/^(?:[ \t]*>[^\n]*| {4,}[^\n]*)/gm, line => ' '.repeat(line.length))
    .replace(/~~~[\s\S]*?(?:~~~|$)|```[\s\S]*?(?:```|$)/g, (segment) => segment.replace(/[^\n]/g, ' '))
}

/** 属性解析：顺序任意、大小写宽容、双/单引号或裸值皆收（与 relay-conclusion 同源） */
function parseTagAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/g
  for (const match of raw.matchAll(attrRe)) {
    const name = match[1].toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (!(name in attrs)) attrs[name] = value
  }
  return attrs
}

function parseTag(match: RegExpExecArray, bodyStart: number, closeEnd: number, original: string): RawRelayPlanTag | null {
  const attrs = parseTagAttrs(match[1])
  const reason = attrs.reason?.trim()
  if (!reason) return null
  const nextStep = attrs.nextstep?.trim()
  const plan = original.slice(bodyStart, closeEnd).replace(/\r\n/g, '\n').trim()
  if (!plan) return null
  // 防复述：逐字复述提示词示例（正文以指纹开头）不构成真实登记
  if (plan.startsWith(RELAY_PLAN_EXAMPLE_FINGERPRINT)) return null
  return {
    call: {
      plan,
      reason,
      ...(nextStep ? { nextStep } : {})
    },
    start: match.index,
    end: closeEnd
  }
}

/** 扫描全部完整闭合标签（按 masked 文本定位、原文取值），示例回显与非法标签跳过 */
function scanRelayPlanTags(original: string): RawRelayPlanTag[] {
  const masked = maskFenced(original)
  const openRe = /<relay-plan\b([^>]*)>/gi
  const closeRe = /<\/relay-plan\s*>/gi
  const out: RawRelayPlanTag[] = []
  for (const open of masked.matchAll(openRe)) {
    closeRe.lastIndex = open.index + open[0].length
    const close = closeRe.exec(masked)
    if (!close) continue
    const before = masked.slice(masked.lastIndexOf('\n', open.index - 1) + 1, open.index)
    if (before.trim()) continue
    const parsed = parseTag(open, open.index + open[0].length, close.index, original)
    if (parsed) out.push(parsed)
  }
  return out
}

/**
 * 解析回复中的施工计划标签（取最后一张完整闭合且合法的标签；围栏代码块内的示例跳过）。
 * 无合法标签返回 null；reason 缺失、正文为空或以示例指纹开头同样视为未登记。
 */
export function parseRelayPlan(text: string): RelayPlanCall | null {
  return scanRelayPlanTags(text).at(-1)?.call ?? null
}

/** 多源合并解析（Prompt 模式回合文本可能分散在流式来源与最终回复）：取第一个非空来源的解析结果 */
export function parseRelayPlanMerged(...texts: string[]): RelayPlanCall | null {
  for (const text of texts) {
    if (!text) continue
    const parsed = parseRelayPlan(text)
    if (parsed) return parsed
  }
  return null
}

/** 与解析同源剥离：移除全部完整施工计划标签（含示例回显），不留残渣；收敛剥离产生的尾部空行 */
export function stripRelayPlan(text: string): string {
  const masked = maskFenced(text)
  const openRe = /<relay-plan\b([^>]*)>/gi
  const closeRe = /<\/relay-plan\s*>/gi
  const ranges: Array<[number, number]> = []
  for (const open of masked.matchAll(openRe)) {
    closeRe.lastIndex = open.index + open[0].length
    const close = closeRe.exec(masked)
    if (!close) continue
    ranges.push([open.index, close.index + close[0].length])
  }
  let out = text
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [start, end] = ranges[i]
    out = out.slice(0, start) + out.slice(end)
  }
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}$/g, '\n\n').trimEnd()
}

/** 廉价探测（含未闭合残缺标签）：决定是否需要剥离控制内容；不判断合法性 */
export function relayPlanTagSeen(...texts: string[]): boolean {
  return texts.some((text) => /<relay-plan\b/i.test(text))
}

/** 围栏掩蔽后仍可见的标签（围栏代码块内的示例不在此列）：用于「残缺/非法标签」具名留痕的判定 */
function relayPlanTagSeenOutsideFence(...texts: string[]): boolean {
  return texts.some((text) => /<relay-plan\b/i.test(maskFenced(text)))
}

export type RelayPlanSanitized =
  | { ok: true; call: RelayPlanCall }
  | { ok: false; error: string; actualLength?: number; maxLength?: number }

/** 双通道共用的入参消毒：trim + 非空 + 逐字段硬上限（超长直接拒，绝不静默截断，回执带实际/上限字数） */
export function sanitizeRelayPlanCall(input: { plan?: unknown; reason?: unknown; nextStep?: unknown }): RelayPlanSanitized {
  const plan = typeof input.plan === 'string' ? input.plan.trim() : ''
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  const nextStepRaw = typeof input.nextStep === 'string' ? input.nextStep.trim() : ''
  if (!plan) return { ok: false, error: 'plan（阶段任务及验收计划）必须为非空字符串。' }
  if (plan.length > RELAY_PLAN_MAX_CHARS) {
    return { ok: false, error: `plan 超长（${plan.length} > ${RELAY_PLAN_MAX_CHARS} 字），已拒登；请精简、拆成多次更新或把详案落到仓库文档后只登记路径与阶段清单。`, actualLength: plan.length, maxLength: RELAY_PLAN_MAX_CHARS }
  }
  if (!reason) return { ok: false, error: 'reason（本次登记/更新的原因）必须为非空字符串。' }
  if (reason.length > RELAY_PLAN_REASON_MAX_CHARS) {
    return { ok: false, error: `reason 超长（${reason.length} > ${RELAY_PLAN_REASON_MAX_CHARS} 字），已拒登。`, actualLength: reason.length, maxLength: RELAY_PLAN_REASON_MAX_CHARS }
  }
  if (nextStepRaw.length > RELAY_PLAN_NEXT_STEP_MAX_CHARS) {
    return { ok: false, error: `nextStep 超长（${nextStepRaw.length} > ${RELAY_PLAN_NEXT_STEP_MAX_CHARS} 字），已拒登。`, actualLength: nextStepRaw.length, maxLength: RELAY_PLAN_NEXT_STEP_MAX_CHARS }
  }
  return {
    ok: true,
    call: {
      plan,
      reason,
      ...(nextStepRaw ? { nextStep: nextStepRaw } : {})
    }
  }
}

const STOP_LIKE_PATTERNS: RegExp[] = [
  /(?:仅|只|先|暂时只?)(?:讨论|商议|研讨|评估|出?方案|给方案)/,
  /(?:讨论|商议)为主/,
  /不要(?:动手|开工|开始做|实施|实现|改代码|写代码|推进)/,
  /暂停|先停(?:一下|下来|来)?|停一下|停下(?:来)?|搁置/,
  /(?:停止|终止|中止|取消)(?:施工|推进|执行|任务|接力|计划|阶段)/
]

/** 否定前缀窗口：命中词紧前方（≤8 字符、无标点分隔）出现否定词时不判为停止类意图（如「不要停止」） */
const STOP_NEGATOR_RE = /(?:不要|不可|不得|不能|不许|不允许|勿|别|禁止|无需|不用|先别|暂不)[^，。；！？、\n]{0,8}$/

/**
 * 判断用户输入是否「明确要求仅讨论 / 暂停 / 停止」（可复用的保守判定，宿主据此拒绝登记施工计划
 * 或自动重启施工——用户明确不动手时模型不能自行开工）。
 * 语义与边界：
 * - 只认显式措辞（仅讨论 / 暂停 / 停止施工 / 不要动手 等）；查不到显式表态返回 false。
 * - 有意偏保守拦截：停止类关键词命中即拦（含间接转述，如「客户暂停了另一个项目」）——本判定只挡
 *   可选的自主登记/自动重启，误拦有具名留痕、可由用户纠正；误放则违背用户不动手的指令。宁可误拦不误放。
 * - 否定豁免：命中词紧前方出现否定词（不要/不可/勿/暂不…）时不算（「不要停止」「不允许暂停」≠ 停止意图）。
 * - 判定对象是用户真实输入（Task.prompt / 追问原文等），模型自述或历史摘要不适用。
 */
export function isExplicitStopLikeIntent(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\s+/g, '')
  if (!normalized) return false
  for (const pattern of STOP_LIKE_PATTERNS) {
    for (const match of normalized.matchAll(new RegExp(pattern.source, 'g'))) {
      const before = normalized.slice(Math.max(0, (match.index ?? 0) - 14), match.index ?? 0)
      if (!STOP_NEGATOR_RE.test(before)) return true
    }
  }
  return false
}

/**
 * 登记资格守卫（纯函数，供事务内外复核与测试）：返回具名拒因；null = 允许登记。
 * 只放行「显式协议 + 合法的当前运行 + 可接力顶层领队」：过期运行、委派子单、无 Issue、Goal、
 * 会议/脑内会议/专项咨询/办公室、只读调查、待答待发、用户明确要求仅讨论/暂停/停止一律拒绝。
 */
export function relayPlanRejectReason(task: Task, runId: string): string | null {
  if (task.status !== 'running' || task.runId !== runId) return '当前运行已结束或已被新执行取代（过期运行），不能登记施工计划'
  if (task.parentTaskId) return '委派子单不能登记施工计划（施工计划归顶层领队所有）'
  if (!task.issueId) return '未关联 Issue 的任务不能登记施工计划'
  if (task.goalId) return 'Goal 模式与持续施工互斥，不能登记施工计划'
  if (task.council) return '脑内会议参会会话不能登记施工计划'
  if (task.consult) return '专项咨询会话不能登记施工计划'
  if (task.meetingId) return '会议会话不能登记施工计划'
  if (task.officeAgentId) return '办公室会话不能登记施工计划'
  if (task.investigation === true) return '只读调查不能登记施工计划'
  if (hasPendingRelayInput(task)) return '本任务仍有待答问题或待发送消息，先到的用户输入优先；处置完成后再登记施工计划'
  if (task.deliveryTransferToTaskId || task.parked || task.relayConclusion) return '已停放、转接或收官，不能登记计划'
  if (task.relayControl === 'pause' || task.relayControl === 'stop' || (!task.relayControl && !task.continuesFrom && isExplicitStopLikeIntent(task.prompt))) return '用户明确要求仅讨论、暂停或停止，不能登记施工计划'
  return null
}

export interface RelayPlanRegistrationResult {
  ok: boolean
  /** 与最近一次登记内容完全相同（同 runId + plan/reason/nextStep）时幂等忽略：不追加版本、不记时间线 */
  deduped?: boolean
  /** 登记后的计划版本数（relayPlans 长度） */
  version?: number
  plans?: RelayPlanEntry[]
  error?: string
}

/** 施工计划登记时间线文案（MCP / Prompt 两路共用同一措辞） */
export function relayPlanTimelineText(entry: Pick<RelayPlanEntry, 'plan' | 'reason' | 'nextStep'>, version: number): string {
  const next = entry.nextStep?.replace(/\s+/g, ' ').trim()
  return `📋 施工计划已登记（第 ${version} 版）— ${entry.reason.replace(/\s+/g, ' ').trim()}${next ? `；下一步：${next}` : ''}（计划正文 ${entry.plan.length} 字，存于任务 relayPlans）`
}

/**
 * 施工计划登记（双通道唯一落盘点）：在 TaskStore.transaction 内原子复核最新任务状态与运行身份，
 * 更新 { continuousRelay: true, relayPlans: [...历史, 新条目] } 并追加时间线事件。
 * 受理即落盘，无须等回合收尾或首棒完成；同 runId + 同内容的重复调用幂等（不追加、不记时间线）。
 * 任何拒绝都返回具名 error（失败须明确），绝不静默吞掉。
 */
export function registerRelayPlan(
  store: Pick<TaskStore, 'transaction'>,
  input: { taskId: string; runId: string; call: RelayPlanCall }
): RelayPlanRegistrationResult {
  try {
    return store.transaction((tx) => {
      const task = tx.get(input.taskId)
      if (!task) return { ok: false, error: '任务不存在或已删除，不能登记施工计划' }
      const reject = relayPlanRejectReason(task, input.runId) || relayHold(tx.list(), task.id)
      if (reject) return { ok: false, error: reject }
      if (tx.list().some(t => t.continuesFrom === task.id && t.issueId === task.issueId && t.status !== 'cancelled')) return { ok: false, error: '旧任务不可再登记计划' }
      const history = Array.isArray(task.relayPlans) ? task.relayPlans : []
      const last = history.at(-1)
      const { plan, reason, nextStep } = input.call
      if (last && last.plan === plan && last.reason === reason
        && (last.nextStep ?? undefined) === (nextStep ?? undefined)) {
        return { ok: true, deduped: true, version: last.version ?? history.length, plans: history }
      }
      const version = (last?.version ?? history.length) + 1
      const entry: RelayPlanEntry = {
        version,
        at: Date.now(),
        runId: input.runId,
        plan,
        reason,
        ...(nextStep ? { nextStep } : {})
      }
      const merged = [...history, entry]
      const capped = merged.length > RELAY_PLANS_MAX_ENTRIES ? merged.slice(merged.length - RELAY_PLANS_MAX_ENTRIES) : merged
      const expected: TaskExpectation = { status: 'running', runId: input.runId, executionOwner: task.executionOwner }
      const updated = tx.update(input.taskId, { continuousRelay: true, relayPlans: capped }, expected)
      if (!updated) return { ok: false, error: '任务状态已变化（非运行中或已换代），施工计划未登记' }
      const timeline = relayPlanTimelineText(entry, version)
      tx.appendEvent(input.taskId, { ts: Date.now(), kind: 'status' as const, text: timeline, execution: { runId: input.runId }, data: { relayPlan: entry } }, expected)
      return { ok: true, version, plans: capped }
    })
  } catch (error) {
    return { ok: false, error: `施工计划登记失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Prompt 模式回合收尾的宿主端口（MCP 模式受理时已当场落盘，无需此步） */
export interface RelayPlanSettlePorts {
  readonly store: Pick<TaskStore, 'get' | 'transaction'>
  note(taskId: string, text: string, expected?: TaskExpectation): void
}

/**
 * Prompt 模式回合收尾：从回合文本解析 <relay-plan> 标签并登记施工计划；返回剥离控制内容后的展示文本。
 * - 标签只认显式协议（完整闭合、reason 必填、不在代码块内、非示例回显），剥离与解析同一匹配器防残渣外漏。
 * - 委派子单/会议/脑内会议/专项咨询/办公室等受限宿主：只剥离不登记、不留痕（零噪音，与收官申报同规）。
 * - 其余拒绝（过期运行、Goal、待答待发、停止类意图等）具名 ⚠ 留痕；成功登记的时间线事件在事务内落盘。
 * - 传 isMcp=true 时只剥离不登记（MCP 通道已受理即落盘，正文标记按笔误处理）。
 */
export function settleRelayPlanFromText(
  ports: RelayPlanSettlePorts,
  taskId: string,
  task: Task,
  scanTexts: string[],
  finalText: string,
  claim: { runId: string; owner?: TaskExpectation['executionOwner'] },
  opts: { isMcp: boolean }
): string {
  if (!relayPlanTagSeen(...scanTexts, finalText)) return finalText
  const stripped = stripRelayPlan(finalText)
  if (opts.isMcp) return stripped
  const restricted = !!task.parentTaskId || !!task.council || !!task.consult || !!task.meetingId || !!task.officeAgentId
  if (restricted) return stripped
  const expected: TaskExpectation = { status: 'running', runId: claim.runId, executionOwner: claim.owner }
  const note = (text: string) => ports.note(taskId, text, expected)
  const raw = parseRelayPlanMerged(...scanTexts)
  if (!raw) {
    // 纯围栏代码块里的示例（解析时已掩蔽）静默剥离；围栏外的残缺/非法/示例复述标签才具名留痕
    if (relayPlanTagSeenOutsideFence(...scanTexts, finalText)) {
      note('⚠ 检测到 relay-plan 标记但未构成有效施工计划（需完整闭合、reason 必填、不在代码块内，且不要照抄示例），未登记')
    }
    return stripped
  }
  const sanitized = sanitizeRelayPlanCall(raw)
  if (!sanitized.ok) {
    note(`⚠ 施工计划未登记：${sanitized.error}`)
    return stripped
  }
  const result = registerRelayPlan(ports.store, { taskId, runId: claim.runId, call: sanitized.call })
  if (!result.ok) {
    note(`⚠ 施工计划未登记：${result.error}`)
    return stripped
  }
  return stripped
}

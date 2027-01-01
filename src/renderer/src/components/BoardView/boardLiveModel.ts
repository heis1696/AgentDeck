// 看板运行中卡片的纯函数层：实时动作摘要、工具参数与凭据脱敏、上下文占比计算及终态防护。
import type { Task, TaskContextUsage } from '../../../../shared/types'
import {
  describeTaskRuntimeStage,
  evaluateRuntimeSilence,
  getRuntimeStageMeta,
  type RuntimeStageId
} from '../../../../shared/runtime-status'
import {
  CONTEXT_WINDOW_SOURCE_LABELS,
  computeContextRatio,
  contextAlertTier,
  formatContextPercent,
  type ContextAlertTier
} from '../../../../shared/context-usage'
import { fmtTokens } from '../../api'
import { classifyTool } from '../../hooks/turnModel'

export type BoardLiveActionTone = 'live' | 'wait' | 'suspended' | 'quiet' | 'stalled'

export interface BoardLiveActionInfo {
  text: string
  tone: BoardLiveActionTone
}

export interface BoardContextMeterInfo {
  label: string
  ratio: number | null
  pctValue: number | null
  tier: ContextAlertTier
  title: string
}

const SAFE_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{1,36}$/
const SECRET_VALUE_RE = /(?:bearer\s+\S+|(?:sk|pk|rk|xox[baprs])-[A-Za-z0-9_-]{6,}|(?:gh[pousr]|github_pat|glpat)_[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{8,}|eyJ[A-Za-z0-9_-]{8,}|(?:token|password|passwd|secret|api[_-]?key|auth)\s*[:=]\s*\S+)/i
const RAW_ARG_OR_PATH_RE = /(?:[{}\[\]]|https?:\/\/|[A-Za-z]:\\|(?:^|\s)(?:~\/|\/(?:Users|home|etc|var|tmp|opt|usr|src|repo)\b)|["'`]|(?:^|\s)--?[A-Za-z0-9_-]+(?:\s|=|$)|\s&&\s|\s\|\|\s|\||\.env\b)/i
const UNSAFE_HEAD_PREFIX_RE = /^(?:[A-Za-z]:[\\/]|\/|~\/|\.\.?\/|https?:\/\/|[{[\-"'`])/i

/** 清理可能混入路径、JSON、命令行参数或凭据的文本；不安全时返回 undefined。 */
export function sanitizeRuntimeText(raw?: string): string | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return undefined
  if (SECRET_VALUE_RE.test(compact)) return undefined
  if (RAW_ARG_OR_PATH_RE.test(compact)) return undefined
  return compact.length > 36 ? `${compact.slice(0, 35)}…` : compact
}

/** 仅提取安全的工具标识符，丢弃 `·` / `:` / `(` / 空白之后的全部参数与路径。 */
export function extractSafeToolName(detail?: string): string | undefined {
  if (!detail || typeof detail !== 'string') return undefined
  const trimmed = detail.trim()
  if (!trimmed || UNSAFE_HEAD_PREFIX_RE.test(trimmed)) return undefined
  const head = trimmed.split(/\s*·\s*|\s*:\s+|(?=[({[\s])/)[0]?.replace(/:$/, '').trim() ?? ''
  if (!head || head.includes('.') || head.includes('/') || head.includes('\\') || head.includes(':')) return undefined
  if (!SAFE_TOOL_NAME_RE.test(head)) return undefined
  if (/^(?:http|https|ftp|file)$/i.test(head)) return undefined
  if (SECRET_VALUE_RE.test(head) || /^(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|AIza|AKIA|ASIA|eyJ)/i.test(head)) return undefined
  if (/\d{5,}/.test(head)) return undefined
  return head
}

/** 将安全工具名映射为克制的中文动作，绝不透出工具参数。 */
export function formatSafeToolAction(toolName?: string): string {
  if (!toolName) return '正在执行工具'
  const lower = toolName.toLowerCase()
  if (/web|fetch|url|http/.test(lower)) return '正在访问网页'
  if (/todo/.test(lower)) return '正在更新清单'
  if (/^(agent|task|delegate|invoke_subagent|subagent)/.test(lower)) return '正在调度子任务'
  const category = classifyTool(toolName)
  if (category === 'edits') return '正在编辑文件'
  if (category === 'commands') return '正在执行命令'
  if (category === 'reads') {
    return /^(grep|glob|search|find|ls)/.test(lower) ? '正在检索内容' : '正在读取文件'
  }
  if (lower === 'tool') return '正在执行工具'
  return `正在调用 ${toolName}`
}

/** 供 RunningBadge title 使用的详情脱敏：工具阶段仅留工具名，后台命令与危险审批理由丢弃参数。 */
export function sanitizeRunningBadgeDetail(phase: RuntimeStageId, detail?: string): string | undefined {
  if (!detail) return undefined
  if (phase === 'tool') return extractSafeToolName(detail)
  if (phase === 'background_wait') return undefined
  if (phase === 'waiting_permission') {
    const trimmed = detail.trim()
    if (trimmed.startsWith('审批 ')) {
      const rest = trimmed.slice(3).trim()
      const toolName = SAFE_TOOL_NAME_RE.test(rest) ? extractSafeToolName(rest) : undefined
      return toolName ? `审批 ${toolName}` : undefined
    }
    return undefined
  }
  return sanitizeRuntimeText(detail)
}

const PHASE_ACTION_LABELS: Partial<Record<RuntimeStageId, string>> = {
  preparing: '正在准备运行环境',
  triage: '正在动态思考分诊',
  starting: '正在启动后端会话',
  thinking: '正在思考推理',
  streaming: '正在生成回复',
  tool: '正在执行工具',
  waiting_permission: '等待权限审批',
  backend_settling: '等待后端收口',
  background_wait: '等待后台任务回调',
  adopting_delegates: '正在创建委派工作树',
  waiting_workers: '等待队员回报',
  waiting_investigate: '等待只读调查结果',
  waiting_borrow_approval: '等待编外借调审批',
  waiting_borrow: '等待编外借调执行',
  waiting_consult_confirm: '等待专项咨询确认',
  waiting_consult: '等待专员咨询回复',
  waiting_council: '等待脑内会议纪要',
  reclaiming_slot: '等待恢复并发槽',
  collecting_reports: '正在归档子单报告',
  summarizing_worker: '正在汇总子单结果',
  delivering_feedback: '正在回灌结果并续轮',
  waiting_user_question: '等待你选择选项',
  rechecking_relay: '正在核对施工收尾',
  integrating_git: '正在集成 Git 改动',
  waiting_merge_lock: '等待 Git 合并锁',
  finalizing_snapshot: '正在生成 Git 快照',
  flushing_events: '正在落盘事件日志'
}

/** 推导看板运行卡片面展示的当前具体动作；非运行态一律返回 null，杜绝终态残留过时动作。 */
export function describeBoardLiveAction(task: Task, now = Date.now()): BoardLiveActionInfo | null {
  if (task.status !== 'running') return null

  const suspended = task.suspended != null
  if (task.runtimeStatus) {
    const rt = task.runtimeStatus
    const meta = getRuntimeStageMeta(rt.phase)
    const silence = suspended ? null : evaluateRuntimeSilence(rt, now)
    const tone: BoardLiveActionTone = suspended
      ? 'suspended'
      : silence?.state === 'stalled'
        ? 'stalled'
        : silence?.state === 'quiet'
          ? 'quiet'
          : (rt.group === 'collab' || rt.phase === 'waiting_permission' || rt.phase === 'background_wait' || rt.phase === 'waiting_merge_lock')
            ? 'wait'
            : 'live'

    if (rt.phase === 'tool') {
      const toolName = extractSafeToolName(rt.detail)
      if (toolName) return { text: formatSafeToolAction(toolName), tone }
      if (rt.label && rt.label !== meta.label) {
        const safeCustom = sanitizeRuntimeText(rt.label)
        if (safeCustom) return { text: safeCustom, tone }
      }
      return { text: '正在执行工具', tone }
    }

    if (rt.phase === 'waiting_permission') {
      const raw = rt.detail?.trim() || rt.blocker?.label?.trim() || ''
      if (raw.startsWith('审批 ')) {
        const rest = raw.slice(3).trim()
        const toolName = SAFE_TOOL_NAME_RE.test(rest) ? extractSafeToolName(rest) : undefined
        if (toolName) return { text: `等待审批 · ${toolName}`, tone }
      }
      return { text: '等待权限审批', tone }
    }

    if (rt.phase === 'background_wait') {
      const count = rt.blocker?.count ?? task.backgroundWait?.tasks?.length ?? 0
      return { text: count > 1 ? `等待 ${count} 个后台回调` : '等待后台任务回调', tone }
    }

    if (rt.phase === 'waiting_workers') {
      const count = rt.blocker?.count ?? task.suspended?.waitingCount ?? 0
      return { text: count > 0 ? `等待 ${count} 个队员回报` : '等待队员回报', tone }
    }

    if (rt.phase === 'backend_settling') {
      return { text: rt.replyEmittedAt ? '回复已出，等待收口' : '等待后端收口', tone }
    }

    if (rt.label && rt.label !== meta.label) {
      const safeCustom = sanitizeRuntimeText(rt.label)
      if (safeCustom) return { text: safeCustom, tone }
    }

    return { text: PHASE_ACTION_LABELS[rt.phase] ?? meta.label, tone }
  }

  const stage = describeTaskRuntimeStage(task)
  if (stage) {
    if (stage.phase === 'background_wait') {
      const count = task.backgroundWait?.tasks?.length ?? 0
      return {
        text: count > 1 ? `等待 ${count} 个后台回调` : '等待后台任务回调',
        tone: suspended ? 'suspended' : 'wait'
      }
    }
    return {
      text: stage.label,
      tone: suspended ? 'suspended' : 'wait'
    }
  }

  return { text: '正在执行中', tone: 'live' }
}

/** 仅依据真实采集到的 TaskContextUsage 计算上下文占比；严禁估算或展示假百分比。 */
export function resolveBoardContextMeter(contextUsage?: TaskContextUsage): BoardContextMeterInfo | null {
  if (!contextUsage || typeof contextUsage.usedTokens !== 'number' || !Number.isFinite(contextUsage.usedTokens) || contextUsage.usedTokens <= 0) {
    return null
  }
  const ratio = computeContextRatio(contextUsage)
  if (ratio === null || !contextUsage.maxTokens) {
    return {
      label: `上下文 ${fmtTokens(contextUsage.usedTokens)}`,
      ratio: null,
      pctValue: null,
      tier: 'normal',
      title: `上下文已采样 ${fmtTokens(contextUsage.usedTokens)}（窗口上限未知）`
    }
  }
  const pctText = formatContextPercent(ratio)
  const pctValue = Math.round(Math.max(0, Math.min(100, ratio * 100)))
  const tier = contextAlertTier(contextUsage)
  const sourceLabel = contextUsage.maxTokensSource ? ` · ${CONTEXT_WINDOW_SOURCE_LABELS[contextUsage.maxTokensSource]}` : ''
  return {
    label: `上下文 ${pctText}`,
    ratio,
    pctValue,
    tier,
    title: `上下文窗口占用 ${pctText}（${fmtTokens(contextUsage.usedTokens)} / ${fmtTokens(contextUsage.maxTokens)}${sourceLabel}）`
  }
}

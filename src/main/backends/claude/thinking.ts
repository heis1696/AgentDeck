import type { ThinkingLevel } from '../../../shared/types'
import { ladderFor, resolveThinkingLevel } from '../../../shared/thinking'

/** 思考档位 → Claude Code 的思考预算 env（off 显式 0 关闭思考；max=31999 是协议上限；xhigh 介于 high 与 max 之间） */
const MAX_THINKING_TOKENS: Record<ThinkingLevel, number> = { off: 0, low: 4000, medium: 10000, high: 20000, xhigh: 26000, max: 31999 }

/** CLAUDE_CODE_EFFORT_LEVEL 只认这五档（off 走预算 env 关闭，不发 effort） */
const CLAUDE_EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * 思考档位 → claude 的两个 env：新模型走 CLAUDE_CODE_EFFORT_LEVEL（2.1.286 实测，
 * 档位 low/medium/high/xhigh/max；环境变量优先级最高，模型不支持时 CLI 自动不发），
 * 老模型（非自适应思考）走 MAX_THINKING_TOKENS 固定预算。off 只发预算 =0（现状）。
 * 档位经通用换算器（agent 显式协议/自定义梯子优先，默认 claude-effort）。
 */
export function claudeThinkingEnv(thinking: ThinkingLevel, thinkingProtocol?: string, model?: string): Record<string, string> {
  const { ladder } = ladderFor({ backend: 'claude', model, thinkingProtocol }, null)
  const resolved = resolveThinkingLevel(ladder, thinking, { canDisable: true })
  if (resolved.value === 'off') return { MAX_THINKING_TOKENS: '0' }
  const budget: number = MAX_THINKING_TOKENS[resolved.value as ThinkingLevel] ?? MAX_THINKING_TOKENS[thinking]
  const effort: Record<string, string> = CLAUDE_EFFORT_VALUES.includes(resolved.value) ? { CLAUDE_CODE_EFFORT_LEVEL: resolved.value } : {}
  return { ...effort, MAX_THINKING_TOKENS: String(budget) }
}

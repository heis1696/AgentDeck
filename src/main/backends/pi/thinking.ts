import { explicitThinkingLadder, resolveThinkingLevel } from '../../../shared/thinking'
import type { ThinkingLevel } from '../../../shared/types'

const PI_THINKING_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * 思考强度 → Pi 原生 7 档（off/minimal/low/medium/high/xhigh/max）。
 * 优先使用 explicitThinkingLadder(thinkingProtocol)，结果超出合法集时回退默认 7 档。
 */
export function piThinkingLevel(thinking: ThinkingLevel, thinkingProtocol?: string): string {
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : [...PI_THINKING_LEVELS]
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: true }).value
  return PI_THINKING_LEVELS.includes(value)
    ? value
    : resolveThinkingLevel([...PI_THINKING_LEVELS], thinking, { canDisable: true }).value
}

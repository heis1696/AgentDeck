import type { AgentBackend } from '../types'

/** Windows CreateProcess 命令行总长 32767 字符上限：developer_instructions 做保守截断，完整人设仍可经 agentdeck_context 取回 */
const CODEX_DEV_INSTRUCTIONS_MAX = 14_000

export function codexSystemArgs(systemPrompt?: string): string[] {
  const trimmedSystem = systemPrompt?.trim()
  const boundedSystem = trimmedSystem && trimmedSystem.length > CODEX_DEV_INSTRUCTIONS_MAX
    ? `${trimmedSystem.slice(0, CODEX_DEV_INSTRUCTIONS_MAX)}…`
    : trimmedSystem
  return boundedSystem ? ['-c', `developer_instructions=${JSON.stringify(boundedSystem)}`] : []
}

type CompactRule = Parameters<AgentBackend['start']>[0]['autoCompact']

export function codexCompactConfig(rule: CompactRule): Record<string, number> {
  if (!rule) return {}
  if (rule.mode === 'off') return { model_post_turn_compact_threshold_percent: 0 }
  return {
    model_post_turn_compact_threshold_percent: rule.threshold,
    ...(rule.tokenLimit === undefined ? {} : { model_auto_compact_token_limit: rule.tokenLimit })
  }
}

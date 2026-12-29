// 动态思考强度与分诊师（ag_triage）共享契约：主进程、preload 与渲染层共用的常量、类型与纯函数。
import type { ThinkingLevel, ThinkingSource } from './types'
import { isPredictionAgent } from './composer-prediction'
import { isForgeAgent } from './forge'
import { isGitAgent } from './git-ui'

export const TRIAGE_AGENT_ID = 'ag_triage'
export const TRIAGE_SKILL_NAME = 'thinking-triage'
/** 技能内容版本：内置正文升级时 +1（同时把旧正文逐字追加进 prompts/triage.ts 的 TRIAGE_SKILL_BODIES_PREVIOUS） */
export const TRIAGE_SKILL_VERSION = 3

export function isTriageAgent(agent: { id: string }): boolean {
  return agent.id === TRIAGE_AGENT_ID
}

/** 系统内置专用 Agent（锻造师 + 分诊师 + Git 助手）：不进常规任务/委派/会议/自动化/目标执行名单，不可导出或被锻造师改进 */
export function isSystemAgent(agent: { id: string }): boolean {
  return isPredictionAgent(agent) || isForgeAgent(agent) || isTriageAgent(agent) || isGitAgent(agent)
}

export const THINKING_RANK: Readonly<Record<ThinkingLevel, number>> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5
}

// 自动升档阶梯保持既有 5 步（off→low→medium→high→max）；xhigh 只能显式选，升档时直接进 max
const THINKING_ORDER: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high', 'max']

/** 自动升档安全网纯函数：off→low→medium→high→max、xhigh→max；已到 max 返回 null */
export function nextEscalatedThinkingLevel(current?: ThinkingLevel): ThinkingLevel | null {
  if (!current) return 'high'
  if (current === 'xhigh') return 'max'
  const idx = THINKING_ORDER.indexOf(current)
  if (idx < 0 || idx >= THINKING_ORDER.length - 1) return null
  return THINKING_ORDER[idx + 1]
}

export type TriageAssessKind = 'task' | 'followup' | 'delegate' | 'goal' | 'handoff'

export interface TriageAssessInput {
  /** 前端请求标识，供 triage:cancel 精确中止 */
  requestId?: string
  prompt: string
  handoff?: string
  agentId?: string
  workdir?: string
  /** 追问场景携带：当前任务已生效档位，供迟滞防抖与分诊参考 */
  currentThinking?: ThinkingLevel
  kind: TriageAssessKind
}

export interface TriageDecision {
  level: ThinkingLevel
  reason: string
  /** 追问迟滞保缓存触发时：rawLevel 为分诊师原始建议，level 为最终采纳档位 */
  rawLevel?: ThinkingLevel
  cachePreserved?: boolean
  source: Extract<ThinkingSource, 'triage' | 'fallback'>
  via: 'preset-http' | 'backend-cli' | 'fallback'
  durationMs: number
}

export type TriageAssessResult =
  | { ok: true; decision: TriageDecision }
  | { ok: false; error: string; fallback: ThinkingLevel; cancelled?: boolean }

// 静态思考档位与时间线标签。
import { isThinkingLevel, type Task, type ThinkingLevel } from '../../shared/types'
import type { AgentLike } from '../collab-types'

/** 思考档位标签（任务时间线状态事件用） */
export const THINKING_LABEL: Record<ThinkingLevel, string> = { off: '关', low: '低', medium: '中', high: '高', xhigh: '超高', max: '极致' }

/** 静态思考档位解析（DT-1 铁律：绝不把 'auto' 传入后端）：优先任务显式档位，其次 Agent 固定 5 档 */
export function resolveStaticThinking(task: Pick<Task, 'thinking'>, agent?: Pick<AgentLike, 'thinking'>): ThinkingLevel | undefined {
  if (task.thinking && isThinkingLevel(task.thinking)) return task.thinking
  if (agent?.thinking && isThinkingLevel(agent.thinking)) return agent.thinking
  return undefined
}

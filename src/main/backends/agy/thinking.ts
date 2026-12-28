import type { ThinkingLevel } from '../../../shared/types'
import { explicitThinkingLadder, resolveThinkingLevel } from '../../../shared/thinking'

/** agy --effort 只收这四档（实测默认旗舰系列无 max 档，最高为 xhigh） */
const AGY_EFFORT_VALUES: readonly string[] = ['low', 'medium', 'high', 'xhigh']
/** agy 的思考协议梯子（协议表 agy-effort，无关闭档）：关/低 → low、中 → medium、高 → high、超高/极致 → xhigh */
const AGY_EFFORT_LADDER = ['low', 'medium', 'high', 'xhigh']

/**
 * 思考档位 → agy --effort 原生档。默认走协议表 agy-effort（off 落最低档 low，和旧行为一致）；
 * agent 显式设了思考协议/自定义梯子时用它换算，结果超出 agy 词表时回退默认梯子换算。
 */
export function agyEffortLevel(thinking: ThinkingLevel, thinkingProtocol?: string): string {
  const explicit = explicitThinkingLadder(thinkingProtocol)
  const ladder = explicit?.length ? explicit : AGY_EFFORT_LADDER
  const value = resolveThinkingLevel(ladder, thinking, { canDisable: false }).value
  return AGY_EFFORT_VALUES.includes(value) ? value : resolveThinkingLevel(AGY_EFFORT_LADDER, thinking, { canDisable: false }).value
}

/** 模型名是否已自带思考档位后缀（如 gemini-3.8-flash-low / Gemini 4 Neon (High)）：
 *  实测 agy 收到自带档位的 --model 与不同的 --effort 会直接报 conflicts with --effort 失败。 */
export function hasExplicitEffort(model: string): boolean {
  return /(?:-(?:low|medium|high|xhigh|max)|\s*\((?:low|medium|high|xhigh|max)\))$/i.test(model.trim())
}

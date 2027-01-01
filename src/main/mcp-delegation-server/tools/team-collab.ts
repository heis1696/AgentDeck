// 联合攻坚工具：计划提交/改版、本组阻塞、最终验证记录。
import type { TeamCollabActionResult, TeamCollabActions } from '../../team-collab/tools'
import type { McpToolCallOutcome } from '../types'
import { type ToolCallContext, awaitingUserQuestionError } from '../context'

const fail = (error: string): McpToolCallOutcome => ({ isError: true, payload: { ok: false, error } })

async function act(
  ctx: ToolCallContext,
  role: TeamCollabActions['role'],
  action: (port: TeamCollabActions) => Promise<TeamCollabActionResult>,
  nextStep: string
): Promise<McpToolCallOutcome> {
  const port = ctx.entry.binding.teamCollab
  if (port?.role !== role) return fail(`仅联合攻坚${role === 'coordinator' ? '总协调' : '协作队长'}可调用此工具。`)
  if (ctx.runState.awaitingUserQuestion) return awaitingUserQuestionError('协作操作')
  if (role === 'coordinator' && ctx.runState.inFlightAsyncAccepts > 0) return fail('仍有受理中的异步协作，请稍后再试。')
  const result = await action(port)
  if (!result.ok) return fail(result.error)
  ctx.runState.mcpMutationSeq++
  return { isError: false, payload: { ...result, nextStep } }
}

const version = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

export async function teamPlan(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { expectedVersion, plan } = ctx.args
  if (!version(expectedVersion) || plan === undefined) return fail('expectedVersion（非负整数）与 plan 均必填。')
  return act(ctx, 'coordinator', port => port.plan({ expectedVersion, plan }), '计划已生效，旧审核与验证已撤销。按依赖顺序派单。')
}

export async function teamBlock(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { planVersion, blocker } = ctx.args
  if (!version(planVersion) || typeof blocker !== 'string') return fail('planVersion（整数）与 blocker（字符串）均必填。')
  return act(ctx, 'captain', port => port.block({ planVersion, blocker }),
    '阻塞已记录并显示在主 Issue。不会中途通知总协调，可继续处理不受阻的工作，结束时在报告写明。')
}

export async function teamVerify(ctx: ToolCallContext): Promise<McpToolCallOutcome> {
  const { planVersion, sha, evidence } = ctx.args
  if (!version(planVersion) || typeof sha !== 'string' || typeof evidence !== 'string') {
    return fail('planVersion（整数）、sha 与 evidence（字符串）均必填。')
  }
  return act(ctx, 'coordinator', port => port.verify({ planVersion, sha, evidence }),
    '验证已记录，由宿主交付；此后任何新提交都会使验证失效。请结束回复。')
}

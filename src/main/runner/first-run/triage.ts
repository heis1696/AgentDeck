// 首跑的思考强度：是否需要分诊、静态定档，以及分诊节点与档位落库。
import type { TriageAssessInput, TriageAssessResult } from '../../../shared/triage'
import { isThinkingLevel } from '../../../shared/types'
import { runCondition } from '../../execution/identity'
import type { FlowContext } from '../../pipeline/flow'
import { resolveStaticThinking, THINKING_LABEL } from '../thinking'
import type { FirstRunTriagePorts } from './ports'
import type { FirstRunFrame, FirstRunProgress, RunState } from './state'

/** 返回是否需要分诊节点；不需要时直接写入静态档位 */
export function planThinking(ports: FirstRunTriagePorts, run: FirstRunFrame, progress: FirstRunProgress): boolean {
  const { taskId, task, backend, claim } = run
  const { me, office } = run.hostCtx
  const needsTriage = !(task.thinking && isThinkingLevel(task.thinking))
    && !task.skipTriage
    && !task.council
    && !task.consult
    && !office
    && me?.thinking === 'auto'
    && !!backend.thinkingSwitchMode
    && backend.thinkingSwitchMode !== 'none'
    && !!ports.triageAssessor
  if (!needsTriage) {
    progress.state.resolvedThinking = resolveStaticThinking(task, me)
    if (task.thinking && isThinkingLevel(task.thinking) && task.thinkingSource && task.thinkingSource !== 'agent') {
      ports.note(taskId, `思考强度：${THINKING_LABEL[task.thinking]}${task.thinkingReason ? `（${task.thinkingReason}）` : ''}`, runCondition(claim))
    }
  }
  return needsTriage
}

export async function routeThinking(ports: FirstRunTriagePorts, run: FirstRunFrame, progress: FirstRunProgress, ctx: FlowContext<RunState>): Promise<void> {
  const { taskId, task, claim } = run
  ports.runtimeStatus?.setPhase(taskId, 'triage', { runId: claim.runId, detail: '评估任务复杂度与思考强度' })
  const latest = ports.store.get(taskId) ?? task
  const kind: TriageAssessInput['kind'] = latest.parentTaskId
    ? 'delegate'
    : latest.goalId
      ? 'goal'
      : latest.continuesFrom
        ? 'handoff'
        : 'task'
  let res: TriageAssessResult
  try {
    res = await ports.triageAssessor!({
      prompt: latest.prompt,
      handoff: latest.handoff,
      agentId: latest.agentId,
      workdir: latest.workdir,
      kind
    })
  } catch (err) {
    res = { ok: false, error: err instanceof Error ? err.message : String(err), fallback: 'medium' }
  }
  ports.touchWatchdog(taskId)
  if (!ports.isCurrentRun(claim)) {
    progress.state.benign = true
    ctx.interrupted = { reason: '分诊返回时执行已换手' }
    return
  }
  if (res.ok) {
    const { level, reason } = res.decision
    progress.state.resolvedThinking = level
    ports.store.updateIf(taskId, runCondition(claim), {
      thinking: level,
      thinkingSource: 'triage',
      thinkingReason: reason
    })
    ports.note(taskId, `思考强度：${THINKING_LABEL[level]}（分诊师：${reason}）`, runCondition(claim))
    ports.pushTask(taskId)
  } else {
    const level = res.fallback
    const reason = res.error.slice(0, 120)
    progress.state.resolvedThinking = level
    ports.store.updateIf(taskId, runCondition(claim), {
      thinking: level,
      thinkingSource: 'fallback',
      thinkingReason: reason
    })
    ports.note(taskId, `思考强度：${THINKING_LABEL[level]}（分诊降级：${reason}）`, runCondition(claim))
    ports.pushTask(taskId)
  }
}

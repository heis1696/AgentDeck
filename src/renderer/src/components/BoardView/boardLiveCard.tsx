// 看板运行中卡片的实时信息条：订阅 useRuntimeTask，直接展示 Agent、脱敏后的具体动作、真实子任务进度与上下文占比。
import type { Task } from '../../../../shared/types'
import { useRuntimeTask } from '../../hooks/useRuntimeStatus'
import { describeBoardLiveAction, resolveBoardContextMeter } from './boardLiveModel'
import './boardLiveCard.css'

export function BoardRunningLive({ task: item, agentId, agentLabel, suspended, now, workerDone, workerTotal }: {
  task: Task
  agentId?: string
  agentLabel: string
  suspended: boolean
  now: number
  workerDone: number
  workerTotal: number
}) {
  const task = useRuntimeTask(item)
  if (task.status !== 'running') return null

  const action = describeBoardLiveAction(task, now)
  if (!action) return null

  const context = resolveBoardContextMeter(task.contextUsage)
  const hasFooter = workerTotal > 0 || context !== null
  const phaseAttr = task.runtimeStatus?.phase ?? (suspended ? 'suspended' : 'running')

  return (
    <div
      className={`board-live-strip is-${action.tone}`}
      data-live-card={task.id}
      data-live-phase={phaseAttr}
    >
      <div className="board-live-action-row">
        {agentId ? (
          <span className="board-agent-name board-live-agent" title={`队员：${agentLabel}`}>
            {agentLabel}
          </span>
        ) : (
          <span
            className="board-live-agent is-fallback"
            title={`未绑定命名 Agent（后端：${task.backend || '未知'}）`}
          >
            未指定队员
          </span>
        )}
        <span className={`board-live-action is-${action.tone}`} data-live-action title={action.text}>
          {action.text}
        </span>
      </div>

      {hasFooter && (
        <div className="board-live-metrics">
          {workerTotal > 0 && (
            <span className="board-live-subtasks" title="下属独立子单完成进度">
              子任务 {workerDone} / {workerTotal}
            </span>
          )}
          {context !== null && (
            <span
              className={`board-live-context is-${context.tier}${context.ratio === null ? ' is-unbounded' : ''}`}
              data-live-context
              title={context.title}
            >
              {context.label}
            </span>
          )}
        </div>
      )}

      {context !== null && context.pctValue !== null && (
        <div
          className="board-live-meter"
          role="progressbar"
          aria-label="上下文占比"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={context.pctValue}
          aria-valuetext={context.label}
          title={context.title}
        >
          <span className={`board-live-meter-fill is-${context.tier}`} style={{ width: `${context.pctValue}%` }} />
        </div>
      )}
    </div>
  )
}

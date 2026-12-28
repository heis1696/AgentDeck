// 运行檐：运行 / 排队中的实时状态条。
import { BrainCircuit, MessageSquare, Users, Wrench } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { fmtTime } from '../../api'
import { isParkedQueued, isSuspendedRunning, suspendedDetailLabel } from '../../labels'
import { ElapsedTime } from '../../ui/ElapsedTime'
import type { useRunRailInfo } from './useRunRailInfo'

type RunRailInfo = ReturnType<typeof useRunRailInfo>

interface RunRailProps {
  focusedTask: Task
  statusLabel: string
  currentActivity: RunRailInfo['currentActivity']
  turns: { length: number }
  lastEventAt: number
  runningWorkersCount: number
  runningCouncil: RunRailInfo['runningCouncil']
  handleFocusNode: (nodeId: string) => void
  runningConsult: RunRailInfo['runningConsult']
  pinConsultSplit: (consultId: string, parentTaskId: string, title: string) => void
}

export function RunRail({
  focusedTask, statusLabel, currentActivity, turns, lastEventAt, runningWorkersCount, runningCouncil, handleFocusNode, runningConsult, pinConsultSplit
}: RunRailProps) {
  return (
    <div className={`run-rail wb-run-rail status-${focusedTask.status}${isSuspendedRunning(focusedTask) ? ' is-suspended' : focusedTask.status === 'running' ? ' is-live' : ''}`} role="status" aria-live="polite">
      <div className="wb-run-rail-inner">
        <span className="run-rail-pulse" aria-hidden="true" />
        <strong className="run-rail-state">{statusLabel}</strong>
        {isSuspendedRunning(focusedTask) ? (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span className="run-rail-item is-suspended-detail" title={suspendedDetailLabel(focusedTask)}>
              {suspendedDetailLabel(focusedTask)}
            </span>
          </>
        ) : currentActivity && (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span className="run-rail-item is-activity" aria-hidden="true" title={currentActivity.title}>
              {currentActivity.started && <Wrench size={11} aria-hidden="true" />}
              {currentActivity.label}
            </span>
          </>
        )}
        <span className="run-rail-item" aria-hidden="true">
          {focusedTask.status === 'running'
            ? <ElapsedTime startedAt={focusedTask.startedAt} endedAt={focusedTask.endedAt} running prefix="已用 " fallback="已用 0s" />
            : isParkedQueued(focusedTask) ? '等你启动' : '等待调度'}
        </span>
        <span className="run-rail-sep" aria-hidden="true">·</span>
        <span className="run-rail-item">{turns.length} 回合</span>
        {lastEventAt > 0 && (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span className="run-rail-item" aria-hidden="true">最近事件 {fmtTime(lastEventAt)}</span>
          </>
        )}
        {runningWorkersCount > 0 && (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <span className="run-rail-item is-squad" aria-hidden="true">
              <Users size={11} aria-hidden="true" /> {runningWorkersCount} 队员运行中
            </span>
          </>
        )}
        {runningCouncil && (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className="run-rail-item is-squad"
              onClick={() => handleFocusNode(`council:${runningCouncil.id}`)}
              title={`打开脑内会议：${runningCouncil.topic}`}
            >
              <BrainCircuit size={11} aria-hidden="true" /> 脑内会议 {runningCouncil.currentRound}/{runningCouncil.plannedRounds}
            </button>
          </>
        )}
        {runningConsult && (
          <>
            <span className="run-rail-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className="run-rail-item is-squad"
              onClick={() => pinConsultSplit(runningConsult.id, runningConsult.parentTaskId, `咨询 · ${runningConsult.targetAgentName}`)}
              title={`打开右侧分屏查看向「${runningConsult.targetAgentName}」的专项咨询实况`}
            >
              <MessageSquare size={11} aria-hidden="true" />
              {runningConsult.status === 'pending_confirm' ? `待确认咨询 ${runningConsult.targetAgentName}` : `正在咨询 ${runningConsult.targetAgentName}`}
            </button>
          </>
        )}
      </div>
      <span className="run-rail-bar" aria-hidden="true"><i /></span>
    </div>
  )
}

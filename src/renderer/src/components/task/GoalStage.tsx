import { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleDashed, Pause, Play, RefreshCw, RotateCw, Target, Trash2, XCircle, Zap } from 'lucide-react'
import { bridge, fmtDuration, fmtTime } from '../../api'
import { ui } from '../../ui/interaction-center'
import { GOAL_STATUS_COLORS, GOAL_STATUS_LABELS } from '../../labels'
import type { Goal, GoalCheckpoint, Task } from '../../../../shared/types'
import { GoalCreateDialog } from '../goal/GoalCreateDialog'
import { goalActions } from '../goal/GoalPanel'

export interface GoalStageProps {
  task: Task
  issueId: string
  goal: Goal | null
  onGoalDeleted?: () => void
}

/**
 * 主舞台专用的「目标模式」全宽视图：
 * 取代过去的窄浮窗，清晰展示目标陈述、轮次/时长预算、验收条件、护栏状态与每轮 Checkpoint。
 */
export function GoalStage({ task, issueId, goal, onGoalDeleted }: GoalStageProps) {
  const [checkpoints, setCheckpoints] = useState<GoalCheckpoint[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const seqRef = useRef(0)

  const loadCheckpoints = useCallback(async (goalId: string) => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      const cps = await bridge.goals.checkpoints(goalId)
      if (seq !== seqRef.current) return
      setCheckpoints(cps)
    } catch (cause) {
      if (seq !== seqRef.current) return
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!goal?.id) {
      setCheckpoints([])
      return
    }
    void loadCheckpoints(goal.id)
  }, [goal?.id, goal?.runCount, loadCheckpoints])

  const act = async (key: 'start' | 'pause' | 'continue') => {
    if (!goal || busy) return
    setBusy(true)
    try {
      const call = key === 'start' ? bridge.goals.start : key === 'pause' ? bridge.goals.pause : bridge.goals.continue
      const res = await call(goal.id)
      if (!res.ok) ui.toast.error(`目标操作失败：${res.error ?? '未知错误'}`)
    } catch (cause) {
      ui.toast.error(cause instanceof Error ? cause.message : '目标操作失败')
    } finally {
      setBusy(false)
    }
  }

  const cancelGoal = async () => {
    if (!goal || busy) return
    const yes = await ui.confirm({
      title: '取消目标模式？',
      body: '会停止当前正在运行的目标任务，并将目标标为已取消。目标、轮次和 checkpoint 记录保留。',
      danger: true,
      confirmText: '取消目标'
    })
    if (!yes) return
    setBusy(true)
    try {
      const res = await bridge.goals.cancel(goal.id)
      if (!res.ok) ui.toast.error(`取消失败：${res.error ?? '未知错误'}`)
    } finally {
      setBusy(false)
    }
  }

  const removeGoal = async () => {
    if (!goal || busy) return
    const yes = await ui.confirm({
      title: '清除目标模式',
      body: '将删除该目标及其全部 checkpoint 记录，运行中的任务会被取消。清除后可重新开启。',
      danger: true,
      confirmText: '清除'
    })
    if (!yes) return
    setBusy(true)
    try {
      const res = await bridge.goals.delete(goal.id)
      if (res.ok) onGoalDeleted?.()
      else ui.toast.error(`清除失败：${res.error ?? '未知错误'}`)
    } finally {
      setBusy(false)
    }
  }

  if (!goal) {
    return (
      <div className="wb-stage-editorial">
        <div className="wb-goal-empty">
          <Target size={24} aria-hidden="true" />
          <h2>尚未开启目标模式</h2>
          <p>开启后 Agent 会围绕同一目标自动推进、每轮留存 Checkpoint 并校验完成条件，直到全部达成或触发安全护栏。</p>
          <button type="button" className="btn primary" onClick={() => setCreateOpen(true)}>
            <Zap size={14} aria-hidden="true" /> 创建并开启目标模式
          </button>
        </div>
        {createOpen && (
          <GoalCreateDialog
            issueId={issueId}
            prefill={{ text: task.title, workdir: task.workdir, agentId: task.agentId, backend: task.backend }}
            onClose={() => setCreateOpen(false)}
          />
        )}
      </div>
    )
  }

  const actions = goalActions(goal.status, goal)
  const criteria = goal.acceptanceCriteria?.length
    ? goal.acceptanceCriteria.map((c) => ({ id: c.id, text: c.text, passed: c.status === 'passed', evidence: c.evidence }))
    : goal.completionConditions.map((text, idx) => ({ id: String(idx), text, passed: goal.status === 'completed', evidence: undefined }))
  const passedCount = criteria.filter((c) => c.passed).length

  return (
    <div className="wb-stage-editorial">
      <section className="wb-goal-hero">
        <div className="wb-goal-hero-top">
          <span className="wb-goal-badge" style={{ color: GOAL_STATUS_COLORS[goal.status] }}>
            <Target size={14} aria-hidden="true" />
            {GOAL_STATUS_LABELS[goal.status]}
          </span>
          <div className="wb-goal-actions">
            {actions.map(({ key, label }) => (
              <button key={key} type="button" className="btn primary" disabled={busy} onClick={() => void act(key)}>
                {key === 'pause' ? <Pause size={13} aria-hidden="true" /> : key === 'continue' ? <RotateCw size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
                <span>{label}</span>
              </button>
            ))}
            {!['completed', 'cancelled'].includes(goal.status) && (
              <button type="button" className="btn" disabled={busy} onClick={() => void cancelGoal()} title="停止并取消目标">
                <XCircle size={13} aria-hidden="true" /> 取消目标
              </button>
            )}
            <button type="button" className="btn danger" disabled={busy} onClick={() => void removeGoal()} title="删除目标记录">
              <Trash2 size={13} aria-hidden="true" /> 清除
            </button>
          </div>
        </div>
        <h2 className="wb-goal-title">{goal.text}</h2>
        <div className="wb-goal-metrics">
          <div className="wb-goal-metric">
            <span>轮次预算</span>
            <strong>{goal.runCount} / {goal.maxRuns} 轮</strong>
          </div>
          <div className="wb-goal-metric">
            <span>累计耗时</span>
            <strong>{fmtDuration(goal.totalDurationMs) || '0s'} / {fmtDuration(goal.maxDurationMs)}</strong>
          </div>
          <div className="wb-goal-metric">
            <span>护栏与验收</span>
            <strong>验收 {passedCount}/{criteria.length} · 拦截 {goal.blockCount ?? 0}/{goal.blockCap ?? 8}</strong>
          </div>
        </div>
        {(goal.blockedReason || goal.stopReason) && (
          <div className="wb-goal-reason">
            {goal.blockedReason || goal.stopReason}
          </div>
        )}
      </section>

      <section className="wb-goal-section">
        <h3>验收条件</h3>
        <div className="wb-goal-criteria">
          {criteria.map((item) => (
            <div key={item.id} className={`wb-goal-criterion${item.passed ? ' is-passed' : ''}`}>
              {item.passed ? <CheckCircle2 size={14} aria-hidden="true" /> : <CircleDashed size={14} aria-hidden="true" />}
              <span>{item.text}</span>
              {item.evidence && <span className="wb-goal-evidence">{item.evidence}</span>}
            </div>
          ))}
        </div>
      </section>

      <section className="wb-goal-section">
        <div className="wb-goal-sec-head">
          <h3>阶段 Checkpoint</h3>
          {goal.id && (
            <button type="button" className="btn ghost" disabled={loading} onClick={() => void loadCheckpoints(goal.id)}>
              <RefreshCw size={12} aria-hidden="true" /> 刷新
            </button>
          )}
        </div>
        {error && <div className="data-state-banner" role="alert">{error}</div>}
        {!loading && checkpoints.length === 0 && (
          <div className="list-empty">还没有 Checkpoint——每轮执行结束后由目标控制器自动生成摘要。</div>
        )}
        <div className="wb-goal-checkpoints">
          {checkpoints.map((cp) => (
            <article key={cp.id} className="wb-goal-cp">
              <div className="wb-goal-cp-head">
                <span className="badge">第 {cp.phaseIndex + 1} 轮</span>
                <time>{fmtTime(cp.createdAt)}</time>
                {cp.durationMs ? <span className="dim">{fmtDuration(cp.durationMs)}</span> : null}
              </div>
              <p>{cp.summary}</p>
              {cp.nextPlan && <div className="wb-goal-cp-next">下一步：{cp.nextPlan}</div>}
            </article>
          ))}
        </div>
      </section>
    </div>
  )
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Clock, X } from 'lucide-react'
import type { Issue, Task } from '../../../../shared/types'

// ---------------------------------------------------------------------------
// Issue 待审查提醒：本机偏好 + 按 Issue/执行轮次的去重记录（localStorage，容错降级）。
// 不自动审核：仅当「普通任务已完成 + Issue 处于 in_review + 超过提醒间隔」且用户回看
// 任务详情时，展示非阻塞浮层（审核通过 / 稍后提醒 / 关闭）。
// ---------------------------------------------------------------------------

export const REVIEW_INTERVAL_STORAGE_KEY = 'agentdeck:issue-review-reminder-interval'
export const REVIEW_DISMISS_STORAGE_KEY = 'agentdeck:issue-review-reminder-dismissed'
export const DEFAULT_REVIEW_INTERVAL: ReviewInterval = '60'

export type ReviewInterval = 'off' | '15' | '30' | '60' | '240' | '1440'

export const REVIEW_INTERVAL_OPTIONS: ReadonlyArray<{ value: ReviewInterval; label: string }> = [
  { value: 'off', label: '关闭' },
  { value: '15', label: '15 分钟' },
  { value: '30', label: '30 分钟' },
  { value: '60', label: '1 小时（默认）' },
  { value: '240', label: '4 小时' },
  { value: '1440', label: '1 天' }
]

export const REVIEW_INTERVAL_MINUTES: Record<ReviewInterval, number> = {
  off: 0, '15': 15, '30': 30, '60': 60, '240': 240, '1440': 1440
}

export function isReviewInterval(value: unknown): value is ReviewInterval {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REVIEW_INTERVAL_MINUTES, value)
}

/** 关闭 → null（永不提醒）；非法值回落默认 1 小时 */
export function reviewIntervalMs(interval: ReviewInterval): number | null {
  const minutes = isReviewInterval(interval) ? REVIEW_INTERVAL_MINUTES[interval] : REVIEW_INTERVAL_MINUTES[DEFAULT_REVIEW_INTERVAL]
  return minutes > 0 ? minutes * 60_000 : null
}

export function readReviewInterval(): ReviewInterval {
  try {
    const raw = localStorage.getItem(REVIEW_INTERVAL_STORAGE_KEY)
    return isReviewInterval(raw) ? raw : DEFAULT_REVIEW_INTERVAL
  } catch {
    return DEFAULT_REVIEW_INTERVAL
  }
}

export function writeReviewInterval(value: ReviewInterval) {
  try {
    localStorage.setItem(REVIEW_INTERVAL_STORAGE_KEY, isReviewInterval(value) ? value : DEFAULT_REVIEW_INTERVAL)
  } catch {
    /* 配额/隐私模式等失败静默：偏好仅本机，可丢失 */
  }
}

export interface ReviewDismissal {
  /** 稍后提醒/关闭的时刻（epoch ms） */
  at: number
  kind: 'snooze' | 'dismiss'
}

export type ReviewDismissMap = Record<string, ReviewDismissal>

export function readReviewDismissals(): ReviewDismissMap {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(REVIEW_DISMISS_STORAGE_KEY) ?? '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: ReviewDismissMap = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const item = value as Partial<ReviewDismissal> | null
      if (item && typeof item.at === 'number' && (item.kind === 'snooze' || item.kind === 'dismiss')) {
        out[key] = { at: item.at, kind: item.kind }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function writeReviewDismissals(map: ReviewDismissMap) {
  try {
    const keys = Object.keys(map)
    // 只保留最近 300 条，防无限膨胀
    const trimmed: ReviewDismissMap = {}
    for (const key of keys.slice(-300)) trimmed[key] = map[key]
    localStorage.setItem(REVIEW_DISMISS_STORAGE_KEY, JSON.stringify(trimmed))
  } catch {
    /* 静默 */
  }
}

/** 执行轮次键：同一 Issue 同一轮执行共享去重记录；再执行（runId / 完成时间变化）即重新武装 */
export function buildReviewRoundKey(task: Pick<Task, 'runId' | 'endedAt' | 'startedAt' | 'createdAt'>): string {
  return `${task.runId ?? ''}|${task.endedAt ?? task.startedAt ?? task.createdAt ?? 0}`
}

export function buildReviewDismissKey(issueId: string, roundKey: string): string {
  return `${issueId}:${roundKey}`
}

/** 普通任务口径（与看板「普通」卡同源：排除目标/委派/接力/会议/Fork/自动化执行） */
export function isOrdinaryReviewTask(task: Pick<Task, 'id' | 'backend' | 'goalId' | 'parentTaskId' | 'meetingId' | 'meetingTaskRole' | 'trigger' | 'forkedFromTaskId' | 'suppressIssue' | 'automationId'>): boolean {
  if (task.id.startsWith('meeting:') && task.backend === 'meeting') return false
  if (task.goalId) return false
  if (task.parentTaskId) return false
  if (task.meetingId || task.meetingTaskRole) return false
  if (task.trigger === 'handoff') return false
  if (task.forkedFromTaskId) return false
  if (task.suppressIssue) return false
  if (task.automationId) return false
  return true
}

export type ReviewDueState = 'hidden' | 'due' | 'snoozed' | 'dismissed'

/**
 * 纯逻辑：是否已到提醒时限。
 * - 关闭 → 永不提醒；
 * - 起算点 = max(任务完成时间, Issue 最近状态时间)（可靠状态时间兜底，避免只信单一时钟）；
 * - 稍后提醒后按同一间隔重新计时；关闭则本轮不再出现。
 */
export function resolveReviewDueState(args: {
  interval: ReviewInterval
  now: number
  completedAt: number
  statusAt: number
  dismissal?: ReviewDismissal
}): ReviewDueState {
  const ms = reviewIntervalMs(args.interval)
  if (ms === null) return 'hidden'
  if (args.dismissal?.kind === 'dismiss') return 'dismissed'
  if (args.dismissal?.kind === 'snooze') return args.now - args.dismissal.at >= ms ? 'due' : 'snoozed'
  const anchor = Math.max(args.completedAt || 0, args.statusAt || 0)
  if (!anchor || !Number.isFinite(anchor)) return 'hidden'
  return args.now - anchor >= ms ? 'due' : 'hidden'
}

export interface IssueReviewReminderProps {
  issue: Issue | null
  task: Task
  /** 宿主详情加载中（加载中不评估，避免拿旧数据误弹） */
  loading: boolean
  interval?: ReviewInterval
  /** 确认前重核：'ok' 可继续；'changed' 状态已变，安全收起；'error' 读不到，留在面板可重试 */
  onRecheck: () => Promise<'ok' | 'changed' | 'error'>
  /** 复用 handleMarkIssueDone 的合法流转；true = 已标记完成 */
  onApprove: () => Promise<boolean>
}

/**
 * 非阻塞浮层：不抢焦点、无遮罩，关闭/稍后提醒后按 Issue+执行轮次去重。
 * 切换任务、再执行、已完成/已撤销、加载中、非普通任务等一律不弹或立即收起。
 */
export function IssueReviewReminder({ issue, task, loading, interval = readReviewInterval(), onRecheck, onApprove }: IssueReviewReminderProps) {
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)

  const eligible = !loading
    && task.status === 'done'
    && typeof task.endedAt === 'number'
    && isOrdinaryReviewTask(task)
    && issue?.status === 'in_review'
    && issue.taskId === task.id
    && interval !== 'off'
  const dismissKey = eligible && issue ? buildReviewDismissKey(issue.id, buildReviewRoundKey(task)) : null

  // 键变化（切任务/再执行/状态迁移）→ 立即收起上一 Issue 的浮层，避免残留误操作
  const prevKeyRef = useRef<string | null>(null)
  if (prevKeyRef.current !== dismissKey) {
    prevKeyRef.current = dismissKey
    setVisible(false)
    setBusy(false)
    setFailed(false)
  }

  // 换单、卸载或重新执行时撤销尚未完成的确认，避免晚到的结果操作另一轮。
  const approval = useRef(0)
  useEffect(() => () => { approval.current++ }, [dismissKey])

  const evaluate = useCallback(() => {
    if (!eligible || !issue || !dismissKey) {
      setVisible(false)
      return
    }
    // 窗口不可见（后台）不弹；回到前台（回看）再评估
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      setVisible(false)
      return
    }
    const state = resolveReviewDueState({
      interval,
      now: Date.now(),
      completedAt: task.endedAt ?? 0,
      statusAt: issue.updatedAt ?? 0,
      dismissal: readReviewDismissals()[dismissKey]
    })
    setVisible(state === 'due')
  }, [dismissKey, eligible, interval, issue, task.endedAt])

  useEffect(() => {
    evaluate()
    if (!eligible) return
    const tick = window.setInterval(evaluate, 30_000)
    const onVisibility = () => evaluate()
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [evaluate, eligible])

  const snooze = useCallback(() => {
    if (!dismissKey) return
    const map = readReviewDismissals()
    map[dismissKey] = { at: Date.now(), kind: 'snooze' }
    writeReviewDismissals(map)
    setVisible(false)
  }, [dismissKey])

  const dismiss = useCallback(() => {
    if (!dismissKey) return
    const map = readReviewDismissals()
    map[dismissKey] = { at: Date.now(), kind: 'dismiss' }
    writeReviewDismissals(map)
    setVisible(false)
  }, [dismissKey])

  const approve = useCallback(async () => {
    if (busy || !dismissKey) return
    const request = ++approval.current
    setBusy(true)
    setFailed(false)
    try {
      // 确认前重核：Issue 与任务的最新状态都命中才放行，否则安全收起、不动作
      const verdict = await onRecheck()
      if (request !== approval.current || prevKeyRef.current !== dismissKey) return
      if (verdict !== 'ok') {
        if (verdict === 'error') setFailed(true)
        else setVisible(false)
        return
      }
      const ok = await onApprove()
      if (request !== approval.current) return
      if (ok) {
        const map = readReviewDismissals()
        map[dismissKey] = { at: Date.now(), kind: 'dismiss' }
        writeReviewDismissals(map)
        setVisible(false)
      } else {
        setFailed(true)
      }
    } catch {
      if (request === approval.current) setFailed(true)
    } finally {
      if (request === approval.current) setBusy(false)
    }
  }, [busy, dismissKey, onApprove, onRecheck])

  if (!visible) return null
  const roundLabel = (task.attempt ?? 0) > 0 ? `第 ${(task.attempt ?? 0) + 1} 轮` : '本轮'
  return (
    <div className="issue-review-reminder-host">
      <section className="issue-review-reminder" role="status" aria-live="polite" aria-label="Issue 待审查提醒">
        <div className="issue-review-reminder-head">
          <Clock size={13} aria-hidden="true" />
          <strong>结果符合预期吗？</strong>
          <span className="issue-review-reminder-meta">{roundLabel}执行已完成，Issue 仍待审查</span>
        </div>
        <div className="issue-review-reminder-actions">
          {failed && <span className="issue-review-reminder-error" role="alert">审核未生效，请重试</span>}
          <button type="button" className="btn" disabled={busy} onClick={snooze} title="稍后按同一间隔再次提醒">稍后提醒</button>
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => { void approve() }}
            title="确认结果符合预期并标记 Issue 完成"
          >
            {busy ? '审核中…' : <><Check size={13} aria-hidden="true" /> 审核通过</>}
          </button>
          <button
            type="button"
            className="icon-btn issue-review-reminder-close"
            disabled={busy}
            onClick={dismiss}
            title="关闭，本轮不再提醒"
            aria-label="关闭提醒"
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>
  )
}

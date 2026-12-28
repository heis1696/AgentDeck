import { Fragment, memo, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FastForward, RefreshCw, ScrollText } from 'lucide-react'
import { Markdown } from '../Markdown'
import { fmtDuration, fmtFullTime, fmtTime, fmtTokens } from '../../api'
import { isComposingKey } from '../../ui/interaction-center'
import { resolveExecutionDurationMs } from '../../../../shared/taskflow'
import type { Comment, Run, Task } from '../../../../shared/types'
import { buildRelayChain, resolveRelayMetrics, type RelayMetrics } from './missionTreeModel'

const RUN_TRIGGER_TEXT: Record<Run['trigger'], string> = {
  assignment: '由指派触发',
  mention: '由 Issue 评论提及触发',
  autopilot: '由自动化计划触发',
  manual: '手动触发',
  handoff: '由上一阶段接力触发（同 Issue 新会话硬切）',
  meeting: '由团队会议结论触发'
}
const RUN_STATE: Record<Run['status'], { label: string; dot: string }> = {
  completed: { label: 'Run 完成', dot: 'done' },
  running: { label: 'Run 执行中', dot: 'running' },
  error: { label: 'Run 失败', dot: 'failed' },
  cancelled: { label: 'Run 已取消', dot: 'cancelled' }
}

function getDayBounds(): { todayStart: number; yesterdayStart: number } {
  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const yesterdayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime()
  return { todayStart, yesterdayStart }
}

/** 天分组：今天 / 昨天 / M 月 D 日（跨天长会话里给动态分节拍） */
function dayKey(at: number, todayStart: number, yesterdayStart: number): string {
  if (at <= 0) return '时间未知'
  const date = new Date(at)
  const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  if (dayStart >= todayStart) return '今天'
  if (dayStart >= yesterdayStart) return '昨天'
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

/**
 * 工作动态时间线（动态 Tab）：单行化——图标 + 一句话 + 时间。
 * Run 条目一行汇总触发方式/耗时/tokens；agent 评论（含接力停放通知）保留渲染，
 * 默认单行截断，点击展开全文。用户评论入口已下线，仅 agent 评论可见。
 * 本轮升级：按天分节、状态图标化、展开态箭头与 aria-expanded、窄窗自动换行。
 */
export const ActivityTimeline = memo(function ActivityTimeline({ task, tasks, issueIdentifier, runs, comments, onShowLog, loading = false, error, onRetry }: { task: Task; tasks?: readonly Task[]; issueIdentifier?: string; runs: Run[]; comments: Comment[]; onShowLog: () => void; loading?: boolean; error?: string | null; onRetry?: () => void }) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const taskById = useMemo(() => {
    const map = new Map<string, Task>((tasks ?? []).map((t) => [t.id, t]))
    map.set(task.id, task)
    return map
  }, [task, tasks])
  const handoffMetricsByTaskId = useMemo(() => {
    const allTasks = [...taskById.values()]
    const cache = new Map<string, RelayMetrics>()
    for (const run of runs) {
      if (run.trigger !== 'handoff' || cache.has(run.taskId)) continue
      const runTask = taskById.get(run.taskId)
      if (runTask) cache.set(run.taskId, resolveRelayMetrics(runTask, buildRelayChain(runTask, allTasks)))
    }
    return cache
  }, [runs, taskById])
  const { agentComments, items, runningRuns } = useMemo(() => {
    const filteredComments = comments.filter((comment) => comment.author.type === 'agent')
    const merged = [
      ...runs.map((run) => ({ kind: 'run' as const, at: run.startedAt ?? 0, run })),
      ...filteredComments.map((comment) => ({ kind: 'comment' as const, at: comment.createdAt, comment }))
    ].sort((a, b) => b.at - a.at)
    const { todayStart, yesterdayStart } = getDayBounds()
    let prevDay = ''
    const grouped = merged.map((entry, index) => {
      const day = dayKey(entry.at, todayStart, yesterdayStart)
      const showDay = index === 0 || day !== prevDay
      prevDay = day
      return { ...entry, day, showDay }
    })
    return {
      agentComments: filteredComments,
      items: grouped,
      runningRuns: runs.filter((run) => run.status === 'running').length
    }
  }, [runs, comments])
  const toggle = (id: string) => setExpandedId((current) => (current === id ? null : id))

  return (
    <div className="issue-timeline">
      <div className="timeline-intro">
        <span className="badge">{issueIdentifier ?? 'Issue'}</span>
        <strong>工作动态</strong>
        <span className="mini">{runs.length} 次 Run · {agentComments.length} 条通知{runningRuns > 0 ? ` · ${runningRuns} 进行中` : ''}</span>
      </div>
      {error && <div className="data-state-banner" role="alert"><span>{items.length ? '显示上次读取的动态：' : '动态加载失败：'}{error}</span>{onRetry && <button className="btn" type="button" disabled={loading} onClick={onRetry}><RefreshCw size={13} /> 重试</button>}</div>}
      {items.length === 0 && !error && <div className="list-empty" role="status">{loading ? '动态加载中…' : '暂无动态'}</div>}
      {items.map((item) => (
        <Fragment key={item.kind === 'run' ? `run-${item.run.id}` : `comment-${item.comment.id}`}>
          {item.showDay && <div className="timeline-day" role="separator">{item.day}</div>}
          {item.kind === 'run' ? (() => {
            const runTask = taskById.get(item.run.taskId)
            const isTransfer = item.run.trigger === 'handoff' && Boolean(runTask?.transfer)
            const isContext = item.run.trigger === 'handoff' && !runTask?.transfer && runTask?.relayMode === 'context'
            const handoffMeta = item.run.trigger === 'handoff' ? handoffMetricsByTaskId.get(item.run.taskId) : undefined
            const stageTag = handoffMeta
              ? ` · 第 ${handoffMeta.stage} 阶段${handoffMeta.sessionIndex != null ? ` · 会话 ${handoffMeta.sessionIndex}` : ''}`
              : ''
            const triggerText = isTransfer
              ? '由队长转接触发（同 Issue 换队长续跑）'
              : isContext
                ? '由同阶段换会话续做触发'
                : RUN_TRIGGER_TEXT[item.run.trigger]
            const badgeText = isTransfer ? '转接' : isContext ? '同阶段续做' : '接力'
            return (
              <article className="timeline-item timeline-run">
                <span className={`timeline-marker dot-${RUN_STATE[item.run.status].dot}`} aria-hidden="true" />
                <div className="timeline-content timeline-line">
                  <strong>{RUN_STATE[item.run.status].label}</strong>
                  {item.run.trigger === 'handoff' && <span className="badge badge-handoff"><FastForward size={11} aria-hidden="true" /> {badgeText}</span>}
                  <span className="timeline-sentence">{triggerText}{stageTag}{(() => { const dur = resolveExecutionDurationMs(item.run); return dur ? ` · ${fmtDuration(dur)}` : '' })()}{(() => { const u = item.run.usage; if (!u) return null; const tok = Math.max(u.totalTokens || 0, (u.inputTokens || 0) + (u.outputTokens || 0)); return tok > 0 ? ` · ${fmtTokens(tok)} tokens` : null })()}</span>
                  {item.run.taskId === task.id && <button className="link timeline-action" onClick={onShowLog}><ScrollText size={11} aria-hidden="true" /> 查看执行记录</button>}
                  <time dateTime={item.at ? new Date(item.at).toISOString() : undefined} title={fmtFullTime(item.at) || undefined}>{item.run.startedAt ? fmtTime(item.run.startedAt) : '时间未知'}</time>
                </div>
              </article>
            )
          })() : (
            <article className={`timeline-item timeline-comment ${item.comment.author.type}`}>
              <span className="timeline-marker timeline-avatar" aria-hidden="true">A</span>
              <div
                className="timeline-content timeline-line timeline-comment-line"
                role="button"
                tabIndex={0}
                aria-expanded={expandedId === item.comment.id}
                title={expandedId === item.comment.id ? '收起' : '展开全文'}
                onClick={() => toggle(item.comment.id)}
                onKeyDown={(event) => { if (isComposingKey(event.nativeEvent)) return; if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(item.comment.id) } }}
              >
                <span className="timeline-caret" aria-hidden="true">{expandedId === item.comment.id ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
                <strong>Agent · {item.comment.author.id}</strong>
                <span className={`timeline-sentence ${expandedId === item.comment.id ? 'is-expanded' : ''}`}>{item.comment.content}</span>
                <time dateTime={item.at ? new Date(item.at).toISOString() : undefined} title={fmtFullTime(item.at) || undefined}>{fmtTime(item.comment.createdAt)}</time>
              </div>
              {expandedId === item.comment.id && <div className="timeline-comment-full"><Markdown text={item.comment.content} parseProtocolTags={false} /></div>}
            </article>
          )}
        </Fragment>
      ))}
    </div>
  )
})

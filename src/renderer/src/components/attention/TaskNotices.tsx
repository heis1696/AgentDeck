import { useEffect, useMemo, useRef, useState } from 'react'
import { Bell, ChevronRight, X } from 'lucide-react'
import type { AttentionRequest } from '../../../../shared/attention'
import { isValidPublishedPermission } from '../../../../shared/permission'
import { isPublicTask } from '../../../../shared/task-visibility'
import type { Task } from '../../../../shared/types'
import './task-notices.css'

/**
 * 主窗口标题栏「任务通知」：紧凑铃铛入口 + 可关闭弹出面板。
 * 数据全部由父级注入（任务全量、实时待处理请求、摘要清洗、执行者名），
 * 组件自身不访问 bridge/IPC。待处理全量置顶；完成汇报只列挂载后新增未读 +
 * 最近 10 条公开顶层汇报，角标 = 待处理数 + 未读汇报数。
 */
export function TaskNotices({ tasks, pending, openTask, summary, agentName }: {
  tasks: Task[]
  pending: AttentionRequest[]
  openTask: (id: string) => void
  summary: (text: string) => string
  agentName: (task: Task) => string
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const bellRef = useRef<HTMLButtonElement | null>(null)
  // 未读汇报：key = `${taskId}:${endedAt}`（同任务新一轮生成新 key，天然防重）。
  // 「历史 / 新增」按时间划界：endedAt ≤ 挂载时刻的一律是初始历史（哪怕目录
  // 异步晚到，useTasks 首帧是空数组），不标未读；挂载后新完成的才计未读。
  const reports = useMemo(() => reportsOf(tasks), [tasks])
  const mountedAtRef = useRef(0)
  const seenRef = useRef<Set<string> | null>(null)
  if (seenRef.current === null) {
    mountedAtRef.current = Date.now()
    seenRef.current = new Set(reports
      .filter((task) => (task.endedAt ?? 0) <= mountedAtRef.current)
      .map(reportKey))
  }
  const [unread, setUnread] = useState<ReadonlySet<string>>(new Set())

  // 挂载后新完成的汇报计入未读；消失的汇报连同其未读一起清掉（不做跨轮保留）。
  // seen 的变更放在 updater 外：updater 必须可重入（StrictMode 双调不丢状态）。
  useEffect(() => {
    const seen = seenRef.current
    if (!seen) return
    const current = new Map(reports.map((task) => [reportKey(task), task] as const))
    const added: string[] = []
    for (const [key, task] of current) {
      if (!seen.has(key)) {
        if ((task.endedAt ?? 0) > mountedAtRef.current) added.push(key)
        seen.add(key)
      }
    }
    setUnread((prev) => {
      let next: Set<string> | null = null
      for (const key of added) if (!prev.has(key)) (next ??= new Set(prev)).add(key)
      for (const key of prev) if (!current.has(key)) (next ??= new Set(prev)).delete(key)
      return next ?? prev
    })
  }, [reports])

  // 面板打开期间：Esc 关闭（焦点在面板内时归还铃铛）、点击面板与铃铛之外关闭。
  useEffect(() => {
    if (!open) return
    const close = () => {
      setOpen(false)
      const active = rootRef.current?.ownerDocument.activeElement
      if (active && rootRef.current?.contains(active)) bellRef.current?.focus()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); close() }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      if (target instanceof Element && !rootRef.current?.contains(target)) close()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown)
    }
  }, [open])

  const notices = pending.filter(isPending)

  const badge = notices.length + unread.size

  const openNotice = (item: AttentionRequest) => {
    setOpen(false)
    openTask(item.taskId)
  }
  const openReport = (task: Task) => {
    setUnread((prev) => {
      if (!prev.has(reportKey(task))) return prev
      const next = new Set(prev)
      next.delete(reportKey(task))
      return next
    })
    setOpen(false)
    openTask(task.id)
  }

  return <div className="task-notices" ref={rootRef}>
    <button
      ref={bellRef}
      type="button"
      className="task-notices-bell"
      aria-label={badge > 0 ? `任务通知（${badge} 条未处理）` : '任务通知'}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={badge > 0 ? `任务通知（${badge} 条未处理）` : '任务通知'}
      onClick={() => setOpen((value) => !value)}
    >
      <Bell size={15} aria-hidden="true" />
      {badge > 0 && <span className="task-notices-badge" aria-hidden="true">{badge > 99 ? '99+' : badge}</span>}
    </button>
    {open && <div className="task-notices-panel" role="dialog" aria-label="任务通知">
      <header className="task-notices-head">
        <strong>任务通知</strong>
        <button type="button" className="task-notices-close" aria-label="关闭通知面板" onClick={() => setOpen(false)}>
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div className="task-notices-scroll">
        <p className="task-notices-group">待处理 {!!notices.length && <small>{notices.length}</small>}</p>
        {notices.map((item) => {
          const task = tasks.find((entry) => entry.id === item.taskId)
          const agent = task ? agentName(task) : ''
          return <button key={item.key} type="button" className="task-notices-item" onClick={() => openNotice(item)}>
            <span className="task-notices-meta">
              <i className={`task-notices-chip is-${item.kind === 'question' || item.kind === 'provider-question' ? 'question' : item.kind}`}>
                {noticeLabel(item)}
              </i>
              {!!agent && <small>· {agent}</small>}
              <span className="task-notices-go">去处理 <ChevronRight size={12} aria-hidden="true" /></span>
            </span>
            <b className="task-notices-title">{item.title}</b>
            {describeNotice(item) && <p className="task-notices-desc">{describeNotice(item)}</p>}
          </button>
        })}
        {!notices.length && !!reports.length && <p className="task-notices-empty">暂无待处理请求</p>}
        <p className="task-notices-group">完成汇报 {!!reports.length && <small>{reports.length}</small>}</p>
        {reports.map((task) => {
          const agent = agentName(task)
          const text = typeof task.result === 'string' && task.result.trim() ? summary(task.result) : ''
          return <button key={reportKey(task)} type="button"
            className={unread.has(reportKey(task)) ? 'task-notices-item is-unread' : 'task-notices-item'}
            onClick={() => openReport(task)}>
            <span className="task-notices-meta">
              <i className="task-notices-chip is-done">完成汇报</i>
              {!!agent && <small>· {agent}</small>}
              <span className="task-notices-go">查看 <ChevronRight size={12} aria-hidden="true" /></span>
            </span>
            <b className="task-notices-title">{task.title}</b>
            <p className="task-notices-desc">{text || '（未附汇报正文）'}</p>
          </button>
        })}
        {!reports.length && !!notices.length && <p className="task-notices-empty">暂无完成汇报</p>}
        {!notices.length && !reports.length && <p className="task-notices-empty is-all">没有新通知，任务动态会在这里出现。</p>}
      </div>
    </div>}
  </div>
}

/** 待处理行标签：提问 / 权限 / 计划（provider-question 与 question 同为「提问」）。 */
function noticeLabel(item: AttentionRequest): string {
  if (item.kind === 'question' || item.kind === 'provider-question') return '提问'
  if (item.kind === 'permission') return '权限'
  return '计划'
}

/** 行内描述只用 agent 写给人看的话术；绝不渲染 request.input 等工具原始参数。 */
function describeNotice(item: AttentionRequest): string {
  if (item.kind === 'question') return [item.question.questions[0]?.question, item.question.description].filter(Boolean).join(' · ')
  if (item.kind === 'provider-question' || item.kind === 'permission' || item.kind === 'plan') return item.request.reason ?? ''
  return ''
}

/** 与 EdgeBarApp 同源的待处理有效性判断：已回答/已失效的请求不再展示。 */
function isPending(item: AttentionRequest): boolean {
  return item.kind === 'question'
    ? item.question.status === 'pending'
    : isValidPublishedPermission(item.request) && !item.request.resolution
}

/** 完成汇报 = 公开、顶层、非会议/脑内/咨询的 done 任务；按 endedAt 倒序，每任务只留最新一轮，取 10 条。 */
export function reportsOf(tasks: readonly Task[]): Task[] {
  const latest = new Map<string, Task>()
  for (const task of tasks) {
    if (task.pendingQuestion?.status === 'pending' || task.status !== 'done' || typeof task.endedAt !== 'number') continue
    if (task.parentTaskId || task.suppressIssue || task.officeAgentId) continue
    if (task.meetingId || task.meetingTaskRole || task.council || task.consult || task.investigation) continue
    if (!isPublicTask(task)) continue
    const prev = latest.get(task.id)
    if (!prev || (prev.endedAt ?? 0) < task.endedAt) latest.set(task.id, task)
  }
  return [...latest.values()].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0)).slice(0, 10)
}

const reportKey = (task: Task) => `${task.id}:${task.endedAt ?? 0}`

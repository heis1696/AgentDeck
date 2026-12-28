// 外部失效信号触发的补读：仓库变更通知、任务状态变化、任务结束后写锁的短暂复核。
import { useEffect, useMemo, useRef, type MutableRefObject } from 'react'
import type { GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { Task } from '../../../../../shared/types'
import { sharedPathKey } from '../../../../../shared/path-key'
import { inRepo } from './model'

export function useRefreshSignals({ api, dir, repoDir, tasks, active, busy, status, queueRefresh, activeRef, latestStatus, running, refreshing }: {
  api: GitUiBridge
  dir: string
  repoDir: string
  tasks: Task[]
  active: boolean
  busy: boolean
  status?: GitWorkbenchStatus
  queueRefresh: (scope: 'index' | 'full') => void
  activeRef: MutableRefObject<boolean>
  latestStatus: MutableRefObject<GitWorkbenchStatus | undefined>
  running: MutableRefObject<boolean>
  refreshing: MutableRefObject<boolean>
}) {
  useEffect(() => api.onChanged(event => {
    if (sharedPathKey(event.repoDir) !== sharedPathKey(repoDir) &&
      !(event.reason === 'task-terminal' && inRepo(event.repoDir, repoDir))) return
    queueRefresh(['stage', 'unstage', 'apply-hunk', 'apply-lines'].includes(event.reason) ? 'index' : 'full')
  }), [api, repoDir, queueRefresh])

  // 任务流只提供失效信号。终态仍可能持有 gitOperation，绝不能按任务状态自行解除写锁。
  const taskKey = useMemo(() => JSON.stringify(tasks
    .filter(task => (task.gitOperation || task.status === 'running') && inRepo(task.worktree?.repoDir || task.workdir, repoDir))
    .map(task => [task.id, task.status, task.gitOperation?.token ?? !!task.gitOperation]).sort()), [tasks, repoDir])
  const previousTasks = useRef(taskKey)
  const previousMismatch = useRef('')
  const wasActive = useRef(active)
  useEffect(() => {
    const returning = active && !wasActive.current
    wasActive.current = active
    const changed = previousTasks.current !== taskKey
    previousTasks.current = taskKey
    // 初次快照也可能来自任务完成之前。对同一矛盾只补读一次，避免持续真锁触发轮询。
    const mismatch = status?.activeTasks.filter(badge => {
      const task = tasks.find(candidate => candidate.id === badge.taskId)
      const state = task?.status ?? badge.status
      return !task?.gitOperation && (state === 'done' || state === 'failed' || state === 'cancelled')
    }).map(badge => badge.taskId).sort().join(',') ?? ''
    const stale = mismatch && previousMismatch.current !== mismatch
    previousMismatch.current = mismatch
    if (changed || stale || (returning && status?.ownership === 'locked-by-task' && !refreshing.current)) {
      queueRefresh('index')
    }
  }, [active, status, tasks, taskKey, queueRefresh])

  // 终态通知可能先于工作树清理释放写锁。部分释放路径没有第二次任务广播。
  // 只在此窗口短暂复核占用；锁仍存在时不重读集成历史，也不自行放开写入。
  useEffect(() => {
    if (!active || busy || status?.ownership !== 'locked-by-task') return
    if (!status.activeTasks.some(task => task.gitOperation && ['done', 'failed', 'cancelled'].includes(task.status))) return
    let stopped = false
    let timer: number
    const delays = [450, 1000, 2000, 4000, 8000]
    const check = async () => {
      if (stopped || !activeRef.current || latestStatus.current !== status) return
      if (!running.current && !refreshing.current) {
        try {
          const next = await api.status(dir)
          if (stopped || !activeRef.current || latestStatus.current !== status) return
          if (next.ok && next.data.ownership !== 'locked-by-task') {
            queueRefresh('index')
            return
          }
        } catch { /* 保留已确认的锁，仍可手动刷新 */ }
      }
      if (!stopped && delays.length) timer = window.setTimeout(check, delays.shift())
    }
    timer = window.setTimeout(check, delays.shift())
    return () => { stopped = true; window.clearTimeout(timer) }
  }, [active, api, busy, dir, queueRefresh, status])
}

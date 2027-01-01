import { useEffect, useMemo, useState } from 'react'
import type { AttentionRequest } from '../../../../shared/attention'
import { taskNoticeSummary } from '../../../../shared/task-notice'
import { isPublicTask } from '../../../../shared/task-visibility'
import type { Task } from '../../../../shared/types'
import { bridge, subscribeAgentsUpdated, type AgentInfo } from '../../api'
import { TaskNotices } from './TaskNotices'

export function TaskNoticeCenter({ tasks, openTask }: { tasks: Task[]; openTask(id: string): void }) {
  const [names, setNames] = useState(new Map<string, string>())
  const [permissions, setPermissions] = useState<AttentionRequest[]>([])
  useEffect(() => {
    let current = true
    const apply = (agents: AgentInfo[]) => setNames(new Map(agents.map(agent => [agent.id, agent.name])))
    const off = subscribeAgentsUpdated(agents => { current = false; apply(agents) })
    void bridge.agents?.list?.().then(agents => { if (current) apply(agents) }).catch(() => {})
    return () => { current = false; off() }
  }, [])

  // Only the edge window gets snapshot pushes. Reconcile on the main window's
  // permission events, including resolutions, and after a sidecar restart.
  useEffect(() => {
    const attention = bridge.attention
    if (!attention) return
    let sequence = 0
    const refresh = () => {
      const id = ++sequence
      void attention.snapshot().then(snapshot => {
        if (id === sequence) setPermissions(snapshot.pending.filter(item => item.kind !== 'question'))
      }).catch(() => { if (id === sequence) setPermissions([]) })
    }
    const off = bridge.tasks.onPermission(refresh)
    const offStatus = bridge.sidecar?.onStatus?.(state => { if (state.status === 'ready') refresh() })
    refresh()
    return () => { ++sequence; off(); offStatus?.() }
  }, [])

  const pending = useMemo(() => {
    const visible = new Set<string>()
    const questions: AttentionRequest[] = []
    for (const task of tasks) {
      if (!isPublicTask(task)) continue
      visible.add(task.id)
      const question = task.pendingQuestion
      if (question?.status === 'pending') questions.push({
        key: JSON.stringify([task.id, question.questionId]), kind: 'question', question,
        taskId: task.id, title: task.title, createdAt: question.createdAt, disabled: task.status === 'running'
      })
    }
    return [...permissions.filter(item => visible.has(item.taskId)), ...questions]
  }, [tasks, permissions])

  return <TaskNotices tasks={tasks} pending={pending} openTask={openTask} summary={taskNoticeSummary}
    agentName={task => (task.agentId && names.get(task.agentId)) || task.backend} />
}

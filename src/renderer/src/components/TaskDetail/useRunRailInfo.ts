// 运行檐与咨询条的实时信息：当前动作、运行中的队员 / 脑内会议 / 咨询。
import { useMemo } from 'react'
import type { Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { useTaskEvents } from '../../hooks/useTaskEvents'

interface RunRailInfoOptions {
  events: ReturnType<typeof useTaskEvents>['events']
  tasks: Task[]
  rootId: string
  councils: InnerCouncilRecord[]
  consults: ConsultRecord[]
  focusedTask: Task
}

export function useRunRailInfo({ events, tasks, rootId, councils, consults, focusedTask }: RunRailInfoOptions) {
  const currentActivity = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev.kind !== 'tool' || !ev.text) continue
      const data = ev.data as { phase?: string; args?: string } | undefined
      const firstArg = data?.args ? data.args.split('\n')[0].trim().slice(0, 64) : ''
      return {
        started: data?.phase === 'started',
        label: firstArg ? `${ev.text} · ${firstArg}` : ev.text,
        title: data?.args ? `${ev.text}: ${data.args}` : ev.text
      }
    }
    return null
  }, [events])
  const lastEventAt = events.length ? events[events.length - 1].ts : 0
  const runningWorkersCount = useMemo(
    () => tasks.filter((item) => item.parentTaskId === rootId && !item.consult && !item.council && item.status === 'running').length,
    [rootId, tasks]
  )
  const runningCouncil = useMemo(
    () => councils.find((item) => item.status === 'running') ?? null,
    [councils]
  )
  const focusedConsults = useMemo(
    () => consults.filter((item) => item.parentTaskId === focusedTask.id),
    [consults, focusedTask.id]
  )
  const runningConsult = useMemo(
    () => focusedConsults.find((item) => item.status === 'running' || item.status === 'pending_confirm')
      ?? consults.find((item) => item.status === 'running')
      ?? null,
    [consults, focusedConsults]
  )

  return { currentActivity, lastEventAt, runningWorkersCount, runningCouncil, focusedConsults, runningConsult }
}

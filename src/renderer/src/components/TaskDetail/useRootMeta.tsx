// 根任务的耗时与 token 摘要（左树底部用）。
import { useMemo } from 'react'
import type { Task } from '../../../../shared/types'
import { fmtTokens } from '../../api'
import { ElapsedTime } from '../../ui/ElapsedTime'

export function useRootMeta(rootTask: Task) {
  const rootElapsedNode = useMemo(
    () => (rootTask.startedAt
      ? <ElapsedTime startedAt={rootTask.startedAt} endedAt={rootTask.endedAt} running={rootTask.status === 'running'} />
      : undefined),
    [rootTask.startedAt, rootTask.endedAt, rootTask.status]
  )
  const rootTokenText = useMemo(() => {
    const u = rootTask.usage
    if (!u) return undefined
    const total = Math.max(u.totalTokens || 0, (u.inputTokens || 0) + (u.outputTokens || 0))
    return total > 0 ? `${fmtTokens(total)} tokens` : undefined
  }, [rootTask.usage])

  return { rootElapsedNode, rootTokenText }
}

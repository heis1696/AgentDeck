import { useCallback, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { ui } from '../../ui/interaction-center'
import type { CheckpointsPanelOpenAt } from '../task/CheckpointsPanel'

export function useRewind(task: Task, turns: ReturnType<typeof useTurnTimeline>['turns']) {
  const [target, setTarget] = useState<CheckpointsPanelOpenAt>()
  const handleRewind = useCallback(async (index: number) => {
    const seq = turns[index]?.firstSeq
    if (seq === undefined) return
    if (!bridge?.checkpoints) return void ui.toast.info('请重启客户端后使用检查点')
    if (task.parentTaskId || task.goalId || task.meetingId || task.officeAgentId || task.suppressIssue) {
      ui.toast.info('请从普通 Issue 的主会话查看检查点')
      return
    }
    setTarget(previous => ({ sourceTaskId: task.id, throughSeq: Math.max(0, seq - 1), nonce: (previous?.nonce ?? 0) + 1 }))
  }, [task, turns])
  return { handleRewind, openAt: target?.sourceTaskId === task.id ? target : undefined }
}

import { useCallback, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { ui } from '../../ui/interaction-center'
import { hasCheckpointCapability, type CheckpointsPanelOpenAt } from '../task/CheckpointsPanel'

export interface UseRewindOptions {
  hasIssue?: boolean
  hasHandoffSuccessor?: boolean
}

export function useRewind(task: Task, turns: ReturnType<typeof useTurnTimeline>['turns'], options?: UseRewindOptions) {
  const [target, setTarget] = useState<CheckpointsPanelOpenAt>()
  // 单调递增请求序号：即使关闭弹窗清掉 target，下次点击回退也不会回落为旧 nonce 而被跳过
  const nonceRef = useRef(0)
  const hasIssue = options?.hasIssue ?? true
  const hasHandoffSuccessor = options?.hasHandoffSuccessor ?? false
  const handleRewind = useCallback(async (index: number) => {
    const seq = turns[index]?.firstSeq
    if (seq === undefined) return
    if (!hasCheckpointCapability()) return void ui.toast.info('请重启客户端后使用检查点')
    if (!hasIssue || hasHandoffSuccessor || task.parentTaskId || task.goalId || task.meetingId || task.officeAgentId || task.suppressIssue || task.automationId) {
      ui.toast.info('请从普通 Issue 的当前主会话查看检查点')
      return
    }
    setTarget({ sourceTaskId: task.id, throughSeq: Math.max(0, seq - 1), nonce: ++nonceRef.current })
  }, [hasHandoffSuccessor, hasIssue, task, turns])
  const clearOpenAt = useCallback(() => setTarget(undefined), [])
  return { handleRewind, openAt: target?.sourceTaskId === task.id ? target : undefined, clearOpenAt }
}

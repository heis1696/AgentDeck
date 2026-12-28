// 主动压缩会话上下文（按目标任务 id 记 busy）。
import { useCallback, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

export function useSessionCompaction(rootId: string, focusedTask: Task, refreshEvents: () => void) {
  // 会话上下文窗口：主动压缩 / 从上下文预警直接发起接力（按目标任务 id 记 busy，输入框与抽屉共用同一态）
  const [compactingTaskId, setCompactingTaskId] = useState<string | null>(null)
  const handleCompactSession = useCallback(async (targetTaskId: string) => {
    if (compactingTaskId) return
    setCompactingTaskId(targetTaskId)
    try {
      const res = await taskService.compactSession(targetTaskId)
      if (!res.ok) {
        ui.toast.error(`压缩失败：${res.error ?? '未知错误'}`)
        return
      }
      const before = typeof res.beforeTokens === 'number' ? res.beforeTokens : undefined
      const after = typeof res.afterTokens === 'number' ? res.afterTokens : undefined
      ui.toast.success(
        before !== undefined && after !== undefined
          ? `已压缩会话上下文：${before.toLocaleString()} → ${after.toLocaleString()} tokens`
          : '已压缩会话上下文，窗口占用已释放'
      )
      void refreshEvents()
    } catch (error) {
      ui.toast.error(`压缩失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setCompactingTaskId(null)
    }
  }, [compactingTaskId, refreshEvents])
  const handleCompactRootSession = useCallback(() => handleCompactSession(rootId), [handleCompactSession, rootId])
  const handleCompactFocusedSession = useCallback(() => handleCompactSession(focusedTask.id), [focusedTask.id, handleCompactSession])

  return { compactingTaskId, handleCompactRootSession, handleCompactFocusedSession }
}

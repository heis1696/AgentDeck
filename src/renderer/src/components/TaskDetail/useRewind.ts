// 回滚到指定回合。
import { useCallback } from 'react'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import type { useTurnTimeline } from '../../hooks/turnModel'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

export function useRewind(
  focusedTask: Task,
  turns: ReturnType<typeof useTurnTimeline>['turns'],
  refreshEvents: () => void
) {
  const handleRewind = useCallback(async (index: number) => {
    const turn = turns[index]
    const seq = turn?.firstSeq
    if (seq === undefined) return
    if (focusedTask.status === 'running' || focusedTask.status === 'queued') {
      ui.toast.info(focusedTask.status === 'running' ? '任务运行中，停止后再回退' : '任务排队中，暂不能回退')
      return
    }
    const ok = await ui.confirm({
      title: '回滚到此回合？',
      body: `将把任务会话回退到第 ${index + 1} 轮之前，之后的对话记录将被截断。`,
      danger: true,
      confirmText: '确认回滚'
    })
    if (!ok) return
    // 确认框停留期间任务可能已被切换状态或开始新一轮：以主进程最新快照为准再放行
    const latest = await bridge.tasks.get(focusedTask.id).catch(() => null)
    if (!latest) {
      ui.toast.error('任务已不存在，无法回退')
      return
    }
    if (latest.status === 'running' || latest.status === 'queued') {
      ui.toast.info(latest.status === 'running' ? '任务已开始运行，停止后再回退' : '任务已进入排队，暂不能回退')
      return
    }
    // 主进程保留 seq <= 传入值的事件：要去掉这一回合，得传它首条事件的前一个序号
    const res = await taskService.rewind(focusedTask.id, Math.max(0, seq - 1))
    if (res.ok) {
      ui.toast.success('已回滚到指定回合')
      void refreshEvents()
    } else {
      ui.toast.error(`回滚失败：${res.error ?? '未知错误'}`)
    }
  }, [focusedTask.id, focusedTask.status, refreshEvents, turns])

  return handleRewind
}

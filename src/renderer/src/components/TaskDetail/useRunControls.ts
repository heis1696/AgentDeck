// 运行控制动作：启动 / 重试 / 停止 / 打断、跳过后台等待、应用到工作区。
import { useState } from 'react'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

interface RunControlsOptions {
  focusedTask: Task
  interruptBusy: boolean
  setInterruptBusy: (next: boolean) => void
  setInterruptOpen: (next: boolean) => void
}

export function useRunControls({ focusedTask, interruptBusy, setInterruptBusy, setInterruptOpen }: RunControlsOptions) {
  // 顶部主按钮 & 更多菜单
  const handleStartTask = async (target: Task) => {
    const res = await taskService.start(target.id)
    if (!res.ok) ui.toast.error(`启动失败：${res.error ?? '未知错误'}`)
  }
  const handleRetryTask = async (target: Task) => {
    const res = await taskService.retry(target.id)
    if (!res.ok) ui.toast.error(`重试失败：${res.error ?? '未知错误'}`)
  }
  const stopRootTask = async () => {
    if (interruptBusy) return
    setInterruptBusy(true)
    try {
      const res = await taskService.cancel(focusedTask.id)
      if (res.ok) ui.toast.success('任务已停止')
      else ui.toast.error(`停止失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`停止失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setInterruptBusy(false)
    }
  }
  const confirmInterrupt = async (reason: string) => {
    setInterruptBusy(true)
    try {
      const res = await taskService.cancel(focusedTask.id, reason)
      if (res.ok) {
        setInterruptOpen(false)
        ui.toast.success(focusedTask.parentTaskId ? '已打断该队员并回灌回执' : '任务已停止')
      } else {
        ui.toast.error(`停止失败：${res.error ?? '未知错误'}`)
      }
    } finally {
      setInterruptBusy(false)
    }
  }
  // 后台任务等待：一键跳过等待并按当前回复完成，或确认失管孤儿状态并收起提示（带动作与快照守卫防跨运行误触）
  const [bgCompleteBusy, setBgCompleteBusy] = useState(false)
  const handleCompleteBgWait = async () => {
    if (bgCompleteBusy) return
    const wait = focusedTask.backgroundWait
    if (!wait) return
    const orphaned = wait.phase === 'orphaned'
    const opts = {
      action: (orphaned ? 'dismiss-orphaned' : 'skip') as 'dismiss-orphaned' | 'skip',
      ...(focusedTask.runId ? { runId: focusedTask.runId } : {}),
      since: wait.since
    }
    setBgCompleteBusy(true)
    try {
      const res = await taskService.completeBackgroundWait(focusedTask.id, opts)
      if (res.ok) ui.toast.success(orphaned ? '已确认失管状态并收起提示' : '已跳过等待，按当前回复完成本回合')
      else ui.toast.error(`${orphaned ? '收起提示' : '跳过等待'}失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`${orphaned ? '收起提示' : '跳过等待'}失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setBgCompleteBusy(false)
    }
  }

  const [mergingToBase, setMergingToBase] = useState(false)
  const handleMergeToBase = async () => {
    if (mergingToBase || typeof bridge?.tasks?.mergeToBase !== 'function') return
    setMergingToBase(true)
    try {
      const res = await bridge.tasks.mergeToBase(focusedTask.id)
      if (res.ok) ui.toast.success(res.note || `已应用到 ${res.targetBranch || '当前分支'} 工作区，未提交`)
      else ui.toast.error(`合并失败：${res.error ?? '未知错误'}`)
    } catch (error) {
      ui.toast.error(`合并失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setMergingToBase(false)
    }
  }

  return { handleStartTask, handleRetryTask, stopRootTask, confirmInterrupt, bgCompleteBusy, handleCompleteBgWait, mergingToBase, handleMergeToBase }
}

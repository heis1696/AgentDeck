// 系统通知装配：runner 任务通知与自动化引擎通知。
// mainWindow 是 index.ts 会重新赋值的模块级变量：经 getMainWindow 取值函数在触发/点击时读取，
// 不按值捕获（通知存活期间窗口可能被销毁重建）。
import { Notification } from 'electron'
import type { BrowserWindow } from 'electron'
import { taskNoticeSummary } from '../../shared/task-notice'
import type { Task } from '../../shared/types'

/** TaskRunner 端口 notify：任务状态变化通知，点击聚焦该任务。 */
export function createRunnerTaskNotifier(deps: {
  getMainWindow: () => BrowserWindow | null
  getAgentName: (agentId: string) => string | undefined
}): (task: Task, what: string, body: string) => void {
  return (task, what, body) => {
    try {
      if (!Notification.isSupported()) return
      let title = `任务${what}: ${task.title}`
      let message = (body || '').slice(0, 180)
      if (what === '完成') {
        const agentName = task.agentId ? deps.getAgentName(task.agentId)?.trim() : undefined
        title = `任务完成汇报：${task.title}`
        message = `${agentName || task.backend}：${taskNoticeSummary(body) || '任务已完成，请打开查看详情。'}`
      } else if (what === '等待你的选择') {
        const pending = task.pendingQuestion
        const question = pending?.status === 'pending' ? pending.questions[0]?.question : undefined
        message = taskNoticeSummary(question ?? '') || taskNoticeSummary(body) || '请打开任务回答。'
      } else if (what === '等待权限审批') {
        message = '请打开任务查看请求并选择允许或拒绝。'
      }
      const notification = new Notification({ title, body: message })
      notification.on('click', () => {
        deps.getMainWindow()?.show()
        deps.getMainWindow()?.focus()
        deps.getMainWindow()?.webContents.send('task:focus', task.id)
      })
      notification.show()
    } catch {}
  }
}

/** AutomationEngine 端口 notify：自动化运行通知（标题原样透传，点击聚焦触发任务） */
export function createAutomationNotifier(deps: { getMainWindow: () => BrowserWindow | null }): (input: { title: string; body: string; taskId?: string }) => void {
  return ({ title, body, taskId }) => {
    try {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title, body: (body || '').slice(0, 180) })
      notification.on('click', () => {
        deps.getMainWindow()?.show()
        deps.getMainWindow()?.focus()
        if (taskId) deps.getMainWindow()?.webContents.send('task:focus', taskId)
      })
      notification.show()
    } catch {}
  }
}

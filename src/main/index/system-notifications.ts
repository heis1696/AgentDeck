// 系统通知装配：runner 任务通知与自动化引擎通知两处，各自的标题与点击行为保持入口原样。
// mainWindow 是 index.ts 会重新赋值的模块级变量：经 getMainWindow 取值函数在触发/点击时读取，
// 不按值捕获（通知存活期间窗口可能被销毁重建）。
import { Notification } from 'electron'
import type { BrowserWindow } from 'electron'
import type { Task } from '../../shared/types'

/** TaskRunner 端口 notify：任务状态变化通知（标题 `任务{what}: {title}`，点击聚焦该任务） */
export function createRunnerTaskNotifier(deps: { getMainWindow: () => BrowserWindow | null }): (task: Task, what: string, body: string) => void {
  return (task, what, body) => {
    try {
      if (!Notification.isSupported()) return
      const notification = new Notification({ title: `任务${what}: ${task.title}`, body: (body || '').slice(0, 180) })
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

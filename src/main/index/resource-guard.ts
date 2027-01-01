// 资源守护装配：启动进程守护，把超限、内存告急和崩溃写进运行记录，并用系统通知告诉用户。
import { app, Notification } from 'electron'
import { memorySample, startProcessGuard, type MemoryBudgetSource, type MemorySample } from '../platform/process-guard'
import { resolveHotState } from '../hot/resolve'
import { openRunJournal } from '../run-journal'
import { GIB } from '../../shared/memory-budget'

const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`

export function startResourceGuard(deps: { onRelieved: () => void }, budgets: MemoryBudgetSource): void {
  const userData = app.getPath('userData')
  const shell = app.getVersion()
  // 热更后实际运行的是载荷版本，壳版本不变
  const version = app.isPackaged ? resolveHotState(userData, shell).payload?.version ?? shell : shell
  const journal = openRunJournal(userData, version, memorySample)
  const notify = (title: string, body: string) => {
    try { if (Notification.isSupported()) new Notification({ title, body }).show() } catch { /* 通知失败不影响守护 */ }
  }
  const usage = (sample: MemorySample) => `已用 ${gib(sample.commitUsed)} / ${gib(sample.commitLimit)}`

  startProcessGuard({
    onLimit: ({ label, taskId, pid, rootPid, scope, limits }) => {
      const limit = gib(scope === 'process' ? limits.processBytes : limits.treeBytes)
      journal.record('memory-limit', { label, taskId, rootPid, pid, scope, processBytes: limits.processBytes, treeBytes: limits.treeBytes, hitGiB: (scope === 'process' ? limits.processBytes : limits.treeBytes) / GIB, limit })
      notify('任务内存达到额度上限', `${scope === 'process' ? '单个进程' : '同一进程树合计'}达到 ${limit} 上限。位置：${label || '未知'}`)
    },
    onPressure: (tight, sample) => {
      journal.record(tight ? 'memory-tight' : 'memory-relieved', { memory: sample })
      if (tight) notify('系统内存告急，已暂停启动新任务', `${usage(sample)}。运行中的任务不受影响，内存回落后自动继续。`)
      else deps.onRelieved()
    },
    onError: (message) => {
      console.warn('[process-guard]', message)
      journal.record('guard-error', { message })
    }
  }, { budgets })

  app.on('render-process-gone', (_event, _contents, details) => journal.record('render-process-gone', { reason: details.reason, exitCode: details.exitCode, memory: memorySample() }))
  app.on('child-process-gone', (_event, details) => journal.record('child-process-gone', { type: details.type, reason: details.reason, exitCode: details.exitCode, memory: memorySample() }))
  // 只旁听，不改变原有的异常处理
  process.on('uncaughtExceptionMonitor', (error) => journal.record('uncaught-exception', { error: String(error?.stack ?? error).slice(0, 4000) }))
  app.once('quit', () => journal.close())
  // 关机和注销不保证触发 quit，避免下次启动误报异常退出
  app.on('browser-window-created', (_event, window) => window.on('session-end', () => journal.close()))
}

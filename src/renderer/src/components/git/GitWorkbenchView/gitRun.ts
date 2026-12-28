// 写操作与派单的统一入口：操作互斥、版本核对，以及结束后的复读。
import type { Dispatch, MutableRefObject, SetStateAction } from 'react'
import type { GitUiBridge } from '../../../../../shared/git-ui'
import { ui } from '../../../ui/interaction-center'
import { sameRevision, showError, type GitActions } from '../controls'
import type { ActiveOperation } from '../GitBanners'
import type { useRepositoryState } from './useRepositoryStatus'

export function createGitRun({ repository, api, dir, running, setActiveOp, invalidateStash, refresh, choice, onOpenTask }: {
  repository: ReturnType<typeof useRepositoryState>
  api: GitUiBridge
  dir: string
  running: MutableRefObject<boolean>
  setActiveOp: Dispatch<SetStateAction<ActiveOperation | null>>
  invalidateStash: () => number
  refresh: (scope?: 'index' | 'full') => Promise<void>
  choice: GitActions['choice']
  onOpenTask: (id: string) => void
}) {
  const { status, latestStatus, activeRef, mounted, sequence, refreshing, refreshQueued } = repository

  const run: GitActions['run'] = async (call, { readOnly, refreshScope, label = '正在执行 Git 操作…', opId, expectedStatus, onFailure } = {}) => {
    const current = latestStatus.current
    const baseline = expectedStatus ?? status
    if (!mounted.current || running.current || !current || current.ownership === 'not-a-repo') return
    if (!readOnly && current.ownership !== 'writable-main') return
    if (!readOnly && (!baseline || !sameRevision(current, baseline))) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    if (!readOnly) invalidateStash()
    const refreshAfter = !readOnly || !!refreshScope
    if (refreshAfter) {
      // 写前在途的快照不能覆盖写后结果，被打断的完整刷新不能降级成索引刷新。
      sequence.current++
      if (refreshing.current) refreshQueued.current = 'full'
      refreshing.current = false
    }
    running.current = true
    const startedAt = Date.now()
    setActiveOp({ label, opId, startedAt, lastProgressAt: startedAt })
    try {
      const result = await call()
      if (!mounted.current) return
      if (result.ok) return result.data
      onFailure?.(result)
      if (result.code === 'cancelled') ui.toast.info(result.interruptedWrite ? '写盘阶段已中止，请核对工作区状态' : '操作已取消')
      else if (result.code === 'stale-ref') ui.toast.info('仓库状态刚发生更新，已自动刷新，请确认后再重试')
    } catch (reason) { if (mounted.current) showError(reason) }
    finally {
      if (mounted.current && refreshAfter) await refresh(refreshScope)
      running.current = false
      if (mounted.current) {
        setActiveOp(null)
        if (refreshQueued.current && activeRef.current && !refreshing.current) void refresh(refreshQueued.current)
      }
    }
  }
  const dispatch: GitActions['dispatch'] = async input => {
    const readOnly = input.action === 'review-changes' || input.action === 'explain-commit' || input.action === 'summarize-compare'
    const task = await run(() => api.dispatchAgent({ ...input, dir, agentId: choice.agentId || undefined }), {
      readOnly,
      label: '正在派发 Agent 任务…'
    })
    if (task) { ui.toast.success(`已派发：${task.title}`); onOpenTask(task.taskId) }
  }
  return { run, dispatch }
}

import type { GitIntegrationWorktreeItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { expectedRevision, type GitActions } from './controls'
import { canCleanupDeliveryTarget, getDeliveryName, reviewKey } from './deliveryReview'

/** 清理全部已证明合入的交付。侧栏和交付总览共用 */
export function useBatchClean(cleanableDoneItems: GitIntegrationWorktreeItem[], status: GitWorkbenchStatus | undefined, actions: GitActions,
  onBatchCleaned?: (cleanedKeys: string[]) => void) {
  const { api, run } = actions
  const disabled = actions.busy || status?.ownership !== 'writable-main'
  return async () => {
    if (disabled || typeof api.dismissIntegration !== 'function' || !cleanableDoneItems.length || !status) return
    const targets = cleanableDoneItems
    const previewLines = targets.slice(0, 5).map(entry => `· ${getDeliveryName(entry).title}`).join('\n')
    const moreLine = targets.length > 5 ? `\n…等共 ${targets.length} 项` : ''
    const confirmed = await ui.confirm({
      title: `清理全部 ${targets.length} 项已合入交付？`,
      body: `将清理以下任务交付的分支与非活跃工作树（删除前会保留可恢复的快照）：\n${previewLines}${moreLine}`,
      confirmText: '全部清理',
      danger: false
    })
    if (!confirmed) return
    const snapshot = status
    const summary = await run(async () => {
      let succeeded = 0
      let failed = 0
      const succeededKeys: string[] = []
      const failedReasons: string[] = []
      for (const entry of targets) {
        const hasWorktree = Boolean(entry.worktreePath)
        const isManaged = canCleanupDeliveryTarget(entry)
        const isCurrent = Boolean(entry.branch && !snapshot.detached && snapshot.branch === entry.branch)
        const cleanup = isManaged && !(isCurrent && !hasWorktree)
        try {
          const res = await api.dismissIntegration!({
            dir: snapshot.dir,
            taskId: entry.taskId,
            ...(entry.branch ? { branch: entry.branch } : {}),
            ...(entry.worktreePath ? { worktreePath: entry.worktreePath } : {}),
            cleanup,
            ...expectedRevision(snapshot)
          })
          if (res.ok && res.data.warnings?.length) {
            failed++
            failedReasons.push(`${getDeliveryName(entry).title}：${res.data.warnings[0]}`)
          } else if (res.ok) {
            succeeded++
            succeededKeys.push(reviewKey(entry))
          } else {
            failed++
            failedReasons.push(`${getDeliveryName(entry).title}：${res.error}`)
          }
        } catch (error) {
          failed++
          failedReasons.push(`${getDeliveryName(entry).title}：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return { ok: true as const, data: { succeeded, failed, succeededKeys, failedReasons } }
    }, {
      expectedStatus: snapshot,
      label: `正在清理 ${targets.length} 项已合入交付…`
    })
    if (!summary) return
    onBatchCleaned?.(summary.succeededKeys)
    if (summary.failed === 0) {
      ui.toast.success(`已清理 ${summary.succeeded} 项已合入交付`)
    } else if (summary.succeeded > 0) {
      ui.toast.warn(`批量清理完成：成功 ${summary.succeeded} 项，失败 ${summary.failed} 项${summary.failedReasons[0] ? `（${summary.failedReasons[0]}）` : ''}`)
    } else {
      ui.toast.error(`批量清理失败（${summary.failed} 项）${summary.failedReasons[0] ? `：${summary.failedReasons[0]}` : ''}`)
    }
  }
}

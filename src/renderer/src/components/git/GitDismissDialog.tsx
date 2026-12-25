import { useId, useState, type FormEvent } from 'react'
import { isArchivedIntegrationItem, type GitIntegrationWorktreeItem, type GitWorkbenchStatus } from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { canCleanupDeliveryTarget, isAutoManagedBranch } from './deliveryReview'

export interface GitDismissDialogProps {
  item: GitIntegrationWorktreeItem
  status?: GitWorkbenchStatus
  defaultCleanup?: boolean
  onClose: () => void
  onConfirm: (cleanup: boolean) => void
}

/** 确认已合入并清理 / 标记不需要（并可选清理非活跃工作树与本地托管分支）弹窗 */
export function GitDismissDialog({ item, status, defaultCleanup = false, onClose, onConfirm }: GitDismissDialogProps) {
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose,
    kind: 'modal',
    name: 'git-dismiss-integration',
    trap: true
  })

  const archived = isArchivedIntegrationItem(item) || item.delivery?.verdict === 'landed' || item.delivery?.verdict === 'empty'
  const isLikelyLanded = item.delivery?.verdict === 'likely-landed'
  const isOrphan = item.archiveReason === 'orphan'
  const hasWorktree = Boolean(item.worktreePath)
  const isAutoBranch = isAutoManagedBranch(item.branch)
  const canCleanupTarget = canCleanupDeliveryTarget(item)
  const isCurrentBranch = Boolean(item.branch) && !status?.detached && status?.branch === item.branch
  const branchOnlyBlocked = isCurrentBranch && !hasWorktree

  const [cleanup, setCleanup] = useState(() => canCleanupTarget && !branchOnlyBlocked && (Boolean(defaultCleanup) || isOrphan))
  const effectiveCleanup = canCleanupTarget && !branchOnlyBlocked ? cleanup : false
  const submitDisabled = isOrphan && !effectiveCleanup

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    onConfirm(effectiveCleanup)
  }

  const title = isLikelyLanded && defaultCleanup
    ? '确认已合入并清理'
    : archived || defaultCleanup
      ? '清理分支与工作树'
      : '标记为不需要'

  const pillText = effectiveCleanup ? '删除前保留可恢复快照' : '移出待合入列表'

  const confirmText = isLikelyLanded && defaultCleanup
    ? (effectiveCleanup ? '确认已合入并清理' : '确认已合入')
    : archived || defaultCleanup
      ? (effectiveCleanup ? '确认清理' : '标记已处理')
      : (effectiveCleanup ? '标记并清理' : '确认不需要')

  const desc = isLikelyLanded && defaultCleanup
    ? '确认这些改动已合入目标分支后，将移出待你确认列表。删除分支或工作树前会自动保留可恢复的快照。'
    : archived
      ? '该任务交付已归入已合入可清理。确认后将清理选中的工作树或本地托管分支，删除前会自动保留可恢复的快照。'
      : '标记后该任务交付将归入「已合入，可清理」，不再提示合入。'

  const cleanupSubText = hasWorktree && isAutoBranch
    ? isCurrentBranch
      ? `移除关联的非活跃工作树目录（当前正检出 ${item.branch}，将跳过删除分支）。`
      : `移除关联的非活跃工作树目录并删除本地 ${item.branch} 分支（删除前会自动保留可恢复的快照）。`
    : hasWorktree
      ? '移除关联的非活跃工作树目录（删除前会自动保留可恢复的快照）。'
      : `删除本地 ${item.branch} 分支（删除前会自动保留可恢复的快照）。`

  return (
    <div className="overlay" ref={layerRef} onClick={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dialog gw-modal" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="gw-modal-head">
          <h2 id={titleId}>{title}</h2>
          <span className="gw-pill gw-pill-muted gw-end">{pillText}</span>
        </div>
        <form className="gw-modal-form" onSubmit={handleSubmit}>
          <div className="gw-modal-body">
            <div className="gw-modal-target">
              <strong>{item.issueIdentifier ? `${item.issueIdentifier} · ` : ''}{item.taskTitle}</strong>
              <code>{item.branch || 'HEAD'} → {item.targetBranch || 'HEAD'}</code>
            </div>
            <p className="gw-modal-desc">{desc}</p>
            {canCleanupTarget && (
              <label className="gw-check-card">
                <input
                  type="checkbox"
                  checked={effectiveCleanup}
                  disabled={branchOnlyBlocked}
                  onChange={event => setCleanup(event.target.checked)}
                />
                <span>
                  <b>同时清理非活跃工作树与本地分支</b>
                  <span className="gw-check-sub">{cleanupSubText}</span>
                </span>
              </label>
            )}
            {isCurrentBranch && (
              <div className="gw-modal-warn" role="status">
                当前主仓库正检出分支 <code>{item.branch}</code>，不会直接删除该分支（{hasWorktree ? '可仅清理工作树或先切回其他分支' : '请先切回其他分支后再删枝'}）。
              </div>
            )}
            {item.worktreeDirty && effectiveCleanup && (
              <div className="gw-modal-warn" role="alert">
                关联工作树还有未提交改动；清理前会把这些内容一并存入可恢复的快照。
              </div>
            )}
          </div>
          <div className="gw-modal-foot">
            <button type="button" className="gw-btn gw-btn-ghost" onClick={onClose}>取消</button>
            <button type="submit" className="gw-btn gw-btn-primary" disabled={submitDisabled}>{confirmText}</button>
          </div>
        </form>
      </div>
    </div>
  )
}

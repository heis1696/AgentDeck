import { useId, useState, type FormEvent } from 'react'
import { isArchivedIntegrationItem, type GitIntegrationWorktreeItem, type GitWorkbenchStatus } from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export interface GitDismissDialogProps {
  item: GitIntegrationWorktreeItem
  status?: GitWorkbenchStatus
  defaultCleanup?: boolean
  onClose: () => void
  onConfirm: (cleanup: boolean) => void
}

/** 弃用集成分支 / 标记已人工同步（并可选清理非活跃工作树与本地分支）弹窗 */
export function GitDismissDialog({ item, status, defaultCleanup = false, onClose, onConfirm }: GitDismissDialogProps) {
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose,
    kind: 'modal',
    name: 'git-dismiss-integration',
    trap: true
  })

  const archived = isArchivedIntegrationItem(item)
  const isOrphan = item.archiveReason === 'orphan'
  const hasWorktree = Boolean(item.worktreePath)
  const isAutoTaskBranch = Boolean(item.branch) && item.branch.startsWith('agentdeck/task-')
  const canCleanupTarget = hasWorktree || isAutoTaskBranch
  const isCurrentBranch = Boolean(item.branch) && !status?.detached && status?.branch === item.branch
  const branchOnlyBlocked = isCurrentBranch && !hasWorktree

  const [cleanup, setCleanup] = useState(() => canCleanupTarget && !branchOnlyBlocked && (Boolean(defaultCleanup) || isOrphan))
  const effectiveCleanup = canCleanupTarget && !branchOnlyBlocked ? cleanup : false
  const submitDisabled = isOrphan && !effectiveCleanup

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    onConfirm(effectiveCleanup)
  }

  const title = archived && defaultCleanup ? '清理已归档分支与工作树' : '弃用 / 标记已人工同步'
  const pillText = archived ? '释放残留分支与工作树' : '立刻移出待合入告警'
  const confirmText = effectiveCleanup ? '弃用并清理' : '确认弃用 / 标记已同步'

  const cleanupSubText = hasWorktree && isAutoTaskBranch
    ? isCurrentBranch
      ? `移除关联的非活跃 .agentdeck-worktrees 目录（主仓当前正检出 ${item.branch}，将跳过删枝）。`
      : `移除关联的非活跃 .agentdeck-worktrees 目录并删除本地 ${item.branch} 分支（不可撤销）。`
    : hasWorktree
      ? '移除关联的非活跃 .agentdeck-worktrees 目录（不可撤销）。'
      : `删除本地 ${item.branch} 分支（不可撤销）。`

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
              <strong>{item.issueIdentifier || item.issueId || item.taskId} · {item.taskTitle}</strong>
              <code>{item.branch || 'HEAD'} → {item.targetBranch || 'HEAD'} · {item.aheadCount} 个独有提交</code>
            </div>
            <p className="gw-modal-desc">
              {archived
                ? '该任务分支已归档（不再计入待合入统计与冲突告警）。确认后将清理选中的非活跃工作树或本地分支。'
                : '标记后该分支将持久化记为「已弃用 / 已人工同步」，立刻从待合入角标、顶部引导条和冲突告警中消失，仅收纳在侧栏折叠的「历史 / 已归档」分组中。'}
            </p>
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
                提示：当前主仓库正检出分支 <code>{item.branch}</code>，不可直接删除该分支（{hasWorktree ? '可仅清理非活跃工作树或保留标记' : '仅可标记弃用；如需删枝请先切回其他分支'}）。
              </div>
            )}
            {item.worktreeDirty && effectiveCleanup && (
              <div className="gw-modal-warn" role="alert">
                提示：关联托管工作树存在未提交改动；勾选清理将一并丢弃该工作树中的未提交内容。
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

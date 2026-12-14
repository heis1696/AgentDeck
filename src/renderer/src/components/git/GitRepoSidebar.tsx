import { FolderGit2, GitBranch, GitMerge, Layers } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitRepoSummaryItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { sharedPathKey } from '../../../../shared/path-key'

export function reviewKey(item: GitIntegrationWorktreeItem) {
  return JSON.stringify([item.kind, item.taskId, item.branch, item.worktreePath])
}

interface Props {
  repos: GitRepoSummaryItem[]
  status?: GitWorkbenchStatus
  items: GitIntegrationWorktreeItem[]
  active?: GitIntegrationWorktreeItem
  onReview: (item: GitIntegrationWorktreeItem) => void
  onRepo: (dir: string) => void
}

export function GitRepoSidebar({ repos, status, items, active, onReview, onRepo }: Props) {
  return <aside className="gw-sidebar gw-scroll" aria-label="仓库导航">
    <details open><summary>AgentDeck 联动 <span className="gw-count">{items.length}</span></summary>
      {!items.length && <div className="gw-empty">暂无集成分支或托管工作树</div>}
      {items.map(item => {
        const Icon = item.kind === 'integration' ? GitMerge : Layers
        const running = item.taskStatus === 'running' || status?.activeTasks.some(task => task.taskId === item.taskId)
        return <button key={reviewKey(item)} className="gw-link" aria-pressed={active === item} onClick={() => onReview(item)} title={`${item.taskTitle} · ${item.branch}`}>
          <span className="gw-row"><Icon size={14} /><strong className="gw-clip">{item.issueIdentifier || item.issueId || item.taskId} · {item.taskTitle}</strong></span>
          <span className="gw-clip">{item.kind === 'worktree' ? 'Worktree · ' : ''}{item.branch}</span>
          <span className="gw-row gw-wrap">↑{item.aheadCount}
            {item.needsMerge && <span className="gw-badge">待合入</span>}
            {!!(item.conflictFiles?.length || item.mode === 'fallback_conflict') && <span className="gw-badge gw-danger">冲突</span>}
            {running && <span className="gw-badge gw-good">运行中</span>}
          </span>
        </button>
      })}
    </details>
    <details open><summary>本地分支 <span className="gw-count">{status?.branches.length || 0}</span></summary>
      {status?.branches.map(branch => <div key={branch.name} className="gw-row gw-branch" aria-current={branch.current} title={branch.upstream || branch.name}>
        <GitBranch size={13} /><span className="gw-clip">{branch.name}</span><span className="gw-end">↑{branch.ahead} ↓{branch.behind}</span>
      </div>)}
    </details>
    <details open><summary>仓库 <span className="gw-count">{repos.length}</span></summary>
      {repos.map(repo => <button key={repo.repoDir} className="gw-repo" title={repo.repoDir} onClick={() => onRepo(repo.repoDir)}
        aria-pressed={!!status && sharedPathKey(status.dir) === sharedPathKey(repo.repoDir)}>
        <FolderGit2 size={14} /><span className="gw-clip">{repo.name}</span>{!!repo.pendingIntegrationCount && <span className="gw-count gw-end">{repo.pendingIntegrationCount}</span>}
      </button>)}
    </details>
  </aside>
}

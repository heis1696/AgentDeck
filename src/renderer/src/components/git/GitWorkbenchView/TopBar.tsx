// 顶栏：仓库与分支切换、远端同步、分支与贮藏、仓库工具按钮。
import type { MouseEvent } from 'react'
import { Archive, ArrowDownToLine, ArrowDownUp, ArrowUpFromLine, ChevronDown, FolderGit2, FolderPlus, GitBranch, GitBranchPlus, GitMerge, KeyRound, LayoutGrid, PackageCheck, PanelLeftClose, PanelLeftOpen, RefreshCw, SquareTerminal } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitOutputEntry, GitPullMode, GitRepoSummaryItem, GitSyncInput, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { useRepoRefs } from '../GitRepoSidebar'
import { GitToolButton } from '../GitToolButton'
import { GitTooltip } from '../GitTooltip'
import type { useRepoCommands } from '../useRepoCommands'
import { PULL_STRATEGY_LABEL } from './model'

export function TopBar({ showNavigation, busy, toggleSidebar, dir, onRepo, repos, status, openBranchQuickMenu, pullMode, autoResolveConflict, disabled, sync, openSyncMenu, mergeDisabled, openMerge, commands, refs, openStashMenu, openWorktrees, worktreeCount, pending, showDeliveries, multiRepoOpen, setMultiRepoOpen, addRepo, setVaultOpen, refreshAll, output, toggle, entries }: {
  showNavigation: boolean
  busy: boolean
  toggleSidebar: () => void
  dir: string
  onRepo: (dir: string) => void
  repos: GitRepoSummaryItem[]
  status?: GitWorkbenchStatus
  openBranchQuickMenu: (event: MouseEvent) => void
  pullMode: GitPullMode
  autoResolveConflict: boolean
  disabled: boolean
  sync: (op: GitSyncInput['op']) => Promise<unknown>
  openSyncMenu: (event: MouseEvent) => void
  mergeDisabled: boolean
  openMerge: () => void
  commands: Pick<ReturnType<typeof useRepoCommands>, 'createBranch'>
  refs: Pick<ReturnType<typeof useRepoRefs>, 'stashes'>
  openStashMenu: (event: MouseEvent) => void
  openWorktrees?: () => void
  worktreeCount?: number
  pending: GitIntegrationWorktreeItem[]
  showDeliveries: () => void
  multiRepoOpen: boolean
  setMultiRepoOpen: (update: (value: boolean) => boolean) => void
  addRepo: () => void
  setVaultOpen: (open: boolean) => void
  refreshAll: () => void
  output: boolean
  toggle: () => void
  entries: GitOutputEntry[]
}) {
  return <header className="gw-topbar">
    <div className="gw-group gw-repo-tools">
      <GitTooltip title={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} desc="隐藏或显示左侧分支、标签与任务联动导航树">
        <button type="button" className="gw-btn gw-btn-ghost gw-icon-only" aria-label={showNavigation ? '收起仓库侧栏' : '展开仓库侧栏'} aria-expanded={showNavigation} aria-pressed={showNavigation} disabled={busy} onClick={toggleSidebar}>
          {showNavigation ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
        </button>
      </GitTooltip>
      <GitTooltip title="切换仓库" desc="选择要管理的本地 Git 项目目录">
        <select className="gw-select gw-repo-select" aria-label="选择仓库" title={dir} disabled={busy} value={dir} onChange={event => onRepo(event.target.value)}>
          {!repos.some(repo => repo.repoDir === dir) && <option value={dir}>{dir}</option>}
          {repos.map(repo => <option key={repo.repoDir} value={repo.repoDir} title={repo.repoDir}>{repo.name}{repos.some(other => other !== repo && other.name === repo.name) && ` · ${repo.repoDir}`}</option>)}
        </select>
      </GitTooltip>
    </div>
    {status && <GitTooltip title={`当前分支：${status.branch || status.headSha.slice(0, 8)}（点击切换）`} desc={`点击快速切换本地分支或新建分支 · 提交 ${status.headSha.slice(0, 8)} · ↑ 本地待推送 · ↓ 远端待拉取`}>
      <button type="button" className="gw-branch-pill gw-branch-btn" disabled={busy} onClick={openBranchQuickMenu}>
        <GitBranch size={14} />
        <span className="gw-clip">{status.branch || status.headSha.slice(0, 8)}</span>
        <span className="gw-sync-tag">
          <span className="gw-sync-up">↑{status.ahead}</span>
          <span className="gw-sync-down">↓{status.behind}</span>
        </span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
    </GitTooltip>}
    <div className="gw-sep" />
    <div className="gw-toolset" role="group" aria-label="远端同步">
      <GitToolButton icon={ArrowDownToLine} label="拉取" tone="in" tip="拉取最新代码"
        desc={pullMode === 'manual-merge' ? '手动合并 · 能快进时直接更新，分叉时由你处理冲突、检查并提交合并结果' : `一步拉取远端更新（当前策略：${PULL_STRATEGY_LABEL[pullMode]}）${autoResolveConflict ? ' · 已开启冲突自动派 Agent 解决' : ''}`}
        count={status && status.behind > 0 ? `↓${status.behind}` : undefined}
        disabled={disabled || !!status?.conflictKind} onClick={() => void sync('pull')} />
      <GitToolButton icon={ArrowUpFromLine} label={status && !status.upstream ? '首次推送' : '推送'} tone="out" tip="推送到远端"
        desc={pullMode === 'manual-merge' ? '如需合并，推送会暂停。请手动提交合并结果后再推送。' : '把本地提交上传到远端；若远端有新提交，会自动先拉取合并再推送'}
        count={status && status.ahead > 0 ? `↑${status.ahead}` : undefined}
        disabled={disabled || !!status?.conflictKind || status?.detached || status?.unborn} onClick={() => void sync('push')} />
      <GitToolButton icon={ArrowDownUp} label="同步" aria-label="同步选项" menu tip="同步选项" desc="一键同步、检查远端更新、拉取方式和冲突处理"
        disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={openSyncMenu}>
        {autoResolveConflict && pullMode !== 'manual-merge' && <span className="gw-auto-resolve-badge" aria-label="已开启自动解冲突" />}
      </GitToolButton>
    </div>
    <div className="gw-sep" />
    <div className="gw-toolset" role="group" aria-label="分支与贮藏">
      <GitToolButton icon={GitMerge} label="合并" tone="branch" collapsible tip="合并分支" desc="选择本地或远端跟踪分支，合并到当前分支" disabled={mergeDisabled} onClick={openMerge} />
      <GitToolButton icon={GitBranchPlus} label="新建分支" tone="branch" collapsible tip="新建分支" desc="基于当前提交创建一个新的本地分支" disabled={disabled} onClick={() => commands.createBranch()} />
      <GitToolButton icon={Archive} label="贮藏" tone="stash" collapsible menu tip="贮藏 (Stash)" desc="把当前未提交的改动临时存起来，切分支或拉代码后再恢复"
        count={refs.stashes.length || undefined} disabled={disabled} onClick={openStashMenu} />
      {openWorktrees && <GitToolButton icon={FolderGit2} label="工作树" tone="branch" collapsible tip="工作树 (Worktree)"
        desc="查看、添加、移除同一仓库的多个检出目录，并快速跳转" count={worktreeCount && worktreeCount > 1 ? worktreeCount : undefined}
        disabled={busy || !status || status.ownership === 'not-a-repo'} onClick={openWorktrees} />}
    </div>
    {!!pending.length && <>
      <div className="gw-sep" />
      <GitToolButton icon={PackageCheck} label="待合入" tone="task" className="gw-review-link" count={pending.length} tip={`${pending.length} 份任务交付待合入`}
        desc={`有改动还没进入 ${pending[0].targetBranch || '目标分支'}，点击查看清单。`} onClick={showDeliveries} />
    </>}
    <div className="gw-spacer" />
    <div className="gw-toolset gw-utility-tools" role="group" aria-label="仓库与工具">
      <GitToolButton icon={LayoutGrid} label="多仓总览" collapsible tip="多仓库总览" desc="集中查看全部已知仓库的分支、改动、冲突与待合入状态，支持一键批量检查远端更新"
        aria-pressed={multiRepoOpen} disabled={busy} onClick={() => setMultiRepoOpen(value => !value)} />
      <GitToolButton icon={FolderPlus} label="添加仓库" collapsible tip="添加本地仓库" desc="选择本机已有 Git 目录并常驻保存到列表" disabled={busy} onClick={addRepo} />
      <GitToolButton icon={KeyRound} label="凭据" collapsible tip="凭据密码库" desc="使用系统加密管理各 Git 服务器的账号与访问令牌，拉取/推送免重复输入" disabled={busy} onClick={() => setVaultOpen(true)} />
      <GitToolButton icon={RefreshCw} label="刷新" collapsible tip="刷新仓库状态" desc="重新扫描工作区文件变更、分支列表与提交历史" disabled={busy} onClick={refreshAll} />
      <GitToolButton icon={SquareTerminal} label="命令日志" collapsible tip="命令日志" desc="查看提交、拉取、推送等 Git 命令的执行记录与输出" aria-expanded={output} onClick={toggle}>
        {entries[0]?.ok === false && <span className="gw-dot-err" aria-label="最近命令失败" />}
      </GitToolButton>
    </div>
  </header>
}

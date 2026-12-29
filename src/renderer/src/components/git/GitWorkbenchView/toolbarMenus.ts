// 顶栏“同步”和“贮藏”两个下拉菜单的条目。
import { Archive, ArchiveRestore, ArrowDownUp, CloudDownload, Eye, FolderArchive, PackageOpen, ShieldAlert, Trash2 } from 'lucide-react'
import type { GitPullMode, GitSyncInput, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import type { useGitMenu } from '../GitContextMenu'
import type { useRepoRefs } from '../GitRepoSidebar'
import type { useRepoCommands } from '../useRepoCommands'

export function createToolbarMenus({ open, refs, commands, status, busy, disabled, pullMode, autoResolveConflict, smartSyncAll, sync, updatePullMode, updateAutoResolve }: {
  open: ReturnType<typeof useGitMenu>['open']
  refs: ReturnType<typeof useRepoRefs>
  commands: ReturnType<typeof useRepoCommands>
  status?: GitWorkbenchStatus
  busy: boolean
  disabled: boolean
  pullMode: GitPullMode
  autoResolveConflict: boolean
  smartSyncAll: () => Promise<void>
  sync: (op: GitSyncInput['op'], retry?: GitSyncInput, options?: Pick<GitSyncInput, 'prune' | 'forceWithLease'>) => Promise<unknown>
  updatePullMode: (next: GitPullMode) => void
  updateAutoResolve: (next: boolean) => void
}) {
  function openSyncMenu(event: Parameters<typeof open>[0]) {
    const pushBlocked = disabled || !!status?.conflictKind || status?.detached || status?.unborn
    const fetchBlocked = busy || !status || status.ownership === 'not-a-repo'
    const manual = pullMode === 'manual-merge'
    open(event, [
      { heading: '同步' },
      { label: '一键同步', title: '先拉取远端更新，再推送本地提交', icon: ArrowDownUp, disabled: pushBlocked, action: () => void smartSyncAll() },
      { label: '仅检查远端更新', title: '只刷新领先和落后的数量，不改动本地文件（Fetch）', icon: CloudDownload, disabled: fetchBlocked, action: () => void sync('fetch') },
      { label: '检查更新并清理已删除的远端分支', title: '远端已经删掉的分支会从本地列表移除，本地分支不受影响', icon: CloudDownload, disabled: fetchBlocked, action: () => void sync('fetch', undefined, { prune: true }) },
      { divider: true },
      { heading: '拉取方式' },
      { label: '智能合并', title: '能快进就快进，分叉时自动创建合并提交', checked: pullMode === 'merge', action: () => updatePullMode('merge') },
      { label: '手动合并', title: '分叉时先暂存合并结果，由你检查后提交', checked: manual, action: () => updatePullMode('manual-merge') },
      { label: '变基更新', title: '把本地提交接到远端最新提交之后，提交 ID 会改变', checked: pullMode === 'rebase', action: () => updatePullMode('rebase') },
      { label: '仅快进', title: '本地与远端分叉时停止，不做任何改动', checked: pullMode === 'ff-only', action: () => updatePullMode('ff-only') },
      { divider: true },
      { heading: '遇到冲突' },
      { label: '遇冲突时自动派 Agent 智能解决', title: manual ? '手动合并时不会自动派发，可在冲突区按需派 Agent' : '拉取或推送合并出现冲突时，自动派 Agent 处理', checked: autoResolveConflict && !manual, meta: autoResolveConflict && !manual ? '已开启' : '已关闭', disabled: manual, action: () => updateAutoResolve(!autoResolveConflict) },
      { divider: true },
      { heading: '推送' },
      { label: '强制推送（带保护）…', title: '用于改写过历史的分支。只在远端仍是本机上次看到的提交时才覆盖，远端有别人的新提交会直接拒绝', icon: ShieldAlert, danger: true, disabled: pushBlocked, action: () => void sync('push', undefined, { forceWithLease: true }) }
    ], { describe: true })
  }

  function openStashMenu(event: Parameters<typeof open>[0]) {
    const latest = refs.stashes[0]
    open(event, [
      { heading: '保存' },
      { label: '保存贮藏…', title: '临时收起当前改动，让工作区恢复干净', icon: Archive, action: () => commands.open('stash') },
      { label: '保存贮藏，包含未跟踪文件…', title: '连同还没加入 Git 的新文件一起收起', icon: FolderArchive, disabled: !status?.untracked.length, action: () => commands.open('stash', undefined, { includeUntracked: true }) },
      { divider: true },
      { heading: latest ? `最新贮藏：${latest.message}` : '还没有贮藏' },
      { label: '查看贮藏差异', title: '在下方预览改动，不影响工作区', icon: Eye, disabled: !latest, action: () => void commands.stash('show-diff', 'stash@{0}', latest?.sha) },
      { label: '应用最新贮藏', title: '恢复改动，贮藏记录保留', icon: ArchiveRestore, disabled: !latest, action: () => void commands.stash('apply', 'stash@{0}', latest?.sha) },
      { label: '弹出最新贮藏', title: '恢复改动，成功后删除这条贮藏', icon: PackageOpen, disabled: !latest, action: () => void commands.stash('pop', 'stash@{0}', latest?.sha) },
      { label: '删除最新贮藏', title: '永久删除，无法撤销', icon: Trash2, danger: true, disabled: !latest, action: () => void commands.stash('drop', 'stash@{0}', latest?.sha) }
    ], { describe: true })
  }

  return { openSyncMenu, openStashMenu }
}

// 分支快捷菜单、切换本地分支与合并分支弹窗的目标。
import { useState } from 'react'
import { Bot, Copy, GitBranch, GitBranchPlus, GitCompareArrows, GitMerge, GitPullRequestArrow, Lock, PencilLine } from 'lucide-react'
import type { GitUiBridge, GitWorkbenchStatus } from '../../../../../shared/git-ui'
import { expectedRevision, type GitActions } from '../controls'
import { copyGitText } from '../gitFileActions'
import type { useGitMenu, GitMenuItem } from '../GitContextMenu'
import { useBaseBranch } from '../GitRestackDialog'
import type { useRepoRefs } from '../GitRepoSidebar'
import type { useRepoCommands } from '../useRepoCommands'

export function useBranchActions({ api, run, open, refs, commands, status, busy, disabled, openCompare, onRestack }: {
  api: GitUiBridge
  run: GitActions['run']
  open: ReturnType<typeof useGitMenu>['open']
  refs: ReturnType<typeof useRepoRefs>
  commands: ReturnType<typeof useRepoCommands>
  status?: GitWorkbenchStatus
  busy: boolean
  disabled: boolean
  openCompare: () => void
  onRestack?: (branch: string, chooseOnto?: boolean) => void
}) {
  const [mergeTarget, setMergeTarget] = useState<{ status: GitWorkbenchStatus; sources: Map<string, string | undefined> }>()
  const repoDir = status?.repoDir || status?.dir || ''
  const { effectiveBase } = useBaseBranch(repoDir, refs)

  async function checkoutLocalBranch(name: string) {
    if (disabled || !status) return
    if (!await commands.confirm('切换分支？', `切换到本地分支 ${name}。`, '切换')) return
    await run(() => api.branchOp({ dir: status.dir, ...expectedRevision(status), op: 'checkout', name }), {
      label: `正在切换到分支 ${name}…`
    })
  }

  function openBranchQuickMenu(event: Parameters<typeof open>[0]) {
    if (!status) return
    const regular = refs.localBranches.filter(branch => !branch.name.startsWith('agentdeck/'))
    const autoCount = refs.localBranches.length - regular.length
    const list = regular.length ? regular : refs.localBranches.slice(0, 12)
    const currentSummary = !status.detached && status.branch
      ? refs.localBranches.find(branch => branch.name === status.branch)
      : undefined
    const behindCount = currentSummary && !currentSummary.mergedInto && typeof currentSummary.behindBase === 'number' && currentSummary.behindBase > 0
      ? currentSummary.behindBase
      : 0
    const baseName = effectiveBase?.name
    const hasBase = typeof api.restackPlan === 'function' && Boolean(baseName && effectiveBase?.source !== 'none')
    const restackDisabled = disabled || status.detached || !status.branch || status.unborn || !!status.conflictKind
    const sameBaseNoRemote = baseName === status.branch && (!effectiveBase?.upstreamSha || effectiveBase.upstreamSha === effectiveBase.sha)
    const restackItems: GitMenuItem[] = hasBase
      ? [
        {
          label: `Restack 到最新 ${baseName}…`,
          icon: GitPullRequestArrow,
          meta: behindCount > 0 ? `↓${behindCount}` : undefined,
          title: sameBaseNoRemote ? `当前已是基础分支 ${baseName}` : `把当前分支的提交重放到最新 ${baseName} 之上`,
          disabled: restackDisabled || sameBaseNoRemote,
          action: () => onRestack?.(status.branch)
        },
        {
          label: 'Restack 到…',
          icon: GitPullRequestArrow,
          meta: '选择基底',
          title: '选择其他本地或远端分支作为新基底',
          disabled: restackDisabled,
          action: () => onRestack?.(status.branch, true)
        }
      ]
      : []
    const branchItems: GitMenuItem[] = list.map(branch => {
      const current = !status.detached && status.branch === branch.name
      const occupied = !!branch.checkedOutWorktree
      return {
        label: branch.name,
        icon: occupied ? Lock : GitBranch,
        ...(current ? { checked: true } : {}),
        meta: [branch.ahead ? `↑${branch.ahead}` : '', branch.behind ? `↓${branch.behind}` : ''].filter(Boolean).join(' ') || undefined,
        title: current ? '当前所在分支' : occupied ? `正被其他工作树占用，暂不可切换：${branch.checkedOutWorktree}` : undefined,
        disabled: disabled || current || occupied,
        action: () => void checkoutLocalBranch(branch.name)
      }
    })
    open(event, [
      { heading: '切换本地分支' },
      ...branchItems,
      ...(autoCount > 0 ? [{ label: `另有 ${autoCount} 个 Agent 自动分支`, title: '在左侧「本地分支」里展开查看', icon: Bot, disabled: true, action: () => {} }] : []),
      { divider: true },
      { heading: '当前分支' },
      { label: '新建分支…', title: '从当前提交创建，可选择是否立即切换', icon: GitBranchPlus, disabled, action: () => commands.createBranch() },
      { label: '合并其他分支…', title: '把另一个本地或远端分支合并进来', icon: GitMerge, disabled: mergeDisabled, action: openMerge },
      ...restackItems,
      { label: '重命名当前分支…', title: '只改本地名称，远端分支不受影响', icon: PencilLine, disabled: disabled || status.detached || !status.branch, action: () => commands.open('rename', status.branch) },
      { label: '与其他分支对比', title: '查看两个分支之间的全部文件差异', icon: GitCompareArrows, disabled: busy || status.unborn, action: () => openCompare() },
      { label: '复制分支名', icon: Copy, disabled: !status.branch, action: () => void copyGitText(status.branch, '分支名') }
    ], { describe: true })
  }

  const mergeDisabled = disabled || !status?.branch || status.detached || !!status.conflictKind
  function openMerge() {
    if (!status) return
    const sources = new Map<string, string | undefined>()
    for (const branch of refs.localBranches) if (branch.name !== status.branch && !/^agentdeck\//i.test(branch.name)) sources.set(`refs/heads/${branch.name}`, branch.sha)
    for (const branch of refs.remoteBranches) if (!/^agentdeck\//i.test(branch.shortName)) sources.set(`refs/remotes/${branch.name}`, branch.sha)
    setMergeTarget({ status, sources })
  }

  return { mergeTarget, setMergeTarget, mergeDisabled, openMerge, openBranchQuickMenu }
}

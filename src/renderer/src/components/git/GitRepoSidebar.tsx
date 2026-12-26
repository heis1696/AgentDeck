import { useEffect, useState, type ReactNode } from 'react'
import { Archive, ArchiveRestore, ChevronRight, CircleCheck, CircleX, Copy, ExternalLink, Eye, GitBranch, GitBranchPlus, GitCompareArrows, GitMerge, GitPullRequestArrow, Globe, Layers, Lock, type LucideIcon, PackageOpen, PencilLine, Tag, Trash2 } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitRefsData, GitUiBridge, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { expectedRevision, showError, type GitActions } from './controls'
import {
  canCleanupDeliveryTarget,
  getDeliveryGroup,
  getSidebarDeliverySummary,
  isCleanableDoneItem,
  isDeliveryTaskRunning,
  isPendingIntegration,
  type DeliveryGroup
} from './deliveryReview'
import { useGitMenu, type GitMenuItem } from './GitContextMenu'
import { GitTooltip } from './GitTooltip'
import type { useRepoCommands } from './useRepoCommands'

export function reviewKey(item: GitIntegrationWorktreeItem) {
  return JSON.stringify([item.kind, item.taskId, item.branch, item.worktreePath])
}

export function useRepoRefs(api: GitUiBridge, status?: GitWorkbenchStatus, revision: number | GitWorkbenchStatus | undefined = status) {
  const repoDir = status?.repoDir
  const [loaded, setLoaded] = useState<{ repoDir: string; revision: typeof revision; data: GitRefsData }>()
  const refs = loaded?.repoDir === repoDir && loaded?.revision === revision ? loaded?.data : undefined
  useEffect(() => {
    if (!repoDir || typeof api.refs !== 'function') { setLoaded(undefined); return }
    let valid = true
    async function load(repoDir: string) {
      try {
        const result = await api.refs(repoDir)
        if (valid) setLoaded(result.ok ? { repoDir, revision, data: result.data } : undefined)
      } catch { if (valid) setLoaded(undefined) }
    }
    void load(repoDir)
    return () => { valid = false }
  }, [api, repoDir, revision])
  return {
    localBranches: refs?.localBranches ?? status?.branches ?? [], remoteBranches: refs?.remoteBranches ?? [],
    tags: refs?.tags ?? [], stashes: refs?.stashes ?? []
  }
}

function Group({ title, desc, count, hasContent = count > 0, icon: Icon, iconClass, empty, defaultOpen = false, children }: {
  title: string; desc: string; count: number; hasContent?: boolean; icon: LucideIcon; iconClass: string; empty: string; defaultOpen?: boolean; children: ReactNode
}) {
  return <details open={defaultOpen || undefined} className="gw-tree-section">
    <summary className="gw-tree-head" title={desc}>
      <ChevronRight className="gw-tree-chev" size={12} aria-hidden="true" />
      <Icon className={`gw-tree-cat-icon ${iconClass}`} size={14} aria-hidden="true" />
      <GitTooltip title={title} desc={desc} className="gw-tree-tip"><span className="gw-tree-title">{title}</span></GitTooltip>
      <span className="cnt">{count}</span>
    </summary>
    <div className="gw-tree-items">{hasContent ? children : <div className="gw-tree-empty">{empty}</div>}</div>
  </details>
}

interface Props {
  status?: GitWorkbenchStatus
  items: GitIntegrationWorktreeItem[]
  active?: GitIntegrationWorktreeItem
  reviewing?: boolean
  onReview: (item: GitIntegrationWorktreeItem) => void
  onRequestDismiss?: (item: GitIntegrationWorktreeItem, defaultCleanup?: boolean) => void
  onBatchCleaned?: (cleanedKeys: string[]) => void
  onCompareWithCurrent?: (targetRef: string) => void
  actions: GitActions
  commands: ReturnType<typeof useRepoCommands>
  refs: GitRefsData
  width: number
}

export function GitRepoSidebar({
  status, items, active, reviewing, onReview, onRequestDismiss, onBatchCleaned, onCompareWithCurrent,
  actions, refs, commands, width
}: Props) {
  const { open, menu } = useGitMenu(actions.busy)
  const { api, run, confirm } = actions
  const disabled = actions.busy || status?.ownership !== 'writable-main'
  const head = { dir: status?.dir || '', ...expectedRevision(status) }
  const [query, setQuery] = useState('')
  const keyword = query.trim().toLowerCase()
  const matches = (value: string) => value.toLowerCase().includes(keyword)
  const localBranches = refs.localBranches.filter(branch => matches(branch.name))
  const remoteBranches = refs.remoteBranches.filter(branch => matches(branch.name))
  const tags = refs.tags.filter(tag => matches(tag.name))
  const stashes = refs.stashes.filter(stash => matches(`${stash.ref} ${stash.message}`))
  const tasks = items.filter(item => matches(`${item.taskTitle} ${item.issueIdentifier ?? ''} ${item.taskId} ${item.branch}`))

  const needItems: GitIntegrationWorktreeItem[] = []
  const checkItems: GitIntegrationWorktreeItem[] = []
  const doneItems: GitIntegrationWorktreeItem[] = []
  const runningItems: GitIntegrationWorktreeItem[] = []
  for (const item of tasks) {
    const group = getDeliveryGroup(item, status)
    if (group === 'running') runningItems.push(item)
    else if (group === 'need') needItems.push(item)
    else if (group === 'check') checkItems.push(item)
    else doneItems.push(item)
  }
  const cleanableDoneItems = doneItems.filter(isCleanableDoneItem)
  const pendingCount = tasks.filter(item => isPendingIntegration(item, status)).length

  async function checkout(name: string, createLocal?: string) {
    if (disabled || !await confirm('切换分支？', createLocal ? `基于 ${name} 创建并切换到本地跟踪分支 ${createLocal}。` : `切换到 ${name}。`, '切换')) return
    await run(() => api.branchOp({ ...head, op: 'checkout', name, createLocal }), { label: `正在切换到分支 ${createLocal || name}…` })
  }

  async function integrate(op: 'merge' | 'rebase', name: string, refKind: 'local' | 'remote') {
    const label = op === 'merge' ? '合并' : '变基'
    if (!await confirm(`${label}分支？`, op === 'merge' ? `将 ${name} 合并到 ${status?.branch}。` : `将 ${status?.branch} 变基到 ${name}，将重写提交历史。`, label)) return
    const expectedSourceSha = (refKind === 'local' ? refs.localBranches : refs.remoteBranches).find(branch => branch.name === name)?.sha
    await run(() => api.branchOp({ ...head, op, name, refKind, ...(op === 'merge' ? { expectedSourceSha } : {}) }), { label: `正在${label}分支 ${name}…` })
  }

  async function removeIntegrationBranch(item: GitIntegrationWorktreeItem) {
    const branch = item.branch
    const running = isDeliveryTaskRunning(item, status)
    if (!branch || disabled || running || !!item.worktreePath || (!status?.detached && status?.branch === branch)) return
    if (!await confirm('删除任务分支？', item.aheadCount > 0
      ? `将强制删除分支 ${branch}（含 ${item.aheadCount} 个尚未合入 ${item.targetBranch} 的提交）。`
      : `将删除分支 ${branch}。`, '删除分支')) return
    await run(() => api.branchOp({ ...head, op: 'delete', name: branch, force: item.aheadCount > 0 }), { label: `正在删除分支 ${branch}…` })
  }

  async function handleBatchClean() {
    if (disabled || typeof api.dismissIntegration !== 'function' || !cleanableDoneItems.length || !status) return
    const targets = cleanableDoneItems
    const previewLines = targets.slice(0, 5).map(entry => `· ${entry.taskTitle}`).join('\n')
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
            failedReasons.push(`${entry.taskTitle}：${res.data.warnings[0]}`)
          } else if (res.ok) {
            succeeded++
            succeededKeys.push(reviewKey(entry))
          } else {
            failed++
            failedReasons.push(`${entry.taskTitle}：${res.error}`)
          }
        } catch (error) {
          failed++
          failedReasons.push(`${entry.taskTitle}：${error instanceof Error ? error.message : String(error)}`)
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

  function integrationMenu(item: GitIntegrationWorktreeItem, group: DeliveryGroup): GitMenuItem[] {
    const running = group === 'running'
    const canCleanup = canCleanupDeliveryTarget(item)
    const dismissDisabled = disabled || running
    const menuItems: GitMenuItem[] = [
      { icon: ExternalLink, label: '打开原任务', action: () => actions.onOpenTask(item.taskId) }
    ]
    if (item.branch) menuItems.push({ icon: Copy, label: '复制分支名', action: () => void navigator.clipboard.writeText(item.branch).catch(showError) })
    if (typeof api.dismissIntegration === 'function' && onRequestDismiss) {
      if (group === 'check') {
        menuItems.push({ divider: true }, {
          icon: CircleCheck, label: '确认已合入并清理…',
          disabled: dismissDisabled,
          action: () => onRequestDismiss(item, true)
        })
      } else if (group === 'done') {
        if (canCleanup) {
          menuItems.push({ divider: true }, {
            icon: Trash2, label: '清理分支与工作树…',
            disabled: dismissDisabled,
            action: () => onRequestDismiss(item, true)
          })
        }
      } else if (group === 'need') {
        menuItems.push({ divider: true }, {
          icon: CircleX, label: '不需要了…',
          disabled: dismissDisabled,
          action: () => onRequestDismiss(item, false)
        })
      }
    }
    if (item.kind === 'integration' && item.branch && item.sourceSha) {
      menuItems.push({ divider: true }, {
        icon: Trash2, label: `删除分支 ${item.branch}`, danger: true,
        disabled: disabled || running || !!item.worktreePath || (!status?.detached && status?.branch === item.branch),
        action: () => void removeIntegrationBranch(item)
      })
    }
    return menuItems
  }

  async function removeBranch(name: string) {
    if (!await confirm('删除本地分支？', `删除 ${name}。`, '删除')) return
    let unmerged = false
    await run(() => api.branchOp({ ...head, op: 'delete', name }), {
      label: `正在删除分支 ${name}…`,
      onFailure: result => { unmerged = /未.*合并|未.*合入|not (?:yet |fully )?merged|branch -D/i.test(result.error) }
    })
    if (unmerged && await confirm('强制删除未合并分支？', `强制删除 ${name} (-D) 可能丢失尚未合并的提交。`, '强制删除')) {
      await run(() => api.branchOp({ ...head, op: 'delete', name, force: true }), { label: `正在强制删除分支 ${name}…` })
    }
  }

  function integrations(name: string, refKind: 'local' | 'remote', current = false): GitMenuItem[] {
    return [
      { icon: GitMerge, label: `将 ${name} 合并到当前分支`, title: '合并指定分支到当前分支 (Merge)', disabled: disabled || current, action: () => void integrate('merge', name, refKind) },
      { icon: GitPullRequestArrow, label: `将当前分支变基到 ${name}`, title: '将当前分支的本地提交重放到目标分支之后 (Rebase)', disabled: disabled || current, action: () => void integrate('rebase', name, refKind) }
    ]
  }

  const isAutoBranch = (name: string) => name.startsWith('agentdeck/')
  const regularBranches = localBranches.filter(branch => !isAutoBranch(branch.name))
  const autoBranches = localBranches.filter(branch => isAutoBranch(branch.name))
  const hasUrgentIntegrations = items.some(item => getDeliveryGroup(item, status) !== 'done')

  function renderTaskItem(item: GitIntegrationWorktreeItem, group: DeliveryGroup) {
    const isSelected = active ? reviewKey(active) === reviewKey(item) : false
    const summary = getSidebarDeliverySummary(item, status)
    const branchText = item.branch || 'HEAD'
    const targetText = item.targetBranch || 'HEAD'
    const tooltip = [
      item.issueIdentifier ? `${item.issueIdentifier} · ${item.taskTitle}` : item.taskTitle,
      `分支 ${branchText} → ${targetText}`,
      summary
    ].join(' · ')
    const dotClass = group === 'need' ? 'need' : group === 'check' ? 'check' : group === 'running' ? 'run' : 'done'
    return <button
      key={reviewKey(item)}
      type="button"
      className={`gw-tree-item gw-task-branch gw-delivery-item${group === 'done' ? ' is-archived' : ''}${isSelected ? ' active' : ''}`}
      aria-pressed={isSelected}
      title={tooltip}
      onClick={() => onReview(item)}
      onContextMenu={event => open(event, integrationMenu(item, group))}
    >
      <i className={`gw-delivery-dot is-${dotClass}`} aria-hidden="true" />
      <b className="gw-delivery-item-title">{item.taskTitle}</b>
      <small className="gw-delivery-item-sub">{summary}</small>
    </button>
  }

  function localBranchMenu(name: string, current: boolean, checkedOutWorktree?: string): GitMenuItem[] {
    const occupiedHint = checkedOutWorktree ? `正被其他工作树占用 (${checkedOutWorktree})，暂不可切换或删除` : undefined
    return [
      { icon: GitBranch, label: `切换到 ${name}`, title: occupiedHint || '检出并切换到此本地分支 (Checkout)', disabled: disabled || current || !!checkedOutWorktree, action: () => void checkout(name) },
      { icon: GitBranchPlus, label: `基于 ${name} 新建分支…`, disabled, action: () => actions.createBranch(name) },
      ...(onCompareWithCurrent ? [{ icon: GitCompareArrows, label: '与当前分支对比', title: `对比当前分支与 ${name} 的改动差异`, disabled: actions.busy || current || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
      ...integrations(name, 'local', current), { divider: true },
      { icon: PencilLine, label: '重命名分支…', disabled, action: () => commands.open('rename', name) },
      { icon: Trash2, label: `删除分支 ${name}`, title: occupiedHint, disabled: disabled || current || !!checkedOutWorktree, danger: true, action: () => void removeBranch(name) }
    ]
  }

  function renderLocalBranch({ name, ahead, behind, checkedOutWorktree }: GitRefsData['localBranches'][number]) {
    const current = !status?.detached && status?.branch === name
    const itemsMenu = () => localBranchMenu(name, current, checkedOutWorktree)
    return <button key={name} className={`gw-tree-item${current ? ' active' : ''}`} aria-current={current}
      title={checkedOutWorktree ? `${name}（正被其他工作树占用：${checkedOutWorktree}）` : `${name}（单击打开操作菜单，双击快速切换）`}
      onClick={event => open(event, itemsMenu(), { describe: true })}
      onDoubleClick={() => !current && !disabled && !checkedOutWorktree && void checkout(name)}
      onContextMenu={event => open(event, itemsMenu(), { describe: true })}>
      {checkedOutWorktree ? <Lock className="gw-tree-item-icon" size={13} aria-hidden="true" /> : <GitBranch className="gw-tree-item-icon" size={13} aria-hidden="true" />}
      <span className="gw-clip">{name}</span>
      {current && <span className="gw-tree-current">当前</span>}
      {!current && !checkedOutWorktree && <span className="gw-tree-switch-hint" aria-hidden="true">操作</span>}
      {(ahead > 0 || behind > 0) && <span className="meta">{ahead > 0 ? `↑${ahead}` : ''}{ahead > 0 && behind > 0 ? ' ' : ''}{behind > 0 ? `↓${behind}` : ''}</span>}
    </button>
  }

  return <aside className="gw-sidebar" style={{ width }} aria-label="仓库导航">
    <input className="gw-input gw-nav-filter" type="search" aria-label="筛选仓库导航" placeholder="筛选任务、分支、标签…" value={query}
      onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery('') } }} />
    {keyword && !(tasks.length || localBranches.length || remoteBranches.length || tags.length || stashes.length) &&
      <button className="gw-btn gw-btn-ghost" onClick={() => setQuery('')}>无匹配结果 · 清空筛选</button>}
    <Group
      title="AgentDeck 联动"
      desc="当前仓库关联的任务交付，按状态分为需要处理、待你确认和已合入可清理"
      count={pendingCount}
      hasContent={tasks.length > 0}
      icon={Layers}
      iconClass="cat-agent"
      empty={keyword ? '无匹配任务' : '暂无关联任务'}
      defaultOpen={hasUrgentIntegrations || !!keyword || Boolean(reviewing && items.length > 0)}
    >
      {needItems.length > 0 && (
        <div className="gw-delivery-queue-section" role="group" aria-label="需要处理">
          <div className="gw-delivery-group">
            <span>需要处理</span>
            <span className="gw-delivery-group-cnt">{needItems.length}</span>
          </div>
          {needItems.map(item => renderTaskItem(item, 'need'))}
        </div>
      )}
      {checkItems.length > 0 && (
        <div className="gw-delivery-queue-section" role="group" aria-label="待你确认">
          <div className="gw-delivery-group">
            <span>待你确认</span>
            <span className="gw-delivery-group-cnt">{checkItems.length}</span>
          </div>
          {checkItems.map(item => renderTaskItem(item, 'check'))}
        </div>
      )}
      {runningItems.length > 0 && (
        <div className="gw-delivery-queue-section" role="group" aria-label="运行中">
          <div className="gw-delivery-group">
            <span>运行中</span>
            <span className="gw-delivery-group-cnt">{runningItems.length}</span>
          </div>
          {runningItems.map(item => renderTaskItem(item, 'running'))}
        </div>
      )}
      {doneItems.length > 0 && (
        <div className="gw-delivery-queue-section gw-delivery-done-section" role="group" aria-label="已合入，可清理">
          <div className="gw-delivery-group">
            <span>已合入，可清理</span>
            <span className="gw-delivery-group-cnt">{doneItems.length}</span>
            {typeof api.dismissIntegration === 'function' && (
              <button
                type="button"
                className="gw-btn gw-btn-sm gw-delivery-clean-all"
                disabled={disabled || cleanableDoneItems.length === 0}
                title={disabled
                  ? (actions.busy ? '请等待当前操作完成' : '当前目录为只读状态，请在主仓库操作')
                  : cleanableDoneItems.length === 0
                    ? '没有可清理的分支或工作树'
                    : `清理全部 ${cleanableDoneItems.length} 项已合入交付（删除前会保留可恢复的快照）`}
                onClick={() => void handleBatchClean()}
              >
                全部清理
              </button>
            )}
          </div>
          {doneItems.map(item => renderTaskItem(item, 'done'))}
        </div>
      )}
    </Group>
    <Group title="本地分支" desc="本机已有的分支，单击打开操作菜单，双击快速切换" count={localBranches.length} icon={GitBranch} iconClass="cat-local" empty="暂无本地分支" defaultOpen>
      {regularBranches.map(renderLocalBranch)}
      {autoBranches.length > 0 && (
        <details className="gw-sub-tree">
          <summary className="gw-sub-tree-head" title="由 AgentDeck 任务自动创建的隔离/交付分支，默认折叠以免干扰常用分支">
            <ChevronRight className="gw-tree-chev" size={11} aria-hidden="true" />
            <span>Agent 自动分支</span>
            <span className="cnt">{autoBranches.length}</span>
          </summary>
          <div className="gw-tree-items">{autoBranches.map(renderLocalBranch)}</div>
        </details>
      )}
    </Group>
    <Group title="远端分支" desc="远端服务器上的跟踪分支，单击或右键可检出到本地或合并" count={remoteBranches.length} icon={Globe} iconClass="cat-remote" empty="暂无远端分支">
      {remoteBranches.map(({ name, shortName }) => {
        const remoteMenu = (): GitMenuItem[] => [
          { icon: GitBranchPlus, label: '检出为本地跟踪分支…', title: '在本地创建同名跟踪分支并切换过去', disabled, action: () => void checkout(name, shortName) },
          ...(onCompareWithCurrent ? [{ icon: GitCompareArrows, label: '与当前分支对比', title: `对比当前分支与 ${name} 的改动差异`, disabled: actions.busy || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
          ...integrations(name, 'remote'),
          { icon: Copy, label: '复制分支名', action: () => void navigator.clipboard.writeText(name).catch(showError) }
        ]
        return <button key={name} className="gw-tree-item" title={`${name}（单击或右键检出/合并）`}
          onClick={event => open(event, remoteMenu(), { describe: true })}
          onContextMenu={event => open(event, remoteMenu(), { describe: true })}><span className="gw-clip">{name}</span></button>
      })}
    </Group>
    <Group title="标签" desc="版本发布里程碑标记 (Tags)，单击或右键可检出或基于标签建分支" count={tags.length} icon={Tag} iconClass="cat-tag" empty="暂无标签">
      {tags.map(({ name, sha, shortSha }) => {
        const tagMenu = (): GitMenuItem[] => [
          { icon: Tag, label: '检出此标签', title: '检出标签对应提交并进入分离 HEAD 状态 (Checkout)', disabled, action: async () => {
            if (await confirm('检出标签？', `检出 ${name} 后将处于分离 HEAD 状态。`, '检出')) await run(() => api.commitOp({ ...head, op: 'checkout', commitSha: sha }), { label: `正在检出标签 ${name}…` })
          } },
          { icon: GitBranchPlus, label: '基于此标签新建分支…', disabled, action: () => actions.createBranch(sha) },
          ...(onCompareWithCurrent ? [{ icon: GitCompareArrows, label: '与当前分支对比', title: `对比当前分支与标签 ${name} 的改动差异`, disabled: actions.busy || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
          { icon: Trash2, label: '删除标签', disabled, danger: true, action: async () => {
            if (await confirm('删除标签？', `删除本地标签 ${name}。`, '删除')) await run(() => api.tagOp({ ...head, op: 'delete', name }), { label: `正在删除标签 ${name}…` })
          } }
        ]
        return <button key={name} className="gw-tree-item" title={`${name} (${shortSha})`}
          onClick={event => open(event, tagMenu(), { describe: true })}
          onContextMenu={event => open(event, tagMenu(), { describe: true })}><span className="gw-clip">{name}</span><span className="meta">{shortSha}</span></button>
      })}
    </Group>
    <Group title="贮藏" desc="临时保存的改动快照 (Stashes)，单击预览差异，右键应用、弹出或删除" count={stashes.length} icon={Archive} iconClass="cat-stash" empty="暂无贮藏">
      {stashes.map(({ ref, message, index, sha }) => <button key={ref} className="gw-tree-item" title={`${ref} · ${message}`}
        onClick={() => void commands.stash('show-diff', ref, sha)} onContextMenu={event => open(event, [
          { icon: Eye, label: '查看贮藏差异', action: () => void commands.stash('show-diff', ref, sha) },
          { icon: ArchiveRestore, label: `应用贮藏 ${ref}`, title: '恢复改动到工作区并保留贮藏记录 (Apply)', disabled, action: () => void commands.stash('apply', ref, sha) },
          { icon: PackageOpen, label: `弹出贮藏 ${ref}`, title: '恢复改动到工作区并移出贮藏列表 (Pop)', disabled, action: () => void commands.stash('pop', ref, sha) }, { divider: true },
          { icon: Trash2, label: `删除贮藏 ${ref}`, title: '永久丢弃该条贮藏记录 (Drop)', disabled, danger: true, action: () => void commands.stash('drop', ref, sha) }
        ])}><span className="gw-clip">{message}</span><span className="meta">{`@{${index}}`}</span></button>)}
    </Group>
    {menu}
  </aside>
}

import { useEffect, useState, type ReactNode } from 'react'
import { Archive, ChevronRight, GitBranch, Globe, Layers, Tag, type LucideIcon } from 'lucide-react'
import { isArchivedIntegrationItem, type GitIntegrationWorktreeItem, type GitRefsData, type GitUiBridge, type GitWorkbenchStatus } from '../../../../shared/git-ui'
import { expectedRevision, showError, type GitActions } from './controls'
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
  onReview: (item: GitIntegrationWorktreeItem) => void
  onRequestDismiss?: (item: GitIntegrationWorktreeItem, defaultCleanup?: boolean) => void
  onCompareWithCurrent?: (targetRef: string) => void
  actions: GitActions
  commands: ReturnType<typeof useRepoCommands>
  refs: GitRefsData
  width: number
}

export function GitRepoSidebar({ status, items, active, onReview, onRequestDismiss, onCompareWithCurrent, actions, refs, commands, width }: Props) {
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
  const activeTasks = tasks.filter(item => !isArchivedIntegrationItem(item))
  const archivedTasks = tasks.filter(item => isArchivedIntegrationItem(item))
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
    const running = item.taskStatus === 'running' || item.taskStatus === 'queued'
      || !!status?.activeTasks.some(task => task.taskId === item.taskId)
    if (!branch || disabled || running || !!item.worktreePath || (!status?.detached && status?.branch === branch)) return
    if (!await confirm('删除集成分支？', item.aheadCount > 0
      ? `将强制删除分支 ${branch}（含 ${item.aheadCount} 个尚未合入 ${item.targetBranch} 的提交），操作无法撤销。`
      : `将删除分支 ${branch}。`, '删除分支')) return
    await run(() => api.branchOp({ ...head, op: 'delete', name: branch, force: item.aheadCount > 0 }), { label: `正在删除分支 ${branch}…` })
  }
  function integrationMenu(item: GitIntegrationWorktreeItem, running: boolean): GitMenuItem[] {
    const archived = isArchivedIntegrationItem(item)
    const canCleanup = Boolean(item.worktreePath) || (Boolean(item.branch) && item.branch.startsWith('agentdeck/task-'))
    const dismissDisabled = disabled || running || item.taskStatus === 'queued'
    const menuItems: GitMenuItem[] = [
      { label: '打开原任务', action: () => actions.onOpenTask(item.taskId) }
    ]
    if (item.branch) menuItems.push({ label: '复制分支名', action: () => void navigator.clipboard.writeText(item.branch).catch(showError) })
    if (typeof api.dismissIntegration === 'function' && onRequestDismiss) {
      const showDismiss = !archived || (item.mode !== 'dismissed' && item.archiveReason !== 'orphan')
      const showCleanup = archived && canCleanup
      if (showDismiss || showCleanup) menuItems.push({ divider: true })
      if (showDismiss) {
        menuItems.push({
          label: '标记已人工同步 / 弃用…',
          disabled: dismissDisabled,
          action: () => onRequestDismiss(item, false)
        })
      }
      if (showCleanup) {
        menuItems.push({
          label: '清理分支与工作树…',
          disabled: dismissDisabled,
          action: () => onRequestDismiss(item, true)
        })
      }
    }
    if (item.kind === 'integration' && item.branch && item.sourceSha) {
      menuItems.push({ divider: true }, {
        label: `删除分支 ${item.branch}`, danger: true,
        disabled: disabled || running || item.taskStatus === 'queued' || !!item.worktreePath || (!status?.detached && status?.branch === item.branch),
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
      { label: `将 ${name} 合并到当前分支`, title: '合并指定分支到当前分支 (Merge)', disabled: disabled || current, action: () => void integrate('merge', name, refKind) },
      { label: `将当前分支变基到 ${name}`, title: '将当前分支的本地提交重放到目标分支之后 (Rebase)', disabled: disabled || current, action: () => void integrate('rebase', name, refKind) }
    ]
  }
  const isAutoBranch = (name: string) => name.startsWith('agentdeck/')
  const regularBranches = localBranches.filter(branch => !isAutoBranch(branch.name))
  const autoBranches = localBranches.filter(branch => isAutoBranch(branch.name))
  const hasUrgentIntegrations = items.some(item => !isArchivedIntegrationItem(item)
    && (item.needsMerge || item.taskStatus === 'running' || !!(item.conflictFiles?.length || item.mode === 'fallback_conflict')))

  function renderArchivedPill(item: GitIntegrationWorktreeItem) {
    if (item.archiveReason === 'equivalent' || item.preflight === 'equivalent' || item.preflight === 'identical') {
      return <span className="gw-pill gw-pill-ok">已等价同步</span>
    }
    if (item.archiveReason === 'merged' || item.preflight === 'merged') {
      return <span className="gw-pill gw-pill-ok">已合入</span>
    }
    if (item.archiveReason === 'dismissed' || item.mode === 'dismissed') {
      return <span className="gw-pill gw-pill-muted">已弃用</span>
    }
    return <span className="gw-pill gw-pill-muted">历史残留</span>
  }

  function renderTaskItem(item: GitIntegrationWorktreeItem, archived: boolean) {
    const running = item.taskStatus === 'running' || !!status?.activeTasks.some(task => task.taskId === item.taskId)
    const conflict = !archived && (item.preflight === 'conflict' || !!item.conflictFiles?.length)
    return <button key={reviewKey(item)} className={`gw-tree-item gw-task-branch${archived ? ' is-archived' : ''}${active === item ? ' active' : ''}`} aria-pressed={active === item}
      onClick={() => onReview(item)} onContextMenu={event => open(event, integrationMenu(item, running))} title={`${item.taskTitle} · ${item.branch} → ${item.targetBranch} · ${item.aheadCount} 个独有提交`}>
      <span className="gw-clip">{item.issueIdentifier || item.issueId || item.taskId} {item.taskTitle}</span>
      {archived
        ? renderArchivedPill(item)
        : <>
          {conflict ? <span className="gw-pill gw-pill-err">冲突</span> : item.needsMerge && <span className="gw-pill gw-pill-warn">{item.preflight === 'identical' ? '历史待确认' : '待合入'}</span>}
          {running && <span className="gw-pill gw-pill-run">运行中</span>}
        </>}
      <span className="gw-task-route gw-clip">{item.branch || 'HEAD'} → {item.targetBranch || 'HEAD'}</span>
    </button>
  }

  function localBranchMenu(name: string, current: boolean, checkedOutWorktree?: string): GitMenuItem[] {
    const occupiedHint = checkedOutWorktree ? `正被其他工作树占用 (${checkedOutWorktree})，暂不可切换或删除` : undefined
    return [
      { label: `切换到 ${name}`, title: occupiedHint || '检出并切换到此本地分支 (Checkout)', disabled: disabled || current || !!checkedOutWorktree, action: () => void checkout(name) },
      { label: `基于 ${name} 新建分支…`, disabled, action: () => actions.createBranch(name) },
      ...(onCompareWithCurrent ? [{ label: '与当前分支对比', title: `对比当前分支与 ${name} 的改动差异`, disabled: actions.busy || current || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
      ...integrations(name, 'local', current), { divider: true },
      { label: '重命名分支…', disabled, action: () => commands.open('rename', name) },
      { label: `删除分支 ${name}`, title: occupiedHint, disabled: disabled || current || !!checkedOutWorktree, danger: true, action: () => void removeBranch(name) }
    ]
  }

  function renderLocalBranch({ name, ahead, behind, checkedOutWorktree }: GitRefsData['localBranches'][number]) {
    const current = !status?.detached && status?.branch === name
    const itemsMenu = () => localBranchMenu(name, current, checkedOutWorktree)
    return <button key={name} className={`gw-tree-item${current ? ' active' : ''}`} aria-current={current}
      title={checkedOutWorktree ? `${name}（正被其他工作树占用：${checkedOutWorktree}）` : `${name}（单击打开操作菜单，双击快速切换）`}
      onClick={event => open(event, itemsMenu())}
      onDoubleClick={() => !current && !disabled && !checkedOutWorktree && void checkout(name)}
      onContextMenu={event => open(event, itemsMenu())}>
      <span className="gw-clip">{current && '★ '}{checkedOutWorktree && '🔒 '}{name}</span>
      {!current && !checkedOutWorktree && <span className="gw-tree-switch-hint" aria-hidden="true">操作</span>}
      {(ahead > 0 || behind > 0) && <span className="meta">{ahead > 0 ? `↑${ahead}` : ''}{ahead > 0 && behind > 0 ? ' ' : ''}{behind > 0 ? `↓${behind}` : ''}</span>}
    </button>
  }

  return <aside className="gw-sidebar" style={{ width }} aria-label="仓库导航">
    <input className="gw-input gw-nav-filter" type="search" aria-label="筛选仓库导航" placeholder="筛选任务、分支、标签…" value={query}
      onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery('') } }} />
    {keyword && !(tasks.length || localBranches.length || remoteBranches.length || tags.length || stashes.length) &&
      <button className="gw-btn gw-btn-ghost" onClick={() => setQuery('')}>无匹配结果 · 清空筛选</button>}
    <Group title="AgentDeck 联动" desc="当前仓库关联的全部任务分支和工作树，包含只读项目" count={activeTasks.length} hasContent={tasks.length > 0} icon={Layers} iconClass="cat-agent" empty={keyword ? '无匹配任务' : '暂无关联任务'} defaultOpen={hasUrgentIntegrations || !!keyword}>
      {activeTasks.length > 0
        ? activeTasks.map(item => renderTaskItem(item, false))
        : archivedTasks.length > 0 && <div className="gw-tree-empty">{keyword ? '无活跃匹配任务' : '暂无活跃待合入任务分支'}</div>}
      {archivedTasks.length > 0 && (
        <details className="gw-sub-tree gw-archived-tree" open={Boolean(keyword) || undefined}>
          <summary className="gw-sub-tree-head" title="已等价同步、历史已合入、已弃用或历史残留任务分支，默认折叠以免干扰当前开发">
            <ChevronRight className="gw-tree-chev" size={11} aria-hidden="true" />
            <span>历史 / 已归档</span>
            <span className="cnt">{archivedTasks.length}</span>
          </summary>
          <div className="gw-tree-items">{archivedTasks.map(item => renderTaskItem(item, true))}</div>
        </details>
      )}
    </Group>
    <Group title="本地分支" desc="本机已有的分支，单击打开操作菜单，双击快速切换" count={localBranches.length} icon={GitBranch} iconClass="cat-local" empty="暂无本地分支" defaultOpen>
      {regularBranches.map(renderLocalBranch)}
      {autoBranches.length > 0 && (
        <details className="gw-sub-tree">
          <summary className="gw-sub-tree-head" title="由 AgentDeck 任务自动创建的隔离/集成分支，默认折叠以免干扰常用分支">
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
          { label: '检出为本地跟踪分支…', title: '在本地创建同名跟踪分支并切换过去', disabled, action: () => void checkout(name, shortName) },
          ...(onCompareWithCurrent ? [{ label: '与当前分支对比', title: `对比当前分支与 ${name} 的改动差异`, disabled: actions.busy || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
          ...integrations(name, 'remote'),
          { label: '复制分支名', action: () => void navigator.clipboard.writeText(name).catch(showError) }
        ]
        return <button key={name} className="gw-tree-item" title={`${name}（单击或右键检出/合并）`}
          onClick={event => open(event, remoteMenu())}
          onContextMenu={event => open(event, remoteMenu())}><span className="gw-clip">{name}</span></button>
      })}
    </Group>
    <Group title="标签" desc="版本发布里程碑标记 (Tags)，单击或右键可检出或基于标签建分支" count={tags.length} icon={Tag} iconClass="cat-tag" empty="暂无标签">
      {tags.map(({ name, sha, shortSha }) => {
        const tagMenu = (): GitMenuItem[] => [
          { label: '检出此标签', title: '检出标签对应提交并进入分离 HEAD 状态 (Checkout)', disabled, action: async () => {
            if (await confirm('检出标签？', `检出 ${name} 后将处于分离 HEAD 状态。`, '检出')) await run(() => api.commitOp({ ...head, op: 'checkout', commitSha: sha }), { label: `正在检出标签 ${name}…` })
          } },
          { label: '基于此标签新建分支…', disabled, action: () => actions.createBranch(sha) },
          ...(onCompareWithCurrent ? [{ label: '与当前分支对比', title: `对比当前分支与标签 ${name} 的改动差异`, disabled: actions.busy || !status?.headSha, action: () => onCompareWithCurrent(name) }] : []),
          { label: '删除标签', disabled, danger: true, action: async () => {
            if (await confirm('删除标签？', `删除本地标签 ${name}。`, '删除')) await run(() => api.tagOp({ ...head, op: 'delete', name }), { label: `正在删除标签 ${name}…` })
          } }
        ]
        return <button key={name} className="gw-tree-item" title={`${name} (${shortSha})`}
          onClick={event => open(event, tagMenu())}
          onContextMenu={event => open(event, tagMenu())}><span className="gw-clip">{name}</span><span className="meta">{shortSha}</span></button>
      })}
    </Group>
    <Group title="贮藏" desc="临时保存的改动快照 (Stashes)，单击预览差异，右键应用、弹出或删除" count={stashes.length} icon={Archive} iconClass="cat-stash" empty="暂无贮藏">
      {stashes.map(({ ref, message, index, sha }) => <button key={ref} className="gw-tree-item" title={`${ref} · ${message}`}
        onClick={() => void commands.stash('show-diff', ref, sha)} onContextMenu={event => open(event, [
          { label: '查看贮藏差异', action: () => void commands.stash('show-diff', ref, sha) },
          { label: `应用贮藏 ${ref}`, title: '恢复改动到工作区并保留贮藏记录 (Apply)', disabled, action: () => void commands.stash('apply', ref, sha) },
          { label: `弹出贮藏 ${ref}`, title: '恢复改动到工作区并移出贮藏列表 (Pop)', disabled, action: () => void commands.stash('pop', ref, sha) }, { divider: true },
          { label: `删除贮藏 ${ref}`, title: '永久丢弃该条贮藏记录 (Drop)', disabled, danger: true, action: () => void commands.stash('drop', ref, sha) }
        ])}><span className="gw-clip">{message}</span><span className="meta">{`@{${index}}`}</span></button>)}
    </Group>
    {menu}
  </aside>
}

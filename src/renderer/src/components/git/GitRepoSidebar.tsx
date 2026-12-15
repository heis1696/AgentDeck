import { useEffect, useState, type ReactNode } from 'react'
import { Archive, ChevronRight, GitBranch, Globe, Layers, Tag, type LucideIcon } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitRefsData, GitUiBridge, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { expectedRevision, showError, type GitActions } from './controls'
import { useGitMenu, type GitMenuItem } from './GitContextMenu'
import type { useRepoCommands } from './useRepoCommands'

export function reviewKey(item: GitIntegrationWorktreeItem) {
  return JSON.stringify([item.kind, item.taskId, item.branch, item.worktreePath])
}

export function useRepoRefs(api: GitUiBridge, status?: GitWorkbenchStatus) {
  const [refs, setRefs] = useState<GitRefsData>()
  useEffect(() => {
    if (!status || typeof api.refs !== 'function') { setRefs(undefined); return }
    let valid = true
    async function load(dir: string) {
      try {
        const result = await api.refs(dir)
        if (valid) setRefs(result.ok ? result.data : undefined)
      } catch { if (valid) setRefs(undefined) }
    }
    void load(status.repoDir)
    return () => { valid = false }
  }, [api, status])
  return {
    localBranches: refs?.localBranches ?? status?.branches ?? [], remoteBranches: refs?.remoteBranches ?? [],
    tags: refs?.tags ?? [], stashes: refs?.stashes ?? []
  }
}

function Group({ title, count, icon: Icon, iconClass, empty, children }: {
  title: string; count: number; icon: LucideIcon; iconClass: string; empty: string; children: ReactNode
}) {
  return <details open className="gw-tree-section">
    <summary className="gw-tree-head">
      <ChevronRight className="gw-tree-chev" size={12} aria-hidden="true" />
      <Icon className={`gw-tree-cat-icon ${iconClass}`} size={14} aria-hidden="true" />
      <span className="gw-tree-title">{title}</span><span className="cnt">{count}</span>
    </summary>
    <div className="gw-tree-items">{count ? children : <div className="gw-tree-empty">{empty}</div>}</div>
  </details>
}

interface Props {
  status?: GitWorkbenchStatus
  items: GitIntegrationWorktreeItem[]
  active?: GitIntegrationWorktreeItem
  onReview: (item: GitIntegrationWorktreeItem) => void
  actions: GitActions
  commands: ReturnType<typeof useRepoCommands>
  refs: GitRefsData
  width: number
}

export function GitRepoSidebar({ status, items, active, onReview, actions, refs, commands, width }: Props) {
  const { open, menu } = useGitMenu()
  const { api, run, confirm } = actions
  const disabled = actions.busy || status?.ownership !== 'writable-main'
  const head = { dir: status?.dir || '', ...expectedRevision(status) }
  const { localBranches, remoteBranches, tags, stashes } = refs
  async function checkout(name: string, createLocal?: string) {
    if (disabled || !await confirm('切换分支？', createLocal ? `基于 ${name} 创建并切换到本地跟踪分支 ${createLocal}。` : `切换到 ${name}。`, '切换')) return
    await run(() => api.branchOp({ ...head, op: 'checkout', name, createLocal }))
  }
  async function integrate(op: 'merge' | 'rebase', name: string, refKind: 'local' | 'remote') {
    const label = op === 'merge' ? '合并' : '变基'
    if (!await confirm(`${label}分支？`, op === 'merge' ? `将 ${name} 合并到 ${status?.branch}。` : `将 ${status?.branch} 变基到 ${name}，将重写提交历史。`, label)) return
    await run(() => api.branchOp({ ...head, op, name, refKind }))
  }
  async function removeIntegrationBranch(item: GitIntegrationWorktreeItem) {
    const branch = item.branch
    const running = item.taskStatus === 'running' || item.taskStatus === 'queued'
      || !!status?.activeTasks.some(task => task.taskId === item.taskId)
    if (!branch || disabled || running || !!item.worktreePath || (!status?.detached && status?.branch === branch)) return
    if (!await confirm('删除集成分支？', item.aheadCount > 0
      ? `将强制删除分支 ${branch}（含 ${item.aheadCount} 个尚未合入 ${item.targetBranch} 的提交），操作无法撤销。`
      : `将删除分支 ${branch}。`, '删除分支')) return
    await run(() => api.branchOp({ ...head, op: 'delete', name: branch, force: item.aheadCount > 0 }))
  }
  function integrationMenu(item: GitIntegrationWorktreeItem, running: boolean): GitMenuItem[] {
    const items: GitMenuItem[] = [
      { label: '打开原任务', action: () => actions.onOpenTask(item.taskId) }
    ]
    if (item.branch) items.push({ label: '复制分支名', action: () => void navigator.clipboard.writeText(item.branch).catch(showError) })
    if (item.kind === 'integration' && item.branch && item.sourceSha) {
      items.push({ divider: true }, {
        label: `删除分支 ${item.branch}`, danger: true,
        disabled: disabled || running || item.taskStatus === 'queued' || !!item.worktreePath || (!status?.detached && status?.branch === item.branch),
        action: () => void removeIntegrationBranch(item)
      })
    }
    return items
  }
  async function removeBranch(name: string) {
    if (!await confirm('删除本地分支？', `删除 ${name}。`, '删除')) return
    let unmerged = false
    await run(() => api.branchOp({ ...head, op: 'delete', name }), {
      onFailure: result => { unmerged = /未.*合并|未.*合入|not (?:yet |fully )?merged|branch -D/i.test(result.error) }
    })
    if (unmerged && await confirm('强制删除未合并分支？', `强制删除 ${name} (-D) 可能丢失尚未合并的提交。`, '强制删除')) {
      await run(() => api.branchOp({ ...head, op: 'delete', name, force: true }))
    }
  }
  function integrations(name: string, refKind: 'local' | 'remote', current = false): GitMenuItem[] {
    return [
      { label: `将 ${name} 合并到当前分支 (Merge)`, disabled: disabled || current, action: () => void integrate('merge', name, refKind) },
      { label: `将当前分支变基到 ${name} (Rebase)`, disabled: disabled || current, action: () => void integrate('rebase', name, refKind) }
    ]
  }
  return <aside className="gw-sidebar" style={{ width }} aria-label="仓库导航">
    <Group title="AgentDeck 联动" count={items.length} icon={Layers} iconClass="cat-agent" empty="暂无关联任务">
      {items.map(item => {
        const running = item.taskStatus === 'running' || !!status?.activeTasks.some(task => task.taskId === item.taskId)
        return <button key={reviewKey(item)} className={`gw-tree-item${active === item ? ' active' : ''}`} aria-pressed={active === item}
          onClick={() => onReview(item)} onContextMenu={event => open(event, integrationMenu(item, running))} title={`${item.taskTitle} · ${item.branch}`}>
          <span className="gw-clip">{item.issueIdentifier || item.issueId || item.taskId} {item.taskTitle}</span>
          {item.needsMerge && <span className="gw-pill gw-pill-warn">待合入</span>}
          {!!(item.conflictFiles?.length || item.mode === 'fallback_conflict') && <span className="gw-pill gw-pill-err">冲突</span>}
          {running && <span className="gw-pill gw-pill-run">运行中</span>}
        </button>
      })}
    </Group>
    <Group title="本地分支" count={localBranches.length} icon={GitBranch} iconClass="cat-local" empty="暂无本地分支">
      {localBranches.map(({ name, ahead, behind }) => {
        const current = !status?.detached && status?.branch === name
        return <button key={name} className={`gw-tree-item${current ? ' active' : ''}`} aria-current={current} title={name}
          onDoubleClick={() => !current && void checkout(name)} onContextMenu={event => open(event, [
            { label: `切换到 ${name} (Checkout)`, disabled: disabled || current, action: () => void checkout(name) },
            { label: `基于 ${name} 新建分支…`, disabled, action: () => actions.createBranch(name) },
            ...integrations(name, 'local', current), { divider: true },
            { label: '重命名分支…', disabled, action: () => commands.open('rename', name) },
            { label: `删除分支 ${name}`, disabled: disabled || current, danger: true, action: () => void removeBranch(name) }
          ])}><span className="gw-clip">{current && '★ '}{name}</span><span className="meta">↑{ahead} ↓{behind}</span></button>
      })}
    </Group>
    <Group title="远端分支" count={remoteBranches.length} icon={Globe} iconClass="cat-remote" empty="暂无远端分支">
      {remoteBranches.map(({ name, shortName }) => <button key={name} className="gw-tree-item" title={name} onContextMenu={event => open(event, [
        { label: '检出本地跟踪分支…', disabled, action: () => void checkout(name, shortName) }, ...integrations(name, 'remote'),
        { label: '复制分支名', action: () => void navigator.clipboard.writeText(name).catch(showError) }
      ])}><span className="gw-clip">{name}</span></button>)}
    </Group>
    <Group title="Tags" count={tags.length} icon={Tag} iconClass="cat-tag" empty="暂无标签">
      {tags.map(({ name, sha, shortSha }) => <button key={name} className="gw-tree-item" title={name} onContextMenu={event => open(event, [
        { label: '检出标签 (Checkout)', disabled, action: async () => {
          if (await confirm('检出标签？', `检出 ${name} 后将处于分离 HEAD 状态。`, '检出')) await run(() => api.commitOp({ ...head, op: 'checkout', commitSha: sha }))
        } },
        { label: '基于此标签新建分支…', disabled, action: () => actions.createBranch(sha) },
        { label: '删除标签', disabled, danger: true, action: async () => {
          if (await confirm('删除标签？', `删除本地标签 ${name}。`, '删除')) await run(() => api.tagOp({ ...head, op: 'delete', name }))
        } }
      ])}><span className="gw-clip">{name}</span><span className="meta">{shortSha}</span></button>)}
    </Group>
    <Group title="Stashes" count={stashes.length} icon={Archive} iconClass="cat-stash" empty="暂无贮藏">
      {stashes.map(({ ref, message, index, sha }) => <button key={ref} className="gw-tree-item" title={`${ref} · ${message}`}
        onClick={() => void commands.stash('show-diff', ref, sha)} onContextMenu={event => open(event, [
          { label: '查看差异', action: () => void commands.stash('show-diff', ref, sha) },
          { label: `应用贮藏 ${ref} (Apply)`, disabled, action: () => void commands.stash('apply', ref, sha) },
          { label: `弹出贮藏 ${ref} (Pop)`, disabled, action: () => void commands.stash('pop', ref, sha) }, { divider: true },
          { label: `删除贮藏 ${ref} (Drop)`, disabled, danger: true, action: () => void commands.stash('drop', ref, sha) }
        ])}><span className="gw-clip">{message}</span><span className="meta">{`@{${index}}`}</span></button>)}
    </Group>
    {menu}
  </aside>
}

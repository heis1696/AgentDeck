import { useState } from 'react'
import { GitMerge, LockKeyhole, Trash2 } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, expectedRevision, type GitActions, type GitFailure } from './controls'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  item?: GitIntegrationWorktreeItem
  mainDirty: boolean
  file?: string
  onSelect: (file: string) => void
  onWorkingTree: (file?: string) => void
}

export function IntegrationReviewPane({ status, actions, item, mainDirty, file, onSelect, onWorkingTree }: Props) {
  const [failure, setFailure] = useState<GitFailure>()
  const { api, run, choice } = actions
  if (!item) return <div className="gw-empty">请选择左侧集成分支或托管 Worktree</div>
  const { branch, sourceSha, targetSha, targetBranch, taskId, needsMerge, aheadCount } = item
  const dirty = mainDirty || failure?.code === 'dirty-worktree'
  const conflicts = failure?.conflictFiles ?? item.conflictFiles ?? []
  const disabled = actions.busy || status.ownership !== 'writable-main' || !needsMerge || dirty || !sourceSha || !targetSha || !!status.conflictKind
  const running = item.taskStatus === 'running' || item.taskStatus === 'queued' || status.activeTasks.some(task => task.taskId === item.taskId)
  const isCurrentBranch = !status.detached && status.branch === branch
  const deleteDisabled = actions.busy || status.ownership !== 'writable-main' || running || !!item.worktreePath || isCurrentBranch
  const deleteReason = running ? '任务运行中，暂不可删除分支'
    : item.worktreePath ? '该分支正被托管工作树检出，请先合入或在设置中清理工作树'
      : isCurrentBranch ? '不能删除当前检出分支'
        : status.ownership !== 'writable-main' ? '当前目录为只读状态' : undefined

  async function removeBranch() {
    if (deleteDisabled) return
    if (!await actions.confirm('删除集成分支？', aheadCount > 0
      ? `将强制删除分支 ${branch}（含 ${aheadCount} 个尚未合入 ${targetBranch} 的提交），操作无法撤销。`
      : `将删除分支 ${branch}。`, '删除分支')) return
    const data = await run(() => api.branchOp({ dir: status.dir, op: 'delete', name: branch, force: aheadCount > 0,
      ...expectedRevision(status) }), { label: `正在删除分支 ${branch}…`, onFailure: setFailure })
    if (!data) return
    ui.toast.success(`已删除分支 ${branch}`)
  }

  async function merge(keep: boolean) {
    if (disabled) return
    if (status.activeTasks.length && !await actions.confirm('合入集成分支？', `将 ${branch} 合入 ${targetBranch}。`, '合入')) return
    const data = await run(() => api.mergeIntegration({ taskId, expectedSourceSha: sourceSha, expectedTargetSha: targetSha,
      expectedSourceBranch: branch, expectedTargetBranch: targetBranch,
      ...(keep && choice.agentId ? { conflictAgentId: choice.agentId } : {}),
      strategy: keep ? 'keep-conflict-for-agent' : 'abort-on-conflict' }), { label: `正在将 ${branch} 合入 ${targetBranch}…`, onFailure: setFailure })
    if (!data) return
    if (data.dispatchedTaskId) {
      ui.toast.success(`已派发：${data.dispatchedTaskTitle || data.dispatchedTaskId}`)
      actions.onOpenTask(data.dispatchedTaskId)
    } else if (data.keptConflictForAgent) {
      onWorkingTree(data.conflictFiles?.[0])
      ui.toast.error(data.dispatchError || '冲突现场已保留，请在工作区冲突横幅中重试派发')
    } else {
      ui.toast.success(data.message)
      onWorkingTree()
    }
  }

  return <section className="gw-review gw-scroll">
    <div className="gw-row gw-wrap">
      <strong>{item.issueIdentifier || item.issueId || taskId} · {item.taskTitle}</strong><span>{item.taskStatus}</span>
      <span className="gw-badge"><LockKeyhole size={12} /> 只读托管</span>
      <button className="gw-end" onClick={() => actions.onOpenTask(taskId)}>打开原任务</button>
      {item.worktreePath && <button onClick={() => ui.openGit({ dir: item.worktreePath!, mode: 'working-tree', focusFile: file })}>查看工作树实时改动</button>}
      {item.kind === 'integration' && !!branch && !!sourceSha && <button disabled={deleteDisabled} title={deleteReason} onClick={() => void removeBranch()}><Trash2 size={14} />删除分支</button>}
      {needsMerge && <button className="gw-primary" disabled={disabled} onClick={() => void merge(false)}><GitMerge size={14} />合入当前分支</button>}
    </div>
    <div className="gw-sha" title={`${sourceSha} → ${targetSha}`}>{branch} ({sourceSha.slice(0, 12) || '缺失'}) → {targetBranch} ({targetSha.slice(0, 12) || '缺失'}) · ↑{item.aheadCount}</div>
    {item.note && <div className="gw-note">{item.note}</div>}
    {dirty && <div className="gw-notice">主工作区有未提交改动或操作尚未完成。<button onClick={() => onWorkingTree()}>去工作区提交清理</button></div>}
    {(failure?.code === 'conflict' || !!conflicts.length) && <div className="gw-notice">
      <strong>合入冲突</strong>{conflicts.join('、')}
      <AgentSelect choice={choice} disabled={disabled} />
      <button disabled={disabled} onClick={() => void merge(true)}>保留冲突并派 Agent 智能解决</button>
    </div>}
    <div className="gw-row gw-heading"><strong>改动文件</strong><span className="gw-count">{item.changedFiles.length}</span></div>
    {item.changedFiles.map(change => {
      const isSelected = file === change.path
      return <div className="gw-row gw-file" data-selected={isSelected} key={change.path}>
        <button className="gw-path" aria-pressed={isSelected} title={change.path} onClick={() => onSelect(change.path)}><b data-code={change.status}>{change.status}</b><span className="gw-clip">{change.path}</span></button>
      </div>
    })}
  </section>
}

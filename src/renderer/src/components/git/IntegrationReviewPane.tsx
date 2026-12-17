import { useState } from 'react'
import { ArrowRight, GitCompareArrows, GitMerge, Trash2 } from 'lucide-react'
import type { GitIntegrationWorktreeItem, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, expectedRevision, type GitActions, type GitFailure } from './controls'
import { reviewKey } from './GitRepoSidebar'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  item?: GitIntegrationWorktreeItem
  items: GitIntegrationWorktreeItem[]
  checking: boolean
  failed: boolean
  onReview: (item: GitIntegrationWorktreeItem) => void
  onCompare: (item: GitIntegrationWorktreeItem) => void
  mainDirty: boolean
  file?: string
  onSelect: (file: string) => void
  onWorkingTree: (file?: string) => void
}

export function IntegrationReviewPane({ status, actions, item, items, checking, failed, onReview, onCompare, mainDirty, file, onSelect, onWorkingTree }: Props) {
  const [failure, setFailure] = useState<GitFailure>()
  const { api, run, choice } = actions
  const picker = items.length > 1 || (!item && items.length > 0) ? <select className="gw-select gw-review-picker" aria-label="选择审查任务"
    value={item ? reviewKey(item) : ''} onChange={event => {
      const next = items.find(entry => reviewKey(entry) === event.target.value)
      if (next) onReview(next)
    }}>
    {!item && <option disabled value="">选择任务分支</option>}
    {items.map(entry => <option key={reviewKey(entry)} value={reviewKey(entry)}>
      {entry.needsMerge ? '待合入 · ' : ''}{entry.issueIdentifier || entry.taskId} · {entry.taskTitle} · {entry.branch}
    </option>)}
  </select> : null
  if (!item) return <div className="gw-empty gw-review-empty" role="status">
    {checking ? '正在核对任务分支与提交历史…' : failed ? '暂时无法判断合入状态' : items.length ? '该审查项已变化，请重新选择任务分支。' : '当前没有待审查的任务分支或托管工作树。'}
    {picker}
  </div>
  const { branch, sourceSha, targetSha, targetBranch, taskId, needsMerge, aheadCount } = item
  const dirty = mainDirty || failure?.code === 'dirty-worktree'
  const conflicts = failure?.conflictFiles ?? item.preflightConflicts ?? []
  const predicted = item.preflight === 'conflict' || failure?.code === 'conflict'
  const identical = item.preflight === 'identical'
  const merged = item.preflight === 'merged'
  const state = predicted ? '存在冲突' : identical ? '内容相同 · 历史待确认' : merged ? '历史已合入'
    : item.preflight === 'clean' ? '预检无冲突' : item.kind === 'worktree' ? '托管工作树' : '无法判断冲突'
  const running = item.taskStatus === 'running' || item.taskStatus === 'queued' || status.activeTasks.some(task => task.taskId === item.taskId)
  const isCurrentBranch = !status.detached && status.branch === branch
  const reason = checking ? '正在重新核对分支状态' : actions.busy ? '请等待当前操作完成'
    : status.ownership === 'locked-by-task' ? '任务占用仓库，写入已锁定'
    : status.ownership !== 'writable-main' ? '此目录只读，请在主仓库审查合入'
    : running ? '任务尚未结束，请等待任务完成'
    : !sourceSha || !targetSha || !targetBranch ? '缺少可核对的源提交或目标分支'
    : status.detached || status.branch !== targetBranch || status.headSha !== targetSha ? '目标已变化，请先刷新'
    : status.conflictKind || status.conflictFiles.length ? '请先完成或中止工作区中进行的 Git 操作'
    : dirty ? '主工作区有未提交改动，请先提交或贮藏'
    : merged ? '目标已包含此分支的提交' : !needsMerge ? '没有可执行合入的任务记录' : ''
  const disabled = !!reason
  const deleteDisabled = checking || actions.busy || status.ownership !== 'writable-main' || running || !!item.worktreePath || isCurrentBranch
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
    const strategy = keep ? '若发生冲突，将在主工作区保留冲突现场并派发给 Agent。' : '若发生冲突，将中止合入。'
    const evidence = identical ? '预检显示内容相同，但目标尚未包含源提交。继续将执行常规 Git 合入，记录提交历史。' : ''
    if (!await actions.confirm(keep ? '合入并派发冲突处理？' : '合入任务分支？',
      [`${branch} (${sourceSha.slice(0, 8)}) → ${targetBranch} (${targetSha.slice(0, 8)})`, `${aheadCount} 个源分支独有提交。${evidence}`, strategy].join('\n'), keep ? '合入并派发' : '确认合入')) return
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
      {picker || <strong>{item.issueIdentifier || item.issueId || taskId} · {item.taskTitle}</strong>}
      <span className={`gw-pill ${predicted ? 'gw-pill-err' : merged || item.preflight === 'clean' ? 'gw-pill-ok' : 'gw-pill-warn'}`}>{state}</span>
      <button className="gw-btn gw-btn-ghost gw-end" onClick={() => actions.onOpenTask(taskId)}>打开原任务</button>
      {needsMerge && <button className="gw-btn gw-btn-primary" title={reason || '确认后执行常规合入，冲突时中止'} disabled={disabled} onClick={() => void merge(false)}><GitMerge size={14} />合入当前分支</button>}
    </div>
    <div className="gw-row gw-wrap gw-review-route">
      <code title={sourceSha}>{branch || '分离 HEAD'} <small>{sourceSha.slice(0, 8) || '缺失'}</small></code>
      <ArrowRight size={14} aria-label="合入目标" />
      <code title={targetSha}>{targetBranch || '分离 HEAD'} <small>{targetSha.slice(0, 8) || '缺失'}</small></code>
      <span>{aheadCount} 个独有提交</span>
      {sourceSha && targetSha && <button className="gw-btn gw-btn-sm" onClick={() => onCompare(item)}><GitCompareArrows size={14} />比较两端快照</button>}
    </div>
    <div className="gw-review-explain">
      {needsMerge && <div>待合入表示 {targetBranch} 的历史尚未包含这些提交。{identical ? '预检未发现需要新增的内容，请核对历史后决定是否合入。' : '代码可能已另行同步，可比较两端快照核对。'}</div>}
      {item.preflightReason && <div>{item.preflightReason}</div>}
      {item.note && <div>{item.note}</div>}
      {item.worktreeDirty && <div>托管工作树还有未提交修改，合入只包含已提交的内容。</div>}
      {!!item.conflictFiles?.length && <div>托管工作树冲突 · {item.conflictFiles.join('、')}</div>}
      {reason && <div role="status">{reason} {dirty && <button className="gw-btn gw-btn-sm" onClick={() => onWorkingTree()}>查看工作区</button>}</div>}
    </div>
    {predicted && needsMerge && <div className="gw-notice">
      <strong>合入冲突</strong>{conflicts.join('、') || '请先核对分支差异'}
      <AgentSelect choice={choice} disabled={disabled} />
      <button disabled={disabled} onClick={() => void merge(true)}>保留冲突并派 Agent 智能解决</button>
    </div>}
    <div className="gw-row gw-wrap gw-heading"><strong>改动文件</strong><span className="gw-count">{item.changedFiles.length}</span>
      {item.mergeBaseSha && <span className="gw-faint">相对共同祖先 {item.mergeBaseSha.slice(0, 8)}</span>}
      {item.worktreePath && <button className="gw-btn gw-btn-sm gw-end" onClick={() => ui.openGit({ dir: item.worktreePath!, mode: 'working-tree', focusFile: file })}>查看工作树实时改动</button>}
      {item.kind === 'integration' && !!branch && !!sourceSha && <button className="gw-btn gw-btn-ghost gw-btn-sm gw-btn-danger gw-end" disabled={deleteDisabled} title={deleteReason} onClick={() => void removeBranch()}><Trash2 size={13} />删除分支</button>}
    </div>
    {!item.changedFiles.length && <div className="gw-note">没有列出文件改动。提交历史请以预检结果为准。</div>}
    {item.changedFiles.map(change => {
      const isSelected = file === change.path
      return <div className="gw-row gw-file" data-selected={isSelected} key={change.path}>
        <button className="gw-path" aria-pressed={isSelected} title={change.path} onClick={() => onSelect(change.path)}><b data-code={change.status}>{change.status}</b><span className="gw-clip">{change.path}</span></button>
      </div>
    })}
  </section>
}

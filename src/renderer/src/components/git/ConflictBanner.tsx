import type { GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, type GitActions } from './controls'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  onPreview: (file: string) => void
  autoResolveConflict?: boolean
  onToggleAutoResolve?: (enabled: boolean) => void
}

const CONFLICT_LABELS = { merge: '合并', rebase: '变基', 'cherry-pick': '拣选', revert: '撤销' } as const

export function ConflictBanner({ status, actions, onPreview, autoResolveConflict = false, onToggleAutoResolve }: Props) {
  const { conflictKind: kind, conflictFiles: files, dir } = status
  const { api, choice, run, dispatch } = actions
  if (!kind && !files.length) return null
  const disabled = actions.busy || status.ownership !== 'writable-main'
  const kindLabel = kind ? CONFLICT_LABELS[kind] : '索引'

  async function finish(abort: boolean) {
    if (!kind) return
    if (abort && !await ui.confirm({ title: `中止${kindLabel}并恢复？`, danger: true, confirmText: '中止恢复',
      body: '本次冲突处理过程中尚未提交的修改可能丢失。' })) return
    const result = await run(() => abort ? api.conflictAbort({ dir, kind }) : api.conflictContinue({ dir, kind }), {
      label: abort ? `正在中止${kindLabel}并恢复…` : `正在继续完成${kindLabel}…`
    })
    if (result) ui.toast.info(result.message)
  }

  const adopt = (file: string, side: 'ours' | 'theirs') => run(() => api.conflictResolveSide({ dir, file, side, markResolved: true }), {
    label: `正在采用${side === 'ours' ? '己方' : '对方'}冲突版本…`
  })
  return <section className="gw-conflict" aria-label="冲突处理">
    <div className="gw-row gw-wrap">
      <strong>{kindLabel}{kind ? ` (${kind})` : ''} · {files.length ? `${files.length} 个冲突文件` : '已全部解决，可继续'}</strong>
      <AgentSelect choice={choice} disabled={disabled} />
      <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={disabled || !files.length} title="派发 Agent 结合上下文智能合并所有冲突文件" onClick={() => void dispatch({ action: 'resolve-conflict', files, conflictKind: kind })}>✨ 派 Agent 智能解冲突</button>
      {onToggleAutoResolve && <label className="gw-auto-resolve-opt" title="开启后，拉取或推送合并遇到冲突时将自动派发 Agent 解决">
        <input type="checkbox" checked={autoResolveConflict} onChange={event => onToggleAutoResolve(event.target.checked)} />
        <span>遇冲突自动派 Agent</span>
      </label>}
      <button className="gw-btn gw-btn-sm gw-btn-primary" disabled={disabled || !kind || !!files.length} title="所有冲突文件标记已解决后，继续完成当前流程" onClick={() => void finish(false)}>完成并继续</button>
      <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={disabled || !kind} title="放弃本次操作并恢复到冲突前的状态" onClick={() => void finish(true)}>中止并恢复</button>
    </div>
    {kind === 'rebase' && <div className="gw-dim">变基中「己方」指变基目标分支，「对方」指正在重放的提交。</div>}
    {!!files.length && <div className="gw-conflict-list">
      {files.map(file => <div key={file} className="gw-row gw-file">
        <button className="gw-path" title={file} onClick={() => onPreview(file)}><b data-code="U">U</b><span className="gw-clip">{file}</span></button>
        <button className="gw-btn gw-btn-sm" disabled={disabled} title="保留当前分支的内容并标记已解决" onClick={() => void adopt(file, 'ours')}>采用己方</button>
        <button className="gw-btn gw-btn-sm" disabled={disabled} title="采用传入分支的内容并标记已解决" onClick={() => void adopt(file, 'theirs')}>采用对方</button>
      </div>)}
    </div>}
  </section>
}

import type { GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, expectedRevision, type GitActions } from './controls'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  onPreview: (file?: string) => void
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
  const merging = !!status.pendingMerge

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
  const markResolved = (file: string) => run(() => api.stage({ dir, files: [file], ...expectedRevision(status) }), {
    label: `正在将 ${file} 标记为已解决…`
  })
  const headline = files.length
    ? `正在${kindLabel}${kind ? ` (${kind})` : ''}，遇到 ${files.length} 个文件冲突`
    : merging ? '合并待提交' : `${kindLabel}${kind ? ` (${kind})` : ''}冲突已全部解决，可继续`
  const stepGuide = merging
    ? files.length ? '可以选择一方的版本，或在编辑器中修改后点「标记已解决」。全部解决后，在工作区检查并提交合并。' : '请在工作区核对暂存内容和提交说明，点击「提交合并」完成合并。'
    : files.length
    ? `第 1 步：点「✨ 派 Agent 智能解冲突」，或在下方选「采用己方 / 采用对方」（若已手动改好，点「✓ 标记已解决」）；第 2 步：全部解决后点「完成并继续」（随时可点「中止并恢复」安全退回）。`
    : `所有冲突文件均已处理完毕，点击「完成并继续」即可结束本次${kindLabel}。`
  return <section className="gw-conflict" aria-label="冲突处理">
    <div className="gw-row gw-wrap">
      <strong>{headline}</strong>
      {!!files.length && <>
      <AgentSelect choice={choice} disabled={disabled} />
      <button className="gw-btn gw-btn-sm gw-btn-ai" disabled={disabled || !files.length} title="派发 Agent 结合上下文智能合并所有冲突文件" onClick={() => void dispatch({ action: 'resolve-conflict', files, conflictKind: kind })}>✨ 派 Agent 智能解冲突</button>
      {onToggleAutoResolve && <label className="gw-auto-resolve-opt" title="开启后，拉取或推送合并遇到冲突时将自动派发 Agent 解决">
        <input type="checkbox" checked={autoResolveConflict} onChange={event => onToggleAutoResolve(event.target.checked)} />
        <span>遇冲突自动派 Agent</span>
      </label>}
      </>}
      {merging ? <button className="gw-btn gw-btn-sm" onClick={() => onPreview()}>查看合并结果</button>
        : <button className="gw-btn gw-btn-sm gw-btn-primary" disabled={disabled || !kind || !!files.length} title="所有冲突文件标记已解决后，继续完成当前流程" onClick={() => void finish(false)}>完成并继续</button>}
      <button className="gw-btn gw-btn-sm gw-btn-danger" disabled={disabled || !kind} title="放弃本次操作并恢复到冲突前的状态" onClick={() => void finish(true)}>中止并恢复</button>
    </div>
    <div className="gw-conflict-steps">{stepGuide}</div>
    {kind === 'rebase' && <div className="gw-dim">提示：变基中「采用己方（本地）」指目标分支内容，「采用对方」指正在重放的提交内容。</div>}
    {!!files.length && <div className="gw-conflict-list">
      {files.map(file => <div key={file} className="gw-row gw-file">
        <button className="gw-path" title={file} onClick={() => onPreview(file)}><b data-code="U">U</b><span className="gw-clip">{file}</span></button>
        <button className="gw-btn gw-btn-sm" disabled={disabled} title="保留当前分支的内容并标记已解决" onClick={() => void adopt(file, 'ours')}>采用己方（本地）</button>
        <button className="gw-btn gw-btn-sm" disabled={disabled} title="采用传入分支的内容并标记已解决" onClick={() => void adopt(file, 'theirs')}>采用对方</button>
        <button className="gw-btn gw-btn-sm" disabled={disabled} title="如果你已在编辑器中手动解决此文件冲突，点此直接加入暂存区并标记已解决" onClick={() => void markResolved(file)}>✓ 标记已解决</button>
      </div>)}
    </div>}
  </section>
}

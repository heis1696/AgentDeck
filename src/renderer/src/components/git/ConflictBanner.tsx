import type { GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { AgentSelect, type GitActions } from './controls'

interface Props {
  status: GitWorkbenchStatus
  actions: GitActions
  onPreview: (file: string) => void
}

export function ConflictBanner({ status, actions, onPreview }: Props) {
  const { conflictKind: kind, conflictFiles: files, dir } = status
  const { api, choice, run, dispatch } = actions
  if (!kind && !files.length) return null
  const disabled = actions.busy || status.ownership !== 'writable-main'

  async function finish(abort: boolean) {
    if (!kind) return
    if (abort && !await ui.confirm({ title: `中止 ${kind} 并恢复？`, danger: true, confirmText: '中止恢复',
      body: '本次冲突处理过程中尚未提交的修改可能丢失。' })) return
    const result = await run(() => abort ? api.conflictAbort({ dir, kind }) : api.conflictContinue({ dir, kind }))
    if (result) ui.toast.info(result.message)
  }

  const adopt = (file: string, side: 'ours' | 'theirs') => run(() => api.conflictResolveSide({ dir, file, side, markResolved: true }))
  return <section className="gw-conflict gw-scroll" aria-label="冲突处理">
    <div className="gw-row gw-wrap">
      <strong>{kind || '索引'} · {files.length ? `${files.length} 个冲突` : '可继续'}</strong>
      <AgentSelect choice={choice} disabled={disabled} />
      <button className="gw-primary" disabled={disabled || !files.length} onClick={() => void dispatch({ action: 'resolve-conflict', files, conflictKind: kind })}>✨ 派 Agent 智能解冲突</button>
      <button disabled={disabled || !kind || !!files.length} onClick={() => void finish(false)}>完成继续（Continue）</button>
      <button className="gw-danger" disabled={disabled || !kind} onClick={() => void finish(true)}>中止恢复（Abort）</button>
    </div>
    {kind === 'rebase' && <div>Rebase 中 Ours 是变基目标，Theirs 是正在重放的提交。</div>}
    {files.map(file => <div key={file} className="gw-row gw-file">
      <button className="gw-path" title={file} onClick={() => onPreview(file)}><b data-code="U">U</b><span className="gw-clip">{file}</span></button>
      <button disabled={disabled} onClick={() => void adopt(file, 'ours')}>采用己方（Ours）</button>
      <button disabled={disabled} onClick={() => void adopt(file, 'theirs')}>采用对方（Theirs）</button>
    </div>)}
  </section>
}

import { useEffect, useId, useState, type FormEvent } from 'react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

export interface GitInputValue {
  name: string
  message: string
  includeUntracked: boolean
  resetMode: 'soft' | 'mixed' | 'hard'
  checkout: boolean
}

export interface GitInputDialogProps {
  kind: 'branch' | 'rename' | 'tag' | 'stash' | 'reset' | 'merge'
  sources?: string[]
  destination?: string
  initial?: string
  defaultIncludeUntracked?: boolean
  untrackedCount?: number
  onClose: () => void
  onSubmit: (value: GitInputValue) => void
}

const titles = { merge: '合并分支', branch: '新建分支', rename: '重命名分支', tag: '创建标签', stash: '保存贮藏', reset: '重置当前分支' } as const
const submitLabels = { merge: '确认合并', branch: '创建分支', rename: '重命名', tag: '创建标签', stash: '保存贮藏', reset: '重置' } as const

export function GitInputDialog({ kind, sources, destination, initial = '', defaultIncludeUntracked = false, untrackedCount = 0, onClose, onSubmit }: GitInputDialogProps) {
  const [name, setName] = useState(kind === 'stash' ? '' : initial)
  const [message, setMessage] = useState(kind === 'stash' ? initial : '')
  const [includeUntracked, setIncludeUntracked] = useState(kind === 'stash' && defaultIncludeUntracked)
  const [resetMode, setResetMode] = useState<GitInputValue['resetMode']>('mixed')
  const [checkout, setCheckout] = useState(false)
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-input', trap: true })
  const needsName = kind === 'branch' || kind === 'rename' || kind === 'tag'
  const valid = kind === 'merge' ? sources?.includes(name) : !needsName || name.trim().length > 0

  useEffect(() => {
    setName(kind === 'stash' ? '' : initial)
    setMessage(kind === 'stash' ? initial : '')
    setIncludeUntracked(kind === 'stash' && defaultIncludeUntracked)
    setResetMode('mixed')
    setCheckout(false)
  }, [kind, initial, defaultIncludeUntracked])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!valid) return
    onSubmit({ name: name.trim(), message: message.trim(), includeUntracked, resetMode, checkout })
  }

  return <div className="overlay" ref={layerRef} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dialog gw-input-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <h2 id={titleId}>{titles[kind]}</h2>
      <form onSubmit={submit}>
        {kind === 'merge' && <>
          <label className="field"><span>合并到当前分支 {destination}</span>
            <select className="gw-select" value={name} onChange={event => setName(event.target.value)} autoFocus required>
              <option value="">{sources?.length ? '请选择来源分支' : '没有可合并的分支'}</option>
              {sources?.map(source => <option key={source} value={source}>{source.replace('refs/heads/', '本地 · ').replace('refs/remotes/', '远端 · ')}</option>)}
            </select>
          </label>
          <label className="field"><span>合并方式</span>
            <select className="gw-select" value={message} onChange={event => setMessage(event.target.value)}>
              <option value="">仅快进，分叉时停止，不创建合并提交</option>
              <option value="ff">优先快进，分叉时创建合并提交</option>
              <option value="no-ff">即使可快进也创建合并提交</option>
            </select>
          </label>
          <p className="hint">将更新当前分支和工作区，保留来源历史。远端分支使用本地跟踪记录。不会自动推送。</p>
        </>}
        {needsName && <label className="field">
          <span>{kind === 'tag' ? '标签名称' : kind === 'rename' ? '新分支名称' : '分支名称'} *</span>
          <input className="gw-input" type="text" value={name} onChange={(event) => setName(event.target.value)} required autoFocus />
        </label>}
        {(kind === 'tag' || kind === 'stash') && <label className="field">
          <span>{kind === 'tag' ? '附注说明（可选）' : '贮藏说明（可选）'}</span>
          <input className="gw-input" type="text" value={message} onChange={(event) => setMessage(event.target.value)} autoFocus={kind === 'stash'} />
        </label>}
        {kind === 'branch' && <label className="row-field gw-input-dialog-option">
          <input type="checkbox" checked={checkout} onChange={(event) => setCheckout(event.target.checked)} /> 创建后切换到新分支
        </label>}
        {kind === 'stash' && <div className="gw-stash-untracked-wrap">
          <label className="row-field gw-input-dialog-option">
            <input type="checkbox" checked={includeUntracked} onChange={(event) => setIncludeUntracked(event.target.checked)} />
            <span>包含未跟踪文件（-u）</span>
            {untrackedCount > 0 && <span className="gw-stash-untracked-badge">当前有 {untrackedCount} 个未跟踪文件</span>}
          </label>
          {untrackedCount > 0 && !includeUntracked && <p className="hint gw-stash-untracked-hint">
            未勾选时，这 {untrackedCount} 个未跟踪新文件将留在工作区；若拉取报未跟踪文件将被覆盖，请勾选此项。
          </p>}
        </div>}
        {kind === 'reset' && <>
          {initial && <p className="hint">目标提交：{initial}</p>}
          <label className="field">
            <span>重置模式</span>
            <select className="gw-select" value={resetMode} onChange={(event) => setResetMode(event.target.value as GitInputValue['resetMode'])} autoFocus>
              <option value="soft">软重置 (Soft) — 保留暂存区和工作区改动</option>
              <option value="mixed">混合重置 (Mixed) — 保留工作区，清空暂存区</option>
              <option value="hard">硬重置 (Hard) — 丢弃已跟踪文件的全部改动</option>
            </select>
          </label>
          {resetMode === 'hard' && <p className="hint gw-input-dialog-warning" role="alert">硬重置会丢弃已跟踪文件的所有改动，执行前需要再次确认。</p>}
        </>}
        <div className="dialog-footer">
          <button className="btn gw-btn" type="button" onClick={onClose}>取消</button>
          <button className={`btn gw-btn ${kind === 'reset' && resetMode === 'hard' ? 'danger gw-btn-danger' : 'primary gw-btn-primary'}`} type="submit" disabled={!valid}>{submitLabels[kind]}</button>
        </div>
      </form>
    </div>
  </div>
}

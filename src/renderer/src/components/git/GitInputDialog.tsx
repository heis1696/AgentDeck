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
  kind: 'branch' | 'rename' | 'tag' | 'stash' | 'reset'
  initial?: string
  defaultIncludeUntracked?: boolean
  onClose: () => void
  onSubmit: (value: GitInputValue) => void
}

const titles = { branch: '新建分支', rename: '重命名分支', tag: '创建标签', stash: '保存贮藏', reset: '重置当前分支' } as const
const submitLabels = { branch: '创建分支', rename: '重命名', tag: '创建标签', stash: '保存贮藏', reset: '重置' } as const

export function GitInputDialog({ kind, initial = '', defaultIncludeUntracked = false, onClose, onSubmit }: GitInputDialogProps) {
  const [name, setName] = useState(kind === 'stash' ? '' : initial)
  const [message, setMessage] = useState(kind === 'stash' ? initial : '')
  const [includeUntracked, setIncludeUntracked] = useState(kind === 'stash' && defaultIncludeUntracked)
  const [resetMode, setResetMode] = useState<GitInputValue['resetMode']>('mixed')
  const [checkout, setCheckout] = useState(false)
  const titleId = useId()
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-input', trap: true })
  const needsName = kind === 'branch' || kind === 'rename' || kind === 'tag'
  const valid = !needsName || name.trim().length > 0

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
        {kind === 'stash' && <label className="row-field gw-input-dialog-option">
          <input type="checkbox" checked={includeUntracked} onChange={(event) => setIncludeUntracked(event.target.checked)} /> 包含未跟踪文件（-u）
        </label>}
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

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Archive, CircleCheck, CircleHelp, GitBranchPlus, GitMerge, PencilLine, RotateCcw, Tag, TriangleAlert } from 'lucide-react'
import type { GitMergePreviewData, GitUiBridge } from '../../../../shared/git-ui'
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
  dir?: string
  mergePreview?: GitUiBridge['mergePreview']
  initial?: string
  defaultIncludeUntracked?: boolean
  untrackedCount?: number
  onClose: () => void
  onSubmit: (value: GitInputValue) => void
}

const titles = { merge: '合并分支', branch: '新建分支', rename: '重命名分支', tag: '创建标签', stash: '保存贮藏', reset: '重置当前分支' } as const
const submitLabels = { merge: '确认合并', branch: '创建分支', rename: '重命名', tag: '创建标签', stash: '保存贮藏', reset: '重置' } as const

const icons = { merge: GitMerge, branch: GitBranchPlus, rename: PencilLine, tag: Tag, stash: Archive, reset: RotateCcw } as const

const mergeOptions = [
  { value: '', label: '仅快进', desc: '两边没有分叉时直接前移；分叉时停止，不创建合并提交' },
  { value: 'ff', label: '优先快进', desc: '能快进就快进，分叉时创建一个合并提交' },
  { value: 'no-ff', label: '总是创建合并提交', desc: '即使可以快进也留下合并记录，历史里能看出来源分支' }
]
const resetOptions = [
  { value: 'soft', label: '软重置（Soft）', desc: '只移动分支，暂存区和工作区的改动都保留' },
  { value: 'mixed', label: '混合重置（Mixed）', desc: '保留工作区改动，清空暂存区' },
  { value: 'hard', label: '硬重置（Hard）', desc: '丢弃已跟踪文件的全部改动，无法撤销', danger: true }
]

function OptionCards({ legend, name, value, options, onChange, autoFocus }: {
  legend: string
  name: string
  value: string
  options: { value: string; label: string; desc: string; danger?: boolean }[]
  onChange: (value: string) => void
  autoFocus?: boolean
}) {
  return <fieldset className="gw-option-cards">
    <legend>{legend}</legend>
    {options.map(option => <label key={option.value} className={`gw-option-card${option.danger ? ' is-danger' : ''}`}>
      <input type="radio" name={name} value={option.value} checked={value === option.value} autoFocus={autoFocus && value === option.value} onChange={() => onChange(option.value)} />
      <span><b>{option.label}</b><small>{option.desc}</small></span>
    </label>)}
  </fieldset>
}

type PreviewNotice = Pick<GitMergePreviewData, 'outcome' | 'conflictFiles' | 'reason'>

function MergePreviewNotice({ result }: { result?: PreviewNotice }) {
  const { outcome, conflictFiles, reason } = result ?? { outcome: 'unknown', conflictFiles: [], reason: undefined }
  const tone = outcome === 'clean' || outcome === 'conflict' ? outcome : 'unknown'
  const Icon = tone === 'clean' ? CircleCheck : tone === 'conflict' ? TriangleAlert : CircleHelp

  return <div className={`gw-merge-preview is-${tone}`} role="status" aria-busy={!result}>
    <Icon size={14} aria-hidden="true" />
    <div className="gw-merge-preview-content">
      {!result ? '正在预检…' : outcome === 'clean' ? '预检：可以干净合并'
        : outcome === 'merged' ? '来源已合入当前分支'
        : outcome === 'conflict' ? <>
          预检：合并会在 {conflictFiles.length} 个文件产生冲突
          <ul>{conflictFiles.slice(0, 5).map(file => <li key={file} title={file}>{file}</li>)}</ul>
          {conflictFiles.length > 5 && <div>还有 {conflictFiles.length - 5} 个</div>}
          <div>仍要合并的话，冲突可以手工解决，也可以在冲突区派 Agent 处理。</div>
        </> : `预检：${reason || '无法可靠模拟合并'}`}
    </div>
  </div>
}

export function GitInputDialog({ kind, sources, destination, dir, mergePreview, initial = '', defaultIncludeUntracked = false, untrackedCount = 0, onClose, onSubmit }: GitInputDialogProps) {
  const [name, setName] = useState(kind === 'stash' ? '' : initial)
  const [message, setMessage] = useState(kind === 'stash' ? initial : '')
  const [includeUntracked, setIncludeUntracked] = useState(kind === 'stash' && defaultIncludeUntracked)
  const [resetMode, setResetMode] = useState<GitInputValue['resetMode']>('mixed')
  const [checkout, setCheckout] = useState(false)
  const titleId = useId()
  const TitleIcon = icons[kind]
  const layerRef = useInteractionLayer<HTMLDivElement>({ open: true, onClose, kind: 'modal', name: 'git-input', trap: true })
  const needsName = kind === 'branch' || kind === 'rename' || kind === 'tag'
  const valid = kind === 'merge' ? sources?.includes(name) : !needsName || name.trim().length > 0
  const previewSource = kind === 'merge' && valid && dir && typeof mergePreview === 'function' ? name : undefined
  const previewSequence = useRef(0)
  const [preview, setPreview] = useState<{ dir: string; source: string; result: PreviewNotice }>()
  const previewResult = previewSource && preview?.dir === dir && preview?.source === previewSource ? preview.result : undefined
  const canSubmit = valid && previewResult?.outcome !== 'merged'

  useEffect(() => {
    setName(kind === 'stash' ? '' : initial)
    setMessage(kind === 'stash' ? initial : '')
    setIncludeUntracked(kind === 'stash' && defaultIncludeUntracked)
    setResetMode('mixed')
    setCheckout(false)
  }, [kind, initial, defaultIncludeUntracked])

  useEffect(() => {
    if (!previewSource || !dir || typeof mergePreview !== 'function') return
    const sequence = ++previewSequence.current
    async function load(source: string, dir: string, request: NonNullable<GitUiBridge['mergePreview']>) {
      let notice: PreviewNotice = { outcome: 'unknown', conflictFiles: [], reason: '无法获取预检结果' }
      try {
        const result = await request({ dir, source: source.replace(/^refs\/(heads|remotes)\//, ''),
          refKind: source.startsWith('refs/heads/') ? 'local' : 'remote', mode: 'merge' })
        notice = result.ok ? result.data : { ...notice, reason: result.error }
      } catch { /* The fallback notice keeps the merge available. */ }
      if (previewSequence.current === sequence) setPreview({ dir, source, result: notice })
    }
    void load(previewSource, dir, mergePreview)
    return () => { previewSequence.current++ }
  }, [dir, mergePreview, previewSource])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSubmit) return
    onSubmit({ name: name.trim(), message: message.trim(), includeUntracked, resetMode, checkout })
  }

  return <div className="overlay" ref={layerRef} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <div className="dialog gw-input-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <h2 id={titleId} className="gw-dialog-title"><TitleIcon size={18} strokeWidth={1.75} aria-hidden="true" />{titles[kind]}</h2>
      <form onSubmit={submit}>
        {kind === 'merge' && <>
          <label className="field"><span>合并到当前分支 {destination}</span>
            <select className="gw-select" value={name} onChange={event => {
              previewSequence.current++
              setPreview(undefined)
              setName(event.target.value)
            }} autoFocus required>
              <option value="">{sources?.length ? '请选择来源分支' : '没有可合并的分支'}</option>
              {sources?.map(source => <option key={source} value={source}>{source.replace('refs/heads/', '本地 · ').replace('refs/remotes/', '远端 · ')}</option>)}
            </select>
          </label>
          <OptionCards legend="合并方式" name={`${titleId}-merge`} value={message} options={mergeOptions} onChange={setMessage} />
          {previewSource && <MergePreviewNotice result={previewResult} />}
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
          <OptionCards legend="重置模式" name={`${titleId}-reset`} value={resetMode} options={resetOptions} autoFocus
            onChange={value => setResetMode(value as GitInputValue['resetMode'])} />
          {resetMode === 'hard' && <p className="hint gw-input-dialog-warning" role="alert">硬重置会丢弃已跟踪文件的所有改动，执行前需要再次确认。</p>}
        </>}
        <div className="dialog-footer">
          <button className="btn gw-btn" type="button" onClick={onClose}>取消</button>
          <button className={`btn gw-btn ${kind === 'reset' && resetMode === 'hard' ? 'danger gw-btn-danger' : 'primary gw-btn-primary'}`} type="submit" disabled={!canSubmit}>{previewResult?.outcome === 'conflict' ? '仍然合并' : submitLabels[kind]}</button>
        </div>
      </form>
    </div>
  </div>
}

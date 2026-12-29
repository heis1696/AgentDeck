import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { AlertTriangle, Check, RotateCcw, X } from 'lucide-react'
import type {
  GitOpLogEntry,
  GitOpUndoConflict,
  GitOpUndoData,
  GitUiResult,
  GitWorkbenchStatus
} from '../../../../shared/git-ui'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { ui } from '../../ui/interaction-center'

export interface GitUndoDialogProps {
  entry: GitOpLogEntry
  status?: GitWorkbenchStatus
  onClose: () => void
  onConfirm: (entry: GitOpLogEntry) => Promise<GitUiResult<GitOpUndoData>>
}

interface ConflictState {
  error: string
  conflicts: GitOpUndoConflict[]
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/** 冲突值可能是 OID（取 7 位）或符号引用名（HEAD 冲突时为 refs/heads/x，完整显示），空串表示当时不存在 */
function conflictValue(value: string): string {
  if (!value) return '已删除'
  return value.startsWith('refs/') ? value : shortSha(value)
}

export function GitUndoDialog({ entry, status, onClose, onConfirm }: GitUndoDialogProps) {
  const titleId = useId()
  const primaryBtnRef = useRef<HTMLButtonElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const mountedRef = useRef(true)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [conflictState, setConflictState] = useState<ConflictState | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    setSubmitting(false)
    setSubmitError('')
    setConflictState(null)
  }, [entry.id])

  useEffect(() => {
    if (conflictState) closeBtnRef.current?.focus()
  }, [conflictState])

  const layerRef = useInteractionLayer<HTMLDivElement>({
    open: true,
    onClose: () => { if (!submitting) onClose() },
    kind: 'modal',
    name: 'git-undo',
    trap: true,
    initialFocusRef: primaryBtnRef
  })

  const dirtyCount = (status?.staged.length ?? 0) + (status?.unstaged.length ?? 0)
  const isClean = dirtyCount === 0
  const refCount = entry.refs.length
  const isWarnHead = Boolean(conflictState) || !isClean

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || conflictState) return
    setSubmitting(true)
    setSubmitError('')
    try {
      const result = await onConfirm(entry)
      if (!mountedRef.current) return
      if (result.ok) {
        const restoredCount = result.data.restored.length || refCount
        // 文件已同步时若主进程附了说明（如撤销提交保留改动为未暂存），一并带进 toast；未同步则明确告知文件未改动
        const tail = result.data.filesSynced
          ? (result.data.note ? ` · ${result.data.note}` : '')
          : '，文件未改动'
        ui.toast.success(`已撤销：${entry.summary} · ${restoredCount} 个引用已恢复${tail}`)
        onClose()
        return
      }
      if (result.code === 'stale-ref') {
        setConflictState({
          error: result.error || '',
          conflicts: result.undoConflicts ?? []
        })
        return
      }
      setSubmitError(result.error || '撤销操作失败')
    } catch (reason) {
      if (!mountedRef.current) return
      setSubmitError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  return (
    <div
      className="overlay"
      ref={layerRef}
      onClick={event => {
        if (event.target === event.currentTarget && !submitting) onClose()
      }}
    >
      <div
        className="dialog gw-dialog gw-oplog-dialog"
        role={conflictState ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <div className={`gw-oplog-dialog-head${isWarnHead ? ' is-warn' : ''}`}>
          <h2 id={titleId} className="gw-oplog-dialog-title">
            {conflictState
              ? <AlertTriangle size={16} strokeWidth={1.85} aria-hidden="true" />
              : <RotateCcw size={16} strokeWidth={1.85} aria-hidden="true" />}
            <span>{conflictState ? `无法撤销：${entry.summary}` : `撤销：${entry.summary}`}</span>
          </h2>
          <button
            type="button"
            className="gw-btn gw-btn-ghost gw-btn-sm gw-dialog-close"
            aria-label="关闭"
            disabled={submitting}
            onClick={onClose}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>

        <p className="gw-oplog-dialog-sub">
          {conflictState
            ? '有引用在这之后被改动过，恢复会覆盖新的提交。已整体放弃，没有任何引用被改动。'
            : `把下面 ${refCount} 个引用恢复到这次操作之前的值。每个引用都带旧值校验：只要有一个已被改动，就整体放弃，不会强制覆盖。`}
        </p>

        {conflictState ? (
          <>
            <div className="gw-oplog-dialog-body">
              {conflictState.conflicts.length > 0 && (
                <div className="gw-oplog-tbl">
                  <table aria-label="冲突的引用">
                    <thead>
                      <tr>
                        <th>引用</th>
                        <th>记录的值</th>
                        <th>当前值</th>
                      </tr>
                    </thead>
                    <tbody>
                      {conflictState.conflicts.map(conflict => (
                        // HEAD 冲突会分别给出符号目标与 OID 两条，同 ref 的 key 用 expected 区分
                        <tr key={`${conflict.ref}:${conflict.expected}`} className="is-conflict">
                          <td className="gw-mono">{conflict.ref}</td>
                          <td className="gw-mono gw-oplog-sha">{conflictValue(conflict.expected)}</td>
                          <td className="gw-mono gw-oplog-bad">{conflict.actual ? `${conflictValue(conflict.actual)} ≠` : '已删除 ≠'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <div className="gw-oplog-warn" role="alert">
                <AlertTriangle size={14} aria-hidden="true" />
                <span>{conflictState.error || '旧值校验失败：以上引用已被外部改动，未修改任何引用。'}</span>
              </div>
            </div>

            <div className="gw-oplog-dialog-foot">
              <button ref={closeBtnRef} type="button" className="gw-btn" onClick={onClose}>关闭</button>
            </div>
          </>
        ) : (
          <form className="gw-oplog-dialog-form" onSubmit={event => void handleSubmit(event)}>
            <div className="gw-oplog-dialog-body">
              <div className="gw-oplog-tbl">
                <table aria-label="将恢复的引用">
                  <thead>
                    <tr>
                      <th>引用</th>
                      <th>现在</th>
                      <th>恢复为</th>
                    </tr>
                  </thead>
                  <tbody>
                    {entry.refs.map(change => (
                      <tr key={change.ref}>
                        <td className="gw-mono">{change.ref}</td>
                        {change.after
                          ? <td className="gw-mono gw-oplog-sha">{shortSha(change.after)}</td>
                          : <td className="gw-oplog-now">已删除</td>}
                        {change.before
                          ? <td className="gw-mono gw-oplog-sha is-target">{shortSha(change.before)}</td>
                          : <td className="gw-oplog-bad">删除</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {isClean ? (
                <div className="gw-oplog-note" role="note">
                  <Check size={14} aria-hidden="true" />
                  <span>工作区干净：引用恢复后，当前分支的文件内容也会一并回到操作前的状态。</span>
                </div>
              ) : (
                <div className="gw-oplog-warn" role="note">
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>工作区有 {dirtyCount} 个未提交改动：撤销只恢复引用，不会改动任何文件。需要同步内容时，请在撤销后手动「重置 / 检出」。</span>
                </div>
              )}

              {submitError && (
                <div className="gw-inline-err gw-oplog-err" role="alert">
                  {submitError}
                </div>
              )}
            </div>

            <div className="gw-oplog-dialog-foot">
              <button type="button" className="gw-btn" disabled={submitting} onClick={onClose}>
                {submitError ? '关闭' : '取消'}
              </button>
              <button
                ref={primaryBtnRef}
                type="submit"
                className="gw-btn gw-btn-primary"
                disabled={submitting}
              >
                {submitting ? '撤销中…' : isClean ? '撤销此操作' : '仅恢复引用'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

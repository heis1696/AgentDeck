import { memo, useCallback, useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Check, Clock, Pencil, X, Zap } from 'lucide-react'
import type { PendingFollowUp, Task } from '../../../../shared/types'
import { isComposingKey, ui } from '../../ui/interaction-center'
import { patchTaskDraft, taskDraftSlot, useTaskScopedState } from '../../hooks/taskDrafts'

export interface PendingFollowUpTrayProps {
  taskId: string
  items: readonly PendingFollowUp[]
  taskStatus: Task['status']
  /** 非空表示自动发送被暂停的原因（等选项确认 / 已交接 / 任务未正常完成） */
  pausedReason?: string | null
  busy: boolean
  canImmediateSend: boolean
  immediateDisabledReason?: string
  onSendNow: (itemId: string) => Promise<void> | void
  /** 保存成功返回 true（编辑态随之关闭）；失败由外层负责提示 */
  onUpdate: (itemId: string, content: string) => Promise<boolean> | boolean
  onRemove: (itemId: string) => Promise<void> | void
  onClearAll: () => Promise<void> | void
  /** 编辑态开/关上报：宿主据此在队列瞬时清空时保持托盘挂载，恢复逻辑才来得及跑 */
  onEditingActive?: (editing: boolean) => void
}

export const PendingFollowUpTray = memo(function PendingFollowUpTray({
  taskId,
  items,
  taskStatus,
  pausedReason,
  busy,
  canImmediateSend,
  immediateDisabledReason,
  onSendNow,
  onUpdate,
  onRemove,
  onClearAll,
  onEditingActive
}: PendingFollowUpTrayProps) {
  // 内联编辑态是瞬态会话：切任务 A→B 立刻作废，不跟到别的任务上（也不自行恢复）
  const [editingId, setEditingId] = useTaskScopedState<string | null>(taskId, null)
  const [editDraft, setEditDraft] = useTaskScopedState<string>(taskId, '')
  const editingIdRef = useRef<string | null>(null)
  editingIdRef.current = editingId
  const editBoxRef = useRef<HTMLTextAreaElement>(null)
  // 单飞守卫：托盘按钮的响应都很快，用 ref 防连点即可（编辑态才需要任务作用域）
  const actionBusyRef = useRef(false)
  const clearingRef = useRef(false)

  const isPaused = Boolean(pausedReason) || (taskStatus !== 'running' && taskStatus !== 'queued')
  const statusText = isPaused
    ? pausedReason ?? '待发送已暂停，可手动立即发送'
    : taskStatus === 'queued'
      ? '任务启动并完成后自动发送'
      : '当前回合完成后自动按序发送'

  useEffect(() => {
    if (editingId) editBoxRef.current?.focus()
  }, [editingId])

  useEffect(() => {
    onEditingActive?.(editingId !== null)
  }, [editingId, onEditingActive])

  /** 编辑内容放回输入框：已有草稿则追加不覆盖，并说明原因（该条已被自动发出） */
  const restoreEditToPrompt = useCallback((content: string) => {
    const text = content.trim()
    if (!text) return
    const existing = taskDraftSlot(taskId).prompt
    const base = existing.trim() ? existing.replace(/\s+$/, '') : ''
    patchTaskDraft(taskId, { prompt: base ? `${base}\n${text}` : text, historyIndex: -1, browseDraft: '' })
    ui.toast.info('该消息已自动发出，编辑内容已放回输入框')
  }, [taskId])

  // 正在编辑的条目因自动发出从队列消失（保存失败或没来得及保存都一样）：编辑内容放回输入框，绝不丢字。
  // 用户主动移除/清空的路径会先关掉编辑态，不会走到这里。
  useEffect(() => {
    if (!editingId) return
    if (items.some((item) => item.id === editingId)) return
    const draft = editDraft
    setEditingId(null)
    setEditDraft('')
    restoreEditToPrompt(draft)
  }, [editingId, items, editDraft, restoreEditToPrompt, setEditDraft, setEditingId])

  const runAction = useCallback((pending: { current: boolean }, job: () => Promise<unknown> | void) => {
    if (pending.current) return
    pending.current = true
    void Promise.resolve(job()).finally(() => { pending.current = false })
  }, [])

  const startEdit = useCallback((item: PendingFollowUp) => {
    setEditingId(item.id)
    setEditDraft(item.content)
  }, [setEditDraft, setEditingId])

  const cancelEdit = useCallback(() => {
    setEditingId(null)
    setEditDraft('')
  }, [setEditDraft, setEditingId])

  const saveEdit = useCallback(() => {
    const itemId = editingId
    const content = editDraft.trim()
    if (!itemId || !content) return
    void Promise.resolve(onUpdate(itemId, content)).then((saved) => {
      // 只关闭仍处于编辑中的那条：保存期间用户可能已切去编辑别的条目
      if (saved && itemId === editingIdRef.current) cancelEdit()
    })
  }, [cancelEdit, editDraft, editingId, onUpdate])

  const onEditKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingKey(event.nativeEvent)) return
    if (event.key === 'Escape') { event.preventDefault(); cancelEdit(); return }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault()
      saveEdit()
    }
  }

  const handleSendNow = (itemId: string) => {
    if (busy || !canImmediateSend) return
    runAction(actionBusyRef, () => onSendNow(itemId))
  }
  const handleRemove = (itemId: string) => {
    runAction(actionBusyRef, () => onRemove(itemId))
  }
  const handleClearAll = () => {
    // 用户主动清空：先关掉编辑态，被清掉的条目不回填输入框
    cancelEdit()
    runAction(clearingRef, () => onClearAll())
  }

  return (
    <div className={`wb-pending-tray${isPaused ? ' is-paused' : ''}`}>
      <div className="wb-pending-head">
        <div className="wb-pending-head-left">
          {isPaused ? (
            <Clock size={12} className="wb-pending-clock" aria-hidden="true" />
          ) : (
            <span className="wb-pending-dot" aria-hidden="true" />
          )}
          <span className="wb-pending-title">待发送</span>
          <span className="wb-pending-count">{items.length}</span>
          <span className="wb-pending-status" title={statusText}>{statusText}</span>
        </div>
        <button
          type="button"
          className="wb-pending-clear"
          onClick={handleClearAll}
          disabled={items.length === 0}
          title="清空全部待发送追问"
          aria-label="清空全部待发送追问"
        >
          清空
        </button>
      </div>
      <div className="wb-pending-list" role="list" aria-label="待发送追问队列">
        {items.map((item, index) => (
          <div key={item.id} className="wb-pending-item" role="listitem">
            <span className="wb-pending-seq" aria-hidden="true">{index + 1}</span>
            {editingId === item.id ? (
              <div className="wb-pending-edit">
                <textarea
                  ref={editBoxRef}
                  value={editDraft}
                  rows={2}
                  aria-label={`编辑第 ${index + 1} 条待发送追问`}
                  onChange={(e) => setEditDraft(e.target.value)}
                  onKeyDown={onEditKeyDown}
                />
                <div className="wb-pending-edit-actions">
                  <button
                    type="button"
                    className="wb-pending-icon-btn"
                    onClick={cancelEdit}
                    title="取消编辑（Esc）"
                    aria-label="取消编辑"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="wb-pending-icon-btn"
                    onClick={saveEdit}
                    disabled={!editDraft.trim()}
                    title="保存（Enter）"
                    aria-label="保存编辑"
                  >
                    <Check size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="wb-pending-body">
                  <div className="wb-pending-line">
                    {item.relay === true && <span className="wb-pending-relay">接力</span>}
                    <span className="wb-pending-text" title={item.content}>{item.content}</span>
                  </div>
                  {item.lastError && <span className="wb-pending-err">{item.lastError}</span>}
                </div>
                <div className="wb-pending-actions">
                  <button
                    type="button"
                    className="wb-pending-send-now"
                    onClick={() => handleSendNow(item.id)}
                    disabled={busy || !canImmediateSend}
                    title={
                      busy
                        ? '操作进行中，请稍候'
                        : canImmediateSend
                          ? (taskStatus === 'running' ? '中断当前回合并立即发送这条追问' : '立即发送这条追问')
                          : immediateDisabledReason ?? '当前不可立即发送'
                    }
                    aria-label={`立即发送第 ${index + 1} 条待发送追问`}
                  >
                    <Zap size={12} aria-hidden="true" /> 立即发送
                  </button>
                  <button
                    type="button"
                    className="wb-pending-icon-btn"
                    onClick={() => startEdit(item)}
                    disabled={busy}
                    title="编辑这条待发送追问"
                    aria-label="编辑待发送内容"
                  >
                    <Pencil size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="wb-pending-icon-btn is-danger"
                    onClick={() => handleRemove(item.id)}
                    disabled={busy}
                    title="从待发送队列移除"
                    aria-label="移除这条待发送"
                  >
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  )
})

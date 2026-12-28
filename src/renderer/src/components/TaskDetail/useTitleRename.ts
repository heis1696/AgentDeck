// 标题就地重命名：状态单独声明（切根时要提前结算），动作与焦点归还在后挂载。
import { useEffect, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { taskService } from '../../task-service'
import { ui } from '../../ui/interaction-center'

export function useRenameState() {
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState('')
  const renameTriggerRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const restoreRenameFocusRef = useRef(false)
  return { renaming, setRenaming, renameDraft, setRenameDraft, renameTriggerRef, renameInputRef, restoreRenameFocusRef }
}

export function useTitleRename(state: ReturnType<typeof useRenameState>, rootTask: Task, rootId: string) {
  const { renaming, setRenaming, renameDraft, setRenameDraft, renameTriggerRef, restoreRenameFocusRef } = state

  // 重命名逻辑（保留 .title-edit / .title-edit-input 契约与 IME 防护 + autoFocus + 焦点归还）
  useEffect(() => {
    if (!renaming && restoreRenameFocusRef.current) {
      restoreRenameFocusRef.current = false
      renameTriggerRef.current?.focus()
    }
  }, [renaming])

  const startRename = () => {
    setRenameDraft(rootTask.title)
    restoreRenameFocusRef.current = false
    setRenaming(true)
  }
  const commitRename = async (restoreFocus = false) => {
    restoreRenameFocusRef.current = restoreFocus
    const trimmed = renameDraft.trim()
    setRenaming(false)
    if (!trimmed || trimmed === rootTask.title) return
    const updated = await taskService.rename(rootId, trimmed)
    if (!updated) ui.toast.error('重命名失败')
  }
  const cancelRename = () => {
    restoreRenameFocusRef.current = true
    setRenaming(false)
  }

  useInteractionLayer({
    open: renaming,
    onClose: cancelRename,
    kind: 'popover',
    name: 'title-rename',
    closeOnOutside: false,
    autoFocus: false,
    restoreFocus: false
  })

  return { startRename, commitRename, cancelRename }
}

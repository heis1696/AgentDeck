import { useState } from 'react'
import type { GitUiDiffData, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import type { GitActions } from './controls'
import { GitInputDialog, type GitInputDialogProps, type GitInputValue } from './GitInputDialog'

type Dialog = { kind: GitInputDialogProps['kind']; target?: string; head?: string }

export function useRepoCommands(status: GitWorkbenchStatus | undefined, api: GitActions['api'], run: GitActions['run'],
  showStash: (data: GitUiDiffData) => void) {
  const [dialog, setDialog] = useState<Dialog>()
  const head = { dir: status?.dir || '', expectedHeadSha: status?.headSha }
  function open(kind: Dialog['kind'], target?: string) {
    setDialog({ kind, target, head: head.expectedHeadSha })
  }
  const confirm: GitActions['confirm'] = (title, body, confirmText) => {
    const count = status?.activeTasks.length || 0
    return ui.confirm({ title, confirmText, danger: true,
      body: count ? `${body}\n当前仓库有 ${count} 个运行中任务，继续可能影响这些任务的改动。` : body })
  }
  async function submit({ name, message, resetMode, checkout, includeUntracked }: GitInputValue) {
    setDialog(undefined)
    if (!dialog || !status) return
    if (dialog.head !== status.headSha) { ui.toast.error('当前提交已变化，请重新操作'); return }
    const { kind, target } = dialog
    if (kind === 'branch') {
      if (checkout && !await confirm('切换到新分支？', `创建并切换到 ${name}。`, '创建并切换')) return
      await run(() => api.branchOp({ ...head, op: 'create', name, startPoint: target, checkout }))
    } else if (kind === 'rename' && target) {
      await run(() => api.branchOp({ ...head, op: 'rename', name: target, newName: name }))
    } else if (kind === 'tag') {
      await run(() => api.tagOp({ ...head, op: 'create', name, target, message: message || undefined }))
    } else if (kind === 'stash') {
      await run(() => api.stashOp({ ...head, op: 'save', message: message || undefined, includeUntracked }))
    } else if (kind === 'reset' && target) {
      const consequence = resetMode === 'hard' ? '将丢弃暂存区和工作区中已跟踪文件的改动，无法撤销！'
        : resetMode === 'mixed' ? '将重置暂存区，保留工作区改动。' : '保留暂存区和工作区改动。'
      if (!await confirm(`Reset --${resetMode}？`, `将当前分支重置到 ${target}。${consequence}`, `Reset --${resetMode}`)) return
      await run(() => api.commitOp({ ...head, op: 'reset', commitSha: target, resetMode }))
    }
  }
  async function stash(op: 'show-diff' | 'apply' | 'pop' | 'drop', ref: string) {
    if (op === 'show-diff') {
      const data = await run(() => api.stashOp({ dir: head.dir, op, ref }), { readOnly: true })
      if (data?.diff) showStash(data.diff)
      else if (data) ui.toast.info(data.summary || '暂无贮藏差异')
      return
    }
    if (op === 'drop' && !await confirm('删除贮藏？', `永久删除 ${ref}，此操作无法撤销。`, '删除')) return
    if (op === 'pop' && !await confirm('弹出贮藏？', `将 ${ref} 应用到工作区，成功后删除该条贮藏。`, '弹出')) return
    await run(() => api.stashOp({ ...head, op, ref }))
  }
  return {
    confirm, stash, open,
    createBranch: (ref?: string) => open('branch', ref),
    createTag: (ref: string) => open('tag', ref),
    reset: (ref: string) => open('reset', ref),
    dialog: dialog && <GitInputDialog kind={dialog.kind} initial={dialog.kind === 'rename' || dialog.kind === 'reset' ? dialog.target : undefined}
      onClose={() => setDialog(undefined)} onSubmit={submit} />
  }
}

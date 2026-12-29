import { useState, type RefObject } from 'react'
import type { GitStashOpData, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { expectedRevision, sameRevision, type GitActions, type GitFailure } from './controls'
import { formatFileConfirmBody } from './gitFileActions'
import { GitInputDialog, type GitInputDialogProps, type GitInputValue } from './GitInputDialog'

type Dialog = {
  kind: GitInputDialogProps['kind']
  target?: string
  revision: GitWorkbenchStatus
  forceIncludeUntracked?: boolean
}

export function useRepoCommands(status: GitWorkbenchStatus | undefined, api: GitActions['api'], run: GitActions['run'],
  latestStatus: RefObject<GitWorkbenchStatus | undefined>, invalidateStash: () => number,
  showStash: (sequence: number, data?: GitStashOpData, error?: unknown) => void) {
  const [dialog, setDialog] = useState<Dialog>()
  const head = { dir: status?.dir || '', ...expectedRevision(status) }
  function open(kind: Dialog['kind'], target?: string, options?: { includeUntracked?: boolean }) {
    if (status) setDialog({ kind, target, revision: status, forceIncludeUntracked: options?.includeUntracked })
  }
  const confirm: GitActions['confirm'] = (title, body, confirmText) => {
    const count = latestStatus.current?.activeTasks.length || 0
    return ui.confirm({ title, confirmText, danger: true,
      body: count ? `${body}\n当前仓库有 ${count} 个运行中任务，继续可能影响这些任务的改动。` : body })
  }
  const confirmIfActive: GitActions['confirm'] = async (title, body, confirmText) =>
    !latestStatus.current?.activeTasks.length || confirm(title, body, confirmText)
  async function submit({ name, message, resetMode, checkout, includeUntracked }: GitInputValue) {
    setDialog(undefined)
    const current = latestStatus.current
    if (!dialog || !status || !current) return
    if (!sameRevision(current, dialog.revision)) { ui.toast.error('当前分支或提交已变化，请重新操作'); return }
    const { kind, target } = dialog
    if (kind === 'branch') {
      // 工作区干净且没有运行中任务时，新建并切换分支不需要二次确认
      const cleanTree = !current.staged.length && !current.unstaged.length && !current.untracked.length &&
        !current.conflictKind && !current.conflictFiles.length
      const confirmSwitch = checkout && (!cleanTree || current.activeTasks.length > 0)
      if (confirmSwitch && !await confirm('切换到新分支？', `创建并切换到 ${name}。`, '创建并切换')) return
      await run(() => api.branchOp({ ...head, op: 'create', name, startPoint: target, checkout }), { label: checkout ? `正在创建并切换到分支 ${name}…` : `正在创建分支 ${name}…` })
    } else if (kind === 'rename' && target) {
      await run(() => api.branchOp({ ...head, op: 'rename', name: target, newName: name }), { label: `正在重命名分支 ${target}…` })
    } else if (kind === 'tag') {
      await run(() => api.tagOp({ ...head, op: 'create', name, target, message: message || undefined }), { label: `正在创建标签 ${name}…` })
    } else if (kind === 'stash') {
      if (!await confirmIfActive('保存贮藏？', '将当前改动保存到贮藏，并从工作区移除。', '保存')) return
      await run(() => api.stashOp({ ...head, op: 'save', message: message || undefined, includeUntracked }), { label: '正在保存贮藏…' })
    } else if (kind === 'reset' && target) {
      const modeNames = { soft: '软重置', mixed: '混合重置', hard: '硬重置' } as const
      const consequence = resetMode === 'hard' ? '将丢弃暂存区和工作区中已跟踪文件的改动，无法撤销！'
        : resetMode === 'mixed' ? '将重置暂存区，保留工作区改动。' : '保留暂存区和工作区改动。'
      if (!await confirm(`${modeNames[resetMode]}（--${resetMode}）？`, `将当前分支重置到 ${target}。${consequence}`, `确认${modeNames[resetMode]}`)) return
      const doReset = (overwriteToken?: string) => {
        let failure: GitFailure | undefined
        return run(() => api.commitOp({ ...head, op: 'reset', commitSha: target, resetMode,
          ...(overwriteToken !== undefined ? { allowOverwriteUntracked: true, overwriteToken } : {}) }), {
          label: `正在${modeNames[resetMode]}到 ${target.slice(0, 7)}…`,
          onFailure: failed => { failure = failed }
        }).then(result => ({ result, failure }))
      }
      const first = await doReset()
      // 硬重置会覆盖未跟踪文件时，列出文件再次确认后放行；主进程重试时复扫，清单已变会再次返回清单要求重新确认，
      // 最多再确认一次后停止，避免确认与复扫竞出死循环
      const firstFiles = (!first.result && first.failure?.overwriteFiles) || undefined
      let pending: { files: string[]; token?: string } | undefined
      if (firstFiles?.length) pending = { files: firstFiles, token: first.failure?.overwriteToken }
      for (let confirmations = 0; pending && confirmations < 2; confirmations++) {
        const title = confirmations ? '待覆盖文件清单已变化？' : '重置会覆盖未跟踪文件？'
        if (!await confirm(title, formatFileConfirmBody('以下未跟踪文件会被重置覆盖，内容将丢失：', pending.files), '仍然重置')) return
        const next = await doReset(pending.token)
        const nextFiles = (!next.result && next.failure?.overwriteFiles) || undefined
        pending = nextFiles?.length ? { files: nextFiles, token: next.failure?.overwriteToken } : undefined
      }
      if (pending) { ui.toast.error('待覆盖文件清单持续变化，已停止重置，请刷新后重试') }
    }
  }
  async function stash(op: 'show-diff' | 'apply' | 'pop' | 'drop', ref: string, expectedSha: string) {
    if (op === 'show-diff') {
      const sequence = invalidateStash()
      try {
        const result = await api.stashOp({ dir: head.dir, op, ref, expectedSha })
        if (result.ok) showStash(sequence, result.data)
        else showStash(sequence, undefined, result.error)
      } catch (error) { showStash(sequence, undefined, error) }
      return
    }
    if (op === 'apply' && !await confirmIfActive('应用贮藏？', `将 ${ref} 应用到当前工作区，可能产生冲突。`, '应用')) return
    if (op === 'drop' && !await confirm('删除贮藏？', `永久删除 ${ref}，此操作无法撤销。`, '删除')) return
    if (op === 'pop' && !await confirm('弹出贮藏？', `将 ${ref} 应用到工作区，成功后删除该条贮藏。`, '弹出')) return
    const opLabels = { apply: '正在应用贮藏…', pop: '正在弹出贮藏…', drop: '正在删除贮藏…' } as const
    await run(() => api.stashOp({ ...head, op, ref, expectedSha }), { label: opLabels[op] })
  }
  return {
    confirm, confirmIfActive, stash, open,
    createBranch: (ref?: string) => open('branch', ref),
    createTag: (ref: string) => open('tag', ref),
    reset: (ref: string) => open('reset', ref),
    dialog: dialog && <GitInputDialog kind={dialog.kind} initial={dialog.kind === 'rename' || dialog.kind === 'reset' ? dialog.target : undefined}
      defaultIncludeUntracked={dialog.kind === 'stash' && (dialog.forceIncludeUntracked === true || (!dialog.revision.staged.length && !dialog.revision.unstaged.length && dialog.revision.untracked.length > 0))}
      untrackedCount={dialog.kind === 'stash' ? dialog.revision.untracked.length : 0}
      onClose={() => setDialog(undefined)} onSubmit={submit} />
  }
}

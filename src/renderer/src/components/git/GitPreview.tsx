import { useEffect, useRef, useState } from 'react'
import type { GitUiDiffData, GitUiDiffRequest, GitWorkbenchStatus } from '../../../../shared/git-ui'
import { expectedRevision, type GitActions } from './controls'
import { GitDiffViewer } from './GitDiffViewer'

export function GitPreview({ actions, request, revision, onOpenBlame }: {
  actions: GitActions
  request?: GitUiDiffRequest
  revision: GitWorkbenchStatus
  onOpenBlame?: (file: string, refSha?: string, refLabel?: string) => void
}) {
  const { api } = actions
  const [result, setResult] = useState<{ key: string; revision?: GitWorkbenchStatus; data?: GitUiDiffData; hint?: string }>()
  const sequence = useRef(0)
  const key = JSON.stringify(request || null)
  useEffect(() => {
    const id = ++sequence.current
    const input: GitUiDiffRequest | null = JSON.parse(key)
    if (!input) return
    if (input.file.endsWith('/')) {
      setResult({ key, hint: '未跟踪目录无法直接预览，暂存后可逐文件查看差异。' })
      return
    }
    void api.diff(input).then(value => {
      if (id === sequence.current) setResult(value.ok ? { key, revision, data: value.data } : { key, hint: value.error })
    }).catch(error => { if (id === sequence.current) setResult({ key, hint: String(error) }) })
    return () => { sequence.current++ }
  }, [api, key, revision])
  const current = result?.key === key && (!result.revision || result.revision === revision) ? result : undefined
  const hunkActionLabel = { stage: '正在暂存差异块…', unstage: '正在取消暂存差异块…', discard: '正在丢弃差异块…' } as const
  const lineActionLabel = { stage: '正在暂存选中行…', unstage: '正在取消暂存选中行…', discard: '正在丢弃选中行…' } as const
  const canApplyHunk = !!request && revision.ownership === 'writable-main' && !revision.conflictFiles.includes(request.file) && typeof api.applyHunk === 'function'
  const canApplyLines = canApplyHunk && typeof api.applyLines === 'function'
  const canBlame = !!request && typeof api.blame === 'function' && !!onOpenBlame && request.scope !== 'untracked'
  return <GitDiffViewer data={current?.data} hint={current?.hint || (request && !current ? '正在读取差异…' : undefined)}
    canApplyHunk={canApplyHunk} canApplyLines={canApplyLines}
    hunkBusy={actions.busy || current?.revision !== revision}
    canBlame={canBlame}
    onOpenBlame={canBlame ? () => {
      if (!request) return
      const refSha = request.scope === 'commit' ? request.baseRef : request.scope === 'range' ? request.targetRef : undefined
      onOpenBlame?.(request.file, refSha, refSha ? refSha.slice(0, 7) : undefined)
    } : undefined}
    onApplyHunk={async (action, hunkIndex, expectedHunkHeader, expectedHunkHash) => {
      if (!request) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃此改动块？', `${file}\n${expectedHunkHeader}\n仅恢复此改动块，操作无法撤销。`, '丢弃此块')) return
      await actions.run(() => api.applyHunk({ dir, file, scope, action, hunkIndex, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        refreshScope: 'index', label: hunkActionLabel[action]
      })
    }}
    onApplyLines={async (action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash) => {
      if (!request || typeof api.applyLines !== 'function' || !expectedHunkHash || !lineIndices.length) return
      const { dir, file, scope } = request
      if (scope !== 'staged' && scope !== 'unstaged') return
      if (action === 'discard' && !await actions.confirm('丢弃选中行？', `${file}\n${expectedHunkHeader}\n已勾选 ${lineIndices.length} 行改动，仅恢复这些行，操作无法撤销。`, `丢弃 (${lineIndices.length} 行)`)) return
      await actions.run(() => api.applyLines!({ dir, file, scope, action, hunkIndex, lineIndices, expectedHunkHeader, expectedHunkHash, ...expectedRevision(revision) }), {
        refreshScope: 'index', label: lineActionLabel[action]
      })
    }} />
}

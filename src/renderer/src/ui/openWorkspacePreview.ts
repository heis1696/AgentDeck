import { ui } from './interaction-center'
import type { Task } from '../../../shared/types'

export function worktreeReclaimed(task: Task): boolean {
  const tree = task.worktree
  return Boolean(tree && (tree.cleanupStatus === 'pooled' || tree.cleanupStatus === 'removed' || tree.cleanedAt))
}

export function previewDirectory(task: Task): string {
  if (worktreeReclaimed(task)) return task.worktree?.repoDir?.trim() || ''
  return task.worktree?.path?.trim() || task.workdir || ''
}

export interface WorkspacePreviewInput {
  taskId: string
  workdir: string
  path: string
  line?: number
  dockRootId?: string
  /** 引用所在的任务目录；与 workdir 不同表示工作树已删除、改看主仓库 */
  sourceDir?: string
}

/** 打开工作区桌面全类型只读预览；dock 只保存定位信息，不保存文件内容。 */
export function openWorkspacePreview({ taskId, workdir, path, line, dockRootId, sourceDir }: WorkspacePreviewInput): void {
  ui.dock.open({
    id: `preview:${JSON.stringify([taskId, workdir, path])}`,
    kind: 'preview',
    title: path.split('/').pop() || path,
    payload: { taskId, workdir, path, line: Number.isSafeInteger(line) && line! > 0 ? line : undefined, sourceDir: sourceDir && sourceDir !== workdir ? sourceDir : undefined }
  }, dockRootId ? { rootId: dockRootId } : undefined)
}

export function openWebInDock({ taskId, url, title, dockRootId }: { taskId: string; url: string; title?: string; dockRootId?: string }): void {
  let label = title?.trim()
  if (!label) {
    try {
      const parsed = new URL(url)
      label = parsed.host + (parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '')
    } catch {
      label = url
    }
  }
  ui.dock.open({
    id: `web:${JSON.stringify([taskId, url])}`,
    kind: 'web',
    title: label.length > 32 ? `${label.slice(0, 31)}…` : label,
    payload: { taskId, url }
  }, dockRootId ? { rootId: dockRootId } : undefined)
}

export function openSnippetInDock({ taskId, id, file, code, lang, workdir, dockRootId }: {
  taskId: string
  id: string
  file: string
  code: string
  lang?: string
  workdir?: string
  dockRootId?: string
}): void {
  ui.dock.open({
    id: `snippet:${taskId}:${id}`,
    kind: 'snippet',
    title: file,
    payload: { taskId, file, code, lang, workdir }
  }, dockRootId ? { rootId: dockRootId } : undefined)
}

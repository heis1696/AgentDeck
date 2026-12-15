import { ui } from './interaction-center'

export interface WorkspacePreviewInput {
  taskId: string
  workdir: string
  path: string
  line?: number
  dockRootId?: string
}

/** 打开工作区只读预览；dock 只保存定位信息，不保存文件内容。 */
export function openWorkspacePreview({ taskId, workdir, path, line, dockRootId }: WorkspacePreviewInput): void {
  ui.dock.open({
    id: `preview:${JSON.stringify([taskId, workdir, path])}`,
    kind: 'preview',
    title: path.split('/').pop() || path,
    payload: { taskId, workdir, path, line: Number.isSafeInteger(line) && line! > 0 ? line : undefined }
  }, dockRootId ? { rootId: dockRootId } : undefined)
}

import type { GitUiBridge, GitUiDiffRequest } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { showError } from './controls'

export function gitFileName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path
}

export function absoluteGitFilePath(dir: string, file: string): string {
  const windows = /^[a-z]:/i.test(dir) || dir.startsWith('\\\\') || dir.startsWith('//') || (!dir.startsWith('/') && dir.includes('\\'))
  if (windows) return `${dir.replace(/\//g, '\\').replace(/\\+$/, '')}\\${file.replace(/\//g, '\\')}`
  return `${dir.replace(/\/+$/, '')}/${file}`
}

export async function copyGitText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    ui.toast.success(`${label}已复制`)
  } catch { ui.toast.error('复制失败') }
}

export async function revealGitFile(api: GitUiBridge, dir: string, file: string, open = false): Promise<void> {
  try {
    const result = await api.revealFile({ dir, file, ...(open ? { open: true } : {}) })
    if (!result.ok && result.code !== 'cancelled') ui.toast.error(result.error)
  } catch (error) { showError(error) }
}

export async function copyGitDiff(api: GitUiBridge, request: GitUiDiffRequest): Promise<void> {
  try {
    const result = await api.diff(request)
    if (!result.ok) {
      if (result.code !== 'cancelled') ui.toast.error(result.error)
    } else if (result.data.binary) {
      ui.toast.info('二进制文件没有可复制的文本补丁')
    } else if (result.data.truncated) {
      ui.toast.info('差异内容过长，无法复制完整补丁')
    } else if (result.data.empty || !result.data.diff) {
      ui.toast.info('此文件没有可复制的文本差异')
    } else {
      await copyGitText(result.data.diff, 'Diff 补丁')
    }
  } catch (error) { showError(error) }
}

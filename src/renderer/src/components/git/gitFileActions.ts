import type { GitUiBridge, GitUiDiffRequest } from '../../../../shared/git-ui'
import { ui } from '../../ui/interaction-center'
import { showError } from './controls'

export function gitFileName(path: string): string {
  return path.replace(/\/+$/, '').split('/').pop() || path
}

/** 将多文件确认列表截断为简洁预览（默认最多展示 5 项），防止二次确认弹窗被长列表撑爆 */
export function formatFileConfirmBody(consequence: string, files: string[], maxPreview = 5): string {
  if (!files.length) return consequence
  const preview = files.slice(0, maxPreview).map(file => `• ${file}`).join('\n')
  const rest = files.length - maxPreview
  const summary = rest > 0 ? `\n… 以及另外 ${rest} 个文件（共 ${files.length} 个）` : ''
  return `${consequence}\n${preview}${summary}`
}

/** 将多行 Git 输出或错误压缩为单行可读摘要，防止横幅或悬浮 Toast 撑爆视口 */
export function summarizeGitMessage(text: string, maxChars = 140): string {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return ''
  const first = lines[0].replace(/\s+/g, ' ')
  const clipped = first.length > maxChars ? `${first.slice(0, maxChars - 1)}…` : first
  return lines.length > 1 ? `${clipped}（共 ${lines.length} 行）` : clipped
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

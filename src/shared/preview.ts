/**
 * 桌面级全类型文件预览共享契约与分类器（纯 TS，无 Node / Electron / DOM 依赖）。
 * main / preload / renderer 共享同一套分类语义与 IPC 类型。
 */

/** Confirmed by the user in a separate preview. Append to this task's unsent draft only. */
export interface WebPreviewMaterial {
  rootId: string
  prompt: string
}

export type PreviewCategory =
  | 'html'
  | 'jsx'
  | 'markdown'
  | 'pdf'
  | 'image'
  | 'svg'
  | 'video'
  | 'audio'
  | 'csv'
  | 'json'
  | 'docx'
  | 'xlsx'
  | 'code'
  | 'binary'

const HTML_EXTS = new Set(['html', 'htm'])
const JSX_EXTS = new Set(['jsx', 'tsx'])
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx'])
const PDF_EXTS = new Set(['pdf'])
const SVG_EXTS = new Set(['svg'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'])
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'ogv', 'mkv', 'm4v'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus'])
const CSV_EXTS = new Set(['csv', 'tsv'])
const JSON_EXTS = new Set(['json', 'jsonl'])
const DOCX_EXTS = new Set(['docx'])
const XLSX_EXTS = new Set(['xlsx'])
const KNOWN_BINARY_EXTS = new Set([
  'pptx', 'ppt', 'doc', 'xls', 'zip', '7z', 'rar', 'tar', 'gz', 'bz2', 'xz',
  'exe', 'dll', 'so', 'dylib', 'msi', 'wasm', 'sqlite', 'db', 'bin', 'dat',
  'ttf', 'otf', 'woff', 'woff2', 'dmg', 'iso', 'apk', 'ipa'
])

export const ALL_IMAGE_EXTS: ReadonlySet<string> = new Set([...IMAGE_EXTS, ...SVG_EXTS])

export function extOfPath(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function isImageExtension(filePath: string): boolean {
  return ALL_IMAGE_EXTS.has(extOfPath(filePath))
}

export function classifyPreviewFile(
  filePath: string,
  detectedMime?: string,
  isBinary?: boolean
): PreviewCategory {
  const ext = extOfPath(filePath)
  if (HTML_EXTS.has(ext)) return 'html'
  if (SVG_EXTS.has(ext)) return 'svg'
  if (IMAGE_EXTS.has(ext) || (detectedMime && detectedMime.startsWith('image/') && detectedMime !== 'image/svg+xml')) {
    return 'image'
  }
  if (MARKDOWN_EXTS.has(ext)) return 'markdown'
  if (PDF_EXTS.has(ext) || detectedMime === 'application/pdf') return 'pdf'
  if (VIDEO_EXTS.has(ext)) return 'video'
  if (AUDIO_EXTS.has(ext)) return 'audio'
  if (CSV_EXTS.has(ext)) return 'csv'
  if (JSON_EXTS.has(ext)) return 'json'
  if (DOCX_EXTS.has(ext)) return 'docx'
  if (XLSX_EXTS.has(ext)) return 'xlsx'
  if (JSX_EXTS.has(ext)) return 'jsx'
  if (isBinary || KNOWN_BINARY_EXTS.has(ext)) return 'binary'
  return 'code'
}

export function previewCategoryLabel(category: PreviewCategory, ext?: string): string {
  switch (category) {
    case 'html': return 'HTML'
    case 'jsx': return ext ? ext.toUpperCase() : 'JSX'
    case 'markdown': return 'MARKDOWN'
    case 'pdf': return 'PDF'
    case 'image': return ext ? ext.toUpperCase() : 'IMAGE'
    case 'svg': return 'SVG'
    case 'video': return ext ? ext.toUpperCase() : 'VIDEO'
    case 'audio': return ext ? ext.toUpperCase() : 'AUDIO'
    case 'csv': return ext === 'tsv' ? 'TSV' : 'CSV'
    case 'json': return ext === 'jsonl' ? 'JSONL' : 'JSON'
    case 'docx': return 'WORD'
    case 'xlsx': return 'EXCEL'
    case 'code': return ext ? ext.toUpperCase() : 'CODE'
    case 'binary': return ext ? ext.toUpperCase() : 'FILE'
  }
}

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export type SnippetPreviewKind = 'html' | 'svg' | 'jsx' | 'tsx' | 'markdown' | 'csv' | 'tsv' | 'json' | 'jsonl' | 'code'

export function snippetKindFor(lang?: string): SnippetPreviewKind {
  const token = (lang ?? '').toLowerCase().trim()
  if (token === 'html' || token === 'htm') return 'html'
  if (token === 'svg') return 'svg'
  if (token === 'tsx') return 'tsx'
  if (token === 'jsx' || token === 'react') return 'jsx'
  if (token === 'md' || token === 'markdown' || token === 'mdx') return 'markdown'
  if (token === 'csv') return 'csv'
  if (token === 'tsv') return 'tsv'
  if (token === 'json') return 'json'
  if (token === 'jsonl' || token === 'ndjson') return 'jsonl'
  return 'code'
}

export function canPreviewSnippet(lang?: string): boolean {
  return snippetKindFor(lang) !== 'code'
}

export interface WorkspacePreviewMeta {
  ok: boolean
  code?: 'bad-dir' | 'bad-path' | 'escapes-root' | 'missing' | 'read-failed'
  error?: string
  path: string
  name: string
  ext: string
  size?: number
  mtimeMs?: number
  mime?: string
  category?: PreviewCategory
  isBinary?: boolean
  /** 127.0.0.1 本地预览服务直出 URL（支持 Range 流式与相对资源） */
  url?: string
  /** 当前工作区根目录在本地预览服务上的基础 URL（带尾部斜杠） */
  baseUrl?: string
  /** 同目录所有图片相对路径（供看图器上一张/下一张切换） */
  siblingImages?: string[]
}

export interface SandboxRegisterInput {
  html: string
  workdir?: string
  vendor?: {
    react?: string
    reactDom?: string
  }
}

export interface SandboxRegisterResult {
  ok: boolean
  id?: string
  url?: string
  vendorBaseUrl?: string
  error?: string
}

export interface WorkspaceFileChangedEvent {
  watchId: string
  workdir: string
  path: string
  mtimeMs: number
}

export interface WorkspaceWatchResult {
  ok: boolean
  watchId?: string
  error?: string
}

export interface DevServerScriptInfo {
  name: string
  command: string
  recommended?: boolean
}

export interface DevServerDetection {
  ok: boolean
  hasPackageJson: boolean
  framework?: string
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun'
  scripts: DevServerScriptInfo[]
  error?: string
}

export interface DevServerState {
  workdir: string
  status: 'idle' | 'starting' | 'running' | 'stopped' | 'error'
  script?: string
  command?: string
  framework?: string
  pid?: number
  url?: string
  startedAt?: number
  exitCode?: number | null
  error?: string
  logs: string[]
}

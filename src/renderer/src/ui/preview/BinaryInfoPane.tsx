import { ExternalLink, FileBox, FolderOpen, Presentation } from 'lucide-react'
import { formatFileSize } from '../../../../shared/preview'

const FILE_TYPE_DESCRIPTIONS: Record<string, string> = {
  pptx: 'PowerPoint 演示文稿',
  ppt: 'PowerPoint 演示文稿（旧版）',
  doc: 'Word 文档（旧版 .doc）',
  xls: 'Excel 工作簿（旧版 .xls）',
  zip: 'ZIP 压缩归档',
  '7z': '7-Zip 压缩归档',
  rar: 'RAR 压缩归档',
  tar: 'TAR 归档',
  gz: 'Gzip 压缩文件',
  exe: 'Windows 可执行程序',
  dll: '动态链接库',
  wasm: 'WebAssembly 二进制模块',
  sqlite: 'SQLite 数据库',
  db: '数据库文件',
  ttf: 'TrueType 字体文件',
  otf: 'OpenType 字体文件',
  woff2: 'WOFF2 网页字体'
}

export function BinaryInfoPane({
  name,
  path,
  ext,
  mime,
  size,
  mtimeMs,
  onOpenExternal,
  onReveal
}: {
  name: string
  path: string
  ext: string
  mime?: string
  size?: number
  mtimeMs?: number
  onOpenExternal?: () => void
  onReveal?: () => void
}) {
  const lower = ext.toLowerCase()
  const desc = FILE_TYPE_DESCRIPTIONS[lower] ?? (mime && mime !== 'application/octet-stream' ? mime : '二进制文件')
  const isPpt = lower === 'pptx' || lower === 'ppt'
  const modified = mtimeMs ? new Date(mtimeMs).toLocaleString() : '—'

  return (
    <div className="pv-binary-root">
      <div className="pv-binary-card">
        <div className="pv-binary-icon" aria-hidden="true">
          {isPpt ? <Presentation size={36} /> : <FileBox size={36} />}
        </div>
        <div className="pv-binary-title">{name}</div>
        <div className="pv-binary-sub">{desc}</div>
        <dl className="pv-binary-meta">
          <dt>格式</dt><dd>{ext ? `.${ext}` : '无扩展名'}</dd>
          <dt>大小</dt><dd>{formatFileSize(size)}</dd>
          <dt>修改时间</dt><dd>{modified}</dd>
          <dt>路径</dt><dd className="pv-binary-path" title={path}>{path}</dd>
        </dl>
        <div className="pv-binary-actions">
          {onOpenExternal && (
            <button type="button" className="pv-btn-primary" onClick={onOpenExternal}>
              <ExternalLink size={13} aria-hidden="true" />
              <span>用系统默认应用打开</span>
            </button>
          )}
          {onReveal && (
            <button type="button" onClick={onReveal}>
              <FolderOpen size={13} aria-hidden="true" />
              <span>在文件夹中定位</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

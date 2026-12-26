import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, FileCode2, FileSpreadsheet, FileText, Film, Folder, FolderOpen, Globe2, Image as ImageIcon, Music, RefreshCw } from 'lucide-react'
import { classifyPreviewFile } from '../../../../shared/preview'
import { workspaceListEntries } from '../../api'
import { openWorkspacePreview } from '../../ui/openWorkspacePreview'
import type { WorkspaceEntry } from '../../../../shared/contracts'

function entryFileIcon(name: string) {
  const cat = classifyPreviewFile(name)
  if (cat === 'html') return <Globe2 size={13} aria-hidden="true" />
  if (cat === 'image' || cat === 'svg') return <ImageIcon size={13} aria-hidden="true" />
  if (cat === 'video') return <Film size={13} aria-hidden="true" />
  if (cat === 'audio') return <Music size={13} aria-hidden="true" />
  if (cat === 'csv' || cat === 'xlsx') return <FileSpreadsheet size={13} aria-hidden="true" />
  if (cat === 'code' || cat === 'jsx' || cat === 'json') return <FileCode2 size={13} aria-hidden="true" />
  return <FileText size={13} aria-hidden="true" />
}

export const FilesPane = memo(function FilesPane({ taskId, workdir, dockRootId, onPreview }: { taskId: string; workdir: string; dockRootId?: string; onPreview?: () => void }) {
  const [cache, setCache] = useState(new Map<string, { entries: WorkspaceEntry[]; truncated: boolean }>())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [errors, setErrors] = useState<Set<string>>(new Set())
  const generation = useRef(0)
  const inFlight = useRef(new Set<string>())
  const rootName = useMemo(() => workdir.split(/[\\/]/).filter(Boolean).pop() ?? workdir, [workdir])

  const load = useCallback(async (subdir: string, epoch: number) => {
    if (inFlight.current.has(subdir)) return
    inFlight.current.add(subdir)
    setLoading((current) => new Set(current).add(subdir))
    try {
      const result = await workspaceListEntries(workdir, subdir)
      if (generation.current !== epoch) return
      if (result.ok) {
        setCache((current) => new Map(current).set(subdir, { entries: result.entries, truncated: result.truncated === true }))
        setErrors((current) => { const next = new Set(current); next.delete(subdir); return next })
      } else setErrors((current) => new Set(current).add(subdir))
    } catch {
      if (generation.current === epoch) setErrors((current) => new Set(current).add(subdir))
    } finally {
      if (generation.current === epoch) {
        inFlight.current.delete(subdir)
        setLoading((current) => { const next = new Set(current); next.delete(subdir); return next })
      }
    }
  }, [workdir])

  const reset = useCallback(() => {
    const epoch = ++generation.current
    inFlight.current.clear()
    setCache(new Map())
    setExpanded(new Set())
    setLoading(new Set())
    setErrors(new Set())
    void load('', epoch)
  }, [load])
  useEffect(() => { reset(); return () => { generation.current++ } }, [reset])

  const toggle = (path: string) => {
    setExpanded((current) => { const next = new Set(current); if (next.has(path)) next.delete(path); else next.add(path); return next })
    if (!cache.has(path)) void load(path, generation.current)
  }
  const renderDir = (subdir: string, depth: number): React.ReactNode => {
    if (errors.has(subdir)) return <button type="button" className="files-status" onClick={() => void load(subdir, generation.current)}>读取失败，点击重试</button>
    const cached = cache.get(subdir)
    if (!cached) return null
    const { entries, truncated } = cached
    const prefix = subdir ? `${subdir}/` : ''
    return <>
      {entries.map((entry) => entry.kind === 'dir'
        ? <div key={entry.name} className="files-node">
            <button type="button" className="files-row files-dir" style={{ paddingLeft: 8 + depth * 14 }} aria-expanded={expanded.has(prefix + entry.name)} onClick={() => toggle(prefix + entry.name)}>
              {expanded.has(prefix + entry.name) ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
              <Folder size={13} aria-hidden="true" /><span className="files-name">{entry.name}</span>
            </button>
            {expanded.has(prefix + entry.name) && (loading.has(prefix + entry.name)
              ? <div className="files-status" style={{ paddingLeft: 8 + (depth + 1) * 14 }}>加载中…</div>
              : renderDir(prefix + entry.name, depth + 1))}
          </div>
        : <button type="button" key={entry.name} className="files-row files-file" style={{ paddingLeft: 8 + depth * 14 + 16 }} title={`${prefix}${entry.name}`} onClick={() => { openWorkspacePreview({ taskId, workdir, path: prefix + entry.name, dockRootId }); onPreview?.() }}>
            {entryFileIcon(entry.name)}<span className="files-name">{entry.name}</span>
          </button>)}
      {truncated && <div className="files-status" style={{ paddingLeft: 8 + depth * 14 }}>目录条目过多，仅显示前 500 项</div>}
    </>
  }
  const rootEntries = cache.get('')?.entries
  return <div className="files-pane" aria-label="工作区文件树">
    <div className="files-head"><FolderOpen size={13} aria-hidden="true" /><span className="files-root mono" title={workdir}>{rootName}</span>
      <button type="button" className="icon-btn files-refresh" title="刷新文件树" aria-label="刷新文件树" onClick={reset}><RefreshCw size={12} aria-hidden="true" /></button>
    </div>
    <div className="files-tree" role="tree" aria-label={rootName}>
      {!rootEntries && !errors.has('') && <div className="files-status">加载中…</div>}
      {rootEntries && rootEntries.length === 0 && <div className="files-status">空目录</div>}
      {renderDir('', 0)}
    </div>
  </div>
})

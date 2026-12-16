import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { workspaceReadFile } from '../api'
import { CodeViewer } from './CodeViewer'

type Preview =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'text'; content: string }
  | { kind: 'image'; url: string; mime: string; size: number }

export function WorkspacePreview({ workdir, path, line, reclaimed }: { workdir: string; path: string; line?: number; reclaimed?: boolean }) {
  const [version, setVersion] = useState(0)
  const [preview, setPreview] = useState<Preview>({ kind: 'loading' })
  const [zoom, setZoom] = useState<number | null>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null)
  useEffect(() => {
    let cancelled = false
    let url: string | undefined
    setPreview({ kind: 'loading' })
    setZoom(null)
    setDimensions(null)
    void workspaceReadFile(workdir, path).then((result) => {
      if (cancelled) return
      if (!result.ok) { setPreview({ kind: 'error', message: result.error || '读取失败' }); return }
      if (result.image) {
        const decoded = atob(result.image.base64)
        const bytes = new Uint8Array(decoded.length)
        for (let index = 0; index < decoded.length; index++) bytes[index] = decoded.charCodeAt(index)
        url = URL.createObjectURL(new Blob([bytes], { type: result.image.mime }))
        setPreview({ kind: 'image', url, mime: result.image.mime, size: result.size ?? bytes.length })
      } else if (result.code === 'binary') setPreview({ kind: 'error', message: '此二进制文件不支持预览。' })
      else setPreview({ kind: 'text', content: result.content ?? '' })
    }).catch((error: unknown) => { if (!cancelled) setPreview({ kind: 'error', message: error instanceof Error ? error.message : '读取失败' }) })
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url) }
  }, [workdir, path, version])

  const refresh = () => setVersion((value) => value + 1)
  const adjust = (factor: number) => {
    const image = imageRef.current
    const fit = image?.naturalWidth && image.naturalHeight ? Math.min(image.clientWidth / image.naturalWidth, image.clientHeight / image.naturalHeight) : 1
    setZoom((value) => Math.max(0.01, Math.min(8, (value ?? fit) * factor)))
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (preview.kind !== 'image' || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.key === '+' || event.key === '=') { event.preventDefault(); adjust(1.25) }
    if (event.key === '-') { event.preventDefault(); adjust(0.8) }
    if (event.key === '0') { event.preventDefault(); setZoom(null) }
  }
  return <section className="workspace-preview" aria-label={`${path} 只读预览`} onKeyDown={onKeyDown}>
    <header className="workspace-preview-bar">
      <span className="workspace-preview-path" title={`${workdir}/${path}`}>{reclaimed ? '主仓库 · ' : ''}{path}</span>
      {preview.kind === 'image' && <div className="workspace-preview-controls">
        <button type="button" onClick={() => adjust(0.8)} aria-label="缩小图片">−</button>
        <button type="button" aria-label="原始尺寸" title="恢复原始尺寸" onClick={() => setZoom(1)}>{zoom === null ? '原图' : `${Math.round(zoom * 100)}%`}</button>
        <button type="button" onClick={() => adjust(1.25)} aria-label="放大图片">+</button>
        <button type="button" aria-pressed={zoom === null} onClick={() => setZoom(null)}>适应</button>
      </div>}
      <button type="button" onClick={refresh} title="重新读取文件">刷新</button>
    </header>
    {preview.kind === 'loading' && <div className="workspace-preview-message" role="status">正在读取…</div>}
    {preview.kind === 'error' && <div className="workspace-preview-message" role="alert">{preview.message} <button type="button" onClick={refresh}>重试</button></div>}
    {preview.kind === 'text' && <CodeViewer file={path} content={preview.content} initialLine={line} />}
    {preview.kind === 'image' && <>
      <div className="workspace-preview-canvas" tabIndex={0} aria-label="图片预览，使用加减键缩放，0 适应">
        <img ref={imageRef} src={preview.url} alt={path} style={zoom === null ? undefined : { width: dimensions ? dimensions.width * zoom : undefined, maxWidth: 'none', maxHeight: 'none' }} onLoad={(event) => setDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })} onError={() => { URL.revokeObjectURL(preview.url); setPreview({ kind: 'error', message: '图片无法解码。' }) }} />
      </div>
      <footer className="workspace-preview-status"><span>{preview.mime.slice(6).toUpperCase()}{dimensions ? ` · ${dimensions.width} × ${dimensions.height}` : ''}</span><span>{(preview.size / 1024).toFixed(1)} KB</span></footer>
    </>}
  </section>
}

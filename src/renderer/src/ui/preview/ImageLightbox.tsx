import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type WheelEvent } from 'react'
import { ChevronLeft, ChevronRight, Grid2x2, Moon, RotateCcw, RotateCw, Sun } from 'lucide-react'
import { formatFileSize } from '../../../../shared/preview'

type BackdropMode = 'checker' | 'dark' | 'light'

export function ImageLightbox({
  src,
  alt,
  mime,
  size,
  siblings,
  currentPath,
  onSelectSibling
}: {
  src: string
  alt: string
  mime: string
  size?: number
  siblings?: string[]
  currentPath?: string
  onSelectSibling?: (nextPath: string) => void
}) {
  const [zoom, setZoom] = useState<number | null>(null)
  const [rotation, setRotation] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [backdrop, setBackdrop] = useState<BackdropMode>('checker')
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const imageRef = useRef<HTMLImageElement>(null)
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)

  useEffect(() => {
    setZoom(null)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
    setDimensions(null)
    setFailed(false)
  }, [src])

  const fitRatio = () => {
    const img = imageRef.current
    if (!img || !img.naturalWidth || !img.naturalHeight) return 1
    return Math.min(img.clientWidth / img.naturalWidth, img.clientHeight / img.naturalHeight)
  }

  const adjust = (factor: number) => {
    setZoom((prev) => Math.max(0.05, Math.min(12, (prev ?? fitRatio()) * factor)))
  }

  const resetView = () => {
    setZoom(null)
    setRotation(0)
    setOffset({ x: 0, y: 0 })
  }

  const siblingIndex = siblings && currentPath ? siblings.indexOf(currentPath) : -1
  const canPrev = siblingIndex > 0 && Boolean(onSelectSibling)
  const canNext = Boolean(siblings && siblingIndex >= 0 && siblingIndex < siblings.length - 1 && onSelectSibling)

  const goPrev = () => {
    if (canPrev && siblings && onSelectSibling) onSelectSibling(siblings[siblingIndex - 1])
  }
  const goNext = () => {
    if (canNext && siblings && onSelectSibling) onSelectSibling(siblings[siblingIndex + 1])
  }

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey && zoom === null) return
    event.preventDefault()
    adjust(event.deltaY < 0 ? 1.15 : 1 / 1.15)
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragRef.current = { startX: event.clientX, startY: event.clientY, origX: offset.x, origY: offset.y }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current
    if (!d) return
    setOffset({ x: d.origX + (event.clientX - d.startX), y: d.origY + (event.clientY - d.startY) })
  }

  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    if (event.key === '+' || event.key === '=') { event.preventDefault(); adjust(1.25) }
    else if (event.key === '-') { event.preventDefault(); adjust(0.8) }
    else if (event.key === '0') { event.preventDefault(); resetView() }
    else if (event.key === 'r' || event.key === 'R') { event.preventDefault(); setRotation((r) => (r + 90) % 360) }
    else if (event.key === 'ArrowLeft') { event.preventDefault(); goPrev() }
    else if (event.key === 'ArrowRight') { event.preventDefault(); goNext() }
  }

  const formatLabel = mime.startsWith('image/')
    ? mime.slice(6).replace(/\+xml$/i, '').toUpperCase()
    : 'IMAGE'

  const transformParts: string[] = []
  if (offset.x !== 0 || offset.y !== 0) transformParts.push(`translate(${offset.x}px, ${offset.y}px)`)
  if (rotation !== 0) transformParts.push(`rotate(${rotation}deg)`)

  return (
    <div className="pv-img-root">
      <div className="pv-subbar pv-img-bar">
        <div className="workspace-preview-controls">
          <button type="button" onClick={() => adjust(0.8)} aria-label="缩小图片" title="缩小（-）">−</button>
          <button type="button" aria-label="原始尺寸" title="恢复 100% 原图" onClick={() => { setZoom(1); setOffset({ x: 0, y: 0 }) }}>
            {zoom === null ? '原图' : `${Math.round(zoom * 100)}%`}
          </button>
          <button type="button" onClick={() => adjust(1.25)} aria-label="放大图片" title="放大（+）">+</button>
          <button type="button" aria-pressed={zoom === null} onClick={resetView} title="适应窗口（0）">适应</button>
        </div>
        <div className="workspace-preview-controls">
          <button type="button" onClick={() => setRotation((r) => (r + 270) % 360)} title="逆时针旋转 90°" aria-label="逆时针旋转">
            <RotateCcw size={12} aria-hidden="true" />
          </button>
          <button type="button" onClick={() => setRotation((r) => (r + 90) % 360)} title="顺时针旋转 90°（R）" aria-label="顺时针旋转">
            <RotateCw size={12} aria-hidden="true" />
          </button>
        </div>
        <div className="workspace-preview-controls" role="group" aria-label="画布底色">
          <button type="button" aria-pressed={backdrop === 'checker'} onClick={() => setBackdrop('checker')} title="透明棋盘格底" aria-label="透明棋盘格底"><Grid2x2 size={12} aria-hidden="true" /></button>
          <button type="button" aria-pressed={backdrop === 'dark'} onClick={() => setBackdrop('dark')} title="深色底" aria-label="深色底"><Moon size={12} aria-hidden="true" /></button>
          <button type="button" aria-pressed={backdrop === 'light'} onClick={() => setBackdrop('light')} title="浅色底" aria-label="浅色底"><Sun size={12} aria-hidden="true" /></button>
        </div>
        {siblings && siblings.length > 1 && siblingIndex >= 0 && (
          <div className="workspace-preview-controls pv-img-nav">
            <button type="button" disabled={!canPrev} onClick={goPrev} title="上一张图片（←）" aria-label="上一张图片"><ChevronLeft size={13} aria-hidden="true" /></button>
            <span className="pv-img-counter">{siblingIndex + 1}/{siblings.length}</span>
            <button type="button" disabled={!canNext} onClick={goNext} title="下一张图片（→）" aria-label="下一张图片"><ChevronRight size={13} aria-hidden="true" /></button>
          </div>
        )}
      </div>

      {failed ? (
        <div className="workspace-preview-message" role="alert">图片无法解码或已损坏。</div>
      ) : (
        <div
          className={`workspace-preview-canvas is-backdrop-${backdrop}`}
          tabIndex={0}
          aria-label="图片预览，使用加减键缩放，0 适应，R 旋转，方向键切换同目录图片"
          onKeyDown={onKeyDown}
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        >
          <img
            ref={imageRef}
            src={src}
            alt={alt}
            draggable={false}
            style={{
              ...(zoom === null ? {} : { width: dimensions ? dimensions.width * zoom : undefined, maxWidth: 'none', maxHeight: 'none' }),
              ...(transformParts.length ? { transform: transformParts.join(' ') } : {})
            }}
            onLoad={(event) => {
              setDimensions({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight
              })
            }}
            onError={() => setFailed(true)}
          />
        </div>
      )}

      <footer className="workspace-preview-status">
        <span>
          {formatLabel}
          {dimensions && dimensions.width > 0 ? ` · ${dimensions.width} × ${dimensions.height}` : ''}
          {rotation !== 0 ? ` · ${rotation}°` : ''}
        </span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}

import { useRef, useState } from 'react'
import { FileText, Film, Music } from 'lucide-react'
import { formatFileSize } from '../../../../shared/preview'

const RATES = [0.75, 1, 1.25, 1.5, 2]

export function PdfPreviewPane({
  url,
  title,
  size
}: {
  url: string
  title: string
  size?: number
}) {
  return (
    <div className="pv-pdf-root">
      <iframe
        className="pv-pdf-frame"
        src={`${url}#toolbar=1&navpanes=1`}
        title={title}
      />
      <footer className="workspace-preview-status">
        <span className="pv-status-inline"><FileText size={12} aria-hidden="true" /> Chromium 原生 PDF 阅读器 · 支持缩放/分页/搜索/打印</span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}

export function MediaPreviewPane({
  kind,
  url,
  name,
  mime,
  size
}: {
  kind: 'video' | 'audio'
  url: string
  name: string
  mime?: string
  size?: number
}) {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null)
  const [rate, setRate] = useState(1)
  const [meta, setMeta] = useState<{ duration?: number; width?: number; height?: number }>({})
  const [error, setError] = useState(false)

  const applyRate = (next: number) => {
    setRate(next)
    if (mediaRef.current) mediaRef.current.playbackRate = next
  }

  const fmtDuration = (sec?: number) => {
    if (!sec || !Number.isFinite(sec)) return ''
    const m = Math.floor(sec / 60)
    const s = Math.floor(sec % 60)
    return `${m}:${String(s).padStart(2, '0')}`
  }

  return (
    <div className="pv-media-root">
      <div className="pv-subbar">
        <span className="pv-status-inline">
          {kind === 'video' ? <Film size={12} aria-hidden="true" /> : <Music size={12} aria-hidden="true" />}
          <span>倍速</span>
        </span>
        <div className="workspace-preview-controls">
          {RATES.map((r) => (
            <button key={r} type="button" aria-pressed={rate === r} onClick={() => applyRate(r)}>
              {r}x
            </button>
          ))}
        </div>
      </div>

      <div className="pv-media-stage">
        {error ? (
          <div className="workspace-preview-message" role="alert">
            浏览器内置解码器暂不支持此媒体编码（{mime || name}），可点击右上角「用系统默认应用打开」。
          </div>
        ) : kind === 'video' ? (
          <video
            ref={(el) => { mediaRef.current = el }}
            className="pv-video"
            src={url}
            controls
            preload="metadata"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget
              setMeta({ duration: v.duration, width: v.videoWidth, height: v.videoHeight })
            }}
            onError={() => setError(true)}
          />
        ) : (
          <div className="pv-audio-card">
            <div className="pv-audio-icon" aria-hidden="true"><Music size={34} /></div>
            <div className="pv-audio-name">{name}</div>
            <audio
              ref={(el) => { mediaRef.current = el }}
              className="pv-audio"
              src={url}
              controls
              preload="metadata"
              onLoadedMetadata={(e) => setMeta({ duration: e.currentTarget.duration })}
              onError={() => setError(true)}
            />
          </div>
        )}
      </div>

      <footer className="workspace-preview-status">
        <span>
          {kind === 'video' ? '视频流式播放 (HTTP 206)' : '音频流式播放 (HTTP 206)'}
          {meta.width && meta.height ? ` · ${meta.width} × ${meta.height}` : ''}
          {meta.duration ? ` · ${fmtDuration(meta.duration)}` : ''}
        </span>
        <span>{formatFileSize(size)}</span>
      </footer>
    </div>
  )
}

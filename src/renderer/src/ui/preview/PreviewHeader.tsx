import { ExternalLink, FolderOpen, Maximize2, Minimize2, Play, RefreshCw, SquareArrowOutUpRight } from 'lucide-react'
import type { ReactNode } from 'react'

export type PreviewBadgeTone = 'web' | 'doc' | 'media' | 'code'

export interface PreviewModeOption {
  id: string
  label: string
}

export interface PreviewHeaderProps {
  badge: string
  tone?: PreviewBadgeTone
  pathLabel: string
  pathTitle?: string
  reclaimed?: boolean
  modes?: PreviewModeOption[]
  activeMode?: string
  onModeChange?: (mode: string) => void
  changedNotice?: boolean
  onRefresh?: () => void
  onReveal?: () => void
  onOpenExternal?: () => void
  onPopout?: () => void
  popoutLabel?: string
  fullscreen?: boolean
  onToggleFullscreen?: () => void
  onToggleDevServer?: () => void
  devServerRunning?: boolean
  extraControls?: ReactNode
}

export function PreviewHeader({
  badge,
  tone = 'code',
  pathLabel,
  pathTitle,
  reclaimed,
  modes,
  activeMode,
  onModeChange,
  changedNotice,
  onRefresh,
  onReveal,
  onOpenExternal,
  onPopout,
  popoutLabel = '独立窗口打开',
  fullscreen,
  onToggleFullscreen,
  onToggleDevServer,
  devServerRunning,
  extraControls
}: PreviewHeaderProps) {
  return (
    <header className="workspace-preview-bar pv-header">
      <span className={`pv-badge is-${tone}`}>{badge}</span>
      <span className="workspace-preview-path" title={pathTitle ?? pathLabel}>
        {reclaimed ? '主仓库 · ' : ''}{pathLabel}
      </span>
      {changedNotice && onRefresh && (
        <button type="button" className="pv-changed-pill" onClick={onRefresh} title="磁盘文件已更新，点击刷新">
          文件已更新 · 刷新
        </button>
      )}
      {modes && modes.length > 1 && onModeChange && (
        <div className="pv-seg" role="group" aria-label="预览模式切换">
          {modes.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={activeMode === m.id}
              onClick={() => onModeChange(m.id)}
            >
              {m.label}
            </button>
          ))}
        </div>
      )}
      {extraControls}
      <div className="pv-actions">
        {onToggleDevServer && (
          <button
            type="button"
            className={devServerRunning ? 'pv-dev-live' : undefined}
            onClick={onToggleDevServer}
            title={devServerRunning ? '查看运行中的项目 Dev Server' : '探测并启动前端项目 Dev Server 实时编译预览'}
          >
            <Play size={12} aria-hidden="true" />
            <span>{devServerRunning ? 'Dev 运行中' : 'Dev Server'}</span>
          </button>
        )}
        {onRefresh && (
          <button type="button" onClick={onRefresh} title="刷新预览" aria-label="刷新">
            <RefreshCw size={13} aria-hidden="true" />
          </button>
        )}
        {onReveal && (
          <button type="button" onClick={onReveal} title="在文件夹中定位" aria-label="在文件夹中定位">
            <FolderOpen size={13} aria-hidden="true" />
          </button>
        )}
        {onOpenExternal && (
          <button type="button" onClick={onOpenExternal} title="用系统默认应用打开" aria-label="用系统默认应用打开">
            <ExternalLink size={13} aria-hidden="true" />
          </button>
        )}
        {onPopout && (
          <button type="button" onClick={onPopout} title={popoutLabel} aria-label={popoutLabel}>
            <SquareArrowOutUpRight size={13} aria-hidden="true" />
          </button>
        )}
        {onToggleFullscreen && (
          <button
            type="button"
            aria-pressed={Boolean(fullscreen)}
            onClick={onToggleFullscreen}
            title={fullscreen ? '退出全屏（Esc）' : '全屏展开预览'}
            aria-label={fullscreen ? '退出全屏' : '全屏展开'}
          >
            {fullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
          </button>
        )}
      </div>
    </header>
  )
}

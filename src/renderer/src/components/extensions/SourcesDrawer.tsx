/**
 * SourcesDrawer：页头独立「扩展源」按钮滑出的扩展源管理抽屉，
 * 完整复用 SourceManager 的精选目录、自定义源添加、浏览、注册市场、同步与移除能力。
 */
import { useRef } from 'react'
import { Globe, X } from 'lucide-react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { SourceManager } from './sources/SourceManager'

export function SourcesDrawer({
  open,
  onClose,
  onChanged
}: {
  open: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const drawerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'sources-drawer',
    trap: true,
    layerRef: drawerRef
  })

  if (!open) return null

  return (
    <div
      className="ch-drawer-backdrop"
      data-sources-drawer
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <aside ref={drawerRef} className="ch-drawer is-wide" role="dialog" aria-modal="true" aria-label="扩展源与仓库管理">
        <div className="ch-drawer-head">
          <div className="ch-drawer-head-copy">
            <div className="ch-drawer-title">
              <Globe size={15} className="ch-accent-icon" aria-hidden="true" />
              <strong>扩展源与仓库管理</strong>
            </div>
            <div className="ch-drawer-sub">统一服务于技能在线发现与 Claude / ZCode 插件市场</div>
          </div>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭抽屉">
            <X size={14} />
          </button>
        </div>
        <div className="ch-drawer-body">
          <SourceManager onAssetsChanged={onChanged} />
        </div>
      </aside>
    </div>
  )
}

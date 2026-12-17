/**
 * CliAdvancedDrawer：诚实收拢「仅适用于特定底层 CLI」的高级能力抽屉（Hooks / 插件），
 * 顶部明确告知适用 CLI 范围，内部完整保留 HooksTab 与 PluginsTab 全部既有功能与读状态容错。
 */
import { useEffect, useRef, useState } from 'react'
import { Info, Puzzle, Webhook, X } from 'lucide-react'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { HooksTab } from './hooks/HooksTab'
import { PluginsTab } from './plugins/PluginsTab'

export type CliAdvancedTab = 'hooks' | 'plugins'

export function CliAdvancedDrawer({
  open,
  initialTab = 'hooks',
  onClose
}: {
  open: boolean
  initialTab?: CliAdvancedTab
  onClose: () => void
}) {
  const [tab, setTab] = useState<CliAdvancedTab>(initialTab)
  useEffect(() => { if (open) setTab(initialTab) }, [open, initialTab])
  const drawerRef = useRef<HTMLDivElement>(null)
  useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'cli-advanced-drawer',
    trap: true,
    layerRef: drawerRef
  })

  if (!open) return null

  return (
    <div
      className="ch-drawer-backdrop"
      data-cli-advanced-drawer
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <aside ref={drawerRef} className="ch-drawer is-wide" role="dialog" aria-modal="true" aria-label="CLI 高级管理 · Hooks 与插件">
        <div className="ch-drawer-head">
          <div className="ch-drawer-head-copy">
            <div className="ch-drawer-title">
              <strong>CLI 高级管理 · Hooks / 插件</strong>
            </div>
            <div className="ch-drawer-sub">将特定 CLI 专属的事件钩子与插件机制收拢于此，不干扰主画布 6 后端能力矩阵</div>
          </div>
          <button type="button" className="btn ghost ch-btn-xs" onClick={onClose} aria-label="关闭抽屉">
            <X size={14} />
          </button>
        </div>

        <div className="ch-adv-scope-bar">
          <Info size={14} aria-hidden="true" />
          <span>
            适用范围明示：<b>Hooks</b> 仅适用于 Claude Code 与 ZCode；<b>插件装卸与启停</b> 仅适用于 Claude Code（ZCode / Codex 仅支持本地插件只读盘点）。其余后端暂无对应全局配置。
          </span>
        </div>

        <div className="ch-adv-tabs" role="tablist" aria-label="CLI 高级管理分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'hooks'}
            className={`ch-adv-tab ${tab === 'hooks' ? 'active' : ''}`}
            onClick={() => setTab('hooks')}
          >
            <Webhook size={14} />
            <span>Hooks（事件命令）</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'plugins'}
            className={`ch-adv-tab ${tab === 'plugins' ? 'active' : ''}`}
            onClick={() => setTab('plugins')}
          >
            <Puzzle size={14} />
            <span>插件盘点与装卸</span>
          </button>
        </div>

        <div className="ch-drawer-body">
          {tab === 'hooks' ? <HooksTab /> : <PluginsTab />}
        </div>
      </aside>
    </div>
  )
}

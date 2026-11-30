import { useEffect, useState } from 'react'
import { WorkspaceContextPanel, type WorkspaceContextTab } from './WorkspaceContextPanel'

export type WorkspaceDrawerTab = WorkspaceContextTab

/** 兼容抽屉外壳：复用 WorkspaceContextPanel 渲染，供外部调用方打开工作区规则与避坑记忆。 */
export function WorkspaceMemoryDrawer({
  open,
  dir,
  initialTab = 'memory',
  onClose,
  onChanged
}: {
  open: boolean
  dir: string
  initialTab?: WorkspaceDrawerTab
  onClose: () => void
  onChanged?: () => void
}) {
  const [tab, setTab] = useState<WorkspaceContextTab>(initialTab)
  useEffect(() => {
    if (open) setTab(initialTab)
  }, [open, initialTab])

  if (!open) return null

  return (
    <div
      className="overlay wm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="工作区规则与避坑记忆"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <WorkspaceContextPanel
        dir={dir}
        tab={tab}
        onTabChange={setTab}
        onChanged={onChanged}
        onClose={onClose}
        mode="drawer"
      />
    </div>
  )
}

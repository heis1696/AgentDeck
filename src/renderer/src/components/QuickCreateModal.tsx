import { Plus, X } from 'lucide-react'
import type { Task } from '../../../shared/types'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { WorkspaceView } from './WorkspaceView'

export interface QuickCreateModalProps {
  open: boolean
  onClose: () => void
  onCreated: (task: Task) => void
  workspaceDir: string
  recentWorkspaces: string[]
  contextTick: number
  onPickWorkspace: () => void
  onChooseWorkspace: (dir: string) => void
  onOpenWorkspaces: (tab?: 'rules' | 'memory') => void
}

/**
 * 全局快捷新建弹窗（Ctrl+N / 图标轨 + / 页签条 + / 看板 +）：
 * 复用 WorkspaceView 完整创建链路（普通任务 / 目标模式 / 团队会议 + 动态分诊），
 * 让用户无需离开当前工作台或看板即可发起新 Issue。
 */
export function QuickCreateModal({
  open,
  onClose,
  onCreated,
  workspaceDir,
  recentWorkspaces,
  contextTick,
  onPickWorkspace,
  onChooseWorkspace,
  onOpenWorkspaces
}: QuickCreateModalProps) {
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'quick-create',
    trap: true,
    closeOnOutside: true
  })

  if (!open) return null

  return (
    <div
      className="qc-overlay"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={layerRef}
        className="qc-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="快捷新建任务"
      >
        <div className="qc-dialog-head">
          <span className="qc-dialog-title">
            <Plus size={15} aria-hidden="true" />
            <strong>新建任务 / 目标 / 会议</strong>
          </span>
          <button type="button" className="icon-btn qc-dialog-close" onClick={onClose} title="关闭（Esc）" aria-label="关闭新建弹窗">
            <X size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="qc-dialog-body">
          <WorkspaceView
            onCreated={(task) => {
              onClose()
              onCreated(task)
            }}
            workspaceDir={workspaceDir}
            recentWorkspaces={recentWorkspaces}
            contextTick={contextTick}
            onPickWorkspace={onPickWorkspace}
            onChooseWorkspace={onChooseWorkspace}
            onOpenWorkspaces={onOpenWorkspaces}
          />
        </div>
      </div>
    </div>
  )
}

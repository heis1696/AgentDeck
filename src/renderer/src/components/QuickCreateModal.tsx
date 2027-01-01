import { useLayoutEffect, useRef } from 'react'
import type { FirstIssue } from './onboarding/steps'
import type { Task } from '../../../shared/types'
import { useInteractionLayer } from '../hooks/useInteractionLayer'
import { interactionLayers } from '../ui/interaction-layer'
import { WorkspaceView } from './WorkspaceView'

export interface QuickCreateModalProps {
  open: boolean
  firstIssue?: FirstIssue
  preferredLeaderId?: string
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
export function QuickCreateModal(props: QuickCreateModalProps) {
  return props.open ? <OpenQuickCreateModal {...props} /> : null
}

function OpenQuickCreateModal({
  open,
  firstIssue,
  preferredLeaderId,
  onClose,
  onCreated,
  workspaceDir,
  recentWorkspaces,
  contextTick,
  onPickWorkspace,
  onChooseWorkspace,
  onOpenWorkspaces
}: QuickCreateModalProps) {
  const backdropPressRef = useRef(false)
  const layerRef = useInteractionLayer<HTMLDivElement>({
    open,
    onClose,
    kind: 'modal',
    name: 'quick-create',
    trap: true
  })

  // 旧请求可能在重新开窗后才完成，只允许当前窗口关闭自己。
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  return (
    <div
      ref={layerRef}
      className="qc-overlay"
      role="presentation"
      onMouseDown={(event) => {
        // 仅当起手按在空白遮罩且当前处于最上层（没有嵌套下拉/TriageBar 展开）时才允许本次点击关窗
        backdropPressRef.current = event.target === event.currentTarget && interactionLayers.topName() === 'quick-create'
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && backdropPressRef.current) onClose()
        backdropPressRef.current = false
      }}
    >
      <div
        className="qc-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="quick-create-title"
      >
        <WorkspaceView
          variant="modal"
          firstIssue={firstIssue}
          preferredLeaderId={preferredLeaderId}
          onClose={onClose}
          onCreated={(task) => {
            if (mounted.current) onClose()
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
  )
}

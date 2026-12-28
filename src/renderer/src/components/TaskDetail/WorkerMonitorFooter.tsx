// 检视子单 / 会诊成员时的底部操作栏。
import { FileCode2 } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import type { MissionTreeNode } from '../task/missionTreeModel'
import type { DrawerTab } from '../task/RightDrawer'

interface WorkerMonitorFooterProps {
  isMemberView: boolean
  focusedTask: Task
  handleFocusNode: (nodeId: string) => void
  focusedNode: MissionTreeNode | null
  rootId: string
  openDrawer: (next: DrawerTab) => void
  setInterruptOpen: (next: boolean) => void
}

export function WorkerMonitorFooter({
  isMemberView, focusedTask, handleFocusNode, focusedNode, rootId, openDrawer, setInterruptOpen
}: WorkerMonitorFooterProps) {
  return (
    <footer className="wb-worker-monitor">
      <div className="wb-worker-monitor-info">
        <span>{isMemberView ? '正在检视脑内会议专家发言实况' : focusedTask.investigation ? '正在检视只读调查子任务对话（共享工作区 · 不改文件）' : '正在检视派单子任务对话'}</span>
        {focusedTask.worktree?.path && <span className="mono">{focusedTask.worktree.branch}</span>}
      </div>
      <div className="wb-worker-monitor-actions">
        <button
          type="button"
          className="btn mini"
          onClick={() => handleFocusNode(focusedNode?.parentId ?? rootId)}
        >
          返回上级
        </button>
        <button type="button" className="btn mini" onClick={() => openDrawer('files')}>
          <FileCode2 size={12} aria-hidden="true" /> 查看改动
        </button>
        {focusedTask.status === 'running' && (
          <button type="button" className="btn mini danger" onClick={() => setInterruptOpen(true)}>
            打断此子单
          </button>
        )}
      </div>
    </footer>
  )
}

// 顶栏右半：唯一互斥主动作 + 分组更多菜单。
import type { ReactNode, RefObject } from 'react'
import { Copy, Play, RotateCcw, Square } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import type { ConsultRecord } from '../../../../shared/consult'
import type { InnerCouncilRecord } from '../../../../shared/inner-council'
import type { Meeting } from '../../../../shared/meeting'
import { isParkedQueued } from '../../labels'
import { ActionMenu, type ActionMenuItem } from '../task/ActionMenu'

interface StageActionsProps {
  focusedNodeId: string
  activeCouncil: InnerCouncilRecord | null
  activeConsult: ConsultRecord | null
  activeMeeting: Meeting | null
  focusedTask: Task
  handleStartTask: (target: Task) => Promise<void>
  interruptBusy: boolean
  setInterruptOpen: (next: boolean) => void
  stopRootTask: () => Promise<void>
  handleRetryTask: (target: Task) => Promise<void>
  copyResultText: () => void
  moreActions: ActionMenuItem[]
  /** 更多菜单触发器：菜单拉起的弹窗关闭后归还焦点 */
  moreMenuTriggerRef?: RefObject<HTMLButtonElement>
}

export function StageActions({
  focusedNodeId, activeCouncil, activeConsult, activeMeeting, focusedTask, handleStartTask, interruptBusy, setInterruptOpen, stopRootTask, handleRetryTask, copyResultText, moreActions, moreMenuTriggerRef
}: StageActionsProps) {
  const primaryButton = (tone: string, label: string, title: string, icon: ReactNode, onClick: () => void, disabled?: boolean) => (
    <button type="button" className={`btn mini${tone} wb-primary-act`} disabled={disabled} onClick={onClick} aria-label={label} title={title}>
      {icon}
      <span className="wb-primary-act-label">{label}</span>
    </button>
  )
  // 互斥优先级：启动 > 停止 > 重试 > 复制结果，至多渲染一个
  const renderPrimary = () => {
    if (focusedNodeId === 'goal' || activeCouncil || activeConsult || activeMeeting) return null
    if (isParkedQueued(focusedTask)) {
      return primaryButton(' primary', '启动执行', '启动执行', <Play size={12} aria-hidden="true" />, () => { void handleStartTask(focusedTask) })
    }
    if (focusedTask.status === 'running') {
      return primaryButton(' danger', interruptBusy ? '停止中…' : '停止', '停止当前运行', <Square size={12} aria-hidden="true" />,
        () => { if (focusedTask.parentTaskId) setInterruptOpen(true); else void stopRootTask() }, interruptBusy)
    }
    if (focusedTask.status === 'failed' || focusedTask.status === 'cancelled') {
      return primaryButton('', '重试', '重试此任务', <RotateCcw size={12} aria-hidden="true" />, () => { void handleRetryTask(focusedTask) })
    }
    if (focusedTask.result) {
      return primaryButton('', '复制结果', '复制最终结果与当前 Git 摘要', <Copy size={12} aria-hidden="true" />, copyResultText)
    }
    return null
  }

  return (
    <div className="wb-stage-actions">
      {renderPrimary()}
      <ActionMenu items={moreActions} triggerRef={moreMenuTriggerRef} />
    </div>
  )
}

// 顶栏右半：驾驶舱信息带（队长徽章 + 分支/改动胶囊）+ 唯一互斥主动作 + 分组更多菜单。
import type { ReactNode, RefObject } from 'react'
import { Copy, FolderGit2, GitBranch, Play, RotateCcw, Square } from 'lucide-react'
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
  /** 驾驶舱信息带总开关（与派单/会诊等上下文可见性一致） */
  showTaskContext?: boolean
  agentName?: string
  agentColor?: string
  agentModel?: string
  branchName?: string
  workspaceLabel?: string
  diffTotal?: number
  onOpenFiles?: () => void
  onOpenProps?: () => void
}

export function StageActions({
  focusedNodeId, activeCouncil, activeConsult, activeMeeting, focusedTask, handleStartTask, interruptBusy, setInterruptOpen, stopRootTask, handleRetryTask, copyResultText, moreActions, moreMenuTriggerRef,
  showTaskContext, agentName, agentColor, agentModel, branchName, workspaceLabel, diffTotal, onOpenFiles, onOpenProps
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
  const hasDiff = (diffTotal ?? 0) > 0
  const showCockpitMeta = Boolean(showTaskContext) && Boolean(agentName || branchName || workspaceLabel || hasDiff)
  const branchChipTitle = [
    branchName ? `当前分支 ${branchName}` : workspaceLabel ? `工作区 ${workspaceLabel}` : '文件改动',
    hasDiff ? `${diffTotal} 个文件有改动` : '',
    '点击打开文件抽屉'
  ].filter(Boolean).join(' · ')

  return (
    <div className="wb-stage-actions">
      {showCockpitMeta && (
        <>
          <div className="wb-cockpit-meta">
            {agentName && (
              <button
                type="button"
                className="wb-captain-chip"
                onClick={onOpenProps}
                title={`当前执行队长：${agentName}${agentModel ? ` · ${agentModel}` : ''}（点击打开属性抽屉）`}
              >
                <span className="wb-captain-dot" style={agentColor ? { background: agentColor } : undefined} aria-hidden="true" />
                <span className="wb-captain-name">{agentName}</span>
                {agentModel && (
                  <>
                    <span className="wb-captain-sep" aria-hidden="true">·</span>
                    <span className="wb-captain-model">{agentModel}</span>
                  </>
                )}
              </button>
            )}
            {(branchName || workspaceLabel || hasDiff) && (
              <button type="button" className={`wb-branch-chip${hasDiff ? ' has-diff' : ''}`} onClick={onOpenFiles} title={branchChipTitle}>
                {branchName ? <GitBranch size={11} aria-hidden="true" /> : <FolderGit2 size={11} aria-hidden="true" />}
                <span className="wb-branch-name">{branchName || workspaceLabel || '文件改动'}</span>
                {hasDiff && <span className="wb-branch-diff">{diffTotal}</span>}
              </button>
            )}
          </div>
          <span className="wb-head-divider" aria-hidden="true" />
        </>
      )}
      {renderPrimary()}
      <ActionMenu items={moreActions} triggerRef={moreMenuTriggerRef} />
    </div>
  )
}

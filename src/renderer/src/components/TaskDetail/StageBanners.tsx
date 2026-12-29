// 舞台横幅区：后台等待、权限审批、执行失败、接力后继与集成交付。
import { AlertTriangle, ArrowRight, FastForward, GitMerge } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { bridge } from '../../api'
import type { useTaskEvents } from '../../hooks/useTaskEvents'
import { taskDisplayStatusLabel } from '../../labels'
import { ui } from '../../ui/interaction-center'
import { previewDirectory } from '../../ui/openWorkspacePreview'
import { BackgroundWaitBanner } from '../task/BackgroundWaitBanner'
import { permissionKey } from '../../../../shared/permission'
import { PermissionPrompt } from '../task/PermissionPrompt'

type TaskEventsState = ReturnType<typeof useTaskEvents>

interface StageBannersProps {
  bgWait: Task['backgroundWait'] | null
  bgCompleteBusy: boolean
  handleCompleteBgWait: () => Promise<void>
  permission: TaskEventsState['permission']
  answerPermission: TaskEventsState['answerPermission']
  permissionBusy: TaskEventsState['permissionBusy']
  permissionCount: number
  permissionError: TaskEventsState['permissionError']
  permissionNotice: TaskEventsState['permissionNotice']
  showErrorBanner: boolean
  focusedTask: Task
  canTransferRoot: boolean
  setTransferOpen: (next: boolean) => void
  showHandoffSuccessorBanner: boolean
  handoffSuccessor: Task | null
  onSelect: (id: string) => void
  showIntegrationBanner: boolean
  currentIntegration: Task['integration']
  isIntegrationWarn: boolean
  canMergeToBase: boolean
  mergingToBase: boolean
  handleMergeToBase: () => Promise<void>
  mergeTargetLabel: string
  canOpenGitDelivery: boolean
  gitRepoDir: string
  rootTask: Task
}

export function StageBanners({
  bgWait, bgCompleteBusy, handleCompleteBgWait, permission, answerPermission, permissionBusy, permissionCount, permissionError, permissionNotice, showErrorBanner, focusedTask, canTransferRoot, setTransferOpen, showHandoffSuccessorBanner, handoffSuccessor, onSelect, showIntegrationBanner, currentIntegration, isIntegrationWarn, canMergeToBase, mergingToBase, handleMergeToBase, mergeTargetLabel, canOpenGitDelivery, gitRepoDir, rootTask
}: StageBannersProps) {
  return (
    <div className="wb-stage-banners">
      {bgWait && (
        <BackgroundWaitBanner wait={bgWait} busy={bgCompleteBusy} onCompleteNow={() => void handleCompleteBgWait()} />
      )}

      {permission && (
        <div className="wb-approval-strip">
          <PermissionPrompt key={permissionKey(permission)} permission={permission} onAnswer={answerPermission} busy={permissionBusy} />
          {permissionCount > 1 && <div className="wb-approval-msg">还有 {permissionCount - 1} 条待审批</div>}
          {permissionError && <div className="wb-approval-msg is-err">{permissionError}</div>}
          {permissionNotice && <div className="wb-approval-msg">{permissionNotice}</div>}
        </div>
      )}

      {showErrorBanner && (
        <div className="error-banner">
          <div className="error-head">
            <AlertTriangle size={14} className="error-icon" aria-hidden="true" />
            <span className="error-title">{focusedTask.failure?.title ?? '执行失败'}</span>
            {focusedTask.failure?.code && <span className="failure-code">{focusedTask.failure.code}</span>}
            {focusedTask.failure?.retryable && <span className="failure-retryable">可重试</span>}
            <button
              type="button"
              className="error-copy"
              onClick={() => {
                void navigator.clipboard?.writeText(focusedTask.error ?? '')
                ui.toast.success('错误原文已复制')
              }}
            >
              复制错误
            </button>
            {canTransferRoot && <button type="button" className="error-transfer-btn" onClick={() => setTransferOpen(true)}>转接其他队长…</button>}
          </div>
          {focusedTask.failure?.hint && <div className="error-hint">{focusedTask.failure.hint}</div>}
          <details className="failure-raw">
            <summary>错误原文</summary>
            <pre>{focusedTask.error}</pre>
          </details>
        </div>
      )}

      {showHandoffSuccessorBanner && handoffSuccessor && (
        <div className="handoff-successor-banner" role="status">
          <FastForward size={13} aria-hidden="true" />
          <span className="handoff-successor-text">
            {handoffSuccessor.transfer
              ? `已转接给 ${handoffSuccessor.transfer.toAgentName || handoffSuccessor.transfer.toBackend}（${taskDisplayStatusLabel(handoffSuccessor)}）`
              : handoffSuccessor.relayMode === 'context'
                ? `已同阶段换会话续做（${taskDisplayStatusLabel(handoffSuccessor)}）：${handoffSuccessor.title}`
                : `已接力到下一阶段（${taskDisplayStatusLabel(handoffSuccessor)}）：${handoffSuccessor.title}`}
          </span>
          <button
            type="button"
            className="btn mini handoff-successor-jump"
            onClick={() => onSelect(handoffSuccessor.id)}
          >
            <span>
              {handoffSuccessor.transfer
                ? '前往新队长执行'
                : handoffSuccessor.relayMode === 'context'
                  ? '前往新会话'
                  : '前往下一阶段'}
            </span>
            <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {showIntegrationBanner && currentIntegration?.note && (
        <div className={`integration-banner${isIntegrationWarn ? ' warn' : ''}`}>
          <GitMerge size={13} aria-hidden="true" />
          <span>{currentIntegration.note}</span>
          {canMergeToBase && (
            <button
              type="button"
              className="mini link"
              disabled={mergingToBase}
              onClick={() => void handleMergeToBase()}
            >
              {mergingToBase ? '应用中…' : `应用到 ${mergeTargetLabel} 工作区`}
            </button>
          )}
          {canOpenGitDelivery && (
            <button
              type="button"
              className="mini link"
              onClick={() => ui.openGit({
                dir: gitRepoDir,
                mode: 'integrations',
                focusTaskId: focusedTask.id,
                ...(currentIntegration.branch || currentIntegration.pendingBranches?.[0]
                  ? { focusBranch: currentIntegration.branch || currentIntegration.pendingBranches?.[0] }
                  : {})
              })}
            >
              在 Git 工作台处理
            </button>
          )}
          {currentIntegration.branch && (previewDirectory(focusedTask) || rootTask.workdir) && (
            <button
              type="button"
              className="mini link"
              onClick={() => void bridge.openPath(previewDirectory(focusedTask) || rootTask.workdir)}
            >
              打开仓库
            </button>
          )}
        </div>
      )}
    </div>
  )
}

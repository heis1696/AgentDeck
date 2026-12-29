// 顶栏左半：左树开关、Issue 编号胶囊、面包屑或标题重命名、接力胶囊与状态胶囊。
import { useEffect, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, BrainCircuit, Check, ChevronRight, PanelLeft, PanelLeftClose, Search, Target, Zap } from 'lucide-react'
import type { Task } from '../../../../shared/types'
import { suspendedDetailLabel } from '../../labels'
import { isComposingKey, ui } from '../../ui/interaction-center'
import type { findBreadcrumb, MissionTreeNode } from '../task/missionTreeModel'

interface StageCrumbBarProps {
  treeCollapsed: boolean
  hasTopology: boolean
  treeNodes: MissionTreeNode[]
  handleToggleTree: () => void
  focusedNodeId: string
  rootId: string
  handleFocusNode: (nodeId: string) => void
  isMemberView: boolean
  isChildView: boolean
  focusedTask: Task
  renaming: boolean
  renameInputRef: RefObject<HTMLInputElement>
  renameDraft: string
  setRenameDraft: (next: string) => void
  commitRename: (restoreFocus?: boolean) => Promise<void>
  cancelRename: () => void
  renameTriggerRef: RefObject<HTMLButtonElement>
  startRename: () => void
  rootTask: Task
  breadcrumb: ReturnType<typeof findBreadcrumb>
  showRelayPill: boolean
  relayConclusion: Task['relayConclusion']
  handleRelayPillClick: () => void
  relayStage: number
  totalStages?: number
  sessionIndex?: number
  totalSessions?: number
  handoffCount?: number
  relays: { length: number }
  statusTone: string
  statusLabel: string
  issueIdentifier?: string
}

export function StageCrumbBar({
  treeCollapsed, hasTopology, treeNodes, handleToggleTree, focusedNodeId, rootId, handleFocusNode, isMemberView, isChildView, focusedTask, renaming, renameInputRef, renameDraft, setRenameDraft, commitRename, cancelRename, renameTriggerRef, startRename, rootTask, breadcrumb, showRelayPill, relayConclusion, handleRelayPillClick, relayStage, totalStages, sessionIndex, totalSessions, handoffCount, relays, statusTone, statusLabel, issueIdentifier
}: StageCrumbBarProps) {
  const stageTotal = totalStages ?? Math.max(relayStage, relays.length)
  const sessionTotal = totalSessions ?? relays.length
  const conclusion = relayConclusion?.status
  const conclusionText = conclusion === 'all_done' ? '全部完工' : conclusion === 'paused' ? '已暂止' : conclusion === 'blocked' ? '受阻' : ''
  const relayPillTitle = [
    `第 ${relayStage} 阶段`,
    sessionIndex != null ? `会话 ${sessionIndex}` : '',
    handoffCount != null ? `已接力 ${handoffCount} 次` : '',
    conclusionText,
    '点击展开执行拓扑查看接力谱系'
  ].filter(Boolean).join(' · ')
  const relayPillText = rootTask.continuousRelay
    ? `持续施工 · 第 ${relayStage} 阶段`
    : sessionTotal > stageTotal
      ? `${stageTotal > 1 ? `第 ${relayStage}/${stageTotal} 阶段` : `第 ${relayStage} 阶段`} · 会话 ${sessionIndex ?? relays.length}/${sessionTotal}`
      : stageTotal > 1
        ? `接力 ${relayStage}/${stageTotal}`
        : `第 ${relayStage} 阶段`
  const shortConclusion = conclusion === 'all_done' ? '完工' : conclusion === 'paused' ? '暂止' : conclusion === 'blocked' ? '受阻' : ''
  const relayPillShort = shortConclusion
    ? `阶段 ${relayStage} · ${shortConclusion}`
    : !rootTask.continuousRelay && stageTotal > 1 ? `阶段 ${relayStage}/${stageTotal}` : `阶段 ${relayStage}`
  // Issue 编号胶囊：点击复制并短暂切换 ✓ 态；切编号或卸载时清定时器，防止跨任务闪态或泄漏
  const [issueIdCopied, setIssueIdCopied] = useState(false)
  const issueIdCopyTimerRef = useRef<number | null>(null)
  useEffect(() => {
    setIssueIdCopied(false)
    return () => { window.clearTimeout(issueIdCopyTimerRef.current ?? undefined) }
  }, [issueIdentifier])
  const handleCopyIssueIdentifier = () => {
    if (!issueIdentifier) return
    void navigator.clipboard?.writeText(issueIdentifier)
    ui.toast.success(`已复制编号 ${issueIdentifier}`)
    window.clearTimeout(issueIdCopyTimerRef.current ?? undefined)
    setIssueIdCopied(true)
    issueIdCopyTimerRef.current = window.setTimeout(() => setIssueIdCopied(false), 1400)
  }
  return (
    <div className="wb-stage-crumb-bar">
      <button
        type="button"
        className={`btn mini ghost wb-tree-toggle${!treeCollapsed ? ' is-on' : ''}`}
        onClick={handleToggleTree}
        title={treeCollapsed ? (hasTopology ? '展开执行拓扑' : '展开任务概览与协作扩展') : '收起侧栏'}
        aria-label={treeCollapsed ? '展开执行拓扑' : '收起执行拓扑'}
      >
        {treeCollapsed ? <PanelLeft size={14} aria-hidden="true" /> : <PanelLeftClose size={14} aria-hidden="true" />}
        {treeCollapsed && hasTopology && treeNodes.length > 1 && <span className="wb-tree-count">{treeNodes.length}</span>}
      </button>

      {focusedNodeId !== rootId && (
        <button type="button" className="wb-return-root" onClick={() => handleFocusNode(rootId)} aria-label="返回母单" title="返回母单">
          <ArrowLeft size={14} aria-hidden="true" /> <span className="wb-return-root-label">返回母单</span>
        </button>
      )}
      {isMemberView ? (
        <span className="wb-stage-kind"><BrainCircuit size={13} aria-hidden="true" /> 会诊成员</span>
      ) : isChildView ? (
        <span className="wb-stage-kind">{focusedTask.investigation ? <Search size={13} aria-hidden="true" /> : <Zap size={13} aria-hidden="true" />} {focusedTask.investigation ? '只读调查' : '派单'}{focusedTask.workerIndex != null ? ` #${focusedTask.workerIndex}` : ''}</span>
      ) : null}

      {focusedNodeId === rootId ? (
        <>
          {issueIdentifier && (
            <button
              type="button"
              className={`wb-issue-id-chip${issueIdCopied ? ' is-copied' : ''}`}
              onClick={handleCopyIssueIdentifier}
              title={`点击复制编号 ${issueIdentifier}`}
              aria-label={`复制 Issue 编号 ${issueIdentifier}`}
            >
              {issueIdCopied && <Check size={10} aria-hidden="true" />}
              <span>{issueIdentifier}</span>
            </button>
          )}
          {renaming ? (
            <input
              ref={renameInputRef}
              autoFocus
              className="title-edit-input"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => { void commitRename(false) }}
              onKeyDown={(e) => {
                if (isComposingKey(e.nativeEvent)) return
                if (e.key === 'Enter') { e.preventDefault(); void commitRename(true) }
                else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
              }}
            />
          ) : (
            <button
              ref={renameTriggerRef}
              type="button"
              className="title-edit wb-stage-title"
              onClick={startRename}
              title="点击重命名"
            >
              <span className="task-title-text">{rootTask.title}</span>
            </button>
          )}
        </>
      ) : (
        <nav className="wb-breadcrumb" aria-label="执行路径">
          {focusedNodeId === 'goal' ? (
            <>
              <button type="button" className="wb-crumb-btn" onClick={() => handleFocusNode(rootId)}>
                {rootTask.title}
              </button>
              <ChevronRight size={12} className="wb-crumb-sep" aria-hidden="true" />
              <span className="wb-crumb-current"><Target size={12} aria-hidden="true" /> 目标模式</span>
            </>
          ) : (
            breadcrumb.map((crumb, idx) => (
              <span key={crumb.id} className="wb-crumb-seg">
                {idx > 0 && <ChevronRight size={12} className="wb-crumb-sep" aria-hidden="true" />}
                {idx === breadcrumb.length - 1 ? (
                  <span className="wb-crumb-current">{crumb.title}</span>
                ) : (
                  <button type="button" className="wb-crumb-btn" onClick={() => handleFocusNode(crumb.id)}>
                    {crumb.title}
                  </button>
                )}
              </span>
            ))
          )}
        </nav>
      )}

      {showRelayPill && (
        <button
          type="button"
          className={`wb-relay-pill${relayConclusion ? ` is-${relayConclusion.status.replace('_', '-')}` : ''}`}
          onClick={handleRelayPillClick}
          title={relayPillTitle}
        >
          <span className="wb-relay-dot" aria-hidden="true" />
          <span className="wb-relay-text-full">{relayPillText}{conclusionText ? ` · ${conclusionText}` : ''}</span>
          <span className="wb-relay-text-short" aria-hidden="true">{relayPillShort}</span>
          <span className="wb-relay-text-mini" aria-hidden="true">阶段 {relayStage}</span>
        </button>
      )}

      <span className={`wb-status-pill is-${statusTone}`} title={suspendedDetailLabel(focusedTask) || undefined}>
        <i className={`wb-dot is-${statusTone}`} />
        {statusLabel}
      </span>
    </div>
  )
}

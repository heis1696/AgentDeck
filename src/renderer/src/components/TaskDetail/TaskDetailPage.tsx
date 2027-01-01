// 任务详情页主组件：按固定顺序挂载各 hook（effect 顺序依赖它），再拼装各界面区域。
import { useCallback, useMemo, useRef, useState } from 'react'
import type { Task } from '../../../../shared/types'
import { useIssueDetails } from '../../hooks/useIssueDetails'
import { useTaskEvents } from '../../hooks/useTaskEvents'
import { useTurnTimeline } from '../../hooks/turnModel'
import { previewDirectory, worktreeReclaimed } from '../../ui/openWorkspacePreview'
import { ChatResources } from '../ChatResources'
import { IssueReviewReminder, readReviewInterval } from '../task/IssueReviewReminder'
import { MissionTree } from '../task/MissionTree'
import { RelayConclusionBanner } from '../task/RelayConclusionBanner'
import { CheckpointsPanel, hasCheckpointCapability } from '../task/CheckpointsPanel'
import { RelayReview, RelayReviewModal, hasRelayReviewCapability, type RelayReviewView } from '../task/RelayReview'
import { RelayAlertStrip, type RelayAlertTargetSection } from '../task/RelayAlertStrip'
import { RelayLivePanel } from '../task/RelayLivePanel'
import { RelayQuickGuidePopover } from '../task/RelayQuickGuidePopover'
import { deriveRelayLiveSignals } from '../task/relayLiveModel'
import { ui } from '../../ui/interaction-center'
import { isParkedQueued } from '../../labels'
import { InspectorRail } from '../task/InspectorRail'
import { RightDrawer, readSavedDrawerWidth } from '../task/RightDrawer'
import { TaskComposer } from '../task/TaskComposer'
import { UserQuestionCard } from '../task/UserQuestionCard'
import { ConsultStrip } from './ConsultStrip'
import { HandoffBrief } from './HandoffBrief'
import { RunRail } from './RunRail'
import { StageActions } from './StageActions'
import { StageBanners } from './StageBanners'
import { StageBody } from './StageBody'
import { StageCrumbBar } from './StageCrumbBar'
import { TaskDialogs } from './TaskDialogs'
import { TodoDock, TodoDockPositionSelect, useTodoDock } from './TodoDock'
import { TeamCollabPanel } from './team-collab/TeamCollabPanel'
import { WorkerMonitorFooter } from './WorkerMonitorFooter'
import { buildCopyActions, deriveDelivery } from './delivery'
import { EMPTY_PENDING_FOLLOWUPS } from './helpers'
import { buildMoreActions } from './moreActions'
import { deriveStageStatus } from './stageStatus'
import { useConsults } from './useConsults'
import { useDrawerControls } from './useDrawerControls'
import { useFamilyNotes } from './useFamilyNotes'
import { useInnerCouncils } from './useInnerCouncils'
import { useAgentRoster, useIssueGoal, useIssueMeetings } from './useIssueResources'
import { useMissionTree, useStageFocus, useTreeCollapse } from './useMissionStage'
import { useRelayActions } from './useRelayActions'
import { useRewind } from './useRewind'
import { useRootMeta } from './useRootMeta'
import { useRootSwitchReset } from './useRootSwitchReset'
import { useRunControls } from './useRunControls'
import { useRunRailInfo } from './useRunRailInfo'
import { useSessionCompaction } from './useSessionCompaction'
import { useSplitDock } from './useSplitDock'
import { useStageNavigation } from './useStageNavigation'
import { useTaskDialogs } from './useTaskDialogs'
import { useTaskFamily } from './useTaskFamily'
import { useTaskLineage } from './useTaskLineage'
import { useTimelineScroll } from './useTimelineScroll'
import { useRenameState, useTitleRename } from './useTitleRename'
import { useWorkbenchPanels } from './useWorkbenchPanels'
import { deriveViewFlags } from './viewFlags'

const CONCLUSION_DISMISS_STORAGE_KEY = 'agentdeck:relay-conclusion-dismissed'

function readDismissedConclusions(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(CONCLUSION_DISMISS_STORAGE_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string').slice(-120) : []
  } catch {
    return []
  }
}

function writeDismissedConclusions(keys: readonly string[]) {
  try {
    localStorage.setItem(CONCLUSION_DISMISS_STORAGE_KEY, JSON.stringify(keys.slice(-120)))
  } catch {
    /* 静默降级：隐私/配额受限时退回内存态 */
  }
}

export function TaskDetail({ task, tasks, onSelect }: { task: Task; tasks: Task[]; onSelect: (id: string) => void }) {
  const { rootTask, rootId, issueId, dockRootId, familyId, familyKey } = useTaskFamily(task, tasks)
  const {
    narrowTreeCollapsed, setNarrowTreeCollapsed, autoTreeOverridden, setAutoTreeOverridden,
    lineageOpenSeq, setLineageOpenSeq, drawerTab, setDrawerTab, propsFocus, setPropsFocus,
    drawerFocusSeq, setDrawerFocusSeq, checkpointsOpen, setCheckpointsOpen, quickGuideOpen, setQuickGuideOpen,
    treeWidth, setTreeWidth, liveTreeWidth, setLiveTreeWidth, drawerWidth, setDrawerWidth,
    filesTriggerRef, splitTriggerRef, relayTriggerRef, notesTriggerRef, propsTriggerRef,
    moreMenuTriggerRef, quickGuideTriggerRef, lastDrawerTriggerRef, viewportWidth
  } = useWorkbenchPanels()
  const [relayReviewView, setRelayReviewView] = useState<RelayReviewView | undefined>(undefined)
  const [relayFocusSection, setRelayFocusSection] = useState<{ target: RelayAlertTargetSection; seq: number } | undefined>(undefined)
  const [dismissedConclusionKeys, setDismissedConclusionKeys] = useState<string[]>(readDismissedConclusions)
  const prevReviewRootRef = useRef(rootId)
  if (prevReviewRootRef.current !== rootId) {
    prevReviewRootRef.current = rootId
    if (relayReviewView !== undefined) setRelayReviewView(undefined)
    if (relayFocusSection !== undefined) setRelayFocusSection(undefined)
  }
  const renameState = useRenameState()
  const { renaming, setRenaming, renameDraft, setRenameDraft, renameTriggerRef, renameInputRef } = renameState
  const {
    forkOpen, setForkOpen, transferOpen, setTransferOpen, goalCreateOpen, setGoalCreateOpen,
    meetingOpen, setMeetingOpen, interruptOpen, setInterruptOpen, interruptBusy, setInterruptBusy,
    reportedMeetingRef, meetingOpenRef, onOpenGoalCreate, onOpenMeetingModal, onOpenForkModal
  } = useTaskDialogs()
  useRootSwitchReset({
    rootId, familyId, renaming, setRenaming, narrowTreeCollapsed, setNarrowTreeCollapsed,
    autoTreeOverridden, setAutoTreeOverridden,
    drawerTab, setDrawerTab, checkpointsOpen, setCheckpointsOpen, quickGuideOpen, setQuickGuideOpen,
    reportedMeetingRef
  })

  const councils = useInnerCouncils(familyKey, rootId)
  const { consults, cancellingConsultIds, handleCancelConsult } = useConsults(familyKey, rootId)
  const { familyNotes, familyNotesLoading, refreshFamilyNotes } = useFamilyNotes(familyId)
  const activeGoal = useIssueGoal(issueId)
  const attachedMeetings = useIssueMeetings(issueId)
  const { agents, skills } = useAgentRoster()
  const { relays, handoffSuccessor, forkParent, forkedChildren, relayStage, totalStages, relaySessionIndex, relayHandoffCount, totalSessions, isLastRelay } = useTaskLineage(rootTask, rootId, tasks, onSelect)
  const { tree, treeNodes } = useMissionTree(rootTask, tasks, councils, attachedMeetings, consults)
  const { hasTopology, baseTreeCollapsed } = useTreeCollapse({
    rootId, tree, relays, forkParent, forkedChildren, activeGoal, viewportWidth, narrowTreeCollapsed
  })
  const {
    focusedNode, focusedNodeId, focusedTask, childTasksOfFocused, activeCouncil, activeConsult, activeMeeting, breadcrumb
  } = useStageFocus({ task, tasks, rootTask, rootId, tree, treeNodes, councils, consults, attachedMeetings })
  // 顶栏接力胶囊与链尾收官横幅的显示条件（首阶段持续施工/已建档/已收官同样可见）
  const progress = rootTask.relayProgress
  const relayConclusion = rootTask.relayConclusion
  const inRelay = relays.length > 1 || rootTask.continuousRelay === true || Boolean(progress) || Boolean(relayConclusion)
  const showRelayPill = inRelay && focusedNodeId === rootId
  const showRelayEndBanner = focusedNodeId === rootId && inRelay && isLastRelay && rootTask.status === 'done' && rootTask.pendingQuestion?.status !== 'pending'
  const relaySignals = useMemo(() => deriveRelayLiveSignals(rootTask, rootId, tasks), [rootId, rootTask, tasks])
  const showRelayTab = focusedNodeId === rootId && relaySignals.showRelayLive
  const relayBadgeTone: 'err' | 'warn' | 'live' | null = relaySignals.urgentTone ?? (relaySignals.executionLive ? 'live' : null)
  const effectiveDrawerTab = drawerTab === 'relay' && !showRelayTab ? null : drawerTab
  if (drawerTab === 'relay' && !showRelayTab) setDrawerTab(null)
  // 抽屉关闭时把预算宽复位回持久化偏好，避免上一次宽屏缩放残留的临时宽导致下次挂载先收起再展开（P2 #3）
  if (effectiveDrawerTab === null) {
    if (autoTreeOverridden) setAutoTreeOverridden(false)
    const saved = readSavedDrawerWidth()
    if (drawerWidth !== saved) setDrawerWidth(saved)
  }
  const drawerBudgetWidth = effectiveDrawerTab === null ? readSavedDrawerWidth() : drawerWidth
  // 双侧栏空间协调：并排态（>1160px）展开右抽屉后若舞台 < 560px，临时收起左树、关抽屉自动恢复（不篡改用户偏好）
  const autoTreeCollapsed = effectiveDrawerTab !== null
    && viewportWidth > 1160
    && !baseTreeCollapsed
    && !autoTreeOverridden
    && (viewportWidth - 56 - 44 - treeWidth - drawerBudgetWidth) < 560
  const treeCollapsed = baseTreeCollapsed || autoTreeCollapsed
  const handleOverrideAutoTreeCollapse = useCallback(() => {
    setAutoTreeOverridden(true)
  }, [setAutoTreeOverridden])
  const handleTreeWidthChange = useCallback((nextWidth: number, dragging: boolean) => {
    setLiveTreeWidth(nextWidth)
    if (!dragging) setTreeWidth(nextWidth)
  }, [setLiveTreeWidth, setTreeWidth])
  // 保持 lastDrawerTriggerRef 始终指向当前激活检视轨页签，保证任意途径（分屏/箭头切换/快捷键）打开抽屉后 Esc 精准归焦（P1 #5）
  if (effectiveDrawerTab !== null) {
    const activeTrigger = effectiveDrawerTab === 'files'
      ? filesTriggerRef.current
      : effectiveDrawerTab === 'split'
        ? splitTriggerRef.current
        : effectiveDrawerTab === 'relay'
          ? relayTriggerRef.current
          : effectiveDrawerTab === 'notes'
            ? notesTriggerRef.current
            : propsTriggerRef.current
    if (activeTrigger) lastDrawerTriggerRef.current = activeTrigger
  }
  const canOpenCheckpoints = focusedNodeId === rootId && Boolean(issueId) && !rootTask.goalId && !rootTask.parentTaskId && !rootTask.suppressIssue
    && !rootTask.meetingId && !rootTask.officeAgentId && !rootTask.automationId && !handoffSuccessor && hasCheckpointCapability()
  const conclusionKey = showRelayEndBanner
    ? `${rootId}:${relayConclusion?.status ?? 'undeclared'}:${relayConclusion?.declaredAt ?? 0}:${rootTask.endedAt ?? 0}`
    : ''
  const conclusionDismissed = Boolean(conclusionKey && dismissedConclusionKeys.includes(conclusionKey))
  const handleDismissConclusion = useCallback(() => {
    if (!conclusionKey) return
    setDismissedConclusionKeys((prev) => {
      if (prev.includes(conclusionKey)) return prev
      const next = [...prev, conclusionKey].slice(-120)
      writeDismissedConclusions(next)
      return next
    })
  }, [conclusionKey])
  const handleRestoreConclusion = useCallback(() => {
    if (!conclusionKey) return
    setDismissedConclusionKeys((prev) => {
      if (!prev.includes(conclusionKey)) return prev
      const next = prev.filter((item) => item !== conclusionKey)
      writeDismissedConclusions(next)
      return next
    })
  }, [conclusionKey])

  const { events, refreshEvents, permission, permissionCount, permissionBusy, permissionError, permissionNotice, answerPermission } = useTaskEvents(focusedTask.id)
  const { turns, detachedMonitors } = useTurnTimeline(events, focusedTask.prompt, { dedupeXmlDelegates: focusedTask.delegationTransport !== 'mcp' })
  const issueRefreshKey = `${rootTask.status}:${rootTask.endedAt ?? ''}:${rootTask.result?.length ?? 0}`
  const { issue, comments, runs, loading: issueLoading, error: issueError, refreshIssue, updateWorkflow } = useIssueDetails(issueId, issueRefreshKey)

  const { pinnedSplitId, dockCount, handlePinSplit, pinWorkerSplit, pinConsultSplit } = useSplitDock({
    rootId, dockRootId, consults, viewportWidth, splitDrawerOpen: drawerTab === 'split', setDrawerTab, setNarrowTreeCollapsed
  })
  const { openDrawer, switchDrawerFromInside, onOpenFilesDrawer } = useDrawerControls({
    viewportWidth, showRelayTab, setDrawerTab, setNarrowTreeCollapsed, setPropsFocus, setDrawerFocusSeq,
    filesTriggerRef, splitTriggerRef, relayTriggerRef, notesTriggerRef, propsTriggerRef, lastDrawerTriggerRef
  })
  const { handleToggleTree, handleFocusNode, handleRelayPillClick: baseRelayPillClick, handleMeetingReport } = useStageNavigation({
    rootId, relays, treeCollapsed, baseTreeCollapsed, autoTreeCollapsed,
    onOverrideAutoTreeCollapse: handleOverrideAutoTreeCollapse,
    viewportWidth, setDrawerTab, setNarrowTreeCollapsed,
    setLineageOpenSeq, setMeetingOpen, meetingOpenRef, reportedMeetingRef
  })
  const handleRelayPillClick = useCallback(() => {
    if (conclusionDismissed) handleRestoreConclusion()
    baseRelayPillClick()
  }, [baseRelayPillClick, conclusionDismissed, handleRestoreConclusion])
  const {
    logRef, following, activeNav, handleLogScroll, followLatest, navigateToTurn, onSentFollowUp
  } = useTimelineScroll(turns, focusedNodeId, focusedTask)
  const { handleRewind, openAt, clearOpenAt } = useRewind(focusedTask, turns, {
    hasIssue: Boolean(issueId),
    hasHandoffSuccessor: Boolean(handoffSuccessor)
  })
  // 回合「回退」触发 openAt 时在渲染期打开检查点居中弹窗，避免闪烁并保持同步测试可测
  const lastOpenAtNonceRef = useRef(0)
  const openAtNonce = openAt?.nonce ?? 0
  if (openAtNonce > 0 && openAtNonce !== lastOpenAtNonceRef.current) {
    lastOpenAtNonceRef.current = openAtNonce
    if (canOpenCheckpoints && !checkpointsOpen) setCheckpointsOpen(true)
  }
  const handleOpenCheckpoints = useCallback(() => {
    clearOpenAt()
    setCheckpointsOpen(true)
  }, [clearOpenAt, setCheckpointsOpen])
  const handleCloseCheckpoints = useCallback(() => {
    setCheckpointsOpen(false)
    clearOpenAt()
  }, [clearOpenAt, setCheckpointsOpen])
  const handleOpenRelayReview = useCallback((view: RelayReviewView) => {
    if (!hasRelayReviewCapability()) {
      ui.toast.info('请更新并重启客户端以查看阶段成果和旁路提问')
      return
    }
    setRelayReviewView(view)
  }, [])
  const handleOpenRelayFromAlert = useCallback((section: RelayAlertTargetSection = 'controls') => {
    if (relayTriggerRef.current) lastDrawerTriggerRef.current = relayTriggerRef.current
    setDrawerTab('relay')
    setDrawerFocusSeq((seq) => seq + 1)
    setRelayFocusSection((prev) => ({ target: section, seq: (prev?.seq ?? 0) + 1 }))
    if (viewportWidth <= 960) setNarrowTreeCollapsed(true)
  }, [lastDrawerTriggerRef, relayTriggerRef, setDrawerFocusSeq, setDrawerTab, setNarrowTreeCollapsed, viewportWidth])

  // 失去挂载资格时主动清理对应浮层打开状态，防止条件恢复时旧弹层自行重开
  const canQuickGuide = showRelayTab && relaySignals.guideTargets.length > 0
  if (!canQuickGuide && quickGuideOpen) setQuickGuideOpen(false)
  if (!canOpenCheckpoints && checkpointsOpen) {
    setCheckpointsOpen(false)
    clearOpenAt()
  }
  if ((!progress || focusedNodeId !== rootId) && relayReviewView !== undefined) setRelayReviewView(undefined)
  const {
    bannerBusy, handleMarkIssueDone, recheckReviewState, handleRelayNext, handleCheckRemaining,
    handleRelayFromContext, handleFocusComposer
  } = useRelayActions({ rootTask, rootId, issueId, updateWorkflow, refreshIssue, refreshEvents, onSentFollowUp })
  const { compactingTaskId, handleCompactRootSession, handleCompactFocusedSession } = useSessionCompaction(rootId, focusedTask, refreshEvents)
  const onSelectRootTask = useCallback((id: string) => onSelect(id), [onSelect])
  const { startRename, commitRename, cancelRename } = useTitleRename(renameState, rootTask, rootId)
  const {
    handleStartTask, handleRetryTask, stopRootTask, confirmInterrupt,
    bgCompleteBusy, handleCompleteBgWait, mergingToBase, handleMergeToBase
  } = useRunControls({ focusedTask, interruptBusy, setInterruptBusy, setInterruptOpen })

  const delivery = deriveDelivery(focusedTask, rootTask)
  const {
    currentIntegration, canMergeToBase, mergeTargetLabel, isIntegrationWarn, gitRepoDir, canOpenGitDelivery, diffTotal
  } = delivery
  const { copyResultText, copyPrText } = buildCopyActions(focusedTask, rootTask, delivery)

  const {
    isChildView, isMemberView, showTaskContext, canTransferRoot, showFollowUpComposer, showRunRail,
    showErrorBanner, showHandoffSuccessorBanner, showIntegrationBanner, bgWait, showHandoffBrief
  } = deriveViewFlags({
    focusedNode, focusedNodeId, focusedTask, rootTask, rootId, activeCouncil, activeConsult, activeMeeting,
    handoffSuccessor, currentIntegration, turns
  })
  // 联合攻坚面板只在主任务视图出现，并接管根任务的交付提示，避免通用集成横幅重复或误导
  const showTeamCollab = showTaskContext && focusedTask.id === rootId && Boolean(focusedTask.teamCollab)
    && !focusedTask.parentTaskId && !focusedTask.teamCollabRef
  const showDeliveryBanner = showIntegrationBanner && !showTeamCollab
  const { laneRef, todos, position, setPosition, placement } = useTodoDock(showTaskContext ? events : null)
  const todoDock = todos?.length && placement !== 'inline'
    ? <TodoDock key={focusedTask.id} todos={todos} placement={placement} />
    : null
  const primaryIsCopyResult = !(focusedNodeId === 'goal' || activeCouncil || activeConsult || activeMeeting)
    && !isParkedQueued(focusedTask)
    && focusedTask.status !== 'running'
    && focusedTask.status !== 'failed'
    && focusedTask.status !== 'cancelled'
    && Boolean(focusedTask.result)
  const moreActions = buildMoreActions({
    canTransferRoot, activeGoal, rootTask, rootId, focusedTask,
    canOpenCheckpoints, onOpenCheckpoints: handleOpenCheckpoints,
    hasRelayReview: Boolean(progress) && focusedNodeId === rootId,
    onOpenRelayReview: handleOpenRelayReview,
    conclusionDismissed, onRestoreConclusion: handleRestoreConclusion,
    copyResultText, showCopyResult: Boolean(focusedTask.result) && !primaryIsCopyResult,
    setForkOpen, setTransferOpen, setGoalCreateOpen, setMeetingOpen, handleFocusNode, copyPrText, onSelect
  })
  const { statusLabel, statusTone } = deriveStageStatus({
    activeCouncil, activeConsult, activeMeeting, focusedNodeId, activeGoal, focusedTask
  })

  const compactOverlayOpen = (effectiveDrawerTab !== null && viewportWidth <= 1160) || (!treeCollapsed && viewportWidth <= 700)

  const { rootElapsedNode, rootTokenText } = useRootMeta(rootTask)
  const {
    currentActivity, lastEventAt, runningWorkersCount, activeChildren, focusedCouncils, runningCouncil, focusedConsults, runningConsult, stage
  } = useRunRailInfo({ events, tasks, rootId, councils, consults, focusedTask })
  // 收敛已结束的专项咨询条：仅在进行中或待确认时占行提示，历史咨询留在左树与分屏抽屉
  const activeConsults = useMemo(
    () => focusedConsults.filter((item) => item.status === 'running' || item.status === 'pending_confirm'),
    [focusedConsults]
  )
  // 顶栏驾驶舱信息带：当前执行队长（色点/名/模型）与分支/改动胶囊上下文
  const focusedAgent = agents.find((agent) => agent.id === focusedTask.agentId)
  const focusedAgentName = focusedAgent?.name
  const agentName = focusedAgentName || focusedTask.backend
  const agentColor = focusedAgent?.color
  const agentModel = [
    focusedAgent?.model || (focusedAgentName ? focusedTask.backend : ''),
    focusedTask.thinking ? `思考:${focusedTask.thinking}` : ''
  ].filter(Boolean).join(' · ')
  const branchName = currentIntegration?.branch || focusedTask.worktree?.branch || undefined
  const workspacePath = previewDirectory(focusedTask) || rootTask.workdir
  const workspaceLabel = workspacePath ? workspacePath.split(/[\\/]/).filter(Boolean).pop() : undefined
  const onOpenProps = useCallback(() => openDrawer('props', 'meta'), [openDrawer])
  // Task 类型上无 issueIdentifier 字段（契约里 rootTask.issueIdentifier 不存在），编号唯一来源是 issue 投影
  const issueIdentifier = issue?.identifier || undefined

  return (
    <ChatResources taskId={focusedTask.id} dockRootId={dockRootId} workdir={previewDirectory(focusedTask) || rootTask.workdir} revision={focusedTask.status} reclaimedDir={worktreeReclaimed(focusedTask) ? focusedTask.worktree?.path : undefined}>
    <div className="detail detail-page wb-shell">
      <MissionTree
        rootTask={rootTask}
        tree={tree}
        focusedNodeId={focusedNodeId}
        pinnedSplitId={pinnedSplitId}
        collapsed={treeCollapsed}
        relays={relays}
        lineageOpenSeq={lineageOpenSeq}
        forkParent={forkParent}
        forkedChildren={forkedChildren}
        goal={activeGoal}
        diffCount={diffTotal}
        turnCount={turns.length}
        elapsedText={rootElapsedNode}
        tokenText={rootTokenText}
        onSelectTask={onSelectRootTask}
        onFocusNode={handleFocusNode}
        onPinSplit={handlePinSplit}
        onOpenGoalCreate={onOpenGoalCreate}
        onOpenFiles={onOpenFilesDrawer}
        onOpenMeeting={onOpenMeetingModal}
        onOpenFork={onOpenForkModal}
        drawerVisibleWidth={effectiveDrawerTab !== null && viewportWidth > 1160 ? drawerBudgetWidth : 0}
        onWidthChange={handleTreeWidthChange}
      />

      <div className="wb-stage">
        <header className={`wb-stage-head is-${statusTone}${showTaskContext ? ' todo-dock-stage-head' : ''}`}>
          <StageCrumbBar
            treeCollapsed={treeCollapsed} hasTopology={hasTopology} treeNodes={treeNodes}
            handleToggleTree={handleToggleTree} focusedNodeId={focusedNodeId} rootId={rootId}
            handleFocusNode={handleFocusNode} isMemberView={isMemberView} isChildView={isChildView}
            focusedTask={focusedTask} renaming={renaming} renameInputRef={renameInputRef}
            renameDraft={renameDraft} setRenameDraft={setRenameDraft} commitRename={commitRename}
            cancelRename={cancelRename} renameTriggerRef={renameTriggerRef} startRename={startRename}
            rootTask={rootTask} breadcrumb={breadcrumb} showRelayPill={showRelayPill}
            relayConclusion={relayConclusion} handleRelayPillClick={handleRelayPillClick}
            relayStage={relayStage} totalStages={totalStages} sessionIndex={relaySessionIndex}
            totalSessions={totalSessions} handoffCount={relayHandoffCount}
            relays={relays} statusTone={statusTone}
            statusLabel={statusLabel}
            issueIdentifier={issueIdentifier}
          />

          {showTaskContext && <TodoDockPositionSelect position={position} placement={placement} onChange={setPosition} />}

          <StageActions
            focusedNodeId={focusedNodeId}
            activeCouncil={activeCouncil}
            activeConsult={activeConsult}
            activeMeeting={activeMeeting}
            focusedTask={focusedTask}
            handleStartTask={handleStartTask}
            interruptBusy={interruptBusy}
            setInterruptOpen={setInterruptOpen}
            stopRootTask={stopRootTask}
            handleRetryTask={handleRetryTask}
            copyResultText={copyResultText}
            moreActions={moreActions}
            moreMenuTriggerRef={moreMenuTriggerRef}
            showTaskContext={showTaskContext}
            agentName={agentName}
            agentColor={agentColor}
            agentModel={agentModel}
            branchName={branchName}
            workspaceLabel={workspaceLabel}
            diffTotal={diffTotal}
            onOpenFiles={onOpenFilesDrawer}
            onOpenProps={onOpenProps}
          />
        </header>

        {showRunRail && (
          <RunRail
            focusedTask={focusedTask}
            statusLabel={statusLabel}
            currentActivity={currentActivity}
            stage={stage}
            turns={turns}
            lastEventAt={lastEventAt}
            runningWorkersCount={runningWorkersCount}
            activeChildren={activeChildren}
            focusedCouncils={focusedCouncils}
            runningCouncil={runningCouncil}
            handleFocusNode={handleFocusNode}
            focusedConsults={focusedConsults}
            runningConsult={runningConsult}
            activeConsults={activeConsults}
            pinnedSplitId={pinnedSplitId}
            cancellingConsultIds={cancellingConsultIds}
            onCancelConsult={handleCancelConsult}
            pinConsultSplit={pinConsultSplit}
            agentName={focusedAgentName}
            bgWait={bgWait}
            bgCompleteBusy={bgCompleteBusy}
            onCompleteBgWait={bgWait ? handleCompleteBgWait : undefined}
            stopBusy={interruptBusy}
            onStopTask={() => (focusedTask.parentTaskId && focusedTask.status === 'running' ? setInterruptOpen(true) : void stopRootTask())}
            canQuickGuide={canQuickGuide}
            quickGuideOpen={quickGuideOpen}
            quickGuideTriggerRef={quickGuideTriggerRef}
            onToggleQuickGuide={() => setQuickGuideOpen((open) => !open)}
            onCloseQuickGuide={() => setQuickGuideOpen(false)}
            quickGuidePopover={canQuickGuide ? (
              <RelayQuickGuidePopover
                rootId={rootId}
                signals={relaySignals}
                open={quickGuideOpen}
                onClose={() => setQuickGuideOpen(false)}
                restoreFocusRef={quickGuideTriggerRef}
                managedLayer
                onRefreshEvents={refreshEvents}
              />
            ) : undefined}
          />
        )}

        {showRelayTab && effectiveDrawerTab !== 'relay' && relaySignals.urgentTone && (
          <RelayAlertStrip
            signals={relaySignals}
            onOpenRelayDrawer={handleOpenRelayFromAlert}
            onRefreshEvents={refreshEvents}
          />
        )}

        {showTaskContext && activeConsults.length > 0 && !showRunRail && (
          <ConsultStrip
            focusedConsults={activeConsults} pinnedSplitId={pinnedSplitId} pinConsultSplit={pinConsultSplit}
            cancellingConsultIds={cancellingConsultIds} handleCancelConsult={handleCancelConsult}
          />
        )}

        {(bgWait || permission || showErrorBanner || showHandoffSuccessorBanner || showDeliveryBanner) && (
          <StageBanners
            bgWait={bgWait} bgCompleteBusy={bgCompleteBusy} handleCompleteBgWait={handleCompleteBgWait}
            permission={permission} answerPermission={answerPermission} permissionBusy={permissionBusy}
            permissionCount={permissionCount} permissionError={permissionError}
            permissionNotice={permissionNotice} showErrorBanner={showErrorBanner} focusedTask={focusedTask}
            canTransferRoot={canTransferRoot} setTransferOpen={setTransferOpen}
            showHandoffSuccessorBanner={showHandoffSuccessorBanner} handoffSuccessor={handoffSuccessor}
            onSelect={onSelect} showIntegrationBanner={showDeliveryBanner}
            currentIntegration={currentIntegration} isIntegrationWarn={isIntegrationWarn}
            canMergeToBase={canMergeToBase} mergingToBase={mergingToBase}
            handleMergeToBase={handleMergeToBase} mergeTargetLabel={mergeTargetLabel}
            canOpenGitDelivery={canOpenGitDelivery} gitRepoDir={gitRepoDir} rootTask={rootTask}
          />
        )}

        {showTeamCollab && (
          <TeamCollabPanel
            key={rootId} task={focusedTask} agents={agents}
            canApply={canMergeToBase} applying={mergingToBase} onApply={handleMergeToBase}
          />
        )}

        {showHandoffBrief && <HandoffBrief isChildView={isChildView} focusedTask={focusedTask} />}

        <div ref={laneRef} className={`todo-dock-lane${todoDock && placement === 'right' ? ' is-right' : ''}`}>
          {placement === 'top' && todoDock}
          <StageBody
            focusedNodeId={focusedNodeId} rootTask={rootTask} issueId={issueId} activeGoal={activeGoal}
            handleFocusNode={handleFocusNode} rootId={rootId} activeCouncil={activeCouncil} tasks={tasks}
            onSelect={onSelect} dockRootId={dockRootId} pinWorkerSplit={pinWorkerSplit}
            activeConsult={activeConsult} activeMeeting={activeMeeting} focusedTask={focusedTask}
            agents={agents} turns={turns} detachedMonitors={detachedMonitors} activeNav={activeNav}
            following={following} followLatest={followLatest} navigateToTurn={navigateToTurn}
            handleRewind={handleRewind} logRef={logRef} handleLogScroll={handleLogScroll}
            childTasksOfFocused={childTasksOfFocused} consults={consults} pinnedSplitId={pinnedSplitId}
            pinConsultSplit={pinConsultSplit}
          />
          {placement !== 'top' && todoDock}
        </div>

        {showRelayEndBanner && !conclusionDismissed && (
          <div className="relay-end-banner-host">
            <RelayConclusionBanner
              taskId={`${rootId}:${issue?.status === 'done' ? 'done' : 'open'}`}
              state={relayConclusion?.status ?? 'undeclared'}
              stage={relayStage}
              totalStages={totalStages}
              sessionIndex={relaySessionIndex}
              totalSessions={totalSessions}
              handoffCount={relayHandoffCount}
              continuousRelay={rootTask.continuousRelay}
              conclusion={relayConclusion}
              issueStatus={issue?.status}
              defaultCollapsed={relayConclusion?.status === 'all_done' && issue?.status === 'done'}
              dismissed={conclusionDismissed}
              onDismiss={handleDismissConclusion}
              busy={bannerBusy}
              onMarkIssueDone={() => { void handleMarkIssueDone() }}
              onRelayNext={() => { void handleRelayNext() }}
              onFocusComposer={handleFocusComposer}
              onCheckRemaining={() => { void handleCheckRemaining() }}
            />
          </div>
        )}

        {showFollowUpComposer && (
          <IssueReviewReminder
            issue={issue}
            task={rootTask}
            loading={issueLoading}
            interval={readReviewInterval()}
            onRecheck={recheckReviewState}
            onApprove={handleMarkIssueDone}
          />
        )}

        {(isChildView || isMemberView) && (
          <WorkerMonitorFooter
            isMemberView={isMemberView} focusedTask={focusedTask} handleFocusNode={handleFocusNode}
            focusedNode={focusedNode} rootId={rootId} openDrawer={openDrawer}
            setInterruptOpen={setInterruptOpen}
          />
        )}

        {showFollowUpComposer && rootTask.pendingQuestion?.status === 'pending' && (
          <UserQuestionCard taskId={rootId} question={rootTask.pendingQuestion} disabled={rootTask.status === 'running'} onSubmitted={() => { void refreshEvents() }} />
        )}
        {showFollowUpComposer && (
          <TaskComposer
            rootId={rootId}
            rootWorkdir={rootTask.workdir}
            rootStatus={rootTask.status}
            rootAgentId={rootTask.agentId}
            rootThinking={rootTask.thinking}
            rootBackend={rootTask.backend}
            rootSessionId={rootTask.sessionId}
            rootPendingFollowUps={rootTask.pendingFollowUps ?? EMPTY_PENDING_FOLLOWUPS}
            rootHasPendingQuestion={rootTask.pendingQuestion?.status === 'pending'}
            rootHasPendingPermission={Boolean(permission) || permissionCount > 0}
            rootHasHandoff={Boolean(handoffSuccessor)}
            rootHandoffMode={handoffSuccessor?.transfer ? undefined : handoffSuccessor?.relayMode}
            rootContextUsage={rootTask.contextUsage}
            rootUsage={rootTask.usage}
            rootRunId={rootTask.runId}
            rootPredictionRunModel={rootTask.predictionRunModel}
            rootHasBackgroundWait={Boolean(rootTask.backgroundWait)}
            rootHasGitOperation={Boolean(rootTask.gitOperation)}
            rootRequestSpanId={rootTask.requestSpanId}
            relayRequirementVersion={progress?.requirementVersion}
            compacting={compactingTaskId === rootId}
            onCompactSession={handleCompactRootSession}
            onRelayFromContext={handleRelayFromContext}
            agents={agents}
            skills={skills}
            onSentFollowUp={onSentFollowUp}
            onRefreshEvents={refreshEvents}
            onOpenGoalCreate={onOpenGoalCreate}
            onOpenMeeting={onOpenMeetingModal}
            onOpenFork={onOpenForkModal}
          />
        )}
      </div>

      {compactOverlayOpen && (
        <div
          className="wb-overlay-scrim"
          aria-hidden="true"
          onClick={() => {
            setDrawerTab(null)
            if (viewportWidth <= 700) setNarrowTreeCollapsed(true)
          }}
        />
      )}

      {effectiveDrawerTab !== null && (
        <RightDrawer
          tab={effectiveDrawerTab}
          rootTask={rootTask}
          focusedTask={focusedTask}
          tasks={tasks}
          treeNodes={treeNodes}
          issue={issue ?? undefined}
          issueId={issueId}
          runs={runs}
          comments={comments}
          issueLoading={issueLoading}
          issueError={issueError}
          familyId={familyId}
          familyNotes={familyNotes}
          familyNotesLoading={familyNotesLoading}
          onRefreshFamilyNotes={() => { void refreshFamilyNotes() }}
          initialPropsFocus={propsFocus}
          restoreFocusRef={lastDrawerTriggerRef}
          focusTabSeq={drawerFocusSeq}
          compacting={compactingTaskId === focusedTask.id}
          onCompactSession={handleCompactFocusedSession}
          onTabChange={switchDrawerFromInside}
          onClose={() => setDrawerTab(null)}
          onOpenTask={onSelect}
          onFocusStageNode={handleFocusNode}
          onPinSplit={handlePinSplit}
          onRefreshIssue={() => { void refreshIssue() }}
          onUpdateWorkflow={async (status) => !!(await updateWorkflow(status))}
          showRelayTab={showRelayTab}
          relayBadgeCount={relaySignals.urgentCount}
          relayBadgeTone={relayBadgeTone}
          hideTabs
          treeVisibleWidth={treeCollapsed ? 0 : liveTreeWidth}
          onWidthChange={setDrawerWidth}
          relayContent={showRelayTab ? (
            <RelayLivePanel
              variant="drawer"
              rootTask={rootTask}
              rootId={rootId}
              tasks={tasks}
              onSentFollowUp={onSentFollowUp}
              onRefreshEvents={refreshEvents}
              reviewSlot={progress ? <RelayReview key={'review-' + rootId} taskId={rootId} onSent={() => { void refreshEvents() }} /> : undefined}
              conclusionDismissed={conclusionDismissed}
              onRestoreConclusion={handleRestoreConclusion}
              focusSection={relayFocusSection}
            />
          ) : undefined}
        />
      )}

      <InspectorRail
        drawerTab={effectiveDrawerTab}
        showRelayTab={showRelayTab}
        diffTotal={diffTotal}
        dockCount={dockCount}
        relayBadgeCount={relaySignals.urgentCount}
        relayBadgeTone={relayBadgeTone}
        familyNotesCount={familyNotes.length}
        focusTabSeq={drawerFocusSeq}
        filesTriggerRef={filesTriggerRef}
        splitTriggerRef={splitTriggerRef}
        relayTriggerRef={relayTriggerRef}
        propsTriggerRef={propsTriggerRef}
        notesTriggerRef={notesTriggerRef}
        onToggleDrawer={openDrawer}
        onSwitchDrawer={switchDrawerFromInside}
      />

      {canOpenCheckpoints && (
        <CheckpointsPanel
          key={JSON.stringify([rootId, rootTask.runId, rootTask.status])}
          variant="dialog"
          open={checkpointsOpen}
          onClose={handleCloseCheckpoints}
          restoreFocusRef={moreMenuTriggerRef}
          taskId={rootId}
          onSelect={onSelect}
          onRefresh={refreshEvents}
          openAt={openAt}
        />
      )}

      {relayReviewView && progress && focusedNodeId === rootId && (
        <RelayReviewModal
          taskId={rootId}
          view={relayReviewView}
          onSent={() => { void refreshEvents() }}
          onClose={() => setRelayReviewView(undefined)}
        />
      )}

      <TaskDialogs
        interruptOpen={interruptOpen}
        focusedTask={focusedTask}
        interruptBusy={interruptBusy}
        confirmInterrupt={confirmInterrupt}
        setInterruptOpen={setInterruptOpen}
        transferOpen={transferOpen}
        rootTask={rootTask}
        issue={issue}
        setTransferOpen={setTransferOpen}
        onSelect={onSelect}
        forkOpen={forkOpen}
        setForkOpen={setForkOpen}
        goalCreateOpen={goalCreateOpen}
        issueId={issueId}
        setGoalCreateOpen={setGoalCreateOpen}
        meetingOpen={meetingOpen}
        setMeetingOpen={setMeetingOpen}
        handleMeetingReport={handleMeetingReport}
      />
    </div>
    </ChatResources>
  )
}

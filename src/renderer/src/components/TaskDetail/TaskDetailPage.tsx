// 任务详情页主组件：按固定顺序挂载各 hook（effect 顺序依赖它），再拼装各界面区域。
import { useCallback } from 'react'
import type { Task } from '../../../../shared/types'
import { useIssueDetails } from '../../hooks/useIssueDetails'
import { useTaskEvents } from '../../hooks/useTaskEvents'
import { useTurnTimeline } from '../../hooks/turnModel'
import { previewDirectory, worktreeReclaimed } from '../../ui/openWorkspacePreview'
import { isParkedQueued, PARKED_QUEUED_LABEL } from '../../labels'
import { ChatResources } from '../ChatResources'
import { IssueReviewReminder, readReviewInterval } from '../task/IssueReviewReminder'
import { MissionTree } from '../task/MissionTree'
import { RelayConclusionBanner } from '../task/RelayConclusionBanner'
import { CheckpointsPanel } from '../task/CheckpointsPanel'
import { RelayReview } from '../task/RelayReview'
import { RelayLivePanel } from '../task/RelayLivePanel'
import { RightDrawer } from '../task/RightDrawer'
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

export function TaskDetail({ task, tasks, onSelect }: { task: Task; tasks: Task[]; onSelect: (id: string) => void }) {
  const { rootTask, rootId, issueId, dockRootId, familyId, familyKey } = useTaskFamily(task, tasks)
  const {
    narrowTreeCollapsed, setNarrowTreeCollapsed, lineageOpenSeq, setLineageOpenSeq,
    drawerTab, setDrawerTab, propsFocus, setPropsFocus, drawerFocusSeq, setDrawerFocusSeq,
    filesTriggerRef, splitTriggerRef, notesTriggerRef, propsTriggerRef, lastDrawerTriggerRef, viewportWidth
  } = useWorkbenchPanels()
  const renameState = useRenameState()
  const { renaming, setRenaming, renameDraft, setRenameDraft, renameTriggerRef, renameInputRef } = renameState
  const {
    forkOpen, setForkOpen, transferOpen, setTransferOpen, goalCreateOpen, setGoalCreateOpen,
    meetingOpen, setMeetingOpen, interruptOpen, setInterruptOpen, interruptBusy, setInterruptBusy,
    reportedMeetingRef, meetingOpenRef, onOpenGoalCreate, onOpenMeetingModal, onOpenForkModal
  } = useTaskDialogs()
  useRootSwitchReset({
    rootId, familyId, renaming, setRenaming, narrowTreeCollapsed, setNarrowTreeCollapsed,
    drawerTab, setDrawerTab, reportedMeetingRef
  })

  const councils = useInnerCouncils(familyKey, rootId)
  const { consults, cancellingConsultIds, handleCancelConsult } = useConsults(familyKey, rootId)
  const { familyNotes, familyNotesLoading, refreshFamilyNotes } = useFamilyNotes(familyId)
  const activeGoal = useIssueGoal(issueId)
  const attachedMeetings = useIssueMeetings(issueId)
  const { agents, skills } = useAgentRoster()
  const { relays, handoffSuccessor, forkParent, forkedChildren, relayStage, totalStages, relaySessionIndex, relayHandoffCount, totalSessions, isLastRelay } = useTaskLineage(rootTask, rootId, tasks, onSelect)
  const { tree, treeNodes } = useMissionTree(rootTask, tasks, councils, attachedMeetings, consults)
  const { hasTopology, treeCollapsed } = useTreeCollapse({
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

  const { events, refreshEvents, permission, permissionCount, permissionBusy, permissionError, permissionNotice, answerPermission } = useTaskEvents(focusedTask.id)
  const { turns, detachedMonitors } = useTurnTimeline(events, focusedTask.prompt, { dedupeXmlDelegates: focusedTask.delegationTransport !== 'mcp' })
  const issueRefreshKey = `${rootTask.status}:${rootTask.endedAt ?? ''}:${rootTask.result?.length ?? 0}`
  const { issue, comments, runs, loading: issueLoading, error: issueError, refreshIssue, updateWorkflow } = useIssueDetails(issueId, issueRefreshKey)

  const { pinnedSplitId, dockCount, handlePinSplit, pinWorkerSplit, pinConsultSplit } = useSplitDock({
    rootId, dockRootId, consults, viewportWidth, setDrawerTab, setNarrowTreeCollapsed
  })
  const { openDrawer, switchDrawerFromInside, onOpenFilesDrawer } = useDrawerControls({
    viewportWidth, setDrawerTab, setNarrowTreeCollapsed, setPropsFocus, setDrawerFocusSeq,
    filesTriggerRef, splitTriggerRef, notesTriggerRef, propsTriggerRef, lastDrawerTriggerRef
  })
  const { handleToggleTree, handleFocusNode, handleRelayPillClick, handleMeetingReport } = useStageNavigation({
    rootId, relays, treeCollapsed, viewportWidth, setDrawerTab, setNarrowTreeCollapsed,
    setLineageOpenSeq, setMeetingOpen, meetingOpenRef, reportedMeetingRef
  })
  const {
    logRef, following, activeNav, handleLogScroll, followLatest, navigateToTurn, onSentFollowUp
  } = useTimelineScroll(turns, focusedNodeId, focusedTask)
  const { handleRewind, openAt } = useRewind(focusedTask, turns)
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
  const moreActions = buildMoreActions({
    canTransferRoot, activeGoal, rootTask, rootId, focusedTask, setForkOpen, setTransferOpen,
    setGoalCreateOpen, setMeetingOpen, handleFocusNode, copyPrText, onSelect
  })
  const { statusLabel, statusTone } = deriveStageStatus({
    activeCouncil, activeConsult, activeMeeting, focusedNodeId, activeGoal, focusedTask
  })

  const compactOverlayOpen = (drawerTab !== null && viewportWidth <= 1160) || (!treeCollapsed && viewportWidth <= 700)

  const { rootElapsedNode, rootTokenText } = useRootMeta(rootTask)
  const {
    currentActivity, lastEventAt, runningWorkersCount, activeChildren, focusedCouncils, runningCouncil, focusedConsults, runningConsult, stage
  } = useRunRailInfo({ events, tasks, rootId, councils, consults, focusedTask })
  const focusedAgentName = agents.find((agent) => agent.id === focusedTask.agentId)?.name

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
      />

      <div className="wb-stage">
        <header className="wb-stage-head">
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
            relays={relays} showTaskContext={showTaskContext} statusTone={statusTone}
            statusLabel={statusLabel}
          />

          <StageActions
            canTransferRoot={canTransferRoot} setTransferOpen={setTransferOpen} focusedNodeId={focusedNodeId}
            activeCouncil={activeCouncil} activeConsult={activeConsult} activeMeeting={activeMeeting}
            focusedTask={focusedTask} handleStartTask={handleStartTask} interruptBusy={interruptBusy}
            setInterruptOpen={setInterruptOpen} stopRootTask={stopRootTask} handleRetryTask={handleRetryTask}
            copyResultText={copyResultText} filesTriggerRef={filesTriggerRef} drawerTab={drawerTab}
            openDrawer={openDrawer} diffTotal={diffTotal} splitTriggerRef={splitTriggerRef}
            dockCount={dockCount} propsTriggerRef={propsTriggerRef} notesTriggerRef={notesTriggerRef}
            familyNotes={familyNotes} moreActions={moreActions}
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
            pinConsultSplit={pinConsultSplit}
            agentName={focusedAgentName}
            bgWait={bgWait}
            bgCompleteBusy={bgCompleteBusy}
            onCompleteBgWait={bgWait ? handleCompleteBgWait : undefined}
            stopBusy={interruptBusy}
            onStopTask={() => (focusedTask.parentTaskId && focusedTask.status === 'running' ? setInterruptOpen(true) : void stopRootTask())}
          />
        )}

        {showTaskContext && focusedConsults.length > 0 && (
          <ConsultStrip
            focusedConsults={focusedConsults} pinnedSplitId={pinnedSplitId} pinConsultSplit={pinConsultSplit}
            cancellingConsultIds={cancellingConsultIds} handleCancelConsult={handleCancelConsult}
          />
        )}

        {(bgWait || permission || showErrorBanner || showHandoffSuccessorBanner || showIntegrationBanner) && (
          <StageBanners
            bgWait={bgWait} bgCompleteBusy={bgCompleteBusy} handleCompleteBgWait={handleCompleteBgWait}
            permission={permission} answerPermission={answerPermission} permissionBusy={permissionBusy}
            permissionCount={permissionCount} permissionError={permissionError}
            permissionNotice={permissionNotice} showErrorBanner={showErrorBanner} focusedTask={focusedTask}
            canTransferRoot={canTransferRoot} setTransferOpen={setTransferOpen}
            showHandoffSuccessorBanner={showHandoffSuccessorBanner} handoffSuccessor={handoffSuccessor}
            onSelect={onSelect} showIntegrationBanner={showIntegrationBanner}
            currentIntegration={currentIntegration} isIntegrationWarn={isIntegrationWarn}
            canMergeToBase={canMergeToBase} mergingToBase={mergingToBase}
            handleMergeToBase={handleMergeToBase} mergeTargetLabel={mergeTargetLabel}
            canOpenGitDelivery={canOpenGitDelivery} gitRepoDir={gitRepoDir} rootTask={rootTask}
          />
        )}

        {progress && focusedNodeId === rootId && (
          <details className="wb-handoff-brief" key={rootTask.id}>
            <summary className="wb-handoff-summary">
              <span className="wb-handoff-tag">
                {isParkedQueued(rootTask) && rootTask.relayMode === 'context' && !rootTask.transfer
                  ? '同阶段续做 · 等你启动'
                  : `第 ${progress.stage} 阶段 · ${isParkedQueued(rootTask) ? PARKED_QUEUED_LABEL : { active: '施工中', paused: '已暂停', blocked: '受阻', finished: '已收官', stopped: '已停止' }[progress.state]}`}
              </span>
              <span className="wb-handoff-preview">
                {rootTask.relayMode === 'context' && !rootTask.transfer ? '同阶段续做 · ' : ''}
                {progress.nextStep || progress.latestEvidence || progress.reason}
              </span>
              <span className="wb-handoff-meta">
                {relaySessionIndex != null ? `会话 ${relaySessionIndex} · ` : ''}
                {relayHandoffCount != null ? `已接力 ${relayHandoffCount} 次 · ` : ''}
                需求 v{progress.requirementVersion} · 计划 v{progress.planVersion}
              </span>
            </summary>
            <div className="wb-handoff-body">
              {rootTask.relayMode === 'context' && !rootTask.transfer && (
                <div>续做方式　同阶段换会话续做（不升阶）</div>
              )}
              <div>启动依据　{progress.reason}</div>
              <div>最近证据　{progress.latestEvidence || '暂无可核实的记录'}</div>
              {progress.nextStep && <div>下一步　{progress.nextStep}</div>}
            </div>
          </details>
        )}
        {/* 施工控制面板：接力任务看进度；普通任务执行中也可指导 / 紧急停止；
            已收官 / 已停止但有既有回执或未决外部动作时保持可见（面板内控制禁用） */}
        {focusedNodeId === rootId && !rootTask.goalId && !rootTask.meetingId && !rootTask.officeAgentId && !rootTask.automationId
          && (tasks.some(t => t.parentTaskId === rootId && t.relayActions?.length) || Boolean(progress) || rootTask.status === 'running' || rootTask.status === 'queued'
            || Boolean(rootTask.relayMessages?.length) || Boolean(rootTask.relayActions?.length)
            || Boolean(rootTask.relayGuard) || Boolean(rootTask.relayResources)) && (
          <RelayLivePanel
            rootTask={rootTask}
            rootId={rootId}
            tasks={tasks}
            onSentFollowUp={onSentFollowUp}
            onRefreshEvents={refreshEvents}
          />
        )}
        {focusedNodeId === rootId && issueId && !rootTask.goalId && !rootTask.parentTaskId && !rootTask.suppressIssue
          && !rootTask.meetingId && !rootTask.officeAgentId && !rootTask.automationId && !handoffSuccessor && (
          <CheckpointsPanel key={JSON.stringify([rootId, rootTask.runId, rootTask.status])} taskId={rootId} onSelect={onSelect} onRefresh={refreshEvents} openAt={openAt} />
        )}
        {progress && focusedNodeId === rootId && (
          <RelayReview key={'review-' + rootId} taskId={rootId} onSent={() => { void refreshEvents() }} />
        )}
        {showHandoffBrief && <HandoffBrief isChildView={isChildView} focusedTask={focusedTask} />}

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

        {showRelayEndBanner && (
          <div className="relay-end-banner-host">
            <RelayConclusionBanner
              state={relayConclusion?.status ?? 'undeclared'}
              stage={relayStage}
              totalStages={totalStages}
              sessionIndex={relaySessionIndex}
              totalSessions={totalSessions}
              handoffCount={relayHandoffCount}
              continuousRelay={rootTask.continuousRelay}
              conclusion={relayConclusion}
              issueStatus={issue?.status}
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

      {drawerTab !== null && (
        <RightDrawer
          tab={drawerTab}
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

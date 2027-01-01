import { pendingDeliveryBranches, workspaceDeliveryBranches } from '../../../../shared/workspace-delivery'
// 看板主视图：组合数据/交互/筛选/派生五个 hook 与各界面区子组件；卡片经 renderCard 渲染函数产出。
import { useState } from 'react'
import type { Issue, Task } from '../../../../shared/types'
import { describeTaskRuntimeStage, evaluateRuntimeSilence, formatRuntimeAge } from '../../../../shared/runtime-status'
import { currentGitChanges } from '../../../../shared/git-snapshot'
import { canTransitionIssue, validateIssueMove } from '../../../../shared/taskflow'
import { useRuntimeTask } from '../../hooks/useRuntimeStatus'
import { useMeetings } from '../../hooks/useMeetings'
import { meetingPresentation } from '../meeting/meetingViewState'
import { ui } from '../../ui/interaction-center'
import { ISSUE_STATUS_LABELS, PARKED_QUEUED_LABEL, SUSPENDED_RUNNING_LABEL, TASK_STATUS_LABELS, isParkedQueued, isSuspendedRunning, suspendedDetailLabel } from '../../labels'
import { PRIORITY_LABELS } from '../board/boardFilters'
import { IssueIdChip } from '../../ui/IssueIdChip'
import { ForkIssueModal } from '../ForkIssueModal'
import { TransferIssueModal } from '../TransferIssueModal'
import { ChevronDown, CircleAlert, Pause, Pin, Play, RefreshCw, RotateCw } from 'lucide-react'
import { KIND_LABELS } from './boardTree'
import type { FlatBoardCard } from './boardTree'
import { COLUMNS, boardDiffStat, descendantsFlat, elapsed, nodeStatus, relativeBoardTime, updatedAt } from './boardCardMeta'
import { BOARD_EMPTY_ALL_HINT, BOARD_EMPTY_DAY_HINT, EXPIRING_TITLE, boardDayKey, isOverAgeDay } from './boardDay'
import { useBoardData } from './useBoardData'
import { useBoardInteraction } from './useBoardInteraction'
import { useBoardFilters } from './useBoardFilters'
import { useBoardCards } from './useBoardCards'
import { useBoardActions } from './useBoardActions'
import { BoardToolbar } from './boardToolbar'
import { BoardTypeBar } from './boardTypeBar'
import { BoardAdvFilters } from './boardAdvFilters'
import { BoardColumns } from './boardColumns'
import { BoardPinnedStrip } from './boardPinnedStrip'
import { BoardEmptyBanner } from './boardEmptyBanner'
import { BoardRunningLive } from './boardLiveCard'
import { sanitizeRunningBadgeDetail } from './boardLiveModel'

export function BoardView({ tasks, onOpen, onCreate }: { tasks: Task[]; onOpen: (id: string) => void; onCreate?: () => void }) {
  const { meetings, error: meetingsError, refresh: refreshMeetings } = useMeetings()
  const { issues, goals, agents, loading, issuesLoaded, issuesError, refreshIssues, upsertIssue, now } = useBoardData()
  const { menu, setMenu, menuRef, dropTarget, setDropTarget, draggingTask, setDraggingTask, lastHoverRef, expandedChildLists, toggleChildList } = useBoardInteraction()
  const {
    timeScope, setTimeScope, selectedDay, setSelectedDay, todayFloor, query, setQuery, rootOnly, kindFilter,
    highlightRelated, setHighlightRelated, expandedSideCols, advFilters, advOpen, setAdvOpen, cardColor, setCardColor,
    filtering, dayNavPlaceholder, dayNavValue, goTimeScope, clearCardFilters, clearFilters, patchAdvFilters, clearAdvOnly,
    toggleKindFilter, toggleRootOnly, toggleSideColumn
  } = useBoardFilters(now)
  const {
    byTask, meetingByRootId, flatCards, cardKindOf, dayTotal, dayCounts, selectableDays, visibleCount, visibleChildIds,
    kindCounts, agentLabelOf, backendOptions, workdirOptions, labelOptions, agentOptions, advCount, advSummary,
    activeHighlightGroup, setHoveredFamilyId, pinnedNodes, visibleColumns, collapsedSideCols
  } = useBoardCards({ tasks, issues, meetings, goals, agents, now, timeScope, selectedDay, todayFloor, query, rootOnly, kindFilter, highlightRelated, advFilters, expandedSideCols })
  const { starting, togglePin, move, illegalDropFor, startTask, retryTask, continueMeeting } = useBoardActions({ byTask, tasks, upsertIssue, setMenu, draggingTask })
  const [transferTarget, setTransferTarget] = useState<{ task: Task; issue?: Issue } | null>(null)
  const [forkTarget, setForkTarget] = useState<{ task: Task; issue?: Issue } | null>(null)

  const menuEntry = menu ? flatCards.find((entry) => entry.node.task.id === menu.id) : undefined
  const menuIssue = menuEntry?.node.issue ?? (menu ? byTask.get(menu.id) : undefined)
  const menuTask = menuEntry?.node.task ?? (menu ? tasks.find((t) => t.id === menu.id) : undefined)
  const canForkMenuTask = !!menuTask && menuTask.status !== 'running' && !menuTask.officeAgentId && !menuTask.council && !menuTask.meetingId
  const overAgeDay = timeScope === 'day' && selectedDay != null && isOverAgeDay(selectedDay, todayFloor) && dayTotal > 0
  // 列内空态只说真话：库空 / 该范围无卡 / 筛选无匹配 / 单纯空列，四种语义分开
  const columnEmptyTitle = !flatCards.length
    ? BOARD_EMPTY_ALL_HINT
    : !dayTotal
      ? (timeScope === 'today' || timeScope === 'day' ? BOARD_EMPTY_DAY_HINT : timeScope === 'active' ? '暂无活跃 Issue' : '该范围没有 Issue')
      : filtering ? '没有匹配的卡片' : '空'

  const diffBadge = (task: Task) => {
    const stat = boardDiffStat(currentGitChanges(task)?.stat)
    if (!stat) return null
    return <span className="badge board-child-diff" title="完成时抓取的 git 改动统计">{stat.files > 0 && <span>{stat.files}文件</span>}{stat.plus !== undefined && <span className="diff-add">+{stat.plus}</span>}{stat.minus !== undefined && <span className="diff-del">−{stat.minus}</span>}</span>
  }

  const renderCard = (entry: FlatBoardCard) => {
    const { node } = entry
    const { task, issue } = node
    const navigationOnly = task.id.startsWith('meeting:')
    const meeting = navigationOnly ? meetingByRootId.get(task.id) : undefined
    const parked = !navigationOnly && isParkedQueued(task)
    const suspended = !navigationOnly && isSuspendedRunning(task)
    const isLiveCard = !navigationOnly && task.status === 'running'
    const isPinned = !!issue?.pinned
    const kind = cardKindOf(entry)
    const statusKey = nodeStatus(node)
    // 子单列表与列计数同一口径：被筛掉的子单不再出现在母单折叠列表里（含「仅看主单」下的全部隐藏）
    const allWorkers = descendantsFlat(node)
    const workers = allWorkers.filter((child) => visibleChildIds.has(child.node.task.id))
    const done = workers.filter((child) => child.node.task.status === 'done').length
    const childListOpen = expandedChildLists.has(task.id)
    const pending = pendingDeliveryBranches(task.integration)
    const handled = workspaceDeliveryBranches(task.integration)
    const manual = handled.filter(branch => task.integration?.workspaceApplied?.[branch]?.decision)
    const applied = handled.filter(branch => !task.integration?.workspaceApplied?.[branch]?.decision)
    const isRelated = activeHighlightGroup === entry.familyId
    const isDimmed = activeHighlightGroup !== null && activeHighlightGroup !== entry.familyId
    return (
      <article
        key={task.id}
        className={`board-card issue-card${task.status === 'running' && !suspended ? ' fx-running' : ''} kind-${kind} prio-${issue?.priority ?? 'none'} status-${task.status} iss-${statusKey}${parked ? ' is-parked' : ''}${suspended ? ' is-suspended' : ''}${isPinned ? ' is-pinned' : ''}${draggingTask === task.id ? ' is-dragging' : ''}${entry.depth > 0 ? ' is-subcard' : ''}${isRelated ? ' is-related' : ''}${isDimmed ? ' is-dimmed' : ''}`}
        data-card-kind={kind}
        data-task-id={task.id}
        data-root-id={entry.rootId}
        data-family-id={entry.familyId}
        data-depth={entry.depth}
        data-issue-status={statusKey}
        onMouseEnter={() => setHoveredFamilyId(entry.familyId)}
        onMouseLeave={() => setHoveredFamilyId((cur) => (cur === entry.familyId ? null : cur))}
        onClick={(event) => { if (!(event.target as HTMLElement).closest('button, a, input, select')) onOpen(task.id) }}
        onContextMenu={(event) => { if (!issue || navigationOnly) return; event.preventDefault(); event.stopPropagation(); setMenu({ id: task.id, x: Math.min(event.clientX, window.innerWidth - 196), y: Math.min(event.clientY, window.innerHeight - 360) }) }}
        draggable={!!issue && !navigationOnly}
        onDragStart={(event) => { if (navigationOnly) { event.preventDefault(); return } setDraggingTask(task.id); event.dataTransfer.setData('text/task-id', task.id); event.dataTransfer.effectAllowed = 'move' }}
        onDragEnd={() => {
          const hover = lastHoverRef.current
          lastHoverRef.current = null
          const id = draggingTask
          setDraggingTask(null)
          setDropTarget(null)
          // 非法落点松手：drop 不会触发（dragover 未 preventDefault），在此补报原因
          if (id && hover?.illegal) {
            const draggedIssue = byTask.get(id)
            const verdict = draggedIssue ? validateIssueMove(draggedIssue.status, hover.column) : null
            if (verdict && !verdict.ok) ui.toast.error(verdict.error)
          }
        }}
      >
        <div className="board-card-head">
          <span className="issue-identifier">{issue?.identifier ?? (entry.depth > 0 ? `L${entry.depth}` : task.id)}</span>
          {issue && <IssueIdChip id={issue.id} />}
          {isPinned && <span className="badge board-pin-badge" title={issue?.pinNote || '已置顶 / 挂起'}><Pin size={10} aria-hidden="true" /> 置顶</span>}
          {issue && issue.priority !== 'none' && <span className={`badge board-priority priority-${issue.priority}`}>{PRIORITY_LABELS[issue.priority]}</span>}
        </div>
        {entry.lineage && (
          <div className="board-card-lineage" title={entry.lineage}>
            <span className="board-lineage-tier">L{entry.depth}</span>
            <span className="board-lineage-text">{entry.lineage}</span>
          </div>
        )}
        <button type="button" className="board-card-open" onClick={() => onOpen(task.id)} title={task.prompt.slice(0, 120)}>
          <span className="board-card-title">{issue?.title ?? task.title}</span>
        </button>
        {isPinned && issue?.pinNote && <p className="board-card-pin-note" title={issue.pinNote}><Pin size={11} aria-hidden="true" /><span>{issue.pinNote}</span></p>}
        <div className="board-card-tags">
          <span className="board-status-badge"><span className="dot" aria-hidden="true" />{ISSUE_STATUS_LABELS[statusKey]}</span>
          <span className="board-kind-badge">{KIND_LABELS[kind]}</span>
          {!navigationOnly && task.relayProgress && (
            <span className="badge badge-meta" title="当前施工阶段与会话进度">
              第 {task.relayProgress.stage} 阶段
              {task.relayProgress.sessionIndex != null ? ` · 会话 ${task.relayProgress.sessionIndex}` : ''}
              {task.relayProgress.handoffCount != null && task.relayProgress.handoffCount > 0 ? ` · 接力 ${task.relayProgress.handoffCount}` : ''}
            </span>
          )}
          {!navigationOnly && task.relayMode === 'context' && !task.transfer && <span className="badge badge-meta" title="同阶段换会话续做（不升阶）">同阶段续做</span>}
          {!navigationOnly && task.transfer && <span className="badge badge-meta" title="队长转接（不升阶）">转接</span>}
          {task.investigation && <span className="badge badge-meta" title="共享工作区只读调查，不改文件">只读调查</span>}
          {meeting && <span className="badge badge-meta" title={meetingPresentation(meeting).detail}>{meetingPresentation(meeting).label}</span>}
          {parked && <span className="badge badge-parked"><Pause size={10} aria-hidden="true" /> {PARKED_QUEUED_LABEL}</span>}
          {isLiveCard && <RunningBadge task={task} suspended={suspended} now={now} />}
          {!isLiveCard && workers.length > 0 && <span className="badge badge-meta" title="下属独立子单完成情况">子单 {done}/{workers.length}</span>}
          {!navigationOnly && pending.length > 0 && <span className="badge badge-parked" title={pending.join('、')}>待合入 {pending.length}</span>}
          {!navigationOnly && applied.length > 0 && <span className="badge" title={applied.join('、')}>已应用，未提交 {applied.length}</span>}
          {!navigationOnly && manual.length > 0 && <span className="badge" title={manual.join('、')}>已人工处理 {manual.length}</span>}
          {!navigationOnly && !!task.integration?.heldBranches?.length && <span className="badge badge-meta" title="执行失败或审核退回的分支，需在 Git 任务交付中决定合入或清理">待处理分支 {task.integration.heldBranches.length}</span>}
          {issue?.labels.filter((label) => label !== '委派').slice(0, 2).map((label) => <span className="badge badge-meta" key={label}>{label}</span>)}
        </div>
        {isLiveCard && (
          <BoardRunningLive
            task={task}
            agentId={task.agentId}
            agentLabel={task.agentId ? agentLabelOf(task.agentId) : ''}
            suspended={suspended}
            now={now}
            workerDone={done}
            workerTotal={workers.length}
          />
        )}
        <div className="board-card-meta">
          {!isLiveCard && task.agentId && <span className="board-agent-name" title={`队员：${agentLabelOf(task.agentId)}`}>{agentLabelOf(task.agentId)}</span>}
          <span className="badge board-backend">{task.backend}</span>
          {diffBadge(task)}
          <span className="board-elapsed" title="执行耗时">{elapsed(task, now)}</span>
          <time className="board-updated" dateTime={new Date(updatedAt(node)).toISOString()} title={new Date(updatedAt(node)).toLocaleString()}>{relativeBoardTime(updatedAt(node), now)}</time>
        </div>
        {parked && <button type="button" className="btn board-card-start" disabled={starting === task.id} onClick={() => void startTask(task.id)}><Play size={11} aria-hidden="true" /> 启动</button>}
        {entry.depth === 0 && (meeting ? meeting.flow === 3 && meeting.status === 'failed' : !navigationOnly && (task.status === 'failed' || task.status === 'cancelled')) && (
          <button
            type="button"
            className="btn board-card-start"
            disabled={starting === task.id}
            title={meeting ? '从会议中断处继续：保留已有发言、上下文与成员会话，从未完成阶段继续（不是从头开始）' : '重新运行本执行'}
            onClick={() => void (meeting ? continueMeeting(meeting.id, task.id) : retryTask(task.id))}
          >
            <RotateCw size={11} aria-hidden="true" />
            {meeting ? '从失败处继续' : '重新运行'}
          </button>
        )}
        {entry.depth > 0 && (node.task.status === 'failed' || node.task.status === 'cancelled') && (
          <button
            type="button"
            className="btn board-card-start"
            disabled={starting === node.task.id}
            title="重新运行本子单（领队在环时结果照常回灌）"
            onClick={() => void retryTask(node.task.id)}
          >
            <RotateCw size={11} aria-hidden="true" /> 重新运行
          </button>
        )}
        {workers.length > 0 && (
          <div
            className="board-workers"
            data-child-root={task.id}
            draggable
            // 折叠项自身成为拖拽源并被取消：按住子单行拖动不得拖起整张母单卡
            onDragStart={(event) => { event.preventDefault(); event.stopPropagation() }}
          >
            <button type="button" className="board-workers-toggle" aria-expanded={childListOpen} onClick={(event) => { event.stopPropagation(); toggleChildList(task.id) }}>
              <ChevronDown size={11} aria-hidden="true" className={childListOpen ? '' : 'is-flipped'} />
              <span>{workers.length !== allWorkers.length ? `子单 ${workers.length} / ${allWorkers.length}` : `子单 ${workers.length}`} · 已完成 {done}</span>
            </button>
            {childListOpen && (
              <div className="board-child-list">
                {workers.map(({ node: child, level }) => {
                  const childStatus = nodeStatus(child)
                  return (
                    <button
                      type="button"
                      key={child.task.id}
                      className="board-child-row"
                      data-child-task-id={child.task.id}
                      title={child.issue?.title ?? child.task.title}
                      onClick={(event) => { event.stopPropagation(); onOpen(child.task.id) }}
                    >
                      <span className={`dot board-col-dot-${childStatus}`} aria-hidden="true" />
                      {level > 1 && <span className="board-child-tier">L{level}</span>}
                      {child.task.investigation && <span className="board-child-tier" title="共享工作区只读调查">只读</span>}
                      <span className="board-child-title">{child.issue?.title ?? child.task.title}</span>
                      <span className="board-child-backend">{child.task.backend}</span>
                      <span className={`board-child-run run-${child.task.status}`}>{TASK_STATUS_LABELS[child.task.status]}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
        {task.status === 'running' && !suspended && <span className="fx-ring" aria-hidden="true"><i /></span>}
      </article>
    )
  }

  const emptyBanner = <BoardEmptyBanner loading={loading} visibleCount={visibleCount} totalCards={flatCards.length} dayTotal={dayTotal} timeScope={timeScope} selectedDay={selectedDay} todayFloor={todayFloor} goTimeScope={goTimeScope} clearCardFilters={clearCardFilters} />

  return (
    <div className="board-page">
      <div className="issues-toolbar board-toolbar">
        <BoardToolbar
          loading={loading} visibleCount={visibleCount} dayTotal={dayTotal} timeScope={timeScope} goTimeScope={goTimeScope}
          query={query} setQuery={setQuery} dayNavPlaceholder={dayNavPlaceholder} dayNavValue={dayNavValue}
          selectableDays={selectableDays} dayCounts={dayCounts} todayFloor={todayFloor} selectedDay={selectedDay}
          setSelectedDay={setSelectedDay} setTimeScope={setTimeScope} collapsedSideCols={collapsedSideCols}
          illegalDropFor={illegalDropFor} dropTarget={dropTarget} setDropTarget={setDropTarget} lastHoverRef={lastHoverRef}
          move={move} toggleSideColumn={toggleSideColumn} onCreate={onCreate}
        />
        <BoardTypeBar
          kindCounts={kindCounts} kindFilter={kindFilter} toggleKindFilter={toggleKindFilter}
          advCount={advCount} advOpen={advOpen} setAdvOpen={setAdvOpen} advSummary={advSummary}
          rootOnly={rootOnly} toggleRootOnly={toggleRootOnly} highlightRelated={highlightRelated} setHighlightRelated={setHighlightRelated}
          cardColor={cardColor} setCardColor={setCardColor} filtering={filtering} timeScope={timeScope} clearFilters={clearFilters}
        />
        {advOpen && (
          <BoardAdvFilters
            advFilters={advFilters} patchAdvFilters={patchAdvFilters} agentOptions={agentOptions}
            backendOptions={backendOptions} workdirOptions={workdirOptions} labelOptions={labelOptions}
            advSummary={advSummary} clearAdvOnly={clearAdvOnly}
          />
        )}
      </div>

      {issuesError && (
        <div className="data-state-banner data-state-stale" role="status">
          <CircleAlert size={14} />
          <span>{issuesLoaded ? '显示上次成功的 Issue 快照：' : '看板加载失败：'}{issuesError}</span>
          <button className="btn" type="button" onClick={() => void refreshIssues()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin' : ''} /> 重试
          </button>
        </div>
      )}
      {meetingsError && (
        <div className="data-state-banner" role="status">
          <span>会议目录读取失败：{meetingsError}</span>
          <button className="btn" onClick={() => void refreshMeetings()}>重试会议</button>
        </div>
      )}
      {overAgeDay && (
        <div className="board-day-head" data-day-key={selectedDay == null ? 'all' : boardDayKey(selectedDay)}>
          <span className="board-expiring-badge" title={EXPIRING_TITLE}>超出 30 天终态将自动清理</span>
        </div>
      )}

      {pinnedNodes.length > 0 && (
        <BoardPinnedStrip pinnedNodes={pinnedNodes} onOpen={onOpen} setForkTarget={setForkTarget} togglePin={togglePin} />
      )}

      {emptyBanner}

      <BoardColumns
        cardColor={cardColor} visibleColumns={visibleColumns} expandedSideCols={expandedSideCols}
        toggleSideColumn={toggleSideColumn} illegalDropFor={illegalDropFor} dropTarget={dropTarget}
        setDropTarget={setDropTarget} lastHoverRef={lastHoverRef} move={move} loading={loading}
        issuesCount={issues.length} renderCard={renderCard} columnEmptyTitle={columnEmptyTitle} draggingTask={draggingTask}
      />

      {menu && menuIssue && (
        <div className="board-context-menu" ref={menuRef} role="menu" style={{ left: menu.x, top: menu.y }} onClick={(event) => event.stopPropagation()}>
          <button role="menuitem" onClick={() => { setMenu(null); onOpen(menu.id) }}>打开 Issue</button>
          <button role="menuitem" onClick={() => void togglePin(menuIssue)}>{menuIssue.pinned ? '取消置顶 / 取消挂起' : '置顶 / 挂起到看板顶部'}</button>
          {menuTask && <button role="menuitem" disabled={!canForkMenuTask} onClick={() => { const t = menuTask; const i = menuIssue; setMenu(null); if (canForkMenuTask) setForkTarget({ task: t, issue: i }) }}>Fork 为新 Issue…</button>}
          {menuTask && !menuTask.parentTaskId && !menuTask.officeAgentId && !menuTask.council && !menuTask.meetingId && <button role="menuitem" onClick={() => { setTransferTarget({ task: menuTask, issue: menuIssue }); setMenu(null) }}>转接指定队长…</button>}
          <div className="board-context-separator" />
          {COLUMNS.filter((column) => column.key !== menuIssue.status && canTransitionIssue(menuIssue.status, column.key)).map((column) => (
            <button key={column.key} role="menuitem" onClick={() => void move(menu.id, column.key)}>移到「{column.label}」</button>
          ))}
        </div>
      )}

      <TransferIssueModal open={transferTarget !== null} sourceTask={transferTarget?.task ?? null} sourceIssue={transferTarget?.issue ?? null} onClose={() => setTransferTarget(null)} onTransferred={(res) => { setTransferTarget(null); if (res.issue) upsertIssue(res.issue); if (res.taskId) onOpen(res.taskId) }} />
      <ForkIssueModal
        open={forkTarget !== null}
        sourceTask={forkTarget?.task ?? null}
        sourceIssue={forkTarget?.issue ?? null}
        onClose={() => setForkTarget(null)}
        onCreated={(res) => {
          setForkTarget(null)
          if (res.sourceIssue) upsertIssue(res.sourceIssue)
          if (res.issue) upsertIssue(res.issue)
          if (res.taskId) onOpen(res.taskId)
        }}
      />
    </div>
  )
}

function RunningBadge({ task: item, suspended, now }: { task: Task; suspended: boolean; now: number }) {
  const task = useRuntimeTask(item)
  if (task.runtimeStatus) {
    const stageSummary = describeTaskRuntimeStage(task)
    const silence = evaluateRuntimeSilence(task.runtimeStatus, now)
    const ageText = silence.stageElapsedMs >= 1000 ? formatRuntimeAge(silence.stageElapsedMs) : ''
    const shortLabel = stageSummary?.shortLabel ?? task.runtimeStatus.label
    const stageText = ageText ? `${shortLabel} · ${ageText}` : shortLabel
    const safeDetail = sanitizeRunningBadgeDetail(task.runtimeStatus.phase, stageSummary?.detail)
    const fullTip = `${stageSummary?.label ?? task.runtimeStatus.label}${safeDetail ? `：${safeDetail}` : ''}${stageSummary?.afterReply ? '（回复已出）' : ''}`
    if (suspended) {
      return (
        <span
          className="badge badge-suspended board-stage-pill is-suspended"
          title={`${suspendedDetailLabel(task)} · ${fullTip}`}
        >
          <span className="board-stage-dot" aria-hidden="true" />
          {SUSPENDED_RUNNING_LABEL} · {shortLabel}
        </span>
      )
    }
    const pillTone = silence.state === 'stalled'
      ? 'is-stalled'
      : silence.state === 'quiet'
        ? 'is-quiet'
        : stageSummary?.afterReply
          ? 'is-after-reply'
          : ''
    return (
      <span
        className={`board-running-label board-stage-pill${pillTone ? ` ${pillTone}` : ''}`}
        title={fullTip}
      >
        <span className="board-stage-dot" aria-hidden="true" />
        {stageText}
      </span>
    )
  }
  return suspended
    ? <span className="badge badge-suspended" title={suspendedDetailLabel(task)}>{SUSPENDED_RUNNING_LABEL}</span>
    : <span className="board-running-label">运行中</span>
}

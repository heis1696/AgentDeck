import { AlertCircle, ArrowDown, Check, ChevronDown, ChevronRight, ChevronUp, Copy, Search, Undo2, X, Zap } from 'lucide-react'
import { Component, Fragment, createContext, memo, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { BorrowCard, ContinueCard, CouncilCard, DelegateCard, FamilyNoteChip, FollowUpCard, InvestigateCard, Markdown, RelayConclusionCard, ReviewChip, RoundChip, renderStreamingMarkers } from '../Markdown'
import { BackgroundFileClue } from './BackgroundWaitBanner'
import { ConsultCard } from './ConsultCard'
import { DispatchFactStrip, dispatchSummarySearchText, isDispatchFactStripHidden } from './DispatchFactStrip'
import { ChatResources, ChatText, OpenResource } from '../ChatResources'
import { TodoCard } from './TodoCard'
import { previewDirectory, worktreeReclaimed } from '../../ui/openWorkspacePreview'
import type { ConsultRecord } from '../../../../shared/consult'
import { summarizeDispatchSpan, type DispatchSpanSummary, type RequestSpanCloseState } from '../../../../shared/dispatch-identity'
import { bridge, fmtClockTime, fmtDuration, fmtFullTime, fmtTime } from '../../api'
import { PARKED_QUEUED_LABEL } from '../../labels'
import type { MonitorEventData, MonitorEventKind, ProtocolActionData, Task, TaskEvent } from '../../../../shared/types'
import type { DetachedMonitorGroup, MonitorTimelineEntry, MonitorTimelineGroup, Turn, TurnItem, WorkLogEntry } from '../../hooks/turnModel'
import { findLastReportItemIndex, mergeTurnUsage, mergeWorkLogEntries, navSummary } from '../../hooks/turnModel'
import { isRetryNotice } from '../../hooks/retryState'
import { isComposingKey, ui, type DockEditMetadata } from '../../ui/interaction-center'
import { MinimapRail } from '../../ui/MinimapRail'
import { scrollElementTo } from '../../ui/motion'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'
import { buildResponseGroups, groupDetachedMonitors, startsResponse } from './turnResponse'
import { ToolLogLine } from './ToolLogLine'
import { describeTool, resolveWorkToolNames, toolLogData, toolSnapshotText, workToolKey } from './toolPresentation'

interface TimelineOptions {
  taskId: string
  dockRootId?: string
  snapshotOnly: boolean
  childTasks?: readonly Task[]
  consults?: readonly ConsultRecord[]
  pinnedSplitId?: string | null
  onFocusNode?: (nodeId: string) => void
  onPinSplit?: (taskId: string, title: string) => void
  onPinConsultSplit?: (consultId: string, parentTaskId: string, title: string) => void
}

const TimelineOptionsContext = createContext<TimelineOptions>({ taskId: '', snapshotOnly: false })
/** 贴底阈值：与宿主 activeNav 判定同源，滚动只剩不到一行半就算「跟随最新」 */
export const FOLLOW_EPSILON = 40

function EditBadge({ edit, seq }: { edit: DockEditMetadata; seq: number }) {
  const { taskId, dockRootId, snapshotOnly } = useContext(TimelineOptionsContext)
  if (!edit || typeof edit.file !== 'string' || !edit.file) return null
  const name = edit.file.split(/[\\/]/).pop() || edit.file
  const dockId = `file:${taskId}:${seq}:${edit.file}`
  const open = () => {
    const payload = {
      ...edit,
      taskId,
      diffNote: snapshotOnly ? '历史执行：仅显示工具参数快照，未读取当前工作区改动' : '工具入参快照，正在读取 git 改动…'
    }
    const item = { id: dockId, kind: 'file' as const, title: name, payload }
    const handle = dockRootId ? ui.dock.open(item, { rootId: dockRootId }) : ui.dock.open(item)
    if (snapshotOnly) return
    void bridge.tasks.fileDiff(taskId, edit.file).then((r) => {
      if (!r) { ui.dock.update(handle, { payload: { diffNote: 'git diff 未返回数据，当前为工具入参快照' } }); return }
      const patch = r.ok
        ? r.diff || r.binary
          ? { diff: r.diff, additions: r.additions ?? edit.additions, deletions: r.deletions ?? edit.deletions, binary: r.binary, truncated: r.truncated === true, diffNote: r.binary ? '二进制文件有未提交改动，无法显示内容' : 'git 未提交 diff（工作区 + 暂存）' }
          : { diffNote: `git 显示无未提交改动（${r.note ?? 'clean'}）——回退为工具入参快照` }
        : { diffNote: `git diff 不可用（${r.error ?? r.code ?? '失败'}）——回退为工具入参快照` }
      ui.dock.update(handle, { payload: patch })
    }).catch((cause) => { ui.dock.update(handle, { payload: { diffNote: `git diff 读取失败：${cause instanceof Error ? cause.message : String(cause)}；当前为工具入参快照` } }) })
  }
  return <button type="button" className="timeline-edit-badge" title={edit.file} aria-label={`查看 ${edit.file}，新增 ${edit.additions} 行，删除 ${edit.deletions} 行`} onClick={open}><span className="timeline-edit-name">{name}</span><span className="edit-added">+{edit.additions}</span><span className="edit-deleted">-{edit.deletions}</span></button>
}

const MONITOR_KIND_LABELS: Record<MonitorEventKind, string> = {
  'background-task': '后台任务',
  'child-task': '子单等待',
  'dispatch-ack': '派单回执',
  turn: '回合',
  'tool-call': '工具调用',
  'worktree-build': '建工作树',
  'external-process': '外部进程'
}

function workDurationLabel(elapsed: number) {
  if (elapsed <= 0) return ''
  return elapsed < 1000 ? `${Math.max(1, Math.round(elapsed))}ms` : fmtDuration(elapsed)
}

function summarizeWorkTools(work: readonly TaskEvent[]) {
  const counts = { mcp: 0, reads: 0, commands: 0, edits: 0, other: 0 }
  const startsById = new Set<string>()
  const startsByName = new Set<string>()
  const startsWithoutId = new Set<string>()
  let elapsed = 0
  let toolCallCount = 0
  let unnamedResults = 0
  for (const event of work) {
    if (event.kind !== 'tool') continue
    const data = toolLogData(event)
    const id = workToolKey(event, data.toolId)
    const name = event.text?.trim().toLowerCase()
    if (data.phase === 'result') {
      if (typeof data.durationMs === 'number' && Number.isFinite(data.durationMs)) elapsed += data.durationMs
      if (!name) {
        if (!id || !startsById.has(id)) unnamedResults++
        continue
      }
      // Older records may omit the start or the ID. Count a named outcome when no preceding start could account for it.
      if (id ? startsById.has(id) || startsWithoutId.has(name) : startsByName.has(name)) continue
    } else {
      if (id) startsById.add(id)
      if (name) {
        startsByName.add(name)
        if (!id) startsWithoutId.add(name)
      }
    }
    toolCallCount++
    counts[describeTool(event.text).kind]++
  }
  toolCallCount ||= unnamedResults
  const parts = Object.entries(counts)
    .filter(([kind, count]) => count > 0 && (kind !== 'other' || toolCallCount > count))
    .map(([kind, count]) => ({
      key: kind,
      label: `${kind === 'mcp' ? 'MCP' : kind === 'reads' ? '读取' : kind === 'commands' ? '命令' : kind === 'edits' ? '编辑' : '调用'} ${count}`
    }))
  return { toolCallCount, parts, elapsed, durationLabel: workDurationLabel(elapsed) }
}

/** 监测摘要芯片：按 monitorKind 分组显示，存活且非失管监测附加 .is-live */
const MonitorChips = memo(function MonitorChips({ monitors }: { monitors?: readonly MonitorTimelineGroup[] }) {
  const summary = useMemo(() => {
    if (!monitors?.length) return []
    const byKind = new Map<MonitorEventKind, { count: number; live: boolean }>()
    for (const group of monitors) {
      const live = group.latest.data.phase !== 'ended' && !group.orphaned && !group.latest.data.orphaned
      const existing = byKind.get(group.monitorKind)
      if (existing) {
        existing.count += 1
        if (live) existing.live = true
      } else {
        byKind.set(group.monitorKind, { count: 1, live })
      }
    }
    return [...byKind.entries()].map(([kind, info]) => ({
      kind,
      label: `${MONITOR_KIND_LABELS[kind] ?? kind} ${info.count}`,
      live: info.live
    }))
  }, [monitors])
  if (!summary.length) return null
  return (
    <>
      {summary.map((chip) => (
        <span key={chip.kind} className={`tool-chip is-monitor${chip.live ? ' is-live' : ''}`}>
          {chip.label}
        </span>
      ))}
    </>
  )
})

const UsageBadge = memo(function UsageBadge({ usage }: { usage: Record<string, unknown> }) {
  const num = (...keys: string[]) => {
    for (const k of keys) {
      const value = usage[k]
      if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return undefined
  }
  const tokens = num('totalTokens', 'total_tokens', 'tokenCount')
  const rawInput = num('inputTokens', 'input_tokens', 'inputTokenCount', 'promptTokens')
  const cacheRead = num('cache_read_input_tokens', 'cacheReadInputTokens')
  const cacheCreate = num('cache_creation_input_tokens', 'cacheCreationInputTokens')
  const input = rawInput !== undefined || cacheRead !== undefined || cacheCreate !== undefined
    ? (rawInput ?? 0) + (cacheRead ?? 0) + (cacheCreate ?? 0)
    : undefined
  const output = num('outputTokens', 'output_tokens', 'outputTokenCount', 'completionTokens')
  const duration = num('durationMs', 'duration_ms', 'elapsedMs')
  const cost = num('costUsd', 'cost_usd', 'costUSD', 'total_cost_usd')
  const rounds = num('numTurns', 'num_turns')
  const effectiveTotal = tokens ?? ((input ?? 0) + (output ?? 0))
  const parts: string[] = []
  if (effectiveTotal > 0) parts.push(`${usage.usageScope === 'session' || 'cached_input_tokens' in usage ? '会话累计 ' : ''}${effectiveTotal.toLocaleString()} tokens`)
  if (input != null && output != null && (input > 0 || output > 0)) parts.push(`in ${input.toLocaleString()} / out ${output.toLocaleString()}`)
  const durText = duration != null && duration > 0 ? fmtDuration(duration) : ''
  if (durText) parts.push(durText)
  if (cost != null && cost > 0) parts.push(`CLI 费用快照 $${cost.toFixed(4)}`)
  if (rounds != null && rounds > 0) parts.push(`${rounds} 轮`)
  return parts.length ? <span className="bubble-usage">{parts.join(' · ')}</span> : null
})

/** 兼容外部手造 Turn 直接挂载 turn.monitors 而未写入任一 work.monitors 的情况：
 *  仅把未被任何 work 块引用的残留监测组归并进工作过程，确保绝不落到消息后面。 */
function resolveTurnRenderItems(turn: Turn): readonly TurnItem[] {
  if (!turn.monitors?.length) return turn.items
  const attached = new Set<MonitorTimelineGroup>()
  const attachedKeys = new Set<string>()
  for (const item of turn.items) {
    if (item.type !== 'work' || !item.monitors?.length) continue
    for (const group of item.monitors) {
      attached.add(group)
      attachedKeys.add(`${group.monitorId}:${group.firstSeq}`)
    }
  }
  const extra = turn.monitors.filter(
    (group) => !attached.has(group) && !attachedKeys.has(`${group.monitorId}:${group.firstSeq}`)
  )
  if (extra.length === 0) return turn.items
  const sortedExtra = [...extra].sort((a, b) => a.firstSeq - b.firstSeq)
  const items = turn.items.map((item) => (item.type === 'work' ? { ...item } : item))
  let lastWorkIdx = -1
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].type === 'work') {
      lastWorkIdx = i
      break
    }
  }
  if (lastWorkIdx >= 0) {
    const target = items[lastWorkIdx] as Extract<TurnItem, { type: 'work' }>
    target.monitors = [...(target.monitors ?? []), ...sortedExtra].sort((a, b) => a.firstSeq - b.firstSeq)
    return items
  }
  const reportIdx = findLastReportItemIndex(items)
  const insertAt = reportIdx >= 0 ? reportIdx : items.length
  items.splice(insertAt, 0, { type: 'work', work: [], monitors: sortedExtra })
  return items
}

/** 回合起始时间：优先回合模型记录的真实起始时间戳（user 发起时刻），
 *  历史/手造回合缺省时回退扫描第一个带时间戳的工作（含纯 monitors）或协作动作事件 */
function turnTime(turn: Turn): number {
  if (typeof turn.startedAt === 'number' && Number.isFinite(turn.startedAt) && turn.startedAt > 0) return turn.startedAt
  for (const item of turn.items) {
    if (item.type === 'work') {
      if (item.work.length && item.work[0].ts) return item.work[0].ts
      const monitorTs = item.monitors?.[0]?.entries[0]?.ts
      if (monitorTs) return monitorTs
    }
    if (item.type === 'action' && item.ts) return item.ts
  }
  if (turn.monitors?.length) {
    const monitorTs = turn.monitors[0].entries[0]?.ts
    if (monitorTs) return monitorTs
  }
  return 0
}

function matchChildForAction(childTasks: readonly Task[] | undefined, prompt: string, to: string, childId?: string): Task | undefined {
  if (!childTasks?.length) return undefined
  // 结构化动作带 childId 时优先按 id 精确匹配，绕开 prompt 前缀模糊比对的误命中
  if (childId) {
    const byId = childTasks.find((item) => item.id === childId)
    if (byId) return byId
  }
  const full = prompt.trim()
  if (full) {
    const byFull = childTasks.find((item) => item.prompt.includes(full))
    if (byFull) return byFull
  }
  const needle = full.slice(0, 60)
  if (needle) {
    const byPrompt = childTasks.find((item) => item.prompt.includes(needle) || needle.includes(item.prompt.trim().slice(0, 60)))
    if (byPrompt) return byPrompt
  }
  const target = to.trim().toLowerCase()
  if (target) {
    return childTasks.find((item) => item.backend.toLowerCase() === target || item.title.toLowerCase().includes(target))
  }
  return undefined
}

/** MCP 结构化协作动作渲染（与 Markdown XML 通道共用同一套特殊卡片/芯片视觉） */
const ProtocolActionCard = memo(function ProtocolActionCard({ action }: { action: ProtocolActionData }) {
  const { taskId, dockRootId, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit } = useContext(TimelineOptionsContext)
  switch (action.kind) {
    case 'todo':
      return <TodoCard todos={action.todos} />
    case 'ask_user':
      return <div className="uq-history">
        <strong>选项询问{action.title ? ` · ${action.title}` : ''}</strong>
        {action.description && <p>{action.description}</p>}
        {action.questions.map((item, index) => <div className="uq-history-question" key={index}>
          <div>{index + 1}. {item.question}</div>
          <div className="uq-history-options">{item.options.map((option, optionIndex) => <span key={optionIndex}>{option}</span>)}</div>
        </div>)}
      </div>
    case 'delegate': {
      const child = matchChildForAction(childTasks, action.prompt, action.to, action.childId)
      return (
        <DelegateCard
          to={action.to}
          reason={action.reason}
          prompt={action.prompt}
          status={child?.status}
          onEnter={child && onFocusNode ? () => onFocusNode(child.id) : undefined}
          onSplit={child && onPinSplit ? () => onPinSplit(child.id, child.title) : undefined}
        />
      )
    }
    case 'followup': {
      const child = matchChildForAction(childTasks, action.prompt, action.to, action.childId)
      return (
        <FollowUpCard
          to={action.to}
          reason={action.reason}
          prompt={action.prompt}
          status={child?.status}
          onEnter={child && onFocusNode ? () => onFocusNode(child.id) : undefined}
          onSplit={child && onPinSplit ? () => onPinSplit(child.id, child.title) : undefined}
        />
      )
    }
    case 'continue':
      return <ContinueCard start={action.start} mode={action.mode} brief={action.brief} />
    case 'conclude_relay':
      return <RelayConclusionCard status={action.status} summary={action.summary} completedPhases={action.completedPhases} remainingPhases={action.remainingPhases} />
    case 'family_note':
      return <FamilyNoteChip op={action.op} noteId={action.noteId} content={action.content} authorName={action.authorName} />
    case 'round':
      return <RoundChip outcome={action.outcome} reason={action.reason} />
    case 'review':
      return <ReviewChip of={action.of} verdict={action.verdict} note={action.note} />
    case 'consult': {
      const lookupId = action.consultId || action.continueConsultId
      const record = lookupId ? consults?.find((item) => item.id === lookupId) : undefined
      const child = matchChildForAction(childTasks, action.prompt, action.to, action.childTaskId ?? record?.childTaskId)
      const handleEnter = record && onFocusNode
        ? () => onFocusNode(`consult:${record.id}`)
        : child && onFocusNode
          ? () => onFocusNode(child.id)
          : undefined
      const handleSplit = record
        ? () => {
            const title = `咨询 · ${record.targetAgentName}`
            if (onPinConsultSplit) {
              onPinConsultSplit(record.id, record.parentTaskId, title)
              return
            }
            const item = {
              id: `consult:${record.id}`,
              kind: 'consult' as const,
              title,
              payload: { taskId: record.parentTaskId, consultId: record.id }
            }
            if (dockRootId) ui.dock.open(item, { rootId: dockRootId })
            else ui.dock.open(item)
          }
        : child && onPinSplit
          ? () => onPinSplit(child.id, child.title)
          : undefined
      return (
        <ConsultCard
          to={action.to}
          reason={action.reason}
          prompt={action.prompt}
          consultId={action.consultId}
          continueConsultId={action.continueConsultId}
          round={action.round}
          record={record}
          fallbackStatus={child?.status}
          isSplitActive={Boolean(record && pinnedSplitId === `consult:${record.id}`)}
          onEnter={handleEnter}
          onSplit={handleSplit}
        />
      )
    }
    case 'investigate': {
      const invChildren = childTasks?.filter((item) => item.investigation)
      const child = matchChildForAction(invChildren?.length ? invChildren : childTasks, action.prompt, action.to)
      return (
        <InvestigateCard
          to={action.to}
          reason={action.reason}
          prompt={action.prompt}
          status={child?.status}
          onEnter={child && onFocusNode ? () => onFocusNode(child.id) : undefined}
          onSplit={child && onPinSplit ? () => onPinSplit(child.id, child.title) : undefined}
        />
      )
    }
    case 'council':
      return (
        <CouncilCard
          topic={action.topic}
          rounds={action.rounds}
          members={action.members}
          onOpen={() => {
            if (onFocusNode) {
              onFocusNode(`council:${action.councilId}`)
              return
            }
            const item = {
              id: `council:${action.councilId}`,
              kind: 'council' as const,
              title: `脑内会议 · ${action.topic.slice(0, 18)}`,
              payload: { taskId, councilId: action.councilId }
            }
            if (dockRootId) ui.dock.open(item, { rootId: dockRootId })
            else ui.dock.open(item)
          }}
        />
      )
    case 'borrow': {
      const borrowChild = action.childTaskId
        ? childTasks?.find((item) => item.id === action.childTaskId)
        : action.borrowId
          ? childTasks?.find((item) => item.borrow?.borrowId === action.borrowId)
          : undefined
      return (
        <BorrowCard
          to={action.to}
          mode={action.mode}
          reason={action.reason}
          prompt={action.prompt}
          status={action.status}
          grant={action.grant}
          onEnter={borrowChild && onFocusNode ? () => onFocusNode(borrowChild.id) : undefined}
          onSplit={borrowChild && onPinSplit ? () => onPinSplit(borrowChild.id, borrowChild.title) : undefined}
        />
      )
    }
  }
})

/** 一个气泡右上角的悬浮动作（复制原文）：只在 hover / 键盘聚焦时出现，不占版面 */
function BubbleTools({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(timer.current), [])
  return <div className="bubble-tools">
    <button
      type="button"
      className={`bubble-tool${copied ? ' is-copied' : ''}`}
      title={`复制${label}`}
      aria-label={`复制${label}`}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true)
          ui.toast.success(`${label}已复制`)
          clearTimeout(timer.current)
          timer.current = setTimeout(() => setCopied(false), 1600)
        }).catch(() => ui.toast.error('复制失败'))
      }}
    >
      {copied ? <Check size={12} className="bubble-tool-flag" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      {copied && <span className="bubble-tool-flag">已复制</span>}
    </button>
  </div>
}

// 迷你导航悬停预览：用户首行 + 最近的回复首行
function turnPreview(turn: Turn): { title: string; body: string } {
  const title = (turn.userText ?? '').split('\n')[0].replace(/\s+/g, ' ').trim()
  let replyText = ''
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i]
    if ((item.type === 'final' || item.type === 'text') && item.text.trim()) { replyText = item.text.trim(); break }
  }
  const bodyLine = replyText.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? ''
  return {
    title: title.length > 46 ? title.slice(0, 46) + '…' : title,
    body: bodyLine.length > 80 ? bodyLine.slice(0, 80) + '…' : bodyLine
  }
}

// ZCode 式回合索引线：固定不随滚动，线组在左缘垂直居中、等距排列；
// 线宽编码回合内容量占比；静默态淡灰、悬停加长提亮（带动画）、当前回合青色高亮；
// 悬停弹出该回合预览，点击跳转；键盘 ↑↓/Home/End 在索引线上同样可走。
const TurnMinimap = memo(function TurnMinimap({ turns, activeNav, onNavigate }: { turns: Turn[]; activeNav: number; onNavigate: (index: number) => void }) {
  return (
    <MinimapRail
      count={turns.length}
      activeIndex={activeNav}
      onNavigate={onNavigate}
      ariaLabel="回合索引"
      labelFor={(index) => `第 ${index + 1} 回合：${navSummary(turns[index], index)}`}
      renderPreview={(index) => {
        const preview = turnPreview(turns[index])
        return (
          <>
            <div className="chat-minimap-pop-head"><span className="chat-minimap-pop-idx">{index + 1}</span>{preview.title || navSummary(turns[index], index)}</div>
            {preview.body && <div className="chat-minimap-pop-body">{preview.body}</div>}
          </>
        )
      }}
    />
  )
})

const LogLine = memo(function LogLine({ event, retryActive, resolvedName }: { event: TaskEvent; retryActive: boolean; resolvedName?: string }) {
  if (event.kind === 'tool') {
    const { phase, edit } = toolLogData(event)
    return <ToolLogLine event={event} resolvedName={resolvedName} editBadge={phase === 'result' && edit ? <EditBadge edit={edit} seq={event.seq} /> : undefined} />
  }
  // 本地时区 HH:mm:ss + 完整日期 tooltip：旧实现用 toISOString().slice(11,19) 是 UTC，时区差 8 小时
  const time = fmtClockTime(event.ts)
  if (!retryActive && isRetryNotice(event)) {
    return <details className="log-line status">
      <summary><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><ChevronRight size={13} className="log-ico" aria-hidden="true" />重试记录</summary>
      <span className="log-text">{event.text}</span>
    </details>
  }
  if (event.kind === 'status') return <div className="log-line status"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><span className="log-status-dot" aria-hidden="true" /><span className="log-text">{event.text}</span></div>
  if (event.kind === 'error') return <div className="log-line error"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><AlertCircle size={11} className="log-ico err" aria-hidden="true" /><span className="log-text">{event.text}</span></div>
  if (event.kind === 'raw' && event.text) return <div className="log-line raw"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><span className="log-text">· {event.text}</span></div>
  return null
})

/** worklog 行上限：头尾留窗 + 中段折叠。运行中展开的也是「尾部活动区」，
 *  完成后自动收起（details 本身）；「显示全部」是用户的否决权，点开后不再折叠。 */
const WORKLOG_HEAD = 12
const WORKLOG_TAIL = 40
const WorkLog = memo(function WorkLog({ work, monitors, autoOpen, activeRetry, searchFocus, live }: { work: TaskEvent[]; monitors?: MonitorTimelineGroup[]; autoOpen: boolean; activeRetry?: TaskEvent; searchFocus?: SearchFocus; live?: boolean }) {
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState(autoOpen)
  const manuallyToggled = useRef(false)
  useEffect(() => { if (!manuallyToggled.current) setOpen(autoOpen) }, [autoOpen])
  const entries = useMemo(() => mergeWorkLogEntries(work, monitors), [work, monitors])
  const resolvedNames = useMemo(() => resolveWorkToolNames(work), [work])
  const { toolCallCount, parts, durationLabel } = useMemo(() => summarizeWorkTools(work), [work])
  // 页内搜索定位到这里：展开工作过程；命中在被折叠的中段时一并显示全部
  const [handledFocus, setHandledFocus] = useState(0)
  if (searchFocus && searchFocus.nonce !== handledFocus) {
    setHandledFocus(searchFocus.nonce)
    const hit = entries.findIndex((entry) => (entry.kind === 'event' ? eventSearchText(entry.event, resolvedNames.get(entry.event)) : monitorSearchText(entry.group)).toLowerCase().includes(searchFocus.query))
    if (hit >= 0) {
      manuallyToggled.current = true
      setOpen(true)
      if (hit >= WORKLOG_HEAD && hit < entries.length - WORKLOG_TAIL) setShowAll(true)
    }
  }
  if (entries.length === 0) return null
  const total = entries.length
  const capped = !showAll && total > WORKLOG_HEAD + WORKLOG_TAIL + 12
  const omitted = capped ? total - WORKLOG_HEAD - WORKLOG_TAIL : 0
  const tailStart = total - WORKLOG_TAIL
  const head = capped ? entries.slice(0, WORKLOG_HEAD) : []
  const tail = capped ? entries.slice(tailStart) : entries
  const hasChips = parts.length > 0 || Boolean(monitors?.length)
  const renderEntry = (entry: WorkLogEntry, globalIdx: number) =>
    entry.kind === 'event'
      ? <LogLine key={`e:${entry.event.seq}:${globalIdx}`} event={entry.event} retryActive={entry.event === activeRetry} resolvedName={resolvedNames.get(entry.event)} />
      : <MonitorGroupRow key={`m:${entry.group.monitorId}:${entry.group.firstSeq}`} group={entry.group} compact />
  return <details className={`worklog${live ? ' is-live' : ''}`} open={open}>
    <summary onClick={(event) => { event.preventDefault(); manuallyToggled.current = true; setOpen((value) => !value) }}>
      {/* 放在 summary 里：折叠时也显示。裁切靠外层，动画只平移内层 */}
      {live && <span className="worklog-laser" aria-hidden="true"><i /></span>}
      <ChevronRight size={13} className="worklog-caret" aria-hidden="true" />
      <span className="worklog-title">工作过程</span>
      {toolCallCount > 0 && <span className="worklog-count">· {toolCallCount} 次调用</span>}
      {hasChips && (
        <span className="tool-chips">
          {parts.map((part) => <span key={part.key} className={`tool-chip is-${part.key}`}>{part.label}</span>)}
          <MonitorChips monitors={monitors} />
        </span>
      )}
      {durationLabel && <span className="worklog-duration">{durationLabel}</span>}
    </summary>
    <div className="worklog-body">
      {capped ? <>
        {head.map((entry, idx) => renderEntry(entry, idx))}
        <div className="worklog-omitted"><button type="button" className="worklog-expand" onClick={() => setShowAll(true)}>⋯ 已折叠 {omitted} 行（长回合防卡顿）· 点开显示全部</button></div>
        {tail.map((entry, idx) => renderEntry(entry, tailStart + idx))}
      </> : entries.map((entry, idx) => renderEntry(entry, idx))}
    </div>
  </details>
})

function monitorSummaryPill(group: MonitorTimelineGroup): { text: string; cls: string } {
  const data = group.latest.data
  if (group.orphaned || data.orphaned) {
    if (data.phase === 'ended' && data.targetOutcome === 'succeeded') return { text: '已结束 · 成功', cls: 'is-done' }
    if (data.phase === 'ended' && data.targetOutcome === 'failed') return { text: '已结束 · 失败', cls: 'is-dead' }
    return { text: '失管 · 存活未知', cls: 'is-unknown' }
  }
  if (data.phase === 'ended') {
    if (data.targetOutcome === 'succeeded') return { text: '已结束 · 成功', cls: 'is-done' }
    if (data.targetOutcome === 'failed') return { text: '已结束 · 失败', cls: 'is-dead' }
    if (data.targetOutcome === 'lost') {
      return data.liveness === 'dead' ? { text: '已停 · 确认退出', cls: 'is-dead' } : { text: '失联 · 存活未知', cls: 'is-unknown' }
    }
    if (data.targetOutcome === 'running') return { text: '已结束 · 仍在跑', cls: 'is-warn' }
    if (data.liveness === 'dead') return { text: '已停', cls: 'is-dead' }
    if (data.liveness === 'alive') return { text: '已结束 · 存活', cls: 'is-warn' }
    return { text: '已结束 · 存活未知', cls: 'is-unknown' }
  }
  if (data.liveness === 'alive') {
    if (data.progress === 'stalled') return { text: '存活 · 停滞', cls: 'is-warn' }
    if (data.progress === 'quiet') return { text: '存活 · 静默', cls: 'is-alive' }
    return { text: '存活', cls: 'is-alive' }
  }
  if (data.liveness === 'dead') return { text: '已停', cls: 'is-dead' }
  return { text: '存活未知', cls: 'is-unknown' }
}

function monitorPhaseLabel(entry: MonitorTimelineEntry): string {
  if (entry.data.reconciled) return '重启对账'
  if (entry.data.phase === 'started') return '开始'
  if (entry.data.phase === 'changed') return '状态变化'
  return '结束'
}

function formatMonitorEvidence(data: MonitorEventData): string {
  const parts = [data.evidenceKind]
  if (data.phase === 'ended') {
    if (data.reasonCode) parts.push(data.reasonCode)
    else if (data.exit) parts.push(data.exit)
    if (data.targetOutcome && data.targetOutcome !== 'unknown') parts.push(data.targetOutcome)
    else parts.push(data.liveness)
  } else {
    parts.push(data.liveness)
    if (data.progress !== 'advancing') parts.push(data.progress)
  }
  return parts.join(' · ')
}

/** 当前要定位的搜索命中；nonce 每次跳转递增，同一处也能重新展开 */
interface SearchFocus { query: string; nonce: number }

function eventSearchText(event: TaskEvent, resolvedName?: string): string {
  if (event.kind !== 'tool') return event.text ?? ''
  const tool = describeTool(resolvedName ?? event.text)
  const { args, preview } = toolLogData(event)
  return [tool.rawName, tool.label, tool.source, toolSnapshotText(args), toolSnapshotText(preview)].join('\n')
}

function monitorSearchText(group: MonitorTimelineGroup): string {
  return [group.target.label ?? group.target.id, ...group.entries.map((entry) => entry.text ?? '')].join('\n')
}

const monitorKey = (group: MonitorTimelineGroup) => `${group.monitorId}:${group.firstSeq}`

/** 命中只在工作过程里（正文、提问、协作卡片都没有）时才需要展开它 */
function matchesOnlyInWork(turn: Turn, query: string): boolean {
  const outside = { ...turn, monitors: undefined, items: turn.items.filter((item) => item.type !== 'work') }
  return !turnSearchText(outside).toLowerCase().includes(query)
}

/** 轻量折叠监测条：同 monitorId 折叠为单行摘要，展开后按时间线列出全部阶段与独立文件线索 */
const MonitorGroupRow = memo(function MonitorGroupRow({ group, compact = false }: { group: MonitorTimelineGroup; compact?: boolean }) {
  const kindLabel = MONITOR_KIND_LABELS[group.monitorKind] ?? group.monitorKind
  const targetLabel = group.target.label || group.target.id
  const pill = monitorSummaryPill(group)
  const startTs = group.entries[0]?.ts ?? group.latest.ts
  const startClock = compact && startTs ? fmtClockTime(startTs) : ''
  const elapsedText = group.latest.data.elapsedMs > 0 ? fmtDuration(group.latest.data.elapsedMs) : ''
  const metaText = elapsedText || (!compact ? fmtClockTime(group.latest.ts) : '')
  return (
    <details className="monitor-group" data-monitor-key={monitorKey(group)}>
      <summary>
        {startClock && <span className="monitor-ts" title={fmtFullTime(startTs) || undefined}>{startClock}</span>}
        <ChevronRight size={12} className="monitor-caret" aria-hidden="true" />
        <span className="monitor-kind-badge">{kindLabel}</span>
        <span className="monitor-target-label" title={targetLabel}>{targetLabel}</span>
        <span className={`monitor-pill ${pill.cls}`}>{pill.text}</span>
        {metaText && <span className="monitor-meta">{metaText}</span>}
        <span className="monitor-steps-count">{group.entries.length} 条记录</span>
      </summary>
      <div className="monitor-body">
        {group.entries.map((entry, idx) => {
          const time = fmtClockTime(entry.ts)
          const phaseLabel = monitorPhaseLabel(entry)
          const evidence = formatMonitorEvidence(entry.data)
          return (
            <Fragment key={`${entry.seq}:${idx}`}>
              <div className="monitor-entry">
                <span className="monitor-entry-ts" title={fmtFullTime(entry.ts) || undefined}>{time || '—'}</span>
                <span className="monitor-entry-phase">{phaseLabel}</span>
                <span className="monitor-entry-text">{entry.text || `${kindLabel} · ${phaseLabel}`}</span>
                <span className="monitor-entry-evidence">{evidence}</span>
              </div>
              {entry.data.fileClue && <BackgroundFileClue clue={entry.data.fileClue} />}
            </Fragment>
          )
        })}
      </div>
    </details>
  )
})

const DetachedMonitorStrip = memo(function DetachedMonitorStrip({ groups }: { groups: readonly MonitorTimelineGroup[] }) {
  if (!groups.length) return null
  const hasReconciled = groups.some((group) => group.reconciled)
  return (
    <div className="monitor-detached-strip" role="note" aria-label={hasReconciled ? '重启对账回合外监测记录' : '回合外监测记录'}>
      <div className="monitor-detached-head">
        <span className="monitor-detached-badge">{hasReconciled ? '重启对账 · 回合外' : '回合外监测'}</span>
        <span>{hasReconciled ? '不归属最新对话回合' : '回合外监测 · 不归属最新回合'}</span>
      </div>
      {groups.map((group) => (
        <MonitorGroupRow key={`${group.monitorId}:${group.firstSeq}`} group={group} />
      ))}
    </div>
  )
})

function isNonEmptyWorkItem(item: Extract<TurnItem, { type: 'work' }>): boolean {
  return item.work.length > 0 || Boolean(item.monitors?.length)
}

const ProcessRoundItems = memo(function ProcessRoundItems({
  items,
  parseProtocolTags,
  searchFocus
}: {
  items: readonly TurnItem[]
  parseProtocolTags: boolean
  searchFocus?: SearchFocus
}) {
  return (
    <>
      {items.map((item, itemIndex) => {
        if (item.type === 'work') {
          if (!isNonEmptyWorkItem(item)) return null
          return <WorkLog key={`w:${itemIndex}`} work={item.work} monitors={item.monitors} autoOpen={false} searchFocus={searchFocus} />
        }
        if (item.type === 'action') {
          return (
            <div className="turn-action" key={`a:${item.seq}:${itemIndex}`}>
              <ProtocolActionCard action={item.action} />
            </div>
          )
        }
        if ((item.type === 'text' || item.type === 'final') && item.text.trim().length > 0) {
          return (
            <div className="bubble agent" key={`r:${itemIndex}`}>
              <BubbleTools text={item.text} label="回复" />
              <Markdown text={item.text} parseProtocolTags={parseProtocolTags} />
            </div>
          )
        }
        return null
      })}
    </>
  )
})

const historyStatus: Record<RequestSpanCloseState, string> = {
  settled: '已完成', incomplete: '未完成', cancelled: '已取消', superseded: '已中断'
}

interface ResponseReport {
  turnIndex: number
  text: string
  usage: Turn['usage']
}

function ReportBubble({ report, parseProtocolTags }: { report: ResponseReport; parseProtocolTags: boolean }) {
  return (
    <div className="bubble agent is-final" data-report-turn={report.turnIndex}>
      <BubbleTools text={report.text} label="回复" />
      <Markdown text={report.text} parseProtocolTags={parseProtocolTags} />
      {report.usage && <UsageBadge usage={report.usage} />}
    </div>
  )
}

const ProcessFoldTurnGroup = memo(function ProcessFoldTurnGroup({
  agentLabel,
  turnsSlice,
  startIndex,
  endIndex,
  processItemsByRound,
  reportText,
  reportTurnIndex,
  closeState,
  snapshotOnly,
  contextLabel,
  parseProtocolTags,
  isSearchHit,
  isSearchCurrent,
  searchMatchSet,
  currentSearchMatch,
  searchFocus,
  expandSignal,
  onRewind,
  rewindDisabled,
  dispatchFactSummary,
  onOpenDispatchChild,
  canOpenDispatchChild
}: {
  agentLabel: string
  turnsSlice: readonly Turn[]
  startIndex: number
  endIndex: number
  processItemsByRound: readonly (readonly TurnItem[])[]
  reportText: string
  reportTurnIndex: number
  closeState?: RequestSpanCloseState
  snapshotOnly: boolean
  contextLabel?: string
  parseProtocolTags: boolean
  isSearchHit: boolean
  isSearchCurrent: boolean
  searchMatchSet: ReadonlySet<number>
  currentSearchMatch: number | undefined
  searchFocus?: SearchFocus
  expandSignal: number
  onRewind: (index: number) => void
  /** 非空 = 当前任务状态不允许回退（运行中/排队中），按钮禁用并说明原因 */
  rewindDisabled?: string
  dispatchFactSummary?: DispatchSpanSummary
  onOpenDispatchChild?: (childTaskId: string) => void
  canOpenDispatchChild?: (childTaskId: string) => boolean
}) {
  const [open, setOpen] = useState(false)
  const [handledSignal, setHandledSignal] = useState(expandSignal)
  if (expandSignal !== handledSignal) {
    setHandledSignal(expandSignal)
    if (expandSignal > 0 && !open) setOpen(true)
  }
  const focusTurn = searchFocus && currentSearchMatch !== undefined ? turnsSlice[currentSearchMatch - startIndex] : undefined
  const workFocus = focusTurn && matchesOnlyInWork(focusTurn, searchFocus!.query) ? searchFocus : undefined
  const [handledFocus, setHandledFocus] = useState(0)
  if (searchFocus && focusTurn && searchFocus.nonce !== handledFocus) {
    setHandledFocus(searchFocus.nonce)
    // 提问和最终回复本来就看得见；命中在中间过程里才展开
    const shown = [focusTurn === turnsSlice[0] ? focusTurn.userText ?? '' : '', reportText].join('\n').toLowerCase()
    if (!open && !shown.includes(searchFocus.query)) setOpen(true)
  }

  const completed = !closeState || closeState === 'settled'
  const isMultiRound = endIndex > startIndex
  const firstTurn = turnsSlice[0]
  const summaryStats = useMemo(() => {
    let toolCallCount = 0
    let durationMs = 0
    const allMonitors: MonitorTimelineGroup[] = []
    let actionCount = 0
    let replyCount = 0
    let workSegmentCount = 0
    for (const items of processItemsByRound) {
      for (const item of items) {
        if (item.type === 'work') {
          if (isNonEmptyWorkItem(item)) workSegmentCount++
          const summary = summarizeWorkTools(item.work)
          toolCallCount += summary.toolCallCount
          durationMs += summary.elapsed
          if (item.monitors?.length) allMonitors.push(...item.monitors)
        } else if (item.type === 'action') {
          actionCount++
        } else if ((item.type === 'text' || item.type === 'final') && item.text.trim().length > 0) {
          replyCount++
        }
      }
    }
    return { allMonitors, actionCount, replyCount, workSegmentCount, toolCallCount, durationLabel: workDurationLabel(durationMs) }
  }, [processItemsByRound])

  const mergedUsage = useMemo(() => {
    let total: Record<string, unknown> | null = null
    for (const turn of turnsSlice) {
      if (turn.usage) total = mergeTurnUsage(total, turn.usage)
    }
    return total
  }, [turnsSlice])

  let startedAt = turnTime(firstTurn)
  if (!startedAt) {
    for (const turn of turnsSlice) {
      const ts = turnTime(turn)
      if (ts > 0) { startedAt = ts; break }
    }
  }
  const turnIndexLabel = snapshotOnly && contextLabel
    ? contextLabel
    : isMultiRound
      ? `回合 ${String(startIndex + 1).padStart(2, '0')}–${String(endIndex + 1).padStart(2, '0')}`
      : `回合 ${String(startIndex + 1).padStart(2, '0')}`
  const metaParts: string[] = []
  if (isMultiRound) metaParts.push(`共 ${turnsSlice.length} 轮`)
  if (summaryStats.replyCount > 0) metaParts.push(`${summaryStats.replyCount} 条回复`)
  if (summaryStats.workSegmentCount > 0) metaParts.push(`${summaryStats.workSegmentCount} 段工作过程`)
  if (summaryStats.toolCallCount > 0) metaParts.push(`${summaryStats.toolCallCount} 次调用`)
  const hasChips = summaryStats.allMonitors.length > 0
    || summaryStats.actionCount > 0
    || Boolean(summaryStats.durationLabel)

  // 单段工作沿用 WorkLog 的折叠和协议卡片。多段或中间回复才需要外层。
  const needsFold = summaryStats.workSegmentCount > 1 || summaryStats.replyCount > 0
  const renderProcess = () => isMultiRound ? (
    turnsSlice.map((roundTurn, roundOffset) => {
      const roundIdx = startIndex + roundOffset
      const roundAt = turnTime(roundTurn)
      const roundItems = processItemsByRound[roundOffset] ?? []
      if (!needsFold && roundOffset === 0 && !roundTurn.sysNotes.length) {
        return <ProcessRoundItems key={roundIdx} items={roundItems} parseProtocolTags={parseProtocolTags} searchFocus={roundIdx === currentSearchMatch ? workFocus : undefined} />
      }
      const roundHit = searchMatchSet.has(roundIdx)
      const roundCurrent = currentSearchMatch === roundIdx
      return (
        <div
          key={roundIdx}
          className={`turn-process-round${roundHit ? ' is-search-hit' : ''}${roundCurrent ? ' is-search-current' : ''}`}
          id={roundIdx > startIndex ? `turn-${roundIdx}` : undefined}
          data-turn-idx={roundIdx > startIndex ? roundIdx : undefined}
        >
          <div className="turn-process-round-head">
            <span className="turn-process-round-label">{`回合 ${String(roundIdx + 1).padStart(2, '0')}`}</span>
            {roundAt > 0 && <time title={fmtFullTime(roundAt) || fmtTime(roundAt)}>{fmtClockTime(roundAt)}</time>}
            {roundTurn.sysNotes.length > 0 && (
              <span className="turn-process-round-note" title={roundTurn.sysNotes.join(' · ')}>
                · <Zap size={10} aria-hidden="true" /> {roundTurn.sysNotes.join(' · ')}
              </span>
            )}
            {!snapshotOnly && roundIdx > startIndex && (
              <button
                type="button"
                className="turn-process-round-rewind"
                disabled={Boolean(rewindDisabled)}
                title={rewindDisabled ?? '预览此回合的检查点'}
                onClick={() => onRewind(roundIdx)}
              >
                <Undo2 size={11} aria-hidden="true" /> 回退
              </button>
            )}
          </div>
          <ProcessRoundItems items={roundItems} parseProtocolTags={parseProtocolTags} searchFocus={roundCurrent ? workFocus : undefined} />
        </div>
      )
    })
  ) : (
    <ProcessRoundItems items={processItemsByRound[0] ?? []} parseProtocolTags={parseProtocolTags} searchFocus={workFocus} />
  )

  return (
    <section
      className={`turn${isSearchHit ? ' is-search-hit' : ''}${isSearchCurrent ? ' is-search-current' : ''}`}
      id={`turn-${startIndex}`}
      data-turn-idx={startIndex}
    >
      <div className="turn-head">
        <span className="turn-index">{turnIndexLabel}</span>
        {startedAt > 0 && <time className="turn-time" title={fmtFullTime(startedAt) || fmtTime(startedAt)}>{fmtTime(startedAt)}</time>}
        <span className={completed ? 'turn-state is-done' : 'turn-state'}>{historyStatus[closeState ?? 'settled']}</span>
        <span className="turn-rule" aria-hidden="true" />
        {!snapshotOnly && startIndex > 0 && (
          <button
            className="turn-rewind-inline"
            type="button"
            disabled={Boolean(rewindDisabled)}
            title={rewindDisabled ?? '预览此回合的检查点'}
            onClick={() => onRewind(startIndex)}
          >
            <Undo2 size={12} aria-hidden="true" /> 回退
          </button>
        )}
      </div>
      {firstTurn.userText != null && (
        <div className="bubble user">
          <pre><ChatText text={firstTurn.userText} /></pre>
          <BubbleTools text={firstTurn.userText} label="提问" />
        </div>
      )}
      {!isMultiRound && firstTurn.sysNotes.length > 0 && (
        <div className="sys-strip">
          {firstTurn.sysNotes.map((note, noteIndex) => (
            <div key={noteIndex} className="sys-note"><Zap size={11} aria-hidden="true" /> {note}</div>
          ))}
        </div>
      )}
      <div className="chat-stream-identity">
        <span className="chat-stream-mark" aria-hidden="true">&#10022;</span>
        <strong>{agentLabel}</strong>
        {startedAt > 0 && <time title={fmtFullTime(startedAt) || undefined}>{fmtClockTime(startedAt)}</time>}
        {completed && <Check size={13} aria-label="已完成" />}
      </div>
      {needsFold ? (
        <details className="turn-process-fold" open={open}>
          <summary onClick={(event) => { event.preventDefault(); setOpen((value) => !value) }}>
            <ChevronRight size={13} className="turn-process-caret" aria-hidden="true" />
            <span className="turn-process-title">执行过程</span>
            {metaParts.length > 0 && <span className="turn-process-meta">· {metaParts.join(' · ')}</span>}
            {hasChips && (
              <span className="tool-chips">
                <MonitorChips monitors={summaryStats.allMonitors} />
                {summaryStats.actionCount > 0 && <span className="tool-chip is-meta">{summaryStats.actionCount} 项协作</span>}
                {summaryStats.durationLabel && <span className="tool-chip is-time">{summaryStats.durationLabel}</span>}
              </span>
            )}
            <span className="turn-process-toggle-hint">{open ? '收起' : '展开'}</span>
          </summary>
          {open && <div className="turn-process-fold-body">{renderProcess()}</div>}
        </details>
      ) : renderProcess()}
      <ReportBubble report={{ turnIndex: reportTurnIndex, text: reportText, usage: mergedUsage }} parseProtocolTags={parseProtocolTags} />
      {dispatchFactSummary && (
        <DispatchFactStrip
          key={dispatchFactSummary.spanId}
          summary={dispatchFactSummary}
          onOpenChild={onOpenDispatchChild}
          canOpenChild={canOpenDispatchChild}
        />
      )}
    </section>
  )
})

const TurnRow = memo(function TurnRow({
  agentLabel,
  turn,
  omitReport,
  tailReport,
  statusLabel,
  activeRetry,
  index,
  streaming,
  pending,
  parked,
  snapshotOnly,
  contextLabel,
  parseProtocolTags,
  isSearchHit,
  isSearchCurrent,
  searchFocus,
  onRewind,
  rewindDisabled,
  dispatchFactSummary,
  onOpenDispatchChild,
  canOpenDispatchChild
}: {
  agentLabel: string
  turn: Turn
  omitReport?: number
  tailReport?: ResponseReport
  statusLabel?: string
  activeRetry?: TaskEvent
  index: number
  streaming: boolean
  pending: boolean
  parked: boolean
  snapshotOnly: boolean
  contextLabel?: string
  parseProtocolTags: boolean
  isSearchHit: boolean
  isSearchCurrent: boolean
  searchFocus?: SearchFocus
  onRewind: (index: number) => void
  /** 非空 = 当前任务状态不允许回退（运行中/排队中），按钮禁用并说明原因 */
  rewindDisabled?: string
  dispatchFactSummary?: DispatchSpanSummary
  onOpenDispatchChild?: (childTaskId: string) => void
  canOpenDispatchChild?: (childTaskId: string) => boolean
}) {
  const items = useMemo(() => {
    const resolved = resolveTurnRenderItems(turn)
    return omitReport === undefined ? resolved : resolved.filter((_, i) => i !== omitReport)
  }, [turn, omitReport])
  const usage = omitReport === undefined ? turn.usage : null
  const completed = turn.done && !statusLabel
  const workFocus = searchFocus && matchesOnlyInWork(turn, searchFocus.query) ? searchFocus : undefined
  const lastItem = items[items.length - 1]
  const endsWithOpenText = lastItem?.type === 'text' && !lastItem.closed
  const finalIndex = items.findIndex((item) => item.type === 'final')
  const startedAt = turnTime(turn)
  let lastBubbleIndex = -1
  let lastWorkIndex = -1
  items.forEach((item, itemIndex) => {
    if (item.type === 'work') lastWorkIndex = itemIndex
    else if (item.type === 'text' || item.type === 'final') lastBubbleIndex = itemIndex
  })
  // 只有尚未收口的活跃回合才挂运行态动效（如 backend_settling 已出最终回复时 turn.done=true，不再误亮激光轨）
  const isTurnLive = streaming && !turn.done
  return (
    <section className={`turn${isTurnLive ? ' is-streaming' : ''}${isSearchHit ? ' is-search-hit' : ''}${isSearchCurrent ? ' is-search-current' : ''}`} id={`turn-${index}`} data-turn-idx={index}>
      <div className="turn-head">
        <span className="turn-index">{snapshotOnly && contextLabel ? contextLabel : `回合 ${String(index + 1).padStart(2, '0')}`}</span>
        {startedAt > 0 && <time className="turn-time" title={fmtFullTime(startedAt) || fmtTime(startedAt)}>{fmtTime(startedAt)}</time>}
        <span className={`turn-state${completed ? ' is-done' : streaming ? ' is-live' : pending ? ' is-pending' : ''}`}>
          {statusLabel ?? (turn.done ? '已完成' : streaming ? '回复中' : pending ? (parked ? PARKED_QUEUED_LABEL : '排队中') : '—')}
        </span>
        <span className="turn-rule" aria-hidden="true" />
        {!snapshotOnly && index > 0 && <button className="turn-rewind-inline" type="button" disabled={Boolean(rewindDisabled)} title={rewindDisabled ?? '预览此回合的检查点'} onClick={() => onRewind(index)}><Undo2 size={12} aria-hidden="true" /> 检查点</button>}
      </div>
      {turn.userText != null && <div className="bubble user"><pre><ChatText text={turn.userText} /></pre><BubbleTools text={turn.userText} label="提问" /></div>}
      {turn.sysNotes.length > 0 && <div className="sys-strip">{turn.sysNotes.map((note, noteIndex) => <div key={noteIndex} className="sys-note"><Zap size={11} aria-hidden="true" /> {note}</div>)}</div>}
      {!streaming && activeRetry?.kind === 'status' && (
        <div className="sys-strip"><div className="sys-note"><Zap size={11} aria-hidden="true" /> {activeRetry.text}</div></div>
      )}
      {(items.length > 0 || tailReport || streaming || pending) && <div className={`chat-stream-identity${isTurnLive ? ' is-streaming' : ''}`}><span className="chat-stream-mark" aria-hidden="true">&#10022;</span><strong>{agentLabel}</strong>{startedAt > 0 && <time title={fmtFullTime(startedAt) || undefined}>{fmtClockTime(startedAt)}</time>}{completed && <Check size={13} aria-label="已完成" />}</div>}
      {items.map((item, itemIndex) => {
        if (item.type === 'work') return <WorkLog key={itemIndex} work={item.work} monitors={item.monitors} activeRetry={activeRetry} autoOpen={streaming && itemIndex === lastWorkIndex} live={isTurnLive && itemIndex === lastWorkIndex && lastWorkIndex > lastBubbleIndex} searchFocus={workFocus} />
        if (item.type === 'action') return <div className="turn-action" key={`act-${item.seq}-${itemIndex}`}><ProtocolActionCard action={item.action} /></div>
        if (item.type === 'final') return <ReportBubble key={itemIndex} report={{ turnIndex: index, text: item.text, usage }} parseProtocolTags={parseProtocolTags} />
        return <div className="bubble agent" key={itemIndex}>{item.closed && <BubbleTools text={item.text} label="回复" />}{item.closed ? <Markdown text={item.text} parseProtocolTags={parseProtocolTags} /> : <pre className="streaming">{renderStreamingMarkers(item.text, parseProtocolTags)}</pre>}{streaming && !item.closed && <div className="log-running"><span className="dots"><i /><i /><i /></span>回复中…</div>}{usage && finalIndex < 0 && itemIndex === lastBubbleIndex && <UsageBadge usage={usage} />}</div>
      })}
      {usage && finalIndex < 0 && lastBubbleIndex < 0 && <UsageBadge usage={usage} />}
      {tailReport && <ReportBubble report={tailReport} parseProtocolTags={parseProtocolTags} />}
      {streaming && !tailReport && !endsWithOpenText && finalIndex < 0 && <div className="bubble agent"><div className="log-running"><span className="dots"><i /><i /><i /></span>回复中…</div></div>}
      {pending && <div className="bubble agent"><div className="log-running">{parked ? PARKED_QUEUED_LABEL : <><span className="dots"><i /><i /><i /></span>排队等待执行…</>}</div></div>}
      {dispatchFactSummary && (
        <DispatchFactStrip
          key={dispatchFactSummary.spanId}
          summary={dispatchFactSummary}
          onOpenChild={onOpenDispatchChild}
          canOpenChild={canOpenDispatchChild}
        />
      )}
    </section>
  )
})

/** 回合窗口：默认只渲染最近 WINDOW_STEP 个回合，向上渐进加载（长会话万级事件不再全量渲染）。
 *  「历史/实时分离」：运行中回合永远在窗口内（窗口从末尾数起），流式追加不触碰未渲染的旧回合。 */
const WINDOW_STEP = 30
/** 首帧只渲染够填满视口的最近几个回合，其余在 transition 里补齐到 WINDOW_STEP */
const INITIAL_WINDOW = 6

type BackfillSnapshot = { node: Element; top: number; atBottom: boolean } | null

/** 首屏补齐是往上方插内容：提交前记下位置，提交后贴底的继续贴底、在读的保持原位。
 *  用类组件是因为只有 getSnapshotBeforeUpdate 能在改 DOM 之前量到当下的位置。 */
class BackfillAnchor extends Component<{ taskId: string; filled: boolean; hostRef: RefObject<HTMLDivElement> }> {
  getSnapshotBeforeUpdate(prev: { taskId: string; filled: boolean }): BackfillSnapshot {
    const log = this.props.hostRef.current
    if (!log || prev.filled || !this.props.filled || prev.taskId !== this.props.taskId) return null
    const node = log.querySelector('[data-turn-idx]')
    if (!node) return null
    return { node, top: node.getBoundingClientRect().top, atBottom: log.scrollHeight - log.scrollTop - log.clientHeight < FOLLOW_EPSILON }
  }

  componentDidUpdate(_props: unknown, _state: unknown, snapshot?: BackfillSnapshot) {
    const log = this.props.hostRef.current
    if (!snapshot || !log) return
    if (snapshot.atBottom) log.scrollTop = log.scrollHeight
    else if (snapshot.node.isConnected) log.scrollTop += snapshot.node.getBoundingClientRect().top - snapshot.top
  }

  render() { return null }
}

/** 回合可检索文本：用户输入 + 回复正文 + 协作卡片 + 工具名（长会话里「刚才哪轮说了 XX」的查找面） */
function turnSearchText(turn: Turn): string {
  const parts: string[] = []
  if (turn.userText != null) parts.push(turn.userText)
  parts.push(...turn.sysNotes)
  const seenMonitors = new Set<MonitorTimelineGroup>()
  const addMonitorText = (group: MonitorTimelineGroup) => {
    if (seenMonitors.has(group)) return
    seenMonitors.add(group)
    parts.push(monitorSearchText(group))
  }
  for (const item of turn.items) {
    if (item.type === 'final' || item.type === 'text') parts.push(item.text)
    else if (item.type === 'action') {
      const a = item.action
      if (a.kind === 'todo') {
        parts.push('待办清单', ...a.todos.map((item) => item.content))
      } else if (a.kind === 'ask_user') {
        parts.push(a.title ?? '', a.description ?? '', ...a.questions.flatMap((q) => [q.question, ...q.options]))
      } else if (a.kind === 'delegate' || a.kind === 'consult' || a.kind === 'investigate' || a.kind === 'followup' || a.kind === 'borrow') {
        parts.push(a.to, a.reason ?? '', a.prompt)
      } else if (a.kind === 'continue') {
        parts.push(a.start, a.mode ?? '', a.brief)
      } else if (a.kind === 'conclude_relay') {
        parts.push(a.status, a.summary, ...(a.completedPhases ?? []), ...(a.remainingPhases ?? []))
      } else if (a.kind === 'family_note') {
        parts.push(a.op, a.authorName ?? '', a.content ?? '')
      } else if (a.kind === 'round') {
        parts.push(a.outcome, a.reason ?? '')
      } else if (a.kind === 'review') {
        parts.push(a.of, a.verdict, a.note ?? '')
      } else if (a.kind === 'council') {
        parts.push(a.topic, ...a.members.flatMap((m) => [m.name, m.backend, m.rolePrompt]))
      }
    } else {
      for (const event of item.work) parts.push(eventSearchText(event))
      if (item.monitors?.length) {
        for (const group of item.monitors) addMonitorText(group)
      }
    }
  }
  if (turn.monitors?.length) {
    for (const group of turn.monitors) addMonitorText(group)
  }
  return parts.join('\n')
}

/** 一处搜索命中：某个回合，或某条回合外监测记录 */
type SearchMatch =
  | { key: string; turn: number; afterTurn?: undefined; monitor?: undefined }
  | { key: string; turn?: undefined; afterTurn: number; monitor: string }

const includesQuery = (element: Element, query: string) => `${element.textContent ?? ''}\n${element.getAttribute('title') ?? ''}`.toLowerCase().includes(query)

function findSearchTarget(host: HTMLElement, match: SearchMatch, query: string): Element | undefined {
  if (match.monitor !== undefined) return [...host.querySelectorAll<HTMLElement>('.monitor-group')].find((node) => node.dataset.monitorKey === match.monitor)
  const report = host.querySelector(`[data-report-turn="${match.turn}"]`)
  if (report && includesQuery(report, query)) return report
  const turn = host.querySelector(`#turn-${match.turn}`)
  return [...turn?.querySelectorAll('.bubble, .sys-note, .turn-process-round-note, .turn-action, .log-line, .monitor-group, .dispatch-fact') ?? []].find((node) => includesQuery(node, query))
}

/** 展开命中所在的原生折叠块；工作过程与执行过程由 React 状态控制，不在这里动 */
function revealDetails(target: Element, host: Element, query: string) {
  const open = (node: Element) => { if (node.matches('details:not(.worklog, .turn-process-fold)')) node.setAttribute('open', '') }
  for (let node: Element | null = target; node && node !== host; node = node.parentElement) open(node)
  target.querySelectorAll('details').forEach((node) => { if (includesQuery(node, query)) open(node) })
}

/**
 * 执行记录（回合时间线）：
 * - 每个回合有极简页眉（#序号 + 起始时间 + 状态），长会话里随时知道「读到第几问」；
 * - 用户气泡吸顶：滚长回复时问题不丢，读完能立刻对回上下文；
 * - 气泡右上角悬浮「复制」；工作过程摘要补上工具总耗时；
 * - 「贴底跟随」是**宿主受控状态**（审查项 2）：following / onFollowLatest 由宿主传入，
 *   宿主在滚动与流式事件到达时更新它——本组件只是视图，不再自己算一份（否则两套判定会打架）。
 * - 回合窗口化：只渲染最近 WINDOW_STEP 个回合；.turn 带 data-turn-idx（全局索引），
 *   宿主 activeNav 判定以它为准；跳到未渲染回合先扩窗再走宿主 onNavigate。
 */
export const TurnTimeline = memo(function TurnTimeline({ task, agentName, turns, detachedMonitors, activeNav, following, onFollowLatest, onNavigate, onRewind, logRef, onScroll, dockRootId, snapshotOnly = false, snapshotStatus, contextLabel, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit }: { task: Task; agentName?: string; turns: Turn[]; detachedMonitors?: readonly DetachedMonitorGroup[]; activeNav: number; following: boolean; onFollowLatest: () => void; onNavigate: (index: number) => void; onRewind: (index: number) => void; logRef: RefObject<HTMLDivElement>; onScroll: () => void; dockRootId?: string; snapshotOnly?: boolean; snapshotStatus?: Task['status']; contextLabel?: string; childTasks?: readonly Task[]; consults?: readonly ConsultRecord[]; pinnedSplitId?: string | null; onFocusNode?: (nodeId: string) => void; onPinSplit?: (taskId: string, title: string) => void; onPinConsultSplit?: (consultId: string, parentTaskId: string, title: string) => void }) {
  const active = !snapshotOnly && task.status === 'running'
  // 回退会把会话截断到指定回合之前：运行中点了没反应（宿主拦截）、排队中会被主进程拒绝——
  // 这两种状态直接禁用并说明原因，而不是让用户点一个无效按钮。
  const rewindDisabled = !snapshotOnly && task.status === 'running'
    ? '任务运行中，停止后再回退'
    : !snapshotOnly && task.status === 'queued'
      ? '任务排队中，暂不能回退'
      : undefined
  const [windowState, setWindowState] = useState({ taskId: task.id, count: INITIAL_WINDOW })
  // 渲染期就重置，切任务的首帧不会沿用上一个任务的大窗口
  if (windowState.taskId !== task.id) setWindowState({ taskId: task.id, count: INITIAL_WINDOW })
  const visibleCount = windowState.taskId === task.id ? windowState.count : INITIAL_WINDOW
  const setVisibleCount = useCallback((count: number) => setWindowState({ taskId: task.id, count }), [task.id])
  const filled = visibleCount >= WINDOW_STEP
  // 事件未到时只有提示词生成的占位回合，不能拿它触发补齐，否则首帧仍渲染整窗
  const hasTurns = turns.length > 1
  useEffect(() => {
    if (filled || !hasTurns) return
    startTransition(() => setWindowState((prev) => ({ taskId: task.id, count: Math.max(WINDOW_STEP, prev.taskId === task.id ? prev.count : 0) })))
  }, [filled, hasTurns, task.id])
  const { preTurnDetached, postTurnDetached, trailingDetached } = useMemo(
    () => groupDetachedMonitors(turns, detachedMonitors), [detachedMonitors, turns]
  )

  // 窗口不能截断请求，否则正文可能落在窗口前，扩窗还会改变折叠组件的 key。
  const firstVisible = useMemo(() => {
    let index = Math.max(0, turns.length - visibleCount)
    while (index > 0 && !startsResponse(turns, index, postTurnDetached)) index--
    return index
  }, [turns, visibleCount, postTurnDetached])
  const hiddenBefore = firstVisible
  const sentinelRef = useRef<HTMLDivElement>(null)
  // 跳到未渲染回合：先扩窗，等 DOM 出现后再把全局索引交给宿主滚动
  const pendingNavRef = useRef<number | null>(null)
  const pendingExpandRef = useRef<number | null>(null)
  const navigationTaskRef = useRef(task.id)
  const expandAnchorRef = useRef<number | null>(null)
  const expandLockRef = useRef(false)
  const innerLogRef = useRef<HTMLDivElement | null>(null)
  const attachLogRef = useCallback((node: HTMLDivElement | null) => {
    innerLogRef.current = node
    if (logRef && typeof logRef === 'object') {
      ;(logRef as { current: HTMLDivElement | null }).current = node
    }
  }, [logRef])
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  const [expandSignals, setExpandSignals] = useState<Map<number, number>>(() => new Map())
  const bumpExpandSignal = useCallback((startIndex: number) => {
    setExpandSignals((prev) => {
      const next = new Map(prev)
      next.set(startIndex, (next.get(startIndex) ?? 0) + 1)
      return next
    })
  }, [])
  // 接近顶部自动扩窗（IntersectionObserver 不可用的环境退化为只按按钮）
  useEffect(() => {
    // 首屏补齐前哨兵就在视口内，别让它抢先扩窗
    if (!filled || hiddenBefore <= 0 || typeof IntersectionObserver === 'undefined') return
    const root = innerLogRef.current ?? logRef.current
    const sentinel = sentinelRef.current
    if (!root || !sentinel) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) expandWindow()
    }, { root, rootMargin: '320px 0px 0px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [filled, hiddenBefore, logRef, turns.length])
  // 扩窗锚点恢复：按钮与观察器共用同一条路径——记录扩窗前内容高度，DOM 提交后把
  // 新增高度补回 scrollTop，阅读位置不动；哨兵随新增内容退到视口上方，观察器不会
  // 连环触发把历史一次全加载进来。锁保证一次扩窗未提交（锚点未恢复）前不再叠加触发。
  useLayoutEffect(() => {
    if (navigationTaskRef.current !== task.id || expandAnchorRef.current == null) return
    const before = expandAnchorRef.current
    expandAnchorRef.current = null
    expandLockRef.current = false
    const el = innerLogRef.current ?? logRef.current
    if (el) el.scrollTop += el.scrollHeight - before
  }, [visibleCount, task.id])
  const expandWindow = () => {
    if (expandLockRef.current) return
    expandLockRef.current = true
    expandAnchorRef.current = (innerLogRef.current ?? logRef.current)?.scrollHeight ?? 0
    setVisibleCount(turns.length - firstVisible + WINDOW_STEP)
  }

  // 页内搜索（吸收 ZCode find 模式，回合级 MVP）：数据层匹配（不受窗口化影响），命中跳转走 navigateTo
  const [searchOpen, setSearchOpen] = useState(false)
  const searchTriggerRef = useRef<HTMLButtonElement>(null)
  const closeSearch = () => { setSearchOpen(false); requestAnimationFrame(() => searchTriggerRef.current?.focus()) }
  useInteractionLayer({
    open: searchOpen,
    onClose: closeSearch,
    kind: 'popover',
    name: 'chat-search',
    closeOnOutside: false,
    autoFocus: false,
    restoreFocus: false
  })
  const [searchQuery, setSearchQuery] = useState('')
  // 记住命中项本身而不是序号：历史增删后仍指向同一处，消失了就回到未定位
  const [searchKey, setSearchKey] = useState<string | null>(null)
  const [searchNonce, setSearchNonce] = useState(0)
  const pendingRevealRef = useRef(false)
  const revealedRef = useRef<Element | null>(null)
  useLayoutEffect(() => {
    navigationTaskRef.current = task.id
    pendingNavRef.current = null
    pendingExpandRef.current = null
    expandAnchorRef.current = null
    expandLockRef.current = false
    setExpandSignals(new Map())
    setSearchOpen(false)
    setSearchQuery('')
    setSearchKey(null)
    pendingRevealRef.current = false
  }, [task.id])
  const factStripHidden = isDispatchFactStripHidden()
  const childTaskById = useMemo(() => {
    const map = new Map<string, Task>()
    if (childTasks) {
      for (const child of childTasks) map.set(child.id, child)
    }
    return map
  }, [childTasks])
  const effectiveStatus = snapshotOnly ? snapshotStatus : task.status
  const taskInFlight = effectiveStatus === 'running' || effectiveStatus === 'queued'
  const spanSummaryByTurnIndex = useMemo(() => {
    const map = new Map<number, DispatchSpanSummary>()
    if (factStripHidden) return map
    const getChildTask = (childTaskId: string) => {
      const child = childTaskById.get(childTaskId)
      if (!child) return undefined
      return {
        status: child.status,
        dispatchId: child.dispatchId,
        title: child.title
      }
    }
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i]
      if (!turn.requestSpanId || !turn.isRequestSpanLastTurn) continue
      const summary = summarizeDispatchSpan(task.dispatchLedger, turn.requestSpanId, {
        leaderCapable: turn.requestSpanLeaderCapable,
        isActive: Boolean(task.requestSpanId && task.requestSpanId === turn.requestSpanId && taskInFlight),
        getChildTask
      })
      if (summary) map.set(i, summary)
    }
    return map
  }, [factStripHidden, turns, task.dispatchLedger, task.requestSpanId, taskInFlight, childTaskById])
  const canNavigateDispatchChild = !snapshotOnly && Boolean(onFocusNode)
  const onOpenDispatchChild = canNavigateDispatchChild ? onFocusNode : undefined
  const canOpenDispatchChild = useMemo(() => {
    if (!canNavigateDispatchChild || childTasks === undefined) return undefined
    return (childTaskId: string) => childTaskById.has(childTaskId)
  }, [canNavigateDispatchChild, childTasks, childTaskById])

  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const matches: SearchMatch[] = []
    if (!q) return matches
    // 回合外的监测记录也显示在时间线里，按显示顺序一起参与搜索
    const addMonitors = (groups: readonly MonitorTimelineGroup[] | undefined, afterTurn: number) => {
      for (const group of groups ?? []) if (monitorSearchText(group).toLowerCase().includes(q)) matches.push({ key: `m:${monitorKey(group)}`, afterTurn, monitor: monitorKey(group) })
    }
    addMonitors(preTurnDetached, -1)
    turns.forEach((turn, index) => {
      const summary = spanSummaryByTurnIndex.get(index)
      const haystack = summary ? `${turnSearchText(turn)}\n${dispatchSummarySearchText(summary)}` : turnSearchText(turn)
      if (haystack.toLowerCase().includes(q)) matches.push({ key: `t:${turn.firstSeq}`, turn: index })
      addMonitors(postTurnDetached.get(index), index)
    })
    addMonitors(trailingDetached, turns.length - 1)
    return matches
  }, [turns, searchQuery, spanSummaryByTurnIndex, preTurnDetached, postTurnDetached, trailingDetached])
  const searchMatchSet = useMemo(() => new Set(searchMatches.flatMap((match) => match.turn === undefined ? [] : [match.turn])), [searchMatches])
  const searchPos = searchKey === null ? -1 : searchMatches.findIndex((match) => match.key === searchKey)
  const currentMatch = searchPos >= 0 ? searchMatches[searchPos] : undefined
  const currentSearchMatch = currentMatch?.turn
  const searchFocus = useMemo<SearchFocus | undefined>(() => {
    const query = searchQuery.trim().toLowerCase()
    return searchOpen && query && searchKey !== null ? { query, nonce: searchNonce } : undefined
  }, [searchOpen, searchQuery, searchKey, searchNonce])
  const hasStructuredActions = useMemo(
    () => turns.some((turn) => turn.items.some((item) => item.type === 'action')),
    [turns]
  )
  // MCP 通道任务的所有协作/接力动作都走结构化 ProtocolActionCard，绝不从 Markdown 正文二次扫 XML 协议标签；
  // 仅 Prompt 通道（dsh/opencode/回退开关）与无结构化动作的历史旧记录保留 XML 卡片兼容。
  const parseProtocolTags = task.delegationTransport === 'mcp'
    ? false
    : task.delegationTransport === 'prompt'
      ? true
      : !hasStructuredActions
  // 只读面板已经按执行过滤，不能用任务当前的 Run 覆盖历史选择。
  const activeRetry = effectiveStatus === 'done' || effectiveStatus === 'cancelled' ? undefined
    : turns[turns.length - 1]?.pendingRetries?.filter((event) =>
      snapshotOnly || !task.runId || !event.execution || event.execution.runId === task.runId
    ).at(-1)
  const contextOptions = useMemo<TimelineOptions>(
    () => ({ taskId: task.id, dockRootId, snapshotOnly, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit }),
    [task.id, dockRootId, snapshotOnly, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit]
  )
  const hasLiveBackgroundWait = !snapshotOnly && Boolean(task.backgroundWait?.tasks?.length && task.backgroundWait.phase !== 'orphaned')
  const hasPendingQuestion = !snapshotOnly && task.pendingQuestion?.status === 'pending'
  const lastGroupCanSettle = !taskInFlight && !hasLiveBackgroundWait && !hasPendingQuestion
    && (effectiveStatus === 'done' || effectiveStatus == null)
  const lastStatusLabel = effectiveStatus === 'failed' ? '失败' : effectiveStatus === 'cancelled' ? '已取消'
    : hasPendingQuestion ? '待回答' : hasLiveBackgroundWait ? '等待后台任务' : undefined

  const renderedGroups = useMemo(() => {
    const spanStates = new Map(task.dispatchLedger?.spans?.map((span) => [span.id, span.closeState]))
    const bounds = buildResponseGroups(turns, firstVisible, postTurnDetached)
    return bounds.map(({ startIndex, endIndex }) => {
      const turnsSlice = turns.slice(startIndex, endIndex + 1)
      const isLast = endIndex === turns.length - 1
      const spanId = turnsSlice[0].requestSpanId
      const closeState = !isLast && spanId ? spanStates.get(spanId) : undefined
      const statusLabel = isLast ? lastStatusLabel : closeState && closeState !== 'settled' ? historyStatus[closeState] : undefined
      const group = { startIndex, endIndex, turnsSlice, statusLabel }
      // 交付结论只控制历史状态标识。平铺与合并共用同一个正文定位，不能把正在流式输出的文字移到尾轮。
      for (let round = turnsSlice.length - 1; round >= 0; round--) {
        const source = turnsSlice[round]
        const items = resolveTurnRenderItems(source)
        const index = findLastReportItemIndex(items)
        if (index < 0) continue
        const report = items[index]
        if (report.type !== 'text' && report.type !== 'final') continue
        const reportTurnIndex = startIndex + round
        if (isLast && !lastGroupCanSettle) {
          if (report.type === 'text' && !source.done && effectiveStatus !== 'done') return group
          if (reportTurnIndex === endIndex && index === items.length - 1) return group
          const tailReport = { turnIndex: reportTurnIndex, text: report.text, usage: source.usage }
          return { ...group, tailReport, omitReport: index }
        }
        if (effectiveStatus !== 'done' && !closeState && !turnsSlice.some((turn) => turn.done)) return group
        const processItemsByRound = turnsSlice.map(resolveTurnRenderItems)
        processItemsByRound[round] = items.filter((_, i) => i !== index)
        return { ...group, processItemsByRound, reportText: report.text, reportTurnIndex, closeState }
      }
      return group
    })
  }, [turns, firstVisible, postTurnDetached, lastGroupCanSettle, lastStatusLabel, effectiveStatus, task.dispatchLedger])

  useLayoutEffect(() => {
    if (navigationTaskRef.current !== task.id) return
    const index = pendingNavRef.current
    if (index == null) return
    const hostEl = innerLogRef.current ?? logRef.current
    if (hostEl?.querySelector(`#turn-${index}`)) {
      pendingNavRef.current = null
      pendingExpandRef.current = null
      onNavigateRef.current(index)
      return
    }
    const targetGroup = renderedGroups.find((g) => 'reportText' in g && index > g.startIndex && index <= g.endIndex)
    if (targetGroup && pendingExpandRef.current !== index) {
      pendingExpandRef.current = index
      bumpExpandSignal(targetGroup.startIndex)
    }
  }, [visibleCount, turns.length, task.id, expandSignals, renderedGroups, bumpExpandSignal, logRef])

  const navigateTo = useCallback((index: number) => {
    if (index < 0 || index >= turns.length) return
    if (index < firstVisible) {
      expandAnchorRef.current = null
      expandLockRef.current = false
      pendingExpandRef.current = null
      pendingNavRef.current = index
      setVisibleCount(turns.length - index + 4) // 目标回合上下各留余量
      return // 滚动交给上面的 layout effect（DOM 就位后）
    }
    const hostEl = innerLogRef.current ?? logRef.current
    if (!hostEl?.querySelector(`#turn-${index}`)) {
      const targetGroup = renderedGroups.find((g) => 'reportText' in g && index > g.startIndex && index <= g.endIndex)
      if (targetGroup) {
        pendingExpandRef.current = index
        pendingNavRef.current = index
        bumpExpandSignal(targetGroup.startIndex)
        return
      }
    }
    pendingNavRef.current = null
    pendingExpandRef.current = null
    onNavigateRef.current(index)
  }, [firstVisible, turns.length, renderedGroups, bumpExpandSignal, logRef, setVisibleCount])

  const gotoMatch = (delta: number) => {
    if (!searchMatches.length) return
    const next = searchPos < 0 ? (delta > 0 ? 0 : searchMatches.length - 1) : (searchPos + delta + searchMatches.length) % searchMatches.length
    const match = searchMatches[next]
    setSearchKey(match.key)
    setSearchNonce((value) => value + 1)
    pendingRevealRef.current = true
    // 监测条没有回合锚点：先把它所在的那一组带进窗口，再由下面的 effect 对准
    let index = match.turn ?? Math.max(0, match.afterTurn)
    if (match.turn === undefined) while (index > 0 && !startsResponse(turns, index, postTurnDetached)) index--
    navigateTo(index)
  }
  // 回合进入视野后再对准具体那一行，并展开挡住它的折叠卡片
  useLayoutEffect(() => {
    const clear = () => { revealedRef.current?.removeAttribute('data-search-focus'); revealedRef.current = null }
    if (!searchFocus || !currentMatch) { clear(); return }
    if (!pendingRevealRef.current || pendingNavRef.current != null) return
    const host = innerLogRef.current ?? logRef.current
    if (!host) return
    pendingRevealRef.current = false
    clear()
    const target = findSearchTarget(host, currentMatch, searchFocus.query)
    if (!target) return
    target.setAttribute('data-search-focus', '')
    revealedRef.current = target
    revealDetails(target, host, searchFocus.query)
    const workBody = target.closest<HTMLElement>('.worklog-body')
    if (workBody) {
      const top = target.getBoundingClientRect().top - workBody.getBoundingClientRect().top
      if (top < 0 || top + target.getBoundingClientRect().height > workBody.clientHeight) {
        workBody.scrollTop += top
      }
    }
    scrollElementTo(host, Math.max(0, host.scrollTop + target.getBoundingClientRect().top - host.getBoundingClientRect().top - 80))
  }, [searchFocus, currentMatch, visibleCount, expandSignals, renderedGroups, logRef])

  return (
    <ChatResources taskId={task.id} dockRootId={dockRootId} workdir={snapshotOnly ? undefined : previewDirectory(task)} revision={`${task.status}:${turns.length}`} reclaimedDir={worktreeReclaimed(task) ? task.worktree?.path : undefined}>
    <TimelineOptionsContext.Provider value={contextOptions}><div className={`chat-wrap chat-stream${following ? ' is-following' : ' is-reading'}`}>
      <BackfillAnchor taskId={task.id} filled={filled} hostRef={innerLogRef} />
      <TurnMinimap key={task.id} turns={turns} activeNav={activeNav} onNavigate={navigateTo} />
      <div
        className="log chat"
        ref={attachLogRef}
        onScroll={onScroll}
        tabIndex={0}
        aria-label="执行记录（回合对话与工具调用）"
      >
        {hiddenBefore > 0 && <div className="log-more" ref={sentinelRef}>
          <button type="button" className="log-more-btn" onClick={expandWindow}>↑ 加载更早 {Math.min(WINDOW_STEP, hiddenBefore)} 回合 · 前面还有 {hiddenBefore} 回合</button>
        </div>}
        {/* 页内搜索：吸顶不随内容滚动；命中按回合计数，↑↓/Enter 循环跳转（数据层匹配，含未渲染回合） */}
        <div className="chat-search">
          {!searchOpen && <OpenResource key={task.id} />}
          {searchOpen && <div className="chat-search-bar" role="search">
            <Search size={12} className="chat-search-icon" aria-hidden="true" />
            <input
              autoFocus
              value={searchQuery}
              placeholder="在执行记录中查找…"
              aria-label="在执行记录中查找"
              onChange={(event) => { setSearchQuery(event.target.value); setSearchKey(null) }}
              onKeyDown={(event) => {
                if (isComposingKey(event.nativeEvent)) return
                if (event.key === 'Enter') { event.preventDefault(); gotoMatch(event.shiftKey ? -1 : 1) }
                if (event.key === 'Escape') { event.preventDefault(); closeSearch() }
              }}
            />
            <span className="chat-search-count" aria-live="polite">{searchQuery.trim() ? (searchMatches.length ? `${searchPos < 0 ? '–' : searchPos + 1}/${searchMatches.length}` : '无匹配') : ''}</span>
            <button type="button" className="icon-btn" onClick={() => gotoMatch(-1)} disabled={!searchMatches.length} title="上一个匹配（Shift+Enter）" aria-label="上一个匹配"><ChevronUp size={12} aria-hidden="true" /></button>
            <button type="button" className="icon-btn" onClick={() => gotoMatch(1)} disabled={!searchMatches.length} title="下一个匹配（Enter）" aria-label="下一个匹配"><ChevronDown size={12} aria-hidden="true" /></button>
            <button type="button" className="icon-btn" onClick={closeSearch} title="关闭搜索（Esc）" aria-label="关闭搜索"><X size={12} aria-hidden="true" /></button>
          </div>}
          {!searchOpen && <button type="button" className="icon-btn chat-search-trigger" ref={searchTriggerRef} onClick={() => setSearchOpen(true)} title="在执行记录中查找" aria-label="在执行记录中查找"><Search size={13} aria-hidden="true" /></button>}
        </div>
        {!snapshotOnly && worktreeReclaimed(task) && <div className="chat-workspace-note">子任务目录已回收，文件预览显示主仓库当前内容。</div>}
        {firstVisible === 0 && preTurnDetached.length > 0 && <DetachedMonitorStrip groups={preTurnDetached} />}
        {renderedGroups.map((group) => {
          const afterGroups = postTurnDetached.get(group.endIndex)
          if ('reportText' in group) {
            let groupSearchHit = false
            let groupSearchCurrent = false
            for (let idx = group.startIndex; idx <= group.endIndex; idx++) {
              if (searchMatchSet.has(idx)) groupSearchHit = true
              if (currentSearchMatch === idx) groupSearchCurrent = true
            }
            return (
              <Fragment key={`${task.id}:group:${group.startIndex}`}>
                <ProcessFoldTurnGroup
                  agentLabel={agentName || task.backend || '助手'}
                  turnsSlice={group.turnsSlice}
                  startIndex={group.startIndex}
                  endIndex={group.endIndex}
                  processItemsByRound={group.processItemsByRound}
                  reportText={group.reportText}
                  reportTurnIndex={group.reportTurnIndex}
                  closeState={group.closeState}
                  snapshotOnly={snapshotOnly}
                  contextLabel={contextLabel}
                  parseProtocolTags={parseProtocolTags}
                  isSearchHit={groupSearchHit}
                  isSearchCurrent={groupSearchCurrent}
                  searchMatchSet={searchMatchSet}
                  currentSearchMatch={currentSearchMatch}
                  searchFocus={groupSearchCurrent ? searchFocus : undefined}
                  expandSignal={expandSignals.get(group.startIndex) ?? 0}
                  onRewind={onRewind}
                  rewindDisabled={rewindDisabled}
                  dispatchFactSummary={spanSummaryByTurnIndex.get(group.endIndex)}
                  onOpenDispatchChild={onOpenDispatchChild}
                  canOpenDispatchChild={canOpenDispatchChild}
                />
                {afterGroups && afterGroups.length > 0 && <DetachedMonitorStrip groups={afterGroups} />}
              </Fragment>
            )
          }
          return (
            <Fragment key={`${task.id}:group:${group.startIndex}`}>
              {group.turnsSlice.map((turn, offset) => {
                const index = group.startIndex + offset
                const streaming = index === turns.length - 1 && active
                const pending = !snapshotOnly && index === turns.length - 1 && task.status === 'queued'
                const isSearchHit = searchMatchSet.has(index)
                const isSearchCurrent = currentSearchMatch === index
                return (
                  <TurnRow
                    key={`${task.id}:${index}`}
                    agentLabel={agentName || task.backend || '助手'}
                    turn={turn}
                    statusLabel={index === group.endIndex ? group.statusLabel : undefined}
                    omitReport={'tailReport' in group && group.tailReport.turnIndex === index ? group.omitReport : undefined}
                    tailReport={'tailReport' in group && index === group.endIndex ? group.tailReport : undefined}
                    activeRetry={index === turns.length - 1 ? activeRetry : undefined}
                    index={index}
                    streaming={streaming}
                    pending={pending}
                    parked={Boolean(task.parked)}
                    snapshotOnly={snapshotOnly}
                    contextLabel={contextLabel}
                    parseProtocolTags={parseProtocolTags}
                    isSearchHit={isSearchHit}
                    isSearchCurrent={isSearchCurrent}
                    searchFocus={isSearchCurrent ? searchFocus : undefined}
                    onRewind={onRewind}
                    rewindDisabled={rewindDisabled}
                    dispatchFactSummary={spanSummaryByTurnIndex.get(index)}
                    onOpenDispatchChild={onOpenDispatchChild}
                    canOpenDispatchChild={canOpenDispatchChild}
                  />
                )
              })}
              {afterGroups && afterGroups.length > 0 && <DetachedMonitorStrip groups={afterGroups} />}
            </Fragment>
          )
        })}
        {trailingDetached.length > 0 && <DetachedMonitorStrip groups={trailingDetached} />}
        {turns.length === 0 && (firstVisible > 0 || preTurnDetached.length === 0) && trailingDetached.length === 0 && <div className="list-empty">（无对话内容）</div>}
      </div>
      {!following && turns.length > 0 && <button type="button" className="chat-latest" onClick={onFollowLatest} title="回到最新内容（End）">
        <ArrowDown size={13} aria-hidden="true" /> 回到最新
        <span className="chat-latest-hint"><ChevronDown size={11} aria-hidden="true" /></span>
      </button>}
    </div></TimelineOptionsContext.Provider>
    </ChatResources>
  )
})

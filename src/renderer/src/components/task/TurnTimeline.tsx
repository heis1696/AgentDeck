import { AlertCircle, ArrowDown, Check, ChevronDown, ChevronRight, ChevronUp, Copy, Search, Terminal, Undo2, X, Zap } from 'lucide-react'
import { Fragment, createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { BorrowCard, ContinueCard, CouncilCard, DelegateCard, FamilyNoteChip, FollowUpCard, InvestigateCard, Markdown, RelayConclusionCard, ReviewChip, RoundChip, renderStreamingMarkers } from '../Markdown'
import { BackgroundFileClue } from './BackgroundWaitBanner'
import { ConsultCard } from './ConsultCard'
import { ChatResources, ChatText, OpenResource } from '../ChatResources'
import { previewDirectory, worktreeReclaimed } from '../../ui/openWorkspacePreview'
import type { ConsultRecord } from '../../../../shared/consult'
import { bridge, fmtClockTime, fmtDuration, fmtFullTime, fmtTime } from '../../api'
import { PARKED_QUEUED_LABEL } from '../../labels'
import type { MonitorEventData, MonitorEventKind, ProtocolActionData, Task, TaskEvent } from '../../../../shared/types'
import type { DetachedMonitorGroup, MonitorTimelineEntry, MonitorTimelineGroup, Turn } from '../../hooks/turnModel'
import { classifyTool, navSummary } from '../../hooks/turnModel'
import { isComposingKey, ui, type DockEditMetadata } from '../../ui/interaction-center'
import { useInteractionLayer } from '../../hooks/useInteractionLayer'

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
        ? r.diff
          ? { diff: r.diff, additions: r.additions ?? edit.additions, deletions: r.deletions ?? edit.deletions, binary: r.binary, diffNote: r.binary ? '二进制文件，仅统计' : 'git 未提交 diff（工作区 + 暂存）' }
          : { diffNote: `git 显示无未提交改动（${r.note ?? 'clean'}）——回退为工具入参快照` }
        : { diffNote: `git diff 不可用（${r.error ?? r.code ?? '失败'}）——回退为工具入参快照` }
      ui.dock.update(handle, { payload: patch })
    }).catch((cause) => { ui.dock.update(handle, { payload: { diffNote: `git diff 读取失败：${cause instanceof Error ? cause.message : String(cause)}；当前为工具入参快照` } }) })
  }
  return <button type="button" className="timeline-edit-badge" title={edit.file} aria-label={`查看 ${edit.file}，新增 ${edit.additions} 行，删除 ${edit.deletions} 行`} onClick={open}><span className="timeline-edit-name">{name}</span><span className="edit-added">+{edit.additions}</span><span className="edit-deleted">-{edit.deletions}</span></button>
}

/** 工作过程摘要：调用种类分布 + 工具总耗时（长回合的「这段时间花在哪」一目了然） */
const ToolChips = memo(function ToolChips({ work }: { work: TaskEvent[] }) {
  const counts = { reads: 0, commands: 0, edits: 0, other: 0 }
  let elapsed = 0
  for (const event of work) {
    if (event.kind !== 'tool') continue
    const data = event.data as { phase?: string; durationMs?: number } | undefined
    if (data?.phase === 'result') { if (typeof data.durationMs === 'number') elapsed += data.durationMs; continue }
    counts[classifyTool(event.text || '')]++
  }
  const parts = Object.entries(counts)
    .filter(([kind, count]) => count > 0 && (kind !== 'other' || counts.reads + counts.commands + counts.edits > 0))
    .map(([kind, count]) => ({
      key: kind,
      label: `${kind === 'reads' ? '读取' : kind === 'commands' ? '命令' : kind === 'edits' ? '编辑' : '调用'} ${count}`
    }))
  const durationLabel = elapsed > 0
    ? (elapsed < 1000 ? `${Math.max(1, Math.round(elapsed))}ms` : fmtDuration(elapsed))
    : ''
  if (!parts.length && !durationLabel) return null
  return (
    <span className="tool-chips">
      {parts.map((part) => <span key={part.key} className={`tool-chip is-${part.key}`}>{part.label}</span>)}
      {durationLabel && <span className="tool-chip is-time">{durationLabel}</span>}
    </span>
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

function firstLine(value: string) {
  const line = value.split('\n')[0] ?? ''
  return line.length > 100 ? line.slice(0, 100) + '…' : line
}

/** 回合起始时间：优先回合模型记录的真实起始时间戳（user 发起时刻），
 *  历史/手造回合缺省时回退扫描第一个带时间戳的工作或协作动作事件 */
function turnTime(turn: Turn): number {
  if (typeof turn.startedAt === 'number' && Number.isFinite(turn.startedAt) && turn.startedAt > 0) return turn.startedAt
  for (const item of turn.items) {
    if (item.type === 'work' && item.work.length) return item.work[0].ts
    if (item.type === 'action' && item.ts) return item.ts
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
      return <ContinueCard start={action.start} brief={action.brief} />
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
  const railRef = useRef<HTMLDivElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const hoveredRef = useRef(-1)
  const [railH, setRailH] = useState(0)
  const [hovered, setHovered] = useState(-1)
  const hasTurns = turns.length > 0

  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const measure = () => setRailH(rail.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(rail)
    return () => observer.disconnect()
    // 首回合为空时轨道未挂载，回合出现后需重新挂上测量
  }, [hasTurns])

  const enter = (index: number) => {
    hoveredRef.current = index
    setHovered(index)
    const pop = popRef.current
    const rail = railRef.current
    if (pop && rail) {
      // 与线条同高对齐，夹在轨道范围内
      const top = itemTop(index)
      pop.style.top = `${Math.max(18, Math.min(top, rail.clientHeight - 34))}px`
    }
  }
  const leave = () => {
    hoveredRef.current = -1
    setHovered(-1)
  }

  // 线距固定 10px，回合过多时压缩间距塞进轨道；线组整体垂直居中，数量增长时两端对称扩展
  const itemTop = (index: number) => {
    const n = turns.length
    const pitch = n > 1 ? Math.min(10, Math.max(5, (railH - 40) / (n - 1))) : 0
    return railH / 2 - (pitch * (n - 1)) / 2 + pitch * index
  }

  if (!turns.length) return null
  const preview = hovered >= 0 && hovered < turns.length ? turnPreview(turns[hovered]) : null
  return (
    <div
      className="chat-minimap"
      data-count={turns.length}
      ref={railRef}
      onMouseLeave={leave}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) leave()
      }}
      onKeyDown={(event) => {
        if (isComposingKey(event.nativeEvent)) return
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('.chat-minimap-item'))
        const current = buttons.indexOf(event.target as HTMLButtonElement)
        if (current < 0 || !buttons.length) return
        event.preventDefault()
        const next = event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? buttons.length - 1
            : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
        buttons[next]?.focus()
      }}
      role="navigation"
      aria-label="回合索引"
    >
      {turns.map((turn, index) => (
        <button
          key={index}
          type="button"
          className={`chat-minimap-item${index === activeNav ? ' active' : ''}`}
          style={{ top: `${itemTop(index)}px` }}
          onMouseEnter={() => enter(index)}
          onFocus={() => enter(index)}
          onClick={() => onNavigate(index)}
          aria-label={`第 ${index + 1} 回合：${navSummary(turn, index)}`}
          aria-current={index === activeNav ? 'true' : undefined}
        />
      ))}
      {hovered >= 0 && preview && (
        <div ref={popRef} className="chat-minimap-pop" style={{ top: itemTop(hovered) }} role="tooltip">
          <div className="chat-minimap-pop-head"><span className="chat-minimap-pop-idx">{hovered + 1}</span>{preview.title || navSummary(turns[hovered], hovered)}</div>
          {preview.body && <div className="chat-minimap-pop-body">{preview.body}</div>}
        </div>
      )}
    </div>
  )
})

function LogLineComponent({ event }: { event: TaskEvent }) {
  // 本地时区 HH:mm:ss + 完整日期 tooltip：旧实现用 toISOString().slice(11,19) 是 UTC，时区差 8 小时
  const time = fmtClockTime(event.ts)
  if (event.kind === 'status') return <div className="log-line status"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><span className="log-status-dot" aria-hidden="true" /><span className="log-text">{event.text}</span></div>
  if (event.kind === 'tool') {
    const toolKind = classifyTool(event.text || '')
    const data = (event.data ?? {}) as { phase?: string; args?: string; ok?: boolean; durationMs?: number; preview?: string; edit?: DockEditMetadata }
    if (data.phase === 'started') {
      return (
        <div className={`log-line tool is-${toolKind}`} title={data.args}>
          <span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span>
          <Terminal size={11} className="log-ico is-start" aria-hidden="true" />
          <b className="log-name">{event.text}</b>
          {data.args ? <span className="mono dim log-arg"><ChatText text={firstLine(data.args)} /></span> : null}
        </div>
      )
    }
    if (data.phase === 'result') {
      return (
        <div className={`log-line tool-result is-${toolKind}${data.ok === false ? ' is-fail' : ''}`} title={data.preview}>
          <span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span>
          {data.ok === false ? <X size={11} className="log-ico err" aria-hidden="true" /> : <Check size={11} className="log-ico ok" aria-hidden="true" />}
          <b className="log-name">{event.text}</b>
          {data.durationMs != null && <span className="log-dur">{Math.round(data.durationMs)}ms</span>}
          {data.preview ? <span className="mono dim preview"><ChatText text={firstLine(data.preview)} /></span> : null}
          {data.edit && <EditBadge edit={data.edit} seq={event.seq} />}
        </div>
      )
    }
    return <div className={`log-line tool is-${toolKind}`}><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><Terminal size={11} className="log-ico is-start" aria-hidden="true" /><b className="log-name">{event.text}</b></div>
  }
  if (event.kind === 'error') return <div className="log-line error"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><AlertCircle size={11} className="log-ico err" aria-hidden="true" /><span className="log-text">{event.text}</span></div>
  if (event.kind === 'raw' && event.text) return <div className="log-line raw"><span className="ts" title={fmtFullTime(event.ts) || undefined}>{time}</span><span className="log-text">· {event.text}</span></div>
  return null
}

const LogLine = memo(LogLineComponent)

/** worklog 行上限：头尾留窗 + 中段折叠。运行中展开的也是「尾部活动区」，
 *  完成后自动收起（details 本身）；「显示全部」是用户的否决权，点开后不再折叠。 */
const WORKLOG_HEAD = 12
const WORKLOG_TAIL = 40
const WorkLog = memo(function WorkLog({ work, autoOpen }: { work: TaskEvent[]; autoOpen: boolean }) {
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState(autoOpen)
  const manuallyToggled = useRef(false)
  useEffect(() => { if (!manuallyToggled.current) setOpen(autoOpen) }, [autoOpen])
  const total = work.length
  const capped = !showAll && total > WORKLOG_HEAD + WORKLOG_TAIL + 12
  const omitted = capped ? total - WORKLOG_HEAD - WORKLOG_TAIL : 0
  const head = capped ? work.slice(0, WORKLOG_HEAD) : []
  const tail = capped ? work.slice(total - WORKLOG_TAIL) : work
  const startedTools = work.filter((event) => event.kind === 'tool' && (event.data as { phase?: string } | undefined)?.phase !== 'result').length
  const toolCallCount = startedTools || work.filter((event) => event.kind === 'tool').length
  return <details className="worklog" open={open}>
    <summary onClick={(event) => { event.preventDefault(); manuallyToggled.current = true; setOpen((value) => !value) }}>
      <ChevronRight size={13} className="worklog-caret" aria-hidden="true" />
      <span className="worklog-title">工作过程</span>
      {toolCallCount > 0 && <span className="worklog-count">· {toolCallCount} 次调用</span>}
      <ToolChips work={work} />
    </summary>
    <div className="worklog-body">
      {capped ? <>
        {head.map((event) => <LogLine key={event.seq} event={event} />)}
        <div className="worklog-omitted"><button type="button" className="worklog-expand" onClick={() => setShowAll(true)}>⋯ 已折叠 {omitted} 行（长回合防卡顿）· 点开显示全部</button></div>
        {tail.map((event) => <LogLine key={event.seq} event={event} />)}
      </> : work.map((event) => <LogLine key={event.seq} event={event} />)}
    </div>
  </details>
})

const MONITOR_KIND_LABELS: Record<MonitorEventKind, string> = {
  'background-task': '后台任务',
  'child-task': '子单等待',
  'dispatch-ack': '派单回执',
  turn: '回合',
  'tool-call': '工具调用',
  'worktree-build': '建工作树',
  'external-process': '外部进程'
}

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

/** 轻量折叠监测条：同 monitorId 折叠为单行摘要，展开后按时间线列出全部阶段与独立文件线索 */
const MonitorGroupRow = memo(function MonitorGroupRow({ group }: { group: MonitorTimelineGroup }) {
  const kindLabel = MONITOR_KIND_LABELS[group.monitorKind] ?? group.monitorKind
  const targetLabel = group.target.label || group.target.id
  const pill = monitorSummaryPill(group)
  const elapsedText = group.latest.data.elapsedMs > 0 ? fmtDuration(group.latest.data.elapsedMs) : ''
  const metaText = elapsedText || fmtClockTime(group.latest.ts)
  return (
    <details className="monitor-group">
      <summary>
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

const TurnRow = memo(function TurnRow({
  taskId,
  agentLabel,
  turn,
  index,
  streaming,
  pending,
  parked,
  snapshotOnly,
  contextLabel,
  parseProtocolTags,
  isSearchHit,
  isSearchCurrent,
  onRewind
}: {
  taskId: string
  agentLabel: string
  turn: Turn
  index: number
  streaming: boolean
  pending: boolean
  parked: boolean
  snapshotOnly: boolean
  contextLabel?: string
  parseProtocolTags: boolean
  isSearchHit: boolean
  isSearchCurrent: boolean
  onRewind: (index: number) => void
}) {
  const lastItem = turn.items[turn.items.length - 1]
  const endsWithOpenText = lastItem?.type === 'text' && !lastItem.closed
  const finalIndex = turn.items.findIndex((item) => item.type === 'final')
  const startedAt = turnTime(turn)
  let lastBubbleIndex = -1
  let lastWorkIndex = -1
  turn.items.forEach((item, itemIndex) => {
    if (item.type === 'work') lastWorkIndex = itemIndex
    else if (item.type === 'text' || item.type === 'final') lastBubbleIndex = itemIndex
  })
  return (
    <section className={`turn${isSearchHit ? ' is-search-hit' : ''}${isSearchCurrent ? ' is-search-current' : ''}`} id={`turn-${index}`} data-turn-idx={index}>
      <div className="turn-head">
        <span className="turn-index">{snapshotOnly && contextLabel ? contextLabel : `回合 ${String(index + 1).padStart(2, '0')}`}</span>
        {startedAt > 0 && <time className="turn-time" title={fmtFullTime(startedAt) || fmtTime(startedAt)}>{fmtTime(startedAt)}</time>}
        <span className={`turn-state${turn.done ? ' is-done' : streaming ? ' is-live' : pending ? ' is-pending' : ''}`}>
          {turn.done ? '已完成' : streaming ? '回复中' : pending ? (parked ? PARKED_QUEUED_LABEL : '排队中') : '—'}
        </span>
        <span className="turn-rule" aria-hidden="true" />
        {!snapshotOnly && index > 0 && <button className="turn-rewind-inline" type="button" title="回退到这里（删除本回合及其之后的记录）" onClick={() => onRewind(index)}><Undo2 size={12} aria-hidden="true" /> 回退</button>}
      </div>
      {turn.userText != null && <div className="bubble user"><pre><ChatText text={turn.userText} /></pre><BubbleTools text={turn.userText} label="提问" /></div>}
      {turn.sysNotes.length > 0 && <div className="sys-strip">{turn.sysNotes.map((note, noteIndex) => <div key={noteIndex} className="sys-note"><Zap size={11} aria-hidden="true" /> {note}</div>)}</div>}
      {(turn.items.length > 0 || streaming || pending) && <div className="chat-stream-identity"><span className="chat-stream-mark" aria-hidden="true">&#10022;</span><strong>{agentLabel}</strong>{startedAt > 0 && <time title={fmtFullTime(startedAt) || undefined}>{fmtClockTime(startedAt)}</time>}{turn.done && <Check size={13} aria-label="已完成" />}</div>}
      {turn.items.map((item, itemIndex) => {
        if (item.type === 'work') return <WorkLog key={itemIndex} work={item.work} autoOpen={streaming && itemIndex === lastWorkIndex} />
        if (item.type === 'action') return <div className="turn-action" key={`act-${item.seq}-${itemIndex}`}><ProtocolActionCard action={item.action} /></div>
        if (item.type === 'final') return <div className="bubble agent is-final" key={itemIndex}><BubbleTools text={item.text} label="回复" /><Markdown text={item.text} parseProtocolTags={parseProtocolTags} />{turn.usage && <UsageBadge usage={turn.usage} />}</div>
        return <div className="bubble agent" key={itemIndex}>{item.closed && <BubbleTools text={item.text} label="回复" />}{item.closed ? <Markdown text={item.text} parseProtocolTags={parseProtocolTags} /> : <pre className="streaming">{renderStreamingMarkers(item.text, parseProtocolTags)}</pre>}{streaming && !item.closed && <div className="log-running"><span className="dots"><i /><i /><i /></span>回复中…</div>}{turn.usage && finalIndex < 0 && itemIndex === lastBubbleIndex && <UsageBadge usage={turn.usage} />}</div>
      })}
      {turn.monitors && turn.monitors.length > 0 && turn.monitors.map((group) => (
        <MonitorGroupRow key={`${group.monitorId}:${group.firstSeq}`} group={group} />
      ))}
      {turn.usage && finalIndex < 0 && lastBubbleIndex < 0 && <UsageBadge usage={turn.usage} />}
      {streaming && !endsWithOpenText && finalIndex < 0 && <div className="bubble agent"><div className="log-running"><span className="dots"><i /><i /><i /></span>回复中…</div></div>}
      {pending && <div className="bubble agent"><div className="log-running">{parked ? PARKED_QUEUED_LABEL : <><span className="dots"><i /><i /><i /></span>排队等待执行…</>}</div></div>}
    </section>
  )
})

/** 回合窗口：默认只渲染最近 WINDOW_STEP 个回合，向上渐进加载（长会话万级事件不再全量渲染）。
 *  「历史/实时分离」：运行中回合永远在窗口内（窗口从末尾数起），流式追加不触碰未渲染的旧回合。 */
const WINDOW_STEP = 30

/** 回合可检索文本：用户输入 + 回复正文 + 协作卡片 + 工具名（长会话里「刚才哪轮说了 XX」的查找面） */
function turnSearchText(turn: Turn): string {
  const parts: string[] = []
  if (turn.userText != null) parts.push(turn.userText)
  parts.push(...turn.sysNotes)
  for (const item of turn.items) {
    if (item.type === 'final' || item.type === 'text') parts.push(item.text)
    else if (item.type === 'action') {
      const a = item.action
      if (a.kind === 'ask_user') {
        parts.push(a.title ?? '', a.description ?? '', ...a.questions.flatMap((q) => [q.question, ...q.options]))
      } else if (a.kind === 'delegate' || a.kind === 'consult' || a.kind === 'investigate' || a.kind === 'followup' || a.kind === 'borrow') {
        parts.push(a.to, a.reason ?? '', a.prompt)
      } else if (a.kind === 'continue') {
        parts.push(a.start, a.brief)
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
    } else for (const event of item.work) {
      if (event.text) parts.push(event.text)
      const data = event.data as { args?: unknown; preview?: unknown } | undefined
      if (typeof data?.args === 'string') parts.push(data.args)
      if (typeof data?.preview === 'string') parts.push(data.preview)
    }
  }
  if (turn.monitors?.length) {
    for (const group of turn.monitors) {
      parts.push(group.target.label ?? group.target.id)
      for (const entry of group.entries) if (entry.text) parts.push(entry.text)
    }
  }
  return parts.join('\n')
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
export const TurnTimeline = memo(function TurnTimeline({ task, agentName, turns, detachedMonitors, activeNav, following, onFollowLatest, onNavigate, onRewind, logRef, onScroll, dockRootId, snapshotOnly = false, contextLabel, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit }: { task: Task; agentName?: string; turns: Turn[]; detachedMonitors?: readonly DetachedMonitorGroup[]; activeNav: number; following: boolean; onFollowLatest: () => void; onNavigate: (index: number) => void; onRewind: (index: number) => void; logRef: RefObject<HTMLDivElement>; onScroll: () => void; dockRootId?: string; snapshotOnly?: boolean; contextLabel?: string; childTasks?: readonly Task[]; consults?: readonly ConsultRecord[]; pinnedSplitId?: string | null; onFocusNode?: (nodeId: string) => void; onPinSplit?: (taskId: string, title: string) => void; onPinConsultSplit?: (consultId: string, parentTaskId: string, title: string) => void }) {
  const active = !snapshotOnly && task.status === 'running'
  const [visibleCount, setVisibleCount] = useState(WINDOW_STEP)
  const firstVisible = Math.max(0, turns.length - visibleCount)
  const hiddenBefore = firstVisible
  const sentinelRef = useRef<HTMLDivElement>(null)
  // 跳到未渲染回合：先扩窗，等 DOM 出现后再把全局索引交给宿主滚动
  const pendingNavRef = useRef<number | null>(null)
  const navigationTaskRef = useRef(task.id)
  const expandAnchorRef = useRef<number | null>(null)
  const expandLockRef = useRef(false)
  const onNavigateRef = useRef(onNavigate)
  onNavigateRef.current = onNavigate
  useLayoutEffect(() => {
    if (navigationTaskRef.current !== task.id) return
    const index = pendingNavRef.current
    if (index == null) return
    if (logRef.current?.querySelector(`#turn-${index}`)) {
      pendingNavRef.current = null
      onNavigateRef.current(index)
    }
  }, [visibleCount, turns.length, task.id])
  const navigateTo = useCallback((index: number) => {
    if (index < 0 || index >= turns.length) return
    if (index < firstVisible) {
      expandAnchorRef.current = null
      expandLockRef.current = false
      pendingNavRef.current = index
      setVisibleCount(turns.length - index + 4) // 目标回合上下各留余量
      return // 滚动交给上面的 layout effect（DOM 就位后）
    }
    onNavigateRef.current(index)
  }, [firstVisible, turns.length])
  // 接近顶部自动扩窗（IntersectionObserver 不可用的环境退化为只按按钮）
  useEffect(() => {
    if (hiddenBefore <= 0 || typeof IntersectionObserver === 'undefined') return
    const root = logRef.current
    const sentinel = sentinelRef.current
    if (!root || !sentinel) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) expandWindow()
    }, { root, rootMargin: '320px 0px 0px 0px' })
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hiddenBefore, logRef])
  // 扩窗锚点恢复：按钮与观察器共用同一条路径——记录扩窗前内容高度，DOM 提交后把
  // 新增高度补回 scrollTop，阅读位置不动；哨兵随新增内容退到视口上方，观察器不会
  // 连环触发把历史一次全加载进来。锁保证一次扩窗未提交（锚点未恢复）前不再叠加触发。
  useLayoutEffect(() => {
    if (navigationTaskRef.current !== task.id || expandAnchorRef.current == null) return
    const before = expandAnchorRef.current
    expandAnchorRef.current = null
    expandLockRef.current = false
    const el = logRef.current
    if (el) el.scrollTop += el.scrollHeight - before
  }, [visibleCount, task.id])
  const expandWindow = () => {
    if (expandLockRef.current) return
    expandLockRef.current = true
    expandAnchorRef.current = logRef.current?.scrollHeight ?? 0
    setVisibleCount((count) => count + WINDOW_STEP)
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
  const [searchPos, setSearchPos] = useState(-1)
  useLayoutEffect(() => {
    navigationTaskRef.current = task.id
    pendingNavRef.current = null
    expandAnchorRef.current = null
    expandLockRef.current = false
    setVisibleCount(WINDOW_STEP)
    setSearchOpen(false)
    setSearchQuery('')
    setSearchPos(-1)
  }, [task.id])
  const searchMatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return [] as number[]
    return turns.reduce<number[]>((acc, turn, index) => (turnSearchText(turn).toLowerCase().includes(q) ? (acc.push(index), acc) : acc), [])
  }, [turns, searchQuery])
  const searchMatchSet = useMemo(() => new Set(searchMatches), [searchMatches])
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
  const contextOptions = useMemo<TimelineOptions>(
    () => ({ taskId: task.id, dockRootId, snapshotOnly, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit }),
    [task.id, dockRootId, snapshotOnly, childTasks, consults, pinnedSplitId, onFocusNode, onPinSplit, onPinConsultSplit]
  )
  const { preTurnDetached, postTurnDetached, trailingDetached } = useMemo(() => {
    const pre: MonitorTimelineGroup[] = []
    const byTurn = new Map<number, MonitorTimelineGroup[]>()
    const trailing: MonitorTimelineGroup[] = []
    if (detachedMonitors?.length) {
      for (const item of detachedMonitors) {
        if (item.afterTurnIndex < 0) {
          pre.push(item.group)
        } else if (item.afterTurnIndex >= turns.length) {
          trailing.push(item.group)
        } else {
          const bucket = byTurn.get(item.afterTurnIndex)
          if (bucket) bucket.push(item.group)
          else byTurn.set(item.afterTurnIndex, [item.group])
        }
      }
    }
    return { preTurnDetached: pre, postTurnDetached: byTurn, trailingDetached: trailing }
  }, [detachedMonitors, turns.length])
  const gotoMatch = (delta: number) => {
    if (!searchMatches.length) return
    const next = searchPos < 0 || searchPos >= searchMatches.length ? (delta > 0 ? 0 : searchMatches.length - 1) : (searchPos + delta + searchMatches.length) % searchMatches.length
    setSearchPos(next)
    navigateTo(searchMatches[next])
  }

  return (
    <ChatResources taskId={task.id} dockRootId={dockRootId} workdir={snapshotOnly ? undefined : previewDirectory(task)}>
    <TimelineOptionsContext.Provider value={contextOptions}><div className={`chat-wrap chat-stream${following ? ' is-following' : ' is-reading'}`}>
      <TurnMinimap key={task.id} turns={turns} activeNav={activeNav} onNavigate={navigateTo} />
      <div
        className="log chat"
        ref={logRef}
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
              onChange={(event) => { setSearchQuery(event.target.value); setSearchPos(-1) }}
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
        {turns.slice(firstVisible).map((turn, offset) => {
          const index = firstVisible + offset
          const streaming = index === turns.length - 1 && active
          const pending = !snapshotOnly && index === turns.length - 1 && task.status === 'queued'
          const isSearchHit = searchMatchSet.has(index)
          const isSearchCurrent = searchPos >= 0 && searchMatches[searchPos] === index
          const afterGroups = postTurnDetached.get(index)
          // key 带任务身份：切任务时回合子树整体重挂，worklog「显示全部」等本地状态
          // 不跨任务继承（否则 A 展开的第 70 回合会把 B 的第 70 回合也顶成全量渲染）
          return (
            <Fragment key={`${task.id}:${index}`}>
              <TurnRow
                taskId={task.id}
                agentLabel={agentName || task.backend || '助手'}
                turn={turn}
                index={index}
                streaming={streaming}
                pending={pending}
                parked={Boolean(task.parked)}
                snapshotOnly={snapshotOnly}
                contextLabel={contextLabel}
                parseProtocolTags={parseProtocolTags}
                isSearchHit={isSearchHit}
                isSearchCurrent={isSearchCurrent}
                onRewind={onRewind}
              />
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

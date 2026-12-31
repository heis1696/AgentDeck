import { useEffect, useRef, type KeyboardEvent } from 'react'
import { ArrowUpRight, Folder, RotateCcw, X } from 'lucide-react'
import type { AgentDeckApi, LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueRecord } from '../../../shared/contracts'
export type { LastOpenIssueInput, LastOpenIssueKind, LastOpenIssueRecord }
import {
  LAST_OPEN_ISSUE_MAX_ID_CHARS,
  LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS,
  LAST_OPEN_ISSUE_MAX_TITLE_CHARS,
  LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS,
  normalizeLastOpenIssueRecord,
  normalizeLastOpenIssueRecords
} from '../../../shared/last-open-issue'
import { publicTasksOf } from '../../../shared/task-visibility'
import type { Meeting } from '../../../shared/meeting'
import type { Issue, Task } from '../../../shared/types'
import { fmtFullTime, fmtTime } from '../api'
import { isSuspendedRunning, taskDisplayStatusLabel } from '../labels'
import { isComposingKey, isEditableTarget } from '../ui/interaction-center'
import { interactionLayers } from '../ui/interaction-layer'
import { isMeetingInternalTask, meetingForNavigation, meetingPresentation, meetingRootId } from './meeting/meetingViewState'

export const LAST_OPEN_ISSUE_STORAGE_KEY = 'agentdeck:last-open-issue'

export interface ResolvedLastOpenIssue {
  openTargetId: string
  kind: LastOpenIssueKind
  title: string
  issueIdentifier?: string
  statusKey: string
  statusLabel: string
  workdir?: string
  workspaceName?: string
  openedAt: number
  /** 解析到本候选的落盘记录 targetId（阶段接力前驱与后继、普通 Issue 转会议都会合流到同一目标） */
  sourceTargetIds?: string[]
}

export type LastOpenIssueResolution =
  | { status: 'pending' }
  | { status: 'missing' }
  | { status: 'ready'; candidate: ResolvedLastOpenIssue }

export function workspaceBasename(workdir?: string): string | undefined {
  const raw = workdir?.trim()
  if (!raw) return undefined
  const cleaned = raw.replace(/[\\/]+$/, '')
  if (!cleaned) return raw
  const parts = cleaned.split(/[\\/]/)
  const last = parts[parts.length - 1]
  return last || cleaned
}

export function readLastOpenIssueFallback(): LastOpenIssueRecord[] | null {
  try {
    const raw = localStorage.getItem(LAST_OPEN_ISSUE_STORAGE_KEY)
    if (!raw) return null
    // normalizeLastOpenIssueRecords 兼容旧版单条对象与 {version:2,records} 两种形态
    return normalizeLastOpenIssueRecords(JSON.parse(raw))
  } catch {
    return null
  }
}

/** 降级副本本地 upsert：读旧列表→并入新记录→去重降序截断→写回；返回更新后列表 */
export function writeLastOpenIssueFallback(
  input: LastOpenIssueInput,
  now = Date.now()
): LastOpenIssueRecord[] | null {
  const normalized = normalizeLastOpenIssueRecord(input, now)
  if (!normalized) return null
  try {
    const existing = readLastOpenIssueFallback() ?? []
    // 新记录排在最前：去重时 openedAt 相等保留先入者，同毫秒重存（如同一打开会话内改名）才能让新快照获胜
    const updated = normalizeLastOpenIssueRecords([normalized, ...existing])
    if (!updated) return null
    localStorage.setItem(LAST_OPEN_ISSUE_STORAGE_KEY, JSON.stringify({ version: 2, records: updated }))
    return updated
  } catch {
    return null
  }
}

/** 降级副本本地删除单条；删空后移除存储键；返回更新后列表（已空则 null） */
export function removeLastOpenIssueFallback(targetId: string): LastOpenIssueRecord[] | null {
  try {
    const existing = readLastOpenIssueFallback()
    if (!existing) return null
    const trimmed = targetId.trim()
    const updated = existing.filter((item) => item.targetId !== trimmed)
    if (updated.length === 0) {
      localStorage.removeItem(LAST_OPEN_ISSUE_STORAGE_KEY)
      return null
    }
    if (updated.length === existing.length) return existing
    localStorage.setItem(LAST_OPEN_ISSUE_STORAGE_KEY, JSON.stringify({ version: 2, records: updated }))
    return updated
  } catch {
    return null
  }
}

export function clearLastOpenIssueFallback(): void {
  try {
    localStorage.removeItem(LAST_OPEN_ISSUE_STORAGE_KEY)
  } catch {
    /* ignore storage errors */
  }
}

export async function loadLastOpenIssueRecords(
  bridgeIssues?: Partial<Pick<AgentDeckApi['issues'], 'getLastOpen'>>
): Promise<LastOpenIssueRecord[] | null> {
  if (typeof bridgeIssues?.getLastOpen === 'function') {
    try {
      const res = await bridgeIssues.getLastOpen()
      // 新主进程返回列表；normalizeLastOpenIssueRecords 同时兼容旧主进程的单条对象
      return normalizeLastOpenIssueRecords(res)
    } catch {
      return readLastOpenIssueFallback()
    }
  }
  return readLastOpenIssueFallback()
}

export async function saveLastOpenIssueRecord(
  input: LastOpenIssueInput,
  bridgeIssues?: Partial<Pick<AgentDeckApi['issues'], 'setLastOpen'>>
): Promise<LastOpenIssueRecord[] | null> {
  if (typeof bridgeIssues?.setLastOpen === 'function') {
    try {
      const res = await bridgeIssues.setLastOpen(input)
      // 主进程显式返回 null 表示校验失败或原子落盘失败：如实返回 null 以便调用方允许重试，
      // 不把未落盘的状态伪装为已确认；落盘成功后清理遗留的降级副本。
      const confirmed = normalizeLastOpenIssueRecords(res)
      if (confirmed) clearLastOpenIssueFallback()
      return confirmed
    } catch {
      return writeLastOpenIssueFallback(input)
    }
  }
  return writeLastOpenIssueFallback(input)
}

/** 按 targetId 删除单条记录（主进程 setLastOpen({removeTargetId})，降级走本地列表删除）；
 *  返回主进程给出的更新后列表（已空或失败则 null）。 */
export async function removeLastOpenIssueRecord(
  targetId: string,
  bridgeIssues?: Partial<Pick<AgentDeckApi['issues'], 'setLastOpen'>>
): Promise<LastOpenIssueRecord[] | null> {
  if (typeof bridgeIssues?.setLastOpen === 'function') {
    try {
      const res = await bridgeIssues.setLastOpen({ removeTargetId: targetId })
      // 主进程已处理（无论成败）：同步摘掉降级副本里的同一条，避免下次 IPC 不可用时把已失效记录从副本里捞回来
      removeLastOpenIssueFallback(targetId)
      return normalizeLastOpenIssueRecords(res)
    } catch {
      return removeLastOpenIssueFallback(targetId)
    }
  }
  return removeLastOpenIssueFallback(targetId)
}

export async function clearLastOpenIssueRecord(
  bridgeIssues?: Partial<Pick<AgentDeckApi['issues'], 'clearLastOpen'>>
): Promise<boolean> {
  if (typeof bridgeIssues?.clearLastOpen === 'function') {
    try {
      const res = await bridgeIssues.clearLastOpen()
      const ok = res?.ok === true
      if (ok) clearLastOpenIssueFallback()
      return ok
    } catch {
      clearLastOpenIssueFallback()
      return true
    }
  }
  clearLastOpenIssueFallback()
  return true
}

function clampDisplayText(value: string | undefined, max: number): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, max)
}

function validId(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  if (!trimmed || trimmed.length > LAST_OPEN_ISSUE_MAX_ID_CHARS) return undefined
  return trimmed
}

export function buildLastOpenIssueInput(
  activeId: string | null,
  ctx: {
    tasks: readonly Task[]
    issues: readonly Issue[]
    meetings: readonly Meeting[]
    meetingsReady: boolean
    openedAt?: number
  }
): LastOpenIssueInput | null {
  if (!activeId || !activeId.trim()) return null

  const openedAt =
    typeof ctx.openedAt === 'number' && Number.isFinite(ctx.openedAt) && Math.trunc(ctx.openedAt) > 0
      ? Math.trunc(ctx.openedAt)
      : undefined

  const meeting = meetingForNavigation(activeId, ctx.tasks, ctx.meetings)
  if (activeId.startsWith('meeting:') || meeting) {
    if (!meeting) return null
    const meetingId = validId(meeting.id)
    const targetId = meetingId ? validId(meetingRootId(meetingId)) : undefined
    const issue = meeting.issueId ? ctx.issues.find((item) => item.id === meeting.issueId) : undefined
    const title = clampDisplayText(issue?.title || meeting.topic, LAST_OPEN_ISSUE_MAX_TITLE_CHARS)
    if (!meetingId || !targetId || !title) return null
    const taskId = validId(meeting.containerTaskId)
    const issueId = validId(meeting.issueId)
    const issueIdentifier = clampDisplayText(issue?.identifier, LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS)
    const workdir = clampDisplayText(meeting.workdir, LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)
    return {
      targetId,
      kind: 'meeting',
      meetingId,
      ...(taskId ? { taskId } : {}),
      ...(issueId ? { issueId } : {}),
      ...(issueIdentifier ? { issueIdentifier } : {}),
      title,
      ...(workdir ? { workdir } : {}),
      ...(openedAt ? { openedAt } : {})
    }
  }

  const task = ctx.tasks.find((item) => item.id === activeId)
  if (!task) return null
  if (isMeetingInternalTask(task) || task.officeAgentId || task.council || task.suppressIssue) return null
  if (task.meetingTaskRole === 'container' || task.meetingId) return null

  const targetId = validId(task.id)
  if (!targetId || targetId.startsWith('meeting:')) return null
  const issue =
    (task.issueId ? ctx.issues.find((item) => item.id === task.issueId) : undefined) ??
    ctx.issues.find((item) => item.taskId === task.id)
  const issueId = validId(task.issueId || issue?.id)
  const issueIdentifier = clampDisplayText(issue?.identifier, LAST_OPEN_ISSUE_MAX_IDENTIFIER_CHARS)
  const title = clampDisplayText(issue?.title || task.title, LAST_OPEN_ISSUE_MAX_TITLE_CHARS)
  if (!title) return null
  const workdir = clampDisplayText(task.workdir, LAST_OPEN_ISSUE_MAX_WORKDIR_CHARS)

  return {
    targetId,
    kind: 'task',
    taskId: targetId,
    ...(issueId ? { issueId } : {}),
    ...(issueIdentifier ? { issueIdentifier } : {}),
    title,
    ...(workdir ? { workdir } : {}),
    ...(openedAt ? { openedAt } : {})
  }
}

export function lastOpenIssueSignature(input: LastOpenIssueInput): string {
  return [
    input.kind,
    input.targetId,
    input.taskId ?? '',
    input.issueId ?? '',
    input.issueIdentifier ?? '',
    input.meetingId ?? '',
    input.title,
    input.workdir ?? ''
  ].join('|')
}

function isLineageSuccessor(candidate: Task, ancestorId: string, byId: ReadonlyMap<string, Task>): boolean {
  const seen = new Set<string>()
  let cursor: Task | undefined = candidate
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    const prevId = cursor.continuesFrom ?? cursor.transfer?.fromTaskId
    if (!prevId) return false
    if (prevId === ancestorId) return true
    cursor = byId.get(prevId)
  }
  return false
}

function resolveMeetingCandidate(
  meeting: Meeting,
  record: LastOpenIssueRecord,
  issues: readonly Issue[]
): ResolvedLastOpenIssue {
  const presentation = meetingPresentation(meeting)
  const issue = meeting.issueId ? issues.find((item) => item.id === meeting.issueId) : undefined
  const title = issue?.title || meeting.topic || record.title
  const issueIdentifier = issue?.identifier || record.issueIdentifier
  const workdir = meeting.workdir?.trim() || record.workdir?.trim() || undefined
  const workspaceName = workspaceBasename(workdir)
  return {
    openTargetId: meetingRootId(meeting.id),
    kind: 'meeting',
    title,
    ...(issueIdentifier ? { issueIdentifier } : {}),
    statusKey: presentation.status,
    statusLabel: presentation.label,
    ...(workdir ? { workdir } : {}),
    ...(workspaceName ? { workspaceName } : {}),
    openedAt: record.openedAt
  }
}

export function resolveLastOpenIssueCandidate(
  record: LastOpenIssueRecord | null,
  ctx: {
    tasks: readonly Task[]
    issues: readonly Issue[]
    meetings: readonly Meeting[]
    tasksReady: boolean
    issuesReady: boolean
    meetingsReady: boolean
    tasksError?: string | null
    issuesError?: string | null
    meetingsError?: string | null
  }
): LastOpenIssueResolution {
  if (record === null) return { status: 'missing' }
  if (!ctx.tasksReady || ctx.tasksError) return { status: 'pending' }

  const savedTaskId = record.taskId ?? record.targetId

  // 1. 会议记录或已转归独占会议的 Issue：优先按会议解析（避免会议目录替换普通容器任务后误判 missing）
  if (record.kind === 'meeting') {
    if (!ctx.meetingsReady || ctx.meetingsError) return { status: 'pending' }
    const meetingIdFromTarget = record.targetId.startsWith('meeting:')
      ? record.targetId.slice('meeting:'.length)
      : ''
    const meeting =
      (record.meetingId ? ctx.meetings.find((item) => item.id === record.meetingId) : undefined) ??
      (meetingIdFromTarget ? ctx.meetings.find((item) => item.id === meetingIdFromTarget) : undefined) ??
      (record.issueId ? ctx.meetings.find((item) => item.issueId === record.issueId) : undefined)
    if (!meeting) {
      // issues 目录尚未成功就绪且无明确错误时不急于宣判缺失
      if (!ctx.issuesReady && !ctx.issuesError) return { status: 'pending' }
      return { status: 'missing' }
    }
    if (!ctx.issuesReady && !ctx.issuesError) return { status: 'pending' }
    return { status: 'ready', candidate: resolveMeetingCandidate(meeting, record, ctx.issues) }
  }

  // 检查普通任务记录是否已归属某个会议（如历史 Issue 后转为独占会议）
  const ownedMeeting =
    meetingForNavigation(savedTaskId, ctx.tasks, ctx.meetings) ??
    (record.issueId
      ? ctx.meetings.find((item) => item.ownsIssue !== false && item.issueId === record.issueId) ?? null
      : null)
  if (ownedMeeting) {
    if (!ctx.issuesReady && !ctx.issuesError) return { status: 'pending' }
    return { status: 'ready', candidate: resolveMeetingCandidate(ownedMeeting, record, ctx.issues) }
  }

  // 若原始任务本身带有会议归属标记，等待会议目录就绪，绝不先按普通任务闪烁展示或误删
  const rawSavedTask = ctx.tasks.find((item) => item.id === savedTaskId)
  if (rawSavedTask && (rawSavedTask.meetingId || rawSavedTask.meetingTaskRole === 'container')) {
    if (!ctx.meetingsReady || ctx.meetingsError) return { status: 'pending' }
  }

  // 2. 普通任务 / Issue 解析（使用原始公开任务，避免会议投影中途隐藏目标）
  const visibleTasks = publicTasksOf(ctx.tasks).filter(
    (task) => !task.id.startsWith('meeting:') && !isMeetingInternalTask(task) && !task.council
  )
  const visibleById = new Map(visibleTasks.map((task) => [task.id, task]))
  const issue =
    (record.issueId ? ctx.issues.find((item) => item.id === record.issueId) : undefined) ??
    ctx.issues.find((item) => item.taskId === savedTaskId)
  const savedTask = visibleById.get(savedTaskId)
  const latestTask = issue?.taskId ? visibleById.get(issue.taskId) : undefined

  // 在未确认 issuesReady 前，若还没报错先等 issues 就绪（拿最新标题/编号及接力后继）
  if (!ctx.issuesReady && !ctx.issuesError) return { status: 'pending' }

  let chosenTask: Task | undefined
  if (!savedTask && latestTask) {
    chosenTask = latestTask
  } else if (
    savedTask &&
    latestTask &&
    latestTask.id !== savedTask.id &&
    latestTask.createdAt >= record.openedAt &&
    (isLineageSuccessor(latestTask, savedTask.id, visibleById) || !latestTask.continuesFrom)
  ) {
    chosenTask = latestTask
  } else if (savedTask) {
    chosenTask = savedTask
  }

  if (!chosenTask) {
    // 关键守卫：只有当权威任务目录 + Issue 目录 + 会议目录全部**成功**就绪时才允许返回 missing 并触发清理；
    // 任一目录尚在加载或读取失败（如 issuesError / meetingsError），保留磁盘记录待重试，绝不误删！
    if (!ctx.issuesReady || ctx.issuesError || !ctx.meetingsReady || ctx.meetingsError) {
      return { status: 'pending' }
    }
    return { status: 'missing' }
  }

  // 若目标任务仍有成为独占会议容器的可能（meetings 尚未到达且未报错），暂等会议目录到达一次以防闪烁跳变
  if (!ctx.meetingsReady && !ctx.meetingsError) return { status: 'pending' }

  const statusKey = isSuspendedRunning(chosenTask) ? 'suspended' : chosenTask.status
  const statusLabel = taskDisplayStatusLabel(chosenTask)
  const title = issue?.title || chosenTask.title || record.title
  const issueIdentifier = issue?.identifier || record.issueIdentifier
  const workdir = chosenTask.workdir?.trim() || record.workdir?.trim() || undefined
  const workspaceName = workspaceBasename(workdir)

  return {
    status: 'ready',
    candidate: {
      openTargetId: chosenTask.id,
      kind: 'task',
      title,
      ...(issueIdentifier ? { issueIdentifier } : {}),
      statusKey,
      statusLabel,
      ...(workdir ? { workdir } : {}),
      ...(workspaceName ? { workspaceName } : {}),
      openedAt: record.openedAt
    }
  }
}

export type LastOpenIssueCandidatesResolution =
  | { status: 'pending'; candidates: []; missingTargets: [] }
  | { status: 'missing'; candidates: []; missingTargets: string[] }
  | { status: 'ready'; candidates: ResolvedLastOpenIssue[]; missingTargets: string[] }

/**
 * 列表版解析：逐条走 resolveLastOpenIssueCandidate。
 * - 目录仍在加载时任一条 pending → 整体 pending（避免列表随目录分批到达逐行闪现），绝不提前宣判；
 * - 目录已读取失败（本会话不会再就绪）：卡在它上面的条目只跳过——不展示也绝不进 missingTargets；
 * - 多条记录解析到同一导航目标时按 openTargetId 去重（保留 openedAt 最新），sourceTargetIds 记下全部来源；
 * - 全部 missing → missing（调用方可据此清理）；仍有无法判定的条目时保持 pending，不宣判整体缺失；
 * - 否则 ready：candidates 按 openedAt 降序，missingTargets 给出已失效条目供逐条清理。
 */
export function resolveLastOpenIssueCandidates(
  records: LastOpenIssueRecord[] | null,
  ctx: {
    tasks: readonly Task[]
    issues: readonly Issue[]
    meetings: readonly Meeting[]
    tasksReady: boolean
    issuesReady: boolean
    meetingsReady: boolean
    tasksError?: string | null
    issuesError?: string | null
    meetingsError?: string | null
  }
): LastOpenIssueCandidatesResolution {
  if (!records || records.length === 0) return { status: 'missing', candidates: [], missingTargets: [] }
  const directoryFailed = Boolean(ctx.tasksError || ctx.issuesError || ctx.meetingsError)
  const byTarget = new Map<string, ResolvedLastOpenIssue>()
  const missingTargets: string[] = []
  let undecidable = 0
  for (const record of records) {
    const resolution = resolveLastOpenIssueCandidate(record, ctx)
    if (resolution.status === 'ready') {
      const candidate = resolution.candidate
      const existing = byTarget.get(candidate.openTargetId)
      if (!existing) {
        byTarget.set(candidate.openTargetId, { ...candidate, sourceTargetIds: [record.targetId] })
      } else {
        const sourceTargetIds = [...(existing.sourceTargetIds ?? []), record.targetId]
        byTarget.set(
          candidate.openTargetId,
          candidate.openedAt > existing.openedAt ? { ...candidate, sourceTargetIds } : { ...existing, sourceTargetIds }
        )
      }
    } else if (resolution.status === 'missing') {
      missingTargets.push(record.targetId)
    } else if (!directoryFailed) {
      return { status: 'pending', candidates: [], missingTargets: [] }
    } else {
      undecidable += 1
    }
  }
  const candidates = [...byTarget.values()].sort((a, b) => b.openedAt - a.openedAt)
  if (candidates.length === 0) {
    return undecidable > 0
      ? { status: 'pending', candidates: [], missingTargets: [] }
      : { status: 'missing', candidates: [], missingTargets }
  }
  return { status: 'ready', candidates, missingTargets }
}

export interface LastIssueRestoreNoticeProps {
  candidates: ResolvedLastOpenIssue[]
  onRestore: (targetId: string) => void
  onRestoreAll: () => void
  onDismiss: () => void
}

function shouldDismissOnEscape(
  event: Pick<globalThis.KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'keyCode' | 'target'>
): boolean {
  if (event.key !== 'Escape') return false
  if (event.defaultPrevented) return false
  if (isComposingKey(event)) return false
  if (isEditableTarget(event.target as HTMLElement | null)) return false
  if (interactionLayers.hasOpen()) return false
  return true
}

/**
 * 启动时在右上角 .floating-confirm-stack 内浮出的「恢复上次打开的 Issue」快捷弹窗。
 * 非模态、不抢焦点、零额外定时器，由 Esc / 稍后 / 关闭收起。
 * 单条时保持卡片式「恢复打开」；多条（≤ LAST_OPEN_ISSUE_MAX_RECORDS）时逐行可点，点一行后浮窗
 * 保留给其余候选继续逐条恢复；页脚「恢复打开」指向最新一条，「全部恢复」一键打开成页签（最新一条为激活页）。
 */
export function LastIssueRestoreNotice({ candidates, onRestore, onRestoreAll, onDismiss }: LastIssueRestoreNoticeProps) {
  const sectionRef = useRef<HTMLElement | null>(null)
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  /** 被点的行会随候选更新被移除：记下它的序号，更新后把焦点接到同一位置的行（没有行则接到「恢复打开」），不让焦点掉回 body */
  const focusAfterRestoreRef = useRef<number | null>(null)
  const latest = candidates[0]

  useEffect(() => {
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.target instanceof Node && sectionRef.current?.contains(event.target)) return
      if (!shouldDismissOnEscape(event)) return
      onDismissRef.current()
    }
    window.addEventListener('keydown', handleWindowKeyDown)
    return () => window.removeEventListener('keydown', handleWindowKeyDown)
  }, [])

  useEffect(() => {
    const index = focusAfterRestoreRef.current
    if (index === null) return
    focusAfterRestoreRef.current = null
    // 焦点已被别处接走时不抢
    if (document.activeElement !== document.body) return
    const rows = sectionRef.current?.querySelectorAll<HTMLElement>('.lir-row')
    const nextRow = rows && rows.length > 0 ? rows[Math.min(index, rows.length - 1)] : undefined
    const target = nextRow ?? sectionRef.current?.querySelector<HTMLElement>('.lir-btn.is-primary')
    target?.focus()
  }, [candidates])

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!shouldDismissOnEscape(event.nativeEvent)) return
    event.stopPropagation()
    onDismiss()
  }

  // 调用方保证候选非空；空数组时直接不渲染，避免读 candidates[0] 崩溃
  if (!latest) return null

  const ageMs = Date.now() - latest.openedAt
  const timeText = ageMs >= 0 && ageMs < 60_000 ? '刚刚' : (fmtTime(latest.openedAt) || '刚刚')
  const fullTime = fmtFullTime(latest.openedAt)
  const isSingle = candidates.length === 1

  return (
    <section
      ref={sectionRef}
      className="last-issue-restore-notice"
      role="status"
      aria-live="polite"
      aria-label="恢复上次打开的 Issue"
      onKeyDown={handleKeyDown}
    >
      <div className="lir-head">
        <div className="lir-heading">
          <span className="lir-icon" aria-hidden="true">
            <RotateCcw size={13} aria-hidden="true" />
          </span>
          <strong className="lir-title">恢复上次打开的 Issue</strong>
          {!isSingle && <span className="lir-count">{candidates.length} 条</span>}
        </div>
        <div className="lir-head-right">
          <span className="lir-time" title={fullTime || undefined}>
            {timeText}
          </span>
          <button
            type="button"
            className="lir-close"
            aria-label="关闭恢复提示"
            title="关闭"
            onClick={onDismiss}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      {isSingle ? (
        <div className="lir-card" data-restore-target={latest.openTargetId}>
          <div className="lir-card-top">
            <span className={`lir-dot is-${latest.statusKey}`} aria-hidden="true" />
            <p className="lir-issue-title" title={latest.title}>
              {latest.title}
            </p>
          </div>
          <div className="lir-meta">
            {latest.kind === 'meeting' ? (
              <span className="lir-id is-meeting">会议</span>
            ) : latest.issueIdentifier ? (
              <span className="lir-id">{latest.issueIdentifier}</span>
            ) : null}
            <span className={`lir-status is-${latest.statusKey}`}>{latest.statusLabel}</span>
            {latest.workspaceName && (
              <>
                <span className="lir-sep" aria-hidden="true">·</span>
                <span className="lir-workspace" title={latest.workdir}>
                  <Folder size={11} aria-hidden="true" />
                  <span className="lir-workspace-name">{latest.workspaceName}</span>
                </span>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="lir-list">
          {candidates.map((candidate, index) => {
            // 可访问名称覆盖全部可见文本（标题、编号/会议标记、状态、工作区），同名同状态的行再靠打开时间区分
            const rowTime = fmtTime(candidate.openedAt) || '刚刚'
            const rowParts = [
              candidate.title,
              candidate.kind === 'meeting' ? '会议' : candidate.issueIdentifier,
              candidate.statusLabel,
              candidate.workspaceName
            ].filter(Boolean)
            return (
              <button
                type="button"
                key={candidate.openTargetId}
                className="lir-row"
                data-restore-target={candidate.openTargetId}
                title={candidate.title}
                aria-label={`恢复 ${rowParts.join('，')}，打开于 ${rowTime}`}
                onClick={() => {
                  focusAfterRestoreRef.current = index
                  onRestore(candidate.openTargetId)
                }}
              >
                <span className={`lir-dot is-${candidate.statusKey}`} aria-hidden="true" />
                <span className="lir-row-title">{candidate.title}</span>
                {candidate.kind === 'meeting' ? (
                  <span className="lir-id is-meeting">会议</span>
                ) : candidate.issueIdentifier ? (
                  <span className="lir-id">{candidate.issueIdentifier}</span>
                ) : null}
                <span className={`lir-status is-${candidate.statusKey}`}>{candidate.statusLabel}</span>
                {candidate.workspaceName && (
                  <span className="lir-workspace" title={candidate.workdir}>
                    <Folder size={11} aria-hidden="true" />
                    <span className="lir-workspace-name">{candidate.workspaceName}</span>
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}

      <div className="lir-foot">
        <span className="lir-hint">
          <kbd>Esc</kbd> 关闭
        </span>
        <div className="lir-actions">
          <button type="button" className="lir-btn" onClick={onDismiss}>
            稍后
          </button>
          {!isSingle && (
            <button type="button" className="lir-btn" onClick={onRestoreAll}>
              <span>全部恢复</span>
            </button>
          )}
          <button
            type="button"
            className="lir-btn is-primary"
            title={isSingle ? undefined : '恢复最近打开的一条'}
            onClick={() => onRestore(latest.openTargetId)}
          >
            <span>恢复打开</span>
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  )
}

import type { Task, TaskEvent } from '../shared/types'
import { isTaskEventLiveOnly } from '../shared/types'
import type { Checkpoint } from '../shared/checkpoints'
import type { CheckpointScope } from './checkpoint-scope'
import type { RelayArchive } from './relay-archive'
import type { RelayEventIndex, RelayFact } from './relay-event-index'
import { deliveryVersion } from './delivery-handoff'
import { eventDigest, recordDigest } from './relay-artifacts/records'

/** Read-only checkpoint catalog and evidence scope (阶段 8). Consumes a verified
 * relay archive from the caller and reuses its per-session event indexes instead
 * of rescanning logs point by point. Never accepts paths, snapshots or event
 * bodies to write: the only input besides the archive is a bounded reader, and
 * every scope boundary is fingerprinted so replacement or a late generation
 * change invalidates the checkpoint instead of silently expanding the range. */

type Reader = (id: string, after: number, limit: number) => TaskEvent[]

const ID_SCHEMA = 'ck1'
const FP_CHARS = 12
const MAX_POINTS = 400
const MAX_SCOPE_EVENTS = 2000
const READ_PAGE = 500
const MAX_WORKERS = 200
const CONVERSATION_MAX = 8000
const LIMIT = { requirement: 1200, turn: 400, assistant: 240, label: 24, gap: 200 }

const clip = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)
}
const oneLine = (text: string, limit: number): string => clip(text.replace(/\s+/g, ' ').trim(), limit)
const label = (text: string, limit: number): string => {
  const clean = oneLine(text, limit)
  return clean.length < oneLine(text, 2048).length ? clean + '…' : clean
}

/** Genuine user input as recorded by the relay index. System backfills never
 * produce facts, and the initial input lives on task.prompt rather than facts. */
const isUserInputFact = (f: RelayFact): boolean =>
  (f.kind === 'revision' && f.source === 'user') || (f.kind === 'decision' && f.source === 'user')

const isSystemInputEvent = (event: TaskEvent): boolean => event.type === 'agentdeck.system-input'
  || (!!event.data && typeof event.data === 'object' && !Array.isArray(event.data)
    && (event.data as Record<string, unknown>).relayOrigin === 'system')

/** Deliveries whose disposition evidence survives; read-only investigation reports are not code scope. */
const hasDeliveryIdentity = (c: Task): boolean =>
  !!(c.deliveryHandoff || c.deliveryReview || c.worktree?.branch || c.delegateDeliveredAt)

interface SessionView {
  task: Task
  sessionIndex: number
  stage: number
  stageTaskId: string
  requirementVersion: number
  planVersion: number
  index?: RelayEventIndex
}

function sessionViews(archive: RelayArchive): SessionView[] {
  const indexByTask = new Map(archive.snapshot.indexes.map(ix => [ix.taskId, ix]))
  const stageByTask = new Map(archive.snapshot.stages.map(s => [s.taskId, s]))
  return archive.chain.map((task, i) => {
    const s = stageByTask.get(task.id)
    return {
      task,
      sessionIndex: s?.sessionIndex ?? i + 1,
      stage: s?.stage ?? 1,
      stageTaskId: s?.stageTaskId ?? task.id,
      requirementVersion: s?.requirementVersion ?? 1,
      planVersion: s?.planVersion ?? 1,
      index: indexByTask.get(task.id)
    }
  })
}

function pushGap(gaps: string[], gap: string): void {
  const clean = oneLine(gap, LIMIT.gap)
  if (clean && !gaps.includes(clean)) gaps.push(clean)
}

interface InternalPoint {
  checkpoint: Checkpoint
  /** Conversation ends at this session. Code selection is scoped separately. */
  boundarySessionIndex: number
  /** Retained tail of the boundary session. */
  throughSeq: number
  /** Turn anchors only: the user event to re-verify against the raw log. */
  anchorSessionId?: string
  anchorSeq?: number
  anchorDigest?: string
  requirementVersion: number
}

const pointId = (rootTaskId: string, kind: Checkpoint['kind'], sourceTaskId: string,
  throughSeq: number, workerTaskId: string | undefined, fpSource: unknown): string =>
  [ID_SCHEMA, rootTaskId, kind, sourceTaskId, throughSeq, workerTaskId ?? '-', recordDigest(fpSource).slice(0, FP_CHARS)].join('.')

function resolveOwnerSession(child: Task, sessions: SessionView[], childById: Map<string, Task>): SessionView | undefined {
  let owner = child.deliveryHandoff?.ownerTaskId ?? child.parentTaskId
  const seen = new Set<string>()
  while (owner && !seen.has(owner)) {
    seen.add(owner)
    const direct = sessions.find(s => s.task.id === owner)
    if (direct) return direct
    const parent = childById.get(owner)
    if (!parent) return undefined
    owner = parent.deliveryHandoff?.ownerTaskId ?? parent.parentTaskId
  }
  return undefined
}

/** Boundary fingerprint of a retained session end: sequence identity plus the
 * last durable event's fingerprint, so late appends, truncation and same-length
 * replacement all change the checkpoint identity. One single-event read per
 * session per catalog build, cached across the points that share the boundary. */
function boundaryFingerprints(sessions: SessionView[], read: Reader, gaps: string[]): Map<string, string> {
  const cache = new Map<string, string>()
  for (const prev of sessions) {
    const lastSeq = prev.index?.lastSeq ?? 0
    const base = [lastSeq, prev.index?.count ?? 0, prev.task.runId, Boolean(prev.index?.gap)]
    if (lastSeq >= 1) {
      try {
        const last = (read(prev.task.id, lastSeq - 1, 1) ?? [])
          .find(e => e && e.seq === lastSeq && !isTaskEventLiveOnly(e))
        if (last) { cache.set(prev.task.id, recordDigest([...base, eventDigest(last)])); continue }
      } catch (error) {
        pushGap(gaps, `${prev.task.id}：边界事件读取失败，检查点指纹降级为序号与运行身份（${error instanceof Error ? error.message : error}）`)
      }
    }
    cache.set(prev.task.id, recordDigest(base))
  }
  return cache
}

function buildPoints(archive: RelayArchive, read: Reader): { points: InternalPoint[]; gaps: string[] } {
  const sessions = sessionViews(archive)
  const gaps: string[] = [...archive.gaps]
  const points: InternalPoint[] = []
  const fingerprints = boundaryFingerprints(sessions, read, gaps)
  const first = sessions[0]
  if (first?.index && !first.index.gap && first.index.count) {
    for (const kind of ['turn', 'stage'] as const) {
      if (kind === 'turn' && first.index.facts.some(f => f.seq === 1 && isUserInputFact(f))) continue
      points.push({
        boundarySessionIndex: 1, throughSeq: 0, requirementVersion: 1,
        checkpoint: {
          id: pointId(first.task.id, kind, first.task.id, 0, undefined, ['initial', first.task.prompt]),
          kind, label: kind === 'turn' ? '首回合前' : '第 1 阶段前', sourceTaskId: first.task.id,
          stageTaskId: first.task.id, stage: 1, sessionIndex: 1, throughSeq: 0
        }
      })
    }
  }

  // Turn checkpoints: before each genuine user turn. A transfer's explicit user
  // supplement opens its session, so its boundary sits at the previous session's end.
  sessions.forEach((s, i) => {
    const instruction = s.task.transfer?.userInstruction?.trim()
    if (instruction && i > 0) {
      const prev = sessions[i - 1]
      if (!prev.index || prev.index.gap) {
        pushGap(gaps, `第${s.sessionIndex}会话开始前：前序会话 ${prev.task.id} 事件索引缺失或存在缺口，未提供该边界检查点`)
      } else {
        const fp = recordDigest(['transfer-instruction', s.task.id, instruction, fingerprints.get(prev.task.id) ?? ''])
        points.push({
          boundarySessionIndex: prev.sessionIndex, throughSeq: prev.index.lastSeq,
          requirementVersion: s.requirementVersion,
          checkpoint: {
            id: pointId(archive.snapshot.rootTaskId, 'turn', prev.task.id, prev.index.lastSeq, undefined, fp),
            kind: 'turn', label: `第${s.sessionIndex}会话开始前（转接补充：${label(instruction, LIMIT.label)}）`,
            sourceTaskId: prev.task.id, stageTaskId: s.stageTaskId, stage: s.stage, sessionIndex: s.sessionIndex,
            throughSeq: prev.index.lastSeq, ...(prev.task.runId ? { runId: prev.task.runId } : {})
          }
        })
      }
    }
    if (s.index?.gap) {
      pushGap(gaps, `第${s.sessionIndex}会话 ${s.task.id}：事件索引存在缺口，为避免扩大回退范围，未提供该会话内的回合检查点`)
      return
    }
    for (const f of s.index?.facts ?? []) {
      if (f.seq < 1 || !f.digest || !isUserInputFact(f)) continue
      points.push({
        boundarySessionIndex: s.sessionIndex, throughSeq: f.seq - 1,
        anchorSessionId: s.task.id, anchorSeq: f.seq, anchorDigest: f.digest,
        requirementVersion: s.requirementVersion,
        checkpoint: {
          id: pointId(archive.snapshot.rootTaskId, 'turn', s.task.id, f.seq - 1, undefined, ['user-turn', s.task.id, f.seq, f.digest]),
          kind: 'turn', label: `第${s.sessionIndex}会话「${label(f.text, LIMIT.label)}」之前`,
          sourceTaskId: s.task.id, stageTaskId: s.stageTaskId, stage: s.stage, sessionIndex: s.sessionIndex,
          throughSeq: f.seq - 1, ...(f.runId ? { runId: f.runId } : {})
        }
      })
    }
  })

  // Stage checkpoints: before each stage ≥ 2, including every session of that
  // stage. Transfers and context continuations never advance the stage.
  const byStage = new Map<number, SessionView[]>()
  for (const s of sessions) {
    const group = byStage.get(s.stage) ?? []
    group.push(s)
    byStage.set(s.stage, group)
  }
  for (const [stage, group] of [...byStage.entries()].sort((a, b) => a[0] - b[0])) {
    if (stage <= 1) continue
    const entry = group[0]
    const prev = byStage.get(stage - 1)?.at(-1)
    if (!prev?.index || prev.index.gap) {
      pushGap(gaps, `第${stage}阶段开始前：前序会话事件索引缺失或存在缺口，未提供阶段检查点`)
      continue
    }
    const fp = recordDigest(['stage-boundary', stage, entry.task.id, fingerprints.get(prev.task.id) ?? ''])
    points.push({
      boundarySessionIndex: prev.sessionIndex, throughSeq: prev.index.lastSeq,
      requirementVersion: entry.requirementVersion,
      checkpoint: {
        id: pointId(archive.snapshot.rootTaskId, 'stage', prev.task.id, prev.index.lastSeq, undefined, fp),
        kind: 'stage', label: `第${stage}阶段开始前（${label(entry.task.title || entry.task.prompt, LIMIT.label)}）`,
        sourceTaskId: prev.task.id, stageTaskId: entry.task.id, stage, sessionIndex: entry.sessionIndex,
        throughSeq: prev.index.lastSeq, ...(prev.task.runId ? { runId: prev.task.runId } : {})
      }
    })
  }

  // A delivery has its own code scope. Bind its conversation to the last visible fact before delivery.
  const childById = new Map(archive.children.map(c => [c.id, c]))
  for (const child of archive.children) {
    if (child.investigation || !hasDeliveryIdentity(child)) continue
    const owner = resolveOwnerSession(child, sessions, childById)
    if (!owner) continue
    if (!owner.index || owner.index.gap) {
      pushGap(gaps, `队员交付 ${child.id}：归属会话事件索引缺失或存在缺口，未提供交付检查点`)
      continue
    }
    const at = child.delegateDeliveredAt ?? child.worktree?.mergedAt ?? child.deliveryReview?.at ?? child.endedAt
    const tail = [...owner.index.facts, ...(owner.index.artifacts ?? [])]
      .reduce((seq, event) => at && event.ts < at ? Math.max(seq, event.seq) : seq, 0)
    if (!at) pushGap(gaps, '缺少交付时间，只保留所属会话之前的对话和初始要求')
    const fp = recordDigest(['worker-delivery', child.id, deliveryVersion(child), child.runId, child.dispatchId, child.workVersion, at])
    points.push({
      boundarySessionIndex: owner.sessionIndex, throughSeq: tail,
      requirementVersion: owner.requirementVersion,
      checkpoint: {
        id: pointId(archive.snapshot.rootTaskId, 'worker', owner.task.id, tail, child.id, fp),
        kind: 'worker', label: `队员「${label(child.title, LIMIT.label)}」交付前`,
        sourceTaskId: owner.task.id, stageTaskId: owner.stageTaskId, stage: owner.stage, sessionIndex: owner.sessionIndex,
        throughSeq: tail, workerTaskId: child.id, ...(child.runId ? { runId: child.runId } : {})
      }
    })
  }

  const rank = { stage: 0, turn: 1, worker: 2 } as const
  points.sort((a, b) => a.boundarySessionIndex - b.boundarySessionIndex || a.throughSeq - b.throughSeq
    || rank[a.checkpoint.kind] - rank[b.checkpoint.kind]
    || (a.checkpoint.workerTaskId ?? '').localeCompare(b.checkpoint.workerTaskId ?? ''))
  if (points.length > MAX_POINTS) {
    pushGap(gaps, `检查点目录已裁剪，最多保留 ${MAX_POINTS} 条`)
    points.splice(0, points.length - MAX_POINTS)
  }
  return { points, gaps }
}

function readEventsBounded(read: Reader, id: string, afterSeq: number, gaps: string[]): { events: TaskEvent[]; complete: boolean } {
  const events: TaskEvent[] = []
  let cursor = afterSeq
  try {
    while (events.length < MAX_SCOPE_EVENTS) {
      const batch = read(id, cursor, READ_PAGE)
      if (!Array.isArray(batch) || batch.length === 0) return { events, complete: true }
      let maxSeq = cursor
      for (const ev of batch) {
        if (!ev || !Number.isSafeInteger(ev.seq) || ev.seq <= cursor || isTaskEventLiveOnly(ev)) continue
        if (ev.seq > maxSeq) maxSeq = ev.seq
        if (events.length < MAX_SCOPE_EVENTS) events.push(ev)
      }
      if (maxSeq <= cursor) return { events, complete: true }
      cursor = maxSeq
      if (batch.length < READ_PAGE) return { events, complete: true }
    }
  } catch (error) {
    pushGap(gaps, `${id}：回退范围事件读取失败，已停止扩大范围（${error instanceof Error ? error.message : error}）`)
    return { events, complete: false }
  }
  pushGap(gaps, `${id}：回退范围事件超出读取上限 ${MAX_SCOPE_EVENTS} 条，已停止扩大范围`)
  return { events, complete: false }
}

function buildConversation(sessions: SessionView[], boundarySessionIndex: number, throughSeq: number,
  includeAllOfBoundary: boolean, gaps: string[]): string {
  const seen = new Set<string>()
  const lines: string[] = []
  const emit = (line: string): void => {
    if (!line || seen.has(line)) return
    seen.add(line)
    lines.push(line)
  }
  for (const s of sessions) {
    if (s.sessionIndex > boundarySessionIndex) break
    const last = s.index?.lastSeq ?? 0
    const retainedFully = includeAllOfBoundary || s.sessionIndex < boundarySessionIndex || throughSeq >= last
    const limit = retainedFully ? Number.MAX_SAFE_INTEGER : throughSeq
    if (s.sessionIndex === 1) emit(clip(s.task.prompt.trim(), LIMIT.requirement))
    else if (s.task.transfer?.userInstruction?.trim()) emit('【转接补充】' + clip(s.task.transfer.userInstruction.trim(), LIMIT.turn))
    const parts: Array<{ seq: number; line: string }> = []
    for (const f of s.index?.facts ?? []) {
      if (f.seq > limit || !isUserInputFact(f)) continue
      parts.push({ seq: f.seq, line: `（第${s.sessionIndex}会话）【用户】` + clip(f.text.trim(), LIMIT.turn) })
    }
    for (const a of s.index?.artifacts ?? []) {
      if (a.report && a.seq <= limit) parts.push({ seq: a.seq, line: `（第${s.sessionIndex}会话）【助手】` + clip(a.report.trim(), LIMIT.assistant) })
    }
    parts.sort((x, y) => x.seq - y.seq)
    for (const p of parts) emit(p.line)
    if (retainedFully && !s.index?.artifacts?.some(a => a.report) && s.index?.count) {
      for (const r of s.index?.recent ?? []) {
        if (r.assistant?.trim()) emit(`（第${s.sessionIndex}会话）【助手】` + clip(r.assistant.trim(), LIMIT.assistant))
      }
    }
  }
  let text = lines.join('\n')
  if (text.length > CONVERSATION_MAX) {
    text = clip(text, LIMIT.requirement) + '\n…\n' + text.slice(-(CONVERSATION_MAX - LIMIT.requirement - 3))
    pushGap(gaps, '对话摘要超出上限，已截断')
  }
  return text
}

function buildScope(archive: RelayArchive, read: Reader, point: InternalPoint, gaps: string[]): CheckpointScope {
  const current = archive.chain.at(-1)
  if (!current) throw new Error('检查点档案缺少当前会话，无法解析检查点')
  const sessions = sessionViews(archive)
  const scopeGaps = [...gaps]
  const isWorker = point.checkpoint.kind === 'worker'
  const scopeSessions: CheckpointScope['sessions'] = []
  const undoneFingerprints: unknown[] = []

  if (!isWorker) {
    for (const s of sessions) {
      const turn = point.checkpoint.kind === 'turn'
      if (turn ? s.sessionIndex !== point.checkpoint.sessionIndex : s.stageTaskId !== point.checkpoint.stageTaskId) continue
      const after = s.sessionIndex === point.boundarySessionIndex ? point.throughSeq : 0
      const { events, complete } = readEventsBounded(read, s.task.id, after, scopeGaps)
      events.sort((a, b) => a.seq - b.seq)
      if (turn) {
        const end = events.findIndex(e => e.seq !== point.anchorSeq && e.kind === 'user' && !isSystemInputEvent(e)
          && (e.data as { relayOrigin?: string } | undefined)?.relayOrigin !== 'initial'
          && !(e.seq === 1 && !s.task.continuesFrom && e.text?.trim() === s.task.prompt.trim()))
        if (end >= 0) events.splice(end)
      }
      if (!complete || s.index?.gap || s.index?.readError) events.length = 0
      scopeSessions.push({ task: s.task, events })
      if (s.index?.gap) pushGap(scopeGaps, `${s.task.id}：${s.index.gap}`)
      undoneFingerprints.push([s.task.id, s.task.runId, s.index?.lastSeq ?? 0, s.index?.count ?? 0, complete,
        events.map(eventDigest), s.task.requestSpanId, s.task.workVersion, s.requirementVersion, s.planVersion])
    }
    if (point.anchorSessionId && point.anchorSeq && point.anchorDigest) {
      // Verify the anchor turn against the raw log: a stale index, a rewritten
      // event or a system backfill must invalidate instead of expanding scope.
      try {
        const matches = (read(point.anchorSessionId, point.anchorSeq - 1, 1) ?? []).filter(e => e && e.seq === point.anchorSeq)
        const [ev] = matches.filter(e => !isTaskEventLiveOnly(e))
        if (!ev || matches.length !== 1) throw new Error('missing')
        if (eventDigest(ev) !== point.anchorDigest) throw new Error('replaced')
        if (ev.kind !== 'user' || isSystemInputEvent(ev)) throw new Error('not-user')
      } catch (err) {
        const reason = err instanceof Error ? err.message : ''
        throw new Error(reason === 'replaced' ? '检查点已失效：边界回合事件内容已被替换或换代'
          : reason === 'not-user' ? '检查点已失效：边界事件不再是真实用户输入（可能为系统回灌）'
            : `检查点已失效：边界回合无法从事件日志核实（${point.anchorSessionId}#${point.anchorSeq}）`)
      }
    }
  }

  const workers: Task[] = []
  if (isWorker) {
    const child = archive.children.find(c => c.id === point.checkpoint.workerTaskId)
    if (child) workers.push(child)
  } else {
    const undoneIds = new Set(scopeSessions.map(s => s.task.id))
    const childById = new Map(archive.children.map(c => [c.id, c]))
    for (const c of archive.children) {
      if (workers.length >= MAX_WORKERS) {
        pushGap(scopeGaps, `范围内队员交付超出 ${MAX_WORKERS} 条，已停止扩大范围`)
        break
      }
      if (c.investigation || !hasDeliveryIdentity(c)) continue
      const owner = resolveOwnerSession(c, sessions, childById)
      if (!owner || !undoneIds.has(owner.task.id)) continue
      if (point.checkpoint.kind === 'turn') {
        const span = scopeSessions[0]?.events
        const runId = span?.[0]?.execution?.runId
        if (!runId || c.delegateSourceRunId !== runId || c.parentTaskId !== owner.task.id ||
          !span.length || c.createdAt < span[0].ts || c.createdAt > span[span.length - 1].ts) continue
      }
      workers.push(c)
    }
  }

  const conversation = buildConversation(sessions, point.boundarySessionIndex, point.throughSeq, false, scopeGaps)
  const digest = recordDigest([
    'checkpoint-scope-v1', point.checkpoint.id, archive.snapshot.rootTaskId, archive.snapshot.issueId,
    current.id, current.runId, current.workVersion,
    point.requirementVersion, point.checkpoint.stage, point.checkpoint.stageTaskId, point.throughSeq,
    undoneFingerprints,
    workers.map(w => [w.id, w.runId, w.workVersion, deliveryVersion(w)]),
    recordDigest(conversation)
  ])
  return { point: point.checkpoint, current, conversation, sessions: scopeSessions, workers, gaps: scopeGaps, digest }
}

function diagnose(archive: RelayArchive, checkpointId: string): Error {
  const id = typeof checkpointId === 'string' ? checkpointId : ''
  const parts = id.split('.')
  const seq = Number(parts[4])
  if (parts.length !== 7 || parts[0] !== ID_SCHEMA || !Number.isSafeInteger(seq) || seq < 0) {
    return new Error(`检查点不存在：无法识别的检查点标识 ${clip(id, 80)}`)
  }
  const [, rootTaskId, kind, sourceTaskId, , workerId] = parts
  if (rootTaskId !== archive.snapshot.rootTaskId) {
    return new Error(`检查点跨链：${clip(id, 80)} 属于任务链 ${rootTaskId}，当前档案是 ${archive.snapshot.rootTaskId}`)
  }
  if (kind === 'worker') {
    const child = archive.children.find(c => c.id === workerId)
    if (!child) return new Error(`检查点已失效：队员交付 ${workerId} 已不在当前档案中（已清理或已换链）`)
    return new Error(`检查点已失效：队员交付 ${workerId} 的交付版本或执行身份已变化，请刷新检查点目录`)
  }
  const source = sessionViews(archive).find(s => s.task.id === sourceTaskId)
  if (!source) return new Error(`检查点已失效：来源会话 ${sourceTaskId} 已不在当前档案中`)
  const lastSeq = source.index?.lastSeq ?? 0
  if (seq > lastSeq) return new Error(`检查点已失效：边界事件已截断（检查点保留到 seq ${seq}，当前会话仅到 ${lastSeq}）`)
  return new Error(`检查点已失效：${sourceTaskId} 的边界内容已变化（追加、替换或换代），请刷新检查点目录`)
}

/** Stable, restart-rebuildable checkpoint list. Indexes from the archive are the
 * primary source; the only event reads are one boundary event per session-end
 * checkpoint. Uncertain boundaries land in gaps instead of a widened scope. */
export function checkpointCatalog(archive: RelayArchive, read: Reader): { points: Checkpoint[]; gaps: string[] } {
  const built = buildPoints(archive, read)
  return { points: built.points.map(p => p.checkpoint), gaps: built.gaps }
}

/** Resolve one catalog entry into its evidence scope. Not found, cross-chain and
 * invalidated checkpoints all throw with the reason spelled out. */
export function resolveCheckpoint(archive: RelayArchive, read: Reader, checkpointId: string): CheckpointScope {
  const built = buildPoints(archive, read)
  const point = built.points.find(p => p.checkpoint.id === checkpointId)
  if (!point) throw diagnose(archive, checkpointId)
  return buildScope(archive, read, point, built.gaps)
}

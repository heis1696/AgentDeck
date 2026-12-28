import fs from 'node:fs'
import type { Task, TaskEvent } from '../shared/types'
import type { RelayProgress } from '../shared/relay-progress'
import { atomicWriteText } from './persistence'
import { normalizeRelayLive } from './relay-records'
import { relayResourcesForArchive } from './relay-watch'
import { indexRelayEvents, isRelayEventIndex, type RelayEventIndex, type RelayFact } from './relay-event-index'
import { isUnresolvedTransferredDelivery } from './delivery-handoff'
import { hasPendingRelayInput } from './relay-safety'
import { isExplicitStopLikeIntent } from './relay-plan'

type Reader = (id: string, after: number, limit: number) => TaskEvent[]
export type RelayChain = { chain: Task[]; gap?: string }
export function relayChain(task: Task, tasks: ReadonlyMap<string, Task>): RelayChain {
  const seen = new Set<string>()
  const chain: Task[] = []
  let head: Task | undefined = task
  let gap: string | undefined
  while (head) {
    if (seen.has(head.id) || head.issueId !== task.issueId || head.parentTaskId || head.goalId || head.suppressIssue) {
      gap = '前序身份冲突，未引用不相关的历史'
      break
    }
    seen.add(head.id)
    chain.push(head)
    if (!head.continuesFrom || head.forkedFromTaskId) break
    head = tasks.get(head.continuesFrom)
    if (!head) gap = '缺少前序任务，原需求与阶段序号待核实'
  }
  return { chain: chain.reverse(), gap }
}

export function relayEligible(t: Task): boolean {
  return !!t.issueId && !t.goalId && !t.suppressIssue && !t.parentTaskId && !t.meetingId && !t.officeAgentId
    && !t.council && !t.consult && !t.investigation && !t.automationId
}

export function relayControl(text: string): Task['relayControl'] {
  // The conservative plan-registration filter is too broad to stop a real
  // execution. Require an imperative clause for a durable user control.
  for (const part of text.trim().split(/[，。！!；,;\n]/)) {
    const intent = part.trim().replace(/^(?:请你|请|现在|先|暂时|立即|马上|帮我|\s)+/, '')
    if (/^(?:停止|终止|结束|中止|取消)(?:持续)?(?:施工|任务|接力|执行|推进)?$/.test(intent)) return 'stop'
    if (/^(?:暂停|停下|停|搁置)(?:一下|来|持续施工|施工|任务|接力|执行|推进)?$/.test(intent)
      || /^(?:只讨论|先别做|别做)$/.test(intent)
      || (/^(?:仅|只|不要|不用|别|暂不|先别)/.test(intent) && isExplicitStopLikeIntent(intent))) return 'pause'
  }
  if (/(?:不要|不用|无需|别|禁止|关闭|取消)(?:再)?持续施工/.test(text)) return 'stop'
  // Headings and questions about the feature are not opt-ins.
  if (/^(?:请|现在|可以|帮我|接下来|我要|我要求|请你|\s)*(?:打开|开启|启用|开始|切换到|进入|恢复)持续施工(?:模式)?(?:[，。！!：:\s]|$)/.test(text)
    || /^(?:请|请你)持续施工(?:[，。！!：:\s]|$)/.test(text) || /^持续施工[。！!]*$/.test(text.trim())) return 'enable'
  if (/^(?:请|现在|可以|\s)*(?:恢复|继续|开始)(?:执行|实施|施工|推进|动手|开发)(?:[，。！!：:\s]|$)/.test(text)) return 'resume'
  return undefined
}

export function normalizeRelayFields(out: Record<string, unknown>) {
  normalizeRelayLive(out)
  if (out.relayRechecked !== true) delete out.relayRechecked
  if (out.relayMode !== 'phase' && out.relayMode !== 'context') delete out.relayMode
  if (!['pause', 'stop', 'resume', 'enable'].includes(String(out.relayControl))) delete out.relayControl
  const intent = out.relayIntent as Task['relayIntent']
  if (!intent || typeof intent.brief !== 'string' || typeof intent.runId !== 'string' || !Number.isFinite(intent.at)
    || (intent.mode !== undefined && intent.mode !== 'phase' && intent.mode !== 'context')
    || !['auto', 'parked'].includes(intent.start)) delete out.relayIntent
  if (out.relayPlans !== undefined) {
    const valid = Array.isArray(out.relayPlans) ? out.relayPlans.filter(p => p && typeof p === 'object'
      && Number.isFinite(p.at) && (p.version === undefined || (Number.isSafeInteger(p.version) && p.version > 0)) && typeof p.runId === 'string' && p.runId.trim()
      && typeof p.plan === 'string' && p.plan.trim() && typeof p.reason === 'string' && p.reason.trim()
      && (p.nextStep === undefined || typeof p.nextStep === 'string')) : []
    if (valid.length) out.relayPlans = valid
    else delete out.relayPlans
  }
  const p = out.relayProgress as RelayProgress | undefined
  if (!p || typeof p.rootTaskId !== 'string' || typeof p.stageTaskId !== 'string' || typeof p.reason !== 'string'
    || !['leader', 'user', 'handoff'].includes(p.source) || !Number.isFinite(p.startedAt)
    || !['active', 'finished', 'paused', 'blocked', 'stopped'].includes(p.state)
    || ![p.stage, p.planVersion, p.requirementVersion].every(v => Number.isSafeInteger(v) && v >= 1)
    || (p.sessionIndex !== undefined && (!Number.isSafeInteger(p.sessionIndex) || p.sessionIndex < 1))
    || (p.handoffCount !== undefined && (!Number.isSafeInteger(p.handoffCount) || p.handoffCount < 0))
    || (p.latestEvidence !== undefined && typeof p.latestEvidence !== 'string')
    || (p.nextStep !== undefined && typeof p.nextStep !== 'string')) delete out.relayProgress
}

interface StageSnapshot {
  taskId: string
  stage: number
  stageTaskId: string
  sessionIndex: number
  planVersion: number
  requirementVersion: number
  runId?: string
  status: Task['status']
  conclusion?: Task['relayConclusion']
}
interface RelaySnapshot {
  schema: 1
  issueId: string
  rootTaskId: string
  indexes: RelayEventIndex[]
  stages: StageSnapshot[]
  progress: RelayProgress
  pending: string[]
  revisions: Array<{ taskId: string; seq: number; stage: number; affectedStages: number[]; withdrawn: boolean }>
  verification: Array<{ taskId: string; seq: number; stage: number; requirementVersion: number; review: 'current' | 'recheck' | 'scope_unknown' }>
  assets: Array<Pick<Task, 'id' | 'parentTaskId' | 'dispatchId' | 'runId' | 'status' | 'deliveryHandoff' | 'deliveryReview'> & { branch?: string; mergedAt?: number }>
}
export interface RelayArchive {
  changed: boolean
  snapshot: RelaySnapshot
  snapshotBytes?: number
  progress: RelayProgress
  brief: string
  revisions: Array<RelaySnapshot['revisions'][number] & { text: string }>
  evidence: string[]
  decisions: string[]
  unresolved: string[]
  gaps: string[]
  children: Task[]
  chain: Task[]
}

const serializedSnapshots = new WeakMap<RelaySnapshot, string>()

function serializeSnapshot(archive: RelayArchive): { json: string; bytes: number } {
  const cached = serializedSnapshots.get(archive.snapshot)
  if (cached !== undefined) {
    const bytes = archive.snapshotBytes ?? Buffer.byteLength(cached, 'utf8')
    archive.snapshotBytes = bytes
    return { json: cached, bytes }
  }
  const json = JSON.stringify(archive.snapshot)
  const bytes = Buffer.byteLength(json, 'utf8')
  serializedSnapshots.set(archive.snapshot, json)
  archive.snapshotBytes = bytes
  return { json, bytes }
}

function readSnapshot(file: string, issueId: string, rootTaskId: string): { previous: Map<string, RelayEventIndex>; bytes?: number } {
  try {
    const rawText = fs.readFileSync(file, 'utf8')
    const raw = JSON.parse(rawText) as RelaySnapshot
    if (raw?.schema === 1 && raw.issueId === issueId && raw.rootTaskId === rootTaskId
      && Array.isArray(raw.indexes) && raw.indexes.every(isRelayEventIndex)) {
      return { previous: new Map(raw.indexes.map(i => [i.taskId, i])), bytes: Buffer.byteLength(rawText, 'utf8') }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[relay] 重建索引', err)
  }
  return { previous: new Map() }
}

export function trackableChain(t: Task, tasks: ReadonlyMap<string, Task>) {
  if (!relayEligible(t) || !(t.relayIntent || t.continuousRelay || t.relayProgress || t.relayPlans?.length || t.continuesFrom)) return
  const route = relayChain(t, tasks)
  if (route.chain.some(x => x.relayIntent || x.continuousRelay || x.relayPlans?.length || x.relayProgress
    || (x.continuesFrom && !x.transfer && x.trigger === 'handoff'))) return route
}

/** Both admission and final transaction validation read the same incremental index.
 * Only a live read may publish a rebuilt snapshot, never a transaction in flight. */
export function readRelayArchive(task: Task | undefined, tasks: ReadonlyMap<string, Task>, read: Reader,
  fileFor: (id: string) => string, publish = false) {
  if (!task) return
  const route = trackableChain(task, tasks)
  if (!route) return
  const file = fileFor(route.chain[0].id)
  const archive = buildRelayArchive(route, tasks, read, file)
  if (publish && archive.changed) {
    for (const t of tasks.values()) {
      if (t.continuesFrom === task.id && t.issueId === task.issueId && t.status !== 'cancelled') return archive
    }
    persistRelayArchive(file, archive)
  }
  return archive
}

/** Durable facts live in tasks.json and JSONL. One replaceable index per Issue
 * lineage uses the root's private task directory and its deletion lifecycle. */
export function buildRelayArchive(route: RelayChain, tasks: ReadonlyMap<string, Task>, read: Reader, file?: string): RelayArchive {
  const { chain } = route
  const root = chain[0], current = chain[chain.length - 1]
  const issueId = current.issueId!
  const snap = file ? readSnapshot(file, issueId, root.id) : { previous: new Map<string, RelayEventIndex>() }
  const previous = snap.previous
  const ids = new Set(chain.map(t => t.id))
  const descendants = new Map<string, Task[]>()
  for (const c of tasks.values()) {
    if (!c.parentTaskId || c.officeAgentId || c.meetingId || c.consult || c.council) continue
    const siblings = descendants.get(c.parentTaskId) ?? []
    siblings.push(c)
    descendants.set(c.parentTaskId, siblings)
  }
  const children: Task[] = []
  for (const id of ids) {
    for (const child of descendants.get(id) ?? []) {
      if (ids.has(child.id)) continue
      children.push(child)
      ids.add(child.id)
    }
  }
  const indexes = [...chain, ...children].map(t => indexRelayEvents(t, read, previous.get(t.id)))
  const revisions: RelayArchive['revisions'] = []
  const stages: StageSnapshot[] = []
  const gaps = route.gap ? [route.gap] : []
  const unresolved: string[] = [], evidence: string[] = [], decisions: string[] = []
  let stage = 1, entry = root, planVersion = 0, handoffCount = 0
  const verification: RelaySnapshot['verification'] = []
  const revision = (taskId: string, seq: number, text: string) => {
    const affectedStages = [...new Set(Array.from(text.matchAll(/(?:第\s*(\d+)\s*阶段|阶段\s*(\d+)|phase\s+(\d+))/gi),
      m => Number(m[1] || m[2] || m[3])).filter(Number.isSafeInteger))]
    revisions.push({ taskId, stage, seq, text, affectedStages, withdrawn: /撤销|取消|废弃|不再需要/.test(text) })
    for (const v of verification) {
      if (affectedStages.includes(v.stage)) v.review = 'recheck'
      else if (!affectedStages.length && v.review === 'current') v.review = 'scope_unknown'
    }
  }
  let unverified: string | undefined
  let nextStep: string | undefined
  for (const [i, task] of chain.entries()) {
    const index = indexes[i]
    if (i && !task.transfer) {
      handoffCount++
      if (task.relayMode !== 'context') {
        stage++
        entry = task
        nextStep = undefined
      }
    }
    if (task.transfer?.userInstruction) revision(task.id, 0, task.transfer.userInstruction)
    if (task.relayPlans?.length) {
      planVersion += task.relayPlans.at(-1)?.version ?? task.relayPlans.length
      nextStep = task.relayPlans.at(-1)?.nextStep
    } else if (task === entry) planVersion++
    const line = (fact: RelayFact) => '第' + stage + '阶段 ' + task.id + '#' + fact.seq + ' ' + fact.text.slice(0, 320)
    for (const f of index.facts) {
      if (f.kind === 'revision') revision(task.id, f.seq, f.text)
      if (f.kind === 'uncertain') decisions.push('来源待核实 ' + line(f))
      if (f.kind === 'decision') decisions.push((f.source === 'user' ? '用户答复 ' : '历史线索 ') + line(f))
      if ((f.kind === 'review' && f.verdict === 'pass') || (f.kind === 'tool' && f.verifiesEdit && f.outcome === 'passed')) {
        verification.push({ taskId: task.id, seq: f.seq, stage, requirementVersion: revisions.length + 1, review: 'current' })
      }
      if (f.kind === 'review') evidence.push('领队审核 ' + line(f))
      if (f.kind === 'tool' && f.verifiesEdit && f.outcome === 'passed') evidence.push('工具成功 ' + line(f))
    }
    if (index.lastEditSeq) {
      const edit = index.facts.find(f => f.seq === index.lastEditSeq)
      unverified = index.postEditVerification === 'passed' ? undefined
        : '先核验未验证改动 ' + task.id + '#' + index.lastEditSeq + ' ' + (edit?.file || edit?.text || index.files.at(-1) || '')
    }
    if (task.relayIntent && task !== current && chain[i + 1]?.transfer) {
      decisions.push('中断前拟交接但未执行，先核实 ' + task.id + ' ' + task.relayIntent.brief)
    }
    if (task.relayConclusion) decisions.push('领队申报 ' + task.id + ' ' + task.relayConclusion.summary)
    if (task.pendingQuestion?.status === 'answered') decisions.push('用户答复 ' + task.id + ' ' + JSON.stringify(task.pendingQuestion.answers ?? []))
    if (task.status === 'failed') decisions.push('执行中断 ' + task.id + ' ' + (task.failure?.title || task.error || '原因待核实'))
    stages.push({ taskId: task.id, sessionIndex: i + 1, stage, stageTaskId: entry.id, planVersion, requirementVersion: revisions.length + 1,
      runId: task.runId, status: task.status, conclusion: task.relayConclusion })
  }
  for (const idx of indexes) if (idx.gap) gaps.push(idx.taskId + ' ' + idx.gap)
  if (unverified) unresolved.push(unverified)
  const recheck = [...new Set(verification.filter(v => v.review === 'recheck').map(v => v.stage))]
  if (recheck.length) unresolved.push('需求已修订，复核受影响的阶段及其依赖 ' + recheck.join('、'))
  if (verification.some(v => v.review === 'scope_unknown')) unresolved.push('核对修订影响范围，保留未受影响的验收证据')
  if (current.relayIntent) unresolved.push((current.relayIntent.mode === 'context' ? '已登记同阶段续做' : '已登记下一阶段')
    + '，尚未建单，须核对交接条件 ' + current.relayIntent.brief.slice(0, 220))
  if (hasPendingRelayInput(current)) unresolved.push('待答问题或待发消息须按用户原意处理')
  if (current.relayGuard) unresolved.push(current.relayGuard.reason)
  for (const t of [...chain, ...children]) {
    for (const a of t.relayActions ?? []) {
      if (a.state === 'inflight' || a.state === 'unknown') unresolved.push('外部操作待核实，禁止重放 ' + a.kind + ' ' + a.id)
      if (a.state === 'confirmed') decisions.push('已核实成功，不重复执行 ' + a.kind + ' ' + a.id)
    }
  }
  if (current.deliveryIntegrationNeedsReview) unresolved.push('待核对集成分支及目标基线')
  for (const c of children) {
    if (isUnresolvedTransferredDelivery(c) || (!c.deliveryHandoff && !c.deliveryReview && !c.worktree?.mergedAt
      && !c.worktree?.mergedIntoBranch && !c.investigation && c.status !== 'cancelled')) {
      unresolved.push(c.id + ' ' + (c.deliveryHandoff?.state ?? (c.status === 'done' ? '待核对交付' : c.status)) + ' ' + (c.worktree?.branch || c.title))
    }
  }
  const start = chain.find(t => t.relayIntent || t.relayProgress || t.continuousRelay || t.relayPlans?.length || (t.continuesFrom && !t.transfer)) ?? current
  const prior = start.relayProgress
  const plan = start.relayPlans?.[0]
  const source = prior?.source ?? (plan ? 'leader' : start.continuousRelay ? 'user' : 'handoff')
  const conclusion = current.relayConclusion?.status
  const startedAt = prior?.startedAt ?? start.relayIntent?.at ?? plan?.at
    ?? (start.relayControl === 'enable' ? indexes[chain.indexOf(start)]?.facts.find(f => f.kind === 'revision' && relayControl(f.text) === 'enable')?.ts : undefined)
    ?? start.createdAt
  const state = current.relayControl === 'stop' ? 'stopped' : current.relayControl === 'pause' || current.parked ? 'paused'
    : current.relayControl === 'resume' && current.status === 'cancelled' ? 'active'
    : conclusion === 'all_done' ? 'finished' : conclusion === 'paused' ? 'paused'
      : conclusion === 'blocked' || current.status === 'failed' ? 'blocked' : current.status === 'cancelled' ? 'stopped' : 'active'
  const progress: RelayProgress = { rootTaskId: root.id, stageTaskId: entry.id, stage, sessionIndex: chain.length, handoffCount, requirementVersion: revisions.length + 1,
    source, startedAt,
    reason: prior?.reason ?? plan?.reason ?? (source === 'user' ? '用户开启持续施工' : '首次阶段接力'),
    planVersion, state, latestEvidence: evidence.at(-1), nextStep: unresolved[0] || current.relayConclusion?.remainingPhases?.[0] || nextStep
      || (state === 'finished' ? undefined : (current.relayMode === 'context' ? current : entry).prompt.slice(0, 180)) }
  const snapshot: RelaySnapshot = { schema: 1, issueId, rootTaskId: root.id, indexes, stages, progress, pending: unresolved, verification,
    revisions: revisions.map(({ text: _text, ...ref }) => ref),
    assets: children.map(c => ({ id: c.id, parentTaskId: c.parentTaskId, dispatchId: c.dispatchId, runId: c.runId, status: c.status,
      deliveryHandoff: c.deliveryHandoff, deliveryReview: c.deliveryReview, branch: c.worktree?.branch, mergedAt: c.worktree?.mergedAt })) }
  const changed = indexes.some(index => previous.get(index.taskId) !== index)
  return { changed, snapshot, ...(!changed && snap.bytes !== undefined ? { snapshotBytes: snap.bytes } : {}), progress, revisions, brief: entry.prompt, evidence, decisions, gaps, unresolved, children, chain }
}

// Called under the TaskStore lock, before publishing the index. Only mutate
// the transaction's private copies. Late writes never replace a newer head.
export function archiveChanges(tasks: Map<string, Task>, touched: Set<string>, mutable: (id: string) => Task | undefined, fileFor: (id: string) => string, read: Reader) {
  const snapshots = new Map<string, RelayArchive>()
  for (const id of touched) {
    const child = tasks.get(id)
    const ownerId = child?.deliveryHandoff?.ownerTaskId ?? child?.parentTaskId
    let owner = ownerId && tasks.get(ownerId)
    const visited = new Set<string>()
    while (owner && owner.parentTaskId && !visited.has(owner.id)) {
      visited.add(owner.id)
      owner = tasks.get(owner.parentTaskId)
    }
    if (owner && !touched.has(owner.id) && owner.relayProgress && mutable(owner.id)) touched.add(owner.id)
  }
  candidate: for (const id of touched) {
    const t = tasks.get(id)
    if (!t) continue
    if (t.relayActions && t.status !== 'running') {
      t.relayActions = t.relayActions.map(a => a.state === 'inflight' ? { ...a, state: 'unknown' } : a)
    }
    if (!relayEligible(t)) continue
    const parent = t.continuesFrom ? tasks.get(t.continuesFrom) : undefined
    if (parent?.relayRechecked && parent.issueId === t.issueId && (t.transfer || t.relayMode === 'context')) t.relayRechecked = true
    const control = t.checkpointOrigin ? undefined : t.transfer ? relayControl(t.transfer.userInstruction || '') : !t.continuesFrom ? relayControl(t.prompt) : undefined
    const policy = control ?? (parent?.issueId === t.issueId ? parent?.relayControl : undefined)
    if (policy) t.relayControl ??= policy
    if (t.transfer && t.status === 'queued' && !t.manualStartConfirmedAt && (t.relayControl === 'pause' || t.relayControl === 'stop')) t.parked = true
    if (t.relayControl === 'enable') t.continuousRelay = true
    const route = trackableChain(t, tasks)
    if (!route) continue
    for (const other of tasks.values()) {
      if (other.continuesFrom === id && other.issueId === t.issueId && (other.status !== 'cancelled' || other.relayControl === 'stop' || other.relayControl === 'pause')) continue candidate
    }
    const file = fileFor(route.chain[0].id)
    const archive = buildRelayArchive(route, tasks, read, file)
    t.relayProgress = archive.progress
    serializeSnapshot(archive)
    t.relayResources = relayResourcesForArchive(archive)
    snapshots.set(file, archive)
  }
  return snapshots
}

export function persistRelayArchive(file: string, archive: RelayArchive) {
  try {
    const { json } = serializeSnapshot(archive)
    atomicWriteText(file, json)
  }
  catch (error) { console.warn('[relay] 快照写入失败，按任务及原始日志恢复', error) }
}

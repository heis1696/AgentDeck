import type { RelayArtifact, RelayArtifactDetail, RelayArtifactKind, RelayArtifactRef, RelayReviewStage } from '../shared/relay-review'
import { extractProtocolAction, isTaskEventLiveOnly, type Task, type TaskEvent } from '../shared/types'
import type { RelayArchive } from './relay-archive'
import type { RelayFact } from './relay-event-index'
import { deliveryVersion } from './delivery-handoff'
import { eventDigest, fields, recordDigest, screenshotPaths } from './relay-artifacts/records'

const LIST_LIMIT = 500
const DETAIL_LIMIT = 64 * 1024
type Session = RelayArchive['snapshot']['stages'][number]
type ArtifactReview = RelayArtifact['review']
type Scope = Pick<RelayArtifact, 'planVersion' | 'requirementVersion' | 'runId'>
type RecordType = 'event' | 'command' | 'output' | 'image'
type Source = ({ text: string; gap?: string } | { seq: number; digest?: string; type: RecordType }) & { imagePath?: string }
type Item = { artifact: RelayArtifact; source: Source }

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text
  const code = text.charCodeAt(limit - 1)
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit)
}

function summary(text: string, limit = 320): string {
  const head = clip(text, limit * 2).replace(/\s+/g, ' ').trim()
  return head.length > limit ? clip(head, limit - 1) + '…' : head
}

function present(text: unknown): string | undefined {
  return typeof text === 'string' && text.trim() ? text : undefined
}

function sessions(archive: RelayArchive): Map<string, Session> {
  const top = new Set(archive.chain.map(task => task.id))
  return new Map(archive.snapshot.stages.filter(s => top.has(s.taskId) && top.has(s.stageTaskId)).map(s => [s.taskId, s]))
}

export function reviewStages(archive: RelayArchive): RelayReviewStage[] {
  const stages = new Map<string, RelayReviewStage>()
  const route = sessions(archive)
  for (const task of archive.chain) {
    const s = route.get(task.id)
    if (!s) continue
    const stage = stages.get(s.stageTaskId)
    if (stage) stage.sessions.push(s.sessionIndex)
    else if (task.id === s.stageTaskId) {
      stages.set(task.id, { stageTaskId: task.id, stage: s.stage, title: summary(task.title, 160), sessions: [s.sessionIndex] })
    }
  }
  return [...stages.values()]
}

function project(archive: RelayArchive, stageTaskId: string) {
  const route = sessions(archive)
  const entry = route.get(stageTaskId)
  const items = new Map<string, Item>()
  const gaps = new Set<string>()
  if (!entry || entry.stageTaskId !== stageTaskId) return { items: [], gaps: ['阶段不属于当前接力档案'] }

  const top = new Map(archive.chain.map(task => [task.id, task]))
  const indexes = new Map(archive.snapshot.indexes.map(index => [index.taskId, index]))
  const childById = new Map(archive.children.filter(task => !top.has(task.id)
    && !task.officeAgentId && !task.meetingId && !task.consult && !task.council && !task.goalId).map(task => [task.id, task]))
  const owners = new Map(route)
  const childrenByParent = new Map<string, Task[]>()
  for (const child of childById.values()) {
    if (!child.parentTaskId) continue
    const siblings = childrenByParent.get(child.parentTaskId) ?? []
    siblings.push(child)
    childrenByParent.set(child.parentTaskId, siblings)
  }
  for (const [id, owner] of owners) {
    for (const child of childrenByParent.get(id) ?? []) {
      if (owners.has(child.id)) continue
      owners.set(child.id, owner)
    }
  }
  const taskFor = (id: string) => top.get(id) ?? childById.get(id)
  const dispatchTimes = new Map<string, number>()
  for (const [id, owner] of owners) {
    if (id === owner.taskId) continue
    const child = childById.get(id)!
    const parent = taskFor(child.parentTaskId!)!
    const dispatch = parent.dispatchLedger?.records.find(r => r.dispatchId === child.dispatchId && r.childTaskId === id)
    dispatchTimes.set(id, dispatchTimes.get(parent.id) ?? dispatch?.acceptedAt ?? child.createdAt)
  }
  const revisions = new Map<string, Array<{ seq: number; at?: number; version: number }>>()
  const revisionByVersion = archive.revisions.map((revision, i) => {
    const version = i + 2
    const stamps = revisions.get(revision.taskId) ?? []
    stamps.push({ seq: revision.seq, version })
    revisions.set(revision.taskId, stamps)
    return { ...revision, version }
  })
  const verification = new Map(archive.snapshot.verification.map(v => [JSON.stringify([v.taskId, v.seq]), v]))
  const priorRequirement = new Map<string, number>()
  let previousRequirement = 1
  for (const [taskId, session] of route) {
    priorRequirement.set(taskId, previousRequirement)
    previousRequirement = session.requirementVersion
    const stamps = revisions.get(taskId)
    if (!stamps) continue
    const atBySeq = new Map(indexes.get(taskId)?.facts.filter(f => f.kind === 'revision').map(f => [f.seq, f.ts]))
    for (const stamp of stamps) stamp.at = stamp.seq === 0 ? top.get(taskId)?.transfer?.transferredAt : atBySeq.get(stamp.seq)
  }

  function planOffset(session: Session, task: Task) {
    const plans = task.relayPlans ?? []
    return session.planVersion - (plans.at(-1)?.version ?? plans.length)
  }

  function scope(session: Session, at: number | undefined, runId: string | undefined, seq?: number): Scope {
    const leader = top.get(session.taskId)!
    const plans = leader.relayPlans ?? []
    let planVersion = session.planVersion
    let requirementVersion = session.requirementVersion
    if (at !== undefined || seq !== undefined) {
      if (plans.length && at !== undefined) {
        let localVersion = 0
        for (const [i, plan] of plans.entries()) if (plan.at <= at) localVersion = plan.version ?? i + 1
        planVersion = planOffset(session, leader) + localVersion
      }
      requirementVersion = priorRequirement.get(session.taskId) ?? 1
      for (const stamp of revisions.get(session.taskId) ?? []) {
        if (seq !== undefined ? stamp.seq <= seq : stamp.at !== undefined && at !== undefined && stamp.at <= at) {
          requirementVersion = Math.max(requirementVersion, stamp.version)
        }
      }
    }
    return { planVersion, requirementVersion, ...(runId ? { runId } : {}) }
  }

  let lastAffectedRevision = 0, lastUnknownRevision = 0
  for (const revision of revisionByVersion) {
    if (revision.affectedStages.includes(entry.stage)) lastAffectedRevision = revision.version
    if (!revision.affectedStages.length) lastUnknownRevision = revision.version
  }
  const reviewAfter = (requirementVersion: number): ArtifactReview =>
    lastAffectedRevision > requirementVersion ? 'recheck' : lastUnknownRevision > requirementVersion ? 'scope_unknown' : 'current'

  function add(task: Task, session: Session, kind: RelayArtifactKind, key: unknown, title: string, preview: string,
    provenance: string, identity: Scope, source: Source, extra?: unknown, review?: ArtifactReview, outcome?: RelayArtifact['outcome']) {
    const artifactId = recordDigest([stageTaskId, task.id, kind, key])
    const { runId, planVersion, requirementVersion } = identity
    const { imagePath } = source
    const seq = 'seq' in source ? source.seq : undefined
    const version = recordDigest([artifactId, session.sessionIndex, runId, planVersion, requirementVersion, source, extra])
    items.set(version, {
      artifact: { artifactId, version, kind, title: summary(title, 160), summary: summary(preview),
        sourceTaskId: task.id, sessionIndex: session.sessionIndex, ...identity, provenance,
        ...(seq !== undefined ? { seq } : {}), ...(imagePath ? { imagePath } : {}), ...(review ? { review } : {}), ...(outcome ? { outcome } : {}) },
      source
    })
  }

  function addTaskRecords(task: Task, session: Session) {
    const child = !!task.parentTaskId
    const dispatchAt = dispatchTimes.get(task.id)
    const delivered = scope(session, dispatchAt ?? task.endedAt ?? task.startedAt ?? task.createdAt, task.runId)
    const addText = (kind: RelayArtifactKind, key: unknown, title: string, raw: string, at: number | undefined,
      runId: string | undefined, provenance: string, extra?: unknown, gap?: string) =>
      add(task, session, kind, key, title, raw, provenance, scope(session, at, runId), { text: raw, gap }, extra)
    const plans = task.relayPlans ?? []
    if (!child) {
      if ((plans[0]?.version ?? 1) > 1) gaps.add(task.id + '：较早的计划版本已裁剪')
      for (const [i, plan] of plans.entries()) {
        const version = planOffset(session, task) + (plan.version ?? i + 1)
        add(task, session, 'plan', ['plan', plan.version ?? plan.at], '施工计划 v' + version, plan.plan, '任务登记的计划',
          { ...scope(session, plan.at, plan.runId), planVersion: version }, { text: plan.plan }, plan)
      }
      if (task.id === stageTaskId) {
        const brief = task.continuesFrom ? present(task.handoff) ?? present(task.prompt) : present(task.prompt)
        if (brief) addText('plan', 'brief', task.continuesFrom ? '阶段交接任务' : '原始需求', brief,
          task.createdAt, undefined, '任务记录中的阶段入口')
      }
      if (task.continuesFrom && present(task.handoff) && task.id !== stageTaskId && !task.transfer) {
        addText('decision', 'context', '同阶段换会话', task.handoff!, task.createdAt, undefined, '任务交接记录', task.continuesFrom)
      }
      if (task.transfer && route.has(task.transfer.fromTaskId)) {
        addText('decision', 'transfer', '执行转接', JSON.stringify(task.transfer, null, 2),
          task.transfer.transferredAt, undefined, '任务转接记录')
        if (present(task.transfer.userInstruction)) {
          addText('plan', 'transfer-input', '转接时的需求修订', task.transfer.userInstruction!,
            task.transfer.transferredAt, undefined, '用户转接补充指令')
        }
      }
      const question = task.pendingQuestion
      if (question?.status === 'answered' && question.answers?.length) {
        const answers = question.questions.map((item, index) => ({ question: item.question, answer: question.answers?.[index] }))
        addText('decision', ['answer', question.questionId], question.title || '用户答复',
          JSON.stringify(answers, null, 2), question.answeredAt, undefined, '用户答复记录')
      }
      if (task.relayConclusion) {
        const conclusion = task.relayConclusion
        addText('decision', 'conclusion', '收官申报 · ' + conclusion.status, conclusion.summary,
          conclusion.declaredAt, undefined, '领队收官记录', conclusion)
      }
    }
    for (const action of task.relayActions ?? []) {
      if (action.taskId !== task.id) continue
      addText('decision', ['action', action.id], '外部操作 · ' + action.kind,
        JSON.stringify(action, null, 2), dispatchAt ?? action.at, action.runId, '宿主回执记录 · ' + action.state)
    }
    if (child && !task.investigation && (task.status === 'done' || task.delegateDeliveredAt || task.deliveryHandoff)) {
      const { runId, dispatchId, status, delegateDeliveredAt, workVersion, parentTaskId } = task
      const record = { dispatchId, runId, parentTaskId, status, delegateDeliveredAt, workVersion,
        branch: task.worktree?.branch, mergedAt: task.worktree?.mergedAt, integration: task.integration }
      add(task, session, 'delivery', 'delivery', task.title, status + (record.branch ? ' · ' + record.branch : ''),
        '队员交付记录', delivered, { text: JSON.stringify(record, null, 2) }, deliveryVersion(task))
    }
    const result = present(task.result)
    if (result) {
      add(task, session, 'report', 'task-result', task.title, result,
        task.investigation ? '只读调查报告' : '任务保存的最终报告', delivered, { text: result }, task.workVersion)
      for (const imagePath of screenshotPaths(result)) {
        add(task, session, 'screenshot', ['task-result', imagePath], '报告中的图片线索', imagePath, '任务报告引用',
          delivered, { text: imagePath, imagePath }, [task.workVersion, recordDigest(result)])
      }
    }
    if (present(task.gitDiff)) {
      addText('diff', 'git-diff', 'Git 差异快照', task.gitDiff!, dispatchAt ?? task.gitSnapshot?.capturedAt,
        task.gitSnapshot?.runId, task.gitSnapshot ? 'Git 快照 · ' + task.gitSnapshot.scope : '历史任务保存的 Git 差异',
        [task.gitSnapshot, task.workVersion], task.gitSnapshot?.truncated ? '保存的 Git 快照已裁剪' : undefined)
    } else if (task.gitSnapshot?.state === 'unavailable' || task.gitSnapshot?.state === 'error') {
      gaps.add(task.id + '：Git 差异快照不可用')
    }
  }

  function addDeliveryReview(task: Task, original: Session) {
    const handoff = task.deliveryHandoff
    const ownerId = handoff?.ownerTaskId ?? task.parentTaskId!
    const owner = owners.get(ownerId)
    const reviewer = taskFor(ownerId)
    if (!owner || !reviewer || (handoff && !owners.has(handoff.fromTaskId))) {
      if (original.stageTaskId === stageTaskId) gaps.add(task.id + '：交付移交归属缺失')
      return
    }
    const currentDelivery = !handoff || (handoff.childRunId === task.runId && handoff.childVersion === deliveryVersion(task))
    if (handoff && owner.stageTaskId === stageTaskId) {
      const identity = scope(owner, handoff.transferredAt, handoff.ownerRunId)
      add(task, owner, 'delivery', 'handoff', '交付处置移交', handoff.state, '移交记录 · ' + reviewer.id,
        identity, { text: JSON.stringify(handoff, null, 2) }, undefined, currentDelivery ? undefined : 'recheck')
    }
    const review = task.deliveryReview
    if (review) {
      const reviewOwnerId = handoff && review.at < handoff.transferredAt ? handoff.fromTaskId : ownerId
      const reviewOwner = owners.get(reviewOwnerId)!
      if (reviewOwner.stageTaskId !== stageTaskId) return
      const expectedRun = reviewOwnerId === ownerId ? handoff?.ownerRunId ?? reviewer.runId : taskFor(reviewOwnerId)?.runId
      const identity = scope(reviewOwner, review.at, review.reviewerRunId)
      const state = !currentDelivery || review.childRunId !== task.runId ? 'recheck'
        : expectedRun !== review.reviewerRunId ? 'scope_unknown' : reviewAfter(identity.requirementVersion)
      add(task, reviewOwner, 'review', 'delivery-review', '队员交付审核', review.verdict === 'pass' ? '通过' : '退回',
        '交付裁定记录 · ' + reviewOwnerId, identity, { text: JSON.stringify(review, null, 2) }, deliveryVersion(task), state)
    }
  }

  function addFact(task: Task, session: Session, f: RelayFact) {
    const id = JSON.stringify([task.id, f.seq])
    const confirmation = verification.get(id)
    const dispatchAt = dispatchTimes.get(task.id)
    const identity = scope(session, dispatchAt ?? f.ts, f.runId, task.id === session.taskId ? f.seq : undefined)
    const origin = f.source === 'model' ? '模型自述' : f.source === 'user' ? '用户输入'
      : f.source === 'leader' ? '领队协议' : f.source === 'tool' ? '工具事件'
        : f.source === 'host' ? '宿主事件' : '来源待核对'
    const source = { seq: f.seq, digest: f.digest, type: 'event' as const }
    const key = [f.kind, f.seq]
    if (f.kind === 'tool') {
      if (!f.verifiesEdit) return
      const seq = f.startedSeq ?? f.seq
      const digest = f.startedSeq === undefined ? f.digest : f.startedDigest
      const commandScope = f.startedSeq === undefined ? identity
        : scope(session, dispatchAt ?? f.startedAt, f.startedRunId, task.id === session.taskId ? seq : undefined)
      // The command and its result have independent addresses and versions.
      add(task, session, 'test', ['command', seq], '验证命令', f.text, origin, commandScope,
        { seq, digest, type: 'command' }, f.toolId)
      if (f.startedSeq === undefined && f.outcome === 'unknown' && /\[started\]$/.test(f.text)) return
      add(task, session, 'test', ['output', f.seq], '验证输出', f.text, origin, identity,
        { ...source, type: 'output' }, f.toolId, confirmation?.review ?? reviewAfter(identity.requirementVersion), f.outcome ?? 'unknown')
      return
    }
    if (f.kind === 'review') {
      // The protocol action carries a child id but no reviewed child run.
      const review = (confirmation?.review ?? reviewAfter(identity.requirementVersion)) === 'recheck' ? 'recheck' : 'scope_unknown'
      add(task, session, 'review', key, '审核事件', f.text, origin, identity, source, undefined, review)
      return
    }
    const kind = f.kind === 'revision' ? 'plan' : f.kind === 'edit' ? 'change' : 'decision'
    const title = f.kind === 'revision' ? (f.revocation ? '撤回或修订需求' : '需求修订')
      : f.kind === 'edit' ? '编辑记录' : f.kind === 'failure' ? '执行异常' : '决策线索'
    add(task, session, kind, key, title, f.text, origin, identity, source, f.digest ? undefined : f)
  }

  for (const [id, session] of owners) {
    const task = taskFor(id)!
    if (task.parentTaskId && !task.investigation && (task.deliveryReview || task.deliveryHandoff)) addDeliveryReview(task, session)
    if (session.stageTaskId !== stageTaskId) continue
    addTaskRecords(task, session)
    const index = indexes.get(id)
    if (!index) {
      if (task.eventCount) gaps.add(id + '：缺少事件索引')
      continue
    }
    if (index.gap) gaps.add(id + '：' + index.gap)
    if (index.artifactHistoryIncomplete || (index.count > 0 && !index.artifacts)) gaps.add(id + '：事件成果索引不完整，部分历史可能已裁剪或未登记')
    for (const f of index.facts) addFact(task, session, f)
    for (const record of index.artifacts ?? []) {
      const identity = scope(session, dispatchTimes.get(id) ?? record.ts, record.runId, id === session.taskId ? record.seq : undefined)
      const source = { seq: record.seq, digest: record.digest }
      if (record.report) add(task, session, 'report', ['final', record.seq], task.title, record.report, '会话最终回复事件',
        identity, { ...source, type: 'event' })
      for (const imagePath of record.imagePaths ?? []) {
        add(task, session, 'screenshot', [record.seq, imagePath], '事件中的图片线索', imagePath, '事件记录引用',
          identity, { ...source, type: 'image', imagePath })
      }
    }
  }
  if (archive.gaps.length && !archive.snapshot.indexes.some(i => i.gap && archive.gaps[0].startsWith(i.taskId + ' '))) {
    gaps.add(archive.gaps[0])
  }
  if (items.size > LIST_LIMIT) gaps.add('阶段成果列表已裁剪，最多展示 ' + LIST_LIMIT + ' 条')
  const sorted = [...items.values()].sort((a, b) => b.artifact.sessionIndex - a.artifact.sessionIndex
    || (b.artifact.seq ?? 0) - (a.artifact.seq ?? 0))
  return { items: sorted.slice(0, LIST_LIMIT), gaps: [...gaps].slice(0, 64).map(gap => clip(gap, 512)) }
}

export function reviewArtifacts(archive: RelayArchive, stageTaskId: string): { items: RelayArtifact[]; gaps: string[] } {
  const result = project(archive, stageTaskId)
  return { items: result.items.map(item => item.artifact), gaps: result.gaps }
}

function detail(text: string, gap?: string): RelayArtifactDetail {
  const gaps = [gap, text.length > DETAIL_LIMIT ? '展示原文已裁剪' : undefined].filter(Boolean)
  return { text: clip(text, DETAIL_LIMIT), ...(gaps.length ? { gap: gaps.join('；') } : {}) }
}

function rawText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  return value == null ? undefined : JSON.stringify(value, null, 2)
}

function eventDetail(event: TaskEvent, source: Extract<Source, { seq: number }>): RelayArtifactDetail {
  const data = fields(event.data)
  if (source.type === 'command') {
    const args = data.args ?? data.input ?? data.command
    let input = fields(args)
    if (typeof args === 'string' && args.trimStart().startsWith('{')) {
      try { input = fields(JSON.parse(args)) } catch { /* retain the saved argument text */ }
    }
    const text = rawText(input.command ?? input.CommandLine ?? input.cmd ?? input.script ?? input.input ?? args)
    return text === undefined ? detail('', '未保存原始验证命令') : detail(text)
  }
  if (source.type === 'output') {
    const text = rawText(data.output ?? data.error)
    if (text !== undefined) return detail(text, data.truncated === true ? '工具输出在保存时已裁剪' : undefined)
    const preview = rawText(data.preview)
    return preview === undefined ? detail('', '未保存原始验证输出') : detail(preview, '事件仅保存工具输出预览')
  }
  if (source.type === 'image') return detail(source.imagePath!)
  if (event.kind === 'tool') return detail(rawText(data.edit ?? data.args ?? data.input ?? data.output ?? event.text) ?? '',
    data.edit === undefined ? '未保存编辑差异' : undefined)
  if (event.kind === 'status') {
    const action = extractProtocolAction(event)
    if (action) return detail(rawText(data.action) ?? '')
  }
  const text = event.text ?? rawText(event.data)
  return text === undefined ? detail('', '事件未保存正文') : detail(text)
}

export function reviewArtifactDetail(archive: RelayArchive, ref: RelayArtifactRef,
  read: (id: string, after: number, limit: number) => TaskEvent[]): RelayArtifactDetail {
  if (archive.chain.at(-1)?.id !== ref.taskId || !ref.taskId) return detail('', '成果引用不属于当前接力会话')
  const { items } = project(archive, ref.stageTaskId)
  const item = items.find(({ artifact }) => artifact.artifactId === ref.artifactId && artifact.version === ref.version)
  if (!item) return detail('', '成果或该版本已不可用，请重新定位')
  const { source, artifact } = item
  if ('text' in source) return detail(source.text, source.gap)
  if (!source.digest || !Number.isSafeInteger(source.seq) || source.seq < 1) return detail('', '历史索引缺少可核对的原文身份')
  try {
    const matching = read(artifact.sourceTaskId, source.seq - 1, 2).slice(0, 2).filter(e => e.seq === source.seq)
    if (!matching.length) return detail('', '原始事件缺失或已裁剪')
    const [event] = matching
    if (matching.length !== 1 || isTaskEventLiveOnly(event) || eventDigest(event) !== source.digest) {
      return detail('', '原始事件身份或内容已变化，请重新定位')
    }
    return eventDetail(event, source)
  } catch {
    return detail('', '原始事件读取失败')
  }
}

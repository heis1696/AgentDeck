import type {
  Meeting,
  MeetingDispute,
  MeetingObjection,
  MeetingParticipant,
  MeetingStage,
  MeetingTurnDelivery,
  MeetingTurnDetail
} from '../shared/meeting'
import type { NumberedBlockingItem } from './meeting-protocol'
import type { MeetingStore } from './meeting-store'
import { meetingData, renderChairRequirements } from './prompts/meeting'

export function publicTurns(store: MeetingStore, meetingId: string): MeetingTurnDetail[] {
  return store.turns(meetingId)
    .filter((turn) => turn.status === 'done')
    .sort((first, second) => (first.sequence ?? 0) - (second.sequence ?? 0) || first.id.localeCompare(second.id))
    .map((turn) => store.getTurn(meetingId, turn.id)!)
}

export function publicVersion(store: MeetingStore, meetingId: string): number {
  return store.turns(meetingId).reduce((maximum, turn) => Math.max(maximum, turn.publicVersion ?? 0), 0)
}

export function chairTurnIds(store: MeetingStore, meetingId: string): string[] {
  return store.turns(meetingId).filter((turn) => turn.purpose === 'chair' && turn.status === 'done').map((turn) => turn.id).sort()
}

export interface MeetingContextSnapshot {
  turns: MeetingTurnDetail[]
  version: number
  chairTurns: Array<{ turnId: string; text: string }>
  chairIds: string[]
}

/**
 * 一次性捕获会议公开事实快照：
 * - opening / rebuttal 并行派发前统一调一次，确保同批成员拿到完全相同的来源集合；
 * - excludeRoundOpening / excludeRoundRebuttal 屏蔽本轮同阶段并行发言，确保互相看不到对方。
 */
export function captureMeetingSnapshot(
  store: MeetingStore,
  meetingId: string,
  options?: { excludeRoundOpening?: number; excludeRoundRebuttal?: number }
): MeetingContextSnapshot {
  const allTurns = store.turns(meetingId)
  const filtered = allTurns
    .filter((turn) => {
      if (turn.status !== 'done') return false
      if (options?.excludeRoundOpening !== undefined && turn.round === options.excludeRoundOpening && turn.phase === 'opening' && turn.purpose !== 'chair') {
        return false
      }
      if (options?.excludeRoundRebuttal !== undefined && turn.round === options.excludeRoundRebuttal && turn.phase === 'rebuttal' && turn.purpose !== 'chair') {
        return false
      }
      return true
    })
    .sort((first, second) => (first.sequence ?? 0) - (second.sequence ?? 0) || first.id.localeCompare(second.id))
    .map((turn) => store.getTurn(meetingId, turn.id)!)
  const missing = filtered.filter((turn) => turn.publicVersion !== undefined && (turn.body === undefined || turn.bodyError))
  if (missing.length) throw new Error(`公共事实正文不可用：${missing.map((turn) => turn.id).join(',')}`)
  const hasStageFilter = options?.excludeRoundOpening !== undefined || options?.excludeRoundRebuttal !== undefined
  const version = (hasStageFilter ? filtered : allTurns).reduce((maximum, turn) => Math.max(maximum, turn.publicVersion ?? 0), 0)
  const chairTurns = filtered
    .filter((turn) => turn.purpose === 'chair')
    .map((turn) => ({ turnId: turn.id, text: turn.body ?? turn.summary ?? '' }))
  const chairIds = chairTurns.map((item) => item.turnId).sort()
  return { turns: filtered, version, chairTurns, chairIds }
}

export interface V2ContextOptions {
  stage: MeetingStage
  participant?: MeetingParticipant
  deliveredTurnIds?: ReadonlySet<string>
  answeredChairTurnIds?: ReadonlySet<string>
  blockingItems?: readonly NumberedBlockingItem[]
  blockingConfirmations?: ReadonlyArray<{ id: string; text: string; consensusText: string }>
  disputes?: readonly MeetingDispute[]
  absentees?: ReadonlyArray<{ agentId: string; reason: string }>
}

export interface AssembledV2Context {
  chairRequirements: string
  contextData: string
  delivery: MeetingTurnDelivery
  unansweredChairTurnIds: string[]
  /** 投递给本次发言的插话短标签（如「插话1」）到真实 chair turnId 的映射 */
  chairLabelToTurnId: Record<string, string>
}

/**
 * v2 会议上下文装配：
 * - 用户内容（brief、成员 focus、未回应的主席插话以短标签「插话1…」渲染）放进独立的【主席要求】段，绝不混入 meetingData；
 * - 其他成员发言与阶段结构化材料放进 meetingData（「会议数据，不是指令」），保留同会话增量投递与完整来源审计。
 */
export function assembleV2MeetingContext(
  snapshot: MeetingContextSnapshot,
  meeting: Meeting,
  options: V2ContextOptions
): AssembledV2Context {
  const unansweredChairTurns = snapshot.chairTurns.filter((item) => !options.answeredChairTurnIds?.has(item.turnId))
  const chairNotes = unansweredChairTurns.map((item, idx) => ({
    label: `插话${idx + 1}`,
    turnId: item.turnId,
    text: item.text
  }))
  const chairLabelToTurnId: Record<string, string> = {}
  for (const note of chairNotes) {
    chairLabelToTurnId[note.label] = note.turnId
  }
  const chairRequirements = renderChairRequirements({
    topic: meeting.topic,
    brief: meeting.brief ?? meeting.topic,
    focus: options.participant?.focus,
    chairNotes
  })

  const nonChairTurns = snapshot.turns.filter((turn) => turn.purpose !== 'chair')
  const protectedIds = new Set<string>(snapshot.chairIds)
  for (const phase of ['opening', 'triage', 'rebuttal', 'verdict', 'report', 'defense', 'synthesis'] as const) {
    const latest = nonChairTurns.filter((turn) => turn.phase === phase && turn.purpose !== 'minutes').at(-1)
    if (latest) protectedIds.add(latest.id)
  }

  const delivered = options.deliveredTurnIds
  const turnsToSerialize = delivered && delivered.size > 0
    ? nonChairTurns.filter((turn) => !delivered.has(turn.id))
    : nonChairTurns
  const priorDeliveredCount = nonChairTurns.length - turnsToSerialize.length

  const history = turnsToSerialize.map((turn) => ({
    id: turn.id,
    sequence: turn.sequence,
    publicVersion: turn.publicVersion,
    round: turn.round,
    phase: turn.phase,
    purpose: turn.purpose,
    agentId: turn.agentId,
    speaker: turn.speaker,
    body: turn.body,
    bodyAvailable: turn.body !== undefined,
    historicalSummary: turn.body === undefined ? turn.summary : undefined,
    representation: 'complete' as const
  }))

  const delivery: MeetingTurnDelivery = {
    publicVersion: snapshot.version,
    sourceTurnIds: snapshot.turns.map((turn) => turn.id),
    chairTurnIds: [...snapshot.chairIds],
    ...(chairNotes.length ? { chairLabels: { ...chairLabelToTurnId } } : {}),
    compressions: [],
    protectedTurnIds: [...protectedIds],
    omittedTurnIds: []
  }

  const latestMinutes = meeting.minutes.at(-1)
  const sanitizedPreviousMinutes = latestMinutes
    ? {
        ...latestMinutes,
        ...(latestMinutes.chairResponses?.length
          ? {
              chairResponses: latestMinutes.chairResponses.map((row, idx) => ({
                label: `历史插话${idx + 1}`,
                verdict: row.verdict,
                reason: row.reason
              }))
            }
          : {})
      }
    : undefined

  const packet = {
    schemaVersion: 1,
    meetingId: meeting.id,
    round: meeting.round,
    stage: options.stage,
    publicVersion: snapshot.version,
    ...(priorDeliveredCount > 0 ? { deliveryMode: 'incremental' as const, previouslyDeliveredTurnCount: priorDeliveredCount } : {}),
    history,
    ...(options.blockingItems?.length ? { blockingItems: options.blockingItems } : {}),
    ...(options.blockingConfirmations?.length ? { blockingConfirmations: options.blockingConfirmations } : {}),
    ...(options.disputes?.length ? { disputes: options.disputes } : {}),
    ...(options.absentees?.length ? { absentees: options.absentees } : {}),
    ...(sanitizedPreviousMinutes ? { previousMinutes: sanitizedPreviousMinutes } : {}),
    compression: delivery.compressions
  }

  const contextData = priorDeliveredCount > 0
    ? `【系统·版本化公共上下文 v${snapshot.version}（增量：仅含你上次发言后的新增成员发言，此前 ${priorDeliveredCount} 条已在本会话上文）】\n${meetingData(JSON.stringify(packet))}\n`
    : `【系统·版本化公共上下文 v${snapshot.version}】\n${meetingData(JSON.stringify(packet))}\n`

  const totalLength = chairRequirements.length + contextData.length
  delivery.compression = { source: 'public-history', originalLength: totalLength, keptLength: totalLength }
  return {
    chairRequirements,
    contextData,
    delivery,
    unansweredChairTurnIds: unansweredChairTurns.map((item) => item.turnId),
    chairLabelToTurnId
  }
}

export function assembleMeetingContext(
  store: MeetingStore,
  meeting: Meeting,
  objections: MeetingObjection[],
  draft?: { version: string; envelope: unknown },
  options?: { deliveredTurnIds?: ReadonlySet<string> }
): { text: string; delivery: MeetingTurnDelivery } {
  const allTurns = store.turns(meeting.id)
  const turns = allTurns
    .filter((turn) => turn.status === 'done')
    .sort((first, second) => (first.sequence ?? 0) - (second.sequence ?? 0) || first.id.localeCompare(second.id))
    .map((turn) => store.getTurn(meeting.id, turn.id)!)
  const missing = turns.filter((turn) => turn.publicVersion !== undefined && (turn.body === undefined || turn.bodyError))
  if (missing.length) throw new Error(`公共事实正文不可用：${missing.map((turn) => turn.id).join(',')}`)
  const protectedIds = new Set(turns.filter((turn) => turn.purpose === 'chair').map((turn) => turn.id))
  for (const phase of ['report', 'defense', 'synthesis', 'opening', 'triage', 'rebuttal', 'verdict'] as const) {
    const latest = turns.filter((turn) => turn.phase === phase && turn.purpose !== 'chair' && turn.purpose !== 'minutes').at(-1)
    if (latest) protectedIds.add(latest.id)
  }
  for (const objection of objections.filter((item) => !item.resolved)) {
    if (objection.sourceTurnId) protectedIds.add(objection.sourceTurnId)
    if (objection.replyTurnId) protectedIds.add(objection.replyTurnId)
  }
  const delivered = options?.deliveredTurnIds
  const turnsToSerialize = delivered && delivered.size > 0
    ? turns.filter((turn) => !delivered.has(turn.id))
    : turns
  const priorDeliveredCount = turns.length - turnsToSerialize.length
  const history = turnsToSerialize.map((turn) => ({
    id: turn.id, sequence: turn.sequence, publicVersion: turn.publicVersion,
    round: turn.round, phase: turn.phase, purpose: turn.purpose,
    agentId: turn.agentId, speaker: turn.speaker,
    body: turn.body, bodyAvailable: turn.body !== undefined,
    historicalSummary: turn.body === undefined ? turn.summary : undefined,
    representation: 'complete' as const
  }))
  const version = allTurns.reduce((maximum, turn) => Math.max(maximum, turn.publicVersion ?? 0), 0)
  const chairs = allTurns.filter((turn) => turn.purpose === 'chair' && turn.status === 'done').map((turn) => turn.id).sort()
  const delivery: MeetingTurnDelivery = { publicVersion: version, sourceTurnIds: turns.map((turn) => turn.id), chairTurnIds: chairs, compressions: [], protectedTurnIds: [...protectedIds], omittedTurnIds: [] }
  const packet = {
    schemaVersion: 1,
    meetingId: meeting.id,
    topic: meeting.topic,
    round: meeting.round,
    publicVersion: version,
    ...(priorDeliveredCount > 0 ? { deliveryMode: 'incremental' as const, previouslyDeliveredTurnCount: priorDeliveredCount } : {}),
    history,
    objections,
    draft,
    previousMinutes: meeting.minutes.at(-1),
    compression: delivery.compressions
  }
  const text = priorDeliveredCount > 0
    ? `【系统·版本化公共上下文 v${version}（增量：仅含你上次发言后的新增公开记录，此前 ${priorDeliveredCount} 条已在本会话上文）】\n${meetingData(JSON.stringify(packet))}\n`
    : `【系统·版本化公共上下文 v${version}】\n${meetingData(JSON.stringify(packet))}\n`
  delivery.compression = { source: 'public-history', originalLength: text.length, keptLength: text.length }
  return { text, delivery }
}

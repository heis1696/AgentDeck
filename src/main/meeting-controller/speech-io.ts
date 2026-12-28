// 发言输入的构建与单次派发：纯函数，接收窄依赖（SpeechIoDeps），无可变状态。
// 全量重建（远端会话失效后的一次全量重发）也在这里。
import path from 'node:path'
import { assembleRoomHistory } from '../meeting-context'
import { createDoc, removalLine, renderDocForMember, reviewVersions, userChangesSince } from '../meeting-room-doc'
import { describeMaterials } from '../meeting-room-materials'
import { roomSpeechPrompt } from '../prompts/meeting'
import { sectionTitle } from '../../shared/meeting-room'
import type { AgentSessionRegistry } from '../agent-sessions'
import type { MeetingStore } from '../meeting-store'
import { isSessionInvalidError } from '../session-errors'
import type { AgentLike } from '../collab-types'
import { isSubordinateActiveForLeader } from '../../shared/team-evolution'
import type { MeetingParticipant } from '../../shared/meeting'
import {
  DeferredDispatch,
  OP_LABEL,
  type Flight,
  type MeetingControllerOptions,
  type PreparedSpeech
} from './types'

/** speechBuilder / invoke 需要的全部能力，由 Speech 组在构造时组装 */
export interface SpeechIoDeps {
  readonly store: MeetingStore
  readonly offices: AgentSessionRegistry
  readonly getAgents: () => AgentLike[]
  readonly taskStore?: MeetingControllerOptions['taskStore']
  readonly cancelTask?: MeetingControllerOptions['cancelTask']
  readonly resolveTransport?: MeetingControllerOptions['resolveTransport']
  readonly now: () => number
  readonly flightAlive: (flight: Flight) => boolean
  readonly isPauseRequested: (id: string) => boolean
  readonly agentName: (agentId: string) => string
  readonly updateParticipantSessionTask: (meetingId: string, agentId: string, sessionTaskId: string) => void
  readonly notifyTurns: (id: string) => unknown
}

/** 同会话增量上下文：只排除已在同一个 provider sessionId 内成功投递过的公开记录（会话重建或变更自动回退全量）。 */
export function priorDeliveredTurnIds(
  offices: AgentSessionRegistry,
  store: MeetingStore,
  meetingId: string,
  participant: MeetingParticipant
): Set<string> | undefined {
  const sessionTask = offices.get(participant.agentId, meetingId)
  if (!sessionTask?.id || !sessionTask.sessionId) return undefined
  const acceptedTurns = store.turns(meetingId)
    .filter((t) => t.status === 'done' && t.agentId === participant.agentId && t.sessionTaskId === sessionTask.id && t.deliveryState === 'accepted')
    .sort((a, b) => (b.sequence ?? 0) - (a.sequence ?? 0))
  for (const candidate of acceptedTurns) {
    const detail = store.getTurn(meetingId, candidate.id)
    if (!detail || detail.delivery?.providerSessionId !== sessionTask.sessionId) continue
    return new Set<string>([...(detail.delivery.sourceTurnIds ?? []), detail.id])
  }
  return undefined
}

export function investigatorNames(getAgents: () => AgentLike[], agentId: string): string[] {
  const agents = getAgents()
  const me = agents.find((agent) => agent.id === agentId)
  return (me?.subordinates ?? [])
    .map((id) => agents.find((agent) => agent.id === id))
    .filter((sub): sub is typeof sub & { name: string } => !!sub && isSubordinateActiveForLeader(me, sub))
    .map((sub) => sub.name)
}

export function transportFor(
  resolveTransport: MeetingControllerOptions['resolveTransport'],
  getAgents: () => AgentLike[],
  agentId: string
): 'mcp' | 'prompt' {
  if (!resolveTransport) return 'prompt'
  const speaker = getAgents().find((agent) => agent.id === agentId)
  return speaker?.backend ? resolveTransport(speaker.backend) : 'prompt'
}

/** 派发同一拍生成输入快照：同时说的几位看到同一份 */
export function speechBuilder(io: SpeechIoDeps, flight: Flight): (forceFull: boolean) => PreparedSpeech {
  const meeting = structuredClone(io.store.get(flight.meetingId)!)
  const room = meeting.room!
  const id = meeting.id
  const participant = meeting.participants.find((item) => item.agentId === flight.agentId)!
  const memberIds = meeting.participants.map((item) => item.agentId)
  const nameOf = (agentId: string) => io.agentName(agentId)
  const doc = io.store.getDoc(id) ?? createDoc(id, meeting.topic, io.now())
  const scratch = io.store.scratchDir(id)
  const own = io.store.turns(id).filter((turn) => turn.agentId === flight.agentId && turn.status === 'done' && turn.purpose === 'speech')
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
  const last = own.at(-1)
  const lastSequence = last?.sequence ?? 0
  const userMessages = io.store.turns(id)
    .filter((turn) => turn.purpose === 'chair' && turn.status === 'done' && (turn.sequence ?? 0) > lastSequence)
    .sort((left, right) => (left.sequence ?? 0) - (right.sequence ?? 0))
    .map((turn) => io.store.getTurn(id, turn.id)?.body ?? turn.summary ?? '')
  const failedOps = (last?.room?.changes ?? [])
    // 「其余都同意」跳过了本人仍有效的反对时，也要让他本人知道
    .filter((change) => !change.ok || (change.op === 'agree_rest' && change.note))
    .map((change) => `${OP_LABEL[change.op]}「${change.title}」：${change.note ?? '没有生效'}`)
  const userChanges = userChangesSince(doc, last?.startedAt ?? 0)
  const shown = flight.kind === 'final' ? reviewVersions(doc, memberIds) : undefined
  const rendered = renderDocForMember(doc, memberIds, nameOf)
  const excludeRound = room.parallel ? meeting.round : undefined
  const nameList = memberIds.filter((agentId) => agentId !== flight.agentId).map(nameOf)
  const scopeText = room.scope?.confirmed ? room.scope.text : undefined
  return (forceFull) => {
    const history = assembleRoomHistory(io.store, id, {
      kind: room.kind,
      nameOf,
      excludeRound,
      deliveredTurnIds: forceFull ? undefined : priorDeliveredTurnIds(io.offices, io.store, id, participant),
      reportPath: (turnId) => path.join(scratch, 'reports', `${turnId}.md`)
    })
    const prompt = roomSpeechPrompt({
      kind: room.kind,
      section: flight.kind,
      sectionTitle: sectionTitle(flight.section, room.kind),
      target: room.target,
      memberName: nameOf(flight.agentId),
      others: nameList,
      topic: meeting.topic,
      brief: meeting.brief,
      focus: participant.focus,
      worry: room.worry,
      materials: describeMaterials(scratch, room.sources),
      questions: room.questions.map((question) => ({ name: nameOf(question.agentId), text: question.text, answer: question.answer })),
      questionsSkipped: room.questionsSkipped,
      scopeText,
      history: history.text,
      historyIncremental: history.incremental,
      doc: rendered,
      review: shown ? Object.entries(shown).map(([entryId, version]) => {
        const entry = doc.entries.find((item) => item.id === entryId)!
        return { id: entryId, version, title: entry.title, ...(entry.removed ? { removal: removalLine(doc, entry, false, nameOf) } : {}) }
      }) : undefined,
      userChanges,
      failedOps,
      userMessages,
      investigators: investigatorNames(io.getAgents, flight.agentId),
      transport: transportFor(io.resolveTransport, io.getAgents, flight.agentId)
    })
    return { prompt, delivery: { ...history.delivery, ...(shown ? { shown } : {}) }, contextVersion: history.delivery.publicVersion ?? 0 }
  }
}

/** 一次派发（含远端会话失效后的一次全量重建） */
export async function invoke(
  io: SpeechIoDeps,
  flight: Flight,
  turnId: string,
  prepared: PreparedSpeech,
  build: (forceFull: boolean) => PreparedSpeech
): Promise<string> {
  const id = flight.meetingId
  const meeting = io.store.get(id)!
  const workdir = meeting.workdir || io.store.scratchDir(id)
  const signal = flight.abort.signal
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('会议执行已终止'))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  void aborted.catch(() => {})
  const send = async (prompt: string) => {
    const call = io.offices.followUp(flight.agentId, prompt, {
      collectFinal: true,
      meetingTurn: true,
      meetingId: id,
      workdir,
      signal,
      onExecution: (identity) => {
        // 晚到或已释放回调直接丢弃，不改状态、不抛异常污染底层 runner
        if (!io.flightAlive(flight) || flight.turnId !== turnId) return
        flight.taskId = identity.taskId
        io.updateParticipantSessionTask(id, flight.agentId, identity.taskId)
        const detail = io.store.getTurn(id, turnId)
        if (!detail) return
        const dispatchedAt = io.now()
        io.store.updateTurn(id, turnId, {
          status: 'speaking',
          sessionTaskId: identity.taskId,
          runId: identity.runId,
          executionTurnId: identity.turnId,
          deliveredAt: dispatchedAt,
          deliveryState: 'dispatched',
          delivery: { ...detail.delivery, attempts: [...(detail.delivery?.attempts ?? []), { ...identity, dispatchedAt }] }
        })
        io.notifyTurns(id)
      }
    })
    // 提前挂无害兜底消费，防止终止信号先胜出后底层 promise 晚到 reject 引发 unhandledRejection
    void call.then(() => {}, () => {})
    return Promise.race([call, aborted])
  }
  try {
    let result = await send(prepared.prompt)
    // P1-1：远端会话已销毁或恢复失败 → 清掉失效 sessionId，重新引导，并投递全量上下文（只重建一次）
    if (!result.ok && (result.sessionInvalid === true || isSessionInvalidError(result.error ?? '')) && io.flightAlive(flight)) {
      const staleTaskId = result.taskId ?? io.offices.get(flight.agentId, id)?.id
      if (staleTaskId && io.cancelTask) {
        try { await io.cancelTask(staleTaskId) } catch {}
      }
      if (typeof io.offices.invalidateSession === 'function') io.offices.invalidateSession(flight.agentId, id)
      else if (staleTaskId && io.taskStore) {
        try { io.taskStore.update(staleTaskId, { sessionId: undefined, terminatedRunId: undefined }) } catch {}
      }
      if (!io.flightAlive(flight)) throw new Error('会议执行已终止')
      // 暂停后零新派发：不等了、正在暂停或会议已停下时不重发
      if (flight.skipped || io.isPauseRequested(id) || io.store.get(id)?.status !== 'active') throw new DeferredDispatch()
      const full = build(true)
      io.store.updateTurn(id, turnId, { contextVersion: full.contextVersion, delivery: full.delivery, deliveryState: 'prepared' })
      result = await send(full.prompt)
    }
    const sessionTaskId = result.taskId ?? io.offices.get(flight.agentId, id)?.id
    if (sessionTaskId && io.flightAlive(flight)) {
      flight.taskId = sessionTaskId
      io.updateParticipantSessionTask(id, flight.agentId, sessionTaskId)
    }
    if (!result.ok) throw new Error(result.error || `${io.agentName(flight.agentId)} 发言失败`)
    return result.finalText?.trim() ?? ''
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

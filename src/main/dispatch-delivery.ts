import { createHash, randomUUID } from 'node:crypto'
import {
  deriveSegmentId, isDispatchTaskType, normalizeDispatchAttachments, readDispatchDeliveryIdentity,
  type ArchivedDispatchDelivery, type DispatchDeliveryIdentity, type DispatchLedger, type DispatchRecord
} from '../shared/dispatch-identity'
import type { Task, TaskBorrowMeta } from '../shared/types'
import { normalizeWriteScope } from '../shared/write-scope'
import type { AgentLike, DelegateCall } from './collab-types'
import { parseSparseAttr, sanitizeChildPrompt } from './delegate/protocol'

export function dispatchDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function issueDispatchDelivery(deliveryId: string | undefined, payloadFingerprint: string): DispatchDeliveryIdentity {
  return { deliveryId: deliveryId ?? `dlv_${randomUUID()}`, payloadFingerprint, attemptId: `att_${randomUUID()}` }
}

export function dispatchLeaderVersion(task: Task, root: Task | undefined): string {
  return dispatchDigest([
    task.id, task.agentId, task.backend, task.delegationTransport, task.issueId, task.familyId, task.goalId, task.phaseIndex,
    task.workVersion, task.relayProgress?.requirementVersion, task.relayProgress?.stageTaskId,
    root?.id, root?.relayProgress?.requirementVersion, root?.workVersion,
    task.requestSpanId?.trim(), task.segmentId?.trim() || deriveSegmentId(task.id),
    task.workdir, task.worktree?.repoDir, task.worktree?.branch, task.worktree?.generationId, task.privateCwd === true,
    task.borrow?.mode, task.investigation === true
  ])
}

/** Hash effective parameters. Text and attachment references never enter the receipt. */
export function prepareDispatchPayload(
  call: DelegateCall, leader: Task, leaderVersion: string, target: AgentLike,
  leaderReadOnly: boolean, borrow?: TaskBorrowMeta
) {
  const normalizeText = (value: string) => value.replace(/\r\n?/g, '\n')
  const sparse = parseSparseAttr(call.sparse)
  const writeScope = normalizeWriteScope(call.writeScope, { platform: process.platform })
  const leaderWriteScope = normalizeWriteScope(call.leaderWriteScope, { platform: process.platform })
  const instruction = sanitizeChildPrompt(call.prompt, leader.workdir ?? '')
  const background = call.background ? sanitizeChildPrompt(call.background, leader.workdir ?? '') : undefined
  const attachments = normalizeDispatchAttachments(call.attachments === undefined ? [] : call.attachments)
  const payloadFingerprint = dispatchDigest({
    v: 1,
    leaderVersion,
    target: [target.id || `@${target.backend}`, target.backend, target.model, target.presetId],
    taskType: isDispatchTaskType(call.taskType) ? call.taskType : undefined,
    instruction: normalizeText(instruction),
    background: normalizeText(background ?? ''),
    reason: normalizeText(call.reason ?? '').trim(),
    thinking: [call.thinking || target.thinking, target.thinkingProtocol, Boolean(call.thinking)],
    summary: call.summary === true,
    sparse: sparse.kind === 'dirs' ? sparse.dirs.slice().sort() : [],
    writeScope: writeScope.items.map((item) => item.compareKey).sort(),
    leaderWriteScope: leaderWriteScope.items.map((item) => item.compareKey).sort(),
    sharedWorkspace: target.sharedWorkspace === true,
    leaderReadOnly,
    borrow: borrow && [borrow.borrowId, borrow.parentTaskId, borrow.targetAgentId, borrow.mode, borrow.grant],
    attachments
  })
  return { payloadFingerprint, instruction, background, sparse, writeScope: writeScope.entries, leaderWriteScope: leaderWriteScope.entries, attachments }
}

export type StoredDispatchDelivery = DispatchRecord | ArchivedDispatchDelivery
export type DispatchDeliveryLookup =
  | { kind: 'new' }
  | { kind: 'conflict' }
  | { kind: 'replay'; record: StoredDispatchDelivery; identity: DispatchDeliveryIdentity }

export interface DispatchDeliveryMatch {
  deliveryId?: string
  payloadFingerprint: string
}

export function findDispatchDelivery(
  ledger: DispatchLedger | undefined, match: DispatchDeliveryMatch, runId: string, includeUnsettled = false
): DispatchDeliveryLookup {
  const matches = (record: StoredDispatchDelivery) => match.deliveryId !== undefined
    ? record.deliveryId === match.deliveryId
    : record.deliveryExplicit !== true && record.payloadFingerprint === match.payloadFingerprint
      && (record.originRunId === runId || (includeUnsettled && record.state === 'accepted'))
  const live = ledger?.records.filter(matches) ?? []
  const archived = ledger?.archivedDeliveries?.filter(matches) ?? []
  const records = [...live, ...archived]
  if (records.length === 0) return { kind: 'new' }
  const record = records[0]
  const identity = readDispatchDeliveryIdentity(record)
  return records.length === 1 && identity?.payloadFingerprint === match.payloadFingerprint
    ? { kind: 'replay', record, identity }
    : { kind: 'conflict' }
}

export function childDispatchDedupeKey(taskId: string, deliveryId: string): string {
  return `delegate:${dispatchDigest([taskId, deliveryId])}`
}

import { parseTeamCollabRequest } from '../../shared/team-collab-plan'
import type { TeamCollab } from '../../shared/team-collab'
import { normalizeTeamCollabRef } from './dispatch'

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim()
}

function validRoot(state: TeamCollab, coordinatorId: string): boolean {
  if (state?.version !== 1 || !['manual', 'negotiated'].includes(state.mode)
    || !Number.isSafeInteger(state.planVersion) || state.planVersion < 0
    || !['planning', 'active', 'blocked', 'verifying', 'ready', 'needs_check', 'delivered'].includes(state.status)
    || !Array.isArray(state.groups) || !Array.isArray(state.intents) || !Array.isArray(state.reviews)) return false
  // 协商计划一旦提交，与手动计划使用同一套授权和路径校验。
  const { captainIds, plan } = state
  if (state.planVersion === 0 && (state.mode !== 'negotiated' || plan || state.groups.length || state.status !== 'planning')) return false
  const request = parseTeamCollabRequest(state.planVersion === 0
    ? { mode: 'negotiated', captainIds }
    : { mode: 'manual', captainIds, plan }, coordinatorId, process.platform)
  if (!request.captainIds.every((id, i) => id === captainIds[i])) return false
  if (plan && (state.groups.length !== captainIds.length
    || new Set(state.groups.map(g => g.groupId)).size !== captainIds.length
    || !state.groups.every(g => captainIds.includes(g.groupId)
      && ['pending', 'running', 'blocked', 'review', 'integrated', 'failed'].includes(g.status)))) return false
  if (state.baseline) {
    const b = state.baseline
    if (![b.repoDir, b.targetBranch, b.targetSha, b.replayBaseSha].every(nonempty)) return false
  }
  const v = state.verification
  if (v && (v.planVersion !== state.planVersion || ![v.runId, v.sha, v.evidence].every(nonempty))) return false
  return state.intents.every(i => i.planVersion === state.planVersion && ['integrate', 'deliver'].includes(i.kind)
    && [i.ownerTaskId, i.ownerRunId, i.sourceTaskId, i.sourceSha, i.targetSha, i.baseSha].every(nonempty))
    && state.reviews.every(r => r.planVersion === state.planVersion && ['pass', 'fail'].includes(r.verdict)
      && [r.parentTaskId, r.parentRunId, r.childTaskId, r.childRunId, r.baseSha, r.sourceSha].every(nonempty))
}

/** 损坏的身份不能让协作任务降级成可在主目录执行的普通任务。 */
export function restoreTeamCollabFields(out: Record<string, unknown>, now: number): void {
  if (out.teamCollab === undefined && nonempty(out.parentTaskId)) {
    const ref = normalizeTeamCollabRef(out.teamCollabRef)
    if (ref && (ref.role !== 'captain' || (ref.groupId === out.agentId && ref.rootTaskId === out.parentTaskId))) {
      out.teamCollabRef = ref
      return
    }
  } else if (!out.parentTaskId && !out.continuesFrom && !out.forkedFromTaskId && !out.officeAgentId
    && !out.meetingId && !out.teamCollabRef && nonempty(out.agentId)) {
    try {
      if (validRoot(out.teamCollab as TeamCollab, out.agentId)) return
    } catch {
      // 非法路径或计划结构也进入下方的隔离状态。
    }
  }
  const detail = '联合攻坚身份或计划已损坏，已停止执行，请核对任务索引'
  delete out.teamCollabRef
  out.teamCollab = {
    version: 1, mode: 'negotiated', captainIds: [], planVersion: 0, groups: [],
    reviews: [], intents: [], status: 'needs_check', detail
  } satisfies TeamCollab
  out.status = 'failed'
  out.error = detail
  out.endedAt ??= now
}

import { effectiveDelegateOwner, effectiveDispatchRecordOwner } from '../../shared/dispatch-identity'
import type { TeamCollab } from '../../shared/team-collab'
import type { Task } from '../../shared/types'

/** TaskTransaction 的结构子集。store.claimRun 会调用本模块，这里不反向导入 store，避免成环。 */
interface OwnershipTransaction {
  get(id: string): Task | undefined
  list(): Task[]
  update(id: string, patch: Partial<Task>): Task | undefined
}

function refuse(reason: string): never {
  throw new Error(`联合攻坚归属无法转移：${reason}`)
}

/**
 * 总协调或协作队长换 run 时，把当前计划直属子单的归属和审核凭证移到新 run。
 * 必须在认领成功的同一事务内调用；任何一处抛错都连同认领一起回滚。
 * 子单自身返工的旧审核撤销由 startCollabRun 处理，这里不改 groups。
 */
export function transferTeamCollabRun(tx: OwnershipTransaction, before: Task, runId: string): void {
  const ref = before.teamCollabRef
  const oldRun = before.runId
  if ((!ref && !before.teamCollab) || !oldRun || oldRun === runId) return

  const live = tx.get(before.id)
  if (!live || live.status !== 'running' || live.runId !== runId) refuse('认领后的运行与任务记录不一致')
  const rootId = ref?.rootTaskId ?? before.id
  const root = tx.get(rootId)
  const state: TeamCollab | undefined = root?.teamCollab
  if (!root || !state) refuse('找不到联合攻坚根任务')
  if (state.status === 'needs_check' || state.status === 'delivered') {
    refuse(state.status === 'delivered' ? '成果已交付，不能续跑' : '计划待人工核对，不能续跑')
  }
  // 只拦本任务自己的意图；其他组并行写入中的意图与本次换 run 无关。
  if (state.intents.some(i => i.ownerTaskId === before.id || i.sourceTaskId === before.id)) {
    refuse('本任务还有未核对的合入或交付意图')
  }
  if (ref && (ref.planVersion !== state.planVersion || ref.role === 'worker')) return
  if (ref && (before.parentTaskId !== rootId || before.agentId !== ref.groupId || !state.captainIds.includes(ref.groupId))) {
    refuse('协作队长的父单、身份或分组不一致')
  }

  const tasks = tx.list()
  const moved = new Map<string, Task>()
  let ledger = live.dispatchLedger
  for (const child of tasks) {
    const own = child.teamCollabRef
    if (child.parentTaskId !== before.id || own?.rootTaskId !== rootId || own.planVersion !== state.planVersion
      || effectiveDelegateOwner(child) !== oldRun || child.deliveryHandoff || child.deliveryTransferToTaskId) continue
    const roleMatches = ref
      ? own.role === 'worker' && own.groupId === ref.groupId
      : own.role === 'captain'
        ? own.groupId === child.agentId && state.captainIds.includes(own.groupId)
        : own.groupId === before.agentId
    if (!roleMatches) refuse(`子单 ${child.id} 的角色或分组与当前运行不符`)

    // 只认本次受理的记录；同一子单更早的受理历史保持原归属。
    for (const record of ledger?.records.filter(r => !!child.dispatchId && r.dispatchId === child.dispatchId) ?? []) {
      if ((record.childTaskId && record.childTaskId !== child.id) || effectiveDispatchRecordOwner(record) !== oldRun) {
        refuse(`子单 ${child.id} 与派单账归属不一致`)
      }
      // 隔离记录要求任何 run 都不得自动收编。
      if (record.isolated) refuse(`子单 ${child.id} 的派单记录已隔离，需人工核对`)
      ledger = { ...ledger!, records: ledger!.records.map(r => r === record ? { ...r, ownerRunId: runId } : r) }
    }
    moved.set(child.id, child)
  }

  const oldEvidence = (review: TeamCollab['reviews'][number]) => review.planVersion === state.planVersion
    && review.parentTaskId === before.id && review.parentRunId === oldRun
    && tx.get(review.childTaskId)?.runId === review.childRunId
  const stranded = state.reviews.find(r => oldEvidence(r) && !moved.has(r.childTaskId))
  if (stranded) refuse(`子单 ${stranded.childTaskId} 的审核凭证归属异常`)

  const reviews = state.reviews.map(r => oldEvidence(r) ? { ...r, parentRunId: runId } : r)
  for (const child of moved.values()) {
    const projection = child.deliveryReview
    const current = projection?.reviewerRunId === oldRun && projection.childRunId === child.runId
    if (!tx.update(child.id, {
      delegateOwnerRunId: runId,
      ...(current ? { deliveryReview: { ...projection, reviewerRunId: runId } } : {})
    })) refuse(`子单 ${child.id} 未能保存新归属`)
  }
  if (ledger !== live.dispatchLedger && !tx.update(before.id, { dispatchLedger: ledger })) refuse('派单账未能保存')

  // 换了总协调 run，原验证记录绑定的 run 已失效。
  const dropVerification = !ref && (!!state.verification || state.status === 'ready' || state.status === 'verifying')
  if (!dropVerification && !reviews.some((r, i) => r !== state.reviews[i])) return
  if (!tx.update(rootId, { teamCollab: {
    ...state, reviews,
    ...(dropVerification ? {
      verification: undefined,
      status: state.status === 'ready' || state.status === 'verifying' ? 'active' as const : state.status
    } : {})
  } })) refuse('根任务记录未能保存')
}

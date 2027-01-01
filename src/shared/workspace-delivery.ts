import type { IntegrationInfo, WorkspaceDelivery } from './types'

/** 人工改写或替代绑定到具体交付和相关路径的工作区内容，原分支仍可恢复。 */
export interface DeliveryDecision {
  kind: 'resolved' | 'superseded'
  reason: string
  at: number
  leaderTaskId: string
  leaderRunId: string
  childTaskId: string
  childRunId: string
  /** 领队集成分支包含多份来源时，每份都必须仍属同一代。 */
  participants?: Record<string, string>
  version: string
  workspaceDigest: string
}

/** 只消费当前待核对列表中的同目标、同版本证据。 */
export function workspaceDelivery(record: IntegrationInfo | undefined, branch: string): WorkspaceDelivery | undefined {
  if (!record?.targetBranch || record.mode === 'dismissed' || !record.pendingBranches?.includes(branch)) return
  const proof = record.workspaceApplied?.[branch]
  const expected = record.retryHeads?.[branch]
  if (proof?.targetBranch === record.targetBranch && (!expected || proof.sourceSha === expected)) return proof
}

export function pendingDeliveryBranches(record?: IntegrationInfo): string[] {
  if (!record || record.mode === 'dismissed') return []
  return (record.pendingBranches ?? []).filter(branch => branch && !workspaceDelivery(record, branch))
}

export function workspaceDeliveryBranches(record?: IntegrationInfo): string[] {
  return (record?.pendingBranches ?? []).filter(branch => workspaceDelivery(record, branch))
}

/** 仅用于渲染，保留持久化记录中的所有恢复来源。 */
export function visibleIntegration(record?: IntegrationInfo): IntegrationInfo | undefined {
  const applied = workspaceDeliveryBranches(record)
  if (!record || !applied.length) return record
  const pendingBranches = pendingDeliveryBranches(record)
  const manual = applied.filter(branch => record.workspaceApplied?.[branch]?.decision).length
  return {
    ...record, pendingBranches, branch: pendingBranches[0] ?? record.targetBranch,
    note: [applied.length > manual ? `${applied.length - manual} 份交付已应用到 ${record.targetBranch} 工作区，尚未提交` : '',
      manual ? `${manual} 份已人工处理，来源保留` : '',
      pendingBranches.length ? `${pendingBranches.length} 份待合入` : '',
      record.heldBranches?.length ? `${record.heldBranches.length} 份待决定去留` : ''].filter(Boolean).join('，')
  }
}

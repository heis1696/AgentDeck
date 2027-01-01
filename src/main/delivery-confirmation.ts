import type { Task, WorkspaceDelivery } from '../shared/types'
import type { AutoMergeHostPorts, RunBaseMergeTracker } from './auto-merge'
import type { TaskExpectation } from './store'

/** applied 总是实测。人工处置必须带回同一来源上次核对给出的版本。 */
export type ConfirmDeliveryInput =
  | { branch: string; disposition: 'applied'; version?: string }
  | { branch: string; disposition: 'resolved' | 'superseded'; version: string; reason: string }

export type ConfirmDeliveryResult =
  | { ok: false; error: string }
  | { ok: true; branch: string; status: 'applied' | 'landed' | 'resolved' | 'superseded' }
  | { ok: true; branch: string; status: 'pending'; version: string; paths: string[] }

/** 调用方持有仓库锁并校验任务授权。只允许指定领队自身运行中，其他占用仍须拒绝。 */
export interface LeaderDeliveryProbe {
  root: string
  tasks: readonly Task[]
  leaderTaskId: string
  leaderRunId: string
  childTaskId: string
  branch: string
  sourceSha: string
  targetBranch: string
}

/** 不确定或版本不符时抛错。pending 的路径和摘要供人工处置复核，不能作为自动落地证据。 */
export type InspectLeaderDelivery = (input: LeaderDeliveryProbe) => Promise<
  | { status: 'applied' | 'landed'; proof: WorkspaceDelivery }
  | { status: 'pending'; proof: WorkspaceDelivery; workspaceDigest: string; paths: string[] }
>

export interface ConfirmDeliveryContext {
  ports: AutoMergeHostPorts
  tracker: RunBaseMergeTracker
  expectedLeader: TaskExpectation
  isActive: () => boolean
  inspect: InspectLeaderDelivery
}

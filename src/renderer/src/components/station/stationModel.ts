// 轨道站队员状态模型（纯函数，零 React/主进程依赖，供 OrbitStation 与 smoke-orbit-station 直连）。
// 红线：状态只从 Task 真实字段推导——status / runtimeStatus（含 parked·suspended·backgroundWait 投影）
// 与审核字段（deliveryHandoff / deliveryReview / deliveryIntegrationNeedsReview / integration /
// delegateDeliveredAt / failure），不臆造上下文用量、不虚构进度百分比。

import type { RuntimeStageId, TaskRuntimeStatus } from '../../../../shared/runtime-status'
import { getRuntimeStageMeta } from '../../../../shared/runtime-status'
import type { Task } from '../../../../shared/types'

/** 队员在站台上的动作族（每种一族像素姿态 + 中文标签 + 主题状态色） */
export type CrewStateId =
  | 'executing'   // 执行中：伏案操作台
  | 'queued'      // 排队中：悬空待命 + zzz
  | 'parked'      // 等你启动：坐地休眠（parked 排队单）
  | 'waiting'     // 等待中：举手（待审批 / 等队员回报 / 等你选择 / 等后台回调…）
  | 'reviewing'   // 待审核：持板核对（交付待领队审核 / 集成待复核）
  | 'delivered'   // 已交付：举手欢呼
  | 'rejected'    // 审核退回：扶板蹲守（审核字段 verdict fail / handoff rejected）
  | 'failed'      // 失败：瘫坐求救（status failed 或 integration failed）
  | 'cancelled'   // 已取消：立正待机（灰）

export interface CrewState {
  id: CrewStateId
  /** 主标签（短，中文） */
  label: string
  /** 次标签：来自 runtimeStatus 阶段短标签 / 审核字段人话，无则为空 */
  sub: string
  /** 需要用户关注的等待类状态（页脚置顶提示） */
  attention?: boolean
}

/** 每种动作族的中文标签（无 runtimeStatus 细节时的兜底文案） */
export const CREW_STATE_LABELS: Record<CrewStateId, string> = {
  executing: '执行中',
  queued: '排队中',
  parked: '等你启动',
  waiting: '等待中',
  reviewing: '待审核',
  delivered: '已交付',
  rejected: '审核退回',
  failed: '失败',
  cancelled: '已取消'
}

/** 这些 runtime 阶段属于「等待他人/审批/回调」而非推进工作：举手姿态族 */
const WAITING_PHASES: ReadonlySet<RuntimeStageId> = new Set<RuntimeStageId>([
  'waiting_permission',
  'waiting_user_question',
  'background_wait',
  'waiting_workers',
  'waiting_investigate',
  'waiting_borrow',
  'waiting_borrow_approval',
  'waiting_consult',
  'waiting_consult_confirm',
  'waiting_council',
  'reclaiming_slot'
])

/** 排队族阶段（queued_parked 另行映射为 parked） */
const QUEUED_PHASES: ReadonlySet<RuntimeStageId> = new Set<RuntimeStageId>([
  'queued_hold',
  'queued_slot',
  'retrying'
])

/** 运行中子单是否已有交付在途（回灌送达或报告已归档）：交付链路的真实字段锚点 */
function childDeliveryPendingReview(task: Task): boolean {
  return task.deliveryHandoff?.state === 'pending_review' || task.deliveryIntegrationNeedsReview === true
}

/** 子单交付链被明确否决（领队审核 fail / 交接记录 rejected） */
function childDeliveryRejected(task: Task): boolean {
  return task.deliveryReview?.verdict === 'fail' || task.deliveryHandoff?.state === 'rejected'
}

/** 子单交付已获通过/合入的可信证据（任一即可，全部来自真实字段） */
function childDeliveryAccepted(task: Task): boolean {
  if (task.deliveryReview?.verdict === 'pass') return true
  const handoff = task.deliveryHandoff?.state
  return handoff === 'approved' || handoff === 'accepted' || handoff === 'merged'
}

/** runtimeStatus 阶段短标签（≤7 字，看板同源，无阶段时为空） */
export function runtimeShortLabel(runtimeStatus: TaskRuntimeStatus | undefined): string {
  if (!runtimeStatus) return ''
  return getRuntimeStageMeta(runtimeStatus.phase).shortLabel
}

/**
 * 单个任务 → 站台动作族。判定顺序：
 * 失败/取消（终态）→ 排族（parked 单列）→ 审核族（done 后审核字段优先）→ 交付/退回 →
 * 运行族（等待类阶段 / suspended / 后台等待 → waiting；其余 → executing）。
 */
export function deriveCrewState(task: Task): CrewState {
  const runtime = task.runtimeStatus
  const phaseShort = runtimeShortLabel(runtime)

  if (task.status === 'failed') {
    return { id: 'failed', label: CREW_STATE_LABELS.failed, sub: task.failure?.title || task.error?.slice(0, 40) || '', attention: true }
  }
  if (task.status === 'cancelled') {
    return { id: 'cancelled', label: CREW_STATE_LABELS.cancelled, sub: '' }
  }

  if (task.status === 'queued') {
    if (task.parked) return { id: 'parked', label: CREW_STATE_LABELS.parked, sub: '' }
    const sub = phaseShort || (task.dispatchHold ? '建单核验' : '')
    return { id: 'queued', label: CREW_STATE_LABELS.queued, sub }
  }

  if (task.status === 'done') {
    if (childDeliveryRejected(task)) {
      return { id: 'rejected', label: CREW_STATE_LABELS.rejected, sub: task.deliveryHandoff?.reason?.slice(0, 30) || '领队审核未通过', attention: true }
    }
    if (childDeliveryPendingReview(task)) {
      return { id: 'reviewing', label: CREW_STATE_LABELS.reviewing, sub: task.deliveryIntegrationNeedsReview ? '集成待复核' : '交付待审核', attention: true }
    }
    if (task.integration?.mode === 'failed') {
      return { id: 'failed', label: CREW_STATE_LABELS.failed, sub: 'Git 集成失败', attention: true }
    }
    const sub = childDeliveryAccepted(task)
      ? (task.deliveryReview?.verdict === 'pass' ? '审核通过' : '已合入')
      : ''
    return { id: 'delivered', label: CREW_STATE_LABELS.delivered, sub }
  }

  // ---- running：等待族优先（卡点字段与阶段互证），否则执行族 ----
  const phase = runtime?.phase
  const blockerWaiting = runtime?.blocker?.kind === 'permission' || runtime?.blocker?.kind === 'question'
  if ((phase && WAITING_PHASES.has(phase)) || blockerWaiting || task.suspended || task.backgroundWait) {
    const sub = phaseShort
      || (task.suspended ? '等队员回报' : task.backgroundWait ? '等后台回调' : '')
    return { id: 'waiting', label: CREW_STATE_LABELS.waiting, sub, attention: true }
  }
  if (!phase || QUEUED_PHASES.has(phase)) {
    // 运行态尚无阶段投影（或短暂回退排队）：按执行中兜底，不虚构具体动作
    return { id: 'executing', label: CREW_STATE_LABELS.executing, sub: phaseShort || '' }
  }
  return { id: 'executing', label: CREW_STATE_LABELS.executing, sub: phaseShort }
}

/** 站台树节点：父单在首位，children 为 tasks 清单内可直达的子单（多级递归） */
export interface StationNode {
  task: Task
  state: CrewState
  children: StationNode[]
  depth: number
  /** 兄弟序（1 起，用于「队员 N」兜底名） */
  index: number
}

/** 由任务清单建树：根 = tasks[0]（领队筛好的组，根在首位），孩子按 parentTaskId 直达挂载 */
export function buildStationTree(tasks: readonly Task[]): StationNode | null {
  const root = tasks[0]
  if (!root) return null
  const byParent = new Map<string, Task[]>()
  for (const task of tasks.slice(1)) {
    const parent = task.parentTaskId
    if (!parent) continue
    const bucket = byParent.get(parent)
    if (bucket) bucket.push(task)
    else byParent.set(parent, [task])
  }
  const build = (task: Task, depth: number, index: number): StationNode => {
    const siblings = byParent.get(task.id) ?? []
    return {
      task,
      state: deriveCrewState(task),
      depth,
      index,
      children: siblings.map((child, childIndex) => build(child, depth + 1, childIndex + 1))
    }
  }
  return build(root, 0, 0)
}

/** 树扁平序（深度优先），供页脚清单与计数 */
export function flattenStationTree(root: StationNode | null): StationNode[] {
  if (!root) return []
  const out: StationNode[] = []
  const walk = (node: StationNode) => {
    out.push(node)
    node.children.forEach(walk)
  }
  walk(root)
  return out
}

export interface StationCounts {
  running: number
  queued: number
  waiting: number
  reviewing: number
  failed: number
  delivered: number
  total: number
}

/** 页头计数：运行 / 排队 / 等待 / 待审 / 失败 / 已交付（取自真实状态，零值不出现在文案） */
export function countStationStates(nodes: readonly StationNode[]): StationCounts {
  const counts: StationCounts = { running: 0, queued: 0, waiting: 0, reviewing: 0, failed: 0, delivered: 0, total: nodes.length }
  for (const node of nodes) {
    switch (node.state.id) {
      case 'executing': counts.running += 1; break
      case 'queued': case 'parked': counts.queued += 1; break
      case 'waiting': counts.waiting += 1; break
      case 'reviewing': counts.reviewing += 1; break
      case 'failed': case 'rejected': counts.failed += 1; break
      case 'delivered': counts.delivered += 1; break
      case 'cancelled': break
    }
  }
  return counts
}

/**
 * 队员显示名：agentNames[agentId] 优先（宿主映射），退回 agentId 原文，
 * 再退回「领队 / 队员 N」。绝不臆造名字。
 */
export function crewDisplayName(node: StationNode, agentNames: Record<string, string> | undefined): string {
  const agentId = node.task.agentId
  if (agentId && agentNames && typeof agentNames[agentId] === 'string' && agentNames[agentId].trim()) {
    return agentNames[agentId].trim()
  }
  if (agentId) return agentId
  return node.depth === 0 ? '领队' : `队员 ${node.index}`
}

/** 该任务是否有实时阶段可订阅（useRuntimeTask 只在 running/queued 建订阅） */
export function isLiveTaskStatus(status: Task['status']): boolean {
  return status === 'running' || status === 'queued'
}

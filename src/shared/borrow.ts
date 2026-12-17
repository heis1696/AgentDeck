// 编外借调审批（Borrow Worker）共享领域契约：纯 TS，零 Electron / Node 依赖。
// 当领队/单兵需要调用未分配给自己（不在 subordinates 内）的团队成员时，
// 通过 agentdeck_borrow_worker 提交申请，必须经用户人工审批放行（零倒计时自动同意）。
import type { ThinkingLevel } from './types'

export const BORROW_MODES = ['readonly', 'edit'] as const
export type BorrowMode = (typeof BORROW_MODES)[number]

export const BORROW_GRANTS = ['once', 'add_subordinate', 'add_consultant'] as const
export type BorrowGrant = (typeof BORROW_GRANTS)[number]

export type BorrowStatus =
  | 'pending_approval'
  | 'running'
  | 'done'
  | 'rejected'
  | 'failed'
  | 'cancelled'

export const DEFAULT_BORROW_ENABLED = true as const
export const DEFAULT_MAX_BORROWS_PER_TASK = 3 as const
export const MAX_BORROWS_PER_TASK_LIMIT = 10 as const
export const BORROW_PROMPT_MAX_CHARS = 12_000 as const
export const BORROW_REASON_MAX_CHARS = 240 as const
export const BORROW_NOTE_MAX_CHARS = 240 as const
export const BORROW_RESPONSE_MAX_CHARS = 4000 as const
export const BORROW_STORED_RESPONSE_MAX_CHARS = 24_000 as const
export const BORROW_STORED_CAP = 200 as const

export function isBorrowMode(value: unknown): value is BorrowMode {
  return value === 'readonly' || value === 'edit'
}

export function isBorrowGrant(value: unknown): value is BorrowGrant {
  return value === 'once' || value === 'add_subordinate' || value === 'add_consultant'
}

/** 领队单次调用 agentdeck_borrow_worker 收集的结构化申请 */
export interface BorrowCall {
  to: string
  mode: BorrowMode
  prompt: string
  background?: string
  reason?: string
  sparse?: string
  summary?: boolean
  thinking?: ThinkingLevel
  invalidThinking?: string
}

/** 持久化于 userData/borrows.json 的单条借调审计记录 */
export interface BorrowRecord {
  id: string
  parentTaskId: string
  /** 所属 Issue 家族 ID（同 Issue / 阶段接力共享临时队员资格） */
  familyId?: string
  parentRunId?: string
  leaderAgentId?: string
  leaderName: string
  targetAgentId: string
  targetName: string
  targetBackend: string
  targetModel?: string
  targetRole?: string
  targetColor?: string
  workdir: string
  mode: BorrowMode
  prompt: string
  background?: string
  reason?: string
  sparse?: string
  summary?: boolean
  thinking?: ThinkingLevel
  status: BorrowStatus
  /** 用户审批通过时选择的授权效力（仅本 Issue 临时队员 / 同时加为队员 / 同时加为顾问） */
  grant?: BorrowGrant
  /** true 表示复用了本 Issue 既有的临时队员授权（免二次审批，不重复扣减借调审批次数） */
  reusedIssueGrant?: boolean
  /** 审批通过后创建的执行子单 ID（readonly 只读子单或 edit 隔离 worktree 子单） */
  childTaskId?: string
  response?: string
  error?: string
  rejectNote?: string
  createdAt: number
  updatedAt: number
  resolvedAt?: number
  endedAt?: number
}

/** 经用户批准后，在当前 Issue 家族内持续生效的临时队员记录（持久化于 borrows.json，不因历史记录上限裁掉） */
export interface IssueBorrowedMember {
  familyId: string
  leaderAgentId?: string
  targetAgentId: string
  targetName: string
  /** 已批准的权限上限：readonly 仅共享只读；edit 允许隔离 worktree 改代码与只读调查 */
  mode: BorrowMode
  grant: BorrowGrant
  sourceBorrowId: string
  approvedAt: number
  updatedAt: number
}

/** 推送到前端审批条（BorrowConfirmBar）的单条待批项 */
export interface PendingBorrowItem {
  itemId: string
  borrowId: string
  targetAgentId: string
  targetName: string
  targetBackend: string
  targetModel?: string
  targetRole?: string
  targetColor?: string
  targetSharedWorkspace?: boolean
  /** 告知用户该成员当前隶属哪些领队（空数组表示未分配给任何领队） */
  currentOwners?: string[]
  /** 目标是否已是发起方的可咨询专员（用于裁剪授权下拉项） */
  alreadyConsultant?: boolean
  /** true 表示该成员已获批为本 Issue 只读临时队员，本次申请的是升级为可改代码（edit）权限 */
  upgradeFromReadonly?: boolean
  mode: BorrowMode
  prompt: string
  reason?: string
  sparse?: string
  thinking?: ThinkingLevel
}

/** 同回合合并为单张批次审批卡（绝无倒计时自动放行） */
export interface PendingBorrowBatch {
  batchId: string
  parentTaskId: string
  parentTaskTitle: string
  sourceAgentId?: string
  sourceAgentName: string
  createdAt: number
  items: PendingBorrowItem[]
}

/** 审批条回传给主进程的单条决定 */
export interface BorrowItemDecision {
  itemId: string
  approved: boolean
  grant?: BorrowGrant
  note?: string
}

/** 审批条整批提交载荷 */
export interface BorrowApprovalResolution {
  batchId: string
  decisions: BorrowItemDecision[]
  reason?: 'manual' | 'reject_all' | 'cancelled'
}

/** 挂载在借调执行子单 Task 上的身份元数据（供 UI 识别、重启校验与只读/改代码边界判定） */
export interface TaskBorrowMeta {
  borrowId: string
  parentTaskId: string
  mode: BorrowMode
  targetAgentId: string
  targetName: string
  sourceAgentName?: string
  grant: BorrowGrant
}

/** 清理借调文本控制字符并裁切长度（singleLine=true 时压缩换行） */
export function sanitizeBorrowText(text: string, maxChars: number, singleLine = false): string {
  let cleaned = text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
  if (singleLine) cleaned = cleaned.replace(/[\r\n]+/g, ' ')
  cleaned = cleaned.trim()
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned
}

/** Task.borrow 磁盘迁移守卫：结构或关键字段残缺则判非法 */
export function isTaskBorrowMeta(value: unknown): value is TaskBorrowMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  if (typeof rec.borrowId !== 'string' || !rec.borrowId.trim()) return false
  if (typeof rec.parentTaskId !== 'string' || !rec.parentTaskId.trim()) return false
  if (!isBorrowMode(rec.mode)) return false
  if (typeof rec.targetAgentId !== 'string' || !rec.targetAgentId.trim()) return false
  if (typeof rec.targetName !== 'string' || !rec.targetName.trim()) return false
  if (rec.sourceAgentName !== undefined && typeof rec.sourceAgentName !== 'string') return false
  if (!isBorrowGrant(rec.grant)) return false
  return true
}

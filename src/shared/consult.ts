// 新版 1v1 专项咨询（Consult 2.0）共享契约与校验纯函数（严禁 import Node / Electron）：
// - 彻底替代旧版全局黑盒办公室咨询，改为任务下挂的只读子单（支持同任务多轮续聊、跨任务绝对隔离）；
// - 支持三档模式（off / confirm / auto）与倒计时默许确认条批次结构；
// - 兼容旧字段 consultEnabled（仅当 consultMode 未指定时做回退解析）。

export const CONSULT_MODES = ['off', 'confirm', 'auto'] as const
export type ConsultMode = (typeof CONSULT_MODES)[number]

export const DEFAULT_CONSULT_MODE: ConsultMode = 'confirm'
export const DEFAULT_CONSULT_CONFIRM_SECONDS = 5
export const MIN_CONSULT_CONFIRM_SECONDS = 2
export const MAX_CONSULT_CONFIRM_SECONDS = 30
export const DEFAULT_MAX_CONSULTS_PER_TASK = 3
export const CONSULT_STORED_CAP = 200
export const CONSULT_PROMPT_MAX_CHARS = 8000
export const CONSULT_REASON_MAX_CHARS = 240
export const CONSULT_RESPONSE_MAX_CHARS = 8000
export const CONSULT_STORED_RESPONSE_MAX_CHARS = 24000

export type ConsultStatus =
  | 'pending_confirm'
  | 'running'
  | 'done'
  | 'rejected'
  | 'cancelled'
  | 'failed'

export type ConsultRoundStatus =
  | 'pending_confirm'
  | 'running'
  | 'done'
  | 'rejected'
  | 'cancelled'
  | 'failed'

export interface ConsultRoundRecord {
  round: number
  question: string
  reason?: string
  answer?: string
  status: ConsultRoundStatus
  error?: string
  startedAt: number
  endedAt?: number
}

export interface ConsultRecord {
  id: string
  parentTaskId: string
  familyId?: string
  sourceAgentId?: string
  sourceAgentName: string
  targetAgentId: string
  targetAgentName: string
  targetBackend: string
  targetModel?: string
  targetColor: string
  reason?: string
  status: ConsultStatus
  /** 批准后创建的挂在 parentTaskId 下的只读咨询子任务 ID */
  childTaskId?: string
  rounds: ConsultRoundRecord[]
  createdAt: number
  updatedAt: number
  endedAt?: number
  error?: string
}

/** 写入咨询子任务的只读元数据（由 ConsultService 创建，不走公开建单白名单） */
export interface TaskConsultMeta {
  consultId: string
  targetAgentId: string
  targetName: string
  reason?: string
}

/** 倒计时确认条中的单条待决咨询项 */
export interface PendingConsultItem {
  itemId: string
  consultId: string
  targetAgentId: string
  targetName: string
  targetBackend: string
  targetModel?: string
  targetColor: string
  reason?: string
  prompt: string
  /** 非空表示对既有咨询的同任务续聊追问 */
  continueConsultId?: string
  round: number
}

/** 同回合合并推送给前端的待确认咨询批次 */
export interface PendingConsultBatch {
  batchId: string
  parentTaskId: string
  parentTaskTitle: string
  sourceAgentName: string
  timeoutMs: number
  createdAt: number
  items: PendingConsultItem[]
}

/** 前端提交给主进程的确认决议 */
export interface ConsultConfirmResolution {
  batchId: string
  approvedItemIds: string[]
  rejectedItemIds: string[]
  reason?: 'manual' | 'timeout' | 'reject_all'
}

/** 运行时解析有效咨询模式（完整兼容旧版 consultEnabled 布尔值）：
 *  - 显式传入合法 consultMode 时以 consultMode 为准；
 *  - 否则若显式传入 consultEnabled === false，折算为 'off'；
 *  - 否则若显式传入 consultEnabled === true，折算为 'confirm'；
 *  - 均缺省时回落 DEFAULT_CONSULT_MODE（'confirm'）。 */
export function resolveConsultMode(opts?: { consultMode?: ConsultMode; consultEnabled?: boolean }): ConsultMode {
  if (opts?.consultMode && (CONSULT_MODES as readonly string[]).includes(opts.consultMode)) {
    return opts.consultMode
  }
  if (opts?.consultEnabled === false) return 'off'
  if (opts?.consultEnabled === true) return 'confirm'
  return DEFAULT_CONSULT_MODE
}

/** 校验 Task.consult 磁盘迁移结构合法性（与 isTaskCouncilMeta 同构） */
export function isTaskConsultMeta(value: unknown): value is TaskConsultMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (typeof v.consultId !== 'string' || !v.consultId.trim()) return false
  if (typeof v.targetAgentId !== 'string' || !v.targetAgentId.trim()) return false
  if (typeof v.targetName !== 'string' || !v.targetName.trim()) return false
  if (v.reason !== undefined && typeof v.reason !== 'string') return false
  return true
}

/** 清理并限长咨询文本字段，移除孤立控制字符并截断 */
export function sanitizeConsultText(raw: string, maxChars: number, singleLine = false): string {
  let text = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  if (singleLine) text = text.replace(/\n+/g, ' ')
  text = text.trim()
  return text.length > maxChars ? text.slice(0, maxChars).trimEnd() : text
}

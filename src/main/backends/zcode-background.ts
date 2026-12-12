// Zcode 后台任务台账（子单 B）：CLI 自己挂后台任务（run_in_background / 后台子代理）后，
// 首回合终态不能判任务完成——要等 CLI 自己发起的回调回合（turn.started 带 backgroundSource /
// inputSource）跑完才算。本模块是纯函数面（smoke 直连固化），zcode.ts 只做状态机接线。
// 协议事实（zcode app-server 真机实测 2026-12-12）：
//   - session.updated 只有 payload.taskId + payload.status 同时存在才是后台任务载荷
//     （同一个 type 还携带模型请求追踪 / messageCount 等无关载荷，不能按 type 识别）
//   - 终态族 status：completed / failed / killed / cancelled / lost…；其余（running /
//     pending / queued / starting…）按在跑处理——未知 status 宁可多等，等待总上限兜底
//   - 兜底登记源：tool.updated kind:"result" 的 result.content 形如
//     "Command running in background with ID: exec_xxx. Output is being written to: …"
import type { JsonObject } from './cli-common'
import { zcodeString } from './zcode-protocol'

export interface ZcodeBackgroundEntry {
  taskId: string
  toolCallId: string
  toolName: string
  taskKind?: string
  command?: string
  description?: string
}

const BG_TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'killed', 'cancelled', 'canceled', 'lost', 'timeout', 'expired', 'aborted'
])

/** session.updated 载荷是否为后台任务事件（taskId + status 双确认，见文件头协议事实） */
export function isZcodeBackgroundUpdate(payload: JsonObject): boolean {
  return zcodeString(payload.taskId) !== '' && zcodeString(payload.status) !== ''
}

export function backgroundStatusIsTerminal(status: string): boolean {
  return BG_TERMINAL_STATUSES.has(status)
}

/** session.updated 载荷 → 后台任务条目 + 是否终态；非后台任务载荷返回 null */
export function backgroundEntryFromUpdate(payload: JsonObject): { entry: ZcodeBackgroundEntry; terminal: boolean } | null {
  if (!isZcodeBackgroundUpdate(payload)) return null
  const taskId = zcodeString(payload.taskId)
  const taskKind = zcodeString(payload.taskKind)
  const command = zcodeString(payload.command)
  const description = zcodeString(payload.description)
  return {
    entry: {
      taskId,
      toolCallId: zcodeString(payload.toolCallId),
      toolName: zcodeString(payload.toolName),
      ...(taskKind ? { taskKind } : {}),
      ...(command ? { command } : {}),
      ...(description ? { description } : {})
    },
    terminal: backgroundStatusIsTerminal(zcodeString(payload.status))
  }
}

/** 状态行文案：description 优先，其次 command，再次 toolName，最后裸 taskId */
export function backgroundTaskLabel(entry: ZcodeBackgroundEntry): string {
  return entry.description || entry.command || entry.toolName || entry.taskId
}

const BG_TOOL_RESULT_ID = /running in background with ID:\s*([^\s.,;]+)/i

/** tool.updated result 内容里的后台任务 id（兜底登记源）；无匹配返回 null。
 *  捕获刻意排除句末标点——实测 content 是 "…ID: exec_xxx. Output is…"，\S+ 会把句点吃进来 */
export function extractBackgroundTaskIdFromToolResult(content: string): string | null {
  const match = BG_TOOL_RESULT_ID.exec(content)
  return match ? match[1] : null
}

/** turn.started 载荷是否为后台任务回调回合（无 origin 字段，靠 backgroundSource/inputSource 识别） */
export function isBackgroundCallbackTurnStart(payload: JsonObject): boolean {
  if (zcodeString(payload.backgroundSource) !== '') return true
  return payload.inputSource === 'background_task'
}

/** 等待期看门狗续命间隔：runner 空转看门狗默认 10 分钟无信号即杀，20 秒续命绰绰有余 */
export function bgKeepaliveMs(): number {
  const env = Number(process.env.AGENTDECK_BG_KEEPALIVE_MS)
  return Number.isFinite(env) && env > 0 ? env : 20_000
}

/** 等待后台任务的总上限：到点发超时状态并按正常收尾结束本逻辑回合（ok=true，带最后一个回合段结果） */
export function bgWaitCapMs(): number {
  const env = Number(process.env.AGENTDECK_BG_WAIT_CAP_MS)
  return Number.isFinite(env) && env > 0 ? env : 4 * 60 * 60 * 1000
}

export type ZcodeBackgroundRegisterOutcome = 'added' | 'updated'

export interface ZcodeBackgroundLedger {
  size(): number
  has(taskId: string): boolean
  get(taskId: string): ZcodeBackgroundEntry | undefined
  /** 已知任务合并更新（同 taskId 的 pid/startedAt 增量推送不重复报「已启动」） */
  register(entry: ZcodeBackgroundEntry): ZcodeBackgroundRegisterOutcome
  /** 移除并返回被移除条目；未登记过返回 null（不发多余状态行） */
  remove(taskId: string): ZcodeBackgroundEntry | null
  clear(): void
  list(): ZcodeBackgroundEntry[]
}

export function createZcodeBackgroundLedger(): ZcodeBackgroundLedger {
  const tasks = new Map<string, ZcodeBackgroundEntry>()
  return {
    size: () => tasks.size,
    has: (taskId) => tasks.has(taskId),
    get: (taskId) => tasks.get(taskId),
    register: (entry) => {
      const known = tasks.get(entry.taskId)
      tasks.set(entry.taskId, known ? { ...known, ...entry } : entry)
      return known ? 'updated' : 'added'
    },
    remove: (taskId) => {
      const known = tasks.get(taskId)
      if (!known) return null
      tasks.delete(taskId)
      return known
    },
    clear: () => tasks.clear(),
    list: () => [...tasks.values()]
  }
}

// Zcode 后台任务台账（子单 B）：CLI 自己挂后台任务（run_in_background / 后台子代理 /
// 动态工作流）后，首回合终态不能判任务完成——要等 CLI 自己发起的回调回合（turn.started
// 带 backgroundSource / inputSource）跑完才算。本模块是纯函数面（smoke 直连固化），
// zcode.ts 只做状态机接线。
// 协议事实（zcode app-server 真机实测 2026-12-12；zcode.cjs 枚举复核 2026-12-13）：
//   - 后台任务载荷经 Uel() 的 default 分支统一映射为 session.updated，覆盖四族：
//     ① Bash/任务族：payload.taskId + payload.status 双确认（同 type 还携带模型请求
//        追踪 / messageCount 等无关载荷，不能按 type 识别）
//     ② He.SubagentSpawned：payload.background === true 且有 taskId/agentId、无 status
//        （子代理在跑登记；toolName/toolCallId 取 Agent/parentToolCallId）
//     ③ He.SubagentStopped：payload.agentId 且有 status（或 phase:'stopped'）
//     ④ He.DynamicWorkflowRunProgress：payload.runId 非空且有 eventType/status
//        （run-settled → 终态；run-started / running|pending → 在跑；该族可能带
//         可选 agentId，故识别顺序必须先于 ③）
//   - 后台任务 status 协议枚举（zcode.cjs lFr schema）：running / completed / failed /
//     timed_out / cancelled / spawn_error / lost；其余（pending / queued / starting…）
//     按在跑处理——未知 status 宁可多等，等待总上限兜底
//   - 兜底登记源：tool.updated kind:"result" 的 result.content 四种文案
//     "running in background with ID: x" / "moved to the background with ID: x" /
//     "moved to the background (ID: x)" / "backgrounded by user with ID: x"
import type { BackgroundTaskKind, MonitorEventLiveness, MonitorEventProgress, TaskBackgroundWait } from '../../shared/types'
import type { JsonObject } from './cli-common'
import {
  bgCallbackGraceMs,
  bgDrainGraceMs,
  bgKeepaliveMs,
  bgQueryPollMs,
  bgQuietMs,
  bgStaleCapMs,
  bgWaitCapMs,
  buildBackgroundWaitSnapshot,
  formatBgDuration
} from './background-tasks'
import { zcodeString } from './zcode-protocol'

// 等待时间预算统一走共享契约（background-tasks.ts）；旧导出名保持不变（smoke 直连固化）
export { bgCallbackGraceMs, bgDrainGraceMs, bgKeepaliveMs, bgQueryPollMs, bgQuietMs, bgStaleCapMs, bgWaitCapMs, formatBgDuration }

export interface ZcodeBackgroundEntry {
  taskId: string
  toolCallId: string
  toolName: string
  taskKind?: string
  command?: string
  description?: string
  /** 归一化任务类别（taskKind/toolName → bash|subagent|workflow|timer|other） */
  kind?: BackgroundTaskKind
  /** 首次登记时间（register 自动维护；载荷带 startedAt 时优先） */
  startedAt?: number
  /** 最近一次真实进展（首次登记或 outputSignature 变化）的时间戳（register 自动维护） */
  lastActivityAt?: number
  outputBytes?: number
  /** 进展指纹 outputBytes|outputTail|stderrTail|stdoutTail|status：重复推同一快照不刷新 lastActivityAt */
  outputSignature?: string
  cancellable?: boolean
  /** 输出文件路径线索（M3）：载荷 outputPath / logPath / outputFile 任一非空即记 */
  outputPath?: string
  /** 提供方原始 status（M3 观测信号用）：缺省不带键 */
  status?: string
}

const BG_TERMINAL_STATUSES = new Set([
  'completed', 'failed', 'killed', 'cancelled', 'canceled', 'lost', 'timeout', 'expired', 'aborted',
  // zcode.cjs lFr 协议枚举补齐：running|completed|failed|timed_out|cancelled|spawn_error|lost
  'timed_out', 'spawn_error'
])

const numberField = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** 载荷输出文件路径线索（优先 outputPath，其次 logPath / outputFile）；缺省 undefined */
function backgroundOutputPath(payload: JsonObject): string | undefined {
  return zcodeString(payload.outputPath) || zcodeString(payload.logPath) || zcodeString(payload.outputFile) || undefined
}

/** 载荷字段 → 进展元数据（字节聚合 + 指纹 + 可取消 + 开始时间）；缺省键不带 */
function backgroundProgressMeta(payload: JsonObject, status: string): Pick<ZcodeBackgroundEntry, 'outputBytes' | 'outputSignature' | 'cancellable' | 'startedAt'> {
  const stdoutBytes = numberField(payload.stdoutBytes)
  const stderrBytes = numberField(payload.stderrBytes)
  const directBytes = numberField(payload.outputBytes)
  const outputBytes = directBytes ?? (stdoutBytes !== undefined || stderrBytes !== undefined
    ? (stdoutBytes ?? 0) + (stderrBytes ?? 0)
    : undefined)
  const signature = [
    outputBytes,
    zcodeString(payload.outputTail),
    zcodeString(payload.stderrTail),
    zcodeString(payload.stdoutTail),
    status
  ].join('|')
  const cancellable = typeof payload.cancellable === 'boolean' ? payload.cancellable : undefined
  const startedAt = numberField(payload.startedAt)
  return {
    ...(outputBytes !== undefined ? { outputBytes } : {}),
    outputSignature: signature,
    ...(cancellable !== undefined ? { cancellable } : {}),
    ...(startedAt !== undefined ? { startedAt } : {})
  }
}

/** taskKind/toolName → BackgroundTaskKind 归一化（协议事实：子代理 toolName='Agent'、
 *  任务族 'Bash'、工作流 'Workflow'，taskKind 直接给 bash/subagent/workflow） */
function normalizeBackgroundKind(taskKind: string, toolName: string): BackgroundTaskKind {
  const kind = taskKind.toLowerCase()
  const tool = toolName.toLowerCase()
  if (kind === 'subagent' || tool === 'agent') return 'subagent'
  if (kind === 'bash' || tool === 'bash') return 'bash'
  if (kind === 'workflow' || tool === 'workflow') return 'workflow'
  if (kind === 'timer') return 'timer'
  return 'other'
}

/** session.updated 载荷是否为后台任务事件（四族识别，见文件头协议事实） */
export function isZcodeBackgroundUpdate(payload: JsonObject): boolean {
  return backgroundEntryFromUpdate(payload) !== null
}

export function backgroundStatusIsTerminal(status: string): boolean {
  return BG_TERMINAL_STATUSES.has(status)
}

/** session.updated 载荷 → 后台任务条目 + 是否终态；非后台任务载荷返回 null。
 *  识别顺序：④ workflow（runId 可能带可选 agentId，须先于 ③）→ ① 任务族 →
 *  ② SubagentSpawned → ③ SubagentStopped。 */
export function backgroundEntryFromUpdate(payload: JsonObject): { entry: ZcodeBackgroundEntry; terminal: boolean } | null {
  const taskId = zcodeString(payload.taskId)
  const agentId = zcodeString(payload.agentId)
  const runId = zcodeString(payload.runId)
  const eventType = zcodeString(payload.eventType)
  const status = zcodeString(payload.status)
  const phase = zcodeString(payload.phase)
  // ④ He.DynamicWorkflowRunProgress：runId 非空且有 eventType/status
  if (runId !== '' && (eventType !== '' || status !== '')) {
    const name = zcodeString(payload.name)
    const description = name || zcodeString(payload.description) || runId
    const outputPath = backgroundOutputPath(payload)
    return {
      entry: {
        taskId: runId,
        toolCallId: zcodeString(payload.toolCallId),
        toolName: 'Workflow',
        kind: 'workflow',
        description,
        ...(status ? { status } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...backgroundProgressMeta(payload, status)
      },
      terminal: eventType === 'run-settled' || backgroundStatusIsTerminal(status)
    }
  }
  // ① 既有 Bash/后台任务族：taskId + status 双确认（含恢复登记的 background 子代理，
  //    taskKind='subagent' → kind 归一化照常生效）
  if (taskId !== '' && status !== '') {
    const taskKind = zcodeString(payload.taskKind)
    const toolName = zcodeString(payload.toolName)
    const command = zcodeString(payload.command)
    const description = zcodeString(payload.description)
    const outputPath = backgroundOutputPath(payload)
    return {
      entry: {
        taskId,
        toolCallId: zcodeString(payload.toolCallId),
        toolName,
        ...(taskKind ? { taskKind } : {}),
        ...(command ? { command } : {}),
        ...(description ? { description } : {}),
        kind: normalizeBackgroundKind(taskKind, toolName),
        ...(status ? { status } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...backgroundProgressMeta(payload, status)
      },
      terminal: backgroundStatusIsTerminal(status)
    }
  }
  // ② He.SubagentSpawned：background === true 且有 taskId/agentId 但无 status → 在跑子代理登记
  if (payload.background === true && status === '' && (taskId !== '' || agentId !== '')) {
    const description = zcodeString(payload.description) || zcodeString(payload.prompt)
    const outputPath = backgroundOutputPath(payload)
    return {
      entry: {
        taskId: taskId || agentId,
        toolCallId: zcodeString(payload.parentToolCallId),
        toolName: 'Agent',
        taskKind: 'subagent',
        ...(description ? { description } : {}),
        kind: 'subagent',
        ...(outputPath ? { outputPath } : {}),
        ...backgroundProgressMeta(payload, '')
      },
      terminal: false
    }
  }
  // ③ He.SubagentStopped / 子代理生命周期：agentId 且有 status（或 phase:'stopped'）
  if (agentId !== '' && (status !== '' || phase === 'stopped')) {
    const description = zcodeString(payload.description)
    const outputPath = backgroundOutputPath(payload)
    return {
      entry: {
        taskId: taskId || agentId,
        toolCallId: zcodeString(payload.parentToolCallId) || zcodeString(payload.toolCallId),
        toolName: 'Agent',
        taskKind: 'subagent',
        ...(description ? { description } : {}),
        kind: 'subagent',
        ...(status ? { status } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...backgroundProgressMeta(payload, status)
      },
      terminal: backgroundStatusIsTerminal(status) || phase === 'stopped'
    }
  }
  return null
}

/** 状态行文案：description 优先，其次 command，再次 toolName，最后裸 taskId */
export function backgroundTaskLabel(entry: ZcodeBackgroundEntry): string {
  return entry.description || entry.command || entry.toolName || entry.taskId
}

const BG_TOOL_RESULT_ID =
  /(?:running in background with ID|moved to the background (?:with )?\(?ID|backgrounded by user with ID):\s*([^\s.,;)]+)/i

/** tool.updated result 内容里的后台任务 id（兜底登记源）；无匹配返回 null。
 *  捕获刻意排除句末标点 .,;)——实测 content 是 "…ID: exec_xxx. Output is…"（\S+ 会把
 *  句点吃进来）；"moved to the background (ID: xxx)." 变体的闭合括号同理 */
export function extractBackgroundTaskIdFromToolResult(content: string): string | null {
  const match = BG_TOOL_RESULT_ID.exec(content)
  return match ? match[1] : null
}

const BG_OUTPUT_PATH_CLUE = /Output is being written to:[ \t]*(\S+)/i

/** tool.updated result 内容里的输出文件路径线索（M3 文件尾线索源）；无匹配返回 null。
 *  路径取首个空白前的 token，再剥掉句尾标点/空白（实测 content 是 "…written to: log."，
 *  尾随句号是句子标点不是路径的一部分） */
export function extractBackgroundOutputPathFromToolResult(content: string): string | null {
  const match = BG_OUTPUT_PATH_CLUE.exec(content)
  if (!match) return null
  const cleaned = match[1].replace(/[.\s]+$/, '')
  return cleaned || null
}

/** turn.started 载荷是否为后台任务回调回合（无 origin 字段，靠 backgroundSource/inputSource 识别） */
export function isBackgroundCallbackTurnStart(payload: JsonObject): boolean {
  if (zcodeString(payload.backgroundSource) !== '') return true
  return payload.inputSource === 'background_task'
}

/** 「后台启动迹象」判定输入（zcode.ts 每回合段维护，回合段起步时重置） */
export interface ZcodeBackgroundStartHints {
  /** 本回合最近一次 tool.updated(kind:started/scheduled) 的时刻（0 = 本回合无工具活动） */
  lastToolStartAt: number
  /** 最近一次工具启动之后是否已收到任一 tool.updated(kind:result) */
  gotResultSinceLastStart: boolean
  /** 本回合是否出现过内容命中后台启动文案（extractBackgroundTaskIdFromToolResult）的工具结果 */
  sawBackgroundStartText: boolean
}

/** 成功终态先于后台登记到达时，判定是否要开有界的迟到登记窗口（纯函数，smoke 直连固化）：
 *  存在「后台启动迹象」——在途工具（started/scheduled 距终态还在窗口内且尚无结果），
 *  或本回合见过后台启动文案——说明 CLI 可能正把任务挂后台、登记帧乱序在终态之后才到，
 *  此刻不能立刻按成功收尾，否则迟到的登记与回调全被旧帧过滤丢弃。 */
export function hasBackgroundStartHints(hints: ZcodeBackgroundStartHints, nowMs: number, windowMs: number): boolean {
  if (hints.sawBackgroundStartText) return true
  return hints.lastToolStartAt > 0
    && nowMs - hints.lastToolStartAt <= windowMs
    && !hints.gotResultSinceLastStart
}

/** 纯函数：这次登记是否带来真实进展（新任务，或进展指纹变化）。
 *  prev 缺指纹时不算进展（等下一次带指纹的推送裁决）；指纹一致的重复快照不算进展。 */
export function zcodeBackgroundHasProgress(prev: ZcodeBackgroundEntry | undefined, next: ZcodeBackgroundEntry): boolean {
  if (!prev) return true
  if (next.outputSignature === undefined) return false
  return next.outputSignature !== prev.outputSignature
}

/** 把当前活跃后台任务台账投影为推给 UI 的 TaskBackgroundWait 快照（空台账 → null） */
export function toZcodeBackgroundWait(
  since: number,
  ledger: ZcodeBackgroundLedger,
  canCompleteNow: boolean,
  opts?: { progress?: MonitorEventProgress; taskLiveness?: Readonly<Record<string, MonitorEventLiveness>> }
): TaskBackgroundWait | null {
  return buildBackgroundWaitSnapshot({
    since,
    canCompleteNow,
    ...(opts?.progress ? { progress: opts.progress } : {}),
    tasks: ledger.list().map((entry) => {
      const liveness = opts?.taskLiveness?.[entry.taskId]
      return {
        taskId: entry.taskId,
        label: backgroundTaskLabel(entry),
        ...(entry.kind ? { kind: entry.kind } : {}),
        ...(entry.toolName ? { toolName: entry.toolName } : {}),
        ...(entry.command ? { command: entry.command } : {}),
        startedAt: entry.startedAt ?? since,
        lastActivityAt: entry.lastActivityAt ?? since,
        ...(entry.outputBytes !== undefined ? { outputBytes: entry.outputBytes } : {}),
        ...(entry.cancellable !== undefined ? { cancellable: entry.cancellable } : {}),
        ...(entry.outputPath ? { outputPath: entry.outputPath } : {}),
        ...(liveness ? { liveness } : {})
      }
    })
  })
}

export type ZcodeBackgroundRegisterOutcome = 'added' | 'updated'

export interface ZcodeBackgroundLedger {
  size(): number
  has(taskId: string): boolean
  get(taskId: string): ZcodeBackgroundEntry | undefined
  /** 已知任务合并更新（同 taskId 的增量推送不重复报「已启动」）；
   *  register 自动维护 startedAt（首次登记）与 lastActivityAt（首次登记或指纹变化） */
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
      if (!known) {
        const now = Date.now()
        tasks.set(entry.taskId, { ...entry, startedAt: entry.startedAt ?? now, lastActivityAt: entry.lastActivityAt ?? now })
        return 'added'
      }
      // 载荷增量推送只带变化的键：显式 undefined 不覆盖既有值
      const patch = Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined))
      const merged = { ...known, ...patch } as ZcodeBackgroundEntry
      // 指纹变化才刷新 lastActivityAt：重复推同一无变化快照不算进展（静默孤儿判定依据）
      if (merged.outputSignature !== known.outputSignature) merged.lastActivityAt = Date.now()
      tasks.set(entry.taskId, merged)
      return 'updated'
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

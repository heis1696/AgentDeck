import {
  getRuntimeStageMeta,
  type BackendRuntimeHint,
  type RuntimeBlocker,
  type RuntimeStageHistoryEntry,
  type RuntimeStageId,
  type TaskRuntimeStatus
} from '../../shared/runtime-status'
import type { TaskBackgroundWait } from '../../shared/types'

export { type TaskRuntimeDiagnostics } from '../../shared/runtime-status'
export {
  collectTaskRuntimeDiagnostics,
  hydrateTaskWithRuntimeStatus,
  syncSuspendedWaitPhase,
  type CollectTaskRuntimeDiagnosticsDeps
} from './runtime-diagnostics'

const HISTORY_LIMIT = 10
const DEFAULT_THROTTLE_MS = 600
const DETAIL_MAX_LEN = 96

const ACTIVE_TURN_COLLAB_PHASES = new Set<RuntimeStageId>([
  'delivering_feedback',
  'rechecking_relay'
])

export interface SetPhaseOptions {
  runId?: string
  detail?: string
  label?: string
  /** 传 `null` 显式清空 blocker；省略则不带 blocker */
  blocker?: RuntimeBlocker | null
  afterReply?: boolean
  replyEmittedAt?: number
  clearReply?: boolean
  resetHistory?: boolean
  keepOpenTools?: boolean
  at?: number
}

export interface ActivityOptions {
  runId?: string
  phase?: 'thinking' | 'streaming'
  detail?: string
  at?: number
}

export interface ToolStartInput {
  toolId?: string
  name: string
  detail?: string
  runId?: string
  at?: number
}

export interface ToolEndInput {
  toolId?: string
  name?: string
  runId?: string
  at?: number
}

export interface RuntimeStatusTrackerOptions {
  onChanged?: (taskId: string) => void
  /** 可选运行归属守卫：返回 false 时拒绝陈旧/已取消 Run 的迟到写入，防覆盖新 Run 或复活已清理状态 */
  isRunActive?: (taskId: string, runId: string) => boolean
  throttleMs?: number
  now?: () => number
}

interface OpenToolEntry {
  key: string
  toolId?: string
  name: string
  detail?: string
  startedAt: number
}

interface BasePhaseSnapshot {
  phase: RuntimeStageId
  label?: string
  detail?: string
  blocker?: RuntimeBlocker
  afterReply?: boolean
  replyEmittedAt?: number
}

interface ActiveBackgroundWaitState {
  count: number
  detail: string
  phase?: TaskBackgroundWait['phase']
  label: string
}

interface PendingPermissionEntry {
  token?: object
  detail?: string
}

interface TaskRuntimeState {
  status: TaskRuntimeStatus
  /** 底层真实执行阶段（独立于权限审批、后台等待与工具三层叠加，避免交叉叠层恢复出已失效状态） */
  basePhase: BasePhaseSnapshot
  openTools: OpenToolEntry[]
  permissions: PendingPermissionEntry[]
  permissionTokens: Set<object>
  backgroundWait?: ActiveBackgroundWaitState
  throttleTimer?: ReturnType<typeof setTimeout>
  dirty: boolean
  lastPushAt: number
}

function normalizeDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const compact = raw.replace(/\s+/g, ' ').trim()
  if (!compact) return undefined
  return compact.length > DETAIL_MAX_LEN ? `${compact.slice(0, DETAIL_MAX_LEN - 1)}…` : compact
}

function formatToolDetail(name: string, detail?: string): string {
  const cleanName = name.trim() || 'tool'
  const cleanDetail = normalizeDetail(detail)
  if (!cleanDetail || cleanDetail === cleanName) return cleanName
  const combined = `${cleanName} · ${cleanDetail}`
  return combined.length > DETAIL_MAX_LEN ? `${combined.slice(0, DETAIL_MAX_LEN - 1)}…` : combined
}

function sameBlocker(a: RuntimeBlocker | undefined, b: RuntimeBlocker | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.kind === b.kind
    && a.label === b.label
    && a.count === b.count
    && a.targetId === b.targetId
}

function cloneStatus(status: TaskRuntimeStatus): TaskRuntimeStatus {
  return {
    ...status,
    ...(status.blocker ? { blocker: { ...status.blocker } } : {}),
    ...(status.history ? { history: status.history.map((entry) => ({ ...entry })) } : {})
  }
}

function isOverlayPhase(phase: RuntimeStageId): boolean {
  return phase === 'waiting_permission' || phase === 'background_wait' || phase === 'tool'
}

/**
 * 纯 Node 运行期状态追踪器（严禁引入 runner.ts 或 electron）。
 * 维护每任务的内存态运行阶段、三层叠加状态（权限审批 > 后台等待 > 活跃工具 > 底层阶段）
 * 与最近 10 步阶段轨迹，并通过节流 + unref 定时器在不写盘的前提下驱动轻量 UI 同步。
 */
export class RuntimeStatusTracker {
  private readonly states = new Map<string, TaskRuntimeState>()
  /** 由 beginRun 显式登记的活跃 Run 归属：未换代时拒绝来自其他旧 runId 的迟到写入 */
  private readonly activeRunIds = new Map<string, string>()
  private readonly onChanged?: (taskId: string) => void
  private readonly isRunActive?: (taskId: string, runId: string) => boolean
  private readonly throttleMs: number
  private readonly now: () => number
  private toolSeq = 0
  private disposed = false

  constructor(opts: RuntimeStatusTrackerOptions = {}) {
    this.onChanged = opts.onChanged
    this.isRunActive = opts.isRunActive
    this.throttleMs = Math.max(100, opts.throttleMs ?? DEFAULT_THROTTLE_MS)
    this.now = opts.now ?? (() => Date.now())
  }

  get(taskId: string): TaskRuntimeStatus | undefined {
    if (this.disposed) return undefined
    const state = this.states.get(taskId)
    return state ? cloneStatus(state.status) : undefined
  }

  /** 认领新 Run 时显式切换追踪归属、清空上一 Run 残余工具/审批/后台态并重置轨迹 */
  beginRun(
    taskId: string,
    runId: string,
    phase: RuntimeStageId = 'preparing',
    opts?: Omit<SetPhaseOptions, 'runId' | 'resetHistory'>
  ): void {
    if (this.disposed) return
    if (this.isRunActive && !this.isRunActive(taskId, runId)) return
    this.activeRunIds.set(taskId, runId)
    this.commitPhase(taskId, phase, {
      ...opts,
      runId,
      resetHistory: true,
      clearReply: opts?.clearReply ?? true
    }, true)
  }

  private acceptsRun(taskId: string, runId: string | undefined): boolean {
    if (!runId) return true
    if (this.isRunActive && !this.isRunActive(taskId, runId)) return false
    const pinned = this.activeRunIds.get(taskId)
    if (pinned !== undefined && pinned !== runId) return false
    return true
  }

  setPhase(taskId: string, phase: RuntimeStageId, opts?: SetPhaseOptions): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, opts?.runId)) return
    const prev = this.states.get(taskId)
    const runChanged = Boolean(
      prev?.status.runId && opts?.runId && prev.status.runId !== opts.runId && !this.activeRunIds.has(taskId)
    ) || Boolean(opts?.resetHistory)
    this.commitPhase(taskId, phase, opts, runChanged)
  }

  /** 仅当当前没有状态或满足守卫条件时才迁移阶段，避免覆盖已进入的流式/工具/收口阶段 */
  setPhaseIf(
    taskId: string,
    predicate: (current: TaskRuntimeStatus | undefined) => boolean,
    phase: RuntimeStageId,
    opts?: SetPhaseOptions
  ): boolean {
    if (this.disposed) return false
    if (!this.acceptsRun(taskId, opts?.runId)) return false
    const current = this.states.get(taskId)?.status
    if (!predicate(current)) return false
    this.setPhase(taskId, phase, opts)
    return true
  }

  /** 同一 Run 开启新回合、回合结束或作废时清空本回合遗留未闭合工具，防跨回合残留 */
  clearTurnTools(taskId: string, runId?: string, at?: number): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, runId)) return
    const state = this.states.get(taskId)
    if (!state) return
    if (runId && state.status.runId && runId !== state.status.runId) return
    if (state.openTools.length === 0) return
    state.openTools = []
    if (state.status.phase === 'tool') {
      this.reconcileDisplay(taskId, state, { runId: runId ?? state.status.runId, at: at ?? this.now() })
    }
  }

  noteActivity(taskId: string, opts?: ActivityOptions): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, opts?.runId)) return
    const ts = opts?.at ?? this.now()
    const state = this.states.get(taskId)
    if (!state) {
      this.setPhase(taskId, opts?.phase ?? 'thinking', {
        runId: opts?.runId,
        detail: opts?.detail,
        at: ts
      })
      return
    }

    if (opts?.runId && state.status.runId && opts.runId !== state.status.runId) {
      if (this.activeRunIds.has(taskId)) return
      this.setPhase(taskId, opts?.phase ?? 'thinking', {
        runId: opts.runId,
        detail: opts.detail,
        at: ts
      })
      return
    }

    if (opts?.phase === 'streaming') {
      const { phase, group } = state.status
      const canEnterStreaming =
        group === 'prepare'
        || phase === 'thinking'
        || phase === 'streaming'
        || phase === 'tool'
        || phase === 'backend_settling'
        || ACTIVE_TURN_COLLAB_PHASES.has(phase)

      if (canEnterStreaming) {
        const exitingSettling = phase === 'backend_settling' || state.basePhase.phase === 'backend_settling'
        const detail = opts?.detail ?? (phase === 'streaming' ? state.status.detail : undefined)
        state.basePhase = {
          phase: 'streaming',
          ...(detail ? { detail } : {}),
          afterReply: false
        }
        if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
          state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
          this.scheduleThrottledPush(taskId, state, ts)
          return
        }
        this.commitPhase(taskId, 'streaming', {
          runId: opts?.runId ?? state.status.runId,
          detail,
          blocker: null,
          afterReply: false,
          ...(exitingSettling ? { clearReply: true } : {}),
          keepOpenTools: true,
          at: ts
        }, false, true)
        return
      }
      // 处于权限审批或后台等待覆盖层期间收到新文本：同样更新底层阶段，解除旧 backend_settling
      if (state.basePhase.phase === 'backend_settling' || state.basePhase.phase === 'thinking' || state.basePhase.phase === 'starting') {
        state.basePhase = {
          phase: 'streaming',
          ...(opts?.detail ? { detail: opts.detail } : {}),
          afterReply: false
        }
      }
    }

    state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
    this.scheduleThrottledPush(taskId, state, ts)
  }

  noteToolStart(taskId: string, tool: ToolStartInput): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, tool.runId)) return
    const ts = tool.at ?? this.now()
    let state = this.states.get(taskId)
    if (!state || (tool.runId && state.status.runId && tool.runId !== state.status.runId)) {
      if (state && this.activeRunIds.has(taskId)) return
      this.setPhase(taskId, 'thinking', { runId: tool.runId, at: ts })
      state = this.states.get(taskId)
      if (!state) return
    }

    const cleanName = tool.name.trim() || 'tool'
    const detail = formatToolDetail(cleanName, tool.detail)
    const cleanId = tool.toolId?.trim() || undefined
    if (cleanId) {
      const existing = state.openTools.find((entry) => entry.toolId === cleanId)
      if (existing) {
        existing.name = cleanName
        existing.detail = detail
      } else {
        state.openTools.push({
          key: `id:${cleanId}`,
          toolId: cleanId,
          name: cleanName,
          detail,
          startedAt: ts
        })
      }
    } else {
      // 无 toolId 的同工具连续流式进度（如 Agy 缺 stepIndex 多次发 ACTIVE）：原位更新，不重复压栈
      const top = state.openTools[state.openTools.length - 1]
      if (top && !top.toolId && top.name === cleanName && top.detail === detail) {
        top.startedAt = Math.min(top.startedAt, ts)
      } else {
        state.openTools.push({
          key: `anon:${++this.toolSeq}`,
          name: cleanName,
          detail,
          startedAt: ts
        })
      }
    }

    // 新工具启动意味着模型进入了新的执行段，若底层仍留在上一段回复后的收口态则清旧回复标记
    if (state.basePhase.phase === 'backend_settling') {
      state.basePhase = { phase: 'thinking', afterReply: false }
    }

    if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
      state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
      this.scheduleThrottledPush(taskId, state, ts)
      return
    }

    if ((state.status.group === 'collab' && !ACTIVE_TURN_COLLAB_PHASES.has(state.status.phase)) || state.status.group === 'finalize') {
      return
    }

    this.commitPhase(taskId, 'tool', {
      runId: tool.runId ?? state.status.runId,
      detail,
      blocker: null,
      afterReply: false,
      clearReply: true,
      keepOpenTools: true,
      at: ts
    }, false, true)
  }

  noteToolEnd(taskId: string, tool: ToolEndInput = {}): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, tool.runId)) return
    const ts = tool.at ?? this.now()
    const state = this.states.get(taskId)
    if (!state) return

    if (tool.runId && state.status.runId && tool.runId !== state.status.runId) return

    const cleanId = tool.toolId?.trim() || undefined
    const cleanName = tool.name?.trim() || undefined
    let removeIdx = -1

    if (cleanId) {
      for (let i = state.openTools.length - 1; i >= 0; i--) {
        if (state.openTools[i].toolId === cleanId) {
          removeIdx = i
          break
        }
      }
    }
    if (removeIdx === -1 && cleanName) {
      for (let i = state.openTools.length - 1; i >= 0; i--) {
        if (state.openTools[i].name === cleanName && !state.openTools[i].toolId) {
          removeIdx = i
          break
        }
      }
      if (removeIdx === -1) {
        for (let i = state.openTools.length - 1; i >= 0; i--) {
          if (state.openTools[i].name === cleanName) {
            removeIdx = i
            break
          }
        }
      }
    }
    // 无 ID 且无名称（或仅通用占位 'tool' 但未精确命中具名工具）时，回退闭合栈顶未闭合工具
    if (removeIdx === -1 && state.openTools.length > 0 && (!cleanId && (!cleanName || cleanName === 'tool'))) {
      removeIdx = state.openTools.length - 1
    }

    if (removeIdx !== -1) {
      state.openTools.splice(removeIdx, 1)
    }

    if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
      state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
      this.scheduleThrottledPush(taskId, state, ts)
      return
    }

    if (state.openTools.length > 0) {
      const top = state.openTools[state.openTools.length - 1]
      if (state.status.phase === 'tool') {
        this.commitPhase(taskId, 'tool', {
          runId: tool.runId ?? state.status.runId,
          detail: top.detail,
          blocker: null,
          afterReply: false,
          keepOpenTools: true,
          at: ts
        }, false, true)
        return
      }
      state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
      this.scheduleThrottledPush(taskId, state, ts)
      return
    }

    // 所有工具均已闭合
    if (state.status.phase === 'tool') {
      const nextBase: BasePhaseSnapshot = state.basePhase.phase === 'streaming'
        ? { phase: 'thinking', afterReply: false }
        : state.basePhase
      state.basePhase = nextBase
      this.reconcileDisplay(taskId, state, { runId: tool.runId ?? state.status.runId, at: ts })
      return
    }

    state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
    this.scheduleThrottledPush(taskId, state, ts)
  }

  beginPermission(taskId: string, opts?: { runId?: string; detail?: string; token?: object; at?: number }): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, opts?.runId)) return
    const ts = opts?.at ?? this.now()
    let state = this.states.get(taskId)
    if (!state) {
      this.setPhase(taskId, 'thinking', { runId: opts?.runId, at: ts })
      state = this.states.get(taskId)
      if (!state) return
    }
    if (opts?.runId && state.status.runId && opts.runId !== state.status.runId) return
    if (opts?.token) {
      if (state.permissionTokens.has(opts.token)) return
      state.permissionTokens.add(opts.token)
    }

    state.permissions.push({
      token: opts?.token,
      detail: normalizeDetail(opts?.detail)
    })
    this.reconcileDisplay(taskId, state, { runId: opts?.runId ?? state.status.runId, at: ts })
  }

  endPermission(taskId: string, opts?: { runId?: string; token?: object; at?: number }): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, opts?.runId)) return
    const ts = opts?.at ?? this.now()
    const state = this.states.get(taskId)
    if (!state) return
    if (opts?.runId && state.status.runId && opts.runId !== state.status.runId) return

    if (opts?.token) {
      if (!state.permissionTokens.has(opts.token)) return
      state.permissionTokens.delete(opts.token)
      const idx = state.permissions.findIndex((item) => item.token === opts.token)
      if (idx >= 0) state.permissions.splice(idx, 1)
    } else if (state.permissions.length > 0) {
      const removed = state.permissions.pop()
      if (removed?.token) state.permissionTokens.delete(removed.token)
    } else {
      return
    }

    this.reconcileDisplay(taskId, state, { runId: opts?.runId ?? state.status.runId, at: ts })
  }

  syncBackgroundWait(taskId: string, wait: TaskBackgroundWait | null | undefined, runId?: string): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, runId)) return
    const ts = this.now()
    const count = wait?.tasks?.length ?? 0
    if (!wait || count <= 0) {
      const state = this.states.get(taskId)
      if (!state) return
      if (runId && state.status.runId && runId !== state.status.runId) return
      if (!state.backgroundWait) return
      state.backgroundWait = undefined
      this.reconcileDisplay(taskId, state, { runId: runId ?? state.status.runId, at: ts })
      return
    }

    let state = this.states.get(taskId)
    if (!state || (runId && state.status.runId && runId !== state.status.runId)) {
      if (state && this.activeRunIds.has(taskId)) return
      this.setPhase(taskId, 'thinking', { runId, at: ts })
      state = this.states.get(taskId)
      if (!state) return
    }

    const first = wait.tasks[0]
    const detail = normalizeDetail(first?.command || first?.label || first?.toolName) ?? `等待 ${count} 个后台任务回调`
    state.backgroundWait = {
      count,
      detail,
      phase: wait.phase,
      label: wait.phase === 'in-turn' ? `关联后台任务运行中 (${count})` : `等待 ${count} 个后台任务回调`
    }
    this.reconcileDisplay(taskId, state, { runId: runId ?? state.status.runId, at: ts })
  }

  noteReplyEmitted(taskId: string, opts?: { runId?: string; detail?: string; at?: number }): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, opts?.runId)) return
    const ts = opts?.at ?? this.now()
    const state = this.states.get(taskId)
    if (state && opts?.runId && state.status.runId && opts.runId !== state.status.runId) return
    if (state && ((state.status.group === 'collab' && !ACTIVE_TURN_COLLAB_PHASES.has(state.status.phase)) || state.status.group === 'finalize')) {
      state.status.replyEmittedAt = state.status.replyEmittedAt ?? ts
      state.basePhase.replyEmittedAt = state.basePhase.replyEmittedAt ?? ts
      state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
      return
    }
    const detail = opts?.detail ?? '回复已输出，等待后端进程收口'
    if (state) {
      state.basePhase = {
        phase: 'backend_settling',
        detail,
        blocker: { kind: 'backend', label: '等待后端收口' },
        afterReply: true,
        replyEmittedAt: ts
      }
      if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
        state.status.replyEmittedAt = ts
        state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
        this.scheduleThrottledPush(taskId, state, ts)
        return
      }
    }
    this.commitPhase(taskId, 'backend_settling', {
      runId: opts?.runId ?? state?.status.runId,
      detail,
      afterReply: true,
      replyEmittedAt: ts,
      blocker: { kind: 'backend', label: '等待后端收口' },
      keepOpenTools: true,
      at: ts
    }, false, true)
  }

  noteBackendHint(taskId: string, hint: BackendRuntimeHint, runId?: string): void {
    if (this.disposed) return
    if (!this.acceptsRun(taskId, runId)) return
    const ts = this.now()
    const state = this.states.get(taskId)
    if (state && runId && state.status.runId && runId !== state.status.runId) return
    if (state && ((state.status.group === 'collab' && !ACTIVE_TURN_COLLAB_PHASES.has(state.status.phase)) || state.status.group === 'finalize')) {
      return
    }

    if (hint.phase === 'background_wait') {
      const targetState = state ?? (() => {
        this.setPhase(taskId, 'thinking', { runId, at: ts })
        return this.states.get(taskId)
      })()
      if (!targetState) return
      targetState.backgroundWait = {
        count: Math.max(1, targetState.backgroundWait?.count ?? 1),
        detail: normalizeDetail(hint.detail) ?? '等待后台任务回调',
        phase: hint.afterReply === false ? 'in-turn' : 'post-turn',
        label: normalizeDetail(hint.detail) ?? '等待后台任务回调'
      }
      if (hint.replyEmittedAt !== undefined) targetState.basePhase.replyEmittedAt = hint.replyEmittedAt
      this.reconcileDisplay(taskId, targetState, { runId: runId ?? targetState.status.runId, at: ts })
      return
    }

    if (hint.phase === 'backend_settling') {
      const replyEmittedAt = hint.replyEmittedAt ?? state?.status.replyEmittedAt ?? ts
      const detail = hint.detail ?? '等待后端进程收口'
      if (state) {
        state.basePhase = {
          phase: 'backend_settling',
          detail,
          blocker: { kind: 'backend', label: '等待后端收口' },
          afterReply: hint.afterReply ?? true,
          replyEmittedAt
        }
        if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
          state.status.replyEmittedAt = replyEmittedAt
          state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
          this.scheduleThrottledPush(taskId, state, ts)
          return
        }
      }
      this.commitPhase(taskId, 'backend_settling', {
        runId: runId ?? state?.status.runId,
        detail,
        afterReply: hint.afterReply ?? true,
        replyEmittedAt,
        blocker: { kind: 'backend', label: '等待后端收口' },
        keepOpenTools: true,
        at: ts
      }, false, true)
      return
    }

    if (state) {
      state.basePhase = {
        phase: hint.phase,
        ...(hint.detail ? { detail: normalizeDetail(hint.detail) } : {}),
        afterReply: hint.afterReply,
        ...(hint.replyEmittedAt !== undefined ? { replyEmittedAt: hint.replyEmittedAt } : {})
      }
      if (state.permissions.length > 0 || (state.backgroundWait && state.backgroundWait.count > 0)) {
        state.status.lastActivityAt = Math.max(state.status.lastActivityAt, ts)
        this.scheduleThrottledPush(taskId, state, ts)
        return
      }
    }

    this.commitPhase(taskId, hint.phase, {
      runId: runId ?? state?.status.runId,
      detail: hint.detail,
      afterReply: hint.afterReply,
      ...(hint.replyEmittedAt !== undefined ? { replyEmittedAt: hint.replyEmittedAt } : {}),
      keepOpenTools: true,
      at: ts
    }, false, true)
  }

  openToolsSnapshot(taskId: string): { openTools: string[]; anonymousTools: number } {
    const state = this.states.get(taskId)
    if (!state || state.openTools.length === 0) return { openTools: [], anonymousTools: 0 }
    const openTools: string[] = []
    let anonymousTools = 0
    for (const entry of state.openTools) {
      if (entry.toolId) openTools.push(entry.name)
      else anonymousTools += 1
    }
    return { openTools, anonymousTools }
  }

  clear(taskId: string): void {
    this.activeRunIds.delete(taskId)
    const state = this.states.get(taskId)
    if (!state) return
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer)
      state.throttleTimer = undefined
    }
    this.states.delete(taskId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.activeRunIds.clear()
    for (const state of this.states.values()) {
      if (state.throttleTimer) {
        clearTimeout(state.throttleTimer)
        state.throttleTimer = undefined
      }
    }
    this.states.clear()
  }

  /** 按优先级推导展示层：权限审批 > 后台等待 > 活跃工具 > 底层阶段 */
  private reconcileDisplay(taskId: string, state: TaskRuntimeState, opts: { runId?: string; at: number }): void {
    const { runId, at } = opts
    if (state.permissions.length > 0) {
      const top = state.permissions[state.permissions.length - 1]
      const detail = top.detail
      this.commitPhase(taskId, 'waiting_permission', {
        runId,
        detail,
        blocker: {
          kind: 'permission',
          label: detail ?? '等待用户审批权限',
          count: state.permissions.length,
          targetId: taskId
        },
        afterReply: false,
        keepOpenTools: true,
        at
      }, false, true)
      return
    }

    if (state.backgroundWait && state.backgroundWait.count > 0) {
      const bg = state.backgroundWait
      this.commitPhase(taskId, 'background_wait', {
        runId,
        detail: bg.detail,
        blocker: { kind: 'background', label: bg.label, count: bg.count },
        afterReply: bg.phase !== 'in-turn',
        keepOpenTools: true,
        at
      }, false, true)
      return
    }

    if (state.openTools.length > 0) {
      const top = state.openTools[state.openTools.length - 1]
      this.commitPhase(taskId, 'tool', {
        runId,
        detail: top.detail,
        blocker: null,
        afterReply: false,
        keepOpenTools: true,
        at
      }, false, true)
      return
    }

    const base = state.basePhase
    const targetPhase: RuntimeStageId = isOverlayPhase(base.phase) ? 'thinking' : base.phase
    this.commitPhase(taskId, targetPhase, {
      runId,
      label: base.label,
      detail: base.detail,
      blocker: base.blocker ?? null,
      afterReply: base.afterReply,
      replyEmittedAt: base.replyEmittedAt,
      keepOpenTools: true,
      at
    }, false, true)
  }

  private commitPhase(
    taskId: string,
    phase: RuntimeStageId,
    opts: SetPhaseOptions | undefined,
    runChanged: boolean,
    fromOverlay = false
  ): void {
    const ts = opts?.at ?? this.now()
    const prev = this.states.get(taskId)
    const meta = getRuntimeStageMeta(phase)
    const resolvedRunId = opts?.runId !== undefined ? opts.runId : prev?.status.runId

    const baseState: TaskRuntimeState = prev ?? {
      status: {
        phase,
        group: meta.group,
        label: meta.label,
        since: ts,
        lastActivityAt: ts
      },
      basePhase: { phase: isOverlayPhase(phase) ? 'thinking' : phase },
      openTools: [],
      permissions: [],
      permissionTokens: new Set(),
      dirty: false,
      lastPushAt: 0
    }
    if (!prev) this.states.set(taskId, baseState)

    if (runChanged) {
      baseState.openTools = []
      baseState.permissions = []
      baseState.permissionTokens.clear()
      baseState.backgroundWait = undefined
    } else if (meta.group !== 'turn' && !opts?.keepOpenTools) {
      baseState.openTools = []
      baseState.permissions = []
      baseState.permissionTokens.clear()
      baseState.backgroundWait = undefined
    }

    const label = opts?.label?.trim() || meta.label
    const detail = normalizeDetail(opts?.detail)
    const blocker = opts?.blocker === null
      ? undefined
      : (opts?.blocker ? { ...opts.blocker } : undefined)

    const prevStatus = prev && !runChanged ? prev.status : undefined
    const clearReply = opts?.clearReply || meta.group === 'prepare'
    const replyEmittedAt = opts?.replyEmittedAt !== undefined
      ? opts.replyEmittedAt
      : (clearReply ? undefined : prevStatus?.replyEmittedAt)
    const afterReply = opts?.afterReply !== undefined
      ? (opts.afterReply ? true : undefined)
      : (meta.afterReply ? true : undefined)

    if (!fromOverlay && !isOverlayPhase(phase)) {
      baseState.basePhase = {
        phase,
        ...(opts?.label?.trim() ? { label: opts.label.trim() } : {}),
        ...(detail ? { detail } : {}),
        ...(blocker ? { blocker: { ...blocker } } : {}),
        ...(afterReply ? { afterReply: true } : {}),
        ...(replyEmittedAt !== undefined ? { replyEmittedAt } : {})
      }
    }

    if (
      prevStatus
      && prevStatus.phase === phase
      && prevStatus.label === label
      && (prevStatus.detail ?? undefined) === detail
      && sameBlocker(prevStatus.blocker, blocker)
    ) {
      const replyChanged = prevStatus.replyEmittedAt !== replyEmittedAt || prevStatus.afterReply !== afterReply
      baseState.status = {
        ...prevStatus,
        ...(resolvedRunId ? { runId: resolvedRunId } : {}),
        lastActivityAt: Math.max(prevStatus.lastActivityAt, ts),
        ...(replyEmittedAt !== undefined ? { replyEmittedAt } : {}),
        ...(afterReply ? { afterReply: true } : {})
      }
      if (!replyEmittedAt) delete baseState.status.replyEmittedAt
      if (!afterReply) delete baseState.status.afterReply

      if (replyChanged) this.flushPush(taskId, baseState, ts)
      else this.scheduleThrottledPush(taskId, baseState, ts)
      return
    }

    const phaseChanged = !prevStatus || prevStatus.phase !== phase
    const blockerChanged = !prevStatus || !sameBlocker(prevStatus.blocker, blocker)
    let history: RuntimeStageHistoryEntry[] = prevStatus?.history
      ? prevStatus.history.map((entry) => ({ ...entry }))
      : []

    if (phaseChanged) {
      if (history.length > 0 && history[history.length - 1].endedAt === undefined) {
        history[history.length - 1] = { ...history[history.length - 1], endedAt: ts }
      }
      history.push({
        phase,
        group: meta.group,
        label,
        ...(detail ? { detail } : {}),
        startedAt: ts
      })
      if (history.length > HISTORY_LIMIT) {
        history = history.slice(history.length - HISTORY_LIMIT)
      }
    } else if (history.length > 0) {
      const last = history[history.length - 1]
      history[history.length - 1] = {
        ...last,
        label,
        ...(detail ? { detail } : {})
      }
      if (!detail) delete history[history.length - 1].detail
    } else {
      history.push({
        phase,
        group: meta.group,
        label,
        ...(detail ? { detail } : {}),
        startedAt: ts
      })
    }

    const since = phaseChanged ? ts : prevStatus.since
    const lastActivityAt = prevStatus ? Math.max(prevStatus.lastActivityAt, ts) : ts

    baseState.status = {
      ...(resolvedRunId ? { runId: resolvedRunId } : {}),
      phase,
      group: meta.group,
      label,
      ...(detail ? { detail } : {}),
      since,
      lastActivityAt,
      ...(replyEmittedAt !== undefined ? { replyEmittedAt } : {}),
      ...(afterReply ? { afterReply: true } : {}),
      ...(blocker ? { blocker } : {}),
      history
    }

    const shouldImmediatePush = phaseChanged || blockerChanged || phase !== 'streaming'
    if (shouldImmediatePush) {
      this.flushPush(taskId, baseState, ts)
    } else {
      this.scheduleThrottledPush(taskId, baseState, ts)
    }
  }

  private flushPush(taskId: string, state: TaskRuntimeState, ts: number): void {
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer)
      state.throttleTimer = undefined
    }
    state.dirty = false
    state.lastPushAt = ts
    this.onChanged?.(taskId)
  }

  private scheduleThrottledPush(taskId: string, state: TaskRuntimeState, ts: number): void {
    state.dirty = true
    if (state.throttleTimer) return
    const elapsed = state.lastPushAt > 0 ? ts - state.lastPushAt : 0
    const delayMs = state.lastPushAt > 0 && elapsed >= this.throttleMs
      ? this.throttleMs
      : Math.max(50, this.throttleMs - Math.max(0, elapsed))
    const timer = setTimeout(() => {
      const live = this.states.get(taskId)
      if (!live || live !== state || this.disposed) return
      live.throttleTimer = undefined
      if (!live.dirty) return
      live.dirty = false
      live.lastPushAt = this.now()
      this.onChanged?.(taskId)
    }, delayMs)
    timer.unref?.()
    state.throttleTimer = timer
  }
}

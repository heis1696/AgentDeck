// 统一子任务等待原语（纯 Node，零 Electron 依赖）：领队等自己派出的子任务到终态的唯一出口。
// 委派循环等队员子单、只读调查等报告都从这里走，经统一监测器（MonitorManager, enforce）共用同一套轮询、总上限与打断语义：
// - 不设固定时限：子任务没到终态就一直等。子任务真卡死由它自己的回合空转看门狗判成终态，
//   等待方自然被唤醒；等待方另设固定时限只会在子任务仍在正常推进时提前收场（曾有这样一条
//   写死 10 分钟的轮询：到期把「超时」当报告回灌领队，子任务却继续跑完，结果再也送不回）。
// - 总上限只做兜底（waitTotalCapMs，与 CLI 后台任务等待同源）：到点以 capped 结束，由调用方
//   如实告知领队并安排迟到回灌。
// - 归属失效即退：调用方的运行已被替换/取消时以 inactive 结束，不再等、不触发任何回灌。
import type { Task } from '../../shared/types'
import { waitTotalCapMs } from './wait-policy'
import {
  MonitorManager,
  createSystemMonitorClock,
  type MonitorClock,
  type MonitorExit,
  type MonitorHandle,
  type MonitorIdentity
} from './monitor'

/**
 * - settled：在途子任务全部到终局（含查无此单）
 * - woken：调用方的提前唤醒条件成立（如任一终局失败先行回灌）
 * - capped：等待触顶，仍有子任务未到终局
 * - inactive：调用方运行归属已失效
 */
export type ChildWaitExit = 'settled' | 'woken' | 'capped' | 'inactive'

export interface ChildWaitSpec {
  /** 在等的子任务 id（每轮重新读取：调用方的在途清单可能变化） */
  ids: () => string[]
  get: (id: string) => Task | undefined
  /** 是否已到终局；查无此单同样按终局计 */
  isSettled: (task: Task) => boolean
  /** 追加的提前唤醒条件：返回 true 即以 woken 结束 */
  wakeIf?: (ids: string[]) => boolean
  /** 调用方运行归属是否仍有效 */
  active: () => boolean
  /** 在途数量回调：进入等待时带当前数量、数量变化时刷新、等待结束时回 0（挂起态与让出调度槽都挂这里） */
  onWaiting?: (live: number) => void
  /** 节流心跳：供调用方把「仍在等」落到时间线，避免长时间黑盒 */
  onHeartbeat?: (info: { elapsedMs: number; live: Task[] }) => void
}

/** 宿主监测器绑定（组合根/Runner 注入；单测省略时在函数作用域内建局部管理器并随退出释放） */
export interface ChildWaitMonitorBinding {
  manager: MonitorManager
  identity: MonitorIdentity
  targetId: string
  /** 目标子任务的初始运行身份（可选；运行中首次观察到时也会自动绑定到监测记录） */
  targetRunId?: string
  ownerToken?: string
  waitsOn?: string
  /** 是否有下游送达义务（如只读调查迟到回灌）：设为 true 时未送达记录受淘汰保护 */
  deliveryObligation?: boolean
  onOpened?: (monitorId: string) => void
}

export interface ChildWaitTuning {
  pollMs?: number
  totalCapMs?: number
  heartbeatMs?: number
  /** 确定性假时钟注入（仅用于未传外部 manager 时的局部管理器） */
  clock?: MonitorClock
  monitor?: ChildWaitMonitorBinding
}

export const CHILD_WAIT_POLL_MS = 500
export const CHILD_WAIT_HEARTBEAT_MS = 60_000

let waitAttempt = 0

function mapMonitorExit(exit: MonitorExit): ChildWaitExit {
  if (exit === 'settled') return 'settled'
  if (exit === 'woken') return 'woken'
  if (exit === 'capped' || exit === 'idle-expired') return 'capped'
  return 'inactive'
}

/** 等在途子任务到终局；唤醒条件与提前返回见 ChildWaitExit。进入等待后 onWaiting(0) 保证在任意出口恰好回调一次。 */
export async function waitForChildTasks(spec: ChildWaitSpec, tuning: ChildWaitTuning = {}): Promise<ChildWaitExit> {
  const finiteOr = (value: number | undefined, fallback: number): number => (value !== undefined && Number.isFinite(value) ? value : fallback)
  const pollMs = Math.max(1, finiteOr(tuning.pollMs, CHILD_WAIT_POLL_MS))
  const totalCapMs = Math.max(pollMs, finiteOr(tuning.totalCapMs, waitTotalCapMs()))
  const heartbeatMs = Math.max(pollMs, finiteOr(tuning.heartbeatMs, CHILD_WAIT_HEARTBEAT_MS))

  const external = tuning.monitor?.manager
  const useExternal = !!external && external.modeFor('child-task') === 'enforce'
  const manager = useExternal
    ? external
    : new MonitorManager({
        clock: tuning.clock ?? createSystemMonitorClock(),
        hostInstanceId: 'child-wait',
        mode: { default: 'enforce' }
      })
  const ownedLocal = !useExternal
  const attempt = ++waitAttempt
  const identity: MonitorIdentity = tuning.monitor?.identity ?? { taskId: `child-wait:${attempt}` }
  const targetId = tuning.monitor?.targetId ?? `child-wait:${attempt}`

  let enteredWait = false
  let liveCount = 0
  let lastLive: Task[] = []
  let waitingNotified = false
  let waitingReleased = false
  let hasCallbackError = false
  let callbackError: unknown
  let handle: MonitorHandle | undefined
  const captureError = (error: unknown) => {
    if (hasCallbackError) return
    hasCallbackError = true
    callbackError = error
    handle?.release('disposed')
  }
  const releaseWaitingOnce = (suppressThrow = false) => {
    if (!waitingNotified || waitingReleased) return
    waitingReleased = true
    if (suppressThrow) {
      try { spec.onWaiting?.(0) } catch {}
    } else {
      spec.onWaiting?.(0)
    }
  }

  const summarizeSettled = (ids: string[]): { outcome: 'succeeded' | 'failed' | 'lost'; targetRunId?: string } => {
    if (ids.length === 1) {
      const only = spec.get(ids[0])
      const outcome = !only ? 'lost' : only.status !== 'done' ? 'failed' : 'succeeded'
      return { outcome, ...(ids[0] === targetId && only?.runId ? { targetRunId: only.runId } : {}) }
    }
    if (!ids.length) return { outcome: 'succeeded' }
    const tasks = ids.map((id) => spec.get(id))
    if (tasks.every((task) => !task)) return { outcome: 'lost' }
    return { outcome: tasks.every((task) => task?.status === 'done') ? 'succeeded' : 'failed' }
  }

  const read = () => {
    if (hasCallbackError) return { callerActive: false }
    try {
      // 入口与每轮轮询同一裁决顺序：inactive → settled → woken → capped（入口不查 wakeIf，与既有契约一致）
      if (!spec.active()) return { callerActive: false }
      const ids = spec.ids()
      const live = ids.flatMap((id) => {
        const task = spec.get(id)
        return task && !spec.isSettled(task) ? [task] : []
      })
      // 仅当监测目标就是这唯一子单（ids[0] === targetId，如只读调查）时才绑定目标 runId；
      // 委派批量等待（delegate-wait / delegate-tail）不把单个子单 runId 绑到批次监测上，避免单个队员自动重试误触发 superseded
      const singleRunId = ids.length === 1 && ids[0] === targetId ? (live[0]?.runId ?? spec.get(ids[0])?.runId) : undefined
      lastLive = live
      if (!enteredWait) {
        liveCount = live.length
        if (!live.length) return { callerActive: true, settled: true, ...summarizeSettled(ids) }
        return { callerActive: true, settled: false, outcome: 'running', ...(singleRunId ? { targetRunId: singleRunId } : {}) }
      }
      // 仅在仍有在途且数量变化时刷新；归零的收口回调统一交给 finally，避免 0 被回调两次
      if (live.length > 0 && live.length !== liveCount) {
        liveCount = live.length
        spec.onWaiting?.(live.length)
      } else {
        liveCount = live.length
      }
      if (!live.length) return { callerActive: true, settled: true, ...summarizeSettled(ids) }
      if (spec.wakeIf?.(ids)) return { callerActive: true, settled: false, outcome: 'running', wake: 'wake-condition' as const, ...(singleRunId ? { targetRunId: singleRunId } : {}) }
      return { callerActive: true, settled: false, outcome: 'running', ...(singleRunId ? { targetRunId: singleRunId } : {}) }
    } catch (error) {
      captureError(error)
      return { callerActive: false }
    }
  }

  handle = manager.open({
    kind: 'child-task',
    identity,
    target: { type: 'child-task', id: targetId, attempt, ...(tuning.monitor?.targetRunId ? { runId: tuning.monitor.targetRunId } : {}) },
    ownerToken: tuning.monitor?.ownerToken,
    waitsOn: tuning.monitor?.waitsOn,
    deliveryObligation: tuning.monitor?.deliveryObligation,
    authority: 'owner',
    budgets: {
      totalMs: totalCapMs,
      pollMs,
      ...(spec.onHeartbeat ? { heartbeatMs } : {})
    },
    read,
    onHeartbeat: spec.onHeartbeat
      ? (snap) => {
          try {
            spec.onHeartbeat?.({
              elapsedMs: Math.max(0, (snap.lastReportedAt ?? snap.startedAt) - snap.startedAt),
              live: lastLive
            })
          } catch (error) {
            captureError(error)
          }
        }
      : undefined
  })
  if (!handle) {
    if (ownedLocal) manager.dispose('disposed')
    if (hasCallbackError) throw callbackError
    return 'inactive'
  }

  let exitingWithError = false
  try {
    if (hasCallbackError) throw callbackError
    // H6：仅当真正挂载在宿主外部管理器时回传 monitorId，绝不把随函数销毁的局部 fallback ID 泄漏给宿主领证通道
    if (useExternal) tuning.monitor?.onOpened?.(handle.monitorId)
    // 入口即 inactive 或全部终态：不进入等待、不回调 onWaiting（保持契约）
    const initial = handle.snapshot().end
    if (initial) return mapMonitorExit(initial.exit)
    enteredWait = true
    // H4：调用首次 onWaiting(liveCount) 前即登记归零责任，即使首次 onWaiting 部分生效后抛错也保证 finally 归槽
    waitingNotified = true
    spec.onWaiting?.(liveCount)
    const end = await handle.ended
    if (hasCallbackError) throw callbackError
    return mapMonitorExit(end.exit)
  } catch (error) {
    exitingWithError = true
    throw error
  } finally {
    handle.release('disposed')
    releaseWaitingOnce(exitingWithError)
    if (ownedLocal) manager.dispose('disposed')
  }
}

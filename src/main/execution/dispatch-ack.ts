// 派单快答竞速（领队 MCP 派单工具调用的应答窗口）：纯 Node、经统一监测器（MonitorManager, enforce）裁决快答窗口。
import {
  MonitorManager,
  createSystemMonitorClock,
  type MonitorClock,
  type MonitorIdentity
} from './monitor'

/** 快答窗口（ms）：建单超过它仍未完成时，先回「已受理·建单中」，而不是让工具调用继续挂着 */
export const DISPATCH_ACK_WINDOW_MS = 8_000
let ackWindowMs = DISPATCH_ACK_WINDOW_MS
let ackAttempt = 0

export interface DispatchAckMonitorOptions {
  manager?: MonitorManager
  identity?: MonitorIdentity
  targetId?: string
  ownerToken?: string
  clock?: MonitorClock
  onOpened?: (monitorId: string) => void
}

/** 测试注入：缩短快答窗口，让冒烟不必真等 8 秒（生产代码不调用） */
export function setDispatchAckWindowForTest(ms: number): void {
  ackWindowMs = ms
}

/**
 * 领队派单工具调用的快答竞速。
 *
 * 建单（worktree 建树 + 领队基线回放）耗时与仓库规模成正比，大仓冷建树可达数分钟；工具调用若
 * 同步等它，必然撞上 MCP 客户端的请求超时——领队拿到超时报错后误判失败并收场，子单建出来时
 * 领队已不归属而被撤销（现场只剩一棵建好的 worktree）。
 *
 * 窗口内建完 → 原样返回（子单，或具名拒单的 null）；超窗仍未决 → 监测器以 capped 结束快答窗口并返回
 * undefined，绝不取消仍在执行的建单工作（在途登记保证回合末收编会等它；建单事后完成按原监测记录记为迟到终态）。
 * 建单异常原样抛出，语义不变。
 */
export function raceDispatchAck<T>(
  execution: Promise<T>,
  windowMs: number = ackWindowMs,
  options: DispatchAckMonitorOptions = {}
): Promise<T | undefined> {
  const external = options.manager
  const useExternal = !!external && external.modeFor('dispatch-ack') === 'enforce'
  const manager = useExternal
    ? external
    : new MonitorManager({
        clock: options.clock ?? createSystemMonitorClock({ unref: true }),
        hostInstanceId: 'dispatch-ack',
        mode: { default: 'enforce' }
      })
  const ownedLocal = !useExternal
  const attempt = ++ackAttempt
  const identity: MonitorIdentity = options.identity ?? { taskId: `dispatch-ack:${attempt}` }
  const targetId = options.targetId ?? `dispatch-ack:${attempt}`
  const handle = manager.open({
    kind: 'dispatch-ack',
    identity,
    target: { type: 'dispatch-ack', id: targetId, attempt },
    ownerToken: options.ownerToken,
    authority: 'owner',
    // M3：零窗口（windowMs=0）也须经调度器宏任务触发，确保已兑现/已拒绝的 execution 按既有 Promise 回调顺序胜出
    deferInitialBudgets: true,
    budgets: { totalMs: Number.isFinite(windowMs) ? Math.max(0, windowMs) : 0 }
  })
  if (!handle) {
    if (ownedLocal) manager.dispose('disposed')
    return Promise.resolve(undefined)
  }
  try {
    if (useExternal || !external) options.onOpened?.(handle.monitorId)
  } catch (error) {
    handle.release('disposed')
    if (ownedLocal) manager.dispose('disposed')
    return Promise.reject(error)
  }

  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      if (ownedLocal) manager.dispose('disposed')
    }
    execution.then(
      (value) => {
        manager.settleTarget(handle.monitorId, 'succeeded')
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        manager.settleTarget(handle.monitorId, 'failed')
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }
    )
    handle.ended.then((end) => {
      // settled 表示上方 execution 在窗口内先完成，由 execution 的回调按原值或原异常决议；
      // 其余出口（capped / released / inactive）只结束快答窗口，绝不取消 execution
      if (settled || end.exit === 'settled') return
      settled = true
      cleanup()
      resolve(undefined)
    })
  })
}

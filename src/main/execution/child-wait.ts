// 统一子任务等待原语（纯 Node，零 Electron 依赖）：领队等自己派出的子任务到终态的唯一出口。
// 委派循环等队员子单、只读调查等报告都从这里走，共用同一套轮询、总上限与打断语义：
// - 不设固定时限：子任务没到终态就一直等。子任务真卡死由它自己的回合空转看门狗判成终态，
//   等待方自然被唤醒；等待方另设固定时限只会在子任务仍在正常推进时提前收场（曾有这样一条
//   写死 10 分钟的轮询：到期把「超时」当报告回灌领队，子任务却继续跑完，结果再也送不回）。
// - 总上限只做兜底（waitTotalCapMs，与 CLI 后台任务等待同源）：到点以 capped 结束，由调用方
//   如实告知领队并安排迟到回灌。
// - 归属失效即退：调用方的运行已被替换/取消时以 inactive 结束，不再等、不触发任何回灌。
import type { Task } from '../../shared/types'
import { waitTotalCapMs } from './wait-policy'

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

export interface ChildWaitTuning {
  pollMs?: number
  totalCapMs?: number
  heartbeatMs?: number
}

export const CHILD_WAIT_POLL_MS = 500
export const CHILD_WAIT_HEARTBEAT_MS = 60_000

/** 等在途子任务到终局；唤醒条件与提前返回见 ChildWaitExit。onWaiting(0) 保证在任意出口回调。 */
export async function waitForChildTasks(spec: ChildWaitSpec, tuning: ChildWaitTuning = {}): Promise<ChildWaitExit> {
  const pollMs = Math.max(1, tuning.pollMs ?? CHILD_WAIT_POLL_MS)
  const totalCapMs = Math.max(pollMs, tuning.totalCapMs ?? waitTotalCapMs())
  const heartbeatMs = Math.max(pollMs, tuning.heartbeatMs ?? CHILD_WAIT_HEARTBEAT_MS)
  // 单调时钟：系统时间回拨不会把等待拉长，心跳的已等时长也不会倒退
  const startedAt = performance.now()
  const snapshot = () => {
    const ids = spec.ids()
    const live = ids.flatMap((id) => {
      const task = spec.get(id)
      return task && !spec.isSettled(task) ? [task] : []
    })
    return { ids, live }
  }
  // 入口与每轮轮询同一裁决顺序：inactive → settled → woken → capped
  if (!spec.active()) return 'inactive'
  let { live } = snapshot()
  if (!live.length) return 'settled'
  let lastHeartbeatAt = startedAt
  try {
    spec.onWaiting?.(live.length)
    for (;;) {
      await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
      if (!spec.active()) return 'inactive'
      const { ids, live: next } = snapshot()
      // 仅在仍有在途且数量变化时刷新；归零的收口回调统一交给 finally，避免 0 被回调两次
      if (next.length && next.length !== live.length) spec.onWaiting?.(next.length)
      live = next
      if (!live.length) return 'settled'
      if (spec.wakeIf?.(ids)) return 'woken'
      const now = performance.now()
      if (now - startedAt >= totalCapMs) return 'capped'
      if (spec.onHeartbeat && now - lastHeartbeatAt >= heartbeatMs) {
        lastHeartbeatAt = now
        spec.onHeartbeat({ elapsedMs: now - startedAt, live })
      }
    }
  } finally {
    spec.onWaiting?.(0)
  }
}

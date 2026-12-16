// 跨后端共享的后台任务等待原语（纯 Node，零 Electron 依赖）：
// - 统一时间预算（续命心跳 / 静默孤儿自动收尾上限 / 有进展总上限 / 竞态宽限窗）
// - 通用后台任务台账与进展感知（区分「持续产生输出的长跑任务」与「零输出死循环孤儿进程」）
// - 生成面向 UI 的 TaskBackgroundWait 快照（供 TaskDetail / WorkerPane 实时展示与一键跳过等待）
import type { BackgroundTaskItem, BackgroundTaskKind, MonitorEventFileClue, MonitorEventLiveness, MonitorEventProgress, TaskBackgroundWait } from '../../shared/types'
import {
  bgQueryPollMs,
  bgQuietMs,
  bgStaleCapMs,
  openBackgroundWaitMonitor
} from '../execution/background-wait-monitor'
import { waitTotalCapMs } from '../execution/wait-policy'
import type { BackgroundWaitController, BackgroundWaitMonitorRequest } from './types'

/** 等待期看门狗续命间隔：runner 空转看门狗默认 10 分钟无信号即杀，20 秒续命绰绰有余 */
export function bgKeepaliveMs(): number {
  const env = Number(process.env.AGENTDECK_BG_KEEPALIVE_MS)
  return Number.isFinite(env) && env > 0 ? env : 20_000
}

/** 有进展时的等待总上限：默认 4 小时；到点输出 capped（结果保持未确认），绝不伪造 ok:true。
 *  数值与领队等子任务共用 execution/wait-policy（同一兜底口径，不各写一份）。 */
export const bgWaitCapMs = waitTotalCapMs

/** 静默/停滞/主动查询时间预算与统一监测挂接均收口在 execution/background-wait-monitor（唯一裁决者） */
export { bgQueryPollMs, bgQuietMs, bgStaleCapMs }

/**
 * 独立适配器直跑（未注入宿主 onBackgroundWaitStart 时，如离线冒烟/单测）的后台等待监测入口。
 * 与宿主 BackgroundTaskObserver 共享同一套 openBackgroundWaitMonitor / MonitorManager 裁决逻辑，
 * 适配器不持有任何 MonitorManager 实例且绝不保留第二套静默/总上限定时器。
 */
export function attachBackgroundWaitMonitor(request: BackgroundWaitMonitorRequest): BackgroundWaitController {
  return openBackgroundWaitMonitor(request)
}

/**
 * 回合结束瞬间后台任务刚完成的竞态宽限窗（默认 1500ms，AGENTDECK_BG_CALLBACK_GRACE_MS 可覆盖）。
 * 若某后台任务在回合终态前极短窗口内进入终态且之后无新工具活动，CLI 的回调回合可能已在排队、
 * 将在几十到几百毫秒内触发 turn.started；短等片刻即可无缝接住回调，又不拖慢正常结束。
 */
export function bgCallbackGraceMs(): number {
  const env = Number(process.env.AGENTDECK_BG_CALLBACK_GRACE_MS)
  return Number.isFinite(env) && env >= 0 ? env : 1_500
}

/**
 * 等待态中最后一个后台任务移除后等待 CLI 发起回调回合的宽限窗（默认 5000ms，
 * AGENTDECK_BG_DRAIN_GRACE_MS 可覆盖）。正常情况下 CLI 在完成事件后几十毫秒内就发回调回合；
 * 若该任务是被取消/通知被抑制而不再触发回调，到点即自动按已有回复收尾，避免空等数小时。
 */
export function bgDrainGraceMs(): number {
  const env = Number(process.env.AGENTDECK_BG_DRAIN_GRACE_MS)
  return Number.isFinite(env) && env >= 0 ? env : 5_000
}

/** 格式化等待时长文案（用于超时/收尾状态行） */
export function formatBgDuration(ms: number): string {
  if (ms >= 60 * 60 * 1000) {
    const hours = Math.round((ms / (60 * 60 * 1000)) * 10) / 10
    return `${hours} 小时`
  }
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} 分钟`
  return `${Math.max(1, Math.round(ms / 1000))} 秒`
}

export interface BackgroundTaskRecord {
  taskId: string
  label: string
  kind?: BackgroundTaskKind
  toolName?: string
  command?: string
  startedAt: number
  lastActivityAt: number
  outputBytes?: number
  outputSignature?: string
  cancellable?: boolean
  /** 输出文件路径线索（M3）：文件线索不等于进程存活 */
  outputPath?: string
  /** 观察侧存活轴投影（M3）：alive/dead/unknown */
  liveness?: MonitorEventLiveness
  /** 重启对账后的孤儿未知态标记（M3）：与 fileClue 配合展示 */
  orphaned?: boolean
  fileClue?: MonitorEventFileClue
}

export interface BackgroundWaitSnapshotOptions {
  since: number
  tasks: readonly BackgroundTaskRecord[]
  canCompleteNow: boolean
  /** 等待阶段（M3）：in-turn/orphaned 强制 canCompleteNow=false（回合内与未知态不可一键跳过） */
  phase?: TaskBackgroundWait['phase']
  /** M4 进展轴投影：advancing / quiet / stalled */
  progress?: MonitorEventProgress
}

/** 把当前活跃后台任务台账投影为推给 UI 的不可变等待快照（空列表返回 null）。
 *  缺省可选字段一律不写入键：既有调用方输出逐字段不变。 */
export function buildBackgroundWaitSnapshot(opts: BackgroundWaitSnapshotOptions): TaskBackgroundWait | null {
  if (!opts.tasks.length) return null
  let lastActivityAt = opts.since
  const items: BackgroundTaskItem[] = opts.tasks.map((task) => {
    if (task.lastActivityAt > lastActivityAt) lastActivityAt = task.lastActivityAt
    return {
      taskId: task.taskId,
      label: task.label,
      ...(task.kind ? { kind: task.kind } : {}),
      ...(task.toolName ? { toolName: task.toolName } : {}),
      ...(task.command ? { command: task.command.slice(0, 240) } : {}),
      startedAt: task.startedAt,
      lastActivityAt: task.lastActivityAt,
      ...(task.outputBytes !== undefined ? { outputBytes: task.outputBytes } : {}),
      ...(task.cancellable !== undefined ? { cancellable: task.cancellable } : {}),
      ...(task.outputPath ? { outputPath: task.outputPath } : {}),
      ...(task.liveness ? { liveness: task.liveness } : {}),
      ...(task.orphaned ? { orphaned: true } : {}),
      ...(task.fileClue ? { fileClue: task.fileClue } : {})
    }
  })
  return {
    since: opts.since,
    tasks: items,
    lastActivityAt,
    canCompleteNow: opts.phase === 'in-turn' || opts.phase === 'orphaned' ? false : opts.canCompleteNow,
    ...(opts.phase ? { phase: opts.phase } : {}),
    ...(opts.progress ? { progress: opts.progress } : {})
  }
}

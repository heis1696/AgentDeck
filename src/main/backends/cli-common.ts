// 一次性 CLI 进程的公共基座：spawn + JSONL 行解析 + 看门狗 + 进程清理
// 适用于 claude / codex / opencode（zcode 是常驻服务，单独实现）
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { TaskEvent, ToolEditMeta } from '../../shared/types'
import { openTurnSettleMonitor, type TurnSettleController } from '../execution/turn-settle-monitor'
import type { MonitorClock, MonitorIdentity, MonitorManager } from '../execution/monitor'
import type { TurnMonitorController, TurnMonitorRequest } from './types'
import { watchRpcExit } from './rpc-drain'
import { guardProcess } from '../platform/process-guard'

export type JsonPrimitive = string | number | boolean | null
/** Parsed JSON is intentionally unknown at the transport boundary; adapters validate fields. */
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }
export type JsonObject = { [key: string]: JsonValue }

export function isJsonObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 解析后端子进程的真实工作目录：
 * - 有显式 workdir 时原样返回；
 * - TaskStore 提供跨重启稳定的任务目录。直接调用后端未指定目录时单独创建临时目录。
 */
export function resolveBackendCwd(workdir?: string): string {
  const trimmed = workdir?.trim() ?? ''
  if (trimmed) return trimmed
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agentdeck-no-workspace-'))
}

export interface KillProcessResult {
  ok: boolean
  code?: number | null
  error?: string
}

/** Kill a CLI and every tool process it spawned, returning when the kill
 * request has completed. The bounded wait keeps shutdown observable without
 * hanging forever on a provider that ignores termination. */
const processTreeKills = new WeakMap<ChildProcess, Promise<KillProcessResult>>()

export function killProcessTree(child: ChildProcess): Promise<KillProcessResult> {
  const existing = processTreeKills.get(child)
  if (existing) return existing
  const pending = new Promise<KillProcessResult>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let killer: ChildProcess | undefined
    let childClosed = false
    let killCompleted = true
    let killError: KillProcessResult | undefined
    const finish = (result: KillProcessResult) => {
      if (settled) return
      settled = true
      // 杀失败但根进程已可验证地退出（exitCode/signalCode 已落）：无可杀即已杀灭。
      // 一次性 CLI 的回合结果先于进程退出到达，紧接的终止会让 taskkill 撞上
      // 「进程刚死」窗口（实战 128/255 均见）；根已死时 /T 也够不着任何后代，
      // 报失败只会让会议停止收不了口，不带来任何额外清理。
      const rootGone = child.exitCode !== null || child.signalCode !== null
      if (timer) clearTimeout(timer)
      child.removeListener('close', onClose)
      child.removeListener('error', onError)
      killer?.removeListener('error', onError)
      killer?.removeListener('close', onKillClose)
      resolve(!result.ok && rootGone ? { ok: true, code: child.exitCode } : result)
    }
    const complete = () => {
      if (childClosed && killCompleted) finish(killError ?? { ok: true, code: child.exitCode })
    }
    const onClose = () => { childClosed = true; complete() }
    const onKillClose = (code: number | null) => {
      if (code !== 0) killError = { ok: false, code, error: `taskkill exited ${code}` }
      killCompleted = true
      complete()
    }
    const onError = (error: Error) => finish({ ok: false, error: error.message })
    const exited = child.exitCode !== null || child.signalCode !== null
    if (exited) {
      killCompleted = true
      if ((!child.stdin || child.stdin.destroyed) && (!child.stdout || child.stdout.destroyed) && (!child.stderr || child.stderr.destroyed)) {
        finish({ ok: true, code: child.exitCode })
        return
      }
    }
    timer = setTimeout(() => finish(killError ?? { ok: false, error: 'process kill timed out' }), 2_000)
    child.once('close', onClose)
    child.once('error', onError)
    try {
      if (exited) return
      if (process.platform === 'win32' && child.pid) {
        killCompleted = false
        killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('error', onError)
        killer.once('close', onKillClose)
      } else if (!child.killed && !child.kill('SIGKILL')) {
        finish({ ok: false, error: 'process kill was rejected' })
      }
    } catch (error) {
      finish({ ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  })
  processTreeKills.set(child, pending)
  void pending.then((result) => {
    if (!result.ok && processTreeKills.get(child) === pending) processTreeKills.delete(child)
  })
  return pending
}

export function jsonObject(value: unknown): JsonObject {
  return isJsonObject(value) ? value : {}
}

export function jsonString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

export function jsonNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export interface CliJsonlRunner {
  child: ChildProcess
  /** 进程退出（含被杀）；stderrTail 供错误信息 */
  exited: Promise<{
    code: number | null
    signal?: NodeJS.Signals | null
    stderrTail: string
    timedOut?: boolean
    drainTimedOut?: boolean
    stdoutBytes: number
    lineCount: number
    parseErrors: number
    callbackErrors: number
    callbackErrorTail?: string
  }>
  kill: () => Promise<KillProcessResult>
  /** M4 I06/I07：解除本回合对子进程的观察与空闲看门狗且绝不杀进程树（后台等待触顶或监测降级时保留在跑后台子进程） */
  detach: () => void
  /** 当前 runner 是否已进入脱离态（已脱离的进程不得再被回合清理误杀） */
  isDetached: () => boolean
  /** 刷新进程级空闲超时定时器（适配器在明确等待后台任务回调时续命，避免 10 分钟静默看门狗误杀） */
  touchIdle: () => void
  /** M6：暂停/恢复一次性 CLI 进程的空转监测（进入 post-turn 后台等待时冻结进程看门狗，把唯一裁决权让给 background-task 监测器） */
  pauseIdle: () => void
  resumeIdle: () => void
}

/** 可执行路径等值判定：win32 路径大小写不敏感，同一可执行文件的别名写法（大小写
 *  差异）必须判等——否则 command 以别名写法登记时漏判「command 即 electron 本体」，
 *  漏打 ELECTRON_RUN_AS_NODE 兜底、打包版把自己再启动一遍。大小写敏感平台（posix
 *  文件名大小写即身份）精确比较。 */
export function sameExecutablePath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left)
  const resolvedRight = path.resolve(right)
  return process.platform === 'win32' ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase() : resolvedLeft === resolvedRight
}

export function cliExecutionEnv(command: string, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  if (process.versions.electron && sameExecutablePath(command, process.execPath)) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** 归一化任务归属标识：仅非空字符串进入进程守护，避免空白串伪装成独立任务额度 */
export function normalizeGuardTaskId(taskId?: string): string | undefined {
  const trimmed = taskId?.trim()
  return trimmed ? trimmed : undefined
}

export function runCliJsonl(opts: {
  command: string
  prefixArgs: string[]
  args: string[]
  cwd: string
  onLine: (obj: unknown, raw: string) => void
  /** Consume side-channel frames before the ordinary line handler and idle monitor. */
  onSideChannel?: (obj: unknown, stopped: boolean) => boolean
  onRaw?: (line: string) => void
  onStderr?: (chunk: string) => void
  onCallbackError?: (source: 'sideChannel' | 'line' | 'raw' | 'stderr', error: unknown) => void
  /** 无输出超时（默认 10 分钟） */
  idleTimeoutMs?: number
  /** 总输出上限（默认 5MB，防退化循环） */
  maxTotalBytes?: number
  /** 附加环境变量（默认继承主进程 env） */
  env?: Record<string, string>
  /** 投喂到子进程 stdin 的载荷（写完即关）。超长 prompt 必须走这里：
   *  argv 版在 Windows 撞 CreateProcess 32767 字符命令行上限（spawn ENAMETOOLONG）。 */
  stdin?: string
  /** M6：优先复用回合事件通道的宿主 MonitorManager 挂载入口；未提供时再看 monitorManager 或作用域局部管理器 */
  onTurnMonitorStart?: (request: TurnMonitorRequest) => TurnMonitorController | undefined
  /** M6：可选注入宿主唯一 MonitorManager 与身份/时钟（未提供时使用作用域局部 MonitorManager 并在退出/脱离时 dispose） */
  monitorManager?: MonitorManager
  monitorIdentity?: MonitorIdentity
  monitorTargetId?: string
  clock?: MonitorClock
  /** 显式任务归属：供 Windows 进程守护按 taskId 匹配对应内存预算；非任务进程不传 */
  taskId?: string
}): CliJsonlRunner {
  // 兜底场景 command = process.execPath（electron 充当 node，见 cli-locator）：
  // 不带 ELECTRON_RUN_AS_NODE 打包版会忽略脚本参数把自己再启动一遍
  const env = cliExecutionEnv(opts.command, opts.env)
  let child: ChildProcess
  try {
    child = spawn(opts.command, [...opts.prefixArgs, ...opts.args], {
      cwd: opts.cwd,
      env,
      stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    guardProcess(child, opts.cwd, normalizeGuardTaskId(opts.taskId))
  } catch (error) {
    // Windows 的 ENAMETOOLONG 等是 spawn 同步抛出（不走 error 事件）：折算成已退出的
    // stub runner，错误统一走 exited 通道——调用方的 onSpawn/onLaunch 与清理照常成立，
    // 不会因为 spawn 抛错而零 kill 句柄（DeepSeek 扫雷 P0）
    const message = error instanceof Error ? error.message : String(error)
    const stub = Object.assign(new EventEmitter(), {
      pid: undefined, exitCode: -1, signalCode: null, killed: false,
      stdin: null, stdout: null, stderr: null,
      kill() { return true }
    }) as unknown as ChildProcess
    return {
      child: stub,
      exited: Promise.resolve({ code: -1, signal: null, stderrTail: message, stdoutBytes: 0, lineCount: 0, parseErrors: 0, callbackErrors: 0 }),
      kill: () => Promise.resolve({ ok: true, code: -1 }),
      detach: () => {},
      isDetached: () => false,
      touchIdle: () => {},
      pauseIdle: () => {},
      resumeIdle: () => {}
    }
  }
  if (opts.stdin !== undefined && child.stdin) {
    // CLI 早退时 stdin 端会断（EPIPE）：错误吞掉——进程退出/看门狗路径已能给出具名失败
    child.stdin.on('error', () => {})
    child.stdin.end(opts.stdin)
  }
  let stderrTail = ''
  let total = 0
  let buffer = ''
  let killed = false
  let detached = false
  let settledExit = false
  let timedOut = false
  let lastStderrHeartbeat = 0
  let lineCount = 0
  let parseErrors = 0
  let callbackErrors = 0
  let callbackErrorTail = ''
  const recordCallbackError = (source: 'sideChannel' | 'line' | 'raw' | 'stderr', error: unknown) => {
    callbackErrors++
    const detail = error instanceof Error ? (error.stack || error.message) : String(error)
    callbackErrorTail = `${callbackErrorTail ? callbackErrorTail + '\n' : ''}[${source}] ${detail}`.slice(-1500)
    console.error(`[cli-common] ${source} callback failed`, error)
    try {
      opts.onCallbackError?.(source, error)
    } catch (hookError) {
      console.error('[cli-common] onCallbackError hook failed', hookError)
    }
  }
  let killPromise: Promise<KillProcessResult> | undefined
  let idleMonitor: TurnSettleController | TurnMonitorController | undefined
  let monitorClosed = false
  const finishIdleMonitor = (outcome: 'settled' | 'released', releaseReason: 'superseded' | 'user-stop' | 'shutdown' | 'disposed' = 'disposed') => {
    monitorClosed = true
    const mon = idleMonitor
    idleMonitor = undefined
    mon?.finish(outcome, releaseReason)
  }
  /** 杀整棵进程树：CLI 会再起自己的子进程（shell/工具进程），只 kill 直接子进程会留下
   *  继续打 API 的孤儿（429 残留来源之一）。Windows 用 taskkill /T /F 走 PID 树。 */
  const killTree = (releaseReason: 'user-stop' | 'disposed' = 'user-stop') => {
    killed = true
    finishIdleMonitor('released', releaseReason)
    if (!killPromise) {
      const pending = killProcessTree(child)
      killPromise = pending
      void pending.then((result) => {
        if (!result.ok && killPromise === pending) killPromise = undefined
      })
    }
    return killPromise
  }
  const idleTimeoutMs = opts.idleTimeoutMs ?? 10 * 60 * 1000
  // M6 回合层交权：一次性 CLI 无输出空转超时统一由 MonitorManager('turn') 驱动，零手写 setTimeout 双裁决者
  const turnMonitorReq: TurnMonitorRequest = {
    scope: 'cli-jsonl',
    idleMs: idleTimeoutMs,
    onTimeout: () => {
      if (detached || killed) return
      timedOut = true
      void killTree('disposed')
    },
    onReleased: (reason) => {
      if (reason === 'shutdown' || detached || killed) return
      void killTree('disposed')
    }
  }
  const openedMonitor = opts.onTurnMonitorStart?.(turnMonitorReq) ?? openTurnSettleMonitor(turnMonitorReq, {
    manager: opts.monitorManager,
    identity: opts.monitorIdentity,
    targetId: opts.monitorTargetId ? `cli:${opts.monitorTargetId}` : undefined,
    clock: opts.clock,
    hostInstanceId: 'cli-jsonl'
  })
  if (!monitorClosed && !detached && !killed) idleMonitor = openedMonitor

  const dispatchLine = (line: string, trackActivity = false) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      lineCount++
      if (trackActivity && !killed) idleMonitor?.noteActivity('attributed-message')
      parseErrors++
      try {
        opts.onRaw?.(line)
      } catch (err) {
        recordCallbackError('raw', err)
      }
      return
    }
    if (opts.onSideChannel) {
      try {
        if (opts.onSideChannel(parsed, killed)) return
      } catch (err) {
        // sideChannel 异常不得伪装成 JSON 解析错误，也不得二次投递给 onLine/onRaw 或续命看门狗
        recordCallbackError('sideChannel', err)
        return
      }
    }
    lineCount++
    if (trackActivity && !killed) idleMonitor?.noteActivity('attributed-message')
    try {
      opts.onLine(parsed, line)
    } catch (err) {
      recordCallbackError('line', err)
    }
  }
  child.stdout!.on('error', () => {})
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    if (detached || settledExit) return
    if (killed) finishIdleMonitor('released', 'disposed')
    else if (!opts.onSideChannel) idleMonitor?.noteActivity('attributed-message')
    total += Buffer.byteLength(chunk)
    if (total > (opts.maxTotalBytes ?? 5 * 1024 * 1024)) {
      void killTree('disposed')
      return
    }
    buffer += chunk
    let idx: number
    while (!detached && !settledExit && (idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      dispatchLine(line, !!opts.onSideChannel)
    }
  })
  child.stdout!.once('end', () => {
    if (detached || settledExit) return
    const trailing = buffer.trim()
    buffer = ''
    if (trailing) dispatchLine(trailing, !!opts.onSideChannel)
  })
  child.stderr!.on('error', () => {})
  child.stderr!.setEncoding('utf8')
  child.stderr!.on('data', (chunk: string) => {
    if (detached || settledExit) return
    if (!killed) idleMonitor?.noteActivity('attributed-message')
    stderrTail = (stderrTail + chunk).slice(-1500)
    const now = Date.now()
    const heartbeatInterval = Math.min(1000, idleTimeoutMs / 10)
    if (now - lastStderrHeartbeat >= heartbeatInterval) {
      lastStderrHeartbeat = now
      try {
        opts.onStderr?.(chunk)
      } catch (err) {
        recordCallbackError('stderr', err)
      }
    }
  })

  const exited = new Promise<CliJsonlRunner['exited'] extends Promise<infer T> ? T : never>((resolve) => {
    const settle = (code: number | null, signal: NodeJS.Signals | null, drainTimedOut: boolean, errText?: string) => {
      if (settledExit) return
      settledExit = true
      finishIdleMonitor(errText ? 'released' : 'settled')
      const trailing = detached || errText || (drainTimedOut && !child.stdout?.readableEnded) ? '' : buffer.trim()
      buffer = ''
      if (trailing) dispatchLine(trailing)
      resolve({
        code,
        signal,
        stderrTail: errText ?? (timedOut ? `CLI idle timeout (${idleTimeoutMs}ms)${stderrTail.trim() ? ': ' + stderrTail.trim() : ''}` : stderrTail.trim()),
        ...(errText ? {} : { timedOut }),
        drainTimedOut,
        stdoutBytes: total,
        lineCount,
        parseErrors,
        callbackErrors,
        ...(callbackErrorTail ? { callbackErrorTail: callbackErrorTail.trim() } : {})
      })
    }
    const cancelDrain = watchRpcExit(child, ({ code, signal, drainTimedOut, error }) => {
      settle(code, signal, drainTimedOut, error && String(error))
    })
    // exit 即停空转监测，允许最后一批管道数据在 close 前进入解析器。
    child.once('exit', (code, signal) => {
      finishIdleMonitor('settled')
      if (detached) {
        cancelDrain()
        settle(code, signal, false)
      }
    })
  })

  return {
    child,
    exited,
    kill() {
      return killTree('user-stop')
    },
    detach() {
      if (detached || killed) return
      detached = true
      finishIdleMonitor('released', 'disposed')
      buffer = ''
      try { (child.stdin as { unref?: () => void } | null)?.unref?.() } catch {}
      try { (child.stdout as { unref?: () => void } | null)?.unref?.() } catch {}
      try { (child.stderr as { unref?: () => void } | null)?.unref?.() } catch {}
      try { child.unref?.() } catch {}
    },
    isDetached() {
      return detached
    },
    touchIdle() {
      if (!killed && !detached) idleMonitor?.noteActivity('attributed-message')
    },
    pauseIdle() {
      if (!killed && !detached) idleMonitor?.pause()
    },
    resumeIdle() {
      if (!killed && !detached) idleMonitor?.resume()
    }
  }
}

/** 工具调用事件构造助手 */
export function toolEvent(
  phase: 'started' | 'result',
  name: string,
  data: Record<string, unknown>,
  /** 可选编辑元数据（edit-meta.ts 的 parseEditMeta 产出）：附到 data.edit 供渲染层做 file +N -M 角标 */
  edit?: ToolEditMeta | null
): Omit<TaskEvent, 'seq' | 'ts'> {
  return { kind: 'tool', text: name, data: { phase, ...data, ...(edit ? { edit } : {}) } }
}

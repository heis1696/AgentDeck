// 委派侧 git 执行入口 runGit：进程树击杀与停写确认、进度解析、超时执行、锁冲突重试。
// 与 Git 工作台 runGitStream 共用的零件在 ./process，两边有意不同之处也写在那里。
import { spawn, execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { repoProbeEnv, taskkillTree, TREE_KILL_CLOSE_GRACE_MS, TREE_KILL_DEADLINE_MS } from './process'
import { openWorktreeBuildMonitor } from '../execution/worktree-build-monitor'
import type {
  WorktreeBuildMonitorContext,
  WorktreeBuildController,
  WorktreeBuildAbortDecision
} from '../execution/worktree-build-monitor'

export { gitPerfArgs, readOnlyGitEnv, repoProbeEnv } from './process'

export interface GitCheckoutProgress {
  percent: number
  done: number
  total: number
  phase?: string
}

export interface GitProgressWatchOptions {
  /** 收到单调推进的 git 进度输出时，允许延期到的绝对上限（ms，必须 >= timeout） */
  maxTimeoutMs: number
  /** 超过基础超时后，连续多久没有任何新进度推进即判卡死并击杀（ms） */
  stallTimeoutMs: number
  /** 可选进度回调（仅在进度单调推进时触发） */
  onProgress?: (progress: GitCheckoutProgress) => void
  /** true = 固定硬超时（不允许单调进度顺延超过基础超时），仍走统一监测器 */
  fixedTimeout?: boolean
  /** 可选统一监测上下文（独立调用 runGit 时传入） */
  monitor?: WorktreeBuildMonitorContext
  /** 可选外部持有的唯一 WorktreeBuildController（多步建树复用单一 owner，零双裁决者） */
  controller?: WorktreeBuildController
  /** 可选检出阶段描述（进入阶段 2「检出中」时展示） */
  phaseLabel?: string
}

export interface GitCommandResult {
  ok: boolean
  stdout: string
  stderr: string
  code: number | null
  /** 超时击杀特征（execFile 的 killed/SIGTERM，或树杀通道的超时裁决触发）。
   *  调用方（createWorktree 等）凭它判失败，绝不允许落入「目录像合法就当成功」的容错。 */
  timedOut?: boolean
  /** 非超时中止（调用方取消 / 运行归属失效 / 模式降级或关机释放） */
  aborted?: boolean
  /** 中止原因码（来自统一监测器 MonitorReasonCode） */
  abortReason?: string
  /** 超时/中止路径触发进程树击杀后，是否已确认整树终止且子进程关闭（false = 未确认停写，严禁清理/逐出/写回落） */
  treeKillConfirmed?: boolean
  /** beforeAttempt 代际/归属前置守卫拦截原因（命中时零后续 Git spawn，调用方立即停止重试并保留现场） */
  guardBlocked?: string
  /** 启用 progressWatch 时最后观测到的单调检出进度（供超时诊断与日志展示） */
  lastProgress?: GitCheckoutProgress
  /** 树杀通道实际耗时（ms；包含进度延期后的真实等待时长） */
  elapsedMs?: number
}
export const AGENT_GIT_IDENTITY = ['-c', 'user.useConfigOnly=true'] as const

/** POSIX 进程组 SIGTERM 到 SIGKILL 升级宽限：严格小于总 deadline，确保升级击杀先于 deadline 执行 */
const POSIX_SIGTERM_GRACE_MS = Math.min(1000, Math.floor(TREE_KILL_DEADLINE_MS / 2))

interface TreeKillOutcome {
  /** true = 已确认整树进程终止；false = 树杀失败/非零退出/超时未确认，禁止后续逐出、清理或写回落 */
  confirmed: boolean
  reason?: string
}

/** 进程树击杀（仅长超时命令的超时/中止路径启用）。
 *  返回有界且可区分的终止结果：
 *  - win32：仅 taskkill /PID <pid> /T /F 以 exit 0 结束才视为 confirmed=true；非零退出（含 128 父先退后代可能仍持锁）、
 *    spawn 错误或 deadline 超时一律返回 confirmed=false（绝不阻塞，但调用方严禁据此逐出/清理/写回落）；
 *  - posix：SIGTERM 给独立进程组 -pid，POSIX_SIGTERM_GRACE_MS 后升级 SIGKILL，轮询 process.kill(-pid, 0) === ESRCH
 *    才返回 confirmed=true，超时仍存活返回 confirmed=false。 */
async function killProcessTree(child: ChildProcess): Promise<TreeKillOutcome> {
  const pid = child.pid
  if (!pid) {
    try { child.kill('SIGKILL') } catch { /* 已退出 */ }
    return { confirmed: false, reason: 'missing child pid' }
  }
  if (process.platform !== 'win32') return killProcessGroup(child, pid)
  const outcome = await taskkillTree(pid)
  if (outcome.confirmed) return outcome
  // 非零退出说明 taskkill 已处理过目标；只有它没跑成时才补杀父进程
  if (outcome.cause !== 'exit') {
    try { child.kill('SIGKILL') } catch { /* 已退出 */ }
  }
  return { confirmed: false, reason: outcome.reason }
}

function killProcessGroup(child: ChildProcess, pid: number): Promise<TreeKillOutcome> {
  return new Promise((resolve) => {
    const signalGroup = (signal: NodeJS.Signals) => {
      try { process.kill(-pid, signal) } catch { try { child.kill(signal) } catch { /* 已退出 */ } }
    }
    const groupGone = (): boolean => {
      try {
        process.kill(-pid, 0)
        return false
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'ESRCH'
      }
    }
    let poll: NodeJS.Timeout | undefined
    let escalate: NodeJS.Timeout | undefined
    const finish = (outcome: TreeKillOutcome) => {
      clearTimeout(deadline)
      if (poll) clearInterval(poll)
      if (escalate) clearTimeout(escalate)
      resolve(outcome)
    }
    const deadline = setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL') } catch { /* 已退出 */ }
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      finish(groupGone() ? { confirmed: true } : { confirmed: false, reason: 'tree kill deadline exceeded' })
    }, TREE_KILL_DEADLINE_MS)
    deadline.unref?.()

    signalGroup('SIGTERM')
    if (groupGone()) { finish({ confirmed: true }); return }
    poll = setInterval(() => {
      if (groupGone()) finish({ confirmed: true })
    }, 50)
    poll.unref?.()
    escalate = setTimeout(() => {
      signalGroup('SIGKILL')
      if (groupGone()) finish({ confirmed: true })
    }, POSIX_SIGTERM_GRACE_MS)
    escalate.unref?.()
  })
}

const GIT_PROGRESS_FRAME_RE = /(Updating files|Checking out files|Filtering content):\s*(\d+)%\s*\((\d+)\/(\d+)\)(?:,\s*done\.)?/g
const GIT_PROGRESS_LINE_RE = /^\s*(?:Updating files|Checking out files|Filtering content):\s*\d+%\s*\(\d+\/\d+\)(?:,\s*done\.)?\s*$/
const GIT_CHECKOUT_PHASE_RE = /\b(Preparing worktree|Checking out files|Updating files|Filtering content|Resetting|HEAD is now at)\b/i
const MAX_PROGRESS_STDERR_LINES = 200

/** 树杀通道的 spawn 实现：无 maxBuffer 上限（大仓 ls-files 全量输出装得下），超时/中止整树击杀。
 *  仅 killTree 调用方使用；普通短命令继续走 execFile（行为零变化）。
 *  M7 资源层交权（docs/plan/unified-monitor.md §13 M7 / I16）：
 *  - 超时、停滞、总上限与调用方失活/取消裁决统一由 MonitorManager('worktree-build') + worktreeBuildStrategy 驱动，
 *    零独立手写 setTimeout 裁决者；监测器只决定「应当中止 / 状态可见」，Git 层负责进程树终止、归属核验与清理；
 *  - 中止/超时触发进程树击杀后，即便父 git 进程抢先 close 也必须等待有界树杀结果，并以 treeKillConfirmed 如实汇报；
 *  - 启用 progressWatch 时注入 GIT_PROGRESS_DELAY=1 让 git 在非 TTY 管道上照常输出进度；
 *    仅严格单调推进时更新进展与续期（不缩短初始基础预算，受绝对上限约束），重复/回退/0/0 进度帧一律拒收；
 *  - 过滤 `\r` 覆盖刷新的纯进度帧，避免大仓数千条进度行淹没尾部真实 fatal/error 报错。 */
function runGitTreeKilled(
  workdir: string,
  args: string[],
  timeout: number,
  env?: NodeJS.ProcessEnv,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  return new Promise((resolve) => {
    const parentController = progressWatch?.controller
    const useProgressFilter = !!progressWatch && !progressWatch.fixedTimeout
    const spawnEnv = progressWatch && env?.GIT_PROGRESS_DELAY === undefined
      ? { ...(env ?? {}), GIT_PROGRESS_DELAY: '1' }
      : env

    let ownedController: WorktreeBuildController | undefined
    let controller: WorktreeBuildController | undefined = parentController
    let child: ChildProcess | undefined
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    const stderrLines: string[] = []
    let stderrTail = ''
    let progressCarry = ''
    let lastProgress: GitCheckoutProgress | undefined
    let settled = false
    let timedOut = false
    let aborted = false
    let abortReason: string | undefined
    let childClosed = false
    let killPromise: Promise<TreeKillOutcome> | undefined
    let killOutcome: TreeKillOutcome | undefined
    let forced: NodeJS.Timeout | undefined

    const pushStderrSegment = (segment: string) => {
      const trimmed = segment.trim()
      if (!trimmed || GIT_PROGRESS_LINE_RE.test(trimmed)) return
      stderrLines.push(segment)
      if (stderrLines.length > MAX_PROGRESS_STDERR_LINES) stderrLines.shift()
    }

    const finish = (ok: boolean, code: number | null) => {
      if (settled) return
      settled = true
      if (forced) clearTimeout(forced)
      if (parentController) {
        parentController.setAbortHandler(undefined)
      } else if (ownedController) {
        ownedController.setAbortHandler(undefined)
        ownedController.finish(ok ? 'succeeded' : (timedOut || aborted) ? 'aborted' : 'failed')
      }
      const elapsedMs = controller ? Math.max(controller.elapsedMs(), Date.now() - startedAt) : Date.now() - startedAt
      if (useProgressFilter && stderrTail) {
        pushStderrSegment(stderrTail)
        stderrTail = ''
      }
      const cleanStderr = useProgressFilter ? stderrLines.join('\n').trim() : stderr
      const progressNote = lastProgress ? `，停滞于 ${lastProgress.percent}% (${lastProgress.done}/${lastProgress.total})` : ''
      const treeKillConfirmed = (timedOut || aborted)
        ? (!child ? true : (killOutcome?.confirmed === true && childClosed))
        : undefined
      const killNote = treeKillConfirmed === false
        ? `（进程树终止未确认：${killOutcome?.reason ?? '子进程未关闭'}）`
        : ''
      const abortMsg = timedOut
        ? `git 命令超时（${Math.max(1, Math.round(elapsedMs / 1000))}s${progressNote}），已发起进程树击杀${killNote}`
        : aborted
          ? `git 命令已中止（${abortReason ?? 'user-stop'}，${Math.max(1, Math.round(elapsedMs / 1000))}s${progressNote}），已发起进程树击杀${killNote}`
          : ''
      resolve({
        ok,
        stdout,
        stderr: abortMsg
          ? (cleanStderr ? `${cleanStderr}\n${abortMsg}` : abortMsg)
          : cleanStderr,
        code,
        timedOut,
        ...(aborted ? { aborted: true, ...(abortReason ? { abortReason } : {}) } : {}),
        ...(treeKillConfirmed !== undefined ? { treeKillConfirmed } : {}),
        ...(lastProgress ? { lastProgress } : {}),
        elapsedMs
      })
    }

    const triggerKill = (decision: WorktreeBuildAbortDecision) => {
      if (settled || killPromise) return
      if (decision.timedOut) {
        timedOut = true
      } else {
        aborted = true
        abortReason = decision.reasonCode
      }
      if (!child) {
        killOutcome = { confirmed: true }
        finish(false, null)
        return
      }
      killPromise = killProcessTree(child).then((outcome) => {
        killOutcome = outcome
        return outcome
      })
      void killPromise.then(() => {
        if (settled) return
        if (childClosed) {
          finish(false, null)
          return
        }
        // 二次 deadline：树杀通道限时收口后 child 仍可能因击杀失败而存活（close 永不来）
        // ——强制 finish 并标 treeKillConfirmed=false，绝不 pending
        forced = setTimeout(() => {
          killOutcome = { confirmed: false, reason: killOutcome?.reason ?? 'child close grace exceeded' }
          finish(false, null)
        }, TREE_KILL_CLOSE_GRACE_MS)
        forced.unref?.()
      })
    }

    if (!controller && (timeout > 0 || progressWatch?.monitor)) {
      ownedController = openWorktreeBuildMonitor({
        baseTimeoutMs: timeout,
        allowProgressExtension: !!progressWatch && !progressWatch.fixedTimeout,
        ...(progressWatch ? { maxTimeoutMs: progressWatch.maxTimeoutMs, stallTimeoutMs: progressWatch.stallTimeoutMs } : {}),
        onAbort: triggerKill
      }, progressWatch?.monitor)
      controller = ownedController
    } else if (parentController) {
      parentController.setAbortHandler(triggerKill)
    }

    // 入口已被取消、调用方已失活或宿主管理器已关停（disposed）：直接按中止收口，零 git spawn
    if (settled || controller?.aborted) {
      if (!settled && controller?.abortDecision) triggerKill(controller.abortDecision)
      else if (!settled) { aborted = true; abortReason = 'disposed'; killOutcome = { confirmed: true }; finish(false, null) }
      return
    }

    child = spawn('git', ['-C', workdir, ...args], {
      windowsHide: true,
      env: spawnEnv,
      // posix：独立进程组，超时可整组击杀；win32 靠 taskkill /T 按树杀
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    controller?.noteProcessStarted(child.pid)

    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (rawChunk) => {
      const chunk = typeof rawChunk === 'string' ? rawChunk : String(rawChunk)
      if (!progressWatch) {
        stderr += chunk
        return
      }
      if (controller && controller.stage === 'initial-no-progress') {
        const phaseMatch = GIT_CHECKOUT_PHASE_RE.exec(chunk)
        if (phaseMatch) {
          controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phaseMatch[1]}` : phaseMatch[1])
        }
      }
      const scanText = progressCarry + chunk
      GIT_PROGRESS_FRAME_RE.lastIndex = 0
      let matchedFrame = false
      let match: RegExpExecArray | null
      while ((match = GIT_PROGRESS_FRAME_RE.exec(scanText)) !== null) {
        matchedFrame = true
        const phase = match[1]
        const percent = Number.parseInt(match[2], 10)
        const done = Number.parseInt(match[3], 10)
        const total = Number.parseInt(match[4], 10)
        if (!Number.isFinite(percent) || !Number.isFinite(done) || !Number.isFinite(total)) continue
        if (total <= 0 || percent < 0 || percent > 100 || done < 0 || done > total) continue
        const candidate: GitCheckoutProgress = { percent, done, total, phase }
        if (controller && controller.stage === 'initial-no-progress') {
          controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phase}` : phase)
        }
        const accepted = controller
          ? controller.noteProgress(candidate)
          : (!lastProgress || done > lastProgress.done || percent > lastProgress.percent)
        if (accepted) {
          lastProgress = candidate
          try { progressWatch.onProgress?.(lastProgress) } catch { /* 观测回调失败不中断检出 */ }
        }
      }
      if (!matchedFrame && controller && controller.stage === 'checking-out') {
        const phaseMatch = GIT_CHECKOUT_PHASE_RE.exec(chunk)
        if (phaseMatch) controller.noteCheckingOut(progressWatch.phaseLabel ? `${progressWatch.phaseLabel} · ${phaseMatch[1]}` : phaseMatch[1])
      }
      progressCarry = scanText.length > 120 ? scanText.slice(-120) : scanText
      if (useProgressFilter) {
        const combined = stderrTail + chunk
        const parts = combined.split(/\r\n|\n|\r/)
        stderrTail = parts.pop() ?? ''
        for (const part of parts) pushStderrSegment(part)
      } else {
        stderr += chunk
      }
    })
    child.on('error', (err) => {
      childClosed = true
      if (err) stderr = stderr ? `${stderr}\n${String(err)}` : String(err)
      if (timedOut || aborted || killPromise) {
        // 树杀已启动期间发生 error：绝不清除 timedOut/aborted 或提前抢跑结算，与 close 共用有界 killPromise 屏障
        if (killPromise) {
          void killPromise.then(() => { if (!settled) finish(false, null) })
          return
        }
        finish(false, null)
        return
      }
      finish(false, -1)
    })
    child.on('close', (code) => {
      childClosed = true
      if (timedOut || aborted) {
        // 中止/超时路径：即便父 git 抢先 close，也必须等有界树杀确认完成后再结算
        if (killPromise) {
          void killPromise.then(() => { if (!settled) finish(false, null) })
          return
        }
        finish(false, null)
        return
      }
      finish(code === 0, code)
    })
  })
}

/** Preserve process exit status and stderr. Empty stdout is a valid result.
 *  killTree（默认 false，仅 worktree add 等长超时命令启用）：超时路径走 spawn+进程树击杀——
 *  只杀 git 父进程会让 checkout 孤儿继续持锁，是那台机锁连环的根因（见 killProcessTree）。 */
export function runGit(
  workdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  killTree = false,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  const gitEnv = env ?? repoProbeEnv()
  if (killTree) return runGitTreeKilled(workdir, args, timeout, gitEnv, progressWatch)
  return new Promise((resolve) => {
    execFile('git', ['-C', workdir, ...args], { timeout, windowsHide: true, env: gitEnv }, (err, stdout, stderr) => {
      const error = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string }) | null
      const timedOut = !!error && (error.killed === true || error.signal === 'SIGTERM')
      resolve({
        ok: !error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (error ? String(error.message ?? error) : ''),
        code: !error ? 0 : typeof error.code === 'number' ? error.code : -1,
        timedOut
      })
    })
  })
}

export async function git(workdir: string, args: string[], timeout = 15000, env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await runGit(workdir, args, timeout, env)
  return result.ok ? result.stdout : ''
}

export function gitError(result: GitCommandResult): string {
  const detail = (result.stderr || result.stdout).trim()
  return `git exit ${result.code ?? 'unknown'}${detail ? `: ${detail.slice(0, 500)}` : ''}`
}

/** git 并发写冲突指纹：index 文件锁存在或另一 git 进程持有（回放/对齐按此重试而非立即拒单） */
export const GIT_LOCK_ERROR_RE = /index\.lock|Another git process/i

export function isGitLockError(result: GitCommandResult): boolean {
  return GIT_LOCK_ERROR_RE.test(`${result.stderr}\n${result.stdout}`)
}

export const lockRetryDelayMs = (): number => 400 + Math.floor(Math.random() * 501)

/** 撞锁退避重试（共 3 次尝试，间隔 400-900ms 抖动）；传入 beforeAttempt 时在每一次实际执行前复验代际/归属，失配立即阻断且零后续 spawn */
export async function runGitWithLockRetry(
  workdir: string,
  args: string[],
  timeout = 15000,
  env?: NodeJS.ProcessEnv,
  killTree = false,
  beforeAttempt?: () => Promise<string | null>
): Promise<GitCommandResult> {
  if (beforeAttempt) {
    const blocked = await beforeAttempt()
    if (blocked) {
      return { ok: false, stdout: '', stderr: `generation guard aborted attempt: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
    }
  }
  let result = await runGit(workdir, args, timeout, env, killTree)
  for (let attempt = 0; !result.ok && result.treeKillConfirmed !== false && attempt < 2 && isGitLockError(result); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, lockRetryDelayMs()))
    if (beforeAttempt) {
      const blocked = await beforeAttempt()
      if (blocked) {
        return { ok: false, stdout: '', stderr: `generation guard aborted retry: ${blocked}`, code: null, aborted: true, abortReason: blocked, guardBlocked: blocked }
      }
    }
    result = await runGit(workdir, args, timeout, env, killTree)
  }
  return result
}

/** 锁冲突耗尽时的拒单文案后缀（非锁失败返回空串） */
export function lockConflictSuffix(result: GitCommandResult): string {
  return isGitLockError(result) ? '—— 领队 git 并发写冲突，请稍后重派' : ''
}

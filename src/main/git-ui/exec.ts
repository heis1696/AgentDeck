import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import type { GitOpProgress, GitOpProgressPhase, GitOutputEntry } from '../../shared/git-ui'
import { FoldingTextWindow, type GitOutput } from './output'
import { createGitProgressTracker, toGitOpProgress, type ParsedGitProgress } from './progress'

export interface GitProgressPolicy {
  /** 基础超时（无进度输出或小仓默认上限） */
  baseTimeoutMs: number
  /** 超过基础超时后，连续多久无单调进度推进即判卡死并终止 */
  stallTimeoutMs: number
  /** 有持续进度时的绝对兜底上限，防止无限挂起 */
  maxTimeoutMs: number
  /** 可选进度回调（仅在进度单调推进时触发） */
  onProgress?: (progress: GitOpProgress, parsed: ParsedGitProgress) => void
}

export interface GitStreamOptions {
  input?: string | Buffer
  captureBuffer?: boolean
  maxBytes?: number
  signal?: AbortSignal
  output?: GitOutput
  repoDir?: string
  readOnly?: boolean
  env?: NodeJS.ProcessEnv
  /** 仅用于实际 git 子进程的内部 -c 参数（不写入 GitOutput 命令日志） */
  internalArgs?: readonly string[]
  /** 必须在输出流与日志中强制脱敏的敏感明文（如当次同步使用的密码/令牌） */
  redactSecrets?: readonly string[]
  backupPath?: string
  timeoutMs?: number
  /** 大仓进度延期与停滞超时策略（未传时保持固定 timeoutMs 行为） */
  progressPolicy?: GitProgressPolicy
  /** 关联的前端操作编号（随 GitOutputEntry 透传） */
  opId?: string
  /** 初始进度阶段（用于进度标签与阶段映射） */
  progressPhase?: GitOpProgressPhase
  /** 粗粒度阶段：network（网络传输可安全取消）或 writing（本地写工作区/索引） */
  progressStage?: 'network' | 'writing'
  /** 初始进度展示文案 */
  progressLabel?: string
  /** 是否可安全取消（默认 true；本地写盘阶段设为 false） */
  cancellable?: boolean
  lockRetryDelaysMs?: readonly number[]
  /** 显式允许在已有非空白 stdout 时撞锁重试（默认 false，严守已输出业务 stdout 不得盲目重放铁律） */
  retryOnLockWithStdout?: boolean
  temporaryIndex?: string
}

export interface GitStreamResult {
  stdoutBuffer?: Buffer
  ok: boolean
  code: number | null
  stdout: string
  stderr: string
  truncated: boolean
  cancelled: boolean
  timedOut?: boolean
  /** 写操作（非纯网络阶段）在子进程启动后被超时或取消强杀中断 */
  interruptedWrite?: boolean
  /** 锁冲突重试期间检测到陈旧 .git/index.lock 并提前结束退避 */
  staleLockDetected?: boolean
  /** 进度监测模式下的最后一次单调推进帧 */
  lastProgress?: ParsedGitProgress
  outputId?: string
}

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const LOCK_RETRY_DELAYS_MS = [300, 600, 1000, 1400, 1800]
const STALE_LOCK_EARLY_STOP_AGE_MS = 30_000
const STALE_LOCK_EARLY_STOP_MIN_RETRIES = 2
const LOCK_CONFLICT = /^(?:(?:fatal|error):\s*)?(?:Unable to create '[^\r\n']*\.lock': File exists|Another git process seems to be running|(?:[^\r\n]*[\\/])?index\.lock(?:\r?$|: File exists))/im
const MAX_LOG_BYTES = 32 * 1024
const LOG_WINDOW_BYTES = MAX_LOG_BYTES - 128
const PUBLISH_THROTTLE_MS = 200
const KILL_DEADLINE_MS = 3_000
const CLOSE_GRACE_MS = 500
const REPO_ENV_KEYS = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_CONFIG', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'
])

function scrubSecrets(text: string, secrets?: readonly string[]): string {
  if (!text || !secrets?.length) return text
  let cleaned = text
  for (const secret of secrets) {
    if (secret && cleaned.includes(secret)) cleaned = cleaned.split(secret).join('***')
  }
  return cleaned
}

function gitEnv(options: GitStreamOptions): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper.startsWith('AGENTDECK_GIT_CRED_') || upper === 'ELECTRON_RUN_AS_NODE') delete env[key]
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (process.platform === 'win32') {
      for (const inherited of Object.keys(env)) {
        if (inherited.toUpperCase() === key.toUpperCase()) delete env[inherited]
      }
    }
    env[key] = value
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (REPO_ENV_KEYS.has(upper) || upper.startsWith('GIT_AUTHOR_') || upper.startsWith('GIT_COMMITTER_')
      || upper.startsWith('GIT_CONFIG_KEY_') || upper.startsWith('GIT_CONFIG_VALUE_')
      || upper === 'GIT_TERMINAL_PROMPT' || upper === 'GCM_INTERACTIVE' || upper === 'LC_ALL'
      || (options.readOnly !== false && upper === 'GIT_OPTIONAL_LOCKS')) delete env[key]
  }
  env.GIT_TERMINAL_PROMPT = '0'
  if (options.temporaryIndex) env.GIT_INDEX_FILE = options.temporaryIndex
  env.GCM_INTERACTIVE = options.env?.GCM_INTERACTIVE === 'always' ? 'always' : 'never'
  // 交互模式（系统 GCM 浏览器 2FA/OAuth 登录）显式要求 GUI 提示：Windows/macOS 无 TTY (stdio[0]='ignore')
  // 下 GCM 依赖该变量决定弹窗；同时清理大小写冲突的同名变量，防止继承环境干扰。
  if (options.env?.GCM_INTERACTIVE === 'always') {
    for (const key of Object.keys(env)) {
      if (key !== 'GCM_GUI_PROMPT' && key.toUpperCase() === 'GCM_GUI_PROMPT') delete env[key]
    }
    env.GCM_GUI_PROMPT = 'true'
  }
  env.LC_ALL = 'C'
  if (options.readOnly !== false) env.GIT_OPTIONAL_LOCKS = '0'
  if (options.progressPolicy && env.GIT_PROGRESS_DELAY === undefined) env.GIT_PROGRESS_DELAY = '1'
  return env
}

function killTree(child: ChildProcess): Promise<boolean> {
  if (!child.pid) return Promise.resolve(false)
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); return Promise.resolve(true) } catch {
      try { child.kill('SIGKILL') } catch {}
      return Promise.resolve(false)
    }
  }
  return new Promise((resolve) => {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      let finished = false
      const deadline = setTimeout(() => {
        try { killer.kill('SIGKILL') } catch {}
        finish(false)
      }, KILL_DEADLINE_MS)
      deadline.unref()
      const finish = (killed: boolean) => {
        if (finished) return
        finished = true
        clearTimeout(deadline)
        if (!killed) { try { child.kill('SIGKILL') } catch {} }
        resolve(killed)
      }
      killer.once('error', () => finish(false))
      killer.once('exit', (code) => finish(code === 0))
      killer.once('close', (code) => finish(code === 0))
    } catch {
      try { child.kill('SIGKILL') } catch {}
      resolve(false)
    }
  })
}

function formatCommand(cwd: string, args: string[]): string {
  return ['git', '-C', cwd, ...args].map((arg) => /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg).join(' ')
}

async function resolveGitDirFast(dir: string): Promise<string | undefined> {
  if (!dir) return undefined
  const dotGit = path.join(dir, '.git')
  try {
    const stat = await lstat(dotGit)
    if (stat.isDirectory()) return dotGit
    if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= 4096) {
      const content = await readFile(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(content)
      if (match) return path.resolve(dir, match[1].trim())
    }
  } catch {}
  return undefined
}

async function detectStaleIndexLockAgeMs(cwd: string, repoDir?: string): Promise<number | undefined> {
  const gitDir = (await resolveGitDirFast(cwd)) ?? (repoDir ? await resolveGitDirFast(repoDir) : undefined)
  if (!gitDir) return undefined
  try {
    const stat = await lstat(path.join(gitDir, 'index.lock'))
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    const ageMs = Math.max(0, Date.now() - stat.mtimeMs)
    return ageMs >= STALE_LOCK_EARLY_STOP_AGE_MS ? ageMs : undefined
  } catch {
    return undefined
  }
}

export async function runGitStream(cwd: string, args: string[], options: GitStreamOptions = {}): Promise<GitStreamResult> {
  const policy = options.progressPolicy
  const timeoutMs = policy ? policy.maxTimeoutMs : (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const outputId = options.output ? randomUUID() : undefined
  const started = Date.now()
  const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0 ? started + timeoutMs : Infinity
  const entry: GitOutputEntry | undefined = outputId ? {
    id: outputId,
    repoDir: options.repoDir ?? cwd,
    ts: started,
    cmd: formatCommand(cwd, args),
    durationMs: 0,
    ok: false,
    code: null,
    stdout: '',
    stderr: '',
    ...(options.backupPath ? { backupPath: options.backupPath } : {}),
    ...(options.opId ? { opId: options.opId } : {})
  } : undefined

  const delays = options.lockRetryDelaysMs ?? LOCK_RETRY_DELAYS_MS
  const maxRetries = Math.min(delays.length, LOCK_RETRY_DELAYS_MS.length)
  for (let attempt = 0; ; attempt++) {
    const canRetry = options.readOnly === false && attempt < maxRetries
    const result = await runAttempt(cwd, args, options, entry, deadline, canRetry, attempt)
    if (result) return result
    const wait = Math.min(delays[attempt], deadline - Date.now())
    if (wait > 0) {
      try { await delay(wait, undefined, { signal: options.signal }) } catch (error) {
        if (!options.signal?.aborted) throw error
      }
    }
  }
}

function runAttempt(cwd: string, args: string[], options: GitStreamOptions, entry: GitOutputEntry | undefined, hardDeadline: number, canRetry: boolean, attempt: number): Promise<GitStreamResult | undefined> {
  const readOnly = options.readOnly !== false
  const policy = options.progressPolicy
  const baseTimeoutMs = policy ? Math.max(1, policy.baseTimeoutMs) : undefined
  const stallTimeoutMs = policy ? Math.max(1, policy.stallTimeoutMs) : undefined
  const maxTimeoutMs = policy && baseTimeoutMs !== undefined ? Math.max(baseTimeoutMs, policy.maxTimeoutMs) : undefined
  const attemptStarted = Date.now()
  let currentDeadline = policy && baseTimeoutMs !== undefined
    ? Math.min(attemptStarted + baseTimeoutMs, hardDeadline)
    : hardDeadline
  const cancellable = options.cancellable !== false
  const fallbackPhase: GitOpProgressPhase = options.progressPhase ?? 'other'
  let currentProgress: GitOpProgress | undefined = (options.progressPhase || options.progressLabel || options.progressStage || options.cancellable === false)
    ? {
      phase: fallbackPhase,
      label: options.progressLabel ?? '',
      cancellable,
      ...(options.progressStage ? { stage: options.progressStage } : {})
    }
    : undefined
  const progressTracker = policy || currentProgress ? createGitProgressTracker() : undefined
  const maxBytes = options.maxBytes === undefined || !Number.isFinite(options.maxBytes)
    ? DEFAULT_MAX_BYTES : Math.max(0, Math.floor(options.maxBytes))
  const outputId = entry?.id
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    let timer: NodeJS.Timeout | undefined
    let closeGrace: NodeJS.Timeout | undefined
    let publishTimer: NodeJS.Timeout | undefined
    let termination: Promise<boolean> | undefined
    let exited = false
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let settled = false
    let stdoutCaptured = 0
    let stdoutTruncated = false
    let stderrTruncated = false
    let truncated = false
    let cancelled = false
    let timedOut = false
    let hitMaxTimeout = false
    let stoppedForLimit = false
    let spawnError = ''
    let publishDirty = false
    let lastPublishedAt = 0
    const stdout: string[] = []
    const stdoutBuffers: Buffer[] = []
    const stderrWindow = new FoldingTextWindow(maxBytes)
    const stdoutLogWindow = entry && options.output ? new FoldingTextWindow(LOG_WINDOW_BYTES) : undefined
    const stderrLogWindow = entry && options.output ? new FoldingTextWindow(LOG_WINDOW_BYTES) : undefined
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const clearPublishTimer = () => {
      if (publishTimer) clearTimeout(publishTimer)
      publishTimer = undefined
    }
    const publishNow = (code: number | null = null, ok = false) => {
      clearPublishTimer()
      publishDirty = false
      lastPublishedAt = Date.now()
      if (!entry || !options.output) return
      options.output.record({
        ...entry,
        durationMs: Date.now() - entry.ts,
        ok,
        code,
        stdout: scrubSecrets(stdoutLogWindow?.snapshot() ?? '', options.redactSecrets),
        stderr: scrubSecrets(stderrLogWindow?.snapshot() ?? '', options.redactSecrets),
        ...(cancelled ? { cancelled: true } : {}),
        ...(currentProgress ? { progress: currentProgress } : {})
      })
    }
    const schedulePublish = () => {
      if (!entry || !options.output || settled) return
      const elapsed = Date.now() - lastPublishedAt
      if (elapsed >= PUBLISH_THROTTLE_MS) {
        publishNow()
        return
      }
      publishDirty = true
      if (!publishTimer) {
        publishTimer = setTimeout(() => {
          publishTimer = undefined
          if (!settled && publishDirty) publishNow()
        }, Math.max(1, PUBLISH_THROTTLE_MS - elapsed))
        publishTimer.unref()
      }
    }
    const scheduleTimer = () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (!Number.isFinite(currentDeadline) || settled) return
      timer = setTimeout(() => {
        timedOut = true
        hitMaxTimeout = !!policy && currentDeadline >= hardDeadline && Date.now() >= hardDeadline - 50
        stop()
      }, Math.max(0, currentDeadline - Date.now()))
      timer.unref()
    }
    const handleProgress = (advanced: ParsedGitProgress | undefined) => {
      if (!advanced) return
      currentProgress = toGitOpProgress(advanced, fallbackPhase, cancellable, options.progressStage)
      if (policy && stallTimeoutMs !== undefined) {
        const nextDeadline = Math.min(Math.max(currentDeadline, Date.now() + stallTimeoutMs), hardDeadline)
        if (nextDeadline > currentDeadline) {
          currentDeadline = nextDeadline
          scheduleTimer()
        }
        try { policy.onProgress?.(currentProgress, advanced) } catch {}
      }
    }
    const stop = () => {
      if (!child || termination) return
      termination = exited && process.platform === 'win32' ? Promise.resolve(false) : killTree(child)
      void termination.then(() => {
        if (settled) return
        closeGrace = setTimeout(() => {
          child?.stdout?.destroy()
          child?.stderr?.destroy()
          child?.unref()
          void finish(exitCode, exitSignal)
        }, CLOSE_GRACE_MS)
        closeGrace.unref()
      })
    }
    const abort = () => { cancelled = true; stop() }
    const accept = (chunk: Buffer, isStdout: boolean) => {
      if (isStdout) {
        // 业务 stdout 绝不做 \r 折叠或首尾截断，仅按 maxBytes 精确前缀截断；展示日志 stdoutLogWindow 单独折叠与首尾保留
        const wasTruncated = truncated
        const available = Math.max(0, maxBytes - stdoutCaptured)
        const retained = chunk.subarray(0, available)
        stdoutCaptured += retained.length
        if (options.captureBuffer && retained.length) stdoutBuffers.push(Buffer.from(retained))
        const text = retained.length ? stdoutDecoder.write(retained) : ''
        if (text) {
          stdout.push(text)
          stdoutLogWindow?.push(text)
        }
        if (retained.length < chunk.length && !stdoutTruncated) {
          stdoutTruncated = true
          truncated = true
          if (readOnly) { stoppedForLimit = true; stop() }
        }
        if (retained.length || !wasTruncated) schedulePublish()
        return
      }
      // stderr：先喂原始流给 progressTracker 保证单调延期，再写入 \r 折叠 + 首尾保留缓冲
      const decoded = stderrDecoder.write(chunk)
      let progressUpdated = false
      if (decoded && progressTracker) {
        const advanced = progressTracker.feed(decoded)
        if (advanced) {
          handleProgress(advanced)
          progressUpdated = true
        }
      }
      const wasTruncated = truncated
      if (decoded) {
        stderrWindow.push(decoded)
        stderrLogWindow?.push(decoded)
        if (stderrWindow.truncated && !stderrTruncated) {
          stderrTruncated = true
          truncated = true
          if (readOnly) { stoppedForLimit = true; stop() }
        }
      }
      if (decoded || !wasTruncated || progressUpdated) schedulePublish()
    }
    const finish = async (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (closeGrace) clearTimeout(closeGrace)
      clearPublishTimer()
      options.signal?.removeEventListener('abort', abort)
      const killed = termination ? await termination : false
      if (!stdoutTruncated) {
        const stdoutTail = stdoutDecoder.end()
        if (stdoutTail) {
          stdout.push(stdoutTail)
          stdoutLogWindow?.push(stdoutTail)
          publishDirty = true
        }
      }
      const stderrTail = stderrDecoder.end()
      if (stderrTail) {
        if (progressTracker) handleProgress(progressTracker.feed(stderrTail))
        stderrWindow.push(stderrTail)
        stderrLogWindow?.push(stderrTail)
        publishDirty = true
      }
      if (progressTracker) handleProgress(progressTracker.flush())
      stdoutLogWindow?.flush()
      stderrWindow.flush()
      stderrLogWindow?.flush()
      if (stderrWindow.truncated && !stderrTruncated) {
        stderrTruncated = true
        truncated = true
      }
      const lastProgress = progressTracker?.last()
      const diagnostics: string[] = []
      if (spawnError) diagnostics.push(spawnError)
      else if (timedOut) {
        if (policy && baseTimeoutMs !== undefined && stallTimeoutMs !== undefined && maxTimeoutMs !== undefined) {
          const elapsedSec = Math.max(1, Math.round((Date.now() - attemptStarted) / 1000))
          if (hitMaxTimeout && lastProgress) {
            diagnostics.push(`Git 命令总耗时超过上限 ${Math.max(1, Math.round(maxTimeoutMs / 1000))} 秒后超时（最后进度：${lastProgress.raw}，Git command timed out）`)
          } else if (lastProgress) {
            const stageTag = lastProgress.percent !== undefined ? `${lastProgress.stageName}: ${lastProgress.percent}%` : lastProgress.stageName
            diagnostics.push(`Git 命令在「${stageTag}」停滞超过 ${Math.max(1, Math.round(stallTimeoutMs / 1000))} 秒后超时（已耗时 ${elapsedSec} 秒，Git command timed out）`)
          } else {
            diagnostics.push(`Git 命令无进度响应，等待 ${elapsedSec} 秒后超时（Git command timed out after ${baseTimeoutMs} ms）`)
          }
        } else {
          diagnostics.push(`Git command timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`)
        }
      }
      if (termination && !killed && (code === null || cancelled || timedOut)) {
        diagnostics.push('Unable to terminate the Git process tree; child processes may still be running')
      }
      if (diagnostics.length) {
        stderrLogWindow?.appendLine(diagnostics.join('\n'))
      }
      const baseStderr = stderrWindow.snapshot()
      const composeStderr = () => {
        if (!diagnostics.length) return baseStderr
        const sep = baseStderr && !baseStderr.endsWith('\n') ? '\n' : ''
        return `${baseStderr}${sep}${diagnostics.join('\n')}`
      }
      const initialStderrText = scrubSecrets(composeStderr(), options.redactSecrets)
      const stdoutText = scrubSecrets(stdout.join(''), options.redactSecrets)
      const isLockConflict = !cancelled && !timedOut && !spawnError && !truncated
        && code !== null && code !== 0 && LOCK_CONFLICT.test(initialStderrText.trim())
      const allowLockRetry = !stdoutText.trim() || options.retryOnLockWithStdout === true
      let staleLockDetected = false
      if (isLockConflict && options.readOnly === false && !options.temporaryIndex) {
        if (attempt >= STALE_LOCK_EARLY_STOP_MIN_RETRIES || !canRetry) {
          const staleAgeMs = await detectStaleIndexLockAgeMs(cwd, options.repoDir)
          if (staleAgeMs !== undefined) {
            staleLockDetected = true
            const staleHint = `检测到陈旧锁文件 .git/index.lock（已残留约 ${Math.max(1, Math.round(staleAgeMs / 1000))} 秒），已提前停止退避重试；请确认无其他 Git 进程后在顶部横幅点击「清除死锁」。`
            diagnostics.push(staleHint)
            stderrLogWindow?.appendLine(staleHint)
          }
        }
        if (!staleLockDetected && canRetry && allowLockRetry) {
          // 撞锁重试前必须立即 flush 节流态日志（保持 code: null），防止丢掉中间 index.lock 信号
          if (publishDirty) publishNow(null, false)
          resolve(undefined)
          return
        }
      } else if (isLockConflict && canRetry && allowLockRetry) {
        if (publishDirty) publishNow(null, false)
        resolve(undefined)
        return
      }
      const stderrText = staleLockDetected ? scrubSecrets(composeStderr(), options.redactSecrets) : initialStderrText
      const limitedAndKilled = stoppedForLimit && killed && (process.platform === 'win32' || signal === 'SIGKILL')
      const ok = !cancelled && !timedOut && !spawnError && (code === 0 || limitedAndKilled)
      const interruptedWrite = !readOnly && options.progressStage !== 'network' && !!termination && (timedOut || cancelled)
      publishNow(code, ok)
      resolve({
        ok, code, stdout: stdoutText, stderr: stderrText, truncated, cancelled,
        ...(timedOut ? { timedOut: true } : {}),
        ...(interruptedWrite ? { interruptedWrite: true } : {}),
        ...(staleLockDetected ? { staleLockDetected: true } : {}),
        ...(lastProgress ? { lastProgress } : {}),
        ...(options.captureBuffer ? { stdoutBuffer: Buffer.concat(stdoutBuffers) } : {}),
        ...(outputId ? { outputId } : {})
      })
    }

    publishNow()
    if (options.signal?.aborted) {
      cancelled = true
      void finish(null)
      return
    }
    if (Date.now() >= currentDeadline) {
      timedOut = true
      void finish(null)
      return
    }
    try {
      // Windows Git 2.50 下系统 etc/gitconfig 开启 core.fscache=true 时，配合 checkout.workers>1 执行写操作
      // 会触发 "unable to stat just-written file: No such file or directory"；写命令显式关闭 fscache，只读命令保留提速。
      const perfArgs = [
        '-c', 'core.preloadindex=true',
        ...(process.platform === 'win32' ? ['-c', `core.fscache=${readOnly ? 'true' : 'false'}`, '-c', 'core.longpaths=true'] : [])
      ]
      const internalArgs = options.internalArgs ? [...options.internalArgs] : []
      child = spawn('git', ['-C', cwd, ...perfArgs, ...internalArgs, ...args], {
        env: gitEnv(options), windowsHide: true, detached: process.platform !== 'win32', stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
      })
      if (options.input !== undefined && child.stdin) {
        child.stdin.on('error', () => {})
        child.stdin.end(options.input)
      }
      child.stdout?.on('data', (chunk: Buffer) => accept(chunk, true))
      child.stderr?.on('data', (chunk: Buffer) => accept(chunk, false))
      child.once('error', (error) => { spawnError = error.message })
      child.once('exit', (code, signal) => { exited = true; exitCode = code; exitSignal = signal })
      child.once('close', (code, signal) => { void finish(code, signal) })
      options.signal?.addEventListener('abort', abort, { once: true })
      if (options.signal?.aborted) abort()
      scheduleTimer()
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error)
      void finish(null)
    }
  })
}

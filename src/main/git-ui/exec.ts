import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import type { GitOutputEntry } from '../../shared/git-ui'
import type { GitOutput } from './output'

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
  lockRetryDelaysMs?: readonly number[]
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
  outputId?: string
}

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const LOCK_RETRY_DELAYS_MS = [300, 600, 1000, 1400, 1800]
const LOCK_CONFLICT = /^(?:(?:fatal|error):\s*)?(?:Unable to create '[^\r\n']*\.lock': File exists|Another git process seems to be running|(?:[^\r\n]*[\\/])?index\.lock(?:\r?$|: File exists))/im
const MAX_LOG_BYTES = 32 * 1024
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

function appendLog(current: string, text: string): { value: string; capped: boolean } {
  const available = MAX_LOG_BYTES - Buffer.byteLength(current)
  if (available <= 0) return { value: current, capped: true }
  const bytes = Buffer.from(text)
  if (bytes.length <= available) return { value: current + text, capped: bytes.length === available }
  return { value: current + new StringDecoder('utf8').write(bytes.subarray(0, available)), capped: true }
}

function formatCommand(cwd: string, args: string[]): string {
  return ['git', '-C', cwd, ...args].map((arg) => /[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg).join(' ')
}

export async function runGitStream(cwd: string, args: string[], options: GitStreamOptions = {}): Promise<GitStreamResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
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
    ...(options.backupPath ? { backupPath: options.backupPath } : {})
  } : undefined

  const delays = options.lockRetryDelaysMs ?? LOCK_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt++) {
    const canRetry = options.readOnly === false && attempt < Math.min(delays.length, LOCK_RETRY_DELAYS_MS.length)
    const result = await runAttempt(cwd, args, options, entry, deadline, canRetry)
    if (result) return result
    const wait = Math.min(delays[attempt], deadline - Date.now())
    if (wait > 0) {
      try { await delay(wait, undefined, { signal: options.signal }) } catch (error) {
        if (!options.signal?.aborted) throw error
      }
    }
  }
}

function runAttempt(cwd: string, args: string[], options: GitStreamOptions, entry: GitOutputEntry | undefined, deadline: number, canRetry: boolean): Promise<GitStreamResult | undefined> {
  const readOnly = options.readOnly !== false
  const maxBytes = options.maxBytes === undefined || !Number.isFinite(options.maxBytes)
    ? DEFAULT_MAX_BYTES : Math.max(0, Math.floor(options.maxBytes))
  const outputId = entry?.id
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    let timer: NodeJS.Timeout | undefined
    let closeGrace: NodeJS.Timeout | undefined
    let termination: Promise<boolean> | undefined
    let exited = false
    let exitCode: number | null = null
    let exitSignal: NodeJS.Signals | null = null
    let settled = false
    let captured = 0
    let truncated = false
    let cancelled = false
    let timedOut = false
    let stoppedForLimit = false
    let spawnError = ''
    let stdoutLog = ''
    let stderrLog = ''
    let stdoutLogCapped = false
    let stderrLogCapped = false
    const stdout: string[] = []
    const stdoutBuffers: Buffer[] = []
    const stderr: string[] = []
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const publish = (code: number | null = null, ok = false) => {
      if (!entry || !options.output) return
      options.output.record({
        ...entry,
        durationMs: Date.now() - entry.ts,
        ok,
        code,
        stdout: scrubSecrets(stdoutLog, options.redactSecrets),
        stderr: scrubSecrets(stderrLog, options.redactSecrets),
        ...(cancelled ? { cancelled: true } : {})
      })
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
    const addText = (text: string, isStdout: boolean) => {
      if (!text) return
      if (isStdout) {
        stdout.push(text)
        if (!stdoutLogCapped) {
          const next = appendLog(stdoutLog, text)
          stdoutLog = next.value
          stdoutLogCapped = next.capped
        }
      } else {
        stderr.push(text)
        if (!stderrLogCapped) {
          const next = appendLog(stderrLog, text)
          stderrLog = next.value
          stderrLogCapped = next.capped
        }
      }
    }
    const accept = (chunk: Buffer, isStdout: boolean) => {
      const wasTruncated = truncated
      const available = Math.max(0, maxBytes - captured)
      const retained = chunk.subarray(0, available)
      captured += retained.length
      if (isStdout && options.captureBuffer) stdoutBuffers.push(Buffer.from(retained))
      addText((isStdout ? stdoutDecoder : stderrDecoder).write(retained), isStdout)
      if (retained.length < chunk.length && !truncated) {
        truncated = true
        if (readOnly) { stoppedForLimit = true; stop() }
      }
      if (retained.length || !wasTruncated) publish()
    }
    const finish = async (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (closeGrace) clearTimeout(closeGrace)
      options.signal?.removeEventListener('abort', abort)
      const killed = termination ? await termination : false
      if (!truncated) {
        addText(stdoutDecoder.end(), true)
        addText(stderrDecoder.end(), false)
      }
      const diagnostics: string[] = []
      if (spawnError) diagnostics.push(spawnError)
      else if (timedOut) diagnostics.push(`Git command timed out after ${options.timeoutMs ?? DEFAULT_TIMEOUT_MS} ms`)
      if (termination && !killed && (code === null || cancelled || timedOut)) {
        diagnostics.push('Unable to terminate the Git process tree; child processes may still be running')
      }
      if (diagnostics.length) {
        const bytes = Buffer.from(`${stderr.length ? '\n' : ''}${diagnostics.join('\n')}`)
        const retained = bytes.subarray(0, Math.max(0, maxBytes - captured))
        addText(new StringDecoder('utf8').write(retained), false)
      }
      const stderrText = scrubSecrets(stderr.join(''), options.redactSecrets)
      const stdoutText = scrubSecrets(stdout.join(''), options.redactSecrets)
      if (canRetry && !cancelled && !timedOut && !spawnError && !truncated && !stdout.length
        && code !== null && code !== 0 && LOCK_CONFLICT.test(stderrText.trim())) {
        resolve(undefined)
        return
      }
      const limitedAndKilled = stoppedForLimit && killed && (process.platform === 'win32' || signal === 'SIGKILL')
      const ok = !cancelled && !timedOut && !spawnError && (code === 0 || limitedAndKilled)
      publish(code, ok)
      resolve({
        ok, code, stdout: stdoutText, stderr: stderrText, truncated, cancelled,
        ...(options.captureBuffer ? { stdoutBuffer: Buffer.concat(stdoutBuffers) } : {}),
        ...(outputId ? { outputId } : {})
      })
    }

    publish()
    if (options.signal?.aborted) {
      cancelled = true
      void finish(null)
      return
    }
    if (Date.now() >= deadline) {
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
      if (Number.isFinite(deadline)) {
        timer = setTimeout(() => { timedOut = true; stop() }, Math.max(0, deadline - Date.now()))
        timer.unref()
      }
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error)
      void finish(null)
    }
  })
}

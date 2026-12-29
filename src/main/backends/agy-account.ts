// agy CLI 账号快捷切换（官方命令路线：logout → login --no-browser → 授权码写回 stdin）
// 边界（刻意收窄）：只做手动触发的登录态切换——不读写 agy 的凭据存储、不注入 token、
// 不做任何自动轮换（不按配额/429 自动切号）。协议按 agy 1.5.29 实测固化：
// - `agy login --status`：已登录输出 `Signed in as <email> (Google OAuth).`，退出码 0；未登录退出码非 0。
// - `agy login --no-browser`：stdout 打印授权 URL（accounts.google.com 开头），随后阻塞读 stdin 一行；
//   授权码或整条回调 URL 原样写入即可；登录成功与否以 `agy login --status` 复查为准。
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import type { AgyAccountStatus, AgySwitchSessionView, AgySwitchState } from '../../shared/subscriptions'
import { resolveAgy } from './agy/locator'
import { agyProvider, type AgyLease } from './agy/coordination'
import { cliExecutionEnv } from './cli-common'
import type { ResolvedCli } from './cli-locator'

/** 等授权 URL 上限：agy 打印 URL 只在启动网络请求之后，给足 15s */
const AUTH_URL_TIMEOUT_MS = 15_000
/** 授权码换 token 的进程退出上限 */
const EXCHANGE_TIMEOUT_MS = 60_000
/** 会话闲置（停在 awaiting_code 无输入）自动取消并 kill */
const IDLE_TIMEOUT_MS = 10 * 60_000
/** failed 视图 error 字段截断（取进程输出末尾） */
const ERROR_TAIL_CHARS = 300
/** 会话累计输出内存上限（只保留末尾，供 error tail 取用） */
const OUTPUT_KEEP_CHARS = 4_000

/** `agy login --status` 输出解析：已登录取邮箱，其余一律视为未登录 */
export function parseAgyLoginStatus(text: string): { signedIn: boolean; email: string | null } {
  const match = /Signed in as (\S+) \(Google OAuth\)/.exec(text)
  if (!match) return { signedIn: false, email: null }
  return { signedIn: true, email: match[1] }
}

/** 去掉 ANSI 转义序列（CSI 与 OSC），避免终端控制码污染 URL 提取 */
const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g

/** 取输出里第一个 `https://accounts.google.com/` 开头的 URL（容忍行首缩进、尾部空白与 ANSI） */
export function extractAgyAuthUrl(text: string): string | null {
  const clean = text.replace(ANSI_PATTERN, '')
  const start = clean.indexOf('https://accounts.google.com/')
  if (start < 0) return null
  let end = clean.length
  const lineEnd = clean.indexOf('\n', start)
  if (lineEnd >= 0) end = lineEnd
  return clean.slice(start, end).trim() || null
}

/** 给 Google 授权页追加/覆盖 login_hint（预选目标账号）；非 accounts.google.com 或邮箱为空时原样返回 */
export function withLoginHint(url: string, email: string | null | undefined): string {
  const hint = email?.trim()
  if (!hint) return url
  try {
    const parsed = new URL(url)
    if (parsed.hostname.toLowerCase() !== 'accounts.google.com') return url
    parsed.searchParams.set('login_hint', hint)
    return parsed.toString()
  } catch {
    return url
  }
}

/** 一次性命令（status / logout）的结果：code 为进程退出码，spawnFailed 表示可执行文件都没跑起来 */
export interface AgyCommandResult {
  code: number
  stdout: string
  stderr: string
  spawnFailed?: boolean
}

/** `agy login --status` / `agy logout` 的可注入执行器 */
export type AgyCommandRunner = (args: string[]) => Promise<AgyCommandResult>

/** 交互式 `agy login --no-browser` 的回调句柄：onData 收 stdout/stderr 合并增量，onExit 收退出码 */
export interface AgyLoginHandlers {
  onData: (text: string) => void
  onExit: (code: number) => void
}

export interface AgyLoginHandle {
  writeStdin: (chunk: string) => void
  kill: () => void
}

/** 交互式登录进程的可注入启动器（默认实现走 node:child_process.spawn） */
export type AgyLoginSpawner = (args: string[], handlers: AgyLoginHandlers) => AgyLoginHandle

/** 定时器可注入对（smoke 用假定时器驱动超时/闲置路径） */
export interface AgyTimers {
  start: (fn: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}

const defaultTimers: AgyTimers = {
  start: (fn, ms) => {
    const handle = setTimeout(fn, ms)
    // 不阻塞应用退出：超时只是兜底清理，进程残留由 dispose 兜底
    handle.unref?.()
    return handle
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout)
}

export interface AgyAccountManagerOptions {
  /** 可执行文件解析；缺省用 src/main/backends/agy.ts 的 resolveAgy() */
  resolveCli?: () => ResolvedCli | null
  /** 一次性命令执行器（status/logout）；缺省 execFile + 15s 超时 */
  runCommand?: AgyCommandRunner
  /** 交互式登录进程启动器；缺省 spawn（stdin 保持打开，windowsHide） */
  spawnLogin?: AgyLoginSpawner
  /** 当前时间（会话活跃时间戳记录用） */
  now?: () => number
  /** 定时器对；缺省 setTimeout/clearTimeout（unref，不阻塞退出） */
  timers?: AgyTimers
  /** 账号状态变化（含切换完成）回调——IPC 层据此广播 agy-account:changed */
  onChange?: (status: AgyAccountStatus) => void
}

interface AgySwitchSession {
  id: string
  targetEmail: string | null
  state: AgySwitchState
  authUrl: string | null
  email: string | null
  error: string | null
  lease: AgyLease
  /** status、logout 和交互登录按顺序执行。取消可以先返回，进程未退出时仍保留占用。 */
  inFlight: boolean
  child: AgyLoginHandle | null
  /** stdout/stderr 合并累计（只保留末尾 OUTPUT_KEEP_CHARS） */
  output: string
  /** 由 spawn handlers 转发到当前阶段等待者的钩子（等待者随流程换接） */
  onData: ((text: string) => void) | null
  onExit: ((code: number) => void) | null
  idleTimer: { handle: unknown; active: boolean } | null
  lastActivityAt: number
}

/** 输出末尾截断（人话错误展示用）：去 ANSI、压平空白后取最后 ~300 字符 */
function outputTail(text: string, max = ERROR_TAIL_CHARS): string {
  const flat = text.replace(ANSI_PATTERN, '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? flat.slice(-max) : flat
}

/** 主进程侧 agy 账号切换管理器：依赖全部可注入，同一时间只允许一个切换会话 */
export class AgyAccountManager {
  private readonly resolveCli: () => ResolvedCli | null
  private readonly runCommand: AgyCommandRunner
  private readonly spawnLogin: AgyLoginSpawner
  private readonly now: () => number
  private readonly timers: AgyTimers
  private readonly onChange?: (status: AgyAccountStatus) => void
  private active: AgySwitchSession | null = null
  private replacing?: AbortController
  private lastStatus: AgyAccountStatus = { installed: false, email: null }

  constructor(options: AgyAccountManagerOptions = {}) {
    this.resolveCli = options.resolveCli ?? (() => resolveAgy())
    this.runCommand = options.runCommand ?? AgyAccountManager.defaultRunCommand(this.resolveCli)
    this.spawnLogin = options.spawnLogin ?? AgyAccountManager.defaultSpawnLogin(this.resolveCli)
    this.now = options.now ?? Date.now
    this.timers = options.timers ?? defaultTimers
    this.onChange = options.onChange
  }

  /** 默认一次性命令执行器：execFile + windowsHide + 15s 超时 + Electron fallback 环境；ENOENT 归一为 spawnFailed */
  private static defaultRunCommand(resolveCli: () => ResolvedCli | null): AgyCommandRunner {
    return (args) => new Promise((resolve) => {
      const resolved = resolveCli()
      if (!resolved) return resolve({ code: -1, stdout: '', stderr: 'agy 未安装', spawnFailed: true })
      let result: AgyCommandResult
      const child = execFile(resolved.command, [...resolved.prefixArgs, ...args], { timeout: 15_000, windowsHide: true, encoding: 'utf8', env: cliExecutionEnv(resolved.command) }, (err, stdout, stderr) => {
        if (err && err.code === 'ENOENT') {
          result = { code: -1, stdout: '', stderr: String(err.message), spawnFailed: true }
          return
        }
        result = {
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '')
        }
      })
      child.once('close', () => resolve(result))
      child.stdin?.on('error', () => {})
      child.stdin?.end()
    })
  }

  /** 默认交互式登录进程：stdin 保持打开，stdout/stderr 合并转发，close 确认退出；带 Electron fallback 环境。 */
  private static defaultSpawnLogin(resolveCli: () => ResolvedCli | null): AgyLoginSpawner {
    return (args, handlers) => {
      const resolved = resolveCli()
      if (!resolved) {
        // status 已确认安装才会走到这里；竞态兜底：立即回报失败退出
        const handle: AgyLoginHandle = { writeStdin: () => {}, kill: () => {} }
        queueMicrotask(() => handlers.onExit(-1))
        return handle
      }
      const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: cliExecutionEnv(resolved.command) })
      child.stdout?.on('data', (chunk) => handlers.onData(String(chunk)))
      child.stderr?.on('data', (chunk) => handlers.onData(String(chunk)))
      // spawn 失败也会收到 close。kill 失败产生的 error 不能当成已退出。
      child.on('error', () => {})
      child.stdin?.on('error', () => {})
      child.once('close', (code) => handlers.onExit(typeof code === 'number' ? code : -1))
      return {
        writeStdin: (chunk) => { child.stdin?.write(chunk) },
        kill: () => { try { child.kill() } catch {} }
      }
    }
  }

  /** 查询当前登录态：未安装 → installed:false；已登录与否以退出码 + 输出解析双重确认 */
  async status(): Promise<AgyAccountStatus> {
    const resolved = this.resolveCli()
    if (!resolved) {
      this.lastStatus = { installed: false, email: null }
      return this.lastStatus
    }
    const lease = agyProvider().tryAcquire()
    if (!lease) return { installed: true, email: this.lastStatus.email }
    try {
      this.lastStatus = await this.readStatus()
      return this.lastStatus
    } finally {
      lease.release()
    }
  }

  /** 切换事务内复用持有的目录占用，避免 status 在自身的独占区间再次申请。 */
  private async readStatus(session?: AgySwitchSession): Promise<AgyAccountStatus> {
    const args = ['login', '--status']
    const result = session ? await this.switchCommand(session, args) : await this.runCommand(args)
    const parsed = parseAgyLoginStatus(`${result.stdout}\n${result.stderr}`)
    const signedIn = result.code === 0 && parsed.signedIn
    return { installed: !result.spawnFailed, email: signedIn ? parsed.email : null }
  }

  private async switchCommand(session: AgySwitchSession, args: string[]): Promise<AgyCommandResult> {
    session.inFlight = true
    try {
      return await this.runCommand(args)
    } finally {
      this.processExited(session)
    }
  }

  private processExited(session: AgySwitchSession): void {
    session.inFlight = false
    if (this.active !== session) session.lease.release()
  }

  /**
   * 开始一次账号切换：同一时间只允许一个会话（新的开始前先取消旧的）。
   * 已登录且就是目标账号（大小写不敏感）→ 直接返回 done，不执行 logout；
   * 否则已登录先 logout，再 spawn `agy login --no-browser` 等授权 URL（15s 上限）。
   */
  async startSwitch(targetEmail?: string): Promise<AgySwitchSessionView> {
    const target = targetEmail?.trim() ? targetEmail.trim() : null
    this.replacing?.abort()
    const previous = this.active
    if (previous) this.cancel(previous.id)

    if (!this.resolveCli()) {
      this.lastStatus = { installed: false, email: null }
      return { sessionId: '', state: 'failed', targetEmail: target, authUrl: null, email: null, error: '未找到 agy CLI，请先安装 Antigravity CLI' }
    }
    const provider = agyProvider()
    let lease = provider.tryAcquire()
    // 同一管理器替换旧会话时给刚发出的 kill 留出退出窗口，其他冲突直接返回忙。
    if (!lease && previous?.inFlight) {
      const waiting = new AbortController()
      this.replacing = waiting
      try {
        await provider.waitForRelease(waiting.signal, performance.now() + 2_000)
        waiting.signal.throwIfAborted()
        lease = provider.tryAcquire()
      } catch {
        if (waiting.signal.aborted) {
          return { sessionId: '', state: 'cancelled', targetEmail: target, authUrl: null, email: null, error: null }
        }
      } finally {
        if (this.replacing === waiting) this.replacing = undefined
      }
    }
    if (!lease) {
      return { sessionId: '', state: 'failed', targetEmail: target, authUrl: null, email: null, error: 'agy 数据目录使用中，请在当前操作结束后重试切换账号' }
    }
    const session: AgySwitchSession = {
      id: randomUUID(),
      targetEmail: target,
      state: 'preparing',
      authUrl: null,
      email: null,
      error: null,
      lease,
      inFlight: false,
      child: null,
      output: '',
      onData: null,
      onExit: null,
      idleTimer: null,
      lastActivityAt: this.now()
    }
    this.active = session
    try {
      const status = await this.readStatus(session)
      if (this.active !== session) return this.viewOf(session)
      this.lastStatus = status
      if (!status.installed) {
        return { ...this.finish(session, 'failed', { error: '未找到 agy CLI，请先安装 Antigravity CLI' }), sessionId: '' }
      }
      if (status.email && target && status.email.toLowerCase() === target.toLowerCase()) {
        return { ...this.finish(session, 'done', { email: status.email }), sessionId: '' }
      }
      if (status.email) {
        // logout 偶有非零退出，沿用登录后 status 复查裁决。
        await this.switchCommand(session, ['logout'])
        if (this.active !== session) return this.viewOf(session)
        this.lastStatus = { installed: true, email: null }
      }
      return await this.waitForAuthUrl(session)
    } catch (err) {
      return this.finish(session, 'failed', { error: outputTail(String(err)) })
    }
  }

  private async waitForAuthUrl(session: AgySwitchSession): Promise<AgySwitchSessionView> {
    // 等授权 URL：onData 累计输出并扫描；onExit（超时 kill / 进程早退）→ 失败
    const url = await new Promise<string | null>((resolveWait) => {
      let settled = false
      let waitTimer: { handle: unknown; active: boolean } | null = null
      const finish = (value: string | null) => {
        if (settled) return
        settled = true
        if (waitTimer) this.timers.clear(waitTimer.handle)
        waitTimer = null
        resolveWait(value)
      }
      waitTimer = this.track(() => finish(null), AUTH_URL_TIMEOUT_MS)
      session.onData = (text) => {
        session.output = this.appendOutput(session.output, text)
        const found = extractAgyAuthUrl(session.output)
        // URL 到手即结束等待：登录进程保持存活（正阻塞读 stdin），授权码还要写给它
        if (found) finish(found)
      }
      session.onExit = () => finish(null)
      session.inFlight = true
      let exited = false
      try {
        session.child = this.spawnLogin(['login', '--no-browser'], {
          onData: (text) => session.onData?.(text),
          onExit: (code) => {
            if (exited) return
            exited = true
            this.processExited(session)
            if (this.active === session && session.state === 'awaiting_code') {
              this.finish(session, 'failed', { error: outputTail(session.output) || 'agy 登录进程提前退出' })
            } else {
              session.onExit?.(code)
            }
          }
        })
      } catch (err) {
        this.processExited(session)
        throw err
      }
    })

    // 等待期间被 cancel：会话已不在册，如实回报 cancelled 快照
    if (this.active !== session) {
      return this.viewOf(session)
    }

    if (!url || !session.inFlight) {
      return this.finish(session, 'failed', { error: outputTail(session.output) || '15 秒内未拿到 agy 授权链接' })
    }

    session.state = 'awaiting_code'
    session.authUrl = url
    session.lastActivityAt = this.now()
    this.armIdle(session)
    this.emitChange()
    return this.viewOf(session)
  }

  /** 提交授权码（或整条回调 URL）：写 stdin → 等退出（60s 上限）→ status 复查定终态 */
  async submitCode(sessionId: string, code: string): Promise<AgySwitchSessionView> {
    const session = this.active
    if (!session || session.id !== sessionId) throw new Error('没有进行中的切换会话')
    if (session.state !== 'awaiting_code') throw new Error(`当前会话状态不接受授权码: ${session.state}`)
    const trimmed = code.trim()
    if (!trimmed) throw new Error('授权码不能为空')

    this.disarmIdle(session)
    session.state = 'exchanging'
    session.lastActivityAt = this.now()
    this.emitChange()

    if (this.active !== session) return this.viewOf(session)
    // 先接线退出等待，写完 stdin 再 await。超时直接失败，等真实退出后才允许其他命令启动。
    const exited = new Promise<void>((resolveWait) => {
      let settled = false
      let timer: { handle: unknown; active: boolean } | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer) this.timers.clear(timer.handle)
        resolveWait()
      }
      timer = this.track(() => {
        this.finish(session, 'failed', { error: '等待 agy 登录进程退出超时，请重试' })
      }, EXCHANGE_TIMEOUT_MS)
      session.onExit = () => finish()
    })
    try {
      session.child?.writeStdin(`${trimmed}\n`)
      await exited
      if (this.active !== session) return this.viewOf(session)
      const status = await this.readStatus(session)
      if (this.active !== session) return this.viewOf(session)
      this.lastStatus = status
      if (status.email) return this.finish(session, 'done', { email: status.email })
      return this.finish(session, 'failed', { error: outputTail(session.output) || 'agy 登录未完成，请重试' })
    } catch (err) {
      return this.finish(session, 'failed', { error: outputTail(String(err)) })
    }
  }

  /** 手动取消：kill 进程、清会话；会话不存在返回 { ok:false } */
  cancel(sessionId: string): { ok: boolean } {
    const session = this.active
    if (!session || session.id !== sessionId) return { ok: false }
    this.finish(session, 'cancelled')
    return { ok: true }
  }

  /** 应用退出前清理：kill 残留登录进程与定时器 */
  dispose(): void {
    this.replacing?.abort()
    if (this.active) this.cancel(this.active.id)
  }

  // --- 内部 ---

  private track(fn: () => void, ms: number): { handle: unknown; active: boolean } {
    const entry = { handle: undefined as unknown, active: true }
    entry.handle = this.timers.start(() => {
      entry.active = false
      fn()
    }, ms)
    return entry
  }

  private armIdle(session: AgySwitchSession): void {
    this.disarmIdle(session)
    // 闲置定时器就是闲置判定本身：提交/取消/终态都会 disarm，触发即代表停在 awaiting_code 超过 10 分钟
    session.idleTimer = this.track(() => {
      if (this.active === session && session.state === 'awaiting_code') {
        this.finish(session, 'cancelled')
      }
    }, IDLE_TIMEOUT_MS)
  }

  private disarmIdle(session: AgySwitchSession): void {
    if (session.idleTimer?.active) this.timers.clear(session.idleTimer.handle)
    session.idleTimer = null
  }

  private appendOutput(current: string, text: string): string {
    const merged = (current + text).slice(-OUTPUT_KEEP_CHARS)
    return merged
  }

  /** 终态收尾：kill 残留进程、清定时器、摘除会话、广播状态；在等退出/授权 URL 的等待方由 pendingExit 立即唤醒 */
  private finish(session: AgySwitchSession, state: AgySwitchState, patch?: { error?: string; email?: string }): AgySwitchSessionView {
    if (this.active !== session) return this.viewOf(session)
    this.disarmIdle(session)
    // 先摘钩子再 kill：真实退出只归还占用，等待方改由 pendingExit(-1) 立即唤醒
    // （-1 沿用「无真实退出码」哨兵，两个等待闭包都不读该参数），取消/失败绝不等 15s/60s 超时定时器。
    // 已 settle 的等待闭包自带幂等守卫，重复调用无副作用。
    const pendingExit = session.onExit
    session.onExit = null
    session.onData = null
    const child = session.child
    session.child = null
    session.state = state
    if (patch?.error) session.error = patch.error
    if (patch?.email) session.email = patch.email
    this.active = null
    try { child?.kill() } catch {}
    pendingExit?.(-1)
    if (!session.inFlight) session.lease.release()
    this.emitChange()
    return this.viewOf(session)
  }

  private viewOf(session: AgySwitchSession): AgySwitchSessionView {
    return {
      sessionId: session.id,
      state: session.state,
      targetEmail: session.targetEmail,
      authUrl: session.state === 'awaiting_code' ? session.authUrl : null,
      email: session.state === 'done' ? session.email : null,
      error: session.error
    }
  }

  private emitChange(): void {
    this.onChange?.(this.lastStatus)
  }
}

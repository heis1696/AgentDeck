import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  classifyGitAuthFailure,
  defaultGitPatUsername,
  detectGitCredentialProvider,
  looksLikeGitPat,
  normalizeGitCredentialHost,
  sanitizeGitOutput,
  type GitAuthFailureHint,
  type GitCredentialDeleteInput,
  type GitCredentialEntry,
  type GitCredentialListData,
  type GitCredentialMode,
  type GitCredentialProvider,
  type GitCredentialSaveInput,
  type GitCredentialSystemLoginData,
  type GitCredentialSystemLoginInput,
  type GitSyncEphemeralCredential,
  type GitUiResult
} from '../../shared/git-ui'
import { runGitStream } from './exec'

export interface GitCredentialCrypto {
  isEncryptionAvailable: () => boolean
  encrypt: (plain: string) => string
  decrypt: (cipher: string) => string
}

interface StoredCredentialRecord {
  id: string
  host: string
  username: string
  /** pat = 访问令牌（2FA 推荐）；password = 账号密码；system = 交给系统凭据管理器 (GCM) 托管（绝不落盘秘钥） */
  mode: GitCredentialMode
  /** 可选平台提示（如企业自建 GitLab 记住为 'gitlab'，用于唤醒 GCM 对应 OAuth 协议） */
  provider?: GitCredentialProvider
  /** 仅 pat/password 模式存在（已加密）；mode='system' 时不存秘钥、不要求加密可用 */
  secret?: string
  updatedAt: number
}

export interface CredentialSession {
  internalArgs: string[]
  env: NodeJS.ProcessEnv
  redactSecrets: string[]
  dispose: () => Promise<void>
}

/** 探测本机 Git 是否配置了系统凭据管理器（credential.helper）的结果 */
export interface SystemHelperInfo {
  available: boolean
  /** 最后一个生效 helper 的展示名（如 'manager' / 'store'） */
  name?: string
}

/** 可注入的 git 命令执行器（供 interactiveSystemLogin 等在测试中替换，绝不携带 output 防止明文入日志） */
export type GitCredentialCommandRunner = (options: {
  cwd: string
  args: string[]
  input?: string
  env?: NodeJS.ProcessEnv
  internalArgs?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
}) => Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; cancelled: boolean }>

type GitFailure = Extract<GitUiResult<never>, { ok: false }>

const CREDENTIALS_FILE = 'git-credentials.json'
const HELPER_FILE = 'git-cred-helper.cjs'
const CONTROL = /[\x00-\x1f\x7f]/
const MAX_BODY_BYTES = 16 * 1024
const MAX_CREDENTIAL_USES = 4
const CREDENTIAL_PROVIDERS: readonly GitCredentialProvider[] = ['gitlab', 'github', 'gitea', 'gitee', 'bitbucket', 'azure', 'generic']
/** GCM（Git Credential Manager）内置支持 provider 提示的平台 */
const GCM_BUILTIN_PROVIDERS: readonly GitCredentialProvider[] = ['gitlab', 'github', 'bitbucket', 'azure']

export function isGcmBuiltinProvider(provider: GitCredentialProvider): boolean {
  return GCM_BUILTIN_PROVIDERS.includes(provider)
}

const AUTH_HINT_MESSAGES: Record<GitAuthFailureHint, string> = {
  'two-factor-required': '远端要求双重验证（2FA）：账号密码登录已被拒绝，请改用「访问令牌 (PAT)」方式，或用「系统登录」通过浏览器完成 2FA/OAuth 认证。',
  'token-scope': '访问令牌已过期或权限不足：请重新生成包含 read_repository / write_repository 权限的令牌后再试。',
  'gcm-oauth-unconfigured': '系统凭据管理器的 OAuth 登录未配置（常见于企业自建 GitLab 未注册 OAuth 应用），请改用「访问令牌 (PAT)」方式登录。',
  'gcm-unavailable': '本机 Git 未配置系统凭据管理器（credential.helper），请改用「访问令牌 (PAT)」方式登录。',
  'interactive-cancelled': '登录窗口已取消，未获取到凭据；可重试或改用「访问令牌 (PAT)」方式登录。',
  'invalid-credentials': '远端认证失败，请检查用户名、令牌或仓库访问权限。'
}

/** 认证失败细粒度提示对应的中文引导首行（错误详情始终附在后续行） */
export function gitAuthHintMessage(hint: GitAuthFailureHint): string {
  return AUTH_HINT_MESSAGES[hint]
}

// 无秘钥静态脚本：仅把 Git credential stdin 转发给本机临时 127.0.0.1 认证端口，绝不落盘任何密码或 token。
const HELPER_SCRIPT = `'use strict'
const http = require('node:http')
const op = process.argv[2] || ''
if (op !== 'get' && op !== 'erase') process.exit(0)
const port = Number(process.env.AGENTDECK_GIT_CRED_PORT || '0')
const token = process.env.AGENTDECK_GIT_CRED_TOKEN || ''
if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) process.exit(0)
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (raw.length < 16384) raw += chunk
})
process.stdin.on('end', () => {
  const body = JSON.stringify({ op, input: raw })
  const req = http.request({
    hostname: '127.0.0.1',
    port,
    path: '/credential',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      Authorization: 'Bearer ' + token
    }
  }, (res) => {
    let out = ''
    res.setEncoding('utf8')
    res.on('data', (chunk) => { out += chunk })
    res.on('end', () => {
      if (res.statusCode === 200 && out) process.stdout.write(out)
    })
  })
  req.setTimeout(5000, () => req.destroy())
  req.on('error', () => {})
  req.end(body)
})
`

function validField(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !!value.trim() && !CONTROL.test(value)
}

async function assertNotSymlink(filePath: string): Promise<void> {
  try {
    const stat = await lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('凭据存储路径不安全')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

async function atomicWriteSecretFile(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await assertNotSymlink(filePath)
  const tmpPath = `${filePath}.${randomUUID()}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    await rename(tmpPath, filePath)
    if (process.platform !== 'win32') await chmod(filePath, 0o600).catch(() => {})
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

function parseCredentialOrigin(input: string): string | null {
  const fields = new Map<string, string>()
  for (const line of input.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq > 0) fields.set(line.slice(0, eq).trim().toLowerCase(), line.slice(eq + 1))
  }
  const url = fields.get('url')
  if (url) return normalizeGitCredentialHost(url)
  const protocol = fields.get('protocol')
  const host = fields.get('host')
  if (!protocol || !host) return null
  return normalizeGitCredentialHost(`${protocol}://${host}`)
}

function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function safeUsername(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL, '').trim().slice(0, 512)
}

/** 从多候选中挑选落盘 provider：非 generic 的显式值优先，其次沿用历史非 generic 值 */
function pickStoredProvider(...candidates: Array<GitCredentialProvider | undefined>): GitCredentialProvider | undefined {
  const nonGeneric = candidates.find((candidate) => candidate && candidate !== 'generic')
  if (nonGeneric) return nonGeneric
  return candidates.find((candidate) => candidate !== undefined)
}

/** 解析规范化 Origin（protocol://host[:port]）为 credential 协议字段 */
function parseOriginParts(origin: string): { protocol: string; host: string } | null {
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    const port = url.port ? `:${url.port}` : ''
    return { protocol: url.protocol.slice(0, -1), host: `${url.hostname.toLowerCase()}${port}` }
  } catch {
    return null
  }
}

/** 与系统凭据交互的 git 命令默认跑在中性目录（home），避免继承仓库本地配置 */
function neutralGitDir(): string {
  try { return os.homedir() || process.cwd() } catch { return process.cwd() }
}

const defaultSystemCommandRunner: GitCredentialCommandRunner = options =>
  runGitStream(options.cwd, options.args, {
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.internalArgs?.length ? { internalArgs: options.internalArgs } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {})
  })

/**
 * 解析 `git config --get-all credential.helper` 原始多行输出。
 * 遵循 git 语义：空字符串值（如 `credential.helper=`）会重置之前定义的全部 helper，
 * 仅保留最后一次重置之后仍生效的 helper 列表（输出末尾的单个换行不算空值）。
 */
export function parseSystemHelperValues(raw: string): string[] {
  const effective: string[] = []
  const lines = raw.replace(/\r?\n$/, '').split(/\r?\n/)
  for (const line of lines) {
    const value = line.trim()
    if (!value) {
      effective.length = 0
      continue
    }
    effective.push(value)
  }
  return effective
}

function helperDisplayName(value: string): string {
  const token = value.replace(/^!/, '').trim().split(/\s+/)[0] ?? ''
  return token.replace(/^["']+|["']+$/g, '').slice(0, 64)
}

/** 静默探测本机 Git 是否配置了系统凭据管理器（credential.helper），超时 5s、绝不写命令日志 */
export async function detectSystemHelper(signal?: AbortSignal): Promise<SystemHelperInfo> {
  let stdout = ''
  try {
    const result = await runGitStream(neutralGitDir(), ['config', '--get-all', 'credential.helper'],
      { timeoutMs: 5000, ...(signal ? { signal } : {}) })
    if (!result.ok) return { available: false }
    stdout = result.stdout
  } catch {
    return { available: false }
  }
  const helpers = parseSystemHelperValues(stdout)
  const last = helpers.at(-1)
  if (!last) return { available: false }
  return { available: true, name: helperDisplayName(last) }
}

/** 系统登录失败的结构化诊断：绝不泄露任何密码/令牌，输出脱敏后的原始报错 */
function systemLoginFailure(host: string, provider: GitCredentialProvider | undefined, stderr: string): GitFailure {
  const text = sanitizeGitOutput(stderr.trim() || '系统凭据登录失败')
  const classified = classifyGitAuthFailure(text)
  if (!classified.authRequired && /could not resolve host|failed to connect|connection (?:refused|reset|timed out)|\btimed?\s*out\b/i.test(text)) {
    return {
      ok: false,
      code: /\btimed?\s*out\b/i.test(text) ? 'timeout' : 'git-failed',
      error: `无法连接远端服务器 ${host}，请检查网络或代理设置。\n${text}`
    }
  }
  const hint = classified.hint ?? 'invalid-credentials'
  const providerHint = classified.providerHint ?? provider
  return {
    ok: false,
    code: 'auth-required',
    error: `${gitAuthHintMessage(hint)}\n${text}`,
    authRequired: true,
    authHost: host,
    authHint: hint,
    ...(providerHint ? { authProviderHint: providerHint } : {})
  }
}

export class GitCredentialVault {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly userData: string,
    private readonly crypto?: GitCredentialCrypto
  ) {}

  private get storePath(): string {
    return path.join(this.userData, CREDENTIALS_FILE)
  }

  private get helperPath(): string {
    return path.join(this.userData, HELPER_FILE)
  }

  isEncryptionAvailable(): boolean {
    try {
      return this.crypto?.isEncryptionAvailable() === true
    } catch {
      return false
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readRecords(): Promise<StoredCredentialRecord[]> {
    try {
      await assertNotSymlink(this.storePath)
      const raw = await readFile(this.storePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      const records: StoredCredentialRecord[] = []
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Partial<StoredCredentialRecord>
        const host = typeof rec.host === 'string' ? normalizeGitCredentialHost(rec.host) : null
        if (typeof rec.id !== 'string' || !rec.id || !host) continue
        // 向后兼容：旧记录无 mode 字段，默认按 'password' 解析
        const mode: GitCredentialMode = rec.mode === 'pat' || rec.mode === 'password' || rec.mode === 'system' ? rec.mode : 'password'
        const provider = typeof rec.provider === 'string' && (CREDENTIAL_PROVIDERS as readonly string[]).includes(rec.provider)
          ? rec.provider as GitCredentialProvider
          : undefined
        const rawUsername = typeof rec.username === 'string' ? rec.username : ''
        if (mode === 'system') {
          // system 模式：username 允许为空字符串、不需要秘钥；读取时彻底丢弃任何残留密文
          if (rawUsername.length > 512 || CONTROL.test(rawUsername)) continue
          records.push({
            id: rec.id, host, username: rawUsername, mode,
            updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
            ...(provider ? { provider } : {})
          })
          continue
        }
        if (!validField(rawUsername, 512) || typeof rec.secret !== 'string' || !rec.secret) continue
        records.push({
          id: rec.id, host, username: rawUsername, mode,
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
          ...(provider ? { provider } : {}),
          secret: rec.secret
        })
      }
      return records
    } catch {
      return []
    }
  }

  async list(): Promise<GitUiResult<GitCredentialListData>> {
    const [records, helper] = await Promise.all([
      this.enqueue(() => this.readRecords()),
      detectSystemHelper()
    ])
    const entries: GitCredentialEntry[] = records
      .map(({ id, host, username, mode, provider, updatedAt }) => ({ id, host, username, mode, updatedAt, ...(provider ? { provider } : {}) }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return {
      ok: true,
      data: {
        entries,
        encryptionAvailable: this.isEncryptionAvailable(),
        systemHelperAvailable: helper.available,
        ...(helper.name ? { systemHelperName: helper.name } : {})
      }
    }
  }

  async save(input: GitCredentialSaveInput): Promise<GitUiResult<GitCredentialEntry>> {
    const host = normalizeGitCredentialHost(input.host)
    if (!host) return { ok: false, code: 'bad-request', error: '请输入合法的 http:// 或 https:// 远端服务器地址' }
    const effectiveProvider = input.provider ?? detectGitCredentialProvider(host)
    const provider = pickStoredProvider(effectiveProvider, input.provider)
    const usernameRaw = typeof input.username === 'string' ? input.username.trim() : ''
    if (usernameRaw.length > 512 || CONTROL.test(usernameRaw)) {
      return { ok: false, code: 'bad-request', error: '用户名不能包含换行或控制字符' }
    }

    // 未显式传 mode 时，令牌形态秘钥自动归类为 'pat'，否则视为账号密码
    const mode: GitCredentialMode = input.mode === 'system' ? 'system'
      : input.mode === 'pat' ? 'pat'
      : input.mode === 'password' ? 'password'
      : looksLikeGitPat(input.secret ?? '') ? 'pat'
      : 'password'

    if (mode === 'system') {
      // 系统托管：无需秘钥、无需系统加密可用，写入并彻底清除该 host 旧密文
      return this.enqueue(async (): Promise<GitUiResult<GitCredentialEntry>> => {
        const records = await this.readRecords()
        const now = Date.now()
        const existing = records.find((record) => record.host === host)
        const id = existing?.id || `cred_${randomUUID().replace(/-/g, '')}`
        const next: StoredCredentialRecord = {
          id, host, username: usernameRaw, mode: 'system', updatedAt: now,
          ...(provider ? { provider } : {})
        }
        const updated = existing
          ? records.map((record) => (record.id === id ? next : record))
          : [next, ...records]
        await atomicWriteSecretFile(this.storePath, JSON.stringify(updated, null, 2))
        return { ok: true, data: { id, host, username: usernameRaw, mode: 'system', updatedAt: now, ...(provider ? { provider } : {}) } }
      })
    }

    if (!validField(input.secret, 4096)) return { ok: false, code: 'bad-request', error: '密码或令牌不能为空且不能包含换行或控制字符' }
    let username = usernameRaw
    if (!username) {
      if (mode !== 'pat') return { ok: false, code: 'bad-request', error: '用户名不能为空且不能包含换行或控制字符' }
      username = defaultGitPatUsername(effectiveProvider)
      if (!username) {
        return { ok: false, code: 'bad-request', error: '该平台使用令牌登录时需填写登录用户名或邮箱' }
      }
    }
    if (!this.isEncryptionAvailable() || !this.crypto) {
      return {
        ok: false,
        code: 'unsupported',
        error: '当前系统不支持操作系统加密，无法安全保存密码；可取消勾选「记住到密码库」仅本次登录'
      }
    }
    let encrypted: string
    try {
      encrypted = this.crypto.encrypt(input.secret)
    } catch {
      return { ok: false, code: 'unsupported', error: '系统加密失败，未写入凭据' }
    }
    if (!encrypted || encrypted === input.secret) {
      return { ok: false, code: 'unsupported', error: '系统加密不可用，拒绝以明文保存凭据' }
    }
    return this.enqueue(async (): Promise<GitUiResult<GitCredentialEntry>> => {
      const records = await this.readRecords()
      const now = Date.now()
      const existing = records.find((record) => record.host === host)
      const id = existing?.id || `cred_${randomUUID().replace(/-/g, '')}`
      const next: StoredCredentialRecord = {
        id, host, username, mode, updatedAt: now,
        ...(provider ? { provider } : {}),
        secret: encrypted
      }
      const updated = existing
        ? records.map((record) => (record.id === id ? next : record))
        : [next, ...records]
      await atomicWriteSecretFile(this.storePath, JSON.stringify(updated, null, 2))
      return { ok: true, data: { id, host, username, mode, updatedAt: now, ...(provider ? { provider } : {}) } }
    })
  }

  async delete(input: GitCredentialDeleteInput): Promise<GitUiResult<{ deleted: boolean }>> {
    if (typeof input.id !== 'string' || !input.id.trim()) {
      return { ok: false, code: 'bad-request', error: '无效的凭据编号' }
    }
    return this.enqueue(async (): Promise<GitUiResult<{ deleted: boolean }>> => {
      const records = await this.readRecords()
      const remaining = records.filter((record) => record.id !== input.id)
      const deleted = remaining.length !== records.length
      if (deleted) {
        await atomicWriteSecretFile(this.storePath, JSON.stringify(remaining, null, 2))
      }
      return { ok: true, data: { deleted } }
    })
  }

  /** 仅限主进程内部同步使用，绝不通过 IPC 暴露 */
  async resolve(origin: string): Promise<GitSyncEphemeralCredential | null> {
    const host = normalizeGitCredentialHost(origin)
    if (!host || !this.isEncryptionAvailable() || !this.crypto) return null
    const records = await this.enqueue(() => this.readRecords())
    const found = records.find((record) => record.host === host)
    // 核心修复：mode='system' 表示交给系统凭据管理器托管，绝不创建本地 helper 覆盖系统 GCM
    if (!found || found.mode === 'system' || !found.secret) return null
    let secret = ''
    try {
      secret = this.crypto.decrypt(found.secret)
    } catch {
      return null
    }
    if (!validField(secret, 4096)) return null
    const provider = found.provider && found.provider !== 'generic' ? found.provider : undefined
    return {
      username: found.username,
      secret,
      mode: found.mode === 'pat' ? 'pat' : 'password',
      ...(provider ? { provider } : {})
    }
  }

  /** 查询某 host 的凭据策略（模式/平台/用户名），无需解密、绝不返回秘钥 */
  async getPolicy(origin: string): Promise<{ mode: GitCredentialMode; provider?: GitCredentialProvider; username: string } | null> {
    const host = normalizeGitCredentialHost(origin)
    if (!host) return null
    const records = await this.enqueue(() => this.readRecords())
    const found = records.find((record) => record.host === host)
    if (!found) return null
    return {
      mode: found.mode,
      username: found.username,
      ...(found.provider ? { provider: found.provider } : {})
    }
  }

  /** 将指定 host 切换为系统凭据管理器托管：清除同 host 旧密文，保留/写入探测到的用户名 */
  async markSystemManaged(
    origin: string,
    options?: { username?: string; provider?: GitCredentialProvider }
  ): Promise<GitUiResult<GitCredentialEntry>> {
    const host = normalizeGitCredentialHost(origin)
    if (!host) return { ok: false, code: 'bad-request', error: '无效的远端服务器地址' }
    return this.enqueue(async (): Promise<GitUiResult<GitCredentialEntry>> => {
      const records = await this.readRecords()
      const now = Date.now()
      const existing = records.find((record) => record.host === host)
      const id = existing?.id || `cred_${randomUUID().replace(/-/g, '')}`
      const username = safeUsername(options?.username) || safeUsername(existing?.username)
      const provider = pickStoredProvider(options?.provider, existing?.provider)
      const next: StoredCredentialRecord = {
        id, host, username, mode: 'system', updatedAt: now,
        ...(provider ? { provider } : {})
      }
      const updated = existing
        ? records.map((record) => (record.id === id ? next : record))
        : [next, ...records]
      await atomicWriteSecretFile(this.storePath, JSON.stringify(updated, null, 2))
      return { ok: true, data: { id, host, username, mode: 'system', updatedAt: now, ...(provider ? { provider } : {}) } }
    })
  }

  /**
   * 清除系统凭据管理器中该 host 的旧缓存（切换账号 / 2FA 过期后强制重新登录）。
   * 先按 generic 清一次；若平台属于 GCM 内置支持，再用 -c credential.<origin>.provider=<p> 清特定 provider 缓存。
   */
  async rejectSystemCredential(
    origin: string,
    options?: { provider?: GitCredentialProvider; signal?: AbortSignal; runCommand?: GitCredentialCommandRunner }
  ): Promise<void> {
    const host = normalizeGitCredentialHost(origin)
    const parts = host ? parseOriginParts(host) : null
    if (!host || !parts) return
    const run = options?.runCommand ?? defaultSystemCommandRunner
    const attempt = async (internalArgs?: readonly string[]): Promise<void> => {
      try {
        await run({
          cwd: neutralGitDir(),
          args: ['credential', 'reject'],
          input: `protocol=${parts.protocol}\nhost=${parts.host}\n\n`,
          env: { GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' },
          ...(internalArgs?.length ? { internalArgs } : {}),
          timeoutMs: 10_000,
          ...(options?.signal ? { signal: options.signal } : {})
        })
      } catch {}
    }
    await attempt()
    if (options?.provider && isGcmBuiltinProvider(options.provider)) {
      await attempt(['-c', `credential.${host}.provider=${options.provider}`])
    }
  }

  /**
   * 静默非交互探测系统凭据管理器中该 host 的已存用户名：
   * 只提取 username= 行，立即丢弃其余内容（绝不记录日志、绝不返回 password）。
   */
  async probeSystemUsername(
    origin: string,
    options?: { provider?: GitCredentialProvider; signal?: AbortSignal; runCommand?: GitCredentialCommandRunner }
  ): Promise<string | undefined> {
    const host = normalizeGitCredentialHost(origin)
    const parts = host ? parseOriginParts(host) : null
    if (!host || !parts) return undefined
    const providerArgs = options?.provider && isGcmBuiltinProvider(options.provider)
      ? ['-c', `credential.${host}.provider=${options.provider}`]
      : undefined
    try {
      const result = await (options?.runCommand ?? defaultSystemCommandRunner)({
        cwd: neutralGitDir(),
        args: ['credential', 'fill'],
        input: `protocol=${parts.protocol}\nhost=${parts.host}\n\n`,
        env: { GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' },
        ...(providerArgs ? { internalArgs: providerArgs } : {}),
        timeoutMs: 30_000,
        ...(options?.signal ? { signal: options.signal } : {})
      })
      if (!result.ok) return undefined
      for (const line of result.stdout.split(/\r?\n/)) {
        if (line.startsWith('username=')) {
          const username = safeUsername(line.slice('username='.length))
          return username || undefined
        }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * 触发系统凭据管理器（GCM）的交互式登录（浏览器 2FA / OAuth 窗口）：
   * - 路径 A（verifyRepo 提供且仓库远端匹配）：只读 ls-remote 真实验证，git 自动落盘系统 GCM；
   * - 路径 B：git credential fill 弹窗拿凭据 → 立即 credential approve 确保持久化 → 明文即刻丢弃。
   * 绝不修改用户 ~/.gitconfig，provider 提示只通过 -c 参数注入。
   */
  async interactiveSystemLogin(
    input: GitCredentialSystemLoginInput,
    options?: {
      signal?: AbortSignal
      verifyRepo?: { dir: string; remoteTarget: string }
      runCommand?: GitCredentialCommandRunner
      detectHelper?: () => Promise<SystemHelperInfo>
    }
  ): Promise<GitUiResult<GitCredentialSystemLoginData>> {
    const host = normalizeGitCredentialHost(input.host)
    if (!host) return { ok: false, code: 'bad-request', error: '请输入合法的 http:// 或 https:// 远端服务器地址' }
    const signal = options?.signal
    const provider = input.provider
    const providerArgs = provider && isGcmBuiltinProvider(provider)
      ? ['-c', `credential.${host}.provider=${provider}`]
      : undefined
    const run = options?.runCommand ?? defaultSystemCommandRunner
    const cancelledResult = (): GitFailure => ({ ok: false, code: 'cancelled', error: '系统凭据登录已取消', cancelled: true })
    try {
      const helper = options?.detectHelper ? await options.detectHelper() : await detectSystemHelper(signal)
      if (signal?.aborted) return cancelledResult()
      if (!helper.available) {
        return {
          ok: false,
          code: 'unsupported',
          error: '本机 Git 未配置系统凭据管理器（credential.helper），请改用「访问令牌 (PAT)」方式登录。',
          authRequired: true,
          authHost: host,
          authHint: 'gcm-unavailable',
          ...(provider ? { authProviderHint: provider } : {})
        }
      }
      if (input.resetExisting === true) {
        await this.rejectSystemCredential(host, {
          ...(provider ? { provider } : {}),
          ...(signal ? { signal } : {}),
          ...(options?.runCommand ? { runCommand: options.runCommand } : {})
        })
        if (signal?.aborted) return cancelledResult()
      }

      const adopt = async (): Promise<GitUiResult<GitCredentialEntry>> => {
        const username = await this.probeSystemUsername(host, {
          ...(provider ? { provider } : {}),
          ...(signal ? { signal } : {}),
          ...(options?.runCommand ? { runCommand: options.runCommand } : {})
        })
        return this.markSystemManaged(host, {
          ...(username ? { username } : {}),
          ...(provider ? { provider } : {})
        })
      }

      // 路径 A：匹配仓库只读 ls-remote 真实验证（300s，交互弹窗，不传 output 避免杂噪）
      if (options?.verifyRepo) {
        const result = await run({
          cwd: options.verifyRepo.dir,
          args: ['ls-remote', '--heads', '--', options.verifyRepo.remoteTarget],
          env: { GCM_INTERACTIVE: 'always', GCM_GUI_PROMPT: 'true' },
          ...(providerArgs ? { internalArgs: providerArgs } : {}),
          timeoutMs: 300_000,
          ...(signal ? { signal } : {})
        })
        if (result.cancelled || signal?.aborted) return cancelledResult()
        if (!result.ok) return systemLoginFailure(host, provider, result.stderr)
        const saved = await adopt()
        if (!saved.ok) return { ok: false, code: 'git-failed', error: saved.error }
        return {
          ok: true,
          data: {
            entry: saved.data,
            verified: true,
            summary: `已通过系统凭据管理器（${helper.name || 'credential.helper'}）验证并接管 ${host} 的登录凭据`
          }
        }
      }

      // 路径 B：credential fill 触发 GCM 交互弹窗（绝不传 output，防止 password 明文落入任何日志）
      const parts = parseOriginParts(host)
      if (!parts) return { ok: false, code: 'bad-request', error: '请输入合法的 http:// 或 https:// 远端服务器地址' }
      const fill = await run({
        cwd: neutralGitDir(),
        args: ['credential', 'fill'],
        input: `protocol=${parts.protocol}\nhost=${parts.host}\n\n`,
        env: { GCM_INTERACTIVE: 'always', GCM_GUI_PROMPT: 'true' },
        ...(providerArgs ? { internalArgs: providerArgs } : {}),
        timeoutMs: 300_000,
        ...(signal ? { signal } : {})
      })
      if (fill.cancelled || signal?.aborted) return cancelledResult()
      if (!fill.ok) return systemLoginFailure(host, provider, fill.stderr)
      let username = ''
      let password = ''
      for (const line of fill.stdout.split(/\r?\n/)) {
        if (line.startsWith('username=')) username = safeUsername(line.slice('username='.length))
        else if (line.startsWith('password=')) password = line.slice('password='.length)
      }
      if (!password || CONTROL.test(password)) {
        password = ''
        return {
          ok: false,
          code: 'auth-required',
          error: `${gitAuthHintMessage('invalid-credentials')}\n系统凭据管理器未返回有效凭据`,
          authRequired: true,
          authHost: host,
          authHint: 'invalid-credentials',
          ...(provider ? { authProviderHint: provider } : {})
        }
      }
      // 立即 approve 确保持久落盘（同样不传 output），随后立刻丢弃明文
      try {
        await run({
          cwd: neutralGitDir(),
          args: ['credential', 'approve'],
          input: `protocol=${parts.protocol}\nhost=${parts.host}\nusername=${username}\npassword=${password}\n\n`,
          env: { GCM_INTERACTIVE: 'never', GIT_TERMINAL_PROMPT: '0' },
          ...(providerArgs ? { internalArgs: providerArgs } : {}),
          timeoutMs: 30_000,
          ...(signal ? { signal } : {})
        })
      } catch {}
      password = ''
      const saved = await this.markSystemManaged(host, {
        ...(username ? { username } : {}),
        ...(provider ? { provider } : {})
      })
      if (!saved.ok) return { ok: false, code: 'git-failed', error: saved.error }
      return {
        ok: true,
        data: {
          entry: saved.data,
          verified: false,
          summary: `系统凭据管理器已保存 ${host} 的登录凭据${username ? `（${username}）` : ''}，已切换为系统托管模式`
        }
      }
    } catch (error) {
      if (signal?.aborted) return cancelledResult()
      return { ok: false, code: 'git-failed', error: sanitizeGitOutput(error instanceof Error ? error.message : String(error)) }
    }
  }

  private async ensureHelperScript(): Promise<string> {
    const file = this.helperPath
    let current = ''
    try {
      await assertNotSymlink(file)
      current = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (current !== HELPER_SCRIPT) {
      await atomicWriteSecretFile(file, HELPER_SCRIPT)
    }
    return file
  }

  async createSession(targetOrigin: string, credential: GitSyncEphemeralCredential): Promise<CredentialSession> {
    const normalizedTarget = normalizeGitCredentialHost(targetOrigin)
    if (!normalizedTarget) throw new Error('无效的远端 Origin')
    if (!validField(credential.username, 512) || !validField(credential.secret, 4096)) {
      throw new Error('凭据字段无效')
    }
    const helperPath = await this.ensureHelperScript()
    const token = randomBytes(32).toString('hex')
    let revoked = false
    let uses = 0

    const server: Server = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/credential') {
        res.statusCode = 404
        res.end()
        return
      }
      const auth = req.headers.authorization || ''
      if (!auth.startsWith('Bearer ') || !tokensEqual(token, auth.slice(7))) {
        res.statusCode = 403
        res.end()
        return
      }
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_BODY_BYTES) chunks.push(chunk)
        else req.destroy()
      })
      req.on('end', () => {
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { op?: string; input?: string }
          const requestedOrigin = typeof payload.input === 'string' ? parseCredentialOrigin(payload.input) : null
          if (payload.op === 'erase') {
            if (requestedOrigin === normalizedTarget) revoked = true
            res.statusCode = 204
            res.end()
            return
          }
          if (payload.op !== 'get' || revoked || uses >= MAX_CREDENTIAL_USES || requestedOrigin !== normalizedTarget) {
            res.statusCode = 204
            res.end()
            return
          }
          uses++
          res.statusCode = 200
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end(`username=${credential.username}\npassword=${credential.secret}\n`)
        } catch {
          res.statusCode = 400
          res.end()
        }
      })
    })

    const port = await new Promise<number>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('无法启动本地凭据会话端口'))
          return
        }
        resolve(addr.port)
      })
    })

    let closed = false
    return {
      // 使用环境变量引用可执行文件与脚本路径，彻底规避 Windows 路径空格/反斜杠在 sh -c 中的转义坑
      internalArgs: ['-c', 'credential.helper=', '-c', 'credential.helper=!"$AGENTDECK_GIT_CRED_NODE" "$AGENTDECK_GIT_CRED_SCRIPT"'],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        AGENTDECK_GIT_CRED_NODE: process.execPath,
        AGENTDECK_GIT_CRED_SCRIPT: helperPath,
        AGENTDECK_GIT_CRED_PORT: String(port),
        AGENTDECK_GIT_CRED_TOKEN: token
      },
      redactSecrets: [credential.secret],
      dispose: () => {
        revoked = true
        if (closed) return Promise.resolve()
        closed = true
        return new Promise((resolve) => {
          server.close(() => resolve())
        })
      }
    }
  }
}

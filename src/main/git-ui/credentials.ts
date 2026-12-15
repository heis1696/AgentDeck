import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  normalizeGitCredentialHost,
  type GitCredentialDeleteInput,
  type GitCredentialEntry,
  type GitCredentialListData,
  type GitCredentialSaveInput,
  type GitSyncEphemeralCredential,
  type GitUiResult
} from '../../shared/git-ui'

export interface GitCredentialCrypto {
  isEncryptionAvailable: () => boolean
  encrypt: (plain: string) => string
  decrypt: (cipher: string) => string
}

interface StoredCredentialRecord {
  id: string
  host: string
  username: string
  secret: string
  updatedAt: number
}

export interface CredentialSession {
  internalArgs: string[]
  env: NodeJS.ProcessEnv
  redactSecrets: string[]
  dispose: () => Promise<void>
}

const CREDENTIALS_FILE = 'git-credentials.json'
const HELPER_FILE = 'git-cred-helper.cjs'
const CONTROL = /[\x00-\x1f\x7f]/
const MAX_BODY_BYTES = 16 * 1024
const MAX_CREDENTIAL_USES = 4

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
        if (!validField(rec.username, 512) || typeof rec.secret !== 'string' || !rec.secret) continue
        records.push({
          id: rec.id,
          host,
          username: rec.username,
          secret: rec.secret,
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0
        })
      }
      return records
    } catch {
      return []
    }
  }

  async list(): Promise<GitUiResult<GitCredentialListData>> {
    const records = await this.enqueue(() => this.readRecords())
    const entries: GitCredentialEntry[] = records
      .map(({ id, host, username, updatedAt }) => ({ id, host, username, updatedAt }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return { ok: true, data: { entries, encryptionAvailable: this.isEncryptionAvailable() } }
  }

  async save(input: GitCredentialSaveInput): Promise<GitUiResult<GitCredentialEntry>> {
    const host = normalizeGitCredentialHost(input.host)
    if (!host) return { ok: false, code: 'bad-request', error: '请输入合法的 http:// 或 https:// 远端服务器地址' }
    if (!validField(input.username, 512)) return { ok: false, code: 'bad-request', error: '用户名不能为空且不能包含换行或控制字符' }
    if (!validField(input.secret, 4096)) return { ok: false, code: 'bad-request', error: '密码或令牌不能为空且不能包含换行或控制字符' }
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
      const next: StoredCredentialRecord = { id, host, username: input.username, secret: encrypted, updatedAt: now }
      const updated = existing
        ? records.map((record) => (record.id === id ? next : record))
        : [next, ...records]
      await atomicWriteSecretFile(this.storePath, JSON.stringify(updated, null, 2))
      return { ok: true, data: { id, host, username: input.username, updatedAt: now } }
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
    if (!found) return null
    let secret = ''
    try {
      secret = this.crypto.decrypt(found.secret)
    } catch {
      return null
    }
    if (!validField(secret, 4096)) return null
    return { username: found.username, secret }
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

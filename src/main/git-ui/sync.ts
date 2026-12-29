import { classifyGitAuthFailure, defaultGitPatUsername, detectGitCredentialProvider, looksLikeGitPat, normalizeGitCredentialHost, sanitizeGitOutput } from '../../shared/git-ui'
import type { GitConflictKind, GitCredentialProvider, GitDirOwnership, GitInterruptedPullDiagnosis, GitProxyDiagnosis, GitSyncData, GitSyncInput, GitSyncEphemeralCredential, GitUiResult } from '../../shared/git-ui'
import type { WriteContext } from './commit'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { gitAuthHintMessage, isGcmBuiltinProvider } from './credentials'
import type { CredentialSession, GitCredentialVault } from './credentials'
import { GIT_PROGRESS_POLICIES } from './progress'
import { advertisedPushSha, checkPruneMappings, excludesFetchRef, forceWithLeaseArg, isLeaseRejected, isRemoteAhead, leaseRejected, pushToConfirmedUrl, readPushTracking, readTrackingRefs, sanitizeSyncOutput, singleRemoteUrl, updatePushedTrackingRef, withSyncLogRedaction } from './sync-safety'
import { createPullStash, fetchPullTarget, pullFetchPlan, restorePullStash, supportsMergeAutostash, type PullPlan } from './sync-pull'

type GitResult = Awaited<ReturnType<WriteContext['git']>>
type Failure = Extract<GitUiResult<never>, { ok: false }>

export interface GitSyncHooks {
  /** 前端操作编号（随进度事件透传到 GitOutputEntry.opId） */
  opId?: string
  /** 通知服务层当前同步阶段（network 可安全取消，writing 受写盘取消与退出宽限保护） */
  onPhaseChange?: (phase: 'network' | 'writing') => void
}

function cancelled(outputId?: string, interruptedWrite?: boolean): Failure {
  return {
    ok: false,
    code: 'cancelled',
    error: interruptedWrite ? '同步在写入工作区期间被中断，请刷新检查锁文件与工作区状态' : '同步已取消',
    cancelled: true,
    ...(interruptedWrite ? { interruptedWrite: true } : {}),
    ...(outputId ? { outputId } : {})
  }
}

const OP_LABEL: Record<GitSyncInput['op'], string> = { fetch: '获取', pull: '拉取', push: '推送' }
const SHA_RE = /^[a-f0-9]{40,64}$/i
const UNTRACKED_OVERWRITE_RE = /untracked working tree files?(?:\s+'[^'\r\n]+')?\s+would be overwritten by (?:merge|checkout)/i
const TRACKED_OVERWRITE_RE = /(?:your )?local changes to the following files would be overwritten by (?:merge|checkout)/i
const GENERIC_OVERWRITE_RE = /would be overwritten by (?:merge|checkout)/i
const NETWORK_PROXY_FAILURE_RE = /(?:failed to connect|could(?:n't| not) connect to server|connection (?:reset|refused|timed out|aborted|closed)|recv failure|empty reply from server|proxy connect aborted|couldn't resolve proxy|unable to access[^\r\n]*(?:502|503|504|timed? out|connect|proxy|reset|refused)|returned error:\s*(?:502|503|504)\b|\bhttp\s*(?:502|503|504)\b|schannel:\s*(?:failed to receive|next initializesecuritycontext|server closed abruptly)|openssl ssl_connect:\s*connection was reset)/i
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
/** 严格限制合法域名 / IPv4 / 方括号 IPv6 + 可选端口，杜绝任何 Shell 元字符进入诊断命令 */
const SAFE_ORIGIN_RE = /^https?:\/\/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/i
const EMPTY_BLOB_SHA1 = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'
const EMPTY_BLOB_SHA256 = '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'
const DIAGNOSIS_MAX_FILES = 2000

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const m = IPV4_RE.exec(host)
  if (!m) return undefined
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as [number, number, number, number]
  if (octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return undefined
  return octets
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a === 127
}

/** 判定规范化 HTTP(S) Origin 是否指向内网私有段或本机回环（10/8, 172.16/12, 192.168/16, 127/8, localhost, ::1） */
export function isPrivateOrLoopbackOrigin(origin: string): boolean {
  const normalized = normalizeGitCredentialHost(origin)
  if (!normalized || !SAFE_ORIGIN_RE.test(normalized)) return false
  try {
    const parsed = new URL(normalized)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (!host) return false
    if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0:0:0:0:0:0:0:1') return true
    const ipv4 = parseIpv4Octets(host)
    if (ipv4) return isPrivateIpv4(ipv4)
    if (host.startsWith('::ffff:')) {
      const mapped = host.slice('::ffff:'.length)
      const mappedIpv4 = parseIpv4Octets(mapped)
      if (mappedIpv4) return isPrivateIpv4(mappedIpv4)
      const hexPair = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped)
      if (hexPair) {
        const hi = Number.parseInt(hexPair[1], 16)
        const lo = Number.parseInt(hexPair[2], 16)
        return isPrivateIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
      }
    }
    if (/^f[cd][0-9a-f]{2}:/i.test(host) || /^fe[89ab][0-9a-f]:/i.test(host)) return true
    return false
  } catch {
    return false
  }
}

/** 脱敏代理地址：严格剥离内嵌用户名与密码，仅保留协议与主机端口 */
export function sanitizeProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
    const parsed = new URL(withScheme)
    if (parsed.host) return `${parsed.protocol}//${parsed.host}`
  } catch {}
  return sanitizeGitOutput(trimmed).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>]+@/gi, '$1***@')
}

function ipv4ToUint32(octets: [number, number, number, number]): number {
  return (((octets[0] << 24) >>> 0) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0
}

function matchesNoProxy(hostname: string, port: string, noProxyRaw?: string): boolean {
  if (!noProxyRaw?.trim()) return false
  const targetHost = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const targetIpv4 = parseIpv4Octets(targetHost)
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (entry.includes('/') && targetIpv4) {
      const [net, prefixStr] = entry.split('/')
      const netOctets = parseIpv4Octets(net)
      const prefix = Number.parseInt(prefixStr, 10)
      if (netOctets && Number.isInteger(prefix) && prefix >= 0 && prefix <= 32) {
        const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0
        if ((ipv4ToUint32(targetIpv4) & mask) === (ipv4ToUint32(netOctets) & mask)) return true
      }
      continue
    }
    let entryHost = entry
    let entryPort = ''
    if (entry.startsWith('[')) {
      const closeIdx = entry.indexOf(']')
      if (closeIdx > 0) {
        entryHost = entry.slice(1, closeIdx)
        if (entry[closeIdx + 1] === ':') entryPort = entry.slice(closeIdx + 2)
      }
    } else {
      const colonIdx = entry.lastIndexOf(':')
      if (colonIdx > 0 && entry.indexOf(':') === colonIdx) {
        entryHost = entry.slice(0, colonIdx)
        entryPort = entry.slice(colonIdx + 1)
      }
    }
    if (entryPort && entryPort !== port) continue
    const cleanHost = entryHost.replace(/^\.+/, '')
    if (!cleanHost) continue
    if (targetHost === cleanHost || targetHost.endsWith(`.${cleanHost}`)) return true
  }
  return false
}

function buildSafeUrlMatchTarget(remoteOrigin: string, remoteUrl?: string): string {
  if (remoteUrl) {
    try {
      const parsed = new URL(remoteUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.username = ''
        parsed.password = ''
        return parsed.toString()
      }
    } catch {}
  }
  return `${remoteOrigin}/`
}

/** 轻量只读诊断内网远端是否被全局 Git 代理或环境变量代理劫持（零网络请求、不写日志、不泄露凭据） */
async function diagnoseIntranetProxy(
  ctx: WriteContext,
  remoteOrigin: string,
  remoteUrl: string | undefined,
  signal?: AbortSignal
): Promise<GitProxyDiagnosis | undefined> {
  if (signal?.aborted || !isPrivateOrLoopbackOrigin(remoteOrigin)) return undefined
  const parsedOrigin = new URL(remoteOrigin)
  const protocol = parsedOrigin.protocol
  const effectivePort = parsedOrigin.port || (protocol === 'https:' ? '443' : '80')
  const matchUrl = buildSafeUrlMatchTarget(remoteOrigin, remoteUrl)

  const probeOpts = { signal, maxBytes: 4096, timeoutMs: 3000, output: undefined }
  const httpProxy = await ctx.git(['config', '--get-urlmatch', 'http.proxy', matchUrl], probeOpts)
  if (httpProxy.cancelled || signal?.aborted) return undefined
  let hitProxy = ''
  let proxySource: 'git-config' | 'env' | undefined
  if (httpProxy.ok && !httpProxy.truncated) {
    const val = httpProxy.stdout.trim()
    // 显式置空 http.<remoteOrigin>.proxy ""（或 http.proxy ""）表示用户已配置直连跳过，绝不误报
    if (!val) return undefined
    hitProxy = val
    proxySource = 'git-config'
  } else if (httpProxy.code === 1 && protocol === 'https:') {
    const httpsProxy = await ctx.git(['config', '--get-urlmatch', 'https.proxy', matchUrl], probeOpts)
    if (httpsProxy.cancelled || signal?.aborted) return undefined
    if (httpsProxy.ok && !httpsProxy.truncated) {
      const val = httpsProxy.stdout.trim()
      if (!val) return undefined
      hitProxy = val
      proxySource = 'git-config'
    }
  }

  if (!hitProxy) {
    const envProxy = protocol === 'https:'
      ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy || '')
      : (process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '')
    if (envProxy.trim()) {
      const noProxy = process.env.NO_PROXY || process.env.no_proxy
      if (!matchesNoProxy(parsedOrigin.hostname, effectivePort, noProxy)) {
        hitProxy = envProxy.trim()
        proxySource = 'env'
      }
    }
  }

  if (!hitProxy || !proxySource || !SAFE_ORIGIN_RE.test(remoteOrigin)) return undefined
  const proxyUrl = sanitizeProxyUrl(hitProxy)
  if (!proxyUrl) return undefined
  const bypassCommand = `git config --global http.${remoteOrigin}.proxy ""`
  const summary = proxySource === 'git-config'
    ? `检测到远端 ${remoteOrigin} 为内网/本机地址，但当前命中 Git 全局代理 ${proxyUrl}，可能导致连接超时或中断。建议为该地址配置跳过代理直连：`
    : `检测到远端 ${remoteOrigin} 为内网/本机地址，但当前命中系统环境变量代理 ${proxyUrl}，可能导致连接超时或中断。建议在 Git 中为该地址配置跳过代理直连（或加入 NO_PROXY）：`
  return {
    remoteOrigin,
    proxyUrl,
    proxySource,
    bypassCommand,
    summary
  }
}

async function maybeAttachProxyDiagnosis(
  ctx: WriteContext,
  failed: Failure,
  remoteOrigin: string | undefined,
  remoteUrl: string | undefined,
  signal?: AbortSignal
): Promise<Failure> {
  if (!remoteOrigin || signal?.aborted || failed.code === 'cancelled' || failed.code === 'auth-required') return failed
  if (failed.code !== 'timeout' && !NETWORK_PROXY_FAILURE_RE.test(failed.error)) return failed
  const proxyDiagnosis = await diagnoseIntranetProxy(ctx, remoteOrigin, remoteUrl, signal).catch(() => undefined)
  return proxyDiagnosis ? { ...failed, proxyDiagnosis } : failed
}

function unescapeGitQuotedPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw
  const inner = raw.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]
      if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8))
        i += 3
        continue
      }
      const mapped = next === 'n' ? 0x0a : next === 'r' ? 0x0d : next === 't' ? 0x09 : next === 'b' ? 0x08 : next === 'f' ? 0x0c : next.charCodeAt(0)
      bytes.push(mapped)
      i++
      continue
    }
    const chBytes = Buffer.from(inner[i], 'utf8')
    for (const b of chBytes) bytes.push(b)
  }
  return Buffer.from(bytes).toString('utf8')
}

function sanitizeDiagnosisPath(raw: string): string | undefined {
  const unquoted = unescapeGitQuotedPath(raw.trim()).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!unquoted || unquoted.length > 4096 || /[\x00-\x1f\x7f]/.test(unquoted)) return undefined
  if (path.posix.isAbsolute(unquoted) || path.win32.isAbsolute(unquoted)) return undefined
  const parts = unquoted.split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) return undefined
  return unquoted
}

/** 从 Git `untracked working tree files would be overwritten by merge/checkout` 报错文本提取冲突未跟踪文件列表 */
export function extractOverwrittenUntrackedFiles(text: string): string[] {
  if (!text) return []
  const files = new Set<string>()
  const lines = text.split(/\r?\n/)
  let collecting = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, '')
    const single = /untracked working tree file '([^'\r\n]+)' would be overwritten by (?:merge|checkout)/i.exec(line)
    if (single) {
      const safe = sanitizeDiagnosisPath(single[1])
      if (safe) files.add(safe)
      continue
    }
    if (/untracked working tree files would be overwritten by (?:merge|checkout)/i.test(line)) {
      collecting = true
      continue
    }
    if (collecting) {
      if (/^(?:\t| {2,})\S/.test(line)) {
        const safe = sanitizeDiagnosisPath(line)
        if (safe && files.size < DIAGNOSIS_MAX_FILES) files.add(safe)
      } else {
        collecting = false
      }
    }
  }
  return [...files]
}

async function diagnoseInterruptedPullOverwrite(
  ctx: WriteContext,
  upstreamSha: string,
  rawErrorText: string,
  signal?: AbortSignal
): Promise<GitInterruptedPullDiagnosis | undefined> {
  const conflictFiles = extractOverwrittenUntrackedFiles(rawErrorText)
  if (!conflictFiles.length) return undefined

  // 前置校验：仅当 HEAD 是 upstreamSha 的严格祖先（纯 fast-forward 未分叉）时输出中断残留诊断
  const headRes = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { signal, maxBytes: 256 })
  if (!headRes.ok || headRes.truncated || headRes.cancelled || signal?.aborted) return undefined
  const headSha = headRes.stdout.trim()
  if (!SHA_RE.test(headSha) || headSha.toLowerCase() === upstreamSha.toLowerCase()) return undefined
  const ancestorRes = await ctx.git(['merge-base', '--is-ancestor', headSha, upstreamSha], { signal, maxBytes: 256 })
  if (!ancestorRes.ok || ancestorRes.cancelled || signal?.aborted) return undefined

  const rootRes = await ctx.git(['rev-parse', '--show-toplevel'], { signal, maxBytes: 4096 })
  if (!rootRes.ok || rootRes.truncated || rootRes.cancelled || !rootRes.stdout.trim()) return undefined
  const repoRoot = await realpath(rootRes.stdout.replace(/\r?\n$/, '')).catch(() => '')
  if (!repoRoot) return undefined

  // 1. 只读查询远端 tree 对应文件的 blob OID（分批避免 Windows 命令行长度限制）
  const remoteOids = new Map<string, string>()
  const LS_TREE_CHUNK = 150
  for (let i = 0; i < conflictFiles.length; i += LS_TREE_CHUNK) {
    if (signal?.aborted) return undefined
    const batch = conflictFiles.slice(i, i + LS_TREE_CHUNK)
    const treeRes = await ctx.git(
      ['ls-tree', '-r', '-z', upstreamSha, '--', ...batch.map(f => `:(top,literal)${f}`)],
      { signal, maxBytes: 8 * 1024 * 1024 }
    )
    if (!treeRes.ok || treeRes.truncated || treeRes.cancelled) continue
    for (const record of treeRes.stdout.split('\0')) {
      if (!record) continue
      const match = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/i.exec(record)
      if (match) remoteOids.set(match[3], match[2].toLowerCase())
    }
  }

  // 2. 只读筛选工作区现存普通非符号链接文件，并批量调用 git hash-object --stdin-paths 计算本地 blob OID
  const existingLocalFiles: string[] = []
  for (const file of conflictFiles) {
    const abs = path.join(repoRoot, ...file.split('/'))
    try {
      const stat = await lstat(abs)
      if (!stat.isFile() || stat.isSymbolicLink()) continue
      const canonical = await realpath(abs)
      const rel = path.relative(repoRoot, canonical)
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue
      existingLocalFiles.push(file)
    } catch {}
  }

  const localOids = new Map<string, string>()
  const HASH_CHUNK = 400
  for (let i = 0; i < existingLocalFiles.length; i += HASH_CHUNK) {
    if (signal?.aborted) return undefined
    const batch = existingLocalFiles.slice(i, i + HASH_CHUNK)
    const hashRes = await ctx.git(
      ['hash-object', '--stdin-paths'],
      { signal, input: `${batch.join('\n')}\n`, maxBytes: 4 * 1024 * 1024 }
    )
    if (!hashRes.ok || hashRes.truncated || hashRes.cancelled) continue
    const hashes = hashRes.stdout.replace(/\r?\n$/, '').split(/\r?\n/)
    if (hashes.length !== batch.length) continue
    for (let j = 0; j < batch.length; j++) {
      const oid = hashes[j].trim().toLowerCase()
      if (SHA_RE.test(oid)) localOids.set(batch[j], oid)
    }
  }

  let matchingRemoteCount = 0
  let differentCount = 0
  let emptyFileCount = 0
  let unmatchedCount = 0
  const differentFiles: string[] = []

  for (const file of conflictFiles) {
    const remoteOid = remoteOids.get(file)
    const localOid = localOids.get(file)
    if (!remoteOid || !localOid) {
      unmatchedCount++
      continue
    }
    if (localOid === remoteOid) {
      matchingRemoteCount++
    } else {
      differentCount++
      if (localOid === EMPTY_BLOB_SHA1 || localOid === EMPTY_BLOB_SHA256) emptyFileCount++
      if (differentFiles.length < 20) differentFiles.push(file)
    }
  }

  const total = conflictFiles.length
  const nonEmptyDiffCount = differentCount - emptyFileCount
  const safeToResetHint = matchingRemoteCount > 0 && nonEmptyDiffCount === 0 && unmatchedCount === 0
  const emptyTag = emptyFileCount > 0 ? `（含 ${emptyFileCount} 个 0 字节空文件）` : ''
  const unmatchedTag = unmatchedCount > 0 ? `，${unmatchedCount} 个未能比对` : ''
  let summary: string
  if (matchingRemoteCount > 0 && differentCount === 0 && unmatchedCount === 0) {
    summary = `只读中断残留诊断：检测到 ${total} 个未跟踪冲突文件中 ${matchingRemoteCount} 个与远端完全一致（0 个本地差异），疑似上次拉取中断残留；确认无本地未保存改动后，可点击「贮藏全部（含未跟踪）」暂存或手动核对后对齐远端。`
  } else if (matchingRemoteCount > 0) {
    summary = `只读中断残留诊断：检测到 ${total} 个未跟踪冲突文件中 ${matchingRemoteCount} 个与远端一致（疑似上次拉取中断残留），${differentCount} 个存在本地差异${emptyTag}${unmatchedTag}；系统不会自动覆盖，请先备份差异文件或点击「贮藏全部（含未跟踪）」后再拉取。`
  } else {
    summary = `只读中断残留诊断：检测到 ${total} 个未跟踪冲突文件均与远端不一致${emptyTag}${unmatchedTag}，疑似本地新建文件；请点击「贮藏全部（含未跟踪）」暂存后再拉取。`
  }

  return {
    totalConflictFiles: total,
    matchingRemoteCount,
    differentCount,
    emptyFileCount,
    unmatchedCount,
    fastForwardEligible: true,
    safeToResetHint,
    summary,
    ...(differentFiles.length ? { differentFiles } : {})
  }
}

function commandFailure(result: GitResult, signal?: AbortSignal, authHost?: string): Failure {
  if (result.cancelled || signal?.aborted) return cancelled(result.outputId, result.interruptedWrite)
  const text = sanitizeSyncOutput(result.stderr.trim() || result.stdout.trim() || 'Git 同步失败')
  const classified = classifyGitAuthFailure(text)
  if (classified.authRequired) {
    const hint = classified.hint ?? 'invalid-credentials'
    const providerHint = classified.providerHint ?? (authHost ? detectGitCredentialProvider(authHost, text) : undefined)
    return {
      ok: false,
      code: 'auth-required',
      error: `${gitAuthHintMessage(hint)}\n${text}`,
      authRequired: true,
      authHint: hint,
      ...(providerHint && providerHint !== 'generic' ? { authProviderHint: providerHint } : {}),
      ...(authHost ? { authHost } : {}),
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  if (UNTRACKED_OVERWRITE_RE.test(text)) {
    return {
      ok: false,
      code: 'git-failed',
      overwriteKind: 'untracked',
      error: `拉取失败：工作区存在与远端同名的未跟踪新文件。若为你新建的文件，请点击「贮藏」并勾选「包含未跟踪文件 (-u)」后再拉取；若上次拉取曾中途中断，这些文件可能是上次写到一半的残留。\n${text}`,
      ...(result.interruptedWrite ? { interruptedWrite: true } : {}),
      ...(result.staleLockDetected ? { staleLockDetected: true } : {}),
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  if (TRACKED_OVERWRITE_RE.test(text) || GENERIC_OVERWRITE_RE.test(text)) {
    return {
      ok: false,
      code: 'git-failed',
      overwriteKind: 'tracked',
      error: `拉取失败：本地有未提交改动与远端改动冲突，请先提交或点击「贮藏」暂存后再拉取。\n${text}`,
      ...(result.interruptedWrite ? { interruptedWrite: true } : {}),
      ...(result.staleLockDetected ? { staleLockDetected: true } : {}),
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  if (/not possible to fast-forward/i.test(text)) {
    return {
      ok: false,
      code: 'git-failed',
      error: `本地和远端各有新提交，无法仅快进。可在同步选项中选择「手动合并」后重新拉取。\n${text}`,
      ...(result.staleLockDetected ? { staleLockDetected: true } : {}),
      ...(result.outputId ? { outputId: result.outputId } : {})
    }
  }
  const timedOut = result.timedOut === true || /\btimed?\s*out\b|\btimeout\b/i.test(text)
  return {
    ok: false,
    code: timedOut ? 'timeout' : 'git-failed',
    error: text,
    ...(result.interruptedWrite ? { interruptedWrite: true } : {}),
    ...(result.staleLockDetected ? { staleLockDetected: true } : {}),
    ...(result.outputId ? { outputId: result.outputId } : {})
  }
}

/** 格式化为简洁单行中文摘要（完整多行输出始终保留在 GitOutput 命令日志） */
export function formatSyncSummary(op: GitSyncInput['op'], stdout: string, stderr: string): string {
  const label = OP_LABEL[op]
  const combined = sanitizeSyncOutput([stdout, stderr].filter(Boolean).join('\n'))
  if (/already up[- ]to[- ]date/i.test(combined)) return `${label}完成 · 已是最新，无需更新`
  if (/everything up-to-date/i.test(combined)) return '推送完成 · 远端已是最新'
  const stat = /(\d+)\s+files?\s+changed(?:,\s*(\d+)\s+insertions?\(\+\))?(?:,\s*(\d+)\s+deletions?\(-\))?/i.exec(combined)
  if (stat) {
    const parts: string[] = []
    if (stat[2]) parts.push(`+${stat[2]}`)
    if (stat[3]) parts.push(`-${stat[3]}`)
    return `${label}完成 · 更新 ${stat[1]} 个文件${parts.length ? `（${parts.join(' / ')}）` : ''}`
  }
  const meaningful = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^(?:remote:|Enumerating|Counting|Compressing|Writing|Total |Receiving|Resolving|Unpacking|From |warning:)/i.test(line))
  if (op === 'fetch') return meaningful.length ? `获取完成 · ${meaningful[0].replace(/\s+/g, ' ').slice(0, 120)}` : '获取完成 · 远端分支已同步'
  if (op === 'push') {
    const refLine = meaningful.find((line) => line.includes('->')) || meaningful[0]
    return refLine ? `推送完成 · ${refLine.replace(/\s+/g, ' ').slice(0, 120)}` : '推送完成'
  }
  const picked = meaningful[0] || ''
  return picked ? `${label}完成 · ${picked.replace(/\s+/g, ' ').slice(0, 120)}` : `${label}完成`
}

export interface GitRemoteTarget {
  remoteName: string
  /** 远端原始 URL（未规范化） */
  url: string
  /** 规范化 Origin（protocol://host[:port]，脱敏无凭据/路径） */
  origin: string
}

type RemoteGitFn = (args: string[], opts?: { signal?: AbortSignal; maxBytes?: number }) => Promise<Pick<GitResult, 'ok' | 'stdout' | 'truncated' | 'cancelled' | 'code'>>

/** 解析当前仓库的目标远端：既拿到 remoteName 又拿到原始 URL 与规范化 Origin（供凭据匹配与 ls-remote 验证使用） */
export async function resolveRemoteTarget(
  git: RemoteGitFn,
  options: { op?: GitSyncInput['op']; signal?: AbortSignal; preferredRemote?: string; currentBranch?: string | Promise<string> } = {}
): Promise<GitRemoteTarget | undefined> {
  try {
    let remote = options.preferredRemote || ''
    if (!remote) {
      const remotes = await git(['remote'], { signal: options.signal, maxBytes: 16 * 1024 })
      if (!remotes.ok || remotes.truncated || remotes.cancelled) return undefined
      const names = remotes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      if (!names.length) return undefined
      // 状态栏只有一个候选远端时无需查询分支配置。显式同步仍按原策略解析。
      let branchName = !options.op && names.length === 1 ? '' : await options.currentBranch
      if (branchName === undefined) {
        const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal: options.signal, maxBytes: 4096 })
        branchName = branch.ok && !branch.truncated ? branch.stdout.trim() : ''
      }
      let configured = ''
      if (branchName) {
        const cfg = await git(['config', '--get', `branch.${branchName}.remote`], { signal: options.signal, maxBytes: 4096 })
        if (cfg.ok && !cfg.truncated) configured = cfg.stdout.trim()
      }
      let pushDefault = ''
      if (options.op === 'push' && !configured) {
        const cfg = await git(['config', '--get', 'remote.pushDefault'], { signal: options.signal, maxBytes: 4096 })
        if (cfg.ok && !cfg.truncated) pushDefault = cfg.stdout.trim()
      }
      remote = names.includes(configured) ? configured
        : names.includes(pushDefault) ? pushDefault
        : names.includes('origin') ? 'origin'
        : names.length === 1 ? names[0] : ''
    }
    if (!remote) return undefined
    let url = ''
    if (options.op === 'push') {
      const pushUrl = await git(['config', '--get', `remote.${remote}.pushurl`], { signal: options.signal, maxBytes: 4096 })
      if (pushUrl.ok && !pushUrl.truncated) url = pushUrl.stdout.trim()
    }
    if (!url) {
      const fetchUrl = await git(['config', '--get', `remote.${remote}.url`], { signal: options.signal, maxBytes: 4096 })
      if (fetchUrl.ok && !fetchUrl.truncated) url = fetchUrl.stdout.trim()
    }
    const origin = normalizeGitCredentialHost(url)
    if (!origin) return undefined
    return { remoteName: remote, url, origin }
  } catch {
    return undefined
  }
}

export async function resolveRemoteOrigin(
  git: RemoteGitFn,
  options: Parameters<typeof resolveRemoteTarget>[1] = {}
): Promise<string | undefined> {
  return (await resolveRemoteTarget(git, options))?.origin
}

interface PushPlan {
  args: string[]
  tracking?: Awaited<ReturnType<typeof readPushTracking>>
  advertisedSha?: string
  headSha: string
  remote: string
  target: string
  summary: string
  pushToken: string
  pushTargetKey: string
  pushWorkerKey: string | undefined
  canAutoPull: boolean
  url: string
  branchName: string
  destination: string
  setUpstream: boolean
}

async function pushArgs(ctx: WriteContext, signal?: AbortSignal): Promise<PushPlan | Failure> {
  const reject = (error: string): Failure => ({ ok: false, code: 'bad-request', error })
  const branch = await ctx.git(['symbolic-ref', '--quiet', 'HEAD'], { signal })
  if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
  if (!branch.ok || branch.truncated || !branch.stdout.trim()) {
    return reject('游离 HEAD 不能推送')
  }
  const source = branch.stdout.trim()
  const branchName = source.slice('refs/heads/'.length)
  if (!source.startsWith('refs/heads/') || /^agentdeck\//i.test(branchName)) return reject('不能推送内部工作分支')
  // 推送入口遇到未合并索引一律拒绝（含自动贮藏恢复冲突这类无操作标志的未合并状态）
  const unmerged = await conflictDetails(ctx)
  if (unmerged.conflictFiles?.length) return { ok: false, code: 'conflict', error: '还有未解决的冲突，请处理后再推送', ...unmerged }
  const remotes = await ctx.git(['remote'], { signal })
  if (!remotes.ok || remotes.truncated || remotes.cancelled) return commandFailure(remotes, signal)
  const names = remotes.stdout.split(/\r?\n/).filter(Boolean)
  if (!names.length) return reject('尚未配置远端仓库')
  const configured = await ctx.git(['config', '--get', `branch.${branchName}.remote`], { signal })
  if (configured.cancelled || signal?.aborted) return cancelled(configured.outputId)
  if (configured.truncated || (!configured.ok && configured.code !== 1)) return commandFailure(configured, signal)
  const pushDefault = await ctx.git(['config', '--get', 'remote.pushDefault'], { signal })
  if (pushDefault.cancelled || signal?.aborted) return cancelled(pushDefault.outputId)
  if (pushDefault.truncated || (!pushDefault.ok && pushDefault.code !== 1)) return commandFailure(pushDefault, signal)
  const configuredName = configured.stdout.trim()
  const defaultName = pushDefault.stdout.trim()
  const override = await ctx.git(['config', '--get', `branch.${branchName}.pushRemote`], { signal })
  const merge = await ctx.git(['config', '--get-all', `branch.${branchName}.merge`], { signal })
  for (const result of [override, merge]) {
    if (result.cancelled || result.truncated || (!result.ok && result.code !== 1)) return commandFailure(result, signal)
  }
  const remote = override.stdout.trim() || defaultName || configuredName || (names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : '')
  if (!names.includes(remote) || remote.startsWith('-')) return reject('请先配置有效的推送远端')
  const mirror = await ctx.git(['config', '--bool', '--get', `remote.${remote}.mirror`], { signal })
  if (mirror.cancelled || mirror.truncated || (!mirror.ok && mirror.code !== 1) || mirror.stdout.trim() === 'true') return reject('无法安全推送，请检查远端镜像配置')
  const urls = await ctx.git(['remote', 'get-url', '--push', '--all', remote], { signal })
  const url = singleRemoteUrl(urls)
  if (!url) return reject('推送远端必须只有一个有效地址')
  const target = (remote === configuredName && merge.stdout.trim()) || source
  const valid = await ctx.git(['check-ref-format', target], { signal })
  if (!valid.ok || !target.startsWith('refs/heads/') || /^refs\/heads\/agentdeck\//i.test(target)) return reject('目标必须是单个普通业务分支')
  const destination = `${remote}/${target.slice(11)}`
  const head = await ctx.git(['rev-parse', '--verify', source], { signal })
  if (!head.ok || head.truncated) return commandFailure(head, signal)
  const headSha = head.stdout.trim()
  const fetchUrl = await ctx.git(['remote', 'get-url', remote], { signal })
  const sameEndpoint = singleRemoteUrl(fetchUrl) === url
  const canAutoPull = sameEndpoint && configuredName === remote && merge.stdout.trim() === target
  const probe = sameEndpoint ? await ctx.git(['ls-remote', '--refs', '--', remote, target], {
    signal, timeoutMs: 12000, env: { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
  }) : undefined
  if (signal?.aborted) return cancelled()
  const advertisedSha = advertisedPushSha(probe, target)
  const known = Boolean(advertisedSha && (await ctx.git(['cat-file', '-e', `${advertisedSha}^{commit}`], { signal })).ok)
  const range = [...(known ? [`^${advertisedSha}`] : []), headSha, '--']
  const count = await ctx.git(['rev-list', '--count', ...range], { signal })
  if (!count.ok || count.truncated || count.cancelled) return commandFailure(count, signal)
  const workers = new Set<string>()
  for (const field of ['author', 'committer']) {
    const matches = await ctx.git(['rev-list', `--${field}=AgentDeck Worker`, ...range], { signal })
    if (!matches.ok || matches.truncated || matches.cancelled) return commandFailure(matches, signal)
    for (const sha of matches.stdout.split(/\r?\n/)) if (sha) workers.add(sha)
  }
  const pushTargetKey = createHash('sha256').update(JSON.stringify([ctx.gitDir, source, remote, target, url])).digest('hex')
  const pushWorkerKey = workers.size ? createHash('sha256').update(JSON.stringify([known, ...[...workers].sort()])).digest('hex') : undefined
  const scope = known ? `预计推送 ${count.stdout.trim()} 条提交。` : '暂时无法核实远端已有的提交。'
  const warning = !workers.size ? '' : known
    ? `待推送记录中包含 ${workers.size} 条 AgentDeck Worker 提交，可能泄露内部信息，建议取消并检查历史。`
    : `本地历史中有 ${workers.size} 条 AgentDeck Worker 提交，可能已在远端。请先检查是否会发布内部信息。`
  const summary = `${branchName} → ${destination}。${scope}${warning}`
  const tracking = await readPushTracking(ctx.git, remote, target, signal)
  const pushToken = createHash('sha256').update(JSON.stringify([pushTargetKey, pushWorkerKey, headSha, advertisedSha, tracking, canAutoPull, configuredName, merge.stdout, summary])).digest('hex')
  const setUpstream = !merge.stdout.trim() && (!configuredName || configuredName === remote)
  const args = ['push', '--progress', '--no-follow-tags', '--recurse-submodules=no', '--', url, `${headSha}:${target}`]
  return { args, tracking, advertisedSha, headSha, remote, target, summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull, url, branchName, destination, setUpstream }
}

async function conflictDetails(ctx: WriteContext): Promise<{ conflictKind?: GitConflictKind; conflictFiles?: string[] }> {
  const conflictKind = await ctx.conflictKind()
  const files = await ctx.git(['diff', '--name-only', '--diff-filter=U', '-z'])
  const conflictFiles = files.ok && !files.truncated ? files.stdout.split('\0').filter(Boolean) : []
  return { ...(conflictKind ? { conflictKind } : {}), ...(conflictFiles.length ? { conflictFiles } : {}) }
}

async function resolvePullFetchPlan(ctx: WriteContext, dir: string, branchName: string, remote: string, mergeRef: string, signal?: AbortSignal, targetOnly = false): Promise<PullPlan | Failure> {
  const refspecs = await ctx.git(['config', '--null', '--get-all', `remote.${remote}.fetch`], { signal, maxBytes: 16 * 1024 })
  if (refspecs.cancelled || signal?.aborted || refspecs.truncated || (!refspecs.ok && refspecs.code !== 1)) return commandFailure(refspecs, signal)
  const specs = refspecs.stdout.split('\0').filter(Boolean)
  if (excludesFetchRef(specs, mergeRef)) return { ok: false, code: 'git-failed', error: '上游分支被 fetch 映射排除，请重新设置上游后再拉取。' }
  return pullFetchPlan(ctx.gitDir ?? dir, branchName, remote, mergeRef, specs, targetOnly)
}

async function resolvePullPlan(ctx: WriteContext, dir: string, signal?: AbortSignal): Promise<PullPlan | Failure> {
  const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, maxBytes: 4096 })
  if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
  if (!branch.ok || branch.truncated || !branch.stdout.trim()) {
    return { ok: false, code: 'git-failed', error: '当前处于游离 HEAD 状态，无法执行拉取，请先切换到本地分支。' }
  }
  const branchName = branch.stdout.trim()
  const [cfgRemote, cfgMerge] = await Promise.all([
    ctx.git(['config', '--get', `branch.${branchName}.remote`], { signal, maxBytes: 4096 }),
    ctx.git(['config', '--get', `branch.${branchName}.merge`], { signal, maxBytes: 4096 })
  ])
  for (const probe of [cfgRemote, cfgMerge]) {
    if (probe.cancelled || signal?.aborted) return cancelled(probe.outputId)
    if (probe.truncated || (!probe.ok && probe.code !== 1)) return commandFailure(probe, signal)
  }

  const remote = cfgRemote.stdout.trim()
  const mergeRef = cfgMerge.stdout.trim()
  if (!remote || !mergeRef) {
    return { ok: false, code: 'git-failed', error: `当前分支「${branchName}」尚未配置远端上游分支（branch.${branchName}.merge），无法执行拉取，请重新设置上游。` }
  }
  if (remote === '.') return { branchName, remote, mergeRef, targetRef: mergeRef }
  return resolvePullFetchPlan(ctx, dir, branchName, remote, mergeRef, signal)
}

async function verifyExpectedRevision(ctx: WriteContext, input: GitSyncInput, signal?: AbortSignal, outputId?: string): Promise<Failure | undefined> {
  if (input.expectedHeadSha !== undefined) {
    const head = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, maxBytes: 256 })
    if (head.cancelled || signal?.aborted) return cancelled(head.outputId ?? outputId)
    if ((!head.ok && head.code !== 1) || head.stdout.trim().toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
      return { ok: false, code: 'stale-ref', error: '拉取获取期间 HEAD 已变化，已停止本地合并，请刷新后重试', ...(outputId ? { outputId } : {}) }
    }
  }
  if (input.expectedBranch !== undefined) {
    const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, maxBytes: 4096 })
    if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId ?? outputId)
    if (branch.truncated || (!branch.ok && branch.code !== 1) || (branch.ok ? branch.stdout.trim() : '') !== input.expectedBranch) {
      return { ok: false, code: 'stale-ref', error: '拉取获取期间当前分支已切换，已停止本地合并，请刷新后重试', ...(outputId ? { outputId } : {}) }
    }
  }
  return undefined
}

async function resolveFetchedTargetSha(ctx: WriteContext, plan: PullPlan, signal?: AbortSignal, outputId?: string): Promise<{ sha: string } | Failure> {
  const resolved = await ctx.git(['rev-parse', '--verify', `${plan.targetRef}^{commit}`], { signal, maxBytes: 256 })
  if (resolved.cancelled || signal?.aborted) return cancelled(resolved.outputId ?? outputId)
  const sha = resolved.stdout.trim()
  if (resolved.ok && !resolved.truncated && SHA_RE.test(sha)) return { sha }
  return { ok: false, code: 'git-failed', error: sanitizeGitOutput(resolved.stderr.trim() || '无法解析上游提交，请重新设置上游后重试'), ...(outputId ? { outputId } : {}) }
}

async function finalizeCredentialAdoption(
  input: GitSyncInput,
  vault: GitCredentialVault | undefined,
  remoteOrigin: string | undefined,
  effectiveEphemeral: GitSyncEphemeralCredential | undefined,
  interactive: boolean,
  effectiveProvider: GitCredentialProvider | undefined,
  signal?: AbortSignal
): Promise<{ credentialSaved: boolean; systemCredentialAdopted: boolean }> {
  let credentialSaved = false
  let systemCredentialAdopted = false
  // 仅本次认证真正成功后才把临时凭据加密写入密码库（失败绝不污染）
  if (input.saveCredentialOnSuccess && effectiveEphemeral && vault && remoteOrigin) {
    const saved = await vault.save({
      host: remoteOrigin,
      username: effectiveEphemeral.username,
      secret: effectiveEphemeral.secret,
      mode: effectiveEphemeral.mode,
      ...(effectiveEphemeral.provider ? { provider: effectiveEphemeral.provider } : {})
    })
    if (saved.ok) credentialSaved = true
  }
  // 交互式系统登录成功后：静默探测用户名并将该 host 标记为系统托管（确保下次不再被旧密码库记录屏蔽）
  if (interactive && vault && remoteOrigin) {
    const username = await vault.probeSystemUsername(remoteOrigin, {
      ...(effectiveProvider ? { provider: effectiveProvider } : {}),
      ...(signal ? { signal } : {})
    }).catch(() => undefined)
    const adopted = await vault.markSystemManaged(remoteOrigin, {
      ...(username ? { username } : {}),
      ...(effectiveProvider ? { provider: effectiveProvider } : {})
    })
    if (adopted.ok) systemCredentialAdopted = true
  }
  return { credentialSaved, systemCredentialAdopted }
}

export async function sync(
  ctx: WriteContext,
  input: GitSyncInput,
  signal?: AbortSignal,
  ownership: GitDirOwnership = 'writable-main',
  vault?: GitCredentialVault,
  hooks?: GitSyncHooks
): Promise<GitUiResult<GitSyncData>> {
  ctx = withSyncLogRedaction(ctx)
  let credSession: CredentialSession | undefined
  try {
    if (signal?.aborted) return cancelled()
    if (!input || !['fetch', 'pull', 'push'].includes(input.op)) return { ok: false, code: 'bad-request', error: '无效的同步操作' }
    const force = input.op === 'push' && input.forceWithLease === true
    const prune = input.op === 'fetch' && input.prune === true
    if (force && !input.pushToken) return { ok: false, code: 'bad-request', error: '强制推送前必须确认推送目标和提交记录' }
    if (input.pullMode && !['ff-only', 'merge', 'manual-merge', 'rebase'].includes(input.pullMode)) return { ok: false, code: 'bad-request', error: '无效的拉取模式' }
    const opId = hooks?.opId ?? input.opId
    let args: string[] | undefined
    let push: Exclude<Awaited<ReturnType<typeof pushArgs>>, Failure> | undefined
    let pullPlan: PullPlan | undefined
    let preferredRemote: string | undefined
    let pushLease: string | undefined

    if (input.op === 'fetch') {
      args = ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'fetch', '--no-write-fetch-head', '--no-recurse-submodules', '--progress']
      if (prune) args.push('--prune', '--no-prune-tags', '--no-tags')
      if (ownership !== 'writable-main') {
        const config = await ctx.git(['config', '--get-regexp', '^remote\\..+\\.fetch$'], { signal })
        if (config.cancelled || signal?.aborted) return cancelled(config.outputId)
        const specs = config.stdout.split(/\r?\n/).filter(Boolean)
        const byRemote = new Map<string, string[]>()
        for (const line of specs) {
          const match = /^remote\.(.+)\.fetch (\+?[^:\s]+:refs\/remotes\/[^:\s]+)$/.exec(line)
          if (!match || match[2].includes('..')) return { ok: false, code: ownership, error: '受保护仓库仅允许更新远端跟踪引用，请检查 fetch 映射' }
          const list = byRemote.get(match[1]) ?? []
          list.push(match[2])
          byRemote.set(match[1], list)
        }
        if (!config.ok || config.truncated || !byRemote.size) {
          return { ok: false, code: ownership, error: '受保护仓库仅允许更新远端跟踪引用，请检查 fetch 映射' }
        }
        const branch = await ctx.git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal })
        if (branch.cancelled || signal?.aborted) return cancelled(branch.outputId)
        const branchConfig = branch.ok && branch.stdout.trim()
          ? await ctx.git(['config', '--get', `branch.${branch.stdout.trim()}.remote`], { signal })
          : undefined
        if (branchConfig?.cancelled || signal?.aborted) return cancelled(branchConfig?.outputId)
        const branchRemote = branchConfig?.ok ? branchConfig.stdout.trim() : ''
        const remote = (branchRemote && byRemote.has(branchRemote)) ? branchRemote
          : byRemote.has('origin') ? 'origin'
          : byRemote.size === 1 ? [...byRemote.keys()][0] : ''
        if (!remote) return { ok: false, code: ownership, error: '受保护仓库存在多个远端，无法确定安全 fetch 目标' }
        preferredRemote = remote
        args.push(...(prune ? [] : ['--no-tags', '--no-prune-tags']), '--', remote, ...byRemote.get(remote)!)
      }
    } else if (input.op === 'pull') {
      if (input.pullMode === 'manual-merge') {
        const staged = await ctx.git(['diff', '--cached', '--quiet', '--'], { signal })
        if (staged.cancelled || signal?.aborted) return cancelled(staged.outputId)
        if (staged.code === 1) return { ok: false, code: 'dirty-worktree', error: '请先提交或贮藏已暂存的改动，避免混入合并提交。' }
        if (!staged.ok || staged.truncated) return commandFailure(staged, signal)
      }
      if (input.pushToken) {
        const confirmed = await pushArgs(ctx, signal)
        if ('ok' in confirmed) return confirmed
        if (!confirmed.canAutoPull || confirmed.pushToken !== input.pushToken) {
          return { ok: false, code: 'stale-ref', error: '推送目标或上游已变化，已停止自动拉取，请重新确认' }
        }
        push = confirmed
        preferredRemote = confirmed.remote
        const resolved = await resolvePullFetchPlan(ctx, input.dir, confirmed.branchName, confirmed.remote, confirmed.target, signal, true)
        if ('ok' in resolved) return resolved
        pullPlan = resolved
      } else {
        const resolved = await resolvePullPlan(ctx, input.dir, signal)
        if ('ok' in resolved) return resolved
        pullPlan = resolved
        if (resolved.remote !== '.') preferredRemote = resolved.remote
      }
    } else {
      const result = await pushArgs(ctx, signal)
      if ('ok' in result) return result
      if ((!input.previewPush || force) && input.pushToken !== result.pushToken) {
        return force ? leaseRejected() : { ok: false, code: 'stale-ref', error: '请重新确认推送目标和提交记录' }
      }
      if (input.previewPush) {
        const { summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull } = result
        return { ok: true, data: { op: 'push', summary, pushToken, pushTargetKey, pushWorkerKey, canAutoPull } }
      }
      args = result.args
      const trackingSha = result.tracking?.sha
      if (force) {
        pushLease = forceWithLeaseArg(result.target, result.advertisedSha === '' ? '' : result.advertisedSha && trackingSha)
        if (!pushLease) return { ok: false, code: 'bad-request', error: '缺少可验证的远端跟踪提交，请先检查远端更新' }
        if (result.advertisedSha && result.advertisedSha !== trackingSha) return leaseRejected()
      } else if (trackingSha && trackingSha === result.advertisedSha) {
        // 匹配的显式租约允许覆盖历史，普通推送须先验证固定源提交是快进。
        const ancestor = await ctx.git(['--no-replace-objects', 'merge-base', '--is-ancestor', trackingSha, result.headSha], { signal })
        if (!ancestor.ok || ancestor.truncated || ancestor.cancelled) {
          if (!ancestor.cancelled && !signal?.aborted && ancestor.code === 1) {
            return { ok: false, code: 'git-failed', syncReason: 'remote-ahead', error: '推送被拒绝（non-fast-forward），请先拉取远端更新。', outputId: ancestor.outputId }
          }
          return commandFailure(ancestor, signal)
        }
        pushLease = forceWithLeaseArg(result.target, trackingSha)
      }
      if (pushLease) args.splice(args.indexOf('--'), 0, pushLease)
      push = result
      preferredRemote = result.remote
    }

    const target = push
      ? { origin: normalizeGitCredentialHost(push.url), url: push.url }
      : pullPlan?.remote === '.'
        ? undefined
        : await resolveRemoteTarget(ctx.git, { op: input.op, signal, preferredRemote })
    const remoteOrigin = target?.origin ?? undefined
    const remoteUrl = target?.url
    if (signal?.aborted) return cancelled()
    let effectiveEphemeral: GitSyncEphemeralCredential | undefined
    let effectiveProvider: GitCredentialProvider | undefined
    let internalArgs: readonly string[] | undefined
    const interactive = !input.ephemeralCredential && input.allowInteractiveAuth === true
    if (input.ephemeralCredential && vault && remoteOrigin) {
      // 分支 1：仅本次使用的临时凭据（先验再存，失败绝不写密码库）
      const raw = input.ephemeralCredential
      const mode = raw.mode ?? (looksLikeGitPat(raw.secret) ? 'pat' : 'password')
      const provider = raw.provider ?? detectGitCredentialProvider(remoteOrigin)
      let username = raw.username.trim()
      if (mode === 'pat' && !username) username = defaultGitPatUsername(provider)
      if (!username || username.length > 512 || /[\x00-\x1f\x7f]/.test(username)) {
        return { ok: false, code: 'bad-request', error: '临时凭据缺少有效用户名，无法完成认证' }
      }
      effectiveEphemeral = { username, secret: raw.secret, mode, ...(provider ? { provider } : {}) }
      credSession = await vault.createSession(remoteOrigin, effectiveEphemeral)
    } else if (interactive) {
      // 分支 2：系统凭据管理器交互登录（浏览器 2FA / OAuth），绝不走密码库
      effectiveProvider = input.authProviderHint
        ?? (vault && remoteOrigin ? (await vault.getPolicy(remoteOrigin))?.provider : undefined)
      if (input.resetSystemCredential === true && vault && remoteOrigin) {
        await vault.rejectSystemCredential(remoteOrigin, {
          ...(effectiveProvider ? { provider: effectiveProvider } : {}),
          ...(signal ? { signal } : {})
        })
        if (signal?.aborted) return cancelled()
      }
      if (effectiveProvider && isGcmBuiltinProvider(effectiveProvider) && remoteOrigin) {
        internalArgs = ['-c', `credential.${remoteOrigin}.provider=${effectiveProvider}`]
      }
    } else if (vault && remoteOrigin) {
      // 分支 3：常规同步——密码库有合法密文则用 helper；mode='system' 交由系统 GCM 静默拉取
      const resolved = await vault.resolve(remoteOrigin)
      if (resolved) {
        credSession = await vault.createSession(remoteOrigin, resolved)
      } else {
        const policy = await vault.getPolicy(remoteOrigin)
        if (policy?.mode === 'system' && policy.provider && isGcmBuiltinProvider(policy.provider)) {
          internalArgs = ['-c', `credential.${remoteOrigin}.provider=${policy.provider}`]
        }
      }
    }
    if (signal?.aborted) return cancelled()
    if (push) {
      const mirror = await ctx.git(['config', '--bool', '--get', `remote.${push.remote}.mirror`], { signal })
      const url = await ctx.git(['remote', 'get-url', ...(input.op === 'push' ? ['--push'] : []), '--all', push.remote], { signal })
      if (mirror.truncated || (mirror.code !== 1 && (!mirror.ok || mirror.stdout.trim() !== 'false')) || singleRemoteUrl(url) !== push.url) {
        return { ok: false, code: 'stale-ref', error: '推送地址或镜像设置已变化，请重新确认' }
      }
    }
    if (signal?.aborted) return cancelled()

    const networkPolicy = interactive ? GIT_PROGRESS_POLICIES.networkInteractive : GIT_PROGRESS_POLICIES.network
    const networkEnv: NodeJS.ProcessEnv = {
      ...(credSession?.env ?? {}),
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: interactive ? 'always' : 'never',
      ...(interactive ? { GCM_GUI_PROMPT: 'true' } : {}),
      GIT_EDITOR: 'true',
      GIT_SEQUENCE_EDITOR: 'true'
    }
    const authExecOpts = {
      internalArgs: credSession?.internalArgs ?? internalArgs,
      redactSecrets: credSession?.redactSecrets
    }

    // ===== G1：拉取严格拆分为「阶段 1 网络 fetch（零工作区写入）」+「阶段 2 本地 merge/rebase（独立预算与写盘保护）」 =====
    if (input.op === 'pull' && pullPlan) {
      const existing = await conflictDetails(ctx)
      if (existing.conflictFiles?.length) return { ok: false, code: 'conflict', error: '还有未解决的冲突，请处理后再拉取', ...existing }
      let fetchOutputId: string | undefined
      let privateRef: string | undefined
      let upstreamSha: string
      let credentialSaved: boolean
      let systemCredentialAdopted: boolean
      try {
        if (pullPlan.fetchArgs) {
          hooks?.onPhaseChange?.('network')
          privateRef = pullPlan.privateRef
          const fetched = await fetchPullTarget(ctx, pullPlan.fetchArgs, {
            readOnly: false,
            signal,
            ...authExecOpts,
            env: networkEnv,
            progressPolicy: networkPolicy,
            ...(opId ? { opId } : {}),
            progressPhase: 'fetch',
            progressStage: 'network',
            progressLabel: '正在获取远端提交…',
            cancellable: true
          })
          fetchOutputId = fetched.outputId
          if (!fetched.ok || fetched.truncated || fetched.cancelled) {
            const failed = commandFailure(fetched, signal, remoteOrigin)
            if (!fetched.cancelled && !signal?.aborted && /couldn't find remote ref/i.test(fetched.stderr)) {
              return { ...failed, error: `远端分支 ${pullPlan.mergeRef.replace(/^refs\/heads\//, '')} 已删除或不存在，请重新设置上游后再拉取。\n${failed.error}` }
            }
            return await maybeAttachProxyDiagnosis(ctx, failed, remoteOrigin, remoteUrl, signal)
          }
        }
        // 阶段 1 网络认证成功后立即落盘凭据/系统托管标记，不因阶段 2 合并冲突而丢失已验证的凭据
        const adopted = await finalizeCredentialAdoption(
          input, vault, remoteOrigin, effectiveEphemeral, interactive, effectiveProvider, signal
        )
        credentialSaved = adopted.credentialSaved
        systemCredentialAdopted = adopted.systemCredentialAdopted
        if (signal?.aborted) return cancelled(fetchOutputId)
        // 阶段 1 → 阶段 2 过渡复核：防 fetch 耗时期间外部切分支/提交
        const stale = await verifyExpectedRevision(ctx, input, signal, fetchOutputId)
        if (stale) return stale

        const targetResolved = await resolveFetchedTargetSha(ctx, pullPlan, signal, fetchOutputId)
        if ('ok' in targetResolved) return targetResolved
        upstreamSha = targetResolved.sha
      } finally {
        if (privateRef) {
          const removed = await ctx.git(['update-ref', '--no-deref', '-d', privateRef], { readOnly: false })
          if (!removed.ok) throw new Error('未能清理拉取临时引用')
        }
      }

      const currentHead = await ctx.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { signal, maxBytes: 256 })
      if (currentHead.cancelled || signal?.aborted) return cancelled(currentHead.outputId ?? fetchOutputId)
      if (currentHead.ok && !currentHead.truncated && SHA_RE.test(currentHead.stdout.trim())) {
        const upToDate = await ctx.git(['merge-base', '--is-ancestor', upstreamSha, 'HEAD'], { signal, maxBytes: 256 })
        if (upToDate.cancelled || signal?.aborted) return cancelled(upToDate.outputId ?? fetchOutputId)
        if (upToDate.ok) {
          return {
            ok: true,
            data: {
              op: 'pull',
              summary: '拉取完成 · 已是最新，无需更新',
              ...(credentialSaved ? { credentialSaved } : {}),
              ...(systemCredentialAdopted ? { systemCredentialAdopted } : {})
            },
            ...(fetchOutputId ? { outputId: fetchOutputId } : {})
          }
        }
      }

      const mode = input.pullMode ?? 'ff-only'
      const localEnv: NodeJS.ProcessEnv = {
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        GIT_EDITOR: 'true',
        GIT_SEQUENCE_EDITOR: 'true'
      }
      const writeExecOpts = {
        readOnly: false,
        signal,
        env: localEnv,
        progressPolicy: GIT_PROGRESS_POLICIES.worktreeWrite,
        ...(opId ? { opId } : {}),
        progressPhase: (mode === 'rebase' ? 'rebase' : 'merge') as 'rebase' | 'merge',
        progressStage: 'writing' as const,
        progressLabel: mode === 'rebase' ? '正在变基更新本地工作区…' : '正在更新本地工作区…',
        cancellable: false
      }

      let applyResult: GitResult
      let stashWarning = ''
      hooks?.onPhaseChange?.('writing')
      try {
        if (mode === 'ff-only') {
          applyResult = await ctx.git(['merge', '--ff-only', '--progress', '--', upstreamSha], writeExecOpts)
        } else if (mode === 'manual-merge') {
          applyResult = await ctx.git(
            ['-c', `branch.${pullPlan.branchName}.mergeOptions=`, 'merge', '--ff', '--no-squash', '--no-commit', '--no-autostash', '--progress', '--', upstreamSha],
            writeExecOpts
          )
        } else if (mode === 'rebase') {
          // 实测 Git 2.50: git rebase 不支持 --progress 选项，仅传 --autostash 并由 worktreeWrite 预算保护
          applyResult = await ctx.git(['rebase', '--autostash', '--', upstreamSha], writeExecOpts)
        } else {
          // Git >= 2.27 原生支持 merge --autostash，旧版按 OID 恢复手动贮藏。
          if (await supportsMergeAutostash(ctx, signal)) {
            applyResult = await ctx.git(['merge', '--no-edit', '--autostash', '--progress', '--', upstreamSha], writeExecOpts)
          } else {
            const dirty = await ctx.git(['status', '--porcelain', '--untracked-files=no'], { signal, maxBytes: 1024 * 1024 })
            if (dirty.cancelled || signal?.aborted) return cancelled(dirty.outputId ?? fetchOutputId)
            let stashSha: string | undefined
            if (dirty.ok && dirty.stdout.trim()) {
              const stashed = await createPullStash(ctx, writeExecOpts)
              if (!stashed.result.ok || stashed.result.cancelled) return commandFailure(stashed.result, signal, remoteOrigin)
              if (stashed.missing) return { ok: false, code: 'git-failed', error: '无法确认自动贮藏的提交，请检查贮藏列表。' }
              stashSha = stashed.sha
            }
            applyResult = await ctx.git(['merge', '--no-edit', '--progress', '--', upstreamSha], writeExecOpts)
            if (stashSha && applyResult.ok && !applyResult.cancelled) {
              const restored = await restorePullStash(ctx, stashSha, writeExecOpts)
              if (restored.pendingStash) {
                const failed = commandFailure(restored.result, signal, remoteOrigin)
                const details = await conflictDetails(ctx)
                const { sha, ref } = restored.pendingStash
                return {
                  ...failed, ...details,
                  code: details.conflictFiles?.length && failed.code !== 'cancelled' ? 'conflict' : failed.code,
                  pendingStash: { sha, ref },
                  error: `自动贮藏未能恢复，已保留为 ${ref}: ${sha.slice(0, 7)}`
                }
              }
              stashWarning = restored.warning ?? ''
            }
          }
        }
      } finally {
        hooks?.onPhaseChange?.('network')
      }

      if (applyResult.ok && !applyResult.cancelled) {
        const kind = await ctx.conflictKind()
        if (kind === 'merge') {
          return {
            ok: true,
            data: {
              op: 'pull',
              summary: '合并结果已暂存，请检查提交说明和改动后点击「提交合并」。',
              mergePending: true,
              ...(credentialSaved ? { credentialSaved } : {}),
              ...(systemCredentialAdopted ? { systemCredentialAdopted } : {})
            },
            ...(applyResult.outputId ? { outputId: applyResult.outputId } : fetchOutputId ? { outputId: fetchOutputId } : {})
          }
        }
        // 自动贮藏恢复冲突：合并/变基成功但恢复本地改动时冲突（无 MERGE_HEAD，仅索引未合并）
        const unmerged = await conflictDetails(ctx)
        if (unmerged.conflictFiles?.length) {
          return {
            ok: false,
            code: 'conflict',
            conflictFiles: unmerged.conflictFiles,
            error: '远端更新已应用，但恢复本地暂存改动时发生冲突；原贮藏已保留（可从贮藏列表恢复），请解决冲突后提交。',
            ...(applyResult.outputId ? { outputId: applyResult.outputId } : {})
          }
        }
        return {
          ok: true,
          data: {
            op: 'pull',
            summary: [formatSyncSummary('pull', applyResult.stdout, applyResult.stderr), stashWarning].filter(Boolean).join(' '),
            ...(credentialSaved ? { credentialSaved } : {}),
            ...(systemCredentialAdopted ? { systemCredentialAdopted } : {})
          },
          ...(applyResult.outputId ? { outputId: applyResult.outputId } : fetchOutputId ? { outputId: fetchOutputId } : {})
        }
      }
      const failed = commandFailure(applyResult, signal, remoteOrigin)
      if (failed.code === 'cancelled') {
        try {
          return { ...failed, ...await conflictDetails(ctx) }
        } catch {
          return failed
        }
      }
      if (failed.overwriteKind === 'untracked' && !signal?.aborted) {
        const rawErr = sanitizeGitOutput(applyResult.stderr || applyResult.stdout || '')
        const diagnosis = await diagnoseInterruptedPullOverwrite(ctx, upstreamSha, rawErr, signal).catch(() => undefined)
        if (diagnosis) {
          const lines = failed.error.split('\n')
          const enrichedError = lines.length > 1
            ? `${lines[0]}\n${diagnosis.summary}\n${lines.slice(1).join('\n')}`
            : `${failed.error}\n${diagnosis.summary}`
          return { ...failed, error: enrichedError, interruptedPullDiagnosis: diagnosis }
        }
      }
      const details = await conflictDetails(ctx)
      if (details.conflictKind) return { ...failed, code: 'conflict', ...details }
      // 无操作标志但索引仍有未合并条目（自动贮藏恢复冲突）：返回 conflict 与冲突文件
      if (details.conflictFiles?.length) {
        return { ...failed, code: 'conflict', ...details, error: '远端更新已应用，但恢复本地暂存改动时发生冲突；原贮藏已保留（可从贮藏列表恢复），请解决冲突后提交。' }
      }
      return failed
    }

    // ===== fetch / push 路径（接入 G2 网络分档进度超时） =====
    const pruneCheck = prune ? await checkPruneMappings(ctx.git, signal) : undefined
    if (pruneCheck?.config.cancelled || signal?.aborted) return cancelled(pruneCheck?.config.outputId)
    if (pruneCheck && !pruneCheck.safe) return { ok: false, code: 'bad-request', error: '无法安全清理，请检查 fetch 映射是否只更新远端跟踪引用' }
    const before = prune ? await readTrackingRefs(ctx.git, signal) : undefined
    if (before && (!before.result.ok || before.result.truncated || before.result.cancelled)) return commandFailure(before.result, signal)
    hooks?.onPhaseChange?.('network')
    const networkExecOpts = {
      readOnly: false,
      signal,
      ...authExecOpts,
      env: networkEnv,
      progressPolicy: networkPolicy,
      ...(opId ? { opId } : {}),
      progressPhase: input.op === 'push' ? 'push' as const : 'fetch' as const,
      progressStage: 'network' as const,
      progressLabel: input.op === 'push' ? '正在推送提交到远端…' : '正在获取远端更新…',
      cancellable: true
    }
    const result = push ? await pushToConfirmedUrl(ctx.git, push.url, args!, networkExecOpts) : await ctx.git(args!, networkExecOpts)
    // 远端已在源 OID 时，Git 优先报告 up-to-date；若预检值不同，此次租约仍已失效。
    if (result.ok && !result.cancelled && pushLease && push && push.advertisedSha !== push.headSha && /everything up-to-date/i.test(result.stderr)) {
      return leaseRejected(result.outputId)
    }
    if (result.ok && !result.cancelled) {
      const after = before ? await readTrackingRefs(ctx.git, signal) : undefined
      if (after && (!after.result.ok || after.result.truncated || after.result.cancelled)) return commandFailure(after.result, signal)
      const remaining = after && new Set(after.refs)
      let upstreamWarning = ''
      if (input.op === 'push' && push) await updatePushedTrackingRef(ctx.git, push.tracking, push.headSha)
      if (input.op === 'push' && push?.setUpstream) {
        const existing = await ctx.git(['config', '--get', `branch.${push.branchName}.merge`])
        const linked = existing.code === 1 && await ctx.git(['branch', `--set-upstream-to=refs/remotes/${push.destination}`, '--', push.branchName], { readOnly: false })
        if (!linked || !linked.ok) upstreamWarning = ' 推送成功，请手动核对上游跟踪设置。'
      }
      const { credentialSaved, systemCredentialAdopted } = await finalizeCredentialAdoption(
        input, vault, remoteOrigin, effectiveEphemeral, interactive, effectiveProvider, signal
      )
      return {
        ok: true,
        data: {
          op: input.op,
          summary: (force && !/everything up-to-date/i.test(result.stderr) ? push?.advertisedSha === '' ? '已带保护创建远端分支。' : '已带保护覆盖远端分支，远端没有他人的新提交。' : formatSyncSummary(input.op, result.stdout, result.stderr)) + upstreamWarning,
          ...(force ? { forceWithLease: true } : {}),
          ...(before && remaining ? { pruned: before.refs.filter(ref => !remaining.has(ref)) } : {}),
          ...(credentialSaved ? { credentialSaved } : {}),
          ...(systemCredentialAdopted ? { systemCredentialAdopted } : {})
        },
        ...(result.outputId ? { outputId: result.outputId } : {})
      }
    }
    const failed = commandFailure(result, signal, remoteOrigin)
    if (failed.code === 'cancelled') {
      try {
        return { ...failed, ...await conflictDetails(ctx) }
      } catch {
        return failed
      }
    }
    if (failed.code === 'auth-required') return failed
    if (pushLease && isLeaseRejected(result.stderr)) return { ...failed, ...leaseRejected() }
    if (input.op === 'push' && !force && failed.code === 'git-failed' && isRemoteAhead(result.stderr)) return { ...failed, syncReason: 'remote-ahead' }
    const diagnosed = await maybeAttachProxyDiagnosis(ctx, failed, remoteOrigin, remoteUrl, signal)
    const details = await conflictDetails(ctx)
    return details.conflictKind ? { ...diagnosed, code: 'conflict', ...details } : diagnosed
  } catch (error) {
    if (signal?.aborted) return cancelled()
    return { ok: false, code: 'git-failed', error: sanitizeSyncOutput(error instanceof Error ? error.message : String(error)) }
  } finally {
    await credSession?.dispose().catch(() => {})
  }
}

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { sanitizeGitOutput, type GitOutputEntry } from '../../shared/git-ui'
import type { WriteContext } from './commit'
import type { GitStreamOptions } from './exec'
import { GitOutput } from './output'

const TRACKING_PREFIX = 'refs/remotes/'
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
type GitResult = Awaited<ReturnType<WriteContext['git']>>
export const LEASE_REJECTED_MESSAGE = '远端分支在确认后被更新，请重新确认推送'

export function leaseRejected(outputId?: string) {
  return { ok: false, code: 'stale-ref', syncReason: 'lease-rejected', error: LEASE_REJECTED_MESSAGE, ...(outputId ? { outputId } : {}) } as const
}

export function forceWithLeaseArg(target: string, remoteSha: string | undefined): string | undefined {
  if (!/^refs\/heads\/[^:\s]+$/.test(target) || remoteSha === undefined || (remoteSha && !OBJECT_ID.test(remoteSha))) return
  return `--force-with-lease=${target}:${remoteSha}`
}

export function isLeaseRejected(stderr: string): boolean {
  return /^[ \t]*(?:![ \t]+)?\[rejected\][^\r\n]*\(stale info\)[ \t]*\r?$/im.test(stderr)
    || /cannot lock ref '[^'\r\n]+': is at (?:[a-f0-9]{40}|[a-f0-9]{64}) but expected (?:[a-f0-9]{40}|[a-f0-9]{64})\b/i.test(stderr)
}

export function isRemoteAhead(stderr: string): boolean {
  return /^[ \t]*![ \t]+\[(?:remote )?rejected\][^\r\n]*\((?:non-fast-forward|fetch first)\)[ \t]*\r?$/im.test(stderr)
}

export function advertisedPushSha(probe: GitResult | undefined, target: string): string | undefined {
  if (!probe?.ok || probe.truncated || probe.cancelled) return
  for (const line of probe.stdout.trim().split(/\r?\n/)) {
    const [sha, ref] = line.split('\t')
    if (ref === target) return OBJECT_ID.test(sha) ? sha : undefined
    if (line && (!ref || !OBJECT_ID.test(sha))) return
  }
  return ''
}

export function singleRemoteUrl(result: GitResult): string | undefined {
  if (!result.ok || result.truncated || result.cancelled) return
  const url = result.stdout.replace(/\r?\n$/, '')
  if (url && !/[\x00-\x1f\x7f]/.test(url)) return url
}

export function sanitizeSyncOutput(text: string): string {
  return sanitizeGitOutput(text.replace(/([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/?#"'<>]|<redacted>)+@/gi, '$1***@'))
}

export function withSyncLogRedaction(ctx: WriteContext): WriteContext {
  const output = ctx.output
  if (!(output instanceof GitOutput)) return ctx
  const log = new Proxy(output, {
    get(target, property, receiver) {
      if (property === 'record') return (entry: GitOutputEntry) => target.record({
        ...entry,
        cmd: sanitizeSyncOutput(entry.cmd),
        stdout: sanitizeSyncOutput(entry.stdout),
        stderr: sanitizeSyncOutput(entry.stderr)
      })
      return Reflect.get(target, property, receiver)
    }
  })
  return { ...ctx, git: (args, opts) => ctx.git(args, { ...opts, output: log }) }
}

let cachedSupportsRemoteUrlReset: boolean | undefined

async function supportsRemoteUrlReset(git: WriteContext['git'], signal?: AbortSignal) {
  if (cachedSupportsRemoteUrlReset !== undefined) return cachedSupportsRemoteUrlReset
  const version = await git(['--version'], { signal, maxBytes: 1024 })
  const match = version.ok && !version.truncated && /git version (\d+)\.(\d+)/i.exec(version.stdout)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  cachedSupportsRemoteUrlReset = major > 2 || (major === 2 && minor >= 46)
  return cachedSupportsRemoteUrlReset
}

export async function pushToConfirmedUrl(git: WriteContext['git'], confirmedUrl: string, args: string[], opts: GitStreamOptions) {
  // Git 忽略以 / 开头的 remote 小节。本地绝对路径用等价 file URL 传给传输层。
  const url = confirmedUrl.startsWith('/') ? pathToFileURL(confirmedUrl).href : confirmedUrl
  const pushArgs = [...args]
  pushArgs[args.indexOf('--') + 1] = url
  const canReset = await supportsRemoteUrlReset(git, opts.signal)
  if (!canReset) {
    const remotes = await git(['remote'], { signal: opts.signal })
    if (!remotes.ok || remotes.cancelled) return remotes
    if (remotes.truncated || remotes.stdout.split(/\r?\n/).includes(url)) {
      return { ...remotes, ok: false, code: 1, stdout: '', stderr: '当前 Git 无法安全区分推送 URL 与同名远端配置' }
    }
  }
  const placeholder = `agentdeck-push-${randomUUID()}`
  // 显式 pushurl 屏蔽 pushInsteadOf，随机前缀经一次 insteadOf 还原已确认地址。
  const alias = placeholder + url.slice(1)
  const configValues = [
    ...(canReset ? [['url', ''], ['pushurl', '']] : []),
    ['url', alias], ['pushurl', alias], ['mirror', 'false']
  ]
  const internalArgs = opts.internalArgs ?? []
  if (!url.includes('=')) {
    return git(pushArgs, { ...opts, internalArgs: [
      ...internalArgs, '-c', `url.${url[0]}.insteadOf=${placeholder}`,
      ...configValues.flatMap(([key, value]) => ['-c', `remote.${url}.${key}=${value}`])
    ] })
  }
  // -c 以首个 = 分隔配置名和值，含 = 的 URL 小节经私有配置文件传入。
  const dir = await mkdtemp(path.join(tmpdir(), 'agentdeck-git-push-'))
  try {
    const file = path.join(dir, 'config')
    const config = [
      `[url ${JSON.stringify(url[0])}]`, `insteadOf = ${placeholder}`,
      `[remote ${JSON.stringify(url)}]`,
      ...configValues.map(([key, value]) => `${key} = ${JSON.stringify(value)}`), ''
    ].join('\n')
    await writeFile(file, config, { mode: 0o600, flag: 'wx' })
    return await git(pushArgs, { ...opts, internalArgs: [...internalArgs, '-c', `include.path=${file}`] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function matchRefspec(pattern: string, ref: string): string | undefined {
  const star = pattern.indexOf('*')
  if (star === -1) return ref === pattern ? '' : undefined
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  if (ref.length >= prefix.length + suffix.length && ref.startsWith(prefix) && ref.endsWith(suffix)) {
    return ref.slice(prefix.length, ref.length - suffix.length)
  }
}

export function excludesFetchRef(specs: string[], target: string): boolean {
  return specs.some(spec => spec.startsWith('^') && matchRefspec(spec.slice(1), target) !== undefined)
}

export function mappedFetchRef(specs: string[], target: string): string | undefined {
  if (excludesFetchRef(specs, target)) return
  const mapped = new Set<string>()
  for (const spec of specs) {
    const [source, destination] = spec.replace(/^\+/, '').split(':')
    const wildcard = matchRefspec(source, target)
    if (destination && wildcard !== undefined) mapped.add(destination.replace('*', () => wildcard))
  }
  if (mapped.size !== 1) return
  return [...mapped][0]
}

export async function readPushTracking(git: WriteContext['git'], remote: string, target: string, signal?: AbortSignal) {
  const config = await git(['config', '--null', '--get-all', `remote.${remote}.fetch`], { signal })
  if (!config.ok || config.truncated || config.cancelled) return
  const ref = mappedFetchRef(config.stdout.split('\0').filter(Boolean), target)
  if (!ref?.startsWith(TRACKING_PREFIX)) return
  const result = await git(['rev-parse', '--verify', '--quiet', ref], { signal, maxBytes: 256 })
  const sha = result.stdout.trim()
  if (result.cancelled || result.truncated) return
  if (result.code === 1) return { ref }
  if (result.ok && OBJECT_ID.test(sha)) return { ref, sha }
}

export async function readLeaseSha(git: WriteContext['git'], remote: string, target: string, signal?: AbortSignal) {
  return (await readPushTracking(git, remote, target, signal))?.sha
}

export async function updatePushedTrackingRef(git: WriteContext['git'], tracking: Awaited<ReturnType<typeof readPushTracking>>, headSha: string) {
  if (!tracking || tracking.sha === headSha) return
  const { ref, sha } = tracking
  await git(['update-ref', '--no-deref', ref, headSha, sha ?? '0'.repeat(headSha.length)], { readOnly: false })
}

// 显式标签映射仍会被 --prune 清理，即使传了 --no-prune-tags。
export async function checkPruneMappings(git: WriteContext['git'], signal?: AbortSignal) {
  const config = await git(['config', '--null', '--get-regexp', '^remote\\..+\\.fetch$'], { signal })
  const safe = !config.cancelled && !config.truncated && (config.code === 1 || (config.ok && config.stdout.split('\0').filter(Boolean).every(entry => {
    const spec = entry.slice(entry.indexOf('\n') + 1)
    const destination = spec.split(':')[1]
    return !destination || destination.startsWith(TRACKING_PREFIX)
  })))
  return { config, safe }
}

export async function readTrackingRefs(git: WriteContext['git'], signal?: AbortSignal) {
  const result = await git(['for-each-ref', '--format=%(refname)\t%(symref)', TRACKING_PREFIX], { signal, maxBytes: 8 * 1024 * 1024 })
  const refs = result.stdout.split(/\r?\n/).flatMap(line => {
    const [ref, symbolic] = line.split('\t')
    return ref.startsWith(TRACKING_PREFIX) && !symbolic ? [ref.slice(TRACKING_PREFIX.length)] : []
  })
  return { result, refs }
}

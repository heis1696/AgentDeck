import type { WriteContext } from './commit'

const TRACKING_PREFIX = 'refs/remotes/'
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
export const LEASE_REJECTED_MESSAGE = '远端分支已被他人更新，已拒绝覆盖；请先拉取'

export function forceWithLeaseArg(target: string, remoteSha: string | undefined): string | undefined {
  if (!/^refs\/heads\/[^:\s]+$/.test(target) || !remoteSha || !OBJECT_ID.test(remoteSha)) return
  return `--force-with-lease=${target}:${remoteSha}`
}

export function isLeaseRejected(stderr: string): boolean {
  return /stale info|fetch first|\brejected\b|cannot lock ref [^\r\n]+ is at [a-f0-9]+ but expected [a-f0-9]+/i.test(stderr)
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

export async function readLeaseSha(git: WriteContext['git'], remote: string, target: string, signal?: AbortSignal) {
  const config = await git(['config', '--null', '--get-all', `remote.${remote}.fetch`], { signal })
  if (!config.ok || config.truncated || config.cancelled) return
  const specs = config.stdout.split('\0').filter(Boolean)
  if (specs.some(spec => spec.startsWith('^') && matchRefspec(spec.slice(1), target) !== undefined)) return
  const mapped = new Set<string>()
  for (const spec of specs) {
    const [source, destination] = spec.replace(/^\+/, '').split(':')
    const wildcard = matchRefspec(source, target)
    if (destination && wildcard !== undefined) mapped.add(destination.replace('*', () => wildcard))
  }
  if (mapped.size !== 1) return
  const [ref] = mapped
  if (!ref.startsWith(TRACKING_PREFIX)) return
  const result = await git(['rev-parse', '--verify', '--quiet', ref], { signal, maxBytes: 256 })
  const sha = result.stdout.trim()
  if (result.ok && !result.truncated && !result.cancelled && OBJECT_ID.test(sha)) return sha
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

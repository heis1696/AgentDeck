import { createHash, randomUUID } from 'node:crypto'
import type { WriteContext } from './commit'
import type { GitStreamOptions } from './exec'
import { mappedFetchRef } from './sync-safety'

export interface PullPlan {
  branchName: string
  remote: string
  mergeRef: string
  targetRef: string
  fetchArgs?: string[]
  privateRef?: string
}

let cachedSupportsMergeAutostash: boolean | undefined

export async function supportsMergeAutostash(ctx: WriteContext, signal?: AbortSignal): Promise<boolean> {
  if (cachedSupportsMergeAutostash !== undefined) return cachedSupportsMergeAutostash
  try {
    const version = await ctx.git(['--version'], { signal, maxBytes: 1024 })
    if (!version.ok || version.truncated) return false
    const match = /git version (\d+)\.(\d+)/i.exec(version.stdout)
    if (!match) return false
    const major = Number.parseInt(match[1], 10)
    const minor = Number.parseInt(match[2], 10)
    cachedSupportsMergeAutostash = major > 2 || (major === 2 && minor >= 27)
    return cachedSupportsMergeAutostash
  } catch {
    return false
  }
}

export function pullFetchPlan(gitDir: string, branchName: string, remote: string, mergeRef: string, specs: string[], targetOnly: boolean): PullPlan {
  const mapped = mappedFetchRef(specs, mergeRef)
  const targetRef = mapped ?? `refs/agentdeck/fetch/${createHash('sha256').update(gitDir + remote + mergeRef).digest('hex').slice(0, 16)}`
  const privateRef = mapped ? undefined : targetRef
  const fetchArgs = [
    '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', 'fetch', '--progress', '--no-recurse-submodules',
    '--no-write-fetch-head', ...(privateRef ? ['--no-tags', '--no-prune-tags'] : []),
    '--', remote, ...(targetOnly ? [] : specs), privateRef ? `${mergeRef}:${privateRef}` : mergeRef
  ]
  return { branchName, remote, mergeRef, targetRef, fetchArgs, privateRef }
}

export async function fetchPullTarget(ctx: WriteContext, args: string[], opts: GitStreamOptions) {
  const fetched = await ctx.git(args, opts)
  // 旧 Git 在解析选项时即退出；它会写 FETCH_HEAD，但拉取始终从目标引用解析。
  if (!fetched.ok && !fetched.cancelled && !opts.signal?.aborted
    && /^error: unknown option [\x60']no-write-fetch-head['\x60]\r?$/im.test(fetched.stderr)) {
    return ctx.git(args.filter(arg => arg !== '--no-write-fetch-head'), opts)
  }
  return fetched
}

const STASH_MISSING = '自动贮藏已恢复，但无法从贮藏列表定位该条目以删除。'

async function findStash(ctx: WriteContext, shaToFind?: string, label?: string) {
  const list = await ctx.git(['stash', 'list', label ? '--format=%H %gd %gs' : '--format=%H %gd'], { maxBytes: 1024 * 1024 })
  if (!list.ok || list.truncated || list.cancelled) return
  for (const line of list.stdout.split(/\r?\n/)) {
    const entry = /^([a-f0-9]{40}|[a-f0-9]{64}) (stash@\{\d+\})(?: (.*))?$/.exec(line)
    if (!entry) continue
    const [, sha, ref, subject] = entry
    if (label ? subject?.endsWith(`: ${label}`) : sha === shaToFind) return { sha, ref }
  }
}

export async function createPullStash(ctx: WriteContext, opts: GitStreamOptions) {
  const label = `agentdeck-auto-pull-stash-${randomUUID()}`
  const result = await ctx.git(['stash', 'push', '-m', label], { ...opts, progressLabel: '正在暂存本地改动…' })
  if (!result.ok || result.cancelled || /no local changes to save/i.test(result.stdout)) return { result }
  const top = await ctx.git(['rev-parse', '--verify', '--quiet', 'stash@{0}'], { maxBytes: 256 })
  const sha = top.ok && !top.truncated ? top.stdout.trim() : ''
  // 另一进程可能已把我们的条目挤下栈顶，用独立消息确认身份。
  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    const subject = await ctx.git(['show', '-s', '--format=%s', sha], { maxBytes: 4096 })
    if (subject.ok && !subject.truncated && subject.stdout.trimEnd().endsWith(`: ${label}`)) return { result, sha }
  }
  const stash = await findStash(ctx, undefined, label)
  return { result, sha: stash?.sha, missing: !stash }
}

export async function restorePullStash(ctx: WriteContext, sha: string, opts: GitStreamOptions) {
  const result = await ctx.git(['stash', 'apply', sha], { ...opts, progressLabel: '正在恢复暂存的本地改动…' })
  const stash = await findStash(ctx, sha)
  if (!result.ok || result.truncated || result.cancelled) return { result, pendingStash: stash ?? { sha, ref: 'refs/stash' } }
  if (!stash) return { result, warning: STASH_MISSING }
  const current = await ctx.git(['rev-parse', '--verify', '--quiet', stash.ref], { maxBytes: 256 })
  if (!current.ok || current.truncated || current.stdout.trim() !== sha) return { result, warning: STASH_MISSING }
  const dropped = await ctx.git(['stash', 'drop', stash.ref], opts)
  return { result, warning: dropped.ok ? undefined : '自动贮藏已恢复，但未能删除该条目。' }
}

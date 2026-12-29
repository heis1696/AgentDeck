// 阶段 4 分支体检：基础分支探测（detectBaseBranch）与孤儿分支信号（upstreamGone / mergedInto / behindBase）。
// 全部只读探针（for-each-ref / rev-list --count / branch --merged / config --get），任何一步失败都按
// 「信息不可得」处理：省略对应字段、绝不抛出，避免拖垮 getRefs 主体。
import type { GitBaseBranch, GitBranchSummary } from '../../shared/git-ui'

/** 同时接受 ctx.git（ReadContext 探针）与 write.git（GitStreamResult）的结构子集（参考 log.ts 的 OverwriteProbeGit） */
type HealthGitResult = { ok: boolean; stdout: string; stderr: string; truncated: boolean; code: number | null; cancelled?: boolean }
export type BranchHealthGit = (args: string[], opts?: { maxBytes?: number }) => Promise<HealthGitResult>

/** 按惯例猜测基础分支的候选名（多个存在时取提交数最多者） */
const BASE_CANDIDATES = ['main', 'master', 'develop', 'development', 'trunk']
/** 本地分支超过该数量时整体省略 behindBase 统计，避免单次 getRefs 耗时失控 */
const BEHIND_BASE_LIMIT = 60
/** rev-list --count 并发上限 */
const COUNT_POOL = 4
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

const countOf = (stdout: string): number => Number.parseInt(stdout.trim(), 10) || 0

/** 小并发池：逐个消费下标，单项失败只把该项结果留空，不影响其它项 */
async function countPool<T>(items: readonly T[], limit: number, run: (item: T) => Promise<number | undefined>): Promise<Array<number | undefined>> {
  const results: Array<number | undefined> = new Array(items.length).fill(undefined)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      try { results[index] = await run(items[index]!) } catch { results[index] = undefined }
    }
  }))
  return results
}

async function probe(git: BranchHealthGit, args: string[]): Promise<HealthGitResult | null> {
  try {
    const result = await git(args)
    return result.ok && !result.truncated ? result : null
  } catch { return null }
}

/**
 * 探测仓库的基础分支（孤儿分支「已并入」判定与 Restack 的默认目标），按来源优先级：
 * ① 远端 HEAD 符号引用（origin 优先，其次按引用名排序任取一个）指向的远端分支且本地存在同名分支；
 * ② refs/remotes 下的远端分支中本地有同名分支、提交数最多者；
 * ③ init.defaultBranch 配置且本地存在；
 * ④ 惯例候选名（main / master / develop / development / trunk，取提交数最多者）；
 * ⑤ 都不满足 → { name:'', source:'none' }。
 */
export async function detectBaseBranch(git: BranchHealthGit): Promise<GitBaseBranch> {
  const heads = new Map<string, string>()
  const remotes: Array<{ ref: string; sha: string; symref: string }> = []
  const [headsRes, remotesRes] = await Promise.all([
    probe(git, ['for-each-ref', '--format=%(refname)%00%(objectname)', 'refs/heads']),
    probe(git, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', 'refs/remotes'])
  ])
  for (const line of headsRes?.stdout.split('\n') ?? []) {
    if (!line) continue
    const [refname, sha] = line.split('\0')
    if (refname?.startsWith('refs/heads/') && sha && OID.test(sha)) heads.set(refname.slice('refs/heads/'.length), sha.toLowerCase())
  }
  for (const line of remotesRes?.stdout.split('\n') ?? []) {
    if (!line) continue
    const [refname, sha, symref] = line.split('\0')
    if (refname?.startsWith('refs/remotes/') && sha && OID.test(sha)) remotes.push({ ref: refname, sha: sha.toLowerCase(), symref: symref ?? '' })
  }
  if (!heads.size) return { name: '', source: 'none' }

  // ① 远端 HEAD 符号引用：origin 优先，其次按引用名排序
  const headEntries = remotes.filter(item => item.symref.startsWith('refs/remotes/') && item.ref.endsWith('/HEAD'))
    .sort((a, b) => (a.ref.startsWith('refs/remotes/origin/') ? 0 : 1) - (b.ref.startsWith('refs/remotes/origin/') ? 0 : 1) || a.ref.localeCompare(b.ref))
  for (const entry of headEntries) {
    const prefix = `${entry.ref.slice(0, -'/HEAD'.length)}/`
    const target = entry.symref
    if (!target.startsWith(prefix)) continue
    const name = target.slice(prefix.length)
    const localSha = heads.get(name)
    const upstreamSha = remotes.find(item => item.ref === target)?.sha
    if (!name || !localSha || !upstreamSha) continue
    return { name, sha: localSha, upstreamRef: target, upstreamSha, source: 'remote-head' }
  }

  // ② 远端分支中本地有同名分支、提交数最多者
  const candidates = remotes
    .filter(item => !item.symref && !item.ref.endsWith('/HEAD') && item.ref.startsWith('refs/remotes/'))
    .map(item => {
      const rest = item.ref.slice('refs/remotes/'.length)
      return { item, name: rest.slice(rest.indexOf('/') + 1) }
    })
    .filter(entry => entry.name && heads.has(entry.name))
    .sort((a, b) => a.item.ref.localeCompare(b.item.ref))
  if (candidates.length) {
    const counts = await countPool(candidates, COUNT_POOL, async entry => {
      const result = await probe(git, ['rev-list', '--count', entry.item.ref])
      return result ? countOf(result.stdout) : 0
    })
    let bestIndex = -1
    let bestCount = -1
    candidates.forEach((entry, index) => {
      const count = counts[index] ?? 0
      if (count > bestCount) { bestCount = count; bestIndex = index }
    })
    if (bestIndex >= 0) {
      const best = candidates[bestIndex]!
      return { name: best.name, sha: heads.get(best.name)!, upstreamRef: best.item.ref, upstreamSha: best.item.sha, source: 'remote-default' }
    }
  }

  // ③ init.defaultBranch 配置且本地存在
  const config = await probe(git, ['config', '--get', 'init.defaultBranch'])
  const configured = config?.stdout.trim().split('\n')[0]?.trim() ?? ''
  if (configured && heads.has(configured)) return { name: configured, sha: heads.get(configured)!, source: 'init-default' }

  // ④ 惯例候选名：取存在且提交数最多者
  const guesses = BASE_CANDIDATES.filter(name => heads.has(name))
  if (guesses.length === 1) return { name: guesses[0]!, sha: heads.get(guesses[0])!, source: 'guess' }
  if (guesses.length > 1) {
    const counts = await countPool(guesses, COUNT_POOL, async name => {
      const result = await probe(git, ['rev-list', '--count', heads.get(name)!])
      return result ? countOf(result.stdout) : 0
    })
    let bestName = guesses[0]!
    let bestCount = -1
    guesses.forEach((name, index) => {
      const count = counts[index] ?? 0
      if (count > bestCount) { bestCount = count; bestName = name }
    })
    return { name: bestName, sha: heads.get(bestName)!, source: 'guess' }
  }

  return { name: '', source: 'none' }
}

/**
 * 在 getRefs 的解析结果上就地补充体检字段：
 * - upstreamGone：与基础分支无关，%(upstream:trackshort)=gone / %(upstream:track)=[gone] 即上游已删除；
 * - mergedInto / behindBase：仅当探测到基础分支（base.name 非空）时计算；
 *   本地分支超过 BEHIND_BASE_LIMIT 时整体省略 behindBase。
 * 返回探测到的基础分支（source='none' 时返回 undefined，getRefs 据此省略 baseBranch）。
 */
export async function applyBranchHealth(git: BranchHealthGit, rawBranches: string, localBranches: GitBranchSummary[]): Promise<GitBaseBranch | undefined> {
  const rows = new Map<string, { track: string; trackshort: string }>()
  for (const line of rawBranches.split('\n')) {
    if (!line) continue
    const [name, , , track, trackshort] = line.split('\0')
    if (name) rows.set(name, { track: (track ?? '').trim(), trackshort: (trackshort ?? '').trim() })
  }
  for (const branch of localBranches) {
    const row = rows.get(branch.name)
    if (row && (row.trackshort === 'gone' || row.track === '[gone]')) branch.upstreamGone = true
  }

  let base: GitBaseBranch
  try { base = await detectBaseBranch(git) } catch { return undefined }
  if (!base.name || !base.sha) return undefined

  // 已并入集合：一次 branch --merged 取全集；取不到则只返回基础分支，不给 mergedInto / behindBase
  const mergedRaw = await probe(git, ['branch', '--merged', base.sha, '--format=%(refname)'])
  if (!mergedRaw) return base
  const merged = new Set(mergedRaw.stdout.split('\n').map(line => line.replace(/^refs\/heads\//, '').trim()).filter(Boolean))
  for (const branch of localBranches) {
    if (branch.name !== base.name && merged.has(branch.name)) branch.mergedInto = base.name
  }

  if (localBranches.length > BEHIND_BASE_LIMIT) return base
  const pending = localBranches.filter(branch => !merged.has(branch.name) && !branch.name.startsWith('agentdeck/') && branch.sha && OID.test(branch.sha))
  const counts = await countPool(pending, COUNT_POOL, async branch => {
    const result = await probe(git, ['rev-list', '--count', `${branch.sha!}..${base.sha!}`])
    return result ? countOf(result.stdout) : undefined
  })
  pending.forEach((branch, index) => {
    const count = counts[index]
    if (count !== undefined) branch.behindBase = count
  })
  return base
}

// 稀疏检出：范围目录校验、cone 设置与检出步骤。
import { runGit, readOnlyGitEnv, gitPerfArgs } from './exec'
import type { GitProgressWatchOptions, GitCommandResult } from './exec'
import { checkoutWorkersArgs } from './scale'

/** 稀疏范围等价（池条目匹配用）：分隔符与首尾斜杠归一后按集合比较（顺序无关）。
 *  parseSparseAttr 已在协议层归一，这里兜底同一语义，防元数据手改形态漏匹配。 */
export function sameSparseDirs(a: readonly string[], b: readonly string[]): boolean {
  const key = (dirs: readonly string[]) => [...dirs]
    .map((d) => d.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .sort()
    .join('\n')
  return key(a) === key(b)
}

/** 池条目当前 cone 清单（`sparse-checkout list`，cone 模式逐目录一行）；读取失败返回 null
 *  ——调用方按「实际 cone 未知」处理（重设到请求范围）。 */
export async function sparseCheckoutList(wtPath: string): Promise<string[] | null> {
  const list = await runGit(wtPath, ['sparse-checkout', 'list'], 15000, readOnlyGitEnv())
  if (!list.ok) return null
  return list.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
}

export async function runSparseSetCone(
  wtPath: string,
  dirs: readonly string[],
  timeoutMs: number,
  progressWatch?: GitProgressWatchOptions
): Promise<GitCommandResult> {
  if (progressWatch?.controller?.aborted) {
    return {
      ok: false,
      stdout: '',
      stderr: 'sparse-checkout set aborted before spawn',
      code: null,
      aborted: true,
      abortReason: progressWatch.controller.abortDecision?.reasonCode ?? 'user-stop',
      treeKillConfirmed: true
    }
  }
  const withSparseIndex = await runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'set', '--cone', '--sparse-index', '--', ...dirs], timeoutMs, undefined, true, progressWatch)
  if (withSparseIndex.ok || withSparseIndex.timedOut || withSparseIndex.aborted || progressWatch?.controller?.aborted) return withSparseIndex
  const detail = `${withSparseIndex.stderr}\n${withSparseIndex.stdout}`
  if (!/unknown option|sparse-index/i.test(detail)) return withSparseIndex
  return runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'set', '--cone', '--', ...dirs], timeoutMs, undefined, true, progressWatch)
}

// ---- worktree 稀疏检出（大仓建树提速：范围交队长界定，§6.2 三步） ----

/** 稀疏目录存在性校验：cone 模式对不存在的目录**静默接受**（实测 exit 0），圈错目录会被
 *  吞掉只建出半棵树——设稀疏范围前必须对基线树逐个核验。只认目录（tree 对象），路径
 *  指到文件同样拒。任一目录不存在 → 整单回落全量（§6.1），由调用方落注记，绝不拒单。 */
export async function validateSparseDirs(repoDir: string, baseSha: string, dirs: string[]): Promise<{ ok: true; dirs: string[] } | { ok: false; reason: string }> {
  const rejected: string[] = []
  const roEnv = readOnlyGitEnv()
  for (const dir of dirs) {
    const probe = await runGit(repoDir, ['cat-file', '-t', `${baseSha}:${dir}`], 30000, roEnv)
    if (!probe.ok || probe.stdout.trim() !== 'tree') rejected.push(dir)
  }
  if (!rejected.length) return { ok: true, dirs }
  return { ok: false, reason: `稀疏检出目录在基线中不存在或不是目录（${rejected.join('、')}）` }
}

/** worktree 是否启用了稀疏检出：core.sparseCheckout 按 worktree 隔离存于 config.worktree，
 *  config 读取即探测、不碰 index。池化复用的安全闸——稀疏树换基线（switch/reset）会沿用
 *  旧稀疏配置物化出新基线的子集，交给全量单=缺文件、交给异范围稀疏单=错误范围。 */
export async function isSparseWorktree(wtPath: string): Promise<boolean> {
  const probe = await runGit(wtPath, ['config', '--bool', 'core.sparseCheckout'], 15000, readOnlyGitEnv())
  return probe.ok && probe.stdout.trim() === 'true'
}

/** §6.2 三步的后两步：cone 模式设稀疏范围 → 正常检出（照常注入 checkout.workers）。
 *  任一步失败 → 回落全量：sparse-checkout disable 恢复全目录物化，reset --hard 兜底；
 *  回落也失败时 recovered=false，调用方按建树失败清残肢。 */
export async function runSparseCheckoutSteps(
  wtPath: string,
  dirs: string[],
  checkoutTimeoutMs: number,
  progressWatch?: GitProgressWatchOptions
): Promise<{ ok: true } | { ok: false; recovered: boolean; reason: string; timedOut?: boolean; aborted?: boolean; treeKillConfirmed?: boolean }> {
  const stepWatch = progressWatch?.controller
    ? { ...progressWatch, fixedTimeout: true, phaseLabel: '设置稀疏检出范围' }
    : progressWatch
  const set = await runSparseSetCone(wtPath, dirs, checkoutTimeoutMs, stepWatch)
  if (set.timedOut || set.aborted || progressWatch?.controller?.aborted) {
    const reason = `git sparse-checkout set ${set.timedOut ? '超时' : '已中止'}：${(set.stderr || set.stdout).trim().slice(0, 300) || `exit ${set.code}`}`
    return { ok: false, recovered: false, reason, timedOut: set.timedOut, aborted: set.aborted || progressWatch?.controller?.aborted, treeKillConfirmed: set.treeKillConfirmed }
  }
  let checkout: GitCommandResult | null = null
  if (set.ok) {
    checkout = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'checkout', '--progress'], checkoutTimeoutMs, undefined, true, progressWatch)
    if (!checkout.timedOut && !checkout.aborted && checkout.ok) return { ok: true }
  }
  const reason = !set.ok
    ? `git sparse-checkout set 失败：${(set.stderr || set.stdout).trim().slice(0, 300) || `exit ${set.code}`}`
    : `稀疏检出${checkout!.timedOut ? `超时（${Math.round(checkoutTimeoutMs / 1000)}s）` : checkout!.aborted ? '已中止' : '失败'}：${(checkout!.stderr || checkout!.stdout).trim().slice(0, 300) || `exit ${checkout!.code}`}`
  if (checkout?.timedOut || checkout?.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason,
      timedOut: checkout?.timedOut,
      aborted: checkout?.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: checkout?.treeKillConfirmed
    }
  }
  const disableWatch = progressWatch?.controller
    ? { ...progressWatch, fixedTimeout: true, phaseLabel: '稀疏回落全量（disable）' }
    : progressWatch
  const disabled = await runGit(wtPath, [...gitPerfArgs(false), 'sparse-checkout', 'disable'], checkoutTimeoutMs, undefined, true, disableWatch)
  if (disabled.timedOut || disabled.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason: `${reason}；回落 disable ${disabled.timedOut ? '超时' : '已中止'}`,
      timedOut: disabled.timedOut,
      aborted: disabled.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: disabled.treeKillConfirmed
    }
  }
  const recoveredRun = await runGit(wtPath, [...gitPerfArgs(false), ...checkoutWorkersArgs(), 'reset', '--hard'], checkoutTimeoutMs, undefined, true, progressWatch)
  if (recoveredRun.timedOut || recoveredRun.aborted || progressWatch?.controller?.aborted) {
    return {
      ok: false,
      recovered: false,
      reason: `${reason}；回落 reset ${recoveredRun.timedOut ? '超时' : '已中止'}`,
      timedOut: recoveredRun.timedOut,
      aborted: recoveredRun.aborted || progressWatch?.controller?.aborted,
      treeKillConfirmed: recoveredRun.treeKillConfirmed
    }
  }
  return { ok: false, recovered: recoveredRun.ok, reason }
}

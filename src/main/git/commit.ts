// 把托管工作树里的改动提交到其分支，并排除常见生成物。
import type { WorktreeInfo } from '../../shared/types'
import {
  gitPerfArgs,
  runGitWithLockRetry,
  readOnlyGitEnv,
  gitError,
  runGit,
  isGitLockError,
  AGENT_GIT_IDENTITY
} from './exec'
import { sameWorktreePath, MANAGED_BRANCH_PREFIX } from './paths'
import { isGitRepo, probeCurrentBranch, branchHead } from './repo'
import { resolveManagedWorktree } from './worktree-metadata'
import { planGitOpTimeout } from './scale'
import { withWorktreePathLock } from './locks'
import { isSparseWorktree } from './sparse'

/** commitAll 的可观测形态：failed 把「git 操作层失败」从「无改动」（committed/failed 双
 *  false）里分离出来并带原因——调用方据此落具名时间线注记与报告标记，绝不静默丢成果。 */
export interface CommitAllResult {
  /** true = 有改动且提交成功 */
  committed: boolean
  /** true = 提交尝试失败（非仓库/status 盘点/add/暂存/commit 任一步 git 失败）；false 且 committed=false = 无可提交改动 */
  failed: boolean
  /** failed 时的失败原因（时间线注记/报告标记文案） */
  reason: string
}

/** 常见生成物的排除规则。首字母写成 [x] 通配：字面路径命中 .gitignore 时 `git add` 会以 exit 1 拒绝，
 *  导致装过依赖的隔离树无法落盘；通配形式不触发该检查，排除范围不变。 */
export const GENERATED_EXCLUDES: readonly string[] = [
  ...['[_]_pycache__', '[n]ode_modules', '[d]ist', '[b]uild'].flatMap(name => [`:(exclude,glob)${name}`, `:(exclude,glob)${name}/**`]),
  ':(exclude)*.pyc'
]

/** 把 workdir 里所有改动（含未跟踪）提交到当前分支；agent 身份。
 *  稀疏树必须 `add -A --sparse`：cone 外的队员成果会被 skip-worktree 位拦下——git 2.49
 *  实测不带该旗标整个 add 以 exit 1 拒收（范围内改动也一起进不了提交，调用方再无视
 *  返回值就是「队员写出 scope 外文件 → 成果全丢」）；`--sparse` 全收且不扩 cone
 *  （sparse-checkout list 复验不变）。非稀疏树不加旗标，行为与旧版逐字节一致。 */
export async function commitAllDetailed(workdir: string, taskId: string, expected?: WorktreeInfo): Promise<CommitAllResult> {
  return withWorktreePathLock(workdir, () => commitManagedChanges(workdir, taskId, expected))
}

async function commitManagedChanges(workdir: string, taskId: string, expected?: WorktreeInfo): Promise<CommitAllResult> {
  if (!(await isGitRepo(workdir))) return { committed: false, failed: true, reason: 'not a git repository' }
  const managed = await resolveManagedWorktree(workdir)
  const metadata = managed?.metadata
  const branch = await probeCurrentBranch(workdir)
  if (!metadata || !sameWorktreePath(metadata.path, workdir) || !branch.ok || !branch.branch?.startsWith(MANAGED_BRANCH_PREFIX) || branch.branch !== metadata.branch) {
    return { committed: false, failed: true, reason: '拒绝在非托管工作分支自动提交' }
  }
  const ref = `refs/heads/${metadata.branch}`
  if (expected && (metadata.ownerTaskId !== (expected.ownerTaskId || taskId) || expected.branch !== metadata.branch
    || expected.poolLeaseId !== metadata.poolLeaseId
    || !sameWorktreePath(expected.path, workdir) || (expected.generationId && expected.generationId !== metadata.generationId))) {
    return { committed: false, failed: true, reason: '工作树归属或代际已变化，拒绝自动提交' }
  }
  const before = await branchHead(workdir, ref)
  if (!before) return { committed: false, failed: true, reason: '无法确认隔离分支基线' }
  const statusTimeout = await planGitOpTimeout(workdir, 'status')
  const perf = gitPerfArgs()
  // 三态彻底化：status 盘点走可检查退出状态的结果通道——git() 失败返空串在旧写法里
  // 与「无改动」不可区分（索引锁竞争/磁盘故障被静默当成零改动跳过提交=成果滞留现场），
  // 盘点失败一律归入 failed 三态带原因上报，绝不冒充「无可提交改动」
  const statusProbe = await runGitWithLockRetry(workdir, [...perf, 'status', '--porcelain', '--no-renames', '-z'], statusTimeout, readOnlyGitEnv(), true)
  if (!statusProbe.ok) return { committed: false, failed: true, reason: gitError(statusProbe) }
  if (!statusProbe.stdout.trim()) return { committed: false, failed: false, reason: '' }
  // 同一文件有两层内容时，add -A 会在归档前覆盖暂存版。保留现场给分层快照。
  const entries = statusProbe.stdout.split('\0').filter(Boolean)
  const deleted = new Set(entries.filter(row => row.startsWith('D ')).map(row => row.slice(3)))
  if (!statusProbe.stdout.endsWith('\0') || entries.some(row => /^[^ ?!][^ ]/.test(row)
    || (row.startsWith('?? ') && deleted.has(row.slice(3))))) {
    return { committed: false, failed: true, reason: '暂存版本与磁盘内容不同或状态不完整，已保留原工作树和索引' }
  }
  const sparse = await isSparseWorktree(workdir)
  // 排除常见生成物（worker 运行时产生的缓存/构建产物）；此 git 不支持 :! 简写，用长格式
  const added = await runGit(workdir, ['add', '-A', ...(sparse ? ['--sparse'] : []), '--', '.', ...GENERATED_EXCLUDES], statusTimeout, undefined, true)
  let addedFinal = added
  if (!addedFinal.ok && isGitLockError(addedFinal)) {
    addedFinal = await runGitWithLockRetry(workdir, ['add', '-A', ...(sparse ? ['--sparse'] : []), '--', '.', ...GENERATED_EXCLUDES], statusTimeout, undefined, true)
  }
  if (!addedFinal.ok) return { committed: false, failed: true, reason: gitError(addedFinal) }
  const staged = await runGitWithLockRetry(workdir, [...perf, 'diff', '--cached', '--name-only'], statusTimeout, readOnlyGitEnv(), true)
  if (!staged.ok) return { committed: false, failed: true, reason: gitError(staged) }
  if (!staged.stdout.trim()) return { committed: false, failed: false, reason: '' }
  const commitTimeout = await planGitOpTimeout(workdir, 'merge')
  const tree = await runGitWithLockRetry(workdir, ['write-tree'], commitTimeout, undefined, true)
  if (!tree.ok) return { committed: false, failed: true, reason: gitError(tree) }
  const message = /^t_[a-z0-9]+_[a-f0-9]{12}$/.test(taskId) ? `agentdeck: snapshot ${taskId}` : 'agentdeck: snapshot'
  const snapshot = await runGitWithLockRetry(workdir, [...AGENT_GIT_IDENTITY, 'commit-tree', tree.stdout.trim(), '-p', before, '-m', message], commitTimeout, undefined, true)
  if (!snapshot.ok) return { committed: false, failed: true, reason: gitError(snapshot) }
  const committed = await runGitWithLockRetry(workdir, ['update-ref', '--no-deref', ref, snapshot.stdout.trim(), before], commitTimeout, undefined, true)
  if (!committed.ok) return { committed: false, failed: true, reason: gitError(committed) }
  return { committed: true, failed: false, reason: '' }
}

/** 把 workdir 里所有改动（含未跟踪）提交到当前分支；agent 身份；无改动返回 false。
 *  布尔形态供既有消费方（smoke 直连契约冻结）；需要区分失败原因的调用方走 commitAllDetailed。 */
export async function commitAll(workdir: string, message: string): Promise<boolean> {
  return (await commitAllDetailed(workdir, message)).committed
}

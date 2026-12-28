// 任务删除后的清理：手动删除、保留期清扫、会议删除共用。
// 准入条件由各入口自己把关，这里只负责删除落定之后要清掉什么。
import { buildTaskLookup, resolveFamilyId, type FamilyMeetingLike } from '../shared/family'
import type { Task } from '../shared/types'
import type { BorrowService } from './borrow-service'
import type { ConsultService } from './consult-service'
import { deleteFallbackReportCopies } from './execution/feedback-store'
import { pruneOrphanFamilyNotes, type FamilyNoteStore } from './family-notes'
import { deleteReportCopies, removeWorktree, resolveRepositoryRoot, worktreePathKey } from './git'
import type { InnerCouncilService } from './inner-council'
import type { IssueStore } from './issue-store'
import type { TaskStore } from './store'

export interface TaskCleanupDeps {
  readonly store: Pick<TaskStore, 'list'>
  readonly issueStore: Pick<IssueStore, 'list'>
  readonly runner: { releaseWorktreeSessions(workdir: string): Promise<boolean> }
  readonly meetingController?: { list?(): readonly FamilyMeetingLike[] }
  readonly innerCouncil?: Pick<InnerCouncilService, 'deleteForTasks'>
  readonly consultService?: Pick<ConsultService, 'deleteForTasks'>
  readonly borrowService?: Pick<BorrowService, 'deleteForTasks'>
  readonly familyNoteStore?: Pick<FamilyNoteStore, 'deleteFamily'>
  readonly onFamilyNotesDeleted?: (familyId: string) => void
  /** 非 Git / 只读工作区的报告副本兜底目录 */
  readonly fallbackReportsDir?: string
}

const meetingLookup = (deps: Pick<TaskCleanupDeps, 'meetingController'>): Map<string, FamilyMeetingLike> =>
  new Map((deps.meetingController?.list?.() ?? []).map((meeting) => [meeting.id, { id: meeting.id, issueId: meeting.issueId }]))

/** 删单回收清单：同一棵树的别名写法（大小写/盘符差异）只回收一次——去重键按路径键
 *  折叠（与 git.ts 的锁/池键同一套语义），折叠命中时保留首个原始写法与它自己的 owner，
 *  真实文件调用拿原始路径（回收失败上报的路径要能对上登记写法）。字面量 Map 键会让
 *  领队/子单各按一种写法登记同一棵树时发起两次并发回收，同树双删互踩。
 *  protectedTasks（可选）：仍在库中的其余任务；若仍有存活阶段/兄弟任务指向同一棵共享集成
 *  worktree，则跳过该目录回收，等最后一个引用者被删时再统一回收。 */
export function collectWorktreeReclaims(
  items: ReadonlyArray<Pick<Task, 'id' | 'workdir' | 'worktree'>>,
  protectedTasks?: ReadonlyArray<Pick<Task, 'id' | 'workdir' | 'worktree'>>
): Array<{ worktreePath: string; ownerTaskId: string }> {
  const deletingIds = new Set(items.map((item) => item.id))
  const protectedKeys = new Set<string>()
  if (protectedTasks) {
    for (const survivor of protectedTasks) {
      if (deletingIds.has(survivor.id)) continue
      const p = survivor.worktree?.path || survivor.workdir
      if (p) protectedKeys.add(worktreePathKey(p))
    }
  }
  const byKey = new Map<string, { worktreePath: string; ownerTaskId: string }>()
  for (const item of items) {
    const worktreePath = item.worktree?.path || item.workdir
    if (!worktreePath) continue
    const key = worktreePathKey(worktreePath)
    if (protectedKeys.has(key)) continue
    if (!byKey.has(key)) byKey.set(key, { worktreePath, ownerTaskId: item.worktree?.ownerTaskId || item.id })
  }
  return [...byKey.values()]
}

/** 解析报告副本所在的主仓库根。须在回收工作树之前调用，树删掉后就解析不出了。 */
export async function resolveReportRoots(tasks: readonly Task[]): Promise<string[]> {
  const roots = new Set<string>()
  const workdirs = new Set<string>()
  for (const task of tasks) {
    if (task.worktree?.repoDir) roots.add(task.worktree.repoDir)
    else if (task.workdir) workdirs.add(task.workdir)
  }
  for (const workdir of workdirs) {
    try {
      const root = await resolveRepositoryRoot(workdir)
      if (root) roots.add(root)
    } catch { /* 非仓库目录无副本可清 */ }
  }
  return [...roots]
}

/** 删除前解析任务所属家族；父子链断开后就解析不出了。 */
export function resolveTaskFamilies(deps: Pick<TaskCleanupDeps, 'store' | 'meetingController'>, tasks: readonly Task[]): string[] {
  const byId = buildTaskLookup(deps.store.list())
  const meetings = meetingLookup(deps)
  return [...new Set(tasks.map((task) => resolveFamilyId(task, byId, meetings).trim()).filter(Boolean))]
}

/** 清掉已删任务的咨询、脑内会议、借调记录，并取消其中在途的。删除落定后立即调用，中间不要插入等待。 */
export function cleanupTaskRecords(deps: TaskCleanupDeps, deletedIds: readonly string[]): void {
  // 任务已经删掉，某一类记录写盘失败不能挡住其余清理与界面通知
  for (const service of [deps.innerCouncil, deps.consultService, deps.borrowService]) {
    try { service?.deleteForTasks(deletedIds) }
    catch (error) { console.warn('[task-cleanup] 协作记录清理失败（非致命）', error) }
  }
}

/** 清掉已删任务的报告副本。 */
export function cleanupReportCopies(deps: Pick<TaskCleanupDeps, 'fallbackReportsDir'>, deletedIds: readonly string[], reportRoots: readonly string[]): void {
  deleteReportCopies(reportRoots, deletedIds)
  if (deps.fallbackReportsDir) deleteFallbackReportCopies(deps.fallbackReportsDir, deletedIds)
}

/** 回收不再被留存任务引用的工作树。单棵失败不影响其余，留给启动清扫兜底。 */
export async function reclaimDeletedWorktrees(deps: Pick<TaskCleanupDeps, 'store' | 'runner'>, tasks: readonly Task[]): Promise<void> {
  await Promise.all(collectWorktreeReclaims(tasks, deps.store.list()).map((item) =>
    removeWorktree(item.worktreePath, item.ownerTaskId, (workdir) => deps.runner.releaseWorktreeSessions(workdir)).catch(() => false)))
}

/** 家族已无任何任务与 Issue 时删除其备注。须在 Issue 投影或删除落定之后调用。 */
export function pruneDeletedFamilies(deps: TaskCleanupDeps, familyIds: Iterable<string>): void {
  if (!deps.familyNoteStore) return
  try {
    pruneOrphanFamilyNotes(familyIds, deps.store.list(), deps.issueStore.list(), deps.familyNoteStore, deps.onFamilyNotesDeleted, meetingLookup(deps))
  } catch (error) {
    console.warn('[task-cleanup] 家族备注回收失败（非致命）', error)
  }
}
